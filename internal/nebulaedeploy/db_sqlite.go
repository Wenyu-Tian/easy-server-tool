package nebulaedeploy

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// sqliteQuery runs a read-only query against a sqlite-backed fake database
// with the same wrapping/limits as the real drivers.
func sqliteQuery(ctx context.Context, hd *sql.DB, engine, sqlText string, limit int, timeout time.Duration) (*QueryResult, error) {
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	qctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	// NOTE: query_only is a per-connection pragma; the fake handles use a
	// single connection (SetMaxOpenConns(1)) so it applies reliably.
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
	res := &QueryResult{Engine: engine, Columns: cols, Rows: [][]any{}}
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

// sqliteDumpToFile serializes all user tables of a sqlite handle into a gzip
// SQL file (same format the fake managed driver produced in the MVP).
func sqliteDumpToFile(ctx context.Context, hd *sql.DB, outPath string) error {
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
	if err := os.MkdirAll(dirOf(outPath), 0o700); err != nil {
		return err
	}
	return writeGzip(outPath, buf.Bytes())
}

func dirOf(p string) string {
	i := strings.LastIndex(p, "/")
	if i <= 0 {
		return "."
	}
	return p[:i]
}
