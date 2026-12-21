package servershield

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// PasswordPolicy is stored in ss_settings["password_policy"]:
// {enabled, minLength, classes}.
type PasswordPolicy struct {
	Enabled   bool `json:"enabled"`
	MinLength int  `json:"minLength"`
	Classes   int  `json:"classes"`
}

// Category describes one of the 10 shield tabs for the UI.
type Category struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Icon  string `json:"icon"`
	Desc  string `json:"desc"`
}

// shieldCategories is the fixed metadata of the 10 top-level tabs (contract §3.6/§4).
var shieldCategories = []Category{
	{ID: "firewall", Title: "系统防火墙", Icon: "Shield", Desc: "防火墙状态、规则与端口放行"},
	{ID: "ssh", Title: "SSH管理", Icon: "Terminal", Desc: "SSH 基础设置、系统账号与登录日志"},
	{ID: "server", Title: "服务器安全", Icon: "Activity", Desc: "登录统计、SSH 防护、安全评分与最近登录"},
	{ID: "web", Title: "网站安全", Icon: "Globe", Desc: "站点 WAF、限速、IP 规则与防篡改"},
	{ID: "detect", Title: "安全检测", Icon: "ScanSearch", Desc: "暴露面、弱口令、可疑文件与基线检测"},
	{ID: "words", Title: "违规词检测", Icon: "FileSearch", Desc: "违规词库管理与站点内容扫描"},
	{ID: "php", Title: "PHP网站安全", Icon: "FileCode", Desc: "PHP 配置检查、修复与 FPM 池隔离"},
	{ID: "intrusion", Title: "入侵防御", Icon: "ShieldCheck", Desc: "文件完整性、账号异常与持久化检测"},
	{ID: "hardening", Title: "系统加固", Icon: "Lock", Desc: "SSH/sysctl/密码/权限等加固基线"},
	{ID: "scan", Title: "扫描感知", Icon: "Radar", Desc: "端口扫描、拦截日志与 Web 扫描识别"},
}

// writableSettingKeys is the whitelist accepted by PUT /settings (contract §3.6).
var writableSettingKeys = []string{
	"protection_enabled",
	"notify_webhook",
	"ssh_block_enabled",
	"ssh_block_threshold",
	"ssh_block_minutes",
	"scan_block_enabled",
	"scan_block_threshold",
	"password_policy",
	"alert_events",
	"intrusion_enabled",
	"intrusion_interval_sec",
}

// isWritableSettingKey reports whether key may be written through PUT /settings.
func isWritableSettingKey(key string) bool {
	for _, k := range writableSettingKeys {
		if k == key {
			return true
		}
	}
	return false
}

// validateSettingKey validates and normalizes a value for a whitelisted key.
func validateSettingKey(key string, raw json.RawMessage) (any, error) {
	switch key {
	case "protection_enabled", "ssh_block_enabled", "scan_block_enabled":
		var b bool
		if err := json.Unmarshal(raw, &b); err != nil {
			return nil, fmt.Errorf("设置项 %s 必须为布尔值", key)
		}
		return b, nil
	case "ssh_block_threshold", "scan_block_threshold":
		var n int
		if err := json.Unmarshal(raw, &n); err != nil {
			return nil, fmt.Errorf("设置项 %s 必须为整数", key)
		}
		if n < 1 || n > 10000 {
			return nil, fmt.Errorf("设置项 %s 取值范围为 1-10000", key)
		}
		return n, nil
	case "ssh_block_minutes":
		var n int
		if err := json.Unmarshal(raw, &n); err != nil {
			return nil, fmt.Errorf("设置项 %s 必须为整数", key)
		}
		if n < 1 || n > 43200 {
			return nil, fmt.Errorf("设置项 %s 取值范围为 1-43200（分钟）", key)
		}
		return n, nil
	case "notify_webhook":
		var cfg WebhookConfig
		if err := json.Unmarshal(raw, &cfg); err != nil {
			return nil, errors.New("notify_webhook 必须为 {url,secret,events} 对象")
		}
		cfg.URL = strings.TrimSpace(cfg.URL)
		if cfg.URL != "" && !validWebhookURL(cfg.URL) {
			return nil, errors.New("Webhook 地址必须为合法的 http:// 或 https:// URL")
		}
		if cfg.Events == nil {
			cfg.Events = []string{}
		}
		if len(cfg.Secret) > 256 {
			return nil, errors.New("Webhook 密钥过长")
		}
		return cfg, nil
	case "password_policy":
		var p PasswordPolicy
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, errors.New("password_policy 必须为 {enabled,minLength,classes} 对象")
		}
		if p.MinLength == 0 {
			p.MinLength = 9
		}
		if p.MinLength < 6 || p.MinLength > 64 {
			return nil, errors.New("密码最小长度取值范围为 6-64")
		}
		if p.Classes == 0 {
			p.Classes = 3
		}
		if p.Classes < 1 || p.Classes > 4 {
			return nil, errors.New("密码复杂度等级取值范围为 1-4")
		}
		return p, nil
	case "alert_events":
		var cfg AlertEventsConfig
		if err := json.Unmarshal(raw, &cfg); err != nil {
			return nil, errors.New("alert_events 必须为对象")
		}
		return cfg, nil
	case "intrusion_enabled":
		var b bool
		if err := json.Unmarshal(raw, &b); err != nil {
			return nil, fmt.Errorf("设置项 %s 必须为布尔值", key)
		}
		return b, nil
	case "intrusion_interval_sec":
		var n int
		if err := json.Unmarshal(raw, &n); err != nil {
			return nil, fmt.Errorf("设置项 %s 必须为整数", key)
		}
		if n != 0 && (n < 60 || n > 86400) {
			return nil, fmt.Errorf("设置项 %s 取值范围为 0（关闭）或 60-86400 秒", key)
		}
		return n, nil
	default:
		return nil, errors.New("不支持的设置项")
	}
}

// allSettings returns every whitelisted key currently stored in ss_settings.
func (a *App) allSettings(ctx context.Context) (map[string]any, error) {
	out := map[string]any{}
	db := a.currentDB()
	if db == nil {
		return out, errDBNotReady
	}
	if ctx == nil {
		ctx = context.Background()
	}
	rows, err := db.QueryContext(ctx, `SELECT key, value FROM ss_settings`)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var k, v string
		if rows.Scan(&k, &v) == nil && isWritableSettingKey(k) {
			var anyv any
			if json.Unmarshal([]byte(v), &anyv) == nil {
				out[k] = anyv
			} else {
				out[k] = v
			}
		}
	}
	return out, rows.Err()
}

/* ---------------- host security policy (read-only) ---------------- */

// HostSecurityPolicy captures the host-side security settings used by the
// score checks. All fields are read defensively; missing values degrade to
// their zero value.
//
// Keys read (documented for the settings-center alignment):
//   - kv["systemSettings"] / kv["system_center"] / kv["systemCenter"] JSON doc:
//     security.passwordMinLength | passwordPolicy.minLength | security.minPasswordLength
//     security.passwordComplexity | passwordPolicy.classes | passwordPolicy.level
//     security.unauthStatus | unauthStatus | security.unauthorizedStatus
//     security.panelSsl | panelSsl | security.sslEnabled
//     security.totp.enabled | totp.enabled
//   - kv["auth.totp"] JSON: {enabled:true} (or non-empty secretEnc when no explicit flag)
//   - kv["auth.password_policy"] JSON: {minLen, complexityLevel}
//   - settings table key "passwordPolicy" JSON: {minLength, classes, enabled}
//   - ss_settings["password_policy"] is merged by hostSecurityPolicy only when
//     explicitly provided in tests via the ss_password_policy override.
type HostSecurityPolicy struct {
	// Password policy
	PolicyEnabled bool
	MinLength     int
	Complexity    int
	PolicySource  string
	// TOTP
	TotpEnabled bool
	// Unauthenticated response status ("unauthStatus")
	UnauthStatus    int
	UnauthStatusSet bool
	// Panel SSL
	PanelSsl      bool
	PanelSslKnown bool
	CookieSecure  bool
	// AuthDisabled mirrors NEBULA_AUTH_DISABLED=1 (test env).
	AuthDisabled bool
}

// hostSecurityPolicy reads host-side security settings defensively.
func (a *App) hostSecurityPolicy(ctx context.Context) HostSecurityPolicy {
	pol := HostSecurityPolicy{UnauthStatus: 401}
	if ctx == nil {
		ctx = context.Background()
	}
	db := a.currentDB()
	if db == nil {
		return pol
	}

	// 1. System settings center document.
	doc := a.readKVMap(ctx, db, "systemSettings")
	if doc == nil {
		doc = a.readKVMap(ctx, db, "system_center")
	}
	if doc == nil {
		doc = a.readKVMap(ctx, db, "systemCenter")
	}
	if doc != nil {
		sec := mapAt(doc, "security")
		if sec == nil {
			sec = doc
		}
		ui := mapAt(doc, "ui")
		general := mapAt(doc, "general")
		if pol.MinLength == 0 {
			pol.MinLength = firstInt(sec, "passwordMinLength", "minPasswordLength", "passwordLength", "minLength")
		}
		if pol.MinLength == 0 {
			if pp := mapAt(sec, "passwordPolicy"); pp != nil {
				pol.MinLength = firstInt(pp, "minLength", "minLen", "length")
			}
		}
		if pol.Complexity == 0 {
			pol.Complexity = firstInt(sec, "passwordComplexity", "complexity", "passwordClasses", "complexityLevel")
		}
		if pol.Complexity == 0 {
			if pp := mapAt(sec, "passwordPolicy"); pp != nil {
				pol.Complexity = firstInt(pp, "classes", "level", "complexityLevel", "minClass")
			}
		}
		if v, ok := firstIntOK(sec, "unauthStatus", "unauthorizedStatus", "unauthStatusCode"); ok {
			pol.UnauthStatus = v
			pol.UnauthStatusSet = true
		} else if v, ok := firstIntOK(doc, "unauthStatus"); ok {
			pol.UnauthStatus = v
			pol.UnauthStatusSet = true
		} else if v, ok := firstIntOK(general, "unauthStatus"); ok {
			pol.UnauthStatus = v
			pol.UnauthStatusSet = true
		}
		if b, ok := firstBool(sec, "panelSsl", "sslEnabled", "panelSSL", "https"); ok {
			pol.PanelSsl = b
			pol.PanelSslKnown = true
		} else if b, ok := firstBool(ui, "panelSsl"); ok {
			pol.PanelSsl = b
			pol.PanelSslKnown = true
		}
		if b, ok := firstBool(sec, "totpEnabled"); ok && b {
			pol.TotpEnabled = true
		}
		if totp := mapAt(sec, "totp"); totp != nil {
			if b, ok := firstBool(totp, "enabled"); ok && b {
				pol.TotpEnabled = true
			}
		}
		if b, ok := firstBool(doc, "cookieSecure"); ok && b {
			pol.CookieSecure = true
		}
	}

	// 2. kv["auth.totp"]: {enabled, secretEnc}.
	if !pol.TotpEnabled {
		if totp := a.readKVMap(ctx, db, "auth.totp"); totp != nil {
			if b, _ := firstBool(totp, "enabled"); b {
				pol.TotpEnabled = true
			}
		}
	}

	// 3. kv["auth.password_policy"]: {minLen, complexityLevel}.
	if pp := a.readKVMap(ctx, db, "auth.password_policy"); pp != nil {
		if pol.MinLength == 0 {
			pol.MinLength = firstInt(pp, "minLen", "minLength")
		}
		if pol.Complexity == 0 {
			pol.Complexity = firstInt(pp, "complexityLevel", "classes", "level")
		}
	}

	// 4. settings table key "passwordPolicy".
	if row := a.readSettingsRow(ctx, db, "passwordPolicy"); row != nil {
		if b, ok := firstBool(row, "enabled"); ok && b {
			pol.PolicyEnabled = true
		}
		if pol.MinLength == 0 {
			pol.MinLength = firstInt(row, "minLength", "minLen")
		}
		if pol.Complexity == 0 {
			pol.Complexity = firstInt(row, "classes", "complexity", "level")
		}
	}

	// 5. ss_settings["password_policy"] (plugin-local policy; authoritative if set).
	var local PasswordPolicy
	if a.settingJSON(ctx, "password_policy", &local) {
		if local.Enabled || local.MinLength > 0 || local.Classes > 0 {
			pol.PolicyEnabled = local.Enabled || pol.PolicyEnabled
			if local.MinLength > 0 {
				pol.MinLength = local.MinLength
			}
			if local.Classes > 0 {
				pol.Complexity = local.Classes
			}
			pol.PolicySource = "ss_settings"
		}
	}
	if pol.PolicySource == "" && (pol.MinLength > 0 || pol.Complexity > 0) {
		pol.PolicySource = "host"
	}

	return pol
}

// readKVMap loads a JSON object from the host kv table (nil when missing).
func (a *App) readKVMap(ctx context.Context, db interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}, key string) map[string]any {
	rows, err := db.QueryContext(ctx, `SELECT value FROM kv WHERE key=?`, key)
	if err != nil {
		return nil
	}
	defer rows.Close()
	if !rows.Next() {
		return nil
	}
	var raw string
	if rows.Scan(&raw) != nil || strings.TrimSpace(raw) == "" {
		return nil
	}
	var m map[string]any
	if json.Unmarshal([]byte(raw), &m) != nil {
		return nil
	}
	return m
}

// readSettingsRow loads a JSON object from the host settings table (nil when missing).
func (a *App) readSettingsRow(ctx context.Context, db interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}, key string) map[string]any {
	rows, err := db.QueryContext(ctx, `SELECT value FROM settings WHERE key=?`, key)
	if err != nil {
		return nil
	}
	defer rows.Close()
	if !rows.Next() {
		return nil
	}
	var raw string
	if rows.Scan(&raw) != nil || strings.TrimSpace(raw) == "" {
		return nil
	}
	var m map[string]any
	if json.Unmarshal([]byte(raw), &m) != nil {
		return nil
	}
	return m
}

func mapAt(m map[string]any, key string) map[string]any {
	if m == nil {
		return nil
	}
	if v, ok := m[key]; ok {
		if mm, ok := v.(map[string]any); ok {
			return mm
		}
	}
	return nil
}

func asInt(v any) (int, bool) {
	switch n := v.(type) {
	case float64:
		return int(n), true
	case int:
		return n, true
	case int64:
		return int(n), true
	case json.Number:
		if i, err := n.Int64(); err == nil {
			return int(i), true
		}
	case string:
		var i int
		if _, err := fmt.Sscanf(strings.TrimSpace(n), "%d", &i); err == nil {
			return i, true
		}
	}
	return 0, false
}

func asBool(v any) (bool, bool) {
	switch b := v.(type) {
	case bool:
		return b, true
	case string:
		s := strings.ToLower(strings.TrimSpace(b))
		return s == "true" || s == "1" || s == "yes", true
	case float64:
		return b != 0, true
	}
	return false, false
}

func firstInt(m map[string]any, keys ...string) int {
	v, _ := firstIntOK(m, keys...)
	return v
}

func firstIntOK(m map[string]any, keys ...string) (int, bool) {
	if m == nil {
		return 0, false
	}
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if n, ok := asInt(v); ok {
				return n, true
			}
		}
	}
	return 0, false
}

func firstBool(m map[string]any, keys ...string) (bool, bool) {
	if m == nil {
		return false, false
	}
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if b, ok := asBool(v); ok {
				return b, true
			}
		}
	}
	return false, false
}
