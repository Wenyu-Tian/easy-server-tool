package agentrt

import (
	"context"
	"encoding/json"
	"strings"
	"unicode/utf8"
)

// claudePermissionMode maps the plugin permission mode to claude's flag value.
// safe/empty -> "default"; yolo -> "bypassPermissions".
func claudePermissionMode(mode string) string {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "yolo":
		return "bypassPermissions"
	default:
		return "default"
	}
}

// claudeArgv builds the claude CLI argv. Prompt never appears in argv.
func claudeArgv(req RunRequest, bin string) []string {
	argv := []string{
		bin, "-p",
		"--output-format", "stream-json",
		"--verbose",
		"--include-partial-messages",
		"--permission-mode", claudePermissionMode(req.PermissionMode),
	}
	if m := strings.TrimSpace(req.Model); m != "" {
		argv = append(argv, "--model", m)
	}
	if s := strings.TrimSpace(req.SystemPrompt); s != "" {
		argv = append(argv, "--append-system-prompt", s)
	}
	return argv
}

// runClaude runs the claude CLI with stream-json output.
func (r *runner) runClaude(ctx context.Context, req RunRequest, cwd string) RunResult {
	bin := findAgentBinary("claude", r.agentRoot)
	if bin == "" {
		return RunResult{
			ExitCode:  -1,
			Status:    StatusFailed,
			ErrorCode: "agent_not_installed",
			ErrorMsg:  "claude CLI not found (PATH, ~/.local/bin, nvm bin, or WENYU_CLAUDE_BIN)",
		}
	}
	var agg streamAggregate
	sp := spawnSpec{
		Argv:         claudeArgv(req, bin),
		Env:          buildEnv(req, nil),
		Cwd:          cwd,
		Stdin:        []byte(req.Prompt),
		Timeout:      req.Timeout,
		Idle:         req.IdleTimeout,
		MaxOutput:    maxOutputBytes,
		OnStdoutLine: agg.lineHandler(),
	}
	sr := runProcess(ctx, sp)
	return agg.finish(sr, false)
}

// streamAggregate accumulates normalized events across JSONL lines.
type streamAggregate struct {
	text      strings.Builder
	lastMsg   string
	sessionID string
	usage     json.RawMessage
	isError   bool
	subtype   string
}

func (a *streamAggregate) lineHandler() func(line []byte) {
	return func(line []byte) {
		for _, ev := range ParseLine(line) {
			switch ev.Type {
			case "init":
				if ev.SessionID != "" {
					a.sessionID = ev.SessionID
				}
			case "text":
				a.text.WriteString(ev.Text)
			case "usage":
				if len(ev.Usage) > 0 {
					a.usage = ev.Usage
				}
			case "result":
				if ev.SessionID != "" {
					a.sessionID = ev.SessionID
				}
				if ev.Text != "" {
					a.lastMsg = ev.Text
				}
				if len(ev.Usage) > 0 {
					a.usage = ev.Usage
				}
				a.isError = ev.IsError
				a.subtype = ev.Subtype
			}
		}
	}
}

// finish converts a spawnResult + aggregate into a RunResult.
func (a *streamAggregate) finish(sr spawnResult, useStdoutOutput bool) RunResult {
	if sr.StartErr != nil {
		code, msg := formatSpawnError(sr.StartErr)
		return RunResult{ExitCode: -1, Status: StatusFailed, ErrorCode: code, ErrorMsg: msg}
	}
	var out string
	if useStdoutOutput {
		out = sr.Stdout
	} else {
		out = combineOutput(sr.Stdout, sr.Stderr)
	}
	out = RedactSecrets(out)

	last := strings.TrimSpace(a.lastMsg)
	if last == "" {
		last = strings.TrimSpace(a.text.String())
	}
	last = RedactSecrets(last)
	if len(last) > 64*1024 {
		last = last[len(last)-64*1024:]
		for len(last) > 0 && !utf8.RuneStart(last[0]) {
			last = last[1:]
		}
	}

	usage := ""
	if len(a.usage) > 0 {
		usage = string(a.usage)
	}
	res := RunResult{
		ExitCode:    sr.ExitCode,
		Output:      out,
		LastMessage: last,
		UsageJSON:   usage,
		SessionID:   a.sessionID,
	}
	stderrText := sr.Stderr
	switch {
	case sr.TimedOut:
		res.Status = StatusTimedOut
		res.ErrorCode = "timed_out"
		res.ErrorMsg = "agent exceeded timeout"
	case sr.IdleOut:
		res.Status = StatusTimedOut
		res.ErrorCode = "idle_timeout"
		res.ErrorMsg = "agent produced no output within idle timeout"
	case sr.Cancelled:
		res.Status = StatusCancelled
		res.ErrorCode = "cancelled"
		res.ErrorMsg = "agent cancelled"
	case sr.ExitCode == 0 && !a.isError:
		res.Status = StatusSucceeded
	default:
		res.Status = StatusFailed
		res.ErrorCode = classifyAgentError(stderrText, out, a.lastMsg, a.subtype, a.isError)
		msg := firstNonEmptyLine(RedactSecrets(stderrText), "")
		if msg == "" {
			msg = firstNonEmptyLine(RedactSecrets(a.lastMsg), "")
		}
		if msg == "" {
			msg = "agent exited with code " + itoa(sr.ExitCode)
		}
		res.ErrorMsg = msg
	}
	return res
}

// classifyAgentError derives an error code from stderr, output, result text
// and the result error flag.
func classifyAgentError(stderr, out, lastMsg, subtype string, isError bool) string {
	text := stderr + "\n" + lastMsg + "\n" + out
	lower := strings.ToLower(text)
	switch {
	case strings.Contains(text, "RATE_LIMITED") || strings.Contains(lower, "rate limit") || strings.Contains(lower, "rate_limit") || strings.Contains(lower, "overloaded"):
		return "rate_limited"
	case strings.Contains(lower, "delete_failed"):
		return "delete_failed"
	case strings.Contains(text, "401") || strings.Contains(lower, "unauthorized") || strings.Contains(lower, "invalid api key") || strings.Contains(lower, "authentication_error") || strings.Contains(lower, "not logged in"):
		return "auth"
	case strings.Contains(lower, "max turns") || subtype == "error_max_turns":
		return "max_turns"
	case isError:
		return "agent_error"
	default:
		return "failed"
	}
}
