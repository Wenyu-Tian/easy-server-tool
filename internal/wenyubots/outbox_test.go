package wenyubots

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestWebhookSignature(t *testing.T) {
	// RFC 4231 test case 1: key = 20 bytes of 0x0b, data = "Hi There".
	key := strings.Repeat("\x0b", 20)
	got := webhookSignature(key, []byte("Hi There"))
	want := "sha256=b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
	if got != want {
		t.Fatalf("webhookSignature RFC4231 = %q, want %q", got, want)
	}

	got2 := webhookSignature("s3cr3t", []byte(`{"event":"notify.test"}`))
	want2 := "sha256=047be3b5fca981053d46c55c56c288e5aec70e74b41f126f40c8419ac4e63775"
	if got2 != want2 {
		t.Fatalf("webhookSignature fixed vector = %q, want %q", got2, want2)
	}
	if !strings.HasPrefix(got2, "sha256=") || len(got2) != len("sha256=")+64 {
		t.Fatalf("unexpected signature format: %q", got2)
	}
	// Different secret must yield a different signature.
	if webhookSignature("other", []byte(`{"event":"notify.test"}`)) == got2 {
		t.Fatal("signature must depend on secret")
	}
}

func TestNextBackoff(t *testing.T) {
	cases := []struct {
		attempts int
		want     time.Duration
	}{
		{0, time.Second},
		{1, time.Second},
		{2, 5 * time.Second},
		{3, 30 * time.Second},
		{4, 30 * time.Second},
		{10, 30 * time.Second},
	}
	for _, c := range cases {
		if got := nextBackoff(c.attempts); got != c.want {
			t.Errorf("nextBackoff(%d) = %v, want %v", c.attempts, got, c.want)
		}
	}
}

func TestRetryBackoff(t *testing.T) {
	cases := []struct {
		attempt int
		want    time.Duration
	}{
		{0, time.Second},
		{1, time.Second},
		{2, 4 * time.Second},
		{3, 15 * time.Second},
		{5, 15 * time.Second},
	}
	for _, c := range cases {
		if got := retryBackoff(c.attempt); got != c.want {
			t.Errorf("retryBackoff(%d) = %v, want %v", c.attempt, got, c.want)
		}
	}
}

func TestParseReportError(t *testing.T) {
	cases := []struct {
		name     string
		raw      string
		wantCode string
		wantMsg  string
	}{
		{"object", `{"code":"permanent","message":"删除失败"}`, "permanent", "删除失败"},
		{"string", `"something broke"`, "", "something broke"},
		{"null", `null`, "", ""},
		{"empty", ``, "", ""},
		{"missing", `{"code":"auth"}`, "auth", ""},
		{"garbage", `12345`, "", ""},
	}
	for _, c := range cases {
		code, msg := parseReportError(json.RawMessage(c.raw))
		if code != c.wantCode || msg != c.wantMsg {
			t.Errorf("%s: parseReportError(%s) = (%q,%q), want (%q,%q)", c.name, c.raw, code, msg, c.wantCode, c.wantMsg)
		}
	}
}

func TestReportHasID(t *testing.T) {
	report := `{"reportId":"rep_1","outcome":"succeeded"}`
	if !reportHasID(report, "rep_1") {
		t.Fatal("expected matching reportId")
	}
	if reportHasID(report, "rep_2") {
		t.Fatal("unexpected match for different reportId")
	}
	if reportHasID(report, "") {
		t.Fatal("empty reportId must never match")
	}
	if reportHasID("", "rep_1") || reportHasID("not-json", "rep_1") {
		t.Fatal("empty/invalid stored report must not match")
	}
}

func TestReportRetryable(t *testing.T) {
	notRetryable := []string{"permanent", "delete_failed", "auth", "AUTH", " permanent "}
	for _, c := range notRetryable {
		if reportRetryable(c) {
			t.Errorf("reportRetryable(%q) = true, want false", c)
		}
	}
	retryable := []string{"", "timeout", "rate_limited", "worker_spawn_failed", "verification_failed"}
	for _, c := range retryable {
		if !reportRetryable(c) {
			t.Errorf("reportRetryable(%q) = false, want true", c)
		}
	}
}

func TestWorkerRateLimiter(t *testing.T) {
	rl := newWorkerRateLimiter(3, time.Minute)
	t0 := time.Unix(1700000000, 0)
	for i := 0; i < 3; i++ {
		if !rl.allow("dsp_1", t0.Add(time.Duration(i)*time.Second)) {
			t.Fatalf("request %d should be allowed", i+1)
		}
	}
	if rl.allow("dsp_1", t0.Add(4*time.Second)) {
		t.Fatal("4th request within window should be rate limited")
	}
	// A different dispatch has its own bucket.
	if !rl.allow("dsp_2", t0.Add(4*time.Second)) {
		t.Fatal("other dispatch should not be limited")
	}
	// After the window slides past the old hits, the bucket allows a fresh burst.
	base := t0.Add(200 * time.Second)
	for i := 0; i < 3; i++ {
		if !rl.allow("dsp_1", base.Add(time.Duration(i)*100*time.Millisecond)) {
			t.Fatalf("request %d after quiet window should be allowed", i+1)
		}
	}
	if rl.allow("dsp_1", base.Add(400*time.Millisecond)) {
		t.Fatal("4th request in fresh burst should be rate limited")
	}
}

func TestFormatProgressLine(t *testing.T) {
	line := w4FormatProgressLine("2026-01-01T00:00:00.000Z", "build", "compiling")
	if line != "\n[2026-01-01T00:00:00.000Z] phase=build compiling\n" {
		t.Fatalf("unexpected progress line: %q", line)
	}
	line = w4FormatProgressLine("ts", "", "hello")
	if line != "\n[ts] hello\n" {
		t.Fatalf("unexpected progress line: %q", line)
	}
}

func TestNotifyChannelMatching(t *testing.T) {
	all := NotifyChannel{ID: "c1", Events: nil}
	if !notifyChannelMatches(all, "needs.created") {
		t.Fatal("empty events should match all")
	}
	sel := NotifyChannel{ID: "c2", Events: []string{"needs.created", "run.failed"}}
	if !notifyChannelMatches(sel, "needs.created") || !notifyChannelMatches(sel, "run.failed") {
		t.Fatal("selected events should match")
	}
	if notifyChannelMatches(sel, "notify.test") {
		t.Fatal("unselected event must not match")
	}
	wild := NotifyChannel{ID: "c3", Events: []string{"*"}}
	if !notifyChannelMatches(wild, "anything") {
		t.Fatal("wildcard should match")
	}
	if got := w4CleanEventNames([]string{" a ", "", "a", "b", " b "}); len(got) != 2 || got[0] != "a" || got[1] != "b" {
		t.Fatalf("w4CleanEventNames = %v", got)
	}
}

func TestMaskChannels(t *testing.T) {
	in := []NotifyChannel{{ID: "c1", Name: "hook", Type: "webhook", URL: "http://x", Secret: "enc:v1:abc", Enabled: true}}
	out := w4MaskChannels(in)
	if len(out) != 1 {
		t.Fatalf("len = %d", len(out))
	}
	if out[0].Secret != "" {
		t.Fatal("masked channel must not expose secret")
	}
	if !out[0].HasSecret {
		t.Fatal("masked channel should report hasSecret")
	}
	if in[0].Secret != "enc:v1:abc" {
		t.Fatal("w4MaskChannels must not mutate input secret")
	}
}
