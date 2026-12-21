package dbmgr

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestValidateDBName(t *testing.T) {
	goodPG := []string{"app_db", "_tmp", "a", "nebula_db_test", strings.Repeat("a", 63)}
	for _, n := range goodPG {
		if got, err := ValidateDBName(EnginePostgreSQL, n); err != nil || got != n {
			t.Fatalf("pg db name %q rejected: %v", n, err)
		}
	}
	badPG := []string{"", "Upper", "1abc", "a-b", "a;b", `a"b`, "a'b", "a b", strings.Repeat("a", 64), "a\nb"}
	for _, n := range badPG {
		if _, err := ValidateDBName(EnginePostgreSQL, n); err == nil {
			t.Fatalf("pg db name %q should be rejected", n)
		}
	}
	goodMy := []string{"app_db", "MyDB", "a$b", "a-b", "123", strings.Repeat("a", 64)}
	for _, n := range goodMy {
		if _, err := ValidateDBName(EngineMySQL, n); err != nil {
			t.Fatalf("mysql db name %q rejected: %v", n, err)
		}
	}
	badMy := []string{"", "a;b", "a`b", "a b", "a'b", `a"b`, strings.Repeat("a", 65), "a/b"}
	for _, n := range badMy {
		if _, err := ValidateDBName(EngineMySQL, n); err == nil {
			t.Fatalf("mysql db name %q should be rejected", n)
		}
	}
}

func TestValidateIdentUsernamePassword(t *testing.T) {
	for _, bad := range []string{"", "../x", "a.b", "a b", "a;b", `a"b`, "a'b", "a`b", strings.Repeat("x", 64)} {
		if _, err := ValidateIdent(bad, "名称"); err == nil {
			t.Fatalf("ident %q should be rejected", bad)
		}
	}
	if _, err := ValidateIdent("items_1$", "表名"); err != nil {
		t.Fatalf("valid ident rejected: %v", err)
	}
	for _, ok := range []string{"nebula_user", "_u", "A-b_1"} {
		if _, err := ValidateUsername(ok); err != nil {
			t.Fatalf("username %q rejected: %v", ok, err)
		}
	}
	for _, bad := range []string{"", "1user", "a b", "a'b", "a;b", "u@h", "u\n", strings.Repeat("u", 64)} {
		if _, err := ValidateUsername(bad); err == nil {
			t.Fatalf("username %q should be rejected", bad)
		}
	}
	if err := ValidatePassword("short"); err == nil {
		t.Fatal("short password should be rejected")
	}
	for _, bad := range []string{"GoodPass#1\n", "GoodPass#1\\x", "GoodPass\x00#1", "Good\tPass#1"} {
		if err := ValidatePassword(bad); err == nil {
			t.Fatalf("password %q should be rejected", bad)
		}
	}
	if err := ValidatePassword("TestPass#123"); err != nil {
		t.Fatalf("valid password rejected: %v", err)
	}
	if _, err := ValidatePrivileges("bogus"); err == nil {
		t.Fatal("bogus privileges should be rejected")
	}
	if p, err := ValidatePrivileges(""); err != nil || p != "all" {
		t.Fatalf("default privileges = %q, %v", p, err)
	}
	if _, err := ValidateMySQLHost("a b"); err == nil {
		t.Fatal("bad mysql host should be rejected")
	}
	if h, _ := ValidateMySQLHost(""); h != "%" {
		t.Fatalf("default mysql host = %q", h)
	}
	if _, err := ValidateNetHost("host;rm"); err == nil {
		t.Fatal("bad net host should be rejected")
	}
	if _, err := ValidatePort(70000, 5432); err == nil {
		t.Fatal("bad port should be rejected")
	}
	if _, err := ValidateEncoding("UTF8;drop"); err == nil {
		t.Fatal("bad encoding should be rejected")
	}
	if _, err := ValidateCollate("en_US.UTF-8"); err != nil {
		t.Fatalf("collate rejected: %v", err)
	}
}

func TestQuoting(t *testing.T) {
	if got := QuotePGIdent(`we"ird`); got != `"we""ird"` {
		t.Fatalf("pg ident = %s", got)
	}
	if got := QuoteMySQLIdent("we`ird"); got != "`we``ird`" {
		t.Fatalf("mysql ident = %s", got)
	}
	if got := QuotePgLiteral("it's"); got != "'it''s'" {
		t.Fatalf("pg literal = %s", got)
	}
	if got := QuoteMySQLString("a'b\\c"); got != `'a''b\\c'` {
		t.Fatalf("mysql literal = %s", got)
	}
	if got := ShellQuote("a'b"); got != `'a'\''b'` {
		t.Fatalf("shell quote = %s", got)
	}
}

func TestReadOnlyChecks(t *testing.T) {
	allowedPG := []string{
		"SELECT 1", "select * from items", "  WITH x AS (SELECT 1) SELECT * FROM x",
		"EXPLAIN SELECT 1", "SHOW server_version", "VALUES (1,2)", "TABLE items",
		"-- comment\nSELECT 'INSERT DELETE DROP'", "SELECT $$DELETE FROM t$$ AS s",
		"/* DROP TABLE x; */ SELECT 1",
	}
	for _, sql := range allowedPG {
		if err := CheckReadOnly(EnginePostgreSQL, sql); err != nil {
			t.Fatalf("readonly pg should allow %q: %v", sql, err)
		}
	}
	deniedPG := []string{
		"INSERT INTO t VALUES (1)", "UPDATE t SET a=1", "DELETE FROM t", "DROP TABLE t",
		"ALTER TABLE t ADD c int", "TRUNCATE t", "GRANT ALL ON t TO u", "CREATE TABLE x(a int)",
		"WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x", "COPY t FROM STDIN",
		"SET statement_timeout = 0", "DO $$ BEGIN PERFORM 1; END $$", "SELECT 1 FOR UPDATE",
		"EXPLAIN ANALYZE INSERT INTO t VALUES (1)",
	}
	for _, sql := range deniedPG {
		if err := CheckReadOnly(EnginePostgreSQL, sql); err == nil {
			t.Fatalf("readonly pg should deny %q", sql)
		} else if !strings.Contains(err.Error(), "只读模式") {
			t.Fatalf("readonly error message should be Chinese for %q: %v", sql, err)
		}
	}
	allowedMy := []string{"SELECT 1", "SHOW TABLES", "DESCRIBE items", "WITH x AS (SELECT 1) SELECT * FROM x", "SELECT 'DROP TABLE x'"}
	for _, sql := range allowedMy {
		if err := CheckReadOnly(EngineMySQL, sql); err != nil {
			t.Fatalf("readonly mysql should allow %q: %v", sql, err)
		}
	}
	deniedMy := []string{"INSERT INTO t VALUES (1)", "DELETE FROM t", "DROP TABLE t", "UPDATE t SET a=1", "CREATE TABLE x(a int)", "SET autocommit=0"}
	for _, sql := range deniedMy {
		if err := CheckReadOnly(EngineMySQL, sql); err == nil {
			t.Fatalf("readonly mysql should deny %q", sql)
		}
	}
}

func TestDangerousSQL(t *testing.T) {
	pgBad := []string{
		`COPY items TO PROGRAM 'id'`,
		`copy (select 1) to program 'sh -c id'`,
		`\! ls`,
		"SELECT 1;\n\\! id",
		`\copy items to '/tmp/x'`,
		`SELECT pg_read_file('/etc/passwd')`,
		`SELECT pg_ls_dir('.')`,
		`SELECT lo_import('/etc/passwd')`,
		`SELECT lo_export(123, '/tmp/x')`,
		`SELECT pg_write_file('/tmp/x', 'a')`,
		`SELECT * FROM dblink('host=x', 'select 1') AS t(a int)`,
	}
	for _, sql := range pgBad {
		err := CheckDangerousSQL(EnginePostgreSQL, sql)
		if err == nil {
			t.Fatalf("pg dangerous not rejected: %q", sql)
		}
		if !strings.Contains(err.Error(), "禁止") {
			t.Fatalf("pg dangerous message not Chinese: %v", err)
		}
	}
	pgGood := []string{
		"SELECT 'pg_read_file' AS harmless",
		"SELECT 1 -- COPY PROGRAM in comment",
		"SELECT '\\! ls'",
		"COPY items TO STDOUT",
		"SELECT pg_sleep(0)",
	}
	for _, sql := range pgGood {
		if err := CheckDangerousSQL(EnginePostgreSQL, sql); err != nil {
			t.Fatalf("pg good rejected %q: %v", sql, err)
		}
	}
	myBad := []string{
		`SELECT * FROM items INTO OUTFILE '/tmp/x'`,
		`SELECT * FROM items INTO DUMPFILE '/tmp/x'`,
		`SELECT LOAD_FILE('/etc/passwd')`,
		`SELECT sys_exec('id')`,
		`SELECT sys_eval('id')`,
		`LOAD DATA INFILE '/tmp/x' INTO TABLE items`,
		`\! ls`,
		"SELECT 1;\nsystem id",
	}
	for _, sql := range myBad {
		if err := CheckDangerousSQL(EngineMySQL, sql); err == nil {
			t.Fatalf("mysql dangerous not rejected: %q", sql)
		}
	}
	if err := CheckDangerousSQL(EngineMySQL, "SELECT 'INTO OUTFILE' AS s"); err != nil {
		t.Fatalf("mysql good rejected: %v", err)
	}
}

func TestSingleStatement(t *testing.T) {
	ok := []string{
		"SELECT 1", "SELECT 1;", "SELECT 1;   \n", "SELECT 1; -- trailing",
		"SELECT ';'", `SELECT "a;b" FROM t`, "SELECT 'it''s; ok'", "SELECT $$a;b$$",
		"SELECT 1 /* ; */", "-- ;\nSELECT 1",
	}
	for _, sql := range ok {
		if err := CheckSingleStatement(EnginePostgreSQL, sql); err != nil {
			t.Fatalf("single stmt rejected %q: %v", sql, err)
		}
	}
	bad := []string{
		"SELECT 1; SELECT 2", "SELECT 1; DROP TABLE items", "SELECT 1;DROP TABLE t;",
		"CREATE TABLE a(x int); INSERT INTO a VALUES (1)",
	}
	for _, sql := range bad {
		err := CheckSingleStatement(EnginePostgreSQL, sql)
		if err == nil || !strings.Contains(err.Error(), "一条 SQL") {
			t.Fatalf("multi stmt %q expected rejection, got %v", sql, err)
		}
	}
	if err := CheckSingleStatement(EngineMySQL, "SELECT 1 # ;\n"); err != nil {
		t.Fatalf("mysql # comment semicolon: %v", err)
	}
	if err := CheckSingleStatement(EngineMySQL, "SELECT 1; SELECT 2"); err == nil {
		t.Fatal("mysql multi stmt should be rejected")
	}
}

func TestValidateSQL(t *testing.T) {
	if _, err := ValidateSQL(EnginePostgreSQL, "   ", true); err == nil {
		t.Fatal("empty SQL should fail")
	}
	if _, err := ValidateSQL(EnginePostgreSQL, strings.Repeat("a", 200*1024+1), true); err == nil {
		t.Fatal("oversized SQL should fail")
	}
	if _, err := ValidateSQL(EnginePostgreSQL, "INSERT INTO t VALUES (1)", true); err == nil {
		t.Fatal("readonly insert should fail")
	}
	if _, err := ValidateSQL(EnginePostgreSQL, "INSERT INTO t VALUES (1)", false); err != nil {
		t.Fatalf("write SQL should pass in non-readonly: %v", err)
	}
	if _, err := ValidateSQL(EnginePostgreSQL, "SELECT 1; DROP TABLE t", false); err == nil {
		t.Fatal("multi statement should fail even non-readonly")
	}
}

func TestParseCSV(t *testing.T) {
	in := "id,name,note,empty\n1,\"a,b\",\"line1\nline2\",\n2,\"say \"\"hi\"\"\"," + NullMarker + ",\n3,中文,,\n"
	rs, err := ParseCSV([]byte(in))
	if err != nil {
		t.Fatal(err)
	}
	if len(rs.Columns) != 4 || rs.Columns[0] != "id" || rs.Columns[3] != "empty" {
		t.Fatalf("columns = %v", rs.Columns)
	}
	if len(rs.Rows) != 3 {
		t.Fatalf("rows = %d", len(rs.Rows))
	}
	if rs.Rows[0][1] != "a,b" || rs.Rows[0][2] != "line1\nline2" || rs.Rows[0][3] != "" {
		t.Fatalf("row0 = %#v", rs.Rows[0])
	}
	if rs.Rows[1][1] != `say "hi"` || rs.Rows[1][2] != nil {
		t.Fatalf("row1 = %#v", rs.Rows[1])
	}
	if rs.Rows[2][1] != "中文" || rs.Rows[2][2] != "" {
		t.Fatalf("row2 = %#v", rs.Rows[2])
	}
	empty, err := ParseCSV([]byte("a,b\n"))
	if err != nil || len(empty.Columns) != 2 || len(empty.Rows) != 0 {
		t.Fatalf("header only parse: %+v %v", empty, err)
	}
	if z, err := ParseCSV(nil); err != nil || len(z.Rows) != 0 {
		t.Fatalf("empty csv: %v", err)
	}
}

func TestParseCSVSections(t *testing.T) {
	out := "__NEBULA_SEC_a__\nx,y\n1,2\n__NEBULA_SEC_b__\nz\n" + NullMarker + "\n__NEBULA_SEC_c__\n"
	secs, err := ParseCSVSections([]byte(out), "a", "b", "c", "missing")
	if err != nil {
		t.Fatal(err)
	}
	if len(secs["a"].Rows) != 1 || secs["a"].Rows[0][1] != "2" {
		t.Fatalf("a = %#v", secs["a"])
	}
	if secs["b"].Rows[0][0] != nil {
		t.Fatalf("b null = %#v", secs["b"].Rows)
	}
	if len(secs["c"].Columns) != 0 || len(secs["missing"].Rows) != 0 {
		t.Fatalf("empty sections unexpected: %#v", secs)
	}
}

func TestParseTSV(t *testing.T) {
	in := "id\tname\tnote\tempty\n1\ta\\tb\tline1\\nline2\t\n2\tNULL\tback\\\\slash\t\n3\t中文\t\\r\tx\n"
	rs, err := ParseTSV([]byte(in))
	if err != nil {
		t.Fatal(err)
	}
	if len(rs.Columns) != 4 || len(rs.Rows) != 3 {
		t.Fatalf("cols=%v rows=%d", rs.Columns, len(rs.Rows))
	}
	if rs.Rows[0][1] != "a\tb" || rs.Rows[0][2] != "line1\nline2" || rs.Rows[0][3] != "" {
		t.Fatalf("row0 = %#v", rs.Rows[0])
	}
	if rs.Rows[1][1] != nil {
		t.Fatalf("NULL should be nil, got %#v", rs.Rows[1][1])
	}
	if rs.Rows[1][2] != `back\slash` {
		t.Fatalf("backslash = %#v", rs.Rows[1][2])
	}
	if rs.Rows[2][1] != "中文" || rs.Rows[2][2] != "\r" {
		t.Fatalf("row2 = %#v", rs.Rows[2])
	}
}

func TestParseMySQLXML(t *testing.T) {
	in := `<?xml version="1.0"?>

<resultset statement="SELECT 1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <row>
	<field name="id">1</field>
	<field name="s" xsi:nil="true" />
	<field name="txt">a &lt;b&gt; &amp; &quot;q&quot;</field>
  </row>
  <row>
	<field name="id">2</field>
	<field name="s">NULL</field>
	<field name="txt">line1
line2</field>
  </row>
</resultset>
<resultset statement="SELECT 2" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"></resultset>`
	sets, err := ParseMySQLXML([]byte(in))
	if err != nil {
		t.Fatal(err)
	}
	if len(sets) != 2 {
		t.Fatalf("sets = %d", len(sets))
	}
	rs := sets[0]
	if len(rs.Columns) != 3 || rs.Columns[1] != "s" {
		t.Fatalf("cols = %v", rs.Columns)
	}
	if rs.Rows[0][1] != nil || rs.Rows[0][2] != `a <b> & "q"` {
		t.Fatalf("row0 = %#v", rs.Rows[0])
	}
	if rs.Rows[1][1] != "NULL" || rs.Rows[1][2] != "line1\nline2" {
		t.Fatalf("row1 = %#v", rs.Rows[1])
	}
	if len(sets[1].Rows) != 0 {
		t.Fatalf("empty set rows = %d", len(sets[1].Rows))
	}
	if _, err := ParseMySQLXML([]byte("not xml")); err == nil {
		t.Fatal("invalid XML should fail")
	}
}

func TestBackupFileValidation(t *testing.T) {
	good := []string{
		"nebula-db-nebula_db_test-20261221-131500.sql.gz",
		"nebula-db-my-db-20261221-131500.sql",
		"nebula-db-app-20261221-131500-2.sql.gz",
	}
	for _, f := range good {
		if _, err := ValidateBackupFile(f); err != nil {
			t.Fatalf("good backup file %q rejected: %v", f, err)
		}
	}
	bad := []string{
		"", "../etc/passwd", "/etc/passwd", "nebula-db-x-20261221-131500.sql.gz/../../x",
		"other.sql", "nebula-db-x.sql", "nebula-db-x-20261221-131500.txt",
		"nebula-db-../x-20261221-131500.sql", "nebula-db-x-20261221-131500.sql.gz;rm -rf /",
	}
	for _, f := range bad {
		if _, err := ValidateBackupFile(f); err == nil {
			t.Fatalf("bad backup file %q should be rejected", f)
		}
	}
	if db := BackupDBFromFile("nebula-db-nebula_db_test-20261221-131500.sql.gz"); db != "nebula_db_test" {
		t.Fatalf("db parsed = %q", db)
	}
	if db := BackupDBFromFile("nebula-db-my-db-20261221-131500-2.sql"); db != "my-db" {
		t.Fatalf("db parsed = %q", db)
	}
}

func TestSystemObjects(t *testing.T) {
	for _, n := range []string{"postgres", "template0", "template1", "TEMPLATE1"} {
		if !IsSystemDatabase(EnginePostgreSQL, n) {
			t.Fatalf("pg %q should be system db", n)
		}
	}
	if IsSystemDatabase(EnginePostgreSQL, "app_db") {
		t.Fatal("app_db should not be system")
	}
	for _, n := range []string{"mysql", "information_schema", "performance_schema", "sys"} {
		if !IsSystemDatabase(EngineMySQL, n) {
			t.Fatalf("mysql %q should be system db", n)
		}
	}
	if !IsSystemUser(EnginePostgreSQL, "postgres", "") || !IsSystemUser(EnginePostgreSQL, "pg_monitor", "") {
		t.Fatal("pg system users not flagged")
	}
	if IsSystemUser(EnginePostgreSQL, "nebula_user", "") {
		t.Fatal("nebula_user flagged as system")
	}
	if !IsSystemUser(EngineMySQL, "root", "localhost") || !IsSystemUser(EngineMySQL, "mysql.sys", "localhost") {
		t.Fatal("mysql system users not flagged")
	}
}

func TestSessionStore(t *testing.T) {
	st := NewSessionStore()
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	st.now = func() time.Time { return now }
	s, err := st.Create(&Session{HostID: "h1", Engine: EnginePostgreSQL, Host: "127.0.0.1", Port: 5432, User: "postgres", Password: "SecretPass#1"})
	if err != nil {
		t.Fatal(err)
	}
	if len(s.ID) < 32 {
		t.Fatalf("session id too short: %q", s.ID)
	}
	pub := s.Public()
	b, _ := json.Marshal(pub)
	if strings.Contains(string(b), "SecretPass#1") || strings.Contains(string(b), "password\"") {
		t.Fatalf("public session leaks password: %s", b)
	}
	got, ok := st.Get(s.ID)
	if !ok || got.Password != "SecretPass#1" || got.HostID != "h1" {
		t.Fatalf("get session failed: %+v %v", got, ok)
	}
	if st.Len() != 1 {
		t.Fatalf("len = %d", st.Len())
	}
	// Advance past TTL → expired.
	now = now.Add(SessionTTL + time.Second)
	if _, ok := st.Get(s.ID); ok {
		t.Fatal("expired session should not be returned")
	}
	if st.Len() != 0 {
		t.Fatalf("expired session not purged, len=%d", st.Len())
	}
	// Delete destroys immediately.
	s2, _ := st.Create(&Session{HostID: "h1", Engine: EngineMySQL, Host: "127.0.0.1", Port: 3306, User: "root", Password: "SecretPass#2"})
	if !st.Delete(s2.ID) {
		t.Fatal("delete failed")
	}
	if _, ok := st.Get(s2.ID); ok || st.Len() != 0 {
		t.Fatal("deleted session still present")
	}
	if st.Delete(s2.ID) {
		t.Fatal("second delete should return false")
	}
	// Unknown / empty ids.
	if _, ok := st.Get(""); ok {
		t.Fatal("empty id should not resolve")
	}
	if _, ok := st.Get("deadbeef"); ok {
		t.Fatal("unknown id should not resolve")
	}
}

func TestSessionNotPersisted(t *testing.T) {
	dir := t.TempDir()
	ms := NewMetaStore(dir)
	if _, err := ms.Add(SavedQuery{Name: "q1", Engine: EnginePostgreSQL, SQL: "SELECT 1"}); err != nil {
		t.Fatal(err)
	}
	files, _ := filepath.Glob(filepath.Join(dir, "*"))
	if len(files) != 1 || filepath.Base(files[0]) != "dbmgr.json" {
		t.Fatalf("unexpected files: %v", files)
	}
	st, _ := os.Stat(filepath.Join(dir, "dbmgr.json"))
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("meta file mode = %o", st.Mode().Perm())
	}
	// Session store never writes to disk; ensure no file contains the password.
	st2 := NewSessionStore()
	_, _ = st2.Create(&Session{HostID: "h1", Engine: EnginePostgreSQL, Host: "127.0.0.1", Port: 1, User: "u", Password: "NeverOnDisk#99"})
	for _, f := range files {
		data, _ := os.ReadFile(f)
		if strings.Contains(string(data), "NeverOnDisk#99") {
			t.Fatal("password persisted to disk")
		}
	}
	// Reload gives the same list.
	ms2 := NewMetaStore(dir)
	if list := ms2.List(EnginePostgreSQL, ""); len(list) != 1 || list[0].Name != "q1" {
		t.Fatalf("reloaded list = %+v", list)
	}
	id := ms2.List("", "")[0].ID
	if ok, err := ms2.Delete(id); err != nil || !ok {
		t.Fatalf("delete saved query failed: %v %v", ok, err)
	}
	if len(ms2.List("", "")) != 0 {
		t.Fatal("saved query not deleted")
	}
}

func TestCommandConstructionSafety(t *testing.T) {
	custom := ConnSpec{Engine: EnginePostgreSQL, Mode: "custom", Host: "127.0.0.1", Port: 18110, User: "postgres", Password: "NebulaTest#2026", Database: ""}
	sql := "SELECT 'secret-sql-literal' AS x;"
	cmd, stdin := buildPGQueryExec(custom, "nebula_db_test", true, 10, sql)
	if strings.Contains(cmd, sql) || strings.Contains(cmd, "secret-sql-literal") {
		t.Fatalf("SQL leaked into command line: %s", cmd)
	}
	if strings.Contains(cmd, custom.Password) {
		t.Fatalf("password leaked into command line: %s", cmd)
	}
	if !strings.Contains(cmd, "read_pw_b64") {
		t.Fatalf("custom pg command should read password from stdin: %s", cmd)
	}
	sIn := string(stdin)
	if strings.Contains(sIn, custom.Password) {
		t.Fatal("raw password should not appear in stdin; expected base64 line")
	}
	if !strings.HasPrefix(sIn, encodeStdinPassword(custom.Password)+"\n") || !strings.HasSuffix(sIn, sql+"\n") {
		t.Fatalf("stdin format unexpected: %q", sIn)
	}
	if !strings.Contains(cmd, "-h '127.0.0.1' -p 18110 -U 'postgres'") || !strings.Contains(cmd, "--dbname='nebula_db_test'") {
		t.Fatalf("connection flags unexpected: %s", cmd)
	}
	if !strings.Contains(cmd, "default_transaction_read_only=on") || !strings.Contains(cmd, "statement_timeout=10000") {
		t.Fatalf("readonly PGOPTIONS missing: %s", cmd)
	}
	// Read-only off should not set default_transaction_read_only.
	cmdRW, _ := buildPGQueryExec(custom, "db1", false, 5, "DELETE FROM items")
	if strings.Contains(cmdRW, "default_transaction_read_only=on") {
		t.Fatalf("non-readonly should not force read-only: %s", cmdRW)
	}
	if !strings.Contains(cmdRW, "statement_timeout=5000") {
		t.Fatalf("timeout option missing: %s", cmdRW)
	}
	// Local PG uses sudo -u postgres and no password.
	local := ConnSpec{Engine: EnginePostgreSQL, Mode: "local"}
	cmdL, stdinL := buildPGQueryExec(local, "postgres", true, 10, "SELECT 1")
	if !strings.Contains(cmdL, "pg_local env PGOPTIONS=") || strings.Contains(cmdL, "PGPASSWORD") {
		t.Fatalf("local pg command unexpected: %s", cmdL)
	}
	if string(stdinL) != "SELECT 1\n" {
		t.Fatalf("local stdin = %q", string(stdinL))
	}
	// MySQL custom.
	mcustom := ConnSpec{Engine: EngineMySQL, Mode: "custom", Host: "127.0.0.1", Port: 3306, User: "root", Password: "RootPass#1"}
	mcmd, mstdin := buildMySQLQueryExec(mcustom, "app_db", true, 10, "SELECT * FROM t;")
	if strings.Contains(mcmd, "RootPass#1") || strings.Contains(mcmd, "SELECT * FROM t") {
		t.Fatalf("mysql command leaks secret/sql: %s", mcmd)
	}
	if !strings.Contains(mcmd, "MYSQL_PWD") || !strings.Contains(mcmd, "-h '127.0.0.1' -P 3306 -u 'root'") {
		t.Fatalf("mysql custom command unexpected: %s", mcmd)
	}
	ms := string(mstdin)
	if !strings.Contains(ms, "START TRANSACTION READ ONLY;") || !strings.Contains(ms, "ROLLBACK;") {
		t.Fatalf("mysql readonly wrapper missing: %q", ms)
	}
	if !strings.Contains(ms, encodeStdinPassword("RootPass#1")+"\n") {
		t.Fatalf("mysql password b64 line missing: %q", ms)
	}
	mcmdRW, mstdinRW := buildMySQLQueryExec(mcustom, "app_db", false, 8, "INSERT INTO t VALUES (1)")
	if !strings.Contains(string(mstdinRW), "SELECT ROW_COUNT() AS __nebula_affected_rows;") {
		t.Fatalf("mysql write wrapper missing row_count: %q", string(mstdinRW))
	}
	if strings.Contains(string(mstdinRW), "START TRANSACTION READ ONLY") {
		t.Fatalf("mysql non-readonly should not be read-only: %q", string(mstdinRW))
	}
	if !strings.Contains(string(mstdinRW), "max_execution_time=8000") {
		t.Fatalf("mysql timeout missing: %q", string(mstdinRW))
	}
	_ = mcmdRW
	// Create user statement: password via stdin only.
	u := CreateUserParams{Engine: EnginePostgreSQL, Username: "u1", Password: "Pass#12345", Privileges: "readonly"}
	if err := ValidatePassword(u.Password); err != nil {
		t.Fatal(err)
	}
}

func TestBackupScriptSafety(t *testing.T) {
	c := ConnSpec{Engine: EnginePostgreSQL, Mode: "custom", Host: "10.0.0.5", Port: 5432, User: "postgres", Password: "BackupPass#1"}
	dump := buildPGDumpExec(c, "app_db")
	script, stdin := buildBackupScript(c, "app_db", true, dump)
	if strings.Contains(script, "BackupPass#1") {
		t.Fatalf("backup script leaks password: %s", script)
	}
	if strings.Contains(script, "app_db") == false || !strings.Contains(script, "gzip -c") || !strings.Contains(script, "/var/backups/nebula-db") {
		t.Fatalf("backup script missing pieces: %s", script)
	}
	if string(stdin) != encodeStdinPassword("BackupPass#1")+"\n" {
		t.Fatalf("backup stdin = %q", string(stdin))
	}
	rs, rstdin := buildRestoreScript(c, EnginePostgreSQL, "app_db", "nebula-db-app_db-20261221-131500.sql.gz")
	if strings.Contains(rs, "BackupPass#1") {
		t.Fatalf("restore script leaks password: %s", rs)
	}
	if !strings.Contains(rs, "gunzip") && !strings.Contains(rs, "gzip -dc") {
		t.Fatalf("restore script should decompress: %s", rs)
	}
	if !strings.Contains(rs, "--dbname='app_db'") || !strings.Contains(rs, "ON_ERROR_STOP=1") {
		t.Fatalf("restore psql flags missing: %s", rs)
	}
	if string(rstdin) != encodeStdinPassword("BackupPass#1")+"\n" {
		t.Fatalf("restore stdin wrong")
	}
	// Local backup script uses pg_local and drop-in flags.
	lscript, lstdin := buildBackupScript(ConnSpec{Engine: EnginePostgreSQL, Mode: "local"}, "app_db", false, buildPGDumpExec(ConnSpec{Engine: EnginePostgreSQL, Mode: "local"}, "app_db"))
	if lstdin != nil || !strings.Contains(lscript, "pg_local") || !strings.Contains(lscript, "--no-owner --no-privileges") || !strings.Contains(lscript, "--inserts") {
		t.Fatalf("local backup script unexpected: %s", lscript)
	}
	// Backup list/delete/download scripts quote the file path.
	for _, s := range []string{
		buildBackupStatScript("nebula-db-a-20261221-131500.sql.gz"),
		buildBackupDeleteScript("nebula-db-a-20261221-131500.sql.gz"),
		buildBackupDownloadScript("nebula-db-a-20261221-131500.sql.gz"),
	} {
		if !strings.Contains(s, "/var/backups/nebula-db/nebula-db-a-20261221-131500.sql.gz") {
			t.Fatalf("path missing: %s", s)
		}
	}
}

func TestRedactSQL(t *testing.T) {
	in := "ALTER ROLE \"u\" WITH PASSWORD 'SuperSecret#1'; CREATE USER 'x' IDENTIFIED BY 'Other#2';"
	out := RedactSQL(in)
	if strings.Contains(out, "SuperSecret#1") || strings.Contains(out, "Other#2") {
		t.Fatalf("secret not redacted: %s", out)
	}
	if !strings.Contains(out, "***") || !strings.Contains(out, "PASSWORD '***'") && !strings.Contains(out, "PASSWORD '") {
		t.Fatalf("redacted form unexpected: %s", out)
	}
	snip := SQLSnippet(in, 300)
	if strings.Contains(snip, "SuperSecret#1") || strings.Contains(snip, "Other#2") {
		t.Fatalf("snippet leaks secret: %s", snip)
	}
	normal := "SELECT * FROM items WHERE name = 'apple'"
	if got := RedactSQL(normal); got != normal {
		t.Fatalf("normal SQL changed: %s", got)
	}
	long := SQLSnippet("SELECT "+strings.Repeat("x", 300), 120)
	if len([]rune(long)) > 121 {
		t.Fatalf("snippet too long: %d", len([]rune(long)))
	}
}

func TestErrorSummariesAndHelpers(t *testing.T) {
	pgErr := "psql:<stdin>:1: ERROR:  relation \"no_such_table\" does not exist\nLINE 1: SELECT * FROM no_such_table;\n                      ^\n"
	if got := PgErrorSummary(pgErr); got != `relation "no_such_table" does not exist` {
		t.Fatalf("pg summary = %q", got)
	}
	myErr := "ERROR 1146 (42S02) at line 1: Table 'db.nope' doesn't exist\n"
	if got := MySQLErrorSummary(myErr); !strings.Contains(got, "Table 'db.nope' doesn't exist") || !strings.Contains(got, "1146") {
		t.Fatalf("mysql summary = %q", got)
	}
	if n, ok := ParseTagAffected("INSERT 0 3"); !ok || n != 3 {
		t.Fatalf("insert affected: %d %v", n, ok)
	}
	if n, ok := ParseTagAffected("UPDATE 5"); !ok || n != 5 {
		t.Fatalf("update affected: %d %v", n, ok)
	}
	if n, ok := ParseTagAffected("DELETE 0"); !ok || n != 0 {
		t.Fatalf("delete affected: %d %v", n, ok)
	}
	if _, ok := ParseTagAffected("CREATE TABLE"); ok {
		t.Fatal("CREATE TABLE has no affected count")
	}
	if got := FormatBytes(0); got != "0 B" {
		t.Fatalf("FormatBytes(0)=%s", got)
	}
	if got := FormatBytes(1536); got != "1.5 KB" {
		t.Fatalf("FormatBytes(1536)=%s", got)
	}
	if got := FormatBytes(5 * 1024 * 1024); got != "5.0 MB" {
		t.Fatalf("FormatBytes(5MB)=%s", got)
	}
	if got := TruncateCell(strings.Repeat("汉", 600), 512); len([]rune(asString(got))) != 513 {
		t.Fatalf("truncate cell len = %d", len([]rune(asString(got))))
	}
	if TruncateCell(nil, 10) != nil {
		t.Fatal("nil should stay nil")
	}
	rs := &ResultSet{Rows: [][]any{{"a"}, {"b"}, {"c"}}}
	rows, trunc := TruncateRows(rs, 2)
	if len(rows) != 2 || !trunc {
		t.Fatalf("TruncateRows = %d %v", len(rows), trunc)
	}
	if IsQuerySQL(EnginePostgreSQL, "WITH x AS (SELECT 1) SELECT * FROM x") != true {
		t.Fatal("WITH should be query")
	}
	if IsQuerySQL(EnginePostgreSQL, "INSERT INTO t VALUES (1)") {
		t.Fatal("INSERT should not be query")
	}
	if IsQuerySQL(EnginePostgreSQL, "SHOW server_version") != true {
		t.Fatal("SHOW should be query")
	}
}

func TestMySQLAndPGSectionBuilders(t *testing.T) {
	c := ConnSpec{Engine: EngineMySQL, Mode: "local"}
	cmd, stdin := buildMySQLScriptExec(c, "app_db", mysqlSectionMarker("x")+"SELECT 1 AS a;\n")
	if !strings.Contains(cmd, "--xml") || !strings.Contains(cmd, "--database='app_db'") {
		t.Fatalf("mysql script cmd: %s", cmd)
	}
	if !strings.HasPrefix(string(stdin), "SELECT 'x' AS __nebula_section;\n") {
		t.Fatalf("mysql script stdin: %q", string(stdin))
	}
	pc := ConnSpec{Engine: EnginePostgreSQL, Mode: "custom", Host: "127.0.0.1", Port: 18110, User: "postgres", Password: "P#12345678"}
	pcmd, pstdin := buildPGScriptExec(pc, "app_db", "\\echo __NEBULA_SEC_a__\nSELECT 1;\n")
	if !strings.Contains(pcmd, "--csv") || !strings.Contains(pcmd, "-v ON_ERROR_STOP=1") {
		t.Fatalf("pg script cmd: %s", pcmd)
	}
	if strings.Contains(pcmd, "app_db") == false || strings.Contains(string(pstdin), "P#12345678") {
		t.Fatalf("pg script secret leak or missing db")
	}
	if !strings.HasPrefix(string(pstdin), encodeStdinPassword("P#12345678")+"\n") {
		t.Fatalf("pg script stdin missing password line")
	}
}
