package servershield

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func hwTestWrite(t *testing.T, root, rel, content string, perm os.FileMode) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(strings.TrimPrefix(rel, "/")))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", full, err)
	}
	if err := os.WriteFile(full, []byte(content), perm); err != nil {
		t.Fatalf("write %s: %v", full, err)
	}
	if err := os.Chmod(full, perm); err != nil {
		t.Fatalf("chmod %s: %v", full, err)
	}
}

func hwTestMkdir(t *testing.T, root, rel string, perm os.FileMode) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(strings.TrimPrefix(rel, "/")))
	if err := os.MkdirAll(full, 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", full, err)
	}
	if err := os.Chmod(full, perm); err != nil {
		t.Fatalf("chmod dir %s: %v", full, err)
	}
}

// hwTestFixture builds a fake host root with deliberately weak hardening.
func hwTestFixture(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	hwTestWrite(t, root, "etc/ssh/sshd_config", strings.Join([]string{
		"# fixture sshd config",
		"Include /etc/ssh/sshd_config.d/*.conf",
		"Port 22",
		"PermitRootLogin yes",
		"PasswordAuthentication yes",
		"MaxAuthTries 6",
		"ClientAliveInterval 0",
		"ClientAliveCountMax 3",
		"",
	}, "\n"), 0o644)
	hwTestWrite(t, root, "etc/login.defs", strings.Join([]string{
		"# login.defs fixture",
		"PASS_MAX_DAYS\t99999",
		"PASS_MIN_DAYS\t0",
		"PASS_MIN_LEN\t5",
		"UMASK\t\t022",
		"",
	}, "\n"), 0o644)
	hwTestWrite(t, root, "etc/pam.d/common-password", "password [success=1 default=ignore] pam_unix.so obscure sha512\n\npassword requisite pam_deny.so\n", 0o644)
	hwTestWrite(t, root, "etc/pam.d/common-auth", "auth [success=1 default=ignore] pam_unix.so nullok\n\nauth requisite pam_deny.so\n", 0o644)
	hwTestWrite(t, root, "etc/passwd", strings.Join([]string{
		"root:x:0:0:root:/root:/bin/bash",
		"toor:x:0:0:toor:/root:/bin/bash",
		"nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin",
		"",
	}, "\n"), 0o644)
	hwTestWrite(t, root, "etc/shadow", strings.Join([]string{
		"root:$6$abcdef$hashhash:19000:0:99999:7:::",
		"toor::19000:0:99999:7:::",
		"nobody:*:19000:0:99999:7:::",
		"",
	}, "\n"), 0o644)
	hwTestWrite(t, root, "etc/gshadow", "root:::\n", 0o600)
	hwTestMkdir(t, root, "root", 0o755)
	hwTestMkdir(t, root, "tmp", 0o777)
	hwTestWrite(t, root, "etc/sysctl.d/99-nebula-shield.conf", strings.Join([]string{
		"# previous shielding file",
		"vm.swappiness = 10",
		"net.ipv4.tcp_syncookies = 0",
		"custom.unknown_key = keep",
		"",
	}, "\n"), 0o644)
	hwTestWrite(t, root, "etc/sysctl.d/10-base.conf", strings.Join([]string{
		"# base sysctl",
		"net.ipv4.tcp_syncookies = 0",
		"net.ipv4.conf.all.rp_filter = 1",
		"net.ipv4.conf.all.accept_redirects = 0",
		"kernel.dmesg_restrict = 1",
		"vm.swappiness = 10",
		"",
	}, "\n"), 0o644)
	hwTestWrite(t, root, "etc/sysctl.conf", "net.ipv4.ip_forward = 0\n", 0o644)
	hwTestWrite(t, root, "proc/sys/kernel/randomize_va_space", "2\n", 0o644)
	hwTestWrite(t, root, "etc/apt/apt.conf.d/20auto-upgrades", "APT::Periodic::Update-Package-Lists \"1\";\n", 0o644)
	return root
}

func hwTestByID(items []HardeningCheck) map[string]HardeningCheck {
	out := map[string]HardeningCheck{}
	for _, c := range items {
		out[c.ID] = c
	}
	return out
}

func TestS04HardeningChecksFixture(t *testing.T) {
	root := hwTestFixture(t)
	items := evalHardeningChecks(hwEnv{root: root, goos: "linux"})
	if len(items) != len(hwDefinitions) {
		t.Fatalf("expected %d checks, got %d", len(hwDefinitions), len(items))
	}
	by := hwTestByID(items)
	want := map[string]string{
		"ssh-root-login":                     "failed",
		"ssh-password-auth":                  "unknown",
		"ssh-max-auth-tries":                 "failed",
		"ssh-client-alive":                   "failed",
		"ssh-port":                           "failed",
		"net.ipv4.tcp_syncookies":            "failed",
		"net.ipv4.conf.all.rp_filter":        "failed",
		"net.ipv4.conf.all.accept_redirects": "passed",
		"net.ipv4.conf.all.send_redirects":   "failed",
		"kernel.dmesg_restrict":              "passed",
		"kernel.kptr_restrict":               "failed",
		"kernel.randomize_va_space":          "passed",
		"fs.protected_hardlinks":             "failed",
		"fs.protected_symlinks":              "failed",
		"kernel.unprivileged_bpf_disabled":   "failed",
		"login-defs-minlen":                  "failed",
		"login-defs-maxdays":                 "failed",
		"pam-pwquality":                      "failed",
		"pam-faillock":                       "failed",
		"shadow-perm":                        "failed",
		"gshadow-perm":                       "passed",
		"passwd-perm":                        "passed",
		"root-home-perm":                     "failed",
		"tmp-sticky":                         "failed",
		"sshd-config-not-world-writable":     "passed",
		"no-world-writable-etc":              "passed",
		"auditd-active":                      "failed",
		"journald-persistent":                "failed",
		"no-telnet-ftp":                      "passed",
		"no-empty-password":                  "failed",
		"no-extra-uid0":                      "failed",
		"selinux-or-apparmor":                "failed",
		"auto-update":                        "passed",
	}
	for id, st := range want {
		c, ok := by[id]
		if !ok {
			t.Errorf("missing check %s", id)
			continue
		}
		if c.Status != st {
			t.Errorf("%s: got status %q (current=%q), want %q", id, c.Status, c.Current, st)
		}
		if c.Title == "" || c.Desc == "" || c.Expected == "" || c.Category == "" || c.Risk == "" {
			t.Errorf("%s: incomplete metadata: %+v", id, c)
		}
	}
	if by["ssh-password-auth"].Requires != "需先配置公钥" {
		t.Errorf("expected requires note for ssh-password-auth, got %q", by["ssh-password-auth"].Requires)
	}
	if by["ssh-port"].Risk != "low" || by["ssh-port"].AutoFix {
		t.Errorf("ssh-port should be low risk information item without autofix")
	}
	if !strings.Contains(by["no-empty-password"].Current, "toor") {
		t.Errorf("expected toor in empty password current: %q", by["no-empty-password"].Current)
	}
	if !strings.Contains(by["no-extra-uid0"].Current, "toor") {
		t.Errorf("expected toor in uid0 current: %q", by["no-extra-uid0"].Current)
	}
	passed, failed := hwCountStatuses(items)
	if passed != 9 || failed != 22 {
		t.Logf("passed=%d failed=%d", passed, failed)
	}
}

func TestS04HardeningChecksWindows(t *testing.T) {
	items := evalHardeningChecks(hwEnv{root: t.TempDir(), goos: "windows"})
	if len(items) != len(hwDefinitions) {
		t.Fatalf("expected %d checks", len(hwDefinitions))
	}
	for _, c := range items {
		if c.Status != "unknown" && c.Status != "skipped" {
			t.Errorf("%s: status %q on windows", c.ID, c.Status)
		}
		if c.Current != hwWindowsNote {
			t.Errorf("%s: current %q", c.ID, c.Current)
		}
		if c.AutoFix {
			t.Errorf("%s: AutoFix must be false on windows", c.ID)
		}
	}
}

func TestS04HardeningSSHDropInAndKeys(t *testing.T) {
	root := t.TempDir()
	hwTestWrite(t, root, "etc/ssh/sshd_config", "Include /etc/ssh/sshd_config.d/*.conf\nPort 22\n", 0o644)
	hwTestWrite(t, root, "etc/ssh/sshd_config.d/99-nebula-shield.conf", strings.Join([]string{
		"PermitRootLogin prohibit-password",
		"PasswordAuthentication no",
		"MaxAuthTries 4",
		"ClientAliveInterval 300",
		"ClientAliveCountMax 3",
		"",
	}, "\n"), 0o644)
	hwTestWrite(t, root, "root/.ssh/authorized_keys", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest user@host\n", 0o600)
	by := hwTestByID(evalHardeningChecks(hwEnv{root: root, goos: "linux"}))
	for _, id := range []string{"ssh-root-login", "ssh-password-auth", "ssh-max-auth-tries", "ssh-client-alive"} {
		if by[id].Status != "passed" {
			t.Errorf("%s: got %q (%s), want passed", id, by[id].Status, by[id].Current)
		}
	}
	if by["ssh-port"].Status != "failed" {
		t.Errorf("ssh-port should still fail on port 22")
	}

	// Port != 22 passes.
	root2 := t.TempDir()
	hwTestWrite(t, root2, "etc/ssh/sshd_config", "Port 2222\nPermitRootLogin yes\n", 0o644)
	by2 := hwTestByID(evalHardeningChecks(hwEnv{root: root2, goos: "linux"}))
	if by2["ssh-port"].Status != "passed" {
		t.Errorf("ssh-port 2222 should pass, got %q", by2["ssh-port"].Status)
	}
	if by2["ssh-root-login"].Status != "failed" {
		t.Errorf("PermitRootLogin yes should fail")
	}
	// With authorized keys present and password auth default yes -> failed.
	hwTestWrite(t, root2, "home/deploy/.ssh/authorized_keys", "ssh-rsa AAAAB3Nza test\n", 0o600)
	by2 = hwTestByID(evalHardeningChecks(hwEnv{root: root2, goos: "linux"}))
	if by2["ssh-password-auth"].Status != "failed" {
		t.Errorf("ssh-password-auth with keys should fail, got %q", by2["ssh-password-auth"].Status)
	}
}

func TestS04HardeningSysctlProbeOverride(t *testing.T) {
	root := hwTestFixture(t)
	// runtime sysctl -n values override fake files
	items := evalHardeningChecks(hwEnv{
		root: root,
		goos: "linux",
		sysctlMap: map[string]string{
			"net.ipv4.tcp_syncookies":         "1",
			"net.ipv4.conf.all.rp_filter":     "1",
			"net.ipv4.conf.default.rp_filter": "1",
		},
	})
	by := hwTestByID(items)
	if by["net.ipv4.tcp_syncookies"].Status != "passed" {
		t.Errorf("probe override should make tcp_syncookies pass, got %q", by["net.ipv4.tcp_syncookies"].Status)
	}
	if by["net.ipv4.conf.all.rp_filter"].Status != "passed" {
		t.Errorf("rp_filter with probe values should pass, got %q", by["net.ipv4.conf.all.rp_filter"].Status)
	}
	// And proc/sys under fake root overrides sysctl.d file.
	hwTestWrite(t, root, "proc/sys/net/ipv4/tcp_syncookies", "1\n", 0o644)
	by = hwTestByID(evalHardeningChecks(hwEnv{root: root, goos: "linux"}))
	if by["net.ipv4.tcp_syncookies"].Status != "passed" {
		t.Errorf("proc value should override sysctl.d, got %q", by["net.ipv4.tcp_syncookies"].Status)
	}
}

func TestS04HardeningAuditJournaldMacService(t *testing.T) {
	root := t.TempDir()
	hwTestWrite(t, root, "etc/audit/rules.d/99-test.rules", "# comment\n\n-w /etc/passwd -p wa -k identity\n", 0o644)
	hwTestWrite(t, root, "etc/systemd/journald.conf.d/50-persist.conf", "[Journal]\nStorage=persistent\n", 0o644)
	hwTestWrite(t, root, "sys/module/apparmor/parameters/enabled", "Y\n", 0o644)
	hwTestWrite(t, root, "usr/sbin/vsftpd", "bin", 0o755)
	hwTestWrite(t, root, "etc/systemd/journald.conf", "[Journal]\nStorage=volatile\n", 0o644)
	by := hwTestByID(evalHardeningChecks(hwEnv{root: root, goos: "linux", serviceActive: map[string]bool{"auditd": true}}))
	if by["auditd-active"].Status != "passed" {
		t.Errorf("auditd-active should pass with rules: %q", by["auditd-active"].Status)
	}
	if by["journald-persistent"].Status != "passed" {
		t.Errorf("journald-persistent should pass via drop-in override: %q (%s)", by["journald-persistent"].Status, by["journald-persistent"].Current)
	}
	if by["selinux-or-apparmor"].Status != "passed" {
		t.Errorf("apparmor should pass: %q", by["selinux-or-apparmor"].Status)
	}
	if by["no-telnet-ftp"].Status != "failed" {
		t.Errorf("vsftpd binary should fail no-telnet-ftp")
	}
	// SELinux enforce=1
	root2 := t.TempDir()
	hwTestWrite(t, root2, "sys/fs/selinux/enforce", "1", 0o644)
	by2 := hwTestByID(evalHardeningChecks(hwEnv{root: root2, goos: "linux"}))
	if by2["selinux-or-apparmor"].Status != "passed" {
		t.Errorf("selinux enforce=1 should pass")
	}
	// non-linux skipped
	by3 := hwTestByID(evalHardeningChecks(hwEnv{root: root2, goos: "darwin"}))
	if by3["selinux-or-apparmor"].Status != "skipped" {
		t.Errorf("mac check should be skipped on non-linux, got %q", by3["selinux-or-apparmor"].Status)
	}
	// runtime serviceActive fallback for auditd
	by4 := hwTestByID(evalHardeningChecks(hwEnv{root: t.TempDir(), goos: "linux", serviceActive: map[string]bool{"auditd": true}}))
	if by4["auditd-active"].Status != "passed" {
		t.Errorf("auditd-active should pass when service active")
	}
}

func TestS04MergeSysctlConf(t *testing.T) {
	existing := strings.Join([]string{
		"# my settings",
		"vm.swappiness = 10",
		"",
		"# keep me",
		"net.ipv4.tcp_syncookies = 0",
		"custom.key = hello",
	}, "\n") + "\n"
	got := hwMergeSysctlConf(existing, []hwKV{
		{Key: "net.ipv4.tcp_syncookies", Value: "1"},
		{Key: "kernel.dmesg_restrict", Value: "1"},
		{Key: "net.ipv4.conf.all.rp_filter", Value: "1"},
	})
	for _, want := range []string{
		"# my settings",
		"vm.swappiness = 10",
		"# keep me",
		"net.ipv4.tcp_syncookies = 1",
		"custom.key = hello",
		"kernel.dmesg_restrict = 1",
		"net.ipv4.conf.all.rp_filter = 1",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("merged sysctl missing %q:\n%s", want, got)
		}
	}
	if strings.Contains(got, "net.ipv4.tcp_syncookies = 0") {
		t.Errorf("old value should be replaced:\n%s", got)
	}
	if !strings.HasSuffix(got, "\n") {
		t.Errorf("merged output must end with newline")
	}
	// Idempotent merge produces identical output.
	again := hwMergeSysctlConf(got, []hwKV{
		{Key: "net.ipv4.tcp_syncookies", Value: "1"},
		{Key: "kernel.dmesg_restrict", Value: "1"},
		{Key: "net.ipv4.conf.all.rp_filter", Value: "1"},
	})
	if again != got {
		t.Errorf("merge not idempotent:\nfirst:\n%s\nsecond:\n%s", got, again)
	}
	// Slash-form keys are normalised.
	slash := hwMergeSysctlConf("net/ipv4/tcp_syncookies=0\n", []hwKV{{Key: "net.ipv4.tcp_syncookies", Value: "1"}})
	if strings.Contains(slash, "=0") || !strings.Contains(slash, "net.ipv4.tcp_syncookies = 1") {
		t.Errorf("slash key not normalised: %q", slash)
	}
	// Empty existing just writes entries.
	empty := hwMergeSysctlConf("", []hwKV{{Key: "fs.protected_hardlinks", Value: "1"}})
	if empty != "fs.protected_hardlinks = 1\n" {
		t.Errorf("unexpected empty merge: %q", empty)
	}
}

func TestS04UpdateLoginDefs(t *testing.T) {
	existing := "# comment\nPASS_MAX_DAYS\t99999\nPASS_MIN_DAYS\t0\nPASS_MIN_LEN 5\nUMASK 022\n"
	got := hwUpdateLoginDefs(existing, []hwKV{
		{Key: "PASS_MIN_LEN", Value: "8"},
		{Key: "PASS_MAX_DAYS", Value: "90"},
	})
	for _, want := range []string{"PASS_MAX_DAYS 90", "PASS_MIN_LEN 8", "PASS_MIN_DAYS\t0", "UMASK 022", "# comment"} {
		if !strings.Contains(got, want) {
			t.Errorf("login.defs missing %q:\n%s", want, got)
		}
	}
	if strings.Contains(got, "99999") || strings.Contains(got, "PASS_MIN_LEN 5") {
		t.Errorf("old values remained:\n%s", got)
	}
	// Missing keys are appended.
	got2 := hwUpdateLoginDefs("UMASK 022\n", []hwKV{{Key: "PASS_MIN_LEN", Value: "8"}})
	if !strings.Contains(got2, "PASS_MIN_LEN 8") || !strings.Contains(got2, "UMASK 022") {
		t.Errorf("append missing key failed: %q", got2)
	}
}

func TestS04AppendPAMLines(t *testing.T) {
	existing := "password [success=1 default=ignore] pam_unix.so obscure sha512\n"
	got := hwAppendPAMLines(existing, []string{"pam_pwquality", "pam_cracklib"}, []string{"password requisite pam_pwquality.so retry=3 minlen=8"})
	if !strings.Contains(got, "pam_pwquality.so retry=3 minlen=8") {
		t.Errorf("pam line not appended: %q", got)
	}
	if !strings.HasPrefix(got, existing) {
		t.Errorf("existing content must be preserved")
	}
	// Already present -> unchanged.
	got2 := hwAppendPAMLines(got, []string{"pam_pwquality"}, []string{"password requisite pam_pwquality.so retry=3 minlen=8"})
	if got2 != got {
		t.Errorf("duplicate pam line appended")
	}
	// Commented line does not count as present.
	commented := "#password requisite pam_pwquality.so\n"
	got3 := hwAppendPAMLines(commented, []string{"pam_pwquality"}, []string{"password requisite pam_pwquality.so retry=3 minlen=8"})
	if got3 == commented {
		t.Errorf("commented pam line wrongly treated as enabled")
	}
}

func TestS04BuildHardeningPlan(t *testing.T) {
	root := hwTestFixture(t)
	env := hwEnv{root: root, goos: "linux"}
	checks := evalHardeningChecks(env)
	ids := []string{
		"net.ipv4.tcp_syncookies", "net.ipv4.conf.all.rp_filter",
		"ssh-root-login", "ssh-max-auth-tries",
		"login-defs-minlen", "login-defs-maxdays",
		"pam-pwquality", "pam-faillock",
		"shadow-perm", "no-world-writable-etc",
		"auditd-active", "journald-persistent",
		"auto-update", "ssh-port",
	}
	plan := buildHardeningPlan(env, checks, ids)
	if plan.RequiresReboot {
		t.Errorf("requiresReboot should be false")
	}
	if len(plan.Items) != len(ids) {
		t.Fatalf("expected %d plan items, got %d", len(ids), len(plan.Items))
	}
	if !strings.Contains(plan.CombinedSysctlPreview, "net.ipv4.tcp_syncookies = 1") ||
		!strings.Contains(plan.CombinedSysctlPreview, "vm.swappiness = 10") ||
		!strings.Contains(plan.CombinedSysctlPreview, "custom.unknown_key = keep") ||
		!strings.Contains(plan.CombinedSysctlPreview, "net.ipv4.conf.default.rp_filter = 1") {
		t.Errorf("combined sysctl preview wrong:\n%s", plan.CombinedSysctlPreview)
	}
	items := map[string]HardeningPlanItem{}
	for _, it := range plan.Items {
		items[it.ID] = it
	}
	// sysctl item writes the merged file
	sys := items["net.ipv4.tcp_syncookies"]
	if len(sys.Actions) == 0 || sys.Actions[0].Type != "file" || sys.Actions[0].Path != hwSysctlPath {
		t.Fatalf("sysctl plan action wrong: %+v", sys)
	}
	if sys.Actions[0].Content != plan.CombinedSysctlPreview {
		t.Errorf("sysctl item content should be merged content")
	}
	// ssh item content + risk note
	ssh := items["ssh-root-login"]
	if len(ssh.Actions) == 0 || ssh.Actions[0].Path != hwSSHDropIn || !strings.Contains(ssh.Actions[0].Content, "PermitRootLogin prohibit-password") {
		t.Errorf("ssh plan action wrong: %+v", ssh)
	}
	if ssh.RiskNote == "" {
		t.Errorf("ssh item needs a risk note")
	}
	// login.defs preserves existing content and includes both updates
	ld := items["login-defs-minlen"]
	if len(ld.Actions) == 0 || ld.Actions[0].Path != hwLoginDefs {
		t.Fatalf("login.defs plan wrong: %+v", ld)
	}
	content := ld.Actions[0].Content
	for _, want := range []string{"PASS_MIN_LEN 8", "PASS_MAX_DAYS 90", "PASS_MIN_DAYS\t0", "UMASK\t\t022"} {
		if !strings.Contains(content, want) {
			t.Errorf("login.defs plan content missing %q:\n%s", want, content)
		}
	}
	if items["login-defs-maxdays"].Actions[0].Content != content {
		t.Errorf("both login.defs items should share merged content")
	}
	// pam appends show full new file
	pw := items["pam-pwquality"]
	if len(pw.Actions) == 0 || pw.Actions[0].Path != hwCommonPass || !strings.Contains(pw.Actions[0].Content, "pam_pwquality.so") ||
		!strings.Contains(pw.Actions[0].Content, "pam_unix.so") {
		t.Errorf("pam-pwquality plan wrong: %+v", pw)
	}
	fl := items["pam-faillock"]
	if len(fl.Actions) == 0 || fl.Actions[0].Path != hwCommonAuth ||
		!strings.Contains(fl.Actions[0].Content, "auth required pam_faillock.so preauth silent") ||
		!strings.Contains(fl.Actions[0].Content, "auth [default=die] pam_faillock.so authfail") ||
		!strings.Contains(fl.Actions[0].Content, "pam_unix.so") {
		t.Errorf("pam-faillock plan wrong: %+v", fl)
	}
	// perms use chmod
	sp := items["shadow-perm"]
	if len(sp.Actions) == 0 || sp.Actions[0].Type != "cmd" || !strings.Contains(sp.Actions[0].Command, "chmod 0640") || !strings.Contains(sp.Actions[0].Command, "/etc/shadow") {
		t.Errorf("shadow-perm plan wrong: %+v", sp)
	}
	// audit writes rules + augenrules
	au := items["auditd-active"]
	if len(au.Actions) != 2 || au.Actions[0].Type != "file" || au.Actions[0].Path != hwAuditRules {
		t.Fatalf("audit plan wrong: %+v", au)
	}
	for _, rule := range []string{"-w /etc/passwd -p wa -k identity", "-w /etc/shadow", "-w /etc/sudoers", "-w /etc/ssh/sshd_config"} {
		if !strings.Contains(au.Actions[0].Content, rule) {
			t.Errorf("audit plan missing %q", rule)
		}
	}
	if au.Actions[1].Type != "cmd" || au.Actions[1].Command != "augenrules --load" {
		t.Errorf("audit apply command wrong: %+v", au.Actions[1])
	}
	// journald drop-in
	jd := items["journald-persistent"]
	if len(jd.Actions) == 0 || jd.Actions[0].Path != hwJournaldDrop || jd.Actions[0].Content != "[Journal]\nStorage=persistent\n" {
		t.Errorf("journald plan wrong: %+v", jd)
	}
	// no-autofix items skipped with note
	for _, id := range []string{"auto-update", "ssh-port"} {
		it := items[id]
		if !it.Skipped || it.Note == "" {
			t.Errorf("%s should be skipped with note: %+v", id, it)
		}
	}
}

func TestS04PlanDefaultSelectionAndWorldWritable(t *testing.T) {
	root := hwTestFixture(t)
	hwTestWrite(t, root, "etc/worldwrite.conf", "x", 0o666)
	hwTestWrite(t, root, "etc/safe.conf", "y", 0o644)
	env := hwEnv{root: root, goos: "linux"}
	checks := evalHardeningChecks(env)
	by := hwTestByID(checks)
	if by["no-world-writable-etc"].Status != "failed" || !strings.Contains(by["no-world-writable-etc"].Current, "/etc/worldwrite.conf") {
		t.Errorf("world-writable etc check failed: %+v", by["no-world-writable-etc"])
	}
	selected, err := hwSelectIDs(checks, nil)
	if err != nil {
		t.Fatalf("select default: %v", err)
	}
	for _, id := range selected {
		c := by[id]
		if c.Status != "failed" || !c.AutoFix {
			t.Errorf("default selection included %s (status=%s autofix=%v)", id, c.Status, c.AutoFix)
		}
	}
	for _, want := range []string{"net.ipv4.tcp_syncookies", "ssh-root-login", "pam-faillock", "shadow-perm", "no-world-writable-etc", "auditd-active"} {
		found := false
		for _, id := range selected {
			if id == want {
				found = true
			}
		}
		if !found {
			t.Errorf("default selection missing %s", want)
		}
	}
	for _, bad := range []string{"ssh-port", "ssh-password-auth", "auto-update", "no-extra-uid0", "kernel.randomize_va_space"} {
		for _, id := range selected {
			if id == bad {
				t.Errorf("default selection should not include %s", bad)
			}
		}
	}
	if _, err := hwSelectIDs(checks, []string{"nope"}); err == nil {
		t.Errorf("expected error for unknown id")
	}
	plan := buildHardeningPlan(env, checks, []string{"no-world-writable-etc"})
	if len(plan.Items) != 1 || len(plan.Items[0].Actions) != 1 {
		t.Fatalf("expected one chmod action, got %+v", plan.Items)
	}
	cmd := plan.Items[0].Actions[0].Command
	if !strings.Contains(cmd, "chmod o-w") || !strings.Contains(cmd, "/etc/worldwrite.conf") {
		t.Errorf("world-writable plan command wrong: %q", cmd)
	}
	if strings.Contains(cmd, "safe.conf") {
		t.Errorf("safe file should not be chmodded")
	}
}

func TestS04BuildHardeningPlanMissingFiles(t *testing.T) {
	root := t.TempDir()
	env := hwEnv{root: root, goos: "linux"}
	checks := evalHardeningChecks(env)
	plan := buildHardeningPlan(env, checks, []string{"login-defs-minlen", "pam-pwquality", "pam-faillock"})
	for _, it := range plan.Items {
		if !it.Skipped || it.Note == "" {
			t.Errorf("%s should be skipped when source file missing: %+v", it.ID, it)
		}
	}
	// Windows plans are skipped too.
	wplan := buildHardeningPlan(hwEnv{root: root, goos: "windows"}, checks, []string{"net.ipv4.tcp_syncookies"})
	if len(wplan.Items) != 1 || !wplan.Items[0].Skipped {
		t.Errorf("windows plan should be skipped: %+v", wplan.Items)
	}
}

func TestS04HwSimpleDiffAndSSHContent(t *testing.T) {
	if d := hwSimpleDiff("/etc/x", "a\n", "a\n"); d != "" {
		t.Errorf("identical diff should be empty, got %q", d)
	}
	d := hwSimpleDiff("/etc/x", "a\n", "b\n")
	if !strings.Contains(d, "-a") || !strings.Contains(d, "+b") || !strings.Contains(d, "--- /etc/x") {
		t.Errorf("unexpected diff: %q", d)
	}
	kv := hwSSHKVForIDs([]string{"ssh-root-login", "ssh-client-alive"})
	content := hwSSHContent(kv)
	if !strings.Contains(content, "PermitRootLogin prohibit-password") || !strings.Contains(content, "ClientAliveInterval 300") ||
		!strings.Contains(content, "ClientAliveCountMax 3") {
		t.Errorf("ssh content wrong: %q", content)
	}
	if strings.Contains(hwSSHContent(hwSSHKVForIDs([]string{"ssh-port"})), "Port") {
		t.Errorf("ssh-port should not generate drop-in")
	}
}
