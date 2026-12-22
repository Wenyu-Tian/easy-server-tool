package nebulaedeploy

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"time"
)

const (
	defaultQueryLimit     = 100
	maxQueryLimit         = 500
	defaultQueryTimeoutMs = 3000
	maxQueryTimeoutMs     = 10000
	maxCellLength         = 4096
)

// QueryResult is the result of a read-only db_query.
type QueryResult struct {
	Engine          string   `json:"engine"`
	Columns         []string `json:"columns"`
	Rows            [][]any  `json:"rows"`
	RowCount        int      `json:"rowCount"`
	Truncated       bool     `json:"truncated"`
	LimitApplied    int      `json:"limitApplied"`
	DurationMs      int64    `json:"durationMs"`
	RedactedColumns []string `json:"redactedColumns"`
	TimeoutMs       int      `json:"timeoutMs"`
}

var (
	reSensitiveColumn = regexp.MustCompile(`(?i)(password|passwd|pwd|secret|token|api_?key|private_?key|access_?key|credential|salt|session|otp|totp)`)
	reSensitiveValue  = regexp.MustCompile(`^(\$2[aby]\$|argon2|enc:v1:|ndt_[A-Za-z0-9_-]{12,})`)
)

// stripSQLStringsAndComments removes string literals, quoted identifiers and
// comments so keyword checks cannot be triggered inside them.
func stripSQLStringsAndComments(sql string) string {
	var b strings.Builder
	n := len(sql)
	for i := 0; i < n; {
		c := sql[i]
		switch {
		case c == '\'' || c == '"' || c == '`':
			quote := c
			b.WriteByte(' ')
			i++
			for i < n {
				if sql[i] == '\\' && quote != '`' && i+1 < n {
					i += 2
					continue
				}
				if sql[i] == quote {
					if i+1 < n && sql[i+1] == quote {
						i += 2
						continue
					}
					i++
					break
				}
				i++
			}
		case c == '-' && i+1 < n && sql[i+1] == '-':
			for i < n && sql[i] != '\n' {
				i++
			}
			b.WriteByte(' ')
		case c == '#':
			for i < n && sql[i] != '\n' {
				i++
			}
			b.WriteByte(' ')
		case c == '/' && i+1 < n && sql[i+1] == '*':
			i += 2
			for i+1 < n && !(sql[i] == '*' && sql[i+1] == '/') {
				i++
			}
			if i+1 < n {
				i += 2
			}
			b.WriteByte(' ')
		default:
			b.WriteByte(c)
			i++
		}
	}
	return b.String()
}

var forbiddenSQLKeywords = []string{
	"insert", "update", "delete", "drop", "alter", "create", "truncate", "grant", "revoke",
	"copy", "call", "do", "lock", "merge", "vacuum", "analyze", "reindex", "cluster", "refresh",
	"comment", "load", "replace", "rename", "import", "into", "handler", "outfile", "dumpfile",
	"prepare", "execute", "deallocate", "attach", "detach", "pragma", "set", "begin", "commit", "rollback", "savepoint",
}

// validateReadOnlySQL checks sql is a single read-only statement and returns
// the cleaned statement (semicolon trimmed).
func validateReadOnlySQL(raw string) (string, *apiError) {
	sql := strings.TrimSpace(raw)
	if sql == "" {
		return "", newAPIError(400, "ND_E_VALIDATION", "SQL 不能为空", map[string]any{"field": "sql"})
	}
	if len(sql) > 20000 {
		return "", newAPIError(400, "ND_E_VALIDATION", "SQL 过长（上限 20000 字符）", nil)
	}
	// Reject client meta-commands (psql \..., mysql) by any line starting with backslash.
	for _, line := range strings.Split(sql, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "\\") {
			return "", newAPIError(403, "ND_E_FORBIDDEN", "出于安全原因禁止：客户端元命令（\\）不开放", nil)
		}
	}
	stripped := stripSQLStringsAndComments(sql)
	stripped = strings.TrimSpace(stripped)
	// Allow at most one trailing semicolon.
	trimmed := strings.TrimRight(stripped, " \t\r\n")
	if strings.Count(trimmed, ";") > 0 {
		if !strings.HasSuffix(trimmed, ";") || strings.Count(strings.TrimSuffix(trimmed, ";"), ";") > 0 {
			return "", newAPIError(400, "ND_E_VALIDATION", "一次仅支持执行一条 SQL 语句", nil)
		}
		trimmed = strings.TrimSpace(strings.TrimSuffix(trimmed, ";"))
		sql = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(sql), ";"))
	}
	if trimmed == "" {
		return "", newAPIError(400, "ND_E_VALIDATION", "SQL 不能为空", nil)
	}
	low := strings.ToLower(trimmed)
	// Leading keyword check
	lead := low
	for _, prefix := range []string{"select", "with", "show", "describe", "desc", "explain", "values", "table"} {
		if strings.HasPrefix(lead, prefix) && (len(lead) == len(prefix) || !isIdentChar(lead[len(prefix)])) {
			// EXPLAIN ANALYZE on DML is blocked by keyword scan below.
			if prefix == "explain" && strings.Contains(low, "analyze") {
				// allow EXPLAIN (no ANALYZE) only
				return "", newAPIError(400, "ND_E_VALIDATION", "只读模式允许 EXPLAIN，但不允许 EXPLAIN ANALYZE（会实际执行语句）", nil)
			}
			goto keywordScan
		}
	}
	return "", newAPIError(403, "ND_E_FORBIDDEN", "只读模式仅允许 SELECT/WITH/SHOW/DESCRIBE/EXPLAIN 查询语句；写操作与 DDL 不开放给 AI", map[string]any{"reason": "read_only"})

keywordScan:
	tokens := strings.FieldsFunc(low, func(r rune) bool { return !isIdentChar(byte(r)) && !(r >= '0' && r <= '9') })
	for _, tok := range tokens {
		if tok == "" {
			continue
		}
		for _, kw := range forbiddenSQLKeywords {
			if tok == kw {
				// "replace" is also a mysql string function (REPLACE(...)); allow when followed by '('
				if kw == "replace" && strings.Contains(low, "replace(") && !strings.Contains(low, "replace into") {
					continue
				}
				// "set" appears in column aliases? Treat as forbidden only as a statement keyword.
				if kw == "set" && strings.Contains(low, "select") && !strings.HasPrefix(low, "set") {
					continue
				}
				// "into" in "SELECT ... INTO" (var/outfile) is dangerous; allow only if not after select? Keep forbidden unless it's a column named into (rare) — safe to forbid.
				if kw == "table" {
					continue
				}
				if kw == "comment" {
					continue
				}
				return "", newAPIError(403, "ND_E_FORBIDDEN", "只读模式仅允许查询语句；检测到禁止的关键字："+strings.ToUpper(kw), map[string]any{"keyword": kw})
			}
		}
	}
	return sql, nil
}

func isIdentChar(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '$'
}

// runDBQuery validates and executes a read-only query with limit/timeout/redaction.
func (a *App) runDBQuery(ctx context.Context, d *Database, rawSQL string, limit, timeoutMs, maxRows int) (*QueryResult, *apiError) {
	if limit <= 0 {
		limit = defaultQueryLimit
	}
	if limit > maxQueryLimit {
		limit = maxQueryLimit
	}
	if maxRows > 0 && maxRows < limit {
		limit = maxRows
	}
	if maxRows > maxQueryLimit {
		maxRows = maxQueryLimit
	}
	if timeoutMs <= 0 {
		timeoutMs = defaultQueryTimeoutMs
	}
	if timeoutMs > maxQueryTimeoutMs {
		timeoutMs = maxQueryTimeoutMs
	}
	sql, apiErr := validateReadOnlySQL(rawSQL)
	if apiErr != nil {
		return nil, apiErr
	}
	pw, extURL, err := a.dbSecret(d)
	if err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "解密数据库凭据失败", nil)
	}
	start := time.Now()
	res, qerr := a.queryDatabase(ctx, d, pw, extURL, sql, limit, time.Duration(timeoutMs)*time.Millisecond)
	dur := time.Since(start).Milliseconds()
	if qerr != nil {
		msg := RedactString(qerr.Error())
		low := strings.ToLower(msg)
		if strings.Contains(low, "超时") || strings.Contains(low, "timeout") || strings.Contains(low, "deadline") {
			return nil, newAPIError(408, "ND_E_BAD_REQUEST", "查询超时：超过执行时间上限（"+fmt.Sprint(timeoutMs)+"ms）", map[string]any{"timeoutMs": timeoutMs})
		}
		if strings.Contains(low, "read-only") || strings.Contains(low, "read only") {
			return nil, newAPIError(403, "ND_E_FORBIDDEN", "只读模式仅允许查询语句", nil)
		}
		return nil, newAPIError(400, "ND_E_VALIDATION", "查询失败："+msg, nil)
	}
	res.Engine = d.Engine
	res.LimitApplied = limit
	res.DurationMs = dur
	res.TimeoutMs = timeoutMs
	if res.Columns == nil {
		res.Columns = []string{}
	}
	if res.Rows == nil {
		res.Rows = [][]any{}
	}
	if maxRows > 0 && len(res.Rows) > maxRows {
		res.Rows = res.Rows[:maxRows]
		res.Truncated = true
	}
	// Redact sensitive columns & values; truncate long cells.
	redacted := []string{}
	colSensitive := make([]bool, len(res.Columns))
	for i, col := range res.Columns {
		if reSensitiveColumn.MatchString(col) {
			colSensitive[i] = true
			redacted = append(redacted, col)
		}
	}
	for r := range res.Rows {
		for c := range res.Rows[r] {
			if c < len(colSensitive) && colSensitive[c] {
				if res.Rows[r][c] != nil {
					res.Rows[r][c] = "***"
				}
				continue
			}
			if s, ok := res.Rows[r][c].(string); ok {
				if reSensitiveValue.MatchString(s) {
					res.Rows[r][c] = "***"
					continue
				}
				if len(s) > maxCellLength {
					res.Rows[r][c] = s[:maxCellLength] + "…(截断)"
					res.Truncated = true
				}
			}
		}
	}
	if redacted == nil {
		redacted = []string{}
	}
	res.RedactedColumns = redacted
	res.RowCount = len(res.Rows)
	return res, nil
}

func (a *App) queryDatabase(ctx context.Context, d *Database, password, externalURL, sql string, limit int, timeout time.Duration) (*QueryResult, error) {
	if d.Mode == "external" {
		return a.dbdrv.Query(ctx, d, externalURL, sql, limit, timeout)
	}
	return a.dbdrv.Query(ctx, d, password, sql, limit, timeout)
}

func formatQuerySummary(res *QueryResult) string {
	return fmt.Sprintf("只读查询返回 %d 行（limit=%d，%dms）", res.RowCount, res.LimitApplied, res.DurationMs)
}
