package wenyubots

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/url"
	"path"
	"regexp"
	"strings"
	"time"
)

// Action is a proposed side effect evaluated by the policy engine.
type Action struct {
	Kind   string   `json:"kind"`
	BotID  string   `json:"botId,omitempty"`
	HostID string   `json:"hostId,omitempty"`
	Path   string   `json:"path,omitempty"`
	URL    string   `json:"url,omitempty"`
	Tool   string   `json:"tool,omitempty"`
	Argv   []string `json:"argv,omitempty"`
}

// Decision is the outcome of PolicyEngine.Check.
type Decision struct {
	Effect string `json:"effect"` // allow | ask | deny
	Risk   string `json:"risk"`   // low | medium | high | deny
	RuleID string `json:"ruleId"`
	NeedID string `json:"needId"`
	Reason string `json:"reason"`
}

// DispatchRef identifies the dispatch (and its bot/chat/run/task/workspace/host
// scope) on whose behalf an action is requested.
type DispatchRef struct {
	ID          string `json:"id"`
	BotID       string `json:"botId"`
	ChatID      string `json:"chatId"`
	RunID       string `json:"runId"`
	TaskID      string `json:"taskId"`
	WorkspaceID string `json:"workspaceId"`
	HostID      string `json:"hostId"`
}

// ApprovalRule maps a row of wy_approval_rules.
type ApprovalRule struct {
	ID          string `json:"id"`
	OwnerID     string `json:"ownerId"`
	BotID       string `json:"botId"`
	HostID      string `json:"hostId"`
	WorkspaceID string `json:"workspaceId"`
	Kind        string `json:"kind"`
	PatternJSON string `json:"patternJson,omitempty"`
	PatternHash string `json:"patternHash"`
	Risk        string `json:"risk"`
	TTLMs       int64  `json:"ttlMs"`
	MaxUses     int    `json:"maxUses"`
	Uses        int    `json:"uses"`
	CreatedBy   string `json:"createdBy"`
	CreatedAt   string `json:"createdAt"`
	ExpiresAt   string `json:"expiresAt"`
	RevokedAt   string `json:"revokedAt"`
	LastUsedAt  string `json:"lastUsedAt"`
}

// Pattern returns the parsed argv pattern stored in PatternJSON.
func (r *ApprovalRule) Pattern() []string {
	return w5ParseStringArray(r.PatternJSON)
}

// view renders the API object (pattern as a JSON array, camelCase keys).
func (r *ApprovalRule) view() map[string]any {
	pat := r.Pattern()
	if pat == nil {
		pat = []string{}
	}
	return map[string]any{
		"id":          r.ID,
		"ownerId":     r.OwnerID,
		"botId":       r.BotID,
		"hostId":      r.HostID,
		"workspaceId": r.WorkspaceID,
		"kind":        r.Kind,
		"pattern":     pat,
		"patternHash": r.PatternHash,
		"risk":        r.Risk,
		"ttlMs":       r.TTLMs,
		"maxUses":     r.MaxUses,
		"uses":        r.Uses,
		"createdBy":   r.CreatedBy,
		"createdAt":   r.CreatedAt,
		"expiresAt":   r.ExpiresAt,
		"revokedAt":   r.RevokedAt,
		"lastUsedAt":  r.LastUsedAt,
	}
}

const w5RuleCols = `id, owner_id, bot_id, host_id, workspace_id, kind, pattern_json, pattern_hash, risk, ttl_ms, max_uses, uses, created_by, created_at, expires_at, revoked_at, last_used_at`

func scanApprovalRule(sc interface{ Scan(dest ...any) error }) (*ApprovalRule, error) {
	var r ApprovalRule
	if err := sc.Scan(&r.ID, &r.OwnerID, &r.BotID, &r.HostID, &r.WorkspaceID, &r.Kind, &r.PatternJSON, &r.PatternHash, &r.Risk,
		&r.TTLMs, &r.MaxUses, &r.Uses, &r.CreatedBy, &r.CreatedAt, &r.ExpiresAt, &r.RevokedAt, &r.LastUsedAt); err != nil {
		return nil, err
	}
	return &r, nil
}

// PolicyEngine evaluates proposed actions against command classification and
// approval rules and raises permission needs when human approval is required.
type PolicyEngine struct {
	app *App
}

func newPolicy(app *App) *PolicyEngine {
	return &PolicyEngine{app: app}
}

// ensurePolicy returns the App's policy engine, creating it lazily if needed.
func (a *App) ensurePolicy() *PolicyEngine {
	if a == nil {
		return &PolicyEngine{}
	}
	a.mu.Lock()
	p := a.policy
	if p == nil {
		p = newPolicy(a)
		a.policy = p
	}
	a.mu.Unlock()
	return p
}

/* ---------------- command normalization / hashing ---------------- */

// shellLex is a POSIX-ish lexer supporting single quotes (literal), double
// quotes (backslash escapes for \" \\ \$ \`), backslash escapes outside quotes
// and whitespace-separated tokens. It returns a non-empty suspect reason when
// quoting is incomplete/unparseable or a backslash is dangling.
func shellLex(s string) (tokens []string, suspect string) {
	var out []string
	var cur strings.Builder
	inTok := false
	var quote byte
	i, n := 0, len(s)
	flush := func() {
		if inTok {
			out = append(out, cur.String())
			cur.Reset()
			inTok = false
		}
	}
	for i < n {
		c := s[i]
		if quote == 0 {
			switch c {
			case ' ', '\t', '\n', '\r':
				flush()
				i++
				continue
			case '\'':
				quote = '\''
				inTok = true
				i++
				continue
			case '"':
				quote = '"'
				inTok = true
				i++
				continue
			case '\\':
				if i+1 >= n {
					flush()
					return out, "命令包含无法解析的转义"
				}
				cur.WriteByte(s[i+1])
				inTok = true
				i += 2
				continue
			default:
				cur.WriteByte(c)
				inTok = true
				i++
				continue
			}
		}
		if quote == '\'' {
			if c == '\'' {
				quote = 0
				i++
				continue
			}
			cur.WriteByte(c)
			i++
			continue
		}
		// double quote
		if c == '"' {
			quote = 0
			i++
			continue
		}
		if c == '\\' && i+1 < n {
			next := s[i+1]
			if next == '"' || next == '\\' || next == '$' || next == '`' {
				cur.WriteByte(next)
				i += 2
				continue
			}
		}
		cur.WriteByte(c)
		i++
	}
	if quote != 0 {
		flush()
		return out, "命令包含未闭合的引号"
	}
	flush()
	return out, ""
}

// unquoteToken strips quotes/escapes from one already-tokenized argv element
// and folds runs of whitespace into single spaces.
func unquoteToken(s string) string {
	var b strings.Builder
	var quote byte
	changed := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if quote == 0 {
			switch c {
			case '\'', '"':
				quote = c
				changed = true
				continue
			case '\\':
				if i+1 < len(s) {
					b.WriteByte(s[i+1])
					i++
					changed = true
					continue
				}
			}
			b.WriteByte(c)
			continue
		}
		if quote == '\'' {
			if c == '\'' {
				quote = 0
				changed = true
				continue
			}
			b.WriteByte(c)
			continue
		}
		if c == '"' {
			quote = 0
			changed = true
			continue
		}
		if c == '\\' && i+1 < len(s) {
			next := s[i+1]
			if next == '"' || next == '\\' || next == '$' || next == '`' {
				b.WriteByte(next)
				i++
				changed = true
				continue
			}
		}
		b.WriteByte(c)
	}
	out := b.String()
	if changed || strings.ContainsAny(out, " \t\r\n") {
		out = strings.Join(strings.Fields(out), " ")
	}
	return out
}

// NormalizeCommand lexes, unquotes and whitespace-folds argv. Empty argv
// yields nil. A single raw command string is split into tokens.
func NormalizeCommand(argv []string) []string {
	if len(argv) == 0 {
		return nil
	}
	fold := func(t string) string {
		return strings.Join(strings.Fields(t), " ")
	}
	out := make([]string, 0, len(argv))
	for _, raw := range argv {
		s := strings.TrimSpace(raw)
		if s == "" {
			continue
		}
		toks, suspect := shellLex(s)
		if suspect != "" {
			// Unclear quoting: keep the token as-is (classify will deny it).
			if t := fold(unquoteToken(s)); t != "" {
				out = append(out, t)
			}
			continue
		}
		for _, t := range toks {
			if f := fold(t); f != "" {
				out = append(out, f)
			}
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// PatternHash returns the hex sha256 of the JSON-encoded normalized argv.
func PatternHash(norm []string) string {
	if norm == nil {
		norm = []string{}
	}
	b, err := json.Marshal(norm)
	if err != nil {
		b = []byte("[]")
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func w5DedupeHash(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])[:16]
}

func w5ParseStringArray(raw string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	var arr []any
	if err := json.Unmarshal([]byte(raw), &arr); err != nil {
		return nil
	}
	out := make([]string, 0, len(arr))
	for _, v := range arr {
		if s, ok := v.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func w5AnyStringArray(v any) []string {
	switch t := v.(type) {
	case []string:
		return append([]string(nil), t...)
	case []any:
		out := make([]string, 0, len(t))
		for _, x := range t {
			if s, ok := x.(string); ok {
				out = append(out, s)
			}
		}
		return out
	case string:
		if strings.HasPrefix(strings.TrimSpace(t), "[") {
			return w5ParseStringArray(t)
		}
		if strings.TrimSpace(t) != "" {
			return []string{t}
		}
	}
	return nil
}

/* ---------------- command classification ---------------- */

var sqlDangerRe = regexp.MustCompile(`\bDROP\s+(DATABASE|TABLE|SCHEMA)\b|\bTRUNCATE\b|\bFLUSHALL\b`)

func w5RiskRank(risk string) int {
	switch risk {
	case "deny":
		return 4
	case "high":
		return 3
	case "medium":
		return 2
	case "low":
		return 1
	}
	return 0
}

func w5CmdBase(tok string) string {
	tok = strings.TrimSpace(tok)
	if i := strings.LastIndexAny(tok, `/\`); i >= 0 {
		tok = tok[i+1:]
	}
	return tok
}

// shellLexSuspect re-checks raw argv for quoting problems that the lexer saw.
func w5LexSuspect(argv []string) string {
	if len(argv) == 1 {
		_, s := shellLex(strings.TrimSpace(argv[0]))
		return s
	}
	for _, raw := range argv {
		s := strings.TrimSpace(raw)
		if s == "" {
			continue
		}
		if _, sus := shellLex(s); sus != "" {
			return sus
		}
	}
	return ""
}

// splitSegments splits a token list into simple command segments on ; | && ||
// & and newlines (tokens starting/ending with a separator are split too).
func splitSegments(tokens []string) [][]string {
	var segs [][]string
	var cur []string
	flush := func() {
		if len(cur) > 0 {
			segs = append(segs, cur)
			cur = nil
		}
	}
	for _, tok := range tokens {
		rest := tok
		for rest != "" {
			if rest == "&&" || rest == "||" || rest == ";" || rest == "|" || rest == "&" || rest == "\n" {
				flush()
				break
			}
			if rest[0] == '|' || rest[0] == ';' || rest[0] == '&' {
				flush()
				rest = rest[1:]
				continue
			}
			last := rest[len(rest)-1]
			if last == ';' || last == '|' {
				part := strings.TrimRight(rest[:len(rest)-1], "&")
				if part != "" {
					cur = append(cur, part)
				}
				flush()
				break
			}
			if idx := strings.IndexAny(rest, ";|\n"); idx >= 0 {
				if idx > 0 {
					cur = append(cur, rest[:idx])
				}
				flush()
				rest = rest[idx+1:]
				continue
			}
			cur = append(cur, rest)
			break
		}
	}
	flush()
	return segs
}

// skipCommandPrefix strips leading env assignments and transparent wrappers.
func skipCommandPrefix(seg []string) []string {
	i := 0
	for i < len(seg) {
		t := seg[i]
		if strings.Contains(t, "=") && !strings.HasPrefix(t, "-") {
			name := t[:strings.IndexByte(t, '=')]
			if w5IsEnvName(name) {
				i++
				continue
			}
		}
		switch t {
		case "env", "nohup", "time", "command", "exec", "builtin", "nice":
			i++
			continue
		}
		break
	}
	return seg[i:]
}

var envNameRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func w5IsEnvName(s string) bool { return envNameRe.MatchString(s) }

func w5TrimTarget(t string) string {
	t = strings.TrimSpace(t)
	t = strings.Trim(t, `"'`)
	return t
}

func w5StripTrailingSlash(p string) string {
	for len(p) > 1 && strings.HasSuffix(p, "/") {
		p = p[:len(p)-1]
	}
	return p
}

func w5IsRootTarget(t string) bool {
	t = w5TrimTarget(t)
	if t == "/" || t == "//" || t == "/." || t == "/*" {
		return true
	}
	st := w5StripTrailingSlash(t)
	return st == "/" || st == "/*" || st == "/."
}

func w5IsHomeTarget(t string) bool {
	t = w5TrimTarget(t)
	switch t {
	case "~", "~/", "~/*", "$HOME", "$HOME/", "$HOME/*", "${HOME}", "${HOME}/", "${HOME}/*":
		return true
	}
	st := w5StripTrailingSlash(t)
	switch st {
	case "~", "~/*", "$HOME", "$HOME/*", "${HOME}", "${HOME}/*":
		return true
	}
	return false
}

var systemPathPrefixes = []string{
	"/etc", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/boot", "/var", "/root", "/sys", "/proc", "/dev",
}

func w5IsSystemPath(t string) bool {
	t = w5TrimTarget(t)
	if w5IsRootTarget(t) {
		return true
	}
	st := w5StripTrailingSlash(t)
	for _, p := range systemPathPrefixes {
		if st == p || strings.HasPrefix(st, p+"/") {
			return true
		}
	}
	return false
}

func w5IsBlockDev(t string) bool {
	t = w5TrimTarget(t)
	return strings.HasPrefix(t, "/dev/sd") || strings.HasPrefix(t, "/dev/nvme") ||
		strings.HasPrefix(t, "/dev/vd") || strings.HasPrefix(t, "/dev/hd") ||
		strings.HasPrefix(t, "/dev/mmcblk") || strings.HasPrefix(t, "/dev/dm-")
}

func w5IsSensitivePath(t string) bool {
	low := strings.ToLower(w5TrimTarget(t))
	if low == "" {
		return false
	}
	// Expand leading ~ for matching (patterns are matched as substrings anyway).
	markers := []string{
		"/.ssh/", "/.ssh", "/.aws/", "/.aws", "/etc/shadow", "/etc/gshadow", "/etc/sudoers",
		"/.kube/config", "/.docker/config.json", "/.git-credentials", "/.netrc",
		"/.npmrc", "/.pypirc", "/.config/gh/hosts.yml", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa",
	}
	for _, m := range markers {
		if strings.Contains(low, m) {
			return true
		}
	}
	if strings.Contains(low, "/proc/") && strings.Contains(low, "environ") {
		return true
	}
	if strings.Contains(low, "/.config/gcloud") || strings.Contains(low, "credentials.json") {
		return true
	}
	return false
}

func w5HasShortFlag(args []string, ch byte) bool {
	for _, a := range args {
		if len(a) >= 2 && a[0] == '-' && a[1] != '-' {
			if strings.IndexByte(a[1:], ch) >= 0 {
				return true
			}
		}
	}
	return false
}

func w5HasFlag(args []string, long string, short ...byte) bool {
	for _, a := range args {
		if long != "" && a == long {
			return true
		}
		for _, ch := range short {
			if len(a) >= 2 && a[0] == '-' && a[1] != '-' && strings.IndexByte(a[1:], ch) >= 0 {
				return true
			}
		}
	}
	return false
}

func w5FirstNonFlag(args []string, skipValueFlags ...string) string {
	skip := map[string]bool{}
	for _, f := range skipValueFlags {
		skip[f] = true
	}
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			if i+1 < len(args) {
				return args[i+1]
			}
			return ""
		}
		if strings.HasPrefix(a, "-") {
			if skip[a] && i+1 < len(args) {
				i++
			}
			continue
		}
		return a
	}
	return ""
}

var shellInterpreters = map[string]bool{"sh": true, "bash": true, "zsh": true, "dash": true, "ksh": true, "fish": true, "ash": true, "csh": true, "tcsh": true}

var bannedRulePrefixes = map[string]bool{
	"sh": true, "bash": true, "zsh": true, "dash": true, "ksh": true, "fish": true, "ash": true,
	"eval": true, "xargs": true, "sudo": true, "su": true, "env": true, "command": true, "exec": true,
}

// ClassifyCommand returns the risk level (low|medium|high|deny) and a short
// Chinese reason for a command argv.
func ClassifyCommand(argv []string) (risk string, reason string) {
	if len(argv) == 0 {
		return "deny", "空命令"
	}
	rawJoined := strings.Join(argv, " ")
	low := strings.ToLower(rawJoined)
	if strings.Contains(rawJoined, "$IFS") || strings.Contains(rawJoined, "${IFS}") || strings.Contains(low, "$ifs") {
		return "deny", "命令包含 $IFS 展开"
	}
	if strings.Contains(rawJoined, "$(") || strings.Contains(rawJoined, "`") {
		dangerWords := []string{"curl", "wget", "sh ", "bash", "zsh", "eval", "rm ", "rm\t", "dd ", "mkfs", "nc ", "ncat", "base64", "python", "perl", "node ", "ruby", "php", "sudo", "chmod", "chown", "shutdown", "reboot"}
		for _, w := range dangerWords {
			if strings.Contains(low, w) {
				return "deny", "命令包含命令替换和危险操作"
			}
		}
		return "high", "命令包含命令替换"
	}
	if sus := w5LexSuspect(argv); sus != "" {
		return "deny", sus
	}
	toks := NormalizeCommand(argv)
	if len(toks) == 0 {
		return "deny", "空命令"
	}
	segs := splitSegments(toks)
	if len(segs) == 0 {
		return "deny", "空命令"
	}
	// Detect download | shell pipelines (any earlier curl/wget feeding a shell).
	downloadIdx, shellIdx := -1, -1
	for i, seg := range segs {
		head := skipCommandPrefix(seg)
		if len(head) == 0 {
			continue
		}
		base := w5CmdBase(head[0])
		if base == "curl" || base == "wget" {
			if downloadIdx < 0 {
				downloadIdx = i
			}
		}
		if shellInterpreters[base] {
			if shellIdx < 0 {
				shellIdx = i
			}
		}
	}
	if downloadIdx >= 0 && shellIdx >= 0 && downloadIdx != shellIdx {
		return "deny", "下载内容直接交给 shell 执行"
	}
	worstRisk, worstReason := "low", "低风险命令"
	for _, seg := range segs {
		r, why := classifySegment(seg)
		if w5RiskRank(r) > w5RiskRank(worstRisk) {
			worstRisk, worstReason = r, why
		}
		if worstRisk == "deny" {
			return worstRisk, worstReason
		}
	}
	return worstRisk, worstReason
}

func classifySegment(seg []string) (string, string) {
	// Redirections to block devices in any position.
	for i, a := range seg {
		if a == ">" || a == ">>" {
			if i+1 < len(seg) && w5IsBlockDev(seg[i+1]) {
				return "deny", "向块设备写入数据"
			}
			continue
		}
		if strings.HasPrefix(a, ">") {
			if w5IsBlockDev(strings.TrimLeft(a, ">")) {
				return "deny", "向块设备写入数据"
			}
		}
	}
	head := skipCommandPrefix(seg)
	if len(head) == 0 {
		return "low", "环境变量赋值"
	}
	cmd := w5CmdBase(head[0])
	args := head[1:]
	joinedUpper := strings.ToUpper(strings.Join(head, " "))
	joinedLower := strings.ToLower(strings.Join(head, " "))

	// ---- deny: privilege / account commands ----
	switch cmd {
	case "sudo", "su", "passwd", "usermod", "visudo", "useradd", "userdel", "adduser", "deluser", "chpasswd", "groupadd", "groupdel", "groupmod":
		return "deny", "提权或修改账户命令"
	}

	// ---- deny/high: rm ----
	if cmd == "rm" {
		recursive, force := false, false
		var targets []string
		for _, a := range args {
			if a == "--recursive" {
				recursive = true
				continue
			}
			if a == "--force" {
				force = true
				continue
			}
			if strings.HasPrefix(a, "--") {
				continue
			}
			if strings.HasPrefix(a, "-") && len(a) > 1 {
				fl := a[1:]
				if strings.Trim(fl, "rf") == "" {
					if strings.ContainsRune(fl, 'r') {
						recursive = true
					}
					if strings.ContainsRune(fl, 'f') {
						force = true
					}
				}
				continue
			}
			targets = append(targets, a)
		}
		for _, t := range targets {
			if w5IsRootTarget(t) || w5IsHomeTarget(t) {
				return "deny", "删除根目录或主目录"
			}
			if w5IsSystemPath(t) {
				if recursive && force {
					return "deny", "递归强制删除系统目录"
				}
				return "high", "删除系统目录"
			}
		}
		if recursive && force {
			return "medium", "递归强制删除目录"
		}
		return "medium", "删除文件需确认"
	}

	// ---- deny: filesystem destruction ----
	if strings.HasPrefix(cmd, "mkfs") {
		return "deny", "格式化文件系统"
	}
	switch cmd {
	case "dd":
		for _, a := range args {
			if strings.HasPrefix(a, "of=/dev/") {
				return "deny", "向块设备写入数据"
			}
		}
	case "find":
		del := false
		execRm := false
		for i, a := range args {
			if a == "-delete" {
				del = true
			}
			if (a == "-exec" || a == "-execdir") && i+1 < len(args) && w5CmdBase(args[i+1]) == "rm" {
				execRm = true
			}
		}
		if del || execRm {
			for _, a := range args {
				if a == "" || strings.HasPrefix(a, "-") {
					continue
				}
				if w5IsRootTarget(a) || w5IsHomeTarget(a) || w5IsSystemPath(a) {
					return "deny", "递归删除系统目录内容"
				}
			}
			return "high", "批量删除文件"
		}
	case "shred":
		for _, a := range args {
			if strings.HasPrefix(a, "-") {
				continue
			}
			if w5IsRootTarget(a) || w5IsHomeTarget(a) || w5IsSystemPath(a) || strings.HasPrefix(w5TrimTarget(a), "/dev/") {
				return "deny", "销毁系统文件或设备"
			}
		}
		return "high", "不可恢复地擦除文件"
	}

	// ---- deny: system control ----
	switch cmd {
	case "shutdown", "reboot", "halt", "poweroff", "telinit":
		return "deny", "系统电源控制命令"
	case "init":
		for _, a := range args {
			if a == "0" || a == "6" {
				return "deny", "切换系统运行级别"
			}
		}
	case "systemctl":
		sub := w5FirstNonFlag(args)
		switch sub {
		case "poweroff", "reboot", "halt", "kexec":
			return "deny", "系统电源控制命令"
		case "stop", "disable", "mask", "kill", "isolate":
			for _, a := range args {
				b := w5CmdBase(a)
				b = strings.TrimSuffix(b, ".service")
				switch b {
				case "sshd", "ssh", "firewalld", "ufw", "iptables", "networking", "network", "systemd-networkd", "NetworkManager":
					return "deny", "停止关键系统服务"
				}
				if sub == "isolate" && (b == "rescue" || b == "emergency" || b == "single") {
					return "deny", "切换系统运行级别"
				}
			}
		}
	case "service":
		hasSshd, hasStop := false, false
		for _, a := range args {
			b := strings.TrimSuffix(w5CmdBase(a), ".service")
			if b == "sshd" || b == "ssh" {
				hasSshd = true
			}
			if a == "stop" || a == "disable" {
				hasStop = true
			}
		}
		if hasSshd && hasStop {
			return "deny", "停止远程登录服务"
		}
	case "kill":
		sig9 := false
		for i, a := range args {
			switch a {
			case "-9", "-KILL", "-SIGKILL":
				sig9 = true
			case "-s":
				if i+1 < len(args) {
					v := strings.ToUpper(strings.TrimPrefix(args[i+1], "-"))
					if v == "KILL" || v == "SIGKILL" || v == "9" {
						sig9 = true
					}
				}
			}
		}
		if sig9 {
			for _, a := range args {
				if a == "1" || a == "-1" {
					return "deny", "终止 init 或所有进程"
				}
			}
		}
	case "iptables", "ip6tables":
		for _, a := range args {
			if a == "-F" || a == "--flush" {
				return "deny", "清空防火墙规则"
			}
		}
	case "nft":
		if strings.Contains(joinedLower, "flush ruleset") {
			return "deny", "清空防火墙规则"
		}
	case "crontab":
		for _, a := range args {
			if a == "-r" || (strings.HasPrefix(a, "-") && !strings.HasPrefix(a, "--") && strings.ContainsRune(a[1:], 'r')) {
				return "deny", "删除全部定时任务"
			}
		}
	}

	// ---- deny: remote code execution ----
	if shellInterpreters[cmd] {
		for _, a := range args {
			if a == "--command" {
				return "deny", "通过 shell -c 执行任意命令"
			}
			if strings.HasPrefix(a, "-") && !strings.HasPrefix(a, "--") && strings.ContainsRune(a[1:], 'c') {
				return "deny", "通过 shell -c 执行任意命令"
			}
			if !strings.HasPrefix(a, "-") {
				break
			}
		}
	}
	if cmd == "eval" {
		return "deny", "eval 执行动态命令"
	}
	if (cmd == "python" || cmd == "python3" || cmd == "perl" || cmd == "ruby" || cmd == "node" || cmd == "nodejs") &&
		(w5HasShortFlag(args, 'c') || w5HasShortFlag(args, 'e') || strings.Contains(joinedLower, " -c ") || strings.Contains(joinedLower, " -e ")) {
		return "high", "解释器执行内联代码"
	}

	// ---- deny: chmod / chown on root or system paths ----
	if cmd == "chmod" || cmd == "chown" {
		recursive := w5HasFlag(args, "--recursive", 'R')
		wideMode := false
		var targets []string
		for _, a := range args {
			if strings.HasPrefix(a, "-") && !strings.HasPrefix(a, "-R") && !strings.HasPrefix(a, "--") && !(cmd == "chmod" && w5LooksLikeMode(a)) {
				continue
			}
			if strings.HasPrefix(a, "--") {
				continue
			}
			if cmd == "chmod" && (a == "777" || a == "0777" || a == "a+rwx" || a == "+rwx" || a == "666" || a == "0666") {
				wideMode = true
				continue
			}
			if strings.HasPrefix(a, "-") && len(a) > 1 {
				continue
			}
			targets = append(targets, a)
		}
		root, sys := false, false
		for _, t := range targets {
			if w5IsRootTarget(t) || w5IsHomeTarget(t) {
				root = true
			}
			if w5IsSystemPath(t) {
				sys = true
			}
		}
		if cmd == "chown" {
			if root && recursive {
				return "deny", "递归修改根目录属主"
			}
			if root || (sys && recursive) {
				return "high", "修改系统目录属主"
			}
		} else {
			if root && wideMode {
				return "deny", "开放根目录全部权限"
			}
			if sys && recursive && wideMode {
				return "deny", "递归开放系统目录权限"
			}
			if root && recursive {
				return "high", "递归修改根目录权限"
			}
			if sys && recursive {
				return "high", "递归修改系统目录权限"
			}
		}
	}

	// ---- high: database destructive statements (match across tokens) ----
	if sqlDangerRe.MatchString(joinedUpper) {
		return "high", "数据库破坏性操作"
	}

	// ---- high: supply chain / release ----
	if cmd == "git" {
		sub := w5FirstNonFlag(args, "-C", "-c", "--git-dir", "--work-tree")
		switch sub {
		case "push":
			force := false
			for _, a := range args {
				if a == "--force" || a == "-f" || a == "--force-with-lease" || a == "--force-if-includes" || strings.HasPrefix(a, "--force-with-lease=") {
					force = true
				} else if strings.HasPrefix(a, "-") && !strings.HasPrefix(a, "--") && strings.ContainsRune(a[1:], 'f') {
					force = true
				} else if strings.HasPrefix(a, "+") {
					force = true
				}
			}
			if force {
				return "high", "强制推送可能覆盖远程历史"
			}
			return "medium", "推送代码需确认"
		case "reset":
			if w5HasFlag(args, "--hard") {
				target := ""
				for i, a := range args {
					if a == "--hard" && i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
						target = args[i+1]
					}
				}
				if target == "origin" || strings.HasPrefix(target, "origin/") || strings.Contains(target, "@{u}") {
					return "high", "重置到远程分支将丢弃本地提交"
				}
			}
			return "medium", "重置工作区需确认"
		case "add", "commit", "status", "diff", "log", "show", "fetch", "rev-parse", "describe", "blame", "ls-files", "shortlog", "branch":
			return "low", "常规 git 命令"
		}
		return "medium", "常规命令，需审批确认"
	}
	switch cmd {
	case "npm", "yarn", "pnpm":
		sub := w5FirstNonFlag(args)
		if sub == "publish" {
			return "high", "发布软件包"
		}
		switch sub {
		case "test", "run", "run-script", "start", "ls":
			return "low", "常规开发命令"
		}
	case "docker":
		hasSystem, hasPrune := false, false
		for _, a := range args {
			if a == "system" {
				hasSystem = true
			}
			if a == "prune" {
				hasPrune = true
			}
		}
		if hasSystem && hasPrune {
			return "high", "清理 Docker 系统资源"
		}
	case "kubectl":
		if w5FirstNonFlag(args, "-n", "--namespace", "-f", "--filename", "--context", "--kubeconfig") == "delete" {
			return "high", "删除 Kubernetes 资源"
		}
	}

	// ---- high: accessing sensitive credential files ----
	readCmds := map[string]bool{
		"cat": true, "less": true, "more": true, "head": true, "tail": true, "grep": true, "egrep": true,
		"fgrep": true, "strings": true, "base64": true, "xxd": true, "od": true, "awk": true, "sed": true,
		"nl": true, "cut": true, "sort": true, "uniq": true, "tr": true, "tar": true, "zip": true,
		"cp": true, "mv": true, "curl": true, "wget": true, "scp": true, "rsync": true,
	}
	if readCmds[cmd] {
		for _, a := range args {
			if w5IsSensitivePath(a) {
				return "high", "访问敏感凭据文件"
			}
		}
	}

	// ---- low: routine read/build commands ----
	switch cmd {
	case "go":
		switch w5FirstNonFlag(args) {
		case "test", "build", "vet", "fmt", "list", "env", "version", "doc", "mod":
			return "low", "常规开发命令"
		}
		return "medium", "常规命令，需审批确认"
	case "ls", "ll", "dir", "cat", "head", "tail", "wc", "echo", "printf", "pwd", "cd", "mkdir", "touch",
		"stat", "file", "which", "whoami", "id", "hostname", "uname", "date", "true", "false", "sleep", "test", "readlink":
		return "low", "只读或常规命令"
	case "cp", "mv":
		for _, a := range args {
			if strings.HasPrefix(a, "-") {
				continue
			}
			if w5IsRootTarget(a) || w5IsHomeTarget(a) || w5IsSystemPath(a) {
				return "high", "修改系统目录"
			}
		}
		return "low", "常规文件操作"
	}

	return "medium", "常规命令，需审批确认"
}

// w5LooksLikeMode reports whether an argument to chmod is a permission mode
// (so it is not mistaken for a target path).
func w5LooksLikeMode(s string) bool {
	if len(s) < 3 || len(s) > 5 {
		return false
	}
	for _, r := range s {
		if !strings.ContainsRune("01234567ugoa+-=rwxXst", r) {
			return false
		}
	}
	return true
}

/* ---------------- rule matching ---------------- */

// MatchRule reports whether an active approval rule authorizes the normalized
// command for the given dispatch: exact token-prefix match, bot/host/workspace
// scope, not expired/revoked, uses below max_uses and risk <= medium.
func MatchRule(rule *ApprovalRule, d *DispatchRef, norm []string) bool {
	if rule == nil || d == nil || len(norm) == 0 {
		return false
	}
	if rule.RevokedAt != "" {
		return false
	}
	if rule.ExpiresAt != "" {
		exp, ok := parseISO(rule.ExpiresAt)
		if !ok || !exp.After(time.Now().UTC()) {
			return false
		}
	}
	if rule.MaxUses > 0 && rule.Uses >= rule.MaxUses {
		return false
	}
	risk := strings.ToLower(strings.TrimSpace(rule.Risk))
	if risk != "low" && risk != "medium" {
		return false
	}
	if rule.OwnerID != "" && rule.OwnerID != "local" {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(rule.Kind)) {
	case "", "argv_prefix", "argv", "command":
	default:
		return false
	}
	// Scope checks: a rule is bound to a bot; host/workspace narrow it further.
	if rule.BotID == "" || rule.BotID != d.BotID {
		return false
	}
	if rule.HostID != "" && rule.HostID != d.HostID {
		return false
	}
	if rule.WorkspaceID != "" && rule.WorkspaceID != d.WorkspaceID {
		return false
	}
	pat := rule.Pattern()
	if len(pat) == 0 || len(norm) < len(pat) {
		return false
	}
	first := w5CmdBase(pat[0])
	if bannedRulePrefixes[first] {
		return false
	}
	for _, tok := range pat {
		if tok == "" || tok == "*" {
			return false
		}
	}
	for i, tok := range pat {
		if norm[i] != tok {
			return false
		}
	}
	return true
}

func parseISO(s string) (time.Time, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{"2006-01-02T15:04:05.000Z", time.RFC3339Nano, time.RFC3339} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}

func w5TimeISO(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

/* ---------------- Check ---------------- */

// Check evaluates an action. For local_exec/ssh_exec it classifies the command,
// matches active approval rules (atomically consuming a use) and otherwise
// creates/reuses a permission need. net_fetch/fs_write/etc. are evaluated per
// kind.
func (p *PolicyEngine) Check(ctx context.Context, dispatch *DispatchRef, a Action) (Decision, error) {
	return p.check(ctx, dispatch, a, false)
}

func (p *PolicyEngine) check(ctx context.Context, dispatch *DispatchRef, a Action, dryRun bool) (Decision, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if dispatch == nil {
		dispatch = &DispatchRef{BotID: a.BotID, HostID: a.HostID}
	}
	if a.BotID == "" {
		a.BotID = dispatch.BotID
	}
	if a.HostID == "" {
		a.HostID = dispatch.HostID
	}
	kind := strings.ToLower(strings.TrimSpace(a.Kind))
	if kind == "" {
		if len(a.Argv) > 0 {
			kind = "local_exec"
		} else {
			kind = "tool"
		}
	}
	switch kind {
	case "local_exec", "ssh_exec":
		return p.checkCommand(ctx, dispatch, a, kind, dryRun)
	case "net_fetch":
		return p.checkNetFetch(ctx, a)
	case "fs_write":
		return p.checkFSWrite(ctx, dispatch, a, dryRun)
	case "sftp_write":
		return p.askNeed(ctx, dispatch, a, "sftp_write", "sftp_write", "medium", "远程写入需审批", dryRun)
	case "secret_use":
		return Decision{Effect: "allow", Risk: "low", Reason: "凭据由服务端按 Bot 绑定注入"}, nil
	case "tool":
		tool := strings.TrimSpace(a.Tool)
		if tool == "" {
			tool = "unknown"
		}
		return p.askNeed(ctx, dispatch, a, "tool", "tool:"+tool, "medium", "工具调用需审批", dryRun)
	default:
		return Decision{Effect: "deny", Risk: "deny", Reason: "未知的动作类型"}, nil
	}
}

func (p *PolicyEngine) checkCommand(ctx context.Context, dispatch *DispatchRef, a Action, kind string, dryRun bool) (Decision, error) {
	if len(a.Argv) == 0 {
		return Decision{Effect: "deny", Risk: "deny", Reason: "高危命令已拒绝：空命令"}, nil
	}
	if kind == "ssh_exec" && strings.TrimSpace(dispatch.HostID) == "" && strings.TrimSpace(a.HostID) == "" {
		return Decision{Effect: "deny", Risk: "deny", Reason: "未绑定目标主机"}, nil
	}
	risk, reason := ClassifyCommand(a.Argv)
	norm := NormalizeCommand(a.Argv)
	if risk == "deny" {
		why := "高危命令已拒绝：" + reason
		if p.app != nil {
			h := dispatch.HostID
			if h == "" {
				h = a.HostID
			}
			p.app.audit("bots-security", why, h, "", map[string]any{
				"code": "command_denied", "risk": "deny", "dispatchId": dispatch.ID, "argvHash": PatternHash(norm), "reason": reason,
			})
		}
		return Decision{Effect: "deny", Risk: "deny", Reason: why}, nil
	}
	// YOLO mode auto-allows low/medium commands (high still asks, deny stays deny).
	if mode := p.policyDefaultMode(ctx); mode == "yolo" && (risk == "low" || risk == "medium") {
		return Decision{Effect: "allow", Risk: risk, Reason: "YOLO 模式自动允许"}, nil
	}
	// Active rules apply only to low/medium risk commands.
	if risk == "low" || risk == "medium" {
		rule, err := p.matchAndConsumeRule(ctx, dispatch, norm)
		if err != nil {
			return Decision{}, err
		}
		if rule != nil {
			return Decision{Effect: "allow", Risk: risk, RuleID: rule.ID, Reason: "命中审批规则"}, nil
		}
	}
	cmdText := w5ShellJoin(norm)
	return p.askNeed(ctx, dispatch, a, kind, cmdText, risk, reason, dryRun)
}

func (p *PolicyEngine) policyDefaultMode(ctx context.Context) string {
	if p == nil || p.app == nil || p.app.db == nil {
		return "safe"
	}
	return p.app.loadSecurityPolicy(ctx).DefaultMode
}

func (p *PolicyEngine) matchAndConsumeRule(ctx context.Context, dispatch *DispatchRef, norm []string) (*ApprovalRule, error) {
	if p == nil || p.app == nil || p.app.db == nil {
		return nil, nil
	}
	now := nowISO()
	db := p.app.db
	rows, err := db.QueryContext(ctx,
		`SELECT `+w5RuleCols+` FROM wy_approval_rules WHERE revoked_at='' AND expires_at > ? AND owner_id='local' ORDER BY created_at ASC`,
		now)
	if err != nil {
		return nil, err
	}
	var rules []*ApprovalRule
	for rows.Next() {
		r, serr := scanApprovalRule(rows)
		if serr != nil {
			continue
		}
		rules = append(rules, r)
	}
	rerr := rows.Err()
	rows.Close()
	if rerr != nil {
		return nil, rerr
	}
	for _, r := range rules {
		if !MatchRule(r, dispatch, norm) {
			continue
		}
		res, uerr := db.ExecContext(ctx,
			`UPDATE wy_approval_rules SET uses=uses+1, last_used_at=? WHERE id=? AND revoked_at='' AND expires_at > ? AND (max_uses=0 OR uses<max_uses)`,
			now, r.ID, now)
		if uerr != nil {
			return nil, uerr
		}
		if n, _ := res.RowsAffected(); n > 0 {
			r.Uses++
			r.LastUsedAt = now
			return r, nil
		}
		// Lost the use-limit race: treat as no match and continue.
	}
	return nil, nil
}

// w5ShellJoin renders argv as a readable single-line command (quoting tokens
// that contain whitespace or quotes).
func w5ShellJoin(argv []string) string {
	parts := make([]string, 0, len(argv))
	for _, t := range argv {
		if t == "" || strings.ContainsAny(t, " \t\n\"'\\$`|&;<>()*?[]{}#~!") {
			parts = append(parts, "'"+strings.ReplaceAll(t, "'", `'\''`)+"'")
			continue
		}
		parts = append(parts, t)
	}
	return strings.Join(parts, " ")
}

func (p *PolicyEngine) askNeed(ctx context.Context, dispatch *DispatchRef, a Action, kind, cmdText, risk, reason string, dryRun bool) (Decision, error) {
	if risk == "" {
		risk = "medium"
	}
	if risk != "low" && risk != "medium" && risk != "high" {
		risk = "medium"
	}
	priority := "normal"
	if risk == "high" {
		priority = "high"
	}
	title := "请求执行：" + w5ClipRunes(cmdText, 60)
	if kind == "fs_write" {
		title = "请求写入：" + w5ClipRunes(cmdText, 60)
	} else if kind == "tool" {
		title = "请求使用工具：" + w5ClipRunes(cmdText, 60)
	} else if kind == "sftp_write" {
		title = "请求远程写入：" + w5ClipRunes(cmdText, 60)
	}
	if reason == "" {
		reason = "需要审批"
	}
	if dryRun {
		return Decision{Effect: "ask", Risk: risk, Reason: reason}, nil
	}
	if p == nil || p.app == nil || p.app.db == nil {
		return Decision{}, errors.New("数据库不可用")
	}
	pattern := []string{cmdText}
	if kind == "local_exec" || kind == "ssh_exec" || kind == "tool" || kind == "fs_write" || kind == "" {
		if n := NormalizeCommand(a.Argv); len(n) > 0 {
			pattern = n
		}
	}
	argvJSON, _ := json.Marshal(pattern)
	dedupeKey := dispatch.ID + ":" + w5DedupeHash(PatternHash(pattern))
	optionsJSON := `[{"value":"allow","label":"允许"},{"value":"deny","label":"拒绝"}]`
	now := time.Now().UTC()
	createdAt := w5TimeISO(now)
	expiresAt := w5TimeISO(now.Add(24 * time.Hour))
	needID := ""
	created := false
	dispatchID := dispatch.ID
	err := p.app.tx(ctx, func(tx *sql.Tx) error {
		if err := w5QueryRowScan(ctx, tx, []any{&needID}, `SELECT id FROM wy_needs WHERE dedupe_key=? AND status='pending' LIMIT 1`, dedupeKey); err == nil {
			return nil
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		needID = newID("need")
		_, err := tx.ExecContext(ctx,
			`INSERT INTO wy_needs(id,bot_id,chat_id,run_id,task_id,dispatch_id,item_id,kind,title,body,options_json,priority,risk,argv_json,rule_id,status,answer_json,dedupe_key,created_at,expires_at,resolved_at,resolved_by)
			 VALUES(?,?,?,?,?,?,'','permission',?,?,?,?,?,?,'','pending','',?,?,?,'','')`,
			needID, dispatch.BotID, dispatch.ChatID, dispatch.RunID, dispatch.TaskID, dispatchID,
			title, w5ClipRunes(cmdText, 8000), optionsJSON, priority, risk, string(argvJSON),
			dedupeKey, createdAt, expiresAt)
		if err == nil {
			created = true
			return nil
		}
		if wyIsUniqueErr(err) {
			var existing string
			if qerr := w5QueryRowScan(ctx, tx, []any{&existing}, `SELECT id FROM wy_needs WHERE dedupe_key=? AND status='pending' LIMIT 1`, dedupeKey); qerr == nil {
				needID = existing
				return nil
			}
			return err
		}
		return err
	})
	if err != nil {
		return Decision{}, err
	}
	if created && p.app != nil {
		p.app.event("needs.updated", dispatch.BotID, dispatch.ChatID, dispatch.RunID, "", map[string]any{
			"id": needID, "status": "pending", "kind": "permission", "risk": risk,
		})
		p.app.enqueueNotify(ctx, "needs.created", priority, map[string]any{
			"botId": dispatch.BotID, "chatId": dispatch.ChatID, "runId": dispatch.RunID, "taskId": dispatch.TaskID,
			"dispatchId": dispatch.ID, "needId": needID, "kind": "permission", "title": title,
			"body": w5ClipRunes(cmdText, 500), "risk": risk, "dedupeKey": "need:" + needID,
		})
	}
	return Decision{Effect: "ask", Risk: risk, NeedID: needID, Reason: reason}, nil
}

// w5QueryRowScan scans a single row from q into dest; returns sql.ErrNoRows
// when no row exists. Rows are always closed.
func w5QueryRowScan(ctx context.Context, q w5DB, dest []any, query string, args ...any) error {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return err
		}
		return sql.ErrNoRows
	}
	if err := rows.Scan(dest...); err != nil {
		return err
	}
	return rows.Err()
}

func (p *PolicyEngine) checkNetFetch(ctx context.Context, a Action) (Decision, error) {
	raw := strings.TrimSpace(a.URL)
	if raw == "" {
		return Decision{Effect: "deny", Risk: "deny", Reason: "缺少目标地址"}, nil
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return Decision{Effect: "deny", Risk: "deny", Reason: "无效的 URL"}, nil
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
	default:
		return Decision{Effect: "deny", Risk: "deny", Reason: "仅允许 HTTP/HTTPS 地址"}, nil
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" {
		return Decision{Effect: "deny", Risk: "deny", Reason: "无效的 URL 主机"}, nil
	}
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return Decision{Effect: "deny", Risk: "deny", Reason: "不允许访问内网地址"}, nil
	}
	if ip := net.ParseIP(host); ip != nil {
		if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified() || ip.IsMulticast() || ip.IsInterfaceLocalMulticast() {
			return Decision{Effect: "deny", Risk: "deny", Reason: "不允许访问内网地址"}, nil
		}
	}
	pol := defaultSecurityPolicy()
	if p != nil && p.app != nil && p.app.db != nil {
		pol = p.app.loadSecurityPolicy(ctx)
	}
	if len(pol.EgressAllowlist) > 0 && !w5EgressAllowed(host, pol.EgressAllowlist) {
		return Decision{Effect: "deny", Risk: "deny", Reason: "目标域名不在出口白名单"}, nil
	}
	return Decision{Effect: "allow", Risk: "low", Reason: "已允许访问"}, nil
}

// w5EgressAllowed checks host against allowlist entries (exact host, "*.domain"
// or ".domain" suffix, or "*").
func w5EgressAllowed(host string, allowlist []string) bool {
	host = strings.ToLower(strings.TrimSpace(host))
	for _, raw := range allowlist {
		e := strings.ToLower(strings.TrimSpace(raw))
		if e == "" {
			continue
		}
		if e == "*" {
			return true
		}
		if strings.HasPrefix(e, "*.") {
			e = e[1:] // ".example.com"
		}
		if strings.HasPrefix(e, ".") {
			if strings.HasSuffix(host, e) || host == strings.TrimPrefix(e, ".") {
				return true
			}
			continue
		}
		if host == e || strings.HasSuffix(host, "."+e) {
			return true
		}
	}
	return false
}

func (p *PolicyEngine) checkFSWrite(ctx context.Context, dispatch *DispatchRef, a Action, dryRun bool) (Decision, error) {
	target := strings.TrimSpace(a.Path)
	if target == "" {
		return Decision{Effect: "deny", Risk: "deny", Reason: "缺少写入路径"}, nil
	}
	clean := path.Clean(strings.ReplaceAll(target, `\`, "/"))
	root := ""
	if p != nil && p.app != nil && p.app.db != nil && dispatch.WorkspaceID != "" {
		var wp string
		if err := w5QueryRowScan(ctx, p.app.db, []any{&wp}, `SELECT path FROM wy_workspaces WHERE id=?`, dispatch.WorkspaceID); err == nil {
			root = strings.TrimSpace(wp)
		}
	}
	if root != "" {
		rootClean := path.Clean(strings.ReplaceAll(root, `\`, "/"))
		rootTrim := strings.TrimRight(rootClean, "/")
		if !strings.HasPrefix(clean, "/") && strings.HasPrefix(rootTrim, "/") {
			clean = path.Join(rootTrim, clean)
		}
		if clean == rootClean || strings.HasPrefix(clean, rootTrim+"/") {
			return Decision{Effect: "allow", Risk: "low", Reason: "工作区内写入"}, nil
		}
	}
	return p.askNeed(ctx, dispatch, a, "fs_write", "fs_write "+clean, "medium", "写入工作区之外的路径需审批", dryRun)
}
