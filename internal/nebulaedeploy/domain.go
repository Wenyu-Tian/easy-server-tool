package nebulaedeploy

import (
	"context"
	"net"
	"regexp"
	"strings"
	"time"
)

var reHostname = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`)

// validDomain checks a bindable domain name (no IP, no localhost, no wildcard).
func validDomain(d string) bool {
	d = strings.ToLower(strings.TrimSpace(d))
	if d == "" || d == "localhost" || strings.HasSuffix(d, ".localhost") || strings.HasSuffix(d, ".local") {
		return false
	}
	if len(d) < 4 || len(d) > 253 {
		return false
	}
	if net.ParseIP(d) != nil {
		return false
	}
	return reHostname.MatchString(d)
}

// domainAgentView is the agent-facing domain view.
func domainAgentView(d *Domain, settings *Settings) map[string]any {
	if d == nil {
		return nil
	}
	httpsURL := ""
	if d.Status == "active" {
		httpsURL = "https://" + d.Domain
	}
	certExp := d.CertExpiresAt
	issuer := ""
	issued := d.CertPath != "" && d.CertExpiresAt != ""
	if d.Status == "active" || d.Status == "renewing" {
		issuer = "Let's Encrypt"
	}
	hint := ""
	switch d.Status {
	case "pending_dns":
		hint = "请把域名 " + d.Domain + " 的 A 记录指向服务器 IP " + serverIPOf(settings) + "，然后再次调用 check_domain。"
	case "dns_error":
		hint = "DNS 尚未指向本服务器（期望 " + serverIPOf(settings) + "）。请配置解析后重试 check_domain。"
	case "issuing":
		hint = "DNS 已就绪，正在申请 HTTPS 证书。"
	case "issue_error":
		hint = "证书签发失败：" + d.LastError + "。请检查 80 端口可达后重试 check_domain。"
	case "active":
		hint = "HTTPS 已启用：" + httpsURL
	}
	return map[string]any{
		"id": d.ID, "domain": d.Domain, "appId": d.AppID, "status": d.Status, "dnsOk": d.DNSOK,
		"resolvedIps": d.ResolvedIPs, "cert": map[string]any{"issued": issued, "expiresAt": certExp, "issuer": issuer},
		"httpsUrl": httpsURL, "httpUrl": "http://" + d.Domain, "lastError": d.LastError,
		"lastCheckAt": d.LastCheckAt, "hint": hint, "checkUrl": "/api/plugins/nebula-deploy/api/agent/domains/check?appId=" + d.AppID + "&domain=" + d.Domain,
	}
}

func serverIPOf(s *Settings) string {
	if s != nil && strings.TrimSpace(s.ServerIP) != "" {
		return s.ServerIP
	}
	return "127.0.0.1"
}

// bindDomainRequest is handled inside API layer (creates confirmation first);
// executeBindDomain is called after approval or directly.
func (a *App) executeBindDomain(ctx context.Context, app *AppModel, domain string, www bool) (*Domain, *apiError) {
	domain = strings.ToLower(strings.TrimSpace(domain))
	if !validDomain(domain) {
		return nil, newAPIError(400, "ND_E_VALIDATION", "域名格式不合法："+domain, map[string]any{"field": "domain"})
	}
	existing, err := a.getDomainByName(ctx, domain)
	if err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "查询域名失败", nil)
	}
	if existing != nil {
		if existing.UnboundAt == "" && existing.AppID != app.ID {
			return nil, newAPIError(409, "ND_E_DOMAIN_IN_USE", "域名已绑定到其他应用："+domain, nil)
		}
		if existing.UnboundAt == "" && existing.AppID == app.ID {
			return existing, nil
		}
	}
	activeDomains, _ := a.listDomains(ctx, app.ID, false)
	if len(activeDomains) >= 10 {
		return nil, newAPIError(400, "ND_E_VALIDATION", "每个应用最多绑定 10 个域名", nil)
	}
	settings, _ := a.loadSettings(ctx)
	// Re-activate previously unbound domain row (domain column is UNIQUE).
	d := existing
	if d != nil {
		d.AppID = app.ID
		d.Status = "pending_dns"
		d.DNSOK = false
		d.ResolvedIPs = []string{}
		d.CertPath = ""
		d.KeyPath = ""
		d.CertExpiresAt = ""
		d.LastError = ""
		d.LastCheckAt = ""
		d.UnboundAt = ""
		d.IsPrimary = len(activeDomains) == 0
	} else {
		d = &Domain{
			ID: newID("dom"), AppID: app.ID, Domain: domain, IsPrimary: len(activeDomains) == 0,
			Status: "pending_dns", ResolvedIPs: []string{}, CreatedAt: nowISO(), UpdatedAt: nowISO(),
		}
	}
	if err := a.insertOrUpdateDomain(ctx, d, existing != nil); err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "保存域名失败", nil)
	}
	a.audit(ctx, "agent", "", app.ID, "bind_domain", RiskAuto, true, "绑定域名 "+domain+" 到应用 "+app.Name, map[string]any{"domain": domain})
	_ = settings
	a.emitDomain(ctx, d, app, "bound", "绑定域名 "+domain+"（"+d.Status+"）")
	return d, nil
}

func (a *App) insertOrUpdateDomain(ctx context.Context, d *Domain, exists bool) error {
	if exists {
		return a.updateDomain(ctx, d)
	}
	return a.insertDomain(ctx, d)
}

// checkDomain advances the domain state machine and returns the updated view.
func (a *App) checkDomain(ctx context.Context, app *AppModel, domainName string) (*Domain, *apiError) {
	var d *Domain
	if domainName != "" {
		d, _ = a.getDomainByName(ctx, strings.ToLower(strings.TrimSpace(domainName)))
		if d == nil || d.AppID != app.ID || d.UnboundAt != "" {
			return nil, newAPIError(404, "ND_E_DOMAIN_NOT_FOUND", "应用未绑定该域名："+domainName, nil)
		}
	} else {
		list, _ := a.listDomains(ctx, app.ID, false)
		if len(list) == 0 {
			return nil, newAPIError(404, "ND_E_DOMAIN_NOT_FOUND", "该应用尚未绑定任何域名", nil)
		}
		d = &list[0]
	}
	return a.advanceDomain(ctx, app, d)
}

func (a *App) advanceDomain(ctx context.Context, app *AppModel, d *Domain) (*Domain, *apiError) {
	settings, _ := a.loadSettings(ctx)
	expectedIP := serverIPOf(settings)
	d.LastCheckAt = nowISO()
	if d.Status == "unbound" || d.UnboundAt != "" {
		return d, nil
	}
	// DNS check
	ips, err := a.dns.LookupHost(ctx, d.Domain)
	d.ResolvedIPs = ips
	dnsOK := false
	if expectedIP == "0.0.0.0" || expectedIP == "" {
		dnsOK = len(ips) > 0
	} else {
		for _, ip := range ips {
			if ip == expectedIP {
				dnsOK = true
				break
			}
		}
	}
	// In fake mode, tests may configure fake DNS to match expected IP; also allow
	// explicitly marking DNS online through settings.DNSOnline=false? (not used)
	if err != nil || !dnsOK {
		if d.Status == "active" || d.Status == "renewing" {
			// Existing active cert keeps serving even if DNS flaps; record dnsOk but do not deactivate.
			d.DNSOK = dnsOK
			_ = a.updateDomain(ctx, d)
			return d, nil
		}
		if dnsOK {
			d.DNSOK = true
		} else {
			d.DNSOK = false
		}
		if d.CertPath != "" && d.CertExpiresAt != "" {
			// Cert exists from before; keep active.
		} else {
			d.Status = "dns_error"
			d.LastError = "域名 " + d.Domain + " 当前解析为 [" + strings.Join(ips, ",") + "]，未指向本服务器 IP " + expectedIP
			_ = a.updateDomain(ctx, d)
			a.emitDomain(ctx, d, app, "dns_error", "域名 "+d.Domain+" DNS 未就绪："+d.LastError)
			return d, nil
		}
	} else {
		d.DNSOK = true
		d.LastError = ""
	}
	// DNS ready: issue certificate if needed.
	needCert := d.CertPath == "" || d.CertExpiresAt == ""
	if needCert && settings != nil && settings.AutoHTTPS {
		d.Status = "issuing"
		_ = a.updateDomain(ctx, d)
		a.emitDomain(ctx, d, app, "issuing", "DNS 已就绪，正在为 "+d.Domain+" 签发证书")
		res, err := a.cert.Issue(ctx, d.Domain)
		if err != nil {
			d.Status = "issue_error"
			d.LastError = RedactString(err.Error())
			_ = a.updateDomain(ctx, d)
			a.emitDomain(ctx, d, app, "issue_error", "证书签发失败："+d.LastError)
			return d, nil
		}
		d.CertPath = res.CertPath
		d.KeyPath = res.KeyPath
		d.CertExpiresAt = res.ExpiresAt
		d.Status = "active"
		d.LastError = ""
		_ = a.updateDomain(ctx, d)
		a.emitDomain(ctx, d, app, "active", "域名 "+d.Domain+" HTTPS 已就绪（到期 "+d.CertExpiresAt+"）")
	} else if !needCert {
		was := d.Status
		if d.Status != "active" {
			d.Status = "active"
		}
		_ = a.updateDomain(ctx, d)
		if was != "active" {
			a.emitDomain(ctx, d, app, "active", "域名 "+d.Domain+" 已启用")
		}
	} else {
		// autoHttps disabled: keep pending_dns until enabled, but DNS is ok.
		was := d.Status
		if d.Status == "pending_dns" || d.Status == "dns_error" {
			d.Status = "pending_dns"
		}
		_ = a.updateDomain(ctx, d)
		if was != d.Status {
			a.emitDomain(ctx, d, app, "status", "域名 "+d.Domain+" 状态变为 "+d.Status)
		}
	}
	// Program proxy (temp route + domain vhost).
	if err := a.syncProxy(ctx, app); err != nil {
		d.LastError = err.Error()
		_ = a.updateDomain(ctx, d)
	}
	// Ensure primary domain flag.
	if d.Status == "active" && !d.IsPrimary {
		list, _ := a.listDomains(ctx, app.ID, false)
		hasPrimary := false
		for _, x := range list {
			if x.IsPrimary && x.Status == "active" {
				hasPrimary = true
			}
		}
		if !hasPrimary {
			d.IsPrimary = true
			_ = a.updateDomain(ctx, d)
		}
	}
	return d, nil
}

// unbindDomain marks a domain unbound and removes its proxy config.
func (a *App) unbindDomain(ctx context.Context, app *AppModel, domainName string) *apiError {
	d, _ := a.getDomainByName(ctx, strings.ToLower(strings.TrimSpace(domainName)))
	if d == nil || d.AppID != app.ID || d.UnboundAt != "" {
		return newAPIError(404, "ND_E_DOMAIN_NOT_FOUND", "应用未绑定该域名："+domainName, nil)
	}
	d.Status = "unbound"
	d.UnboundAt = nowISO()
	d.IsPrimary = false
	_ = a.updateDomain(ctx, d)
	if a.px != nil {
		_ = a.px.SetDomain(ctx, app.ID, app.Slug, *d, app.Port, "", true)
	}
	// Promote another active domain to primary if any.
	if list, err := a.listDomains(ctx, app.ID, false); err == nil && len(list) > 0 {
		list[0].IsPrimary = true
		_ = a.updateDomain(ctx, &list[0])
	}
	a.audit(ctx, "agent", "", app.ID, "unbind_domain", RiskAuto, true, "解绑域名 "+domainName, map[string]any{"domain": domainName})
	a.emitDomain(ctx, d, app, "unbound", "解绑域名 "+domainName)
	return nil
}

// renewExpiringDomains renews certificates expiring within 30 days.
func (a *App) renewExpiringDomains(ctx context.Context) {
	all, err := a.listAllActiveDomains(ctx)
	if err != nil {
		return
	}
	deadline := time.Now().UTC().Add(30 * 24 * time.Hour)
	for i := range all {
		d := &all[i]
		if d.CertExpiresAt == "" {
			continue
		}
		exp, ok := parseISO(d.CertExpiresAt)
		if !ok || exp.After(deadline) {
			continue
		}
		d.Status = "renewing"
		_ = a.updateDomain(ctx, d)
		res, rerr := a.cert.Renew(ctx, d.Domain)
		if rerr != nil {
			d.Status = "issue_error"
			d.LastError = RedactString(rerr.Error())
		} else {
			d.Status = "active"
			d.CertPath = res.CertPath
			d.KeyPath = res.KeyPath
			d.CertExpiresAt = res.ExpiresAt
			d.LastError = ""
		}
		_ = a.updateDomain(ctx, d)
	}
}

func (a *App) listAllActiveDomains(ctx context.Context) ([]Domain, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	rows, err := db.QueryContext(ctx, `SELECT `+domainCols+` FROM nd_domains WHERE unbound_at='' AND cert_expires_at<>''`)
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

// domainStatusForApp returns the primary active domain (if any).
func (a *App) primaryDomain(ctx context.Context, appID string) string {
	list, _ := a.listDomains(ctx, appID, false)
	for _, d := range list {
		if d.Status == "active" {
			return "https://" + d.Domain
		}
	}
	return ""
}
