package api

import (
	"strings"
	"testing"
)

func TestValidTmuxSessionName(t *testing.T) {
	valid := []string{"main", "nebula-test1", "s1", "A_b-9", strings.Repeat("a", 32)}
	for _, name := range valid {
		if !ValidTmuxSessionName(name) {
			t.Errorf("ValidTmuxSessionName(%q) = false, want true", name)
		}
	}
	invalid := []string{"", "a b", "a;rm -rf /", "a'b", "中文", "a.b", "a/b", "$(id)", strings.Repeat("a", 33), "a\tb", "a\nb"}
	for _, name := range invalid {
		if ValidTmuxSessionName(name) {
			t.Errorf("ValidTmuxSessionName(%q) = true, want false", name)
		}
	}
}

func TestValidateTmuxCommand(t *testing.T) {
	if err := validateTmuxCommand(""); err != nil {
		t.Errorf("empty command should be allowed: %v", err)
	}
	if err := validateTmuxCommand("htop"); err != nil {
		t.Errorf("simple command rejected: %v", err)
	}
	if err := validateTmuxCommand("echo 'hello world' && ls -la"); err != nil {
		t.Errorf("normal shell command rejected: %v", err)
	}
	if err := validateTmuxCommand("echo hi\nrm -rf /"); err == nil {
		t.Error("command with newline should be rejected")
	}
	if err := validateTmuxCommand("echo \x00"); err == nil {
		t.Error("command with NUL should be rejected")
	}
	if err := validateTmuxCommand(strings.Repeat("x", tmuxCommandMaxLen+1)); err == nil {
		t.Error("overlong command should be rejected")
	}
}

func TestTmuxQuote(t *testing.T) {
	if got := tmuxQuote("main"); got != "'main'" {
		t.Errorf("tmuxQuote(main) = %q", got)
	}
	if got := tmuxQuote("a'b"); got != `'a'\''b'` {
		t.Errorf("tmuxQuote(a'b) = %q", got)
	}
}

func TestParseTmuxStatusOutputMissing(t *testing.T) {
	st := parseTmuxStatusOutput("h1", "NEBULA_TMUX_MISSING\n")
	if st.Installed {
		t.Fatalf("expected installed=false, got %+v", st)
	}
	if st.Sessions == nil || len(st.Sessions) != 0 {
		t.Fatalf("sessions should be empty non-nil slice: %+v", st.Sessions)
	}
	if st.HostID != "h1" {
		t.Fatalf("hostId=%q", st.HostID)
	}
}

func TestParseTmuxStatusOutputInstalledNoServer(t *testing.T) {
	raw := "NEBULA_TMUX_INSTALLED\ntmux 3.2a\nno server running on /tmp/tmux-1000/default\n"
	st := parseTmuxStatusOutput("h1", raw)
	if !st.Installed {
		t.Fatalf("expected installed=true")
	}
	if st.Version != "tmux 3.2a" {
		t.Fatalf("version=%q", st.Version)
	}
	if len(st.Sessions) != 0 {
		t.Fatalf("sessions=%+v, want empty", st.Sessions)
	}
}

func TestParseTmuxStatusOutputWithSessions(t *testing.T) {
	raw := strings.Join([]string{
		"NEBULA_TMUX_INSTALLED",
		"tmux 3.2a",
		"main\t2\t1700000000\t1\t1700000100",
		"dev\t1\t1700000200\t0\t1700000300",
		"garbage line without fields",
		"weird\tnotanumber\t0\t0\t0",
		"",
	}, "\n")
	st := parseTmuxStatusOutput("h1", raw)
	if !st.Installed || st.Version != "tmux 3.2a" {
		t.Fatalf("meta: %+v", st)
	}
	if len(st.Sessions) != 2 {
		t.Fatalf("expected 2 sessions, got %d: %+v", len(st.Sessions), st.Sessions)
	}
	s0 := st.Sessions[0]
	if s0.Name != "main" || s0.Windows != 2 || s0.Attached != 1 || s0.Created != 1700000000 || s0.Activity != 1700000100 {
		t.Fatalf("session0=%+v", s0)
	}
	s1 := st.Sessions[1]
	if s1.Name != "dev" || s1.Windows != 1 || s1.Attached != 0 {
		t.Fatalf("session1=%+v", s1)
	}
}

func TestParseTmuxStatusOutputUnknown(t *testing.T) {
	st := parseTmuxStatusOutput("h1", "some random error\n")
	if st.Installed || len(st.Sessions) != 0 {
		t.Fatalf("unexpected: %+v", st)
	}
}

func TestBuildTmuxStatusCommand(t *testing.T) {
	cmd := buildTmuxStatusCommand()
	for _, want := range []string{"command -v tmux", "tmux -V", "tmux list-sessions -F", "#{session_name}", "#{session_windows}", tmuxInstalledMarker, tmuxMissingMarker} {
		if !strings.Contains(cmd, want) {
			t.Errorf("status command missing %q: %s", want, cmd)
		}
	}
}

func TestTmuxHandlersValidation(t *testing.T) {
	e := newTestEnv(t, false)

	// GET 缺少 hostId → 400
	r := e.do("GET", "/api/tmux/session", nil)
	e.mustStatus(r, 400, "GET /api/tmux/session without hostId")
	if msg, _ := r.Body["error"].(string); msg == "" {
		t.Fatalf("expected Chinese error message, got %v", r.Body)
	}

	// GET 不存在的 host → 404
	r = e.do("GET", "/api/tmux/session?hostId=nope", nil)
	e.mustStatus(r, 404, "GET /api/tmux/session unknown host")

	// GET 别名 /api/tmux/status 同样校验
	r = e.do("GET", "/api/tmux/status", nil)
	e.mustStatus(r, 400, "GET /api/tmux/status without hostId")

	// POST 创建：缺少 hostId → 400
	r = e.do("POST", "/api/tmux/sessions", map[string]any{"name": "main"})
	e.mustStatus(r, 400, "POST /api/tmux/sessions without hostId")

	// POST 创建：非法名称 → 400（名称校验先于 SSH）
	for _, bad := range []string{"", "a b", "x;rm -rf /", "中文", strings.Repeat("n", 33)} {
		r = e.do("POST", "/api/tmux/sessions", map[string]any{"hostId": "whatever", "name": bad})
		e.mustStatus(r, 400, "POST /api/tmux/sessions invalid name "+bad)
		if msg, _ := r.Body["error"].(string); !strings.Contains(msg, "会话名称无效") {
			t.Errorf("invalid name error=%v", r.Body["error"])
		}
	}

	// POST 创建：非法命令（控制字符） → 400
	r = e.do("POST", "/api/tmux/sessions", map[string]any{"hostId": "whatever", "name": "main", "command": "ls\nrm -rf /"})
	e.mustStatus(r, 400, "POST /api/tmux/sessions invalid command")

	// POST 创建：合法名称 + 不存在 host → 404
	r = e.do("POST", "/api/tmux/sessions", map[string]any{"hostId": "missing-host", "name": "nebula-test1"})
	e.mustStatus(r, 404, "POST /api/tmux/sessions unknown host")

	// POST kill：非法名称 → 400
	r = e.do("POST", "/api/tmux/kill", map[string]any{"hostId": "whatever", "name": "bad name"})
	e.mustStatus(r, 400, "POST /api/tmux/kill invalid name")

	// POST kill：不存在 host → 404
	r = e.do("POST", "/api/tmux/kill", map[string]any{"hostId": "missing-host", "name": "main"})
	e.mustStatus(r, 404, "POST /api/tmux/kill unknown host")

	// 非法 JSON → 400
	r = e.do("POST", "/api/tmux/sessions", "{bad json")
	e.mustStatus(r, 400, "POST /api/tmux/sessions bad json")
}

func TestTmuxStatusCache(t *testing.T) {
	e := newTestEnv(t, false)
	st := TmuxStatus{HostID: "h-cache", Installed: true, Version: "tmux 3.2a", Sessions: []TmuxSession{{Name: "main", Windows: 1}}}
	setCachedTmuxStatus(e.srv, "h-cache", st)
	got, ok := getCachedTmuxStatus(e.srv, "h-cache")
	if !ok || !got.Installed || len(got.Sessions) != 1 || got.Sessions[0].Name != "main" {
		t.Fatalf("cache miss or wrong value: ok=%v got=%+v", ok, got)
	}
	// 返回副本，修改不影响缓存
	got.Sessions[0].Name = "mutated"
	again, _ := getCachedTmuxStatus(e.srv, "h-cache")
	if again.Sessions[0].Name != "main" {
		t.Fatalf("cache not cloned: %+v", again.Sessions)
	}
	invalidateTmuxStatus(e.srv, "h-cache")
	if _, ok := getCachedTmuxStatus(e.srv, "h-cache"); ok {
		t.Fatalf("cache should be invalidated")
	}
}
