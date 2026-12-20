package api

import (
	"bytes"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/nebula-console/nebula/internal/config"
	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/store"
)

const coreTestKey = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"

type testEnv struct {
	t      *testing.T
	srv    *Server
	ts     *httptest.Server
	db     *store.Store
	dir    string
	client *http.Client
}

func newTestEnv(t *testing.T, withWeb bool) *testEnv {
	t.Helper()
	t.Setenv("CONSOLE_ENCRYPTION_KEY", coreTestKey)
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
	}
	var webFS fstest.MapFS
	if withWeb {
		webFS = fstest.MapFS{
			"index.html":    {Data: []byte("<!doctype html><html lang=\"zh-CN\"><body><div id=\"shell-root\">NEBULA SPA</div></body></html>")},
			"assets/app.js": {Data: []byte("console.log('nebula')")},
			"icon.svg":      {Data: []byte("<svg/>")},
		}
	}
	srv := New(cfg, db, webFS)
	ts := httptest.NewServer(srv.Handler())
	env := &testEnv{t: t, srv: srv, ts: ts, db: db, dir: dir, client: ts.Client()}
	t.Cleanup(func() {
		ts.Close()
		srv.Shutdown()
		if srv.storeS != nil && srv.storeS.eng != nil {
			srv.storeS.eng.StopScheduler()
		}
		_ = db.Close()
	})
	return env
}

type apiResp struct {
	Status int
	Body   map[string]any
	Text   string
	Header http.Header
}

func (e *testEnv) do(method, path string, body any) apiResp {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		switch v := body.(type) {
		case string:
			rd = strings.NewReader(v)
		default:
			b, err := json.Marshal(v)
			if err != nil {
				e.t.Fatalf("marshal body: %v", err)
			}
			rd = bytes.NewReader(b)
		}
	}
	req, err := http.NewRequest(method, e.ts.URL+path, rd)
	if err != nil {
		e.t.Fatalf("NewRequest: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := e.client.Do(req)
	if err != nil {
		e.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	out := apiResp{Status: res.StatusCode, Text: string(raw), Header: res.Header}
	var m map[string]any
	if json.Unmarshal(raw, &m) == nil {
		out.Body = m
	}
	return out
}

func (e *testEnv) mustStatus(r apiResp, want int, ctx string) {
	e.t.Helper()
	if r.Status != want {
		e.t.Fatalf("%s: status = %d, want %d; body=%s", ctx, r.Status, want, r.Text)
	}
}

func num(v any) float64 {
	switch n := v.(type) {
	case float64:
		return n
	case int:
		return float64(n)
	case int64:
		return float64(n)
	case json.Number:
		f, _ := n.Float64()
		return f
	}
	return -1
}

func createHostHTTP(t *testing.T, e *testEnv, body map[string]any) map[string]any {
	t.Helper()
	r := e.do("POST", "/api/hosts", body)
	e.mustStatus(r, 201, "create host")
	h, _ := r.Body["host"].(map[string]any)
	if h == nil || h["id"] == "" {
		t.Fatalf("create host response missing host: %s", r.Text)
	}
	return h
}

func sshdAvailable(t *testing.T) (keyPath, user string, ok bool) {
	t.Helper()
	home, _ := os.UserHomeDir()
	keyPath = filepath.Join(home, ".ssh", "id_ed25519")
	if _, err := os.Stat(keyPath); err != nil {
		return keyPath, "", false
	}
	c, err := net.DialTimeout("tcp", "127.0.0.1:22", time.Second)
	if err != nil {
		return keyPath, "", false
	}
	c.Close()
	return keyPath, "ubuntu", true
}

/* ---------------- health / headers / static ---------------- */

func TestCoreHealthAndHeaders(t *testing.T) {
	e := newTestEnv(t, true)
	r := e.do("GET", "/api/health", nil)
	e.mustStatus(r, 200, "health")
	if r.Body["ok"] != true {
		t.Fatalf("ok = %v", r.Body["ok"])
	}
	if r.Body["version"] != "test-1.0.0" {
		t.Fatalf("version = %v", r.Body["version"])
	}
	gv, _ := r.Body["godVersion"].(string)
	if !strings.HasPrefix(gv, "go") {
		t.Fatalf("godVersion = %q, want go...", gv)
	}
	if _, ok := r.Body["uptimeSec"].(float64); !ok {
		t.Fatalf("uptimeSec missing/invalid: %v", r.Body["uptimeSec"])
	}
	if r.Body["dataDir"] != e.dir {
		t.Fatalf("dataDir = %v, want %s", r.Body["dataDir"], e.dir)
	}
	dbPath, _ := r.Body["dbPath"].(string)
	if !strings.HasSuffix(dbPath, string(filepath.Separator)+"nebula.db") || filepath.Dir(dbPath) != e.dir {
		t.Fatalf("dbPath = %q", dbPath)
	}
	// Security headers on API responses.
	if r.Header.Get("X-Content-Type-Options") != "nosniff" ||
		r.Header.Get("Referrer-Policy") != "same-origin" ||
		r.Header.Get("X-Frame-Options") != "SAMEORIGIN" {
		t.Fatalf("security headers missing: %v", r.Header)
	}
	if cc := r.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q", cc)
	}
	if ct := r.Header.Get("Content-Type"); !strings.Contains(ct, "application/json") {
		t.Fatalf("Content-Type = %q", ct)
	}
}

func TestCoreUnknownAPIReturnsJSON404(t *testing.T) {
	e := newTestEnv(t, false)
	r := e.do("GET", "/api/does-not-exist", nil)
	e.mustStatus(r, 404, "unknown api")
	if r.Body == nil || r.Body["error"] != "接口不存在" {
		t.Fatalf("unexpected 404 body: %s", r.Text)
	}
	r = e.do("POST", "/api/does-not-exist", map[string]any{})
	e.mustStatus(r, 404, "unknown api POST")
}

func TestCoreSPAFallbackAndStatic(t *testing.T) {
	e := newTestEnv(t, true)
	// Root.
	r := e.do("GET", "/", nil)
	e.mustStatus(r, 200, "root")
	if !strings.Contains(r.Text, "NEBULA SPA") || !strings.Contains(r.Text, `lang="zh-CN"`) {
		t.Fatalf("root html: %s", r.Text)
	}
	if ct := r.Header.Get("Content-Type"); !strings.Contains(ct, "text/html") {
		t.Fatalf("root content-type: %q", ct)
	}
	// Deep link falls back to index.html.
	r = e.do("GET", "/terminal/host_123", nil)
	e.mustStatus(r, 200, "spa fallback")
	if !strings.Contains(r.Text, "NEBULA SPA") {
		t.Fatalf("spa fallback content: %s", r.Text)
	}
	if cc := r.Header.Get("Cache-Control"); cc != "no-cache" {
		t.Fatalf("spa fallback cache-control: %q", cc)
	}
	// Hashed asset served directly with immutable cache.
	r = e.do("GET", "/assets/app.js", nil)
	e.mustStatus(r, 200, "asset")
	if !strings.Contains(r.Text, "nebula") {
		t.Fatalf("asset content: %q", r.Text)
	}
	if cc := r.Header.Get("Cache-Control"); !strings.Contains(cc, "immutable") {
		t.Fatalf("asset cache-control: %q", cc)
	}
	// Non-GET on static path -> 405.
	r = e.do("POST", "/", map[string]any{})
	e.mustStatus(r, 405, "POST /")
}

/* ---------------- hosts ---------------- */

func TestCoreHostsCRUD(t *testing.T) {
	e := newTestEnv(t, false)

	// Malformed / empty bodies.
	if r := e.do("POST", "/api/hosts", ""); r.Status != 400 {
		t.Fatalf("empty body status = %d", r.Status)
	}
	if r := e.do("POST", "/api/hosts", "{bad json"); r.Status != 400 || !strings.Contains(r.Text, "JSON") {
		t.Fatalf("bad json: %d %s", r.Status, r.Text)
	}
	// Validation errors carry `errors` array.
	r := e.do("POST", "/api/hosts", map[string]any{"name": "", "host": "10.0.0.1", "port": 22, "username": "root", "authType": "password", "password": "x"})
	e.mustStatus(r, 400, "invalid host")
	if r.Body["error"] == "" {
		t.Fatalf("missing error text")
	}
	if errs, ok := r.Body["errors"].([]any); !ok || len(errs) == 0 {
		t.Fatalf("errors array missing: %s", r.Text)
	}

	// Create password host.
	secret := "SuperSecret-密码-123"
	h := createHostHTTP(t, e, map[string]any{
		"name": "HTTP 主机", "host": "10.0.0.9", "port": 2222, "username": "deploy",
		"authType": "password", "password": secret, "group": "生产", "notes": "备注", "color": "#00ffaa",
	})
	id := h["id"].(string)
	if strings.Contains(r.Text, secret) || strings.Contains(mustJSON(t, h), secret) {
		t.Fatalf("create response leaks password")
	}
	if h["hasPassword"] != true || h["hasKey"] != false || h["hasPassphrase"] != false {
		t.Fatalf("flags: %v", h)
	}
	for _, k := range []string{"password", "privateKey", "passphrase"} {
		if _, exists := h[k]; exists {
			t.Fatalf("public host exposes %s", k)
		}
	}

	// List.
	r = e.do("GET", "/api/hosts", nil)
	e.mustStatus(r, 200, "list hosts")
	if strings.Contains(r.Text, secret) || strings.Contains(r.Text, "enc:v1:") {
		t.Fatalf("list leaks secrets: %s", r.Text)
	}
	hosts := r.Body["hosts"].([]any)
	if len(hosts) != 1 || hosts[0].(map[string]any)["id"] != id {
		t.Fatalf("list hosts: %s", r.Text)
	}

	// Get one + missing.
	r = e.do("GET", "/api/hosts/"+id, nil)
	e.mustStatus(r, 200, "get host")
	if r.Body["host"].(map[string]any)["name"] != "HTTP 主机" {
		t.Fatalf("get host: %s", r.Text)
	}
	r = e.do("GET", "/api/hosts/host_missing", nil)
	e.mustStatus(r, 404, "get missing host")
	if r.Body["error"] != "主机不存在" {
		t.Fatalf("missing error: %s", r.Text)
	}

	// Update with keepSecret (rename + group).
	r = e.do("PATCH", "/api/hosts/"+id, map[string]any{"name": "改名主机", "group": "测试", "keepSecret": true})
	e.mustStatus(r, 200, "patch host")
	upd := r.Body["host"].(map[string]any)
	if upd["name"] != "改名主机" || upd["group"] != "测试" || upd["hasPassword"] != true {
		t.Fatalf("patch result: %s", r.Text)
	}
	// PUT alias also works; rotate password.
	r = e.do("PUT", "/api/hosts/"+id, map[string]any{"password": "new-password-456"})
	e.mustStatus(r, 200, "put host")
	if r.Body["host"].(map[string]any)["hasPassword"] != true {
		t.Fatalf("put result: %s", r.Text)
	}
	creds, err := e.db.GetHostCredentials(id)
	if err != nil || creds.Password != "new-password-456" {
		t.Fatalf("credentials after rotate: %+v %v", creds, err)
	}
	// Invalid update -> 400.
	r = e.do("PATCH", "/api/hosts/"+id, map[string]any{"port": 0})
	e.mustStatus(r, 400, "invalid patch")
	// Missing host update -> 404.
	r = e.do("PATCH", "/api/hosts/host_missing", map[string]any{"name": "x"})
	e.mustStatus(r, 404, "patch missing")

	// Audit recorded host events.
	r = e.do("GET", "/api/audit?type=host&limit=20", nil)
	events := r.Body["events"].([]any)
	if len(events) != 3 { // create + patch + put
		t.Fatalf("host audit events = %d: %s", len(events), r.Text)
	}

	// Delete + repeat 404.
	r = e.do("DELETE", "/api/hosts/"+id, nil)
	e.mustStatus(r, 200, "delete host")
	if r.Body["ok"] != true || r.Body["id"] != id {
		t.Fatalf("delete body: %s", r.Text)
	}
	r = e.do("DELETE", "/api/hosts/"+id, nil)
	e.mustStatus(r, 404, "delete missing")
	if r.Body["error"] != "主机不存在" {
		t.Fatalf("delete missing error: %s", r.Text)
	}
	r = e.do("GET", "/api/hosts", nil)
	if len(r.Body["hosts"].([]any)) != 0 {
		t.Fatalf("host still listed")
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestCoreHostTestOfflineAndMissing(t *testing.T) {
	e := newTestEnv(t, false)
	r := e.do("POST", "/api/hosts/host_missing/test", nil)
	e.mustStatus(r, 404, "test missing host")

	// Host pointing at a closed port -> offline quickly.
	h := createHostHTTP(t, e, map[string]any{
		"name": "离线主机", "host": "127.0.0.1", "port": 1, "username": "nobody",
		"authType": "password", "password": "whatever",
	})
	id := h["id"].(string)
	start := time.Now()
	r = e.do("POST", "/api/hosts/"+id+"/test", nil)
	e.mustStatus(r, 200, "test offline")
	if time.Since(start) > 8*time.Second {
		t.Fatalf("offline test took too long: %v", time.Since(start))
	}
	if r.Body["ok"] != false {
		t.Fatalf("expected ok=false: %s", r.Text)
	}
	if errStr, _ := r.Body["error"].(string); errStr == "" {
		t.Fatalf("expected error text: %s", r.Text)
	}
	host := r.Body["host"].(map[string]any)
	if host["lastStatus"] != "offline" || host["lastError"] == "" {
		t.Fatalf("host status not updated: %s", r.Text)
	}
	// Audit error event with meta.ok=false.
	r = e.do("GET", "/api/audit?hostId="+id+"&type=error&limit=10", nil)
	evs := r.Body["events"].([]any)
	if len(evs) != 1 {
		t.Fatalf("expected 1 error audit event, got %s", r.Text)
	}
	ev := evs[0].(map[string]any)
	if !strings.Contains(ev["message"].(string), "测试连接失败") || !strings.Contains(ev["message"].(string), "离线主机") {
		t.Fatalf("error audit message: %v", ev["message"])
	}
	meta := ev["meta"].(map[string]any)
	if meta["ok"] != false {
		t.Fatalf("audit meta: %v", meta)
	}

	// Wrong credentials against a listening port (if sshd is up) -> auth failure.
	if keyPath, user, ok := sshdAvailable(t); ok {
		_ = keyPath
		bad := createHostHTTP(t, e, map[string]any{
			"name": "错误密码主机", "host": "127.0.0.1", "port": 22, "username": user,
			"authType": "password", "password": "definitely-not-the-password",
		})
		rb := e.do("POST", "/api/hosts/"+bad["id"].(string)+"/test", nil)
		e.mustStatus(rb, 200, "test bad creds")
		if rb.Body["ok"] != false {
			t.Fatalf("expected auth failure, got ok=true: %s", rb.Text)
		}
		if rb.Body["host"].(map[string]any)["lastStatus"] != "offline" {
			t.Fatalf("host should be offline: %s", rb.Text)
		}
	}
}

func TestCoreHostTestSSHOnline(t *testing.T) {
	keyPath, user, ok := sshdAvailable(t)
	if !ok {
		t.Skip("本机 sshd（127.0.0.1:22）或 ~/.ssh/id_ed25519 不可用，跳过真实 SSH 测试")
	}
	keyBytes, err := os.ReadFile(keyPath)
	if err != nil {
		t.Skipf("无法读取 SSH 私钥: %v", err)
	}
	e := newTestEnv(t, false)
	keyText := string(keyBytes)
	h := createHostHTTP(t, e, map[string]any{
		"name": "本机 SSH", "host": "127.0.0.1", "port": 22, "username": user,
		"authType": "privateKey", "privateKey": keyText, "group": "本地",
	})
	id := h["id"].(string)
	if strings.Contains(mustJSON(t, h), "BEGIN OPENSSH PRIVATE KEY") || h["hasKey"] != true || h["hasPassword"] != false {
		t.Fatalf("create response leaks key or wrong flags: %s", mustJSON(t, h))
	}
	// At rest: encrypted.
	var rawKey string
	if err := e.db.DB.QueryRow(`SELECT private_key FROM hosts WHERE id=?`, id).Scan(&rawKey); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(rawKey, "enc:v1:") || strings.Contains(rawKey, "PRIVATE KEY") {
		t.Fatalf("private key not encrypted at rest")
	}

	r := e.do("POST", "/api/hosts/"+id+"/test", nil)
	e.mustStatus(r, 200, "test online")
	if r.Body["ok"] != true {
		t.Fatalf("expected online test to succeed: %s", r.Text)
	}
	if lat := num(r.Body["latencyMs"]); lat < 0 {
		t.Fatalf("latencyMs = %v", r.Body["latencyMs"])
	}
	if info, _ := r.Body["serverInfo"].(string); info == "" {
		t.Fatalf("serverInfo empty: %s", r.Text)
	}
	if r.Body["error"] != "" {
		t.Fatalf("unexpected error: %v", r.Body["error"])
	}
	host := r.Body["host"].(map[string]any)
	if host["lastStatus"] != "online" || host["lastCheckedAt"] == "" {
		t.Fatalf("host status not updated: %s", r.Text)
	}
	if le, exists := host["lastError"]; exists && le != "" {
		t.Fatalf("lastError should be empty when online: %v", le)
	}
	// Audit: type "test" with meta.ok=true and latencyMs.
	r = e.do("GET", "/api/audit?hostId="+id+"&type=test&limit=10", nil)
	evs := r.Body["events"].([]any)
	if len(evs) != 1 {
		t.Fatalf("expected 1 test audit event: %s", r.Text)
	}
	ev := evs[0].(map[string]any)
	msg := ev["message"].(string)
	if !strings.Contains(msg, "测试连接成功") || !strings.Contains(msg, "本机 SSH") || !strings.Contains(msg, " ms") {
		t.Fatalf("test audit message: %q", msg)
	}
	if ev["hostName"] != "本机 SSH" || ev["hostId"] != id {
		t.Fatalf("audit host fields: %v", ev)
	}
	meta := ev["meta"].(map[string]any)
	if meta["ok"] != true || num(meta["latencyMs"]) < 0 {
		t.Fatalf("audit meta: %v", meta)
	}

	// Dashboard overview should now count the host as online.
	ov := e.do("GET", "/api/dashboard/overview", nil)
	e.mustStatus(ov, 200, "overview after test")
	hostsSec := ov.Body["hosts"].(map[string]any)
	if num(hostsSec["online"]) != 1 || num(hostsSec["total"]) != 1 {
		t.Fatalf("overview host counts: %v", hostsSec)
	}

	// Remote host stats via real SSH.
	st := e.do("POST", "/api/dashboard/host-stats", map[string]any{"hostId": id})
	e.mustStatus(st, 200, "host-stats")
	if st.Body["ok"] != true {
		t.Fatalf("host-stats failed: %s", st.Text)
	}
	stats, _ := st.Body["stats"].(map[string]any)
	if stats == nil {
		t.Fatalf("stats is nil: %s", st.Text)
	}
	if num(stats["memTotalMb"]) <= 0 {
		t.Fatalf("memTotalMb = %v", stats["memTotalMb"])
	}
	if num(stats["memUsedMb"]) < 0 || num(stats["memPercent"]) < 0 || num(stats["memPercent"]) > 100 {
		t.Fatalf("mem fields: %v", stats)
	}
	if load, ok := stats["loadAvg"].([]any); !ok || len(load) != 3 {
		t.Fatalf("loadAvg = %v", stats["loadAvg"])
	}
	if up, _ := stats["uptimeText"].(string); up == "" {
		t.Fatalf("uptimeText empty: %v", stats)
	}
	if num(stats["uptimeSec"]) <= 0 {
		t.Fatalf("uptimeSec = %v", stats["uptimeSec"])
	}
	if dt, _ := stats["diskTotal"].(string); dt == "" {
		t.Fatalf("diskTotal empty: %v", stats)
	}
	if pct := num(stats["diskPercent"]); pct < 0 || pct > 100 {
		t.Fatalf("diskPercent = %v", pct)
	}
	if mount, _ := stats["diskMount"].(string); mount != "/" {
		t.Fatalf("diskMount = %q", mount)
	}
	if num(st.Body["latencyMs"]) < 0 {
		t.Fatalf("latencyMs = %v", st.Body["latencyMs"])
	}
	if raw, _ := st.Body["raw"].(string); raw == "" || len(raw) > 1200 {
		t.Fatalf("raw length = %d", len(raw))
	}
}

/* ---------------- snippets ---------------- */

func TestCoreSnippetsCRUDAndSeed(t *testing.T) {
	e := newTestEnv(t, false)
	if r := e.do("POST", "/api/snippets", ""); r.Status != 400 {
		t.Fatalf("empty body: %d", r.Status)
	}
	if r := e.do("POST", "/api/snippets", map[string]any{"name": "", "command": "ls"}); r.Status != 400 || r.Body["error"] != "命令名称不能为空" {
		t.Fatalf("validation: %d %s", r.Status, r.Text)
	}

	r := e.do("POST", "/api/snippets", map[string]any{
		"name": "查看端口", "command": "ss -tulpn", "description": "监听端口", "category": "网络",
		"tags": []string{"net", " net ", "#port", "PORT"}, "appendEnter": false, "actionMode": "copy",
	})
	e.mustStatus(r, 201, "create snippet")
	sn := r.Body["snippet"].(map[string]any)
	id := sn["id"].(string)
	if sn["appendEnter"] != false || sn["actionMode"] != "copy" {
		t.Fatalf("options not persisted: %s", r.Text)
	}
	tags := sn["tags"].([]any)
	if len(tags) != 2 || tags[0] != "net" || tags[1] != "port" {
		t.Fatalf("tags = %v", tags)
	}

	r = e.do("GET", "/api/snippets", nil)
	e.mustStatus(r, 200, "list snippets")
	if len(r.Body["snippets"].([]any)) != 1 {
		t.Fatalf("list: %s", r.Text)
	}
	r = e.do("GET", "/api/snippets/"+id, nil)
	e.mustStatus(r, 200, "get snippet")
	if r.Body["snippet"].(map[string]any)["command"] != "ss -tulpn" {
		t.Fatalf("get: %s", r.Text)
	}
	e.mustStatus(e.do("GET", "/api/snippets/snip_missing", nil), 404, "get missing snippet")

	r = e.do("PATCH", "/api/snippets/"+id, map[string]any{"name": "查看端口（改）", "tags": "a，b"})
	e.mustStatus(r, 200, "patch snippet")
	upd := r.Body["snippet"].(map[string]any)
	if upd["name"] != "查看端口（改）" {
		t.Fatalf("patch: %s", r.Text)
	}
	if tg := upd["tags"].([]any); len(tg) != 2 || tg[0] != "a" || tg[1] != "b" {
		t.Fatalf("patched tags: %v", tg)
	}
	if upd["command"] != "ss -tulpn" {
		t.Fatalf("patch overwrote command: %v", upd["command"])
	}
	e.mustStatus(e.do("PUT", "/api/snippets/snip_missing", map[string]any{"name": "x"}), 404, "patch missing snippet")

	// Delete snippet before seeding so preset "监听端口" (ss -tulpn) isn't skipped.
	r = e.do("DELETE", "/api/snippets/"+id, nil)
	e.mustStatus(r, 200, "delete snippet")
	if r.Body["ok"] != true || r.Body["snippet"].(map[string]any)["id"] != id {
		t.Fatalf("delete: %s", r.Text)
	}
	e.mustStatus(e.do("DELETE", "/api/snippets/"+id, nil), 404, "delete missing snippet")

	// Seed: 10 presets, idempotent second call.
	if len(presetSnippets) != 10 {
		t.Fatalf("expected 10 preset snippets, got %d", len(presetSnippets))
	}
	r = e.do("POST", "/api/snippets/seed", nil)
	e.mustStatus(r, 200, "seed 1")
	if num(r.Body["added"]) != 10 || num(r.Body["skipped"]) != 0 {
		t.Fatalf("seed 1: added=%v skipped=%v", r.Body["added"], r.Body["skipped"])
	}
	snips := r.Body["snippets"].([]any)
	if len(snips) != 10 {
		t.Fatalf("seed 1 snippets len = %d", len(snips))
	}
	seenCmds := map[string]bool{}
	seenNames := map[string]bool{}
	for _, raw := range snips {
		m := raw.(map[string]any)
		seenCmds[m["command"].(string)] = true
		seenNames[m["name"].(string)] = true
		if tg, ok := m["tags"].([]any); !ok || len(tg) == 0 {
			t.Fatalf("preset snippet missing tags: %v", m)
		}
	}
	for _, cmd := range []string{"uname -a", "df -h", "htop", "docker ps", "pm2 list", "ss -tulpn", "uptime", "last -n 20", "journalctl -f"} {
		if !seenCmds[cmd] {
			t.Fatalf("preset command %q missing", cmd)
		}
	}
	if len(seenCmds) != 10 || len(seenNames) != 10 {
		t.Fatalf("duplicate preset names/commands: cmds=%d names=%d", len(seenCmds), len(seenNames))
	}
	r = e.do("POST", "/api/snippets/seed", nil)
	e.mustStatus(r, 200, "seed 2")
	if num(r.Body["added"]) != 0 || num(r.Body["skipped"]) != 10 {
		t.Fatalf("seed 2: added=%v skipped=%v", r.Body["added"], r.Body["skipped"])
	}
	if len(r.Body["snippets"].([]any)) != 10 {
		t.Fatalf("seed 2 duplicated snippets")
	}

	// Audit events: create, update, delete, seed = 4 snippet events.
	r = e.do("GET", "/api/audit?type=snippet&limit=50", nil)
	evs := r.Body["events"].([]any)
	if len(evs) != 4 {
		t.Fatalf("snippet audit events = %d: %s", len(evs), r.Text)
	}
	foundSeed := false
	for _, raw := range evs {
		m := raw.(map[string]any)
		if strings.Contains(m["message"].(string), "加载了 10 条示例快捷命令") {
			foundSeed = true
			meta := m["meta"].(map[string]any)
			if meta["action"] != "seed" || num(meta["added"]) != 10 {
				t.Fatalf("seed audit meta: %v", meta)
			}
		}
	}
	if !foundSeed {
		t.Fatalf("seed audit event not found: %s", r.Text)
	}
}

/* ---------------- audit ---------------- */

func TestCoreAuditHTTP(t *testing.T) {
	e := newTestEnv(t, false)
	// Validation.
	e.mustStatus(e.do("POST", "/api/audit", ""), 400, "empty audit body")
	e.mustStatus(e.do("POST", "/api/audit", "{nope"), 400, "bad json audit")
	e.mustStatus(e.do("POST", "/api/audit", map[string]any{"type": "x"}), 400, "missing message")
	e.mustStatus(e.do("POST", "/api/audit", map[string]any{"message": "x"}), 400, "missing type")
	e.mustStatus(e.do("POST", "/api/audit", map[string]any{"type": "  ", "message": " "}), 400, "blank type/message")

	r := e.do("POST", "/api/audit", map[string]any{
		"type": "command", "message": "手动写入事件", "hostId": "host_1", "hostName": "主机一",
		"meta": map[string]any{"k": "v"},
	})
	e.mustStatus(r, 201, "create audit")
	ev := r.Body["event"].(map[string]any)
	if ev["type"] != "command" || ev["message"] != "手动写入事件" || ev["hostId"] != "host_1" {
		t.Fatalf("create audit event: %s", r.Text)
	}
	for i := 0; i < 5; i++ {
		e.mustStatus(e.do("POST", "/api/audit", map[string]any{
			"type": "file-upload", "message": "上传文件 " + string(rune('a'+i)), "hostId": "host_2", "hostName": "主机二",
		}), 201, "create audit bulk")
	}

	// GET default.
	r = e.do("GET", "/api/audit", nil)
	e.mustStatus(r, 200, "list audit")
	if num(r.Body["total"]) != 6 || num(r.Body["totalAll"]) != 6 || num(r.Body["limit"]) != 50 || num(r.Body["offset"]) != 0 || r.Body["hasMore"] != false {
		t.Fatalf("audit meta: %s", r.Text)
	}
	events := r.Body["events"].([]any)
	if len(events) != 6 || events[0].(map[string]any)["message"] != "上传文件 e" {
		t.Fatalf("audit order: %s", r.Text)
	}
	counts := r.Body["counts"].(map[string]any)
	if num(counts["file-upload"]) != 5 || num(counts["command"]) != 1 {
		t.Fatalf("counts: %v", counts)
	}

	// Filters.
	r = e.do("GET", "/api/audit?hostId=host_1", nil)
	if num(r.Body["total"]) != 1 || num(r.Body["totalAll"]) != 1 {
		t.Fatalf("hostId filter: %s", r.Text)
	}
	r = e.do("GET", "/api/audit?type=command,file-upload", nil)
	if num(r.Body["total"]) != 6 {
		t.Fatalf("type filter: %s", r.Text)
	}
	r = e.do("GET", "/api/audit?type=file-upload&q=%E4%B8%8A%E4%BC%A0%E6%96%87%E4%BB%B6%20c", nil) // "上传文件 c"
	if num(r.Body["total"]) != 1 {
		t.Fatalf("q filter: %s", r.Text)
	}
	r = e.do("GET", "/api/audit?type=all&hostId=all", nil)
	if num(r.Body["total"]) != 6 {
		t.Fatalf("all filters: %s", r.Text)
	}

	// Pagination.
	r = e.do("GET", "/api/audit?limit=2&offset=0", nil)
	if len(r.Body["events"].([]any)) != 2 || r.Body["hasMore"] != true {
		t.Fatalf("page 1: %s", r.Text)
	}
	r = e.do("GET", "/api/audit?limit=2&offset=4", nil)
	if len(r.Body["events"].([]any)) != 2 || r.Body["hasMore"] != false {
		t.Fatalf("page 3: %s", r.Text)
	}

	// DELETE single host then all.
	r = e.do("DELETE", "/api/audit?hostId=host_2", nil)
	e.mustStatus(r, 200, "clear host audit")
	if num(r.Body["removed"]) != 5 || r.Body["ok"] != true {
		t.Fatalf("clear host: %s", r.Text)
	}
	r = e.do("GET", "/api/audit", nil)
	if num(r.Body["total"]) != 1 {
		t.Fatalf("after clear host: %s", r.Text)
	}
	r = e.do("DELETE", "/api/audit", nil)
	e.mustStatus(r, 200, "clear all audit")
	if num(r.Body["removed"]) != 1 {
		t.Fatalf("clear all: %s", r.Text)
	}
	r = e.do("GET", "/api/audit", nil)
	if num(r.Body["total"]) != 0 || len(r.Body["events"].([]any)) != 0 {
		t.Fatalf("after clear all: %s", r.Text)
	}
	if _, ok := r.Body["counts"].(map[string]any); !ok {
		t.Fatalf("counts should be an object even when empty: %s", r.Text)
	}
}

/* ---------------- sessions ---------------- */

func TestCoreSessionsHTTP(t *testing.T) {
	e := newTestEnv(t, false)
	r := e.do("GET", "/api/sessions", nil)
	e.mustStatus(r, 200, "list empty sessions")
	if list := r.Body["sessions"].([]any); len(list) != 0 {
		t.Fatalf("expected empty sessions: %s", r.Text)
	}
	if active, ok := r.Body["active"].([]any); !ok || len(active) != 0 {
		t.Fatalf("active should be an empty array: %s", r.Text)
	}

	// Seed a session + recording directly in the store.
	sess := models.SessionSummary{
		ID: "sess_http_1", HostID: "host_a", HostName: "A", Host: "10.0.0.1", Port: 22, Username: "ubuntu",
		Title: "A", StartedAt: "2026-01-01T10:00:00.000Z", EndedAt: "2026-01-01T10:01:00.000Z",
		Status: "closed", BytesIn: 10, BytesOut: 20, CloseReason: "客户端断开", ClientIP: "127.0.0.1",
	}
	if err := e.db.UpsertSession(sess); err != nil {
		t.Fatal(err)
	}
	e.db.SaveSessionOutput(sess.ID, "hello\r\nls\r\n", false)

	r = e.do("GET", "/api/sessions", nil)
	e.mustStatus(r, 200, "list sessions")
	list := r.Body["sessions"].([]any)
	if len(list) != 1 {
		t.Fatalf("sessions len = %d", len(list))
	}
	m := list[0].(map[string]any)
	if m["id"] != sess.ID || m["status"] != "closed" || m["hasLog"] != true || m["hostName"] != "A" || m["closeReason"] != "客户端断开" {
		t.Fatalf("session fields: %s", r.Text)
	}
	// limit respected.
	_ = e.db.UpsertSession(models.SessionSummary{ID: "sess_http_2", StartedAt: "2026-01-02T00:00:00.000Z", Status: "closed"})
	r = e.do("GET", "/api/sessions?limit=1", nil)
	if len(r.Body["sessions"].([]any)) != 1 || r.Body["sessions"].([]any)[0].(map[string]any)["id"] != "sess_http_2" {
		t.Fatalf("sessions limit/order: %s", r.Text)
	}

	// Log JSON.
	r = e.do("GET", "/api/sessions/"+sess.ID+"/log", nil)
	e.mustStatus(r, 200, "session log")
	if r.Body["output"] != "hello\r\nls\r\n" || r.Body["truncated"] != false {
		t.Fatalf("session log body: %s", r.Text)
	}
	if r.Body["session"].(map[string]any)["id"] != sess.ID {
		t.Fatalf("session log session: %s", r.Text)
	}
	// Log download.
	r = e.do("GET", "/api/sessions/"+sess.ID+"/log?download=1", nil)
	e.mustStatus(r, 200, "session log download")
	if ct := r.Header.Get("Content-Type"); !strings.Contains(ct, "text/plain") {
		t.Fatalf("download content-type: %q", ct)
	}
	cd := r.Header.Get("Content-Disposition")
	if !strings.Contains(cd, "attachment") || !strings.Contains(cd, "session-"+sess.ID+".log") {
		t.Fatalf("download disposition: %q", cd)
	}
	for _, want := range []string{"# NEBULA Console 会话录制日志", "# 主机: A (ubuntu@10.0.0.1:22)", "# 开始: 2026-01-01T10:00:00.000Z", "# 关闭原因: 客户端断开", "hello\r\nls\r\n"} {
		if !strings.Contains(r.Text, want) {
			t.Fatalf("download missing %q:\n%s", want, r.Text)
		}
	}
	// Missing session log 404.
	e.mustStatus(e.do("GET", "/api/sessions/sess_missing/log", nil), 404, "missing session log")

	// DELETE existing -> 200 and removed from list + log gone.
	r = e.do("DELETE", "/api/sessions/"+sess.ID, nil)
	e.mustStatus(r, 200, "delete session")
	if r.Body["ok"] != true || r.Body["id"] != sess.ID {
		t.Fatalf("delete session body: %s", r.Text)
	}
	e.mustStatus(e.do("DELETE", "/api/sessions/"+sess.ID, nil), 404, "delete missing session")
	e.mustStatus(e.do("GET", "/api/sessions/"+sess.ID+"/log", nil), 404, "log after delete")
	e.mustStatus(e.do("DELETE", "/api/sessions/sess_missing", nil), 404, "delete unknown session")
	if out, _ := e.db.ReadSessionOutput(sess.ID); out != "" {
		t.Fatalf("session output not deleted")
	}
}

/* ---------------- dashboard ---------------- */

func TestCoreDashboardOverview(t *testing.T) {
	e := newTestEnv(t, false)
	// Before any data: arrays should still serialize as arrays, not null.
	r := e.do("GET", "/api/dashboard/overview", nil)
	e.mustStatus(r, 200, "overview empty")
	for _, path := range [][]string{
		{"hosts", "list"}, {"hosts", "byGroup"}, {"sessions", "activeList"}, {"sessions", "recent"}, {"audit", "recent"},
	} {
		cur := any(r.Body)
		for _, k := range path {
			cur = cur.(map[string]any)[k]
		}
		if _, ok := cur.([]any); !ok {
			t.Fatalf("overview %v is not an array: %T (%s)", path, cur, r.Text)
		}
	}

	// Seed hosts in groups, a session and an audit event.
	createHostHTTP(t, e, map[string]any{"name": "甲", "host": "10.0.0.1", "port": 22, "username": "u", "authType": "password", "password": "p", "group": "生产"})
	h2 := createHostHTTP(t, e, map[string]any{"name": "乙", "host": "10.0.0.2", "port": 22, "username": "u", "authType": "password", "password": "p", "group": "生产"})
	_, _ = e.db.UpdateHostStatus(h2["id"].(string), "online", "")
	h3 := createHostHTTP(t, e, map[string]any{"name": "丙", "host": "10.0.0.3", "port": 22, "username": "u", "authType": "password", "password": "p"})
	_, _ = e.db.UpdateHostStatus(h3["id"].(string), "offline", "连接被拒绝")
	_ = e.db.UpsertSession(models.SessionSummary{ID: "sess_ov", HostID: h2["id"].(string), HostName: "乙", Host: "10.0.0.2", Port: 22, Username: "u", Title: "乙", StartedAt: "2026-01-03T00:00:00.000Z", Status: "connected"})
	_ = e.db.UpsertSession(models.SessionSummary{ID: "sess_ov2", HostID: h2["id"].(string), HostName: "乙", Host: "10.0.0.2", Port: 22, Username: "u", Title: "乙", StartedAt: "2026-01-02T00:00:00.000Z", Status: "closed"})
	for i := 0; i < 12; i++ {
		e.db.AppendAudit(models.AuditEventInput{Type: "system", Message: "事件 " + string(rune('a'+i))})
	}
	// Make snippet count non-zero.
	e.mustStatus(e.do("POST", "/api/snippets", map[string]any{"name": "s1", "command": "echo 1"}), 201, "create snippet")

	r = e.do("GET", "/api/dashboard/overview", nil)
	e.mustStatus(r, 200, "overview")
	if gen, _ := r.Body["generatedAt"].(string); gen == "" {
		t.Fatalf("generatedAt missing")
	}
	sys := r.Body["system"].(map[string]any)
	for _, key := range []string{
		"timestamp", "hostname", "platform", "release", "arch", "uptimeSec", "loadAvg",
		"cpuCount", "cpuModel", "cpuUsagePercent", "memTotal", "memUsed", "memFree", "memAvailable",
		"memPercent", "swapTotal", "swapUsed", "diskMount", "diskTotal", "diskUsed", "diskAvailable",
		"diskPercent", "nodeVersion", "currentTime",
	} {
		if _, ok := sys[key]; !ok {
			t.Fatalf("system.%s missing: %s", key, mustJSON(t, sys))
		}
	}
	if num(sys["cpuCount"]) <= 0 {
		t.Fatalf("cpuCount = %v", sys["cpuCount"])
	}
	if num(sys["memTotal"]) <= 0 || num(sys["memUsed"]) < 0 || num(sys["memPercent"]) < 0 || num(sys["memPercent"]) > 100 {
		t.Fatalf("mem metrics: %v", sys)
	}
	if num(sys["diskTotal"]) <= 0 || num(sys["diskPercent"]) < 0 || num(sys["diskPercent"]) > 100 {
		t.Fatalf("disk metrics: %v", sys)
	}
	if load, ok := sys["loadAvg"].([]any); !ok || len(load) != 3 {
		t.Fatalf("loadAvg: %v", sys["loadAvg"])
	}
	if nv, _ := sys["nodeVersion"].(string); !strings.HasPrefix(nv, "Go go") {
		t.Fatalf("nodeVersion = %q, want Go go...", nv)
	}
	if pct := num(sys["cpuUsagePercent"]); pct < 0 || pct > 100 {
		t.Fatalf("cpuUsagePercent = %v", pct)
	}

	hostsSec := r.Body["hosts"].(map[string]any)
	if num(hostsSec["total"]) != 3 || num(hostsSec["online"]) != 1 || num(hostsSec["offline"]) != 1 || num(hostsSec["unknown"]) != 1 {
		t.Fatalf("host counts: %v", hostsSec)
	}
	if list := hostsSec["list"].([]any); len(list) != 3 {
		t.Fatalf("hosts.list len = %d", len(list))
	}
	byGroup := hostsSec["byGroup"].([]any)
	if len(byGroup) != 2 {
		t.Fatalf("byGroup = %v", byGroup)
	}
	// Sorted by count desc: 生产(2) first, 未分组(1) second.
	g0 := byGroup[0].(map[string]any)
	g1 := byGroup[1].(map[string]any)
	if g0["group"] != "生产" || num(g0["count"]) != 2 || num(g0["online"]) != 1 || g1["group"] != "未分组" || num(g1["count"]) != 1 {
		t.Fatalf("byGroup sorted content: %v", byGroup)
	}

	sessSec := r.Body["sessions"].(map[string]any)
	if num(sessSec["total"]) != 2 || num(sessSec["active"]) != 1 || num(sessSec["connected"]) != 0 {
		t.Fatalf("sessions summary: %v", sessSec)
	}
	recent := sessSec["recent"].([]any)
	if len(recent) != 2 || recent[0].(map[string]any)["id"] != "sess_ov" {
		t.Fatalf("recent sessions order: %v", recent)
	}

	if num(r.Body["snippets"].(map[string]any)["total"]) != 1 {
		t.Fatalf("snippets.total: %v", r.Body["snippets"])
	}
	auditSec := r.Body["audit"].(map[string]any)
	// 12 manual + 3 host-create + 1 snippet-create audit events = 16.
	if num(auditSec["total"]) != 16 {
		t.Fatalf("audit.total = %v (want 16)", auditSec["total"])
	}
	auditRecent := auditSec["recent"].([]any)
	if len(auditRecent) != 8 {
		t.Fatalf("audit.recent len = %d, want 8", len(auditRecent))
	}
	// Newest first, matching RecentAudit (seq DESC).
	ra := e.db.RecentAudit(8)
	if auditRecent[0].(map[string]any)["id"] != ra[0].ID || auditRecent[7].(map[string]any)["id"] != ra[7].ID {
		t.Fatalf("audit.recent order differs from RecentAudit")
	}
	if auditRecent[0].(map[string]any)["message"] != "新建快捷命令「s1」" {
		t.Fatalf("audit.recent[0] = %v", auditRecent[0])
	}
	if auditRecent[1].(map[string]any)["message"] != "事件 l" {
		t.Fatalf("audit.recent[1] = %v", auditRecent[1])
	}
}

func TestCoreHostStatsHTTPValidation(t *testing.T) {
	e := newTestEnv(t, false)
	e.mustStatus(e.do("POST", "/api/dashboard/host-stats", ""), 400, "empty host-stats body")
	e.mustStatus(e.do("POST", "/api/dashboard/host-stats", map[string]any{}), 400, "missing hostId")
	e.mustStatus(e.do("POST", "/api/dashboard/host-stats", "{bad"), 400, "bad json host-stats")

	r := e.do("POST", "/api/dashboard/host-stats", map[string]any{"hostId": "host_missing"})
	e.mustStatus(r, 200, "host-stats missing host")
	if r.Body["ok"] != false || r.Body["stats"] != nil {
		t.Fatalf("missing host stats: %s", r.Text)
	}
	if errStr, _ := r.Body["error"].(string); errStr != "主机不存在" {
		t.Fatalf("error = %v", r.Body["error"])
	}
	if r.Body["hostId"] != "host_missing" {
		t.Fatalf("hostId = %v", r.Body["hostId"])
	}
}

func TestCoreParseRemoteStats(t *testing.T) {
	sample := " 21:30:05 up 12 days,  3:42,  2 users,  load average: 0.52, 0.41, 0.38\n" +
		"@@SPLIT@@\n" +
		"              total        used        free      shared  buff/cache   available\n" +
		"Mem:           32090        3134        5882         506       23073       27982\n" +
		"Swap:           2048         100        1948\n" +
		"@@SPLIT@@\n" +
		"Filesystem      Size  Used Avail Use% Mounted on\n" +
		"/dev/vda1       485G   31G  455G   7% /\n"
	s := parseRemoteStats(sample)
	if s["uptimeText"] != "21:30:05 up 12 days,  3:42,  2 users,  load average: 0.52, 0.41, 0.38" {
		t.Fatalf("uptimeText = %v", s["uptimeText"])
	}
	if num(s["uptimeSec"]) != 12*86400+3*3600+42*60 {
		t.Fatalf("uptimeSec = %v", s["uptimeSec"])
	}
	load := s["loadAvg"].([]float64)
	if len(load) != 3 || load[0] != 0.52 || load[1] != 0.41 || load[2] != 0.38 {
		t.Fatalf("loadAvg = %v", load)
	}
	if num(s["memTotalMb"]) != 32090 || num(s["memFreeMb"]) != 5882 || num(s["memAvailableMb"]) != 27982 {
		t.Fatalf("mem totals: %v", s)
	}
	// used = total - available = 4108
	if num(s["memUsedMb"]) != 4108 {
		t.Fatalf("memUsedMb = %v, want 4108", s["memUsedMb"])
	}
	wantPct := round1(float64(32090-27982) / 32090 * 100)
	if num(s["memPercent"]) != wantPct {
		t.Fatalf("memPercent = %v, want %v", s["memPercent"], wantPct)
	}
	if s["diskTotal"] != "485G" || s["diskUsed"] != "31G" || s["diskAvail"] != "455G" || num(s["diskPercent"]) != 7 || s["diskMount"] != "/" {
		t.Fatalf("disk fields: %v", s)
	}
	if _, ok := s["timestamp"].(int64); !ok {
		t.Fatalf("timestamp type = %T", s["timestamp"])
	}

	// Old free without "available" column; uptime in minutes; df filesystem with space.
	old := " 10:00:00 up 23 min,  1 user,  load average: 0.10, 0.20, 0.30\n" +
		"@@SPLIT@@\nMem:            8000        2000        6000\n" +
		"@@SPLIT@@\nFilesystem      Size  Used Avail Use% Mounted on\n" +
		"my disk         100G   40G   60G  40% /data\n"
	s2 := parseRemoteStats(old)
	if num(s2["uptimeSec"]) != 23*60 {
		t.Fatalf("minutes uptimeSec = %v", s2["uptimeSec"])
	}
	if num(s2["memUsedMb"]) != 2000 || num(s2["memAvailableMb"]) != 6000 {
		t.Fatalf("old free fields: %v", s2)
	}
	if s2["diskTotal"] != "100G" || num(s2["diskPercent"]) != 40 || s2["diskMount"] != "/data" {
		t.Fatalf("disk with spaced fs name: %v", s2)
	}

	// Empty / garbage output does not panic.
	empty := parseRemoteStats("")
	if empty["loadAvg"] != nil {
		t.Fatalf("empty loadAvg = %v", empty["loadAvg"])
	}
	_ = parseRemoteStats("@@SPLIT@@@@SPLIT@@garbage\n@@SPLIT@@x")
}
