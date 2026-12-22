// Package plugins implements NEBULA Console's plugin system: manifest
// validation, installation (zip / URL / sample), persistence (KV), built-in
// plugin registry, sandboxed iframe panel metadata, sidecar process
// supervision and declarative contribution points (tools, snippets, themes,
// terminal menu).
package plugins

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
)

/* ---------------- manifest types ---------------- */

// Manifest is the plugin.json document (and the in-memory representation of a
// registered built-in plugin definition).
type Manifest struct {
	ID          string      `json:"id"`
	Name        string      `json:"name"`
	Version     string      `json:"version"`
	Description string      `json:"description,omitempty"`
	Author      string      `json:"author,omitempty"`
	Homepage    string      `json:"homepage,omitempty"`
	Icon        string      `json:"icon,omitempty"`
	Color       string      `json:"color,omitempty"`
	Category    string      `json:"category,omitempty"`
	Permissions []string    `json:"permissions,omitempty"`
	Contributes Contributes `json:"contributes,omitempty"`
	Backend     *Backend    `json:"backend,omitempty"`
	Frontend    *Frontend   `json:"frontend,omitempty"`
}

// Contributes groups declarative contribution points.
type Contributes struct {
	Panels       []PanelSpec        `json:"panels,omitempty"`
	Tools        []ToolSpec         `json:"tools,omitempty"`
	Snippets     []SnippetSpec      `json:"snippets,omitempty"`
	Themes       []ThemeSpec        `json:"themes,omitempty"`
	TerminalMenu []TerminalMenuSpec `json:"terminalMenu,omitempty"`
}

// PanelSpec describes a UI panel (iframe for external plugins, native for built-ins).
type PanelSpec struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
	Category    string `json:"category,omitempty"`
	Icon        string `json:"icon,omitempty"`
	Type        string `json:"type"`  // "iframe" | "native"
	Entry       string `json:"entry"` // iframe: relative html path; native: component key
	Order       int    `json:"order,omitempty"`
	FullBleed   bool   `json:"fullBleed,omitempty"`
}

// PanelCategoryLabels is the whitelist of panel categories used by the Feature Hub.
var PanelCategoryLabels = map[string]string{
	"core":      "核心",
	"hosts":     "主机与终端",
	"web":       "Web 服务",
	"data":      "数据与存储",
	"monitor":   "监控与安全",
	"extension": "扩展",
}

var panelCategoryOrder = []string{"core", "hosts", "web", "data", "monitor", "extension"}

// PanelDescriptionMaxRunes is the maximum rune length of a panel description.
const PanelDescriptionMaxRunes = 120

// ToolSpec mirrors installer.InstallerTool fields (Software Center tool catalog entry).
type ToolSpec struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Tagline     string `json:"tagline,omitempty"`
	Description string `json:"description,omitempty"`
	Category    string `json:"category,omitempty"`
	Icon        string `json:"icon,omitempty"`
	Color       string `json:"color,omitempty"`
	Bin         string `json:"bin"`
	VersionCmd  string `json:"versionCmd"`
	Method      string `json:"method"` // "npm" | "nvm" | "apt"
	Pkg         string `json:"pkg"`
	Featured    bool   `json:"featured,omitempty"`
	NeedsNode   bool   `json:"needsNode,omitempty"`
	NeedsSudo   bool   `json:"needsSudo,omitempty"`
	Eta         string `json:"eta,omitempty"`
	Note        string `json:"note,omitempty"`
}

// SnippetSpec is a read-only quick command contributed by a plugin.
type SnippetSpec struct {
	Name        string   `json:"name"`
	Command     string   `json:"command"`
	Description string   `json:"description,omitempty"`
	Category    string   `json:"category,omitempty"`
	Tags        []string `json:"tags,omitempty"`
}

// ThemeSpec is a terminal colour theme contributed by a plugin.
type ThemeSpec struct {
	ID      string            `json:"id"`
	Label   string            `json:"label"`
	Light   bool              `json:"light,omitempty"`
	Palette map[string]string `json:"palette"`
}

// TerminalMenuSpec is a terminal context-menu entry contributed by a plugin.
type TerminalMenuSpec struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Command     string `json:"command"`
	Description string `json:"description,omitempty"`
}

// Backend describes the plugin backend execution model.
type Backend struct {
	Mode           string            `json:"mode"` // "none" | "sidecar" | "native"
	Command        []string          `json:"command,omitempty"`
	Args           []string          `json:"args,omitempty"`
	Env            map[string]string `json:"env,omitempty"`
	HealthPath     string            `json:"healthPath,omitempty"`
	StartTimeoutMs int               `json:"startTimeoutMs,omitempty"`
}

// Frontend describes the plugin iframe entry document.
type Frontend struct {
	Entry string `json:"entry,omitempty"`
}

/* ---------------- validation ---------------- */

var (
	rePluginID   = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,40}$`)
	rePanelID    = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,40}$`)
	reVersion    = regexp.MustCompile(`^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$`)
	reColor      = regexp.MustCompile(`^(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{4}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8}|rgba?\(\s*[0-9.,%\s]+\))$`)
	reThemeHex   = regexp.MustCompile(`^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?([0-9a-fA-F]{2})?$`)
	reBin        = regexp.MustCompile(`^[A-Za-z0-9._+-]+$`)
	reVersionCmd = regexp.MustCompile(`^[A-Za-z0-9._+-]+( [A-Za-z0-9._+=/:@-]+)*$`)
	reNpmPkg     = regexp.MustCompile(`^(@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*(@[0-9A-Za-z][0-9A-Za-z._-]*)?$`)
	reNvmPkg     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/*-]*$`)
	reAptPkg     = regexp.MustCompile(`^[a-z0-9][a-z0-9+.-]*$`)
	reEnvKey     = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
	reHealthPath = regexp.MustCompile(`^/[A-Za-z0-9_./-]*$`)
)

// PermissionLabels is the whitelist of declarative permissions a plugin may request.
var PermissionLabels = map[string]string{
	"hosts:read":       "读取主机列表（名称/地址/分组）",
	"snippets:read":    "读取快捷命令",
	"terminal:write":   "向活动终端发送命令",
	"clipboard:write":  "写入剪贴板",
	"notifications":    "显示宿主 Toast 通知",
	"api:proxy":        "通过宿主代理访问插件 Sidecar 后端",
	"storage:read":     "读取网盘连接概览",
	"settings:read":    "读取界面设置",
	"network":          "由 Sidecar 发起外部网络请求",
	"ssh:exec":         "远程 SSH 执行命令",
	"hosts:write":      "修改主机记录",
	"bots:read":        "读取 Bots 数据",
	"bots:write":       "创建/修改 Bots 数据",
	"bots:run":         "触发 Bot 运行",
	"bots:approve":     "审批 Bot 权限请求",
	"bots:secrets":     "管理 Bot 凭据",
	"bots:admin":       "Bots 插件完整管理权限",
	"deploy:apps":      "发布与管理 AI 应用",
	"deploy:databases": "管理托管数据库与备份",
	"deploy:domains":   "绑定域名与签发 HTTPS 证书",
	"deploy:tokens":    "签发/撤销 AI 部署令牌",
}

// ToolCategoryLabels mirrors the Software Center tool categories.
var ToolCategoryLabels = map[string]string{
	"ai":              "AI 工具",
	"runtime":         "运行时",
	"package-manager": "包管理",
	"dev":             "开发工具",
	"ops":             "运维工具",
	"utility":         "系统工具",
}

var toolCategoryOrder = []string{"ai", "runtime", "package-manager", "dev", "ops", "utility"}

var allowedSidecarBinaries = map[string]bool{
	"node": true, "python3": true, "python": true, "sh": true, "bash": true, "deno": true, "bun": true,
}

var allowedThemeKeys = map[string]bool{
	"background": true, "foreground": true, "cursor": true, "cursorAccent": true,
	"selectionBackground": true, "selectionForeground": true, "selectionInactiveBackground": true,
	"black": true, "red": true, "green": true, "yellow": true, "blue": true, "magenta": true, "cyan": true, "white": true,
	"brightBlack": true, "brightRed": true, "brightGreen": true, "brightYellow": true,
	"brightBlue": true, "brightMagenta": true, "brightCyan": true, "brightWhite": true,
	"scrollbarSliderBackground": true, "scrollbarSliderHoverBackground": true, "scrollbarSliderActiveBackground": true,
}

var requiredThemeKeys = []string{
	"background", "foreground", "cursor", "cursorAccent", "selectionBackground",
	"black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
	"brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
}

// safeRelPath checks a relative path inside the plugin directory (no absolute
// paths, no traversal, no backslashes, no NUL).
func safeRelPath(p string) bool {
	if p == "" || strings.HasPrefix(p, "/") || strings.Contains(p, "\\") || strings.ContainsRune(p, 0) {
		return false
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

// ParseManifest unmarshals and validates a plugin.json document.
// builtin=true relaxes third-party restrictions (native backend/panel allowed).
func ParseManifest(data []byte, builtin bool) (*Manifest, error) {
	var m Manifest
	dec := json.NewDecoder(strings.NewReader(string(data)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&m); err != nil {
		return nil, errf(400, "plugin.json 不是合法的清单 JSON：%s", cleanJSONErr(err))
	}
	if err := ValidateManifest(&m, builtin); err != nil {
		return nil, err
	}
	return &m, nil
}

func cleanJSONErr(err error) string {
	msg := err.Error()
	if len(msg) > 200 {
		msg = msg[:200]
	}
	return msg
}

// ValidateManifest validates and normalizes a manifest in place.
func ValidateManifest(m *Manifest, builtin bool) error {
	if m == nil {
		return errf(400, "插件清单为空")
	}
	m.ID = strings.TrimSpace(m.ID)
	m.Name = strings.TrimSpace(m.Name)
	m.Version = strings.TrimSpace(m.Version)
	if !rePluginID.MatchString(m.ID) {
		return errf(400, "插件 id「%s」不合法：需匹配 ^[a-z0-9][a-z0-9-]{1,40}$", m.ID)
	}
	if m.Name == "" || len([]rune(m.Name)) > 80 {
		return errf(400, "插件名称不能为空且不超过 80 个字符")
	}
	if len([]rune(m.Description)) > 2000 {
		return errf(400, "插件描述不能超过 2000 个字符")
	}
	if m.Version == "" {
		return errf(400, "缺少 version 字段")
	}
	if !reVersion.MatchString(m.Version) {
		return errf(400, "版本号「%s」不合法：需为 主.次.修订 形式（如 1.0.0）", m.Version)
	}
	if m.Color != "" && !reColor.MatchString(m.Color) {
		return errf(400, "插件颜色「%s」不合法：需为十六进制颜色（如 #22d3ee）", m.Color)
	}
	if m.Homepage != "" && !strings.HasPrefix(m.Homepage, "http://") && !strings.HasPrefix(m.Homepage, "https://") {
		return errf(400, "homepage 需为 http(s) 链接")
	}
	if m.Icon == "" {
		m.Icon = "Puzzle"
	}
	if m.Color == "" {
		m.Color = "#22d3ee"
	}
	if m.Category == "" {
		m.Category = "utility"
	}
	// permissions
	seenPerm := map[string]bool{}
	for _, p := range m.Permissions {
		if _, ok := PermissionLabels[p]; !ok {
			return errf(400, "不支持的权限声明「%s」（可用：%s）", p, strings.Join(sortedPermissionKeys(), ", "))
		}
		if seenPerm[p] {
			return errf(400, "权限声明重复：%s", p)
		}
		seenPerm[p] = true
	}

	// contributes
	panelIDs := map[string]bool{}
	for i := range m.Contributes.Panels {
		p := &m.Contributes.Panels[i]
		p.ID = strings.TrimSpace(p.ID)
		p.Title = strings.TrimSpace(p.Title)
		if !rePanelID.MatchString(p.ID) {
			return errf(400, "面板 id「%s」不合法", p.ID)
		}
		if panelIDs[p.ID] {
			return errf(400, "面板 id 重复：%s", p.ID)
		}
		panelIDs[p.ID] = true
		if p.Title == "" {
			return errf(400, "面板「%s」缺少 title", p.ID)
		}
		p.Description = strings.TrimSpace(p.Description)
		if len([]rune(p.Description)) > PanelDescriptionMaxRunes {
			return errf(400, "面板「%s」的 description 不能超过 %d 个字符", p.ID, PanelDescriptionMaxRunes)
		}
		p.Category = strings.TrimSpace(p.Category)
		if p.Category == "" {
			p.Category = "extension"
		}
		if _, ok := PanelCategoryLabels[p.Category]; !ok {
			return errf(400, "面板「%s」的 category「%s」不受支持（可用：%s）", p.ID, p.Category, strings.Join(panelCategoryOrder, "/"))
		}
		if p.Icon == "" {
			p.Icon = "Puzzle"
		}
		if p.Order == 0 {
			p.Order = 50
		}
		switch p.Type {
		case "iframe":
			if !safeRelPath(p.Entry) || !strings.HasSuffix(strings.ToLower(p.Entry), ".html") {
				return errf(400, "iframe 面板「%s」的 entry 必须是插件目录内的相对 .html 路径", p.ID)
			}
		case "native":
			if !builtin {
				return errf(400, "第三方插件不支持 native 面板类型（仅内置插件可用）")
			}
			if strings.TrimSpace(p.Entry) == "" {
				return errf(400, "native 面板「%s」缺少组件入口 entry", p.ID)
			}
		case "":
			return errf(400, "面板「%s」缺少 type（iframe 或 native）", p.ID)
		default:
			return errf(400, "面板「%s」的 type「%s」不受支持（仅支持 iframe）", p.ID, p.Type)
		}
		if p.FullBleed && !(builtin && p.Type == "native") {
			return errf(400, "面板「%s」不支持 fullBleed：仅内置插件的 native 面板可用", p.ID)
		}
	}

	toolIDs := map[string]bool{}
	for i := range m.Contributes.Tools {
		t := &m.Contributes.Tools[i]
		if err := normalizeToolSpec(t); err != nil {
			return err
		}
		if toolIDs[t.ID] {
			return errf(400, "工具 id 重复：%s", t.ID)
		}
		toolIDs[t.ID] = true
	}

	themeIDs := map[string]bool{}
	for i := range m.Contributes.Themes {
		th := &m.Contributes.Themes[i]
		if err := normalizeThemeSpec(th); err != nil {
			return err
		}
		if themeIDs[th.ID] {
			return errf(400, "主题 id 重复：%s", th.ID)
		}
		themeIDs[th.ID] = true
	}

	for i := range m.Contributes.Snippets {
		sn := &m.Contributes.Snippets[i]
		sn.Name = strings.TrimSpace(sn.Name)
		if sn.Name == "" {
			return errf(400, "快捷命令缺少 name")
		}
		if strings.TrimSpace(sn.Command) == "" {
			return errf(400, "快捷命令「%s」缺少 command", sn.Name)
		}
		if sn.Category == "" {
			sn.Category = "插件"
		}
		if sn.Tags == nil {
			sn.Tags = []string{}
		}
	}

	menuIDs := map[string]bool{}
	for i := range m.Contributes.TerminalMenu {
		tm := &m.Contributes.TerminalMenu[i]
		tm.ID = strings.TrimSpace(tm.ID)
		if !rePanelID.MatchString(tm.ID) {
			return errf(400, "终端菜单项 id「%s」不合法", tm.ID)
		}
		if menuIDs[tm.ID] {
			return errf(400, "终端菜单项 id 重复：%s", tm.ID)
		}
		menuIDs[tm.ID] = true
		if strings.TrimSpace(tm.Label) == "" || strings.TrimSpace(tm.Command) == "" {
			return errf(400, "终端菜单项「%s」缺少 label 或 command", tm.ID)
		}
	}

	// frontend
	if m.Frontend != nil && m.Frontend.Entry != "" {
		if !safeRelPath(m.Frontend.Entry) || !strings.HasSuffix(strings.ToLower(m.Frontend.Entry), ".html") {
			return errf(400, "frontend.entry 必须是插件目录内的相对 .html 路径")
		}
	}

	// backend
	if m.Backend == nil {
		m.Backend = &Backend{Mode: "none"}
	} else {
		if m.Backend.Mode == "" {
			m.Backend.Mode = "none"
		}
	}
	switch m.Backend.Mode {
	case "none":
	case "sidecar":
		if builtin {
			return errf(400, "内置插件不支持 sidecar 模式")
		}
		if len(m.Backend.Command) == 0 || strings.TrimSpace(m.Backend.Command[0]) == "" {
			return errf(400, "sidecar 后端缺少 backend.command")
		}
		bin := m.Backend.Command[0]
		if strings.HasPrefix(bin, "/") || strings.HasPrefix(bin, "\\") || strings.Contains(bin, "..") {
			return errf(400, "sidecar 启动命令「%s」不合法：不允许绝对路径或路径穿越", bin)
		}
		if !allowedSidecarBinaries[bin] {
			relBin := strings.TrimPrefix(bin, "./")
			if !safeRelPath(relBin) {
				return errf(400, "sidecar 启动命令「%s」不合法：仅允许 node/python3/sh/bash/deno/bun 或插件目录内的相对可执行文件", bin)
			}
		}
		for _, a := range m.Backend.Command[1:] {
			if strings.ContainsRune(a, 0) {
				return errf(400, "sidecar 启动参数包含非法字符")
			}
		}
		for _, a := range m.Backend.Args {
			if strings.ContainsRune(a, 0) {
				return errf(400, "sidecar 启动参数包含非法字符")
			}
		}
		for k, v := range m.Backend.Env {
			if !reEnvKey.MatchString(k) || strings.HasPrefix(k, "NEBULA_") {
				return errf(400, "sidecar 环境变量名「%s」不合法（不允许 NEBULA_ 前缀）", k)
			}
			if strings.ContainsRune(v, 0) {
				return errf(400, "sidecar 环境变量「%s」的值包含非法字符", k)
			}
		}
		if m.Backend.HealthPath == "" {
			m.Backend.HealthPath = "/health"
		}
		if !reHealthPath.MatchString(m.Backend.HealthPath) || strings.Contains(m.Backend.HealthPath, "..") {
			return errf(400, "backend.healthPath「%s」不合法：需以 / 开头且仅含 URL 路径字符", m.Backend.HealthPath)
		}
		if m.Backend.StartTimeoutMs == 0 {
			m.Backend.StartTimeoutMs = 8000
		}
		if m.Backend.StartTimeoutMs < 200 {
			return errf(400, "backend.startTimeoutMs 不能小于 200 毫秒")
		}
		if m.Backend.StartTimeoutMs > 60000 {
			m.Backend.StartTimeoutMs = 60000
		}
	case "native":
		if !builtin {
			return errf(400, "第三方插件不支持 native 后端（仅内置插件可用）")
		}
	default:
		return errf(400, "backend.mode「%s」不受支持（可用：none、sidecar）", m.Backend.Mode)
	}
	return nil
}

func normalizeToolSpec(t *ToolSpec) error {
	t.ID = strings.TrimSpace(t.ID)
	t.Name = strings.TrimSpace(t.Name)
	if !rePluginID.MatchString(t.ID) {
		return errf(400, "工具 id「%s」不合法：需匹配 ^[a-z0-9][a-z0-9-]{1,40}$", t.ID)
	}
	if t.Name == "" {
		return errf(400, "工具「%s」缺少 name", t.ID)
	}
	if t.Category == "" {
		t.Category = "utility"
	}
	if _, ok := ToolCategoryLabels[t.Category]; !ok {
		return errf(400, "工具「%s」的 category「%s」不受支持（可用：%s）", t.ID, t.Category, strings.Join(toolCategoryOrder, "/"))
	}
	if t.Icon == "" {
		t.Icon = "Package"
	}
	if t.Color == "" {
		t.Color = "#22d3ee"
	}
	if !reColor.MatchString(t.Color) {
		return errf(400, "工具「%s」的 color「%s」不合法", t.ID, t.Color)
	}
	if !reBin.MatchString(t.Bin) {
		return errf(400, "工具「%s」的 bin「%s」不合法（仅允许字母、数字、._+-）", t.ID, t.Bin)
	}
	t.VersionCmd = strings.TrimSpace(t.VersionCmd)
	if t.VersionCmd == "" {
		t.VersionCmd = t.Bin + " --version"
	}
	if !reVersionCmd.MatchString(t.VersionCmd) {
		return errf(400, "工具「%s」的 versionCmd「%s」不合法（仅允许安全命令字符，禁止 shell 元字符）", t.ID, t.VersionCmd)
	}
	t.Pkg = strings.TrimSpace(t.Pkg)
	switch t.Method {
	case "npm":
		if !reNpmPkg.MatchString(t.Pkg) {
			return errf(400, "工具「%s」的 npm 包名「%s」不合法", t.ID, t.Pkg)
		}
		t.NeedsNode = true
	case "nvm":
		if !reNvmPkg.MatchString(t.Pkg) {
			return errf(400, "工具「%s」的 nvm 版本「%s」不合法", t.ID, t.Pkg)
		}
	case "apt":
		if !reAptPkg.MatchString(t.Pkg) {
			return errf(400, "工具「%s」的 apt 包名「%s」不合法", t.ID, t.Pkg)
		}
	default:
		return errf(400, "工具「%s」的安装方式 method「%s」不受支持（可用：npm、nvm、apt）", t.ID, t.Method)
	}
	if t.Eta == "" {
		t.Eta = "约 30–90 秒"
	}
	if t.Tagline == "" {
		t.Tagline = t.Description
	}
	if t.Description == "" {
		t.Description = t.Tagline
	}
	return nil
}

func normalizeThemeSpec(th *ThemeSpec) error {
	th.ID = strings.TrimSpace(th.ID)
	th.Label = strings.TrimSpace(th.Label)
	if !rePanelID.MatchString(th.ID) {
		return errf(400, "主题 id「%s」不合法", th.ID)
	}
	if th.Label == "" {
		return errf(400, "主题「%s」缺少 label", th.ID)
	}
	if len(th.Palette) == 0 {
		return errf(400, "主题「%s」缺少 palette", th.ID)
	}
	for k, v := range th.Palette {
		if !allowedThemeKeys[k] {
			return errf(400, "主题「%s」包含不支持的调色板键「%s」", th.ID, k)
		}
		if !reColor.MatchString(strings.TrimSpace(v)) {
			return errf(400, "主题「%s」的颜色值 %s=%q 不合法（需为十六进制或 rgb/rgba 颜色）", th.ID, k, v)
		}
	}
	for _, k := range requiredThemeKeys {
		if strings.TrimSpace(th.Palette[k]) == "" {
			return errf(400, "主题「%s」的 palette 缺少必需颜色键「%s」", th.ID, k)
		}
	}
	return nil
}

func sortedPermissionKeys() []string {
	out := make([]string, 0, len(PermissionLabels))
	for k := range PermissionLabels {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// DefaultFrontendEntry returns the frontend.entry or the first iframe panel entry.
func (m *Manifest) DefaultFrontendEntry() string {
	if m.Frontend != nil && m.Frontend.Entry != "" {
		return m.Frontend.Entry
	}
	for _, p := range m.Contributes.Panels {
		if p.Type == "iframe" && p.Entry != "" {
			return p.Entry
		}
	}
	return ""
}

// HasBackend reports whether the plugin has a backend (sidecar or native).
func (m *Manifest) HasBackend() bool {
	return m.Backend != nil && m.Backend.Mode != "none" && m.Backend.Mode != ""
}

// HasFrontend reports whether the plugin serves frontend assets.
func (m *Manifest) HasFrontend() bool {
	return m.DefaultFrontendEntry() != ""
}

// Error is a typed error carrying an HTTP status code and a Chinese message.
type Error struct {
	Status int
	Msg    string
}

func (e *Error) Error() string { return e.Msg }

func errf(status int, format string, a ...any) *Error {
	return &Error{Status: status, Msg: fmt.Sprintf(format, a...)}
}

// StatusOf returns the HTTP status carried by err, defaulting to 500.
func StatusOf(err error) int {
	if e, ok := err.(*Error); ok && e.Status > 0 {
		return e.Status
	}
	return 500
}
