package agentrt

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// writeScript writes an executable shell script into dir.
func writeScript(t *testing.T, dir, name, body string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(body), 0o755); err != nil {
		t.Fatalf("write script: %v", err)
	}
	return p
}

func TestUnknownAgent(t *testing.T) {
	r := NewRunner(Options{GlobalMax: 2})
	res := r.Run(context.Background(), RunRequest{Agent: "nope", Prompt: "true", WorkDir: t.TempDir()})
	if res.Status != StatusFailed || res.ErrorCode != "unknown_agent" {
		t.Fatalf("unexpected result: %+v", res)
	}
}

func TestShellSuccessAndEnv(t *testing.T) {
	dir := t.TempDir()
	outFile := filepath.Join(dir, "env.txt")
	script := fmt.Sprintf(`echo "stdout-ok"; echo "stderr-line" >&2; env > %q`, outFile)
	r := NewRunner(Options{GlobalMax: 2})
	res := r.Run(context.Background(), RunRequest{
		Agent:      "shell",
		Prompt:     script,
		WorkDir:    dir,
		DispatchID: "dsp_1",
		TaskID:     "task_1",
		RunID:      "run_1",
		Token:      "wy_secret_token_1234567890",
		BaseURL:    "http://127.0.0.1:3000/",
		Env:        map[string]string{"CUSTOM_VAR": "hello"},
		Timeout:    10 * time.Second,
	})
	if res.Status != StatusSucceeded || res.ExitCode != 0 {
		t.Fatalf("result = %+v", res)
	}
	if !strings.Contains(res.Output, "stdout-ok") {
		t.Fatalf("output missing stdout: %q", res.Output)
	}
	// Output must be redacted.
	if strings.Contains(res.Output, "wy_secret_token_1234567890") {
		t.Fatalf("token leaked in output: %q", res.Output)
	}

	// Verify env via a second run that prints WENYU_* and CUSTOM_VAR (redacted
	// in output), and via the env dump file (raw).
	raw, err := os.ReadFile(outFile)
	if err != nil {
		t.Fatalf("read env dump: %v", err)
	}
	envText := string(raw)
	for _, want := range []string{
		"WENYU_API=http://127.0.0.1:3000/api/plugins/wenyu-bots/api",
		"WENYU_TOKEN=wy_secret_token_1234567890",
		"WENYU_DISPATCH_ID=dsp_1",
		"WENYU_TASK_ID=task_1",
		"WENYU_RUN_ID=run_1",
		"WENYU_PROMPT=" + script,
		"CUSTOM_VAR=hello",
	} {
		if !strings.Contains(envText, want) {
			t.Fatalf("env missing %q", want)
		}
	}
}

func TestShellFailureExitCodeAndClassification(t *testing.T) {
	dir := t.TempDir()
	r := NewRunner(Options{GlobalMax: 2})
	cases := []struct {
		name     string
		prompt   string
		wantCode string
	}{
		{"plain", `echo "boom" >&2; exit 3`, "failed"},
		{"rate", `echo "RATE_LIMITED try later" >&2; exit 1`, "rate_limited"},
		{"delete", `echo "error: delete_failed for workspace" >&2; exit 1`, "delete_failed"},
		{"auth401", `echo "HTTP 401" >&2; exit 1`, "auth"},
		{"unauthorized", `echo "unauthorized" >&2; exit 1`, "auth"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res := r.Run(context.Background(), RunRequest{Agent: "shell", Prompt: tc.prompt, WorkDir: dir, Timeout: 5 * time.Second})
			if res.Status != StatusFailed {
				t.Fatalf("status = %q", res.Status)
			}
			if res.ExitCode != 1 && tc.name != "plain" {
				t.Fatalf("exit = %d", res.ExitCode)
			}
			if res.ErrorCode != tc.wantCode {
				t.Fatalf("errorCode = %q, want %q (msg=%q)", res.ErrorCode, tc.wantCode, res.ErrorMsg)
			}
		})
	}
}

func TestEnvWhitelistStripsSecrets(t *testing.T) {
	// Build a host env with secrets and forbidden keys.
	base := []string{
		"PATH=/usr/bin:/bin",
		"HOME=/home/tester",
		"USER=alice",
		"LOGNAME=alice",
		"SHELL=/bin/bash",
		"LANG=en_US.UTF-8",
		"LC_ALL=C.UTF-8",
		"TERM=xterm-256color",
		"TZ=UTC",
		"TMPDIR=/tmp",
		"XDG_CONFIG_HOME=/home/tester/.config",
		"NVM_DIR=/home/tester/.nvm",
		"NODE_PATH=/x",
		"npm_config_cache=/cache",
		"CLAUDECODE=1",
		"CLAUDE_CODE_ENTRYPOINT=cli",
		"CLAUDE_CODE_SSE_PORT=1234",
		"CLAUDE_PID=99",
		"CONSOLE_ENCRYPTION_KEY=supersecret",
		"NEBULA_SECRET=leak",
		"NEBULA_AUTH_DISABLED=1",
		"ANTHROPIC_API_KEY=sk-ant-shouldnotinherit",
		"OPENAI_API_KEY=sk-openai-shouldnotinherit",
		"RANDOM_HOST_VAR=dropme",
	}
	env := buildEnv(RunRequest{
		Prompt: "hi",
		Env:    map[string]string{"EXPLICIT": "1", "ANTHROPIC_API_KEY": "sk-ant-explicit-inject"},
	}, base)
	joined := strings.Join(env, "\n")
	get := func(k string) (string, bool) {
		for _, kv := range env {
			if strings.HasPrefix(kv, k+"=") {
				return kv[len(k)+1:], true
			}
		}
		return "", false
	}
	for _, forbidden := range []string{"CLAUDECODE=", "CLAUDE_CODE_ENTRYPOINT=", "CLAUDE_CODE_SSE_PORT=", "CLAUDE_PID=", "CONSOLE_ENCRYPTION_KEY=", "NEBULA_SECRET=", "NEBULA_AUTH_DISABLED=", "RANDOM_HOST_VAR=", "OPENAI_API_KEY="} {
		if strings.Contains(joined, forbidden) {
			t.Fatalf("env should not contain %q: %s", forbidden, joined)
		}
	}
	if v, ok := get("ANTHROPIC_API_KEY"); !ok || v != "sk-ant-explicit-inject" {
		t.Fatalf("explicit ANTHROPIC_API_KEY override = %q ok=%v", v, ok)
	}
	// Whitelisted keys preserved.
	for _, k := range []string{"HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TERM", "TZ", "TMPDIR", "XDG_CONFIG_HOME", "NVM_DIR", "NODE_PATH", "npm_config_cache", "EXPLICIT", "WENYU_PROMPT", "WENYU_TOKEN"} {
		if _, ok := get(k); !ok {
			t.Fatalf("env missing whitelisted key %q", k)
		}
	}
	pathVal, _ := get("PATH")
	if !strings.HasPrefix(pathVal, "/home/tester/.local/bin:") {
		t.Fatalf("PATH not augmented with ~/.local/bin: %q", pathVal)
	}
	if !strings.Contains(pathVal, "/usr/bin:/bin") {
		t.Fatalf("PATH lost system dirs: %q", pathVal)
	}
}

func TestEnvNvmPathAugmented(t *testing.T) {
	home := t.TempDir()
	binDir := filepath.Join(home, ".nvm", "versions", "node", "v24.24.0", "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	env := buildEnv(RunRequest{}, []string{"PATH=/usr/bin:/bin", "HOME=" + home})
	found := false
	for _, kv := range env {
		if strings.HasPrefix(kv, "PATH=") {
			if !strings.Contains(kv, binDir) {
				t.Fatalf("PATH missing nvm bin %q: %q", binDir, kv)
			}
			found = true
		}
	}
	if !found {
		t.Fatal("no PATH in env")
	}
}

func TestShellRunsInCwd(t *testing.T) {
	work := t.TempDir()
	reqCwd := t.TempDir()
	r := NewRunner(Options{GlobalMax: 2})
	res := r.Run(context.Background(), RunRequest{Agent: "shell", Prompt: "pwd", Cwd: reqCwd, WorkDir: work, Timeout: 5 * time.Second})
	if !strings.Contains(res.Output, reqCwd) {
		t.Fatalf("expected cwd %q in output %q", reqCwd, res.Output)
	}
	// Missing Cwd falls back to WorkDir.
	res = r.Run(context.Background(), RunRequest{Agent: "shell", Prompt: "pwd", Cwd: filepath.Join(reqCwd, "does-not-exist"), WorkDir: work, Timeout: 5 * time.Second})
	if !strings.Contains(res.Output, work) {
		t.Fatalf("expected workdir %q in output %q", work, res.Output)
	}
}

func TestTimeoutKillsProcessGroup(t *testing.T) {
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "child.pid")
	prompt := fmt.Sprintf(`sleep 30 & echo $! > %q; wait`, pidFile)
	r := NewRunner(Options{GlobalMax: 2})
	start := time.Now()
	res := r.Run(context.Background(), RunRequest{
		Agent:   "shell",
		Prompt:  prompt,
		WorkDir: dir,
		Timeout: 300 * time.Millisecond,
	})
	elapsed := time.Since(start)
	if res.Status != StatusTimedOut {
		t.Fatalf("status = %q (%+v)", res.Status, res)
	}
	if res.ErrorCode != "timed_out" {
		t.Fatalf("errorCode = %q", res.ErrorCode)
	}
	if elapsed > 4*time.Second {
		t.Fatalf("timeout took too long: %v", elapsed)
	}
	// Child sleep process must be gone (killed via process group).
	raw, err := os.ReadFile(pidFile)
	if err != nil {
		t.Skipf("child pid file not written (child did not start?): %v", err)
	}
	pid := strings.TrimSpace(string(raw))
	deadline := time.Now().Add(1 * time.Second)
	for processAlive(pid) && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if processAlive(pid) {
		t.Fatalf("child process %s still alive after timeout", pid)
	}
}

func TestTimeoutEscalatesToSIGKILL(t *testing.T) {
	dir := t.TempDir()
	// Ignore SIGTERM so the process group must be SIGKILLed after 1.5s.
	prompt := `trap '' TERM; sleep 30 & wait`
	r := NewRunner(Options{GlobalMax: 2})
	start := time.Now()
	res := r.Run(context.Background(), RunRequest{
		Agent:   "shell",
		Prompt:  prompt,
		WorkDir: dir,
		Timeout: 300 * time.Millisecond,
	})
	elapsed := time.Since(start)
	if res.Status != StatusTimedOut {
		t.Fatalf("status = %q", res.Status)
	}
	if elapsed < 1500*time.Millisecond {
		t.Fatalf("expected SIGTERM grace period before SIGKILL, elapsed=%v", elapsed)
	}
	if elapsed > 4*time.Second {
		t.Fatalf("SIGKILL escalation took too long: %v", elapsed)
	}
}

func TestCancelViaContext(t *testing.T) {
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "child.pid")
	prompt := fmt.Sprintf(`sleep 30 & echo $! > %q; wait`, pidFile)
	r := NewRunner(Options{GlobalMax: 2})
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(250 * time.Millisecond)
		cancel()
	}()
	start := time.Now()
	res := r.Run(ctx, RunRequest{
		Agent:   "shell",
		Prompt:  prompt,
		WorkDir: dir,
		Timeout: 30 * time.Second,
	})
	elapsed := time.Since(start)
	if res.Status != StatusCancelled {
		t.Fatalf("status = %q", res.Status)
	}
	if res.ErrorCode != "cancelled" {
		t.Fatalf("errorCode = %q", res.ErrorCode)
	}
	if elapsed > 4*time.Second {
		t.Fatalf("cancel took too long: %v", elapsed)
	}
	if raw, err := os.ReadFile(pidFile); err == nil {
		pid := strings.TrimSpace(string(raw))
		deadline := time.Now().Add(1 * time.Second)
		for processAlive(pid) && time.Now().Before(deadline) {
			time.Sleep(20 * time.Millisecond)
		}
		if processAlive(pid) {
			t.Fatalf("child process %s still alive after cancel", pid)
		}
	}
}

func TestIdleTimeout(t *testing.T) {
	dir := t.TempDir()
	r := NewRunner(Options{GlobalMax: 2})
	start := time.Now()
	res := r.Run(context.Background(), RunRequest{
		Agent:       "shell",
		Prompt:      `echo start; sleep 30`,
		WorkDir:     dir,
		Timeout:     10 * time.Second,
		IdleTimeout: 400 * time.Millisecond,
	})
	elapsed := time.Since(start)
	if res.Status != StatusTimedOut || res.ErrorCode != "idle_timeout" {
		t.Fatalf("result = %+v", res)
	}
	if elapsed > 3*time.Second {
		t.Fatalf("idle timeout took too long: %v", elapsed)
	}
	if !strings.Contains(res.Output, "start") {
		t.Fatalf("expected output captured before idle timeout: %q", res.Output)
	}

	// Activity keeps the process alive beyond IdleTimeout.
	res = r.Run(context.Background(), RunRequest{
		Agent:       "shell",
		Prompt:      `for i in 1 2 3 4 5; do echo tick; sleep 0.1; done`,
		WorkDir:     dir,
		Timeout:     10 * time.Second,
		IdleTimeout: 500 * time.Millisecond,
	})
	if res.Status != StatusSucceeded {
		t.Fatalf("active process should succeed, got %+v", res)
	}
}

func TestSemaphoreConcurrencyCap(t *testing.T) {
	dir := t.TempDir()
	// Each run touches a unique cwd so per-dir serialization does not apply.
	const n = 6
	r := NewRunner(Options{GlobalMax: 2})

	var peak atomic.Int32
	var wg sync.WaitGroup
	start := time.Now()
	for i := 0; i < n; i++ {
		sub := filepath.Join(dir, fmt.Sprintf("w%d", i))
		if err := os.MkdirAll(sub, 0o755); err != nil {
			t.Fatal(err)
		}
		wg.Add(1)
		go func(d string) {
			defer wg.Done()
			res := r.Run(context.Background(), RunRequest{
				Agent:   "shell",
				Prompt:  `sleep 0.3; echo end`,
				WorkDir: d,
				Timeout: 10 * time.Second,
			})
			if res.Status != StatusSucceeded {
				t.Errorf("run failed: %+v", res)
			}
		}(sub)
	}
	// Observe concurrency by sampling the tracked child PIDs.
	done := make(chan struct{})
	go func() {
		for {
			select {
			case <-done:
				return
			default:
				cur := int32(len(ActiveChildPIDs()))
				for {
					old := peak.Load()
					if cur <= old || peak.CompareAndSwap(old, cur) {
						break
					}
				}
				time.Sleep(10 * time.Millisecond)
			}
		}
	}()
	wg.Wait()
	close(done)
	elapsed := time.Since(start)
	if peak.Load() > 2 {
		t.Fatalf("peak concurrent children = %d, want <= 2", peak.Load())
	}
	if peak.Load() == 0 {
		t.Fatalf("never observed any running child")
	}
	// 6 runs * 0.3s / 2 concurrent ~= 0.9s; should be > 0.3s and < 5s.
	if elapsed < 600*time.Millisecond {
		t.Fatalf("elapsed %v suggests concurrency cap not applied", elapsed)
	}
	if elapsed > 5*time.Second {
		t.Fatalf("elapsed %v too long", elapsed)
	}
}

func TestPerDirSerialization(t *testing.T) {
	dir := t.TempDir()
	r := NewRunner(Options{GlobalMax: 4})
	var mu sync.Mutex
	var events []string
	record := func(s string) { mu.Lock(); events = append(events, s); mu.Unlock() }

	var wg sync.WaitGroup
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			res := r.Run(context.Background(), RunRequest{
				Agent:   "shell",
				Prompt:  fmt.Sprintf(`echo A%d >> log; sleep 0.15; echo B%d >> log`, i, i),
				WorkDir: dir,
				Timeout: 5 * time.Second,
			})
			if res.Status != StatusSucceeded {
				t.Errorf("run failed: %+v", res)
			}
			record("done")
		}(i)
	}
	wg.Wait()
	raw, err := os.ReadFile(filepath.Join(dir, "log"))
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Fields(string(raw))
	if len(lines) != 6 {
		t.Fatalf("log lines = %v", lines)
	}
	// Each A<i> must be immediately followed by B<i> (no interleaving).
	for i := 0; i < len(lines); i += 2 {
		if !strings.HasPrefix(lines[i], "A") || !strings.HasPrefix(lines[i+1], "B") ||
			strings.TrimPrefix(lines[i], "A") != strings.TrimPrefix(lines[i+1], "B") {
			t.Fatalf("same-dir runs interleaved: %v", lines)
		}
	}
}

func TestOutputTailCap(t *testing.T) {
	dir := t.TempDir()
	r := NewRunner(Options{GlobalMax: 2})
	// Emit ~400KB; tail cap should keep ~256KB and include the final marker.
	res := r.Run(context.Background(), RunRequest{
		Agent:   "shell",
		Prompt:  `head -c 400000 /dev/zero | tr '\0' 'a'; echo ENDMARKER`,
		WorkDir: dir,
		Timeout: 10 * time.Second,
	})
	if res.Status != StatusSucceeded {
		t.Fatalf("status = %q", res.Status)
	}
	if len(res.Output) > maxOutputBytes {
		t.Fatalf("output len = %d, want <= %d", len(res.Output), maxOutputBytes)
	}
	if !strings.HasSuffix(res.Output, "ENDMARKER\n") {
		t.Fatalf("output does not end with marker: tail=%q", res.Output[len(res.Output)-40:])
	}
}

func TestClaudeFakeBinary(t *testing.T) {
	binDir := t.TempDir()
	// Fake claude: print fixture lines, echo stdin prompt to a file, emit text,
	// write nothing else. Also outputs a secret that must be redacted.
	script := `#!/bin/sh
cat > "$PWD/stdin.txt"
echo '{"type":"system","subtype":"init","session_id":"sess-fake"}'
echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"hello from claude sk-ant-abcdefghijklmnopqrstuv"}}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"final message","session_id":"sess-fake","usage":{"input_tokens":3,"output_tokens":4}}'
`
	bin := writeScript(t, binDir, "claude", script)
	t.Setenv("WENYU_CLAUDE_BIN", bin)

	dir := t.TempDir()
	r := NewRunner(Options{GlobalMax: 2})
	res := r.Run(context.Background(), RunRequest{
		Agent:          "claude",
		Model:          "claude-sonnet-4",
		Prompt:         "do the thing",
		WorkDir:        dir,
		PermissionMode: "safe",
		SystemPrompt:   "be nice",
		Timeout:        10 * time.Second,
	})
	if res.Status != StatusSucceeded || res.ExitCode != 0 {
		t.Fatalf("result = %+v", res)
	}
	if res.SessionID != "sess-fake" {
		t.Fatalf("session = %q", res.SessionID)
	}
	if res.LastMessage != "final message" {
		t.Fatalf("lastMessage = %q", res.LastMessage)
	}
	if res.UsageJSON == "" || !strings.Contains(res.UsageJSON, "input_tokens") {
		t.Fatalf("usage = %q", res.UsageJSON)
	}
	if strings.Contains(res.Output, "sk-ant-abcdefghijklmnopqrstuv") {
		t.Fatalf("secret leaked in output: %q", res.Output)
	}
	if !strings.Contains(res.Output, "hello from claude [REDACTED]") {
		t.Fatalf("expected redacted text in output: %q", res.Output)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "stdin.txt"))
	if err != nil || string(raw) != "do the thing" {
		t.Fatalf("stdin = %q err=%v", raw, err)
	}
}

func TestClaudeArgv(t *testing.T) {
	got := claudeArgv(RunRequest{Model: "m1", PermissionMode: "safe", Prompt: "SECRET-PROMPT"}, "/bin/claude")
	want := []string{"/bin/claude", "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", "default", "--model", "m1"}
	if strings.Join(got, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("argv = %v\nwant  %v", got, want)
	}
	for _, a := range got {
		if strings.Contains(a, "SECRET-PROMPT") {
			t.Fatalf("prompt leaked into argv: %v", got)
		}
	}
	got = claudeArgv(RunRequest{PermissionMode: "yolo"}, "/bin/claude")
	joined := strings.Join(got, " ")
	if !strings.Contains(joined, "--permission-mode bypassPermissions") || strings.Contains(joined, "--model") {
		t.Fatalf("yolo argv = %v", got)
	}
}

func TestCodexFakeBinary(t *testing.T) {
	binDir := t.TempDir()
	lastMsgFile := filepath.Join(t.TempDir(), "lastmsg.txt")
	// Fake codex: capture argv + stdin, emit JSONL, write -o file.
	script := fmt.Sprintf(`#!/bin/sh
echo "$@" > "$PWD/argv.txt"
cat > "$PWD/stdin.txt"
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift; fi
  shift
done
echo '{"type":"thread.started","thread_id":"thread-xyz"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"codex says hi"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":2}}'
echo "codex final answer" > "$out"
`)
	bin := writeScript(t, binDir, "codex", script)
	t.Setenv("WENYU_CODEX_BIN", bin)

	dir := t.TempDir()
	r := NewRunner(Options{GlobalMax: 2})
	res := r.Run(context.Background(), RunRequest{
		Agent:          "codex",
		Model:          "gpt-5-codex",
		Prompt:         "fix the bug",
		WorkDir:        dir,
		PermissionMode: "safe",
		Timeout:        10 * time.Second,
	})
	_ = lastMsgFile
	if res.Status != StatusSucceeded || res.ExitCode != 0 {
		t.Fatalf("result = %+v", res)
	}
	if res.SessionID != "thread-xyz" {
		t.Fatalf("session = %q", res.SessionID)
	}
	if res.LastMessage != "codex final answer" {
		t.Fatalf("lastMessage = %q", res.LastMessage)
	}
	if res.UsageJSON == "" || !strings.Contains(res.UsageJSON, "input_tokens") {
		t.Fatalf("usage = %q", res.UsageJSON)
	}
	rawStdin, _ := os.ReadFile(filepath.Join(dir, "stdin.txt"))
	if string(rawStdin) != "fix the bug" {
		t.Fatalf("stdin = %q", rawStdin)
	}
	rawArgv, _ := os.ReadFile(filepath.Join(dir, "argv.txt"))
	argv := string(rawArgv)
	for _, want := range []string{"exec", "--json", "-o", "-C " + dir, "-s workspace-write", "-a never", "--model gpt-5-codex"} {
		if !strings.Contains(argv, want) {
			t.Fatalf("argv %q missing %q", argv, want)
		}
	}
	// The temp dir is not a git repo, so --skip-git-repo-check is appended.
	if !strings.Contains(argv, "--skip-git-repo-check") {
		t.Fatalf("argv %q missing --skip-git-repo-check", argv)
	}
	for _, want := range []string{} {
		if !strings.Contains(argv, want) {
			t.Fatalf("argv %q missing %q", argv, want)
		}
	}
	if strings.Contains(argv, "fix the bug") {
		t.Fatalf("prompt leaked into argv: %q", argv)
	}
	// The last-message path passed to -o must have been removed after the run.
	var lm string
	if i := strings.Index(argv, "-o "); i >= 0 {
		rest := argv[i+3:]
		if j := strings.IndexByte(rest, ' '); j >= 0 {
			lm = rest[:j]
		}
	}
	if lm == "" {
		t.Fatalf("no -o path in argv: %q", argv)
	}
	if _, err := os.Stat(lm); !os.IsNotExist(err) {
		t.Fatalf("lastmsg temp file %s not cleaned up: %v", lm, err)
	}
}

func TestCodexArgv(t *testing.T) {
	repo := t.TempDir()
	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	got := codexArgv(RunRequest{Model: "m", PermissionMode: "yolo"}, "/bin/codex", repo, "/tmp/lm")
	want := []string{"/bin/codex", "-s", "workspace-write", "-a", "never", "exec", "--json", "-o", "/tmp/lm", "-C", repo, "--model", "m"}
	if strings.Join(got, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("argv = %v\nwant  %v", got, want)
	}
	nonRepo := t.TempDir()
	got = codexArgv(RunRequest{}, "/bin/codex", nonRepo, "/tmp/lm")
	if !strings.Contains(strings.Join(got, " "), "--skip-git-repo-check") {
		t.Fatalf("non-repo argv missing --skip-git-repo-check: %v", got)
	}
	got = codexArgv(RunRequest{PermissionMode: "plan"}, "/bin/codex", "/tmp/w", "/tmp/lm")
	if !strings.Contains(strings.Join(got, " "), "-s read-only") {
		t.Fatalf("plan argv = %v", got)
	}
}

func TestAgentNotInstalled(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "no-such-agent-bin")
	t.Setenv("WENYU_CLAUDE_BIN", missing)
	t.Setenv("WENYU_CODEX_BIN", missing)
	r := NewRunner(Options{GlobalMax: 2})
	for _, agent := range []string{"claude", "codex"} {
		res := r.Run(context.Background(), RunRequest{Agent: agent, Prompt: "hi", WorkDir: t.TempDir(), Timeout: time.Second})
		if res.ErrorCode != "agent_not_installed" || res.Status != StatusFailed || res.ExitCode != -1 {
			t.Fatalf("%s: expected agent_not_installed, got %+v", agent, res)
		}
	}
}

func TestDoctor(t *testing.T) {
	binDir := t.TempDir()
	claudeBin := writeScript(t, binDir, "claude", "#!/bin/sh\necho '2.1.352 (Claude Code)'\n")
	codexBin := writeScript(t, binDir, "codex", "#!/bin/sh\necho 'codex-cli 0.179.0'\n")
	t.Setenv("WENYU_CLAUDE_BIN", claudeBin)
	t.Setenv("WENYU_CODEX_BIN", codexBin)

	r := NewRunner(Options{GlobalMax: 2})
	infos := r.Doctor(context.Background())
	if len(infos) != 3 {
		t.Fatalf("doctor returned %d agents: %+v", len(infos), infos)
	}
	byID := map[string]AgentInfo{}
	for _, in := range infos {
		byID[in.ID] = in
	}
	c := byID["claude"]
	if !c.Installed || c.Path != claudeBin || !strings.Contains(c.Version, "2.1.352") {
		t.Fatalf("claude info = %+v", c)
	}
	cd := byID["codex"]
	if !cd.Installed || cd.Path != codexBin || !strings.Contains(cd.Version, "0.179.0") {
		t.Fatalf("codex info = %+v", cd)
	}
	sh := byID["shell"]
	if !sh.Installed || sh.Path != "/bin/sh" {
		t.Fatalf("shell info = %+v", sh)
	}
}

func TestDoctorMissingAndHanging(t *testing.T) {
	binDir := t.TempDir()
	hang := writeScript(t, binDir, "claude", "#!/bin/sh\nsleep 30\n")
	t.Setenv("WENYU_CLAUDE_BIN", hang)
	t.Setenv("WENYU_CODEX_BIN", filepath.Join(binDir, "missing-codex"))
	r := NewRunner(Options{GlobalMax: 2})
	start := time.Now()
	infos := r.Doctor(context.Background())
	elapsed := time.Since(start)
	if elapsed > 4*time.Second {
		t.Fatalf("doctor hung: %v", elapsed)
	}
	byID := map[string]AgentInfo{}
	for _, in := range infos {
		byID[in.ID] = in
	}
	if byID["claude"].Installed && byID["claude"].Version != "" {
		t.Fatalf("hanging claude should not report a version: %+v", byID["claude"])
	}
	if byID["codex"].Installed || byID["codex"].Error == "" {
		t.Fatalf("missing codex should not be installed: %+v", byID["codex"])
	}
	if !byID["shell"].Installed {
		t.Fatalf("shell should always be installed: %+v", byID["shell"])
	}
}

func TestActiveChildPIDsCleanAfterRun(t *testing.T) {
	dir := t.TempDir()
	r := NewRunner(Options{GlobalMax: 2})
	res := r.Run(context.Background(), RunRequest{Agent: "shell", Prompt: "echo hi", WorkDir: dir, Timeout: 5 * time.Second})
	if res.Status != StatusSucceeded {
		t.Fatalf("result = %+v", res)
	}
	if pids := ActiveChildPIDs(); len(pids) != 0 {
		t.Fatalf("leftover tracked pids: %v", pids)
	}
}

// processAlive reports whether pid is still running (signal 0 on unix).
func processAlive(pid string) bool {
	if pid == "" {
		return false
	}
	var p int
	if _, err := fmt.Sscanf(pid, "%d", &p); err != nil || p <= 0 {
		return false
	}
	return processAlivePID(p)
}
