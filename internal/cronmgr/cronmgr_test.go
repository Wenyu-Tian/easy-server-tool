package cronmgr

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

/* ------------------------------ cronToOnCalendar ------------------------------ */

func TestCronToOnCalendarBasic(t *testing.T) {
	cases := []struct {
		expr string
		want string
	}{
		{"* * * * *", "*-*-* *:*:00"},
		{"*/5 * * * *", "*-*-* *:00/5:00"},
		{"*/15 * * * *", "*-*-* *:00/15:00"},
		{"0 * * * *", "*-*-* *:00:00"},
		{"0 3 * * *", "*-*-* 03:00:00"},
		{"30 3 * * *", "*-*-* 03:30:00"},
		{"30 4 * * 1", "Mon *-*-* 04:30:00"},
		{"0 4 * * 0", "Sun *-*-* 04:00:00"},
		{"0 4 * * 7", "Sun *-*-* 04:00:00"},
		{"30 4 * * 1-5", "Mon..Fri *-*-* 04:30:00"},
		{"0 3 * * 1,3,5", "Mon,Wed,Fri *-*-* 03:00:00"},
		{"0 2 1 * *", "*-*-01 02:00:00"},
		{"0 2 1,15 * *", "*-*-01,15 02:00:00"},
		{"0 2 */5 * *", "*-*-01/5 02:00:00"},
		{"15,45 * * * *", "*-*-* *:15,45:00"},
		{"0 9-17 * * *", "*-*-* 09..17:00:00"},
		{"0 9-17/2 * * *", "*-*-* 09..17/2:00:00"},
		{"0 3 * * 5-0", "Fri..Sun *-*-* 03:00:00"},
		{"5 0 * 1 *", "*-01-* 00:05:00"},
		{"0 0 1 1 *", "*-01-01 00:00:00"},
		{"0 0 * JAN,JUN *", "*-01,06-* 00:00:00"},
		{"0 0 * * MON-FRI", "Mon..Fri *-*-* 00:00:00"},
		{"0 0 * * SUN", "Sun *-*-* 00:00:00"},
		{"0 0 * * 1-7", "*-*-* 00:00:00"},
		{"0 0 * * 0-6", "*-*-* 00:00:00"},
		{"*/10 8-18/2 * * 1-5", "Mon..Fri *-*-* 08..18/2:00/10:00"},
		{"0 12 1 * 1", ""}, // complex: both dom and dow restricted
	}
	for _, c := range cases {
		got, err := cronToOnCalendar(c.expr)
		if c.want == "" {
			if err == nil {
				t.Errorf("cronToOnCalendar(%q) = %q, want error", c.expr, got)
				continue
			}
			if !errors.Is(err, ErrComplexCron) || !strings.Contains(err.Error(), "复杂表达式请直接填写 systemd OnCalendar") {
				t.Errorf("cronToOnCalendar(%q) error = %v, want ErrComplexCron", c.expr, err)
			}
			continue
		}
		if err != nil {
			t.Errorf("cronToOnCalendar(%q) unexpected error: %v", c.expr, err)
			continue
		}
		if got != c.want {
			t.Errorf("cronToOnCalendar(%q) = %q, want %q", c.expr, got, c.want)
		}
	}
}

func TestCronToOnCalendarInvalid(t *testing.T) {
	bad := []string{
		"",
		"* * * *",
		"* * * * * *",
		"60 * * * *",
		"* 24 * * *",
		"* * 0 * *",
		"* * 32 * *",
		"* * * 13 *",
		"* * * * 8",
		"*/0 * * * *",
		"*/x * * * *",
		"1-5-7 * * * *",
		"5-1 * * * *",
		"1,,2 * * * *",
		"a * * * *",
		"* * * FOO *",
		"* * * * FRIDAY",
		"0 0 ? * *",
		"0 0 * * ?",
	}
	for _, expr := range bad {
		if got, err := cronToOnCalendar(expr); err == nil {
			t.Errorf("cronToOnCalendar(%q) = %q, want error", expr, got)
		} else if !strings.Contains(err.Error(), "Cron 表达式") && !strings.Contains(err.Error(), "Cron") {
			t.Errorf("cronToOnCalendar(%q) error not in Chinese cron message: %v", expr, err)
		}
	}
}

// TestCronToOnCalendarAcceptedBySystemd validates generated expressions with
// the local systemd-analyze binary when available.
func TestCronToOnCalendarAcceptedBySystemd(t *testing.T) {
	bin, err := exec.LookPath("systemd-analyze")
	if err != nil {
		t.Skip("systemd-analyze not available")
	}
	exprs := []string{
		"* * * * *",
		"*/5 * * * *",
		"*/15 * * * *",
		"0 * * * *",
		"0 3 * * *",
		"30 3 * * *",
		"30 4 * * 1",
		"0 4 * * 0",
		"30 4 * * 1-5",
		"0 3 * * 1,3,5",
		"0 2 1 * *",
		"0 2 1,15 * *",
		"0 2 */5 * *",
		"15,45 * * * *",
		"0 9-17 * * *",
		"0 9-17/2 * * *",
		"0 3 * * 5-0",
		"5 0 * 1 *",
		"0 0 1 1 *",
		"0 0 * JAN,JUN *",
		"0 0 * * MON-FRI",
		"0 0 * * SUN",
		"*/10 8-18/2 * * 1-5",
		"0 0 * * 2,4,6",
		"30 2 * * 6,0",
		"1-10/3 * * * *",
		"0 0 * */3 *",
		"0 0 */10 * *",
	}
	for _, expr := range exprs {
		onCal, err := cronToOnCalendar(expr)
		if err != nil {
			t.Errorf("cronToOnCalendar(%q) error: %v", expr, err)
			continue
		}
		cmd := exec.Command(bin, "calendar", "--", onCal)
		cmd.Env = append(os.Environ(), "LC_ALL=C", "TZ=UTC")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Errorf("systemd-analyze rejected %q (from %q): %v\n%s", onCal, expr, err, out)
		}
	}
}

/* ------------------------------ OnCalendar ------------------------------ */

func TestValidateOnCalendarSyntax(t *testing.T) {
	good := []string{"Mon..Fri 09:00", "*-*-* 03:30:00", "daily", "hourly", "weekly", "*-*-01 02:00:00", "Sun *-*-* 04:00:00"}
	for _, e := range good {
		if err := ValidateOnCalendarSyntax(e); err != nil {
			t.Errorf("ValidateOnCalendarSyntax(%q) = %v, want nil", e, err)
		}
	}
	bad := []string{"", "-x", "foo%bar", "a\nb", "@daily", "bad;expr", strings.Repeat("a", 300)}
	// "not a calendar" passes local safety checks and is rejected by systemd-analyze on the host.
	if err := ValidateOnCalendarSyntax("not a calendar"); err != nil {
		t.Errorf("local syntax check should defer to systemd-analyze for %q: %v", "not a calendar", err)
	}
	for _, e := range bad {
		if err := ValidateOnCalendarSyntax(e); err == nil {
			t.Errorf("ValidateOnCalendarSyntax(%q) = nil, want error", e)
		}
	}
}

func TestParseCalendarAnalysis(t *testing.T) {
	out := `Normalized form: *-*-* 03:30:00
    Next elapse: Tue 2026-12-22 03:30:00 UTC
       (in UTC): Tue 2026-12-22 03:30:00 UTC
       From now: 22h left
`
	norm, next, ok := ParseCalendarAnalysis(out)
	if norm != "*-*-* 03:30:00" || !ok {
		t.Fatalf("norm=%q next=%v ok=%v", norm, next, ok)
	}
	want := time.Date(2026, 12, 22, 3, 30, 0, 0, time.UTC)
	if !next.Equal(want) {
		t.Errorf("next=%v want %v", next, want)
	}
	// With fractional seconds
	_, n2, ok2 := ParseCalendarAnalysis("Normalized form: *-*-* *:00/5:00\n    Next elapse: Mon 2026-12-21 05:05:00.123456 UTC\n")
	if !ok2 || n2.Second() != 0 || n2.Nanosecond() != 123456000 {
		t.Errorf("fractional parse failed: %v %v", n2, ok2)
	}
}

func TestParseSystemdUTC(t *testing.T) {
	ts, ok := parseSystemdUTC("Mon 2026-12-21 05:33:13.443799 UTC")
	if !ok || ts.Year() != 2026 || ts.Hour() != 5 {
		t.Fatalf("got %v ok=%v", ts, ok)
	}
	if _, ok := parseSystemdUTC("n/a"); ok {
		t.Error("n/a should not parse")
	}
	if _, ok := parseSystemdUTC(""); ok {
		t.Error("empty should not parse")
	}
	ts2, ok := parseSystemdUTC("Tue 2026-12-22 03:30:00 UTC")
	if !ok || ts2.Minute() != 30 {
		t.Fatalf("got %v ok=%v", ts2, ok)
	}
}

/* ------------------------------ human descriptions ------------------------------ */

func TestDescribeCron(t *testing.T) {
	cases := map[string]string{
		"* * * * *":     "每分钟",
		"*/5 * * * *":   "每 5 分钟",
		"*/15 * * * *":  "每 15 分钟",
		"0 * * * *":     "每小时整点",
		"30 * * * *":    "每小时第 30 分钟",
		"30 3 * * *":    "每天 03:30",
		"0 3 * * *":     "每天 03:00",
		"0 4 * * 1":     "每周一 04:00",
		"30 4 * * 1-5":  "每周一至周五 04:30",
		"0 3 * * 1,3,5": "每周一、周三、周五 03:00",
		"0 2 1 * *":     "每月 1 日 02:00",
		"0 2 1,15 * *":  "每月 1、15 日 02:00",
		"0 0 * * 0":     "每周日 00:00",
		"0 0 1 1 *":     "每年 1 月 1 日 00:00",
		"30 8,18 * * *": "每天 08:30、18:30",
		"bad expr":      "",
		"0 12 1 * 1":    "", // Or-semantics not humanized
		"*/10 3 * * *":  "每天 03 点内每 10 分钟",
	}
	for expr, want := range cases {
		if got := DescribeCron(expr); got != want {
			t.Errorf("DescribeCron(%q) = %q, want %q", expr, got, want)
		}
	}
}

func TestDescribeOnCalendar(t *testing.T) {
	cases := []struct {
		expr, norm, want string
	}{
		{"daily", "", "每天 00:00"},
		{"hourly", "", "每小时"},
		{"weekly", "", "每周一 00:00"},
		{"monthly", "", "每月 1 日 00:00"},
		{"*-*-* 03:30:00", "*-*-* 03:30:00", "每天 03:30"},
		{"Mon..Fri 09:00", "Mon..Fri *-*-* 09:00:00", "每周一至周五 09:00"},
		{"Mon *-*-* 04:00:00", "Mon *-*-* 04:00:00", "每周一 04:00"},
		{"Mon,Wed,Fri *-*-* 09:00:00", "Mon,Wed,Fri *-*-* 09:00:00", "每周一、周三、周五 09:00"},
		{"*-*-01 02:00:00", "*-*-01 02:00:00", "每月 1 日 02:00"},
		{"*-*-01,15 03:00:00", "*-*-01,15 03:00:00", "每月 1、15 日 03:00"},
		{"*-*-* *:*:00", "*-*-* *:*:00", "每分钟"},
		{"*-*-* *:00/5:00", "*-*-* *:00/5:00", "每 5 分钟"},
		{"*-*-* *:30:00", "*-*-* *:30:00", "每小时第 30 分钟"},
		{"", "", ""},
	}
	for _, c := range cases {
		if got := DescribeOnCalendar(c.expr, c.norm); got != c.want {
			t.Errorf("DescribeOnCalendar(%q,%q) = %q, want %q", c.expr, c.norm, got, c.want)
		}
	}
}

/* ------------------------------ command escaping / unit templates ------------------------------ */

func TestSystemdExecArg(t *testing.T) {
	cases := []struct {
		cmd  string
		want string
	}{
		{"echo hello", `'echo hello'`},
		{"echo 'x'", `'echo '\''x'\'''`},
		{"echo $HOME && date", `'echo $HOME && date'`},
		{"printf 100%", `'printf 100%%'`},
		{"echo back\\slash", `'echo back\\slash'`},
		{"echo 中文", `'echo 中文'`},
		{`echo "dq" ; echo a\b 'q' 50%`, `'echo "dq" ; echo a\\b '\''q'\'' 50%%'`},
	}
	for _, c := range cases {
		got := SystemdExecArg(c.cmd)
		if got != c.want {
			t.Errorf("SystemdExecArg(%q) = %q, want %q", c.cmd, got, c.want)
		}
		for _, r := range []string{"\n", "\r"} {
			if strings.Contains(got, r) {
				t.Errorf("escaped arg contains newline: %q", got)
			}
		}
		if u := UnescapeSystemdExecArg(got); u != c.cmd {
			t.Errorf("UnescapeSystemdExecArg(%q) = %q, want %q", got, u, c.cmd)
		}
	}
}

func TestBuildUnits(t *testing.T) {
	svc := BuildServiceUnit(ServiceUnitParams{
		Name: "cron-test", DisplayName: "测试任务", Command: "echo 'hi' && date", User: "ubuntu", TimeoutSec: 120,
	})
	for _, want := range []string{
		"Description=Nebula Cron: 测试任务",
		"After=network-online.target",
		"Type=oneshot",
		"User=ubuntu",
		`ExecStart=/bin/sh -c 'echo '\''hi'\'' && date'`,
		"TimeoutStartSec=120s",
		"StandardOutput=journal",
		"StandardError=journal",
	} {
		if !strings.Contains(svc, want) {
			t.Errorf("service unit missing %q:\n%s", want, svc)
		}
	}
	// Default display name & timeout
	svc2 := BuildServiceUnit(ServiceUnitParams{Name: "abc", Command: "true", User: "root"})
	if !strings.Contains(svc2, "Description=Nebula Cron: abc") || !strings.Contains(svc2, "TimeoutStartSec=300s") {
		t.Errorf("defaults wrong:\n%s", svc2)
	}
	// Percent in display name is escaped
	svc3 := BuildServiceUnit(ServiceUnitParams{Name: "abc", DisplayName: "100%", Command: "true", User: "root"})
	if !strings.Contains(svc3, "Description=Nebula Cron: 100%%") {
		t.Errorf("percent not escaped:\n%s", svc3)
	}
	timer := BuildTimerUnit(TimerUnitParams{Name: "cron-test", OnCalendar: "*-*-* 03:30:00"})
	for _, want := range []string{
		"Description=Nebula Cron Timer: cron-test",
		"OnCalendar=*-*-* 03:30:00",
		"Persistent=true",
		"AccuracySec=1s",
		"Unit=nebula-cron-cron-test.service",
		"WantedBy=timers.target",
	} {
		if !strings.Contains(timer, want) {
			t.Errorf("timer unit missing %q:\n%s", want, timer)
		}
	}
}

func TestParseUnits(t *testing.T) {
	svc := BuildServiceUnit(ServiceUnitParams{Name: "x1", DisplayName: "X One", Command: "echo 50% 'a b'", User: "ubuntu", TimeoutSec: 45})
	ps := ParseServiceUnit(svc)
	if ps.DisplayName != "X One" || ps.User != "ubuntu" || ps.TimeoutSec != 45 || ps.Command != "echo 50% 'a b'" {
		t.Errorf("ParseServiceUnit = %+v", ps)
	}
	timer := BuildTimerUnit(TimerUnitParams{Name: "x1", OnCalendar: "Mon..Fri 09:00"})
	if got := ParseTimerUnit(timer); got != "Mon..Fri 09:00" {
		t.Errorf("ParseTimerUnit = %q", got)
	}
}

/* ------------------------------ validation ------------------------------ */

func TestValidation(t *testing.T) {
	goodNames := []string{"cron-test-echo", "ab", "a1", strings.Repeat("a", 41)}
	for _, n := range goodNames {
		if _, err := ValidateTaskName(n); err != nil {
			t.Errorf("ValidateTaskName(%q) error: %v", n, err)
		}
	}
	badNames := []string{"", "a", "Aaa", "bad_name", "-abc", "has space", "中文", strings.Repeat("a", 42), "a/b"}
	for _, n := range badNames {
		if _, err := ValidateTaskName(n); err == nil {
			t.Errorf("ValidateTaskName(%q) want error", n)
		}
	}
	if u, err := ValidateUser(""); err != nil || u != "root" {
		t.Errorf("default user = %q, %v", u, err)
	}
	if _, err := ValidateUser("ubuntu"); err != nil {
		t.Errorf("ubuntu invalid: %v", err)
	}
	if _, err := ValidateUser("_svc-1"); err != nil {
		t.Errorf("_svc-1 invalid: %v", err)
	}
	for _, u := range []string{"Root", "1abc", "a b", "a;b", strings.Repeat("a", 33)} {
		if _, err := ValidateUser(u); err == nil {
			t.Errorf("ValidateUser(%q) want error", u)
		}
	}
	if cmd, err := ValidateCommand("echo hi && date"); err != nil || cmd != "echo hi && date" {
		t.Errorf("ValidateCommand failed: %q %v", cmd, err)
	}
	for _, c := range []string{"", "   ", "echo a\x00b", "echo a\necho b", "echo a\rb"} {
		if _, err := ValidateCommand(c); err == nil {
			t.Errorf("ValidateCommand(%q) want error", c)
		}
	}
	if n, err := ValidateTimeout(0); err != nil || n != 300 {
		t.Errorf("default timeout = %d, %v", n, err)
	}
	if n, err := ValidateTimeout(60); err != nil || n != 60 {
		t.Errorf("timeout 60 = %d, %v", n, err)
	}
	for _, v := range []int{-1, 86401} {
		if _, err := ValidateTimeout(v); err == nil {
			t.Errorf("ValidateTimeout(%d) want error", v)
		}
	}
}

/* ------------------------------ crontab parsing ------------------------------ */

func TestParseCronLines(t *testing.T) {
	content := `# comment
PATH=/usr/lib/sysstat:/usr/sbin:/usr/bin

5-55/10 * * * * root command -v debian-sa1 > /dev/null && debian-sa1 1 1
30 3 * * 0 root test -e /run/systemd/system || SERVICE_MODE=1 /usr/lib/foo
@daily root /usr/local/bin/cleanup.sh
MAILTO=""
`
	lines := ParseCronLines(content, true)
	if len(lines) != 3 {
		t.Fatalf("len = %d: %+v", len(lines), lines)
	}
	if lines[0].Schedule != "5-55/10 * * * *" || lines[0].User != "root" || lines[0].Command != "command -v debian-sa1 > /dev/null && debian-sa1 1 1" {
		t.Errorf("line0 = %+v", lines[0])
	}
	if lines[1].User != "root" || !strings.Contains(lines[1].Command, "SERVICE_MODE=1") {
		t.Errorf("line1 = %+v", lines[1])
	}
	if lines[2].Schedule != "@daily" || lines[2].User != "root" || lines[2].Command != "/usr/local/bin/cleanup.sh" {
		t.Errorf("line2 = %+v", lines[2])
	}

	userTab := "*/5 * * * * /usr/bin/backup.sh --all\n0 3 * * * echo hi\n# comment\n"
	ul := ParseCronLines(userTab, false)
	if len(ul) != 2 {
		t.Fatalf("user tab len = %d", len(ul))
	}
	if ul[0].Schedule != "*/5 * * * *" || ul[0].Command != "/usr/bin/backup.sh --all" || ul[0].User != "" {
		t.Errorf("ul0 = %+v", ul[0])
	}
	if ul[1].Command != "echo hi" {
		t.Errorf("ul1 = %+v", ul[1])
	}
	if got := ParseCronLines("", true); len(got) != 0 {
		t.Errorf("empty crontab parsed %d lines", len(got))
	}
}

/* ------------------------------ journal parsing ------------------------------ */

func TestParseJournalRuns(t *testing.T) {
	lines := []string{
		"2026-12-21T13:10:44+0800 host systemd[1]: Starting Nebula Cron: cron-test-fail...",
		"2026-12-21T13:10:44+0800 host sh[123]: cron-ok-1",
		"2026-12-21T13:10:44+0800 host systemd[1]: nebula-cron-cron-test-fail.service: Main process exited, code=exited, status=3/NOTIMPLEMENTED",
		"2026-12-21T13:10:44+0800 host systemd[1]: nebula-cron-cron-test-fail.service: Failed with result 'exit-code'.",
		"2026-12-21T13:10:44+0800 host systemd[1]: Failed to start Nebula Cron: cron-test-fail.",
		"2026-12-21T13:11:00+0800 host systemd[1]: Starting Nebula Cron: cron-test-echo...",
		"2026-12-21T13:11:00+0800 host sh[124]: cron-ok-2",
		"2026-12-21T13:11:00+0800 host systemd[1]: nebula-cron-cron-test-echo.service: Deactivated successfully.",
		"2026-12-21T13:11:00+0800 host systemd[1]: Finished Nebula Cron: cron-test-echo.",
	}
	runs := ParseJournalRuns(lines, 10)
	if len(runs) != 2 {
		t.Fatalf("runs = %+v", runs)
	}
	// newest first
	if runs[0].Result != "success" || runs[0].ExitCode == nil || *runs[0].ExitCode != 0 {
		t.Errorf("run0 = %+v", runs[0])
	}
	if runs[0].TS != "2026-12-21T05:11:00Z" {
		t.Errorf("run0 ts = %q", runs[0].TS)
	}
	if runs[1].Result != "exit-code" || runs[1].ExitCode == nil || *runs[1].ExitCode != 3 {
		t.Errorf("run1 = %+v", runs[1])
	}
	if !strings.Contains(runs[1].Message, "Failed to start") {
		t.Errorf("run1 message = %q", runs[1].Message)
	}
	// Cap to max 10, newest kept.
	many := []string{}
	for i := 0; i < 15; i++ {
		many = append(many, "2026-12-21T13:10:44+0800 host systemd[1]: Starting x...")
		many = append(many, "2026-12-21T13:10:44+0800 host systemd[1]: Finished x.")
	}
	if got := ParseJournalRuns(many, 10); len(got) != 10 {
		t.Errorf("cap len = %d", len(got))
	}
	if got := ParseJournalRuns(nil, 10); len(got) != 0 {
		t.Errorf("nil lines -> %v", got)
	}
}

/* ------------------------------ metadata store ------------------------------ */

func TestMetaStore(t *testing.T) {
	dir := t.TempDir()
	store := NewMetaStore(dir)
	if err := store.Put("h1", "task-a", &TaskMeta{DisplayName: "A", Command: "echo a", OnCalendar: "*-*-* 03:30:00", TimeoutSec: 300}); err != nil {
		t.Fatal(err)
	}
	if err := store.RecordRunNow("h1", "task-a", RunNowRecord{TS: "2026-12-21T05:00:00Z", Success: true, ExitCode: 0, DurationMs: 12}); err != nil {
		t.Fatal(err)
	}
	got, ok := store.Get("h1", "task-a")
	if !ok || got.DisplayName != "A" || got.CreatedAt == "" || got.LastRunNow == nil || !got.LastRunNow.Success {
		t.Fatalf("got = %+v", got)
	}
	// File permissions 0600 and valid JSON.
	info, err := os.Stat(filepath.Join(dir, "cron-manager.json"))
	if err != nil {
		t.Fatal(err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Errorf("permissions = %o, want 600", perm)
	}
	data, _ := os.ReadFile(filepath.Join(dir, "cron-manager.json"))
	var doc map[string]any
	if err := json.Unmarshal(data, &doc); err != nil {
		t.Fatalf("stored json invalid: %v", err)
	}
	// Update keeps CreatedAt and lastRunNow; unknown host returns empty.
	oldCreated := got.CreatedAt
	if err := store.Put("h1", "task-a", &TaskMeta{DisplayName: "A2", Command: "echo b"}); err != nil {
		t.Fatal(err)
	}
	got2, _ := store.Get("h1", "task-a")
	if got2.DisplayName != "A2" || got2.CreatedAt != oldCreated || got2.LastRunNow == nil {
		t.Errorf("updated meta = %+v", got2)
	}
	if m := store.ListHost("unknown"); len(m) != 0 {
		t.Errorf("unknown host meta = %v", m)
	}
	if err := store.Delete("h1", "task-a"); err != nil {
		t.Fatal(err)
	}
	if _, ok := store.Get("h1", "task-a"); ok {
		t.Error("deleted entry still present")
	}
}

func TestMetaStoreInMemory(t *testing.T) {
	store := NewMetaStore("")
	if err := store.Put("h", "n1", &TaskMeta{DisplayName: "N"}); err != nil {
		t.Fatal(err)
	}
	if m, ok := store.Get("h", "n1"); !ok || m.DisplayName != "N" {
		t.Fatalf("in-memory store failed: %+v", m)
	}
}

/* ------------------------------ helpers / parsing ------------------------------ */

func TestParseSectionsAndShow(t *testing.T) {
	out := `NEBULA_CRON_ACTIVE=active
NEBULA_CRON_ENABLED=enabled
NEBULA_SYSTEMD_TIMERS=5
NEBULA_ROOT_TAB=` + encodeBase64("30 3 * * * /bin/foo\n") + `
NEBULA_SHOW_BEGIN
Id=nebula-cron-a.timer
LoadState=loaded
ActiveState=active
UnitFileState=enabled
NextElapseUSecRealtime=Tue 2026-12-22 03:30:00 UTC

Id=nebula-cron-a.service
LoadState=loaded
ActiveState=inactive
Result=success
ExecMainStatus=0
ExecMainStartTimestamp=Mon 2026-12-21 05:33:13.436614 UTC
NEBULA_SHOW_END
NEBULA_TIMERS_BEGIN
[{"next":1797881400000000,"left":1797881400000000,"last":0,"passed":0,"unit":"nebula-cron-a.timer","activates":"nebula-cron-a.service"}]
NEBULA_TIMERS_END
`
	p := parseSections(out)
	if p.marker("CRON_ACTIVE") != "active" || p.marker("SYSTEMD_TIMERS") != "5" {
		t.Errorf("markers = %v", p.markers)
	}
	show := parseShowBlocks(p.section("SHOW"))
	if len(show) != 2 || show["nebula-cron-a.timer"]["ActiveState"] != "active" {
		t.Errorf("show = %v", show)
	}
	timers := parseTimerJSON(p.section("TIMERS"))
	if timers["nebula-cron-a.timer"].Next != 1797881400000000 {
		t.Errorf("timers = %v", timers)
	}
	sc, cs, n := parseSystemCronParts(p)
	if !cs.Active || !cs.Enabled || n != 5 || len(sc.RootCrontab) != 1 {
		t.Errorf("system cron parse: %+v %+v %d", sc, cs, n)
	}
}

func TestBuildTaskInfo(t *testing.T) {
	svc := BuildServiceUnit(ServiceUnitParams{Name: "demo", DisplayName: "演示", Command: "echo ok", User: "ubuntu", TimeoutSec: 60})
	timer := BuildTimerUnit(TimerUnitParams{Name: "demo", OnCalendar: "*-*-* 03:30:00"})
	timerBlock := map[string]string{
		"ActiveState":            "active",
		"UnitFileState":          "enabled",
		"NextElapseUSecRealtime": "Tue 2026-12-22 03:30:00 UTC",
		"LastTriggerUSec":        "",
	}
	svcBlock := map[string]string{
		"ActiveState":            "inactive",
		"Result":                 "success",
		"ExecMainStatus":         "0",
		"ExecMainStartTimestamp": "Mon 2026-12-21 05:33:13.436614 UTC",
		"ExecMainExitTimestamp":  "Mon 2026-12-21 05:33:13.442945 UTC",
	}
	meta := &TaskMeta{DisplayName: "演示任务", Description: "desc", Cron: "30 3 * * *", OnCalendar: "*-*-* 03:30:00", Command: "echo ok", User: "ubuntu", TimeoutSec: 60}
	task := buildTaskInfo("demo", timerBlock, svcBlock, nil, timer, svc, meta)
	if task.Status != "active" || !task.Enabled || task.NextRun != "2026-12-22T03:30:00Z" {
		t.Errorf("task = %+v", task)
	}
	if task.Schedule.Human != "每天 03:30" || task.Schedule.Cron != "30 3 * * *" {
		t.Errorf("schedule = %+v", task.Schedule)
	}
	if task.LastRun == nil || task.LastRun.Result != "success" || task.LastRun.ExitCode == nil || *task.LastRun.ExitCode != 0 {
		t.Errorf("lastRun = %+v", task.LastRun)
	}
	if task.LastRun.TS != "2026-12-21T05:33:13Z" {
		t.Errorf("lastRun ts = %q", task.LastRun.TS)
	}
	if task.DisplayName != "演示任务" || task.Unit != "nebula-cron-demo.timer" || task.TimeoutSec != 60 {
		t.Errorf("task meta = %+v", task)
	}
	// Failed service run via lastRunNow.
	meta2 := *meta
	meta2.Cron = ""
	meta2.LastRunNow = &RunNowRecord{TS: "2026-12-22T00:00:00Z", Success: false, ExitCode: 3}
	task2 := buildTaskInfo("demo", timerBlock, svcBlock, nil, timer, svc, &meta2)
	if task2.LastRun == nil || task2.LastRun.Result != "exit-code" || *task2.LastRun.ExitCode != 3 {
		t.Errorf("lastRun (run-now) = %+v", task2.LastRun)
	}
	if task2.Schedule.Human != "每天 03:30" {
		t.Errorf("human from onCalendar = %q", task2.Schedule.Human)
	}
}

/* ------------------------------ handler with fake runner ------------------------------ */

type fakeRunner struct {
	calls    []string
	handlers []func(cmd string) sshpkg.ExecResult
}

func (f *fakeRunner) Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error) {
	f.calls = append(f.calls, command)
	if len(f.handlers) == 0 {
		return sshpkg.ExecResult{}, nil
	}
	h := f.handlers[0]
	if len(f.handlers) > 1 {
		f.handlers = f.handlers[1:]
	}
	return h(command), nil
}

func TestHandlerRoutingAndErrors(t *testing.T) {
	dir := t.TempDir()
	fr := &fakeRunner{}
	h := NewHandlerWithDeps(Deps{
		DataDir: dir,
		HostCreds: func(id string) (any, error) {
			if id == "missing" {
				return nil, errors.New("主机不存在")
			}
			return nil, nil
		},
		NewRunner: func(rec *models.HostRecord) (Runner, func(), error) { return fr, func() {}, nil },
	})
	// Root info endpoint
	rec := httptestDo(t, h, "GET", "/", "")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "cron-manager") {
		t.Errorf("root: %d %s", rec.Code, rec.Body.String())
	}
	// Missing hostId → 400
	rec = httptestDo(t, h, "GET", "/tasks", "")
	if rec.Code != 400 {
		t.Errorf("missing hostId: %d %s", rec.Code, rec.Body.String())
	}
	// Unknown path → 404
	rec = httptestDo(t, h, "GET", "/nope", "")
	if rec.Code != 404 {
		t.Errorf("unknown path: %d", rec.Code)
	}
	// Missing name on detail
	rec = httptestDo(t, h, "GET", "/tasks/detail?hostId=h1", "")
	if rec.Code != 400 {
		t.Errorf("detail missing name: %d", rec.Code)
	}
	// Invalid name on create (validation happens before host use — but hostCreds returns nil)
	fr.handlers = []func(string) sshpkg.ExecResult{
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{} },
	}
	rec = httptestDo(t, h, "POST", "/tasks/create", `{"hostId":"h1","name":"BAD","cronExpr":"* * * * *","command":"true"}`)
	if rec.Code != 500 && rec.Code != 400 {
		t.Errorf("bad host creds create: %d %s", rec.Code, rec.Body.String())
	}
}

func TestHandlerSystemCronWithFakeRunner(t *testing.T) {
	dir := t.TempDir()
	rootTab := "0 2 * * * /usr/local/bin/root-job.sh\n"
	crond := "5-55/10 * * * * root command -v debian-sa1 > /dev/null && debian-sa1 1 1\n"
	scriptOut := "NEBULA_CRON_ACTIVE=active\nNEBULA_CRON_ENABLED=enabled\nNEBULA_SYSTEMD_TIMERS=3\n" +
		"NEBULA_ROOT_TAB=" + encodeBase64(rootTab) + "\n" +
		"NEBULA_SPOOL_BEGIN\nNEBULA_SPOOL_FILE=ubuntu\n" + encodeBase64("*/5 * * * * /bin/echo hi\n") + "\nNEBULA_SPOOL_END\n" +
		"NEBULA_CROND_BEGIN\nNEBULA_CROND_FILE=sysstat\n" + encodeBase64(crond) + "\nNEBULA_CROND_END\n" +
		"NEBULA_SHOW_BEGIN\nNEBULA_SHOW_END\nNEBULA_TIMERS_BEGIN\n[]\nNEBULA_TIMERS_END\n" +
		"NEBULA_UNITS_BEGIN\nNEBULA_UNITS_END\n"
	recMap := &models.HostRecord{ID: "h1", Name: "Host1"}
	fr := &fakeRunner{handlers: []func(string) sshpkg.ExecResult{
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 0, Stdout: scriptOut} },
	}}
	h := NewHandlerWithDeps(Deps{
		DataDir: dir,
		HostCreds: func(id string) (any, error) {
			return recMap, nil
		},
		NewRunner: func(rec *models.HostRecord) (Runner, func(), error) { return fr, func() {}, nil },
	})
	rec := httptestDo(t, h, "GET", "/tasks?hostId=h1", "")
	if rec.Code != 200 {
		t.Fatalf("GET /tasks: %d %s", rec.Code, rec.Body.String())
	}
	var resp TasksResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if !resp.CronService.Active || !resp.CronService.Enabled || resp.SystemdTimers != 3 {
		t.Errorf("cronService = %+v timers=%d", resp.CronService, resp.SystemdTimers)
	}
	if len(resp.SystemCron.RootCrontab) != 1 || !strings.Contains(resp.SystemCron.RootCrontab[0], "root-job.sh") {
		t.Errorf("root crontab = %v", resp.SystemCron.RootCrontab)
	}
	if len(resp.SystemCron.EtcCronD) != 1 || resp.SystemCron.EtcCronD[0].File != "sysstat" || len(resp.SystemCron.EtcCronD[0].Lines) != 1 {
		t.Errorf("etcCronD = %+v", resp.SystemCron.EtcCronD)
	}
	if len(resp.SystemCron.UserCrontabs) != 1 || resp.SystemCron.UserCrontabs[0].User != "ubuntu" {
		t.Errorf("user crontabs = %+v", resp.SystemCron.UserCrontabs)
	}
	if resp.Tasks == nil || len(resp.Tasks) != 0 {
		t.Errorf("tasks = %+v", resp.Tasks)
	}

	// /system-cron
	fr.handlers = []func(string) sshpkg.ExecResult{
		func(string) sshpkg.ExecResult {
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_CRON_ACTIVE=active\n" + extractSystemCron(scriptOut)}
		},
	}
	rec = httptestDo(t, h, "GET", "/system-cron?hostId=h1", "")
	if rec.Code != 200 {
		t.Fatalf("GET /system-cron: %d %s", rec.Code, rec.Body.String())
	}
	var scr SystemCronResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &scr); err != nil {
		t.Fatal(err)
	}
	if len(scr.Crontabs) < 1 || scr.Crontabs[0].User != "root" || len(scr.Crontabs[0].Lines) != 1 {
		t.Errorf("system-cron crontabs = %+v", scr.Crontabs)
	}
	if len(scr.EtcCronD) != 1 {
		t.Errorf("system-cron etcCronD = %+v", scr.EtcCronD)
	}
}

func extractSystemCron(out string) string {
	idx := strings.Index(out, "NEBULA_SHOW_BEGIN")
	if idx < 0 {
		return out
	}
	return out[:idx]
}

func TestCreateTaskFakeRunner(t *testing.T) {
	dir := t.TempDir()
	calOut := "Normalized form: *-*-* *:*:00\n    Next elapse: Mon 2026-12-21 13:02:00 UTC\n"
	svc := BuildServiceUnit(ServiceUnitParams{Name: "cron-test-echo", DisplayName: "Echo", Command: "echo ok", User: "ubuntu", TimeoutSec: 300})
	tm := BuildTimerUnit(TimerUnitParams{Name: "cron-test-echo", OnCalendar: "*-*-* *:*:00"})
	showOut := "Id=nebula-cron-cron-test-echo.timer\nLoadState=loaded\nActiveState=active\nUnitFileState=enabled\nNextElapseUSecRealtime=Mon 2026-12-21 13:02:00 UTC\n\n" +
		"Id=nebula-cron-cron-test-echo.service\nLoadState=loaded\nActiveState=inactive\nResult=success\nExecMainStatus=0\n"
	createOut := "NEBULA_CAL_RC=0\nNEBULA_CAL_BEGIN\n" + calOut + "\nNEBULA_CAL_END\nNEBULA_ENABLE_RC=0\nNEBULA_TIMER_ACTIVE=active\nNEBULA_LOAD_STATE=loaded\nNEBULA_SERVICE_LOAD_STATE=loaded\nNEBULA_OK=1\n"
	stateOut := "NEBULA_SHOW_BEGIN\n" + showOut + "NEBULA_SHOW_END\nNEBULA_TIMERS_BEGIN\n[]\nNEBULA_TIMERS_END\nNEBULA_UNITS_BEGIN\n" +
		"NEBULA_UNIT_FILE=nebula-cron-cron-test-echo.timer\n" + encodeBase64(tm) + "\n" +
		"NEBULA_UNIT_FILE=nebula-cron-cron-test-echo.service\n" + encodeBase64(svc) + "\nNEBULA_UNITS_END\n"
	fr := &fakeRunner{handlers: []func(string) sshpkg.ExecResult{
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 0, Stdout: createOut} },
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 0, Stdout: stateOut} },
	}}
	store := NewMetaStore(dir)
	enabled := true
	task, err := CreateTask(fr, store, "h1", CreateParams{
		Name: "cron-test-echo", DisplayName: "Echo", Description: "desc", CronExpr: "* * * * *",
		Command: "echo ok", User: "ubuntu", Enabled: &enabled,
	})
	if err != nil {
		t.Fatalf("CreateTask: %v", err)
	}
	if task.Status != "active" || !task.Enabled || task.Schedule.OnCalendar != "*-*-* *:*:00" {
		t.Errorf("task = %+v", task)
	}
	if task.NextRun != "2026-12-21T13:02:00Z" {
		t.Errorf("nextRun = %q", task.NextRun)
	}
	if task.Command != "echo ok" || task.User != "ubuntu" || task.DisplayName != "Echo" {
		t.Errorf("merged task = %+v", task)
	}
	if task.Schedule.Human != "每分钟" || task.Schedule.Cron != "* * * * *" {
		t.Errorf("schedule = %+v", task.Schedule)
	}
	// Verify create script includes expected units and validation steps.
	if !strings.Contains(fr.calls[0], "NEBULA_EXISTS") || !strings.Contains(fr.calls[0], "systemd-analyze calendar") {
		t.Errorf("create script unexpected: %s", fr.calls[0])
	}
	if !strings.Contains(fr.calls[0], encodeBase64(svc)) || !strings.Contains(fr.calls[0], encodeBase64(tm)) {
		t.Errorf("create script missing base64 unit payloads")
	}
	if _, ok := store.Get("h1", "cron-test-echo"); !ok {
		t.Errorf("metadata not stored")
	}

	// Conflict + validation error mapping
	fr.handlers = []func(string) sshpkg.ExecResult{
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 10, Stdout: "NEBULA_EXISTS=1\n"} },
	}
	if _, err := CreateTask(fr, store, "h1", CreateParams{Name: "cron-test-echo", CronExpr: "* * * * *", Command: "true"}); err == nil {
		t.Error("expected conflict error")
	} else if oe, ok := asOpError(err); !ok || oe.Status != 409 {
		t.Errorf("conflict status = %v", err)
	}
	fr.handlers = []func(string) sshpkg.ExecResult{
		func(string) sshpkg.ExecResult {
			return sshpkg.ExecResult{Code: 12, Stdout: "NEBULA_CAL_RC=1\nNEBULA_CAL_BEGIN\nFailed to parse calendar specification 'not a calendar': Invalid argument\nNEBULA_CAL_END\n"}
		},
	}
	if _, err := CreateTask(fr, store, "h1", CreateParams{Name: "cron-bad", OnCalendar: "not-a-calendar-x", Command: "true"}); err == nil {
		t.Error("expected calendar error")
	} else if oe, ok := asOpError(err); !ok || oe.Status != 400 || !strings.Contains(oe.Details, "Failed to parse") {
		t.Errorf("calendar error = %+v", oe)
	}
	// Invalid cron is rejected before SSH.
	before := len(fr.calls)
	if _, err := CreateTask(fr, store, "h1", CreateParams{Name: "cron-bad2", CronExpr: "bad", Command: "true"}); err == nil {
		t.Error("expected invalid cron error")
	} else if !strings.Contains(err.Error(), "Cron") {
		t.Errorf("err = %v", err)
	}
	if len(fr.calls) != before {
		t.Errorf("invalid cron should not call SSH")
	}
	// Complex cron error message.
	if _, err := CreateTask(fr, store, "h1", CreateParams{Name: "cron-bad3", CronExpr: "0 0 1 * 1", Command: "true"}); err == nil || !strings.Contains(err.Error(), "复杂表达式请直接填写 systemd OnCalendar") {
		t.Errorf("complex cron err = %v", err)
	}
}

func TestRunNowAndLogsParsing(t *testing.T) {
	journal := "2026-12-21T13:44:00+0800 host systemd[1]: Starting Nebula Cron: cron-test-echo...\n" +
		"2026-12-21T13:44:00+0800 host sh[999]: cron-ok-1797831840\n" +
		"2026-12-21T13:44:00+0800 host systemd[1]: nebula-cron-cron-test-echo.service: Deactivated successfully.\n" +
		"2026-12-21T13:44:00+0800 host systemd[1]: Finished Nebula Cron: cron-test-echo.\n"
	out := "NEBULA_START_RC=0\nNEBULA_DURATION_MS=42\nNEBULA_START_OUT_BEGIN\n\nNEBULA_START_OUT_END\n" +
		"NEBULA_JOURNAL_BEGIN\n" + journal + "NEBULA_JOURNAL_END\n" +
		"NEBULA_SHOW_BEGIN\nId=nebula-cron-cron-test-echo.service\nResult=success\nExecMainStatus=0\nNEBULA_SHOW_END\n"
	fr := &fakeRunner{handlers: []func(string) sshpkg.ExecResult{
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 0, Stdout: out} },
	}}
	store := NewMetaStore(t.TempDir())
	run, err := RunNowTask(fr, store, "h1", "cron-test-echo")
	if err != nil {
		t.Fatalf("RunNowTask: %v", err)
	}
	if !run.Success || run.ExitCode != 0 || run.DurationMs != 42 || !strings.Contains(run.Output, "cron-ok-") {
		t.Errorf("run = %+v", run)
	}
	m, ok := store.Get("h1", "cron-test-echo")
	if !ok || m.LastRunNow == nil || !m.LastRunNow.Success {
		t.Errorf("lastRunNow not recorded: %+v", m)
	}

	// Failure run
	failOut := "NEBULA_START_RC=1\nNEBULA_DURATION_MS=10\nNEBULA_START_OUT_BEGIN\nJob for nebula-cron-x.service failed\nNEBULA_START_OUT_END\n" +
		"NEBULA_JOURNAL_BEGIN\n2026-12-21T13:44:00+0800 host systemd[1]: nebula-cron-cron-x.service: Main process exited, code=exited, status=3/NOTIMPLEMENTED\nNEBULA_JOURNAL_END\n" +
		"NEBULA_SHOW_BEGIN\nId=nebula-cron-cron-x.service\nResult=exit-code\nExecMainStatus=3\nNEBULA_SHOW_END\n"
	fr.handlers = []func(string) sshpkg.ExecResult{
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 0, Stdout: failOut} },
	}
	run2, err := RunNowTask(fr, store, "h1", "cron-x")
	if err != nil {
		t.Fatalf("RunNowTask fail: %v", err)
	}
	if run2.Success || run2.ExitCode != 3 || run2.Result != "exit-code" {
		t.Errorf("run2 = %+v", run2)
	}
	if m2, _ := store.Get("h1", "cron-x"); m2 == nil || m2.LastRunNow == nil || m2.LastRunNow.Success || m2.LastRunNow.ExitCode != 3 {
		t.Errorf("failed lastRunNow = %+v", m2)
	}
	// Not found
	fr.handlers = []func(string) sshpkg.ExecResult{
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 15, Stdout: "NEBULA_NOT_FOUND=1\n"} },
	}
	if _, err := RunNowTask(fr, store, "h1", "missing-task"); err == nil {
		t.Error("expected not found")
	} else if oe, ok := asOpError(err); !ok || oe.Status != 404 {
		t.Errorf("not found err = %v", err)
	}
	// Logs endpoint-ish via TaskLogs
	fr.handlers = []func(string) sshpkg.ExecResult{
		func(string) sshpkg.ExecResult {
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_LOGS_BEGIN\n" + encodeBase64(journal) + "\nNEBULA_LOGS_END\n"}
		},
	}
	lines, runs, err := TaskLogs(fr, store, "h1", "cron-test-echo", 200)
	if err != nil || len(lines) != 4 || len(runs) != 1 || runs[0].Result != "success" {
		t.Errorf("TaskLogs: lines=%d runs=%+v err=%v", len(lines), runs, err)
	}
}

func TestActionAndDeleteScripts(t *testing.T) {
	actionOut := "NEBULA_ACTION_RC=0\nNEBULA_ACTION_OUT_BEGIN\n\nNEBULA_ACTION_OUT_END\nNEBULA_TIMER_ACTIVE=active\nNEBULA_TIMER_ENABLED=enabled\n"
	stateOut := "NEBULA_SHOW_BEGIN\nId=nebula-cron-t1.timer\nLoadState=loaded\nActiveState=active\nUnitFileState=enabled\nNEBULA_SHOW_END\nNEBULA_TIMERS_BEGIN\n[]\nNEBULA_TIMERS_END\nNEBULA_UNITS_BEGIN\nNEBULA_UNITS_END\n"
	fr := &fakeRunner{handlers: []func(string) sshpkg.ExecResult{
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 0, Stdout: actionOut} },
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 0, Stdout: stateOut} },
	}}
	store := NewMetaStore(t.TempDir())
	resp, err := ActionTask(fr, store, "h1", "t1", "restart")
	if err != nil {
		t.Fatalf("ActionTask: %v", err)
	}
	if !resp.OK || resp.Action != "restart" || resp.ActiveState != "active" || resp.Task == nil || resp.Task.Status != "active" {
		t.Errorf("action resp = %+v task=%+v", resp, resp.Task)
	}
	if !strings.Contains(fr.calls[0], "systemctl restart") {
		t.Errorf("action script = %s", fr.calls[0])
	}
	// disable uses disable --now
	_, _ = ActionTask(&fakeRunner{handlers: []func(string) sshpkg.ExecResult{
		func(string) sshpkg.ExecResult {
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_ACTION_RC=0\nNEBULA_ACTION_OUT_BEGIN\nNEBULA_ACTION_OUT_END\n"}
		},
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 0, Stdout: stateOut} },
	}}, store, "h1", "t1", "disable")
	if _, err := ActionTask(fr, store, "h1", "t1", "bogus"); err == nil {
		t.Error("bogus action should error")
	}

	// Delete
	delRunner := &fakeRunner{handlers: []func(string) sshpkg.ExecResult{
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_OK=1\n"} },
	}}
	if err := DeleteTask(delRunner, store, "h1", "t1"); err != nil {
		t.Fatalf("DeleteTask: %v", err)
	}
	if !strings.Contains(delRunner.calls[0], "systemctl disable --now") || !strings.Contains(delRunner.calls[0], "daemon-reload") {
		t.Errorf("delete script = %s", delRunner.calls[0])
	}
	// Not found
	nfRunner := &fakeRunner{handlers: []func(string) sshpkg.ExecResult{
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 15, Stdout: "NEBULA_NOT_FOUND=1\n"} },
	}}
	if err := DeleteTask(nfRunner, store, "h1", "unknown"); err == nil {
		t.Error("delete unknown should fail")
	} else if oe, ok := asOpError(err); !ok || oe.Status != 404 {
		t.Errorf("delete unknown err = %v", err)
	}
}

func TestUpdateTaskFakeRunner(t *testing.T) {
	dir := t.TempDir()
	store := NewMetaStore(dir)
	oldSvc := BuildServiceUnit(ServiceUnitParams{Name: "u1", DisplayName: "U1", Command: "echo old", User: "ubuntu", TimeoutSec: 300})
	oldTimer := BuildTimerUnit(TimerUnitParams{Name: "u1", OnCalendar: "*-*-* 03:30:00"})
	if err := store.Put("h1", "u1", &TaskMeta{Name: "u1", DisplayName: "U1", Cron: "30 3 * * *", OnCalendar: "*-*-* 03:30:00", Command: "echo old", User: "ubuntu", TimeoutSec: 300}); err != nil {
		t.Fatal(err)
	}
	stateOut := "NEBULA_SHOW_BEGIN\nId=nebula-cron-u1.timer\nLoadState=loaded\nActiveState=active\nUnitFileState=enabled\nid=nebula-cron-u1.service\nLoadState=loaded\nActiveState=inactive\nNEBULA_SHOW_END\nNEBULA_TIMERS_BEGIN\n[]\nNEBULA_TIMERS_END\nNEBULA_UNITS_BEGIN\n" +
		"NEBULA_UNIT_FILE=nebula-cron-u1.timer\n" + encodeBase64(oldTimer) + "\n" +
		"NEBULA_UNIT_FILE=nebula-cron-u1.service\n" + encodeBase64(oldSvc) + "\nNEBULA_UNITS_END\n"
	updateOut := "NEBULA_CAL_RC=0\nNEBULA_CAL_BEGIN\nNormalized form: *-*-* *:00/5:00\n    Next elapse: Mon 2026-12-21 13:05:00 UTC\nNEBULA_CAL_END\nNEBULA_ENABLE_RC=0\nNEBULA_RESTART_RC=0\nNEBULA_TIMER_ACTIVE=active\nNEBULA_LOAD_STATE=loaded\nNEBULA_SERVICE_LOAD_STATE=loaded\nNEBULA_OK=1\n"
	stateOut2 := "NEBULA_SHOW_BEGIN\nId=nebula-cron-u1.timer\nLoadState=loaded\nActiveState=active\nUnitFileState=enabled\nNextElapseUSecRealtime=Mon 2026-12-21 13:05:00 UTC\nNEBULA_SHOW_END\nNEBULA_TIMERS_BEGIN\n[]\nNEBULA_TIMERS_END\nNEBULA_UNITS_BEGIN\n" +
		"NEBULA_UNIT_FILE=nebula-cron-u1.timer\n" + encodeBase64(BuildTimerUnit(TimerUnitParams{Name: "u1", OnCalendar: "*-*-* *:00/5:00"})) + "\n" +
		"NEBULA_UNIT_FILE=nebula-cron-u1.service\n" + encodeBase64(BuildServiceUnit(ServiceUnitParams{Name: "u1", DisplayName: "U1", Command: "echo new", User: "ubuntu", TimeoutSec: 60})) + "\nNEBULA_UNITS_END\n"
	fr := &fakeRunner{handlers: []func(string) sshpkg.ExecResult{
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 0, Stdout: stateOut} },
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 0, Stdout: updateOut} },
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 0, Stdout: stateOut2} },
	}}
	cron := "*/5 * * * *"
	cmd := "echo new"
	to := 60
	task, err := UpdateTask(fr, store, "h1", UpdateParams{HostID: "h1", Name: "u1", CronExpr: &cron, Command: &cmd, TimeoutSec: &to})
	if err != nil {
		t.Fatalf("UpdateTask: %v", err)
	}
	if task.Schedule.Cron != "*/5 * * * *" || task.Schedule.Human != "每 5 分钟" || task.Command != "echo new" || task.TimeoutSec != 60 {
		t.Errorf("updated task = %+v", task)
	}
	if task.NextRun != "2026-12-21T13:05:00Z" {
		t.Errorf("nextRun = %q", task.NextRun)
	}
	// Check update script has backup + rollback markers and new content.
	upScript := fr.calls[1]
	if !strings.Contains(upScript, ".bak-$TS") || !strings.Contains(upScript, "systemctl restart") || !strings.Contains(upScript, "mv -f --") {
		t.Errorf("update script missing backup/restore steps")
	}
	if !strings.Contains(upScript, "systemd-analyze calendar") || !strings.Contains(upScript, "id -u") {
		t.Errorf("update script missing validation steps")
	}
	// Disabled update uses disable --now.
	fr2 := &fakeRunner{handlers: []func(string) sshpkg.ExecResult{
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 0, Stdout: stateOut} },
		func(string) sshpkg.ExecResult {
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_CAL_RC=0\nNEBULA_CAL_BEGIN\nNormalized form: *-*-* 03:30:00\nNEBULA_CAL_END\nNEBULA_DISABLE_RC=0\nNEBULA_TIMER_ACTIVE=inactive\nNEBULA_LOAD_STATE=loaded\nNEBULA_SERVICE_LOAD_STATE=loaded\nNEBULA_OK=1\n"}
		},
		func(string) sshpkg.ExecResult {
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_SHOW_BEGIN\nId=nebula-cron-u1.timer\nLoadState=loaded\nActiveState=inactive\nUnitFileState=disabled\nNEBULA_SHOW_END\nNEBULA_TIMERS_BEGIN\n[]\nNEBULA_TIMERS_END\nNEBULA_UNITS_BEGIN\nNEBULA_UNITS_END\n"}
		},
	}}
	en := false
	task2, err := UpdateTask(fr2, store, "h1", UpdateParams{HostID: "h1", Name: "u1", Enabled: &en})
	if err != nil {
		t.Fatalf("UpdateTask disable: %v", err)
	}
	if task2.Enabled || task2.Status != "inactive" {
		t.Errorf("task2 = %+v", task2)
	}
	if !strings.Contains(fr2.calls[1], "systemctl disable --now") {
		t.Errorf("disable update script missing disable --now")
	}
	// Rollback response maps to 400.
	fr3 := &fakeRunner{handlers: []func(string) sshpkg.ExecResult{
		func(string) sshpkg.ExecResult { return sshpkg.ExecResult{Code: 0, Stdout: stateOut} },
		func(string) sshpkg.ExecResult {
			return sshpkg.ExecResult{Code: 16, Stdout: "NEBULA_CAL_RC=0\nNEBULA_CAL_BEGIN\nNEBULA_CAL_END\nNEBULA_ROLLBACK=1\n"}
		},
	}}
	if _, err := UpdateTask(fr3, store, "h1", UpdateParams{HostID: "h1", Name: "u1", Command: &cmd}); err == nil {
		t.Error("expected rollback error")
	} else if oe, ok := asOpError(err); !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "已恢复备份") {
		t.Errorf("rollback err = %v", oe)
	}
}

/* ------------------------------ httptest helper ------------------------------ */

func httptestDo(t *testing.T, h http.Handler, method, target, body string) *httptest.ResponseRecorder {
	t.Helper()
	var r *http.Request
	if body != "" {
		r = httptest.NewRequest(method, target, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
	} else {
		r = httptest.NewRequest(method, target, nil)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}
