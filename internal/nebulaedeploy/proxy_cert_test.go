package nebulaedeploy

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
	"github.com/nebula-console/nebula/internal/plugins/builtin"
	_ "modernc.org/sqlite"
)

/* ---------------- test helpers ---------------- */

type testDB struct {
	*sql.DB
	gen uint64
}

func (t *testDB) Generation() uint64 { return t.gen }

type eventRecorder struct {
	mu     sync.Mutex
	events []map[string]any
}

func (e *eventRecorder) Add(kind string, payload any) {
	e.mu.Lock()
	defer e.mu.Unlock()
	p, _ := payload.(map[string]any)
	e.events = append(e.events, map[string]any{"kind": kind, "payload": p})
}

func (e *eventRecorder) Has(kind string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, ev := range e.events {
		if ev["kind"] == kind {
			return true
		}
	}
	return false
}

func newTestApp(t *testing.T) (*App, *eventRecorder) {
	t.Helper()
	t.Setenv("NEBULA_DEPLOY_CERT_FAKE_FAIL", "")
	t.Setenv("NEBULA_DEPLOY_SERVER_IP", "")
	t.Setenv("NEBULA_DEPLOY_PROXY_REAL", "")
	t.Setenv("NEBULA_DEPLOY_NGINX_PREFIX", "")
	t.Setenv("NEBULA_DEPLOY_NGINX_MAIN_CONF", "")
	dbPath := filepath.Join(t.TempDir(), "test.db")
	sqldb, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	sqldb.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqldb.Close() })
	rec := &eventRecorder{}
	a := &App{
		db:          &testDB{DB: sqldb},
		root:        t.TempDir(),
		runtimeMode: "fake",
		fake:        true,
		appLocks:    map[string]*sync.Mutex{},
		rl:          map[string][]time.Time{},
		deps:        builtin.Deps{Events: rec.Add},
	}
	ctx := context.Background()
	if err := a.ensureSchema(ctx); err != nil {
		t.Fatalf("ensureSchema: %v", err)
	}
	if _, err := a.serverIdentity(ctx); err != nil {
		t.Fatalf("serverIdentity: %v", err)
	}
	a.settings = &Settings{
		ServerIP: "203.0.113.10", AutoHTTPS: true, ProxyPort: 30080, DNSCheckMode: "fake",
		DNSOnline: true, SnapshotRetentionCount: 5, BackupRetentionDays: 7, ConfirmTTLMinutes: 30,
	}
	a.px = newFakeProxy()
	a.cert = &fakeCertProvider{app: a}
	a.dns = newFakeDNSResolver()
	return a, rec
}

func insertTestApp(t *testing.T, a *App, slug string) *AppModel {
	t.Helper()
	now := nowISO()
	m := &AppModel{
		ID: newID("app"), ProjectID: newID("prj"), User: "admin", Name: slug, Slug: slug,
		Environment: "prod", Stack: "static", Status: "running", CurrentVersion: 1, Port: 21234,
		Runtime: "fake", Quota: AppQuota{MemoryMb: 512, CPU: 1, DiskMb: 2048}, CreatedAt: now, UpdatedAt: now,
	}
	if err := a.insertApp(context.Background(), m); err != nil {
		t.Fatalf("insertApp: %v", err)
	}
	return m
}

func setDomainCertExpiry(t *testing.T, a *App, domain string, exp time.Time) {
	t.Helper()
	d, err := a.getDomainByName(context.Background(), domain)
	if err != nil || d == nil {
		t.Fatalf("getDomainByName(%s): %v %v", domain, d, err)
	}
	d.CertExpiresAt = certExpiryISO(exp)
	if err := a.updateDomain(context.Background(), d); err != nil {
		t.Fatalf("updateDomain: %v", err)
	}
}

/* ---------------- proxy config rendering ---------------- */

func TestRenderNginxTempGateway(t *testing.T) {
	opts := nginxOpts{HTTPPort: 18080, HTTPSPort: 18443, TempPort: 18081, ACMERoot: "/acme", ConfDir: "/conf"}
	out := renderNginxTempGateway([]NGINXTempRoute{
		{AppID: "app_1", Slug: "node-app", UpstreamPort: 21001},
		{AppID: "app_2", Slug: "static-app", StaticRoot: "/var/lib/nebula/users/admin/apps/static-app/releases/v1/artifacts/dist"},
	}, opts)
	for _, want := range []string{
		"listen 18081;", "server_name _;",
		"location = /__nd/node-app {", "return 301 /__nd/node-app/;",
		"location /__nd/node-app/ {", "proxy_pass http://127.0.0.1:21001/;",
		"proxy_http_version 1.1;", "proxy_set_header Upgrade $http_upgrade;",
		"proxy_set_header Connection $nebula_deploy_connection_upgrade;",
		"proxy_buffering off;", "proxy_set_header X-Forwarded-Proto $scheme;",
		"location /__nd/static-app/ {",
		"alias /var/lib/nebula/users/admin/apps/static-app/releases/v1/artifacts/dist/;",
		"try_files $uri $uri/ /__nd/static-app/index.html;", "gzip on;", "gzip_types text/plain",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("temp gateway missing %q\n%s", want, out)
		}
	}
	if !strings.Contains(renderNginxCommon(), "map $http_upgrade $nebula_deploy_connection_upgrade") {
		t.Errorf("common map missing")
	}
}

func TestRenderNginxSiteMultiDomainWWW(t *testing.T) {
	opts := nginxOpts{HTTPPort: 18080, HTTPSPort: 18443, ACMERoot: "/var/www/nebula-deploy-acme"}
	d1 := Domain{Domain: "example.com", WWW: true, Status: "active", CertPath: "/certs/example/fullchain.pem", KeyPath: "/certs/example/privkey.pem", CertExpiresAt: "2027-01-01T00:00:00.000Z"}
	d2 := Domain{Domain: "other.example.org", Status: "active", CertPath: "/certs/other/fullchain.pem", KeyPath: "/certs/other/privkey.pem"}
	out := renderNginxSite("my-app", "app_abc", []Domain{d1, d2}, 21001, "", opts)
	for _, want := range []string{
		"listen 18080;", "listen 18443 ssl http2;",
		"server_name example.com www.example.com;",
		"server_name other.example.org;",
		"ssl_certificate /certs/example/fullchain.pem;", "ssl_certificate_key /certs/example/privkey.pem;",
		"ssl_certificate /certs/other/fullchain.pem;",
		"location ^~ /.well-known/acme-challenge/ {", "root /var/www/nebula-deploy-acme;",
		"return 301 https://$host$request_uri;",
		"proxy_pass http://127.0.0.1:21001;", "proxy_set_header Upgrade $http_upgrade;",
		"proxy_set_header Connection $nebula_deploy_connection_upgrade;", "proxy_buffering off;",
		"proxy_set_header X-Forwarded-Proto https;", "gzip on;",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("site config missing %q\n%s", want, out)
		}
	}
	// Static root variant.
	st := renderNginxSite("static-app", "app_s", []Domain{d2}, 0, "/rel/v1/artifacts/dist", opts)
	if !strings.Contains(st, "root /rel/v1/artifacts/dist;") || !strings.Contains(st, "try_files $uri $uri/ /index.html;") {
		t.Errorf("static site config wrong:\n%s", st)
	}
	// Issuing (no cert) renders HTTP ACME + 503, no ssl block.
	iss := renderNginxSite("my-app", "app_abc", []Domain{{Domain: "pending.example.com", Status: "issuing"}}, 21001, "", opts)
	if strings.Contains(iss, "ssl_certificate") || !strings.Contains(iss, "acme-challenge") || !strings.Contains(iss, "return 503") {
		t.Errorf("pre-issue config wrong:\n%s", iss)
	}
	if names := domainDNSNames(Domain{Domain: "www.example.com", WWW: true}); len(names) != 1 || names[0] != "www.example.com" {
		t.Errorf("www.* domain must not double-prefix: %v", names)
	}
}

/* ---------------- nginx apply / rollback / start ---------------- */

type fakeNginxRunner struct {
	mu         sync.Mutex
	calls      [][]string
	testFail   bool
	reloadFail bool
	startFail  bool
	testOut    string
}

func (r *fakeNginxRunner) run(ctx context.Context, args []string, stdin []byte) (string, int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = append(r.calls, append([]string(nil), args...))
	joined := strings.Join(args, " ")
	switch {
	case strings.HasSuffix(joined, "-t"):
		if r.testFail {
			msg := r.testOut
			if msg == "" {
				msg = "nginx: [emerg] unknown directive \"broken\" in /conf/broken.conf:1"
			}
			return msg, 1, errors.New("exit status 1")
		}
		return "nginx: configuration file test is successful", 0, nil
	case strings.Contains(joined, "-s reload"):
		if r.reloadFail {
			return "nginx: [error] invalid PID number \"\" in \"/run/nginx.pid\"", 1, errors.New("exit status 1")
		}
		return "", 0, nil
	default:
		if r.startFail {
			return "nginx: [emerg] bind() to 0.0.0.0:80 failed (98: Address already in use)", 1, errors.New("exit status 1")
		}
		return "", 0, nil
	}
}

func newTestNginxProxy(t *testing.T, runner *fakeNginxRunner) (*nginxProxy, string) {
	t.Helper()
	a, _ := newTestApp(t)
	confDir := t.TempDir()
	acme := t.TempDir()
	t.Setenv("NEBULA_DEPLOY_NGINX_CONF_DIR", confDir)
	t.Setenv("NEBULA_DEPLOY_ACME_ROOT", acme)
	t.Setenv("NEBULA_DEPLOY_NGINX_PREFIX", t.TempDir())
	t.Setenv("NEBULA_DEPLOY_NGINX_MAIN_CONF", filepath.Join(confDir, "main.conf"))
	t.Setenv("NEBULA_DEPLOY_NGINX_HTTP_PORT", "18080")
	t.Setenv("NEBULA_DEPLOY_NGINX_HTTPS_PORT", "18443")
	p := newNginxProxy(a)
	p.run = runner.run
	return p, confDir
}

func TestNginxTestFailureRollsBackAndStructuredError(t *testing.T) {
	runner := &fakeNginxRunner{testFail: true}
	p, confDir := newTestNginxProxy(t, runner)
	ctx := context.Background()
	sitePath := filepath.Join(confDir, "nebula-deploy-my-app.conf")
	if err := os.WriteFile(sitePath, []byte("old-config"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Seed existing internal state with the previous domain.
	p.sites["app_1"] = &nginxSiteState{AppID: "app_1", Slug: "my-app", UpstreamPort: 21001,
		Domains: map[string]Domain{"old.example.com": {Domain: "old.example.com", Status: "active", CertPath: "/c/new.pem", KeyPath: "/c/new.key"}}}
	d := Domain{Domain: "new.example.com", Status: "active", CertPath: "/c/new.pem", KeyPath: "/c/new.key"}
	err := p.SetDomain(ctx, "app_1", "my-app", d, 21001, "", false)
	if err == nil {
		t.Fatal("expected nginx -t failure")
	}
	var pe *ProxyError
	if !errors.As(err, &pe) {
		t.Fatalf("expected *ProxyError, got %T %v", err, err)
	}
	if pe.Code != "ND_E_NGINX_TEST" || pe.Stage != "nginx_test" || pe.ExitCode != 1 || !pe.RolledBack || pe.Stderr == "" {
		t.Errorf("unexpected structured error: %+v", pe)
	}
	// The pre-existing config must be restored and no new domain persisted.
	if got, _ := os.ReadFile(sitePath); string(got) != "old-config" {
		t.Errorf("config was not rolled back on disk: %q", string(got))
	}
	if _, ok := p.sites["app_1"].Domains["new.example.com"]; ok {
		t.Errorf("internal state must not commit failed domain")
	}
	// No temp files left behind.
	entries, _ := os.ReadDir(confDir)
	for _, e := range entries {
		if strings.Contains(e.Name(), ".tmp") || strings.Contains(e.Name(), "nebula-deploy-00-common.conf") {
			t.Errorf("unexpected leftover file after failed apply: %s", e.Name())
		}
	}
	// API error is structured too.
	apiErr := proxyErrorToAPI(err)
	if apiErr == nil || apiErr.Status != 502 || apiErr.Code != "ND_E_NGINX_TEST" || apiErr.Details["stderr"] == "" || apiErr.Details["rolledBack"] != true {
		t.Errorf("unexpected api error: %+v", apiErr)
	}
	// Test args include -t.
	foundTest := false
	for _, c := range runner.calls {
		if strings.Join(c, " ") == "-c "+filepath.Join(confDir, "main.conf")+" -p "+os.Getenv("NEBULA_DEPLOY_NGINX_PREFIX")+" -t" {
			foundTest = true
		}
	}
	if !foundTest {
		t.Errorf("expected nginx -t invocation with -c/-p, got %v", runner.calls)
	}
}

func TestNginxReloadFailureRollsBack(t *testing.T) {
	runner := &fakeNginxRunner{reloadFail: true, startFail: true}
	p, confDir := newTestNginxProxy(t, runner)
	ctx := context.Background()
	sitePath := filepath.Join(confDir, "nebula-deploy-my-app.conf")
	if err := os.WriteFile(sitePath, []byte("old-config"), 0o644); err != nil {
		t.Fatal(err)
	}
	d := Domain{Domain: "new.example.com", Status: "active", CertPath: "/c/x.pem", KeyPath: "/c/x.key"}
	err := p.SetDomain(ctx, "app_1", "my-app", d, 21001, "", false)
	var pe *ProxyError
	if !errors.As(err, &pe) || pe.Code != "ND_E_NGINX_RELOAD" || !pe.RolledBack {
		t.Fatalf("expected ND_E_NGINX_RELOAD, got %T %v", err, err)
	}
	if got, _ := os.ReadFile(sitePath); string(got) != "old-config" {
		t.Errorf("config not rolled back on reload failure: %q", string(got))
	}
}

func TestNginxFirstStartAndSetRoutes(t *testing.T) {
	runner := &fakeNginxRunner{reloadFail: true}
	p, confDir := newTestNginxProxy(t, runner)
	ctx := context.Background()
	if err := p.SetAppRoute(ctx, "app_1", "my-app", 21001, ""); err != nil {
		t.Fatalf("SetAppRoute first start failed: %v", err)
	}
	// Reload failed (not running) → start invoked without -s reload.
	started := false
	for _, c := range runner.calls {
		if !strings.Contains(strings.Join(c, " "), "-s") && !strings.HasSuffix(strings.Join(c, " "), " -t") {
			started = true
		}
	}
	if !started {
		t.Errorf("expected nginx first start invocation, calls=%v", runner.calls)
	}
	for _, name := range []string{"nebula-deploy-00-common.conf", "nebula-deploy-00-temp.conf"} {
		if _, err := os.Stat(filepath.Join(confDir, name)); err != nil {
			t.Errorf("expected %s written: %v", name, err)
		}
	}
	temp, _ := os.ReadFile(filepath.Join(confDir, "nebula-deploy-00-temp.conf"))
	if !strings.Contains(string(temp), "proxy_pass http://127.0.0.1:21001/;") {
		t.Errorf("temp route missing upstream: %s", temp)
	}
	// Add domain, then unbind only one of two domains: other remains.
	if err := p.SetDomain(ctx, "app_1", "my-app", Domain{Domain: "a.example.com", Status: "active", CertPath: "/c/a.pem", KeyPath: "/c/a.key"}, 21001, "", false); err != nil {
		t.Fatalf("SetDomain a: %v", err)
	}
	if err := p.SetDomain(ctx, "app_1", "my-app", Domain{Domain: "b.example.com", Status: "active", CertPath: "/c/b.pem", KeyPath: "/c/b.key"}, 21001, "", false); err != nil {
		t.Fatalf("SetDomain b: %v", err)
	}
	if err := p.SetDomain(ctx, "app_1", "my-app", Domain{Domain: "a.example.com"}, 21001, "", true); err != nil {
		t.Fatalf("cleanup a: %v", err)
	}
	site, _ := os.ReadFile(filepath.Join(confDir, "nebula-deploy-my-app.conf"))
	if strings.Contains(string(site), "a.example.com") || !strings.Contains(string(site), "b.example.com") {
		t.Errorf("cleanup should remove only a.example.com:\n%s", site)
	}
	// RemoveApp cleans up both files and temp route.
	if err := p.RemoveApp(ctx, "app_1", "my-app"); err != nil {
		t.Fatalf("RemoveApp: %v", err)
	}
	for _, name := range []string{"nebula-deploy-my-app.conf", "nebula-deploy-00-temp.conf"} {
		if _, err := os.Stat(filepath.Join(confDir, name)); !os.IsNotExist(err) {
			t.Errorf("%s should be removed after RemoveApp", name)
		}
	}
}

/* ---------------- domain state machine / DNS / cert ---------------- */

type probeDNS struct {
	app      *App
	ips      map[string][]string
	lookups  []string
	statuses []string
}

func (p *probeDNS) LookupHost(ctx context.Context, domain string) ([]string, error) {
	p.lookups = append(p.lookups, domain)
	if d, err := p.app.getDomainByName(ctx, domain); err == nil && d != nil {
		p.statuses = append(p.statuses, d.Status)
	}
	if ips, ok := p.ips[domain]; ok {
		return ips, nil
	}
	return nil, fmt.Errorf("no such host %s", domain)
}

type probeCert struct {
	app       *App
	statuses  []string
	failRenew bool
	renewed   int
	lastReq   CertRequest
}

func (p *probeCert) Name() string          { return "probe" }
func (p *probeCert) ChallengeMode() string { return "webroot" }
func (p *probeCert) Issue(ctx context.Context, req CertRequest) (*CertResult, error) {
	if d, err := p.app.getDomainByName(ctx, req.Domains[0]); err == nil && d != nil {
		p.statuses = append(p.statuses, d.Status)
	}
	return (&fakeCertProvider{app: p.app}).Issue(ctx, req)
}
func (p *probeCert) Renew(ctx context.Context, req CertRequest) (*CertResult, error) {
	p.renewed++
	p.lastReq = req
	if p.failRenew {
		return nil, errors.New("certbot 续期失败：模拟 ACME 验证失败")
	}
	return (&fakeCertProvider{app: p.app}).Issue(ctx, req)
}

func TestDomainStateMachineWWWAndCert(t *testing.T) {
	app, _ := newTestApp(t)
	ctx := context.Background()
	m := insertTestApp(t, app, "www-app")
	d, apiErr := app.executeBindDomain(ctx, m, "example.com", true)
	if apiErr != nil {
		t.Fatalf("bind: %v", apiErr)
	}
	if !d.WWW || d.Status != "pending_dns" {
		t.Fatalf("expected pending_dns www=true, got %+v", d)
	}
	names := domainDNSNames(*d)
	if len(names) != 2 || names[0] != "example.com" || names[1] != "www.example.com" {
		t.Fatalf("www dns names wrong: %v", names)
	}
	dns := &probeDNS{app: app, ips: map[string][]string{"example.com": {"203.0.113.10"}}}
	app.dns = dns
	cert := &probeCert{app: app}
	app.cert = cert

	// Apex resolves but www does not → dns_error, and status was "verifying" during lookup.
	d, apiErr = app.advanceDomain(ctx, m, d)
	if apiErr != nil {
		t.Fatalf("advance dns error: %v", apiErr)
	}
	if d.Status != "dns_error" || d.DNSOK {
		t.Fatalf("expected dns_error when www missing, got %+v", d)
	}
	if !strings.Contains(d.LastError, "www.example.com") {
		t.Errorf("error should mention missing www: %s", d.LastError)
	}
	if len(dns.statuses) == 0 || dns.statuses[0] != "verifying" {
		t.Errorf("expected verifying transition during DNS lookup, got %v", dns.statuses)
	}
	view := domainAgentView(d, app.settings)
	hint, _ := view["hint"].(string)
	if !strings.Contains(hint, "www.example.com") || !strings.Contains(hint, "203.0.113.10") {
		t.Errorf("dns_error hint inaccurate: %s", hint)
	}

	// Both names resolve → issuing (observed by cert provider) → active.
	dns.ips["www.example.com"] = []string{"203.0.113.10"}
	d, apiErr = app.advanceDomain(ctx, m, d)
	if apiErr != nil {
		t.Fatalf("advance issue: %v", apiErr)
	}
	if d.Status != "active" || !d.DNSOK || d.CertPath == "" || d.CertExpiresAt == "" || d.CertSerial == "" {
		t.Fatalf("expected active with cert info, got %+v", d)
	}
	if len(cert.statuses) == 0 || cert.statuses[0] != "issuing" {
		t.Errorf("expected issuing transition during cert issue, got %v", cert.statuses)
	}
	if d.CertIssuer != "nebula-deploy-fake" {
		t.Errorf("unexpected fake issuer: %q", d.CertIssuer)
	}
	info, err := readCertInfo(d.CertPath)
	if err != nil {
		t.Fatalf("readCertInfo: %v", err)
	}
	if len(info.DNSNames) != 2 || info.DNSNames[0] != "example.com" || info.DNSNames[1] != "www.example.com" {
		t.Errorf("cert SAN should include apex+www: %v", info.DNSNames)
	}
	if certExpiryISO(info.NotAfter) != d.CertExpiresAt {
		t.Errorf("stored expiry %s != cert file %s", d.CertExpiresAt, certExpiryISO(info.NotAfter))
	}
	// Fake proxy received domain route with both DNS names and cert paths.
	fp := app.px.(*fakeProxy)
	fp.mu.Lock()
	route, ok := fp.domains["example.com"]
	fp.mu.Unlock()
	if !ok || !route.WWW || len(route.DNSNames) != 2 || route.CertFile != d.CertPath {
		t.Errorf("fake proxy route wrong: %+v ok=%v", route, ok)
	}

	// Expiry refresh from disk: corrupt DB expiry/serial, re-check active domain.
	d2, _ := app.getDomainByName(ctx, "example.com")
	d2.CertExpiresAt = "2000-01-01T00:00:00.000Z"
	d2.CertSerial = ""
	_ = app.updateDomain(ctx, d2)
	d2, apiErr = app.advanceDomain(ctx, m, d2)
	if apiErr != nil {
		t.Fatalf("recheck: %v", apiErr)
	}
	if d2.Status != "active" || d2.CertExpiresAt == "2000-01-01T00:00:00.000Z" || d2.CertSerial == "" {
		t.Errorf("recheck should refresh cert expiry from file: %+v", d2)
	}

	// www alias collision on another app is rejected, as is direct duplicate binding.
	other := insertTestApp(t, app, "other-app")
	if _, apiErr := app.executeBindDomain(ctx, other, "www.example.com", false); apiErr == nil || apiErr.Code != "ND_E_DOMAIN_IN_USE" {
		t.Errorf("expected www alias conflict, got %v", apiErr)
	}
	if _, apiErr := app.executeBindDomain(ctx, other, "example.com", false); apiErr == nil || apiErr.Code != "ND_E_DOMAIN_IN_USE" {
		t.Errorf("expected apex domain conflict, got %v", apiErr)
	}
}

func TestRealDNSResolverLocalhost(t *testing.T) {
	ips, err := realDNSResolver{Timeout: 2 * time.Second}.LookupHost(context.Background(), "localhost")
	if err != nil {
		t.Fatalf("real resolver localhost failed: %v", err)
	}
	found := false
	for _, ip := range ips {
		if ip == "127.0.0.1" || ip == "::1" {
			found = true
		}
	}
	if !found {
		t.Errorf("localhost should resolve to loopback, got %v", ips)
	}
}

func TestDetectServerIPConfigurable(t *testing.T) {
	orig := detectServerIPFn
	defer func() { detectServerIPFn = orig }()
	detectServerIPFn = func() string { return "198.51.100.7" }
	t.Setenv("NEBULA_DEPLOY_SERVER_IP", "")
	t.Setenv("NEBULA_DEPLOY_RUNTIME", "fake")
	t.Setenv("NEBULA_DEPLOY_DNS_FAKE", "1")
	s := defaultSettings()
	if s.ServerIP != "198.51.100.7" {
		t.Errorf("defaultSettings should auto-detect IP, got %q", s.ServerIP)
	}
	if s.DNSCheckMode != "fake" {
		t.Errorf("fake runtime should default DNS mode fake, got %q", s.DNSCheckMode)
	}
	// Real detection returns a parseable non-empty value.
	detectServerIPFn = orig
	if ip := detectServerIP(); ip == "" || netParseIP(ip) == nil {
		t.Errorf("detectServerIP returned invalid IP %q", ip)
	}
}

/* ---------------- renewal ---------------- */

type reloadCountingProxy struct {
	Proxy
	mu      sync.Mutex
	reloads int
}

func (p *reloadCountingProxy) Reload(ctx context.Context) error {
	p.mu.Lock()
	p.reloads++
	p.mu.Unlock()
	return p.Proxy.Reload(ctx)
}

func TestRenewExpiringDomainsSuccessAndFailure(t *testing.T) {
	app, rec := newTestApp(t)
	ctx := context.Background()
	m := insertTestApp(t, app, "renew-app")
	d, apiErr := app.executeBindDomain(ctx, m, "renew.example.com", true)
	if apiErr != nil {
		t.Fatalf("bind: %v", apiErr)
	}
	app.dns.(*fakeDNSResolver).Set("renew.example.com", []string{"203.0.113.10"})
	app.dns.(*fakeDNSResolver).Set("www.renew.example.com", []string{"203.0.113.10"})
	d, apiErr = app.advanceDomain(ctx, m, d)
	if apiErr != nil || d.Status != "active" {
		t.Fatalf("activate: %v %+v", apiErr, d)
	}
	oldSerial := d.CertSerial
	rc := &reloadCountingProxy{Proxy: app.px}
	app.px = rc
	provider := &probeCert{app: app}
	app.cert = provider
	// Make cert expire within 30 days.
	setDomainCertExpiry(t, app, "renew.example.com", time.Now().UTC().Add(10*24*time.Hour))
	// Add a second domain not due for renewal.
	d2, _ := app.executeBindDomain(ctx, m, "far.example.com", false)
	app.dns.(*fakeDNSResolver).Set("far.example.com", []string{"203.0.113.10"})
	d2, _ = app.advanceDomain(ctx, m, d2)
	setDomainCertExpiry(t, app, "far.example.com", time.Now().UTC().Add(60*24*time.Hour))
	farExp, _ := app.getDomainByName(ctx, "far.example.com")

	summary := app.renewExpiringDomains(ctx)
	if len(summary.Renewed) != 1 || summary.Renewed[0] != "renew.example.com" {
		t.Fatalf("expected only renew.example.com renewed, got %+v", summary)
	}
	if len(summary.Skipped) != 1 || summary.Skipped[0] != "far.example.com" {
		t.Errorf("far.example.com should be skipped, got %+v", summary)
	}
	if provider.renewed != 1 || len(provider.lastReq.Domains) != 2 || provider.lastReq.Domains[1] != "www.renew.example.com" {
		t.Errorf("renew request should cover apex+www: %+v calls=%d", provider.lastReq, provider.renewed)
	}
	rd, _ := app.getDomainByName(ctx, "renew.example.com")
	if rd.Status != "active" || rd.CertExpiresAt == "" {
		t.Fatalf("renewed domain should be active: %+v", rd)
	}
	if exp, _ := parseISO(rd.CertExpiresAt); !exp.After(time.Now().UTC().Add(60 * 24 * time.Hour)) {
		t.Errorf("cert expiry should be renewed ~90d, got %s", rd.CertExpiresAt)
	}
	if rd.CertSerial == oldSerial {
		t.Errorf("renew should produce a new serial")
	}
	if rc.reloads < 1 {
		t.Errorf("nginx reload not called after renewal")
	}
	if !rec.Has("deploy.cert.renewed") {
		t.Errorf("expected deploy.cert.renewed event, got %+v", rec.events)
	}
	farAfter, _ := app.getDomainByName(ctx, "far.example.com")
	if farAfter.CertExpiresAt != farExp.CertExpiresAt {
		t.Errorf("far.example.com should not be renewed")
	}
	audit, _ := app.listAudit(ctx, 50)
	foundRenewAudit := false
	for _, row := range audit {
		if row.Action == "renew_cert" && row.OK {
			foundRenewAudit = true
		}
	}
	if !foundRenewAudit {
		t.Errorf("expected successful renew_cert audit row")
	}

	// Failure path: status → renewing → issue_error, alert event + failed audit.
	failRec := rec
	provider2 := &probeCert{app: app, failRenew: true}
	app.cert = provider2
	reloadsBefore := rc.reloads
	setDomainCertExpiry(t, app, "renew.example.com", time.Now().UTC().Add(5*24*time.Hour))
	summary2 := app.renewExpiringDomains(ctx)
	if len(summary2.Failed) != 1 || summary2.Failed[0] != "renew.example.com" {
		t.Fatalf("expected failure summary, got %+v", summary2)
	}
	fd, _ := app.getDomainByName(ctx, "renew.example.com")
	if fd.Status != "issue_error" || !strings.Contains(fd.LastError, "模拟 ACME") {
		t.Errorf("failed renewal should mark issue_error with error: %+v", fd)
	}
	if !failRec.Has("deploy.cert.renew_failed") {
		t.Errorf("expected deploy.cert.renew_failed alert event, got %+v", failRec.events)
	}
	if rc.reloads != reloadsBefore {
		t.Errorf("reload should not happen on failed renewal")
	}
	audit, _ = app.listAudit(ctx, 50)
	foundFail := false
	for _, row := range audit {
		if row.Action == "cert_renew" && !row.OK {
			foundFail = true
		}
	}
	if !foundFail {
		t.Errorf("expected failed cert_renew audit row")
	}
	// Events ring buffer exposes alert event through API helper.
	events := app.recentEventsSnapshot(10)
	sawAlert := false
	for _, ev := range events {
		if ev["kind"] == "deploy.cert.renew_failed" {
			sawAlert = true
		}
	}
	if !sawAlert {
		t.Errorf("recentEventsSnapshot missing renew_failed: %+v", events)
	}
}

/* ---------------- certbot command construction & fake certbot invocation ---------------- */

func TestCertbotCommandArgs(t *testing.T) {
	app, _ := newTestApp(t)
	acme := t.TempDir()
	t.Setenv("NEBULA_DEPLOY_ACME_ROOT", acme)
	t.Setenv("NEBULA_DEPLOY_CERTBOT_CONFIG_DIR", filepath.Join(t.TempDir(), "etc-letsencrypt"))
	t.Setenv("NEBULA_DEPLOY_CERTBOT_WORK_DIR", filepath.Join(t.TempDir(), "work"))
	t.Setenv("NEBULA_DEPLOY_CERTBOT_LOGS_DIR", filepath.Join(t.TempDir(), "logs"))
	t.Setenv("NEBULA_DEPLOY_CERTBOT_MODE", "")
	t.Setenv("NEBULA_DEPLOY_CERTBOT_TEST", "")
	cfg := app.certbotConfigForEnv()
	if cfg.Mode != "webroot" || cfg.Webroot != acme || cfg.Sudo {
		t.Fatalf("unexpected default cfg: %+v", cfg)
	}
	args := buildCertbotIssueArgs(cfg, []string{"Example.com", "www.example.com"}, "ops@example.com")
	joined := strings.Join(args, " ")
	for _, want := range []string{
		"certonly --non-interactive --agree-tos --force-renewal",
		"--cert-name example.com", "--email ops@example.com",
		"--webroot --webroot-path " + acme + " -w " + acme,
		"-d example.com -d www.example.com",
		"--config-dir " + cfg.ConfigDir, "--work-dir " + cfg.WorkDir, "--logs-dir " + cfg.LogsDir,
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("webroot args missing %q: %s", want, joined)
		}
	}
	if strings.Contains(joined, "--test-cert") || strings.Contains(joined, "--standalone") {
		t.Errorf("unexpected flags in default args: %s", joined)
	}
	// No email → register-unsafely-without-email.
	noMail := strings.Join(buildCertbotIssueArgs(cfg, []string{"example.com"}, ""), " ")
	if !strings.Contains(noMail, "--register-unsafely-without-email") || strings.Contains(noMail, "--email") {
		t.Errorf("no-email args wrong: %s", noMail)
	}
	// Standalone + test-cert + http-01-port.
	t.Setenv("NEBULA_DEPLOY_CERTBOT_MODE", "standalone")
	t.Setenv("NEBULA_DEPLOY_CERTBOT_TEST", "1")
	t.Setenv("NEBULA_DEPLOY_CERTBOT_HTTP_PORT", "18080")
	cfg2 := app.certbotConfigForEnv()
	if cfg2.Mode != "standalone" || !cfg2.TestCert || cfg2.HTTPPort != "18080" {
		t.Fatalf("standalone cfg wrong: %+v", cfg2)
	}
	sa := strings.Join(buildCertbotIssueArgs(cfg2, []string{"example.com"}, "a@b.co"), " ")
	for _, want := range []string{"--standalone", "--preferred-challenges http-01", "--http-01-port 18080", "--test-cert", "--email a@b.co"} {
		if !strings.Contains(sa, want) {
			t.Errorf("standalone args missing %q: %s", want, sa)
		}
	}
	if strings.Contains(sa, "--webroot") {
		t.Errorf("standalone args should not include webroot: %s", sa)
	}
	renew := strings.Join(buildCertbotRenewArgs(cfg2, "example.com"), " ")
	for _, want := range []string{"renew --non-interactive --cert-name example.com", "--test-cert", "--config-dir " + cfg2.ConfigDir} {
		if !strings.Contains(renew, want) {
			t.Errorf("renew args missing %q: %s", want, renew)
		}
	}
	if strings.Contains(renew, "-d ") {
		t.Errorf("renew should target cert-name, not -d: %s", renew)
	}
}

func TestCertbotProviderInvocationAndDiskRead(t *testing.T) {
	app, _ := newTestApp(t)
	tmp := t.TempDir()
	logFile := filepath.Join(tmp, "certbot-args.log")
	bin := filepath.Join(tmp, "certbot-fake")
	script := "#!/bin/sh\necho \"$@\" >> " + logFile + "\nexit 0\n"
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	cfgDir := filepath.Join(tmp, "letsencrypt")
	t.Setenv("NEBULA_DEPLOY_CERTBOT_BIN", bin)
	t.Setenv("NEBULA_DEPLOY_CERTBOT_CONFIG_DIR", cfgDir)
	t.Setenv("NEBULA_DEPLOY_CERTBOT_WORK_DIR", filepath.Join(tmp, "work"))
	t.Setenv("NEBULA_DEPLOY_CERTBOT_LOGS_DIR", filepath.Join(tmp, "logs"))
	t.Setenv("NEBULA_DEPLOY_CERTBOT_MODE", "webroot")
	t.Setenv("NEBULA_DEPLOY_ACME_ROOT", filepath.Join(tmp, "acme"))
	provider := &certbotProvider{app: app}
	res, err := provider.Issue(context.Background(), CertRequest{Domains: []string{"cli.example.com", "www.cli.example.com"}})
	if err != nil {
		t.Fatalf("issue via fake certbot failed: %v", err)
	}
	if res.CertPath != filepath.Join(cfgDir, "live", "cli.example.com", "fullchain.pem") || res.Issuer != "Let's Encrypt" {
		t.Errorf("unexpected result: %+v", res)
	}
	if _, err := provider.Renew(context.Background(), CertRequest{Domains: []string{"cli.example.com"}}); err != nil {
		t.Fatalf("renew via fake certbot failed: %v", err)
	}
	logged, _ := os.ReadFile(logFile)
	lines := strings.Split(strings.TrimSpace(string(logged)), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 certbot invocations, got %d: %s", len(lines), logged)
	}
	if !strings.Contains(lines[0], "certonly") || !strings.Contains(lines[0], "-d cli.example.com -d www.cli.example.com") || !strings.Contains(lines[0], "--webroot") {
		t.Errorf("issue invocation wrong: %s", lines[0])
	}
	if !strings.Contains(lines[1], "renew") || !strings.Contains(lines[1], "--cert-name cli.example.com") {
		t.Errorf("renew invocation wrong: %s", lines[1])
	}
	// Dropping a real certificate on disk lets resultFromDisk read exact expiry/serial.
	liveDir := filepath.Join(cfgDir, "live", "cli.example.com")
	if err := os.MkdirAll(liveDir, 0o755); err != nil {
		t.Fatal(err)
	}
	exp := time.Now().UTC().Add(42 * 24 * time.Hour).Truncate(time.Second)
	if err := writeSelfSignedCertNames(filepath.Join(liveDir, "fullchain.pem"), filepath.Join(liveDir, "privkey.pem"), []string{"cli.example.com", "www.cli.example.com"}, exp); err != nil {
		t.Fatal(err)
	}
	res2, err := provider.resultFromDisk(app.certbotConfigForEnv(), []string{"cli.example.com", "www.cli.example.com"})
	if err != nil {
		t.Fatal(err)
	}
	wantExp := certExpiryISO(exp)
	if res2.ExpiresAt != wantExp {
		t.Errorf("resultFromDisk expiry %s, want %s", res2.ExpiresAt, wantExp)
	}
	if res2.Serial == "" {
		t.Errorf("resultFromDisk serial should be read from cert file: %q", res2.Serial)
	}
	if info, err := readCertInfo(res2.CertPath); err != nil || info.Serial != res2.Serial {
		t.Errorf("resultFromDisk serial mismatch: %+v vs %v", res2.Serial, err)
	}
}

/* ---------------- preview ---------------- */

func TestBuildProxyPreview(t *testing.T) {
	app, _ := newTestApp(t)
	ctx := context.Background()
	m := insertTestApp(t, app, "preview-app")
	relDir := filepath.Join(app.appDir(m.User, m.Slug), "releases", "v1")
	staticDir := filepath.Join(relDir, "artifacts", "dist")
	if err := os.MkdirAll(staticDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Insert a static release row so staticRootFor resolves artifacts/dist.
	b := bundlefmt.Bundle{SchemaVersion: 1, App: bundlefmt.AppRef{Name: m.Name}, Stack: bundlefmt.StackStatic,
		Runtime: bundlefmt.RuntimeSpec{Static: &bundlefmt.StaticSpec{Root: "artifacts/dist"}}}
	if _, err := app.currentDB().ExecContext(ctx, `INSERT INTO nd_releases(app_id,version,bundle_id,bundle_json,hashes_json,path,status,created_at) VALUES(?,?,?,?,?,?,?,?)`,
		m.ID, 1, "bid", marshalJSON(b), "{}", relDir, "active", nowISO()); err != nil {
		t.Fatal(err)
	}
	d, _ := app.executeBindDomain(ctx, m, "preview.example.com", true)
	app.dns.(*fakeDNSResolver).Set("preview.example.com", []string{"203.0.113.10"})
	app.dns.(*fakeDNSResolver).Set("www.preview.example.com", []string{"203.0.113.10"})
	if _, apiErr := app.advanceDomain(ctx, m, d); apiErr != nil {
		t.Fatalf("activate: %v", apiErr)
	}
	preview, err := app.buildProxyPreview(ctx, m.ID)
	if err != nil {
		t.Fatal(err)
	}
	files, _ := preview["files"].(map[string]string)
	tempCfg := files["nebula-deploy-00-temp.conf"]
	if !strings.Contains(tempCfg, "alias "+staticDir+"/;") || !strings.Contains(tempCfg, "location /__nd/preview-app/ {") {
		t.Errorf("preview temp gateway missing static root:\n%s", tempCfg)
	}
	siteCfg := files["nebula-deploy-preview-app.conf"]
	if !strings.Contains(siteCfg, "server_name preview.example.com www.preview.example.com;") || !strings.Contains(siteCfg, "ssl_certificate") {
		t.Errorf("preview site config missing domain/www/cert:\n%s", siteCfg)
	}
}

func netParseIP(s string) interface{} {
	// tiny helper avoiding extra imports in test assertions
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9') && c != '.' && c != ':' && !(c >= 'a' && c <= 'f') {
			return nil
		}
	}
	if strings.Contains(s, ".") || strings.Contains(s, ":") {
		return s
	}
	return nil
}
