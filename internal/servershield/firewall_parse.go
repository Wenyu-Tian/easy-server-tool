package servershield

import (
	"fmt"
	"net"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

/*
 * Pure parsers for host firewall output and related logs.
 * Everything in this file is free of host side effects so it can be unit
 * tested without a running App or FakeRunner.
 */

// PortRange is an inclusive port range parsed from a rule port spec.
type PortRange struct {
	Start int
	End   int
}

// ParsePortSpec validates a rule port specification: a single port 1-65535,
// a range "a:b" (a < b), or a comma separated list of at most 20 items.
// An empty spec means "all ports" and yields no ranges.
func ParsePortSpec(spec string) ([]PortRange, error) {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return nil, nil
	}
	parts := strings.Split(spec, ",")
	if len(parts) > 20 {
		return nil, fmt.Errorf("端口列表最多 20 项")
	}
	out := make([]PortRange, 0, len(parts))
	for _, raw := range parts {
		part := strings.TrimSpace(raw)
		if part == "" {
			return nil, fmt.Errorf("端口格式无效：%q", spec)
		}
		if strings.Contains(part, ":") {
			bounds := strings.Split(part, ":")
			if len(bounds) != 2 {
				return nil, fmt.Errorf("端口范围格式无效：%s", part)
			}
			a, err1 := parsePortNumber(bounds[0])
			b, err2 := parsePortNumber(bounds[1])
			if err1 != nil || err2 != nil || a >= b {
				return nil, fmt.Errorf("端口范围无效：%s（需满足 a<b）", part)
			}
			out = append(out, PortRange{Start: a, End: b})
			continue
		}
		p, err := parsePortNumber(part)
		if err != nil {
			return nil, fmt.Errorf("端口格式无效：%s", part)
		}
		out = append(out, PortRange{Start: p, End: p})
	}
	return out, nil
}

func parsePortNumber(s string) (int, error) {
	s = strings.TrimSpace(s)
	if s == "" || len(s) > 5 {
		return 0, fmt.Errorf("invalid port")
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return 0, fmt.Errorf("invalid port")
		}
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < 1 || n > 65535 {
		return 0, fmt.Errorf("invalid port")
	}
	return n, nil
}

// ValidateFromSpec validates the "from" field of a firewall rule. It accepts
// "", "any", a literal IP or a CIDR. It returns the normalized value ("any"
// when unrestricted) and whether the input covered everything.
func ValidateFromSpec(from string) (string, bool, error) {
	f := strings.TrimSpace(from)
	if f == "" || strings.EqualFold(f, "any") {
		return "any", true, nil
	}
	if strings.Contains(f, "/") {
		ip, ipnet, err := net.ParseCIDR(f)
		if err != nil {
			return "", false, fmt.Errorf("来源地址或 CIDR 格式无效：%s", f)
		}
		ones, bits := ipnet.Mask.Size()
		if ones == 0 && bits > 0 {
			return "any", true, nil
		}
		_ = ip
		return ipnet.String(), false, nil
	}
	ip := net.ParseIP(f)
	if ip == nil {
		return "", false, fmt.Errorf("来源地址或 CIDR 格式无效：%s", f)
	}
	return ip.String(), false, nil
}

// ValidateComment checks a rule comment: at most 64 characters and no quotes
// or control characters.
func ValidateComment(comment string) (string, error) {
	c := strings.TrimSpace(comment)
	if len([]rune(c)) > 64 {
		return "", fmt.Errorf("备注不能超过 64 个字符")
	}
	for _, r := range c {
		if r < 0x20 || r == 0x7f {
			return "", fmt.Errorf("备注不能包含控制字符")
		}
		switch r {
		case '\'', '"', '`', '\\':
			return "", fmt.Errorf("备注不能包含引号或反斜杠")
		}
	}
	return c, nil
}

// fromCoversAll reports whether a normalized from value applies to everyone.
func fromCoversAll(from string) bool {
	f := strings.TrimSpace(from)
	if f == "" || strings.EqualFold(f, "any") {
		return true
	}
	if strings.Contains(f, "/") {
		_, ipnet, err := net.ParseCIDR(f)
		if err != nil {
			return false
		}
		ones, bits := ipnet.Mask.Size()
		return bits > 0 && ones == 0
	}
	return false
}

// wouldBlockSSH reports whether a deny rule with the given protocol/port spec
// would cut off the current SSH port. The from restriction is considered by
// the caller (a rule limited to a single source IP does not lock everyone out).
func wouldBlockSSH(action, proto, port string, sshPort int) bool {
	if !strings.EqualFold(strings.TrimSpace(action), "deny") {
		return false
	}
	p := strings.ToLower(strings.TrimSpace(proto))
	if p != "" && p != "any" && p != "tcp" {
		return false
	}
	spec := strings.TrimSpace(port)
	if spec == "" {
		return true
	}
	ranges, err := ParsePortSpec(spec)
	if err != nil {
		return false
	}
	for _, r := range ranges {
		if sshPort >= r.Start && sshPort <= r.End {
			return true
		}
	}
	return false
}

// MatchRuleToPort reports whether an inbound allow/limit rule covers the given
// protocol and port. The source restriction is not considered here; callers
// that need "open to everyone" additionally check fromCoversAll(rule.From).
func MatchRuleToPort(rule FirewallRule, proto string, port int) bool {
	act := strings.ToLower(strings.TrimSpace(rule.Action))
	if act != "allow" && act != "limit" {
		return false
	}
	dir := strings.ToLower(strings.TrimSpace(rule.Direction))
	if dir != "" && dir != "in" {
		return false
	}
	return fwRuleCoversPort(rule.Protocol, rule.Port, proto, port)
}

// fwRuleCoversPort matches a protocol/port spec independent of the action.
func fwRuleCoversPort(ruleProto, rulePort, proto string, port int) bool {
	rp := strings.ToLower(strings.TrimSpace(ruleProto))
	pp := strings.ToLower(strings.TrimSpace(proto))
	if rp != "" && rp != "any" && pp != "" && pp != "any" && rp != pp {
		return false
	}
	spec := strings.TrimSpace(rulePort)
	if spec == "" {
		return true
	}
	ranges, err := ParsePortSpec(spec)
	if err != nil {
		return false
	}
	for _, r := range ranges {
		if port >= r.Start && port <= r.End {
			return true
		}
	}
	return false
}

/* ------------------------------ ufw ------------------------------ */

// UFWRule is one normalized rule from `ufw status verbose` or
// `ufw status numbered`.
type UFWRule struct {
	Number    int    `json:"number,omitempty"`
	Action    string `json:"action"` // allow|deny|limit|reject
	Direction string `json:"direction"`
	Protocol  string `json:"protocol"` // tcp|udp|any
	Port      string `json:"port"`
	From      string `json:"from"`
	To        string `json:"to"`
	Comment   string `json:"comment,omitempty"`
	Raw       string `json:"raw"`
	V6        bool   `json:"v6,omitempty"`
}

// UFWStatus is the parsed output of `ufw status verbose`.
type UFWStatus struct {
	Status          string    `json:"status"`
	Active          bool      `json:"active"`
	Logging         string    `json:"logging"`
	DefaultIncoming string    `json:"defaultIncoming"`
	DefaultOutgoing string    `json:"defaultOutgoing"`
	Routed          string    `json:"routed"`
	Rules           []UFWRule `json:"rules"`
}

var (
	ufwStatusRe      = regexp.MustCompile(`(?i)^\s*Status:\s*(\S+)`)
	ufwLoggingRe     = regexp.MustCompile(`(?i)^\s*Logging:\s*(.+?)\s*$`)
	ufwDefaultRe     = regexp.MustCompile(`(?i)^\s*Default:\s*(.+?)\s*$`)
	ufwDefaultInRe   = regexp.MustCompile(`(?i)(\w+)\s*\(incoming\)`)
	ufwDefaultOutRe  = regexp.MustCompile(`(?i)(\w+)\s*\(outgoing\)`)
	ufwDefaultRtRe   = regexp.MustCompile(`(?i)(\w+)\s*\(routed\)`)
	ufwNumberedRe    = regexp.MustCompile(`^\s*\[\s*(\d+)\]\s*(.*)$`)
	ufwRuleLineRe    = regexp.MustCompile(`^\s*(.+?)\s+(ALLOW|DENY|REJECT|LIMIT)(?:\s+(IN|OUT|FWD))?\s+(.+?)\s*$`)
	ufwHeaderLineRe  = regexp.MustCompile(`^\s*--+\s+--+\s+--+\s*$`)
	ufwActionOrder   = map[string]int{"allow": 0, "deny": 1, "limit": 2, "reject": 3}
	ufwFromIfSuffix  = regexp.MustCompile(`(?i)\s+on\s+\S+\s*$`)
	ufwParenthetical = regexp.MustCompile(`\s*\(([^)]*)\)\s*$`)
)

// ParseUFWStatusVerbose parses output of `ufw status verbose` (or plain
// `ufw status`). Rule ordering follows the command output.
func ParseUFWStatusVerbose(text string) UFWStatus {
	st := UFWStatus{Rules: make([]UFWRule, 0)}
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	inRules := false
	for _, raw := range lines {
		line := strings.TrimRight(raw, " \t")
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if m := ufwStatusRe.FindStringSubmatch(trimmed); m != nil && !inRules {
			st.Status = strings.ToLower(m[1])
			st.Active = st.Status == "active"
			continue
		}
		if m := ufwLoggingRe.FindStringSubmatch(trimmed); m != nil && !inRules {
			st.Logging = m[1]
			continue
		}
		if m := ufwDefaultRe.FindStringSubmatch(trimmed); m != nil && !inRules {
			def := m[1]
			if mm := ufwDefaultInRe.FindStringSubmatch(def); mm != nil {
				st.DefaultIncoming = strings.ToLower(mm[1])
			}
			if mm := ufwDefaultOutRe.FindStringSubmatch(def); mm != nil {
				st.DefaultOutgoing = strings.ToLower(mm[1])
			}
			if mm := ufwDefaultRtRe.FindStringSubmatch(def); mm != nil {
				st.Routed = strings.ToLower(mm[1])
			}
			continue
		}
		if ufwHeaderLineRe.MatchString(trimmed) {
			inRules = true
			continue
		}
		if strings.HasPrefix(trimmed, "--") {
			inRules = true
			continue
		}
		if m := ufwNumberedRe.FindStringSubmatch(line); m != nil {
			inRules = true
			num, _ := strconv.Atoi(m[1])
			if rule, ok := parseUFWRuleBody(m[2], num); ok {
				st.Rules = append(st.Rules, rule)
			}
			continue
		}
		if !inRules {
			// `ufw status verbose` without a rule body yet: accept lines that
			// clearly look like rules as a fallback.
			if _, ok := parseUFWRuleBody(line, 0); !ok {
				continue
			}
		}
		if rule, ok := parseUFWRuleBody(line, 0); ok {
			inRules = true
			st.Rules = append(st.Rules, rule)
		}
	}
	return st
}

// ParseUFWRulesNumbered parses output of `ufw status numbered`.
func ParseUFWRulesNumbered(text string) []UFWRule {
	out := make([]UFWRule, 0)
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimRight(raw, " \t")
		m := ufwNumberedRe.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		num, _ := strconv.Atoi(m[1])
		if rule, ok := parseUFWRuleBody(m[2], num); ok {
			out = append(out, rule)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Number < out[j].Number })
	return out
}

func parseUFWRuleBody(body string, number int) (UFWRule, bool) {
	raw := strings.TrimSpace(body)
	if raw == "" {
		return UFWRule{}, false
	}
	comment := ""
	if idx := strings.Index(raw, "#"); idx >= 0 {
		comment = strings.TrimSpace(raw[idx+1:])
		raw = strings.TrimSpace(raw[:idx])
	}
	m := ufwRuleLineRe.FindStringSubmatch(raw)
	if m == nil {
		return UFWRule{}, false
	}
	toField := strings.TrimSpace(m[1])
	action := strings.ToLower(strings.TrimSpace(m[2]))
	direction := strings.ToLower(strings.TrimSpace(m[3]))
	if direction == "" {
		direction = "in"
	}
	fromField := strings.TrimSpace(m[4])
	rule := UFWRule{
		Number:    number,
		Action:    action,
		Direction: direction,
		To:        toField,
		Comment:   comment,
		Raw:       strings.TrimSpace(body),
	}
	// v6 marker can sit at the end of either To or From.
	if strings.Contains(strings.ToLower(toField), "(v6)") || strings.Contains(strings.ToLower(fromField), "(v6)") {
		rule.V6 = true
	}
	proto, port := parseUFWToSpec(toField)
	rule.Protocol = proto
	rule.Port = port
	rule.From = parseUFWFromSpec(fromField)
	return rule, true
}

func parseUFWToSpec(to string) (proto, port string) {
	s := strings.TrimSpace(to)
	// Strip trailing "(v6)" and profile annotations like "(Nginx Full)".
	s = ufwParenthetical.ReplaceAllString(s, "")
	// Strip interface suffix "on eth0".
	s = ufwFromIfSuffix.ReplaceAllString(s, "")
	s = strings.TrimSpace(s)
	if s == "" || strings.EqualFold(s, "anywhere") || strings.EqualFold(s, "any") {
		return "any", ""
	}
	// "22/tcp" or "80,443/tcp" or "8000:9000/tcp"
	if idx := strings.LastIndex(s, "/"); idx > 0 {
		p := strings.ToLower(strings.TrimSpace(s[idx+1:]))
		if p == "tcp" || p == "udp" {
			portSpec := strings.TrimSpace(s[:idx])
			if isPortSpecLike(portSpec) {
				return p, normalizePortList(portSpec)
			}
		}
	}
	if isPortSpecLike(s) {
		return "any", normalizePortList(s)
	}
	// Application profile name (e.g. "OpenSSH", "Nginx Full"): no explicit port.
	return "any", ""
}

func parseUFWFromSpec(from string) string {
	s := strings.TrimSpace(from)
	lower := strings.ToLower(s)
	if lower == "" || strings.HasPrefix(lower, "anywhere") || lower == "any" {
		return "any"
	}
	// Remove "(v6)" and interface suffix.
	s = strings.ReplaceAll(s, "(v6)", "")
	s = ufwFromIfSuffix.ReplaceAllString(s, "")
	s = strings.TrimSpace(s)
	s = strings.TrimSuffix(s, "(v6)")
	s = strings.TrimSpace(s)
	if s == "" || strings.EqualFold(s, "anywhere") || strings.EqualFold(s, "any") {
		return "any"
	}
	if strings.Contains(s, "/") || net.ParseIP(s) != nil {
		return s
	}
	// "1.2.3.4 80/tcp" source-port form: keep address portion.
	if fields := strings.Fields(s); len(fields) > 0 && net.ParseIP(fields[0]) != nil {
		return fields[0]
	}
	return s
}

func isPortSpecLike(s string) bool {
	if s == "" {
		return false
	}
	for _, part := range strings.Split(s, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			return false
		}
		if strings.Contains(part, ":") {
			bounds := strings.Split(part, ":")
			if len(bounds) != 2 {
				return false
			}
			if _, err := parsePortNumber(bounds[0]); err != nil {
				return false
			}
			if _, err := parsePortNumber(bounds[1]); err != nil {
				return false
			}
			continue
		}
		if _, err := parsePortNumber(part); err != nil {
			return false
		}
	}
	return true
}

func normalizePortList(spec string) string {
	parts := strings.Split(spec, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p != "" {
			out = append(out, p)
		}
	}
	return strings.Join(out, ",")
}

// ParseUFWShowAdded parses `ufw show added` output (persisted rules, also
// visible while ufw is inactive) into normalized UFWRule values.
func ParseUFWShowAdded(text string) []UFWRule {
	out := make([]UFWRule, 0)
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || !strings.HasPrefix(strings.ToLower(line), "ufw ") {
			continue
		}
		if rule, ok := parseUFWAddedLine(line); ok {
			out = append(out, rule)
		}
	}
	return out
}

func parseUFWAddedLine(line string) (UFWRule, bool) {
	rest := strings.TrimSpace(line[len("ufw "):])
	comment := ""
	if idx := strings.Index(rest, " comment "); idx >= 0 {
		comment = strings.Trim(strings.TrimSpace(rest[idx+len(" comment "):]), `"'`)
		rest = strings.TrimSpace(rest[:idx])
	}
	fields := strings.Fields(rest)
	if len(fields) < 2 {
		return UFWRule{}, false
	}
	action := strings.ToLower(fields[0])
	switch action {
	case "allow", "deny", "reject", "limit":
	default:
		return UFWRule{}, false
	}
	args := fields[1:]
	direction := "in"
	if len(args) > 0 && (args[0] == "in" || args[0] == "out") {
		direction = args[0]
		args = args[1:]
	}
	proto := "any"
	port := ""
	from := "any"
	to := ""
	for i := 0; i < len(args); i++ {
		tok := args[i]
		switch tok {
		case "proto":
			if i+1 < len(args) {
				proto = strings.ToLower(args[i+1])
				i++
			}
		case "from":
			if i+1 < len(args) {
				val := args[i+1]
				i++
				if strings.EqualFold(val, "any") || strings.EqualFold(val, "anywhere") {
					from = "any"
				} else {
					from = val
				}
			}
		case "to":
			if i+1 < len(args) {
				val := args[i+1]
				i++
				if !strings.EqualFold(val, "any") && !strings.EqualFold(val, "anywhere") {
					to = val
				}
			}
		case "port":
			if i+1 < len(args) {
				port = normalizePortList(args[i+1])
				i++
			}
		case "app":
			if i+1 < len(args) {
				app := strings.Trim(args[i+1], `"'`)
				i++
				if port == "" && (strings.EqualFold(app, "OpenSSH") || strings.EqualFold(app, "ssh")) {
					port = "22"
					if proto == "any" {
						proto = "tcp"
					}
				}
			}
		case "on":
			if i+1 < len(args) {
				i++ // skip interface name
			}
		default:
			if port == "" {
				if idx := strings.Index(tok, "/"); idx > 0 {
					pr := strings.ToLower(tok[idx+1:])
					if pr == "tcp" || pr == "udp" {
						proto = pr
						port = normalizePortList(tok[:idx])
					}
				} else if isPortSpecLike(tok) {
					port = normalizePortList(tok)
				} else if strings.EqualFold(tok, "ssh") || strings.EqualFold(tok, "OpenSSH") {
					port = "22"
					if proto == "any" {
						proto = "tcp"
					}
				}
			}
		}
	}
	if proto != "tcp" && proto != "udp" {
		proto = "any"
	}
	if direction == "out" && to == "" && from != "any" {
		to = from
		from = "any"
	}
	return UFWRule{
		Action:    action,
		Direction: direction,
		Protocol:  proto,
		Port:      port,
		From:      from,
		To:        to,
		Comment:   comment,
		Raw:       strings.TrimSpace(line),
	}, true
}

/* ------------------------------ firewalld ------------------------------ */

// FwdPort is a port/protocol pair (used by firewalld, nft and iptables).
type FwdPort struct {
	Port  string `json:"port"`
	Proto string `json:"proto"`
}

// FirewallCmdList is the parsed output of `firewall-cmd --list-all`.
type FirewallCmdList struct {
	Zone       string    `json:"zone"`
	Active     bool      `json:"active"`
	Target     string    `json:"target"`
	Interfaces []string  `json:"interfaces"`
	Services   []string  `json:"services"`
	Ports      []FwdPort `json:"ports"`
	RichRules  []string  `json:"richRules"`
	Raw        string    `json:"raw,omitempty"`
}

var fwdZoneRe = regexp.MustCompile(`^\s*(\S.*?)\s+\((active|inactive)\)\s*$`)

// ParseFirewallCmdList parses the minimal fields we need from
// `firewall-cmd --list-all`.
func ParseFirewallCmdList(text string) FirewallCmdList {
	res := FirewallCmdList{
		Interfaces: make([]string, 0),
		Services:   make([]string, 0),
		Ports:      make([]FwdPort, 0),
		RichRules:  make([]string, 0),
		Raw:        text,
	}
	inRich := false
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		if m := fwdZoneRe.FindStringSubmatch(raw); m != nil && res.Zone == "" {
			res.Zone = strings.TrimSpace(m[1])
			res.Active = m[2] == "active"
			continue
		}
		trimmed := strings.TrimSpace(raw)
		indented := strings.HasPrefix(raw, " ") || strings.HasPrefix(raw, "\t")
		if inRich && indented {
			rr := strings.TrimSpace(trimmed)
			if rr != "" {
				res.RichRules = append(res.RichRules, rr)
			}
			continue
		}
		inRich = false
		idx := strings.Index(trimmed, ":")
		if idx <= 0 {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(trimmed[:idx]))
		val := strings.TrimSpace(trimmed[idx+1:])
		switch key {
		case "target":
			res.Target = strings.ToLower(val)
		case "interfaces":
			res.Interfaces = append(res.Interfaces, strings.Fields(val)...)
		case "services":
			res.Services = append(res.Services, strings.Fields(val)...)
		case "ports":
			for _, f := range strings.Fields(val) {
				if fp, ok := parseFwdPortToken(f); ok {
					res.Ports = append(res.Ports, fp)
				}
			}
		case "rich rules":
			inRich = true
			if val != "" {
				res.RichRules = append(res.RichRules, val)
			}
		}
	}
	return res
}

func parseFwdPortToken(tok string) (FwdPort, bool) {
	tok = strings.TrimSpace(tok)
	if tok == "" {
		return FwdPort{}, false
	}
	port, proto := tok, "tcp"
	if idx := strings.LastIndex(tok, "/"); idx > 0 {
		port = tok[:idx]
		proto = strings.ToLower(tok[idx+1:])
	}
	if proto != "tcp" && proto != "udp" {
		return FwdPort{}, false
	}
	port = strings.ReplaceAll(port, "-", ":")
	if !isPortSpecLike(port) {
		return FwdPort{}, false
	}
	return FwdPort{Port: port, Proto: proto}, true
}

var (
	fwdSourceRe = regexp.MustCompile(`source\s+address="([^"]+)"`)
	fwdPortRe   = regexp.MustCompile(`port\s+port="([^"]+)"(?:\s+protocol="([^"]+)")?`)
	fwdProtoRe  = regexp.MustCompile(`protocol="([^"]+)"`)
	fwdFamilyRe = regexp.MustCompile(`family="([^"]+)"`)
	fwdActionRe = regexp.MustCompile(`\b(accept|drop|reject|mark|log|limit)\s*$`)
)

// ParseFirewallCmdRichRule converts one firewalld rich rule into a generic
// rule. It handles the minimal source / port / protocol / action subset.
func ParseFirewallCmdRichRule(rich string) (FirewallRule, bool) {
	raw := strings.TrimSpace(rich)
	if raw == "" {
		return FirewallRule{}, false
	}
	m := fwdActionRe.FindStringSubmatch(raw)
	if m == nil {
		return FirewallRule{}, false
	}
	action := "allow"
	actWord := strings.ToLower(m[1])
	switch actWord {
	case "accept":
		action = "allow"
	case "drop", "reject":
		action = "deny"
	case "limit":
		action = "limit"
	default:
		return FirewallRule{}, false
	}
	fr := FirewallRule{
		Action:    action,
		Direction: "in",
		Protocol:  "any",
		Port:      "",
		From:      "any",
		Source:    "firewalld",
		Raw:       raw,
	}
	if sm := fwdSourceRe.FindStringSubmatch(raw); sm != nil {
		fr.From = strings.TrimSpace(sm[1])
	}
	proto := ""
	if pm := fwdPortRe.FindStringSubmatch(raw); pm != nil {
		fr.Port = strings.ReplaceAll(strings.TrimSpace(pm[1]), "-", ":")
		if pm[2] != "" {
			proto = strings.ToLower(pm[2])
		}
	}
	if proto == "" {
		if pm := fwdProtoRe.FindStringSubmatch(raw); pm != nil {
			proto = strings.ToLower(pm[1])
		}
	}
	if proto == "tcp" || proto == "udp" || proto == "any" {
		fr.Protocol = proto
	}
	family := "ipv4"
	if fm := fwdFamilyRe.FindStringSubmatch(raw); fm != nil {
		family = strings.ToLower(fm[1])
	}
	fr.fwdKind = "rich"
	fr.fwdValue = raw
	fr.fwdFamily = family
	return fr, true
}

/* ------------------------------ nft / iptables ------------------------------ */

// NftRuleset is the minimal summary of `nft list ruleset`.
type NftRuleset struct {
	Chains     int       `json:"chains"`
	RulesCount int       `json:"rulesCount"`
	Ports      []FwdPort `json:"ports"`
}

var (
	nftTableRe  = regexp.MustCompile(`^\s*table\s+`)
	nftChainRe  = regexp.MustCompile(`^\s*chain\s+\S+\s*\{`)
	nftDportRe  = regexp.MustCompile(`\b(tcp|udp)\s+dport\s+(\{[^}]*\}|[0-9:,\-\s]+?)\s+(?:accept|counter|jump|goto|drop|reject|return|comment)`)
	nftAcceptRe = regexp.MustCompile(`\b(accept|jump\s+accept)\b`)
	nftRuleRe   = regexp.MustCompile(`\b(accept|drop|reject|jump|goto|masquerade|dnat|snat|return|limit rate|counter)\b`)
)

// ParseNftRuleset extracts a rule count and allowed port/proto pairs from
// `nft list ruleset` output (minimal, best effort).
func ParseNftRuleset(text string) NftRuleset {
	res := NftRuleset{Ports: make([]FwdPort, 0)}
	seen := map[string]bool{}
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || trimmed == "}" || nftTableRe.MatchString(raw) {
			continue
		}
		if nftChainRe.MatchString(raw) {
			res.Chains++
			continue
		}
		lowerTrim := strings.ToLower(trimmed)
		if strings.HasPrefix(lowerTrim, "type ") || strings.HasPrefix(lowerTrim, "policy ") ||
			strings.HasPrefix(lowerTrim, "comment ") || strings.HasPrefix(lowerTrim, "elements =") {
			continue
		}
		if !nftRuleRe.MatchString(trimmed) {
			continue
		}
		res.RulesCount++
		if !nftAcceptRe.MatchString(trimmed) {
			continue
		}
		if m := nftDportRe.FindStringSubmatch(trimmed); m != nil {
			proto := strings.ToLower(m[1])
			nums := regexp.MustCompile(`\d+(?::\d+)?`).FindAllString(m[2], -1)
			for _, n := range nums {
				n = strings.TrimSpace(n)
				if n == "" {
					continue
				}
				key := proto + "/" + n
				if !seen[key] {
					seen[key] = true
					res.Ports = append(res.Ports, FwdPort{Port: n, Proto: proto})
				}
			}
		}
	}
	return res
}

// IptablesSave is the minimal summary of `iptables-save`.
type IptablesSave struct {
	RulesCount int       `json:"rulesCount"`
	Ports      []FwdPort `json:"ports"`
}

var (
	iptRuleRe   = regexp.MustCompile(`^\s*-A\s+`)
	iptProtoRe  = regexp.MustCompile(`(?:^|\s)(?:-p|--protocol)\s+(\S+)`)
	iptDportRe  = regexp.MustCompile(`(?:^|\s)--dports?\s+(\S+)`)
	iptJumpRe   = regexp.MustCompile(`(?:^|\s)(?:-j|--jump)\s+(\S+)`)
	iptSourceRe = regexp.MustCompile(`(?:^|\s)(?:-s|--source)\s+(\S+)`)
	iptIfInRe   = regexp.MustCompile(`(?:^|\s)(?:-i|--in-interface)\s+(\S+)`)
)

// ParseIptablesSave extracts a rule count and allowed port/proto pairs from
// `iptables-save` output (minimal, best effort).
func ParseIptablesSave(text string) IptablesSave {
	res := IptablesSave{Ports: make([]FwdPort, 0)}
	seen := map[string]bool{}
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if !iptRuleRe.MatchString(line) {
			continue
		}
		res.RulesCount++
		jm := iptJumpRe.FindStringSubmatch(line)
		if jm == nil || strings.ToUpper(jm[1]) != "ACCEPT" {
			continue
		}
		proto := "any"
		if pm := iptProtoRe.FindStringSubmatch(line); pm != nil {
			proto = strings.ToLower(pm[1])
		}
		if proto != "tcp" && proto != "udp" {
			continue
		}
		dm := iptDportRe.FindStringSubmatch(line)
		if dm == nil {
			continue
		}
		for _, tok := range strings.Split(dm[1], ",") {
			tok = strings.TrimSpace(tok)
			if tok == "" {
				continue
			}
			portSpec := strings.ReplaceAll(tok, "-", ":")
			if strings.Contains(portSpec, ":") {
				b := strings.SplitN(portSpec, ":", 2)
				if len(b) != 2 {
					continue
				}
				if b[1] == "" {
					portSpec = b[0]
				}
			}
			if !isPortSpecLike(portSpec) {
				continue
			}
			key := proto + "/" + portSpec
			if !seen[key] {
				seen[key] = true
				res.Ports = append(res.Ports, FwdPort{Port: portSpec, Proto: proto})
			}
		}
	}
	return res
}

/* ------------------------------ ss ------------------------------ */

// SSListenEntry is one listening socket parsed from `ss -ltnup` / `ss -ltnp`.
type SSListenEntry struct {
	Proto    string `json:"proto"`
	Addr     string `json:"addr"`
	Port     int    `json:"port"`
	Process  string `json:"process"`
	PID      int    `json:"pid"`
	Wildcard bool   `json:"wildcard,omitempty"`
}

var ssProcRe = regexp.MustCompile(`\("([^"]+)",pid=(\d+)`)

// ParseSSListen parses `ss -ltnup` (with Netid + process columns) as well as
// `ss -ltnp` (without Netid). Handles IPv6 "[::]:22", wildcard "*:80" and
// scoped addresses such as "127.0.0.53%lo:53".
func ParseSSListen(text string) []SSListenEntry {
	out := make([]SSListenEntry, 0)
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		stateIdx := -1
		for i, f := range fields {
			u := strings.ToUpper(f)
			if u == "LISTEN" || u == "UNCONN" {
				stateIdx = i
				break
			}
		}
		if stateIdx < 0 {
			continue
		}
		proto := ""
		if stateIdx >= 1 {
			first := strings.ToLower(fields[0])
			if first == "tcp" || first == "tcp6" || first == "udp" || first == "udp6" {
				proto = first
				if strings.HasPrefix(proto, "tcp") {
					proto = "tcp"
				} else {
					proto = "udp"
				}
			}
		}
		if proto == "" {
			if strings.EqualFold(fields[stateIdx], "UNCONN") {
				proto = "udp"
			} else {
				proto = "tcp"
			}
		}
		// After the state token: Recv-Q Send-Q Local Peer [Process]
		if stateIdx+3 >= len(fields) {
			continue
		}
		local := fields[stateIdx+3]
		addr, port, ok := splitSSAddr(local)
		if !ok {
			continue
		}
		if strings.EqualFold(fields[stateIdx], "UNCONN") && proto == "tcp" {
			// -u listings without netid: best effort infer udp only for UNCONN.
			proto = "udp"
		}
		entry := SSListenEntry{
			Proto:    proto,
			Addr:     addr,
			Port:     port,
			Wildcard: addr == "*" || addr == "0.0.0.0" || addr == "::" || addr == "",
		}
		if m := ssProcRe.FindStringSubmatch(line); m != nil {
			entry.Process = m[1]
			entry.PID, _ = strconv.Atoi(m[2])
		}
		out = append(out, entry)
	}
	return out
}

func splitSSAddr(s string) (string, int, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", 0, false
	}
	var host, portStr string
	if strings.HasPrefix(s, "[") {
		end := strings.Index(s, "]")
		if end < 0 {
			return "", 0, false
		}
		host = s[1:end]
		rest := s[end+1:]
		if !strings.HasPrefix(rest, ":") {
			return "", 0, false
		}
		portStr = rest[1:]
	} else {
		idx := strings.LastIndex(s, ":")
		if idx < 0 {
			return "", 0, false
		}
		host = s[:idx]
		portStr = s[idx+1:]
	}
	portStr = strings.TrimSpace(portStr)
	if portStr == "" || portStr == "*" {
		return "", 0, false
	}
	p, err := strconv.Atoi(portStr)
	if err != nil || p < 1 || p > 65535 {
		return "", 0, false
	}
	if i := strings.Index(host, "%"); i >= 0 {
		host = host[:i]
	}
	host = strings.TrimSpace(host)
	return host, p, true
}

/* ------------------------------ ufw log ------------------------------ */

// UFWLogEntry is one [UFW BLOCK] kernel log line.
type UFWLogEntry struct {
	Ts      time.Time `json:"-"`
	Time    string    `json:"ts"`
	In      string    `json:"in"`
	Out     string    `json:"out"`
	SrcIP   string    `json:"srcIp"`
	DstIP   string    `json:"dstIp"`
	Proto   string    `json:"proto"`
	SrcPort int       `json:"srcPort"`
	DstPort int       `json:"dpt"`
	Raw     string    `json:"raw,omitempty"`
}

var (
	ufwLogKVRe     = regexp.MustCompile(`\b([A-Z][A-Z0-9]*)=([^\s]*)`)
	ufwIsoTSRe     = regexp.MustCompile(`^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)`)
	ufwSyslogTSRe  = regexp.MustCompile(`^([A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})`)
	ufwBlockMarker = regexp.MustCompile(`\[UFW BLOCK\]|\bUFW BLOCK\b`)
	ufwBlockRe     = regexp.MustCompile(`UFW (?:BLOCK|AUDIT)`)
)

// ParseUFWLog parses lines containing "[UFW BLOCK]" or "UFW BLOCK" (kernel
// firewall log lines). Both ISO-8601 and classic syslog timestamps are
// recognized; the returned Time is always an ISO-8601 UTC string.
func ParseUFWLog(text string) []UFWLogEntry {
	out := make([]UFWLogEntry, 0)
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || !ufwBlockRe.MatchString(line) {
			continue
		}
		ts, hasTS := parseLogTimestamp(line)
		entry := UFWLogEntry{
			Ts:   ts,
			Time: "",
			Raw:  line,
		}
		if hasTS {
			entry.Time = ts.UTC().Format(time.RFC3339)
		}
		kv := map[string]string{}
		for _, m := range ufwLogKVRe.FindAllStringSubmatch(line, -1) {
			k := m[1]
			if _, exists := kv[k]; !exists {
				kv[k] = m[2]
			}
		}
		entry.In = kv["IN"]
		entry.Out = kv["OUT"]
		entry.SrcIP = kv["SRC"]
		entry.DstIP = kv["DST"]
		entry.Proto = strings.ToLower(kv["PROTO"])
		if v := kv["SPT"]; v != "" {
			entry.SrcPort, _ = strconv.Atoi(v)
		}
		if v := kv["DPT"]; v != "" {
			entry.DstPort, _ = strconv.Atoi(v)
		}
		if entry.SrcIP == "" {
			continue
		}
		out = append(out, entry)
	}
	return out
}

func parseLogTimestamp(line string) (time.Time, bool) {
	if m := ufwIsoTSRe.FindStringSubmatch(line); m != nil {
		raw := strings.Replace(m[1], " ", "T", 1)
		layouts := []string{
			time.RFC3339Nano,
			time.RFC3339,
			"2006-01-02T15:04:05.999999999Z0700",
			"2006-01-02T15:04:05Z0700",
			"2006-01-02T15:04:05.999999999",
			"2006-01-02T15:04:05",
		}
		for _, layout := range layouts {
			if t, err := time.Parse(layout, raw); err == nil {
				return t, true
			}
		}
	}
	if m := ufwSyslogTSRe.FindStringSubmatch(line); m != nil {
		raw := strings.Join(strings.Fields(m[1]), " ")
		year := time.Now().Year()
		for _, layout := range []string{"Jan 2 15:04:05", "Jan _2 15:04:05"} {
			if t, err := time.ParseInLocation(layout, raw, time.Local); err == nil {
				t = t.AddDate(year-t.Year(), 0, 0)
				// Log timestamps slightly in the future belong to last year.
				if t.After(time.Now().Add(24 * time.Hour)) {
					t = t.AddDate(-1, 0, 0)
				}
				return t, true
			}
		}
	}
	return time.Time{}, false
}

/* ------------------------------ nginx access log ------------------------------ */

// NginxAccessEntry is one combined-format nginx access log line.
type NginxAccessEntry struct {
	IP     string    `json:"ip"`
	Ts     time.Time `json:"-"`
	Time   string    `json:"ts,omitempty"`
	Method string    `json:"method"`
	Path   string    `json:"path"`
	Status int       `json:"status"`
	Raw    string    `json:"raw,omitempty"`
}

var nginxCombinedRe = regexp.MustCompile(`^(\S+)\s+\S+\s+\S+\s+\[([^\]]+)\]\s+"([^"]*)"\s+(\d{3})\s+`)

// ParseNginxAccessLog parses nginx "combined" access log lines (client IP,
// method, path and status). Paths are returned without the query string.
func ParseNginxAccessLog(text string) []NginxAccessEntry {
	out := make([]NginxAccessEntry, 0)
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		m := nginxCombinedRe.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		ip := m[1]
		if net.ParseIP(ip) == nil {
			continue
		}
		entry := NginxAccessEntry{IP: ip, Raw: line}
		if t, err := time.Parse("02/Jan/2006:15:04:05 -0700", m[2]); err == nil {
			entry.Ts = t
			entry.Time = t.UTC().Format(time.RFC3339)
		}
		req := strings.TrimSpace(m[3])
		if req != "" && req != "-" {
			if parts := strings.Fields(req); len(parts) >= 2 {
				entry.Method = parts[0]
				entry.Path = parts[1]
			} else if len(parts) == 1 {
				entry.Path = parts[0]
			}
		}
		if idx := strings.Index(entry.Path, "?"); idx >= 0 {
			entry.Path = entry.Path[:idx]
		}
		entry.Status, _ = strconv.Atoi(m[4])
		out = append(out, entry)
	}
	return out
}

// ParseSSSynRecv parses `ss -tan state syn-recv` output into syn_recv events.
// The local port becomes DstPort and the peer address becomes SrcIP. ts is
// used as the event timestamp (collection time). Both the variant with a
// leading State column ("SYN-RECV 0 0 10.0.0.5:22 203.0.113.7:51234") and the
// Recv-Q/Send-Q-only variant are supported; non SYN-RECV rows (which a fake
// runner may emit for unfiltered `ss -tan` fixtures) are ignored.
func ParseSSSynRecv(text string, ts time.Time) []ScanEvent {
	out := make([]ScanEvent, 0)
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		if strings.EqualFold(fields[0], "Recv-Q") || strings.HasPrefix(line, "Recv-Q") {
			continue
		}
		// Optional leading State column.
		if !isNumericToken(fields[0]) {
			state := strings.ToUpper(fields[0])
			if state != "SYN-RECV" && state != "SYN_RECV" {
				continue
			}
			fields = fields[1:]
			if len(fields) < 4 {
				continue
			}
		}
		if !isNumericToken(fields[0]) || !isNumericToken(fields[1]) {
			// Fallback: locate the first consecutive pair of address:port tokens.
			found := false
			for i := 0; i+1 < len(fields); i++ {
				if _, _, ok1 := splitSSAddr(fields[i]); ok1 {
					if _, _, ok2 := splitSSAddr(fields[i+1]); ok2 {
						fields = fields[i:]
						found = true
						break
					}
				}
			}
			if !found || len(fields) < 2 {
				continue
			}
		}
		if len(fields) < 4 {
			continue
		}
		local := fields[2]
		peer := fields[3]
		_, lport, ok1 := splitSSAddr(local)
		paddr, _, ok2 := splitSSAddr(peer)
		if !ok1 || !ok2 || net.ParseIP(paddr) == nil {
			continue
		}
		out = append(out, ScanEvent{
			Ts:      ts,
			SrcIP:   paddr,
			DstPort: lport,
			Kind:    "syn_recv",
		})
	}
	return out
}

func isNumericToken(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}
