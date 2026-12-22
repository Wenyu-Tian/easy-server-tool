package nebulaedeploy

import (
	"strings"
	"testing"
)

func TestValidateReadOnlySQL(t *testing.T) {
	okCases := []string{
		"SELECT 1",
		"select id, name from items where note = 'delete; drop'",
		"WITH x AS (SELECT 1) SELECT * FROM x",
		"  -- comment\nSELECT 1;",
		"EXPLAIN SELECT * FROM items",
		"SHOW TABLES",
	}
	for _, q := range okCases {
		if _, err := validateReadOnlySQL(q); err != nil {
			t.Errorf("expected ok for %q, got %v", q, err)
		}
	}
	badCases := []string{
		"DELETE FROM items",
		"UPDATE items SET name='x'",
		"INSERT INTO items VALUES(1)",
		"DROP TABLE items",
		"CREATE TABLE x(a int)",
		"TRUNCATE items",
		"ALTER TABLE items ADD COLUMN x int",
		"SELECT 1; DELETE FROM items",
		"\\! ls",
		"EXPLAIN ANALYZE SELECT * FROM items",
		"WITH x AS (SELECT 1) DELETE FROM items",
		"GRANT ALL ON items TO public",
		"SELECT * INTO OUTFILE '/tmp/x' FROM items",
		"SET statement_timeout=0",
		"",
	}
	for _, q := range badCases {
		if _, err := validateReadOnlySQL(q); err == nil {
			t.Errorf("expected rejection for %q", q)
		}
	}
	// quoted keywords are allowed
	if _, err := validateReadOnlySQL("SELECT 'DROP TABLE x' AS note FROM items"); err != nil {
		t.Errorf("quoted keyword should be allowed: %v", err)
	}
}

func TestRedaction(t *testing.T) {
	in := "connect postgres://alice:s3cr3t@127.0.0.1:5432/app with token ndt_ABCDEFGHIJKL1234 and password=topsecret"
	out := RedactString(in)
	for _, leaked := range []string{"s3cr3t", "ABCDEFGHIJKL1234", "topsecret"} {
		if strings.Contains(out, leaked) {
			t.Errorf("redaction leaked %q: %s", leaked, out)
		}
	}
	m := RedactMap(map[string]any{"password": "x", "nested": map[string]any{"externalUrl": "postgres://u:p@h/db"}, "name": "ok"})
	if m["password"] != "***" {
		t.Errorf("password not redacted: %v", m)
	}
	if strings.Contains(marshalJSON(m), "u:p@h") {
		t.Errorf("nested externalUrl leaked: %v", m)
	}
}

func TestDomainValidation(t *testing.T) {
	good := []string{"app.example.com", "a-b.example.co", "sub.domain.example.org"}
	for _, d := range good {
		if !validDomain(d) {
			t.Errorf("expected valid domain %q", d)
		}
	}
	bad := []string{"", "localhost", "127.0.0.1", "not a domain", "a..b.com", "-bad.com", "app.local", "x", "toolong" + strings.Repeat("a", 300) + ".com"}
	for _, d := range bad {
		if validDomain(d) {
			t.Errorf("expected invalid domain %q", d)
		}
	}
}

func TestNormalizeRelPath(t *testing.T) {
	if _, err := normalizeRelPath("artifacts/server.js"); err != nil {
		t.Errorf("valid path rejected: %v", err)
	}
	for _, p := range []string{"/etc/passwd", "../x", "a/../../b", "a\\b", ""} {
		if _, err := normalizeRelPath(p); err == nil {
			t.Errorf("path %q should be rejected", p)
		}
	}
}

func TestRiskClassification(t *testing.T) {
	for _, a := range []string{"list_apps", "deploy", "rollback", "app_status", "db_query", "db_backup", "check_domain"} {
		if actionRisk(a) != RiskAuto {
			t.Errorf("%s should be auto, got %s", a, actionRisk(a))
		}
	}
	for _, a := range []string{"recover", "bind_domain", "unbind_domain", "db_restore", "delete_app", "db_delete"} {
		if actionRisk(a) != RiskConfirm {
			t.Errorf("%s should be confirm, got %s", a, actionRisk(a))
		}
	}
	for _, a := range []string{"exec", "shell", "ssh", "db_write", "read_secret", "unknown_action"} {
		if actionRisk(a) != RiskNever {
			t.Errorf("%s should be never, got %s", a, actionRisk(a))
		}
	}
	if !requiresSecond("recover") || !requiresSecond("db_restore") || requiresSecond("bind_domain") {
		t.Errorf("requiresSecond classification wrong")
	}
}

func TestGenerateAndHashToken(t *testing.T) {
	raw, prefix, hash, err := generateDeployToken()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(raw, TokenPrefix) || len(raw) < 40 {
		t.Errorf("unexpected token format: %q", raw)
	}
	if prefix != raw[:12] || hash != hashToken(raw) || hash == raw {
		t.Errorf("prefix/hash derivation wrong")
	}
}

func TestInjectDatabaseEnv(t *testing.T) {
	env := map[string]string{}
	injectDatabaseEnv(env, map[string]string{"url": "DATABASE_URL"}, "127.0.0.1", 25432, "appdb", "user1", "p@ss:word", "", "postgres")
	if env["DATABASE_URL"] != "postgres://user1:p%40ss%3Aword@127.0.0.1:25432/appdb?sslmode=disable" {
		t.Errorf("url injection wrong: %q", env["DATABASE_URL"])
	}
	env2 := map[string]string{}
	injectDatabaseEnv(env2, map[string]string{"host": "PGHOST", "port": "PGPORT", "database": "PGDATABASE", "username": "PGUSER", "password": "PGPASSWORD"}, "127.0.0.1", 25432, "appdb", "u", "p", "", "mysql")
	if env2["PGHOST"] != "127.0.0.1" || env2["PGPORT"] != "25432" || env2["PGDATABASE"] != "appdb" || env2["PGUSER"] != "u" || env2["PGPASSWORD"] != "p" {
		t.Errorf("parts injection wrong: %v", env2)
	}
	if len(env) != 1 || len(env2) != 5 {
		t.Errorf("only declared names must be injected: %v %v", env, env2)
	}
}
