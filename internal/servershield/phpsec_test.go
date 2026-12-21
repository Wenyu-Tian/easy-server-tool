package servershield

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

// builtinDepsForTest returns minimal host deps for constructing an App in tests.
func builtinDepsForTest(t *testing.T) builtin.Deps {
	t.Helper()
	return builtin.Deps{DataDir: t.TempDir()}
}

func TestParsePHPIni(t *testing.T) {
	text := `; comment line
[PHP]
engine = On
expose_php = Off ; inline comment
display_errors = "On"
memory_limit = "256M"
allow_url_include = Off
disable_functions = exec, passthru,shell_exec ; some disabled
open_basedir =
upload_max_filesize = 2M
session.cookie_httponly = 1
session.cookie_samesite = "Lax"
date.timezone = Asia/Shanghai
# hash comment
`
	m := ParsePHPIni(text)
	if m["expose_php"] != "Off" {
		t.Errorf("expose_php = %q", m["expose_php"])
	}
	if m["display_errors"] != "On" {
		t.Errorf("display_errors = %q", m["display_errors"])
	}
	if m["memory_limit"] != "256M" {
		t.Errorf("memory_limit = %q", m["memory_limit"])
	}
	if m["disable_functions"] != "exec, passthru,shell_exec" {
		t.Errorf("disable_functions = %q", m["disable_functions"])
	}
	if v, ok := m["open_basedir"]; !ok || v != "" {
		t.Errorf("open_basedir = %q ok=%v", v, ok)
	}
	if m["session.cookie_samesite"] != "Lax" {
		t.Errorf("samesite = %q", m["session.cookie_samesite"])
	}
	if _, ok := m["[PHP]"]; ok {
		t.Errorf("section header stored as key")
	}
	if _, ok := m["comment line"]; ok {
		t.Errorf("comment parsed as key")
	}
}

func TestParseFPMPools(t *testing.T) {
	text := `; pool config
[www]
user = www-data
group = www-data
listen = /run/php/php8.1-fpm.sock
pm = dynamic
php_admin_value[open_basedir] = /var/www/html:/tmp

[isolated]
user = "site1"
group = 'site1'
listen = /run/php/nebula-shield-site1.sock
php_admin_value[disable_functions] = exec,system
`
	one := ParseFPMPool(text)
	if one["name"] != "www" || one["user"] != "www-data" || one["listen"] != "/run/php/php8.1-fpm.sock" {
		t.Fatalf("ParseFPMPool = %v", one)
	}
	if one["php_admin_value[open_basedir]"] != "/var/www/html:/tmp" {
		t.Fatalf("open_basedir = %q", one["php_admin_value[open_basedir]"])
	}
	pools := ParseFPMPools(text)
	if len(pools) != 2 {
		t.Fatalf("pools = %d", len(pools))
	}
	if pools[1]["name"] != "isolated" || pools[1]["user"] != "site1" || pools[1]["group"] != "site1" {
		t.Fatalf("second pool = %v", pools[1])
	}
	if pools[1]["php_admin_value[disable_functions]"] != "exec,system" {
		t.Fatalf("disable = %q", pools[1]["php_admin_value[disable_functions]"])
	}
	if got := ParseFPMPool("; empty\n"); len(got) != 0 {
		t.Fatalf("empty parse = %v", got)
	}
}

func TestPHPVersionHelpers(t *testing.T) {
	if maj, min, pat := ParsePHPVersion("8.1.27"); maj != 8 || min != 1 || pat != 27 {
		t.Errorf("got %d.%d.%d", maj, min, pat)
	}
	if maj, min, _ := ParsePHPVersion("7.4.3-1ubuntu2"); maj != 7 || min != 4 {
		t.Errorf("got %d.%d", maj, min)
	}
	if !PHPVersionEOL("7.4.3") || !PHPVersionEOL("8.0.30") {
		t.Errorf("expected EOL")
	}
	if PHPVersionEOL("8.1.0") || PHPVersionEOL("8.3.5") {
		t.Errorf("unexpected EOL")
	}
	if PHPVersionEOL("") {
		t.Errorf("empty version should not be EOL")
	}
	if got := parsePHPVersionOutput("PHP 8.2.10 (cli) (built: Sep 1 2023)"); got != "8.2.10" {
		t.Errorf("parsePHPVersionOutput = %q", got)
	}
	if got := ParsePHPVersionFirst("8.1.27\n"); got != "8.1.27" {
		t.Errorf("ParsePHPVersionFirst = %q", got)
	}
}

func TestPHPSettingsFromIni(t *testing.T) {
	ini := ParsePHPIni(`
expose_php = On
display_errors = On
allow_url_include = On
allow_url_fopen = 1
disable_functions =
open_basedir =
upload_max_filesize = 64M
post_max_size = 128M
session.cookie_httponly = Off
session.cookie_secure = 0
session.cookie_samesite = Strict
file_uploads = On
`)
	s := PHPSettingsFromIni(ini)
	if !s.ExposePhp || !s.DisplayErrors || !s.AllowURLInclude || !s.AllowURLFopen {
		t.Errorf("bool settings wrong: %+v", s)
	}
	if len(s.DisableFunctions) != 0 || s.OpenBasedir != "" {
		t.Errorf("disable/open_basedir should be empty: %+v", s)
	}
	if s.UploadMaxFilesize != "64M" || s.PostMaxSize != "128M" {
		t.Errorf("sizes = %q %q", s.UploadMaxFilesize, s.PostMaxSize)
	}
	if s.SessionCookieHttponly || s.SessionCookieSecure {
		t.Errorf("cookie flags should be false")
	}
	if !s.FileUploads || s.SessionCookieSamesite != "Strict" {
		t.Errorf("file uploads/samesite = %v %q", s.FileUploads, s.SessionCookieSamesite)
	}
	// Defaults on empty ini.
	def := PHPSettingsFromIni(map[string]string{})
	if !def.ExposePhp || !def.AllowURLFopen || def.AllowURLInclude || def.DisplayErrors || !def.FileUploads {
		t.Errorf("defaults = %+v", def)
	}
}

func TestBuildPHPFindings(t *testing.T) {
	bad := PHPSettings{
		ExposePhp: true, DisplayErrors: true, AllowURLInclude: true, AllowURLFopen: true,
		DisableFunctions: []string{}, OpenBasedir: "",
		SessionCookieHttponly: false, SessionCookieSecure: false,
	}
	findings := BuildPHPFindings(bad, false)
	byID := map[string]PHPFinding{}
	for _, f := range findings {
		byID[f.ID] = f
	}
	for _, id := range []string{"expose_php", "display_errors", "allow_url_include", "allow_url_fopen", "open_basedir", "session.cookie_httponly", "disable_functions"} {
		f, ok := byID[id]
		if !ok {
			t.Errorf("missing finding %s", id)
			continue
		}
		if !f.Fixable || f.Severity == "" || f.Title == "" || f.Expected == "" {
			t.Errorf("incomplete finding %+v", f)
		}
	}
	if byID["expose_php"].Severity != "medium" {
		t.Errorf("expose_php severity = %q", byID["expose_php"].Severity)
	}
	if byID["display_errors"].Severity != "high" || byID["allow_url_include"].Severity != "high" {
		t.Errorf("high severities wrong")
	}
	if byID["allow_url_fopen"].Severity != "medium" || byID["open_basedir"].Severity != "medium" || byID["session.cookie_httponly"].Severity != "medium" {
		t.Errorf("medium severities wrong")
	}
	if byID["disable_functions"].Severity != "low" {
		t.Errorf("disable_functions severity = %q", byID["disable_functions"].Severity)
	}
	if _, ok := byID["session.cookie_secure"]; ok {
		t.Errorf("cookie_secure should only be reported when ssl is true")
	}
	// With SSL, cookie_secure appears as low.
	withSSL := map[string]PHPFinding{}
	for _, f := range BuildPHPFindings(bad, true) {
		withSSL[f.ID] = f
	}
	if f, ok := withSSL["session.cookie_secure"]; !ok || f.Severity != "low" || !f.Fixable {
		t.Errorf("cookie_secure ssl finding = %+v ok=%v", f, ok)
	}
	// Good config yields no findings.
	good := PHPSettings{
		ExposePhp: false, DisplayErrors: false, AllowURLInclude: false, AllowURLFopen: false,
		DisableFunctions: []string{"exec"}, OpenBasedir: "/var/www/",
		SessionCookieHttponly: true, SessionCookieSecure: true,
	}
	if got := BuildPHPFindings(good, true); len(got) != 0 {
		t.Errorf("good config findings = %+v", got)
	}
}

func TestBuildPHPFixIni(t *testing.T) {
	content, applied, err := BuildPHPFixIni([]string{"display_errors", "expose_php", "disable_functions", "open_basedir"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	for _, want := range []string{
		"expose_php = Off",
		"display_errors = Off",
		"open_basedir = /var/www/",
		"disable_functions = exec,passthru,shell_exec,system,proc_open,popen,curl_multi_exec,parse_ini_file,show_source",
	} {
		if !strings.Contains(content, want) {
			t.Errorf("fix ini missing %q:\n%s", want, content)
		}
	}
	if len(applied) != 4 {
		t.Errorf("applied = %v", applied)
	}
	// Output order is deterministic.
	if !strings.HasPrefix(content, "; Managed by NEBULA server-shield") {
		t.Errorf("missing header:\n%s", content)
	}
	if _, _, err := BuildPHPFixIni([]string{"nope"}); err == nil {
		t.Errorf("expected error for unknown id")
	}
	if _, _, err := BuildPHPFixIni(nil); err == nil {
		t.Errorf("expected error for empty ids")
	}
	// The generated ini parses back into safe values via conf.d merge order.
	parsed := ParsePHPIni(content)
	if parsed["expose_php"] != "Off" || parsed["display_errors"] != "Off" || parsed["open_basedir"] != "/var/www/" {
		t.Errorf("parsed fix ini = %v", parsed)
	}
}

func TestBuildFPMPool(t *testing.T) {
	site := testSite()
	content, err := BuildFPMPool(site, PoolOptions{})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	for _, want := range []string{
		"[nebula-shield-example_com]",
		"user = www-data",
		"group = www-data",
		"listen = /run/php/nebula-shield-example-com.sock",
		"php_admin_value[open_basedir] = /var/www/example:/tmp",
		"php_admin_value[disable_functions] = exec,passthru,shell_exec,system,proc_open,popen",
		"php_admin_value[upload_tmp_dir] = /var/lib/php/nebula-shield/example-com",
	} {
		if !strings.Contains(content, want) {
			t.Errorf("pool missing %q:\n%s", want, content)
		}
	}
	m := ParseFPMPool(content)
	if m["name"] != "nebula-shield-example_com" || m["user"] != "www-data" {
		t.Errorf("parsed pool = %v", m)
	}
	// Custom options.
	no := false
	yes := true
	custom, err := BuildFPMPool(site, PoolOptions{User: "siteuser", DisableFunctions: []string{"exec", "system"}, OpenBasedir: &yes, RestrictUpload: &no})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(custom, "user = siteuser") || !strings.Contains(custom, "disable_functions] = exec,system") {
		t.Errorf("custom pool:\n%s", custom)
	}
	if strings.Contains(custom, "upload_tmp_dir") {
		t.Errorf("upload_tmp_dir should be omitted when restrictUpload=false")
	}
	noBasedir, err := BuildFPMPool(site, PoolOptions{OpenBasedir: &no})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(noBasedir, "php_admin_value[open_basedir]") {
		t.Errorf("open_basedir should be omitted when openBasedir=false")
	}
	// Validation.
	if _, err := BuildFPMPool(site, PoolOptions{User: "bad user; rm -rf /"}); err == nil {
		t.Errorf("expected invalid user error")
	}
	if _, err := BuildFPMPool(site, PoolOptions{DisableFunctions: []string{"exec; system"}}); err == nil {
		t.Errorf("expected invalid function error")
	}
	badSite := WebSite{ID: "x", Key: "x", Root: ""}
	if _, err := BuildFPMPool(badSite, PoolOptions{}); err == nil {
		t.Errorf("expected missing root error")
	}
	injectRoot := WebSite{ID: "x", Key: "x", Root: "/var/www/x\nuser = root"}
	if _, err := BuildFPMPool(injectRoot, PoolOptions{}); err == nil {
		t.Errorf("expected newline root rejection")
	}
}

func TestScanPHPContent(t *testing.T) {
	content := `<?php
$f = $_GET['fn'];
$f('arg');
include($template);
$cb = 'strlen';
echo $cb('abc');
echo "ok";
`
	hits := ScanPHPContent("index.php", content)
	rules := map[string]bool{}
	for _, h := range hits {
		rules[h.Rule] = true
	}
	for _, want := range []string{"variable-function", "dynamic-include-var"} {
		if !rules[want] {
			t.Errorf("missing rule %s in %+v", want, hits)
		}
	}
	// Webshell rules remain active.
	ws := ScanPHPContent("shell.php", "<?php eval($_POST['x']); ?>")
	if len(ws) == 0 || ws[0].Rule != "eval-with-input" {
		t.Errorf("webshell rule missing: %+v", ws)
	}
	// variable-function requires the superglobal call pattern.
	if h := ScanPHPContent("clean.php", "<?php echo $name; function foo() {} $x = 1;"); len(h) != 0 {
		t.Errorf("clean php flagged: %+v", h)
	}
}

func TestLoadPHPIniFilesOverrideOrder(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, filepath.Join(root, "etc", "php", "8.1", "fpm", "php.ini"), "expose_php = On\ndisplay_errors = On\n")
	writeTestFile(t, filepath.Join(root, "etc", "php", "8.1", "fpm", "conf.d", "10-mysqlnd.ini"), "; nothing\nexpose_php = On\n")
	writeTestFile(t, filepath.Join(root, "etc", "php", "8.1", "fpm", "conf.d", "99-nebula-shield.ini"), "expose_php = Off\n")
	ini, found, _ := loadPHPIniFiles(root, "8.1")
	if !found {
		t.Fatal("ini not found")
	}
	if ini["expose_php"] != "Off" {
		t.Errorf("conf.d override not applied: %q", ini["expose_php"])
	}
	if ini["display_errors"] != "On" {
		t.Errorf("php.ini value lost: %q", ini["display_errors"])
	}
	// Missing version yields empty map.
	if _, found, _ := loadPHPIniFiles(root, "9.9"); found {
		t.Errorf("unexpected ini for 9.9")
	}
}

func TestPHPStatusFromFakeRoot(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, filepath.Join(root, "etc", "php", "8.1", "fpm", "php.ini"), "expose_php = On\ndisplay_errors = On\nallow_url_include = Off\nallow_url_fopen = On\nsession.cookie_httponly = Off\n")
	writeTestFile(t, filepath.Join(root, "etc", "php", "8.1", "fpm", "pool.d", "www.conf"), "[www]\nuser = www-data\ngroup = www-data\nlisten = /run/php/php8.1-fpm.sock\nphp_admin_value[open_basedir] = /var/www/html\n")
	writeTestFile(t, filepath.Join(root, "etc", "php", "7.4", "fpm", "php.ini"), "expose_php = Off\n")
	t.Setenv("NEBULA_SHIELD_FAKE", "1")
	t.Setenv("NEBULA_SHIELD_ROOT", root)
	a := NewApp(builtinDepsForTest(t))
	st := a.PHPStatus(t.Context())
	if !st.Available || !st.Installed {
		t.Fatalf("expected available: %+v", st)
	}
	if st.Version != "8.1" {
		t.Fatalf("expected highest version 8.1, got %q", st.Version)
	}
	if st.IniFile != "/etc/php/8.1/fpm/php.ini" {
		t.Errorf("iniFile = %q", st.IniFile)
	}
	if st.EOL {
		t.Errorf("8.1 should not be EOL")
	}
	if len(st.Pools) != 1 || st.Pools[0].Name != "www" || st.Pools[0].User != "www-data" || st.Pools[0].Root != "/var/www/html" {
		t.Errorf("pools = %+v", st.Pools)
	}
	if !st.Settings.ExposePhp || !st.Settings.DisplayErrors || st.Settings.AllowURLInclude {
		t.Errorf("settings = %+v", st.Settings)
	}
	// conf.d fix overrides php.ini in subsequent status.
	writeTestFile(t, filepath.Join(root, "etc", "php", "8.1", "fpm", "conf.d", "99-nebula-shield.ini"), "expose_php = Off\ndisplay_errors = Off\n")
	st2 := a.PHPStatus(t.Context())
	if st2.Settings.ExposePhp || st2.Settings.DisplayErrors {
		t.Errorf("conf.d override not reflected: %+v", st2.Settings)
	}
	// Missing environment.
	emptyRoot := t.TempDir()
	t.Setenv("NEBULA_SHIELD_ROOT", emptyRoot)
	a2 := NewApp(builtinDepsForTest(t))
	st3 := a2.PHPStatus(t.Context())
	if st3.Available || st3.Installed {
		t.Errorf("expected unavailable: %+v", st3)
	}
}

func TestPHPVersionDetectionFromFakeRunner(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, filepath.Join(root, "fake", "php_-r.out"), "8.3.6")
	t.Setenv("NEBULA_SHIELD_FAKE", "1")
	t.Setenv("NEBULA_SHIELD_ROOT", root)
	a := NewApp(builtinDepsForTest(t))
	if v := a.detectPHPVersion(t.Context()); v != "8.3.6" {
		t.Fatalf("detectPHPVersion = %q", v)
	}
	_ = os.Remove(filepath.Join(root, "fake", "php_-r.out"))
	writeTestFile(t, filepath.Join(root, "etc", "php", "8.2", "fpm", "php.ini"), "expose_php = Off\n")
	if v := a.detectPHPVersion(t.Context()); v != "8.2" {
		t.Fatalf("detectPHPVersion fallback = %q", v)
	}
}
