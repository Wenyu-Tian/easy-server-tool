package nebulaedeploy

import (
	"context"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Proxy programs the traffic path (nginx or in-memory fake) for app routing.
type Proxy interface {
	Name() string
	SetAppRoute(ctx context.Context, appID, slug string, upstreamPort int, staticRoot string) error
	SetDomain(ctx context.Context, appID, slug string, d Domain, upstreamPort int, staticRoot string, cleanup bool) error
	RemoveApp(ctx context.Context, appID, slug string) error
	Reload(ctx context.Context) error
}

// fakeProxy keeps an in-memory route table (used in fake mode / tests).
type fakeProxy struct {
	mu       sync.Mutex
	apps     map[string]fakeRoute
	domains  map[string]fakeRoute
	previews map[string]fakeRoute
}

type fakeRoute struct {
	AppID    string `json:"appId"`
	Slug     string `json:"slug"`
	Port     int    `json:"port"`
	Static   string `json:"static,omitempty"`
	Domain   string `json:"domain,omitempty"`
	HTTPS    bool   `json:"https"`
	CertFile string `json:"certFile,omitempty"`
	KeyFile  string `json:"keyFile,omitempty"`
}

func newFakeProxy() *fakeProxy {
	return &fakeProxy{apps: map[string]fakeRoute{}, domains: map[string]fakeRoute{}, previews: map[string]fakeRoute{}}
}

func (p *fakeProxy) Name() string { return "fake" }
func (p *fakeProxy) SetAppRoute(ctx context.Context, appID, slug string, upstreamPort int, staticRoot string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.apps[appID] = fakeRoute{AppID: appID, Slug: slug, Port: upstreamPort, Static: staticRoot}
	return nil
}
func (p *fakeProxy) SetDomain(ctx context.Context, appID, slug string, d Domain, upstreamPort int, staticRoot string, cleanup bool) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if cleanup {
		delete(p.domains, d.Domain)
		return nil
	}
	p.domains[d.Domain] = fakeRoute{AppID: appID, Slug: slug, Port: upstreamPort, Static: staticRoot, Domain: d.Domain, HTTPS: true, CertFile: d.CertPath, KeyFile: d.KeyPath}
	return nil
}
func (p *fakeProxy) RemoveApp(ctx context.Context, appID, slug string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.apps, appID)
	for k, v := range p.domains {
		if v.AppID == appID {
			delete(p.domains, k)
		}
	}
	for k, v := range p.previews {
		if v.AppID == appID {
			delete(p.previews, k)
		}
	}
	return nil
}

// SetPreviewRoute registers an isolated preview path
// /__nd/<slug>/__preview/<previewId>/ -> preview port (never touches the app route).
func (p *fakeProxy) SetPreviewRoute(ctx context.Context, appID, slug, previewID string, upstreamPort int, staticRoot string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.previews[appID+"/"+previewID] = fakeRoute{AppID: appID, Slug: slug, Port: upstreamPort, Static: staticRoot, Domain: "/__nd/" + slug + "/__preview/" + previewID + "/"}
	return nil
}

func (p *fakeProxy) RemovePreview(ctx context.Context, appID, slug, previewID string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.previews, appID+"/"+previewID)
	return nil
}

// PreviewPort returns the registered preview upstream port (test helper).
func (p *fakeProxy) PreviewPort(appID, previewID string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.previews[appID+"/"+previewID].Port
}
func (p *fakeProxy) Reload(ctx context.Context) error { return nil }

// nginxProxy writes nginx server blocks under /etc/nginx/conf.d and reloads.
type nginxProxy struct {
	app *App
}

func newProxy(a *App) Proxy {
	if a.fake || a.runtimeMode == "fake" || !nginxAvailable() {
		return newFakeProxy()
	}
	return &nginxProxy{app: a}
}

func nginxAvailable() bool {
	if _, err := exec.LookPath("nginx"); err != nil {
		return false
	}
	if _, err := os.Stat("/etc/nginx"); err != nil {
		return false
	}
	return os.Geteuid() == 0 || canSudoN()
}

func (p *nginxProxy) Name() string { return "nginx" }

func (p *nginxProxy) confDir() string { return p.app.hostPath("/etc/nginx/conf.d") }

func (p *nginxProxy) writeConf(name, content string) error {
	dir := p.confDir()
	if err := os.MkdirAll(dir, 0o755); err != nil && !os.IsPermission(err) {
		return err
	}
	path := filepath.Join(dir, name)
	// backup existing
	if old, err := os.ReadFile(path); err == nil {
		_ = os.WriteFile(path+".nebula-bak", old, 0o644)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		// try sudo tee
		cmd := exec.Command("sudo", "-n", "tee", path)
		cmd.Stdin = strings.NewReader(content)
		if out, err2 := cmd.CombinedOutput(); err2 != nil {
			return fmt.Errorf("写入 nginx 配置失败：%s", strings.TrimSpace(string(out)))
		}
	}
	return nil
}

func (p *nginxProxy) testAndReload(ctx context.Context) error {
	test := exec.CommandContext(ctx, "nginx", "-t")
	if out, err := test.CombinedOutput(); err != nil {
		if os.Geteuid() != 0 && canSudoN() {
			test = exec.CommandContext(ctx, "sudo", "-n", "nginx", "-t")
			out, err = test.CombinedOutput()
		}
		if err != nil {
			return fmt.Errorf("nginx -t 校验失败：%s", strings.TrimSpace(string(out)))
		}
	}
	reload := exec.CommandContext(ctx, "nginx", "-s", "reload")
	if os.Geteuid() != 0 && canSudoN() {
		reload = exec.CommandContext(ctx, "sudo", "-n", "nginx", "-s", "reload")
	}
	if out, err := reload.CombinedOutput(); err != nil {
		return fmt.Errorf("nginx reload 失败：%s", strings.TrimSpace(string(out)))
	}
	return nil
}

func (p *nginxProxy) SetAppRoute(ctx context.Context, appID, slug string, upstreamPort int, staticRoot string) error {
	var loc string
	if staticRoot != "" {
		loc = fmt.Sprintf("root %s;\n        index index.html index.htm;\n        try_files $uri $uri/ /index.html;", staticRoot)
	} else {
		loc = fmt.Sprintf("proxy_pass http://127.0.0.1:%d;\n        proxy_http_version 1.1;\n        proxy_set_header Host $host;\n        proxy_set_header X-Real-IP $remote_addr;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_set_header X-Forwarded-Proto $scheme;\n        proxy_set_header Upgrade $http_upgrade;\n        proxy_set_header Connection \"upgrade\";", upstreamPort)
	}
	conf := fmt.Sprintf(`# managed by NEBULA Deploy (app %s) — do not edit
server {
    listen 127.0.0.1:30080;
    server_name _;
    location /__nd/%s/ {
        %s
    }
    location = /__nd/%s {
        return 301 /__nd/%s/;
    }
}
`, appID, slug, loc, slug, slug)
	if err := p.writeConf("nebula-deploy-temp-"+slug+".conf", conf); err != nil {
		return err
	}
	return p.testAndReload(ctx)
}

func (p *nginxProxy) SetDomain(ctx context.Context, appID, slug string, d Domain, upstreamPort int, staticRoot string, cleanup bool) error {
	path := filepath.Join(p.confDir(), "nebula-deploy-"+slug+".conf")
	if cleanup {
		if err := os.Remove(path); err != nil && os.IsPermission(err) && canSudoN() {
			_ = exec.Command("sudo", "-n", "rm", "-f", path).Run()
		}
		return p.testAndReload(ctx)
	}
	var loc string
	if staticRoot != "" {
		loc = fmt.Sprintf("root %s;\n        index index.html;\n        try_files $uri $uri/ /index.html;", staticRoot)
	} else {
		loc = fmt.Sprintf("proxy_pass http://127.0.0.1:%d;\n        proxy_http_version 1.1;\n        proxy_set_header Host $host;\n        proxy_set_header X-Forwarded-Proto $scheme;", upstreamPort)
	}
	conf := fmt.Sprintf(`# managed by NEBULA Deploy (app %s / %s)
server {
    listen 80;
    server_name %s;
    location /.well-known/acme-challenge/ { root /var/www/nebula-deploy-acme; }
    location / {
        %s
    }
    return 301 https://$host$request_uri;
}
`, appID, slug, d.Domain, loc)
	if d.CertPath != "" && d.KeyPath != "" {
		var httpsLoc string
		if staticRoot != "" {
			httpsLoc = fmt.Sprintf("root %s;\n        index index.html;\n        try_files $uri $uri/ /index.html;", staticRoot)
		} else {
			httpsLoc = fmt.Sprintf("proxy_pass http://127.0.0.1:%d;\n        proxy_http_version 1.1;\n        proxy_set_header Host $host;\n        proxy_set_header X-Forwarded-Proto https;", upstreamPort)
		}
		conf = fmt.Sprintf(`# managed by NEBULA Deploy (app %s / %s)
server {
    listen 80;
    server_name %s;
    location /.well-known/acme-challenge/ { root /var/www/nebula-deploy-acme; }
    location / { return 301 https://$host$request_uri; }
}
server {
    listen 443 ssl;
    server_name %s;
    ssl_certificate %s;
    ssl_certificate_key %s;
    location / {
        %s
    }
}
`, appID, slug, d.Domain, d.Domain, d.CertPath, d.KeyPath, httpsLoc)
	}
	if err := p.writeConf("nebula-deploy-"+slug+".conf", conf); err != nil {
		return err
	}
	return p.testAndReload(ctx)
}

func (p *nginxProxy) RemoveApp(ctx context.Context, appID, slug string) error {
	for _, n := range []string{"nebula-deploy-temp-" + slug + ".conf", "nebula-deploy-" + slug + ".conf"} {
		path := filepath.Join(p.confDir(), n)
		if err := os.Remove(path); err != nil && os.IsPermission(err) && canSudoN() {
			_ = exec.Command("sudo", "-n", "rm", "-f", path).Run()
		}
	}
	return p.testAndReload(ctx)
}

func (p *nginxProxy) Reload(ctx context.Context) error { return p.testAndReload(ctx) }

// SetPreviewRoute: in real nginx mode previews are reached via their isolated
// loopback port (the returned directUrl); no shared-path vhost is modified so
// production routing is never touched by preheat.
func (p *nginxProxy) SetPreviewRoute(ctx context.Context, appID, slug, previewID string, upstreamPort int, staticRoot string) error {
	return nil
}

func (p *nginxProxy) RemovePreview(ctx context.Context, appID, slug, previewID string) error {
	return nil
}

/* ---------------- cert provider ---------------- */

// CertResult is the outcome of an issued certificate.
type CertResult struct {
	CertPath   string
	KeyPath    string
	ExpiresAt  string
	Issuer     string
	SelfSigned bool
}

// CertProvider issues and renews TLS certificates.
type CertProvider interface {
	Name() string
	Issue(ctx context.Context, domain string) (*CertResult, error)
	Renew(ctx context.Context, domain string) (*CertResult, error)
}

type fakeCertProvider struct{ app *App }

func (c *fakeCertProvider) Name() string { return "fake" }

func (c *fakeCertProvider) Issue(ctx context.Context, domain string) (*CertResult, error) {
	dir := filepath.Join(c.app.hostPath("/etc/nebula/deploy/certs"), sanitizeSegment(strings.ReplaceAll(domain, ".", "-")))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	certPath := filepath.Join(dir, "fullchain.pem")
	keyPath := filepath.Join(dir, "privkey.pem")
	exp := time.Now().UTC().Add(90 * 24 * time.Hour)
	if err := writeSelfSignedCert(certPath, keyPath, domain, exp); err != nil {
		return nil, err
	}
	return &CertResult{CertPath: certPath, KeyPath: keyPath, ExpiresAt: exp.Format("2006-01-02T15:04:05.000Z"), Issuer: "nebula-deploy-fake", SelfSigned: true}, nil
}

func (c *fakeCertProvider) Renew(ctx context.Context, domain string) (*CertResult, error) {
	return c.Issue(ctx, domain)
}

type certbotProvider struct{ app *App }

func (c *certbotProvider) Name() string { return "certbot" }

func (c *certbotProvider) Issue(ctx context.Context, domain string) (*CertResult, error) {
	if _, err := exec.LookPath("certbot"); err != nil {
		return nil, errors.New("未安装 certbot")
	}
	settings, _ := c.app.loadSettings(ctx)
	args := []string{"certonly", "--non-interactive", "--agree-tos", "--webroot", "-w", "/var/www/nebula-deploy-acme", "-d", domain}
	if settings != nil && settings.ACMEEmail != "" {
		args = append(args, "--email", settings.ACMEEmail)
	} else {
		args = append(args, "--register-unsafely-without-email")
	}
	pre := []string{}
	if os.Geteuid() != 0 {
		if !canSudoN() {
			return nil, errors.New("签发证书需要 root 或免密 sudo")
		}
		pre = []string{"sudo", "-n"}
	}
	cmd := exec.CommandContext(ctx, append(pre, append([]string{"certbot"}, args...)...)[0], append(pre, append([]string{"certbot"}, args...)...)[1:]...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("certbot 签发失败：%s", strings.TrimSpace(string(out)))
	}
	live := "/etc/letsencrypt/live/" + domain
	return &CertResult{
		CertPath: live + "/fullchain.pem", KeyPath: live + "/privkey.pem",
		ExpiresAt: time.Now().UTC().Add(90 * 24 * time.Hour).Format("2006-01-02T15:04:05.000Z"), Issuer: "Let's Encrypt",
	}, nil
}

func (c *certbotProvider) Renew(ctx context.Context, domain string) (*CertResult, error) {
	if _, err := exec.LookPath("certbot"); err != nil {
		return nil, errors.New("未安装 certbot")
	}
	cmd := exec.CommandContext(ctx, "certbot", "renew", "--cert-name", domain, "--non-interactive")
	if out, err := cmd.CombinedOutput(); err != nil {
		return nil, fmt.Errorf("certbot 续期失败：%s", strings.TrimSpace(string(out)))
	}
	live := "/etc/letsencrypt/live/" + domain
	return &CertResult{CertPath: live + "/fullchain.pem", KeyPath: live + "/privkey.pem",
		ExpiresAt: time.Now().UTC().Add(90 * 24 * time.Hour).Format("2006-01-02T15:04:05.000Z"), Issuer: "Let's Encrypt"}, nil
}

func newCertProvider(a *App) CertProvider {
	if a.fake || a.runtimeMode == "fake" || os.Getenv("NEBULA_DEPLOY_CERT_REAL") != "1" {
		return &fakeCertProvider{app: a}
	}
	return &certbotProvider{app: a}
}

func writeSelfSignedCert(certPath, keyPath, domain string, notAfter time.Time) error {
	keyPEM, certPEM, err := generateSelfSigned(domain, notAfter)
	if err != nil {
		return err
	}
	if err := os.WriteFile(keyPath, keyPEM, 0o600); err != nil {
		return err
	}
	return os.WriteFile(certPath, certPEM, 0o644)
}

var _ = pem.Encode
var _ = x509.Certificate{}

/* ---------------- DNS resolver ---------------- */

// DNSResolver checks where a domain points.
type DNSResolver interface {
	LookupHost(ctx context.Context, domain string) ([]string, error)
}

type realDNSResolver struct{}

func (realDNSResolver) LookupHost(ctx context.Context, domain string) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var r net.Resolver
	return r.LookupHost(ctx, domain)
}

// fakeDNSResolver maps domains to IPs configured via SetFakeDNS.
type fakeDNSResolver struct {
	mu  sync.Mutex
	ips map[string][]string
}

func newFakeDNSResolver() *fakeDNSResolver { return &fakeDNSResolver{ips: map[string][]string{}} }
func (f *fakeDNSResolver) Set(domain string, ips []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ips[strings.ToLower(domain)] = ips
}
func (f *fakeDNSResolver) LookupHost(ctx context.Context, domain string) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if ips, ok := f.ips[strings.ToLower(domain)]; ok {
		return ips, nil
	}
	return nil, &net.DNSError{Err: "no such host", Name: domain, IsNotFound: true}
}

var globalFakeDNS = newFakeDNSResolver()

func newDNSResolver(a *App) DNSResolver {
	if a.fake || a.runtimeMode == "fake" || os.Getenv("NEBULA_DEPLOY_DNS_FAKE") == "1" {
		return globalFakeDNS
	}
	return realDNSResolver{}
}
