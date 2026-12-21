package servershield

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Finding is one security-scan finding with a stable ID (type + short hash).
type Finding struct {
	ID          string `json:"id"`
	Type        string `json:"type"`
	Severity    string `json:"severity"` // high | medium | low | info
	Title       string `json:"title"`
	Detail      string `json:"detail"`
	Evidence    string `json:"evidence"`
	Path        string `json:"path,omitempty"`
	Fix         string `json:"fix,omitempty"`
	Dismissible bool   `json:"dismissible"`
}

// dscanShortHash returns the first 8 hex chars of sha256(s).
func dscanShortHash(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])[:8]
}

// dscanFindingID builds a stable finding ID from the type plus identity parts.
func dscanFindingID(typ string, parts ...string) string {
	if len(parts) == 0 {
		parts = []string{""}
	}
	return typ + "-" + dscanShortHash(typ+"|"+strings.Join(parts, "|"))
}

func dscanFinding(typ, severity, title, detail, evidence, path, fix string, idParts ...string) Finding {
	if len(idParts) == 0 {
		idParts = []string{evidence, path}
	}
	return Finding{
		ID:          dscanFindingID(typ, idParts...),
		Type:        typ,
		Severity:    severity,
		Title:       title,
		Detail:      detail,
		Evidence:    evidence,
		Path:        path,
		Fix:         fix,
		Dismissible: true,
	}
}

func dscanTruncate(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max]) + "…"
}

// dscanListen is one parsed socket line from `ss -ltnup`.
type dscanListen struct {
	Proto   string
	Addr    string
	Port    int
	Process string
	Raw     string
}

var dscanSSProcessRe = regexp.MustCompile(`users:\(\("([^"]+)"`)

// parseSsListenText parses `ss -ltnup` output into listening socket entries.
func parseSsListenText(text string) []dscanListen {
	var out []dscanListen
	seenLine := map[string]bool{}
	for _, raw := range strings.Split(text, "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "Netid") || strings.HasPrefix(line, "State") {
			continue
		}
		f := strings.Fields(line)
		if len(f) < 5 {
			continue
		}
		proto := strings.ToLower(f[0])
		switch proto {
		case "tcp", "udp", "tcp6", "udp6":
		default:
			continue
		}
		state := strings.ToUpper(f[1])
		if state != "LISTEN" && state != "UNCONN" {
			continue
		}
		local := f[4]
		idx := strings.LastIndex(local, ":")
		if idx <= 0 {
			continue
		}
		addr := local[:idx]
		portStr := local[idx+1:]
		port, err := strconv.Atoi(portStr)
		if err != nil || port <= 0 {
			continue
		}
		addr = strings.TrimPrefix(addr, "[")
		addr = strings.TrimSuffix(addr, "]")
		if i := strings.Index(addr, "%"); i > 0 {
			addr = addr[:i]
		}
		proc := ""
		if len(f) > 6 {
			rest := strings.Join(f[6:], " ")
			if m := dscanSSProcessRe.FindStringSubmatch(rest); len(m) > 1 {
				proc = m[1]
			}
		}
		key := proto + "|" + addr + "|" + strconv.Itoa(port) + "|" + proc
		if seenLine[key] {
			continue
		}
		seenLine[key] = true
		out = append(out, dscanListen{Proto: proto, Addr: addr, Port: port, Process: proc, Raw: line})
	}
	return out
}

var dscanRiskyPorts = map[int]struct {
	Name     string
	Severity string
}{
	6379:  {"Redis", "high"},
	3306:  {"MySQL", "high"},
	5432:  {"PostgreSQL", "high"},
	27017: {"MongoDB", "high"},
	9200:  {"Elasticsearch", "high"},
	11211: {"Memcached", "high"},
	2375:  {"Docker API（未加密）", "high"},
	2376:  {"Docker API（TLS）", "high"},
	3389:  {"RDP 远程桌面", "high"},
	21:    {"FTP", "medium"},
	23:    {"Telnet", "medium"},
}

func dscanIsWildcardAddr(addr string) bool {
	switch strings.TrimSpace(addr) {
	case "", "0.0.0.0", "::", "*", "[::]", "::ffff:0.0.0.0":
		return true
	}
	return false
}

// detectExposure finds high-risk services bound to wildcard addresses, IP
// forwarding and the Docker socket.
func detectExposure(root string, sysctlVals map[string]string, ssOutput string) []Finding {
	var out []Finding
	entries := parseSsListenText(ssOutput)
	seen := map[string]bool{}
	for _, e := range entries {
		info, ok := dscanRiskyPorts[e.Port]
		if !ok || !dscanIsWildcardAddr(e.Addr) {
			continue
		}
		proto := strings.TrimSuffix(e.Proto, "6")
		key := proto + "|" + strconv.Itoa(e.Port)
		if seen[key] {
			continue
		}
		seen[key] = true
		proc := e.Process
		if proc == "" {
			proc = "未知进程"
		}
		bind := e.Addr
		if bind == "" {
			bind = "*"
		}
		out = append(out, dscanFinding(
			"exposure", info.Severity,
			fmt.Sprintf("%s 服务（%d）暴露在公网接口", info.Name, e.Port),
			fmt.Sprintf("%s 服务监听在 %s:%d（所有网卡），可能被外网直接访问；建议仅监听 127.0.0.1 或通过防火墙限制来源", info.Name, bind, e.Port),
			fmt.Sprintf("%s %s:%d process=%s", proto, bind, e.Port, proc),
			"",
			fmt.Sprintf("将 %s 配置为仅监听 127.0.0.1，或通过防火墙/安全组仅放行可信来源", info.Name),
			"port", proto, strconv.Itoa(e.Port),
		))
	}
	vals := sysctlVals
	if vals == nil {
		vals = hwLoadSysctlFiles(root)
	}
	if v, ok := vals["net.ipv4.ip_forward"]; ok && strings.TrimSpace(v) == "1" {
		out = append(out, dscanFinding(
			"exposure", "info",
			"已开启 IP 转发",
			"net.ipv4.ip_forward=1，主机将转发非本机流量；如非路由器、容器宿主机或 NAT 网关，建议关闭",
			"net.ipv4.ip_forward = 1",
			"",
			"如无需转发，执行 sysctl -w net.ipv4.ip_forward=0 并在 /etc/sysctl.d 中持久化",
			"ip_forward",
		))
	}
	if fi, ok := hwStat(root, "/var/run/docker.sock"); ok {
		mode := fmt.Sprintf("0%o", fi.Mode().Perm())
		if fi.Mode()&os.ModeSocket != 0 {
			mode += " (socket)"
		}
		out = append(out, dscanFinding(
			"exposure", "info",
			"检测到 Docker Socket",
			"存在 /var/run/docker.sock，可访问该 socket 的用户等价于拥有宿主机 root 权限，请确认其权限与属组",
			fmt.Sprintf("/var/run/docker.sock 权限 %s", mode),
			"/var/run/docker.sock",
			"限制 docker 组用户范围，或使用 rootless Docker / 仅挂载必要的 socket",
			"docker.sock",
		))
	}
	return out
}

var (
	dscanPlainPwRe    = regexp.MustCompile(`(?i)['"]?([a-z0-9_.-]*(?:password|passwd|db_pass|secret)[a-z0-9_.-]*)['"]?\s*(?:=>|[=:])\s*['"]([^'"]{4,})['"]`)
	dscanUnquotedPwRe = regexp.MustCompile(`(?i)^\s*(?:export\s+)?([a-z0-9_.-]*(?:password|passwd|db_pass|secret)[a-z0-9_.-]*)\s*=\s*([^\s'"#][^\s#]{3,})\s*$`)
	dscanDefinePwRe   = regexp.MustCompile(`(?i)define\s*\(\s*['"]([A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET)[A-Z0-9_]*)['"]\s*,\s*['"]([^'"]{4,})['"]`)
	dscanConfigNames  = map[string]bool{
		"wp-config.php":     true,
		"config.php":        true,
		"configuration.php": true,
		"settings.php":      true,
		".env":              true,
	}
)

func dscanIsConfigFile(name string) bool {
	lower := strings.ToLower(name)
	if dscanConfigNames[lower] {
		return true
	}
	return strings.HasSuffix(lower, ".env")
}

func dscanLooksLikePlaceholder(v string) bool {
	t := strings.TrimSpace(strings.ToLower(v))
	if t == "" {
		return true
	}
	if strings.HasPrefix(t, "$") || strings.Contains(t, "(") || strings.Contains(t, "env[") {
		return true
	}
	switch t {
	case "***", "changeme", "change_me", "password", "your_password", "your-password", "example", "xxx", "xxxx", "null", "none":
		return true
	}
	return false
}

// detectWeakPasswords finds empty-password accounts, insecure SSH password
// login settings and plaintext secrets in web config files (values masked).
func detectWeakPasswords(root string) []Finding {
	var out []Finding
	if shData, ok := hwReadFile(root, "/etc/shadow"); ok {
		loginable := map[string]bool{}
		if pwData, ok2 := hwReadFile(root, "/etc/passwd"); ok2 {
			for _, p := range hwParsePasswd(string(pwData)) {
				loginable[p.User] = hwLoginableShell(p.Shell)
			}
		}
		for _, e := range hwParseShadow(string(shData)) {
			if e.Hash != "" || !loginable[e.User] {
				continue
			}
			out = append(out, dscanFinding(
				"weak-password", "high",
				fmt.Sprintf("账号 %s 为空密码", e.User),
				"可登录账号在 /etc/shadow 中的密码字段为空，任何人无需密码即可登录该账号",
				fmt.Sprintf("/etc/shadow: 账号 %s 第 2 字段为空", e.User),
				"/etc/shadow",
				fmt.Sprintf("为该账号设置强密码，或锁定账号（passwd -l %s）", e.User),
				"empty", e.User,
			))
		}
	}

	if hwFileExists(root, "/etc/ssh/sshd_config") {
		cfg := hwParseSSHD(root)
		permit := strings.ToLower(strings.TrimSpace(cfg.Values["permitrootlogin"]))
		if permit == "" {
			permit = "prohibit-password"
		}
		passAuth := strings.ToLower(strings.TrimSpace(cfg.Values["passwordauthentication"]))
		if passAuth == "" {
			passAuth = "yes"
		}
		if permit == "yes" && passAuth != "no" {
			out = append(out, dscanFinding(
				"weak-password", "high",
				"SSH 允许 root 使用密码登录",
				"PermitRootLogin=yes 且密码认证已开启，攻击者可对 root 账号进行密码暴力破解",
				"PermitRootLogin yes; PasswordAuthentication "+passAuth,
				"/etc/ssh/sshd_config",
				"将 PermitRootLogin 设为 prohibit-password，并优先禁用 PasswordAuthentication 改用密钥登录",
				"root-password-login",
			))
		}
		if passAuth != "no" {
			out = append(out, dscanFinding(
				"weak-password", "medium",
				"SSH 密码认证已开启",
				"PasswordAuthentication 处于开启状态，存在弱口令被暴力破解的风险；如已配置公钥建议改用密钥登录",
				"PasswordAuthentication "+passAuth,
				"/etc/ssh/sshd_config",
				"配置 SSH 公钥后设置 PasswordAuthentication no，并配合 fail2ban 防爆破",
				"ssh-password-auth",
			))
		}
	}

	// Plaintext secrets in web config files.
	scanned := 0
	const maxScan = 200
	seenPath := map[string]bool{}
	var bases []string
	for _, base := range []string{"/var/www", "/opt"} {
		if !hwPathExists(root, base) {
			continue
		}
		bases = append(bases, base)
	}
	for _, base := range bases {
		fullBase := hwPath(root, base)
		_ = filepath.WalkDir(fullBase, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				if d != nil && d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if scanned >= maxScan {
				return filepath.SkipAll
			}
			if d.IsDir() {
				name := d.Name()
				if name == "node_modules" || name == ".git" || name == ".svn" {
					return filepath.SkipDir
				}
				return nil
			}
			if !d.Type().IsRegular() || !dscanIsConfigFile(d.Name()) {
				return nil
			}
			info, err := d.Info()
			if err != nil || info.Size() > 1<<20 {
				return nil
			}
			logical := hwLogical(root, path)
			if seenPath[logical] {
				return nil
			}
			seenPath[logical] = true
			scanned++
			data, err := os.ReadFile(path)
			if err != nil {
				return nil
			}
			lines := strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n")
			for i, line := range lines {
				lineNo := i + 1
				trimmed := strings.TrimSpace(line)
				if trimmed == "" || strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, "//") ||
					strings.HasPrefix(trimmed, "/*") || strings.HasPrefix(trimmed, "*") || strings.HasPrefix(trimmed, ";") {
					continue
				}
				type hit struct{ key string }
				var hits []hit
				for _, m := range dscanPlainPwRe.FindAllStringSubmatch(line, -1) {
					if len(m) >= 3 && !dscanLooksLikePlaceholder(m[2]) {
						hits = append(hits, hit{key: m[1]})
					}
				}
				for _, m := range dscanDefinePwRe.FindAllStringSubmatch(line, -1) {
					if len(m) >= 3 && !dscanLooksLikePlaceholder(m[2]) {
						hits = append(hits, hit{key: m[1]})
					}
				}
				if len(hits) == 0 {
					if m := dscanUnquotedPwRe.FindStringSubmatch(line); len(m) >= 3 && !dscanLooksLikePlaceholder(m[2]) {
						hits = append(hits, hit{key: m[1]})
					}
				}
				seenKey := map[string]bool{}
				for _, h := range hits {
					if seenKey[h.key] {
						continue
					}
					seenKey[h.key] = true
					out = append(out, dscanFinding(
						"weak-password", "medium",
						"配置文件中存在明文密码",
						fmt.Sprintf("在 %s 第 %d 行检测到明文密码/密钥（键名 %s），已脱敏不显示明文；建议迁移到环境变量或密钥管理并限制文件权限", logical, lineNo, h.key),
						fmt.Sprintf("%s:%d %s = ***", logical, lineNo, h.key),
						logical,
						"将密码改为从环境变量读取，并设置配置文件权限为 0600、禁止通过 Web 访问",
						"plaintext", logical, strconv.Itoa(lineNo), h.key,
					))
				}
			}
			return nil
		})
	}
	return out
}

type dscanSensitiveFile struct {
	Rel      string
	Severity string
	Title    string
	Detail   string
}

var dscanSensitiveFiles = []dscanSensitiveFile{
	{".git/HEAD", "high", "网站目录暴露 .git 仓库", "网站根目录下存在 .git/HEAD，源码与历史提交可能被直接下载，存在源码泄露风险"},
	{".svn/entries", "medium", "网站目录暴露 .svn 目录", "网站根目录下存在 .svn/entries，SVN 元数据可能泄露源码"},
	{".env", "high", "网站目录存在 .env 配置文件", "网站根目录下存在 .env 文件，可能包含数据库密码、API 密钥等敏感配置"},
	{"wp-config.php.bak", "high", "网站目录存在 WordPress 配置备份", "存在 wp-config.php.bak 备份文件，可直接读取数据库账号密码"},
	{"wp-config.php~", "high", "网站目录存在 WordPress 配置备份", "存在 wp-config.php~ 编辑器备份文件，可直接读取数据库账号密码"},
	{"phpinfo.php", "medium", "网站目录存在 phpinfo 探针文件", "phpinfo.php 会泄露 PHP 配置、路径、环境变量等敏感信息"},
	{"info.php", "medium", "网站目录存在 phpinfo 探针文件", "info.php 可能输出 PHP 配置与环境信息"},
	{"backup.zip", "medium", "网站目录存在备份压缩包", "网站根目录下存在 backup.zip，备份文件可能被直接下载"},
	{"backup.tar.gz", "medium", "网站目录存在备份压缩包", "网站根目录下存在 backup.tar.gz，备份文件可能被直接下载"},
	{"backup.sql", "medium", "网站目录存在数据库导出文件", "网站根目录下存在 backup.sql，数据库内容可能被直接下载"},
	{"dump.sql", "medium", "网站目录存在数据库导出文件", "网站根目录下存在 dump.sql，数据库内容可能被直接下载"},
	{"shell.php", "high", "网站目录存在疑似 Webshell（shell.php）", "网站根目录下存在 shell.php，可能是攻击者遗留的命令执行后门，请立即检查内容并隔离"},
}

type dscanSite struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Root string `json:"root"`
}

func dscanSiteRoots(root, sitesJSON string) []string {
	var roots []string
	seen := map[string]bool{}
	add := func(r string) {
		r = strings.TrimSpace(r)
		if r == "" || !strings.HasPrefix(r, "/") {
			return
		}
		r = filepath.ToSlash(filepath.Clean(r))
		if seen[r] {
			return
		}
		if fi, ok := hwStat(root, r); !ok || !fi.IsDir() {
			return
		}
		seen[r] = true
		roots = append(roots, r)
	}
	if strings.TrimSpace(sitesJSON) != "" {
		var list []dscanSite
		if err := json.Unmarshal([]byte(sitesJSON), &list); err == nil {
			for _, s := range list {
				add(s.Root)
			}
		} else {
			var wrap struct {
				Sites []dscanSite `json:"sites"`
			}
			if err := json.Unmarshal([]byte(sitesJSON), &wrap); err == nil {
				for _, s := range wrap.Sites {
					add(s.Root)
				}
			}
		}
	}
	if len(roots) == 0 {
		for _, r := range []string{"/var/www", "/usr/share/nginx/html", "/var/www/html"} {
			add(r)
		}
	}
	return roots
}

var dscanAutoindexRe = regexp.MustCompile(`(?i)^\s*autoindex\s+on\s*;?\s*$`)

// detectWebFiles checks site roots for sensitive files, *.sql dumps and nginx
// autoindex directives.
func detectWebFiles(root, sitesJSON string) []Finding {
	var out []Finding
	seenFinding := map[string]bool{}
	emit := func(f Finding) {
		if seenFinding[f.ID] {
			return
		}
		seenFinding[f.ID] = true
		out = append(out, f)
	}
	for _, siteRoot := range dscanSiteRoots(root, sitesJSON) {
		for _, sf := range dscanSensitiveFiles {
			logical := filepath.ToSlash(filepath.Join(siteRoot, sf.Rel))
			if !hwPathExists(root, logical) {
				continue
			}
			emit(dscanFinding(
				"web-files", sf.Severity, sf.Title,
				sf.Detail,
				logical,
				logical,
				"删除该敏感文件/目录，并通过 Web 服务器配置（如 location ~ /\\.）禁止访问",
				"webfile", logical,
			))
		}
		// *.sql files in root (first 20 entries sorted).
		entries, err := os.ReadDir(hwPath(root, siteRoot))
		if err == nil {
			var sqlFiles []string
			for _, e := range entries {
				if e.IsDir() {
					continue
				}
				name := e.Name()
				if strings.HasSuffix(strings.ToLower(name), ".sql") {
					sqlFiles = append(sqlFiles, name)
				}
			}
			sort.Strings(sqlFiles)
			if len(sqlFiles) > 20 {
				sqlFiles = sqlFiles[:20]
			}
			for _, name := range sqlFiles {
				logical := filepath.ToSlash(filepath.Join(siteRoot, name))
				emit(dscanFinding(
					"web-files", "medium", "网站目录存在数据库导出文件",
					"网站根目录下存在 .sql 导出文件，数据库内容可能被直接下载",
					logical,
					logical,
					"将导出文件移出网站根目录并限制访问，必要时删除",
					"webfile", logical,
				))
			}
		}
	}

	// Directory listing: nginx autoindex on.
	var confs []string
	confs = append(confs, hwGlob(root, "/etc/nginx/conf.d/*.conf")...)
	confs = append(confs, hwGlob(root, "/etc/nginx/sites-enabled/*")...)
	seenConf := map[string]bool{}
	for _, logical := range confs {
		if seenConf[logical] {
			continue
		}
		seenConf[logical] = true
		fi, ok := hwStat(root, logical)
		if !ok || fi.IsDir() || fi.Size() > 1<<20 {
			continue
		}
		data, ok := hwReadFile(root, logical)
		if !ok {
			continue
		}
		for i, raw := range strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n") {
			line := strings.TrimSpace(raw)
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			code := line
			if idx := strings.Index(code, "#"); idx >= 0 {
				code = strings.TrimSpace(code[:idx])
			}
			if dscanAutoindexRe.MatchString(code) {
				lineNo := i + 1
				emit(dscanFinding(
					"web-files", "medium",
					"Nginx 开启目录列表（autoindex on）",
					"Web 服务器配置开启了目录自动索引，未设置默认首页的目录内容可能被直接浏览",
					fmt.Sprintf("%s:%d: %s", logical, lineNo, line),
					logical,
					"将对应 server/location 中的 autoindex 设为 off，并执行 nginx -t && systemctl reload nginx",
					"autoindex", logical, strconv.Itoa(lineNo), line,
				))
			}
		}
	}
	return out
}

// baselineFindings converts failed hardening checks into findings.
func baselineFindings(checks []HardeningCheck) []Finding {
	var out []Finding
	for _, c := range checks {
		if c.Status != "failed" {
			continue
		}
		sev := c.Risk
		switch sev {
		case "high", "medium", "low", "info":
		default:
			sev = "medium"
		}
		fix := "请参考检查说明手动修复"
		if c.AutoFix {
			fix = "可在「系统加固」页签中生成计划并一键应用修复"
		}
		out = append(out, dscanFinding(
			"baseline", sev,
			"基线未通过："+c.Title,
			fmt.Sprintf("%s（分类：%s；当前：%s；期望：%s）", c.Desc, c.Category, c.Current, c.Expected),
			fmt.Sprintf("current=%s; expected=%s", c.Current, c.Expected),
			"",
			fix,
			c.ID,
		))
	}
	return out
}

type dscanCronPattern struct {
	Label    string
	Severity string
	Re       *regexp.Regexp
}

var dscanCronPatterns = []dscanCronPattern{
	{"从裸 IP 或短链接下载并管道执行", "high", regexp.MustCompile(`(?i)\b(?:curl|wget)\b[^\n]*(?:https?://(?:\d{1,3}\.){3}\d{1,3}|bit\.ly|tinyurl\.com|t\.cn|is\.gd|goo\.gl)[^\n]*\|`)},
	{"下载内容并管道给解释器执行", "high", regexp.MustCompile(`(?i)\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|dash|zsh|ksh|python[0-9.]*|perl|php|ruby)\b`)},
	{"使用 /dev/tcp 建立反弹连接", "high", regexp.MustCompile(`/dev/(?:tcp|udp)/`)},
	{"nc -e 反弹 Shell", "high", regexp.MustCompile(`(?i)\bn(?:c|cat)\b[^\n]*\s-e\s+`)},
	{"socat exec 反弹 Shell", "high", regexp.MustCompile(`(?i)\bsocat\s+exec\b`)},
	{"base64 解码可疑载荷", "medium", regexp.MustCompile(`(?i)\bbase64\s+(?:-d|--decode)\b`)},
}

// detectCron scans crontab files and `crontab -l` output for suspicious lines.
func detectCron(root, crontabOutput string) []Finding {
	type source struct {
		Logical string
		Content string
	}
	var sources []source
	if b, ok := hwReadFile(root, "/etc/crontab"); ok {
		sources = append(sources, source{"/etc/crontab", string(b)})
	}
	paths := []string{}
	paths = append(paths, hwGlob(root, "/etc/cron.d/*")...)
	paths = append(paths, hwGlob(root, "/var/spool/cron/crontabs/*")...)
	paths = append(paths, hwGlob(root, "/var/spool/cron/*")...)
	seen := map[string]bool{}
	for _, p := range paths {
		if seen[p] {
			continue
		}
		seen[p] = true
		fi, ok := hwStat(root, p)
		if !ok || fi.IsDir() || fi.Size() > 1<<20 {
			continue
		}
		if b, ok := hwReadFile(root, p); ok {
			sources = append(sources, source{p, string(b)})
		}
	}
	if strings.TrimSpace(crontabOutput) != "" {
		sources = append(sources, source{"crontab -l", crontabOutput})
	}
	var out []Finding
	seenID := map[string]bool{}
	for _, src := range sources {
		for i, raw := range strings.Split(strings.ReplaceAll(src.Content, "\r\n", "\n"), "\n") {
			line := strings.TrimSpace(raw)
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			for _, pat := range dscanCronPatterns {
				if !pat.Re.MatchString(line) {
					continue
				}
				lineNo := i + 1
				ev := dscanTruncate(line, 240)
				f := dscanFinding(
					"cron", pat.Severity,
					"定时任务存在可疑命令："+pat.Label,
					fmt.Sprintf("在 %s 第 %d 行命中可疑特征（%s），可能是持久化后门或恶意下载执行", src.Logical, lineNo, pat.Label),
					fmt.Sprintf("%s:%d %s", src.Logical, lineNo, ev),
					src.Logical,
					"确认该定时任务来源；如非授权请立即删除，并排查账号与持久化入口",
					"cron", src.Logical, line,
				)
				if !seenID[f.ID] {
					seenID[f.ID] = true
					out = append(out, f)
				}
				break
			}
		}
	}
	return out
}

type dscanMalwarePattern struct {
	Label    string
	Severity string
	Re       *regexp.Regexp
}

var dscanMalwarePatterns = []dscanMalwarePattern{
	{"挖矿进程特征", "high", regexp.MustCompile(`(?i)(?:xmrig|minerd|kdevtmpfsi|kinsing|stratum\+tcp|stratum\+ssl)`)},
	{"bash 反弹 Shell", "high", regexp.MustCompile(`bash\s+-i\s+>&\s*/dev/(?:tcp|udp)/`)},
	{"nc -e 反弹 Shell", "high", regexp.MustCompile(`(?i)\bn(?:c|cat)\b[^\n]*\s-e\s+`)},
	{"socat exec 反弹 Shell", "high", regexp.MustCompile(`(?i)\bsocat\s+exec\b`)},
	{"Python 反弹 Shell", "high", regexp.MustCompile(`(?i)\bpython[0-9.]*\s+-c\s+[^\n]*\bsocket\b`)},
	{"Perl 反弹 Shell", "high", regexp.MustCompile(`(?i)\bperl\s+-e\s+[^\n]*socket`)},
}

// detectMalware inspects the `ps -eo pid,user,args` output for mining /
// reverse-shell features, temporary-dir executables and ld.so.preload.
func detectMalware(root, psOutput string) []Finding {
	var out []Finding
	seenProc := map[string]bool{}
	for _, raw := range strings.Split(psOutput, "\n") {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		f := strings.Fields(line)
		if len(f) < 3 || strings.EqualFold(f[0], "PID") {
			continue
		}
		pid := f[0]
		user := f[1]
		idx := strings.Index(line, user)
		if idx < 0 {
			continue
		}
		args := strings.TrimSpace(line[idx+len(user):])
		if args == "" || strings.HasPrefix(args, "ps -eo") {
			continue
		}
		for _, pat := range dscanMalwarePatterns {
			if !pat.Re.MatchString(args) {
				continue
			}
			if seenProc[args] {
				break
			}
			seenProc[args] = true
			out = append(out, dscanFinding(
				"malware", pat.Severity,
				"发现可疑进程："+pat.Label,
				fmt.Sprintf("进程 %s（用户 %s）命令行命中特征「%s」", pid, user, pat.Label),
				dscanTruncate(fmt.Sprintf("pid=%s user=%s args=%s", pid, user, args), 240),
				"",
				"确认进程来源；如为异常进程请立即终止，并排查 cron、systemd、ld.so.preload 等持久化入口",
				"proc", args,
			))
			break
		}
	}

	// Executable regular files in temporary directories.
	for _, dir := range []string{"/tmp", "/var/tmp", "/dev/shm"} {
		if fi, ok := hwStat(root, dir); !ok || !fi.IsDir() {
			continue
		}
		fullBase := hwPath(root, dir)
		visited := 0
		_ = filepath.WalkDir(fullBase, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				if d != nil && d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			visited++
			if visited > 2000 {
				return filepath.SkipAll
			}
			rel, rerr := filepath.Rel(fullBase, path)
			if rerr != nil {
				return nil
			}
			depth := 0
			if rel != "." {
				depth = strings.Count(filepath.ToSlash(rel), "/") + 1
			}
			if d.IsDir() {
				if depth >= 2 {
					return filepath.SkipDir
				}
				return nil
			}
			if !d.Type().IsRegular() {
				return nil
			}
			info, ierr := d.Info()
			if ierr != nil || info.Size() <= 0 || info.Mode().Perm()&0o111 == 0 {
				return nil
			}
			logical := hwLogical(root, path)
			mtime := info.ModTime().UTC().Format(time.RFC3339)
			if info.ModTime().IsZero() {
				mtime = "unknown"
			}
			out = append(out, dscanFinding(
				"malware", "medium",
				"临时目录存在可执行文件",
				"临时目录下的可执行文件常被恶意程序用作落地文件，请确认其来源",
				fmt.Sprintf("%s（大小 %d 字节，mtime %s，权限 0%o）", logical, info.Size(), mtime, info.Mode().Perm()),
				logical,
				"确认来源；非必要请删除该可执行文件，并检查相关进程与计划任务",
				"tmpexec", logical,
			))
			return nil
		})
	}

	if fi, ok := hwStat(root, "/etc/ld.so.preload"); ok && !fi.IsDir() {
		out = append(out, dscanFinding(
			"malware", "high",
			"检测到 /etc/ld.so.preload 动态库预加载",
			"ld.so.preload 会被全局加载器预加载，常被用于注入恶意共享库以劫持系统命令；正常系统通常不存在该文件",
			fmt.Sprintf("存在 /etc/ld.so.preload（%d 字节）", fi.Size()),
			"/etc/ld.so.preload",
			"检查其内容；若并非管理员主动配置，请立即移除并排查入侵",
			"ld.so.preload",
		))
	}
	return out
}
