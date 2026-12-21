package ngstats

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

/* ------------------------------ parsing ------------------------------ */

func TestParseAccessLineCombined(t *testing.T) {
	line := `1.2.3.4 - - [10/Oct/2025:13:55:36 +0800] "GET /a?b=1 HTTP/1.1" 200 2326 "-" "curl/8.0"`
	e, ok := ParseAccessLine(line)
	if !ok {
		t.Fatalf("expected parse ok")
	}
	if e.IP != "1.2.3.4" || e.Method != "GET" || e.Path != "/a" || e.Status != 200 || e.Bytes != 2326 {
		t.Fatalf("unexpected entry: %+v", e)
	}
	if e.Referer != "-" || e.UserAgent != "curl/8.0" || e.Host != "" {
		t.Fatalf("unexpected ref/ua/host: %+v", e)
	}
	want := time.Date(2025, 10, 10, 13, 55, 36, 0, time.FixedZone("CST", 8*3600))
	if !e.Time.Equal(want) {
		t.Fatalf("time mismatch: got %v want %v", e.Time, want)
	}
	if !e.Bot || e.IsBrowser {
		t.Fatalf("curl should be bot/agent, not browser: %+v", e)
	}
	if e.UALabel != "curl" {
		t.Fatalf("label=%q", e.UALabel)
	}
}

func TestParseAccessLineHostExtension(t *testing.T) {
	line := `2001:db8::1 - alice [10/Oct/2025:05:55:36 +0000] "POST /api/x?q=1 HTTP/2.0" 201 0 "https://example.com/start" "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36" "example.com"`
	e, ok := ParseAccessLine(line)
	if !ok {
		t.Fatalf("expected parse ok for IPv6 + host extension")
	}
	if e.IP != "2001:db8::1" || e.Method != "POST" || e.Path != "/api/x" || e.Status != 201 || e.Bytes != 0 {
		t.Fatalf("unexpected entry: %+v", e)
	}
	if e.Referer != "https://example.com/start" || e.Host != "example.com" {
		t.Fatalf("ref/host mismatch: %+v", e)
	}
	if e.UALabel != "Chrome" || !e.IsBrowser || e.IsBotOrAgent {
		t.Fatalf("chrome classification: %+v", e)
	}
}

func TestParseAccessLineEscapedQuotesSpaces(t *testing.T) {
	line := `10.0.0.5 - - [10/Oct/2025:13:55:36 +0800] "GET /search/hello world?q=a\"b HTTP/1.1" 404 153 "-" "Mozilla/5.0 \"quoted\" Bot/1.0"`
	e, ok := ParseAccessLine(line)
	if !ok {
		t.Fatalf("expected parse ok")
	}
	if e.Method != "GET" || e.Path != "/search/hello world" || e.Status != 404 || e.Bytes != 153 {
		t.Fatalf("unexpected: %+v", e)
	}
	if !strings.Contains(e.UserAgent, `"quoted"`) {
		t.Fatalf("ua escape not decoded: %q", e.UserAgent)
	}
	if !e.Bot || e.IsBrowser {
		t.Fatalf("bot UA should be classified bot: %+v", e)
	}
}

func TestParseAccessLineEdgeCases(t *testing.T) {
	// Malformed requests logged as "-"
	e, ok := ParseAccessLine(`1.1.1.1 - - [10/Oct/2025:13:55:36 +0800] "-" 400 0 "-" "-"`)
	if !ok || e.Method != "-" || e.Path != "-" || e.Status != 400 {
		t.Fatalf("malformed request line: ok=%v %+v", ok, e)
	}
	// Absolute URI request target
	e, ok = ParseAccessLine(`1.1.1.1 - - [10/Oct/2025:13:55:36 +0800] "GET http://example.com/foo/bar?x=1 HTTP/1.1" 200 5 "-" "curl/8.0"`)
	if !ok || e.Path != "/foo/bar" || e.Method != "GET" {
		t.Fatalf("absolute URI: ok=%v %+v", ok, e)
	}
	// x-escaped quotes from nginx ($request may contain \x22)
	e, ok = ParseAccessLine(`1.1.1.1 - - [10/Oct/2025:13:55:36 +0800] "GET /x\x22y HTTP/1.1" 200 5 "-" "curl/8.0"`)
	if !ok || e.Path != `/x"y` {
		t.Fatalf("hex escape: ok=%v path=%q", ok, e.Path)
	}
	// Bad lines
	for _, bad := range []string{
		"",
		"   ",
		"not a log line",
		`1.2.3.4 - - [10/Oct/2025:13:55:36 +0800] "GET / HTTP/1.1" abc 12 "-" "-"`,
		`1.2.3.4 - - [bad time] "GET / HTTP/1.1" 200 12 "-" "-"`,
		`1.2.3.4 - - [10/Oct/2025:13:55:36 +0800] "GET / HTTP/1.1" 200`,
	} {
		if _, ok := ParseAccessLine(bad); ok {
			t.Fatalf("expected skip for %q", bad)
		}
	}
}

func TestParseAccessLineTimezone(t *testing.T) {
	e, ok := ParseAccessLine(`1.2.3.4 - - [01/Jan/2026:00:30:00 +0800] "GET / HTTP/1.1" 200 1 "-" "-"`)
	if !ok {
		t.Fatal("parse failed")
	}
	if got := e.Time.UTC().Format(time.RFC3339); got != "2025-12-31T16:30:00Z" {
		t.Fatalf("UTC conversion = %s", got)
	}
}

func TestClassifyUA(t *testing.T) {
	cases := []struct {
		ua      string
		label   string
		bot     bool
		browser bool
	}{
		{"curl/8.0", "curl", true, false},
		{"Wget/1.21", "Wget", true, false},
		{"python-requests/2.31", "Python", true, false},
		{"Go-http-client/1.1", "Go", true, false},
		{"kube-probe/1.28", "Bot", true, false},
		{"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "Bot", true, false},
		{"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36", "Chrome", false, true},
		{"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 Edg/120.0", "Edge", false, true},
		{"Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0", "Firefox", false, true},
		{"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15", "Safari", false, true},
		{"Mozilla/5.0 (Linux; Android 10; CUBOT X30) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36", "Chrome", false, true},
		{"-", "Unknown", false, false},
		{"", "Unknown", false, false},
	}
	for _, c := range cases {
		label, bot, browser := ClassifyUA(c.ua)
		if label != c.label || bot != c.bot || browser != c.browser {
			t.Errorf("ClassifyUA(%q) = (%s,%v,%v), want (%s,%v,%v)", c.ua, label, bot, browser, c.label, c.bot, c.browser)
		}
	}
}

func TestIsPrivateIP(t *testing.T) {
	if !IsPrivateIP("127.0.0.1") || !IsPrivateIP("10.1.2.3") || !IsPrivateIP("192.168.1.1") || !IsPrivateIP("172.16.0.1") || !IsPrivateIP("::1") || !IsPrivateIP("fe80::1") {
		t.Fatal("private IPs not detected")
	}
	if IsPrivateIP("8.8.8.8") || IsPrivateIP("2001:4860:4860::8888") || IsPrivateIP("not-an-ip") {
		t.Fatal("public/invalid IP misclassified as private")
	}
}

/* ------------------------------ range & buckets ------------------------------ */

func mkEntry(ip string, ts time.Time, method, path string, status int, bytes int64, ref, ua string) AccessEntry {
	label, bot, browser := ClassifyUA(ua)
	return AccessEntry{IP: ip, Time: ts, Method: method, Path: path, Status: status, Bytes: bytes, Referer: ref, UserAgent: ua, Bot: bot, UALabel: label, IsBrowser: browser, IsBotOrAgent: bot}
}

func TestParseRange(t *testing.T) {
	for _, k := range []string{"1h", "6h", "24h", "7d", "all"} {
		if _, ok := ParseRange(k); !ok {
			t.Fatalf("range %s rejected", k)
		}
	}
	if _, ok := ParseRange("3d"); ok {
		t.Fatal("3d should be rejected")
	}
	r, ok := ParseRange("")
	if !ok || r.Key != "24h" || r.Bucket != time.Hour {
		t.Fatalf("default range: %+v", r)
	}
	if r1, _ := ParseRange("1h"); r1.Bucket != time.Minute {
		t.Fatalf("1h bucket=%v", r1.Bucket)
	}
	if r6, _ := ParseRange("6h"); r6.Bucket != 5*time.Minute {
		t.Fatalf("6h bucket=%v", r6.Bucket)
	}
	if r7, _ := ParseRange("7d"); r7.Bucket != 6*time.Hour {
		t.Fatalf("7d bucket=%v", r7.Bucket)
	}
}

func TestAnalyzeFilterAndBuckets(t *testing.T) {
	now := time.Date(2025, 10, 10, 14, 10, 0, 0, time.UTC)
	entries := []AccessEntry{
		// inside 1h: 13:20, 13:20, 13:59
		mkEntry("1.1.1.1", time.Date(2025, 10, 10, 13, 20, 5, 0, time.UTC), "GET", "/a", 200, 100, "https://ref", "curl/8.0"),
		mkEntry("2.2.2.2", time.Date(2025, 10, 10, 13, 20, 30, 0, time.UTC), "GET", "/a", 404, 50, "-", "Mozilla/5.0 Chrome/120.0"),
		mkEntry("1.1.1.1", time.Date(2025, 10, 10, 13, 59, 59, 0, time.UTC), "POST", "/b", 500, 200, "-", "Mozilla/5.0 Firefox/121.0"),
		// inside 24h but outside 1h: 12:00
		mkEntry("3.3.3.3", time.Date(2025, 10, 10, 12, 0, 0, 0, time.UTC), "HEAD", "/c", 301, 0, "-", "Mozilla/5.0 Safari/605.1"),
		// outside 24h: 2 days ago
		mkEntry("4.4.4.4", time.Date(2025, 10, 8, 10, 0, 0, 0, time.UTC), "GET", "/old", 200, 10, "-", "curl/8.0"),
	}

	r1h, _ := ParseRange("1h")
	res := Analyze(entries, 7, AnalyzeOptions{Range: r1h, Now: now, Limit: 10, Source: "all", Paths: []string{"/var/log/nginx/access.log"}})
	if res.TotalRequests != 3 {
		t.Fatalf("1h total=%d want 3", res.TotalRequests)
	}
	if res.LinesParsed != 5 || res.LinesSkipped != 7 {
		t.Fatalf("lines parsed=%d skipped=%d", res.LinesParsed, res.LinesSkipped)
	}
	if res.UniqueVisitors != 2 {
		t.Fatalf("uv=%d want 2", res.UniqueVisitors)
	}
	if res.BandwidthBytes != 350 {
		t.Fatalf("bytes=%d", res.BandwidthBytes)
	}
	if res.AvgBytesPerRequest != 116.67 {
		t.Fatalf("avg=%v", res.AvgBytesPerRequest)
	}
	if res.ErrorRate != 0.6667 {
		t.Fatalf("errorRate=%v", res.ErrorRate)
	}
	if res.StatusClasses["2xx"] != 1 || res.StatusClasses["4xx"] != 1 || res.StatusClasses["5xx"] != 1 || res.StatusClasses["3xx"] != 0 {
		t.Fatalf("statusClasses=%v", res.StatusClasses)
	}
	// Trend: 1h → 60 buckets of 1 minute, aligned so end = 14:11 (next minute) wait: now=14:10 truncate 1m +1m = 14:11, start=13:11.
	if res.BucketSeconds != 60 {
		t.Fatalf("bucketSeconds=%d", res.BucketSeconds)
	}
	if len(res.Trend) != 60 {
		t.Fatalf("trend buckets=%d want 60", len(res.Trend))
	}
	for i := 1; i < len(res.Trend); i++ {
		if res.Trend[i].Bucket <= res.Trend[i-1].Bucket {
			t.Fatalf("trend not ascending at %d", i)
		}
	}
	// find bucket 13:20 → requests 2, uv 2; 13:59 → 1
	byBucket := map[string]TrendBucket{}
	sumReq := 0
	for _, b := range res.Trend {
		byBucket[b.Bucket] = b
		sumReq += b.Requests
	}
	if sumReq != 3 {
		t.Fatalf("trend requests sum=%d want 3", sumReq)
	}
	b1320 := byBucket["2025-10-10T13:20:00Z"]
	if b1320.Requests != 2 || b1320.UniqueVisitors != 2 || b1320.Bytes != 150 {
		t.Fatalf("bucket 13:20 = %+v", b1320)
	}
	b1321 := byBucket["2025-10-10T13:21:00Z"]
	if b1321.Requests != 0 {
		t.Fatalf("empty bucket should be filled with 0: %+v", b1321)
	}
	// Top paths share
	if len(res.TopPaths) != 2 || res.TopPaths[0].Path != "/a" || res.TopPaths[0].Count != 2 || res.TopPaths[0].Errors != 1 || res.TopPaths[0].Share != 0.6667 {
		t.Fatalf("topPaths=%+v", res.TopPaths)
	}
	// Top IPs: 1.1.1.1 count 2 bytes 300
	if len(res.TopIps) != 2 || res.TopIps[0].IP != "1.1.1.1" || res.TopIps[0].Count != 2 || res.TopIps[0].Bytes != 300 {
		t.Fatalf("topIps=%+v", res.TopIps)
	}
	if len(res.TopReferers) != 2 || res.TopReferers[0].Referer != "-" || res.TopReferers[0].Count != 2 || res.TopReferers[1].Referer != "https://ref" || res.TopReferers[1].Share != 0.3333 {
		t.Fatalf("topReferers=%+v", res.TopReferers)
	}
	if res.BotShare != 0.3333 || res.BotRequests != 1 || res.BrowserRequests != 2 {
		t.Fatalf("botShare=%v bots=%d browsers=%d", res.BotShare, res.BotRequests, res.BrowserRequests)
	}
	// Method dist
	if len(res.MethodDist) != 2 || res.MethodDist[0].Count != 2 {
		t.Fatalf("methodDist=%+v", res.MethodDist)
	}

	// 24h: includes 4 entries, 3 unique visitors
	r24, _ := ParseRange("24h")
	res24 := Analyze(entries, 0, AnalyzeOptions{Range: r24, Now: now, Limit: 10, Source: "all"})
	if res24.TotalRequests != 4 || res24.UniqueVisitors != 3 {
		t.Fatalf("24h total=%d uv=%d", res24.TotalRequests, res24.UniqueVisitors)
	}
	if len(res24.Trend) != 24 {
		t.Fatalf("24h trend buckets=%d want 24", len(res24.Trend))
	}

	// source=web excludes curl
	resWeb := Analyze(entries, 0, AnalyzeOptions{Range: r1h, Now: now, Limit: 10, Source: "web"})
	if resWeb.TotalRequests != 2 || resWeb.BotShare != 0 {
		t.Fatalf("web source: total=%d botShare=%v", resWeb.TotalRequests, resWeb.BotShare)
	}

	// all: includes all 5, adaptive buckets ≤ 60
	rAll, _ := ParseRange("all")
	resAll := Analyze(entries, 0, AnalyzeOptions{Range: rAll, Now: now, Limit: 2, Source: "all"})
	if resAll.TotalRequests != 5 || resAll.UniqueVisitors != 4 {
		t.Fatalf("all total=%d uv=%d", resAll.TotalRequests, resAll.UniqueVisitors)
	}
	if len(resAll.Trend) == 0 || len(resAll.Trend) > 60 {
		t.Fatalf("all trend buckets=%d", len(resAll.Trend))
	}
	if len(resAll.TopPaths) != 2 {
		t.Fatalf("limit not applied: %d", len(resAll.TopPaths))
	}
	sumAll := 0
	for _, b := range resAll.Trend {
		sumAll += b.Requests
	}
	if sumAll != 5 {
		t.Fatalf("all trend sum=%d want 5", sumAll)
	}
	// Empty input
	resEmpty := Analyze(nil, 0, AnalyzeOptions{Range: r24, Now: now})
	if resEmpty.TotalRequests != 0 || len(resEmpty.Trend) != 24 || resEmpty.AvgBytesPerRequest != 0 {
		t.Fatalf("empty analyze: %+v", resEmpty)
	}
}

func TestAnalyzeSixHourBuckets(t *testing.T) {
	now := time.Date(2025, 10, 10, 14, 7, 0, 0, time.UTC)
	r, _ := ParseRange("6h")
	res := Analyze(nil, 0, AnalyzeOptions{Range: r, Now: now})
	// 6h / 5m = 72 buckets
	if len(res.Trend) != 72 || res.BucketSeconds != 300 {
		t.Fatalf("6h buckets=%d bucketSeconds=%d", len(res.Trend), res.BucketSeconds)
	}
	r7, _ := ParseRange("7d")
	res7 := Analyze(nil, 0, AnalyzeOptions{Range: r7, Now: now})
	if len(res7.Trend) != 28 || res7.BucketSeconds != 6*3600 {
		t.Fatalf("7d buckets=%d bucketSeconds=%d", len(res7.Trend), res7.BucketSeconds)
	}
}

/* ------------------------------ error logs ------------------------------ */

func TestParseErrorLine(t *testing.T) {
	el, ok := ParseErrorLine(`2025/10/10 13:55:36 [error] 123#0: *456 open() "/var/www/x" failed (2: No such file or directory), client: 1.2.3.4, server: example.com, request: "GET /x HTTP/1.1"`)
	if !ok {
		t.Fatal("parse failed")
	}
	if el.Level != "error" || !strings.Contains(el.Message, "open()") || !strings.HasPrefix(el.TS, "2025-10-10T13:55:36") {
		t.Fatalf("parsed=%+v", el)
	}
	el2, ok := ParseErrorLine(`2025/10/10 13:55:36 [warn] 9#9: *1 upstream timed out`)
	if !ok || el2.Level != "warn" || el2.Message != "upstream timed out" {
		t.Fatalf("warn line=%+v", el2)
	}
	el3, ok := ParseErrorLine(`2025/10/10 13:55:36 [crit] 9#9: *2 SSL_do_handshake() failed`)
	if !ok || el3.Level != "crit" {
		t.Fatalf("crit line=%+v", el3)
	}
	if _, ok := ParseErrorLine(""); ok {
		t.Fatal("empty error line should be skipped")
	}
}

func TestNormalizeErrorMessage(t *testing.T) {
	a := NormalizeErrorMessage(`open() "/var/www/a.html" failed (2: No such file or directory), client: 1.2.3.4, server: x, request: "GET /123 HTTP/1.1"`)
	b := NormalizeErrorMessage(`open() "/var/www/b.html" failed (2: No such file or directory), client: 5.6.7.8, server: x, request: "GET /999 HTTP/1.1"`)
	if a != b {
		t.Fatalf("templates differ:\n%s\n%s", a, b)
	}
	if strings.ContainsAny(a, "0123456789") {
		t.Fatalf("template still contains digits: %s", a)
	}
}

func TestSummarizeErrors(t *testing.T) {
	now := time.Date(2025, 10, 10, 14, 0, 0, 0, time.Local)
	lines := []string{
		`2025/10/10 13:50:00 [error] 1#0: *1 open() "/a/1" failed (2: No such file), client: 1.1.1.1`,
		`2025/10/10 13:51:00 [error] 1#0: *2 open() "/a/2" failed (2: No such file), client: 2.2.2.2`,
		`2025/10/10 13:52:00 [warn] 1#0: *3 upstream timed out (110: Connection timed out)`,
		`2025/10/10 13:53:00 [crit] 1#0: *4 worker process exited`,
		`2025/10/09 10:00:00 [error] 1#0: *5 open() "/old/1" failed (2: No such file), client: 3.3.3.3`,
		``,
	}
	r24, _ := ParseRange("24h")
	sum := SummarizeErrors(lines, AnalyzeOptions{Range: r24, Now: now, Limit: 2})
	// The 2025/10/09 line is outside 24h of 2025-10-10 14:00? 24h window ends 14:00+... start 2025-10-09 14:00 → 10:00 excluded.
	if sum.Total != 4 {
		t.Fatalf("total=%d want 4", sum.Total)
	}
	if sum.ByLevel["error"] != 2 || sum.ByLevel["warn"] != 1 || sum.ByLevel["crit"] != 1 {
		t.Fatalf("byLevel=%v", sum.ByLevel)
	}
	if len(sum.TopMessages) != 3 {
		t.Fatalf("topMessages=%d: %+v", len(sum.TopMessages), sum.TopMessages)
	}
	// grouped two "open()" errors
	if sum.TopMessages[0].Count != 2 || !strings.Contains(sum.TopMessages[0].Sample, "/a/1") || !strings.Contains(sum.TopMessages[0].Pattern, `"..."`) {
		t.Fatalf("top[0]=%+v", sum.TopMessages[0])
	}
	if len(sum.Lines) != 2 || sum.Lines[1].Level != "crit" {
		t.Fatalf("recent lines limit: %+v", sum.Lines)
	}
	if sum.LinesSkip != 1 {
		t.Fatalf("skipped=%d", sum.LinesSkip)
	}
	// range=all includes old line
	rAll, _ := ParseRange("all")
	sumAll := SummarizeErrors(lines, AnalyzeOptions{Range: rAll, Now: now, Limit: 100})
	if sumAll.Total != 5 {
		t.Fatalf("all total=%d", sumAll.Total)
	}
}

/* ------------------------------ log path resolution ------------------------------ */

func TestResolveLogsMainConfig(t *testing.T) {
	cfg := `http {
    access_log /var/log/nginx/access.log;
    error_log /var/log/nginx/error.log;
    # access_log /var/log/nginx/commented.log;
    server {
        listen 80;
        access_log /var/log/nginx/site-a.log main;
        location / { access_log off; }
    }
}`
	access, errs := ResolveLogs(cfg)
	if len(errs) != 1 || errs[0].Path != "/var/log/nginx/error.log" {
		t.Fatalf("errs=%+v", errs)
	}
	paths := []string{}
	for _, a := range access {
		paths = append(paths, a.Path)
	}
	want := []string{"/var/log/nginx/access.log", "/var/log/nginx/site-a.log"}
	if strings.Join(paths, ",") != strings.Join(want, ",") {
		t.Fatalf("access paths=%v want %v", paths, want)
	}
}

func TestResolveLogsRelativeAndOff(t *testing.T) {
	cfg := `http {
    access_log off;
    server {
        access_log logs/site.log;
        error_log ../logs/err.log warn;
    }
    server {
        access_log "relative/access.log" combined;
        error_log off;
    }
}`
	access, errs := ResolveLogs(cfg)
	paths := []string{}
	for _, a := range access {
		paths = append(paths, a.Path)
	}
	if len(paths) != 2 || paths[0] != "/var/log/nginx/logs/site.log" || paths[1] != "/var/log/nginx/relative/access.log" {
		t.Fatalf("access=%v", paths)
	}
	// error_log off skipped; ../logs/err.log relative to /etc/nginx → /etc/logs/err.log not allowed → default
	if len(errs) != 1 || errs[0].Path != defaultErrorLog {
		t.Fatalf("errs=%+v", errs)
	}
}

func TestResolveLogsMultiSite(t *testing.T) {
	files := ConfigFiles{
		Main: `http { access_log /var/log/nginx/access.log; error_log /var/log/nginx/error.log; include /etc/nginx/sites-enabled/*; }`,
		Files: map[string]string{
			"/etc/nginx/sites-enabled/a": `server { server_name a.local; access_log /var/log/nginx/a.access.log; error_log /var/log/nginx/a.error.log; }`,
			"/etc/nginx/sites-enabled/b": `server { server_name b.local; access_log /var/log/nginx/b.access.log main; }`,
			"/etc/nginx/conf.d/c.conf":   `server { server_name c.local; access_log /var/log/nginx/a.access.log; }`,
			"/etc/nginx/conf.d/d.conf":   `server { access_log off; }`,
		},
	}
	access, errs := ResolveLogsFromFiles(files)
	var got []string
	for _, a := range access {
		got = append(got, a.Path)
	}
	want := []string{"/var/log/nginx/access.log", "/var/log/nginx/a.access.log", "/var/log/nginx/b.access.log"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("access=%v want %v", got, want)
	}
	// a.access.log used by both a and c.conf
	if len(access) > 1 && strings.Join(access[1].Sites, ",") != "c.conf,a" {
		t.Fatalf("sites for a.access.log=%v", access[1].Sites)
	}
	var egot []string
	for _, e := range errs {
		egot = append(egot, e.Path)
	}
	if strings.Join(egot, ",") != "/var/log/nginx/error.log,/var/log/nginx/a.error.log" {
		t.Fatalf("errs=%v", egot)
	}
}

func TestResolveLogsDefaultsWhenMissing(t *testing.T) {
	access, errs := ResolveLogs("events {} http { server { listen 80; } }")
	if len(access) != 1 || access[0].Path != defaultAccessLog {
		t.Fatalf("access default=%+v", access)
	}
	if len(errs) != 1 || errs[0].Path != defaultErrorLog {
		t.Fatalf("errs default=%+v", errs)
	}
}

func TestIsAllowedLogPath(t *testing.T) {
	allowed := []string{
		"/var/log/nginx/access.log",
		"/var/log/nginx/site/a.log",
		"/var/log/nginx-access.log",
		"/etc/nginx/logs/custom.log",
	}
	for _, p := range allowed {
		if !IsAllowedLogPath(p) {
			t.Errorf("expected allowed: %s", p)
		}
	}
	denied := []string{
		"", "relative.log", "/etc/passwd", "/var/log/syslog", "/var/log/nginx/../passwd",
		"/var/log/nginx/../../etc/passwd", "../../etc/passwd", "/var/log/nginx/a.log\nrm -rf /",
		"/var/log/nginx/", "/etc/nginx/", "/var/log/other/nginx.log", "/etc/nginx/../passwd",
	}
	for _, p := range denied {
		if IsAllowedLogPath(p) {
			t.Errorf("expected denied: %q", p)
		}
	}
}

/* ------------------------------ fake runner / ops / handler ------------------------------ */

type fakeRunner struct {
	configDump string
	files      map[string]string
	stat       map[string]int64
	calls      []string
	needSudo   bool
	noPerm     map[string]bool
}

func (f *fakeRunner) Run(command string, timeout time.Duration, maxBytes int) (sshpkg.ExecResult, error) {
	f.calls = append(f.calls, command)
	if f.needSudo {
		return sshpkg.ExecResult{Code: 97, Stderr: "NEBULA_NEED_SUDO"}, nil
	}
	switch {
	case strings.Contains(command, "NEBULA_DISCOVER_BEGIN"):
		return f.discover(), nil
	case strings.Contains(command, "NEBULA_STAT|"):
		return f.statCmd(command), nil
	case strings.Contains(command, "NEBULA_READ_BEGIN"):
		path := extractPath(command)
		if f.noPerm[path] {
			return sshpkg.ExecResult{Code: 96, Stdout: "NEBULA_NO_PERM\n"}, nil
		}
		content, ok := f.files[path]
		if !ok {
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_MISSING\n"}, nil
		}
		// Mirror `tail -n N | tail -c M`: return at most N lines and M bytes.
		maxLines, maxBytesN := extractLimits(command)
		lines := strings.Split(strings.TrimRight(content, "\n"), "\n")
		// tail -n maxLines+1 | tail -c maxBytes+1 (server trims and flags).
		if len(lines) > maxLines+1 {
			lines = lines[len(lines)-(maxLines+1):]
		}
		body := strings.Join(lines, "\n") + "\n"
		if len(body) > maxBytesN+1 {
			body = body[len(body)-(maxBytesN+1):]
		}
		_ = maxBytes
		encoded := encodeGzipB64(body)
		out := "NEBULA_ENC=gzip\nNEBULA_READ_BEGIN\n" + encoded + "\nNEBULA_READ_END\n"
		return sshpkg.ExecResult{Code: 0, Stdout: out}, nil
	}
	return sshpkg.ExecResult{Code: 0}, nil
}

func (f *fakeRunner) discover() sshpkg.ExecResult {
	out := "NEBULA_MODE=T\nNEBULA_ENC=gzip\nNEBULA_DISCOVER_BEGIN\n" + encodeGzipB64(f.configDump) + "\nNEBULA_DISCOVER_END\n"
	return sshpkg.ExecResult{Code: 0, Stdout: out}
}

func (f *fakeRunner) statCmd(command string) sshpkg.ExecResult {
	var b strings.Builder
	for _, ln := range strings.Split(command, "\n") {
		if !strings.HasPrefix(ln, "P='") {
			continue
		}
		p := unquoteSingle(strings.TrimPrefix(ln, "P="))
		b64 := base64.StdEncoding.EncodeToString([]byte(p))
		if sz, ok := f.stat[p]; ok {
			fmt.Fprintf(&b, "NEBULA_STAT|%s|%d\n", b64, sz)
		} else if _, ok := f.files[p]; ok {
			fmt.Fprintf(&b, "NEBULA_STAT|%s|%d\n", b64, len(f.files[p]))
		} else {
			fmt.Fprintf(&b, "NEBULA_STAT|%s|missing\n", b64)
		}
	}
	return sshpkg.ExecResult{Code: 0, Stdout: b.String()}
}

func unquoteSingle(q string) string {
	q = strings.TrimSpace(q)
	if len(q) >= 2 && q[0] == '\'' && q[len(q)-1] == '\'' {
		q = q[1 : len(q)-1]
	}
	return strings.ReplaceAll(q, `'\''`, "'")
}

func extractPath(command string) string {
	for _, ln := range strings.Split(command, "\n") {
		if strings.HasPrefix(ln, "P=") {
			return unquoteSingle(strings.TrimPrefix(ln, "P="))
		}
	}
	return ""
}

func extractLimits(command string) (int, int) {
	var n, b int
	for _, f := range strings.Fields(command) {
		_ = f
	}
	var lines, bytesN int
	// tail -n <N+1> ... | tail -c <M+1>
	for _, ln := range strings.Split(command, "\n") {
		if strings.Contains(ln, "tail -n") {
			_, _ = fmt.Sscanf(ln[strings.Index(ln, "tail -n"):], "tail -n %d", &lines)
		}
		if strings.Contains(ln, "tail -c") {
			_, _ = fmt.Sscanf(ln[strings.Index(ln, "tail -c"):], "tail -c %d", &bytesN)
		}
	}
	n, b = lines-1, bytesN-1
	if n <= 0 {
		n = 100000
	}
	if b <= 0 {
		b = 32 << 20
	}
	return n, b
}

func encodeGzipB64(s string) string {
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	_, _ = zw.Write([]byte(s))
	_ = zw.Close()
	return base64.StdEncoding.EncodeToString(buf.Bytes())
}

func TestDiscoverLogsAndReadSample(t *testing.T) {
	now := time.Now().UTC()
	line := func(ip, path string, status int, ua string) string {
		return fmt.Sprintf(`%s - - [%s] "GET %s HTTP/1.1" %d 100 "-" "%s"`, ip, now.Add(-5*time.Minute).Format(accessTimeLayout), path, status, ua)
	}
	fr := &fakeRunner{
		configDump: "# configuration file /etc/nginx/nginx.conf:\nhttp {\n  access_log /var/log/nginx/access.log;\n  error_log /var/log/nginx/error.log;\n}\n# configuration file /etc/nginx/sites-enabled/test:\nserver { listen 18096; access_log /var/log/nginx/test.access.log; }\n",
		files: map[string]string{
			"/var/log/nginx/access.log":      line("1.1.1.1", "/", 200, "curl/8.0") + "\n",
			"/var/log/nginx/test.access.log": line("2.2.2.2", "/a", 200, "curl/8.0") + "\n" + line("3.3.3.3", "/missing", 404, "Mozilla/5.0 Chrome/120.0") + "\n",
			"/var/log/nginx/error.log":       now.Format("2006/01/02 15:04:05") + " [error] 1#0: *1 open() \"/x\" failed (2: No such file)\n",
		},
	}
	src, cfg, err := DiscoverLogs(fr)
	if err != nil {
		t.Fatal(err)
	}
	if !src.Available || len(src.AccessLogs) != 2 || src.AccessLogs[1].Path != "/var/log/nginx/test.access.log" || src.AccessLogs[1].SizeBytes == 0 {
		t.Fatalf("sources=%+v", src)
	}
	if len(src.ErrorLogs) != 1 || src.ErrorLogs[0].Path != "/var/log/nginx/error.log" {
		t.Fatalf("error logs=%+v", src.ErrorLogs)
	}
	if cfg.Main == "" {
		t.Fatal("main config not parsed")
	}
	// site selection
	sel, err := selectAccessLogs(src, "test", "")
	if err != nil || len(sel) != 1 || sel[0].Path != "/var/log/nginx/test.access.log" {
		t.Fatalf("site select: %v %+v", err, sel)
	}
	// illegal logFile rejected
	if _, err := selectAccessLogs(src, "", "/etc/passwd"); err == nil {
		t.Fatal("expected reject for unknown logFile")
	}
	if _, err := selectAccessLogs(src, "nonexistent-site", ""); err == nil {
		t.Fatal("expected reject for unknown site")
	}
	// read sample
	sample, err := ReadAccessSample(fr, "/var/log/nginx/test.access.log", 100, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	if len(sample.Entries) != 2 || sample.Skipped != 0 || sample.Truncated {
		t.Fatalf("sample=%+v", sample)
	}
	// truncated sample notice
	sample2, err := ReadAccessSample(fr, "/var/log/nginx/test.access.log", 1, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	if !sample2.Truncated || len(sample2.Entries) != 1 || !strings.Contains(sample2.Notice, "样本仅包含") {
		t.Fatalf("truncated sample=%+v", sample2)
	}
	// sudo required
	fr.needSudo = true
	if _, _, err := DiscoverLogs(fr); err == nil || !strings.Contains(err.Error(), "sudo -n") {
		t.Fatalf("expected sudo error, got %v", err)
	}
}

func TestCacheAndRefresh(t *testing.T) {
	now := time.Now().UTC()
	fr := &fakeRunner{
		configDump: "# configuration file /etc/nginx/nginx.conf:\nhttp { access_log /var/log/nginx/access.log; error_log /var/log/nginx/error.log; }\n",
		files: map[string]string{
			"/var/log/nginx/access.log": fmt.Sprintf("1.1.1.1 - - [%s] \"GET /a HTTP/1.1\" 200 10 \"-\" \"curl/8.0\"\n", now.Add(-2*time.Minute).Format(accessTimeLayout)),
			"/var/log/nginx/error.log":  now.Format("2006/01/02 15:04:05") + " [error] 1#0: *1 open() \"/x\" failed (2: No such file)\n",
		},
	}
	h := NewHandlerWithDeps(Deps{
		HostCreds: func(id string) (any, error) {
			if id == "h1" {
				return &models.HostRecord{ID: "h1", Name: "test"}, nil
			}
			return nil, fmt.Errorf("主机不存在")
		},
		NewRunner: func(rec *models.HostRecord) (Runner, func(), error) { return fr, func() {}, nil },
	}).(*apiHandler)
	h.settings = Settings{MaxLines: 1000, MaxBytes: 1 << 20, CacheTTL: 10 * time.Second, MaxLogFile: 16}
	h.cache = NewCache(10 * time.Second)
	h.now = func() time.Time { return now }

	do := func(method, target string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, target, nil)
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		return rr
	}
	r1 := do("GET", "/analyze?hostId=h1&range=1h")
	if r1.Code != 200 {
		t.Fatalf("analyze status=%d body=%s", r1.Code, r1.Body.String())
	}
	var a1 AnalyzeResponse
	if err := json.Unmarshal(r1.Body.Bytes(), &a1); err != nil {
		t.Fatal(err)
	}
	if a1.TotalRequests != 1 || a1.Cached || !a1.Available || len(a1.SourcePaths) != 1 {
		t.Fatalf("first analyze: %+v", a1.AnalyzeResult)
	}
	callsAfterFirst := len(fr.calls)
	r2 := do("GET", "/analyze?hostId=h1&range=1h")
	var a2 AnalyzeResponse
	_ = json.Unmarshal(r2.Body.Bytes(), &a2)
	if !a2.Cached || len(fr.calls) != callsAfterFirst {
		t.Fatalf("expected cache hit: cached=%v calls=%d→%d", a2.Cached, callsAfterFirst, len(fr.calls))
	}
	// refresh=1 forces rediscovery
	r3 := do("GET", "/analyze?hostId=h1&range=1h&refresh=1")
	var a3 AnalyzeResponse
	_ = json.Unmarshal(r3.Body.Bytes(), &a3)
	if a3.Cached || len(fr.calls) == callsAfterFirst {
		t.Fatalf("refresh should bypass cache")
	}
	// clear-cache
	rc := do("POST", "/clear-cache")
	if rc.Code != 200 {
		t.Fatalf("clear-cache=%d", rc.Code)
	}
	r4 := do("GET", "/analyze?hostId=h1&range=1h")
	var a4 AnalyzeResponse
	_ = json.Unmarshal(r4.Body.Bytes(), &a4)
	if a4.Cached {
		t.Fatal("cache should be cleared")
	}

	// error cases
	if rr := do("GET", "/analyze?hostId=h1&range=3d"); rr.Code != 400 {
		t.Fatalf("bad range=%d", rr.Code)
	}
	if rr := do("GET", "/analyze?hostId=h1&source=bad"); rr.Code != 400 {
		t.Fatalf("bad source=%d", rr.Code)
	}
	if rr := do("GET", "/analyze?hostId=h1&limit=0"); rr.Code != 400 {
		t.Fatalf("bad limit=%d", rr.Code)
	}
	if rr := do("GET", "/analyze"); rr.Code != 400 {
		t.Fatalf("missing hostId=%d", rr.Code)
	}
	if rr := do("GET", "/analyze?hostId=nope"); rr.Code != 404 {
		t.Fatalf("unknown host=%d", rr.Code)
	}
	for _, lf := range []string{"../../etc/passwd", "/etc/passwd", "/var/log/nginx/secret.log"} {
		rr := do("GET", "/analyze?hostId=h1&logFile="+lf)
		if rr.Code != 400 {
			t.Fatalf("illegal logFile %q expected 400 got %d (%s)", lf, rr.Code, rr.Body.String())
		}
		rr2 := do("GET", "/errors?hostId=h1&logFile="+lf)
		if rr2.Code != 400 {
			t.Fatalf("illegal logFile %q on /errors expected 400 got %d", lf, rr2.Code)
		}
	}
	// site not in config → 400
	if rr := do("GET", "/analyze?hostId=h1&site=unknown"); rr.Code != 400 {
		t.Fatalf("unknown site=%d", rr.Code)
	}
	// sources endpoint
	rs := do("GET", "/logs/sources?hostId=h1")
	if rs.Code != 200 {
		t.Fatalf("sources=%d", rs.Code)
	}
	var srcResp SourcesResult
	_ = json.Unmarshal(rs.Body.Bytes(), &srcResp)
	if len(srcResp.AccessLogs) != 1 || !srcResp.Available {
		t.Fatalf("sources resp=%+v", srcResp)
	}
	// errors endpoint
	re := do("GET", "/errors?hostId=h1&range=24h&limit=10")
	if re.Code != 200 {
		t.Fatalf("errors=%d %s", re.Code, re.Body.String())
	}
	var errResp ErrorSummary
	_ = json.Unmarshal(re.Body.Bytes(), &errResp)
	if !errResp.Available || errResp.Range != "24h" {
		t.Fatalf("errors resp=%+v", errResp)
	}
	// root info + 404
	if rr := do("GET", "/"); rr.Code != 200 {
		t.Fatalf("root=%d", rr.Code)
	}
	if rr := do("GET", "/nope"); rr.Code != 404 {
		t.Fatalf("unknown route=%d", rr.Code)
	}
}

func TestCollectMultipleAccessLogs(t *testing.T) {
	now := time.Now().UTC()
	ts := now.Add(-1 * time.Minute).Format(accessTimeLayout)
	fr := &fakeRunner{
		configDump: "# configuration file /etc/nginx/nginx.conf:\nhttp { access_log /var/log/nginx/access.log; error_log /var/log/nginx/error.log; }\n# configuration file /etc/nginx/sites-enabled/a:\nserver { access_log /var/log/nginx/a.access.log; }\n",
		files: map[string]string{
			"/var/log/nginx/access.log":   fmt.Sprintf("1.1.1.1 - - [%s] \"GET / HTTP/1.1\" 200 10 \"-\" \"curl/8.0\"\n", ts),
			"/var/log/nginx/a.access.log": fmt.Sprintf("2.2.2.2 - - [%s] \"GET /a HTTP/1.1\" 200 20 \"-\" \"Googlebot/2.1\"\n", ts),
		},
	}
	cache := NewCache(10 * time.Second)
	settings := Settings{MaxLines: 100, MaxBytes: 1 << 20, MaxLogFile: 16}
	col, err := CollectAccess(fr, cache, "h1", "", "", settings, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(col.SourcePath) != 2 || len(col.Entries) != 2 || !col.Available {
		t.Fatalf("collection=%+v", col)
	}
	spec, _ := ParseRange("1h")
	res := Analyze(col.Entries, col.LinesSkip, AnalyzeOptions{Range: spec, Now: now, Source: "all", Paths: col.SourcePath})
	if res.TotalRequests != 2 || res.UniqueVisitors != 2 {
		t.Fatalf("merged analyze: total=%d uv=%d", res.TotalRequests, res.UniqueVisitors)
	}
}

// TestDiscoverFallbackFilesMode ensures the files-mode parser works when
// `nginx -T` is unavailable.
func TestParseDiscoverFilesMode(t *testing.T) {
	dump := "\n# configuration file /etc/nginx/nginx.conf:\nhttp {\n access_log /var/log/nginx/x.log;\n}\n# configuration file /etc/nginx/sites-enabled/s:\nserver { access_log /var/log/nginx/s.log; }\n"
	out := "NEBULA_MODE=files\nNEBULA_ENC=gzip\nNEBULA_DISCOVER_BEGIN\n" + encodeGzipB64(dump) + "\nNEBULA_DISCOVER_END\n"
	cfg, err := ParseDiscoverOutput(out)
	if err != nil {
		t.Fatal(err)
	}
	access, _ := ResolveLogsFromFiles(cfg)
	if len(access) != 2 || access[1].Path != "/var/log/nginx/s.log" {
		t.Fatalf("access=%+v", access)
	}
}

var _ = http.MethodGet
