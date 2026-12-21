package apphost

import (
	"fmt"
	"sort"
	"strings"
)

/* ------------------------------ quoting ------------------------------ */

// ShellQuote wraps s in single quotes for POSIX shells.
func ShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// SystemdExecWord quotes a single ExecStart= word for systemd.
//
// Empirical rules (systemd 249, verified against a live unit):
//   - single-quoted segments are literal, except that systemd still expands
//     "%" specifiers and "$" variable references, so "%" -> "%%", "$" -> "$$";
//   - a literal single quote is written as '\” (closing quote, escaped quote,
//     reopening quote);
//   - backslash must be doubled ("\\") because systemd processes C-style
//     escapes even around single quotes, and a trailing single backslash would
//     otherwise be treated as a line continuation.
func SystemdExecWord(s string) string {
	var b strings.Builder
	b.WriteByte('\'')
	for _, ch := range s {
		switch ch {
		case '\'':
			b.WriteString(`'\''`)
		case '\\':
			b.WriteString(`\\`)
		case '%':
			b.WriteString("%%")
		case '$':
			b.WriteString("$$")
		default:
			b.WriteRune(ch)
		}
	}
	b.WriteByte('\'')
	return b.String()
}

// BuildExecStart returns the ExecStart= line for a start command wrapped in
// `/bin/sh -c 'exec <command>'` with systemd-safe quoting.
func BuildExecStart(startCommand string) string {
	return "ExecStart=/bin/sh -c " + SystemdExecWord("exec "+startCommand)
}

/* ------------------------------ env file ------------------------------ */

// escapeEnvValue escapes a value for a double-quoted systemd EnvironmentFile
// entry. systemd does not expand variables or specifiers in EnvironmentFile,
// so only backslash and double quote need escaping.
func escapeEnvValue(v string) string {
	v = strings.ReplaceAll(v, `\`, `\\`)
	v = strings.ReplaceAll(v, `"`, `\"`)
	return v
}

// SerializeEnvFile renders the EnvironmentFile content in deterministic order.
func SerializeEnvFile(env map[string]string) string {
	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	for _, k := range keys {
		b.WriteString(k)
		b.WriteString(`="`)
		b.WriteString(escapeEnvValue(env[k]))
		b.WriteString("\"\n")
	}
	return b.String()
}

// ParseEnvFile parses an EnvironmentFile written by SerializeEnvFile (and
// tolerates unquoted KEY=value lines and comments).
func ParseEnvFile(content string) map[string]string {
	out := map[string]string{}
	for _, line := range strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n") {
		s := strings.TrimSpace(line)
		if s == "" || strings.HasPrefix(s, "#") || strings.HasPrefix(s, ";") {
			continue
		}
		idx := strings.Index(s, "=")
		if idx <= 0 {
			continue
		}
		k := strings.TrimSpace(s[:idx])
		if !envKeyRe.MatchString(k) {
			continue
		}
		v := strings.TrimSpace(s[idx+1:])
		if len(v) >= 2 && v[0] == '"' && v[len(v)-1] == '"' {
			inner := v[1 : len(v)-1]
			var b strings.Builder
			for i := 0; i < len(inner); i++ {
				c := inner[i]
				if c == '\\' && i+1 < len(inner) {
					next := inner[i+1]
					if next == '"' || next == '\\' {
						b.WriteByte(next)
						i++
						continue
					}
				}
				b.WriteByte(c)
			}
			v = b.String()
		} else if len(v) >= 2 && v[0] == '\'' && v[len(v)-1] == '\'' {
			v = v[1 : len(v)-1]
		}
		out[k] = v
	}
	return out
}

/* ------------------------------ unit file ------------------------------ */

// UnitSpec carries all inputs required to render a systemd service unit.
type UnitSpec struct {
	Name          string
	DisplayName   string
	Runtime       string
	Cwd           string
	StartCommand  string
	User          string
	Env           map[string]string
	MemoryLimitMb int
	AutoRestart   bool
	PathDirs      []string
}

// UnitPath returns the systemd unit path for an app name.
func UnitPath(name string) string {
	return unitDir + "/" + unitPrefix + name + unitSuffix
}

// UnitName returns the systemd unit name for an app name.
func UnitName(name string) string {
	return unitPrefix + name + unitSuffix
}

// EnvFilePath returns the EnvironmentFile path for an app name.
func EnvFilePath(name string) string {
	return envDir + "/" + name + ".env"
}

// DefaultCwd returns the default working directory for an app name.
func DefaultCwd(name string) string {
	return defaultAppsDir + "/" + name
}

// sanitizeDescription removes control characters and escapes "%" for systemd.
func sanitizeDescription(s string) string {
	s = strings.ReplaceAll(s, "%", "%%")
	var b strings.Builder
	for _, r := range s {
		if r == '\n' || r == '\r' || r < 0x20 {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

// BuildServicePath builds a deterministic PATH value containing detected
// runtime bin directories (node/nvm, python, java, go) plus system defaults.
func BuildServicePath(rt *Runtimes) string {
	var dirs []string
	seen := map[string]bool{}
	add := func(d string) {
		d = strings.TrimSpace(d)
		if d == "" || !strings.HasPrefix(d, "/") || strings.ContainsAny(d, ":\"\n\r\x00 ") {
			return
		}
		if !seen[d] {
			seen[d] = true
			dirs = append(dirs, d)
		}
	}
	if rt != nil {
		add(rt.Node.BinDir)
		if rt.Node.RealPath != "" {
			add(dirOf(rt.Node.RealPath))
		}
		if rt.Node.Path != "" {
			add(dirOf(rt.Node.Path))
		}
		add(dirOf(rt.Python3.Path))
		add(dirOf(rt.Java.Path))
		add(dirOf(rt.Go.Path))
	}
	for _, d := range []string{"/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"} {
		add(d)
	}
	return strings.Join(dirs, ":")
}

func dirOf(p string) string {
	if p == "" {
		return ""
	}
	idx := strings.LastIndex(p, "/")
	if idx <= 0 {
		return ""
	}
	return p[:idx]
}

// BuildUnit renders the systemd unit file content.
func BuildUnit(spec UnitSpec, rt *Runtimes) string {
	if spec.User == "" {
		spec.User = "ubuntu"
	}
	display := spec.DisplayName
	if strings.TrimSpace(display) == "" {
		display = spec.Name
	}
	var b strings.Builder
	b.WriteString("[Unit]\n")
	b.WriteString("Description=Nebula App: " + sanitizeDescription(display) + "\n")
	b.WriteString("After=network-online.target\n")
	b.WriteString("Wants=network-online.target\n")
	b.WriteString("\n")
	b.WriteString("[Service]\n")
	b.WriteString("Type=simple\n")
	b.WriteString("User=" + spec.User + "\n")
	b.WriteString("WorkingDirectory=" + spec.Cwd + "\n")
	pathVal := BuildServicePath(rt)
	if pathVal != "" {
		b.WriteString("Environment=\"PATH=" + pathVal + "\"\n")
	}
	b.WriteString("EnvironmentFile=" + EnvFilePath(spec.Name) + "\n")
	b.WriteString(BuildExecStart(spec.StartCommand) + "\n")
	if spec.AutoRestart {
		b.WriteString("Restart=always\n")
		b.WriteString("RestartSec=3\n")
	} else {
		b.WriteString("Restart=no\n")
	}
	if spec.MemoryLimitMb > 0 {
		b.WriteString(fmt.Sprintf("MemoryMax=%dM\n", spec.MemoryLimitMb))
	}
	b.WriteString("StandardOutput=journal\n")
	b.WriteString("StandardError=journal\n")
	b.WriteString("\n")
	b.WriteString("[Install]\n")
	b.WriteString("WantedBy=multi-user.target\n")
	return b.String()
}

// BuildPM2Wrapper renders the shell wrapper used when processManager=pm2: it
// loads the EnvironmentFile and execs the start command.
func BuildPM2Wrapper(name, startCommand string) string {
	return "#!/bin/sh\nset -a\n. " + EnvFilePath(name) + "\nset +a\nexec " + startCommand + "\n"
}

/* ------------------------------ unit parsing ------------------------------ */

// ParsedUnit holds fields extracted from an existing systemd unit file.
type ParsedUnit struct {
	Description      string
	User             string
	WorkingDirectory string
	Environment      map[string]string
	EnvironmentFiles []string
	ExecStart        string
	MemoryMax        string
	Restart          string
}

// unquoteSystemdValue decodes a simple quoted systemd value.
func unquoteSystemdValue(v string) string {
	v = strings.TrimSpace(v)
	if len(v) >= 2 && v[0] == '"' && v[len(v)-1] == '"' {
		inner := v[1 : len(v)-1]
		inner = strings.ReplaceAll(inner, `\"`, `"`)
		inner = strings.ReplaceAll(inner, `\\`, `\`)
		inner = strings.ReplaceAll(inner, "$$", "$")
		return inner
	}
	if len(v) >= 2 && v[0] == '\'' && v[len(v)-1] == '\'' {
		return strings.ReplaceAll(v[1:len(v)-1], `'\''`, `'`)
	}
	return v
}

// ParseUnitContent extracts key fields from a systemd unit file for display
// and for orphan-unit adoption.
func ParseUnitContent(content string) ParsedUnit {
	p := ParsedUnit{Environment: map[string]string{}}
	section := ""
	for _, rawLine := range strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			section = strings.Trim(line, "[]")
			continue
		}
		idx := strings.Index(line, "=")
		if idx <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:idx])
		val := strings.TrimSpace(line[idx+1:])
		switch section {
		case "Unit":
			if key == "Description" {
				p.Description = strings.TrimPrefix(unquoteSystemdValue(val), "Nebula App: ")
			}
		case "Service":
			switch key {
			case "User":
				p.User = unquoteSystemdValue(val)
			case "WorkingDirectory":
				p.WorkingDirectory = unquoteSystemdValue(val)
			case "Environment":
				kv := unquoteSystemdValue(val)
				if eq := strings.Index(kv, "="); eq > 0 {
					p.Environment[kv[:eq]] = kv[eq+1:]
				}
			case "EnvironmentFile":
				p.EnvironmentFiles = append(p.EnvironmentFiles, strings.TrimPrefix(unquoteSystemdValue(val), "-"))
			case "ExecStart":
				raw := strings.TrimSpace(val)
				// Unwrap `/bin/sh -c '<cmd>'`.
				if rest, ok := strings.CutPrefix(raw, "/bin/sh -c "); ok {
					q := unquoteSystemdValue(rest)
					if cmd, ok := strings.CutPrefix(q, "exec "); ok {
						raw = cmd
					} else {
						raw = q
					}
				}
				p.ExecStart = raw
			case "MemoryMax":
				p.MemoryMax = unquoteSystemdValue(val)
			case "Restart":
				p.Restart = unquoteSystemdValue(val)
			}
		}
	}
	return p
}

// parseMemoryMaxMb extracts the MB value from a MemoryMax= string.
func parseMemoryMaxMb(v string) int {
	v = strings.TrimSpace(v)
	if v == "" || v == "infinity" {
		return 0
	}
	var num float64
	var unit string
	if _, err := fmt.Sscanf(v, "%f%s", &num, &unit); err != nil {
		if _, err2 := fmt.Sscanf(v, "%f", &num); err2 != nil {
			return 0
		}
		unit = ""
	}
	switch strings.ToUpper(unit) {
	case "", "M":
		return int(num)
	case "G":
		return int(num * 1024)
	case "K":
		return int(num / 1024)
	case "B":
		return int(num / (1024 * 1024))
	default:
		return int(num)
	}
}
