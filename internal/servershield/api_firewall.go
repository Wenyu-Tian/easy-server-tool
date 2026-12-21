package servershield

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
)

/*
 * HTTP handlers for the system firewall tab.
 * Routes are registered by registerFirewall (called from App.ServeHTTP in
 * app.go / S01).
 */

// registerFirewall mounts the /firewall/* API routes.
func (a *App) registerFirewall(mux *http.ServeMux) {
	mux.HandleFunc("GET /firewall/status", a.handleFirewallStatus)
	mux.HandleFunc("GET /firewall/rules", a.handleFirewallRules)
	mux.HandleFunc("POST /firewall/rules", a.handleFirewallRuleAdd)
	mux.HandleFunc("DELETE /firewall/rules", a.handleFirewallRuleDelete)
	mux.HandleFunc("POST /firewall/rules/delete", a.handleFirewallRuleDelete)
	mux.HandleFunc("POST /firewall/enable", a.handleFirewallEnable)
	mux.HandleFunc("POST /firewall/disable", a.handleFirewallDisable)
	mux.HandleFunc("GET /firewall/ports", a.handleFirewallPorts)
	mux.HandleFunc("GET /firewall/templates", a.handleFirewallTemplates)
	mux.HandleFunc("POST /firewall/templates/{id}/apply", a.handleFirewallTemplateApply)
	mux.HandleFunc("GET /firewall/blocklist", a.handleFirewallBlocklist)
	mux.HandleFunc("POST /firewall/blocklist/release", a.handleFirewallBlockRelease)
	mux.HandleFunc("POST /firewall/block", a.handleFirewallBlock)
	mux.HandleFunc("POST /firewall/block/release", a.handleFirewallBlockRelease)
}

// fwWriteHTTPError maps *fwError values to their status/extra fields and
// everything else to 500.
func fwWriteHTTPError(w http.ResponseWriter, err error) {
	if err == nil {
		return
	}
	var fe *fwError
	if errors.As(err, &fe) {
		body := map[string]any{"error": fe.Message}
		for k, v := range fe.Extra {
			body[k] = v
		}
		writeJSON(w, fe.Status, body)
		return
	}
	writeErr(w, http.StatusInternalServerError, err.Error())
}

// fwDecodeOptionalJSON is decodeJSON for endpoints whose body may be omitted
// entirely. Invalid non-empty JSON is still an error.
func fwDecodeOptionalJSON(r *http.Request, dst any) error {
	if r == nil || r.Body == nil {
		return nil
	}
	if r.ContentLength == 0 {
		return nil
	}
	err := decodeJSON(r, dst)
	if err == nil {
		return nil
	}
	if strings.Contains(err.Error(), "请求体为空") {
		return nil
	}
	return err
}

func fwWantRefresh(r *http.Request) bool {
	q := r.URL.Query().Get("refresh")
	return q == "1" || strings.EqualFold(q, "true")
}

func (a *App) handleFirewallStatus(w http.ResponseWriter, r *http.Request) {
	st, err := a.fwStatus(r.Context(), fwWantRefresh(r))
	if err != nil {
		fwWriteHTTPError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (a *App) handleFirewallRules(w http.ResponseWriter, r *http.Request) {
	res, err := a.fwRules(r.Context(), fwWantRefresh(r))
	if err != nil {
		fwWriteHTTPError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (a *App) handleFirewallRuleAdd(w http.ResponseWriter, r *http.Request) {
	var req RuleRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	res, err := a.fwAddRule(r.Context(), req)
	if err != nil {
		fwWriteHTTPError(w, err)
		return
	}
	status := http.StatusCreated
	if req.DryRun {
		status = http.StatusOK
	}
	writeJSON(w, status, res)
}

func (a *App) handleFirewallRuleDelete(w http.ResponseWriter, r *http.Request) {
	var req RuleRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	res, err := a.fwDeleteRule(r.Context(), req)
	if err != nil {
		fwWriteHTTPError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (a *App) handleFirewallEnable(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Force bool `json:"force"`
	}
	if err := fwDecodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	res, err := a.fwEnable(r.Context(), body.Force)
	if err != nil {
		fwWriteHTTPError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (a *App) handleFirewallDisable(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Confirm bool `json:"confirm"`
	}
	if err := fwDecodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	res, err := a.fwDisable(r.Context(), body.Confirm)
	if err != nil {
		fwWriteHTTPError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (a *App) handleFirewallPorts(w http.ResponseWriter, r *http.Request) {
	view, err := a.GetPortsView(r.Context(), fwWantRefresh(r))
	if err != nil {
		fwWriteHTTPError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, view)
}

func (a *App) handleFirewallTemplates(w http.ResponseWriter, r *http.Request) {
	items := FirewallTemplates()
	writeJSON(w, http.StatusOK, map[string]any{
		"items": items,
		"total": len(items),
	})
}

func (a *App) handleFirewallTemplateApply(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		// PathValue is empty when called without mux pattern matching.
		parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
		if len(parts) >= 4 && parts[len(parts)-1] == "apply" {
			id = parts[len(parts)-2]
		}
	}
	var body struct {
		From    string `json:"from"`
		IP      string `json:"ip"`
		Comment string `json:"comment"`
		Force   bool   `json:"force"`
		DryRun  bool   `json:"dryRun"`
	}
	if err := fwDecodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	from := strings.TrimSpace(body.From)
	if from == "" {
		from = strings.TrimSpace(body.IP)
	}
	res, err := a.fwApplyTemplate(r.Context(), id, from, body.Comment, body.Force, body.DryRun)
	if err != nil {
		fwWriteHTTPError(w, err)
		return
	}
	status := http.StatusCreated
	if body.DryRun {
		status = http.StatusOK
	}
	writeJSON(w, status, res)
}

func (a *App) handleFirewallBlocklist(w http.ResponseWriter, r *http.Request) {
	res, err := a.fwListBlocklist(r.Context())
	if err != nil {
		fwWriteHTTPError(w, err)
		return
	}
	if q := r.URL.Query().Get("active"); q == "1" || strings.EqualFold(q, "true") {
		items := make([]BlocklistEntry, 0, len(res.Items))
		for _, e := range res.Items {
			if e.Active {
				items = append(items, e)
			}
		}
		res.Items = items
		res.Total = len(items)
	}
	writeJSON(w, http.StatusOK, res)
}

func (a *App) handleFirewallBlock(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IP        string `json:"ip"`
		Permanent bool   `json:"permanent"`
		Minutes   int    `json:"minutes"`
		Reason    string `json:"reason"`
		Source    string `json:"source"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	ip := strings.TrimSpace(body.IP)
	if ip == "" {
		writeErr(w, http.StatusBadRequest, "缺少 IP 地址")
		return
	}
	reason := strings.TrimSpace(body.Reason)
	if reason == "" {
		reason = "手动封禁"
	}
	source := strings.TrimSpace(body.Source)
	if source == "" {
		source = "manual"
	}
	if err := a.firewallBlockIP(r.Context(), ip, body.Permanent, body.Minutes, reason, source); err != nil {
		fwWriteHTTPError(w, err)
		return
	}
	entry, active, _ := a.fwActiveBlock(r.Context(), strings.TrimSpace(ip))
	resp := map[string]any{
		"ok":      true,
		"ip":      ip,
		"message": "已封禁 IP " + ip,
	}
	if active {
		resp["entry"] = entry
	}
	writeJSON(w, http.StatusOK, resp)
}

func (a *App) handleFirewallBlockRelease(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IP string `json:"ip"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	ip := strings.TrimSpace(body.IP)
	if ip == "" {
		writeErr(w, http.StatusBadRequest, "缺少 IP 地址")
		return
	}
	if err := a.firewallUnblockIP(r.Context(), ip); err != nil {
		fwWriteHTTPError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"ip":      ip,
		"message": "已解封 IP " + ip,
	})
}

// fwParseIntQuery is a tiny helper for optional integer query params.
func fwParseIntQuery(r *http.Request, key string, def int) int {
	raw := strings.TrimSpace(r.URL.Query().Get(key))
	if raw == "" {
		return def
	}
	n, err := strconv.Atoi(raw)
	if err != nil {
		return def
	}
	return n
}
