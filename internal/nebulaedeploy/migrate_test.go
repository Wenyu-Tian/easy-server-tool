package nebulaedeploy

import (
	"strings"
	"testing"
)

func TestSplitSQLStatementsLines(t *testing.T) {
	sql := "-- header comment\nCREATE TABLE a (id INT);\n\nINSERT INTO a VALUES (1);\nINSERT INTO a\n  VALUES (2);\n"
	stmts := splitSQLStatements(sql)
	if len(stmts) != 3 {
		t.Fatalf("expected 3 statements, got %d: %+v", len(stmts), stmts)
	}
	if stmts[0].Line != 2 || stmts[1].Line != 4 || stmts[2].Line != 5 {
		t.Fatalf("unexpected start lines: %d %d %d", stmts[0].Line, stmts[1].Line, stmts[2].Line)
	}
	if !strings.Contains(stmts[0].Text, "CREATE TABLE") {
		t.Fatalf("statement text wrong: %q", stmts[0].Text)
	}
}

func TestSplitSQLStatementsQuotesAndComments(t *testing.T) {
	sql := "INSERT INTO t VALUES ('a;b', 'it''s;ok', \"c;d\");\n/* ; comment */\nSELECT 1;\n"
	stmts := splitSQLStatements(sql)
	if len(stmts) != 2 {
		t.Fatalf("expected 2 statements, got %d: %+v", len(stmts), stmts)
	}
	if stmts[1].Line != 3 {
		t.Fatalf("SELECT line should be 3, got %d", stmts[1].Line)
	}
}

func TestSplitSQLDollarQuote(t *testing.T) {
	sql := "CREATE FUNCTION f() RETURNS int AS $$\nBEGIN\n  RETURN 1;\nEND;\n$$ LANGUAGE plpgsql;\nSELECT 2;\n"
	stmts := splitSQLStatements(sql)
	if len(stmts) != 2 {
		t.Fatalf("expected 2 statements, got %d: %+v", len(stmts), stmts)
	}
	if stmts[1].Line != 6 {
		t.Fatalf("SELECT line should be 6, got %d", stmts[1].Line)
	}
}

func TestPrepareMigrationSQLStripsTxControlKeepingLines(t *testing.T) {
	sql := "BEGIN;\nINSERT INTO t VALUES (1);\nCOMMIT;\nSELECT 1;\n"
	filtered, exec, stripped := prepareMigrationSQL(sql, splitSQLStatements(sql))
	if stripped != 2 {
		t.Fatalf("expected 2 tx-control statements stripped, got %d", stripped)
	}
	if len(exec) != 2 {
		t.Fatalf("expected 2 executable statements, got %d: %+v", len(exec), exec)
	}
	if exec[0].Line != 2 || exec[1].Line != 4 {
		t.Fatalf("line numbers must be preserved, got %d %d", exec[0].Line, exec[1].Line)
	}
	if strings.Count(filtered, "\n") != strings.Count(sql, "\n") {
		t.Fatalf("filtered SQL must keep the same number of lines")
	}
}

func TestClassifyMigrationSQL(t *testing.T) {
	sql := "CREATE TABLE items (id INT);\nALTER TABLE items ADD COLUMN note TEXT;\nINSERT INTO items VALUES (1);\nUPDATE items SET note='x';\nDELETE FROM items WHERE id=2;\nDROP TABLE items;\n"
	stmts := splitSQLStatements(sql)
	impact, hasDDL, ddl, dml := analyzeMigrationSQL(stmts)
	if !hasDDL || ddl != 3 || dml != 3 {
		t.Fatalf("unexpected counts ddl=%d dml=%d hasDDL=%v", ddl, dml, hasDDL)
	}
	if len(impact) != 6 || impact[0].Kind != "create_table" || impact[0].Table != "items" || impact[0].Line != 1 {
		t.Fatalf("unexpected impact: %+v", impact)
	}
	if impact[1].Kind != "alter_table" || impact[1].Line != 2 {
		t.Fatalf("unexpected alter impact: %+v", impact[1])
	}
	if impact[4].Kind != "delete" || impact[5].Kind != "drop_table" {
		t.Fatalf("unexpected impact tail: %+v", impact[3:])
	}
}

func TestParsePsqlMigrationError(t *testing.T) {
	stderr := "psql:<stdin>:4: ERROR:  relation \"nosuch\" does not exist\nLINE 1: INSERT INTO nosuch VALUES (1);\n                    ^\n"
	line, msg := parsePsqlMigrationError(stderr, 0)
	if line != 4 {
		t.Fatalf("expected line 4, got %d (%s)", line, msg)
	}
	if !strings.Contains(msg, "nosuch") {
		t.Fatalf("unexpected message: %q", msg)
	}
	// dry-run prepends "BEGIN;" -> offset 1
	line2, _ := parsePsqlMigrationError(stderr, 1)
	if line2 != 3 {
		t.Fatalf("expected offset line 3, got %d", line2)
	}
}

func TestParseMySQLMigrationError(t *testing.T) {
	stderr := "ERROR 1146 (42S02) at line 4: Table 'nd_mig_probe.nosuch' doesn't exist\n"
	line, msg := parseMySQLMigrationError(stderr, 1)
	if line != 3 {
		t.Fatalf("expected line 3, got %d", line)
	}
	if !strings.Contains(msg, "1146") || !strings.Contains(msg, "nosuch") {
		t.Fatalf("unexpected message: %q", msg)
	}
}

func TestBuildMigrationScripts(t *testing.T) {
	script, args, offset := buildPostgresMigrationScript("SELECT 1;", false)
	if offset != 0 || script != "SELECT 1;" {
		t.Fatalf("pg apply script wrong: %q offset=%d", script, offset)
	}
	found := false
	for _, a := range args {
		if a == "-1" {
			found = true
		}
	}
	if !found {
		t.Fatalf("pg apply must use -1 single transaction: %v", args)
	}
	script, _, offset = buildPostgresMigrationScript("SELECT 1;", true)
	if offset != 1 || !strings.HasPrefix(script, "BEGIN;\n") || !strings.HasSuffix(script, "\nROLLBACK;\n") {
		t.Fatalf("pg dry-run script wrong: %q offset=%d", script, offset)
	}
	script, offset = buildMySQLMigrationScript("SELECT 1;", false)
	if offset != 1 || !strings.HasPrefix(script, "START TRANSACTION;\n") || !strings.HasSuffix(script, "\nCOMMIT;\n") {
		t.Fatalf("mysql apply script wrong: %q", script)
	}
	script, _ = buildMySQLMigrationScript("SELECT 1;", true)
	if !strings.HasSuffix(script, "\nROLLBACK;\n") {
		t.Fatalf("mysql dry-run script wrong: %q", script)
	}
}
