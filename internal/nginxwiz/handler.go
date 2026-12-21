package nginxwiz

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/plugins/builtin"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

/* ------------------------------ runner ------------------------------ */

type sshRunner struct {
	conn *sshpkg.Conn
}

func (r *sshRunner) Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error) {
	if r.conn == nil || r.conn.Client == nil {
		return sshpkg.ExecResult{}, errors.New("SSH 连接不可用")
	}
	if timeout <= 0 {
		timeout = 25 * time.Second
	}
	sess, err := r.conn.Client.NewSession()
	if err != nil {
		return sshpkg.ExecResult{}, errors.New(sshpkg.DescribeError(err))
	}
	defer sess.Close()
	const maxBytes = 8 << 20
	var outBuf, errBuf limitedBuf
	outBuf.max = maxBytes
	errBuf.max = maxBytes
	sess.Stdout = &outBuf
	sess.Stderr = &errBuf
	if len(stdin) > 0 {
		sess.Stdin = bytes.NewReader(stdin)
	} else {
		sess.Stdin = bytes.NewReader(nil)
	}
	done := make(chan error, 1)
	go func() { done <- sess.Run(command) }()
	select {
	case err := <-done:
		code := 0
		if err != nil {
			var ee *ssh.ExitError
			if errors.As(err, &ee) {
				code = ee.ExitStatus()
			} else {
				return sshpkg.ExecResult{Code: code, Stdout: outBuf.String(), Stderr: errBuf.String()}, err
			}
		}
		return sshpkg.ExecResult{Code: code, Stdout: outBuf.String(), Stderr: errBuf.String()}, nil
	case <-time.After(timeout):
		_ = sess.Close()
		return sshpkg.ExecResult{Stdout: outBuf.String(), Stderr: errBuf.String()}, errors.New("命令执行超时")
	}
}

type limitedBuf struct {
	bytes.Buffer
	max int
}

func (b *limitedBuf) Write(p []byte) (int, error) {
	if b.Len() < b.max {
		remain := b.max - b.Len()
		if len(p) > remain {
			_, _ = b.Buffer.Write(p[:remain])
		} else {
			_, _ = b.Buffer.Write(p)
		}
	}
	return len(p), nil
}

/* ------------------------------ deps / handler ------------------------------ */

// Deps is the optional override for host services; when zero-valued the
// handler reads builtin.GetDeps() injected by the API layer.
type Deps struct {
	HostCreds func(id string) (any, error)
	Audit     func(typ, message, hostID, hostName string, meta map[string]any)
	Dial      func(rec *models.HostRecord) (*sshpkg.Conn, error) // test hook (optional)
	NewRunner func(rec *models.HostRecord) (Runner, func(), error)
}

// NewHandler returns the http.Handler serving /api/plugins/nginx-wizard/api/*.
func NewHandler(deps builtin.Deps) http.Handler {
	return NewHandlerWithDeps(Deps{HostCreds: deps.HostCreds, Audit: deps.Audit})
}

// NewHandlerWithDeps is NewHandler with an injectable dialer/runner for tests.
func NewHandlerWithDeps(injected Deps) http.Handler {
	h := &apiHandler{injected: injected}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /runtimes", h.handleRuntimes)
	mux.HandleFunc("POST /wizard/plan", h.handlePlan)
	mux.HandleFunc("POST /wizard/create", h.handleCreate)
	mux.HandleFunc("GET /sites", h.handleSites)
	mux.HandleFunc("GET /sites/detail", h.handleSiteDetail)
	mux.HandleFunc("POST /sites/batch", h.handleBatch)
	mux.HandleFunc("POST /backups/create", h.handleBackupCreate)
	mux.HandleFunc("GET /backups", h.handleBackups)
	mux.HandleFunc("POST /backups/restore", h.handleBackupRestore)
	mux.HandleFunc("POST /backups/delete", h.handleBackupDelete)
	mux.HandleFunc("GET /backups/download", h.handleBackupDownload)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" || r.URL.Path == "" {
			h.writeJSON(w, 200, map[string]any{
				"plugin":  "nginx-wizard",
				"name":    "Nginx 建站向导",
				"version": "1.0.0",
				"endpoints": []string{
					"GET /runtimes", "POST /wizard/plan", "POST /wizard/create",
					"GET /sites", "GET /sites/detail", "POST /sites/batch",
					"POST /backups/create", "GET /backups", "POST /backups/restore",
					"POST /backups/delete", "GET /backups/download",
				},
			})
			return
		}
		h.writeErr(w, 404, "接口不存在：/api/plugins/nginx-wizard/api"+r.URL.Path)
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
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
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
	var oe *OpError
	if errors.As(err, &oe) {
		m := map[string]any{}
		for k, v := range oe.Extra {
			m[k] = v
		}
		m["error"] = oe.Msg
		if oe.Details != "" {
			m["details"] = oe.Details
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
		meta["plugin"] = "nginx-wizard"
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
	if len(bytes.TrimSpace(data)) == 0 {
		return errors.New("请求体为空")
	}
	if err := json.Unmarshal(data, dst); err != nil {
		return errors.New("请求体不是合法的 JSON")
	}
	return nil
}

// openHost resolves hostId, loads credentials, dials SSH and returns a runner.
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
	var derr error
	if d.Dial != nil {
		conn, derr = d.Dial(rec)
	} else {
		var release func()
		conn, release, derr = sshpkg.DefaultPool().Get(rec, sshpkg.DefaultOptions)
		if release != nil {
			closer = release
		}
	}
	if derr != nil {
		return nil, nil, nil, errBadGateway("SSH 连接失败：" + sshpkg.DescribeError(derr))
	}
	return &sshRunner{conn: conn}, rec, closer, nil
}

func asOpError(err error) (*OpError, bool) {
	var oe *OpError
	if errors.As(err, &oe) {
		return oe, true
	}
	return nil, false
}

/* ------------------------------ handlers ------------------------------ */

func (h *apiHandler) handleRuntimes(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	rt, err := GetRuntimes(runner, hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, rt)
}

func (h *apiHandler) handlePlan(w http.ResponseWriter, r *http.Request) {
	var req WizardRequest
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	runner, _, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	plan, err := PlanWizard(runner, strings.TrimSpace(req.HostID), &req, nil)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, plan)
}

func (h *apiHandler) handleCreate(w http.ResponseWriter, r *http.Request) {
	var req WizardRequest
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	runner, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := CreateWizard(runner, strings.TrimSpace(req.HostID), &req)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			meta := map[string]any{"name": req.Name, "type": req.Type, "ok": false, "error": oe.Msg}
			if oe.Details != "" {
				meta["details"] = oe.Details
			}
			h.audit(rec.ID, rec.Name, "建站向导: 创建站点 "+req.Name+" 失败："+oe.Msg, meta)
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "建站向导: 创建 "+res.Site.Type+" 站点 "+res.Site.Name, map[string]any{
		"name": res.Site.Name, "type": res.Site.Type, "scope": res.Site.Scope, "domains": res.Site.Domains,
		"listenPort": res.Site.ListenPort, "appPort": res.Site.AppPort, "ok": true,
	})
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
	det, err := GetSiteDetail(runner, scope, name)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, det)
}

func (h *apiHandler) handleBatch(w http.ResponseWriter, r *http.Request) {
	var req BatchRequest
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	runner, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := BatchSites(runner, &req)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			meta := map[string]any{"action": req.Action, "ok": false, "error": oe.Msg}
			if oe.Details != "" {
				meta["details"] = oe.Details
			}
			h.audit(rec.ID, rec.Name, "站点批量管理: "+batchVerb(req.Action)+"失败："+oe.Msg, meta)
		}
		h.writeOpErr(w, err)
		return
	}
	names := make([]string, 0, len(res.Results))
	for _, it := range res.Results {
		names = append(names, it.Name)
	}
	h.audit(rec.ID, rec.Name, "站点批量管理: "+batchVerb(res.Action)+" "+fmt.Sprintf("%d 个站点", len(res.Results)), map[string]any{
		"action": res.Action, "names": names, "ok": true, "reloaded": res.Reloaded,
	})
	h.writeJSON(w, 200, res)
}

func batchVerb(action string) string {
	switch action {
	case "enable":
		return "批量启用"
	case "disable":
		return "批量禁用"
	case "delete":
		return "批量删除"
	case "reload":
		return "重新加载 Nginx"
	}
	return "批量操作"
}

func (h *apiHandler) handleBackupCreate(w http.ResponseWriter, r *http.Request) {
	var req BackupsCreateRequest
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	runner, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := CreateBackup(runner, &req)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "站点备份: 创建备份失败："+oe.Msg, map[string]any{"ok": false, "error": oe.Msg, "note": req.Note})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "站点备份: 创建备份 "+res.Backup.ID, map[string]any{
		"ok": true, "id": res.Backup.ID, "note": res.Backup.Note, "sites": len(res.Backup.Sites), "sizeBytes": res.Backup.SizeBytes,
	})
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleBackups(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := ListBackups(runner)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleBackupRestore(w http.ResponseWriter, r *http.Request) {
	var req BackupsRestoreRequest
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	runner, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := RestoreBackup(runner, &req)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			meta := map[string]any{"ok": false, "id": req.ID, "mode": req.Mode, "error": oe.Msg}
			if oe.Details != "" {
				meta["details"] = oe.Details
			}
			h.audit(rec.ID, rec.Name, "站点备份: 恢复备份 "+req.ID+" 失败："+oe.Msg, meta)
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "站点备份: 恢复备份 "+req.ID, map[string]any{
		"ok": true, "id": req.ID, "mode": req.Mode, "restored": res.Restored, "skipped": res.Skipped,
	})
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleBackupDelete(w http.ResponseWriter, r *http.Request) {
	var req BackupsDeleteRequest
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	runner, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	if err := DeleteBackup(runner, req.ID); err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "站点备份: 删除备份 "+req.ID+" 失败："+oe.Msg, map[string]any{"ok": false, "id": req.ID})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "站点备份: 删除备份 "+req.ID, map[string]any{"ok": true, "id": req.ID})
	h.writeJSON(w, 200, map[string]any{"ok": true, "id": req.ID})
}

func (h *apiHandler) handleBackupDownload(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := strings.TrimSpace(q.Get("hostId"))
	id := q.Get("id")
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	data, filename, err := DownloadBackup(runner, id)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Content-Disposition", `attachment; filename="`+filename+`"`)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(200)
	_, _ = w.Write(data)
}
