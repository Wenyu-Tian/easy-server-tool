package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/nebula-console/nebula/internal/store"
)

/* ---------------- SSH config parser ---------------- */

func TestParseSSHConfigBasic(t *testing.T) {
	cfg := `
# comment
Host web1 web2
  HostName 10.0.0.1
  User deploy
  Port 2222
  IdentityFile ~/.ssh/id_ed25519

Host db
  Hostname=db.internal
  User = admin
  ProxyJump bastion
`
	res := ParseSSHConfig(cfg)
	if len(res.Hosts) != 3 {
		t.Fatalf("expected 3 hosts, got %d: %+v", len(res.Hosts), res.Hosts)
	}
	w1, w2, db := res.Hosts[0], res.Hosts[1], res.Hosts[2]
	if w1.Name != "web1" || w1.Alias != "web1" || w1.Host != "10.0.0.1" || w1.Port != 2222 || w1.Username != "deploy" {
		t.Fatalf("web1 mismatch: %+v", w1)
	}
	if !strings.HasSuffix(w1.IdentityFile, "/.ssh/id_ed25519") {
		t.Fatalf("identity not expanded: %q", w1.IdentityFile)
	}
	if len(w1.Warnings) != 0 {
		t.Fatalf("unexpected warnings: %v", w1.Warnings)
	}
	if w2.Name != "web2" || w2.Host != "10.0.0.1" || w2.Port != 2222 || w2.Username != "deploy" {
		t.Fatalf("web2 mismatch: %+v", w2)
	}
	if db.Host != "db.internal" || db.Username != "admin" || db.Port != 22 {
		t.Fatalf("db mismatch: %+v", db)
	}
	if db.ProxyJump != "bastion" || len(db.Warnings) != 1 || !strings.Contains(db.Warnings[0], "ProxyJump") {
		t.Fatalf("proxyjump warning missing: %+v", db)
	}
}

func TestParseSSHConfigWildcardAndDefaults(t *testing.T) {
	cfg := `
Host *
  User fallback
  ServerAliveInterval 60
  Port 2200

Host alpha
  HostName 192.168.1.10

Host beta *.example.com
  HostName 192.168.1.20
  User explicit

Host alpha
  HostName 9.9.9.9

Host gamma
  HostName %h.internal
  ProxyCommand nc %h %p
`
	res := ParseSSHConfig(cfg)
	// Wildcard block skipped with file-level warning.
	if len(res.Warnings) == 0 || !strings.Contains(res.Warnings[0], "*") {
		t.Fatalf("expected wildcard warning, got %v", res.Warnings)
	}
	names := []string{}
	for _, h := range res.Hosts {
		names = append(names, h.Name)
	}
	if !reflect.DeepEqual(names, []string{"alpha", "beta", "gamma"}) {
		t.Fatalf("unexpected host names: %v", names)
	}
	alpha := res.Hosts[0]
	if alpha.Username != "fallback" || alpha.Port != 2200 || alpha.Host != "192.168.1.10" {
		t.Fatalf("defaults not applied to alpha: %+v", alpha)
	}
	beta := res.Hosts[1]
	if beta.Username != "explicit" || beta.Host != "192.168.1.20" || beta.Port != 2200 {
		t.Fatalf("beta mismatch: %+v", beta)
	}
	gamma := res.Hosts[2]
	if gamma.Host != "%h.internal" {
		t.Fatalf("gamma host mismatch: %+v", gamma)
	}
	if gamma.ProxyCommand == "" || len(gamma.Warnings) == 0 {
		t.Fatalf("expected proxycommand warning: %+v", gamma)
	}
}

func TestParseSSHConfigEmpty(t *testing.T) {
	res := ParseSSHConfig("")
	if res.Hosts == nil || len(res.Hosts) != 0 {
		t.Fatalf("expected empty non-nil hosts, got %#v", res.Hosts)
	}
	if res.Warnings == nil || len(res.Warnings) != 0 {
		t.Fatalf("expected empty non-nil warnings, got %#v", res.Warnings)
	}
}

/* ---------------- chmod mode parsing ---------------- */

func TestParseChmodMode(t *testing.T) {
	cases := []struct {
		raw     string
		want    uint32
		wantStr string
		wantErr bool
	}{
		{`"755"`, 0o755, "755", false},
		{`"0644"`, 0o644, "644", false},
		{`"0o700"`, 0o700, "700", false},
		{`"1777"`, 0o1777, "1777", false},
		{`"000"`, 0, "000", false},
		{`755`, 0o755, "755", false},
		{`600`, 0o600, "600", false},
		{`644`, 0o644, "644", false},
		{`493`, 0o755, "755", false}, // decimal 493 == 0o755
		{`0`, 0, "000", false},
		{`"999"`, 0, "", true},
		{`"75"`, 0, "", true},
		{`"17777"`, 0, "", true},
		{`"abc"`, 0, "", true},
		{`888`, 0o1570, "1570", false},
		{`4096`, 0, "", true},
		{`-1`, 0, "", true},
		{`99999`, 0, "", true},
		{`"rwxr-xr-x"`, 0, "", true},
		{``, 0, "", true},
	}
	for _, c := range cases {
		got, gotStr, err := parseChmodMode(json.RawMessage(c.raw))
		if c.wantErr {
			if err == nil {
				t.Errorf("parseChmodMode(%s): expected error, got %o", c.raw, got)
			}
			continue
		}
		if err != nil {
			t.Errorf("parseChmodMode(%s): unexpected error: %v", c.raw, err)
			continue
		}
		if got != c.want || gotStr != c.wantStr {
			t.Errorf("parseChmodMode(%s) = (%o, %q), want (%o, %q)", c.raw, got, gotStr, c.want, c.wantStr)
		}
	}
}

/* ---------------- archive safety ---------------- */

func TestUnsafeArchiveEntry(t *testing.T) {
	unsafe := []string{"../evil", "/etc/passwd", "a/../../b", `..\evil`, "C:/windows", ""}
	for _, n := range unsafe {
		if !unsafeArchiveEntry(n) {
			t.Errorf("expected %q to be rejected", n)
		}
	}
	safe := []string{"dir/file.txt", "./a/b", "a/..hidden", "a/.../b"}
	for _, n := range safe {
		if unsafeArchiveEntry(n) {
			t.Errorf("expected %q to be allowed", n)
		}
	}
}

func TestDetectExtractFormatAndDefaultDest(t *testing.T) {
	f, ok := detectExtractFormat("/tmp/foo.tar.gz")
	if !ok || f.id != "tar.gz" {
		t.Fatalf("tar.gz not detected: %+v", f)
	}
	if d := defaultExtractDest("/tmp/foo.tar.gz", f); d != "/tmp/foo" {
		t.Fatalf("dest=%q", d)
	}
	fz, ok := detectExtractFormat("/a/b/My Files.ZIP")
	if !ok || fz.id != "zip" {
		t.Fatalf("zip not detected: %+v", fz)
	}
	if d := defaultExtractDest("/a/b/My Files.ZIP", fz); d != "/a/b/My Files" {
		t.Fatalf("dest=%q", d)
	}
	ft, ok := detectExtractFormat("/x/data.tar")
	if !ok || ft.id != "tar" {
		t.Fatalf("tar not detected: %+v", ft)
	}
	if _, ok := detectExtractFormat("/x/readme.txt"); ok {
		t.Fatalf("txt should not be detected as archive")
	}
}

func TestTrimIncompleteUTF8Tail(t *testing.T) {
	// "你好" = E4 BD A0 E5 A5 BD; cut inside last char
	full := []byte("你好")
	cut := full[:len(full)-1]
	got := trimIncompleteUTF8Tail(cut)
	if !bytes.Equal(got, full[:3]) {
		t.Fatalf("got %x", got)
	}
	if !bytes.Equal(trimIncompleteUTF8Tail([]byte("abc")), []byte("abc")) {
		t.Fatalf("ascii changed")
	}
}

/* ---------------- backup encryption helpers ---------------- */

func TestHostsBackupEncryptDecrypt(t *testing.T) {
	plain := []byte(`{"version":1,"hosts":[{"name":"a"}]}`)
	env, err := encryptHostsBackup("pass-123", plain)
	if err != nil {
		t.Fatalf("encrypt: %v", err)
	}
	if !env.Encrypted || env.KDF != "scrypt" || env.Salt == "" || env.Nonce == "" || env.Ciphertext == "" {
		t.Fatalf("bad envelope: %+v", env)
	}
	got, err := decryptHostsBackup("pass-123", env)
	if err != nil {
		t.Fatalf("decrypt: %v", err)
	}
	if !bytes.Equal(got, plain) {
		t.Fatalf("roundtrip mismatch: %s", got)
	}
	if _, err := decryptHostsBackup("wrong", env); err == nil {
		t.Fatalf("expected error for wrong passphrase")
	}
	if _, err := decryptHostsBackup("", env); err == nil {
		t.Fatalf("expected error for empty passphrase")
	}
}

/* ---------------- HTTP-level tests (no SSH server needed) ---------------- */

func hostInputForTest(name, host string, port int, user, auth, password, key string) store.HostInput {
	in := store.HostInput{Name: &name, Host: &host, Port: &port, Username: &user, AuthType: &auth}
	if password != "" {
		in.Password = &password
	}
	if key != "" {
		in.PrivateKey = &key
	}
	return in
}

func TestHostsImportBackupPlainAndEncryptedHTTP(t *testing.T) {
	env := newTestEnv(t, false)
	// Build a plain export payload (no secrets).
	plain := map[string]any{
		"version": 1, "encrypted": false,
		"hosts": []map[string]any{
			{"name": "p1", "host": "10.1.1.1", "port": 22, "username": "u1", "authType": "password", "group": "G", "color": "#22d3ee", "notes": "n"},
			{"name": "p2", "host": "10.1.1.2", "port": 2200, "username": "u2", "authType": "privateKey"},
		},
	}
	body, _ := json.Marshal(map[string]any{"data": plain, "mode": "skip"})
	resp, err := http.Post(env.ts.URL+"/api/hosts/import-backup", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("status %d", resp.StatusCode)
	}
	var out struct {
		OK       bool `json:"ok"`
		Imported int  `json:"imported"`
		Hosts    []struct {
			Name        string `json:"name"`
			HasKey      bool   `json:"hasKey"`
			HasPassword bool   `json:"hasPassword"`
			Group       string `json:"group"`
		} `json:"hosts"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&out)
	if !out.OK || out.Imported != 2 || len(out.Hosts) != 2 {
		t.Fatalf("unexpected result: %+v", out)
	}
	if out.Hosts[0].HasKey || out.Hosts[0].HasPassword || out.Hosts[1].HasKey || out.Hosts[1].HasPassword {
		t.Fatalf("plain backup should not have secrets: %+v", out.Hosts)
	}

	// Export without secrets must not contain secret fields.
	res, err := http.Get(env.ts.URL + "/api/hosts/export?format=json")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("export status %d", res.StatusCode)
	}
	var exported struct {
		Version int              `json:"version"`
		Hosts   []map[string]any `json:"hosts"`
	}
	if err := json.NewDecoder(res.Body).Decode(&exported); err != nil {
		t.Fatalf("decode export: %v", err)
	}
	if exported.Version != 1 || len(exported.Hosts) != 2 {
		t.Fatalf("bad export: %+v", exported)
	}
	for _, h := range exported.Hosts {
		for _, badKey := range []string{"password", "privateKey", "passphrase"} {
			if v, ok := h[badKey]; ok && v != nil && v != "" {
				t.Fatalf("plain export leaks %s: %v", badKey, h)
			}
		}
		if _, ok := h["hasKey"]; !ok {
			t.Fatalf("plain export missing hasKey: %v", h)
		}
	}
	// Even with real secrets stored, plain export must not include them.
	secretKey := "-----BEGIN OPENSSH PRIVATE KEY-----\nSECRETKEYMATERIAL\n-----END OPENSSH PRIVATE KEY-----\n"
	if _, _, _, err := env.db.CreateHost(hostInputForTest("sec", "10.2.2.2", 22, "root", "privateKey", "", secretKey)); err != nil {
		t.Fatal(err)
	}
	resSec, err := http.Get(env.ts.URL + "/api/hosts/export?format=json")
	if err != nil {
		t.Fatal(err)
	}
	defer resSec.Body.Close()
	raw := new(bytes.Buffer)
	_, _ = raw.ReadFrom(resSec.Body)
	if strings.Contains(raw.String(), "SECRETKEYMATERIAL") {
		t.Fatalf("plain export leaked private key material")
	}

	// Export with secrets requires passphrase and encrypts payload.
	resp2, err := http.Post(env.ts.URL+"/api/hosts/export", "application/json", strings.NewReader(`{"includeSecrets":true}`))
	if err != nil {
		t.Fatal(err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != 400 {
		t.Fatalf("expected 400 without passphrase, got %d", resp2.StatusCode)
	}
	resp3, err := http.Post(env.ts.URL+"/api/hosts/export", "application/json", strings.NewReader(`{"includeSecrets":true,"passphrase":"pw"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer resp3.Body.Close()
	if resp3.StatusCode != 200 {
		t.Fatalf("encrypted export status %d", resp3.StatusCode)
	}
	var enc map[string]any
	_ = json.NewDecoder(resp3.Body).Decode(&enc)
	if enc["encrypted"] != true || enc["kdf"] != "scrypt" || enc["ciphertext"] == "" {
		t.Fatalf("bad encrypted export: %v", enc)
	}

	// Wrong passphrase yields 400 with Chinese error.
	impBody, _ := json.Marshal(map[string]any{"data": enc, "passphrase": "nope"})
	resp4, err := http.Post(env.ts.URL+"/api/hosts/import-backup", "application/json", bytes.NewReader(impBody))
	if err != nil {
		t.Fatal(err)
	}
	defer resp4.Body.Close()
	if resp4.StatusCode != 400 {
		t.Fatalf("expected 400 for wrong passphrase, got %d", resp4.StatusCode)
	}
	var errOut map[string]string
	_ = json.NewDecoder(resp4.Body).Decode(&errOut)
	if !strings.Contains(errOut["error"], "口令") {
		t.Fatalf("expected Chinese passphrase error, got %q", errOut["error"])
	}
}

func TestHostsImportHTTP(t *testing.T) {
	env := newTestEnv(t, false)
	body := `{"hosts":[
		{"name":"h1","host":"127.0.0.1","port":22,"username":"ubuntu","authType":"privateKey","privateKey":"KEY"},
		{"name":"h2","host":"127.0.0.1","port":22,"username":"ubuntu","authType":"privateKey","privateKey":"KEY"},
		{"name":"h1","host":"10.0.0.9","port":22,"username":"x","authType":"password","password":"x"},
		{"name":"bad","host":"bad host","port":0,"username":"","authType":"x"}
	],"skipExisting":true}`
	resp, err := http.Post(env.ts.URL+"/api/hosts/import", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("status %d", resp.StatusCode)
	}
	var out struct {
		OK       bool `json:"ok"`
		Imported int  `json:"imported"`
		Skipped  int  `json:"skipped"`
		Failed   []struct {
			Name  string `json:"name"`
			Error string `json:"error"`
		} `json:"failed"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&out)
	if !out.OK || out.Imported != 2 || out.Skipped != 1 || len(out.Failed) != 1 {
		t.Fatalf("unexpected import result: %+v", out)
	}
	// send again: everything skipped
	resp2, err := http.Post(env.ts.URL+"/api/hosts/import", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp2.Body.Close()
	var out2 struct {
		Imported int `json:"imported"`
		Skipped  int `json:"skipped"`
	}
	_ = json.NewDecoder(resp2.Body).Decode(&out2)
	if out2.Imported != 0 || out2.Skipped != 3 {
		t.Fatalf("second import expected 0 imported / 3 skipped, got %+v", out2)
	}
}

func TestHostsParseSSHConfigHTTP(t *testing.T) {
	env := newTestEnv(t, false)
	resp, err := http.Post(env.ts.URL+"/api/hosts/parse-ssh-config", "application/json", strings.NewReader(`{"text":"Host a\n  HostName 1.2.3.4\n  User me\n"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("status %d", resp.StatusCode)
	}
	var out SSHConfigParseResult
	_ = json.NewDecoder(resp.Body).Decode(&out)
	if len(out.Hosts) != 1 || out.Hosts[0].Host != "1.2.3.4" || out.Hosts[0].Username != "me" || out.Hosts[0].Port != 22 {
		t.Fatalf("unexpected parse: %+v", out)
	}
}
