package ngstats

import (
	"path"
	"strings"
)

const (
	defaultAccessLog   = "/var/log/nginx/access.log"
	defaultErrorLog    = "/var/log/nginx/error.log"
	defaultNginxConf   = "/etc/nginx/nginx.conf"
	nginxConfigBaseDir = "/etc/nginx"
	nginxLogBaseDir    = "/var/log/nginx"
)

// LogDirective is an access_log or error_log path found in a config file.
type LogDirective struct {
	Path string `json:"path"`
	// Site is the config file base name (e.g. "default", "example.com.conf").
	Site string `json:"site,omitempty"`
	// Sites lists every config file base name that references this path.
	Sites []string `json:"sites,omitempty"`
}

// ConfigFiles is the set of nginx configuration files to scan (raw content).
type ConfigFiles struct {
	// Main is the content of /etc/nginx/nginx.conf ("" if unreadable).
	Main string
	// Files maps absolute config path → content for included site configs
	// (sites-enabled/*, conf.d/*.conf, or files dumped by `nginx -T`).
	Files map[string]string
}

// ResolveLogs parses nginx configuration content and returns the deduplicated
// access_log and error_log directives. Relative paths are resolved against
// /var/log/nginx (or /etc/nginx for "../"/"conf/" references).
//
// "access_log off;" and "error_log off;" are skipped. If no access_log is found
// the default /var/log/nginx/access.log is used; likewise for error_log.
func ResolveLogs(confContent string) (access []LogDirective, errs []LogDirective) {
	return ResolveLogsFromFiles(ConfigFiles{Main: confContent})
}

// ResolveLogsFromFiles scans Main + included Files. Access log and error log
// directives are collected from every scanned file; each path is attributed to
// the file base name (Site) so the UI can group logs by site. Access logs get
// aggregated Sites lists when several config files share one log file.
func ResolveLogsFromFiles(cfg ConfigFiles) (access []LogDirective, errs []LogDirective) {
	aIdx := map[string]int{}
	eIdx := map[string]int{}
	addAccess := func(p, site string) {
		if i, ok := aIdx[p]; ok {
			if site != "" && !containsStr(access[i].Sites, site) {
				access[i].Sites = append(access[i].Sites, site)
			}
			return
		}
		aIdx[p] = len(access)
		access = append(access, LogDirective{Path: p, Site: site, Sites: []string{site}})
	}
	addErr := func(p, site string) {
		if i, ok := eIdx[p]; ok {
			if site != "" && !containsStr(errs[i].Sites, site) {
				errs[i].Sites = append(errs[i].Sites, site)
			}
			return
		}
		eIdx[p] = len(errs)
		errs = append(errs, LogDirective{Path: p, Site: site, Sites: []string{site}})
	}

	var scan func(content, site string)
	scan = func(content, site string) {
		for _, d := range parseLogDirectives(content) {
			if d.kind == "access_log" {
				if p, ok := resolveLogPath(d.target, false); ok {
					addAccess(p, site)
				}
			} else {
				if p, ok := resolveLogPath(d.target, true); ok {
					addErr(p, site)
				}
			}
		}
	}

	if cfg.Main != "" {
		scan(cfg.Main, "nginx.conf")
	}
	// Deterministic order: sort file paths.
	paths := make([]string, 0, len(cfg.Files))
	for p := range cfg.Files {
		paths = append(paths, p)
	}
	sortStrings(paths)
	for _, p := range paths {
		base := path.Base(p)
		if base == "nginx.conf" && cfg.Main != "" {
			continue
		}
		if strings.HasSuffix(base, ".conf.disabled") || strings.Contains(p, "/modules-enabled/") || strings.HasSuffix(p, ".types") {
			continue
		}
		scan(cfg.Files[p], base)
	}
	if len(access) == 0 {
		addAccess(defaultAccessLog, "default")
	}
	if len(errs) == 0 {
		addErr(defaultErrorLog, "default")
	}
	return access, errs
}

// ParseLogDirectives is the exported helper returning (kind, rawPath) pairs.
func ParseLogDirectives(content string) []LogDir {
	dirs := parseLogDirectives(content)
	out := make([]LogDir, 0, len(dirs))
	for _, d := range dirs {
		if p, ok := resolveLogPath(d.target, d.kind == "error_log"); ok {
			out = append(out, LogDir{Kind: d.kind, Path: p})
		}
	}
	return out
}

// LogDir is a resolved log directive.
type LogDir struct {
	Kind string `json:"kind"`
	Path string `json:"path"`
}

type rawLogDir struct {
	kind   string
	target string
}

// parseLogDirectives tokenizes a config (handling comments/quotes/blocks) and
// extracts the first argument of every access_log/error_log directive.
func parseLogDirectives(src string) []rawLogDir {
	var out []rawLogDir
	for _, stmt := range splitStatements(src) {
		if len(stmt) == 0 {
			continue
		}
		name := strings.ToLower(stmt[0])
		if name != "access_log" && name != "error_log" {
			continue
		}
		if len(stmt) < 2 {
			continue
		}
		target := stmt[1]
		if strings.EqualFold(target, "off") {
			continue
		}
		// Variable-driven paths ($host...) cannot be resolved statically.
		if strings.Contains(target, "$") {
			continue
		}
		out = append(out, rawLogDir{kind: name, target: target})
	}
	return out
}

// splitStatements splits an nginx config into simple directives (statement =
// list of words terminated by ';' or '{'), stripping comments and handling
// single/double quotes and escapes. Block directives contribute their header
// words; the body statements are returned separately.
func splitStatements(src string) [][]string {
	var stmts [][]string
	var cur []string
	var b strings.Builder
	flushWord := func() {
		if b.Len() > 0 {
			cur = append(cur, b.String())
			b.Reset()
		}
	}
	flushStmt := func() {
		flushWord()
		if len(cur) > 0 {
			stmts = append(stmts, cur)
			cur = nil
		}
	}
	i, n := 0, len(src)
	for i < n {
		c := src[i]
		switch c {
		case ' ', '\t', '\r', '\n':
			flushWord()
			i++
		case '#':
			for i < n && src[i] != '\n' {
				i++
			}
		case ';':
			flushStmt()
			i++
		case '{':
			// Block header: keep words as a statement, then reset.
			flushStmt()
			i++
		case '}':
			flushStmt()
			i++
		case '"', '\'':
			quote := c
			flushWord()
			i++
			var qb strings.Builder
			for i < n && src[i] != quote {
				if src[i] == '\\' && i+1 < n {
					qb.WriteByte(src[i+1])
					i += 2
					continue
				}
				qb.WriteByte(src[i])
				i++
			}
			if i < n {
				i++
			}
			cur = append(cur, qb.String())
		default:
			b.WriteByte(c)
			i++
		}
	}
	flushStmt()
	return stmts
}

// resolveLogPath resolves an access_log/error_log target to an absolute path.
// Relative paths are resolved against /var/log/nginx (nginx's default prefix
// log directory) or /etc/nginx when the target already carries a leading
// "./" or "../" or when it explicitly targets /etc/nginx. Targets that escape
// allowed locations (containing NUL/newline or not rooted under /var/log or
// /etc/nginx) are rejected (treated as not resolvable).
func resolveLogPath(target string, isError bool) (string, bool) {
	target = strings.TrimSpace(target)
	if target == "" || target == "-" {
		return "", false
	}
	if strings.ContainsAny(target, "\n\r\x00") {
		return "", false
	}
	var full string
	if strings.HasPrefix(target, "/") {
		full = path.Clean(target)
	} else {
		// Relative paths resolve against /var/log/nginx by default; paths that
		// clearly reference the config tree ("../", "conf/") resolve against
		// /etc/nginx.
		base := nginxLogBaseDir
		if strings.HasPrefix(target, "../") || strings.HasPrefix(target, "conf/") {
			base = nginxConfigBaseDir
		}
		full = path.Clean(path.Join(base, target))
	}
	if !IsAllowedLogPath(full) {
		return "", false
	}
	return full, true
}

// IsAllowedLogPath enforces the log path whitelist: only files under
// /var/log/nginx/, files under /var/log whose name contains "nginx"
// (e.g. /var/log/nginx-access.log), or files under /etc/nginx/ (custom log
// locations inside the nginx config dir). Any ".." is already cleaned away by
// the caller; we reject non-absolute paths and suspicious content.
func IsAllowedLogPath(p string) bool {
	if p == "" || !strings.HasPrefix(p, "/") {
		return false
	}
	if strings.ContainsAny(p, "\n\r\x00") || strings.Contains(p, "\x00") {
		return false
	}
	if strings.Contains(p, "/../") || strings.HasSuffix(p, "/..") {
		return false
	}
	clean := path.Clean(p)
	if clean != p {
		return false
	}
	segs := strings.Split(strings.TrimPrefix(clean, "/"), "/")
	for _, s := range segs {
		if s == ".." {
			return false
		}
	}
	if strings.HasPrefix(clean, "/var/log/nginx/") && len(clean) > len("/var/log/nginx/") {
		return true
	}
	if strings.HasPrefix(clean, "/var/log/") {
		rest := strings.TrimPrefix(clean, "/var/log/")
		// Only direct files (no subdirectories outside nginx/) whose name
		// mentions nginx, e.g. /var/log/nginx-access.log.
		if !strings.Contains(rest, "/") && strings.Contains(strings.ToLower(rest), "nginx") {
			return true
		}
		return false
	}
	if strings.HasPrefix(clean, "/etc/nginx/") && len(clean) > len("/etc/nginx/") {
		return true
	}
	return false
}

func containsStr(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

func sortStrings(a []string) {
	// insertion sort (small slices)
	for i := 1; i < len(a); i++ {
		for j := i; j > 0 && a[j] < a[j-1]; j-- {
			a[j], a[j-1] = a[j-1], a[j]
		}
	}
}
