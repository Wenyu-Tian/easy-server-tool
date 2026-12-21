package dbmgr

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/plugins/builtin"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

// Service implements all database-manager operations. It holds the in-memory
// session store and the saved-query metadata store.
type Service struct {
	deps     Deps
	sessions *SessionStore
	meta     *MetaStore
}

// NewService constructs a Service from resolved dependencies.
func NewService(deps Deps) *Service {
	// Do not call builtin.GetDeps() here: the factory may be invoked from
	// builtin.SetDeps while its mutex is held. Missing fields are resolved
	// lazily per call instead.
	return &Service{
		deps:     deps,
		sessions: NewSessionStore(),
		meta:     NewMetaStore(deps.DataDir),
	}
}

// Sessions exposes the session store (used by tests).
func (s *Service) Sessions() *SessionStore { return s.sessions }

// Meta exposes the metadata store (used by tests).
func (s *Service) Meta() *MetaStore { return s.meta }

func (s *Service) currentDeps() Deps {
	d := s.deps
	if d.HostCreds == nil || d.Audit == nil {
		d = d.resolve()
	}
	return d
}

func (s *Service) audit(hostID, hostName, typ, message string, meta map[string]any) {
	d := s.currentDeps()
	if d.Audit == nil {
		return
	}
	func() {
		defer func() { _ = recover() }()
		if meta == nil {
			meta = map[string]any{}
		}
		meta["plugin"] = "database-manager"
		d.Audit(typ, message, hostID, hostName, meta)
	}()
}

func (s *Service) openHost(hostIDRaw string) (Runner, *models.HostRecord, func(), error) {
	id := strings.TrimSpace(hostIDRaw)
	if id == "" {
		return nil, nil, nil, errBad("缺少 hostId 参数")
	}
	d := s.currentDeps()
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
	return &sshRunner{conn: conn}, rec, closer, nil
}

// resolveSpec resolves the engine and connection parameters for a request.
// sid, when present, selects an in-memory custom-connection session; otherwise
// the default local (passwordless sudo) mode is used.
func (s *Service) resolveSpec(hostID, engineRaw, sid, mode, database string) (ConnSpec, string, error) {
	sid = strings.TrimSpace(sid)
	mode = strings.ToLower(strings.TrimSpace(mode))
	if sid != "" {
		sess, ok := s.sessions.Get(sid)
		if !ok {
			return ConnSpec{}, "", errBad("连接会话不存在或已过期，请重新配置连接")
		}
		if strings.TrimSpace(hostID) != "" && hostID != sess.HostID {
			return ConnSpec{}, "", errBad("连接会话与目标主机不匹配")
		}
		if strings.TrimSpace(engineRaw) != "" {
			eng, err := NormalizeEngine(engineRaw)
			if err != nil {
				return ConnSpec{}, "", err
			}
			if eng != sess.Engine {
				return ConnSpec{}, "", errBad("连接会话的数据库引擎不匹配")
			}
		}
		db := database
		if db == "" {
			db = sess.Database
		}
		return ConnSpec{
			Engine: sess.Engine, Mode: "custom", Host: sess.Host, Port: sess.Port,
			User: sess.User, Password: sess.Password, Database: db,
		}, sess.Engine, nil
	}
	eng, err := NormalizeEngine(engineRaw)
	if err != nil {
		return ConnSpec{}, "", err
	}
	if mode == "custom" {
		return ConnSpec{}, "", errBad("缺少连接会话 sid，请先通过连接设置创建自定义连接会话")
	}
	return ConnSpec{Engine: eng, Mode: "local", Database: database}, eng, nil
}

func timeoutError(sec int) *OpError {
	if sec <= 0 {
		sec = 10
	}
	return &OpError{Status: 400, Msg: fmt.Sprintf("数据库操作超时（超过 %d 秒）", sec)}
}

// execRaw runs a command and maps transport / sudo errors to OpErrors.
func (s *Service) execRaw(r Runner, cmd string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error) {
	if r == nil {
		return sshpkg.ExecResult{}, errBadGateway("SSH 连接不可用")
	}
	res, err := r.Run(cmd, stdin, timeout)
	if err != nil {
		if strings.Contains(err.Error(), "超时") {
			return res, &OpError{Status: 400, Msg: "数据库操作超时"}
		}
		return res, errBadGateway("SSH 执行失败：" + sshpkg.DescribeError(err))
	}
	if res.Code == 0 {
		return res, nil
	}
	combined := res.Stderr + "\n" + res.Stdout
	switch {
	case res.Code == 97 || strings.Contains(combined, "NEBULA_NEED_SUDO"):
		return res, &OpError{Status: 400, Msg: "需要免密 sudo 权限（sudo -n）：当前用户无法免密执行 sudo，请为远程用户配置 NOPASSWD 或使用自定义连接方式"}
	case res.Code == 98 || strings.Contains(combined, "NEBULA_NO_PG_USER"):
		return res, &OpError{Status: 400, Msg: "本机不存在 postgres 系统用户，无法以本地免密方式连接 PostgreSQL"}
	case res.Code == 96 || strings.Contains(combined, "NEBULA_NO_PG_CLIENT"):
		return res, &OpError{Status: 400, Msg: "未检测到 PostgreSQL 客户端（psql），请先在目标主机安装 postgresql-client"}
	case strings.Contains(combined, "NEBULA_NO_MYSQL_CLIENT"):
		return res, &OpError{Status: 400, Msg: "未检测到 MySQL/MariaDB 服务（mysql 客户端），请先安装 MySQL/MariaDB 或改用自定义连接"}
	case strings.Contains(combined, "NEBULA_NO_PG_DUMP"):
		return res, &OpError{Status: 400, Msg: "未检测到 pg_dump 工具，请安装 postgresql-client"}
	case strings.Contains(combined, "NEBULA_NO_MYSQLDUMP"):
		return res, &OpError{Status: 400, Msg: "未检测到 mysqldump 工具，请安装 mysql-client"}
	}
	return res, nil
}

// execResultError converts a non-zero engine result into a Chinese OpError.
func execResultError(res sshpkg.ExecResult, engine, prefix string) *OpError {
	details := strings.TrimSpace(res.Stderr)
	if details == "" {
		details = strings.TrimSpace(res.Stdout)
	}
	var summary string
	if engine == EnginePostgreSQL {
		summary = PgErrorSummary(details)
	} else {
		summary = MySQLErrorSummary(details)
	}
	if summary == "" {
		summary = FirstLine(details, 160)
	}
	return errWithDetails(400, prefix+summary, details)
}

/* ------------------------------ status ------------------------------ */

type DiskInfo struct {
	TotalBytes  int64  `json:"totalBytes"`
	UsedBytes   int64  `json:"usedBytes"`
	FreeBytes   int64  `json:"freeBytes"`
	TotalHuman  string `json:"totalHuman"`
	UsedHuman   string `json:"usedHuman"`
	UsedPercent int    `json:"usedPercent"`
}

type ServerInfo struct {
	Hostname string    `json:"hostname"`
	Disk     *DiskInfo `json:"disk,omitempty"`
}

type EngineStatus struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Installed     bool   `json:"installed"`
	Active        bool   `json:"active"`
	Version       string `json:"version,omitempty"`
	ServerVersion string `json:"serverVersion,omitempty"`
	Port          int    `json:"port,omitempty"`
	Socket        string `json:"socket,omitempty"`
	DataDir       string `json:"dataDir,omitempty"`
	SudoAvailable bool   `json:"sudoAvailable"`
	CanConnect    bool   `json:"canConnect"`
	ConnectError  string `json:"connectError,omitempty"`
	Databases     int    `json:"databases,omitempty"`
	Mode          string `json:"mode"`
	Variant       string `json:"variant,omitempty"`
	CustomHost    string `json:"customHost,omitempty"`
	CustomPort    int    `json:"customPort,omitempty"`
	CustomUser    string `json:"customUser,omitempty"`
	Note          string `json:"note,omitempty"`
}

type StatusResult struct {
	HostID  string         `json:"hostId"`
	Engines []EngineStatus `json:"engines"`
	Server  ServerInfo     `json:"server"`
}

func parseMarkers(out string) map[string]string {
	m := map[string]string{}
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		if !strings.HasPrefix(line, "NEBULA_") {
			continue
		}
		if idx := strings.Index(line, "="); idx > 0 {
			m[line[:idx]] = strings.TrimSpace(line[idx+1:])
		}
	}
	return m
}

func atoiSafe(s string) int {
	n, _ := strconv.Atoi(strings.TrimSpace(s))
	return n
}

func atoi64Safe(s string) int64 {
	n, _ := strconv.ParseInt(strings.TrimSpace(s), 10, 64)
	return n
}

// Status performs local engine detection on the target host and optionally
// overlays a custom connection session.
func (s *Service) Status(r Runner, hostID, sid string) (*StatusResult, error) {
	res, err := s.execRaw(r, buildStatusScript(), nil, 30*time.Second)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			return nil, oe
		}
		return nil, errBadGateway("SSH 执行失败：" + sshpkg.DescribeError(err))
	}
	if res.Code != 0 && len(strings.TrimSpace(res.Stdout)) == 0 {
		return nil, errWithDetails(502, "检测数据库服务失败", strings.TrimSpace(res.Stderr))
	}
	mk := parseMarkers(res.Stdout)
	sudo := mk["NEBULA_SUDO_AVAILABLE"] == "1"
	pg := EngineStatus{
		ID:            EnginePostgreSQL,
		Name:          "PostgreSQL",
		Installed:     mk["NEBULA_PG_INSTALLED"] == "1",
		Active:        mk["NEBULA_PG_ACTIVE"] == "1",
		Version:       mk["NEBULA_PG_VERSION"],
		ServerVersion: mk["NEBULA_PG_SERVER_VERSION"],
		Port:          atoiSafe(mk["NEBULA_PG_PORT"]),
		Socket:        mk["NEBULA_PG_SOCKET"],
		DataDir:       mk["NEBULA_PG_DATA_DIR"],
		SudoAvailable: sudo,
		CanConnect:    mk["NEBULA_PG_CAN_CONNECT"] == "1",
		ConnectError:  mk["NEBULA_PG_CONNECT_ERROR"],
		Databases:     atoiSafe(mk["NEBULA_PG_DB_COUNT"]),
		Mode:          "local",
	}
	if !pg.Installed {
		pg.ConnectError = "未检测到 PostgreSQL 服务（psql 客户端）"
	}
	myName := "MySQL"
	myVariant := "mysql"
	if strings.Contains(strings.ToLower(mk["NEBULA_MYSQL_VERSION"]), "mariadb") {
		myName = "MariaDB"
		myVariant = "mariadb"
	}
	my := EngineStatus{
		ID:            EngineMySQL,
		Name:          myName,
		Installed:     mk["NEBULA_MYSQL_INSTALLED"] == "1",
		Active:        mk["NEBULA_MYSQL_ACTIVE"] == "1",
		Version:       mk["NEBULA_MYSQL_VERSION"],
		Port:          atoiSafe(mk["NEBULA_MYSQL_PORT"]),
		Socket:        mk["NEBULA_MYSQL_SOCKET"],
		DataDir:       mk["NEBULA_MYSQL_DATA_DIR"],
		SudoAvailable: sudo,
		CanConnect:    mk["NEBULA_MYSQL_CAN_CONNECT"] == "1",
		ConnectError:  mk["NEBULA_MYSQL_CONNECT_ERROR"],
		Databases:     atoiSafe(mk["NEBULA_MYSQL_DB_COUNT"]),
		Mode:          "local",
		Variant:       myVariant,
	}
	if !my.Installed {
		my.ConnectError = "未检测到 MySQL/MariaDB 服务（mysql 客户端）"
	}
	engines := []EngineStatus{pg, my}

	srv := ServerInfo{Hostname: mk["NEBULA_HOSTNAME"]}
	if parts := strings.Fields(mk["NEBULA_DISK"]); len(parts) == 3 {
		total := atoi64Safe(parts[0]) * 1024
		used := atoi64Safe(parts[1]) * 1024
		free := atoi64Safe(parts[2]) * 1024
		pct := 0
		if total > 0 {
			pct = int((used*100 + total/2) / total)
		}
		srv.Disk = &DiskInfo{
			TotalBytes: total, UsedBytes: used, FreeBytes: free,
			TotalHuman: FormatBytes(total), UsedHuman: FormatBytes(used), UsedPercent: pct,
		}
	}

	if strings.TrimSpace(sid) != "" {
		sess, ok := s.sessions.Get(strings.TrimSpace(sid))
		if !ok {
			return nil, errBad("连接会话不存在或已过期，请重新配置连接")
		}
		if hostID != "" && sess.HostID != hostID {
			return nil, errBad("连接会话与目标主机不匹配")
		}
		idx := -1
		for i := range engines {
			if engines[i].ID == sess.Engine {
				idx = i
				break
			}
		}
		if idx >= 0 {
			cs := ConnSpec{Engine: sess.Engine, Mode: "custom", Host: sess.Host, Port: sess.Port, User: sess.User, Password: sess.Password, Database: sess.Database}
			count := 0
			if sess.Engine == EnginePostgreSQL {
				if n, err := s.scalarInt(r, cs, adminDB(cs), "SELECT count(*) FROM pg_database WHERE NOT datistemplate;", 8*time.Second); err == nil {
					count = int(n)
				}
			} else {
				if n, err := s.scalarInt(r, cs, "", "SELECT COUNT(*) FROM information_schema.SCHEMATA;", 8*time.Second); err == nil {
					count = int(n)
				}
			}
			e := engines[idx]
			e.Installed = true
			e.Active = true
			e.CanConnect = true
			e.ConnectError = ""
			e.Mode = "custom"
			e.ServerVersion = sess.ServerVersion
			e.Port = sess.Port
			e.CustomHost = sess.Host
			e.CustomPort = sess.Port
			e.CustomUser = sess.User
			e.Databases = count
			if sess.Engine == EnginePostgreSQL {
				e.Name = "PostgreSQL"
				e.Version = "PostgreSQL " + sess.ServerVersion
				e.SudoAvailable = sudo
			} else {
				e.Name = "MySQL"
				e.Version = "MySQL " + sess.ServerVersion
			}
			engines[idx] = e
		}
	}
	return &StatusResult{HostID: hostID, Engines: engines, Server: srv}, nil
}

// adminDB returns the database used for cluster-wide PostgreSQL admin queries.
func adminDB(c ConnSpec) string {
	if c.Mode == "custom" && c.Database != "" {
		return c.Database
	}
	return "postgres"
}

func (s *Service) scalarInt(r Runner, c ConnSpec, database, sql string, timeout time.Duration) (int64, error) {
	rs, err := s.runQueryRS(r, c, database, sql, timeout)
	if err != nil {
		return 0, err
	}
	if len(rs.Rows) == 0 || len(rs.Rows[0]) == 0 {
		return 0, errors.New("查询无结果")
	}
	v := asString(rs.Rows[0][0])
	n, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
	if err != nil {
		return 0, err
	}
	return n, nil
}

/* ------------------------------ CSV / XML helpers ------------------------------ */

func asString(v any) string {
	if v == nil {
		return ""
	}
	switch t := v.(type) {
	case string:
		return t
	case []byte:
		return string(t)
	}
	return fmt.Sprint(v)
}

func asBool(v any) bool {
	s := strings.ToLower(strings.TrimSpace(asString(v)))
	return s == "t" || s == "true" || s == "1" || s == "yes"
}

func (rs *ResultSet) colIndex(names ...string) int {
	for _, want := range names {
		for i, c := range rs.Columns {
			if strings.EqualFold(c, want) {
				return i
			}
		}
	}
	return -1
}

func (rs *ResultSet) cell(row []any, idx int) any {
	if idx < 0 || idx >= len(row) {
		return nil
	}
	return row[idx]
}

// runQueryRS executes a single read-only metadata query and parses its result
// set (PostgreSQL CSV, MySQL XML).
func (s *Service) runQueryRS(r Runner, c ConnSpec, database, sql string, timeout time.Duration) (*ResultSet, error) {
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	if c.Engine == EnginePostgreSQL {
		flags := "-X -q --csv -P " + ShellQuote("null="+NullMarker) + " -v ON_ERROR_STOP=1"
		cmd := buildPGExec(c, database, false, int(timeout/time.Second), flags)
		var stdin []byte
		if c.Mode == "custom" {
			stdin = append(stdin, []byte(encodeStdinPassword(c.Password)+"\n")...)
		}
		stdin = append(stdin, []byte(sql)...)
		res, err := s.execRaw(r, cmd, stdin, timeout+3*time.Second)
		if err != nil {
			if strings.Contains(err.Error(), "超时") {
				return nil, timeoutError(int(timeout / time.Second))
			}
			if oe, ok := asOpError(err); ok && oe.Status != 400 {
				return nil, oe
			}
			return nil, err
		}
		if res.Code != 0 {
			return nil, execResultError(res, c.Engine, "数据库查询失败：")
		}
		rs, perr := ParseCSV([]byte(res.Stdout))
		if perr != nil {
			return nil, errWithDetails(502, "解析 PostgreSQL 输出失败", strings.TrimSpace(res.Stdout))
		}
		return rs, nil
	}
	// MySQL
	cmd, stdin := buildMySQLRunScriptXML(c, database, strings.TrimRight(strings.TrimSpace(sql), ";")+";\n")
	res, err := s.execRaw(r, cmd, stdin, timeout+3*time.Second)
	if err != nil {
		if strings.Contains(err.Error(), "超时") {
			return nil, timeoutError(int(timeout / time.Second))
		}
		if oe, ok := asOpError(err); ok && oe.Status != 400 {
			return nil, oe
		}
		return nil, err
	}
	if res.Code != 0 {
		return nil, execResultError(res, c.Engine, "数据库查询失败：")
	}
	sets, perr := ParseMySQLXML([]byte(res.Stdout))
	if perr != nil {
		return nil, errWithDetails(502, "解析 MySQL 输出失败", strings.TrimSpace(res.Stdout))
	}
	if len(sets) == 0 {
		return &ResultSet{}, nil
	}
	// Find the last non-marker resultset.
	for i := len(sets) - 1; i >= 0; i-- {
		if len(sets[i].Columns) > 0 && !(len(sets[i].Columns) == 1 && sets[i].Columns[0] == "__nebula_section") {
			return sets[i], nil
		}
	}
	return sets[len(sets)-1], nil
}

// mysqlSections runs a mysql script made of "SELECT '<sec>' AS __nebula_section;"
// markers followed by queries and returns a map of section name → ResultSet.
func (s *Service) mysqlSections(r Runner, c ConnSpec, database, script string, timeout time.Duration) (map[string]*ResultSet, error) {
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	cmd, stdin := buildMySQLRunScriptXML(c, database, script)
	res, err := s.execRaw(r, cmd, stdin, timeout+3*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 {
		return nil, execResultError(res, c.Engine, "数据库查询失败：")
	}
	sets, perr := ParseMySQLXML([]byte(res.Stdout))
	if perr != nil {
		return nil, errWithDetails(502, "解析 MySQL 输出失败", strings.TrimSpace(res.Stdout))
	}
	out := map[string]*ResultSet{}
	cur := ""
	for _, rs := range sets {
		if len(rs.Columns) == 1 && rs.Columns[0] == "__nebula_section" {
			if len(rs.Rows) > 0 && len(rs.Rows[0]) > 0 {
				cur = asString(rs.Rows[0][0])
				if _, ok := out[cur]; !ok {
					out[cur] = &ResultSet{}
				}
			}
			continue
		}
		if cur != "" {
			out[cur] = rs
		}
	}
	return out, nil
}

func mysqlSectionMarker(name string) string {
	return "SELECT " + QuoteMySQLString(name) + " AS __nebula_section;\n"
}

/* ------------------------------ databases ------------------------------ */

type DatabaseInfo struct {
	Name        string `json:"name"`
	Owner       string `json:"owner,omitempty"`
	Encoding    string `json:"encoding,omitempty"`
	Collation   string `json:"collation,omitempty"`
	SizeBytes   int64  `json:"sizeBytes"`
	SizeHuman   string `json:"sizeHuman"`
	Tables      *int   `json:"tables,omitempty"`
	Description string `json:"description,omitempty"`
	IsSystem    bool   `json:"isSystem"`
}

type DatabasesResult struct {
	Engine    string         `json:"engine"`
	Databases []DatabaseInfo `json:"databases"`
}

// ListDatabases lists databases for the given engine and connection.
func (s *Service) ListDatabases(r Runner, c ConnSpec) (*DatabasesResult, error) {
	out := &DatabasesResult{Engine: c.Engine, Databases: []DatabaseInfo{}}
	if c.Engine == EnginePostgreSQL {
		sql := `SELECT d.datname AS name,
  pg_get_userbyid(d.datdba) AS owner,
  pg_encoding_to_char(d.encoding) AS encoding,
  pg_database_size(d.datname) AS size_bytes,
  COALESCE(obj_description(d.oid, 'pg_database'), '') AS description
FROM pg_database d
WHERE d.datistemplate = false
ORDER BY d.datname;`
		rs, err := s.runQueryRS(r, c, adminDB(c), sql, 20*time.Second)
		if err != nil {
			return nil, err
		}
		iName, iOwner, iEnc := rs.colIndex("name"), rs.colIndex("owner"), rs.colIndex("encoding")
		iSize, iDesc := rs.colIndex("size_bytes"), rs.colIndex("description")
		for _, row := range rs.Rows {
			name := asString(rs.cell(row, iName))
			size := atoi64Safe(asString(rs.cell(row, iSize)))
			out.Databases = append(out.Databases, DatabaseInfo{
				Name: name, Owner: asString(rs.cell(row, iOwner)), Encoding: asString(rs.cell(row, iEnc)),
				SizeBytes: size, SizeHuman: FormatBytes(size), Description: asString(rs.cell(row, iDesc)),
				IsSystem: IsSystemDatabase(c.Engine, name),
			})
		}
		return out, nil
	}
	sql := `SELECT s.SCHEMA_NAME AS name,
  COALESCE(s.DEFAULT_CHARACTER_SET_NAME, '') AS encoding,
  COALESCE(s.DEFAULT_COLLATION_NAME, '') AS collation,
  COALESCE((SELECT SUM(COALESCE(t.DATA_LENGTH,0)+COALESCE(t.INDEX_LENGTH,0)) FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = s.SCHEMA_NAME), 0) AS size_bytes,
  (SELECT COUNT(*) FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = s.SCHEMA_NAME) AS table_count
FROM information_schema.SCHEMATA s
ORDER BY s.SCHEMA_NAME;`
	rs, err := s.runQueryRS(r, c, "", sql, 20*time.Second)
	if err != nil {
		return nil, err
	}
	iName, iEnc, iColl := rs.colIndex("name"), rs.colIndex("encoding"), rs.colIndex("collation")
	iSize, iCnt := rs.colIndex("size_bytes"), rs.colIndex("table_count")
	for _, row := range rs.Rows {
		name := asString(rs.cell(row, iName))
		size := atoi64Safe(asString(rs.cell(row, iSize)))
		cnt := int(atoi64Safe(asString(rs.cell(row, iCnt))))
		out.Databases = append(out.Databases, DatabaseInfo{
			Name: name, Encoding: asString(rs.cell(row, iEnc)), Collation: asString(rs.cell(row, iColl)),
			SizeBytes: size, SizeHuman: FormatBytes(size), Tables: &cnt,
			IsSystem: IsSystemDatabase(c.Engine, name),
		})
	}
	return out, nil
}

func (s *Service) pgDatabaseExists(r Runner, c ConnSpec, name string) (bool, error) {
	rs, err := s.runQueryRS(r, c, adminDB(c), "SELECT 1 AS ex FROM pg_database WHERE datname = "+QuotePgLiteral(name)+";", 15*time.Second)
	if err != nil {
		return false, err
	}
	return len(rs.Rows) > 0, nil
}

func (s *Service) mysqlDatabaseExists(r Runner, c ConnSpec, name string) (bool, error) {
	rs, err := s.runQueryRS(r, c, "", "SELECT SCHEMA_NAME AS n FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = "+QuoteMySQLString(name)+";", 15*time.Second)
	if err != nil {
		return false, err
	}
	return len(rs.Rows) > 0, nil
}

// CreateDatabaseParams holds validated inputs for creating a database.
type CreateDatabaseParams struct {
	Engine   string
	Name     string
	Encoding string
	Owner    string
	Collate  string
}

// CreateDatabase creates a database (UTF8 / utf8mb4 by default).
func (s *Service) CreateDatabase(r Runner, c ConnSpec, p CreateDatabaseParams) (map[string]any, error) {
	name, err := ValidateDBName(c.Engine, p.Name)
	if err != nil {
		return nil, err
	}
	enc, err := ValidateEncoding(p.Encoding)
	if err != nil {
		return nil, err
	}
	collate, err := ValidateCollate(p.Collate)
	if err != nil {
		return nil, err
	}
	if c.Engine == EnginePostgreSQL {
		if enc == "" {
			enc = "UTF8"
		}
		if strings.EqualFold(enc, "utf-8") || strings.EqualFold(enc, "utf8") {
			enc = "UTF8"
		}
		owner := strings.TrimSpace(p.Owner)
		if owner != "" {
			if _, err := ValidateUsername(owner); err != nil {
				return nil, errBad("所有者不合法：" + err.Error())
			}
		}
		exists, err := s.pgDatabaseExists(r, c, name)
		if err != nil {
			return nil, err
		}
		if exists {
			return nil, errConflict("数据库「" + name + "」已存在")
		}
		sql := "CREATE DATABASE " + QuotePGIdent(name) + " WITH ENCODING " + QuotePgLiteral(enc)
		if owner != "" {
			sql += " OWNER " + QuotePGIdent(owner)
		}
		if collate != "" {
			sql += " LC_COLLATE " + QuotePgLiteral(collate) + " TEMPLATE template0"
		}
		sql += ";\n"
		cmd, stdin := buildPGRunScriptExec(c, adminDB(c), false, 20, sql)
		res, err := s.execRaw(r, cmd, stdin, 25*time.Second)
		if err != nil {
			return nil, err
		}
		if res.Code != 0 {
			oe := execResultError(res, c.Engine, "创建数据库失败：")
			if strings.Contains(strings.ToLower(oe.Details), "already exists") {
				return nil, errConflict("数据库「" + name + "」已存在")
			}
			return nil, oe
		}
		return map[string]any{"ok": true, "name": name, "engine": c.Engine}, nil
	}
	// MySQL / MariaDB
	charset := "utf8mb4"
	if enc != "" {
		charset = enc
	}
	if collate == "" && enc == "" {
		collate = "utf8mb4_unicode_ci"
	}
	exists, err := s.mysqlDatabaseExists(r, c, name)
	if err != nil {
		return nil, err
	}
	if exists {
		return nil, errConflict("数据库「" + name + "」已存在")
	}
	sql := "CREATE DATABASE " + QuoteMySQLIdent(name) + " CHARACTER SET " + charset
	if collate != "" {
		sql += " COLLATE " + collate
	}
	sql += ";\n"
	cmd, stdin := buildMySQLRunScriptExec(c, "", sql)
	res, err := s.execRaw(r, cmd, stdin, 25*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 {
		oe := execResultError(res, c.Engine, "创建数据库失败：")
		if strings.Contains(strings.ToLower(oe.Details), "exists") {
			return nil, errConflict("数据库「" + name + "」已存在")
		}
		return nil, oe
	}
	return map[string]any{"ok": true, "name": name, "engine": c.Engine}, nil
}

// DropDatabase drops a database after explicit confirmation.
func (s *Service) DropDatabase(r Runner, c ConnSpec, name string, confirm bool) (map[string]any, error) {
	name, err := ValidateDBName(c.Engine, name)
	if err != nil {
		return nil, err
	}
	if !confirm {
		return nil, errBad("危险操作需要 confirm:true 确认")
	}
	if IsSystemDatabase(c.Engine, name) {
		return nil, errBad("禁止删除系统数据库「" + name + "」")
	}
	var sql string
	if c.Engine == EnginePostgreSQL {
		exists, err := s.pgDatabaseExists(r, c, name)
		if err != nil {
			return nil, err
		}
		if !exists {
			return nil, errNotFound("数据库「" + name + "」不存在")
		}
		// Connect to "postgres" so the session is not connected to the target.
		dropSpec := c
		dropSpec.Database = ""
		sql = "DROP DATABASE " + QuotePGIdent(name) + ";\n"
		cmd, stdin := buildPGRunScriptExec(dropSpec, "postgres", false, 20, sql)
		res, err := s.execRaw(r, cmd, stdin, 25*time.Second)
		if err != nil {
			return nil, err
		}
		if res.Code != 0 {
			return nil, execResultError(res, c.Engine, "删除数据库失败：")
		}
		return map[string]any{"ok": true, "name": name}, nil
	}
	exists, err := s.mysqlDatabaseExists(r, c, name)
	if err != nil {
		return nil, err
	}
	if !exists {
		return nil, errNotFound("数据库「" + name + "」不存在")
	}
	sql = "DROP DATABASE " + QuoteMySQLIdent(name) + ";\n"
	cmd, stdin := buildMySQLRunScriptExec(c, "", sql)
	res, err := s.execRaw(r, cmd, stdin, 25*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 {
		return nil, execResultError(res, c.Engine, "删除数据库失败：")
	}
	return map[string]any{"ok": true, "name": name}, nil
}

/* ------------------------------ users ------------------------------ */

type UserInfo struct {
	Name            string `json:"name"`
	Host            string `json:"host,omitempty"`
	IsAdmin         bool   `json:"isAdmin"`
	CanLogin        bool   `json:"canLogin"`
	PasswordSet     bool   `json:"passwordSet"`
	PrivilegesCount int    `json:"privilegesCount"`
	CreatedAt       string `json:"createdAt,omitempty"`
	CanCreateDB     bool   `json:"canCreateDb,omitempty"`
	System          bool   `json:"system"`
}

type UsersResult struct {
	Engine string     `json:"engine"`
	Users  []UserInfo `json:"users"`
}

// ListUsers lists database roles/users (system/internal accounts are hidden
// where appropriate, and flagged when shown).
func (s *Service) ListUsers(r Runner, c ConnSpec) (*UsersResult, error) {
	out := &UsersResult{Engine: c.Engine, Users: []UserInfo{}}
	if c.Engine == EnginePostgreSQL {
		sql := `SELECT r.rolname AS name, r.rolsuper AS is_admin, r.rolcanlogin AS can_login, r.rolcreatedb AS can_createdb,
  (r.rolpassword IS NOT NULL AND r.rolpassword <> '') AS password_set
FROM pg_roles r
WHERE r.rolname NOT LIKE 'pg_%'
ORDER BY r.rolname;`
		rs, err := s.runQueryRS(r, c, adminDB(c), sql, 20*time.Second)
		if err != nil {
			return nil, err
		}
		iName, iAdmin, iLogin := rs.colIndex("name"), rs.colIndex("is_admin"), rs.colIndex("can_login")
		iCreate, iPw := rs.colIndex("can_createdb"), rs.colIndex("password_set")
		for _, row := range rs.Rows {
			name := asString(rs.cell(row, iName))
			out.Users = append(out.Users, UserInfo{
				Name: name, IsAdmin: asBool(rs.cell(row, iAdmin)), CanLogin: asBool(rs.cell(row, iLogin)),
				PasswordSet: asBool(rs.cell(row, iPw)), CanCreateDB: asBool(rs.cell(row, iCreate)),
				System: IsSystemUser(c.Engine, name, ""),
			})
		}
		return out, nil
	}
	sql := `SELECT User AS name, Host AS host,
  (User = 'root') AS is_admin,
  (authentication_string IS NOT NULL AND authentication_string <> '') AS password_set
FROM mysql.user
WHERE User NOT IN ('mysql.sys','mysql.session','mysql.infoschema','debian-sys-maint')
  AND User <> ''
ORDER BY User, Host;`
	rs, err := s.runQueryRS(r, c, "", sql, 20*time.Second)
	if err != nil {
		return nil, err
	}
	iName, iHost, iAdmin, iPw := rs.colIndex("name"), rs.colIndex("host"), rs.colIndex("is_admin"), rs.colIndex("password_set")
	for _, row := range rs.Rows {
		name := asString(rs.cell(row, iName))
		host := asString(rs.cell(row, iHost))
		out.Users = append(out.Users, UserInfo{
			Name: name, Host: host, IsAdmin: asBool(rs.cell(row, iAdmin)), CanLogin: true,
			PasswordSet: asBool(rs.cell(row, iPw)), System: IsSystemUser(c.Engine, name, host),
		})
	}
	return out, nil
}

// CreateUserParams holds inputs for user creation.
type CreateUserParams struct {
	Engine     string
	Username   string
	Password   string
	Privileges string
	Database   string
	Host       string
	GrantAll   bool
}

// CreateUser creates a database user and optionally grants it access to a
// database. Passwords are only passed via stdin and never audited or returned.
func (s *Service) CreateUser(r Runner, c ConnSpec, p CreateUserParams) (map[string]any, error) {
	username, err := ValidateUsername(p.Username)
	if err != nil {
		return nil, err
	}
	if err := ValidatePassword(p.Password); err != nil {
		return nil, err
	}
	priv, err := ValidatePrivileges(p.Privileges)
	if err != nil {
		return nil, err
	}
	if p.GrantAll {
		priv = "all"
	}
	dbName := strings.TrimSpace(p.Database)
	if dbName != "" {
		if _, err := ValidateIdent(dbName, "数据库名称"); err != nil {
			return nil, err
		}
	}
	if c.Engine == EnginePostgreSQL {
		exists, err := s.pgRoleExists(r, c, username)
		if err != nil {
			return nil, err
		}
		if exists {
			return nil, errConflict("用户「" + username + "」已存在")
		}
		if dbName != "" {
			ok, err := s.pgDatabaseExists(r, c, dbName)
			if err != nil {
				return nil, err
			}
			if !ok {
				return nil, errNotFound("数据库「" + dbName + "」不存在")
			}
		}
		createSQL := "CREATE ROLE " + QuotePGIdent(username) + " WITH LOGIN PASSWORD " + QuotePgLiteral(p.Password) + ";\n"
		cmd, stdin := buildPGRunScriptExec(c, adminDB(c), false, 20, createSQL)
		res, err := s.execRaw(r, cmd, stdin, 25*time.Second)
		if err != nil {
			return nil, err
		}
		if res.Code != 0 {
			oe := execResultError(res, c.Engine, "创建用户失败：")
			if strings.Contains(strings.ToLower(oe.Details), "already exists") {
				return nil, errConflict("用户「" + username + "」已存在")
			}
			return nil, oe
		}
		cleanup := func() {
			csql := "DROP ROLE IF EXISTS " + QuotePGIdent(username) + ";\n"
			ccmd, cstdin := buildPGRunScriptExec(c, adminDB(c), false, 10, csql)
			_, _ = s.execRaw(r, ccmd, cstdin, 12*time.Second)
		}
		if dbName != "" {
			grantDB := "GRANT ALL PRIVILEGES ON DATABASE " + QuotePGIdent(dbName) + " TO " + QuotePGIdent(username) + ";\n"
			if priv != "all" {
				grantDB = "GRANT CONNECT ON DATABASE " + QuotePGIdent(dbName) + " TO " + QuotePGIdent(username) + ";\n"
			}
			cmd2, stdin2 := buildPGRunScriptExec(c, adminDB(c), false, 20, grantDB)
			res2, err := s.execRaw(r, cmd2, stdin2, 25*time.Second)
			if err != nil || res2.Code != 0 {
				cleanup()
				if oe, ok := asOpError(err); ok {
					return nil, oe
				}
				if res2.Code != 0 {
					return nil, execResultError(res2, c.Engine, "授权失败：")
				}
				return nil, err
			}
			var schemaSQL string
			switch priv {
			case "all":
				schemaSQL = "GRANT ALL PRIVILEGES ON SCHEMA public TO " + QuotePGIdent(username) + ";\n" +
					"GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO " + QuotePGIdent(username) + ";\n" +
					"GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO " + QuotePGIdent(username) + ";\n" +
					"ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO " + QuotePGIdent(username) + ";\n" +
					"ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO " + QuotePGIdent(username) + ";\n"
			case "readonly":
				schemaSQL = "GRANT USAGE ON SCHEMA public TO " + QuotePGIdent(username) + ";\n" +
					"GRANT SELECT ON ALL TABLES IN SCHEMA public TO " + QuotePGIdent(username) + ";\n" +
					"GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO " + QuotePGIdent(username) + ";\n" +
					"ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO " + QuotePGIdent(username) + ";\n"
			default: // custom: connect + usage only
				schemaSQL = "GRANT USAGE ON SCHEMA public TO " + QuotePGIdent(username) + ";\n"
			}
			cmd3, stdin3 := buildPGRunScriptExec(c, dbName, false, 20, schemaSQL)
			res3, err := s.execRaw(r, cmd3, stdin3, 25*time.Second)
			if err != nil || res3.Code != 0 {
				cleanup()
				if oe, ok := asOpError(err); ok {
					return nil, oe
				}
				if res3.Code != 0 {
					return nil, execResultError(res3, c.Engine, "授权失败：")
				}
				return nil, err
			}
		} else if priv == "all" {
			gsql := "ALTER ROLE " + QuotePGIdent(username) + " WITH CREATEDB CREATEROLE;\n"
			cmd2, stdin2 := buildPGRunScriptExec(c, adminDB(c), false, 20, gsql)
			res2, err := s.execRaw(r, cmd2, stdin2, 25*time.Second)
			if err != nil || res2.Code != 0 {
				cleanup()
				if oe, ok := asOpError(err); ok {
					return nil, oe
				}
				return nil, execResultError(res2, c.Engine, "授权失败：")
			}
		}
		return map[string]any{"ok": true, "username": username, "engine": c.Engine, "privileges": priv, "database": dbName}, nil
	}
	// MySQL / MariaDB
	host, err := ValidateMySQLHost(p.Host)
	if err != nil {
		return nil, err
	}
	exists, err := s.mysqlUserExists(r, c, username, host)
	if err != nil {
		return nil, err
	}
	if exists {
		return nil, errConflict("用户「" + username + "@" + host + "」已存在")
	}
	if dbName != "" {
		ok, err := s.mysqlDatabaseExists(r, c, dbName)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, errNotFound("数据库「" + dbName + "」不存在")
		}
	}
	acct := QuoteMySQLString(username) + "@" + QuoteMySQLString(host)
	var b strings.Builder
	b.WriteString("CREATE USER " + acct + " IDENTIFIED BY " + QuoteMySQLString(p.Password) + ";\n")
	scope := "*.*"
	if dbName != "" {
		scope = QuoteMySQLIdent(dbName) + ".*"
	}
	switch priv {
	case "all":
		b.WriteString("GRANT ALL PRIVILEGES ON " + scope + " TO " + acct + ";\n")
	case "readonly":
		b.WriteString("GRANT SELECT ON " + scope + " TO " + acct + ";\n")
	default:
		b.WriteString("GRANT SELECT, INSERT, UPDATE, DELETE ON " + scope + " TO " + acct + ";\n")
	}
	b.WriteString("FLUSH PRIVILEGES;\n")
	cmd, stdin := buildMySQLRunScriptExec(c, "", b.String())
	res, err := s.execRaw(r, cmd, stdin, 25*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 {
		oe := execResultError(res, c.Engine, "创建用户失败：")
		if strings.Contains(strings.ToLower(oe.Details), "operation create user failed") || strings.Contains(strings.ToLower(oe.Details), "exists") {
			return nil, errConflict("用户「" + username + "@" + host + "」已存在")
		}
		return nil, oe
	}
	return map[string]any{"ok": true, "username": username, "host": host, "engine": c.Engine, "privileges": priv, "database": dbName}, nil
}

func (s *Service) pgRoleExists(r Runner, c ConnSpec, username string) (bool, error) {
	rs, err := s.runQueryRS(r, c, adminDB(c), "SELECT 1 AS ex FROM pg_roles WHERE rolname = "+QuotePgLiteral(username)+";", 15*time.Second)
	if err != nil {
		return false, err
	}
	return len(rs.Rows) > 0, nil
}

func (s *Service) mysqlUserExists(r Runner, c ConnSpec, username, host string) (bool, error) {
	sql := "SELECT 1 AS ex FROM mysql.user WHERE User = " + QuoteMySQLString(username) + " AND Host = " + QuoteMySQLString(host) + ";"
	rs, err := s.runQueryRS(r, c, "", sql, 15*time.Second)
	if err != nil {
		return false, err
	}
	return len(rs.Rows) > 0, nil
}

// ChangePassword updates a user's password after validation.
func (s *Service) ChangePassword(r Runner, c ConnSpec, username, password, host string) (map[string]any, error) {
	username, err := ValidateUsername(username)
	if err != nil {
		return nil, err
	}
	if err := ValidatePassword(password); err != nil {
		return nil, err
	}
	if IsSystemUser(c.Engine, username, host) {
		return nil, errBad("禁止修改系统用户「" + username + "」的密码")
	}
	if c.Engine == EnginePostgreSQL {
		ok, err := s.pgRoleExists(r, c, username)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, errNotFound("用户「" + username + "」不存在")
		}
		sql := "ALTER ROLE " + QuotePGIdent(username) + " WITH PASSWORD " + QuotePgLiteral(password) + ";\n"
		cmd, stdin := buildPGRunScriptExec(c, adminDB(c), false, 20, sql)
		res, err := s.execRaw(r, cmd, stdin, 25*time.Second)
		if err != nil {
			return nil, err
		}
		if res.Code != 0 {
			return nil, execResultError(res, c.Engine, "修改密码失败：")
		}
		return map[string]any{"ok": true, "username": username}, nil
	}
	host, err = ValidateMySQLHost(host)
	if err != nil {
		return nil, err
	}
	ok, err := s.mysqlUserExists(r, c, username, host)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, errNotFound("用户「" + username + "@" + host + "」不存在")
	}
	acct := QuoteMySQLString(username) + "@" + QuoteMySQLString(host)
	sql := "ALTER USER " + acct + " IDENTIFIED BY " + QuoteMySQLString(password) + ";\nFLUSH PRIVILEGES;\n"
	cmd, stdin := buildMySQLRunScriptExec(c, "", sql)
	res, err := s.execRaw(r, cmd, stdin, 25*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 {
		return nil, execResultError(res, c.Engine, "修改密码失败：")
	}
	return map[string]any{"ok": true, "username": username, "host": host}, nil
}

// DropUser removes a database user after explicit confirmation.
func (s *Service) DropUser(r Runner, c ConnSpec, username, host string, confirm bool) (map[string]any, error) {
	username, err := ValidateUsername(username)
	if err != nil {
		return nil, err
	}
	if !confirm {
		return nil, errBad("危险操作需要 confirm:true 确认")
	}
	if IsSystemUser(c.Engine, username, host) {
		return nil, errBad("禁止删除系统用户「" + username + "」")
	}
	if c.Mode == "custom" && username == c.User {
		return nil, errBad("禁止删除当前连接正在使用的用户「" + username + "」")
	}
	if c.Engine == EnginePostgreSQL {
		if c.User == username && c.Mode != "custom" {
			return nil, errBad("禁止删除当前连接正在使用的用户「" + username + "」")
		}
		ok, err := s.pgRoleExists(r, c, username)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, errNotFound("用户「" + username + "」不存在")
		}
		sql := "DROP ROLE " + QuotePGIdent(username) + ";\n"
		cmd, stdin := buildPGRunScriptExec(c, adminDB(c), false, 20, sql)
		res, err := s.execRaw(r, cmd, stdin, 25*time.Second)
		if err != nil {
			return nil, err
		}
		if res.Code != 0 {
			oe := execResultError(res, c.Engine, "删除用户失败：")
			if strings.Contains(strings.ToLower(oe.Details), "objects depend on it") {
				oe.Msg = "无法删除用户：该用户仍拥有数据库对象或权限依赖，请先删除其依赖对象或撤销授权后再试"
			}
			return nil, oe
		}
		return map[string]any{"ok": true, "username": username}, nil
	}
	host, err = ValidateMySQLHost(host)
	if err != nil {
		return nil, err
	}
	if c.Mode != "custom" && username == "root" {
		return nil, errBad("禁止删除系统用户「root」")
	}
	ok, err := s.mysqlUserExists(r, c, username, host)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, errNotFound("用户「" + username + "@" + host + "」不存在")
	}
	acct := QuoteMySQLString(username) + "@" + QuoteMySQLString(host)
	sql := "DROP USER " + acct + ";\nFLUSH PRIVILEGES;\n"
	cmd, stdin := buildMySQLRunScriptExec(c, "", sql)
	res, err := s.execRaw(r, cmd, stdin, 25*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 {
		return nil, execResultError(res, c.Engine, "删除用户失败：")
	}
	return map[string]any{"ok": true, "username": username, "host": host}, nil
}

/* ------------------------------ sessions ------------------------------ */

// CreateSessionParams holds custom connection inputs.
type CreateSessionParams struct {
	HostID   string
	Engine   string
	Host     string
	Port     int
	User     string
	Password string
	Database string
}

// CreateSession validates the custom connection parameters, verifies
// connectivity to the target database server and stores an in-memory session.
func (s *Service) CreateSession(hostID string, p CreateSessionParams) (*PublicSession, error) {
	eng, err := NormalizeEngine(p.Engine)
	if err != nil {
		return nil, err
	}
	host, err := ValidateNetHost(p.Host)
	if err != nil {
		return nil, err
	}
	defPort := 5432
	if eng == EngineMySQL {
		defPort = 3306
	}
	port, err := ValidatePort(p.Port, defPort)
	if err != nil {
		return nil, err
	}
	user := strings.TrimSpace(p.User)
	if user == "" {
		user = "postgres"
		if eng == EngineMySQL {
			user = "root"
		}
	}
	if len(user) > 128 || strings.ContainsAny(user, "\x00\n\r") {
		return nil, errBad("连接用户名不合法")
	}
	pw := p.Password
	if strings.ContainsRune(pw, 0) || len(pw) > 1024 {
		return nil, errBad("密码不合法")
	}
	dbName := strings.TrimSpace(p.Database)
	if dbName != "" {
		if _, err := ValidateIdent(dbName, "数据库名称"); err != nil {
			return nil, err
		}
	}
	runner, rec, closer, err := s.openHost(hostID)
	if err != nil {
		return nil, err
	}
	defer closer()
	spec := ConnSpec{Engine: eng, Mode: "custom", Host: host, Port: port, User: user, Password: pw, Database: dbName}
	cmd, stdin := buildConnTestScript(spec)
	res, err := s.execRaw(runner, cmd, stdin, 15*time.Second)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			if oe.Status == 400 && strings.Contains(oe.Msg, "超时") {
				return nil, errBad("连接数据库失败：连接超时")
			}
			if oe.Status == 400 && strings.Contains(oe.Msg, "客户端") {
				return nil, errBad("连接数据库失败：" + oe.Msg)
			}
			return nil, oe
		}
		return nil, errBadGateway("SSH 执行失败：" + sshpkg.DescribeError(err))
	}
	if res.Code != 0 {
		details := strings.TrimSpace(res.Stderr)
		var summary string
		if eng == EnginePostgreSQL {
			summary = PgErrorSummary(details)
		} else {
			summary = MySQLErrorSummary(details)
		}
		if summary == "" {
			summary = FirstLine(details, 200)
		}
		return nil, errWithDetails(400, "连接数据库失败："+summary, details)
	}
	mk := parseMarkers(res.Stdout)
	serverVersion := mk["NEBULA_SERVER_VERSION"]
	if serverVersion == "" {
		serverVersion = FirstLine(res.Stdout, 80)
	}
	sess, err := s.sessions.Create(&Session{
		HostID: hostID, Engine: eng, Host: host, Port: port, User: user, Password: pw,
		Database: dbName, ServerVersion: serverVersion,
	})
	if err != nil {
		return nil, &OpError{Status: 500, Msg: "创建连接会话失败"}
	}
	pub := sess.Public()
	s.audit(rec.ID, rec.Name, "plugin", "数据库管理: 建立自定义连接 "+engineDisplay(eng)+" "+host+":"+strconv.Itoa(port)+"（用户 "+user+"）", map[string]any{
		"engine": eng, "host": host, "port": port, "user": user, "ok": true,
	})
	return &pub, nil
}

func engineDisplay(eng string) string {
	if eng == EnginePostgreSQL {
		return "PostgreSQL"
	}
	return "MySQL"
}

/* ------------------------------ unused placeholder ------------------------------ */

var _ = context.Background
var _ = sort.Strings
var _ = sync.Mutex{}
var _ = builtin.Deps{}
