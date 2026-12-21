// Package servershield implements the built-in native plugin "server-shield"
// (安全卫士): a host-as-server security center covering overview & score,
// SSH management, firewall, hardening, detection, web/PHP security, word
// filter, intrusion defense and scan detection.
package servershield

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

const (
	// PluginID is the built-in plugin id.
	PluginID = "server-shield"
	// PluginVersion is advertised on the plugin manifest and GET /.
	PluginVersion = "1.0.0"
	// schemaVersion is the current ss_* schema version stored in
	// kv["shield.schemaVersion"].
	schemaVersion = 1
	// schemaVersionKVKey is the host kv key holding the schema version.
	schemaVersionKVKey = "shield.schemaVersion"
	// maxJSONBodyBytes caps JSON request bodies for plugin endpoints.
	maxJSONBodyBytes = 1 << 20
)

// errBodyTooLarge is returned by decodeJSON when a request body exceeds 1MB.
var errBodyTooLarge = errors.New("请求体过大（上限 1MB）")

// errDBNotReady is returned when the host DB handle is unavailable.
var errDBNotReady = errors.New("宿主能力缺失：数据库不可用")

// App is the singleton server-shield plugin handler and runtime owner.
type App struct {
	deps      builtin.Deps
	db        builtin.DBHandle
	mu        sync.Mutex
	runner    Runner
	root      string // "" = real root
	ctx       context.Context
	cancel    context.CancelFunc
	schemaGen uint64
	cacheMu   sync.Mutex
	cache     map[string]cacheEntry

	// fake is true when NEBULA_SHIELD_FAKE=1 (NEBULA_SHIELD_ROOT redirects
	// host paths and commands never run for real).
	fake bool
	// started/schemaVersion/lastErr track lifecycle state for Health().
	started       bool
	starting      bool
	schemaVersion int
	lastErr       string
	schemaMu      sync.Mutex
}

// cacheEntry is one cached JSON-able value with its expiry time.
type cacheEntry struct {
	val     any
	expires time.Time
}

// NewApp constructs the plugin App from host deps. It never calls
// builtin.GetDeps (SetDeps invokes the native factory while holding its lock)
// and does not touch the database; Start/ensureSchema do that lazily.
func NewApp(deps builtin.Deps) *App {
	fake := os.Getenv("NEBULA_SHIELD_FAKE") == "1"
	root := ""
	if fake {
		root = strings.TrimSpace(os.Getenv("NEBULA_SHIELD_ROOT"))
	}
	var runner Runner
	if fake {
		runner = NewFakeRunner(root)
	} else {
		runner = &localRunner{}
	}
	return &App{
		deps:   deps,
		db:     deps.DB,
		runner: runner,
		root:   root,
		fake:   fake,
		cache:  map[string]cacheEntry{},
	}
}

// bindDeps updates host deps when the lifecycle Start hook hands us a fresh
// snapshot (same values as the factory deps).
func (a *App) bindDeps(d builtin.Deps) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if d.DB != nil {
		a.db = d.DB
		a.deps.DB = d.DB
	}
	if d.BaseURL != "" {
		a.deps.BaseURL = d.BaseURL
	}
	if d.DataDir != "" {
		a.deps.DataDir = d.DataDir
	}
	if d.Version != "" {
		a.deps.Version = d.Version
	}
	if d.HostCreds != nil {
		a.deps.HostCreds = d.HostCreds
	}
	if d.Audit != nil {
		a.deps.Audit = d.Audit
	}
	if d.Events != nil {
		a.deps.Events = d.Events
	}
	if d.Runtime != nil {
		a.deps.Runtime = d.Runtime
	}
}

// currentDB returns the active DB handle (nil-safe).
func (a *App) currentDB() builtin.DBHandle {
	if a == nil {
		return nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.db == nil && a.deps.DB != nil {
		a.db = a.deps.DB
	}
	return a.db
}

// currentRunner returns the active command runner.
func (a *App) currentRunner() Runner {
	if a == nil {
		return nil
	}
	a.mu.Lock()
	r := a.runner
	a.mu.Unlock()
	if r == nil {
		return &localRunner{}
	}
	return r
}

// Start initializes the schema and records the background context. Safe to
// call multiple times; returns an error when the host DB is unavailable.
func (a *App) Start(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	a.mu.Lock()
	if a.started {
		a.mu.Unlock()
		return nil
	}
	a.mu.Unlock()

	if db := a.currentDB(); db == nil {
		a.mu.Lock()
		a.lastErr = errDBNotReady.Error()
		a.mu.Unlock()
		return errDBNotReady
	}

	runCtx, cancel := context.WithCancel(ctx)
	a.mu.Lock()
	a.ctx = runCtx
	a.cancel = cancel
	a.starting = true
	a.lastErr = ""
	a.mu.Unlock()

	if err := a.ensureSchema(runCtx); err != nil {
		a.mu.Lock()
		a.starting = false
		a.started = false
		a.cancel = nil
		a.ctx = nil
		a.lastErr = "初始化安全卫士数据失败：" + err.Error()
		a.mu.Unlock()
		cancel()
		return err
	}

	a.mu.Lock()
	a.starting = false
	a.started = true
	a.mu.Unlock()

	// 后台任务：到期自动解封（每 30s）+ 入侵防御定时巡检（intervalSec≥60 时启用）
	go a.expiredBlocksLoop(runCtx)
	a.startIntrusionLoop(runCtx)
	return nil
}

// expiredBlocksLoop periodically releases time-limited firewall blocks whose
// expires_at has passed.
func (a *App) expiredBlocksLoop(ctx context.Context) {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			func() {
				defer func() { _ = recover() }()
				a.releaseExpiredBlocks(ctx)
			}()
		}
	}
}

// Stop cancels background work. Idempotent; data is preserved.
func (a *App) Stop(ctx context.Context) error {
	a.mu.Lock()
	cancel := a.cancel
	a.cancel = nil
	a.ctx = nil
	a.started = false
	a.starting = false
	a.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	return nil
}

// Refresh is called after a backup restore / database generation change: it
// re-runs the idempotent schema and clears the response cache.
func (a *App) Refresh(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if db := a.currentDB(); db == nil {
		return errDBNotReady
	}
	if err := a.ensureSchema(ctx); err != nil {
		return err
	}
	a.clearCache()
	return nil
}

// Health returns the plugin health snapshot merged into host plugin health.
func (a *App) Health() map[string]any {
	a.mu.Lock()
	started := a.started
	lastErr := a.lastErr
	ver := a.schemaVersion
	a.mu.Unlock()
	platform := a.platform()
	protected := false
	if db := a.currentDB(); db != nil {
		if raw, err := a.getSetting(context.Background(), "protection_enabled"); err == nil {
			var b bool
			if json.Unmarshal([]byte(raw), &b) == nil {
				protected = b
			}
		}
	}
	out := map[string]any{
		"ok":                started && lastErr == "",
		"schemaVersion":     ver,
		"platform":          platform,
		"protectionEnabled": protected,
	}
	if lastErr != "" {
		out["lastError"] = lastErr
	}
	return out
}

// ensureSchema applies the idempotent ss_* DDL when the DB generation changed
// or the schema has never been applied.
func (a *App) ensureSchema(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	gen := db.Generation()
	a.mu.Lock()
	if a.schemaGen == gen && a.schemaVersion > 0 {
		a.mu.Unlock()
		return nil
	}
	a.mu.Unlock()

	a.schemaMu.Lock()
	defer a.schemaMu.Unlock()

	a.mu.Lock()
	if a.schemaGen == gen && a.schemaVersion > 0 {
		a.mu.Unlock()
		return nil
	}
	a.mu.Unlock()

	genBefore := db.Generation()
	ver, err := applySSSchema(ctx, db)
	if err != nil {
		return err
	}
	a.mu.Lock()
	a.schemaGen = genBefore
	a.schemaVersion = ver
	a.mu.Unlock()
	return nil
}

// ensureSchemaIfStale cheaply checks the DB generation and re-runs ensureSchema
// only when it changed.
func (a *App) ensureSchemaIfStale(ctx context.Context) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	gen := db.Generation()
	a.mu.Lock()
	fresh := a.schemaGen == gen && a.schemaVersion > 0
	a.mu.Unlock()
	if fresh {
		return nil
	}
	return a.ensureSchema(ctx)
}

// mux builds the plugin HTTP router on every request (stateless; cheap) so
// that there is no initialization race with the factory.
func (a *App) mux() *http.ServeMux {
	mux := http.NewServeMux()
	a.registerOverview(mux)
	a.registerAlerts(mux)
	a.registerSSH(mux)
	a.registerFirewall(mux)
	a.registerScanDetect(mux)
	a.registerHardening(mux)
	a.registerDetect(mux)
	a.registerWeb(mux)
	a.registerWordFilter(mux)
	a.registerIntrusion(mux)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeErr(w, http.StatusNotFound, "接口不存在")
	})
	return mux
}

// ServeHTTP is the native plugin handler entry (relative paths after the host
// stripped /api/plugins/server-shield/api).
func (a *App) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if a.currentDB() == nil {
		writeErr(w, http.StatusServiceUnavailable, errDBNotReady.Error())
		return
	}
	if err := a.ensureSchemaIfStale(r.Context()); err != nil {
		writeErr(w, http.StatusServiceUnavailable, "初始化安全卫士数据失败："+err.Error())
		return
	}
	defer func() {
		if rec := recover(); rec != nil {
			writeErr(w, http.StatusInternalServerError, "服务器内部错误")
		}
	}()
	a.mux().ServeHTTP(w, r)
}

/* ---------------- shared helpers ---------------- */

// writeJSON writes a JSON response with no-store caching.
func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// writeErr writes {"error": msg}.
func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"error": msg})
}

// decodeJSON decodes a JSON request body with a 1MB limit. Errors are Chinese.
func decodeJSON(r *http.Request, dst any) error {
	if r == nil || r.Body == nil {
		return errors.New("请求体为空")
	}
	defer r.Body.Close()
	data, err := io.ReadAll(io.LimitReader(r.Body, maxJSONBodyBytes+1))
	if err != nil {
		return errors.New("读取请求体失败")
	}
	if len(data) > maxJSONBodyBytes {
		return errBodyTooLarge
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return errors.New("请求体为空")
	}
	if err := json.Unmarshal(data, dst); err != nil {
		return errors.New("请求体不是合法的 JSON")
	}
	return nil
}

// writeDecodeErr maps decodeJSON errors to 413 (too large) or 400.
func writeDecodeErr(w http.ResponseWriter, err error) {
	if errors.Is(err, errBodyTooLarge) {
		writeErr(w, http.StatusRequestEntityTooLarge, err.Error())
		return
	}
	writeErr(w, http.StatusBadRequest, err.Error())
}

// newID returns prefix + "_" + 16 hex characters.
func newID(prefix string) string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		return prefix + "_" + shieldRandHex(16)
	}
	return prefix + "_" + hex.EncodeToString(b)
}

// nowISO returns the current UTC time as 2006-01-02T15:04:05.000Z.
func nowISO() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
}

// audit forwards to the host audit sink (nil-safe).
func (a *App) audit(typ, msg, hostID, hostName string, meta map[string]any) {
	if a == nil || a.deps.Audit == nil {
		return
	}
	a.deps.Audit(typ, msg, hostID, hostName, meta)
}

// tx runs fn inside a short transaction.
func (a *App) tx(ctx context.Context, fn func(tx *sql.Tx) error) error {
	if ctx == nil {
		ctx = context.Background()
	}
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		_ = tx.Rollback()
		return err
	}
	if err := tx.Commit(); err != nil {
		_ = tx.Rollback()
		return err
	}
	return nil
}

// clipRunes truncates s to at most n runes.
func clipRunes(s string, n int) string {
	if n <= 0 {
		return ""
	}
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

// queryInt runs a single-integer SELECT (0 on error).
func (a *App) queryInt(ctx context.Context, query string, args ...any) int {
	db := a.currentDB()
	if db == nil {
		return 0
	}
	if ctx == nil {
		ctx = context.Background()
	}
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return 0
	}
	defer rows.Close()
	n := 0
	if rows.Next() {
		_ = rows.Scan(&n)
	}
	return n
}

// isUniqueErr reports whether err is a SQLite UNIQUE constraint violation.
func isUniqueErr(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "unique constraint") || strings.Contains(msg, "constraint failed: unique")
}
