package servershield

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
	_ "time/tzdata"
)

func TestParseAuthLogSampleLines(t *testing.T) {
	text := `Dec 21 12:00:01 web1 sshd[1001]: Accepted password for root from 1.2.3.4 port 5542 ssh2
Dec 21 12:00:02 web1 sshd[1002]: Accepted publickey for ubuntu from 5.6.7.8 port 44321 ssh2: ED25519 SHA256:abcdef
Dec 21 12:00:03 web1 sshd[1003]: Failed password for root from 9.9.9.9 port 1234 ssh2
Dec 21 12:00:04 web1 sshd[1004]: Failed password for invalid user admin from 8.8.8.8 port 2222 ssh2
Dec 21 12:00:08 web1 sshd[1005]: Invalid user oracle from 7.7.7.7 port 3333
Dec 21 12:00:09 web1 sshd[1005]: Failed password for invalid user oracle from 7.7.7.7 port 3333 ssh2
Dec 21 12:00:11 web1 sshd[1006]: Invalid user probe from 6.6.6.6 port 4444
Dec 21 12:00:12 web1 sshd[1006]: Failed password for invalid user probe from 6.6.6.6 port 4444 ssh2
Dec 21 12:00:20 web1 sshd[1006]: Connection closed by invalid user probe 6.6.6.6 port 4444 [preauth]
Dec 21 12:00:30 web1 sshd[1007]: Connection closed by authenticating user root 3.3.3.3 port 5555 [preauth]
Dec 21 12:00:31 web1 sshd[1008]: Disconnected from authenticating user deploy 4.4.4.4 port 6666 [preauth]
Dec 21 12:00:40 web1 sshd[1009]: error: maximum authentication attempts exceeded for root from 2.2.2.2 port 7777 ssh2 [preauth]
Dec 21 12:00:50 web1 sshd[1010]: pam_unix(sshd:auth): authentication failure; logname= uid=0 euid=0 tty=ssh ruser= rhost=10.0.0.9  user=root
Dec 21 12:01:00 web1 sshd[1011]: Accepted keyboard-interactive/pam for alice from 11.0.0.1 port 8888 ssh2
Dec 21 12:01:05 web1 sshd[1012]: Failed none for bob from 12.0.0.2 port 9999 ssh2
Dec 21 12:01:10 web1 CRON[999]: pam_unix(cron:session): session opened for user root
this line is noise
Dec 21 12:01:20 web1 sshd-session[1013]: Accepted publickey for carol from 13.0.0.3 port 2223 ssh2: RSA SHA256:xyz
`
	recs := ParseAuthLog(text, 2026)
	if len(recs) != 14 {
		for i, r := range recs {
			t.Logf("[%d] %+v", i, r)
		}
		t.Fatalf("got %d records, want 14", len(recs))
	}
	find := func(kind, user string) *SSHLoginRecord {
		for i := range recs {
			if recs[i].Status == kind && recs[i].User == user {
				return &recs[i]
			}
		}
		return nil
	}
	// Accepted password
	r := find("success", "root")
	if r == nil || r.IP != "1.2.3.4" || r.Port != 5542 || r.AuthMethod != "password" {
		t.Errorf("accepted password record = %+v", r)
	}
	if r != nil {
		wantTS, ok := parseAuthTimestamp("Dec 21 12:00:01", 2026, time.Local)
		if !ok || r.TS != wantTS.UTC().Format(time.RFC3339) {
			t.Errorf("ts = %q, want %q (local Dec 21 12:00:01 converted to UTC)", r.TS, wantTS.UTC().Format(time.RFC3339))
		}
	}
	// Accepted publickey
	r = find("success", "ubuntu")
	if r == nil || r.AuthMethod != "publickey" || r.Port != 44321 {
		t.Errorf("accepted publickey record = %+v", r)
	}
	// keyboard-interactive
	r = find("success", "alice")
	if r == nil || r.AuthMethod != "keyboard-interactive" {
		t.Errorf("keyboard-interactive record = %+v", r)
	}
	// sshd-session prefix works
	if find("success", "carol") == nil {
		t.Errorf("sshd-session line not parsed")
	}
	// Failed password for root
	var rootFailed int
	for _, rec := range recs {
		if rec.Status == "failed" && rec.User == "root" && rec.IP == "9.9.9.9" {
			rootFailed++
			if rec.Port != 1234 || rec.AuthMethod != "password" {
				t.Errorf("failed password root record = %+v", rec)
			}
		}
	}
	if rootFailed != 1 {
		t.Errorf("root failed count = %d, want 1", rootFailed)
	}
	// Invalid user + following Failed password deduped: oracle and probe each appear once,
	// keeping the Failed password record (method password).
	for _, u := range []string{"oracle", "probe"} {
		n := 0
		for _, rec := range recs {
			if rec.User == u && rec.Status == "failed" && rec.AuthMethod == "password" {
				n++
			} else if rec.User == u && rec.Status == "failed" && rec.AuthMethod == "" && rec.IP == "6.6.6.6" && rec.Port == 4444 && strings.HasPrefix(rec.Raw, "Dec 21 12:00:11") {
				t.Errorf("invalid-user line for %s was not deduped", u)
			}
		}
		if n != 1 {
			t.Errorf("user %s failed-password count = %d, want 1", u, n)
		}
	}
	// admin (invalid user, no separate invalid line)
	r = find("failed", "admin")
	if r == nil || r.IP != "8.8.8.8" || r.Port != 2222 {
		t.Errorf("invalid user admin record = %+v", r)
	}
	// Connection closed by authenticating user
	var closedAuth *SSHLoginRecord
	for i := range recs {
		if recs[i].Status == "failed" && recs[i].User == "root" && recs[i].IP == "3.3.3.3" {
			closedAuth = &recs[i]
		}
	}
	if closedAuth == nil || closedAuth.Port != 5555 {
		t.Errorf("Connection closed by authenticating user record = %+v", closedAuth)
	}
	// Disconnected from authenticating user
	var disc *SSHLoginRecord
	for i := range recs {
		if recs[i].User == "deploy" && recs[i].Status == "failed" {
			disc = &recs[i]
		}
	}
	if disc == nil || disc.IP != "4.4.4.4" || disc.Port != 6666 {
		t.Errorf("Disconnected from authenticating user record = %+v", disc)
	}
	// maximum authentication attempts exceeded
	var maxAtt *SSHLoginRecord
	for i := range recs {
		if recs[i].User == "root" && recs[i].IP == "2.2.2.2" {
			maxAtt = &recs[i]
		}
	}
	if maxAtt == nil || maxAtt.Status != "failed" || maxAtt.Port != 7777 {
		t.Errorf("maximum attempts record = %+v", maxAtt)
	}
	// pam_unix authentication failure
	var pam *SSHLoginRecord
	for i := range recs {
		if recs[i].User == "root" && recs[i].IP == "10.0.0.9" {
			pam = &recs[i]
		}
	}
	if pam == nil || pam.Status != "failed" {
		t.Errorf("pam auth failure record = %+v", pam)
	}
	// Failed none for bob
	r = find("failed", "bob")
	if r == nil || r.IP != "12.0.0.2" || r.Port != 9999 || r.AuthMethod != "none" {
		t.Errorf("Failed none record = %+v", r)
	}
	// raw truncated to <= 400
	for _, rec := range recs {
		if len(rec.Raw) > 400 {
			t.Errorf("raw too long: %d", len(rec.Raw))
		}
	}
}

func TestParseAuthLogInvalidUserNotDedupedBeyond2s(t *testing.T) {
	text := `Dec 21 12:00:00 web1 sshd[500]: Invalid user slow from 5.5.5.5 port 1000
Dec 21 12:00:05 web1 sshd[500]: Failed password for invalid user slow from 5.5.5.5 port 1000 ssh2`
	recs := ParseAuthLog(text, 2026)
	if len(recs) != 2 {
		t.Errorf("got %d records, want 2 (no dedupe beyond 2s): %+v", len(recs), recs)
	}
	// Different pid is never deduped.
	text2 := `Dec 21 12:00:00 web1 sshd[500]: Invalid user slow from 5.5.5.5 port 1000
Dec 21 12:00:00 web1 sshd[501]: Failed password for invalid user slow from 5.5.5.5 port 1000 ssh2`
	if recs2 := ParseAuthLog(text2, 2026); len(recs2) != 2 {
		t.Errorf("different pid got %d records, want 2", len(recs2))
	}
}

func TestParseAuthLogISOFormat(t *testing.T) {
	text := `2026-12-21T09:15:00+0800 web1 sshd[2001]: Accepted publickey for root from 203.0.113.5 port 40000 ssh2: RSA SHA256:abc
2026-12-21T09:15:05.123456+08:00 web1 sshd[2002]: Failed password for root from 198.51.100.7 port 50000 ssh2
2026-12-21T01:15:10Z web1 sshd[2003]: Failed password for invalid user test from 198.51.100.8 port 50001 ssh2`
	recs := ParseAuthLog(text, 2026)
	if len(recs) != 3 {
		t.Fatalf("got %d records, want 3: %+v", len(recs), recs)
	}
	if recs[0].User != "root" || recs[0].Status != "success" || recs[0].IP != "203.0.113.5" {
		t.Errorf("rec0 = %+v", recs[0])
	}
	// +0800 is converted to UTC: 09:15+08 => 01:15Z
	if !strings.HasPrefix(recs[0].TS, "2026-12-21T01:15:00") {
		t.Errorf("rec0 ts = %q, want UTC 2026-12-21T01:15:00Z", recs[0].TS)
	}
	if recs[1].IP != "198.51.100.7" || recs[2].User != "test" {
		t.Errorf("ISO records wrong: %+v", recs)
	}
}

func TestParseAuthLogYearRollover(t *testing.T) {
	// "Dec 21" viewed in a January: December is after current month, so year-1.
	now := time.Now()
	month := "Dec"
	if now.Month() == time.December {
		month = "Jan"
	}
	// Just verify parsing produces a valid RFC3339 timestamp with year logic applied.
	line := fmt.Sprintf("%s 21 12:00:00 web1 sshd[1]: Accepted password for root from 1.2.3.4 port 22 ssh2\n", month)
	recs := ParseAuthLog(line, now.Year())
	if len(recs) != 1 {
		t.Fatalf("got %d records, want 1", len(recs))
	}
	if _, err := time.Parse(time.RFC3339, recs[0].TS); err != nil {
		t.Errorf("ts %q not RFC3339: %v", recs[0].TS, err)
	}
}

func TestStatsForAggregation(t *testing.T) {
	loc := time.FixedZone("UTC+8", 8*3600)
	now := time.Date(2026, 12, 21, 15, 30, 0, 0, loc)
	mk := func(ts time.Time, status, ip, user string) SSHLoginRecord {
		return SSHLoginRecord{TS: ts.UTC().Format(time.RFC3339), Status: status, IP: ip, User: user}
	}
	recs := []SSHLoginRecord{
		// today (local)
		mk(time.Date(2026, 12, 21, 9, 0, 0, 0, loc), "success", "1.1.1.1", "root"),
		mk(time.Date(2026, 12, 21, 9, 5, 0, 0, loc), "failed", "2.2.2.2", "root"),
		mk(time.Date(2026, 12, 21, 10, 0, 0, 0, loc), "failed", "2.2.2.2", "root"),
		mk(time.Date(2026, 12, 21, 14, 0, 0, 0, loc), "failed", "2.2.2.2", "admin"),
		mk(time.Date(2026, 12, 21, 14, 30, 0, 0, loc), "success", "1.1.1.1", "ubuntu"),
		// yesterday
		mk(time.Date(2026, 12, 20, 23, 59, 0, 0, loc), "success", "3.3.3.3", "root"),
		mk(time.Date(2026, 12, 20, 8, 0, 0, 0, loc), "failed", "4.4.4.4", "oracle"),
		// 6 days ago (inside last 7d)
		mk(time.Date(2026, 12, 15, 12, 0, 0, 0, loc), "success", "5.5.5.5", "root"),
		mk(time.Date(2026, 12, 15, 12, 1, 0, 0, loc), "failed", "4.4.4.4", "oracle"),
		// 8 days ago (outside last 7d and today/yesterday)
		mk(time.Date(2026, 12, 13, 12, 0, 0, 0, loc), "failed", "6.6.6.6", "test"),
		// tomorrow (outside today/yesterday/last7d? tomorrow is before tomorrowStart -> not counted in last7d)
		mk(time.Date(2026, 12, 22, 1, 0, 0, 0, loc), "failed", "7.7.7.7", "future"),
	}
	st := statsFor(recs, now)

	if st.SuccessTotal != 4 {
		t.Errorf("SuccessTotal = %d, want 4", st.SuccessTotal)
	}
	if st.FailedTotal != 7 {
		t.Errorf("FailedTotal = %d, want 7", st.FailedTotal)
	}
	if st.Today.Success != 2 || st.Today.Failed != 3 {
		t.Errorf("Today = %+v, want {2 3}", st.Today)
	}
	if st.Yesterday.Success != 1 || st.Yesterday.Failed != 1 {
		t.Errorf("Yesterday = %+v, want {1 1}", st.Yesterday)
	}
	// last7d: today (5) + yesterday (2) + 6 days ago (2) = 9; tomorrow excluded.
	if st.Last7d.Success != 4 || st.Last7d.Failed != 5 {
		t.Errorf("Last7d = %+v, want {4 5}", st.Last7d)
	}
	if len(st.Hourly) != 24 {
		t.Fatalf("Hourly len = %d, want 24", len(st.Hourly))
	}
	if st.Hourly[9].Success != 1 || st.Hourly[9].Failed != 1 {
		t.Errorf("Hourly[9] = %+v, want {1 1}", st.Hourly[9])
	}
	if st.Hourly[10].Failed != 1 || st.Hourly[14].Failed != 1 || st.Hourly[14].Success != 1 {
		t.Errorf("Hourly buckets wrong: %+v %+v", st.Hourly[10], st.Hourly[14])
	}
	for i, h := range st.Hourly {
		if h.Hour != i {
			t.Errorf("Hourly[%d].Hour = %d", i, h.Hour)
		}
	}
	// top failed IPs: 2.2.2.2=3, 4.4.4.4=2, then 6.6.6.6, 7.7.7.7, 2.2.2.2, ? ...
	if len(st.TopFailedIps) == 0 || st.TopFailedIps[0].IP != "2.2.2.2" || st.TopFailedIps[0].Count != 3 {
		t.Errorf("TopFailedIps[0] = %+v, want 2.2.2.2 x3", st.TopFailedIps)
	}
	if len(st.TopFailedIps) < 2 || st.TopFailedIps[1].IP != "4.4.4.4" || st.TopFailedIps[1].Count != 2 {
		t.Errorf("TopFailedIps[1] = %+v, want 4.4.4.4 x2", st.TopFailedIps)
	}
	if st.TopFailedIps[0].LastAt == "" {
		t.Errorf("TopFailedIps[0].LastAt empty")
	}
	topUser := map[string]int{}
	for _, u := range st.TopFailedUsers {
		topUser[u.User] = u.Count
	}
	if topUser["root"] != 2 || topUser["oracle"] != 2 || topUser["admin"] != 1 {
		t.Errorf("TopFailedUsers = %+v, want root=2 oracle=2 admin=1", st.TopFailedUsers)
	}
}

func TestStatsForLimitsTop10(t *testing.T) {
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	recs := []SSHLoginRecord{}
	for i := 0; i < 15; i++ {
		ip := fmt.Sprintf("10.0.0.%d", i)
		user := fmt.Sprintf("u%02d", i)
		for c := 0; c <= i; c++ {
			recs = append(recs, SSHLoginRecord{TS: now.Add(-time.Hour).Format(time.RFC3339), Status: "failed", IP: ip, User: user})
		}
	}
	st := statsFor(recs, now)
	if len(st.TopFailedIps) != 10 {
		t.Errorf("TopFailedIps len = %d, want 10", len(st.TopFailedIps))
	}
	if len(st.TopFailedUsers) != 10 {
		t.Errorf("TopFailedUsers len = %d, want 10", len(st.TopFailedUsers))
	}
	if st.TopFailedIps[0].IP != "10.0.0.14" || st.TopFailedIps[0].Count != 15 {
		t.Errorf("TopFailedIps[0] = %+v", st.TopFailedIps[0])
	}
	if st.TopFailedUsers[0].User != "u14" || st.TopFailedUsers[0].Count != 15 {
		t.Errorf("TopFailedUsers[0] = %+v", st.TopFailedUsers[0])
	}
}

func TestStatsForEmpty(t *testing.T) {
	st := statsFor(nil, time.Now())
	if len(st.Hourly) != 24 || st.Today.Success != 0 || st.SuccessTotal != 0 {
		t.Errorf("empty stats wrong: %+v", st)
	}
	if st.TopFailedIps == nil || st.TopFailedUsers == nil {
		t.Errorf("empty stats slices should be non-nil for JSON []")
	}
}

func TestLoginStatsFromFakeRootAndHandler(t *testing.T) {
	a := newFakeTestApp(t)
	now := time.Now()
	day := now.Format("2006-01-02")
	ts := now.Format("Jan _2 15:04:05")
	logText := fmt.Sprintf("%s web1 sshd[100]: Accepted password for root from 1.2.3.4 port 5542 ssh2\n"+
		"%s web1 sshd[101]: Failed password for root from 9.9.9.9 port 1234 ssh2\n"+
		"%s web1 sshd[102]: Failed password for invalid user admin from 9.9.9.9 port 1235 ssh2\n",
		ts, ts, ts)
	writeRootFile(t, a.root, "/var/log/auth.log", logText)

	mux := http.NewServeMux()
	a.registerSSH(mux)

	// GET /ssh/stats
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ssh/stats?refresh=1", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /ssh/stats status = %d body=%s", rec.Code, rec.Body.String())
	}
	var st LoginStats
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode stats: %v", err)
	}
	if st.SuccessTotal != 1 || st.FailedTotal != 2 {
		t.Errorf("stats totals = %d/%d, want 1/2", st.SuccessTotal, st.FailedTotal)
	}
	if st.Today.Success != 1 || st.Today.Failed != 2 {
		t.Errorf("today = %+v", st.Today)
	}
	if len(st.Hourly) != 24 {
		t.Errorf("hourly len = %d", len(st.Hourly))
	}
	if len(st.TopFailedIps) != 1 || st.TopFailedIps[0].IP != "9.9.9.9" || st.TopFailedIps[0].Count != 2 {
		t.Errorf("topFailedIps = %+v", st.TopFailedIps)
	}
	// JSON keys are camelCase
	raw := rec.Body.String()
	for _, k := range []string{`"successTotal"`, `"failedTotal"`, `"today"`, `"yesterday"`, `"last7d"`, `"hourly"`, `"topFailedIps"`, `"topFailedUsers"`} {
		if !strings.Contains(raw, k) {
			t.Errorf("stats JSON missing key %s: %s", k, raw)
		}
	}

	// GET /ssh/logs filters
	cases := []struct {
		query        string
		wantTotal    int
		wantPageSize int
	}{
		{"", 3, 3},
		{"?status=success", 1, 1},
		{"?status=failed", 2, 2},
		{"?user=admin", 1, 1},
		{"?ip=9.9.9.9", 2, 2},
		{"?q=accepted", 1, 1},
		{"?from=" + day + "&to=" + day, 3, 3},
		{"?from=2000-01-01&to=2000-01-02", 0, 0},
		{"?page=1&pageSize=2", 3, 2},
		{"?page=2&pageSize=2", 3, 1},
		{"?page=99&pageSize=2", 3, 0},
	}
	for _, c := range cases {
		r := httptest.NewRecorder()
		mux.ServeHTTP(r, httptest.NewRequest(http.MethodGet, "/ssh/logs"+c.query, nil))
		if r.Code != http.StatusOK {
			t.Fatalf("GET /ssh/logs%s status=%d body=%s", c.query, r.Code, r.Body.String())
		}
		var resp struct {
			Items    []map[string]any `json:"items"`
			Total    int              `json:"total"`
			Page     int              `json:"page"`
			PageSize int              `json:"pageSize"`
		}
		if err := json.Unmarshal(r.Body.Bytes(), &resp); err != nil {
			t.Fatalf("decode logs%s: %v", c.query, err)
		}
		if resp.Total != c.wantTotal {
			t.Errorf("GET /ssh/logs%s total = %d, want %d", c.query, resp.Total, c.wantTotal)
		}
		if len(resp.Items) != c.wantPageSize {
			t.Errorf("GET /ssh/logs%s items = %d, want %d", c.query, len(resp.Items), c.wantPageSize)
		}
		if resp.Page < 1 || resp.PageSize < 1 || resp.PageSize > 500 {
			t.Errorf("GET /ssh/logs%s page/pageSize invalid: %d/%d", c.query, resp.Page, resp.PageSize)
		}
		// raw included by default (verify/前端排查需要), omitted with raw=0
		if !strings.Contains(c.query, "raw=0") {
			for _, it := range resp.Items {
				if _, has := it["raw"]; !has {
					t.Errorf("raw should be present by default in list items")
				}
			}
		}
	}
	// invalid status / date
	for _, q := range []string{"?status=bogus", "?from=notadate", "?to=2026-13-40"} {
		r := httptest.NewRecorder()
		mux.ServeHTTP(r, httptest.NewRequest(http.MethodGet, "/ssh/logs"+q, nil))
		if r.Code != http.StatusBadRequest {
			t.Errorf("GET /ssh/logs%s status = %d, want 400", q, r.Code)
		}
	}
	// newest first: the last line (admin) should be first.
	r := httptest.NewRecorder()
	mux.ServeHTTP(r, httptest.NewRequest(http.MethodGet, "/ssh/logs", nil))
	var resp struct {
		Items []map[string]any `json:"items"`
	}
	_ = json.Unmarshal(r.Body.Bytes(), &resp)
	if len(resp.Items) != 3 || resp.Items[0]["user"] != "admin" {
		t.Errorf("expected newest-first with admin first, got %+v", resp.Items)
	}

	// loginStats(ctx, refresh) API used by S01
	st2, err := a.loginStats(context.Background(), false)
	if err != nil {
		t.Fatalf("loginStats: %v", err)
	}
	if st2.SuccessTotal != 1 || st2.FailedTotal != 2 {
		t.Errorf("loginStats totals = %d/%d", st2.SuccessTotal, st2.FailedTotal)
	}
}

func TestSSHLogsFakeEmpty(t *testing.T) {
	a := newFakeTestApp(t)
	st, err := a.loginStats(context.Background(), true)
	if err != nil {
		t.Fatalf("loginStats on empty root: %v", err)
	}
	if st.SuccessTotal != 0 || st.FailedTotal != 0 || len(st.Hourly) != 24 {
		t.Errorf("unexpected empty stats: %+v", st)
	}
}

func TestParseAuthLogTruncatesRaw(t *testing.T) {
	long := strings.Repeat("x", 600)
	line := "Dec 21 12:00:00 host sshd[1]: Failed password for root from 1.2.3.4 port 22 ssh2 " + long
	recs := ParseAuthLog(line, 2026)
	if len(recs) != 1 {
		t.Fatalf("got %d records, want 1", len(recs))
	}
	if len(recs[0].Raw) > 400 {
		t.Errorf("raw length = %d, want <= 400", len(recs[0].Raw))
	}
}
