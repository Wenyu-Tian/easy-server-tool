// Package obs provides process-wide structured logging, rotating log files and
// Prometheus metrics for NEBULA Console. It has no third-party dependencies.
package obs

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Env var names understood by InitLogger / HTTPMiddleware.
const (
	EnvLogFormat   = "LOG_FORMAT"    // text (default) | json
	EnvLogLevel    = "LOG_LEVEL"     // debug | info | warn | error (default info)
	EnvLogMaxMB    = "LOG_MAX_MB"    // per-file size before rotation (default 20)
	EnvLogMaxFiles = "LOG_MAX_FILES" // number of files kept incl. current (default 5)
	EnvLogHTTP     = "LOG_HTTP"      // off | all | api (default api)
)

// RotatingWriter is a size-based rotating file writer. When the active file
// exceeds maxBytes it is renamed to <name>.1 (shifting older files up) and a
// fresh active file is opened. At most maxFiles files are kept in total.
type RotatingWriter struct {
	mu       sync.Mutex
	path     string
	maxBytes int64
	maxFiles int
	file     *os.File
	size     int64
	closed   bool
}

// NewRotatingWriter opens (creating if needed) path with the given limits.
func NewRotatingWriter(path string, maxBytes int64, maxFiles int) (*RotatingWriter, error) {
	if maxBytes <= 0 {
		maxBytes = 20 << 20
	}
	if maxFiles <= 0 {
		maxFiles = 5
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	w := &RotatingWriter{path: path, maxBytes: maxBytes, maxFiles: maxFiles}
	if err := w.openLocked(); err != nil {
		return nil, err
	}
	return w, nil
}

func (w *RotatingWriter) openLocked() error {
	f, err := os.OpenFile(w.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return err
	}
	w.file = f
	w.size = st.Size()
	return nil
}

// Write implements io.Writer.
func (w *RotatingWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.file == nil {
		return 0, errors.New("log file closed")
	}
	// Rotate before writing if this write would overflow the limit.
	if w.size > 0 && w.size+int64(len(p)) > w.maxBytes {
		if err := w.rotateLocked(); err != nil {
			return 0, err
		}
	}
	n, err := w.file.Write(p)
	w.size += int64(n)
	return n, err
}

func (w *RotatingWriter) rotateLocked() error {
	if w.file != nil {
		_ = w.file.Close()
		w.file = nil
	}
	if w.maxFiles > 1 {
		// Drop the oldest, then shift .(n-1) -> .n down to base -> .1
		oldest := fmt.Sprintf("%s.%d", w.path, w.maxFiles-1)
		_ = os.Remove(oldest)
		for i := w.maxFiles - 2; i >= 1; i-- {
			src := fmt.Sprintf("%s.%d", w.path, i)
			dst := fmt.Sprintf("%s.%d", w.path, i+1)
			_ = os.Rename(src, dst)
		}
		_ = os.Rename(w.path, w.path+".1")
	} else {
		_ = os.Remove(w.path)
	}
	w.size = 0
	return w.openLocked()
}

// Close closes the active file. Subsequent writes fail.
func (w *RotatingWriter) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return nil
	}
	w.closed = true
	if w.file != nil {
		err := w.file.Close()
		w.file = nil
		return err
	}
	return nil
}

// Sync flushes the active file to disk (best effort).
func (w *RotatingWriter) Sync() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.file == nil {
		return nil
	}
	return w.file.Sync()
}

// LogFileInfo describes one log file on disk.
type LogFileInfo struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
}

// LoggerState is the process-wide logging state.
type LoggerState struct {
	mu     sync.RWMutex
	logger *slog.Logger
	file   *RotatingWriter
	path   string
	format string
	level  string
	levelV slog.Level
}

var state = &LoggerState{
	logger: slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo})),
	format: "text",
	level:  "info",
	levelV: slog.LevelInfo,
}

// L returns the process-wide structured logger. Never nil.
func L() *slog.Logger {
	state.mu.RLock()
	l := state.logger
	state.mu.RUnlock()
	if l == nil {
		return slog.Default()
	}
	return l
}

func parseLevel(raw string) (slog.Level, string) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "debug":
		return slog.LevelDebug, "debug"
	case "warn", "warning":
		return slog.LevelWarn, "warn"
	case "error":
		return slog.LevelError, "error"
	default:
		return slog.LevelInfo, "info"
	}
}

func envInt(key string, def int) int {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

// InitLogger configures the global logger from environment variables and
// attaches the rotating file DATA_DIR/logs/nebula.log. If the log file cannot
// be opened, logging continues to stdout only and an error is returned.
func InitLogger(dataDir string) error {
	format := strings.ToLower(strings.TrimSpace(os.Getenv(EnvLogFormat)))
	if format == "" {
		format = "text"
	}
	if format != "json" {
		format = "text"
	}
	lvl, lvlName := parseLevel(os.Getenv(EnvLogLevel))
	maxMB := envInt(EnvLogMaxMB, 20)
	if maxMB <= 0 {
		maxMB = 20
	}
	maxFiles := envInt(EnvLogMaxFiles, 5)
	if maxFiles <= 0 {
		maxFiles = 5
	}

	var out io.Writer = os.Stdout
	var rw *RotatingWriter
	logPath := ""
	var retErr error
	if strings.TrimSpace(dataDir) != "" {
		logDir := filepath.Join(dataDir, "logs")
		logPath = filepath.Join(logDir, "nebula.log")
		w, err := NewRotatingWriter(logPath, int64(maxMB)<<20, maxFiles)
		if err != nil {
			retErr = fmt.Errorf("无法创建日志文件 %s: %w", logPath, err)
			logPath = ""
		} else {
			rw = w
			out = io.MultiWriter(os.Stdout, rw)
		}
	}

	opts := &slog.HandlerOptions{Level: lvl}
	var handler slog.Handler
	if format == "json" {
		handler = slog.NewJSONHandler(out, opts)
	} else {
		handler = slog.NewTextHandler(out, opts)
	}
	logger := slog.New(handler)

	state.mu.Lock()
	oldFile := state.file
	state.logger = logger
	state.file = rw
	state.path = logPath
	state.format = format
	state.level = lvlName
	state.levelV = lvl
	state.mu.Unlock()
	if oldFile != nil {
		_ = oldFile.Close()
	}

	// Route the standard library logger through slog so legacy log.Printf calls
	// also reach the rotating file.
	log.SetOutput(&slogWriter{})
	log.SetFlags(0)
	return retErr
}

// slogWriter adapts stdlib log output onto slog at info level.
type slogWriter struct{}

func (w *slogWriter) Write(p []byte) (int, error) {
	msg := strings.TrimRight(string(p), "\n")
	if msg != "" {
		L().Info(msg, "component", "std")
	}
	return len(p), nil
}

// Close flushes and closes the log file. Safe to call multiple times.
func Close() error {
	state.mu.Lock()
	f := state.file
	state.file = nil
	state.path = ""
	state.mu.Unlock()
	if f != nil {
		_ = f.Sync()
		return f.Close()
	}
	return nil
}

// LogStatus reports the active log path, format and level.
func LogStatus() (path, format, level string) {
	state.mu.RLock()
	defer state.mu.RUnlock()
	return state.path, state.format, state.level
}

// LogFiles lists the active log file and its rotated siblings.
func LogFiles() []LogFileInfo {
	path, _, _ := LogStatus()
	if path == "" {
		return []LogFileInfo{}
	}
	out := []LogFileInfo{}
	candidates := []string{path}
	// discover .1 .. .N
	for i := 1; i <= 64; i++ {
		candidates = append(candidates, fmt.Sprintf("%s.%d", path, i))
	}
	for _, c := range candidates {
		st, err := os.Stat(c)
		if err != nil || st.IsDir() {
			continue
		}
		out = append(out, LogFileInfo{Name: filepath.Base(c), Size: st.Size()})
	}
	return out
}

// ReadLogTail returns up to maxLines tail lines of the active log file. When
// level is non-empty (debug/info/warn/error) only lines of that level are
// returned. Invalid/unknown levels are ignored.
func ReadLogTail(maxLines int, level string) ([]string, error) {
	if maxLines <= 0 {
		maxLines = 200
	}
	if maxLines > 500 {
		maxLines = 500
	}
	path, _, _ := LogStatus()
	if path == "" {
		return []string{}, nil
	}
	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []string{}, nil
		}
		return nil, err
	}
	defer f.Close()
	// Read tail efficiently: for moderate files read all lines into a ring.
	ring := make([]string, maxLines)
	n := 0
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		line := sc.Text()
		ring[n%maxLines] = line
		n++
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	total := n
	if total > maxLines {
		total = maxLines
	}
	lines := make([]string, 0, total)
	lvl := strings.ToLower(strings.TrimSpace(level))
	for i := n - total; i < n; i++ {
		if i < 0 {
			continue
		}
		line := ring[i%maxLines]
		if lvl != "" && !lineMatchesLevel(line, lvl) {
			continue
		}
		lines = append(lines, line)
	}
	return lines, nil
}

func lineMatchesLevel(line, lvl string) bool {
	upper := strings.ToUpper(lvl)
	lower := strings.ToLower(lvl)
	// text handler: level=WARN ; json handler: "level":"WARN"
	return strings.Contains(line, "level="+upper) || strings.Contains(line, `"level":"`+upper+`"`) || strings.Contains(line, " "+lower+" ")
}

// LogDebugEnabled reports whether debug logging is active.
func LogDebugEnabled() bool {
	state.mu.RLock()
	defer state.mu.RUnlock()
	return state.levelV <= slog.LevelDebug
}

// With returns a logger derived from the global logger.
func With(args ...any) *slog.Logger { return L().With(args...) }

var _ = context.Background
var _ = time.Now
