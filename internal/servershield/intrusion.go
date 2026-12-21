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
	"strconv"
	"strings"
	"time"
)

/* ------------------------------ configuration ------------------------------ */

// defaultIntrusionPaths are the watched paths used when ss_settings["intrusion.paths"] is unset.
var defaultIntrusionPaths = []string{
	"/etc", "/usr/bin", "/usr/sbin", "/usr/local/bin",
	"/root/.ssh", "/var/spool/cron", "/etc/cron.d", "/etc/systemd/system",
}

// IntrusionWhitelist is stored in ss_settings["intrusion.whitelist"].
type IntrusionWhitelist struct {
	Paths     []string `json:"paths"`
	Processes []string `json:"processes"`
	IPs       []string `json:"ips"`
}

func normalizeWhitelist(wl IntrusionWhitelist) IntrusionWhitelist {
	if wl.Paths == nil {
		wl.Paths = []string{}
	}
	if wl.Processes == nil {
		wl.Processes = []string{}
	}
	if wl.IPs == nil {
		wl.IPs = []string{}
	}
	return wl
}

// IntrusionEvent is one intrusion-defense event (backed by a ss_alerts row
// with source='intrusion').
type IntrusionEvent struct {
	ID        string `json:"id"`
	TS        string `json:"ts"`
	Type      string `json:"type"`
	Severity  string `json:"severity"`
	Title     string `json:"title"`
	Detail    string `json:"detail"`
	Evidence  string `json:"evidence"`
	Handled   string `json:"handled"` // open | resolved | ignored
	Status    string `json:"status,omitempty"`
	Kind      string `json:"kind,omitempty"`
	CreatedAt string `json:"createdAt,omitempty"`
}

// IntrusionStats summarizes one intrusion scan.
type IntrusionStats struct {
	FilesScanned    int   `json:"filesScanned"`
	BaselineCreated bool  `json:"baselineCreated"`
	Added           int   `json:"added"`
	Modified        int   `json:"modified"`
	Deleted         int   `json:"deleted"`
	Processes       int   `json:"processes"`
	SUID            int   `json:"suid"`
	Accounts        int   `json:"accounts,omitempty"`
	Network         int   `json:"network,omitempty"`
	Persistence     int   `json:"persistence,omitempty"`
	Whitelisted     int   `json:"whitelisted,omitempty"`
	Events          int   `json:"events,omitempty"`
	Suppressed      int   `json:"suppressed,omitempty"`
	DurationMs      int64 `json:"durationMs,omitempty"`
}

// IntrusionScanResult is the response of POST /intrusion/scan.
type IntrusionScanResult struct {
	OK     bool             `json:"ok"`
	DryRun bool             `json:"dryRun,omitempty"`
	Events []IntrusionEvent `json:"events"`
	Stats  IntrusionStats   `json:"stats"`
}

/* ------------------------------ path walk ------------------------------ */

// IntrusionFile is one hashed watched file (Path is the virtual absolute path).
type IntrusionFile struct {
	Path   string
	Sha256 string
	Size   int64
	Mode   string
	Mtime  string
	Exec   bool
	SUID   bool
}

// noisyDirs are directory suffixes skipped while walking watched paths.
var noisyDirNames = map[string]bool{
	".git": true, "node_modules": true, "__pycache__": true, "terminfo": true, "fonts": true,
	"doc": true, "man": true, "locale": true, "icons": true, "doc-base": true,
}

// noisyDirSuffixes are virtual path prefixes skipped inside /etc.
var noisyDirSuffixes = []string{
	"/etc/ssl/certs", "/etc/alternatives", "/etc/terminfo", "/etc/fonts", "/etc/ghostscript",
}

func isNoisyDir(virtual string) bool {
	base := path.Base(virtual)
	if noisyDirNames[base] {
		return true
	}
	for _, s := range noisyDirSuffixes {
		if virtual == s || strings.HasPrefix(virtual, s+"/") {
			return true
		}
	}
	return false
}

// walkWatchedPaths hashes files under the virtual watched paths, rooted at
// hostRoot ("" = real host root). Depth is limited to maxDepth levels below
// each watched path and each watched path yields at most maxFiles files.
func walkWatchedPaths(hostRoot string, watchedPaths []string, maxDepth, maxFiles int, maxSize int64) map[string]IntrusionFile {
	if maxDepth <= 0 {
		maxDepth = 3
	}
	if maxFiles <= 0 {
		maxFiles = 3000
	}
	if maxSize <= 0 {
		maxSize = 5 << 20
	}
	files := map[string]IntrusionFile{}
	skipPath := map[string]bool{}
	for _, vp := range watchedPaths {
		vp = normalizeNginxPath(strings.TrimSpace(vp))
		if vp == "" || !strings.HasPrefix(vp, "/") {
			continue
		}
		realRoot := joinHostRoot(hostRoot, vp)
		st, err := os.Lstat(realRoot)
		if err != nil {
			continue
		}
		if st.Mode()&os.ModeSymlink != 0 {
			continue
		}
		if !st.IsDir() {
			if !st.Mode().IsRegular() || st.Size() > maxSize {
				continue
			}
			if f, ok := hashIntrusionFile(realRoot, vp, st); ok {
				files[vp] = f
			}
			continue
		}
		count := 0
		_ = filepath.WalkDir(realRoot, func(p string, d os.DirEntry, werr error) error {
			if werr != nil {
				if d != nil && d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if p == realRoot {
				return nil
			}
			rel, rerr := filepath.Rel(realRoot, p)
			if rerr != nil {
				return nil
			}
			relSlash := filepath.ToSlash(rel)
			depth := strings.Count(relSlash, "/") + 1
			virtual := path.Join(vp, relSlash)
			if d.IsDir() {
				if isNoisyDir(virtual) || skipPath[virtual] {
					return filepath.SkipDir
				}
				if depth > maxDepth {
					return filepath.SkipDir
				}
				return nil
			}
			if count >= maxFiles {
				return filepath.SkipAll
			}
			if d.Type()&os.ModeSymlink != 0 || !d.Type().IsRegular() {
				return nil
			}
			info, ierr := d.Info()
			if ierr != nil || info.Size() > maxSize {
				return nil
			}
			f, ok := hashIntrusionFile(p, virtual, info)
			if !ok {
				return nil
			}
			files[virtual] = f
			count++
			return nil
		})
	}
	return files
}

func hashIntrusionFile(realPath, virtual string, info os.FileInfo) (IntrusionFile, bool) {
	f, err := os.Open(realPath)
	if err != nil {
		return IntrusionFile{}, false
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return IntrusionFile{}, false
	}
	mode := info.Mode()
	perm := uint32(mode.Perm())
	if mode&os.ModeSetuid != 0 {
		perm |= 0o4000
	}
	if mode&os.ModeSetgid != 0 {
		perm |= 0o2000
	}
	return IntrusionFile{
		Path:   virtual,
		Sha256: hex.EncodeToString(h.Sum(nil)),
		Size:   info.Size(),
		Mode:   fmt.Sprintf("%04o", perm),
		Mtime:  info.ModTime().UTC().Format("2006-01-02T15:04:05.000Z"),
		Exec:   mode.Perm()&0o111 != 0,
		SUID:   mode&os.ModeSetuid != 0,
	}, true
}

/* ------------------------------ file integrity diff ------------------------------ */

// IntrusionFileChange is one difference between the ss_integrity baseline and
// the current walk.
type IntrusionFileChange struct {
	Path     string
	Change   string // added | modified | deleted
	Severity string // high | medium
	Old      IntrusionFile
	New      IntrusionFile
	Reason   string
}

var sensitiveBasenames = map[string]bool{
	"authorized_keys": true, "authorized_keys2": true, "ld.so.preload": true, "rc.local": true,
	"sudoers": true, "passwd": true, "shadow": true, "group": true, "gshadow": true,
	"crontab": true, "sshd_config": true,
}

func isSensitivePath(p string) bool {
	p = strings.ReplaceAll(p, "\\", "/")
	base := path.Base(p)
	if sensitiveBasenames[base] {
		return true
	}
	if strings.HasPrefix(p, "/etc/cron.") || strings.HasPrefix(p, "/var/spool/cron/") || strings.HasPrefix(p, "/etc/cron.d/") {
		return true
	}
	if strings.HasPrefix(p, "/etc/systemd/system/") && (strings.HasSuffix(p, ".service") || strings.HasSuffix(p, ".timer") || strings.HasSuffix(p, ".socket")) {
		return true
	}
	if strings.Contains(p, "/.ssh/") {
		return true
	}
	return false
}

// matchWatched reports whether virtual path p is under one of watchedPaths.
func matchWatched(p string, watchedPaths []string) bool {
	for _, w := range watchedPaths {
		w = strings.TrimRight(strings.TrimSpace(w), "/")
		if w == "" {
			continue
		}
		if p == w || strings.HasPrefix(p, w+"/") {
			return true
		}
	}
	return false
}

// pathWhitelisted reports whether virtual path matches a whitelist entry
// (exact, directory prefix or glob).
func pathWhitelisted(p string, wl []string) bool {
	for _, raw := range wl {
		w := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
		if w == "" {
			continue
		}
		if w == p || strings.HasPrefix(p, strings.TrimRight(w, "/")+"/") {
			return true
		}
		if strings.ContainsAny(w, "*?[") {
			if ok, _ := path.Match(w, p); ok {
				return true
			}
			if ok, _ := path.Match(w, path.Base(p)); ok {
				return true
			}
		}
	}
	return false
}

// DiffIntrusionFiles compares baseline and current file maps for watched paths.
func DiffIntrusionFiles(baseline, current map[string]IntrusionFile, watchedPaths []string) []IntrusionFileChange {
	changes := []IntrusionFileChange{}
	watched := func(p string) bool { return len(watchedPaths) == 0 || matchWatched(p, watchedPaths) }
	for p, cur := range current {
		if !watched(p) {
			continue
		}
		old, ok := baseline[p]
		if !ok {
			sev := "medium"
			reason := "新增文件"
			if cur.Exec || cur.SUID || isSensitivePath(p) {
				sev = "high"
				reason = "新增可执行/敏感文件"
			}
			changes = append(changes, IntrusionFileChange{Path: p, Change: "added", Severity: sev, New: cur, Reason: reason})
			continue
		}
		if old.Sha256 != cur.Sha256 || old.Mode != cur.Mode {
			sev := "medium"
			reason := "文件内容被修改"
			if cur.Exec || old.Exec || cur.SUID || old.SUID || isSensitivePath(p) {
				sev = "high"
				reason = "可执行/敏感文件被修改"
			}
			if old.Sha256 == cur.Sha256 && old.Mode != cur.Mode {
				reason = fmt.Sprintf("文件权限变更 %s → %s", old.Mode, cur.Mode)
				if cur.SUID && !old.SUID {
					sev = "high"
					reason = "文件被设置为 SUID"
				}
			}
			changes = append(changes, IntrusionFileChange{Path: p, Change: "modified", Severity: sev, Old: old, New: cur, Reason: reason})
		}
	}
	for p, old := range baseline {
		if !watched(p) {
			continue
		}
		if _, ok := current[p]; !ok {
			changes = append(changes, IntrusionFileChange{Path: p, Change: "deleted", Severity: "medium", Old: old, Reason: "文件被删除"})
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

/* ------------------------------ SUID scan ------------------------------ */

// DefaultSUIDDirs are the system directories scanned for SUID binaries.
var DefaultSUIDDirs = []string{"/usr/bin", "/usr/sbin", "/bin", "/sbin"}

// ScanSUID returns the sorted virtual paths of setuid files under dirs.
func ScanSUID(hostRoot string, dirs []string) []string {
	if len(dirs) == 0 {
		dirs = DefaultSUIDDirs
	}
	out := []string{}
	for _, vdir := range dirs {
		realDir := joinHostRoot(hostRoot, vdir)
		entries, err := os.ReadDir(realDir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() || e.Type()&os.ModeSymlink != 0 {
				continue
			}
			info, ierr := e.Info()
			if ierr != nil || !info.Mode().IsRegular() {
				continue
			}
			if info.Mode()&os.ModeSetuid != 0 {
				out = append(out, path.Join(vdir, e.Name()))
			}
		}
	}
	sort.Strings(out)
	return out
}

// diffStringSets returns items in cur missing from base, and items in base
// missing from cur.
func diffStringSets(base, cur []string) (added, removed []string) {
	bm := map[string]bool{}
	for _, b := range base {
		bm[b] = true
	}
	cm := map[string]bool{}
	for _, c := range cur {
		cm[c] = true
		if !bm[c] {
			added = append(added, c)
		}
	}
	for _, b := range base {
		if !cm[b] {
			removed = append(removed, b)
		}
	}
	sort.Strings(added)
	sort.Strings(removed)
	return
}

/* ------------------------------ accounts ------------------------------ */

// AccountIssue is one account anomaly.
type AccountIssue struct {
	Type     string // uid0 | empty_password | sudo_member
	Severity string
	User     string
	Detail   string
	Evidence string
}

// ParsePasswdUID0 returns non-root accounts with UID 0 from /etc/passwd text.
func ParsePasswdUID0(passwd string) []string {
	out := []string{}
	for _, line := range strings.Split(strings.ReplaceAll(passwd, "\r\n", "\n"), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Split(line, ":")
		if len(fields) < 7 {
			continue
		}
		uid, err := strconv.Atoi(strings.TrimSpace(fields[2]))
		if err != nil {
			continue
		}
		if uid == 0 && fields[0] != "root" {
			out = append(out, fields[0])
		}
	}
	sort.Strings(out)
	return out
}

// ParseShadowEmptyPasswords returns account names whose shadow password field
// is empty.
func ParseShadowEmptyPasswords(shadow string) []string {
	out := []string{}
	for _, line := range strings.Split(strings.ReplaceAll(shadow, "\r\n", "\n"), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Split(line, ":")
		if len(fields) < 2 {
			continue
		}
		name := strings.TrimSpace(fields[0])
		if name == "" {
			continue
		}
		if fields[1] == "" {
			out = append(out, name)
		}
	}
	sort.Strings(out)
	return out
}

// ParseSudoGroupMembers returns the set of sudo-capable group members from
// /etc/group text (groups sudo, wheel, admin).
func ParseSudoGroupMembers(group string) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, line := range strings.Split(strings.ReplaceAll(group, "\r\n", "\n"), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Split(line, ":")
		if len(fields) < 4 {
			continue
		}
		g := fields[0]
		if g != "sudo" && g != "wheel" && g != "admin" {
			continue
		}
		for _, m := range strings.Split(fields[3], ",") {
			m = strings.TrimSpace(m)
			if m != "" && !seen[m] {
				seen[m] = true
				out = append(out, m)
			}
		}
	}
	sort.Strings(out)
	return out
}

// CheckAccountAnomalies inspects passwd/shadow/group text. sudoBaseline is the
// previous sudo-group member list (nil when there is no baseline yet); the
// returned newSudo lists newly added members.
func CheckAccountAnomalies(passwd, shadow, group string, sudoBaseline []string, hasBaseline bool) (issues []AccountIssue, newSudo []string) {
	for _, u := range ParsePasswdUID0(passwd) {
		issues = append(issues, AccountIssue{
			Type: "uid0", Severity: "high", User: u,
			Detail:   fmt.Sprintf("账号 %s 的 UID 为 0（与 root 等价）", u),
			Evidence: "/etc/passwd:" + u,
		})
	}
	for _, u := range ParseShadowEmptyPasswords(shadow) {
		issues = append(issues, AccountIssue{
			Type: "empty_password", Severity: "high", User: u,
			Detail:   fmt.Sprintf("账号 %s 未设置密码（shadow 密码字段为空）", u),
			Evidence: "/etc/shadow:" + u,
		})
	}
	if hasBaseline {
		members := ParseSudoGroupMembers(group)
		added, _ := diffStringSets(sudoBaseline, members)
		for _, u := range added {
			newSudo = append(newSudo, u)
			issues = append(issues, AccountIssue{
				Type: "sudo_member", Severity: "high", User: u,
				Detail:   fmt.Sprintf("sudo 组新增成员：%s", u),
				Evidence: "/etc/group:" + u,
			})
		}
	}
	return issues, newSudo
}

/* ------------------------------ processes ------------------------------ */

// ProcessInfo is one parsed ps row.
type ProcessInfo struct {
	PID  int
	PPID int
	User string
	Cmd  string
}

// ProcessFinding is one suspicious process finding.
type ProcessFinding struct {
	PID      int    `json:"pid"`
	PPID     int    `json:"ppid"`
	User     string `json:"user"`
	Cmd      string `json:"cmd"`
	Rule     string `json:"rule"`
	Severity string `json:"severity"`
	Detail   string `json:"detail"`
}

var (
	psLineRe            = regexp.MustCompile(`^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$`)
	procReverseShellRe  = regexp.MustCompile(`(?i)(bash\s+-i\s*>&\s*/dev/tcp/|/dev/tcp/|(?:^|[\s;&|])(?:nc|ncat|netcat)\s+[^|]*-e\s|socat\s+.*exec|mkfifo\s+[^;|]+[;|][^;|]*(?:nc|ncat|netcat)\b|python[0-9.]*\s+-c\s+['"][^'"]*socket|perl\s+-e\s+['"][^'"]*(?:socket|IO::Socket)|0<&\d+;\s*exec\s+\d+<>&0)`)
	procMinerRe         = regexp.MustCompile(`(?i)(xmrig|minerd|kdevtmpfsi|kinsing|stratum\+tcp|stratum\+ssl|cryptonight)`)
	procWebShellChildRe = regexp.MustCompile(`(?i)^(sh|bash|dash|zsh|python[0-9.]*|perl|ruby|nc|ncat|netcat|socat|lua[0-9.]*)\b`)
)

// webServiceUsers are unprivileged web-server users whose processes must
// never spawn interpreters or shells.
var webServiceUsers = map[string]bool{
	"www-data": true, "nginx": true, "apache": true, "apache2": true, "httpd": true, "nobody": true, "www": true,
}

// killAllowedUsers are the only users whose processes POST /intrusion/respond
// kill_process may terminate.
var killAllowedUsers = map[string]bool{
	"www-data": true, "nginx": true, "apache": true, "apache2": true, "httpd": true, "nobody": true,
}

// ParseProcessList parses `ps -eo pid=,ppid=,user=,args=` output.
func ParseProcessList(out string) []ProcessInfo {
	procs := []ProcessInfo{}
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		m := psLineRe.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		pid, _ := strconv.Atoi(m[1])
		ppid, _ := strconv.Atoi(m[2])
		user := strings.TrimSuffix(strings.TrimSpace(m[3]), "+")
		procs = append(procs, ProcessInfo{PID: pid, PPID: ppid, User: user, Cmd: strings.TrimSpace(m[4])})
	}
	return procs
}

// SuspiciousProcessCmd checks a command line for reverse-shell/miner patterns.
// It returns the rule and severity, or empty strings when clean.
func SuspiciousProcessCmd(cmd string) (rule, severity string) {
	if procMinerRe.MatchString(cmd) {
		return "miner", "high"
	}
	if procReverseShellRe.MatchString(cmd) {
		return "reverse-shell", "high"
	}
	return "", ""
}

// processWhitelisted reports whether cmd matches a process whitelist entry.
func processWhitelisted(cmd string, wl []string) bool {
	low := strings.ToLower(cmd)
	for _, raw := range wl {
		w := strings.ToLower(strings.TrimSpace(raw))
		if w == "" {
			continue
		}
		if strings.Contains(low, w) {
			return true
		}
	}
	return false
}

// ParseSuspiciousProcesses finds suspicious processes in `ps` output.
func ParseSuspiciousProcesses(psOutput string, whitelist []string) []ProcessFinding {
	procs := ParseProcessList(psOutput)
	byPID := map[int]ProcessInfo{}
	for _, p := range procs {
		byPID[p.PID] = p
	}
	findings := []ProcessFinding{}
	seen := map[int]bool{}
	add := func(p ProcessInfo, rule, sev, detail string) {
		if seen[p.PID] || processWhitelisted(p.Cmd, whitelist) {
			return
		}
		seen[p.PID] = true
		findings = append(findings, ProcessFinding{PID: p.PID, PPID: p.PPID, User: p.User, Cmd: clipRunes(p.Cmd, 300), Rule: rule, Severity: sev, Detail: detail})
	}
	for _, p := range procs {
		if rule, sev := SuspiciousProcessCmd(p.Cmd); rule != "" {
			add(p, rule, sev, "进程命令行命中可疑特征："+rule)
			continue
		}
		if parent, ok := byPID[p.PPID]; ok && webServiceUsers[parent.User] {
			base := strings.ToLower(path.Base(strings.Fields(p.Cmd + " ")[0]))
			if procWebShellChildRe.MatchString(base) {
				add(p, "web-process-shell", "high", fmt.Sprintf("Web 服务用户 %s 的进程派生了 %s 子进程", parent.User, base))
			}
		}
	}
	sort.Slice(findings, func(i, j int) bool { return findings[i].PID < findings[j].PID })
	return findings
}

/* ------------------------------ network ------------------------------ */

// NetFinding is one suspicious outbound connection.
type NetFinding struct {
	Local    string `json:"local"`
	Peer     string `json:"peer"`
	PeerIP   string `json:"peerIp"`
	PeerPort int    `json:"peerPort"`
	Process  string `json:"process"`
	Severity string `json:"severity"`
	Detail   string `json:"detail"`
}

// ipWhitelisted reports whether ip matches an IP or CIDR whitelist entry.
func ipWhitelisted(ipStr string, wl []string) bool {
	ip := net.ParseIP(strings.TrimSpace(ipStr))
	if ip == nil {
		return false
	}
	for _, raw := range wl {
		w := strings.TrimSpace(raw)
		if w == "" {
			continue
		}
		if strings.Contains(w, "/") {
			if _, n, err := net.ParseCIDR(w); err == nil && n.Contains(ip) {
				return true
			}
			continue
		}
		if wip := net.ParseIP(w); wip != nil && wip.Equal(ip) {
			return true
		}
	}
	return false
}

// splitHostPortLoose splits "host:port" including "[v6]:port".
func splitHostPortLoose(s string) (host string, port int, ok bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", 0, false
	}
	var pstr string
	if strings.HasPrefix(s, "[") {
		idx := strings.LastIndex(s, "]:")
		if idx < 0 {
			return "", 0, false
		}
		host = s[1:idx]
		pstr = s[idx+2:]
	} else {
		idx := strings.LastIndex(s, ":")
		if idx < 0 {
			return "", 0, false
		}
		host = s[:idx]
		pstr = s[idx+1:]
	}
	p, err := strconv.Atoi(pstr)
	if err != nil || p < 0 || p > 65535 {
		return "", 0, false
	}
	return host, p, true
}

// ParseSuspiciousConnections parses `ss -tnp` output and reports ESTABLISHED
// outbound connections whose peer port is not 80/443 (limit 20). Loopback
// peers, whitelisted IPs and inbound (listen) sockets are skipped.
func ParseSuspiciousConnections(ssOutput string, whitelistIPs []string) []NetFinding {
	out := []NetFinding{}
	for _, line := range strings.Split(strings.ReplaceAll(ssOutput, "\r\n", "\n"), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 5 {
			continue
		}
		if strings.ToUpper(fields[0]) != "ESTAB" {
			continue
		}
		local, peer := fields[3], fields[4]
		lhost, lport, lok := splitHostPortLoose(local)
		phost, pport, pok := splitHostPortLoose(peer)
		if !lok || !pok {
			continue
		}
		if lport == 0 || pport == 0 {
			continue
		}
		// Established connections where the local port is a listening port
		// (e.g. 80/443/22) are inbound; skip them.
		if lport == 80 || lport == 443 || lport == 22 {
			continue
		}
		if pport == 80 || pport == 443 {
			continue
		}
		lip := net.ParseIP(lhost)
		pip := net.ParseIP(phost)
		if pip != nil && (pip.IsLoopback() || pip.IsUnspecified() || pip.IsMulticast()) {
			continue
		}
		if lip != nil && pip != nil && lip.Equal(pip) {
			continue
		}
		if ipWhitelisted(phost, whitelistIPs) || ipWhitelisted(lhost, whitelistIPs) {
			continue
		}
		proc := ""
		if len(fields) > 5 {
			proc = strings.Join(fields[5:], " ")
		}
		sev := "medium"
		if pip != nil && pip.IsPrivate() {
			sev = "info"
		}
		out = append(out, NetFinding{
			Local: local, Peer: peer, PeerIP: phost, PeerPort: pport, Process: proc, Severity: sev,
			Detail: fmt.Sprintf("本地 %s 连接到远程 %s（端口 %d）", local, peer, pport),
		})
		if len(out) >= 20 {
			break
		}
	}
	return out
}

/* ------------------------------ persistence ------------------------------ */

var persistenceLineRe = regexp.MustCompile(`(?i)(curl\s+[^|]*\|\s*(ba)?sh|wget\s+[^|]*(\|\s*(ba)?sh|-O\s*-\s*\|\s*(ba)?sh)|base64\s+(-d|--decode)|/dev/tcp/|(^|[\s;&|])(nc|ncat|netcat)\s+[^|]*-e\s|socat\s+.*exec|python[0-9.]*\s+-c\s+['"][^'"]*socket)`)

// BashrcHit is one suspicious line in a shell startup file or rc.local.
type BashrcHit struct {
	Line    int    `json:"line"`
	Content string `json:"content"`
}

// SuspiciousBashrcLines returns lines in a shell rc file (or rc.local) that
// contain download-pipe-to-shell, base64 decode, /dev/tcp or reverse shell
// patterns. Comment lines are ignored.
func SuspiciousBashrcLines(content string) []BashrcHit {
	out := []BashrcHit{}
	for i, raw := range strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if persistenceLineRe.MatchString(line) {
			out = append(out, BashrcHit{Line: i + 1, Content: clipRunes(line, 200)})
		}
	}
	return out
}

// suspiciousRCLocalLines reports suspicious lines in /etc/rc.local.
func suspiciousRCLocalLines(content string) []BashrcHit {
	all := SuspiciousBashrcLines(content)
	out := []BashrcHit{}
	for _, h := range all {
		if !strings.HasPrefix(strings.TrimSpace(h.Content), "#") {
			out = append(out, h)
		}
	}
	return out
}

/* ------------------------------ scan context & helpers ------------------------------ */

type intrusionCtxData struct {
	watchedPaths []string
	whitelist    IntrusionWhitelist
	dryRun       bool
	events       []IntrusionEvent
	stats        IntrusionStats
}

// intrEmit appends an event to the scan result and (unless dryRun) persists it
// to ss_alerts + ss_events. Duplicate open process/network/persistence events
// are suppressed.
func (a *App) intrEmit(ctx context.Context, sc *intrusionCtxData, typ, severity, title, detail, evidence string) {
	kind := "intrusion." + typ
	ev := IntrusionEvent{
		ID: newID("iev"), TS: nowISO(), Type: typ, Severity: severity,
		Title: title, Detail: detail, Evidence: evidence, Handled: "open", Status: "open", Kind: kind,
	}
	if !sc.dryRun {
		if typ != "file" && typ != "suid" && typ != "account" {
			if a.intrusionOpenEventExists(ctx, kind, evidence) {
				sc.stats.Suppressed++
				return
			}
		}
		db := a.ssDB()
		if db == nil {
			return
		}
		if _, err := db.ExecContext(ssOctx(ctx),
			`INSERT INTO ss_alerts(id,kind,severity,title,detail,host_target,source,ref_id,status,created_at,acknowledged_at) VALUES(?,?,?,?,?,'local','intrusion',?,'open',?,'')`,
			ev.ID, kind, severity, clipRunes(title, 200), clipRunes(detail, 2000), clipRunes(evidence, 200), ev.TS); err != nil {
			return
		}
		a.event("intrusion.event", map[string]any{
			"id": ev.ID, "type": typ, "kind": kind, "severity": severity, "title": title, "detail": detail, "evidence": evidence, "ts": ev.TS,
		})
		a.invalidateCache("alerts")
		a.invalidateCache("overview")
	}
	sc.events = append(sc.events, ev)
	sc.stats.Events = len(sc.events)
}

func (a *App) intrusionOpenEventExists(ctx context.Context, kind, evidence string) bool {
	db := a.ssDB()
	if db == nil {
		return false
	}
	rows, err := db.QueryContext(ssOctx(ctx),
		`SELECT id FROM ss_alerts WHERE source='intrusion' AND kind=? AND ref_id=? AND status='open' LIMIT 1`, kind, evidence)
	if err != nil {
		return false
	}
	defer rows.Close()
	return rows.Next()
}

// loadIntrusionSettings reads paths, whitelist, enabled and intervalSec.
func (a *App) loadIntrusionSettings(ctx context.Context) (paths []string, wl IntrusionWhitelist, enabled bool, intervalSec int) {
	paths = append([]string{}, defaultIntrusionPaths...)
	var custom []string
	if a.kvGetJSON(ctx, "intrusion.paths", &custom) && len(custom) > 0 {
		clean := []string{}
		for _, p := range custom {
			p = normalizeNginxPath(strings.TrimSpace(p))
			if strings.HasPrefix(p, "/") {
				clean = append(clean, p)
			}
		}
		if len(clean) > 0 {
			paths = clean
		}
	}
	_ = a.kvGetJSON(ctx, "intrusion.whitelist", &wl)
	wl = normalizeWhitelist(wl)
	enabled = true
	if raw, err := a.kvGetString(ctx, "intrusion.enabled"); err == nil && strings.TrimSpace(raw) != "" {
		var b bool
		if json.Unmarshal([]byte(raw), &b) == nil {
			enabled = b
		}
	}
	if raw, err := a.kvGetString(ctx, "intrusion.intervalSec"); err == nil && strings.TrimSpace(raw) != "" {
		var n int
		if json.Unmarshal([]byte(raw), &n) == nil {
			intervalSec = n
		}
	}
	return
}

// loadIntrusionBaseline reads ss_integrity into a path→file map.
func (a *App) loadIntrusionBaseline(ctx context.Context) (map[string]IntrusionFile, int, error) {
	db := a.ssDB()
	if db == nil {
		return nil, 0, errDBNotReady
	}
	rows, err := db.QueryContext(ssOctx(ctx), `SELECT path, sha256, size, mode, mtime FROM ss_integrity`)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := map[string]IntrusionFile{}
	for rows.Next() {
		var f IntrusionFile
		if err := rows.Scan(&f.Path, &f.Sha256, &f.Size, &f.Mode, &f.Mtime); err != nil {
			return nil, 0, err
		}
		f.Exec = modeIsExec(f.Mode)
		f.SUID = strings.HasPrefix(f.Mode, "4") || strings.HasPrefix(f.Mode, "6") || strings.HasPrefix(f.Mode, "7")
		out[f.Path] = f
	}
	return out, len(out), rows.Err()
}

func modeIsExec(mode string) bool {
	if len(mode) < 3 {
		return false
	}
	last3 := mode[len(mode)-3:]
	for i := 0; i < 3; i++ {
		if last3[i] == '1' || last3[i] == '3' || last3[i] == '5' || last3[i] == '7' {
			return true
		}
	}
	return false
}

// saveIntrusionBaseline replaces ss_integrity with the current file map.
func (a *App) saveIntrusionBaseline(ctx context.Context, files map[string]IntrusionFile) error {
	db := a.ssDB()
	if db == nil {
		return errDBNotReady
	}
	tx, err := db.BeginTx(ssOctx(ctx), nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	ts := nowISO()
	if _, err := tx.ExecContext(ctx, `DELETE FROM ss_integrity`); err != nil {
		return err
	}
	paths := make([]string, 0, len(files))
	for p := range files {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	for _, p := range paths {
		f := files[p]
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO ss_integrity(id,path,sha256,size,mode,mtime,updated_at) VALUES(?,?,?,?,?,?,?)`,
			newID("fil"), f.Path, f.Sha256, f.Size, f.Mode, f.Mtime, ts); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// updateIntrusionBaseline applies added/modified/deleted changes to ss_integrity.
func (a *App) updateIntrusionBaseline(ctx context.Context, current map[string]IntrusionFile, changes []IntrusionFileChange) error {
	db := a.ssDB()
	if db == nil {
		return errDBNotReady
	}
	tx, err := db.BeginTx(ssOctx(ctx), nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	ts := nowISO()
	for _, ch := range changes {
		switch ch.Change {
		case "deleted":
			if _, err := tx.ExecContext(ctx, `DELETE FROM ss_integrity WHERE path=?`, ch.Path); err != nil {
				return err
			}
		case "added", "modified":
			f, ok := current[ch.Path]
			if !ok {
				continue
			}
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO ss_integrity(id,path,sha256,size,mode,mtime,updated_at) VALUES(?,?,?,?,?,?,?)
				 ON CONFLICT(path) DO UPDATE SET sha256=excluded.sha256, size=excluded.size, mode=excluded.mode, mtime=excluded.mtime, updated_at=excluded.updated_at`,
				newID("fil"), f.Path, f.Sha256, f.Size, f.Mode, f.Mtime, ts); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

/* ------------------------------ intrusion scan ------------------------------ */

// IntrusionScan performs one intrusion-defense inspection pass.
func (a *App) IntrusionScan(ctx context.Context, dryRun bool) (IntrusionScanResult, error) {
	ctx = ssOctx(ctx)
	started := time.Now()
	res := IntrusionScanResult{DryRun: dryRun, Events: []IntrusionEvent{}}
	paths, wl, _, _ := a.loadIntrusionSettings(ctx)
	sc := &intrusionCtxData{watchedPaths: paths, whitelist: wl, dryRun: dryRun, events: []IntrusionEvent{}}
	hostRoot := a.rootDir()

	// 1. File integrity.
	current := walkWatchedPaths(hostRoot, paths, 3, 3000, 5<<20)
	sc.stats.FilesScanned = len(current)
	baseline, baselineCount, err := a.loadIntrusionBaseline(ctx)
	if err != nil {
		return res, err
	}
	var baselineAt string
	_ = a.kvGetJSON(ctx, "intrusion.baselineAt", &baselineAt)
	var changes []IntrusionFileChange
	if baselineCount == 0 {
		sc.stats.BaselineCreated = true
		if !dryRun {
			if err := a.saveIntrusionBaseline(ctx, current); err != nil {
				return res, err
			}
			baselineAt = nowISO()
			if err := a.kvSetJSON(ctx, "intrusion.baselineAt", baselineAt); err != nil {
				return res, err
			}
		} else if baselineAt == "" {
			baselineAt = nowISO()
		}
	} else {
		allChanges := DiffIntrusionFiles(baseline, current, paths)
		for _, ch := range allChanges {
			if ch.Change == "deleted" {
				sc.stats.Deleted++
			} else if ch.Change == "added" {
				sc.stats.Added++
			} else {
				sc.stats.Modified++
			}
			if pathWhitelisted(ch.Path, wl.Paths) {
				sc.stats.Whitelisted++
				changes = append(changes, ch)
				continue
			}
			changes = append(changes, ch)
			switch ch.Change {
			case "added":
				a.intrEmit(ctx, sc, "file", ch.Severity, "新增文件："+ch.Path,
					fmt.Sprintf("%s（%s，%d 字节）", ch.Reason, ch.Path, ch.New.Size), ch.Path)
			case "modified":
				oldSha := clipRunes(ch.Old.Sha256, 12)
				newSha := clipRunes(ch.New.Sha256, 12)
				detail := fmt.Sprintf("%s：%s（sha256 %s → %s，权限 %s → %s）", ch.Reason, ch.Path, oldSha, newSha, ch.Old.Mode, ch.New.Mode)
				a.intrEmit(ctx, sc, "file", ch.Severity, "文件被修改："+ch.Path, detail, ch.Path)
			case "deleted":
				a.intrEmit(ctx, sc, "file", ch.Severity, "文件被删除："+ch.Path,
					fmt.Sprintf("%s（原 sha256 %s）", ch.Reason, clipRunes(ch.Old.Sha256, 12)), ch.Path)
			}
		}
		if !dryRun {
			if err := a.updateIntrusionBaseline(ctx, current, changes); err != nil {
				return res, err
			}
		}
	}

	// 2. Accounts (UID 0, empty password, new sudo members).
	passwdBytes, _ := a.readHostFile("/etc/passwd")
	shadowBytes, _ := a.readHostFile("/etc/shadow")
	groupBytes, _ := a.readHostFile("/etc/group")
	hasSudoBaseline := false
	var sudoBaseline []string
	if raw, kerr := a.kvGetString(ctx, "intrusion.sudo"); kerr == nil && strings.TrimSpace(raw) != "" {
		if json.Unmarshal([]byte(raw), &sudoBaseline) == nil {
			hasSudoBaseline = true
		}
	}
	accIssues, newSudo := CheckAccountAnomalies(string(passwdBytes), string(shadowBytes), string(groupBytes), sudoBaseline, hasSudoBaseline)
	for _, iss := range accIssues {
		sc.stats.Accounts++
		if pathWhitelisted(iss.Evidence, wl.Paths) || pathWhitelisted("/etc/"+strings.TrimPrefix(iss.Evidence, "/etc/"), wl.Paths) {
			sc.stats.Whitelisted++
			continue
		}
		a.intrEmit(ctx, sc, "account", iss.Severity, "账号异常："+iss.Detail, iss.Detail, iss.Evidence)
	}
	if !dryRun {
		members := ParseSudoGroupMembers(string(groupBytes))
		if len(groupBytes) > 0 && (!hasSudoBaseline || len(newSudo) > 0) {
			_ = a.kvSetJSON(ctx, "intrusion.sudo", members)
		}
	}

	// 3. SUID scan.
	suidNow := ScanSUID(hostRoot, DefaultSUIDDirs)
	sc.stats.SUID = len(suidNow)
	var suidBase []string
	suidHasBaseline := false
	if raw, kerr := a.kvGetString(ctx, "intrusion.suid"); kerr == nil && strings.TrimSpace(raw) != "" {
		if json.Unmarshal([]byte(raw), &suidBase) == nil {
			suidHasBaseline = true
		}
	}
	if suidHasBaseline {
		added, removed := diffStringSets(suidBase, suidNow)
		for _, p := range added {
			if pathWhitelisted(p, wl.Paths) {
				sc.stats.Whitelisted++
				continue
			}
			a.intrEmit(ctx, sc, "suid", "high", "新增 SUID 文件："+p, "发现新的 SUID 可执行文件："+p, p)
		}
		for _, p := range removed {
			a.intrEmit(ctx, sc, "suid", "low", "SUID 文件已移除："+p, "原有 SUID 文件不再存在："+p, p)
		}
	}
	if !dryRun && (!suidHasBaseline || len(suidNow) > 0) {
		if !suidHasBaseline || len(suidNow) > 0 || len(suidBase) > 0 {
			_ = a.kvSetJSON(ctx, "intrusion.suid", suidNow)
		}
	}

	// 4. Suspicious processes.
	if psRes := a.run(ctx, "ps", "-eo", "pid=,ppid=,user=,args="); strings.TrimSpace(psRes.Stdout) != "" {
		procs := ParseSuspiciousProcesses(psRes.Stdout, wl.Processes)
		for _, pf := range procs {
			sc.stats.Processes++
			evidence := fmt.Sprintf("pid=%d cmd=%s", pf.PID, clipRunes(pf.Cmd, 160))
			if pathWhitelisted(evidence, wl.Paths) {
				sc.stats.Whitelisted++
				continue
			}
			a.intrEmit(ctx, sc, "process", pf.Severity, "发现可疑进程："+clipRunes(pf.Cmd, 80),
				fmt.Sprintf("%s（PID %d，父进程 %d，用户 %s）", pf.Detail, pf.PID, pf.PPID, pf.User), evidence)
		}
	}

	// 5. Suspicious outbound network connections.
	if ssRes := a.run(ctx, "ss", "-tnp"); strings.TrimSpace(ssRes.Stdout) != "" {
		conns := ParseSuspiciousConnections(ssRes.Stdout, wl.IPs)
		for _, nf := range conns {
			sc.stats.Network++
			evidence := fmt.Sprintf("%s %s", nf.Peer, clipRunes(nf.Process, 100))
			a.intrEmit(ctx, sc, "network", nf.Severity, "可疑外联连接："+nf.Peer, nf.Detail, evidence)
		}
	}

	// 6. Persistence checks.
	persistenceEmit := func(sev, title, detail, evidence string) {
		if pathWhitelisted(evidence, wl.Paths) {
			sc.stats.Whitelisted++
			return
		}
		sc.stats.Persistence++
		a.intrEmit(ctx, sc, "persistence", sev, title, detail, evidence)
	}
	if st, serr := os.Stat(joinHostRoot(hostRoot, "/etc/ld.so.preload")); serr == nil && !st.IsDir() {
		persistenceEmit("high", "检测到 /etc/ld.so.preload", "存在 ld.so.preload 预加载配置，可能被用于劫持动态链接库", "/etc/ld.so.preload")
	}
	rcFiles := []string{"/root/.bashrc", "/root/.bash_profile", "/root/.profile", "/etc/profile", "/etc/bash.bashrc"}
	if entries, rerr := os.ReadDir(joinHostRoot(hostRoot, "/home")); rerr == nil {
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			rcFiles = append(rcFiles, "/home/"+e.Name()+"/.bashrc", "/home/"+e.Name()+"/.profile")
		}
	}
	for _, rc := range rcFiles {
		data, rerr := os.ReadFile(joinHostRoot(hostRoot, rc))
		if rerr != nil || len(data) > 1<<20 {
			continue
		}
		for _, hit := range SuspiciousBashrcLines(string(data)) {
			evidence := fmt.Sprintf("%s:%d", rc, hit.Line)
			persistenceEmit("high", "启动脚本存在可疑命令："+rc, fmt.Sprintf("第 %d 行：%s", hit.Line, hit.Content), evidence)
		}
	}
	if data, rerr := os.ReadFile(joinHostRoot(hostRoot, "/etc/rc.local")); rerr == nil && len(data) <= 1<<20 {
		for _, hit := range suspiciousRCLocalLines(string(data)) {
			evidence := fmt.Sprintf("/etc/rc.local:%d", hit.Line)
			persistenceEmit("high", "rc.local 存在可疑启动命令", fmt.Sprintf("第 %d 行：%s", hit.Line, hit.Content), evidence)
		}
	}

	// Persist scan metadata.
	if !dryRun {
		now := nowISO()
		_ = a.kvSetJSON(ctx, "intrusion.lastScanAt", now)
	}
	sc.stats.DurationMs = time.Since(started).Milliseconds()
	res.Events = sc.events
	res.Stats = sc.stats
	res.OK = true
	return res, nil
}

/* ------------------------------ event queries ------------------------------ */

func intrusionHandledFromStatus(status string) string {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "resolved", "acknowledged", "ack":
		return "resolved"
	case "ignored", "ignore":
		return "ignored"
	default:
		return "open"
	}
}

func scanIntrusionEvent(sc interface{ Scan(...any) error }) (IntrusionEvent, error) {
	var ev IntrusionEvent
	var status, refID, detail, kind, createdAt string
	if err := sc.Scan(&ev.ID, &kind, &ev.Severity, &ev.Title, &detail, &refID, &status, &createdAt); err != nil {
		return ev, err
	}
	ev.Kind = kind
	ev.Type = strings.TrimPrefix(kind, "intrusion.")
	ev.TS = createdAt
	ev.CreatedAt = createdAt
	ev.Detail = detail
	ev.Evidence = refID
	ev.Status = status
	ev.Handled = intrusionHandledFromStatus(status)
	return ev, nil
}

// listIntrusionEvents returns intrusion events filtered by type, severity and
// handled state with pagination.
func (a *App) listIntrusionEvents(ctx context.Context, typ, severity, handled string, page, pageSize int) ([]IntrusionEvent, int, error) {
	db := a.ssDB()
	if db == nil {
		return nil, 0, errDBNotReady
	}
	where := []string{"source='intrusion'", "kind LIKE 'intrusion.%'"}
	args := []any{}
	if typ = strings.TrimSpace(typ); typ != "" {
		typ = strings.TrimPrefix(typ, "intrusion.")
		where = append(where, "kind=?")
		args = append(args, "intrusion."+typ)
	}
	if severity = strings.ToLower(strings.TrimSpace(severity)); severity != "" && severity != "all" {
		where = append(where, "severity=?")
		args = append(args, severity)
	}
	switch strings.ToLower(strings.TrimSpace(handled)) {
	case "open":
		where = append(where, "status='open'")
	case "resolved":
		where = append(where, "status IN ('resolved','acknowledged')")
	case "ignored":
		where = append(where, "status='ignored'")
	}
	cond := strings.Join(where, " AND ")
	total := 0
	if rows, err := db.QueryContext(ssOctx(ctx), `SELECT COUNT(*) FROM ss_alerts WHERE `+cond, args...); err == nil {
		if rows.Next() {
			_ = rows.Scan(&total)
		}
		_ = rows.Close()
	}
	if page < 1 {
		page = 1
	}
	if pageSize < 1 {
		pageSize = 50
	}
	if pageSize > 200 {
		pageSize = 200
	}
	q := `SELECT id,kind,severity,title,detail,ref_id,status,created_at FROM ss_alerts WHERE ` + cond + ` ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
	qargs := append(append([]any{}, args...), pageSize, (page-1)*pageSize)
	rows, err := db.QueryContext(ssOctx(ctx), q, qargs...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	items := []IntrusionEvent{}
	for rows.Next() {
		if ev, err := scanIntrusionEvent(rows); err == nil {
			items = append(items, ev)
		}
	}
	return items, total, rows.Err()
}

// handleIntrusionEvent marks an intrusion event ignored or resolved.
func (a *App) handleIntrusionEvent(ctx context.Context, id, action string) (IntrusionEvent, error) {
	db := a.ssDB()
	if db == nil {
		return IntrusionEvent{}, errDBNotReady
	}
	var newStatus string
	switch strings.ToLower(strings.TrimSpace(action)) {
	case "ignore", "ignored":
		newStatus = "ignored"
	case "resolved", "resolve":
		newStatus = "resolved"
	default:
		return IntrusionEvent{}, errors.New("无效的处理动作（仅支持 ignore 或 resolved）")
	}
	rows, err := db.QueryContext(ssOctx(ctx), `SELECT id,kind,severity,title,detail,ref_id,status,created_at FROM ss_alerts WHERE id=? AND source='intrusion'`, id)
	if err != nil {
		return IntrusionEvent{}, err
	}
	var ev IntrusionEvent
	found := false
	if rows.Next() {
		ev, err = scanIntrusionEvent(rows)
		found = true
	}
	_ = rows.Close()
	if err != nil {
		return IntrusionEvent{}, err
	}
	if !found {
		return IntrusionEvent{}, os.ErrNotExist
	}
	ts := nowISO()
	if _, err := db.ExecContext(ssOctx(ctx), `UPDATE ss_alerts SET status=?, acknowledged_at=? WHERE id=? AND source='intrusion'`, newStatus, ts, id); err != nil {
		return IntrusionEvent{}, err
	}
	ev.Status = newStatus
	ev.Handled = intrusionHandledFromStatus(newStatus)
	return ev, nil
}

/* ------------------------------ background loop ------------------------------ */

// startIntrusionLoop starts the periodic intrusion scan described in contract
// §3.5 when ss_settings["intrusion.intervalSec"] >= 60 (default 0 = off). The
// loop stops when ctx is cancelled and respects intrusion.enabled and
// protection_enabled.
func (a *App) startIntrusionLoop(ctx context.Context) {
	if a == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	raw, err := a.kvGetString(ctx, "intrusion.intervalSec")
	if err != nil || strings.TrimSpace(raw) == "" {
		return
	}
	sec := 0
	if json.Unmarshal([]byte(raw), &sec) != nil || sec < 60 {
		return
	}
	go func() {
		ticker := time.NewTicker(time.Duration(sec) * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				_, _, enabled, _ := a.loadIntrusionSettings(ctx)
				if !enabled || !a.getBoolSetting(ctx, "protection_enabled", true) {
					continue
				}
				_, _ = a.IntrusionScan(ctx, false)
			}
		}
	}()
}

// validateIntrusionPaths normalizes and validates watched paths.
func validateIntrusionPaths(paths []string) ([]string, error) {
	out := []string{}
	seen := map[string]bool{}
	for _, raw := range paths {
		p := strings.TrimSpace(raw)
		if p == "" {
			continue
		}
		if strings.ContainsAny(p, "\n\r\x00") || strings.Contains(p, "..") || !strings.HasPrefix(p, "/") {
			return nil, fmt.Errorf("监听路径不合法：%s", raw)
		}
		p = normalizeNginxPath(p)
		if !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	if len(out) == 0 {
		return nil, errors.New("至少需要一个监听路径")
	}
	if len(out) > 50 {
		return nil, errors.New("监听路径过多（上限 50 个）")
	}
	return out, nil
}

// sha256OfString is a small helper used by tests/tools.
func sha256OfString(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}
