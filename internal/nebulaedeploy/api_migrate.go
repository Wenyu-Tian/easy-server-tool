package nebulaedeploy

import (
	"context"
	"net/http"
	"strconv"
	"strings"
)

// registerMigrateRoutes registers the migration / snapshot / recovery API
// surface (additive v1 endpoints; existing routes are unchanged).
//
// Agent API:
//
//	GET  /agent/apps/{appId}/migrations               migration history (+plan with ?includePlan=1)
//	POST /agent/apps/{appId}/migrations/plan          plan {version?, dryRun?}
//	POST /agent/apps/{appId}/migrations/dry-run       dry-run {version?} (execute in tx then rollback)
//	GET  /agent/apps/{appId}/snapshots                snapshot list [{id,kind,fromVersion,bundleId,...}]
//
// Console API:
//
//	GET  /console/apps/{appId}/migrations
//	POST /console/apps/{appId}/migrations/plan
//	POST /console/apps/{appId}/migrations/dry-run
//	GET  /console/apps/{appId}/snapshots
//	POST /console/snapshots/cleanup                   run retention cleanup {appId?}
//	GET  /console/recovery                            last startup reconciliation summary
func (a *App) registerMigrateRoutes(mux *http.ServeMux) {
	// Agent
	mux.HandleFunc("GET /agent/apps/{appId}/migrations", a.agentHandlerWith(a.handleAgentMigrations))
	mux.HandleFunc("POST /agent/apps/{appId}/migrations/plan", a.agentHandlerWith(a.handleAgentMigrationPlan))
	mux.HandleFunc("POST /agent/apps/{appId}/migrations/dry-run", a.agentHandlerWith(a.handleAgentMigrationDryRun))
	mux.HandleFunc("GET /agent/apps/{appId}/snapshots", a.agentHandlerWith(a.handleAgentSnapshots))
	// Console
	mux.HandleFunc("GET /console/apps/{appId}/migrations", a.handleConsoleMigrations)
	mux.HandleFunc("POST /console/apps/{appId}/migrations/plan", a.handleConsoleMigrationPlan)
	mux.HandleFunc("POST /console/apps/{appId}/migrations/dry-run", a.handleConsoleMigrationDryRun)
	mux.HandleFunc("GET /console/apps/{appId}/snapshots", a.handleConsoleSnapshots)
	mux.HandleFunc("POST /console/snapshots/cleanup", a.handleConsoleSnapshotCleanup)
	mux.HandleFunc("GET /console/recovery", a.handleConsoleRecovery)
}

type migrationPlanRequest struct {
	Version int   `json:"version"`
	DryRun  *bool `json:"dryRun"`
}

// migrationPlanResponse builds the JSON body shared by plan/dry-run endpoints.
func (a *App) migrationPlanResponse(ctx context.Context, app *AppModel, version int, dryRun bool, results []MigrationResult, plan *MigrationPlan, apiErr *apiError) map[string]any {
	if plan == nil {
		plan = &MigrationPlan{AppID: app.ID, Version: version, DryRun: dryRun, GeneratedAt: nowISO(), Items: []MigrationPlanItem{}, OK: apiErr == nil}
	}
	if results == nil {
		results = []MigrationResult{}
	}
	status := "planned"
	ok := plan.OK
	if dryRun {
		status = "dry_run_ok"
		if apiErr != nil || !plan.OK {
			status = "dry_run_failed"
			ok = false
		}
	} else {
		if !plan.OK {
			status = "blocked"
		}
	}
	resp := map[string]any{
		"ok": ok, "status": status, "appId": app.ID, "version": version, "bundleId": plan.BundleID,
		"dryRun": dryRun, "rolledBack": dryRun, "plan": plan, "items": plan.Items, "summary": plan.Summary,
		"results": results, "warnings": plan.Warnings, "generatedAt": plan.GeneratedAt,
	}
	if apiErr != nil {
		errObj := map[string]any{"code": apiErr.Code, "message": apiErr.Message}
		if len(apiErr.Details) > 0 {
			errObj["details"] = apiErr.Details
		}
		resp["error"] = errObj
	}
	return resp
}

func (a *App) doPlanOrDryRun(ctx context.Context, app *AppModel, version int, dryRun, explicitDryRun bool) map[string]any {
	results, plan, apiErr, _ := a.planReleaseMigrations(ctx, app, version, dryRun, !dryRun)
	if plan == nil {
		plan = &MigrationPlan{AppID: app.ID, Version: version, DryRun: dryRun, GeneratedAt: nowISO(), Items: []MigrationPlanItem{}, OK: apiErr == nil}
	}
	if version <= 0 {
		version = app.CurrentVersion
	}
	resp := a.migrationPlanResponse(ctx, app, version, dryRun, results, plan, apiErr)
	if explicitDryRun {
		resp["mode"] = "dry-run"
	} else {
		resp["mode"] = "plan"
	}
	return resp
}

func parsePlanRequest(r *http.Request) (migrationPlanRequest, bool) {
	var body migrationPlanRequest
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &body); err != nil {
			return body, false
		}
		return body, true
	}
	// tolerate chunked/unknown length: try decode, ignore empty
	if err := decodeJSON(r, &body); err == nil {
		return body, true
	}
	return body, true
}

/* ---------------- agent handlers ---------------- */

func (a *App) handleAgentMigrations(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	app, apiErr := a.requireAppAccess(r, ac, r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	includePlan := r.URL.Query().Get("includePlan") == "1" || r.URL.Query().Get("plan") == "1"
	view, err := a.migrationHistoryView(r.Context(), app.ID, limit, includePlan, app)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询迁移历史失败", nil))
		return
	}
	view["ok"] = true
	writeJSON(w, 200, view)
}

func (a *App) handleAgentMigrationPlan(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	app, apiErr := a.requireAppAccess(r, ac, r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if apiErr := a.requireTier(ac, tierReader); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	req, ok := parsePlanRequest(r)
	if !ok {
		writeAPIError(w, newAPIError(400, "ND_E_BAD_REQUEST", "请求体不是合法的 JSON", nil))
		return
	}
	dryRun := req.DryRun != nil && *req.DryRun
	if dryRun {
		if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
			writeAPIError(w, apiErr)
			return
		}
	}
	resp := a.doPlanOrDryRun(r.Context(), app, req.Version, dryRun, false)
	a.audit(r.Context(), "agent", ac.Token.ID, app.ID, "migration_plan", RiskAuto, true, "生成迁移计划（dryRun="+strconv.FormatBool(dryRun)+"）", map[string]any{"version": req.Version, "dryRun": dryRun})
	writeJSON(w, 200, resp)
}

func (a *App) handleAgentMigrationDryRun(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	app, apiErr := a.requireAppAccess(r, ac, r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	req, ok := parsePlanRequest(r)
	if !ok {
		writeAPIError(w, newAPIError(400, "ND_E_BAD_REQUEST", "请求体不是合法的 JSON", nil))
		return
	}
	resp := a.doPlanOrDryRun(r.Context(), app, req.Version, true, true)
	okFlag, _ := resp["ok"].(bool)
	a.audit(r.Context(), "agent", ac.Token.ID, app.ID, "migration_dry_run", RiskAuto, okFlag, "迁移 dry-run（事务执行后回滚，不提交）", map[string]any{"version": req.Version})
	writeJSON(w, 200, resp)
}

func (a *App) handleAgentSnapshots(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	app, apiErr := a.requireAppAccess(r, ac, r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	kind := r.URL.Query().Get("kind")
	snaps, err := a.listSnapshots(r.Context(), app.ID, kind)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询快照失败", nil))
		return
	}
	items := make([]map[string]any, 0, len(snaps))
	for i := range snaps {
		enrichSnapshotFromMeta(&snaps[i])
		items = append(items, snapshotAgentView(&snaps[i]))
	}
	writeJSON(w, 200, map[string]any{"ok": true, "items": items, "total": len(items)})
}

/* ---------------- console handlers ---------------- */

func (a *App) handleConsoleMigrations(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	includePlan := r.URL.Query().Get("includePlan") == "1" || r.URL.Query().Get("plan") == "1"
	view, err := a.migrationHistoryView(r.Context(), app.ID, limit, includePlan, app)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询迁移历史失败", nil))
		return
	}
	view["ok"] = true
	writeJSON(w, 200, view)
}

func (a *App) handleConsoleMigrationPlan(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	var req migrationPlanRequest
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &req); err != nil && !strings.Contains(err.Error(), "请求体为空") {
			writeDecodeErr(w, err)
			return
		}
	}
	dryRun := req.DryRun != nil && *req.DryRun
	resp := a.doPlanOrDryRun(r.Context(), app, req.Version, dryRun, false)
	a.audit(r.Context(), "console", "", app.ID, "migration_plan", RiskAuto, true, "生成迁移计划（dryRun="+strconv.FormatBool(dryRun)+"）", map[string]any{"version": req.Version, "dryRun": dryRun})
	writeJSON(w, 200, resp)
}

func (a *App) handleConsoleMigrationDryRun(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	var req migrationPlanRequest
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &req); err != nil && !strings.Contains(err.Error(), "请求体为空") {
			writeDecodeErr(w, err)
			return
		}
	}
	resp := a.doPlanOrDryRun(r.Context(), app, req.Version, true, true)
	okFlag, _ := resp["ok"].(bool)
	a.audit(r.Context(), "console", "", app.ID, "migration_dry_run", RiskAuto, okFlag, "迁移 dry-run（事务执行后回滚，不提交）", map[string]any{"version": req.Version})
	writeJSON(w, 200, resp)
}

func (a *App) handleConsoleSnapshots(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	kind := r.URL.Query().Get("kind")
	snaps, err := a.listSnapshots(r.Context(), app.ID, kind)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询快照失败", nil))
		return
	}
	for i := range snaps {
		enrichSnapshotFromMeta(&snaps[i])
	}
	if snaps == nil {
		snaps = []Snapshot{}
	}
	writeJSON(w, 200, map[string]any{"ok": true, "items": snaps, "total": len(snaps)})
}

func (a *App) handleConsoleSnapshotCleanup(w http.ResponseWriter, r *http.Request) {
	var body struct {
		AppID string `json:"appId"`
	}
	if r.ContentLength > 0 {
		_ = decodeJSON(r, &body)
	}
	if appID := strings.TrimSpace(body.AppID); appID != "" {
		if _, apiErr := a.requireApp(r.Context(), appID); apiErr != nil {
			writeAPIError(w, apiErr)
			return
		}
	}
	report := a.runSnapshotGC(r.Context(), strings.TrimSpace(body.AppID))
	a.audit(r.Context(), "console", "", body.AppID, "snapshot_cleanup", RiskAuto, true, "执行快照/备份保留清理", map[string]any{
		"removedSnapshots": len(report.RemovedSnaps), "removedBackups": len(report.RemovedBackups), "removedOrphans": len(report.RemovedOrphans),
	})
	writeJSON(w, 200, map[string]any{"ok": true, "report": report, "removedSnapshots": report.RemovedSnaps, "removedBackups": report.RemovedBackups, "removedOrphanDirs": report.RemovedOrphans, "remainingSnapshots": report.RemainingSnaps})
}

func (a *App) handleConsoleRecovery(w http.ResponseWriter, r *http.Request) {
	sum := a.recoveryInfo()
	db := a.currentDB()
	interrupted := []map[string]any{}
	if db != nil {
		if rows, err := db.QueryContext(r.Context(), `SELECT `+deploymentCols+` FROM nd_deployments WHERE error_code='ND_E_INTERRUPTED' ORDER BY started_at DESC LIMIT 50`); err == nil {
			for rows.Next() {
				if d, err := scanDeployment(rows); err == nil {
					interrupted = append(interrupted, deploymentSummary(d))
				}
			}
			rows.Close()
		}
	}
	writeJSON(w, 200, map[string]any{"ok": true, "recovery": sum, "lastReconcile": sum, "interruptedDeployments": interrupted})
}
