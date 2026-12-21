package servershield

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

/* ------------------------------ fake SSH service state ------------------------------ */

// sshFakeState is the simulated SSH service state for fake mode, held on App via the
// package-level map so no App fields need to be added by other workers.
type sshFakeState struct {
	Active  bool
	Enabled bool
	Name    string
	Version string
}

var (
	sshFakeMu     sync.Mutex
	sshFakeStates = map[*App]*sshFakeState{}
)

func (a *App) fakeSSHState() sshFakeState {
	sshFakeMu.Lock()
	defer sshFakeMu.Unlock()
	st, ok := sshFakeStates[a]
	if !ok {
		st = &sshFakeState{Active: true, Enabled: true, Name: "ssh"}
		sshFakeStates[a] = st
	}
	return *st
}

func (a *App) setFakeSSHAction(action string) {
	sshFakeMu.Lock()
	defer sshFakeMu.Unlock()
	st, ok := sshFakeStates[a]
	if !ok {
		st = &sshFakeState{Active: true, Enabled: true, Name: "ssh"}
		sshFakeStates[a] = st
	}
	switch action {
	case "start", "restart":
		st.Active = true
		st.Enabled = true
	case "stop":
		st.Active = false
	case "reload":
		st.Active = true
	}
}

// resetFakeSSHState is used by tests to clear fake service state for an App.
func resetFakeSSHState(a *App) {
	sshFakeMu.Lock()
	defer sshFakeMu.Unlock()
	delete(sshFakeStates, a)
}

/* ------------------------------ block / release ------------------------------ */

// blockEntry mirrors a row of ss_blocklist.
type blockEntry struct {
	ID         string `json:"id"`
	IP         string `json:"ip"`
	Reason     string `json:"reason"`
	Source     string `json:"source"`
	Permanent  bool   `json:"permanent"`
	ExpiresAt  string `json:"expiresAt"`
	CreatedAt  string `json:"createdAt"`
	ReleasedAt string `json:"releasedAt"`
	Active     bool   `json:"active"`
}

// hostOwnIPs returns the host's non-loopback IP addresses (to refuse self-blocking).
func hostOwnIPs() map[string]bool {
	out := map[string]bool{}
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return out
	}
	for _, a := range addrs {
		if ipn, ok := a.(*net.IPNet); ok {
			if ipn.IP != nil {
				out[ipn.IP.String()] = true
			}
		}
	}
	return out
}

// validateBlockIP validates an IP for blocking. Returns a user-facing error message.
func validateBlockIP(ip string) (string, error) {
	ip = strings.TrimSpace(ip)
	if ip == "" {
		return "", errors.New("请提供要封禁的 IP 地址")
	}
	parsed := net.ParseIP(ip)
	if parsed == nil {
		return "", errors.New("IP 地址格式无效")
	}
	norm := parsed.String()
	if parsed.IsLoopback() || parsed.IsUnspecified() {
		return "", errors.New("不能封禁本机或回环地址")
	}
	if hostOwnIPs()[norm] {
		return "", errors.New("不能封禁本机或回环地址")
	}
	return norm, nil
}

func (a *App) handleSSHBlock(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		IP        string `json:"ip"`
		Permanent bool   `json:"permanent"`
		Minutes   int    `json:"minutes"`
		Reason    string `json:"reason"`
		DryRun    bool   `json:"dryRun"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	ip, err := validateBlockIP(req.IP)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if !req.Permanent && req.Minutes <= 0 {
		req.Minutes = 60
	}
	if req.Minutes > 365*24*60 {
		req.Minutes = 365 * 24 * 60
	}
	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		reason = "SSH 手动封禁"
	}
	if len(reason) > 200 {
		reason = reason[:200]
	}
	// Already active?
	if existing, err := a.findActiveBlock(ctx, ip); err == nil && existing != nil {
		writeErr(w, http.StatusConflict, "该 IP 已在封禁列表中")
		return
	}
	now := time.Now().UTC()
	createdAt := now.Format("2006-01-02T15:04:05.000Z")
	expiresAt := ""
	if !req.Permanent {
		expiresAt = now.Add(time.Duration(req.Minutes) * time.Minute).Format("2006-01-02T15:04:05.000Z")
	}
	entry := blockEntry{
		ID: newID("blk"), IP: ip, Reason: reason, Source: "ssh",
		Permanent: req.Permanent, ExpiresAt: expiresAt, CreatedAt: createdAt,
		Active: true,
	}
	if req.DryRun {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "dryRun": true, "entry": entry})
		return
	}
	if a.db == nil {
		writeErr(w, http.StatusServiceUnavailable, "数据库未初始化")
		return
	}
	_, derr := a.db.ExecContext(ctx,
		`INSERT INTO ss_blocklist(id, ip, reason, source, permanent, expires_at, created_at, released_at)
		 VALUES(?, ?, ?, ?, ?, ?, ?, '')`,
		entry.ID, entry.IP, entry.Reason, entry.Source, boolToInt(entry.Permanent), entry.ExpiresAt, entry.CreatedAt)
	if derr != nil {
		writeErr(w, http.StatusInternalServerError, "写入封禁记录失败: "+derr.Error())
		return
	}
	if ferr := a.firewallBlockIP(ctx, ip, req.Permanent, req.Minutes, reason, "ssh"); ferr != nil {
		// Roll back the DB row: firewall blocking failed.
		_, _ = a.db.ExecContext(ctx, `DELETE FROM ss_blocklist WHERE id = ?`, entry.ID)
		writeErr(w, http.StatusBadGateway, "防火墙封禁失败: "+ferr.Error())
		return
	}
	a.alert(ctx, "ssh_block", "medium", "封禁 IP "+ip, "已通过 SSH 管理封禁 IP "+ip+"，原因："+reason, "ssh", ip)
	a.audit("shield-ssh", "封禁 IP："+ip, "", "", map[string]any{
		"ip": ip, "permanent": req.Permanent, "minutes": req.Minutes, "reason": reason,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "entry": entry})
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func (a *App) findActiveBlock(ctx context.Context, ip string) (*blockEntry, error) {
	if a.db == nil {
		return nil, nil
	}
	rows, err := a.db.QueryContext(ctx,
		`SELECT id, ip, reason, source, permanent, expires_at, created_at, released_at
		 FROM ss_blocklist WHERE ip = ? AND released_at = '' ORDER BY created_at DESC LIMIT 1`, ip)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	if !rows.Next() {
		return nil, nil
	}
	var e blockEntry
	var perm int
	if err := rows.Scan(&e.ID, &e.IP, &e.Reason, &e.Source, &perm, &e.ExpiresAt, &e.CreatedAt, &e.ReleasedAt); err != nil {
		return nil, err
	}
	e.Permanent = perm != 0
	e.Active = e.ReleasedAt == "" && (e.Permanent || e.ExpiresAt == "" || e.ExpiresAt > nowISO())
	return &e, nil
}

func (a *App) handleSSHBlockRelease(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		IP     string `json:"ip"`
		DryRun bool   `json:"dryRun"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	ip := strings.TrimSpace(req.IP)
	if parsed := net.ParseIP(ip); parsed != nil {
		ip = parsed.String()
	}
	if ip == "" {
		writeErr(w, http.StatusBadRequest, "请提供要解封的 IP 地址")
		return
	}
	if req.DryRun {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "dryRun": true, "ip": ip})
		return
	}
	if a.db == nil {
		writeErr(w, http.StatusServiceUnavailable, "数据库未初始化")
		return
	}
	releasedAt := nowISO()
	res, derr := a.db.ExecContext(ctx,
		`UPDATE ss_blocklist SET released_at = ? WHERE ip = ? AND released_at = ''`, releasedAt, ip)
	if derr != nil {
		writeErr(w, http.StatusInternalServerError, "更新封禁记录失败: "+derr.Error())
		return
	}
	affected, _ := res.RowsAffected()
	if affected == 0 {
		// Still attempt firewall unblock in case fail2ban had a ban without a DB row.
		_ = a.firewallUnblockIP(ctx, ip)
		writeErr(w, http.StatusNotFound, "未找到该 IP 的有效封禁记录")
		return
	}
	if ferr := a.firewallUnblockIP(ctx, ip); ferr != nil {
		// Keep released_at set? Contract says sync unblock; report error so user can retry.
		_, _ = a.db.ExecContext(ctx, `UPDATE ss_blocklist SET released_at = '' WHERE ip = ? AND released_at = ?`, ip, releasedAt)
		writeErr(w, http.StatusBadGateway, "防火墙解封失败: "+ferr.Error())
		return
	}
	a.audit("shield-ssh", "解封 IP："+ip, "", "", map[string]any{"ip": ip})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "ip": ip, "releasedAt": releasedAt})
}

func (a *App) handleSSHBlocksList(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	items := []blockEntry{}
	if a.db == nil {
		writeJSON(w, http.StatusOK, map[string]any{"items": items, "total": 0})
		return
	}
	status := r.URL.Query().Get("status") // active|released|all
	rows, err := a.db.QueryContext(ctx,
		`SELECT id, ip, reason, source, permanent, expires_at, created_at, released_at
		 FROM ss_blocklist ORDER BY created_at DESC LIMIT 1000`)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取封禁列表失败: "+err.Error())
		return
	}
	defer rows.Close()
	now := nowISO()
	for rows.Next() {
		var e blockEntry
		var perm int
		if err := rows.Scan(&e.ID, &e.IP, &e.Reason, &e.Source, &perm, &e.ExpiresAt, &e.CreatedAt, &e.ReleasedAt); err != nil {
			continue
		}
		e.Permanent = perm != 0
		e.Active = e.ReleasedAt == "" && (e.Permanent || e.ExpiresAt == "" || e.ExpiresAt > now)
		if status == "active" && !e.Active {
			continue
		}
		if status == "released" && e.Active {
			continue
		}
		items = append(items, e)
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
}

/* ------------------------------ kick ------------------------------ */

// sshdSessionLine is a parsed `ps -eo pid,user,tty,cmd` sshd session entry.
type sshdSessionLine struct {
	PID  int    `json:"pid"`
	User string `json:"user"`
	TTY  string `json:"tty"`
	Cmd  string `json:"cmd"`
	IP   string `json:"ip,omitempty"`
}

// parseSSHDSessions extracts sshd session processes from `ps -eo pid,user,tty,cmd`
// output. Only privileged sshd children spawned for network connections ("sshd: user@pts/0"
// / "sshd: user [priv]" / "sshd: unknown [net]") are included; the listener and the
// current panel's own ancestors are excluded.
func parseSSHDSessions(psOut string) []sshdSessionLine {
	out := []sshdSessionLine{}
	for _, line := range strings.Split(strings.ReplaceAll(psOut, "\r\n", "\n"), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 5 {
			continue
		}
		pid, err := strconv.Atoi(fields[0])
		if err != nil || pid <= 1 {
			continue
		}
		user, tty := fields[1], fields[2]
		cmd := strings.Join(fields[3:], " ")
		if !strings.Contains(cmd, "sshd") {
			continue
		}
		// Must look like an sshd session child, not the listener daemon.
		lower := strings.ToLower(cmd)
		isSession := strings.Contains(lower, "sshd:") || strings.Contains(lower, "sshd-session:")
		if !isSession {
			continue
		}
		// Exclude the listener daemon ("sshd: /usr/sbin/sshd -D [listener]").
		if strings.Contains(lower, "[listener]") || strings.Contains(lower, "sshd -d") {
			continue
		}
		out = append(out, sshdSessionLine{PID: pid, User: user, TTY: tty, Cmd: cmd})
	}
	return out
}

// parseSSHPIDsFromSS parses `ss -tnp state established '( sport = :22 or sport = :2222 )'`
// output mapping pid -> remote IP (optional detail).
func parseSSHPIDsFromSS(ssOut string) map[int]string {
	out := map[int]string{}
	for _, line := range strings.Split(strings.ReplaceAll(ssOut, "\r\n", "\n"), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 5 {
			continue
		}
		// Peer address is fields[4]; pid=NNN in users:(...).
		peer := fields[4]
		ip := peer
		if idx := strings.LastIndex(peer, ":"); idx > 0 {
			ip = strings.Trim(peer[:idx], "[]")
		}
		for i := 5; i < len(fields); i++ {
			if p := strings.Index(fields[i], "pid="); p >= 0 {
				rest := fields[i][p+4:]
				end := 0
				for end < len(rest) && rest[end] >= '0' && rest[end] <= '9' {
					end++
				}
				if pid, err := strconv.Atoi(rest[:end]); err == nil && pid > 1 {
					out[pid] = ip
				}
			}
		}
	}
	return out
}

// ownProcessTree returns the current PID and its ancestors (never to be killed).
func ownProcessTree() map[int]bool {
	out := map[int]bool{os.Getpid(): true}
	pid := os.Getpid()
	for i := 0; i < 64; i++ {
		data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
		if err != nil {
			break
		}
		s := string(data)
		// comm may contain spaces; ppid is the field after the last ')'.
		idx := strings.LastIndex(s, ")")
		if idx < 0 {
			break
		}
		rest := strings.Fields(s[idx+1:])
		if len(rest) < 2 {
			break
		}
		ppid, err := strconv.Atoi(rest[1])
		if err != nil || ppid <= 1 || out[ppid] {
			break
		}
		out[ppid] = true
		pid = ppid
	}
	return out
}

// sshKickSessions returns active sshd session processes (fake mode: empty unless fake
// sessions were registered).
func (a *App) sshKickSessions(ctx context.Context) []sshdSessionLine {
	if a.isFake() {
		return []sshdSessionLine{}
	}
	res := a.run(ctx, "ps", "-eo", "pid,user,tty,cmd")
	if res.Err != "" || res.ExitCode != 0 {
		return []sshdSessionLine{}
	}
	sessions := parseSSHDSessions(res.Stdout)
	// Attach remote IPs from `ss -tnp` when available.
	if ss := a.run(ctx, "ss", "-tnp"); ss.ExitCode == 0 && ss.Err == "" {
		pids := parseSSHPIDsFromSS(ss.Stdout)
		for i := range sessions {
			if ip, ok := pids[sessions[i].PID]; ok {
				sessions[i].IP = ip
			}
		}
	}
	return sessions
}

func (a *App) handleSSHSessionsGet(w http.ResponseWriter, r *http.Request) {
	items := a.sshKickSessions(r.Context())
	if items == nil {
		items = []sshdSessionLine{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
}

func (a *App) handleSSHKick(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		User    string `json:"user"`
		IP      string `json:"ip"`
		PID     int    `json:"pid"`
		Confirm bool   `json:"confirm"`
		DryRun  bool   `json:"dryRun"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if !req.Confirm {
		writeErr(w, http.StatusBadRequest, "踢下线将终止该 SSH 会话，请传 confirm:true 确认")
		return
	}
	if req.PID <= 1 {
		writeErr(w, http.StatusBadRequest, "必须提供有效的 pid（>1）")
		return
	}
	if ownProcessTree()[req.PID] {
		writeErr(w, http.StatusForbidden, "不能踢出当前面板所在的会话进程")
		return
	}
	// If the session list can be queried (real mode), ensure the PID is a live sshd
	// session process; in fake mode only guard against PID 1 and invalid values.
	if !a.isFake() {
		found := false
		for _, s := range a.sshKickSessions(ctx) {
			if s.PID == req.PID {
				found = true
				break
			}
		}
		if !found {
			writeErr(w, http.StatusBadRequest, "目标进程不是活动的 sshd 会话")
			return
		}
	}
	// Verify the target process is an sshd session.
	verifyCmd := func() (string, string, error) {
		if a.isFake() {
			return "", "", nil
		}
		res := a.run(ctx, "ps", "-o", "user=,cmd=", "-p", strconv.Itoa(req.PID))
		if res.Err != "" || res.ExitCode != 0 || strings.TrimSpace(res.Stdout) == "" {
			return "", "", errors.New("目标进程不存在")
		}
		line := strings.TrimSpace(res.Stdout)
		fields := strings.Fields(line)
		if len(fields) < 2 {
			return "", "", errors.New("无法识别目标进程")
		}
		user := fields[0]
		cmd := strings.Join(fields[1:], " ")
		lower := strings.ToLower(cmd)
		if !strings.Contains(lower, "sshd") {
			return "", "", errors.New("目标进程不是 sshd 会话")
		}
		if !strings.Contains(lower, "sshd:") && !strings.Contains(lower, "sshd-session:") {
			return "", "", errors.New("目标进程不是 sshd 会话进程")
		}
		return user, cmd, nil
	}
	user, cmd, verr := verifyCmd()
	if verr != nil {
		writeErr(w, http.StatusBadRequest, verr.Error())
		return
	}
	if req.DryRun {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "dryRun": true, "pid": req.PID, "user": user, "cmd": cmd})
		return
	}
	if a.isFake() {
		a.audit("shield-ssh", "踢下线 SSH 会话：pid "+strconv.Itoa(req.PID), "", "", map[string]any{
			"pid": req.PID, "user": user, "ip": req.IP, "cmd": cmd,
		})
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "pid": req.PID, "user": user})
		return
	}
	res := a.run(ctx, "kill", "-TERM", strconv.Itoa(req.PID))
	if res.Err != "" || res.ExitCode != 0 {
		writeErr(w, http.StatusInternalServerError, "结束会话失败: "+firstNonEmpty(res.Stderr, res.Err))
		return
	}
	a.audit("shield-ssh", "踢下线 SSH 会话：pid "+strconv.Itoa(req.PID), "", "", map[string]any{
		"pid": req.PID, "user": user, "ip": req.IP, "cmd": cmd,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "pid": req.PID, "user": user})
}
