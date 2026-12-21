package servershield

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// Runner is the host execution abstraction used by every server-shield
// feature (contract §1). Tests inject FakeRunner so the real host is never
// modified.
type Runner interface {
	Run(ctx context.Context, name string, args ...string) (stdout, stderr string, exitCode int, err error)
	// RunShell runs script with `sh -c` on unix and `cmd /C` on windows.
	RunShell(ctx context.Context, script string, timeout time.Duration) (stdout, stderr string, exitCode int, err error)
	GOOS() string
}

// maxCmdOutputBytes caps captured stdout/stderr per command (1MB).
const maxCmdOutputBytes = 1 << 20

// defaultCmdTimeout bounds Run when the caller's context has no deadline.
const defaultCmdTimeout = 25 * time.Second

// limitBuffer keeps at most max bytes and discards the rest while still
// reporting success so the child process never blocks on a full pipe.
type limitBuffer struct {
	buf bytes.Buffer
	max int
}

func (l *limitBuffer) Write(p []byte) (int, error) {
	rem := l.max - l.buf.Len()
	if rem > 0 {
		if len(p) > rem {
			_, _ = l.buf.Write(p[:rem])
		} else {
			_, _ = l.buf.Write(p)
		}
	}
	return len(p), nil
}

func (l *limitBuffer) String() string { return l.buf.String() }

// localRunner executes commands on the local host via exec.CommandContext.
type localRunner struct{}

func (r *localRunner) GOOS() string { return runtime.GOOS }

func (r *localRunner) Run(ctx context.Context, name string, args ...string) (string, string, int, error) {
	if name == "" {
		return "", "", 127, errors.New("命令为空")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, defaultCmdTimeout)
		defer cancel()
	}
	cmd := exec.CommandContext(ctx, name, args...)
	stdout := &limitBuffer{max: maxCmdOutputBytes}
	stderr := &limitBuffer{max: maxCmdOutputBytes}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	cmd.Stdin = nil
	err := cmd.Run()
	code := 0
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			code = ee.ExitCode()
			if code == 0 {
				code = 1
			}
		} else {
			code = 127
			if ctx.Err() == context.DeadlineExceeded {
				return stdout.String(), stderr.String(), 124, errors.New("命令执行超时")
			}
		}
		if code == -1 {
			code = 1
		}
	}
	if ctx.Err() == context.DeadlineExceeded {
		return stdout.String(), stderr.String(), 124, errors.New("命令执行超时")
	}
	return stdout.String(), stderr.String(), code, err
}

func (r *localRunner) RunShell(ctx context.Context, script string, timeout time.Duration) (string, string, int, error) {
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	if ctx == nil {
		ctx = context.Background()
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var name string
	var args []string
	if runtime.GOOS == "windows" {
		name = "cmd"
		args = []string{"/C", script}
	} else {
		name = "sh"
		args = []string{"-c", script}
	}
	return r.Run(runCtx, name, args...)
}

// FakeRunner returns deterministic canned outputs from files under
// $NEBULA_SHIELD_ROOT/fake/ and never executes a real command. For a command
// `name arg1 arg2...` it looks up `<binary>_<sanitized first arg>.out`
// (e.g. `sshd -T` -> fake/sshd_-T.out, `ufw status verbose` ->
// fake/ufw_status.out, `systemctl is-active ssh` ->
// fake/systemctl_is-active.out). Missing files yield an empty success.
type FakeRunner struct {
	Root string
}

// NewFakeRunner builds a FakeRunner rooted at root.
func NewFakeRunner(root string) *FakeRunner {
	return &FakeRunner{Root: strings.TrimSpace(root)}
}

func (r *FakeRunner) GOOS() string { return runtime.GOOS }

func sanitizeFakeToken(s string) string {
	s = strings.TrimSpace(s)
	var b strings.Builder
	for _, c := range s {
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9', c == '_', c == '-', c == '.':
			b.WriteRune(c)
		default:
			b.WriteRune('_')
		}
	}
	out := b.String()
	if out == "" {
		return "none"
	}
	return out
}

// FakeKey returns the fixture file base name (without .out) for a command.
func FakeKey(name string, args ...string) string {
	base := sanitizeFakeToken(filepath.Base(name))
	if len(args) == 0 || strings.TrimSpace(args[0]) == "" {
		return base
	}
	return base + "_" + sanitizeFakeToken(args[0])
}

func (r *FakeRunner) lookup(keys ...string) (string, bool) {
	if r == nil || strings.TrimSpace(r.Root) == "" {
		return "", false
	}
	var candidates []string
	for _, key := range keys {
		candidates = append(candidates, filepath.Join(r.Root, "fake", key+".out"))
		if !strings.HasSuffix(key, ".out") {
			candidates = append(candidates, filepath.Join(r.Root, "fake", key))
		}
	}
	for _, p := range candidates {
		b, err := os.ReadFile(p)
		if err == nil {
			return string(b), true
		}
	}
	return "", false
}

func (r *FakeRunner) Run(ctx context.Context, name string, args ...string) (string, string, int, error) {
	if ctx != nil && ctx.Err() != nil {
		return "", "", 124, ctx.Err()
	}
	base := sanitizeFakeToken(filepath.Base(name))
	key := FakeKey(name, args...)
	// Try the most specific fixture first (`<bin>_<arg1>_<arg2>.out`), then the
	// contract key (`<bin>_<arg1>.out`), then `<bin>.out`.
	var keys []string
	if len(args) > 1 {
		parts := make([]string, len(args))
		for i, a := range args {
			parts[i] = sanitizeFakeToken(a)
		}
		keys = append(keys, base+"_"+strings.Join(parts, "_"))
	}
	keys = append(keys, key)
	if base != key {
		keys = append(keys, base)
	}
	if out, ok := r.lookup(keys...); ok {
		return out, "", 0, nil
	}
	return "", "", 0, nil
}

func (r *FakeRunner) RunShell(ctx context.Context, script string, timeout time.Duration) (string, string, int, error) {
	if ctx != nil && ctx.Err() != nil {
		return "", "", 124, ctx.Err()
	}
	if out, ok := r.lookup("shell"); ok {
		return out, "", 0, nil
	}
	return "", "", 0, nil
}
