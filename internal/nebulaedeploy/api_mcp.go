package nebulaedeploy

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"strings"
)

type mcpRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      any             `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
}

type mcpTool struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

func objSchema(props map[string]any, required []string) map[string]any {
	s := map[string]any{"type": "object", "properties": props}
	if len(required) > 0 {
		s["required"] = required
	}
	return s
}

func strProp(desc string) map[string]any {
	return map[string]any{"type": "string", "description": desc}
}
func intProp(desc string) map[string]any {
	return map[string]any{"type": "integer", "description": desc}
}
func boolProp(desc string) map[string]any {
	return map[string]any{"type": "boolean", "description": desc}
}

// mcpTools is the agent-facing tool catalogue (contract §8.1).
var mcpTools = []mcpTool{
	{Name: "list_apps", Description: "列出当前部署令牌可见的应用（appId、名称、当前版本、状态、访问地址）。换机/丢失本地绑定时用它找回应用。",
		InputSchema: objSchema(map[string]any{}, nil)},
	{Name: "resolve_app", Description: "按名称查找或首次创建应用并返回 appId/projectId（不重复创建；多环境 staging 独立）。",
		InputSchema: objSchema(map[string]any{"name": strProp("应用名称（小写字母/数字/连字符）"), "environment": strProp("环境：prod（默认）或 staging"), "stack": strProp("技术栈：static/node/next/dotnet/go/java")}, []string{"name"})},
	{Name: "deploy", Description: "发布一个本地产物包（.ndpack + bundle.json）。先在本机运行 nebula pack 完成构建与本地验证；服务器负责校验、快照、迁移、蓝绿切换、健康检查与失败自动回滚。",
		InputSchema: objSchema(map[string]any{"appId": strProp("应用 ID（app_...）"), "bundle": strProp("bundle.json 文本"), "packageBase64": strProp("tar.gz 产物包的 base64"), "force": boolProp("忽略无变更跳过"), "snapshot": boolProp("强制创建发布前快照")}, []string{"appId", "bundle", "packageBase64"})},
	{Name: "rollback", Description: "把应用回滚到已有版本（默认上一版本），只切换代码不恢复数据；自动执行。",
		InputSchema: objSchema(map[string]any{"appId": strProp("应用 ID"), "toVersion": intProp("目标版本号（可选，默认上一版本）"), "reason": strProp("原因")}, []string{"appId"})},
	{Name: "recover", Description: "一键把应用代码与数据（含数据库）恢复到发布前。需要小白在 NEBULA Console 中二次确认后才会执行，返回待确认信息。",
		InputSchema: objSchema(map[string]any{"appId": strProp("应用 ID"), "toVersion": intProp("目标版本号（默认快照对应的发布前版本）"), "snapshotId": strProp("快照 ID（默认最近一次发布前快照）"), "reason": strProp("原因")}, []string{"appId"})},
	{Name: "app_status", Description: "查看应用状态、当前版本、健康检查历史、数据库与域名摘要、待确认项。",
		InputSchema: objSchema(map[string]any{"appId": strProp("应用 ID")}, []string{"appId"})},
	{Name: "app_logs", Description: "查看应用运行日志尾部（已脱敏）。",
		InputSchema: objSchema(map[string]any{"appId": strProp("应用 ID"), "lines": intProp("行数（默认 200，最大 2000）"), "version": strProp("版本号如 v2（可选）")}, []string{"appId"})},
	{Name: "confirm_status", Description: "查询待确认请求的状态与结果（pending/executed/rejected/expired/failed）。",
		InputSchema: objSchema(map[string]any{"id": strProp("确认请求 ID（cfm_...）")}, []string{"id"})},
	{Name: "bind_domain", Description: "为应用绑定域名并自动申请 HTTPS。需要小白确认（返回待确认信息与确认链接）。",
		InputSchema: objSchema(map[string]any{"appId": strProp("应用 ID"), "domain": strProp("域名，如 app.example.com"), "www": boolProp("同时绑定 www 前缀")}, []string{"appId", "domain"})},
	{Name: "check_domain", Description: "检查域名 DNS 与证书状态，DNS 就绪时自动推进签发 HTTPS。",
		InputSchema: objSchema(map[string]any{"appId": strProp("应用 ID"), "domain": strProp("域名（可选，默认首个域名）")}, []string{"appId"})},
	{Name: "unbind_domain", Description: "解绑应用域名。需要小白确认。",
		InputSchema: objSchema(map[string]any{"appId": strProp("应用 ID"), "domain": strProp("域名")}, []string{"appId", "domain"})},
	{Name: "db_overview", Description: "查看数据库概览（名称、引擎、状态、绑定应用、环境变量名清单；不返回任何密码）。",
		InputSchema: objSchema(map[string]any{"appId": strProp("应用 ID（可选）")}, nil)},
	{Name: "db_query", Description: "对托管数据库执行只读查询（仅 SELECT/WITH/SHOW/DESCRIBE/EXPLAIN；自动 LIMIT、超时中止、行数上限、敏感列脱敏；写操作与 DDL 永不开放）。",
		InputSchema: objSchema(map[string]any{"dbId": strProp("数据库 ID（db_...）"), "sql": strProp("只读 SQL"), "limit": intProp("返回行数上限（默认 100，最大 500）"), "timeoutMs": intProp("超时毫秒（默认 3000，最大 10000）")}, []string{"dbId", "sql"})},
	{Name: "db_backup", Description: "备份数据库（导出 sql.gz 到服务器 dumps 目录）。",
		InputSchema: objSchema(map[string]any{"dbId": strProp("数据库 ID"), "label": strProp("备注（可选）")}, []string{"dbId"})},
	{Name: "db_list_backups", Description: "列出数据库的备份。",
		InputSchema: objSchema(map[string]any{"dbId": strProp("数据库 ID")}, []string{"dbId"})},
	{Name: "db_restore", Description: "用某个备份恢复数据库。需要小白在 Console 中二次确认后才会执行。",
		InputSchema: objSchema(map[string]any{"dbId": strProp("数据库 ID"), "backupId": strProp("备份 ID（bkp_...）")}, []string{"dbId", "backupId"})},
	{Name: "delete_app", Description: "删除应用（停止运行、移除访问地址；托管数据库默认保留）。需要小白二次确认。",
		InputSchema: objSchema(map[string]any{"appId": strProp("应用 ID"), "deleteData": boolProp("同时删除应用数据目录（默认 false）")}, []string{"appId"})},
	{Name: "list_deployments", Description: "列出应用的发布/回滚/恢复历史。",
		InputSchema: objSchema(map[string]any{"appId": strProp("应用 ID")}, []string{"appId"})},
}

func (a *App) handleAgentMCP(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 8<<20))
	if err != nil {
		writeAPIError(w, newAPIError(400, "ND_E_BAD_REQUEST", "读取 MCP 请求失败", nil))
		return
	}
	var req mcpRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeJSON(w, 200, map[string]any{"jsonrpc": "2.0", "id": nil, "error": map[string]any{"code": -32700, "message": "Parse error"}})
		return
	}
	respond := func(result any) {
		writeJSON(w, 200, map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result})
	}
	respondErr := func(code int, msg string) {
		writeJSON(w, 200, map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{"code": code, "message": msg}})
	}
	switch req.Method {
	case "initialize":
		respond(map[string]any{
			"protocolVersion": "2024-11-05",
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      map[string]any{"name": "nebula-deploy", "version": PluginVersion},
		})
	case "notifications/initialized", "ping":
		respond(map[string]any{})
	case "tools/list":
		respond(map[string]any{"tools": mcpTools})
	case "tools/call":
		var params struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil {
			respondErr(-32602, "Invalid params")
			return
		}
		if scopeErr := a.requireScope(ac, params.Name); scopeErr != nil {
			b, _ := json.Marshal(map[string]any{"ok": false, "error": scopeErr.Message, "code": scopeErr.Code, "details": scopeErr.Details})
			respond(map[string]any{"content": []map[string]any{{"type": "text", "text": string(b)}}, "isError": true})
			return
		}
		text, isErr := a.callMCPTool(r.Context(), ac, params.Name, params.Arguments)
		result := map[string]any{
			"content": []map[string]any{{"type": "text", "text": text}},
			"isError": isErr,
		}
		respond(result)
	default:
		respondErr(-32601, "Method not found: "+req.Method)
	}
}

// callMCPTool maps an MCP tool call to an internal handler function.
func (a *App) callMCPTool(ctx context.Context, ac *AgentContext, name string, argsRaw json.RawMessage) (string, bool) {
	args := map[string]any{}
	if len(argsRaw) > 0 {
		_ = json.Unmarshal(argsRaw, &args)
	}
	okJSON := func(v any) string {
		b, _ := json.Marshal(v)
		return string(b)
	}
	errJSON := func(apiErr *apiError) (string, bool) {
		return okJSON(map[string]any{"ok": false, "error": apiErr.Message, "code": apiErr.Code, "details": apiErr.Details}), true
	}
	sArg := func(k string) string { return strAny(args, k, "") }
	iArg := func(k string, def int) int { return intAny(args, k, def) }

	switch name {
	case "list_apps":
		apps, _ := a.listApps(ctx, ac.User)
		items := []map[string]any{}
		for i := range apps {
			if a.tokenAllowsApp(ac.Token, apps[i].ID) || a.tokenAllowsApp(ac.Token, apps[i].Name) {
				items = append(items, appSummary(a, ctx, &apps[i]))
			}
		}
		return okJSON(map[string]any{"ok": true, "items": items, "total": len(items), "serverId": a.ServerID()}), false
	case "resolve_app":
		if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
			return errJSON(apiErr)
		}
		app, created, apiErr := a.ResolveApp(ctx, ac.User, sArg("name"), sArg("environment"), sArg("stack"), "", ac.Token)
		if apiErr != nil {
			return errJSON(apiErr)
		}
		return okJSON(map[string]any{"ok": true, "app": appSummary(a, ctx, app), "created": created, "rebound": !created}), false
	case "deploy":
		appID := sArg("appId")
		if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
			return errJSON(apiErr)
		}
		app, apiErr := a.requireAppAccessRaw(ctx, ac, appID)
		if apiErr != nil {
			return errJSON(apiErr)
		}
		pkgB64 := sArg("packageBase64")
		pkgRaw, err := base64.StdEncoding.DecodeString(pkgB64)
		if err != nil || len(pkgRaw) == 0 {
			return errJSON(newAPIError(400, "ND_E_VALIDATION", "packageBase64 缺失或不是合法 base64", nil))
		}
		if len(pkgRaw) > int(maxBundleBytes()) {
			return errJSON(newAPIError(413, "ND_E_TOO_LARGE", "产物包超过大小上限", nil))
		}
		tmpDir := a.hostPath("/var/lib/nebula/deploy/tmp")
		_ = mkdirAll(tmpDir)
		pkgPath := tmpDir + "/mcp-" + randomHex(12) + ".ndpack"
		if err := writeFile(pkgPath, pkgRaw); err != nil {
			return errJSON(newAPIError(500, "ND_E_INTERNAL", "保存上传包失败", nil))
		}
		defer removeFile(pkgPath)
		res, apiErr2 := a.Deploy(ctx, DeployInput{AppID: app.ID, PkgPath: pkgPath, BundleRaw: []byte(sArg("bundle")),
			Force: boolAny(args, "force"), Snapshot: boolAny(args, "snapshot"), Actor: "agent", TokenID: ac.Token.ID})
		if apiErr2 != nil {
			return errJSON(apiErr2)
		}
		return okJSON(res), false
	case "rollback":
		app, apiErr := a.requireAppAccessRaw(ctx, ac, sArg("appId"))
		if apiErr != nil {
			return errJSON(apiErr)
		}
		if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
			return errJSON(apiErr)
		}
		res, apiErr2 := a.RollbackTo(ctx, app.ID, iArg("toVersion", 0), nonBlankOr(sArg("reason"), "agent rollback"), "agent", ac.Token.ID)
		if apiErr2 != nil {
			return errJSON(apiErr2)
		}
		return okJSON(res), false
	case "recover":
		app, apiErr := a.requireAppAccessRaw(ctx, ac, sArg("appId"))
		if apiErr != nil {
			return errJSON(apiErr)
		}
		if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
			return errJSON(apiErr)
		}
		c, apiErr2 := a.planRecover(ctx, app, iArg("toVersion", 0), sArg("snapshotId"), sArg("reason"))
		if apiErr2 != nil {
			return errJSON(apiErr2)
		}
		c.TokenID = ac.Token.ID
		_ = a.updateConfirmation(ctx, c)
		a.audit(ctx, "agent", ac.Token.ID, app.ID, "recover", RiskConfirm, true, "请求一键恢复（待用户确认）", map[string]any{"confirmationId": c.ID})
		return okJSON(pendingConfirmationResponse(c)), false
	case "app_status":
		app, apiErr := a.requireAppAccessRaw(ctx, ac, sArg("appId"))
		if apiErr != nil {
			return errJSON(apiErr)
		}
		return okJSON(a.buildAppStatus(ctx, app)), false
	case "app_logs":
		app, apiErr := a.requireAppAccessRaw(ctx, ac, sArg("appId"))
		if apiErr != nil {
			return errJSON(apiErr)
		}
		version := app.CurrentVersion
		if v := strings.TrimPrefix(sArg("version"), "v"); v != "" {
			if n, err := parseIntSafe(v); err == nil && n > 0 {
				version = n
			}
		}
		lines := iArg("lines", 200)
		out, _ := tailLines(appLogPath(a, app, version), lines)
		return okJSON(map[string]any{"lines": out, "version": version, "truncated": len(out) >= lines}), false
	case "confirm_status":
		c, err := a.getConfirmation(ctx, sArg("id"))
		if err != nil || c == nil {
			return errJSON(newAPIError(404, "ND_E_CONFIRM_NOT_FOUND", "确认请求不存在", nil))
		}
		fallback := false
		if c.AppID != "" {
			if _, apiErr := a.requireAppAccessRaw(ctx, ac, c.AppID); apiErr != nil {
				if !confirmFallbackAllowed(ac, c) {
					return errJSON(apiErr)
				}
				fallback = true
			}
		} else if canonicalUser(c.User) != ac.User {
			return errJSON(newAPIError(403, "ND_E_TOKEN_SCOPE", "令牌无权访问该确认请求", map[string]any{"confirmationId": c.ID}))
		}
		if c.Status == "pending" {
			if exp, ok := parseISO(c.ExpiresAt); ok && nowTimeUTC().After(exp) {
				c.Status = "expired"
				_ = a.updateConfirmation(ctx, c)
			}
		}
		if fallback {
			return okJSON(map[string]any{"confirmation": confirmationAgentStatusView(c)}), false
		}
		return okJSON(map[string]any{"confirmation": confirmationAgentView(c)}), false
	case "bind_domain":
		if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
			return errJSON(apiErr)
		}
		app, apiErr := a.requireAppAccessRaw(ctx, ac, sArg("appId"))
		if apiErr != nil {
			return errJSON(apiErr)
		}
		domain := strings.ToLower(strings.TrimSpace(sArg("domain")))
		if !validDomain(domain) {
			return errJSON(newAPIError(400, "ND_E_VALIDATION", "域名格式不合法", map[string]any{"field": "domain"}))
		}
		if existing, _ := a.getDomainByName(ctx, domain); existing != nil && existing.UnboundAt == "" && existing.AppID != app.ID {
			return errJSON(newAPIError(409, "ND_E_DOMAIN_IN_USE", "域名已绑定到其他应用", nil))
		}
		settings, _ := a.loadSettings(ctx)
		c := &Confirmation{AppID: app.ID, TokenID: ac.Token.ID, Action: "bind_domain",
			Title:   "绑定域名 " + domain,
			Summary: "是否把域名 " + domain + " 绑定到应用「" + app.Name + "」并自动申请 HTTPS 证书？需要把域名 DNS A 记录指向服务器 IP " + serverIPOf(settings) + "。",
			Payload: map[string]any{"appId": app.ID, "domain": domain, "www": boolAny(args, "www")}}
		conf, apiErr2 := a.createPendingConfirmation(ctx, c)
		if apiErr2 != nil {
			return errJSON(apiErr2)
		}
		a.audit(ctx, "agent", ac.Token.ID, app.ID, "bind_domain", RiskConfirm, true, "请求绑定域名 "+domain+"（待用户确认）", map[string]any{"confirmationId": conf.ID})
		resp := pendingConfirmationResponse(conf)
		resp["domain"] = map[string]any{"domain": domain, "appId": app.ID, "status": "pending_confirmation"}
		return okJSON(resp), false
	case "check_domain":
		app, apiErr := a.requireAppAccessRaw(ctx, ac, sArg("appId"))
		if apiErr != nil {
			return errJSON(apiErr)
		}
		d, apiErr2 := a.checkDomain(ctx, app, sArg("domain"))
		if apiErr2 != nil {
			return errJSON(apiErr2)
		}
		settings, _ := a.loadSettings(ctx)
		return okJSON(map[string]any{"ok": true, "domain": domainAgentView(d, settings)}), false
	case "unbind_domain":
		if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
			return errJSON(apiErr)
		}
		app, apiErr := a.requireAppAccessRaw(ctx, ac, sArg("appId"))
		if apiErr != nil {
			return errJSON(apiErr)
		}
		domain := strings.ToLower(strings.TrimSpace(sArg("domain")))
		d, _ := a.getDomainByName(ctx, domain)
		if d == nil || d.AppID != app.ID || d.UnboundAt != "" {
			return errJSON(newAPIError(404, "ND_E_DOMAIN_NOT_FOUND", "应用未绑定该域名", nil))
		}
		c := &Confirmation{AppID: app.ID, TokenID: ac.Token.ID, Action: "unbind_domain",
			Title: "解绑域名 " + domain, Summary: "是否解绑应用「" + app.Name + "」的域名 " + domain + "？解绑后该域名不再指向此应用。",
			Payload: map[string]any{"appId": app.ID, "domain": domain}}
		conf, apiErr2 := a.createPendingConfirmation(ctx, c)
		if apiErr2 != nil {
			return errJSON(apiErr2)
		}
		return okJSON(pendingConfirmationResponse(conf)), false
	case "db_overview":
		appID := sArg("appId")
		if appID != "" {
			if _, apiErr := a.requireAppAccessRaw(ctx, ac, appID); apiErr != nil {
				return errJSON(apiErr)
			}
		}
		items, _ := a.dbOverview(ctx, appID)
		if appID == "" {
			filtered := []map[string]any{}
			for _, it := range items {
				if b, ok := it["boundApps"].([]string); ok && len(b) > 0 {
					allowed := false
					for _, id := range b {
						if a.tokenAllowsApp(ac.Token, id) {
							allowed = true
						}
					}
					if !allowed {
						continue
					}
				}
				filtered = append(filtered, it)
			}
			items = filtered
		}
		return okJSON(map[string]any{"ok": true, "databases": items, "items": items, "total": len(items)}), false
	case "db_query":
		d, apiErr := a.requireDBForAgentRaw(ctx, ac, sArg("dbId"))
		if apiErr != nil {
			return errJSON(apiErr)
		}
		res, apiErr2 := a.runDBQuery(ctx, d, sArg("sql"), iArg("limit", 0), iArg("timeoutMs", 0), iArg("maxRows", 0))
		if apiErr2 != nil {
			return errJSON(apiErr2)
		}
		a.audit(ctx, "agent", ac.Token.ID, "", "db_query", RiskAuto, true, "只读查询数据库 "+d.Name, map[string]any{"dbId": d.ID, "rows": res.RowCount})
		return okJSON(res), false
	case "db_backup":
		if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
			return errJSON(apiErr)
		}
		d, apiErr := a.requireDBForAgentRaw(ctx, ac, sArg("dbId"))
		if apiErr != nil {
			return errJSON(apiErr)
		}
		b, apiErr2 := a.backupDatabase(ctx, d, "manual")
		if apiErr2 != nil {
			return errJSON(apiErr2)
		}
		a.audit(ctx, "agent", ac.Token.ID, "", "db_backup", RiskAuto, true, "备份数据库 "+d.Name, map[string]any{"dbId": d.ID, "backupId": b.ID})
		return okJSON(map[string]any{"ok": true, "backup": b}), false
	case "db_list_backups":
		d, apiErr := a.requireDBForAgentRaw(ctx, ac, sArg("dbId"))
		if apiErr != nil {
			return errJSON(apiErr)
		}
		list, _ := a.listBackups(ctx, d.ID)
		if list == nil {
			list = []Backup{}
		}
		return okJSON(map[string]any{"ok": true, "items": list, "total": len(list)}), false
	case "db_restore":
		if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
			return errJSON(apiErr)
		}
		d, apiErr := a.requireDBForAgentRaw(ctx, ac, sArg("dbId"))
		if apiErr != nil {
			return errJSON(apiErr)
		}
		b, _ := a.getBackup(ctx, sArg("backupId"))
		if b == nil || b.DBID != d.ID {
			return errJSON(newAPIError(404, "ND_E_BACKUP_NOT_FOUND", "备份不存在或不属于该数据库", nil))
		}
		c := &Confirmation{AppID: d.AppID, DBID: d.ID, TokenID: ac.Token.ID, Action: "db_restore",
			Title: "恢复数据库 " + d.Name, Summary: "是否用备份 " + b.File + " 覆盖数据库「" + d.Name + "」？当前数据会被覆盖（恢复前会自动另存安全备份）。",
			Payload: map[string]any{"dbId": d.ID, "backupId": b.ID}}
		conf, apiErr2 := a.createPendingConfirmation(ctx, c)
		if apiErr2 != nil {
			return errJSON(apiErr2)
		}
		return okJSON(pendingConfirmationResponse(conf)), false
	case "delete_app":
		if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
			return errJSON(apiErr)
		}
		app, apiErr := a.requireAppAccessRaw(ctx, ac, sArg("appId"))
		if apiErr != nil {
			return errJSON(apiErr)
		}
		delData := boolAny(args, "deleteData")
		c := &Confirmation{AppID: app.ID, TokenID: ac.Token.ID, Action: "delete_app",
			Title: "删除应用 " + app.Name, Summary: "是否删除应用「" + app.Name + "」？删除后停止运行并移除访问地址；托管数据库默认保留。",
			Payload: map[string]any{"appId": app.ID, "deleteData": delData}}
		conf, apiErr2 := a.createPendingConfirmation(ctx, c)
		if apiErr2 != nil {
			return errJSON(apiErr2)
		}
		return okJSON(pendingConfirmationResponse(conf)), false
	case "list_deployments":
		app, apiErr := a.requireAppAccessRaw(ctx, ac, sArg("appId"))
		if apiErr != nil {
			return errJSON(apiErr)
		}
		list, _ := a.listDeployments(ctx, app.ID, 50)
		items := []map[string]any{}
		for i := range list {
			items = append(items, deploymentSummary(&list[i]))
		}
		return okJSON(map[string]any{"ok": true, "items": items, "total": len(items)}), false
	}
	return okJSON(map[string]any{"ok": false, "error": "未知工具：" + name, "code": "ND_E_NOT_FOUND"}), true
}

func (a *App) requireAppAccessRaw(ctx context.Context, ac *AgentContext, appID string) (*AppModel, *apiError) {
	app, apiErr := a.requireApp(ctx, appID)
	if apiErr != nil {
		return nil, apiErr
	}
	if app.User != ac.User {
		return nil, newAPIError(403, "ND_E_TOKEN_SCOPE", "令牌无权访问该应用", map[string]any{"appId": appID})
	}
	if !a.tokenAllowsApp(ac.Token, app.ID) && !a.tokenAllowsApp(ac.Token, app.Name) {
		return nil, newAPIError(403, "ND_E_TOKEN_SCOPE", "令牌作用域不包含该应用", map[string]any{"appId": appID})
	}
	return app, nil
}

func (a *App) requireDBForAgentRaw(ctx context.Context, ac *AgentContext, dbID string) (*Database, *apiError) {
	d, err := a.getDatabase(ctx, dbID)
	if err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "查询数据库失败", nil)
	}
	if d == nil {
		return nil, newAPIError(404, "ND_E_DB_NOT_FOUND", "数据库不存在："+dbID, nil)
	}
	if d.User != ac.User {
		return nil, newAPIError(403, "ND_E_TOKEN_SCOPE", "令牌无权访问该数据库", nil)
	}
	bindings, _ := a.listDBBindings(ctx, d.ID)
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

// buildAppStatus builds the app_status payload (shared by REST & MCP).
func (a *App) buildAppStatus(ctx context.Context, app *AppModel) map[string]any {
	lastDep, _ := a.lastDeployment(ctx, app.ID)
	history, _ := a.listDeployments(ctx, app.ID, 10)
	hist := []map[string]any{}
	for _, d := range history {
		hist = append(hist, map[string]any{"deployId": d.ID, "version": d.Version, "kind": d.Kind, "status": d.Status, "startedAt": d.StartedAt, "finishedAt": d.FinishedAt, "errorCode": d.ErrorCode, "errorMessage": d.ErrorMessage})
	}
	bindings, _ := a.listAppDatabases(ctx, app.ID)
	dbs := []map[string]any{}
	for _, b := range bindings {
		d, _ := a.getDatabase(ctx, b.DBID)
		if d == nil {
			continue
		}
		envNames := []string{}
		for k, v := range b.Env {
			envNames = append(envNames, k+"="+v)
		}
		dbs = append(dbs, map[string]any{"key": b.DBKey, "dbId": d.ID, "engine": d.Engine, "mode": d.Mode, "envNames": envNames, "status": d.Status})
	}
	domains, _ := a.listDomains(ctx, app.ID, false)
	domViews := []map[string]any{}
	settings, _ := a.loadSettings(ctx)
	for i := range domains {
		domViews = append(domViews, domainAgentView(&domains[i], settings))
	}
	pending, _ := a.listConfirmations(ctx, "pending", app.ID)
	confViews := []map[string]any{}
	for i := range pending {
		if exp, ok := parseISO(pending[i].ExpiresAt); ok && nowTimeUTC().After(exp) {
			continue
		}
		confViews = append(confViews, map[string]any{"id": pending[i].ID, "action": pending[i].Action, "title": pending[i].Title, "confirmUrl": pending[i].ConfirmURL, "expiresAt": pending[i].ExpiresAt})
	}
	var lastSummary map[string]any
	if lastDep != nil {
		lastSummary = map[string]any{"deployId": lastDep.ID, "version": lastDep.Version, "kind": lastDep.Kind, "status": lastDep.Status, "errorCode": lastDep.ErrorCode, "finishedAt": lastDep.FinishedAt}
	}
	out := map[string]any{
		"app": map[string]any{
			"appId": app.ID, "projectId": app.ProjectID, "name": app.Name, "environment": app.Environment, "stack": app.Stack,
			"status": app.Status, "currentVersion": app.CurrentVersion, "previousVersion": app.PreviousVersion,
			"url": a.appURL(ctx, app), "tempUrl": a.tempURL(app), "port": app.Port, "runtime": a.RuntimeName(),
			"quota": app.Quota, "dataSizeBytes": app.DataSizeBytes,
			"health": map[string]any{"status": app.Status, "history": hist},
		},
		"databases": dbs, "domains": domViews, "confirmations": confViews, "lastDeploy": lastSummary,
		"recovery": map[string]any{
			"interruptedDeployments": a.interruptedDeploymentsForApp(ctx, app.ID),
			"lastReconcile":          a.recoveryInfo(),
		},
	}
	// v1 ops: include live resource usage (releases/data/backups/logs/db sizes + quota state).
	out["usage"] = a.appUsageView(ctx, app)
	return out
}

// stand-in helpers (avoid extra imports in handlers)
func boolAny(m map[string]any, key string) bool {
	if m == nil {
		return false
	}
	if v, ok := m[key].(bool); ok {
		return v
	}
	return false
}

func (a *App) interruptedDeploymentsForApp(ctx context.Context, appID string) []map[string]any {
	out := []map[string]any{}
	db := a.currentDB()
	if db == nil {
		return out
	}
	list, _ := a.listDeployments(ctx, appID, 50)
	for i := range list {
		if list[i].ErrorCode == "ND_E_INTERRUPTED" {
			out = append(out, deploymentSummary(&list[i]))
		}
	}
	return out
}

var _ = bytes.NewBuffer
var _ = multipart.NewWriter
var _ = textproto.MIMEHeader{}
var _ = http.MethodPost
