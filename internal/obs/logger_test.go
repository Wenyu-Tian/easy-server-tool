package obs

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRotatingWriterRotatesAndKeepsFiles(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "logs", "nebula.log")
	w, err := NewRotatingWriter(path, 100, 3)
	if err != nil {
		t.Fatalf("NewRotatingWriter: %v", err)
	}
	line := strings.Repeat("a", 40) + "\n"
	for i := 0; i < 12; i++ {
		if _, err := w.Write([]byte(line)); err != nil {
			t.Fatalf("write %d: %v", i, err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	// With 100-byte limit and 41-byte lines, each file holds 2 lines (82B);
	// maxFiles=3 keeps nebula.log, .1, .2.
	for _, name := range []string{"nebula.log", "nebula.log.1", "nebula.log.2"} {
		st, err := os.Stat(filepath.Join(dir, "logs", name))
		if err != nil {
			t.Fatalf("expected %s to exist: %v", name, err)
		}
		if st.Size() == 0 || st.Size() > 100 {
			t.Fatalf("%s size=%d unexpected", name, st.Size())
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "logs", "nebula.log.3")); !os.IsNotExist(err) {
		t.Fatalf("nebula.log.3 should not exist (maxFiles=3), err=%v", err)
	}
}

func TestInitLoggerWritesFileAndTail(t *testing.T) {
	dir := t.TempDir()
	t.Setenv(EnvLogFormat, "text")
	t.Setenv(EnvLogLevel, "debug")
	t.Setenv(EnvLogMaxMB, "20")
	t.Setenv(EnvLogMaxFiles, "5")
	if err := InitLogger(dir); err != nil {
		t.Fatalf("InitLogger: %v", err)
	}
	defer Close()
	L().Info("hello nebula", "k", "v")
	L().Warn("careful now")
	L().Debug("debug detail")

	path, format, level := LogStatus()
	if format != "text" || level != "debug" {
		t.Fatalf("status format=%q level=%q", format, level)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("log file missing: %v", err)
	}
	lines, err := ReadLogTail(10, "")
	if err != nil {
		t.Fatalf("ReadLogTail: %v", err)
	}
	joined := strings.Join(lines, "\n")
	if !strings.Contains(joined, "hello nebula") || !strings.Contains(joined, "careful now") {
		t.Fatalf("tail missing messages: %s", joined)
	}
	warns, err := ReadLogTail(10, "warn")
	if err != nil {
		t.Fatalf("ReadLogTail warn: %v", err)
	}
	if len(warns) != 1 || !strings.Contains(warns[0], "careful now") {
		t.Fatalf("warn filter unexpected: %v", warns)
	}
	files := LogFiles()
	if len(files) == 0 {
		t.Fatalf("LogFiles empty")
	}
}

func TestInitLoggerJSONFormat(t *testing.T) {
	dir := t.TempDir()
	t.Setenv(EnvLogFormat, "json")
	t.Setenv(EnvLogLevel, "info")
	if err := InitLogger(dir); err != nil {
		t.Fatalf("InitLogger: %v", err)
	}
	defer Close()
	L().Error("boom", "code", 42)
	lines, _ := ReadLogTail(5, "error")
	if len(lines) != 1 || !strings.Contains(lines[0], `"level":"ERROR"`) || !strings.Contains(lines[0], `"msg":"boom"`) {
		t.Fatalf("json line unexpected: %v", lines)
	}
}
