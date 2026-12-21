package api

import (
	"errors"
	"fmt"
	"net/http"
	"strings"
)

// Content-Security-Policy for the host SPA. Inline style attributes are used
// throughout the React UI and xterm.js, so style-src must allow 'unsafe-inline';
// scripts are external Vite bundles (/assets/*) so script-src stays 'self'.
const (
	hostCSP = "default-src 'self'; " +
		"script-src 'self'; " +
		"style-src 'self' 'unsafe-inline'; " +
		"img-src 'self' data: blob:; " +
		"font-src 'self' data:; " +
		"connect-src 'self' ws: wss:; " +
		"frame-src 'self'; " +
		"frame-ancestors 'self'; " +
		"base-uri 'self'; " +
		"form-action 'self'; " +
		"object-src 'none'"

	// Plugin iframe documents are sandboxed and authored independently; they may
	// ship inline <style>/<script>. The host page keeps the strict policy.
	pluginCSP = "default-src 'self' 'unsafe-inline' data: blob:; " +
		"script-src 'self' 'unsafe-inline'; " +
		"style-src 'self' 'unsafe-inline'; " +
		"img-src 'self' data: blob:; " +
		"font-src 'self' data:; " +
		"connect-src 'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:*; " +
		"frame-ancestors 'self'; " +
		"base-uri 'self'; " +
		"form-action 'self'; " +
		"object-src 'none'"

	permissionsPolicy = "camera=(), microphone=(), geolocation=(), payment=(), usb=()"

	// maxAPIBodyBytes caps /api/* request bodies (file uploads / plugin installs
	// enforce their own, smaller limits as well).
	maxAPIBodyBytes = 64 << 20
)

// setSecurityHeaders applies the baseline hardening headers to every response.
func setSecurityHeaders(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "same-origin")
	h.Set("X-Frame-Options", "SAMEORIGIN")
	h.Set("Permissions-Policy", permissionsPolicy)
	// same-origin-allow-popups keeps COOP isolation while letting sandboxed
	// plugin iframes (allow-popups) open windows that retain a handle.
	h.Set("Cross-Origin-Opener-Policy", "same-origin-allow-popups")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Content-Security-Policy", hostCSP)
	if isHTTPSRequest(r) {
		h.Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
	}
}

// isHTTPSRequest reports whether the client reached us over HTTPS (directly or
// via a TLS-terminating reverse proxy).
func isHTTPSRequest(r *http.Request) bool {
	if r == nil {
		return false
	}
	if r.TLS != nil {
		return true
	}
	proto := strings.ToLower(strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-Proto"), ",")[0]))
	return proto == "https"
}

// isPluginAssetRequest reports whether path targets a plugin's static assets
// under /api/plugins/{id}/assets... (served inside a sandboxed iframe).
func isPluginAssetRequest(path string) bool {
	if !strings.HasPrefix(path, "/api/plugins/") {
		return false
	}
	rest := strings.TrimPrefix(path, "/api/plugins/")
	i := strings.Index(rest, "/assets")
	if i <= 0 {
		return false
	}
	return rest[i:] == "/assets" || strings.HasPrefix(rest[i:], "/assets/")
}

// applyBodyLimit wraps the request body with http.MaxBytesReader for /api/*
// requests so oversized payloads cannot exhaust memory.
func applyBodyLimit(w http.ResponseWriter, r *http.Request) {
	if r == nil || r.Body == nil || !strings.HasPrefix(r.URL.Path, "/api/") {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxAPIBodyBytes)
}

var errBodyTooLarge = errors.New("请求体过大")

// apiJSONWriter converts ServeMux's plain-text 405 responses for /api/* into
// JSON {"error":"不支持的请求方法"} while preserving the Allow header.
type apiJSONWriter struct {
	http.ResponseWriter
	isAPI       bool
	intercepted bool
}

func (w *apiJSONWriter) WriteHeader(code int) {
	if code == http.StatusMethodNotAllowed && w.isAPI {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.ResponseWriter.WriteHeader(code)
		_, _ = w.ResponseWriter.Write([]byte("{\"error\":\"不支持的请求方法\"}\n"))
		w.intercepted = true
		return
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *apiJSONWriter) Write(p []byte) (int, error) {
	if w.intercepted {
		return len(p), nil
	}
	return w.ResponseWriter.Write(p)
}

// Flush forwards http.Flusher so streaming handlers (NDJSON install logs,
// SSE, zip downloads) still flush through the wrapper.
func (w *apiJSONWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// Unwrap exposes the underlying writer (http.ResponseController support).
func (w *apiJSONWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// isBodyTooLarge reports whether err was produced by http.MaxBytesReader and
// returns the Chinese error message to show to the client.
func isBodyTooLarge(err error) (string, bool) {
	if err == nil {
		return "", false
	}
	if errors.Is(err, errBodyTooLarge) {
		return errBodyTooLarge.Error(), true
	}
	var mbe *http.MaxBytesError
	if errors.As(err, &mbe) {
		return fmt.Sprintf("请求体过大（上限 %d MB）", maxAPIBodyBytes>>20), true
	}
	if strings.Contains(err.Error(), "http: request body too large") {
		return fmt.Sprintf("请求体过大（上限 %d MB）", maxAPIBodyBytes>>20), true
	}
	return "", false
}
