package apphost

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	_strconv "strconv"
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
	DataDir   string
	Dial      func(rec *models.HostRecord) (*sshpkg.Conn, error)
	// NewRunner replaces SSH dialing entirely (unit-test hook; optional).
	NewRunner func(rec *models.HostRecord) (Runner, func(), error)
}

// NewHandler returns the http.Handler serving /api/plugins/apps-manager/api/*.
func NewHandler(deps builtin.Deps) http.Handler {
	return NewHandlerWithDeps(Deps{
		HostCreds: deps.HostCreds,
		Audit:     deps.Audit,
		DataDir:   deps.DataDir,
	})
}

// NewHandlerWithDeps is NewHandler with an injectable dialer / data dir.
func NewHandlerWithDeps(injected Deps) http.Handler {
	h := &apiHandler{injected: injected}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /runtimes", h.handleRuntimes)
	mux.HandleFunc("GET /apps", h.handleAppsList)
	mux.HandleFunc("DELETE /apps", h.handleDeleteQuery)
	mux.HandleFunc("GET /apps/detail", h.handleAppDetail)
	mux.HandleFunc("POST /apps/create", h.handleAppCreate)
	mux.HandleFunc("POST /apps/action", h.handleAppAction)
	mux.HandleFunc("POST /apps/update", h.handleAppUpdate)
	mux.HandleFunc("POST /apps/delete", h.handleAppDelete)
	mux.HandleFunc("GET /apps/logs", h.handleAppLogs)
	mux.HandleFunc("GET /ports", h.handlePorts)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" || r.URL.Path == "" {
			h.writeJSON(w, 200, map[string]any{
				"plugin":  pluginID,
				"name":    "应用管理",
				"version": "1.0.0",
				"endpoints": []string{
					"GET /runtimes", "GET /apps", "GET /apps/detail", "POST /apps/create",
					"POST /apps/action", "POST /apps/update", "POST /apps/delete", "DELETE /apps",
					"GET /apps/logs", "GET /ports",
				},
			})
			return
		}
		h.writeErr(w, 404, "接口不存在：/api/plugins/apps-manager/api"+r.URL.Path)
	})
	return h.withHeaders(mux)
}

type apiHandler struct {
	injected Deps
	meta     *MetaStore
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
			if k == "error" || v == nil {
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
	if d.HostCreds == nil || d.Audit == nil || d.DataDir == "" {
		gd := builtin.GetDeps()
		if d.HostCreds == nil {
			d.HostCreds = gd.HostCreds
		}
		if d.Audit == nil {
			d.Audit = gd.Audit
		}
		if d.DataDir == "" {
			d.DataDir = gd.DataDir
		}
	}
	return d
}

// store returns the lazily initialized metadata store for the ingress DataDir.
func (h *apiHandler) store() *MetaStore {
	if h.meta == nil {
		h.meta = NewMetaStore(h.deps().DataDir)
	}
	return h.meta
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
		meta["plugin"] = pluginID
		d.Audit("plugin", "应用管理: "+message, hostID, hostName, meta)
	}()
}

func (h *apiHandler) readJSON(r *http.Request, dst any) error {
	if r.Body == nil {
		return errors.New("请求体为空")
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, 8<<20))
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

func (h *apiHandler) handleRuntimes(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	runner, rec, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	rt, err := ProbeRuntimes(runner)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	rt.HostID = rec.ID
	h.writeJSON(w, 200, rt)
}

func (h *apiHandler) handleAppsList(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	apps, err := ListApps(runner, h.store(), hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, map[string]any{"hostId": hostID, "apps": apps})
}

func (h *apiHandler) handleAppDetail(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := strings.TrimSpace(q.Get("hostId"))
	name, err := validateAppName(q.Get("name"))
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	d, err := GetAppDetail(runner, h.store(), hostID, name)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	resp := map[string]any{}
	{
		raw, _ := json.Marshal(d.App)
		_ = json.Unmarshal(raw, &resp)
	}
	resp["unitContent"] = d.UnitContent
	resp["env"] = d.Env
	resp["envFileContent"] = d.EnvFileContent
	resp["recentLogs"] = d.RecentLogs
	resp["diskUsage"] = d.DiskUsage
	resp["unitExists"] = d.UnitExists
	h.writeJSON(w, 200, resp)
}

type createReq struct {
	HostID         string          `json:"hostId"`
	Name           string          `json:"name"`
	DisplayName    string          `json:"displayName"`
	Runtime        string          `json:"runtime"`
	Cwd            string          `json:"cwd"`
	CreateDir      *bool           `json:"createDir"`
	StartCommand   string          `json:"startCommand"`
	ScriptPath     string          `json:"scriptPath"`
	Port           int             `json:"port"`
	Env            json.RawMessage `json:"env"`
	User           string          `json:"user"`
	Args           []string        `json:"args"`
	MemoryLimitMb  int             `json:"memoryLimitMb"`
	AutoRestart    *bool           `json:"autoRestart"`
	ProcessManager string          `json:"processManager"`
	Files          []FileSpec      `json:"files"`
	Start          *bool           `json:"start"`
	Enable         *bool           `json:"enable"`
}

func (h *apiHandler) handleAppCreate(w http.ResponseWriter, r *http.Request) {
	var req createReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	name, err := validateAppName(req.Name)
	if err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	hostID := strings.TrimSpace(req.HostID)
	runner, rec, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()

	rt, err := validateRuntime(req.Runtime)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	displayName, err := validateDisplayName(req.DisplayName, name)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	cwdRaw := strings.TrimSpace(req.Cwd)
	if cwdRaw == "" {
		cwdRaw = DefaultCwd(name)
	}
	cwd, err := validateCwd(cwdRaw)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	startCmdRaw := strings.TrimSpace(req.StartCommand)
	if startCmdRaw == "" && strings.TrimSpace(req.ScriptPath) != "" {
		sp := strings.TrimSpace(req.ScriptPath)
		if strings.ContainsAny(sp, "\n\r\x00") || strings.Contains(sp, "..") || strings.HasPrefix(sp, "/") {
			h.writeErr(w, 400, "scriptPath 不合法：必须是工作目录下的相对路径")
			return
		}
		switch rt {
		case "node":
			startCmdRaw = "node " + sp
		case "python":
			startCmdRaw = "python3 " + sp
		case "java":
			startCmdRaw = "java -jar " + sp
		default:
			startCmdRaw = sp
		}
	}
	if len(req.Args) > 0 {
		if len(req.Args) > 64 {
			h.writeErr(w, 400, "args 参数过多")
			return
		}
		parts := make([]string, 0, len(req.Args))
		for _, a := range req.Args {
			if strings.ContainsAny(a, "\n\r\x00") {
				h.writeErr(w, 400, "启动参数不能包含换行符或空字符")
				return
			}
			parts = append(parts, ShellQuote(a))
		}
		if strings.TrimSpace(startCmdRaw) != "" {
			startCmdRaw = startCmdRaw + " " + strings.Join(parts, " ")
		}
	}
	startCmd, err := validateStartCommand(startCmdRaw)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	if err := validatePort(req.Port); err != nil {
		h.writeOpErr(w, err)
		return
	}
	env, _, err := parseEnvInput(req.Env)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	if env == nil {
		env = map[string]string{}
	}
	user, err := validateUser(req.User)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	if err := validateMemoryLimit(req.MemoryLimitMb); err != nil {
		h.writeOpErr(w, err)
		return
	}
	pm := strings.ToLower(strings.TrimSpace(req.ProcessManager))
	if pm == "" {
		pm = "systemd"
	}
	if pm != "systemd" && pm != "pm2" {
		h.writeErr(w, 400, "processManager 仅支持 systemd 或 pm2")
		return
	}
	files, err := validateFiles(req.Files)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	createDir := true
	if req.CreateDir != nil {
		createDir = *req.CreateDir
	}
	autoRestart := true
	if req.AutoRestart != nil {
		autoRestart = *req.AutoRestart
	}
	start := true
	if req.Start != nil {
		start = *req.Start
	}
	enable := true
	if req.Enable != nil {
		enable = *req.Enable
	}

	res, err := CreateApp(runner, h.store(), hostID, CreateParams{
		HostID:         hostID,
		Name:           name,
		DisplayName:    displayName,
		Runtime:        rt,
		Cwd:            cwd,
		CreateDir:      createDir,
		StartCommand:   startCmd,
		Port:           req.Port,
		Env:            env,
		User:           user,
		MemoryLimitMb:  req.MemoryLimitMb,
		AutoRestart:    autoRestart,
		ProcessManager: pm,
		Files:          files,
		Start:          start,
		Enable:         enable,
	})
	if err != nil {
		if oe, ok := asOpError(err); ok {
			meta := map[string]any{"name": name, "runtime": rt, "ok": false, "error": oe.Msg}
			if oe.Details != "" {
				meta["details"] = oe.Details
			}
			h.audit(rec.ID, rec.Name, "创建应用 "+name+" 失败："+oe.Msg, meta)
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "创建应用 "+name+" 成功", map[string]any{
		"name": name, "runtime": rt, "cwd": cwd, "port": req.Port, "user": user,
		"processManager": pm, "ok": true,
	})
	logs := res.Logs
	if logs == nil {
		logs = []string{}
	}
	h.writeJSON(w, 200, map[string]any{"ok": true, "app": res.App, "logs": logs})
}

type actionReq struct {
	HostID string `json:"hostId"`
	Name   string `json:"name"`
	Action string `json:"action"`
}

var actionZh = map[string]string{
	"start": "启动", "stop": "停止", "restart": "重启", "reload": "重载", "enable": "开启开机自启", "disable": "关闭开机自启",
}

func (h *apiHandler) handleAppAction(w http.ResponseWriter, r *http.Request) {
	var req actionReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	name, err := validateAppName(req.Name)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	action := strings.ToLower(strings.TrimSpace(req.Action))
	if !validActions[action] {
		h.writeErr(w, 400, "不支持的 action："+req.Action+"（支持 start / stop / restart / reload / enable / disable）")
		return
	}
	hostID := strings.TrimSpace(req.HostID)
	runner, rec, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := AppAction(runner, h.store(), hostID, name, action)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, actionZh[action]+"应用 "+name+" 失败："+oe.Msg, map[string]any{"name": name, "action": action, "ok": false, "error": oe.Msg})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, actionZh[action]+"应用 "+name+" 成功", map[string]any{"name": name, "action": action, "ok": true})
	h.writeJSON(w, 200, map[string]any{"ok": true, "app": res.App, "output": res.Output})
}

type updateReq struct {
	HostID         string          `json:"hostId"`
	Name           string          `json:"name"`
	DisplayName    *string         `json:"displayName"`
	StartCommand   *string         `json:"startCommand"`
	ScriptPath     *string         `json:"scriptPath"`
	Port           *int            `json:"port"`
	Env            json.RawMessage `json:"env"`
	User           *string         `json:"user"`
	MemoryLimitMb  *int            `json:"memoryLimitMb"`
	Cwd            *string         `json:"cwd"`
	AutoRestart    *bool           `json:"autoRestart"`
	ProcessManager *string         `json:"processManager"`
}

func (h *apiHandler) handleAppUpdate(w http.ResponseWriter, r *http.Request) {
	var req updateReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	name, err := validateAppName(req.Name)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	env, envProvided, err := parseEnvInput(req.Env)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	if req.ProcessManager != nil {
		pm := strings.ToLower(strings.TrimSpace(*req.ProcessManager))
		if pm != "" && pm != "systemd" {
			h.writeErr(w, 400, "暂不支持在编辑时切换进程管理器（pm2），请保持 systemd")
			return
		}
	}
	hostID := strings.TrimSpace(req.HostID)
	runner, rec, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := UpdateApp(runner, h.store(), hostID, name, UpdateParams{
		DisplayName:   req.DisplayName,
		StartCommand:  req.StartCommand,
		ScriptPath:    req.ScriptPath,
		Port:          req.Port,
		Env:           env,
		EnvProvided:   envProvided,
		User:          req.User,
		MemoryLimitMb: req.MemoryLimitMb,
		Cwd:           req.Cwd,
		AutoRestart:   req.AutoRestart,
	})
	if err != nil {
		if oe, ok := asOpError(err); ok {
			meta := map[string]any{"name": name, "ok": false, "error": oe.Msg}
			if oe.Details != "" {
				meta["details"] = oe.Details
			}
			if rb, ok := oe.Extra["rolledBack"]; ok {
				meta["rolledBack"] = rb
			}
			h.audit(rec.ID, rec.Name, "更新应用 "+name+" 失败："+oe.Msg, meta)
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "更新应用 "+name+" 成功", map[string]any{
		"name": name, "ok": true, "envBackup": res.EnvBackup, "unitBackup": res.UnitBackup,
	})
	logs := res.Logs
	if logs == nil {
		logs = []string{}
	}
	h.writeJSON(w, 200, map[string]any{
		"ok": true, "app": res.App, "logs": logs,
		"envBackup": res.EnvBackup, "unitBackup": res.UnitBackup, "rolledBack": false,
	})
}

type deleteReq struct {
	HostID      string `json:"hostId"`
	Name        string `json:"name"`
	DeleteFiles bool   `json:"deleteFiles"`
	ForceFiles  bool   `json:"forceFiles"`
}

func (h *apiHandler) handleAppDelete(w http.ResponseWriter, r *http.Request) {
	var req deleteReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	h.doDelete(w, req)
}

func (h *apiHandler) handleDeleteQuery(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	req := deleteReq{
		HostID: strings.TrimSpace(q.Get("hostId")),
		Name:   q.Get("name"),
	}
	req.DeleteFiles = q.Get("deleteFiles") == "true" || q.Get("deleteFiles") == "1"
	req.ForceFiles = q.Get("forceFiles") == "true" || q.Get("forceFiles") == "1"
	h.doDelete(w, req)
}

func (h *apiHandler) doDelete(w http.ResponseWriter, req deleteReq) {
	name, err := validateAppName(req.Name)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	hostID := strings.TrimSpace(req.HostID)
	runner, rec, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := DeleteApp(runner, h.store(), hostID, name, req.DeleteFiles, req.ForceFiles)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "删除应用 "+name+" 失败："+oe.Msg, map[string]any{"name": name, "deleteFiles": req.DeleteFiles, "ok": false, "error": oe.Msg})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "删除应用 "+name+" 成功", map[string]any{
		"name": name, "deleteFiles": req.DeleteFiles, "filesDeleted": res.FilesDeleted, "ok": true,
	})
	h.writeJSON(w, 200, map[string]any{
		"ok": true, "deleted": res.Deleted, "filesDeleted": res.FilesDeleted, "unitRemoved": res.UnitRemoved,
	})
}

func (h *apiHandler) handleAppLogs(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := strings.TrimSpace(q.Get("hostId"))
	name, err := validateAppName(q.Get("name"))
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	lines := 200
	if raw := strings.TrimSpace(q.Get("lines")); raw != "" {
		n, perr := _strconv.Atoi(raw)
		if perr != nil {
			h.writeErr(w, 400, "lines 参数必须为整数")
			return
		}
		lines = n
	}
	if lines < 1 {
		lines = 200
	}
	if lines > maxLogLines {
		lines = maxLogLines
	}
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := GetAppLogs(runner, h.store(), hostID, name, lines)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, map[string]any{"lines": res.Lines, "unit": res.Unit})
}

func (h *apiHandler) handlePorts(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	ports, err := ListPorts(runner, h.store(), hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	if ports == nil {
		ports = []PortInfo{}
	}
	h.writeJSON(w, 200, map[string]any{"hostId": hostID, "ports": ports, "checkedAt": time.Now().UTC().Format(time.RFC3339)})
}
