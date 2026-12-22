package nebulaedeploy

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

func (a *App) registerConsole(mux *http.ServeMux) {
	mux.HandleFunc("GET /console/overview", a.handleConsoleOverview)
	mux.HandleFunc("GET /console/apps", a.handleConsoleListApps)
	mux.HandleFunc("POST /console/apps", a.handleConsoleCreateApp)
	mux.HandleFunc("GET /console/apps/{appId}", a.handleConsoleAppDetail)
	mux.HandleFunc("DELETE /console/apps/{appId}", a.handleConsoleDeleteApp)
	mux.HandleFunc("POST /console/apps/{appId}/start", a.handleConsoleAppStart)
	mux.HandleFunc("POST /console/apps/{appId}/stop", a.handleConsoleAppStop)
	mux.HandleFunc("POST /console/apps/{appId}/restart", a.handleConsoleAppRestart)
	mux.HandleFunc("POST /console/apps/{appId}/rollback", a.handleConsoleAppRollback)
	mux.HandleFunc("POST /console/apps/{appId}/snapshots", a.handleConsoleAppSnapshot)
	mux.HandleFunc("GET /console/apps/{appId}/logs", a.handleConsoleAppLogs)
	mux.HandleFunc("GET /console/apps/{appId}/versions", a.handleConsoleAppVersions)
	mux.HandleFunc("GET /console/confirmations", a.handleConsoleListConfirmations)
	mux.HandleFunc("GET /console/confirmations/{id}", a.handleConsoleGetConfirmation)
	mux.HandleFunc("POST /console/confirmations/{id}/approve", a.handleConsoleApproveConfirmation)
	mux.HandleFunc("POST /console/confirmations/{id}/reject", a.handleConsoleRejectConfirmation)
	mux.HandleFunc("GET /console/tokens", a.handleConsoleListTokens)
	mux.HandleFunc("POST /console/tokens", a.handleConsoleCreateToken)
	mux.HandleFunc("DELETE /console/tokens/{id}", a.handleConsoleRevokeToken)
	mux.HandleFunc("GET /console/databases", a.handleConsoleListDatabases)
	mux.HandleFunc("POST /console/databases", a.handleConsoleCreateDatabase)
	mux.HandleFunc("POST /console/databases/external", a.handleConsoleCreateExternalDB)
	mux.HandleFunc("DELETE /console/databases/{id}", a.handleConsoleDeleteDatabase)
	mux.HandleFunc("POST /console/databases/{id}/backup", a.handleConsoleDBBackup)
	mux.HandleFunc("GET /console/databases/{id}/backups", a.handleConsoleDBListBackups)
	mux.HandleFunc("POST /console/databases/{id}/restore", a.handleConsoleDBRestore)
	mux.HandleFunc("POST /console/databases/{id}/query", a.handleConsoleDBQuery)
	mux.HandleFunc("GET /console/domains", a.handleConsoleListDomains)
	mux.HandleFunc("POST /console/domains/bind", a.handleConsoleBindDomain)
	mux.HandleFunc("POST /console/domains/check", a.handleConsoleCheckDomain)
	mux.HandleFunc("POST /console/domains/unbind", a.handleConsoleUnbindDomain)
	mux.HandleFunc("POST /console/domains/fake-dns", a.handleConsoleFakeDNS)
	mux.HandleFunc("POST /console/domains/renew", a.handleConsoleDomainsRenew)
	mux.HandleFunc("POST /console/domains/recheck", a.handleConsoleDomainsRecheck)
	mux.HandleFunc("POST /console/domain/recheck", a.handleConsoleDomainsRecheck)
	mux.HandleFunc("GET /console/proxy/routes", a.handleConsoleProxyRoutes)
	mux.HandleFunc("GET /console/proxy/preview", a.handleConsoleProxyPreview)
	mux.HandleFunc("GET /console/proxy/events", a.handleConsoleProxyEvents)
	mux.HandleFunc("GET /console/settings", a.handleConsoleGetSettings)
	mux.HandleFunc("PATCH /console/settings", a.handleConsolePatchSettings)
	mux.HandleFunc("GET /console/audit", a.handleConsoleAudit)
	mux.HandleFunc("GET /console/health", a.handleConsoleHealth)
	a.registerDBRoutes(mux)
	a.registerUploadConsole(mux)
	a.registerImageRoutes(mux)
	a.registerConsoleOps(mux)
}

func (a *App) handleConsoleOverview(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	apps, _ := a.listApps(ctx, "admin")
	appItems := []map[string]any{}
	for i := range apps {
		appItems = append(appItems, appSummary(a, ctx, &apps[i]))
	}
	dbs, _ := a.dbOverview(ctx, "")
	pending, _ := a.listConfirmations(ctx, "pending", "")
	now := time.Now().UTC()
	pendingCount := 0
	for i := range pending {
		if exp, ok := parseISO(pending[i].ExpiresAt); ok && now.After(exp) {
			continue
		}
		pendingCount++
	}
	domains, _ := a.listAllActiveDomains(ctx)
	domViews := []map[string]any{}
	settings, _ := a.loadSettings(ctx)
	for i := range domains {
		domViews = append(domViews, domainAgentView(&domains[i], settings))
	}
	audit, _ := a.listAudit(ctx, 20)
	// snapshot count
	snapCount := 0
	if db := a.currentDB(); db != nil {
		_ = queryRowContext(ctx, db, `SELECT COUNT(1) FROM nd_snapshots`).Scan(&snapCount)
	}
	rtName := a.RuntimeName()
	_, unackedAlerts, _ := a.listDBAlerts(ctx, "", "", true, 1)
	writeJSON(w, 200, map[string]any{
		"unackedAlerts": unackedAlerts,
		"features": map[string]any{
			"sse": true, "preheat": true, "projects": true, "batch": true, "usage": true,
			"webhooks": true, "tokenRotate": true, "externalDbTest": true, "domainRenew": true,
		},
		"server": map[string]any{
			"serverId": a.ServerID(), "version": PluginVersion, "runtimeMode": a.runtimeMode, "runtimeBackend": rtName,
			"dockerAvailable": dockerAvailable(), "systemdAvailable": systemdAvailable(), "sse": true,
			"serverIp": serverIPOf(settings), "serverIpSource": serverIPSource(settings), "proxyPort": settings.ProxyPort,
			"proxyBackend": proxyNameOf(a), "certProvider": certNameOf(a), "dnsMode": dnsModeOf(settings),
		},
		"apps": appItems, "databases": dbs, "domains": domViews,
		"pendingConfirmations": pendingCount, "snapshots": snapCount, "audit": audit,
		"recovery": a.recoveryInfo(),
	})
}

func (a *App) handleConsoleListApps(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	user := canonicalUser(consoleUser(r))
	apps, _ := a.listApps(ctx, user)
	projectFilter := r.URL.Query().Get("projectId")
	if projectFilter == "" {
		projectFilter = r.URL.Query().Get("project")
	}
	apps = a.filterAppsByProject(ctx, user, apps, projectFilter)
	items := []map[string]any{}
	for i := range apps {
		items = append(items, appSummary(a, ctx, &apps[i]))
	}
	writeJSON(w, 200, map[string]any{"apps": items, "items": items, "total": len(items), "projectId": projectFilter})
}

func (a *App) handleConsoleCreateApp(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name        string `json:"name"`
		Environment string `json:"environment"`
		Stack       string `json:"stack"`
		ProjectID   string `json:"projectId"`
		ProjectName string `json:"projectName"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	ctx := r.Context()
	user := canonicalUser(consoleUser(r))
	projectID := strings.TrimSpace(body.ProjectID)
	projectName := strings.TrimSpace(body.ProjectName)
	if projectName != "" {
		p, _ := a.getProjectByName(ctx, user, projectName)
		if p == nil {
			if !validProjectName(projectName) {
				writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "项目名称需为 1–64 个字符且不能包含控制字符", map[string]any{"field": "projectName"}))
				return
			}
			now := nowISO()
			p = &Project{ID: newID("prj"), User: user, Name: projectName, CreatedAt: now, UpdatedAt: now}
			p.ProjectID = p.ID
			if err := a.insertProject(ctx, p); err != nil {
				if isUniqueErr(err) {
					p, _ = a.getProjectByName(ctx, user, projectName)
				}
			}
			if p == nil {
				writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "创建项目失败", nil))
				return
			}
		}
		projectID = p.ID
	}
	if projectID != "" {
		p, _ := a.getProjectByID(ctx, projectID)
		if p == nil {
			writeAPIError(w, newAPIError(404, "ND_E_NOT_FOUND", "项目不存在："+projectID, map[string]any{"projectId": projectID, "resource": "project"}))
			return
		}
	}
	app, created, apiErr := a.ResolveApp(ctx, user, body.Name, body.Environment, body.Stack, projectID, nil)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if !created {
		writeAPIError(w, newAPIError(409, "ND_E_VALIDATION", "同名应用已存在："+app.Name, map[string]any{"appId": app.ID}))
		return
	}
	if projectID == "" {
		a.ensureProjectForNewApp(ctx, app)
	}
	writeJSON(w, 201, map[string]any{"ok": true, "app": appSummary(a, ctx, app)})
}

func (a *App) handleConsoleAppDetail(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	ctx := r.Context()
	releases, _ := a.listReleases(ctx, app.ID)
	shellReleases := map[string]any{}
	_ = shellReleases
	relViews := []map[string]any{}
	for _, rel := range releases {
		relViews = append(relViews, map[string]any{
			"version": rel.Version, "bundleId": rel.BundleID, "stack": rel.Bundle.Stack, "path": rel.Path,
			"status": rel.Status, "createdAt": rel.CreatedAt, "hashes": rel.Hashes,
		})
	}
	deps, _ := a.listDeployments(ctx, app.ID, 50)
	depViews := []map[string]any{}
	for i := range deps {
		depViews = append(depViews, deploymentSummary(&deps[i]))
	}
	snaps, _ := a.listSnapshots(ctx, app.ID, "")
	domains, _ := a.listDomains(ctx, app.ID, true)
	domViews := []map[string]any{}
	settings, _ := a.loadSettings(ctx)
	for i := range domains {
		domViews = append(domViews, domainAgentView(&domains[i], settings))
	}
	bindings, _ := a.listAppDatabases(ctx, app.ID)
	dbViews := []map[string]any{}
	for _, b := range bindings {
		d, _ := a.getDatabase(ctx, b.DBID)
		if d == nil {
			continue
		}
		dbViews = append(dbViews, map[string]any{"key": b.DBKey, "dbId": d.ID, "name": d.Name, "engine": d.Engine, "mode": d.Mode, "status": d.Status, "env": b.Env})
	}
	writeJSON(w, 200, map[string]any{
		"app": appSummary(a, ctx, app), "manifest": app.ManifestYAML, "versions": relViews, "releases": relViews,
		"deployments": depViews, "snapshots": snaps, "domains": domViews, "databases": dbViews,
		"preheats": a.previewsView(ctx, app, "running"),
		"quota":    app.Quota, "usage": a.appUsageView(ctx, app), "projectName": a.projectName(ctx, app.ProjectID),
		"runtimeInfo": map[string]any{"runtime": a.RuntimeName(), "port": app.Port, "dataSizeBytes": app.DataSizeBytes},
	})
}

func (a *App) handleConsoleDeleteApp(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	var body struct {
		Confirm       bool `json:"confirm"`
		SecondConfirm bool `json:"secondConfirm"`
		DeleteData    bool `json:"deleteData"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	if !body.Confirm {
		writeAPIError(w, newAPIError(400, "ND_E_SECOND_CONFIRM_REQUIRED", "删除应用需要确认（confirm:true）", nil))
		return
	}
	if !body.SecondConfirm {
		writeAPIError(w, newAPIError(400, "ND_E_SECOND_CONFIRM_REQUIRED", "删除应用为高风险操作，需要二次确认（secondConfirm:true）", nil))
		return
	}
	if apiErr := a.deleteApp(r.Context(), app, body.DeleteData); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "appId": app.ID, "deleted": true})
}

func (a *App) handleConsoleAppStart(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if apiErr := a.startApp(r.Context(), app); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "app": appSummary(a, r.Context(), app)})
}

func (a *App) handleConsoleAppStop(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if err := a.stopApp(r.Context(), app); err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "停止应用失败："+RedactString(err.Error()), nil))
		return
	}
	a.audit(r.Context(), "console", "", app.ID, "stop", RiskAuto, true, "停止应用 "+app.Name, nil)
	writeJSON(w, 200, map[string]any{"ok": true, "app": appSummary(a, r.Context(), app)})
}

func (a *App) handleConsoleAppRestart(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	_ = a.stopApp(r.Context(), app)
	if apiErr := a.startApp(r.Context(), app); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "app": appSummary(a, r.Context(), app)})
}

func (a *App) handleConsoleAppRollback(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	var body struct {
		ToVersion int    `json:"toVersion"`
		Reason    string `json:"reason"`
	}
	if r.ContentLength > 0 {
		_ = decodeJSON(r, &body)
	}
	res, apiErr2 := a.RollbackTo(r.Context(), app.ID, body.ToVersion, nonBlankOr(body.Reason, "console rollback"), "console", "")
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	writeJSON(w, 200, res)
}

func (a *App) handleConsoleAppSnapshot(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	var body struct {
		Label string `json:"label"`
	}
	_ = decodeJSON(r, &body)
	s, apiErr2 := a.createSnapshot(r.Context(), app, "manual", body.Label, app.CurrentVersion)
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	writeJSON(w, 201, map[string]any{"ok": true, "snapshot": s})
}

func (a *App) handleConsoleAppLogs(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	lines := 300
	if n, err := strconv.Atoi(r.URL.Query().Get("lines")); err == nil && n > 0 {
		lines = n
	}
	version := app.CurrentVersion
	if n, err := strconv.Atoi(strings.TrimPrefix(r.URL.Query().Get("version"), "v")); err == nil && n > 0 {
		version = n
	}
	out, _ := tailLines(filepath.Join(a.appDir(app.User, app.Slug), "logs", "runtime-v"+strconv.Itoa(version)+".log"), lines)
	writeJSON(w, 200, map[string]any{"lines": out, "version": version, "truncated": len(out) >= lines})
}

func (a *App) handleConsoleAppVersions(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	writeJSON(w, 200, a.buildVersionsView(r.Context(), app))
}

func (a *App) handleConsoleListConfirmations(w http.ResponseWriter, r *http.Request) {
	a.expireConfirmations(r.Context())
	status := r.URL.Query().Get("status")
	if status == "" {
		status = "all"
	}
	list, _ := a.listConfirmations(r.Context(), status, r.URL.Query().Get("appId"))
	writeJSON(w, 200, map[string]any{"items": list, "total": len(list)})
}

func (a *App) handleConsoleGetConfirmation(w http.ResponseWriter, r *http.Request) {
	c, err := a.getConfirmation(r.Context(), r.PathValue("id"))
	if err != nil || c == nil {
		writeAPIError(w, newAPIError(404, "ND_E_CONFIRM_NOT_FOUND", "确认请求不存在", nil))
		return
	}
	if c.Status == "pending" {
		if exp, ok := parseISO(c.ExpiresAt); ok && time.Now().UTC().After(exp) {
			c.Status = "expired"
			c.DecidedAt = nowISO()
			if err := a.updateConfirmation(r.Context(), c); err != nil {
				writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "更新确认状态失败", nil))
				return
			}
			a.emitConfirmation(r.Context(), c, "expired", "待确认请求已过期："+c.Title)
		}
	}
	writeJSON(w, 200, map[string]any{"confirmation": c})
}

func (a *App) handleConsoleApproveConfirmation(w http.ResponseWriter, r *http.Request) {
	user := consoleUser(r)
	ctx := r.Context()
	c, err := a.getConfirmation(ctx, r.PathValue("id"))
	if err != nil || c == nil {
		writeAPIError(w, newAPIError(404, "ND_E_CONFIRM_NOT_FOUND", "确认请求不存在", nil))
		return
	}
	if c.Status != "pending" {
		if c.Status == "expired" {
			a.emitConfirmation(ctx, c, "expired", "待确认请求已过期："+c.Title)
			writeAPIError(w, newAPIError(410, "ND_E_CONFIRM_EXPIRED", "确认请求已过期", map[string]any{"id": c.ID}))
			return
		}
		writeAPIError(w, newAPIError(409, "ND_E_CONFIRM_DONE", "该确认请求已处理（"+c.Status+"）", map[string]any{"status": c.Status}))
		return
	}
	// Status is re-checked atomically via claimConfirmation (UPDATE ... WHERE status='pending').
	if exp, ok := parseISO(c.ExpiresAt); ok && time.Now().UTC().After(exp) {
		c.Status = "expired"
		c.DecidedAt = nowISO()
		if err := a.updateConfirmation(ctx, c); err != nil {
			writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "更新确认状态失败", map[string]any{"confirmationId": c.ID}))
			return
		}
		a.audit(ctx, "system", "", c.AppID, "confirm_expired", RiskConfirm, true, "待确认请求过期："+c.Action+"（"+c.Title+"）", map[string]any{"confirmationId": c.ID})
		a.emitConfirmation(ctx, c, "expired", "待确认请求已过期："+c.Title)
		writeAPIError(w, newAPIError(410, "ND_E_CONFIRM_EXPIRED", "确认请求已过期", map[string]any{"id": c.ID}))
		return
	}
	if c.User != "" && c.User != user {
		writeAPIError(w, newAPIError(403, "ND_E_CONFIRM_USER", "只有发起确认绑定的用户（"+c.User+"）可以确认此操作", nil))
		return
	}
	var body struct {
		SecondConfirm bool `json:"secondConfirm"`
	}
	if r.ContentLength > 0 {
		_ = decodeJSON(r, &body)
	}
	if c.RequiresSecond && !body.SecondConfirm {
		writeAPIError(w, newAPIError(400, "ND_E_SECOND_CONFIRM_REQUIRED", "此操作为高风险操作，需要二次确认（secondConfirm:true）", map[string]any{"requiresSecond": true}))
		return
	}
	// Atomically claim the pending confirmation (UPDATE ... WHERE status='pending').
	// Only the caller whose UPDATE affects exactly one row may execute the action;
	// concurrent/duplicate approvals get 409 ND_E_CONFIRM_DONE.
	now := nowISO()
	secondAt := ""
	if c.RequiresSecond {
		secondAt = now
	}
	claimed, claimErr := a.claimConfirmation(ctx, c.ID, now, user, secondAt)
	if claimErr != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "更新确认状态失败，未执行操作", map[string]any{"confirmationId": c.ID}))
		return
	}
	if !claimed {
		// Another request already claimed or decided this confirmation.
		cur, _ := a.getConfirmation(ctx, c.ID)
		status := "executing"
		if cur != nil && cur.Status != "" {
			status = cur.Status
		}
		if status == "expired" {
			writeAPIError(w, newAPIError(410, "ND_E_CONFIRM_EXPIRED", "确认请求已过期", map[string]any{"id": c.ID}))
			return
		}
		writeAPIError(w, newAPIError(409, "ND_E_CONFIRM_DONE", "该确认请求已处理或正在执行（"+status+"）", map[string]any{"status": status}))
		return
	}
	c.DecidedAt = now
	c.DecidedBy = user
	c.SecondConfirmedAt = secondAt
	c.Status = "executing"
	a.emitConfirmation(ctx, c, "approved", "已确认："+c.Title)
	// Ensure a confirmation is executed at most once per process lifetime even
	// if a caller somehow invokes the execution path directly.
	if !a.beginConfirmationExecution(c.ID) {
		writeAPIError(w, newAPIError(409, "ND_E_CONFIRM_DONE", "该确认请求已执行或正在执行", map[string]any{"confirmationId": c.ID}))
		return
	}
	execSucceeded := false
	defer func() { a.endConfirmationExecution(c.ID, execSucceeded) }()
	res, apiErr := a.executeConfirmation(ctx, c)
	if apiErr != nil {
		c.Status = "failed"
		c.ErrorCode = apiErr.Code
		c.ErrorDetail = apiErr.Message
		if err := a.updateConfirmation(ctx, c); err != nil {
			writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "保存确认失败状态出错："+err.Error(), map[string]any{"confirmationId": c.ID}))
			return
		}
		a.emitConfirmation(ctx, c, "failed", "执行失败："+c.Title+"（"+apiErr.Message+"）")
		writeAPIError(w, apiErr)
		return
	}
	c.Status = "executed"
	c.Result = res
	if err := a.updateConfirmation(ctx, c); err != nil {
		c.Status = "failed"
		c.ErrorCode = "ND_E_INTERNAL"
		c.ErrorDetail = "保存执行结果失败：" + err.Error()
		_ = a.updateConfirmation(ctx, c)
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "保存确认执行结果失败", map[string]any{"confirmationId": c.ID}))
		return
	}
	execSucceeded = true
	a.emitConfirmation(ctx, c, "executed", "已执行："+c.Title)
	writeJSON(w, 200, map[string]any{"ok": true, "confirmation": c})
}

// confirmationExecMu guards the in-process set of confirmations currently
// executing or already executed, providing an idempotency guard for the
// execution path in addition to the DB status transition.
var confirmationExecMu sync.Mutex
var confirmationExecuting = map[string]bool{}
var confirmationExecuted = map[string]bool{}

// beginConfirmationExecution records idempotency for one confirmation ID. It
// returns false if the confirmation is already executing or was executed in
// this process. The executing entry is cleared when execution completes (see
// endConfirmationExecution); the executed entry stays.
func (a *App) beginConfirmationExecution(id string) bool {
	if id == "" {
		return false
	}
	confirmationExecMu.Lock()
	defer confirmationExecMu.Unlock()
	if confirmationExecuting[id] || confirmationExecuted[id] {
		return false
	}
	confirmationExecuting[id] = true
	return true
}

func (a *App) endConfirmationExecution(id string, succeeded bool) {
	if id == "" {
		return
	}
	confirmationExecMu.Lock()
	defer confirmationExecMu.Unlock()
	delete(confirmationExecuting, id)
	if succeeded {
		confirmationExecuted[id] = true
	}
}

func (a *App) executeConfirmation(ctx context.Context, c *Confirmation) (map[string]any, *apiError) {
	switch c.Action {
	case "recover":
		return a.executeRecover(ctx, c)
	case "bind_domain":
		appID := strAny(c.Payload, "appId", c.AppID)
		app, apiErr := a.requireApp(ctx, appID)
		if apiErr != nil {
			return nil, apiErr
		}
		domainName := strAny(c.Payload, "domain", "")
		www := false
		if v, ok := c.Payload["www"].(bool); ok {
			www = v
		}
		d, apiErr2 := a.executeBindDomain(ctx, app, domainName, www)
		if apiErr2 != nil {
			return nil, apiErr2
		}
		settings, _ := a.loadSettings(ctx)
		return map[string]any{"ok": true, "domain": domainAgentView(d, settings)}, nil
	case "unbind_domain":
		appID := strAny(c.Payload, "appId", c.AppID)
		app, apiErr := a.requireApp(ctx, appID)
		if apiErr != nil {
			return nil, apiErr
		}
		if apiErr := a.unbindDomain(ctx, app, strAny(c.Payload, "domain", "")); apiErr != nil {
			return nil, apiErr
		}
		return map[string]any{"ok": true, "status": "unbound"}, nil
	case "db_restore":
		dbID := strAny(c.Payload, "dbId", c.DBID)
		backupID := strAny(c.Payload, "backupId", "")
		d, err := a.getDatabase(ctx, dbID)
		if err != nil || d == nil {
			return nil, newAPIError(404, "ND_E_DB_NOT_FOUND", "数据库不存在", nil)
		}
		b, _ := a.getBackup(ctx, backupID)
		if b == nil || b.DBID != d.ID {
			return nil, newAPIError(404, "ND_E_BACKUP_NOT_FOUND", "备份不存在或不属于该数据库", nil)
		}
		if apiErr := a.restoreDatabaseFromBackup(ctx, d, b); apiErr != nil {
			return nil, apiErr
		}
		a.audit(ctx, "console", c.TokenID, d.AppID, "db_restore", RiskConfirm, true, "恢复数据库 "+d.Name+"（备份 "+b.File+"）", map[string]any{"dbId": d.ID, "backupId": b.ID})
		return map[string]any{"ok": true, "dbId": d.ID, "backupId": b.ID, "restored": true}, nil
	case "delete_app":
		appID := strAny(c.Payload, "appId", c.AppID)
		app, apiErr := a.requireApp(ctx, appID)
		if apiErr != nil {
			return nil, apiErr
		}
		deleteData := false
		if v, ok := c.Payload["deleteData"].(bool); ok {
			deleteData = v
		}
		if apiErr := a.deleteApp(ctx, app, deleteData); apiErr != nil {
			return nil, apiErr
		}
		return map[string]any{"ok": true, "appId": app.ID, "deleted": true, "deleteData": deleteData}, nil
	case "db_delete":
		dbID := strAny(c.Payload, "dbId", c.DBID)
		d, _ := a.getDatabase(ctx, dbID)
		if d == nil {
			return nil, newAPIError(404, "ND_E_DB_NOT_FOUND", "数据库不存在", nil)
		}
		purge := false
		if v, ok := c.Payload["purge"].(bool); ok {
			purge = v
		}
		bindings, _ := a.listDBBindings(ctx, d.ID)
		if len(bindings) > 0 {
			return nil, newAPIError(409, "ND_E_DB_IN_USE", "数据库仍被应用绑定，不能删除", map[string]any{"boundApps": len(bindings)})
		}
		if apiErr := a.removeDatabase(ctx, d, purge); apiErr != nil {
			return nil, apiErr
		}
		return map[string]any{"ok": true, "dbId": d.ID, "deleted": true}, nil
	}
	return nil, newAPIError(400, "ND_E_VALIDATION", "不支持的确认动作："+c.Action, nil)
}

func (a *App) handleConsoleRejectConfirmation(w http.ResponseWriter, r *http.Request) {
	user := consoleUser(r)
	ctx := r.Context()
	c, err := a.getConfirmation(ctx, r.PathValue("id"))
	if err != nil || c == nil {
		writeAPIError(w, newAPIError(404, "ND_E_CONFIRM_NOT_FOUND", "确认请求不存在", nil))
		return
	}
	if c.Status != "pending" {
		writeAPIError(w, newAPIError(409, "ND_E_CONFIRM_DONE", "该确认请求已处理（"+c.Status+"）", map[string]any{"status": c.Status}))
		return
	}
	if c.User != "" && c.User != user {
		writeAPIError(w, newAPIError(403, "ND_E_CONFIRM_USER", "只有绑定用户可拒绝此操作", nil))
		return
	}
	c.Status = "rejected"
	c.DecidedAt = nowISO()
	c.DecidedBy = user
	if err := a.updateConfirmation(ctx, c); err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "更新确认状态失败", map[string]any{"confirmationId": c.ID}))
		return
	}
	a.audit(ctx, "console", c.TokenID, c.AppID, "reject", RiskConfirm, true, "拒绝待确认操作："+c.Action+"（"+c.Title+"）", map[string]any{"confirmationId": c.ID})
	a.emitConfirmation(ctx, c, "rejected", "已拒绝："+c.Title)
	writeJSON(w, 200, map[string]any{"ok": true, "status": "rejected", "confirmation": c})
}

/* ---------------- tokens ---------------- */

func (a *App) handleConsoleListTokens(w http.ResponseWriter, r *http.Request) {
	includeRevoked := r.URL.Query().Get("includeRevoked") == "1" || r.URL.Query().Get("includeRevoked") == "true"
	var list []Token
	if includeRevoked {
		list, _ = a.listTokensAll(r.Context())
	} else {
		list, _ = a.listTokens(r.Context())
	}
	if list == nil {
		list = []Token{}
	}
	items := make([]map[string]any, 0, len(list))
	for i := range list {
		t := &list[i]
		items = append(items, map[string]any{
			"id": t.ID, "user": t.User, "name": t.Name, "tier": t.Tier, "scopes": t.Scopes,
			"applications": t.Scopes.Applications, "actions": t.Scopes.Actions,
			"prefix": t.Prefix, "expiresAt": t.ExpiresAt, "revokedAt": t.RevokedAt,
			"lastUsedAt": t.LastUsedAt, "createdAt": t.CreatedAt, "expired": t.Expired, "revoked": t.RevokedAt != "",
			"active": t.RevokedAt == "" && !t.Expired,
		})
	}
	writeJSON(w, 200, map[string]any{"tokens": items, "items": items, "total": len(items)})
}

func (a *App) handleConsoleCreateToken(w http.ResponseWriter, r *http.Request) {
	user := consoleUser(r)
	var in CreateTokenInput
	if err := decodeJSON(r, &in); err != nil {
		writeDecodeErr(w, err)
		return
	}
	raw, t, apiErr := a.CreateToken(r.Context(), user, in)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	a.audit(r.Context(), "console", t.ID, "", "create_token", RiskAuto, true, "创建部署令牌 "+t.Name+"（tier="+t.Tier+"）", map[string]any{"tokenId": t.ID, "tier": t.Tier, "apps": t.Scopes.Applications})
	// Plaintext returned exactly once.
	writeJSON(w, 201, map[string]any{"ok": true, "token": raw, "id": t.ID, "info": t})
}

func (a *App) handleConsoleRevokeToken(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := a.revokeToken(r.Context(), id); err != nil {
		writeAPIError(w, newAPIError(404, "ND_E_NOT_FOUND", "令牌不存在或已撤销", nil))
		return
	}
	a.audit(r.Context(), "console", id, "", "revoke_token", RiskAuto, true, "撤销部署令牌 "+id, map[string]any{"tokenId": id})
	writeJSON(w, 200, map[string]any{"ok": true, "id": id})
}

/* ---------------- databases console ---------------- */

func (a *App) handleConsoleListDatabases(w http.ResponseWriter, r *http.Request) {
	items, _ := a.dbOverview(r.Context(), "")
	writeJSON(w, 200, map[string]any{"items": items, "databases": items, "total": len(items)})
}

func (a *App) handleConsoleCreateDatabase(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name    string `json:"name"`
		Engine  string `json:"engine"`
		Version string `json:"version"`
		AppID   string `json:"appId"`
		QuotaMb int    `json:"quotaMb"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	if existing, _ := a.getDatabaseByName(r.Context(), "admin", body.Name); existing != nil {
		writeAPIError(w, newAPIError(409, "ND_E_DB_NAME_TAKEN", "数据库名称已存在："+body.Name, map[string]any{"dbId": existing.ID}))
		return
	}
	if v := strings.TrimSpace(body.Version); v != "" {
		eng := strings.ToLower(strings.TrimSpace(body.Engine))
		if (eng == "postgres" && !strings.HasPrefix(v, "16")) || (eng == "mysql" && !strings.HasPrefix(v, "8")) {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "托管数据库版本仅支持 postgres 16 / mysql 8（可通过 postgresImage/mysqlImage 设置自定义镜像）", map[string]any{"field": "version"}))
			return
		}
	}
	d, apiErr := a.createManagedDatabase(r.Context(), "admin", body.Name, body.Engine, body.AppID, body.QuotaMb)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	a.audit(r.Context(), "console", "", d.AppID, "create_database", RiskAuto, true, "创建托管数据库 "+d.Name+"（"+d.Engine+"）", map[string]any{"dbId": d.ID, "engine": d.Engine, "quotaMb": d.QuotaMb})
	a.emitDB(r.Context(), d, "created", "创建托管数据库 "+d.Name+"（"+d.Engine+"）", map[string]any{"engine": d.Engine})
	writeJSON(w, 201, map[string]any{"ok": true, "database": publicDBView(d)})
}

func publicDBView(d *Database) map[string]any {
	if d == nil {
		return nil
	}
	return map[string]any{
		"id": d.ID, "name": d.Name, "engine": d.Engine, "mode": d.Mode, "version": d.Version, "status": d.Status,
		"port": d.Port, "database": d.DBName, "username": d.Username, "quotaMb": d.QuotaMb, "sizeBytes": d.SizeBytes,
		"container": d.Container, "external": d.Mode == "external",
		"createdAt": d.CreatedAt, "updatedAt": d.UpdatedAt,
	}
}

func (a *App) handleConsoleCreateExternalDB(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name   string `json:"name"`
		Engine string `json:"engine"`
		URL    string `json:"url"`
		AppID  string `json:"appId"`
		Test   bool   `json:"test"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	body.Engine = strings.ToLower(strings.TrimSpace(body.Engine))
	if !reAppName.MatchString(body.Name) {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "数据库名称只能包含小写字母、数字和连字符（2–31 位）", map[string]any{"field": "name"}))
		return
	}
	if body.Engine != "postgres" && body.Engine != "mysql" {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "引擎只能是 postgres 或 mysql", map[string]any{"field": "engine"}))
		return
	}
	u := strings.TrimSpace(body.URL)
	cn, perr := parseExternalURL(body.Engine, u)
	if perr != nil {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", perr.Error(), map[string]any{"field": "url"}))
		return
	}
	if existing, _ := a.getDatabaseByName(r.Context(), "admin", body.Name); existing != nil {
		writeAPIError(w, newAPIError(409, "ND_E_DB_NAME_TAKEN", "数据库名称已存在", nil))
		return
	}
	d := &Database{ID: newID("db"), User: "admin", Name: body.Name, Engine: body.Engine, Mode: "external", AppID: body.AppID,
		DBName: cn.Database, Username: cn.User, Status: "running", QuotaMb: 0, CreatedAt: nowISO(), UpdatedAt: nowISO()}
	enc, err := encryptSecret(u)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "加密连接串失败", nil))
		return
	}
	d.ExternalURLEnc = enc
	testResult := any(nil)
	if body.Test {
		res, apiErr := a.testExternalConn(r.Context(), d, u, 5*time.Second)
		if apiErr != nil {
			a.audit(r.Context(), "console", "", d.AppID, "create_external_db", RiskAuto, false, "外部数据库连接测试失败 "+d.Name, map[string]any{"engine": d.Engine, "endpoint": cn.redactedEndpoint()})
			writeAPIError(w, apiErr)
			return
		}
		testResult = res
	}
	if err := a.insertDatabase(r.Context(), d); err != nil {
		if isUniqueErr(err) {
			writeAPIError(w, newAPIError(409, "ND_E_DB_NAME_TAKEN", "数据库名称已存在", nil))
			return
		}
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "保存外部数据库失败", nil))
		return
	}
	_ = a.writeDumpsManifest(r.Context(), d)
	a.audit(r.Context(), "console", "", d.AppID, "create_external_db", RiskAuto, true, "保存外部数据库连接 "+d.Name+"（"+cn.Engine+" "+cn.redactedEndpoint()+"）", map[string]any{"dbId": d.ID, "engine": d.Engine, "endpoint": cn.redactedEndpoint(), "tested": body.Test})
	a.emitDB(r.Context(), d, "created", "保存外部数据库 "+d.Name, map[string]any{"external": true})
	resp := map[string]any{"ok": true, "database": publicDBView(d), "endpoint": cn.redactedEndpoint()}
	if testResult != nil {
		resp["test"] = testResult
	}
	writeJSON(w, 201, resp)
}

func (a *App) handleConsoleDeleteDatabase(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Confirm bool `json:"confirm"`
		Force   bool `json:"force"`
		Purge   bool `json:"purge"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	if !body.Confirm {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "删除数据库需要确认（confirm:true）", nil))
		return
	}
	d, err := a.getDatabase(r.Context(), r.PathValue("id"))
	if err != nil || d == nil {
		writeAPIError(w, newAPIError(404, "ND_E_DB_NOT_FOUND", "数据库不存在", nil))
		return
	}
	bindings, _ := a.listDBBindings(r.Context(), d.ID)
	if len(bindings) > 0 && !body.Force {
		writeAPIError(w, newAPIError(409, "ND_E_DB_IN_USE", "数据库仍被应用绑定，不能删除（如确认强制删除请传 force:true）", map[string]any{"boundApps": len(bindings)}))
		return
	}
	if apiErr := a.removeDatabase(r.Context(), d, body.Purge); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "id": d.ID, "deleted": true})
}

func (a *App) removeDatabase(ctx context.Context, d *Database, purge bool) *apiError {
	if len(d.User) == 0 {
		d.User = "admin"
	}
	if err := a.driverFor(d).Remove(ctx, d, purge); err != nil {
		return newAPIError(500, "ND_E_INTERNAL", "删除数据库失败："+RedactString(err.Error()), nil)
	}
	d.DeletedAt = nowISO()
	d.Status = "deleted"
	_ = a.updateDatabase(ctx, d)
	a.deleteAppDatabaseBinding(ctx, d.ID)
	if d.Port > 0 {
		a.releasePort(ctx, d.Port, d.ID)
	}
	a.audit(ctx, "console", "", d.AppID, "db_delete", RiskConfirm, true, "删除数据库 "+d.Name+"（purge="+strconv.FormatBool(purge)+"）", map[string]any{"dbId": d.ID})
	a.emitDB(ctx, d, "deleted", "删除数据库 "+d.Name+"（purge="+strconv.FormatBool(purge)+"）", map[string]any{"purge": purge})
	return nil
}

func (a *App) handleConsoleDBBackup(w http.ResponseWriter, r *http.Request) {
	d, err := a.getDatabase(r.Context(), r.PathValue("id"))
	if err != nil || d == nil {
		writeAPIError(w, newAPIError(404, "ND_E_DB_NOT_FOUND", "数据库不存在", nil))
		return
	}
	var body struct {
		Label string `json:"label"`
	}
	if r.ContentLength > 0 {
		_ = decodeJSON(r, &body)
	}
	b, apiErr := a.backupDatabase(r.Context(), d, "manual", body.Label)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	a.audit(r.Context(), "console", "", d.AppID, "db_backup", RiskAuto, true, "备份数据库 "+d.Name+"（"+b.File+"）", map[string]any{"dbId": d.ID, "backupId": b.ID, "kind": b.Kind, "sizeBytes": b.SizeBytes})
	writeJSON(w, 200, map[string]any{"ok": true, "backup": b})
}

func (a *App) handleConsoleDBListBackups(w http.ResponseWriter, r *http.Request) {
	d, err := a.getDatabase(r.Context(), r.PathValue("id"))
	if err != nil || d == nil {
		writeAPIError(w, newAPIError(404, "ND_E_DB_NOT_FOUND", "数据库不存在", nil))
		return
	}
	list, _ := a.listBackups(r.Context(), d.ID)
	if list == nil {
		list = []Backup{}
	}
	writeJSON(w, 200, map[string]any{"items": list, "total": len(list)})
}

func (a *App) handleConsoleDBRestore(w http.ResponseWriter, r *http.Request) {
	d, err := a.getDatabase(r.Context(), r.PathValue("id"))
	if err != nil || d == nil {
		writeAPIError(w, newAPIError(404, "ND_E_DB_NOT_FOUND", "数据库不存在", nil))
		return
	}
	var body struct {
		BackupID string `json:"backupId"`
		Confirm  bool   `json:"confirm"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	if !body.Confirm {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "恢复数据库需要确认（confirm:true）", nil))
		return
	}
	b, _ := a.getBackup(r.Context(), body.BackupID)
	if b == nil || b.DBID != d.ID {
		writeAPIError(w, newAPIError(404, "ND_E_BACKUP_NOT_FOUND", "备份不存在或不属于该数据库", nil))
		return
	}
	if apiErr := a.restoreDatabaseFromBackup(r.Context(), d, b); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	a.audit(r.Context(), "console", "", d.AppID, "db_restore", RiskConfirm, true, "恢复数据库 "+d.Name+"（备份 "+b.File+"）", map[string]any{"dbId": d.ID, "backupId": b.ID})
	writeJSON(w, 200, map[string]any{"ok": true, "restored": true, "dbId": d.ID, "backupId": b.ID})
}

func (a *App) handleConsoleDBQuery(w http.ResponseWriter, r *http.Request) {
	d, err := a.getDatabase(r.Context(), r.PathValue("id"))
	if err != nil || d == nil {
		writeAPIError(w, newAPIError(404, "ND_E_DB_NOT_FOUND", "数据库不存在", nil))
		return
	}
	var body struct {
		SQL       string `json:"sql"`
		Limit     int    `json:"limit"`
		TimeoutMs int    `json:"timeoutMs"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	res, apiErr := a.runDBQuery(r.Context(), d, body.SQL, body.Limit, body.TimeoutMs, 0)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	a.audit(r.Context(), "console", "", d.AppID, "db_query", RiskAuto, true, "只读查询数据库 "+d.Name, map[string]any{"dbId": d.ID, "rows": res.RowCount})
	writeJSON(w, 200, res)
}

/* ---------------- domains console ---------------- */

func (a *App) handleConsoleListDomains(w http.ResponseWriter, r *http.Request) {
	all, err := a.listAllDomains(r.Context(), r.URL.Query().Get("appId"))
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询域名失败", nil))
		return
	}
	settings, _ := a.loadSettings(r.Context())
	items := []map[string]any{}
	for i := range all {
		items = append(items, domainAgentView(&all[i], settings))
	}
	writeJSON(w, 200, map[string]any{"items": items, "total": len(items)})
}

func (a *App) listAllDomains(ctx context.Context, appID string) ([]Domain, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	q := `SELECT ` + domainCols + ` FROM nd_domains WHERE unbound_at=''`
	args := []any{}
	if appID != "" {
		q += ` AND app_id=?`
		args = append(args, appID)
	}
	q += ` ORDER BY created_at ASC`
	rows, err := db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Domain{}
	for rows.Next() {
		if d, err := scanDomain(rows); err == nil {
			out = append(out, *d)
		}
	}
	return out, nil
}

func (a *App) handleConsoleBindDomain(w http.ResponseWriter, r *http.Request) {
	var body struct {
		AppID   string `json:"appId"`
		Domain  string `json:"domain"`
		WWW     bool   `json:"www"`
		Confirm bool   `json:"confirm"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	app, apiErr := a.requireApp(r.Context(), body.AppID)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	domain := strings.ToLower(strings.TrimSpace(body.Domain))
	if !validDomain(domain) {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "域名格式不合法："+body.Domain, map[string]any{"field": "domain"}))
		return
	}
	if !body.Confirm {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "绑定域名需要确认（confirm:true）", nil))
		return
	}
	d, apiErr2 := a.executeBindDomain(r.Context(), app, domain, body.WWW)
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	settings, _ := a.loadSettings(r.Context())
	writeJSON(w, 200, map[string]any{"ok": true, "domain": domainAgentView(d, settings)})
}

func (a *App) handleConsoleCheckDomain(w http.ResponseWriter, r *http.Request) {
	var body struct {
		AppID  string `json:"appId"`
		Domain string `json:"domain"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	app, apiErr := a.requireApp(r.Context(), body.AppID)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	d, apiErr2 := a.checkDomain(r.Context(), app, body.Domain)
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	settings, _ := a.loadSettings(r.Context())
	writeJSON(w, 200, map[string]any{"ok": true, "domain": domainAgentView(d, settings)})
}

func (a *App) handleConsoleUnbindDomain(w http.ResponseWriter, r *http.Request) {
	var body struct {
		AppID   string `json:"appId"`
		Domain  string `json:"domain"`
		Confirm bool   `json:"confirm"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	if !body.Confirm {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "解绑域名需要确认（confirm:true）", nil))
		return
	}
	app, apiErr := a.requireApp(r.Context(), body.AppID)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if apiErr := a.unbindDomain(r.Context(), app, body.Domain); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "status": "unbound"})
}

/* ---------------- settings / audit / health ---------------- */

func (a *App) handleConsoleGetSettings(w http.ResponseWriter, r *http.Request) {
	s, _ := a.loadSettings(r.Context())
	writeJSON(w, 200, map[string]any{
		"settings":         s,
		"serverIpSource":   serverIPSource(s),
		"serverIpDetected": detectServerIPFn(),
		"images":           map[string]any{"defaults": defaultImagesMap(), "effective": effectiveImages(s), "order": stackImageOrder},
		"runtime":          map[string]any{"mode": a.runtimeMode, "backend": a.RuntimeName(), "fake": a.fake, "dockerAvailable": dockerAvailable(), "systemdAvailable": systemdAvailable(), "proxyBackend": proxyNameOf(a), "certProvider": certNameOf(a), "dnsResolver": dnsBackendName(a)},
	})
}

func (a *App) handleConsolePatchSettings(w http.ResponseWriter, r *http.Request) {
	cur, _ := a.loadSettings(r.Context())
	var patch map[string]any
	if err := decodeJSON(r, &patch); err != nil {
		writeDecodeErr(w, err)
		return
	}
	for k, v := range patch {
		switch k {
		case "acmeEmail":
			if s, ok := v.(string); ok {
				cur.ACMEEmail = strings.TrimSpace(s)
			}
		case "serverIp":
			if s, ok := v.(string); ok {
				s = strings.TrimSpace(s)
				if s == "" || strings.EqualFold(s, "auto") {
					cur.ServerIP = detectServerIPFn()
				} else {
					cur.ServerIP = s
				}
			}
		case "autoDetectServerIp":
			if b, ok := v.(bool); ok && b {
				cur.ServerIP = detectServerIPFn()
			}
		case "autoHttps":
			if b, ok := v.(bool); ok {
				cur.AutoHTTPS = b
			}
		case "proxyPort":
			if n, ok := v.(float64); ok && n > 0 && n < 65536 {
				cur.ProxyPort = int(n)
			}
		case "snapshotRetentionCount":
			if n, ok := v.(float64); ok && n >= 1 && n <= 100 {
				cur.SnapshotRetentionCount = int(n)
			}
		case "snapshotRetentionDays":
			if n, ok := v.(float64); ok && n >= 1 && n <= 3650 {
				cur.SnapshotRetentionDays = int(n)
			}
		case "preRecoverRetentionCount":
			if n, ok := v.(float64); ok && n >= 1 && n <= 100 {
				cur.PreRecoverRetentionCount = int(n)
			}
		case "backupRetentionDays":
			if n, ok := v.(float64); ok && n >= 1 && n <= 365 {
				cur.BackupRetentionDays = int(n)
			}
		case "allowExternalMigrations":
			if b, ok := v.(bool); ok {
				cur.AllowExternalMigrations = b
			}
		case "backupSchedule":
			if str, ok := v.(string); ok {
				if _, _, err := parseBackupSchedule(str); err != nil {
					writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", err.Error(), map[string]any{"field": "backupSchedule"}))
					return
				}
				cur.BackupSchedule = strings.TrimSpace(str)
			}
		case "externalDailyBackups":
			if b, ok := v.(bool); ok {
				cur.ExternalDailyBackups = b
			}
		case "postgresImage":
			if str, ok := v.(string); ok {
				str = strings.TrimSpace(str)
				if strings.ContainsAny(str, " \t\r\n;&|$`") {
					writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "镜像名不合法", map[string]any{"field": "postgresImage"}))
					return
				}
				cur.PostgresImage = str
			}
		case "mysqlImage":
			if str, ok := v.(string); ok {
				str = strings.TrimSpace(str)
				if strings.ContainsAny(str, " \t\r\n;&|$`") {
					writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "镜像名不合法", map[string]any{"field": "mysqlImage"}))
					return
				}
				cur.MysqlImage = str
			}
		case "confirmTtlMinutes":
			if n, ok := v.(float64); ok && n >= 1 && n <= 1440 {
				cur.ConfirmTTLMinutes = int(n)
			}
		case "images":
			m, ok := v.(map[string]any)
			if !ok {
				writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "images 必须是对象（按技术栈覆盖镜像名）", map[string]any{"field": "images"}))
				return
			}
			if cur.Images == nil {
				cur.Images = defaultImagesMap()
			}
			for stack, iv := range m {
				stack = strings.ToLower(strings.TrimSpace(stack))
				if _, known := stackImageDefaults[stack]; !known {
					writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "未知技术栈："+stack, map[string]any{"field": "images." + stack}))
					return
				}
				img, ok := iv.(string)
				if !ok {
					writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "镜像名必须是字符串", map[string]any{"field": "images." + stack}))
					return
				}
				img = strings.TrimSpace(img)
				if img == "" {
					delete(cur.Images, stack)
					continue
				}
				if !validImageRef(img) {
					writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "镜像名格式不合法："+img, map[string]any{"field": "images." + stack}))
					return
				}
				cur.Images[stack] = img
			}
		case "versionRetentionCount":
			if n, ok := v.(float64); ok && n >= 0 && n <= 100 {
				cur.VersionRetentionCount = int(n)
			}
		case "dnsCheckMode":
			if s, ok := v.(string); ok {
				s = strings.ToLower(strings.TrimSpace(s))
				if s != "real" && s != "fake" {
					writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "dnsCheckMode 只能是 real 或 fake", map[string]any{"field": "dnsCheckMode"}))
					return
				}
				cur.DNSCheckMode = s
			}
		default:
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "未知设置字段："+k, map[string]any{"field": k}))
			return
		}
	}
	if err := a.saveSettings(r.Context(), *cur); err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "保存设置失败", nil))
		return
	}
	// Refresh the DNS resolver when dnsCheckMode changed.
	a.mu.Lock()
	if _, ok := patch["dnsCheckMode"]; ok {
		a.dns = newDNSResolver(a)
	}
	a.mu.Unlock()
	a.audit(r.Context(), "console", "", "", "update_settings", RiskAuto, true, "更新 NEBULA Deploy 设置", map[string]any{"keys": mapKeys(patch), "dnsCheckMode": cur.DNSCheckMode, "serverIp": cur.ServerIP})
	writeJSON(w, 200, map[string]any{"ok": true, "settings": cur})
}

func mapKeys(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

func (a *App) handleConsoleAudit(w http.ResponseWriter, r *http.Request) {
	limit := 100
	if n, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && n > 0 {
		limit = n
	}
	rows, _ := a.listAudit(r.Context(), limit)
	writeJSON(w, 200, map[string]any{"items": rows, "total": len(rows)})
}

func (a *App) handleConsoleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, a.Health())
}

var _ = json.Marshal
var _ = os.Remove

// handleConsoleFakeDNS configures the in-memory DNS map used in fake mode
// (test / demo only; returns 404 outside fake mode).
func (a *App) handleConsoleFakeDNS(w http.ResponseWriter, r *http.Request) {
	if !(a.fake || a.runtimeMode == "fake" || strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_DNS_FAKE")) == "1") {
		writeAPIError(w, newAPIError(404, "ND_E_NOT_FOUND", "接口不存在", nil))
		return
	}
	var body struct {
		Domain string   `json:"domain"`
		IPs    []string `json:"ips"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	if strings.TrimSpace(body.Domain) == "" {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "缺少 domain", nil))
		return
	}
	globalFakeDNS.Set(strings.ToLower(strings.TrimSpace(body.Domain)), body.IPs)
	writeJSON(w, 200, map[string]any{"ok": true, "domain": body.Domain, "ips": body.IPs})
}

func proxyNameOf(a *App) string {
	if a.px == nil {
		return ""
	}
	return a.px.Name()
}

func certNameOf(a *App) string {
	if a.cert == nil {
		return ""
	}
	return a.cert.Name()
}

func dnsBackendName(a *App) string {
	if a.dns == nil {
		return ""
	}
	if _, ok := a.dns.(*fakeDNSResolver); ok {
		return "fake"
	}
	return "system"
}

func dnsModeOf(s *Settings) string {
	if s == nil {
		return defaultDNSMode()
	}
	return s.DNSCheckMode
}
