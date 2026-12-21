package servershield

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

/*
 * System firewall: backend detection, status, rule listing, ports view,
 * templates and the sentinel block/unblock functions used by other modules.
 */

// fwCacheGeneration is bumped after every firewall mutation so cached status
// and rule snapshots are not served stale after an allow/deny/enable/disable.
var fwCacheGeneration atomic.Uint64

const fwCacheTTL = 10 * time.Second

// FirewallStatus is the response of GET /firewall/status.
type FirewallStatus struct {
	Backend         string              `json:"backend"`
	Enabled         bool                `json:"enabled"`
	Active          bool                `json:"active"`
	DefaultIncoming string              `json:"defaultIncoming"`
	DefaultOutgoing string              `json:"defaultOutgoing"`
	RulesCount      int                 `json:"rulesCount"`
	SupportsWrite   bool                `json:"supportsWrite"`
	Available       bool                `json:"available"`
	Note            string              `json:"note"`
	Ports           []FirewallPortState `json:"ports"`
	DHCP            bool                `json:"dhcp"`
	SSHPort         int                 `json:"sshPort,omitempty"`
	SSHAllowed      bool                `json:"sshAllowed"`
}

// FirewallPortState is a simplified open/closed port entry in status.
type FirewallPortState struct {
	Proto string `json:"proto"`
	Port  string `json:"port"`
	State string `json:"state"` // open|closed
}

// FirewallRule is the normalized rule shape used by the API.
type FirewallRule struct {
	ID        string `json:"id"`
	Action    string `json:"action"`    // allow|deny|limit
	Direction string `json:"direction"` // in|out
	Protocol  string `json:"protocol"`  // tcp|udp|any
	Port      string `json:"port"`      // "22" | "80,443" | "8000:9000" | ""
	From      string `json:"from"`      // "any" | IP | CIDR
	To        string `json:"to"`
	Comment   string `json:"comment"`
	Order     int    `json:"order"`
	Source    string `json:"source"` // ufw|firewalld|nft|iptables
	Raw       string `json:"raw"`

	// Backend specific deletion hints (never serialized).
	ufwNum    int
	fwdKind   string // port|rich|service
	fwdValue  string
	fwdFamily string
}

// FirewallRulesResult is the response of GET /firewall/rules.
type FirewallRulesResult struct {
	Rules   []FirewallRule `json:"rules"`
	Backend string         `json:"backend"`
}

// FirewallTemplate describes a built-in rule template.
type FirewallTemplate struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Title       string `json:"title,omitempty"`
	Description string `json:"description"`
	Action      string `json:"action"`
	Proto       string `json:"proto"`
	Protocol    string `json:"protocol,omitempty"`
	Port        string `json:"port"`
	NeedsFrom   bool   `json:"needsFrom"`
	NeedsIP     bool   `json:"needsIp,omitempty"`
}

// FirewallTemplateList is the response of GET /firewall/templates.
type FirewallTemplateList struct {
	Items []FirewallTemplate `json:"items"`
	Total int                `json:"total"`
}

// FirewallListeningPort is one row of the ports view.
type FirewallListeningPort struct {
	Proto        string `json:"proto"`
	Addr         string `json:"addr"`
	Port         int    `json:"port"`
	Process      string `json:"process"`
	PID          int    `json:"pid"`
	Published    bool   `json:"published"`
	FirewallOpen bool   `json:"firewallOpen"`
	Risk         string `json:"risk"`
	Wildcard     bool   `json:"wildcard,omitempty"`
}

// FirewallPortMismatch describes a listening/rule mismatch.
type FirewallPortMismatch struct {
	Type    string `json:"type"` // listening_not_open|open_not_listening
	Message string `json:"message"`
	Proto   string `json:"proto"`
	Port    int    `json:"port"`
	Addr    string `json:"addr,omitempty"`
	Process string `json:"process,omitempty"`
}

// FirewallPortsView is the response of GET /firewall/ports.
type FirewallPortsView struct {
	Listening  []FirewallListeningPort `json:"listening"`
	Mismatches []FirewallPortMismatch  `json:"mismatches"`
	Backend    string                  `json:"backend"`
	Enabled    bool                    `json:"enabled"`
}

// fwError carries an HTTP status and optional extra JSON fields.
type fwError struct {
	Status  int
	Message string
	Extra   map[string]any
}

func (e *fwError) Error() string { return e.Message }

func newFwError(status int, msg string, extra map[string]any) *fwError {
	return &fwError{Status: status, Message: msg, Extra: extra}
}

/* ------------------------------ backend detection ------------------------------ */

// fwIsFake reports whether the App is running with a redirected host root
// (NEBULA_SHIELD_FAKE). In fake mode destructive systemctl calls are skipped.
func (a *App) fwIsFake() bool {
	if a == nil {
		return false
	}
	if strings.TrimSpace(a.root) != "" {
		return true
	}
	return os.Getenv("NEBULA_SHIELD_FAKE") == "1"
}

// fwCommandExists checks `which <name>` and a list of well-known host paths.
func (a *App) fwCommandExists(ctx context.Context, name string, paths ...string) bool {
	if a == nil {
		return false
	}
	if res := a.run(ctx, "which", name); res.ExitCode == 0 && strings.TrimSpace(res.Stdout) != "" {
		return true
	}
	for _, p := range paths {
		if _, err := os.Stat(a.hostPath(p)); err == nil {
			return true
		}
	}
	return false
}

// fwDetectBackend probes available firewall backends in priority order.
// Besides binary lookup it tolerates FakeRunner fixtures (which answer
// `which` with empty success), recognizing backends from their probe output.
func (a *App) fwDetectBackend(ctx context.Context) string {
	if a == nil {
		return "none"
	}
	if a.fwCommandExists(ctx, "ufw", "/usr/sbin/ufw", "/sbin/ufw", "/usr/bin/ufw") {
		return "ufw"
	}
	if res := a.run(ctx, "ufw", "status", "verbose"); res.ExitCode == 0 && strings.Contains(strings.ToLower(res.Stdout), "status:") {
		return "ufw"
	}
	fwdInstalled := a.fwCommandExists(ctx, "firewall-cmd", "/usr/bin/firewall-cmd", "/usr/sbin/firewall-cmd")
	if res := a.run(ctx, "firewall-cmd", "--state"); res.ExitCode == 0 && strings.TrimSpace(res.Stdout) != "" {
		low := strings.ToLower(res.Stdout)
		if strings.Contains(low, "running") && !strings.Contains(low, "not running") {
			return "firewalld"
		}
		if fwdInstalled && strings.Contains(low, "not running") {
			return "firewalld"
		}
	}
	if a.fwCommandExists(ctx, "nft", "/usr/sbin/nft", "/sbin/nft", "/usr/bin/nft") {
		return "nftables"
	}
	if res := a.run(ctx, "nft", "list", "ruleset"); res.ExitCode == 0 && strings.Contains(res.Stdout, "table ") {
		return "nftables"
	}
	if a.fwCommandExists(ctx, "iptables", "/usr/sbin/iptables", "/sbin/iptables") {
		return "iptables"
	}
	if res := a.run(ctx, "iptables-save"); res.ExitCode == 0 && strings.Contains(res.Stdout, "*filter") {
		return "iptables"
	}
	return "none"
}

/* ------------------------------ status / rules ------------------------------ */

// GetStatus returns the (10s cached) firewall status.
func (a *App) GetStatus(ctx context.Context, opts ...bool) (FirewallStatus, error) {
	refresh := len(opts) > 0 && opts[0]
	return a.fwStatus(ctx, refresh)
}

func (a *App) fwStatus(ctx context.Context, refresh bool) (FirewallStatus, error) {
	if a == nil {
		return FirewallStatus{}, fmt.Errorf("插件未初始化")
	}
	if refresh {
		return a.fwStatusFresh(ctx), nil
	}
	key := fmt.Sprintf("firewall:status:%d", fwCacheGeneration.Load())
	if v, err := a.cached(key, fwCacheTTL, func() (any, error) {
		return a.fwStatusFresh(ctx), nil
	}); err == nil && v != nil {
		if st, ok := v.(FirewallStatus); ok {
			return st, nil
		}
	}
	return a.fwStatusFresh(ctx), nil
}

func (a *App) fwStatusFresh(ctx context.Context) FirewallStatus {
	backend := a.fwDetectBackend(ctx)
	st := FirewallStatus{
		Backend:         backend,
		DefaultIncoming: "allow",
		DefaultOutgoing: "allow",
		Ports:           make([]FirewallPortState, 0),
		SSHPort:         a.sshdPort(ctx),
	}
	switch backend {
	case "ufw":
		st.Available = true
		st.SupportsWrite = true
		st.Note = "使用 ufw 管理系统防火墙"
		res := a.run(ctx, "ufw", "status", "verbose")
		if res.ExitCode != 0 && res.Err != "" && strings.TrimSpace(res.Stdout) == "" {
			st.Note = "读取 ufw 状态失败：" + fwFirstLine(res.Stderr, res.Err)
		}
		u := ParseUFWStatusVerbose(res.Stdout)
		st.Active = u.Active
		st.Enabled = u.Active
		if u.Status != "" {
			st.Enabled = u.Active
		}
		if u.DefaultIncoming != "" {
			st.DefaultIncoming = u.DefaultIncoming
		}
		if u.DefaultOutgoing != "" {
			st.DefaultOutgoing = u.DefaultOutgoing
		}
		rules := a.fwUFWRules(ctx)
		st.RulesCount = len(rules)
		st.Ports = fwPortsFromRules(rules)
		st.SSHAllowed = fwSSHAllowed(rules, st.SSHPort, st.Active && st.DefaultIncoming == "allow")
	case "firewalld":
		st.Available = true
		st.SupportsWrite = true
		st.Note = "使用 firewalld 管理系统防火墙"
		res := a.run(ctx, "firewall-cmd", "--list-all")
		list := ParseFirewallCmdList(res.Stdout)
		st.Active = list.Active
		st.Enabled = list.Active
		if !list.Active {
			if state := a.run(ctx, "firewall-cmd", "--state"); state.ExitCode == 0 && strings.Contains(strings.ToLower(state.Stdout), "running") {
				st.Active = true
				st.Enabled = true
			}
		}
		st.DefaultIncoming = "deny"
		st.DefaultOutgoing = "allow"
		switch list.Target {
		case "ACCEPT":
			st.DefaultIncoming = "allow"
		case "DROP":
			st.DefaultIncoming = "deny"
		case "REJECT":
			st.DefaultIncoming = "reject"
		}
		rules := fwRulesFromFirewallCmd(list)
		st.RulesCount = len(rules)
		st.Ports = fwPortsFromRules(rules)
		st.SSHAllowed = fwSSHAllowed(rules, st.SSHPort, st.Active && st.DefaultIncoming == "allow")
	case "nftables":
		st.Available = true
		st.SupportsWrite = false
		st.Note = "检测到 nftables，当前仅支持只读查看"
		res := a.run(ctx, "nft", "list", "ruleset")
		rs := ParseNftRuleset(res.Stdout)
		st.RulesCount = rs.RulesCount
		st.Active = rs.RulesCount > 0
		st.Enabled = st.Active
		st.DefaultIncoming = "deny"
		for _, p := range rs.Ports {
			st.Ports = append(st.Ports, FirewallPortState{Proto: p.Proto, Port: p.Port, State: "open"})
		}
		st.SSHAllowed = fwPortsContain(rs.Ports, "tcp", st.SSHPort)
	case "iptables":
		st.Available = true
		st.SupportsWrite = false
		st.Note = "检测到 iptables，当前仅支持只读查看"
		res := a.run(ctx, "iptables-save")
		rs := ParseIptablesSave(res.Stdout)
		st.RulesCount = rs.RulesCount
		st.Active = rs.RulesCount > 0
		st.Enabled = st.Active
		st.DefaultIncoming = "deny"
		for _, p := range rs.Ports {
			st.Ports = append(st.Ports, FirewallPortState{Proto: p.Proto, Port: p.Port, State: "open"})
		}
		st.SSHAllowed = fwPortsContain(rs.Ports, "tcp", st.SSHPort)
	default:
		st.Available = false
		st.SupportsWrite = false
		st.Active = false
		st.Enabled = false
		st.Note = "未检测到系统防火墙（ufw/firewalld/nftables/iptables）"
		st.SSHAllowed = true
	}
	st.DHCP = fwHasDHCP(st.Ports)
	if st.Ports == nil {
		st.Ports = make([]FirewallPortState, 0)
	}
	return st
}

// GetRules returns the (10s cached) firewall rules.
func (a *App) GetRules(ctx context.Context, opts ...bool) (FirewallRulesResult, error) {
	refresh := len(opts) > 0 && opts[0]
	return a.fwRules(ctx, refresh)
}

func (a *App) fwRules(ctx context.Context, refresh bool) (FirewallRulesResult, error) {
	if a == nil {
		return FirewallRulesResult{}, fmt.Errorf("插件未初始化")
	}
	if refresh {
		return a.fwRulesFresh(ctx), nil
	}
	key := fmt.Sprintf("firewall:rules:%d", fwCacheGeneration.Load())
	if v, err := a.cached(key, fwCacheTTL, func() (any, error) {
		return a.fwRulesFresh(ctx), nil
	}); err == nil && v != nil {
		if res, ok := v.(FirewallRulesResult); ok {
			return res, nil
		}
	}
	return a.fwRulesFresh(ctx), nil
}

func (a *App) fwRulesFresh(ctx context.Context) FirewallRulesResult {
	backend := a.fwDetectBackend(ctx)
	res := FirewallRulesResult{Rules: make([]FirewallRule, 0), Backend: backend}
	switch backend {
	case "ufw":
		res.Rules = a.fwUFWRules(ctx)
	case "firewalld":
		out := a.run(ctx, "firewall-cmd", "--list-all")
		res.Rules = fwRulesFromFirewallCmd(ParseFirewallCmdList(out.Stdout))
	case "nftables":
		out := a.run(ctx, "nft", "list", "ruleset")
		res.Rules = fwRulesFromNft(out.Stdout)
	case "iptables":
		out := a.run(ctx, "iptables-save")
		res.Rules = fwRulesFromIptables(out.Stdout)
	}
	if res.Rules == nil {
		res.Rules = make([]FirewallRule, 0)
	}
	return res
}

func (a *App) fwUFWRules(ctx context.Context) []FirewallRule {
	out := a.run(ctx, "ufw", "status", "numbered")
	parsed := ParseUFWRulesNumbered(out.Stdout)
	if len(parsed) == 0 {
		// Some ufw builds/versions only print rules in verbose mode; fall back
		// so an active firewall never appears empty.
		verbose := ParseUFWStatusVerbose(a.run(ctx, "ufw", "status", "verbose").Stdout)
		parsed = verbose.Rules
	}
	if len(parsed) == 0 {
		// While ufw is inactive `ufw status` prints no rules; `ufw show added`
		// still lists persisted rules and is essential for enable checks.
		added := ParseUFWShowAdded(a.run(ctx, "ufw", "show", "added").Stdout)
		parsed = added
	}
	rules := make([]FirewallRule, 0, len(parsed))
	for i, u := range parsed {
		rules = append(rules, fwRuleFromUFW(u, i+1))
	}
	return rules
}

func fwRuleFromUFW(u UFWRule, order int) FirewallRule {
	action := u.Action
	if action == "reject" {
		action = "deny"
	}
	dir := "in"
	if u.Direction == "out" {
		dir = "out"
	}
	from := u.From
	if from == "" {
		from = "any"
	}
	to := ""
	if u.Direction == "out" && !strings.EqualFold(from, "any") {
		to = from
	}
	id := "ufw-" + strconv.Itoa(u.Number)
	if u.Number == 0 {
		id = "ufw-idx-" + strconv.Itoa(order)
	}
	return FirewallRule{
		ID:        id,
		Action:    action,
		Direction: dir,
		Protocol:  u.Protocol,
		Port:      u.Port,
		From:      from,
		To:        to,
		Comment:   u.Comment,
		Order:     order,
		Source:    "ufw",
		Raw:       u.Raw,
		ufwNum:    u.Number,
	}
}

func fwRulesFromFirewallCmd(list FirewallCmdList) []FirewallRule {
	rules := make([]FirewallRule, 0, len(list.Ports)+len(list.RichRules)+len(list.Services))
	seen := map[string]bool{}
	order := 0
	for _, p := range list.Ports {
		order++
		val := p.Port + "/" + p.Proto
		r := FirewallRule{
			ID:        "fwd-port-" + p.Proto + "-" + strings.ReplaceAll(p.Port, ":", "-"),
			Action:    "allow",
			Direction: "in",
			Protocol:  p.Proto,
			Port:      p.Port,
			From:      "any",
			Order:     order,
			Source:    "firewalld",
			Raw:       "port=" + val,
			fwdKind:   "port",
			fwdValue:  val,
			fwdFamily: "ipv4",
		}
		sig := r.Action + "|" + r.Protocol + "|" + r.Port + "|" + r.From
		if seen[sig] {
			continue
		}
		seen[sig] = true
		rules = append(rules, r)
	}
	for _, svc := range list.Services {
		if !strings.EqualFold(svc, "ssh") {
			continue
		}
		order++
		r := FirewallRule{
			ID:        "fwd-service-" + strings.ToLower(svc),
			Action:    "allow",
			Direction: "in",
			Protocol:  "tcp",
			Port:      "22",
			From:      "any",
			Order:     order,
			Source:    "firewalld",
			Raw:       "service=" + svc,
			fwdKind:   "service",
			fwdValue:  svc,
		}
		sig := r.Action + "|" + r.Protocol + "|" + r.Port + "|" + r.From
		if seen[sig] {
			continue
		}
		seen[sig] = true
		rules = append(rules, r)
	}
	for _, rr := range list.RichRules {
		r, ok := ParseFirewallCmdRichRule(rr)
		if !ok {
			continue
		}
		order++
		r.Order = order
		r.ID = "fwd-rich-" + fwShortHash(rr)
		sig := r.Action + "|" + r.Protocol + "|" + r.Port + "|" + r.From
		if seen[sig] {
			continue
		}
		seen[sig] = true
		rules = append(rules, r)
	}
	return rules
}

func fwRulesFromNft(text string) []FirewallRule {
	rs := ParseNftRuleset(text)
	rules := make([]FirewallRule, 0, len(rs.Ports))
	for i, p := range rs.Ports {
		rules = append(rules, FirewallRule{
			ID:        "nft-" + strconv.Itoa(i+1),
			Action:    "allow",
			Direction: "in",
			Protocol:  p.Proto,
			Port:      p.Port,
			From:      "any",
			Order:     i + 1,
			Source:    "nft",
			Raw:       "nft dport " + p.Port + "/" + p.Proto,
		})
	}
	return rules
}

func fwRulesFromIptables(text string) []FirewallRule {
	rs := ParseIptablesSave(text)
	rules := make([]FirewallRule, 0, len(rs.Ports))
	for i, p := range rs.Ports {
		rules = append(rules, FirewallRule{
			ID:        "iptables-" + strconv.Itoa(i+1),
			Action:    "allow",
			Direction: "in",
			Protocol:  p.Proto,
			Port:      p.Port,
			From:      "any",
			Order:     i + 1,
			Source:    "iptables",
			Raw:       "iptables --dport " + p.Port + "/" + p.Proto,
		})
	}
	return rules
}

func fwShortHash(s string) string {
	sum := sha1.Sum([]byte(strings.TrimSpace(s)))
	return hex.EncodeToString(sum[:])[:8]
}

func fwPortsFromRules(rules []FirewallRule) []FirewallPortState {
	out := make([]FirewallPortState, 0)
	type key struct{ proto, port string }
	state := map[key]string{}
	order := make([]key, 0)
	for _, r := range rules {
		if r.Direction == "out" || strings.TrimSpace(r.Port) == "" {
			continue
		}
		st := "closed"
		if r.Action == "allow" || r.Action == "limit" {
			st = "open"
		}
		protos := []string{r.Protocol}
		if r.Protocol == "" || r.Protocol == "any" {
			protos = []string{"tcp", "udp"}
		}
		for _, part := range strings.Split(r.Port, ",") {
			p := strings.TrimSpace(part)
			if p == "" {
				continue
			}
			for _, proto := range protos {
				k := key{proto, p}
				if _, ok := state[k]; !ok {
					order = append(order, k)
					state[k] = st
				} else if st == "open" {
					state[k] = st
				}
			}
		}
	}
	for _, k := range order {
		out = append(out, FirewallPortState{Proto: k.proto, Port: k.port, State: state[k]})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Proto != out[j].Proto {
			return out[i].Proto < out[j].Proto
		}
		return fwPortSortKey(out[i].Port) < fwPortSortKey(out[j].Port)
	})
	return out
}

func fwPortSortKey(p string) int {
	if strings.Contains(p, ":") {
		parts := strings.SplitN(p, ":", 2)
		n, _ := strconv.Atoi(parts[0])
		return n
	}
	n, _ := strconv.Atoi(p)
	return n
}

func fwHasDHCP(ports []FirewallPortState) bool {
	for _, p := range ports {
		if p.Proto == "udp" && (p.Port == "67" || p.Port == "68" || p.Port == "67:68") && p.State == "open" {
			return true
		}
	}
	return false
}

func fwPortsContain(ports []FwdPort, proto string, port int) bool {
	for _, p := range ports {
		if fwRuleCoversPort(p.Proto, p.Port, proto, port) {
			return true
		}
	}
	return false
}

// fwSSHAllowed reports whether the SSH port is allowed from anywhere by the
// given rules, or explicitly allowed by the default incoming policy.
func fwSSHAllowed(rules []FirewallRule, sshPort int, defaultAllow bool) bool {
	if sshPort <= 0 {
		sshPort = 22
	}
	for _, r := range rules {
		if MatchRuleToPort(r, "tcp", sshPort) && fromCoversAll(r.From) {
			return true
		}
	}
	return defaultAllow
}

// fwRuleAllowsSSHExplicit reports whether an explicit allow rule covers SSH.
func fwRuleAllowsSSHExplicit(rules []FirewallRule, sshPort int) bool {
	if sshPort <= 0 {
		sshPort = 22
	}
	for _, r := range rules {
		if MatchRuleToPort(r, "tcp", sshPort) && fromCoversAll(r.From) {
			return true
		}
	}
	return false
}

/* ------------------------------ ports view ------------------------------ */

// GetPortsView builds GET /firewall/ports: listening sockets merged with the
// firewall rules and risk classification.
func (a *App) GetPortsView(ctx context.Context, refresh bool) (FirewallPortsView, error) {
	if a == nil {
		return FirewallPortsView{}, fmt.Errorf("插件未初始化")
	}
	st, err := a.fwStatus(ctx, refresh)
	if err != nil {
		return FirewallPortsView{}, err
	}
	rulesRes, err := a.fwRules(ctx, refresh)
	if err != nil {
		return FirewallPortsView{}, err
	}
	entries := a.fwListenEntries(ctx)
	view := FirewallPortsView{
		Listening:  make([]FirewallListeningPort, 0, len(entries)),
		Mismatches: make([]FirewallPortMismatch, 0),
		Backend:    st.Backend,
		Enabled:    st.Enabled,
	}
	seenListen := map[string]bool{}
	for _, e := range entries {
		key := e.Proto + "|" + e.Addr + "|" + strconv.Itoa(e.Port) + "|" + strconv.Itoa(e.PID)
		if seenListen[key] {
			continue
		}
		seenListen[key] = true
		hasAllow := fwHasAllowRule(rulesRes.Rules, e.Proto, e.Port)
		fwOpen := hasAllow || !st.Enabled
		lp := FirewallListeningPort{
			Proto:        e.Proto,
			Addr:         e.Addr,
			Port:         e.Port,
			Process:      e.Process,
			PID:          e.PID,
			Published:    hasAllow,
			FirewallOpen: fwOpen,
			Risk:         fwPortRisk(e.Port),
			Wildcard:     e.Wildcard,
		}
		view.Listening = append(view.Listening, lp)
		if st.Enabled && !hasAllow && st.Available {
			view.Mismatches = append(view.Mismatches, FirewallPortMismatch{
				Type:    "listening_not_open",
				Message: fmt.Sprintf("端口 %d/%s 正在监听但未在防火墙中放行", e.Port, e.Proto),
				Proto:   e.Proto,
				Port:    e.Port,
				Addr:    e.Addr,
				Process: e.Process,
			})
		}
	}
	// Open rules for ports nobody is listening on.
	seenOpen := map[string]bool{}
	for _, r := range rulesRes.Rules {
		if r.Direction == "out" || r.Action != "allow" && r.Action != "limit" || !fromCoversAll(r.From) {
			continue
		}
		if strings.TrimSpace(r.Port) == "" {
			continue
		}
		protos := []string{r.Protocol}
		if r.Protocol == "" || r.Protocol == "any" {
			protos = []string{"tcp", "udp"}
		}
		ranges, err := ParsePortSpec(r.Port)
		if err != nil {
			continue
		}
		for _, pr := range protos {
			for _, rg := range ranges {
				if rg.End-rg.Start > 64 {
					// Do not explode huge ranges into hundreds of mismatches.
					if !fwAnyListeningInRange(view.Listening, pr, rg.Start, rg.End) {
						key := pr + "|" + strconv.Itoa(rg.Start) + ":" + strconv.Itoa(rg.End)
						if !seenOpen[key] {
							seenOpen[key] = true
							view.Mismatches = append(view.Mismatches, FirewallPortMismatch{
								Type:    "open_not_listening",
								Message: fmt.Sprintf("防火墙已放行 %d:%d/%s 但未检测到监听", rg.Start, rg.End, pr),
								Proto:   pr,
								Port:    rg.Start,
							})
						}
					}
					continue
				}
				for p := rg.Start; p <= rg.End; p++ {
					if fwPortListening(view.Listening, pr, p) {
						continue
					}
					key := pr + "|" + strconv.Itoa(p)
					if seenOpen[key] {
						continue
					}
					seenOpen[key] = true
					view.Mismatches = append(view.Mismatches, FirewallPortMismatch{
						Type:    "open_not_listening",
						Message: fmt.Sprintf("防火墙已放行端口 %d/%s 但未检测到监听", p, pr),
						Proto:   pr,
						Port:    p,
					})
				}
			}
		}
	}
	sort.SliceStable(view.Listening, func(i, j int) bool {
		if view.Listening[i].Port != view.Listening[j].Port {
			return view.Listening[i].Port < view.Listening[j].Port
		}
		if view.Listening[i].Proto != view.Listening[j].Proto {
			return view.Listening[i].Proto < view.Listening[j].Proto
		}
		return view.Listening[i].Addr < view.Listening[j].Addr
	})
	return view, nil
}

func fwHasAllowRule(rules []FirewallRule, proto string, port int) bool {
	for _, r := range rules {
		if MatchRuleToPort(r, proto, port) && fromCoversAll(r.From) {
			return true
		}
	}
	return false
}

func fwPortListening(list []FirewallListeningPort, proto string, port int) bool {
	for _, lp := range list {
		if lp.Port == port && lp.Proto == proto {
			return true
		}
	}
	return false
}

func fwAnyListeningInRange(list []FirewallListeningPort, proto string, start, end int) bool {
	for _, lp := range list {
		if lp.Proto == proto && lp.Port >= start && lp.Port <= end {
			return true
		}
	}
	return false
}

func (a *App) fwListenEntries(ctx context.Context) []SSListenEntry {
	res := a.run(ctx, "ss", "-ltnup")
	if res.ExitCode == 0 && strings.TrimSpace(res.Stdout) != "" {
		if entries := ParseSSListen(res.Stdout); len(entries) > 0 {
			return entries
		}
	}
	// -p may fail without privileges; retry without it.
	if entries := ParseSSListen(a.run(ctx, "ss", "-ltnp").Stdout); len(entries) > 0 {
		return entries
	}
	return ParseSSListen(a.run(ctx, "ss", "-ltn").Stdout)
}

var fwHighRiskPorts = map[int]bool{
	2375: true, 6379: true, 3306: true, 5432: true, 27017: true, 9200: true,
	11211: true, 21: true, 23: true, 3389: true, 5900: true,
}

var fwMediumRiskPorts = map[int]bool{
	1433: true, 1521: true, 2049: true, 2376: true, 3000: true, 3300: true,
	4000: true, 5000: true, 5601: true, 5672: true, 5984: true, 6443: true,
	7001: true, 8000: true, 8008: true, 8080: true, 8081: true, 8088: true,
	8443: true, 8888: true, 9000: true, 9042: true, 9090: true, 9092: true,
	9300: true, 10000: true, 15672: true, 27018: true, 50000: true,
}

// fwPortRisk classifies a listening port: high (dangerous services often
// exposed), medium (admin/service ports) or low.
func fwPortRisk(port int) string {
	if fwHighRiskPorts[port] {
		return "high"
	}
	if fwMediumRiskPorts[port] {
		return "medium"
	}
	return "low"
}

/* ------------------------------ templates ------------------------------ */

// FirewallTemplates returns the built-in rule templates.
func FirewallTemplates() []FirewallTemplate {
	out := fwBuiltinTemplates()
	for i := range out {
		out[i].Title = out[i].Name
		out[i].Protocol = out[i].Proto
	}
	return out
}

func fwBuiltinTemplates() []FirewallTemplate {
	return []FirewallTemplate{
		{
			ID:          "http",
			Name:        "HTTP 网站",
			Description: "放行网站 HTTP 端口 80/tcp",
			Action:      "allow",
			Proto:       "tcp",
			Port:        "80",
		},
		{
			ID:          "https",
			Name:        "HTTPS 网站",
			Description: "放行网站 HTTPS 端口 443/tcp",
			Action:      "allow",
			Proto:       "tcp",
			Port:        "443",
		},
		{
			ID:          "ssh",
			Name:        "SSH 远程登录",
			Description: "放行 SSH 端口 22/tcp",
			Action:      "allow",
			Proto:       "tcp",
			Port:        "22",
		},
		{
			ID:          "allow-ip-ssh",
			Name:        "仅允许指定 IP 访问 SSH",
			Description: "只允许指定 IP 通过 SSH 连接服务器（需要传入 ip）",
			Action:      "allow",
			Proto:       "tcp",
			Port:        "22",
			NeedsFrom:   true,
			NeedsIP:     true,
		},
	}
}

func firewallTemplateByID(id string) (FirewallTemplate, bool) {
	id = strings.ToLower(strings.TrimSpace(id))
	for _, t := range FirewallTemplates() {
		if t.ID == id {
			return t, true
		}
	}
	return FirewallTemplate{}, false
}

/* ------------------------------ sshd port ------------------------------ */

// sshdPort returns the effective sshd listening port. It prefers `sshd -T`
// and falls back to a minimal parse of sshd_config plus sshd_config.d/*.conf.
// Defaults to 22.
func (a *App) sshdPort(ctx context.Context) int {
	if a == nil {
		return 22
	}
	if res := a.run(ctx, "sshd", "-T"); res.ExitCode == 0 && strings.TrimSpace(res.Stdout) != "" {
		if p := parseSSHDPortText(res.Stdout); p > 0 {
			return p
		}
	}
	dropIns, _ := filepath.Glob(a.hostPath("/etc/ssh/sshd_config.d/*.conf"))
	sort.Strings(dropIns)
	for _, path := range dropIns {
		data, err := readHostFilePath(path)
		if err != nil {
			continue
		}
		if p := parseSSHDPortText(string(data)); p > 0 {
			return p
		}
	}
	if data, err := a.readHostFile("/etc/ssh/sshd_config"); err == nil {
		if p := parseSSHDPortText(string(data)); p > 0 {
			return p
		}
	}
	return 22
}

// parseSSHDPortText extracts the first `Port N` / `port N` directive.
func parseSSHDPortText(text string) int {
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		lower := strings.ToLower(line)
		if strings.HasPrefix(lower, "match ") {
			break
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			// handle Port=22
			if idx := strings.Index(line, "="); idx > 0 {
				fields = []string{strings.TrimSpace(line[:idx]), strings.TrimSpace(line[idx+1:])}
			} else {
				continue
			}
		}
		key := strings.ToLower(strings.TrimSpace(fields[0]))
		if key != "port" {
			continue
		}
		val := strings.Trim(fields[1], `"`)
		if strings.Contains(val, "#") {
			val = strings.TrimSpace(strings.SplitN(val, "#", 2)[0])
		}
		n, err := strconv.Atoi(val)
		if err == nil && n >= 1 && n <= 65535 {
			return n
		}
	}
	return 0
}

// readHostFilePath reads a file path that is already rooted (output of
// hostPath/Glob) without re-applying host root redirection.
func readHostFilePath(path string) ([]byte, error) {
	return os.ReadFile(path)
}

func osReadFile(path string) ([]byte, error) {
	return os.ReadFile(path)
}

// readHostLogTail reads a host path (uses a.readHostFile so FakeRunner root
// redirection works), returning at most the last maxBytes of content.
func (a *App) readHostLogTail(hostPath string, maxBytes int) ([]byte, error) {
	data, err := a.readHostFile(hostPath)
	if err != nil {
		return nil, err
	}
	if maxBytes > 0 && len(data) > maxBytes {
		data = data[len(data)-maxBytes:]
		if idx := strings.IndexByte(string(data), '\n'); idx >= 0 && idx < len(data)-1 {
			data = data[idx+1:]
		}
	}
	return data, nil
}

// fwFirstLine returns the first non-empty line among candidates.
func fwFirstLine(candidates ...string) string {
	for _, c := range candidates {
		for _, line := range strings.Split(strings.ReplaceAll(c, "\r\n", "\n"), "\n") {
			if s := strings.TrimSpace(line); s != "" {
				return s
			}
		}
	}
	return ""
}
