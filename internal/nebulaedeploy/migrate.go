package nebulaedeploy

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

/*
 * Migration runner (CONTRACT §5.4).
 *
 * Design:
 *   - every migration runs inside its own transaction wrapper:
 *       postgres: psql -1 (single transaction, ON_ERROR_STOP=1) -> DDL is transactional
 *       mysql:    START TRANSACTION; <sql>; COMMIT; -> DML rolls back on error, DDL auto-commits
 *       fake/sqlite: database/sql transaction -> DDL + DML roll back on error
 *   - applied migrations are recorded in nd_migrations (app_id, db_key, name, sha256,
 *     status, applied_at, error, line_no, duration_ms, statements, detail_json) and
 *     mirrored to <app>/migrations-manifest.json. A migration already applied with the
 *     same (name, sha256, db_key) is skipped; the same name with a different sha256 is
 *     rejected (checksum_changed) instead of being silently re-executed.
 *   - on failure the current transaction is rolled back, subsequent migrations are NOT
 *     executed, a structured error (migration name, dbKey, line, statement, engine,
 *     rolledBack) is returned and recorded.
 *   - dry-run executes each pending migration inside a transaction and rolls it back
 *     (never records applied history). MySQL DDL implicitly commits, so on a real MySQL
 *     server migrations containing DDL are reported as not executed in dry-run mode.
 */

const (
	migStatusRunning  = "running"
	migStatusApplied  = "applied"
	migStatusFailed   = "failed"
	migStatusReverted = "reverted"
)

// MigrationError is the structured error for a failed migration.
type MigrationError struct {
	Code          string `json:"code"`
	Migration     string `json:"migration"`
	DBKey         string `json:"dbKey,omitempty"`
	Line          int    `json:"line"`
	Statement     string `json:"statement,omitempty"`
	Message       string `json:"message"`
	Engine        string `json:"engine,omitempty"`
	RolledBack    bool   `json:"rolledBack"`
	Transactional bool   `json:"transactionalDdl"`
	DryRun        bool   `json:"dryRun,omitempty"`
	Reason        string `json:"reason,omitempty"`
}

// MigrationImpact describes one statement's operation for plan/dry-run output.
type MigrationImpact struct {
	Kind    string `json:"kind"` // create_table | alter_table | drop_table | insert | update | delete | ddl | dml | query | tx
	Table   string `json:"table,omitempty"`
	Line    int    `json:"line"`
	Summary string `json:"summary,omitempty"`
}

// MigrationPlanItem is the plan entry for one migration script.
type MigrationPlanItem struct {
	Name           string            `json:"name"`
	Path           string            `json:"path,omitempty"`
	DBKey          string            `json:"dbKey"`
	DBID           string            `json:"dbId,omitempty"`
	Engine         string            `json:"engine,omitempty"`
	External       bool              `json:"external,omitempty"`
	Order          int               `json:"order"`
	SHA256         string            `json:"sha256,omitempty"`
	State          string            `json:"state"` // pending | applied | blocked | conflict | unsupported | error | dry_run_ok | dry_run_failed | dry_run_skipped | failed | not_run
	Reason         string            `json:"reason,omitempty"`
	AppliedAt      string            `json:"appliedAt,omitempty"`
	AppliedVersion int               `json:"appliedVersion,omitempty"`
	Lines          int               `json:"lines,omitempty"`
	Statements     int               `json:"statements,omitempty"`
	HasDDL         bool              `json:"hasDdl,omitempty"`
	Impact         []MigrationImpact `json:"impact,omitempty"`
	Error          *MigrationError   `json:"error,omitempty"`
}

// MigrationSummary aggregates plan item states.
type MigrationSummary struct {
	Total         int `json:"total"`
	Pending       int `json:"pending"`
	Applied       int `json:"applied"`
	Applied_      int `json:"skipped"` // alias for applied/skipped history entries
	Blocked       int `json:"blocked"`
	Conflict      int `json:"conflict"`
	Failed        int `json:"failed"`
	DryRunOK      int `json:"dryRunOk,omitempty"`
	DryRunSkipped int `json:"dryRunSkipped,omitempty"`
	NotRun        int `json:"notRun"`
	Statements    int `json:"statements"`
	DDL           int `json:"ddl"`
	DML           int `json:"dml"`
}

// MigrationPlan is returned by plan / dry-run / deploy dry-run.
type MigrationPlan struct {
	AppID       string              `json:"appId"`
	Version     int                 `json:"version"`
	BundleID    string              `json:"bundleId,omitempty"`
	DryRun      bool                `json:"dryRun"`
	GeneratedAt string              `json:"generatedAt"`
	Items       []MigrationPlanItem `json:"items"`
	Summary     MigrationSummary    `json:"summary"`
	Warnings    []string            `json:"warnings,omitempty"`
	OK          bool                `json:"ok"`
}

// MigrationHistoryRow is one nd_migrations record exposed by APIs/CLI.
type MigrationHistoryRow struct {
	ID         int            `json:"id"`
	AppID      string         `json:"appId"`
	Version    int            `json:"version"`
	Name       string         `json:"name"`
	SHA256     string         `json:"sha256"`
	DBKey      string         `json:"dbKey"`
	Status     string         `json:"status"`
	AppliedAt  string         `json:"appliedAt"`
	Error      string         `json:"error,omitempty"`
	Line       int            `json:"line,omitempty"`
	DurationMs int64          `json:"durationMs,omitempty"`
	Statements int            `json:"statements,omitempty"`
	Detail     map[string]any `json:"detail,omitempty"`
	DryRun     bool           `json:"dryRun,omitempty"`
	RevertedBy string         `json:"revertedBy,omitempty"`
}

type sqlStatement struct {
	Text  string
	Line  int
	Start int
	End   int
}

// splitSQLStatements splits a SQL script into statements while respecting line
// comments, block comments, single/double/backtick quotes and PostgreSQL dollar
// quoting. It preserves the 1-based start line of each statement.
func splitSQLStatements(raw string) []sqlStatement {
	var out []sqlStatement
	n := len(raw)
	line := 1
	i := 0
	stmtStart := -1
	stmtLine := 1
	flush := func(end int) {
		if stmtStart < 0 {
			return
		}
		seg := raw[stmtStart:end]
		text := strings.TrimSpace(seg)
		if text != "" {
			// Detect whether the segment only contains comments.
			if cleaned := stripSQLComments(text); strings.TrimSpace(cleaned) != "" {
				out = append(out, sqlStatement{Text: text, Line: stmtLine, Start: stmtStart, End: end})
			}
		}
		stmtStart = -1
	}
	markStart := func(pos int) {
		if stmtStart < 0 {
			stmtStart = pos
			stmtLine = line
		}
	}
	for i < n {
		c := raw[i]
		if c == '\n' {
			line++
			i++
			continue
		}
		if c == ' ' || c == '\t' || c == '\r' {
			i++
			continue
		}
		// line comment
		if c == '-' && i+1 < n && raw[i+1] == '-' {
			for i < n && raw[i] != '\n' {
				i++
			}
			continue
		}
		// block comment
		if c == '/' && i+1 < n && raw[i+1] == '*' {
			i += 2
			for i+1 < n && !(raw[i] == '*' && raw[i+1] == '/') {
				if raw[i] == '\n' {
					line++
				}
				i++
			}
			if i+1 < n {
				i += 2
			} else {
				i = n
			}
			continue
		}
		markStart(i)
		if c == ';' {
			// statement ends before the semicolon; keep End including it.
			end := i + 1
			flush(end)
			i++
			continue
		}
		// quoted literals / identifiers
		if c == '\'' || c == '"' || c == '`' {
			q := c
			i++
			for i < n {
				if raw[i] == '\n' {
					line++
				}
				if raw[i] == '\\' && q != '`' && i+1 < n {
					i += 2
					continue
				}
				if raw[i] == q {
					if i+1 < n && raw[i+1] == q {
						i += 2
						continue
					}
					i++
					break
				}
				i++
			}
			continue
		}
		// PostgreSQL dollar-quoted strings: $tag$ ... $tag$
		if c == '$' {
			j := i + 1
			for j < n && (isMigrationIdentChar(raw[j])) {
				j++
			}
			if j < n && raw[j] == '$' {
				tag := raw[i : j+1]
				k := strings.Index(raw[j+1:], tag)
				if k >= 0 {
					inner := raw[j+1 : j+1+k]
					line += strings.Count(inner, "\n")
					i = j + 1 + k + len(tag)
					continue
				}
			}
			i++
			continue
		}
		i++
	}
	flush(n)
	return out
}

func isMigrationIdentChar(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_'
}

// stripSQLComments removes -- and /* */ comments (for classification only).
func stripSQLComments(s string) string {
	var b strings.Builder
	n := len(s)
	for i := 0; i < n; i++ {
		c := s[i]
		if c == '\'' || c == '"' || c == '`' {
			q := c
			b.WriteByte(c)
			i++
			for i < n {
				b.WriteByte(s[i])
				if s[i] == '\\' && q != '`' && i+1 < n {
					i++
					b.WriteByte(s[i])
					i++
					continue
				}
				if s[i] == q {
					if i+1 < n && s[i+1] == q {
						i++
						b.WriteByte(s[i])
						i++
						continue
					}
					break
				}
				i++
			}
			continue
		}
		if c == '-' && i+1 < n && s[i+1] == '-' {
			for i < n && s[i] != '\n' {
				i++
			}
			if i < n {
				b.WriteByte('\n')
			}
			continue
		}
		if c == '/' && i+1 < n && s[i+1] == '*' {
			i += 2
			for i+1 < n && !(s[i] == '*' && s[i+1] == '/') {
				if s[i] == '\n' {
					b.WriteByte('\n')
				}
				i++
			}
			i++
			continue
		}
		b.WriteByte(c)
	}
	return b.String()
}

var reTxControl = regexp.MustCompile(`(?i)^(BEGIN(\s+TRANSACTION|\s+WORK)?|START\s+TRANSACTION|COMMIT(\s+TRANSACTION|\s+WORK)?|ROLLBACK(\s+TRANSACTION|\s+WORK)?|END(\s+TRANSACTION|\s+WORK)?)$`)

func isTxControlStatement(s string) bool {
	t := strings.TrimSpace(s)
	t = strings.TrimRight(t, "; \t\r\n")
	t = strings.Join(strings.Fields(t), " ")
	return reTxControl.MatchString(t)
}

// prepareMigrationSQL blanks out standalone transaction-control statements so
// the runner's own per-migration transaction wrapper is authoritative. Line
// numbers are preserved by replacing the removed text with whitespace.
func prepareMigrationSQL(raw string, stmts []sqlStatement) (filtered string, executed []sqlStatement, stripped int) {
	buf := []byte(raw)
	executed = make([]sqlStatement, 0, len(stmts))
	for _, st := range stmts {
		clean := stripSQLComments(st.Text)
		if isTxControlStatement(clean) {
			for k := st.Start; k < st.End && k < len(buf); k++ {
				if buf[k] != '\n' {
					buf[k] = ' '
				}
			}
			stripped++
			continue
		}
		if strings.TrimSpace(clean) == "" {
			continue
		}
		executed = append(executed, st)
	}
	return string(buf), executed, stripped
}

var (
	reCreateTable = regexp.MustCompile(`(?is)^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+|UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(]+)`)
	reAlterTable  = regexp.MustCompile(`(?is)^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([^\s]+)`)
	reDropTable   = regexp.MustCompile(`(?is)^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([^\s,;]+)`)
	reInsertInto  = regexp.MustCompile(`(?is)^INSERT\s+(?:IGNORE\s+)?INTO\s+([^\s(]+)`)
	reReplaceInto = regexp.MustCompile(`(?is)^REPLACE\s+INTO\s+([^\s(]+)`)
	reUpdate      = regexp.MustCompile(`(?is)^UPDATE\s+(?:OR\s+\w+\s+)?(?:IGNORE\s+)?([^\s]+)`)
	reDelete      = regexp.MustCompile(`(?is)^DELETE\s+FROM\s+([^\s]+)`)
	reCreateOther = regexp.MustCompile(`(?is)^CREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(INDEX|VIEW|SEQUENCE|TRIGGER|FUNCTION|PROCEDURE|TYPE|SCHEMA|EXTENSION|DATABASE)\b`)
	reAlterOther  = regexp.MustCompile(`(?is)^ALTER\s+(INDEX|VIEW|SEQUENCE|FUNCTION|TYPE|SCHEMA|DATABASE)\b`)
	reDropOther   = regexp.MustCompile(`(?is)^DROP\s+(INDEX|VIEW|SEQUENCE|TRIGGER|FUNCTION|PROCEDURE|TYPE|SCHEMA|EXTENSION|DATABASE)\b`)
)

func trimIdent(q string) string {
	q = strings.Trim(q, `"`+"`")
	return q
}

func classifyStatement(st sqlStatement) (kind, table string, ddl bool) {
	clean := strings.TrimSpace(stripSQLComments(st.Text))
	if clean == "" {
		return "empty", "", false
	}
	if m := reCreateTable.FindStringSubmatch(clean); m != nil {
		return "create_table", trimIdent(m[1]), true
	}
	if m := reAlterTable.FindStringSubmatch(clean); m != nil {
		return "alter_table", trimIdent(m[1]), true
	}
	if m := reDropTable.FindStringSubmatch(clean); m != nil {
		return "drop_table", trimIdent(m[1]), true
	}
	if m := reInsertInto.FindStringSubmatch(clean); m != nil {
		return "insert", trimIdent(m[1]), false
	}
	if m := reReplaceInto.FindStringSubmatch(clean); m != nil {
		return "insert", trimIdent(m[1]), false
	}
	if m := reUpdate.FindStringSubmatch(clean); m != nil {
		return "update", trimIdent(m[1]), false
	}
	if m := reDelete.FindStringSubmatch(clean); m != nil {
		return "delete", trimIdent(m[1]), false
	}
	if m := reCreateOther.FindStringSubmatch(clean); m != nil {
		return "ddl", strings.ToLower(m[1]), true
	}
	if m := reAlterOther.FindStringSubmatch(clean); m != nil {
		return "ddl", strings.ToLower(m[1]), true
	}
	if m := reDropOther.FindStringSubmatch(clean); m != nil {
		return "ddl", strings.ToLower(m[1]), true
	}
	up := strings.ToUpper(clean)
	first := ""
	if f := strings.Fields(up); len(f) > 0 {
		first = strings.Trim(f[0], "();")
	}
	switch first {
	case "TRUNCATE", "RENAME", "COMMENT", "GRANT", "REVOKE", "ANALYZE", "VACUUM", "REINDEX":
		return "ddl", "", true
	case "SELECT", "WITH", "SHOW", "DESCRIBE", "EXPLAIN":
		return "query", "", false
	case "SET", "PRAGMA", "USE":
		return "session", "", false
	}
	return "other", "", false
}

func summarizeStatement(st sqlStatement) string {
	t := strings.Join(strings.Fields(stripSQLComments(st.Text)), " ")
	if len(t) > 120 {
		t = t[:120] + "…"
	}
	return t
}

func analyzeMigrationSQL(stmts []sqlStatement) (impact []MigrationImpact, hasDDL bool, ddlCount, dmlCount int) {
	for _, st := range stmts {
		kind, table, ddl := classifyStatement(st)
		if kind == "empty" {
			continue
		}
		impact = append(impact, MigrationImpact{Kind: kind, Table: table, Line: st.Line, Summary: summarizeStatement(st)})
		if ddl {
			hasDDL = true
			ddlCount++
		} else if kind == "insert" || kind == "update" || kind == "delete" {
			dmlCount++
		}
	}
	return
}

func countLines(s string) int {
	if s == "" {
		return 0
	}
	return strings.Count(s, "\n") + 1
}

/* ---------------- schema extension & history ---------------- */

// ensureMigrationSchema adds the v1-runner columns to nd_migrations idempotently.
func (a *App) ensureMigrationSchema(ctx context.Context) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	rows, err := db.QueryContext(ctx, `PRAGMA table_info(nd_migrations)`)
	if err != nil {
		return err
	}
	have := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, typ string
		var notnull int
		var dflt sql.NullString
		var pk int
		if rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk) == nil {
			have[strings.ToLower(name)] = true
		}
	}
	rows.Close()
	cols := []struct{ name, ddl string }{
		{"line_no", `ALTER TABLE nd_migrations ADD COLUMN line_no INTEGER NOT NULL DEFAULT 0`},
		{"duration_ms", `ALTER TABLE nd_migrations ADD COLUMN duration_ms INTEGER NOT NULL DEFAULT 0`},
		{"statements", `ALTER TABLE nd_migrations ADD COLUMN statements INTEGER NOT NULL DEFAULT 0`},
		{"detail_json", `ALTER TABLE nd_migrations ADD COLUMN detail_json TEXT NOT NULL DEFAULT '{}'`},
	}
	for _, c := range cols {
		if have[c.name] {
			continue
		}
		if _, err := db.ExecContext(ctx, c.ddl); err != nil && !strings.Contains(strings.ToLower(err.Error()), "duplicate column") {
			return err
		}
	}
	return nil
}

type appliedMigration struct {
	Name      string
	SHA256    string
	DBKey     string
	Version   int
	AppliedAt string
}

// appliedMigrationsByKey returns the latest applied migration per (dbKey, name).
func (a *App) appliedMigrationsByKey(ctx context.Context, appID string) map[string]appliedMigration {
	out := map[string]appliedMigration{}
	db := a.currentDB()
	if db == nil {
		return out
	}
	_ = a.ensureMigrationSchema(ctx)
	rows, err := db.QueryContext(ctx, `SELECT db_key,name,sha256,version,applied_at FROM nd_migrations WHERE app_id=? AND status=? ORDER BY id ASC`, appID, migStatusApplied)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var m appliedMigration
		if err := rows.Scan(&m.DBKey, &m.Name, &m.SHA256, &m.Version, &m.AppliedAt); err == nil {
			if m.DBKey == "" {
				m.DBKey = "main"
			}
			out[m.DBKey+"\x00"+m.Name] = m
		}
	}
	return out
}

// appliedMigrationList returns all applied rows (used for snapshot meta).
func (a *App) appliedMigrationList(ctx context.Context, appID string) []map[string]any {
	out := []map[string]any{}
	db := a.currentDB()
	if db == nil {
		return out
	}
	_ = a.ensureMigrationSchema(ctx)
	rows, err := db.QueryContext(ctx, `SELECT version,name,sha256,db_key,applied_at FROM nd_migrations WHERE app_id=? AND status=? ORDER BY id ASC`, appID, migStatusApplied)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var version int
		var name, sha, dbKey, appliedAt string
		if rows.Scan(&version, &name, &sha, &dbKey, &appliedAt) == nil {
			if dbKey == "" {
				dbKey = "main"
			}
			out = append(out, map[string]any{"name": name, "sha256": sha, "dbKey": dbKey, "version": version, "appliedAt": appliedAt})
		}
	}
	return out
}

func (a *App) insertMigrationRunning(ctx context.Context, appID string, version int, name, sha, dbKey string, detail map[string]any) (int64, error) {
	db := a.currentDB()
	if db == nil {
		return 0, errDBNotReady
	}
	if err := a.ensureMigrationSchema(ctx); err != nil {
		return 0, err
	}
	res, err := db.ExecContext(ctx, `INSERT INTO nd_migrations(app_id,version,name,sha256,db_key,status,applied_at,error,line_no,duration_ms,statements,detail_json) VALUES(?,?,?,?,?,?,?,?,0,0,0,?)`,
		appID, version, name, sha, dbKey, migStatusRunning, nowISO(), "", marshalJSON(detail))
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

func (a *App) finishMigrationRun(ctx context.Context, id int64, status, errMsg string, line int, durationMs int64, statements int, detail map[string]any) {
	db := a.currentDB()
	if db == nil || id <= 0 {
		return
	}
	_, _ = db.ExecContext(ctx, `UPDATE nd_migrations SET status=?,error=?,line_no=?,duration_ms=?,statements=?,detail_json=?,applied_at=? WHERE id=?`,
		status, errMsg, line, durationMs, statements, marshalJSON(detail), nowISO(), id)
}

// recordMigrationLegacy keeps a simple failed record for early validation failures.
func (a *App) recordMigrationLegacy(ctx context.Context, appID string, version int, name, sha, dbKey, status, errMsg string, line int, detail map[string]any) {
	id, err := a.insertMigrationRunning(ctx, appID, version, name, sha, dbKey, detail)
	if err != nil {
		return
	}
	a.finishMigrationRun(ctx, id, status, errMsg, line, 0, 0, detail)
}

// listMigrationHistory returns nd_migrations rows for an app (newest first).
func (a *App) listMigrationHistory(ctx context.Context, appID string, limit int) ([]MigrationHistoryRow, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	if err := a.ensureMigrationSchema(ctx); err != nil {
		return nil, err
	}
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	rows, err := db.QueryContext(ctx, `SELECT id,app_id,version,name,sha256,db_key,status,applied_at,error,line_no,duration_ms,statements,detail_json FROM nd_migrations WHERE app_id=? ORDER BY id DESC LIMIT ?`, appID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []MigrationHistoryRow{}
	for rows.Next() {
		var r MigrationHistoryRow
		var detail string
		if err := rows.Scan(&r.ID, &r.AppID, &r.Version, &r.Name, &r.SHA256, &r.DBKey, &r.Status, &r.AppliedAt, &r.Error, &r.Line, &r.DurationMs, &r.Statements, &detail); err != nil {
			continue
		}
		if r.DBKey == "" {
			r.DBKey = "main"
		}
		unmarshalJSON(detail, &r.Detail)
		if r.Detail != nil {
			if v, ok := r.Detail["dryRun"].(bool); ok {
				r.DryRun = v
			}
			if v, ok := r.Detail["revertedBy"].(string); ok {
				r.RevertedBy = v
			}
		}
		out = append(out, r)
	}
	return out, nil
}

// revertMigrationsAfterSnapshot marks applied migrations that were not part of
// the snapshot's applied-manifest as reverted, so a later deploy re-runs them
// against the restored database. It also ensures manifest entries from the
// snapshot are recorded as applied. Returns the names reverted/restored.
func (a *App) revertMigrationsAfterSnapshot(ctx context.Context, appID, snapshotID string, snapMigrations []map[string]any, hasManifest bool) (reverted []string, restored []string) {
	if !hasManifest {
		return nil, nil
	}
	db := a.currentDB()
	if db == nil {
		return nil, nil
	}
	if err := a.ensureMigrationSchema(ctx); err != nil {
		return nil, nil
	}
	type key struct{ dbKey, name, sha string }
	want := map[key]bool{}
	for _, m := range snapMigrations {
		dbKey := strAny(m, "dbKey", "main")
		name := strAny(m, "name", "")
		sha := strAny(m, "sha256", "")
		if name == "" {
			continue
		}
		want[key{dbKey, name, sha}] = true
		// Ensure an applied row exists for each snapshot manifest entry.
		var n int
		_ = queryRowContext(ctx, db, `SELECT COUNT(1) FROM nd_migrations WHERE app_id=? AND db_key=? AND name=? AND sha256=? AND status=?`, appID, dbKey, name, sha, migStatusApplied).Scan(&n)
		if n == 0 {
			version := intAny(m, "version", 0)
			appliedAt := strAny(m, "appliedAt", nowISO())
			_, err := db.ExecContext(ctx, `INSERT INTO nd_migrations(app_id,version,name,sha256,db_key,status,applied_at,error,line_no,duration_ms,statements,detail_json) VALUES(?,?,?,?,?,?,?,?,0,0,0,?)`,
				appID, version, name, sha, dbKey, migStatusApplied, appliedAt, "", marshalJSON(map[string]any{"restoredBy": snapshotID}))
			if err == nil {
				restored = append(restored, name)
			}
		}
	}
	rows, err := db.QueryContext(ctx, `SELECT id,db_key,name,sha256 FROM nd_migrations WHERE app_id=? AND status=?`, appID, migStatusApplied)
	if err != nil {
		return reverted, restored
	}
	type row struct {
		id               int64
		dbKey, name, sha string
	}
	var toRevert []row
	for rows.Next() {
		var r row
		if rows.Scan(&r.id, &r.dbKey, &r.name, &r.sha) == nil {
			// A migration is kept applied if the snapshot manifest has the same
			// (dbKey, name) with the same sha. Older histories may not record sha.
			if want[key{r.dbKey, r.name, r.sha}] {
				continue
			}
			// tolerate empty sha in manifest
			if sha := strAny(nil, "", ""); sha != "" {
				_ = sha
			}
			keep := false
			for k := range want {
				if k.dbKey == r.dbKey && k.name == r.name && (k.sha == r.sha || k.sha == "") {
					keep = true
					break
				}
			}
			if keep {
				continue
			}
			toRevert = append(toRevert, r)
		}
	}
	rows.Close()
	for _, r := range toRevert {
		_, _ = db.ExecContext(ctx, `UPDATE nd_migrations SET status=?, error=?, detail_json=? WHERE id=?`,
			migStatusReverted, "reverted by recover to snapshot "+snapshotID, marshalJSON(map[string]any{"revertedBy": snapshotID, "revertedAt": nowISO()}), r.id)
		reverted = append(reverted, r.name)
	}
	return reverted, restored
}

/* ---------------- manifest ---------------- */

func (a *App) migrationManifestPath(app *AppModel) string {
	return filepath.Join(a.appDir(app.User, app.Slug), "migrations-manifest.json")
}

func (a *App) writeMigrationManifest(ctx context.Context, app *AppModel) {
	if app == nil {
		return
	}
	rows, _ := a.listMigrationHistory(ctx, app.ID, 500)
	manifest := map[string]any{
		"appId": app.ID, "updatedAt": nowISO(),
		"applied": a.appliedMigrationList(ctx, app.ID),
		"history": rows,
	}
	path := a.migrationManifestPath(app)
	_ = os.MkdirAll(filepath.Dir(path), 0o755)
	_ = os.WriteFile(path, []byte(marshalJSON(manifest)), 0o644)
}

/* ---------------- execution ---------------- */

type migrationSource struct {
	Item       MigrationPlanItem
	Spec       bundlefmt.MigrationSpec
	DB         *Database
	RawSQL     string
	Filtered   string
	ExecStmts  []sqlStatement
	AllowApply bool
}

type migrationRunOptions struct {
	Version       int
	ReleaseDir    string
	Bundle        *bundlefmt.Bundle
	DryRun        bool
	PlanOnly      bool
	TargetVersion int
	// ResolveExistingOnly skips creating databases (used by deploy dry-run).
	ResolveExistingOnly bool
}

func migrationKey(dbKey, name string) string { return dbKey + "\x00" + name }

// buildMigrationSources resolves database bindings and analyses every migration.
func (a *App) buildMigrationSources(ctx context.Context, app *AppModel, bundle *bundlefmt.Bundle, opts migrationRunOptions) ([]*migrationSource, *MigrationPlan) {
	settings, _ := a.loadSettings(ctx)
	plan := &MigrationPlan{
		AppID: app.ID, Version: opts.Version, DryRun: opts.DryRun, GeneratedAt: nowISO(),
		Items: []MigrationPlanItem{}, Warnings: []string{},
	}
	if bundle != nil {
		plan.BundleID = bundle.BundleID
	}
	if bundle == nil {
		return nil, plan
	}
	bindings, _ := a.listAppDatabases(ctx, app.ID)
	byKey := map[string]AppDatabase{}
	for _, b := range bindings {
		byKey[b.DBKey] = b
	}
	dbSpecs := map[string]bundlefmt.DatabaseSpec{}
	for _, s := range bundle.Databases {
		dbSpecs[s.Key] = s
	}
	hist := a.appliedMigrationsByKey(ctx, app.ID)
	migs := append([]bundlefmt.MigrationSpec(nil), bundle.Migrations...)
	sort.SliceStable(migs, func(i, j int) bool {
		if migs[i].Order != migs[j].Order {
			return migs[i].Order < migs[j].Order
		}
		return migs[i].Name < migs[j].Name
	})
	sources := make([]*migrationSource, 0, len(migs))
	fakeDrv := a.dbDriverName() == "fake"
	for idx, m := range migs {
		order := m.Order
		if order == 0 {
			order = idx + 1
		}
		dbKey := strings.TrimSpace(m.DBKey)
		if dbKey == "" {
			dbKey = "main"
			if len(bundle.Databases) == 1 {
				dbKey = bundle.Databases[0].Key
			}
		}
		item := MigrationPlanItem{Name: m.Name, Path: m.Path, DBKey: dbKey, Order: order, SHA256: m.SHA256, State: "pending"}
		src := &migrationSource{Item: item, Spec: m, AllowApply: true}
		// resolve database
		var d *Database
		if b, ok := byKey[dbKey]; ok {
			d, _ = a.getDatabase(ctx, b.DBID)
		}
		if d == nil {
			if spec, ok := dbSpecs[dbKey]; ok {
				if spec.Mode == "external" {
					ref := spec.ExternalRef
					if ref == "" {
						ref = spec.Key
					}
					if ext, _ := a.getDatabaseByName(ctx, app.User, ref); ext != nil && ext.Mode == "external" {
						d = ext
					}
				} else {
					// existing managed database (e.g. dry-run before a binding is written)
					if ex, _ := a.getDatabaseByName(ctx, app.User, app.Slug+"-"+sanitizeSegment(spec.Key)); ex != nil && ex.Mode == "managed" {
						d = ex
					}
				}
			}
		}
		src.DB = d
		if d != nil {
			src.Item.DBID = d.ID
			src.Item.External = d.Mode == "external"
			if fakeDrv {
				src.Item.Engine = "sqlite(fake:" + d.Engine + ")"
			} else {
				src.Item.Engine = d.Engine
			}
		}
		// validate script name / path
		if !strings.HasSuffix(strings.ToLower(m.Name), ".sql") {
			src.Item.State = "unsupported"
			src.Item.Reason = "迁移脚本仅支持 .sql"
			src.AllowApply = false
			plan.Items = append(plan.Items, src.Item)
			sources = append(sources, src)
			continue
		}
		rel, err := normalizeRelPath(m.Path)
		if err != nil {
			src.Item.State = "error"
			src.Item.Reason = "迁移路径非法：" + err.Error()
			src.AllowApply = false
			plan.Items = append(plan.Items, src.Item)
			sources = append(sources, src)
			continue
		}
		full := filepath.Join(opts.ReleaseDir, filepath.FromSlash(rel))
		raw, err := os.ReadFile(full)
		if err != nil {
			src.Item.State = "error"
			src.Item.Reason = "读取迁移脚本失败"
			src.AllowApply = false
			plan.Items = append(plan.Items, src.Item)
			sources = append(sources, src)
			continue
		}
		src.RawSQL = string(raw)
		if m.SHA256 == "" {
			src.Item.SHA256 = fileSHA256Hex(raw)
		}
		stmts := splitSQLStatements(src.RawSQL)
		filtered, execStmts, stripped := prepareMigrationSQL(src.RawSQL, stmts)
		if stripped > 0 {
			plan.Warnings = append(plan.Warnings, fmt.Sprintf("迁移 %s 包含 %d 条显式事务控制语句（BEGIN/COMMIT/ROLLBACK），已由执行器统一事务包装接管", m.Name, stripped))
		}
		src.Filtered = filtered
		src.ExecStmts = execStmts
		impact, hasDDL, ddlCount, dmlCount := analyzeMigrationSQL(execStmts)
		src.Item.Impact = impact
		src.Item.HasDDL = hasDDL
		src.Item.Statements = len(execStmts)
		src.Item.Lines = countLines(src.RawSQL)
		plan.Summary.Total++
		plan.Summary.Statements += len(execStmts)
		plan.Summary.DDL += ddlCount
		plan.Summary.DML += dmlCount

		// history lookup
		if h, ok := hist[migrationKey(dbKey, m.Name)]; ok {
			if src.Item.SHA256 == h.SHA256 || h.SHA256 == "" {
				src.Item.State = "applied"
				src.Item.AppliedAt = h.AppliedAt
				src.Item.AppliedVersion = h.Version
				src.AllowApply = false
				plan.Summary.Applied++
				plan.Summary.Applied_++
				plan.Items = append(plan.Items, src.Item)
				sources = append(sources, src)
				continue
			}
			src.Item.State = "conflict"
			src.Item.Reason = "checksum_changed"
			src.AllowApply = false
			src.Item.Error = &MigrationError{
				Code: "checksum_changed", Migration: m.Name, DBKey: dbKey, Line: 0, Engine: src.Item.Engine,
				Message: fmt.Sprintf("迁移 %s 已执行过（sha256=%s），但当前文件内容哈希已变为 %s；已执行的迁移不可修改，请新增迁移文件", m.Name, shortSHA(h.SHA256), shortSHA(src.Item.SHA256)),
				Reason:  "checksum_changed",
			}
			plan.Summary.Conflict++
			plan.Items = append(plan.Items, src.Item)
			sources = append(sources, src)
			continue
		}
		// database / external checks
		if d == nil {
			src.Item.State = "blocked"
			src.Item.Reason = "no_db_binding"
			src.AllowApply = false
			src.Item.Error = &MigrationError{Code: "no_db_binding", Migration: m.Name, DBKey: dbKey, Line: 0, Message: "没有绑定数据库 " + dbKey, RolledBack: true, Reason: "no_db_binding"}
			plan.Summary.Blocked++
			plan.Items = append(plan.Items, src.Item)
			sources = append(sources, src)
			continue
		}
		if d.Mode == "external" && (settings == nil || !settings.AllowExternalMigrations) {
			src.Item.State = "blocked"
			src.Item.Reason = "external_migration_disabled"
			src.AllowApply = false
			src.Item.Error = &MigrationError{Code: "ND_E_MIGRATION_UNSUPPORTED", Migration: m.Name, DBKey: dbKey, Line: 0, Engine: src.Item.Engine, Message: "外部数据库默认不执行迁移脚本", Reason: "external_migration_disabled"}
			plan.Summary.Blocked++
			plan.Items = append(plan.Items, src.Item)
			sources = append(sources, src)
			continue
		}
		plan.Summary.Pending++
		plan.Items = append(plan.Items, src.Item)
		sources = append(sources, src)
	}
	plan.Summary = recomputePlanSummary(plan, sources)
	plan.OK = plan.Summary.Conflict == 0 && plan.Summary.Blocked == 0 && plan.Summary.Failed == 0
	return sources, plan
}

func shortSHA(s string) string {
	if len(s) > 12 {
		return s[:12]
	}
	return s
}

func fileSHA256Hex(b []byte) string {
	return bundlefmt.SHA256Hex(b)
}

func (a *App) dbDriverName() string {
	if a.dbdrv == nil {
		return ""
	}
	return a.dbdrv.Name()
}

// migrationExec runs one migration through the active DB driver with the
// per-migration transaction wrapper.
func (a *App) migrationExec(ctx context.Context, d *Database, sqlText string, dryRun bool) migrationExecOutcome {
	if a.dbdrv == nil {
		return migrationExecOutcome{Error: "数据库驱动不可用"}
	}
	secret, extURL, err := a.dbSecret(d)
	if err != nil {
		return migrationExecOutcome{Error: "解密数据库凭据失败"}
	}
	if d.Mode == "external" {
		secret = extURL
	}
	// fake / docker drivers implement RunMigration; fall back to Exec otherwise.
	type txRunner interface {
		RunMigration(ctx context.Context, db *Database, password, sqlText string, dryRun bool) migrationExecOutcome
	}
	if r, ok := a.dbdrv.(txRunner); ok {
		return r.RunMigration(ctx, d, secret, sqlText, dryRun)
	}
	if err := a.dbdrv.Exec(ctx, d, secret, sqlText); err != nil {
		return migrationExecOutcome{Error: RedactString(err.Error())}
	}
	return migrationExecOutcome{Statements: len(splitSQLStatements(sqlText))}
}

// executeBundleMigrations plans and (unless planOnly) executes/dry-runs bundle migrations.
func (a *App) executeBundleMigrations(ctx context.Context, app *AppModel, bundle *bundlefmt.Bundle, opts migrationRunOptions) ([]MigrationResult, *MigrationPlan, *apiError, map[string]any) {
	if err := a.ensureMigrationSchema(ctx); err != nil {
		return nil, nil, newAPIError(500, "ND_E_INTERNAL", "初始化迁移历史表失败", nil), nil
	}
	setupDrv := a.dbdrv
	if setupDrv == nil {
		a.mu.Lock()
		a.dbdrv = newDBDriver(a)
		a.mu.Unlock()
	}
	sources, plan := a.buildMigrationSources(ctx, app, bundle, opts)
	results := []MigrationResult{}

	if opts.PlanOnly {
		results = append(results, planResultsFromItems(plan)...)
		return results, plan, nil, map[string]any{"plan": plan}
	}

	// Execution pass in plan order.
	failed := false
	for i := range sources {
		src := sources[i]
		item := &plan.Items[i]
		if failed {
			if item.State == "pending" {
				item.State = "not_run"
				item.Reason = "previous_migration_failed"
				plan.Summary.NotRun++
				results = append(results, MigrationResult{Name: item.Name, DBKey: item.DBKey, Status: "not_executed", Reason: "previous_migration_failed", SHA256: item.SHA256})
			}
			continue
		}
		if item.State == "applied" {
			results = append(results, MigrationResult{Name: item.Name, DBKey: item.DBKey, Status: "skipped", Reason: "already_applied", SHA256: item.SHA256, Engine: item.Engine})
			continue
		}
		if item.State == "conflict" {
			failed = true
			results = append(results, MigrationResult{Name: item.Name, DBKey: item.DBKey, Status: "failed", Error: item.Error.Message, Reason: "checksum_changed", SHA256: item.SHA256, Engine: item.Engine})
			details := map[string]any{
				"failedMigration": map[string]any{
					"name": item.Name, "dbKey": item.DBKey, "line": 0, "code": "checksum_changed", "reason": "checksum_changed",
					"error": item.Error.Message, "engine": item.Engine, "rolledBack": true, "dryRun": opts.DryRun,
				},
				"dataRecoveryAvailable": !opts.DryRun, "appliedSha256": "", "currentSha256": item.SHA256,
			}
			if !opts.DryRun {
				a.recordMigrationLegacy(ctx, app.ID, opts.Version, item.Name, item.SHA256, item.DBKey, migStatusFailed, item.Error.Message, 0, map[string]any{"code": "checksum_changed", "reason": "checksum_changed"})
			}
			results = markRemainingNotRun(sources, plan, i, results)
			return results, plan, newAPIError(422, "ND_E_MIGRATION_FAILED", fmt.Sprintf("迁移失败（%s）：%s", item.Name, item.Error.Message), details), details
		}
		if item.State == "blocked" && item.Reason == "no_db_binding" && opts.DryRun {
			item.State = "dry_run_skipped"
			item.Error = nil
			plan.Warnings = append(plan.Warnings, fmt.Sprintf("迁移 %s 依赖的数据库 %s 尚未创建/绑定：dry-run 不会创建托管数据库，已跳过模拟执行", item.Name, item.DBKey))
			results = append(results, MigrationResult{Name: item.Name, DBKey: item.DBKey, Status: "not_executed", Reason: "no_db_binding", DryRun: true, SHA256: item.SHA256, Engine: item.Engine, Statements: item.Statements})
			continue
		}
		if item.State == "unsupported" || item.State == "error" || item.State == "blocked" {
			failed = true
			code := "ND_E_MIGRATION_FAILED"
			details := map[string]any{
				"failedMigration": map[string]any{
					"name": item.Name, "dbKey": item.DBKey, "line": 0, "code": item.Reason, "reason": item.Reason,
					"error": item.Reason, "engine": item.Engine, "rolledBack": true, "dryRun": opts.DryRun,
				},
				"dataRecoveryAvailable": !opts.DryRun,
			}
			msg := "迁移失败（" + item.Name + "）：" + item.Reason
			if item.Reason == "external_migration_disabled" {
				code = "ND_E_MIGRATION_UNSUPPORTED"
				msg = "外部数据库默认不执行迁移脚本（" + item.Name + "）"
				details["dbKey"] = item.DBKey
				details["external"] = true
				details["hint"] = "如需对外部数据库执行迁移，请在设置中开启 allowExternalMigrations"
			}
			if item.Reason == "no_db_binding" {
				msg = "迁移失败：没有绑定数据库 " + item.DBKey
			}
			results = append(results, MigrationResult{Name: item.Name, DBKey: item.DBKey, Status: "failed", Error: msg, Reason: item.Reason, SHA256: item.SHA256, Engine: item.Engine})
			if !opts.DryRun {
				a.recordMigrationLegacy(ctx, app.ID, opts.Version, item.Name, item.SHA256, item.DBKey, migStatusFailed, msg, 0, map[string]any{"reason": item.Reason})
			}
			results = markRemainingNotRun(sources, plan, i, results)
			return results, plan, newAPIError(map[bool]int{true: 400, false: 422}[code == "ND_E_MIGRATION_UNSUPPORTED"], code, msg, details), details
		}
		if item.State != "pending" {
			continue
		}
		// Real MySQL: DDL auto-commits, so dry-run cannot safely roll it back.
		engine := ""
		if src.DB != nil {
			engine = src.DB.Engine
		}
		realMySQL := a.dbDriverName() == "docker" && engine == "mysql"
		if opts.DryRun && realMySQL && item.HasDDL {
			item.State = "dry_run_skipped"
			item.Reason = "mysql_ddl_autocommit"
			item.Error = nil
			plan.Warnings = append(plan.Warnings, fmt.Sprintf("迁移 %s 包含 DDL：MySQL 的 DDL 会隐式提交事务，dry-run 不会执行该迁移（无法安全回滚）", item.Name))
			results = append(results, MigrationResult{Name: item.Name, DBKey: item.DBKey, Status: "not_executed", Reason: "mysql_ddl_autocommit", DryRun: true, SHA256: item.SHA256, Engine: item.Engine, Statements: item.Statements})
			continue
		}
		var runID int64
		if !opts.DryRun {
			var err error
			runID, err = a.insertMigrationRunning(ctx, app.ID, opts.Version, item.Name, item.SHA256, item.DBKey, map[string]any{"engine": item.Engine, "dryRun": false})
			if err != nil {
				return results, plan, newAPIError(500, "ND_E_INTERNAL", "写入迁移历史失败", nil), nil
			}
		}
		start := time.Now()
		outcome := a.migrationExec(ctx, src.DB, src.Filtered, opts.DryRun)
		dur := time.Since(start).Milliseconds()
		if outcome.Error != "" {
			line := outcome.Line
			errMsg := RedactString(outcome.Error)
			if len(errMsg) > 600 {
				errMsg = errMsg[:600]
			}
			me := &MigrationError{
				Code: "sql_error", Migration: item.Name, DBKey: item.DBKey, Line: line, Statement: truncateSummary(outcome.Statement, 200),
				Message: errMsg, Engine: item.Engine, RolledBack: true, Transactional: !(realMySQL && item.HasDDL), DryRun: opts.DryRun,
				Reason: "sql_error",
			}
			item.Error = me
			if opts.DryRun {
				item.State = "dry_run_failed"
				results = append(results, MigrationResult{Name: item.Name, DBKey: item.DBKey, Status: "dry_run_failed", Error: errMsg, Line: line, Statements: outcome.Statements, DurationMs: dur, Engine: item.Engine, DryRun: true, SHA256: item.SHA256, Reason: "sql_error"})
			} else {
				item.State = "failed"
				detail := map[string]any{"engine": item.Engine, "error": me}
				a.finishMigrationRun(ctx, runID, migStatusFailed, fmt.Sprintf("line %d: %s", line, errMsg), line, dur, outcome.Statements, detail)
				results = append(results, MigrationResult{Name: item.Name, DBKey: item.DBKey, Status: "failed", Error: errMsg, Line: line, Statements: outcome.Statements, DurationMs: dur, Engine: item.Engine, SHA256: item.SHA256, Reason: "sql_error"})
			}
			failed = true
			plan.Summary.Failed++
			details := map[string]any{
				"failedMigration": map[string]any{
					"name": item.Name, "dbKey": item.DBKey, "line": line, "statement": truncateSummary(outcome.Statement, 200),
					"error": errMsg, "code": "sql_error", "reason": "sql_error", "engine": item.Engine,
					"rolledBack": true, "transactionalDdl": me.Transactional, "dryRun": opts.DryRun,
					"mysqlDdlAutoCommit": realMySQL && item.HasDDL,
				},
				"dataRecoveryAvailable": !opts.DryRun, "dryRun": opts.DryRun,
			}
			if opts.DryRun {
				msg := fmt.Sprintf("迁移 dry-run 失败（%s 第 %d 行）：%s", item.Name, line, errMsg)
				results = markRemainingNotRun(sources, plan, i, results)
				return results, plan, newAPIError(422, "ND_E_MIGRATION_FAILED", msg, details), details
			}
			msg := fmt.Sprintf("迁移失败（%s 第 %d 行）：%s", item.Name, line, errMsg)
			if realMySQL && item.HasDDL {
				msg += "（注意：MySQL 的 DDL 会自动提交，DDL 无法随事务回滚，可通过 recover 恢复数据）"
			}
			remaining := namesOfPendingAfter(sources, i)
			if len(remaining) > 0 {
				details["notExecuted"] = remaining
			}
			results = markRemainingNotRun(sources, plan, i, results)
			return results, plan, newAPIError(422, "ND_E_MIGRATION_FAILED", msg, details), details
		}
		// success
		nStmts := outcome.Statements
		if nStmts == 0 {
			nStmts = item.Statements
		}
		if opts.DryRun {
			item.State = "dry_run_ok"
			results = append(results, MigrationResult{Name: item.Name, DBKey: item.DBKey, Status: "dry_run_ok", Line: 0, Statements: nStmts, DurationMs: dur, Engine: item.Engine, DryRun: true, SHA256: item.SHA256, Reason: "rolled_back"})
			plan.Warnings = append(plan.Warnings, fmt.Sprintf("dry-run：迁移 %s 已在事务中执行并回滚，未提交任何变更", item.Name))
			continue
		}
		a.finishMigrationRun(ctx, runID, migStatusApplied, "", 0, dur, nStmts, map[string]any{"engine": item.Engine, "statements": nStmts, "dryRun": false})
		item.State = "applied"
		item.AppliedAt = nowISO()
		item.AppliedVersion = opts.Version
		results = append(results, MigrationResult{Name: item.Name, DBKey: item.DBKey, Status: "applied", Statements: nStmts, DurationMs: dur, Engine: item.Engine, SHA256: item.SHA256})
	}
	if !opts.DryRun {
		// refresh counts after pass
		plan.Summary = recomputePlanSummary(plan, sources)
		a.writeMigrationManifest(ctx, app)
	} else {
		plan.Summary = recomputePlanSummary(plan, sources)
	}
	plan.OK = !failed && plan.Summary.Conflict == 0 && plan.Summary.Blocked == 0 && plan.Summary.Failed == 0
	return results, plan, nil, nil
}

// markRemainingNotRun marks pending migrations after fromIdx as not_run after a failure.
func markRemainingNotRun(sources []*migrationSource, plan *MigrationPlan, fromIdx int, results []MigrationResult) []MigrationResult {
	for j := fromIdx + 1; j < len(sources); j++ {
		if plan.Items[j].State == "pending" {
			plan.Items[j].State = "not_run"
			plan.Items[j].Reason = "previous_migration_failed"
			results = append(results, MigrationResult{Name: plan.Items[j].Name, DBKey: plan.Items[j].DBKey, Status: "not_executed", Reason: "previous_migration_failed", SHA256: plan.Items[j].SHA256, Engine: plan.Items[j].Engine})
		}
	}
	plan.Summary = recomputePlanSummary(plan, sources)
	plan.OK = false
	return results
}

func namesOfPendingAfter(sources []*migrationSource, idx int) []string {
	var out []string
	for j := idx + 1; j < len(sources); j++ {
		if sources[j].Item.State == "pending" {
			out = append(out, sources[j].Item.Name)
		}
	}
	return out
}

func recomputePlanSummary(plan *MigrationPlan, sources []*migrationSource) MigrationSummary {
	var s MigrationSummary
	s.Total = len(plan.Items)
	for i := range plan.Items {
		it := &plan.Items[i]
		if i < len(sources) && sources[i] != nil {
			// keep in sync (same index by construction)
		}
		switch it.State {
		case "pending":
			s.Pending++
		case "applied":
			s.Applied++
		case "blocked":
			s.Blocked++
		case "conflict":
			s.Conflict++
		case "failed", "dry_run_failed":
			s.Failed++
		case "dry_run_ok":
			s.DryRunOK++
		case "dry_run_skipped":
			s.DryRunSkipped++
		case "not_run":
			s.NotRun++
		}
		s.Statements += it.Statements
		if it.HasDDL {
			s.DDL++
		}
		for _, im := range it.Impact {
			if im.Kind == "insert" || im.Kind == "update" || im.Kind == "delete" {
				s.DML++
			}
		}
	}
	s.Applied_ = s.Applied
	return s
}

func planResultsFromItems(plan *MigrationPlan) []MigrationResult {
	out := []MigrationResult{}
	for _, it := range plan.Items {
		st := it.State
		switch st {
		case "applied":
			st = "skipped"
		}
		reason := it.Reason
		if it.State == "applied" {
			reason = "already_applied"
		}
		var errStr string
		if it.Error != nil {
			errStr = it.Error.Message
		}
		out = append(out, MigrationResult{Name: it.Name, DBKey: it.DBKey, Status: st, Reason: reason, Error: errStr, SHA256: it.SHA256, Engine: it.Engine, Statements: it.Statements})
	}
	return out
}

// runBundleMigrations is the deploy-time entry point. It replaces the legacy
// loop in engine.go with the transactional runner.
func (a *App) runBundleMigrations(ctx context.Context, app *AppModel, bundle *bundlefmt.Bundle, version int) ([]MigrationResult, *apiError, map[string]any) {
	if len(bundle.Migrations) == 0 {
		return []MigrationResult{}, nil, nil
	}
	results, _, apiErr, details := a.executeBundleMigrations(ctx, app, bundle, migrationRunOptions{
		Version: version, ReleaseDir: a.releaseDir(app, version), Bundle: bundle,
	})
	if apiErr != nil {
		return results, apiErr, details
	}
	return results, nil, nil
}

// planReleaseMigrations builds a plan/dry-run for an existing release version.
func (a *App) planReleaseMigrations(ctx context.Context, app *AppModel, version int, dryRun, planOnly bool) ([]MigrationResult, *MigrationPlan, *apiError, map[string]any) {
	if version <= 0 {
		version = app.CurrentVersion
	}
	if version <= 0 {
		return nil, nil, newAPIError(400, "ND_E_VALIDATION", "应用尚未发布任何版本，无法生成迁移计划", nil), nil
	}
	rel, err := a.getRelease(ctx, app.ID, version)
	if err != nil {
		return nil, nil, newAPIError(500, "ND_E_INTERNAL", "查询版本失败", nil), nil
	}
	if rel == nil {
		return nil, nil, newAPIError(404, "ND_E_VERSION_NOT_FOUND", fmt.Sprintf("版本 v%d 不存在", version), map[string]any{"version": version}), nil
	}
	// Reject a plan request while the app is being deployed/recovered? Read-only planning only reads; safe.
	releaseDir := rel.Path
	if releaseDir == "" || !dirExists(releaseDir) {
		releaseDir = a.releaseDir(app, version)
	}
	return a.executeBundleMigrations(ctx, app, &rel.Bundle, migrationRunOptions{
		Version: version, ReleaseDir: releaseDir, Bundle: &rel.Bundle, DryRun: dryRun, PlanOnly: planOnly,
	})
}

func dirExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

// migrationHistoryView returns history rows for API responses.
func (a *App) migrationHistoryView(ctx context.Context, appID string, limit int, includePlan bool, app *AppModel) (map[string]any, error) {
	rows, err := a.listMigrationHistory(ctx, appID, limit)
	if err != nil {
		return nil, err
	}
	out := map[string]any{"items": rows, "total": len(rows)}
	if includePlan && app != nil && app.CurrentVersion > 0 {
		_, plan, _, _ := a.planReleaseMigrations(ctx, app, app.CurrentVersion, false, true)
		if plan != nil {
			out["plan"] = plan
		}
	}
	return out, nil
}
