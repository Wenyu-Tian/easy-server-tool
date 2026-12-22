package nebulaedeploy

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// migrationExecOutcome is the low-level result of executing one migration
// script through a database driver with the per-migration transaction wrapper.
type migrationExecOutcome struct {
	Line          int
	Statement     string
	Statements    int
	Error         string
	RolledBack    bool
	Transactional bool
}

/* ---------------- fake (sqlite) driver ---------------- */

// RunMigration executes a migration against the sqlite-backed fake database in
// its own transaction. Dry-run rolls the transaction back instead of committing.
func (f *fakeDBDriver) RunMigration(ctx context.Context, c *Database, password, sqlText string, dryRun bool) migrationExecOutcome {
	hd, err := f.open(c)
	if err != nil {
		return migrationExecOutcome{Error: RedactString(err.Error())}
	}
	defer hd.Close()
	// Make sure the database file is initialized.
	if _, err := hd.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS nd_fake_meta(k TEXT PRIMARY KEY, v TEXT NOT NULL)`); err != nil {
		return migrationExecOutcome{Error: RedactString(err.Error())}
	}
	stmts := splitSQLStatements(sqlText)
	tx, err := hd.BeginTx(ctx, nil)
	if err != nil {
		return migrationExecOutcome{Error: RedactString(err.Error())}
	}
	executed := 0
	for _, st := range stmts {
		clean := stripSQLComments(st.Text)
		if strings.TrimSpace(clean) == "" {
			continue
		}
		if _, err := tx.ExecContext(ctx, st.Text); err != nil {
			_ = tx.Rollback()
			return migrationExecOutcome{
				Line: st.Line, Statement: truncateSummary(st.Text, 200), Statements: executed,
				Error: RedactString(err.Error()), RolledBack: true, Transactional: true,
			}
		}
		executed++
	}
	if dryRun {
		if err := tx.Rollback(); err != nil && !errors.Is(err, context.Canceled) {
			return migrationExecOutcome{Statements: executed, Error: "回滚事务失败：" + RedactString(err.Error()), Transactional: true}
		}
		return migrationExecOutcome{Statements: executed, RolledBack: true, Transactional: true}
	}
	if err := tx.Commit(); err != nil {
		_ = tx.Rollback()
		return migrationExecOutcome{Statements: executed, Error: RedactString(err.Error()), RolledBack: true, Transactional: true}
	}
	return migrationExecOutcome{Statements: executed, Transactional: true}
}

/* ---------------- docker (postgres / mysql) driver ---------------- */

var (
	rePsqlErrLine = regexp.MustCompile(`(?m)psql:[^:]*:(\d+):\s*(?:ERROR|FATAL):\s*(.*)`)
	rePsqlErrAny  = regexp.MustCompile(`(?mi)(?:ERROR|FATAL):\s*(.*)`)
	reMySQLLine   = regexp.MustCompile(`(?m)ERROR\s+(\d+)\s+\(([^)]+)\)\s+at\s+line\s+(\d+):\s*(.*)`)
)

// parsePsqlMigrationError extracts the failing line and message from psql output.
func parsePsqlMigrationError(stderr string, lineOffset int) (line int, msg string) {
	if m := rePsqlErrLine.FindStringSubmatch(stderr); m != nil {
		if n, err := strconv.Atoi(m[1]); err == nil {
			line = n - lineOffset
			if line < 1 {
				line = 1
			}
		}
		msg = strings.TrimSpace(m[2])
	} else if m := rePsqlErrAny.FindStringSubmatch(stderr); m != nil {
		msg = strings.TrimSpace(m[1])
	}
	if msg == "" {
		msg = strings.TrimSpace(stderr)
	}
	if len(msg) > 600 {
		msg = msg[:600]
	}
	return line, RedactString(msg)
}

// parseMySQLMigrationError extracts the failing line and message from mysql CLI output.
func parseMySQLMigrationError(stderr string, lineOffset int) (line int, msg string) {
	if m := reMySQLLine.FindStringSubmatch(stderr); m != nil {
		if n, err := strconv.Atoi(m[3]); err == nil {
			line = n - lineOffset
			if line < 1 {
				line = 1
			}
		}
		msg = fmt.Sprintf("ERROR %s (%s): %s", m[1], m[2], strings.TrimSpace(m[4]))
	} else {
		msg = strings.TrimSpace(stderr)
	}
	if len(msg) > 600 {
		msg = msg[:600]
	}
	return line, RedactString(msg)
}

// buildPostgresMigrationScript returns the script text and psql args for apply
// (single transaction via -1) or dry-run (explicit BEGIN ... ROLLBACK).
func buildPostgresMigrationScript(sqlText string, dryRun bool) (script string, args []string, lineOffset int) {
	containerArgs := []string{"exec", "-i"}
	_ = containerArgs
	if dryRun {
		script = "BEGIN;\n" + sqlText + "\nROLLBACK;\n"
		return script, []string{"-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", "-"}, 1
	}
	return sqlText, []string{"-X", "-q", "-v", "ON_ERROR_STOP=1", "-1", "-f", "-"}, 0
}

// buildMySQLMigrationScript returns the script text for apply (START TRANSACTION
// ... COMMIT) or dry-run (START TRANSACTION ... ROLLBACK).
func buildMySQLMigrationScript(sqlText string, dryRun bool) (script string, lineOffset int) {
	if dryRun {
		return "START TRANSACTION;\n" + sqlText + "\nROLLBACK;\n", 1
	}
	return "START TRANSACTION;\n" + sqlText + "\nCOMMIT;\n", 1
}

// RunMigration executes a migration against a containerized PostgreSQL/MySQL.
func (d *dockerDBDriver) RunMigration(ctx context.Context, c *Database, password, sqlText string, dryRun bool) migrationExecOutcome {
	if d.dbBinary() == "" {
		return migrationExecOutcome{Error: "未检测到 Docker/Podman"}
	}
	nStmts := 0
	for _, st := range splitSQLStatements(sqlText) {
		if strings.TrimSpace(stripSQLComments(st.Text)) != "" {
			nStmts++
		}
	}
	if c.Engine == "postgres" {
		script, psqlArgs, offset := buildPostgresMigrationScript(sqlText, dryRun)
		args := append([]string{"exec", "-i", c.Container, "psql", "-U", c.Username, "-d", c.DBName}, psqlArgs...)
		out, errb, err := d.run(ctx, 5*time.Minute, []byte(script), args...)
		if err != nil {
			line, msg := parsePsqlMigrationError(errb, offset)
			if msg == "" {
				line, msg = parsePsqlMigrationError(out, offset)
			}
			return migrationExecOutcome{Line: line, Statement: stmtAtLine(sqlText, line), Statements: nStmts, Error: msg, RolledBack: true, Transactional: true}
		}
		return migrationExecOutcome{Statements: nStmts, RolledBack: dryRun, Transactional: true}
	}
	// mysql
	script, offset := buildMySQLMigrationScript(sqlText, dryRun)
	args := []string{"exec", "-i", "-e", "MYSQL_PWD=" + password, c.Container, "mysql", "-u", c.Username, "--default-character-set=utf8mb4", c.DBName}
	out, errb, err := d.run(ctx, 5*time.Minute, []byte(script), args...)
	if err != nil {
		line, msg := parseMySQLMigrationError(errb, offset)
		if msg == "" {
			line, msg = parseMySQLMigrationError(out, offset)
		}
		return migrationExecOutcome{Line: line, Statement: stmtAtLine(sqlText, line), Statements: nStmts, Error: msg, RolledBack: true, Transactional: false}
	}
	return migrationExecOutcome{Statements: nStmts, RolledBack: dryRun, Transactional: false}
}

// stmtAtLine returns the statement starting at or containing the given line.
func stmtAtLine(sqlText string, line int) string {
	if line <= 0 {
		return ""
	}
	for _, st := range splitSQLStatements(sqlText) {
		if st.Line <= line {
			endLine := st.Line + strings.Count(st.Text, "\n")
			if line <= endLine {
				return truncateSummary(st.Text, 200)
			}
		}
	}
	return ""
}
