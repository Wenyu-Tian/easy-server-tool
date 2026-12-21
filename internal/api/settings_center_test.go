package api

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"

	"github.com/nebula-console/nebula/internal/auth"
	"github.com/nebula-console/nebula/internal/store"
)

func scGet(e *authEnv, path string, hdr map[string]string) apiResp {
	res, data, text := e.raw("GET", path, nil, hdr)
	return apiResp{Status: res.StatusCode, Body: data, Text: text, Header: res.Header}
}

func (e *authEnv) doJSON(method, path string, body any, hdr map[string]string) apiResp {
	res, data, text := e.raw(method, path, body, hdr)
	return apiResp{Status: res.StatusCode, Body: data, Text: text, Header: res.Header}
}

func TestSettingsCenterDefaultsAndValidation(t *testing.T) {
	a := newAuthEnv(t, false)
	e := &testEnv{t: t, srv: a.e.srv, ts: a.ts, db: a.e.db, dir: a.e.dir, client: a.e.client}

	r := e.do("GET", "/api/settings/center", nil)
	e.mustStatus(r, 200, "GET /api/settings/center")
	settings := r.Body["settings"].(map[string]any)
	gen := settings["general"].(map[string]any)
	if gen["apiEnabled"] != true || gen["sessionTimeoutMinutes"].(float64) != 1440 || gen["port"].(float64) != 3000 {
		t.Fatalf("default general unexpected: %v", gen)
	}
	sec := settings["security"].(map[string]any)
	if sec["unauthenticatedStatus"].(float64) != 401 || sec["passwordMinLength"].(float64) != 8 || sec["passwordComplexity"] != false {
		t.Fatalf("default security unexpected: %v", sec)
	}
	ui := settings["ui"].(map[string]any)
	if ui["theme"] != "dark" || ui["accent"] != "cyan" {
		t.Fatalf("default ui unexpected: %v", ui)
	}
	eff := r.Body["effective"].(map[string]any)
	if eff["authEnabled"] != false {
		t.Fatalf("effective authEnabled = %v", eff["authEnabled"])
	}
	// Public endpoint must not expose secrets.
	pub := e.do("GET", "/api/settings/center/public", nil)
	e.mustStatus(pub, 200, "public")
	if strings.Contains(pub.Text, "webhookSecretEnc") || strings.Contains(pub.Text, "basicAuthPasswordEnc") {
		t.Fatalf("public settings leaked secrets: %s", pub.Text)
	}

	// Validation failures → 400 with Chinese error.
	bad := []struct {
		name string
		body map[string]any
	}{
		{"port low", map[string]any{"general": map[string]any{"port": 80}}},
		{"port high", map[string]any{"general": map[string]any{"port": 70000}}},
		{"safe entry", map[string]any{"general": map[string]any{"safeEntry": "bad entry"}}},
		{"safe entry reserved", map[string]any{"general": map[string]any{"safeEntry": "/api"}}},
		{"bad ip", map[string]any{"security": map[string]any{"allowedIPs": []string{"not-an-ip"}}}},
		{"bad range", map[string]any{"security": map[string]any{"allowedIPs": []string{"2.2.2.9-2.2.2.1"}}}},
		{"bad status", map[string]any{"security": map[string]any{"unauthenticatedStatus": 500}}},
		{"bad theme", map[string]any{"ui": map[string]any{"theme": "neon"}}},
		{"bad accent", map[string]any{"ui": map[string]any{"accent": "custom", "accentCustom": "red"}}},
		{"bad ua mode", map[string]any{"security": map[string]any{"userAgentMode": "weird"}}},
		{"ua empty", map[string]any{"security": map[string]any{"userAgentMode": "blacklist", "userAgentList": []string{}}}},
		{"bad webhook", map[string]any{"alerts": map[string]any{"webhookUrl": "ftp://x"}}},
		{"bad backup dir", map[string]any{"backup": map[string]any{"dir": "relative/path"}}},
		{"basic auth no pwd", map[string]any{"security": map[string]any{"basicAuthEnabled": true}}},
		{"alias too long", map[string]any{"general": map[string]any{"alias": strings.Repeat("a", 70)}}},
		{"bad logo", map[string]any{"ui": map[string]any{"logo": "data:image/gif;base64,AAAA"}}},
		{"bad favicon b64", map[string]any{"ui": map[string]any{"favicon": "data:image/png;base64,!!!"}}},
	}
	for _, tc := range bad {
		r := e.do("PATCH", "/api/settings/center", tc.body)
		if r.Status != 400 || !strings.Contains(r.Text, `"error"`) {
			t.Fatalf("%s: status=%d body=%s", tc.name, r.Status, r.Text)
		}
	}

	// Valid patch merges and persists.
	r = e.do("PATCH", "/api/settings/center", map[string]any{
		"general": map[string]any{"alias": "我的面板", "menuTitle": "星云控制台", "safeEntry": "/hcnjadmin", "sessionTimeoutMinutes": 60},
		"ui":      map[string]any{"theme": "light", "accent": "purple"},
		"security": map[string]any{
			"allowedIPs":            []string{"1.1.1.1", "2.2.2.1-2.2.2.2", "10.0.0.0/8"},
			"userAgentMode":         "blacklist",
			"userAgentList":         []string{"curl"},
			"passwordComplexity":    true,
			"passwordMinLength":     10,
			"passwordMinClasses":    3,
			"passwordExpireDays":    30,
			"alertMethods":          []string{"inbox", "webhook"},
			"unauthenticatedStatus": 404,
		},
	})
	e.mustStatus(r, 200, "PATCH settings center")
	if strings.Contains(r.Text, "enc:v1:") {
		t.Fatalf("response leaked encrypted blob: %s", r.Text)
	}
	// Section-level PATCH preserves other fields.
	r = e.do("PATCH", "/api/settings/center/general", map[string]any{"developerMode": true})
	e.mustStatus(r, 200, "section patch")
	gen = r.Body["settings"].(map[string]any)["general"].(map[string]any)
	if gen["alias"] != "我的面板" || gen["developerMode"] != true || gen["safeEntry"] != "/hcnjadmin" {
		t.Fatalf("section merge failed: %v", gen)
	}
	// Unknown section → 404.
	if r := e.do("PATCH", "/api/settings/center/nope", map[string]any{"x": 1}); r.Status != 404 {
		t.Fatalf("unknown section status=%d", r.Status)
	}
	// Persisted in SQLite under kv systemSettings.
	raw := a.e.db.GetSystemSettingsRaw()
	if raw == nil {
		t.Fatal("systemSettings not persisted")
	}
	// Reload from a new server instance on the same DB.
	srv2 := New(a.e.srv.Cfg, a.e.db, nil)
	if got := srv2.sysSnapshot().settings.General.Alias; got != "我的面板" {
		t.Fatalf("reload alias = %q", got)
	}
	if got := srv2.sysSnapshot().settings.UI.Theme; got != "light" {
		t.Fatalf("reload theme = %q", got)
	}
	// Audit recorded.
	res, data, _ := a.raw("GET", "/api/audit?type=system&limit=50", nil, nil)
	if res.StatusCode != 200 {
		t.Fatalf("audit status=%d", res.StatusCode)
	}
	found := false
	if evs, ok := data["events"].([]any); ok {
		for _, it := range evs {
			m, _ := it.(map[string]any)
			if msg, _ := m["message"].(string); strings.Contains(msg, "修改系统设置") {
				found = true
			}
		}
	}
	if !found {
		t.Fatalf("audit event for settings update not found: %s", a.ts.URL)
	}
}

func TestSettingsCenterSafeEntry(t *testing.T) {
	a := newAuthEnv(t, false)
	hdr := map[string]string{"X-Requested-With": "XMLHttpRequest"}
	r := a.doJSON("PATCH", "/api/settings/center", map[string]any{"general": map[string]any{"safeEntry": "/hcnjadmin"}}, hdr)
	if r.Status != 200 {
		t.Fatalf("patch safeEntry = %d %s", r.Status, r.Text)
	}
	// Root without prefix → hidden 404.
	res, _, text := a.raw("GET", "/", nil, nil)
	if res.StatusCode != 404 {
		t.Fatalf("GET / with safeEntry = %d, want 404", res.StatusCode)
	}
	if strings.Contains(text, "NEBULA SPA") {
		t.Fatal("hidden page leaked SPA body")
	}
	// With prefix → SPA 200.
	res, _, text = a.raw("GET", "/hcnjadmin", nil, nil)
	if res.StatusCode != 200 || !strings.Contains(text, "NEBULA SPA") {
		t.Fatalf("GET /hcnjadmin = %d %s", res.StatusCode, text)
	}
	res, _, _ = a.raw("GET", "/hcnjadmin/terminal", nil, nil)
	if res.StatusCode != 200 {
		t.Fatalf("GET /hcnjadmin/terminal = %d", res.StatusCode)
	}
	// API and assets unaffected.
	res, _, _ = a.raw("GET", "/assets/app.js", nil, nil)
	if res.StatusCode != 200 {
		t.Fatalf("asset = %d", res.StatusCode)
	}
	res, _, _ = a.raw("GET", "/api/health", nil, nil)
	if res.StatusCode != 200 {
		t.Fatalf("health = %d", res.StatusCode)
	}
	// Wrong prefix is still 404.
	res, _, _ = a.raw("GET", "/hcnjadminx", nil, nil)
	if res.StatusCode != 404 {
		t.Fatalf("wrong prefix = %d, want 404", res.StatusCode)
	}
	// Clearing restores root.
	r = a.doJSON("PATCH", "/api/settings/center", map[string]any{"general": map[string]any{"safeEntry": ""}}, hdr)
	if r.Status != 200 {
		t.Fatalf("clear safeEntry = %d", r.Status)
	}
	res, _, _ = a.raw("GET", "/", nil, nil)
	if res.StatusCode != 200 {
		t.Fatalf("GET / after clear = %d", res.StatusCode)
	}
}

func TestSettingsCenterAllowedIPAndUA(t *testing.T) {
	a := newAuthEnv(t, true)
	hdr, _, _ := a.login()
	hdr["X-Requested-With"] = "XMLHttpRequest"

	// Authorized IP list excluding remote test IP.
	res, _, text := a.raw("PATCH", "/api/settings/center", map[string]any{
		"security": map[string]any{"allowedIPs": []string{"1.1.1.1", "2.2.2.1-2.2.2.2", "10.0.0.0/8"}},
	}, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("patch allowedIPs = %d %s", res.StatusCode, text)
	}
	// Loopback always allowed (httptest client connects from 127.0.0.1).
	res, data, _ := a.raw("GET", "/api/hosts", nil, map[string]string{"Cookie": hdr["Cookie"]})
	if res.StatusCode != 200 {
		t.Fatalf("loopback with allowedIPs = %d %v", res.StatusCode, data)
	}
	// Patched in via runtime directly: simulate remote IP not in list (loopback is always allowed,
	// so verify matcher logic separately and via runtime override of remoteness is not possible in httptest).
	rt := a.e.srv.sysSnapshot()
	if len(rt.allowedIPs) != 3 {
		t.Fatalf("allowed matchers = %d", len(rt.allowedIPs))
	}
	// Check matcher semantics.
	check := func(ipStr string, want bool) {
		t.Helper()
		ip := parseIPOrNil(ipStr)
		got := false
		for _, m := range rt.allowedIPs {
			if m.matches(ip) {
				got = true
			}
		}
		if got != want {
			t.Fatalf("ip %s matched=%v want %v", ipStr, got, want)
		}
	}
	check("1.1.1.1", true)
	check("1.1.1.2", false)
	check("2.2.2.1", true)
	check("2.2.2.2", true)
	check("2.2.2.3", false)
	check("10.1.2.3", true)
	check("8.8.8.8", false)
	// Non-loopback request blocked: inject X-Forwarded-For from client side? Remote is loopback
	// (trusted proxy), so XFF is honored by panelClientIP.
	res, data, _ = a.raw("GET", "/api/hosts", nil, map[string]string{"Cookie": hdr["Cookie"], "X-Forwarded-For": "8.8.8.8"})
	if res.StatusCode != 403 || data["error"] != "当前 IP 不允许访问面板" {
		t.Fatalf("blocked IP = %d %v", res.StatusCode, data)
	}
	res, _, _ = a.raw("GET", "/api/hosts", nil, map[string]string{"Cookie": hdr["Cookie"], "X-Forwarded-For": "1.1.1.1"})
	if res.StatusCode != 200 {
		t.Fatalf("allowed XFF IP = %d", res.StatusCode)
	}
	// Clear allowed IPs.
	res, _, _ = a.raw("PATCH", "/api/settings/center", map[string]any{"security": map[string]any{"allowedIPs": []string{}}}, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("clear allowedIPs = %d", res.StatusCode)
	}
	res, _, _ = a.raw("GET", "/api/hosts", nil, map[string]string{"Cookie": hdr["Cookie"], "X-Forwarded-For": "8.8.8.8"})
	if res.StatusCode != 200 {
		t.Fatalf("after clear allowedIPs = %d", res.StatusCode)
	}

	// User-Agent blacklist.
	res, _, _ = a.raw("PATCH", "/api/settings/center", map[string]any{"security": map[string]any{"userAgentMode": "blacklist", "userAgentList": []string{"EvilBot"}}}, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("patch UA = %d", res.StatusCode)
	}
	res, _, _ = a.raw("GET", "/api/hosts", nil, map[string]string{"Cookie": hdr["Cookie"], "User-Agent": "Mozilla EvilBot/1.0"})
	if res.StatusCode != 403 {
		t.Fatalf("blacklisted UA = %d, want 403", res.StatusCode)
	}
	res, _, _ = a.raw("GET", "/api/hosts", nil, map[string]string{"Cookie": hdr["Cookie"], "User-Agent": "Mozilla/5.0"})
	if res.StatusCode != 200 {
		t.Fatalf("normal UA = %d, want 200", res.StatusCode)
	}
	// Whitelist mode.
	res, _, _ = a.raw("PATCH", "/api/settings/center", map[string]any{"security": map[string]any{"userAgentMode": "whitelist", "userAgentList": []string{"NebulaClient"}}}, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("patch UA whitelist = %d", res.StatusCode)
	}
	res, _, _ = a.raw("GET", "/api/hosts", nil, map[string]string{"Cookie": hdr["Cookie"], "User-Agent": "Mozilla/5.0"})
	if res.StatusCode != 403 {
		t.Fatalf("non-whitelisted UA = %d, want 403", res.StatusCode)
	}
	res, _, _ = a.raw("GET", "/api/hosts", nil, map[string]string{"Cookie": hdr["Cookie"], "User-Agent": "NebulaClient/2"})
	if res.StatusCode != 200 {
		t.Fatalf("whitelisted UA = %d, want 200", res.StatusCode)
	}
	// Disable (send whitelisted UA since the current client would otherwise be blocked).
	res, _, _ = a.raw("PATCH", "/api/settings/center", map[string]any{"security": map[string]any{"userAgentMode": "off"}}, map[string]string{"Cookie": hdr["Cookie"], "X-Requested-With": "XMLHttpRequest", "User-Agent": "NebulaClient/2"})
	if res.StatusCode != 200 {
		t.Fatalf("patch UA off = %d", res.StatusCode)
	}
}

func TestSettingsCenterBasicAuth(t *testing.T) {
	a := newAuthEnv(t, true)
	hdr, _, _ := a.login()
	hdr["X-Requested-With"] = "XMLHttpRequest"
	// Enable without password → 400.
	res, _, _ := a.raw("PATCH", "/api/settings/center", map[string]any{"security": map[string]any{"basicAuthEnabled": true}}, hdr)
	if res.StatusCode != 400 {
		t.Fatalf("enable basic auth without password = %d", res.StatusCode)
	}
	res, data, text := a.raw("PATCH", "/api/settings/center", map[string]any{
		"security":          map[string]any{"basicAuthEnabled": true, "basicAuthUser": "panel"},
		"basicAuthPassword": "BasicPass#2026",
	}, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("enable basic auth = %d %s", res.StatusCode, text)
	}
	if strings.Contains(text, "BasicPass#2026") || strings.Contains(text, "enc:v1:") {
		t.Fatal("basic auth response leaked secret")
	}
	sec := data["settings"].(map[string]any)["security"].(map[string]any)
	if sec["hasBasicAuthPassword"] != true {
		t.Fatalf("hasBasicAuthPassword = %v", sec["hasBasicAuthPassword"])
	}
	// Page without basic auth → 401 + WWW-Authenticate.
	res, _, _ = a.raw("GET", "/", nil, nil)
	if res.StatusCode != 401 || !strings.Contains(res.Header.Get("WWW-Authenticate"), "Basic") {
		t.Fatalf("page without basic = %d %q", res.StatusCode, res.Header.Get("WWW-Authenticate"))
	}
	// Correct basic auth → 200.
	basic := "Basic " + base64.StdEncoding.EncodeToString([]byte("panel:BasicPass#2026"))
	res, _, _ = a.raw("GET", "/", nil, map[string]string{"Authorization": basic})
	if res.StatusCode != 200 {
		t.Fatalf("page with basic = %d", res.StatusCode)
	}
	// Wrong password → 401.
	basicBad := "Basic " + base64.StdEncoding.EncodeToString([]byte("panel:wrong"))
	res, _, _ = a.raw("GET", "/", nil, map[string]string{"Authorization": basicBad})
	if res.StatusCode != 401 {
		t.Fatalf("page with bad basic = %d", res.StatusCode)
	}
	// API with cookie session still works with basic header (browser sends it automatically).
	res, _, _ = a.raw("GET", "/api/hosts", nil, map[string]string{"Cookie": hdr["Cookie"], "Authorization": basic})
	if res.StatusCode != 200 {
		t.Fatalf("api with basic+session = %d", res.StatusCode)
	}
	// Disable clears enforcement (password remains stored unless cleared).
	res, _, _ = a.raw("PATCH", "/api/settings/center", map[string]any{"security": map[string]any{"basicAuthEnabled": false}}, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("disable basic = %d", res.StatusCode)
	}
	res, _, _ = a.raw("GET", "/", nil, nil)
	if res.StatusCode != 200 {
		t.Fatalf("page after disable basic = %d", res.StatusCode)
	}
}

func TestSettingsCenterUnauthenticatedStatus(t *testing.T) {
	a := newAuthEnv(t, true)
	hdr, _, _ := a.login()
	hdr["X-Requested-With"] = "XMLHttpRequest"
	// Default 401.
	res, data, _ := a.raw("GET", "/api/hosts", nil, nil)
	if res.StatusCode != 401 || data["error"] != "未登录或会话已过期" {
		t.Fatalf("default unauth = %d %v", res.StatusCode, data)
	}
	// Set 404.
	res, _, _ = a.raw("PATCH", "/api/settings/center", map[string]any{"security": map[string]any{"unauthenticatedStatus": 404}}, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("patch unauth status = %d", res.StatusCode)
	}
	res, data, _ = a.raw("GET", "/api/hosts", nil, nil)
	if res.StatusCode != 404 || data["error"] != "页面不存在" || data["authRequired"] != true {
		t.Fatalf("404 unauth = %d %v", res.StatusCode, data)
	}
	// Page still loads SPA 200 so the login form is shown.
	res, _, _ = a.raw("GET", "/", nil, nil)
	if res.StatusCode != 200 {
		t.Fatalf("page with unauth 404 = %d", res.StatusCode)
	}
	// Set 403.
	res, _, _ = a.raw("PATCH", "/api/settings/center", map[string]any{"security": map[string]any{"unauthenticatedStatus": 403}}, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("patch unauth status 403 = %d", res.StatusCode)
	}
	res, _, _ = a.raw("GET", "/api/hosts", nil, nil)
	if res.StatusCode != 403 {
		t.Fatalf("403 unauth = %d", res.StatusCode)
	}
}

func TestSettingsCenterBindDomain(t *testing.T) {
	a := newAuthEnv(t, false)
	hdr := map[string]string{"X-Requested-With": "XMLHttpRequest"}
	r := a.doJSON("PATCH", "/api/settings/center", map[string]any{"general": map[string]any{"bindDomain": "panel.example.com"}}, hdr)
	if r.Status != 200 {
		t.Fatalf("patch bindDomain = %d %s", r.Status, r.Text)
	}
	// Default client Host is 127.0.0.1:port → blocked.
	res, data, _ := a.raw("GET", "/api/health", nil, nil)
	if res.StatusCode != 403 || data["error"] != "当前域名不允许访问面板" {
		t.Fatalf("blocked host = %d %v", res.StatusCode, data)
	}
	// Matching Host allowed.
	req, _ := http.NewRequest("GET", a.ts.URL+"/api/health", nil)
	req.Host = "panel.example.com"
	res2, err := a.ts.Client().Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	res2.Body.Close()
	if res2.StatusCode != 200 {
		t.Fatalf("allowed host = %d", res2.StatusCode)
	}
	// Allow IP access toggle lets 127.0.0.1 through.
	reqP, _ := http.NewRequest("PATCH", a.ts.URL+"/api/settings/center", strings.NewReader(`{"general":{"allowIPAccess":true}}`))
	reqP.Host = "panel.example.com"
	reqP.Header.Set("Content-Type", "application/json")
	resP, err := a.ts.Client().Do(reqP)
	if err != nil {
		t.Fatalf("patch allowIPAccess: %v", err)
	}
	resP.Body.Close()
	if resP.StatusCode != 200 {
		t.Fatalf("patch allowIPAccess = %d", resP.StatusCode)
	}
	res, _, _ = a.raw("GET", "/api/health", nil, nil)
	if res.StatusCode != 200 {
		t.Fatalf("IP access allowed = %d", res.StatusCode)
	}
}

func TestSettingsCenterAPIToggle(t *testing.T) {
	a := newAuthEnv(t, true)
	hdr, _, _ := a.login()
	// Create API token.
	res, tokData, _ := a.raw("POST", "/api/auth/tokens", map[string]any{"name": "t1"}, hdr)
	if res.StatusCode != 201 {
		t.Fatalf("create token = %d", res.StatusCode)
	}
	rawTok := tokData["token"].(string)
	tokHdr := map[string]string{"Authorization": "Bearer " + rawTok}
	res, _, _ = a.raw("GET", "/api/hosts", nil, tokHdr)
	if res.StatusCode != 200 {
		t.Fatalf("token before disable = %d", res.StatusCode)
	}
	res, _, _ = a.raw("PATCH", "/api/settings/center", map[string]any{"general": map[string]any{"apiEnabled": false}}, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("disable api = %d", res.StatusCode)
	}
	res, data, _ := a.raw("GET", "/api/hosts", nil, tokHdr)
	if res.StatusCode != 403 || data["error"] != "API 接口已关闭" {
		t.Fatalf("token after disable = %d %v", res.StatusCode, data)
	}
	// /api/auth/* and /api/health are exempt.
	res, _, _ = a.raw("GET", "/api/health", nil, tokHdr)
	if res.StatusCode != 200 {
		t.Fatalf("health with token after disable = %d", res.StatusCode)
	}
	res, _, _ = a.raw("GET", "/api/auth/me", nil, tokHdr)
	if res.StatusCode != 200 {
		t.Fatalf("auth/me with token after disable = %d", res.StatusCode)
	}
	// Cookie session still works (web console unaffected).
	res, _, _ = a.raw("GET", "/api/hosts", nil, map[string]string{"Cookie": hdr["Cookie"]})
	if res.StatusCode != 200 {
		t.Fatalf("cookie after api disable = %d", res.StatusCode)
	}
	// Re-enable.
	res, _, _ = a.raw("PATCH", "/api/settings/center", map[string]any{"general": map[string]any{"apiEnabled": true}}, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("enable api = %d", res.StatusCode)
	}
	res, _, _ = a.raw("GET", "/api/hosts", nil, tokHdr)
	if res.StatusCode != 200 {
		t.Fatalf("token after re-enable = %d", res.StatusCode)
	}
}

func TestSettingsCenterTOTPFlow(t *testing.T) {
	a := newAuthEnv(t, true)
	hdr, _, _ := a.login()
	res, data, _ := a.raw("GET", "/api/auth/totp/status", nil, hdr)
	if res.StatusCode != 200 || data["enabled"] != false {
		t.Fatalf("totp status = %d %v", res.StatusCode, data)
	}
	// Setup returns secret + otpauth URI.
	res, data, text := a.raw("POST", "/api/auth/totp/setup", map[string]any{}, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("totp setup = %d %s", res.StatusCode, text)
	}
	secret, _ := data["secret"].(string)
	uri, _ := data["uri"].(string)
	if len(secret) < 16 || !strings.HasPrefix(uri, "otpauth://totp/") || !strings.Contains(uri, "secret="+secret) {
		t.Fatalf("totp setup payload unexpected: %v", data)
	}
	// Wrong code → 400.
	res, _, _ = a.raw("POST", "/api/auth/totp/enable", map[string]any{"code": "000000"}, hdr)
	if res.StatusCode != 400 {
		t.Fatalf("enable with wrong code = %d", res.StatusCode)
	}
	// Correct code (current step) → enabled.
	code, err := auth.TotpCode(secret)
	if err != nil {
		t.Fatalf("TotpCode: %v", err)
	}
	res, data, text = a.raw("POST", "/api/auth/totp/enable", map[string]any{"code": code}, hdr)
	if res.StatusCode != 200 || data["enabled"] != true {
		t.Fatalf("enable totp = %d %s", res.StatusCode, text)
	}
	// /api/auth/me reports totpEnabled.
	res, data, _ = a.raw("GET", "/api/auth/me", nil, hdr)
	if data["totpEnabled"] != true {
		t.Fatalf("me totpEnabled = %v", data["totpEnabled"])
	}
	// Login without TOTP → 401 totpRequired.
	res, data, _ = a.raw("POST", "/api/auth/login", map[string]any{"username": "admin", "password": testAdminPwd}, map[string]string{"X-Forwarded-For": "203.0.113.50"})
	if res.StatusCode != 401 || data["totpRequired"] != true {
		t.Fatalf("login without totp = %d %v", res.StatusCode, data)
	}
	// Login with a valid code from the NEXT step (the enable code was current step and is marked used).
	// Find a step strictly greater than LastUsedStep that still verifies in the ±1 window: try +1 step.
	step := time.Now().Unix() / auth.TotpPeriod
	nextCode, _ := auth.TotpCodeAt(secret, step+1)
	res, data, text = a.raw("POST", "/api/auth/login", map[string]any{"username": "admin", "password": testAdminPwd, "totp": nextCode}, map[string]string{"X-Forwarded-For": "203.0.113.51"})
	if res.StatusCode != 200 {
		t.Fatalf("login with totp = %d %s", res.StatusCode, text)
	}
	// Replay same code → rejected (and counts as failure).
	res, data, text = a.raw("POST", "/api/auth/login", map[string]any{"username": "admin", "password": testAdminPwd, "totp": nextCode}, map[string]string{"X-Forwarded-For": "203.0.113.52"})
	if res.StatusCode != 401 {
		t.Fatalf("replay totp = %d %s", res.StatusCode, text)
	}
	// Direct replay check in auth package.
	if err := a.e.srv.auth.VerifyTotp(nextCode); err == nil {
		t.Fatal("VerifyTotp should reject replayed step")
	}
	// Stored secret is encrypted.
	var st map[string]any
	_ = a.e.db.GetKV(auth.KeyTotp, &st)
	if sec, _ := st["secret"].(string); !strings.HasPrefix(sec, "enc:v1:") {
		t.Fatalf("totp secret not encrypted: %v", st["secret"])
	}
	// Disable with wrong password → 400; right password → ok.
	res, _, _ = a.raw("POST", "/api/auth/totp/disable", map[string]any{"password": "wrong"}, hdr)
	if res.StatusCode != 400 {
		t.Fatalf("disable wrong password = %d", res.StatusCode)
	}
	res, data, _ = a.raw("POST", "/api/auth/totp/disable", map[string]any{"password": testAdminPwd}, hdr)
	if res.StatusCode != 200 || data["enabled"] != false {
		t.Fatalf("disable totp = %d %v", res.StatusCode, data)
	}
	// Login works without TOTP again.
	res, _, _ = a.raw("POST", "/api/auth/login", map[string]any{"username": "admin", "password": testAdminPwd}, map[string]string{"X-Forwarded-For": "203.0.113.53"})
	if res.StatusCode != 200 {
		t.Fatalf("login after disable = %d", res.StatusCode)
	}
}

func TestSettingsCenterTotpRFCVector(t *testing.T) {
	// RFC 6238 SHA1 test secret "12345678901234567890" (ASCII) base32 = GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
	secret := "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
	// At T=59s (step 1) RFC 6238 truncated 8-digit is 94287082 → 6-digit 287082.
	code, err := auth.TotpCodeAt(secret, 1)
	if err != nil {
		t.Fatalf("TotpCodeAt: %v", err)
	}
	if code != "287082" {
		t.Fatalf("TOTP RFC vector step 1 = %s, want 287082", code)
	}
	// T=1111111109 (step 37037036) 8-digit 07081804 → 6-digit 081804.
	code, _ = auth.TotpCodeAt(secret, 1111111109/30)
	if code != "081804" {
		t.Fatalf("TOTP RFC vector step 37037036 = %s, want 081804", code)
	}
}

func TestSettingsCenterSessionIdleTimeout(t *testing.T) {
	dir := t.TempDir()
	db, err := store.Open(dir)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	t.Setenv("NEBULA_AUTH_PASSWORD", "InitPass#2026")
	m, err := auth.New(db, auth.Options{User: "admin", SessionTTL: time.Hour, DataDir: dir, BcryptCost: bcrypt.MinCost})
	if err != nil {
		t.Fatalf("auth.New: %v", err)
	}
	_, raw, err := m.CreateSession("127.0.0.1", "ua")
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if _, ok := m.AuthenticateSession(raw); !ok {
		t.Fatal("fresh session should authenticate")
	}
	m.SetPolicy(auth.PasswordPolicy{IdleTimeout: 30 * time.Millisecond})
	time.Sleep(50 * time.Millisecond)
	if _, ok := m.AuthenticateSession(raw); ok {
		t.Fatal("idle session should expire after idle timeout")
	}
}

func TestSettingsCenterPasswordComplexityAndExpiry(t *testing.T) {
	a := newAuthEnv(t, true)
	hdr, _, _ := a.login()
	hdr["X-Requested-With"] = "XMLHttpRequest"
	// Enable complexity: min 10, 3 classes.
	res, _, text := a.raw("PATCH", "/api/settings/center", map[string]any{"security": map[string]any{
		"passwordComplexity": true, "passwordMinLength": 10, "passwordMinClasses": 3,
	}}, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("enable complexity = %d %s", res.StatusCode, text)
	}
	// weak password rejected.
	res, data, _ := a.raw("POST", "/api/auth/password", map[string]any{"currentPassword": testAdminPwd, "newPassword": "abcdefghij"}, hdr)
	if res.StatusCode != 400 {
		t.Fatalf("all-lower password accepted: %d %v", res.StatusCode, data)
	}
	res, data, _ = a.raw("POST", "/api/auth/password", map[string]any{"currentPassword": testAdminPwd, "newPassword": "Abcdefghij"}, hdr)
	if res.StatusCode != 400 {
		t.Fatalf("2-class password accepted: %d %v", res.StatusCode, data)
	}
	res, _, _ = a.raw("POST", "/api/auth/password", map[string]any{"currentPassword": testAdminPwd, "newPassword": "Abcdefgh1!"}, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("strong password rejected = %d", res.StatusCode)
	}
	// Login with new password.
	_, newHdr, _ := func() (int, map[string]string, map[string]any) {
		r, d, _ := a.raw("POST", "/api/auth/login", map[string]any{"username": "admin", "password": "Abcdefgh1!"}, map[string]string{"X-Forwarded-For": "203.0.113.60"})
		h := cookieHeader(r.Cookies())
		h["X-Requested-With"] = "XMLHttpRequest"
		return r.StatusCode, h, d
	}()
	if newHdr["Cookie"] == "" {
		t.Fatal("login with new password failed")
	}
	// Password expiry: set expireDays=1 and backdate passwordChangedAt by 2 days.
	res, _, _ = a.raw("PATCH", "/api/settings/center", map[string]any{"security": map[string]any{"passwordExpireDays": 1}}, newHdr)
	if res.StatusCode != 200 {
		t.Fatalf("set expiry = %d", res.StatusCode)
	}
	old := time.Now().Add(-48 * time.Hour).UTC().Format(time.RFC3339)
	_ = a.e.db.SetMeta(auth.KeyPasswordChangedAt, old)
	// me reports passwordExpired.
	res, data, _ = a.raw("GET", "/api/auth/me", nil, newHdr)
	if data["passwordExpired"] != true {
		t.Fatalf("me passwordExpired = %v", data["passwordExpired"])
	}
	// Protected endpoint blocked with password_expired code.
	res, data, _ = a.raw("GET", "/api/hosts", nil, newHdr)
	if res.StatusCode != 403 || data["code"] != "password_expired" {
		t.Fatalf("expired password access = %d %v", res.StatusCode, data)
	}
	// Password change allowed while expired.
	res, _, _ = a.raw("POST", "/api/auth/password", map[string]any{"currentPassword": "Abcdefgh1!", "newPassword": "Abcdefgh2!"}, newHdr)
	if res.StatusCode != 200 {
		t.Fatalf("change password while expired = %d", res.StatusCode)
	}
	res, _, _ = a.raw("GET", "/api/hosts", nil, newHdr)
	if res.StatusCode != 200 {
		t.Fatalf("access after password change = %d", res.StatusCode)
	}
}

func TestSettingsCenterSessionTimeoutAndPortPersistence(t *testing.T) {
	a := newAuthEnv(t, true)
	a.e.srv.Cfg.Port = 3000
	hdr, _, _ := a.login()
	hdr["X-Requested-With"] = "XMLHttpRequest"
	res, _, text := a.raw("PATCH", "/api/settings/center", map[string]any{"general": map[string]any{"sessionTimeoutMinutes": 15, "port": 3456}}, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("patch port+timeout = %d %s", res.StatusCode, text)
	}
	if got := a.e.srv.auth.Policy().IdleTimeout; got != 15*time.Minute {
		t.Fatalf("idle timeout = %v, want 15m", got)
	}
	// Effective port remains the listening port until restart; restartPending marks the need.
	if got := a.e.srv.effectiveView()["port"].(int); got != 3000 {
		t.Fatalf("effective port = %d, want 3000", got)
	}
	if got := a.e.srv.effectiveView()["portRestartPending"].(int); got != 3456 {
		t.Fatalf("restartPending = %d, want 3456", got)
	}
	// Port is persisted for next start.
	a.e.srv.sys.mu.RLock()
	savedPort := a.e.srv.sys.rt.settings.General.Port
	a.e.srv.sys.mu.RUnlock()
	if savedPort != 3456 {
		t.Fatalf("saved port = %d", savedPort)
	}
	// Restart request with restart:true pushes to RestartCh.
	res, data, text := a.raw("PATCH", "/api/settings/center", map[string]any{"general": map[string]any{"port": 3457}, "restart": true}, hdr)
	if res.StatusCode != 200 || data["restartRequested"] != true {
		t.Fatalf("restart patch = %d %s", res.StatusCode, text)
	}
	select {
	case p := <-a.e.srv.RestartCh():
		if p != 3457 {
			t.Fatalf("restart channel port = %d, want 3457", p)
		}
	case <-time.After(time.Second):
		t.Fatal("no restart request received on RestartCh")
	}
}

func TestSettingsCenterServerTimeAndTimezone(t *testing.T) {
	a := newAuthEnv(t, false)
	r := a.doJSON("GET", "/api/settings/center/time", nil, nil)
	if r.Status != 200 || r.Body["serverTime"] == nil || r.Body["timezone"] == nil {
		t.Fatalf("GET time = %d %s", r.Status, r.Text)
	}
	// Sync with invalid tz → 400.
	r = a.doJSON("POST", "/api/settings/center/time/sync", map[string]any{"timezone": "bad tz!"}, nil)
	if r.Status != 400 {
		t.Fatalf("invalid tz sync = %d", r.Status)
	}
	// Valid tz sync returns 200 with ok bool and Chinese message (may fail without privileges).
	r = a.doJSON("POST", "/api/settings/center/time/sync", map[string]any{"timezone": "Asia/Shanghai"}, nil)
	if r.Status != 200 || r.Body["message"] == nil {
		t.Fatalf("sync = %d %s", r.Status, r.Text)
	}
}

func TestSettingsCenterBackupsAndUpload(t *testing.T) {
	a := newAuthEnv(t, false)
	e := &testEnv{t: t, srv: a.e.srv, ts: a.ts, db: a.e.db, dir: a.e.dir, client: a.e.client}
	// Create backup.
	r := e.do("POST", "/api/system/backups", map[string]any{})
	e.mustStatus(r, 201, "create backup")
	backup := r.Body["backup"].(map[string]any)
	name := backup["name"].(string)
	// Upload a copy as a .db.
	_, dbPath, _ := func() (string, string, error) { return name, filepath.Join(a.e.db.DataDir, "backups", name), nil }()
	data, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatalf("read backup: %v", err)
	}
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	fw, _ := mw.CreateFormFile("file", "uploaded-copy.db")
	_, _ = fw.Write(data)
	_ = mw.Close()
	req, _ := http.NewRequest("POST", a.ts.URL+"/api/settings/center/backup/upload", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	res, err := a.ts.Client().Do(req)
	if err != nil {
		t.Fatalf("upload: %v", err)
	}
	raw, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 201 {
		t.Fatalf("upload backup = %d %s", res.StatusCode, string(raw))
	}
	// Invalid SQLite rejected.
	req2, _ := http.NewRequest("POST", a.ts.URL+"/api/settings/center/backup/upload", strings.NewReader("not a database"))
	req2.Header.Set("X-Backup-Name", "fake.db")
	res2, _ := a.ts.Client().Do(req2)
	res2.Body.Close()
	if res2.StatusCode != 400 {
		t.Fatalf("fake db upload = %d", res2.StatusCode)
	}
	// tar.gz rejected with hint.
	req3, _ := http.NewRequest("POST", a.ts.URL+"/api/settings/center/backup/upload", strings.NewReader("x"))
	req3.Header.Set("X-Backup-Name", "pack.tar.gz")
	res3, _ := a.ts.Client().Do(req3)
	raw3, _ := io.ReadAll(res3.Body)
	res3.Body.Close()
	if res3.StatusCode != 400 || !strings.Contains(string(raw3), "tar.gz") {
		t.Fatalf("tar.gz upload = %d %s", res3.StatusCode, string(raw3))
	}
	// List contains both backups.
	r = e.do("GET", "/api/system/backups", nil)
	e.mustStatus(r, 200, "list backups")
	list := r.Body["backups"].([]any)
	if len(list) < 2 {
		t.Fatalf("backups count = %d, want >= 2", len(list))
	}
	// Custom backup dir setting takes effect.
	customDir := filepath.Join(t.TempDir(), "custom-backups")
	r = e.do("PATCH", "/api/settings/center", map[string]any{"backup": map[string]any{"dir": customDir}})
	e.mustStatus(r, 200, "set backup dir")
	r = e.do("POST", "/api/system/backups", map[string]any{})
	e.mustStatus(r, 201, "backup into custom dir")
	entries, err := os.ReadDir(customDir)
	if err != nil || len(entries) == 0 {
		t.Fatalf("custom backup dir empty: %v", err)
	}
	// Restore uploaded backup via settings endpoint (confirm required).
	r = e.do("POST", "/api/settings/center/backup/restore", map[string]any{"backup": "uploaded-copy.db"})
	if r.Status != 400 {
		t.Fatalf("restore without confirm = %d", r.Status)
	}
}

func TestSettingsCenterAlertTasksAndWebhook(t *testing.T) {
	// Local webhook receiver.
	var gotBody map[string]any
	var gotSecret string
	hookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotSecret = r.Header.Get("X-Nebula-Secret")
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		w.WriteHeader(200)
	}))
	defer hookSrv.Close()

	a := newAuthEnv(t, false)
	e := &testEnv{t: t, srv: a.e.srv, ts: a.ts, db: a.e.db, dir: a.e.dir, client: a.e.client}
	// Configure webhook + secret.
	r := e.do("PATCH", "/api/settings/center", map[string]any{
		"alerts":        map[string]any{"webhookUrl": hookSrv.URL + "/hook"},
		"webhookSecret": "s3cret",
	})
	e.mustStatus(r, 200, "set webhook")
	if strings.Contains(r.Text, "s3cret") {
		t.Fatal("webhook secret leaked")
	}
	// Test webhook.
	r = e.do("POST", "/api/settings/center/alerts/test", map[string]any{})
	e.mustStatus(r, 200, "test webhook")
	if r.Body["ok"] != true {
		t.Fatalf("test webhook = %s", r.Text)
	}
	if gotSecret != "s3cret" || gotBody["title"] == nil {
		t.Fatalf("webhook payload/secret unexpected: secret=%q body=%v", gotSecret, gotBody)
	}
	// Create alert task (missing events → 400).
	r = e.do("POST", "/api/settings/center/alerts/tasks", map[string]any{"title": "t", "methods": []string{"inbox"}, "events": []string{}})
	if r.Status != 400 {
		t.Fatalf("invalid task = %d", r.Status)
	}
	r = e.do("POST", "/api/settings/center/alerts/tasks", map[string]any{
		"title": "登录失败告警", "methods": []string{"inbox", "webhook"}, "events": []string{"login_failed", "config_change"},
	})
	e.mustStatus(r, 201, "create alert task")
	task := r.Body["task"].(map[string]any)
	taskID := task["id"].(string)
	if task["enabled"] != true {
		t.Fatalf("task enabled = %v", task["enabled"])
	}
	// List + filter fields.
	r = e.do("GET", "/api/settings/center/alerts/tasks", nil)
	e.mustStatus(r, 200, "list tasks")
	if len(r.Body["tasks"].([]any)) != 1 {
		t.Fatalf("tasks = %s", r.Text)
	}
	// Test task → alert log + webhook delivered.
	gotBody = nil
	r = e.do("POST", "/api/settings/center/alerts/tasks/"+taskID+"/test", map[string]any{})
	e.mustStatus(r, 200, "test task")
	if gotBody == nil {
		t.Fatal("task test did not call webhook")
	}
	r = e.do("GET", "/api/settings/center/alerts/logs", nil)
	e.mustStatus(r, 200, "list logs")
	logs := r.Body["logs"].([]any)
	if len(logs) < 2 {
		t.Fatalf("alert logs = %d, want >= 2", len(logs))
	}
	// Trigger login failure → task event fires and logs.
	res, _, _ := a.raw("POST", "/api/auth/login", map[string]any{"username": "admin", "password": "bad"}, nil)
	if res.StatusCode != 400 && res.StatusCode != 401 {
		// auth disabled login returns 200 in disabled mode
		_ = res
	}
	// Auth disabled → /api/auth/login returns ok without firing login_failed; trigger config_change via settings patch.
	r = e.do("PATCH", "/api/settings/center/ui", map[string]any{"theme": "auto"})
	e.mustStatus(r, 200, "ui patch")
	r = e.do("GET", "/api/settings/center/alerts/logs", nil)
	if n := len(r.Body["logs"].([]any)); n <= len(logs) {
		t.Fatalf("config_change did not add alert logs: before=%d after=%d", len(logs), n)
	}
	// Toggle task off → events no longer trigger for it.
	r = e.do("POST", "/api/settings/center/alerts/tasks/"+taskID+"/toggle", map[string]any{})
	e.mustStatus(r, 200, "toggle task")
	if r.Body["task"].(map[string]any)["enabled"] != false {
		t.Fatalf("toggle did not disable: %s", r.Text)
	}
	// Update task.
	r = e.do("PATCH", "/api/settings/center/alerts/tasks/"+taskID, map[string]any{"title": "新标题", "events": []string{"audit_clear"}})
	e.mustStatus(r, 200, "update task")
	if r.Body["task"].(map[string]any)["title"] != "新标题" {
		t.Fatalf("update title failed: %s", r.Text)
	}
	// Batch enable + delete.
	r = e.do("POST", "/api/settings/center/alerts/tasks/batch", map[string]any{"ids": []string{taskID}, "action": "enable"})
	e.mustStatus(r, 200, "batch enable")
	if r.Body["affected"].(float64) != 1 {
		t.Fatalf("batch affected = %v", r.Body["affected"])
	}
	r = e.do("POST", "/api/settings/center/alerts/tasks/batch", map[string]any{"ids": []string{taskID}, "action": "delete"})
	e.mustStatus(r, 200, "batch delete")
	r = e.do("DELETE", "/api/settings/center/alerts/tasks/"+taskID, nil)
	if r.Status != 404 {
		t.Fatalf("delete missing task = %d", r.Status)
	}
	// Clear logs.
	r = e.do("DELETE", "/api/settings/center/alerts/logs", nil)
	e.mustStatus(r, 200, "clear logs")
	r = e.do("GET", "/api/settings/center/alerts/logs", nil)
	if len(r.Body["logs"].([]any)) != 0 {
		t.Fatalf("logs after clear = %d", len(r.Body["logs"].([]any)))
	}
}

func TestSettingsCenterTempAccessTokens(t *testing.T) {
	a := newAuthEnv(t, true)
	hdr, _, _ := a.login()
	hdr["X-Requested-With"] = "XMLHttpRequest"
	// Invalid params.
	res, _, _ := a.raw("POST", "/api/auth/temp-tokens", map[string]any{"name": "x", "expiresInMinutes": 0, "maxUses": 1}, hdr)
	_ = res
	res, _, _ = a.raw("POST", "/api/auth/temp-tokens", map[string]any{"name": "x", "expiresInMinutes": -5, "maxUses": 1}, hdr)
	if res.StatusCode != 400 {
		t.Fatalf("invalid temp token params = %d", res.StatusCode)
	}
	res, data, text := a.raw("POST", "/api/auth/temp-tokens", map[string]any{"name": "临时", "expiresInMinutes": 10, "maxUses": 1}, hdr)
	if res.StatusCode != 201 {
		t.Fatalf("create temp token = %d %s", res.StatusCode, text)
	}
	rawTok := data["token"].(string)
	item := data["item"].(map[string]any)
	id := item["id"].(string)
	if !strings.HasPrefix(rawTok, "tmp_") {
		t.Fatalf("temp token prefix = %q", rawTok)
	}
	_ = id
	// Redeem without session → issues cookie + session works.
	res, data, text = a.raw("POST", "/api/auth/temp/redeem", map[string]any{"token": rawTok}, nil)
	if res.StatusCode != 200 || data["temp"] != true {
		t.Fatalf("redeem temp = %d %s", res.StatusCode, text)
	}
	tempHdr := cookieHeader(res.Cookies())
	tempHdr["X-Requested-With"] = "XMLHttpRequest"
	res, _, _ = a.raw("GET", "/api/hosts", nil, tempHdr)
	if res.StatusCode != 200 {
		t.Fatalf("temp session /api/hosts = %d", res.StatusCode)
	}
	// Second redeem exceeds maxUses → 401.
	res, _, _ = a.raw("POST", "/api/auth/temp/redeem", map[string]any{"token": rawTok}, nil)
	if res.StatusCode != 401 {
		t.Fatalf("redeem used temp = %d", res.StatusCode)
	}
	// GET link form.
	res, data, text = a.raw("POST", "/api/auth/temp-tokens", map[string]any{"name": "专用", "expiresInMinutes": 10, "maxUses": 2}, hdr)
	if res.StatusCode != 201 {
		t.Fatalf("create temp token 2 = %d", res.StatusCode)
	}
	raw2 := data["token"].(string)
	res, _, text = a.raw("GET", "/api/auth/temp/"+raw2, map[string]any{"Accept": "application/json"}, nil)
	if res.StatusCode != 200 {
		t.Fatalf("GET temp redeem = %d %s", res.StatusCode, text)
	}
	// List + revoke.
	res, data, _ = a.raw("GET", "/api/auth/temp-tokens", nil, hdr)
	toks := data["tokens"].([]any)
	if len(toks) < 2 {
		t.Fatalf("temp token list = %d", len(toks))
	}
	id = toks[0].(map[string]any)["id"].(string)
	res, _, _ = a.raw("DELETE", "/api/auth/temp-tokens/"+id, nil, hdr)
	if res.StatusCode != 200 {
		t.Fatalf("revoke temp = %d", res.StatusCode)
	}
	if a.e.srv.auth.TempTokenByID(id) != nil {
		t.Fatal("temp token not removed")
	}
}

func TestSettingsCenterUIAppearanceSettings(t *testing.T) {
	a := newAuthEnv(t, false)
	e := &testEnv{t: t, srv: a.e.srv, ts: a.ts, db: a.e.db, dir: a.e.dir, client: a.e.client}
	logo := "data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString([]byte(`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>`))
	fav := "data:image/png;base64," + base64.StdEncoding.EncodeToString([]byte("\x89PNG\r\n\x1a\n"))
	r := e.do("PATCH", "/api/settings/center/ui", map[string]any{
		"theme": "auto", "accent": "custom", "accentCustom": "#ff8800",
		"logo": logo, "favicon": fav, "sidebarEnabled": true, "sidebarScheme": "emerald",
	})
	e.mustStatus(r, 200, "patch ui appearance")
	pub := e.do("GET", "/api/settings/center/public", nil)
	e.mustStatus(pub, 200, "public")
	ui := pub.Body["settings"].(map[string]any)["ui"].(map[string]any)
	if ui["theme"] != "auto" || ui["accent"] != "custom" || ui["accentCustom"] != "#ff8800" || ui["logo"] != logo || ui["favicon"] != fav || ui["sidebarScheme"] != "emerald" {
		t.Fatalf("public ui = %v", ui)
	}
	// Clear logo/favicon.
	r = e.do("PATCH", "/api/settings/center/ui", map[string]any{"logo": "", "favicon": ""})
	e.mustStatus(r, 200, "clear logo")
	// Oversized logo rejected.
	big := "data:image/png;base64," + base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("a"), 300<<10))
	r = e.do("PATCH", "/api/settings/center/ui", map[string]any{"logo": big})
	if r.Status != 400 {
		t.Fatalf("oversized logo = %d", r.Status)
	}
}

func TestSettingsCenterExistingSettingsUICompat(t *testing.T) {
	e := newTestEnv(t, false)
	r := e.do("PATCH", "/api/settings", map[string]any{"ui": map[string]any{"lastView": "settings"}})
	e.mustStatus(r, 200, "legacy settings.ui patch")
	r = e.do("GET", "/api/settings", nil)
	e.mustStatus(r, 200, "legacy settings get")
	ui := r.Body["settings"].(map[string]any)["ui"].(map[string]any)
	if ui["lastView"] != "settings" {
		t.Fatalf("legacy ui lastView = %v", ui["lastView"])
	}
	// Center settings are stored separately and do not disturb settings.ui.
	r = e.do("PATCH", "/api/settings/center/ui", map[string]any{"theme": "light"})
	e.mustStatus(r, 200, "center ui patch")
	r = e.do("GET", "/api/settings", nil)
	ui = r.Body["settings"].(map[string]any)["ui"].(map[string]any)
	if ui["lastView"] != "settings" || ui["theme"] != nil {
		t.Fatalf("settings.ui polluted: %v", ui)
	}
}

func parseIPOrNil(s string) net.IP { return net.ParseIP(s) }

var _ = fmt.Sprintf
