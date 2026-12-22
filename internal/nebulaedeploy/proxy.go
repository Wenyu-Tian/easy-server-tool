package nebulaedeploy

import (
	"context"
	"os"
	"os/exec"
	"strings"
	"sync"
)

// Proxy programs the traffic path (nginx or in-memory fake) for app routing.
type Proxy interface {
	Name() string
	SetAppRoute(ctx context.Context, appID, slug string, upstreamPort int, staticRoot string) error
	SetDomain(ctx context.Context, appID, slug string, d Domain, upstreamPort int, staticRoot string, cleanup bool) error
	RemoveApp(ctx context.Context, appID, slug string) error
	Reload(ctx context.Context) error
}

// RouteInspector is optionally implemented by proxies to expose their route
// table / rendered configuration for status pages and verification.
type RouteInspector interface {
	DebugRoutes(ctx context.Context) map[string]any
}

/* ---------------- fake proxy ---------------- */

// fakeProxy keeps an in-memory route table (used in fake mode / tests).
type fakeProxy struct {
	mu       sync.Mutex
	apps     map[string]fakeRoute
	domains  map[string]fakeRoute
	previews map[string]fakeRoute
	reloads  int
}

type fakeRoute struct {
	AppID     string   `json:"appId"`
	Slug      string   `json:"slug"`
	Port      int      `json:"port"`
	Static    string   `json:"static,omitempty"`
	Domain    string   `json:"domain,omitempty"`
	WWW       bool     `json:"www,omitempty"`
	DNSNames  []string `json:"dnsNames,omitempty"`
	HTTPS     bool     `json:"https"`
	CertFile  string   `json:"certFile,omitempty"`
	KeyFile   string   `json:"keyFile,omitempty"`
	CertUntil string   `json:"certExpiresAt,omitempty"`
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
	p.domains[d.Domain] = fakeRoute{
		AppID: appID, Slug: slug, Port: upstreamPort, Static: staticRoot, Domain: d.Domain,
		WWW: d.WWW, DNSNames: domainDNSNames(d), HTTPS: true,
		CertFile: d.CertPath, KeyFile: d.KeyPath, CertUntil: d.CertExpiresAt,
	}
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

func (p *fakeProxy) Reload(ctx context.Context) error {
	p.mu.Lock()
	p.reloads++
	p.mu.Unlock()
	return nil
}

func (p *fakeProxy) DebugRoutes(ctx context.Context) map[string]any {
	p.mu.Lock()
	defer p.mu.Unlock()
	apps := map[string]fakeRoute{}
	for k, v := range p.apps {
		apps[k] = v
	}
	domains := map[string]fakeRoute{}
	for k, v := range p.domains {
		domains[k] = v
	}
	return map[string]any{
		"backend": "fake", "apps": apps, "domains": domains, "reloads": p.reloads,
	}
}

/* ---------------- selection ---------------- */

func nginxBinary() string {
	if v := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_NGINX_BIN")); v != "" {
		return v
	}
	return "nginx"
}

func nginxCustomConfig() bool {
	return strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_NGINX_PREFIX")) != "" ||
		strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_NGINX_MAIN_CONF")) != ""
}

func nginxAvailable() bool {
	if _, err := exec.LookPath(nginxBinary()); err != nil {
		return false
	}
	if nginxCustomConfig() {
		return true
	}
	if _, err := os.Stat("/etc/nginx"); err != nil {
		return false
	}
	return os.Geteuid() == 0 || canSudoN()
}

func newProxy(a *App) Proxy {
	// Explicit override (also used by scripts/verify-deploy-proxy.mjs): force
	// the real nginx adapter even when the runtime is fake.
	if certbotEnvBool("NEBULA_DEPLOY_PROXY_REAL") {
		return newNginxProxy(a)
	}
	if a == nil || a.fake || a.runtimeMode == "fake" || !nginxAvailable() {
		return newFakeProxy()
	}
	return newNginxProxy(a)
}
