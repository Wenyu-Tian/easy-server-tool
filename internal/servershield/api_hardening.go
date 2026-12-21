package servershield

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"runtime"
	"strings"
)

func hwDecodeBody(r *http.Request, dst any) error {
	err := decodeJSON(r, dst)
	if err == nil {
		return nil
	}
	if errors.Is(err, io.EOF) || err.Error() == "EOF" {
		return nil
	}
	return err
}

func (a *App) hwPlanEnv() hwEnv {
	goos := runtime.GOOS
	if info := a.osInfo(); info.GOOS != "" {
		goos = strings.ToLower(info.GOOS)
	}
	return hwEnv{root: a.root, goos: goos}
}

// registerHardening mounts the 系统加固 endpoints.
func (a *App) registerHardening(mux *http.ServeMux) {
	mux.HandleFunc("/hardening/checks", a.handleHardeningChecks)
	mux.HandleFunc("/hardening/plan", a.handleHardeningPlan)
	mux.HandleFunc("/hardening/apply", a.handleHardeningApply)
	mux.HandleFunc("/hardening/backups", a.handleHardeningBackups)
	mux.HandleFunc("/hardening/rollback", a.handleHardeningRollback)
}

// GET /hardening/checks
func (a *App) handleHardeningChecks(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "请求方法不支持")
		return
	}
	var items []HardeningCheck
	if r.URL.Query().Get("refresh") == "1" {
		items = a.collectHardeningChecks(r.Context())
	} else {
		items = a.hardeningChecks(r.Context())
	}
	if items == nil {
		items = []HardeningCheck{}
	}
	passed, failed := hwCountStatuses(items)
	writeJSON(w, http.StatusOK, map[string]any{
		"items":   items,
		"summary": map[string]any{"passed": passed, "failed": failed, "total": len(items)},
	})
}

type hwPlanRequest struct {
	IDs []string `json:"ids"`
}

// POST /hardening/plan
func (a *App) handleHardeningPlan(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "请求方法不支持")
		return
	}
	var req hwPlanRequest
	if err := hwDecodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求参数格式错误")
		return
	}
	checks := a.collectHardeningChecks(r.Context())
	selected, err := hwSelectIDs(checks, req.IDs)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	plan := buildHardeningPlan(a.hwPlanEnv(), checks, selected)
	writeJSON(w, http.StatusOK, plan)
}

type hwApplyRequest struct {
	IDs     []string `json:"ids"`
	DryRun  bool     `json:"dryRun"`
	Confirm bool     `json:"confirm"`
}

// POST /hardening/apply
func (a *App) handleHardeningApply(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "请求方法不支持")
		return
	}
	var req hwApplyRequest
	if err := hwDecodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求参数格式错误")
		return
	}
	if !req.DryRun && !req.Confirm {
		writeErr(w, http.StatusBadRequest, "应用加固需确认（confirm:true）")
		return
	}
	ctx := r.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	checks := a.collectHardeningChecks(ctx)
	selected, err := hwSelectIDs(checks, req.IDs)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	plan := buildHardeningPlan(a.hwPlanEnv(), checks, selected)
	applied, failed, results, backupID := a.applyHardeningPlan(ctx, plan, req.DryRun)
	ok := len(failed) == 0
	if !req.DryRun {
		a.hwAudit(ctx, "shield-hardening",
			fmt.Sprintf("应用系统加固：%s（%d 项）", strings.Join(selected, ", "), len(selected)),
			map[string]any{"ids": selected, "backupId": backupID, "applied": applied, "failed": len(failed)})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       ok,
		"applied":  applied,
		"failed":   failed,
		"backupId": backupID,
		"dryRun":   req.DryRun,
		"results":  results,
	})
}

// GET /hardening/backups
func (a *App) handleHardeningBackups(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "请求方法不支持")
		return
	}
	items := a.hwListBackups()
	if items == nil {
		items = []any{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
}

type hwRollbackRequest struct {
	BackupID string `json:"backupId"`
}

// POST /hardening/rollback
func (a *App) handleHardeningRollback(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "请求方法不支持")
		return
	}
	var req hwRollbackRequest
	if err := hwDecodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求参数格式错误")
		return
	}
	req.BackupID = strings.TrimSpace(req.BackupID)
	if req.BackupID == "" {
		writeErr(w, http.StatusBadRequest, "缺少备份 ID（backupId）")
		return
	}
	ctx := r.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	if err := a.restoreBackup(ctx, req.BackupID); err != nil {
		writeErr(w, http.StatusBadRequest, "回滚失败："+err.Error())
		return
	}
	hwCacheSeq.Add(1)
	a.hwAudit(ctx, "shield-hardening", "回滚系统加固："+req.BackupID, map[string]any{"backupId": req.BackupID})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "backupId": req.BackupID})
}

// hwAudit writes a shield-hardening audit event (nil-safe via a.audit).
func (a *App) hwAudit(ctx context.Context, typ, message string, meta map[string]any) {
	if a == nil {
		return
	}
	a.audit(typ, message, "", "", meta)
}
