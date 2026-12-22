package nebulaedeploy

import (
	"context"
	"fmt"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

// dryRunDeploy validates an uploaded bundle and simulates the migration stage
// inside rolled-back transactions. It never creates a release, snapshot,
// deployment record, database or history row, and never starts/switches code.
func (a *App) dryRunDeploy(ctx context.Context, app *AppModel, bundle *bundlefmt.Bundle, in DeployInput, releaseTmpDir string) (*DeployResult, *apiError) {
	changed := ChangedFlags{Code: true, Deps: true, Config: true}
	if app.CurrentVersion > 0 {
		if cur, _ := a.getRelease(ctx, app.ID, app.CurrentVersion); cur != nil {
			changed = ChangedFlags{
				Code:   cur.Hashes.Code != bundle.Hashes.Code,
				Deps:   cur.Hashes.Deps != bundle.Hashes.Deps,
				Config: cur.Hashes.Config != bundle.Hashes.Config,
			}
		}
	}
	targetVersion := a.maxReleaseVersion(ctx, app.ID) + 1
	stages := []StageInfo{
		{Name: "validate", Status: "succeeded", StartedAt: nowISO(), FinishedAt: nowISO(), Detail: "bundle 校验通过（dry-run，不创建版本/快照）"},
	}
	results, plan, apiErr, _ := a.executeBundleMigrations(ctx, app, bundle, migrationRunOptions{
		Version: targetVersion, ReleaseDir: releaseTmpDir, Bundle: bundle,
		DryRun: true, TargetVersion: targetVersion, ResolveExistingOnly: true,
	})
	if plan == nil {
		plan = &MigrationPlan{AppID: app.ID, Version: targetVersion, BundleID: bundle.BundleID, DryRun: true, GeneratedAt: nowISO(), Items: []MigrationPlanItem{}, OK: true}
	}
	if len(bundle.Migrations) == 0 {
		plan.OK = true
		plan.Warnings = append(plan.Warnings, "bundle 不含迁移脚本")
	}
	// Note managed databases that do not exist yet / bindings missing: plan can't dry-run them.
	for _, it := range plan.Items {
		if it.State == "blocked" && it.Reason == "no_db_binding" {
			plan.Warnings = append(plan.Warnings, fmt.Sprintf("迁移 %s 依赖的数据库 %s 尚未创建/绑定：dry-run 不会创建托管数据库，无法模拟执行", it.Name, it.DBKey))
		}
	}
	stageStatus := "succeeded"
	stageDetail := fmt.Sprintf("%d 个迁移计划项（dry-run 已在事务中回滚）", len(plan.Items))
	if apiErr != nil {
		stageStatus = "failed"
		stageDetail = apiErr.Message
	}
	stages = append(stages, StageInfo{Name: "migrate", Status: stageStatus, StartedAt: plan.GeneratedAt, FinishedAt: nowISO(), Detail: stageDetail})
	res := &DeployResult{
		OK: apiErr == nil, AppID: app.ID, Version: app.CurrentVersion, TargetVersion: targetVersion,
		Status: "dry_run", Changed: changed, URL: a.appURL(ctx, app), TempURL: a.tempURL(app),
		Health:   HealthResult{OK: app.Status == "running", LastError: map[bool]string{true: "", false: "dry-run 未启动新版本"}[app.Status == "running"]},
		Snapshot: nil, Migrations: results, Plan: plan, DryRun: true, Stages: stages, Warnings: plan.Warnings,
		Message: fmt.Sprintf("dry-run 完成：目标版本 v%d 未创建，迁移在事务中执行后已回滚，未产生任何变更", targetVersion),
	}
	if apiErr != nil {
		res.OK = false
		res.Status = "dry_run_failed"
		res.Error = errorJSON(apiErr.Code, apiErr.Message, apiErr.Details)
		res.DataRecoveryAvailable = false
		res.Message = "dry-run 失败：" + apiErr.Message
	}
	a.audit(ctx, in.Actor, in.TokenID, app.ID, "deploy_dry_run", RiskAuto, res.OK, fmt.Sprintf("发布 dry-run %s（目标 v%d，未提交任何变更）", app.Name, targetVersion), map[string]any{"targetVersion": targetVersion, "bundleId": bundle.BundleID, "ok": res.OK, "migrations": len(plan.Items)})
	return res, nil
}
