package installer

import (
	"errors"
	"regexp"
	"strings"
	"sync"
)

// ExternalTool is a tool contributed by a plugin, tagged with its plugin id.
type ExternalTool struct {
	InstallerTool
	PluginID string `json:"pluginId,omitempty"`
}

// External tool providers (plugins). The plugins manager registers a provider
// from api.New; GetTool / PublicTools / Categories / AllToolIDs merge the
// contributed tools with the built-in catalog. Built-in catalog tools always
// win when tool ids collide; among external providers the first provider wins.
//
// Install commands for external tools reuse the exact same npm/nvm/apt plan
// builders as built-in tools, and their fields are validated here (package
// names, bin names and versionCmd are restricted to safe character sets), so
// user input is still never concatenated into shell commands.
var (
	extMu        sync.RWMutex
	extProviders []func() []ExternalTool

	extCacheMu sync.Mutex
	extCache   = map[string]ExternalTool{}
	extOrder   []string
)

var (
	reExtToolID     = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,40}$`)
	reExtBin        = regexp.MustCompile(`^[A-Za-z0-9._+-]+$`)
	reExtVersionCmd = regexp.MustCompile(`^[A-Za-z0-9._+-]+( [A-Za-z0-9._+=/:@-]+)*$`)
	reExtNpmPkg     = regexp.MustCompile(`^(@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*(@[0-9A-Za-z][0-9A-Za-z._-]*)?$`)
	reExtNvmPkg     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/*-]*$`)
	reExtAptPkg     = regexp.MustCompile(`^[a-z0-9][a-z0-9+.-]*$`)
)

// RegisterExternalToolsProvider registers (appends) a provider of plugin tools
// without plugin ids. Kept for the documented API; providers that carry
// plugin ids should use RegisterExternalToolSource.
func RegisterExternalToolsProvider(fn func() []InstallerTool) {
	if fn == nil {
		return
	}
	RegisterExternalToolSource(func() []ExternalTool {
		list := fn()
		out := make([]ExternalTool, 0, len(list))
		for _, t := range list {
			out = append(out, ExternalTool{InstallerTool: t})
		}
		return out
	})
}

// RegisterExternalToolSource registers a provider of plugin tools that carries
// the contributing plugin id on each entry.
func RegisterExternalToolSource(fn func() []ExternalTool) {
	if fn == nil {
		return
	}
	extMu.Lock()
	defer extMu.Unlock()
	extProviders = append(extProviders, fn)
}

// ResetExternalToolsProvider removes all external tool providers (tests).
func ResetExternalToolsProvider() {
	extMu.Lock()
	defer extMu.Unlock()
	extProviders = nil
	extCacheMu.Lock()
	extCache = map[string]ExternalTool{}
	extOrder = nil
	extCacheMu.Unlock()
}

// AllExternalTools rebuilds and returns the merged, validated, de-duplicated
// plugin tools. Built-in catalog ids are excluded. Called on every lookup so
// plugins enabled/disabled at runtime are reflected immediately.
func AllExternalTools() []ExternalTool {
	extMu.RLock()
	providers := append([]func() []ExternalTool(nil), extProviders...)
	extMu.RUnlock()
	if len(providers) == 0 {
		extCacheMu.Lock()
		extCache = map[string]ExternalTool{}
		extOrder = nil
		extCacheMu.Unlock()
		return nil
	}
	builtinIDs := make(map[string]bool, len(InstallerTools))
	for i := range InstallerTools {
		builtinIDs[InstallerTools[i].ID] = true
	}
	seen := map[string]bool{}
	newCache := map[string]ExternalTool{}
	var order []string
	for _, p := range providers {
		if p == nil {
			continue
		}
		for _, et := range p() {
			t := et.InstallerTool
			if t.ID == "" || builtinIDs[t.ID] || seen[t.ID] {
				continue
			}
			if err := ValidateExternalTool(&t); err != nil {
				continue
			}
			seen[t.ID] = true
			et.InstallerTool = t
			et.PluginID = strings.TrimSpace(et.PluginID)
			newCache[t.ID] = et
			order = append(order, t.ID)
		}
	}
	extCacheMu.Lock()
	extCache = newCache
	extOrder = order
	extCacheMu.Unlock()
	out := make([]ExternalTool, 0, len(order))
	for _, id := range order {
		out = append(out, newCache[id])
	}
	return out
}

// ExternalTools returns only the tool entries of the plugin contributions.
func ExternalTools() []InstallerTool {
	all := AllExternalTools()
	if len(all) == 0 {
		return nil
	}
	out := make([]InstallerTool, 0, len(all))
	for _, et := range all {
		out = append(out, et.InstallerTool)
	}
	return out
}

// GetExternalTool returns the plugin-contributed tool with the given id, or nil.
func GetExternalTool(id string) *InstallerTool {
	if id == "" {
		return nil
	}
	if t, ok := toolMap[id]; ok {
		return t
	}
	AllExternalTools()
	extCacheMu.Lock()
	defer extCacheMu.Unlock()
	if e, ok := extCache[id]; ok {
		t := e.InstallerTool
		return &t
	}
	return nil
}

// ExternalToolPluginID returns the plugin id that contributed the tool, or "".
func ExternalToolPluginID(id string) string {
	extCacheMu.Lock()
	defer extCacheMu.Unlock()
	if e, ok := extCache[id]; ok {
		return e.PluginID
	}
	return ""
}

// AllTools returns the full tool list: built-in catalog first, then plugin tools.
func AllTools() []InstallerTool {
	ext := ExternalTools()
	if len(ext) == 0 {
		return InstallerTools
	}
	out := make([]InstallerTool, 0, len(InstallerTools)+len(ext))
	out = append(out, InstallerTools...)
	out = append(out, ext...)
	return out
}

// ValidateExternalTool enforces restricted character sets on plugin-contributed
// tools. It is repeated in the plugins manifest validator so the installer can
// never build a shell command from unvalidated values even if a provider
// bypasses the manifest check.
func ValidateExternalTool(t *InstallerTool) error {
	t.ID = strings.TrimSpace(t.ID)
	t.Name = strings.TrimSpace(t.Name)
	if !reExtToolID.MatchString(t.ID) {
		return errors.New("工具 id 不合法")
	}
	if t.Name == "" {
		return errors.New("工具缺少 name")
	}
	if t.Bin == "" || !reExtBin.MatchString(t.Bin) {
		return errors.New("工具 bin 不合法")
	}
	if t.VersionCmd == "" {
		t.VersionCmd = t.Bin + " --version"
	}
	if !reExtVersionCmd.MatchString(t.VersionCmd) {
		return errors.New("工具 versionCmd 含非法字符")
	}
	t.Pkg = strings.TrimSpace(t.Pkg)
	switch t.Method {
	case "npm":
		if !reExtNpmPkg.MatchString(t.Pkg) {
			return errors.New("npm 包名不合法")
		}
		t.NeedsNode = true
	case "nvm":
		if !reExtNvmPkg.MatchString(t.Pkg) {
			return errors.New("nvm 版本不合法")
		}
	case "apt":
		if !reExtAptPkg.MatchString(t.Pkg) {
			return errors.New("apt 包名不合法")
		}
	default:
		return errors.New("不支持的安装方式 method")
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
	if t.Icon == "" {
		t.Icon = "Package"
	}
	if t.Color == "" {
		t.Color = "#22d3ee"
	}
	if t.Category == "" {
		t.Category = "utility"
	}
	if _, ok := toolCategoryLabels[t.Category]; !ok {
		t.Category = "utility"
	}
	return nil
}
