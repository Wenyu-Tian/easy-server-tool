package api

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"fmt"
	"net"
	"strings"
	"testing"

	"golang.org/x/crypto/ssh"

	"github.com/nebula-console/nebula/internal/store"
)

// startPasswordSSHServer runs a minimal SSH handshake server that accepts only
// the given username/password pair.
func startPasswordSSHServer(t *testing.T, user, pass string) (string, int, string) {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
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
	t.Cleanup(func() { _ = ln.Close() })
	cfg := &ssh.ServerConfig{
		PasswordCallback: func(c ssh.ConnMetadata, pw []byte) (*ssh.Permissions, error) {
			if c.User() == user && string(pw) == pass {
				return &ssh.Permissions{}, nil
			}
			return nil, fmt.Errorf("denied")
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
	ta := ln.Addr().(*net.TCPAddr)
	return "127.0.0.1", ta.Port, ssh.FingerprintSHA256(signer.PublicKey())
}

func generateTestPrivateKey(t *testing.T) string {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	b, err := ssh.MarshalPrivateKey(priv, "")
	if err != nil {
		t.Fatalf("marshal key: %v", err)
	}
	return string(pem.EncodeToMemory(b))
}

func TestHostDraftTestNoSideEffects(t *testing.T) {
	env := newTestEnv(t, false)
	host, port, _ := startPasswordSSHServer(t, "alice", "s3cret")
	key := generateTestPrivateKey(t)

	// 1) create-mode draft with correct password: succeeds, nothing saved.
	r := env.do("POST", "/api/hosts/test-draft", map[string]any{
		"name": "draft", "host": host, "port": port, "username": "alice", "authType": "password", "password": "s3cret",
	})
	if r.Status != 200 || r.Body["ok"] != true {
		t.Fatalf("draft ok expected, got %d %s", r.Status, r.Text)
	}
	if r.Body["hostKeyFingerprint"] == "" {
		t.Fatalf("missing hostKeyFingerprint in draft result: %s", r.Text)
	}
	hosts, _ := env.db.ListHosts()
	if len(hosts) != 0 {
		t.Fatalf("draft test must not create hosts, got %d", len(hosts))
	}
	// No audit event should have been written for the draft.
	audit := env.db.ListAudit(store.AuditQuery{Limit: 50})
	if audit.Total != 0 {
		t.Fatalf("draft test must not write audit events, got %d: %+v", audit.Total, audit.Events[0])
	}
	// No host key record should be stored for the draft.
	if rec, _ := env.db.GetHostKey("host:port"); rec != nil {
		t.Fatalf("unexpected hostkey record")
	}

	// 2) wrong password -> ok:false with friendly Chinese auth error.
	r = env.do("POST", "/api/hosts/test-draft", map[string]any{
		"name": "draft", "host": host, "port": port, "username": "alice", "authType": "password", "password": "nope",
	})
	if r.Status != 200 || r.Body["ok"] != false || !strings.Contains(fmt.Sprint(r.Body["error"]), "认证失败") {
		t.Fatalf("expected auth failure, got %d %s", r.Status, r.Text)
	}

	// 3) validation errors
	cases := []map[string]any{
		{"host": "", "port": port, "username": "alice", "authType": "password", "password": "x"},
		{"host": host, "port": 70000, "username": "alice", "authType": "password", "password": "x"},
		{"host": host, "port": port, "username": "", "authType": "password", "password": "x"},
		{"host": host, "port": port, "username": "alice", "authType": "password", "password": ""},
		{"host": host, "port": port, "username": "alice", "authType": "privateKey", "privateKey": ""},
		{"host": host, "port": port, "username": "alice", "authType": "magic"},
	}
	for i, c := range cases {
		r := env.do("POST", "/api/hosts/test-draft", c)
		if r.Status != 400 {
			t.Fatalf("case %d: expected 400, got %d %s", i, r.Status, r.Text)
		}
	}

	// 4) edit-mode draft: saved private key reused when keepSecret && blank field.
	created := env.do("POST", "/api/hosts", map[string]any{
		"name": "real", "host": host, "port": port, "username": "alice", "authType": "privateKey", "privateKey": key,
	})
	if created.Status != 201 {
		t.Fatalf("create host: %d %s", created.Status, created.Text)
	}
	id := created.Body["host"].(map[string]any)["id"].(string)
	r = env.do("POST", "/api/hosts/test-draft", map[string]any{
		"hostId": id, "host": host, "port": port, "username": "alice", "authType": "privateKey", "keepSecret": true, "privateKey": "",
	})
	if r.Status != 200 || r.Body["ok"] != true {
		t.Fatalf("edit draft with kept secret expected ok, got %d %s", r.Status, r.Text)
	}

	// 5) edit-mode draft with a new password for a password-auth host: tests the typed password.
	created2 := env.do("POST", "/api/hosts", map[string]any{
		"name": "real2", "host": host, "port": port, "username": "alice", "authType": "password", "password": "s3cret",
	})
	if created2.Status != 201 {
		t.Fatalf("create host2: %d %s", created2.Status, created2.Text)
	}
	id2 := created2.Body["host"].(map[string]any)["id"].(string)
	r = env.do("POST", "/api/hosts/test-draft", map[string]any{
		"hostId": id2, "host": host, "port": port, "username": "alice", "authType": "password", "password": "changed-wrong", "keepSecret": true,
	})
	if r.Body["ok"] != false || !strings.Contains(fmt.Sprint(r.Body["error"]), "认证失败") {
		t.Fatalf("expected typed new password to be tested and fail, got %s", r.Text)
	}
	r = env.do("POST", "/api/hosts/test-draft", map[string]any{
		"hostId": id2, "host": host, "port": port, "username": "alice", "authType": "password", "password": "", "keepSecret": true,
	})
	if r.Body["ok"] != true {
		t.Fatalf("expected kept saved password to succeed, got %s", r.Text)
	}
}
