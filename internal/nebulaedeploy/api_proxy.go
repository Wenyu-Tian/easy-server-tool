package nebulaedeploy

import (
	"context"
	"net/http"
	"strings"
)

// resyncProxy rebuilds proxy routes for all deployed apps (startup / reload).
func (a *App) resyncProxy(ctx context.Context) {
	if a.px == nil {
		return
	}
	apps, err := a.listApps(ctx, "admin")
	if err != nil {
		return
	}
	for i := range apps {
		m := &apps[i]
		if m.CurrentVersion <= 0 || m.Port <= 0 {
			continue
		}
		_ = a.syncProxy(ctx, m)
	}
}

func (a *App) handleConsoleProxyRoutes(w http.ResponseWriter, r *http.Request) {
	insp, ok := a.px.(RouteInspector)
	if !ok {
		writeJSON(w, 200, map[string]any{"backend": a.px.Name(), "apps": map[string]any{}, "domains": map[string]any{}})
		return
	}
	writeJSON(w, 200, insp.DebugRoutes(r.Context()))
}

func (a *App) handleConsoleProxyPreview(w http.ResponseWriter, r *http.Request) {
	appID := strings.TrimSpace(r.URL.Query().Get("appId"))
	preview, err := a.buildProxyPreview(r.Context(), appID)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "生成 nginx 配置预览失败："+err.Error(), nil))
		return
	}
	writeJSON(w, 200, preview)
}

func (a *App) handleConsoleDomainsRenew(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Domain string `json:"domain"`
	}
	if r.ContentLength > 0 {
		_ = decodeJSON(r, &body)
	}
	summary := a.renewExpiringDomainsFiltered(r.Context(), strings.TrimSpace(body.Domain))
	writeJSON(w, 200, map[string]any{"ok": true, "summary": summary, "checked": summary.Checked, "renewed": summary.Renewed, "failed": summary.Failed})
}

// handleConsoleDomainsRecheck re-runs the DNS/cert/proxy state machine for all
// (or the requested app's) non-unbound domains.
func (a *App) handleConsoleDomainsRecheck(w http.ResponseWriter, r *http.Request) {
	var body struct {
		AppID  string `json:"appId"`
		Domain string `json:"domain"`
	}
	if r.ContentLength > 0 {
		_ = decodeJSON(r, &body)
	}
	ctx := r.Context()
	type result struct {
		AppID  string `json:"appId"`
		Domain string `json:"domain"`
		Status string `json:"status"`
		Error  string `json:"error,omitempty"`
		Code   string `json:"code,omitempty"`
	}
	results := []result{}
	if strings.TrimSpace(body.AppID) != "" {
		app, apiErr := a.requireApp(ctx, body.AppID)
		if apiErr != nil {
			writeAPIError(w, apiErr)
			return
		}
		if strings.TrimSpace(body.Domain) != "" {
			d, apiErr2 := a.checkDomain(ctx, app, body.Domain)
			if apiErr2 != nil {
				if d != nil {
					results = append(results, result{AppID: app.ID, Domain: d.Domain, Status: d.Status, Error: apiErr2.Message, Code: apiErr2.Code})
					writeJSON(w, 200, map[string]any{"ok": false, "results": results, "error": apiErr2.Message, "code": apiErr2.Code, "details": apiErr2.Details})
					return
				}
				writeAPIError(w, apiErr2)
				return
			}
			results = append(results, result{AppID: app.ID, Domain: d.Domain, Status: d.Status})
		} else {
			list, _ := a.listDomains(ctx, app.ID, false)
			for i := range list {
				d, apiErr2 := a.advanceDomain(ctx, app, &list[i])
				res := result{AppID: app.ID, Domain: list[i].Domain, Status: d.Status}
				if apiErr2 != nil {
					res.Error = apiErr2.Message
					res.Code = apiErr2.Code
				}
				results = append(results, res)
			}
		}
		writeJSON(w, 200, map[string]any{"ok": true, "results": results})
		return
	}
	all, _ := a.listAllDomains(ctx, "")
	for i := range all {
		d := &all[i]
		app, apiErr := a.requireApp(ctx, d.AppID)
		if apiErr != nil {
			results = append(results, result{AppID: d.AppID, Domain: d.Domain, Status: d.Status, Error: apiErr.Message, Code: apiErr.Code})
			continue
		}
		nd, apiErr2 := a.advanceDomain(ctx, app, d)
		res := result{AppID: app.ID, Domain: d.Domain, Status: nd.Status}
		if apiErr2 != nil {
			res.Error = apiErr2.Message
			res.Code = apiErr2.Code
		}
		results = append(results, res)
	}
	writeJSON(w, 200, map[string]any{"ok": true, "results": results})
}

func (a *App) handleConsoleProxyEvents(w http.ResponseWriter, r *http.Request) {
	limit := 50
	if n := envInt("NEBULA_DEPLOY_EVENTS_LIMIT", 0); n > 0 {
		limit = n
	}
	if q := r.URL.Query().Get("limit"); q != "" {
		if n, err := parseIntSafe(q); err == nil && n > 0 {
			limit = n
		}
	}
	items := a.recentEventsSnapshot(limit)
	writeJSON(w, 200, map[string]any{"items": items, "total": len(items)})
}

var _ = context.Background
