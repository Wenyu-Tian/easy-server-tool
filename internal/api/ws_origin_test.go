package api

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/nebula-console/nebula/internal/auth"
)

func TestWSOrigin(t *testing.T) {
	cases := []struct {
		name      string
		host      string
		origin    string
		fwdHost   string
		wantAllow bool
	}{
		{name: "no origin (CLI/test client)", host: "127.0.0.1:8080", origin: "", wantAllow: true},
		{name: "same origin", host: "127.0.0.1:8080", origin: "http://127.0.0.1:8080", wantAllow: true},
		{name: "same origin case-insensitive", host: "Example.COM:8080", origin: "https://example.com:8080", wantAllow: true},
		{name: "cross origin", host: "127.0.0.1:8080", origin: "http://evil.example", wantAllow: false},
		{name: "port mismatch", host: "127.0.0.1:8080", origin: "http://127.0.0.1:9999", wantAllow: false},
		{name: "null origin", host: "127.0.0.1:8080", origin: "null", wantAllow: false},
		{name: "malformed origin", host: "127.0.0.1:8080", origin: "://bad", wantAllow: false},
		{name: "forwarded host matches", host: "127.0.0.1:8080", fwdHost: "console.example.com", origin: "https://console.example.com", wantAllow: true},
		{name: "forwarded host chain first entry", host: "127.0.0.1:8080", fwdHost: "console.example.com, internal:8080", origin: "https://console.example.com", wantAllow: true},
		{name: "forwarded host mismatch", host: "127.0.0.1:8080", fwdHost: "console.example.com", origin: "https://evil.example", wantAllow: false},
		{name: "forwarded host ignores original host", host: "127.0.0.1:8080", fwdHost: "console.example.com", origin: "http://127.0.0.1:8080", wantAllow: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "http://"+tc.host+"/ws/terminal", nil)
			r.Host = tc.host
			if tc.origin != "" {
				r.Header.Set("Origin", tc.origin)
			}
			if tc.fwdHost != "" {
				r.Header.Set("X-Forwarded-Host", tc.fwdHost)
			}
			if got := pluginWSOriginAllowed(r); got != tc.wantAllow {
				t.Errorf("pluginWSOriginAllowed = %v, want %v", got, tc.wantAllow)
			}
		})
	}
}

func TestPluginProxyUserID(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/api/plugins/x/api", nil)
	if got := pluginProxyUserID(req); got != "local" {
		t.Errorf("no auth context = %q, want local", got)
	}
	if got := pluginProxyUserID(nil); got != "local" {
		t.Errorf("nil request = %q, want local", got)
	}
	withCtx := func(ctx *authContext) *http.Request {
		return req.WithContext(context.WithValue(req.Context(), authCtxKey{}, ctx))
	}
	if got := pluginProxyUserID(withCtx(&authContext{})); got != "local" {
		t.Errorf("empty auth context = %q, want local", got)
	}
	if got := pluginProxyUserID(withCtx(&authContext{session: &auth.Session{ID: "sess_1"}})); got != auth.DefaultUser {
		t.Errorf("session user = %q, want %q", got, auth.DefaultUser)
	}
	if got := pluginProxyUserID(withCtx(&authContext{token: &auth.APIToken{ID: "tok_1", Name: "ci-bot"}})); got != "ci-bot" {
		t.Errorf("token name = %q, want ci-bot", got)
	}
	if got := pluginProxyUserID(withCtx(&authContext{token: &auth.APIToken{ID: "tok_2"}})); got != "tok_2" {
		t.Errorf("token id fallback = %q, want tok_2", got)
	}
	if got := pluginProxyUserID(withCtx(&authContext{token: &auth.APIToken{ID: "tok_3", Name: "bad\r\nInjected: 1"}})); got != "badInjected: 1" {
		t.Errorf("control chars should be stripped from token name, got %q", got)
	}
	if got := pluginProxyUserID(withCtx(&authContext{token: &auth.APIToken{ID: "tok_4", Name: " \r\n "}})); got != "tok_4" {
		t.Errorf("blank token name should fall back to id, got %q", got)
	}
}
