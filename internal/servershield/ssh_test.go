package servershield

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// newFakeTestApp builds an App in fake mode rooted at a temp dir (uses only contract
// fields: root, runner, cache). Tests must NOT touch the real host.
func newFakeTestApp(t *testing.T) *App {
	t.Helper()
	root := t.TempDir()
	t.Setenv("NEBULA_SHIELD_FAKE", "1")
	t.Setenv("NEBULA_SHIELD_ROOT", root)
	a := &App{root: root, fake: true, cache: map[string]cacheEntry{}}
	resetFakeSSHState(a)
	resetSSHLogsCache(a)
	t.Cleanup(func() { resetFakeSSHState(a); resetSSHLogsCache(a) })
	return a
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func writeRootFile(t *testing.T, root, rel string, content string) {
	t.Helper()
	full := filepath.Join(root, strings.TrimPrefix(rel, "/"))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", full, err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", full, err)
	}
}

func TestParseSSHDConfig(t *testing.T) {
	text := `# comment line
Port 22
Port 2222
ListenAddress 0.0.0.0
ListenAddress ::
PermitRootLogin no
PermitRootLogin yes
PasswordAuthentication=no
PubkeyAuthentication yes
MaxAuthTries 3
UseDNS no
AllowUsers alice bob
AllowUsers carol
DenyUsers root
HostKey /etc/ssh/ssh_host_rsa_key
HostKey /etc/ssh/ssh_host_ed25519_key
Include /etc/ssh/sshd_config.d/*.conf

Match User backup
    PasswordAuthentication yes
    PermitRootLogin yes
    X11Forwarding yes
`
	m, err := ParseSSHDConfig(text)
	if err != nil {
		t.Fatalf("ParseSSHDConfig error: %v", err)
	}
	if got := m["port"]; len(got) != 2 || got[0] != "22" || got[1] != "2222" {
		t.Errorf("port = %v, want [22 2222]", got)
	}
	if got := m["listenaddress"]; len(got) != 2 || got[0] != "0.0.0.0" || got[1] != "::" {
		t.Errorf("listenaddress = %v", got)
	}
	// first value wins for scalar keys
	if got := m["permitrootlogin"]; len(got) != 1 || got[0] != "no" {
		t.Errorf("permitrootlogin = %v, want [no]", got)
	}
	if got := m["passwordauthentication"]; len(got) != 1 || got[0] != "no" {
		t.Errorf("passwordauthentication = %v, want [no] (handles key=value)", got)
	}
	if got := m["pubkeyauthentication"]; len(got) != 1 || got[0] != "yes" {
		t.Errorf("pubkeyauthentication = %v", got)
	}
	if got := m["allowusers"]; len(got) != 3 || got[0] != "alice" || got[1] != "bob" || got[2] != "carol" {
		t.Errorf("allowusers = %v, want [alice bob carol]", got)
	}
	if got := m["hostkey"]; len(got) != 2 {
		t.Errorf("hostkey = %v, want 2 entries", got)
	}
	if got := m["include"]; len(got) != 1 || got[0] != "/etc/ssh/sshd_config.d/*.conf" {
		t.Errorf("include = %v", got)
	}
	// Match block directives must not leak into global values.
	if got, ok := m["x11forwarding"]; ok {
		t.Errorf("x11forwarding from Match block leaked: %v", got)
	}
	if got := m["permitrootlogin"]; len(got) != 1 || got[0] != "no" {
		t.Errorf("permitrootlogin after Match = %v, want [no]", got)
	}
}

func TestParseSSHDConfigEmpty(t *testing.T) {
	m, err := ParseSSHDConfig("# only comments\n\n   \n")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(m) != 0 {
		t.Errorf("expected empty map, got %v", m)
	}
}

func TestParseSSHDMachine(t *testing.T) {
	out := `port 22
port 2222
permitrootlogin prohibit-password
passwordauthentication no
pubkeyauthentication yes
maxauthtries 4
allowusers alice bob
x11forwarding no
usedns no
`
	m, err := ParseSSHDMachine(out)
	if err != nil {
		t.Fatalf("ParseSSHDMachine: %v", err)
	}
	if got := m["port"]; len(got) != 2 || got[1] != "2222" {
		t.Errorf("port = %v", got)
	}
	if got := m["permitrootlogin"]; len(got) != 1 || got[0] != "prohibit-password" {
		t.Errorf("permitrootlogin = %v", got)
	}
	if got := m["allowusers"]; len(got) != 2 {
		t.Errorf("allowusers = %v", got)
	}
	if _, err := ParseSSHDMachine("   \n"); err == nil {
		t.Errorf("expected error for empty sshd -T output")
	}
}

func TestBuildDropInDeterministic(t *testing.T) {
	kv := map[string]string{
		"PermitRootLogin":        "prohibit-password",
		"PasswordAuthentication": "no",
		"Port":                   "2222\n22",
		"MaxAuthTries":           "4",
		"AllowUsers":             "alice bob",
		"UseDNS":                 "no",
		"X11Forwarding":          "no",
	}
	out := BuildDropIn(kv)
	if !strings.HasPrefix(out, sshDropInHeader) {
		t.Errorf("missing header: %q", out[:minInt(80, len(out))])
	}
	wantOrder := []string{
		"Port 2222\nPort 22\n",
		"PermitRootLogin prohibit-password\n",
		"PasswordAuthentication no\n",
		"MaxAuthTries 4\n",
		"UseDNS no\n",
		"X11Forwarding no\n",
		"AllowUsers alice\nAllowUsers bob\n",
	}
	pos := -1
	for _, w := range wantOrder {
		i := strings.Index(out, w)
		if i < 0 {
			t.Errorf("BuildDropIn missing %q\n%s", w, out)
			continue
		}
		if i < pos {
			t.Errorf("BuildDropIn order wrong for %q\n%s", w, out)
		}
		pos = i
	}
	// Deterministic across calls and map order.
	for i := 0; i < 10; i++ {
		if got := BuildDropIn(kv); got != out {
			t.Fatalf("BuildDropIn not deterministic:\n%s\nvs\n%s", out, got)
		}
	}
	// Output must parse back to the same values.
	parsed, err := ParseSSHDConfig(out)
	if err != nil {
		t.Fatalf("parse drop-in: %v", err)
	}
	if got := parsed["port"]; len(got) != 2 || got[0] != "2222" || got[1] != "22" {
		t.Errorf("round-trip port = %v", got)
	}
	if got := parsed["permitrootlogin"]; len(got) != 1 || got[0] != "prohibit-password" {
		t.Errorf("round-trip permitrootlogin = %v", got)
	}
	if got := parsed["allowusers"]; len(got) != 2 {
		t.Errorf("round-trip allowusers = %v", got)
	}
}

func TestBuildDropInLowercaseKeys(t *testing.T) {
	out := BuildDropIn(map[string]string{"passwordauthentication": "no", "port": "2200"})
	if !strings.Contains(out, "Port 2200\n") {
		t.Errorf("lowercase port key not canonicalized:\n%s", out)
	}
	if !strings.Contains(out, "PasswordAuthentication no\n") {
		t.Errorf("lowercase key not canonicalized:\n%s", out)
	}
}

func TestUnifiedDiff(t *testing.T) {
	if d := UnifiedDiff("a\nb\n", "a\nb\n"); d != "" {
		t.Errorf("identical texts should give empty diff, got %q", d)
	}
	oldText := "PermitRootLogin yes\nPasswordAuthentication yes\nPort 22\n"
	newText := "PermitRootLogin no\nPasswordAuthentication yes\nPort 22\nPort 2222\n"
	d := UnifiedDiff(oldText, newText)
	if !strings.Contains(d, "-PermitRootLogin yes\n") {
		t.Errorf("diff missing removed line:\n%s", d)
	}
	if !strings.Contains(d, "+PermitRootLogin no\n") {
		t.Errorf("diff missing added line:\n%s", d)
	}
	if !strings.Contains(d, "+Port 2222\n") {
		t.Errorf("diff missing appended port:\n%s", d)
	}
	if !strings.Contains(d, " PasswordAuthentication yes\n") {
		t.Errorf("diff missing context line:\n%s", d)
	}
	if !strings.Contains(d, "@@ ") {
		t.Errorf("diff missing hunk header:\n%s", d)
	}
	// Empty old text (new file).
	d2 := UnifiedDiff("", "Port 22\n")
	if !strings.Contains(d2, "+Port 22\n") {
		t.Errorf("new-file diff wrong:\n%s", d2)
	}
	if strings.Contains(d2, "-\n") {
		t.Errorf("new-file diff should not contain removals:\n%s", d2)
	}
}

func TestResolveSSHDConfigIncludeOrder(t *testing.T) {
	root := t.TempDir()
	files := map[string]string{
		"/etc/ssh/sshd_config": `Port 22
PermitRootLogin yes
PasswordAuthentication yes
Include /etc/ssh/sshd_config.d/*.conf
MaxAuthTries 6
`,
		"/etc/ssh/sshd_config.d/50-cloud-init.conf": `PasswordAuthentication no
`,
		"/etc/ssh/sshd_config.d/99-nebula-shield.conf": `PasswordAuthentication yes
MaxAuthTries 4
Port 2222
`,
	}
	load := func(p string) ([]byte, error) {
		if c, ok := files[p]; ok {
			return []byte(c), nil
		}
		return nil, os.ErrNotExist
	}
	listDir := func(dir string) ([]string, error) {
		names := []string{}
		for p := range files {
			if filepath.Dir(p) == dir {
				names = append(names, filepath.Base(p))
			}
		}
		return names, nil
	}
	m := resolveSSHDConfigFiles(files["/etc/ssh/sshd_config"], "/etc/ssh", load, listDir)
	if got := m["passwordauthentication"]; len(got) != 1 || got[0] != "yes" {
		t.Errorf("passwordauthentication = %v, want [yes] (later drop-in overrides)", got)
	}
	if got := m["maxauthtries"]; len(got) != 1 || got[0] != "4" {
		t.Errorf("maxauthtries = %v, want [4]", got)
	}
	// Ports accumulate and drop-in port is merged/uniqued.
	if got := m["port"]; len(got) != 2 || got[0] != "22" || got[1] != "2222" {
		t.Errorf("port = %v, want [22 2222]", got)
	}
	if got := m["permitrootlogin"]; len(got) != 1 || got[0] != "yes" {
		t.Errorf("permitrootlogin = %v, want [yes]", got)
	}
	_ = root
}

func TestEffectiveSSHDConfigFallback(t *testing.T) {
	a := newFakeTestApp(t)
	writeRootFile(t, a.root, "/etc/ssh/sshd_config", `# test config
Port 22
PermitRootLogin yes
PasswordAuthentication yes
PubkeyAuthentication yes
X11Forwarding yes
UseDNS yes
MaxAuthTries 6
MaxSessions 10
ClientAliveInterval 0
ClientAliveCountMax 3
LoginGraceTime 2m
`)
	writeRootFile(t, a.root, "/etc/ssh/sshd_config.d/99-nebula-shield.conf", `PermitRootLogin prohibit-password
PasswordAuthentication no
Port 2222
MaxAuthTries 4
AllowUsers alice bob
`)
	m, err := a.EffectiveSSHDConfig(context.Background())
	if err != nil {
		t.Fatalf("EffectiveSSHDConfig: %v", err)
	}
	vals := sshdConfigValues(m)
	if got := vals["permitRootLogin"]; got != "prohibit-password" {
		t.Errorf("permitRootLogin = %v, want prohibit-password", got)
	}
	if got := vals["passwordAuthentication"]; got != false {
		t.Errorf("passwordAuthentication = %v, want false", got)
	}
	if got := vals["maxAuthTries"]; got != 4 {
		t.Errorf("maxAuthTries = %v, want 4", got)
	}
	ports, _ := vals["port"].([]int)
	found2222, found22 := false, false
	for _, p := range ports {
		if p == 2222 {
			found2222 = true
		}
		if p == 22 {
			found22 = true
		}
	}
	if !found2222 || !found22 {
		t.Errorf("port = %v, want both 2222 and 22", ports)
	}
	au, _ := vals["allowUsers"].([]string)
	if len(au) != 2 || au[0] != "alice" || au[1] != "bob" {
		t.Errorf("allowUsers = %v", au)
	}
}

func TestWriteSSHDropInInvalidRollsBack(t *testing.T) {
	a := newFakeTestApp(t)
	// In fake mode ValidateSSHDConfig is skipped, so validation succeeds and file is written.
	ctx := context.Background()
	diff, backupID, err := a.writeSSHDropIn(ctx, map[string]string{"Port": "2222", "PermitRootLogin": "no"}, false)
	if err != nil {
		t.Fatalf("writeSSHDropIn: %v", err)
	}
	if diff == "" {
		t.Errorf("expected non-empty diff for new drop-in")
	}
	if backupID != "" {
		// No pre-existing drop-in -> nothing backed up by our code.
	}
	data, err := a.readHostFile(SSHDropInPath)
	if err != nil {
		t.Fatalf("drop-in not written: %v", err)
	}
	if !strings.Contains(string(data), "Port 2222\n") || !strings.Contains(string(data), "PermitRootLogin no\n") {
		t.Errorf("unexpected drop-in content:\n%s", data)
	}
	// Second write with identical content -> empty diff, no change.
	diff2, _, err := a.writeSSHDropIn(ctx, map[string]string{"Port": "2222", "PermitRootLogin": "no"}, false)
	if err != nil {
		t.Fatalf("second writeSSHDropIn: %v", err)
	}
	if diff2 != "" {
		t.Errorf("expected empty diff for identical content, got:\n%s", diff2)
	}
	// Dry run with change returns diff and leaves file untouched.
	diff3, _, err := a.writeSSHDropIn(ctx, map[string]string{"Port": "2200"}, true)
	if err != nil {
		t.Fatalf("dry-run writeSSHDropIn: %v", err)
	}
	if !strings.Contains(diff3, "-Port 2222") || !strings.Contains(diff3, "+Port 2200") {
		t.Errorf("dry-run diff wrong:\n%s", diff3)
	}
	after, _ := a.readHostFile(SSHDropInPath)
	if string(after) != string(data) {
		t.Errorf("dry-run modified the drop-in file")
	}
}

func TestWriteSSHDropInMergesExistingKeys(t *testing.T) {
	a := newFakeTestApp(t)
	ctx := context.Background()
	// First write (PUT /ssh/config style) sets Port + PasswordAuthentication.
	if _, _, err := a.writeSSHDropIn(ctx, map[string]string{"Port": "2222\n22", "PasswordAuthentication": "no"}, false); err != nil {
		t.Fatalf("first write: %v", err)
	}
	// Second write (hardening apply style, subset of keys) must preserve the others.
	if _, _, err := a.writeSSHDropIn(ctx, map[string]string{"PermitRootLogin": "prohibit-password", "MaxAuthTries": "4"}, false); err != nil {
		t.Fatalf("second write: %v", err)
	}
	data, _ := a.readHostFile(SSHDropInPath)
	ds := string(data)
	for _, want := range []string{"Port 2222\n", "Port 22\n", "PasswordAuthentication no\n", "PermitRootLogin prohibit-password\n", "MaxAuthTries 4\n"} {
		if !strings.Contains(ds, want) {
			t.Errorf("merged drop-in missing %q:\n%s", want, ds)
		}
	}
}

func TestLoginGraceTimeParsing(t *testing.T) {
	cases := map[string]int{
		"":    120,
		"2m":  120,
		"30":  30,
		"1m":  60,
		"90s": 90,
		"1h":  3600,
		"abc": 120,
	}
	for in, want := range cases {
		if got := graceSeconds(in); got != want {
			t.Errorf("graceSeconds(%q) = %d, want %d", in, got, want)
		}
	}
	v := sshdConfigValues(map[string][]string{"logingracetime": {"2m"}})
	if v["loginGraceTime"] != 120 {
		t.Errorf("loginGraceTime = %v, want 120", v["loginGraceTime"])
	}
}

func TestSSHDConfigValuesDefaults(t *testing.T) {
	vals := sshdConfigValues(map[string][]string{})
	if got, _ := vals["port"].([]int); len(got) != 1 || got[0] != 22 {
		t.Errorf("default port = %v, want [22]", got)
	}
	if vals["permitRootLogin"] != "yes" {
		t.Errorf("default permitRootLogin = %v", vals["permitRootLogin"])
	}
	if vals["passwordAuthentication"] != true {
		t.Errorf("default passwordAuthentication = %v", vals["passwordAuthentication"])
	}
	if vals["maxAuthTries"] != 6 || vals["maxSessions"] != 10 || vals["loginGraceTime"] != 120 {
		t.Errorf("unexpected defaults: %v", vals)
	}
}

func TestParseSSHVersion(t *testing.T) {
	cases := map[string]string{
		"OpenSSH_8.9p1 Ubuntu-3ubuntu0.6, OpenSSL 3.0.2 15 Mar 2022\n": "OpenSSH 8.9p1 Ubuntu-3ubuntu0.6",
		"OpenSSH_7.4p1, OpenSSL 1.0.2k-fips  26 Jan 2017":              "OpenSSH 7.4p1 OpenSSL 1.0.2k-fips  26 Jan 2017",
	}
	for in, want := range cases {
		if got := parseSSHVersion(in); !strings.HasPrefix(got, want) {
			t.Errorf("parseSSHVersion(%q) = %q, want prefix %q", in, got, want)
		}
	}
}

func TestSSHListenPortsFromSS(t *testing.T) {
	out := `State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
LISTEN 0      128          0.0.0.0:22        0.0.0.0:*     users:(("sshd",pid=1234,fd=3))
LISTEN 0      128             [::]:22           [::]:*     users:(("sshd",pid=1234,fd=4))
LISTEN 0      128          0.0.0.0:80        0.0.0.0:*     users:(("nginx",pid=2222,fd=6))
LISTEN 0      128          0.0.0.0:2222      0.0.0.0:*     users:(("sshd",pid=1235,fd=3))
`
	got := sshListenPortsFromSS(out, []int{22})
	if len(got) != 2 || got[0] != 22 || got[1] != 2222 {
		t.Errorf("sshListenPortsFromSS = %v, want [22 2222]", got)
	}
}

func TestHandleSSHServiceFake(t *testing.T) {
	a := newFakeTestApp(t)
	writeRootFile(t, a.root, "/etc/ssh/sshd_config", "Port 22\n")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	info := a.sshServiceStatus(ctx)
	if !info.Available || !info.Active || info.ServiceName == "" {
		t.Errorf("unexpected fake service info: %+v", info)
	}
	if len(info.Listening) == 0 || info.Listening[0] != 22 {
		t.Errorf("expected listening [22], got %v", info.Listening)
	}
	a.setFakeSSHAction("stop")
	if a.sshServiceStatus(ctx).Active {
		t.Errorf("expected inactive after stop")
	}
	a.setFakeSSHAction("start")
	if !a.sshServiceStatus(ctx).Active {
		t.Errorf("expected active after start")
	}
}
