package nebulaedeploy

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
)

/*
 * Crash/restart reconciliation.
 *
 * When the server is killed or restarted in the middle of a deploy / rollback /
 * recover, the database can be left with:
 *   - nd_deployments rows in a non-terminal state (finished_at='')
 *   - nd_confirmations stuck in status "executing"
 *   - nd_migrations rows stuck in status "running"
 *   - leftover temporary directories (releases/.tmp-*, deploy/tmp/*, data.restore-*)
 *
 * reconcileInterrupted converges this state on startup (and once on lazy start):
 * unfinished deployments are marked failed with errorCode ND_E_INTERRUPTED (and a
 * failed stage note), stuck confirmations/migrations are marked failed, temp
 * directories are removed and the app's current symlink / status are repaired.
 * The summary is persisted in memory and exposed via /console/recovery,
 * /console/health, /console/overview and app_status.
 */

// InterruptedDeployment describes one deployment converged by reconciliation.
type InterruptedDeployment struct {
	DeployID       string `json:"deployId"`
	AppID          string `json:"appId"`
	Version        int    `json:"version"`
	Kind           string `json:"kind"`
	PreviousStatus string `json:"previousStatus"`
	Status         string `json:"status"`
	ErrorCode      string `json:"errorCode"`
	Message        string `json:"message"`
}

// ReconcileSummary is the result of a reconciliation pass.
type ReconcileSummary struct {
	RanAt                  string                  `json:"ranAt"`
	InterruptedDeployments []InterruptedDeployment `json:"interruptedDeployments"`
	FailedConfirmations    []string                `json:"failedConfirmations"`
	FailedMigrations       []string                `json:"failedMigrations"`
	CleanedTempPaths       []string                `json:"cleanedTempPaths"`
	RepairedApps           []string                `json:"repairedApps"`
	Warnings               []string                `json:"warnings,omitempty"`
}

func (s ReconcileSummary) hasIssues() bool {
	return len(s.InterruptedDeployments) > 0 || len(s.FailedConfirmations) > 0 || len(s.FailedMigrations) > 0 || len(s.CleanedTempPaths) > 0 || len(s.RepairedApps) > 0
}

const interruptedMsg = "发布/恢复在服务重启或中断后未完成，已标记为 failed（ND_E_INTERRUPTED）；如已产生部分数据变更，可使用 recover 恢复到发布前快照"

// ensureReconciled runs reconcileInterrupted at most once per App lifetime
// (and again after an explicit reset on plugin Start).
func (a *App) ensureReconciled(ctx context.Context) ReconcileSummary {
	a.reconcileMu.Lock()
	if a.reconciled {
		s := a.lastReconcile
		a.reconcileMu.Unlock()
		return s
	}
	a.reconcileMu.Unlock()
	sum := a.reconcileInterrupted(ctx)
	a.reconcileMu.Lock()
	a.reconciled = true
	a.lastReconcile = sum
	a.reconcileMu.Unlock()
	return sum
}

// recoveryInfo returns the last reconciliation summary for status APIs.
func (a *App) recoveryInfo() ReconcileSummary {
	a.reconcileMu.Lock()
	defer a.reconcileMu.Unlock()
	s := a.lastReconcile
	if s.InterruptedDeployments == nil {
		s.InterruptedDeployments = []InterruptedDeployment{}
	}
	if s.FailedConfirmations == nil {
		s.FailedConfirmations = []string{}
	}
	if s.FailedMigrations == nil {
		s.FailedMigrations = []string{}
	}
	if s.CleanedTempPaths == nil {
		s.CleanedTempPaths = []string{}
	}
	if s.RepairedApps == nil {
		s.RepairedApps = []string{}
	}
	return s
}

// reconcileInterrupted converges state left behind by an interrupted operation.
func (a *App) reconcileInterrupted(ctx context.Context) ReconcileSummary {
	sum := ReconcileSummary{
		RanAt: nowISO(), InterruptedDeployments: []InterruptedDeployment{},
		FailedConfirmations: []string{}, FailedMigrations: []string{}, CleanedTempPaths: []string{}, RepairedApps: []string{},
	}
	db := a.currentDB()
	if db == nil {
		return sum
	}
	_ = a.ensureMigrationSchema(ctx)
	now := nowISO()

	// 1) Unfinished deployments -> failed / ND_E_INTERRUPTED.
	rows, err := db.QueryContext(ctx, `SELECT `+deploymentCols+` FROM nd_deployments WHERE finished_at='' AND status NOT IN ('succeeded','failed','rolled_back','noop','interrupted')`)
	if err == nil {
		var unfinished []*Deployment
		for rows.Next() {
			if d, err := scanDeployment(rows); err == nil {
				unfinished = append(unfinished, d)
			}
		}
		rows.Close()
		for _, d := range unfinished {
			prev := d.Status
			d.Status = "failed"
			d.ErrorCode = "ND_E_INTERRUPTED"
			d.ErrorMessage = interruptedMsg
			if d.ErrorDetail == nil {
				d.ErrorDetail = map[string]any{}
			}
			d.ErrorDetail["interrupted"] = true
			d.ErrorDetail["previousStatus"] = prev
			d.ErrorDetail["reconciledAt"] = now
			// close any running stages
			for i := range d.Stages {
				if d.Stages[i].Status == "running" {
					d.Stages[i].Status = "failed"
					d.Stages[i].FinishedAt = now
					d.Stages[i].Detail = "interrupted"
				}
			}
			d.Stages = append(d.Stages, StageInfo{Name: "reconcile", Status: "failed", StartedAt: now, FinishedAt: now, Detail: "中断后状态收敛：标记为 failed/ND_E_INTERRUPTED"})
			d.FinishedAt = now
			_ = a.updateDeployment(ctx, d)
			sum.InterruptedDeployments = append(sum.InterruptedDeployments, InterruptedDeployment{
				DeployID: d.ID, AppID: d.AppID, Version: d.Version, Kind: d.Kind, PreviousStatus: prev,
				Status: "failed", ErrorCode: "ND_E_INTERRUPTED", Message: interruptedMsg,
			})
			// Mark the release created by an interrupted deploy as failed if it never became current.
			if d.Kind == "deploy" {
				if app, _ := a.getApp(ctx, d.AppID); app != nil {
					if app.CurrentVersion != d.Version {
						if rel, _ := a.getRelease(ctx, d.AppID, d.Version); rel != nil && rel.Status == "active" {
							a.setReleaseStatus(ctx, d.AppID, d.Version, "failed")
						}
					}
				}
			}
		}
	}

	// 2) Confirmations stuck in "executing".
	crows, cerr := db.QueryContext(ctx, `SELECT id FROM nd_confirmations WHERE status='executing'`)
	if cerr == nil {
		var ids []string
		for crows.Next() {
			var id string
			if crows.Scan(&id) == nil {
				ids = append(ids, id)
			}
		}
		crows.Close()
		for _, id := range ids {
			_, _ = db.ExecContext(ctx, `UPDATE nd_confirmations SET status='failed', error_code='ND_E_INTERRUPTED', error_detail=?, decided_at=CASE WHEN decided_at='' THEN ? ELSE decided_at END WHERE id=? AND status='executing'`,
				"确认后的操作在中断后未完成（ND_E_INTERRUPTED），请检查状态后重新发起", now, id)
			sum.FailedConfirmations = append(sum.FailedConfirmations, id)
		}
	}

	// 3) Migrations stuck in "running".
	_ = a.ensureMigrationSchema(ctx)
	mrows, merr := db.QueryContext(ctx, `SELECT id,name FROM nd_migrations WHERE status=?`, migStatusRunning)
	if merr == nil {
		type mr struct {
			id   int64
			name string
		}
		var list []mr
		for mrows.Next() {
			var r mr
			if mrows.Scan(&r.id, &r.name) == nil {
				list = append(list, r)
			}
		}
		mrows.Close()
		for _, r := range list {
			_, _ = db.ExecContext(ctx, `UPDATE nd_migrations SET status=?, error=?, detail_json=? WHERE id=? AND status=?`,
				migStatusFailed, "interrupted: 迁移执行期间服务中断", marshalJSON(map[string]any{"interrupted": true, "code": "ND_E_INTERRUPTED"}), r.id, migStatusRunning)
			sum.FailedMigrations = append(sum.FailedMigrations, r.name)
		}
	}

	// 4) Cleanup temp dirs (releases/.tmp-*, data staging, deploy/tmp leftovers, symlink temp files).
	sum.CleanedTempPaths = a.cleanupTempDirs()

	// 5) Repair app status / current symlink for apps affected by interrupted deployments.
	affected := map[string]bool{}
	for _, d := range sum.InterruptedDeployments {
		affected[d.AppID] = true
	}
	for appID := range affected {
		app, _ := a.getApp(ctx, appID)
		if app == nil {
			continue
		}
		if app.CurrentVersion > 0 {
			link, err := os.Readlink(filepath.Join(a.appDir(app.User, app.Slug), "current"))
			want := filepath.Join("releases", "v"+itoa(app.CurrentVersion))
			if err != nil || filepath.Clean(link) != filepath.Clean(want) {
				_ = a.activateVersion(ctx, app, app.CurrentVersion)
			}
			if app.Status != "running" {
				app.Status = "running"
				_ = a.updateApp(ctx, app)
			}
			if a.px != nil {
				_ = a.syncProxy(ctx, app)
			}
		} else if app.Status == "creating" || app.Status == "deploying" {
			app.Status = "failed"
			_ = a.updateApp(ctx, app)
		}
		if rel, _ := a.getRelease(ctx, app.ID, app.CurrentVersion); rel != nil {
			// ensure proxy route points at current version's static root (best effort done above)
		}
		sum.RepairedApps = append(sum.RepairedApps, app.Name)
	}
	return sum
}

func cleanupFakePlaceholder() { _ = sql.ErrNoRows }

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := false
	if n < 0 {
		neg = true
		n = -n
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		b[i] = '-'
	}
	return string(b[i:])
}

// cleanupTempDirs removes leftover temporary files/directories from interrupted
// operations. It returns the list of removed paths.
func (a *App) cleanupTempDirs() []string {
	removed := []string{}
	appsRoot := a.usersRoot()
	// Per-user app dirs.
	users, err := os.ReadDir(appsRoot)
	if err == nil {
		for _, u := range users {
			if !u.IsDir() {
				continue
			}
			appsDir := filepath.Join(appsRoot, u.Name(), "apps")
			apps, err := os.ReadDir(appsDir)
			if err != nil {
				continue
			}
			for _, ap := range apps {
				if !ap.IsDir() {
					continue
				}
				dir := filepath.Join(appsDir, ap.Name())
				// releases/.tmp-*
				relDir := filepath.Join(dir, "releases")
				if ents, err := os.ReadDir(relDir); err == nil {
					for _, e := range ents {
						name := e.Name()
						if strings.HasPrefix(name, ".tmp-") {
							full := filepath.Join(relDir, name)
							makeTreeWritable(full)
							if os.RemoveAll(full) == nil {
								removed = append(removed, full)
							}
						}
					}
				}
				// symlink temp files current.tmp-*, previous.tmp-*
				if ents, err := os.ReadDir(dir); err == nil {
					for _, e := range ents {
						name := e.Name()
						if strings.HasPrefix(name, "current.tmp-") || strings.HasPrefix(name, "previous.tmp-") {
							full := filepath.Join(dir, name)
							if os.Remove(full) == nil {
								removed = append(removed, full)
							}
						}
					}
				}
				// data restore staging dirs
				dataDir := filepath.Join(dir, "data")
				oldDirs := []string{}
				if ents, err := os.ReadDir(dir); err == nil {
					for _, e := range ents {
						name := e.Name()
						if strings.HasPrefix(name, "data.restore-") {
							full := filepath.Join(dir, name)
							if os.RemoveAll(full) == nil {
								removed = append(removed, full)
							}
						} else if strings.HasPrefix(name, "data.old-") {
							oldDirs = append(oldDirs, filepath.Join(dir, name))
						}
					}
				}
				if len(oldDirs) > 0 {
					if _, err := os.Stat(dataDir); os.IsNotExist(err) && len(oldDirs) == 1 {
						// crash between swapping data dirs: put the previous data dir back
						if os.Rename(oldDirs[0], dataDir) == nil {
							removed = append(removed, oldDirs[0]+" (restored to data/)")
						}
					} else {
						for _, od := range oldDirs {
							if os.RemoveAll(od) == nil {
								removed = append(removed, od)
							}
						}
					}
				}
			}
		}
	}
	// deploy tmp leftovers: upload-*, mcp-*, env-*
	tmpRoot := a.hostPath("/var/lib/nebula/deploy/tmp")
	if ents, err := os.ReadDir(tmpRoot); err == nil {
		for _, e := range ents {
			name := e.Name()
			if strings.HasPrefix(name, "upload-") || strings.HasPrefix(name, "mcp-") || strings.HasPrefix(name, "env-") {
				full := filepath.Join(tmpRoot, name)
				if os.RemoveAll(full) == nil {
					removed = append(removed, full)
				}
			}
		}
	}
	return removed
}
