package servershield

import (
	"context"
	"encoding/json"
	"net/http"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

/* ---------------- overview payload types (contract §3.1) ---------------- */

type OverviewHost struct {
	Hostname  string   `json:"hostname"`
	Distro    string   `json:"distro"`
	Kernel    string   `json:"kernel"`
	Arch      string   `json:"arch"`
	IPs       []string `json:"ips"`
	OS        string   `json:"os"`
	IsRoot    bool     `json:"isRoot"`
	CanSudo   bool     `json:"canSudo"`
	Timezone  string   `json:"timezone"`
	UptimeSec int64    `json:"uptimeSec"`
	Time      string   `json:"time"`
}

type LoginCountPair struct {
	Success int `json:"success"`
	Failed  int `json:"failed"`
}

type OverviewMetrics struct {
	SSHSuccessTotal          int            `json:"sshSuccessTotal"`
	SSHFailedTotal           int            `json:"sshFailedTotal"`
	Today                    LoginCountPair `json:"today"`
	Yesterday                LoginCountPair `json:"yesterday"`
	Last7d                   LoginCountPair `json:"last7d"`
	BlockedIPsTotal          int            `json:"blockedIpsTotal"`
	ConnectionsFailedTotal   int            `json:"connectionsFailedTotal"`
	BlockedIPsCurrent        int            `json:"blockedIpsCurrent"`
	ConnectionsFailedCurrent int            `json:"connectionsFailedCurrent"`
	FirewallEnabled          bool           `json:"firewallEnabled"`
	Fail2banActive           bool           `json:"fail2banActive"`
}

type SSHLogin struct {
	IP     string `json:"ip"`
	Time   string `json:"time"`
	Port   int    `json:"port"`
	Status string `json:"status"`
	User   string `json:"user"`
}

type PanelLogin struct {
	IP      string `json:"ip"`
	Time    string `json:"time"`
	Port    int    `json:"port"`
	Status  string `json:"status"`
	User    string `json:"user,omitempty"`
	Browser string `json:"browser"`
}

type OverviewLastLogins struct {
	SSH   *SSHLogin   `json:"ssh"`
	Panel *PanelLogin `json:"panel"`
}

type ScoreCheck struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Desc      string `json:"desc"`
	Passed    bool   `json:"passed"`
	Recommend string `json:"recommend"`
	Action    string `json:"action"`
	Fix       bool   `json:"fix"`
	Detail    string `json:"detail,omitempty"`
	Weight    int    `json:"weight"`
}

type SecurityScore struct {
	Score  int          `json:"score"`
	Level  string       `json:"level"`
	Checks []ScoreCheck `json:"checks"`
}

type ProtectionState struct {
	Enabled      bool `json:"enabled"`
	Configurable bool `json:"configurable"`
}

type OverviewResponse struct {
	Host              OverviewHost       `json:"host"`
	Platform          string             `json:"platform"`
	Metrics           OverviewMetrics    `json:"metrics"`
	LastLogins        OverviewLastLogins `json:"lastLogins"`
	Security          SecurityScore      `json:"security"`
	RecentSSHLogins   []SSHLogin         `json:"recentSshLogins"`
	RecentPanelLogins []PanelLogin       `json:"recentPanelLogins"`
	Protection        ProtectionState    `json:"protection"`
}

/* ---------------- scoring ---------------- */

// checkWeights maps each score check id to its weight (sum = 100).
var checkWeights = map[string]int{
	"ssh-port":            10,
	"password-complexity": 10,
	"password-length":     10,
	"ssh-login-alert":     10,
	"ssh-root-login":      10,
	"ssh-bruteforce":      10,
	"panel-login-alert":   10,
	"panel-totp":          10,
	"panel-unauth-status": 10,
	"panel-ssl":           10,
}

// checkMeta defines the static presentation of the 10 checks.
type checkMeta struct {
	ID        string
	Title     string
	Desc      string
	Recommend string
	Action    string
	Fix       bool
}

var checkMetas = []checkMeta{
	{"ssh-port", "SSH 默认端口", "修改 SSH 默认端口，提高服务器安全性", "important", "ssh_port", true},
	{"password-complexity", "密码复杂度策略", "启用密码复杂度检查，确保密码安全", "recommended", "password_complexity", true},
	{"password-length", "密码长度限制", "设置最低密码长度要求", "recommended", "password_length", true},
	{"ssh-login-alert", "SSH 登录告警", "SSH 登录时发送告警通知", "recommended", "alert_ssh", true},
	{"ssh-root-login", "root 登录设置", "推荐仅允许密钥登录", "important", "ssh_root", true},
	{"ssh-bruteforce", "SSH 防爆破", "防止 SSH 暴力破解攻击", "important", "ssh_f2b", true},
	{"panel-login-alert", "面板登录告警", "面板登录时发送告警通知", "recommended", "alert_panel", true},
	{"panel-totp", "面板登录动态口令认证", "启用 TOTP 动态口令增强安全性", "recommended", "panel_totp", true},
	{"panel-unauth-status", "未登录响应状态码", "设置未登录访问时的 HTTP 响应状态码", "optional", "panel_unauth_status", false},
	{"panel-ssl", "面板开启 SSL", "启用 HTTPS 加密传输（设置会重启面板）", "recommended", "panel_ssl", false},
}

// scoreInput is the pure input of buildScoreChecks; collected from the host
// by collectScoreInput and injected directly in tests.
type scoreInput struct {
	SSHPort         int
	SSHPortKnown    bool
	PermitRootLogin string
	PasswordAuth    bool
	Policy          HostSecurityPolicy
	AlertEvents     AlertEventsConfig
	HasWebhook      bool
	Fail2banActive  bool
	SSHBlockEnabled bool
	BlockCount      int
	HTTPS           bool
}

// scoreLevel maps a 0-100 score to its level label (contract §3.1).
func scoreLevel(score int) string {
	switch {
	case score >= 80:
		return "safe"
	case score >= 60:
		return "risky"
	default:
		return "unsafe"
	}
}

// computeScore sums the weights of passed checks and derives the level.
func computeScore(checks []ScoreCheck) (int, string) {
	score := 0
	for _, c := range checks {
		if !c.Passed {
			continue
		}
		w := c.Weight
		if w == 0 {
			w = checkWeights[c.ID]
		}
		score += w
	}
	if score < 0 {
		score = 0
	}
	if score > 100 {
		score = 100
	}
	return score, scoreLevel(score)
}

// alertChannelConfigured reports whether alert_events has a usable channel.
func alertChannelConfigured(cfg AlertEventsConfig, hasWebhook bool) bool {
	if strings.TrimSpace(cfg.Channel) != "" {
		return true
	}
	if cfg.Site || cfg.Webhook {
		return true
	}
	return hasWebhook
}

// buildScoreChecks evaluates the 10 checks from scoreInput.
func buildScoreChecks(in scoreInput) []ScoreCheck {
	checks := make([]ScoreCheck, 0, len(checkMetas))

	// 1. ssh-port
	sshPortPassed := in.SSHPortKnown && in.SSHPort != 0 && in.SSHPort != 22
	portDetail := "未能读取 SSH 配置"
	if in.SSHPortKnown {
		portDetail = "当前 SSH 端口为 " + strconv.Itoa(in.SSHPort)
	}
	if sshPortPassed {
		portDetail = "当前 SSH 端口为 " + strconv.Itoa(in.SSHPort) + "（非默认端口）"
	}

	// 2. password-complexity
	pwComplexPassed := in.Policy.Complexity >= 3 && (in.Policy.PolicyEnabled || in.Policy.PolicySource == "host")
	complexDetail := "未启用密码复杂度策略"
	if in.Policy.Complexity > 0 {
		complexDetail = "当前复杂度等级 " + strconv.Itoa(in.Policy.Complexity) + "/4，推荐 ≥3"
		if pwComplexPassed {
			complexDetail = "已启用密码复杂度策略（等级 " + strconv.Itoa(in.Policy.Complexity) + "/4）"
		}
	}

	// 3. password-length
	pwLenPassed := in.Policy.MinLength >= 9 && (in.Policy.PolicyEnabled || in.Policy.PolicySource == "host")
	lenDetail := "未设置最低密码长度"
	if in.Policy.MinLength > 0 {
		lenDetail = "当前最低长度 " + strconv.Itoa(in.Policy.MinLength) + " 位，推荐 ≥9"
		if pwLenPassed {
			lenDetail = "当前最低密码长度 " + strconv.Itoa(in.Policy.MinLength) + " 位"
		}
	}

	// 4. ssh-login-alert
	sshAlertPassed := in.AlertEvents.SSHLogin && alertChannelConfigured(in.AlertEvents, in.HasWebhook)
	sshAlertDetail := "未开启 SSH 登录告警或未配置通知方式"
	if sshAlertPassed {
		sshAlertDetail = "已开启 SSH 登录告警"
	}

	// 5. ssh-root-login
	prl := strings.ToLower(strings.TrimSpace(in.PermitRootLogin))
	rootPassed := (prl == "prohibit-password" || prl == "no") && !in.PasswordAuth && prl != ""
	rootDetail := "PermitRootLogin=" + orDefault(prl, "未知") + "，PasswordAuthentication=" + boolYesNo(in.PasswordAuth)
	if rootPassed {
		rootDetail = "PermitRootLogin=" + prl + "，已禁用密码登录"
	}

	// 6. ssh-bruteforce
	f2bPassed := in.Fail2banActive || (in.SSHBlockEnabled && in.BlockCount > 0)
	f2bDetail := "fail2ban 未运行且未启用 SSH 自动封禁"
	if in.Fail2banActive {
		f2bDetail = "fail2ban sshd 防护运行中"
	} else if f2bPassed {
		f2bDetail = "已启用 SSH 自动封禁，当前封禁 " + strconv.Itoa(in.BlockCount) + " 个 IP"
	}

	// 7. panel-login-alert
	panelAlertPassed := in.AlertEvents.PanelLogin && alertChannelConfigured(in.AlertEvents, in.HasWebhook)
	panelAlertDetail := "未开启面板登录告警或未配置通知方式"
	if panelAlertPassed {
		panelAlertDetail = "已开启面板登录告警"
	}

	// 8. panel-totp
	totpPassed := in.Policy.TotpEnabled
	totpDetail := "未启用 TOTP 动态口令"
	if totpPassed {
		totpDetail = "已启用 TOTP 动态口令"
	}

	// 9. panel-unauth-status
	unauthStatus := in.Policy.UnauthStatus
	if unauthStatus == 0 {
		unauthStatus = 401
	}
	unauthPassed := in.Policy.UnauthStatusSet || unauthStatus != 401
	unauthDetail := "未登录响应状态码为 401（未修改默认值）"
	if unauthPassed {
		unauthDetail = "未登录响应状态码已配置为 " + strconv.Itoa(unauthStatus)
	}

	// 10. panel-ssl
	sslPassed := in.Policy.PanelSsl || in.Policy.CookieSecure || in.HTTPS
	sslDetail := "面板未开启 SSL，未检测到 HTTPS 访问"
	if sslPassed {
		sslDetail = "已启用 HTTPS / SSL"
	}

	passed := map[string]bool{
		"ssh-port":            sshPortPassed,
		"password-complexity": pwComplexPassed,
		"password-length":     pwLenPassed,
		"ssh-login-alert":     sshAlertPassed,
		"ssh-root-login":      rootPassed,
		"ssh-bruteforce":      f2bPassed,
		"panel-login-alert":   panelAlertPassed,
		"panel-totp":          totpPassed,
		"panel-unauth-status": unauthPassed,
		"panel-ssl":           sslPassed,
	}
	details := map[string]string{
		"ssh-port":            portDetail,
		"password-complexity": complexDetail,
		"password-length":     lenDetail,
		"ssh-login-alert":     sshAlertDetail,
		"ssh-root-login":      rootDetail,
		"ssh-bruteforce":      f2bDetail,
		"panel-login-alert":   panelAlertDetail,
		"panel-totp":          totpDetail,
		"panel-unauth-status": unauthDetail,
		"panel-ssl":           sslDetail,
	}
	for _, m := range checkMetas {
		checks = append(checks, ScoreCheck{
			ID:        m.ID,
			Title:     m.Title,
			Desc:      m.Desc,
			Passed:    passed[m.ID],
			Recommend: m.Recommend,
			Action:    m.Action,
			Fix:       m.Fix,
			Detail:    details[m.ID],
			Weight:    checkWeights[m.ID],
		})
	}
	return checks
}

func orDefault(s, def string) string {
	if s == "" {
		return def
	}
	return s
}

func boolYesNo(b bool) string {
	if b {
		return "yes"
	}
	return "no"
}

/* ---------------- sshd quick read (for score) ---------------- */

type sshdQuick struct {
	Known            bool
	Ports            []int
	PermitRootLogin  string
	PasswordAuth     bool
	PasswordAuthSeen bool
}

var sshdPortLineRe = regexp.MustCompile(`^\s*port\s+(\d+)`)

func (s sshdQuick) primaryPort() int {
	if len(s.Ports) == 0 {
		return 0
	}
	for _, p := range s.Ports {
		if p != 22 {
			return p
		}
	}
	return s.Ports[0]
}

// readSSHDQuick reads effective sshd config via `sshd -T` (FakeRunner in fake
// mode) with fallback to parsing sshd_config + Include drop-ins.
func (a *App) readSSHDQuick(ctx context.Context) sshdQuick {
	q := sshdQuick{PasswordAuth: true}
	// 1. sshd -T (best effort)
	res := a.run(ctx, "sshd", "-T")
	if res.ExitCode == 0 && strings.TrimSpace(res.Stdout) != "" {
		seenAny := false
		for _, line := range strings.Split(res.Stdout, "\n") {
			line = strings.TrimSpace(line)
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			fields := strings.Fields(line)
			if len(fields) < 2 {
				continue
			}
			key := strings.ToLower(fields[0])
			val := strings.ToLower(fields[1])
			switch key {
			case "port":
				if n, err := strconv.Atoi(val); err == nil && n > 0 {
					q.Ports = append(q.Ports, n)
					seenAny = true
				}
			case "permitrootlogin":
				q.PermitRootLogin = val
				seenAny = true
			case "passwordauthentication":
				q.PasswordAuth = val == "yes"
				q.PasswordAuthSeen = true
				seenAny = true
			}
		}
		if seenAny {
			q.Known = true
			return q
		}
	}
	// 2. parse config files
	pq := a.parseSSHDConfigQuick()
	return pq
}

func (a *App) parseSSHDConfigQuick() sshdQuick {
	q := sshdQuick{PasswordAuth: true}
	seenFile := false
	visited := map[string]bool{}
	var files []string
	a.collectSSHDConfigFiles("/etc/ssh/sshd_config", visited, &files, 0)
	for _, f := range files {
		b, err := a.readHostFile(f)
		if err != nil {
			continue
		}
		seenFile = true
		for _, raw := range strings.Split(string(b), "\n") {
			line := strings.TrimSpace(raw)
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			lower := strings.ToLower(line)
			if strings.HasPrefix(lower, "match ") {
				// Stop at the first Match block: global values precede it.
				break
			}
			fields := strings.Fields(line)
			if len(fields) < 2 {
				continue
			}
			key := strings.ToLower(fields[0])
			val := strings.ToLower(fields[1])
			switch key {
			case "port":
				if n, err := strconv.Atoi(val); err == nil && n > 0 {
					// Drop-in overrides earlier Port values; merge all non-22.
					dup := false
					for _, p := range q.Ports {
						if p == n {
							dup = true
						}
					}
					if !dup {
						q.Ports = append(q.Ports, n)
					}
				}
			case "permitrootlogin":
				q.PermitRootLogin = val
			case "passwordauthentication":
				q.PasswordAuth = val == "yes"
				q.PasswordAuthSeen = true
			}
		}
	}
	if !seenFile {
		return q
	}
	q.Known = true
	if len(q.Ports) == 0 {
		q.Ports = []int{22}
	}
	return q
}

func (a *App) collectSSHDConfigFiles(p string, visited map[string]bool, out *[]string, depth int) {
	if depth > 4 || visited[p] {
		return
	}
	visited[p] = true
	b, err := a.readHostFile(p)
	if err != nil {
		return
	}
	*out = append(*out, p)
	for _, raw := range strings.Split(string(b), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 || !strings.EqualFold(fields[0], "Include") {
			continue
		}
		for _, pat := range fields[1:] {
			if !strings.HasPrefix(pat, "/") {
				pat = filepath.Join("/etc/ssh", pat)
			}
			matches, _ := filepath.Glob(a.hostPath(pat))
			sort.Strings(matches)
			root := a.rootDir()
			for _, m := range matches {
				hp := m
				if root != "" {
					if rel, err := filepath.Rel(root, m); err == nil && !strings.HasPrefix(rel, "..") {
						hp = "/" + filepath.ToSlash(rel)
					}
				}
				a.collectSSHDConfigFiles(hp, visited, out, depth+1)
			}
		}
	}
}

/* ---------------- host probes (best effort) ---------------- */

type fail2banStatus struct {
	Active       bool
	SSHDJail     bool
	TotalFailed  int
	CurrentFails int
	TotalBanned  int
	CurrentBan   int
}

// probeFail2ban reads fail2ban state via the runner (FakeRunner in tests).
func (a *App) probeFail2ban(ctx context.Context) fail2banStatus {
	st := fail2banStatus{}
	res := a.run(ctx, "systemctl", "is-active", "fail2ban")
	if strings.TrimSpace(res.Stdout) == "active" || strings.TrimSpace(res.Stdout) == "activating" {
		st.Active = true
	}
	lsRes := a.run(ctx, "fail2ban-client", "status")
	if strings.Contains(lsRes.Stdout, "sshd") {
		st.SSHDJail = true
		if !st.Active {
			// fail2ban-client responded → service is running.
			st.Active = true
		}
	}
	if st.SSHDJail || st.Active {
		jailRes := a.run(ctx, "fail2ban-client", "status", "sshd")
		if jailRes.ExitCode == 0 && strings.TrimSpace(jailRes.Stdout) != "" {
			st.SSHDJail = true
			st.Active = true
			st.TotalFailed, st.CurrentFails, st.TotalBanned, st.CurrentBan = parseFail2banJail(jailRes.Stdout)
		}
	}
	return st
}

// parseFail2banJail extracts counters from `fail2ban-client status sshd`.
func parseFail2banJail(out string) (totalFailed, currentFailed, totalBanned, currentBanned int) {
	for _, line := range strings.Split(out, "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), ":")
		if !ok {
			continue
		}
		val := strings.TrimSpace(v)
		k = strings.TrimLeft(strings.TrimSpace(k), "|`- ")
		switch strings.ToLower(k) {
		case "total failed":
			totalFailed, _ = strconv.Atoi(val)
		case "currently failed":
			currentFailed, _ = strconv.Atoi(val)
		case "total banned":
			totalBanned, _ = strconv.Atoi(val)
		case "currently banned":
			currentBanned, _ = strconv.Atoi(val)
		}
	}
	return
}

// probeFirewallEnabled reports whether ufw (or firewalld) is active.
func (a *App) probeFirewallEnabled(ctx context.Context) bool {
	res := a.run(ctx, "ufw", "status", "verbose")
	if strings.Contains(strings.ToLower(res.Stdout), "status: active") {
		return true
	}
	if res.ExitCode == 0 && strings.Contains(strings.ToLower(res.Stdout), "status: active") {
		return true
	}
	fwd := a.run(ctx, "firewall-cmd", "--state")
	if strings.TrimSpace(fwd.Stdout) == "running" {
		return true
	}
	return false
}

// blocklistCounts returns (total rows, currently active rows).
func (a *App) blocklistCounts(ctx context.Context) (int, int) {
	total := a.queryInt(ctx, `SELECT COUNT(*) FROM ss_blocklist`)
	now := nowISO()
	current := a.queryInt(ctx, `SELECT COUNT(*) FROM ss_blocklist WHERE released_at='' AND (permanent=1 OR expires_at='' OR expires_at>?)`, now)
	return total, current
}

/* ---------------- panel login records (host audit) ---------------- */

var uaBrowserRules = []struct {
	needle string
	name   string
}{
	{"Edg/", "Edge"},
	{"OPR/", "Opera"},
	{"Firefox/", "Firefox"},
	{"Chrome/", "Chrome"},
	{"Safari/", "Safari"},
	{"MSIE", "IE"},
	{"Trident", "IE"},
	{"curl/", "curl"},
}

func browserFromUA(ua string) string {
	for _, r := range uaBrowserRules {
		if strings.Contains(ua, r.needle) {
			return r.name
		}
	}
	return "其他"
}

// readPanelLogins reads recent host panel login/unlock audit events from
// audit_events (type='auth', message LIKE '%登录%'). Best-effort.
func (a *App) readPanelLogins(ctx context.Context, limit int) []PanelLogin {
	out := []PanelLogin{}
	db := a.currentDB()
	if db == nil {
		return out
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if limit <= 0 {
		limit = 20
	}
	rows, err := db.QueryContext(ctx,
		`SELECT ts, message, meta FROM audit_events WHERE type='auth' AND message LIKE '%登录%' ORDER BY ts DESC, seq DESC LIMIT ?`, limit)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var ts, msg, metaStr string
		if rows.Scan(&ts, &msg, &metaStr) != nil {
			continue
		}
		meta := map[string]any{}
		if metaStr != "" {
			_ = json.Unmarshal([]byte(metaStr), &meta)
		}
		action := strings.ToLower(stringAt(meta, "action"))
		if action == "logout" {
			continue
		}
		status := "success"
		if action == "login_failed" || strings.Contains(msg, "失败") {
			status = "failed"
		}
		entry := PanelLogin{
			IP:      stringAt(meta, "ip"),
			Time:    ts,
			Status:  status,
			Browser: browserFromUA(stringAt(meta, "ua")),
		}
		if p, ok := asInt(meta["port"]); ok {
			entry.Port = p
		}
		if u := stringAt(meta, "username"); u != "" {
			entry.User = u
		}
		out = append(out, entry)
	}
	return out
}

func stringAt(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	if v, ok := m[key]; ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}

/* ---------------- ssh login stats (from S02 loginStats) ---------------- */

type sshLoginStatsView struct {
	SuccessTotal   int
	FailedTotal    int
	Today          LoginCountPair
	Yesterday      LoginCountPair
	Last7d         LoginCountPair
	Hourly         []any
	TopFailedIPs   []any
	TopFailedUsers []any
	Recent         []SSHLogin
	LastSuccess    *SSHLogin
	LastFailed     *SSHLogin
	OK             bool
}

func parseSSHLoginEntry(v any) (SSHLogin, bool) {
	m, ok := v.(map[string]any)
	if !ok {
		return SSHLogin{}, false
	}
	e := SSHLogin{
		IP:     firstString(m, "ip", "ipAddress", "from"),
		Time:   firstString(m, "time", "ts", "at", "timestamp"),
		Status: firstString(m, "status"),
		User:   firstString(m, "user", "username", "account"),
	}
	if p, ok := asInt(firstValue(m, "port")); ok {
		e.Port = p
	}
	if e.Status == "" {
		if b, _ := asBool(m["success"]); b {
			e.Status = "success"
		} else if _, ok := m["success"]; ok {
			e.Status = "failed"
		}
	}
	if e.Status == "" {
		return e, false
	}
	return e, true
}

func parseLoginCountPair(raw any) LoginCountPair {
	m, ok := raw.(map[string]any)
	if !ok {
		return LoginCountPair{}
	}
	s, _ := asInt(m["success"])
	f, _ := asInt(m["failed"])
	return LoginCountPair{Success: s, Failed: f}
}

func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if s, ok := m[k].(string); ok && s != "" {
			return s
		}
	}
	return ""
}

func firstValue(m map[string]any, keys ...string) any {
	for _, k := range keys {
		if v, ok := m[k]; ok && v != nil {
			return v
		}
	}
	return nil
}

// readSSHLoginStats calls S02's a.loginStats and normalizes its result via
// JSON so field naming differences degrade gracefully.
func (a *App) readSSHLoginStats(ctx context.Context, refresh bool) sshLoginStatsView {
	v := sshLoginStatsView{Hourly: []any{}, TopFailedIPs: []any{}, TopFailedUsers: []any{}, Recent: []SSHLogin{}}
	st, err := a.loginStats(ctx, refresh)
	if err != nil {
		return v
	}
	b, err := json.Marshal(st)
	if err != nil {
		return v
	}
	var raw map[string]any
	if err := json.Unmarshal(b, &raw); err != nil {
		return v
	}
	lower := map[string]any{}
	for k, val := range raw {
		lower[strings.ToLower(k)] = val
	}
	v.OK = true
	v.SuccessTotal, _ = asInt(firstValue(lower, "successtotal", "successcount", "success"))
	v.FailedTotal, _ = asInt(firstValue(lower, "failedtotal", "failedcount", "failed"))
	v.Today = parseLoginCountPair(firstValue(lower, "today"))
	v.Yesterday = parseLoginCountPair(firstValue(lower, "yesterday"))
	v.Last7d = parseLoginCountPair(firstValue(lower, "last7d", "days7", "last7days", "week"))
	if arr, ok := firstValue(lower, "hourly").([]any); ok {
		v.Hourly = arr
	}
	if arr, ok := firstValue(lower, "topfailedips", "topfailedip").([]any); ok {
		v.TopFailedIPs = arr
	}
	if arr, ok := firstValue(lower, "topfailedusers", "topfaileduser").([]any); ok {
		v.TopFailedUsers = arr
	}
	for _, key := range []string{"recent", "recentlogins", "items", "logs", "recentitems", "entries"} {
		arr, ok := lower[key].([]any)
		if !ok || len(arr) == 0 {
			continue
		}
		for _, it := range arr {
			if e, ok := parseSSHLoginEntry(it); ok {
				v.Recent = append(v.Recent, e)
			}
		}
		if len(v.Recent) > 0 {
			break
		}
	}
	if ls, ok := parseSSHLoginEntry(lower["lastsuccess"]); ok {
		v.LastSuccess = &ls
	}
	if lf, ok := parseSSHLoginEntry(lower["lastfailed"]); ok {
		v.LastFailed = &lf
	}
	if v.LastSuccess == nil && len(v.Recent) > 0 {
		for i := range v.Recent {
			if v.Recent[i].Status == "success" {
				e := v.Recent[i]
				v.LastSuccess = &e
				break
			}
		}
	}
	if v.LastFailed == nil && len(v.Recent) > 0 {
		for i := range v.Recent {
			if v.Recent[i].Status == "failed" {
				e := v.Recent[i]
				v.LastFailed = &e
				break
			}
		}
	}
	return v
}

var (
	sshAcceptedRe = regexp.MustCompile(`Accepted\s+(\S+)\s+for\s+(\S+)\s+from\s+(\S+)\s+port\s+(\d+)`)
	sshFailedRe   = regexp.MustCompile(`Failed\s+(\S+)\s+for\s+(?:invalid user\s+)?(\S+)\s+from\s+(\S+)\s+port\s+(\d+)`)
)

// fallbackSSHLogins parses the tail of the host auth log for recent SSH
// logins when S02's stats carry no recent list. Best-effort.
func (a *App) fallbackSSHLogins(ctx context.Context, limit int) []SSHLogin {
	out := []SSHLogin{}
	if limit <= 0 {
		limit = 5
	}
	paths := []string{"/var/log/auth.log", "/var/log/secure"}
	type rawLine struct{ line string }
	var lines []rawLine
	for _, p := range paths {
		b, err := a.readHostFile(p)
		if err != nil {
			continue
		}
		text := string(b)
		if len(text) > 512*1024 {
			text = text[len(text)-512*1024:]
		}
		for _, l := range strings.Split(text, "\n") {
			if strings.Contains(l, "Accepted ") || strings.Contains(l, "Failed ") {
				lines = append(lines, rawLine{l})
			}
		}
		break
	}
	for _, rl := range lines {
		ts := authLogTimestamp(rl.line)
		if m := sshAcceptedRe.FindStringSubmatch(rl.line); m != nil {
			port, _ := strconv.Atoi(m[4])
			out = append(out, SSHLogin{IP: m[3], Time: ts, Port: port, Status: "success", User: m[2]})
		} else if m := sshFailedRe.FindStringSubmatch(rl.line); m != nil {
			port, _ := strconv.Atoi(m[4])
			out = append(out, SSHLogin{IP: m[3], Time: ts, Port: port, Status: "failed", User: m[2]})
		}
	}
	// newest last in file → reverse
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	if len(out) > limit {
		out = out[:limit]
	}
	return out
}

func authLogTimestamp(line string) string {
	fields := strings.Fields(line)
	if len(fields) == 0 {
		return nowISO()
	}
	first := fields[0]
	if strings.Contains(first, "T") {
		return first
	}
	if len(fields) >= 3 {
		cand := first + " " + fields[1] + " " + fields[2]
		if t, err := time.Parse("Jan 2 15:04:05 2006", cand); err == nil {
			return t.UTC().Format("2006-01-02T15:04:05.000Z")
		}
	}
	return strings.Join(fields[:min(3, len(fields))], " ")
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}

/* ---------------- overview assembly ---------------- */

func (a *App) requestIsHTTPS(r *http.Request) bool {
	if r == nil {
		return false
	}
	if r.TLS != nil {
		return true
	}
	xfp := strings.ToLower(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")))
	if i := strings.Index(xfp, ","); i >= 0 {
		xfp = strings.TrimSpace(xfp[:i])
	}
	if xfp == "https" {
		return true
	}
	fwd := strings.ToLower(strings.TrimSpace(r.Header.Get("Forwarded")))
	return strings.Contains(fwd, "proto=https")
}

// collectScoreInput gathers all score inputs from the host. Best-effort.
func (a *App) collectScoreInput(ctx context.Context, r *http.Request) scoreInput {
	in := scoreInput{}
	sq := a.readSSHDQuick(ctx)
	in.SSHPort = sq.primaryPort()
	in.SSHPortKnown = sq.Known && len(sq.Ports) > 0
	in.PermitRootLogin = sq.PermitRootLogin
	in.PasswordAuth = sq.PasswordAuth

	in.Policy = a.hostSecurityPolicy(ctx)
	_ = a.settingJSON(ctx, "alert_events", &in.AlertEvents)
	var wh WebhookConfig
	if a.settingJSON(ctx, "notify_webhook", &wh) {
		in.HasWebhook = strings.TrimSpace(wh.URL) != "" && validWebhookURL(strings.TrimSpace(wh.URL))
	}
	f2b := a.probeFail2ban(ctx)
	in.Fail2banActive = f2b.Active && f2b.SSHDJail
	in.SSHBlockEnabled = a.getBoolSetting(ctx, "ssh_block_enabled", false)
	_, current := a.blocklistCounts(ctx)
	in.BlockCount = current
	in.HTTPS = a.requestIsHTTPS(r) || in.Policy.PanelSsl || in.Policy.CookieSecure
	return in
}

// buildOverview assembles the full GET /overview response.
func (a *App) buildOverview(ctx context.Context, r *http.Request, refresh bool) OverviewResponse {
	info := a.osInfo()
	host := OverviewHost{
		Hostname:  info.Hostname,
		Distro:    info.Distro,
		Kernel:    info.Kernel,
		Arch:      info.Arch,
		IPs:       info.IPs,
		OS:        info.OS,
		IsRoot:    info.IsRoot,
		CanSudo:   info.CanSudo,
		Timezone:  info.Timezone,
		UptimeSec: info.UptimeSec,
		Time:      info.Time,
	}
	if host.IPs == nil {
		host.IPs = []string{}
	}

	stats := a.readSSHLoginStats(ctx, refresh)
	f2b := a.probeFail2ban(ctx)
	blockTotal, blockCurrent := a.blocklistCounts(ctx)
	metrics := OverviewMetrics{
		SSHSuccessTotal:          stats.SuccessTotal,
		SSHFailedTotal:           stats.FailedTotal,
		Today:                    stats.Today,
		Yesterday:                stats.Yesterday,
		Last7d:                   stats.Last7d,
		BlockedIPsTotal:          blockTotal,
		ConnectionsFailedTotal:   f2b.TotalFailed,
		BlockedIPsCurrent:        blockCurrent,
		ConnectionsFailedCurrent: f2b.CurrentFails,
		FirewallEnabled:          a.probeFirewallEnabled(ctx),
		Fail2banActive:           f2b.Active,
	}

	panelLogins := a.readPanelLogins(ctx, 20)
	recentPanel := []PanelLogin{}
	if len(panelLogins) > 0 {
		n := len(panelLogins)
		if n > 5 {
			n = 5
		}
		recentPanel = panelLogins[:n]
	}

	sshRecent := stats.Recent
	if len(sshRecent) == 0 {
		sshRecent = a.fallbackSSHLogins(ctx, 5)
	}
	if len(sshRecent) > 5 {
		sshRecent = sshRecent[:5]
	}
	if sshRecent == nil {
		sshRecent = []SSHLogin{}
	}

	last := OverviewLastLogins{}
	if len(sshRecent) > 0 {
		e := sshRecent[0]
		last.SSH = &e
	} else if stats.LastSuccess != nil {
		e := *stats.LastSuccess
		last.SSH = &e
	} else if stats.LastFailed != nil {
		e := *stats.LastFailed
		last.SSH = &e
	}
	if len(panelLogins) > 0 {
		e := panelLogins[0]
		last.Panel = &e
	}

	checks := buildScoreChecks(a.collectScoreInput(ctx, r))
	score, level := computeScore(checks)

	return OverviewResponse{
		Host:              host,
		Platform:          a.platform(),
		Metrics:           metrics,
		LastLogins:        last,
		Security:          SecurityScore{Score: score, Level: level, Checks: checks},
		RecentSSHLogins:   sshRecent,
		RecentPanelLogins: recentPanel,
		Protection: ProtectionState{
			Enabled:      a.protectionEnabled(ctx),
			Configurable: true,
		},
	}
}
