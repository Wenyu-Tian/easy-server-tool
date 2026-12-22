package nebulaedeploy

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

func (a *App) registerAgent(mux *http.ServeMux) {
	mux.HandleFunc("GET /agent/me", a.agentHandlerWith(func(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
		settings, _ := a.loadSettings(r.Context())
		writeJSON(w, 200, map[string]any{
			"user":   ac.User,
			"token":  map[string]any{"id": ac.Token.ID, "name": ac.Token.Name, "tier": ac.Token.Tier, "scopes": ac.Token.Scopes, "expiresAt": ac.Token.ExpiresAt},
			"server": map[string]any{"serverId": a.ServerID(), "version": PluginVersion, "runtimeMode": a.RuntimeName(), "serverIp": serverIPOf(settings)},
		})
	}))
	mux.HandleFunc("POST /agent/apps/resolve", a.agentHandlerWith(a.handleAgentResolve))
	mux.HandleFunc("GET /agent/apps", a.agentHandlerWith(a.handleAgentListApps))
	mux.HandleFunc("POST /agent/apps/{appId}/deploy", a.agentHandlerWith(a.handleAgentDeploy))
	mux.HandleFunc("POST /agent/apps/{appId}/rollback", a.agentHandlerWith(a.handleAgentRollback))
	mux.HandleFunc("POST /agent/apps/{appId}/recover", a.agentHandlerWith(a.handleAgentRecover))
	mux.HandleFunc("GET /agent/apps/{appId}/status", a.agentHandlerWith(a.handleAgentAppStatus))
	mux.HandleFunc("GET /agent/apps/{appId}/logs", a.agentHandlerWith(a.handleAgentAppLogs))
	mux.HandleFunc("GET /agent/apps/{appId}/deployments", a.agentHandlerWith(a.handleAgentListDeployments))
	mux.HandleFunc("GET /agent/confirmations/{id}", a.agentHandlerWith(a.handleAgentConfirmStatus))
	mux.HandleFunc("POST /agent/domains/bind", a.agentHandlerWith(a.handleAgentBindDomain))
	mux.HandleFunc("GET /agent/domains/check", a.agentHandlerWith(a.handleAgentCheckDomain))
	mux.HandleFunc("POST /agent/domains/unbind", a.agentHandlerWith(a.handleAgentUnbindDomain))
	mux.HandleFunc("GET /agent/databases", a.agentHandlerWith(a.handleAgentDBOverview))
	mux.HandleFunc("POST /agent/databases/{dbId}/query", a.agentHandlerWith(a.handleAgentDBQuery))
	mux.HandleFunc("POST /agent/databases/{dbId}/backup", a.agentHandlerWith(a.handleAgentDBBackup))
	mux.HandleFunc("GET /agent/databases/{dbId}/backups", a.agentHandlerWith(a.handleAgentDBListBackups))
	mux.HandleFunc("POST /agent/databases/{dbId}/restore", a.agentHandlerWith(a.handleAgentDBRestore))
	mux.HandleFunc("POST /agent/apps/{appId}/delete", a.agentHandlerWith(a.handleAgentDeleteApp))
	mux.HandleFunc("POST /agent/mcp", a.agentHandlerWith(a.handleAgentMCP))
	a.registerAgentDBRoutes(mux)
	a.registerAgentImageRoutes(mux)
	// Explicitly deny never-allowed paths.
	mux.HandleFunc("/agent/exec", func(w http.ResponseWriter, r *http.Request) {
		writeAPIError(w, newAPIError(403, "ND_E_FORBIDDEN", "任意命令执行永不开放给 AI", nil))
	})
	mux.HandleFunc("/agent/shell", func(w http.ResponseWriter, r *http.Request) {
		writeAPIError(w, newAPIError(403, "ND_E_FORBIDDEN", "任意命令执行永不开放给 AI", nil))
	})
	a.registerUploadAgent(mux)
	a.registerAgentOps(mux)
}

func (a *App) handleAgent(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ac, apiErr := a.authenticateAgent(r)
		if apiErr != nil {
			writeAPIError(w, apiErr)
			return
		}
		// Action scope is mandatory: every registered Agent route must be mapped
		// in agentRouteActions; unknown patterns are denied (default deny) so new
		// routes cannot silently bypass token action restrictions.
		act := scopeActionForPattern(r.Pattern)
		if act == "" {
			writeAPIError(w, newAPIError(403, "ND_E_TOKEN_SCOPE", "未映射作用域的 Agent 路由，默认拒绝："+r.Pattern, map[string]any{"pattern": r.Pattern}))
			return
		}
		if scopeErr := a.requireScope(ac, act); scopeErr != nil {
			writeAPIError(w, scopeErr)
			return
		}
		r = r.WithContext(context.WithValue(r.Context(), agentCtxKey{}, ac))
		h(w, r)
	}
}

type agentCtxKey struct{}

func agentFrom(r *http.Request) *AgentContext {
	if ac, ok := r.Context().Value(agentCtxKey{}).(*AgentContext); ok {
		return ac
	}
	return nil
}

// agentHandlerWith builds a standard agent endpoint handler that authenticates
// and passes the agent context.
func (a *App) agentHandlerWith(fn func(w http.ResponseWriter, r *http.Request, ac *AgentContext)) http.HandlerFunc {
	return a.handleAgent(func(w http.ResponseWriter, r *http.Request) {
		fn(w, r, agentFrom(r))
	})
}

func (a *App) requireAppAccess(r *http.Request, ac *AgentContext, appID string) (*AppModel, *apiError) {
	app, apiErr := a.requireApp(r.Context(), appID)
	if apiErr != nil {
		return nil, apiErr
	}
	if app.User != ac.User {
		return nil, newAPIError(403, "ND_E_TOKEN_SCOPE", "令牌无权访问该应用", map[string]any{"appId": appID})
	}
	if !a.tokenAllowsApp(ac.Token, app.ID) && !a.tokenAllowsApp(ac.Token, app.Name) {
		return nil, newAPIError(403, "ND_E_TOKEN_SCOPE", "令牌作用域不包含该应用", map[string]any{"appId": appID, "scopes": ac.Token.Scopes.Applications})
	}
	return app, nil
}

func appSummary(a *App, ctx context.Context, m *AppModel) map[string]any {
	url := a.appURL(ctx, m)
	return map[string]any{
		"appId": m.ID, "projectId": m.ProjectID, "projectName": a.projectName(ctx, m.ProjectID), "name": m.Name, "environment": m.Environment, "stack": m.Stack,
		"status": m.Status, "currentVersion": m.CurrentVersion, "previousVersion": m.PreviousVersion,
		"url": url, "tempUrl": a.tempURL(m), "port": m.Port, "runtime": m.Runtime,
		"quota": m.Quota, "dataSizeBytes": m.DataSizeBytes,
		"createdAt": m.CreatedAt, "updatedAt": m.UpdatedAt,
	}
}

func (a *App) handleAgentResolve(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	var body struct {
		Name        string `json:"name"`
		Environment string `json:"environment"`
		Stack       string `json:"stack"`
		ProjectID   string `json:"projectId"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	projectID := strings.TrimSpace(body.ProjectID)
	if projectID != "" {
		p, _ := a.getProjectByID(r.Context(), projectID)
		if p == nil || p.User != ac.User {
			writeAPIError(w, newAPIError(404, "ND_E_NOT_FOUND", "项目不存在："+projectID, map[string]any{"projectId": projectID, "resource": "project", "hint": "请先在 Console 创建项目或使用项目列表接口获取 projectId"}))
			return
		}
	}
	app, created, apiErr := a.ResolveApp(r.Context(), ac.User, body.Name, body.Environment, body.Stack, projectID, ac.Token)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if created && projectID == "" {
		a.ensureProjectForNewApp(r.Context(), app)
	}
	if !a.tokenAllowsApp(ac.Token, app.ID) && !a.tokenAllowsApp(ac.Token, app.Name) {
		writeAPIError(w, newAPIError(403, "ND_E_TOKEN_SCOPE", "令牌作用域不包含该应用", map[string]any{"appId": app.ID}))
		return
	}
	sum := appSummary(a, r.Context(), app)
	sum["created"] = created
	sum["rebound"] = !created
	writeJSON(w, 200, map[string]any{"ok": true, "app": sum, "created": created, "rebound": !created})
}

func (a *App) handleAgentListApps(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	apps, err := a.listApps(r.Context(), ac.User)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询应用列表失败", nil))
		return
	}
	projectFilter := r.URL.Query().Get("projectId")
	if projectFilter == "" {
		projectFilter = r.URL.Query().Get("project")
	}
	apps = a.filterAppsByProject(r.Context(), ac.User, apps, projectFilter)
	items := []map[string]any{}
	for i := range apps {
		if !a.tokenAllowsApp(ac.Token, apps[i].ID) && !a.tokenAllowsApp(ac.Token, apps[i].Name) {
			continue
		}
		items = append(items, appSummary(a, r.Context(), &apps[i]))
	}
	writeJSON(w, 200, map[string]any{"items": items, "total": len(items), "serverId": a.ServerID(), "projectId": projectFilter})
}

func (a *App) handleAgentDeploy(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	appID := r.PathValue("appId")
	if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	app, apiErr := a.requireAppAccess(r, ac, appID)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	// Accept multipart (bundle + package) or JSON referencing a stored artifact.
	ct := strings.ToLower(r.Header.Get("Content-Type"))
	if strings.HasPrefix(ct, "application/json") {
		a.handleAgentDeployArtifact(w, r, ac, app)
		return
	}
	if !strings.HasPrefix(ct, "multipart/form-data") {
		// JSON body with base64 is not supported; return helpful error.
		writeAPIError(w, newAPIError(400, "ND_E_BAD_REQUEST", "deploy 请求必须为 multipart/form-data（字段 bundle 与 package）", nil))
		return
	}
	maxMem := maxBundleBytes() + (2 << 20)
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		// ParseMultipartForm streams large files to temp; 8MB memory threshold.
		_ = maxMem
		writeAPIError(w, newAPIError(413, "ND_E_TOO_LARGE", "上传包过大或格式错误（上限 "+strconv.Itoa(int(maxBundleBytes()>>20))+"MB）", nil))
		return
	}
	defer func() { _ = r.MultipartForm.RemoveAll() }()
	bundlePart, _, err := r.FormFile("bundle")
	if err != nil {
		writeJSON(w, 422, map[string]any{"error": "缺少 bundle 字段（bundle.json）", "code": "ND_E_BUNDLE_INVALID"})
		return
	}
	bundleRaw, err := io.ReadAll(io.LimitReader(bundlePart, 4<<20))
	bundlePart.Close()
	if err != nil {
		writeAPIError(w, newAPIError(400, "ND_E_BAD_REQUEST", "读取 bundle.json 失败", nil))
		return
	}
	pkgPart, _, err := r.FormFile("package")
	if err != nil {
		writeJSON(w, 422, map[string]any{"error": "缺少 package 字段（.ndpack 产物包）", "code": "ND_E_BUNDLE_INVALID"})
		return
	}
	defer pkgPart.Close()
	tmpDir := filepath.Join(a.hostPath("/var/lib/nebula/deploy/tmp"), "upload-"+randomHex(12))
	if err := os.MkdirAll(tmpDir, 0o700); err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "创建上传临时目录失败", nil))
		return
	}
	defer os.RemoveAll(tmpDir)
	pkgPath := filepath.Join(tmpDir, "package.ndpack")
	out, err := os.OpenFile(pkgPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "保存上传包失败", nil))
		return
	}
	n, copyErr := io.Copy(out, io.LimitReader(pkgPart, maxBundleBytes()+1))
	closeErr := out.Close()
	if copyErr != nil || closeErr != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "保存上传包失败", nil))
		return
	}
	if n > maxBundleBytes() {
		writeAPIError(w, newAPIError(413, "ND_E_TOO_LARGE", "产物包超过大小上限（"+strconv.Itoa(int(maxBundleBytes()>>20))+"MB）", nil))
		return
	}
	force := r.URL.Query().Get("force") == "1" || r.URL.Query().Get("force") == "true"
	snapshot := r.URL.Query().Get("snapshot") == "1" || r.URL.Query().Get("snapshot") == "true"
	dryRun := r.URL.Query().Get("dryRun") == "1" || r.URL.Query().Get("dryRun") == "true" || r.URL.Query().Get("plan") == "1"
	waitBusy := r.URL.Query().Get("wait") == "1" || r.URL.Query().Get("wait") == "true"
	// Verify bundle field matches package bundle.json when provided.
	res, apiErr2 := a.Deploy(r.Context(), DeployInput{
		AppID: app.ID, PkgPath: pkgPath, BundleRaw: bundleRaw, Force: force, Snapshot: snapshot, DryRun: dryRun,
		Actor: "agent", TokenID: ac.Token.ID, Wait: waitBusy,
	})
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	// Attach app summary fields (created not known at deploy time unless version 1).
	if res.Version == 1 && res.Status == "succeeded" {
		res.Created = ptrBool(true)
	}
	if res.Status == "failed" || res.Status == "rolled_back" {
		writeJSON(w, 200, res)
		return
	}
	writeJSON(w, 200, res)
	_ = app
}

func (a *App) handleAgentRollback(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	appID := r.PathValue("appId")
	app, apiErr := a.requireAppAccess(r, ac, appID)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	var body struct {
		ToVersion int    `json:"toVersion"`
		Reason    string `json:"reason"`
	}
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &body); err != nil {
			writeDecodeErr(w, err)
			return
		}
	}
	res, apiErr2 := a.RollbackTo(r.Context(), app.ID, body.ToVersion, nonBlankOr(body.Reason, "agent rollback"), "agent", ac.Token.ID)
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	writeJSON(w, 200, res)
}

func (a *App) handleAgentRecover(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	appID := r.PathValue("appId")
	app, apiErr := a.requireAppAccess(r, ac, appID)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	var body struct {
		ToVersion  int    `json:"toVersion"`
		SnapshotID string `json:"snapshotId"`
		Reason     string `json:"reason"`
	}
	if r.ContentLength > 0 {
		_ = decodeJSON(r, &body)
	}
	c, apiErr2 := a.planRecover(r.Context(), app, body.ToVersion, body.SnapshotID, body.Reason)
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	// Stamp token id for audit.
	c.TokenID = ac.Token.ID
	_ = a.updateConfirmation(r.Context(), c)
	a.audit(r.Context(), "agent", ac.Token.ID, app.ID, "recover", RiskConfirm, true, "请求一键恢复（待用户确认）", map[string]any{"confirmationId": c.ID, "toVersion": c.Payload["toVersion"], "snapshotId": c.Payload["snapshotId"]})
	resp := pendingConfirmationResponse(c)
	resp["confirmation"] = confirmationAgentView(c)
	writeJSON(w, 200, resp)
}

func (a *App) handleAgentAppStatus(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	appID := r.PathValue("appId")
	app, apiErr := a.requireAppAccess(r, ac, appID)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	writeJSON(w, 200, a.buildAppStatus(r.Context(), app))
}

func (a *App) handleAgentAppLogs(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	appID := r.PathValue("appId")
	app, apiErr := a.requireAppAccess(r, ac, appID)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	lines := 200
	if v := r.URL.Query().Get("lines"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			lines = n
		}
	}
	version := app.CurrentVersion
	if v := r.URL.Query().Get("version"); v != "" {
		if n, err := strconv.Atoi(strings.TrimPrefix(v, "v")); err == nil && n > 0 {
			version = n
		}
	}
	logPath := filepath.Join(a.appDir(app.User, app.Slug), "logs", "runtime-v"+strconv.Itoa(version)+".log")
	out, _ := tailLines(logPath, lines)
	writeJSON(w, 200, map[string]any{"lines": out, "version": version, "truncated": len(out) >= lines})
}

func (a *App) handleAgentListDeployments(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	appID := r.PathValue("appId")
	app, apiErr := a.requireAppAccess(r, ac, appID)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	list, _ := a.listDeployments(r.Context(), app.ID, 50)
	items := []map[string]any{}
	for _, d := range list {
		items = append(items, deploymentSummary(&d))
	}
	writeJSON(w, 200, map[string]any{"items": items, "total": len(items)})
}

func deploymentSummary(d *Deployment) map[string]any {
	succeeded, failed, running := 0, 0, 0
	names := []string{}
	for _, s := range d.Stages {
		names = append(names, s.Name)
		switch s.Status {
		case "succeeded":
			succeeded++
		case "failed":
			failed++
		case "running":
			running++
		}
	}
	return map[string]any{
		"deployId": d.ID, "appId": d.AppID, "version": d.Version, "kind": d.Kind, "status": d.Status,
		"changed": d.Changed, "snapshotId": d.SnapshotID, "errorCode": d.ErrorCode, "errorMessage": d.ErrorMessage,
		"errorDetail": d.ErrorDetail, "health": d.Health, "startedAt": d.StartedAt, "finishedAt": d.FinishedAt,
		"rollback": d.Rollback, "dataRecoveryAvailable": d.DataRecoveryAvailable, "recoverHint": d.RecoverHint,
		"stages": d.Stages, "interrupted": d.ErrorCode == "ND_E_INTERRUPTED",
		"stepSummary": map[string]any{"total": len(d.Stages), "succeeded": succeeded, "failed": failed, "running": running, "names": names},
	}
}

// confirmationAgentStatusView is the minimal status view returned when a
// confirmation belongs to a deleted app and access is granted only via the
// token's application scope fallback. It intentionally omits payload, result,
// error detail and other potentially sensitive fields.
func confirmationAgentStatusView(c *Confirmation) map[string]any {
	if c == nil {
		return nil
	}
	return map[string]any{
		"id": c.ID, "status": c.Status, "action": c.Action, "createdAt": c.CreatedAt,
		"expiresAt": c.ExpiresAt, "decidedAt": c.DecidedAt,
	}
}

// confirmFallbackAllowed checks the deleted-app fallback access rule: the
// token must belong to the same user that owns the confirmation and its
// application scope must cover the confirmation's app.
func confirmFallbackAllowed(ac *AgentContext, c *Confirmation) bool {
	if ac == nil || ac.Token == nil || c == nil {
		return false
	}
	if canonicalUser(c.User) != ac.User {
		return false
	}
	appID := c.AppID
	if appID == "" {
		// DB-only confirmations with no app: require the user's own token with "*" or matching db scope not available; deny unless global token.
		for _, sc := range ac.Token.Scopes.Applications {
			if sc == "*" {
				return true
			}
		}
		return false
	}
	for _, sc := range ac.Token.Scopes.Applications {
		if sc == "*" || sc == appID {
			return true
		}
	}
	return false
}

func (a *App) handleAgentConfirmStatus(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	id := r.PathValue("id")
	c, err := a.getConfirmation(r.Context(), id)
	if err != nil || c == nil {
		writeAPIError(w, newAPIError(404, "ND_E_CONFIRM_NOT_FOUND", "确认请求不存在", nil))
		return
	}
	fallback := false
	if c.AppID != "" {
		// Confirmations for a deleted app remain readable by the owning user's
		// tokens whose scope covers the app (or "*"); otherwise enforce normal
		// app access. The fallback must also check user ownership and returns
		// only minimal status fields.
		if _, apiErr := a.requireAppAccess(r, ac, c.AppID); apiErr != nil {
			if !confirmFallbackAllowed(ac, c) {
				writeAPIError(w, apiErr)
				return
			}
			fallback = true
		}
	} else if canonicalUser(c.User) != ac.User {
		// DB-only confirmation (no app): restrict to the owning user.
		writeAPIError(w, newAPIError(403, "ND_E_TOKEN_SCOPE", "令牌无权访问该确认请求", map[string]any{"confirmationId": c.ID}))
		return
	}
	if c.Status == "pending" {
		if exp, ok := parseISO(c.ExpiresAt); ok && time.Now().UTC().After(exp) {
			c.Status = "expired"
			c.DecidedAt = nowISO()
			if uerr := a.updateConfirmation(r.Context(), c); uerr == nil {
				a.emitConfirmation(r.Context(), c, "expired", "待确认请求已过期："+c.Title)
			}
		}
	}
	if fallback {
		writeJSON(w, 200, map[string]any{"confirmation": confirmationAgentStatusView(c)})
		return
	}
	writeJSON(w, 200, map[string]any{"confirmation": confirmationAgentView(c)})
}

func (a *App) handleAgentBindDomain(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	var body struct {
		AppID  string `json:"appId"`
		Domain string `json:"domain"`
		WWW    bool   `json:"www"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	app, apiErr := a.requireAppAccess(r, ac, body.AppID)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	domain := strings.ToLower(strings.TrimSpace(body.Domain))
	if !validDomain(domain) {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "域名格式不合法："+body.Domain, map[string]any{"field": "domain"}))
		return
	}
	existing, _ := a.getDomainByName(r.Context(), domain)
	if existing != nil && existing.UnboundAt == "" && existing.AppID != app.ID {
		writeAPIError(w, newAPIError(409, "ND_E_DOMAIN_IN_USE", "域名已绑定到其他应用："+domain, nil))
		return
	}
	settings, _ := a.loadSettings(r.Context())
	c := &Confirmation{
		AppID: app.ID, TokenID: ac.Token.ID, Action: "bind_domain",
		Title:   "绑定域名 " + domain,
		Summary: "是否把域名 " + domain + " 绑定到应用「" + app.Name + "」并自动申请 HTTPS 证书？绑定时需要你把域名的 DNS A 记录指向服务器 IP " + serverIPOf(settings) + "。",
		Payload: map[string]any{"appId": app.ID, "domain": domain, "www": body.WWW},
	}
	conf, apiErr2 := a.createPendingConfirmation(r.Context(), c)
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	a.audit(r.Context(), "agent", ac.Token.ID, app.ID, "bind_domain", RiskConfirm, true, "请求绑定域名 "+domain+"（待用户确认）", map[string]any{"domain": domain, "confirmationId": conf.ID})
	resp := pendingConfirmationResponse(conf)
	resp["domain"] = map[string]any{"domain": domain, "appId": app.ID, "status": "pending_confirmation"}
	writeJSON(w, 200, resp)
}

func (a *App) handleAgentCheckDomain(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	appID := r.URL.Query().Get("appId")
	app, apiErr := a.requireAppAccess(r, ac, appID)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	domainName := r.URL.Query().Get("domain")
	d, apiErr2 := a.checkDomain(r.Context(), app, domainName)
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	settings, _ := a.loadSettings(r.Context())
	writeJSON(w, 200, map[string]any{"ok": true, "domain": domainAgentView(d, settings)})
}

func (a *App) handleAgentUnbindDomain(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	var body struct {
		AppID  string `json:"appId"`
		Domain string `json:"domain"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	app, apiErr := a.requireAppAccess(r, ac, body.AppID)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	d, _ := a.getDomainByName(r.Context(), strings.ToLower(strings.TrimSpace(body.Domain)))
	if d == nil || d.AppID != app.ID || d.UnboundAt != "" {
		writeAPIError(w, newAPIError(404, "ND_E_DOMAIN_NOT_FOUND", "应用未绑定该域名："+body.Domain, nil))
		return
	}
	c := &Confirmation{
		AppID: app.ID, TokenID: ac.Token.ID, Action: "unbind_domain",
		Title:   "解绑域名 " + d.Domain,
		Summary: "是否解绑应用「" + app.Name + "」的域名 " + d.Domain + "？解绑后该域名将不再指向此应用，HTTPS 访问会停止。",
		Payload: map[string]any{"appId": app.ID, "domain": d.Domain},
	}
	conf, apiErr2 := a.createPendingConfirmation(r.Context(), c)
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	writeJSON(w, 200, pendingConfirmationResponse(conf))
}

/* ---------------- database agent endpoints ---------------- */

func (a *App) handleAgentDBOverview(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	appID := r.URL.Query().Get("appId")
	if appID != "" {
		if _, apiErr := a.requireAppAccess(r, ac, appID); apiErr != nil {
			writeAPIError(w, apiErr)
			return
		}
	}
	items, err := a.dbOverview(r.Context(), appID)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询数据库概览失败", nil))
		return
	}
	// Token scope: when no appId, only include databases bound to allowed apps (or unbound ones owned by user).
	if appID == "" {
		filtered := []map[string]any{}
		for _, it := range items {
			bound, _ := it["boundApps"].([]string)
			if len(bound) == 0 {
				filtered = append(filtered, it)
				continue
			}
			for _, b := range bound {
				if a.tokenAllowsApp(ac.Token, b) {
					filtered = append(filtered, it)
					break
				}
			}
		}
		items = filtered
	}
	writeJSON(w, 200, map[string]any{"databases": items, "items": items, "total": len(items)})
}

func (a *App) requireDBForAgent(r *http.Request, ac *AgentContext, dbID string) (*Database, *apiError) {
	d, err := a.getDatabase(r.Context(), dbID)
	if err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "查询数据库失败", nil)
	}
	if d == nil {
		return nil, newAPIError(404, "ND_E_DB_NOT_FOUND", "数据库不存在："+dbID, nil)
	}
	if d.User != ac.User {
		return nil, newAPIError(403, "ND_E_TOKEN_SCOPE", "令牌无权访问该数据库", nil)
	}
	bindings, _ := a.listDBBindings(r.Context(), d.ID)
	if len(bindings) > 0 {
		allowed := false
		for _, b := range bindings {
			if a.tokenAllowsApp(ac.Token, b.AppID) {
				allowed = true
				break
			}
		}
		if !allowed {
			return nil, newAPIError(403, "ND_E_TOKEN_SCOPE", "令牌作用域不包含绑定该数据库的应用", nil)
		}
	}
	return d, nil
}

func (a *App) handleAgentDBQuery(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	if apiErr := a.requireTier(ac, tierReader); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	dbID := r.PathValue("dbId")
	d, apiErr := a.requireDBForAgent(r, ac, dbID)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	var body struct {
		SQL       string `json:"sql"`
		Limit     int    `json:"limit"`
		TimeoutMs int    `json:"timeoutMs"`
		MaxRows   int    `json:"maxRows"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	res, apiErr2 := a.runDBQuery(r.Context(), d, body.SQL, body.Limit, body.TimeoutMs, body.MaxRows)
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	a.audit(r.Context(), "agent", ac.Token.ID, "", "db_query", RiskAuto, true, "只读查询数据库 "+d.Name+": "+truncateSummary(body.SQL, 80), map[string]any{"dbId": d.ID, "rows": res.RowCount, "durationMs": res.DurationMs})
	writeJSON(w, 200, res)
}

func truncateSummary(s string, n int) string {
	s = strings.Join(strings.Fields(s), " ")
	if len(s) > n {
		return s[:n] + "…"
	}
	return s
}

func (a *App) handleAgentDBBackup(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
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
		Label string `json:"label"`
	}
	_ = decodeJSON(r, &body)
	b, apiErr2 := a.backupDatabase(r.Context(), d, "manual", body.Label)
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	a.audit(r.Context(), "agent", ac.Token.ID, "", "db_backup", RiskAuto, true, "手动备份数据库 "+d.Name+"（"+b.File+"）", map[string]any{"dbId": d.ID, "backupId": b.ID, "sizeBytes": b.SizeBytes})
	writeJSON(w, 200, map[string]any{"ok": true, "backup": b})
}

func (a *App) handleAgentDBListBackups(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	d, apiErr := a.requireDBForAgent(r, ac, r.PathValue("dbId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	list, _ := a.listBackups(r.Context(), d.ID)
	if list == nil {
		list = []Backup{}
	}
	writeJSON(w, 200, map[string]any{"items": list, "total": len(list)})
}

func (a *App) handleAgentDBRestore(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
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
		BackupID string `json:"backupId"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	b, _ := a.getBackup(r.Context(), body.BackupID)
	if b == nil || b.DBID != d.ID {
		writeAPIError(w, newAPIError(404, "ND_E_BACKUP_NOT_FOUND", "备份不存在或不属于该数据库", nil))
		return
	}
	c := &Confirmation{
		AppID: d.AppID, DBID: d.ID, TokenID: ac.Token.ID, Action: "db_restore",
		Title:   "恢复数据库 " + d.Name,
		Summary: "是否用备份 " + b.File + "（创建于 " + b.CreatedAt + "）覆盖数据库「" + d.Name + "」？当前数据会被覆盖（恢复前会自动另存一份安全备份），此操作不可撤销。",
		Payload: map[string]any{"dbId": d.ID, "backupId": b.ID},
	}
	conf, apiErr2 := a.createPendingConfirmation(r.Context(), c)
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	a.audit(r.Context(), "agent", ac.Token.ID, d.AppID, "db_restore", RiskConfirm, true, "请求恢复数据库 "+d.Name+"（待用户确认）", map[string]any{"dbId": d.ID, "backupId": b.ID, "confirmationId": conf.ID})
	writeJSON(w, 200, pendingConfirmationResponse(conf))
}

func (a *App) handleAgentDeleteApp(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	app, apiErr := a.requireAppAccess(r, ac, r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	var body struct {
		DeleteData bool `json:"deleteData"`
	}
	_ = decodeJSON(r, &body)
	c := &Confirmation{
		AppID: app.ID, TokenID: ac.Token.ID, Action: "delete_app",
		Title:   "删除应用 " + app.Name,
		Summary: "是否删除应用「" + app.Name + "」（当前版本 v" + strconv.Itoa(app.CurrentVersion) + "）？删除后停止运行并移除访问地址；托管数据库默认保留，应用数据目录 " + map[bool]string{true: "会被一并删除", false: "会保留"}[body.DeleteData] + "。",
		Payload: map[string]any{"appId": app.ID, "deleteData": body.DeleteData},
	}
	conf, apiErr2 := a.createPendingConfirmation(r.Context(), c)
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	a.audit(r.Context(), "agent", ac.Token.ID, app.ID, "delete_app", RiskConfirm, true, "请求删除应用 "+app.Name+"（待用户确认）", map[string]any{"confirmationId": conf.ID, "deleteData": body.DeleteData})
	writeJSON(w, 200, pendingConfirmationResponse(conf))
}

var _ = json.Marshal
