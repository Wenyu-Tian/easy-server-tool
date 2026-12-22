package nebulaedeploy

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var reHostname = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`)

const certRenewWindowDays = 30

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
	if d.Status == "active" || d.Status == "renewing" {
		httpsURL = "https://" + d.Domain
	}
	certExp := d.CertExpiresAt
	issuer := d.CertIssuer
	if issuer == "" && (d.Status == "active" || d.Status == "renewing") {
		issuer = "Let's Encrypt"
	}
	issued := d.CertPath != "" && d.CertExpiresAt != ""
	names := domainDNSNames(*d)
	expected := serverIPOf(settings)
	dnsLine := ""
	if d.WWW && !strings.HasPrefix(d.Domain, "www.") {
		dnsLine = "需要 " + strings.Join(names, " 和 ") + " 的 A 记录都指向 " + expected + "（主域与 www 共用一张证书）"
	} else {
		dnsLine = "请把 " + d.Domain + " 的 A 记录指向 " + expected
	}
	hint := ""
	switch d.Status {
	case "pending_dns":
		hint = dnsLine + "，然后再次调用 check_domain。"
	case "verifying":
		hint = "正在校验 DNS 解析是否指向本服务器。"
	case "dns_error":
		hint = "DNS 尚未指向本服务器（期望 " + expected + "）：" + dnsLine + "。配置解析后请重试 check_domain。"
	case "issuing":
		hint = "DNS 已就绪，正在申请 HTTPS 证书（80 端口需可达，ACME challenge 路径 /.well-known/acme-challenge/）。"
	case "issue_error":
		hint = "证书签发/续期或反向代理失败：" + d.LastError + "。请检查 80 端口可达与 nginx 配置后重试 check_domain。"
	case "renewing":
		hint = "证书即将到期，正在自动续期并重载 nginx。"
	case "active":
		hint = "HTTPS 已启用：" + httpsURL
		if d.CertExpiresAt != "" {
			hint += "（证书到期：" + d.CertExpiresAt + "）"
		}
	}
	return map[string]any{
		"id": d.ID, "domain": d.Domain, "appId": d.AppID, "status": d.Status, "dnsOk": d.DNSOK,
		"www": d.WWW, "dnsNames": names,
		"resolvedIps": d.ResolvedIPs,
		"cert": map[string]any{
			"issued": issued, "expiresAt": certExp, "issuer": issuer, "serial": d.CertSerial,
			"path": d.CertPath, "keyPath": d.KeyPath, "selfSigned": strings.Contains(strings.ToLower(issuer), "fake") || strings.Contains(strings.ToLower(issuer), "self-signed"),
		},
		"httpsUrl": httpsURL, "httpUrl": "http://" + d.Domain, "lastError": d.LastError,
		"lastCheckAt": d.LastCheckAt, "hint": hint,
		"checkUrl": "/api/plugins/nebula-deploy/api/agent/domains/check?appId=" + d.AppID + "&domain=" + d.Domain,
	}
}

func serverIPOf(s *Settings) string {
	if s != nil && strings.TrimSpace(s.ServerIP) != "" {
		return strings.TrimSpace(s.ServerIP)
	}
	return detectServerIPFn()
}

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
			if www && !existing.WWW {
				existing.WWW = true
				_ = a.updateDomain(ctx, existing)
			}
			return existing, nil
		}
	}
	activeDomains, _ := a.listDomains(ctx, app.ID, false)
	if len(activeDomains) >= 10 {
		return nil, newAPIError(400, "ND_E_VALIDATION", "每个应用最多绑定 10 个域名", nil)
	}
	// www=true on an apex domain also claims www.<domain>: it must not belong
	// to another app. Conversely binding www.<domain> conflicts with another
	// app's apex+www certificate.
	if www && !strings.HasPrefix(domain, "www.") {
		wwwName := "www." + domain
		if ex, _ := a.getDomainByName(ctx, wwwName); ex != nil && ex.UnboundAt == "" && ex.AppID != app.ID {
			return nil, newAPIError(409, "ND_E_DOMAIN_IN_USE", "域名已绑定到其他应用："+wwwName, nil)
		}
	}
	if strings.HasPrefix(domain, "www.") {
		apex := strings.TrimPrefix(domain, "www.")
		if ex, _ := a.getDomainByName(ctx, apex); ex != nil && ex.UnboundAt == "" && ex.AppID != app.ID && ex.WWW {
			return nil, newAPIError(409, "ND_E_DOMAIN_IN_USE", "域名 "+domain+" 已作为其他应用 "+apex+" 的 www 别名（同证书）绑定", nil)
		}
	}
	d := existing
	if d != nil {
		d.AppID = app.ID
		d.Status = "pending_dns"
		d.DNSOK = false
		d.ResolvedIPs = []string{}
		d.CertPath = ""
		d.KeyPath = ""
		d.CertExpiresAt = ""
		d.CertSerial = ""
		d.CertIssuer = ""
		d.LastError = ""
		d.LastCheckAt = ""
		d.UnboundAt = ""
		d.WWW = www && !strings.HasPrefix(domain, "www.")
		d.IsPrimary = len(activeDomains) == 0
	} else {
		d = &Domain{
			ID: newID("dom"), AppID: app.ID, Domain: domain, WWW: www && !strings.HasPrefix(domain, "www."),
			IsPrimary: len(activeDomains) == 0,
			Status:    "pending_dns", ResolvedIPs: []string{}, CreatedAt: nowISO(), UpdatedAt: nowISO(),
		}
	}
	if err := a.insertOrUpdateDomain(ctx, d, existing != nil); err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "保存域名失败", nil)
	}
	a.audit(ctx, "agent", "", app.ID, "bind_domain", RiskAuto, true, "绑定域名 "+domain+" 到应用 "+app.Name, map[string]any{"domain": domain, "www": d.WWW})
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

func (a *App) currentProxyPort(ctx context.Context, settings *Settings) int {
	port := defaultProxyPort
	if settings != nil && settings.ProxyPort > 0 {
		port = settings.ProxyPort
	}
	return port
}

// proxyPortForSync resolves the app's upstream port and static root and returns
// the app model used for proxy sync.
func (a *App) syncProxyForDomain(ctx context.Context, app *AppModel) error {
	return a.syncProxy(ctx, app)
}

// advanceDomain performs: verifying → DNS check → issuing → cert issue →
// proxy sync → active (or dns_error / issue_error). It returns a structured
// apiError (ND_E_NGINX_*) when the proxy config cannot be applied.
func (a *App) advanceDomain(ctx context.Context, app *AppModel, d *Domain) (*Domain, *apiError) {
	settings, _ := a.loadSettings(ctx)
	expectedIP := serverIPOf(settings)
	names := domainDNSNames(*d)
	prevStatus := d.Status
	d.LastCheckAt = nowISO()
	if d.Status == "unbound" || d.UnboundAt != "" {
		return d, nil
	}
	wasServing := d.Status == "active" || d.Status == "renewing"
	// Refresh certificate info from disk when available (到期读取).
	if d.CertPath != "" {
		if info, err := readCertInfo(d.CertPath); err == nil {
			d.CertExpiresAt = certExpiryISO(info.NotAfter)
			d.CertSerial = info.Serial
			if info.Issuer != "" {
				d.CertIssuer = info.Issuer
			}
		}
	}
	// Persist verifying state while DNS is being checked.
	if !wasServing {
		prevStatus := d.Status
		d.Status = "verifying"
		_ = a.updateDomain(ctx, d)
		_ = prevStatus
	}
	// DNS check: every required name (apex + www when enabled) must point to
	// the server IP. In fake tests the resolver comes from globalFakeDNS.
	resolver := a.dns
	if resolver == nil {
		resolver = newDNSResolver(a)
	}
	var allIPs []string
	missing := []string{}
	lookupErr := false
	for _, name := range names {
		ips, err := resolver.LookupHost(ctx, name)
		if err != nil || len(ips) == 0 {
			lookupErr = true
			missing = append(missing, name)
			continue
		}
		allIPs = append(allIPs, ips...)
		if expectedIP != "0.0.0.0" && expectedIP != "" {
			ok := false
			for _, ip := range ips {
				if ip == expectedIP {
					ok = true
					break
				}
			}
			if !ok {
				missing = append(missing, name)
			}
		}
	}
	d.ResolvedIPs = normalizeIPs(allIPs)
	if d.ResolvedIPs == nil {
		d.ResolvedIPs = []string{}
	}
	dnsOK := len(missing) == 0 && !lookupErr && len(names) > 0
	if !dnsOK {
		if wasServing {
			// Existing active cert keeps serving even if DNS flaps.
			d.DNSOK = false
			_ = a.updateDomain(ctx, d)
			a.emitDomain(ctx, d, app, "dns_error", "域名 "+d.Domain+" DNS 未就绪："+d.LastError)
			return d, nil
		}
		d.DNSOK = false
		d.Status = "dns_error"
		msg := dnsCheckFailureMessage(names, missing, d.ResolvedIPs, expectedIP)
		d.LastError = msg
		_ = a.updateDomain(ctx, d)
		a.emitDomain(ctx, d, app, "dns_error", "域名 "+d.Domain+" DNS 未就绪："+d.LastError)
		return d, nil
	}
	d.DNSOK = true

	// Determine whether a certificate is needed.
	certUsable := d.CertPath != "" && d.CertExpiresAt != ""
	needCert := false
	if certUsable {
		if exp, ok := parseISO(d.CertExpiresAt); !ok || !exp.After(time.Now().UTC()) {
			needCert = true
		}
	} else {
		needCert = true
	}
	if d.CertPath != "" && d.KeyPath != "" {
		if _, err := readCertInfo(d.CertPath); err != nil {
			needCert = true
		}
	} else {
		needCert = true
	}
	provider := a.cert
	if provider == nil {
		provider = newCertProvider(a)
	}
	req := CertRequest{Domains: names, AppID: app.ID, Slug: app.Slug}
	if needCert && settings != nil && settings.AutoHTTPS {
		d.Status = "issuing"
		_ = a.updateDomain(ctx, d)
		a.emitDomain(ctx, d, app, "issuing", "DNS 已就绪，正在为 "+d.Domain+" 签发证书")
		// Webroot: install the HTTP ACME challenge server block before asking
		// certbot to validate. Standalone certbot needs port 80 free, so the
		// domain block is written only after issuance.
		if provider.ChallengeMode() != "standalone" {
			if err := a.preIssueProxyConfig(ctx, app, d, settings); err != nil {
				d.Status = "issue_error"
				d.LastError = RedactString(err.Error())
				_ = a.updateDomain(ctx, d)
				a.emitCertFailure("issue", app, d, err)
				a.emitDomain(ctx, d, app, "issue_error", "证书签发失败："+d.LastError)
				return d, proxyErrorToAPI(err)
			}
		}
		res, err := provider.Issue(ctx, req)
		if err != nil {
			d.Status = "issue_error"
			d.LastError = RedactString(err.Error())
			_ = a.updateDomain(ctx, d)
			a.emitCertFailure("issue", app, d, err)
			a.emitDomain(ctx, d, app, "issue_error", "证书签发失败："+d.LastError)
			return d, nil
		}
		a.applyCertResult(d, res, names)
		d.LastError = ""
	} else if needCert && (settings == nil || !settings.AutoHTTPS) {
		// autoHttps disabled: keep pending until enabled, but DNS is ok.
		d.Status = "pending_dns"
		d.LastError = ""
		_ = a.updateDomain(ctx, d)
		return d, nil
	}

	// Persist the active domain (with cert paths) before syncing the proxy so
	// the renderer sees the fresh certificate.
	wasActive := d.Status == "active"
	d.Status = "active"
	d.LastError = ""
	_ = a.updateDomain(ctx, d)
	// Program proxy (temp route + domain vhost) before reporting success.
	if err := a.syncProxyForDomain(ctx, app); err != nil {
		d.Status = "issue_error"
		d.LastError = RedactString(err.Error())
		_ = a.updateDomain(ctx, d)
		a.emitCertFailure("proxy", app, d, err)
		return d, proxyErrorToAPI(err)
	}
	if !wasActive {
		a.emitDomain(ctx, d, app, "active", "域名 "+d.Domain+" HTTPS 已就绪（到期 "+d.CertExpiresAt+"）")
	}
	// Ensure primary domain flag.
	if !d.IsPrimary {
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
	if d.Status == "active" && prevStatus != "active" {
		a.event("domain.active", map[string]any{
			"appId": app.ID, "appName": app.Name, "domainId": d.ID, "domain": d.Domain,
			"status": "active", "httpsUrl": "https://" + d.Domain, "certExpiresAt": d.CertExpiresAt, "renewed": false,
		})
	}
	return d, nil
}

func dnsCheckFailureMessage(names, missing, resolved []string, expected string) string {
	if len(missing) > 0 {
		return "域名 " + strings.Join(missing, "、") + " 的解析 " + formatResolved(resolved) + " 未指向本服务器 IP " + expected
	}
	return "域名 " + strings.Join(names, "、") + " DNS 尚未就绪（期望 " + expected + "）"
}

func formatResolved(ips []string) string {
	if len(ips) == 0 {
		return "为空"
	}
	return "[" + strings.Join(ips, ",") + "]"
}

func (a *App) applyCertResult(d *Domain, res *CertResult, names []string) {
	if res == nil {
		return
	}
	d.CertPath = res.CertPath
	d.KeyPath = res.KeyPath
	d.CertExpiresAt = res.ExpiresAt
	d.CertSerial = res.Serial
	d.CertIssuer = res.Issuer
	if info, err := readCertInfo(res.CertPath); err == nil {
		d.CertExpiresAt = certExpiryISO(info.NotAfter)
		d.CertSerial = info.Serial
		if !res.SelfSigned && info.Issuer != "" {
			d.CertIssuer = info.Issuer
		} else if res.Issuer != "" {
			d.CertIssuer = res.Issuer
		}
		if len(info.DNSNames) > 0 {
			names = info.DNSNames
		}
	}
	_ = names
}

// preIssueProxyConfig writes the HTTP-only ACME challenge server block for the
// domain so certbot webroot validation can reach the challenge file.
func (a *App) preIssueProxyConfig(ctx context.Context, app *AppModel, d *Domain, settings *Settings) error {
	if a.px == nil {
		return nil
	}
	port := app.Port
	var staticRoot string
	if app.CurrentVersion > 0 {
		if rel, _ := a.getRelease(ctx, app.ID, app.CurrentVersion); rel != nil {
			root, apiErr := a.staticRootFor(app, rel)
			if apiErr != nil {
				return apiErr
			}
			staticRoot = root
		}
	}
	pre := *d
	pre.CertPath = ""
	pre.KeyPath = ""
	// Ensure the ACME webroot directory exists before nginx serves it.
	if a.acmeRoot() != "" {
		_ = os.MkdirAll(filepath.Join(a.acmeRoot(), ".well-known", "acme-challenge"), 0o755)
	}
	// The pre-issue config passes status "issuing" so the proxy renders only
	// the HTTP server block (ACM E + non-redirect response).
	pre.Status = "issuing"
	return a.px.SetDomain(ctx, app.ID, app.Slug, pre, port, staticRoot, false)
}

func (a *App) emitCertFailure(stage string, app *AppModel, d *Domain, err error) {
	kind := "deploy.cert.issue_failed"
	if stage == "renew" {
		kind = "deploy.cert.renew_failed"
	} else if stage == "proxy" {
		kind = "deploy.proxy.apply_failed"
	}
	a.event(kind, map[string]any{
		"appId": app.ID, "domain": d.Domain, "stage": stage, "error": RedactString(err.Error()),
		"expiresAt": d.CertExpiresAt, "status": d.Status,
	})
	a.audit(context.Background(), "system", "", app.ID, "cert_"+stage, RiskAuto, false,
		"证书/代理操作失败（"+stage+"）："+d.Domain+"："+RedactString(err.Error()),
		map[string]any{"domain": d.Domain, "stage": stage})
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
		// Remove just this domain's server block, keeping other domains of the app.
		if err := a.px.SetDomain(ctx, app.ID, app.Slug, *d, app.Port, "", true); err != nil {
			return proxyErrorToAPI(err)
		}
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

// RenewSummary is returned by the manual renewal trigger.
type RenewSummary struct {
	Checked int               `json:"checked"`
	Renewed []string          `json:"renewed"`
	Failed  []string          `json:"failed"`
	Skipped []string          `json:"skipped"`
	Errors  map[string]string `json:"errors,omitempty"`
}

// renewExpiringDomains renews certificates expiring within 30 days, reloads the
// proxy, and emits alert events on failure. When onlyDomain is non-empty only
// that domain is considered.
func (a *App) renewExpiringDomains(ctx context.Context) RenewSummary {
	return a.renewExpiringDomainsFiltered(ctx, "")
}

func (a *App) renewExpiringDomainsFiltered(ctx context.Context, onlyDomain string) RenewSummary {
	return a.renewExpiringDomainsInWindow(ctx, onlyDomain, time.Duration(certRenewWindowDays)*24*time.Hour)
}

// renewExpiringDomainsWithin renews certificates expiring within the given
// window (used by the ops cert_renew task with its configurable threshold).
func (a *App) renewExpiringDomainsWithin(ctx context.Context, window time.Duration) RenewSummary {
	return a.renewExpiringDomainsInWindow(ctx, "", window)
}

func (a *App) renewExpiringDomainsInWindow(ctx context.Context, onlyDomain string, window time.Duration) RenewSummary {
	summary := RenewSummary{Renewed: []string{}, Failed: []string{}, Skipped: []string{}, Errors: map[string]string{}}
	all, err := a.listAllActiveDomains(ctx)
	if err != nil {
		return summary
	}
	deadline := time.Now().UTC().Add(window)
	for i := range all {
		d := &all[i]
		if d.UnboundAt != "" || d.Status == "unbound" {
			continue
		}
		if onlyDomain != "" && !strings.EqualFold(onlyDomain, d.Domain) {
			continue
		}
		summary.Checked++
		if d.CertExpiresAt == "" {
			summary.Skipped = append(summary.Skipped, d.Domain)
			continue
		}
		exp, ok := parseISO(d.CertExpiresAt)
		if !ok || exp.After(deadline) {
			summary.Skipped = append(summary.Skipped, d.Domain)
			continue
		}
		if d.Status == "pending_dns" || d.Status == "dns_error" || d.Status == "verifying" {
			summary.Skipped = append(summary.Skipped, d.Domain)
			continue
		}
		app, apiErr := a.requireApp(ctx, d.AppID)
		if apiErr != nil {
			summary.Failed = append(summary.Failed, d.Domain)
			summary.Errors[d.Domain] = apiErr.Message
			continue
		}
		prevStatus := d.Status
		d.Status = "renewing"
		_ = a.updateDomain(ctx, d)
		provider := a.cert
		if provider == nil {
			provider = newCertProvider(a)
		}
		names := domainDNSNames(*d)
		res, rerr := provider.Renew(ctx, CertRequest{Domains: names, AppID: app.ID, Slug: app.Slug})
		if rerr != nil {
			d.Status = "issue_error"
			d.LastError = RedactString(rerr.Error())
			_ = a.updateDomain(ctx, d)
			summary.Failed = append(summary.Failed, d.Domain)
			summary.Errors[d.Domain] = d.LastError
			a.emitCertFailure("renew", app, d, rerr)
			a.emitDomain(ctx, d, app, "issue_error", "证书续期失败："+d.LastError)
			continue
		}
		oldSerial := d.CertSerial
		a.applyCertResult(d, res, names)
		d.Status = "active"
		d.LastError = ""
		_ = a.updateDomain(ctx, d)
		// Refresh proxy config + reload nginx so the new certificate is served.
		if err := a.syncProxyForDomain(ctx, app); err != nil {
			d.Status = "issue_error"
			d.LastError = RedactString(err.Error())
			_ = a.updateDomain(ctx, d)
			summary.Failed = append(summary.Failed, d.Domain)
			summary.Errors[d.Domain] = d.LastError
			a.emitCertFailure("renew", app, d, err)
			continue
		}
		if a.px != nil {
			if err := a.px.Reload(ctx); err != nil {
				d.Status = "issue_error"
				d.LastError = RedactString(err.Error())
				_ = a.updateDomain(ctx, d)
				summary.Failed = append(summary.Failed, d.Domain)
				summary.Errors[d.Domain] = d.LastError
				a.emitCertFailure("renew", app, d, err)
				continue
			}
		}
		summary.Renewed = append(summary.Renewed, d.Domain)
		a.emitDomain(ctx, d, app, "active", "域名 "+d.Domain+" 证书已续期（到期 "+d.CertExpiresAt+"）")
		a.event("deploy.cert.renewed", map[string]any{
			"appId": app.ID, "domain": d.Domain, "expiresAt": d.CertExpiresAt,
			"previousSerial": oldSerial, "serial": d.CertSerial, "previousStatus": prevStatus,
		})
		a.event("domain.active", map[string]any{
			"appId": d.AppID, "domainId": d.ID, "domain": d.Domain, "status": "active",
			"httpsUrl": "https://" + d.Domain, "certExpiresAt": d.CertExpiresAt, "renewed": true,
		})
		a.audit(ctx, "system", "", app.ID, "renew_cert", RiskAuto, true,
			"续期证书 "+d.Domain+"（到期 "+d.CertExpiresAt+"）",
			map[string]any{"domain": d.Domain, "expiresAt": d.CertExpiresAt, "serial": d.CertSerial})
	}
	return summary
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

var _ = errors.Is
