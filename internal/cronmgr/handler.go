package cronmgr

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
	Dial      func(rec *models.HostRecord) (*sshpkg.Conn, error)
	NewRunner func(rec *models.HostRecord) (Runner, func(), error)
	DataDir   string
}

// NewHandler returns the http.Handler serving /api/plugins/cron-manager/api/*.
func NewHandler(deps builtin.Deps) http.Handler {
	return NewHandlerWithDeps(Deps{
		HostCreds: deps.HostCreds,
		Audit:     deps.Audit,
		DataDir:   deps.DataDir,
	})
}

// NewHandlerWithDeps is NewHandler with injectable hooks for tests.
func NewHandlerWithDeps(injected Deps) http.Handler {
	h := &apiHandler{injected: injected, store: NewMetaStore(injected.DataDir)}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /tasks", h.handleTasks)
	mux.HandleFunc("GET /tasks/detail", h.handleTaskDetail)
	mux.HandleFunc("POST /tasks/create", h.handleCreate)
	mux.HandleFunc("POST /tasks/update", h.handleUpdate)
	mux.HandleFunc("POST /tasks/action", h.handleAction)
	mux.HandleFunc("DELETE /tasks", h.handleDelete)
	mux.HandleFunc("POST /tasks/delete", h.handleDelete)
	mux.HandleFunc("GET /tasks/logs", h.handleLogs)
	mux.HandleFunc("GET /system-cron", h.handleSystemCron)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" || r.URL.Path == "" {
			h.writeJSON(w, 200, map[string]any{
				"plugin":  "cron-manager",
				"name":    "计划任务",
				"version": "1.0.0",
				"endpoints": []string{
					"GET /tasks", "GET /tasks/detail", "POST /tasks/create", "POST /tasks/update",
					"POST /tasks/action", "DELETE /tasks", "POST /tasks/delete", "GET /tasks/logs", "GET /system-cron",
				},
			})
			return
		}
		h.writeErr(w, 404, "接口不存在：/api/plugins/cron-manager/api"+r.URL.Path)
	})
	return h.withHeaders(mux)
}

type apiHandler struct {
	injected Deps
	store    *MetaStore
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
	return d
}

func (h *apiHandler) metaStore() *MetaStore {
	if h.store == nil || (h.store.path == "" && h.deps().DataDir != "") {
		h.store = NewMetaStore(h.deps().DataDir)
	}
	return h.store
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
		meta["plugin"] = "cron-manager"
		d.Audit("plugin", message, hostID, hostName, meta)
	}()
}

func (h *apiHandler) readJSON(r *http.Request, dst any) error {
	if r.Body == nil {
		return errors.New("请求体为空")
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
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
	rec, err := asHostRecord(raw)
	if err != nil {
		return nil, nil, nil, &OpError{Status: 500, Msg: "主机凭据类型无效"}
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
	var release func()
	closer := func() {
		if conn != nil {
			_ = conn.Close()
		}
	}
	if d.Dial != nil {
		conn, err = d.Dial(rec)
	} else {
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

func (h *apiHandler) handleTasks(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := ListTasks(runner, h.metaStore(), hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleSystemCron(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := FetchSystemCron(runner)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, res)
}

type createReq struct {
	HostID      string `json:"hostId"`
	Name        string `json:"name"`
	DisplayName string `json:"displayName"`
	Description string `json:"description"`
	CronExpr    string `json:"cronExpr"`
	OnCalendar  string `json:"onCalendar"`
	Command     string `json:"command"`
	User        string `json:"user"`
	TimeoutSec  int    `json:"timeoutSec"`
	Enabled     *bool  `json:"enabled"`
	Start       *bool  `json:"start"`
}

func (h *apiHandler) handleCreate(w http.ResponseWriter, r *http.Request) {
	var req createReq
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
	task, err := CreateTask(runner, h.metaStore(), strings.TrimSpace(req.HostID), CreateParams{
		HostID: req.HostID, Name: req.Name, DisplayName: req.DisplayName, Description: req.Description,
		CronExpr: req.CronExpr, OnCalendar: req.OnCalendar, Command: req.Command, User: req.User,
		TimeoutSec: req.TimeoutSec, Enabled: req.Enabled, Start: req.Start,
	})
	if err != nil {
		if oe, ok := asOpError(err); ok {
			meta := map[string]any{"name": req.Name, "ok": false, "error": oe.Msg}
			if oe.Details != "" {
				meta["details"] = oe.Details
			}
			h.audit(rec.ID, rec.Name, "计划任务: 创建任务 "+req.Name+" 失败："+oe.Msg, meta)
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "计划任务: 创建任务 "+task.Name, map[string]any{
		"name": task.Name, "schedule": task.Schedule.OnCalendar, "cron": task.Schedule.Cron, "ok": true,
	})
	resp := map[string]any{"ok": true, "task": task}
	if task.NextRun != "" {
		resp["nextRun"] = task.NextRun
	}
	h.writeJSON(w, 200, resp)
}

type updateReq struct {
	HostID      string  `json:"hostId"`
	Name        string  `json:"name"`
	DisplayName *string `json:"displayName"`
	Description *string `json:"description"`
	CronExpr    *string `json:"cronExpr"`
	OnCalendar  *string `json:"onCalendar"`
	Command     *string `json:"command"`
	User        *string `json:"user"`
	TimeoutSec  *int    `json:"timeoutSec"`
	Enabled     *bool   `json:"enabled"`
}

func (h *apiHandler) handleUpdate(w http.ResponseWriter, r *http.Request) {
	var req updateReq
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
	task, err := UpdateTask(runner, h.metaStore(), strings.TrimSpace(req.HostID), UpdateParams{
		HostID: req.HostID, Name: req.Name, DisplayName: req.DisplayName, Description: req.Description,
		CronExpr: req.CronExpr, OnCalendar: req.OnCalendar, Command: req.Command, User: req.User,
		TimeoutSec: req.TimeoutSec, Enabled: req.Enabled,
	})
	if err != nil {
		if oe, ok := asOpError(err); ok {
			meta := map[string]any{"name": req.Name, "ok": false, "error": oe.Msg}
			if oe.Details != "" {
				meta["details"] = oe.Details
			}
			h.audit(rec.ID, rec.Name, "计划任务: 更新任务 "+req.Name+" 失败："+oe.Msg, meta)
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "计划任务: 更新任务 "+task.Name, map[string]any{
		"name": task.Name, "schedule": task.Schedule.OnCalendar, "cron": task.Schedule.Cron, "enabled": task.Enabled, "ok": true,
	})
	h.writeJSON(w, 200, map[string]any{"ok": true, "task": task, "nextRun": task.NextRun})
}

type actionReq struct {
	HostID string `json:"hostId"`
	Name   string `json:"name"`
	Action string `json:"action"`
}

func (h *apiHandler) handleAction(w http.ResponseWriter, r *http.Request) {
	var req actionReq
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
	hostID := strings.TrimSpace(req.HostID)
	action := strings.ToLower(strings.TrimSpace(req.Action))
	if action == "run-now" {
		name, nerr := ValidateTaskName(req.Name)
		if nerr != nil {
			h.writeErr(w, 400, nerr.Error())
			return
		}
		run, rerr := RunNowTask(runner, h.metaStore(), hostID, name)
		if rerr != nil {
			if oe, ok := asOpError(rerr); ok {
				h.audit(rec.ID, rec.Name, "计划任务: 立即执行 "+req.Name+" 失败："+oe.Msg, map[string]any{"name": req.Name, "action": "run-now", "ok": false})
			}
			h.writeOpErr(w, rerr)
			return
		}
		status := "成功"
		if !run.Success {
			status = "失败"
		}
		h.audit(rec.ID, rec.Name, "计划任务: 立即执行 "+name+"（"+status+"）", map[string]any{
			"name": name, "action": "run-now", "ok": run.Success, "exitCode": run.ExitCode, "result": run.Result,
		})
		h.writeJSON(w, 200, map[string]any{"ok": true, "run": run, "result": run})
		return
	}
	resp, err := ActionTask(runner, h.metaStore(), hostID, req.Name, action)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "计划任务: "+actionVerbCN(action)+"任务 "+req.Name+" 失败："+oe.Msg, map[string]any{"name": req.Name, "action": action, "ok": false})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "计划任务: "+actionVerbCN(action)+"任务 "+req.Name, map[string]any{"name": req.Name, "action": action, "ok": true})
	h.writeJSON(w, 200, resp)
}

func (h *apiHandler) handleDelete(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	name := strings.TrimSpace(r.URL.Query().Get("name"))
	if r.Method == http.MethodPost && (hostID == "" || name == "") {
		var req struct {
			HostID string `json:"hostId"`
			Name   string `json:"name"`
		}
		if err := h.readJSON(r, &req); err == nil {
			if hostID == "" {
				hostID = strings.TrimSpace(req.HostID)
			}
			if name == "" {
				name = strings.TrimSpace(req.Name)
			}
		}
	}
	if name == "" {
		h.writeErr(w, 400, "缺少 name 参数")
		return
	}
	runner, rec, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	if err := DeleteTask(runner, h.metaStore(), hostID, name); err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "计划任务: 删除任务 "+name+" 失败："+oe.Msg, map[string]any{"name": name, "ok": false})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "计划任务: 删除任务 "+name, map[string]any{"name": name, "ok": true})
	h.writeJSON(w, 200, map[string]any{"ok": true, "deleted": name})
}

func (h *apiHandler) handleTaskDetail(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := strings.TrimSpace(q.Get("hostId"))
	name := strings.TrimSpace(q.Get("name"))
	if name == "" {
		h.writeErr(w, 400, "缺少 name 参数")
		return
	}
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := TaskDetail(runner, h.metaStore(), hostID, name)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleLogs(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := strings.TrimSpace(q.Get("hostId"))
	name := strings.TrimSpace(q.Get("name"))
	if name == "" {
		h.writeErr(w, 400, "缺少 name 参数")
		return
	}
	lines := 200
	if raw := strings.TrimSpace(q.Get("lines")); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n <= 0 {
			h.writeErr(w, 400, "lines 参数必须为正整数")
			return
		}
		lines = n
	}
	runner, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	logLines, runs, err := TaskLogs(runner, h.metaStore(), hostID, name, lines)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, map[string]any{"hostId": hostID, "name": name, "lines": logLines, "runs": runs})
}

var _ = time.Second
