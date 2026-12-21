package obs

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"os"
	"strings"
	"time"
)

// EnvMetricsToken is an optional bearer token required for GET /metrics.
const EnvMetricsToken = "METRICS_TOKEN"

// EnvMetricsDisabled disables GET /metrics when set to "1"/"true".
const EnvMetricsDisabled = "METRICS_DISABLED"

// logHTTPMode returns off | all | api (default api).
func logHTTPMode() string {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(EnvLogHTTP)))
	switch v {
	case "off", "0", "false", "none":
		return "off"
	case "all":
		return "all"
	case "api", "":
		return "api"
	default:
		return "api"
	}
}

func newRequestID() string {
	b := make([]byte, 4)
	if _, err := rand.Read(b); err != nil {
		return "00000000"
	}
	return hex.EncodeToString(b)
}

// statusRecorder wraps ResponseWriter to capture status and byte count while
// preserving Flusher/Hijacker/ReaderFrom for streaming and WebSocket upgrades.
type statusRecorder struct {
	http.ResponseWriter
	status      int
	bytes       int64
	wroteHeader bool
	hijacked    bool
}

func (r *statusRecorder) WriteHeader(code int) {
	if !r.wroteHeader {
		r.status = code
		r.wroteHeader = true
	}
	r.ResponseWriter.WriteHeader(code)
}

func (r *statusRecorder) Write(p []byte) (int, error) {
	if !r.wroteHeader {
		r.status = 200
		r.wroteHeader = true
	}
	n, err := r.ResponseWriter.Write(p)
	r.bytes += int64(n)
	return n, err
}

func (r *statusRecorder) Flush() {
	if f, ok := r.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (r *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h, ok := r.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("response writer does not support hijacking")
	}
	c, rw, err := h.Hijack()
	if err == nil {
		r.hijacked = true
		if !r.wroteHeader {
			r.status = http.StatusSwitchingProtocols
			r.wroteHeader = true
		}
	}
	return c, rw, err
}

func (r *statusRecorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }

// Middleware adds X-Request-Id, records Prometheus metrics and emits structured
// HTTP access logs according to LOG_HTTP.
func Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		reqID := strings.TrimSpace(r.Header.Get("X-Request-Id"))
		if reqID == "" {
			reqID = newRequestID()
		}
		w.Header().Set("X-Request-Id", reqID)

		rec := &statusRecorder{ResponseWriter: w, status: 200}
		next.ServeHTTP(rec, r)

		status := rec.status
		if status == 0 {
			status = 200
		}
		dur := time.Since(start)
		path := r.URL.Path
		group := HTTPGroup(path)

		// Metrics for everything except the /metrics scrape endpoint itself,
		// which would otherwise inflate its own counter on every scrape.
		if group != "metrics" {
			ObserveHTTP(r.Method, path, status, dur, rec.bytes)
		}

		mode := logHTTPMode()
		if mode == "off" {
			return
		}
		isAPI := strings.HasPrefix(path, "/api/")
		isQuiet := path == "/api/health" || path == "/metrics" || !isAPI
		if mode == "api" && !isAPI {
			return
		}
		if mode == "api" && isQuiet && status < 500 {
			if LogDebugEnabled() {
				L().Debug("http", "requestId", reqID, "method", r.Method, "path", path, "status", status,
					"durationMs", float64(dur.Microseconds())/1000.0, "bytes", rec.bytes, "remoteIp", clientIP(r))
			}
			return
		}

		attrs := []any{
			"requestId", reqID,
			"method", r.Method,
			"path", path,
			"status", status,
			"durationMs", float64(dur.Microseconds()) / 1000.0,
			"bytes", rec.bytes,
			"remoteIp", clientIP(r),
		}
		switch {
		case status >= 500:
			L().Error("http request failed", attrs...)
		case dur > time.Second || status >= 400:
			L().Warn("http request slow", attrs...)
		default:
			L().Info("http", attrs...)
		}
	})
}

func clientIP(r *http.Request) string {
	if f := r.Header.Get("X-Forwarded-For"); f != "" {
		return strings.TrimSpace(strings.Split(f, ",")[0])
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil {
		return host
	}
	return r.RemoteAddr
}

// MetricsHandler serves GET /metrics in Prometheus text exposition format.
// Honors METRICS_DISABLED=1 and optional METRICS_TOKEN (Authorization: Bearer).
func MetricsHandler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if v := strings.ToLower(strings.TrimSpace(os.Getenv(EnvMetricsDisabled))); v == "1" || v == "true" || v == "yes" {
			http.NotFound(w, r)
			return
		}
		if tok := strings.TrimSpace(os.Getenv(EnvMetricsToken)); tok != "" {
			auth := strings.TrimSpace(r.Header.Get("Authorization"))
			if !strings.EqualFold(auth, "Bearer "+tok) {
				w.Header().Set("Content-Type", "text/plain; charset=utf-8")
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte("unauthorized: invalid or missing metrics token\n"))
				return
			}
		}
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(RenderMetrics(time.Now())))
	}
}
