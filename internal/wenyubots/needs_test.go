package wenyubots

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestNormalizeChoice(t *testing.T) {
	cases := []struct {
		choice, text, want string
	}{
		{"allow", "", "allow"},
		{"approve", "", "allow"},
		{"ALLOW", "", "allow"},
		{"yes", "", "allow"},
		{"允许", "", "allow"},
		{"批准", "", "allow"},
		{"deny", "", "deny"},
		{"reject", "", "deny"},
		{"拒绝", "", "deny"},
		{"no", "", "deny"},
		{"", "approve", "allow"},
		{"", "deny", "deny"},
		{"", "拒绝，因为命令危险", "deny"},
		{"", "批准执行", "allow"},
		{"", "approve plan", "allow"},
		{"", "deny-all", "deny"},
		{"", "retry", "retry"},
		{"retry", "whatever", "retry"},
		{"", "", ""},
	}
	for _, c := range cases {
		if got := normalizeChoice(c.choice, c.text); got != c.want {
			t.Errorf("normalizeChoice(%q,%q) = %q, want %q", c.choice, c.text, got, c.want)
		}
	}
}

func TestParseOptions(t *testing.T) {
	raw := `[{"value":"approve","label":"批准"},{"value":"reject","label":"拒绝"}]`
	opts := parseOptions(raw)
	if len(opts) != 2 {
		t.Fatalf("len = %d, want 2", len(opts))
	}
	if opts[0]["value"] != "approve" || opts[0]["label"] != "批准" {
		t.Fatalf("unexpected option: %v", opts[0])
	}

	opts = parseOptions(`["a","b"]`)
	if len(opts) != 2 || opts[0]["value"] != "a" || opts[0]["label"] != "a" {
		t.Fatalf("string options not normalized: %v", opts)
	}

	for _, bad := range []string{"", "   ", "not json", "{}", "null", `[1,2,3,{"x":1}]`} {
		out := parseOptions(bad)
		if out == nil {
			t.Errorf("parseOptions(%q) returned nil, want empty slice", bad)
		}
	}
	if len(parseOptions("")) != 0 {
		t.Fatal("empty options should be empty")
	}
	// JSON encoding of an empty option list must be [] not null.
	b, _ := json.Marshal(parseOptions(""))
	if string(b) != "[]" {
		t.Fatalf("empty options marshal = %s, want []", b)
	}
}

func TestParseAnswerPayload(t *testing.T) {
	m, err := parseAnswerPayload([]byte(`{"choice":"allow","remember":{"scope":"bot"}}`))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if m["choice"] != "allow" {
		t.Fatalf("choice = %v", m["choice"])
	}
	rem, ok := m["remember"].(map[string]any)
	if !ok || rem["scope"] != "bot" {
		t.Fatalf("remember = %v", m["remember"])
	}

	m, err = parseAnswerPayload([]byte("  "))
	if err != nil || len(m) != 0 {
		t.Fatalf("empty body should parse to empty map, got %v, %v", m, err)
	}

	if _, err := parseAnswerPayload([]byte(`{bad`)); err == nil {
		t.Fatal("invalid JSON should return error")
	}
	if _, err := parseAnswerPayload([]byte(`[1,2,3]`)); err == nil {
		t.Fatal("JSON array should return error")
	}
}

func TestBuildAnswerMap(t *testing.T) {
	m := buildAnswerMap(needAnswerInput{Choice: "allow", Text: "yes", Reason: "ok"})
	if m["choice"] != "allow" || m["text"] != "yes" || m["reason"] != "ok" {
		t.Fatalf("unexpected map: %v", m)
	}
	if _, ok := m["remember"]; ok {
		t.Fatal("nil remember should be omitted")
	}
	m = buildAnswerMap(needAnswerInput{Remember: map[string]any{"scope": "bot"}})
	if _, ok := m["remember"]; !ok {
		t.Fatal("remember should be kept")
	}
}

func TestTruncateTitle(t *testing.T) {
	if got := truncateTitle("hello   world\nagain", 60); got != "hello world again" {
		t.Fatalf("collapse = %q", got)
	}
	if got := truncateTitle("  ", 10); got != "" {
		t.Fatalf("blank = %q", got)
	}
	long := strings.Repeat("中", 100)
	got := truncateTitle(long, 60)
	runes := []rune(got)
	if len(runes) != 60 {
		t.Fatalf("len = %d, want 60", len(runes))
	}
	if !strings.HasSuffix(got, "…") {
		t.Fatalf("expected ellipsis: %q", got)
	}
	if got := truncateTitle("short", 0); got != "" {
		t.Fatalf("n=0 = %q", got)
	}
	if got := truncateTitle("abc", 1); got != "a" {
		t.Fatalf("n=1 = %q", got)
	}
	exact := strings.Repeat("字", 10)
	if got := truncateTitle(exact, 10); got != exact {
		t.Fatalf("exact length must be unchanged: %q", got)
	}
}

func TestExtractAnswerLabel(t *testing.T) {
	opts := []map[string]any{
		{"value": "allow", "label": "允许"},
		{"value": "deny", "label": "拒绝"},
	}
	if got := extractAnswerLabel(opts, "allow", ""); got != "允许" {
		t.Fatalf("label lookup = %q", got)
	}
	if got := extractAnswerLabel(opts, "deny", ""); got != "拒绝" {
		t.Fatalf("label lookup = %q", got)
	}
	if got := extractAnswerLabel(opts, "allow", "用文本回答"); got != "用文本回答" {
		t.Fatalf("text should win: %q", got)
	}
	if got := extractAnswerLabel(opts, "unknown", ""); got != "unknown" {
		t.Fatalf("fallback to value: %q", got)
	}
	if got := extractAnswerLabel(opts, "", ""); got != "已确认" {
		t.Fatalf("default label = %q", got)
	}
}

func TestNeedDedupeKey(t *testing.T) {
	k1 := needDedupeKey("dsp_abc", "要删除哪些文件？")
	k2 := needDedupeKey("dsp_abc", "要删除哪些文件？")
	k3 := needDedupeKey("dsp_abc", "另一个问题")
	k4 := needDedupeKey("dsp_other", "要删除哪些文件？")
	if k1 != k2 {
		t.Fatal("same input must produce same key")
	}
	if k1 == k3 || k1 == k4 {
		t.Fatal("different dispatch/question must produce different keys")
	}
	if !strings.HasPrefix(k1, "dsp_abc:") {
		t.Fatalf("key prefix = %q", k1)
	}
	parts := strings.SplitN(k1, ":", 2)
	if len(parts) != 2 || len(parts[1]) != 16 {
		t.Fatalf("hash part = %q, want 16 hex chars", parts)
	}
	if k4[:len("dsp_other:")] != "dsp_other:" || k4[len("dsp_other:"):] != parts[1] {
		t.Fatalf("question hash should not depend on dispatch: %q", k4)
	}
}

func TestAskOptionsJSON(t *testing.T) {
	if got := askOptionsJSON("permission", nil); !strings.Contains(got, `"allow"`) || !strings.Contains(got, `"deny"`) {
		t.Fatalf("permission default options = %s", got)
	}
	if got := askOptionsJSON("question", nil); got != "[]" {
		t.Fatalf("question default options = %s", got)
	}
	if got := askOptionsJSON("question", json.RawMessage(`[{"value":"a","label":"A"}]`)); got != `[{"label":"A","value":"a"}]` && got != `[{"value":"a","label":"A"}]` {
		t.Fatalf("custom options = %s", got)
	}
	// Empty array for permission falls back to allow/deny defaults.
	if got := askOptionsJSON("permission", json.RawMessage(`[]`)); !strings.Contains(got, `"allow"`) {
		t.Fatalf("empty permission options = %s", got)
	}
	// Invalid raw JSON falls back to defaults.
	if got := askOptionsJSON("question", json.RawMessage(`not-json`)); got != "[]" {
		t.Fatalf("invalid options = %s", got)
	}
}

func TestParseVerifyCmd(t *testing.T) {
	cases := []struct {
		raw, want string
	}{
		{``, ""},
		{`null`, ""},
		{`{}`, ""},
		{`[]`, ""},
		{`"go test ./..."`, "go test ./..."},
		{`{"cmd":"npm test"}`, "npm test"},
		{`{"cmds":["go build ./...","go test ./..."]}`, "go build ./... && go test ./..."},
		{`{"cmd":"  go vet ./...  "}`, "go vet ./..."},
	}
	for _, c := range cases {
		if got := parseVerifyCmd(c.raw); got != c.want {
			t.Errorf("parseVerifyCmd(%q) = %q, want %q", c.raw, got, c.want)
		}
	}
}

func TestNeedInsertHandlerMap(t *testing.T) {
	m := needInsert{
		BotID: "bot_1", ChatID: "chat_1", RunID: "run_1", TaskID: "task_1", DispatchID: "dsp_1",
		Kind: "permission", Title: "请求执行：rm -rf build", Body: "rm -rf build",
		OptionsJSON: `[{"value":"allow","label":"允许"}]`, Risk: "high", ArgvJSON: `["rm","-rf","build"]`,
	}.handlerMap()
	if m["botId"] != "bot_1" || m["bot_id"] != "bot_1" || m["dispatch_id"] != "dsp_1" {
		t.Fatalf("alias mismatch: %v", m)
	}
	if m["priority"] != "normal" || m["risk"] != "high" || m["kind"] != "permission" {
		t.Fatalf("defaults not applied: %v", m)
	}
	opts, _ := m["options"].([]map[string]any)
	if len(opts) != 1 || opts[0]["value"] != "allow" {
		t.Fatalf("options = %v", m["options"])
	}
}

func TestNeedField(t *testing.T) {
	m := map[string]any{"dispatch_id": "dsp_x", "botId": "bot_y"}
	if got := needField(m, "dispatchId", "dispatch_id"); got != "dsp_x" {
		t.Fatalf("got %q", got)
	}
	if got := needField(m, "botId", "bot_id"); got != "bot_y" {
		t.Fatalf("got %q", got)
	}
	if got := needField(m, "missing", "nope"); got != "" {
		t.Fatalf("got %q", got)
	}
}

func TestNeedViewMap(t *testing.T) {
	rec := needRec{
		ID: "need_1", BotID: "bot_1", ChatID: "chat_1", Kind: "plan_approval",
		Title: "计划待审批", Body: "摘要", OptionsJSON: `[{"value":"approve","label":"批准"}]`,
		Priority: "normal", Risk: "low", Status: "pending",
	}
	v := rec.viewMap()
	if v["id"] != "need_1" || v["question"] != "计划待审批" || v["title"] != "计划待审批" {
		t.Fatalf("unexpected view: %v", v)
	}
	opts, _ := v["options"].([]map[string]any)
	if len(opts) != 1 {
		t.Fatalf("options = %v", v["options"])
	}
	if _, ok := v["dispatch_id"]; ok {
		t.Fatal("view map should only carry camelCase fields")
	}
}

func TestW4TruncateRunes(t *testing.T) {
	if got := w4TruncateRunes("abc", 5); got != "abc" {
		t.Fatalf("got %q", got)
	}
	if got := w4TruncateRunes("abcdef", 4); got != "abc…" {
		t.Fatalf("got %q", got)
	}
	if got := w4TruncateRunes("abc", 0); got != "" {
		t.Fatalf("got %q", got)
	}
}

func TestW4ISO(t *testing.T) {
	ts := time.Date(2026, 1, 2, 3, 4, 5, 6000000, time.UTC)
	if got := w4ISO(ts); got != "2026-01-02T03:04:05.006Z" {
		t.Fatalf("w4ISO = %q", got)
	}
}
