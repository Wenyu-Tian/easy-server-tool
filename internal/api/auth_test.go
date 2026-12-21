package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/gorilla/websocket"

	"github.com/nebula-console/nebula/internal/config"
	"github.com/nebula-console/nebula/internal/store"
)

const testAdminPwd = "TestPass#2026"

type authEnv struct {
	e  *testEnv
	ts *httptest.Server
}

func newAuthEnv(t *testing.T, enabled bool) *authEnv {
	t.Helper()
	t.Setenv("CONSOLE_ENCRYPTION_KEY", coreTestKey)
	if enabled {
		t.Setenv("NEBULA_AUTH_PASSWORD", testAdminPwd)
	}
	dir := t.TempDir()
	db, err := store.Open(dir)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	cfg := &config.Config{
		Host: "127.0.0.1", Port: 0, DataDir: dir, Version: "test-1.0.0",
		Recording: true, RecLimit: 200000,
		SSHKeepAliveMs: 15000, SSHKeepAliveCountMax: 5, ShellHeartbeatMs: 60000,
		WSPingMs: 30000, WSPongTimeoutMs: 90000, SessionIdleTimeoutMs: 1800000,
		AuthEnabled: enabled, AuthUser: "admin", SessionTTLHours: 168,
	}
	webFS := fstest.MapFS{
		"index.html":    {Data: []byte("<!doctype html><html><body>NEBULA SPA</body></html>")},
		"assets/app.js": {Data: []byte("console.log('nebula')")},
	}
	srv := New(cfg, db, webFS)
	ts := httptest.NewServer(srv.Handler())
	e := &testEnv{t: t, srv: srv, ts: ts, db: db, dir: dir, client: ts.Client()}
	t.Cleanup(func() {
		ts.Close()
		srv.Shutdown()
		if srv.storeS != nil && srv.storeS.eng != nil {
			srv.storeS.eng.StopScheduler()
		}
		_ = db.Close()
	})
	return &authEnv{e: e, ts: ts}
}

func (a *authEnv) raw(method, path string, body any, hdr map[string]string) (*http.Response, map[string]any, string) {
	a.e.t.Helper()
	var rd *bytes.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	} else {
		rd = bytes.NewReader(nil)
	}
	req, err := http.NewRequest(method, a.ts.URL+path, rd)
	if err != nil {
		a.e.t.Fatalf("NewRequest: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	res, err := a.ts.Client().Do(req)
	if err != nil {
		a.e.t.Fatalf("Do: %v", err)
	}
	defer res.Body.Close()
	var buf bytes.Buffer
	_, _ = buf.ReadFrom(res.Body)
	var data map[string]any
	_ = json.Unmarshal(buf.Bytes(), &data)
	return res, data, buf.String()
}

func cookieHeader(cookies []*http.Cookie) map[string]string {
	var parts []string
	for _, c := range cookies {
		parts = append(parts, c.Name+"="+c.Value)
	}
	return map[string]string{"Cookie": strings.Join(parts, "; ")}
}

func (a *authEnv) login() (map[string]string, *http.Response, map[string]any) {
	a.e.t.Helper()
	res, data, text := a.raw("POST", "/api/auth/login", map[string]any{"username": "admin", "password": testAdminPwd}, nil)
	if res.StatusCode != 200 {
		a.e.t.Fatalf("login status = %d body=%s", res.StatusCode, text)
	}
	hdr := cookieHeader(res.Cookies())
	hdr["X-Requested-With"] = "XMLHttpRequest"
	return hdr, res, data
}

func TestAuthDisabledCompat(t *testing.T) {
	a := newAuthEnv(t, false)
	res, data, _ := a.raw("GET", "/api/hosts", nil, nil)
	if res.StatusCode != 200 {
		t.Fatalf("/api/hosts status = %d, want 200 when auth disabled", res.StatusCode)
	}
	_ = data
	res, data, _ = a.raw("GET", "/api/auth/me", nil, nil)
	if res.StatusCode != 200 || data["authEnabled"] != false || data["authenticated"] != true {
		t.Fatalf("/api/auth/me = %d %v", res.StatusCode, data)
	}
	// State-changing request without CSRF headers still works when auth is disabled.
	res, _, _ = a.raw("POST", "/api/snippets", map[string]any{"name": "x", "command": "echo hi"}, nil)
	if res.StatusCode != 201 {
		t.Fatalf("POST /api/snippets status = %d, want 201", res.StatusCode)
	}
}

func TestAuthUnauthenticatedBlocked(t *testing.T) {
	a := newAuthEnv(t, true)
	for _, p := range []string{"/api/hosts", "/api/settings", "/api/audit", "/api/auth/sessions", "/api/auth/tokens"} {
		res, data, _ := a.raw("GET", p, nil, nil)
		if res.StatusCode != 401 {
			t.Fatalf("GET %s status = %d, want 401", p, res.StatusCode)
		}
		if data["error"] != "未登录或会话已过期" {
			t.Fatalf("GET %s error = %v", p, data["error"])
		}
	}
	// Static and public endpoints remain accessible.
	res, _, _ := a.raw("GET", "/", nil, nil)
	if res.StatusCode != 200 {
		t.Fatalf("GET / status = %d, want 200", res.StatusCode)
	}
	if res, _, _ := a.raw("GET", "/assets/app.js", nil, nil); res.StatusCode != 200 {
		t.Fatalf("GET /assets/app.js status = %d, want 200", res.StatusCode)
	}
	res, data, _ := a.raw("GET", "/api/auth/me", nil, nil)
	if res.StatusCode != 200 || data["authenticated"] != false || data["authEnabled"] != true {
		t.Fatalf("/api/auth/me = %d %v", res.StatusCode, data)
	}
	res, data, _ = a.raw("GET", "/api/health", nil, nil)
	if res.StatusCode != 200 || data["ok"] != true || data["authEnabled"] != true {
		t.Fatalf("/api/health = %d %v", res.StatusCode, data)
	}
	if _, ok := data["dbPath"]; ok {
		t.Fatal("health should not leak dbPath when auth enabled")
	}
}

func TestAuthLoginLogoutAndCookie(t *testing.T) {
	a := newAuthEnv(t, true)
	// Wrong password → 401 without leaking which field failed.
	res, data, _ := a.raw("POST", "/api/auth/login", map[string]any{"username": "admin", "password": "nope"}, nil)
	if res.StatusCode != 401 || data["error"] != "用户名或密码错误" {
		t.Fatalf("bad login = %d %v", res.StatusCode, data)
	}
	// Rate limit: after 5 failures the IP is locked (we've already used 1) → 429.
	for i := 0; i < 4; i++ {
		res, _, _ = a.raw("POST", "/api/auth/login", map[string]any{"username": "admin", "password": "nope"}, nil)
		if res.StatusCode != 401 {
			t.Fatalf("failure %d status = %d, want 401", i+2, res.StatusCode)
		}
	}
	res, data, _ = a.raw("POST", "/api/auth/login", map[string]any{"username": "admin", "password": testAdminPwd}, map[string]string{"X-Forwarded-For": "198.51.100.7"})
	if res.StatusCode != 200 {
		t.Fatalf("login from new IP should succeed, got %d %s", res.StatusCode, data)
	}
	cookies := res.Cookies()
	var sess *http.Cookie
	for _, c := range cookies {
		if c.Name == "nebula_session" {
			sess = c
		}
	}
	if sess == nil || !sess.HttpOnly || sess.SameSite != http.SameSiteLaxMode || sess.Path != "/" || len(sess.Value) < 32 {
		t.Fatalf("session cookie attrs unexpected: %+v", sess)
	}
	hdr := map[string]string{"Cookie": "nebula_session=" + sess.Value, "X-Requested-With": "XMLHttpRequest"}
	res, _, _ = a.raw("GET", "/api/hosts", nil, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("authenticated /api/hosts = %d", res.StatusCode)
	}
	// me reports authenticated + expiresAt.
	res, data, _ = a.raw("GET", "/api/auth/me", nil, map[string]string{"Cookie": "nebula_session=" + sess.Value})
	if res.StatusCode != 200 || data["authenticated"] != true || data["expiresAt"] == nil {
		t.Fatalf("me = %d %v", res.StatusCode, data)
	}
	user, _ := data["user"].(map[string]any)
	if user == nil || user["name"] != "admin" || user["role"] != "admin" {
		t.Fatalf("me user = %v", data["user"])
	}
	// Audit contains auth events (login_failed + login).
	res, data, _ = a.raw("GET", "/api/audit?type=auth&limit=50", nil, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("audit auth = %d", res.StatusCode)
	}
	events, _ := data["events"].([]any)
	actions := map[string]bool{}
	for _, ev := range events {
		m, _ := ev.(map[string]any)
		if meta, ok := m["meta"].(map[string]any); ok {
			if act, _ := meta["action"].(string); act != "" {
				actions[act] = true
			}
		}
	}
	if !actions["login"] || !actions["login_failed"] {
		t.Fatalf("audit missing auth actions: %v", actions)
	}
	// Logout revokes the session.
	res, _, _ = a.raw("POST", "/api/auth/logout", nil, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("logout = %d", res.StatusCode)
	}
	res, _, _ = a.raw("GET", "/api/hosts", nil, map[string]string{"Cookie": "nebula_session=" + sess.Value, "X-Requested-With": "XMLHttpRequest"})
	if res.StatusCode != 401 {
		t.Fatalf("after logout /api/hosts = %d, want 401", res.StatusCode)
	}
}

func TestAuthRateLimit429(t *testing.T) {
	a := newAuthEnv(t, true)
	var lastRes *http.Response
	for i := 0; i < 6; i++ {
		res, _, _ := a.raw("POST", "/api/auth/login", map[string]any{"username": "admin", "password": "wrong"}, nil)
		lastRes = res
		if i < 5 && res.StatusCode != 401 {
			t.Fatalf("attempt %d = %d, want 401", i+1, res.StatusCode)
		}
	}
	if lastRes.StatusCode != 429 {
		t.Fatalf("6th attempt = %d, want 429", lastRes.StatusCode)
	}
	if lastRes.Header.Get("Retry-After") == "" {
		t.Fatal("429 missing Retry-After header")
	}
	// Even the correct password is rejected while locked.
	res, _, _ := a.raw("POST", "/api/auth/login", map[string]any{"username": "admin", "password": testAdminPwd}, nil)
	if res.StatusCode != 429 {
		t.Fatalf("locked login with correct password = %d, want 429", res.StatusCode)
	}
}

func TestAuthCSRF(t *testing.T) {
	a := newAuthEnv(t, true)
	hdr, _, _ := a.login()
	cookieOnly := map[string]string{"Cookie": hdr["Cookie"]}
	body := map[string]any{"name": "cs", "command": "echo hi"}

	// Cookie session, no CSRF header, cross-origin → 403.
	bad := map[string]string{"Cookie": hdr["Cookie"], "Origin": "http://evil.example"}
	res, _, _ := a.raw("POST", "/api/snippets", body, bad)
	if res.StatusCode != 403 {
		t.Fatalf("cross-origin POST = %d, want 403", res.StatusCode)
	}
	// Cookie session, no CSRF header, no Origin → 403.
	res, _, _ = a.raw("POST", "/api/snippets", body, cookieOnly)
	if res.StatusCode != 403 {
		t.Fatalf("no-header POST = %d, want 403", res.StatusCode)
	}
	// With X-Requested-With → 201.
	okHdr := map[string]string{"Cookie": hdr["Cookie"], "X-Requested-With": "XMLHttpRequest"}
	res, _, _ = a.raw("POST", "/api/snippets", body, okHdr)
	if res.StatusCode != 201 {
		t.Fatalf("X-Requested-With POST = %d, want 201", res.StatusCode)
	}
	// With same Origin only → 201.
	same := map[string]string{"Cookie": hdr["Cookie"], "Origin": a.ts.URL}
	res, _, _ = a.raw("POST", "/api/snippets", body, same)
	if res.StatusCode != 201 {
		t.Fatalf("same-origin POST = %d, want 201", res.StatusCode)
	}
	// With X-Nebula-CSRF: 1 → 201.
	alt := map[string]string{"Cookie": hdr["Cookie"], "X-Nebula-CSRF": "1"}
	res, _, _ = a.raw("POST", "/api/snippets", body, alt)
	if res.StatusCode != 201 {
		t.Fatalf("X-Nebula-CSRF POST = %d, want 201", res.StatusCode)
	}
	// GET does not need CSRF headers.
	res, _, _ = a.raw("GET", "/api/hosts", nil, cookieOnly)
	if res.StatusCode != 200 {
		t.Fatalf("cookie-only GET = %d, want 200", res.StatusCode)
	}
	// API tokens bypass CSRF check.
	tokHdr, _, _ := a.login()
	res, data, _ := a.raw("POST", "/api/auth/tokens", map[string]any{"name": "curl"}, tokHdr)
	if res.StatusCode != 201 {
		t.Fatalf("create token = %d %v", res.StatusCode, data)
	}
	rawTok, _ := data["token"].(string)
	res, _, _ = a.raw("POST", "/api/snippets", body, map[string]string{"Authorization": "Bearer " + rawTok})
	if res.StatusCode != 201 {
		t.Fatalf("token POST without CSRF header = %d, want 201", res.StatusCode)
	}
}

func TestAuthTokensAPI(t *testing.T) {
	a := newAuthEnv(t, true)
	hdr, _, _ := a.login()
	res, data, text := a.raw("POST", "/api/auth/tokens", map[string]any{"name": "automation", "expiresInDays": 7}, hdr)
	if res.StatusCode != 201 {
		t.Fatalf("create token = %d %s", res.StatusCode, text)
	}
	rawTok, _ := data["token"].(string)
	item, _ := data["item"].(map[string]any)
	if !strings.HasPrefix(rawTok, "nb_") || item == nil || item["id"] == nil {
		t.Fatalf("create token response unexpected: %v", data)
	}
	id := item["id"].(string)
	// List must not contain plaintext.
	res, data, text = a.raw("GET", "/api/auth/tokens", nil, hdr)
	if res.StatusCode != 200 || strings.Contains(text, rawTok) {
		t.Fatalf("token list leaked plaintext or failed: %d %s", res.StatusCode, text)
	}
	toks, _ := data["tokens"].([]any)
	if len(toks) != 1 {
		t.Fatalf("token count = %d, want 1", len(toks))
	}
	// Bearer auth.
	res, _, _ = a.raw("GET", "/api/hosts", nil, map[string]string{"Authorization": "Bearer " + rawTok})
	if res.StatusCode != 200 {
		t.Fatalf("Bearer /api/hosts = %d, want 200", res.StatusCode)
	}
	// X-API-Token auth.
	res, _, _ = a.raw("GET", "/api/hosts", nil, map[string]string{"X-API-Token": rawTok})
	if res.StatusCode != 200 {
		t.Fatalf("X-API-Token /api/hosts = %d, want 200", res.StatusCode)
	}
	// lastUsedAt recorded.
	res, data, _ = a.raw("GET", "/api/auth/tokens", nil, hdr)
	toks, _ = data["tokens"].([]any)
	if len(toks) == 1 {
		tv := toks[0].(map[string]any)
		if tv["lastUsedAt"] == nil || tv["lastUsedAt"] == "" {
			t.Fatalf("lastUsedAt not recorded: %v", tv)
		}
	}
	// Revoke → 401.
	res, _, _ = a.raw("DELETE", "/api/auth/tokens/"+id, nil, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("revoke token = %d", res.StatusCode)
	}
	res, _, _ = a.raw("GET", "/api/hosts", nil, map[string]string{"Authorization": "Bearer " + rawTok})
	if res.StatusCode != 401 {
		t.Fatalf("revoked token /api/hosts = %d, want 401", res.StatusCode)
	}
	// Unknown token revoke → 404.
	res, _, _ = a.raw("DELETE", "/api/auth/tokens/tok_missing", nil, hdr)
	if res.StatusCode != 404 {
		t.Fatalf("revoke missing token = %d, want 404", res.StatusCode)
	}
}

func TestAuthSessionsAPIAndPasswordChange(t *testing.T) {
	a := newAuthEnv(t, true)
	hdr1, _, _ := a.login()
	// Second session (simulate another device).
	res, _, _ := a.raw("POST", "/api/auth/login", map[string]any{"username": "admin", "password": testAdminPwd}, map[string]string{"X-Forwarded-For": "203.0.113.9", "User-Agent": "OtherDevice"})
	if res.StatusCode != 200 {
		t.Fatalf("second login = %d", res.StatusCode)
	}
	hdr2 := cookieHeader(res.Cookies())
	hdr2["X-Requested-With"] = "XMLHttpRequest"
	res, data, text := a.raw("GET", "/api/auth/sessions", nil, hdr1)
	if res.StatusCode != 200 {
		t.Fatalf("sessions = %d %s", res.StatusCode, text)
	}
	list, _ := data["sessions"].([]any)
	if len(list) != 2 {
		t.Fatalf("sessions count = %d, want 2", len(list))
	}
	var otherID string
	curCount := 0
	for _, it := range list {
		m := it.(map[string]any)
		if m["current"] == true {
			curCount++
		} else {
			otherID, _ = m["id"].(string)
		}
	}
	if curCount != 1 || otherID == "" {
		t.Fatalf("sessions current flags unexpected: %v", list)
	}
	// Kick the other session.
	res, _, _ = a.raw("DELETE", "/api/auth/sessions/"+otherID, nil, hdr1)
	if res.StatusCode != 200 {
		t.Fatalf("kick session = %d", res.StatusCode)
	}
	res, _, _ = a.raw("GET", "/api/hosts", nil, hdr2)
	if res.StatusCode != 401 {
		t.Fatalf("kicked session /api/hosts = %d, want 401", res.StatusCode)
	}
	// Password change validation.
	res, _, _ = a.raw("POST", "/api/auth/password", map[string]any{"currentPassword": testAdminPwd, "newPassword": "short"}, hdr1)
	if res.StatusCode != 400 {
		t.Fatalf("weak password change = %d, want 400", res.StatusCode)
	}
	res, _, _ = a.raw("POST", "/api/auth/password", map[string]any{"currentPassword": "wrong", "newPassword": "NewPass#2026"}, hdr1)
	if res.StatusCode != 400 {
		t.Fatalf("wrong current password = %d, want 400", res.StatusCode)
	}
	res, _, text = a.raw("POST", "/api/auth/password", map[string]any{"currentPassword": testAdminPwd, "newPassword": "NewPass#2026"}, hdr1)
	if res.StatusCode != 200 {
		t.Fatalf("password change = %d %s", res.StatusCode, text)
	}
	// Old password fails, new succeeds.
	res, _, _ = a.raw("POST", "/api/auth/login", map[string]any{"username": "admin", "password": testAdminPwd}, map[string]string{"X-Forwarded-For": "203.0.113.10"})
	if res.StatusCode != 401 {
		t.Fatalf("old password login = %d, want 401", res.StatusCode)
	}
	res, _, _ = a.raw("POST", "/api/auth/login", map[string]any{"username": "admin", "password": "NewPass#2026"}, map[string]string{"X-Forwarded-For": "203.0.113.10"})
	if res.StatusCode != 200 {
		t.Fatalf("new password login = %d, want 200", res.StatusCode)
	}
	// logout-all revokes everything.
	res, _, _ = a.raw("POST", "/api/auth/logout-all", nil, hdr1)
	if res.StatusCode != 200 {
		t.Fatalf("logout-all = %d", res.StatusCode)
	}
	res, _, _ = a.raw("GET", "/api/hosts", nil, hdr1)
	if res.StatusCode != 401 {
		t.Fatalf("after logout-all = %d, want 401", res.StatusCode)
	}
}

func TestAuthWebSocket(t *testing.T) {
	a := newAuthEnv(t, true)
	wsURL := "ws" + strings.TrimPrefix(a.ts.URL, "http") + "/ws/terminal?hostId=missing"
	// No cookie → 401.
	d := websocket.Dialer{}
	_, res, err := d.Dial(wsURL, nil)
	if err == nil {
		t.Fatal("WS without auth should fail")
	}
	if res == nil || res.StatusCode != 401 {
		t.Fatalf("WS without auth status = %v, err=%v", res, err)
	}
	// With session cookie → upgrade succeeds (then handler closes with host-not-found).
	hdr, _, _ := a.login()
	reqHdr := http.Header{}
	reqHdr.Set("Cookie", hdr["Cookie"])
	conn, res, err := d.Dial(wsURL, reqHdr)
	if err != nil {
		t.Fatalf("WS with cookie dial failed: %v (res=%v)", err, res)
	}
	defer conn.Close()
	var msg map[string]any
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	if err := conn.ReadJSON(&msg); err != nil {
		t.Fatalf("WS expected error frame, got %v", err)
	}
	if msg["type"] != "error" {
		t.Fatalf("WS first frame = %v, want error (host missing)", msg)
	}
	// With API token query param → upgrade succeeds.
	res2, data, _ := a.raw("POST", "/api/auth/login", map[string]any{"username": "admin", "password": testAdminPwd}, map[string]string{"X-Forwarded-For": "203.0.113.11"})
	_ = res2
	_ = data
	// Create token using cookie header.
	_, tokData, _ := a.raw("POST", "/api/auth/tokens", map[string]any{"name": "ws"}, hdr)
	rawTok, _ := tokData["token"].(string)
	conn2, _, err := d.Dial(wsURL+"&token="+rawTok, nil)
	if err != nil {
		t.Fatalf("WS with token query failed: %v", err)
	}
	defer conn2.Close()
	msg = nil
	_ = conn2.SetReadDeadline(time.Now().Add(3 * time.Second))
	if err := conn2.ReadJSON(&msg); err != nil {
		t.Fatalf("WS token expected error frame, got %v", err)
	}
	if msg["type"] != "error" {
		t.Fatalf("WS token first frame = %v", msg)
	}
	// Invalid token query → 401.
	_, badRes, err := d.Dial(wsURL+"&token=nb_invalid", nil)
	if err == nil || badRes == nil || badRes.StatusCode != 401 {
		t.Fatalf("WS invalid token should 401, res=%v err=%v", badRes, err)
	}
}

func TestAuthPersistenceAcrossServerRestart(t *testing.T) {
	t.Setenv("CONSOLE_ENCRYPTION_KEY", coreTestKey)
	t.Setenv("NEBULA_AUTH_PASSWORD", testAdminPwd)
	dir := t.TempDir()
	db, err := store.Open(dir)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	cfg := &config.Config{Host: "127.0.0.1", DataDir: dir, Version: "t", AuthEnabled: true, AuthUser: "admin", SessionTTLHours: 168}
	srv := New(cfg, db, nil)
	ts := httptest.NewServer(srv.Handler())
	e := &testEnv{t: t, srv: srv, ts: ts, db: db, dir: dir, client: ts.Client()}
	ae := &authEnv{e: e, ts: ts}
	hdr, _, _ := ae.login()
	_, tokData, _ := ae.raw("POST", "/api/auth/tokens", map[string]any{"name": "persist"}, hdr)
	rawTok, _ := tokData["token"].(string)
	res, _, _ := ae.raw("POST", "/api/auth/logout-all", nil, hdr)
	_ = res
	ts.Close()
	srv.Shutdown()
	_ = db.Close()

	// Reopen the same data dir; user-provided env password must not override stored hash,
	// and sessions/tokens persisted before shutdown remain valid.
	db2, err := store.Open(dir)
	if err != nil {
		t.Fatalf("store.Open(2): %v", err)
	}
	defer db2.Close()
	// Re-login before closing to get a session that survives restart.
	cfg2 := &config.Config{Host: "127.0.0.1", DataDir: dir, Version: "t", AuthEnabled: true, AuthUser: "admin", SessionTTLHours: 168}
	srv2 := New(cfg2, db2, nil)
	ts2 := httptest.NewServer(srv2.Handler())
	e2 := &testEnv{t: t, srv: srv2, ts: ts2, db: db2, dir: dir, client: ts2.Client()}
	ae2 := &authEnv{e: e2, ts: ts2}
	hdr2, _, _ := ae2.login()
	ts2.Close()
	srv2.Shutdown()
	_ = db2.Close()

	db3, err := store.Open(dir)
	if err != nil {
		t.Fatalf("store.Open(3): %v", err)
	}
	defer db3.Close()
	cfg3 := &config.Config{Host: "127.0.0.1", DataDir: dir, Version: "t", AuthEnabled: true, AuthUser: "admin", SessionTTLHours: 168}
	srv3 := New(cfg3, db3, nil)
	ts3 := httptest.NewServer(srv3.Handler())
	defer ts3.Close()
	defer srv3.Shutdown()
	e3 := &testEnv{t: t, srv: srv3, ts: ts3, db: db3, dir: dir, client: ts3.Client()}
	ae3 := &authEnv{e: e3, ts: ts3}
	res, _, _ = ae3.raw("GET", "/api/hosts", nil, map[string]string{"Cookie": hdr2["Cookie"], "X-Requested-With": "XMLHttpRequest"})
	if res.StatusCode != 200 {
		t.Fatalf("persisted session after restart = %d, want 200", res.StatusCode)
	}
	res, _, _ = ae3.raw("GET", "/api/hosts", nil, map[string]string{"Authorization": "Bearer " + rawTok})
	if res.StatusCode != 200 {
		t.Fatalf("persisted token after restart = %d, want 200", res.StatusCode)
	}
}

func TestAuthFirstRunHintFile(t *testing.T) {
	t.Setenv("CONSOLE_ENCRYPTION_KEY", coreTestKey)
	t.Setenv("NEBULA_AUTH_PASSWORD", "")
	dir := t.TempDir()
	db, err := store.Open(dir)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer db.Close()
	cfg := &config.Config{Host: "127.0.0.1", DataDir: dir, Version: "t", AuthEnabled: true, AuthUser: "admin", SessionTTLHours: 168}
	srv := New(cfg, db, nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	defer srv.Shutdown()
	e := &testEnv{t: t, srv: srv, ts: ts, db: db, dir: dir, client: ts.Client()}
	ae := &authEnv{e: e, ts: ts}
	res, data, _ := ae.raw("GET", "/api/auth/me", nil, nil)
	if res.StatusCode != 200 || data["firstRunHint"] != true {
		t.Fatalf("me firstRunHint = %d %v", res.StatusCode, data)
	}
	p := filepath.Join(dir, "initial-admin-password.txt")
	st, err := os.Stat(p)
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("initial password file missing or wrong perm: %v", err)
	}
}
