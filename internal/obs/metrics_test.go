package obs

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestObserveHTTPAndRender(t *testing.T) {
	ResetMetrics()
	ObserveHTTP("GET", "/api/hosts", 200, 30*time.Millisecond, 100)
	ObserveHTTP("GET", "/api/hosts/abc", 200, 300*time.Millisecond, 50)
	ObserveHTTP("POST", "/api/system/backups", 500, 2*time.Second, 10)
	SetSSHPoolSnapshot(3, 7, 2, 9, 1, 1)
	IncSSHOp("exec")
	IncSFTPOp("list")
	SetTerminalSessionsFunc(func() int { return 4 })
	SetForwardRunningFunc(func() int { return 2 })

	out := RenderMetrics(time.Now())
	for _, want := range []string{
		`nebula_http_requests_total{method="GET",group="hosts",status="200"} 2`,
		`nebula_http_requests_total{method="POST",group="system",status="500"} 1`,
		`nebula_http_request_duration_seconds_bucket{le="0.05"} 1`,
		`nebula_http_request_duration_seconds_bucket{le="0.5"} 2`,
		`nebula_http_request_duration_seconds_bucket{le="+Inf"} 3`,
		`nebula_http_request_duration_seconds_count 3`,
		`nebula_http_response_bytes_total 160`,
		`nebula_terminal_sessions_active 4`,
		`nebula_ssh_pool_open 3`,
		`nebula_ssh_pool_hits_total 7`,
		`nebula_ssh_operations_total{op="exec"} 1`,
		`nebula_sftp_operations_total{op="list"} 1`,
		`nebula_forwards_running 2`,
		`nebula_uptime_seconds `,
		`nebula_go_goroutines `,
		`nebula_go_mem_alloc_bytes `,
	} {
		if !strings.Contains(out, want) {
			t.Errorf("metrics output missing %q\n---\n%s", want, out)
		}
	}
}

func TestHTTPGroup(t *testing.T) {
	cases := map[string]string{
		"/api/hosts":               "hosts",
		"/api/system/backups":      "system",
		"/api/files/list":          "files",
		"/api/plugins/nginx/api/x": "plugins",
		"/metrics":                 "metrics",
		"/assets/index.js":         "static",
		"/":                        "static",
		"/ws/terminal":             "ws",
		"/api/":                    "root",
	}
	for in, want := range cases {
		if got := HTTPGroup(in); got != want {
			t.Errorf("HTTPGroup(%q)=%q want %q", in, got, want)
		}
	}
}

func TestMiddlewareRequestIDAndMetrics(t *testing.T) {
	ResetMetrics()
	dir := t.TempDir()
	t.Setenv(EnvLogFormat, "text")
	t.Setenv(EnvLogLevel, "info")
	t.Setenv(EnvLogHTTP, "api")
	if err := InitLogger(dir); err != nil {
		t.Fatalf("InitLogger: %v", err)
	}
	defer Close()

	h := Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(200)
		_, _ = w.Write([]byte("hello"))
	}))

	// Generated request id.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/api/hosts", nil))
	rid := rec.Header().Get("X-Request-Id")
	if len(rid) != 8 {
		t.Fatalf("expected 8-hex request id, got %q", rid)
	}

	// Client-provided request id is preserved.
	rec2 := httptest.NewRecorder()
	req2 := httptest.NewRequest("GET", "/api/snippets", nil)
	req2.Header.Set("X-Request-Id", "abc12345")
	h.ServeHTTP(rec2, req2)
	if got := rec2.Header().Get("X-Request-Id"); got != "abc12345" {
		t.Fatalf("client request id not preserved: %q", got)
	}

	// Quiet endpoints do not log at info.
	rec3 := httptest.NewRecorder()
	h.ServeHTTP(rec3, httptest.NewRequest("GET", "/api/health", nil))

	lines, _ := ReadLogTail(50, "")
	joined := strings.Join(lines, "\n")
	if !strings.Contains(joined, "/api/hosts") || !strings.Contains(joined, "requestId="+rid) {
		t.Fatalf("http log missing: %s", joined)
	}
	if strings.Contains(joined, "/api/health") {
		t.Fatalf("health endpoint should not be logged at info: %s", joined)
	}
	out := RenderMetrics(time.Now())
	if !strings.Contains(out, `nebula_http_requests_total{method="GET",group="hosts",status="200"} 1`) {
		t.Fatalf("metrics missing hosts request:\n%s", out)
	}
	if !strings.Contains(out, `nebula_http_requests_total{method="GET",group="health",status="200"} 1`) {
		t.Fatalf("metrics missing health request:\n%s", out)
	}
}

func TestMetricsHandlerToken(t *testing.T) {
	t.Setenv(EnvMetricsToken, "secret-token")
	t.Setenv(EnvMetricsDisabled, "")
	h := MetricsHandler()

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/metrics", nil))
	if rec.Code != 401 {
		t.Fatalf("expected 401 without token, got %d", rec.Code)
	}

	rec2 := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/metrics", nil)
	req.Header.Set("Authorization", "Bearer secret-token")
	h.ServeHTTP(rec2, req)
	if rec2.Code != 200 || !strings.HasPrefix(rec2.Header().Get("Content-Type"), "text/plain; version=0.0.4") {
		t.Fatalf("unexpected response: %d %q", rec2.Code, rec2.Header().Get("Content-Type"))
	}

	t.Setenv(EnvMetricsDisabled, "1")
	rec3 := httptest.NewRecorder()
	h.ServeHTTP(rec3, httptest.NewRequest("GET", "/metrics", nil))
	if rec3.Code != 404 {
		t.Fatalf("expected 404 when disabled, got %d", rec3.Code)
	}
}
