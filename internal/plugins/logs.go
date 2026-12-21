package plugins

import (
	"strings"
	"sync"
	"time"
)

// LogLine is one captured sidecar output line.
type LogLine struct {
	Ts     string `json:"ts"`
	Stream string `json:"stream"` // "stdout" | "stderr"
	Line   string `json:"line"`
}

// LogsResponse is returned by GET /api/plugins/{id}/logs.
type LogsResponse struct {
	Lines   []LogLine `json:"lines"`
	Running bool      `json:"running"`
}

const defaultRingLines = 200
const maxLogLineChars = 4000

// ringLog is a fixed-capacity in-memory line buffer. Safe for concurrent use.
type ringLog struct {
	mu    sync.Mutex
	max   int
	lines []LogLine
}

func newRingLog(max int) *ringLog {
	if max <= 0 {
		max = defaultRingLines
	}
	return &ringLog{max: max, lines: make([]LogLine, 0, max)}
}

func (r *ringLog) add(stream, line string) {
	line = strings.TrimRight(line, "\r")
	if len(line) > maxLogLineChars {
		line = line[:maxLogLineChars]
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.lines) >= r.max {
		copy(r.lines, r.lines[1:])
		r.lines = r.lines[:r.max-1]
	}
	r.lines = append(r.lines, LogLine{
		Ts:     time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		Stream: stream,
		Line:   line,
	})
}

func (r *ringLog) snapshot(n int) []LogLine {
	r.mu.Lock()
	defer r.mu.Unlock()
	if n <= 0 || n > len(r.lines) {
		n = len(r.lines)
	}
	out := make([]LogLine, n)
	copy(out, r.lines[len(r.lines)-n:])
	return out
}

// tail returns the last n lines joined with newlines (for error messages).
func (r *ringLog) tail(n int) string {
	ls := r.snapshot(n)
	if len(ls) == 0 {
		return ""
	}
	parts := make([]string, len(ls))
	for i, l := range ls {
		parts[i] = l.Line
	}
	return strings.Join(parts, " | ")
}

// lineWriter is an io.Writer that splits writes into lines and appends them to a ringLog.
type lineWriter struct {
	log    *ringLog
	stream string
	mu     sync.Mutex
	buf    string
}

func (w *lineWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.buf += string(p)
	for {
		idx := strings.IndexByte(w.buf, '\n')
		if idx < 0 {
			break
		}
		line := w.buf[:idx]
		w.buf = w.buf[idx+1:]
		if line != "" {
			w.log.add(w.stream, line)
		}
	}
	if len(w.buf) > maxLogLineChars*2 {
		w.log.add(w.stream, w.buf)
		w.buf = ""
	}
	return len(p), nil
}

// flush emits any trailing partial line.
func (w *lineWriter) flush() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.buf != "" {
		w.log.add(w.stream, w.buf)
		w.buf = ""
	}
}
