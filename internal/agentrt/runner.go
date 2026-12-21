// Package agentrt is the Wenyu Bots agent runtime: it spawns local agent
// CLIs (claude, codex) and shell scripts in isolated process groups, enforces
// timeouts/idle timeouts/cancellation, caps global and per-directory
// concurrency, parses streaming JSONL output and redacts secrets.
package agentrt

import (
	"context"
	"os"
	"strconv"
	"strings"
	"time"
)

// Options configures a Runner created by NewRunner.
type Options struct {
	MaxAgents int    // per-run/global cap override (0 = derive)
	AgentRoot string // optional override directory for agent binaries (WENYU_AGENT_ROOT)
	GlobalMax int    // global concurrency cap (0 = MaxAgents, then env WENYU_MAX_AGENTS, then 8)
}

// AgentInfo describes a probed agent binary.
type AgentInfo struct {
	ID        string `json:"id"`
	Installed bool   `json:"installed"`
	Path      string `json:"path"`
	Version   string `json:"version,omitempty"`
	Error     string `json:"error,omitempty"`
}

// RunRequest is one dispatch to an agent runtime.
type RunRequest struct {
	Agent          string
	Model          string
	Prompt         string
	Cwd            string
	WorkDir        string
	PermissionMode string // "safe"|"yolo"
	Timeout        time.Duration
	IdleTimeout    time.Duration
	Env            map[string]string
	DispatchID     string
	TaskID         string
	RunID          string
	Token          string
	BaseURL        string // host loopback base, e.g. http://127.0.0.1:3000
	MaxTurns       int
	SystemPrompt   string
}

// RunResult is the terminal outcome of a RunRequest.
type RunResult struct {
	ExitCode    int    `json:"exitCode"`
	Status      string `json:"status"` // succeeded|failed|timed_out|cancelled
	Output      string `json:"output"`
	LastMessage string `json:"lastMessage"`
	ErrorCode   string `json:"errorCode,omitempty"`
	ErrorMsg    string `json:"errorMsg,omitempty"`
	UsageJSON   string `json:"usageJson,omitempty"`
	SessionID   string `json:"sessionId,omitempty"`
}

// Runner executes agent dispatches and probes installed agents.
type Runner interface {
	Run(ctx context.Context, req RunRequest) RunResult
	Doctor(ctx context.Context) []AgentInfo
}

// Status values for RunResult.Status.
const (
	StatusSucceeded = "succeeded"
	StatusFailed    = "failed"
	StatusTimedOut  = "timed_out"
	StatusCancelled = "cancelled"
)

const (
	defaultGlobalMax = 8
	maxGlobalMax     = 64
	maxOutputBytes   = 256 * 1024
)

// NewRunner builds a Runner. Global concurrency defaults to 8 and can be
// overridden by opts.GlobalMax, opts.MaxAgents or env WENYU_MAX_AGENTS.
func NewRunner(opts Options) Runner {
	n := opts.GlobalMax
	if n <= 0 {
		n = opts.MaxAgents
	}
	if n <= 0 {
		if v, err := strconv.Atoi(strings.TrimSpace(os.Getenv("WENYU_MAX_AGENTS"))); err == nil && v > 0 {
			n = v
		}
	}
	if n <= 0 {
		n = defaultGlobalMax
	}
	if n > maxGlobalMax {
		n = maxGlobalMax
	}
	return &runner{
		globalMax: n,
		agentRoot: strings.TrimSpace(opts.AgentRoot),
		sem:       make(chan struct{}, n),
		locks:     make(map[string]*dirLock),
	}
}

// Run dispatches on req.Agent. Unknown agents fail with errorCode
// "unknown_agent". Global and per-directory concurrency are enforced, and a
// cancelled context before start returns Status "cancelled" without spawning.
func (r *runner) Run(ctx context.Context, req RunRequest) RunResult {
	if ctx == nil {
		ctx = context.Background()
	}
	agent := strings.ToLower(strings.TrimSpace(req.Agent))
	switch agent {
	case "shell", "claude", "codex":
	default:
		return RunResult{
			ExitCode:  -1,
			Status:    StatusFailed,
			ErrorCode: "unknown_agent",
			ErrorMsg:  "unknown agent: " + req.Agent,
		}
	}
	if ctx.Err() != nil {
		return canceledBeforeStart()
	}

	cwd := resolveCwd(req)

	// Per-directory serialization first (cancellable), then the global cap so
	// queued same-directory runs do not occupy global slots.
	releaseDir, ok := r.acquireDir(ctx, cwd)
	if !ok {
		return canceledBeforeStart()
	}
	defer releaseDir()

	select {
	case r.sem <- struct{}{}:
	case <-ctx.Done():
		return canceledBeforeStart()
	}
	defer func() { <-r.sem }()

	if ctx.Err() != nil {
		return canceledBeforeStart()
	}

	req.Agent = agent
	switch agent {
	case "shell":
		return r.runShell(ctx, req, cwd)
	case "claude":
		return r.runClaude(ctx, req, cwd)
	default:
		return r.runCodex(ctx, req, cwd)
	}
}

func canceledBeforeStart() RunResult {
	return RunResult{ExitCode: -1, Status: StatusCancelled, ErrorCode: "cancelled", ErrorMsg: "cancelled before start"}
}

// resolveCwd picks req.Cwd when it is an existing directory, else req.WorkDir
// (falling back to the process working directory).
func resolveCwd(req RunRequest) string {
	if req.Cwd != "" {
		if st, err := os.Stat(req.Cwd); err == nil && st.IsDir() {
			return req.Cwd
		}
	}
	if req.WorkDir != "" {
		return req.WorkDir
	}
	if wd, err := os.Getwd(); err == nil {
		return wd
	}
	return "."
}
