package dockermgr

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

// NewHandler returns the http.Handler serving /api/plugins/docker-manager/api/*.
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
	mux.HandleFunc("GET /containers", h.handleContainers)
	mux.HandleFunc("GET /containers/detail", h.handleContainerDetail)
	mux.HandleFunc("GET /container/logs", h.handleContainerLogs)
	mux.HandleFunc("POST /containers/action", h.handleContainerAction)
	mux.HandleFunc("POST /containers/run", h.handleContainerRun)
	mux.HandleFunc("POST /containers/remove", h.handleContainerRemove)
	mux.HandleFunc("DELETE /containers/remove", h.handleContainerRemove)
	mux.HandleFunc("GET /stats", h.handleStats)
	mux.HandleFunc("GET /images", h.handleImages)
	mux.HandleFunc("POST /images/pull", h.handleImagePull)
	mux.HandleFunc("POST /images/remove", h.handleImageRemove)
	mux.HandleFunc("GET /networks", h.handleNetworks)
	mux.HandleFunc("POST /networks/create", h.handleNetworkCreate)
	mux.HandleFunc("POST /networks/remove", h.handleNetworkRemove)
	mux.HandleFunc("GET /volumes", h.handleVolumes)
	mux.HandleFunc("POST /volumes/create", h.handleVolumeCreate)
	mux.HandleFunc("POST /volumes/remove", h.handleVolumeRemove)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" || r.URL.Path == "" {
			h.writeJSON(w, 200, map[string]any{
				"plugin":  "docker-manager",
				"name":    "Docker 管理",
				"version": "1.0.0",
				"endpoints": []string{
					"GET /status", "GET /containers", "GET /containers/detail", "GET /container/logs",
					"POST /containers/action", "POST /containers/run", "POST /containers/remove",
					"GET /stats", "GET /images", "POST /images/pull", "POST /images/remove",
					"GET /networks", "POST /networks/create", "POST /networks/remove",
					"GET /volumes", "POST /volumes/create", "POST /volumes/remove",
				},
			})
			return
		}
		h.writeErr(w, 404, "接口不存在：/api/plugins/docker-manager/api"+r.URL.Path)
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
		meta["plugin"] = "docker-manager"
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

// openHost resolves hostId, loads credentials, dials SSH and returns an Ops
// plus the host record and a closer. Errors are OpErrors.
func (h *apiHandler) openHost(hostIDRaw string) (*Ops, *models.HostRecord, func(), error) {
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
		return NewOps(runner), rec, closer, nil
	}
	var conn *sshpkg.Conn
	closer := func() {
		if conn != nil {
			_ = conn.Close()
		}
	}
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
	return NewOps(&sshRunner{conn: conn}), rec, closer, nil
}

/* ------------------------------ handlers ------------------------------ */

func (h *apiHandler) handleStatus(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	ops, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	st, err := ops.GetStatus(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, st)
}

func (h *apiHandler) handleContainers(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	ops, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	list, err := ops.ListContainers()
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	// all=0 may filter out non-running containers; default shows all (all=1).
	allParam := strings.TrimSpace(r.URL.Query().Get("all"))
	if allParam == "0" || strings.EqualFold(allParam, "false") {
		filtered := make([]ContainerInfo, 0, len(list))
		for _, c := range list {
			if c.State == "running" || c.State == "paused" || c.State == "restarting" {
				filtered = append(filtered, c)
			}
		}
		list = filtered
	}
	h.writeJSON(w, 200, map[string]any{"hostId": hostID, "containers": list})
}

func (h *apiHandler) handleStats(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	ops, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := ops.StatsResponse()
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	res["hostId"] = hostID
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleContainerDetail(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := strings.TrimSpace(q.Get("hostId"))
	id := strings.TrimSpace(q.Get("id"))
	if id == "" {
		h.writeErr(w, 400, "缺少 id 参数")
		return
	}
	ops, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := ops.GetContainerDetail(id)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	// Optional logs when lines>0 is provided.
	if rawLines := strings.TrimSpace(q.Get("lines")); rawLines != "" {
		if n, cerr := strconv.Atoi(rawLines); cerr == nil && n > 0 {
			if logs, lerr := ops.GetContainerLogs(id, n, q.Get("timestamps") == "1"); lerr == nil {
				res["logs"] = logs
			}
		}
	}
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleContainerLogs(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := strings.TrimSpace(q.Get("hostId"))
	id := strings.TrimSpace(q.Get("id"))
	if id == "" {
		h.writeErr(w, 400, "缺少 id 参数")
		return
	}
	lines := 200
	if raw := strings.TrimSpace(q.Get("lines")); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil {
			h.writeErr(w, 400, "lines 参数必须为整数")
			return
		}
		lines = n
	}
	if lines <= 0 {
		lines = 200
	}
	if lines > maxLogLines {
		lines = maxLogLines
	}
	ts := q.Get("timestamps") == "1" || strings.EqualFold(q.Get("timestamps"), "true")
	ops, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := ops.GetContainerLogs(id, lines, ts)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	res["linesRequested"] = lines
	res["timestamps"] = ts
	h.writeJSON(w, 200, res)
}

type actionReq struct {
	HostID     string `json:"hostId"`
	ID         string `json:"id"`
	Action     string `json:"action"`
	TimeoutSec int    `json:"timeoutSec"`
}

func (h *apiHandler) handleContainerAction(w http.ResponseWriter, r *http.Request) {
	var req actionReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	action := strings.ToLower(strings.TrimSpace(req.Action))
	if action == "" {
		h.writeErr(w, 400, "缺少 action 参数")
		return
	}
	ops, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := ops.ContainerAction(req.ID, action, req.TimeoutSec)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "Docker: 容器 "+actionVerb(action)+" "+strings.TrimSpace(req.ID)+" 失败："+oe.Msg, map[string]any{
				"action": action, "id": req.ID, "ok": false, "error": oe.Msg,
			})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "Docker: 容器 "+actionVerb(action)+" "+strings.TrimSpace(req.ID), map[string]any{
		"action": action, "id": req.ID, "ok": true,
	})
	h.writeJSON(w, 200, res)
}

func actionVerb(action string) string {
	switch action {
	case "start":
		return "启动"
	case "stop":
		return "停止"
	case "restart":
		return "重启"
	case "pause":
		return "暂停"
	case "unpause":
		return "恢复"
	case "kill":
		return "强制终止"
	}
	return action
}

func (h *apiHandler) handleContainerRun(w http.ResponseWriter, r *http.Request) {
	var req RunRequest
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	// Parse command (string or []string) before dialing SSH so validation
	// errors are returned quickly.
	cmd, cerr := ParseCommand(req.CommandRaw)
	if cerr != nil {
		h.writeErr(w, 400, cerr.Error())
		return
	}
	req.Command = cmd
	ops, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := ops.RunContainer(req)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			meta := map[string]any{"action": "run", "name": req.Name, "image": req.Image, "ok": false, "error": oe.Msg}
			if oe.Details != "" {
				meta["details"] = oe.Details
			}
			h.audit(rec.ID, rec.Name, "Docker: 运行容器 "+(req.Name+" ")+"失败："+oe.Msg, meta)
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "Docker: 运行容器 "+(strings.TrimSpace(req.Name)+" ")+"("+req.Image+")", map[string]any{
		"action": "run", "name": req.Name, "image": req.Image, "ok": true, "containerId": res["containerId"],
	})
	h.writeJSON(w, 200, res)
}

type removeContainerReq struct {
	HostID        string `json:"hostId"`
	ID            string `json:"id"`
	Force         bool   `json:"force"`
	RemoveVolumes bool   `json:"removeVolumes"`
}

func (h *apiHandler) handleContainerRemove(w http.ResponseWriter, r *http.Request) {
	var req removeContainerReq
	if r.Method == http.MethodDelete {
		q := r.URL.Query()
		req.HostID = q.Get("hostId")
		req.ID = q.Get("id")
		req.Force = q.Get("force") == "1" || strings.EqualFold(q.Get("force"), "true")
		req.RemoveVolumes = q.Get("removeVolumes") == "1" || strings.EqualFold(q.Get("removeVolumes"), "true")
	} else {
		if err := h.readJSON(r, &req); err != nil {
			h.writeErr(w, 400, err.Error())
			return
		}
	}
	ops, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := ops.RemoveContainer(req.ID, req.Force, req.RemoveVolumes)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "Docker: 删除容器 "+strings.TrimSpace(req.ID)+" 失败："+oe.Msg, map[string]any{
				"action": "remove", "id": req.ID, "force": req.Force, "ok": false, "error": oe.Msg,
			})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "Docker: 删除容器 "+strings.TrimSpace(req.ID)+(map[bool]string{true: "（强制）", false: ""})[req.Force], map[string]any{
		"action": "remove", "id": req.ID, "force": req.Force, "removeVolumes": req.RemoveVolumes, "ok": true,
	})
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleImages(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	ops, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	imgs, err := ops.ListImages()
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, map[string]any{"hostId": hostID, "images": imgs})
}

type imagePullReq struct {
	HostID string `json:"hostId"`
	Ref    string `json:"ref"`
}

func (h *apiHandler) handleImagePull(w http.ResponseWriter, r *http.Request) {
	var req imagePullReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	ops, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := ops.PullImage(req.Ref)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "Docker: 拉取镜像 "+req.Ref+" 失败："+oe.Msg, map[string]any{
				"action": "pull", "ref": req.Ref, "ok": false, "error": oe.Msg,
			})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "Docker: 拉取镜像 "+req.Ref, map[string]any{"action": "pull", "ref": req.Ref, "ok": true})
	h.writeJSON(w, 200, res)
}

type imageRemoveReq struct {
	HostID string `json:"hostId"`
	ID     string `json:"id"`
	Force  bool   `json:"force"`
}

func (h *apiHandler) handleImageRemove(w http.ResponseWriter, r *http.Request) {
	var req imageRemoveReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	ops, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := ops.RemoveImage(req.ID, req.Force)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "Docker: 删除镜像 "+req.ID+" 失败："+oe.Msg, map[string]any{
				"action": "image-remove", "id": req.ID, "force": req.Force, "ok": false, "error": oe.Msg,
			})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "Docker: 删除镜像 "+req.ID, map[string]any{"action": "image-remove", "id": req.ID, "force": req.Force, "ok": true})
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleNetworks(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	ops, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	nets, err := ops.ListNetworks()
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, map[string]any{"hostId": hostID, "networks": nets})
}

type networkCreateReq struct {
	HostID  string `json:"hostId"`
	Name    string `json:"name"`
	Driver  string `json:"driver"`
	Subnet  string `json:"subnet"`
	Gateway string `json:"gateway"`
}

func (h *apiHandler) handleNetworkCreate(w http.ResponseWriter, r *http.Request) {
	var req networkCreateReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	ops, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := ops.CreateNetwork(req.Name, req.Driver, req.Subnet, req.Gateway)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "Docker: 创建网络 "+req.Name+" 失败："+oe.Msg, map[string]any{
				"action": "network-create", "name": req.Name, "ok": false, "error": oe.Msg,
			})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "Docker: 创建网络 "+req.Name, map[string]any{"action": "network-create", "name": req.Name, "driver": req.Driver, "ok": true})
	h.writeJSON(w, 200, res)
}

type networkRemoveReq struct {
	HostID string `json:"hostId"`
	ID     string `json:"id"`
	Name   string `json:"name"`
}

func (h *apiHandler) handleNetworkRemove(w http.ResponseWriter, r *http.Request) {
	var req networkRemoveReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	target := strings.TrimSpace(req.ID)
	if target == "" {
		target = strings.TrimSpace(req.Name)
	}
	ops, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := ops.RemoveNetwork(target)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "Docker: 删除网络 "+target+" 失败："+oe.Msg, map[string]any{
				"action": "network-remove", "id": target, "ok": false, "error": oe.Msg,
			})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "Docker: 删除网络 "+target, map[string]any{"action": "network-remove", "id": target, "ok": true})
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleVolumes(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	ops, _, closeFn, err := h.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	vols, err := ops.ListVolumes()
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, map[string]any{"hostId": hostID, "volumes": vols})
}

type volumeCreateReq struct {
	HostID string `json:"hostId"`
	Name   string `json:"name"`
	Driver string `json:"driver"`
}

func (h *apiHandler) handleVolumeCreate(w http.ResponseWriter, r *http.Request) {
	var req volumeCreateReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	ops, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := ops.CreateVolume(req.Name, req.Driver)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "Docker: 创建卷 "+req.Name+" 失败："+oe.Msg, map[string]any{
				"action": "volume-create", "name": req.Name, "ok": false, "error": oe.Msg,
			})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "Docker: 创建卷 "+req.Name, map[string]any{"action": "volume-create", "name": req.Name, "ok": true})
	h.writeJSON(w, 200, res)
}

type volumeRemoveReq struct {
	HostID string `json:"hostId"`
	Name   string `json:"name"`
	Force  bool   `json:"force"`
}

func (h *apiHandler) handleVolumeRemove(w http.ResponseWriter, r *http.Request) {
	var req volumeRemoveReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	ops, rec, closeFn, err := h.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := ops.RemoveVolume(req.Name, req.Force)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			h.audit(rec.ID, rec.Name, "Docker: 删除卷 "+req.Name+" 失败："+oe.Msg, map[string]any{
				"action": "volume-remove", "name": req.Name, "ok": false, "error": oe.Msg,
			})
		}
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec.ID, rec.Name, "Docker: 删除卷 "+req.Name, map[string]any{"action": "volume-remove", "name": req.Name, "ok": true})
	h.writeJSON(w, 200, res)
}

// ensure time import is used
var _ = time.Second
