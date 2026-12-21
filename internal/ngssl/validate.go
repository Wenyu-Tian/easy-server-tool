package ngssl

import (
	"errors"
	"fmt"
	"net"
	"regexp"
	"strings"
)

/* ------------------------------ constants ------------------------------ */

const (
	nginxConfPath     = "/etc/nginx/nginx.conf"
	sitesAvailableDir = "/etc/nginx/sites-available"
	sitesEnabledDir   = "/etc/nginx/sites-enabled"
	confDDir          = "/etc/nginx/conf.d"
	backupDir         = "/etc/nginx/.nebula-backups"
	sslRootDir        = "/etc/nginx/ssl"
	letsencryptLive   = "/etc/letsencrypt/live"

	scopeSitesAvailable = "sites-available"
	scopeConfD          = "conf.d"

	maxConfigBytes = 256 * 1024
	maxPEMBytes    = 64 * 1024
)

var siteNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

var domainRe = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$`)
var emailRe = regexp.MustCompile(`^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$`)
var webrootRe = regexp.MustCompile(`^/[A-Za-z0-9._/@+\-]+$`)
var absPathRe = regexp.MustCompile(`^/[A-Za-z0-9._/@+\-]+$`)

/* ------------------------------ validation ------------------------------ */

// ValidateSiteName validates a site name for the given scope and returns its
// canonical base name. Path traversal characters, slashes, semicolons, spaces
// and quote characters are always rejected.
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
		return "", errors.New("站点名称不能为空")
	}
	if strings.ContainsAny(name, "/\\;'\"`$ \t\r\n\x00") || strings.Contains(name, "..") {
		return "", errors.New("站点名称不合法：包含不允许的字符（仅支持字母、数字、点、下划线和连字符）")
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
		return "", errors.New("站点名称不合法：仅支持字母、数字、点、下划线和连字符，且须以字母或数字开头（最长 64 字符）")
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
		return "", fmt.Errorf("不支持的作用域：%s（仅支持 sites-available 或 conf.d）", s)
	}
	return s, nil
}

// ShellQuote wraps s in single quotes for POSIX shells.
func ShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// IsReservedDomain reports whether the domain is an IP literal, localhost, or
// uses a reserved / non-public TLD that Let's Encrypt cannot validate.
func IsReservedDomain(d string) bool {
	d = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(d), "."))
	if d == "" {
		return true
	}
	if d == "localhost" || strings.HasSuffix(d, ".localhost") {
		return true
	}
	if ip := net.ParseIP(d); ip != nil {
		return true
	}
	if strings.Contains(d, ":") {
		return true
	}
	if !strings.Contains(d, ".") {
		return true
	}
	for _, tld := range []string{".local", ".localdomain", ".internal", ".lan", ".home", ".corp", ".intranet", ".test", ".invalid", ".example", ".arpa"} {
		if strings.HasSuffix(d, tld) {
			return true
		}
	}
	for _, ex := range []string{"example.com", "example.net", "example.org"} {
		if d == ex || strings.HasSuffix(d, "."+ex) {
			return true
		}
	}
	return false
}

// ValidateDomain validates one domain name for certificate issuance.
func ValidateDomain(raw string) (string, error) {
	d := strings.ToLower(strings.TrimSpace(raw))
	if d == "" {
		return "", errors.New("域名不能为空")
	}
	if strings.Contains(d, "*") {
		return "", fmt.Errorf("域名不合法：%s（不支持通配符域名，请逐个填写具体域名）", raw)
	}
	if strings.ContainsAny(d, "/\\;'\"`$ \t\r\n\x00") {
		return "", fmt.Errorf("域名不合法：%s（包含不允许的字符）", raw)
	}
	if len(d) > 253 {
		return "", fmt.Errorf("域名过长：%s", raw)
	}
	if !domainRe.MatchString(d) {
		return "", fmt.Errorf("域名格式不合法：%s（仅支持字母、数字、点和连字符，标签不得以连字符开头或结尾）", raw)
	}
	if net.ParseIP(d) != nil {
		return "", fmt.Errorf("域名不能是 IP 地址：%s", raw)
	}
	if d == "localhost" {
		return "", errors.New("域名不能是 localhost")
	}
	if !strings.Contains(d, ".") {
		return "", fmt.Errorf("域名格式不合法：%s（需要包含点的完整域名）", raw)
	}
	return d, nil
}

// ValidateDomains validates a list of domains, returning normalized unique
// list. At least one domain is required.
func ValidateDomains(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return nil, errors.New("至少需要填写一个域名")
	}
	if len(raw) > 50 {
		return nil, errors.New("域名数量过多（最多 50 个）")
	}
	out := make([]string, 0, len(raw))
	seen := map[string]bool{}
	for _, r := range raw {
		// Allow comma/space separated input in one entry.
		for _, part := range splitList(r) {
			d, err := ValidateDomain(part)
			if err != nil {
				return nil, err
			}
			if !seen[d] {
				seen[d] = true
				out = append(out, d)
			}
		}
	}
	if len(out) == 0 {
		return nil, errors.New("至少需要填写一个域名")
	}
	return out, nil
}

func splitList(s string) []string {
	f := func(r rune) bool { return r == ',' || r == ';' || r == ' ' || r == '\t' || r == '\n' || r == '\r' }
	parts := strings.FieldsFunc(s, f)
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if strings.TrimSpace(p) != "" {
			out = append(out, p)
		}
	}
	return out
}

// ValidateEmail validates an email address for Let's Encrypt registration.
func ValidateEmail(raw string) (string, error) {
	e := strings.TrimSpace(raw)
	if e == "" {
		return "", errors.New("Let's Encrypt 申请需要填写邮箱（用于到期提醒与账户注册）")
	}
	if len(e) > 254 || !emailRe.MatchString(e) {
		return "", fmt.Errorf("邮箱格式不合法：%s", raw)
	}
	return e, nil
}

// ValidateWebroot validates an absolute webroot directory path.
func ValidateWebroot(raw string) (string, error) {
	w := strings.TrimSpace(raw)
	if w == "" {
		return "/var/www/html", nil
	}
	w = strings.TrimRight(w, "/")
	if w == "" {
		w = "/"
	}
	if !webrootRe.MatchString(w) || strings.Contains(w, "..") {
		return "", fmt.Errorf("webroot 目录不合法：%s（需要绝对路径，仅允许字母、数字、._/@+-）", raw)
	}
	return w, nil
}

// ValidateCertPath checks a certificate path read from remote config before
// passing it to a shell command. Returns false for unsafe-looking paths.
func ValidateCertPath(p string) bool {
	p = strings.TrimSpace(p)
	if p == "" || len(p) > 512 {
		return false
	}
	if !strings.HasPrefix(p, "/") || strings.Contains(p, "..") {
		return false
	}
	return absPathRe.MatchString(p)
}

// SafeCertName derives a filesystem-safe directory name under
// /etc/nginx/ssl/<name> from a validated site name.
func SafeCertName(base string) string {
	var b strings.Builder
	for _, r := range base {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	s := strings.Trim(b.String(), ".")
	if s == "" {
		s = "site"
	}
	if len(s) > 64 {
		s = s[:64]
	}
	return s
}
