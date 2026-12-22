package nebulaedeploy

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

const (
	schemaVersion      = 1
	schemaVersionKVKey = "deploy.schemaVersion"
)

var errSchemaTooNew = errors.New("数据库 schema 版本高于当前程序，拒绝服务")

// ndSchemaStmts creates every nd_* table (contract §9.3). Idempotent.
var ndSchemaStmts = []string{
	`CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT ''
)`,
	`CREATE TABLE IF NOT EXISTS nd_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`,
	`CREATE TABLE IF NOT EXISTS nd_tokens (
  id TEXT PRIMARY KEY,
  user TEXT NOT NULL DEFAULT 'admin',
  name TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'deployer',
  scopes_json TEXT NOT NULL DEFAULT '{}',
  prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL DEFAULT '',
  revoked_at TEXT NOT NULL DEFAULT '',
  last_used_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
)`,
	`CREATE TABLE IF NOT EXISTS nd_apps (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  user TEXT NOT NULL DEFAULT 'admin',
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT 'prod',
  stack TEXT NOT NULL DEFAULT 'static',
  status TEXT NOT NULL DEFAULT 'stopped',
  current_version INTEGER NOT NULL DEFAULT 0,
  previous_version INTEGER NOT NULL DEFAULT 0,
  port INTEGER NOT NULL DEFAULT 0,
  runtime TEXT NOT NULL DEFAULT 'docker',
  quota_json TEXT NOT NULL DEFAULT '{}',
  manifest_yaml TEXT NOT NULL DEFAULT '',
  runtime_json TEXT NOT NULL DEFAULT '{}',
  data_size_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT NOT NULL DEFAULT '',
  UNIQUE(user, name)
)`,
	`CREATE TABLE IF NOT EXISTS nd_ports (
  port INTEGER PRIMARY KEY,
  app_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'app',
  reserved_until TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
)`,
	`CREATE TABLE IF NOT EXISTS nd_deployments (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'deploy',
  status TEXT NOT NULL,
  bundle_id TEXT NOT NULL DEFAULT '',
  changed_json TEXT NOT NULL DEFAULT '{}',
  snapshot_id TEXT NOT NULL DEFAULT '',
  stages_json TEXT NOT NULL DEFAULT '[]',
  health_json TEXT NOT NULL DEFAULT '{}',
  error_code TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  error_detail_json TEXT NOT NULL DEFAULT '{}',
  rollback_to INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL DEFAULT ''
)`,
	`CREATE INDEX IF NOT EXISTS ix_nd_deployments_app ON nd_deployments(app_id, started_at DESC)`,
	`CREATE TABLE IF NOT EXISTS nd_releases (
  app_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  bundle_id TEXT NOT NULL,
  bundle_json TEXT NOT NULL DEFAULT '{}',
  hashes_json TEXT NOT NULL DEFAULT '{}',
  path TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  PRIMARY KEY(app_id, version)
)`,
	`CREATE TABLE IF NOT EXISTS nd_snapshots (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'pre-deploy',
  from_version INTEGER NOT NULL DEFAULT 0,
  label TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL,
  data_sha256 TEXT NOT NULL DEFAULT '',
  dbs_json TEXT NOT NULL DEFAULT '[]',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL DEFAULT ''
)`,
	`CREATE INDEX IF NOT EXISTS ix_nd_snapshots_app ON nd_snapshots(app_id, created_at DESC)`,
	`CREATE TABLE IF NOT EXISTS nd_migrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  db_key TEXT NOT NULL DEFAULT 'main',
  status TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  error TEXT NOT NULL DEFAULT ''
)`,
	`CREATE TABLE IF NOT EXISTS nd_databases (
  id TEXT PRIMARY KEY,
  user TEXT NOT NULL DEFAULT 'admin',
  name TEXT NOT NULL,
  engine TEXT NOT NULL DEFAULT 'postgres',
  mode TEXT NOT NULL DEFAULT 'managed',
  version TEXT NOT NULL DEFAULT '',
  app_id TEXT NOT NULL DEFAULT '',
  container TEXT NOT NULL DEFAULT '',
  port INTEGER NOT NULL DEFAULT 0,
  db_name TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  password_enc TEXT NOT NULL DEFAULT '',
  external_url_enc TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'creating',
  quota_mb INTEGER NOT NULL DEFAULT 1024,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT NOT NULL DEFAULT '',
  UNIQUE(user, name)
)`,
	`CREATE TABLE IF NOT EXISTS nd_app_databases (
  app_id TEXT NOT NULL,
  db_key TEXT NOT NULL,
  db_id TEXT NOT NULL,
  env_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  PRIMARY KEY(app_id, db_key)
)`,
	`CREATE TABLE IF NOT EXISTS nd_backups (
  id TEXT PRIMARY KEY,
  db_id TEXT NOT NULL,
  file TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'manual',
  status TEXT NOT NULL DEFAULT 'done',
  created_at TEXT NOT NULL
)`,
	`CREATE TABLE IF NOT EXISTS nd_domains (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  domain TEXT NOT NULL UNIQUE,
  is_primary INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending_dns',
  dns_ok INTEGER NOT NULL DEFAULT 0,
  resolved_ips_json TEXT NOT NULL DEFAULT '[]',
  cert_path TEXT NOT NULL DEFAULT '',
  key_path TEXT NOT NULL DEFAULT '',
  cert_expires_at TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  last_check_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  unbound_at TEXT NOT NULL DEFAULT '',
  www INTEGER NOT NULL DEFAULT 0,
  cert_serial TEXT NOT NULL DEFAULT '',
  cert_issuer TEXT NOT NULL DEFAULT ''
)`,
	`CREATE TABLE IF NOT EXISTS nd_confirmations (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL DEFAULT '',
  db_id TEXT NOT NULL DEFAULT '',
  token_id TEXT NOT NULL DEFAULT '',
  user TEXT NOT NULL,
  action TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  risk TEXT NOT NULL DEFAULT 'confirm',
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  requires_second INTEGER NOT NULL DEFAULT 0,
  second_confirmed_at TEXT NOT NULL DEFAULT '',
  result_json TEXT NOT NULL DEFAULT '{}',
  error_code TEXT NOT NULL DEFAULT '',
  error_detail TEXT NOT NULL DEFAULT '',
  confirm_url TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT NOT NULL DEFAULT '',
  decided_by TEXT NOT NULL DEFAULT ''
)`,
	`CREATE INDEX IF NOT EXISTS ix_nd_confirmations_status ON nd_confirmations(status, created_at DESC)`,
	`CREATE TABLE IF NOT EXISTS nd_audit (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  user TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT 'agent',
  token_id TEXT NOT NULL DEFAULT '',
  app_id TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  risk TEXT NOT NULL DEFAULT 'auto',
  ok INTEGER NOT NULL DEFAULT 1,
  summary TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}'
)`,
	`CREATE INDEX IF NOT EXISTS ix_nd_audit_ts ON nd_audit(ts DESC)`,
	`CREATE TABLE IF NOT EXISTS nd_schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
)`,
}

func (a *App) ensureSchema(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	gen := db.Generation()
	a.mu.Lock()
	if a.schemaGen == gen && a.schemaVersion > 0 {
		a.mu.Unlock()
		return nil
	}
	a.mu.Unlock()

	a.schemaMu.Lock()
	defer a.schemaMu.Unlock()
	a.mu.Lock()
	if a.schemaGen == gen && a.schemaVersion > 0 {
		a.mu.Unlock()
		return nil
	}
	a.mu.Unlock()

	// Refuse a database written by a newer build.
	var existing string
	row := queryRowContext(ctx, db, `SELECT value FROM nd_schema_meta WHERE key='version'`)
	if err := row.Scan(&existing); err == nil && strings.TrimSpace(existing) != "" {
		if v, err2 := strconv.Atoi(strings.TrimSpace(existing)); err2 == nil && v > schemaVersion {
			return errSchemaTooNew
		}
	}

	for _, stmt := range ndSchemaStmts {
		if _, err := db.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("初始化部署数据表失败: %w", err)
		}
	}
	if err := a.ensureDBSchema(ctx, db); err != nil {
		return fmt.Errorf("初始化数据库扩展表失败: %w", err)
	}
	// Incremental v1 column additions (idempotent for databases created by MVP).
	for _, c := range [][3]string{
		{"nd_domains", "www", "INTEGER NOT NULL DEFAULT 0"},
		{"nd_domains", "cert_serial", "TEXT NOT NULL DEFAULT ''"},
		{"nd_domains", "cert_issuer", "TEXT NOT NULL DEFAULT ''"},
	} {
		if err := ensureTableColumn(ctx, db, c[0], c[1], c[2]); err != nil {
			return fmt.Errorf("升级部署数据表失败: %w", err)
		}
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO nd_schema_meta(key,value) VALUES('version',?)
ON CONFLICT(key) DO UPDATE SET value=excluded.value`, strconv.Itoa(schemaVersion)); err != nil {
		return err
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO kv(key,value,updated_at) VALUES(?,?,?)
ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`, schemaVersionKVKey, strconv.Itoa(schemaVersion), nowISO()); err != nil {
		// kv may not exist in isolated tests; nd_schema_meta is authoritative.
		_ = err
	}

	a.mu.Lock()
	a.schemaGen = gen
	a.schemaVersion = schemaVersion
	a.mu.Unlock()
	return nil
}

// tx runs fn in a short transaction against the host database.
func (a *App) tx(ctx context.Context, fn func(tx *sql.Tx) error) error {
	if ctx == nil {
		ctx = context.Background()
	}
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}

// ensureTableColumn adds a column to an existing table when missing.
func ensureTableColumn(ctx context.Context, db builtin.DBHandle, table, column, ddl string) error {
	rows, err := db.QueryContext(ctx, `PRAGMA table_info(`+table+`)`)
	if err != nil {
		return err
	}
	found := false
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull int
		var dflt sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err == nil && strings.EqualFold(name, column) {
			found = true
		}
	}
	rows.Close()
	if found {
		return nil
	}
	_, err = db.ExecContext(ctx, `ALTER TABLE `+table+` ADD COLUMN `+column+` `+ddl)
	if err != nil && strings.Contains(strings.ToLower(err.Error()), "duplicate column") {
		return nil
	}
	return err
}
