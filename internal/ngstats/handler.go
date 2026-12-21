package ngstats

import (
	"encoding/json"
	"errors"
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
	// NewRunner replaces SSH dialing entirely (unit-test hook; optional).
	NewRunner func(rec *models.HostRecord) (Runner, func(), error)
}

// NewHandler returns the http.Handler serving /api/plugins/nginx-stats/api/*.
func NewHandler(deps builtin.Deps) http.Handler {
	return NewHandlerWithDeps(Deps{HostCreds: deps.HostCreds, Audit: deps.Audit})
}

// NewHandlerWithDeps is NewHandler with an injectable runner for tests.
func NewHandlerWithDeps(injected Deps) http.Handler {
	h := &apiHandler{
		injected: injected,
		settings: SettingsFromEnv(),
		cache:    NewCache(SettingsFromEnv().CacheTTL),
		now:      time.Now,
	}
	mux := http.NewServeMux()
	h.mux = mux
	mux.HandleFunc("GET /logs/sources", h.handleSources)
	mux.HandleFunc("GET /analyze", h.handleAnalyze)
	mux.HandleFunc("GET /errors", h.handleErrors)
	mux.HandleFunc("POST /clear-cache", h.handleClearCache)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" || r.URL.Path == "" {
			h.writeJSON(w, 200, map[string]any{
				"plugin":  "nginx-stats",
				"name":    "Nginx 访问日志分析",
				"version": "1.0.0",
				"endpoints": []string{
					"GET /logs/sources?hostId=",
					"GET /analyze?hostId=&range=1h|6h|24h|7d|all&site=&limit=&source=all|web&refresh=1",
					"GET /errors?hostId=&range=&limit=&site=&refresh=1",
					"POST /clear-cache",
				},
			})
			return
		}
		h.writeErr(w, 404, "接口不存在：/api/plugins/nginx-stats/api"+r.URL.Path)
	})
	return h
}

type apiHandler struct {
	injected Deps
	settings Settings
	cache    *Cache
	now      func() time.Time
	mux      *http.ServeMux
}

func (h *apiHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.withHeaders(h.mux).ServeHTTP(w, r)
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
		h.writeErr(w, oe.Status, oe.Msg)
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
		runner, closer, rerr := d.NewRunner(rec)
		if rerr != nil {
			if oe, ok := asOpError(rerr); ok {
				return nil, nil, nil, oe
			}
			return nil, nil, nil, errBadGateway("SSH 连接失败：" + sshpkg.DescribeError(rerr))
		}
		return runner, rec, closer, nil
	}
	conn, release, derr := sshpkg.DefaultPool().Get(rec, sshpkg.DefaultOptions)
	if derr != nil {
		return nil, nil, nil, errBadGateway("SSH 连接失败：" + sshpkg.DescribeError(derr))
	}
	closer := func() {
		if release != nil {
			release()
		} else if conn != nil {
			_ = conn.Close()
		}
	}
	return &sshRunner{conn: conn}, rec, closer, nil
}

/* ------------------------------ handlers ------------------------------ */

func (h *apiHandler) handleSources(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := strings.TrimSpace(q.Get("hostId"))
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, _, err := DiscoverLogs(runner)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, res)
}

// AnalyzeResponse wraps AnalyzeResult with extra sample metadata for the UI.
type AnalyzeResponse struct {
	*AnalyzeResult
	MaxLines    int           `json:"maxLines"`
	Cached      bool          `json:"cached"`
	Available   bool          `json:"available"`
	Site        string        `json:"site,omitempty"`
	LogFile     string        `json:"logFile,omitempty"`
	SourceFiles []LogFileInfo `json:"sourceFiles"`
}

func (h *apiHandler) handleAnalyze(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := strings.TrimSpace(q.Get("hostId"))
	rangeSpec, ok := ParseRange(q.Get("range"))
	if !ok {
		h.writeErr(w, 400, "不支持的 range 参数（仅支持 1h / 6h / 24h / 7d / all）")
		return
	}
	limit := 10
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n <= 0 || n > 100 {
			h.writeErr(w, 400, "limit 参数必须为 1–100 的整数")
			return
		}
		limit = n
	}
	source := strings.ToLower(strings.TrimSpace(q.Get("source")))
	if source == "" {
		source = "all"
	}
	if source != "all" && source != "web" {
		h.writeErr(w, 400, "不支持的 source 参数（仅支持 all 或 web）")
		return
	}
	site := strings.TrimSpace(q.Get("site"))
	logFile := strings.TrimSpace(q.Get("logFile"))
	if logFile != "" && !IsAllowedLogPath(logFile) {
		h.writeErr(w, 400, "非法日志路径：仅允许读取 Nginx 配置解析出的已知日志文件")
		return
	}
	refresh := q.Get("refresh") == "1" || strings.EqualFold(q.Get("refresh"), "true")

	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()

	col, cached, err := h.collectAccess(runner, hostID, site, logFile, refresh)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	res := Analyze(col.Entries, col.LinesSkip, AnalyzeOptions{
		Range:   rangeSpec,
		Now:     h.now(),
		Limit:   limit,
		Source:  source,
		Paths:   col.SourcePath,
		Notices: col.Notices,
	})
	// Merge discovered file sizes for the source status bar.
	resp := AnalyzeResponse{
		AnalyzeResult: res,
		MaxLines:      h.settings.MaxLines,
		Cached:        cached,
		Available:     col.Available,
		Site:          site,
		LogFile:       logFile,
		SourceFiles:   col.Matched,
	}
	if resp.SourceFiles == nil {
		resp.SourceFiles = []LogFileInfo{}
	}
	h.writeJSON(w, 200, resp)
}

func (h *apiHandler) collectAccess(runner Runner, hostID, site, logFile string, refresh bool) (*AccessCollection, bool, error) {
	key := "access|" + hostID + "|" + site + "|" + logFile
	if !refresh {
		if v, ok := h.cache.Get(key); ok {
			if col, ok2 := v.(*AccessCollection); ok2 {
				return col, true, nil
			}
		}
	}
	col, err := CollectAccess(runner, h.cache, hostID, site, logFile, h.settings, refresh)
	if err != nil {
		return nil, false, err
	}
	return col, false, nil
}

func (h *apiHandler) handleErrors(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := strings.TrimSpace(q.Get("hostId"))
	rangeSpec, ok := ParseRange(q.Get("range"))
	if !ok {
		h.writeErr(w, 400, "不支持的 range 参数（仅支持 1h / 6h / 24h / 7d / all）")
		return
	}
	limit := 100
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n <= 0 || n > 1000 {
			h.writeErr(w, 400, "limit 参数必须为 1–1000 的整数")
			return
		}
		limit = n
	}
	site := strings.TrimSpace(q.Get("site"))
	logFile := strings.TrimSpace(q.Get("logFile"))
	if logFile != "" && !IsAllowedLogPath(logFile) {
		h.writeErr(w, 400, "非法日志路径：仅允许读取 Nginx 配置解析出的已知错误日志文件")
		return
	}
	refresh := q.Get("refresh") == "1" || strings.EqualFold(q.Get("refresh"), "true")

	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()

	col, err := CollectErrors(runner, h.cache, hostID, site, logFile, h.settings, refresh)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	sum := SummarizeErrors(col.Lines, AnalyzeOptions{
		Range:   rangeSpec,
		Now:     h.now(),
		Limit:   limit,
		Paths:   col.Paths,
		Notices: col.Notices,
	})
	sum.Truncated = col.Truncated
	sum.Available = len(col.Paths) > 0
	sum.Site = site
	sum.LogFile = logFile
	sum.Range = rangeSpec.Key
	sum.RangeLabel = rangeSpec.RangeLabel()
	h.writeJSON(w, 200, sum)
}

func (h *apiHandler) handleClearCache(w http.ResponseWriter, r *http.Request) {
	var req struct {
		HostID string `json:"hostId"`
	}
	if r.Body != nil {
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
		if err := dec.Decode(&req); err != nil && !errors.Is(err, http.ErrBodyReadAfterClose) {
			// Body is optional for clear-cache.
		}
	}
	h.cache.Clear()
	h.writeJSON(w, 200, map[string]any{"ok": true, "cleared": true})
}
