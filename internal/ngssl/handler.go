package ngssl

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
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
	Dial      func(rec *models.HostRecord) (*sshpkg.Conn, error)   // test hook (optional)
	NewRunner func(rec *models.HostRecord) (Runner, func(), error) // unit-test hook (optional)
	DataDir   string                                               // override for <DataDir>/nginx-ssl.json (tests); defaults to builtin deps
	Store     *MetaStore                                           // optional explicit store (tests)
}

// NewHandler returns the http.Handler serving /api/plugins/nginx-ssl/api/*.
func NewHandler(deps builtin.Deps) http.Handler {
	return NewHandlerWithDeps(Deps{
		HostCreds: deps.HostCreds,
		Audit:     deps.Audit,
		DataDir:   deps.DataDir,
	})
}

// NewHandlerWithDeps is NewHandler with injectable hooks for tests.
func NewHandlerWithDeps(injected Deps) http.Handler {
	h := &apiHandler{injected: injected}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /overview", h.handleOverview)
	mux.HandleFunc("POST /certbot/install", h.handleCertbotInstall)
	mux.HandleFunc("POST /issue", h.handleIssue)
	mux.HandleFunc("POST /cert", h.handleUploadCert)
	mux.HandleFunc("POST /enable", h.handleForceHTTPS(boolPtr(true)))
	mux.HandleFunc("POST /disable", h.handleForceHTTPS(boolPtr(false)))
	mux.HandleFunc("POST /force-https", h.handleForceHTTPS(nil))
	mux.HandleFunc("POST /renew", h.handleRenew)
	mux.HandleFunc("POST /auto-renew", h.handleAutoRenew)
	mux.HandleFunc("POST /remove", h.handleRemove)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" || r.URL.Path == "" {
			h.writeJSON(w, 200, map[string]any{
				"plugin":  "nginx-ssl",
				"name":    "SSL 证书管理",
				"version": "1.0.0",
				"endpoints": []string{
					"GET /overview", "POST /certbot/install", "POST /issue", "POST /cert",
					"POST /enable", "POST /disable", "POST /force-https", "POST /renew",
					"POST /auto-renew", "POST /remove",
				},
			})
			return
		}
		h.writeErr(w, 404, "接口不存在：/api/plugins/nginx-ssl/api"+r.URL.Path)
	})
	return h.withHeaders(mux)
}

type apiHandler struct {
	injected Deps
	storePtr *MetaStore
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
		for k, v := range oe.Extra {
			if k == "error" {
				continue
			}
			m[k] = v
		}
		h.writeJSON(w, oe.Status, m)
		return
	}
	h.writeErr(w, 500, "服务内部错误："+err.Error())
}

func (h *apiHandler) deps() Deps {
	d := h.injected
	if d.HostCreds == nil || d.Audit == nil || (d.DataDir == "" && d.Store == nil) {
		gd := builtin.GetDeps()
		if d.HostCreds == nil {
			d.HostCreds = gd.HostCreds
		}
		if d.Audit == nil {
			d.Audit = gd.Audit
		}
		if d.DataDir == "" && d.Store == nil {
			d.DataDir = gd.DataDir
		}
	}
	return d
}

// store returns the metadata store; created lazily once per handler instance
// from DataDir so the JSON file lives at <DataDir>/nginx-ssl.json.
func (h *apiHandler) store() *MetaStore {
	if h.storePtr != nil {
		return h.storePtr
	}
	d := h.deps()
	if d.Store != nil {
		h.storePtr = d.Store
		return h.storePtr
	}
	h.storePtr = NewMetaStore(d.DataDir)
	return h.storePtr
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
		meta["plugin"] = "nginx-ssl"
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
		if closer == nil {
			closer = func() {}
		}
		return runner, rec, closer, nil
	}
	var conn *sshpkg.Conn
	closer := func() { _ = conn.Close() }
	if d.Dial != nil {
		conn, err = d.Dial(rec)
	} else {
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

func (h *apiHandler) handleOverview(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := GetOverview(runner, h.store(), hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, res)
}

type hostOnlyReq struct {
	HostID string `json:"hostId"`
}

func (h *apiHandler) handleCertbotInstall(w http.ResponseWriter, r *http.Request) {
	var req hostOnlyReq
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
	res, err := InstallCertbot(runner)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "SSL: 安装 certbot 失败："+oe.Msg, map[string]any{"ok": false, "error": oe.Msg})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "SSL: 安装 certbot 成功", map[string]any{"ok": true, "version": res.Version, "alreadyInstalled": res.AlreadyHave})
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleIssue(w http.ResponseWriter, r *http.Request) {
	var req IssueRequest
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
	res, err := IssueCertificate(runner, h.store(), strings.TrimSpace(req.HostID), req)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			meta := map[string]any{"name": req.Name, "scope": req.Scope, "method": req.Method, "domains": req.Domains, "ok": false, "error": oe.Msg}
			if req.Staging {
				meta["staging"] = true
			}
			h.audit(rec.ID, rec.Name, "SSL: 签发证书 "+req.Name+" 失败："+oe.Msg, meta)
		}
		h.writeOpErr(w, err)
		return
	}
	meta := map[string]any{"name": req.Name, "scope": req.Scope, "method": res.Type, "domains": req.Domains, "ok": true, "backup": res.Backup}
	if res.Cert != nil {
		meta["issuer"] = res.Cert.Issuer
		meta["notAfter"] = res.Cert.NotAfter
		meta["fingerprint"] = res.Cert.Fingerprint
	}
	h.audit(rec.ID, rec.Name, "SSL: 签发证书 "+req.Name+"（"+res.Type+"）", meta)
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleUploadCert(w http.ResponseWriter, r *http.Request) {
	var req UploadCertRequest
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	// Fingerprint computed before any processing; PEM contents are never logged.
	certFP := ""
	if strings.TrimSpace(req.CertPEM) != "" {
		certFP = PEMFingerprint([]byte(NormalizePEM(req.CertPEM)))
	}
	// Scrub private key material from request fields after fingerprinting so it
	// cannot accidentally leak through later code paths / audit.
	runner, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		// Clear sensitive fields before returning.
		req.KeyPEM = ""
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := UploadCert(runner, h.store(), strings.TrimSpace(req.HostID), req)
	// Drop key material immediately.
	req.KeyPEM = ""
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "SSL: 上传证书 "+req.Name+" 失败："+oe.Msg, map[string]any{
				"name": req.Name, "scope": req.Scope, "ok": false, "error": oe.Msg, "certFingerprint": certFP,
			})
		}
		h.writeOpErr(w, err)
		return
	}
	meta := map[string]any{"name": req.Name, "scope": req.Scope, "type": "custom", "ok": true, "backup": res.Backup, "certFingerprint": certFP}
	if res.Cert != nil {
		meta["issuer"] = res.Cert.Issuer
		meta["subject"] = res.Cert.Subject
		meta["domains"] = res.Cert.SANs
		meta["notAfter"] = res.Cert.NotAfter
		meta["serial"] = res.Cert.Serial
		if res.Cert.Fingerprint != "" {
			meta["fingerprint"] = res.Cert.Fingerprint
		}
	}
	h.audit(rec.ID, rec.Name, "SSL: 上传自定义证书 "+req.Name, meta)
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleForceHTTPS(forced *bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var req ForceHTTPSRequest
		if err := h.readJSON(r, &req); err != nil {
			h.writeErr(w, 400, err.Error())
			return
		}
		if forced != nil {
			v := *forced
			req.Enabled = &v
		}
		runner, rec, closeFn, err := h.openHost(req.HostID)
		if err != nil {
			h.writeOpErr(w, err)
			return
		}
		defer closeFn()
		res, err := SetForceHTTPS(runner, h.store(), strings.TrimSpace(req.HostID), req)
		if err != nil {
			if oe, ok := asOpError(err); ok {
				h.audit(rec.ID, rec.Name, "SSL: 设置强制 HTTPS "+req.Name+" 失败："+oe.Msg, map[string]any{
					"name": req.Name, "scope": req.Scope, "enabled": req.Enabled != nil && *req.Enabled, "ok": false, "error": oe.Msg,
				})
			}
			h.writeOpErr(w, err)
			return
		}
		verb := "关闭"
		if res.ForceHTTPS {
			verb = "启用"
		}
		h.audit(rec.ID, rec.Name, "SSL: "+verb+"强制 HTTPS "+req.Name, map[string]any{
			"name": req.Name, "scope": req.Scope, "enabled": res.ForceHTTPS, "ok": true, "backup": res.Backup,
		})
		h.writeJSON(w, 200, res)
	}
}

func (h *apiHandler) handleRenew(w http.ResponseWriter, r *http.Request) {
	var req RenewRequest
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
	res, err := RenewCertificates(runner, h.store(), strings.TrimSpace(req.HostID), req)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "SSL: 续期证书 "+req.Name+" 失败："+oe.Msg, map[string]any{
				"name": req.Name, "scope": req.Scope, "all": req.All, "ok": false, "error": oe.Msg,
			})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "SSL: 续期证书检查", map[string]any{
		"name": req.Name, "scope": req.Scope, "all": req.All, "renewed": res.Renewed, "ok": true,
	})
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleAutoRenew(w http.ResponseWriter, r *http.Request) {
	var req AutoRenewRequest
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
	res, err := SetAutoRenew(runner, h.store(), strings.TrimSpace(req.HostID), req)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "SSL: 设置自动续期 "+req.Name+" 失败："+oe.Msg, map[string]any{
				"name": req.Name, "scope": req.Scope, "ok": false, "error": oe.Msg,
			})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "SSL: 自动续期 "+req.Name+" "+boolLabel(res.Enabled), map[string]any{
		"name": req.Name, "scope": req.Scope, "enabled": res.Enabled, "ok": true,
	})
	h.writeJSON(w, 200, res)
}

func boolPtr(b bool) *bool { return &b }

func boolLabel(b bool) string {
	if b {
		return "启用"
	}
	return "关闭"
}

func (h *apiHandler) handleRemove(w http.ResponseWriter, r *http.Request) {
	var req RemoveRequest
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
	res, err := RemoveSSL(runner, h.store(), strings.TrimSpace(req.HostID), req)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "SSL: 移除 SSL 配置 "+req.Name+" 失败："+oe.Msg, map[string]any{
				"name": req.Name, "scope": req.Scope, "deleteFiles": req.DeleteFiles, "ok": false, "error": oe.Msg,
			})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "SSL: 移除站点 "+req.Name+" 的 SSL 配置", map[string]any{
		"name": req.Name, "scope": req.Scope, "deleteFiles": req.DeleteFiles, "dirRemoved": res.DirRemoved,
		"filesDir": res.FilesDir, "ok": true, "backup": res.Backup,
	})
	h.writeJSON(w, 200, res)
}

var _ = time.Second
