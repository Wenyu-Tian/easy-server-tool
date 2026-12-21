package servershield

import (
	"net/http"
	"strings"
	"time"
)

var overviewEndpoints = []string{
	"GET /",
	"GET /overview",
	"GET /ssh/stats",
	"GET /protection",
	"PUT /protection",
	"GET /host",
}

// otherEndpoints lists the contract §3 endpoints contributed by the sibling
// workers (SSH, firewall, scan-detect, hardening, detect, web/PHP, wordfilter,
// intrusion). It is informational, returned by GET /.
var otherEndpoints = []string{
	"GET /ssh/service", "POST /ssh/service",
	"GET /ssh/config", "PUT /ssh/config",
	"GET /ssh/accounts", "POST /ssh/accounts", "PATCH /ssh/accounts/{user}", "DELETE /ssh/accounts/{user}",
	"GET /ssh/accounts/{user}/keys", "POST /ssh/accounts/{user}/keys", "DELETE /ssh/accounts/{user}/keys/{id}", "PATCH /ssh/accounts/{user}/keys/{id}",
	"GET /ssh/logs", "POST /ssh/block", "POST /ssh/block/release", "GET /ssh/blocks", "POST /ssh/kick",
	"GET /firewall/status", "GET /firewall/rules", "POST /firewall/rules", "DELETE /firewall/rules", "POST /firewall/rules/delete",
	"POST /firewall/enable", "POST /firewall/disable", "GET /firewall/ports", "GET /firewall/templates", "POST /firewall/templates/{id}/apply",
	"POST /scan-detect/analyze", "GET /scan-detect", "POST /scan-detect/block",
	"GET /hardening/checks", "POST /hardening/plan", "POST /hardening/apply", "POST /hardening/rollback", "GET /hardening/backups",
	"POST /detect/run", "GET /detect/latest", "GET /detect/scans", "POST /detect/dismiss", "GET /detect/ignored", "POST /detect/undismiss",
	"GET /web/sites", "GET /web/sites/{id}", "POST /web/sites/{id}/waf", "POST /web/sites/{id}/ratelimit", "POST /web/sites/{id}/ip-rules",
	"GET /web/sites/{id}/integrity", "POST /web/sites/{id}/integrity/baseline", "POST /web/sites/{id}/integrity/scan", "POST /web/sites/{id}/integrity/restore",
	"POST /web/webshell/scan", "POST /web/webshell/quarantine", "POST /web/webshell/delete",
	"GET /php/status", "GET /php/findings", "POST /php/fix", "POST /php/pool", "GET /php/sites", "POST /php/scan",
	"GET /wordfilter/words", "POST /wordfilter/words", "DELETE /wordfilter/words", "POST /wordfilter/import", "POST /wordfilter/exclude",
	"POST /wordfilter/scan", "GET /wordfilter/latest", "GET /wordfilter/report",
	"GET /intrusion/status", "POST /intrusion/scan", "POST /intrusion/run", "GET /intrusion/events", "POST /intrusion/events/{id}/handle",
	"POST /intrusion/respond", "GET /intrusion/whitelist", "POST /intrusion/whitelist",
}

// extraEndpoints returns the endpoint list advertised by GET /.
func (a *App) extraEndpoints() []string {
	return append([]string{}, otherEndpoints...)
}

// registerOverview registers the S01-owned overview/score/protection and
// alerts/events/settings/categories routes (contract §3.1, §3.6).
func (a *App) registerOverview(mux *http.ServeMux) {
	mux.HandleFunc("GET /{$}", a.handleIndex)
	mux.HandleFunc("GET /overview", a.handleOverview)
	mux.HandleFunc("GET /ssh/stats", a.handleSSHStats)
	mux.HandleFunc("GET /protection", a.handleGetProtection)
	mux.HandleFunc("PUT /protection", a.handlePutProtection)
	mux.HandleFunc("GET /host", a.handleHostInfo)
}

// handleIndex serves GET / (self description).
func (a *App) handleIndex(w http.ResponseWriter, r *http.Request) {
	eps := append([]string{}, overviewEndpoints...)
	eps = append(eps, a.extraEndpoints()...)
	writeJSON(w, http.StatusOK, map[string]any{
		"plugin":    PluginID,
		"version":   PluginVersion,
		"platform":  a.platform(),
		"endpoints": eps,
	})
}

// handleOverview serves GET /overview (contract §3.1). Cached for 10s unless
// ?refresh=1 is passed.
func (a *App) handleOverview(w http.ResponseWriter, r *http.Request) {
	refresh := wantsRefresh(r)
	ctx := r.Context()
	if refresh {
		a.clearCache()
	}
	if val, err := a.cached("overview", 10*time.Second, func() (any, error) {
		return a.buildOverview(ctx, r, refresh), nil
	}); err == nil {
		if ov, ok := val.(OverviewResponse); ok {
			writeJSON(w, http.StatusOK, ov)
			return
		}
	}
	writeJSON(w, http.StatusOK, a.buildOverview(ctx, r, refresh))
}

// handleSSHStats serves GET /ssh/stats by delegating to S02's loginStats.
func (a *App) handleSSHStats(w http.ResponseWriter, r *http.Request) {
	refresh := wantsRefresh(r)
	stats, err := a.loginStats(r.Context(), refresh)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 SSH 登录统计失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, stats)
}

// handleGetProtection serves GET /protection.
func (a *App) handleGetProtection(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"enabled":      a.protectionEnabled(r.Context()),
		"configurable": true,
	})
}

// handlePutProtection serves PUT /protection {enabled:bool}.
func (a *App) handlePutProtection(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Enabled *bool `json:"enabled"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	if body.Enabled == nil {
		writeErr(w, http.StatusBadRequest, "缺少 enabled 字段")
		return
	}
	if err := a.setSetting(r.Context(), "protection_enabled", *body.Enabled); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存防护开关失败："+err.Error())
		return
	}
	a.audit("shield-settings", "切换安全防护总开关", "", "", map[string]any{"enabled": *body.Enabled})
	a.clearCache()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "enabled": *body.Enabled})
}

// handleHostInfo serves GET /host with osInfo.
func (a *App) handleHostInfo(w http.ResponseWriter, r *http.Request) {
	info := a.osInfo()
	host := OverviewHost{
		Hostname:  info.Hostname,
		Distro:    info.Distro,
		Kernel:    info.Kernel,
		Arch:      info.Arch,
		IPs:       info.IPs,
		OS:        info.OS,
		IsRoot:    info.IsRoot,
		CanSudo:   info.CanSudo,
		Timezone:  info.Timezone,
		UptimeSec: info.UptimeSec,
		Time:      info.Time,
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"host":     host,
		"platform": a.platform(),
		"osInfo":   info,
	})
}

// wantsRefresh reports whether the request carries refresh=1/true.
func wantsRefresh(r *http.Request) bool {
	if r == nil || r.URL == nil {
		return false
	}
	q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("refresh")))
	return q == "1" || q == "true" || q == "yes"
}

// scoreForTest is a small helper used by tests to build a check list from a
// partial input without touching the host.
func scoreForTest(in scoreInput) SecurityScore {
	checks := buildScoreChecks(in)
	score, level := computeScore(checks)
	return SecurityScore{Score: score, Level: level, Checks: checks}
}
