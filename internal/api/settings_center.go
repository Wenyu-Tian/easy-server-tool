package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/auth"
	"github.com/nebula-console/nebula/internal/store"
)

const maxSettingsCenterBody = 1 << 20 // 1MB (logo/favicon data URLs included)

/* ---------------- routes ---------------- */

func (s *Server) registerSettingsCenterRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/settings/center", s.handleGetSettingsCenter)
	m.HandleFunc("PATCH /api/settings/center", s.handlePatchSettingsCenter)
	m.HandleFunc("PUT /api/settings/center", s.handlePatchSettingsCenter)
	m.HandleFunc("PATCH /api/settings/center/{section}", s.handlePatchSettingsCenterSection)
	m.HandleFunc("PUT /api/settings/center/{section}", s.handlePatchSettingsCenterSection)
	m.HandleFunc("GET /api/settings/center/public", s.handleGetSettingsCenterPublic)
	m.HandleFunc("GET /api/settings/center/time", s.handleGetServerTime)
	m.HandleFunc("POST /api/settings/center/time/sync", s.handleSyncServerTime)
	m.HandleFunc("POST /api/settings/center/restart", s.handleRequestRestart)

	// alert tasks & logs
	m.HandleFunc("GET /api/settings/center/alerts/tasks", s.handleListAlertTasks)
	m.HandleFunc("POST /api/settings/center/alerts/tasks", s.handleCreateAlertTask)
	m.HandleFunc("POST /api/settings/center/alerts/tasks/batch", s.handleBatchAlertTasks)
	m.HandleFunc("PATCH /api/settings/center/alerts/tasks/{id}", s.handleUpdateAlertTask)
	m.HandleFunc("DELETE /api/settings/center/alerts/tasks/{id}", s.handleDeleteAlertTask)
	m.HandleFunc("POST /api/settings/center/alerts/tasks/{id}/toggle", s.handleToggleAlertTask)
	m.HandleFunc("POST /api/settings/center/alerts/tasks/{id}/test", s.handleTestAlertTask)
	m.HandleFunc("POST /api/settings/center/alerts/test", s.handleTestWebhook)
	m.HandleFunc("GET /api/settings/center/alerts/logs", s.handleListAlertLogs)
	m.HandleFunc("DELETE /api/settings/center/alerts/logs", s.handleClearAlertLogs)

	// backup upload (list/create/delete/download/restore reuse /api/system/backups*)
	m.HandleFunc("POST /api/settings/center/backup/upload", s.handleUploadBackup)
	m.HandleFunc("POST /api/settings/center/backup/restore", s.handleRestoreBackup)
}

/* ---------------- GET /api/settings/center ---------------- */

func (s *Server) handleGetSettingsCenter(w http.ResponseWriter, r *http.Request) {
	sysTime := s.collectServerTime()
	writeJSON(w, 200, map[string]any{
		"settings":  s.settingsView(),
		"effective": s.effectiveView(),
		"server":    sysTime,
	})
}

func (s *Server) handleGetSettingsCenterPublic(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{
		"settings": s.publicSettingsView(),
		"authEnabled": s.authEnabled(),
	})
}

/* ---------------- PATCH /api/settings/center ---------------- */

type settingsCenterPatch struct {
	General  map[string]any `json:"general"`
	Security map[string]any `json:"security"`
	UI       map[string]any `json:"ui"`
	Alerts   map[string]any `json:"alerts"`
	Backup   map[string]any `json:"backup"`
	// restart requests an in-process re-listen after saving a new port
	Restart bool `json:"restart"`
	// transient secret inputs
	BasicAuthPassword string `json:"basicAuthPassword"`
	WebhookSecret     string `json:"webhookSecret"`
	ClearBasicAuth    bool   `json:"clearBasicAuthPassword"`
	ClearWebhook      bool   `json:"clearWebhookSecret"`
}

func (s *Server) handlePatchSettingsCenter(w http.ResponseWriter, r *http.Request) {
	var raw map[string]json.RawMessage
	if err := readSettingsCenterBody(r, &raw); err != nil {
		writeErr(w, err.status, err.msg)
		return
	}
	// Detect section-shaped body vs flat body.
	patch := settingsCenterPatch{}
	sections := 0
	for k, v := range raw {
		switch k {
		case "general", "security", "ui", "alerts", "backup":
			var m map[string]any
			if err := json.Unmarshal(v, &m); err != nil || m == nil {
				writeErr(w, 400, fmt.Sprintf("分区 %s 必须是 JSON 对象", k))
				return
			}
			sections++
			switch k {
			case "general":
				patch.General = m
			case "security":
				patch.Security = m
			case "ui":
				patch.UI = m
			case "alerts":
				patch.Alerts = m
			case "backup":
				patch.Backup = m
			}
		}
	}
	if sections == 0 {
		// Flat body: merge top-level keys into matching sections.
		for k, v := range raw {
			var anyv any
			_ = json.Unmarshal(v, &anyv)
			switch k {
			case "restart":
				if b, ok := anyv.(bool); ok {
					patch.Restart = b
				}
			case "basicAuthPassword", "webhookSecret", "clearBasicAuthPassword", "clearWebhookSecret":
			default:
				routePatchKey(&patch, k, anyv)
			}
		}
	}
	if err := json.Unmarshal(settingsJSONBytes(raw), &patch); err != nil {
		// merge transient fields individually (json.Unmarshal above overwrites only present fields,
		// so error only happens when types mismatch)
		writeErr(w, 400, "请求体字段类型不正确："+err.Error())
		return
	}
	if patch.General == nil && patch.Security == nil && patch.UI == nil && patch.Alerts == nil && patch.Backup == nil && !patch.Restart {
		writeErr(w, 400, "没有可更新的设置项")
		return
	}
	s.applySettingsPatch(w, r, patch)
}

func (s *Server) handlePatchSettingsCenterSection(w http.ResponseWriter, r *http.Request) {
	section := strings.ToLower(strings.TrimSpace(pathParam(r, "section")))
	switch section {
	case "general", "security", "ui", "alerts", "backup":
	default:
		writeErr(w, 404, "未知的设置分区")
		return
	}
	var m map[string]any
	if berr := readSettingsCenterBody(r, &m); berr != nil {
		writeErr(w, berr.status, berr.msg)
		return
	}
	if m == nil {
		writeErr(w, 400, "请求体必须是 JSON 对象")
		return
	}
	patch := settingsCenterPatch{}
	if v, ok := m["basicAuthPassword"].(string); ok {
		patch.BasicAuthPassword = v
	}
	if v, ok := m["webhookSecret"].(string); ok {
		patch.WebhookSecret = v
	}
	if v, ok := m["clearBasicAuthPassword"].(bool); ok {
		patch.ClearBasicAuth = v
	}
	if v, ok := m["clearWebhookSecret"].(bool); ok {
		patch.ClearWebhook = v
	}
	if v, ok := m["restart"].(bool); ok {
		patch.Restart = v
	}
	body := map[string]any{}
	if inner, ok := m[section].(map[string]any); ok {
		body = inner
	} else if inner, ok := m["section"].(map[string]any); ok {
		body = inner
	} else {
		// strip known top-level transient keys
		for k, v := range m {
			switch k {
			case "basicAuthPassword", "webhookSecret", "clearBasicAuthPassword", "clearWebhookSecret", "restart":
				continue
			}
			body[k] = v
		}
	}
	if len(body) == 0 && !patch.Restart && patch.BasicAuthPassword == "" && patch.WebhookSecret == "" && !patch.ClearBasicAuth && !patch.ClearWebhook {
		writeErr(w, 400, "请求体不能为空")
		return
	}
	switch section {
	case "general":
		patch.General = body
	case "security":
		patch.Security = body
	case "ui":
		patch.UI = body
	case "alerts":
		patch.Alerts = body
	case "backup":
		patch.Backup = body
	}
	s.applySettingsPatch(w, r, patch)
}

func routePatchKey(p *settingsCenterPatch, k string, v any) {
	// Flat key routing by known field names.
	generalKeys := map[string]bool{"alias": true, "menuTitle": true, "port": true, "hiddenMenu": true, "safeEntry": true, "developerMode": true, "apiEnabled": true, "bindDomain": true, "allowIPAccess": true, "loginLocationHint": true, "sessionTimeoutMinutes": true, "defaultSiteDir": true, "defaultBackupDir": true, "serverIP": true, "timezone": true, "panelSsl": true}
	securityKeys := map[string]bool{"securityAlerts": true, "alertMethods": true, "basicAuthEnabled": true, "basicAuthUser": true, "passwordComplexity": true, "passwordMinLength": true, "passwordMinClasses": true, "passwordExpireDays": true, "allowedIPs": true, "unauthenticatedStatus": true, "userAgentMode": true, "userAgentList": true, "regionRestriction": true, "deviceVerification": true}
	uiKeys := map[string]bool{"theme": true, "accent": true, "accentCustom": true, "logo": true, "favicon": true, "sidebarEnabled": true, "sidebarScheme": true, "sidebarCustom": true}
	if generalKeys[k] {
		if p.General == nil {
			p.General = map[string]any{}
		}
		p.General[k] = v
	} else if securityKeys[k] {
		if p.Security == nil {
			p.Security = map[string]any{}
		}
		p.Security[k] = v
	} else if uiKeys[k] {
		if p.UI == nil {
			p.UI = map[string]any{}
		}
		p.UI[k] = v
	} else if k == "webhookUrl" {
		if p.Alerts == nil {
			p.Alerts = map[string]any{}
		}
		p.Alerts[k] = v
	} else if k == "dir" || k == "backupDir" {
		if p.Backup == nil {
			p.Backup = map[string]any{}
		}
		p.Backup["dir"] = v
	}
}

func settingsJSONBytes(v any) []byte {
	b, _ := json.Marshal(v)
	return b
}

type bodyErr struct {
	status int
	msg    string
}

func readSettingsCenterBody(r *http.Request, dst any) *bodyErr {
	if r.Body == nil {
		return &bodyErr{400, "请求体不能为空"}
	}
	defer r.Body.Close()
	data, err := io.ReadAll(io.LimitReader(r.Body, maxSettingsCenterBody+1))
	if err != nil {
		return &bodyErr{400, "读取请求体失败"}
	}
	if len(data) > maxSettingsCenterBody {
		return &bodyErr{413, "请求体过大，设置内容不能超过 1MB"}
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		return &bodyErr{400, "请求体不能为空"}
	}
	dec := json.NewDecoder(strings.NewReader(string(data)))
	dec.UseNumber()
	if err := dec.Decode(dst); err != nil {
		return &bodyErr{400, "请求体必须是合法的 JSON 对象"}
	}
	return nil
}

func (s *Server) applySettingsPatch(w http.ResponseWriter, r *http.Request, patch settingsCenterPatch) {
	cur := s.sysSnapshot().settings
	prev := cur
	// Deep-copy current via JSON to avoid aliasing slices.
	var next SystemSettings
	_ = json.Unmarshal(settingsJSONBytes(cur), &next)
	// Preserve secrets that are not exposed in GET responses.
	next.Security.BasicAuthPasswordEnc = cur.Security.BasicAuthPasswordEnc
	next.Alerts.WebhookSecretEnc = cur.Alerts.WebhookSecretEnc

	if patch.General != nil {
		if err := mergeMapInto(&next.General, patch.General, "general"); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
	}
	if patch.Security != nil {
		// Existing secrets hidden in view are not sent by clients; ignore accidental blank overwrites.
		if err := mergeMapInto(&next.Security, patch.Security, "security"); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
	}
	if patch.UI != nil {
		if err := mergeMapInto(&next.UI, patch.UI, "ui"); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
	}
	if patch.Alerts != nil {
		if err := mergeMapInto(&next.Alerts, patch.Alerts, "alerts"); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
	}
	if patch.Backup != nil {
		if err := mergeMapInto(&next.Backup, patch.Backup, "backup"); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
	}
	// Secrets from top-level fields
	if err := validateSystemSettings(&next, cur.Security.BasicAuthPasswordEnc, cur.Alerts.WebhookSecretEnc, patch.BasicAuthPassword, patch.WebhookSecret, patch.ClearBasicAuth, patch.ClearWebhook); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	// Normalize/merge redundant backup dirs
	if next.Backup.Dir == "" {
		next.Backup.Dir = next.General.DefaultBackupDir
	}
	if next.General.DefaultBackupDir == "" {
		next.General.DefaultBackupDir = next.Backup.Dir
	}
	if err := s.persistSystemSettings(next); err != nil {
		writeErr(w, 500, "保存设置失败："+err.Error())
		return
	}
	s.reloadSystemSettings()

	// Restart request when port changed (or explicitly requested).
	port := next.General.Port
	effectivePort := port
	if s.Cfg != nil && s.Cfg.Port > 0 {
		effectivePort = s.Cfg.Port
	}
	portChanged := port != effectivePort
	restartRequested := false
	if patch.Restart {
		if s.RequestRestart(port) {
			restartRequested = true
		} else {
			s.setRestartPending(port)
			restartRequested = true
		}
	} else if portChanged {
		s.setRestartPending(port)
	}

	// Audit + alerts
	changedSections := []string{}
	if patch.General != nil {
		changedSections = append(changedSections, "general")
	}
	if patch.Security != nil {
		changedSections = append(changedSections, "security")
	}
	if patch.UI != nil {
		changedSections = append(changedSections, "ui")
	}
	if patch.Alerts != nil {
		changedSections = append(changedSections, "alerts")
	}
	if patch.Backup != nil {
		changedSections = append(changedSections, "backup")
	}
	ip := panelClientIP(r)
	auditMsg := "修改系统设置：" + strings.Join(changedSections, ",")
	if next.General.Alias != prev.General.Alias {
		auditMsg += "（面板别名）"
	}
	s.audit("system", auditMsg, "", "", map[string]any{
		"action": "settings_center_update", "sections": changedSections, "ip": ip,
	})
	s.fireSystemEvent("config_change", auditMsg, map[string]any{"sections": changedSections, "ip": ip})
	if next.General.APIEnabled != prev.General.APIEnabled {
		msg := "API 接口已关闭"
		if next.General.APIEnabled {
			msg = "API 接口已开启"
		}
		s.audit("system", msg, "", "", map[string]any{"action": "api_toggle", "enabled": next.General.APIEnabled, "ip": ip})
		s.fireSystemEvent("api_toggle", msg, map[string]any{"enabled": next.General.APIEnabled, "ip": ip})
	}
	if next.Security.SecurityAlerts && (next.Security.SecurityAlerts != prev.Security.SecurityAlerts) {
		s.fireSystemEvent("security_alert", "面板安全告警已开启", map[string]any{"ip": ip})
	}
	if next.General.DeveloperMode != prev.General.DeveloperMode {
		s.audit("system", "开发者模式已"+map[bool]string{true: "开启", false: "关闭"}[next.General.DeveloperMode], "", "", map[string]any{"action": "developer_mode", "enabled": next.General.DeveloperMode})
	}

	warnings := []string{}
	if !s.authEnabled() {
		warnings = append(warnings, "当前未启用登录鉴权（NEBULA_AUTH_DISABLED），安全类设置仅保存不会生效")
	}
	if portChanged && !restartRequested {
		warnings = append(warnings, fmt.Sprintf("面板端口已保存为 %d，重启服务后生效", port))
	}
	if next.General.BindDomain != "" && !next.General.AllowIPAccess {
		warnings = append(warnings, "已绑定访问域名且关闭了本机 IP 调试访问，请确保可通过该域名访问面板")
	}
	if next.Security.AllowedIPs != nil && len(next.Security.AllowedIPs) > 0 {
		warnings = append(warnings, "授权 IP 已生效（127.0.0.1 始终放行），请确认当前管理 IP 在列表中")
	}

	writeJSON(w, 200, map[string]any{
		"ok":               true,
		"settings":         s.settingsView(),
		"effective":        s.effectiveView(),
		"server":           s.collectServerTime(),
		"warnings":         warnings,
		"restartRequired":  portChanged && !restartRequested,
		"restartRequested": restartRequested,
	})
}

// mergeMapInto applies a partial JSON object onto a typed struct, validating
// that key names are known fields (unknown keys are ignored for forward-compat).
func mergeMapInto(dst any, patch map[string]any, section string) error {
	if patch == nil {
		return nil
	}
	base, err := json.Marshal(dst)
	if err != nil {
		return err
	}
	var cur map[string]any
	if err := json.Unmarshal(base, &cur); err != nil {
		return err
	}
	for k, v := range patch {
		// never let clients set encrypted secret fields or computed fields
		if k == "basicAuthPasswordEnc" || k == "webhookSecretEnc" || k == "hasBasicAuthPassword" || k == "hasSecret" {
			continue
		}
		cur[k] = v
	}
	merged, err := json.Marshal(cur)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(merged, dst); err != nil {
		return fmt.Errorf("分区 %s 字段类型不正确：%v", section, err)
	}
	return nil
}

/* ---------------- server time ---------------- */

func (s *Server) collectServerTime() map[string]any {
	now := time.Now()
	rt := s.sysSnapshot()
	tz := rt.settings.General.Timezone
	if tz == "" {
		tz = "Asia/Shanghai"
	}
	loc, lerr := time.LoadLocation(tz)
	local := now
	tzOk := true
	if lerr == nil {
		local = now.In(loc)
	} else {
		tzOk = false
	}
	return map[string]any{
		"now":        now.UTC().Format(time.RFC3339),
		"unix":       now.Unix(),
		"serverTime": local.Format("2006-01-02 15:04:05 MST -0700"),
		"timezone":   tz,
		"tzValid":    tzOk,
		"systemTZ":   time.Local.String(),
		"platform":   runtime.GOOS,
		"canSync":    runtime.GOOS == "linux" || runtime.GOOS == "windows",
	}
}

func (s *Server) handleGetServerTime(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, s.collectServerTime())
}

// handleSyncServerTime applies the configured timezone and syncs the clock via
// timedatectl (Linux) or tzutil/w32tm (Windows). Failures return Chinese hints.
func (s *Server) handleSyncServerTime(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Timezone string `json:"timezone"`
	}
	_ = readJSONBodyOptional(r, &body)
	tz := strings.TrimSpace(body.Timezone)
	if tz == "" {
		tz = s.sysSnapshot().settings.General.Timezone
	}
	if tz == "" {
		tz = "Asia/Shanghai"
	}
	if !timezoneRe.MatchString(tz) {
		writeErr(w, 400, "服务器时区格式不正确")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	ip := panelClientIP(r)
	var cmd *exec.Cmd
	var display string
	switch runtime.GOOS {
	case "linux":
		if _, err := exec.LookPath("timedatectl"); err != nil {
			msg := "当前系统未找到 timedatectl，无法同步时间；仅展示服务器时间"
			s.audit("system", "同步服务器时间失败："+msg, "", "", map[string]any{"action": "time_sync", "ok": false, "ip": ip})
			writeJSON(w, 200, map[string]any{"ok": false, "message": msg, "server": s.collectServerTime()})
			return
		}
		cmd = exec.CommandContext(ctx, "timedatectl", "set-timezone", tz)
		display = "timedatectl set-timezone " + tz
	case "windows":
		cmd = exec.CommandContext(ctx, "tzutil", "/s", tz)
		display = "tzutil /s " + tz
	default:
		msg := "当前平台不支持自动同步时间；仅展示服务器时间"
		writeJSON(w, 200, map[string]any{"ok": false, "message": msg, "server": s.collectServerTime()})
		return
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := "同步失败：" + strings.TrimSpace(string(out))
		if msg == "同步失败：" {
			msg = "同步失败：" + err.Error()
		}
		if len([]rune(msg)) > 240 {
			msg = string([]rune(msg)[:240])
		}
		s.audit("system", "同步服务器时间失败："+msg, "", "", map[string]any{"action": "time_sync", "ok": false, "tz": tz, "cmd": display, "ip": ip})
		writeJSON(w, 200, map[string]any{"ok": false, "message": msg, "server": s.collectServerTime()})
		return
	}
	// Best-effort NTP sync on Linux.
	if runtime.GOOS == "linux" {
		ctx2, cancel2 := context.WithTimeout(context.Background(), 5*time.Second)
		cmd2 := exec.CommandContext(ctx2, "timedatectl", "set-ntp", "true")
		_ = cmd2.Run()
		cancel2()
	}
	msg := "已同步服务器时区为 " + tz
	s.audit("system", msg, "", "", map[string]any{"action": "time_sync", "ok": true, "tz": tz, "ip": ip})
	writeJSON(w, 200, map[string]any{"ok": true, "message": msg, "output": strings.TrimSpace(string(out)), "server": s.collectServerTime()})
}

/* ---------------- restart ---------------- */

func (s *Server) handleRequestRestart(w http.ResponseWriter, r *http.Request) {
	rt := s.sysSnapshot()
	port := rt.settings.General.Port
	if port <= 0 {
		port = 3000
	}
	if s.RequestRestart(port) {
		s.audit("system", fmt.Sprintf("请求重启面板服务（端口 %d）", port), "", "", map[string]any{"action": "restart", "port": port, "ip": panelClientIP(r)})
		writeJSON(w, 200, map[string]any{"ok": true, "port": port})
		return
	}
	writeErr(w, 400, "面板端口配置无效")
}

/* ---------------- alert tasks ---------------- */

var alertEventLabels = map[string]string{
	"login_failed":    "登录失败",
	"login_success":   "登录成功",
	"config_change":   "面板配置变更",
	"api_toggle":      "API 开启/关闭",
	"audit_clear":     "日志清空",
	"password_change": "面板密码修改",
	"token_change":    "API 令牌变更",
	"security_alert":  "面板安全告警",
}

func (s *Server) handleListAlertTasks(w http.ResponseWriter, r *http.Request) {
	list, err := s.DB.ListSysAlerts()
	if err != nil {
		writeErr(w, 500, "读取告警任务失败："+err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"tasks": list, "events": alertEventLabels})
}

func validateAlertTaskInput(title string, methods, events []string) error {
	title = strings.TrimSpace(title)
	if title == "" || len([]rune(title)) > 80 {
		return errors.New("任务标题不能为空且不超过 80 个字符")
	}
	if len(methods) == 0 {
		return errors.New("请至少选择一种告警方式")
	}
	seen := map[string]bool{}
	for _, m := range methods {
		if !validAlertMethods[m] {
			return fmt.Errorf("未知的告警方式：%s", m)
		}
		seen[m] = true
	}
	if len(events) == 0 {
		return errors.New("请至少选择一个告警条件")
	}
	valid := map[string]bool{}
	for _, e := range validAlertEvents {
		valid[e] = true
	}
	for _, e := range events {
		if !valid[e] {
			return fmt.Errorf("未知的告警条件：%s", e)
		}
	}
	return nil
}

func cleanStringSlice(in []string, allowed map[string]bool) []string {
	out := []string{}
	seen := map[string]bool{}
	for _, v := range in {
		v = strings.TrimSpace(v)
		if v == "" || seen[v] || (allowed != nil && !allowed[v]) {
			continue
		}
		seen[v] = true
		out = append(out, v)
	}
	return out
}

func (s *Server) handleCreateAlertTask(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Title   string   `json:"title"`
		Enabled *bool    `json:"enabled"`
		Methods []string `json:"methods"`
		Events  []string `json:"events"`
	}
	if err := readJSONBody(r, &body); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	methods := cleanStringSlice(body.Methods, validAlertMethods)
	events := cleanStringSlice(body.Events, nil)
	if err := validateAlertTaskInput(body.Title, methods, events); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	enabled := true
	if body.Enabled != nil {
		enabled = *body.Enabled
	}
	t, err := s.DB.CreateSysAlert(body.Title, enabled, methods, events)
	if err != nil {
		writeErr(w, 500, "创建告警任务失败："+err.Error())
		return
	}
	s.audit("system", "创建告警任务：「"+t.Title+"」", "", "", map[string]any{"action": "alert_task_create", "id": t.ID, "ip": panelClientIP(r)})
	writeJSON(w, 201, map[string]any{"task": t})
}

func (s *Server) handleUpdateAlertTask(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	cur, err := s.DB.GetSysAlert(id)
	if err != nil {
		writeErr(w, 500, "读取告警任务失败")
		return
	}
	if cur == nil {
		writeErr(w, 404, "告警任务不存在")
		return
	}
	var body struct {
		Title   *string   `json:"title"`
		Enabled *bool     `json:"enabled"`
		Methods *[]string `json:"methods"`
		Events  *[]string `json:"events"`
	}
	if err := readJSONBody(r, &body); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	title := cur.Title
	if body.Title != nil {
		title = *body.Title
	}
	methods := cur.Methods
	if body.Methods != nil {
		methods = cleanStringSlice(*body.Methods, validAlertMethods)
	}
	events := cur.Events
	if body.Events != nil {
		events = cleanStringSlice(*body.Events, nil)
	}
	if err := validateAlertTaskInput(title, methods, events); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	t, err := s.DB.UpdateSysAlert(id, &title, body.Enabled, methods, events)
	if err != nil {
		writeErr(w, 500, "更新告警任务失败："+err.Error())
		return
	}
	s.audit("system", "更新告警任务：「"+t.Title+"」", "", "", map[string]any{"action": "alert_task_update", "id": id, "ip": panelClientIP(r)})
	writeJSON(w, 200, map[string]any{"task": t})
}

func (s *Server) handleDeleteAlertTask(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	ok, err := s.DB.DeleteSysAlert(id)
	if err != nil {
		writeErr(w, 500, "删除告警任务失败")
		return
	}
	if !ok {
		writeErr(w, 404, "告警任务不存在")
		return
	}
	s.audit("system", "删除告警任务", "", "", map[string]any{"action": "alert_task_delete", "id": id, "ip": panelClientIP(r)})
	writeJSON(w, 200, map[string]any{"ok": true, "deleted": id})
}

func (s *Server) handleToggleAlertTask(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	cur, err := s.DB.GetSysAlert(id)
	if err != nil {
		writeErr(w, 500, "读取告警任务失败")
		return
	}
	if cur == nil {
		writeErr(w, 404, "告警任务不存在")
		return
	}
	next := !cur.Enabled
	t, err := s.DB.UpdateSysAlert(id, nil, &next, nil, nil)
	if err != nil {
		writeErr(w, 500, "更新告警任务失败")
		return
	}
	state := "已停止"
	if next {
		state = "运行中"
	}
	s.audit("system", "告警任务「"+t.Title+"」"+state, "", "", map[string]any{"action": "alert_task_toggle", "id": id, "enabled": next})
	writeJSON(w, 200, map[string]any{"task": t})
}

func (s *Server) handleBatchAlertTasks(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IDs    []string `json:"ids"`
		Action string   `json:"action"`
	}
	if err := readJSONBody(r, &body); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if len(body.IDs) == 0 {
		writeErr(w, 400, "请选择要操作的任务")
		return
	}
	affected := 0
	switch body.Action {
	case "enable", "disable":
		en := body.Action == "enable"
		for _, id := range body.IDs {
			if t, err := s.DB.UpdateSysAlert(id, nil, &en, nil, nil); err == nil && t != nil {
				affected++
			}
		}
	case "delete":
		for _, id := range body.IDs {
			if ok, err := s.DB.DeleteSysAlert(id); err == nil && ok {
				affected++
			}
		}
	default:
		writeErr(w, 400, "未知的批量操作")
		return
	}
	s.audit("system", fmt.Sprintf("批量操作告警任务（%s，%d 项）", body.Action, affected), "", "", map[string]any{"action": "alert_task_batch", "op": body.Action, "count": affected})
	writeJSON(w, 200, map[string]any{"ok": true, "affected": affected})
}

func (s *Server) handleTestAlertTask(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	cur, err := s.DB.GetSysAlert(id)
	if err != nil {
		writeErr(w, 500, "读取告警任务失败")
		return
	}
	if cur == nil {
		writeErr(w, 404, "告警任务不存在")
		return
	}
	title := cur.Title
	results := s.dispatchAlert(cur.ID, title, cur.Methods, "config_change", "测试告警：来自告警任务「"+title+"」", map[string]any{"test": true})
	writeJSON(w, 200, map[string]any{"ok": true, "results": results})
}

func (s *Server) handleTestWebhook(w http.ResponseWriter, r *http.Request) {
	rt := s.sysSnapshot()
	if strings.TrimSpace(rt.settings.Alerts.WebhookURL) == "" {
		writeErr(w, 400, "请先配置 Webhook URL")
		return
	}
	res := s.sendWebhook("测试通知", "这是一条来自 NEBULA Console 的测试告警", map[string]any{"test": true})
	logEntry := s.DB.AppendSysAlertLog("", "Webhook 测试", "test", "测试 Webhook 通知", res.Result, res.OK)
	writeJSON(w, 200, map[string]any{"ok": res.OK, "result": res, "log": logEntry})
}

func (s *Server) handleListAlertLogs(w http.ResponseWriter, r *http.Request) {
	limit := 100
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if n, err := atoiSafe(raw); err == nil {
			limit = n
		}
	}
	logs, err := s.DB.ListSysAlertLogs(limit)
	if err != nil {
		writeErr(w, 500, "读取告警日志失败")
		return
	}
	writeJSON(w, 200, map[string]any{"logs": logs})
}

func (s *Server) handleClearAlertLogs(w http.ResponseWriter, r *http.Request) {
	n := s.DB.ClearSysAlertLogs()
	s.audit("system", fmt.Sprintf("清空告警日志（%d 条）", n), "", "", map[string]any{"action": "alert_log_clear", "removed": n})
	writeJSON(w, 200, map[string]any{"ok": true, "removed": n})
}

/* ---------------- alert dispatch / webhook ---------------- */

type webhookResult struct {
	OK      bool   `json:"ok"`
	Status  int    `json:"status,omitempty"`
	Error   string `json:"error,omitempty"`
	Result  string `json:"-"`
	Target  string `json:"-"`
	Method  string `json:"-"`
}

// sendWebhook posts a JSON notification to the configured webhook URL.
func (s *Server) sendWebhook(title, message string, meta map[string]any) webhookResult {
	rt := s.sysSnapshot()
	target := strings.TrimSpace(rt.settings.Alerts.WebhookURL)
	if target == "" {
		return webhookResult{OK: false, Error: "未配置 Webhook URL", Result: "未配置 Webhook URL"}
	}
	payload := map[string]any{
		"event": "nebula.settings.alert",
		"title": title,
		"message": message,
		"time": time.Now().UTC().Format(time.RFC3339),
		"meta": meta,
	}
	b, _ := json.Marshal(payload)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, strings.NewReader(string(b)))
	if err != nil {
		return webhookResult{OK: false, Error: "构造请求失败：" + err.Error(), Result: "构造请求失败：" + err.Error()}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "NEBULA-Console/2.0")
	if sec := rt.webhookSec; sec != "" {
		req.Header.Set("X-Nebula-Secret", sec)
	}
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		msg := "发送失败：" + err.Error()
		return webhookResult{OK: false, Error: msg, Result: msg}
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := fmt.Sprintf("Webhook 返回 HTTP %d", resp.StatusCode)
		return webhookResult{OK: false, Status: resp.StatusCode, Error: msg, Result: msg}
	}
	return webhookResult{OK: true, Status: resp.StatusCode, Result: fmt.Sprintf("Webhook 发送成功（HTTP %d）", resp.StatusCode)}
}

// dispatchAlert delivers one alert through the given methods and writes alert logs.
func (s *Server) dispatchAlert(taskID, taskTitle string, methods []string, event, message string, meta map[string]any) []map[string]any {
	results := []map[string]any{}
	hadInbox := false
	for _, m := range methods {
		switch m {
		case "inbox":
			hadInbox = true
		case "webhook":
			res := s.sendWebhook(taskTitle, message, meta)
			s.DB.AppendSysAlertLog(taskID, taskTitle, event, message, res.Result, res.OK)
			results = append(results, map[string]any{"method": "webhook", "ok": res.OK, "result": res.Result})
		}
	}
	if hadInbox {
		res := "站内信已记录"
		s.DB.AppendSysAlertLog(taskID, taskTitle, event, message, res, true)
		results = append(results, map[string]any{"method": "inbox", "ok": true, "result": res})
	}
	return results
}

// fireSystemEvent triggers matching alert tasks and the global panel security alert.
func (s *Server) fireSystemEvent(event, message string, meta map[string]any) {
	if s.DB == nil || s.sys == nil {
		return
	}
	rt := s.sysSnapshot()
	// Global panel security alert
	if rt.settings.Security.SecurityAlerts {
		switch event {
		case "password_change", "audit_clear", "api_toggle", "token_change", "config_change", "security_alert":
			methods := rt.settings.Security.AlertMethods
			if len(methods) == 0 {
				methods = []string{"inbox"}
			}
			s.dispatchAlert("", "面板安全告警", methods, event, message, meta)
		}
	}
	tasks, err := s.DB.ListSysAlerts()
	if err != nil {
		return
	}
	for _, t := range tasks {
		if !t.Enabled {
			continue
		}
		matched := false
		for _, ev := range t.Events {
			if ev == event {
				matched = true
				break
			}
		}
		if !matched {
			continue
		}
		s.dispatchAlert(t.ID, t.Title, t.Methods, event, message, meta)
	}
}

/* ---------------- backup upload ---------------- */

const maxBackupUploadBytes = 64 << 20

func (s *Server) handleUploadBackup(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxBackupUploadBytes+1<<20)
	var name string
	var data []byte
	ct := strings.ToLower(r.Header.Get("Content-Type"))
	if strings.HasPrefix(ct, "multipart/form-data") {
		if err := r.ParseMultipartForm(maxBackupUploadBytes); err != nil {
			writeErr(w, 400, "解析上传文件失败（文件不能超过 64MB）")
			return
		}
		f, hdr, err := r.FormFile("file")
		if err != nil {
			writeErr(w, 400, "缺少上传文件字段 file")
			return
		}
		defer f.Close()
		name = hdr.Filename
		if n := strings.TrimSpace(r.FormValue("name")); n != "" {
			name = n
		}
		data, err = io.ReadAll(io.LimitReader(f, maxBackupUploadBytes+1))
		if err != nil {
			writeErr(w, 400, "读取上传文件失败")
			return
		}
	} else {
		name = strings.TrimSpace(r.Header.Get("X-Backup-Name"))
		if name == "" {
			name = strings.TrimSpace(r.URL.Query().Get("name"))
		}
		if name == "" {
			writeErr(w, 400, "缺少备份文件名（X-Backup-Name 或 ?name=）")
			return
		}
		var err error
		data, err = io.ReadAll(io.LimitReader(r.Body, maxBackupUploadBytes+1))
		if err != nil {
			writeErr(w, 400, "读取上传文件失败")
			return
		}
	}
	if len(data) > maxBackupUploadBytes {
		writeErr(w, 413, "备份文件过大（不能超过 64MB）")
		return
	}
	lower := strings.ToLower(strings.TrimSpace(name))
	if strings.HasSuffix(lower, ".tar.gz") || strings.HasSuffix(lower, ".tgz") {
		writeErr(w, 400, "暂不支持 .tar.gz 备份上传；请上传 SQLite .db 备份文件，或在服务器上解压后使用")
		return
	}
	if !strings.HasSuffix(lower, ".db") {
		writeErr(w, 400, "仅支持上传 .db 格式的 SQLite 备份文件")
		return
	}
	if len(data) == 0 {
		writeErr(w, 400, "上传文件为空")
		return
	}
	stored, err := s.DB.WriteUploadedBackup(name, data)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrInvalidBackup):
			writeErr(w, 400, "上传文件不是合法的 SQLite 数据库备份")
		case errors.Is(err, store.ErrBadBackupName):
			writeErr(w, 400, "备份文件名不合法")
		default:
			writeErr(w, 500, "保存备份文件失败："+err.Error())
		}
		return
	}
	info, _ := s.DB.ListBackups()
	var found *store.BackupInfo
	for i := range info {
		if info[i].Name == stored {
			found = &info[i]
			break
		}
	}
	s.audit("system", "上传备份文件「"+stored+"」", "", "", map[string]any{"action": "backup_upload", "name": stored, "size": len(data), "ip": panelClientIP(r)})
	writeJSON(w, 201, map[string]any{"ok": true, "backup": found, "name": stored})
}

/* ---------------- helpers ---------------- */

var _ = auth.ValidatePassword
var _ = net.ParseIP
