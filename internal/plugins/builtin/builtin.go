// Package builtin holds the registry of built-in plugins compiled into the
// NEBULA Console binary. Built-in plugins are not installed from disk: they
// ship native Go handlers and native React panels, and register themselves
// from init() functions in their own packages (e.g. internal/nginx).
//
// This package intentionally has no dependencies on internal/plugins so that
// built-in plugin packages can register without creating import cycles. The
// plugins manager converts Definition values to its Manifest type via JSON.
package builtin

import (
	"context"
	"database/sql"
	"log"
	"net/http"
	"sort"
	"strings"
	"sync"
)

// Panel describes a UI panel contributed by a plugin.
type Panel struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
	Category    string `json:"category,omitempty"`
	Icon        string `json:"icon,omitempty"`
	Type        string `json:"type"`  // "iframe" | "native"
	Entry       string `json:"entry"` // iframe: path relative to plugin dir; native: component key
	Order       int    `json:"order,omitempty"`
	FullBleed   bool   `json:"fullBleed,omitempty"`
}

// Tool mirrors installer.InstallerTool (declarative Software Center tool entry).
type Tool struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Tagline     string `json:"tagline"`
	Description string `json:"description"`
	Category    string `json:"category"`
	Icon        string `json:"icon"`
	Color       string `json:"color"`
	Bin         string `json:"bin"`
	VersionCmd  string `json:"versionCmd"`
	Method      string `json:"method"` // "npm" | "nvm" | "apt"
	Pkg         string `json:"pkg"`
	NeedsNode   bool   `json:"needsNode,omitempty"`
	NeedsSudo   bool   `json:"needsSudo,omitempty"`
	Eta         string `json:"eta"`
	Note        string `json:"note,omitempty"`
	Featured    bool   `json:"featured,omitempty"`
}

// Snippet is a read-only quick command contributed by a plugin.
type Snippet struct {
	Name        string   `json:"name"`
	Command     string   `json:"command"`
	Description string   `json:"description,omitempty"`
	Category    string   `json:"category,omitempty"`
	Tags        []string `json:"tags,omitempty"`
}

// Theme is a terminal colour theme contributed by a plugin (xterm ITheme keys).
type Theme struct {
	ID      string            `json:"id"`
	Label   string            `json:"label"`
	Light   bool              `json:"light,omitempty"`
	Palette map[string]string `json:"palette"`
}

// TerminalMenu is a context-menu entry contributed to the terminal view.
type TerminalMenu struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Command     string `json:"command"`
	Description string `json:"description,omitempty"`
}

// Contributes groups the declarative contribution points of a plugin.
type Contributes struct {
	Panels       []Panel        `json:"panels,omitempty"`
	Tools        []Tool         `json:"tools,omitempty"`
	Snippets     []Snippet      `json:"snippets,omitempty"`
	Themes       []Theme        `json:"themes,omitempty"`
	TerminalMenu []TerminalMenu `json:"terminalMenu,omitempty"`
}

// Backend describes the backend execution mode of a plugin.
type Backend struct {
	Mode string `json:"mode"` // "none" | "sidecar" | "native"
}

// Definition is the built-in plugin declaration.
type Definition struct {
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
	Contributes Contributes `json:"contributes"`
	Backend     *Backend    `json:"backend,omitempty"`
}

// DBHandle is the narrow database capability given to native plugins. It is
// implemented by internal/api's builtinDB on top of the host *store.Store, so
// plugins never import internal/store or touch Store.mu/DB directly.
type DBHandle interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	BeginTx(ctx context.Context, opts *sql.TxOptions) (*sql.Tx, error)
	// Generation is incremented each time the database file is replaced
	// (backup restore); plugins compare it to re-run idempotent schema/caches.
	Generation() uint64
}

// Deps carries host services injected by the API layer (api.New) so native
// built-in plugin handlers can access host credentials and write audit events
// without importing internal/api or internal/nginx.
type Deps struct {
	// HostCreds returns a host record with decrypted credentials (models.HostRecord).
	HostCreds func(id string) (any, error)
	// Audit appends an audit event (type, message, hostID, hostName, meta).
	Audit func(typ, message, hostID, hostName string, meta map[string]any)
	// DataDir is the host data directory.
	DataDir string
	// Version is the host application version.
	Version string
	// DB is the host database handle for plugin-owned tables (nil-safe).
	DB DBHandle
	// BaseURL is the loopback base URL of the host, e.g. http://127.0.0.1:3000.
	BaseURL string
	// Runtime is optional plugin runtime plumbing asserted by the plugin.
	Runtime any
	// Events is an optional host-level event sink (kind, payload).
	Events func(kind string, payload any)
}

// Lifecycle hooks let built-in plugins run background engines and react to
// host lifecycle events (start/stop/restart/backup restore/health probes).
type Lifecycle struct {
	Start   func(ctx context.Context, d Deps) error
	Stop    func(ctx context.Context) error
	Refresh func(ctx context.Context) error
	Health  func() map[string]any
}

type publicAPI struct {
	pluginID string
	prefix   string
	guard    func(*http.Request) bool
}

var (
	mu           sync.RWMutex
	defs         = map[string]Definition{}
	natives      = map[string]http.Handler{}
	nativeFacts  = map[string]func(Deps) http.Handler{}
	order        []string
	deps         Deps
	depsReady    bool
	lifecycles   = map[string]Lifecycle{}
	publicPrefix = map[string]publicAPI{}
)

// SetDeps is called once by the API layer (api.New) to inject host services
// before built-in plugin handlers serve requests.
func SetDeps(d Deps) {
	mu.Lock()
	defer mu.Unlock()
	deps = d
	depsReady = true
	// Resolve any lazy native handler factories registered before deps were set.
	for id, factory := range nativeFacts {
		if natives[id] == nil {
			natives[id] = factory(d)
		}
	}
}

// GetDeps returns the host services injected via SetDeps (zero value if not set).
func GetDeps() Deps {
	mu.RLock()
	defer mu.RUnlock()
	return deps
}

// DepsReady reports whether SetDeps has been called.
func DepsReady() bool {
	mu.RLock()
	defer mu.RUnlock()
	return depsReady
}

// Register adds (or replaces) a built-in plugin definition. It is intended to
// be called from an init() function in the plugin's own package.
func Register(def Definition) {
	mu.Lock()
	defer mu.Unlock()
	if _, exists := defs[def.ID]; !exists {
		order = append(order, def.ID)
	}
	if def.Backend == nil {
		def.Backend = &Backend{Mode: "native"}
	}
	defs[def.ID] = def
}

// RegisterNative registers the native HTTP handler for a built-in plugin.
// handler may be an http.Handler or a func(http.ResponseWriter, *http.Request).
// Requests to /api/plugins/<id>/api/... are forwarded to it with the prefix
// stripped. Requests to /api/plugins/<id>/api (root) receive path "/".
func RegisterNative(id string, handler any) {
	var h http.Handler
	factory, isFactory := handler.(func(Deps) http.Handler)
	if !isFactory {
		switch v := handler.(type) {
		case http.Handler:
			h = v
		case func(http.ResponseWriter, *http.Request):
			h = http.HandlerFunc(v)
		case http.HandlerFunc:
			h = v
		default:
			panic("builtin.RegisterNative: handler must implement http.Handler, be func(http.ResponseWriter, *http.Request), or be func(Deps) http.Handler")
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if isFactory {
		nativeFacts[id] = factory
		if depsReady {
			natives[id] = factory(deps)
		}
		return
	}
	natives[id] = h
}

// All returns every registered built-in plugin definition in registration order.
func All() []Definition {
	mu.RLock()
	defer mu.RUnlock()
	out := make([]Definition, 0, len(order))
	for _, id := range order {
		if d, ok := defs[id]; ok {
			out = append(out, cloneDefinition(d))
		}
	}
	return out
}

// Get returns a built-in definition by id.
func Get(id string) (Definition, bool) {
	mu.RLock()
	defer mu.RUnlock()
	d, ok := defs[id]
	if !ok {
		return Definition{}, false
	}
	return cloneDefinition(d), true
}

// NativeHandler returns the registered native handler for id, or nil.
func NativeHandler(id string) http.Handler {
	mu.RLock()
	h := natives[id]
	if h != nil {
		mu.RUnlock()
		return h
	}
	factory := nativeFacts[id]
	d := deps
	ready := depsReady
	mu.RUnlock()
	if factory != nil && ready {
		mu.Lock()
		defer mu.Unlock()
		if natives[id] == nil {
			natives[id] = factory(d)
		}
		return natives[id]
	}
	return nil
}

// NativeIDs returns the sorted ids that have a native handler registered.
func NativeIDs() []string {
	mu.RLock()
	defer mu.RUnlock()
	out := make([]string, 0, len(natives))
	for id := range natives {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

/* ---------------- lifecycle hooks ---------------- */

// RegisterLifecycle registers lifecycle callbacks for a built-in plugin. It is
// intended to be called from the plugin package's init().
func RegisterLifecycle(id string, lc Lifecycle) {
	if strings.TrimSpace(id) == "" {
		return
	}
	mu.Lock()
	defer mu.Unlock()
	lifecycles[id] = lc
}

// LifecycleStart runs the registered Start hook for id (no-op when the plugin
// has no lifecycle or no Start hook).
func LifecycleStart(ctx context.Context, id string) error {
	mu.RLock()
	lc, ok := lifecycles[id]
	mu.RUnlock()
	if !ok || lc.Start == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return lc.Start(ctx, GetDeps())
}

// LifecycleStop runs the registered Stop hook for id (no-op when unregistered).
func LifecycleStop(ctx context.Context, id string) error {
	mu.RLock()
	lc, ok := lifecycles[id]
	mu.RUnlock()
	if !ok || lc.Stop == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return lc.Stop(ctx)
}

// LifecycleStopAll runs every registered Stop hook concurrently and waits for
// them, bounded by ctx (callers pass a short timeout such as 3s).
func LifecycleStopAll(ctx context.Context) {
	if ctx == nil {
		ctx = context.Background()
	}
	mu.RLock()
	ids := make([]string, 0, len(lifecycles))
	for id, lc := range lifecycles {
		if lc.Stop != nil {
			ids = append(ids, id)
		}
	}
	mu.RUnlock()
	if len(ids) == 0 {
		return
	}
	var wg sync.WaitGroup
	for _, id := range ids {
		wg.Add(1)
		go func(id string) {
			defer wg.Done()
			if err := LifecycleStop(ctx, id); err != nil {
				log.Printf("[builtin] 停止插件 %s 失败: %v", id, err)
			}
		}(id)
	}
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
	}
}

// LifecycleRefresh invokes the Refresh hook of every registered plugin that
// provides one (used after backup restore / database generation changes).
func LifecycleRefresh(ctx context.Context) {
	if ctx == nil {
		ctx = context.Background()
	}
	mu.RLock()
	type refreshItem struct {
		id string
		fn func(context.Context) error
	}
	items := make([]refreshItem, 0, len(lifecycles))
	for id, lc := range lifecycles {
		if lc.Refresh != nil {
			items = append(items, refreshItem{id: id, fn: lc.Refresh})
		}
	}
	mu.RUnlock()
	for _, it := range items {
		if err := it.fn(ctx); err != nil {
			log.Printf("[builtin] 刷新插件 %s 失败: %v", it.id, err)
		}
	}
}

// LifecycleHealth returns the registered health snapshot for id, or nil.
func LifecycleHealth(id string) map[string]any {
	mu.RLock()
	lc, ok := lifecycles[id]
	mu.RUnlock()
	if !ok || lc.Health == nil {
		return nil
	}
	return lc.Health()
}

/* ---------------- public (cookie-less) plugin API prefixes ---------------- */

// RegisterPublicAPI registers a plugin API path prefix that skips the host's
// cookie/CSRF auth check when guard(r) is true. The plugin handler itself is
// responsible for authenticating those requests (e.g. worker capability token).
func RegisterPublicAPI(pluginID, prefix string, guard func(*http.Request) bool) {
	if pluginID == "" || prefix == "" {
		return
	}
	mu.Lock()
	defer mu.Unlock()
	publicPrefix[pluginID+"\x00"+prefix] = publicAPI{pluginID: pluginID, prefix: prefix, guard: guard}
}

// PublicAPIAllowed reports whether r targets a registered public plugin API
// prefix and its guard accepts the request. The returned pluginID identifies
// the owning plugin.
func PublicAPIAllowed(r *http.Request) (string, bool) {
	if r == nil || r.URL == nil {
		return "", false
	}
	p := r.URL.Path
	mu.RLock()
	defer mu.RUnlock()
	for _, api := range publicPrefix {
		if !strings.HasPrefix(p, api.prefix) {
			continue
		}
		if api.guard != nil && !api.guard(r) {
			continue
		}
		return api.pluginID, true
	}
	return "", false
}

func cloneDefinition(d Definition) Definition {
	c := d
	if d.Permissions != nil {
		c.Permissions = append([]string(nil), d.Permissions...)
	}
	if d.Contributes.Panels != nil {
		c.Contributes.Panels = append([]Panel(nil), d.Contributes.Panels...)
	}
	if d.Contributes.Tools != nil {
		c.Contributes.Tools = append([]Tool(nil), d.Contributes.Tools...)
	}
	if d.Contributes.Snippets != nil {
		c.Contributes.Snippets = append([]Snippet(nil), d.Contributes.Snippets...)
	}
	if d.Contributes.Themes != nil {
		c.Contributes.Themes = append([]Theme(nil), d.Contributes.Themes...)
	}
	if d.Contributes.TerminalMenu != nil {
		c.Contributes.TerminalMenu = append([]TerminalMenu(nil), d.Contributes.TerminalMenu...)
	}
	if d.Backend != nil {
		b := *d.Backend
		c.Backend = &b
	}
	return c
}
