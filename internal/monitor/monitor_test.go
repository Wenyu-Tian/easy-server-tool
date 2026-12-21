package monitor

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

const sampleCollectOut = `BEGIN_METRICS
CPU=12.5
MEM_TOTAL_KB=8000000
MEM_AVAIL_KB=2000000
SWAP_TOTAL_KB=1000000
SWAP_FREE_KB=750000
LOAD1=1.50
LOAD5=1.20
LOAD15=0.80
CORES=4
DISK_TOTAL=100000000
DISK_USED=40000000
DISK_AVAIL=60000000
UPTIME=123456.78
PROCS=142
NET_RX=1000000
NET_TX=2000000
@@TOPCPU
1234|45.5|12.3|nginx
5678|9.1|2.0|sshd
91|0.5|0.1|systemd
@@TOPMEM
2222|1.0|33.3|java
3333|0.0|21.2|mysqld
@@END
`

func TestParseCollectOutput(t *testing.T) {
	m, err := ParseCollectOutput(sampleCollectOut, 1700000000)
	if err != nil {
		t.Fatalf("parse err: %v", err)
	}
	if m.CPUPercent != 12.5 {
		t.Errorf("cpu=%v", m.CPUPercent)
	}
	if m.MemTotal != 8000000*1024 || m.MemAvailable != 2000000*1024 {
		t.Errorf("mem total/avail wrong: %d %d", m.MemTotal, m.MemAvailable)
	}
	if m.MemUsed != 6000000*1024 {
		t.Errorf("mem used=%d", m.MemUsed)
	}
	if m.MemPercent < 74.9 || m.MemPercent > 75.1 {
		t.Errorf("mem pct=%v", m.MemPercent)
	}
	if m.SwapTotal != 1000000*1024 || m.SwapPercent < 24.9 || m.SwapPercent > 25.1 {
		t.Errorf("swap=%v", m.SwapPercent)
	}
	if m.Load1 != 1.5 || m.Load5 != 1.2 || m.Load15 != 0.8 {
		t.Errorf("load=%v %v %v", m.Load1, m.Load5, m.Load15)
	}
	if m.CPUCores != 4 || m.LoadPerCore < 0.37 || m.LoadPerCore > 0.38 {
		t.Errorf("load per core=%v cores=%d", m.LoadPerCore, m.CPUCores)
	}
	if m.DiskTotal != 100000000*1024 || m.DiskUsed != 40000000*1024 || m.DiskPercent != 40 {
		t.Errorf("disk pct=%v", m.DiskPercent)
	}
	if m.DiskMount != "/" {
		t.Errorf("mount=%q", m.DiskMount)
	}
	if m.UptimeSec != 123456.78 || m.ProcessCount != 142 {
		t.Errorf("uptime/procs=%v/%d", m.UptimeSec, m.ProcessCount)
	}
	if m.NetRxBytes != 1000000 || m.NetTxBytes != 2000000 {
		t.Errorf("net=%d/%d", m.NetRxBytes, m.NetTxBytes)
	}
	if len(m.TopCPU) != 3 || m.TopCPU[0].PID != 1234 || m.TopCPU[0].PCPU != 45.5 || m.TopCPU[0].Comm != "nginx" {
		t.Errorf("topCpu=%+v", m.TopCPU)
	}
	if len(m.TopMem) != 2 || m.TopMem[0].Comm != "java" || m.TopMem[0].PMEM != 33.3 {
		t.Errorf("topMem=%+v", m.TopMem)
	}
}

func TestParseCollectOutputEdgeCases(t *testing.T) {
	// CRLF + zero disk total + missing swap
	out := "CPU=0.0\r\nMEM_TOTAL_KB=1000\r\nMEM_AVAIL_KB=500\r\nLOAD1=0\r\nLOAD5=0\r\nLOAD15=0\r\nCORES=2\r\nDISK_TOTAL=0\r\nDISK_PCT=55.5\r\nPROCS=0\r\n@@TOPCPU\r\n@@TOPMEM\r\n@@END\r\n"
	m, err := ParseCollectOutput(out, 1)
	if err != nil {
		t.Fatal(err)
	}
	if m.DiskPercent != 55.5 {
		t.Errorf("disk fallback pct=%v", m.DiskPercent)
	}
	if len(m.TopCPU) != 0 || m.TopCPU == nil {
		t.Errorf("topCpu should be empty slice")
	}
	if _, err := ParseCollectOutput("garbage\nno values", 1); err == nil {
		t.Error("expected error on garbage output")
	}
	if _, err := ParseCollectOutput("NEBULA_ERR=no_proc\n", 1); err == nil || !strings.Contains(err.Error(), "no_proc") {
		t.Errorf("expected no_proc error, got %v", err)
	}
}

func TestComputeRates(t *testing.T) {
	prev := &Metrics{TS: 100, NetRxBytes: 1000, NetTxBytes: 500}
	cur := &Metrics{TS: 110, NetRxBytes: 3000, NetTxBytes: 1500}
	ComputeRates(prev, cur)
	if cur.NetRxRate != 200 || cur.NetTxRate != 100 {
		t.Errorf("rates=%v/%v", cur.NetRxRate, cur.NetTxRate)
	}
	// counter reset ignored
	cur2 := &Metrics{TS: 120, NetRxBytes: 10, NetTxBytes: 10}
	ComputeRates(cur, cur2)
	if cur2.NetRxRate != 0 || cur2.NetTxRate != 0 {
		t.Errorf("reset should not produce rates: %v/%v", cur2.NetRxRate, cur2.NetTxRate)
	}
	// nil prev safe
	ComputeRates(nil, cur2)
}

func TestCompareAndEvaluate(t *testing.T) {
	cases := []struct {
		comp string
		v    float64
		th   float64
		want bool
	}{
		{">", 86, 85, true}, {">", 85, 85, false},
		{">=", 85, 85, true}, {">=", 84.9, 85, false},
		{"<", 10, 20, true}, {"<", 20, 20, false},
		{"<=", 20, 20, true}, {"<=", 21, 20, false},
		{"==", 5, 5, true}, {"==", 5, 6, false},
		{"!=", 5, 6, true}, {"!=", 5, 5, false},
		{"down", 1, 0, true}, {"down", 0, 0, false},
	}
	for _, c := range cases {
		if got := Compare(c.comp, c.v, c.th); got != c.want {
			t.Errorf("Compare(%s,%v,%v)=%v want %v", c.comp, c.v, c.th, got, c.want)
		}
	}
	// down metric with != comparator
	r := Rule{Metric: "nginx_down", Comparator: "!="}
	if EvaluateNumeric(r, 0) != true || EvaluateNumeric(r, 1) != false {
		t.Error("nginx_down != evaluation wrong")
	}
	r2 := Rule{Metric: "nginx_down", Comparator: "down"}
	if !EvaluateNumeric(r2, 1) || EvaluateNumeric(r2, 0) {
		t.Error("nginx_down down evaluation wrong")
	}
}

func TestRequiredFails(t *testing.T) {
	if n := RequiredFails(Rule{}, 60); n != 1 {
		t.Errorf("default=%d", n)
	}
	if n := RequiredFails(Rule{FailCount: 3}, 60); n != 3 {
		t.Errorf("failCount=%d", n)
	}
	if n := RequiredFails(Rule{DurationSec: 120}, 60); n != 2 {
		t.Errorf("duration 120/60 = %d", n)
	}
	if n := RequiredFails(Rule{DurationSec: 130}, 60); n != 3 {
		t.Errorf("duration ceil = %d", n)
	}
	if n := RequiredFails(Rule{DurationSec: 10}, 60); n != 1 {
		t.Errorf("duration min = %d", n)
	}
}

func TestValidateRule(t *testing.T) {
	ok := func(r Rule) {
		t.Helper()
		if err := ValidateRule(&r); err != nil {
			t.Errorf("expected valid rule %+v, got %v", r, err)
		}
	}
	bad := func(r Rule, wantSub string) {
		t.Helper()
		err := ValidateRule(&r)
		if err == nil {
			t.Errorf("expected validation error for %+v", r)
			return
		}
		if wantSub != "" && !strings.Contains(err.Error(), wantSub) {
			t.Errorf("error %q does not contain %q", err.Error(), wantSub)
		}
	}
	ok(Rule{Name: "cpu", Metric: "cpu_percent", Comparator: ">", Threshold: 85, Severity: "critical"})
	ok(Rule{Name: "mem", Metric: "mem_percent", Comparator: ">=", Threshold: 90})
	ok(Rule{Name: "disk", Metric: "disk_percent", Comparator: ">", Threshold: 80, Severity: "warning", CooldownSec: 60})
	ok(Rule{Name: "load", Metric: "load1", Comparator: ">", Threshold: 5})
	ok(Rule{Name: "lpc", Metric: "load_per_core", Comparator: ">", Threshold: 1.5})
	ok(Rule{Name: "swap", Metric: "swap_percent", Comparator: ">", Threshold: 50})
	ok(Rule{Name: "nginx", Metric: "nginx_down", Comparator: "down"})
	ok(Rule{Name: "host", Metric: "host_down", Comparator: "down"})
	ok(Rule{Name: "site", Metric: "site_down", Comparator: "down", Target: &RuleTarget{URL: "https://example.com/health"}})
	ok(Rule{Name: "site2", Metric: "site_down", Comparator: "down", Target: &RuleTarget{Domain: "example.com", Port: 8080}})
	ok(Rule{Name: "proc", Metric: "process_missing", Comparator: "down", Target: &RuleTarget{ProcessName: "nginx"}})

	bad(Rule{Name: "", Metric: "cpu_percent", Comparator: ">", Threshold: 1}, "名称")
	bad(Rule{Name: "x", Metric: "bogus", Comparator: ">", Threshold: 1}, "指标")
	bad(Rule{Name: "x", Metric: "cpu_percent", Comparator: "~", Threshold: 1}, "比较符")
	bad(Rule{Name: "x", Metric: "cpu_percent", Comparator: ">", Threshold: -5}, "负数")
	bad(Rule{Name: "x", Metric: "cpu_percent", Comparator: ">", Threshold: 150}, "100")
	bad(Rule{Name: "x", Metric: "cpu_percent", Comparator: ">", Threshold: 50, Severity: "fatal"}, "严重级别")
	bad(Rule{Name: "x", Metric: "cpu_percent", Comparator: ">", Threshold: 50, CooldownSec: -1}, "冷却")
	bad(Rule{Name: "x", Metric: "cpu_percent", Comparator: ">", Threshold: 50, CooldownSec: 100000}, "冷却")
	bad(Rule{Name: "x", Metric: "site_down", Comparator: "down"}, "URL")
	bad(Rule{Name: "x", Metric: "site_down", Comparator: "down", Target: &RuleTarget{URL: "ftp://example.com"}}, "http")
	bad(Rule{Name: "x", Metric: "site_down", Comparator: "down", Target: &RuleTarget{URL: "http://exa mple.com"}}, "非法字符")
	bad(Rule{Name: "x", Metric: "site_down", Comparator: "down", Target: &RuleTarget{URL: "http://a.com/'; rm -rf /"}}, "非法字符")
	bad(Rule{Name: "x", Metric: "site_down", Comparator: "down", Target: &RuleTarget{Domain: "bad domain", Port: 80}}, "域名")
	bad(Rule{Name: "x", Metric: "site_down", Comparator: "down", Target: &RuleTarget{Port: 99999}}, "端口")
	bad(Rule{Name: "x", Metric: "process_missing", Comparator: "down", Target: &RuleTarget{ProcessName: "a;rm"}}, "进程名")
	bad(Rule{Name: "x", Metric: "process_missing", Comparator: "down", Target: &RuleTarget{ProcessName: "$(id)"}}, "进程名")
	bad(Rule{Name: "x", Metric: "process_missing", Comparator: "down"}, "processName")
	bad(Rule{Name: "x", Metric: "cpu_percent", Comparator: "down", Threshold: 1}, "down")
	bad(Rule{Name: "x", Metric: "host_down", Comparator: ">", Threshold: 1}, "down")

	// Validate normalization
	r := Rule{Name: "  test  ", Metric: "host_down", Comparator: "", Severity: ""}
	if err := ValidateRule(&r); err != nil {
		t.Fatal(err)
	}
	if r.ID == "" || r.Name != "test" || r.Comparator != "down" || r.Severity != "warning" || r.CooldownSec != DefaultCooldownSec {
		t.Errorf("normalize failed: %+v", r)
	}
}

func TestValidateURL(t *testing.T) {
	for _, u := range []string{"http://127.0.0.1:18120/hook", "https://example.com", "http://example.com:8080/a?b=c", "https://[::1]:8443/x"} {
		if msg := ValidateURL(u); msg != "" {
			t.Errorf("valid URL %q rejected: %s", u, msg)
		}
	}
	for _, u := range []string{"", "example.com", "javascript:alert(1)", "http://", "http://a b", "http://x.com\"", "http://x.com:0", "http://x.com:70000", "file:///etc/passwd", "http://a.com/`id`"} {
		if msg := ValidateURL(u); msg == "" {
			t.Errorf("invalid URL %q accepted", u)
		}
	}
}

func TestValidateProcessAndJailAndIP(t *testing.T) {
	for _, n := range []string{"nginx", "my-app_1.0", "python3.12", "a@b", "x:y", "a+b"} {
		if msg := ValidateProcessName(n); msg != "" {
			t.Errorf("valid process %q rejected: %s", n, msg)
		}
	}
	for _, n := range []string{"", "a b", "a;b", "a$(id)", "a|b", "a/b", "a'b", "a&b", strings.Repeat("a", 70)} {
		if msg := ValidateProcessName(n); msg == "" {
			t.Errorf("invalid process %q accepted", n)
		}
	}
	for _, j := range []string{"sshd", "nebula-test-jail", "nginx_http", "a"} {
		if msg := ValidateJailName(j); msg != "" {
			t.Errorf("valid jail %q rejected: %s", j, msg)
		}
	}
	for _, j := range []string{"", "a b", "a;b", "jail/../x", "$(id)", "a`id`", "a'b", "a\"b", strings.Repeat("a", 41)} {
		if msg := ValidateJailName(j); msg == "" {
			t.Errorf("invalid jail %q accepted", j)
		}
	}
	for _, ip := range []string{"192.0.2.123", "10.0.0.1", "2001:db8::1"} {
		if msg := ValidateIP(ip); msg != "" {
			t.Errorf("valid ip %q rejected: %s", ip, msg)
		}
	}
	for _, ip := range []string{"", "999.1.1.1", "1.2.3", "1.2.3.4;id", "abc", "192.0.2.123/24"} {
		if msg := ValidateIP(ip); msg == "" {
			t.Errorf("invalid ip %q accepted", ip)
		}
	}
}

func TestValidateChannel(t *testing.T) {
	c := Channel{Name: "hook", Type: "webhook", URL: "https://hooks.example.com/x", Headers: map[string]string{"X-Token": "abc"}}
	if err := ValidateChannel(&c); err != nil {
		t.Fatal(err)
	}
	if c.Method != "POST" || c.ID == "" {
		t.Errorf("defaults not applied: %+v", c)
	}
	bad := []Channel{
		{Name: "", Type: "webhook", URL: "http://127.0.0.1:1/x"},
		{Name: "x", Type: "email"},
		{Name: "x", Type: "webhook", URL: "ftp://x"},
		{Name: "x", Type: "webhook", URL: "http://x", Method: "DELETE"},
		{Name: "x", Type: "webhook", URL: "http://x", Headers: map[string]string{"Bad Header": "v"}},
		{Name: "x", Type: "webhook", URL: "http://x", Headers: map[string]string{"X-A": "v\r\nInjected: 1"}},
	}
	for _, b := range bad {
		if err := ValidateChannel(&b); err == nil {
			t.Errorf("expected invalid channel: %+v", b)
		}
	}
	br := Channel{Name: "in-app", Type: "browser", URL: "http://ignored"}
	if err := ValidateChannel(&br); err != nil {
		t.Fatal(err)
	}
	if br.URL != "" {
		t.Errorf("browser url should be cleared")
	}
}

func TestParseProbeOutput(t *testing.T) {
	if r := ParseProbeOutput("PROBE_CODE=200\nPROBE_TIME=0.012\nPROBE_RC=0\n"); !r.Up || r.Code != 200 {
		t.Errorf("200 should be up: %+v", r)
	}
	if r := ParseProbeOutput("PROBE_CODE=404\nPROBE_TIME=0.01\nPROBE_RC=0\n"); !r.Up {
		t.Errorf("404 (<500) should be up: %+v", r)
	}
	if r := ParseProbeOutput("PROBE_CODE=502\nPROBE_TIME=0.01\nPROBE_RC=0\n"); r.Up {
		t.Errorf("502 should be down: %+v", r)
	}
	if r := ParseProbeOutput("PROBE_CODE=000\nPROBE_TIME=0\nPROBE_RC=7\n"); r.Up {
		t.Errorf("connection error should be down: %+v", r)
	}
}

func TestParseF2BStatusOutputs(t *testing.T) {
	overview := "Status\n|- Number of jail:\t2\n`- Jail list:\tsshd, nebula-test-jail\n"
	names := ParseF2BOverview(overview)
	if len(names) != 2 || names[0] != "sshd" || names[1] != "nebula-test-jail" {
		t.Errorf("jails=%v", names)
	}
	jailOut := `Status for the jail: sshd
|- Filter
|  |- Currently failed:	1
|  |- Total failed:	224
|  ` + "`- Journal matches:" + `	_SYSTEMD_UNIT=sshd.service
` + "`- Actions" + `
   |- Currently banned:	2
   |- Total banned:	33
   ` + "`- Banned IP list:" + `	195.178.110.217 80.94.92.234
`
	js := ParseF2BJail(jailOut)
	if js.Name != "sshd" || js.CurrentlyFailed != 1 || js.TotalFailed != 224 || js.CurrentlyBanned != 2 || js.TotalBanned != 33 {
		t.Errorf("jail parse=%+v", js)
	}
	if len(js.BannedIPs) != 2 || js.BannedIPs[0] != "195.178.110.217" {
		t.Errorf("banned=%v", js.BannedIPs)
	}
	if js.BannedIPsDetail == nil || len(js.BannedIPsDetail) != 2 {
		t.Errorf("banned detail=%v", js.BannedIPsDetail)
	}
	empty := ParseF2BJail("Status for the jail: x\n|- Filter\n|  |- Currently failed:\t0\n|  |- Total failed:\t0\n`- Actions\n   |- Currently banned:\t0\n   |- Total banned:\t0\n   `- Banned IP list:\t\n")
	if empty.CurrentlyBanned != 0 || len(empty.BannedIPs) != 0 {
		t.Errorf("empty jail=%+v", empty)
	}
	if n, ok := ParseF2BInt("600\n"); !ok || n != 600 {
		t.Errorf("ParseF2BInt=%d %v", n, ok)
	}
	if n, ok := ParseF2BInt("-1\n"); !ok || n != -1 {
		t.Errorf("permanent bantime=%d %v", n, ok)
	}
	if _, ok := ParseF2BInt(""); ok {
		t.Error("empty int should fail")
	}
	if b, ok := ParseF2BBool("True\n"); !ok || !b {
		t.Error("ParseF2BBool True")
	}
	if b, ok := ParseF2BBool("false"); !ok || b {
		t.Error("ParseF2BBool false")
	}
	if p := ParseF2BLogpath("Multiple log files\n`- /var/log/auth.log\n"); !strings.Contains(p, "/var/log/auth.log") {
		t.Errorf("logpath=%q", p)
	}
}

func TestParseF2BFullStatus(t *testing.T) {
	out := `F2B_INSTALLED=1
F2B_VERSION=Fail2Ban v0.11.2
F2B_STATE=active
F2B_ACTIVE=1
@@OVERVIEW
Status
|- Number of jail:	1
` + "`- Jail list:\tsshd" + `
@@JAIL:sshd
Status for the jail: sshd
|- Filter
|  |- Currently failed:	1
|  |- Total failed:	10
|  ` + "`- Journal matches:" + `	x
` + "`- Actions" + `
   |- Currently banned:	1
   |- Total banned:	5
   ` + "`- Banned IP list:" + `	192.0.2.10
@@GET:sshd:bantime
600
@@GET:sshd:findtime
600
@@GET:sshd:maxretry
5
@@GET:sshd:logpath
` + "`- /var/log/auth.log" + `
@@GET:sshd:ignoreself
True
@@END
`
	st := ParseF2BStatusOutput(out)
	if !st.Installed || !st.Active || st.State != "active" || !strings.Contains(st.Version, "0.11.2") {
		t.Errorf("flags=%+v", st)
	}
	if len(st.Jails) != 1 || st.Jails[0].Name != "sshd" || st.Jails[0].Bantime != 600 || st.Jails[0].Findtime != 600 || st.Jails[0].Maxretry != 5 {
		t.Errorf("jails=%+v", st.Jails)
	}
	if st.Jails[0].IgnoreSelf == nil || !*st.Jails[0].IgnoreSelf {
		t.Errorf("ignoreself=%v", st.Jails[0].IgnoreSelf)
	}
	if st.BannedTotal != 1 {
		t.Errorf("banned total=%d", st.BannedTotal)
	}
	if !strings.Contains(st.Jails[0].Logpath, "/var/log/auth.log") {
		t.Errorf("logpath=%q", st.Jails[0].Logpath)
	}

	// Not installed
	st2 := ParseF2BStatusOutput("F2B_INSTALLED=0\nF2B_ACTIVE=0\nF2B_STATE=not-installed\n")
	if st2.Installed || st2.Active || len(st2.Jails) != 0 {
		t.Errorf("not installed=%+v", st2)
	}
	// Installed but inactive
	st3 := ParseF2BStatusOutput("F2B_INSTALLED=1\nF2B_VERSION=Fail2Ban v1\nF2B_STATE=inactive\nF2B_ACTIVE=0\n")
	if !st3.Installed || st3.Active || st3.State != "inactive" {
		t.Errorf("inactive=%+v", st3)
	}
}

func TestHistoryTruncateAndStoreAtomic(t *testing.T) {
	dir := t.TempDir()
	e, err := NewEngine(dir, Deps{})
	if err != nil {
		t.Fatal(err)
	}
	e.mu.Lock()
	for i := 0; i < MaxHistory+120; i++ {
		e.store.History = append(e.store.History, AlertRecord{ID: newID("a_"), TS: int64(i), RuleID: "r", RuleName: "r"})
	}
	if len(e.store.History) > MaxHistory {
		e.store.History = e.store.History[len(e.store.History)-MaxHistory:]
	}
	e.saveLocked()
	e.mu.Unlock()
	info, err := os.Stat(filepath.Join(dir, StoreFile))
	if err != nil {
		t.Fatalf("store file missing: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Errorf("store perm=%o want 600", info.Mode().Perm())
	}
	// No temp files left behind.
	entries, _ := os.ReadDir(dir)
	for _, ent := range entries {
		if strings.HasPrefix(ent.Name(), ".monitor-") {
			t.Errorf("leftover temp file %s", ent.Name())
		}
	}
	loaded, err := LoadStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(loaded.History) != MaxHistory {
		t.Errorf("history len=%d want %d", len(loaded.History), MaxHistory)
	}
	if loaded.History[0].TS != int64(120) {
		t.Errorf("oldest kept TS=%d", loaded.History[0].TS)
	}
	if loaded.Latest == nil || loaded.Series == nil || loaded.Targets == nil || loaded.Rules == nil || loaded.Channels == nil {
		t.Error("normalize should initialize maps/slices")
	}
	// Corrupt file -> error
	if err := os.WriteFile(filepath.Join(dir, StoreFile), []byte("{bad"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadStore(dir); err == nil {
		t.Error("expected error on corrupt store")
	}
}

func TestApplyOutcomeCooldownAndFailCount(t *testing.T) {
	dir := t.TempDir()
	e, err := NewEngine(dir, Deps{})
	if err != nil {
		t.Fatal(err)
	}
	rule := Rule{ID: "r1", Name: "cpu high", Metric: "cpu_percent", Comparator: ">", Threshold: 85, Severity: "warning", CooldownSec: 300, Enabled: true, FailCount: 2}
	e.mu.Lock()
	e.store.Rules = []Rule{rule}
	e.mu.Unlock()
	// First failure: not enough consecutive fails yet.
	e.applyOutcome(rule, "h1", "Host 1", evalOutcome{triggered: true, value: 95, hasValue: true}, "collect-now")
	if len(e.QueryAlerts(HistoryFilter{})) != 0 {
		t.Fatal("should not fire on first failure when failCount=2")
	}
	// Second failure: fires.
	e.applyOutcome(rule, "h1", "Host 1", evalOutcome{triggered: true, value: 96, hasValue: true}, "collect-now")
	h := e.QueryAlerts(HistoryFilter{})
	if len(h) != 1 || h[0].Status != "firing" || h[0].Value != 96 || h[0].Severity != "warning" {
		t.Fatalf("expected one firing alert, got %+v", h)
	}
	// Immediate third failure: suppressed by cooldown.
	e.applyOutcome(rule, "h1", "Host 1", evalOutcome{triggered: true, value: 97, hasValue: true}, "collect-now")
	if len(e.QueryAlerts(HistoryFilter{})) != 1 {
		t.Fatal("cooldown should suppress duplicate alert")
	}
	// Rewind cooldown timer past 300s: fires again.
	e.mu.Lock()
	e.lastAlertAt["r1"] = nowUnix() - 301
	e.mu.Unlock()
	e.applyOutcome(rule, "h1", "Host 1", evalOutcome{triggered: true, value: 98, hasValue: true}, "collect-now")
	if len(e.QueryAlerts(HistoryFilter{})) != 2 {
		t.Fatal("expected alert after cooldown expiry")
	}
	// Recovery with notifyResolved
	rule.NotifyResolved = true
	e.mu.Lock()
	e.store.Rules[0] = rule
	e.mu.Unlock()
	e.applyOutcome(rule, "h1", "Host 1", evalOutcome{triggered: false, value: 10, hasValue: true}, "collect-now")
	h = e.QueryAlerts(HistoryFilter{})
	if len(h) != 3 || h[2].Status != "resolved" {
		t.Fatalf("expected resolved record, got %+v", h)
	}
	// Another healthy sample: no duplicate resolved.
	e.applyOutcome(rule, "h1", "Host 1", evalOutcome{triggered: false, value: 10, hasValue: true}, "collect-now")
	if len(e.QueryAlerts(HistoryFilter{})) != 3 {
		t.Fatal("resolved should fire once")
	}
	// Persisted? reload engine and verify history.
	e2, err := NewEngine(dir, Deps{})
	if err != nil {
		t.Fatal(err)
	}
	if len(e2.QueryAlerts(HistoryFilter{})) != 3 {
		t.Errorf("history not persisted: %d", len(e2.QueryAlerts(HistoryFilter{})))
	}
}

func TestWebhookSendAndPayload(t *testing.T) {
	var mu sync.Mutex
	var got []map[string]any
	var gotHeaders http.Header
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var m map[string]any
		_ = json.Unmarshal(body, &m)
		mu.Lock()
		got = append(got, m)
		if gotHeaders == nil {
			gotHeaders = r.Header.Clone()
		}
		mu.Unlock()
		if r.URL.Path == "/fail" {
			w.WriteHeader(500)
			_, _ = w.Write([]byte("boom"))
			return
		}
		w.WriteHeader(204)
	}))
	defer srv.Close()

	rec := AlertRecord{
		ID: "alert_1", TS: 1700000000, RuleID: "r1", RuleName: "cpu-high", HostID: "h1", HostName: "web-1",
		Metric: "cpu_percent", Value: 95.5, Threshold: 85, Severity: "critical", Message: "CPU high", Status: "firing",
	}
	ch := Channel{ID: "c1", Name: "hook", Type: "webhook", URL: srv.URL + "/hook", Method: "POST", Enabled: true,
		Headers: map[string]string{"X-Secret": "s3cr3t"}}
	res := SendWebhook(ch, BuildAlertPayload(rec))
	if !res.OK || res.Status != 204 {
		t.Fatalf("webhook failed: %+v", res)
	}
	mu.Lock()
	if len(got) != 1 {
		t.Fatalf("server got %d requests", len(got))
	}
	p := got[0]
	if p["event"] != "nebula.alert" || p["status"] != "firing" || p["ruleId"] != "r1" || p["ruleName"] != "cpu-high" ||
		p["severity"] != "critical" || p["metric"] != "cpu_percent" || p["hostId"] != "h1" || p["threshold"].(float64) != 85 ||
		p["value"].(float64) != 95.5 || p["message"] != "CPU high" || p["id"] != "alert_1" {
		t.Errorf("payload mismatch: %+v", p)
	}
	if gotHeaders.Get("Content-Type") != "application/json" || gotHeaders.Get("X-Secret") != "s3cr3t" {
		t.Errorf("headers: %v", gotHeaders)
	}
	mu.Unlock()

	// Non-2xx -> failure with status + snippet
	failCh := ch
	failCh.URL = srv.URL + "/fail"
	res2 := SendWebhook(failCh, map[string]any{"event": "nebula.test"})
	if res2.OK || res2.Status != 500 || !strings.Contains(res2.Error, "HTTP 500") {
		t.Errorf("expected failure: %+v", res2)
	}
	// Unreachable host -> failure
	badCh := ch
	badCh.URL = "http://127.0.0.1:1/hook"
	res3 := SendWebhook(badCh, map[string]any{"event": "nebula.test"})
	if res3.OK || res3.Error == "" {
		t.Errorf("expected connection error: %+v", res3)
	}
}

func TestDeliverChannelsBrowserAndDisabled(t *testing.T) {
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.WriteHeader(200)
	}))
	defer srv.Close()
	chs := []Channel{
		{ID: "w1", Type: "webhook", URL: srv.URL, Enabled: true},
		{ID: "w2", Type: "webhook", URL: srv.URL, Enabled: false},
		{ID: "b1", Type: "browser", Enabled: true},
	}
	results := deliverChannels(chs, map[string]any{"event": "nebula.test"})
	if len(results) != 2 {
		t.Fatalf("results=%+v", results)
	}
	if hits != 1 {
		t.Errorf("disabled channel should not be called; hits=%d", hits)
	}
	if !results[0].OK || !results[1].OK || results[1].Status != "browser" {
		t.Errorf("results=%+v", results)
	}
}

func TestBuildAlertMessageAndCondition(t *testing.T) {
	r := Rule{Name: "cpu", Metric: "cpu_percent", Comparator: ">", Threshold: 85, Severity: "critical", FailCount: 2}
	cond := FormatCondition(r)
	if !strings.Contains(cond, "CPU 使用率") || !strings.Contains(cond, "> 85%") || !strings.Contains(cond, "连续 2 次") {
		t.Errorf("condition=%q", cond)
	}
	msg := BuildAlertMessage(r, "web-1", 93.2)
	if !strings.Contains(msg, "web-1") || !strings.Contains(msg, "93.2%") {
		t.Errorf("message=%q", msg)
	}
	site := Rule{Name: "site", Metric: "site_down", Comparator: "down", Target: &RuleTarget{URL: "http://127.0.0.1:1/"}}
	if m := BuildAlertMessage(site, "h", 1); !strings.Contains(m, "站点不可访问") || !strings.Contains(m, "http://127.0.0.1:1/") {
		t.Errorf("site msg=%q", m)
	}
	proc := Rule{Name: "proc", Metric: "process_missing", Comparator: "down", Target: &RuleTarget{ProcessName: "nginx"}}
	if m := BuildAlertMessage(proc, "h", 1); !strings.Contains(m, "nginx") || !strings.Contains(m, "未运行") {
		t.Errorf("proc msg=%q", m)
	}
	if cond := FormatCondition(site); cond != "站点不可访问" {
		t.Errorf("site cond=%q", cond)
	}
}

/* ------------------------------ fake runner handler tests ------------------------------ */

type fakeRunner struct {
	mu       sync.Mutex
	commands []string
	handler  func(cmd string) (sshpkg.ExecResult, error)
}

func (f *fakeRunner) Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error) {
	f.mu.Lock()
	f.commands = append(f.commands, command)
	f.mu.Unlock()
	if f.handler == nil {
		return sshpkg.ExecResult{Code: 0}, nil
	}
	return f.handler(command)
}

func newTestHandler(t *testing.T, runner Runner, hosts map[string]*models.HostRecord, full bool) (http.Handler, *[]string) {
	t.Helper()
	t.Setenv("NEBULA_MONITOR_DISABLE_COLLECTOR", "1")
	dir := t.TempDir()
	var audits []string
	var mu sync.Mutex
	deps := Deps{
		DataDir: dir,
		HostCreds: func(id string) (any, error) {
			if r, ok := hosts[id]; ok {
				return r, nil
			}
			return nil, errors.New("主机不存在")
		},
		Audit: func(typ, message, hostID, hostName string, meta map[string]any) {
			mu.Lock()
			audits = append(audits, typ+":"+message)
			mu.Unlock()
		},
		NewRunner: func(rec *models.HostRecord) (Runner, func(), error) {
			if rec.Host == "unreachable" {
				return nil, nil, errors.New("connection refused")
			}
			return runner, func() {}, nil
		},
	}
	h := &apiHandler{injected: deps}
	_ = full
	srv := httptest.NewServer(NewHandlerWithDeps(deps))
	t.Cleanup(func() {
		srv.CloseClientConnections()
		if h.engine != nil {
			h.engine.StopCollector()
		}
	})
	return srv.Config.Handler, &audits
}

func doJSON(t *testing.T, h http.Handler, method, path string, body any) (int, map[string]any) {
	t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = strings.NewReader(string(b))
	}
	req := httptest.NewRequest(method, path, rd)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func TestHandlerRulesChannelsValidation(t *testing.T) {
	runner := &fakeRunner{handler: func(cmd string) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 0, Stdout: sampleCollectOut}, nil
	}}
	hosts := map[string]*models.HostRecord{"h1": {ID: "h1", Name: "Host 1", Host: "127.0.0.1", Port: 22, Username: "u"}}
	h, audits := newTestHandler(t, runner, hosts, false)

	if code, _ := doJSON(t, h, "GET", "/hosts", nil); code != 400 {
		t.Errorf("missing hostId should be 400, got %d", code)
	}
	if code, _ := doJSON(t, h, "GET", "/hosts?hostId=bad;id", nil); code != 400 {
		t.Errorf("bad hostId should be 400, got %d", code)
	}
	if code, _ := doJSON(t, h, "POST", "/targets", map[string]any{"hostId": "h1", "intervalSec": 5, "enabled": true}); code != 400 {
		t.Errorf("interval 5 should be rejected outside test mode, got %d", code)
	}
	if code, out := doJSON(t, h, "POST", "/targets", map[string]any{"hostId": "h1", "intervalSec": 60, "enabled": true}); code != 200 || out["ok"] != true {
		t.Errorf("save target failed: %d %v", code, out)
	}
	if code, _ := doJSON(t, h, "POST", "/targets", map[string]any{"hostId": "nope", "intervalSec": 60}); code != 404 {
		t.Errorf("unknown host should be 404, got %d", code)
	}
	if code, out := doJSON(t, h, "POST", "/collect-now", map[string]any{"hostId": "h1"}); code != 200 || out["metrics"] == nil {
		t.Fatalf("collect-now failed: %d %v", code, out)
	}
	// Series
	if code, out := doJSON(t, h, "GET", "/series?hostId=h1&range=1h", nil); code != 200 {
		t.Fatalf("series failed: %d", code)
	} else if pts, _ := out["series"].([]any); len(pts) != 1 {
		t.Errorf("series points=%d", len(pts))
	}
	if code, _ := doJSON(t, h, "GET", "/series?hostId=h1&range=99h", nil); code != 400 {
		t.Errorf("bad range should 400, got %d", code)
	}
	// Rule validation
	if code, _ := doJSON(t, h, "POST", "/rules", map[string]any{"name": "bad", "metric": "nope", "comparator": ">", "threshold": 1}); code != 400 {
		t.Errorf("bad metric should 400, got %d", code)
	}
	if code, _ := doJSON(t, h, "POST", "/rules", map[string]any{"name": "bad", "metric": "cpu_percent", "comparator": ">", "threshold": -1}); code != 400 {
		t.Errorf("negative threshold should 400, got %d", code)
	}
	if code, _ := doJSON(t, h, "POST", "/rules", map[string]any{"name": "bad", "metric": "process_missing", "comparator": "down", "target": map[string]any{"processName": "x;rm"}}); code != 400 {
		t.Errorf("injection process name should 400, got %d", code)
	}
	code, out := doJSON(t, h, "POST", "/rules", map[string]any{"name": "cpu", "metric": "cpu_percent", "comparator": ">", "threshold": 10, "severity": "warning", "cooldownSec": 60, "enabled": true})
	if code != 201 {
		t.Fatalf("create rule failed: %d %v", code, out)
	}
	ruleObj, _ := out["rule"].(map[string]any)
	ruleID, _ := ruleObj["id"].(string)
	if ruleID == "" {
		t.Fatal("rule id missing")
	}
	// Update rule
	if code, out := doJSON(t, h, "PATCH", "/rules/"+ruleID, map[string]any{"name": "cpu2", "metric": "cpu_percent", "comparator": ">", "threshold": 90, "severity": "critical", "enabled": false}); code != 200 {
		t.Fatalf("update rule failed: %d %v", code, out)
	}
	// Test rule endpoint
	if code, out := doJSON(t, h, "POST", "/rules/"+ruleID+"/test", map[string]any{"hostId": "h1"}); code != 200 || out["triggered"] != false {
		t.Errorf("rule test: %d %v", code, out)
	}
	if code, _ := doJSON(t, h, "DELETE", "/rules/"+ruleID, nil); code != 200 {
		t.Errorf("delete rule failed: %d", code)
	}
	if code, _ := doJSON(t, h, "DELETE", "/rules/"+ruleID, nil); code != 404 {
		t.Errorf("second delete should 404, got %d", code)
	}
	// Channels
	if code, _ := doJSON(t, h, "POST", "/channels", map[string]any{"name": "bad", "type": "webhook", "url": "ftp://x"}); code != 400 {
		t.Errorf("bad webhook url should 400, got %d", code)
	}
	if code, _ := doJSON(t, h, "POST", "/channels", map[string]any{"name": "bad", "type": "webhook", "url": "http://a b"}); code != 400 {
		t.Errorf("space webhook url should 400, got %d", code)
	}
	whSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(200)
	}))
	defer whSrv.Close()
	code, out = doJSON(t, h, "POST", "/channels", map[string]any{"name": "hook", "type": "webhook", "url": whSrv.URL, "enabled": true})
	if code != 201 {
		t.Fatalf("create channel failed: %d %v", code, out)
	}
	chObj, _ := out["channel"].(map[string]any)
	chID, _ := chObj["id"].(string)
	if code, out := doJSON(t, h, "POST", "/channels/"+chID+"/test", nil); code != 200 || out["ok"] != true {
		t.Errorf("channel test failed: %d %v", code, out)
	}
	if code, out := doJSON(t, h, "PATCH", "/channels/"+chID, map[string]any{"enabled": false}); code != 200 {
		t.Fatalf("patch channel failed: %d %v", code, out)
	}
	if code, out := doJSON(t, h, "GET", "/channels", nil); code != 200 {
		chs, _ := out["channels"].([]any)
		if len(chs) != 1 {
			t.Errorf("channels=%v", out)
		}
	}
	if code, _ := doJSON(t, h, "DELETE", "/channels/"+chID, nil); code != 200 {
		t.Errorf("delete channel failed: %d", code)
	}
	// Overview & alerts
	if code, out := doJSON(t, h, "GET", "/overview", nil); code != 200 || out["targets"] == nil {
		t.Errorf("overview: %d %v", code, out)
	}
	if code, out := doJSON(t, h, "GET", "/alerts?limit=10", nil); code != 200 || out["history"] == nil {
		t.Errorf("alerts: %d %v", code, out)
	}
	if code, _ := doJSON(t, h, "DELETE", "/alerts", nil); code != 200 {
		t.Errorf("clear alerts: %d", code)
	}
	if code, _ := doJSON(t, h, "DELETE", "/targets/h1", nil); code != 200 {
		t.Errorf("delete target: %d", code)
	}
	// audits recorded
	found := false
	for _, a := range *audits {
		if strings.Contains(a, "创建告警规则") {
			found = true
		}
	}
	if !found {
		t.Errorf("expected rule-create audit, got %v", *audits)
	}
}

func TestHandlerHostDownWhenSSHFails(t *testing.T) {
	runner := &fakeRunner{}
	hosts := map[string]*models.HostRecord{
		"good": {ID: "good", Name: "Good", Host: "127.0.0.1", Port: 22, Username: "u"},
		"bad":  {ID: "bad", Name: "Bad", Host: "unreachable", Port: 22, Username: "u"},
	}
	var webhookHits int
	var mu sync.Mutex
	wh := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		webhookHits++
		mu.Unlock()
		w.WriteHeader(200)
	}))
	defer wh.Close()
	runner.handler = func(cmd string) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "@@TOPCPU"):
			return sshpkg.ExecResult{Code: 0, Stdout: sampleCollectOut}, nil
		case strings.Contains(cmd, "pgrep -f"):
			return sshpkg.ExecResult{Code: 0, Stdout: "PROC_COUNT=0\n"}, nil
		case strings.Contains(cmd, "systemctl is-active nginx"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NGINX_STATE=active\n"}, nil
		case strings.Contains(cmd, "curl "):
			if strings.Contains(cmd, "127.0.0.1:18121") {
				return sshpkg.ExecResult{Code: 0, Stdout: "PROBE_CODE=200\nPROBE_TIME=0.01\nPROBE_RC=0\n"}, nil
			}
			return sshpkg.ExecResult{Code: 0, Stdout: "PROBE_CODE=000\nPROBE_TIME=0\nPROBE_RC=7\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0}, nil
	}
	h, _ := newTestHandler(t, runner, hosts, false)
	_, _ = doJSON(t, h, "POST", "/channels", map[string]any{"name": "hook", "type": "webhook", "url": wh.URL, "enabled": true})
	_, _ = doJSON(t, h, "POST", "/targets", map[string]any{"hostId": "bad", "intervalSec": 60, "enabled": true})
	_, _ = doJSON(t, h, "POST", "/targets", map[string]any{"hostId": "good", "intervalSec": 60, "enabled": true})
	// host_down rule global: collect good -> no alert; collect bad -> alert
	code, out := doJSON(t, h, "POST", "/rules", map[string]any{"name": "host-down", "metric": "host_down", "comparator": "down", "severity": "critical", "cooldownSec": 300, "enabled": true})
	if code != 201 {
		t.Fatalf("create host_down rule: %d %v", code, out)
	}
	_, _ = doJSON(t, h, "POST", "/collect-now", map[string]any{"hostId": "good"})
	if n := len(mustHistory(t, h, "")); n != 0 {
		t.Errorf("good host should not fire host_down, history=%d", n)
	}
	code, out = doJSON(t, h, "POST", "/collect-now", map[string]any{"hostId": "bad"})
	if code != 200 || out["error"] == nil || out["error"] == "" {
		t.Errorf("bad host collect should return error: %d %v", code, out)
	}
	hist := mustHistory(t, h, "")
	if len(hist) != 1 {
		t.Fatalf("expected 1 host_down alert, got %d", len(hist))
	}
	if hist[0]["metric"] != "host_down" || hist[0]["status"] != "firing" {
		t.Errorf("alert=%v", hist[0])
	}
	notified, _ := hist[0]["notified"].([]any)
	if len(notified) != 1 {
		t.Fatalf("notified=%v", notified)
	}
	if nr := notified[0].(map[string]any); nr["ok"] != true {
		t.Errorf("notify result=%v", nr)
	}
	mu.Lock()
	if webhookHits != 1 {
		t.Errorf("webhook hits=%d", webhookHits)
	}
	mu.Unlock()

	// process_missing + site_down + nginx_down on good host
	_, _ = doJSON(t, h, "POST", "/rules", map[string]any{"name": "proc", "metric": "process_missing", "comparator": "down", "target": map[string]any{"processName": "definitely-not-running-xyz"}, "severity": "warning", "cooldownSec": 300, "enabled": true})
	_, _ = doJSON(t, h, "POST", "/rules", map[string]any{"name": "site-bad", "metric": "site_down", "comparator": "down", "target": map[string]any{"url": "http://127.0.0.1:1/"}, "severity": "warning", "cooldownSec": 300, "enabled": true})
	_, _ = doJSON(t, h, "POST", "/rules", map[string]any{"name": "site-good", "metric": "site_down", "comparator": "down", "target": map[string]any{"url": "http://127.0.0.1:18121/ok"}, "severity": "warning", "cooldownSec": 300, "enabled": true})
	_, _ = doJSON(t, h, "POST", "/rules", map[string]any{"name": "nginx", "metric": "nginx_down", "comparator": "down", "severity": "warning", "cooldownSec": 300, "enabled": true})
	_, _ = doJSON(t, h, "POST", "/collect-now", map[string]any{"hostId": "good"})
	names := map[string]bool{}
	for _, rec := range mustHistory(t, h, "&hostId=good") {
		names[rec["ruleName"].(string)] = true
	}
	if !names["proc"] || !names["site-bad"] {
		t.Errorf("expected proc and site-bad alerts, got %v", names)
	}
	if names["site-good"] || names["nginx"] {
		t.Errorf("site-good/nginx should not alert, got %v", names)
	}
	// Cooldown: collecting again should not add alerts.
	before := len(mustHistory(t, h, ""))
	_, _ = doJSON(t, h, "POST", "/collect-now", map[string]any{"hostId": "good"})
	if after := len(mustHistory(t, h, "")); after != before {
		t.Errorf("cooldown violated: before=%d after=%d", before, after)
	}
	// Alerts filter severity/ruleId
	if n := len(mustHistory(t, h, "&severity=critical")); n != 1 {
		t.Errorf("critical filter=%d", n)
	}
}

func mustHistory(t *testing.T, h http.Handler, query string) []map[string]any {
	t.Helper()
	code, out := doJSON(t, h, "GET", "/alerts?limit=500"+query, nil)
	if code != 200 {
		t.Fatalf("alerts failed: %d %v", code, out)
	}
	raw, _ := out["history"].([]any)
	res := make([]map[string]any, 0, len(raw))
	for _, r := range raw {
		if m, ok := r.(map[string]any); ok {
			res = append(res, m)
		}
	}
	return res
}

func TestF2BActionValidation(t *testing.T) {
	runner := &fakeRunner{handler: func(cmd string) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "@@OVERVIEW") {
			return sshpkg.ExecResult{Code: 0, Stdout: "F2B_INSTALLED=1\nF2B_ACTIVE=1\nF2B_STATE=active\nF2B_VERSION=Fail2Ban v0.11.2\n@@OVERVIEW\nStatus\n`- Jail list:\tsshd\n@@JAIL:sshd\nStatus for the jail: sshd\n   |- Currently banned:\t1\n   |- Total banned:\t2\n   `- Banned IP list:\t192.0.2.10\n@@GET:sshd:bantime\n600\n@@GET:sshd:findtime\n600\n@@GET:sshd:maxretry\n5\n@@GET:sshd:logpath\n\n@@GET:sshd:ignoreself\nTrue\n@@END\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0, Stdout: "1\n"}, nil
	}}
	hosts := map[string]*models.HostRecord{"h1": {ID: "h1", Name: "Host 1", Host: "127.0.0.1", Port: 22, Username: "u"}}
	h, audits := newTestHandler(t, runner, hosts, false)
	code, out := doJSON(t, h, "GET", "/f2b/status?hostId=h1", nil)
	if code != 200 || out["installed"] != true || out["active"] != true {
		t.Fatalf("f2b status: %d %v", code, out)
	}
	jails, _ := out["jails"].([]any)
	if len(jails) != 1 {
		t.Fatalf("jails=%v", out["jails"])
	}
	// Invalid actions / inputs
	for _, body := range []map[string]any{
		{"hostId": "h1", "action": "ban", "jail": "sshd", "ip": "192.0.2.123"},   // system jail ban forbidden
		{"hostId": "h1", "action": "ban", "jail": "test", "ip": "127.0.0.1"},     // loopback forbidden
		{"hostId": "h1", "action": "ban", "jail": "test", "ip": "not-an-ip"},     // bad ip
		{"hostId": "h1", "action": "ban", "jail": "bad jail", "ip": "192.0.2.5"}, // bad jail
		{"hostId": "h1", "action": "unban", "jail": "sshd", "ip": "1.2.3.4;id"},
		{"hostId": "h1", "action": "rm-rf"},
		{"hostId": "h1", "action": "ban", "jail": "", "ip": "192.0.2.5"},
	} {
		if code, out := doJSON(t, h, "POST", "/f2b/action", body); code != 400 {
			t.Errorf("expected 400 for %v, got %d %v", body, code, out)
		}
	}
	// Allowed: unban on sshd, ban on custom jail
	code, out = doJSON(t, h, "POST", "/f2b/action", map[string]any{"hostId": "h1", "action": "unban", "jail": "sshd", "ip": "192.0.2.250"})
	if code != 200 || out["ok"] != true {
		t.Errorf("unban sshd: %d %v", code, out)
	}
	code, out = doJSON(t, h, "POST", "/f2b/action", map[string]any{"hostId": "h1", "action": "ban", "jail": "nebula-test-jail", "ip": "192.0.2.123"})
	if code != 200 || out["ok"] != true {
		t.Errorf("ban custom jail: %d %v", code, out)
	}
	code, out = doJSON(t, h, "POST", "/f2b/action", map[string]any{"hostId": "h1", "action": "reload"})
	if code != 200 || out["ok"] != true {
		t.Errorf("reload: %d %v", code, out)
	}
	// Bad jail name on GET /f2b/jail
	if code, _ := doJSON(t, h, "GET", "/f2b/jail?hostId=h1&jail=bad;id", nil); code != 400 {
		t.Errorf("bad jail should 400, got %d", code)
	}
	if code, _ := doJSON(t, h, "GET", "/f2b/config?hostId=h1", nil); code != 200 {
		t.Errorf("config endpoint failed")
	}
	// Check commands issued for ban are safely quoted
	foundBan := false
	for _, c := range runner.commands {
		if strings.Contains(c, "banip '192.0.2.123'") && strings.Contains(c, "set 'nebula-test-jail'") {
			foundBan = true
		}
	}
	if !foundBan {
		t.Errorf("ban command not found in %v", runner.commands)
	}
	_ = audits
}

func TestChannelTestPayloadEvent(t *testing.T) {
	var events []string
	var mu sync.Mutex
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var m map[string]any
		_ = json.NewDecoder(r.Body).Decode(&m)
		mu.Lock()
		events = append(events, m["event"].(string))
		mu.Unlock()
		w.WriteHeader(200)
	}))
	defer srv.Close()
	runner := &fakeRunner{}
	hosts := map[string]*models.HostRecord{"h1": {ID: "h1", Name: "Host 1", Host: "127.0.0.1"}}
	h, _ := newTestHandler(t, runner, hosts, false)
	_, out := doJSON(t, h, "POST", "/channels", map[string]any{"name": "hook", "type": "webhook", "url": srv.URL, "method": "POST", "enabled": true})
	ch := out["channel"].(map[string]any)
	id := ch["id"].(string)
	code, res := doJSON(t, h, "POST", "/channels/"+id+"/test", nil)
	if code != 200 || res["ok"] != true {
		t.Fatalf("channel test: %d %v", code, res)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(events) != 1 || events[0] != "nebula.test" {
		t.Errorf("events=%v", events)
	}
}
