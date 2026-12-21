package servershield

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

/* ------------------------------ shared helpers ------------------------------ */

// ssDB returns the active DB handle (nil-safe).
func (a *App) ssDB() builtin.DBHandle {
	if a == nil {
		return nil
	}
	if a.db != nil {
		return a.db
	}
	return a.currentDB()
}

// dataDir returns the host data directory.
func (a *App) dataDir() string {
	if a == nil {
		return ""
	}
	a.mu.Lock()
	d := strings.TrimSpace(a.deps.DataDir)
	a.mu.Unlock()
	return d
}

// isFakeMode reports whether file-root redirection / FakeRunner is active.
func (a *App) isFakeMode() bool {
	if a == nil {
		return false
	}
	if os.Getenv("NEBULA_SHIELD_FAKE") == "1" {
		return true
	}
	if a.runner != nil {
		if _, ok := a.runner.(*FakeRunner); ok {
			return true
		}
	}
	return false
}

// ssOctx normalizes a possibly-nil context.
func ssOctx(ctx context.Context) context.Context {
	if ctx == nil {
		return context.Background()
	}
	return ctx
}

// kvGetString reads ss_settings[key] ("" when absent).
func (a *App) kvGetString(ctx context.Context, key string) (string, error) {
	db := a.ssDB()
	if db == nil {
		return "", errDBNotReady
	}
	rows, err := db.QueryContext(ssOctx(ctx), `SELECT value FROM ss_settings WHERE key=?`, key)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	if rows.Next() {
		var v string
		if err := rows.Scan(&v); err != nil {
			return "", err
		}
		return v, nil
	}
	return "", rows.Err()
}

// kvSetJSON upserts a JSON value into ss_settings.
func (a *App) kvSetJSON(ctx context.Context, key string, v any) error {
	db := a.ssDB()
	if db == nil {
		return errDBNotReady
	}
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	_, err = db.ExecContext(ssOctx(ctx),
		`INSERT INTO ss_settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
		key, string(b), nowISO())
	if err == nil {
		a.invalidateCache("web-sites")
		a.invalidateCache("overview")
	}
	return err
}

// kvDelete removes a settings key.
func (a *App) kvDelete(ctx context.Context, key string) error {
	db := a.ssDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ssOctx(ctx), `DELETE FROM ss_settings WHERE key=?`, key)
	return err
}

// kvGetJSON unmarshals ss_settings[key] into dst; false when absent/invalid.
func (a *App) kvGetJSON(ctx context.Context, key string, dst any) bool {
	raw, err := a.kvGetString(ctx, key)
	if err != nil || strings.TrimSpace(raw) == "" {
		return false
	}
	return json.Unmarshal([]byte(raw), dst) == nil
}

/* ------------------------------ nginx snippet generators ------------------------------ */

func wafVar(key, suffix string) string {
	return "$shield_" + key + "_" + suffix
}

// effectiveWAFRules returns the rule set and whether the WAF is active.
func effectiveWAFRules(cfg SiteShieldCfg) (WAFRules, bool) {
	if !cfg.WAF.Enabled || cfg.WAF.Mode == "off" || cfg.WAF.Mode == "" {
		return WAFRules{}, false
	}
	r := cfg.WAF.Rules
	if r == (WAFRules{}) {
		r = AllWAFRules()
	}
	return r, true
}

// activeWAFVars lists the map result variables referenced by enabled rules.
func activeWAFVars(key string, r WAFRules) []string {
	var vars []string
	if r.SensitivePath {
		vars = append(vars, wafVar(key, "uri_block"))
	}
	if r.UAUserAgentEnabled() {
		vars = append(vars, wafVar(key, "ua_block"))
	}
	if r.SQLi {
		vars = append(vars, wafVar(key, "sqli"))
	}
	if r.XSS {
		vars = append(vars, wafVar(key, "xss"))
	}
	if r.Traversal {
		vars = append(vars, wafVar(key, "trav"))
	}
	if r.RCE {
		vars = append(vars, wafVar(key, "rce"))
	}
	if r.BadMethod {
		vars = append(vars, wafVar(key, "bad_method"))
	}
	return vars
}

// UAUserAgentEnabled reports whether either UA-based rule group is enabled.
func (r WAFRules) UAUserAgentEnabled() bool { return r.Scanner || r.UserAgent }

func saturatingInt(v, min, max, def int) int {
	if v == 0 {
		return def
	}
	if v < min {
		return min
	}
	if v > max {
		return max
	}
	return v
}

// BuildWAFSnippet generates the http-context include file content for a site:
// map blocks, an optional observe-mode log_format and an optional
// limit_req_zone. It lives in conf.d/*.conf (included inside http{}).
func BuildWAFSnippet(site WebSite, cfg SiteShieldCfg) string {
	key := site.Key
	if key == "" {
		key = nginxKeyFor(site.ID)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "# Managed by NEBULA server-shield (site %s)\n", site.ID)
	b.WriteString("# 此文件由 NEBULA 安全卫士生成，位于 nginx http 上下文（conf.d/*.conf），请勿手工修改。\n")
	b.WriteString("# 修改后请执行 nginx -t 校验并 reload。\n")

	if rules, active := effectiveWAFRules(cfg); active {
		if rules.SensitivePath {
			fmt.Fprintf(&b, "map $request_uri %s {\n    default 0;\n    ~*(/\\.git|/\\.svn|/\\.env|/wp-config\\.php\\.bak|/phpinfo\\.php|/\\.aws) 1;\n}\n", wafVar(key, "uri_block"))
		}
		if rules.UAUserAgentEnabled() {
			fmt.Fprintf(&b, "map $http_user_agent %s {\n    default 0;\n    ~*(sqlmap|nikto|nmap|masscan|acunetix|dirbuster|wpscan|nessus) 1;\n}\n", wafVar(key, "ua_block"))
		}
		if rules.SQLi {
			fmt.Fprintf(&b, "map $args %s {\n    default 0;\n    ~*(union.*select|select.*from|sleep\\(|benchmark\\(|information_schema) 1;\n}\n", wafVar(key, "sqli"))
		}
		if rules.XSS {
			fmt.Fprintf(&b, "map $args %s {\n    default 0;\n    ~*(<script|javascript:|onerror=|onload=) 1;\n}\n", wafVar(key, "xss"))
		}
		if rules.Traversal {
			fmt.Fprintf(&b, "map $args %s {\n    default 0;\n    ~*(\\.\\./|\\.\\.%%2f|%%2e%%2e) 1;\n}\n", wafVar(key, "trav"))
		}
		if rules.RCE {
			fmt.Fprintf(&b, "map $args %s {\n    default 0;\n    ~*(;\\s*(rm|wget|curl|bash)|\\|\\s*(sh|bash)|\\$\\(.*\\)) 1;\n}\n", wafVar(key, "rce"))
		}
		if rules.BadMethod {
			fmt.Fprintf(&b, "map $request_method %s {\n    default 0;\n    ~^(TRACE|TRACK|PUT|DELETE|CONNECT)$ 1;\n}\n", wafVar(key, "bad_method"))
		}
		if cfg.WAF.Mode == "observe" {
			fmt.Fprintf(&b, "log_format shield_%s_waf '[$time_local] $remote_addr \"$request\" $status shield_waf=%s';\n", key, wafVar(key, "flag"))
		}
	}

	if cfg.RateLimit.Enabled {
		rate := saturatingInt(cfg.RateLimit.RatePerMinute, 1, 6000, 60)
		zoneKey := "$binary_remote_addr"
		if strings.EqualFold(cfg.RateLimit.ZoneKey, "uri") {
			zoneKey = "$request_uri"
		}
		fmt.Fprintf(&b, "limit_req_zone %s zone=shield_%s:10m rate=%dr/m;\n", zoneKey, key, rate)
	}
	return b.String()
}

// BuildServerSnippet generates the server-context include snippet that is
// included inside the site's server{} block.
func BuildServerSnippet(site WebSite, cfg SiteShieldCfg) string {
	key := site.Key
	if key == "" {
		key = nginxKeyFor(site.ID)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "# Managed by NEBULA server-shield (site %s)\n", site.ID)
	b.WriteString("# 此片段位于 server{} 上下文，由主配置 99-nebula-shield 中的 map/zone 驱动，请勿手工修改。\n")

	if rules, active := effectiveWAFRules(cfg); active {
		vars := activeWAFVars(key, rules)
		if cfg.WAF.Mode == "observe" {
			fmt.Fprintf(&b, "set %s 0;\n", wafVar(key, "flag"))
			for _, v := range vars {
				fmt.Fprintf(&b, "if (%s = 1) { set %s 1; }\n", v, wafVar(key, "flag"))
			}
			fmt.Fprintf(&b, "access_log /var/log/nginx/nebula-shield-%s-waf.log shield_%s_waf if=%s;\n", site.ID, key, wafVar(key, "flag"))
		} else {
			for _, v := range vars {
				fmt.Fprintf(&b, "if (%s = 1) { return 403; }\n", v)
			}
			fmt.Fprintf(&b, "# block 模式：命中任一规则返回 403（shield_%s）\n", key)
		}
	}

	if cfg.RateLimit.Enabled {
		rate := saturatingInt(cfg.RateLimit.RatePerMinute, 1, 6000, 60)
		burst := cfg.RateLimit.Burst
		if burst < 0 {
			burst = 0
		}
		if burst > 10000 {
			burst = 10000
		}
		if burst > 0 {
			fmt.Fprintf(&b, "limit_req zone=shield_%s burst=%d nodelay;\n", key, burst)
		} else {
			fmt.Fprintf(&b, "limit_req zone=shield_%s nodelay;\n", key)
		}
		_ = rate
	}

	if len(cfg.IPRules.Allow) > 0 || len(cfg.IPRules.Deny) > 0 {
		for _, a := range cfg.IPRules.Allow {
			fmt.Fprintf(&b, "allow %s;\n", a)
		}
		for _, d := range cfg.IPRules.Deny {
			fmt.Fprintf(&b, "deny %s;\n", d)
		}
	}
	return b.String()
}

// serverIncludeNeeded reports whether the server{} block must include the
// generated snippet.
func serverIncludeNeeded(cfg SiteShieldCfg) bool {
	if _, active := effectiveWAFRules(cfg); active {
		return true
	}
	if cfg.RateLimit.Enabled {
		return true
	}
	return len(cfg.IPRules.Allow) > 0 || len(cfg.IPRules.Deny) > 0
}

// SiteSnippetPaths returns the virtual host paths of the managed main config
// and server include snippet for a site.
func SiteSnippetPaths(siteID string) (mainPath, includePath string) {
	return "/etc/nginx/conf.d/99-nebula-shield-" + siteID + ".conf",
		"/etc/nginx/conf.d/99-nebula-shield-" + siteID + ".inc"
}

// ValidateIPRules validates and normalizes allow/deny IP or CIDR entries.
func ValidateIPRules(allow, deny []string) (IPRules, error) {
	out := IPRules{Allow: []string{}, Deny: []string{}}
	normalize := func(list []string) ([]string, error) {
		res := []string{}
		seen := map[string]bool{}
		for _, raw := range list {
			s := strings.TrimSpace(raw)
			if s == "" {
				continue
			}
			var norm string
			if strings.Contains(s, "/") {
				_, ipnet, err := net.ParseCIDR(s)
				if err != nil {
					return nil, fmt.Errorf("无效的 IP 或 CIDR：%s", raw)
				}
				norm = ipnet.String()
			} else {
				ip := net.ParseIP(s)
				if ip == nil {
					return nil, fmt.Errorf("无效的 IP 或 CIDR：%s", raw)
				}
				if ip4 := ip.To4(); ip4 != nil {
					norm = ip4.String() + "/32"
				} else {
					norm = ip.String() + "/128"
				}
			}
			if !seen[norm] {
				seen[norm] = true
				res = append(res, norm)
			}
			if len(res) > 200 {
				return nil, errors.New("IP 规则条目过多（上限 200 条）")
			}
		}
		return res, nil
	}
	var err error
	if out.Allow, err = normalize(allow); err != nil {
		return IPRules{}, err
	}
	if out.Deny, err = normalize(deny); err != nil {
		return IPRules{}, err
	}
	return out, nil
}

// webSimpleLineDiff produces a compact line-based diff between two texts.
func webSimpleLineDiff(oldText, newText string) string {
	if oldText == newText {
		return ""
	}
	a := webSplitDiffLines(oldText)
	b := webSplitDiffLines(newText)
	const maxCells = 200000
	if len(a)*len(b) > maxCells {
		var sb strings.Builder
		for _, l := range a {
			sb.WriteString("- " + l + "\n")
		}
		for _, l := range b {
			sb.WriteString("+ " + l + "\n")
		}
		return sb.String()
	}
	n, m := len(a), len(b)
	dp := make([][]int, n+1)
	for i := range dp {
		dp[i] = make([]int, m+1)
	}
	for i := n - 1; i >= 0; i-- {
		for j := m - 1; j >= 0; j-- {
			if a[i] == b[j] {
				dp[i][j] = dp[i+1][j+1] + 1
			} else if dp[i+1][j] >= dp[i][j+1] {
				dp[i][j] = dp[i+1][j]
			} else {
				dp[i][j] = dp[i][j+1]
			}
		}
	}
	var sb strings.Builder
	i, j := 0, 0
	for i < n && j < m {
		if a[i] == b[j] {
			sb.WriteString("  " + a[i] + "\n")
			i++
			j++
		} else if dp[i+1][j] >= dp[i][j+1] {
			sb.WriteString("- " + a[i] + "\n")
			i++
		} else {
			sb.WriteString("+ " + b[j] + "\n")
			j++
		}
	}
	for ; i < n; i++ {
		sb.WriteString("- " + a[i] + "\n")
	}
	for ; j < m; j++ {
		sb.WriteString("+ " + b[j] + "\n")
	}
	return sb.String()
}

func webSplitDiffLines(s string) []string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.TrimRight(s, "\n")
	if s == "" {
		return nil
	}
	return strings.Split(s, "\n")
}

// nginxConfigError marks a failed nginx -t validation.
type nginxConfigError struct{ detail string }

func (e *nginxConfigError) Error() string {
	d := strings.TrimSpace(e.detail)
	if d == "" {
		d = "未知错误"
	}
	return "nginx 配置校验失败：" + d
}

// webSiteWithCfg renders a site object with cfg fields overlaid.
func webSiteWithCfg(site WebSite, cfg SiteShieldCfg) WebSite {
	s := site
	s.WAFEnabled = cfg.WAF.Enabled && cfg.WAF.Mode != "off" && cfg.WAF.Mode != ""
	s.WAFMode = cfg.WAF.Mode
	if s.WAFMode == "" || !s.WAFEnabled {
		if s.WAFMode == "" {
			s.WAFMode = "off"
		}
	}
	if !s.WAFEnabled {
		s.WAFMode = "off"
	}
	s.RateLimitEnabled = cfg.RateLimit.Enabled
	s.RateLimitRate = cfg.RateLimit.RatePerMinute
	s.RateLimitBurst = cfg.RateLimit.Burst
	if cfg.IPRules.Allow != nil {
		s.IPRules.Allow = append([]string{}, cfg.IPRules.Allow...)
	} else {
		s.IPRules.Allow = []string{}
	}
	if cfg.IPRules.Deny != nil {
		s.IPRules.Deny = append([]string{}, cfg.IPRules.Deny...)
	} else {
		s.IPRules.Deny = []string{}
	}
	s.Protected = cfg.Protected
	s.Integrity.BaselineAt = cfg.BaselineAt
	s.Integrity.Changes = cfg.LastChanges
	if s.ServerNames == nil {
		s.ServerNames = []string{}
	}
	return s
}

// siteApplyOutcome is returned by applySiteConfig.
type siteApplyOutcome struct {
	Site          WebSite
	MainSnippet   string
	ServerSnippet string
	Diff          string
	Warning       string
	Written       bool
	MainPath      string
	IncludePath   string
}

// applySiteConfig persists the site's shield config: it writes the http-context
// main file, the server-context include snippet and inserts the include line
// into the site's nginx server{} block. On real hosts it validates with
// `nginx -t` and rolls back every file change on failure.
func (a *App) applySiteConfig(ctx context.Context, site WebSite, cfg SiteShieldCfg, dryRun bool) (siteApplyOutcome, error) {
	ctx = ssOctx(ctx)
	mainVirtual, incVirtual := SiteSnippetPaths(site.ID)
	mainContent := BuildWAFSnippet(site, cfg)
	incContent := BuildServerSnippet(site, cfg)
	needInclude := serverIncludeNeeded(cfg)
	out := siteApplyOutcome{
		Site:          webSiteWithCfg(site, cfg),
		MainSnippet:   mainContent,
		ServerSnippet: incContent,
		MainPath:      mainVirtual,
		IncludePath:   incVirtual,
	}

	oldMainBytes, _ := a.readHostFile(mainVirtual)
	oldIncBytes, _ := a.readHostFile(incVirtual)
	diff := webSimpleLineDiff(string(oldMainBytes), mainContent)
	diff += webSimpleLineDiff(string(oldIncBytes), incContent)

	if site.ConfigFile == "" {
		out.Warning = "未找到站点 Nginx 配置文件，仅保存配置"
		out.Diff = diff
		if dryRun {
			return out, nil
		}
		if err := a.kvSetJSON(ctx, "web_site_cfg:"+site.ID, cfg); err != nil {
			return out, err
		}
		return out, nil
	}

	origCfgBytes, err := a.readHostFile(site.ConfigFile)
	if err != nil {
		return out, fmt.Errorf("无法读取站点配置文件 %s：%v", site.ConfigFile, err)
	}
	origCfg := string(origCfgBytes)
	includePath := ""
	if needInclude {
		includePath = incVirtual
	}
	newCfg, changed := InsertShieldInclude(origCfg, site.ServerNames, includePath)
	if needInclude && !changed && !strings.Contains(origCfg, shieldIncludeMarkerBegin) {
		out.Warning = "未在站点配置文件中找到匹配的 server 块，片段已写入但未自动 include"
	}
	diff += webSimpleLineDiff(origCfg, newCfg)
	out.Diff = diff
	if dryRun {
		return out, nil
	}

	writeMain := func() error {
		return a.writeHostFileAtomic(mainVirtual, []byte(mainContent), 0o644)
	}
	writeInc := func() error {
		if !needInclude {
			_ = os.Remove(a.hostPath(incVirtual))
			return nil
		}
		return a.writeHostFileAtomic(incVirtual, []byte(incContent), 0o644)
	}
	writeSite := func() error {
		if !changed {
			return nil
		}
		return a.writeHostFileAtomic(site.ConfigFile, []byte(newCfg), 0o644)
	}

	rollback := func() {
		if len(oldMainBytes) > 0 {
			_ = a.writeFileDirect(a.hostPath(mainVirtual), oldMainBytes, 0o644)
		} else {
			_ = os.Remove(a.hostPath(mainVirtual))
		}
		if len(oldIncBytes) > 0 {
			_ = a.writeFileDirect(a.hostPath(incVirtual), oldIncBytes, 0o644)
		} else {
			_ = os.Remove(a.hostPath(incVirtual))
		}
		if changed {
			_ = a.writeFileDirect(a.hostPath(site.ConfigFile), origCfgBytes, 0o644)
		}
	}

	if err := writeMain(); err != nil {
		rollback()
		return out, fmt.Errorf("写入 nginx 片段失败：%v", err)
	}
	if err := writeInc(); err != nil {
		rollback()
		return out, fmt.Errorf("写入 nginx 片段失败：%v", err)
	}
	if err := writeSite(); err != nil {
		rollback()
		return out, fmt.Errorf("写入站点配置文件失败：%v", err)
	}

	if !a.isFakeMode() {
		if !a.NginxAvailable(ctx) {
			out.Warning = "未检测到 nginx，配置片段已写入但未校验"
		} else if res := a.run(ctx, "nginx", "-t"); !res.OK() {
			rollback()
			detail := strings.TrimSpace(res.Stderr)
			if detail == "" {
				detail = strings.TrimSpace(res.Err)
			}
			if detail == "" {
				detail = strings.TrimSpace(res.Stdout)
			}
			return out, &nginxConfigError{detail: detail}
		}
	}

	if err := a.kvSetJSON(ctx, "web_site_cfg:"+site.ID, cfg); err != nil {
		rollback()
		return out, err
	}
	out.Written = true
	if v, ok, _ := a.FindSite(ctx, site.ID); ok {
		out.Site = v
	}
	return out, nil
}

/* ------------------------------ path safety ------------------------------ */

// ResolveSitePath resolves rel inside rootDir and rejects traversal and
// symlink escapes. It returns the absolute real filesystem path.
func ResolveSitePath(rootDir, rel string) (string, error) {
	rel = strings.TrimSpace(rel)
	if rel == "" {
		return "", errors.New("路径不能为空")
	}
	if strings.ContainsRune(rel, '\x00') {
		return "", errors.New("路径不合法")
	}
	rel = strings.ReplaceAll(rel, "\\", "/")
	if strings.HasPrefix(rel, "/") || filepath.IsAbs(filepath.FromSlash(rel)) {
		return "", errors.New("路径必须为站点内相对路径")
	}
	clean := filepath.Clean(filepath.FromSlash(rel))
	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", errors.New("路径超出站点根目录")
	}
	rootAbs, err := filepath.Abs(rootDir)
	if err != nil {
		return "", errors.New("站点根目录无效")
	}
	abs := filepath.Join(rootAbs, clean)
	if !pathInside(rootAbs, abs) {
		return "", errors.New("路径超出站点根目录")
	}
	realRoot := rootAbs
	if r, err := filepath.EvalSymlinks(rootAbs); err == nil {
		realRoot = r
	}
	target := abs
	if _, err := os.Lstat(abs); err == nil {
		real, rerr := filepath.EvalSymlinks(abs)
		if rerr != nil {
			return "", errors.New("无法解析目标路径（可能为悬空符号链接）")
		}
		target = real
	} else {
		if realParent, rerr := filepath.EvalSymlinks(filepath.Dir(abs)); rerr == nil {
			target = filepath.Join(realParent, filepath.Base(abs))
		}
	}
	if !pathInside(realRoot, target) {
		return "", errors.New("路径超出站点根目录（符号链接）")
	}
	return abs, nil
}

// pathInside reports whether p equals root or is nested under root.
func pathInside(root, p string) bool {
	root = filepath.Clean(root)
	p = filepath.Clean(p)
	if p == root {
		return true
	}
	if root == string(filepath.Separator) {
		return strings.HasPrefix(p, root)
	}
	return strings.HasPrefix(p, root+string(filepath.Separator))
}

// toSiteRel converts a path (absolute host path, site-root-prefixed virtual
// path or relative path) into a clean slash-separated path relative to root.
func toSiteRel(root, p string) (string, error) {
	p = strings.TrimSpace(strings.ReplaceAll(p, "\\", "/"))
	if p == "" {
		return "", errors.New("路径不能为空")
	}
	root = strings.TrimRight(strings.ReplaceAll(root, "\\", "/"), "/")
	if root != "" {
		if p == root {
			return "", errors.New("路径不能是站点根目录")
		}
		if strings.HasPrefix(p, root+"/") {
			p = strings.TrimPrefix(p, root+"/")
		}
	}
	p = strings.TrimLeft(p, "/")
	clean := path.Clean(p)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") || strings.HasPrefix(clean, "/") {
		return "", errors.New("路径超出站点根目录")
	}
	return clean, nil
}

/* ------------------------------ 防篡改 (integrity) ------------------------------ */

// WebFileState describes one file in a site integrity baseline.
type WebFileState struct {
	Path   string `json:"path"`
	Sha256 string `json:"sha256"`
	Size   int64  `json:"size"`
	Mtime  string `json:"mtime"`
}

// IntegrityChange is one difference between baseline and current state.
type IntegrityChange struct {
	Path      string `json:"path"`
	Change    string `json:"change"` // added | modified | deleted
	Size      int64  `json:"size"`
	OldSha256 string `json:"oldSha256,omitempty"`
	NewSha256 string `json:"newSha256,omitempty"`
	Mtime     string `json:"mtime"`
	Risk      string `json:"risk"` // high | medium | low
}

const (
	webMaxFiles       = 5000
	webMaxFileSize    = 5 << 20
	webBackupMaxSize  = 1 << 20
	webBackupMaxTotal = 50 << 20
)

var webExecExts = map[string]bool{
	"php": true, "phtml": true, "php3": true, "php4": true, "php5": true, "php7": true, "phar": true,
	"jsp": true, "jspx": true, "asp": true, "aspx": true, "ashx": true, "sh": true, "pl": true,
	"py": true, "cgi": true, "bash": true,
}

func fileSha256Hex(realPath string) (string, error) {
	f, err := os.Open(realPath)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// WalkSiteFiles hashes site files under rootDir. It skips .git and
// node_modules, symlinks and files larger than 5MB, and stops after maxFiles.
func WalkSiteFiles(rootDir string, maxFiles int) (map[string]WebFileState, error) {
	files := map[string]WebFileState{}
	if maxFiles <= 0 {
		maxFiles = webMaxFiles
	}
	st, err := os.Stat(rootDir)
	if err != nil {
		return nil, err
	}
	if !st.IsDir() {
		return nil, fmt.Errorf("不是目录：%s", rootDir)
	}
	err = filepath.WalkDir(rootDir, func(p string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			if d != nil && d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if len(files) >= maxFiles {
			return filepath.SkipAll
		}
		name := d.Name()
		if d.IsDir() {
			if p != rootDir && (name == ".git" || name == "node_modules") {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 || !d.Type().IsRegular() {
			return nil
		}
		info, ierr := d.Info()
		if ierr != nil || info.Size() > webMaxFileSize {
			return nil
		}
		rel, rerr := filepath.Rel(rootDir, p)
		if rerr != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)
		sha, herr := fileSha256Hex(p)
		if herr != nil {
			return nil
		}
		files[rel] = WebFileState{
			Path:   rel,
			Sha256: sha,
			Size:   info.Size(),
			Mtime:  info.ModTime().UTC().Format("2006-01-02T15:04:05.000Z"),
		}
		return nil
	})
	if err != nil && !errors.Is(err, filepath.SkipAll) {
		return files, err
	}
	return files, nil
}

func isWebHighRiskPath(rel string) bool {
	low := strings.ToLower(strings.ReplaceAll(rel, "\\", "/"))
	ext := strings.TrimPrefix(strings.ToLower(path.Ext(low)), ".")
	if webExecExts[ext] {
		return true
	}
	for _, seg := range strings.Split(low, "/") {
		if seg == "uploads" || seg == "upload" {
			return true
		}
	}
	base := path.Base(low)
	if strings.HasPrefix(base, ".") && base != "." && base != ".." {
		return true
	}
	return false
}

// WebChangeRisk classifies a file change.
func WebChangeRisk(change, rel string) string {
	switch change {
	case "deleted":
		return "medium"
	case "added", "modified":
		if isWebHighRiskPath(rel) {
			return "high"
		}
		if change == "modified" {
			return "medium"
		}
		return "low"
	}
	return "low"
}

// DiffIntegrity compares a baseline against the current file states.
func DiffIntegrity(baseline, current map[string]WebFileState) []IntegrityChange {
	changes := []IntegrityChange{}
	for p, cur := range current {
		old, ok := baseline[p]
		if !ok {
			changes = append(changes, IntegrityChange{
				Path: p, Change: "added", Size: cur.Size, NewSha256: cur.Sha256, Mtime: cur.Mtime,
				Risk: WebChangeRisk("added", p),
			})
			continue
		}
		if old.Sha256 != cur.Sha256 || old.Size != cur.Size {
			changes = append(changes, IntegrityChange{
				Path: p, Change: "modified", Size: cur.Size, OldSha256: old.Sha256, NewSha256: cur.Sha256,
				Mtime: cur.Mtime, Risk: WebChangeRisk("modified", p),
			})
		}
	}
	for p, old := range baseline {
		if _, ok := current[p]; !ok {
			changes = append(changes, IntegrityChange{
				Path: p, Change: "deleted", Size: old.Size, OldSha256: old.Sha256, Mtime: old.Mtime,
				Risk: WebChangeRisk("deleted", p),
			})
		}
	}
	sort.Slice(changes, func(i, j int) bool {
		if changes[i].Path != changes[j].Path {
			return changes[i].Path < changes[j].Path
		}
		return changes[i].Change < changes[j].Change
	})
	return changes
}

// loadWebBaseline reads the ss_web_files baseline of a site.
func (a *App) loadWebBaseline(ctx context.Context, siteID string) (map[string]WebFileState, error) {
	db := a.ssDB()
	if db == nil {
		return nil, errDBNotReady
	}
	rows, err := db.QueryContext(ssOctx(ctx), `SELECT path, sha256, size, mtime FROM ss_web_files WHERE site_id=?`, siteID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]WebFileState{}
	for rows.Next() {
		var ws WebFileState
		if err := rows.Scan(&ws.Path, &ws.Sha256, &ws.Size, &ws.Mtime); err != nil {
			return nil, err
		}
		out[ws.Path] = ws
	}
	return out, rows.Err()
}

// siteRootReal returns the real filesystem path of a site root.
func (a *App) siteRootReal(site WebSite) (string, error) {
	if strings.TrimSpace(site.Root) == "" {
		return "", errors.New("站点未配置根目录")
	}
	root := filepath.Clean(a.hostPath(site.Root))
	st, err := os.Stat(root)
	if err != nil {
		return "", fmt.Errorf("站点根目录不存在：%s", site.Root)
	}
	if !st.IsDir() {
		return "", fmt.Errorf("站点根目录不是目录：%s", site.Root)
	}
	return root, nil
}

// backupWebBaseline copies baseline files ≤1MB into
// <DataDir>/shield/webbak/<siteID>/<relpath> up to 50MB total.
func (a *App) backupWebBaseline(site WebSite, rootReal string, files map[string]WebFileState) (int, error) {
	dd := a.dataDir()
	if dd == "" {
		return 0, nil
	}
	base := filepath.Join(dd, "shield", "webbak", site.ID)
	_ = os.RemoveAll(base)
	if err := os.MkdirAll(base, 0o700); err != nil {
		return 0, err
	}
	paths := make([]string, 0, len(files))
	for p := range files {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	var total int64
	count := 0
	for _, rel := range paths {
		ws := files[rel]
		if ws.Size > webBackupMaxSize {
			continue
		}
		if total+ws.Size > webBackupMaxTotal {
			break
		}
		src, err := ResolveSitePath(rootReal, rel)
		if err != nil {
			continue
		}
		data, err := os.ReadFile(src)
		if err != nil {
			continue
		}
		dst := filepath.Join(base, filepath.FromSlash(rel))
		if !pathInside(base, dst) {
			continue
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
			continue
		}
		if err := os.WriteFile(dst, data, 0o600); err != nil {
			continue
		}
		total += ws.Size
		count++
	}
	_ = os.WriteFile(filepath.Join(base, ".backup-meta.json"), []byte(fmt.Sprintf(`{"siteId":%q,"files":%d,"bytes":%d,"createdAt":%q}`+"\n", site.ID, count, total, nowISO())), 0o600)
	return count, nil
}

/* ------------------------------ webshell detection ------------------------------ */

// WebshellHit is one webshell/php-code finding.
type WebshellHit struct {
	Path     string `json:"path"`
	SiteID   string `json:"siteId,omitempty"`
	Line     int    `json:"line"`
	Severity string `json:"severity"`
	Rule     string `json:"rule"`
	Snippet  string `json:"snippet"`
	Size     int64  `json:"size,omitempty"`
	Mtime    string `json:"mtime,omitempty"`
}

var (
	wsEvalInputRe     = regexp.MustCompile(`(?i)\b(eval|assert)\s*\([^;\n]*\$_(POST|GET|REQUEST|COOKIE|SERVER|FILES|SESSION)`)
	wsAssertRe        = regexp.MustCompile(`(?i)\bassert\s*\(`)
	wsPregReplaceERe  = regexp.MustCompile(`(?i)preg_replace\s*\(\s*['"](?:/|#|~|!).*?(?:/|#|~|!)[a-zA-Z]*e[a-zA-Z]*['"]`)
	wsCreateFuncRe    = regexp.MustCompile(`(?i)\bcreate_function\s*\(`)
	wsBase64DecodeRe  = regexp.MustCompile(`(?i)\bbase64_decode\s*\(`)
	wsGzRe            = regexp.MustCompile(`(?i)\b(gzinflate|gzuncompress|gzdecode|str_rot13)\s*\(`)
	wsBacktickObfRe   = regexp.MustCompile("\\$\\{[^}\\n]*`[^`\\n]*`")
	wsInputVarRe      = regexp.MustCompile(`\$_+(?:POST|GET|REQUEST|COOKIE|SERVER|FILES|SESSION)\b`)
	wsCmdExecRe       = regexp.MustCompile(`(?i)\b(system|exec|shell_exec|passthru|popen|proc_open)\s*\(`)
	wsIncludeRe       = regexp.MustCompile(`(?i)\b(include|require)(_once)?\s*\(?\s*\$_(POST|GET|REQUEST|COOKIE|SERVER|FILES)`)
	wsPHPOpenRe       = regexp.MustCompile(`(?i)<\?php`)
	wsPHPIncludeVarRe = regexp.MustCompile(`(?i)\b(include|require)(_once)?\s*\(?\s*\$`)
	wsVarFuncRe       = regexp.MustCompile(`\$_(GET|POST|REQUEST|COOKIE|SERVER)\s*\[[^\]\n]+\]\s*\(`)
	wsVarCallRe       = regexp.MustCompile(`(?:^|[^a-zA-Z0-9_$])\$[a-zA-Z_][a-zA-Z0-9_]*\s*\(`)
	wsImageExts       = map[string]bool{"jpg": true, "jpeg": true, "png": true, "gif": true, "bmp": true, "webp": true, "ico": true}
	wsScanExts        = map[string]bool{
		"php": true, "phtml": true, "php3": true, "php4": true, "php5": true, "php7": true, "phar": true,
		"inc": true, "jsp": true, "jspx": true, "asp": true, "aspx": true, "ashx": true,
		"sh": true, "py": true, "pl": true, "cgi": true,
	}
)

func clipSingleLine(s string, n int) string {
	s = strings.ReplaceAll(s, "\r", "")
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.TrimSpace(s)
	return clipRunes(s, n)
}

// ScanWebshellContent runs the webshell rules against one file's content.
func ScanWebshellContent(path string, content string) []WebshellHit {
	ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(path)), ".")
	if wsImageExts[ext] {
		return scanImageForPHP(path, content)
	}
	var hits []WebshellHit
	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	fileHasGz := wsGzRe.MatchString(content)
	seen := map[string]bool{}
	add := func(line int, sev, rule, snippet string) {
		key := fmt.Sprintf("%d|%s", line, rule)
		if seen[key] {
			return
		}
		seen[key] = true
		hits = append(hits, WebshellHit{Path: path, Line: line, Severity: sev, Rule: rule, Snippet: clipSingleLine(snippet, 120)})
	}
	for i, line := range lines {
		ln := i + 1
		if wsEvalInputRe.MatchString(line) {
			add(ln, "high", "eval-with-input", line)
		} else if wsAssertRe.MatchString(line) {
			add(ln, "medium", "assert", line)
		}
		if wsPregReplaceERe.MatchString(line) {
			add(ln, "high", "preg_replace-e", line)
		}
		if wsCreateFuncRe.MatchString(line) {
			add(ln, "high", "create_function", line)
		}
		if wsBase64DecodeRe.MatchString(line) && (fileHasGz || wsGzRe.MatchString(line)) {
			add(ln, "high", "base64-decode-obfuscation", line)
		}
		if wsBacktickObfRe.MatchString(line) {
			add(ln, "high", "backtick-obfuscation", line)
		}
		if wsCmdExecRe.MatchString(line) && wsInputVarRe.MatchString(line) {
			add(ln, "medium", "command-exec-input", line)
		}
		if wsIncludeRe.MatchString(line) {
			add(ln, "medium", "dynamic-include-input", line)
		}
		if len(line) > 2000 {
			hexEsc := strings.Count(line, `\x`)
			b64 := 0
			for _, r := range line {
				if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '+' || r == '/' || r == '=' {
					b64++
				}
			}
			ratio := float64(b64) / float64(len(line))
			if hexEsc >= 10 || (len(line) > 5000 && ratio > 0.85) {
				add(ln, "low", "obfuscated-long-line", line)
			}
		}
	}
	if len(hits) == 0 {
		return nil
	}
	sort.SliceStable(hits, func(i, j int) bool {
		if hits[i].Line != hits[j].Line {
			return hits[i].Line < hits[j].Line
		}
		return hits[i].Rule < hits[j].Rule
	})
	return hits
}

func scanImageForPHP(path, content string) []WebshellHit {
	idx := wsPHPOpenRe.FindStringIndex(content)
	if idx == nil {
		return nil
	}
	line := 1 + strings.Count(content[:idx[0]], "\n")
	snippet := content[idx[0]:]
	if len(snippet) > 160 {
		snippet = snippet[:160]
	}
	return []WebshellHit{{
		Path: path, Line: line, Severity: "high", Rule: "image-php",
		Snippet: clipSingleLine(snippet, 120),
	}}
}

// ScanWebshellDir walks root and scans text/code files (max 5000 files, ≤2MB,
// skipping .git and node_modules). Returned Path values are relative to root.
func ScanWebshellDir(root string, maxFiles int) []WebshellHit {
	hits, _, _ := scanWebshellDirWithStats(root, maxFiles, nil, true)
	return hits
}

// scanWebshellDirWithStats is the shared walker for webshell/PHP scans. When
// phpExtra is true extra PHP-specific rules are applied.
func scanWebshellDirWithStats(root string, maxFiles int, siteID *string, phpExtra bool) ([]WebshellHit, int, error) {
	if maxFiles <= 0 {
		maxFiles = webMaxFiles
	}
	st, err := os.Stat(root)
	if err != nil {
		return nil, 0, err
	}
	if !st.IsDir() {
		return nil, 0, fmt.Errorf("不是目录：%s", root)
	}
	const maxBytes = 2 << 20
	hits := []WebshellHit{}
	filesScanned := 0
	walkErr := filepath.WalkDir(root, func(p string, d os.DirEntry, werr error) error {
		if werr != nil {
			if d != nil && d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if filesScanned >= maxFiles {
			return filepath.SkipAll
		}
		name := d.Name()
		if d.IsDir() {
			if p != root && (name == ".git" || name == "node_modules") {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 || !d.Type().IsRegular() {
			return nil
		}
		ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(name)), ".")
		if !wsScanExts[ext] && !wsImageExts[ext] {
			return nil
		}
		info, ierr := d.Info()
		if ierr != nil || info.Size() > maxBytes || info.Size() == 0 {
			return nil
		}
		data, rerr := os.ReadFile(p)
		if rerr != nil {
			return nil
		}
		filesScanned++
		rel, rerr := filepath.Rel(root, p)
		if rerr != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)
		local := ScanWebshellContent(rel, string(data))
		if phpExtra {
			local = mergeHits(local, ScanPHPContent(rel, string(data)))
		}
		for i := range local {
			local[i].Size = info.Size()
			local[i].Mtime = info.ModTime().UTC().Format("2006-01-02T15:04:05.000Z")
			if siteID != nil {
				local[i].SiteID = *siteID
			}
		}
		hits = append(hits, local...)
		return nil
	})
	if walkErr != nil && !errors.Is(walkErr, filepath.SkipAll) {
		return hits, filesScanned, walkErr
	}
	sort.SliceStable(hits, func(i, j int) bool {
		if hits[i].Path != hits[j].Path {
			return hits[i].Path < hits[j].Path
		}
		if hits[i].Line != hits[j].Line {
			return hits[i].Line < hits[j].Line
		}
		return hits[i].Rule < hits[j].Rule
	})
	return hits, filesScanned, nil
}

func mergeHits(a, b []WebshellHit) []WebshellHit {
	seen := map[string]bool{}
	out := make([]WebshellHit, 0, len(a)+len(b))
	for _, h := range a {
		k := fmt.Sprintf("%d|%s", h.Line, h.Rule)
		if !seen[k] {
			seen[k] = true
			out = append(out, h)
		}
	}
	for _, h := range b {
		k := fmt.Sprintf("%d|%s", h.Line, h.Rule)
		if !seen[k] {
			seen[k] = true
			out = append(out, h)
		}
	}
	return out
}

// ScanPHPContent applies webshell rules plus PHP-specific dangerous-code
// rules (variable functions, dynamic include of variables).
func ScanPHPContent(path, content string) []WebshellHit {
	hits := ScanWebshellContent(path, content)
	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	seen := map[string]bool{}
	for _, h := range hits {
		seen[fmt.Sprintf("%d|%s", h.Line, h.Rule)] = true
	}
	for i, line := range lines {
		ln := i + 1
		addHit := func(sev, rule string) {
			k := fmt.Sprintf("%d|%s", ln, rule)
			if seen[k] {
				return
			}
			seen[k] = true
			hits = append(hits, WebshellHit{Path: path, Line: ln, Severity: sev, Rule: rule, Snippet: clipSingleLine(line, 120)})
		}
		if wsVarCallRe.MatchString(line) || wsVarFuncRe.MatchString(line) {
			addHit("medium", "variable-function")
		}
		if wsPHPIncludeVarRe.MatchString(line) && !wsIncludeRe.MatchString(line) {
			addHit("medium", "dynamic-include-var")
		}
	}
	sort.SliceStable(hits, func(i, j int) bool {
		if hits[i].Line != hits[j].Line {
			return hits[i].Line < hits[j].Line
		}
		return hits[i].Rule < hits[j].Rule
	})
	return hits
}

// sha256HexString returns the hex sha256 of data.
func sha256HexString(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// utf8Len returns the rune count of s.
func utf8Len(s string) int { return utf8.RuneCountInString(s) }
