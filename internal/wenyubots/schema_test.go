package wenyubots

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
	"github.com/nebula-console/nebula/internal/store"
)

// w01TestDB adapts *store.Store to builtin.DBHandle for tests (the host uses
// api.builtinDB in production).
type w01TestDB struct {
	st    *store.Store
	extra atomic.Uint64 // optional simulated restores
}

var _ builtin.DBHandle = (*w01TestDB)(nil)

func (d *w01TestDB) ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error) {
	return d.st.DB.ExecContext(ctx, query, args...)
}

func (d *w01TestDB) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	return d.st.DB.QueryContext(ctx, query, args...)
}

func (d *w01TestDB) BeginTx(ctx context.Context, opts *sql.TxOptions) (*sql.Tx, error) {
	return d.st.DB.BeginTx(ctx, opts)
}

func (d *w01TestDB) Generation() uint64 {
	return d.st.Generation() + d.extra.Load()
}

func w01OpenStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func w01MasterExists(t *testing.T, st *store.Store, typ, name string) bool {
	t.Helper()
	var n int
	if err := st.DB.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type=? AND name=?`, typ, name).Scan(&n); err != nil {
		t.Fatalf("sqlite_master query: %v", err)
	}
	return n > 0
}

func TestW01SchemaIdempotentAndComplete(t *testing.T) {
	st := w01OpenStore(t)
	ctx := context.Background()

	v1, ftsOK, err := applyWySchema(ctx, &w01TestDB{st: st})
	if err != nil {
		t.Fatalf("applyWySchema #1: %v", err)
	}
	if v1 != wySchemaVersion || wySchemaVersion != 3 {
		t.Fatalf("schema version = %d, want 3", v1)
	}
	if !ftsOK || !w01MasterExists(t, st, "table", "wy_messages_fts") {
		t.Fatalf("FTS5 trigram table not created (ftsOK=%v)", ftsOK)
	}

	// Idempotent second run.
	v2, ftsOK2, err := applyWySchema(ctx, &w01TestDB{st: st})
	if err != nil {
		t.Fatalf("applyWySchema #2: %v", err)
	}
	if v2 != wySchemaVersion || !ftsOK2 {
		t.Fatalf("second run version=%d fts=%v", v2, ftsOK2)
	}

	wantTables := []string{
		"wy_bots", "wy_projects", "wy_workspaces", "wy_bot_workspaces", "wy_chats", "wy_messages",
		"wy_items", "wy_item_links", "wy_item_events", "wy_counters",
		"wy_runs", "wy_tasks", "wy_dispatches", "wy_needs", "wy_outbox", "wy_events",
		"wy_secrets", "wy_approval_rules",
	}
	for _, tbl := range wantTables {
		if !w01MasterExists(t, st, "table", tbl) {
			t.Errorf("missing table %s", tbl)
		}
	}
	wantIndexes := []string{
		"ux_wy_bots_name", "ux_wy_projects_name", "ux_wy_ws_path", "ix_wy_ws_project", "ix_wy_bw_ws",
		"ux_wy_chats_home", "ix_wy_chats_bot", "ux_wy_msg_client", "ix_wy_msg_chat", "ix_wy_msg_run",
		"ix_wy_items_open", "ix_wy_items_chat", "ix_wy_items_needs", "ix_wy_item_links_ref", "ix_wy_item_events_item",
		"ix_wy_runs_bot", "ix_wy_disp_ws", "ix_wy_events_ts", "ix_wy_events_chat", "ix_wy_events_run", "ux_wy_rule_uniq",
		"ux_wy_dispatch_active", "ux_wy_needs_pending",
	}
	for _, idx := range wantIndexes {
		if !w01MasterExists(t, st, "index", idx) {
			t.Errorf("missing index %s", idx)
		}
	}
	for _, trg := range []string{"trg_wy_msg_fts_ai", "trg_wy_msg_fts_sd", "trg_wy_msg_fts_ad"} {
		if !w01MasterExists(t, st, "trigger", trg) {
			t.Errorf("missing trigger %s", trg)
		}
	}

	// kv version is stored as "3".
	var raw string
	if err := st.DB.QueryRow(`SELECT value FROM kv WHERE key=?`, schemaVersionKVKey).Scan(&raw); err != nil {
		t.Fatalf("read kv schemaVersion: %v", err)
	}
	if strings.Trim(raw, `"`) != "3" {
		t.Fatalf("kv[wenyu.schemaVersion] = %q, want 3", raw)
	}

	// Column spot-checks required by the contract.
	w01CheckCols(t, st, "wy_bots", "id", "name", "agent", "model", "reasoning_effort", "specialty", "avatar", "color",
		"soul_md", "memory_md", "paused", "archived_at", "sort_order", "rev", "created_at", "updated_at")
	w01CheckCols(t, st, "wy_messages", "seq", "id", "chat_id", "run_id", "task_id", "dispatch_id", "role", "kind",
		"priority", "body", "payload_json", "client_msg_id", "created_at", "deleted_at")
	w01CheckCols(t, st, "wy_dispatches", "id", "run_id", "task_id", "attempt", "retry_of", "status", "runtime", "agent",
		"model", "workspace_id", "spec", "session_id", "usage_json", "log", "worktree", "handle", "pid", "keep_open",
		"error_code", "error_msg", "exit_code", "report_json", "log_bytes", "last_heartbeat_at", "queued_at",
		"started_at", "ended_at", "caps_json", "token_hash", "token_expires_at")
	w01CheckCols(t, st, "wy_needs", "id", "bot_id", "chat_id", "run_id", "task_id", "dispatch_id", "item_id", "kind",
		"title", "body", "options_json", "priority", "risk", "argv_json", "rule_id", "status", "answer_json",
		"dedupe_key", "created_at", "expires_at", "resolved_at", "resolved_by")
	w01CheckCols(t, st, "wy_approval_rules", "id", "owner_id", "bot_id", "host_id", "workspace_id", "kind",
		"pattern_json", "pattern_hash", "risk", "ttl_ms", "max_uses", "uses", "created_by", "created_at",
		"expires_at", "revoked_at", "last_used_at")
}

func w01CheckCols(t *testing.T, st *store.Store, table string, cols ...string) {
	t.Helper()
	rows, err := st.DB.Query(`PRAGMA table_info(` + table + `)`)
	if err != nil {
		t.Fatalf("PRAGMA table_info(%s): %v", table, err)
	}
	defer rows.Close()
	have := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err != nil {
			t.Fatalf("scan table_info(%s): %v", table, err)
		}
		have[name] = true
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("table_info(%s): %v", table, err)
	}
	for _, c := range cols {
		if !have[c] {
			t.Errorf("table %s missing column %s", table, c)
		}
	}
}

func TestW01SchemaTooNewRejected(t *testing.T) {
	st := w01OpenStore(t)
	ctx := context.Background()
	if _, err := st.DB.Exec(`INSERT INTO kv(key,value,updated_at) VALUES(?,?,?)`, schemaVersionKVKey, "99", nowISO()); err != nil {
		t.Fatalf("seed kv: %v", err)
	}
	if _, _, err := applyWySchema(ctx, &w01TestDB{st: st}); !errors.Is(err, errSchemaTooNew) {
		t.Fatalf("applyWySchema with version 99 err = %v, want errSchemaTooNew", err)
	}
}

func TestW01SchemaFTSIntegrity(t *testing.T) {
	st := w01OpenStore(t)
	ctx := context.Background()
	if _, _, err := applyWySchema(ctx, &w01TestDB{st: st}); err != nil {
		t.Fatalf("applyWySchema: %v", err)
	}
	now := nowISO()
	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := st.DB.Exec(q, args...); err != nil {
			t.Fatalf("exec %q: %v", q, err)
		}
	}
	mustExec(`INSERT INTO wy_bots(id,name,agent,created_at,updated_at) VALUES('bot_1','测试bot','shell',?,?)`, now, now)
	mustExec(`INSERT INTO wy_chats(id,bot_id,title,is_home,created_at,updated_at) VALUES('chat_1','bot_1','主聊天',1,?,?)`, now, now)
	mustExec(`INSERT INTO wy_messages(id,chat_id,role,body,created_at) VALUES('msg_1','chat_1','user','部署 terminal-console 到生产环境',?)`, now)
	mustExec(`INSERT INTO wy_messages(id,chat_id,role,body,created_at) VALUES('msg_2','chat_1','bot','已完成部署 terminal-console',?)`, now)

	ftsCount := func(q string) int {
		t.Helper()
		var n int
		if err := st.DB.QueryRow(`SELECT COUNT(*) FROM wy_messages_fts WHERE wy_messages_fts MATCH ?`, buildFTSQuery(q)).Scan(&n); err != nil {
			t.Fatalf("fts match %q: %v", q, err)
		}
		return n
	}
	if n := ftsCount("terminal-console"); n != 2 {
		t.Fatalf("fts match terminal-console = %d, want 2", n)
	}
	if n := ftsCount("生产环境"); n != 1 {
		t.Fatalf("fts match 生产环境 = %d, want 1", n)
	}

	// Soft delete removes the row from FTS (trigger sd).
	mustExec(`UPDATE wy_messages SET deleted_at=? WHERE seq=1`, now)
	if n := ftsCount("生产环境"); n != 0 {
		t.Fatalf("fts match after soft delete = %d, want 0", n)
	}
	if n := ftsCount("terminal-console"); n != 1 {
		t.Fatalf("fts match after soft delete = %d, want 1", n)
	}
	// FTS integrity check must pass after soft delete.
	mustExec(`INSERT INTO wy_messages_fts(wy_messages_fts) VALUES('integrity-check')`)

	// Re-insert a second message then hard-delete via chat cascade; trigger ad
	// must remove it without double-deleting the already soft-deleted row.
	mustExec(`INSERT INTO wy_messages(id,chat_id,role,body,created_at) VALUES('msg_3','chat_1','user','第二条 terminal 消息',?)`, now)
	mustExec(`DELETE FROM wy_chats WHERE id='chat_1'`)
	mustExec(`INSERT INTO wy_messages_fts(wy_messages_fts) VALUES('integrity-check')`)
	if n := ftsCount("terminal"); n != 0 {
		t.Fatalf("fts match after cascade hard delete = %d, want 0", n)
	}
	var remaining int
	if err := st.DB.QueryRow(`SELECT COUNT(*) FROM wy_messages`).Scan(&remaining); err != nil {
		t.Fatalf("count messages: %v", err)
	}
	if remaining != 0 {
		t.Fatalf("remaining messages = %d, want 0", remaining)
	}
	// Triggers are gone with the cascade (cascade delete of messages doesn't drop triggers).
	if !w01MasterExists(t, st, "trigger", "trg_wy_msg_fts_ai") {
		t.Fatalf("fts insert trigger missing")
	}
}

func TestW01StoreGenerationIncrementsOnRestore(t *testing.T) {
	st := w01OpenStore(t)
	ctx := context.Background()
	if _, _, err := applyWySchema(ctx, &w01TestDB{st: st}); err != nil {
		t.Fatalf("applyWySchema: %v", err)
	}
	if g := st.Generation(); g != 0 {
		t.Fatalf("initial Generation = %d, want 0", g)
	}
	info, err := st.CreateBackup("w01-schema-test")
	if err != nil {
		t.Fatalf("CreateBackup: %v", err)
	}
	// Mutate after backup so the restore visibly rolls back.
	now := nowISO()
	if _, err := st.DB.Exec(`INSERT INTO wy_bots(id,name,agent,created_at,updated_at) VALUES('bot_after','新bot','shell',?,?)`, now, now); err != nil {
		t.Fatalf("insert bot: %v", err)
	}
	if _, _, err := st.RestoreBackup(info.Name); err != nil {
		t.Fatalf("RestoreBackup: %v", err)
	}
	if g := st.Generation(); g != 1 {
		t.Fatalf("Generation after restore = %d, want 1", g)
	}
	var n int
	if err := st.DB.QueryRow(`SELECT COUNT(*) FROM wy_bots WHERE id='bot_after'`).Scan(&n); err != nil {
		t.Fatalf("count wy_bots: %v", err)
	}
	if n != 0 {
		t.Fatalf("restored DB still has bot_after")
	}
	// A second restore increments again.
	info2, err := st.CreateBackup("w01-schema-test-2")
	if err != nil {
		t.Fatalf("CreateBackup #2: %v", err)
	}
	if _, _, err := st.RestoreBackup(info2.Name); err != nil {
		t.Fatalf("RestoreBackup #2: %v", err)
	}
	if g := st.Generation(); g != 2 {
		t.Fatalf("Generation after second restore = %d, want 2", g)
	}
}

func TestW01AppEnsureSchemaRerunsOnGenerationChange(t *testing.T) {
	st := w01OpenStore(t)
	ctx := context.Background()
	a := &App{db: &w01TestDB{st: st}, bus: newBus()}
	if err := a.ensureSchema(ctx); err != nil {
		t.Fatalf("ensureSchema: %v", err)
	}
	if got := a.schemaVersion; got != wySchemaVersion {
		t.Fatalf("schemaVersion = %d, want %d", got, wySchemaVersion)
	}
	info, err := st.CreateBackup("w01-gen")
	if err != nil {
		t.Fatalf("CreateBackup: %v", err)
	}
	if _, _, err := st.RestoreBackup(info.Name); err != nil {
		t.Fatalf("RestoreBackup: %v", err)
	}
	// Generation changed -> ensureSchema must re-run and update schemaGen.
	if err := a.ensureSchema(ctx); err != nil {
		t.Fatalf("ensureSchema after restore: %v", err)
	}
	if a.schemaGen != st.Generation() || a.schemaGen != 1 {
		t.Fatalf("schemaGen = %d, Generation = %d, want 1", a.schemaGen, st.Generation())
	}
	if a.schemaVersion != wySchemaVersion {
		t.Fatalf("schemaVersion after restore = %d", a.schemaVersion)
	}
	// Schema still intact and searchable after restore.
	if !w01MasterExists(t, st, "table", "wy_events") {
		t.Fatalf("wy_events missing after restore")
	}
}
