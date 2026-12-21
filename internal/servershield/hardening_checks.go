package servershield

import (
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
)

type hwMeta struct {
	ID       string
	Category string
	Title    string
	Desc     string
	Risk     string
	Expected string
	AutoFix  bool
}

// hwDefinitions is the ordered catalogue of every hardening check.
var hwDefinitions = []hwMeta{
	// ssh
	{"ssh-root-login", "ssh", "禁止 root 密码登录", "PermitRootLogin 设置为 no 或 prohibit-password，仅允许 root 使用密钥登录", "high", "PermitRootLogin no 或 prohibit-password", true},
	{"ssh-password-auth", "ssh", "禁用 SSH 密码登录", "关闭 PasswordAuthentication，强制使用密钥认证", "high", "PasswordAuthentication no", true},
	{"ssh-max-auth-tries", "ssh", "限制 SSH 认证尝试次数", "MaxAuthTries 不超过 4，降低暴力破解风险", "medium", "MaxAuthTries <= 4", true},
	{"ssh-client-alive", "ssh", "配置 SSH 空闲超时", "设置 ClientAliveInterval 与 ClientAliveCountMax，及时断开空闲会话", "medium", "ClientAliveInterval > 0 且 ClientAliveCountMax > 0", true},
	{"ssh-port", "ssh", "SSH 默认端口", "将 SSH 端口从默认 22 改为高位端口，减少扫描与爆破", "low", "Port 不为 22", false},
	// sysctl
	{"net.ipv4.tcp_syncookies", "sysctl", "开启 SYN Cookie 防护", "防止 SYN Flood 拒绝服务攻击", "high", "net.ipv4.tcp_syncookies = 1", true},
	{"net.ipv4.conf.all.rp_filter", "sysctl", "开启反向路径过滤", "丢弃源地址校验失败的报文，缓解 IP 欺骗", "medium", "net.ipv4.conf.all.rp_filter >= 1 且 net.ipv4.conf.default.rp_filter >= 1", true},
	{"net.ipv4.conf.all.accept_redirects", "sysctl", "禁止接受 ICMP 重定向", "防止路由重定向攻击", "medium", "net.ipv4.conf.all.accept_redirects = 0", true},
	{"net.ipv4.conf.all.send_redirects", "sysctl", "禁止发送 ICMP 重定向", "防止主机被用于路由重定向", "low", "net.ipv4.conf.all.send_redirects = 0", true},
	{"kernel.dmesg_restrict", "sysctl", "限制 dmesg 访问", "仅允许特权用户读取内核日志，避免信息泄露", "medium", "kernel.dmesg_restrict = 1", true},
	{"kernel.kptr_restrict", "sysctl", "隐藏内核指针", "限制 /proc 中内核指针的可见性", "medium", "kernel.kptr_restrict >= 1", true},
	{"kernel.randomize_va_space", "sysctl", "开启地址空间随机化", "启用 ASLR，提高内存攻击利用难度", "high", "kernel.randomize_va_space = 2", true},
	{"fs.protected_hardlinks", "sysctl", "启用硬链接保护", "防止通过硬链接提权与篡改文件", "medium", "fs.protected_hardlinks = 1", true},
	{"fs.protected_symlinks", "sysctl", "启用符号链接保护", "防止 /tmp 等目录符号链接提权", "medium", "fs.protected_symlinks = 1", true},
	{"kernel.unprivileged_bpf_disabled", "sysctl", "禁止非特权用户使用 BPF", "降低内核 eBPF 攻击面", "medium", "kernel.unprivileged_bpf_disabled >= 1", true},
	// password
	{"login-defs-minlen", "password", "密码最小长度", "/etc/login.defs 中 PASS_MIN_LEN 不少于 8", "medium", "PASS_MIN_LEN >= 8", true},
	{"login-defs-maxdays", "password", "密码最长有效期", "/etc/login.defs 中 PASS_MAX_DAYS 不超过 90 天", "medium", "0 < PASS_MAX_DAYS <= 90", true},
	{"pam-pwquality", "password", "启用密码复杂度检查", "PAM 密码栈启用 pam_pwquality 或 pam_cracklib", "high", "common-password 启用 pam_pwquality / pam_cracklib", true},
	{"pam-faillock", "password", "启用登录失败锁定", "PAM 认证栈启用 pam_faillock 或 pam_tally2，防止暴力破解", "high", "common-auth 启用 pam_faillock / pam_tally2", true},
	// perms
	{"shadow-perm", "perms", "/etc/shadow 权限", "影子口令文件仅允许 root 读写", "high", "权限 <= 0640", true},
	{"gshadow-perm", "perms", "/etc/gshadow 权限", "组影子文件仅允许 root 读写", "medium", "权限 <= 0640", true},
	{"passwd-perm", "perms", "/etc/passwd 权限", "账号信息文件权限应为 0644（不可被非 root 写入）", "medium", "权限 0644", true},
	{"root-home-perm", "perms", "/root 目录权限", "root 家目录权限应为 0700 或 0750", "high", "权限 0700 或 0750", true},
	{"tmp-sticky", "perms", "/tmp 粘滞位", "/tmp 应设置粘滞位（1777），防止用户互相删除文件", "medium", "权限 1777（含粘滞位）", true},
	{"sshd-config-not-world-writable", "perms", "sshd_config 非全局可写", "SSH 配置文件不可被任意用户写入，防止配置被篡改", "high", "非全局可写", true},
	{"no-world-writable-etc", "perms", "/etc 全局可写文件", "抽样检查 /etc 下是否存在全局可写文件", "high", "无全局可写文件", true},
	// audit
	{"auditd-active", "audit", "审计服务 auditd 生效", "auditd 运行中或 /etc/audit/rules.d 已配置审计规则", "medium", "auditd active 或存在审计规则", true},
	{"journald-persistent", "audit", "系统日志持久化", "journald 配置 Storage=persistent，重启后保留日志", "medium", "Storage=persistent", true},
	// service
	{"no-telnet-ftp", "service", "禁用 Telnet / FTP / RSH 服务", "未安装明文协议服务端（telnetd、vsftpd、proftpd、rshd）", "medium", "未安装 telnet/ftp/rsh 服务端", false},
	{"no-empty-password", "service", "无空密码账号", "可登录账号在 /etc/shadow 中不得为空密码", "high", "无空密码字段", false},
	{"no-extra-uid0", "service", "无多余 UID 0 账号", "仅 root 拥有 UID 0", "high", "仅 root 的 UID 为 0", false},
	// mac
	{"selinux-or-apparmor", "mac", "SELinux / AppArmor 强制访问控制", "启用 SELinux enforcing 或 AppArmor", "medium", "SELinux enforce=1 或 AppArmor enabled=Y", false},
	// auto-update
	{"auto-update", "auto-update", "自动安全更新", "启用 unattended-upgrades 或 dnf-automatic 自动安装安全更新", "medium", "检测到 unattended-upgrade 或 dnf-automatic", false},
}

// hwSysctlApply maps a sysctl check ID to the key/value pairs to apply.
var hwSysctlApply = map[string][][2]string{
	"net.ipv4.tcp_syncookies":            {{"net.ipv4.tcp_syncookies", "1"}},
	"net.ipv4.conf.all.rp_filter":        {{"net.ipv4.conf.all.rp_filter", "1"}, {"net.ipv4.conf.default.rp_filter", "1"}},
	"net.ipv4.conf.all.accept_redirects": {{"net.ipv4.conf.all.accept_redirects", "0"}},
	"net.ipv4.conf.all.send_redirects":   {{"net.ipv4.conf.all.send_redirects", "0"}},
	"kernel.dmesg_restrict":              {{"kernel.dmesg_restrict", "1"}},
	"kernel.kptr_restrict":               {{"kernel.kptr_restrict", "1"}},
	"kernel.randomize_va_space":          {{"kernel.randomize_va_space", "2"}},
	"fs.protected_hardlinks":             {{"fs.protected_hardlinks", "1"}},
	"fs.protected_symlinks":              {{"fs.protected_symlinks", "1"}},
	"kernel.unprivileged_bpf_disabled":   {{"kernel.unprivileged_bpf_disabled", "1"}},
}

func hwAllSysctlKeys() []string {
	keys := make([]string, 0, len(hwSysctlApply)+1)
	for _, m := range hwDefinitions {
		if m.Category == "sysctl" {
			keys = append(keys, m.ID)
		}
	}
	keys = append(keys, "net.ipv4.ip_forward")
	return keys
}

func hwIsSysctlCheck(id string) bool {
	_, ok := hwSysctlApply[id]
	return ok
}

func hwIsSSHCheck(id string) bool {
	switch id {
	case "ssh-root-login", "ssh-password-auth", "ssh-max-auth-tries", "ssh-client-alive":
		return true
	}
	return false
}

func hwFindMeta(id string) (hwMeta, bool) {
	for _, m := range hwDefinitions {
		if m.ID == id {
			return m, true
		}
	}
	return hwMeta{}, false
}

// hwParseSysctlText parses sysctl.conf style key = value lines into dst.
func hwParseSysctlText(text string, dst map[string]string) {
	for _, raw := range strings.Split(text, "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		idx := strings.Index(line, "=")
		if idx <= 0 {
			continue
		}
		key := strings.ReplaceAll(strings.TrimSpace(line[:idx]), "/", ".")
		val := strings.TrimSpace(line[idx+1:])
		if key == "" || val == "" {
			continue
		}
		dst[key] = val
	}
}

// hwLoadSysctlFiles derives effective sysctl values from the config files and
// (when present) the procfs snapshot under root. Later sources override earlier
// ones, mirroring sysctl --system precedence followed by runtime proc values.
func hwLoadSysctlFiles(root string) map[string]string {
	vals := map[string]string{}
	readConf := func(p string) {
		if b, ok := hwReadFile(root, p); ok {
			hwParseSysctlText(string(b), vals)
		}
	}
	for _, dir := range []string{"/usr/lib/sysctl.d", "/run/sysctl.d"} {
		for _, f := range hwGlob(root, dir+"/*.conf") {
			readConf(f)
		}
	}
	readConf("/etc/sysctl.conf")
	for _, f := range hwGlob(root, "/etc/sysctl.d/*.conf") {
		readConf(f)
	}
	for _, key := range hwAllSysctlKeys() {
		procPath := "/proc/sys/" + strings.ReplaceAll(key, ".", "/")
		if b, ok := hwReadFile(root, procPath); ok {
			if v := strings.TrimSpace(string(b)); v != "" {
				vals[key] = v
			}
		}
	}
	return vals
}

func hwMergeSysctlMap(fileVals, probe map[string]string) map[string]string {
	out := make(map[string]string, len(fileVals)+len(probe))
	for k, v := range fileVals {
		out[k] = v
	}
	for k, v := range probe {
		if strings.TrimSpace(v) != "" {
			out[k] = v
		}
	}
	return out
}

func hwIntValue(v string) (int, bool) {
	n, err := strconv.Atoi(strings.TrimSpace(v))
	if err != nil {
		return 0, false
	}
	return n, true
}

// hwSSHConfig is the effective sshd configuration parsed from sshd_config and
// its Include drop-ins (first obtained value wins, like OpenSSH).
type hwSSHConfig struct {
	Values map[string]string
	Ports  []string
}

func hwParseSSHD(root string) hwSSHConfig {
	cfg := hwSSHConfig{Values: map[string]string{}}
	hwParseSSHDFile(root, "/etc/ssh/sshd_config", &cfg, 0)
	return cfg
}

func hwParseSSHDFile(root, logicalPath string, cfg *hwSSHConfig, depth int) {
	if depth > 8 {
		return
	}
	data, ok := hwReadFile(root, logicalPath)
	if !ok {
		return
	}
	inMatch := false
	for _, raw := range strings.Split(string(data), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if i := strings.Index(line, "#"); i >= 0 {
			line = strings.TrimSpace(line[:i])
		}
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		key := strings.ToLower(fields[0])
		if key == "match" {
			inMatch = true
			continue
		}
		if inMatch {
			continue
		}
		if key == "include" {
			for _, pat := range fields[1:] {
				if !strings.HasPrefix(pat, "/") {
					pat = "/etc/ssh/" + pat
				}
				for _, f := range hwGlob(root, pat) {
					fi, ok := hwStat(root, f)
					if !ok || fi.IsDir() {
						continue
					}
					hwParseSSHDFile(root, f, cfg, depth+1)
				}
			}
			continue
		}
		if len(fields) < 2 {
			continue
		}
		val := strings.Join(fields[1:], " ")
		if key == "port" {
			cfg.Ports = append(cfg.Ports, val)
		}
		if _, exists := cfg.Values[key]; exists {
			continue
		}
		cfg.Values[key] = val
	}
}

func hwAuthorizedKeysCount(root string) int {
	candidates := []string{"/root/.ssh/authorized_keys"}
	for _, name := range hwReadDirNames(root, "/home") {
		candidates = append(candidates, "/home/"+name+"/.ssh/authorized_keys")
	}
	seen := map[string]bool{}
	total := 0
	for _, p := range candidates {
		if seen[p] {
			continue
		}
		seen[p] = true
		data, ok := hwReadFile(root, p)
		if !ok {
			continue
		}
		for _, line := range strings.Split(string(data), "\n") {
			t := strings.TrimSpace(line)
			if t == "" || strings.HasPrefix(t, "#") {
				continue
			}
			total++
		}
	}
	return total
}

type hwShadowEntry struct {
	User string
	Hash string
}

func hwParseShadow(content string) []hwShadowEntry {
	var out []hwShadowEntry
	for _, raw := range strings.Split(content, "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		parts := strings.Split(line, ":")
		if len(parts) < 2 {
			continue
		}
		out = append(out, hwShadowEntry{User: parts[0], Hash: parts[1]})
	}
	return out
}

type hwPasswdEntry struct {
	User  string
	UID   int
	Home  string
	Shell string
}

func hwParsePasswd(content string) []hwPasswdEntry {
	var out []hwPasswdEntry
	for _, raw := range strings.Split(content, "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		parts := strings.Split(line, ":")
		if len(parts) < 7 {
			continue
		}
		uid, _ := strconv.Atoi(parts[2])
		out = append(out, hwPasswdEntry{User: parts[0], UID: uid, Home: parts[5], Shell: parts[6]})
	}
	return out
}

func hwLoginableShell(shell string) bool {
	s := strings.TrimSpace(shell)
	switch s {
	case "", "/usr/sbin/nologin", "/sbin/nologin", "/bin/nologin", "/usr/bin/nologin",
		"/bin/false", "/usr/bin/false", "/bin/sync", "/sbin/shutdown", "/sbin/halt":
		return false
	}
	return true
}

func hwLoginDefsValue(content, key string) (string, bool) {
	for _, raw := range strings.Split(content, "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) >= 2 && fields[0] == key {
			return fields[1], true
		}
	}
	return "", false
}

func hwPAMHasModule(content string, names ...string) (string, bool) {
	for _, raw := range strings.Split(content, "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		for _, n := range names {
			if strings.Contains(line, n) {
				return n, true
			}
		}
	}
	return "", false
}

// hwWorldWritableEtc samples top-level regular files in /etc that are
// world-writable.
func hwWorldWritableEtc(root string) []string {
	entries, err := os.ReadDir(hwPath(root, "/etc"))
	if err != nil {
		return nil
	}
	var out []string
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	if len(names) > 200 {
		names = names[:200]
	}
	for _, name := range names {
		p := "/etc/" + name
		fi, err := os.Lstat(hwPath(root, p))
		if err != nil || !fi.Mode().IsRegular() {
			continue
		}
		if fi.Mode().Perm()&0o002 != 0 {
			out = append(out, p)
		}
	}
	return out
}

func hwAuditRuleCount(root string) (rules, files int) {
	paths := hwGlob(root, "/etc/audit/rules.d/*.rules")
	if hwFileExists(root, "/etc/audit/audit.rules") {
		paths = append(paths, "/etc/audit/audit.rules")
	}
	for _, p := range paths {
		b, ok := hwReadFile(root, p)
		if !ok {
			continue
		}
		n := 0
		for _, raw := range strings.Split(string(b), "\n") {
			t := strings.TrimSpace(raw)
			if t == "" || strings.HasPrefix(t, "#") {
				continue
			}
			n++
		}
		if n > 0 {
			files++
			rules += n
		}
	}
	return
}

func hwJournaldStorage(root string) (string, bool) {
	storage := ""
	anyConf := false
	paths := []string{"/etc/systemd/journald.conf"}
	paths = append(paths, hwGlob(root, "/etc/systemd/journald.conf.d/*.conf")...)
	for _, p := range paths {
		b, ok := hwReadFile(root, p)
		if !ok {
			continue
		}
		anyConf = true
		for _, raw := range strings.Split(string(b), "\n") {
			line := strings.TrimSpace(raw)
			if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
				continue
			}
			idx := strings.Index(line, "=")
			if idx <= 0 {
				continue
			}
			if strings.EqualFold(strings.TrimSpace(line[:idx]), "Storage") {
				storage = strings.TrimSpace(line[idx+1:])
			}
		}
	}
	return storage, anyConf
}

// evalHardeningChecks evaluates every check in catalogue order.
func evalHardeningChecks(env hwEnv) []HardeningCheck {
	if env.goos == "windows" {
		out := make([]HardeningCheck, 0, len(hwDefinitions))
		for _, m := range hwDefinitions {
			out = append(out, HardeningCheck{
				ID: m.ID, Category: m.Category, Title: m.Title, Desc: m.Desc, Risk: m.Risk,
				Current: hwWindowsNote, Expected: m.Expected, Status: "unknown", AutoFix: false,
			})
		}
		return out
	}
	vals := hwMergeSysctlMap(hwLoadSysctlFiles(env.root), env.sysctlMap)
	out := make([]HardeningCheck, 0, len(hwDefinitions))
	for _, m := range hwDefinitions {
		chk := HardeningCheck{
			ID: m.ID, Category: m.Category, Title: m.Title, Desc: m.Desc, Risk: m.Risk,
			Expected: m.Expected, AutoFix: m.AutoFix, Status: "unknown",
		}
		cur, status, requires := hwEvalOne(env, m, vals)
		chk.Current = cur
		chk.Status = status
		chk.Requires = requires
		if m.ID == "ssh-password-auth" && status == "unknown" {
			chk.AutoFix = false
		}
		out = append(out, chk)
	}
	return out
}

func hwEvalOne(env hwEnv, m hwMeta, vals map[string]string) (current, status, requires string) {
	root := env.root
	switch m.ID {
	case "ssh-root-login":
		cfg := hwParseSSHD(root)
		v, ok := cfg.Values["permitrootlogin"]
		if !ok {
			return "未配置（默认 prohibit-password）", "passed", ""
		}
		lv := strings.ToLower(v)
		cur := "PermitRootLogin " + v
		switch lv {
		case "no", "prohibit-password", "without-password", "forced-commands-only":
			return cur, "passed", ""
		default:
			return cur, "failed", ""
		}
	case "ssh-password-auth":
		cfg := hwParseSSHD(root)
		v, ok := cfg.Values["passwordauthentication"]
		if !ok {
			v = "yes（默认）"
		}
		if strings.EqualFold(strings.TrimSuffix(v, "（默认）"), "no") {
			return "PasswordAuthentication no", "passed", ""
		}
		keys := hwAuthorizedKeysCount(root)
		if keys == 0 {
			return "PasswordAuthentication " + v + "，未检测到可用公钥", "unknown", "需先配置公钥"
		}
		return "PasswordAuthentication " + v + fmt.Sprintf("，已检测到 %d 个公钥", keys), "failed", ""
	case "ssh-max-auth-tries":
		cfg := hwParseSSHD(root)
		v, ok := cfg.Values["maxauthtries"]
		if !ok {
			return "MaxAuthTries 6（默认）", "failed", ""
		}
		n, err := strconv.Atoi(strings.Fields(v)[0])
		if err != nil {
			return "MaxAuthTries " + v, "unknown", ""
		}
		if n >= 1 && n <= 4 {
			return fmt.Sprintf("MaxAuthTries %d", n), "passed", ""
		}
		return fmt.Sprintf("MaxAuthTries %d", n), "failed", ""
	case "ssh-client-alive":
		cfg := hwParseSSHD(root)
		interval := 0
		count := 3
		hasInterval, hasCount := false, false
		if v, ok := cfg.Values["clientaliveinterval"]; ok {
			hasInterval = true
			interval, _ = strconv.Atoi(strings.Fields(v)[0])
		}
		if v, ok := cfg.Values["clientalivecountmax"]; ok {
			hasCount = true
			count, _ = strconv.Atoi(strings.Fields(v)[0])
		}
		cur := fmt.Sprintf("ClientAliveInterval %d%s, ClientAliveCountMax %d%s", interval, hwDefaultSuffix(hasInterval), count, hwDefaultSuffix(hasCount))
		if interval > 0 && count > 0 {
			return cur, "passed", ""
		}
		return cur, "failed", ""
	case "ssh-port":
		cfg := hwParseSSHD(root)
		ports := cfg.Ports
		if len(ports) == 0 {
			return "Port 22（默认）", "failed", ""
		}
		for _, p := range ports {
			if strings.TrimSpace(p) == "22" {
				return "Port " + strings.Join(ports, ", "), "failed", ""
			}
		}
		return "Port " + strings.Join(ports, ", "), "passed", ""
	case "login-defs-minlen":
		data, ok := hwReadFile(root, "/etc/login.defs")
		if !ok {
			return "无法读取 /etc/login.defs", "unknown", ""
		}
		v, ok := hwLoginDefsValue(string(data), "PASS_MIN_LEN")
		if !ok {
			return "未配置 PASS_MIN_LEN", "failed", ""
		}
		n, err := strconv.Atoi(v)
		if err != nil {
			return "PASS_MIN_LEN " + v, "unknown", ""
		}
		if n >= 8 {
			return fmt.Sprintf("PASS_MIN_LEN %d", n), "passed", ""
		}
		return fmt.Sprintf("PASS_MIN_LEN %d", n), "failed", ""
	case "login-defs-maxdays":
		data, ok := hwReadFile(root, "/etc/login.defs")
		if !ok {
			return "无法读取 /etc/login.defs", "unknown", ""
		}
		v, ok := hwLoginDefsValue(string(data), "PASS_MAX_DAYS")
		if !ok {
			return "未配置 PASS_MAX_DAYS", "failed", ""
		}
		n, err := strconv.Atoi(v)
		if err != nil {
			return "PASS_MAX_DAYS " + v, "unknown", ""
		}
		if n > 0 && n <= 90 {
			return fmt.Sprintf("PASS_MAX_DAYS %d", n), "passed", ""
		}
		return fmt.Sprintf("PASS_MAX_DAYS %d", n), "failed", ""
	case "pam-pwquality":
		data, ok := hwReadFile(root, "/etc/pam.d/common-password")
		if !ok {
			return "未找到 /etc/pam.d/common-password", "unknown", ""
		}
		if mod, found := hwPAMHasModule(string(data), "pam_pwquality", "pam_cracklib"); found {
			return "已启用 " + mod, "passed", ""
		}
		return "未启用 pam_pwquality / pam_cracklib", "failed", ""
	case "pam-faillock":
		data, ok := hwReadFile(root, "/etc/pam.d/common-auth")
		if !ok {
			return "未找到 /etc/pam.d/common-auth", "unknown", ""
		}
		if mod, found := hwPAMHasModule(string(data), "pam_faillock", "pam_tally2"); found {
			return "已启用 " + mod, "passed", ""
		}
		return "未启用 pam_faillock / pam_tally2", "failed", ""
	case "shadow-perm":
		fi, ok := hwStat(root, "/etc/shadow")
		if !ok {
			return "文件不存在", "unknown", ""
		}
		perm := fi.Mode().Perm()
		if perm&^0o640 == 0 {
			return fmt.Sprintf("0%o", perm), "passed", ""
		}
		return fmt.Sprintf("0%o", perm), "failed", ""
	case "gshadow-perm":
		fi, ok := hwStat(root, "/etc/gshadow")
		if !ok {
			return "文件不存在", "unknown", ""
		}
		perm := fi.Mode().Perm()
		if perm&^0o640 == 0 {
			return fmt.Sprintf("0%o", perm), "passed", ""
		}
		return fmt.Sprintf("0%o", perm), "failed", ""
	case "passwd-perm":
		fi, ok := hwStat(root, "/etc/passwd")
		if !ok {
			return "文件不存在", "unknown", ""
		}
		perm := fi.Mode().Perm()
		if perm == 0o644 {
			return fmt.Sprintf("0%o", perm), "passed", ""
		}
		return fmt.Sprintf("0%o", perm), "failed", ""
	case "root-home-perm":
		fi, ok := hwStat(root, "/root")
		if !ok {
			return "目录不存在", "skipped", ""
		}
		perm := fi.Mode().Perm()
		if perm == 0o700 || perm == 0o750 {
			return fmt.Sprintf("0%o", perm), "passed", ""
		}
		return fmt.Sprintf("0%o", perm), "failed", ""
	case "tmp-sticky":
		fi, ok := hwStat(root, "/tmp")
		if !ok {
			return "目录不存在", "skipped", ""
		}
		perm := fi.Mode().Perm()
		if fi.IsDir() && fi.Mode()&os.ModeSticky != 0 && perm == 0o777 {
			return fmt.Sprintf("1%o", perm), "passed", ""
		}
		return fmt.Sprintf("0%o（%s）", perm, fi.Mode().String()), "failed", ""
	case "sshd-config-not-world-writable":
		fi, ok := hwStat(root, "/etc/ssh/sshd_config")
		if !ok {
			return "未找到 /etc/ssh/sshd_config", "unknown", ""
		}
		perm := fi.Mode().Perm()
		if perm&0o002 == 0 {
			return fmt.Sprintf("0%o（非全局可写）", perm), "passed", ""
		}
		return fmt.Sprintf("0%o（全局可写）", perm), "failed", ""
	case "no-world-writable-etc":
		if _, err := os.ReadDir(hwPath(root, "/etc")); err != nil {
			return "无法读取 /etc", "unknown", ""
		}
		bad := hwWorldWritableEtc(root)
		sample := len(hwReadDirNames(root, "/etc"))
		if sample > 200 {
			sample = 200
		}
		if len(bad) == 0 {
			return fmt.Sprintf("抽样 %d 项，未发现全局可写文件", sample), "passed", ""
		}
		shown := bad
		if len(shown) > 5 {
			shown = shown[:5]
		}
		return fmt.Sprintf("抽样 %d 项，发现 %d 个全局可写文件：%s", sample, len(bad), strings.Join(shown, ", ")), "failed", ""
	case "auditd-active":
		rules, files := hwAuditRuleCount(root)
		if rules > 0 {
			return fmt.Sprintf("已配置 %d 条审计规则（%d 个规则文件）", rules, files), "passed", ""
		}
		if env.serviceActive != nil && env.serviceActive["auditd"] {
			return "auditd 运行中", "passed", ""
		}
		return "auditd 未运行且未配置审计规则", "failed", ""
	case "journald-persistent":
		storage, _ := hwJournaldStorage(root)
		if strings.EqualFold(storage, "persistent") {
			return "Storage=persistent", "passed", ""
		}
		if storage == "" {
			return "未配置 Storage=persistent（默认 auto）", "failed", ""
		}
		return "Storage=" + storage, "failed", ""
	case "no-telnet-ftp":
		candidates := []string{
			"/usr/sbin/in.telnetd", "/usr/sbin/telnetd", "/usr/sbin/vsftpd", "/usr/sbin/proftpd",
			"/usr/sbin/pure-ftpd", "/usr/sbin/in.ftpd", "/usr/sbin/ftpd", "/usr/sbin/in.rshd",
			"/usr/sbin/rlogind", "/usr/sbin/in.rlogind", "/usr/bin/vsftpd",
		}
		var found []string
		for _, p := range candidates {
			if hwPathExists(root, p) {
				found = append(found, p)
			}
		}
		if len(found) > 0 {
			return "检测到明文服务端：" + strings.Join(found, ", "), "failed", ""
		}
		return "未检测到 telnet/ftp/rsh 服务端", "passed", ""
	case "no-empty-password":
		shData, ok := hwReadFile(root, "/etc/shadow")
		if !ok {
			return "无法读取 /etc/shadow", "unknown", ""
		}
		pwData, ok := hwReadFile(root, "/etc/passwd")
		if !ok {
			return "无法读取 /etc/passwd", "unknown", ""
		}
		loginable := map[string]bool{}
		for _, p := range hwParsePasswd(string(pwData)) {
			loginable[p.User] = hwLoginableShell(p.Shell)
		}
		var empty []string
		for _, e := range hwParseShadow(string(shData)) {
			if loginable[e.User] && e.Hash == "" {
				empty = append(empty, e.User)
			}
		}
		if len(empty) > 0 {
			sort.Strings(empty)
			return "空密码账号：" + strings.Join(empty, ", "), "failed", ""
		}
		return "未发现空密码账号", "passed", ""
	case "no-extra-uid0":
		pwData, ok := hwReadFile(root, "/etc/passwd")
		if !ok {
			return "无法读取 /etc/passwd", "unknown", ""
		}
		var uid0 []string
		hasRoot := false
		for _, p := range hwParsePasswd(string(pwData)) {
			if p.UID == 0 {
				uid0 = append(uid0, p.User)
				if p.User == "root" {
					hasRoot = true
				}
			}
		}
		var extras []string
		for _, u := range uid0 {
			if u != "root" {
				extras = append(extras, u)
			}
		}
		if len(extras) > 0 {
			sort.Strings(extras)
			return "多余 UID 0 账号：" + strings.Join(extras, ", "), "failed", ""
		}
		if hasRoot {
			return "仅 root 具有 UID 0", "passed", ""
		}
		return "未找到 root 账号", "unknown", ""
	case "selinux-or-apparmor":
		if env.goos != "linux" {
			return "非 Linux 宿主，跳过该检查", "skipped", ""
		}
		if b, ok := hwReadFile(root, "/sys/fs/selinux/enforce"); ok && strings.TrimSpace(string(b)) == "1" {
			return "SELinux 强制模式（enforcing）", "passed", ""
		}
		if b, ok := hwReadFile(root, "/sys/module/apparmor/parameters/enabled"); ok {
			if v := strings.ToLower(strings.TrimSpace(string(b))); v == "y" || v == "1" {
				return "AppArmor 已启用", "passed", ""
			}
		}
		if env.apparmorOK {
			return "AppArmor 已启用", "passed", ""
		}
		return "未检测到 SELinux（enforcing）或 AppArmor", "failed", ""
	case "auto-update":
		candidates := []string{
			"/usr/bin/unattended-upgrade", "/usr/sbin/unattended-upgrade",
			"/etc/apt/apt.conf.d/20auto-upgrades", "/usr/bin/dnf-automatic",
			"/etc/dnf/automatic.conf",
		}
		var found []string
		for _, p := range candidates {
			if hwPathExists(root, p) {
				found = append(found, p)
			}
		}
		if len(found) > 0 {
			return "检测到：" + strings.Join(found, ", "), "passed", ""
		}
		return "未检测到 unattended-upgrade / dnf-automatic", "failed", ""
	}
	if hwIsSysctlCheck(m.ID) {
		return hwEvalSysctl(m.ID, vals)
	}
	return "未实现的检查项", "unknown", ""
}

func hwDefaultSuffix(configured bool) string {
	if configured {
		return ""
	}
	return "（默认）"
}

func hwEvalSysctl(id string, vals map[string]string) (current, status, requires string) {
	get := func(key string) (int, bool, string) {
		v, ok := vals[key]
		if !ok {
			return 0, false, ""
		}
		n, ok2 := hwIntValue(v)
		return n, ok2, v
	}
	switch id {
	case "net.ipv4.tcp_syncookies":
		n, ok, raw := get(id)
		if !ok {
			return "未配置", "failed", ""
		}
		if ok && n == 1 {
			return id + " = " + raw, "passed", ""
		}
		return id + " = " + raw, "failed", ""
	case "net.ipv4.conf.all.rp_filter":
		na, oka, ra := get("net.ipv4.conf.all.rp_filter")
		nd, okd, rd := get("net.ipv4.conf.default.rp_filter")
		if !oka && !okd {
			return "未配置", "failed", ""
		}
		cur := fmt.Sprintf("all=%s, default=%s", hwOrUnset(ra, oka), hwOrUnset(rd, okd))
		if oka && okd && na >= 1 && nd >= 1 {
			return cur, "passed", ""
		}
		return cur, "failed", ""
	case "net.ipv4.conf.all.accept_redirects", "net.ipv4.conf.all.send_redirects":
		n, ok, raw := get(id)
		if !ok {
			return "未配置", "failed", ""
		}
		if n == 0 {
			return id + " = " + raw, "passed", ""
		}
		return id + " = " + raw, "failed", ""
	case "kernel.dmesg_restrict", "fs.protected_hardlinks", "fs.protected_symlinks":
		n, ok, raw := get(id)
		if !ok {
			return "未配置", "failed", ""
		}
		if n == 1 {
			return id + " = " + raw, "passed", ""
		}
		return id + " = " + raw, "failed", ""
	case "kernel.kptr_restrict", "kernel.unprivileged_bpf_disabled":
		n, ok, raw := get(id)
		if !ok {
			return "未配置", "failed", ""
		}
		if n >= 1 {
			return id + " = " + raw, "passed", ""
		}
		return id + " = " + raw, "failed", ""
	case "kernel.randomize_va_space":
		n, ok, raw := get(id)
		if !ok {
			return "未配置", "failed", ""
		}
		if n == 2 {
			return id + " = " + raw, "passed", ""
		}
		return id + " = " + raw, "failed", ""
	}
	return "未实现的 sysctl 检查项", "unknown", ""
}

func hwOrUnset(v string, ok bool) string {
	if !ok {
		return "未配置"
	}
	return v
}
