package servershield

import (
	"fmt"
	"testing"
	"time"
)

func sdBaseTime() time.Time {
	return time.Date(2026, 1, 15, 10, 0, 0, 0, time.UTC)
}

func sdUFWEvents(src string, start time.Time, step time.Duration, ports []int) []ScanEvent {
	out := make([]ScanEvent, 0, len(ports))
	for i, p := range ports {
		out = append(out, ScanEvent{
			Ts:      start.Add(time.Duration(i) * step),
			SrcIP:   src,
			DstPort: p,
			Kind:    "ufw_block",
		})
	}
	return out
}

func sdPortRange(from, to int) []int {
	out := make([]int, 0, to-from+1)
	for p := from; p <= to; p++ {
		out = append(out, p)
	}
	return out
}

func sdFindingFor(findings []ScanFinding, ip, typ string) (ScanFinding, bool) {
	for _, f := range findings {
		if f.SrcIP == ip && f.Type == typ {
			return f, true
		}
	}
	return ScanFinding{}, false
}

func TestParseAuthInvalidLog(t *testing.T) {
	now := sdBaseTime()
	text := `Jan 15 09:59:01 web1 sshd[123]: Invalid user admin from 203.0.113.7 port 51234
Jan 15 09:59:02 web1 sshd[123]: Invalid user oracle from 203.0.113.7 port 51235
Jan 15 09:59:03 web1 sshd[124]: Connection closed by invalid user test 198.51.100.9 port 40000 [preauth]
2026-01-15T09:59:04.123Z web1 sshd[125]: Failed password for invalid user root from 192.0.2.44 port 2222 ssh2
Jan 15 09:59:05 web1 sshd[126]: Accepted publickey for ubuntu from 198.51.100.1 port 50000 ssh2: ED25519 SHA256:abc
Jan 15 09:59:06 web1 sshd[127]: Failed password for ubuntu from 198.51.100.2 port 50001 ssh2
Jan 15 09:59:07 web1 sshd[128]: Invalid user x from 10.0.0.5 port 1234
`
	events := ParseAuthInvalidLog(text, now)
	if len(events) != 5 {
		t.Fatalf("got %d events, want 5: %+v", len(events), events)
	}
	wantIPs := []string{"203.0.113.7", "203.0.113.7", "198.51.100.9", "192.0.2.44", "10.0.0.5"}
	for i, w := range wantIPs {
		if events[i].SrcIP != w {
			t.Errorf("event[%d].SrcIP = %q, want %q", i, events[i].SrcIP, w)
		}
		if events[i].Kind != "auth_invalid" {
			t.Errorf("event[%d].Kind = %q", i, events[i].Kind)
		}
		if events[i].Ts.IsZero() {
			t.Errorf("event[%d].Ts not parsed", i)
		}
	}
	// 192.0.2.44 has an ISO timestamp with milliseconds.
	if events[3].Ts.UTC().Format(time.RFC3339) != "2026-01-15T09:59:04Z" {
		t.Errorf("event[3].Ts = %v", events[3].Ts)
	}
}

func TestParseSSSynRecv(t *testing.T) {
	now := sdBaseTime()
	text := `Recv-Q Send-Q Local Address:Port   Peer Address:Port Process
0      0      10.0.0.5:22          203.0.113.7:51234
0      1      [::]:443             2001:db8::9:40000
1      1      0.0.0.0:8080         198.51.100.3:61111
SYN-RECV 0 0 10.0.0.5:25          203.0.113.8:3000
`
	events := ParseSSSynRecv(text, now)
	if len(events) != 4 {
		t.Fatalf("got %d events, want 4: %+v", len(events), events)
	}
	if events[0].SrcIP != "203.0.113.7" || events[0].DstPort != 22 || events[0].Kind != "syn_recv" {
		t.Errorf("event0 = %+v", events[0])
	}
	if events[1].SrcIP != "2001:db8::9" || events[1].DstPort != 443 {
		t.Errorf("event1 = %+v", events[1])
	}
	if events[2].SrcIP != "198.51.100.3" || events[2].DstPort != 8080 {
		t.Errorf("event2 = %+v", events[2])
	}
	if events[3].SrcIP != "203.0.113.8" || events[3].DstPort != 25 {
		t.Errorf("event3 = %+v", events[3])
	}
}

func TestDetectPortScansTable(t *testing.T) {
	base := sdBaseTime()
	window := 60 * time.Second
	minPorts := 15

	t.Run("port_scan_below_threshold_ports", func(t *testing.T) {
		evs := sdUFWEvents("203.0.113.10", base, time.Second, sdPortRange(1, 14))
		fs := DetectPortScans(evs, window, minPorts)
		if _, ok := sdFindingFor(fs, "203.0.113.10", "port_scan"); ok {
			t.Fatalf("14 ports should not trigger port_scan: %+v", fs)
		}
	})

	t.Run("port_scan_at_threshold", func(t *testing.T) {
		evs := sdUFWEvents("203.0.113.10", base, time.Second, sdPortRange(1, 15))
		fs := DetectPortScans(evs, window, minPorts)
		f, ok := sdFindingFor(fs, "203.0.113.10", "port_scan")
		if !ok {
			t.Fatalf("15 ports in 60s should trigger port_scan: %+v", fs)
		}
		if f.Severity != "high" || !f.SuggestBlock {
			t.Errorf("port_scan severity/suggest = %q/%v", f.Severity, f.SuggestBlock)
		}
		if f.PortCount != 15 || len(f.Ports) != 15 || f.Hits != 15 {
			t.Errorf("port_scan counts = portCount %d ports %d hits %d", f.PortCount, len(f.Ports), f.Hits)
		}
		if f.FirstAt == "" || f.LastAt == "" {
			t.Errorf("firstAt/lastAt empty: %+v", f)
		}
	})

	t.Run("port_scan_duplicate_ports_not_distinct", func(t *testing.T) {
		ports := make([]int, 0, 20)
		for i := 0; i < 20; i++ {
			ports = append(ports, 22+(i%5))
		}
		evs := sdUFWEvents("203.0.113.11", base, time.Second, ports)
		fs := DetectPortScans(evs, window, minPorts)
		if _, ok := sdFindingFor(fs, "203.0.113.11", "port_scan"); ok {
			t.Fatalf("20 blocks on only 5 distinct ports must not trigger port_scan: %+v", fs)
		}
	})

	t.Run("port_scan_outside_window", func(t *testing.T) {
		// 15 distinct ports spread over 5 minutes (20s apart) do not fit in 60s.
		evs := sdUFWEvents("203.0.113.12", base, 20*time.Second, sdPortRange(1, 15))
		fs := DetectPortScans(evs, window, minPorts)
		if _, ok := sdFindingFor(fs, "203.0.113.12", "port_scan"); ok {
			t.Fatalf("15 ports spread over 280s must not trigger 60s port_scan: %+v", fs)
		}
	})

	t.Run("different_sources_not_combined", func(t *testing.T) {
		evs := append(
			sdUFWEvents("203.0.113.13", base, time.Second, sdPortRange(1, 8)),
			sdUFWEvents("203.0.113.14", base, time.Second, sdPortRange(9, 16))...,
		)
		fs := DetectPortScans(evs, window, minPorts)
		for _, f := range fs {
			if f.Type == "port_scan" {
				t.Fatalf("ports from different sources must not be combined: %+v", f)
			}
		}
	})

	t.Run("probe_below_threshold", func(t *testing.T) {
		ports := make([]int, 99)
		for i := range ports {
			ports[i] = 22
		}
		evs := sdUFWEvents("203.0.113.20", base, 2*time.Second, ports)
		fs := DetectPortScans(evs, window, minPorts)
		if _, ok := sdFindingFor(fs, "203.0.113.20", "probe"); ok {
			t.Fatalf("99 blocks should not trigger probe: %+v", fs)
		}
	})

	t.Run("probe_at_threshold", func(t *testing.T) {
		ports := make([]int, 100)
		for i := range ports {
			ports[i] = 22
		}
		evs := sdUFWEvents("203.0.113.21", base, 2*time.Second, ports)
		fs := DetectPortScans(evs, window, minPorts)
		f, ok := sdFindingFor(fs, "203.0.113.21", "probe")
		if !ok {
			t.Fatalf("100 blocks in <10min should trigger probe: %+v", fs)
		}
		if f.Severity != "high" || f.Hits != 100 {
			t.Errorf("probe = %+v", f)
		}
	})

	t.Run("probe_spread_beyond_window", func(t *testing.T) {
		ports := make([]int, 100)
		for i := range ports {
			ports[i] = 22
		}
		// 100 blocks 10s apart span ~16.5 minutes.
		evs := sdUFWEvents("203.0.113.22", base, 10*time.Second, ports)
		fs := DetectPortScans(evs, window, minPorts)
		if _, ok := sdFindingFor(fs, "203.0.113.22", "probe"); ok {
			t.Fatalf("100 blocks spread over 16min must not trigger probe: %+v", fs)
		}
	})

	t.Run("syn_scan_threshold", func(t *testing.T) {
		evs := make([]ScanEvent, 0, 20)
		for i := 0; i < 19; i++ {
			evs = append(evs, ScanEvent{Ts: base, SrcIP: "198.51.100.30", DstPort: 22, Kind: "syn_recv"})
		}
		if fs := DetectPortScans(evs, window, minPorts); len(fs) != 0 {
			t.Fatalf("19 syn_recv should not trigger: %+v", fs)
		}
		evs = append(evs, ScanEvent{Ts: base, SrcIP: "198.51.100.30", DstPort: 443, Kind: "syn_recv"})
		fs := DetectPortScans(evs, window, minPorts)
		f, ok := sdFindingFor(fs, "198.51.100.30", "syn_scan")
		if !ok {
			t.Fatalf("20 syn_recv should trigger syn_scan: %+v", fs)
		}
		if f.Severity != "medium" || f.Hits != 20 || f.PortCount != 2 {
			t.Errorf("syn_scan = %+v", f)
		}
	})

	t.Run("ssh_scan_window", func(t *testing.T) {
		evs := make([]ScanEvent, 0, 10)
		for i := 0; i < 9; i++ {
			evs = append(evs, ScanEvent{Ts: base.Add(time.Duration(i) * time.Second), SrcIP: "192.0.2.40", Kind: "auth_invalid"})
		}
		if fs := DetectPortScans(evs, window, minPorts); len(fs) != 0 {
			t.Fatalf("9 invalid users should not trigger: %+v", fs)
		}
		evs = append(evs, ScanEvent{Ts: base.Add(9 * time.Second), SrcIP: "192.0.2.40", Kind: "auth_invalid"})
		fs := DetectPortScans(evs, window, minPorts)
		f, ok := sdFindingFor(fs, "192.0.2.40", "ssh_scan")
		if !ok {
			t.Fatalf("10 invalid users in 10min should trigger ssh_scan: %+v", fs)
		}
		if f.Severity != "medium" || f.Hits != 10 {
			t.Errorf("ssh_scan = %+v", f)
		}
		// 10 attempts spread beyond 10 minutes do not trigger.
		spread := make([]ScanEvent, 0, 10)
		for i := 0; i < 10; i++ {
			spread = append(spread, ScanEvent{Ts: base.Add(time.Duration(i) * 2 * time.Minute), SrcIP: "192.0.2.41", Kind: "auth_invalid"})
		}
		if fs := DetectPortScans(spread, window, minPorts); len(fs) != 0 {
			t.Fatalf("10 invalid users over 18min must not trigger: %+v", fs)
		}
	})

	t.Run("web_scan_404_burst", func(t *testing.T) {
		evs := make([]ScanEvent, 0, 30)
		for i := 0; i < 29; i++ {
			evs = append(evs, ScanEvent{Ts: base.Add(time.Duration(i) * time.Second), SrcIP: "198.51.100.50", Kind: "nginx", Path: fmt.Sprintf("/missing-%d", i), Status: 404})
		}
		if fs := DetectPortScans(evs, window, minPorts); len(fs) != 0 {
			t.Fatalf("29 404s should not trigger web_scan: %+v", fs)
		}
		evs = append(evs, ScanEvent{Ts: base.Add(29 * time.Second), SrcIP: "198.51.100.50", Kind: "nginx", Path: "/missing-29", Status: 404})
		fs := DetectPortScans(evs, window, minPorts)
		f, ok := sdFindingFor(fs, "198.51.100.50", "web_scan")
		if !ok {
			t.Fatalf("30 404s in 60s should trigger web_scan: %+v", fs)
		}
		if f.Severity != "medium" {
			t.Errorf("web_scan severity = %q", f.Severity)
		}
	})

	t.Run("web_scan_404_spread_out", func(t *testing.T) {
		evs := make([]ScanEvent, 0, 30)
		for i := 0; i < 30; i++ {
			evs = append(evs, ScanEvent{Ts: base.Add(time.Duration(i) * 5 * time.Second), SrcIP: "198.51.100.51", Kind: "nginx", Path: "/missing", Status: 404})
		}
		if fs := DetectPortScans(evs, window, minPorts); len(fs) != 0 {
			t.Fatalf("404s spread over 145s must not trigger 60s web_scan: %+v", fs)
		}
	})

	t.Run("web_scan_sensitive_paths", func(t *testing.T) {
		paths := []string{
			"/.git/HEAD", "/.git/config", "/.env", "/.aws/credentials", "/.svn/entries",
			"/wp-admin/", "/wp-admin/setup.php", "/phpmyadmin/index.php", "/backup/db.sql", "/admin.php",
		}
		evs := make([]ScanEvent, 0, len(paths))
		for i, p := range paths {
			evs = append(evs, ScanEvent{Ts: base.Add(time.Duration(i) * time.Minute), SrcIP: "198.51.100.52", Kind: "nginx", Path: p, Status: 200})
		}
		fs := DetectPortScans(evs, window, minPorts)
		f, ok := sdFindingFor(fs, "198.51.100.52", "web_scan")
		if !ok {
			t.Fatalf("10 distinct sensitive paths should trigger web_scan: %+v", fs)
		}
		if len(f.Paths) != 10 {
			t.Errorf("paths = %v", f.Paths)
		}
		// Below threshold: 9 paths.
		if fs := DetectPortScans(evs[:9], window, minPorts); len(fs) != 0 {
			t.Fatalf("9 sensitive paths should not trigger: %+v", fs)
		}
		// Repeated hits on the same sensitive path count once.
		repeat := make([]ScanEvent, 0, 15)
		for i := 0; i < 15; i++ {
			repeat = append(repeat, ScanEvent{Ts: base.Add(time.Duration(i) * time.Second), SrcIP: "198.51.100.53", Kind: "nginx", Path: "/.env", Status: 403})
		}
		if fs := DetectPortScans(repeat, window, minPorts); len(fs) != 0 {
			t.Fatalf("one sensitive path repeated must not trigger: %+v", fs)
		}
	})

	t.Run("combined_events_sorted", func(t *testing.T) {
		evs := sdUFWEvents("203.0.113.60", base, time.Second, sdPortRange(1, 15))
		for i := 0; i < 10; i++ {
			evs = append(evs, ScanEvent{Ts: base.Add(time.Duration(i) * time.Second), SrcIP: "203.0.113.60", Kind: "auth_invalid"})
		}
		fs := DetectPortScans(evs, window, minPorts)
		if len(fs) != 2 {
			t.Fatalf("expected port_scan + ssh_scan, got %+v", fs)
		}
		if fs[0].Severity != "high" || fs[1].Severity != "medium" {
			t.Errorf("findings not sorted by severity: %+v", fs)
		}
	})

	t.Run("no_events", func(t *testing.T) {
		if fs := DetectPortScans(nil, window, minPorts); len(fs) != 0 {
			t.Errorf("nil events produced %+v", fs)
		}
	})
}

func TestDetectPortScansCustomWindow(t *testing.T) {
	base := sdBaseTime()
	// 5 ports over 20s: default 15 ports does not trigger, but 5 ports in a 10s window does.
	evs := sdUFWEvents("203.0.113.70", base, 2*time.Second, []int{20, 21, 22, 23, 24})
	if fs := DetectPortScans(evs, 60*time.Second, 15); len(fs) != 0 {
		t.Fatalf("unexpected custom-less finding: %+v", fs)
	}
	fs := DetectPortScans(evs, 10*time.Second, 5)
	if _, ok := sdFindingFor(fs, "203.0.113.70", "port_scan"); !ok {
		t.Fatalf("5 ports in 10s with minPorts=5 should trigger: %+v", fs)
	}
}

func TestSDIsSensitivePath(t *testing.T) {
	yes := []string{"/.git/config", "/.git", "/.env", "/.env.bak", "/wp-admin", "/wp-admin/x.php", "/phpmyadmin", "/phpMyAdmin/index.php", "/.aws/credentials", "/.svn/entries", "/admin.php", "/backup/db.zip", "/.ENV"}
	for _, p := range yes {
		if !sdIsSensitivePath(p) {
			t.Errorf("sdIsSensitivePath(%q) = false, want true", p)
		}
	}
	no := []string{"", "/", "/index.html", "/blog/backup-guide", "/api/v1/users", "/admins", "/x.git/y"}
	for _, p := range no {
		if sdIsSensitivePath(p) {
			t.Errorf("sdIsSensitivePath(%q) = true, want false", p)
		}
	}
}

func TestSDParseBoolAndInt(t *testing.T) {
	boolCases := []struct {
		raw  string
		def  bool
		want bool
	}{
		{"true", false, true},
		{`"true"`, false, true},
		{`"false"`, true, false},
		{"false", true, false},
		{"1", false, true},
		{"0", true, false},
		{"", true, true},
		{"garbage", true, true},
		{`"on"`, false, true},
	}
	for _, tc := range boolCases {
		if got := sdParseBool(tc.raw, tc.def); got != tc.want {
			t.Errorf("sdParseBool(%q,%v) = %v, want %v", tc.raw, tc.def, got, tc.want)
		}
	}
	intCases := []struct {
		raw  string
		def  int
		want int
	}{
		{"5", 3, 5},
		{`"7"`, 3, 7},
		{"", 3, 3},
		{"abc", 3, 3},
	}
	for _, tc := range intCases {
		if got := sdParseInt(tc.raw, tc.def); got != tc.want {
			t.Errorf("sdParseInt(%q,%d) = %d, want %d", tc.raw, tc.def, got, tc.want)
		}
	}
}

func TestParseNftIptablesBlockLog(t *testing.T) {
	text := `2026-01-15T10:00:01Z web1 kernel: [123.4] nft-input DROP IN=eth0 SRC=203.0.113.90 DST=10.0.0.5 PROTO=TCP SPT=1000 DPT=8080
2026-01-15T10:00:02Z web1 kernel: [123.5] [UFW BLOCK] IN=eth0 SRC=203.0.113.91 DST=10.0.0.5 PROTO=TCP SPT=1000 DPT=22
2026-01-15T10:00:03Z web1 kernel: [123.6] nft-input ACCEPT IN=eth0 SRC=203.0.113.92 DST=10.0.0.5 PROTO=TCP SPT=1000 DPT=443
`
	events := ParseNftIptablesBlockLog(text)
	if len(events) != 1 {
		t.Fatalf("got %d events, want 1: %+v", len(events), events)
	}
	if events[0].SrcIP != "203.0.113.90" || events[0].DstPort != 8080 || events[0].Kind != "ufw_block" {
		t.Errorf("event0 = %+v", events[0])
	}
}
