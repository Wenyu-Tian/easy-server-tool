package servershield

import (
	"context"
	"net/http"
	"regexp"
	"strconv"
	"strings"
)

// sshServiceInfo is the GET /ssh/service response.
type sshServiceInfo struct {
	Available   bool   `json:"available"`
	Active      bool   `json:"active"`
	Enabled     bool   `json:"enabled"`
	ServiceName string `json:"serviceName"`
	Version     string `json:"version"`
	Port        int    `json:"port"`
	Listening   []int  `json:"listening"`
	Note        string `json:"note,omitempty"`
}

// detectSSHServiceName returns "ssh" or "sshd" based on systemctl state.
func (a *App) detectSSHServiceName(ctx context.Context) string {
	if !a.isFake() {
		if r := a.run(ctx, "systemctl", "is-active", "sshd"); r.ExitCode == 0 && strings.TrimSpace(r.Stdout) == "active" {
			return "sshd"
		}
		if r := a.run(ctx, "systemctl", "is-active", "ssh"); r.ExitCode == 0 && strings.TrimSpace(r.Stdout) == "active" {
			return "ssh"
		}
		if r := a.run(ctx, "systemctl", "is-enabled", "sshd"); r.ExitCode == 0 && strings.TrimSpace(r.Stdout) != "" {
			return "sshd"
		}
		if r := a.run(ctx, "systemctl", "is-enabled", "ssh"); r.ExitCode == 0 && strings.TrimSpace(r.Stdout) != "" {
			return "ssh"
		}
	}
	// Portable fallback: unit file presence.
	if _, err := a.readHostFile("/etc/systemd/system/sshd.service"); err == nil {
		return "sshd"
	}
	if _, err := a.readHostFile("/usr/lib/systemd/system/sshd.service"); err == nil {
		return "sshd"
	}
	return "ssh"
}

var sshVersionRe = regexp.MustCompile(`OpenSSH[_:\s]+([^,\s]+)(?:\s+([^,]+?))?(?:,\s*([^\n]+))?$`)

// parseSSHVersion extracts the OpenSSH version from `ssh -V` / `sshd -V` output,
// e.g. "OpenSSH_8.9p1 Ubuntu-3ubuntu0.6, OpenSSL 3.0.2 15 Mar 2022" or
// "OpenSSH_7.4p1, OpenSSL 1.0.2k-fips  26 Jan 2017".
func parseSSHVersion(out string) string {
	m := sshVersionRe.FindStringSubmatch(strings.TrimSpace(out))
	if m == nil {
		return ""
	}
	v := "OpenSSH " + strings.TrimSpace(m[1])
	if m[2] != "" {
		v += " " + strings.TrimSpace(m[2])
	}
	if m[3] != "" {
		v += " " + strings.TrimSpace(m[3])
	}
	return v
}

// sshListenPortsFromSS parses `ss -ltnp` output and returns listening ports whose
// process name contains sshd (or all ports matching configured ssh ports).
func sshListenPortsFromSS(ssOut string, sshPorts []int) []int {
	configured := map[int]bool{}
	for _, p := range sshPorts {
		configured[p] = true
	}
	out := []int{}
	for _, line := range strings.Split(strings.ReplaceAll(ssOut, "\r\n", "\n"), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 5 || fields[0] != "LISTEN" {
			continue
		}
		local := fields[3]
		idx := strings.LastIndex(local, ":")
		if idx < 0 {
			continue
		}
		port, err := strconv.Atoi(local[idx+1:])
		if err != nil || port <= 0 {
			continue
		}
		procMatch := strings.Contains(line, "sshd")
		if procMatch || configured[port] {
			out = appendUniqueInt(out, port)
		}
	}
	return out
}

// sshServiceStatus gathers current SSH service state.
func (a *App) sshServiceStatus(ctx context.Context) sshServiceInfo {
	info := sshServiceInfo{ServiceName: "ssh", Listening: []int{}}
	ports := a.sshPortsFromConfig(ctx)
	info.Port = ports[0]
	for _, p := range ports[1:] {
		_ = p
	}
	if a.isFake() {
		st := a.fakeSSHState()
		info.Available = true
		info.Active = st.Active
		info.Enabled = st.Enabled
		info.ServiceName = st.Name
		if info.ServiceName == "" {
			info.ServiceName = "ssh"
		}
		if info.Active {
			info.Listening = append([]int{}, ports...)
		}
		info.Version = st.Version
		if info.Version == "" {
			info.Version = "OpenSSH_8.9p1 Ubuntu-3ubuntu0.6"
		}
		return info
	}
	svc := a.detectSSHServiceName(ctx)
	info.ServiceName = svc
	act := a.run(ctx, "systemctl", "is-active", svc)
	info.Active = strings.TrimSpace(act.Stdout) == "active" || (act.ExitCode == 0 && act.Err == "")
	en := a.run(ctx, "systemctl", "is-enabled", svc)
	enOut := strings.TrimSpace(en.Stdout)
	info.Enabled = enOut == "enabled" || enOut == "enabled-runtime" || enOut == "static"
	// Availability: unit exists or sshd binary present.
	avail := enOut != "" && enOut != "not-found"
	if !avail {
		if res := a.run(ctx, "which", "sshd"); res.ExitCode == 0 && strings.TrimSpace(res.Stdout) != "" {
			avail = true
		}
	}
	if !avail {
		if r := a.run(ctx, "systemctl", "list-unit-files", svc+".service", "--no-legend"); r.ExitCode == 0 && strings.TrimSpace(r.Stdout) != "" {
			avail = true
		}
	}
	info.Available = avail
	// Version from ssh -V (prints to stderr) or sshd -V.
	if r := a.run(ctx, "ssh", "-V"); strings.TrimSpace(r.Stderr+r.Stdout) != "" {
		info.Version = parseSSHVersion(r.Stderr + r.Stdout)
	}
	if info.Version == "" {
		if r := a.run(ctx, "sshd", "-V"); strings.TrimSpace(r.Stderr+r.Stdout) != "" {
			info.Version = parseSSHVersion(r.Stderr + r.Stdout)
		}
	}
	// Listening ports from ss -ltnp, intersect/fallback to config ports.
	if r := a.run(ctx, "ss", "-ltnp"); r.ExitCode == 0 && r.Err == "" && strings.TrimSpace(r.Stdout) != "" {
		info.Listening = sshListenPortsFromSS(r.Stdout, ports)
	}
	if len(info.Listening) == 0 && info.Active {
		info.Listening = append([]int{}, ports...)
	}
	return info
}

func (a *App) handleSSHServiceGet(w http.ResponseWriter, r *http.Request) {
	info := a.sshServiceStatus(r.Context())
	writeJSON(w, http.StatusOK, info)
}

func (a *App) handleSSHServicePost(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		Action  string `json:"action"`
		Confirm bool   `json:"confirm"`
		DryRun  bool   `json:"dryRun"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	action := strings.ToLower(strings.TrimSpace(req.Action))
	switch action {
	case "start", "stop", "restart", "reload":
	default:
		writeErr(w, http.StatusBadRequest, "action 必须为 start|stop|restart|reload")
		return
	}
	if (action == "stop" || action == "restart") && !req.Confirm {
		if action == "stop" {
			writeErr(w, http.StatusBadRequest, "停止 SSH 服务将导致无法远程连接，请确认")
		} else {
			writeErr(w, http.StatusBadRequest, "重启 SSH 服务可能中断当前远程连接，请确认")
		}
		return
	}
	if req.DryRun {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "dryRun": true, "action": action, "active": a.sshServiceStatus(ctx).Active})
		return
	}
	info := a.sshServiceStatus(ctx)
	if !a.isFake() && !info.Available {
		writeErr(w, http.StatusServiceUnavailable, "未检测到 SSH 服务")
		return
	}
	if a.isFake() {
		a.setFakeSSHAction(action)
		a.audit("shield-ssh", "SSH 服务操作："+action, "", "", map[string]any{"action": action})
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "active": a.fakeSSHState().Active, "action": action})
		return
	}
	res := a.run(ctx, "systemctl", action, info.ServiceName)
	if res.Err != "" || res.ExitCode != 0 {
		// Some hosts use the alternate unit name.
		alt := "ssh"
		if info.ServiceName == "ssh" {
			alt = "sshd"
		}
		res2 := a.run(ctx, "systemctl", action, alt)
		if res2.Err != "" || res2.ExitCode != 0 {
			msg := firstNonEmpty(res.Stderr, res.Err, res2.Stderr, res2.Err, "systemctl 执行失败")
			writeErr(w, http.StatusInternalServerError, "SSH 服务 "+action+" 失败: "+msg)
			return
		}
	}
	a.audit("shield-ssh", "SSH 服务操作："+action, "", "", map[string]any{"action": action, "service": info.ServiceName})
	after := a.sshServiceStatus(ctx)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "active": after.Active, "action": action})
}
