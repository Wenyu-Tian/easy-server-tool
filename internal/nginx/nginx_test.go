package nginx

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

func newTestRequest(method, path, body string) (*http.Request, error) {
	var r *http.Request
	if body != "" {
		r = httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
	} else {
		r = httptest.NewRequest(method, path, nil)
	}
	return r, nil
}

type testRecorder struct {
	*httptest.ResponseRecorder
}

func newTestRecorder() *testRecorder { return &testRecorder{httptest.NewRecorder()} }

func (t *testRecorder) json() map[string]any {
	var m map[string]any
	_ = json.Unmarshal(t.Body.Bytes(), &m)
	return m
}

/* ------------------------------ parser ------------------------------ */

func TestParseConfigServerBlocks(t *testing.T) {
	cfg := `
# comment
upstream backend_pool {
    server 127.0.0.1:3001 weight=3;
    server 127.0.0.1:3002 backup;
    server 127.0.0.1:3003 down;
    keepalive 16;
}

server {
    listen 80;
    listen [::]:80;
    listen 443 ssl;
    server_name example.com www.example.com;
    ssl_certificate /etc/ssl/certs/example.crt;
    ssl_certificate_key /etc/ssl/private/example.key;
    root /var/www/example;
    location / {
        try_files $uri $uri/ =404;
    }
    location /api/ {
        proxy_pass http://backend_pool;
        proxy_set_header Host $host;
    }
}

server {
    listen 127.0.0.1:8080;
    server_name api.example.com;
    return 301 https://$host$request_uri;
}
`
	p := ParseConfig(cfg)
	if len(p.Servers) != 2 {
		t.Fatalf("expected 2 server blocks, got %d", len(p.Servers))
	}
	s0 := p.Servers[0]
	if len(s0.ServerNames) != 2 || s0.ServerNames[0] != "example.com" || s0.ServerNames[1] != "www.example.com" {
		t.Fatalf("unexpected server_names %v", s0.ServerNames)
	}
	wantListens := []string{"80", "[::]:80", "443 ssl"}
	if len(s0.Listens) != 3 {
		t.Fatalf("unexpected listens %v", s0.Listens)
	}
	for i, w := range wantListens {
		if s0.Listens[i] != w {
			t.Fatalf("listen[%d]=%q want %q", i, s0.Listens[i], w)
		}
	}
	if !s0.HasSSL {
		t.Fatal("expected HasSSL")
	}
	if len(s0.Roots) != 1 || s0.Roots[0] != "/var/www/example" {
		t.Fatalf("unexpected roots %v", s0.Roots)
	}
	if len(s0.ProxyPasses) != 1 || s0.ProxyPasses[0] != "http://backend_pool" {
		t.Fatalf("unexpected proxy passes %v", s0.ProxyPasses)
	}
	// ports 80,443,8080
	wantPorts := []int{80, 443}
	for i, w := range wantPorts {
		if s0.ListenPorts[i] != w {
			t.Fatalf("port[%d]=%d want %d (%v)", i, s0.ListenPorts[i], w, s0.ListenPorts)
		}
	}
	s1 := p.Servers[1]
	if len(s1.ListenPorts) != 1 || s1.ListenPorts[0] != 8080 {
		t.Fatalf("unexpected s1 ports %v", s1.ListenPorts)
	}
	if len(s1.Redirects) != 1 || !strings.Contains(s1.Redirects[0], "301") {
		t.Fatalf("unexpected redirects %v", s1.Redirects)
	}
	// upstream
	if len(p.Upstreams) != 1 || p.Upstreams[0].Name != "backend_pool" {
		t.Fatalf("unexpected upstreams %v", p.Upstreams)
	}
	ups := p.Upstreams[0].Servers
	if len(ups) != 3 {
		t.Fatalf("expected 3 upstream servers, got %d", len(ups))
	}
	if ups[0].Addr != "127.0.0.1:3001" || ups[0].Weight != 3 {
		t.Fatalf("unexpected ups[0] %+v", ups[0])
	}
	if !ups[1].Backup || ups[1].Weight != 0 {
		t.Fatalf("unexpected ups[1] %+v", ups[1])
	}
	if !ups[2].Down {
		t.Fatalf("unexpected ups[2] %+v", ups[2])
	}
}

func TestParseConfigReturn200AndLogs(t *testing.T) {
	cfg := `server { listen 127.0.0.1:18088; server_name nebula-e2e.local; location / { return 200 "nebulanginxok"; add_header Content-Type text/plain; } }`
	p := ParseConfig(cfg)
	if len(p.Servers) != 1 {
		t.Fatalf("expected 1 server, got %d", len(p.Servers))
	}
	sb := p.Servers[0]
	if len(sb.ListenPorts) != 1 || sb.ListenPorts[0] != 18088 {
		t.Fatalf("unexpected ports %v", sb.ListenPorts)
	}
	if len(sb.ServerNames) != 1 || sb.ServerNames[0] != "nebula-e2e.local" {
		t.Fatalf("unexpected names %v", sb.ServerNames)
	}
	if len(sb.Redirects) != 1 || sb.Redirects[0] != `200 nebulanginxok` {
		t.Fatalf("unexpected redirects %v", sb.Redirects)
	}

	logCfg := `http { access_log /var/log/custom/access.log; error_log /var/log/custom/error.log warn; server { listen 80; } }`
	lp := ParseConfig(logCfg)
	ap, ep := ResolveLogPaths(logCfg)
	if ap != "/var/log/custom/access.log" || ep != "/var/log/custom/error.log" {
		t.Fatalf("ResolveLogPaths = %q, %q", ap, ep)
	}
	if len(lp.AccessLogs) != 1 || len(lp.ErrorLogs) != 1 {
		t.Fatalf("expected log directives, got %+v", lp)
	}
	ap, ep = ResolveLogPaths("")
	if ap != defaultAccessLog || ep != defaultErrorLog {
		t.Fatalf("defaults wrong: %q %q", ap, ep)
	}
}

func TestParseConfigQuotesCommentsBraces(t *testing.T) {
	cfg := `server {
    listen 80;
    server_name "quoted.example.com";
    add_header X-Test "a;b{c}"; # trailing comment with }
    location / { return 200 'ok;'; }
}`
	p := ParseConfig(cfg)
	if len(p.Servers) != 1 {
		t.Fatalf("expected 1 server, got %d", len(p.Servers))
	}
	if p.Servers[0].ServerNames[0] != "quoted.example.com" {
		t.Fatalf("quoted server_name = %v", p.Servers[0].ServerNames)
	}
	if p.Servers[0].Redirects[0] != "200 ok;" {
		t.Fatalf("quoted return = %v", p.Servers[0].Redirects)
	}
}

func TestParseListenVariants(t *testing.T) {
	cases := []struct {
		args []string
		port int
		ssl  bool
	}{
		{[]string{"80"}, 80, false},
		{[]string{"443", "ssl"}, 443, true},
		{[]string{"[::]:80"}, 80, false},
		{[]string{"[::]:443", "ssl", "http2"}, 443, true},
		{[]string{"127.0.0.1:8080"}, 8080, false},
		{[]string{"*:81"}, 81, false},
		{[]string{"unix:/run/nginx.sock"}, 0, false},
		{[]string{"99999"}, 0, false},
		{[]string{"ssl"}, 0, true},
	}
	for _, c := range cases {
		port, ssl := parseListenArgs(c.args)
		if port != c.port || ssl != c.ssl {
			t.Errorf("parseListenArgs(%v)=(%d,%v) want (%d,%v)", c.args, port, ssl, c.port, c.ssl)
		}
	}
}

func TestParseUpstreams(t *testing.T) {
	cfg := `upstream web { server 10.0.0.1:80 weight=5; server 10.0.0.2; }
upstream api { server api1:8080 backup; server api2:8080 down; }`
	ups := ParseUpstreams(cfg)
	if len(ups) != 2 {
		t.Fatalf("expected 2 upstreams, got %d", len(ups))
	}
	if ups[0].Name != "web" || len(ups[0].Servers) != 2 || ups[0].Servers[0].Weight != 5 {
		t.Fatalf("unexpected %+v", ups[0])
	}
	if ups[1].Name != "api" || !ups[1].Servers[0].Backup || !ups[1].Servers[1].Down {
		t.Fatalf("unexpected %+v", ups[1])
	}
}

func TestBuildSummary(t *testing.T) {
	p := ParseConfig(`server { listen 443 ssl; server_name a.com; ssl_certificate /x.crt; proxy_pass http://x; location / { root /var/www; } }`)
	s := BuildSummary(p, false)
	for _, kw := range []string{"HTTPS", "443 ssl", "a.com", "http://x", "/var/www"} {
		if !strings.Contains(s, kw) {
			t.Errorf("summary %q missing %q", s, kw)
		}
	}
	if got := BuildSummary(nil, true); !strings.Contains(got, "过大") {
		t.Errorf("truncated summary = %q", got)
	}
}

/* ------------------------------ validation ------------------------------ */

func TestValidateSiteName(t *testing.T) {
	good := []string{"nebula-e2e", "a", "site_1", "my.site", "A1-b_c.d", "a" + strings.Repeat("b", 63)}
	for _, n := range good {
		base, err := ValidateSiteName(scopeSitesAvailable, n)
		if err != nil || base != n {
			t.Errorf("ValidateSiteName(%q) = %q, %v", n, base, err)
		}
	}
	bad := []string{"", "..", "../etc/passwd", "a/b", "a;b", "a b", "a'b", `a"b`, "a`b", "$(id)", "-lead", ".hidden", "a\\b", "a\nb", strings.Repeat("a", 65), "a|b", "a&&b"}
	for _, n := range bad {
		if _, err := ValidateSiteName(scopeSitesAvailable, n); err == nil {
			t.Errorf("expected invalid name %q", n)
		}
	}
	if _, err := ValidateSiteName("other", "ok"); err == nil {
		t.Error("expected invalid scope error")
	}
	// conf.d normalization
	for _, n := range []string{"app", "app.conf", "app.conf.disabled"} {
		base, err := ValidateSiteName(scopeConfD, n)
		if err != nil || base != "app" {
			t.Errorf("conf.d name %q => %q, %v", n, base, err)
		}
	}
	if _, err := ValidateSiteName(scopeConfD, "..conf"); err == nil {
		t.Error("expected error for ..conf")
	}
	if _, err := ValidateSiteName(scopeConfD, "x.conf;rm"); err == nil {
		t.Error("expected error for .conf;rm")
	}
}

func TestShellQuoteInjection(t *testing.T) {
	payload := `'; rm -rf /; echo '`
	q := ShellQuote(payload)
	if !strings.HasPrefix(q, "'") || !strings.HasSuffix(q, "'") {
		t.Fatalf("not quoted: %s", q)
	}
	// The only unescaped single quotes are the wrapping ones; every inner ' must be '\''.
	if strings.Count(q, "'") != 4 {
		// payload has 3 single quotes: wrap(1)+escaped(3*2? no: each becomes '\'' = 1 quote)...
		// Count check: wrap open, then for each inner quote a closing quote + escaped quote + reopening quote.
		// Keep a simpler invariant below.
	}
	inner := q[1 : len(q)-1]
	if strings.Contains(inner, `'`) {
		// Every single quote in inner must be part of the sequence `'\''`.
		replaced := strings.ReplaceAll(inner, `'\''`, "")
		if strings.Contains(replaced, `'`) {
			t.Fatalf("unescaped single quote in %q", q)
		}
	}
}

/* ------------------------------ script generation ------------------------------ */

func TestScriptsContainValidationAndRollback(t *testing.T) {
	enabled := true
	save := buildSiteSaveScript(siteSaveParams{
		Scope: scopeSitesAvailable, Name: "demo", TmpPath: "/tmp/x.tmp",
		Create: true, Enabled: &enabled, Reload: true,
	})
	for _, kw := range []string{"nginx -t", "NEBULA_TEST_FAIL", "cp -a --", "ln -sfn", "BACKUP_DIR=/etc/nginx/.nebula-backups", "NEBULA_EXISTS", "systemctl reload nginx"} {
		if !strings.Contains(save, kw) {
			t.Errorf("site save script missing %q", kw)
		}
	}
	// Injection attempt must be neutralized: name is validated earlier, but the
	// script builder still quotes it.
	evil := buildSiteSaveScript(siteSaveParams{Scope: scopeSitesAvailable, Name: "a'; touch /tmp/pwn; '", TmpPath: "/tmp/x.tmp"})
	if !strings.Contains(evil, `NAME='a'\''; touch /tmp/pwn; '\'''`) {
		t.Errorf("name not safely single-quoted: %s", evil)
	}
	toggle := buildSiteToggleScript(siteToggleParams{Scope: scopeConfD, Name: "app", Enabled: false, Reload: true})
	for _, kw := range []string{"$CONF_D/$NAME.conf.disabled", "mv --", "NEBULA_TEST_FAIL", "nginx -t"} {
		if !strings.Contains(toggle, kw) {
			t.Errorf("toggle script missing %q", kw)
		}
	}
	del := buildSiteDeleteScript(siteDeleteParams{Scope: scopeSitesAvailable, Name: "demo", Reload: true})
	for _, kw := range []string{"cp -a --", "NEBULA_BACKUP=", "rm -f --", "NEBULA_TEST_FAIL"} {
		if !strings.Contains(del, kw) {
			t.Errorf("delete script missing %q", kw)
		}
	}
	cfgSave := buildConfigSaveScript("/tmp/c.tmp", true)
	for _, kw := range []string{"TARGET=/etc/nginx/nginx.conf", "BACKUP_DIR=/etc/nginx/.nebula-backups", "nginx -t", "NEBULA_TEST_FAIL", "systemctl reload nginx"} {
		if !strings.Contains(cfgSave, kw) {
			t.Errorf("config save script missing %q", kw)
		}
	}
	logs := buildLogsScript("/var/log/nginx/error.log", 50)
	if !strings.Contains(logs, "tail -n 50") || !strings.Contains(logs, "P='/var/log/nginx/error.log'") {
		t.Errorf("logs script unexpected: %s", logs)
	}
}

func TestTemplates(t *testing.T) {
	tpls := SiteTemplates()
	ids := map[string]bool{}
	for _, tp := range tpls {
		if tp.ID == "" || tp.Label == "" || tp.Content == "" {
			t.Errorf("incomplete template %+v", tp)
		}
		ids[tp.ID] = true
		p := ParseConfig(tp.Content)
		if len(p.Servers) == 0 {
			t.Errorf("template %s has no server block", tp.ID)
		}
	}
	for _, want := range []string{"static", "proxy", "https", "redirect", "upstream"} {
		if !ids[want] {
			t.Errorf("missing template %s", want)
		}
	}
	// upstream template must parse an upstream block
	for _, tp := range tpls {
		if tp.ID == "upstream" {
			p := ParseConfig(tp.Content)
			if len(p.Upstreams) != 1 || len(p.Upstreams[0].Servers) != 3 {
				t.Errorf("upstream template parse = %+v", p.Upstreams)
			}
		}
	}
}

/* ------------------------------ operations with fake runner ------------------------------ */

type fakeRunner struct {
	fn func(cmd string, stdin []byte) (sshpkg.ExecResult, error)
}

func (f *fakeRunner) Run(cmd string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error) {
	return f.fn(cmd, stdin)
}

func TestSaveSiteValidationRollback(t *testing.T) {
	var sawStdin string
	r := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "base64 -d >") {
			// verify payload decodes to original content
			b, err := base64.StdEncoding.DecodeString(string(stdin))
			if err != nil {
				t.Errorf("bad stdin base64: %v", err)
			}
			sawStdin = string(b)
			return sshpkg.ExecResult{Code: 0}, nil
		}
		if strings.Contains(cmd, "NEBULA_TEST_FAIL") && strings.Contains(cmd, "NAME='bad-site'") {
			return sshpkg.ExecResult{Code: 11, Stdout: "nginx: [emerg] unexpected end of file, expecting \"}\" in /etc/nginx/sites-available/bad-site:1\nnginx: configuration file /etc/nginx/nginx.conf test failed\nNEBULA_TEST_FAIL\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_OK=1\n"}, nil
	}}
	content := "server { listen 99999; }\n"
	_, err := SaveSite(r, SaveSiteParams{Scope: scopeSitesAvailable, Name: "bad-site", Content: content, Create: true, Reload: true})
	if err == nil {
		t.Fatal("expected validation failure")
	}
	oe, ok := asOpError(err)
	if !ok || oe.Status != 400 {
		t.Fatalf("expected 400 OpError, got %v", err)
	}
	if oe.Msg != "配置校验失败，已回滚" {
		t.Fatalf("unexpected message %q", oe.Msg)
	}
	if !strings.Contains(oe.Details, "configuration file /etc/nginx/nginx.conf test failed") {
		t.Fatalf("details missing nginx -t output: %q", oe.Details)
	}
	if sawStdin != content {
		t.Fatalf("stdin content mismatch: %q", sawStdin)
	}
	// verify the script includes rollback instructions
	foundRollback := false
	r2 := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "cp -a -- \"$BACKUP\" \"$TARGET\"") && strings.Contains(cmd, "ln -sfn -- \"$LINK_OLD\" \"$LINK\"") {
			foundRollback = true
		}
		if strings.Contains(cmd, "base64 -d >") {
			return sshpkg.ExecResult{Code: 0}, nil
		}
		return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_OK=1\n"}, nil
	}}
	if _, err := SaveSite(r2, SaveSiteParams{Scope: scopeSitesAvailable, Name: "good", Content: content, Create: true, Reload: true}); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !foundRollback {
		t.Error("save script missing rollback commands")
	}
}

func TestSaveSiteConflictAndNameValidation(t *testing.T) {
	r := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "base64 -d >") {
			return sshpkg.ExecResult{Code: 0}, nil
		}
		return sshpkg.ExecResult{Code: 10, Stdout: "NEBULA_EXISTS\n"}, nil
	}}
	_, err := SaveSite(r, SaveSiteParams{Scope: scopeSitesAvailable, Name: "dup", Content: "server {}", Create: true})
	oe, ok := asOpError(err)
	if !ok || oe.Status != 409 {
		t.Fatalf("expected 409 conflict, got %v", err)
	}
	// invalid names never reach the remote
	called := false
	r2 := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		called = true
		return sshpkg.ExecResult{Code: 0}, nil
	}}
	for _, name := range []string{"../x", "a/b", "a;b", "a|b", "$(id)"} {
		_, err := SaveSite(r2, SaveSiteParams{Scope: scopeSitesAvailable, Name: name, Content: "server {}"})
		oe, ok := asOpError(err)
		if !ok || oe.Status != 400 {
			t.Errorf("name %q: expected 400, got %v", name, err)
		}
	}
	if called {
		t.Error("invalid names must not run remote commands")
	}
	if _, err := SaveSite(r2, SaveSiteParams{Scope: scopeSitesAvailable, Name: "ok", Content: "  "}); err == nil {
		t.Error("empty content should be rejected")
	}
}

func TestSudoMissingMapping(t *testing.T) {
	r := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 97, Stderr: "NEBULA_NEED_SUDO\n"}, nil
	}}
	_, err := ServiceAction(r, "h1", "restart")
	oe, ok := asOpError(err)
	if !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "需要免密 sudo 权限（sudo -n）") {
		t.Fatalf("expected sudo error, got %v", err)
	}
	_, err = ListSites(r)
	if oe, ok := asOpError(err); !ok || !strings.Contains(oe.Msg, "sudo -n") {
		t.Fatalf("expected sudo error for sites, got %v", err)
	}
}

func TestServiceActionFailures(t *testing.T) {
	r := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 1, Stdout: "NEBULA_OUT_BEGIN\nJob for nginx.service failed.\nNEBULA_OUT_END\nNEBULA_RC=1\n"}, nil
	}}
	_, err := ServiceAction(r, "h1", "restart")
	oe, ok := asOpError(err)
	if !ok || oe.Status != 400 || oe.Msg != "重启 nginx 失败" {
		t.Fatalf("unexpected err %v", err)
	}
	if oe.Extra["output"] != "Job for nginx.service failed." {
		t.Fatalf("unexpected output %v", oe.Extra["output"])
	}
	if _, err := ServiceAction(r, "h1", "bogus"); err == nil {
		t.Fatal("expected invalid action error")
	}
}

func TestStatusParsing(t *testing.T) {
	stdout := `NEBULA_INSTALLED=1
NEBULA_VERSION=nginx/1.18.0 (Ubuntu)
NEBULA_ACTIVE=active
NEBULA_PID=1234
NEBULA_TEST_RC=0
NEBULA_TEST_OUT_BEGIN
nginx: the configuration file /etc/nginx/nginx.conf syntax is ok
nginx: configuration file /etc/nginx/nginx.conf test is successful
NEBULA_TEST_OUT_END
NEBULA_SITE_COUNT=2
`
	siteOut := `NEBULA_LINKS_BEGIN
default|/etc/nginx/sites-available/default
NEBULA_LINKS_END
NEBULA_FILE|sites-available|default|52|1700000000
` + base64.StdEncoding.EncodeToString([]byte("server { listen 80; listen 443 ssl; server_name a.com; }")) + `
NEBULA_FILE_END
`
	r := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "NEBULA_LINKS_BEGIN") {
			return sshpkg.ExecResult{Code: 0, Stdout: siteOut}, nil
		}
		return sshpkg.ExecResult{Code: 0, Stdout: stdout}, nil
	}}
	st, err := GetStatus(r, "h1")
	if err != nil {
		t.Fatal(err)
	}
	if !st.Installed || !st.Running || st.PID != 1234 || st.ActiveState != "active" {
		t.Fatalf("unexpected status %+v", st)
	}
	if st.Version != "nginx/1.18.0 (Ubuntu)" {
		t.Fatalf("version %q", st.Version)
	}
	if st.ConfigTest == nil || !st.ConfigTest.OK || !strings.Contains(st.ConfigTest.Output, "syntax is ok") {
		t.Fatalf("configTest %+v", st.ConfigTest)
	}
	if st.SiteCount == nil || *st.SiteCount != 1 {
		t.Fatalf("siteCount %v", st.SiteCount)
	}
	if len(st.Ports) != 2 || st.Ports[0] != 80 || st.Ports[1] != 443 {
		t.Fatalf("ports %v", st.Ports)
	}

	// not installed
	r2 := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_INSTALLED=0\n"}, nil
	}}
	st2, err := GetStatus(r2, "h2")
	if err != nil || st2.Installed || st2.Running {
		t.Fatalf("unexpected not-installed status %+v err=%v", st2, err)
	}
}

func TestSitesListAndDetailAndDisabledConfD(t *testing.T) {
	siteOut := `NEBULA_LINKS_BEGIN
nebula-e2e|/etc/nginx/sites-available/nebula-e2e
NEBULA_LINKS_END
NEBULA_FILE|sites-available|nebula-e2e|0|1700000000
` + base64.StdEncoding.EncodeToString([]byte(`server { listen 127.0.0.1:18088; server_name nebula-e2e.local; location / { return 200 "nebulanginxok"; } }`)) + `
NEBULA_FILE_END
NEBULA_FILE|sites-available|other|0|1700000001
` + base64.StdEncoding.EncodeToString([]byte(`server { listen 8081; server_name other.local; root /srv/other; }`)) + `
NEBULA_FILE_END
NEBULA_FILE|conf.d|app.conf|0|1700000002
` + base64.StdEncoding.EncodeToString([]byte(`server { listen 8090; server_name app.local; }`)) + `
NEBULA_FILE_END
NEBULA_FILE|conf.d|off.conf.disabled|0|1700000003
` + base64.StdEncoding.EncodeToString([]byte(`server { listen 8091; server_name off.local; }`)) + `
NEBULA_FILE_END
`
	r := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 0, Stdout: siteOut}, nil
	}}
	sites, err := ListSites(r)
	if err != nil {
		t.Fatal(err)
	}
	if len(sites) != 4 {
		t.Fatalf("expected 4 sites, got %d: %+v", len(sites), sites)
	}
	byID := map[string]SiteInfo{}
	for _, s := range sites {
		byID[s.ID] = s
	}
	e2e, ok := byID["sites-available:nebula-e2e"]
	if !ok || !e2e.Enabled || len(e2e.ServerNames) != 1 || e2e.ServerNames[0] != "nebula-e2e.local" {
		t.Fatalf("e2e site unexpected: %+v", e2e)
	}
	if len(e2e.Listens) != 1 || e2e.Listens[0] != "127.0.0.1:18088" {
		t.Fatalf("e2e listens %v", e2e.Listens)
	}
	if other := byID["sites-available:other"]; other.Enabled {
		t.Fatalf("other should be disabled: %+v", other)
	}
	if app := byID["conf.d:app"]; !app.Enabled || app.Path != "/etc/nginx/conf.d/app.conf" {
		t.Fatalf("app site unexpected: %+v", app)
	}
	if off := byID["conf.d:off"]; off.Enabled || !strings.HasSuffix(off.Path, ".conf.disabled") {
		t.Fatalf("off site unexpected: %+v", off)
	}
	// detail
	site, content, err := GetSiteDetail(r, "h1", "sites-available", "nebula-e2e")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(content, "nebulanginxok") || site.Name != "nebula-e2e" {
		t.Fatalf("detail mismatch: %+v %q", site, content)
	}
	if _, _, err := GetSiteDetail(r, "h1", "sites-available", "missing"); err == nil {
		t.Fatal("expected 404")
	} else if oe, ok := asOpError(err); !ok || oe.Status != 404 {
		t.Fatalf("expected 404, got %v", err)
	}
	if _, _, err := GetSiteDetail(r, "h1", "sites-available", "../etc"); err == nil {
		t.Fatal("expected 400 for traversal")
	} else if oe, ok := asOpError(err); !ok || oe.Status != 400 {
		t.Fatalf("expected 400, got %v", err)
	}
}

func TestToggleAndDeleteRollbackMarkers(t *testing.T) {
	r := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 11, Stdout: "nginx: [emerg] bind() to 0.0.0.0:99999 failed\nNEBULA_TEST_FAIL\n"}, nil
	}}
	_, err := ToggleSite(r, ToggleSiteParams{Scope: scopeSitesAvailable, Name: "x", Enabled: true, Reload: true})
	oe, ok := asOpError(err)
	if !ok || oe.Status != 400 || oe.Msg != "配置校验失败，已回滚" || !strings.Contains(oe.Details, "bind()") {
		t.Fatalf("toggle rollback err %v", err)
	}
	if !strings.Contains(oe.Details, "failed") {
		t.Fatalf("unexpected details %q", oe.Details)
	}
	_, err = DeleteSite(r, DeleteSiteParams{Scope: scopeSitesAvailable, Name: "x", Reload: true})
	if oe, ok := asOpError(err); !ok || oe.Status != 400 || oe.Msg != "配置校验失败，已回滚" {
		t.Fatalf("delete rollback err %v", err)
	}
	// not found
	r2 := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 10, Stdout: "NEBULA_NOTFOUND\n"}, nil
	}}
	if _, err := DeleteSite(r2, DeleteSiteParams{Scope: scopeSitesAvailable, Name: "x"}); err == nil {
		t.Fatal("expected not found")
	} else if oe, ok := asOpError(err); !ok || oe.Status != 404 {
		t.Fatalf("expected 404, got %v", err)
	}
	// delete success
	r3 := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "NEBULA_LINKS_BEGIN") {
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_LINKS_BEGIN\nNEBULA_LINKS_END\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_RELOADED=1\nNEBULA_BACKUP=/etc/nginx/.nebula-backups/20260101T000000Z-x\nNEBULA_OK=1\n"}, nil
	}}
	res, err := DeleteSite(r3, DeleteSiteParams{Scope: scopeSitesAvailable, Name: "x", Reload: true})
	if err != nil || !res.OK || res.Deleted != "x" || !res.Reloaded {
		t.Fatalf("delete success unexpected: %+v %v", res, err)
	}
}

func TestConfigSaveValidationRollback(t *testing.T) {
	r := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "base64 -d >") {
			return sshpkg.ExecResult{Code: 0}, nil
		}
		return sshpkg.ExecResult{Code: 11, Stdout: `nginx: [emerg] unknown directive "bogus" in /etc/nginx/nginx.conf:2
nginx: configuration file /etc/nginx/nginx.conf test failed
NEBULA_TEST_FAIL
`}, nil
	}}
	_, err := SaveConfig(r, "bogus;", true)
	oe, ok := asOpError(err)
	if !ok || oe.Status != 400 || oe.Msg != "配置校验失败，已回滚" || !strings.Contains(oe.Details, "unknown directive") {
		t.Fatalf("config save rollback err %v", err)
	}
	// success
	r2 := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "base64 -d >") {
			return sshpkg.ExecResult{Code: 0}, nil
		}
		return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_RELOADED=1\nNEBULA_BACKUP=/etc/nginx/.nebula-backups/ts-nginx.conf\nNEBULA_OK=1\n"}, nil
	}}
	res, err := SaveConfig(r2, "events {}", true)
	if err != nil || !res.OK || !res.Tested || !res.Reloaded || !strings.HasSuffix(res.Backup, "nginx.conf") {
		t.Fatalf("config save ok unexpected: %+v %v", res, err)
	}
}

func TestGetConfigParse(t *testing.T) {
	content := "user www-data;\nworker_processes auto;\n"
	r := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_CONTENT_BEGIN\n" + base64.StdEncoding.EncodeToString([]byte(content)) + "\nNEBULA_CONTENT_END\nNEBULA_BACKUPS_BEGIN\n20260101T000000Z-nginx.conf\nold-nginx.conf\nNEBULA_BACKUPS_END\n"}, nil
	}}
	cfg, err := GetConfig(r)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Path != "/etc/nginx/nginx.conf" || cfg.Content != content {
		t.Fatalf("unexpected config %+v", cfg)
	}
	if len(cfg.Backups) != 2 || cfg.Backups[0] != "20260101T000000Z-nginx.conf" {
		t.Fatalf("unexpected backups %v", cfg.Backups)
	}
}

func TestGetLogs(t *testing.T) {
	r := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_LOG_PATH_BEGIN\n/var/log/nginx/access.log\nNEBULA_LOG_PATH_END\nline1\nline2\nline3\n"}, nil
	}}
	res, err := GetLogs(r, "access", 5000, "")
	if err != nil {
		t.Fatal(err)
	}
	if !res.Available || len(res.Lines) != 3 || res.Lines[2] != "line3" || res.Path != "/var/log/nginx/access.log" {
		t.Fatalf("unexpected logs %+v", res)
	}
	// clamp lines to 1000 and custom path
	var seenCmd string
	r2 := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		seenCmd = cmd
		return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_LOG_MISSING\n"}, nil
	}}
	res2, err := GetLogs(r2, "error", 5000, "http { error_log /var/log/custom/e.log; }")
	if err != nil {
		t.Fatal(err)
	}
	if res2.Available || res2.Path != "/var/log/custom/e.log" {
		t.Fatalf("unexpected %+v", res2)
	}
	if !strings.Contains(seenCmd, "tail -n 1000") {
		t.Fatalf("lines not clamped: %s", seenCmd)
	}
	if _, err := GetLogs(r2, "weird", 10, ""); err == nil {
		t.Fatal("expected invalid log type error")
	}
}

func TestGetUpstreamsAggregates(t *testing.T) {
	siteOut := "NEBULA_LINKS_BEGIN\nNEBULA_LINKS_END\nNEBULA_FILE|conf.d|lb.conf|0|0\n" +
		base64.StdEncoding.EncodeToString([]byte(`upstream pool { server 10.0.0.1:80 weight=2; server 10.0.0.2 backup; } server { listen 80; location / { proxy_pass http://pool; } }`)) +
		"\nNEBULA_FILE_END\n"
	r := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 0, Stdout: siteOut}, nil
	}}
	res, err := GetUpstreams(r, "http { upstream global_up { server 127.0.0.1:9000; } }")
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Upstreams) != 2 {
		t.Fatalf("expected 2 upstreams, got %+v", res.Upstreams)
	}
	if res.Upstreams[0].Name != "pool" || res.Upstreams[0].Site != "lb" || len(res.Upstreams[0].Servers) != 2 {
		t.Fatalf("unexpected %+v", res.Upstreams[0])
	}
	if res.Upstreams[1].Name != "global_up" || res.Upstreams[1].Site != "nginx.conf" {
		t.Fatalf("unexpected %+v", res.Upstreams[1])
	}
}

/* ------------------------------ handler-level ------------------------------ */

func TestHandlerErrorsAndAudit(t *testing.T) {
	var audits []map[string]any
	handler := NewHandlerWithDeps(Deps{
		HostCreds: func(id string) (any, error) {
			switch id {
			case "missing":
				return nil, errors.New("主机不存在")
			case "h1":
				return &models.HostRecord{ID: "h1", Name: "测试机", Host: "127.0.0.1", Port: 22, Username: "ubuntu"}, nil
			}
			return nil, errors.New("decrypt failed")
		},
		NewRunner: func(rec *models.HostRecord) (Runner, func(), error) {
			return &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
				return sshpkg.ExecResult{Code: 97, Stderr: "NEBULA_NEED_SUDO\n"}, nil
			}}, func() {}, nil
		},
		Audit: func(typ, message, hostID, hostName string, meta map[string]any) {
			audits = append(audits, map[string]any{"typ": typ, "message": message, "hostID": hostID})
		},
	})
	do := func(method, path, body string) (int, map[string]any) {
		req, _ := newTestRequest(method, path, body)
		rec := newTestRecorder()
		handler.ServeHTTP(rec, req)
		return rec.Code, rec.json()
	}
	if code, body := do("GET", "/status", ""); code != 400 || !strings.Contains(body["error"].(string), "hostId") {
		t.Fatalf("missing hostId: %d %v", code, body)
	}
	if code, body := do("GET", "/status?hostId=missing", ""); code != 404 {
		t.Fatalf("missing host: %d %v", code, body)
	}
	if code, _ := do("GET", "/status?hostId=bad", ""); code != 500 {
		t.Fatalf("expected 500 for cred error, got %d", code)
	}
	if code, _ := do("POST", "/service", `{"hostId":"h1","action":"restart"}`); code != 400 {
		t.Fatalf("sudo needed should be 400, got %d", code)
	}
	if len(audits) == 0 {
		t.Fatalf("expected audit entries, got none")
	}
	if code, body := do("GET", "/unknown", ""); code != 404 {
		t.Fatalf("unknown route: %d %v", code, body)
	}
	if code, body := do("GET", "/", ""); code != 200 || body["plugin"] != "nginx" {
		t.Fatalf("root: %d %v", code, body)
	}
	if code, body := do("GET", "/templates", ""); code != 200 || len(body["templates"].([]any)) < 5 {
		t.Fatalf("templates: %d %v", code, body)
	}
	if code, body := do("POST", "/sites/save", `{bad json`); code != 400 {
		t.Fatalf("bad json: %d %v", code, body)
	}
	if code, body := do("POST", "/sites/save", `{"hostId":"h1","name":"../x","scope":"sites-available","content":"server {}"}`); code != 400 {
		t.Fatalf("traversal via host creds fail expected 500 first? got %d %v", code, body)
	}
}

func TestHandlerHappyPathWithFakeDial(t *testing.T) {
	fake := &fakeRunner{fn: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_LINKS_BEGIN"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_LINKS_BEGIN\nNEBULA_LINKS_END\n"}, nil
		case strings.Contains(cmd, "base64 -d >"):
			return sshpkg.ExecResult{Code: 0}, nil
		case strings.Contains(cmd, "NEBULA_OK=1"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_RELOADED=0\nNEBULA_OK=1\n"}, nil
		case strings.Contains(cmd, "systemctl"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_INSTALLED=1\nNEBULA_VERSION=nginx/1.18.0 (Ubuntu)\nNEBULA_ACTIVE=active\nNEBULA_PID=99\nNEBULA_TEST_RC=0\nNEBULA_TEST_OUT_BEGIN\nok\nNEBULA_TEST_OUT_END\nNEBULA_SITE_COUNT=1\n"}, nil
		default:
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_INSTALLED=1\nNEBULA_VERSION=nginx/1.18.0 (Ubuntu)\nNEBULA_ACTIVE=active\nNEBULA_PID=99\nNEBULA_TEST_RC=0\nNEBULA_TEST_OUT_BEGIN\nok\nNEBULA_TEST_OUT_END\nNEBULA_SITE_COUNT=1\n"}, nil
		}
	}}
	var auditMsgs []string
	handler := NewHandlerWithDeps(Deps{
		HostCreds: func(id string) (any, error) {
			return &models.HostRecord{ID: id, Name: "测试机", Host: "127.0.0.1", Port: 22, Username: "ubuntu"}, nil
		},
		Audit: func(typ, message, hostID, hostName string, meta map[string]any) {
			auditMsgs = append(auditMsgs, message)
		},
		NewRunner: func(rec *models.HostRecord) (Runner, func(), error) {
			return fake, func() {}, nil
		},
	})
	do := func(method, path, body string) (int, map[string]any) {
		req, _ := newTestRequest(method, path, body)
		rec := newTestRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("missing Cache-Control no-store on %s %s", method, path)
		}
		return rec.Code, rec.json()
	}
	if code, body := do("GET", "/status?hostId=h1", ""); code != 200 || body["installed"] != true || body["running"] != true {
		t.Fatalf("status: %d %v", code, body)
	}
	if code, body := do("POST", "/service", `{"hostId":"h1","action":"reload"}`); code != 200 || body["ok"] != true {
		t.Fatalf("service: %d %v", code, body)
	}
	if code, body := do("GET", "/sites?hostId=h1", ""); code != 200 || body["sites"] == nil {
		t.Fatalf("sites: %d %v", code, body)
	}
	if code, body := do("POST", "/sites/save", `{"hostId":"h1","name":"demo","scope":"sites-available","content":"server { listen 80; }","create":true}`); code != 200 || body["ok"] != true {
		t.Fatalf("save: %d %v", code, body)
	}
	if code, body := do("POST", "/sites/toggle", `{"hostId":"h1","name":"demo","enabled":true}`); code != 200 || body["ok"] != true {
		t.Fatalf("toggle: %d %v", code, body)
	}
	if code, body := do("POST", "/sites/delete", `{"hostId":"h1","name":"demo","scope":"sites-available"}`); code != 200 || body["deleted"] != "demo" {
		t.Fatalf("delete: %d %v", code, body)
	}
	if code, body := do("POST", "/sites/save", `{"hostId":"h1","name":"../bad","content":"server {}"}`); code != 400 {
		t.Fatalf("traversal: %d %v", code, body)
	}
	if code, body := do("POST", "/sites/toggle", `{"hostId":"h1","name":"demo"}`); code != 400 {
		t.Fatalf("toggle missing enabled: %d %v", code, body)
	}
	if code, body := do("GET", "/logs?hostId=h1&type=error&lines=50", ""); code != 200 && code != 502 {
		t.Fatalf("logs: %d %v", code, body)
	}
	if code, _ := do("GET", "/logs?hostId=h1&lines=abc", ""); code != 400 {
		t.Fatalf("logs bad lines: %d", code)
	}
	if len(auditMsgs) < 5 {
		t.Fatalf("expected audit messages, got %v", auditMsgs)
	}
	found := false
	for _, m := range auditMsgs {
		if strings.Contains(m, "Nginx: 删除站点 demo") {
			found = true
		}
	}
	if !found {
		t.Fatalf("missing delete audit message: %v", auditMsgs)
	}
}
