package wenyubots

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

// wySchemaVersion is the current schema migration version stored in
// kv["wenyu.schemaVersion"].
const wySchemaVersion = 3

// schemaVersionKVKey is the kv key holding the schema version string.
const schemaVersionKVKey = "wenyu.schemaVersion"

// errSchemaTooNew is returned when the database was written by a newer build.
var errSchemaTooNew = errors.New("数据库 schema 版本高于当前程序，拒绝服务")

// wySchemaCoreStmts creates all wy_* tables, indexes and (non-FTS) helpers.
// Every statement is idempotent (IF NOT EXISTS).
var wySchemaCoreStmts = []string{
	`CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT ''
)`,

	// ---- 001: identity domain -------------------------------------------
	`CREATE TABLE IF NOT EXISTS wy_bots (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, agent TEXT NOT NULL DEFAULT 'claude',
  model TEXT NOT NULL DEFAULT '', reasoning_effort TEXT NOT NULL DEFAULT '',
  specialty TEXT NOT NULL DEFAULT '', avatar TEXT NOT NULL DEFAULT 'mascot:A1', color TEXT NOT NULL DEFAULT '#22d3ee',
  soul_md TEXT NOT NULL DEFAULT '', memory_md TEXT NOT NULL DEFAULT '',
  paused INTEGER NOT NULL DEFAULT 0, archived_at TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS ux_wy_bots_name ON wy_bots(name) WHERE archived_at=''`,

	`CREATE TABLE IF NOT EXISTS wy_projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, abbr TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '#22d3ee',
  description TEXT NOT NULL DEFAULT '', sort_order INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL DEFAULT 1,
  archived_at TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS ux_wy_projects_name ON wy_projects(name) WHERE archived_at=''`,

	`CREATE TABLE IF NOT EXISTS wy_workspaces (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES wy_projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL, host_id TEXT NOT NULL DEFAULT '', path TEXT NOT NULL, branch TEXT NOT NULL DEFAULT '',
  base_branch TEXT NOT NULL DEFAULT '', is_worktree INTEGER NOT NULL DEFAULT 0,
  lifecycle TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('active','deleting','delete_failed','deleted')),
  last_error_code TEXT NOT NULL DEFAULT '', last_error TEXT NOT NULL DEFAULT '', last_error_at TEXT NOT NULL DEFAULT '',
  rev INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NOT NULL DEFAULT '')`,
	`CREATE UNIQUE INDEX IF NOT EXISTS ux_wy_ws_path ON wy_workspaces(host_id, path) WHERE deleted_at=''`,
	`CREATE INDEX IF NOT EXISTS ix_wy_ws_project ON wy_workspaces(project_id, lifecycle)`,

	`CREATE TABLE IF NOT EXISTS wy_bot_workspaces (
  bot_id TEXT NOT NULL REFERENCES wy_bots(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES wy_workspaces(id) ON DELETE CASCADE,
  assigned_at TEXT NOT NULL, PRIMARY KEY (bot_id, workspace_id))`,
	`CREATE INDEX IF NOT EXISTS ix_wy_bw_ws ON wy_bot_workspaces(workspace_id)`,

	`CREATE TABLE IF NOT EXISTS wy_chats (
  id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES wy_bots(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '', is_home INTEGER NOT NULL DEFAULT 0, last_read_seq INTEGER NOT NULL DEFAULT 0,
  last_message_at TEXT NOT NULL DEFAULT '', last_preview TEXT NOT NULL DEFAULT '', last_role TEXT NOT NULL DEFAULT '',
  active_run_id TEXT NOT NULL DEFAULT '', closed_at TEXT NOT NULL DEFAULT '', archived_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS ux_wy_chats_home ON wy_chats(bot_id) WHERE is_home=1 AND archived_at=''`,
	`CREATE INDEX IF NOT EXISTS ix_wy_chats_bot ON wy_chats(bot_id, archived_at, last_message_at DESC)`,

	`CREATE TABLE IF NOT EXISTS wy_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
  chat_id TEXT NOT NULL REFERENCES wy_chats(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL DEFAULT '', task_id TEXT NOT NULL DEFAULT '', dispatch_id TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL CHECK(role IN ('user','bot','system','worker')),
  kind TEXT NOT NULL DEFAULT 'text' CHECK(kind IN ('text','result','status','question','error')),
  priority TEXT NOT NULL DEFAULT 'normal',
  body TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  client_msg_id TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, deleted_at TEXT NOT NULL DEFAULT '')`,
	`CREATE UNIQUE INDEX IF NOT EXISTS ux_wy_msg_client ON wy_messages(chat_id, client_msg_id) WHERE client_msg_id<>'' AND deleted_at=''`,
	`CREATE INDEX IF NOT EXISTS ix_wy_msg_chat ON wy_messages(chat_id, seq DESC)`,
	`CREATE INDEX IF NOT EXISTS ix_wy_msg_run ON wy_messages(run_id) WHERE run_id<>''`,

	`CREATE TABLE IF NOT EXISTS wy_items (
  uid TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE,
  owner_bot_id TEXT NOT NULL REFERENCES wy_bots(id) ON DELETE CASCADE, chat_id TEXT NOT NULL DEFAULT '',
  source_json TEXT NOT NULL DEFAULT '{}', title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', done_means TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','working','waiting','needs_you','done','canceled')),
  resume_status TEXT NOT NULL DEFAULT 'working',
  snoozed_until TEXT NOT NULL DEFAULT '', close_note TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1, last_event_seq INTEGER NOT NULL DEFAULT 0,
  last_activity_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT NOT NULL DEFAULT '')`,
	`CREATE INDEX IF NOT EXISTS ix_wy_items_open ON wy_items(owner_bot_id, status, last_activity_at DESC) WHERE closed_at=''`,
	`CREATE INDEX IF NOT EXISTS ix_wy_items_chat ON wy_items(owner_bot_id, chat_id)`,
	`CREATE INDEX IF NOT EXISTS ix_wy_items_needs ON wy_items(owner_bot_id, last_activity_at DESC) WHERE status='needs_you'`,

	`CREATE TABLE IF NOT EXISTS wy_item_links (
  item_uid TEXT NOT NULL REFERENCES wy_items(uid) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('dispatch','pr','url','file','automation')),
  ref TEXT NOT NULL, added_at TEXT NOT NULL, PRIMARY KEY (item_uid, kind, ref))`,
	`CREATE INDEX IF NOT EXISTS ix_wy_item_links_ref ON wy_item_links(kind, ref)`,

	`CREATE TABLE IF NOT EXISTS wy_item_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, item_uid TEXT NOT NULL REFERENCES wy_items(uid) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('made','status','commented','linked','reassigned')),
  actor_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(actor_json)),
  data_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL)`,
	`CREATE INDEX IF NOT EXISTS ix_wy_item_events_item ON wy_item_events(item_uid, seq)`,

	`CREATE TABLE IF NOT EXISTS wy_counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`,

	// ---- 002: orchestration domain --------------------------------------
	`CREATE TABLE IF NOT EXISTS wy_runs (
  id TEXT PRIMARY KEY, chat_id TEXT NOT NULL DEFAULT '', bot_id TEXT NOT NULL DEFAULT '',
  objective TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'planning', plan_json TEXT NOT NULL DEFAULT '',
  result_md TEXT NOT NULL DEFAULT '', max_workers INTEGER NOT NULL DEFAULT 4, budget_json TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '', rev INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, started_at TEXT NOT NULL DEFAULT '', ended_at TEXT NOT NULL DEFAULT '')`,
	`CREATE INDEX IF NOT EXISTS ix_wy_runs_bot ON wy_runs(bot_id, status)`,

	`CREATE TABLE IF NOT EXISTS wy_tasks (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL DEFAULT '', parent_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '', spec TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT '',
  deps_json TEXT NOT NULL DEFAULT '[]', on_dep_fail TEXT NOT NULL DEFAULT 'fail', verify_json TEXT NOT NULL DEFAULT '',
  acceptance TEXT NOT NULL DEFAULT '', timeout_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending', cancel_requested INTEGER NOT NULL DEFAULT 0,
  attempt INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
  result_summary TEXT NOT NULL DEFAULT '', error_code TEXT NOT NULL DEFAULT '', error_msg TEXT NOT NULL DEFAULT '',
  retry_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '', ended_at TEXT NOT NULL DEFAULT '')`,
	`CREATE INDEX IF NOT EXISTS ix_wy_tasks_run ON wy_tasks(run_id, status)`,

	`CREATE TABLE IF NOT EXISTS wy_dispatches (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL DEFAULT '', task_id TEXT NOT NULL DEFAULT '',
  attempt INTEGER NOT NULL DEFAULT 0, retry_of TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'queued',
  runtime TEXT NOT NULL DEFAULT '', agent TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
  workspace_id TEXT NOT NULL DEFAULT '', spec TEXT NOT NULL DEFAULT '', session_id TEXT NOT NULL DEFAULT '',
  usage_json TEXT NOT NULL DEFAULT '', log TEXT NOT NULL DEFAULT '', worktree TEXT NOT NULL DEFAULT '',
  handle TEXT NOT NULL DEFAULT '', pid INTEGER NOT NULL DEFAULT 0, keep_open INTEGER NOT NULL DEFAULT 0,
  error_code TEXT NOT NULL DEFAULT '', error_msg TEXT NOT NULL DEFAULT '', exit_code INTEGER NOT NULL DEFAULT 0,
  report_json TEXT NOT NULL DEFAULT '', log_bytes INTEGER NOT NULL DEFAULT 0, last_heartbeat_at TEXT NOT NULL DEFAULT '',
  queued_at TEXT NOT NULL DEFAULT '', started_at TEXT NOT NULL DEFAULT '', ended_at TEXT NOT NULL DEFAULT '',
  caps_json TEXT NOT NULL DEFAULT '[]', token_hash TEXT NOT NULL DEFAULT '', token_expires_at TEXT NOT NULL DEFAULT '',
  UNIQUE(task_id, attempt))`,
	`CREATE UNIQUE INDEX IF NOT EXISTS ux_wy_dispatch_active ON wy_dispatches(task_id) WHERE status IN ('queued','starting','running')`,
	`CREATE INDEX IF NOT EXISTS ix_wy_disp_ws ON wy_dispatches(workspace_id) WHERE status IN ('queued','starting','running')`,
	`CREATE INDEX IF NOT EXISTS ix_wy_disp_run ON wy_dispatches(run_id, status)`,

	`CREATE TABLE IF NOT EXISTS wy_needs (
  id TEXT PRIMARY KEY, bot_id TEXT NOT NULL DEFAULT '', chat_id TEXT NOT NULL DEFAULT '',
  run_id TEXT NOT NULL DEFAULT '', task_id TEXT NOT NULL DEFAULT '', dispatch_id TEXT NOT NULL DEFAULT '',
  item_id TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'question', title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '', options_json TEXT NOT NULL DEFAULT '[]', priority TEXT NOT NULL DEFAULT 'normal',
  risk TEXT NOT NULL DEFAULT 'low', argv_json TEXT NOT NULL DEFAULT '[]', rule_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending', answer_json TEXT NOT NULL DEFAULT '', dedupe_key TEXT,
  created_at TEXT NOT NULL DEFAULT '', expires_at TEXT NOT NULL DEFAULT '', resolved_at TEXT NOT NULL DEFAULT '',
  resolved_by TEXT NOT NULL DEFAULT '')`,
	`CREATE UNIQUE INDEX IF NOT EXISTS ux_wy_needs_pending ON wy_needs(dedupe_key) WHERE status='pending' AND dedupe_key IS NOT NULL`,

	`CREATE TABLE IF NOT EXISTS wy_outbox (
  id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL DEFAULT '', event TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'normal', payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '', next_try_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '', sent_at TEXT NOT NULL DEFAULT '')`,

	`CREATE TABLE IF NOT EXISTS wy_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL,
  kind TEXT NOT NULL, bot_id TEXT NOT NULL DEFAULT '', chat_id TEXT NOT NULL DEFAULT '',
  run_id TEXT NOT NULL DEFAULT '', item_id TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL DEFAULT '{}')`,
	`CREATE INDEX IF NOT EXISTS ix_wy_events_ts ON wy_events(ts)`,
	`CREATE INDEX IF NOT EXISTS ix_wy_events_chat ON wy_events(chat_id, seq)`,
	`CREATE INDEX IF NOT EXISTS ix_wy_events_run ON wy_events(run_id, seq) WHERE run_id<>''`,

	`CREATE TABLE IF NOT EXISTS wy_secrets (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL DEFAULT 'local', bot_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL, provider TEXT NOT NULL DEFAULT '', ciphertext TEXT NOT NULL DEFAULT '',
  hint TEXT NOT NULL DEFAULT '', fingerprint TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '', last_used_at TEXT NOT NULL DEFAULT '',
  UNIQUE(owner_id, bot_id, name))`,

	`CREATE TABLE IF NOT EXISTS wy_approval_rules (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL DEFAULT 'local', bot_id TEXT NOT NULL DEFAULT '',
  host_id TEXT NOT NULL DEFAULT '', workspace_id TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT '',
  pattern_json TEXT NOT NULL DEFAULT '[]', pattern_hash TEXT NOT NULL DEFAULT '', risk TEXT NOT NULL DEFAULT 'low',
  ttl_ms INTEGER NOT NULL DEFAULT 604800000, max_uses INTEGER NOT NULL DEFAULT 0, uses INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT '', expires_at TEXT NOT NULL DEFAULT '',
  revoked_at TEXT NOT NULL DEFAULT '', last_used_at TEXT NOT NULL DEFAULT '')`,
	`CREATE UNIQUE INDEX IF NOT EXISTS ux_wy_rule_uniq ON wy_approval_rules(owner_id,bot_id,host_id,workspace_id,pattern_hash) WHERE revoked_at='' AND expires_at > ''`,
}

// wyFTSStmts create the external-content FTS5 trigram index and its triggers.
// If FTS5/trigram is unavailable these fail and search falls back to LIKE.
var wyFTSStmts = []string{
	`CREATE VIRTUAL TABLE IF NOT EXISTS wy_messages_fts USING fts5(body, content='wy_messages', content_rowid='seq', tokenize='trigram')`,
	`CREATE TRIGGER IF NOT EXISTS trg_wy_msg_fts_ai AFTER INSERT ON wy_messages BEGIN
  INSERT INTO wy_messages_fts(rowid, body) VALUES (new.seq, new.body); END`,
	`CREATE TRIGGER IF NOT EXISTS trg_wy_msg_fts_sd AFTER UPDATE OF deleted_at ON wy_messages
  WHEN old.deleted_at='' AND new.deleted_at<>'' BEGIN
  INSERT INTO wy_messages_fts(wy_messages_fts, rowid, body) VALUES('delete', old.seq, old.body); END`,
	`CREATE TRIGGER IF NOT EXISTS trg_wy_msg_fts_ad AFTER DELETE ON wy_messages
  WHEN old.deleted_at='' BEGIN
  INSERT INTO wy_messages_fts(wy_messages_fts, rowid, body) VALUES('delete', old.seq, old.body); END`,
}

// applyWySchema ensures all wy_* tables/indexes/triggers exist and the kv
// schema version is current. It is idempotent and safe to run repeatedly.
// ftsOK reports whether the FTS5 trigram table is available for search.
func applyWySchema(ctx context.Context, db builtin.DBHandle) (version int, ftsOK bool, err error) {
	if db == nil {
		return 0, false, errors.New("数据库不可用")
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return 0, false, err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, wySchemaCoreStmts[0]); err != nil {
		return 0, false, fmt.Errorf("初始化 kv 表失败: %w", err)
	}
	cur := readSchemaVersionTx(ctx, tx)
	if cur > wySchemaVersion {
		return 0, false, errSchemaTooNew
	}
	for i := 1; i < len(wySchemaCoreStmts); i++ {
		if _, err := tx.ExecContext(ctx, wySchemaCoreStmts[i]); err != nil {
			return 0, false, fmt.Errorf("初始化 Bots 表结构失败: %w", err)
		}
	}
	if cur < wySchemaVersion {
		ts := nowISO()
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO kv(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
			schemaVersionKVKey, strconv.Itoa(wySchemaVersion), ts); err != nil {
			return 0, false, fmt.Errorf("写入 schema 版本失败: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, false, err
	}

	ftsOK = setupWyFTS(ctx, db, cur < wySchemaVersion)
	return wySchemaVersion, ftsOK, nil
}

// readSchemaVersionTx reads kv["wenyu.schemaVersion"] tolerantly (raw number or
// JSON-quoted string). Missing/invalid values yield 0.
func readSchemaVersionTx(ctx context.Context, tx *sql.Tx) int {
	var raw string
	err := tx.QueryRowContext(ctx, `SELECT value FROM kv WHERE key=?`, schemaVersionKVKey).Scan(&raw)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return 0
	}
	return parseSchemaVersion(raw)
}

func parseSchemaVersion(raw string) int {
	raw = strings.TrimSpace(raw)
	raw = strings.Trim(raw, `"`)
	if raw == "" {
		return 0
	}
	n, err := strconv.Atoi(raw)
	if err != nil {
		return 0
	}
	return n
}

// setupWyFTS creates the FTS5 table/triggers. Failure is non-fatal (returns
// false) so that search can fall back to LIKE on builds without FTS5. On a
// fresh migration (or when the FTS table is created for the first time) the
// index is rebuilt from pre-existing messages.
func setupWyFTS(ctx context.Context, db builtin.DBHandle, migrated bool) bool {
	existed := wyTableExists(ctx, db, "wy_messages_fts")
	for _, stmt := range wyFTSStmts {
		if _, err := db.ExecContext(ctx, stmt); err != nil {
			return false
		}
	}
	if migrated || !existed {
		if n, err := wyScalarInt(ctx, db, `SELECT COUNT(*) FROM wy_messages`, nil); err == nil && n > 0 {
			_, _ = db.ExecContext(ctx, `INSERT INTO wy_messages_fts(wy_messages_fts) VALUES('rebuild')`)
		}
	}
	return true
}

// wyTableExists reports whether a table/virtual table named name exists.
func wyTableExists(ctx context.Context, db builtin.DBHandle, name string) bool {
	n, err := wyScalarInt(ctx, db, `SELECT COUNT(*) FROM sqlite_master WHERE name=? AND type IN ('table','view')`, []any{name})
	return err == nil && n > 0
}
