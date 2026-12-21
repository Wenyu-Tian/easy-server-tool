package cronmgr

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	unitDirPrefix   = "/etc/systemd/system/"
	unitNamePrefix  = "nebula-cron-"
	defaultTimeout  = 300
	maxTimeoutSec   = 86400
	maxCommandBytes = 4000
)

var (
	taskNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,40}$`)
	userNameRe = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`)
)

// ValidateTaskName validates the slug used for unit names.
func ValidateTaskName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", fmt.Errorf("任务名称不能为空")
	}
	if !taskNameRe.MatchString(name) {
		return "", fmt.Errorf("任务名称不合法：仅支持小写字母、数字和连字符，长度 2–41 位，且须以字母或数字开头")
	}
	return name, nil
}

// ValidateUser validates a Linux user name (existence is checked on the host).
func ValidateUser(raw string) (string, error) {
	user := strings.TrimSpace(raw)
	if user == "" {
		user = "root"
	}
	if !userNameRe.MatchString(user) {
		return "", fmt.Errorf("运行用户不合法：仅支持小写字母、数字、下划线和连字符，须以字母或下划线开头，最长 32 位")
	}
	return user, nil
}

// ValidateCommand validates the shell command stored in the service unit.
func ValidateCommand(raw string) (string, error) {
	cmd := raw
	if strings.TrimSpace(cmd) == "" {
		return "", fmt.Errorf("命令不能为空")
	}
	if strings.ContainsRune(cmd, '\x00') {
		return "", fmt.Errorf("命令不能包含 NUL 字符")
	}
	if strings.ContainsAny(cmd, "\r\n") {
		return "", fmt.Errorf("命令必须为单行，不能包含换行符")
	}
	if len(cmd) > maxCommandBytes {
		return "", fmt.Errorf("命令过长（最多 %d 字节）", maxCommandBytes)
	}
	return cmd, nil
}

// ValidateTimeout validates timeoutSec and applies the default.
func ValidateTimeout(sec int) (int, error) {
	if sec == 0 {
		return defaultTimeout, nil
	}
	if sec < 1 || sec > maxTimeoutSec {
		return 0, fmt.Errorf("超时秒数必须在 1–%d 之间", maxTimeoutSec)
	}
	return sec, nil
}

// SanitizeUnitDescription strips control characters and escapes systemd
// specifier "%" so the value is safe inside a unit Description= line.
func SanitizeUnitDescription(s string) string {
	s = strings.TrimSpace(s)
	var b strings.Builder
	for _, r := range s {
		switch {
		case r == '\n' || r == '\r' || r == '\t':
			b.WriteRune(' ')
		case r < 0x20 || r == 0x7f:
			// drop control characters
		case r == '%':
			b.WriteString("%%")
		default:
			b.WriteRune(r)
		}
	}
	out := b.String()
	if len(out) > 300 {
		out = out[:300]
	}
	return out
}

// SystemdExecArg renders a shell command as a safe `/bin/sh -c` argument for
// ExecStart=. Single quotes are shell-escaped as '\” and, because systemd
// unescapes backslashes and % specifiers inside quotes, every backslash and
// percent sign in the resulting argument is doubled.
func SystemdExecArg(cmd string) string {
	var b strings.Builder
	b.WriteByte('\'')
	for _, r := range cmd {
		switch r {
		case '\'':
			b.WriteString(`'\''`)
		case '\\':
			b.WriteString(`\\`)
		case '%':
			b.WriteString(`%%`)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('\'')
	return b.String()
}

// UnescapeSystemdExecArg reverses SystemdExecArg.
func UnescapeSystemdExecArg(arg string) string {
	arg = strings.TrimSpace(arg)
	if len(arg) >= 2 && arg[0] == '\'' && arg[len(arg)-1] == '\'' {
		arg = arg[1 : len(arg)-1]
	}
	var b strings.Builder
	for i := 0; i < len(arg); {
		switch {
		case strings.HasPrefix(arg[i:], `'\''`):
			b.WriteByte('\'')
			i += 4
		case arg[i] == '\\' && i+1 < len(arg) && arg[i+1] == '\\':
			b.WriteByte('\\')
			i += 2
		case arg[i] == '%' && i+1 < len(arg) && arg[i+1] == '%':
			b.WriteByte('%')
			i += 2
		default:
			b.WriteByte(arg[i])
			i++
		}
	}
	return b.String()
}

// ServiceUnitParams are the inputs for the oneshot service unit.
type ServiceUnitParams struct {
	Name        string
	DisplayName string
	Command     string
	User        string
	TimeoutSec  int
}

// BuildServiceUnit renders nebula-cron-<name>.service.
func BuildServiceUnit(p ServiceUnitParams) string {
	descName := strings.TrimSpace(p.DisplayName)
	if descName == "" {
		descName = p.Name
	}
	timeout := p.TimeoutSec
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	return fmt.Sprintf(`[Unit]
Description=Nebula Cron: %s
After=network-online.target

[Service]
Type=oneshot
User=%s
ExecStart=/bin/sh -c %s
TimeoutStartSec=%ds
StandardOutput=journal
StandardError=journal
`, SanitizeUnitDescription(descName), p.User, SystemdExecArg(p.Command), timeout)
}

// TimerUnitParams are the inputs for the timer unit.
type TimerUnitParams struct {
	Name       string
	OnCalendar string
}

// BuildTimerUnit renders nebula-cron-<name>.timer.
func BuildTimerUnit(p TimerUnitParams) string {
	return fmt.Sprintf(`[Unit]
Description=Nebula Cron Timer: %s

[Timer]
OnCalendar=%s
Persistent=true
AccuracySec=1s
Unit=%s%s.service

[Install]
WantedBy=timers.target
`, p.Name, p.OnCalendar, unitNamePrefix, p.Name)
}

// ParsedService holds fields recovered from a service unit file.
type ParsedService struct {
	DisplayName string
	User        string
	Command     string
	TimeoutSec  int
}

// ParseServiceUnit extracts the managed fields from a service unit file.
func ParseServiceUnit(content string) ParsedService {
	out := ParsedService{TimeoutSec: defaultTimeout}
	for _, raw := range strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		switch {
		case strings.HasPrefix(line, "Description=Nebula Cron: "):
			out.DisplayName = strings.ReplaceAll(strings.TrimPrefix(line, "Description=Nebula Cron: "), "%%", "%")
		case strings.HasPrefix(line, "User="):
			out.User = strings.TrimSpace(strings.TrimPrefix(line, "User="))
		case strings.HasPrefix(line, "ExecStart=/bin/sh -c "):
			out.Command = UnescapeSystemdExecArg(strings.TrimPrefix(line, "ExecStart=/bin/sh -c "))
		case strings.HasPrefix(line, "TimeoutStartSec="):
			v := strings.TrimSuffix(strings.TrimSpace(strings.TrimPrefix(line, "TimeoutStartSec=")), "s")
			if n, err := strconv.Atoi(v); err == nil && n > 0 {
				out.TimeoutSec = n
			}
		}
	}
	return out
}

// ParseTimerUnit extracts the OnCalendar expression from a timer unit file.
func ParseTimerUnit(content string) string {
	for _, raw := range strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if strings.HasPrefix(line, "OnCalendar=") {
			return strings.TrimSpace(strings.TrimPrefix(line, "OnCalendar="))
		}
	}
	return ""
}

/* ------------------------------ crontab parsing ------------------------------ */

// CronLine is one parsed entry from crontab -l or /etc/cron.d/*.
type CronLine struct {
	Schedule string `json:"schedule"`
	User     string `json:"user,omitempty"`
	Command  string `json:"command"`
	Raw      string `json:"raw"`
}

var cronEnvRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*\s*=`)

// splitCronFields splits the first n whitespace-separated fields off line and
// returns the remaining text (trimmed of leading spaces).
func splitCronFields(line string, n int) ([]string, string, bool) {
	fields := make([]string, 0, n)
	i := 0
	L := len(line)
	for len(fields) < n {
		for i < L && (line[i] == ' ' || line[i] == '\t') {
			i++
		}
		if i >= L {
			return fields, "", false
		}
		start := i
		for i < L && line[i] != ' ' && line[i] != '\t' {
			i++
		}
		fields = append(fields, line[start:i])
	}
	for i < L && (line[i] == ' ' || line[i] == '\t') {
		i++
	}
	rest := strings.TrimSpace(line[i:])
	if rest == "" {
		return fields, "", false
	}
	return fields, rest, true
}

// ParseCronLines parses crontab-style content. When withUser is true (files in
// /etc/cron.d) the 6th token is interpreted as the run-as user.
func ParseCronLines(content string, withUser bool) []CronLine {
	out := make([]CronLine, 0)
	for _, raw := range strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if cronEnvRe.MatchString(line) {
			continue
		}
		// Special nicknames: @reboot, @daily, @hourly, ...
		if strings.HasPrefix(line, "@") {
			fields, rest, ok := splitCronFields(line, 1)
			if !ok {
				continue
			}
			if withUser {
				uf, cmd, ok2 := splitCronFields(rest, 1)
				if !ok2 {
					continue
				}
				out = append(out, CronLine{Schedule: fields[0], User: uf[0], Command: cmd, Raw: line})
			} else {
				out = append(out, CronLine{Schedule: fields[0], Command: rest, Raw: line})
			}
			continue
		}
		fields, rest, ok := splitCronFields(line, 5)
		if !ok {
			continue
		}
		schedule := strings.Join(fields, " ")
		if withUser {
			uf, cmd, ok2 := splitCronFields(rest, 1)
			if !ok2 {
				continue
			}
			out = append(out, CronLine{Schedule: schedule, User: uf[0], Command: cmd, Raw: line})
		} else {
			out = append(out, CronLine{Schedule: schedule, Command: rest, Raw: line})
		}
	}
	return out
}

/* ------------------------------ journal parsing ------------------------------ */

// JournalRun is one execution record parsed from journalctl output.
type JournalRun struct {
	TS       string `json:"ts"`
	Result   string `json:"result"`
	ExitCode *int   `json:"exitCode,omitempty"`
	Message  string `json:"message,omitempty"`
}

var (
	reMainExited = regexp.MustCompile(`Main process exited, code=exited, status=(\d+)`)
	reFailedRes  = regexp.MustCompile(`Failed with result '([^']+)'`)
)

// journalMessage splits a short-iso journal line into timestamp and message.
func journalMessage(line string) (ts, msg string) {
	parts := strings.SplitN(line, " ", 4)
	if len(parts) < 4 {
		return "", line
	}
	ts = normalizeJournalTS(parts[0])
	msg = parts[3]
	if idx := strings.Index(msg, ": "); idx >= 0 {
		// Strip "systemd[1]: " or "sh[123]: " identifier prefix.
		prefix := msg[:idx]
		if !strings.Contains(prefix, " ") {
			msg = msg[idx+2:]
		}
	}
	return ts, msg
}

func normalizeJournalTS(s string) string {
	if t, err := time.Parse("2006-01-02T15:04:05-0700", s); err == nil {
		return t.UTC().Format(time.RFC3339)
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t.UTC().Format(time.RFC3339)
	}
	return s
}

// ParseJournalRuns scans journal lines (chronological) and returns up to max
// execution records, newest first.
func ParseJournalRuns(lines []string, max int) []JournalRun {
	if max <= 0 {
		max = 10
	}
	runs := make([]JournalRun, 0)
	var cur *JournalRun
	finalized := false
	flush := func() {
		if cur != nil {
			runs = append(runs, *cur)
			cur = nil
			finalized = false
		}
	}
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "" || line == "-- No entries --" {
			continue
		}
		ts, msg := journalMessage(line)
		switch {
		case strings.HasPrefix(msg, "Starting "):
			flush()
			cur = &JournalRun{TS: ts}
			finalized = false
		case reMainExited.MatchString(msg):
			m := reMainExited.FindStringSubmatch(msg)
			if cur == nil {
				cur = &JournalRun{TS: ts}
			}
			if n, err := strconv.Atoi(m[1]); err == nil {
				code := n
				cur.ExitCode = &code
			}
		case reFailedRes.MatchString(msg):
			m := reFailedRes.FindStringSubmatch(msg)
			if cur == nil {
				cur = &JournalRun{TS: ts}
			}
			cur.Result = m[1]
		case strings.HasPrefix(msg, "Failed to start "):
			if cur == nil {
				continue
			}
			if cur.Result == "" {
				cur.Result = "failed"
			}
			cur.Message = msg
			flush()
			finalized = true
		case strings.HasPrefix(msg, "Finished "):
			if cur == nil {
				continue
			}
			cur.Result = "success"
			zero := 0
			if cur.ExitCode == nil {
				cur.ExitCode = &zero
			}
			flush()
			finalized = true
		case strings.HasPrefix(msg, "Deactivated successfully"):
			if cur != nil && !finalized {
				if cur.Result == "" {
					cur.Result = "success"
				}
				if cur.ExitCode == nil {
					zero := 0
					cur.ExitCode = &zero
				}
				flush()
				finalized = true
			}
		}
	}
	flush()
	if len(runs) > max {
		runs = runs[len(runs)-max:]
	}
	// newest first
	for i, j := 0, len(runs)-1; i < j; i, j = i+1, j-1 {
		runs[i], runs[j] = runs[j], runs[i]
	}
	return runs
}
