package agentrt

import (
	"context"
	"os"
	"strings"
)

// shellBinary returns the POSIX shell used for the shell adapter.
func shellBinary() string {
	if st, err := os.Stat("/bin/sh"); err == nil && !st.IsDir() {
		return "/bin/sh"
	}
	return "sh"
}

// runShell executes `sh -c <req.Prompt>` with WENYU_* env injections.
func (r *runner) runShell(ctx context.Context, req RunRequest, cwd string) RunResult {
	env := buildEnv(req, nil)
	sp := spawnSpec{
		Argv:      []string{shellBinary(), "-c", req.Prompt},
		Env:       env,
		Cwd:       cwd,
		Timeout:   req.Timeout,
		Idle:      req.IdleTimeout,
		MaxOutput: maxOutputBytes,
	}
	sr := runProcess(ctx, sp)
	return shellResult(sr)
}

func shellResult(sr spawnResult) RunResult {
	if sr.StartErr != nil {
		code, msg := formatSpawnError(sr.StartErr)
		return RunResult{ExitCode: -1, Status: StatusFailed, ErrorCode: code, ErrorMsg: msg}
	}
	out := combineOutput(sr.Stdout, sr.Stderr)
	out = RedactSecrets(out)

	res := RunResult{ExitCode: sr.ExitCode, Output: out}
	switch {
	case sr.TimedOut:
		res.Status = StatusTimedOut
		res.ErrorCode = "timed_out"
		res.ErrorMsg = "process exceeded timeout"
		if tail := RedactSecrets(strings.TrimSpace(sr.Stderr)); tail != "" {
			res.ErrorMsg = "timed out: " + tailSummary(tail)
		}
	case sr.IdleOut:
		res.Status = StatusTimedOut
		res.ErrorCode = "idle_timeout"
		res.ErrorMsg = "process produced no output within idle timeout"
	case sr.Cancelled:
		res.Status = StatusCancelled
		res.ErrorCode = "cancelled"
		res.ErrorMsg = "process cancelled"
	case sr.ExitCode == 0:
		res.Status = StatusSucceeded
	default:
		res.Status = StatusFailed
		res.ErrorCode = classifyShellError(sr.Stderr + "\n" + sr.Stdout)
		res.ErrorMsg = firstNonEmptyLine(RedactSecrets(sr.Stderr), "exit code "+itoa(sr.ExitCode))
	}
	return res
}

// classifyShellError maps common failure signatures from stderr/stdout to
// structured error codes.
func classifyShellError(text string) string {
	upper := strings.ToUpper(text)
	lower := strings.ToLower(text)
	switch {
	case strings.Contains(text, "401") || strings.Contains(lower, "unauthorized") || strings.Contains(lower, "authentication failed") || strings.Contains(lower, "invalid token"):
		return "auth"
	case strings.Contains(text, "RATE_LIMITED") || strings.Contains(upper, "RATE_LIMIT"):
		return "rate_limited"
	case strings.Contains(lower, "delete_failed"):
		return "delete_failed"
	default:
		return "failed"
	}
}

// combineOutput joins stdout and stderr keeping at most maxOutputBytes from
// the tail.
func combineOutput(stdout, stderr string) string {
	out := stdout
	if stderr != "" {
		if out != "" && !strings.HasSuffix(out, "\n") {
			out += "\n"
		}
		out += stderr
	}
	if len(out) > maxOutputBytes {
		out = out[len(out)-maxOutputBytes:]
		// Avoid cutting mid-UTF-8 rune at the boundary.
		for len(out) > 0 && out[0]&0xC0 == 0x80 {
			out = out[1:]
		}
	}
	return out
}

func tailSummary(s string) string {
	const max = 1000
	if len(s) > max {
		return s[len(s)-max:]
	}
	return s
}

func firstNonEmptyLine(s, fallback string) string {
	for _, line := range strings.Split(s, "\n") {
		if t := strings.TrimSpace(line); t != "" {
			if len(t) > 500 {
				t = t[:500]
			}
			return t
		}
	}
	return fallback
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		b[i] = '-'
	}
	return string(b[i:])
}
