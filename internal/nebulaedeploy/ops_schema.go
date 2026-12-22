package nebulaedeploy

// opsSchemaStmts defines the v1 ops tables (quota/usage monitoring, projects,
// webhooks, event log, maintenance runs). They are appended to ndSchemaStmts
// in init() so schema.go stays untouched and idempotent.
var opsSchemaStmts = []string{
	`CREATE TABLE IF NOT EXISTS nd_projects (
  id TEXT PRIMARY KEY,
  user TEXT NOT NULL DEFAULT 'admin',
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT NOT NULL DEFAULT '',
  UNIQUE(user, name)
)`,
	`CREATE TABLE IF NOT EXISTS nd_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  app_id TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
)`,
	`CREATE INDEX IF NOT EXISTS ix_nd_events_ts ON nd_events(created_at DESC)`,
	`CREATE TABLE IF NOT EXISTS nd_webhooks (
  id TEXT PRIMARY KEY,
  user TEXT NOT NULL DEFAULT 'admin',
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  events_json TEXT NOT NULL DEFAULT '[]',
  secret_enc TEXT NOT NULL DEFAULT '',
  secret_hint TEXT NOT NULL DEFAULT '',
  timeout_ms INTEGER NOT NULL DEFAULT 5000,
  max_attempts INTEGER NOT NULL DEFAULT 4,
  retry_base_ms INTEGER NOT NULL DEFAULT 500,
  enabled INTEGER NOT NULL DEFAULT 1,
  allow_private INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT NOT NULL DEFAULT ''
)`,
	`CREATE TABLE IF NOT EXISTS nd_webhook_deliveries (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL,
  event_id TEXT NOT NULL DEFAULT '',
  event_type TEXT NOT NULL,
  url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 4,
  last_status_code INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  request_body TEXT NOT NULL DEFAULT '',
  response_body TEXT NOT NULL DEFAULT '',
  next_attempt_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  signature TEXT NOT NULL DEFAULT ''
)`,
	`CREATE INDEX IF NOT EXISTS ix_nd_webhook_deliveries_wh ON nd_webhook_deliveries(webhook_id, created_at DESC)`,
	`CREATE INDEX IF NOT EXISTS ix_nd_webhook_deliveries_due ON nd_webhook_deliveries(status, next_attempt_at)`,
	`CREATE TABLE IF NOT EXISTS nd_usage_samples (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  app_id TEXT NOT NULL DEFAULT '',
  user TEXT NOT NULL DEFAULT 'admin',
  releases_bytes INTEGER NOT NULL DEFAULT 0,
  data_bytes INTEGER NOT NULL DEFAULT 0,
  backups_bytes INTEGER NOT NULL DEFAULT 0,
  logs_bytes INTEGER NOT NULL DEFAULT 0,
  db_bytes INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  disk_total_bytes INTEGER NOT NULL DEFAULT 0,
  disk_used_bytes INTEGER NOT NULL DEFAULT 0,
  disk_free_bytes INTEGER NOT NULL DEFAULT 0,
  disk_used_pct REAL NOT NULL DEFAULT 0,
  over_quota INTEGER NOT NULL DEFAULT 0,
  quota_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
)`,
	`CREATE INDEX IF NOT EXISTS ix_nd_usage_samples_app ON nd_usage_samples(app_id, ts DESC)`,
	`CREATE TABLE IF NOT EXISTS nd_maintenance_runs (
  id TEXT PRIMARY KEY,
  task TEXT NOT NULL,
  trigger TEXT NOT NULL DEFAULT 'schedule',
  status TEXT NOT NULL DEFAULT 'running',
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  result_json TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT ''
)`,
	`CREATE INDEX IF NOT EXISTS ix_nd_maintenance_runs_task ON nd_maintenance_runs(task, started_at DESC)`,
}

func init() {
	ndSchemaStmts = append(ndSchemaStmts, opsSchemaStmts...)
}
