package api

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/nebula-console/nebula/internal/store"
)

func TestSecurityHeadersOnHTMLAndAPI(t *testing.T) {
	env := newTestEnv(t, true)

	// SPA HTML gets the full header set.
	res, err := env.client.Get(env.ts.URL + "/")
	if err != nil {
		t.Fatalf("GET /: %v", err)
	}
	defer res.Body.Close()
	h := res.Header
	csp := h.Get("Content-Security-Policy")
	for _, want := range []string{
		"default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
		"img-src 'self' data: blob:", "font-src 'self' data:", "connect-src 'self' ws: wss:",
		"frame-src 'self'", "frame-ancestors 'self'", "base-uri 'self'", "form-action 'self'", "object-src 'none'",
	} {
		if !strings.Contains(csp, want) {
			t.Errorf("CSP missing %q: %s", want, csp)
		}
	}
	if strings.Contains(csp, "unsafe-eval") {
		t.Errorf("CSP must not allow unsafe-eval: %s", csp)
	}
	checks := map[string]string{
		"X-Content-Type-Options":       "nosniff",
		"Referrer-Policy":              "same-origin",
		"X-Frame-Options":              "SAMEORIGIN",
		"Permissions-Policy":           "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
		"Cross-Origin-Opener-Policy":   "same-origin-allow-popups",
		"Cross-Origin-Resource-Policy": "same-origin",
	}
	for k, want := range checks {
		if got := h.Get(k); got != want {
			t.Errorf("%s = %q, want %q", k, got, want)
		}
	}
	if h.Get("Strict-Transport-Security") != "" {
		t.Errorf("HSTS must not be set on plain HTTP requests")
	}
	if h.Get("Server") != "" {
		t.Errorf("Server header should not be set: %q", h.Get("Server"))
	}

	// API response also carries the security headers and no-store.
	apiRes := env.do("GET", "/api/health", nil)
	if apiRes.Header.Get("Content-Security-Policy") == "" {
		t.Error("API response missing CSP")
	}
	if apiRes.Header.Get("Permissions-Policy") == "" {
		t.Error("API response missing Permissions-Policy")
	}
	if apiRes.Header.Get("Cross-Origin-Opener-Policy") != "same-origin-allow-popups" {
		t.Errorf("API COOP = %q", apiRes.Header.Get("Cross-Origin-Opener-Policy"))
	}
	if !strings.Contains(apiRes.Header.Get("Cache-Control"), "no-store") {
		t.Errorf("API Cache-Control = %q", apiRes.Header.Get("Cache-Control"))
	}
}

func TestHSTSWhenHTTPSForwarded(t *testing.T) {
	env := newTestEnv(t, true)
	req, _ := http.NewRequest("GET", env.ts.URL+"/api/health", nil)
	req.Header.Set("X-Forwarded-Proto", "https")
	res, err := env.client.Do(req)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	res.Body.Close()
	if got := res.Header.Get("Strict-Transport-Security"); got != "max-age=31536000; includeSubDomains" {
		t.Fatalf("HSTS = %q", got)
	}
	// Comma-separated proxy chain with https first also counts.
	req2, _ := http.NewRequest("GET", env.ts.URL+"/", nil)
	req2.Header.Set("X-Forwarded-Proto", "https, http")
	res2, err := env.client.Do(req2)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	res2.Body.Close()
	if res2.Header.Get("Strict-Transport-Security") == "" {
		t.Fatal("HSTS missing for multi-value X-Forwarded-Proto")
	}
}

func TestMethodNotAllowedIsJSONForAPI(t *testing.T) {
	env := newTestEnv(t, true)
	// Unsupported methods on API paths must never return plain-text error pages.
	for _, tc := range []struct{ method, path string }{
		{"PUT", "/api/hosts/whatever/hostkey/trust"},
		{"POST", "/api/health"},
		{"DELETE", "/api/health"},
	} {
		r := env.do(tc.method, tc.path, map[string]any{})
		if r.Status != 405 && r.Status != 404 {
			t.Fatalf("%s %s status = %d body=%s", tc.method, tc.path, r.Status, r.Text)
		}
		if !strings.Contains(r.Header.Get("Content-Type"), "application/json") {
			t.Fatalf("%s %s content-type = %q", tc.method, tc.path, r.Header.Get("Content-Type"))
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(r.Text), &m); err != nil || m["error"] == nil {
			t.Fatalf("%s %s body not JSON error: %s", tc.method, tc.path, r.Text)
		}
	}
	r := env.do("PUT", "/api/hosts/whatever/hostkey/trust", map[string]any{})
	if r.Status != 405 && r.Status != 404 {
		t.Fatalf("status = %d body=%s", r.Status, r.Text)
	}
	if !strings.Contains(r.Header.Get("Content-Type"), "application/json") {
		t.Fatalf("content-type = %q", r.Header.Get("Content-Type"))
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(r.Text), &m); err != nil || m["error"] == nil {
		t.Fatalf("405 body not JSON error: %s", r.Text)
	}
}

func TestOversizedAPIBodyRejected(t *testing.T) {
	env := newTestEnv(t, false)
	// 65MB body to /api/hosts exceeds the 64MB global API limit.
	huge := bytes.NewReader(bytes.Repeat([]byte("a"), maxAPIBodyBytes+1024))
	req, err := http.NewRequest("POST", env.ts.URL+"/api/hosts", huge)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := env.client.Do(req)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	if res.StatusCode != 400 && res.StatusCode != 413 {
		t.Fatalf("status = %d body=%s", res.StatusCode, string(body[:min(len(body), 200)]))
	}
	if !strings.Contains(string(body), "请求体过大") {
		t.Fatalf("expected Chinese body-too-large error, got %s", string(body[:min(len(body), 200)]))
	}
	// Server still responsive afterwards.
	if health := env.do("GET", "/api/health", nil); health.Status != 200 {
		t.Fatalf("server unhealthy after oversized body: %d", health.Status)
	}
}

func TestAuditRedaction(t *testing.T) {
	meta := map[string]any{
		"password":        "SuperSecret123",
		"nested":          map[string]any{"privateKey": "-----BEGIN OPENSSH PRIVATE KEY-----abc-----END OPENSSH PRIVATE KEY-----", "ok": "visible"},
		"secretAccessKey": "wJalrXUtnFEMI/K7MDENG",
		"passphrase":      "hunter2",
		"token":           "tok_abc123",
		"apiToken":        "xyz",
		"accessKeyId":     "AKIDEXAMPLE123",
		"host":            "10.0.0.1",
		"list":            []any{map[string]any{"secret": "hidden"}, "plain"},
	}
	red := store.RedactAuditMeta(meta)
	for _, k := range []string{"password", "secretAccessKey", "passphrase", "token", "apiToken"} {
		if red[k] != "***" {
			t.Errorf("meta[%s] = %v, want ***", k, red[k])
		}
	}
	if red["host"] != "10.0.0.1" || red["accessKeyId"] != "AKIDEXAMPLE123" {
		t.Errorf("non-secret fields altered: %v / %v", red["host"], red["accessKeyId"])
	}
	nested := red["nested"].(map[string]any)
	if nested["privateKey"] != "***" || nested["ok"] != "visible" {
		t.Errorf("nested = %v", nested)
	}
	if meta["password"] != "SuperSecret123" {
		t.Error("RedactAuditMeta must not mutate the input map")
	}

	// Message redaction: PEM block + inline secrets.
	msg := store.RedactAuditText("创建主机 pass=MyPass123 -----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY----- AKIAIOSFODNN7EXAMPLE")
	if strings.Contains(msg, "MyPass123") || strings.Contains(msg, "PRIVATE KEY-----\nAAAA") || strings.Contains(msg, "AKIAIOSFODNN7EXAMPLE") {
		t.Errorf("message not redacted: %s", msg)
	}
	if !strings.Contains(msg, "pass=***") {
		t.Errorf("inline password not masked: %s", msg)
	}

	// End-to-end: POST /api/audit with secret meta stores redacted values.
	env := newTestEnv(t, false)
	r := env.do("POST", "/api/audit", map[string]any{
		"type": "host", "message": "测试事件 password=TopSecret passphrase=xyz",
		"meta": map[string]any{"password": "TopSecret", "secretAccessKey": "SECRETKEY", "host": "h1"},
	})
	env.mustStatus(r, 201, "create audit")
	if strings.Contains(r.Text, "TopSecret") || strings.Contains(r.Text, "SECRETKEY") || strings.Contains(r.Text, "passphrase=xyz") {
		t.Fatalf("audit response leaked secret: %s", r.Text)
	}
	// Error-path audit from storage create with secret-like values never appears in audit.
	sc := env.do("POST", "/api/storage/connections", map[string]any{
		"name": "审计对象存储", "provider": "custom", "endpoint": "https://minio.local",
		"accessKeyId": "AKID123", "secretAccessKey": "VerySecretAccessKey999", "bucket": "b1",
	})
	if sc.Status != 201 && sc.Status != 200 {
		t.Fatalf("storage create status=%d %s", sc.Status, sc.Text)
	}
	list := env.do("GET", "/api/audit?limit=100", nil)
	if strings.Contains(list.Text, "VerySecretAccessKey999") {
		t.Fatalf("audit leaked secretAccessKey: %s", list.Text)
	}
	// Host create (with password) response + audit never contain the password.
	hc := env.do("POST", "/api/hosts", map[string]any{
		"name": "审计主机", "host": "10.9.9.9", "port": 22, "username": "root",
		"authType": "password", "password": "HostPassw0rd!",
	})
	env.mustStatus(hc, 201, "create host")
	if strings.Contains(hc.Text, "HostPassw0rd!") {
		t.Fatalf("host create leaked password: %s", hc.Text)
	}
	list = env.do("GET", "/api/audit?limit=100", nil)
	if strings.Contains(list.Text, "HostPassw0rd!") || strings.Contains(list.Text, "enc:v1:") {
		t.Fatalf("audit leaked host password/cipher: %s", list.Text)
	}
}

func TestPluginAssetRequestDetection(t *testing.T) {
	yes := []string{"/api/plugins/hello/assets", "/api/plugins/hello/assets/ui/index.html", "/api/plugins/my-plugin/assets/app.js"}
	no := []string{"/api/plugins", "/api/plugins/hello", "/api/plugins/hello/api/status", "/api/plugins/assets", "/api/hosts/assets/x", "/", "/api/plugins//assets/x"}
	for _, p := range yes {
		if !isPluginAssetRequest(p) {
			t.Errorf("isPluginAssetRequest(%q) = false, want true", p)
		}
	}
	for _, p := range no {
		if isPluginAssetRequest(p) {
			t.Errorf("isPluginAssetRequest(%q) = true, want false", p)
		}
	}
}

func TestPluginCSPIsRelaxedOnlyForPluginDocuments(t *testing.T) {
	if !strings.Contains(pluginCSP, "script-src 'self' 'unsafe-inline'") {
		t.Fatalf("plugin CSP should allow inline scripts in sandboxed iframe docs: %s", pluginCSP)
	}
	if !strings.Contains(pluginCSP, "frame-ancestors 'self'") {
		t.Fatalf("plugin CSP missing frame-ancestors: %s", pluginCSP)
	}
	if strings.Contains(hostCSP, "script-src 'self' 'unsafe-inline'") {
		t.Fatalf("host CSP must not allow inline scripts: %s", hostCSP)
	}
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
