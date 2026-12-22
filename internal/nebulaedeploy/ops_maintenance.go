package nebulaedeploy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// OpsTaskResult is the per-task result returned by run-now and stored in runs.
type OpsTaskResult struct {
	Task       string         `json:"task"`
	OK         bool           `json:"ok"`
	Status     string         `json:"status"` // ok | failed | skipped
	Skipped    bool           `json:"skipped,omitempty"`
	Reason     string         `json:"reason,omitempty"`
	RunID      string         `json:"runId,omitempty"`
	Trigger    string         `json:"trigger,omitempty"`
	DurationMs int64          `json:"durationMs"`
	Result     map[string]any `json:"result,omitempty"`
	Error      string         `json:"error,omitempty"`
}

// MaintenanceTaskDef describes a registered maintenance task.
type MaintenanceTaskDef struct {
	Name        string
	Description string
	Kind        string // "interval" | "daily"
	IntervalSec int
	Hour        int // for daily tasks (local time, resolved from ops settings)
	TimeoutSec  int
	Run         func(ctx context.Context) (map[string]any, error)
}

func (a *App) maintenanceTaskDefs() []MaintenanceTaskDef {
	return []MaintenanceTaskDef{
		{
			Name: "confirm_expiry", Description: "过期待确认请求归档（每分钟）", Kind: "interval", IntervalSec: 60, TimeoutSec: 30,
			Run: a.taskExpireConfirmations,
		},
		{
			Name: "metrics_sample", Description: "采样磁盘与每应用资源用量，写入 nd_usage_samples 并触发配额/磁盘告警", Kind: "interval", IntervalSec: -1, TimeoutSec: 120,
			Run: a.sampleMetrics,
		},
		{
			Name: "upload_tmp_cleanup", Description: "清理上传临时目录中的过期文件（启动时与每小时）", Kind: "interval", IntervalSec: 3600, TimeoutSec: 120,
			Run: a.taskUploadTmpCleanup,
		},
		{
			Name: "backup_cleanup", Description: "按保留策略清理快照与过期数据库备份（启动时与每小时）", Kind: "interval", IntervalSec: 3600, TimeoutSec: 300,
			Run: a.taskBackupCleanup,
		},
		{
			Name: "daily_backup", Description: "每日托管数据库备份（默认 03:00 本地时间，幂等）", Kind: "daily", Hour: -1, TimeoutSec: 1800,
			Run: a.taskDailyBackup,
		},
		{
			Name: "cert_renew", Description: "每日证书续期检查（30 天内到期自动续期）", Kind: "daily", Hour: -1, TimeoutSec: 600,
			Run: a.taskCertRenew,
		},
	}
}

// resolveTaskSchedule fills dynamic intervals/hours from ops settings.
func (a *App) resolveTaskSchedule(ctx context.Context, def MaintenanceTaskDef) MaintenanceTaskDef {
	ops := a.loadOpsSettings(ctx)
	if def.Name == "metrics_sample" || def.IntervalSec < 0 {
		def.IntervalSec = ops.MetricsIntervalSec
		if def.IntervalSec < 1 {
			def.IntervalSec = 60
		}
	}
	if def.Kind == "daily" && def.Hour < 0 {
		if def.Name == "daily_backup" {
			def.Hour = ops.DailyBackupHour
		} else {
			def.Hour = ops.CertRenewHour
		}
	}
	return def
}

func (a *App) taskExpireConfirmations(ctx context.Context) (map[string]any, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	now := nowISO()
	res, err := db.ExecContext(ctx, `UPDATE nd_confirmations SET status='expired', decided_at=? WHERE status='pending' AND expires_at<>'' AND expires_at < ?`, now, now)
	if err != nil {
		return nil, err
	}
	n, _ := res.RowsAffected()
	// realtime triggers that used to live in the legacy maintenanceLoop.
	a.gcExpiredPreviews(ctx)
	tokens, _ := a.cleanupExpiredTokens(ctx, 30*24*time.Hour)
	return map[string]any{"expired": n, "expiredTokens": tokens}, nil
}

// taskUploadTmpCleanup removes stale files/directories under the deploy tmp dir.
func (a *App) taskUploadTmpCleanup(ctx context.Context) (map[string]any, error) {
	// Test-only knob: simulate a slow task to exercise concurrency protection.
	if ms := envInt("NEBULA_DEPLOY_MAINT_TEST_DELAY_MS", 0); ms > 0 {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(time.Duration(ms) * time.Millisecond):
		}
	}
	ops := a.loadOpsSettings(ctx)
	maxAge := time.Duration(ops.TmpMaxAgeHours) * time.Hour
	if maxAge <= 0 {
		maxAge = 24 * time.Hour
	}
	tmpDir := a.hostPath("/var/lib/nebula/deploy/tmp")
	entries, err := os.ReadDir(tmpDir)
	if err != nil {
		if os.IsNotExist(err) {
			return map[string]any{"path": tmpDir, "removed": 0, "kept": 0, "maxAgeHours": ops.TmpMaxAgeHours}, nil
		}
		return nil, err
	}
	cutoff := time.Now().Add(-maxAge)
	removed, kept := 0, 0
	removedNames := []string{}
	for _, e := range entries {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		info, ierr := e.Info()
		if ierr != nil {
			continue
		}
		if info.ModTime().Before(cutoff) {
			p := filepath.Join(tmpDir, e.Name())
			if e.IsDir() {
				makeTreeWritable(p)
			}
			if rerr := os.RemoveAll(p); rerr == nil {
				removed++
				if len(removedNames) < 20 {
					removedNames = append(removedNames, e.Name())
				}
			}
		} else {
			kept++
		}
	}
	return map[string]any{"path": tmpDir, "removed": removed, "kept": kept, "maxAgeHours": ops.TmpMaxAgeHours, "removedNames": removedNames}, nil
}

func (a *App) taskBackupCleanup(ctx context.Context) (map[string]any, error) {
	a.gcSnapshotsAndBackups(ctx)
	db := a.currentDB()
	snaps, backups := 0, 0
	if db != nil {
		_ = queryRowContext(ctx, db, `SELECT COUNT(1) FROM nd_snapshots`).Scan(&snaps)
		_ = queryRowContext(ctx, db, `SELECT COUNT(1) FROM nd_backups`).Scan(&backups)
	}
	return map[string]any{"snapshotsRemaining": snaps, "backupsRemaining": backups}, nil
}

func (a *App) taskDailyBackup(ctx context.Context) (map[string]any, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	before := 0
	_ = queryRowContext(ctx, db, `SELECT COUNT(1) FROM nd_backups WHERE kind='daily'`).Scan(&before)
	a.executeDailyBackups(ctx, false)
	after := 0
	_ = queryRowContext(ctx, db, `SELECT COUNT(1) FROM nd_backups WHERE kind='daily'`).Scan(&after)
	return map[string]any{"dailyBackupsCreated": after - before, "dailyBackupsTotal": after}, nil
}

func (a *App) taskCertRenew(ctx context.Context) (map[string]any, error) {
	return a.renewExpiringDomainsReport(ctx), nil
}

// renewExpiringDomainsReport renews certificates due under the ops
// CertRenewDays window by delegating to the certificate state machine in
// domain.go (provider issue/renew, proxy reload, audit and domain.active +
// deploy.cert.renewed events).
func (a *App) renewExpiringDomainsReport(ctx context.Context) map[string]any {
	ops := a.loadOpsSettings(ctx)
	days := ops.CertRenewDays
	if days <= 0 {
		days = 30
	}
	summary := a.renewExpiringDomainsWithin(ctx, time.Duration(days)*24*time.Hour)
	return map[string]any{
		"checked": summary.Checked, "renewed": len(summary.Renewed), "failed": len(summary.Failed),
		"renewedDomains": summary.Renewed, "failedDomains": summary.Failed, "errors": summary.Errors,
	}
}

/* ---------------- concurrency protection (in-process + DB lease) ---------------- */

func (a *App) tryClaimTaskInProcess(name string) bool {
	st := a.ops()
	st.schedMu.Lock()
	defer st.schedMu.Unlock()
	if st.taskRunning == nil {
		st.taskRunning = map[string]bool{}
	}
	if st.taskRunning[name] {
		return false
	}
	st.taskRunning[name] = true
	return true
}

func (a *App) releaseTaskInProcess(name string) {
	st := a.ops()
	st.schedMu.Lock()
	delete(st.taskRunning, name)
	st.schedMu.Unlock()
}

const maintLeaseKeyPrefix = "maint.lock."

type maintLease struct {
	Owner     string `json:"owner"`
	ExpiresAt string `json:"expiresAt"`
}

func (a *App) leaseTTL() time.Duration {
	sec := envInt("NEBULA_DEPLOY_MAINT_LEASE_SEC", 900)
	if sec < 10 {
		sec = 10
	}
	return time.Duration(sec) * time.Second
}

// tryClaimTaskLease atomically claims a DB-backed lease for multi-instance
// safety. Returns false when another owner holds an unexpired lease.
func (a *App) tryClaimTaskLease(ctx context.Context, name string) bool {
	db := a.currentDB()
	if db == nil {
		return false
	}
	st := a.ops()
	key := maintLeaseKeyPrefix + name
	now := time.Now().UTC()
	nowStr := now.UTC().Format("2006-01-02T15:04:05.000Z")
	expStr := now.Add(a.leaseTTL()).Format("2006-01-02T15:04:05.000Z")
	claim := marshalJSON(maintLease{Owner: st.instanceID, ExpiresAt: expStr})
	txErr := func() error {
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer func() { _ = tx.Rollback() }()
		var raw string
		row := tx.QueryRowContext(ctx, `SELECT value FROM nd_settings WHERE key=?`, key)
		scanErr := row.Scan(&raw)
		if scanErr == nil && strings.TrimSpace(raw) != "" {
			var cur maintLease
			if json.Unmarshal([]byte(raw), &cur) == nil && cur.Owner != st.instanceID {
				if exp, ok := parseISO(cur.ExpiresAt); ok && exp.After(now) {
					return errLeaseHeld
				}
			}
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO nd_settings(key,value,updated_at) VALUES(?,?,?)
ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`, key, claim, nowStr); err != nil {
			return err
		}
		return tx.Commit()
	}()
	return txErr == nil
}

var errLeaseHeld = errors.New("lease held by another instance")

func (a *App) releaseTaskLease(ctx context.Context, name string) {
	db := a.currentDB()
	if db == nil {
		return
	}
	st := a.ops()
	key := maintLeaseKeyPrefix + name
	_, _ = db.ExecContext(ctx, `DELETE FROM nd_settings WHERE key=? AND value LIKE ?`, key, `%"owner":"`+st.instanceID+`"%`)
}

/* ---------------- run + record ---------------- */

func (a *App) runMaintenanceTask(ctx context.Context, def MaintenanceTaskDef, trigger string) OpsTaskResult {
	res := OpsTaskResult{Task: def.Name, Trigger: trigger}
	start := time.Now()
	if !a.tryClaimTaskInProcess(def.Name) {
		res.OK = true
		res.Status = "skipped"
		res.Skipped = true
		res.Reason = "already_running"
		return res
	}
	defer a.releaseTaskInProcess(def.Name)
	// DB lease uses a short independent context so it is not canceled mid-claim.
	leaseCtx, lcancel := context.WithTimeout(context.Background(), 5*time.Second)
	claimed := a.tryClaimTaskLease(leaseCtx, def.Name)
	lcancel()
	if !claimed {
		res.OK = true
		res.Status = "skipped"
		res.Skipped = true
		res.Reason = "already_running"
		res.DurationMs = time.Since(start).Milliseconds()
		return res
	}
	defer func() {
		rctx, rcancel := context.WithTimeout(context.Background(), 5*time.Second)
		a.releaseTaskLease(rctx, def.Name)
		rcancel()
	}()

	timeout := time.Duration(def.TimeoutSec) * time.Second
	if timeout <= 0 {
		timeout = 300 * time.Second
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	runID := newID("mnt")
	startedAt := nowISO()
	res.RunID = runID
	res.Trigger = trigger
	db := a.currentDB()
	if db != nil {
		_, _ = db.ExecContext(runCtx, `INSERT INTO nd_maintenance_runs(id,task,trigger,status,started_at,finished_at,duration_ms,result_json,error) VALUES(?,?,?,?,?,?,?,?,?)`,
			runID, def.Name, trigger, "running", startedAt, "", 0, "{}", "")
	}
	runErr := func() (err error) {
		defer func() {
			if rec := recover(); rec != nil {
				err = fmt.Errorf("任务异常：%v", rec)
			}
		}()
		out, err := def.Run(runCtx)
		if err == nil {
			res.Result = out
		}
		return err
	}()
	res.DurationMs = time.Since(start).Milliseconds()
	finishedAt := nowISO()
	status := "ok"
	if runErr != nil {
		res.OK = false
		res.Status = "failed"
		res.Error = RedactString(runErr.Error())
		if len(res.Error) > 1000 {
			res.Error = res.Error[:1000]
		}
		status = "failed"
		a.event("maintenance.failed", map[string]any{"task": def.Name, "error": res.Error, "runId": runID, "trigger": trigger})
	} else {
		res.OK = true
		res.Status = "ok"
	}
	if db != nil {
		_, _ = db.ExecContext(context.Background(), `UPDATE nd_maintenance_runs SET status=?,finished_at=?,duration_ms=?,result_json=?,error=? WHERE id=?`,
			status, finishedAt, res.DurationMs, marshalJSON(res.Result), res.Error, runID)
	}
	a.audit(context.Background(), "system", "", "", "maintenance_run", RiskAuto, res.OK, "维护任务 "+def.Name+"（"+trigger+"）："+status, map[string]any{"task": def.Name, "trigger": trigger, "runId": runID, "status": status, "durationMs": res.DurationMs})
	return res
}

// startOpsLoops launches the unified maintenance scheduler and the webhook
// worker. Called from App.maintenanceLoop (app.go).
func (a *App) startOpsLoops(ctx context.Context) {
	go a.webhookLoop(ctx)
	a.schedulerLoop(ctx)
}

func schedulerTickMs() time.Duration {
	ms := envInt("NEBULA_DEPLOY_MAINT_TICK_MS", 1000)
	if ms < 50 {
		ms = 50
	}
	return time.Duration(ms) * time.Millisecond
}

// schedulerLoop is the unified maintenance scheduler: due tasks are executed
// serially each tick with per-task concurrency protection and run history.
func (a *App) schedulerLoop(ctx context.Context) {
	st := a.ops()
	tick := schedulerTickMs()
	st.schedMu.Lock()
	st.schedRunning = true
	st.schedStarted = nowISO()
	st.schedMu.Unlock()
	defer func() {
		st.schedMu.Lock()
		st.schedRunning = false
		st.schedMu.Unlock()
	}()
	ticker := time.NewTicker(tick)
	defer ticker.Stop()
	runDue := func() {
		defs := a.maintenanceTaskDefs()
		now := time.Now()
		for _, rawDef := range defs {
			if ctx.Err() != nil {
				return
			}
			def := a.resolveTaskSchedule(ctx, rawDef)
			if !a.taskDue(ctx, def, now) {
				continue
			}
			a.runMaintenanceTask(ctx, def, "schedule")
		}
	}
	runDue()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			st.schedMu.Lock()
			st.tickCount++
			st.lastTickAt = nowISO()
			st.schedMu.Unlock()
			func() {
				defer func() { _ = recover() }()
				runDue()
			}()
		}
	}
}

// taskDue reports whether a task should run on the scheduler tick.
func (a *App) taskDue(ctx context.Context, def MaintenanceTaskDef, now time.Time) bool {
	last, lastStatus := a.lastMaintenanceRun(ctx, def.Name)
	if def.Kind == "daily" {
		if now.Hour() != def.Hour {
			return false
		}
		if last.IsZero() {
			return true
		}
		// Compare local calendar dates: only one scheduled run per day.
		if last.Local().Format("2006-01-02") == now.Format("2006-01-02") {
			return false
		}
		return true
	}
	interval := time.Duration(def.IntervalSec) * time.Second
	if interval <= 0 {
		interval = time.Minute
	}
	if last.IsZero() {
		return true
	}
	if lastStatus == "failed" {
		// Retry failed tasks sooner, capped at 5 minutes and at least 10s.
		retry := interval
		if retry > 5*time.Minute {
			retry = 5 * time.Minute
		}
		if retry < 10*time.Second {
			retry = 10 * time.Second
		}
		return now.Sub(last) >= retry
	}
	return now.Sub(last) >= interval
}

// lastMaintenanceRun returns the start time and status of the latest recorded run.
func (a *App) lastMaintenanceRun(ctx context.Context, task string) (time.Time, string) {
	db := a.currentDB()
	if db == nil {
		return time.Time{}, ""
	}
	var startedAt, status, finishedAt string
	row := queryRowContext(ctx, db, `SELECT started_at,status,finished_at FROM nd_maintenance_runs WHERE task=? ORDER BY started_at DESC, id DESC LIMIT 1`, task)
	if err := row.Scan(&startedAt, &status, &finishedAt); err != nil {
		return time.Time{}, ""
	}
	if t, ok := parseISO(startedAt); ok {
		return t, status
	}
	return time.Time{}, ""
}

func (a *App) maintenanceRunView(r *OpsTaskResult) map[string]any {
	if r == nil {
		return nil
	}
	start := time.Now().Add(-time.Duration(r.DurationMs) * time.Millisecond).UTC().Format("2006-01-02T15:04:05.000Z")
	_ = start
	return map[string]any{
		"id": r.RunID, "task": r.Task, "trigger": r.Trigger, "status": r.Status, "ok": r.OK,
		"skipped": r.Skipped, "reason": r.Reason,
		"durationMs": r.DurationMs, "result": r.Result, "error": r.Error,
	}
}

/* ---------------- console maintenance handlers ---------------- */

func (a *App) registerConsoleMaintenanceOps(mux *http.ServeMux) {
	mux.HandleFunc("GET /console/maintenance", a.handleConsoleMaintenance)
	mux.HandleFunc("POST /console/maintenance/run", a.handleConsoleMaintenanceRun)
	mux.HandleFunc("GET /console/maintenance/runs", a.handleConsoleMaintenanceRuns)
}

func (a *App) nextRunAt(ctx context.Context, def MaintenanceTaskDef, now time.Time) string {
	last, _ := a.lastMaintenanceRun(ctx, def.Name)
	if def.Kind == "daily" {
		cand := time.Date(now.Year(), now.Month(), now.Day(), def.Hour, 0, 0, 0, now.Location())
		if !now.Before(cand) {
			if last.IsZero() || last.Local().Format("2006-01-02") != now.Format("2006-01-02") {
				if now.Hour() == def.Hour {
					return now.UTC().Format("2006-01-02T15:04:05.000Z")
				}
				cand = cand.Add(24 * time.Hour)
			} else {
				cand = cand.Add(24 * time.Hour)
			}
		} else if last.Local().Format("2006-01-02") == now.Format("2006-01-02") {
			cand = cand.Add(24 * time.Hour)
		}
		return cand.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	interval := time.Duration(def.IntervalSec) * time.Second
	if last.IsZero() {
		return now.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	return last.Add(interval).UTC().Format("2006-01-02T15:04:05.000Z")
}

func (a *App) handleConsoleMaintenance(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	st := a.ops()
	st.schedMu.Lock()
	sched := map[string]any{
		"running": st.schedRunning, "startedAt": st.schedStarted, "tickMs": schedulerTickMs().Milliseconds(),
		"tickCount": st.tickCount, "lastTickAt": st.lastTickAt,
	}
	st.schedMu.Unlock()
	now := time.Now()
	tasks := []map[string]any{}
	for _, rawDef := range a.maintenanceTaskDefs() {
		def := a.resolveTaskSchedule(ctx, rawDef)
		view := map[string]any{
			"name": def.Name, "description": def.Description, "kind": def.Kind, "registered": true,
			"running": st.isTaskRunning(def.Name), "timeoutSec": def.TimeoutSec,
			"nextRunAt": a.nextRunAt(ctx, def, now),
		}
		if def.Kind == "daily" {
			view["hour"] = def.Hour
			view["schedule"] = fmt.Sprintf("daily@%02d:00", def.Hour)
		} else {
			view["intervalSec"] = def.IntervalSec
			view["schedule"] = "every " + strconv.Itoa(def.IntervalSec) + "s"
		}
		if last, status := a.lastMaintenanceRun(ctx, def.Name); !last.IsZero() {
			view["lastRunAt"] = last.UTC().Format("2006-01-02T15:04:05.000Z")
			view["lastStatus"] = status
		}
		var total, failed int
		if db := a.currentDB(); db != nil {
			_ = queryRowContext(ctx, db, `SELECT COUNT(1) FROM nd_maintenance_runs WHERE task=?`, def.Name).Scan(&total)
			_ = queryRowContext(ctx, db, `SELECT COUNT(1) FROM nd_maintenance_runs WHERE task=? AND status='failed'`, def.Name).Scan(&failed)
		}
		view["runCount"] = total
		view["failCount"] = failed
		tasks = append(tasks, view)
	}
	writeJSON(w, 200, map[string]any{"ok": true, "scheduler": sched, "tasks": tasks, "items": tasks, "total": len(tasks), "controller": "MaintenanceScheduler"})
}

func (a *App) handleConsoleMaintenanceRun(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Tasks []string `json:"tasks"`
		Force bool     `json:"force"`
	}
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &body); err != nil {
			writeDecodeErr(w, err)
			return
		}
	}
	allDefs := a.maintenanceTaskDefs()
	defByName := map[string]MaintenanceTaskDef{}
	order := []string{}
	for _, d := range allDefs {
		defByName[d.Name] = d
		order = append(order, d.Name)
	}
	// Legacy db-maintenance task names (from the db-real package) map onto
	// the unified scheduler: daily_backups -> daily_backup, retention/snapshots
	// -> backup_cleanup, all -> every task.
	legacyAliases := map[string]string{
		"daily_backups": "daily_backup", "retention": "backup_cleanup", "snapshots": "backup_cleanup",
	}
	requested := body.Tasks
	if len(requested) == 1 && requested[0] == "" {
		requested = nil
	}
	legacy := false
	selected := order
	if len(requested) > 0 {
		unknown := []string{}
		selected = []string{}
		seen := map[string]bool{}
		for _, t := range requested {
			t = strings.TrimSpace(t)
			if _, ok := defByName[t]; ok {
				if !seen[t] {
					seen[t] = true
					selected = append(selected, t)
				}
				continue
			}
			if canon, ok := legacyAliases[t]; ok {
				legacy = true
				if !seen[canon] {
					seen[canon] = true
					selected = append(selected, canon)
				}
				continue
			}
			if strings.EqualFold(t, "all") {
				legacy = true
				continue
			}
			unknown = append(unknown, t)
		}
		if len(unknown) > 0 {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "未知的维护任务："+strings.Join(unknown, ", "), map[string]any{"unknown": unknown, "available": order}))
			return
		}
	}
	if legacy {
		results := a.RunMaintenance(r.Context(), requested, body.Force)
		auditTasks := requested
		if len(auditTasks) == 0 {
			auditTasks = []string{"all"}
		}
		a.audit(r.Context(), "console", "", "", "maintenance_run", RiskAuto, true, "手动运行维护任务："+strings.Join(auditTasks, ","), map[string]any{"tasks": auditTasks, "force": body.Force, "results": results})
		writeJSON(w, 200, map[string]any{"ok": true, "results": results})
		return
	}
	results := make([]OpsTaskResult, 0, len(selected))
	succeeded, failed, skipped := 0, 0, 0
	for _, name := range selected {
		def := a.resolveTaskSchedule(r.Context(), defByName[name])
		res := a.runMaintenanceTask(r.Context(), def, "manual")
		results = append(results, res)
		switch res.Status {
		case "skipped":
			skipped++
		case "ok":
			succeeded++
		default:
			failed++
		}
	}
	views := make([]map[string]any, 0, len(results))
	for i := range results {
		views = append(views, a.maintenanceRunView(&results[i]))
	}
	writeJSON(w, 200, map[string]any{
		"ok": failed == 0, "results": views, "items": views, "total": len(views),
		"succeeded": succeeded, "failed": failed, "skipped": skipped,
	})
}

func (a *App) handleConsoleMaintenanceRuns(w http.ResponseWriter, r *http.Request) {
	db := a.currentDB()
	if db == nil {
		writeAPIError(w, newAPIError(503, "ND_E_DB_UNAVAILABLE", errDBNotReady.Error(), nil))
		return
	}
	limit := 50
	if n, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && n > 0 && n <= 500 {
		limit = n
	}
	q := `SELECT id,task,trigger,status,started_at,finished_at,duration_ms,result_json,error FROM nd_maintenance_runs WHERE 1=1`
	args := []any{}
	if t := r.URL.Query().Get("task"); t != "" {
		q += ` AND task=?`
		args = append(args, t)
	}
	q += ` ORDER BY started_at DESC, id DESC LIMIT ?`
	args = append(args, limit)
	rows, err := db.QueryContext(r.Context(), q, args...)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询维护任务历史失败", nil))
		return
	}
	defer rows.Close()
	items := []map[string]any{}
	for rows.Next() {
		var id, task, trigger, status, startedAt, finishedAt, resultJSON, errStr string
		var dur int64
		if rows.Scan(&id, &task, &trigger, &status, &startedAt, &finishedAt, &dur, &resultJSON, &errStr) != nil {
			continue
		}
		var result any
		_ = json.Unmarshal([]byte(resultJSON), &result)
		items = append(items, map[string]any{
			"id": id, "task": task, "trigger": trigger, "status": status, "startedAt": startedAt,
			"finishedAt": finishedAt, "durationMs": dur, "result": result, "error": errStr,
		})
	}
	writeJSON(w, 200, map[string]any{"items": items, "runs": items, "total": len(items)})
}
