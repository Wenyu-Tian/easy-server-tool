package api

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"net"
	"strings"
	"testing"

	"golang.org/x/crypto/ssh"
)

// startFakeSSHServer runs a minimal SSH handshake server that accepts any
// password and rejects channel opens. Used to test host key TOFU end-to-end.
func startFakeSSHServer(t *testing.T) (host string, port int, fp string) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatalf("signer: %v", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	cfg := &ssh.ServerConfig{
		PasswordCallback: func(conn ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
			return &ssh.Permissions{}, nil
		},
		PublicKeyCallback: func(conn ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			return &ssh.Permissions{}, nil
		},
	}
	cfg.AddHostKey(signer)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				_, chans, reqs, herr := ssh.NewServerConn(c, cfg)
				if herr != nil {
					return
				}
				go ssh.DiscardRequests(reqs)
				for ch := range chans {
					_ = ch.Reject(ssh.Prohibited, "test")
				}
			}(c)
		}
	}()
	t.Cleanup(func() { _ = ln.Close() })
	// Public key in authorized_keys format for a privateKey-auth host record.
	_ = pub
	h, pStr, _ := net.SplitHostPort(ln.Addr().String())
	fmt.Sscanf(pStr, "%d", &port)
	return h, port, ssh.FingerprintSHA256(signer.PublicKey())
}

func makeTestPrivateKey(t *testing.T) string {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	sshPub, err := ssh.NewPublicKey(pub)
	if err != nil {
		t.Fatalf("NewPublicKey: %v", err)
	}
	// Build an OpenSSH private key block (openssh-key-v1) using crypto/ssh's marshaler
	// is not exported; instead use PEM PKCS#8 which ssh.ParsePrivateKey accepts.
	block := marshalPKCS8Ed25519(priv)
	_ = sshPub
	return string(block)
}

// marshalPKCS8Ed25519 builds a PEM PKCS#8 ed25519 private key accepted by x/crypto/ssh.
func marshalPKCS8Ed25519(priv ed25519.PrivateKey) []byte {
	// ASN.1: SEQUENCE { INTEGER 0, SEQUENCE { OID 1.3.101.112 }, OCTET STRING { OCTET STRING (32-byte seed) } }
	seed := priv.Seed()
	oid := []byte{0x06, 0x03, 0x2b, 0x65, 0x70}
	algID := append([]byte{0x30, byte(len(oid))}, oid...)
	inner := append([]byte{0x04, 0x20}, seed...)
	octet := append([]byte{0x04, byte(len(inner))}, inner...)
	body := append([]byte{0x02, 0x01, 0x00}, algID...)
	body = append(body, octet...)
	der := append([]byte{0x30, byte(len(body))}, body...)
	b64 := base64.StdEncoding.EncodeToString(der)
	var sb strings.Builder
	sb.WriteString("-----BEGIN PRIVATE KEY-----\n")
	for i := 0; i < len(b64); i += 64 {
		end := i + 64
		if end > len(b64) {
			end = len(b64)
		}
		sb.WriteString(b64[i:end] + "\n")
	}
	sb.WriteString("-----END PRIVATE KEY-----\n")
	return []byte(sb.String())
}

func TestHostKeyEndpointsAcceptNew(t *testing.T) {
	env := newTestEnv(t, false)
	env.srv.Cfg.SSHHostKeyPolicy = "accept-new"
	host, port, fp := startFakeSSHServer(t)
	keyPEM := makeTestPrivateKey(t)
	cr := env.do("POST", "/api/hosts", map[string]any{
		"name": "指纹测试主机", "host": host, "port": port, "username": "ubuntu",
		"authType": "privateKey", "privateKey": keyPEM,
	})
	env.mustStatus(cr, 201, "create host")
	hostID := cr.Body["host"].(map[string]any)["id"].(string)

	// No fingerprint before first connection.
	gr := env.do("GET", "/api/hosts/"+hostID+"/hostkey", nil)
	env.mustStatus(gr, 200, "get hostkey before connect")
	if strings.Contains(gr.Text, "fingerprint") {
		t.Fatalf("fingerprint should be absent before first connect: %s", gr.Text)
	}

	// Test connection: TOFU records the fingerprint.
	tr := env.do("POST", "/api/hosts/"+hostID+"/test", nil)
	env.mustStatus(tr, 200, "test host")
	if tr.Body["ok"] != true {
		t.Fatalf("test should succeed with accept-new: %s", tr.Text)
	}
	gr = env.do("GET", "/api/hosts/"+hostID+"/hostkey", nil)
	env.mustStatus(gr, 200, "get hostkey")
	if !strings.Contains(gr.Text, fp) || !strings.Contains(gr.Text, `"status":"trusted"`) {
		t.Fatalf("hostkey = %s, want fp %s trusted", gr.Text, fp)
	}
	if !strings.Contains(gr.Text, `"keyType":"ssh-ed25519"`) || !strings.Contains(gr.Text, `"firstSeenAt"`) {
		t.Fatalf("hostkey missing keyType/firstSeenAt: %s", gr.Text)
	}

	// /api/hosts includes hostKeyFingerprint + hostKeyStatus.
	lr := env.do("GET", "/api/hosts", nil)
	env.mustStatus(lr, 200, "list hosts")
	if !strings.Contains(lr.Text, `"hostKeyFingerprint":"`+fp+`"`) || !strings.Contains(lr.Text, `"hostKeyStatus":"trusted"`) {
		t.Fatalf("hosts list not decorated: %s", lr.Text)
	}
	sr := env.do("GET", "/api/hosts/"+hostID, nil)
	if !strings.Contains(sr.Text, `"hostKeyFingerprint":"`+fp+`"`) {
		t.Fatalf("host detail not decorated: %s", sr.Text)
	}

	// Audit has sshkey "recorded" event.
	ar := env.do("GET", "/api/audit?type=sshkey&hostId="+hostID, nil)
	if !strings.Contains(ar.Text, "已记录主机密钥指纹") || !strings.Contains(ar.Text, fp) {
		t.Fatalf("missing sshkey audit: %s", ar.Text)
	}
}

func TestHostKeyMismatchTrustResetFlow(t *testing.T) {
	env := newTestEnv(t, true)
	env.srv.Cfg.SSHHostKeyPolicy = "accept-new"
	env.srv.Cfg.TestHooks = true
	host, port, fp := startFakeSSHServer(t)
	cr := env.do("POST", "/api/hosts", map[string]any{
		"name": "篡改测试主机", "host": host, "port": port, "username": "ubuntu",
		"authType": "privateKey", "privateKey": makeTestPrivateKey(t),
	})
	env.mustStatus(cr, 201, "create")
	hostID := cr.Body["host"].(map[string]any)["id"].(string)

	if tr := env.do("POST", "/api/hosts/"+hostID+"/test", nil); tr.Body["ok"] != true {
		t.Fatalf("initial test failed: %s", tr.Text)
	}
	// Tamper via test hook.
	tr := env.do("POST", "/api/_test/hosts/"+hostID+"/hostkey/tamper", map[string]any{"fingerprint": "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"})
	env.mustStatus(tr, 200, "tamper")
	wrong := "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"

	// Test connection now reports mismatch fields.
	res := env.do("POST", "/api/hosts/"+hostID+"/test", nil)
	env.mustStatus(res, 200, "test mismatch")
	if res.Body["ok"] != false || res.Body["hostKeyMismatch"] != true {
		t.Fatalf("expected mismatch response, got %s", res.Text)
	}
	if res.Body["expected"] != wrong || res.Body["actual"] != fp {
		t.Fatalf("expected/actual = %v / %v", res.Body["expected"], res.Body["actual"])
	}
	if msg, _ := res.Body["error"].(string); !strings.Contains(msg, "主机密钥指纹不匹配！可能存在中间人攻击") || !strings.Contains(msg, wrong) || !strings.Contains(msg, fp) {
		t.Fatalf("error message = %q", msg)
	}
	// File listing (SFTP dial) is rejected too.
	fr := env.do("GET", "/api/files/list?hostId="+hostID+"&path=/", nil)
	if fr.Status < 400 || !strings.Contains(fr.Text, "主机密钥指纹不匹配") {
		t.Fatalf("files/list should be rejected with mismatch: %d %s", fr.Status, fr.Text)
	}
	// Host record reflects mismatch + lastError, and audit has error event.
	lr := env.do("GET", "/api/hosts", nil)
	if !strings.Contains(lr.Text, `"hostKeyStatus":"mismatch"`) || !strings.Contains(lr.Text, "主机密钥指纹不匹配") {
		t.Fatalf("host list not marked mismatch: %s", lr.Text)
	}
	ar := env.do("GET", "/api/audit?type=error&limit=50", nil)
	if !strings.Contains(ar.Text, "主机密钥指纹不匹配") {
		t.Fatalf("missing error audit: %s", ar.Text)
	}

	// Trust rotates to the actual fingerprint.
	trust := env.do("POST", "/api/hosts/"+hostID+"/hostkey/trust", nil)
	env.mustStatus(trust, 200, "trust")
	if !strings.Contains(trust.Text, `"status":"trusted"`) || !strings.Contains(trust.Text, fp) {
		t.Fatalf("trust response = %s", trust.Text)
	}
	if res := env.do("POST", "/api/hosts/"+hostID+"/test", nil); res.Body["ok"] != true {
		t.Fatalf("test after trust failed: %s", res.Text)
	}

	// Reset forgets the fingerprint; next test re-records it.
	del := env.do("DELETE", "/api/hosts/"+hostID+"/hostkey", nil)
	env.mustStatus(del, 200, "reset")
	if strings.Contains(del.Text, `"fingerprint":"SHA256`) {
		t.Fatalf("reset should clear fingerprint: %s", del.Text)
	}
	if res := env.do("POST", "/api/hosts/"+hostID+"/test", nil); res.Body["ok"] != true {
		t.Fatalf("test after reset failed: %s", res.Text)
	}
	gr := env.do("GET", "/api/hosts/"+hostID+"/hostkey", nil)
	if !strings.Contains(gr.Text, fp) {
		t.Fatalf("fingerprint not re-recorded after reset: %s", gr.Text)
	}
	// Audit contains trust + reset events.
	all := env.do("GET", "/api/audit?type=sshkey&limit=100", nil)
	for _, want := range []string{"已信任新的主机密钥指纹", "已重置主机密钥指纹"} {
		if !strings.Contains(all.Text, want) {
			t.Fatalf("audit missing %q: %s", want, all.Text)
		}
	}
}

func TestHostKeyStrictPolicyAPI(t *testing.T) {
	env := newTestEnv(t, false)
	env.srv.Cfg.SSHHostKeyPolicy = "strict"
	host, port, fp := startFakeSSHServer(t)
	cr := env.do("POST", "/api/hosts", map[string]any{
		"name": "严格模式主机", "host": host, "port": port, "username": "ubuntu",
		"authType": "privateKey", "privateKey": makeTestPrivateKey(t),
	})
	env.mustStatus(cr, 201, "create")
	hostID := cr.Body["host"].(map[string]any)["id"].(string)

	res := env.do("POST", "/api/hosts/"+hostID+"/test", nil)
	if res.Body["ok"] != false || res.Body["hostKeyUntrusted"] != true {
		t.Fatalf("strict first test should fail untrusted: %s", res.Text)
	}
	if msg, _ := res.Body["error"].(string); !strings.Contains(msg, "尚未信任") {
		t.Fatalf("error = %q", msg)
	}
	// Recorded as pending with the fingerprint.
	gr := env.do("GET", "/api/hosts/"+hostID+"/hostkey", nil)
	if !strings.Contains(gr.Text, `"status":"pending"`) || !strings.Contains(gr.Text, fp) {
		t.Fatalf("expected pending record: %s", gr.Text)
	}
	// Trust then succeeds.
	trust := env.do("POST", "/api/hosts/"+hostID+"/hostkey/trust", nil)
	env.mustStatus(trust, 200, "trust pending")
	if res := env.do("POST", "/api/hosts/"+hostID+"/test", nil); res.Body["ok"] != true {
		t.Fatalf("strict test after trust failed: %s", res.Text)
	}
}

func TestHostKeyOffPolicyAPI(t *testing.T) {
	env := newTestEnv(t, false)
	env.srv.Cfg.SSHHostKeyPolicy = "off"
	host, port, fp := startFakeSSHServer(t)
	cr := env.do("POST", "/api/hosts", map[string]any{
		"name": "关闭校验主机", "host": host, "port": port, "username": "ubuntu",
		"authType": "privateKey", "privateKey": makeTestPrivateKey(t),
	})
	hostID := cr.Body["host"].(map[string]any)["id"].(string)
	if res := env.do("POST", "/api/hosts/"+hostID+"/test", nil); res.Body["ok"] != true {
		t.Fatalf("off policy test failed: %s", res.Text)
	}
	gr := env.do("GET", "/api/hosts/"+hostID+"/hostkey", nil)
	if !strings.Contains(gr.Text, fp) {
		t.Fatalf("off policy should still record fingerprint: %s", gr.Text)
	}
}

func TestHostKeyClearedOnHostLocationEdit(t *testing.T) {
	env := newTestEnv(t, false)
	env.srv.Cfg.SSHHostKeyPolicy = "accept-new"
	host, port, fp := startFakeSSHServer(t)
	cr := env.do("POST", "/api/hosts", map[string]any{
		"name": "改址主机", "host": host, "port": port, "username": "ubuntu",
		"authType": "privateKey", "privateKey": makeTestPrivateKey(t),
	})
	hostID := cr.Body["host"].(map[string]any)["id"].(string)
	if res := env.do("POST", "/api/hosts/"+hostID+"/test", nil); res.Body["ok"] != true {
		t.Fatalf("test failed: %s", res.Text)
	}
	// Edit port -> old fingerprint record is cleared and audited.
	up := env.do("PATCH", "/api/hosts/"+hostID, map[string]any{"port": port + 1, "keepSecret": true})
	env.mustStatus(up, 200, "update port")
	if strings.Contains(up.Text, `"hostKeyFingerprint"`) {
		t.Fatalf("fingerprint should be cleared after port change: %s", up.Text)
	}
	ar := env.do("GET", "/api/audit?type=sshkey&hostId="+hostID, nil)
	if !strings.Contains(ar.Text, "主机地址已变更") {
		t.Fatalf("missing location-change audit: %s", ar.Text)
	}
	// Editing only the name keeps the fingerprint.
	up = env.do("PATCH", "/api/hosts/"+hostID, map[string]any{"port": port, "name": "改址主机-改名", "keepSecret": true})
	env.mustStatus(up, 200, "update port back")
	if res := env.do("POST", "/api/hosts/"+hostID+"/test", nil); res.Body["ok"] != true {
		t.Fatalf("test after restore failed: %s", res.Text)
	}
	_ = fp
	up = env.do("PATCH", "/api/hosts/"+hostID, map[string]any{"name": "仅改名", "keepSecret": true})
	env.mustStatus(up, 200, "rename")
	if !strings.Contains(up.Text, `"hostKeyFingerprint":"`+fp+`"`) {
		t.Fatalf("rename should keep fingerprint: %s", up.Text)
	}
}

func TestHostKeyNotFoundAndTamperHookDisabled(t *testing.T) {
	env := newTestEnv(t, false)
	env.srv.Cfg.TestHooks = false
	for _, tc := range []struct{ method, path string }{
		{"GET", "/api/hosts/nope/hostkey"},
		{"POST", "/api/hosts/nope/hostkey/trust"},
		{"DELETE", "/api/hosts/nope/hostkey"},
	} {
		r := env.do(tc.method, tc.path, nil)
		if r.Status != 404 {
			t.Fatalf("%s %s status = %d", tc.method, tc.path, r.Status)
		}
	}
	tamper := env.do("POST", "/api/_test/hosts/nope/hostkey/tamper", map[string]any{})
	if tamper.Status != 404 {
		t.Fatalf("tamper hook should be disabled: %d", tamper.Status)
	}
}
