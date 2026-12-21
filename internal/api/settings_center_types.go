package api

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/auth"
	"github.com/nebula-console/nebula/internal/crypto"
	"github.com/nebula-console/nebula/internal/store"
)

/* ---------------- typed settings document ---------------- */

// GeneralSettings is the "general" section (常用设置 / 面板设置).
type GeneralSettings struct {
	Alias                 string   `json:"alias"`
	MenuTitle             string   `json:"menuTitle"`
	Port                  int      `json:"port"`
	HiddenMenu            []string `json:"hiddenMenu"`
	SafeEntry             string   `json:"safeEntry"`
	DeveloperMode         bool     `json:"developerMode"`
	APIEnabled            bool     `json:"apiEnabled"`
	BindDomain            string   `json:"bindDomain"`
	AllowIPAccess         bool     `json:"allowIPAccess"`
	LoginLocationHint     bool     `json:"loginLocationHint"`
	SessionTimeoutMinutes int      `json:"sessionTimeoutMinutes"`
	DefaultSiteDir        string   `json:"defaultSiteDir"`
	DefaultBackupDir      string   `json:"defaultBackupDir"`
	ServerIP              string   `json:"serverIP"`
	Timezone              string   `json:"timezone"`
	PanelSSL              bool     `json:"panelSsl"`
}

// SecuritySettings is the "security" section (安全设置).
type SecuritySettings struct {
	SecurityAlerts        bool     `json:"securityAlerts"`
	AlertMethods          []string `json:"alertMethods"`
	BasicAuthEnabled      bool     `json:"basicAuthEnabled"`
	BasicAuthUser         string   `json:"basicAuthUser"`
	BasicAuthPasswordEnc  string   `json:"-"`
	HasBasicAuthPassword  bool     `json:"hasBasicAuthPassword"`
	PasswordComplexity    bool     `json:"passwordComplexity"`
	PasswordMinLength     int      `json:"passwordMinLength"`
	PasswordMinClasses    int      `json:"passwordMinClasses"`
	PasswordExpireDays    int      `json:"passwordExpireDays"`
	AllowedIPs            []string `json:"allowedIPs"`
	UnauthenticatedStatus int      `json:"unauthenticatedStatus"`
	UserAgentMode         string   `json:"userAgentMode"`
	UserAgentList         []string `json:"userAgentList"`
	// Reserved for future releases (stored as false, shown disabled in UI).
	RegionRestriction  bool `json:"regionRestriction"`
	DeviceVerification bool `json:"deviceVerification"`
}

// UISettings is the "ui" section (界面设置). Stored separately from settings.ui
// (which remains the legacy UI-prefs store used by lib/ui-prefs.ts).
type UISettings struct {
	Theme          string `json:"theme"`
	Accent         string `json:"accent"`
	AccentCustom   string `json:"accentCustom"`
	Logo           string `json:"logo"`
	Favicon        string `json:"favicon"`
	SidebarEnabled bool   `json:"sidebarEnabled"`
	SidebarScheme  string `json:"sidebarScheme"`
	SidebarCustom  string `json:"sidebarCustom"`
}

// AlertSettings is the "alerts" section (告警通知设置).
type AlertSettings struct {
	WebhookURL       string `json:"webhookUrl"`
	WebhookSecretEnc string `json:"-"`
	HasSecret        bool   `json:"hasSecret"`
}

// BackupSettings is the "backup" section (备份目录设置).
type BackupSettings struct {
	Dir string `json:"dir"`
}

// SystemSettings is the full System Settings Center document persisted under kv key systemSettings.
type SystemSettings struct {
	General  GeneralSettings  `json:"general"`
	Security SecuritySettings `json:"security"`
	UI       UISettings       `json:"ui"`
	Alerts   AlertSettings    `json:"alerts"`
	Backup   BackupSettings   `json:"backup"`
}

/* ---------------- runtime snapshot ---------------- */

type ipMatcher struct {
	single net.IP
	net    *net.IPNet
	start  net.IP
	end    net.IP
}

type sysRuntime struct {
	settings     SystemSettings
	basicPass    string
	webhookSec   string
	allowedIPs   []ipMatcher
	allowedRaw   []string
	startupPort  int
	restartPort  int // >0 when a restart to this port has been requested
	lastReloadAt time.Time
}

type settingsCenterState struct {
	mu      sync.RWMutex
	rt      sysRuntime
	restart chan int
}

/* ---------------- defaults ---------------- */

func defaultSystemSettings(cfgPort int) SystemSettings {
	if cfgPort <= 0 {
		cfgPort = 3000
	}
	return SystemSettings{
		General: GeneralSettings{
			Alias:                 "",
			MenuTitle:             "",
			Port:                  cfgPort,
			HiddenMenu:            []string{},
			SafeEntry:             "",
			DeveloperMode:         false,
			APIEnabled:            true,
			BindDomain:            "",
			AllowIPAccess:         false,
			LoginLocationHint:     true,
			SessionTimeoutMinutes: 1440,
			DefaultSiteDir:        "/www/wwwroot",
			DefaultBackupDir:      "",
			ServerIP:              "",
			Timezone:              "Asia/Shanghai",
			PanelSSL:              false,
		},
		Security: SecuritySettings{
			SecurityAlerts:        true,
			AlertMethods:          []string{"inbox"},
			BasicAuthEnabled:      false,
			BasicAuthUser:         "admin",
			PasswordComplexity:    false,
			PasswordMinLength:     8,
			PasswordMinClasses:    3,
			PasswordExpireDays:    0,
			AllowedIPs:            []string{},
			UnauthenticatedStatus: 401,
			UserAgentMode:         "off",
			UserAgentList:         []string{},
			RegionRestriction:     false,
			DeviceVerification:    false,
		},
		UI: UISettings{
			Theme:          "dark",
			Accent:         "cyan",
			AccentCustom:   "#22d3ee",
			Logo:           "",
			Favicon:        "",
			SidebarEnabled: false,
			SidebarScheme:  "slate",
			SidebarCustom:  "#0f172a",
		},
		Alerts: AlertSettings{},
		Backup: BackupSettings{Dir: ""},
	}
}

/* ---------------- persisted doc shape (keeps encrypted secrets) ---------------- */

type persistedSystemSettings struct {
	General  GeneralSettings `json:"general"`
	Security struct {
		SecurityAlerts        bool     `json:"securityAlerts"`
		AlertMethods          []string `json:"alertMethods"`
		BasicAuthEnabled      bool     `json:"basicAuthEnabled"`
		BasicAuthUser         string   `json:"basicAuthUser"`
		BasicAuthPasswordEnc  string   `json:"basicAuthPasswordEnc"`
		PasswordComplexity    bool     `json:"passwordComplexity"`
		PasswordMinLength     int      `json:"passwordMinLength"`
		PasswordMinClasses    int      `json:"passwordMinClasses"`
		PasswordExpireDays    int      `json:"passwordExpireDays"`
		AllowedIPs            []string `json:"allowedIPs"`
		UnauthenticatedStatus int      `json:"unauthenticatedStatus"`
		UserAgentMode         string   `json:"userAgentMode"`
		UserAgentList         []string `json:"userAgentList"`
		RegionRestriction     bool     `json:"regionRestriction"`
		DeviceVerification    bool     `json:"deviceVerification"`
	} `json:"security"`
	UI     UISettings `json:"ui"`
	Alerts struct {
		WebhookURL       string `json:"webhookUrl"`
		WebhookSecretEnc string `json:"webhookSecretEnc"`
	} `json:"alerts"`
	Backup BackupSettings `json:"backup"`
}

/* ---------------- load / save / snapshot ---------------- */

// initSettingsCenter initializes the in-memory cache and restart channel.
func (s *Server) initSettingsCenter() {
	s.sys = &settingsCenterState{restart: make(chan int, 1)}
	s.reloadSystemSettings()
}

// RestartCh returns the channel that receives a new port when the admin requests a
// "save & restart" (consumed by cmd/nebula/main.go). nil when settings were not initialized.
func (s *Server) RestartCh() <-chan int {
	if s.sys == nil {
		return nil
	}
	return s.sys.restart
}

// RequestRestart asks the process supervisor (main.go) to re-listen on port.
func (s *Server) RequestRestart(port int) bool {
	if s.sys == nil || port <= 0 {
		return false
	}
	select {
	case s.sys.restart <- port:
		s.setRestartPending(port)
		return true
	default:
		return false
	}
}

func (s *Server) setRestartPending(port int) {
	s.sys.mu.Lock()
	s.sys.rt.restartPort = port
	s.sys.mu.Unlock()
}

func (s *Server) clearRestartPending() {
	if s.sys == nil {
		return
	}
	s.sys.mu.Lock()
	s.sys.rt.restartPort = 0
	s.sys.mu.Unlock()
}

// reloadSystemSettings loads the persisted document into the runtime snapshot and
// applies derived auth policy. Called on init and after every successful save.
func (s *Server) reloadSystemSettings() {
	if s.sys == nil {
		return
	}
	cfgPort := 0
	if s.Cfg != nil {
		cfgPort = s.Cfg.Port
	}
	def := defaultSystemSettings(cfgPort)
	// Start from defaults as a generic map, overlay persisted keys (deep merge),
	// then decode into the persisted struct. This keeps newly added fields at
	// their defaults while honoring explicit false / empty values from storage.
	baseMap := map[string]any{}
	_ = json.Unmarshal(settingsJSONBytes(def), &baseMap)
	raw := map[string]any(nil)
	if s.DB != nil {
		raw = s.DB.GetSystemSettingsRaw()
	}
	mergedMap := deepMergeMaps(baseMap, raw)
	var merged persistedSystemSettings
	_ = json.Unmarshal(settingsJSONBytes(mergedMap), &merged)
	merged = mergePersistedDefaults(merged, def)
	if merged.General.SessionTimeoutMinutes <= 0 {
		merged.General.SessionTimeoutMinutes = def.General.SessionTimeoutMinutes
	}
	if merged.Security.PasswordMinLength < auth.MinPasswordLen {
		merged.Security.PasswordMinLength = def.Security.PasswordMinLength
	}
	// persisted document uses passwords fields with different names; copy defaults carefully.
	sec := SecuritySettings{
		SecurityAlerts:        merged.Security.SecurityAlerts,
		AlertMethods:          merged.Security.AlertMethods,
		BasicAuthEnabled:      merged.Security.BasicAuthEnabled,
		BasicAuthUser:         merged.Security.BasicAuthUser,
		BasicAuthPasswordEnc:  merged.Security.BasicAuthPasswordEnc,
		HasBasicAuthPassword:  merged.Security.BasicAuthPasswordEnc != "",
		PasswordComplexity:    merged.Security.PasswordComplexity,
		PasswordMinLength:     merged.Security.PasswordMinLength,
		PasswordMinClasses:    merged.Security.PasswordMinClasses,
		PasswordExpireDays:    merged.Security.PasswordExpireDays,
		AllowedIPs:            merged.Security.AllowedIPs,
		UnauthenticatedStatus: merged.Security.UnauthenticatedStatus,
		UserAgentMode:         merged.Security.UserAgentMode,
		UserAgentList:         merged.Security.UserAgentList,
		RegionRestriction:     merged.Security.RegionRestriction,
		DeviceVerification:    merged.Security.DeviceVerification,
	}
	alerts := AlertSettings{
		WebhookURL:       merged.Alerts.WebhookURL,
		WebhookSecretEnc: merged.Alerts.WebhookSecretEnc,
		HasSecret:        merged.Alerts.WebhookSecretEnc != "",
	}
	ss := SystemSettings{
		General:  merged.General,
		Security: sec,
		UI:       merged.UI,
		Alerts:   alerts,
		Backup:   merged.Backup,
	}
	rt := sysRuntime{
		settings:     ss,
		startupPort:  cfgPort,
		lastReloadAt: time.Now(),
		allowedRaw:   append([]string{}, ss.Security.AllowedIPs...),
	}
	rt.allowedIPs = parseIPMatchers(ss.Security.AllowedIPs)
	rt.basicPass = decryptOrEmpty(ss.Security.BasicAuthPasswordEnc)
	rt.webhookSec = decryptOrEmpty(ss.Alerts.WebhookSecretEnc)

	s.sys.mu.Lock()
	rt.restartPort = s.sys.rt.restartPort
	s.sys.rt = rt
	s.sys.mu.Unlock()

	s.applyAuthPolicy(ss.Security, ss.General)
}

// mergePersistedDefaults fills unset fields from defaults.
func mergePersistedDefaults(d persistedSystemSettings, def SystemSettings) persistedSystemSettings {
	g := d.General
	if g.Port <= 0 {
		g.Port = def.General.Port
	}
	if g.HiddenMenu == nil {
		g.HiddenMenu = []string{}
	}
	if strings.TrimSpace(g.Timezone) == "" {
		g.Timezone = def.General.Timezone
	}
	if g.SessionTimeoutMinutes <= 0 {
		g.SessionTimeoutMinutes = def.General.SessionTimeoutMinutes
	}
	if strings.TrimSpace(g.DefaultSiteDir) == "" && g.DefaultSiteDir == "" {
		// keep explicit empty only if user cleared? empty defaults to /www/wwwroot
		g.DefaultSiteDir = def.General.DefaultSiteDir
	}
	d.General = g

	se := d.Security
	if len(se.AlertMethods) == 0 {
		se.AlertMethods = def.Security.AlertMethods
	}
	if strings.TrimSpace(se.BasicAuthUser) == "" {
		se.BasicAuthUser = def.Security.BasicAuthUser
	}
	if se.PasswordMinLength < auth.MinPasswordLen {
		se.PasswordMinLength = def.Security.PasswordMinLength
	}
	if se.PasswordMinClasses < 1 || se.PasswordMinClasses > 4 {
		se.PasswordMinClasses = def.Security.PasswordMinClasses
	}
	if se.UnauthenticatedStatus == 0 {
		se.UnauthenticatedStatus = def.Security.UnauthenticatedStatus
	}
	if se.UserAgentMode == "" {
		se.UserAgentMode = def.Security.UserAgentMode
	}
	if se.AllowedIPs == nil {
		se.AllowedIPs = []string{}
	}
	if se.UserAgentList == nil {
		se.UserAgentList = []string{}
	}
	d.Security = se

	u := d.UI
	if u.Theme == "" {
		u.Theme = def.UI.Theme
	}
	if u.Accent == "" {
		u.Accent = def.UI.Accent
	}
	if u.AccentCustom == "" {
		u.AccentCustom = def.UI.AccentCustom
	}
	if u.SidebarScheme == "" {
		u.SidebarScheme = def.UI.SidebarScheme
	}
	if u.SidebarCustom == "" {
		u.SidebarCustom = def.UI.SidebarCustom
	}
	d.UI = u
	if d.Backup.Dir == "" {
		d.Backup.Dir = def.Backup.Dir
	}
	return d
}

func deepMergeMaps(base, overlay map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range base {
		out[k] = v
	}
	for k, v := range overlay {
		if ov, ok := v.(map[string]any); ok {
			if bv, ok2 := out[k].(map[string]any); ok2 {
				out[k] = deepMergeMaps(bv, ov)
				continue
			}
		}
		out[k] = v
	}
	return out
}

func decryptOrEmpty(enc string) string {
	if enc == "" {
		return ""
	}
	plain, err := crypto.DecryptSecret(enc)
	if err != nil {
		return ""
	}
	return plain
}

// applyAuthPolicy pushes password / session policy to the auth manager (no-op when auth disabled).
func (s *Server) applyAuthPolicy(sec SecuritySettings, gen GeneralSettings) {
	if s.auth == nil {
		return
	}
	pol := auth.PasswordPolicy{
		ComplexityEnabled: sec.PasswordComplexity,
		MinLength:         sec.PasswordMinLength,
		MinClasses:        sec.PasswordMinClasses,
		ExpireDays:        sec.PasswordExpireDays,
	}
	if gen.SessionTimeoutMinutes > 0 {
		pol.IdleTimeout = time.Duration(gen.SessionTimeoutMinutes) * time.Minute
	}
	s.auth.SetPolicy(pol)
}

func (s *Server) sysSnapshot() sysRuntime {
	if s.sys == nil {
		return sysRuntime{settings: defaultSystemSettings(3000)}
	}
	s.sys.mu.RLock()
	defer s.sys.mu.RUnlock()
	return s.sys.rt
}

func (s *Server) updateSysRuntime(fn func(rt *sysRuntime)) {
	if s.sys == nil {
		return
	}
	s.sys.mu.Lock()
	fn(&s.sys.rt)
	s.sys.mu.Unlock()
}

/* ---------------- validation helpers ---------------- */

var hexColorRe = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

var safeEntryRe = regexp.MustCompile(`^/[A-Za-z0-9_-]{1,64}$`)

var hostRe = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?(:[0-9]{1,5})?$`)

var timezoneRe = regexp.MustCompile(`^[A-Za-z0-9_+\-/]{1,64}$`)

var allowedHiddenMenus = map[string]bool{
	"hub": true, "dashboard": true, "terminal": true, "files": true, "software": true,
	"storage": true, "forwards": true, "batch": true, "snippets": true, "audit": true, "plugins": true,
}

var validAlertEvents = []string{
	"login_failed", "login_success", "config_change", "api_toggle", "audit_clear",
	"password_change", "token_change", "security_alert",
}

var validAlertMethods = map[string]bool{"inbox": true, "webhook": true}

var validLogoTokens = []string{"data:image/svg+xml;base64,", "data:image/png;base64,", "data:image/jpeg;base64,", "data:image/webp;base64,"}
var validFaviconTokens = []string{"data:image/svg+xml;base64,", "data:image/png;base64,", "data:image/x-icon;base64,", "data:image/vnd.microsoft.icon;base64,", "data:image/ico;base64,"}

const (
	maxLogoDataURLBytes    = 256 << 10
	maxFaviconDataURLBytes = 128 << 10
)

func validateDataURL(name, v string, prefixes []string, maxLen int) error {
	if v == "" {
		return nil
	}
	if len(v) > maxLen {
		return fmt.Errorf("%s 文件过大（编码后不能超过 %d KB）", name, maxLen/1024)
	}
	ok := false
	for _, p := range prefixes {
		if strings.HasPrefix(v, p) {
			ok = true
			payload := strings.TrimPrefix(v, p)
			if payload == "" {
				return fmt.Errorf("%s 内容为空", name)
			}
			if _, err := base64.StdEncoding.DecodeString(payload); err != nil {
				return fmt.Errorf("%s 不是合法的 Base64 图片", name)
			}
			if name == "网站图标" && strings.HasPrefix(v, "data:image/svg+xml") {
				// allow SVG icons
			}
			break
		}
	}
	if !ok {
		return fmt.Errorf("%s 格式不支持（Logo 支持 SVG/PNG/JPEG/WebP，图标支持 ICO/PNG/SVG）", name)
	}
	return nil
}

func validateSystemSettings(ss *SystemSettings, existingBasicEnc, existingWebhookEnc string, basicPasswordInput, webhookSecretInput string, clearBasicPass, clearWebhookSecret bool) error {
	g := &ss.General
	g.Alias = strings.TrimSpace(g.Alias)
	g.MenuTitle = strings.TrimSpace(g.MenuTitle)
	if len([]rune(g.Alias)) > 64 {
		return fmt.Errorf("面板别名不能超过 64 个字符")
	}
	if len([]rune(g.MenuTitle)) > 64 {
		return fmt.Errorf("左侧菜单标题不能超过 64 个字符")
	}
	if g.Port < 1024 || g.Port > 65535 {
		return fmt.Errorf("面板端口范围需在 1024 - 65535 之间")
	}
	// hidden menu: validate + dedupe
	seen := map[string]bool{}
	hm := make([]string, 0, len(g.HiddenMenu))
	for _, k := range g.HiddenMenu {
		k = strings.TrimSpace(k)
		if k == "" || seen[k] {
			continue
		}
		if !allowedHiddenMenus[k] {
			return fmt.Errorf("未知的菜单项：%s", k)
		}
		seen[k] = true
		hm = append(hm, k)
	}
	g.HiddenMenu = hm
	g.SafeEntry = strings.TrimSpace(g.SafeEntry)
	if g.SafeEntry != "" {
		if !safeEntryRe.MatchString(g.SafeEntry) {
			return fmt.Errorf("安全入口格式不正确（需以 / 开头，仅含字母、数字、下划线、短横线，最长 64 位）")
		}
		lower := strings.ToLower(g.SafeEntry)
		for _, reserved := range []string{"/api", "/ws", "/assets", "/metrics", "/icon", "/favicon"} {
			if lower == reserved || strings.HasPrefix(lower, reserved+"/") {
				return fmt.Errorf("安全入口不能使用系统保留路径 %s", reserved)
			}
		}
		if strings.Contains(g.SafeEntry, "//") {
			return fmt.Errorf("安全入口格式不正确")
		}
	}
	g.BindDomain = strings.ToLower(strings.TrimSpace(g.BindDomain))
	if g.BindDomain != "" {
		if len(g.BindDomain) > 253 || !hostRe.MatchString(g.BindDomain) {
			return fmt.Errorf("绑定域名格式不正确（例如 panel.example.com）")
		}
	}
	if g.SessionTimeoutMinutes < 1 || g.SessionTimeoutMinutes > 30*24*60 {
		return fmt.Errorf("超时时间需在 1 分钟到 43200 分钟（30 天）之间")
	}
	for _, pair := range []struct{ name, val string }{
		{"默认建站目录", g.DefaultSiteDir}, {"默认备份目录", g.DefaultBackupDir},
	} {
		v := strings.TrimSpace(pair.val)
		if v != "" {
			if len(v) > 512 || !strings.HasPrefix(v, "/") || strings.Contains(v, "..") || strings.ContainsAny(v, "\x00\n\r") {
				return fmt.Errorf("%s 必须是绝对路径且不能包含 ..", pair.name)
			}
		}
	}
	g.DefaultSiteDir = strings.TrimSpace(g.DefaultSiteDir)
	g.DefaultBackupDir = strings.TrimSpace(g.DefaultBackupDir)
	g.ServerIP = strings.TrimSpace(g.ServerIP)
	if len(g.ServerIP) > 128 {
		return fmt.Errorf("服务器 IP 过长")
	}
	if g.ServerIP != "" && net.ParseIP(g.ServerIP) == nil && !hostRe.MatchString(g.ServerIP) {
		return fmt.Errorf("服务器 IP 格式不正确")
	}
	g.Timezone = strings.TrimSpace(g.Timezone)
	if g.Timezone == "" {
		g.Timezone = "Asia/Shanghai"
	}
	if !timezoneRe.MatchString(g.Timezone) {
		return fmt.Errorf("服务器时区格式不正确（例如 Asia/Shanghai）")
	}

	sec := &ss.Security
	methods := make([]string, 0, len(sec.AlertMethods))
	seenM := map[string]bool{}
	for _, m := range sec.AlertMethods {
		m = strings.ToLower(strings.TrimSpace(m))
		if m == "" || seenM[m] {
			continue
		}
		if !validAlertMethods[m] {
			return fmt.Errorf("未知的告警方式：%s", m)
		}
		seenM[m] = true
		methods = append(methods, m)
	}
	if len(methods) == 0 {
		methods = []string{"inbox"}
	}
	sec.AlertMethods = methods
	sec.BasicAuthUser = strings.TrimSpace(sec.BasicAuthUser)
	if sec.BasicAuthUser == "" {
		sec.BasicAuthUser = "admin"
	}
	if len(sec.BasicAuthUser) > 64 || strings.ContainsAny(sec.BasicAuthUser, ":\r\n") {
		return fmt.Errorf("BasicAuth 用户名不合法（不超过 64 字符，不能包含冒号）")
	}
	if sec.PasswordMinLength < auth.MinPasswordLen || sec.PasswordMinLength > 64 {
		return fmt.Errorf("密码最小长度需在 8 - 64 之间")
	}
	if sec.PasswordMinClasses < 1 || sec.PasswordMinClasses > 4 {
		return fmt.Errorf("密码字符类别数需在 1 - 4 之间")
	}
	if sec.PasswordExpireDays < 0 || sec.PasswordExpireDays > 3650 {
		return fmt.Errorf("密码过期时间需在 0 - 3650 天之间（0 表示不过期）")
	}
	// allowed IPs
	ips := normalizeStringList(sec.AllowedIPs, 200)
	for _, raw := range ips {
		if _, err := parseIPMatcher(raw); err != nil {
			return fmt.Errorf("授权 IP 格式不正确：%s（支持单个 IP、CIDR 或区间 1.1.1.1-2.2.2.2）", raw)
		}
	}
	sec.AllowedIPs = ips
	switch sec.UnauthenticatedStatus {
	case 401, 404, 403:
	default:
		return fmt.Errorf("未认证响应状态仅支持 401、404 或 403")
	}
	sec.UserAgentMode = strings.ToLower(strings.TrimSpace(sec.UserAgentMode))
	switch sec.UserAgentMode {
	case "", "off":
		sec.UserAgentMode = "off"
	case "blacklist", "whitelist":
	default:
		return fmt.Errorf("User-Agent 限制模式仅支持 off / blacklist / whitelist")
	}
	uas := normalizeStringList(sec.UserAgentList, 100)
	for _, u := range uas {
		if len([]rune(u)) > 128 {
			return fmt.Errorf("User-Agent 规则不能超过 128 个字符")
		}
	}
	sec.UserAgentList = uas
	if sec.UserAgentMode != "off" && len(sec.UserAgentList) == 0 {
		return fmt.Errorf("开启 User-Agent 限制时请至少配置一条匹配规则")
	}
	if sec.UserAgentMode == "off" {
		sec.UserAgentList = []string{}
	}
	// secrets
	basicEnc := existingBasicEnc
	if clearBasicPass {
		basicEnc = ""
	}
	if basicPasswordInput != "" {
		if len(basicPasswordInput) < auth.MinPasswordLen || len(basicPasswordInput) > 256 {
			return fmt.Errorf("BasicAuth 密码长度需在 8 - 256 之间")
		}
		enc, err := crypto.EncryptSecret(basicPasswordInput)
		if err != nil {
			return fmt.Errorf("加密 BasicAuth 密码失败")
		}
		basicEnc = enc
	}
	if sec.BasicAuthEnabled && basicEnc == "" {
		return fmt.Errorf("开启 BasicAuth 认证前请设置 BasicAuth 密码（至少 8 位）")
	}
	sec.BasicAuthPasswordEnc = basicEnc
	sec.HasBasicAuthPassword = basicEnc != ""
	// Reserved features are always stored disabled.
	sec.RegionRestriction = false
	sec.DeviceVerification = false

	ui := &ss.UI
	ui.Theme = strings.ToLower(strings.TrimSpace(ui.Theme))
	switch ui.Theme {
	case "auto", "light", "dark":
	default:
		return fmt.Errorf("预设主题仅支持 auto / light / dark")
	}
	ui.Accent = strings.ToLower(strings.TrimSpace(ui.Accent))
	switch ui.Accent {
	case "cyan", "purple", "emerald", "pink", "sky", "amber", "custom":
	default:
		return fmt.Errorf("未知的颜色主题：%s", ui.Accent)
	}
	ui.AccentCustom = strings.TrimSpace(ui.AccentCustom)
	if ui.Accent == "custom" && !hexColorRe.MatchString(ui.AccentCustom) {
		return fmt.Errorf("自定义颜色需为 #RRGGBB 格式")
	}
	if ui.AccentCustom != "" && !hexColorRe.MatchString(ui.AccentCustom) {
		return fmt.Errorf("自定义颜色需为 #RRGGBB 格式")
	}
	if ui.AccentCustom == "" {
		ui.AccentCustom = "#22d3ee"
	}
	if err := validateDataURL("Logo", ui.Logo, validLogoTokens, maxLogoDataURLBytes*4/3+256); err != nil {
		return err
	}
	if len(ui.Logo) > maxLogoDataURLBytes*4/3+512 {
		return fmt.Errorf("Logo 文件过大（不能超过 256KB）")
	}
	if err := validateDataURL("网站图标", ui.Favicon, validFaviconTokens, maxFaviconDataURLBytes*4/3+256); err != nil {
		return err
	}
	if len(ui.Favicon) > maxFaviconDataURLBytes*4/3+512 {
		return fmt.Errorf("网站图标文件过大（不能超过 128KB）")
	}
	ui.SidebarScheme = strings.ToLower(strings.TrimSpace(ui.SidebarScheme))
	switch ui.SidebarScheme {
	case "slate", "white", "emerald", "cyan", "forest", "pink", "sky", "purple", "custom":
	default:
		return fmt.Errorf("未知的侧边栏配色方案：%s", ui.SidebarScheme)
	}
	ui.SidebarCustom = strings.TrimSpace(ui.SidebarCustom)
	if ui.SidebarScheme == "custom" && !hexColorRe.MatchString(ui.SidebarCustom) {
		return fmt.Errorf("侧边栏自定义颜色需为 #RRGGBB 格式")
	}
	if ui.SidebarCustom != "" && !hexColorRe.MatchString(ui.SidebarCustom) {
		return fmt.Errorf("侧边栏自定义颜色需为 #RRGGBB 格式")
	}
	if ui.SidebarCustom == "" {
		ui.SidebarCustom = "#0f172a"
	}

	al := &ss.Alerts
	al.WebhookURL = strings.TrimSpace(al.WebhookURL)
	if al.WebhookURL != "" {
		if len(al.WebhookURL) > 512 {
			return fmt.Errorf("Webhook URL 过长")
		}
		u, err := url.Parse(al.WebhookURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return fmt.Errorf("Webhook URL 必须是 http:// 或 https:// 开头的合法地址")
		}
	}
	whEnc := existingWebhookEnc
	if clearWebhookSecret {
		whEnc = ""
	}
	if webhookSecretInput != "" {
		if len(webhookSecretInput) > 128 {
			return fmt.Errorf("Webhook Secret 不能超过 128 个字符")
		}
		enc, err := crypto.EncryptSecret(webhookSecretInput)
		if err != nil {
			return fmt.Errorf("加密 Webhook Secret 失败")
		}
		whEnc = enc
	}
	al.WebhookSecretEnc = whEnc
	al.HasSecret = whEnc != ""

	bk := &ss.Backup
	bk.Dir = strings.TrimSpace(bk.Dir)
	if bk.Dir != "" {
		if len(bk.Dir) > 512 || !strings.HasPrefix(bk.Dir, "/") || strings.Contains(bk.Dir, "..") || strings.ContainsAny(bk.Dir, "\x00\n\r") {
			return fmt.Errorf("默认备份目录必须是绝对路径且不能包含 ..")
		}
	}
	// keep general.defaultBackupDir and backup.dir in sync
	if bk.Dir == "" && g.DefaultBackupDir != "" {
		bk.Dir = g.DefaultBackupDir
	}
	if g.DefaultBackupDir == "" && bk.Dir != "" {
		g.DefaultBackupDir = bk.Dir
	}
	return nil
}

func normalizeStringList(in []string, max int) []string {
	out := make([]string, 0, len(in))
	seen := map[string]bool{}
	for _, raw := range in {
		for _, part := range strings.FieldsFunc(raw, func(r rune) bool { return r == ',' || r == '，' || r == '\n' || r == '\r' || r == ';' }) {
			v := strings.TrimSpace(part)
			if v == "" || seen[v] {
				continue
			}
			seen[v] = true
			out = append(out, v)
			if len(out) >= max {
				return out
			}
		}
	}
	return out
}

func parseIPMatcher(raw string) (ipMatcher, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ipMatcher{}, fmt.Errorf("empty")
	}
	if strings.Contains(s, "/") {
		_, ipnet, err := net.ParseCIDR(s)
		if err != nil {
			return ipMatcher{}, err
		}
		return ipMatcher{net: ipnet}, nil
	}
	if i := strings.Index(s, "-"); i > 0 {
		a := net.ParseIP(strings.TrimSpace(s[:i]))
		b := net.ParseIP(strings.TrimSpace(s[i+1:]))
		if a == nil || b == nil || a.To4() == nil || b.To4() == nil {
			return ipMatcher{}, fmt.Errorf("bad range")
		}
		if bytesCompareIP(a.To4(), b.To4()) > 0 {
			return ipMatcher{}, fmt.Errorf("bad range order")
		}
		return ipMatcher{start: a.To4(), end: b.To4()}, nil
	}
	ip := net.ParseIP(s)
	if ip == nil {
		return ipMatcher{}, fmt.Errorf("bad ip")
	}
	return ipMatcher{single: ip}, nil
}

func bytesCompareIP(a, b net.IP) int {
	for i := range a {
		if a[i] < b[i] {
			return -1
		}
		if a[i] > b[i] {
			return 1
		}
	}
	return 0
}

func parseIPMatchers(list []string) []ipMatcher {
	out := make([]ipMatcher, 0, len(list))
	for _, raw := range list {
		if m, err := parseIPMatcher(raw); err == nil {
			out = append(out, m)
		}
	}
	return out
}

func (m ipMatcher) matches(ip net.IP) bool {
	if ip == nil {
		return false
	}
	if m.net != nil {
		return m.net.Contains(ip)
	}
	if m.single != nil {
		return m.single.Equal(ip)
	}
	if m.start != nil && m.end != nil {
		v4 := ip.To4()
		if v4 == nil {
			return false
		}
		return bytesCompareIP(v4, m.start) >= 0 && bytesCompareIP(v4, m.end) <= 0
	}
	return false
}

/* ---------------- document persistence helpers ---------------- */

// buildPersistedDoc converts a SystemSettings to the persisted JSON shape.
func buildPersistedDoc(ss SystemSettings) persistedSystemSettings {
	var d persistedSystemSettings
	d.General = ss.General
	d.Security.SecurityAlerts = ss.Security.SecurityAlerts
	d.Security.AlertMethods = ss.Security.AlertMethods
	d.Security.BasicAuthEnabled = ss.Security.BasicAuthEnabled
	d.Security.BasicAuthUser = ss.Security.BasicAuthUser
	d.Security.BasicAuthPasswordEnc = ss.Security.BasicAuthPasswordEnc
	d.Security.PasswordComplexity = ss.Security.PasswordComplexity
	d.Security.PasswordMinLength = ss.Security.PasswordMinLength
	d.Security.PasswordMinClasses = ss.Security.PasswordMinClasses
	d.Security.PasswordExpireDays = ss.Security.PasswordExpireDays
	d.Security.AllowedIPs = ss.Security.AllowedIPs
	d.Security.UnauthenticatedStatus = ss.Security.UnauthenticatedStatus
	d.Security.UserAgentMode = ss.Security.UserAgentMode
	d.Security.UserAgentList = ss.Security.UserAgentList
	d.Security.RegionRestriction = false
	d.Security.DeviceVerification = false
	d.UI = ss.UI
	d.Alerts.WebhookURL = ss.Alerts.WebhookURL
	d.Alerts.WebhookSecretEnc = ss.Alerts.WebhookSecretEnc
	d.Backup = ss.Backup
	return d
}

// persistSystemSettings writes the typed document to the store.
func (s *Server) persistSystemSettings(ss SystemSettings) error {
	d := buildPersistedDoc(ss)
	b, err := json.Marshal(d)
	if err != nil {
		return err
	}
	var raw map[string]any
	if err := json.Unmarshal(b, &raw); err != nil {
		return err
	}
	return s.DB.SaveSystemSettingsRaw(raw)
}

/* ---------------- public / internal views ---------------- */

// publicSettingsView strips secrets and returns only appearance/branding fields
// safe for unauthenticated pages (login screen).
func (s *Server) publicSettingsView() map[string]any {
	rt := s.sysSnapshot()
	ss := rt.settings
	return map[string]any{
		"general": map[string]any{
			"alias":             ss.General.Alias,
			"menuTitle":         ss.General.MenuTitle,
			"loginLocationHint": ss.General.LoginLocationHint,
			"developerMode":     ss.General.DeveloperMode,
			"safeEntry":         ss.General.SafeEntry,
		},
		"ui": map[string]any{
			"theme":          ss.UI.Theme,
			"accent":         ss.UI.Accent,
			"accentCustom":   ss.UI.AccentCustom,
			"logo":           ss.UI.Logo,
			"favicon":        ss.UI.Favicon,
			"sidebarEnabled": ss.UI.SidebarEnabled,
			"sidebarScheme":  ss.UI.SidebarScheme,
			"sidebarCustom":  ss.UI.SidebarCustom,
		},
	}
}

// settingsView returns the sanitized settings document for the admin UI.
func (s *Server) settingsView() map[string]any {
	ss := s.sysSnapshot().settings
	sec := ss.Security
	sec.BasicAuthPasswordEnc = ""
	sec.HasBasicAuthPassword = ss.Security.BasicAuthPasswordEnc != ""
	al := ss.Alerts
	al.WebhookSecretEnc = ""
	al.HasSecret = ss.Alerts.WebhookSecretEnc != ""
	return map[string]any{
		"general":  ss.General,
		"security": sec,
		"ui":       ss.UI,
		"alerts":   al,
		"backup":   ss.Backup,
	}
}

// effectiveView describes which settings are currently in force (and why not).
func (s *Server) effectiveView() map[string]any {
	rt := s.sysSnapshot()
	ss := rt.settings
	authOn := s.authEnabled()
	degraded := []string{}
	isDegraded := func(key, label string) {
		if !authOn {
			degraded = append(degraded, key+":"+label)
		}
	}
	effectivePort := ss.General.Port
	if s.Cfg != nil && s.Cfg.Port > 0 {
		effectivePort = s.Cfg.Port
	}
	restartPending := rt.restartPort
	passwordExpired := false
	passwordChangedAt := ""
	totpEnabled := false
	if s.auth != nil {
		passwordExpired = s.auth.PasswordExpired()
		if t := s.auth.PasswordChangedAt(); !t.IsZero() {
			passwordChangedAt = t.UTC().Format(time.RFC3339)
		}
		totpEnabled = s.auth.TotpEnabled()
	}
	if !authOn {
		isDegraded("basicAuth", "BasicAuth 认证")
		isDegraded("allowedIPs", "授权 IP")
		isDegraded("userAgent", "User-Agent 限制")
		isDegraded("totp", "动态口令认证")
		isDegraded("passwordComplexity", "密码复杂度验证")
		isDegraded("passwordExpireDays", "密码过期时间")
		isDegraded("unauthenticatedStatus", "未认证响应状态")
		isDegraded("securityAlerts", "面板安全告警")
		isDegraded("sessionTimeoutMinutes", "会话超时")
		isDegraded("tempAccess", "临时访问授权")
	}
	_, backupDir := s.backupDirInfo()
	secView := map[string]any{
		"securityAlerts":        ss.Security.SecurityAlerts,
		"alertMethods":          ss.Security.AlertMethods,
		"basicAuthEnabled":      ss.Security.BasicAuthEnabled && authOn,
		"basicAuthUser":         ss.Security.BasicAuthUser,
		"hasBasicAuthPassword":  ss.Security.BasicAuthPasswordEnc != "",
		"passwordComplexity":    ss.Security.PasswordComplexity && authOn,
		"passwordMinLength":     ss.Security.PasswordMinLength,
		"passwordMinClasses":    ss.Security.PasswordMinClasses,
		"passwordExpireDays":    ss.Security.PasswordExpireDays,
		"allowedIPsCount":       len(ss.Security.AllowedIPs),
		"allowedIPs":            ss.Security.AllowedIPs,
		"unauthenticatedStatus": ss.Security.UnauthenticatedStatus,
		"userAgentMode":         ss.Security.UserAgentMode,
		"userAgentList":         ss.Security.UserAgentList,
	}
	return map[string]any{
		"authEnabled":           authOn,
		"port":                  effectivePort,
		"portRestartPending":    restartPending,
		"restartPort":           restartPending,
		"safeEntry":             ss.General.SafeEntry,
		"bindDomain":            ss.General.BindDomain,
		"allowIPAccess":         ss.General.AllowIPAccess,
		"apiEnabled":            ss.General.APIEnabled,
		"developerMode":         ss.General.DeveloperMode,
		"loginLocationHint":     ss.General.LoginLocationHint,
		"sessionTimeoutMinutes": ss.General.SessionTimeoutMinutes,
		"totpEnabled":           totpEnabled,
		"passwordExpired":       passwordExpired,
		"passwordChangedAt":     passwordChangedAt,
		"backupDir":             backupDir,
		"secret":                secView,
		"degraded":              degraded,
	}
}

// backupDirInfo returns the current effective backup directory and its default.
func (s *Server) backupDirInfo() (string, string) {
	rt := s.sysSnapshot()
	dir := rt.settings.Backup.Dir
	dataDir := ""
	if s.Cfg != nil {
		dataDir = s.Cfg.DataDir
	}
	if dataDir == "" && s.DB != nil {
		dataDir = s.DB.DataDir
	}
	def := ""
	if dataDir != "" {
		def = store.BackupDir(dataDir)
	}
	if dir == "" {
		return def, def
	}
	return dir, def
}
