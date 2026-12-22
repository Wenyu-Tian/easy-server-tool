package nebulaedeploy

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// registerDBRoutes registers the database v1 Console endpoints (managed +
// external lifecycle, stats, backups/policies, alerts, maintenance).
func (a *App) registerDBRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /console/databases/test", a.handleConsoleTestNewExternalDB)
	mux.HandleFunc("POST /console/databases/{id}/test", a.handleConsoleTestDatabase)
	mux.HandleFunc("GET /console/databases/{id}/overview", a.handleConsoleDBOverviewDetail)
	mux.HandleFunc("POST /console/databases/{id}/start", a.handleConsoleDBStart)
	mux.HandleFunc("POST /console/databases/{id}/stop", a.handleConsoleDBStop)
	mux.HandleFunc("POST /console/databases/{id}/restart", a.handleConsoleDBRestart)
	mux.HandleFunc("PATCH /console/databases/{id}", a.handleConsoleUpdateDatabase)
	mux.HandleFunc("GET /console/databases/{id}/dumps/{backupId}/download", a.handleConsoleDBDumpDownload)
	mux.HandleFunc("GET /console/backups", a.handleConsoleListAllBackups)
	mux.HandleFunc("GET /console/backup-policy", a.handleConsoleGetBackupPolicy)
	mux.HandleFunc("PATCH /console/backup-policy", a.handleConsolePatchBackupPolicy)
	mux.HandleFunc("POST /console/maintenance/run", a.handleConsoleMaintenanceRun)
	mux.HandleFunc("GET /console/alerts", a.handleConsoleListAlerts)
	mux.HandleFunc("POST /console/alerts/ack-all", a.handleConsoleAckAllAlerts)
	mux.HandleFunc("POST /console/alerts/{id}/ack", a.handleConsoleAckAlert)
}

// registerAgentDBRoutes registers Agent endpoints for database deletion.
func (a *App) registerAgentDBRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /agent/databases/{dbId}/delete", a.agentHandlerWith(a.handleAgentDBDelete))
}

func (a *App) handleConsoleTestNewExternalDB(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Engine    string `json:"engine"`
		URL       string `json:"url"`
		TimeoutMs int    `json:"timeoutMs"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	raw := strings.TrimSpace(body.URL)
	if raw == "" {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "缺少连接串", map[string]any{"field": "url"}))
		return
	}
	cn, err := parseExternalURL(body.Engine, raw)
	if err != nil {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", err.Error(), map[string]any{"field": "url"}))
		return
	}
	timeout := time.Duration(body.TimeoutMs) * time.Millisecond
	if timeout <= 0 || timeout > 10*time.Second {
		timeout = 5 * time.Second
	}
	tmp := &Database{ID: "test", Engine: cn.Engine, Mode: "external"}
	res, apiErr := a.testExternalConn(r.Context(), tmp, raw, timeout)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	a.audit(r.Context(), "console", "", "", "db_test", RiskAuto, true, "测试外部数据库连接（"+cn.Engine+" "+cn.redactedEndpoint()+"）",
		map[string]any{"engine": cn.Engine, "endpoint": cn.redactedEndpoint(), "ok": true})
	writeJSON(w, 200, map[string]any{"ok": true, "test": res, "endpoint": cn.redactedEndpoint()})
}

// testExternalConn tests a connection URL without persisting it (never echoes
// the URL itself).
func (a *App) testExternalConn(ctx context.Context, d *Database, rawURL string, timeout time.Duration) (map[string]any, *apiError) {
	enc, err := encryptSecret(rawURL)
	if err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "加密连接串失败", nil)
	}
	probe := *d
	probe.Mode = "external"
	probe.ExternalURLEnc = enc
	return a.testDatabaseConnection(ctx, &probe, timeout)
}

func (a *App) handleConsoleTestDatabase(w http.ResponseWriter, r *http.Request) {
	d, err := a.getDatabase(r.Context(), r.PathValue("id"))
	if err != nil || d == nil {
		writeAPIError(w, newAPIError(404, "ND_E_DB_NOT_FOUND", "数据库不存在", nil))
		return
	}
	res, apiErr := a.testDatabaseConnection(r.Context(), d, 5*time.Second)
	if apiErr != nil {
		a.audit(r.Context(), "console", "", d.AppID, "db_test", RiskAuto, false, "测试数据库连接失败："+d.Name, map[string]any{"dbId": d.ID, "engine": d.Engine, "mode": d.Mode})
		writeAPIError(w, apiErr)
		return
	}
	a.audit(r.Context(), "console", "", d.AppID, "db_test", RiskAuto, true, "测试数据库连接 "+d.Name, map[string]any{"dbId": d.ID, "engine": d.Engine, "mode": d.Mode, "latencyMs": res["latencyMs"]})
	writeJSON(w, 200, map[string]any{"ok": true, "test": res})
}

func (a *App) handleConsoleDBOverviewDetail(w http.ResponseWriter, r *http.Request) {
	d, err := a.getDatabase(r.Context(), r.PathValue("id"))
	if err != nil || d == nil {
		writeAPIError(w, newAPIError(404, "ND_E_DB_NOT_FOUND", "数据库不存在", nil))
		return
	}
	ctx := r.Context()
	bindings, _ := a.listDBBindings(ctx, d.ID)
	boundApps := []map[string]any{}
	for _, b := range bindings {
		envNames := []string{}
		for _, v := range b.Env {
			if v != "" {
				envNames = append(envNames, v)
			}
		}
		boundApps = append(boundApps, map[string]any{"appId": b.AppID, "key": b.DBKey, "envNames": envNames})
	}
	backups, _ := a.listBackups(ctx, d.ID)
	if backups == nil {
		backups = []Backup{}
	}
	settings, _ := a.loadSettings(ctx)
	pol := a.dbPolicyFor(ctx, d, settings)
	view := map[string]any{
		"database": publicDBView(d), "boundApps": boundApps, "backups": backups,
		"dumps": map[string]any{"count": len(backups)}, "backupPolicy": pol,
	}
	if d.Mode == "external" {
		if _, extURL, derr := a.dbSecret(d); derr == nil {
			if cn, perr := parseExternalURL(d.Engine, extURL); perr == nil {
				view["host"] = cn.Host
				view["port"] = cn.Port
				view["databaseName"] = cn.Database
				view["endpoint"] = cn.redactedEndpoint()
			}
		}
	} else {
		view["host"] = "127.0.0.1"
		view["port"] = d.Port
		view["container"] = d.Container
	}
	if stats, serr := a.collectDBStatsWithTimeout(ctx, d, 5*time.Second); serr == nil && stats != nil {
		view["stats"] = stats
		view["tables"] = stats.TableCount
		view["rows"] = stats.RowCount
		if d.SizeBytes == 0 && stats.DatabaseSizeBytes > 0 {
			view["sizeBytes"] = stats.DatabaseSizeBytes
		}
	} else if serr != nil {
		view["statsError"] = tailString(RedactString(serr.Error()), 200)
	}
	writeJSON(w, 200, view)
}

func (a *App) handleConsoleDBStart(w http.ResponseWriter, r *http.Request) {
	a.dbLifecycleAction(w, r, "start")
}

func (a *App) handleConsoleDBStop(w http.ResponseWriter, r *http.Request) {
	a.dbLifecycleAction(w, r, "stop")
}

func (a *App) handleConsoleDBRestart(w http.ResponseWriter, r *http.Request) {
	if !a.dbLifecycleStep(w, r, "stop") {
		return
	}
	if a.dbLifecycleStep(w, r, "start") {
		d, _ := a.getDatabase(r.Context(), r.PathValue("id"))
		writeJSON(w, 200, map[string]any{"ok": true, "database": publicDBView(d), "status": d.Status})
	}
}

func (a *App) dbLifecycleAction(w http.ResponseWriter, r *http.Request, action string) {
	if a.dbLifecycleStep(w, r, action) {
		d, _ := a.getDatabase(r.Context(), r.PathValue("id"))
		writeJSON(w, 200, map[string]any{"ok": true, "database": publicDBView(d), "status": d.Status})
	}
}

func (a *App) dbLifecycleStep(w http.ResponseWriter, r *http.Request, action string) bool {
	ctx := r.Context()
	d, err := a.getDatabase(ctx, r.PathValue("id"))
	if err != nil || d == nil {
		writeAPIError(w, newAPIError(404, "ND_E_DB_NOT_FOUND", "数据库不存在", nil))
		return false
	}
	if d.Mode == "external" {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "外部数据库由外部管理，不支持通过本机启动/停止", map[string]any{"dbId": d.ID, "mode": d.Mode}))
		return false
	}
	if d.Mode == "managed" && !isRunningInRuntime(d, a) && action == "start" && d.Status == "deleted" {
		writeAPIError(w, newAPIError(404, "ND_E_DB_NOT_FOUND", "数据库已删除", nil))
		return false
	}
	drv := a.driverFor(d)
	switch action {
	case "stop":
		stopper, ok := drv.(dbStopper)
		if !ok {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "当前驱动不支持停止数据库", nil))
			return false
		}
		if err := stopper.Stop(ctx, d); err != nil {
			writeAPIError(w, dbUnavailable("停止数据库失败：", err))
			return false
		}
		d.Status = "stopped"
		_ = a.updateDatabase(ctx, d)
		a.audit(ctx, "console", "", d.AppID, "db_stop", RiskAuto, true, "停止数据库 "+d.Name, map[string]any{"dbId": d.ID, "container": d.Container})
		return true
	case "start":
		starter, ok := drv.(dbStarter)
		if !ok {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "当前驱动不支持启动数据库", nil))
			return false
		}
		pw, err := a.dbSecretForDriver(d)
		if err != nil {
			writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "解密数据库凭据失败", nil))
			return false
		}
		if err := starter.Start(ctx, d, pw); err != nil {
			d.Status = "error"
			_ = a.updateDatabase(ctx, d)
			writeAPIError(w, dbUnavailable("启动数据库失败：", err))
			return false
		}
		d.Status = "running"
		_ = a.updateDatabase(ctx, d)
		a.audit(ctx, "console", "", d.AppID, "db_start", RiskAuto, true, "启动数据库 "+d.Name, map[string]any{"dbId": d.ID, "container": d.Container})
		return true
	}
	writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "未知操作："+action, nil))
	return false
}

func isRunningInRuntime(d *Database, a *App) bool {
	return d.Mode == "managed" && d.Status == "running"
}

func (a *App) handleConsoleUpdateDatabase(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	d, err := a.getDatabase(ctx, r.PathValue("id"))
	if err != nil || d == nil {
		writeAPIError(w, newAPIError(404, "ND_E_DB_NOT_FOUND", "数据库不存在", nil))
		return
	}
	var body struct {
		URL       string `json:"url"`
		Test      bool   `json:"test"`
		QuotaMb   int    `json:"quotaMb"`
		Retention *int   `json:"retentionDays"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	changed := []string{}
	if strings.TrimSpace(body.URL) != "" {
		if d.Mode != "external" {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "只有外部数据库可以更新连接串", map[string]any{"field": "url"}))
			return
		}
		raw := strings.TrimSpace(body.URL)
		cn, perr := parseExternalURL(d.Engine, raw)
		if perr != nil {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", perr.Error(), map[string]any{"field": "url"}))
			return
		}
		if body.Test {
			if _, apiErr := a.testExternalConn(ctx, d, raw, 5*time.Second); apiErr != nil {
				writeAPIError(w, apiErr)
				return
			}
		}
		enc, eerr := encryptSecret(raw)
		if eerr != nil {
			writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "加密连接串失败", nil))
			return
		}
		d.ExternalURLEnc = enc
		d.Status = "running"
		_ = cn
		changed = append(changed, "url")
	}
	if body.QuotaMb > 0 {
		if body.QuotaMb < 256 || body.QuotaMb > 16384 {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "数据库配额需在 256–16384 MB 之间", map[string]any{"field": "quotaMb"}))
			return
		}
		if d.Mode != "managed" {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "只有托管数据库可以设置配额", map[string]any{"field": "quotaMb"}))
			return
		}
		d.QuotaMb = body.QuotaMb
		changed = append(changed, "quotaMb")
		// Best-effort live resize of the container limits.
		if dd, ok := a.driverFor(d).(*dockerDBDriver); ok && dd.dbBinary() != "" {
			_, _, _ = dd.run(ctx, 15*time.Second, nil, "update",
				"--memory", strconv.Itoa(d.QuotaMb)+"m", "--cpus", strconv.FormatFloat(dbCPUForQuota(d.QuotaMb), 'f', 2, 64), d.Container)
		}
	}
	if body.Retention != nil {
		if *body.Retention < 0 || *body.Retention > 365 {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "备份保留天数需在 0–365 之间（0 表示继承全局）", map[string]any{"field": "retentionDays"}))
			return
		}
		if apiErr := a.patchBackupPolicy(ctx, PatchBackupPolicyBody{PerDatabase: map[string]struct {
			RetentionDays *int  `json:"retentionDays"`
			DailyEnabled  *bool `json:"dailyEnabled"`
		}{d.ID: {RetentionDays: body.Retention}}}); apiErr != nil {
			writeAPIError(w, apiErr)
			return
		}
		changed = append(changed, "retentionDays")
	}
	if len(changed) == 0 {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "没有可更新的字段（支持 url/test/quotaMb/retentionDays）", nil))
		return
	}
	if err := a.updateDatabase(ctx, d); err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "保存数据库失败", nil))
		return
	}
	_ = a.writeDumpsManifest(ctx, d)
	action := "db_update"
	if d.Mode == "external" && strings.Contains(strings.Join(changed, ","), "url") {
		action = "db_update_external"
	}
	a.audit(ctx, "console", "", d.AppID, action, RiskAuto, true, "更新数据库 "+d.Name+"（"+strings.Join(changed, ",")+"）", map[string]any{"dbId": d.ID, "fields": changed})
	writeJSON(w, 200, map[string]any{"ok": true, "database": publicDBView(d), "changed": changed})
}

func (a *App) handleConsoleDBDumpDownload(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	d, err := a.getDatabase(ctx, r.PathValue("id"))
	if err != nil || d == nil {
		writeAPIError(w, newAPIError(404, "ND_E_DB_NOT_FOUND", "数据库不存在", nil))
		return
	}
	b, _ := a.getBackupForDB(r.PathValue("backupId"), d.ID)
	if b == nil {
		writeAPIError(w, newAPIError(404, "ND_E_BACKUP_NOT_FOUND", "备份不存在或不属于该数据库", nil))
		return
	}
	if b.Status == "failed" || b.File == "" {
		writeAPIError(w, newAPIError(404, "ND_E_BACKUP_NOT_FOUND", "备份文件不可用（备份失败）", nil))
		return
	}
	full := filepath.Join(a.dbDumpsDir(d), filepath.Base(b.File))
	data, rerr := os.ReadFile(full)
	if rerr != nil {
		writeAPIError(w, newAPIError(404, "ND_E_BACKUP_NOT_FOUND", "备份文件不存在", nil))
		return
	}
	a.audit(ctx, "console", "", d.AppID, "db_backup_download", RiskAuto, true, "下载数据库备份 "+d.Name+"（"+b.File+"）", map[string]any{"dbId": d.ID, "backupId": b.ID})
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Content-Disposition", `attachment; filename="`+filepath.Base(b.File)+`"`)
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(data)
}

// getBackupForDB returns a backup row only when it belongs to dbID.
func (a *App) getBackupForDB(backupID, dbID string) (*Backup, error) {
	b, err := a.getBackup(context.Background(), backupID)
	if err != nil || b == nil || (dbID != "" && b.DBID != dbID) {
		return nil, err
	}
	return b, nil
}

func (a *App) handleConsoleListAllBackups(w http.ResponseWriter, r *http.Request) {
	items, summary, err := a.listAllBackups(r.Context(), r.URL.Query().Get("dbId"))
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询备份列表失败", nil))
		return
	}
	policy, _ := a.listBackupPolicies(r.Context())
	writeJSON(w, 200, map[string]any{"items": items, "total": len(items), "summary": summary, "policy": policy})
}

func (a *App) handleConsoleGetBackupPolicy(w http.ResponseWriter, r *http.Request) {
	policy, apiErr := a.listBackupPolicies(r.Context())
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	writeJSON(w, 200, policy)
}

func (a *App) handleConsolePatchBackupPolicy(w http.ResponseWriter, r *http.Request) {
	var body PatchBackupPolicyBody
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	if apiErr := a.patchBackupPolicy(r.Context(), body); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	policy, _ := a.listBackupPolicies(r.Context())
	writeJSON(w, 200, map[string]any{"ok": true, "policy": policy})
}

func (a *App) handleConsoleMaintenanceRun(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Tasks []string `json:"tasks"`
		Task  string   `json:"task"`
		Force bool     `json:"force"`
	}
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &body); err != nil {
			writeDecodeErr(w, err)
			return
		}
	}
	tasks := body.Tasks
	if len(tasks) == 0 && strings.TrimSpace(body.Task) != "" {
		tasks = []string{body.Task}
	}
	for _, t := range tasks {
		switch strings.ToLower(strings.TrimSpace(t)) {
		case "all", "daily_backups", "retention", "snapshots":
		default:
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "未知维护任务："+t+"（支持 daily_backups/retention/snapshots/all）", map[string]any{"field": "tasks"}))
			return
		}
	}
	results := a.RunMaintenance(r.Context(), tasks, body.Force)
	a.audit(r.Context(), "console", "", "", "maintenance_run", RiskAuto, true, "手动运行维护任务："+strings.Join(tasks, ","), map[string]any{"tasks": tasks, "force": body.Force, "results": results})
	writeJSON(w, 200, map[string]any{"ok": true, "results": results})
}

func (a *App) handleConsoleListAlerts(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	unacked := q.Get("unacked") == "1" || q.Get("unacked") == "true"
	items, unackedCount, err := a.listDBAlerts(r.Context(), q.Get("kind"), q.Get("dbId"), unacked, limit)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询告警失败", nil))
		return
	}
	writeJSON(w, 200, map[string]any{"items": items, "total": len(items), "unacked": unackedCount})
}

func (a *App) handleConsoleAckAlert(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ok, err := a.ackDBAlert(r.Context(), id)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "确认告警失败", nil))
		return
	}
	_ = ok // already-acked and missing ids are both idempotent successes for the UI
	a.audit(r.Context(), "console", "", "", "alert_ack", RiskAuto, true, "确认告警 "+id, map[string]any{"alertId": id})
	writeJSON(w, 200, map[string]any{"ok": true, "id": id})
}

func (a *App) handleConsoleAckAllAlerts(w http.ResponseWriter, r *http.Request) {
	n, err := a.ackAllDBAlerts(r.Context())
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "确认告警失败", nil))
		return
	}
	a.audit(r.Context(), "console", "", "", "alert_ack", RiskAuto, true, "确认全部告警（"+strconv.FormatInt(n, 10)+" 条）", map[string]any{"count": n})
	writeJSON(w, 200, map[string]any{"ok": true, "acked": n})
}

/* ---------------- Agent db_delete ---------------- */

func (a *App) handleAgentDBDelete(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	d, apiErr := a.requireDBForAgent(r, ac, r.PathValue("dbId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	var body struct {
		Purge bool `json:"purge"`
	}
	if r.ContentLength > 0 {
		_ = decodeJSON(r, &body)
	}
	bindings, _ := a.listDBBindings(r.Context(), d.ID)
	if len(bindings) > 0 {
		writeAPIError(w, newAPIError(409, "ND_E_DB_IN_USE", "数据库仍被应用绑定，不能删除（请先在 Console 解除绑定或强制删除）", map[string]any{"boundApps": len(bindings)}))
		return
	}
	c := &Confirmation{
		AppID: d.AppID, DBID: d.ID, TokenID: ac.Token.ID, Action: "db_delete",
		Title:   "删除数据库 " + d.Name,
		Summary: "是否删除数据库「" + d.Name + "」（" + d.Engine + "/" + d.Mode + "）？删除后容器/记录会被移除，数据默认保留到 deleted-<时间> 目录（purge=true 时彻底删除），此操作不可撤销。",
		Payload: map[string]any{"dbId": d.ID, "purge": body.Purge},
	}
	conf, apiErr2 := a.createPendingConfirmation(r.Context(), c)
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	a.audit(r.Context(), "agent", ac.Token.ID, d.AppID, "db_delete", RiskConfirm, true, "请求删除数据库 "+d.Name+"（待用户二次确认）", map[string]any{"dbId": d.ID, "confirmationId": conf.ID, "purge": body.Purge})
	writeJSON(w, 200, pendingConfirmationResponse(conf))
}

var _ = json.Marshal
