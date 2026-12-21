package agentrt

import (
	"context"
	"os"
	"path/filepath"
	"strings"
)

// codexSandbox maps the plugin permission mode to codex's -s sandbox flag.
// "plan"/"read-only"/"readonly" -> read-only; everything else -> workspace-write.
func codexSandbox(mode string) string {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "plan", "read-only", "readonly", "read_only":
		return "read-only"
	default:
		return "workspace-write"
	}
}

// codexArgv builds the `codex exec` argv. The prompt is passed via stdin and
// the final message is written by codex to lastMsgPath.
func codexArgv(req RunRequest, bin, cwd, lastMsgPath string) []string {
	// -a/--ask-for-approval and -s/--sandbox are top-level codex flags in
	// 0.179.x and are rejected after the `exec` subcommand; they are placed
	// before `exec` so both the contract flags and the real CLI accept them.
	argv := []string{
		bin,
		"-s", codexSandbox(req.PermissionMode),
		"-a", "never",
		"exec",
		"--json",
		"-o", lastMsgPath,
		"-C", cwd,
	}
	if !insideGitRepo(cwd) {
		argv = append(argv, "--skip-git-repo-check")
	}
	if m := strings.TrimSpace(req.Model); m != "" {
		argv = append(argv, "--model", m)
	}
	return argv
}

// insideGitRepo reports whether dir or one of its parents contains a .git entry.
func insideGitRepo(dir string) bool {
	d, err := filepath.Abs(dir)
	if err != nil {
		return false
	}
	for {
		if _, err := os.Stat(filepath.Join(d, ".git")); err == nil {
			return true
		}
		parent := filepath.Dir(d)
		if parent == d {
			return false
		}
		d = parent
	}
}

// runCodex runs the codex CLI with JSONL output and a temp last-message file.
func (r *runner) runCodex(ctx context.Context, req RunRequest, cwd string) RunResult {
	bin := findAgentBinary("codex", r.agentRoot)
	if bin == "" {
		return RunResult{
			ExitCode:  -1,
			Status:    StatusFailed,
			ErrorCode: "agent_not_installed",
			ErrorMsg:  "codex CLI not found (PATH, ~/.local/bin, nvm bin, or WENYU_CODEX_BIN)",
		}
	}

	f, err := os.CreateTemp("", "nebula-wenyu-lastmsg-*.txt")
	if err != nil {
		return RunResult{ExitCode: -1, Status: StatusFailed, ErrorCode: "spawn_failed", ErrorMsg: "create last message file: " + err.Error()}
	}
	lastMsgPath := f.Name()
	_ = f.Close()
	defer func() { _ = os.Remove(lastMsgPath) }()

	prompt := req.Prompt
	if s := strings.TrimSpace(req.SystemPrompt); s != "" {
		prompt = s + "\n\n" + prompt
	}

	var agg streamAggregate
	sp := spawnSpec{
		Argv:         codexArgv(req, bin, cwd, lastMsgPath),
		Env:          buildEnv(req, nil),
		Cwd:          cwd,
		Stdin:        []byte(prompt),
		Timeout:      req.Timeout,
		Idle:         req.IdleTimeout,
		MaxOutput:    maxOutputBytes,
		OnStdoutLine: agg.lineHandler(),
	}
	sr := runProcess(ctx, sp)
	res := agg.finish(sr, false)

	// Prefer codex's own last-message file when it has content.
	if data, rerr := os.ReadFile(lastMsgPath); rerr == nil {
		if lm := strings.TrimSpace(RedactSecrets(string(data))); lm != "" {
			res.LastMessage = lm
		}
	}
	return res
}
