package installer

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/ssh"

	"github.com/nebula-console/nebula/internal/sshpkg"
)

// ExecEvent is a single cleaned output line emitted by ExecStreaming.
type ExecEvent struct {
	Stream string // "stdout" | "stderr"
	Line   string
}

// StreamResult is the outcome of a streaming remote command.
type StreamResult struct {
	Code       int
	Cancelled  bool
	TimedOut   bool
	StderrTail string
}

var ansiRe = regexp.MustCompile("\x1b\\[[0-9;?]*[A-Za-z]")

const (
	maxLineChars   = 4000
	maxPartialSize = 256 * 1024
	maxStderrTail  = 4000
)

// cleanLine removes carriage returns / ANSI CSI sequences and truncates to maxLineChars.
func cleanLine(line string) string {
	line = strings.ReplaceAll(line, "\r", "")
	line = ansiRe.ReplaceAllString(line, "")
	if utf8.RuneCountInString(line) > maxLineChars {
		line = string([]rune(line)[:maxLineChars])
	}
	return line
}

// lineSplitter is an io.Writer that splits incoming bytes on \r?\n and invokes
// onLine for each non-empty cleaned line. The trailing partial line is flushed
// by Flush() when the stream ends.
type lineSplitter struct {
	mu      sync.Mutex
	stream  string
	partial string
	onLine  func(stream, line string)
}

func (s *lineSplitter) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.partial += string(p)
	for {
		idx := strings.IndexByte(s.partial, '\n')
		if idx < 0 {
			break
		}
		raw := s.partial[:idx]
		s.partial = s.partial[idx+1:]
		s.emit(raw)
	}
	// Guard against unbounded memory on a gigantic line without a newline:
	// emit a truncated chunk and discard the overflow until the next newline.
	if len(s.partial) > maxPartialSize {
		chunk := s.partial[:maxPartialSize/2]
		s.partial = s.partial[maxPartialSize/2:]
		s.emit(chunk)
	}
	return len(p), nil
}

func (s *lineSplitter) emit(raw string) {
	line := strings.TrimSuffix(raw, "\r")
	if line == "" {
		return
	}
	clean := cleanLine(line)
	if clean == "" {
		return
	}
	s.onLine(s.stream, clean)
}

// Flush emits any trailing partial line that was not newline-terminated.
func (s *lineSplitter) Flush() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.partial == "" {
		return
	}
	raw := s.partial
	s.partial = ""
	s.emit(raw)
}

func trimStderrTail(tail string) string {
	n := utf8.RuneCountInString(tail)
	if n > maxStderrTail {
		return string([]rune(tail)[n-maxStderrTail:])
	}
	return tail
}

// ExecStreaming runs command on conn, streaming cleaned output lines to onEvent.
// Cancellation via ctx sends SIGTERM, then SIGKILL + session close after 1.5s,
// and forces completion after 3.5s. A per-step timeout sends SIGTERM, SIGKILL
// after 1.5s and forces completion after 2.5s. The error return is only
// non-nil when the session could not be started.
func ExecStreaming(ctx context.Context, conn *sshpkg.Conn, command string, timeoutMs int, onEvent func(ev ExecEvent)) (StreamResult, error) {
	if ctx.Err() != nil {
		return StreamResult{Code: 130, Cancelled: true}, nil
	}
	if conn == nil || conn.Client == nil {
		return StreamResult{}, errors.New("SSH 连接不可用")
	}
	sess, err := conn.Client.NewSession()
	if err != nil {
		return StreamResult{}, errors.New(sshpkg.DescribeError(err))
	}

	var evMu sync.Mutex
	emitting := true
	var stderrTail string
	emit := func(stream, line string) {
		evMu.Lock()
		defer evMu.Unlock()
		if stream == "stderr" {
			stderrTail = trimStderrTail(stderrTail + "\n" + line)
		}
		if emitting && onEvent != nil {
			onEvent(ExecEvent{Stream: stream, Line: line})
		}
	}
	outSplit := &lineSplitter{stream: "stdout", onLine: emit}
	errSplit := &lineSplitter{stream: "stderr", onLine: emit}
	sess.Stdout = outSplit
	sess.Stderr = errSplit

	if err := sess.Start(command); err != nil {
		_ = sess.Close()
		return StreamResult{}, errors.New(sshpkg.DescribeError(err))
	}

	doneCh := make(chan error, 1)
	go func() { doneCh <- sess.Wait() }()

	if timeoutMs <= 0 {
		timeoutMs = 15000
	}
	timeoutTimer := time.NewTimer(time.Duration(timeoutMs) * time.Millisecond)
	defer timeoutTimer.Stop()

	var (
		cancelled  bool
		timedOut   bool
		killTimer  *time.Timer
		killC      <-chan time.Time
		forceTimer *time.Timer
		forceC     <-chan time.Time
	)
	defer func() {
		if killTimer != nil {
			killTimer.Stop()
		}
		if forceTimer != nil {
			forceTimer.Stop()
		}
	}()

	startKill := func(forceDelay time.Duration) {
		_ = sess.Signal(ssh.SIGTERM)
		if killTimer == nil {
			killTimer = time.NewTimer(1500 * time.Millisecond)
			killC = killTimer.C
		}
		if forceTimer == nil {
			forceTimer = time.NewTimer(forceDelay)
			forceC = forceTimer.C
		}
	}

	finalize := func(waitErr error) StreamResult {
		outSplit.Flush()
		errSplit.Flush()
		evMu.Lock()
		tail := stderrTail
		emitting = false
		evMu.Unlock()
		code := 0
		if waitErr != nil {
			var ee *ssh.ExitError
			if errors.As(waitErr, &ee) {
				code = ee.ExitStatus()
			}
		}
		if cancelled {
			code = 130
		} else if timedOut {
			code = 124
		}
		_ = sess.Close()
		return StreamResult{Code: code, Cancelled: cancelled, TimedOut: timedOut, StderrTail: tail}
	}

	for {
		select {
		case waitErr := <-doneCh:
			return finalize(waitErr), nil
		case <-ctx.Done():
			if !cancelled {
				cancelled = true
				startKill(3500 * time.Millisecond)
			}
		case <-timeoutTimer.C:
			if !timedOut && !cancelled {
				timedOut = true
				startKill(2500 * time.Millisecond)
			}
		case <-killC:
			killC = nil
			_ = sess.Signal(ssh.SIGKILL)
			_ = sess.Close()
		case <-forceC:
			forceC = nil
			_ = sess.Close()
			select {
			case waitErr := <-doneCh:
				return finalize(waitErr), nil
			case <-time.After(300 * time.Millisecond):
				return finalize(nil), nil
			}
		}
	}
}
