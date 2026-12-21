package servershield

import (
	"strings"
	"testing"
)

/* ------------------------------ validators ------------------------------ */

func TestParsePortSpec(t *testing.T) {
	valid := []struct {
		spec string
		want []PortRange
	}{
		{"22", []PortRange{{22, 22}}},
		{"80,443", []PortRange{{80, 80}, {443, 443}}},
		{"8000:8100", []PortRange{{8000, 8100}}},
		{"1,22,8000:8001", []PortRange{{1, 1}, {22, 22}, {8000, 8001}}},
		{"65535", []PortRange{{65535, 65535}}},
		{"", nil},
	}
	for _, tc := range valid {
		got, err := ParsePortSpec(tc.spec)
		if err != nil {
			t.Errorf("ParsePortSpec(%q) unexpected error: %v", tc.spec, err)
			continue
		}
		if len(got) != len(tc.want) {
			t.Errorf("ParsePortSpec(%q) = %v, want %v", tc.spec, got, tc.want)
			continue
		}
		for i := range got {
			if got[i] != tc.want[i] {
				t.Errorf("ParsePortSpec(%q)[%d] = %v, want %v", tc.spec, i, got[i], tc.want[i])
			}
		}
	}
	invalid := []string{
		"0", "65536", "-1", "abc", "22:", ":22", "22:22", "30:20",
		"22,,80", "80;rm -rf /", "22/tcp",
		"1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21",
	}
	for _, spec := range invalid {
		if _, err := ParsePortSpec(spec); err == nil {
			t.Errorf("ParsePortSpec(%q) expected error, got nil", spec)
		}
	}
}

func TestValidateFromSpec(t *testing.T) {
	cases := []struct {
		in      string
		want    string
		covers  bool
		wantErr bool
	}{
		{"", "any", true, false},
		{"any", "any", true, false},
		{"ANY", "any", true, false},
		{"192.168.1.10", "192.168.1.10", false, false},
		{"10.0.0.0/8", "10.0.0.0/8", false, false},
		{"0.0.0.0/0", "any", true, false},
		{"::/0", "any", true, false},
		{"2001:db8::/32", "2001:db8::/32", false, false},
		{"not-an-ip", "", false, true},
		{"10.0.0.0/33", "", false, true},
		{"1.2.3.4; rm", "", false, true},
	}
	for _, tc := range cases {
		got, covers, err := ValidateFromSpec(tc.in)
		if tc.wantErr {
			if err == nil {
				t.Errorf("ValidateFromSpec(%q) expected error", tc.in)
			}
			continue
		}
		if err != nil {
			t.Errorf("ValidateFromSpec(%q) error: %v", tc.in, err)
			continue
		}
		if got != tc.want || covers != tc.covers {
			t.Errorf("ValidateFromSpec(%q) = (%q,%v), want (%q,%v)", tc.in, got, covers, tc.want, tc.covers)
		}
	}
}

func TestValidateComment(t *testing.T) {
	if _, err := ValidateComment("web server"); err != nil {
		t.Errorf("valid comment rejected: %v", err)
	}
	if _, err := ValidateComment(strings.Repeat("a", 64)); err != nil {
		t.Errorf("64-char comment rejected: %v", err)
	}
	bad := []string{
		strings.Repeat("a", 65),
		"it's",
		`say "hi"`,
		"line\nbreak",
		"tab\there",
		"back\\slash",
		"tick`cmd`",
	}
	for _, c := range bad {
		if _, err := ValidateComment(c); err == nil {
			t.Errorf("ValidateComment(%q) expected error", c)
		}
	}
}

func TestWouldBlockSSH(t *testing.T) {
	cases := []struct {
		action string
		proto  string
		port   string
		ssh    int
		want   bool
	}{
		{"deny", "tcp", "22", 22, true},
		{"deny", "tcp", "22", 2222, false},
		{"deny", "tcp", "2222", 2222, true},
		{"deny", "any", "22", 22, true},
		{"deny", "udp", "22", 22, false},
		{"deny", "tcp", "20:25", 22, true},
		{"deny", "tcp", "80,22", 22, true},
		{"deny", "tcp", "", 22, true},
		{"deny", "tcp", "80,443", 22, false},
		{"allow", "tcp", "22", 22, false},
		{"limit", "tcp", "22", 22, false},
		{"DENY", "TCP", "22", 22, true},
	}
	for _, tc := range cases {
		if got := wouldBlockSSH(tc.action, tc.proto, tc.port, tc.ssh); got != tc.want {
			t.Errorf("wouldBlockSSH(%q,%q,%q,%d) = %v, want %v", tc.action, tc.proto, tc.port, tc.ssh, got, tc.want)
		}
	}
}

func TestMatchRuleToPort(t *testing.T) {
	allow := FirewallRule{Action: "allow", Direction: "in", Protocol: "tcp", Port: "80", From: "any"}
	if !MatchRuleToPort(allow, "tcp", 80) {
		t.Error("expected allow tcp/80 to match")
	}
	if MatchRuleToPort(allow, "udp", 80) {
		t.Error("udp should not match tcp rule")
	}
	if MatchRuleToPort(allow, "tcp", 81) {
		t.Error("port 81 should not match 80")
	}
	anyProto := FirewallRule{Action: "allow", Protocol: "any", Port: "53"}
	if !MatchRuleToPort(anyProto, "udp", 53) || !MatchRuleToPort(anyProto, "tcp", 53) {
		t.Error("any protocol rule should match tcp and udp")
	}
	allPorts := FirewallRule{Action: "limit", Protocol: "tcp", Port: ""}
	if !MatchRuleToPort(allPorts, "tcp", 2222) {
		t.Error("empty port allow should cover all ports")
	}
	list := FirewallRule{Action: "allow", Protocol: "tcp", Port: "22,80,443"}
	if !MatchRuleToPort(list, "tcp", 443) || MatchRuleToPort(list, "tcp", 8080) {
		t.Error("comma list match failed")
	}
	rg := FirewallRule{Action: "allow", Protocol: "tcp", Port: "8000:8100"}
	if !MatchRuleToPort(rg, "tcp", 8000) || !MatchRuleToPort(rg, "tcp", 8050) || !MatchRuleToPort(rg, "tcp", 8100) || MatchRuleToPort(rg, "tcp", 8101) {
		t.Error("range match failed")
	}
	deny := FirewallRule{Action: "deny", Protocol: "tcp", Port: "80"}
	if MatchRuleToPort(deny, "tcp", 80) {
		t.Error("deny rule must not match as open")
	}
	out := FirewallRule{Action: "allow", Direction: "out", Protocol: "tcp", Port: "80"}
	if MatchRuleToPort(out, "tcp", 80) {
		t.Error("outbound rule must not match inbound port view")
	}
}

func TestFirewallTemplates(t *testing.T) {
	tpls := FirewallTemplates()
	want := map[string]FirewallTemplate{
		"http":         {Action: "allow", Proto: "tcp", Port: "80", NeedsFrom: false},
		"https":        {Action: "allow", Proto: "tcp", Port: "443", NeedsFrom: false},
		"ssh":          {Action: "allow", Proto: "tcp", Port: "22", NeedsFrom: false},
		"allow-ip-ssh": {Action: "allow", Proto: "tcp", Port: "22", NeedsFrom: true},
	}
	if len(tpls) != len(want) {
		t.Fatalf("got %d templates, want %d", len(tpls), len(want))
	}
	for _, tpl := range tpls {
		w, ok := want[tpl.ID]
		if !ok {
			t.Errorf("unexpected template id %q", tpl.ID)
			continue
		}
		if tpl.Action != w.Action || tpl.Proto != w.Proto || tpl.Port != w.Port || tpl.NeedsFrom != w.NeedsFrom {
			t.Errorf("template %q = %+v, want %+v", tpl.ID, tpl, w)
		}
		if tpl.Name == "" || tpl.Description == "" {
			t.Errorf("template %q missing name/description", tpl.ID)
		}
	}
	if _, ok := firewallTemplateByID("HTTP"); !ok {
		t.Error("template lookup should be case-insensitive")
	}
	if _, ok := firewallTemplateByID("nope"); ok {
		t.Error("unknown template should not resolve")
	}
}

func TestSSHDPortParse(t *testing.T) {
	cases := []struct {
		text string
		want int
	}{
		{"# comment\nPort 2222\nPermitRootLogin yes\n", 2222},
		{"port 2200\nPort 22\n", 2200},
		{"Port=2022\n", 2022},
		{"PermitRootLogin yes\n", 0},
		{"Match User foo\n  Port 2222\n", 0},
		{"Port 99999\n", 0},
	}
	for _, tc := range cases {
		if got := parseSSHDPortText(tc.text); got != tc.want {
			t.Errorf("parseSSHDPortText(%q) = %d, want %d", tc.text, got, tc.want)
		}
	}
}

/* ------------------------------ ufw parsers ------------------------------ */

const sampleUFWVerbose = `Status: active
Logging: on (low)
Default: deny (incoming), allow (outgoing), disabled (routed)
New profiles: skip

To                         Action      From
--                         ------      ----
22/tcp                     ALLOW IN    Anywhere
80,443/tcp (Nginx Full)    ALLOW IN    Anywhere
8080/tcp                   DENY IN     10.0.0.0/8
8000:8010/udp              LIMIT IN    Anywhere
22/tcp (v6)                ALLOW IN    Anywhere (v6)
9000/tcp                   ALLOW OUT   192.168.1.5
`

func TestParseUFWStatusVerbose(t *testing.T) {
	st := ParseUFWStatusVerbose(sampleUFWVerbose)
	if st.Status != "active" || !st.Active {
		t.Errorf("status = %q active=%v, want active", st.Status, st.Active)
	}
	if st.DefaultIncoming != "deny" || st.DefaultOutgoing != "allow" {
		t.Errorf("defaults = %q/%q, want deny/allow", st.DefaultIncoming, st.DefaultOutgoing)
	}
	if len(st.Rules) != 6 {
		t.Fatalf("got %d rules, want 6: %+v", len(st.Rules), st.Rules)
	}
	r0 := st.Rules[0]
	if r0.Action != "allow" || r0.Direction != "in" || r0.Protocol != "tcp" || r0.Port != "22" || r0.From != "any" {
		t.Errorf("rule0 = %+v", r0)
	}
	r1 := st.Rules[1]
	if r1.Port != "80,443" || r1.Protocol != "tcp" || r1.From != "any" {
		t.Errorf("rule1 = %+v", r1)
	}
	r2 := st.Rules[2]
	if r2.Action != "deny" || r2.From != "10.0.0.0/8" || r2.Port != "8080" {
		t.Errorf("rule2 = %+v", r2)
	}
	r3 := st.Rules[3]
	if r3.Action != "limit" || r3.Protocol != "udp" || r3.Port != "8000:8010" {
		t.Errorf("rule3 = %+v", r3)
	}
	r4 := st.Rules[4]
	if !r4.V6 || r4.From != "any" || r4.Port != "22" || r4.Protocol != "tcp" {
		t.Errorf("rule4 = %+v", r4)
	}
	r5 := st.Rules[5]
	if r5.Direction != "out" || r5.From != "192.168.1.5" || r5.Action != "allow" {
		t.Errorf("rule5 = %+v", r5)
	}
}

func TestParseUFWStatusInactive(t *testing.T) {
	st := ParseUFWStatusVerbose("Status: inactive\n")
	if st.Active || st.Status != "inactive" || len(st.Rules) != 0 {
		t.Errorf("inactive parse = %+v", st)
	}
}

const sampleUFWNumbered = `Status: active

     To                         Action      From
     --                         ------      ----
[ 1] 22/tcp                     ALLOW IN    Anywhere
[ 2] 80/tcp                     ALLOW IN    Anywhere                   # web
[ 3] 3306/tcp                   DENY IN     10.0.0.0/8                 # db only lan
[ 4] 22/tcp (v6)                ALLOW IN    Anywhere (v6)
`

func TestParseUFWRulesNumbered(t *testing.T) {
	rules := ParseUFWRulesNumbered(sampleUFWNumbered)
	if len(rules) != 4 {
		t.Fatalf("got %d rules, want 4: %+v", len(rules), rules)
	}
	if rules[0].Number != 1 || rules[0].Port != "22" || rules[0].Protocol != "tcp" || rules[0].Action != "allow" {
		t.Errorf("rule[0] = %+v", rules[0])
	}
	if rules[1].Number != 2 || rules[1].Comment != "web" {
		t.Errorf("rule[1] = %+v", rules[1])
	}
	if rules[2].Number != 3 || rules[2].Action != "deny" || rules[2].From != "10.0.0.0/8" || rules[2].Comment != "db only lan" {
		t.Errorf("rule[2] = %+v", rules[2])
	}
	if rules[3].Number != 4 || !rules[3].V6 || rules[3].From != "any" {
		t.Errorf("rule[3] = %+v", rules[3])
	}
}

func TestParseUFWShowAdded(t *testing.T) {
	text := `Added user rules (see 'ufw status' for running firewall):
ufw allow 22/tcp
ufw allow 80,443/tcp comment 'web'
ufw deny from 203.0.113.9 to any comment 'nebula-shield'
ufw limit 22/tcp
ufw allow from 10.0.0.0/8 to any port 3306 proto tcp comment 'db'
ufw allow in on eth0 to any port 8080 proto tcp
ufw allow out 53/udp
ufw reject 25/tcp
not a rule line
`
	rules := ParseUFWShowAdded(text)
	if len(rules) != 8 {
		t.Fatalf("got %d rules, want 8: %+v", len(rules), rules)
	}
	if rules[0].Action != "allow" || rules[0].Protocol != "tcp" || rules[0].Port != "22" || rules[0].From != "any" {
		t.Errorf("rule0 = %+v", rules[0])
	}
	if rules[1].Port != "80,443" || rules[1].Comment != "web" {
		t.Errorf("rule1 = %+v", rules[1])
	}
	if rules[2].Action != "deny" || rules[2].From != "203.0.113.9" || rules[2].Port != "" || rules[2].Comment != "nebula-shield" {
		t.Errorf("rule2 = %+v", rules[2])
	}
	if rules[3].Action != "limit" || rules[3].Port != "22" {
		t.Errorf("rule3 = %+v", rules[3])
	}
	if rules[4].From != "10.0.0.0/8" || rules[4].Port != "3306" || rules[4].Protocol != "tcp" || rules[4].Comment != "db" {
		t.Errorf("rule4 = %+v", rules[4])
	}
	if rules[5].Port != "8080" || rules[5].Direction != "in" {
		t.Errorf("rule5 = %+v", rules[5])
	}
	if rules[6].Direction != "out" || rules[6].Protocol != "udp" || rules[6].Port != "53" {
		t.Errorf("rule6 = %+v", rules[6])
	}
	if rules[7].Action != "reject" || rules[7].Port != "25" {
		t.Errorf("rule7 = %+v", rules[7])
	}
}

func TestFWUfwAddArgsListExpandsSourcePortList(t *testing.T) {
	n := normalizedRule{Action: "allow", Protocol: "tcp", Port: "80,443", From: "10.0.0.0/8"}
	lists := fwUfwAddArgsList(n)
	if len(lists) != 2 {
		t.Fatalf("expected 2 ufw invocations, got %v", lists)
	}
	if strings.Join(lists[0], " ") != "allow from 10.0.0.0/8 to any port 80 proto tcp" {
		t.Errorf("lists[0] = %v", lists[0])
	}
	if strings.Join(lists[1], " ") != "allow from 10.0.0.0/8 to any port 443 proto tcp" {
		t.Errorf("lists[1] = %v", lists[1])
	}
	// From any keeps the compact single-invocation form.
	if l := fwUfwAddArgsList(normalizedRule{Action: "allow", Protocol: "tcp", Port: "80,443", From: "any"}); len(l) != 1 {
		t.Errorf("from any should not expand: %v", l)
	}
}

func TestFWUfwAddArgs(t *testing.T) {
	cases := []struct {
		n    normalizedRule
		want []string
	}{
		{normalizedRule{Action: "allow", Protocol: "tcp", Port: "8080", From: "any"}, []string{"allow", "8080/tcp"}},
		{normalizedRule{Action: "deny", Protocol: "udp", Port: "53", From: "any", Comment: "dns"}, []string{"deny", "53/udp", "comment", "dns"}},
		{normalizedRule{Action: "allow", Protocol: "tcp", Port: "22", From: "10.0.0.0/8"}, []string{"allow", "from", "10.0.0.0/8", "to", "any", "port", "22", "proto", "tcp"}},
		{normalizedRule{Action: "allow", Protocol: "any", Port: "80,443", From: "any"}, []string{"allow", "80,443"}},
		{normalizedRule{Action: "deny", Protocol: "any", Port: "", From: "1.2.3.4"}, []string{"deny", "from", "1.2.3.4"}},
		{normalizedRule{Action: "limit", Protocol: "tcp", Port: "22", From: "any"}, []string{"limit", "22/tcp"}},
	}
	for _, tc := range cases {
		got := fwUfwAddArgs(tc.n)
		if strings.Join(got, "|") != strings.Join(tc.want, "|") {
			t.Errorf("fwUfwAddArgs(%+v) = %v, want %v", tc.n, got, tc.want)
		}
	}
}

func TestFWFirewalldAddOps(t *testing.T) {
	n := normalizedRule{Action: "allow", Protocol: "tcp", Port: "8080", From: "any"}
	ops := fwFirewalldAddOps(n)
	if len(ops) != 1 || ops[0] != "--add-port=8080/tcp" {
		t.Errorf("allow port ops = %v", ops)
	}
	n = normalizedRule{Action: "allow", Protocol: "tcp", Port: "9000:9010", From: "10.0.0.0/8"}
	ops = fwFirewalldAddOps(n)
	if len(ops) != 1 || !strings.Contains(ops[0], `source address="10.0.0.0/8"`) || !strings.Contains(ops[0], `port port="9000-9010"`) || !strings.HasSuffix(ops[0], "accept") {
		t.Errorf("rich allow ops = %v", ops)
	}
	n = normalizedRule{Action: "deny", Protocol: "any", Port: "", From: "203.0.113.9"}
	ops = fwFirewalldAddOps(n)
	if len(ops) != 1 || !strings.Contains(ops[0], `source address="203.0.113.9"`) || !strings.HasSuffix(ops[0], "drop") {
		t.Errorf("deny source ops = %v", ops)
	}
	n = normalizedRule{Action: "allow", Protocol: "any", Port: "53", From: "any"}
	ops = fwFirewalldAddOps(n)
	if len(ops) != 2 {
		t.Errorf("any proto port should expand to tcp+udp, got %v", ops)
	}
	// deny from any must use rich drop rules, never --add-port.
	n = normalizedRule{Action: "deny", Protocol: "tcp", Port: "22", From: "any"}
	ops = fwFirewalldAddOps(n)
	if len(ops) != 2 {
		t.Fatalf("deny port from any ops = %v", ops)
	}
	for _, op := range ops {
		if !strings.Contains(op, "drop") || strings.HasPrefix(op, "--add-port") {
			t.Errorf("deny op should be a rich drop rule: %s", op)
		}
	}
}

/* ------------------------------ firewalld / nft / iptables ------------------------------ */

const sampleFirewallCmdList = `public (active)
  target: default
  icmp-block-inversion: no
  interfaces: eth0 eth1
  sources:
  services: ssh dhcpv6-client
  ports: 80/tcp 443/tcp 8080/udp 9000-9010/tcp
  protocols:
  masquerade: no
  forward-ports:
  source-ports:
  icmp-blocks:
  rich rules:
	rule family="ipv4" source address="10.0.0.0/8" port port="22" protocol="tcp" accept
	rule family="ipv4" source address="192.168.1.50" accept
	rule family="ipv4" source address="203.0.113.9" drop
`

func TestParseFirewallCmdList(t *testing.T) {
	list := ParseFirewallCmdList(sampleFirewallCmdList)
	if list.Zone != "public" || !list.Active {
		t.Errorf("zone/active = %q/%v", list.Zone, list.Active)
	}
	if list.Target != "default" {
		t.Errorf("target = %q", list.Target)
	}
	if len(list.Interfaces) != 2 || list.Interfaces[0] != "eth0" {
		t.Errorf("interfaces = %v", list.Interfaces)
	}
	if len(list.Ports) != 4 {
		t.Fatalf("ports = %+v", list.Ports)
	}
	if list.Ports[0] != (FwdPort{Port: "80", Proto: "tcp"}) {
		t.Errorf("port0 = %+v", list.Ports[0])
	}
	if list.Ports[2] != (FwdPort{Port: "8080", Proto: "udp"}) {
		t.Errorf("port2 = %+v", list.Ports[2])
	}
	if list.Ports[3].Port != "9000:9010" {
		t.Errorf("port3 = %+v", list.Ports[3])
	}
	if len(list.RichRules) != 3 {
		t.Fatalf("rich rules = %d: %v", len(list.RichRules), list.RichRules)
	}
	rules := fwRulesFromFirewallCmd(list)
	// 4 ports + ssh service + 3 rich rules
	if len(rules) < 7 {
		t.Fatalf("converted rules = %d: %+v", len(rules), rules)
	}
	var foundSSHFrom bool
	var foundDrop bool
	for _, r := range rules {
		if r.Source != "firewalld" {
			t.Errorf("rule source = %q", r.Source)
		}
		if r.Action == "allow" && r.Port == "22" && r.From == "10.0.0.0/8" {
			foundSSHFrom = true
		}
		if r.Action == "deny" && r.From == "203.0.113.9" && r.Port == "" {
			foundDrop = true
		}
	}
	if !foundSSHFrom {
		t.Error("rich SSH rule not converted")
	}
	if !foundDrop {
		t.Error("rich drop rule not converted")
	}
}

func TestParseNftRuleset(t *testing.T) {
	text := `table inet filter {
	chain input {
		type filter hook input priority filter; policy drop;
		ct state established,related accept
		tcp dport 22 accept
		tcp dport { 80, 443 } accept
		udp dport 53 accept
		tcp dport 3306 drop
		iif "lo" accept
	}
}
`
	rs := ParseNftRuleset(text)
	if rs.Chains != 1 {
		t.Errorf("chains = %d, want 1", rs.Chains)
	}
	if rs.RulesCount != 6 {
		t.Errorf("rulesCount = %d, want 6", rs.RulesCount)
	}
	got := map[string]bool{}
	for _, p := range rs.Ports {
		got[p.Proto+"/"+p.Port] = true
	}
	for _, want := range []string{"tcp/22", "tcp/80", "tcp/443", "udp/53"} {
		if !got[want] {
			t.Errorf("missing allowed port %s in %+v", want, rs.Ports)
		}
	}
	if got["tcp/3306"] {
		t.Error("dropped port 3306 must not be listed as allowed")
	}
}

func TestParseIptablesSave(t *testing.T) {
	text := `# Generated by iptables-save
*filter
:INPUT DROP [0:0]
:FORWARD DROP [0:0]
:OUTPUT ACCEPT [0:0]
-A INPUT -i lo -j ACCEPT
-A INPUT -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
-A INPUT -p tcp -m tcp --dport 22 -j ACCEPT
-A INPUT -p tcp -m multiport --dports 80,443 -j ACCEPT
-A INPUT -p tcp -m tcp --dport 3306 -j DROP
-A INPUT -p udp -m udp --dport 53 -j ACCEPT
-A INPUT -p tcp --dport 9000:9010 -j ACCEPT
COMMIT
`
	rs := ParseIptablesSave(text)
	if rs.RulesCount != 7 {
		t.Errorf("rulesCount = %d, want 7", rs.RulesCount)
	}
	got := map[string]bool{}
	for _, p := range rs.Ports {
		got[p.Proto+"/"+p.Port] = true
	}
	for _, want := range []string{"tcp/22", "tcp/80", "tcp/443", "udp/53", "tcp/9000:9010"} {
		if !got[want] {
			t.Errorf("missing allowed port %s in %+v", want, rs.Ports)
		}
	}
	if got["tcp/3306"] {
		t.Error("dropped port 3306 must not be listed as allowed")
	}
}

/* ------------------------------ ss / ports ------------------------------ */

const sampleSS = `Netid State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process
tcp   LISTEN 0      128          0.0.0.0:22         0.0.0.0:*    users:(("sshd",pid=1234,fd=3))
tcp   LISTEN 0      511             [::]:80            [::]:*    users:(("nginx",pid=999,fd=6),("nginx",pid=1000,fd=7))
tcp   LISTEN 0      4096             *:8080             *:*    users:(("docker-proxy",pid=4242,fd=4))
udp   UNCONN 0      0        127.0.0.53%lo:53         0.0.0.0:*    users:(("systemd-resolve",pid=555,fd=13))
tcp   LISTEN 0      128           127.0.0.1:6379      0.0.0.0:*
`

func TestParseSSListen(t *testing.T) {
	entries := ParseSSListen(sampleSS)
	if len(entries) != 5 {
		t.Fatalf("got %d entries, want 5: %+v", len(entries), entries)
	}
	e := entries[0]
	if e.Proto != "tcp" || e.Addr != "0.0.0.0" || e.Port != 22 || e.Process != "sshd" || e.PID != 1234 || !e.Wildcard {
		t.Errorf("entry0 = %+v", e)
	}
	e = entries[1]
	if e.Addr != "::" || e.Port != 80 || e.Process != "nginx" || e.PID != 999 || !e.Wildcard {
		t.Errorf("entry1 = %+v", e)
	}
	e = entries[2]
	if e.Addr != "*" || e.Port != 8080 || e.Process != "docker-proxy" || e.PID != 4242 {
		t.Errorf("entry2 = %+v", e)
	}
	e = entries[3]
	if e.Proto != "udp" || e.Addr != "127.0.0.53" || e.Port != 53 || e.Process != "systemd-resolve" || e.Wildcard {
		t.Errorf("entry3 = %+v", e)
	}
	e = entries[4]
	if e.Addr != "127.0.0.1" || e.Port != 6379 || e.Process != "" || e.Wildcard {
		t.Errorf("entry4 = %+v", e)
	}
}

func TestParseSSListenNoNetid(t *testing.T) {
	text := `State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
LISTEN 0      128          0.0.0.0:22       0.0.0.0:*         users:(("sshd",pid=10,fd=3))
LISTEN 0      511             [::]:443         [::]:*         users:(("nginx",pid=11,fd=6))
`
	entries := ParseSSListen(text)
	if len(entries) != 2 {
		t.Fatalf("got %d entries, want 2: %+v", len(entries), entries)
	}
	if entries[0].Proto != "tcp" || entries[0].Port != 22 {
		t.Errorf("entry0 = %+v", entries[0])
	}
	if entries[1].Proto != "tcp" || entries[1].Port != 443 || entries[1].Addr != "::" {
		t.Errorf("entry1 = %+v", entries[1])
	}
}

func TestFWPortRisk(t *testing.T) {
	for _, p := range []int{2375, 6379, 3306, 5432, 27017, 9200, 11211, 21, 23, 3389, 5900} {
		if got := fwPortRisk(p); got != "high" {
			t.Errorf("fwPortRisk(%d) = %q, want high", p, got)
		}
	}
	for _, p := range []int{8080, 8443, 1433, 5000} {
		if got := fwPortRisk(p); got != "medium" {
			t.Errorf("fwPortRisk(%d) = %q, want medium", p, got)
		}
	}
	for _, p := range []int{22, 80, 443, 12345} {
		if got := fwPortRisk(p); got != "low" {
			t.Errorf("fwPortRisk(%d) = %q, want low", p, got)
		}
	}
}

func TestFWPortsFromRules(t *testing.T) {
	rules := []FirewallRule{
		{Action: "allow", Direction: "in", Protocol: "tcp", Port: "80,443", From: "any"},
		{Action: "deny", Direction: "in", Protocol: "tcp", Port: "3306", From: "any"},
		{Action: "allow", Direction: "in", Protocol: "any", Port: "53", From: "any"},
		{Action: "allow", Direction: "in", Protocol: "udp", Port: "67", From: "any"},
		{Action: "allow", Direction: "out", Protocol: "tcp", Port: "9000", From: "any"},
	}
	ports := fwPortsFromRules(rules)
	got := map[string]string{}
	for _, p := range ports {
		got[p.Proto+"/"+p.Port] = p.State
	}
	if got["tcp/80"] != "open" || got["tcp/443"] != "open" || got["tcp/3306"] != "closed" || got["udp/53"] != "open" || got["tcp/53"] != "open" || got["tcp/9000"] != "" || got["udp/67"] != "open" {
		t.Errorf("ports = %v", got)
	}
	if !fwHasDHCP(ports) {
		t.Error("DHCP not detected")
	}
}

func TestFWSSHAllowed(t *testing.T) {
	rules := []FirewallRule{
		{Action: "allow", Direction: "in", Protocol: "tcp", Port: "2222", From: "any"},
		{Action: "allow", Direction: "in", Protocol: "tcp", Port: "22", From: "10.0.0.0/8"},
	}
	if fwSSHAllowed(rules, 22, false) {
		t.Error("restricted from-range allow must not count as SSH open to everyone")
	}
	if !fwSSHAllowed(rules, 2222, false) {
		t.Error("explicit allow 2222 should count")
	}
	if !fwSSHAllowed(rules, 22, true) {
		t.Error("default allow should count")
	}
}

func TestFWPortMismatchView(t *testing.T) {
	// Simulate the merge logic used by GetPortsView without an App.
	listening := []FirewallListeningPort{
		{Proto: "tcp", Addr: "0.0.0.0", Port: 22, Process: "sshd", Wildcard: true},
		{Proto: "tcp", Addr: "0.0.0.0", Port: 6379, Process: "redis", Wildcard: true},
	}
	rules := []FirewallRule{
		{Action: "allow", Direction: "in", Protocol: "tcp", Port: "22", From: "any"},
		{Action: "allow", Direction: "in", Protocol: "tcp", Port: "3306", From: "any"},
	}
	if !fwHasAllowRule(rules, "tcp", 22) {
		t.Error("22 should be open")
	}
	if fwHasAllowRule(rules, "tcp", 6379) {
		t.Error("6379 should not be open")
	}
	if !fwPortListening(listening, "tcp", 22) || fwPortListening(listening, "tcp", 3306) {
		t.Error("listening lookup mismatch")
	}
}

/* ------------------------------ ufw log ------------------------------ */

const sampleUFWLog = `2024-01-15T10:23:45.123456+08:00 web1 kernel: [12345.678901] [UFW BLOCK] IN=eth0 OUT= MAC=00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd SRC=45.33.32.156 DST=10.0.0.5 LEN=60 TOS=0x00 PREC=0x00 TTL=54 ID=0 DF PROTO=TCP SPT=51234 DPT=22 WINDOW=64240 RES=0x00 SYN URGP=0
Jan 15 10:23:46 web1 kernel: [12345.688901] [UFW BLOCK] IN=eth0 OUT= SRC=45.33.32.156 DST=10.0.0.5 PROTO=TCP SPT=51235 DPT=23
2024-01-15T10:23:47Z web1 kernel: [12345.700000] UFW BLOCK IN=eth0 OUT= SRC=2001:db8::7 DST=2001:db8::1 PROTO=TCP SPT=40000 DPT=443
2024-01-15T10:23:48Z web1 kernel: [UFW ALLOW] IN=eth0 SRC=1.2.3.4 DST=10.0.0.5 PROTO=TCP SPT=1 DPT=22
garbage line without marker SRC=9.9.9.9 DPT=80
`

func TestParseUFWLog(t *testing.T) {
	entries := ParseUFWLog(sampleUFWLog)
	if len(entries) != 3 {
		t.Fatalf("got %d entries, want 3: %+v", len(entries), entries)
	}
	e := entries[0]
	if e.SrcIP != "45.33.32.156" || e.DstIP != "10.0.0.5" || e.Proto != "tcp" || e.DstPort != 22 || e.SrcPort != 51234 || e.In != "eth0" {
		t.Errorf("entry0 = %+v", e)
	}
	if !strings.HasPrefix(e.Time, "2024-01-15T02:23:45") {
		t.Errorf("entry0 time = %q, want UTC 2024-01-15T02:23:45...", e.Time)
	}
	if e.Ts.IsZero() {
		t.Error("entry0 Ts should be parsed")
	}
	e = entries[1]
	if e.SrcIP != "45.33.32.156" || e.DstPort != 23 || e.Time == "" {
		t.Errorf("entry1 = %+v", e)
	}
	e = entries[2]
	if e.SrcIP != "2001:db8::7" || e.DstPort != 443 {
		t.Errorf("entry2 = %+v", e)
	}
}

/* ------------------------------ nginx access log ------------------------------ */

func TestParseNginxAccessLog(t *testing.T) {
	text := `127.0.0.1 - - [10/Oct/2023:13:55:36 +0000] "GET /index.html HTTP/1.1" 200 2326 "-" "curl/8.0"
203.0.113.7 - - [10/Oct/2023:13:55:37 +0000] "GET /.git/config?x=1 HTTP/1.1" 404 153 "-" "Mozilla/5.0"
203.0.113.7 - - [10/Oct/2023:13:55:38 +0000] "POST /login HTTP/2.0" 302 0 "-" "-"
203.0.113.7 - - [10/Oct/2023:13:55:39 +0000] "-" 400 0 "-" "-"
2001:db8::5 - - [10/10/2023:13:55:40 +0800] "HEAD /wp-admin/install.php HTTP/1.1" 404 10 "-" "-"
not a log line
`
	entries := ParseNginxAccessLog(text)
	if len(entries) != 5 {
		t.Fatalf("got %d entries, want 5: %+v", len(entries), entries)
	}
	e := entries[0]
	if e.IP != "127.0.0.1" || e.Method != "GET" || e.Path != "/index.html" || e.Status != 200 {
		t.Errorf("entry0 = %+v", e)
	}
	if e.Time != "2023-10-10T13:55:36Z" {
		t.Errorf("entry0 time = %q", e.Time)
	}
	e = entries[1]
	if e.IP != "203.0.113.7" || e.Method != "GET" || e.Path != "/.git/config" || e.Status != 404 {
		t.Errorf("entry1 = %+v (query string should be stripped)", e)
	}
	e = entries[2]
	if e.Method != "POST" || e.Path != "/login" || e.Status != 302 {
		t.Errorf("entry2 = %+v", e)
	}
	e = entries[3]
	if e.Path != "" || e.Status != 400 {
		t.Errorf("entry3 = %+v", e)
	}
	e = entries[4]
	if e.IP != "2001:db8::5" || e.Method != "HEAD" || e.Path != "/wp-admin/install.php" {
		t.Errorf("entry4 = %+v", e)
	}
}
