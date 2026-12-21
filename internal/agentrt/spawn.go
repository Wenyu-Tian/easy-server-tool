package agentrt

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"
)

// spawnSpec describes a child process to run.
type spawnSpec struct {
	Argv      []string
	Env       []string
	Cwd       string
	Stdin     []byte
	Timeout   time.Duration
	Idle      time.Duration
	MaxOutput int
	// OnStdoutLine is called for every complete stdout line (if non-nil).
	OnStdoutLine func(line []byte)
}

// spawnResult is the raw process outcome before adapter-specific decisions.
type spawnResult struct {
	ExitCode  int
	Stdout    string
	Stderr    string
	TimedOut  bool
	IdleOut   bool
	Cancelled bool
	StartErr  error
	Duration  time.Duration
}

const (
	termGrace     = 1500 * time.Millisecond
	forceReturn   = 3500 * time.Millisecond
	defaultCap    = maxOutputBytes
	stderrCapSize = 64 * 1024
	drainGrace    = 500 * time.Millisecond
)

// tailBuffer keeps the last max bytes written to it.
type tailBuffer struct {
	mu  sync.Mutex
	max int
	buf []byte
}

func newTailBuffer(max int) *tailBuffer {
	if max <= 0 {
		max = defaultCap
	}
	return &tailBuffer{max: max}
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	if len(p) > 0 {
		t.mu.Lock()
		if len(p) >= t.max {
			t.buf = append(t.buf[:0], p[len(p)-t.max:]...)
		} else if len(t.buf)+len(p) > t.max {
			keep := t.max - len(p)
			t.buf = append(t.buf[:0], t.buf[len(t.buf)-keep:]...)
			t.buf = append(t.buf, p...)
		} else {
			t.buf = append(t.buf, p...)
		}
		t.mu.Unlock()
	}
	return len(p), nil
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return string(t.buf)
}

// runProcess spawns argv in its own process group, enforces timeout, idle
// timeout and ctx cancellation, and guarantees a return within ~3.5s of a kill
// trigger. It never invokes a shell unless argv itself is sh.
func runProcess(ctx context.Context, sp spawnSpec) spawnResult {
	res := spawnResult{ExitCode: -1}
	start := time.Now()
	if len(sp.Argv) == 0 {
		res.StartErr = errors.New("empty argv")
		return res
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		res.Cancelled = true
		res.Duration = time.Since(start)
		return res
	}

	// Use explicit os.Pipe handles rather than StdoutPipe so cmd.Wait never
	// closes the read ends before our readers have drained buffered output.
	outR, outW, err := os.Pipe()
	if err != nil {
		res.StartErr = err
		res.Duration = time.Since(start)
		return res
	}
	errR, errW, err := os.Pipe()
	if err != nil {
		_ = outR.Close()
		_ = outW.Close()
		res.StartErr = err
		res.Duration = time.Since(start)
		return res
	}

	cmd := exec.Command(sp.Argv[0], sp.Argv[1:]...) // argv is constructed by adapters, never shell-interpolated
	cmd.Env = sp.Env
	cmd.Dir = sp.Cwd
	cmd.Stdin = bytes.NewReader(sp.Stdin)
	cmd.Stdout = outW
	cmd.Stderr = errW
	configureProcessGroup(cmd)

	var lastActivity atomic.Int64
	lastActivity.Store(time.Now().UnixNano())
	touch := func() { lastActivity.Store(time.Now().UnixNano()) }

	stdoutBuf := newTailBuffer(sp.MaxOutput)
	stderrBuf := newTailBuffer(stderrCapSize)

	if err := cmd.Start(); err != nil {
		_ = outR.Close()
		_ = outW.Close()
		_ = errR.Close()
		_ = errW.Close()
		res.StartErr = err
		res.Duration = time.Since(start)
		return res
	}
	// Parent's copies of the write ends must be closed so readers see EOF when
	// every holder (including grandchildren) exits.
	_ = outW.Close()
	_ = errW.Close()
	registerChildPID(cmd.Process.Pid)
	defer unregisterChildPID(cmd.Process.Pid)

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		defer outR.Close()
		var splitter *lineSplitter
		if sp.OnStdoutLine != nil {
			splitter = newLineSplitter(sp.OnStdoutLine)
		}
		buf := make([]byte, 32*1024)
		for {
			n, rerr := outR.Read(buf)
			if n > 0 {
				touch()
				_, _ = stdoutBuf.Write(buf[:n])
				if splitter != nil {
					splitter.Write(buf[:n])
				}
			}
			if rerr != nil {
				break
			}
		}
		if splitter != nil {
			splitter.Flush()
		}
	}()
	go func() {
		defer wg.Done()
		defer errR.Close()
		buf := make([]byte, 16*1024)
		for {
			n, rerr := errR.Read(buf)
			if n > 0 {
				touch()
				_, _ = stderrBuf.Write(buf[:n])
			}
			if rerr != nil {
				break
			}
		}
	}()

	waitCh := make(chan error, 1)
	go func() { waitCh <- cmd.Wait() }()

	var timeoutCh <-chan time.Time
	if sp.Timeout > 0 {
		t := time.NewTimer(sp.Timeout)
		defer t.Stop()
		timeoutCh = t.C
	}

	var idleCh <-chan time.Time
	if sp.Idle > 0 {
		interval := sp.Idle / 4
		if interval < 20*time.Millisecond {
			interval = 20 * time.Millisecond
		}
		if interval > 250*time.Millisecond {
			interval = 250 * time.Millisecond
		}
		t := time.NewTicker(interval)
		defer t.Stop()
		idleCh = t.C
	}

	var waitErr error
	var killReason string // "timeout"|"idle"|"cancel"
	exited := false

	beginKill := func(reason string) {
		if killReason != "" {
			return
		}
		killReason = reason
		killProcessTreeTerm(cmd)
		gt := time.NewTimer(termGrace)
		defer gt.Stop()
		dt := time.NewTimer(forceReturn)
		defer dt.Stop()
		graceCh := gt.C
		for {
			select {
			case waitErr = <-waitCh:
				exited = true
				return
			case <-graceCh:
				graceCh = nil
				// SIGTERM did not finish in time: SIGKILL the whole group.
				killProcessTreeKill(cmd)
			case <-dt.C:
				return
			}
		}
	}

loop:
	for {
		select {
		case waitErr = <-waitCh:
			exited = true
			break loop
		case <-ctx.Done():
			beginKill("cancel")
			break loop
		case <-timeoutCh:
			timeoutCh = nil
			beginKill("timeout")
			break loop
		case <-idleCh:
			if killReason != "" || sp.Idle <= 0 {
				continue
			}
			if time.Since(time.Unix(0, lastActivity.Load())) >= sp.Idle {
				beginKill("idle")
				break loop
			}
		}
	}

	if !exited {
		// Ensure the process group is dead and reap asynchronously.
		killProcessTreeKill(cmd)
		go func() { <-waitCh }()
	} else if killReason != "" {
		// Natural exit after SIGTERM: make sure no straggler child remains.
		killProcessTreeKill(cmd)
	}

	// Wait for readers to drain buffered output, bounded so runProcess always
	// returns promptly even if a grandchild kept a pipe open.
	readDone := make(chan struct{})
	go func() { wg.Wait(); close(readDone) }()
	limit := drainGrace
	if r := forceReturn - time.Since(start); r < limit {
		limit = r
	}
	if limit > 0 {
		t := time.NewTimer(limit)
		select {
		case <-readDone:
			t.Stop()
		case <-t.C:
			_ = outR.Close()
			_ = errR.Close()
			select {
			case <-readDone:
			case <-time.After(100 * time.Millisecond):
			}
		}
	} else {
		_ = outR.Close()
		_ = errR.Close()
	}

	res.Stdout = stdoutBuf.String()
	res.Stderr = stderrBuf.String()
	res.Duration = time.Since(start)

	if killReason != "" {
		switch killReason {
		case "timeout":
			res.TimedOut = true
		case "idle":
			res.IdleOut = true
		case "cancel":
			res.Cancelled = true
		}
		res.ExitCode = -1
		return res
	}

	if waitErr != nil {
		var ee *exec.ExitError
		if errors.As(waitErr, &ee) {
			res.ExitCode = ee.ExitCode()
		} else {
			res.ExitCode = -1
		}
	} else {
		res.ExitCode = 0
	}
	return res
}

// execLook checks that file exists and is executable, returning it.
func execLook(file string) (string, error) {
	st, err := os.Stat(file)
	if err != nil {
		return "", err
	}
	if st.IsDir() {
		return "", os.ErrPermission
	}
	if st.Mode()&0o111 == 0 {
		return "", os.ErrPermission
	}
	return file, nil
}

// lineSplitter splits a byte stream on \n, truncates overlong (>1MB) lines,
// and invokes onLine for each non-empty line.
type lineSplitter struct {
	mu       sync.Mutex
	partial  []byte
	overflow bool
	onLine   func(line []byte)
}

const maxLineBytes = 1 << 20 // 1MB

func newLineSplitter(onLine func(line []byte)) *lineSplitter {
	return &lineSplitter{onLine: onLine}
}

func (l *lineSplitter) Write(p []byte) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for len(p) > 0 {
		if l.overflow {
			idx := bytes.IndexByte(p, '\n')
			if idx < 0 {
				return // discard overflow bytes until newline
			}
			l.emitLocked(l.partial)
			l.partial = l.partial[:0]
			l.overflow = false
			p = p[idx+1:]
			continue
		}
		idx := bytes.IndexByte(p, '\n')
		if idx < 0 {
			if len(l.partial)+len(p) > maxLineBytes {
				room := maxLineBytes - len(l.partial)
				if room > 0 {
					l.partial = append(l.partial, p[:room]...)
				}
				l.overflow = true
			} else {
				l.partial = append(l.partial, p...)
			}
			return
		}
		if len(l.partial)+idx > maxLineBytes {
			room := maxLineBytes - len(l.partial)
			if room > 0 {
				l.partial = append(l.partial, p[:room]...)
			}
			l.emitLocked(l.partial)
			l.partial = l.partial[:0]
			p = p[idx+1:]
			continue
		}
		l.partial = append(l.partial, p[:idx]...)
		l.emitLocked(l.partial)
		l.partial = l.partial[:0]
		p = p[idx+1:]
	}
}

func (l *lineSplitter) emitLocked(line []byte) {
	line = bytes.TrimSuffix(line, []byte("\r"))
	if len(line) == 0 {
		return
	}
	if l.onLine != nil {
		l.onLine(line)
	}
}

// Flush emits any trailing partial line when the stream ends.
func (l *lineSplitter) Flush() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.partial) == 0 {
		l.overflow = false
		return
	}
	line := l.partial
	l.partial = nil
	l.overflow = false
	l.emitLocked(line)
}

// formatSpawnError converts a start error to an error code and message.
func formatSpawnError(err error) (code, msg string) {
	if err == nil {
		return "", ""
	}
	var pe *os.PathError
	if errors.As(err, &pe) && pe.Op == "chdir" {
		return "cwd_invalid", fmt.Sprintf("working directory invalid: %v", err)
	}
	if errors.Is(err, exec.ErrNotFound) || errors.Is(err, os.ErrNotExist) {
		return "agent_not_installed", fmt.Sprintf("agent binary not found: %v", err)
	}
	if errors.Is(err, os.ErrPermission) {
		return "agent_not_executable", fmt.Sprintf("agent binary not executable: %v", err)
	}
	return "spawn_failed", err.Error()
}
