package nebulaedeploy

import (
	"net"
	"strings"
	"testing"
	"time"
)

func TestWebhookSignature(t *testing.T) {
	body := []byte(`{"id":"evt_1","type":"deploy.succeeded","data":{"appId":"app_x"}}`)
	sig1 := signWebhookBody("whsec_secret", body)
	sig2 := signWebhookBody("whsec_secret", body)
	if sig1 != sig2 || !strings.HasPrefix(sig1, "sha256=") || len(sig1) != len("sha256=")+64 {
		t.Fatalf("unexpected signature: %q", sig1)
	}
	if sig1 == signWebhookBody("whsec_other", body) {
		t.Fatalf("signature must depend on secret")
	}
	// Known HMAC-SHA256 vector (RFC 4231-like simple input).
	if got := signWebhookBody("key", []byte("The quick brown fox jumps over the lazy dog")); got != "sha256=f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8" {
		t.Fatalf("HMAC vector mismatch: %s", got)
	}
}

func TestIsBlockedWebhookIP(t *testing.T) {
	blocked := []string{"127.0.0.1", "10.0.0.5", "172.16.1.1", "192.168.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1"}
	for _, s := range blocked {
		ip := net.ParseIP(s)
		if !isBlockedWebhookIP(ip, false) {
			t.Errorf("expected %s blocked when allowPrivate=false", s)
		}
	}
	allowedPublic := []string{"8.8.8.8", "203.0.113.10", "2606:4700:4700::1111"}
	for _, s := range allowedPublic {
		if isBlockedWebhookIP(net.ParseIP(s), false) {
			t.Errorf("expected %s allowed", s)
		}
	}
	// allowPrivate permits loopback/private but never link-local metadata/unspecified/multicast.
	if isBlockedWebhookIP(net.ParseIP("127.0.0.1"), true) || isBlockedWebhookIP(net.ParseIP("192.168.1.2"), true) {
		t.Errorf("allowPrivate should permit loopback/private")
	}
	for _, s := range []string{"169.254.169.254", "0.0.0.0", "224.0.0.1", "fe80::1"} {
		if !isBlockedWebhookIP(net.ParseIP(s), true) {
			t.Errorf("expected %s blocked even with allowPrivate=true", s)
		}
	}
}

func TestWebhookEventMatching(t *testing.T) {
	if !webhookEventMatches([]string{"*"}, "deploy.succeeded") {
		t.Errorf("wildcard should match")
	}
	if !webhookEventMatches([]string{"deploy.succeeded"}, "deploy.succeeded") {
		t.Errorf("exact match failed")
	}
	if webhookEventMatches([]string{"deploy.succeeded"}, "deploy.failed") {
		t.Errorf("different events must not match")
	}
	// rolled_back and deploy.rolled_back are aliases.
	if !webhookEventMatches([]string{"rolled_back"}, "deploy.rolled_back") || !webhookEventMatches([]string{"deploy.rolled_back"}, "rolled_back") {
		t.Errorf("rolled_back alias group should match both directions")
	}
	if normalizeWebhookEventType("deploy.confirm.pending") != "confirmation.pending" {
		t.Errorf("confirmation.pending translation failed")
	}
}

func TestBackoffDelay(t *testing.T) {
	if d := backoffDelay(100, 1); d != 100*time.Millisecond {
		t.Errorf("attempt 1 backoff = %v", d)
	}
	if d := backoffDelay(100, 2); d != 200*time.Millisecond {
		t.Errorf("attempt 2 backoff = %v", d)
	}
	if d := backoffDelay(100, 3); d != 400*time.Millisecond {
		t.Errorf("attempt 3 backoff = %v", d)
	}
	if d := backoffDelay(100, 20); d != 102400*time.Millisecond {
		t.Errorf("backoff shift should cap at 10, got %v", d)
	}
	if d := backoffDelay(1000, 12); d != 300*time.Second {
		t.Errorf("backoff should cap at 5m, got %v", d)
	}
}

func TestValidateWebhookEventList(t *testing.T) {
	if _, apiErr := validateWebhookEvents([]string{"*"}); apiErr != nil {
		t.Errorf("wildcard rejected: %v", apiErr)
	}
	ev, apiErr := validateWebhookEvents([]string{"deploy.succeeded", "deploy.confirm.pending", "deploy.succeeded"})
	if apiErr != nil || len(ev) != 2 || ev[1] != "confirmation.pending" {
		t.Errorf("unexpected events: %v, %v", ev, apiErr)
	}
	if _, apiErr := validateWebhookEvents([]string{"nope.event"}); apiErr == nil || apiErr.Code != "ND_E_VALIDATION" {
		t.Errorf("unknown event should be rejected")
	}
	if _, apiErr := validateWebhookEvents(nil); apiErr == nil {
		t.Errorf("empty events should be rejected")
	}
}

func TestEffectiveQuotaDefaults(t *testing.T) {
	ops := defaultOpsSettings()
	q := effectiveQuota(AppQuota{}, &ops)
	if q.DiskMb != ops.DefaultDiskMb || q.MemoryMb != ops.DefaultMemoryMb || q.CPU != ops.DefaultCPU || q.Pids != ops.DefaultPids {
		t.Errorf("defaults not applied: %+v", q)
	}
	q2 := effectiveQuota(AppQuota{DiskMb: 64, MemoryMb: 256, CPU: 0.5, Pids: 32}, &ops)
	if q2.DiskMb != 64 || q2.MemoryMb != 256 || q2.CPU != 0.5 || q2.Pids != 32 {
		t.Errorf("explicit overrides lost: %+v", q2)
	}
}

func TestSanitizeOpsSettings(t *testing.T) {
	s := sanitizeOpsSettings(OpsSettings{DiskWarnPercent: 500, MinFreeDiskMb: -1, WebhookMaxAttempts: 0, MetricsIntervalSec: -3})
	def := defaultOpsSettings()
	if s.DiskWarnPercent != def.DiskWarnPercent || s.MinFreeDiskMb != def.MinFreeDiskMb || s.WebhookMaxAttempts != def.WebhookMaxAttempts || s.MetricsIntervalSec != def.MetricsIntervalSec {
		t.Errorf("invalid values not reset: %+v", s)
	}
}
