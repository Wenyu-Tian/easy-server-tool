package servershield

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
)

// registerIntrusion registers the 入侵防御 endpoints.
func (a *App) registerIntrusion(mux *http.ServeMux) {
	mux.HandleFunc("GET /intrusion/status", a.handleIntrusionStatus)
	mux.HandleFunc("POST /intrusion/scan", a.handleIntrusionScan)
	mux.HandleFunc("POST /intrusion/run", a.handleIntrusionScan)
	mux.HandleFunc("GET /intrusion/events", a.handleIntrusionEvents)
	mux.HandleFunc("POST /intrusion/events/{id}/handle", a.handleIntrusionEventHandle)
	mux.HandleFunc("POST /intrusion/respond", a.handleIntrusionRespond)
	mux.HandleFunc("GET /intrusion/whitelist", a.handleIntrusionWhitelistGet)
	mux.HandleFunc("POST /intrusion/whitelist", a.handleIntrusionWhitelistAdd)
	mux.HandleFunc("DELETE /intrusion/whitelist", a.handleIntrusionWhitelistDelete)
	mux.HandleFunc("GET /intrusion/settings", a.handleIntrusionSettingsGet)
	mux.HandleFunc("POST /intrusion/settings", a.handleIntrusionSettingsPut)
	mux.HandleFunc("PUT /intrusion/settings", a.handleIntrusionSettingsPut)
}

func (a *App) handleIntrusionStatus(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	paths, wl, enabled, intervalSec := a.loadIntrusionSettings(ctx)
	lastScanAt, baselineAt := "", ""
	_ = a.kvGetJSON(ctx, "intrusion.lastScanAt", &lastScanAt)
	_ = a.kvGetJSON(ctx, "intrusion.baselineAt", &baselineAt)
	events, _, err := a.listIntrusionEvents(ctx, "", "", "", 1, 50)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取入侵事件失败："+err.Error())
		return
	}
	openCount := 0
	for _, ev := range events {
		if ev.Handled == "open" {
			openCount++
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"enabled":       enabled,
		"lastScanAt":    lastScanAt,
		"baselineAt":    baselineAt,
		"watchedPaths":  paths,
		"events":        events,
		"total":         len(events),
		"openEvents":    openCount,
		"intervalSec":   intervalSec,
		"whitelist":     wl,
		"filesBaseline": a.queryInt(ctx, `SELECT COUNT(*) FROM ss_integrity`),
	})
}

func (a *App) handleIntrusionScan(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		DryRun bool `json:"dryRun"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	res, err := a.IntrusionScan(ctx, req.DryRun)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "入侵巡检失败："+err.Error())
		return
	}
	if !req.DryRun {
		a.audit("shield-intrusion", fmt.Sprintf("入侵防御巡检：扫描 %d 个文件，新增 %d、修改 %d、删除 %d，产生 %d 条事件",
			res.Stats.FilesScanned, res.Stats.Added, res.Stats.Modified, res.Stats.Deleted, len(res.Events)), "", "", map[string]any{
			"action": "scan", "stats": res.Stats, "events": len(res.Events),
		})
	}
	writeJSON(w, http.StatusOK, res)
}

func (a *App) handleIntrusionEvents(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	q := r.URL.Query()
	page, _ := strconv.Atoi(q.Get("page"))
	pageSize, _ := strconv.Atoi(q.Get("pageSize"))
	if page < 1 {
		page = 1
	}
	if pageSize < 1 {
		pageSize = 50
	}
	if pageSize > 200 {
		pageSize = 200
	}
	items, total, err := a.listIntrusionEvents(ctx, q.Get("type"), q.Get("severity"), q.Get("handled"), page, pageSize)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取入侵事件失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items": items, "total": total, "page": page, "pageSize": pageSize,
	})
}

func (a *App) handleIntrusionEventHandle(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, "缺少事件 ID")
		return
	}
	var req struct {
		Action string `json:"action"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	ev, err := a.handleIntrusionEvent(ctx, id, req.Action)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, http.StatusNotFound, "事件不存在")
			return
		}
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	a.audit("shield-intrusion", fmt.Sprintf("处理入侵事件 %s：%s", ev.ID, ev.Handled), "", "", map[string]any{
		"action": "handle", "eventId": ev.ID, "handled": ev.Handled, "type": ev.Type,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "event": ev})
}

func (a *App) handleIntrusionRespond(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		Type    string `json:"type"`
		IP      string `json:"ip"`
		PID     int    `json:"pid"`
		Confirm bool   `json:"confirm"`
		DryRun  bool   `json:"dryRun"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	switch strings.ToLower(strings.TrimSpace(req.Type)) {
	case "block_ip":
		ipStr := strings.TrimSpace(req.IP)
		ip := net.ParseIP(ipStr)
		if ip == nil {
			writeErr(w, http.StatusBadRequest, "无效的 IP 地址")
			return
		}
		if ip.IsLoopback() || ip.IsUnspecified() || ip.IsMulticast() {
			writeErr(w, http.StatusBadRequest, "禁止封禁回环、未指定或组播地址")
			return
		}
		if req.DryRun {
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "dryRun": true, "type": "block_ip", "ip": ip.String(), "minutes": 60})
			return
		}
		if err := a.firewallBlockIP(ctx, ip.String(), false, 60, "入侵防御手工封禁", "intrusion"); err != nil {
			writeErr(w, http.StatusInternalServerError, "封禁 IP 失败："+err.Error())
			return
		}
		a.audit("shield-intrusion", fmt.Sprintf("入侵防御封禁 IP：%s（60 分钟）", ip.String()), "", "", map[string]any{
			"action": "block_ip", "ip": ip.String(), "minutes": 60,
		})
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": true, "type": "block_ip", "ip": ip.String(), "minutes": 60,
			"message": "已封禁 IP " + ip.String() + "（60 分钟）",
		})
	case "kill_process":
		if !req.Confirm {
			writeErr(w, http.StatusBadRequest, "结束进程需要确认（confirm:true）")
			return
		}
		pid := req.PID
		if pid <= 1 {
			writeErr(w, http.StatusBadRequest, "拒绝结束 PID 1 或无效进程")
			return
		}
		if pid == os.Getpid() {
			writeErr(w, http.StatusForbidden, "拒绝结束当前面板进程")
			return
		}
		res := a.run(ctx, "ps", "-o", "user=,args=", "-p", strconv.Itoa(pid))
		line := strings.TrimSpace(res.Stdout)
		if !res.OK() || line == "" {
			writeErr(w, http.StatusNotFound, "进程不存在")
			return
		}
		line = strings.TrimSpace(strings.SplitN(line, "\n", 2)[0])
		fields := strings.Fields(line)
		if len(fields) < 2 {
			writeErr(w, http.StatusNotFound, "进程不存在")
			return
		}
		user := strings.TrimSuffix(fields[0], "+")
		cmd := strings.TrimSpace(strings.TrimPrefix(line, fields[0]))
		if !killAllowedUsers[user] {
			writeErr(w, http.StatusForbidden, "仅允许结束 www-data/nginx/apache/nobody 等 Web 服务用户的进程")
			return
		}
		rule, _ := SuspiciousProcessCmd(cmd)
		if rule == "" && !procWebShellChildRe.MatchString(strings.ToLower(baseOfCmd(cmd))) {
			writeErr(w, http.StatusBadRequest, "该进程未命中可疑特征，拒绝结束")
			return
		}
		if req.DryRun {
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "dryRun": true, "type": "kill_process", "pid": pid, "user": user, "cmd": clipRunes(cmd, 200)})
			return
		}
		kres := a.run(ctx, "kill", "-TERM", strconv.Itoa(pid))
		if !kres.OK() {
			detail := strings.TrimSpace(kres.Stderr)
			if detail == "" {
				detail = strings.TrimSpace(kres.Err)
			}
			writeErr(w, http.StatusInternalServerError, "结束进程失败："+detail)
			return
		}
		a.audit("shield-intrusion", fmt.Sprintf("入侵防御结束可疑进程：PID %d（用户 %s）", pid, user), "", "", map[string]any{
			"action": "kill_process", "pid": pid, "user": user, "rule": rule, "cmd": clipRunes(cmd, 200),
		})
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": true, "type": "kill_process", "pid": pid, "user": user, "cmd": clipRunes(cmd, 200),
			"message": fmt.Sprintf("已向进程 %d 发送终止信号（SIGTERM）", pid),
		})
	default:
		writeErr(w, http.StatusBadRequest, "不支持的处置类型（仅支持 block_ip 或 kill_process）")
	}
}

func baseOfCmd(cmd string) string {
	fields := strings.Fields(cmd)
	if len(fields) == 0 {
		return ""
	}
	b := fields[0]
	if i := strings.LastIndexAny(b, `/\`); i >= 0 {
		b = b[i+1:]
	}
	return b
}

/* ------------------------------ whitelist ------------------------------ */

func (a *App) handleIntrusionWhitelistGet(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	_, wl, _, _ := a.loadIntrusionSettings(ctx)
	writeJSON(w, http.StatusOK, map[string]any{
		"paths": wl.Paths, "processes": wl.Processes, "ips": wl.IPs,
		"whitelist": wl,
		"items":     intrusionWhitelistItems(wl),
	})
}

// intrusionWhitelistItems flattens the whitelist into [{type,value}] entries.
func intrusionWhitelistItems(wl IntrusionWhitelist) []map[string]string {
	items := []map[string]string{}
	for _, p := range wl.Paths {
		items = append(items, map[string]string{"type": "path", "value": p})
	}
	for _, p := range wl.Processes {
		items = append(items, map[string]string{"type": "process", "value": p})
	}
	for _, p := range wl.IPs {
		items = append(items, map[string]string{"type": "ip", "value": p})
	}
	return items
}

func (a *App) handleIntrusionWhitelistAdd(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		Path    string `json:"path"`
		Process string `json:"process"`
		IP      string `json:"ip"`
		Type    string `json:"type"`
		Value   string `json:"value"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	applyTypeValue(&req.Path, &req.Process, &req.IP, req.Type, req.Value)
	_, wl, _, _ := a.loadIntrusionSettings(ctx)
	changed := false
	if p := strings.TrimSpace(req.Path); p != "" {
		if strings.ContainsAny(p, "\n\r\x00") || !strings.HasPrefix(p, "/") {
			writeErr(w, http.StatusBadRequest, "白名单路径必须为以 / 开头的绝对路径")
			return
		}
		p = normalizeNginxPath(p)
		if !containsString(wl.Paths, p) {
			wl.Paths = append(wl.Paths, p)
			changed = true
		}
	}
	if proc := strings.TrimSpace(req.Process); proc != "" {
		if len(proc) > 200 || strings.ContainsAny(proc, "\n\r\x00") {
			writeErr(w, http.StatusBadRequest, "进程白名单项不合法")
			return
		}
		if !containsString(wl.Processes, proc) {
			wl.Processes = append(wl.Processes, proc)
			changed = true
		}
	}
	if ipStr := strings.TrimSpace(req.IP); ipStr != "" {
		if !validIPOrCIDR(ipStr) {
			writeErr(w, http.StatusBadRequest, "无效的 IP 或 CIDR："+ipStr)
			return
		}
		if !containsString(wl.IPs, ipStr) {
			wl.IPs = append(wl.IPs, ipStr)
			changed = true
		}
	}
	if strings.TrimSpace(req.Path) == "" && strings.TrimSpace(req.Process) == "" && strings.TrimSpace(req.IP) == "" {
		writeErr(w, http.StatusBadRequest, "请提供 path、process 或 ip 之一")
		return
	}
	if changed {
		if err := a.kvSetJSON(ctx, "intrusion.whitelist", wl); err != nil {
			writeErr(w, http.StatusInternalServerError, "保存白名单失败："+err.Error())
			return
		}
		a.audit("shield-intrusion", "更新入侵防御白名单（新增）", "", "", map[string]any{
			"action": "whitelist-add", "path": req.Path, "process": req.Process, "ip": req.IP,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "paths": wl.Paths, "processes": wl.Processes, "ips": wl.IPs, "whitelist": wl, "items": intrusionWhitelistItems(wl)})
}

func (a *App) handleIntrusionWhitelistDelete(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		Path    string `json:"path"`
		Process string `json:"process"`
		IP      string `json:"ip"`
		Type    string `json:"type"`
		Value   string `json:"value"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	applyTypeValue(&req.Path, &req.Process, &req.IP, req.Type, req.Value)
	if strings.TrimSpace(req.Path) == "" && strings.TrimSpace(req.Process) == "" && strings.TrimSpace(req.IP) == "" {
		writeErr(w, http.StatusBadRequest, "请指定要移除的白名单项")
		return
	}
	_, wl, _, _ := a.loadIntrusionSettings(ctx)
	removed := 0
	removeFrom := func(list []string, val string) []string {
		out := make([]string, 0, len(list))
		for _, x := range list {
			if x == val {
				removed++
				continue
			}
			out = append(out, x)
		}
		return out
	}
	if p := normalizeNginxPath(strings.TrimSpace(req.Path)); p != "" {
		wl.Paths = removeFrom(wl.Paths, p)
	}
	if proc := strings.TrimSpace(req.Process); proc != "" {
		wl.Processes = removeFrom(wl.Processes, proc)
	}
	if ipStr := strings.TrimSpace(req.IP); ipStr != "" {
		wl.IPs = removeFrom(wl.IPs, ipStr)
	}
	if err := a.kvSetJSON(ctx, "intrusion.whitelist", wl); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存白名单失败："+err.Error())
		return
	}
	a.audit("shield-intrusion", fmt.Sprintf("更新入侵防御白名单（移除 %d 项）", removed), "", "", map[string]any{
		"action": "whitelist-delete", "path": req.Path, "process": req.Process, "ip": req.IP, "removed": removed,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "removed": removed, "paths": wl.Paths, "processes": wl.Processes, "ips": wl.IPs, "whitelist": wl})
}

func applyTypeValue(pathv, process, ip *string, typ, value string) {
	value = strings.TrimSpace(value)
	if value == "" {
		return
	}
	switch strings.ToLower(strings.TrimSpace(typ)) {
	case "path":
		if strings.TrimSpace(*pathv) == "" {
			*pathv = value
		}
	case "process", "proc":
		if strings.TrimSpace(*process) == "" {
			*process = value
		}
	case "ip":
		if strings.TrimSpace(*ip) == "" {
			*ip = value
		}
	}
}

func validIPOrCIDR(s string) bool {
	if strings.Contains(s, "/") {
		_, _, err := net.ParseCIDR(s)
		return err == nil
	}
	return net.ParseIP(s) != nil
}

/* ------------------------------ settings ------------------------------ */

func (a *App) handleIntrusionSettingsGet(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	paths, wl, enabled, intervalSec := a.loadIntrusionSettings(ctx)
	writeJSON(w, http.StatusOK, map[string]any{
		"enabled": enabled, "intervalSec": intervalSec, "watchedPaths": paths, "whitelist": wl,
	})
}

func (a *App) handleIntrusionSettingsPut(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		Enabled      *bool    `json:"enabled"`
		IntervalSec  *int     `json:"intervalSec"`
		WatchedPaths []string `json:"watchedPaths"`
	}
	if err := decodeOptionalJSON(r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	paths, wl, enabled, intervalSec := a.loadIntrusionSettings(ctx)
	changed := false
	if req.Enabled != nil {
		enabled = *req.Enabled
		if err := a.kvSetJSON(ctx, "intrusion.enabled", enabled); err != nil {
			writeErr(w, http.StatusInternalServerError, "保存设置失败："+err.Error())
			return
		}
		changed = true
	}
	if req.IntervalSec != nil {
		n := *req.IntervalSec
		if n != 0 && (n < 60 || n > 86400) {
			writeErr(w, http.StatusBadRequest, "巡检间隔需为 0（关闭）或 60-86400 秒")
			return
		}
		intervalSec = n
		if err := a.kvSetJSON(ctx, "intrusion.intervalSec", intervalSec); err != nil {
			writeErr(w, http.StatusInternalServerError, "保存设置失败："+err.Error())
			return
		}
		changed = true
	}
	if req.WatchedPaths != nil {
		clean, err := validateIntrusionPaths(req.WatchedPaths)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		paths = clean
		if err := a.kvSetJSON(ctx, "intrusion.paths", paths); err != nil {
			writeErr(w, http.StatusInternalServerError, "保存设置失败："+err.Error())
			return
		}
		changed = true
	}
	if changed {
		a.audit("shield-intrusion", "更新入侵防御设置", "", "", map[string]any{
			"action": "settings", "enabled": enabled, "intervalSec": intervalSec, "watchedPaths": paths,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "enabled": enabled, "intervalSec": intervalSec, "watchedPaths": paths, "whitelist": wl,
	})
}
