package servershield

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Literal sample public keys generated with ssh-keygen (test fixtures only).
const (
	sampleED25519Key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBIaGt7n0PqZHk161P+NKLdwUcxnIoCFHaVcwUjXvBh5 alice@laptop"
	sampleRSA1024Key = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQDoxNuHkMAVnvNiAT4Ds0RV5xC7S3K3go8vTcqJoFiyj6DtnDoZ+SCAnU06K6AXN8Wp6U1fxhtkBLAVH6GW5LyfRmzptPmWsG6DZSNqRmBSVkD5HGLEV3SO3IcBY42NCBeGakHBW5j69Iw+hmeJdtcMwwDPWcj4pqWnaejZtJGppQ== old@box"
	sampleRSA2048Key = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQDMoWTWo+60Wvk20oWe3ICk8lWgFKdWLF9rvT408+qtTyEGORSS4RWu3+ZgqjCTRy2ezrZfzfQjRcHgY61Q7SA/jwAni9wr7N1i7urPePrQyYbbfibBVGtvRAOAIqFyKy/Tdo5FgtHGvK3khjIoxGQycLa3GCct5FFnooDsObRgB07qDYl9M+ksylW5v4j1XnpGkreypVoMyHU8KZYp+wr04hl7te2WIqgB/kVog+1odzNqYldbT55mUNqhPElj/eur3cA1puM6mWhMuDV4wyySRnveERf8rpf2/hUb4akeTdnh6tjjcMrfzqz4y+pa9JAgKb5wqOWi1fwk/hgMNs6X rsa2048@box"
	sampleECDSAKey   = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBFEi+m5oDwNs0MLn3Geq7rfKGDD9IbQVwjzCaJhIhM+rL6tvBjJfIXPs5+9LhsiiaL358Ko/F5FK2NkW/ee5qZM= ec@box"
	// ssh-keygen -t dsa style blob (header "ssh-dss" + 4 mpints); random-ish fixture.
	sampleDSAKey = "ssh-dss AAAAB3NzaC1kc3MAAACBAP0e2WZ8pQfH0Yc0xZk7m1hVQ5r6b0Gm2v1k3S0m7Y0pZ2p9H0nJ0m5c0yW2x4Q0fJ4d4E2v3P9n0S3q0k5f8t3G6x2Z7o1d4u6w0H8j5I1v3m2r0F2y6J4c2V5P0l4d8s0N9g3k1p7Q0h5x2R4j6T0w3y8K1n5b7D2v0Z3AAAAFQDFakeDSAFixtureOnlyForTestsAAAAAAAAAA== dsa@legacy"
)

func sampleAuthorizedKeys() string {
	return "# comment line\n" +
		sampleED25519Key + "\n" +
		"#disabled# " + sampleRSA2048Key + "\n" +
		sampleRSA1024Key + "\n" +
		`from="10.0.0.1",no-pty ` + sampleECDSAKey + "\n"
}

func TestParsePasswdGroupShadow(t *testing.T) {
	passwd := `root:x:0:0:root:/root:/bin/bash
daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin
ubuntu:x:1000:1000:Ubuntu:/home/ubuntu:/bin/bash
alice:x:1001:1001:Alice A:/home/alice:/bin/bash
www-data:x:33:33:www-data:/var/www:/usr/sbin/nologin

# broken line
badline:x:notanumber:1::/home/bad:/bin/sh
`
	entries := ParsePasswd(passwd)
	if len(entries) != 5 {
		t.Fatalf("ParsePasswd len = %d, want 5: %+v", len(entries), entries)
	}
	if entries[0].Username != "root" || entries[0].UID != 0 || entries[0].Shell != "/bin/bash" {
		t.Errorf("root entry = %+v", entries[0])
	}
	if entries[2].Username != "ubuntu" || entries[2].Home != "/home/ubuntu" || entries[2].GECOS != "Ubuntu" {
		t.Errorf("ubuntu entry = %+v", entries[2])
	}
	// round trip
	if got := FormatPasswdLine(entries[1]); got != "daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin" {
		t.Errorf("FormatPasswdLine = %q", got)
	}

	group := `root:x:0:
sudo:x:27:ubuntu,alice
adm:x:4:syslog,ubuntu
alice:x:1001:
wheel:x:10:
`
	groups := ParseGroup(group)
	if len(groups) != 5 {
		t.Fatalf("ParseGroup len = %d, want 5", len(groups))
	}
	if groups[1].Name != "sudo" || len(groups[1].Members) != 2 || groups[1].Members[0] != "ubuntu" {
		t.Errorf("sudo group = %+v", groups[1])
	}
	if got := FormatGroupLine(groups[2]); got != "adm:x:4:syslog,ubuntu" {
		t.Errorf("FormatGroupLine = %q", got)
	}

	shadow := `root:$6$abc$hash:19000:0:99999:7:::
ubuntu:!:19000:0:99999:7:::
alice:$6$def$hash:19100:0:99999:7:::
guest::19000:0:99999:7:::
nobody:*:19000:0:99999:7:::
`
	sh := ParseShadow(shadow)
	if len(sh) != 5 {
		t.Fatalf("ParseShadow len = %d, want 5", len(sh))
	}
	cases := []struct {
		user, wantStatus    string
		wantLock, wantEmpty bool
	}{
		{"root", "P", false, false},
		{"ubuntu", "L", true, false},
		{"alice", "P", false, false},
		{"guest", "NP", false, true},
		{"nobody", "L", true, false},
		{"missing", "NP", false, true},
	}
	for _, c := range cases {
		hash := ""
		if e, ok := sh[c.user]; ok {
			hash = e.Hash
		}
		st, locked, empty := ShadowStatus(hash)
		if st != c.wantStatus || locked != c.wantLock || empty != c.wantEmpty {
			t.Errorf("ShadowStatus(%s=%q) = (%s,%v,%v), want (%s,%v,%v)", c.user, hash, st, locked, empty, c.wantStatus, c.wantLock, c.wantEmpty)
		}
	}
}

func TestParseSudoers(t *testing.T) {
	text := `# sudoers
Defaults env_reset
Defaults secure_path="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
root ALL=(ALL:ALL) ALL
%sudo ALL=(ALL:ALL) ALL
%wheel ALL=(ALL) NOPASSWD: ALL
alice ALL=(ALL) NOPASSWD: /usr/bin/systemctl
User_Alias OPS = bob, carol
OPS ALL=(ALL) ALL
bob ALL=(ALL) ALL # inline comment
`
	users, groups := ParseSudoers(text)
	if u, ok := users["alice"]; !ok || !u.Sudo || !u.SudoNopasswd {
		t.Errorf("alice sudoers = %+v ok=%v", u, ok)
	}
	if u, ok := users["root"]; !ok || !u.Sudo || u.SudoNopasswd {
		t.Errorf("root sudoers = %+v ok=%v", u, ok)
	}
	if u, ok := users["bob"]; !ok || !u.Sudo || u.SudoNopasswd {
		t.Errorf("bob sudoers = %+v ok=%v", u, ok)
	}
	if g, ok := groups["sudo"]; !ok || !g.Sudo || g.SudoNopasswd {
		t.Errorf("sudo group = %+v ok=%v", g, ok)
	}
	if g, ok := groups["wheel"]; !ok || !g.Sudo || !g.SudoNopasswd {
		t.Errorf("wheel group = %+v ok=%v", g, ok)
	}
}

func TestParseAuthorizedKeys(t *testing.T) {
	keys := ParseAuthorizedKeys(sampleAuthorizedKeys())
	if len(keys) != 4 {
		t.Fatalf("got %d keys, want 4: %+v", len(keys), keys)
	}
	// 1: ed25519
	k := keys[0]
	if k.Type != "ssh-ed25519" || k.Bits != 256 || k.Comment != "alice@laptop" || k.Disabled || k.Weak {
		t.Errorf("ed25519 key = %+v", k)
	}
	// OpenSSH fingerprint: ssh-keygen -lf k_ed.pub -> SHA256:XMHrgkCZfYYwX+kvRef1LnYBZSiXAOgkQRE4iDP0dNY
	if k.Fingerprint != "SHA256:XMHrgkCZfYYwX+kvRef1LnYBZSiXAOgkQRE4iDP0dNY" {
		t.Errorf("ed25519 fingerprint = %q, want SHA256:XMHrgkCZfYYwX+kvRef1LnYBZSiXAOgkQRE4iDP0dNY", k.Fingerprint)
	}
	if !strings.HasPrefix(k.ID, "key_") {
		t.Errorf("key ID = %q", k.ID)
	}
	if k.Line != 2 {
		t.Errorf("ed25519 line = %d, want 2", k.Line)
	}
	// 2: disabled RSA 2048
	k = keys[1]
	if !k.Disabled || k.Type != "ssh-rsa" || k.Bits != 2048 || k.Weak {
		t.Errorf("disabled rsa2048 key = %+v", k)
	}
	if k.Fingerprint != "SHA256:Qf4aa2BdFZdMpZvwp5thty5fG3cPS+OTrxpuoi/k6ck" {
		t.Errorf("rsa2048 fingerprint = %q", k.Fingerprint)
	}
	// 3: weak RSA 1024
	k = keys[2]
	if k.Type != "ssh-rsa" || k.Bits != 1024 || !k.Weak || k.Disabled {
		t.Errorf("rsa1024 key = %+v", k)
	}
	if !strings.Contains(k.WeakReason, "2048") {
		t.Errorf("rsa1024 weak reason = %q", k.WeakReason)
	}
	if k.Fingerprint != "SHA256:CXhG29cTIYD4M9DcO0pZM6QnUjWIP6q9Uh3jW9Km01U" {
		t.Errorf("rsa1024 fingerprint = %q", k.Fingerprint)
	}
	// 4: ECDSA with options prefix
	k = keys[3]
	if k.Type != "ecdsa-sha2-nistp256" || k.Bits != 256 || k.Weak || k.Disabled {
		t.Errorf("ecdsa key = %+v", k)
	}
	if k.Fingerprint != "SHA256:3PhGWKGHSR0q8FcjYaoe6XmlZG3+G2CGLAaDqdQqcCI" {
		t.Errorf("ecdsa fingerprint = %q", k.Fingerprint)
	}
	if k.Comment != "ec@box" {
		t.Errorf("ecdsa comment = %q", k.Comment)
	}
}

func TestWeakKeyDetectionDSA(t *testing.T) {
	// A syntactically valid ssh-dss wire blob: string "ssh-dss" + 4 mpints.
	// Construct via base64 of our fixture's blob (even if the mpints are dummy, the
	// embedded type matches ssh-dss so it parses and is flagged weak).
	line := "#disabled# " + sampleDSAKey
	k, ok := ParseAuthorizedKeyLine(line, 1)
	if !ok {
		t.Fatalf("DSA fixture should parse as a key line")
	}
	if k.Type != "ssh-dss" {
		t.Errorf("DSAType = %q, want ssh-dss", k.Type)
	}
	if !k.Weak {
		t.Errorf("ssh-dss should be flagged weak: %+v", k)
	}
	if !k.Disabled {
		t.Errorf("disabled prefix not detected")
	}
	if _, err := ValidatePublicKey("ssh-ed25519 notbase64!!"); err == nil {
		t.Errorf("invalid key should fail validation")
	}
	if _, err := ValidatePublicKey("not a key at all"); err == nil {
		t.Errorf("garbage key should fail validation")
	}
	info, err := ValidatePublicKey(sampleED25519Key)
	if err != nil {
		t.Fatalf("valid key rejected: %v", err)
	}
	if info.Fingerprint != "SHA256:XMHrgkCZfYYwX+kvRef1LnYBZSiXAOgkQRE4iDP0dNY" {
		t.Errorf("ValidatePublicKey fingerprint = %q", info.Fingerprint)
	}
	if info.Weak {
		t.Errorf("ed25519 should not be weak")
	}
}

func TestGeneratePassword(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 50; i++ {
		pw := GeneratePassword(16)
		if len(pw) < 16 {
			t.Fatalf("password too short: %q", pw)
		}
		if seen[pw] {
			t.Fatalf("duplicate generated password")
		}
		seen[pw] = true
		upper, lower, digit, sym := false, false, false, false
		for _, r := range pw {
			switch {
			case r >= 'A' && r <= 'Z':
				upper = true
			case r >= 'a' && r <= 'z':
				lower = true
			case r >= '0' && r <= '9':
				digit = true
			default:
				sym = true
			}
		}
		if !upper || !lower || !digit || !sym {
			t.Errorf("password %q missing character classes", pw)
		}
	}
	if pw := GeneratePassword(0); len(pw) != 16 {
		t.Errorf("GeneratePassword(0) len = %d, want 16", len(pw))
	}
	if pw := GeneratePassword(8); len(pw) != 8 {
		t.Errorf("GeneratePassword(8) len = %d", len(pw))
	}
}

func TestWeakPasswordReasons(t *testing.T) {
	if r := weakPasswordReasons("Aa1!aaaa"); len(r) != 0 {
		t.Errorf("strong password flagged: %v", r)
	}
	if r := weakPasswordReasons("123456"); len(r) < 2 {
		t.Errorf("weak password reasons = %v, want >=2", r)
	}
}

func TestShellQuote(t *testing.T) {
	if got := shellQuote("a'b"); got != `'a'\''b'` {
		t.Errorf("shellQuote = %q", got)
	}
	if got := shellQuote("root:p@ss!#$"); got != `'root:p@ss!#$'` {
		t.Errorf("shellQuote = %q", got)
	}
}

func setupFakeAccounts(t *testing.T, a *App) {
	t.Helper()
	writeRootFile(t, a.root, "/etc/passwd", `root:x:0:0:root:/root:/bin/bash
daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin
www-data:x:33:33:www-data:/var/www:/usr/sbin/nologin
ubuntu:x:1000:1000:Ubuntu:/home/ubuntu:/bin/bash
alice:x:1001:1001:Alice:/home/alice:/bin/bash
`)
	writeRootFile(t, a.root, "/etc/group", `root:x:0:
sudo:x:27:ubuntu
adm:x:4:ubuntu
ubuntu:x:1000:
alice:x:1001:
`)
	writeRootFile(t, a.root, "/etc/shadow", `root:$6$abc$hash:19000:0:99999:7:::
daemon:*:19000:0:99999:7:::
ubuntu:$6$def$hash:19000:0:99999:7:::
alice:!:19000:0:99999:7:::
`)
	writeRootFile(t, a.root, "/etc/sudoers", `Defaults env_reset
root ALL=(ALL:ALL) ALL
%sudo ALL=(ALL:ALL) ALL
`)
	writeRootFile(t, a.root, "/etc/sudoers.d/90-cloud-init-users", `ubuntu ALL=(ALL) NOPASSWD:ALL
`)
	writeRootFile(t, a.root, "/root/.ssh/authorized_keys", sampleAuthorizedKeys()+"\n")
	writeRootFile(t, a.root, "/home/ubuntu/.ssh/authorized_keys", sampleED25519Key+"\n")
}

func TestAccountsListFakeRoot(t *testing.T) {
	a := newFakeTestApp(t)
	setupFakeAccounts(t, a)

	mux := http.NewServeMux()
	a.registerSSH(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ssh/accounts", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d body=%s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Accounts []AccountInfo `json:"accounts"`
		Total    int           `json:"total"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.Total != 5 || len(resp.Accounts) != 5 {
		t.Fatalf("accounts = %d, want 5", len(resp.Accounts))
	}
	byUser := map[string]AccountInfo{}
	for _, acc := range resp.Accounts {
		byUser[acc.User] = acc
	}
	root := byUser["root"]
	if !root.Sudo || !root.HasKeys || root.PasswordStatus != "P" || root.Locked || root.KeyCount != 3 {
		t.Errorf("root = %+v (want sudo, hasKeys, P, unlocked, keyCount 3 enabled keys)", root)
	}
	if !containsStr(root.Risks, "uid0") {
		t.Errorf("root risks missing uid0: %v", root.Risks)
	}
	if !containsStr(root.Risks, "weakKey") {
		t.Errorf("root risks missing weakKey: %v", root.Risks)
	}
	ubuntu := byUser["ubuntu"]
	if ubuntu.UID != 1000 || !ubuntu.Sudo || !ubuntu.SudoNopasswd {
		t.Errorf("ubuntu = %+v (want sudo + nopasswd)", ubuntu)
	}
	if !containsStr(ubuntu.Risks, "nopasswdSudo") {
		t.Errorf("ubuntu risks missing nopasswdSudo: %v", ubuntu.Risks)
	}
	if !ubuntu.HasKeys || ubuntu.KeyCount != 1 || ubuntu.Locked {
		t.Errorf("ubuntu keys/lock = %+v", ubuntu)
	}
	alice := byUser["alice"]
	if !alice.Locked || alice.PasswordStatus != "L" || alice.HasKeys {
		t.Errorf("alice = %+v (want locked L, no keys)", alice)
	}
	daemon := byUser["daemon"]
	if daemon.Loginable || daemon.PasswordStatus != "L" || !daemon.Locked {
		t.Errorf("daemon = %+v (want not loginable, locked L from shadow *)", daemon)
	}
	// www-data has no shadow entry here -> passwordStatus "*"
	www := byUser["www-data"]
	if www.Loginable || www.PasswordStatus != "*" {
		t.Errorf("www-data = %+v (want not loginable, passwordStatus *)", www)
	}
	// Never leak hashes
	if strings.Contains(rec.Body.String(), "$6$") {
		t.Errorf("password hash leaked in accounts response")
	}
}

func containsStr(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

func TestAccountsCRUDAndKeysFake(t *testing.T) {
	a := newFakeTestApp(t)
	setupFakeAccounts(t, a)
	mux := http.NewServeMux()
	a.registerSSH(mux)
	do := func(method, path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec
	}

	// Create with generated password + sudo + key
	rec := do(http.MethodPost, "/ssh/accounts", map[string]any{
		"username": "deploy", "generatePassword": true, "sudo": true, "shell": "/bin/bash",
		"addKey": sampleECDSAKey,
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create status = %d body=%s", rec.Code, rec.Body.String())
	}
	var created struct {
		Account           *AccountInfo `json:"account"`
		GeneratedPassword string       `json:"generatedPassword"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode create: %v", err)
	}
	if created.GeneratedPassword == "" || created.Account == nil || created.Account.User != "deploy" {
		t.Fatalf("create response = %+v", created)
	}
	if !created.Account.Sudo || !created.Account.HasKeys || created.Account.KeyCount != 1 {
		t.Errorf("created account = %+v", created.Account)
	}
	// Password hash must not appear in response
	if strings.Contains(rec.Body.String(), "$6$") {
		t.Errorf("hash leaked in create response")
	}

	// Duplicate -> 409
	rec = do(http.MethodPost, "/ssh/accounts", map[string]any{"username": "deploy", "password": "Str0ng!Passw0rd"})
	if rec.Code != http.StatusConflict {
		t.Errorf("duplicate create status = %d, want 409", rec.Code)
	}
	// Invalid username -> 400
	for _, bad := range []string{"Root", "1abc", "a b", "a:b", strings.Repeat("a", 40), ""} {
		rec = do(http.MethodPost, "/ssh/accounts", map[string]any{"username": bad, "password": "Str0ng!Passw0rd"})
		if rec.Code != http.StatusBadRequest {
			t.Errorf("create with invalid username %q status = %d, want 400", bad, rec.Code)
		}
	}

	// Add key (valid) -> 201
	rec = do(http.MethodPost, "/ssh/accounts/deploy/keys", map[string]any{"key": sampleED25519Key, "comment": "laptop"})
	if rec.Code != http.StatusCreated {
		t.Fatalf("add key status = %d body=%s", rec.Code, rec.Body.String())
	}
	// Duplicate key -> 409
	rec = do(http.MethodPost, "/ssh/accounts/deploy/keys", map[string]any{"key": sampleED25519Key})
	if rec.Code != http.StatusConflict {
		t.Errorf("duplicate key status = %d, want 409", rec.Code)
	}
	// Invalid key -> 400
	rec = do(http.MethodPost, "/ssh/accounts/deploy/keys", map[string]any{"key": "garbage"})
	if rec.Code != http.StatusBadRequest {
		t.Errorf("invalid key status = %d, want 400", rec.Code)
	}
	// List keys -> 2
	rec = do(http.MethodGet, "/ssh/accounts/deploy/keys", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("list keys status = %d", rec.Code)
	}
	var kl struct {
		Keys []SSHKeyInfo `json:"keys"`
		File string       `json:"file"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &kl)
	if len(kl.Keys) != 2 || kl.File != "/home/deploy/.ssh/authorized_keys" {
		t.Fatalf("keys = %+v file=%q", kl.Keys, kl.File)
	}
	edKeyID := ""
	for _, k := range kl.Keys {
		if k.Type == "ssh-ed25519" {
			edKeyID = k.ID
		}
	}
	if edKeyID == "" {
		t.Fatalf("ed25519 key id not found")
	}
	// Disable key
	rec = do(http.MethodPatch, "/ssh/accounts/deploy/keys/"+edKeyID, map[string]any{"disabled": true})
	if rec.Code != http.StatusOK {
		t.Fatalf("patch key status = %d body=%s", rec.Code, rec.Body.String())
	}
	raw, _ := os.ReadFile(filepath.Join(a.root, "home/deploy/.ssh/authorized_keys"))
	if !strings.Contains(string(raw), "#disabled# ssh-ed25519 ") {
		t.Errorf("disabled prefix not written: %q", raw)
	}
	// Re-enable
	rec = do(http.MethodPatch, "/ssh/accounts/deploy/keys/"+edKeyID, map[string]any{"disabled": false})
	if rec.Code != http.StatusOK {
		t.Fatalf("re-enable key status = %d", rec.Code)
	}
	raw, _ = os.ReadFile(filepath.Join(a.root, "home/deploy/.ssh/authorized_keys"))
	if strings.Contains(string(raw), "#disabled#") {
		t.Errorf("disabled prefix not removed: %q", raw)
	}
	// Delete key
	rec = do(http.MethodDelete, "/ssh/accounts/deploy/keys/"+edKeyID, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("delete key status = %d body=%s", rec.Code, rec.Body.String())
	}
	rec = do(http.MethodGet, "/ssh/accounts/deploy/keys", nil)
	_ = json.Unmarshal(rec.Body.Bytes(), &kl)
	if len(kl.Keys) != 1 {
		t.Errorf("keys after delete = %d, want 1", len(kl.Keys))
	}
	// Delete missing key -> 404
	rec = do(http.MethodDelete, "/ssh/accounts/deploy/keys/key_doesnotexist", nil)
	if rec.Code != http.StatusNotFound {
		t.Errorf("delete missing key status = %d, want 404", rec.Code)
	}

	// Patch: lock
	rec = do(http.MethodPatch, "/ssh/accounts/deploy", map[string]any{"lock": true, "note": "contractor"})
	if rec.Code != http.StatusOK {
		t.Fatalf("patch lock status = %d body=%s", rec.Code, rec.Body.String())
	}
	var patched struct {
		OK      bool        `json:"ok"`
		Account AccountInfo `json:"account"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &patched)
	if !patched.OK || !patched.Account.Locked || patched.Account.PasswordStatus != "L" {
		t.Errorf("patched lock = %+v", patched)
	}
	// Patch: unlock + shell + sudo off
	rec = do(http.MethodPatch, "/ssh/accounts/deploy", map[string]any{"unlock": true, "shell": "/bin/sh", "sudo": false, "groups": []string{"adm"}})
	if rec.Code != http.StatusOK {
		t.Fatalf("patch unlock status = %d body=%s", rec.Code, rec.Body.String())
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &patched)
	if patched.Account.Locked || patched.Account.Shell != "/bin/sh" {
		t.Errorf("patched unlock/shell = %+v", patched.Account)
	}
	if patched.Account.Sudo && !containsStr(patched.Account.Groups, "adm") {
		t.Errorf("groups not applied: %+v", patched.Account)
	}
	// Patch missing user -> 404
	rec = do(http.MethodPatch, "/ssh/accounts/ghost", map[string]any{"lock": true})
	if rec.Code != http.StatusNotFound {
		t.Errorf("patch missing status = %d, want 404", rec.Code)
	}
	// Weak password rejected
	rec = do(http.MethodPatch, "/ssh/accounts/deploy", map[string]any{"password": "short"})
	if rec.Code != http.StatusBadRequest {
		t.Errorf("short password status = %d, want 400", rec.Code)
	}

	// Delete guards
	rec = do(http.MethodDelete, "/ssh/accounts/root", map[string]any{"confirm": true})
	if rec.Code != http.StatusForbidden {
		t.Errorf("delete root status = %d, want 403", rec.Code)
	}
	rec = do(http.MethodDelete, "/ssh/accounts/daemon", map[string]any{"confirm": true})
	if rec.Code != http.StatusForbidden {
		t.Errorf("delete system account status = %d, want 403", rec.Code)
	}
	rec = do(http.MethodDelete, "/ssh/accounts/deploy", map[string]any{"confirm": false})
	if rec.Code != http.StatusBadRequest {
		t.Errorf("delete without confirm status = %d, want 400", rec.Code)
	}
	rec = do(http.MethodDelete, "/ssh/accounts/deploy", map[string]any{"confirm": true, "removeHome": true})
	if rec.Code != http.StatusOK {
		t.Fatalf("delete deploy status = %d body=%s", rec.Code, rec.Body.String())
	}
	// Confirm deploy gone from passwd
	pw, _ := a.readHostFile("/etc/passwd")
	if strings.Contains(string(pw), "deploy:") {
		t.Errorf("deploy still present in passwd: %s", pw)
	}
	// Create with explicit password
	rec = do(http.MethodPost, "/ssh/accounts", map[string]any{"username": "bob", "password": "Str0ng!Passw0rd", "groups": []string{"adm"}})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create bob status = %d body=%s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "generatedPassword") {
		t.Errorf("generatedPassword returned when not requested")
	}
	// Invalid group -> 400 on create
	rec = do(http.MethodPost, "/ssh/accounts", map[string]any{"username": "carl", "password": "Str0ng!Passw0rd", "groups": []string{"nosuchgroup"}})
	if rec.Code != http.StatusBadRequest {
		t.Errorf("create with bad group status = %d, want 400", rec.Code)
	}
}

func TestHasAnyAuthorizedKey(t *testing.T) {
	a := newFakeTestApp(t)
	// No keys at all
	if a.hasAnyAuthorizedKey() {
		t.Errorf("expected no keys in empty root")
	}
	// Only a weak key on a non-login user is not enough
	writeRootFile(t, a.root, "/etc/passwd", "root:x:0:0:root:/root:/bin/bash\ndaemon:x:1:1::/usr/sbin:/usr/sbin/nologin\n")
	writeRootFile(t, a.root, "/root/.ssh/authorized_keys", sampleRSA1024Key+"\n")
	if a.hasAnyAuthorizedKey() {
		t.Errorf("weak-only key (1024 RSA) should not count as usable")
	}
	// Disabled key doesn't count
	writeRootFile(t, a.root, "/root/.ssh/authorized_keys", "#disabled# "+sampleED25519Key+"\n")
	if a.hasAnyAuthorizedKey() {
		t.Errorf("disabled key should not count")
	}
	// Valid key on root counts
	writeRootFile(t, a.root, "/root/.ssh/authorized_keys", sampleED25519Key+"\n")
	if !a.hasAnyAuthorizedKey() {
		t.Errorf("valid root key should count")
	}
	// Valid key on a regular loginable user counts (with root empty)
	writeRootFile(t, a.root, "/root/.ssh/authorized_keys", "")
	writeRootFile(t, a.root, "/etc/passwd", "root:x:0:0:root:/root:/bin/bash\nubuntu:x:1000:1000:Ubuntu:/home/ubuntu:/bin/bash\n")
	if a.hasAnyAuthorizedKey() {
		t.Errorf("no user keys yet")
	}
	writeRootFile(t, a.root, "/home/ubuntu/.ssh/authorized_keys", sampleED25519Key+"\n")
	if !a.hasAnyAuthorizedKey() {
		t.Errorf("valid key on ubuntu should count")
	}
}

func TestSSHConfigPutPasswordGuardAndWrite(t *testing.T) {
	a := newFakeTestApp(t)
	setupFakeAccounts(t, a) // has keys on root/ubuntu -> disabling password allowed
	writeRootFile(t, a.root, "/etc/ssh/sshd_config", "Port 22\nPermitRootLogin yes\nPasswordAuthentication yes\n")
	mux := http.NewServeMux()
	a.registerSSH(mux)
	do := func(method, path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		_ = json.NewEncoder(&buf).Encode(body)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(method, path, &buf))
		return rec
	}

	// GET config
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ssh/config", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /ssh/config status = %d body=%s", rec.Code, rec.Body.String())
	}
	var cfg struct {
		File   string         `json:"file"`
		DropIn string         `json:"dropIn"`
		Values map[string]any `json:"values"`
		Raw    string         `json:"raw"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &cfg); err != nil {
		t.Fatalf("decode config: %v", err)
	}
	if cfg.File != "/etc/ssh/sshd_config" || cfg.DropIn != "/etc/ssh/sshd_config.d/99-nebula-shield.conf" {
		t.Errorf("paths = %q %q", cfg.File, cfg.DropIn)
	}
	if cfg.Values["permitRootLogin"] != "yes" || cfg.Values["passwordAuthentication"] != true {
		t.Errorf("values = %+v", cfg.Values)
	}
	if !strings.Contains(cfg.Raw, "Port 22") {
		t.Errorf("raw = %q", cfg.Raw)
	}

	// Dry run update
	rec = do(http.MethodPut, "/ssh/config", map[string]any{
		"port": "2222 22", "permitRootLogin": "prohibit-password", "maxAuthTries": 4, "dryRun": true,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT dryRun status = %d body=%s", rec.Code, rec.Body.String())
	}
	var putResp map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &putResp)
	if putResp["applied"] != false || putResp["diff"] == "" {
		t.Errorf("dryRun response = %+v", putResp)
	}
	if _, err := a.readHostFile(SSHDropInPath); err == nil {
		t.Errorf("dryRun wrote drop-in")
	}

	// Real update
	rec = do(http.MethodPut, "/ssh/config", map[string]any{
		"port": "2222 22", "permitRootLogin": "prohibit-password", "maxAuthTries": 4,
		"allowUsers": []string{"root", "ubuntu"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT status = %d body=%s", rec.Code, rec.Body.String())
	}
	putResp = map[string]any{}
	_ = json.Unmarshal(rec.Body.Bytes(), &putResp)
	if putResp["ok"] != true || putResp["applied"] != true || putResp["diff"] == "" {
		t.Errorf("PUT response = %+v", putResp)
	}
	drop, _ := a.readHostFile(SSHDropInPath)
	ds := string(drop)
	for _, want := range []string{"Port 2222\n", "Port 22\n", "PermitRootLogin prohibit-password\n", "MaxAuthTries 4\n", "AllowUsers root\nAllowUsers ubuntu\n"} {
		if !strings.Contains(ds, want) {
			t.Errorf("drop-in missing %q:\n%s", want, ds)
		}
	}
	// Effective config now reflects the drop-in
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/ssh/config", nil))
	cfg = struct {
		File   string         `json:"file"`
		DropIn string         `json:"dropIn"`
		Values map[string]any `json:"values"`
		Raw    string         `json:"raw"`
	}{}
	_ = json.Unmarshal(rec.Body.Bytes(), &cfg)
	if cfg.Values["permitRootLogin"] != "prohibit-password" || cfg.Values["maxAuthTries"] != float64(4) {
		t.Errorf("effective values after PUT = %+v", cfg.Values)
	}

	// Validation errors
	for _, bad := range []map[string]any{
		{"port": 0}, {"port": 70000}, {"port": "abc"}, {"port": "22 99999"},
		{"permitRootLogin": "maybe"}, {"maxAuthTries": 0}, {"maxAuthTries": 99},
		{"allowUsers": []string{"bad user!"}}, {"permitEmptyPasswords": true},
	} {
		rec = do(http.MethodPut, "/ssh/config", bad)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("PUT %v status = %d, want 400 (body=%s)", bad, rec.Code, rec.Body.String())
		}
	}

	// Disable password without any keys -> 409, unless force
	a2 := newFakeTestApp(t)
	writeRootFile(t, a2.root, "/etc/ssh/sshd_config", "Port 22\nPasswordAuthentication yes\n")
	writeRootFile(t, a2.root, "/etc/passwd", "root:x:0:0:root:/root:/bin/bash\n")
	mux2 := http.NewServeMux()
	a2.registerSSH(mux2)
	var buf bytes.Buffer
	_ = json.NewEncoder(&buf).Encode(map[string]any{"passwordAuthentication": false})
	rec = httptest.NewRecorder()
	mux2.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/ssh/config", &buf))
	if rec.Code != http.StatusConflict {
		t.Errorf("disable password without keys status = %d, want 409 body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "未检测到可用公钥") {
		t.Errorf("409 message = %s", rec.Body.String())
	}
	// with force -> OK
	buf = bytes.Buffer{}
	_ = json.NewEncoder(&buf).Encode(map[string]any{"passwordAuthentication": false, "force": true})
	rec = httptest.NewRecorder()
	mux2.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/ssh/config", &buf))
	if rec.Code != http.StatusOK {
		t.Errorf("disable password with force status = %d, want 200 body=%s", rec.Code, rec.Body.String())
	}
}

func TestSSHBlockReleaseFake(t *testing.T) {
	a := newFakeTestApp(t)
	mux := http.NewServeMux()
	a.registerSSH(mux)
	do := func(method, path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		_ = json.NewEncoder(&buf).Encode(body)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(method, path, &buf))
		return rec
	}
	// validateBlockIP rejects loopback
	for _, bad := range []string{"127.0.0.1", "::1", "0.0.0.0", "not-an-ip", "", "::ffff:127.0.0.1"} {
		if _, err := validateBlockIP(bad); err == nil {
			t.Errorf("validateBlockIP(%q) should fail", bad)
		}
	}
	if ip, err := validateBlockIP("203.0.113.10"); err != nil || ip != "203.0.113.10" {
		t.Errorf("validateBlockIP valid = %q, %v", ip, err)
	}
	// Without DB (fake test app has nil db), block fails 503
	rec := do(http.MethodPost, "/ssh/block", map[string]any{"ip": "203.0.113.10"})
	if rec.Code != http.StatusServiceUnavailable && rec.Code != http.StatusInternalServerError {
		t.Errorf("block without db status = %d body=%s", rec.Code, rec.Body.String())
	}
	// Loopback -> 400 from handler
	rec = do(http.MethodPost, "/ssh/block", map[string]any{"ip": "127.0.0.1"})
	if rec.Code != http.StatusBadRequest {
		t.Errorf("block loopback status = %d, want 400", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "不能封禁本机或回环地址") {
		t.Errorf("loopback message = %s", rec.Body.String())
	}
}

func TestKickGuards(t *testing.T) {
	a := newFakeTestApp(t)
	mux := http.NewServeMux()
	a.registerSSH(mux)
	do := func(path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		_ = json.NewEncoder(&buf).Encode(body)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, path, &buf))
		return rec
	}
	if rec := do("/ssh/kick", map[string]any{"pid": 1234}); rec.Code != http.StatusBadRequest {
		t.Errorf("kick without confirm status = %d, want 400", rec.Code)
	}
	if rec := do("/ssh/kick", map[string]any{"pid": 1, "confirm": true}); rec.Code != http.StatusBadRequest {
		t.Errorf("kick pid 1 status = %d, want 400", rec.Code)
	}
	if rec := do("/ssh/kick", map[string]any{"pid": os.Getpid(), "confirm": true}); rec.Code != http.StatusForbidden {
		t.Errorf("kick self status = %d, want 403", rec.Code)
	}
	if rec := do("/ssh/kick", map[string]any{"pid": 424242, "confirm": true}); rec.Code != http.StatusOK {
		t.Errorf("kick fake pid status = %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestParseSSHDSessions(t *testing.T) {
	ps := `  1 root      ?        01:00:00 /sbin/init
  900 root      ?        01:00:01 sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups
 1001 root      ?        01:05:00 sshd: ubuntu [priv]
 1002 ubuntu    pts/0    01:05:01 sshd: ubuntu@pts/0
 1003 root      ?        01:06:00 sshd: root [net]
 1004 root      ?        01:07:00 /usr/lib/openssh/sshd-session: deploy [priv]
 2000 mysql     ?        01:00:00 /usr/sbin/mysqld
`
	got := parseSSHDSessions(ps)
	if len(got) != 4 {
		t.Fatalf("parseSSHDSessions = %+v, want 4 sessions", got)
	}
	for _, s := range got {
		if s.PID == 900 || s.PID == 2000 || s.PID == 1 {
			t.Errorf("non-session process included: %+v", s)
		}
	}
	if got[0].PID != 1001 || got[0].User != "root" || got[1].User != "ubuntu" || got[1].TTY != "pts/0" {
		t.Errorf("sessions = %+v", got)
	}
}

func TestParseSSHPIDsFromSS(t *testing.T) {
	ss := `ESTAB 0 0 10.0.0.5:22 203.0.113.7:54321 users:(("sshd",pid=1001,fd=4))
ESTAB 0 0 10.0.0.5:22 203.0.113.8:40000 users:(("sshd",pid=1002,fd=4),("sshd",pid=999,fd=5))
ESTAB 0 0 [::]:22 [2001:db8::1]:41000 users:(("sshd",pid=1003,fd=4))`
	m := parseSSHPIDsFromSS(ss)
	if m[1001] != "203.0.113.7" || m[1002] != "203.0.113.8" || m[1003] != "2001:db8::1" {
		t.Errorf("parseSSHPIDsFromSS = %+v", m)
	}
}

func TestAccountHomeValidation(t *testing.T) {
	a := newFakeTestApp(t)
	writeRootFile(t, a.root, "/etc/passwd", "root:x:0:0:root:/root:/bin/bash\nbad:x:1001:1001::/home/../etc:/bin/bash\n")
	if home, ok := a.accountHome("root"); !ok || home != "/root" {
		t.Errorf("accountHome root = %q %v", home, ok)
	}
	if _, ok := a.accountHome("bad"); ok {
		t.Errorf("path traversal home should be rejected")
	}
	if _, ok := a.accountHome("nobody"); ok {
		t.Errorf("unknown user should not resolve")
	}
}

func TestWriteSSHDropInUsedByHardening(t *testing.T) {
	// S04 calls a.writeSSHDropIn(ctx, kv, dryRun); verify the exported signature and
	// that it returns diff + backupID when overwriting an existing drop-in.
	a := newFakeTestApp(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	writeRootFile(t, a.root, SSHDropInPath, "PermitRootLogin yes\n")
	var fn func(context.Context, map[string]string, bool) (string, string, error) = a.writeSSHDropIn
	diff, backupID, err := fn(ctx, map[string]string{"PermitRootLogin": "no", "MaxAuthTries": "4"}, false)
	if err != nil {
		t.Fatalf("writeSSHDropIn: %v", err)
	}
	if diff == "" || backupID == "" {
		t.Errorf("expected diff and backupID for overwrite, got diff=%q backupID=%q", diff, backupID)
	}
}
