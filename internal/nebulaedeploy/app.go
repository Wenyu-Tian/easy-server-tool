// Package nebulaedeploy implements the built-in native plugin "nebula-deploy"
// (NEBULA Deploy): an AI-facing server deploy layer with local-first bundle
// validation, immutable versioned releases, blue/green switching, health
// checks, automatic rollback, one-click code+data recovery (confirmed), managed
// databases, and domain/HTTPS management.
package nebulaedeploy

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/crypto"
	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

const (
	// PluginID is the built-in plugin id.
	PluginID = "nebula-deploy"
	// PluginVersion is advertised on the plugin manifest and GET /.
	PluginVersion = "1.0.0"
	// SchemaVersionKVKey stores the nd_* schema version in kv.
	SchemaVersionKVKey = schemaVersionKVKey

	maxJSONBodyBytes = 1 << 20
	defaultBundleMB  = 60
	defaultPortMin   = 20000
	defaultPortMax   = 29999
	defaultProxyPort = 30080
)

var (
	errBodyTooLarge = errors.New("请求体过大（上限 1MB）")
	errDBNotReady   = errors.New("宿主能力缺失：数据库不可用")
)

// App is the singleton NEBULA Deploy plugin handler and runtime owner.
type App struct {
	deps builtin.Deps
	db   builtin.DBHandle
	mu   sync.Mutex

	root        string // host root prefix ("" = real /)
	runtimeMode string // auto | docker | systemd | fake
	fake        bool
	serverID    string

	ctx    context.Context
	cancel context.CancelFunc

	schemaGen     uint64
	schemaVersion int
	schemaMu      sync.Mutex
	started       bool
	lastErr       string

	// adapters (injectable for tests)
	rt    Runtime
	px    Proxy
	cert  CertProvider
	dns   DNSResolver
	dbdrv DBDriver

	// serializes mutating operations per app
	opMu     sync.Mutex
	appLocks map[string]*sync.Mutex

	deployMu sync.Mutex // deploy/rollback/recover serialization per app handled via appLock

	// rate limiting for agent API
	rlMu sync.Mutex
	rl   map[string][]time.Time

	settingsMu sync.Mutex
	settings   *Settings
	maintMu    sync.Mutex

	// crash/restart reconciliation state
	reconcileMu   sync.Mutex
	reconciled    bool
	lastReconcile ReconcileSummary

	eventMu      sync.Mutex
	recentEvents []map[string]any

	muxOnce sync.Once
	mux     *http.ServeMux
}

// NewApp constructs the plugin App from host deps. It never calls
// builtin.GetDeps (SetDeps invokes the native factory while holding its lock)
// and does not touch the database; Start/ensureSchema do that lazily.
func NewApp(deps builtin.Deps) *App {
	root := strings.TrimRight(strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_ROOT")), "/")
	fake := os.Getenv("NEBULA_DEPLOY_FAKE") == "1"
	mode := strings.ToLower(strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_RUNTIME")))
	if mode == "" {
		mode = "auto"
	}
	if fake && mode == "auto" {
		mode = "fake"
	}
	a := &App{
		deps:        deps,
		db:          deps.DB,
		root:        root,
		runtimeMode: mode,
		fake:        fake,
		appLocks:    map[string]*sync.Mutex{},
		rl:          map[string][]time.Time{},
	}
	a.dbdrv = newDBDriver(a)
	return a
}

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
	if d.Audit != nil {
		a.deps.Audit = d.Audit
	}
	if d.Events != nil {
		a.deps.Events = d.Events
	}
}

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

// Start initializes the plugin, schema, adapters, serverId and background loops.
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
	if a.currentDB() == nil {
		a.mu.Lock()
		a.lastErr = errDBNotReady.Error()
		a.mu.Unlock()
		return errDBNotReady
	}
	if err := a.ensureSchema(ctx); err != nil {
		a.mu.Lock()
		a.lastErr = err.Error()
		a.mu.Unlock()
		return err
	}
	runCtx, cancel := context.WithCancel(ctx)
	a.mu.Lock()
	a.ctx = runCtx
	a.cancel = cancel
	a.lastErr = ""
	a.mu.Unlock()

	// serverId (persisted in nd_settings) and settings.
	if _, err := a.serverIdentity(runCtx); err != nil {
		cancel()
		return err
	}
	if _, err := a.loadSettings(runCtx); err != nil {
		cancel()
		return err
	}
	a.rt = chooseRuntime(a, runCtx)
	a.px = newProxy(a)
	a.cert = newCertProvider(a)
	a.dns = newDNSResolver(a)
	a.dbdrv = newDBDriver(a)
	a.resyncProxy(runCtx)

	// Converge state left by an interrupted deploy/recover before serving requests.
	a.reconcileMu.Lock()
	a.reconciled = false
	a.reconcileMu.Unlock()
	a.ensureReconciled(runCtx)

	a.mu.Lock()
	a.started = true
	a.mu.Unlock()

	go a.maintenanceLoop(runCtx)
	// Retention cleanup runs on engine start as well as periodically.
	go func() {
		defer func() { _ = recover() }()
		a.gcSnapshotsAndBackups(runCtx)
	}()
	return nil
}

// Stop cancels background work. Idempotent.
func (a *App) Stop(ctx context.Context) error {
	a.mu.Lock()
	cancel := a.cancel
	a.cancel = nil
	a.started = false
	a.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	return nil
}

// Refresh re-runs the idempotent schema after a host database restore.
func (a *App) Refresh(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if a.currentDB() == nil {
		return errDBNotReady
	}
	a.mu.Lock()
	a.schemaVersion = 0
	a.mu.Unlock()
	if err := a.ensureSchema(ctx); err != nil {
		return err
	}
	a.settingsMu.Lock()
	a.settings = nil
	a.settingsMu.Unlock()
	_, _ = a.loadSettings(ctx)
	return nil
}

// Health returns the plugin health snapshot.
func (a *App) Health() map[string]any {
	a.mu.Lock()
	defer a.mu.Unlock()
	rtName := ""
	if a.rt != nil {
		rtName = a.rt.Name()
	}
	ok := a.started && a.lastErr == ""
	pxName, certName, dnsName := "", "", ""
	if a.px != nil {
		pxName = a.px.Name()
	}
	if a.cert != nil {
		certName = a.cert.Name()
	}
	if a.dns != nil {
		if _, ok := a.dns.(*fakeDNSResolver); ok {
			dnsName = "fake"
		} else {
			dnsName = "system"
		}
	}
	return map[string]any{
		"ok": ok, "plugin": PluginID, "version": PluginVersion, "started": a.started,
		"runtimeBackend": rtName, "runtimeMode": a.runtimeMode, "fake": a.fake,
		"proxyBackend": pxName, "certProvider": certName, "dnsResolver": dnsName,
		"serverId": a.serverID, "schemaVersion": a.schemaVersion, "lastError": a.lastErr,
		"recovery": a.recoveryInfo(),
	}
}

// maintenanceLoop runs periodic tasks: confirm expiry, daily DB backups, cert renewal, snapshot/backup GC.
func (a *App) maintenanceLoop(ctx context.Context) {
	tickSec := envInt("NEBULA_DEPLOY_MAINT_TICK_SEC", 60)
	if tickSec < 1 {
		tickSec = 60
	}
	ticker := time.NewTicker(time.Duration(tickSec) * time.Second)
	defer ticker.Stop()
	var lastGCTime time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			func() {
				defer func() { _ = recover() }()
				a.expireConfirmations(ctx)
				a.gcExpiredPreviews(ctx)
				_, _ = a.cleanupExpiredTokens(ctx, 30*24*time.Hour)
				// daily backups + retention at the configured schedule (default 03:00 local).
				a.maybeRunScheduledBackups(ctx)
				if time.Since(lastGCTime) > 30*time.Minute {
					lastGCTime = time.Now()
					a.gcSnapshotsAndBackups(ctx)
				}
			}()
		}
	}
}

func (a *App) appLock(appID string) *sync.Mutex {
	a.opMu.Lock()
	defer a.opMu.Unlock()
	l := a.appLocks[appID]
	if l == nil {
		l = &sync.Mutex{}
		a.appLocks[appID] = l
	}
	return l
}

/* ---------------- host root & path helpers ---------------- */

// hostPath maps an absolute host path under the configured root prefix.
func (a *App) hostPath(p string) string {
	p = filepath.Clean("/" + strings.TrimSpace(p))
	if a.root == "" {
		return p
	}
	return filepath.Join(a.root, p)
}

func (a *App) usersRoot() string    { return a.hostPath("/var/lib/nebula/users") }
func (a *App) etcDeployDir() string { return a.hostPath("/etc/nebula/deploy") }

// appDir returns <root>/var/lib/nebula/users/<user>/apps/<slug>.
func (a *App) appDir(user, slug string) string {
	return filepath.Join(a.usersRoot(), sanitizeSegment(user), "apps", sanitizeSegment(slug))
}

// dbDir returns <root>/var/lib/nebula/users/<user>/databases/<name>.
func (a *App) dbDir(user, name string) string {
	return filepath.Join(a.usersRoot(), sanitizeSegment(user), "databases", sanitizeSegment(name))
}

func sanitizeSegment(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(s)) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9', r == '-', r == '_':
			b.WriteRune(r)
		default:
			b.WriteRune('-')
		}
	}
	out := strings.Trim(b.String(), "-_")
	if out == "" {
		out = "app"
	}
	if len(out) > 40 {
		out = out[:40]
	}
	return out
}

/* ---------------- HTTP helpers ---------------- */

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"error": msg})
}

// apiError is a structured error with a stable code and optional details.
type apiError struct {
	Status  int
	Code    string
	Message string
	Details map[string]any
}

func (e *apiError) Error() string { return e.Message }

func newAPIError(status int, code, msg string, details map[string]any) *apiError {
	return &apiError{Status: status, Code: code, Message: msg, Details: details}
}

func writeAPIError(w http.ResponseWriter, err *apiError) {
	if err == nil {
		return
	}
	body := map[string]any{"error": err.Message, "code": err.Code}
	if len(err.Details) > 0 {
		body["details"] = err.Details
	}
	writeJSON(w, err.Status, body)
}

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

func writeDecodeErr(w http.ResponseWriter, err error) {
	if errors.Is(err, errBodyTooLarge) {
		writeAPIError(w, newAPIError(http.StatusRequestEntityTooLarge, "ND_E_TOO_LARGE", err.Error(), nil))
		return
	}
	writeAPIError(w, newAPIError(http.StatusBadRequest, "ND_E_BAD_REQUEST", err.Error(), nil))
}

func newID(prefix string) string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		return prefix + "_" + randomHex(16)
	}
	return prefix + "_" + hex.EncodeToString(b)
}

func randomHex(n int) string {
	b := make([]byte, n/2+1)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)[:n]
}

func randomSecret(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return base64URLEncode(b)
}

func nowISO() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
}

func isISOEmpty(s string) bool { return strings.TrimSpace(s) == "" }

func parseISO(s string) (time.Time, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{"2006-01-02T15:04:05.000Z", time.RFC3339Nano, time.RFC3339} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}

func envInt(key string, def int) int {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

/* ---------------- audit ---------------- */

// audit writes both the host audit sink and the nd_audit table. Sensitive
// values are redacted before they reach either sink.
func (a *App) audit(ctx context.Context, actor, tokenID, appID, action, risk string, ok bool, summary string, meta map[string]any) {
	user := "admin"
	if actor == "agent" {
		user = "admin"
	}
	cleanSummary := RedactString(summary)
	cleanMeta := RedactMap(meta)
	if a.deps.Audit != nil {
		hostMeta := map[string]any{"plugin": PluginID, "action": action, "risk": risk, "ok": ok}
		for k, v := range cleanMeta {
			hostMeta[k] = v
		}
		a.deps.Audit("deploy", "NEBULA Deploy："+cleanSummary, "", "", hostMeta)
	}
	row := AuditRow{ID: newID("aud"), TS: nowISO(), User: user, Actor: actor, TokenID: tokenID, AppID: appID,
		Action: action, Risk: risk, OK: ok, Summary: cleanSummary, Meta: cleanMeta}
	_ = a.insertAudit(ctx, &row)
}

func (a *App) event(kind string, payload map[string]any) {
	if a == nil {
		return
	}
	clean := RedactMap(payload)
	rec := map[string]any{"kind": kind, "ts": nowISO(), "payload": clean}
	a.eventMu.Lock()
	a.recentEvents = append(a.recentEvents, rec)
	if len(a.recentEvents) > 100 {
		a.recentEvents = a.recentEvents[len(a.recentEvents)-100:]
	}
	a.eventMu.Unlock()
	if a.deps.Events == nil {
		return
	}
	func() {
		defer func() { _ = recover() }()
		a.deps.Events(kind, clean)
	}()
}

// recentEventsSnapshot returns the latest plugin events (oldest first), most
// recent `limit` entries.
func (a *App) recentEventsSnapshot(limit int) []map[string]any {
	a.eventMu.Lock()
	defer a.eventMu.Unlock()
	n := len(a.recentEvents)
	if limit <= 0 || limit > n {
		limit = n
	}
	out := make([]map[string]any, 0, limit)
	for _, ev := range a.recentEvents[n-limit:] {
		out = append(out, ev)
	}
	return out
}

/* ---------------- crypto & secret helpers ---------------- */

func encryptSecret(plain string) (string, error) {
	if strings.TrimSpace(plain) == "" {
		return "", nil
	}
	return crypto.EncryptSecret(plain)
}

func decryptSecret(enc string) (string, error) {
	if strings.TrimSpace(enc) == "" {
		return "", nil
	}
	return crypto.DecryptSecret(enc)
}

/* ---------------- redaction ---------------- */

var sensitiveKeyParts = []string{"password", "passwd", "pwd", "secret", "token", "api_key", "apikey", "private_key", "access_key", "credential", "external_url", "externalurl", "connection_string", "connectionstring"}

// isSensitiveKey reports whether a map/column key looks like a secret.
func isSensitiveKey(k string) bool {
	lk := strings.ToLower(strings.TrimSpace(k))
	for _, part := range sensitiveKeyParts {
		if strings.Contains(lk, part) {
			return true
		}
	}
	return false
}

// RedactString scrubs tokens, encrypted payloads and credential-bearing URLs.
func RedactString(s string) string {
	if s == "" {
		return s
	}
	out := s
	// ndt_ tokens and enc:v1: payloads
	out = redactPattern(out, `ndt_[A-Za-z0-9_-]{12,}`, "ndt_***")
	out = redactPattern(out, `enc:v1:[A-Za-z0-9_:/+=-]+`, "enc:v1:***")
	out = redactPattern(out, `nb_[A-Za-z0-9_-]{16,}`, "nb_***")
	// connection strings scheme://user:pass@host
	out = redactPattern(out, `([a-zA-Z][a-zA-Z0-9+.-]*://)([^/\s:@]+):([^/\s@]+)@`, "${1}***:***@")
	// password=... in k=v text
	out = redactPattern(out, `(?i)(password|passwd|pwd|secret|token)=([^\s&;"']+)`, "${1}=***")
	return out
}

// RedactMap returns a deep copy with sensitive keys and string values scrubbed.
func RedactMap(m map[string]any) map[string]any {
	if m == nil {
		return nil
	}
	out := make(map[string]any, len(m))
	for k, v := range m {
		if isSensitiveKey(k) {
			out[k] = "***"
			continue
		}
		out[k] = redactValue(v)
	}
	return out
}

func redactValue(v any) any {
	switch t := v.(type) {
	case string:
		return RedactString(t)
	case map[string]any:
		return RedactMap(t)
	case []any:
		out := make([]any, len(t))
		for i, x := range t {
			out[i] = redactValue(x)
		}
		return out
	case []string:
		out := make([]string, len(t))
		for i, x := range t {
			out[i] = RedactString(x)
		}
		return out
	default:
		return v
	}
}

func redactPattern(s, pattern, repl string) string {
	re, err := compileRegexp(pattern)
	if err != nil {
		return s
	}
	return re.ReplaceAllString(s, repl)
}

/* ---------------- misc ---------------- */

func errorJSON(code, msg string, details map[string]any) map[string]any {
	out := map[string]any{"code": code, "message": msg}
	if len(details) > 0 {
		out["details"] = details
	}
	return out
}

func ptrBool(v bool) *bool { return &v }

func sqlNullString(s string) sql.NullString {
	if s == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: s, Valid: true}
}

func formatErr(format string, args ...any) error { return fmt.Errorf(format, args...) }

func nowUTCAdd(d time.Duration) time.Time { return time.Now().UTC().Add(d) }
