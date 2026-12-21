package dbmgr

import (
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

// NewHandler returns the http.Handler serving /api/plugins/database-manager/api/*.
func NewHandler(deps builtin.Deps) http.Handler {
	return NewHandlerWithDeps(Deps{
		HostCreds: deps.HostCreds,
		Audit:     deps.Audit,
		DataDir:   deps.DataDir,
	})
}

// NewHandlerWithDeps is NewHandler with injectable hooks for tests.
func NewHandlerWithDeps(injected Deps) http.Handler {
	svc := NewService(injected)
	h := &apiHandler{svc: svc}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /status", h.handleStatus)
	mux.HandleFunc("POST /sessions", h.handleSessionCreate)
	mux.HandleFunc("DELETE /sessions/{sid}", h.handleSessionDelete)
	mux.HandleFunc("GET /databases", h.handleDatabases)
	mux.HandleFunc("POST /databases/create", h.handleDatabaseCreate)
	mux.HandleFunc("POST /databases/drop", h.handleDatabaseDrop)
	mux.HandleFunc("GET /users", h.handleUsers)
	mux.HandleFunc("POST /users/create", h.handleUserCreate)
	mux.HandleFunc("POST /users/password", h.handleUserPassword)
	mux.HandleFunc("POST /users/drop", h.handleUserDrop)
	mux.HandleFunc("GET /tables", h.handleTables)
	mux.HandleFunc("GET /table/schema", h.handleTableSchema)
	mux.HandleFunc("GET /table/data", h.handleTableData)
	mux.HandleFunc("POST /query", h.handleQuery)
	mux.HandleFunc("GET /saved-queries", h.handleSavedList)
	mux.HandleFunc("POST /saved-queries", h.handleSavedAdd)
	mux.HandleFunc("DELETE /saved-queries/{id}", h.handleSavedDelete)
	mux.HandleFunc("GET /slow-queries", h.handleSlowQueries)
	mux.HandleFunc("POST /backup", h.handleBackupCreate)
	mux.HandleFunc("GET /backups", h.handleBackupList)
	mux.HandleFunc("GET /backup/download", h.handleBackupDownload)
	mux.HandleFunc("POST /restore", h.handleRestore)
	mux.HandleFunc("POST /backup/delete", h.handleBackupDelete)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" || r.URL.Path == "" {
			h.writeJSON(w, 200, map[string]any{
				"plugin":  "database-manager",
				"name":    "数据库管理",
				"version": "1.0.0",
				"endpoints": []string{
					"GET /status", "POST /sessions", "DELETE /sessions/{sid}",
					"GET /databases", "POST /databases/create", "POST /databases/drop",
					"GET /users", "POST /users/create", "POST /users/password", "POST /users/drop",
					"GET /tables", "GET /table/schema", "GET /table/data", "POST /query",
					"GET /saved-queries", "POST /saved-queries", "DELETE /saved-queries/{id}",
					"GET /slow-queries", "POST /backup", "GET /backups", "GET /backup/download",
					"POST /restore", "POST /backup/delete",
				},
			})
			return
		}
		h.writeErr(w, 404, "接口不存在：/api/plugins/database-manager/api"+r.URL.Path)
	})
	return h.withHeaders(mux)
}

type apiHandler struct {
	svc *Service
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

// connRequest is the common connection selector embedded in POST bodies.
type connRequest struct {
	HostID string `json:"hostId"`
	Engine string `json:"engine"`
	SID    string `json:"sid"`
	Mode   string `json:"mode"`
}

// openConn opens the SSH connection, resolves the connection spec and returns
// runner, host record, closer, spec, engine and database.
func (h *apiHandler) openConn(hostID, engine, sid, mode, database string) (Runner, *models.HostRecord, func(), ConnSpec, error) {
	runner, rec, closer, err := h.svc.openHost(hostID)
	if err != nil {
		return nil, nil, nil, ConnSpec{}, err
	}
	spec, eng, err := h.svc.resolveSpec(strings.TrimSpace(hostID), engine, sid, mode, database)
	if err != nil {
		closer()
		return nil, nil, nil, ConnSpec{}, err
	}
	spec.Engine = eng
	return runner, rec, closer, spec, nil
}

// rawQueryParam reads a query parameter directly from RawQuery, tolerating
// values (e.g. containing ';') that net/url.ParseQuery would otherwise drop.
func rawQueryParam(r *http.Request, key string) string {
	for _, pair := range strings.Split(r.URL.RawQuery, "&") {
		if pair == "" {
			continue
		}
		k, v, _ := strings.Cut(pair, "=")
		dk, err1 := url.QueryUnescape(k)
		if err1 != nil || dk != key {
			continue
		}
		dv, err2 := url.QueryUnescape(v)
		if err2 != nil {
			return v
		}
		return dv
	}
	return ""
}

func queryReq(r *http.Request) (hostID, engine, sid, mode string) {
	q := r.URL.Query()
	return strings.TrimSpace(q.Get("hostId")), strings.TrimSpace(q.Get("engine")), strings.TrimSpace(q.Get("sid")), strings.TrimSpace(q.Get("mode"))
}

func (h *apiHandler) audit(rec *models.HostRecord, typ, message string, meta map[string]any) {
	if rec == nil {
		return
	}
	h.svc.audit(rec.ID, rec.Name, typ, message, meta)
}

/* ------------------------------ status / sessions ------------------------------ */

func (h *apiHandler) handleStatus(w http.ResponseWriter, r *http.Request) {
	hostID, _, sid, _ := queryReq(r)
	runner, _, closer, err := h.svc.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	st, err := h.svc.Status(runner, hostID, sid)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, st)
}

type sessionCreateReq struct {
	HostID   string `json:"hostId"`
	Engine   string `json:"engine"`
	Mode     string `json:"mode"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	User     string `json:"user"`
	Password string `json:"password"`
	Database string `json:"database"`
}

func (h *apiHandler) handleSessionCreate(w http.ResponseWriter, r *http.Request) {
	var req sessionCreateReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if mode != "" && mode != "custom" {
		h.writeErr(w, 400, "不支持创建本机模式的会话：本机模式默认免密连接，无需创建会话")
		return
	}
	pub, err := h.svc.CreateSession(req.HostID, CreateSessionParams{
		HostID: req.HostID, Engine: req.Engine, Host: req.Host, Port: req.Port,
		User: req.User, Password: req.Password, Database: req.Database,
	})
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, map[string]any{
		"ok":            true,
		"sessionId":     pub.ID,
		"mode":          "custom",
		"engine":        pub.Engine,
		"host":          pub.Host,
		"port":          pub.Port,
		"user":          pub.User,
		"database":      pub.Database,
		"serverVersion": pub.ServerVersion,
		"createdAt":     pub.CreatedAt,
		"expiresAt":     pub.ExpiresAt,
		"session":       pub,
	})
}

func (h *apiHandler) handleSessionDelete(w http.ResponseWriter, r *http.Request) {
	sid := strings.TrimSpace(r.PathValue("sid"))
	if sid == "" {
		h.writeErr(w, 400, "缺少会话 ID")
		return
	}
	if !h.svc.sessions.Delete(sid) {
		h.writeErr(w, 404, "连接会话不存在或已过期")
		return
	}
	h.writeJSON(w, 200, map[string]any{"ok": true})
}

/* ------------------------------ databases ------------------------------ */

func (h *apiHandler) handleDatabases(w http.ResponseWriter, r *http.Request) {
	hostID, engine, sid, mode := queryReq(r)
	runner, _, closer, spec, err := h.openConn(hostID, engine, sid, mode, "")
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	res, err := h.svc.ListDatabases(runner, spec)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, res)
}

type databaseCreateReq struct {
	connRequest
	Name     string `json:"name"`
	Encoding string `json:"encoding"`
	Owner    string `json:"owner"`
	Collate  string `json:"collate"`
}

func (h *apiHandler) handleDatabaseCreate(w http.ResponseWriter, r *http.Request) {
	var req databaseCreateReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	runner, rec, closer, spec, err := h.openConn(req.HostID, req.Engine, req.SID, req.Mode, "")
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	res, err := h.svc.CreateDatabase(runner, spec, CreateDatabaseParams{
		Engine: spec.Engine, Name: req.Name, Encoding: req.Encoding, Owner: req.Owner, Collate: req.Collate,
	})
	if err != nil {
		h.audit(rec, "plugin", "数据库管理: 创建数据库 "+req.Name+" 失败", map[string]any{
			"engine": spec.Engine, "name": req.Name, "ok": false, "error": err.Error(),
		})
		h.writeOpErr(w, err)
		return
	}
	name := strings.TrimSpace(req.Name)
	h.audit(rec, "plugin", "数据库管理: 创建数据库 "+name+"（"+engineDisplay(spec.Engine)+"）", map[string]any{
		"engine": spec.Engine, "name": name, "encoding": req.Encoding, "owner": req.Owner, "ok": true,
	})
	h.writeJSON(w, 200, res)
}

type databaseDropReq struct {
	connRequest
	Name    string `json:"name"`
	Confirm bool   `json:"confirm"`
}

func (h *apiHandler) handleDatabaseDrop(w http.ResponseWriter, r *http.Request) {
	var req databaseDropReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	runner, rec, closer, spec, err := h.openConn(req.HostID, req.Engine, req.SID, req.Mode, "")
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	res, err := h.svc.DropDatabase(runner, spec, req.Name, req.Confirm)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	name := strings.TrimSpace(req.Name)
	h.audit(rec, "plugin", "数据库管理: 删除数据库 "+name+"（"+engineDisplay(spec.Engine)+"）", map[string]any{
		"engine": spec.Engine, "name": name, "ok": true,
	})
	h.writeJSON(w, 200, res)
}

/* ------------------------------ users ------------------------------ */

func (h *apiHandler) handleUsers(w http.ResponseWriter, r *http.Request) {
	hostID, engine, sid, mode := queryReq(r)
	runner, _, closer, spec, err := h.openConn(hostID, engine, sid, mode, "")
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	res, err := h.svc.ListUsers(runner, spec)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, res)
}

type userCreateReq struct {
	connRequest
	Username   string `json:"username"`
	Password   string `json:"password"`
	Privileges string `json:"privileges"`
	Database   string `json:"database"`
	Host       string `json:"host"`
	GrantAll   bool   `json:"grantAll"`
}

func (h *apiHandler) handleUserCreate(w http.ResponseWriter, r *http.Request) {
	var req userCreateReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	runner, rec, closer, spec, err := h.openConn(req.HostID, req.Engine, req.SID, req.Mode, "")
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	res, err := h.svc.CreateUser(runner, spec, CreateUserParams{
		Engine: spec.Engine, Username: req.Username, Password: req.Password,
		Privileges: req.Privileges, Database: req.Database, Host: req.Host, GrantAll: req.GrantAll,
	})
	if err != nil {
		h.audit(rec, "plugin", "数据库管理: 创建用户 "+req.Username+" 失败", map[string]any{
			"engine": spec.Engine, "username": req.Username, "ok": false, "error": err.Error(),
		})
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec, "plugin", "数据库管理: 创建用户 "+strings.TrimSpace(req.Username)+"（"+engineDisplay(spec.Engine)+"）", map[string]any{
		"engine": spec.Engine, "username": req.Username, "database": req.Database, "privileges": res["privileges"], "ok": true,
	})
	h.writeJSON(w, 200, res)
}

type userPasswordReq struct {
	connRequest
	Username string `json:"username"`
	Password string `json:"password"`
	Host     string `json:"host"`
}

func (h *apiHandler) handleUserPassword(w http.ResponseWriter, r *http.Request) {
	var req userPasswordReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	runner, rec, closer, spec, err := h.openConn(req.HostID, req.Engine, req.SID, req.Mode, "")
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	res, err := h.svc.ChangePassword(runner, spec, req.Username, req.Password, req.Host)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec, "plugin", "数据库管理: 修改用户密码 "+strings.TrimSpace(req.Username)+"（"+engineDisplay(spec.Engine)+"）", map[string]any{
		"engine": spec.Engine, "username": req.Username, "ok": true,
	})
	h.writeJSON(w, 200, res)
}

type userDropReq struct {
	connRequest
	Username string `json:"username"`
	Host     string `json:"host"`
	Confirm  bool   `json:"confirm"`
}

func (h *apiHandler) handleUserDrop(w http.ResponseWriter, r *http.Request) {
	var req userDropReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	runner, rec, closer, spec, err := h.openConn(req.HostID, req.Engine, req.SID, req.Mode, "")
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	res, err := h.svc.DropUser(runner, spec, req.Username, req.Host, req.Confirm)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec, "plugin", "数据库管理: 删除用户 "+strings.TrimSpace(req.Username)+"（"+engineDisplay(spec.Engine)+"）", map[string]any{
		"engine": spec.Engine, "username": req.Username, "host": req.Host, "ok": true,
	})
	h.writeJSON(w, 200, res)
}

/* ------------------------------ tables ------------------------------ */

func (h *apiHandler) handleTables(w http.ResponseWriter, r *http.Request) {
	hostID, engine, sid, mode := queryReq(r)
	database := strings.TrimSpace(r.URL.Query().Get("database"))
	if database == "" {
		h.writeErr(w, 400, "缺少 database 参数")
		return
	}
	runner, _, closer, spec, err := h.openConn(hostID, engine, sid, mode, database)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	res, err := h.svc.ListTables(runner, spec, database)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleTableSchema(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID, engine, sid, mode := queryReq(r)
	database := strings.TrimSpace(q.Get("database"))
	table := strings.TrimSpace(q.Get("table"))
	schema := strings.TrimSpace(q.Get("schema"))
	if database == "" || table == "" {
		h.writeErr(w, 400, "缺少 database 或 table 参数")
		return
	}
	runner, _, closer, spec, err := h.openConn(hostID, engine, sid, mode, database)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	res, err := h.svc.GetTableSchema(runner, spec, database, schema, table)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleTableData(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID, engine, sid, mode := queryReq(r)
	database := strings.TrimSpace(q.Get("database"))
	table := strings.TrimSpace(q.Get("table"))
	schema := strings.TrimSpace(q.Get("schema"))
	if database == "" || table == "" {
		h.writeErr(w, 400, "缺少 database 或 table 参数")
		return
	}
	page, _ := strconv.Atoi(strings.TrimSpace(q.Get("page")))
	pageSize, _ := strconv.Atoi(strings.TrimSpace(q.Get("pageSize")))
	orderBy := strings.TrimSpace(rawQueryParam(r, "orderBy"))
	orderDir := strings.TrimSpace(rawQueryParam(r, "orderDir"))
	search := rawQueryParam(r, "search")
	runner, _, closer, spec, err := h.openConn(hostID, engine, sid, mode, database)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	res, err := h.svc.TableData(runner, spec, database, schema, table, orderBy, orderDir, search, page, pageSize)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, res)
}

/* ------------------------------ query ------------------------------ */

type queryReqBody struct {
	connRequest
	Database   string `json:"database"`
	SQL        string `json:"sql"`
	ReadOnly   *bool  `json:"readonly"`
	MaxRows    int    `json:"maxRows"`
	TimeoutSec int    `json:"timeoutSec"`
}

func (h *apiHandler) handleQuery(w http.ResponseWriter, r *http.Request) {
	var req queryReqBody
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	readonly := true
	if req.ReadOnly != nil {
		readonly = *req.ReadOnly
	}
	runner, rec, closer, spec, err := h.openConn(req.HostID, req.Engine, req.SID, req.Mode, req.Database)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	dbName := strings.TrimSpace(req.Database)
	if dbName == "" {
		dbName = spec.Database
	}
	if dbName == "" && spec.Engine == EnginePostgreSQL {
		dbName = "postgres"
	}
	res, err := h.svc.ExecuteQuery(runner, spec, QueryParams{
		Engine: spec.Engine, Database: dbName, SQL: req.SQL, ReadOnly: readonly,
		MaxRows: req.MaxRows, TimeoutSec: req.TimeoutSec,
	})
	if err != nil {
		meta := map[string]any{"engine": spec.Engine, "database": dbName, "readonly": readonly, "ok": false}
		if oe, ok := asOpError(err); ok {
			meta["error"] = oe.Msg
		} else {
			meta["error"] = err.Error()
		}
		h.audit(rec, "command", "SQL("+spec.Engine+"/"+dbName+"): "+SQLSnippet(req.SQL, 120), meta)
		h.writeOpErr(w, err)
		return
	}
	meta := map[string]any{
		"engine": spec.Engine, "database": dbName, "readonly": readonly, "ok": true,
		"rowCount": res.RowCount, "durationMs": res.DurationMs, "truncated": res.Truncated,
	}
	if res.AffectedRows != nil {
		meta["affectedRows"] = *res.AffectedRows
	}
	h.audit(rec, "command", "SQL("+spec.Engine+"/"+dbName+"): "+SQLSnippet(req.SQL, 120), meta)
	h.writeJSON(w, 200, res)
}

/* ------------------------------ saved queries ------------------------------ */

func (h *apiHandler) handleSavedList(w http.ResponseWriter, r *http.Request) {
	hostID, engine, _, _ := queryReq(r)
	if engine != "" {
		if eng, err := NormalizeEngine(engine); err == nil {
			engine = eng
		}
	}
	list := h.svc.meta.List(engine, hostID)
	if list == nil {
		list = []SavedQuery{}
	}
	h.writeJSON(w, 200, map[string]any{"queries": list})
}

type savedAddReq struct {
	HostID   string `json:"hostId"`
	Engine   string `json:"engine"`
	Name     string `json:"name"`
	Database string `json:"database"`
	SQL      string `json:"sql"`
}

func (h *apiHandler) handleSavedAdd(w http.ResponseWriter, r *http.Request) {
	var req savedAddReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" || len([]rune(name)) > 80 {
		h.writeErr(w, 400, "收藏名称不能为空且不超过 80 个字符")
		return
	}
	sql := strings.TrimSpace(req.SQL)
	if sql == "" {
		h.writeErr(w, 400, "SQL 语句不能为空")
		return
	}
	if len(sql) > 200*1024 {
		h.writeErr(w, 400, "SQL 语句过长（最大 200KB）")
		return
	}
	eng, err := NormalizeEngine(req.Engine)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	q, err := h.svc.meta.Add(SavedQuery{
		Name: name, Engine: eng, HostID: strings.TrimSpace(req.HostID),
		Database: strings.TrimSpace(req.Database), SQL: sql,
	})
	if err != nil {
		h.writeErr(w, 500, "保存收藏查询失败："+err.Error())
		return
	}
	h.writeJSON(w, 201, map[string]any{"ok": true, "query": q})
}

func (h *apiHandler) handleSavedDelete(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	ok, err := h.svc.meta.Delete(id)
	if err != nil {
		h.writeErr(w, 500, "删除收藏查询失败："+err.Error())
		return
	}
	if !ok {
		h.writeErr(w, 404, "收藏查询不存在")
		return
	}
	h.writeJSON(w, 200, map[string]any{"ok": true})
}

/* ------------------------------ slow queries ------------------------------ */

func (h *apiHandler) handleSlowQueries(w http.ResponseWriter, r *http.Request) {
	hostID, engine, sid, mode := queryReq(r)
	database := strings.TrimSpace(r.URL.Query().Get("database"))
	limit, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit")))
	runner, _, closer, spec, err := h.openConn(hostID, engine, sid, mode, database)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	res, err := h.svc.GetSlowQueries(runner, spec, database, limit)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, res)
}

/* ------------------------------ backups ------------------------------ */

type backupCreateReq struct {
	connRequest
	Database string `json:"database"`
	Compress *bool  `json:"compress"`
}

func (h *apiHandler) handleBackupCreate(w http.ResponseWriter, r *http.Request) {
	var req backupCreateReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	compress := true
	if req.Compress != nil {
		compress = *req.Compress
	}
	runner, rec, closer, spec, err := h.openConn(req.HostID, req.Engine, req.SID, req.Mode, req.Database)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	res, err := h.svc.CreateBackup(runner, spec, req.Database, compress)
	if err != nil {
		h.audit(rec, "plugin", "数据库管理: 备份数据库 "+req.Database+" 失败", map[string]any{
			"engine": spec.Engine, "database": req.Database, "ok": false, "error": err.Error(),
		})
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec, "plugin", "数据库管理: 备份数据库 "+req.Database+" → "+res.File, map[string]any{
		"engine": spec.Engine, "database": req.Database, "file": res.File, "sizeBytes": res.SizeBytes, "ok": true,
	})
	h.writeJSON(w, 200, res)
}

func (h *apiHandler) handleBackupList(w http.ResponseWriter, r *http.Request) {
	hostID, engine, sid, mode := queryReq(r)
	database := strings.TrimSpace(r.URL.Query().Get("database"))
	runner, _, closer, spec, err := h.openConn(hostID, engine, sid, mode, "")
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	list, err := h.svc.ListBackups(runner, database)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	if list == nil {
		list = []BackupInfo{}
	}
	h.writeJSON(w, 200, map[string]any{"engine": spec.Engine, "backups": list})
}

func (h *apiHandler) handleBackupDownload(w http.ResponseWriter, r *http.Request) {
	hostID, engine, sid, mode := queryReq(r)
	file := strings.TrimSpace(r.URL.Query().Get("file"))
	f, err := ValidateBackupFile(file)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	runner, _, closer, _, err := h.openConn(hostID, engine, sid, mode, "")
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	size, err := h.svc.StatBackup(runner, f)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	ct := "application/sql; charset=utf-8"
	if strings.HasSuffix(f, ".gz") {
		ct = "application/gzip"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": f}))
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(200)
	if err := h.svc.StreamBackup(runner, f, w); err != nil {
		// Headers already sent; the truncated body signals the failure.
		return
	}
}

type restoreReq struct {
	connRequest
	Database string `json:"database"`
	File     string `json:"file"`
	Confirm  bool   `json:"confirm"`
}

func (h *apiHandler) handleRestore(w http.ResponseWriter, r *http.Request) {
	var req restoreReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	runner, rec, closer, spec, err := h.openConn(req.HostID, req.Engine, req.SID, req.Mode, req.Database)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	res, err := h.svc.RestoreBackup(runner, spec, req.Database, req.File, req.Confirm)
	if err != nil {
		h.audit(rec, "plugin", "数据库管理: 恢复备份 "+req.File+" 到 "+req.Database+" 失败", map[string]any{
			"engine": spec.Engine, "database": req.Database, "file": req.File, "ok": false, "error": err.Error(),
		})
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec, "plugin", "数据库管理: 恢复备份 "+req.File+" 到 "+req.Database, map[string]any{
		"engine": spec.Engine, "database": req.Database, "file": req.File, "ok": true,
	})
	h.writeJSON(w, 200, res)
}

type backupDeleteReq struct {
	connRequest
	File string `json:"file"`
}

func (h *apiHandler) handleBackupDelete(w http.ResponseWriter, r *http.Request) {
	var req backupDeleteReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	runner, rec, closer, spec, err := h.openConn(req.HostID, req.Engine, req.SID, req.Mode, "")
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closer()
	res, err := h.svc.DeleteBackup(runner, req.File)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.audit(rec, "plugin", "数据库管理: 删除备份 "+req.File, map[string]any{"engine": spec.Engine, "file": req.File, "ok": true})
	h.writeJSON(w, 200, res)
}

var _ = time.Now
