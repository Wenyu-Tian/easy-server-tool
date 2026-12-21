package agentrt

import (
	"bufio"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func readFixture(t *testing.T, rel string) [][]byte {
	t.Helper()
	f, err := os.Open(filepath.Join("testdata", rel))
	if err != nil {
		t.Fatalf("open fixture %s: %v", rel, err)
	}
	defer f.Close()
	var lines [][]byte
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), 2*1024*1024)
	for sc.Scan() {
		lines = append(lines, append([]byte(nil), sc.Bytes()...))
	}
	if err := sc.Err(); err != nil {
		t.Fatalf("scan fixture %s: %v", rel, err)
	}
	return lines
}

func parseFixture(t *testing.T, rel string) []Event {
	t.Helper()
	var all []Event
	for _, line := range readFixture(t, rel) {
		all = append(all, ParseLine(line)...)
	}
	return all
}

func TestParseClaudeBasic(t *testing.T) {
	evs := parseFixture(t, "claude/basic.jsonl")
	var text strings.Builder
	var sawInit, sawToolUse, sawToolResult, sawUsage, sawResult, sawRaw bool
	for _, ev := range evs {
		switch ev.Type {
		case "init":
			sawInit = true
			if ev.SessionID != "sess-123" {
				t.Fatalf("init session = %q", ev.SessionID)
			}
		case "text":
			text.WriteString(ev.Text)
		case "tool_use":
			sawToolUse = true
			if ev.Tool != "Bash" {
				t.Fatalf("tool = %q", ev.Tool)
			}
			if !strings.Contains(string(ev.ToolInput), "ls -la") {
				t.Fatalf("tool input = %s", ev.ToolInput)
			}
		case "tool_result":
			sawToolResult = true
			if !strings.Contains(string(ev.ToolOut), "file1") || ev.IsError {
				t.Fatalf("tool result = %s err=%v", ev.ToolOut, ev.IsError)
			}
		case "usage":
			sawUsage = true
			if !strings.Contains(string(ev.Usage), "input_tokens") {
				t.Fatalf("usage = %s", ev.Usage)
			}
		case "result":
			sawResult = true
			if ev.IsError || ev.Text != "Hello world" || ev.SessionID != "sess-123" {
				t.Fatalf("result event = %+v", ev)
			}
			if ev.CostUSD < 0.01 {
				t.Fatalf("cost = %v", ev.CostUSD)
			}
			if !strings.Contains(string(ev.Usage), "output_tokens") {
				t.Fatalf("result usage = %s", ev.Usage)
			}
		case "raw":
			sawRaw = true
			if !strings.Contains(string(ev.Raw), "unknown_future_event") {
				t.Fatalf("raw = %s", ev.Raw)
			}
		}
	}
	if !sawInit || !sawToolUse || !sawToolResult || !sawUsage || !sawResult || !sawRaw {
		t.Fatalf("missing events: init=%v tool_use=%v tool_result=%v usage=%v result=%v raw=%v",
			sawInit, sawToolUse, sawToolResult, sawUsage, sawResult, sawRaw)
	}
	// Streaming deltas yield "Hello " + "world", plus assistant text.
	if !strings.Contains(text.String(), "Hello ") || !strings.Contains(text.String(), "Hello world") {
		t.Fatalf("accumulated text = %q", text.String())
	}
	for _, ev := range evs {
		if ev.SessionID != "" && ev.SessionID != "sess-123" {
			t.Fatalf("unexpected session %q", ev.SessionID)
		}
	}
}

func TestParseClaudeError(t *testing.T) {
	evs := parseFixture(t, "claude/error.jsonl")
	found := false
	for _, ev := range evs {
		if ev.Type == "result" {
			found = true
			if !ev.IsError {
				t.Fatalf("expected IsError")
			}
			if !strings.Contains(ev.Text, "401") {
				t.Fatalf("result text = %q", ev.Text)
			}
		}
	}
	if !found {
		t.Fatal("no result event")
	}
	if code := classifyAgentError("", "", "API Error: 401 Unauthorized", "success", true); code != "auth" {
		t.Fatalf("classify auth = %q", code)
	}
}

func TestParseMalformedAndSkips(t *testing.T) {
	evs := parseFixture(t, "claude/malformed.jsonl")
	if len(evs) == 0 {
		t.Fatal("expected events from valid lines in malformed fixture")
	}
	var hasText, hasResult bool
	for _, ev := range evs {
		if ev.Type == "text" && ev.Text == "partial ok" {
			hasText = true
		}
		if ev.Type == "result" && ev.SessionID == "sess-m" {
			hasResult = true
		}
		if ev.Type == "text" && ev.Text == "" {
			t.Fatalf("empty text event")
		}
	}
	if !hasText || !hasResult {
		t.Fatalf("hasText=%v hasResult=%v", hasText, hasResult)
	}

	// Direct edge cases.
	if got := ParseLine([]byte("")); len(got) != 0 {
		t.Fatalf("empty line -> %v", got)
	}
	if got := ParseLine([]byte("   ")); len(got) != 0 {
		t.Fatalf("blank line -> %v", got)
	}
	if got := ParseLine([]byte("{not json")); len(got) != 0 {
		t.Fatalf("invalid json -> %v", got)
	}
	if got := ParseLine([]byte("plain text line")); len(got) != 1 || got[0].Type != "raw" {
		t.Fatalf("plain text -> %v", got)
	}
	if got := ParseLine([]byte("null")); len(got) != 0 {
		t.Fatalf("null -> %v", got)
	}
	if got := ParseLine([]byte("[1,2]")); len(got) != 1 || got[0].Type != "raw" {
		t.Fatalf("array -> %v", got)
	}
}

func TestParseOverlongLineTruncated(t *testing.T) {
	big := strings.Repeat("A", maxLineBytes+1000)
	line := `{"type":"assistant","message":{"content":[{"type":"text","text":"` + big + `"}]}}`
	evs := ParseLine([]byte(line))
	// Truncated at 1MB => invalid JSON => skipped, without panic or huge alloc.
	if len(evs) != 0 {
		t.Fatalf("expected invalid truncated line to be skipped, got %d events", len(evs))
	}

	// Valid JSON line padded with whitespace >1MB should still parse the object
	// if within the cap; beyond the cap it is cut and skipped.
	fits := `{"type":"result","result":"ok"}` + strings.Repeat(" ", maxLineBytes-40)
	if evs := ParseLine([]byte(fits)); len(evs) != 1 || evs[0].Type != "result" || evs[0].Text != "ok" {
		t.Fatalf("fits line -> %+v", evs)
	}
}

func TestParseLineSplitterOverlong(t *testing.T) {
	var lines [][]byte
	ls := newLineSplitter(func(line []byte) {
		lines = append(lines, append([]byte(nil), line...))
	})
	over := strings.Repeat("x", maxLineBytes+500)
	ls.Write([]byte("short\n" + over + "\nafter\n"))
	ls.Write([]byte("tail-no-newline"))
	ls.Flush()
	if len(lines) != 4 {
		t.Fatalf("got %d lines, want 4", len(lines))
	}
	if string(lines[0]) != "short" || string(lines[3]) != "tail-no-newline" || string(lines[2]) != "after" {
		t.Fatalf("unexpected lines: %q %q", lines[0], lines[2])
	}
	if len(lines[1]) != maxLineBytes {
		t.Fatalf("overlong line len = %d, want %d", len(lines[1]), maxLineBytes)
	}
}

func TestParseLineSplitterPartialChunks(t *testing.T) {
	var lines [][]byte
	ls := newLineSplitter(func(line []byte) {
		lines = append(lines, append([]byte(nil), line...))
	})
	for _, chunk := range []string{`{"type":"res`, `ult","result":"half"}`, "\r\n", `{"a":1}`, "\n"} {
		ls.Write([]byte(chunk))
	}
	ls.Flush()
	if len(lines) != 2 {
		t.Fatalf("got %d lines, want 2", len(lines))
	}
	if evs := ParseLine(lines[0]); len(evs) != 1 || evs[0].Type != "result" || evs[0].Text != "half" {
		t.Fatalf("rejoined partial line -> %+v", evs)
	}
}

func TestParseCodexBasic(t *testing.T) {
	evs := parseFixture(t, "codex/basic.jsonl")
	var sawInit, sawText, sawToolUse, sawToolResult, sawUsage, sawRaw bool
	for _, ev := range evs {
		switch ev.Type {
		case "init":
			sawInit = true
			if ev.SessionID != "thread-abc" {
				t.Fatalf("session = %q", ev.SessionID)
			}
		case "text":
			if ev.Text == "All done." {
				sawText = true
			}
		case "tool_use":
			sawToolUse = true
			if ev.Tool != "command" {
				t.Fatalf("tool = %q", ev.Tool)
			}
		case "tool_result":
			if ev.Tool == "command" {
				sawToolResult = true
				if ev.IsError {
					t.Fatalf("command tool result marked error")
				}
				if !strings.Contains(string(ev.ToolOut), "file1") {
					t.Fatalf("tool out = %s", ev.ToolOut)
				}
			}
		case "usage":
			sawUsage = true
			if !strings.Contains(string(ev.Usage), "output_tokens") {
				t.Fatalf("usage = %s", ev.Usage)
			}
		case "raw":
			if strings.Contains(string(ev.Raw), "brand_new_event") {
				sawRaw = true
			}
		}
	}
	if !sawInit || !sawText || !sawToolUse || !sawToolResult || !sawUsage || !sawRaw {
		t.Fatalf("missing: init=%v text=%v tool_use=%v tool_result=%v usage=%v raw=%v",
			sawInit, sawText, sawToolUse, sawToolResult, sawUsage, sawRaw)
	}
}

func TestParseCodexFailed(t *testing.T) {
	evs := parseFixture(t, "codex/failed.jsonl")
	found := false
	for _, ev := range evs {
		if ev.Type == "result" && ev.IsError {
			found = true
			if !strings.Contains(ev.Text, "rate limit") {
				t.Fatalf("failed text = %q", ev.Text)
			}
		}
	}
	if !found {
		t.Fatal("no error result event")
	}
	if code := classifyAgentError("", "", "rate limit exceeded", "", true); code != "rate_limited" {
		t.Fatalf("classify = %q", code)
	}
}

func TestParseUnknownFieldsPassthrough(t *testing.T) {
	line := []byte(`{"type":"weird","nested":{"a":[1,2,3]},"extra":"keep"}`)
	evs := ParseLine(line)
	if len(evs) != 1 || evs[0].Type != "raw" {
		t.Fatalf("events = %+v", evs)
	}
	if string(evs[0].Raw) != string(line) {
		t.Fatalf("raw = %s", evs[0].Raw)
	}
}

func TestRedactSecrets(t *testing.T) {
	in := "key=sk-ant-abcdefghijklmnop1234 gh=ghp_ABCDEFGHIJKLMNOPQRSTUVWX tok=wy_AbCdEf1234567890 end"
	out := RedactSecrets(in)
	for _, leak := range []string{"sk-ant-abcdefghijklmnop1234", "ghp_ABCDEFGHIJKLMNOPQRSTUVWX", "wy_AbCdEf1234567890"} {
		if strings.Contains(out, leak) {
			t.Fatalf("leaked %q in %q", leak, out)
		}
	}
	if strings.Count(out, "[REDACTED]") != 3 {
		t.Fatalf("redacted output = %q", out)
	}
	// Short lookalikes are left alone.
	if got := RedactSecrets("task wy_short ok"); got != "task wy_short ok" {
		t.Fatalf("unexpected redact: %q", got)
	}
}
