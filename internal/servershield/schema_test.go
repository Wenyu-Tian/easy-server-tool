package servershield

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"

	_ "modernc.org/sqlite"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

// testDB wraps a real SQLite database in a builtin.DBHandle.
type testDB struct {
	db  *sql.DB
	gen uint64
}

func newTestDB(t *testing.T) *testDB {
	t.Helper()
	dsn := filepath.Join(t.TempDir(), "nebula-test.db")
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })
	return &testDB{db: db}
}

func (d *testDB) ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error) {
	return d.db.ExecContext(ctx, query, args...)
}

func (d *testDB) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	return d.db.QueryContext(ctx, query, args...)
}

func (d *testDB) BeginTx(ctx context.Context, opts *sql.TxOptions) (*sql.Tx, error) {
	return d.db.BeginTx(ctx, opts)
}

func (d *testDB) Generation() uint64 { return d.gen }

var _ builtin.DBHandle = (*testDB)(nil)

// newTestApp builds an App in fake mode rooted at root with the given DB.
func newTestApp(t *testing.T, db builtin.DBHandle, root string) *App {
	t.Helper()
	t.Setenv("NEBULA_SHIELD_FAKE", "1")
	if root != "" {
		t.Setenv("NEBULA_SHIELD_ROOT", root)
	}
	return NewApp(builtin.Deps{
		DB:      db,
		DataDir: t.TempDir(),
	})
}

func tableNames(t *testing.T, db *sql.DB) map[string]bool {
	t.Helper()
	rows, err := db.Query(`SELECT name FROM sqlite_master WHERE type='table'`)
	if err != nil {
		t.Fatalf("list tables: %v", err)
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err == nil {
			out[n] = true
		}
	}
	return out
}

func indexNames(t *testing.T, db *sql.DB) map[string]bool {
	t.Helper()
	rows, err := db.Query(`SELECT name FROM sqlite_master WHERE type='index'`)
	if err != nil {
		t.Fatalf("list indexes: %v", err)
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err == nil {
			out[n] = true
		}
	}
	return out
}

func TestSchemaCreatesTablesAndVersion(t *testing.T) {
	tdb := newTestDB(t)
	app := newTestApp(t, tdb, "")
	if err := app.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	tables := tableNames(t, tdb.db)
	wantTables := []string{
		"ss_settings", "ss_alerts", "ss_alert_rules", "ss_blocklist",
		"ss_scans", "ss_integrity", "ss_events", "ss_dismissed", "ss_web_files", "kv",
	}
	for _, name := range wantTables {
		if !tables[name] {
			t.Errorf("missing table %s", name)
		}
	}
	indexes := indexNames(t, tdb.db)
	for _, name := range []string{"ix_ss_alerts_status", "ix_ss_events_ts", "ix_ss_blocklist_ip"} {
		if !indexes[name] {
			t.Errorf("missing index %s", name)
		}
	}
	var raw string
	if err := tdb.db.QueryRow(`SELECT value FROM kv WHERE key=?`, schemaVersionKVKey).Scan(&raw); err != nil {
		t.Fatalf("read schema version: %v", err)
	}
	if raw != "1" {
		t.Fatalf("schema version = %q, want 1", raw)
	}
	h := app.Health()
	if h["schemaVersion"] != 1 {
		t.Errorf("Health schemaVersion = %v, want 1", h["schemaVersion"])
	}
	if h["ok"] != true {
		t.Errorf("Health ok = %v, want true", h["ok"])
	}
}

func TestSchemaIdempotent(t *testing.T) {
	tdb := newTestDB(t)
	app := newTestApp(t, tdb, "")
	ctx := context.Background()
	if err := app.ensureSchema(ctx); err != nil {
		t.Fatalf("first ensureSchema: %v", err)
	}
	// Insert a row to ensure re-running DDL preserves data.
	if _, err := tdb.db.Exec(`INSERT INTO ss_settings(key,value,updated_at) VALUES('protection_enabled','true','2026-01-01T00:00:00.000Z')`); err != nil {
		t.Fatalf("insert setting: %v", err)
	}
	// Force re-run by bumping DB generation.
	tdb.gen = 7
	app.mu.Lock()
	app.schemaGen = 0
	app.schemaVersion = 0
	app.mu.Unlock()
	if err := app.ensureSchema(ctx); err != nil {
		t.Fatalf("second ensureSchema: %v", err)
	}
	if err := app.Refresh(ctx); err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	raw, err := app.getSetting(ctx, "protection_enabled")
	if err != nil {
		t.Fatalf("getSetting: %v", err)
	}
	if raw != "true" {
		t.Errorf("setting lost after re-applying schema: %q", raw)
	}
}

func TestUniqueActiveBlocklist(t *testing.T) {
	tdb := newTestDB(t)
	if _, err := applySSSchema(context.Background(), tdb); err != nil {
		t.Fatalf("applySSSchema: %v", err)
	}
	ins := `INSERT INTO ss_blocklist(id,ip,reason,source,permanent,expires_at,created_at,released_at) VALUES(?,?,?,?,?,?,?,?)`
	if _, err := tdb.db.Exec(ins, "b1", "1.2.3.4", "test", "manual", 1, "", nowISO(), ""); err != nil {
		t.Fatalf("insert active block: %v", err)
	}
	if _, err := tdb.db.Exec(ins, "b2", "1.2.3.4", "test", "manual", 1, "", nowISO(), ""); !isUniqueErr(err) && err == nil {
		t.Fatalf("expected unique violation for second active block of same IP, got err=%v", err)
	}
	// After releasing the first, a new active entry is allowed.
	if _, err := tdb.db.Exec(`UPDATE ss_blocklist SET released_at=? WHERE id='b1'`, nowISO()); err != nil {
		t.Fatalf("release: %v", err)
	}
	if _, err := tdb.db.Exec(ins, "b2", "1.2.3.4", "test", "manual", 1, "", nowISO(), ""); err != nil {
		t.Fatalf("insert after release: %v", err)
	}
}

func TestServeHTTPWithoutDBReturns503(t *testing.T) {
	app := NewApp(builtin.Deps{})
	rec := httptestRecorder()
	app.ServeHTTP(rec, httptestGET("/overview"))
	if rec.Code != 503 {
		t.Fatalf("status = %d, want 503", rec.Code)
	}
}
