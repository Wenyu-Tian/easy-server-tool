package nebulaedeploy

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

// ProxyError is a structured error returned by the nginx adapter. Invalid
// configurations are rolled back on disk before it is returned.
type ProxyError struct {
	Code       string `json:"code"`
	Stage      string `json:"stage"`
	Message    string `json:"message"`
	Path       string `json:"path,omitempty"`
	ExitCode   int    `json:"exitCode,omitempty"`
	Stderr     string `json:"stderr,omitempty"`
	RolledBack bool   `json:"rolledBack"`
}

func (e *ProxyError) Error() string {
	if e == nil {
		return ""
	}
	return e.Message
}

// proxyErrorToAPI converts a ProxyError into a structured API error.
func proxyErrorToAPI(err error) *apiError {
	if err == nil {
		return nil
	}
	var pe *ProxyError
	if !errors.As(err, &pe) {
		return newAPIError(500, "ND_E_INTERNAL", "反向代理配置失败："+RedactString(err.Error()), nil)
	}
	status := 500
	if pe.Stage == "nginx_test" || pe.Stage == "nginx_reload" {
		status = 502
	}
	code := pe.Code
	if code == "" {
		code = "ND_E_NGINX_TEST"
	}
	return newAPIError(status, code, pe.Message, map[string]any{
		"stage": pe.Stage, "path": pe.Path, "exitCode": pe.ExitCode, "stderr": pe.Stderr, "rolledBack": pe.RolledBack,
	})
}

/* ---------------- nginx options ---------------- */

type nginxOpts struct {
	ConfDir    string
	ACMERoot   string
	MainConf   string
	Prefix     string
	ListenIP   string
	HTTPPort   int
	HTTPSPort  int
	TempPort   int
	Sudo       bool
	CommonFile string
	TempFile   string
}

func envStr(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func (a *App) nginxConfDir() string {
	if v := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_NGINX_CONF_DIR")); v != "" {
		return filepath.Clean(v)
	}
	return a.hostPath("/etc/nginx/conf.d")
}

func (a *App) nginxOptsForPort(proxyPort int) nginxOpts {
	if proxyPort <= 0 {
		proxyPort = defaultProxyPort
	}
	httpPort := envInt("NEBULA_DEPLOY_NGINX_HTTP_PORT", 80)
	httpsPort := envInt("NEBULA_DEPLOY_NGINX_HTTPS_PORT", 443)
	if httpPort <= 0 || httpPort > 65535 {
		httpPort = 80
	}
	if httpsPort <= 0 || httpsPort > 65535 {
		httpsPort = 443
	}
	confDir := a.nginxConfDir()
	opts := nginxOpts{
		ConfDir:  confDir,
		ACMERoot: a.acmeRoot(),
		MainConf: strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_NGINX_MAIN_CONF")),
		Prefix:   strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_NGINX_PREFIX")),
		ListenIP: strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_NGINX_LISTEN_IP")),
		HTTPPort: httpPort, HTTPSPort: httpsPort, TempPort: proxyPort,
	}
	opts.CommonFile = filepath.Join(confDir, "nebula-deploy-00-common.conf")
	opts.TempFile = filepath.Join(confDir, "nebula-deploy-00-temp.conf")
	if os.Geteuid() != 0 && !nginxCustomConfig() && canSudoN() {
		opts.Sudo = true
	}
	return opts
}

func formatListen(ip string, port int, extra string) string {
	addr := fmt.Sprintf("%d", port)
	if ip != "" && ip != "0.0.0.0" && ip != "::" {
		addr = fmt.Sprintf("%s:%d", ip, port)
	}
	if extra != "" {
		return addr + " " + extra
	}
	return addr
}

/* ---------------- config rendering ---------------- */

const nginxCommonContent = `# managed by NEBULA Deploy — shared map for WebSocket/SSE proxying; do not edit
map $http_upgrade $nebula_deploy_connection_upgrade {
    default upgrade;
    ''      close;
}
`

// NGINXTempRoute is one app's temporary gateway path route.
type NGINXTempRoute struct {
	AppID        string
	Slug         string
	UpstreamPort int
	StaticRoot   string
}

const nginxGzipSnippet = `gzip on;
        gzip_vary on;
        gzip_proxied any;
        gzip_comp_level 5;
        gzip_min_length 256;
        gzip_types text/plain text/css text/javascript application/json application/javascript application/xml application/xml+rss image/svg+xml application/wasm;`

const nginxProxyHeaders = `proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $nebula_deploy_connection_upgrade;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;`

// renderNginxCommon returns the shared map file content.
func renderNginxCommon() string { return nginxCommonContent }

// renderNginxTempGateway renders the single server block on the temp proxy
// port that dispatches /__nd/<slug>/ for every app.
func renderNginxTempGateway(routes []NGINXTempRoute, opts nginxOpts) string {
	sorted := append([]NGINXTempRoute(nil), routes...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].Slug < sorted[j].Slug })
	var b strings.Builder
	b.WriteString("# managed by NEBULA Deploy (temporary app gateway) — do not edit\n")
	b.WriteString("server {\n")
	b.WriteString("    listen " + formatListen(opts.ListenIP, opts.TempPort, "") + ";\n")
	b.WriteString("    server_name _;\n")
	b.WriteString("    " + strings.ReplaceAll(nginxGzipSnippet, "\n        ", "\n    ") + "\n")
	for _, r := range sorted {
		slug := sanitizeSegment(r.Slug)
		prefix := "/__nd/" + slug
		b.WriteString("\n    location = " + prefix + " {\n        return 301 " + prefix + "/;\n    }\n")
		b.WriteString("    location " + prefix + "/ {\n")
		if r.StaticRoot != "" {
			// alias maps /__nd/<slug>/... onto the release static directory;
			// try_files falls back to the app's index.html for SPA routes.
			b.WriteString("        alias " + strings.TrimRight(r.StaticRoot, "/") + "/;\n")
			b.WriteString("        index index.html index.htm;\n")
			b.WriteString("        try_files $uri $uri/ " + prefix + "/index.html;\n")
		} else {
			b.WriteString("        proxy_pass http://127.0.0.1:" + fmt.Sprintf("%d", r.UpstreamPort) + "/;\n")
			b.WriteString("        " + nginxProxyHeaders + "\n")
			b.WriteString("        proxy_set_header X-Forwarded-Proto $scheme;\n")
			b.WriteString("        proxy_set_header X-Forwarded-Prefix " + prefix + ";\n")
		}
		b.WriteString("    }\n")
	}
	b.WriteString("}\n")
	return b.String()
}

func nginxNamesLine(names []string) string { return strings.Join(names, " ") }

// renderNginxSite renders one app's domain server blocks (multi-domain, each
// with 80→443 redirect + ACME challenge + HTTPS; apex+www share a certificate).
func renderNginxSite(slug, appID string, domains []Domain, upstreamPort int, staticRoot string, opts nginxOpts) string {
	sorted := append([]Domain(nil), domains...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].Domain < sorted[j].Domain })
	var b strings.Builder
	b.WriteString("# managed by NEBULA Deploy (app " + sanitizeSegment(slug) + " / " + appID + ") — do not edit\n")
	for _, d := range sorted {
		if d.Domain == "" || d.UnboundAt != "" || d.Status == "unbound" {
			continue
		}
		names := domainDNSNames(d)
		if len(names) == 0 {
			continue
		}
		nameLine := nginxNamesLine(names)
		hasCert := d.CertPath != "" && d.KeyPath != ""
		// HTTP server: ACME challenge, then redirect (or 503 while issuing).
		b.WriteString("server {\n")
		b.WriteString("    listen " + formatListen(opts.ListenIP, opts.HTTPPort, "") + ";\n")
		b.WriteString("    server_name " + nameLine + ";\n")
		b.WriteString("    location ^~ /.well-known/acme-challenge/ {\n")
		b.WriteString("        root " + opts.ACMERoot + ";\n")
		b.WriteString("        default_type text/plain;\n")
		b.WriteString("        try_files $uri =404;\n")
		b.WriteString("    }\n")
		if hasCert {
			b.WriteString("    location / {\n        return 301 https://$host$request_uri;\n    }\n")
		} else {
			b.WriteString("    location / {\n        default_type text/plain;\n        return 503 \"HTTPS certificate is being issued for " + d.Domain + "\";\n    }\n")
		}
		b.WriteString("}\n")
		if !hasCert {
			continue
		}
		// HTTPS server.
		b.WriteString("server {\n")
		b.WriteString("    listen " + formatListen(opts.ListenIP, opts.HTTPSPort, "ssl http2") + ";\n")
		b.WriteString("    server_name " + nameLine + ";\n")
		b.WriteString("    ssl_certificate " + d.CertPath + ";\n")
		b.WriteString("    ssl_certificate_key " + d.KeyPath + ";\n")
		b.WriteString("    ssl_protocols TLSv1.2 TLSv1.3;\n")
		b.WriteString("    " + strings.ReplaceAll(nginxGzipSnippet, "\n        ", "\n    ") + "\n")
		b.WriteString("    location / {\n")
		if staticRoot != "" {
			b.WriteString("        root " + staticRoot + ";\n")
			b.WriteString("        index index.html index.htm;\n")
			b.WriteString("        try_files $uri $uri/ /index.html;\n")
		} else {
			b.WriteString("        proxy_pass http://127.0.0.1:" + fmt.Sprintf("%d", upstreamPort) + ";\n")
			b.WriteString("        " + strings.ReplaceAll(nginxProxyHeaders, "\n        ", "\n        ") + "\n")
			b.WriteString("        proxy_set_header X-Forwarded-Proto https;\n")
		}
		b.WriteString("    }\n")
		b.WriteString("}\n")
	}
	return b.String()
}

// domainDNSNames returns the apex domain plus the www alias when enabled.
func domainDNSNames(d Domain) []string {
	apex := strings.ToLower(strings.TrimSpace(d.Domain))
	if d.WWW && apex != "" && !strings.HasPrefix(apex, "www.") {
		return []string{apex, "www." + apex}
	}
	if apex == "" {
		return nil
	}
	return []string{apex}
}

/* ---------------- nginx proxy adapter ---------------- */

// SetPreviewRoute: in real nginx mode previews are reached via their isolated
// loopback port (the returned directUrl); no shared-path vhost is modified so
// production routing is never touched by preheat.
func (p *nginxProxy) SetPreviewRoute(ctx context.Context, appID, slug, previewID string, upstreamPort int, staticRoot string) error {
	return nil
}

func (p *nginxProxy) RemovePreview(ctx context.Context, appID, slug, previewID string) error {
	return nil
}

type nginxFileChange struct {
	Path    string
	Content string
	Remove  bool
}

type nginxSiteState struct {
	AppID        string
	Slug         string
	UpstreamPort int
	StaticRoot   string
	Domains      map[string]Domain
}

type nginxProxy struct {
	app *App
	mu  sync.Mutex
	// run executes the nginx binary (args without binary). Overridable in tests.
	run func(ctx context.Context, args []string, stdin []byte) (string, int, error)

	apps  map[string]NGINXTempRoute
	sites map[string]*nginxSiteState
}

func newNginxProxy(a *App) *nginxProxy {
	return &nginxProxy{
		app:   a,
		apps:  map[string]NGINXTempRoute{},
		sites: map[string]*nginxSiteState{},
	}
}

func (p *nginxProxy) Name() string { return "nginx" }

func (p *nginxProxy) opts(ctx context.Context) nginxOpts {
	port := defaultProxyPort
	if p.app != nil {
		if s, err := p.app.loadSettings(ctx); err == nil && s != nil && s.ProxyPort > 0 {
			port = s.ProxyPort
		}
	}
	return p.app.nginxOptsForPort(port)
}

func (p *nginxProxy) runNginx(ctx context.Context, opts nginxOpts, args []string, stdin []byte) (string, int, error) {
	if p.run != nil {
		return p.run(ctx, args, stdin)
	}
	var cmd *exec.Cmd
	bin := nginxBinary()
	if opts.Sudo {
		cmd = exec.CommandContext(ctx, "sudo", append([]string{"-n", bin}, args...)...)
	} else {
		cmd = exec.CommandContext(ctx, bin, args...)
	}
	if stdin != nil {
		cmd.Stdin = strings.NewReader(string(stdin))
	}
	out, err := cmd.CombinedOutput()
	text := strings.TrimSpace(string(out))
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			return text, ee.ExitCode(), err
		}
		return text, -1, err
	}
	return text, 0, nil
}

func nginxBaseArgs(opts nginxOpts) []string {
	args := []string{}
	if opts.MainConf != "" {
		args = append(args, "-c", opts.MainConf)
	}
	if opts.Prefix != "" {
		args = append(args, "-p", opts.Prefix)
	}
	return args
}

func (p *nginxProxy) hostReadFile(opts nginxOpts, path string) ([]byte, bool, error) {
	data, err := os.ReadFile(path)
	if err == nil {
		return data, true, nil
	}
	if os.IsNotExist(err) {
		return nil, false, nil
	}
	if os.IsPermission(err) && opts.Sudo {
		if out, err2 := exec.Command("sudo", "-n", "cat", path).Output(); err2 == nil {
			return out, true, nil
		}
	}
	return nil, false, err
}

func (p *nginxProxy) hostWriteFile(opts nginxOpts, path string, data []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil && !os.IsPermission(err) {
		return err
	}
	if err := os.WriteFile(path, data, mode); err == nil {
		return nil
	} else if !os.IsPermission(err) {
		return err
	}
	if !opts.Sudo {
		return fmt.Errorf("无权限写入 %s", path)
	}
	cmd := exec.Command("sudo", "-n", "tee", path)
	cmd.Stdin = strings.NewReader(string(data))
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("写入 %s 失败：%s", path, strings.TrimSpace(string(out)))
	}
	_ = exec.Command("sudo", "-n", "chmod", fmt.Sprintf("%o", mode), path).Run()
	return nil
}

func (p *nginxProxy) hostRemoveFile(opts nginxOpts, path string) error {
	err := os.Remove(path)
	if err == nil || os.IsNotExist(err) {
		return nil
	}
	if os.IsPermission(err) && opts.Sudo {
		return exec.Command("sudo", "-n", "rm", "-f", path).Run()
	}
	return err
}

type nginxBackup struct {
	path    string
	existed bool
	data    []byte
	mode    os.FileMode
}

func (p *nginxProxy) restoreBackups(opts nginxOpts, backups []nginxBackup) {
	for i := len(backups) - 1; i >= 0; i-- {
		b := backups[i]
		if b.existed {
			_ = p.hostWriteFile(opts, b.path, b.data, b.mode)
		} else {
			_ = p.hostRemoveFile(opts, b.path)
		}
	}
}

// applyChanges atomically validates a set of config file changes with
// `nginx -t`, rolls back on validation or reload failure, and starts/reloads
// nginx. On nginx -t failure the previous files remain untouched on disk.
func (p *nginxProxy) applyChanges(ctx context.Context, opts nginxOpts, changes []nginxFileChange) error {
	backups := make([]nginxBackup, 0, len(changes))
	for _, ch := range changes {
		old, existed, rerr := p.hostReadFile(opts, ch.Path)
		mode := os.FileMode(0o644)
		if existed {
			if st, err := os.Stat(ch.Path); err == nil {
				mode = st.Mode().Perm()
			}
		} else if rerr != nil && !os.IsNotExist(rerr) && !os.IsPermission(rerr) {
			return &ProxyError{Code: "ND_E_NGINX_WRITE", Stage: "write", Message: "读取现有 nginx 配置失败：" + rerr.Error(), Path: ch.Path}
		}
		backups = append(backups, nginxBackup{path: ch.Path, existed: existed, data: old, mode: mode})
	}
	written := 0
	for i, ch := range changes {
		var werr error
		if ch.Remove {
			werr = p.hostRemoveFile(opts, ch.Path)
		} else {
			werr = p.hostWriteFile(opts, ch.Path, []byte(ch.Content), 0o644)
		}
		if werr != nil {
			p.restoreBackups(opts, backups[:i])
			return &ProxyError{Code: "ND_E_NGINX_WRITE", Stage: "write", Message: "写入 nginx 配置失败：" + werr.Error(), Path: ch.Path, RolledBack: true}
		}
		written++
	}
	// Validate the whole configuration before committing/reloading.
	testArgs := append(nginxBaseArgs(opts), "-t")
	out, code, err := p.runNginx(ctx, opts, testArgs, nil)
	if err != nil || code != 0 {
		p.restoreBackups(opts, backups[:written])
		stderr := out
		if stderr == "" && err != nil {
			stderr = err.Error()
		}
		path := ""
		if len(changes) > 0 {
			path = changes[0].Path
		}
		return &ProxyError{
			Code: "ND_E_NGINX_TEST", Stage: "nginx_test", ExitCode: code, Stderr: stderr, Path: path, RolledBack: true,
			Message: "nginx -t 校验失败，配置已回滚未落盘：" + firstLine(stderr),
		}
	}
	// Reload if running, otherwise start nginx for the first time.
	reloadArgs := append(nginxBaseArgs(opts), "-s", "reload")
	rout, rcode, rerr := p.runNginx(ctx, opts, reloadArgs, nil)
	if rerr == nil && rcode == 0 {
		return nil
	}
	startArgs := nginxBaseArgs(opts)
	sout, scode, serr := p.runNginx(ctx, opts, startArgs, nil)
	if serr == nil && scode == 0 {
		return nil
	}
	p.restoreBackups(opts, backups[:written])
	stderr := strings.TrimSpace(strings.Join([]string{rout, sout}, "\n"))
	if stderr == "" {
		if serr != nil {
			stderr = serr.Error()
		} else if rerr != nil {
			stderr = rerr.Error()
		}
	}
	return &ProxyError{
		Code: "ND_E_NGINX_RELOAD", Stage: "nginx_reload", ExitCode: scode, Stderr: stderr, RolledBack: true,
		Message: "nginx 启动/重载失败，配置已回滚：" + firstLine(stderr),
	}
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	if len(s) > 300 {
		s = s[:300]
	}
	return s
}

func (p *nginxProxy) commonChange(opts nginxOpts) []nginxFileChange {
	old, existed, _ := p.hostReadFile(opts, opts.CommonFile)
	want := renderNginxCommon()
	if existed && string(old) == want {
		return nil
	}
	return []nginxFileChange{{Path: opts.CommonFile, Content: want}}
}

func (p *nginxProxy) renderTemp(opts nginxOpts, apps map[string]NGINXTempRoute) string {
	routes := make([]NGINXTempRoute, 0, len(apps))
	for _, r := range apps {
		routes = append(routes, r)
	}
	return renderNginxTempGateway(routes, opts)
}

// SetAppRoute writes/updates the app's temporary /__nd/<slug>/ route in the
// shared temp gateway config.
func (p *nginxProxy) SetAppRoute(ctx context.Context, appID, slug string, upstreamPort int, staticRoot string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	opts := p.opts(ctx)
	next := make(map[string]NGINXTempRoute, len(p.apps)+1)
	for k, v := range p.apps {
		next[k] = v
	}
	next[appID] = NGINXTempRoute{AppID: appID, Slug: slug, UpstreamPort: upstreamPort, StaticRoot: staticRoot}
	changes := p.commonChange(opts)
	if len(next) == 0 {
		changes = append(changes, nginxFileChange{Path: opts.TempFile, Remove: true})
	} else {
		changes = append(changes, nginxFileChange{Path: opts.TempFile, Content: p.renderTemp(opts, next)})
	}
	if err := p.applyChanges(ctx, opts, changes); err != nil {
		return err
	}
	p.apps = next
	return nil
}

// SetDomain writes the app's domain server blocks. cleanup=true removes the
// domain from the app site file (other domains stay configured).
func (p *nginxProxy) SetDomain(ctx context.Context, appID, slug string, d Domain, upstreamPort int, staticRoot string, cleanup bool) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	opts := p.opts(ctx)
	prev := p.sites[appID]
	next := &nginxSiteState{AppID: appID, Slug: slug, UpstreamPort: upstreamPort, StaticRoot: staticRoot, Domains: map[string]Domain{}}
	if prev != nil {
		next.Slug = slug
		// Cleanup calls (e.g. unbind) may omit port/staticRoot; keep the app's
		// existing upstream/static target instead of clobbering it.
		if upstreamPort <= 0 {
			next.UpstreamPort = prev.UpstreamPort
		}
		if cleanup {
			next.StaticRoot = prev.StaticRoot
			if upstreamPort <= 0 {
				next.UpstreamPort = prev.UpstreamPort
			}
		}
		for k, v := range prev.Domains {
			next.Domains[k] = v
		}
	}
	if cleanup {
		delete(next.Domains, strings.ToLower(d.Domain))
	} else {
		dd := d
		dd.Domain = strings.ToLower(strings.TrimSpace(dd.Domain))
		next.Domains[dd.Domain] = dd
	}
	sitePath := filepath.Join(opts.ConfDir, "nebula-deploy-"+sanitizeSegment(slug)+".conf")
	changes := []nginxFileChange{}
	if len(next.Domains) == 0 {
		changes = append(changes, nginxFileChange{Path: sitePath, Remove: true})
	} else {
		if p.tempRoutesNonEmptyOrDomains(ctx) {
			// Domain configs reference the shared map variable.
			changes = append(changes, p.commonChange(opts)...)
		}
		list := make([]Domain, 0, len(next.Domains))
		for _, v := range next.Domains {
			list = append(list, v)
		}
		changes = append(changes, nginxFileChange{Path: sitePath, Content: renderNginxSite(slug, appID, list, upstreamPort, staticRoot, opts)})
	}
	if err := p.applyChanges(ctx, opts, changes); err != nil {
		return err
	}
	if len(next.Domains) == 0 {
		delete(p.sites, appID)
	} else {
		p.sites[appID] = next
	}
	return nil
}

func (p *nginxProxy) tempRoutesNonEmptyOrDomains(ctx context.Context) bool {
	if len(p.apps) > 0 {
		return true
	}
	// Still write the common map when any domain config exists (e.g. after
	// restart before temp routes are resynced).
	opts := p.opts(ctx)
	old, existed, _ := p.hostReadFile(opts, opts.CommonFile)
	return !existed || string(old) != renderNginxCommon()
}

func (p *nginxProxy) RemoveApp(ctx context.Context, appID, slug string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	opts := p.opts(ctx)
	next := make(map[string]NGINXTempRoute, len(p.apps))
	for k, v := range p.apps {
		if k != appID {
			next[k] = v
		}
	}
	changes := []nginxFileChange{}
	if len(next) == 0 {
		changes = append(changes, nginxFileChange{Path: opts.TempFile, Remove: true})
	} else {
		changes = append(changes, nginxFileChange{Path: opts.TempFile, Content: p.renderTemp(opts, next)})
	}
	sitePath := filepath.Join(opts.ConfDir, "nebula-deploy-"+sanitizeSegment(slug)+".conf")
	changes = append(changes,
		nginxFileChange{Path: sitePath, Remove: true},
		nginxFileChange{Path: filepath.Join(opts.ConfDir, "nebula-deploy-temp-"+sanitizeSegment(slug)+".conf"), Remove: true},
	)
	if err := p.applyChanges(ctx, opts, changes); err != nil {
		return err
	}
	p.apps = next
	delete(p.sites, appID)
	return nil
}

func (p *nginxProxy) Reload(ctx context.Context) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	opts := p.opts(ctx)
	return p.applyChanges(ctx, opts, nil)
}

func (p *nginxProxy) DebugRoutes(ctx context.Context) map[string]any {
	p.mu.Lock()
	defer p.mu.Unlock()
	opts := p.opts(ctx)
	files := map[string]string{}
	if entries, err := os.ReadDir(opts.ConfDir); err == nil {
		for _, e := range entries {
			name := e.Name()
			if e.IsDir() || !strings.HasPrefix(name, "nebula-deploy-") || !strings.HasSuffix(name, ".conf") {
				continue
			}
			if data, err := os.ReadFile(filepath.Join(opts.ConfDir, name)); err == nil {
				files[name] = string(data)
			}
		}
	}
	apps := make([]NGINXTempRoute, 0, len(p.apps))
	for _, r := range p.apps {
		apps = append(apps, r)
	}
	sort.Slice(apps, func(i, j int) bool { return apps[i].Slug < apps[j].Slug })
	sites := map[string]any{}
	for appID, st := range p.sites {
		names := make([]string, 0, len(st.Domains))
		for n := range st.Domains {
			names = append(names, n)
		}
		sort.Strings(names)
		sites[appID] = map[string]any{"slug": st.Slug, "port": st.UpstreamPort, "staticRoot": st.StaticRoot, "domains": names}
	}
	return map[string]any{
		"backend": "nginx", "confDir": opts.ConfDir, "files": files, "tempRoutes": apps, "sites": sites,
	}
}

/* ---------------- preview from DB state ---------------- */

// buildProxyPreview renders the nginx config that would be produced from
// current database state (used by the console preview endpoint / verification).
func (a *App) buildProxyPreview(ctx context.Context, appID string) (map[string]any, error) {
	settings, _ := a.loadSettings(ctx)
	port := defaultProxyPort
	if settings != nil && settings.ProxyPort > 0 {
		port = settings.ProxyPort
	}
	opts := a.nginxOptsForPort(port)
	apps, err := a.listApps(ctx, "admin")
	if err != nil {
		return nil, err
	}
	routes := []NGINXTempRoute{}
	files := map[string]string{"nebula-deploy-00-common.conf": renderNginxCommon()}
	for i := range apps {
		m := &apps[i]
		if m.CurrentVersion <= 0 || m.Port <= 0 {
			continue
		}
		var staticRoot string
		if rel, _ := a.getRelease(ctx, m.ID, m.CurrentVersion); rel != nil {
			root, apiErr := a.staticRootFor(m, rel)
			if apiErr != nil {
				return nil, apiErr
			}
			staticRoot = root
		}
		routes = append(routes, NGINXTempRoute{AppID: m.ID, Slug: m.Slug, UpstreamPort: m.Port, StaticRoot: staticRoot})
		if appID != "" && m.ID == appID {
			domains, _ := a.listDomains(ctx, m.ID, false)
			renderable := make([]Domain, 0, len(domains))
			for _, d := range domains {
				if d.UnboundAt != "" || d.Status == "unbound" || d.Status == "pending_dns" || d.Status == "dns_error" {
					continue
				}
				renderable = append(renderable, d)
			}
			if len(renderable) > 0 {
				files["nebula-deploy-"+sanitizeSegment(m.Slug)+".conf"] = renderNginxSite(m.Slug, m.ID, renderable, m.Port, staticRoot, opts)
			}
		}
	}
	if len(routes) > 0 {
		files["nebula-deploy-00-temp.conf"] = renderNginxTempGateway(routes, opts)
	}
	return map[string]any{
		"backend": "nginx", "confDir": opts.ConfDir, "files": files,
		"listen": map[string]any{"http": opts.HTTPPort, "https": opts.HTTPSPort, "temp": opts.TempPort, "ip": opts.ListenIP},
	}, nil
}
