package agentrt

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// envAllowedPrefixes are host environment prefixes inherited by child agents.
var envAllowedPrefixes = []string{
	"LC_", "XDG_", "NVM_", "NODE_", "npm_",
}

// envAllowedExact are host environment names inherited by child agents.
var envAllowedExact = map[string]bool{
	"PATH": true, "HOME": true, "USER": true, "LOGNAME": true,
	"SHELL": true, "LANG": true, "TERM": true, "TZ": true, "TMPDIR": true,
}

// envAlwaysStrip are explicit deny names (even though most do not match the
// allow list, they are checked first for clarity and defense in depth).
var envAlwaysStrip = map[string]bool{
	"CLAUDECODE":             true,
	"CONSOLE_ENCRYPTION_KEY": true,
	"ANTHROPIC_API_KEY":      true,
}

// envAllowedNebula lists NEBULA_* names we keep if present.
var envAllowedNebula = map[string]bool{
	"NEBULA_DATA_DIR": true,
}

func hostAllowedEnvName(k string) bool {
	if k == "" {
		return false
	}
	if strings.HasPrefix(k, "CLAUDE_CODE_") || envAlwaysStrip[k] {
		return false
	}
	if strings.HasPrefix(k, "NEBULA_") {
		return envAllowedNebula[k]
	}
	if envAllowedExact[k] {
		return true
	}
	for _, p := range envAllowedPrefixes {
		if strings.HasPrefix(k, p) {
			return true
		}
	}
	return false
}

// homeDir returns the user's home directory (best effort).
func homeDir() string {
	if h := os.Getenv("HOME"); h != "" {
		return h
	}
	h, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return h
}

// nvmBinDirs returns ~/.nvm/versions/node/*/bin sorted descending by version
// directory name so the newest node toolchain wins. Nonexistent entries are
// still returned only when existing on disk.
func nvmBinDirs(home string) []string {
	if home == "" {
		return nil
	}
	base := filepath.Join(home, ".nvm", "versions", "node")
	entries, err := os.ReadDir(base)
	if err != nil {
		return nil
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		bin := filepath.Join(base, e.Name(), "bin")
		if st, err := os.Stat(bin); err == nil && st.IsDir() {
			names = append(names, bin)
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(names)))
	return names
}

// augmentPath prepends ~/.local/bin and nvm bin dirs to the existing PATH
// and appends the standard system dirs, de-duplicated.
func augmentPath(existing, home string) string {
	var dirs []string
	seen := map[string]bool{}
	add := func(d string) {
		d = strings.TrimSpace(d)
		if d == "" || seen[d] {
			return
		}
		seen[d] = true
		dirs = append(dirs, d)
	}
	if home != "" {
		add(filepath.Join(home, ".local", "bin"))
		for _, d := range nvmBinDirs(home) {
			add(d)
		}
	}
	for _, d := range filepath.SplitList(existing) {
		add(d)
	}
	for _, d := range []string{"/usr/local/bin", "/usr/bin", "/bin"} {
		add(d)
	}
	return strings.Join(dirs, string(os.PathListSeparator))
}

// buildEnv constructs the child process environment per contract §2.8:
// whitelist host vars, strip parent/session markers and secrets, augment PATH,
// then append req.Env and WENYU_* worker variables.
func buildEnv(req RunRequest, base []string) []string {
	if base == nil {
		base = os.Environ()
	}
	home := homeDir()
	var hostPath string
	var inherited []string
	var passthroughClaudeCode bool
	// req.Env is inspected for explicit CLAUDE_CODE_* / ANTHROPIC_API_KEY overrides.
	for _, kv := range base {
		eq := strings.IndexByte(kv, '=')
		if eq <= 0 {
			continue
		}
		k, v := kv[:eq], kv[eq+1:]
		if k == "HOME" && v != "" {
			home = v
		}
		if k == "PATH" {
			hostPath = v
		}
		if hostAllowedEnvName(k) {
			inherited = append(inherited, k+"="+v)
		}
	}

	out := make([]string, 0, len(inherited)+len(req.Env)+8)
	pathSet := false
	for _, kv := range inherited {
		if strings.HasPrefix(kv, "PATH=") {
			out = append(out, "PATH="+augmentPath(hostPath, home))
			pathSet = true
			continue
		}
		out = append(out, kv)
	}
	if !pathSet {
		out = append(out, "PATH="+augmentPath(hostPath, home))
	}
	_ = passthroughClaudeCode

	// req.Env appended next; any key overrides the inherited one.
	if len(req.Env) > 0 {
		keys := make([]string, 0, len(req.Env))
		for k := range req.Env {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			if k == "" || strings.ContainsAny(k, "=\x00") {
				continue
			}
			out = append(out, k+"="+req.Env[k])
		}
	}

	api := ""
	if req.BaseURL != "" {
		api = strings.TrimRight(req.BaseURL, "/") + "/api/plugins/wenyu-bots/api"
	}
	out = append(out,
		"WENYU_API="+api,
		"WENYU_TOKEN="+req.Token,
		"WENYU_DISPATCH_ID="+req.DispatchID,
		"WENYU_TASK_ID="+req.TaskID,
		"WENYU_RUN_ID="+req.RunID,
		"WENYU_PROMPT="+req.Prompt,
	)
	return out
}

var (
	redactSkRe  = regexp.MustCompile(`sk-[A-Za-z0-9_-]{8,}`)
	redactGhpRe = regexp.MustCompile(`gh[pousr]_[A-Za-z0-9]{16,}`)
	redactWyRe  = regexp.MustCompile(`wy_[A-Za-z0-9_-]{8,}`)
)

// RedactSecrets replaces common token patterns (sk-..., ghp_..., wy_...) with
// [REDACTED]. It is applied to RunResult.Output by the runtime.
func RedactSecrets(s string) string {
	if s == "" {
		return s
	}
	if strings.Contains(s, "sk-") {
		s = redactSkRe.ReplaceAllString(s, "[REDACTED]")
	}
	if strings.Contains(s, "gh") {
		s = redactGhpRe.ReplaceAllString(s, "[REDACTED]")
	}
	if strings.Contains(s, "wy_") {
		s = redactWyRe.ReplaceAllString(s, "[REDACTED]")
	}
	return s
}

// findAgentBinary locates an agent binary. Order: explicit env override
// (WENYU_CLAUDE_BIN / WENYU_CODEX_BIN), opts.AgentRoot, PATH plus
// ~/.local/bin and nvm bin dirs.
func findAgentBinary(name, root string) string {
	envName := "WENYU_" + strings.ToUpper(name) + "_BIN"
	if override := strings.TrimSpace(os.Getenv(envName)); override != "" {
		if st, err := os.Stat(override); err == nil && !st.IsDir() {
			return override
		}
		if lp, err := lookPathIn(override, os.Getenv("PATH")); err == nil {
			return lp
		}
		return ""
	}
	if root != "" {
		cand := filepath.Join(root, name)
		if st, err := os.Stat(cand); err == nil && !st.IsDir() {
			return cand
		}
	}
	searchPath := augmentPath(os.Getenv("PATH"), homeDir())
	if lp, err := lookPathIn(name, searchPath); err == nil {
		return lp
	}
	return ""
}

// lookPathIn is a small PATH search honoring executable bits.
func lookPathIn(file, pathEnv string) (string, error) {
	if strings.ContainsRune(file, os.PathSeparator) {
		return execLook(file)
	}
	for _, dir := range filepath.SplitList(pathEnv) {
		if dir == "" {
			dir = "."
		}
		p := filepath.Join(dir, file)
		if lp, err := execLook(p); err == nil {
			return lp, nil
		}
	}
	return "", os.ErrNotExist
}
