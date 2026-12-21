package plugins

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
	"github.com/nebula-console/nebula/internal/store"
)

const stateKVKey = "plugins.state.json"

/* ---------------- wire types ---------------- */

// ToolBrief is the compact tool reference shown in plugin cards.
type ToolBrief struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// ContribSummary is the contribution summary embedded in PluginView.
type ContribSummary struct {
	Panels       []PanelSpec `json:"panels"`
	Tools        []ToolBrief `json:"tools"`
	Snippets     int         `json:"snippets"`
	Themes       int         `json:"themes"`
	TerminalMenu int         `json:"terminalMenu"`
}

// PluginView is the public representation of an installed plugin.
type PluginView struct {
	ID          string         `json:"id"`
	Name        string         `json:"name"`
	Version     string         `json:"version"`
	Description string         `json:"description"`
	Author      string         `json:"author,omitempty"`
	Homepage    string         `json:"homepage,omitempty"`
	Icon        string         `json:"icon"`
	Color       string         `json:"color"`
	Category    string         `json:"category"`
	Builtin     bool           `json:"builtin"`
	Removable   bool           `json:"removable"`
	Enabled     bool           `json:"enabled"`
	Status      string         `json:"status"` // running | stopped | starting | error
	Port        int            `json:"port,omitempty"`
	LastError   string         `json:"lastError,omitempty"`
	Permissions []string       `json:"permissions"`
	Contributes ContribSummary `json:"contributes"`
	InstallDir  string         `json:"installDir,omitempty"`
	Source      string         `json:"source,omitempty"`
	InstalledAt string         `json:"installedAt,omitempty"`
	UpdatedAt   string         `json:"updatedAt,omitempty"`
	HasBackend  bool           `json:"hasBackend"`
	HasFrontend bool           `json:"hasFrontend"`
	BackendMode string         `json:"backendMode"`
}

/* ---------------- state ---------------- */

type pluginState struct {
	Enabled      bool   `json:"enabled"`
	Source       string `json:"source,omitempty"`
	InstalledAt  string `json:"installedAt,omitempty"`
	UpdatedAt    string `json:"updatedAt,omitempty"`
	ManifestHash string `json:"manifestHash,omitempty"`
}

type stateDoc map[string]pluginState

// entry is the in-memory runtime record of a plugin.
type entry struct {
	manifest     *Manifest
	builtin      bool
	installDir   string
	source       string
	manifestHash string
	installedAt  string
	updatedAt    string
	enabled      bool
	sc           *sidecar
}

// Manager owns the lifecycle of installed and built-in plugins.
type Manager struct {
	dataDir    string
	pluginsDir string
	db         *store.Store
	apiBase    string
	examples   string

	mu             sync.Mutex
	entries        map[string]*entry
	stopped        bool
	reservedTools  map[string]bool
	examplesManual bool

	// rootCtx is the cancellable context handed to built-in plugin Lifecycle
	// Start hooks; it is cancelled on StopAll.
	rootCtx    context.Context
	rootCancel context.CancelFunc
}

// New creates a Manager, loads built-in plugins and scans the plugin
// directory. Sidecars are not started until StartAllAsync is called.
func New(dataDir string, db *store.Store) *Manager {
	rootCtx, rootCancel := context.WithCancel(context.Background())
	m := &Manager{
		dataDir:       dataDir,
		pluginsDir:    filepath.Join(dataDir, "plugins"),
		db:            db,
		apiBase:       "http://127.0.0.1:3000",
		examples:      FindExamplesDir(),
		entries:       map[string]*entry{},
		reservedTools: map[string]bool{},
		rootCtx:       rootCtx,
		rootCancel:    rootCancel,
	}
	// The plugins directory is created lazily on first install so a fresh data
	// directory contains only nebula.db* until plugins are actually installed.
	m.load()
	return m
}

// SetAPIBase sets NEBULA_API_BASE advertised to sidecar processes.
func (m *Manager) SetAPIBase(base string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if strings.TrimSpace(base) != "" {
		m.apiBase = strings.TrimRight(base, "/")
	}
}

// SetReservedToolIDs registers Software Center built-in tool ids that plugin
// tools may not shadow.
func (m *Manager) SetReservedToolIDs(ids []string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, id := range ids {
		m.reservedTools[id] = true
	}
}

// SetExamplesDir overrides the directory scanned for sample plugins.
func (m *Manager) SetExamplesDir(dir string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.examples = dir
	m.examplesManual = true
}

// FindExamplesDir locates the repository examples/plugins directory.
func FindExamplesDir() string {
	if d := strings.TrimSpace(os.Getenv("NEBULA_EXAMPLES_DIR")); d != "" {
		return d
	}
	var cands []string
	if cwd, err := os.Getwd(); err == nil {
		cands = append(cands, filepath.Join(cwd, "examples", "plugins"))
	}
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		cands = append(cands, filepath.Join(dir, "examples", "plugins"), filepath.Join(dir, "..", "examples", "plugins"))
	}
	for _, c := range cands {
		if st, err := os.Stat(c); err == nil && st.IsDir() {
			abs, err := filepath.Abs(c)
			if err == nil {
				return abs
			}
			return c
		}
	}
	return ""
}

// PluginsDir returns the directory where external plugins are installed.
func (m *Manager) PluginsDir() string { return m.pluginsDir }

func (m *Manager) loadState() stateDoc {
	doc := stateDoc{}
	if m.db == nil {
		return doc
	}
	if err := m.db.GetKV(stateKVKey, &doc); err != nil {
		log.Printf("[plugins] 读取插件状态失败: %v", err)
	}
	if doc == nil {
		doc = stateDoc{}
	}
	return doc
}

func (m *Manager) saveStateLocked() error {
	if m.db == nil {
		return nil
	}
	doc := stateDoc{}
	for id, e := range m.entries {
		doc[id] = pluginState{
			Enabled:      e.enabled,
			Source:       e.source,
			InstalledAt:  e.installedAt,
			UpdatedAt:    e.updatedAt,
			ManifestHash: e.manifestHash,
		}
	}
	return m.db.SetKV(stateKVKey, doc)
}

// load registers built-in plugins and scans installed plugin directories.
func (m *Manager) load() {
	state := m.loadState()
	changed := false
	now := store.NowISO()

	// 1) Built-in plugins.
	for _, def := range builtin.All() {
		man, err := builtinToManifest(def)
		if err != nil {
			log.Printf("[plugins] 内置插件 %s 清单无效: %v", def.ID, err)
			continue
		}
		st, ok := state[man.ID]
		enabled := true
		if ok {
			enabled = st.Enabled
		} else {
			state[man.ID] = pluginState{Enabled: true, Source: "builtin", InstalledAt: now, UpdatedAt: now}
			changed = true
		}
		installedAt := st.InstalledAt
		if installedAt == "" {
			installedAt = now
		}
		updatedAt := st.UpdatedAt
		if updatedAt == "" {
			updatedAt = now
		}
		m.entries[man.ID] = &entry{
			manifest:    man,
			builtin:     true,
			source:      "builtin",
			installedAt: installedAt,
			updatedAt:   updatedAt,
			enabled:     enabled,
		}
	}

	// 2) Installed plugins on disk.
	des, err := os.ReadDir(m.pluginsDir)
	if err == nil {
		for _, de := range des {
			name := de.Name()
			if !de.IsDir() || strings.HasPrefix(name, ".") {
				continue
			}
			dir := filepath.Join(m.pluginsDir, name)
			data, err := os.ReadFile(filepath.Join(dir, "plugin.json"))
			if err != nil {
				log.Printf("[plugins] 跳过 %s：缺少 plugin.json", name)
				continue
			}
			man, err := ParseManifest(data, false)
			if err != nil {
				log.Printf("[plugins] 跳过 %s：%v", name, err)
				continue
			}
			if man.ID != name {
				log.Printf("[plugins] 跳过目录 %s：清单 id 不一致（%s）", name, man.ID)
				continue
			}
			if _, isBuiltin := m.entries[man.ID]; isBuiltin {
				// Built-in definitions win; never shadow them from disk.
				log.Printf("[plugins] 忽略与内置插件冲突的目录 %s", name)
				continue
			}
			st, ok := state[man.ID]
			enabled := true
			if ok {
				enabled = st.Enabled
			}
			source := st.Source
			if source == "" || source == "builtin" {
				source = "disk"
			}
			installedAt := st.InstalledAt
			if installedAt == "" {
				installedAt = now
			}
			updatedAt := st.UpdatedAt
			if updatedAt == "" {
				updatedAt = installedAt
			}
			e := &entry{
				manifest:     man,
				installDir:   dir,
				source:       source,
				manifestHash: st.ManifestHash,
				installedAt:  installedAt,
				updatedAt:    updatedAt,
				enabled:      enabled,
			}
			if man.Backend != nil && man.Backend.Mode == "sidecar" {
				e.sc = newSidecar(man.ID, dir, m.dataDir, m.apiBase, man.Backend)
			}
			m.entries[man.ID] = e
			if !ok {
				state[man.ID] = pluginState{Enabled: true, Source: source, InstalledAt: installedAt, UpdatedAt: updatedAt}
				changed = true
			}
		}
	}

	// 3) Prune state entries for plugins that no longer exist (non-builtin).
	for id := range state {
		if _, ok := m.entries[id]; !ok {
			delete(state, id)
			changed = true
		}
	}
	if changed {
		doc := stateDoc{}
		for id, e := range m.entries {
			st := state[id]
			st.Enabled = e.enabled
			st.Source = e.source
			st.InstalledAt = e.installedAt
			st.UpdatedAt = e.updatedAt
			st.ManifestHash = e.manifestHash
			doc[id] = st
		}
		if m.db != nil {
			if err := m.db.SetKV(stateKVKey, doc); err != nil {
				log.Printf("[plugins] 保存插件状态失败: %v", err)
			}
		}
	}
}

func builtinToManifest(def builtin.Definition) (*Manifest, error) {
	raw, err := json.Marshal(def)
	if err != nil {
		return nil, err
	}
	var m Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, err
	}
	if m.Backend == nil {
		m.Backend = &Backend{Mode: "native"}
	}
	if err := ValidateManifest(&m, true); err != nil {
		return nil, err
	}
	return &m, nil
}

// isBuiltinNative reports whether e is a built-in plugin without a sidecar
// (its behaviour is driven by builtin.Lifecycle hooks).
func isBuiltinNative(e *entry) bool {
	return e != nil && e.builtin && e.sc == nil
}

// StartAllAsync launches sidecars and built-in native lifecycle hooks for
// every enabled plugin in the background.
func (m *Manager) StartAllAsync() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.stopped {
		return
	}
	for id, e := range m.entries {
		if !e.enabled {
			continue
		}
		if e.sc != nil {
			sc := e.sc
			sc.beginStart()
			go func() {
				if err := sc.Start(); err != nil {
					log.Printf("[plugins] sidecar 启动失败（%s）: %v", sc.pluginID, err)
				}
			}()
			continue
		}
		if isBuiltinNative(e) {
			pid := id
			rootCtx := m.rootCtx
			go func() {
				if err := builtin.LifecycleStart(rootCtx, pid); err != nil {
					log.Printf("[plugins] 内置插件启动失败（%s）: %v", pid, err)
				}
			}()
		}
	}
}

// StopAll stops every sidecar and built-in plugin lifecycle (called on server
// shutdown).
func (m *Manager) StopAll() {
	m.mu.Lock()
	m.stopped = true
	rootCancel := m.rootCancel
	scs := make([]*sidecar, 0, len(m.entries))
	for _, e := range m.entries {
		if e.sc != nil {
			scs = append(scs, e.sc)
		}
	}
	m.mu.Unlock()
	if rootCancel != nil {
		rootCancel()
	}
	var wg sync.WaitGroup
	for _, sc := range scs {
		wg.Add(1)
		go func(sc *sidecar) {
			defer wg.Done()
			sc.Stop()
		}(sc)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	builtin.LifecycleStopAll(ctx)
	cancel()
	wg.Wait()
}

/* ---------------- views ---------------- */

func (m *Manager) viewLocked(e *entry) PluginView {
	man := e.manifest
	v := PluginView{
		ID:          man.ID,
		Name:        man.Name,
		Version:     man.Version,
		Description: man.Description,
		Author:      man.Author,
		Homepage:    man.Homepage,
		Icon:        man.Icon,
		Color:       man.Color,
		Category:    man.Category,
		Builtin:     e.builtin,
		Removable:   !e.builtin,
		Enabled:     e.enabled,
		Permissions: append([]string{}, man.Permissions...),
		InstallDir:  e.installDir,
		Source:      e.source,
		InstalledAt: e.installedAt,
		UpdatedAt:   e.updatedAt,
		HasBackend:  man.HasBackend(),
		HasFrontend: man.HasFrontend(),
	}
	if man.Backend != nil {
		v.BackendMode = man.Backend.Mode
	} else {
		v.BackendMode = "none"
	}
	cs := ContribSummary{
		Panels:       append([]PanelSpec{}, man.Contributes.Panels...),
		Tools:        make([]ToolBrief, 0, len(man.Contributes.Tools)),
		Snippets:     len(man.Contributes.Snippets),
		Themes:       len(man.Contributes.Themes),
		TerminalMenu: len(man.Contributes.TerminalMenu),
	}
	for _, t := range man.Contributes.Tools {
		cs.Tools = append(cs.Tools, ToolBrief{ID: t.ID, Name: t.Name})
	}
	v.Contributes = cs
	if v.Permissions == nil {
		v.Permissions = []string{}
	}

	// Runtime status.
	switch {
	case !e.enabled:
		v.Status = StatusStopped
	case e.sc != nil:
		st, port, lastErr := e.sc.Status()
		v.Status = st
		if st == StatusRunning || st == StatusStarting {
			v.Port = port
		}
		v.LastError = lastErr
	case e.builtin:
		if e.enabled {
			v.Status = StatusRunning
		}
	default:
		// Data-only / iframe-only plugin: active whenever enabled.
		v.Status = StatusRunning
	}
	return v
}

// List returns all plugins, built-ins first, then sorted by name.
func (m *Manager) List() []PluginView {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]PluginView, 0, len(m.entries))
	for _, e := range m.entries {
		out = append(out, m.viewLocked(e))
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Builtin != out[j].Builtin {
			return out[i].Builtin
		}
		a, b := strings.ToLower(out[i].Name), strings.ToLower(out[j].Name)
		if a != b {
			return a < b
		}
		return out[i].ID < out[j].ID
	})
	return out
}

func (m *Manager) getLocked(id string) *entry { return m.entries[id] }

// Get returns the view for one plugin.
func (m *Manager) Get(id string) (PluginView, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	e := m.getLocked(id)
	if e == nil {
		return PluginView{}, errf(404, "插件「%s」不存在", id)
	}
	return m.viewLocked(e), nil
}

func (m *Manager) viewOf(e *entry) PluginView {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.viewLocked(e)
}

/* ---------------- lifecycle ---------------- */

// Enable enables a plugin and starts its sidecar / built-in lifecycle when
// applicable.
func (m *Manager) Enable(id string) (PluginView, error) {
	m.mu.Lock()
	e := m.getLocked(id)
	if e == nil {
		m.mu.Unlock()
		return PluginView{}, errf(404, "插件「%s」不存在", id)
	}
	wasEnabled := e.enabled
	e.enabled = true
	e.updatedAt = store.NowISO()
	_ = m.saveStateLocked()
	sc := e.sc
	name := e.manifest.Name
	bIn := isBuiltinNative(e)
	rootCtx := m.rootCtx
	m.mu.Unlock()

	if sc != nil && (!wasEnabled || sc.Port() == 0) {
		if err := sc.Start(); err != nil {
			// Keep enabled: the plugin surfaces status=error + lastError and can be restarted.
			_ = name
		}
	}
	if bIn {
		if err := builtin.LifecycleStart(rootCtx, id); err != nil {
			log.Printf("[plugins] 内置插件启用失败（%s）: %v", id, err)
		}
	}
	return m.viewOf(e), nil
}

// Disable disables a plugin and stops its sidecar / built-in lifecycle.
func (m *Manager) Disable(id string) (PluginView, error) {
	m.mu.Lock()
	e := m.getLocked(id)
	if e == nil {
		m.mu.Unlock()
		return PluginView{}, errf(404, "插件「%s」不存在", id)
	}
	e.enabled = false
	e.updatedAt = store.NowISO()
	_ = m.saveStateLocked()
	sc := e.sc
	bIn := isBuiltinNative(e)
	m.mu.Unlock()
	if sc != nil {
		sc.Stop()
	}
	if bIn {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := builtin.LifecycleStop(ctx, id); err != nil {
			log.Printf("[plugins] 内置插件停止失败（%s）: %v", id, err)
		}
		cancel()
	}
	return m.viewOf(e), nil
}

// Restart restarts a plugin's sidecar / built-in lifecycle (or verifies the
// plugin is enabled).
func (m *Manager) Restart(id string) (PluginView, error) {
	m.mu.Lock()
	e := m.getLocked(id)
	if e == nil {
		m.mu.Unlock()
		return PluginView{}, errf(404, "插件「%s」不存在", id)
	}
	enabled := e.enabled
	sc := e.sc
	bIn := isBuiltinNative(e)
	rootCtx := m.rootCtx
	e.updatedAt = store.NowISO()
	m.mu.Unlock()
	if !enabled {
		return PluginView{}, errf(400, "插件「%s」未启用，无法重启", id)
	}
	if sc != nil {
		_ = sc.Restart()
	}
	if bIn {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := builtin.LifecycleStop(ctx, id); err != nil {
			log.Printf("[plugins] 内置插件重启前停止失败（%s）: %v", id, err)
		}
		cancel()
		if err := builtin.LifecycleStart(rootCtx, id); err != nil {
			log.Printf("[plugins] 内置插件重启启动失败（%s）: %v", id, err)
		}
	}
	return m.viewOf(e), nil
}

// Uninstall removes a non-builtin plugin: stops its sidecar, deletes the
// install directory and removes persisted state.
func (m *Manager) Uninstall(id string) error {
	m.mu.Lock()
	e := m.getLocked(id)
	if e == nil {
		m.mu.Unlock()
		return errf(404, "插件「%s」不存在", id)
	}
	if e.builtin {
		m.mu.Unlock()
		return errf(400, "内置插件不可卸载（可禁用）")
	}
	sc := e.sc
	dir := e.installDir
	delete(m.entries, id)
	_ = m.saveStateLocked()
	m.mu.Unlock()

	if sc != nil {
		sc.Stop()
	}
	if dir != "" {
		if err := os.RemoveAll(dir); err != nil {
			return errf(500, "删除插件目录失败：%s", err.Error())
		}
	}
	return nil
}

// Logs returns captured sidecar log lines (most recent n).
func (m *Manager) Logs(id string, n int) (LogsResponse, error) {
	m.mu.Lock()
	e := m.getLocked(id)
	if e == nil {
		m.mu.Unlock()
		return LogsResponse{}, errf(404, "插件「%s」不存在", id)
	}
	sc := e.sc
	enabled := e.enabled
	man := e.manifest
	m.mu.Unlock()
	if sc != nil {
		st, _, _ := sc.Status()
		return LogsResponse{Lines: sc.Logs(n), Running: enabled && st == StatusRunning}, nil
	}
	resp := LogsResponse{Lines: []LogLine{}, Running: enabled && (e.builtin || !man.HasBackend())}
	if man.HasBackend() && !e.builtin {
		// Native external backends are not supported; nothing to log.
		resp.Running = false
	}
	return resp, nil
}

// Health probes the plugin backend health endpoint (or reports enabled state
// for built-in/data plugins).
func (m *Manager) Health(id string) (map[string]any, error) {
	m.mu.Lock()
	e := m.getLocked(id)
	if e == nil {
		m.mu.Unlock()
		return nil, errf(404, "插件「%s」不存在", id)
	}
	sc := e.sc
	enabled := e.enabled
	isBuiltin := e.builtin
	m.mu.Unlock()
	if !enabled {
		return map[string]any{"ok": false, "pluginId": id, "status": StatusStopped, "error": "插件未启用"}, nil
	}
	if sc != nil {
		ok, code, errMsg := sc.ProbeHealth()
		st, port, _ := sc.Status()
		out := map[string]any{"ok": ok, "pluginId": id, "status": st, "port": port}
		if code != 0 {
			out["statusCode"] = code
		}
		if errMsg != "" {
			out["error"] = errMsg
		}
		return out, nil
	}
	out := map[string]any{"ok": true, "pluginId": id, "status": StatusRunning}
	if isBuiltin && sc == nil {
		if lc := builtin.LifecycleHealth(id); len(lc) > 0 {
			for k, v := range lc {
				out[k] = v
			}
			if v, ok := lc["ok"]; ok {
				if b, ok := v.(bool); ok {
					out["ok"] = b
				}
			}
		}
	}
	return out, nil
}

/* ---------------- asset access ---------------- */

// AssetPath resolves a static asset inside an enabled external plugin's
// directory. Empty relPath maps to the plugin's frontend entry. It rejects
// path traversal and symlinks escaping the plugin directory.
func (m *Manager) AssetPath(id, rel string) (string, error) {
	m.mu.Lock()
	e := m.getLocked(id)
	if e == nil {
		m.mu.Unlock()
		return "", errf(404, "插件「%s」不存在", id)
	}
	if !e.enabled {
		m.mu.Unlock()
		return "", errf(409, "插件「%s」未启用，无法访问其面板资源", e.manifest.Name)
	}
	dir := e.installDir
	builtin := e.builtin
	defEntry := e.manifest.DefaultFrontendEntry()
	m.mu.Unlock()
	if builtin || dir == "" {
		return "", errf(404, "内置插件不提供静态资源（由宿主前端直接渲染）")
	}
	rel = strings.TrimPrefix(rel, "/")
	if rel == "" {
		rel = defEntry
		if rel == "" {
			return "", errf(404, "插件未声明前端入口")
		}
	}
	if !safeRelPath(rel) {
		return "", errf(400, "非法的资源路径")
	}
	absDir, err := filepath.Abs(dir)
	if err != nil {
		return "", errf(500, "解析插件目录失败")
	}
	realDir, err := filepath.EvalSymlinks(absDir)
	if err != nil {
		return "", errf(404, "插件目录不存在")
	}
	target := filepath.Join(absDir, filepath.FromSlash(rel))
	absTarget, err := filepath.Abs(target)
	if err != nil || !strings.HasPrefix(absTarget, absDir+string(os.PathSeparator)) {
		return "", errf(400, "非法的资源路径")
	}
	real, err := filepath.EvalSymlinks(absTarget)
	if err != nil || !strings.HasPrefix(real, realDir+string(os.PathSeparator)) {
		return "", errf(404, "资源不存在")
	}
	st, err := os.Stat(real)
	if err != nil {
		return "", errf(404, "资源不存在")
	}
	if st.IsDir() {
		idx := filepath.Join(real, "index.html")
		ist, err := os.Stat(idx)
		if err != nil || ist.IsDir() {
			return "", errf(404, "资源不存在")
		}
		return idx, nil
	}
	if !st.Mode().IsRegular() {
		return "", errf(404, "资源不存在")
	}
	return real, nil
}

/* ---------------- helpers ---------------- */

func pluginDirSafe(id string) string {
	return filepath.Join(id)
}

var _ = fmt.Sprintf
var _ = time.Now
