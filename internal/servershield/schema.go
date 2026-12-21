package servershield

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

// errSchemaTooNew is returned when the database was written by a newer build.
var errSchemaTooNew = errors.New("数据库 schema 版本高于当前程序，拒绝服务")

// ssSchemaStmts creates every ss_* table and index (contract §2). All
// statements are idempotent (IF NOT EXISTS).
var ssSchemaStmts = []string{
	// The host always provides kv; create it defensively so the plugin schema
	// is self-contained in tests and fresh databases.
	`CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT ''
)`,

	`CREATE TABLE IF NOT EXISTS ss_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`,

	`CREATE TABLE IF NOT EXISTS ss_alerts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  host_target TEXT NOT NULL DEFAULT 'local',
  source TEXT NOT NULL DEFAULT '',
  ref_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  acknowledged_at TEXT NOT NULL DEFAULT ''
)`,
	`CREATE INDEX IF NOT EXISTS ix_ss_alerts_status ON ss_alerts(status, created_at DESC)`,

	`CREATE TABLE IF NOT EXISTS ss_alert_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  threshold_json TEXT NOT NULL DEFAULT '{}',
  action_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
)`,

	`CREATE TABLE IF NOT EXISTS ss_blocklist (
  id TEXT PRIMARY KEY,
  ip TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  permanent INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  released_at TEXT NOT NULL DEFAULT ''
)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS ix_ss_blocklist_ip ON ss_blocklist(ip) WHERE released_at=''`,

	`CREATE TABLE IF NOT EXISTS ss_scans (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  summary_json TEXT NOT NULL DEFAULT '{}',
  findings_json TEXT NOT NULL DEFAULT '[]',
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL DEFAULT ''
)`,
	`CREATE INDEX IF NOT EXISTS ix_ss_scans_kind ON ss_scans(kind, started_at DESC)`,

	`CREATE TABLE IF NOT EXISTS ss_integrity (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT '',
  mtime TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  UNIQUE(path)
)`,

	`CREATE TABLE IF NOT EXISTS ss_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}'
)`,
	`CREATE INDEX IF NOT EXISTS ix_ss_events_ts ON ss_events(ts DESC)`,

	`CREATE TABLE IF NOT EXISTS ss_dismissed (
  id TEXT PRIMARY KEY,
  check_id TEXT NOT NULL,
  created_at TEXT NOT NULL
)`,

	// Web integrity baseline (S05): pre-created here per contract §3.5.
	`CREATE TABLE IF NOT EXISTS ss_web_files (
  site_id TEXT NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  mtime TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (site_id, path)
)`,
}

// applySSSchema runs the idempotent ss_* DDL inside a transaction and records
// kv["shield.schemaVersion"]. It returns the schema version.
func applySSSchema(ctx context.Context, db builtin.DBHandle) (int, error) {
	if db == nil {
		return 0, errDBNotReady
	}
	if ctx == nil {
		ctx = context.Background()
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	// kv must exist before reading the stored version.
	if _, err := tx.ExecContext(ctx, ssSchemaStmts[0]); err != nil {
		return 0, fmt.Errorf("初始化 kv 表失败: %w", err)
	}
	cur := readSSSchemaVersionTx(ctx, tx)
	if cur > schemaVersion {
		return 0, errSchemaTooNew
	}
	for i := 1; i < len(ssSchemaStmts); i++ {
		if _, err := tx.ExecContext(ctx, ssSchemaStmts[i]); err != nil {
			return 0, fmt.Errorf("初始化安全卫士表结构失败: %w", err)
		}
	}
	if cur < schemaVersion {
		ts := nowISO()
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO kv(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
			schemaVersionKVKey, strconv.Itoa(schemaVersion), ts); err != nil {
			return 0, fmt.Errorf("写入 schema 版本失败: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return schemaVersion, nil
}

// readSSSchemaVersionTx reads kv["shield.schemaVersion"] tolerantly (raw number
// or JSON-quoted string). Missing/invalid values yield 0.
func readSSSchemaVersionTx(ctx context.Context, tx *sql.Tx) int {
	var raw string
	err := tx.QueryRowContext(ctx, `SELECT value FROM kv WHERE key=?`, schemaVersionKVKey).Scan(&raw)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return 0
	}
	return parseSSSchemaVersion(raw)
}

func parseSSSchemaVersion(raw string) int {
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
