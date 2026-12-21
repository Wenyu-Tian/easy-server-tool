package servershield

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

/* ------------------------------ ini / pool parsers ------------------------------ */

// stripINIInlineComment removes an unquoted trailing "; comment" from a value.
func stripINIInlineComment(v string) string {
	v = strings.TrimSpace(v)
	var quote byte
	for i := 0; i < len(v); i++ {
		c := v[i]
		if quote == 0 {
			if c == '"' || c == '\'' {
				quote = c
				continue
			}
			if c == ';' {
				return strings.TrimSpace(v[:i])
			}
		} else if c == quote {
			quote = 0
		}
	}
	return v
}

// unquoteINIValue strips one layer of matching surrounding quotes.
func unquoteINIValue(v string) string {
	v = strings.TrimSpace(v)
	if len(v) >= 2 {
		if (v[0] == '"' && v[len(v)-1] == '"') || (v[0] == '\'' && v[len(v)-1] == '\'') {
			return v[1 : len(v)-1]
		}
	}
	return v
}

// ParsePHPIni parses a php.ini style text into a lowercase-key/value map.
// Sections and ";" comments are ignored; quoted values are unquoted.
func ParsePHPIni(text string) map[string]string {
	out := map[string]string{}
	text = strings.ReplaceAll(text, "\r\n", "\n")
	for _, raw := range strings.Split(text, "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, ";") || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			continue
		}
		eq := strings.IndexByte(line, '=')
		if eq <= 0 {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(line[:eq]))
		if key == "" {
			continue
		}
		val := unquoteINIValue(stripINIInlineComment(line[eq+1:]))
		out[key] = val
	}
	return out
}

// ParseFPMPools parses every [pool] section of an FPM pool file. Each map
// contains the pool name under "name" plus lowercase directive keys.
func ParseFPMPools(text string) []map[string]string {
	var pools []map[string]string
	var cur map[string]string
	text = strings.ReplaceAll(text, "\r\n", "\n")
	for _, raw := range strings.Split(text, "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, ";") || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			name := strings.TrimSpace(line[1 : len(line)-1])
			cur = map[string]string{"name": name}
			pools = append(pools, cur)
			continue
		}
		if cur == nil {
			cur = map[string]string{"name": ""}
			pools = append(pools, cur)
		}
		eq := strings.IndexByte(line, '=')
		if eq <= 0 {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(line[:eq]))
		cur[key] = unquoteINIValue(stripINIInlineComment(line[eq+1:]))
	}
	return pools
}

// ParseFPMPool parses the first pool in text (see ParseFPMPools).
func ParseFPMPool(text string) map[string]string {
	pools := ParseFPMPools(text)
	if len(pools) == 0 {
		return map[string]string{}
	}
	return pools[0]
}

/* ------------------------------ PHP version & status ------------------------------ */

// PHPPool describes one PHP-FPM pool.
type PHPPool struct {
	Name   string `json:"name"`
	User   string `json:"user"`
	Group  string `json:"group"`
	Listen string `json:"listen"`
	Root   string `json:"root,omitempty"`
	File   string `json:"file,omitempty"`
}

// PHPSettings is the effective PHP security-relevant configuration.
type PHPSettings struct {
	ExposePhp             bool     `json:"exposePhp"`
	DisplayErrors         bool     `json:"displayErrors"`
	DisplayStartupErrors  bool     `json:"displayStartupErrors"`
	AllowURLFopen         bool     `json:"allowUrlFopen"`
	AllowURLInclude       bool     `json:"allowUrlInclude"`
	DisableFunctions      []string `json:"disableFunctions"`
	OpenBasedir           string   `json:"openBasedir"`
	UploadMaxFilesize     string   `json:"uploadMaxFilesize"`
	PostMaxSize           string   `json:"postMaxSize"`
	SessionCookieHttponly bool     `json:"sessionCookieHttponly"`
	SessionCookieSecure   bool     `json:"sessionCookieSecure"`
	SessionCookieSamesite string   `json:"sessionCookieSamesite"`
	FileUploads           bool     `json:"fileUploads"`
}

// PHPStatus is the API object of GET /php/status.
type PHPStatus struct {
	Available bool        `json:"available"`
	Installed bool        `json:"installed"`
	Version   string      `json:"version"`
	EOL       bool        `json:"eol"`
	FPMActive bool        `json:"fpmActive"`
	IniFile   string      `json:"iniFile"`
	Pools     []PHPPool   `json:"pools"`
	Settings  PHPSettings `json:"settings"`
	Note      string      `json:"note,omitempty"`
}

// ParsePHPVersion splits "8.1.2" into major/minor/patch.
func ParsePHPVersion(v string) (major, minor, patch int) {
	v = strings.TrimSpace(v)
	v = strings.TrimPrefix(strings.ToLower(v), "php")
	v = strings.TrimSpace(v)
	// Trim distro suffixes such as 8.1.2-1ubuntu2 or 8.1.2RC1.
	if i := strings.IndexAny(v, "-~+ \t"); i >= 0 {
		v = v[:i]
	}
	clean := make([]byte, 0, len(v))
	for i := 0; i < len(v); i++ {
		if (v[i] >= '0' && v[i] <= '9') || v[i] == '.' {
			clean = append(clean, v[i])
		} else {
			break
		}
	}
	parts := strings.Split(strings.Trim(string(clean), "."), ".")
	if len(parts) > 0 {
		major, _ = strconv.Atoi(parts[0])
	}
	if len(parts) > 1 {
		minor, _ = strconv.Atoi(parts[1])
	}
	if len(parts) > 2 {
		patch, _ = strconv.Atoi(parts[2])
	}
	return
}

// PHPVersionEOL reports whether a PHP version is end-of-life (below 8.1).
func PHPVersionEOL(version string) bool {
	major, minor, _ := ParsePHPVersion(version)
	if major == 0 {
		return false
	}
	return major < 8 || (major == 8 && minor < 1)
}

// phpIniBool interprets php.ini boolean values (On/Off/1/0/true/false/yes/no).
func phpIniBool(v string, def bool) bool {
	s := strings.ToLower(strings.TrimSpace(v))
	switch s {
	case "":
		return def
	case "on", "1", "true", "yes":
		return true
	case "off", "0", "false", "no", "none":
		return false
	}
	return def
}

// PHPSettingsFromIni builds effective settings from a parsed ini map.
func PHPSettingsFromIni(ini map[string]string) PHPSettings {
	get := func(k string) string { return strings.TrimSpace(ini[strings.ToLower(k)]) }
	s := PHPSettings{
		ExposePhp:             phpIniBool(get("expose_php"), true),
		DisplayErrors:         phpIniBool(get("display_errors"), false),
		DisplayStartupErrors:  phpIniBool(get("display_startup_errors"), false),
		AllowURLFopen:         phpIniBool(get("allow_url_fopen"), true),
		AllowURLInclude:       phpIniBool(get("allow_url_include"), false),
		DisableFunctions:      []string{},
		OpenBasedir:           get("open_basedir"),
		UploadMaxFilesize:     phpOrDefault(get("upload_max_filesize"), "2M"),
		PostMaxSize:           phpOrDefault(get("post_max_size"), "8M"),
		SessionCookieHttponly: phpIniBool(get("session.cookie_httponly"), false),
		SessionCookieSecure:   phpIniBool(get("session.cookie_secure"), false),
		SessionCookieSamesite: get("session.cookie_samesite"),
		FileUploads:           phpIniBool(get("file_uploads"), true),
	}
	if df := get("disable_functions"); df != "" {
		for _, f := range strings.Split(df, ",") {
			if f = strings.TrimSpace(f); f != "" {
				s.DisableFunctions = append(s.DisableFunctions, f)
			}
		}
	}
	return s
}

func phpOrDefault(v, def string) string {
	if strings.TrimSpace(v) == "" {
		return def
	}
	return v
}

// loadPHPIniFiles merges php.ini with conf.d/*.ini overrides (sorted).
func loadPHPIniFiles(hostRoot, version string) (map[string]string, bool, []string) {
	iniVirtual := "/etc/php/" + version + "/fpm/php.ini"
	joined := map[string]string{}
	found := false
	if version != "" {
		if data, err := os.ReadFile(joinHostRoot(hostRoot, iniVirtual)); err == nil {
			found = true
			for k, v := range ParsePHPIni(string(data)) {
				joined[k] = v
			}
		}
		confDir := joinHostRoot(hostRoot, "/etc/php/"+version+"/fpm/conf.d")
		entries, _ := os.ReadDir(confDir)
		var names []string
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(strings.ToLower(e.Name()), ".ini") {
				continue
			}
			names = append(names, e.Name())
		}
		sort.Strings(names)
		for _, n := range names {
			if data, err := os.ReadFile(filepath.Join(confDir, n)); err == nil {
				for k, v := range ParsePHPIni(string(data)) {
					joined[k] = v
				}
			}
		}
	}
	return joined, found, nil
}

func joinHostRoot(hostRoot, virtual string) string {
	if hostRoot == "" {
		return filepath.FromSlash(virtual)
	}
	return filepath.Join(hostRoot, filepath.FromSlash(strings.TrimPrefix(virtual, "/")))
}

// detectPHPVersion finds the installed PHP version from the binary, fake
// fixtures or /etc/php/<ver> directories.
func (a *App) detectPHPVersion(ctx context.Context) string {
	hostRoot := a.rootDir()
	// 优先使用文件系统中存在的 /etc/php/<major.minor> 目录（Debian/Ubuntu 布局），
	// CLI 的完整版本（8.1.2）未必等于配置目录名（8.1）。
	if dir := bestPHPConfigDir(hostRoot); dir != "" {
		return dir
	}
	if res := a.run(ctx, "php", "-r", "echo PHP_VERSION;"); res.OK() {
		if v := ParsePHPVersionFirst(res.Stdout); v != "" {
			return v
		}
	}
	if res := a.run(ctx, "php", "-v"); res.OK() {
		if v := parsePHPVersionOutput(res.Stdout); v != "" {
			return v
		}
	}
	return ""
}

var phpVersionDirRe = regexp.MustCompile(`^\d+\.\d+$`)

// bestPHPConfigDir returns the highest /etc/php/<major.minor> directory name.
func bestPHPConfigDir(hostRoot string) string {
	entries, err := os.ReadDir(joinHostRoot(hostRoot, "/etc/php"))
	if err != nil {
		return ""
	}
	best := ""
	bmaj, bmin := -1, -1
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		name := e.Name()
		if !phpVersionDirRe.MatchString(name) {
			continue
		}
		parts := strings.Split(name, ".")
		maj, _ := strconv.Atoi(parts[0])
		min, _ := strconv.Atoi(parts[1])
		if maj > bmaj || (maj == bmaj && min > bmin) {
			best = name
			bmaj, bmin = maj, min
		}
	}
	return best
}

// ParsePHPVersionFirst extracts a dotted version from text like "8.1.2".
func ParsePHPVersionFirst(s string) string {
	re := regexp.MustCompile(`\d+\.\d+(?:\.\d+)?`)
	return re.FindString(strings.TrimSpace(s))
}

// parsePHPVersionOutput extracts the version from `php -v` output.
func parsePHPVersionOutput(out string) string {
	re := regexp.MustCompile(`(?i)PHP\s+(\d+\.\d+(?:\.\d+)?)`)
	if m := re.FindStringSubmatch(out); len(m) > 1 {
		return m[1]
	}
	return ""
}

// PHPStatus collects the PHP environment status (GET /php/status).
func (a *App) PHPStatus(ctx context.Context) PHPStatus {
	ctx = ssOctx(ctx)
	hostRoot := a.rootDir()
	version := a.detectPHPVersion(ctx)
	status := PHPStatus{
		Version: version,
		IniFile: "",
		Pools:   []PHPPool{},
	}
	if version != "" {
		status.IniFile = "/etc/php/" + version + "/fpm/php.ini"
	}
	ini, iniFound, _ := loadPHPIniFiles(hostRoot, version)
	_, iniStatErr := os.Stat(joinHostRoot(hostRoot, status.IniFile))
	if status.IniFile != "" && iniStatErr == nil {
		iniFound = true
	}
	// Pool discovery.
	if version != "" {
		poolDir := joinHostRoot(hostRoot, "/etc/php/"+version+"/fpm/pool.d")
		entries, _ := os.ReadDir(poolDir)
		var names []string
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(strings.ToLower(e.Name()), ".conf") {
				continue
			}
			names = append(names, e.Name())
		}
		sort.Strings(names)
		for _, n := range names {
			data, err := os.ReadFile(filepath.Join(poolDir, n))
			if err != nil {
				continue
			}
			for _, pm := range ParseFPMPools(string(data)) {
				if pm["name"] == "" {
					continue
				}
				root := pm["php_admin_value[open_basedir]"]
				if root == "" {
					root = pm["php_value[open_basedir]"]
				}
				status.Pools = append(status.Pools, PHPPool{
					Name:   pm["name"],
					User:   pm["user"],
					Group:  pm["group"],
					Listen: pm["listen"],
					Root:   root,
					File:   "/etc/php/" + version + "/fpm/pool.d/" + n,
				})
			}
		}
	}
	status.Installed = version != "" || iniFound
	status.Available = status.Installed
	status.EOL = PHPVersionEOL(version)
	status.Settings = PHPSettingsFromIni(ini)

	// FPM service state.
	fpmActive := false
	for _, unit := range phpFPMUnits(version) {
		if res := a.run(ctx, "systemctl", "is-active", unit); res.OK() && strings.TrimSpace(res.Stdout) == "active" {
			fpmActive = true
			break
		}
	}
	status.FPMActive = fpmActive
	if platform := a.platform(); platform == "windows" && !status.Installed {
		status.Note = "未检测到 PHP 环境（Windows 宿主仅支持读取已安装 PHP 的配置）"
	} else if !status.Installed {
		status.Note = "未检测到 PHP 环境（未找到 /etc/php/<版本>/fpm/php.ini）"
	}
	return status
}

// phpFPMUnits returns candidate systemd unit names for PHP-FPM.
func phpFPMUnits(version string) []string {
	if version == "" {
		return []string{"php-fpm", "php8.2-fpm", "php8.1-fpm"}
	}
	short := version
	if parts := strings.Split(version, "."); len(parts) >= 2 {
		short = parts[0] + "." + parts[1]
	}
	return []string{"php" + short + "-fpm", "php-fpm"}
}

/* ------------------------------ PHP findings & fixes ------------------------------ */

// PHPFinding is one dangerous PHP configuration item.
type PHPFinding struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Severity    string `json:"severity"`
	Current     string `json:"current"`
	Expected    string `json:"expected"`
	Fixable     bool   `json:"fixable"`
	Directive   string `json:"directive,omitempty"`
	Recommended string `json:"recommended,omitempty"`
}

// DefaultSafeDisableFunctions is the disable_functions list applied by fixes/pools.
var DefaultSafeDisableFunctions = []string{
	"exec", "passthru", "shell_exec", "system", "proc_open", "popen",
	"curl_multi_exec", "parse_ini_file", "show_source",
}

// BuildPHPFindings evaluates dangerous php.ini settings. ssl controls whether
// session.cookie_secure is reported (only relevant when HTTPS is used).
func BuildPHPFindings(s PHPSettings, ssl bool) []PHPFinding {
	out := []PHPFinding{}
	if s.ExposePhp {
		out = append(out, PHPFinding{
			ID: "expose_php", Title: "PHP 版本信息暴露（expose_php=On）", Severity: "medium",
			Current: "expose_php = On", Expected: "expose_php = Off", Fixable: true,
			Directive: "expose_php", Recommended: "expose_php = Off",
		})
	}
	if s.DisplayErrors {
		out = append(out, PHPFinding{
			ID: "display_errors", Title: "错误信息直接输出（display_errors=On）", Severity: "high",
			Current: "display_errors = On", Expected: "display_errors = Off", Fixable: true,
			Directive: "display_errors", Recommended: "display_errors = Off",
		})
	}
	if s.AllowURLInclude {
		out = append(out, PHPFinding{
			ID: "allow_url_include", Title: "允许远程文件包含（allow_url_include=On）", Severity: "high",
			Current: "allow_url_include = On", Expected: "allow_url_include = Off", Fixable: true,
			Directive: "allow_url_include", Recommended: "allow_url_include = Off",
		})
	}
	if s.AllowURLFopen {
		out = append(out, PHPFinding{
			ID: "allow_url_fopen", Title: "允许远程 URL 文件访问（allow_url_fopen=On）", Severity: "medium",
			Current: "allow_url_fopen = On", Expected: "allow_url_fopen = Off", Fixable: true,
			Directive: "allow_url_fopen", Recommended: "allow_url_fopen = Off",
		})
	}
	if strings.TrimSpace(s.OpenBasedir) == "" {
		out = append(out, PHPFinding{
			ID: "open_basedir", Title: "未设置 open_basedir 目录限制", Severity: "medium",
			Current: "(空)", Expected: "/var/www/", Fixable: true,
			Directive: "open_basedir", Recommended: "open_basedir = /var/www/",
		})
	}
	if !s.SessionCookieHttponly {
		out = append(out, PHPFinding{
			ID: "session.cookie_httponly", Title: "Session Cookie 未启用 HttpOnly", Severity: "medium",
			Current: "session.cookie_httponly = Off", Expected: "session.cookie_httponly = On", Fixable: true,
			Directive: "session.cookie_httponly", Recommended: "session.cookie_httponly = 1",
		})
	}
	if ssl && !s.SessionCookieSecure {
		out = append(out, PHPFinding{
			ID: "session.cookie_secure", Title: "Session Cookie 未启用 Secure", Severity: "low",
			Current: "session.cookie_secure = Off", Expected: "session.cookie_secure = On", Fixable: true,
			Directive: "session.cookie_secure", Recommended: "session.cookie_secure = 1",
		})
	}
	if len(s.DisableFunctions) == 0 {
		out = append(out, PHPFinding{
			ID: "disable_functions", Title: "未禁用危险函数（disable_functions 为空）", Severity: "low",
			Current: "(空)", Expected: strings.Join(DefaultSafeDisableFunctions, ","), Fixable: true,
			Directive: "disable_functions", Recommended: "disable_functions = " + strings.Join(DefaultSafeDisableFunctions, ","),
		})
	}
	return out
}

// phpFixLines maps fixable finding ids to the ini directives written by POST /php/fix.
var phpFixLines = map[string]string{
	"expose_php":              "expose_php = Off",
	"display_errors":          "display_errors = Off",
	"allow_url_include":       "allow_url_include = Off",
	"allow_url_fopen":         "allow_url_fopen = Off",
	"open_basedir":            "open_basedir = /var/www/",
	"session.cookie_httponly": "session.cookie_httponly = 1",
	"session.cookie_secure":   "session.cookie_secure = 1",
	"disable_functions":       "disable_functions = " + strings.Join(DefaultSafeDisableFunctions, ","),
}

// phpFixOrder fixes the output order of directives.
var phpFixOrder = []string{
	"expose_php", "display_errors", "allow_url_include", "allow_url_fopen",
	"open_basedir", "session.cookie_httponly", "session.cookie_secure", "disable_functions",
}

// BuildPHPFixIni returns the content of 99-nebula-shield.ini for the selected
// findings.
func BuildPHPFixIni(ids []string) (string, []string, error) {
	want := map[string]bool{}
	for _, raw := range ids {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if _, ok := phpFixLines[id]; !ok {
			return "", nil, fmt.Errorf("未知的修复项：%s", id)
		}
		want[id] = true
	}
	if len(want) == 0 {
		return "", nil, errors.New("请选择要修复的配置项")
	}
	var b strings.Builder
	b.WriteString("; Managed by NEBULA server-shield (PHP 安全加固)\n")
	b.WriteString("; 此文件写入 /etc/php/<版本>/fpm/conf.d/99-nebula-shield.ini，请勿手工修改。\n")
	applied := []string{}
	for _, id := range phpFixOrder {
		if want[id] {
			b.WriteString(phpFixLines[id] + "\n")
			applied = append(applied, id)
		}
	}
	return b.String(), applied, nil
}

/* ------------------------------ FPM pool builder ------------------------------ */

// PoolOptions configures the generated FPM pool.
type PoolOptions struct {
	User             string   `json:"user"`
	DisableFunctions []string `json:"disableFunctions"`
	OpenBasedir      *bool    `json:"openBasedir"`
	RestrictUpload   *bool    `json:"restrictUpload"`
}

var phpUserNameRe = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`)
var phpFuncNameRe = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]*$`)

// FMP pool default disable list.
var DefaultPoolDisableFunctions = []string{"exec", "passthru", "shell_exec", "system", "proc_open", "popen"}

// BuildFPMPool generates the FPM pool content for a site.
func BuildFPMPool(site WebSite, opts PoolOptions) (string, error) {
	slug := site.ID
	key := site.Key
	if key == "" {
		key = nginxKeyFor(slug)
	}
	user := strings.TrimSpace(opts.User)
	if user == "" {
		user = "www-data"
	}
	if !phpUserNameRe.MatchString(user) {
		return "", errors.New("用户名不合法")
	}
	root := strings.TrimSpace(site.Root)
	if root == "" || !strings.HasPrefix(root, "/") || strings.ContainsAny(root, "\n\r\x00;") {
		return "", errors.New("站点根目录不合法，无法生成 open_basedir")
	}
	root = strings.TrimRight(root, "/")
	if root == "" {
		root = "/"
	}
	funcs := opts.DisableFunctions
	if len(funcs) == 0 {
		funcs = DefaultPoolDisableFunctions
	}
	cleanFuncs := make([]string, 0, len(funcs))
	seen := map[string]bool{}
	for _, f := range funcs {
		f = strings.TrimSpace(f)
		if f == "" {
			continue
		}
		if !phpFuncNameRe.MatchString(f) {
			return "", fmt.Errorf("禁用函数名不合法：%s", f)
		}
		if !seen[f] {
			seen[f] = true
			cleanFuncs = append(cleanFuncs, f)
		}
	}
	openBasedir := true
	if opts.OpenBasedir != nil {
		openBasedir = *opts.OpenBasedir
	}
	restrictUpload := true
	if opts.RestrictUpload != nil {
		restrictUpload = *opts.RestrictUpload
	}
	var b strings.Builder
	fmt.Fprintf(&b, "; Managed by NEBULA server-shield (PHP-FPM pool for site %s)\n", slug)
	b.WriteString("; 站点隔离池：独立运行用户、目录限制与上传目录，请勿手工修改。\n")
	fmt.Fprintf(&b, "[nebula-shield-%s]\n", key)
	fmt.Fprintf(&b, "user = %s\n", user)
	fmt.Fprintf(&b, "group = %s\n", user)
	fmt.Fprintf(&b, "listen = /run/php/nebula-shield-%s.sock\n", slug)
	b.WriteString("listen.owner = www-data\n")
	b.WriteString("listen.group = www-data\n")
	b.WriteString("listen.mode = 0660\n")
	b.WriteString("pm = dynamic\n")
	b.WriteString("pm.max_children = 10\n")
	b.WriteString("pm.start_servers = 2\n")
	b.WriteString("pm.min_spare_servers = 1\n")
	b.WriteString("pm.max_spare_servers = 3\n")
	if openBasedir {
		fmt.Fprintf(&b, "php_admin_value[open_basedir] = %s:/tmp\n", root)
	}
	if len(cleanFuncs) > 0 {
		fmt.Fprintf(&b, "php_admin_value[disable_functions] = %s\n", strings.Join(cleanFuncs, ","))
	}
	if restrictUpload {
		fmt.Fprintf(&b, "php_admin_value[upload_tmp_dir] = /var/lib/php/nebula-shield/%s\n", slug)
	}
	return b.String(), nil
}

/* ------------------------------ PHP config apply ------------------------------ */

// phpConfigError marks a failed php-fpm -t validation.
type phpConfigError struct{ detail string }

func (e *phpConfigError) Error() string {
	d := strings.TrimSpace(e.detail)
	if d == "" {
		d = "未知错误"
	}
	return "PHP 配置校验失败：" + d
}

// validateAndReloadFPM runs `php-fpm<ver> -t` on real hosts and reloads the
// service best-effort. It returns a warning string (empty when fine).
func (a *App) validateAndReloadFPM(ctx context.Context, version string) (string, error) {
	if a.isFakeMode() {
		return "", nil
	}
	bin := "php-fpm"
	short := version
	if parts := strings.Split(version, "."); len(parts) >= 2 {
		short = parts[0] + "." + parts[1]
		bin = "php-fpm" + short
	}
	res := a.run(ctx, bin, "-t")
	if !res.OK() {
		detail := strings.TrimSpace(res.Stderr)
		if detail == "" {
			detail = strings.TrimSpace(res.Stdout)
		}
		if detail == "" {
			detail = strings.TrimSpace(res.Err)
		}
		// Command missing (exit 127): skip validation with a warning.
		if res.ExitCode == 127 {
			return "未找到 " + bin + "，已跳过配置校验", nil
		}
		return "", &phpConfigError{detail: detail}
	}
	warning := ""
	if unit := phpFPMUnits(version)[0]; unit != "" {
		if r := a.run(ctx, "systemctl", "reload", unit); !r.OK() {
			warning = "已写入 PHP 配置，但重载 " + unit + " 失败，请手动重载使其生效"
		}
	}
	return warning, nil
}

// writePHPConfigAtomic writes content to a virtual host path and rolls back
// to the previous content when validation fails.
func (a *App) writePHPConfigAtomic(ctx context.Context, virtualPath, content, version string) (warning string, err error) {
	old, oldErr := a.readHostFile(virtualPath)
	existed := oldErr == nil
	if werr := a.writeHostFileAtomic(virtualPath, []byte(content), 0o644); werr != nil {
		return "", fmt.Errorf("写入 PHP 配置文件失败：%v", werr)
	}
	warning, verr := a.validateAndReloadFPM(ctx, version)
	if verr != nil {
		if existed {
			_ = a.writeFileDirect(a.hostPath(virtualPath), old, 0o644)
		} else {
			_ = os.Remove(a.hostPath(virtualPath))
		}
		return "", verr
	}
	return warning, nil
}

// siteHasSSL reports whether any discovered site uses HTTPS.
func (a *App) siteHasSSL(ctx context.Context) bool {
	sites, err := a.DiscoverSites(ctx)
	if err != nil {
		return false
	}
	for _, s := range sites {
		if s.SSL {
			return true
		}
	}
	return false
}

// PHPScanFiles scans a site root with the PHP rules and returns findings plus
// files scanned.
func (a *App) phpScanRoot(root, siteID string) ([]WebshellHit, int, error) {
	var sid *string
	if siteID != "" {
		sid = &siteID
	}
	return scanWebshellDirWithStats(root, 5000, sid, true)
}

// phpScanExts documents the extensions scanned by POST /php/scan.
func phpScanExts() []string {
	exts := []string{}
	for e := range wsScanExts {
		if e == "php" || e == "phtml" || e == "php3" || e == "php4" || e == "php5" || e == "php7" || e == "phar" || e == "inc" {
			exts = append(exts, e)
		}
	}
	sort.Strings(exts)
	return exts
}

// phpJoinSiteRel safely joins a clean relative path under root.
func phpJoinSiteRel(root, rel string) string {
	return filepath.Join(root, filepath.FromSlash(path.Clean(rel)))
}
