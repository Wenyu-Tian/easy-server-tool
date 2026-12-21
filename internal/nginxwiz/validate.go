package nginxwiz

import (
	"fmt"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

/* ------------------------------ remote paths ------------------------------ */

const (
	nginxConfPath     = "/etc/nginx/nginx.conf"
	sitesAvailableDir = "/etc/nginx/sites-available"
	sitesEnabledDir   = "/etc/nginx/sites-enabled"
	confDDir          = "/etc/nginx/conf.d"
	backupRootDir     = "/var/backups/nebula-nginx"
	appBaseDir        = "/opt/nebula-apps"
	appEnvDir         = "/etc/nebula-apps"
	systemdUnitDir    = "/etc/systemd/system"
	maxBackups        = 50
	maxConfigBytes    = 256 * 1024
)

const (
	scopeSitesAvailable = "sites-available"
	scopeConfD          = "conf.d"
)

/* ------------------------------ regexps ------------------------------ */

var (
	siteNameRe   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$`)
	domainRe     = regexp.MustCompile(`^[A-Za-z0-9.*_-]+$`)
	envKeyRe     = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
	unixUserRe   = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`)
	phpVersionRe = regexp.MustCompile(`^[0-9]+\.[0-9]+$`)
	proxyHostRe  = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	backupIDRe   = regexp.MustCompile(`^[0-9]{8}T[0-9]{6}Z(?:-[0-9]+)?$`)
	appPortRe    = regexp.MustCompile(`^[0-9]{1,5}$`)
)

// dangerous shell metacharacters are rejected in user-supplied commands.
var shellDangerChars = []string{";", "&&", "||", "|", "`", "$(", "${", ">", "<", "\n", "\r", "\x00"}

/* ------------------------------ validation ------------------------------ */

// ValidateSiteName validates a wizard site name: ^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$.
func ValidateSiteName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", fmt.Errorf("站点名称不能为空")
	}
	if !siteNameRe.MatchString(name) {
		return "", fmt.Errorf("站点名称不合法：仅支持字母、数字、下划线和连字符，须以字母或数字开头，最长 41 个字符")
	}
	return name, nil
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

// ValidateSiteRef validates a (name, scope) pair as used by batch/backup APIs.
func ValidateSiteRef(scopeRaw, nameRaw string) (scope, base string, err error) {
	scope, err = NormalizeScope(scopeRaw)
	if err != nil {
		return "", "", err
	}
	name := strings.TrimSpace(nameRaw)
	if name == "" {
		return "", "", fmt.Errorf("站点名称不能为空")
	}
	base = name
	if scope == scopeConfD {
		switch {
		case strings.HasSuffix(base, ".conf.disabled"):
			base = strings.TrimSuffix(base, ".conf.disabled")
		case strings.HasSuffix(base, ".conf"):
			base = strings.TrimSuffix(base, ".conf")
		}
	}
	// Accept the wider nginx plugin name charset (dots allowed) so existing
	// sites created by the nginx panel can be managed here too.
	if !regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`).MatchString(base) || strings.Contains(base, "..") {
		return "", "", fmt.Errorf("站点名称不合法：仅支持字母、数字、点、下划线和连字符，且须以字母或数字开头（最长 64 字符）")
	}
	return scope, base, nil
}

// NormalizeDomains trims, lowercases, dedupes and validates domain names.
// Wildcard domains (*.example.com) and IP addresses are accepted.
func NormalizeDomains(raw []string) ([]string, error) {
	in := raw
	// Allow a single comma/whitespace separated string as well.
	if len(raw) == 1 && strings.Contains(raw[0], ",") {
		in = strings.Split(raw[0], ",")
	}
	out := make([]string, 0, len(in))
	seen := map[string]bool{}
	for _, d := range in {
		for _, piece := range strings.Split(d, ",") {
			p := strings.ToLower(strings.TrimSpace(piece))
			if p == "" {
				continue
			}
			if len(p) > 253 {
				return nil, fmt.Errorf("域名过长：%s", p)
			}
			if !domainRe.MatchString(p) || strings.Contains(p, "..") {
				return nil, fmt.Errorf("域名不合法：%s（仅支持字母、数字、点、星号、下划线和连字符）", p)
			}
			if strings.Contains(p, "*") {
				if !strings.HasPrefix(p, "*.") || strings.Count(p, "*") != 1 || len(p) < 4 {
					return nil, fmt.Errorf("通配域名不合法：%s（仅支持 *.example.com 形式）", p)
				}
			}
			if !seen[p] {
				seen[p] = true
				out = append(out, p)
			}
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("至少需要填写一个域名或 IP")
	}
	if len(out) > 32 {
		return nil, fmt.Errorf("域名数量过多（最多 32 个）")
	}
	return out, nil
}

// ValidatePort validates a TCP port in 1..65535.
func ValidatePort(port int, label string) error {
	if port < 1 || port > 65535 {
		return fmt.Errorf("%s不合法：%d（范围 1-65535）", label, port)
	}
	return nil
}

// ValidateListenPort validates a requested nginx listen port (0 means default 80).
func ValidateListenPort(port int) (int, error) {
	if port == 0 {
		return 80, nil
	}
	if err := ValidatePort(port, "监听端口"); err != nil {
		return 0, err
	}
	return port, nil
}

// EnvPair is one environment variable entry.
type EnvPair struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// NormalizeEnv validates environment variables and returns a stable order.
func NormalizeEnv(env []EnvPair) ([]EnvPair, error) {
	out := make([]EnvPair, 0, len(env))
	seen := map[string]bool{}
	for _, kv := range env {
		k := strings.TrimSpace(kv.Key)
		if k == "" && strings.TrimSpace(kv.Value) == "" {
			continue
		}
		if !envKeyRe.MatchString(k) {
			return nil, fmt.Errorf("环境变量名不合法：%q（仅支持字母、数字、下划线，不能以数字开头）", kv.Key)
		}
		if seen[k] {
			return nil, fmt.Errorf("环境变量重复：%s", k)
		}
		if strings.ContainsAny(kv.Value, "\n\r\x00") {
			return nil, fmt.Errorf("环境变量 %s 的值不能包含换行或空字节", k)
		}
		if len(kv.Value) > 4096 {
			return nil, fmt.Errorf("环境变量 %s 的值过长（上限 4KB）", k)
		}
		if len(out) >= 128 {
			return nil, fmt.Errorf("环境变量数量过多（最多 128 个）")
		}
		seen[k] = true
		out = append(out, EnvPair{Key: k, Value: kv.Value})
	}
	return out, nil
}

// ValidateStartCommand rejects shell injection metacharacters in a start
// command destined for a systemd unit.
func ValidateStartCommand(cmd string) (string, error) {
	c := strings.TrimSpace(cmd)
	if c == "" {
		return "", fmt.Errorf("启动命令不能为空")
	}
	if len(c) > 1024 {
		return "", fmt.Errorf("启动命令过长（上限 1024 字符）")
	}
	// Allow the JS arrow function token "=>" (common in `node -e` commands);
	// redirection ">" itself stays forbidden.
	check := strings.ReplaceAll(c, "=>", "")
	for _, bad := range shellDangerChars {
		if strings.Contains(check, bad) {
			lbl := bad
			if bad == "\n" || bad == "\r" {
				lbl = "换行"
			}
			return "", fmt.Errorf("启动命令包含不允许的字符或序列：%s", lbl)
		}
	}
	return c, nil
}

// ValidateAbsDir validates an absolute directory path used for root/cwd.
func ValidateAbsDir(raw, label string) (string, error) {
	p := strings.TrimSpace(raw)
	if p == "" {
		return "", nil
	}
	if !strings.HasPrefix(p, "/") || strings.Contains(p, "..") || len(p) > 256 {
		return "", fmt.Errorf("%s必须是绝对路径且不能包含 ..", label)
	}
	for _, r := range p {
		if !(r == '/' || r == '.' || r == '_' || r == '-' || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')) {
			return "", fmt.Errorf("%s包含不允许的字符：%s", label, p)
		}
	}
	if strings.Contains(p, "//") {
		return "", fmt.Errorf("%s格式不合法：%s", label, p)
	}
	return strings.TrimRight(p, "/"), nil
}

// ValidateUnixUser validates the user that runs a systemd application service.
func ValidateUnixUser(raw string) (string, error) {
	u := strings.TrimSpace(raw)
	if u == "" {
		u = "ubuntu"
	}
	if !unixUserRe.MatchString(u) {
		return "", fmt.Errorf("运行用户不合法：%s", raw)
	}
	return u, nil
}

// ValidateProxyTarget validates a proxy_pass target: http(s)://host[:port][/path]
// or host:port.
func ValidateProxyTarget(raw string) (string, error) {
	t := strings.TrimSpace(raw)
	if t == "" {
		return "", fmt.Errorf("反向代理目标不能为空（例如 http://127.0.0.1:8080）")
	}
	if len(t) > 256 {
		return "", fmt.Errorf("反向代理目标过长")
	}
	if strings.ContainsAny(t, " ;'\"`$\\<>|\n\r\t") {
		return "", fmt.Errorf("反向代理目标包含不允许的字符")
	}
	withScheme := t
	if !strings.Contains(t, "://") {
		withScheme = "http://" + t
	}
	u, err := url.Parse(withScheme)
	if err != nil {
		return "", fmt.Errorf("反向代理目标格式不合法：%s", t)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", fmt.Errorf("反向代理目标仅支持 http:// 或 https://")
	}
	host := u.Hostname()
	if host == "" || !proxyHostRe.MatchString(host) {
		return "", fmt.Errorf("反向代理目标主机不合法：%s", t)
	}
	if portStr := u.Port(); portStr != "" {
		p, perr := strconv.Atoi(portStr)
		if perr != nil {
			return "", fmt.Errorf("反向代理目标端口不合法：%s", portStr)
		}
		if err := ValidatePort(p, "反向代理目标端口"); err != nil {
			return "", err
		}
	}
	if u.Path != "" && u.Path != "/" {
		if strings.Contains(u.Path, "..") {
			return "", fmt.Errorf("反向代理目标路径不合法")
		}
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("反向代理目标不能包含查询参数或锚点")
	}
	res := u.Scheme + "://" + u.Host
	if u.Path != "" && u.Path != "/" {
		res += strings.TrimRight(u.Path, "/")
	}
	return res, nil
}

// ValidateHealthPath validates an optional health check path (must start with /).
func ValidateHealthPath(raw string) (string, error) {
	p := strings.TrimSpace(raw)
	if p == "" {
		return "", nil
	}
	if !strings.HasPrefix(p, "/") || len(p) > 128 || strings.ContainsAny(p, " ;'\"`$\\<>|\n\r\t") {
		return "", fmt.Errorf("健康检查路径必须以 / 开头且不包含空白或特殊字符")
	}
	return p, nil
}

// ValidatePHPSocket validates a php-fpm socket path.
func ValidatePHPSocket(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", nil
	}
	if !strings.HasPrefix(s, "/run/php/php") || strings.Contains(s, "..") || strings.ContainsAny(s, " ;'\"`$\\<>|\n\r\t") {
		return "", fmt.Errorf("PHP-FPM socket 路径不合法：%s", s)
	}
	return s, nil
}

// ValidateBackupID validates a backup directory id.
func ValidateBackupID(raw string) (string, error) {
	id := strings.TrimSpace(raw)
	if !backupIDRe.MatchString(id) {
		return "", fmt.Errorf("备份 ID 不合法")
	}
	return id, nil
}

// ShellQuote wraps s in single quotes for POSIX shells.
func ShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// UniqueStrings removes duplicates preserving order.
func UniqueStrings(in []string) []string {
	out := make([]string, 0, len(in))
	seen := map[string]bool{}
	for _, s := range in {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

// SortEnvKeys returns the keys of env sorted alphabetically.
func SortEnvKeys(env []EnvPair) []string {
	keys := make([]string, 0, len(env))
	for _, kv := range env {
		keys = append(keys, kv.Key)
	}
	sort.Strings(keys)
	return keys
}
