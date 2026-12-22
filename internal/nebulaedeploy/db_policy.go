package nebulaedeploy

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

/* ---------------- additive schema for db v1 ---------------- */

func (a *App) ensureDBSchema(ctx context.Context, db interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}) error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS nd_backup_meta (
  backup_id TEXT PRIMARY KEY,
  label TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
)`,
		`CREATE TABLE IF NOT EXISTS nd_db_policies (
  db_id TEXT PRIMARY KEY,
  retention_days INTEGER NOT NULL DEFAULT 0,
  daily_enabled INTEGER NOT NULL DEFAULT -1,
  updated_at TEXT NOT NULL DEFAULT ''
)`,
		`CREATE TABLE IF NOT EXISTS nd_db_alerts (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'warning',
  db_id TEXT NOT NULL DEFAULT '',
  app_id TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  acked_at TEXT NOT NULL DEFAULT ''
)`,
		`CREATE INDEX IF NOT EXISTS ix_nd_db_alerts_ts ON nd_db_alerts(ts DESC)`,
		`CREATE TABLE IF NOT EXISTS nd_maintenance_state (
  name TEXT PRIMARY KEY,
  last_run_date TEXT NOT NULL DEFAULT '',
  last_run_at TEXT NOT NULL DEFAULT '',
  last_status TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT ''
)`,
	}
	for _, stmt := range stmts {
		if _, err := db.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}
	return nil
}

/* ---------------- settings helpers ---------------- */

var reBackupSchedule = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)

func parseBackupSchedule(s string) (hour, minute int, err error) {
	s = strings.TrimSpace(s)
	if !reBackupSchedule.MatchString(s) {
		return 0, 0, errors.New("备份时间格式需为 HH:MM（00:00–23:59）")
	}
	parts := strings.SplitN(s, ":", 2)
	hour, _ = strconv.Atoi(parts[0])
	minute, _ = strconv.Atoi(parts[1])
	return hour, minute, nil
}

func effectiveBackupSchedule(s *Settings) string {
	if s != nil && strings.TrimSpace(s.BackupSchedule) != "" {
		if _, _, err := parseBackupSchedule(s.BackupSchedule); err == nil {
			return strings.TrimSpace(s.BackupSchedule)
		}
	}
	return "03:00"
}

func effectiveRetentionDaysGlobal(s *Settings) int {
	if s != nil && s.BackupRetentionDays > 0 {
		return s.BackupRetentionDays
	}
	return 7
}

/* ---------------- per-db backup policy ---------------- */

// DBBackupPolicy is the effective backup/retention policy for one database.
type DBBackupPolicy struct {
	DBID                   string `json:"dbId"`
	RetentionDays          int    `json:"retentionDays"`          // 0 = inherit global
	DailyEnabled           *bool  `json:"dailyEnabled,omitempty"` // nil = inherit
	EffectiveRetentionDays int    `json:"effectiveRetentionDays"`
	EffectiveDailyEnabled  bool   `json:"effectiveDailyEnabled"`
}

func readDBPolicyRow(ctx context.Context, db interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}, dbID string) (retentionDays int, dailyEnabled int, ok bool) {
	rows, err := db.QueryContext(ctx, `SELECT retention_days, daily_enabled FROM nd_db_policies WHERE db_id=?`, dbID)
	if err != nil {
		return 0, -1, false
	}
	defer rows.Close()
	if rows.Next() {
		if rows.Scan(&retentionDays, &dailyEnabled) == nil {
			return retentionDays, dailyEnabled, true
		}
	}
	return 0, -1, false
}

func computeEffectivePolicy(d *Database, retentionDays, dailyEnabled int, settings *Settings) *DBBackupPolicy {
	globalDays := effectiveRetentionDaysGlobal(settings)
	eff := globalDays
	if retentionDays > 0 {
		eff = retentionDays
	}
	enabled := true
	if d.Mode == "external" {
		enabled = settings != nil && settings.ExternalDailyBackups
	}
	var ptr *bool
	switch dailyEnabled {
	case 0:
		v := false
		ptr = &v
		enabled = false
	case 1:
		v := true
		ptr = &v
		enabled = true
	}
	return &DBBackupPolicy{
		DBID: d.ID, RetentionDays: retentionDays, DailyEnabled: ptr,
		EffectiveRetentionDays: eff, EffectiveDailyEnabled: enabled,
	}
}

func (a *App) dbPolicyFor(ctx context.Context, d *Database, settings *Settings) *DBBackupPolicy {
	if d == nil {
		return nil
	}
	ret, daily := 0, -1
	if hdb := a.currentDB(); hdb != nil {
		ret, daily, _ = readDBPolicyRow(ctx, hdb, d.ID)
	}
	return computeEffectivePolicy(d, ret, daily, settings)
}

func (a *App) listBackupPolicies(ctx context.Context) (map[string]any, *apiError) {
	settings, _ := a.loadSettings(ctx)
	dbs, err := a.listDatabases(ctx, "admin")
	if err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "查询数据库列表失败", nil)
	}
	items := []*DBBackupPolicy{}
	for i := range dbs {
		d := &dbs[i]
		p := a.dbPolicyFor(ctx, d, settings)
		items = append(items, p)
	}
	return map[string]any{
		"schedule":             effectiveBackupSchedule(settings),
		"retentionDays":        effectiveRetentionDaysGlobal(settings),
		"externalDailyBackups": settings != nil && settings.ExternalDailyBackups,
		"perDatabase":          items,
		"nextScheduledLocal":   nextScheduledRun(effectiveBackupSchedule(settings), time.Now()).Format("2006-01-02 15:04"),
		"serverTimeLocal":      time.Now().Format("2006-01-02T15:04:05"),
		"timezone":             time.Now().Format("MST"),
	}, nil
}

func nextScheduledRun(schedule string, now time.Time) time.Time {
	h, m, err := parseBackupSchedule(schedule)
	if err != nil {
		h, m = 3, 0
	}
	t := time.Date(now.Year(), now.Month(), now.Day(), h, m, 0, 0, now.Location())
	if !t.After(now) {
		t = t.Add(24 * time.Hour)
	}
	return t
}

// PatchBackupPolicyBody is the PATCH /console/backup-policy request body.
type PatchBackupPolicyBody struct {
	Schedule             *string `json:"schedule"`
	RetentionDays        *int    `json:"retentionDays"`
	ExternalDailyBackups *bool   `json:"externalDailyBackups"`
	PerDatabase          map[string]struct {
		RetentionDays *int  `json:"retentionDays"`
		DailyEnabled  *bool `json:"dailyEnabled"`
	} `json:"perDatabase"`
}

func (a *App) patchBackupPolicy(ctx context.Context, body PatchBackupPolicyBody) *apiError {
	hdb := a.currentDB()
	if hdb == nil {
		return newAPIError(503, "ND_E_DB_UNAVAILABLE", errDBNotReady.Error(), nil)
	}
	settings, _ := a.loadSettings(ctx)
	cur := *settings
	if body.Schedule != nil {
		s := strings.TrimSpace(*body.Schedule)
		if _, _, err := parseBackupSchedule(s); err != nil {
			return newAPIError(400, "ND_E_VALIDATION", err.Error(), map[string]any{"field": "schedule"})
		}
		cur.BackupSchedule = s
	}
	if body.RetentionDays != nil {
		if *body.RetentionDays < 1 || *body.RetentionDays > 365 {
			return newAPIError(400, "ND_E_VALIDATION", "备份保留天数需在 1–365 之间", map[string]any{"field": "retentionDays"})
		}
		cur.BackupRetentionDays = *body.RetentionDays
	}
	if body.ExternalDailyBackups != nil {
		cur.ExternalDailyBackups = *body.ExternalDailyBackups
	}
	for dbID, p := range body.PerDatabase {
		d, _ := a.getDatabase(ctx, dbID)
		if d == nil {
			return newAPIError(404, "ND_E_DB_NOT_FOUND", "数据库不存在："+dbID, map[string]any{"dbId": dbID})
		}
		if p.RetentionDays != nil && (*p.RetentionDays < 0 || *p.RetentionDays > 365) {
			return newAPIError(400, "ND_E_VALIDATION", "备份保留天数需在 0–365 之间（0 表示继承全局）", map[string]any{"field": "perDatabase." + dbID + ".retentionDays"})
		}
		ret, daily, ok := readDBPolicyRow(ctx, hdb, dbID)
		if !ok {
			ret, daily = 0, -1
		}
		if p.RetentionDays != nil {
			ret = *p.RetentionDays
		}
		if p.DailyEnabled != nil {
			if *p.DailyEnabled {
				daily = 1
			} else {
				daily = 0
			}
		}
		if _, err := hdb.ExecContext(ctx, `INSERT INTO nd_db_policies(db_id,retention_days,daily_enabled,updated_at) VALUES(?,?,?,?)
ON CONFLICT(db_id) DO UPDATE SET retention_days=excluded.retention_days, daily_enabled=excluded.daily_enabled, updated_at=excluded.updated_at`,
			dbID, ret, daily, nowISO()); err != nil {
			return newAPIError(500, "ND_E_INTERNAL", "保存备份策略失败", nil)
		}
	}
	if err := a.saveSettings(ctx, cur); err != nil {
		return newAPIError(500, "ND_E_INTERNAL", "保存设置失败", nil)
	}
	a.audit(ctx, "console", "", "", "update_backup_policy", RiskAuto, true, "更新数据库备份与保留策略", map[string]any{
		"schedule": effectiveBackupSchedule(&cur), "retentionDays": effectiveRetentionDaysGlobal(&cur),
		"externalDailyBackups": cur.ExternalDailyBackups, "databases": mapKeysAny(body.PerDatabase),
	})
	return nil
}

func mapKeysAny[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

/* ---------------- alerts ---------------- */

// DBAlert is one database/backup alert row.
type DBAlert struct {
	ID       string         `json:"id"`
	TS       string         `json:"ts"`
	Kind     string         `json:"kind"`
	Severity string         `json:"severity"`
	DBID     string         `json:"dbId,omitempty"`
	AppID    string         `json:"appId,omitempty"`
	Message  string         `json:"message"`
	Meta     map[string]any `json:"meta,omitempty"`
	AckedAt  string         `json:"ackedAt,omitempty"`
}

func (a *App) recordDBAlert(ctx context.Context, kind, severity string, d *Database, message string, meta map[string]any) {
	hdb := a.currentDB()
	if hdb == nil {
		return
	}
	if severity == "" {
		severity = "warning"
	}
	cleanMsg := RedactString(message)
	cleanMeta := RedactMap(meta)
	if cleanMeta == nil {
		cleanMeta = map[string]any{}
	}
	al := &DBAlert{ID: newID("alr"), TS: nowISO(), Kind: kind, Severity: severity, Message: cleanMsg, Meta: cleanMeta}
	if d != nil {
		al.DBID = d.ID
		al.AppID = d.AppID
		cleanMeta["dbId"] = d.ID
		cleanMeta["dbName"] = d.Name
		cleanMeta["engine"] = d.Engine
		cleanMeta["mode"] = d.Mode
	}
	_, err := hdb.ExecContext(ctx, `INSERT INTO nd_db_alerts(id,ts,kind,severity,db_id,app_id,message,meta_json,acked_at) VALUES(?,?,?,?,?,?,?,?,?)`,
		al.ID, al.TS, al.Kind, al.Severity, al.DBID, al.AppID, al.Message, marshalJSON(cleanMeta), "")
	if err != nil {
		return
	}
	payload := map[string]any{"alertId": al.ID, "kind": kind, "severity": severity, "message": cleanMsg}
	for k, v := range cleanMeta {
		payload[k] = v
	}
	a.event("deploy."+kind, payload)
}

func (a *App) listDBAlerts(ctx context.Context, kind, dbID string, unackedOnly bool, limit int) ([]DBAlert, int, error) {
	hdb := a.currentDB()
	if hdb == nil {
		return nil, 0, errDBNotReady
	}
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	q := `SELECT id,ts,kind,severity,db_id,app_id,message,meta_json,acked_at FROM nd_db_alerts WHERE 1=1`
	args := []any{}
	if kind != "" {
		q += ` AND kind=?`
		args = append(args, kind)
	}
	if dbID != "" {
		q += ` AND db_id=?`
		args = append(args, dbID)
	}
	if unackedOnly {
		q += ` AND acked_at=''`
	}
	q += ` ORDER BY ts DESC LIMIT ?`
	args = append(args, limit)
	rows, err := hdb.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []DBAlert{}
	for rows.Next() {
		var al DBAlert
		var meta string
		if err := rows.Scan(&al.ID, &al.TS, &al.Kind, &al.Severity, &al.DBID, &al.AppID, &al.Message, &meta, &al.AckedAt); err != nil {
			continue
		}
		unmarshalJSON(meta, &al.Meta)
		out = append(out, al)
	}
	var unacked int
	_ = queryRowContext(ctx, hdb, `SELECT COUNT(1) FROM nd_db_alerts WHERE acked_at=''`).Scan(&unacked)
	return out, unacked, nil
}

func (a *App) ackDBAlert(ctx context.Context, id string) (bool, error) {
	hdb := a.currentDB()
	if hdb == nil {
		return false, errDBNotReady
	}
	res, err := hdb.ExecContext(ctx, `UPDATE nd_db_alerts SET acked_at=? WHERE id=? AND acked_at=''`, nowISO(), id)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	if n > 0 {
		return true, nil
	}
	var exists int
	_ = queryRowContext(ctx, hdb, `SELECT COUNT(1) FROM nd_db_alerts WHERE id=?`).Scan(&exists)
	return false, nil
}

func (a *App) ackAllDBAlerts(ctx context.Context) (int64, error) {
	hdb := a.currentDB()
	if hdb == nil {
		return 0, errDBNotReady
	}
	res, err := hdb.ExecContext(ctx, `UPDATE nd_db_alerts SET acked_at=? WHERE acked_at=''`, nowISO())
	if err != nil {
		return 0, err
	}
	n, _ := res.RowsAffected()
	return n, nil
}

/* ---------------- dumps manifest ---------------- */

// writeDumpsManifest writes databases/<db>/dumps/manifest.json listing every
// backup (name, kind, size, sha256, label, expiry) for external inspection.
func (a *App) writeDumpsManifest(ctx context.Context, d *Database) error {
	if d == nil {
		return nil
	}
	dir := a.dbDumpsDir(d)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	settings, _ := a.loadSettings(ctx)
	pol := a.dbPolicyFor(ctx, d, settings)
	days := effectiveRetentionDaysGlobal(settings)
	if pol != nil && pol.EffectiveRetentionDays > 0 {
		days = pol.EffectiveRetentionDays
	}
	list, _ := a.listBackups(ctx, d.ID)
	type manifestItem struct {
		ID        string `json:"id"`
		File      string `json:"file"`
		Kind      string `json:"kind"`
		Status    string `json:"status"`
		SizeBytes int64  `json:"sizeBytes"`
		SHA256    string `json:"sha256,omitempty"`
		Label     string `json:"label,omitempty"`
		CreatedAt string `json:"createdAt"`
		ExpiresAt string `json:"expiresAt,omitempty"`
	}
	items := []manifestItem{}
	for _, b := range list {
		it := manifestItem{ID: b.ID, File: b.File, Kind: b.Kind, Status: b.Status, SizeBytes: b.SizeBytes, SHA256: b.SHA256, Label: b.Label, CreatedAt: b.CreatedAt}
		if t, ok := parseISO(b.CreatedAt); ok {
			it.ExpiresAt = t.Add(time.Duration(days) * 24 * time.Hour).Format("2006-01-02T15:04:05.000Z")
		}
		items = append(items, it)
	}
	manifest := map[string]any{
		"dbId": d.ID, "name": d.Name, "engine": d.Engine, "mode": d.Mode,
		"generatedAt": nowISO(), "retentionDays": days, "backups": items,
	}
	raw, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "manifest.json"), raw, 0o600)
}

/* ---------------- retention pruning ---------------- */

// pruneBackupsByRetention removes expired automatic backups per database
// policy and raises db.backup.expired alerts.
func (a *App) pruneBackupsByRetention(ctx context.Context, now time.Time) (pruned int, alerts int) {
	hdb := a.currentDB()
	if hdb == nil {
		return 0, 0
	}
	settings, _ := a.loadSettings(ctx)
	dbs, err := a.listDatabases(ctx, "admin")
	if err != nil {
		return 0, 0
	}
	for i := range dbs {
		d := &dbs[i]
		pol := a.dbPolicyFor(ctx, d, settings)
		days := effectiveRetentionDaysGlobal(settings)
		if pol != nil && pol.EffectiveRetentionDays > 0 {
			days = pol.EffectiveRetentionDays
		}
		cutoff := now.Add(-time.Duration(days) * 24 * time.Hour)
		list, _ := a.listBackups(ctx, d.ID)
		changed := false
		for _, b := range list {
			if b.Kind == "manual" {
				continue
			}
			created, ok := parseISO(b.CreatedAt)
			if !ok || !created.Before(cutoff) {
				continue
			}
			if b.File != "" {
				_ = os.Remove(filepath.Join(a.dbDumpsDir(d), filepath.Base(b.File)))
			}
			a.deleteBackupRow(ctx, b.ID)
			changed = true
			pruned++
			ageDays := int(now.Sub(created).Hours() / 24)
			meta := map[string]any{
				"backupId": b.ID, "file": b.File, "kind": b.Kind, "retentionDays": days, "ageDays": ageDays,
			}
			a.recordDBAlert(ctx, "db.backup.expired", "warning", d,
				"数据库 "+d.Name+" 的备份 "+b.File+" 已超过保留期（"+strconv.Itoa(days)+" 天）并被清理", meta)
			alerts++
			a.audit(ctx, "system", "", d.AppID, "db_backup_expired", RiskAuto, true,
				"清理过期备份 "+d.Name+"（"+b.File+"，"+strconv.Itoa(days)+" 天保留）", map[string]any{"dbId": d.ID, "backupId": b.ID, "kind": b.Kind})
		}
		if changed {
			_ = a.writeDumpsManifest(ctx, d)
		}
	}
	return pruned, alerts
}

/* ---------------- daily backups & maintenance ---------------- */

// localDayStartISO returns the UTC ISO timestamp of local midnight today.
func localDayStartISO(now time.Time) string {
	y, m, d := now.Date()
	start := time.Date(y, m, d, 0, 0, 0, 0, now.Location())
	return start.UTC().Format("2006-01-02T15:04:05.000Z")
}

// executeDailyBackups backs up every eligible database once per local day
// (force bypasses the once-per-day checks).
func (a *App) executeDailyBackups(ctx context.Context, force bool) (created, failed, skipped int) {
	settings, _ := a.loadSettings(ctx)
	dbs, err := a.listDatabases(ctx, "admin")
	if err != nil {
		return 0, 0, 0
	}
	dayStart := localDayStartISO(time.Now())
	for i := range dbs {
		d := &dbs[i]
		if d.DeletedAt != "" {
			continue
		}
		pol := a.dbPolicyFor(ctx, d, settings)
		if pol != nil && !pol.EffectiveDailyEnabled {
			skipped++
			continue
		}
		if d.Mode == "managed" && d.Status != "running" {
			skipped++
			continue
		}
		if !force {
			existing, _ := a.listBackups(ctx, d.ID)
			doneToday := false
			for _, b := range existing {
				if b.Kind == "daily" && b.Status == "done" && b.CreatedAt >= dayStart {
					doneToday = true
					break
				}
			}
			if doneToday {
				skipped++
				continue
			}
		}
		b, apiErr := a.backupDatabase(ctx, d, "daily")
		if apiErr != nil {
			failed++
			continue
		}
		created++
		a.audit(ctx, "system", "", d.AppID, "db_backup", RiskAuto, true, "每日备份数据库 "+d.Name+"（"+b.File+"）", map[string]any{"dbId": d.ID, "backupId": b.ID, "kind": "daily"})
	}
	return created, failed, skipped
}

func (a *App) setMaintenanceState(ctx context.Context, name, date, status, errMsg string) {
	hdb := a.currentDB()
	if hdb == nil {
		return
	}
	_, _ = hdb.ExecContext(ctx, `INSERT INTO nd_maintenance_state(name,last_run_date,last_run_at,last_status,last_error) VALUES(?,?,?,?,?)
ON CONFLICT(name) DO UPDATE SET last_run_date=excluded.last_run_date,last_run_at=excluded.last_run_at,last_status=excluded.last_status,last_error=excluded.last_error`,
		name, date, nowISO(), status, RedactString(errMsg))
}

func (a *App) getMaintenanceState(ctx context.Context, name string) (date, at, status, errMsg string) {
	hdb := a.currentDB()
	if hdb == nil {
		return
	}
	_ = queryRowContext(ctx, hdb, `SELECT last_run_date,last_run_at,last_status,last_error FROM nd_maintenance_state WHERE name=?`, name).
		Scan(&date, &at, &status, &errMsg)
	return
}

// maybeRunScheduledBackups triggers daily backups + retention once per local
// day once the configured HH:MM schedule has passed. Called on every
// maintenance tick.
func (a *App) maybeRunScheduledBackups(ctx context.Context) {
	a.maintMu.Lock()
	defer a.maintMu.Unlock()
	settings, _ := a.loadSettings(ctx)
	h, m, _ := parseBackupSchedule(effectiveBackupSchedule(settings))
	now := time.Now()
	today := now.Format("2006-01-02")
	date, _, _, _ := a.getMaintenanceState(ctx, "daily_backups")
	if date == today {
		return
	}
	nowMin := now.Hour()*60 + now.Minute()
	schedMin := h*60 + m
	if nowMin < schedMin {
		return
	}
	windowMin := envInt("NEBULA_DEPLOY_BACKUP_WINDOW_MIN", 60)
	if windowMin < 1 {
		windowMin = 60
	}
	// Only run in the catch-up window after the scheduled time (e.g. 03:00–03:59);
	// a server started later in the day waits for the next scheduled run (or the
	// manual maintenance API).
	if nowMin >= schedMin+windowMin {
		return
	}
	created, failed, skipped := a.executeDailyBackups(ctx, false)
	pruned, alerts := a.pruneBackupsByRetention(ctx, now.UTC())
	status := "ok"
	if failed > 0 {
		status = "partial"
	}
	a.setMaintenanceState(ctx, "daily_backups", today, status,
		"created="+strconv.Itoa(created)+" failed="+strconv.Itoa(failed)+" skipped="+strconv.Itoa(skipped)+" pruned="+strconv.Itoa(pruned)+" alerts="+strconv.Itoa(alerts))
	if failed > 0 {
		a.recordDBAlert(ctx, "db.backup.failed", "error", nil,
			"每日备份任务有 "+strconv.Itoa(failed)+" 个数据库备份失败（成功 "+strconv.Itoa(created)+" 个）", map[string]any{"task": "daily_backups"})
	}
}

// RunMaintenance executes maintenance tasks on demand.
func (a *App) RunMaintenance(ctx context.Context, tasks []string, force bool) map[string]any {
	if len(tasks) == 0 {
		tasks = []string{"all"}
	}
	results := map[string]any{}
	want := func(name string) bool {
		for _, t := range tasks {
			t = strings.ToLower(strings.TrimSpace(t))
			if t == "all" || t == name {
				return true
			}
		}
		return false
	}
	now := time.Now()
	if want("daily_backups") {
		a.maintMu.Lock()
		created, failed, skipped := a.executeDailyBackups(ctx, force)
		status := "ok"
		if failed > 0 {
			status = "partial"
		}
		a.setMaintenanceState(ctx, "daily_backups", now.Format("2006-01-02"), status,
			"created="+strconv.Itoa(created)+" failed="+strconv.Itoa(failed)+" skipped="+strconv.Itoa(skipped))
		a.maintMu.Unlock()
		results["daily_backups"] = map[string]any{"created": created, "failed": failed, "skipped": skipped}
	}
	if want("retention") {
		pruned, alerts := a.pruneBackupsByRetention(ctx, now.UTC())
		results["retention"] = map[string]any{"pruned": pruned, "alerts": alerts}
	}
	if want("snapshots") {
		a.gcSnapshotsAndBackups(ctx)
		results["snapshots"] = map[string]any{"ran": true}
	}
	results["ranAt"] = nowISO()
	return results
}

// listAllBackups returns enriched backups across databases for the Console API.
func (a *App) listAllBackups(ctx context.Context, dbID string) ([]map[string]any, map[string]any, error) {
	hdb := a.currentDB()
	if hdb == nil {
		return nil, nil, errDBNotReady
	}
	settings, _ := a.loadSettings(ctx)
	dbs, err := a.listDatabases(ctx, "admin")
	if err != nil {
		return nil, nil, err
	}
	byID := map[string]*Database{}
	for i := range dbs {
		byID[dbs[i].ID] = &dbs[i]
	}
	items := []map[string]any{}
	summary := map[string]any{"total": 0, "done": 0, "failed": 0, "expired": 0, "sizeBytes": int64(0), "byKind": map[string]int{}}
	byKind := map[string]int{}
	now := time.Now().UTC()
	for id, d := range byID {
		if dbID != "" && id != dbID {
			continue
		}
		pol := a.dbPolicyFor(ctx, d, settings)
		days := effectiveRetentionDaysGlobal(settings)
		if pol != nil && pol.EffectiveRetentionDays > 0 {
			days = pol.EffectiveRetentionDays
		}
		list, _ := a.listBackups(ctx, id)
		for _, b := range list {
			exp := ""
			expired := false
			if t, ok := parseISO(b.CreatedAt); ok {
				et := t.Add(time.Duration(days) * 24 * time.Hour)
				exp = et.Format("2006-01-02T15:04:05.000Z")
				if b.Kind != "manual" && now.After(et) {
					expired = true
				}
			}
			row := map[string]any{
				"id": b.ID, "dbId": b.DBID, "dbName": d.Name, "engine": d.Engine, "mode": d.Mode,
				"file": b.File, "sizeBytes": b.SizeBytes, "sha256": b.SHA256, "kind": b.Kind, "status": b.Status,
				"label": b.Label, "createdAt": b.CreatedAt, "expiresAt": exp, "expired": expired, "retentionDays": days,
			}
			items = append(items, row)
			byKind[b.Kind]++
			summary["total"] = summary["total"].(int) + 1
			if b.Status == "done" {
				summary["done"] = summary["done"].(int) + 1
				summary["sizeBytes"] = summary["sizeBytes"].(int64) + b.SizeBytes
			} else if b.Status == "failed" {
				summary["failed"] = summary["failed"].(int) + 1
			}
			if expired {
				summary["expired"] = summary["expired"].(int) + 1
			}
		}
	}
	summary["byKind"] = byKind
	// newest first
	for i := 0; i < len(items); i++ {
		for j := i + 1; j < len(items); j++ {
			if cellString(items[j]["createdAt"]) > cellString(items[i]["createdAt"]) {
				items[i], items[j] = items[j], items[i]
			}
		}
	}
	return items, summary, nil
}
