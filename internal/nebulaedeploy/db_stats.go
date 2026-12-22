package nebulaedeploy

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// DBTableStat describes one user table in a database overview.
type DBTableStat struct {
	Name      string `json:"name"`
	RowCount  int64  `json:"rowCount"`
	SizeBytes int64  `json:"sizeBytes,omitempty"`
}

// DBStats is the secret-free schema/size summary of a database.
type DBStats struct {
	TableCount        int           `json:"tableCount"`
	RowCount          int64         `json:"rowCount"`
	DatabaseSizeBytes int64         `json:"databaseSizeBytes"`
	Tables            []DBTableStat `json:"tables"`
	CollectedAt       string        `json:"collectedAt,omitempty"`
}

func quoteIdent(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}

func quoteMySQLIdent(name string) string {
	return "`" + strings.ReplaceAll(name, "`", "``") + "`"
}

func isInternalFakeTable(name string) bool {
	return name == "nd_fake_meta" || strings.HasPrefix(name, "nd_ext_") || strings.HasPrefix(name, "sqlite_")
}

// collectDBStatsWithTimeout gathers table/row/size stats with a bounded timeout.
func (a *App) collectDBStatsWithTimeout(ctx context.Context, d *Database, timeout time.Duration) (*DBStats, error) {
	if d == nil {
		return nil, errors.New("缺少数据库")
	}
	if d.Mode == "managed" && d.Status != "running" && !a.dbIsFake() {
		return nil, errors.New("数据库未运行")
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	return a.collectDBStats(cctx, d)
}

func (a *App) collectDBStats(ctx context.Context, d *Database) (*DBStats, error) {
	drv := a.driverFor(d)
	switch drv.(type) {
	case *fakeDBDriver:
		hd, err := drv.(*fakeDBDriver).open(d)
		if err != nil {
			return nil, err
		}
		defer hd.Close()
		st, err := statsSQLite(ctx, hd)
		if err != nil {
			return nil, err
		}
		if fi, err := os.Stat(drv.(*fakeDBDriver).dbFile(d)); err == nil {
			st.DatabaseSizeBytes = fi.Size()
		}
		return st, nil
	case *fakeExternalDBDriver:
		hd, err := fakeExtDB(d)
		if err != nil {
			return nil, err
		}
		return statsSQLite(ctx, hd)
	case *dockerDBDriver:
		return statsDockerDB(ctx, drv.(*dockerDBDriver), d)
	case *externalDBDriver:
		secret, err := a.dbSecretForDriver(d)
		if err != nil {
			return nil, err
		}
		return statsExternalDB(ctx, drv.(*externalDBDriver), d, secret)
	}
	return &DBStats{Tables: []DBTableStat{}}, nil
}

func statsSQLite(ctx context.Context, hd *sql.DB) (*DBStats, error) {
	res := &DBStats{Tables: []DBTableStat{}, CollectedAt: nowISO()}
	rows, err := hd.QueryContext(ctx, `SELECT name FROM sqlite_master WHERE type='table' ORDER BY name LIMIT 100`)
	if err != nil {
		return nil, err
	}
	var names []string
	for rows.Next() {
		var n string
		if rows.Scan(&n) == nil && !isInternalFakeTable(n) {
			names = append(names, n)
		}
	}
	rows.Close()
	for _, n := range names {
		var cnt int64
		if err := hd.QueryRowContext(ctx, `SELECT COUNT(*) FROM `+quoteIdent(n)).Scan(&cnt); err != nil {
			cnt = -1
		}
		if cnt < 0 {
			continue
		}
		res.Tables = append(res.Tables, DBTableStat{Name: n, RowCount: cnt})
		res.RowCount += cnt
	}
	res.TableCount = len(res.Tables)
	return res, nil
}

/* ---------------- docker driver stats ---------------- */

func (d *dockerDBDriver) rawQuery(ctx context.Context, c *Database, password, sqlText string, timeout time.Duration) (*QueryResult, error) {
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	if c.Engine == "postgres" {
		args := []string{"exec", c.Container, "psql", "-U", c.Username, "-d", c.DBName, "-X", "-q", "-A", "--csv", "-v", "ON_ERROR_STOP=1", "-c", sqlText}
		out, errb, err := d.run(ctx, timeout, nil, args...)
		if err != nil {
			return nil, errors.New(RedactString(friendlyDBError(errb, out)))
		}
		return parseCSVResult(out, 1000)
	}
	args := []string{"exec", "-i", "-e", "MYSQL_PWD", c.Container, "mysql", "-u", c.Username, "-B", "-N", c.DBName}
	out, errb, err := d.runWithEnv(ctx, timeout, []string{"MYSQL_PWD=" + password}, []byte(sqlText), args...)
	if err != nil {
		return nil, errors.New(RedactString(friendlyDBError(errb, out)))
	}
	return parseTSVNoHeader(out)
}

func parseTSVNoHeader(out string) (*QueryResult, error) {
	res := &QueryResult{Rows: [][]any{}}
	raw := strings.ReplaceAll(out, "\r\n", "\n")
	raw = strings.TrimRight(raw, "\n")
	if strings.TrimSpace(raw) == "" {
		return res, nil
	}
	for _, line := range strings.Split(raw, "\n") {
		parts := strings.Split(line, "\t")
		row := make([]any, len(parts))
		for i, p := range parts {
			if p == "NULL" {
				row[i] = nil
			} else {
				row[i] = p
			}
		}
		res.Rows = append(res.Rows, row)
	}
	res.RowCount = len(res.Rows)
	return res, nil
}

func statsDockerDB(ctx context.Context, d *dockerDBDriver, c *Database) (*DBStats, error) {
	secret, err := d.app.dbSecretForDriver(c)
	if err != nil {
		return nil, err
	}
	return statsViaQueryFunc(ctx, c, secret, func(sqlText string, timeout time.Duration) (*QueryResult, error) {
		return d.rawQuery(ctx, c, secret, sqlText, timeout)
	})
}

/* ---------------- external driver stats ---------------- */

func (e *externalDBDriver) rawQuery(ctx context.Context, c *Database, secret, sqlText string, timeout time.Duration) (*QueryResult, error) {
	cn, err := e.connFor(c, secret)
	if err != nil {
		return nil, err
	}
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	if cn.Engine == "postgres" {
		psql, err := findPGBin("psql")
		if err != nil {
			return nil, err
		}
		args := []string{"-h", cn.Host, "-p", strconv.Itoa(cn.Port), "-U", cn.User, "-d", cn.Database,
			"-X", "-q", "-A", "--csv", "-v", "ON_ERROR_STOP=1", "-c", sqlText}
		out, errb, err := runLocalDBTool(ctx, psql, args, pgClientEnv(cn), nil, timeout)
		if err != nil {
			return nil, errors.New(RedactString(friendlyDBError(errb, out)))
		}
		return parseCSVResult(out, 1000)
	}
	mysqlBin, err := findMySQLBin("mysql")
	if err != nil {
		return nil, err
	}
	args := []string{"-h", cn.Host, "-P", strconv.Itoa(cn.Port), "-u", cn.User, "-B", "-N", cn.Database}
	out, errb, err := runLocalDBTool(ctx, mysqlBin, args, mysqlClientEnv(cn), []byte(sqlText), timeout)
	if err != nil {
		return nil, errors.New(RedactString(friendlyDBError(errb, out)))
	}
	return parseTSVNoHeader(out)
}

func statsExternalDB(ctx context.Context, e *externalDBDriver, c *Database, secret string) (*DBStats, error) {
	return statsViaQueryFunc(ctx, c, secret, func(sqlText string, timeout time.Duration) (*QueryResult, error) {
		return e.rawQuery(ctx, c, secret, sqlText, timeout)
	})
}

/* ---------------- shared stats query logic ---------------- */

func statsViaQueryFunc(ctx context.Context, c *Database, secret string, run func(sqlText string, timeout time.Duration) (*QueryResult, error)) (*DBStats, error) {
	res := &DBStats{Tables: []DBTableStat{}, CollectedAt: nowISO()}
	if c.Engine == "postgres" {
		// Tables + total size + exact row count via query_to_xml (single round trip).
		q := `SELECT c.relname, pg_total_relation_size(c.oid),
 (xpath('/row/cnt/text()', query_to_xml(format('SELECT count(*) AS cnt FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text::bigint
 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relkind = 'r'
 ORDER BY c.relname LIMIT 100`
		qr, err := run(q, 5*time.Second)
		if err != nil {
			// Fallback: tables + sizes without exact counts.
			q2 := `SELECT c.relname, pg_total_relation_size(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY c.relname LIMIT 100`
			qr, err = run(q2, 5*time.Second)
			if err != nil {
				return nil, err
			}
		}
		for _, row := range qr.Rows {
			if len(row) < 2 {
				continue
			}
			name := cellString(row[0])
			size, _ := strconv.ParseInt(cellString(row[1]), 10, 64)
			var cnt int64
			if len(row) >= 3 {
				cnt, _ = strconv.ParseInt(cellString(row[2]), 10, 64)
			}
			res.Tables = append(res.Tables, DBTableStat{Name: name, RowCount: cnt, SizeBytes: size})
			res.RowCount += cnt
		}
		res.TableCount = len(res.Tables)
		if sz, err := run(`SELECT pg_database_size(current_database())`, 3*time.Second); err == nil && len(sz.Rows) > 0 && len(sz.Rows[0]) > 0 {
			res.DatabaseSizeBytes, _ = strconv.ParseInt(cellString(sz.Rows[0][0]), 10, 64)
		}
		return res, nil
	}
	// MySQL: table sizes from information_schema + exact per-table counts.
	sq := `SELECT table_name, COALESCE(data_length + index_length, 0), COALESCE(table_rows, 0) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name LIMIT 100`
	qr, err := run(sq, 5*time.Second)
	if err != nil {
		return nil, err
	}
	for _, row := range qr.Rows {
		if len(row) < 2 {
			continue
		}
		name := cellString(row[0])
		size, _ := strconv.ParseInt(cellString(row[1]), 10, 64)
		var cnt int64
		if len(row) >= 3 {
			cnt, _ = strconv.ParseInt(cellString(row[2]), 10, 64)
		}
		// Exact count (information_schema.table_rows is an estimate for InnoDB).
		if len(res.Tables) < 50 {
			if cr, cerr := run(`SELECT COUNT(*) FROM `+quoteMySQLIdent(name), 3*time.Second); cerr == nil && len(cr.Rows) > 0 && len(cr.Rows[0]) > 0 {
				if exact, perr := strconv.ParseInt(cellString(cr.Rows[0][0]), 10, 64); perr == nil {
					cnt = exact
				}
			}
		}
		res.Tables = append(res.Tables, DBTableStat{Name: name, RowCount: cnt, SizeBytes: size})
		res.RowCount += cnt
		res.DatabaseSizeBytes += size
	}
	res.TableCount = len(res.Tables)
	if dbsz, err := run(`SELECT COALESCE(SUM(data_length + index_length), 0) FROM information_schema.tables WHERE table_schema = DATABASE()`, 3*time.Second); err == nil && len(dbsz.Rows) > 0 && len(dbsz.Rows[0]) > 0 {
		if v, perr := strconv.ParseInt(cellString(dbsz.Rows[0][0]), 10, 64); perr == nil {
			res.DatabaseSizeBytes = v
		}
	}
	return res, nil
}

func cellString(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case []byte:
		return string(x)
	default:
		return fmt.Sprint(x)
	}
}

/* ---------------- connection test ---------------- */

// testDatabaseConnection runs a trivial read-only query through the database
// driver and returns a secret-free connectivity summary.
func (a *App) testDatabaseConnection(ctx context.Context, d *Database, timeout time.Duration) (map[string]any, *apiError) {
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	if d.Mode == "external" {
		_, extURL, err := a.dbSecret(d)
		if err != nil {
			return nil, newAPIError(500, "ND_E_INTERNAL", "解密外部数据库连接串失败", nil)
		}
		if _, err := parseExternalURL(d.Engine, extURL); err != nil {
			return nil, newAPIError(400, "ND_E_VALIDATION", err.Error(), map[string]any{"field": "url"})
		}
	}
	secret, err := a.dbSecretForDriver(d)
	if err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "解密数据库凭据失败", nil)
	}
	drv := a.driverFor(d)
	start := time.Now()
	if _, qerr := drv.Query(ctx, d, secret, "SELECT 1 AS ok", 1, timeout); qerr != nil {
		msg := tailString(RedactString(qerr.Error()), 300)
		apiErr := newAPIError(503, "ND_E_DB_UNAVAILABLE", "数据库连接测试失败："+msg, map[string]any{
			"reason": "connection_failed", "engine": d.Engine, "mode": d.Mode, "dbId": d.ID,
		})
		return nil, apiErr
	}
	latency := time.Since(start).Milliseconds()
	version := ""
	verSQL := "SELECT sqlite_version() AS v"
	if !a.dbIsFake() && d.Mode != "external" || (!a.dbIsFake() && d.Mode == "external") {
		if d.Engine == "mysql" {
			verSQL = "SELECT VERSION() AS v"
		} else {
			verSQL = "SELECT version() AS v"
		}
	} else if a.dbIsFake() && d.Engine == "mysql" {
		verSQL = "SELECT sqlite_version() AS v"
	} else if a.dbIsFake() && d.Engine == "postgres" {
		verSQL = "SELECT sqlite_version() AS v"
	}
	if vr, verr := drv.Query(ctx, d, secret, verSQL, 1, 2*time.Second); verr == nil && len(vr.Rows) > 0 && len(vr.Rows[0]) > 0 {
		version = tailString(cellString(vr.Rows[0][0]), 120)
	}
	return map[string]any{
		"ok": true, "engine": d.Engine, "mode": d.Mode, "latencyMs": latency,
		"serverVersion": version, "checkedAt": nowISO(),
	}, nil
}
