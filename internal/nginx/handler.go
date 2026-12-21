package nginx

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/plugins/builtin"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

// Deps is the optional override for host services; when zero-valued the
// handler reads builtin.GetDeps() injected by the API layer.
type Deps struct {
	HostCreds func(id string) (any, error)
	Audit     func(typ, message, hostID, hostName string, meta map[string]any)
	Dial      func(rec *models.HostRecord) (*sshpkg.Conn, error) // test hook (optional)
	// NewRunner replaces SSH dialing entirely (unit-test hook; optional).
	NewRunner func(rec *models.HostRecord) (Runner, func(), error)
}

// NewHandler returns the http.Handler serving /api/plugins/nginx/api/*.
func NewHandler(deps builtin.Deps) http.Handler {
	return NewHandlerWithDeps(Deps{
		HostCreds: deps.HostCreds,
		Audit:     deps.Audit,
	})
}

// NewHandlerWithDeps is NewHandler with an injectable dialer for tests.
func NewHandlerWithDeps(injected Deps) http.Handler {
	h := &apiHandler{injected: injected}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /status", h.handleStatus)
	mux.HandleFunc("POST /service", h.handleService)
	mux.HandleFunc("GET /sites", h.handleSites)
	mux.HandleFunc("GET /sites/detail", h.handleSiteDetail)
	mux.HandleFunc("POST /sites/save", h.handleSiteSave)
	mux.HandleFunc("POST /sites/toggle", h.handleSiteToggle)
	mux.HandleFunc("POST /sites/delete", h.handleSiteDelete)
	mux.HandleFunc("GET /config", h.handleConfigGet)
	mux.HandleFunc("POST /config/save", h.handleConfigSave)
	mux.HandleFunc("GET /logs", h.handleLogs)
	mux.HandleFunc("GET /upstreams", h.handleUpstreams)
	mux.HandleFunc("GET /templates", h.handleTemplates)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" || r.URL.Path == "" {
			h.writeJSON(w, 200, map[string]any{
				"plugin":  "nginx",
				"name":    "Nginx 运维",
				"version": "1.0.0",
				"endpoints": []string{
					"GET /status", "POST /service", "GET /sites", "GET /sites/detail",
					"POST /sites/save", "POST /sites/toggle", "POST /sites/delete",
					"GET /config", "POST /config/save", "GET /logs", "GET /upstreams", "GET /templates",
				},
			})
			return
		}
		h.writeErr(w, 404, "接口不存在：/api/plugins/nginx/api"+r.URL.Path)
	})
	return h.withHeaders(mux)
}

type apiHandler struct {
	injected Deps
}

func (h *apiHandler) withHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		defer func() {
			if rec := recover(); rec != nil {
				h.writeErr(w, 500, "服务内部错误")
			}
		}()
		next.ServeHTTP(w, r)
	})
}

func (h *apiHandler) writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (h *apiHandler) writeErr(w http.ResponseWriter, status int, msg string) {
	h.writeJSON(w, status, map[string]any{"error": msg})
}

func (h *apiHandler) writeOpErr(w http.ResponseWriter, err error) {
	if oe, ok := asOpError(err); ok {
		m := map[string]any{"error": oe.Msg}
		if oe.Details != "" {
			m["details"] = oe.Details
		}
		if len(oe.Extra) > 0 {
			for k, v := range oe.Extra {
				if k == "error" {
					continue
				}
				m[k] = v
			}
			if oe.Msg != "" {
				m["error"] = oe.Msg
			}
		}
		h.writeJSON(w, oe.Status, m)
		return
	}
	h.writeErr(w, 500, "服务内部错误："+err.Error())
}

func (h *apiHandler) deps() Deps {
	d := h.injected
	if d.HostCreds == nil || d.Audit == nil {
		gd := builtin.GetDeps()
		if d.HostCreds == nil {
			d.HostCreds = gd.HostCreds
		}
		if d.Audit == nil {
			d.Audit = gd.Audit
		}
	}
	return d
}

func (h *apiHandler) audit(hostID, hostName, message string, meta map[string]any) {
	d := h.deps()
	if d.Audit == nil {
		return
	}
	func() {
		defer func() { _ = recover() }()
		if meta == nil {
			meta = map[string]any{}
		}
		meta["plugin"] = "nginx"
		d.Audit("plugin", message, hostID, hostName, meta)
	}()
}

func (h *apiHandler) readJSON(r *http.Request, dst any) error {
	if r.Body == nil {
		return errors.New("请求体为空")
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
	if err != nil {
		return errors.New("读取请求体失败")
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		return errors.New("请求体为空")
	}
	if err := json.Unmarshal(data, dst); err != nil {
		return errors.New("请求体不是合法的 JSON")
	}
	return nil
}

// openHost resolves hostId, loads credentials, dials SSH and returns a runner
// plus the host record and a closer. Errors are OpErrors.
func (h *apiHandler) openHost(hostIDRaw string) (Runner, *models.HostRecord, func(), error) {
	id := strings.TrimSpace(hostIDRaw)
	if id == "" {
		return nil, nil, nil, errBad("缺少 hostId 参数")
	}
	d := h.deps()
	if d.HostCreds == nil {
		return nil, nil, nil, &OpError{Status: 503, Msg: "插件宿主服务尚未就绪（未注入主机凭据访问）"}
	}
	raw, err := d.HostCreds(id)
	if err != nil {
		msg := err.Error()
		if strings.Contains(msg, "不存在") {
			return nil, nil, nil, errNotFound("主机不存在：" + id)
		}
		return nil, nil, nil, &OpError{Status: 500, Msg: "读取主机凭据失败：" + msg}
	}
	if raw == nil {
		return nil, nil, nil, errNotFound("主机不存在：" + id)
	}
	rec, ok := raw.(*models.HostRecord)
	if !ok || rec == nil {
		if v, ok2 := raw.(models.HostRecord); ok2 {
			rec = &v
		} else {
			return nil, nil, nil, &OpError{Status: 500, Msg: "主机凭据类型无效"}
		}
	}
	if d.NewRunner != nil {
		runner, closer, err := d.NewRunner(rec)
		if err != nil {
			if oe, ok := asOpError(err); ok {
				return nil, nil, nil, oe
			}
			return nil, nil, nil, errBadGateway("SSH 连接失败：" + sshpkg.DescribeError(err))
		}
		return runner, rec, closer, nil
	}
	var conn *sshpkg.Conn
	closer := func() { _ = conn.Close() }
	if d.Dial != nil {
		// Test hook: dedicated connection, closed by closer.
		conn, err = d.Dial(rec)
	} else {
		// Reuse a pooled SSH connection for short nginx operations; the
		// release func returns it to the pool instead of closing it.
		var release func()
		conn, release, err = sshpkg.DefaultPool().Get(rec, sshpkg.DefaultOptions)
		if release != nil {
			closer = release
		}
	}
	if err != nil {
		return nil, nil, nil, errBadGateway("SSH 连接失败：" + sshpkg.DescribeError(err))
	}
	return &sshRunner{conn: conn}, rec, closer, nil
}

/* ------------------------------ handlers ------------------------------ */

func (h *apiHandler) handleStatus(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	runner, rec, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	st, err := GetStatus(runner, hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	_ = rec
	h.writeJSON(w, 200, st)
}

type serviceReq struct {
	HostID string `json:"hostId"`
	Action string `json:"action"`
}

func (h *apiHandler) handleService(w http.ResponseWriter, r *http.Request) {
	var req serviceReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	action := strings.ToLower(strings.TrimSpace(req.Action))
	if action == "" {
		h.writeErr(w, 400, "缺少 action 参数")
		return
	}
	runner, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := ServiceAction(runner, strings.TrimSpace(req.HostID), action)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "Nginx: "+serviceVerb(action)+"失败", map[string]any{"action": action, "ok": false, "error": oe.Msg})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "Nginx: "+serviceVerb(action)+"成功", map[string]any{"action": action, "ok": true})
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleSites(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	sites, err := ListSites(runner)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, map[string]any{"hostId": hostID, "sites": sites})
}

func (h *apiHandler) handleSiteDetail(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := strings.TrimSpace(q.Get("hostId"))
	name := q.Get("name")
	scope := q.Get("scope")
	if strings.TrimSpace(name) == "" {
		h.writeErr(w, 400, "缺少 name 参数")
		return
	}
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	site, content, err := GetSiteDetail(runner, hostID, scope, name)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, map[string]any{"site": site, "content": content})
}

type siteSaveReq struct {
	HostID    string `json:"hostId"`
	Name      string `json:"name"`
	Scope     string `json:"scope"`
	Content   string `json:"content"`
	Create    bool   `json:"create"`
	Overwrite bool   `json:"overwrite"`
	Enabled   *bool  `json:"enabled"`
	Reload    *bool  `json:"reload"`
}

func (h *apiHandler) handleSiteSave(w http.ResponseWriter, r *http.Request) {
	var req siteSaveReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	reload := true
	if req.Reload != nil {
		reload = *req.Reload
	}
	runner, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := SaveSite(runner, SaveSiteParams{
		Scope: req.Scope, Name: req.Name, Content: req.Content,
		Create: req.Create, Overwrite: req.Overwrite, Enabled: req.Enabled, Reload: reload,
	})
	if err != nil {
		if oe, ok := asOpError(err); ok {
			meta := map[string]any{"name": req.Name, "scope": req.Scope, "ok": false, "error": oe.Msg}
			if oe.Details != "" {
				meta["details"] = oe.Details
			}
			h.audit(rec.ID, rec.Name, "Nginx: 保存站点 "+req.Name+" 失败："+oe.Msg, meta)
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "Nginx: 保存站点 "+res.Site.Name, map[string]any{
		"name": res.Site.Name, "scope": res.Site.Scope, "ok": true, "reloaded": res.Reloaded, "backup": res.Backup,
	})
	h.writeJSON(w, 200, map[string]any{
		"ok": true, "site": res.Site, "tested": res.Tested, "reloaded": res.Reloaded, "backup": res.Backup,
	})
}

type siteToggleReq struct {
	HostID  string `json:"hostId"`
	Name    string `json:"name"`
	Scope   string `json:"scope"`
	Enabled *bool  `json:"enabled"`
	Reload  *bool  `json:"reload"`
}

func (h *apiHandler) handleSiteToggle(w http.ResponseWriter, r *http.Request) {
	var req siteToggleReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	if req.Enabled == nil {
		h.writeErr(w, 400, "缺少 enabled 参数")
		return
	}
	reload := true
	if req.Reload != nil {
		reload = *req.Reload
	}
	runner, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := ToggleSite(runner, ToggleSiteParams{Scope: req.Scope, Name: req.Name, Enabled: *req.Enabled, Reload: reload})
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "Nginx: 切换站点 "+req.Name+" 状态失败："+oe.Msg, map[string]any{"name": req.Name, "scope": req.Scope, "enabled": *req.Enabled, "ok": false})
		}
		h.writeOpErr(w, err)
		return
	}
	verb := "停用"
	if *req.Enabled {
		verb = "启用"
	}
	h.audit(rec.ID, rec.Name, "Nginx: "+verb+"站点 "+res.Site.Name, map[string]any{"name": req.Name, "scope": res.Site.Scope, "enabled": *req.Enabled, "ok": true})
	h.writeJSON(w, 200, map[string]any{"ok": true, "site": res.Site, "tested": res.Tested, "reloaded": res.Reloaded})
}

type siteDeleteReq struct {
	HostID string `json:"hostId"`
	Name   string `json:"name"`
	Scope  string `json:"scope"`
	Reload *bool  `json:"reload"`
}

func (h *apiHandler) handleSiteDelete(w http.ResponseWriter, r *http.Request) {
	var req siteDeleteReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	reload := true
	if req.Reload != nil {
		reload = *req.Reload
	}
	runner, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := DeleteSite(runner, DeleteSiteParams{Scope: req.Scope, Name: req.Name, Reload: reload})
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "Nginx: 删除站点 "+req.Name+" 失败："+oe.Msg, map[string]any{"name": req.Name, "scope": req.Scope, "ok": false})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "Nginx: 删除站点 "+res.Deleted, map[string]any{"name": res.Deleted, "scope": req.Scope, "ok": true, "backup": res.Backup})
	h.writeJSON(w, 200, map[string]any{"ok": true, "deleted": res.Deleted, "backup": res.Backup, "reloaded": res.Reloaded})
}

func (h *apiHandler) handleConfigGet(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := GetConfig(runner)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, res)
}

type configSaveReq struct {
	HostID  string `json:"hostId"`
	Content string `json:"content"`
	Reload  *bool  `json:"reload"`
}

func (h *apiHandler) handleConfigSave(w http.ResponseWriter, r *http.Request) {
	var req configSaveReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	reload := true
	if req.Reload != nil {
		reload = *req.Reload
	}
	runner, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := SaveConfig(runner, req.Content, reload)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "Nginx: 保存主配置失败："+oe.Msg, map[string]any{"ok": false})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "Nginx: 保存主配置 nginx.conf", map[string]any{"ok": true, "reloaded": res.Reloaded, "backup": res.Backup})
	h.writeJSON(w, 200, map[string]any{"ok": true, "tested": res.Tested, "reloaded": res.Reloaded, "backup": res.Backup})
}

func (h *apiHandler) handleLogs(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := strings.TrimSpace(q.Get("hostId"))
	typ := strings.ToLower(strings.TrimSpace(q.Get("type")))
	if typ == "" {
		typ = "access"
	}
	lines := 200
	if raw := strings.TrimSpace(q.Get("lines")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			lines = n
		} else {
			h.writeErr(w, 400, "lines 参数必须为整数")
			return
		}
	}
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	// Resolve custom log paths from nginx.conf when readable.
	cfgContent := ""
	if cfg, cerr := GetConfig(runner); cerr == nil {
		cfgContent = cfg.Content
	}
	res, err := GetLogs(runner, typ, lines, cfgContent)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleUpstreams(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	cfgContent := ""
	if cfg, cerr := GetConfig(runner); cerr == nil {
		cfgContent = cfg.Content
	}
	res, err := GetUpstreams(runner, cfgContent)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleTemplates(w http.ResponseWriter, r *http.Request) {
	templates := SiteTemplates()
	h.writeJSON(w, 200, map[string]any{"templates": templates})
}

// AuditInstallHint records an audit entry from the frontend after the install
// tool finishes (install itself is audited by the installer).
func AuditInstallHint(hostID, hostName string) {
	d := builtin.GetDeps()
	if d.Audit != nil {
		func() {
			defer func() { _ = recover() }()
			d.Audit("plugin", "Nginx: 通过运维面板发起安装", hostID, hostName, map[string]any{"plugin": "nginx", "toolId": "nginx"})
		}()
	}
}

var _ = time.Second
