package servershield

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

func TestScoreWeightsSum100(t *testing.T) {
	sum := 0
	for id, w := range checkWeights {
		if w <= 0 {
			t.Errorf("check %s has non-positive weight %d", id, w)
		}
		sum += w
	}
	if sum != 100 {
		t.Fatalf("weights sum = %d, want 100", sum)
	}
	if len(checkMetas) != 10 {
		t.Fatalf("len(checkMetas) = %d, want 10", len(checkMetas))
	}
	for _, m := range checkMetas {
		if _, ok := checkWeights[m.ID]; !ok {
			t.Errorf("meta %s missing weight", m.ID)
		}
	}
}

func TestScoreLevels(t *testing.T) {
	cases := []struct {
		score int
		want  string
	}{
		{0, "unsafe"}, {59, "unsafe"},
		{60, "risky"}, {79, "risky"},
		{80, "safe"}, {100, "safe"},
	}
	for _, tc := range cases {
		if got := scoreLevel(tc.score); got != tc.want {
			t.Errorf("scoreLevel(%d) = %q, want %q", tc.score, got, tc.want)
		}
	}
}

func TestComputeScoreFromChecks(t *testing.T) {
	checks := buildScoreChecks(scoreInput{})
	score, level := computeScore(checks)
	if score != 0 || level != "unsafe" {
		// Default state: unauthStatus 401 is "configured"? Policy zero value has
		// UnauthStatus=0 and UnauthStatusSet=false, so it is not passed.
		t.Fatalf("empty input score = %d level = %q, want 0/unsafe", score, level)
	}
	if len(checks) != 10 {
		t.Fatalf("checks = %d", len(checks))
	}
	// Passing a subset yields exact weighted sum.
	sub := []ScoreCheck{
		{ID: "ssh-port", Passed: true, Weight: 10},
		{ID: "ssh-bruteforce", Passed: true, Weight: 10},
		{ID: "panel-ssl", Passed: true, Weight: 10},
		{ID: "panel-totp", Passed: false, Weight: 10},
	}
	if s, l := computeScore(sub); s != 30 || l != "unsafe" {
		t.Fatalf("subset score = %d level = %q, want 30/unsafe", s, l)
	}
}

func TestBuildScoreChecksPassedLogic(t *testing.T) {
	// Fully hardened input -> all 10 pass -> 100.
	passing := scoreInput{
		SSHPort:         2222,
		SSHPortKnown:    true,
		PermitRootLogin: "prohibit-password",
		PasswordAuth:    false,
		Policy: HostSecurityPolicy{
			PolicyEnabled:   true,
			MinLength:       9,
			Complexity:      3,
			TotpEnabled:     true,
			UnauthStatus:    401,
			UnauthStatusSet: true,
			PanelSsl:        true,
			PolicySource:    "host",
		},
		AlertEvents:     AlertEventsConfig{SSHLogin: true, PanelLogin: true, Channel: "site"},
		HasWebhook:      false,
		Fail2banActive:  true,
		SSHBlockEnabled: true,
		BlockCount:      3,
		HTTPS:           false,
	}
	sc := scoreForTest(passing)
	if sc.Score != 100 || sc.Level != "safe" {
		t.Fatalf("all passing score = %d level = %q", sc.Score, sc.Level)
	}
	for _, c := range sc.Checks {
		if !c.Passed {
			t.Errorf("check %s unexpectedly failed: %s", c.ID, c.Detail)
		}
	}

	// Default weak input: port 22, root yes, password auth, no policy, no alerts, no totp, no ssl.
	weak := scoreInput{
		SSHPort:         22,
		SSHPortKnown:    true,
		PermitRootLogin: "yes",
		PasswordAuth:    true,
		Policy:          HostSecurityPolicy{UnauthStatus: 401},
	}
	sc = scoreForTest(weak)
	if sc.Score != 0 || sc.Level != "unsafe" {
		t.Fatalf("weak score = %d level = %q, want 0/unsafe", sc.Score, sc.Level)
	}
	passed := map[string]bool{}
	for _, c := range sc.Checks {
		passed[c.ID] = c.Passed
	}
	if passed["ssh-port"] {
		t.Errorf("ssh-port should fail on port 22")
	}
	if passed["ssh-root-login"] {
		t.Errorf("ssh-root-login should fail with root yes + password auth")
	}
	if passed["panel-unauth-status"] {
		t.Errorf("panel-unauth-status should fail when not explicitly configured")
	}
	if passed["ssh-bruteforce"] {
		t.Errorf("ssh-bruteforce should fail without fail2ban and block records")
	}

	// Partial: root prohibit-password but password auth still enabled fails;
	// fail2ban via ssh_block_enabled + block count passes; webhook channel passes alerts.
	mid := scoreInput{
		SSHPort:         2222,
		SSHPortKnown:    true,
		PermitRootLogin: "prohibit-password",
		PasswordAuth:    true,
		Policy: HostSecurityPolicy{
			MinLength:    8, // too short
			Complexity:   3,
			PolicySource: "host",
		},
		AlertEvents:     AlertEventsConfig{SSHLogin: true, PanelLogin: true},
		HasWebhook:      true,
		SSHBlockEnabled: true,
		BlockCount:      2,
	}
	sc = scoreForTest(mid)
	if sc.Score != 50 {
		// ssh-port 10 + password-complexity 10 + ssh-login-alert 10 +
		// ssh-bruteforce 10 + panel-login-alert 10 = 50
		t.Fatalf("mid score = %d, want 50 (checks: %+v)", sc.Score, sc.Checks)
	}
	if sc.Level != "unsafe" {
		t.Errorf("mid level = %q", sc.Level)
	}

	// Alerts require an actual channel: SSHLogin true but no channel/webhook fails.
	noChan := scoreInput{AlertEvents: AlertEventsConfig{SSHLogin: true, PanelLogin: true}}
	for _, c := range scoreForTest(noChan).Checks {
		if (c.ID == "ssh-login-alert" || c.ID == "panel-login-alert") && c.Passed {
			t.Errorf("%s passed without an alert channel", c.ID)
		}
	}
}

func TestHostSecurityPolicyReadsHostDocs(t *testing.T) {
	tdb := newTestDB(t)
	app := newTestApp(t, tdb, "")
	ctx := context.Background()
	// Host base tables.
	for _, stmt := range []string{
		`CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT '')`,
		`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS audit_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, ts TEXT NOT NULL, type TEXT NOT NULL, message TEXT NOT NULL, host_id TEXT NOT NULL DEFAULT '', host_name TEXT NOT NULL DEFAULT '', meta TEXT NOT NULL DEFAULT '')`,
	} {
		if _, err := tdb.db.Exec(stmt); err != nil {
			t.Fatalf("create host table: %v", err)
		}
	}
	// Ensure plugin schema too.
	if err := app.ensureSchema(ctx); err != nil {
		t.Fatalf("ensureSchema: %v", err)
	}

	// None set -> defaults.
	pol := app.hostSecurityPolicy(ctx)
	if pol.MinLength != 0 || pol.TotpEnabled || pol.PanelSsl || pol.UnauthStatus != 401 || pol.UnauthStatusSet {
		t.Fatalf("unexpected default policy: %+v", pol)
	}

	// Settings center doc.
	doc := map[string]any{
		"security": map[string]any{
			"passwordMinLength":  12,
			"passwordComplexity": 4,
			"unauthStatus":       404,
			"panelSsl":           true,
			"totp":               map[string]any{"enabled": true},
		},
	}
	b, _ := json.Marshal(doc)
	if _, err := tdb.db.Exec(`INSERT INTO kv(key,value,updated_at) VALUES('systemSettings',?,'')`, string(b)); err != nil {
		t.Fatal(err)
	}
	pol = app.hostSecurityPolicy(ctx)
	if pol.MinLength != 12 || pol.Complexity != 4 || pol.UnauthStatus != 404 || !pol.UnauthStatusSet || !pol.PanelSsl || !pol.TotpEnabled {
		t.Fatalf("policy from systemSettings = %+v", pol)
	}

	// Auth TOTP kv alone.
	if _, err := tdb.db.Exec(`DELETE FROM kv WHERE key='systemSettings'`); err != nil {
		t.Fatal(err)
	}
	if _, err := tdb.db.Exec(`INSERT INTO kv(key,value,updated_at) VALUES('auth.totp',?,'')`, `{"enabled":true,"secretEnc":"enc:v1:x"}`); err != nil {
		t.Fatal(err)
	}
	pol = app.hostSecurityPolicy(ctx)
	if !pol.TotpEnabled {
		t.Errorf("TotpEnabled should be true from kv auth.totp")
	}

	// settings.passwordPolicy row.
	if _, err := tdb.db.Exec(`INSERT INTO settings(key,value) VALUES('passwordPolicy',?)`, `{"enabled":true,"minLength":10,"classes":3}`); err != nil {
		t.Fatal(err)
	}
	pol = app.hostSecurityPolicy(ctx)
	if !pol.PolicyEnabled || pol.MinLength != 10 || pol.Complexity != 3 {
		t.Errorf("policy from settings.passwordPolicy = %+v", pol)
	}

	// ss_settings["password_policy"] overrides.
	if err := app.setSetting(ctx, "password_policy", PasswordPolicy{Enabled: true, MinLength: 14, Classes: 4}); err != nil {
		t.Fatal(err)
	}
	pol = app.hostSecurityPolicy(ctx)
	if pol.MinLength != 14 || pol.Complexity != 4 || pol.PolicySource != "ss_settings" {
		t.Errorf("policy from ss_settings = %+v", pol)
	}
}

func TestOverviewHTTPEndpoint(t *testing.T) {
	tdb := newTestDB(t)
	root := t.TempDir()
	writeFixture(t, root, "etc/os-release", "PRETTY_NAME=\"Debian GNU/Linux 12\"\n")
	writeFixture(t, root, "etc/ssh/sshd_config", "Port 2222\nPermitRootLogin prohibit-password\nPasswordAuthentication no\n")
	writeFixture(t, root, "etc/timezone", "UTC\n")
	writeFixture(t, root, "fake/sshd_-T.out", "port 2222\npermitrootlogin without-password\npasswordauthentication no\n")
	writeFixture(t, root, "fake/fail2ban-client_status.out", "Status\n|- Number of jail:\t1\n`- Jail list:\tsshd\n")
	writeFixture(t, root, "fake/fail2ban-client_status.out", "Status\n`- Jail list:\tsshd\n")
	writeFixture(t, root, "fake/fail2ban-client_status_sshd.out", "Status for the jail: sshd\n|- Filter\n|  |- Currently failed:\t1\n|  |- Total failed:\t42\n`- Actions\n   |- Currently banned:\t2\n   |- Total banned:\t9\n")
	writeFixture(t, root, "fake/ufw_status.out", "Status: active\n")
	writeFixture(t, root, "etc/passwd", "root:x:0:0::/root:/bin/bash\n")

	app := newTestApp(t, tdb, root)
	app.deps.DataDir = t.TempDir()
	ctx := context.Background()
	if err := app.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	// Host base tables for panel login audit + kv.
	if _, err := tdb.db.Exec(`CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT '')`); err != nil {
		t.Fatal(err)
	}
	if _, err := tdb.db.Exec(`CREATE TABLE IF NOT EXISTS audit_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, ts TEXT NOT NULL, type TEXT NOT NULL, message TEXT NOT NULL, host_id TEXT NOT NULL DEFAULT '', host_name TEXT NOT NULL DEFAULT '', meta TEXT NOT NULL DEFAULT '')`); err != nil {
		t.Fatal(err)
	}
	if _, err := tdb.db.Exec(`INSERT INTO audit_events(id,ts,type,message,meta) VALUES('a1','2026-12-21T11:45:14.000Z','auth','登录成功','{"action":"login","ip":"117.181.50.229","ua":"Mozilla/5.0 Chrome/120.0"}')`); err != nil {
		t.Fatal(err)
	}
	if _, err := tdb.db.Exec(`INSERT INTO audit_events(id,ts,type,message,meta) VALUES('a2','2026-12-21T11:00:00.000Z','auth','登录失败：用户名或密码错误','{"action":"login_failed","ip":"1.1.1.1","username":"admin"}')`); err != nil {
		t.Fatal(err)
	}
	// One active blocklist row.
	if _, err := tdb.db.Exec(`INSERT INTO ss_blocklist(id,ip,reason,source,permanent,expires_at,created_at,released_at) VALUES('b1','9.9.9.9','scan','manual',1,'',?,'')`, nowISO()); err != nil {
		t.Fatal(err)
	}

	rec := httptestRecorder()
	req := httptest.NewRequest(http.MethodGet, "/overview?refresh=1", nil)
	app.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("status = %d body=%s", rec.Code, rec.Body.String())
	}
	var ov OverviewResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &ov); err != nil {
		t.Fatalf("decode overview: %v body=%s", err, rec.Body.String())
	}
	if ov.Platform != "linux" {
		t.Errorf("platform = %q", ov.Platform)
	}
	if ov.Host.Distro != "Debian GNU/Linux 12" {
		t.Errorf("distro = %q", ov.Host.Distro)
	}
	// ssh-port passed (2222) + ssh-root-login passed (prohibit-password + no password auth) = 20
	if ov.Security.Score != 20 || ov.Security.Level != "unsafe" {
		t.Errorf("score = %d level = %q, want 20/unsafe", ov.Security.Score, ov.Security.Level)
	}
	if len(ov.Security.Checks) != 10 {
		t.Errorf("checks = %d", len(ov.Security.Checks))
	}
	if ov.Metrics.BlockedIPsTotal != 1 || ov.Metrics.BlockedIPsCurrent != 1 {
		t.Errorf("blocked metrics = %d/%d", ov.Metrics.BlockedIPsTotal, ov.Metrics.BlockedIPsCurrent)
	}
	if !ov.Metrics.FirewallEnabled {
		t.Errorf("firewallEnabled should be true from ufw fixture")
	}
	if !ov.Metrics.Fail2banActive {
		t.Errorf("fail2banActive should be true")
	}
	if ov.Metrics.BlockedIPsTotal != 1 || ov.Metrics.ConnectionsFailedTotal != 42 || ov.Metrics.BlockedIPsCurrent != 1 || ov.Metrics.ConnectionsFailedCurrent != 1 {
		t.Errorf("f2b metrics = %+v", ov.Metrics)
	}
	if len(ov.RecentPanelLogins) != 2 {
		t.Fatalf("recentPanelLogins = %d, want 2", len(ov.RecentPanelLogins))
	}
	if ov.RecentPanelLogins[0].IP != "117.181.50.229" || ov.RecentPanelLogins[0].Browser != "Chrome" || ov.RecentPanelLogins[0].Status != "success" {
		t.Errorf("panel login[0] = %+v", ov.RecentPanelLogins[0])
	}
	if ov.RecentPanelLogins[1].Status != "failed" {
		t.Errorf("panel login[1] = %+v", ov.RecentPanelLogins[1])
	}
	if ov.LastLogins.Panel == nil || ov.LastLogins.Panel.IP != "117.181.50.229" {
		t.Errorf("lastLogins.panel = %+v", ov.LastLogins.Panel)
	}
	if !ov.Protection.Enabled || !ov.Protection.Configurable {
		t.Errorf("protection = %+v", ov.Protection)
	}
}

func TestAlertsLifecycleAndWebhook(t *testing.T) {
	tdb := newTestDB(t)
	app := newTestApp(t, tdb, t.TempDir())
	ctx := context.Background()
	if err := app.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}

	var (
		wg      sync.WaitGroup
		mu      sync.Mutex
		gotBody []byte
		gotSig  string
		gotCT   string
	)
	hook := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer wg.Done()
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		gotBody = b
		gotSig = r.Header.Get("X-Nebula-Signature")
		gotCT = r.Header.Get("Content-Type")
		mu.Unlock()
		w.WriteHeader(200)
	}))
	defer hook.Close()
	wg.Add(1)

	if err := app.setSetting(ctx, "notify_webhook", WebhookConfig{URL: hook.URL, Secret: "topsecret", Events: []string{"ssh_login"}}); err != nil {
		t.Fatal(err)
	}

	var hostEvents []string
	var evMu sync.Mutex
	app.deps.Events = func(kind string, payload any) {
		evMu.Lock()
		hostEvents = append(hostEvents, kind)
		evMu.Unlock()
	}

	app.alert(ctx, "ssh_login", "high", "SSH 登录告警", "root 从 1.2.3.4 登录", "ssh", "ref-1")
	wg.Wait()

	mu.Lock()
	if len(gotBody) == 0 {
		t.Fatalf("webhook not delivered")
	}
	if want := signWebhook("topsecret", gotBody); gotSig != want {
		t.Errorf("signature = %q, want %q", gotSig, want)
	}
	if !strings.Contains(gotCT, "application/json") {
		t.Errorf("content-type = %q", gotCT)
	}
	var payload map[string]any
	if err := json.Unmarshal(gotBody, &payload); err != nil {
		t.Fatalf("webhook body: %v", err)
	}
	if payload["kind"] != "ssh_login" || payload["title"] != "SSH 登录告警" {
		t.Errorf("webhook payload = %+v", payload)
	}
	mu.Unlock()

	evMu.Lock()
	if len(hostEvents) != 1 || hostEvents[0] != "shield.alert" {
		t.Errorf("deps.Events = %v", hostEvents)
	}
	evMu.Unlock()

	// Unsubscribed kind is not delivered (no wg wait; just check row exists).
	app.alert(ctx, "scan", "medium", "扫描告警", "details", "scan", "")

	// ss_events should contain alert rows.
	if n := app.queryInt(ctx, `SELECT COUNT(*) FROM ss_events WHERE kind LIKE 'alert:%'`); n != 2 {
		t.Errorf("ss_events alert rows = %d, want 2", n)
	}

	// List + filters + counts.
	items, total, counts, err := app.listAlerts(ctx, "", "", 1, 50)
	if err != nil {
		t.Fatalf("listAlerts: %v", err)
	}
	if total != 2 || len(items) != 2 {
		t.Fatalf("alerts total=%d items=%d, want 2", total, len(items))
	}
	if counts["open"] != 2 || counts["high"] != 1 || counts["medium"] != 1 {
		t.Errorf("counts = %v", counts)
	}
	_, totalHigh, _, _ := app.listAlerts(ctx, "", "high", 1, 10)
	if totalHigh != 1 {
		t.Errorf("high total = %d, want 1", totalHigh)
	}

	// Ack one via HTTP.
	rec := httptestRecorder()
	req := httptest.NewRequest(http.MethodPost, "/alerts/"+items[0].ID+"/ack", nil)
	app.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("ack status = %d body=%s", rec.Code, rec.Body.String())
	}
	rec = httptestRecorder()
	app.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/alerts/nope/ack", nil))
	if rec.Code != 404 {
		t.Errorf("ack missing status = %d, want 404", rec.Code)
	}
	_, openTotal, _, _ := app.listAlerts(ctx, "open", "", 1, 10)
	if openTotal != 1 {
		t.Errorf("open total after ack = %d, want 1", openTotal)
	}

	// ack-all via HTTP.
	rec = httptestRecorder()
	app.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/alerts/ack-all", nil))
	if rec.Code != 200 {
		t.Fatalf("ack-all status = %d", rec.Code)
	}
	if n := app.queryInt(ctx, `SELECT COUNT(*) FROM ss_alerts WHERE status='open'`); n != 0 {
		t.Errorf("open alerts after ack-all = %d", n)
	}

	// DELETE /alerts requires confirm:true.
	rec = httptestRecorder()
	req = httptest.NewRequest(http.MethodDelete, "/alerts", bytes.NewBufferString(`{}`))
	app.ServeHTTP(rec, req)
	if rec.Code != 400 {
		t.Errorf("delete without confirm status = %d, want 400", rec.Code)
	}
	rec = httptestRecorder()
	req = httptest.NewRequest(http.MethodDelete, "/alerts", bytes.NewBufferString(`{"confirm":true}`))
	app.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("delete status = %d body=%s", rec.Code, rec.Body.String())
	}
	if n := app.queryInt(ctx, `SELECT COUNT(*) FROM ss_alerts`); n != 0 {
		t.Errorf("alerts after clear = %d", n)
	}

	// GET /alerts shape.
	rec = httptestRecorder()
	app.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/alerts?status=all&page=1&pageSize=10", nil))
	if rec.Code != 200 {
		t.Fatalf("GET /alerts = %d", rec.Code)
	}
	var resp struct {
		Items  []Alert        `json:"items"`
		Total  int            `json:"total"`
		Counts map[string]int `json:"counts"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode /alerts: %v", err)
	}
	if resp.Items == nil || resp.Total != 0 || resp.Counts == nil {
		t.Errorf("unexpected /alerts response: %s", rec.Body.String())
	}
}

func TestSignWebhookDeterministic(t *testing.T) {
	sig := signWebhook("secret", []byte(`{"a":1}`))
	if !strings.HasPrefix(sig, "sha256=") || len(sig) != len("sha256=")+64 {
		t.Fatalf("signature = %q", sig)
	}
	if sig != signWebhook("secret", []byte(`{"a":1}`)) {
		t.Errorf("signature not deterministic")
	}
	if sig == signWebhook("other", []byte(`{"a":1}`)) {
		t.Errorf("signature should depend on secret")
	}
}

func TestSettingsAndProtectionHTTP(t *testing.T) {
	tdb := newTestDB(t)
	app := newTestApp(t, tdb, t.TempDir())
	if err := app.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}

	// GET /settings
	rec := httptestRecorder()
	app.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/settings", nil))
	if rec.Code != 200 {
		t.Fatalf("GET /settings = %d", rec.Code)
	}
	// PUT /settings valid + invalid key.
	rec = httptestRecorder()
	req := httptest.NewRequest(http.MethodPut, "/settings", bytes.NewBufferString(`{"ssh_block_threshold":5,"protection_enabled":true,"notify_webhook":{"url":"https://example.com/hook","secret":"s","events":["ssh_login"]}}`))
	app.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("PUT /settings = %d body=%s", rec.Code, rec.Body.String())
	}
	rec = httptestRecorder()
	req = httptest.NewRequest(http.MethodPut, "/settings", bytes.NewBufferString(`{"evil_key":1}`))
	app.ServeHTTP(rec, req)
	if rec.Code != 400 {
		t.Errorf("PUT unknown key status = %d, want 400", rec.Code)
	}
	rec = httptestRecorder()
	req = httptest.NewRequest(http.MethodPut, "/settings", bytes.NewBufferString(`{"notify_webhook":{"url":"file:///etc/passwd"}}`))
	app.ServeHTTP(rec, req)
	if rec.Code != 400 {
		t.Errorf("PUT invalid webhook status = %d, want 400", rec.Code)
	}

	// GET /protection default enabled true; PUT false.
	rec = httptestRecorder()
	app.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/protection", nil))
	var prot map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &prot)
	if prot["enabled"] != true {
		t.Fatalf("default protection = %s", rec.Body.String())
	}
	rec = httptestRecorder()
	req = httptest.NewRequest(http.MethodPut, "/protection", bytes.NewBufferString(`{"enabled":false}`))
	app.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("PUT /protection = %d body=%s", rec.Code, rec.Body.String())
	}
	if app.protectionEnabled(context.Background()) {
		t.Errorf("protection should be disabled")
	}
	if h := app.Health(); h["protectionEnabled"] != false {
		t.Errorf("Health protectionEnabled = %v", h["protectionEnabled"])
	}

	// GET /categories -> 10 items.
	rec = httptestRecorder()
	app.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/categories", nil))
	var cats struct {
		Items []Category `json:"items"`
		Total int        `json:"total"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &cats); err != nil {
		t.Fatalf("categories: %v", err)
	}
	if len(cats.Items) != 10 || cats.Total != 10 {
		t.Fatalf("categories = %d/%d, want 10", len(cats.Items), cats.Total)
	}
}

func TestIndexHostAndNotFound(t *testing.T) {
	tdb := newTestDB(t)
	root := t.TempDir()
	writeFixture(t, root, "etc/os-release", "PRETTY_NAME=\"Ubuntu 22.04\"\n")
	app := newTestApp(t, tdb, root)
	if err := app.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	rec := httptestRecorder()
	app.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec.Code != 200 {
		t.Fatalf("GET / = %d", rec.Code)
	}
	var idx struct {
		Plugin    string   `json:"plugin"`
		Version   string   `json:"version"`
		Platform  string   `json:"platform"`
		Endpoints []string `json:"endpoints"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &idx); err != nil {
		t.Fatalf("index decode: %v", err)
	}
	if idx.Plugin != "server-shield" || idx.Version != "1.0.0" || idx.Platform != "linux" || len(idx.Endpoints) < 10 {
		t.Errorf("index = %+v", idx)
	}

	rec = httptestRecorder()
	app.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/host", nil))
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "Ubuntu 22.04") {
		t.Errorf("GET /host = %d %s", rec.Code, rec.Body.String())
	}

	rec = httptestRecorder()
	app.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/no-such-endpoint", nil))
	if rec.Code != 404 {
		t.Errorf("unknown endpoint = %d, want 404", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), `"error"`) {
		t.Errorf("404 body = %s", rec.Body.String())
	}
}

func TestCacheAndRefresh(t *testing.T) {
	app := NewApp(builtin.Deps{})
	calls := 0
	for i := 0; i < 3; i++ {
		v, err := app.cached("k", time.Minute, func() (any, error) { calls++; return "v", nil })
		if err != nil || v != "v" {
			t.Fatalf("cached = %v err=%v", v, err)
		}
	}
	if calls != 1 {
		t.Fatalf("fn called %d times, want 1", calls)
	}
	app.invalidateCache("k")
	_, _ = app.cached("k", time.Minute, func() (any, error) { calls++; return "v2", nil })
	if calls != 2 {
		t.Fatalf("fn called %d times after invalidate, want 2", calls)
	}
	app.clearCache()
	_, _ = app.cached("k", time.Minute, func() (any, error) { calls++; return "v3", nil })
	if calls != 3 {
		t.Fatalf("fn called %d times after clear, want 3", calls)
	}
}

func TestStartStopIdempotentAndHealth(t *testing.T) {
	tdb := newTestDB(t)
	app := newTestApp(t, tdb, t.TempDir())
	ctx := context.Background()
	if h := app.Health(); h["ok"] != false {
		t.Errorf("Health before start = %v", h)
	}
	if err := app.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if err := app.Start(ctx); err != nil {
		t.Fatalf("second Start: %v", err)
	}
	if h := app.Health(); h["ok"] != true || h["platform"] != "linux" || h["schemaVersion"] != 1 {
		t.Errorf("Health while running = %v", h)
	}
	if err := app.Refresh(ctx); err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	if err := app.Stop(ctx); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if err := app.Stop(ctx); err != nil {
		t.Fatalf("second Stop: %v", err)
	}
	if h := app.Health(); h["ok"] != false || h["schemaVersion"] != 1 {
		t.Errorf("Health after stop = %v", h)
	}

	// Start without DB errors.
	empty := NewApp(builtin.Deps{})
	if err := empty.Start(ctx); err == nil {
		t.Errorf("Start without DB should fail")
	}
}

func TestOverviewEndpointCachesUnlessRefresh(t *testing.T) {
	tdb := newTestDB(t)
	root := t.TempDir()
	app := newTestApp(t, tdb, root)
	app.deps.DataDir = t.TempDir()
	if err := app.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	rec := httptestRecorder()
	app.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/overview", nil))
	if rec.Code != 200 {
		t.Fatalf("overview = %d %s", rec.Code, rec.Body.String())
	}
	// Cache should now hold the overview entry.
	app.cacheMu.Lock()
	_, ok := app.cache["overview"]
	app.cacheMu.Unlock()
	if !ok {
		t.Errorf("expected overview cache entry")
	}
	// Refresh clears cache.
	app.clearCache()
	if err := app.Refresh(context.Background()); err != nil {
		t.Fatalf("Refresh: %v", err)
	}
}
