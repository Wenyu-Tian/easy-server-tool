package nebulaedeploy

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

/* ---------------- external database URL parsing ---------------- */

// externalConn is the parsed, non-secret projection of an external database URL.
// Password is only used inside the driver and never serialized into responses.
type externalConn struct {
	Engine   string
	Scheme   string
	Host     string
	Port     int
	Database string
	User     string
	Password string
	Params   url.Values
	RawURL   string
}

// parseExternalURL validates an external database connection string against
// the declared engine and extracts connection parts.
func parseExternalURL(engine, raw string) (*externalConn, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, errors.New("连接串不能为空")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" {
		return nil, errors.New("连接串格式不合法")
	}
	if u.Opaque != "" {
		return nil, errors.New("连接串格式不合法")
	}
	scheme := strings.ToLower(u.Scheme)
	engine = strings.ToLower(strings.TrimSpace(engine))
	if engine == "" {
		switch scheme {
		case "postgres", "postgresql":
			engine = "postgres"
		case "mysql":
			engine = "mysql"
		}
	}
	switch {
	case engine == "postgres" && (scheme == "postgres" || scheme == "postgresql"):
	case engine == "mysql" && scheme == "mysql":
	default:
		return nil, fmt.Errorf("连接串协议 %s:// 与引擎 %s 不匹配（postgres 需 postgres:// 或 postgresql://，mysql 需 mysql://）", scheme, engine)
	}
	host := u.Hostname()
	if host == "" {
		return nil, errors.New("连接串缺少主机名")
	}
	port := 0
	if p := u.Port(); p != "" {
		n, err := strconv.Atoi(p)
		if err != nil || n <= 0 || n > 65535 {
			return nil, errors.New("连接串端口不合法")
		}
		port = n
	} else if engine == "postgres" {
		port = 5432
	} else {
		port = 3306
	}
	dbName := strings.TrimPrefix(u.Path, "/")
	dbName, err = url.PathUnescape(dbName)
	if err != nil {
		return nil, errors.New("连接串数据库名不合法")
	}
	if dbName == "" {
		return nil, errors.New("连接串缺少数据库名")
	}
	if strings.Contains(dbName, "/") || strings.ContainsRune(dbName, 0) {
		return nil, errors.New("连接串数据库名不合法")
	}
	user, pass := "", ""
	if u.User != nil {
		user = u.User.Username()
		if p, ok := u.User.Password(); ok {
			pass = p
		}
	}
	params := url.Values{}
	for k, v := range u.Query() {
		params[k] = v
	}
	return &externalConn{
		Engine: engine, Scheme: scheme, Host: host, Port: port, Database: dbName,
		User: user, Password: pass, Params: params, RawURL: raw,
	}, nil
}

// redactedEndpoint returns "host:port/db" without credentials for display.
func (c *externalConn) redactedEndpoint() string {
	return fmt.Sprintf("%s:%d/%s", c.Host, c.Port, c.Database)
}

/* ---------------- local client process helpers ---------------- */

func isExecFile(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir() && st.Mode()&0o111 != 0
}

func pgMajorOf(path string) int {
	dir := filepath.Base(filepath.Dir(filepath.Dir(path)))
	n, _ := strconv.Atoi(dir)
	return n
}

// findPGBin resolves a PostgreSQL client binary, preferring the newest
// versioned server package directory (e.g. /usr/lib/postgresql/16/bin) so
// pg_dump matches newer servers, then falling back to PATH.
func findPGBin(name string) (string, error) {
	if dir := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_PG_BIN_DIR")); dir != "" {
		p := filepath.Join(dir, name)
		if isExecFile(p) {
			return p, nil
		}
	}
	matches, _ := filepath.Glob("/usr/lib/postgresql/*/bin/" + name)
	sort.Slice(matches, func(i, j int) bool { return pgMajorOf(matches[i]) > pgMajorOf(matches[j]) })
	for _, m := range matches {
		if isExecFile(m) {
			return m, nil
		}
	}
	if p, err := exec.LookPath(name); err == nil {
		return p, nil
	}
	return "", fmt.Errorf("未找到 %s 客户端（请安装 postgresql-client）", name)
}

func findMySQLBin(name string) (string, error) {
	if dir := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_MYSQL_BIN_DIR")); dir != "" {
		p := filepath.Join(dir, name)
		if isExecFile(p) {
			return p, nil
		}
	}
	if p, err := exec.LookPath(name); err == nil {
		return p, nil
	}
	return "", fmt.Errorf("未找到 %s 客户端（请安装 mysql-client）", name)
}

func pgClientEnv(cn *externalConn) []string {
	env := append([]string{}, os.Environ()...)
	env = append(env,
		"PGPASSWORD="+cn.Password,
		"PGUSER="+cn.User,
		"PGHOST="+cn.Host,
		"PGPORT="+strconv.Itoa(cn.Port),
		"PGDATABASE="+cn.Database,
		"PGCONNECT_TIMEOUT=5",
		"PGAPPNAME=nebula-deploy",
	)
	ssl := strings.TrimSpace(cn.Params.Get("sslmode"))
	if ssl != "" {
		env = append(env, "PGSSLMODE="+ssl)
	}
	return env
}

func mysqlClientEnv(cn *externalConn) []string {
	env := append([]string{}, os.Environ()...)
	env = append(env, "MYSQL_PWD="+cn.Password)
	return env
}

func runLocalDBTool(ctx context.Context, bin string, args []string, env []string, stdin []byte, timeout time.Duration) (string, string, error) {
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(cctx, bin, args...)
	cmd.Env = env
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var out, errb bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errb
	err := cmd.Run()
	if cctx.Err() == context.DeadlineExceeded && err != nil {
		err = errors.New("命令执行超时")
	}
	return out.String(), errb.String(), err
}

func localToolError(tool string, stderr, stdout string) error {
	msg := strings.TrimSpace(stderr)
	if msg == "" {
		msg = strings.TrimSpace(stdout)
	}
	if len(msg) > 800 {
		msg = msg[len(msg)-800:]
	}
	return errors.New(RedactString(msg))
}

/* ---------------- external database driver ---------------- */

// externalDBDriver talks to a user-managed PostgreSQL/MySQL server through the
// local psql/mysql/pg_dump/mysqldump clients. The `password` argument passed
// to the DBDriver methods carries the decrypted external URL.
type externalDBDriver struct {
	app *App
}

func (e *externalDBDriver) Name() string { return "external" }

func (e *externalDBDriver) Ensure(ctx context.Context, c *Database, password string) error {
	return errors.New("外部数据库由外部管理，不需要本机创建")
}

func (e *externalDBDriver) connFor(c *Database, secret string) (*externalConn, error) {
	return parseExternalURL(c.Engine, secret)
}

func (e *externalDBDriver) Exec(ctx context.Context, c *Database, secret, sqlText string) error {
	cn, err := e.connFor(c, secret)
	if err != nil {
		return err
	}
	if cn.Engine == "postgres" {
		psql, err := findPGBin("psql")
		if err != nil {
			return err
		}
		args := []string{"-h", cn.Host, "-p", strconv.Itoa(cn.Port), "-U", cn.User, "-d", cn.Database,
			"-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", "-"}
		out, errb, err := runLocalDBTool(ctx, psql, args, pgClientEnv(cn), []byte(sqlText), 120*time.Second)
		if err != nil {
			return localToolError("psql", errb, out)
		}
		return nil
	}
	mysqlBin, err := findMySQLBin("mysql")
	if err != nil {
		return err
	}
	args := []string{"-h", cn.Host, "-P", strconv.Itoa(cn.Port), "-u", cn.User, "-B", cn.Database}
	out, errb, err := runLocalDBTool(ctx, mysqlBin, args, mysqlClientEnv(cn), []byte(sqlText), 120*time.Second)
	if err != nil {
		return localToolError("mysql", errb, out)
	}
	return nil
}

func (e *externalDBDriver) Query(ctx context.Context, c *Database, secret, sqlText string, limit int, timeout time.Duration) (*QueryResult, error) {
	cn, err := e.connFor(c, secret)
	if err != nil {
		return nil, err
	}
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	ms := timeout.Milliseconds()
	if cn.Engine == "postgres" {
		psql, err := findPGBin("psql")
		if err != nil {
			return nil, err
		}
		wrapped := fmt.Sprintf("SET statement_timeout = '%dms';\nSET default_transaction_read_only = on;\nSELECT * FROM (\n%s\n) AS nd_sub LIMIT %d;\n", ms, sqlText, limit+1)
		args := []string{"-h", cn.Host, "-p", strconv.Itoa(cn.Port), "-U", cn.User, "-d", cn.Database,
			"-X", "-q", "-A", "--csv", "-v", "ON_ERROR_STOP=1", "-f", "-"}
		out, errb, err := runLocalDBTool(ctx, psql, args, pgClientEnv(cn), []byte(wrapped), timeout+3*time.Second)
		if err != nil {
			return nil, errors.New(RedactString(friendlyDBError(errb, out)))
		}
		res, err := parseCSVResultInternal(out, limit, limit+1)
		if err != nil {
			return nil, err
		}
		res.Engine = c.Engine
		return res, nil
	}
	mysqlBin, err := findMySQLBin("mysql")
	if err != nil {
		return nil, err
	}
	wrapped := fmt.Sprintf("SET SESSION max_execution_time=%d;\nSTART TRANSACTION READ ONLY;\nSELECT * FROM (\n%s\n) AS nd_sub LIMIT %d;\nROLLBACK;\n", ms, sqlText, limit+1)
	args := []string{"-h", cn.Host, "-P", strconv.Itoa(cn.Port), "-u", cn.User, "-B", "--default-character-set=utf8mb4", cn.Database}
	out, errb, err := runLocalDBTool(ctx, mysqlBin, args, mysqlClientEnv(cn), []byte(wrapped), timeout+3*time.Second)
	if err != nil {
		return nil, errors.New(RedactString(friendlyDBError(errb, out)))
	}
	res, err := parseTSVResultInternal(out, limit, limit+1)
	if err != nil {
		return nil, err
	}
	res.Engine = c.Engine
	return res, nil
}

func (e *externalDBDriver) Dump(ctx context.Context, c *Database, secret, outPath string) error {
	cn, err := e.connFor(c, secret)
	if err != nil {
		return err
	}
	var stdout, stderr string
	if cn.Engine == "postgres" {
		pgDump, err := findPGBin("pg_dump")
		if err != nil {
			return err
		}
		args := []string{"-h", cn.Host, "-p", strconv.Itoa(cn.Port), "-U", cn.User, "-d", cn.Database, "--no-owner", "--no-privileges"}
		stdout, stderr, err = runLocalDBTool(ctx, pgDump, args, pgClientEnv(cn), nil, 5*time.Minute)
		if err != nil {
			return fmt.Errorf("数据库备份失败：%s", RedactString(friendlyDBError(stderr, stdout)))
		}
	} else {
		mysqldump, err := findMySQLBin("mysqldump")
		if err != nil {
			return err
		}
		args := []string{"-h", cn.Host, "-P", strconv.Itoa(cn.Port), "-u", cn.User,
			"--single-transaction", "--no-tablespaces", "--default-character-set=utf8mb4", cn.Database}
		stdout, stderr, err = runLocalDBTool(ctx, mysqldump, args, mysqlClientEnv(cn), nil, 5*time.Minute)
		if err != nil {
			return fmt.Errorf("数据库备份失败：%s", RedactString(friendlyDBError(stderr, stdout)))
		}
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0o700); err != nil {
		return err
	}
	return writeGzip(outPath, []byte(stdout))
}

func (e *externalDBDriver) Restore(ctx context.Context, c *Database, secret, dumpPath string) error {
	cn, err := e.connFor(c, secret)
	if err != nil {
		return err
	}
	raw, err := readGzip(dumpPath)
	if err != nil {
		return err
	}
	if cn.Engine == "postgres" {
		psql, err := findPGBin("psql")
		if err != nil {
			return err
		}
		// Overwrite semantics: recreate the public schema inside the database.
		script := "SET statement_timeout = 0;\nDROP SCHEMA IF EXISTS public CASCADE;\nCREATE SCHEMA public;\n" + string(raw) + "\n"
		args := []string{"-h", cn.Host, "-p", strconv.Itoa(cn.Port), "-U", cn.User, "-d", cn.Database,
			"-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", "-"}
		out, errb, err := runLocalDBTool(ctx, psql, args, pgClientEnv(cn), []byte(script), 5*time.Minute)
		if err != nil {
			return fmt.Errorf("数据库恢复失败：%s", RedactString(friendlyDBError(errb, out)))
		}
		return nil
	}
	mysqlBin, err := findMySQLBin("mysql")
	if err != nil {
		return err
	}
	script := "SET FOREIGN_KEY_CHECKS=0;\n" + string(raw) + "\nSET FOREIGN_KEY_CHECKS=1;\n"
	args := []string{"-h", cn.Host, "-P", strconv.Itoa(cn.Port), "-u", cn.User, "-B", cn.Database}
	out, errb, err := runLocalDBTool(ctx, mysqlBin, args, mysqlClientEnv(cn), []byte(script), 5*time.Minute)
	if err != nil {
		return fmt.Errorf("数据库恢复失败：%s", RedactString(friendlyDBError(errb, out)))
	}
	return nil
}

func (e *externalDBDriver) Remove(ctx context.Context, c *Database, purge bool) error {
	// External databases never own a container or data volume; only local dumps
	// created by manual backups are cleaned up here.
	if purge {
		dumpDir := e.app.dbDir(c.User, c.Name)
		if _, err := os.Stat(filepath.Join(dumpDir, "dumps")); err == nil {
			_ = os.RemoveAll(dumpDir)
		}
	}
	return nil
}

func (e *externalDBDriver) Stop(ctx context.Context, c *Database) error { return nil }

func (e *externalDBDriver) Start(ctx context.Context, c *Database, password string) error {
	return errors.New("外部数据库由外部管理，无法通过本机启动")
}

/* ---------------- fake external driver (in-memory sqlite, no volume) ---------------- */

var (
	fakeExtMu    sync.Mutex
	fakeExtConns = map[string]*sql.DB{}
)

func fakeExtDB(d *Database) (*sql.DB, error) {
	fakeExtMu.Lock()
	defer fakeExtMu.Unlock()
	if hd := fakeExtConns[d.ID]; hd != nil {
		return hd, nil
	}
	dsn := fmt.Sprintf("file:nd_ext_%s?mode=memory&cache=shared", d.ID)
	hd, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	hd.SetMaxOpenConns(1)
	fakeExtConns[d.ID] = hd
	return hd, nil
}

func fakeExtDrop(d *Database) {
	fakeExtMu.Lock()
	defer fakeExtMu.Unlock()
	if hd := fakeExtConns[d.ID]; hd != nil {
		_ = hd.Close()
		delete(fakeExtConns, d.ID)
	}
}

type fakeExternalDBDriver struct {
	app *App
}

func (f *fakeExternalDBDriver) Name() string { return "fake-external" }

func (f *fakeExternalDBDriver) Ensure(ctx context.Context, c *Database, secret string) error {
	if _, err := parseExternalURL(c.Engine, secret); err != nil {
		return err
	}
	if c.Status == "" || c.Status == "creating" {
		c.Status = "running"
	}
	c.UpdatedAt = nowISO()
	return f.app.updateDatabase(ctx, c)
}

func (f *fakeExternalDBDriver) Exec(ctx context.Context, c *Database, secret, sqlText string) error {
	if _, err := parseExternalURL(c.Engine, secret); err != nil {
		return err
	}
	hd, err := fakeExtDB(c)
	if err != nil {
		return err
	}
	_, err = hd.ExecContext(ctx, sqlText)
	return err
}

func (f *fakeExternalDBDriver) Query(ctx context.Context, c *Database, secret, sqlText string, limit int, timeout time.Duration) (*QueryResult, error) {
	if _, err := parseExternalURL(c.Engine, secret); err != nil {
		return nil, err
	}
	hd, err := fakeExtDB(c)
	if err != nil {
		return nil, err
	}
	return sqliteQuery(ctx, hd, c.Engine, sqlText, limit, timeout)
}

func (f *fakeExternalDBDriver) Dump(ctx context.Context, c *Database, secret, outPath string) error {
	if _, err := parseExternalURL(c.Engine, secret); err != nil {
		return err
	}
	hd, err := fakeExtDB(c)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0o700); err != nil {
		return err
	}
	return sqliteDumpToFile(ctx, hd, outPath)
}

func (f *fakeExternalDBDriver) Restore(ctx context.Context, c *Database, secret, dumpPath string) error {
	if _, err := parseExternalURL(c.Engine, secret); err != nil {
		return err
	}
	raw, err := readGzip(dumpPath)
	if err != nil {
		return err
	}
	hd, err := fakeExtDB(c)
	if err != nil {
		return err
	}
	// Drop all existing tables so the restore is an overwrite.
	if rows, err := hd.QueryContext(ctx, `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`); err == nil {
		var names []string
		for rows.Next() {
			var n string
			if rows.Scan(&n) == nil {
				names = append(names, n)
			}
		}
		rows.Close()
		for _, n := range names {
			_, _ = hd.ExecContext(ctx, `DROP TABLE IF EXISTS "`+strings.ReplaceAll(n, `"`, `""`)+`"`)
		}
	}
	if _, err := hd.ExecContext(ctx, string(raw)); err != nil {
		for _, stmt := range strings.Split(string(raw), ";\n") {
			s := strings.TrimSpace(stmt)
			if s == "" || strings.HasPrefix(s, "--") {
				continue
			}
			if _, err2 := hd.ExecContext(ctx, s); err2 != nil && !strings.Contains(strings.ToLower(err2.Error()), "already exists") {
				return err2
			}
		}
	}
	return nil
}

func (f *fakeExternalDBDriver) Remove(ctx context.Context, c *Database, purge bool) error {
	fakeExtDrop(c)
	if purge {
		dir := f.app.dbDir(c.User, c.Name)
		if _, err := os.Stat(filepath.Join(dir, "dumps")); err == nil {
			_ = os.RemoveAll(dir)
		}
	}
	return nil
}

func (f *fakeExternalDBDriver) Stop(ctx context.Context, c *Database) error { return nil }

func (f *fakeExternalDBDriver) Start(ctx context.Context, c *Database, password string) error {
	return errors.New("外部数据库由外部管理，无法通过本机启动")
}

/* ---------------- driver selection & tiny optional interfaces ---------------- */

// dbIsFake reports whether database operations run against the sqlite fake.
func (a *App) dbIsFake() bool {
	if a == nil {
		return true
	}
	if os.Getenv("NEBULA_DEPLOY_DB_REAL") == "1" {
		return os.Getenv("NEBULA_DEPLOY_DB_FAKE") == "1"
	}
	if os.Getenv("NEBULA_DEPLOY_DB_FAKE") == "1" {
		return true
	}
	return a.fake || a.runtimeMode == "fake"
}

// driverFor returns the driver responsible for a specific database: managed
// databases use the configured runtime driver, external databases use the
// external (local client) driver.
func (a *App) driverFor(d *Database) DBDriver {
	if d != nil && d.Mode == "external" {
		if a.dbIsFake() {
			return &fakeExternalDBDriver{app: a}
		}
		return &externalDBDriver{app: a}
	}
	if a.dbdrv == nil {
		a.dbdrv = newDBDriver(a)
	}
	return a.dbdrv
}

// dbSecretForDriver returns (secret, nil) where secret is the password for
// managed databases and the decrypted connection URL for external ones.
func (a *App) dbSecretForDriver(d *Database) (string, error) {
	pw, extURL, err := a.dbSecret(d)
	if err != nil {
		return "", err
	}
	if d.Mode == "external" {
		return extURL, nil
	}
	return pw, nil
}

type dbStarter interface {
	Start(ctx context.Context, c *Database, password string) error
}

type dbStopper interface {
	Stop(ctx context.Context, c *Database) error
}

type dbManifester interface {
	WriteDumpsManifest(d *Database) error
}
