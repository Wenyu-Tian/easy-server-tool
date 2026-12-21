package servershield

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// SSHConfigPath is the main sshd configuration file on the host.
const SSHConfigPath = "/etc/ssh/sshd_config"

// SSHDropInPath is the drop-in file managed by server-shield.
const SSHDropInPath = "/etc/ssh/sshd_config.d/99-nebula-shield.conf"

const sshDropInHeader = "# Managed by NEBULA Console server-shield (99-nebula-shield.conf)\n" +
	"# Do not edit manually; this file is overwritten by server-shield.\n"

// sshListKeys are keys whose values are lists of whitespace separated tokens.
var sshListKeys = map[string]bool{
	"allowusers":  true,
	"denyusers":   true,
	"allowgroups": true,
	"denygroups":  true,
}

// sshMultiKeys accumulate all values (one value per occurrence).
var sshMultiKeys = map[string]bool{
	"port":          true,
	"listenaddress": true,
	"hostkey":       true,
	"acceptenv":     true,
	"subsystem":     true,
	"permitopen":    true,
	"permitlisten":  true,
}

// sshCanonicalNames maps lowercase sshd keywords to their canonical spelling.
var sshCanonicalNames = map[string]string{
	"port":                            "Port",
	"listenaddress":                   "ListenAddress",
	"hostkey":                         "HostKey",
	"permitrootlogin":                 "PermitRootLogin",
	"passwordauthentication":          "PasswordAuthentication",
	"pubkeyauthentication":            "PubkeyAuthentication",
	"maxauthtries":                    "MaxAuthTries",
	"maxsessions":                     "MaxSessions",
	"clientaliveinterval":             "ClientAliveInterval",
	"clientalivecountmax":             "ClientAliveCountMax",
	"logingracetime":                  "LoginGraceTime",
	"usedns":                          "UseDNS",
	"allowusers":                      "AllowUsers",
	"denyusers":                       "DenyUsers",
	"allowgroups":                     "AllowGroups",
	"denygroups":                      "DenyGroups",
	"x11forwarding":                   "X11Forwarding",
	"permitemptypasswords":            "PermitEmptyPasswords",
	"kbdinteractiveauthentication":    "KbdInteractiveAuthentication",
	"challengeresponseauthentication": "ChallengeResponseAuthentication",
	"authenticationmethods":           "AuthenticationMethods",
	"gatewayports":                    "GatewayPorts",
	"allowtcpforwarding":              "AllowTcpForwarding",
	"permittunnel":                    "PermitTunnel",
	"maxstartups":                     "MaxStartups",
	"banner":                          "Banner",
	"printmotd":                       "PrintMotd",
	"pubkeyacceptedalgorithms":        "PubkeyAcceptedAlgorithms",
	"ciphers":                         "Ciphers",
	"macs":                            "MACs",
	"kexalgorithms":                   "KexAlgorithms",
	"loglevel":                        "LogLevel",
	"syslogfacility":                  "SyslogFacility",
	"subsystem":                       "Subsystem",
	"acceptenv":                       "AcceptEnv",
	"permitopen":                      "PermitOpen",
	"permitlisten":                    "PermitListen",
	"include":                         "Include",
}

// CanonicalSSHDKey returns the canonical sshd keyword for a (possibly lowercase) key.
func CanonicalSSHDKey(k string) string {
	lk := strings.ToLower(strings.TrimSpace(k))
	if c, ok := sshCanonicalNames[lk]; ok {
		return c
	}
	if lk == "" {
		return ""
	}
	return strings.ToUpper(lk[:1]) + lk[1:]
}

// SSHDLine is a single non-comment directive.
type SSHDLine struct {
	Key   string
	Value string
	Line  int
}

// SSHDSplitLine splits an sshd_config line into keyword and value. The keyword ends at
// the first whitespace or '='; a '=' separator is allowed. ok is false for blank or
// comment lines. The returned key is the original spelling; value is trimmed.
func SSHDSplitLine(line string) (key, value string, ok bool) {
	s := strings.TrimSpace(line)
	if s == "" || strings.HasPrefix(s, "#") {
		return "", "", false
	}
	// Keyword is the leading token (letters/digits).
	i := 0
	for i < len(s) && !isSSHKeySep(s[i]) {
		i++
	}
	if i == 0 {
		return "", "", false
	}
	key = s[:i]
	rest := strings.TrimLeft(s[i:], " \t")
	if strings.HasPrefix(rest, "=") {
		rest = strings.TrimLeft(rest[1:], " \t")
	}
	value = strings.TrimSpace(rest)
	return key, value, true
}

func isSSHKeySep(b byte) bool {
	return b == ' ' || b == '\t' || b == '='
}

// ParseSSHDConfig parses sshd_config text into a map keyed by lowercase keyword.
// Comments and blank lines are skipped. Match blocks are ignored for global values
// (their directives are not recorded). For keys that accumulate (Port, ListenAddress,
// HostKey, ...) all values are kept; AllowUsers/DenyUsers/AllowGroups/DenyGroups are
// split into tokens and appended; all other keys keep the first value (sshd semantics).
// Include lines are returned under "include" (globs are resolved by the caller).
func ParseSSHDConfig(text string) (map[string][]string, error) {
	out := map[string][]string{}
	inMatch := false
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		key, val, ok := SSHDSplitLine(raw)
		if !ok {
			continue
		}
		lk := strings.ToLower(key)
		if lk == "match" {
			// Everything until the next Match (or EOF) is conditional; skip.
			inMatch = true
			continue
		}
		if inMatch {
			continue
		}
		if lk == "include" {
			out["include"] = append(out["include"], strings.Fields(val)...)
			continue
		}
		if lk == "port" {
			// A Port line may carry a single value; tolerate whitespace-separated lists.
			for _, p := range strings.Fields(val) {
				out[lk] = append(out[lk], p)
			}
			continue
		}
		if sshListKeys[lk] {
			out[lk] = append(out[lk], strings.Fields(val)...)
			continue
		}
		if sshMultiKeys[lk] {
			if val != "" {
				out[lk] = append(out[lk], val)
			}
			continue
		}
		if _, exists := out[lk]; !exists {
			out[lk] = []string{val}
		}
	}
	return out, nil
}

// ParseSSHDMachine parses `sshd -T` output (lowercase keyword, single value per line).
// Multi-value keywords accumulate; others keep the first value.
func ParseSSHDMachine(text string) (map[string][]string, error) {
	out := map[string][]string{}
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		idx := strings.IndexAny(line, " \t")
		if idx <= 0 {
			continue
		}
		key := strings.ToLower(line[:idx])
		val := strings.TrimSpace(line[idx+1:])
		if sshMultiKeys[key] {
			out[key] = append(out[key], val)
			continue
		}
		if sshListKeys[key] {
			out[key] = append(out[key], strings.Fields(val)...)
			continue
		}
		if _, exists := out[key]; !exists {
			out[key] = []string{val}
		}
	}
	if len(out) == 0 {
		return nil, errors.New("sshd -T 输出为空")
	}
	return out, nil
}

// sshDropInKeyOrder is the deterministic order in which BuildDropIn emits keys.
// Keys not listed are appended in sorted order afterwards.
var sshDropInKeyOrder = []string{
	"Port", "ListenAddress", "AddressFamily",
	"PermitRootLogin", "PasswordAuthentication", "PubkeyAuthentication",
	"AuthenticationMethods", "PermitEmptyPasswords",
	"MaxAuthTries", "MaxSessions", "LoginGraceTime", "MaxStartups",
	"ClientAliveInterval", "ClientAliveCountMax",
	"UseDNS", "X11Forwarding", "AllowTcpForwarding", "GatewayPorts",
	"AllowUsers", "DenyUsers", "AllowGroups", "DenyGroups",
}

// BuildDropIn renders a drop-in sshd config from key/value pairs. Keys are emitted in a
// deterministic order (known security keys first, then sorted); a value may contain
// newlines or spaces to emit multiple directives (e.g. "2222\n22" or "alice bob").
// Multi-value keys split on whitespace/newlines into repeated directive lines.
func BuildDropIn(kv map[string]string) string {
	if len(kv) == 0 {
		return sshDropInHeader
	}
	norm := make(map[string]string, len(kv))
	for k, v := range kv {
		ck := CanonicalSSHDKey(k)
		if ck == "" {
			continue
		}
		norm[ck] = strings.TrimSpace(v)
	}
	seen := map[string]bool{}
	order := make([]string, 0, len(norm))
	for _, k := range sshDropInKeyOrder {
		if _, ok := norm[k]; ok {
			order = append(order, k)
			seen[k] = true
		}
	}
	rest := make([]string, 0)
	for k := range norm {
		if !seen[k] {
			rest = append(rest, k)
		}
	}
	sort.Strings(rest)
	order = append(order, rest...)

	var b strings.Builder
	b.WriteString(sshDropInHeader)
	for _, k := range order {
		v := norm[k]
		lk := strings.ToLower(k)
		multi := sshMultiKeys[lk] || sshListKeys[lk] || lk == "port"
		if multi {
			for _, tok := range strings.Fields(v) {
				b.WriteString(k)
				b.WriteByte(' ')
				b.WriteString(tok)
				b.WriteByte('\n')
			}
			continue
		}
		if v == "" {
			continue
		}
		// Replace raw newlines with a single directive per line for normal keys.
		for _, line := range strings.Split(strings.ReplaceAll(v, "\r\n", "\n"), "\n") {
			line = strings.TrimSpace(line)
			if line == "" {
				continue
			}
			b.WriteString(k)
			b.WriteByte(' ')
			b.WriteString(line)
			b.WriteByte('\n')
		}
	}
	return b.String()
}

// UnifiedDiff produces a simple unified-style line diff with 3 lines of context between
// oldText and newText. Returns "" when the texts are equal.
func UnifiedDiff(oldText, newText string) string {
	if oldText == newText {
		return ""
	}
	a := splitDiffLines(oldText)
	b := splitDiffLines(newText)
	ops := diffLines(a, b)
	const ctx = 3
	// Mark which op indices are changes, then include context around them.
	n := len(ops)
	keep := make([]bool, n)
	for i, op := range ops {
		if op.kind == ' ' {
			continue
		}
		lo := i - ctx
		if lo < 0 {
			lo = 0
		}
		hi := i + ctx
		if hi >= n {
			hi = n - 1
		}
		for j := lo; j <= hi; j++ {
			keep[j] = true
		}
	}
	var out strings.Builder
	out.WriteString("--- a/sshd_config\n+++ b/99-nebula-shield.conf\n")
	oldNo, newNo := 1, 1
	i := 0
	for i < n {
		if !keep[i] {
			switch ops[i].kind {
			case ' ':
				oldNo++
				newNo++
			case '-':
				oldNo++
			case '+':
				newNo++
			}
			i++
			continue
		}
		// Find the extent of this hunk of kept lines.
		start := i
		oldStart, newStart := oldNo, newNo
		for i < n && keep[i] {
			switch ops[i].kind {
			case ' ':
				oldNo++
				newNo++
			case '-':
				oldNo++
			case '+':
				newNo++
			}
			i++
		}
		oldCount := oldNo - oldStart
		newCount := newNo - newStart
		fmt.Fprintf(&out, "@@ -%d,%d +%d,%d @@\n", oldStart, oldCount, newStart, newCount)
		for j := start; j < i; j++ {
			out.WriteByte(ops[j].kind)
			out.WriteString(ops[j].text)
			out.WriteByte('\n')
		}
	}
	return out.String()
}

type diffOp struct {
	kind byte // ' ', '-', '+'
	text string
}

func splitDiffLines(s string) []string {
	if s == "" {
		return nil
	}
	s = strings.TrimSuffix(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
	return strings.Split(s, "\n")
}

// diffLines computes a line-level LCS diff. Large inputs fall back to a simple
// prefix/suffix substitution to bound memory.
func diffLines(a, b []string) []diffOp {
	// Trim common prefix and suffix for efficiency.
	pre := 0
	for pre < len(a) && pre < len(b) && a[pre] == b[pre] {
		pre++
	}
	suf := 0
	for suf < len(a)-pre && suf < len(b)-pre && a[len(a)-1-suf] == b[len(b)-1-suf] {
		suf++
	}
	ops := make([]diffOp, 0, len(a)+len(b))
	for i := 0; i < pre; i++ {
		ops = append(ops, diffOp{' ', a[i]})
	}
	am := a[pre : len(a)-suf]
	bm := b[pre : len(b)-suf]
	if len(am)*len(bm) > 4_000_000 {
		for _, l := range am {
			ops = append(ops, diffOp{'-', l})
		}
		for _, l := range bm {
			ops = append(ops, diffOp{'+', l})
		}
	} else if len(am) > 0 || len(bm) > 0 {
		ops = append(ops, lcsDiff(am, bm)...)
	}
	for i := len(a) - suf; i < len(a); i++ {
		ops = append(ops, diffOp{' ', a[i]})
	}
	return ops
}

func lcsDiff(a, b []string) []diffOp {
	n, m := len(a), len(b)
	// dp[i][j] = LCS length of a[i:], b[j:]
	dp := make([][]int, n+1)
	for i := range dp {
		dp[i] = make([]int, m+1)
	}
	for i := n - 1; i >= 0; i-- {
		for j := m - 1; j >= 0; j-- {
			if a[i] == b[j] {
				dp[i][j] = dp[i+1][j+1] + 1
			} else if dp[i+1][j] >= dp[i][j+1] {
				dp[i][j] = dp[i+1][j]
			} else {
				dp[i][j] = dp[i][j+1]
			}
		}
	}
	ops := make([]diffOp, 0, n+m)
	i, j := 0, 0
	for i < n && j < m {
		switch {
		case a[i] == b[j]:
			ops = append(ops, diffOp{' ', a[i]})
			i++
			j++
		case dp[i+1][j] >= dp[i][j+1]:
			ops = append(ops, diffOp{'-', a[i]})
			i++
		default:
			ops = append(ops, diffOp{'+', b[j]})
			j++
		}
	}
	for ; i < n; i++ {
		ops = append(ops, diffOp{'-', a[i]})
	}
	for ; j < m; j++ {
		ops = append(ops, diffOp{'+', b[j]})
	}
	return ops
}

// sshIncludeGlobRe matches Include arguments that are absolute paths or use globs.
var sshIncludeRe = regexp.MustCompile(`^[A-Za-z0-9_./*?\[\]-]+$`)

// resolveSSHInclude expands an Include pattern relative to baseDir (sshd resolves
// relative paths against /etc/ssh, or relative to the including file's directory).
// Glob patterns are matched using listDir (returns entry names in dir); plain paths
// are returned as-is.
func resolveSSHInclude(pattern, baseDir string, listDir func(dir string) ([]string, error)) []string {
	if pattern == "" || !sshIncludeRe.MatchString(pattern) {
		return nil
	}
	p := pattern
	if !strings.HasPrefix(p, "/") {
		p = filepath.Join(baseDir, p)
	}
	if strings.ContainsAny(p, "*?[") {
		dir := filepath.Dir(p)
		pat := filepath.Base(p)
		if listDir == nil {
			return nil
		}
		names, err := listDir(dir)
		if err != nil {
			return nil
		}
		matches := []string{}
		for _, n := range names {
			if ok, err := filepath.Match(pat, n); err == nil && ok {
				matches = append(matches, filepath.Join(dir, n))
			}
		}
		sort.Strings(matches)
		return matches
	}
	return []string{p}
}

// sshFileLoader abstracts reading host files for config resolution (testable).
type sshFileLoader func(path string) ([]byte, error)

// sshDirLister lists entry names in a host directory (testable).
type sshDirLister func(dir string) ([]string, error)

// resolveSSHDConfigFiles parses sshd_config text and Include files in order, returning
// merged lowercase key -> values. Later Include targets override earlier values
// (except accumulating keys); a value already set in the main file is kept when later
// drop-ins repeat a scalar keyword only if the drop-in appears in Include (sshd keeps
// first-wins globally, but distro convention is to Include drop-ins first; here we
// apply "later overrides" for scalar keys from Includes as the UI expects drop-in
// changes to take effect). depth guards against recursive Includes.
func resolveSSHDConfigFiles(mainText, mainDir string, load sshFileLoader, listDir sshDirLister) map[string][]string {
	out := map[string][]string{}
	seen := map[string]bool{}
	var apply func(text, dir string, depth int, override bool)
	apply = func(text, dir string, depth int, override bool) {
		if depth > 8 {
			return
		}
		// Scan directives in order so Include drop-ins are applied where they appear
		// (first-wins for scalars within the main file, later Includes override).
		for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
			key, val, ok := SSHDSplitLine(raw)
			if !ok {
				continue
			}
			lk := strings.ToLower(key)
			if lk == "match" {
				break
			}
			if lk == "include" {
				for _, pat := range strings.Fields(val) {
					for _, path := range resolveSSHInclude(pat, dir, listDir) {
						clean := filepath.Clean(path)
						if seen[clean] {
							continue
						}
						seen[clean] = true
						data, err := load(clean)
						if err != nil {
							continue
						}
						apply(string(data), filepath.Dir(clean), depth+1, true)
					}
				}
				continue
			}
			mergeSSHKey(out, lk, val, override)
		}
	}
	apply(mainText, mainDir, 0, false)
	return out
}

// mergeSSHKey merges a single directive value into out. scalar handling: first-wins
// unless override is true (Include drop-ins override main-file scalars).
func mergeSSHKey(out map[string][]string, lk, val string, override bool) {
	switch {
	case lk == "port":
		// If an Include sets Port, it replaces main Ports (sshd -T shows first obtained
		// value but the UI expectation is drop-in port wins). Deduplicate.
		for _, p := range strings.Fields(val) {
			out[lk] = appendUnique(out[lk], p)
		}
	case sshListKeys[lk]:
		for _, tok := range strings.Fields(val) {
			out[lk] = appendUnique(out[lk], tok)
		}
	case sshMultiKeys[lk]:
		if val != "" {
			out[lk] = appendUnique(out[lk], val)
		}
	default:
		if override {
			out[lk] = []string{val}
		} else if _, exists := out[lk]; !exists {
			out[lk] = []string{val}
		}
	}
}

func appendUnique(list []string, v string) []string {
	for _, x := range list {
		if x == v {
			return list
		}
	}
	return append(list, v)
}

// EffectiveSSHDConfig returns the effective sshd configuration. It prefers `sshd -T`
// (root only); when that fails it parses /etc/ssh/sshd_config plus Include drop-ins
// (the drop-in file is applied last so server-shield edits take effect). The result is
// keyed by lowercase keyword.
func (a *App) EffectiveSSHDConfig(ctx context.Context) (map[string][]string, error) {
	if !a.isFake() && a.isRoot() {
		if res := a.run(ctx, "sshd", "-T"); res.ExitCode == 0 && res.Err == "" && strings.TrimSpace(res.Stdout) != "" {
			if m, err := ParseSSHDMachine(res.Stdout); err == nil {
				return m, nil
			}
		}
	}
	mainData, err := a.readHostFile(SSHConfigPath)
	if err != nil {
		return nil, fmt.Errorf("读取 %s 失败: %v", SSHConfigPath, err)
	}
	mainDir := filepath.Dir(SSHConfigPath)
	m := resolveSSHDConfigFiles(string(mainData), mainDir, func(p string) ([]byte, error) {
		return a.readHostFile(p)
	}, func(dir string) ([]string, error) {
		entries, err := os.ReadDir(a.hostPath(dir))
		if err != nil {
			return nil, err
		}
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			if !e.IsDir() {
				names = append(names, e.Name())
			}
		}
		return names, nil
	})
	// Explicitly apply the managed drop-in last (it may be in /etc/ssh/sshd_config.d
	// already via Include, or not yet if sshd_config has no Include line).
	if drop, err := a.readHostFile(SSHDropInPath); err == nil && len(drop) > 0 {
		parsed, _ := ParseSSHDConfig(string(drop))
		keys := make([]string, 0, len(parsed))
		for k := range parsed {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			for _, v := range parsed[k] {
				mergeSSHKey(m, k, v, true)
			}
		}
	}
	return m, nil
}

// ValidateSSHDConfig runs `sshd -t` to validate the host config. In fake mode it is
// skipped (returns nil).
func (a *App) ValidateSSHDConfig(ctx context.Context) error {
	if a.isFake() {
		return nil
	}
	bin := "sshd"
	if _, err := os.Stat("/usr/sbin/sshd"); err == nil {
		bin = "/usr/sbin/sshd"
	}
	res := a.run(ctx, bin, "-t")
	if res.Err != "" || res.ExitCode != 0 {
		msg := strings.TrimSpace(res.Stderr)
		if msg == "" {
			msg = strings.TrimSpace(res.Err)
		}
		if msg == "" {
			msg = fmt.Sprintf("sshd -t 退出码 %d", res.ExitCode)
		}
		return errors.New(msg)
	}
	return nil
}

// sshdConfigValuesFromMap converts a lowercase sshd key map to the camelCase JSON
// "values" object described in the contract (§3.2 GET /ssh/config).

// graceSeconds parses sshd LoginGraceTime values: bare seconds, or a suffix s/m/h/d
// (e.g. "2m" => 120). Returns def when empty or invalid.
func graceSeconds(v string) int {
	v = strings.ToLower(strings.TrimSpace(v))
	if v == "" {
		return 120
	}
	mult := 1
	switch {
	case strings.HasSuffix(v, "s"):
		v = strings.TrimSuffix(v, "s")
	case strings.HasSuffix(v, "m"):
		v = strings.TrimSuffix(v, "m")
		mult = 60
	case strings.HasSuffix(v, "h"):
		v = strings.TrimSuffix(v, "h")
		mult = 3600
	case strings.HasSuffix(v, "d"):
		v = strings.TrimSuffix(v, "d")
		mult = 86400
	}
	if v == "" {
		return 120
	}
	// Loose parse: if it contains any non-digit (and we did not strip a suffix) bail.
	for _, r := range v {
		if r < '0' || r > '9' {
			return 120
		}
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 0 {
		return 120
	}
	return n * mult
}

func sshdConfigValues(m map[string][]string) map[string]any {
	first := func(key, def string) string {
		if vs := m[strings.ToLower(key)]; len(vs) > 0 {
			return vs[0]
		}
		return def
	}
	ports := []int{}
	for _, p := range m["port"] {
		if n, err := strconv.Atoi(strings.TrimSpace(p)); err == nil {
			ports = append(ports, n)
		}
	}
	if len(ports) == 0 {
		ports = []int{22}
	}
	boolVal := func(key string, def bool) bool {
		switch strings.ToLower(first(key, "")) {
		case "yes", "true", "1":
			return true
		case "no", "false", "0":
			return false
		}
		return def
	}
	intVal := func(key string, def int) int {
		if n, err := strconv.Atoi(strings.TrimSpace(first(key, ""))); err == nil {
			return n
		}
		return def
	}
	list := func(key string) []string {
		if vs := m[strings.ToLower(key)]; len(vs) > 0 {
			out := make([]string, len(vs))
			copy(out, vs)
			return out
		}
		return []string{}
	}
	return map[string]any{
		"port":                   ports,
		"permitRootLogin":        strings.ToLower(first("PermitRootLogin", "yes")),
		"passwordAuthentication": boolVal("PasswordAuthentication", true),
		"pubkeyAuthentication":   boolVal("PubkeyAuthentication", true),
		"maxAuthTries":           intVal("MaxAuthTries", 6),
		"maxSessions":            intVal("MaxSessions", 10),
		"clientAliveInterval":    intVal("ClientAliveInterval", 0),
		"clientAliveCountMax":    intVal("ClientAliveCountMax", 3),
		"loginGraceTime":         graceSeconds(first("LoginGraceTime", "")),
		"useDNS":                 boolVal("UseDNS", false),
		"allowUsers":             list("AllowUsers"),
		"denyUsers":              list("DenyUsers"),
		"allowGroups":            list("AllowGroups"),
		"x11Forwarding":          boolVal("X11Forwarding", true),
		"permitEmptyPasswords":   boolVal("PermitEmptyPasswords", false),
		"kbdInteractive":         boolVal("KbdInteractiveAuthentication", false),
	}
}

func (a *App) isFake() bool {
	if a == nil {
		return false
	}
	if a.fake || a.root != "" {
		return true
	}
	return os.Getenv("NEBULA_SHIELD_FAKE") == "1"
}
