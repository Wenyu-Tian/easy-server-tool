package wenyubots

import (
	"strings"
	"testing"
	"time"
)

func TestRedactPatternsTokens(t *testing.T) {
	cases := []struct {
		name string
		in   string
		leak string
	}{
		{"anthropic", "key sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 here", "sk-ant-api03"},
		{"openai", "sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", "sk-proj"},
		{"github classic", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_abcdef"},
		{"github pat", "github_pat_11ABCDEFG_abcdefghijklmnopqrstuvwxyz", "github_pat_"},
		{"slack", "xoxb-1234567890-abcdefghijkl", "xoxb-1234"},
		{"aws", "AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"},
		{"bearer", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz.0123456789", "abcdefghijklmnopqrstuvwxyz"},
		{"worker", "WENYU_TOKEN=wy_abcdefghijklmnopqrstuvwxyz012345", "wy_abcdefgh"},
	}
	for _, tc := range cases {
		out := RedactPatterns(tc.in)
		if strings.Contains(out, tc.leak) {
			t.Errorf("%s: RedactPatterns(%q) = %q still leaks %q", tc.name, tc.in, out, tc.leak)
		}
		if !strings.Contains(out, "[REDACTED]") {
			t.Errorf("%s: RedactPatterns(%q) = %q, want [REDACTED]", tc.name, tc.in, out)
		}
	}
	if got := RedactPatterns("普通文本 hello 123"); got != "普通文本 hello 123" {
		t.Errorf("plain text altered: %q", got)
	}
	if got := RedactPatterns(""); got != "" {
		t.Errorf("empty = %q", got)
	}
}

func TestSanitizeTerminalStripsANSIAndControls(t *testing.T) {
	in := "\x1b[31mred\x1b[0m normal\n\tline2\r\n\x07bell\x00nul\x1b]8;;https://evil.example\x07link\x1b]8;;\x07\x1b]52;c;ZWJj\x07after"
	out := SanitizeTerminal(in)
	for _, bad := range []string{"\x1b", "\x07", "\x00", "\r", "evil.example", "ZWJj", "8;;"} {
		if strings.Contains(out, bad) {
			t.Errorf("SanitizeTerminal left %q in %q", bad, out)
		}
	}
	if !strings.Contains(out, "red normal\n\tline2") || !strings.Contains(out, "bellnul") || !strings.Contains(out, "linkafter") {
		t.Errorf("SanitizeTerminal lost visible text: %q", out)
	}
	// Ordinary newlines and tabs survive.
	if got := SanitizeTerminal("a\nb\tc"); got != "a\nb\tc" {
		t.Errorf("newline/tab not preserved: %q", got)
	}
}

func TestRedactTextMethod(t *testing.T) {
	a := &App{}
	a.secrets = newSecretBox(a)
	long := "super-secret-value-123456"
	a.secrets.Register(long)
	raw := "\x1b[1musing " + long + " and sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV and password=hunter2\x1b[0m"
	out := a.redactText(raw)
	for _, leak := range []string{long, "sk-ant-api03", "hunter2", "\x1b"} {
		if strings.Contains(out, leak) {
			t.Errorf("redactText leaked %q: %q", leak, out)
		}
	}
	if !strings.Contains(out, "using") || !strings.Contains(out, "and") {
		t.Errorf("redactText lost text: %q", out)
	}
	// Nil App and nil secrets must be safe.
	var nilApp *App
	if got := nilApp.redactText("hello"); got != "hello" {
		t.Errorf("nil app redactText = %q", got)
	}
	var nilBox *SecretBox
	if got := nilBox.ReplaceLiterals("abc"); got != "abc" {
		t.Errorf("nil box ReplaceLiterals = %q", got)
	}
}

func TestSecretBoxRegisterAndReplace(t *testing.T) {
	box := newSecretBox(nil)
	box.Register("")
	box.Register("ab") // too short to be replaced safely
	box.Register("secret-token-abcdef")
	box.Register("secret-token-abcdef-extra")
	out := box.ReplaceLiterals("x=secret-token-abcdef-extra y=secret-token-abcdef z=ab")
	if strings.Contains(out, "secret-token-abcdef") {
		t.Errorf("literals not replaced: %q", out)
	}
	if !strings.Contains(out, "z=ab") {
		t.Errorf("short value should not be replaced: %q", out)
	}
	if got := box.ReplaceLiterals("no secrets here"); got != "no secrets here" {
		t.Errorf("unrelated text altered: %q", got)
	}
}

func TestSecretHintAndFingerprint(t *testing.T) {
	if got := w5SecretHint("abcdefgh"); got != "…efgh" {
		t.Errorf("hint = %q", got)
	}
	if got := w5SecretHint("abc"); got != "…abc" {
		t.Errorf("short hint = %q", got)
	}
	fp := w5SecretFingerprint("value")
	if len(fp) != 12 {
		t.Errorf("fingerprint len = %d (%q)", len(fp), fp)
	}
	if fp == w5SecretFingerprint("value2") {
		t.Errorf("fingerprints collided")
	}
}

func w5UnixTime(sec int64) time.Time { return time.Unix(sec, 0) }

func TestVerifyWebhook(t *testing.T) {
	secret := "whsec_testsecret"
	body := []byte(`{"message":"hello"}`)
	now := int64(1_700_000_000)
	ts := "1700000000"
	sig := webhookSignatureHeader(secret, ts, body)
	if !strings.HasPrefix(sig, "sha256=") {
		t.Fatalf("signature header format: %q", sig)
	}
	at := w5UnixTime(now)
	if err := VerifyWebhook(secret, ts, sig, body, at); err != nil {
		t.Fatalf("valid webhook rejected: %v", err)
	}
	// Wrong signature.
	if err := VerifyWebhook(secret, ts, "sha256="+strings.Repeat("0", 64), body, at); err == nil {
		t.Errorf("wrong signature accepted")
	}
	// Tampered body.
	if err := VerifyWebhook(secret, ts, sig, []byte(`{"message":"evil"}`), at); err == nil {
		t.Errorf("tampered body accepted")
	}
	// Wrong secret.
	if err := VerifyWebhook("other", ts, sig, body, at); err == nil {
		t.Errorf("wrong secret accepted")
	}
	// Stale timestamp (>300s).
	if err := VerifyWebhook(secret, ts, sig, body, w5UnixTime(now+301)); err == nil {
		t.Errorf("stale timestamp accepted")
	}
	// Future timestamp beyond skew.
	if err := VerifyWebhook(secret, ts, sig, body, w5UnixTime(now-301)); err == nil {
		t.Errorf("far-future timestamp accepted")
	}
	// Boundary ±300s is still accepted.
	if err := VerifyWebhook(secret, ts, sig, body, w5UnixTime(now+300)); err != nil {
		t.Errorf("boundary timestamp rejected: %v", err)
	}
	// Missing/bad prefix.
	if err := VerifyWebhook(secret, ts, strings.TrimPrefix(sig, "sha256="), body, at); err == nil {
		t.Errorf("missing sha256= prefix accepted")
	}
	if err := VerifyWebhook(secret, ts, "md5="+strings.TrimPrefix(sig, "sha256="), body, at); err == nil {
		t.Errorf("wrong prefix accepted")
	}
	// Bad timestamp.
	if err := VerifyWebhook(secret, "not-a-number", sig, body, at); err == nil {
		t.Errorf("non-numeric timestamp accepted")
	}
	if err := VerifyWebhook(secret, "", sig, body, at); err == nil {
		t.Errorf("empty timestamp accepted")
	}
	if err := VerifyWebhook("", ts, sig, body, at); err == nil {
		t.Errorf("empty secret accepted")
	}
}

func TestWebhookDeliveryDedupe(t *testing.T) {
	c := &deliveryCache{seen: map[string]time.Time{}}
	now := w5UnixTime(1_700_000_000)
	if c.seenRecently("k1", now) {
		t.Fatalf("first delivery flagged duplicate")
	}
	if !c.seenRecently("k1", now.Add(10*time.Second)) {
		t.Fatalf("second delivery within 24h not flagged")
	}
	// Different key is independent.
	if c.seenRecently("k2", now) {
		t.Fatalf("other key flagged duplicate")
	}
	// Expired entry is accepted again.
	if c.seenRecently("k1", now.Add(25*time.Hour)) {
		t.Fatalf("delivery after TTL still flagged")
	}
	// Bounded map never exceeds the cap.
	big := &deliveryCache{seen: map[string]time.Time{}}
	for i := 0; i < webhookDedupeMaxEntries+50; i++ {
		big.seenRecently(w5RandomHex(4), now)
	}
	if len(big.seen) > webhookDedupeMaxEntries {
		t.Fatalf("dedupe cache grew to %d > %d", len(big.seen), webhookDedupeMaxEntries)
	}
}

func TestNormalizeDecision(t *testing.T) {
	cases := []struct {
		answer map[string]any
		want   string
	}{
		{map[string]any{"choice": "allow"}, "allow"},
		{map[string]any{"choice": "approve"}, "allow"},
		{map[string]any{"choice": "允许"}, "allow"},
		{map[string]any{"choice": "deny"}, "deny"},
		{map[string]any{"choice": "拒绝"}, "deny"},
		{map[string]any{"choice": "reject"}, "deny"},
		{map[string]any{"text": "禁止执行"}, "deny"},
		{map[string]any{"text": "允许执行"}, "allow"},
		{map[string]any{"decision": "denied"}, "deny"},
		{map[string]any{"choice": "maybe"}, ""},
		{map[string]any{}, ""},
		{nil, ""},
	}
	for _, tc := range cases {
		if got := w5NormalizeDecision(tc.answer); got != tc.want {
			t.Errorf("w5NormalizeDecision(%v) = %q, want %q", tc.answer, got, tc.want)
		}
	}
}

func TestParseRemember(t *testing.T) {
	present, scope, ttl, uses := w5ParseRemember(map[string]any{"scope": "bot", "ttlMs": float64(60000), "maxUses": float64(3)})
	if !present || scope != "bot" || ttl != 60000 || uses != 3 {
		t.Errorf("map remember = %v %q %d %d", present, scope, ttl, uses)
	}
	present, scope, _, _ = w5ParseRemember("bot_host")
	if !present || scope != "bot_host" {
		t.Errorf("string remember = %v %q", present, scope)
	}
	if present, _, _, _ := w5ParseRemember("none"); present {
		t.Errorf("none remember should be absent")
	}
	if present, _, _, _ := w5ParseRemember(false); present {
		t.Errorf("false remember should be absent")
	}
	present, scope, _, _ = w5ParseRemember(true)
	if !present || scope != "bot" {
		t.Errorf("bool remember = %v %q", present, scope)
	}
	if present, _, _, _ := w5ParseRemember(nil); present {
		t.Errorf("nil remember should be absent")
	}
}
