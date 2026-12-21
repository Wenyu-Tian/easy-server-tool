package monitor

import (
	"fmt"
	"net"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/sshpkg"
)

/* ------------------------------ parsing ------------------------------ */

// JailStatus is a fail2ban jail summary.
type JailStatus struct {
	Name            string     `json:"name"`
	CurrentlyFailed int        `json:"currentlyFailed"`
	TotalFailed     int        `json:"totalFailed"`
	CurrentlyBanned int        `json:"currentlyBanned"`
	TotalBanned     int        `json:"totalBanned"`
	BannedIPs       []string   `json:"bannedIps,omitempty"`
	Findtime        int        `json:"findtime,omitempty"`
	Bantime         int        `json:"bantime,omitempty"`
	Maxretry        int        `json:"maxretry,omitempty"`
	Logpath         string     `json:"logpath,omitempty"`
	IgnoreSelf      *bool      `json:"ignoreself,omitempty"`
	BannedIPsDetail []BannedIP `json:"bannedIpsDetail,omitempty"`
}

// BannedIP describes one banned IP (optional extra detail for the UI).
type BannedIP struct {
	IP string `json:"ip"`
}

// StatusResult is the response of GET /f2b/status.
type StatusResult struct {
	HostID      string       `json:"hostId"`
	Installed   bool         `json:"installed"`
	Version     string       `json:"version,omitempty"`
	Active      bool         `json:"active"`
	State       string       `json:"state,omitempty"`
	Jails       []JailStatus `json:"jails"`
	BannedTotal int          `json:"bannedTotal"`
	Error       string       `json:"error,omitempty"`
}

var f2bJailListRe = regexp.MustCompile(`Jail list:\s*(.*)$`)

// ParseF2BOverview parses `fail2ban-client status` output, returning jail names.
func ParseF2BOverview(out string) []string {
	names := []string{}
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		if m := f2bJailListRe.FindStringSubmatch(line); m != nil {
			for _, part := range strings.Split(m[1], ",") {
				name := strings.TrimSpace(part)
				if name != "" && jailRe.MatchString(name) {
					names = append(names, name)
				}
			}
		}
	}
	return names
}

// ParseF2BJail parses `fail2ban-client status <jail>` output.
func ParseF2BJail(out string) JailStatus {
	js := JailStatus{BannedIPs: []string{}}
	for _, raw := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		line = strings.TrimLeft(line, "|`- ")
		line = strings.TrimSpace(line)
		idx := strings.Index(line, ":")
		if idx <= 0 {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(line[:idx]))
		val := strings.TrimSpace(line[idx+1:])
		switch key {
		case "status for the jail":
			js.Name = val
		case "currently failed":
			js.CurrentlyFailed = atoiDefault(val, 0)
		case "total failed":
			js.TotalFailed = atoiDefault(val, 0)
		case "currently banned":
			js.CurrentlyBanned = atoiDefault(val, 0)
		case "total banned":
			js.TotalBanned = atoiDefault(val, 0)
		case "banned ip list":
			for _, ip := range strings.Fields(val) {
				if net.ParseIP(ip) != nil {
					js.BannedIPs = append(js.BannedIPs, ip)
				}
			}
		}
	}
	js.BannedIPsDetail = make([]BannedIP, 0, len(js.BannedIPs))
	for _, ip := range js.BannedIPs {
		js.BannedIPsDetail = append(js.BannedIPsDetail, BannedIP{IP: ip})
	}
	if js.CurrentlyBanned == 0 && len(js.BannedIPs) > 0 {
		js.CurrentlyBanned = len(js.BannedIPs)
	}
	return js
}

// ParseF2BInt parses output of `fail2ban-client get <jail> bantime/findtime/maxretry`.
// Values may be a plain integer or "N seconds"; "-1" means permanent.
func ParseF2BInt(out string) (int, bool) {
	s := strings.TrimSpace(out)
	if s == "" {
		return 0, false
	}
	fields := strings.Fields(s)
	if len(fields) == 0 {
		return 0, false
	}
	n, err := strconv.Atoi(fields[0])
	if err != nil {
		return 0, false
	}
	return n, true
}

// ParseF2BBool parses "True"/"False" (case-insensitive).
func ParseF2BBool(out string) (bool, bool) {
	s := strings.ToLower(strings.TrimSpace(out))
	switch s {
	case "true", "yes", "1":
		return true, true
	case "false", "no", "0":
		return false, true
	}
	return false, false
}

// ParseF2BLogpath parses `fail2ban-client get <jail> logpath` output.
func ParseF2BLogpath(out string) string {
	lines := []string{}
	for _, l := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		l = strings.TrimSpace(l)
		if l == "" {
			continue
		}
		if strings.HasPrefix(l, "`-") || strings.HasPrefix(l, "|-") {
			l = strings.TrimSpace(strings.TrimLeft(l, "|`- "))
			if l != "" {
				lines = append(lines, l)
			}
			continue
		}
		if strings.HasPrefix(strings.ToLower(l), "multiple log files") {
			continue
		}
		lines = append(lines, l)
	}
	return strings.Join(lines, " ")
}

/* ------------------------------ SSH operations ------------------------------ */

func f2bCheckScript() string {
	return `set +e
export LC_ALL=C
if ! command -v fail2ban-client >/dev/null 2>&1; then
  echo "F2B_INSTALLED=0"
  echo "F2B_ACTIVE=0"
  echo "F2B_STATE=not-installed"
  exit 0
fi
echo "F2B_INSTALLED=1"
VER=$(fail2ban-client --version 2>/dev/null | head -1)
echo "F2B_VERSION=$VER"
STATE=$(systemctl is-active fail2ban 2>/dev/null | head -1)
echo "F2B_STATE=${STATE:-unknown}"
if [ "$STATE" = "active" ]; then echo "F2B_ACTIVE=1"; else echo "F2B_ACTIVE=0"; fi
echo "@@OVERVIEW"
sudo -n fail2ban-client status 2>&1
echo "@@END"
`
}

func f2bStatusScript() string {
	return `set +e
export LC_ALL=C
if ! command -v fail2ban-client >/dev/null 2>&1; then
  echo "F2B_INSTALLED=0"
  echo "F2B_ACTIVE=0"
  echo "F2B_STATE=not-installed"
  exit 0
fi
echo "F2B_INSTALLED=1"
VER=$(fail2ban-client --version 2>/dev/null | head -1)
echo "F2B_VERSION=$VER"
STATE=$(systemctl is-active fail2ban 2>/dev/null | head -1)
echo "F2B_STATE=${STATE:-unknown}"
if [ "$STATE" = "active" ]; then echo "F2B_ACTIVE=1"; else echo "F2B_ACTIVE=0"; fi
if [ "$STATE" != "active" ]; then exit 0; fi
OV=$(sudo -n fail2ban-client status 2>&1)
echo "@@OVERVIEW"
echo "$OV"
JAILS=$(echo "$OV" | grep -o 'Jail list:.*' | sed 's/.*Jail list:[[:space:]]*//' | tr ',' ' ')
for J in $JAILS; do
  echo "@@JAIL:$J"
  sudo -n fail2ban-client status "$J" 2>&1
  echo "@@GET:$J:bantime"
  sudo -n fail2ban-client get "$J" bantime 2>/dev/null
  echo "@@GET:$J:findtime"
  sudo -n fail2ban-client get "$J" findtime 2>/dev/null
  echo "@@GET:$J:maxretry"
  sudo -n fail2ban-client get "$J" maxretry 2>/dev/null
  echo "@@GET:$J:logpath"
  sudo -n fail2ban-client get "$J" logpath 2>/dev/null
  echo "@@GET:$J:ignoreself"
  sudo -n fail2ban-client get "$J" ignoreself 2>/dev/null
done
echo "@@END"
`
}

// F2BStatus fetches fail2ban overview + each jail's status.
func F2BStatus(r Runner, hostID string) (*StatusResult, error) {
	res, err := execChecked(r, f2bStatusScript(), nil, 25*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code == 97 || strings.Contains(res.Stdout+res.Stderr, "NEBULA_NEED_SUDO") {
		return nil, &OpError{Status: 400, Msg: "需要免密 sudo 权限（sudo -n）：当前用户无法免密执行 sudo，请为远程用户配置 NOPASSWD 或使用 root 账号连接"}
	}
	st := ParseF2BStatusOutput(res.Stdout)
	st.HostID = hostID
	if st.Installed && !st.Active {
		st.Error = "fail2ban 已安装但服务未运行（systemctl 状态：" + st.State + "），可通过「启动」操作启动服务"
	}
	if !st.Installed {
		st.Error = "目标主机未安装 fail2ban，可通过 apt-get install fail2ban 或软件中心安装"
	}
	return st, nil
}

// ParseF2BStatusOutput parses the combined status script output.
func ParseF2BStatusOutput(out string) *StatusResult {
	st := &StatusResult{Jails: []JailStatus{}}
	normalized := strings.ReplaceAll(out, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	section := ""
	var buf []string
	flush := func() {
		if section == "" {
			return
		}
		text := strings.Join(buf, "\n")
		switch {
		case section == "overview":
			// jails already parsed; just keep for error hints if needed.
		case strings.HasPrefix(section, "jail:"):
			name := strings.TrimPrefix(section, "jail:")
			js := ParseF2BJail(text)
			if js.Name == "" {
				js.Name = name
			}
			st.Jails = append(st.Jails, js)
		case strings.HasPrefix(section, "get:"):
			parts := strings.SplitN(strings.TrimPrefix(section, "get:"), ":", 2)
			if len(parts) == 2 {
				jail, field := parts[0], parts[1]
				for i := range st.Jails {
					if st.Jails[i].Name != jail {
						continue
					}
					switch field {
					case "bantime":
						if n, ok := ParseF2BInt(text); ok {
							st.Jails[i].Bantime = n
						}
					case "findtime":
						if n, ok := ParseF2BInt(text); ok {
							st.Jails[i].Findtime = n
						}
					case "maxretry":
						if n, ok := ParseF2BInt(text); ok {
							st.Jails[i].Maxretry = n
						}
					case "logpath":
						if p := ParseF2BLogpath(text); p != "" {
							st.Jails[i].Logpath = p
						}
					case "ignoreself":
						if b, ok := ParseF2BBool(text); ok {
							bb := b
							st.Jails[i].IgnoreSelf = &bb
						}
					}
				}
			}
		}
		buf = nil
	}
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "@@END" {
			flush()
			section = ""
			continue
		}
		if strings.HasPrefix(line, "@@") {
			flush()
			switch {
			case line == "@@OVERVIEW":
				section = "overview"
			case strings.HasPrefix(line, "@@JAIL:"):
				section = "jail:" + strings.TrimPrefix(line, "@@JAIL:")
			case strings.HasPrefix(line, "@@GET:"):
				section = "get:" + strings.TrimPrefix(line, "@@GET:")
			default:
				section = ""
			}
			continue
		}
		if section == "" {
			if idx := strings.Index(line, "="); idx > 0 {
				k := strings.TrimSpace(line[:idx])
				v := strings.TrimSpace(line[idx+1:])
				if isUpperKey(k) {
					switch k {
					case "F2B_INSTALLED":
						st.Installed = v == "1" || strings.EqualFold(v, "true")
					case "F2B_ACTIVE":
						st.Active = v == "1" || strings.EqualFold(v, "true")
					case "F2B_STATE":
						st.State = v
					case "F2B_VERSION":
						st.Version = v
					}
				}
			}
			continue
		}
		buf = append(buf, raw)
	}
	sort.SliceStable(st.Jails, func(i, j int) bool { return st.Jails[i].Name < st.Jails[j].Name })
	total := 0
	for i := range st.Jails {
		total += st.Jails[i].CurrentlyBanned
	}
	st.BannedTotal = total
	return st
}

// F2BJailDetail fetches detailed info for one jail.
func F2BJailDetail(r Runner, hostID, jail string) (map[string]any, error) {
	if msg := ValidateJailName(jail); msg != "" {
		return nil, errBad("jail " + msg)
	}
	jq := ShellQuote(jail)
	script := fmt.Sprintf(`set +e
export LC_ALL=C
if ! command -v fail2ban-client >/dev/null 2>&1; then echo "F2B_INSTALLED=0"; exit 0; fi
echo "F2B_INSTALLED=1"
echo "@@STATUS"
sudo -n fail2ban-client status %s 2>&1
echo "@@END"
echo "@@GET:bantime"
sudo -n fail2ban-client get %s bantime 2>/dev/null
echo "@@END"
echo "@@GET:findtime"
sudo -n fail2ban-client get %s findtime 2>/dev/null
echo "@@END"
echo "@@GET:maxretry"
sudo -n fail2ban-client get %s maxretry 2>/dev/null
echo "@@END"
echo "@@GET:logpath"
sudo -n fail2ban-client get %s logpath 2>/dev/null
echo "@@END"
echo "@@GET:ignoreself"
sudo -n fail2ban-client get %s ignoreself 2>/dev/null
echo "@@END"
echo "@@GET:actions"
sudo -n fail2ban-client get %s actions 2>/dev/null
echo "@@END"
echo "@@GET:failregex"
sudo -n fail2ban-client get %s failregex 2>/dev/null
echo "@@END"
`, jq, jq, jq, jq, jq, jq, jq, jq)
	res, err := execChecked(r, script, nil, 25*time.Second)
	if err != nil {
		return nil, err
	}
	kv := parseKeyValues(res.Stdout)
	if kv["F2B_INSTALLED"] == "0" {
		return nil, errBad("目标主机未安装 fail2ban")
	}
	out := map[string]any{"hostId": hostID, "jail": jail}
	statusText := sectionBetweenOutput(res.Stdout, "@@STATUS", "@@END")
	if statusText == "" || strings.Contains(strings.ToLower(statusText), "error") || strings.Contains(statusText, "Sorry but the jail") {
		return nil, &OpError{Status: 404, Msg: "jail 不存在或无法读取：" + jail, Extra: map[string]any{"output": strings.TrimSpace(statusText)}}
	}
	js := ParseF2BJail(statusText)
	js.Name = jail
	out["status"] = js
	out["raw"] = statusText
	if v := sectionBetweenOutput(res.Stdout, "@@GET:bantime", "@@END"); v != "" {
		if n, ok := ParseF2BInt(v); ok {
			js.Bantime = n
		}
	}
	if v := sectionBetweenOutput(res.Stdout, "@@GET:findtime", "@@END"); v != "" {
		if n, ok := ParseF2BInt(v); ok {
			js.Findtime = n
		}
	}
	if v := sectionBetweenOutput(res.Stdout, "@@GET:maxretry", "@@END"); v != "" {
		if n, ok := ParseF2BInt(v); ok {
			js.Maxretry = n
		}
	}
	if v := sectionBetweenOutput(res.Stdout, "@@GET:logpath", "@@END"); v != "" {
		js.Logpath = ParseF2BLogpath(v)
	}
	if v := sectionBetweenOutput(res.Stdout, "@@GET:ignoreself", "@@END"); v != "" {
		if b, ok := ParseF2BBool(v); ok {
			js.IgnoreSelf = &b
		}
	}
	out["bantime"] = js.Bantime
	out["findtime"] = js.Findtime
	out["maxretry"] = js.Maxretry
	out["logpath"] = js.Logpath
	if v := strings.TrimSpace(sectionBetweenOutput(res.Stdout, "@@GET:actions", "@@END")); v != "" {
		out["actions"] = v
	}
	return out, nil
}

func sectionBetweenOutput(out, begin, end string) string {
	i := strings.Index(out, begin)
	if i < 0 {
		return ""
	}
	rest := out[i+len(begin):]
	if end == "" {
		return rest
	}
	j := strings.Index(rest, end)
	if j < 0 {
		return rest
	}
	return rest[:j]
}

// F2BConfig reads /etc/fail2ban/jail.local (and jail.d listing).
func F2BConfig(r Runner, hostID string) (map[string]any, error) {
	script := `set +e
export LC_ALL=C
if [ -r /etc/fail2ban/jail.local ]; then
  echo "@@CONTENT"
  cat /etc/fail2ban/jail.local 2>&1
  echo "@@END"
else
  echo "NEBULA_NO_LOCAL=1"
fi
echo "@@FILES"
ls -1 /etc/fail2ban/jail.d 2>/dev/null
echo "@@END"
`
	res, err := execChecked(r, script, nil, 15*time.Second)
	if err != nil {
		return nil, err
	}
	kv := parseKeyValues(res.Stdout)
	content := sectionBetweenOutput(res.Stdout, "@@CONTENT", "@@END")
	filesRaw := sectionBetweenOutput(res.Stdout, "@@FILES", "@@END")
	files := []string{}
	for _, l := range strings.Split(filesRaw, "\n") {
		l = strings.TrimSpace(l)
		if l != "" {
			files = append(files, l)
		}
	}
	out := map[string]any{
		"hostId": hostID, "path": "/etc/fail2ban/jail.local", "exists": kv["NEBULA_NO_LOCAL"] == "", "content": content, "jailD": files,
	}
	if kv["NEBULA_NO_LOCAL"] != "" {
		out["note"] = "未找到 /etc/fail2ban/jail.local（可能仅使用 jail.d 下的配置）"
	}
	if len(content) > 128*1024 {
		out["content"] = content[:128*1024]
		out["truncated"] = true
	}
	return out, nil
}

/* ------------------------------ actions ------------------------------ */

// ValidateIP validates an IPv4/IPv6 address.
func ValidateIP(ip string) string {
	ip = strings.TrimSpace(ip)
	if ip == "" {
		return "缺少 IP 地址"
	}
	if net.ParseIP(ip) == nil {
		return "IP 地址格式无效（需为合法 IPv4/IPv6）"
	}
	return ""
}

// F2BActionReq is the request body of POST /f2b/action.
type F2BActionReq struct {
	HostID string `json:"hostId"`
	Action string `json:"action"`
	Jail   string `json:"jail,omitempty"`
	IP     string `json:"ip,omitempty"`
}

// F2BActionResult is the response of POST /f2b/action.
type F2BActionResult struct {
	OK     bool          `json:"ok"`
	Action string        `json:"action"`
	Output string        `json:"output"`
	Status *StatusResult `json:"status,omitempty"`
}

// IsSystemJail reports whether jail is a known system jail (sshd/recidive...)
// where banip is disallowed to avoid locking operators out.
func IsSystemJail(j string) bool {
	switch strings.ToLower(strings.TrimSpace(j)) {
	case "sshd", "ssh", "sshd-ddos", "recidive", "nginx-http-auth", "nginx-botsearch", "nginx-limit-req", "postfix", "dovecot", "vsftpd", "proftpd", "apache-auth", "apache-badbots":
		return true
	}
	return false
}

// F2BAction executes an administrative fail2ban action.
func F2BAction(r Runner, req F2BActionReq) (*F2BActionResult, error) {
	action := strings.ToLower(strings.TrimSpace(req.Action))
	ip := strings.TrimSpace(req.IP)
	jail := strings.TrimSpace(req.Jail)
	var cmd string
	switch action {
	case "ban", "unban":
		if msg := ValidateJailName(jail); msg != "" {
			return nil, errBad(msg)
		}
		if msg := ValidateIP(ip); msg != "" {
			return nil, errBad(msg)
		}
		if action == "ban" && IsSystemJail(jail) {
			return nil, errBad("为安全起见禁止对系统 jail「" + jail + "」执行封禁操作，请使用自定义 jail（仅允许解封）")
		}
		if action == "ban" {
			// 恢复地址 / 本机回环不得封禁
			if isLoopbackOrReserved(ip) {
				return nil, errBad("禁止封禁回环或保留地址：" + ip)
			}
		}
		cmd = "sudo -n fail2ban-client set " + ShellQuote(jail) + " " + action + "ip " + ShellQuote(ip)
	case "reload", "start", "stop", "restart":
		if strings.Contains(action, ";") {
			return nil, errBad("无效操作")
		}
		cmd = "sudo -n systemctl " + action + " fail2ban"
	default:
		return nil, errBad("不支持的操作：" + action + "（支持 ban / unban / reload / start / stop / restart）")
	}
	res, err := execChecked(r, cmd, nil, 30*time.Second)
	if err != nil {
		return nil, err
	}
	out := strings.TrimSpace(res.Stdout)
	if res.Stderr != "" {
		if out != "" {
			out += "\n"
		}
		out += strings.TrimSpace(res.Stderr)
	}
	if out == "" {
		out = "命令已完成"
	}
	if res.Code != 0 || strings.Contains(res.Stdout, "ERROR") || strings.Contains(res.Stderr, "Failed to") || strings.Contains(res.Stderr, "not banned") {
		msg := out
		if len(msg) > 300 {
			msg = msg[:300]
		}
		return &F2BActionResult{OK: false, Action: action, Output: msg}, &OpError{Status: 400, Msg: "fail2ban 操作失败：" + firstLine(msg), Extra: map[string]any{"output": out}}
	}
	resp := &F2BActionResult{OK: true, Action: action, Output: out}
	if st, err := F2BStatus(r, req.HostID); err == nil {
		resp.Status = st
	}
	return resp, nil
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.Index(s, "\n"); i >= 0 {
		s = s[:i]
	}
	if len(s) > 160 {
		s = s[:160]
	}
	return s
}

func isLoopbackOrReserved(ipStr string) bool {
	ip := net.ParseIP(ipStr)
	if ip == nil {
		return true
	}
	return ip.IsLoopback() || ip.IsUnspecified() || ip.IsMulticast()
}

// ensure sshpkg reference for ExecResult in tests.
var _ = sshpkg.ExecResult{}
