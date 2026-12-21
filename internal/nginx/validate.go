package nginx

import (
	"fmt"
	"regexp"
	"strings"
)

/* ------------------------------ remote paths ------------------------------ */

const (
	nginxConfPath     = "/etc/nginx/nginx.conf"
	sitesAvailableDir = "/etc/nginx/sites-available"
	sitesEnabledDir   = "/etc/nginx/sites-enabled"
	confDDir          = "/etc/nginx/conf.d"
	backupDir         = "/etc/nginx/.nebula-backups"
	defaultAccessLog  = "/var/log/nginx/access.log"
	defaultErrorLog   = "/var/log/nginx/error.log"

	maxConfigBytes = 256 * 1024
	maxListFiles   = 200
	maxListBytes   = 4 * 1024 * 1024
)

const (
	scopeSitesAvailable = "sites-available"
	scopeConfD          = "conf.d"
)

var siteNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// ValidateSiteName validates a site name for the given scope and returns its
// canonical base name (without .conf / .conf.disabled suffix for conf.d).
// Path traversal characters, slashes, semicolons, spaces and quote characters
// are always rejected.
func ValidateSiteName(scope, raw string) (string, error) {
	scope = strings.TrimSpace(scope)
	if scope == "" {
		scope = scopeSitesAvailable
	}
	if scope != scopeSitesAvailable && scope != scopeConfD {
		return "", fmt.Errorf("不支持的站点作用域：%s（仅支持 sites-available 或 conf.d）", scope)
	}
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", fmt.Errorf("站点名称不能为空")
	}
	if strings.ContainsAny(name, "/\\;'\"`$ \t\r\n\x00") || strings.Contains(name, "..") {
		return "", fmt.Errorf("站点名称不合法：包含不允许的字符（仅支持字母、数字、点、下划线和连字符）")
	}
	base := name
	if scope == scopeConfD {
		switch {
		case strings.HasSuffix(base, ".conf.disabled"):
			base = strings.TrimSuffix(base, ".conf.disabled")
		case strings.HasSuffix(base, ".conf"):
			base = strings.TrimSuffix(base, ".conf")
		}
	}
	if base == "" || !siteNameRe.MatchString(base) || strings.Contains(base, "..") {
		return "", fmt.Errorf("站点名称不合法：仅支持字母、数字、点、下划线和连字符，且须以字母或数字开头（最长 64 字符）")
	}
	return base, nil
}

// NormalizeScope validates a scope value, defaulting empty to sites-available.
func NormalizeScope(scope string) (string, error) {
	s := strings.TrimSpace(scope)
	if s == "" {
		return scopeSitesAvailable, nil
	}
	if s != scopeSitesAvailable && s != scopeConfD {
		return "", fmt.Errorf("不支持的站点作用域：%s（仅支持 sites-available 或 conf.d）", s)
	}
	return s, nil
}

// ShellQuote wraps s in single quotes for POSIX shells, escaping embedded
// single quotes as '\”.
func ShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// ConfPaths returns the enabled and disabled file paths for a conf.d base name.
func ConfPaths(base string) (enabledPath, disabledPath string) {
	enabledPath = confDDir + "/" + base + ".conf"
	disabledPath = enabledPath + ".disabled"
	return
}

// SitePath returns the file path for a validated site name and scope.
func SitePath(scope, base string) string {
	if scope == scopeConfD {
		p, _ := ConfPaths(base)
		return p
	}
	return sitesAvailableDir + "/" + base
}

// EnabledLinkPath returns the symlink path in sites-enabled for a site name.
func EnabledLinkPath(base string) string {
	return sitesEnabledDir + "/" + base
}

// BackupPath builds the backup location for a file name under the backup dir.
func BackupPath(ts, fileName string) string {
	if fileName == "" {
		fileName = "config"
	}
	return backupDir + "/" + ts + "-" + fileName
}

// BuildSummary creates a short Chinese summary for a site config.
func BuildSummary(parsed *ParsedConfig, truncated bool) string {
	if truncated {
		return "配置文件过大，未解析内容"
	}
	if parsed == nil || len(parsed.Servers) == 0 {
		if parsed != nil && len(parsed.Upstreams) > 0 {
			names := make([]string, 0, len(parsed.Upstreams))
			for _, u := range parsed.Upstreams {
				names = append(names, u.Name)
			}
			return "Upstream: " + strings.Join(names, ", ")
		}
		return "未检测到 server 块"
	}
	var listens []string
	var names []string
	var roots []string
	var proxies []string
	var redirects []string
	hasSSL := false
	for i := range parsed.Servers {
		sb := &parsed.Servers[i]
		if sb.HasSSL {
			hasSSL = true
		}
		for _, l := range sb.Listens {
			listens = appendUniqueStr(listens, l)
		}
		for _, n := range sb.ServerNames {
			names = appendUniqueStr(names, n)
		}
		for _, r := range sb.Roots {
			roots = appendUniqueStr(roots, r)
		}
		for _, p := range sb.ProxyPasses {
			proxies = appendUniqueStr(proxies, p)
		}
		for _, r := range sb.Redirects {
			redirects = appendUniqueStr(redirects, r)
		}
	}
	parts := make([]string, 0, 5)
	if hasSSL {
		parts = append(parts, "HTTPS")
	}
	if len(listens) > 0 {
		parts = append(parts, "监听 "+strings.Join(listens, ", "))
	}
	if len(names) > 0 {
		parts = append(parts, strings.Join(names, ", "))
	}
	if len(proxies) > 0 {
		parts = append(parts, "反向代理 → "+strings.Join(proxies, ", "))
	}
	if len(roots) > 0 {
		parts = append(parts, "静态目录 → "+strings.Join(roots, ", "))
	}
	if len(redirects) > 0 {
		parts = append(parts, "返回/重定向 → "+strings.Join(redirects, ", "))
	}
	if len(parsed.Servers) > 1 {
		parts = append(parts, fmt.Sprintf("%d 个 server 块", len(parsed.Servers)))
	}
	s := strings.Join(parts, " · ")
	if r := []rune(s); len(r) > 240 {
		s = string(r[:240]) + "…"
	}
	return s
}
