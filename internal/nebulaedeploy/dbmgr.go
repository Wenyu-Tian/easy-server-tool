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

// dbDriverError is a structured failure from a DB driver so API handlers can
// return actionable error details (reason/image/hint/container log tail).
type dbDriverError struct {
	Reason  string
	Message string
	Details map[string]any
}

func (e *dbDriverError) Error() string { return e.Message }

// dbUnavailable maps a driver error to the contract error code
// ND_E_DB_UNAVAILABLE (503) while preserving structured details.
func dbUnavailable(prefix string, err error) *apiError {
	details := map[string]any{"reason": "unavailable"}
	msg := prefix + RedactString(err.Error())
	var de *dbDriverError
	if errors.As(err, &de) {
		msg = prefix + de.Message
		if de.Reason != "" {
			details["reason"] = de.Reason
		}
		for k, v := range de.Details {
			details[k] = redactValue(v)
		}
	}
	return newAPIError(503, "ND_E_DB_UNAVAILABLE", RedactString(msg), details)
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
	if os.Getenv("NEBULA_DEPLOY_DB_FAKE") == "1" {
		return &fakeDBDriver{app: a}
	}
	if os.Getenv("NEBULA_DEPLOY_DB_REAL") == "1" {
		return &dockerDBDriver{app: a}
	}
	if a.fake || a.runtimeMode == "fake" {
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

// retainDeletedDBDir moves a deleted database's data/dumps into a timestamped
// subfolder (databases/<db>/deleted-<ts>/) so data is preserved unless purged.
func (a *App) retainDeletedDBDir(d *Database) {
	dir := a.dbDir(d.User, d.Name)
	if _, err := os.Stat(dir); err != nil {
		return
	}
	ts := time.Now().UTC().Format("20060102-150405")
	dest := filepath.Join(dir, "deleted-"+ts)
	if err := os.MkdirAll(dest, 0o700); err != nil {
		return
	}
	moved := false
	for _, sub := range []string{"data", "dumps"} {
		src := filepath.Join(dir, sub)
		if _, err := os.Stat(src); err == nil {
			if err := os.Rename(src, filepath.Join(dest, sub)); err == nil {
				moved = true
			}
		}
	}
	if moved {
		_ = os.WriteFile(filepath.Join(dest, "deleted.json"), []byte(marshalJSON(map[string]any{
			"dbId": d.ID, "name": d.Name, "engine": d.Engine, "mode": d.Mode, "deletedAt": nowISO(),
		})), 0o600)
	}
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
	return d.runWithEnv(ctx, timeout, nil, stdin, args...)
}

func (d *dockerDBDriver) runWithEnv(ctx context.Context, timeout time.Duration, extraEnv []string, stdin []byte, args ...string) (string, string, error) {
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(cctx, d.dbBinary(), args...)
	if len(extraEnv) > 0 {
		cmd.Env = append(os.Environ(), extraEnv...)
	}
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var out, errb bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errb
	err := cmd.Run()
	return out.String(), errb.String(), err
}

// dbImageFor resolves the configured image name for a managed database engine.
func (a *App) dbImageFor(ctx context.Context, engine string) string {
	engine = strings.ToLower(strings.TrimSpace(engine))
	key := "NEBULA_DEPLOY_DB_IMAGE_" + strings.ToUpper(engine)
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	if s, err := a.loadSettings(ctx); err == nil && s != nil {
		if engine == "mysql" && strings.TrimSpace(s.MysqlImage) != "" {
			return strings.TrimSpace(s.MysqlImage)
		}
		if engine != "mysql" && strings.TrimSpace(s.PostgresImage) != "" {
			return strings.TrimSpace(s.PostgresImage)
		}
	}
	if engine == "mysql" {
		return "mysql:8"
	}
	return "postgres:16"
}

func versionFromDBImage(img, engine string) string {
	def := "16"
	if engine == "mysql" {
		def = "8"
	}
	base := img
	if i := strings.LastIndex(base, "/"); i >= 0 {
		base = base[i+1:]
	}
	if i := strings.LastIndex(base, ":"); i >= 0 {
		tag := strings.TrimSpace(base[i+1:])
		if tag != "" && tag != "latest" {
			return tag
		}
	}
	return def
}

// buildDBContainerArgs builds the fixed `docker run` argument template for a
// managed database container (non-root user, data volume, 127.0.0.1 port,
// memory/CPU/pids limits). Pure function for unit testing.
type dbContainerSpec struct {
	ID, Container    string
	Engine           string
	Image            string
	DataDir          string
	EnvFile          string
	Port             int
	QuotaMb          int
	CPU              float64
	UID, GID         int
	DBName, Username string
}

func buildDBContainerArgs(s dbContainerSpec) []string {
	mem := s.QuotaMb
	if mem < 256 {
		mem = 256
	}
	cpu := s.CPU
	if cpu <= 0 {
		cpu = 1.0
	}
	args := []string{
		"run", "-d", "--name", s.Container,
		"--label", "nebula.deploy.db=1", "--label", "nebula.db=" + s.ID, "--label", "nebula.deploy.managed=1",
		"--restart", "unless-stopped",
		"--memory", fmt.Sprintf("%dm", mem),
		"--cpus", fmt.Sprintf("%.2f", cpu),
		"--pids-limit", "512",
		"--security-opt", "no-new-privileges",
		"--log-driver", "json-file", "--log-opt", "max-size=10m", "--log-opt", "max-file=2",
		"--user", fmt.Sprintf("%d:%d", s.UID, s.GID),
	}
	if s.Engine == "postgres" {
		args = append(args,
			"-v", s.DataDir+":/var/lib/postgresql/data",
			"-p", fmt.Sprintf("127.0.0.1:%d:5432", s.Port),
			"--env-file", s.EnvFile,
			s.Image,
		)
	} else {
		args = append(args,
			"-v", s.DataDir+":/var/lib/mysql",
			"--tmpfs", fmt.Sprintf("/run/mysqld:rw,uid=%d,gid=%d", s.UID, s.GID),
			"-p", fmt.Sprintf("127.0.0.1:%d:3306", s.Port),
			"--env-file", s.EnvFile,
			s.Image,
		)
	}
	return args
}

func dbCPUForQuota(quotaMb int) float64 {
	switch {
	case quotaMb <= 1024:
		return 1.0
	case quotaMb <= 2048:
		return 2.0
	case quotaMb <= 4096:
		return 2.0
	default:
		return 4.0
	}
}

func writeDBEnvFile(engine, password, dbName, username string) (path string, cleanup func(), err error) {
	tmpDir := filepath.Join(os.TempDir(), "nebula-deploy-dbenv")
	if err := os.MkdirAll(tmpDir, 0o700); err != nil {
		return "", nil, err
	}
	f, err := os.CreateTemp(tmpDir, "env-*")
	if err != nil {
		return "", nil, err
	}
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		_ = os.Remove(f.Name())
		return "", nil, err
	}
	var content string
	if engine == "postgres" {
		content = "POSTGRES_PASSWORD=" + password + "\nPOSTGRES_USER=" + username + "\nPOSTGRES_DB=" + dbName + "\nPGDATA=/var/lib/postgresql/data\n"
	} else {
		content = "MYSQL_ROOT_PASSWORD=" + password + "\nMYSQL_DATABASE=" + dbName + "\nMYSQL_USER=" + username + "\nMYSQL_PASSWORD=" + password + "\n"
	}
	if _, err := f.WriteString(content); err != nil {
		_ = f.Close()
		_ = os.Remove(f.Name())
		return "", nil, err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(f.Name())
		return "", nil, err
	}
	return f.Name(), func() { _ = os.Remove(f.Name()) }, nil
}

func (d *dockerDBDriver) ensureImage(ctx context.Context, img, engine string) error {
	if img == "" {
		if engine == "mysql" {
			img = "mysql:8"
		} else {
			img = "postgres:16"
		}
	}
	if _, _, err := d.run(ctx, 15*time.Second, nil, "image", "inspect", img); err == nil {
		return nil
	}
	envKey := "NEBULA_DEPLOY_DB_IMAGE_" + strings.ToUpper(engine)
	baseDetails := func(reason string) map[string]any {
		return map[string]any{
			"engine": engine, "image": img, "reason": reason,
			"hint": "请预先执行 docker pull " + img + "，或通过环境变量 " + envKey + " / 设置 postgresImage|mysqlImage 指定本地可用镜像名",
		}
	}
	if strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_DB_NO_PULL")) == "1" {
		det := baseDetails("image_unavailable")
		det["pullSkipped"] = true
		return &dbDriverError{Reason: "image_unavailable", Message: fmt.Sprintf("数据库镜像 %s 不存在，且已禁用自动拉取", img), Details: det}
	}
	pullTimeout := time.Duration(envInt("NEBULA_DEPLOY_DB_PULL_TIMEOUT_SEC", 120)) * time.Second
	if pullTimeout < 5*time.Second {
		pullTimeout = 5 * time.Second
	}
	_, stderr, err := d.run(ctx, pullTimeout, nil, "pull", img)
	if err != nil {
		msg := strings.TrimSpace(stderr)
		if len(msg) > 300 {
			msg = msg[len(msg)-300:]
		}
		if msg == "" {
			msg = err.Error()
		}
		det := baseDetails("image_unavailable")
		det["pullError"] = RedactString(msg)
		return &dbDriverError{Reason: "image_unavailable", Message: fmt.Sprintf("数据库镜像 %s 不可用：拉取失败（%s）", img, RedactString(msg)), Details: det}
	}
	return nil
}

func (d *dockerDBDriver) containerLogTail(ctx context.Context, container string, n int) string {
	out, errb, err := d.run(ctx, 10*time.Second, nil, "logs", "--tail", strconv.Itoa(n), container)
	if err != nil && out == "" {
		out = errb
	}
	lines := strings.Split(strings.TrimRight(out, "\n"), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return RedactString(strings.Join(lines, "\n"))
}

func dirNonEmpty(p string) bool {
	ents, err := os.ReadDir(p)
	return err == nil && len(ents) > 0
}

func (d *dockerDBDriver) waitReady(ctx context.Context, c *Database, password string) error {
	waitSec := envInt("NEBULA_DEPLOY_DB_WAIT_SEC", 30)
	if waitSec < 5 {
		waitSec = 5
	}
	deadline := time.Now().Add(time.Duration(waitSec) * time.Second)
	for time.Now().Before(deadline) {
		if c.Engine == "postgres" {
			_, _, err := d.runWithEnv(ctx, 5*time.Second, []string{"PGPASSWORD=" + password}, nil,
				"exec", "-e", "PGPASSWORD", c.Container, "psql", "-h", "127.0.0.1", "-p", "5432",
				"-U", c.Username, "-d", c.DBName, "-X", "-q", "-t", "-A", "-c", "SELECT 1")
			if err == nil {
				return nil
			}
		} else {
			// Probe as the application user with a real query: during the MySQL
			// entrypoint's temporary server phase the app user/grants do not exist yet.
			_, _, err := d.runWithEnv(ctx, 5*time.Second, []string{"MYSQL_PWD=" + password}, nil,
				"exec", "-e", "MYSQL_PWD", c.Container, "mysql", "-h", "127.0.0.1", "-P", "3306",
				"-u", c.Username, "-N", "-B", "-e", "SELECT 1", c.DBName)
			if err == nil {
				return nil
			}
		}
		// Fail fast if the container has exited.
		if out, _, err := d.run(ctx, 5*time.Second, nil, "inspect", "-f", "{{.State.Running}}", c.Container); err == nil && strings.TrimSpace(out) == "false" {
			return errors.New("数据库容器已退出（启动失败）")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(500 * time.Millisecond):
		}
	}
	return fmt.Errorf("数据库容器未在 %d 秒内就绪", waitSec)
}

func (d *dockerDBDriver) Ensure(ctx context.Context, c *Database, password string) error {
	if d.dbBinary() == "" {
		return &dbDriverError{Reason: "docker_unavailable", Message: "未检测到 Docker/Podman", Details: map[string]any{"engine": c.Engine, "hint": "请安装 Docker 或启用 NBULA 的 fake 数据库驱动"}}
	}
	if _, stderr, err := d.run(ctx, 10*time.Second, nil, "info", "--format", "{{.ServerVersion}}"); err != nil {
		msg := strings.TrimSpace(stderr)
		if len(msg) > 200 {
			msg = msg[len(msg)-200:]
		}
		return &dbDriverError{Reason: "docker_unavailable", Message: "Docker 服务不可用：" + RedactString(msg), Details: map[string]any{"engine": c.Engine}}
	}
	img := d.app.dbImageFor(ctx, c.Engine)
	if err := d.ensureImage(ctx, img, c.Engine); err != nil {
		return err
	}
	dataDir := d.app.dbDataDir(c)
	hadData := dirNonEmpty(dataDir)
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return err
	}
	uid := os.Getuid()
	gid := os.Getgid()
	_ = os.Chown(dataDir, uid, gid)
	port := c.Port
	if port <= 0 {
		var err error
		port, err = d.app.allocPort(ctx, c.ID, "db")
		if err != nil {
			return &dbDriverError{Reason: "port_unavailable", Message: "分配数据库端口失败：" + err.Error()}
		}
		c.Port = port
	}
	// Remove stale container with the same name (fresh create).
	_, _, _ = d.run(ctx, 15*time.Second, nil, "rm", "-f", c.Container)
	envFile, cleanupEnv, err := writeDBEnvFile(c.Engine, password, c.DBName, c.Username)
	if err != nil {
		return &dbDriverError{Reason: "internal", Message: "写入数据库环境文件失败：" + err.Error()}
	}
	defer cleanupEnv()
	args := buildDBContainerArgs(dbContainerSpec{
		ID: c.ID, Container: c.Container, Engine: c.Engine, Image: img, DataDir: dataDir, EnvFile: envFile,
		Port: port, QuotaMb: c.QuotaMb, CPU: dbCPUForQuota(c.QuotaMb), UID: uid, GID: gid, DBName: c.DBName, Username: c.Username,
	})
	if _, stderr, err := d.run(ctx, 90*time.Second, nil, args...); err != nil {
		msg := strings.TrimSpace(stderr)
		if len(msg) > 400 {
			msg = msg[len(msg)-400:]
		}
		if !hadData {
			_ = os.RemoveAll(dataDir)
			_ = os.MkdirAll(dataDir, 0o700)
			_ = os.Chown(dataDir, uid, gid)
		}
		return &dbDriverError{
			Reason:  "start_failed",
			Message: fmt.Sprintf("启动数据库容器失败（镜像 %s）：%s", img, RedactString(msg)),
			Details: map[string]any{"engine": c.Engine, "image": img, "container": c.Container},
		}
	}
	if err := d.waitReady(ctx, c, password); err != nil {
		logTail := d.containerLogTail(ctx, c.Container, 30)
		_, _, _ = d.run(ctx, 20*time.Second, nil, "rm", "-f", c.Container)
		if !hadData {
			_ = os.RemoveAll(dataDir)
			_ = os.MkdirAll(dataDir, 0o700)
			_ = os.Chown(dataDir, uid, gid)
		}
		det := map[string]any{"engine": c.Engine, "image": img, "container": c.Container, "logTail": logTail}
		if strings.Contains(logTail, "数据库容器已退出") || strings.Contains(err.Error(), "已退出") {
			return &dbDriverError{Reason: "container_exited", Message: "数据库容器启动后退出（镜像 " + img + "）：" + RedactString(tailString(logTail, 200)), Details: det}
		}
		return &dbDriverError{Reason: "health_timeout", Message: "数据库容器健康检查失败：" + err.Error(), Details: det}
	}
	c.Version = versionFromDBImage(img, c.Engine)
	c.Status = "running"
	c.UpdatedAt = nowISO()
	return d.app.updateDatabase(ctx, c)
}

func (d *dockerDBDriver) execSQL(ctx context.Context, c *Database, password, sqlText string, stdin bool) (string, string, error) {
	var args []string
	var input []byte
	var env []string
	if c.Engine == "postgres" {
		args = []string{"exec", "-i", c.Container, "psql", "-U", c.Username, "-d", c.DBName, "-X", "-q", "-v", "ON_ERROR_STOP=1"}
		if stdin {
			args = append(args, "-f", "-")
		} else {
			args = append(args, "-c", sqlText)
		}
		input = []byte(sqlText)
	} else {
		env = []string{"MYSQL_PWD=" + password}
		args = []string{"exec", "-i", "-e", "MYSQL_PWD", c.Container, "mysql", "-u", c.Username, c.DBName}
		input = []byte(sqlText)
	}
	return d.runWithEnv(ctx, 120*time.Second, env, input, args...)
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
	var env []string
	if c.Engine == "postgres" {
		args = []string{"exec", c.Container, "pg_dump", "-U", c.Username, "-d", c.DBName, "--no-owner", "--no-privileges"}
	} else {
		env = []string{"MYSQL_PWD=" + password}
		args = []string{"exec", "-e", "MYSQL_PWD", c.Container, "mysqldump", "-u", c.Username, "--single-transaction", "--no-tablespaces", "--default-character-set=utf8mb4", c.DBName}
	}
	cctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(cctx, d.dbBinary(), args...)
	if len(env) > 0 {
		cmd.Env = append(os.Environ(), env...)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := RedactString(friendlyDBError(stderr.String(), stdout.String()))
		return &dbDriverError{Reason: "dump_failed", Message: "数据库备份失败：" + msg, Details: map[string]any{"engine": c.Engine}}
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
	cctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	var cmd *exec.Cmd
	var input []byte
	if c.Engine == "postgres" {
		// Overwrite semantics: recreate the public schema, then replay the dump.
		input = []byte("SET statement_timeout = 0;\nDROP SCHEMA IF EXISTS public CASCADE;\nCREATE SCHEMA public;\n" + string(raw) + "\n")
		cmd = exec.CommandContext(cctx, d.dbBinary(), "exec", "-i", c.Container, "psql", "-U", c.Username, "-d", c.DBName, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", "-")
	} else {
		input = []byte("SET FOREIGN_KEY_CHECKS=0;\n" + string(raw) + "\nSET FOREIGN_KEY_CHECKS=1;\n")
		cmd = exec.CommandContext(cctx, d.dbBinary(), "exec", "-i", "-e", "MYSQL_PWD", c.Container, "mysql", "-u", c.Username, "-B", c.DBName)
		cmd.Env = append(os.Environ(), "MYSQL_PWD="+password)
	}
	cmd.Stdin = bytes.NewReader(input)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := RedactString(friendlyDBError(stderr.String(), stdout.String()))
		return &dbDriverError{Reason: "restore_failed", Message: "数据库恢复失败：" + msg, Details: map[string]any{"engine": c.Engine}}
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
		wrapped := fmt.Sprintf("SET statement_timeout = '%dms';\nSET default_transaction_read_only = on;\nSELECT * FROM (\n%s\n) AS nd_sub LIMIT %d;\n", ms, sqlText, limit+1)
		args := []string{"exec", "-i", c.Container, "psql", "-U", c.Username, "-d", c.DBName, "-X", "-q", "-A", "--csv", "-v", "ON_ERROR_STOP=1", "-f", "-"}
		out, errb, err := d.run(cctx, timeout+2*time.Second, []byte(wrapped), args...)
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
	wrapped := fmt.Sprintf("SET SESSION max_execution_time=%d;\nSTART TRANSACTION READ ONLY;\nSELECT * FROM (\n%s\n) AS nd_sub LIMIT %d;\nROLLBACK;\n", ms, sqlText, limit+1)
	args := []string{"exec", "-i", "-e", "MYSQL_PWD", c.Container, "mysql", "-u", c.Username, "-B", c.DBName}
	out, errb, err := d.runWithEnv(cctx, timeout+2*time.Second, []string{"MYSQL_PWD=" + password}, []byte(wrapped), args...)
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

func (d *dockerDBDriver) Remove(ctx context.Context, c *Database, purge bool) error {
	if c.Container != "" {
		_, stderr, err := d.run(ctx, 30*time.Second, nil, "rm", "-f", c.Container)
		if err != nil {
			msg := strings.ToLower(stderr)
			if !strings.Contains(msg, "no such container") && !strings.Contains(msg, "not found") {
				return &dbDriverError{Reason: "remove_failed", Message: "移除数据库容器失败：" + RedactString(strings.TrimSpace(stderr)), Details: map[string]any{"container": c.Container}}
			}
		}
	}
	if purge {
		_ = os.RemoveAll(d.app.dbDir(c.User, c.Name))
	} else {
		d.app.retainDeletedDBDir(c)
	}
	return nil
}

func (d *dockerDBDriver) Stop(ctx context.Context, c *Database) error {
	if c.Container == "" {
		return nil
	}
	_, stderr, err := d.run(ctx, 30*time.Second, nil, "stop", "-t", "5", c.Container)
	if err != nil {
		msg := strings.ToLower(stderr)
		if strings.Contains(msg, "no such container") {
			return nil
		}
		return errors.New(RedactString(strings.TrimSpace(stderr)))
	}
	return nil
}

func (d *dockerDBDriver) Start(ctx context.Context, c *Database, password string) error {
	if c.Container == "" {
		return &dbDriverError{Reason: "not_created", Message: "数据库容器不存在，请重新创建数据库"}
	}
	if _, stderr, err := d.run(ctx, 30*time.Second, nil, "start", c.Container); err != nil {
		return &dbDriverError{Reason: "start_failed", Message: "启动数据库容器失败：" + RedactString(strings.TrimSpace(stderr)), Details: map[string]any{"container": c.Container, "engine": c.Engine}}
	}
	if err := d.waitReady(ctx, c, password); err != nil {
		det := map[string]any{"container": c.Container, "engine": c.Engine, "logTail": d.containerLogTail(ctx, c.Container, 30)}
		return &dbDriverError{Reason: "health_timeout", Message: "数据库容器启动后未就绪：" + err.Error(), Details: det}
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
	case strings.Contains(low, "statement timeout") || strings.Contains(low, "max_execution_time exceeded") ||
		strings.Contains(low, "maximum statement execution time exceeded") ||
		strings.Contains(low, "query execution was interrupted") ||
		strings.Contains(low, "context deadline exceeded") || strings.Contains(low, "命令执行超时"):
		return "查询超时：超过执行时间上限（已中止）"
	case strings.Contains(low, "read-only transaction") || strings.Contains(low, "read only"):
		return "只读模式仅允许查询语句"
	case strings.Contains(low, "server version mismatch"):
		return "客户端与数据库版本不匹配：" + msg
	case strings.Contains(low, "no such container") || strings.Contains(low, "is not running"):
		return "数据库容器未运行，请先启动数据库"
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
	hd, err := sql.Open("sqlite", f.dbFile(c))
	if err != nil {
		return nil, err
	}
	hd.SetMaxOpenConns(1)
	return hd, nil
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
	if c.Version == "" || c.Version == "16" || c.Version == "8" || (c.Version != "fake-sqlite" && !strings.HasPrefix(c.Version, "fake")) {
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
	if err := os.MkdirAll(filepath.Dir(outPath), 0o700); err != nil {
		return err
	}
	return sqliteDumpToFile(ctx, hd, outPath)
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
	return sqliteQuery(ctx, hd, c.Engine, sqlText, limit, timeout)
}

func (f *fakeDBDriver) Remove(ctx context.Context, c *Database, purge bool) error {
	if purge {
		_ = os.RemoveAll(f.app.dbDir(c.User, c.Name))
	} else {
		f.app.retainDeletedDBDir(c)
	}
	return nil
}

func (f *fakeDBDriver) Stop(ctx context.Context, c *Database) error { return nil }

func (f *fakeDBDriver) Start(ctx context.Context, c *Database, password string) error { return nil }

/* ---------------- gzip helpers ---------------- */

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

func (a *App) createManagedDatabase(ctx context.Context, user, name, engine, appID string, quotaMbIn ...int) (*Database, *apiError) {
	if !reAppName.MatchString(name) {
		return nil, newAPIError(400, "ND_E_VALIDATION", "数据库名称只能包含小写字母、数字和连字符（2–31 位）", map[string]any{"field": "name"})
	}
	engine = strings.ToLower(strings.TrimSpace(engine))
	if engine != "postgres" && engine != "mysql" {
		return nil, newAPIError(400, "ND_E_VALIDATION", "数据库引擎只能是 postgres 或 mysql", map[string]any{"field": "engine"})
	}
	if existing, _ := a.getDatabaseByName(ctx, user, name); existing != nil {
		return existing, nil
	}
	quota := 1024
	if len(quotaMbIn) > 0 && quotaMbIn[0] > 0 {
		quota = quotaMbIn[0]
		if quota < 256 || quota > 16384 {
			return nil, newAPIError(400, "ND_E_VALIDATION", "数据库配额需在 256–16384 MB 之间", map[string]any{"field": "quotaMb"})
		}
	}
	pw := randomSecret(24)
	enc, err := encryptSecret(pw)
	if err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "加密数据库凭据失败", nil)
	}
	seg := strings.ReplaceAll(sanitizeSegment(name), "-", "_")
	username := "nd_" + seg
	if len(username) > 32 {
		username = username[:32]
	}
	dbName := "nd_" + seg
	if len(dbName) > 63 {
		dbName = dbName[:63]
	}
	d := &Database{
		ID: newID("db"), User: user, Name: name, Engine: engine, Mode: "managed", AppID: appID,
		Container:   "nebula-db-" + sanitizeSegment(user) + "-" + sanitizeSegment(name),
		DBName:      dbName,
		Username:    username,
		PasswordEnc: enc, Status: "creating", QuotaMb: quota, CreatedAt: nowISO(), UpdatedAt: nowISO(),
	}
	if engine == "mysql" {
		d.Version = "8"
	} else {
		d.Version = "16"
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
		apiErr := dbUnavailable("创建托管数据库失败：", err)
		if apiErr.Details == nil {
			apiErr.Details = map[string]any{}
		}
		apiErr.Details["dbId"] = d.ID
		apiErr.Details["engine"] = engine
		return nil, apiErr
	}
	d.Status = "running"
	_ = a.updateDatabase(ctx, d)
	a.event("deploy.db.created", map[string]any{"dbId": d.ID, "name": d.Name, "engine": d.Engine, "mode": d.Mode})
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
				return nil, newAPIError(422, "ND_E_DB_NOT_FOUND", "找不到外部数据库引用："+ref+"（请先在 Console 中保存外部数据库连接）", map[string]any{"dbKey": spec.Key, "externalRef": ref})
			}
			d = ext
		} else {
			name := app.Slug + "-" + dbKey
			// Reuse existing binding if present
			bindings, _ := a.listAppDatabases(ctx, app.ID)
			for _, b := range bindings {
				if b.DBKey == spec.Key {
					if ex, _ := a.getDatabase(ctx, b.DBID); ex != nil && ex.Mode != "external" {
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
	if externalURL != "" {
		cn, err := parseExternalURL(engine, externalURL)
		if err == nil {
			if urlVar := names["url"]; urlVar != "" {
				set(urlVar, externalURL)
				return
			}
			if k := names["host"]; k != "" {
				set(k, cn.Host)
			}
			if k := names["port"]; k != "" {
				set(k, strconv.Itoa(cn.Port))
			}
			if k := names["database"]; k != "" {
				set(k, cn.Database)
			}
			if k := names["username"]; k != "" {
				set(k, cn.User)
			}
			if k := names["password"]; k != "" {
				set(k, cn.Password)
			}
			return
		}
		// Fallback: inject the raw connection string into url/host names.
		if urlVar := names["url"]; urlVar != "" {
			set(urlVar, externalURL)
		}
		if k := names["host"]; k != "" {
			set(k, externalURL)
		}
		return
	}
	if urlVar := names["url"]; urlVar != "" {
		scheme := "postgres"
		query := "?sslmode=disable"
		if engine == "mysql" {
			scheme = "mysql"
			query = "?charset=utf8mb4"
		}
		set(urlVar, fmt.Sprintf("%s://%s:%s@%s:%d/%s%s", scheme, urlEscape(user), urlEscape(password), host, port, dbName, query))
		return
	}
	if k := names["host"]; k != "" {
		set(k, host)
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
	settings, _ := a.loadSettings(ctx)
	out := []map[string]any{}
	for i := range dbs {
		d := dbs[i]
		bindings, _ := a.listDBBindings(ctx, d.ID)
		boundApps := []string{}
		envNames := []string{}
		seenEnv := map[string]bool{}
		for _, b := range bindings {
			boundApps = append(boundApps, b.AppID)
			for _, v := range b.Env {
				if v != "" && !seenEnv[v] {
					seenEnv[v] = true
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
		port := d.Port
		dbName := d.DBName
		username := d.Username
		if d.Mode == "external" {
			host = "external"
			_, extURL := decryptSecretSafe(d.ExternalURLEnc)
			if cn, err := parseExternalURL(d.Engine, extURL); err == nil {
				host = cn.Host
				port = cn.Port
				dbName = cn.Database
				username = cn.User
			}
		}
		row := map[string]any{
			"id": d.ID, "name": d.Name, "engine": d.Engine, "mode": d.Mode, "status": d.Status,
			"host": host, "port": port, "database": dbName, "username": username,
			"boundApps": boundApps, "envNames": envNames, "sizeBytes": d.SizeBytes,
			"engineVersion": d.Version, "quotaMb": d.QuotaMb,
			"dumps": map[string]any{"count": len(backups), "latestAt": latest},
		}
		if d.Mode == "managed" {
			row["container"] = d.Container
		}
		if pol := a.dbPolicyFor(ctx, &d, settings); pol != nil {
			row["backupPolicy"] = pol
		}
		// Best-effort table/row/size stats (also covers external overview).
		if stats, serr := a.collectDBStatsWithTimeout(ctx, &d, 4*time.Second); serr == nil && stats != nil {
			row["stats"] = stats
			row["tables"] = stats.TableCount
			row["rows"] = stats.RowCount
			if d.SizeBytes == 0 && stats.DatabaseSizeBytes > 0 {
				row["sizeBytes"] = stats.DatabaseSizeBytes
			}
		} else if serr != nil {
			row["statsError"] = tailString(RedactString(serr.Error()), 160)
		}
		out = append(out, row)
	}
	return out, nil
}

func decryptSecretSafe(enc string) (string, string) {
	if strings.TrimSpace(enc) == "" {
		return "", ""
	}
	v, err := decryptSecret(enc)
	if err != nil {
		return "", ""
	}
	return "", v
}

// backupDatabase dumps a database into the dumps dir and records nd_backups.
// External databases support manual backups (and daily only when explicitly
// enabled by policy); their dumps live under databases/<db>/dumps without any
// data volume.
func (a *App) backupDatabase(ctx context.Context, d *Database, kind string, labelIn ...string) (*Backup, *apiError) {
	label := ""
	if len(labelIn) > 0 {
		label = strings.TrimSpace(labelIn[0])
		if len(label) > 120 {
			label = label[:120]
		}
	}
	if kind == "" {
		kind = "manual"
	}
	dumpDir := a.dbDumpsDir(d)
	if err := os.MkdirAll(dumpDir, 0o700); err != nil {
		msg := "创建备份目录失败：" + RedactString(err.Error())
		fail := &Backup{ID: newID("bkp"), DBID: d.ID, File: "", Kind: kind, Status: "failed", Label: label, CreatedAt: nowISO()}
		_ = a.insertBackup(ctx, fail)
		a.recordDBAlert(ctx, "db.backup.failed", "error", d, msg, map[string]any{"kind": kind, "backupId": fail.ID})
		a.audit(ctx, "system", "", d.AppID, "db_backup", RiskAuto, false, "备份数据库 "+d.Name+" 失败："+msg, map[string]any{"dbId": d.ID, "kind": kind})
		return nil, newAPIError(503, "ND_E_DB_UNAVAILABLE", msg, map[string]any{"reason": "backup_dir_unavailable", "dbId": d.ID, "backupId": fail.ID})
	}
	ts := time.Now().UTC().Format("20060102-150405")
	file := fmt.Sprintf("%s-%s.sql.gz", sanitizeSegment(d.Name), ts)
	full := filepath.Join(dumpDir, file)
	// avoid same-second collision
	if _, err := os.Stat(full); err == nil {
		file = fmt.Sprintf("%s-%s-%s.sql.gz", sanitizeSegment(d.Name), ts, randomHex(4))
		full = filepath.Join(dumpDir, file)
	}
	secret, err := a.dbSecretForDriver(d)
	if err != nil {
		a.recordDBAlert(ctx, "db.backup.failed", "error", d, "解密数据库凭据失败", map[string]any{"kind": kind})
		return nil, newAPIError(500, "ND_E_INTERNAL", "解密数据库凭据失败", nil)
	}
	if derr := a.driverFor(d).Dump(ctx, d, secret, full); derr != nil {
		msg := RedactString(derr.Error())
		_ = os.Remove(full)
		fail := &Backup{ID: newID("bkp"), DBID: d.ID, File: "", SizeBytes: 0, SHA256: "", Kind: kind, Status: "failed", Label: label, CreatedAt: nowISO()}
		_ = a.insertBackup(ctx, fail)
		a.recordDBAlert(ctx, "db.backup.failed", "error", d, "数据库备份失败："+msg, map[string]any{"kind": kind, "backupId": fail.ID})
		a.event("db.backup.failed", map[string]any{
			"dbId": d.ID, "dbName": d.Name, "engine": d.Engine, "kind": kind, "error": msg,
		})
		a.audit(ctx, "system", "", d.AppID, "db_backup", RiskAuto, false, "备份数据库 "+d.Name+" 失败："+msg, map[string]any{"dbId": d.ID, "kind": kind})
		apiErr := dbUnavailable("数据库备份失败：", derr)
		apiErr.Details["dbId"] = d.ID
		apiErr.Details["backupId"] = fail.ID
		return nil, apiErr
	}
	st, _ := os.Stat(full)
	var size int64
	if st != nil {
		size = st.Size()
	}
	sum, _ := fileSHA256(full)
	dur := 0
	_ = dur
	b := &Backup{ID: newID("bkp"), DBID: d.ID, File: file, SizeBytes: size, SHA256: sum, Kind: kind, Status: "done", Label: label, CreatedAt: nowISO()}
	if err := a.insertBackup(ctx, b); err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "保存备份记录失败", nil)
	}
	_ = a.writeDumpsManifest(ctx, d)
	a.emitDB(ctx, d, "backup", "数据库备份 "+d.Name+"（"+b.File+"）", map[string]any{"backupId": b.ID, "kind": kind, "sizeBytes": b.SizeBytes})
	return b, nil
}

// restoreDatabaseFromBackup restores a database by backup row ID.
func (a *App) restoreDatabaseFromBackup(ctx context.Context, d *Database, b *Backup) *apiError {
	if b == nil || b.File == "" || b.Status == "failed" {
		return newAPIError(404, "ND_E_BACKUP_NOT_FOUND", "备份不存在或已损坏", map[string]any{"backupId": backupIDOf(b)})
	}
	path := filepath.Join(a.dbDumpsDir(d), filepath.Base(b.File))
	if _, err := os.Stat(path); err != nil {
		return newAPIError(404, "ND_E_BACKUP_NOT_FOUND", "备份文件不存在", map[string]any{"backupId": b.ID})
	}
	// Safety backup of current state first (best effort).
	_, _ = a.backupDatabase(ctx, d, "pre-restore")
	secret, err := a.dbSecretForDriver(d)
	if err != nil {
		return newAPIError(500, "ND_E_INTERNAL", "解密数据库凭据失败", nil)
	}
	if err := a.driverFor(d).Restore(ctx, d, secret, path); err != nil {
		apiErr := dbUnavailable("数据库恢复失败：", err)
		apiErr.Details["dbId"] = d.ID
		return apiErr
	}
	a.emitDB(ctx, d, "restore", "恢复数据库 "+d.Name+"（备份 "+b.File+"）", map[string]any{"backupId": b.ID, "file": b.File})
	return nil
}

func backupIDOf(b *Backup) string {
	if b == nil {
		return ""
	}
	return b.ID
}

// parseCSVResult parses psql --csv output (header row first).
func parseCSVResult(out string, limit int) (*QueryResult, error) {
	return parseCSVResultInternal(out, limit, limit)
}

// parseCSVResultInternal parses rows fetched with LIMIT wanted+1 and sets
// truncated when more than `wanted` rows came back.
func parseCSVResultInternal(out string, wanted, fetchLimit int) (*QueryResult, error) {
	if fetchLimit <= 0 {
		fetchLimit = wanted
	}
	res, err := parseCSVResultRows(out)
	if err != nil {
		return nil, err
	}
	if len(res.Rows) > wanted {
		res.Rows = res.Rows[:wanted]
		res.Truncated = true
	}
	res.RowCount = len(res.Rows)
	return res, nil
}

func parseCSVResultRows(out string) (*QueryResult, error) {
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
	return parseTSVResultInternal(out, limit, limit)
}

func parseTSVResultInternal(out string, wanted, fetchLimit int) (*QueryResult, error) {
	if fetchLimit <= 0 {
		fetchLimit = wanted
	}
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
	if len(res.Rows) > wanted {
		res.Rows = res.Rows[:wanted]
		res.Truncated = true
	}
	res.RowCount = len(res.Rows)
	return res, nil
}

var _ = json.Marshal
