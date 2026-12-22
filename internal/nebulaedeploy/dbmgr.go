package nebulaedeploy

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

// DBDriver abstracts managed database lifecycle and SQL execution.
type DBDriver interface {
	Name() string
	Ensure(ctx context.Context, db *Database, password string) error
	Dump(ctx context.Context, db *Database, password, outPath string) error
	Restore(ctx context.Context, db *Database, password, dumpPath string) error
	Exec(ctx context.Context, db *Database, password, sqlText string) error
	Query(ctx context.Context, db *Database, password, sqlText string, limit int, timeout time.Duration) (*QueryResult, error)
	Remove(ctx context.Context, db *Database, purge bool) error
	Stop(ctx context.Context, db *Database) error
}

func newDBDriver(a *App) DBDriver {
	// Explicit override for real-database verification while the runtime stays fake:
	// NEBULA_DEPLOY_DB_DRIVER=docker|fake.
	switch strings.ToLower(strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_DB_DRIVER"))) {
	case "fake":
		return &fakeDBDriver{app: a}
	case "docker":
		return &dockerDBDriver{app: a}
	}
	if a.fake || a.runtimeMode == "fake" || os.Getenv("NEBULA_DEPLOY_DB_FAKE") == "1" {
		return &fakeDBDriver{app: a}
	}
	return &dockerDBDriver{app: a}
}

func (a *App) dbDumpsDir(db *Database) string {
	return filepath.Join(a.dbDir(db.User, db.Name), "dumps")
}

func (a *App) dbDataDir(db *Database) string {
	return filepath.Join(a.dbDir(db.User, db.Name), "data")
}

/* ---------------- docker DB driver ---------------- */

type dockerDBDriver struct {
	app *App
	bin string
}

func (d *dockerDBDriver) Name() string { return "docker" }

func (d *dockerDBDriver) dbBinary() string {
	if d.bin == "" {
		d.bin = dockerBinary()
	}
	return d.bin
}

func (d *dockerDBDriver) run(ctx context.Context, timeout time.Duration, stdin []byte, args ...string) (string, string, error) {
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(cctx, d.dbBinary(), args...)
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var out, errb bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errb
	err := cmd.Run()
	return out.String(), errb.String(), err
}

func (d *dockerDBDriver) waitReady(ctx context.Context, c *Database, password string) error {
	deadline := time.Now().Add(40 * time.Second)
	for time.Now().Before(deadline) {
		if c.Engine == "postgres" {
			if _, _, err := d.run(ctx, 5*time.Second, nil, "exec", c.Container, "pg_isready", "-U", c.Username, "-d", c.DBName); err == nil {
				return nil
			}
		} else {
			// Probe as the application user with a real query: during the MySQL
			// entrypoint's temporary server phase the app user/grants do not exist yet.
			if _, _, err := d.run(ctx, 5*time.Second, nil, "exec", "-e", "MYSQL_PWD="+password, c.Container, "mysql", "-u", c.Username, "-D", c.DBName, "-N", "-e", "SELECT 1"); err == nil {
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(400 * time.Millisecond):
		}
	}
	return errors.New("数据库容器未在 40 秒内就绪")
}

func (d *dockerDBDriver) Ensure(ctx context.Context, c *Database, password string) error {
	if d.dbBinary() == "" {
		return errors.New("未检测到 Docker/Podman")
	}
	img := "postgres:16"
	ver := "16"
	if c.Engine == "mysql" {
		img = "mysql:8"
		ver = "8"
	}
	if v := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_DB_IMAGE_" + strings.ToUpper(c.Engine))); v != "" {
		img = v
	}
	dataDir := d.app.dbDataDir(c)
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return err
	}
	// Remove stale container with same name.
	_, _, _ = d.run(ctx, 15*time.Second, nil, "rm", "-f", c.Container)
	uid := os.Getuid()
	gid := os.Getgid()
	_ = os.Chown(dataDir, uid, gid)
	port := c.Port
	if port <= 0 {
		var err error
		port, err = d.app.allocPort(ctx, c.ID, "db")
		if err != nil {
			return err
		}
		c.Port = port
	}
	containerData := "/var/lib/postgresql/data"
	args := []string{
		"run", "-d", "--name", c.Container,
		"--label", "nebula.deploy.db=1", "--label", "nebula.db=" + c.ID,
		"--restart", "unless-stopped",
		"--memory", fmt.Sprintf("%dm", c.QuotaMb),
		"--cpus", "1.0",
		"--security-opt", "no-new-privileges",
		"--user", fmt.Sprintf("%d:%d", uid, gid),
		"-v", dataDir + ":" + containerData,
		"-p", fmt.Sprintf("127.0.0.1:%d:%d", port, map[bool]int{true: 5432, false: 3306}[c.Engine == "postgres"]),
	}
	if c.Engine == "postgres" {
		args = append(args, "-e", "POSTGRES_PASSWORD="+password, "-e", "POSTGRES_USER="+c.Username, "-e", "POSTGRES_DB="+c.DBName, "-e", "PGDATA="+containerData, img)
	} else {
		containerData = "/var/lib/mysql"
		// Fix volume path arg (already appended above): rebuild for mysql
		args = args[:0]
		args = append(args,
			"run", "-d", "--name", c.Container,
			"--label", "nebula.deploy.db=1", "--label", "nebula.db="+c.ID,
			"--restart", "unless-stopped",
			"--memory", fmt.Sprintf("%dm", c.QuotaMb),
			"--cpus", "1.0",
			"--security-opt", "no-new-privileges",
			"--user", fmt.Sprintf("%d:%d", uid, gid),
			"--tmpfs", fmt.Sprintf("/run/mysqld:rw,uid=%d,gid=%d", uid, gid),
			"-v", dataDir+":"+containerData,
			"-p", fmt.Sprintf("127.0.0.1:%d:3306", port),
			"-e", "MYSQL_ROOT_PASSWORD="+password, "-e", "MYSQL_DATABASE="+c.DBName, "-e", "MYSQL_USER="+c.Username, "-e", "MYSQL_PASSWORD="+password,
			img,
		)
	}
	_, stderr, err := d.run(ctx, 60*time.Second, nil, args...)
	if err != nil {
		msg := strings.TrimSpace(stderr)
		if len(msg) > 400 {
			msg = msg[len(msg)-400:]
		}
		return fmt.Errorf("启动数据库容器失败：%s", msg)
	}
	if err := d.waitReady(ctx, c, password); err != nil {
		_, _, _ = d.run(ctx, 15*time.Second, nil, "rm", "-f", c.Container)
		return err
	}
	c.Version = ver
	c.UpdatedAt = nowISO()
	return d.app.updateDatabase(ctx, c)
}

func (d *dockerDBDriver) execSQL(ctx context.Context, c *Database, password, sqlText string, stdin bool) (string, string, error) {
	var args []string
	var input []byte
	if c.Engine == "postgres" {
		args = []string{"exec", "-i", c.Container, "psql", "-U", c.Username, "-d", c.DBName, "-X", "-q", "-v", "ON_ERROR_STOP=1"}
		if stdin {
			args = append(args, "-f", "-")
		} else {
			args = append(args, "-c", sqlText)
		}
		input = []byte(sqlText)
	} else {
		args = []string{"exec", "-i", "-e", "MYSQL_PWD=" + password, c.Container, "mysql", "-u", c.Username, c.DBName}
		input = []byte(sqlText)
	}
	return d.run(ctx, 120*time.Second, input, args...)
}

func (d *dockerDBDriver) Exec(ctx context.Context, c *Database, password, sqlText string) error {
	out, errb, err := d.execSQL(ctx, c, password, sqlText, true)
	if err != nil {
		msg := strings.TrimSpace(errb)
		if msg == "" {
			msg = strings.TrimSpace(out)
		}
		return errors.New(RedactString(msg))
	}
	return nil
}

func (d *dockerDBDriver) Dump(ctx context.Context, c *Database, password, outPath string) error {
	var args []string
	if c.Engine == "postgres" {
		args = []string{"exec", c.Container, "pg_dump", "-U", c.Username, "-d", c.DBName, "--no-owner"}
	} else {
		args = []string{"exec", "-e", "MYSQL_PWD=" + password, c.Container, "mysqldump", "-u", c.Username, "--single-transaction", c.DBName}
	}
	cctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(cctx, d.dbBinary(), args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("数据库备份失败：%s", RedactString(strings.TrimSpace(stderr.String())))
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0o700); err != nil {
		return err
	}
	return writeGzip(outPath, stdout.Bytes())
}

func (d *dockerDBDriver) ResetForRestore(ctx context.Context, c *Database, password string) error {
	if c.Engine == "postgres" {
		_, errb, err := d.run(ctx, 60*time.Second, nil, "exec", c.Container, "psql", "-U", c.Username, "-d", c.DBName, "-X", "-q", "-c", "DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;")
		if err != nil {
			return fmt.Errorf("重置数据库结构失败：%s", RedactString(strings.TrimSpace(errb)))
		}
		return nil
	}
	// MySQL: drop all base tables in the database (keeps database/grants intact).
	tablesArgs := []string{"exec", "-e", "MYSQL_PWD=" + password, c.Container, "mysql", "-u", c.Username, "-N", "-B", c.DBName, "-e", "SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE() AND table_type='BASE TABLE'"}
	out, errb, err := d.run(ctx, 60*time.Second, nil, tablesArgs...)
	if err != nil {
		return fmt.Errorf("查询数据库表失败：%s", RedactString(strings.TrimSpace(errb)))
	}
	var sb strings.Builder
	sb.WriteString("SET FOREIGN_KEY_CHECKS=0;\n")
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		name := strings.TrimSpace(line)
		if name == "" {
			continue
		}
		name = strings.ReplaceAll(name, "`", "``")
		sb.WriteString("DROP TABLE IF EXISTS `" + name + "`;\n")
	}
	sb.WriteString("SET FOREIGN_KEY_CHECKS=1;\n")
	args := []string{"exec", "-i", "-e", "MYSQL_PWD=" + password, c.Container, "mysql", "-u", c.Username, c.DBName}
	if _, errb2, err2 := d.run(ctx, 120*time.Second, []byte(sb.String()), args...); err2 != nil {
		return fmt.Errorf("重置数据库表失败：%s", RedactString(strings.TrimSpace(errb2)))
	}
	return nil
}

func (d *dockerDBDriver) Restore(ctx context.Context, c *Database, password, dumpPath string) error {
	raw, err := readGzip(dumpPath)
	if err != nil {
		return err
	}
	// The restore overwrites the database, so drop existing tables/schema first;
	// otherwise a pg_dump with CREATE TABLE fails on an already-populated DB.
	_ = d.ResetForRestore(ctx, c, password)
	var args []string
	if c.Engine == "postgres" {
		// Drop & recreate the database schema content via psql (dump has --no-owner).
		args = []string{"exec", "-i", c.Container, "psql", "-U", c.Username, "-d", c.DBName, "-X", "-q", "-v", "ON_ERROR_STOP=1"}
	} else {
		args = []string{"exec", "-i", "-e", "MYSQL_PWD=" + password, c.Container, "mysql", "-u", c.Username, "--default-character-set=utf8mb4", c.DBName}
	}
	cctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(cctx, d.dbBinary(), args...)
	cmd.Stdin = bytes.NewReader(raw)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("数据库恢复失败：%s", RedactString(strings.TrimSpace(stderr.String())))
	}
	return nil
}

func (d *dockerDBDriver) Query(ctx context.Context, c *Database, password, sqlText string, limit int, timeout time.Duration) (*QueryResult, error) {
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	cctx, cancel := context.WithTimeout(ctx, timeout+2*time.Second)
	defer cancel()
	ms := timeout.Milliseconds()
	if c.Engine == "postgres" {
		wrapped := fmt.Sprintf("SET statement_timeout = '%dms';\nSET default_transaction_read_only = on;\nSELECT * FROM (\n%s\n) AS nd_sub LIMIT %d;\n", ms, sqlText, limit)
		args := []string{"exec", "-i", c.Container, "psql", "-U", c.Username, "-d", c.DBName, "-X", "-q", "-A", "--csv", "-v", "ON_ERROR_STOP=1", "-f", "-"}
		out, errb, err := d.run(cctx, timeout+2*time.Second, []byte(wrapped), args...)
		if err != nil {
			return nil, errors.New(RedactString(friendlyDBError(errb, out)))
		}
		return parseCSVResult(out, limit)
	}
	// MySQL: read-only transaction + max_execution_time
	wrapped := fmt.Sprintf("SET SESSION max_execution_time=%d;\nSTART TRANSACTION READ ONLY;\nSELECT * FROM (\n%s\n) AS nd_sub LIMIT %d;\nROLLBACK;\n", ms, sqlText, limit)
	args := []string{"exec", "-i", "-e", "MYSQL_PWD=" + password, c.Container, "mysql", "-u", c.Username, "-B", c.DBName}
	out, errb, err := d.run(cctx, timeout+2*time.Second, []byte(wrapped), args...)
	if err != nil {
		return nil, errors.New(RedactString(friendlyDBError(errb, out)))
	}
	return parseTSVResult(out, limit)
}

func (d *dockerDBDriver) Remove(ctx context.Context, c *Database, purge bool) error {
	if c.Container != "" {
		_, _, _ = d.run(ctx, 20*time.Second, nil, "rm", "-f", c.Container)
	}
	if purge {
		_ = os.RemoveAll(d.app.dbDir(c.User, c.Name))
	}
	return nil
}

func (d *dockerDBDriver) Stop(ctx context.Context, c *Database) error {
	if c.Container != "" {
		_, _, _ = d.run(ctx, 20*time.Second, nil, "stop", "-t", "5", c.Container)
	}
	return nil
}

func friendlyDBError(stderr, stdout string) string {
	msg := strings.TrimSpace(stderr)
	if msg == "" {
		msg = strings.TrimSpace(stdout)
	}
	if len(msg) > 800 {
		msg = msg[len(msg)-800:]
	}
	low := strings.ToLower(msg)
	switch {
	case strings.Contains(low, "statement timeout") || strings.Contains(low, "max_execution_time exceeded") || strings.Contains(low, "context deadline exceeded"):
		return "查询超时：超过执行时间上限（已中止）"
	case strings.Contains(low, "read-only transaction") || strings.Contains(low, "read only"):
		return "只读模式仅允许查询语句"
	}
	return msg
}

/* ---------------- fake DB driver (sqlite-backed) ---------------- */

type fakeDBDriver struct {
	app *App
}

func (f *fakeDBDriver) Name() string { return "fake" }

func (f *fakeDBDriver) dbFile(c *Database) string {
	return filepath.Join(f.app.dbDataDir(c), "store.sqlite")
}

func (f *fakeDBDriver) open(c *Database) (*sql.DB, error) {
	if err := os.MkdirAll(f.app.dbDataDir(c), 0o700); err != nil {
		return nil, err
	}
	return sql.Open("sqlite", f.dbFile(c))
}

func (f *fakeDBDriver) Ensure(ctx context.Context, c *Database, password string) error {
	hd, err := f.open(c)
	if err != nil {
		return err
	}
	defer hd.Close()
	if _, err := hd.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS nd_fake_meta(k TEXT PRIMARY KEY, v TEXT NOT NULL)`); err != nil {
		return err
	}
	_, _ = hd.ExecContext(ctx, `INSERT OR REPLACE INTO nd_fake_meta(k,v) VALUES('engine',?)`, c.Engine)
	if c.Port <= 0 {
		port, err := f.app.allocPort(ctx, c.ID, "db")
		if err != nil {
			return err
		}
		c.Port = port
	}
	if c.Version == "" {
		c.Version = "fake-sqlite"
	}
	c.Status = "running"
	c.UpdatedAt = nowISO()
	return f.app.updateDatabase(ctx, c)
}

func (f *fakeDBDriver) Exec(ctx context.Context, c *Database, password, sqlText string) error {
	hd, err := f.open(c)
	if err != nil {
		return err
	}
	defer hd.Close()
	_, err = hd.ExecContext(ctx, sqlText)
	return err
}

func (f *fakeDBDriver) Dump(ctx context.Context, c *Database, password, outPath string) error {
	hd, err := f.open(c)
	if err != nil {
		return err
	}
	defer hd.Close()
	rows, err := hd.QueryContext(ctx, `SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
	if err != nil {
		return err
	}
	type tbl struct{ name, ddl string }
	var tables []tbl
	for rows.Next() {
		var t tbl
		if err := rows.Scan(&t.name, &t.ddl); err != nil {
			continue
		}
		tables = append(tables, t)
	}
	rows.Close()
	var buf bytes.Buffer
	buf.WriteString("-- nebula-deploy fake dump\nBEGIN TRANSACTION;\n")
	for _, t := range tables {
		if t.ddl == "" {
			continue
		}
		buf.WriteString(t.ddl + ";\n")
		qrows, err := hd.QueryContext(ctx, `SELECT * FROM "`+strings.ReplaceAll(t.name, `"`, `""`)+`"`)
		if err != nil {
			continue
		}
		cols, _ := qrows.Columns()
		for qrows.Next() {
			vals := make([]any, len(cols))
			ptrs := make([]any, len(cols))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			if err := qrows.Scan(ptrs...); err != nil {
				continue
			}
			parts := make([]string, len(vals))
			for i, v := range vals {
				switch x := v.(type) {
				case nil:
					parts[i] = "NULL"
				case []byte:
					parts[i] = quoteSQLString(string(x))
				case string:
					parts[i] = quoteSQLString(x)
				case int64:
					parts[i] = strconv.FormatInt(x, 10)
				case float64:
					parts[i] = strconv.FormatFloat(x, 'g', -1, 64)
				default:
					parts[i] = quoteSQLString(fmt.Sprint(x))
				}
			}
			buf.WriteString(`INSERT INTO "` + strings.ReplaceAll(t.name, `"`, `""`) + `" VALUES(` + strings.Join(parts, ",") + ");\n")
		}
		qrows.Close()
	}
	buf.WriteString("COMMIT;\n")
	if err := os.MkdirAll(filepath.Dir(outPath), 0o700); err != nil {
		return err
	}
	return writeGzip(outPath, buf.Bytes())
}

func quoteSQLString(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

func (f *fakeDBDriver) Restore(ctx context.Context, c *Database, password, dumpPath string) error {
	raw, err := readGzip(dumpPath)
	if err != nil {
		return err
	}
	// Recreate the database from scratch to faithfully restore.
	_ = os.Remove(f.dbFile(c))
	hd, err := f.open(c)
	if err != nil {
		return err
	}
	defer hd.Close()
	if _, err := hd.ExecContext(ctx, string(raw)); err != nil {
		// Retry statement by statement (CREATE TABLE without DROP may conflict partially).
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
	_, _ = hd.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS nd_fake_meta(k TEXT PRIMARY KEY, v TEXT NOT NULL)`)
	_, _ = hd.ExecContext(ctx, `INSERT OR REPLACE INTO nd_fake_meta(k,v) VALUES('engine',?)`, c.Engine)
	return nil
}

func (f *fakeDBDriver) Query(ctx context.Context, c *Database, password, sqlText string, limit int, timeout time.Duration) (*QueryResult, error) {
	hd, err := f.open(c)
	if err != nil {
		return nil, err
	}
	defer hd.Close()
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	qctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	_, _ = hd.ExecContext(qctx, `PRAGMA query_only=ON`)
	wrapped := fmt.Sprintf("SELECT * FROM (\n%s\n) AS nd_sub LIMIT %d", sqlText, limit+1)
	rows, err := hd.QueryContext(qctx, wrapped)
	if err != nil {
		if qctx.Err() == context.DeadlineExceeded {
			return nil, errors.New("查询超时：超过执行时间上限（已中止）")
		}
		return nil, errors.New(RedactString(err.Error()))
	}
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	res := &QueryResult{Engine: c.Engine, Columns: cols, Rows: [][]any{}}
	for rows.Next() {
		vals := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		row := make([]any, len(vals))
		for i, v := range vals {
			if b, ok := v.([]byte); ok {
				row[i] = string(b)
			} else {
				row[i] = v
			}
		}
		res.Rows = append(res.Rows, row)
	}
	if len(res.Rows) > limit {
		res.Rows = res.Rows[:limit]
		res.Truncated = true
	}
	res.RowCount = len(res.Rows)
	return res, nil
}

func (f *fakeDBDriver) Remove(ctx context.Context, c *Database, purge bool) error {
	if purge {
		_ = os.RemoveAll(f.app.dbDir(c.User, c.Name))
	}
	return nil
}

func (f *fakeDBDriver) Stop(ctx context.Context, c *Database) error { return nil }

/* ---------------- gzip helpers ---------------- */

func writeGzip(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	gz := gzip.NewWriter(f)
	if _, err := gz.Write(data); err != nil {
		_ = gz.Close()
		_ = f.Close()
		return err
	}
	if err := gz.Close(); err != nil {
		_ = f.Close()
		return err
	}
	return f.Close()
}

func readGzip(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return nil, err
	}
	defer gz.Close()
	return io.ReadAll(io.LimitReader(gz, 256<<20))
}

/* ---------------- database high-level operations ---------------- */

// dbSecret returns the decrypted password or external URL for a database.
func (a *App) dbSecret(d *Database) (password, externalURL string, err error) {
	if d.Mode == "external" {
		u, err := decryptSecret(d.ExternalURLEnc)
		return "", u, err
	}
	pw, err := decryptSecret(d.PasswordEnc)
	return pw, "", err
}

func (a *App) createManagedDatabase(ctx context.Context, user, name, engine, appID string) (*Database, *apiError) {
	if !reAppName.MatchString(name) {
		return nil, newAPIError(400, "ND_E_VALIDATION", "数据库名称只能包含小写字母、数字和连字符（2–31 位）", map[string]any{"field": "name"})
	}
	if engine != "postgres" && engine != "mysql" {
		return nil, newAPIError(400, "ND_E_VALIDATION", "数据库引擎只能是 postgres 或 mysql", map[string]any{"field": "engine"})
	}
	if existing, _ := a.getDatabaseByName(ctx, user, name); existing != nil {
		return existing, nil
	}
	pw := randomSecret(24)
	enc, err := encryptSecret(pw)
	if err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "加密数据库凭据失败", nil)
	}
	d := &Database{
		ID: newID("db"), User: user, Name: name, Engine: engine, Mode: "managed", AppID: appID,
		Container:   "nebula-db-" + sanitizeSegment(user) + "-" + sanitizeSegment(name),
		DBName:      "nd_" + strings.ReplaceAll(sanitizeSegment(name), "-", "_"),
		Username:    "nd_" + strings.ReplaceAll(sanitizeSegment(name), "-", "_"),
		PasswordEnc: enc, Status: "creating", QuotaMb: 1024, CreatedAt: nowISO(), UpdatedAt: nowISO(),
	}
	if len(d.Username) > 32 {
		d.Username = d.Username[:32]
	}
	if err := a.insertDatabase(ctx, d); err != nil {
		if isUniqueErr(err) {
			if ex, _ := a.getDatabaseByName(ctx, user, name); ex != nil {
				return ex, nil
			}
			return nil, newAPIError(409, "ND_E_DB_NAME_TAKEN", "数据库名称已存在", nil)
		}
		return nil, newAPIError(500, "ND_E_INTERNAL", "保存数据库记录失败", nil)
	}
	if err := a.dbdrv.Ensure(ctx, d, pw); err != nil {
		d.Status = "error"
		_ = a.updateDatabase(ctx, d)
		return nil, newAPIError(503, "ND_E_DB_UNAVAILABLE", "创建托管数据库失败："+RedactString(err.Error()), map[string]any{"dbId": d.ID})
	}
	d.Status = "running"
	_ = a.updateDatabase(ctx, d)
	return d, nil
}

// ensureAppDatabases provisions/binds the databases declared in a bundle and
// returns the env map to inject (secret values never leave the server).
func (a *App) ensureAppDatabases(ctx context.Context, app *AppModel, bundle *bundlefmt.Bundle) (map[string]string, *apiError) {
	env := map[string]string{}
	for _, spec := range bundle.Databases {
		dbKey := sanitizeSegment(spec.Key)
		var d *Database
		if spec.Mode == "external" {
			ref := spec.ExternalRef
			if ref == "" {
				ref = spec.Key
			}
			ext, err := a.getDatabaseByName(ctx, app.User, ref)
			if err != nil || ext == nil || ext.Mode != "external" {
				return nil, newAPIError(422, "ND_E_DB_NOT_FOUND", "找不到外部数据库引用："+ref, map[string]any{"dbKey": spec.Key})
			}
			d = ext
		} else {
			name := app.Slug + "-" + dbKey
			// Reuse existing binding if present
			bindings, _ := a.listAppDatabases(ctx, app.ID)
			for _, b := range bindings {
				if b.DBKey == spec.Key {
					if ex, _ := a.getDatabase(ctx, b.DBID); ex != nil {
						d = ex
					}
				}
			}
			if d == nil {
				var apiErr *apiError
				d, apiErr = a.createManagedDatabase(ctx, app.User, name, spec.Engine, app.ID)
				if apiErr != nil {
					return nil, apiErr
				}
			}
		}
		pw, extURL, err := a.dbSecret(d)
		if err != nil {
			return nil, newAPIError(500, "ND_E_INTERNAL", "解密数据库凭据失败", nil)
		}
		if spec.Mode == "external" {
			injectDatabaseEnv(env, spec.Env, "", 0, "", "", "", extURL, d.Engine)
		} else {
			host := "127.0.0.1"
			if a.fake || a.runtimeMode == "fake" {
				host = "127.0.0.1" // fake driver ignores network; keep standard URL
			}
			injectDatabaseEnv(env, spec.Env, host, d.Port, d.DBName, d.Username, pw, "", d.Engine)
		}
		if err := a.bindAppDatabase(ctx, &AppDatabase{AppID: app.ID, DBKey: spec.Key, DBID: d.ID, Env: spec.Env, CreatedAt: nowISO()}); err != nil {
			return nil, newAPIError(500, "ND_E_INTERNAL", "保存数据库绑定失败", nil)
		}
	}
	return env, nil
}

// injectDatabaseEnv maps injected values onto exactly the env variable names
// declared in the bundle (URL form or parts form).
func injectDatabaseEnv(env map[string]string, names map[string]string, host string, port int, dbName, user, password, externalURL, engine string) {
	if names == nil {
		return
	}
	set := func(k, v string) {
		k = strings.TrimSpace(k)
		if k == "" {
			return
		}
		env[k] = v
	}
	if urlVar := names["url"]; urlVar != "" {
		if externalURL != "" {
			set(urlVar, externalURL)
		} else {
			scheme := "postgres"
			query := "?sslmode=disable"
			if engine == "mysql" {
				scheme = "mysql"
				query = "?charset=utf8mb4"
			}
			set(urlVar, fmt.Sprintf("%s://%s:%s@%s:%d/%s%s", scheme, urlEscape(user), urlEscape(password), host, port, dbName, query))
		}
		return
	}
	if k := names["host"]; k != "" {
		if externalURL != "" {
			set(k, externalURL)
		} else {
			set(k, host)
		}
	}
	if k := names["port"]; k != "" {
		set(k, strconv.Itoa(port))
	}
	if k := names["database"]; k != "" {
		set(k, dbName)
	}
	if k := names["username"]; k != "" {
		set(k, user)
	}
	if k := names["password"]; k != "" {
		set(k, password)
	}
}

func urlEscape(s string) string {
	var b strings.Builder
	for _, c := range []byte(s) {
		switch {
		case (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~':
			b.WriteByte(c)
		default:
			b.WriteString(fmt.Sprintf("%%%02X", c))
		}
	}
	return b.String()
}

// dbOverview returns secret-free database info for an app / all databases.
func (a *App) dbOverview(ctx context.Context, appID string) ([]map[string]any, error) {
	var dbs []Database
	if appID != "" {
		bindings, err := a.listAppDatabases(ctx, appID)
		if err != nil {
			return nil, err
		}
		for _, b := range bindings {
			if d, err := a.getDatabase(ctx, b.DBID); err == nil && d != nil {
				dbs = append(dbs, *d)
			}
		}
	} else {
		var err error
		dbs, err = a.listDatabases(ctx, "admin")
		if err != nil {
			return nil, err
		}
	}
	out := []map[string]any{}
	for _, d := range dbs {
		bindings, _ := a.listDBBindings(ctx, d.ID)
		boundApps := []string{}
		envNames := []string{}
		for _, b := range bindings {
			boundApps = append(boundApps, b.AppID)
			for _, v := range b.Env {
				if v != "" {
					envNames = append(envNames, v)
				}
			}
		}
		backups, _ := a.listBackups(ctx, d.ID)
		latest := ""
		if len(backups) > 0 {
			latest = backups[0].CreatedAt
		}
		host := "127.0.0.1"
		if d.Mode == "external" {
			host = "external"
		}
		row := map[string]any{
			"id": d.ID, "name": d.Name, "engine": d.Engine, "mode": d.Mode, "status": d.Status,
			"host": host, "port": d.Port, "database": d.DBName, "username": d.Username,
			"boundApps": boundApps, "envNames": envNames, "sizeBytes": d.SizeBytes,
			"engineVersion": d.Version, "quotaMb": d.QuotaMb,
			"dumps": map[string]any{"count": len(backups), "latestAt": latest},
		}
		out = append(out, row)
	}
	return out, nil
}

// backupDatabase dumps a database into the dumps dir and records nd_backups.
func (a *App) backupDatabase(ctx context.Context, d *Database, kind string) (*Backup, *apiError) {
	if d.Mode == "external" {
		return nil, newAPIError(400, "ND_E_VALIDATION", "外部数据库不支持自动备份，请在外部数据库自行管理", nil)
	}
	dumpDir := a.dbDumpsDir(d)
	if err := os.MkdirAll(dumpDir, 0o700); err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "创建备份目录失败", nil)
	}
	ts := time.Now().UTC().Format("20060102-150405")
	file := fmt.Sprintf("%s-%s.sql.gz", sanitizeSegment(d.Name), ts)
	full := filepath.Join(dumpDir, file)
	// avoid same-second collision
	if _, err := os.Stat(full); err == nil {
		file = fmt.Sprintf("%s-%s-%s.sql.gz", sanitizeSegment(d.Name), ts, randomHex(4))
		full = filepath.Join(dumpDir, file)
	}
	pw, _, err := a.dbSecret(d)
	if err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "解密数据库凭据失败", nil)
	}
	if kind == "" {
		kind = "manual"
	}
	if err := a.dbdrv.Dump(ctx, d, pw, full); err != nil {
		return nil, newAPIError(503, "ND_E_DB_UNAVAILABLE", RedactString(err.Error()), nil)
	}
	st, _ := os.Stat(full)
	sum, _ := fileSHA256(full)
	b := &Backup{ID: newID("bkp"), DBID: d.ID, File: file, SizeBytes: st.Size(), SHA256: sum, Kind: kind, Status: "done", CreatedAt: nowISO()}
	if err := a.insertBackup(ctx, b); err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "保存备份记录失败", nil)
	}
	return b, nil
}

// restoreDatabaseFromBackup restores a database by backup row ID.
func (a *App) restoreDatabaseFromBackup(ctx context.Context, d *Database, b *Backup) *apiError {
	if d.Mode == "external" {
		return newAPIError(400, "ND_E_VALIDATION", "外部数据库不支持自动恢复", nil)
	}
	path := filepath.Join(a.dbDumpsDir(d), filepath.Base(b.File))
	if _, err := os.Stat(path); err != nil {
		return newAPIError(404, "ND_E_BACKUP_NOT_FOUND", "备份文件不存在", map[string]any{"backupId": b.ID})
	}
	// Safety backup of current state first (best effort).
	_, _ = a.backupDatabase(ctx, d, "pre-restore")
	pw, _, err := a.dbSecret(d)
	if err != nil {
		return newAPIError(500, "ND_E_INTERNAL", "解密数据库凭据失败", nil)
	}
	if err := a.dbdrv.Restore(ctx, d, pw, path); err != nil {
		return newAPIError(503, "ND_E_DB_UNAVAILABLE", RedactString(err.Error()), nil)
	}
	return nil
}

// parseCSVResult parses psql --csv output (header row first).
func parseCSVResult(out string, limit int) (*QueryResult, error) {
	lines := strings.TrimSpace(out)
	res := &QueryResult{Columns: []string{}, Rows: [][]any{}}
	if lines == "" {
		return res, nil
	}
	records, err := parseDelimited(lines, ',')
	if err != nil || len(records) == 0 {
		return res, nil
	}
	res.Columns = records[0]
	for _, rec := range records[1:] {
		row := make([]any, len(res.Columns))
		for i := range res.Columns {
			if i < len(rec) {
				if rec[i] == "" {
					row[i] = nil
				} else {
					row[i] = rec[i]
				}
			}
		}
		res.Rows = append(res.Rows, row)
	}
	if len(res.Rows) > limit {
		res.Rows = res.Rows[:limit]
		res.Truncated = true
	}
	res.RowCount = len(res.Rows)
	return res, nil
}

// parseDelimited is a small RFC4180 CSV parser (no external dependency).
func parseDelimited(s string, sep rune) ([][]string, error) {
	var records [][]string
	var cur []string
	var field strings.Builder
	inQuotes := false
	fieldStarted := false
	for i := 0; i < len(s); i++ {
		c := rune(s[i])
		if inQuotes {
			if c == '"' {
				if i+1 < len(s) && rune(s[i+1]) == '"' {
					field.WriteRune('"')
					i++
				} else {
					inQuotes = false
				}
			} else {
				field.WriteRune(c)
			}
			continue
		}
		switch c {
		case '"':
			inQuotes = true
			fieldStarted = true
		case sep:
			cur = append(cur, field.String())
			field.Reset()
			fieldStarted = false
		case '\n':
			if fieldStarted || len(cur) > 0 || field.Len() > 0 {
				cur = append(cur, field.String())
				field.Reset()
				records = append(records, cur)
				cur = nil
				fieldStarted = false
			}
		case '\r':
			// skip
		default:
			field.WriteRune(c)
			fieldStarted = true
		}
	}
	if fieldStarted || len(cur) > 0 || field.Len() > 0 {
		cur = append(cur, field.String())
		records = append(records, cur)
	}
	return records, nil
}

// parseTSVResult parses mysql --batch output (header + rows, backslash escapes).
func parseTSVResult(out string, limit int) (*QueryResult, error) {
	res := &QueryResult{Columns: []string{}, Rows: [][]any{}}
	raw := strings.ReplaceAll(out, "\r\n", "\n")
	raw = strings.TrimRight(raw, "\n")
	if strings.TrimSpace(raw) == "" {
		return res, nil
	}
	lines := strings.Split(raw, "\n")
	if len(lines) == 0 {
		return res, nil
	}
	res.Columns = strings.Split(lines[0], "\t")
	unesc := func(v string) any {
		if v == "NULL" {
			return nil
		}
		v = strings.ReplaceAll(v, `\t`, "\t")
		v = strings.ReplaceAll(v, `\n`, "\n")
		v = strings.ReplaceAll(v, `\r`, "\r")
		v = strings.ReplaceAll(v, `\\`, `\`)
		return v
	}
	for _, line := range lines[1:] {
		parts := strings.Split(line, "\t")
		if len(parts) == 1 && parts[0] == "" {
			continue
		}
		row := make([]any, len(res.Columns))
		for i := range res.Columns {
			if i < len(parts) {
				row[i] = unesc(parts[i])
			}
		}
		res.Rows = append(res.Rows, row)
	}
	if len(res.Rows) > limit {
		res.Rows = res.Rows[:limit]
		res.Truncated = true
	}
	res.RowCount = len(res.Rows)
	return res, nil
}

var _ = json.Marshal
