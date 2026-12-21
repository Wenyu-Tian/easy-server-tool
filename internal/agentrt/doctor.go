package agentrt

import (
	"context"
	"os"
	"strings"
	"time"
)

const doctorVersionTimeout = 2 * time.Second

// Doctor probes claude, codex and shell. It is nil-safe: calling it on a nil
// *runner works. Agent binaries are located via WENYU_CLAUDE_BIN /
// WENYU_CODEX_BIN, Options.AgentRoot, then PATH plus ~/.local/bin and nvm bin
// dirs. Version comes from `<bin> --version` with a 2s timeout. The shell
// adapter is always reported installed when /bin/sh exists.
func (r *runner) Doctor(ctx context.Context) []AgentInfo {
	root := ""
	if r != nil {
		root = r.agentRoot
	}
	if ctx == nil {
		ctx = context.Background()
	}
	out := make([]AgentInfo, 0, 3)
	for _, id := range []string{"claude", "codex"} {
		out = append(out, probeAgent(ctx, id, root))
	}
	out = append(out, probeShell())
	return out
}

// Doctor probes agents with a default runner. Convenience for callers that
// only need detection.
func Doctor(ctx context.Context) []AgentInfo {
	return (&runner{}).Doctor(ctx)
}

func probeAgent(ctx context.Context, id, root string) AgentInfo {
	info := AgentInfo{ID: id}
	bin := findAgentBinary(id, root)
	if bin == "" {
		info.Error = id + " CLI not found in PATH, ~/.local/bin, nvm bin dirs, or WENYU_" + strings.ToUpper(id) + "_BIN"
		return info
	}
	info.Path = bin
	info.Installed = true

	cwd := homeDir()
	if cwd == "" {
		cwd = "."
	}
	// Use a short-lived child context bounded by 2s.
	vctx, cancel := context.WithTimeout(ctx, doctorVersionTimeout)
	defer cancel()
	sr := runProcess(vctx, spawnSpec{
		Argv:      []string{bin, "--version"},
		Env:       buildEnv(RunRequest{}, nil),
		Cwd:       cwd,
		Timeout:   doctorVersionTimeout,
		MaxOutput: 16 * 1024,
	})
	if sr.StartErr != nil {
		info.Installed = false
		info.Path = ""
		info.Error = sr.StartErr.Error()
		return info
	}
	ver := firstNonEmptyLine(sr.Stdout, firstNonEmptyLine(sr.Stderr, ""))
	if sr.TimedOut || sr.Cancelled || sr.IdleOut {
		if ver == "" {
			info.Error = "version probe timed out"
			return info
		}
	} else if sr.ExitCode != 0 && ver == "" {
		info.Error = "version probe failed with exit code " + itoa(sr.ExitCode)
		return info
	}
	info.Version = ver
	return info
}

func probeShell() AgentInfo {
	sh := shellBinary()
	if st, err := os.Stat(sh); err != nil || st.IsDir() {
		return AgentInfo{ID: "shell", Installed: false, Error: "sh not found"}
	}
	return AgentInfo{ID: "shell", Installed: true, Path: sh, Version: "sh"}
}
