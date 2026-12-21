package wenyubots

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
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
	"github.com/nebula-console/nebula/internal/store"
)

// maxJSONBodyBytes caps JSON request bodies for plugin endpoints.
const maxJSONBodyBytes = 1 << 20

// errBodyTooLarge is returned by decodeJSON when a request body exceeds 1MB.
var errBodyTooLarge = errors.New("请求体过大（上限 1MB）")

// App is the singleton Wenyu Bots plugin handler and runtime owner.
type App struct {
	deps   builtin.Deps
	db     builtin.DBHandle
	bus    *Bus
	mu     sync.Mutex
	ctx    context.Context
	cancel context.CancelFunc

	schemaGen     uint64
	schemaVersion int

	engine  *Engine
	policy  *PolicyEngine
	secrets *SecretBox

	// W01 internal bookkeeping.
	started  bool
	starting bool
	lastErr  string
	ftsReady bool
	schemaMu sync.Mutex
	muxOnce  sync.Once
	mux      *http.ServeMux
}

// NewApp constructs the plugin App from host deps. It never calls
// builtin.GetDeps (SetDeps invokes the native factory while holding its lock)
// and does not touch the database; Start/ensureSchema do that lazily.
func NewApp(deps builtin.Deps) *App {
	return &App{
		deps: deps,
		db:   deps.DB,
		bus:  newBus(),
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

// Start ensures the schema, prepares the event bus, policy/secret boxes and
// engine, starts the engine and background workers. Idempotent.
func (a *App) Start(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	a.mu.Lock()
	if a.started {
		a.mu.Unlock()
		return nil
	}
	if a.starting {
		// Another Start is in progress; wait for it to finish.
		a.mu.Unlock()
		for {
			time.Sleep(5 * time.Millisecond)
			a.mu.Lock()
			if a.started {
				a.mu.Unlock()
				return nil
			}
			if !a.starting {
				errMsg := a.lastErr
				a.mu.Unlock()
				if errMsg != "" {
					return errors.New(errMsg)
				}
				return nil
			}
			a.mu.Unlock()
		}
	}
	if a.db == nil && a.deps.DB != nil {
		a.db = a.deps.DB
	}
	if a.db == nil {
		a.lastErr = "宿主能力缺失：数据库不可用"
		a.mu.Unlock()
		return errors.New(a.lastErr)
	}
	if a.bus == nil || a.bus.isClosed() {
		a.bus = newBus()
	}
	runCtx, cancel := context.WithCancel(ctx)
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
		a.lastErr = "初始化 Bots 数据失败：" + err.Error()
		a.mu.Unlock()
		cancel()
		return err
	}

	a.mu.Lock()
	a.secrets = newSecretBox(a)
	a.policy = newPolicy(a)
	engine := newEngine(a)
	a.engine = engine
	a.starting = false
	a.started = true
	a.mu.Unlock()

	engine.Start(runCtx)
	a.startBackground(runCtx)
	return nil
}

// Stop stops the engine, closes the event bus (dropping SSE clients) and
// cancels background workers. Idempotent; data is preserved.
func (a *App) Stop(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	a.mu.Lock()
	if !a.started && a.cancel == nil && (a.bus == nil || a.bus.isClosed()) {
		a.mu.Unlock()
		return nil
	}
	engine := a.engine
	a.engine = nil
	cancel := a.cancel
	a.cancel = nil
	a.ctx = nil
	a.started = false
	a.starting = false
	bus := a.bus
	a.mu.Unlock()

	if engine != nil {
		engine.Stop(ctx)
	}
	if cancel != nil {
		cancel()
	}
	if bus != nil {
		bus.Close()
	}
	a.mu.Lock()
	if a.bus == bus {
		a.bus = newBus()
	}
	a.mu.Unlock()
	return nil
}

// Refresh is called after a backup restore / database generation change: it
// re-runs the idempotent schema, recovers orphaned dispatches and publishes a
// snapshot event so SSE clients refetch.
func (a *App) Refresh(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	a.mu.Lock()
	if a.db == nil && a.deps.DB != nil {
		a.db = a.deps.DB
	}
	a.mu.Unlock()
	if a.db == nil {
		return errors.New("数据库不可用")
	}
	if err := a.ensureSchema(ctx); err != nil {
		return err
	}
	a.mu.Lock()
	engine := a.engine
	bus := a.bus
	a.mu.Unlock()
	if engine != nil {
		engine.Recover()
	}
	if bus != nil && !bus.isClosed() {
		latest := int64(0)
		if seq, err := wyScalarInt(ctx, a.db, `SELECT COALESCE(MAX(seq),0) FROM wy_events`, nil); err == nil {
			latest = seq
		}
		bus.Publish(Event{
			Seq:     latest,
			Ts:      nowISO(),
			Kind:    "snapshot",
			Payload: map[string]any{"seq": latest},
		})
	}
	return nil
}

// Health returns the plugin health snapshot merged into the host plugin health.
func (a *App) Health() map[string]any {
	a.mu.Lock()
	started := a.started
	starting := a.starting
	lastErr := a.lastErr
	schemaVersion := a.schemaVersion
	hasEngine := a.engine != nil
	bus := a.bus
	a.mu.Unlock()

	clients := 0
	if bus != nil {
		clients = bus.Clients()
	}
	engineState := "stopped"
	if started && hasEngine {
		engineState = "running"
	} else if starting || started {
		engineState = "starting"
	}
	out := map[string]any{
		"ok":            started && lastErr == "",
		"engine":        engineState,
		"schemaVersion": schemaVersion,
		"sseClients":    clients,
	}
	if lastErr != "" {
		out["lastError"] = lastErr
	}
	return out
}

// ensureSchema applies the idempotent wy_* DDL when the DB generation changed
// or the schema has never been applied.
func (a *App) ensureSchema(ctx context.Context) error {
	a.mu.Lock()
	db := a.db
	a.mu.Unlock()
	if db == nil {
		return errors.New("数据库不可用")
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
	version, ftsOK, err := applyWySchema(ctx, db)
	if err != nil {
		return err
	}
	a.mu.Lock()
	a.schemaGen = genBefore
	a.schemaVersion = version
	a.ftsReady = ftsOK
	a.mu.Unlock()
	return nil
}

// ensureSchemaIfStale cheaply checks the DB generation and re-runs ensureSchema
// only when it changed (covers silent auto-restore at startup).
func (a *App) ensureSchemaIfStale(ctx context.Context) error {
	a.mu.Lock()
	db := a.db
	a.mu.Unlock()
	if db == nil {
		return errors.New("数据库不可用")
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

func (a *App) hasFTS() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.ftsReady
}

func (a *App) currentBus() *Bus {
	if a == nil {
		return nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.bus
}

func (a *App) currentDB() builtin.DBHandle {
	if a == nil {
		return nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.db
}

func (a *App) baseURL() string {
	if a == nil {
		return ""
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.deps.BaseURL
}

/* ---------------- shared helpers (contract §2.2) ---------------- */

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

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
		return store.NewID(prefix)
	}
	return prefix + "_" + hex.EncodeToString(b)
}

// nowISO returns the current UTC time formatted as RFC3339 with milliseconds.
func nowISO() string {
	return store.NowISO()
}

// audit forwards to the host audit sink (nil-safe).
func (a *App) audit(typ, msg, hostID, hostName string, meta map[string]any) {
	if a == nil || a.deps.Audit == nil {
		return
	}
	a.deps.Audit(typ, msg, hostID, hostName, meta)
}

// event persists an event to wy_events, publishes it on the bus and returns
// the event with its assigned seq.
func (a *App) event(kind, botID, chatID, runID, itemID string, payload map[string]any) Event {
	ev := Event{
		Ts:      nowISO(),
		Kind:    kind,
		BotID:   botID,
		ChatID:  chatID,
		RunID:   runID,
		ItemID:  itemID,
		Payload: payload,
	}
	var payloadJSON string
	if len(payload) > 0 {
		if b, err := json.Marshal(payload); err == nil {
			payloadJSON = string(b)
		}
	}
	if payloadJSON == "" {
		payloadJSON = "{}"
	}
	if db := a.currentDB(); db != nil {
		const q = `INSERT INTO wy_events(ts, kind, bot_id, chat_id, run_id, item_id, payload_json) VALUES(?,?,?,?,?,?,?) RETURNING seq`
		if seq, err := wyReturningInt64(context.Background(), db, q, ev.Ts, ev.Kind, ev.BotID, ev.ChatID, ev.RunID, ev.ItemID, payloadJSON); err == nil {
			ev.Seq = seq
		}
	}
	if bus := a.currentBus(); bus != nil {
		bus.Publish(ev)
	}
	if a != nil && a.deps.Events != nil {
		a.deps.Events(kind, payload)
	}
	return ev
}

// tx runs fn inside a short transaction (BeginTx + Commit/Rollback).
func (a *App) tx(ctx context.Context, fn func(tx *sql.Tx) error) error {
	if ctx == nil {
		ctx = context.Background()
	}
	db := a.currentDB()
	if db == nil {
		return errors.New("数据库不可用")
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

// wyClipRunes truncates s to at most n runes.
func wyClipRunes(s string, n int) string {
	if n <= 0 {
		return ""
	}
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

// wyIsUniqueErr reports whether err is a SQLite UNIQUE constraint violation.
func wyIsUniqueErr(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "unique constraint") || strings.Contains(msg, "constraint failed: unique")
}
