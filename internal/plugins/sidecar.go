package plugins

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Runtime statuses reported in PluginView.Status.
const (
	StatusStopped  = "stopped"
	StatusStarting = "starting"
	StatusRunning  = "running"
	StatusError    = "error"
)

const (
	maxRestartAttempts = 3
	healthTimeout      = 1500 * time.Millisecond
	stopGracePeriod    = 1200 * time.Millisecond
)

// sidecar supervises one plugin's backend child process.
type sidecar struct {
	pluginID string
	dir      string
	dataDir  string
	apiBase  string
	backend  *Backend

	mu        sync.Mutex
	status    string
	lastError string
	port      int
	token     string
	cmd       *exec.Cmd
	stopping  bool // intentional stop in progress: ignore exit
	restarts  int
	gen       int // generation counter; stale exit callbacks are ignored
	logs      *ringLog
	exited    chan struct{} // closed when current process exits (and output drained)
	exitErr   error
	stopCh    chan struct{} // closed by Stop() to cancel backoff sleeps
}

func newSidecar(pluginID, dir, dataDir, apiBase string, b *Backend) *sidecar {
	return &sidecar{
		pluginID: pluginID,
		dir:      dir,
		dataDir:  dataDir,
		apiBase:  apiBase,
		backend:  b,
		status:   StatusStopped,
		logs:     newRingLog(defaultRingLines),
	}
}

// Status returns the current runtime status, port and last error.
func (s *sidecar) Status() (status string, port int, lastError string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.status, s.port, s.lastError
}

// Token returns the per-process random auth token (empty when not running).
func (s *sidecar) Token() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.status != StatusRunning {
		return ""
	}
	return s.token
}

// Port returns the current sidecar port (0 when not running/starting).
func (s *sidecar) Port() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.status != StatusRunning {
		return 0
	}
	return s.port
}

func (s *sidecar) Logs(n int) []LogLine {
	return s.logs.snapshot(n)
}

func (s *sidecar) logsTail(n int) string {
	return s.logs.tail(n)
}

// beginStart marks the sidecar as starting before an async Start so that the
// status view reflects "starting" immediately.
func (s *sidecar) beginStart() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.status == StatusRunning || s.status == StatusStarting {
		return
	}
	s.stopping = false
	s.gen++
	s.restarts = 0
	s.lastError = ""
	s.status = StatusStarting
	if s.stopCh == nil {
		s.stopCh = make(chan struct{})
	}
}

// Start launches the sidecar and waits for its health endpoint. It blocks
// until the process is healthy, exited early, or startTimeoutMs elapses.
func (s *sidecar) Start() error {
	s.mu.Lock()
	if s.status == StatusRunning {
		s.mu.Unlock()
		return nil
	}
	s.stopping = false
	s.gen++
	gen := s.gen
	s.restarts = 0
	s.lastError = ""
	s.status = StatusStarting
	s.stopCh = make(chan struct{})
	s.mu.Unlock()
	return s.launch(gen)
}

// Stop terminates the sidecar process tree and marks it stopped.
func (s *sidecar) Stop() {
	s.mu.Lock()
	s.stopping = true
	s.gen++
	s.status = StatusStopped
	if s.stopCh != nil {
		close(s.stopCh)
		s.stopCh = nil
	}
	cmd := s.cmd
	exited := s.exited
	s.mu.Unlock()
	if cmd != nil && cmd.Process != nil && exited != nil {
		killProcessTree(cmd, false)
		select {
		case <-exited:
		case <-time.After(stopGracePeriod):
			killProcessTree(cmd, true)
			select {
			case <-exited:
			case <-time.After(stopGracePeriod):
			}
		}
	}
	s.mu.Lock()
	s.port = 0
	s.token = ""
	s.cmd = nil
	s.exited = nil
	s.mu.Unlock()
}

// Restart stops then starts the sidecar.
func (s *sidecar) Restart() error {
	s.Stop()
	return s.Start()
}

func freePort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	addr, ok := ln.Addr().(*net.TCPAddr)
	if !ok {
		return 0, fmt.Errorf("无法分配本地端口")
	}
	return addr.Port, nil
}

func randomToken() string {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		return fmt.Sprintf("tok-%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(b)
}

func (s *sidecar) fail(gen int, msg string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.gen != gen {
		return
	}
	s.status = StatusError
	s.lastError = msg
	s.port = 0
	s.token = ""
}

// launch starts one process attempt for generation gen. If the process exits
// unexpectedly, the exit watcher schedules a bounded restart with backoff.
func (s *sidecar) launch(gen int) error {
	b := s.backend
	if b == nil || len(b.Command) == 0 {
		err := errf(500, "插件未配置 sidecar 启动命令")
		s.fail(gen, err.Msg)
		return err
	}
	port, err := freePort()
	if err != nil {
		s.fail(gen, "无法为 sidecar 分配空闲端口："+err.Error())
		return errf(500, "无法为 sidecar 分配空闲端口")
	}
	token := randomToken()
	bin := b.Command[0]
	args := append([]string{}, b.Command[1:]...)
	args = append(args, b.Args...)
	if strings.HasPrefix(bin, "./") {
		bin = filepath.Join(s.dir, filepath.FromSlash(strings.TrimPrefix(bin, "./")))
	} else if !allowedSidecarBinaries[bin] {
		bin = filepath.Join(s.dir, filepath.FromSlash(bin))
	}
	cmd := exec.Command(bin, args...)
	cmd.Dir = s.dir
	env := sidecarEnv(os.Environ())
	for k, v := range b.Env {
		env = append(env, k+"="+expandEnvVars(v, s.dir, s.pluginID, port, token, s.dataDir, s.apiBase))
	}
	env = append(env,
		"NEBULA_PLUGIN_PORT="+strconv.Itoa(port),
		"NEBULA_PLUGIN_ID="+s.pluginID,
		"NEBULA_PLUGIN_DIR="+s.dir,
		"NEBULA_PLUGIN_TOKEN="+token,
		"NEBULA_DATA_DIR="+s.dataDir,
		"NEBULA_API_BASE="+s.apiBase,
	)
	cmd.Env = env
	configureProcessGroup(cmd)
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		s.fail(gen, "创建 sidecar 输出管道失败："+err.Error())
		return errf(500, "创建 sidecar 输出管道失败")
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		s.fail(gen, "创建 sidecar 错误管道失败："+err.Error())
		return errf(500, "创建 sidecar 错误管道失败")
	}
	exited := make(chan struct{})
	exitInfo := make(chan error, 1)
	s.mu.Lock()
	if s.gen != gen {
		s.mu.Unlock()
		return nil
	}
	s.status = StatusStarting
	s.port = port
	s.token = token
	s.cmd = cmd
	s.exited = exited
	s.exitErr = nil
	s.mu.Unlock()

	s.logs.add("stdout", fmt.Sprintf("[nebula] 启动 sidecar：%s %s（端口 %d）", b.Command[0], strings.Join(args, " "), port))
	if err := cmd.Start(); err != nil {
		s.logs.add("stderr", "[nebula] 启动失败："+err.Error())
		s.fail(gen, fmt.Sprintf("sidecar 启动失败：%s", friendlyExecErr(err, bin)))
		close(exited)
		s.mu.Lock()
		if s.exited == exited {
			s.exited = nil
			s.cmd = nil
		}
		s.mu.Unlock()
		return errf(500, "%s", s.errMsg())
	}
	outW := &lineWriter{log: s.logs, stream: "stdout"}
	errW := &lineWriter{log: s.logs, stream: "stderr"}
	waitDone := make(chan error, 1)
	go func() {
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { defer wg.Done(); _, _ = io.Copy(outW, stdoutPipe); outW.flush() }()
		go func() { defer wg.Done(); _, _ = io.Copy(errW, stderrPipe); errW.flush() }()
		waitErr := cmd.Wait()
		wg.Wait()
		waitDone <- waitErr
	}()
	// Exit watcher: forwards the exit result once and closes exited.
	go func() {
		waitErr := <-waitDone
		s.mu.Lock()
		s.exitErr = waitErr
		s.mu.Unlock()
		exitInfo <- waitErr
		close(exited)
	}()

	timeout := time.Duration(b.StartTimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 8 * time.Second
	}
	healthPath := b.HealthPath
	if healthPath == "" {
		healthPath = "/health"
	}
	healthy := s.waitHealthy(gen, port, token, healthPath, timeout, exited, exitInfo)

	s.mu.Lock()
	curGen := s.gen
	stopping := s.stopping
	st := s.status
	errMsg := s.lastError
	up := s.backend
	s.mu.Unlock()

	if healthy {
		go s.watchExit(gen, exited, exitInfo, up)
		return nil
	}
	if curGen != gen || stopping {
		return nil
	}
	if st == StatusError {
		// Timeout case: make sure the process tree is gone.
		killProcessTree(cmd, true)
		if errMsg == "" {
			errMsg = "sidecar 启动失败"
		}
		return errf(500, "%s", errMsg)
	}
	return nil
}

// waitHealthy polls the health endpoint until 2xx, the process exits, or the
// timeout elapses. On success it marks the sidecar running.
func (s *sidecar) waitHealthy(gen, port int, token, healthPath string, timeout time.Duration, exited <-chan struct{}, exitInfo <-chan error) bool {
	deadline := time.Now().Add(timeout)
	client := &http.Client{Timeout: healthTimeout}
	url := fmt.Sprintf("http://127.0.0.1:%d%s", port, healthPath)
	readExit := func() error {
		var werr error
		select {
		case werr = <-exitInfo:
		default:
			// Watcher sends before closing exited, but be defensive.
			werr = nil
		}
		return werr
	}
	for {
		select {
		case <-exited:
			werr := readExit()
			s.mu.Lock()
			if s.gen == gen {
				s.status = StatusError
				s.lastError = fmt.Sprintf("sidecar 提前退出：%s%s", waitErrText(werr), logSuffix(s.logsTail(3)))
				s.port = 0
				s.token = ""
			}
			s.mu.Unlock()
			return false
		case <-time.After(80 * time.Millisecond):
		}
		req, rerr := http.NewRequest(http.MethodGet, url, nil)
		var resp *http.Response
		var err error
		if rerr == nil {
			req.Header.Set("X-Nebula-Plugin-Token", token)
			req.Header.Set("X-Nebula-Plugin-Id", s.pluginID)
			resp, err = client.Do(req)
		} else {
			err = rerr
		}
		if err == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				s.mu.Lock()
				if s.gen == gen {
					s.status = StatusRunning
					s.lastError = ""
					s.mu.Unlock()
					s.logs.add("stdout", fmt.Sprintf("[nebula] sidecar 健康检查通过：%s", healthPath))
					return true
				}
				s.mu.Unlock()
				return false
			}
		}
		if time.Now().After(deadline) {
			s.mu.Lock()
			if s.gen == gen {
				s.status = StatusError
				s.lastError = fmt.Sprintf("sidecar 启动超时（%d 毫秒内未通过健康检查 %s）%s", timeout.Milliseconds(), healthPath, logSuffix(s.logsTail(3)))
				s.port = 0
				s.token = ""
			}
			s.mu.Unlock()
			return false
		}
	}
}

// watchExit waits for a running sidecar to exit and restarts it when the exit
// was unexpected and the restart budget is not exhausted.
func (s *sidecar) watchExit(gen int, exited <-chan struct{}, exitInfo <-chan error, b *Backend) {
	<-exited
	waitErr := <-exitInfo
	s.mu.Lock()
	if s.gen != gen || s.stopping {
		s.mu.Unlock()
		return
	}
	// Unexpected exit while running.
	s.logs.add("stderr", fmt.Sprintf("[nebula] sidecar 进程退出：%s", waitErrText(waitErr)))
	if s.restarts >= maxRestartAttempts {
		s.status = StatusError
		s.lastError = fmt.Sprintf("sidecar 异常退出且自动重启 %d 次仍失败：%s%s", maxRestartAttempts, waitErrText(waitErr), logSuffix(s.logsTail(3)))
		s.port = 0
		s.token = ""
		s.mu.Unlock()
		return
	}
	s.restarts++
	attempt := s.restarts
	backoff := time.Duration(500<<(attempt-1)) * time.Millisecond // 0.5s, 1s, 2s
	s.status = StatusStarting
	s.lastError = fmt.Sprintf("sidecar 异常退出，正在第 %d/%d 次自动重启…", attempt, maxRestartAttempts)
	s.port = 0
	s.token = ""
	stopCh := s.stopCh
	s.mu.Unlock()
	s.logs.add("stdout", fmt.Sprintf("[nebula] %d 毫秒后自动重启 sidecar（第 %d/%d 次）", backoff.Milliseconds(), attempt, maxRestartAttempts))
	if stopCh != nil {
		select {
		case <-time.After(backoff):
		case <-stopCh:
			return
		}
	} else {
		time.Sleep(backoff)
	}
	s.mu.Lock()
	if s.gen != gen || s.stopping {
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	_ = s.launch(gen)
	// launch starts a fresh watchExit on success; if the relaunch failed the
	// status is error (or launch's own watch handles subsequent exits).
}

func (s *sidecar) errMsg() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.lastError != "" {
		return s.lastError
	}
	return "sidecar 启动失败"
}

func waitErrText(err error) string {
	if err == nil {
		return "退出码 0"
	}
	return err.Error()
}

func logSuffix(tail string) string {
	if tail == "" {
		return ""
	}
	r := []rune(tail)
	if len(r) > 300 {
		tail = string(r[len(r)-300:])
	}
	return "（日志：" + tail + "）"
}

func friendlyExecErr(err error, bin string) string {
	if errors.Is(err, exec.ErrNotFound) || os.IsNotExist(err) {
		return fmt.Sprintf("找不到可执行文件 %q，请确认已安装对应运行时", filepath.Base(bin))
	}
	if pe, ok := err.(*exec.Error); ok {
		return fmt.Sprintf("无法执行 %q：%s", filepath.Base(bin), pe.Err.Error())
	}
	return err.Error()
}

// sidecarEnv filters the host environment down to a safe whitelist before it
// is passed to a plugin sidecar process. Only non-sensitive base variables
// (PATH, HOME, locale, terminal, temp dirs) are kept; anything that looks like
// a secret, NEBULA_* host configuration, cloud credentials or agent tokens is
// dropped. Plugin-declared backend.Env values are appended separately by
// launch and are therefore allowed to set secret-named variables explicitly.
func sidecarEnv(base []string) []string {
	out := make([]string, 0, len(base))
	for _, kv := range base {
		k, _, ok := strings.Cut(kv, "=")
		if !ok || k == "" {
			continue
		}
		if !sidecarEnvAllowedName(k) {
			continue
		}
		out = append(out, kv)
	}
	return out
}

// sidecarEnvAllowedName reports whether an environment variable name may be
// inherited from the host environment by a plugin sidecar.
func sidecarEnvAllowedName(name string) bool {
	upper := strings.ToUpper(name)
	// Explicit deny list: host secrets, cloud/provider credentials and agent
	// runtime state must never leak into third-party plugins.
	if upper == "CONSOLE_ENCRYPTION_KEY" ||
		upper == "ANTHROPIC_API_KEY" ||
		upper == "OPENAI_API_KEY" ||
		upper == "CLAUDECODE" ||
		upper == "GH_TOKEN" ||
		upper == "GITHUB_TOKEN" ||
		strings.HasPrefix(upper, "NEBULA_") ||
		strings.HasPrefix(upper, "AWS_") ||
		strings.HasPrefix(upper, "CLAUDE_CODE_") ||
		strings.Contains(upper, "KEY") ||
		strings.Contains(upper, "SECRET") ||
		strings.Contains(upper, "TOKEN") ||
		strings.Contains(upper, "PASSWORD") {
		return false
	}
	// Whitelist: minimal runtime environment needed for node/python/sh to work.
	switch upper {
	case "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TERM", "TZ", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "WINDIR":
		return true
	}
	return strings.HasPrefix(upper, "LC_")
}

func expandEnvVars(v, dir, id string, port int, token, dataDir, apiBase string) string {
	r := strings.NewReplacer(
		"${NEBULA_PLUGIN_PORT}", strconv.Itoa(port),
		"${NEBULA_PLUGIN_ID}", id,
		"${NEBULA_PLUGIN_DIR}", dir,
		"${NEBULA_PLUGIN_TOKEN}", token,
		"${NEBULA_DATA_DIR}", dataDir,
		"${NEBULA_API_BASE}", apiBase,
	)
	return r.Replace(v)
}

// ProbeHealth checks whether the sidecar is healthy right now (GET healthPath).
func (s *sidecar) ProbeHealth() (ok bool, statusCode int, errMsg string) {
	s.mu.Lock()
	st, port, token := s.status, s.port, s.token
	healthPath := "/health"
	if s.backend != nil && s.backend.HealthPath != "" {
		healthPath = s.backend.HealthPath
	}
	s.mu.Unlock()
	if st != StatusRunning || port <= 0 {
		return false, 0, "sidecar 未在运行"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d%s", port, healthPath), nil)
	req.Header.Set("X-Nebula-Plugin-Token", token)
	req.Header.Set("X-Nebula-Plugin-Id", s.pluginID)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return false, 0, "健康检查请求失败：" + err.Error()
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return true, resp.StatusCode, ""
	}
	return false, resp.StatusCode, fmt.Sprintf("健康检查返回 HTTP %d", resp.StatusCode)
}
