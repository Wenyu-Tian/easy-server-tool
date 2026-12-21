package store

import (
	"strings"
	"testing"

	"github.com/nebula-console/nebula/internal/models"
)

func TestRedactAuditMetaKeys(t *testing.T) {
	in := map[string]any{
		"password":        "p",
		"Password":        "p2",
		"userPassphrase":  "pp",
		"privateKey":      "k",
		"private_key":     "k2",
		"secret":          "s",
		"secretAccessKey": "s2",
		"accessToken":     "t",
		"token":           "t2",
		"authorization":   "Bearer x",
		"apiKey":          "ak",
		"clientSecret":    "cs",
		"accessKeyId":     "AKID123",
		"bucket":          "b",
		"note":            "普通备注",
		"path":            "/etc/hosts",
		"connectionId":    "conn_1",
		"url":             "https://example.com/?token=abc",
	}
	out := RedactAuditMeta(in)
	wantMasked := []string{"password", "Password", "userPassphrase", "privateKey", "private_key", "secret", "secretAccessKey", "accessToken", "token", "authorization", "apiKey", "clientSecret"}
	for _, k := range wantMasked {
		if out[k] != "***" {
			t.Errorf("key %q = %v, want ***", k, out[k])
		}
	}
	if out["accessKeyId"] != "AKID123" {
		t.Errorf("accessKeyId should be kept: %v", out["accessKeyId"])
	}
	if out["note"] != "普通备注" {
		t.Errorf("plain note altered: %v", out["note"])
	}
	for _, k := range []string{"bucket", "path", "connectionId"} {
		if out[k] != in[k] {
			t.Errorf("key %q changed: %v", k, out[k])
		}
	}
	// Secrets embedded in query strings are masked as well.
	if strings.Contains(out["url"].(string), "token=abc") {
		t.Errorf("url secret not masked: %v", out["url"])
	}
}

func TestRedactAuditTextPatterns(t *testing.T) {
	cases := []struct {
		in   string
		leak []string
	}{
		{"password=abc123", []string{"abc123"}},
		{"secret: mysecretvalue", []string{"mysecretvalue"}},
		{"token = 'tok_xyz'", []string{"tok_xyz"}},
		{"passphrase=pp123", []string{"pp123"}},
		{"-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----", []string{"MIIEow"}},
		{"AKIAIOSFODNN7EXAMPLE", []string{"AKIAIOSFODNN7EXAMPLE"}},
	}
	for _, tc := range cases {
		out := RedactAuditText(tc.in)
		for _, leak := range tc.leak {
			if strings.Contains(out, leak) {
				t.Errorf("RedactAuditText(%q) = %q still contains %q", tc.in, out, leak)
			}
		}
	}
	if got := RedactAuditText("普通日志：测试连接成功（127.0.0.1:22）"); got != "普通日志：测试连接成功（127.0.0.1:22）" {
		t.Errorf("plain text altered: %q", got)
	}
}

func TestRedactAuditTextTokensAndKeys(t *testing.T) {
	// Well-known token formats must be scrubbed from free-form text.
	tokens := []string{
		"sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV",
		"sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ",
		"ghp_abcdefghijklmnopqrstuvwxyz0123456789",
		"github_pat_11ABCDEFG_abcdefghijklmnopqrstuvwxyz",
		"xoxb-1234567890-abcdefghij",
		"nb_0123456789abcdef0123456789abcdef",
		"wy_abcdefghijklmnopqrstuvwxyz012345",
		"Bearer abcdefghijklmnopqrstuvwxyz.123",
	}
	for _, tok := range tokens {
		out := RedactAuditText("log: " + tok + " end")
		if strings.Contains(out, tok) {
			t.Errorf("RedactAuditText leaked %q in %q", tok, out)
		}
		if !strings.Contains(out, "***") {
			t.Errorf("RedactAuditText(%q) = %q, want masked", tok, out)
		}
	}
	// Inline key=value forms for new key names.
	for _, in := range []string{"apikey=supersecret", "api_key: supersecret", "private_key=supersecret", "authorization: supersecret"} {
		out := RedactAuditText(in)
		if strings.Contains(out, "supersecret") {
			t.Errorf("RedactAuditText(%q) = %q still leaked", in, out)
		}
	}
	// URL userinfo credentials must be masked while preserving the host.
	if got := RedactAuditText("postgres://user:pass123@db.local/app"); strings.Contains(got, "pass123") {
		t.Errorf("url userinfo leaked: %q", got)
	}
	// Meta keys for the new secret-bearing names.
	meta := map[string]any{
		"key":            "k-secret",
		"signing_key":    "sk-secret",
		"workerToken":    "wt_x",
		"worker_token":   "wt_y",
		"secretValue":    "sv",
		"session_cookie": "sc",
		"privateKey":     "pk",
		"policyKey":      "wenyu.security",
		"action":         "needs.answer",
	}
	out := RedactAuditMeta(meta)
	for _, k := range []string{"key", "signing_key", "workerToken", "worker_token", "secretValue", "session_cookie", "privateKey"} {
		if out[k] != "***" {
			t.Errorf("meta key %q = %v, want ***", k, out[k])
		}
	}
	if out["policyKey"] != "wenyu.security" || out["action"] != "needs.answer" {
		t.Errorf("non-secret keys altered: %v", out)
	}
}

func TestAppendAuditRedactsBeforeStore(t *testing.T) {
	dir := t.TempDir()
	st, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	ev := st.AppendAudit(models.AuditEventInput{Type: "host", Message: "新增 password=leakme", Meta: map[string]any{"password": "leakme", "passphrase": "pp", "host": "1.2.3.4"}})
	if ev.Meta["password"] != "***" || ev.Meta["passphrase"] != "***" || ev.Meta["host"] != "1.2.3.4" {
		t.Fatalf("stored meta = %v", ev.Meta)
	}
	if strings.Contains(ev.Message, "leakme") {
		t.Fatalf("stored message = %q", ev.Message)
	}
	res := st.ListAudit(AuditQuery{Limit: 10})
	if len(res.Events) != 1 || res.Events[0].Meta["password"] != "***" {
		t.Fatalf("listed events = %+v", res.Events)
	}
}
