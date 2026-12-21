package servershield

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"sort"
	"strconv"
	"strings"
	"time"
)

/*
 * Firewall rule mutations, enable/disable, templates, blocklist and the
 * sentinel block/unblock helpers used by SSH management, scan detection and
 * intrusion response.
 */

// RuleRequest is the body of POST /firewall/rules (also reused by templates
// and delete endpoints). For DELETE /firewall/rules the `rule` field accepts
// either a rule ID string or a rule object {id, action, protocol, port, from}.
type RuleRequest struct {
	ID       string `json:"id"`
	Rule     string `json:"-"`
	Action   string `json:"action"`
	Protocol string `json:"protocol"`
	Port     string `json:"port"`
	From     string `json:"from"`
	IP       string `json:"ip"`
	Comment  string `json:"comment"`
	Force    bool   `json:"force"`
	DryRun   bool   `json:"dryRun"`

	ruleObj *RuleRequest
}

// UnmarshalJSON accepts `rule` as a string or an object.
func (r *RuleRequest) UnmarshalJSON(data []byte) error {
	type plain struct {
		ID       string          `json:"id"`
		Rule     json.RawMessage `json:"rule"`
		Action   string          `json:"action"`
		Protocol string          `json:"protocol"`
		Port     string          `json:"port"`
		From     string          `json:"from"`
		IP       string          `json:"ip"`
		Comment  string          `json:"comment"`
		Force    bool            `json:"force"`
		DryRun   bool            `json:"dryRun"`
	}
	var p plain
	if err := json.Unmarshal(data, &p); err != nil {
		return err
	}
	r.ID = p.ID
	r.Action = p.Action
	r.Protocol = p.Protocol
	r.Port = p.Port
	r.From = p.From
	r.IP = p.IP
	r.Comment = p.Comment
	r.Force = p.Force
	r.DryRun = p.DryRun
	r.Rule = ""
	r.ruleObj = nil
	raw := bytes.TrimSpace(p.Rule)
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return nil
	}
	if raw[0] == '"' {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return err
		}
		r.Rule = strings.TrimSpace(s)
		return nil
	}
	if raw[0] == '{' {
		var obj RuleRequest
		if err := json.Unmarshal(raw, &obj); err != nil {
			return err
		}
		r.ruleObj = &obj
	}
	return nil
}

// deleteIdentity extracts the target rule ID and fallback spec fields.
func (r RuleRequest) deleteIdentity() (id string, spec RuleRequest) {
	id = strings.TrimSpace(r.ID)
	if id == "" {
		id = strings.TrimSpace(r.Rule)
	}
	spec = r
	if r.ruleObj != nil {
		obj := *r.ruleObj
		if id == "" {
			id = strings.TrimSpace(obj.ID)
		}
		if id == "" {
			id = strings.TrimSpace(obj.Rule)
		}
		if spec.Action == "" {
			spec.Action = obj.Action
		}
		if spec.Protocol == "" {
			spec.Protocol = obj.Protocol
		}
		if spec.Port == "" {
			spec.Port = obj.Port
		}
		if spec.From == "" {
			spec.From = obj.From
		}
		if spec.Comment == "" {
			spec.Comment = obj.Comment
		}
	}
	return id, spec
}

// RuleAddResult is returned by POST /firewall/rules and template apply.
type RuleAddResult struct {
	OK      bool           `json:"ok,omitempty"`
	Rule    FirewallRule   `json:"rule"`
	Rules   []FirewallRule `json:"rules"`
	Message string         `json:"message"`
	Warning string         `json:"warning,omitempty"`
	DryRun  bool           `json:"dryRun,omitempty"`
	Backend string         `json:"backend,omitempty"`
}

// RuleDeleteResult is returned by rule delete endpoints.
type RuleDeleteResult struct {
	OK      bool           `json:"ok"`
	Rules   []FirewallRule `json:"rules"`
	Message string         `json:"message"`
	Backend string         `json:"backend,omitempty"`
}

// normalizedRule is the validated form of a rule request.
type normalizedRule struct {
	Action   string
	Protocol string
	Port     string
	From     string
	Comment  string
}

func normalizeRuleRequest(req RuleRequest) (normalizedRule, error) {
	var n normalizedRule
	n.Action = strings.ToLower(strings.TrimSpace(req.Action))
	switch n.Action {
	case "allow", "deny", "limit":
	default:
		return n, newFwError(400, "动作必须为 allow、deny 或 limit", nil)
	}
	n.Protocol = strings.ToLower(strings.TrimSpace(req.Protocol))
	switch n.Protocol {
	case "tcp", "udp", "any":
	default:
		return n, newFwError(400, "协议必须为 tcp、udp 或 any", nil)
	}
	port := strings.TrimSpace(req.Port)
	if _, err := ParsePortSpec(port); err != nil {
		return n, newFwError(400, err.Error(), nil)
	}
	n.Port = normalizePortList(port)
	if n.Port == "" {
		n.Port = ""
	}
	from, _, err := ValidateFromSpec(req.From)
	if err != nil {
		return n, newFwError(400, err.Error(), nil)
	}
	n.From = from
	comment, err := ValidateComment(req.Comment)
	if err != nil {
		return n, newFwError(400, err.Error(), nil)
	}
	n.Comment = comment
	return n, nil
}

// fwMutationOK reports whether a mutating command succeeded. In fake mode a
// runner that has no canned response for a mutation is tolerated so the
// API surface can be exercised without touching the host.
func (a *App) fwMutationOK(res CmdResult) bool {
	if res.ExitCode == 0 && res.Err == "" {
		return true
	}
	return a.fwIsFake()
}

func (a *App) fwBumpCache() {
	fwCacheGeneration.Add(1)
}

/* ------------------------------ add rule ------------------------------ */

// fwAddRule validates, guards against SSH lockout, applies and returns the
// updated rule list.
func (a *App) fwAddRule(ctx context.Context, req RuleRequest) (RuleAddResult, error) {
	if a == nil {
		return RuleAddResult{}, newFwError(503, "插件未初始化", nil)
	}
	n, err := normalizeRuleRequest(req)
	if err != nil {
		return RuleAddResult{}, err
	}
	backend := a.fwDetectBackend(ctx)
	switch backend {
	case "ufw", "firewalld":
	case "nftables", "iptables":
		return RuleAddResult{}, newFwError(400, "当前防火墙后端（"+backend+"）为只读，无法修改规则", map[string]any{"backend": backend})
	default:
		return RuleAddResult{}, newFwError(400, "未检测到可写的防火墙（ufw/firewalld）", map[string]any{"backend": backend})
	}
	if backend == "firewalld" && n.Action == "limit" {
		return RuleAddResult{}, newFwError(400, "firewalld 后端不支持 limit 动作，请使用 allow", nil)
	}
	sshPort := a.sshdPort(ctx)
	if wouldBlockSSH(n.Action, n.Protocol, n.Port, sshPort) && fromCoversAll(n.From) && !req.Force {
		displayPort := n.Port
		if displayPort == "" {
			displayPort = strconv.Itoa(sshPort)
		}
		return RuleAddResult{}, newFwError(409,
			fmt.Sprintf("该规则可能阻断 SSH 连接（端口 %s），如确认请传 force:true", displayPort), nil)
	}
	st := a.fwStatusFresh(ctx)
	current := a.fwRulesFresh(ctx)
	warning := ""
	if !st.Enabled {
		added, warn, err := a.fwEnsureSSHAllow(ctx, backend, current.Rules, sshPort, req.DryRun)
		if err != nil {
			return RuleAddResult{}, err
		}
		warning = warn
		if added && !req.DryRun {
			current = a.fwRulesFresh(ctx)
		}
	}
	preview := FirewallRule{
		ID:        "preview-" + fwShortHash(n.Action+"|"+n.Protocol+"|"+n.Port+"|"+n.From+"|"+n.Comment),
		Action:    n.Action,
		Direction: "in",
		Protocol:  n.Protocol,
		Port:      n.Port,
		From:      n.From,
		Comment:   n.Comment,
		Source:    backend,
		Raw:       fwRulePreviewRaw(backend, n),
	}
	if req.DryRun {
		rules := current.Rules
		if rules == nil {
			rules = make([]FirewallRule, 0)
		}
		return RuleAddResult{
			OK:      true,
			Rule:    preview,
			Rules:   rules,
			Message: "预览：规则未实际添加（dryRun）",
			Warning: warning,
			DryRun:  true,
			Backend: backend,
		}, nil
	}
	switch backend {
	case "ufw":
		if err := a.fwApplyUFWAdd(ctx, n); err != nil {
			return RuleAddResult{}, err
		}
	case "firewalld":
		if err := a.fwApplyFirewalldAdd(ctx, n); err != nil {
			return RuleAddResult{}, err
		}
	}
	a.fwBumpCache()
	a.audit("shield-firewall", "添加防火墙规则："+fwRuleSummary(n.Action, n.Protocol, n.Port, n.From), "", "", map[string]any{
		"backend":  backend,
		"action":   n.Action,
		"protocol": n.Protocol,
		"port":     n.Port,
		"from":     n.From,
		"comment":  n.Comment,
		"force":    req.Force,
		"warning":  warning,
	})
	updated := a.fwRulesFresh(ctx)
	created := preview
	found := false
	for _, r := range updated.Rules {
		if fwRuleMatchesReq(r, n) {
			created = r
			found = true
			break
		}
	}
	if !found {
		created.Order = len(updated.Rules) + 1
		updated.Rules = append(updated.Rules, created)
	}
	msg := "规则已添加"
	if warning != "" {
		msg = "规则已添加；" + warning
	}
	return RuleAddResult{
		OK:      true,
		Rule:    created,
		Rules:   updated.Rules,
		Message: msg,
		Warning: warning,
		Backend: backend,
	}, nil
}

func fwRulePreviewRaw(backend string, n normalizedRule) string {
	if backend == "ufw" {
		parts := make([]string, 0, 2)
		for _, args := range fwUfwAddArgsList(n) {
			parts = append(parts, "ufw "+strings.Join(args, " "))
		}
		return strings.Join(parts, "; ")
	}
	parts := []string{"firewall-cmd"}
	parts = append(parts, fwFirewalldAddOps(n)...)
	return strings.Join(parts, " ")
}

func fwRuleSummary(action, proto, port, from string) string {
	p := port
	if p == "" {
		p = "全部端口"
	}
	f := from
	if f == "" {
		f = "any"
	}
	return fmt.Sprintf("%s %s/%s 来源 %s", action, p, proto, f)
}

// fwRuleMatchesReq checks if a backend rule equals a requested rule (ignoring
// comments and order).
func fwRuleMatchesReq(r FirewallRule, n normalizedRule) bool {
	if strings.ToLower(r.Action) != n.Action {
		return false
	}
	if r.Direction != "" && r.Direction != "in" {
		return false
	}
	rProto := strings.ToLower(r.Protocol)
	if rProto == "" {
		rProto = "any"
	}
	if rProto != n.Protocol && !(rProto == "any" && n.Protocol == "any") {
		return false
	}
	if normalizePortList(r.Port) != normalizePortList(n.Port) {
		return false
	}
	rf := r.From
	if rf == "" {
		rf = "any"
	}
	if !strings.EqualFold(rf, n.From) {
		return false
	}
	return true
}

// fwEnsureSSHAllow makes sure an allow rule for the SSH port exists before a
// rule is created while the firewall is inactive. Returns whether a command
// was issued and a warning message.
func (a *App) fwEnsureSSHAllow(ctx context.Context, backend string, rules []FirewallRule, sshPort int, dryRun bool) (bool, string, error) {
	if sshPort <= 0 {
		sshPort = 22
	}
	if fwRuleAllowsSSHExplicit(rules, sshPort) {
		return false, fmt.Sprintf("防火墙当前未启用，已确认 SSH 端口 %d/tcp 放行规则存在", sshPort), nil
	}
	if dryRun {
		return false, fmt.Sprintf("防火墙当前未启用，将自动放行 SSH 端口 %d/tcp", sshPort), nil
	}
	switch backend {
	case "ufw":
		res := a.run(ctx, "ufw", "allow", fmt.Sprintf("%d/tcp", sshPort))
		if !a.fwMutationOK(res) {
			return false, "", newFwError(500, "自动放行 SSH 端口失败："+fwFirstLine(res.Stderr, res.Err, res.Stdout), nil)
		}
		a.fwBumpCache()
		a.audit("shield-firewall", fmt.Sprintf("自动放行 SSH 端口 %d/tcp（防火墙未启用保护）", sshPort), "", "", map[string]any{
			"backend": "ufw", "port": sshPort, "protocol": "tcp", "auto": true,
		})
		return true, fmt.Sprintf("防火墙当前未启用，已自动放行 SSH 端口 %d/tcp", sshPort), nil
	case "firewalld":
		res := a.run(ctx, "firewall-cmd", "--permanent", fmt.Sprintf("--add-port=%d/tcp", sshPort))
		if !a.fwMutationOK(res) {
			return false, "", newFwError(500, "自动放行 SSH 端口失败："+fwFirstLine(res.Stderr, res.Err, res.Stdout), nil)
		}
		if !a.fwIsFake() {
			_ = a.run(ctx, "firewall-cmd", "--reload")
		}
		a.fwBumpCache()
		a.audit("shield-firewall", fmt.Sprintf("自动放行 SSH 端口 %d/tcp（防火墙未启用保护）", sshPort), "", "", map[string]any{
			"backend": "firewalld", "port": sshPort, "protocol": "tcp", "auto": true,
		})
		return true, fmt.Sprintf("防火墙当前未启用，已自动放行 SSH 端口 %d/tcp", sshPort), nil
	}
	return false, "", nil
}

/* ------------------------------ ufw apply ------------------------------ */

// fwUfwPortArg renders the ufw port clause for shorthand rules.
func fwUfwPortProto(port, proto string) string {
	if proto == "tcp" || proto == "udp" {
		return port + "/" + proto
	}
	return port
}

// fwUfwAddArgs builds the argv for adding a ufw rule.
func fwUfwAddArgs(n normalizedRule) []string {
	args := []string{n.Action}
	if n.Port == "" {
		if !fromCoversAll(n.From) {
			args = append(args, "from", n.From)
		}
		if n.Comment != "" {
			args = append(args, "comment", n.Comment)
		}
		return args
	}
	if fromCoversAll(n.From) {
		args = append(args, fwUfwPortProto(n.Port, n.Protocol))
	} else {
		args = append(args, "from", n.From, "to", "any", "port", n.Port)
		if n.Protocol == "tcp" || n.Protocol == "udp" {
			args = append(args, "proto", n.Protocol)
		}
	}
	if n.Comment != "" {
		args = append(args, "comment", n.Comment)
	}
	return args
}

// fwUfwAddArgsList expands a rule into one or more ufw argument lists.
// Comma-separated port lists with a source restriction are expanded because
// older ufw versions reject lists in the `to any port` syntax.
func fwUfwAddArgsList(n normalizedRule) [][]string {
	if n.Port == "" || fromCoversAll(n.From) || !strings.Contains(n.Port, ",") {
		return [][]string{fwUfwAddArgs(n)}
	}
	out := make([][]string, 0, len(strings.Split(n.Port, ",")))
	for _, p := range strings.Split(n.Port, ",") {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		sub := n
		sub.Port = p
		out = append(out, fwUfwAddArgs(sub))
	}
	if len(out) == 0 {
		return [][]string{fwUfwAddArgs(n)}
	}
	return out
}

func (a *App) fwApplyUFWAdd(ctx context.Context, n normalizedRule) error {
	for _, args := range fwUfwAddArgsList(n) {
		res := a.run(ctx, "ufw", args...)
		if !a.fwMutationOK(res) {
			return newFwError(500, "添加防火墙规则失败："+fwFirstLine(res.Stderr, res.Err, res.Stdout), nil)
		}
	}
	return nil
}

/* ------------------------------ firewalld apply ------------------------------ */

func fwFwdPortToken(portSpec, proto string) string {
	return strings.ReplaceAll(portSpec, ":", "-") + "/" + proto
}

func fwFwdFamilyFor(from string) string {
	if ip := net.ParseIP(strings.TrimSpace(from)); ip != nil && ip.To4() == nil {
		return "ipv6"
	}
	return "ipv4"
}

func fwFwdRichRule(action string, family, from, portSpec, proto string) string {
	parts := []string{"rule"}
	if family != "" {
		parts = append(parts, fmt.Sprintf(`family="%s"`, family))
	}
	if from != "" && !strings.EqualFold(from, "any") {
		parts = append(parts, fmt.Sprintf(`source address="%s"`, from))
	}
	if portSpec != "" {
		p := strings.ReplaceAll(portSpec, ":", "-")
		parts = append(parts, fmt.Sprintf(`port port="%s" protocol="%s"`, p, proto))
	}
	verb := "accept"
	if action == "deny" {
		verb = "drop"
	}
	parts = append(parts, verb)
	return strings.Join(parts, " ")
}

// fwFirewalldAddOps returns the --permanent operations (without the leading
// firewall-cmd) needed to add a rule.
func fwFirewalldAddOps(n normalizedRule) []string {
	ops := make([]string, 0, 4)
	protos := []string{n.Protocol}
	if n.Protocol == "any" && n.Port != "" {
		protos = []string{"tcp", "udp"}
	}
	if n.Port == "" {
		if fromCoversAll(n.From) {
			switch n.Action {
			case "deny":
				ops = append(ops, fmt.Sprintf(`--add-rich-rule=rule family="ipv4" drop`))
				ops = append(ops, fmt.Sprintf(`--add-rich-rule=rule family="ipv6" drop`))
			default:
				ops = append(ops, fmt.Sprintf(`--add-rich-rule=rule family="ipv4" accept`))
				ops = append(ops, fmt.Sprintf(`--add-rich-rule=rule family="ipv6" accept`))
			}
			return ops
		}
		ops = append(ops, fmt.Sprintf(`--add-rich-rule=%s`, fwFwdRichRule(n.Action, fwFwdFamilyFor(n.From), n.From, "", "")))
		return ops
	}
	ports := strings.Split(n.Port, ",")
	for _, p := range ports {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		for _, proto := range protos {
			if fromCoversAll(n.From) {
				if n.Action == "allow" {
					// --add-port always accepts; use it for unrestricted allows.
					ops = append(ops, "--add-port="+fwFwdPortToken(p, proto))
					continue
				}
				// deny/reject needs a rich rule (covers both address families).
				ops = append(ops, "--add-rich-rule="+fwFwdRichRule(n.Action, "ipv4", "", p, proto))
				ops = append(ops, "--add-rich-rule="+fwFwdRichRule(n.Action, "ipv6", "", p, proto))
				continue
			}
			rich := fwFwdRichRule(n.Action, fwFwdFamilyFor(n.From), n.From, p, proto)
			ops = append(ops, "--add-rich-rule="+rich)
		}
	}
	return ops
}

func (a *App) fwApplyFirewalldAdd(ctx context.Context, n normalizedRule) error {
	ops := fwFirewalldAddOps(n)
	if len(ops) == 0 {
		return newFwError(400, "无法生成 firewalld 规则", nil)
	}
	for _, op := range ops {
		res := a.run(ctx, "firewall-cmd", "--permanent", op)
		if !a.fwMutationOK(res) {
			return newFwError(500, "添加防火墙规则失败："+fwFirstLine(res.Stderr, res.Err, res.Stdout), nil)
		}
	}
	res := a.run(ctx, "firewall-cmd", "--reload")
	if !a.fwMutationOK(res) {
		return newFwError(500, "重载 firewalld 失败："+fwFirstLine(res.Stderr, res.Err, res.Stdout), nil)
	}
	return nil
}

/* ------------------------------ delete rule ------------------------------ */

// fwDeleteRule removes a rule by ID (or by rule spec string accepted as ID).
func (a *App) fwDeleteRule(ctx context.Context, req RuleRequest) (RuleDeleteResult, error) {
	if a == nil {
		return RuleDeleteResult{}, newFwError(503, "插件未初始化", nil)
	}
	id, spec := req.deleteIdentity()
	if id == "" && strings.TrimSpace(spec.Action) == "" && strings.TrimSpace(spec.Port) == "" {
		return RuleDeleteResult{}, newFwError(400, "缺少规则 ID", nil)
	}
	backend := a.fwDetectBackend(ctx)
	switch backend {
	case "ufw", "firewalld":
	case "nftables", "iptables":
		return RuleDeleteResult{}, newFwError(400, "当前防火墙后端（"+backend+"）为只读，无法删除规则", map[string]any{"backend": backend})
	default:
		return RuleDeleteResult{}, newFwError(400, "未检测到可写的防火墙（ufw/firewalld）", map[string]any{"backend": backend})
	}
	current := a.fwRulesFresh(ctx)
	var target *FirewallRule
	for i := range current.Rules {
		if current.Rules[i].ID == id {
			target = &current.Rules[i]
			break
		}
	}
	if target == nil {
		// The rule may have been created in this session but not yet visible
		// in the backend snapshot (e.g. fake runner static output). Fall back
		// to deleting by the supplied rule spec.
		if strings.TrimSpace(spec.Action) != "" || strings.TrimSpace(spec.Port) != "" {
			if err := a.fwDeleteBySpec(ctx, backend, spec); err != nil {
				return RuleDeleteResult{}, err
			}
			a.fwBumpCache()
			a.audit("shield-firewall", fmt.Sprintf("删除防火墙规则：%s %s/%s 来源 %s", spec.Action, spec.Port, spec.Protocol, spec.From), "", "", map[string]any{
				"backend": backend, "id": id, "action": spec.Action, "protocol": spec.Protocol, "port": spec.Port, "from": spec.From, "bySpec": true,
			})
			updated := a.fwRulesFresh(ctx)
			out := make([]FirewallRule, 0, len(updated.Rules))
			for _, r := range updated.Rules {
				if (id != "" && r.ID == id) || (fwRuleMatchesReq(r, normalizedRule{Action: strings.ToLower(strings.TrimSpace(spec.Action)), Protocol: strings.ToLower(strings.TrimSpace(spec.Protocol)), Port: normalizePortList(spec.Port), From: func() string {
					f, _, _ := ValidateFromSpec(spec.From)
					return f
				}()})) {
					continue
				}
				out = append(out, r)
			}
			updated.Rules = out
			return RuleDeleteResult{OK: true, Rules: updated.Rules, Message: "规则已删除", Backend: backend}, nil
		}
		return RuleDeleteResult{}, newFwError(404, "未找到指定规则："+id, nil)
	}
	switch backend {
	case "ufw":
		num := target.ufwNum
		if num <= 0 {
			num, _ = strconv.Atoi(strings.TrimPrefix(id, "ufw-"))
		}
		if num > 0 {
			res := a.run(ctx, "ufw", "--force", "delete", strconv.Itoa(num))
			if !a.fwMutationOK(res) {
				return RuleDeleteResult{}, newFwError(500, "删除防火墙规则失败："+fwFirstLine(res.Stderr, res.Err, res.Stdout), nil)
			}
		} else {
			// No numeric index available (verbose-only output): delete by rule spec.
			if err := a.fwDeleteBySpec(ctx, backend, RuleRequest{
				Action: target.Action, Protocol: target.Protocol, Port: target.Port, From: target.From,
			}); err != nil {
				return RuleDeleteResult{}, err
			}
		}
	case "firewalld":
		kind := target.fwdKind
		val := target.fwdValue
		if kind == "" {
			switch {
			case strings.HasPrefix(target.Raw, "port="):
				kind, val = "port", strings.TrimPrefix(target.Raw, "port=")
			case strings.HasPrefix(target.Raw, "service="):
				kind, val = "service", strings.TrimPrefix(target.Raw, "service=")
			case strings.HasPrefix(target.Raw, "rule "):
				kind, val = "rich", target.Raw
			}
		}
		var args []string
		switch kind {
		case "port":
			args = []string{"--permanent", "--remove-port=" + val}
		case "service":
			args = []string{"--permanent", "--remove-service=" + val}
		case "rich":
			args = []string{"--permanent", "--remove-rich-rule=" + val}
		default:
			return RuleDeleteResult{}, newFwError(400, "无法识别要删除的 firewalld 规则", nil)
		}
		res := a.run(ctx, "firewall-cmd", args...)
		if !a.fwMutationOK(res) {
			return RuleDeleteResult{}, newFwError(500, "删除防火墙规则失败："+fwFirstLine(res.Stderr, res.Err, res.Stdout), nil)
		}
		if kind == "rich" && fromCoversAll(target.From) && strings.Contains(val, `family="ipv4"`) {
			// Unrestricted deny/limit rich rules are added for both families.
			other := strings.Replace(val, `family="ipv4"`, `family="ipv6"`, 1)
			_ = a.run(ctx, "firewall-cmd", "--permanent", "--remove-rich-rule="+other)
		}
		if r := a.run(ctx, "firewall-cmd", "--reload"); !a.fwMutationOK(r) {
			return RuleDeleteResult{}, newFwError(500, "重载 firewalld 失败："+fwFirstLine(r.Stderr, r.Err, r.Stdout), nil)
		}
	}
	a.fwBumpCache()
	a.audit("shield-firewall", fmt.Sprintf("删除防火墙规则：%s %s/%s 来源 %s", target.Action, target.Port, target.Protocol, target.From), "", "", map[string]any{
		"backend":  backend,
		"id":       target.ID,
		"action":   target.Action,
		"protocol": target.Protocol,
		"port":     target.Port,
		"from":     target.From,
		"comment":  target.Comment,
		"raw":      target.Raw,
	})
	updated := a.fwRulesFresh(ctx)
	filtered := make([]FirewallRule, 0, len(updated.Rules))
	for _, r := range updated.Rules {
		if r.ID == id {
			continue
		}
		filtered = append(filtered, r)
	}
	updated.Rules = filtered
	return RuleDeleteResult{OK: true, Rules: updated.Rules, Message: "规则已删除", Backend: backend}, nil
}

// fwDeleteBySpec deletes a rule using its action/protocol/port/from spec
// instead of a backend rule ID. Used as a fallback when the rule list does not
// expose the freshly created rule (e.g. fake mode static output).
func (a *App) fwDeleteBySpec(ctx context.Context, backend string, spec RuleRequest) error {
	if strings.TrimSpace(spec.Action) == "" {
		return newFwError(400, "缺少规则 ID 且无足够规则信息可用于删除", nil)
	}
	n, err := normalizeRuleRequest(RuleRequest{
		Action:   spec.Action,
		Protocol: spec.Protocol,
		Port:     spec.Port,
		From:     spec.From,
		Comment:  "",
	})
	if err != nil {
		return err
	}
	switch backend {
	case "ufw":
		for _, ruleArgs := range fwUfwAddArgsList(n) {
			args := append([]string{"--force", "delete"}, ruleArgs...)
			res := a.run(ctx, "ufw", args...)
			if !a.fwMutationOK(res) {
				return newFwError(500, "删除防火墙规则失败："+fwFirstLine(res.Stderr, res.Err, res.Stdout), nil)
			}
		}
	case "firewalld":
		ops := fwFirewalldAddOps(n)
		for _, op := range ops {
			removeOp := strings.Replace(op, "--add-", "--remove-", 1)
			res := a.run(ctx, "firewall-cmd", "--permanent", removeOp)
			if !a.fwMutationOK(res) {
				return newFwError(500, "删除防火墙规则失败："+fwFirstLine(res.Stderr, res.Err, res.Stdout), nil)
			}
		}
		if r := a.run(ctx, "firewall-cmd", "--reload"); !a.fwMutationOK(r) {
			return newFwError(500, "重载 firewalld 失败："+fwFirstLine(r.Stderr, r.Err, r.Stdout), nil)
		}
	default:
		return newFwError(400, "当前防火墙后端不支持删除规则", nil)
	}
	return nil
}

/* ------------------------------ enable / disable ------------------------------ */

// fwEnable enables the firewall after checking the SSH port is allowed.
func (a *App) fwEnable(ctx context.Context, force bool) (map[string]any, error) {
	backend := a.fwDetectBackend(ctx)
	if backend == "nftables" || backend == "iptables" || backend == "none" {
		return nil, newFwError(400, "未检测到可启用的系统防火墙（ufw/firewalld），当前后端："+backend, map[string]any{"backend": backend})
	}
	sshPort := a.sshdPort(ctx)
	st := a.fwStatusFresh(ctx)
	if st.Active {
		return map[string]any{
			"ok":      true,
			"enabled": true,
			"active":  true,
			"message": "防火墙已处于启用状态",
			"backend": backend,
		}, nil
	}
	switch backend {
	case "ufw":
		rules := a.fwUFWRules(ctx)
		if !fwRuleAllowsSSHExplicit(rules, sshPort) && !force {
			return nil, newFwError(409,
				fmt.Sprintf("启用防火墙前请先放行 SSH 端口 %d", sshPort),
				map[string]any{"sshPort": sshPort})
		}
		res := a.run(ctx, "ufw", "--force", "enable")
		if !a.fwMutationOK(res) {
			return nil, newFwError(500, "启用防火墙失败："+fwFirstLine(res.Stderr, res.Err, res.Stdout), nil)
		}
	case "firewalld":
		if !st.SSHAllowed && !force {
			return nil, newFwError(409,
				fmt.Sprintf("启用防火墙前请先放行 SSH 端口 %d", sshPort),
				map[string]any{"sshPort": sshPort})
		}
		if !a.fwIsFake() {
			res := a.run(ctx, "systemctl", "enable", "--now", "firewalld")
			if !a.fwMutationOK(res) {
				return nil, newFwError(500, "启用 firewalld 失败："+fwFirstLine(res.Stderr, res.Err, res.Stdout), nil)
			}
		}
	}
	a.fwBumpCache()
	a.audit("shield-firewall", "启用系统防火墙", "", "", map[string]any{
		"backend": backend, "sshPort": sshPort, "force": force,
	})
	return map[string]any{
		"ok":      true,
		"enabled": true,
		"message": fmt.Sprintf("防火墙已启用（SSH 端口 %d/%s）", sshPort, "tcp"),
		"sshPort": sshPort,
		"backend": backend,
	}, nil
}

// fwDisable disables the firewall. confirm must be true.
func (a *App) fwDisable(ctx context.Context, confirm bool) (map[string]any, error) {
	if !confirm {
		return nil, newFwError(400, "禁用防火墙将暴露全部端口，请传 confirm:true 确认", nil)
	}
	backend := a.fwDetectBackend(ctx)
	if backend == "nftables" || backend == "iptables" || backend == "none" {
		return nil, newFwError(400, "未检测到可禁用的系统防火墙（ufw/firewalld），当前后端："+backend, map[string]any{"backend": backend})
	}
	switch backend {
	case "ufw":
		res := a.run(ctx, "ufw", "disable")
		if !a.fwMutationOK(res) {
			return nil, newFwError(500, "禁用防火墙失败："+fwFirstLine(res.Stderr, res.Err, res.Stdout), nil)
		}
	case "firewalld":
		if !a.fwIsFake() {
			res := a.run(ctx, "systemctl", "disable", "--now", "firewalld")
			if !a.fwMutationOK(res) {
				return nil, newFwError(500, "禁用 firewalld 失败："+fwFirstLine(res.Stderr, res.Err, res.Stdout), nil)
			}
		}
	}
	a.fwBumpCache()
	a.audit("shield-firewall", "禁用系统防火墙", "", "", map[string]any{"backend": backend})
	return map[string]any{
		"ok":      true,
		"enabled": false,
		"message": "防火墙已禁用，所有端口将直接暴露",
		"backend": backend,
	}, nil
}

/* ------------------------------ templates ------------------------------ */

// fwApplyTemplate creates a rule from a built-in template.
func (a *App) fwApplyTemplate(ctx context.Context, templateID, from, comment string, force, dryRun bool) (RuleAddResult, error) {
	tpl, ok := firewallTemplateByID(templateID)
	if !ok {
		return RuleAddResult{}, newFwError(404, "未找到防火墙模板："+templateID, nil)
	}
	port := tpl.Port
	fromVal := strings.TrimSpace(from)
	if tpl.ID == "allow-ip-ssh" {
		port = strconv.Itoa(a.sshdPort(ctx))
		if fromVal == "" {
			return RuleAddResult{}, newFwError(400, "该模板需要指定 IP 地址（请传 from 或 ip）", nil)
		}
		if f, _, err := ValidateFromSpec(fromVal); err != nil || f == "any" {
			return RuleAddResult{}, newFwError(400, "请指定允许访问 SSH 的具体 IP 或 CIDR", nil)
		}
	}
	cmt := strings.TrimSpace(comment)
	if cmt == "" {
		cmt = tpl.Name
	}
	req := RuleRequest{
		Action:   tpl.Action,
		Protocol: tpl.Proto,
		Port:     port,
		From:     fromVal,
		Comment:  cmt,
		Force:    force,
		DryRun:   dryRun,
	}
	res, err := a.fwAddRule(ctx, req)
	if err != nil {
		return RuleAddResult{}, err
	}
	res.Message = "已应用模板「" + tpl.Name + "」：" + res.Message
	return res, nil
}

/* ------------------------------ blocklist ------------------------------ */

// BlocklistEntry is one row of ss_blocklist.
type BlocklistEntry struct {
	ID         string `json:"id"`
	IP         string `json:"ip"`
	Reason     string `json:"reason"`
	Source     string `json:"source"`
	Permanent  bool   `json:"permanent"`
	ExpiresAt  string `json:"expiresAt"`
	CreatedAt  string `json:"createdAt"`
	ReleasedAt string `json:"releasedAt"`
	Active     bool   `json:"active"`
	Status     string `json:"status"`
}

// BlocklistResult is the response of GET /firewall/blocklist.
type BlocklistResult struct {
	Items  []BlocklistEntry `json:"items"`
	Total  int              `json:"total"`
	Active int              `json:"active"`
}

func fwBlocklistStatus(e BlocklistEntry, now string) string {
	if e.ReleasedAt != "" {
		return "released"
	}
	if !e.Permanent && e.ExpiresAt != "" && e.ExpiresAt <= now {
		return "expired"
	}
	return "active"
}

// fwListBlocklist returns all ss_blocklist rows (active first, newest first).
func (a *App) fwListBlocklist(ctx context.Context) (BlocklistResult, error) {
	res := BlocklistResult{Items: make([]BlocklistEntry, 0)}
	if a == nil || a.db == nil {
		return res, nil
	}
	rows, err := a.db.QueryContext(ctx, `SELECT id, ip, reason, source, permanent, expires_at, created_at, released_at FROM ss_blocklist ORDER BY CASE WHEN released_at='' THEN 0 ELSE 1 END, created_at DESC`)
	if err != nil {
		return res, err
	}
	defer rows.Close()
	now := nowISO()
	var active, expired int
	for rows.Next() {
		var e BlocklistEntry
		var perm int
		if err := rows.Scan(&e.ID, &e.IP, &e.Reason, &e.Source, &perm, &e.ExpiresAt, &e.CreatedAt, &e.ReleasedAt); err != nil {
			return res, err
		}
		e.Permanent = perm != 0
		e.Active = e.ReleasedAt == ""
		e.Status = fwBlocklistStatus(e, now)
		if e.Status == "active" {
			active++
		} else if e.Status == "expired" {
			expired++
		}
		res.Items = append(res.Items, e)
	}
	if err := rows.Err(); err != nil {
		return res, err
	}
	res.Total = len(res.Items)
	res.Active = active
	_ = expired
	return res, nil
}

// fwActiveBlock returns the active ss_blocklist entry for ip, if any.
func (a *App) fwActiveBlock(ctx context.Context, ip string) (BlocklistEntry, bool, error) {
	if a == nil || a.db == nil {
		return BlocklistEntry{}, false, nil
	}
	rows, err := a.db.QueryContext(ctx, `SELECT id, ip, reason, source, permanent, expires_at, created_at, released_at FROM ss_blocklist WHERE ip=? AND released_at='' ORDER BY created_at DESC LIMIT 1`, ip)
	if err != nil {
		return BlocklistEntry{}, false, err
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return BlocklistEntry{}, false, err
		}
		return BlocklistEntry{}, false, nil
	}
	var e BlocklistEntry
	var perm int
	if err := rows.Scan(&e.ID, &e.IP, &e.Reason, &e.Source, &perm, &e.ExpiresAt, &e.CreatedAt, &e.ReleasedAt); err != nil {
		return BlocklistEntry{}, false, err
	}
	e.Permanent = perm != 0
	e.Active = true
	e.Status = "active"
	return e, true, rows.Err()
}

func (a *App) fwInsertBlock(ctx context.Context, ip, reason, source string, permanent bool, minutes int) (BlocklistEntry, error) {
	now := nowISO()
	e := BlocklistEntry{
		ID:        newID("blk"),
		IP:        ip,
		Reason:    reason,
		Source:    source,
		Permanent: permanent,
		CreatedAt: now,
		Active:    true,
		Status:    "active",
	}
	if !permanent {
		if minutes <= 0 {
			minutes = 60
		}
		e.ExpiresAt = time.Now().UTC().Add(time.Duration(minutes) * time.Minute).Format("2006-01-02T15:04:05.000Z")
	}
	if a == nil || a.db == nil {
		return e, fmt.Errorf("数据库不可用")
	}
	perm := 0
	if permanent {
		perm = 1
	}
	if _, err := a.db.ExecContext(ctx, `INSERT INTO ss_blocklist(id, ip, reason, source, permanent, expires_at, created_at, released_at) VALUES(?,?,?,?,?,?,?,?)`,
		e.ID, e.IP, e.Reason, e.Source, perm, e.ExpiresAt, e.CreatedAt, ""); err != nil {
		return BlocklistEntry{}, err
	}
	return e, nil
}

// fwHasBlockAlert reports whether an ip_blocked alert already exists for a
// blocklist entry (prevents duplicate alerts on repeated block calls).
func (a *App) fwHasBlockAlert(ctx context.Context, refID string) bool {
	if a == nil || a.db == nil || refID == "" {
		return false
	}
	rows, err := a.db.QueryContext(ctx, `SELECT COUNT(*) FROM ss_alerts WHERE kind='ip_blocked' AND ref_id=?`, refID)
	if err != nil {
		return false
	}
	defer rows.Close()
	if rows.Next() {
		var n int
		if err := rows.Scan(&n); err == nil {
			return n > 0
		}
	}
	return false
}

// fwValidBlockIP validates an IP for blocking: must parse and must not be a
// loopback/unspecified/link-local/multicast address or one of our own IPs.
func (a *App) fwValidBlockIP(ip string) (string, error) {
	s := strings.TrimSpace(ip)
	parsed := net.ParseIP(s)
	if parsed == nil {
		return "", newFwError(400, "无效的 IP 地址："+s, nil)
	}
	if parsed.IsLoopback() || parsed.IsUnspecified() || parsed.IsMulticast() || parsed.IsLinkLocalUnicast() {
		return "", newFwError(400, "不能封禁回环、未指定、链路本地或组播地址："+s, nil)
	}
	canonical := parsed.String()
	if a != nil {
		info := a.osInfo()
		for _, own := range info.IPs {
			if oi := net.ParseIP(strings.TrimSpace(own)); oi != nil && oi.Equal(parsed) {
				return "", newFwError(400, "不能封禁本机 IP："+canonical, nil)
			}
		}
	}
	return canonical, nil
}

/* ------------------------------ sentinel block / unblock ------------------------------ */

// firewallBlockIP blocks an IP at the host firewall/fail2ban layer and records
// it in ss_blocklist plus an ip_blocked alert. It is used by SSH management
// (source "ssh"), scan detection (source "scan"), intrusion response and the
// firewall blocklist API.
func (a *App) firewallBlockIP(ctx context.Context, ip string, permanent bool, minutes int, reason, source string) error {
	if a == nil {
		return fmt.Errorf("插件未初始化")
	}
	ipStr, err := a.fwValidBlockIP(ip)
	if err != nil {
		return err
	}
	source = strings.TrimSpace(source)
	if source == "" {
		source = "manual"
	}
	reason = strings.TrimSpace(reason)
	mechanism := ""
	// 1) fail2ban sshd jail for SSH-sourced blocks (only blocks sshd).
	if strings.EqualFold(source, "ssh") {
		st := a.run(ctx, "fail2ban-client", "status", "sshd")
		if st.ExitCode == 0 {
			res := a.run(ctx, "fail2ban-client", "set", "sshd", "banip", ipStr)
			if a.fwMutationOK(res) {
				mechanism = "fail2ban"
			}
		}
	}
	// 2) Firewall fallback: ufw insert deny / firewalld rich drop.
	if mechanism == "" {
		backend := a.fwDetectBackend(ctx)
		switch backend {
		case "ufw":
			res := a.run(ctx, "ufw", "insert", "1", "deny", "from", ipStr, "to", "any", "comment", "nebula-shield")
			if a.fwMutationOK(res) {
				mechanism = "ufw"
			}
		case "firewalld":
			family := "ipv4"
			if p := net.ParseIP(ipStr); p != nil && p.To4() == nil {
				family = "ipv6"
			}
			rich := fmt.Sprintf(`rule family="%s" source address="%s" drop`, family, ipStr)
			res := a.run(ctx, "firewall-cmd", "--permanent", "--add-rich-rule="+rich)
			if a.fwMutationOK(res) {
				if r := a.run(ctx, "firewall-cmd", "--reload"); a.fwMutationOK(r) {
					mechanism = "firewalld"
				}
			}
		}
	}
	if mechanism == "" {
		return newFwError(503, "未检测到可写的防火墙（ufw/firewalld）", nil)
	}
	a.fwBumpCache()
	// 3) Persist in ss_blocklist (if not already active).
	entry, active, err := a.fwActiveBlock(ctx, ipStr)
	if err != nil {
		return fmt.Errorf("读取封禁列表失败：%w", err)
	}
	if !active {
		entry, err = a.fwInsertBlock(ctx, ipStr, reason, source, permanent, minutes)
		if err != nil {
			return fmt.Errorf("写入封禁记录失败：%w", err)
		}
	}
	// 4) Alert (skip if this blocklist entry already produced one).
	if !a.fwHasBlockAlert(ctx, entry.ID) {
		title := fmt.Sprintf("封禁 IP %s（来源 %s）", ipStr, source)
		if reason != "" {
			title = fmt.Sprintf("封禁 IP %s（来源 %s：%s）", ipStr, source, reason)
		}
		detail := fmt.Sprintf("封禁方式：%s；永久：%v", mechanism, permanent || entry.Permanent)
		if !permanent && !entry.Permanent && entry.ExpiresAt != "" {
			detail += "；到期时间：" + entry.ExpiresAt
		}
		if reason != "" {
			detail += "；原因：" + reason
		}
		a.alert(ctx, "ip_blocked", "medium", title, detail, source, entry.ID)
	}
	a.audit("shield-firewall", "封禁 IP "+ipStr+"（来源 "+source+"）", "", "", map[string]any{
		"ip":        ipStr,
		"permanent": permanent,
		"minutes":   minutes,
		"reason":    reason,
		"source":    source,
		"mechanism": mechanism,
		"existing":  active,
	})
	return nil
}

// firewallUnblockIP reverses firewallBlockIP and releases active ss_blocklist
// rows for the IP.
func (a *App) firewallUnblockIP(ctx context.Context, ip string) error {
	if a == nil {
		return fmt.Errorf("插件未初始化")
	}
	s := strings.TrimSpace(ip)
	parsed := net.ParseIP(s)
	if parsed == nil {
		return newFwError(400, "无效的 IP 地址："+s, nil)
	}
	ipStr := parsed.String()
	// fail2ban sshd jail (ignore errors: jail may not exist).
	_ = a.run(ctx, "fail2ban-client", "set", "sshd", "unbanip", ipStr)
	backend := a.fwDetectBackend(ctx)
	switch backend {
	case "ufw":
		// Try the rule spec first; ufw matches rules regardless of insertion.
		_ = a.run(ctx, "ufw", "--force", "delete", "deny", "from", ipStr, "to", "any")
		// Fallback: numbered delete for deny rules sourced from this IP.
		out := a.run(ctx, "ufw", "status", "numbered")
		rules := ParseUFWRulesNumbered(out.Stdout)
		nums := make([]int, 0)
		for _, r := range rules {
			if r.Action == "deny" && strings.EqualFold(parseUFWFromSpec(r.From), ipStr) && r.Port == "" {
				nums = append(nums, r.Number)
			}
		}
		sort.Sort(sort.Reverse(sort.IntSlice(nums)))
		for _, n := range nums {
			_ = a.run(ctx, "ufw", "--force", "delete", strconv.Itoa(n))
		}
	case "firewalld":
		family := "ipv4"
		if parsed.To4() == nil {
			family = "ipv6"
		}
		rich := fmt.Sprintf(`rule family="%s" source address="%s" drop`, family, ipStr)
		_ = a.run(ctx, "firewall-cmd", "--permanent", "--remove-rich-rule="+rich)
		_ = a.run(ctx, "firewall-cmd", "--reload")
	}
	if a.db != nil {
		if _, err := a.db.ExecContext(ctx, `UPDATE ss_blocklist SET released_at=? WHERE ip=? AND released_at=''`, nowISO(), ipStr); err != nil {
			return fmt.Errorf("更新封禁记录失败：%w", err)
		}
	}
	a.fwBumpCache()
	a.audit("shield-firewall", "解封 IP "+ipStr, "", "", map[string]any{
		"ip":     ipStr,
		"source": "firewall",
	})
	return nil
}

// releaseExpiredBlocks unblocks temporary ss_blocklist entries whose
// expires_at has passed. It is safe to call from a periodic background ticker
// (and opportunistically elsewhere); returns the number of released entries.
func (a *App) releaseExpiredBlocks(ctx context.Context) int {
	if a == nil || a.db == nil {
		return 0
	}
	now := nowISO()
	rows, err := a.db.QueryContext(ctx, `SELECT ip FROM ss_blocklist WHERE released_at='' AND permanent=0 AND expires_at!='' AND expires_at<=?`, now)
	if err != nil {
		return 0
	}
	ips := make([]string, 0)
	for rows.Next() {
		var ip string
		if err := rows.Scan(&ip); err == nil && strings.TrimSpace(ip) != "" {
			ips = append(ips, ip)
		}
	}
	_ = rows.Close()
	released := 0
	for _, ip := range ips {
		if err := a.firewallUnblockIP(ctx, ip); err == nil {
			released++
		}
	}
	return released
}
