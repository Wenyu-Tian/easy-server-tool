package api

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"mime"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/auth"
	"github.com/nebula-console/nebula/internal/installer"
	"github.com/nebula-console/nebula/internal/plugins"
	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

func osOpen(p string) (*os.File, error) { return os.Open(p) }

func decodeB64(s string) ([]byte, error) {
	b, err := base64.StdEncoding.DecodeString(s)
	if err == nil {
		return b, nil
	}
	return base64.RawStdEncoding.DecodeString(s)
}

var pluginNetDialer = &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}

func contextDeadlineExceeded() error { return context.DeadlineExceeded }

/* ---------------- route registration ---------------- */

func (s *Server) registerPluginRoutes(m *http.ServeMux) {
	// Static / collection routes first (literal segments are more specific than {id}).
	m.HandleFunc("GET /api/plugins", s.handlePluginList)
	m.HandleFunc("GET /api/plugins/contributions", s.handlePluginContributions)
	m.HandleFunc("GET /api/plugins/samples", s.handlePluginSamples)
	m.HandleFunc("POST /api/plugins/install", s.handlePluginInstall)
	m.HandleFunc("POST /api/plugins/{id}/upgrade", s.handlePluginUpgrade)

	m.HandleFunc("GET /api/plugins/{id}", s.handlePluginGet)
	m.HandleFunc("POST /api/plugins/{id}/enable", s.handlePluginEnable)
	m.HandleFunc("POST /api/plugins/{id}/disable", s.handlePluginDisable)
	m.HandleFunc("POST /api/plugins/{id}/restart", s.handlePluginRestart)
	m.HandleFunc("DELETE /api/plugins/{id}", s.handlePluginUninstall)
	m.HandleFunc("GET /api/plugins/{id}/logs", s.handlePluginLogs)
	m.HandleFunc("GET /api/plugins/{id}/health", s.handlePluginHealth)

	// Frontend assets (GET/HEAD only; other methods reach the handler and get 405).
	m.HandleFunc("/api/plugins/{id}/assets/{path...}", s.handlePluginAsset)
	m.HandleFunc("/api/plugins/{id}/assets", s.handlePluginAsset)

	// Backend API proxy (sidecar or native built-in handler), any method.
	m.HandleFunc("/api/plugins/{id}/api/{path...}", s.handlePluginAPIProxy)
	m.HandleFunc("/api/plugins/{id}/api", s.handlePluginAPIProxy)
}

func pluginErrStatus(err error) int {
	return plugins.StatusOf(err)
}

/* ---------------- GET /api/plugins ---------------- */

func (s *Server) handlePluginList(w http.ResponseWriter, r *http.Request) {
	if s.plugins == nil {
		writeJSON(w, 200, map[string]any{"plugins": []plugins.PluginView{}})
		return
	}
	list := s.plugins.List()
	if list == nil {
		list = []plugins.PluginView{}
	}
	writeJSON(w, 200, map[string]any{"plugins": list})
}

/* ---------------- GET /api/plugins/contributions ---------------- */

func (s *Server) handlePluginContributions(w http.ResponseWriter, r *http.Request) {
	if s.plugins == nil {
		writeJSON(w, 200, plugins.Contributions{
			Tools:        []plugins.ToolContribution{},
			Themes:       []plugins.ThemeContribution{},
			Snippets:     []plugins.SnippetContribution{},
			Panels:       []plugins.PanelContribution{},
			TerminalMenu: []plugins.TerminalMenuContribution{},
		})
		return
	}
	writeJSON(w, 200, s.plugins.Contributions())
}

/* ---------------- GET /api/plugins/samples ---------------- */

func (s *Server) handlePluginSamples(w http.ResponseWriter, r *http.Request) {
	if s.plugins == nil {
		writeJSON(w, 200, map[string]any{"samples": []plugins.SamplePlugin{}})
		return
	}
	samples := s.plugins.Samples()
	if samples == nil {
		samples = []plugins.SamplePlugin{}
	}
	writeJSON(w, 200, map[string]any{"samples": samples})
}

/* ---------------- POST /api/plugins/install & upgrade ---------------- */

func (s *Server) handlePluginInstall(w http.ResponseWriter, r *http.Request) {
	s.doPluginInstall(w, r, false)
}

func (s *Server) handlePluginUpgrade(w http.ResponseWriter, r *http.Request) {
	s.doPluginInstall(w, r, true)
}

func queryEnable(r *http.Request, def bool) bool {
	if r.URL.Query().Has("enable") {
		v := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("enable")))
		return !(v == "0" || v == "false" || v == "no" || v == "off")
	}
	return def
}

func (s *Server) doPluginInstall(w http.ResponseWriter, r *http.Request, upgrade bool) {
	if s.plugins == nil {
		writeErr(w, 503, "插件系统未初始化")
		return
	}
	upgradeID := ""
	if upgrade {
		upgradeID = pathParam(r, "id")
	}
	enable := queryEnable(r, true)
	ct := strings.ToLower(r.Header.Get("Content-Type"))

	var (
		view   plugins.PluginView
		status int
		err    error
		source = "upload"
	)

	switch {
	case strings.HasPrefix(ct, "multipart/form-data"):
		if err := r.ParseMultipartForm(plugins.MaxZipBytes + (1 << 20)); err != nil {
			writeErr(w, 400, "解析上传表单失败：请上传不超过 20MB 的 zip 插件包")
			return
		}
		if r.MultipartForm != nil {
			defer r.MultipartForm.RemoveAll()
		}
		if r.FormValue("enable") != "" {
			v := strings.ToLower(strings.TrimSpace(r.FormValue("enable")))
			enable = !(v == "0" || v == "false" || v == "no" || v == "off")
		}
		file, hdr, ferr := r.FormFile("file")
		if ferr != nil {
			writeErr(w, 400, "缺少上传文件字段 file（需为 zip 插件包）")
			return
		}
		defer file.Close()
		if hdr != nil && hdr.Size > plugins.MaxZipBytes {
			writeErr(w, 400, "插件包过大：最大允许 20MB")
			return
		}
		data, rerr := io.ReadAll(io.LimitReader(file, plugins.MaxZipBytes+1))
		if rerr != nil {
			writeErr(w, 400, "读取上传文件失败")
			return
		}
		if len(data) > plugins.MaxZipBytes {
			writeErr(w, 400, "插件包过大：最大允许 20MB")
			return
		}
		if upgrade {
			view, status, err = s.installUpgradeZip(data, source, enable, upgradeID)
		} else {
			view, status, err = s.plugins.InstallZip(data, source, enable, false)
		}
	default:
		var body struct {
			URL       string `json:"url"`
			ZipBase64 string `json:"zipBase64"`
			Sample    string `json:"sample"`
			Enable    *bool  `json:"enable"`
		}
		if err := readJSONBody(r, &body); err != nil {
			writeErr(w, 400, "请求体不是合法的 JSON（需为 {\"url\":...}、{\"zipBase64\":...} 或 {\"sample\":...}）")
			return
		}
		if body.Enable != nil {
			enable = *body.Enable
		}
		switch {
		case strings.TrimSpace(body.Sample) != "":
			source = "sample"
			if upgrade {
				writeErr(w, 400, "示例插件不支持升级接口")
				return
			}
			view, status, err = s.plugins.InstallSample(strings.TrimSpace(body.Sample), enable)
		case strings.TrimSpace(body.ZipBase64) != "":
			source = "upload"
			if upgrade {
				data, derr := decodeBase64Zip(body.ZipBase64)
				if derr != nil {
					writeErr(w, 400, derr.Error())
					return
				}
				view, status, err = s.installUpgradeZip(data, source, enable, upgradeID)
			} else {
				view, status, err = s.plugins.InstallBase64(body.ZipBase64, enable)
			}
		case strings.TrimSpace(body.URL) != "":
			data, derr := plugins.DownloadZip(body.URL)
			if derr != nil {
				writeErr(w, pluginErrStatus(derr), derr.Error())
				return
			}
			u, _ := url.Parse(strings.TrimSpace(body.URL))
			source = "url"
			if u != nil && u.Host != "" {
				source = "url:" + u.Host
			}
			if upgrade {
				view, status, err = s.installUpgradeZip(data, source, enable, upgradeID)
			} else {
				view, status, err = s.plugins.InstallZip(data, source, enable, false)
			}
		default:
			writeErr(w, 400, "请提供 plugin.json 插件包：上传 zip 文件、zipBase64、url 或 sample 之一")
			return
		}
	}
	if err != nil {
		writeErr(w, pluginErrStatus(err), err.Error())
		return
	}
	action := "安装插件"
	if upgrade {
		action = "升级插件"
	}
	msg := action + " " + view.Name + " " + view.Version + "（" + view.ID + "）"
	s.audit("plugin", msg, "", "", map[string]any{
		"pluginId": view.ID,
		"version":  view.Version,
		"action":   map[bool]string{true: "upgrade", false: "install"}[upgrade],
		"source":   source,
		"enabled":  view.Enabled,
		"status":   view.Status,
	})
	if view.Status == plugins.StatusError && view.LastError != "" {
		writeJSON(w, status, map[string]any{"plugin": view, "warning": "插件已安装，但后端启动失败：" + view.LastError})
		return
	}
	writeJSON(w, status, map[string]any{"plugin": view})
}

func decodeBase64Zip(b64 string) ([]byte, error) {
	b64 = strings.TrimSpace(b64)
	if idx := strings.Index(b64, ","); strings.HasPrefix(b64, "data:") && idx > 0 {
		b64 = b64[idx+1:]
	}
	data, err := decodeB64(b64)
	if err != nil {
		return nil, errors.New("zipBase64 不是合法的 Base64 数据")
	}
	return data, nil
}

func (s *Server) installUpgradeZip(data []byte, source string, enable bool, id string) (plugins.PluginView, int, error) {
	if _, err := s.plugins.Get(id); err != nil {
		return plugins.PluginView{}, 404, errors.New("插件「" + id + "」不存在，无法升级")
	}
	mid, err := plugins.PeekManifestID(data)
	if err != nil {
		return plugins.PluginView{}, plugins.StatusOf(err), err
	}
	if mid != id {
		return plugins.PluginView{}, 400, errors.New("升级包中的插件 id（" + mid + "）与目标插件（" + id + "）不一致")
	}
	return s.plugins.InstallZip(data, source, enable, true)
}

/* ---------------- GET /api/plugins/{id} ---------------- */

func (s *Server) handlePluginGet(w http.ResponseWriter, r *http.Request) {
	if s.plugins == nil {
		writeErr(w, 404, "插件系统未初始化")
		return
	}
	id := pathParam(r, "id")
	v, err := s.plugins.Get(id)
	if err != nil {
		writeErr(w, pluginErrStatus(err), err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"plugin": v})
}

/* ---------------- enable / disable / restart ---------------- */

func (s *Server) handlePluginEnable(w http.ResponseWriter, r *http.Request) {
	if s.plugins == nil {
		writeErr(w, 503, "插件系统未初始化")
		return
	}
	id := pathParam(r, "id")
	v, err := s.plugins.Enable(id)
	if err != nil {
		writeErr(w, pluginErrStatus(err), err.Error())
		return
	}
	s.audit("plugin", "启用插件 "+v.Name+"（"+v.ID+"）", "", "", map[string]any{"pluginId": v.ID, "action": "enable"})
	resp := map[string]any{"plugin": v}
	if v.Status == plugins.StatusError && v.LastError != "" {
		resp["warning"] = "插件已启用，但后端启动失败：" + v.LastError
	}
	writeJSON(w, 200, resp)
}

func (s *Server) handlePluginDisable(w http.ResponseWriter, r *http.Request) {
	if s.plugins == nil {
		writeErr(w, 503, "插件系统未初始化")
		return
	}
	id := pathParam(r, "id")
	v, err := s.plugins.Disable(id)
	if err != nil {
		writeErr(w, pluginErrStatus(err), err.Error())
		return
	}
	s.audit("plugin", "禁用插件 "+v.Name+"（"+v.ID+"）", "", "", map[string]any{"pluginId": v.ID, "action": "disable"})
	writeJSON(w, 200, map[string]any{"plugin": v})
}

func (s *Server) handlePluginRestart(w http.ResponseWriter, r *http.Request) {
	if s.plugins == nil {
		writeErr(w, 503, "插件系统未初始化")
		return
	}
	id := pathParam(r, "id")
	v, err := s.plugins.Restart(id)
	if err != nil {
		writeErr(w, pluginErrStatus(err), err.Error())
		return
	}
	s.audit("plugin", "重启插件 "+v.Name+"（"+v.ID+"）", "", "", map[string]any{"pluginId": v.ID, "action": "restart"})
	resp := map[string]any{"plugin": v}
	if v.Status == plugins.StatusError && v.LastError != "" {
		resp["warning"] = "插件重启失败：" + v.LastError
	}
	writeJSON(w, 200, resp)
}

/* ---------------- DELETE /api/plugins/{id} ---------------- */

func (s *Server) handlePluginUninstall(w http.ResponseWriter, r *http.Request) {
	if s.plugins == nil {
		writeErr(w, 503, "插件系统未初始化")
		return
	}
	id := pathParam(r, "id")
	v, err := s.plugins.Get(id)
	if err != nil {
		writeErr(w, pluginErrStatus(err), err.Error())
		return
	}
	if err := s.plugins.Uninstall(id); err != nil {
		writeErr(w, pluginErrStatus(err), err.Error())
		return
	}
	s.audit("plugin", "卸载插件 "+v.Name+" "+v.Version+"（"+v.ID+"）", "", "", map[string]any{"pluginId": id, "version": v.Version, "action": "uninstall"})
	writeJSON(w, 200, map[string]any{"ok": true, "id": id})
}

/* ---------------- GET /api/plugins/{id}/logs ---------------- */

func (s *Server) handlePluginLogs(w http.ResponseWriter, r *http.Request) {
	if s.plugins == nil {
		writeErr(w, 404, "插件系统未初始化")
		return
	}
	id := pathParam(r, "id")
	n, _ := strconv.Atoi(queryStr(r, "lines", "200"))
	if n <= 0 {
		n = 200
	}
	if n > 2000 {
		n = 2000
	}
	resp, err := s.plugins.Logs(id, n)
	if err != nil {
		writeErr(w, pluginErrStatus(err), err.Error())
		return
	}
	if resp.Lines == nil {
		resp.Lines = []plugins.LogLine{}
	}
	writeJSON(w, 200, resp)
}

/* ---------------- GET /api/plugins/{id}/health ---------------- */

func (s *Server) handlePluginHealth(w http.ResponseWriter, r *http.Request) {
	if s.plugins == nil {
		writeErr(w, 404, "插件系统未初始化")
		return
	}
	id := pathParam(r, "id")
	res, err := s.plugins.Health(id)
	if err != nil {
		writeErr(w, pluginErrStatus(err), err.Error())
		return
	}
	writeJSON(w, 200, res)
}

/* ---------------- assets ---------------- */

var pluginAssetContentTypes = map[string]string{
	".html":  "text/html; charset=utf-8",
	".htm":   "text/html; charset=utf-8",
	".js":    "text/javascript; charset=utf-8",
	".mjs":   "text/javascript; charset=utf-8",
	".css":   "text/css; charset=utf-8",
	".json":  "application/json; charset=utf-8",
	".svg":   "image/svg+xml",
	".png":   "image/png",
	".jpg":   "image/jpeg",
	".jpeg":  "image/jpeg",
	".gif":   "image/gif",
	".webp":  "image/webp",
	".ico":   "image/x-icon",
	".woff":  "font/woff",
	".woff2": "font/woff2",
	".ttf":   "font/ttf",
	".wasm":  "application/wasm",
	".txt":   "text/plain; charset=utf-8",
	".map":   "application/json; charset=utf-8",
	".wav":   "audio/wav",
	".mp3":   "audio/mpeg",
	".mp4":   "video/mp4",
}

func (s *Server) handlePluginAsset(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		writeErr(w, 405, "仅支持 GET/HEAD 请求")
		return
	}
	if s.plugins == nil {
		writeErr(w, 404, "插件系统未初始化")
		return
	}
	id := pathParam(r, "id")
	rel := pathParam(r, "path")
	// Reject encoded traversal in the raw path before Go's decoding hides it.
	raw := strings.ToLower(r.URL.EscapedPath())
	if strings.Contains(raw, "%2e") || strings.Contains(raw, "%5c") || strings.Contains(raw, "..") {
		writeErr(w, 400, "非法的资源路径")
		return
	}
	file, err := s.plugins.AssetPath(id, rel)
	if err != nil {
		writeErr(w, pluginErrStatus(err), err.Error())
		return
	}
	f, err := osOpen(file)
	if err != nil {
		writeErr(w, 404, "资源不存在")
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		writeErr(w, 404, "资源不存在")
		return
	}
	ext := strings.ToLower(path.Ext(file))
	ctype := pluginAssetContentTypes[ext]
	if ctype == "" {
		ctype = mime.TypeByExtension(ext)
	}
	if ctype == "" {
		ctype = "application/octet-stream"
	}
	if ext == ".html" || ext == ".htm" {
		// Plugin HTML documents are loaded inside a sandboxed iframe; they may
		// only execute their own scripts and talk to the host via postMessage.
		w.Header().Set("X-Content-Type-Options", "nosniff")
	}
	w.Header().Set("Content-Type", ctype)
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if ext == ".html" || ext == ".htm" || ext == ".js" || ext == ".mjs" || ext == ".css" || ext == ".json" {
		// Escape hatch for an iframe loaded directly (sandboxed iframes still
		// inherit the host origin for subresources under allow-same-origin).
	}
	http.ServeContent(w, r, path.Base(file), st.ModTime(), f)
}

/* ---------------- backend API proxy ---------------- */

// pluginProxyUserID resolves the operator identity injected as X-Nebula-User-Id
// into plugin backend requests. It reads the auth context attached by authWrap:
// session-backed requests map to the configured admin user, API tokens map to
// their name (falling back to id), and unauthenticated/disabled-auth requests
// fall back to "local".
func pluginProxyUserID(r *http.Request) string {
	if r == nil {
		return "local"
	}
	ctx := currentAuth(r)
	if ctx == nil {
		return "local"
	}
	id := ""
	if ctx.session != nil {
		id = auth.DefaultUser
	} else if ctx.token != nil {
		id = strings.TrimSpace(ctx.token.Name)
		if id == "" {
			id = strings.TrimSpace(ctx.token.ID)
		}
	}
	id = sanitizeHeaderValue(id)
	if id == "" {
		return "local"
	}
	return id
}

// sanitizeHeaderValue strips control characters so a token name can never
// inject header lines or break the reverse proxy round trip.
func sanitizeHeaderValue(s string) string {
	return strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, strings.TrimSpace(s))
}

func (s *Server) handlePluginAPIProxy(w http.ResponseWriter, r *http.Request) {
	if s.plugins == nil {
		writeErr(w, 404, "插件系统未初始化")
		return
	}
	id := pathParam(r, "id")
	exists, enabled, isBuiltin, mode, port, token := s.plugins.Runtime(id)
	if !exists {
		writeErr(w, 404, "插件「"+id+"」不存在")
		return
	}
	if !enabled {
		writeErr(w, 409, "插件「"+id+"」未启用，请先在插件管理中启用")
		return
	}
	if mode == "native" || isBuiltin {
		h := builtin.NativeHandler(id)
		if h == nil {
			writeErr(w, 404, "内置插件「"+id+"」未注册后端处理器")
			return
		}
		prefix := "/api/plugins/" + id + "/api"
		rest := strings.TrimPrefix(r.URL.Path, prefix)
		if rest == "" {
			rest = "/"
		}
		req := r.Clone(r.Context())
		u := *r.URL
		u.Path = rest
		if r.URL.RawPath != "" {
			u.RawPath = strings.TrimPrefix(r.URL.RawPath, prefix)
			if u.RawPath == "" {
				u.RawPath = "/"
			}
		}
		req.URL = &u
		req.Header.Set("X-Nebula-Plugin-Id", id)
		req.Header.Set("X-Nebula-User-Id", pluginProxyUserID(r))
		h.ServeHTTP(w, req)
		return
	}
	if mode != "sidecar" {
		writeErr(w, 404, "插件「"+id+"」没有后端服务")
		return
	}
	if port <= 0 || token == "" {
		v, _ := s.plugins.Get(id)
		detail := "sidecar 未运行"
		if v.LastError != "" {
			detail = v.LastError
		}
		writeErr(w, 503, "插件「"+id+"」的后端服务未运行："+detail)
		return
	}
	// Sidecar URL convention: plugin backend endpoints live under /api/*.
	// Host path /api/plugins/{id}/api/foo is proxied to the sidecar as /api/foo
	// (the /api/plugins/{id} prefix is stripped); the bare .../api root maps to /api.
	prefix := "/api/plugins/" + id
	rest := strings.TrimPrefix(r.URL.Path, prefix)
	if rest == "" || rest == "/" {
		rest = "/api"
	}
	if !strings.HasPrefix(rest, "/") {
		rest = "/" + rest
	}
	target := &url.URL{Scheme: "http", Host: "127.0.0.1:" + strconv.Itoa(port)}
	proxy := &httputil.ReverseProxy{
		FlushInterval: -1, // stream SSE without buffering
		Transport:     pluginProxyTransport,
		Director: func(req *http.Request) {
			req.URL.Scheme = target.Scheme
			req.URL.Host = target.Host
			req.URL.Path = rest
			req.URL.RawPath = ""
			req.Host = target.Host
			// Strip the caller-supplied token header; the host always injects its own.
			req.Header.Del("X-Nebula-Plugin-Token")
			req.Header.Set("X-Nebula-Plugin-Token", token)
			req.Header.Set("X-Nebula-Plugin-Id", id)
			req.Header.Set("X-Nebula-User-Id", pluginProxyUserID(req))
		},
		ErrorHandler: func(rw http.ResponseWriter, req *http.Request, err error) {
			msg := "插件后端请求失败"
			if errors.Is(err, contextDeadlineExceeded()) {
				msg = "插件后端请求超时"
			}
			writeErr(rw, 502, msg+"："+err.Error())
		},
	}
	proxy.ServeHTTP(w, r)
}

var pluginProxyTransport = &http.Transport{
	Proxy:       nil,
	DialContext: pluginNetDialer.DialContext,
	// 30s to receive response headers; streaming bodies (SSE) are not cut off.
	ResponseHeaderTimeout: 30 * time.Second,
	IdleConnTimeout:       60 * time.Second,
	MaxIdleConnsPerHost:   8,
	DisableCompression:    true,
}

// pluginToolsForInstaller adapts the plugin manager's tool contributions to
// installer.ExternalTool values (used by the external tools provider).
func pluginToolsForInstaller(m *plugins.Manager) []installer.ExternalTool {
	if m == nil {
		return nil
	}
	src := m.InstallerTools()
	out := make([]installer.ExternalTool, 0, len(src))
	for _, t := range src {
		out = append(out, installer.ExternalTool{
			InstallerTool: installer.InstallerTool{
				ID:          t.ID,
				Name:        t.Name,
				Tagline:     t.Tagline,
				Description: t.Description,
				Category:    t.Category,
				Icon:        t.Icon,
				Color:       t.Color,
				Bin:         t.Bin,
				VersionCmd:  t.VersionCmd,
				Method:      t.Method,
				Pkg:         t.Pkg,
				Featured:    t.Featured,
				NeedsNode:   t.NeedsNode,
				NeedsSudo:   t.NeedsSudo,
				Eta:         t.Eta,
				Note:        t.Note,
			},
			PluginID: t.PluginID,
		})
	}
	return out
}
