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
