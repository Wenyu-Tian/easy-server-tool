package nebulaedeploy

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

// Resources is the runtime resource request.
type Resources struct {
	MemoryMb int
	CPU      float64
	Pids     int
}

// StartRequest describes one version instance to start.
type StartRequest struct {
	AppID      string
	AppSlug    string
	User       string
	Version    int
	Port       int
	Stack      string
	ReleaseDir string
	DataDir    string
	LogPath    string
	Bundle     *bundlefmt.Bundle
	Env        map[string]string
	Resources  Resources
	UID        int
	GID        int
	// PreviewID isolates a preheated instance (distinct process/container/unit
	// name) so it never collides with a production instance of the same version.
	PreviewID string
}

// Instance identifies a running version instance.
type Instance struct {
	ID        string `json:"id"`
	AppID     string `json:"appId"`
	Version   int    `json:"version"`
	Port      int    `json:"port"`
	Container string `json:"container,omitempty"`
	Unit      string `json:"unit,omitempty"`
	Engine    string `json:"engine,omitempty"` // docker | systemd | fake | static
	PID       int    `json:"pid,omitempty"`
}

// InstanceStatus is the runtime-reported state of an instance.
type InstanceStatus struct {
	Running  bool   `json:"running"`
	State    string `json:"state"`
	Detail   string `json:"detail,omitempty"`
	ExitCode int    `json:"exitCode,omitempty"`
}

// Runtime abstracts Docker / systemd / fake process execution.
type Runtime interface {
	Name() string
	Available() bool
	Prepare(ctx context.Context, app *AppModel) error
	Start(ctx context.Context, req StartRequest) (Instance, error)
	Stop(ctx context.Context, inst Instance) error
	Remove(ctx context.Context, inst Instance) error
	Status(ctx context.Context, inst Instance) (InstanceStatus, error)
	Logs(ctx context.Context, inst Instance, lines int) ([]string, error)
}

type unavailableRuntime struct{ name string }

func (u *unavailableRuntime) Name() string    { return u.name }
func (u *unavailableRuntime) Available() bool { return false }
func (u *unavailableRuntime) Prepare(ctx context.Context, app *AppModel) error {
	return errors.New("没有可用的运行时（未检测到 Docker/systemd，且未启用 fake 模式）")
}
func (u *unavailableRuntime) Start(ctx context.Context, req StartRequest) (Instance, error) {
	return Instance{}, errors.New("没有可用的运行时（未检测到 Docker/systemd，且未启用 fake 模式）")
}
func (u *unavailableRuntime) Stop(ctx context.Context, inst Instance) error   { return nil }
func (u *unavailableRuntime) Remove(ctx context.Context, inst Instance) error { return nil }
func (u *unavailableRuntime) Status(ctx context.Context, inst Instance) (InstanceStatus, error) {
	return InstanceStatus{}, nil
}
func (u *unavailableRuntime) Logs(ctx context.Context, inst Instance, lines int) ([]string, error) {
	return nil, nil
}

func dockerBinary() string {
	for _, bin := range []string{"docker", "podman"} {
		if p, err := exec.LookPath(bin); err == nil && p != "" {
			return bin
		}
	}
	return ""
}

func dockerAvailable() bool {
	bin := dockerBinary()
	if bin == "" {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	if err := exec.CommandContext(ctx, bin, "info", "--format", "{{.ServerVersion}}").Run(); err != nil {
		return false
	}
	return true
}

func systemdAvailable() bool {
	if _, err := exec.LookPath("systemctl"); err != nil {
		return false
	}
	if st, err := os.Stat("/run/systemd/system"); err != nil || !st.IsDir() {
		return false
	}
	return os.Geteuid() == 0 || canSudoN()
}

func canSudoN() bool {
	if _, err := exec.LookPath("sudo"); err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, "sudo", "-n", "true").Run() == nil
}

// chooseRuntime selects the runtime implementation per contract §9.4.
func chooseRuntime(a *App, ctx context.Context) Runtime {
	mode := a.runtimeMode
	if mode == "fake" {
		return newFakeRuntime(a)
	}
	if mode == "docker" {
		if dockerAvailable() {
			return newDockerRuntime(a)
		}
		return &unavailableRuntime{name: "docker"}
	}
	if mode == "systemd" {
		if systemdAvailable() {
			return newSystemdRuntime(a)
		}
		return &unavailableRuntime{name: "systemd"}
	}
	// auto
	if dockerAvailable() {
		return newDockerRuntime(a)
	}
	if systemdAvailable() {
		return newSystemdRuntime(a)
	}
	return &unavailableRuntime{name: "auto"}
}

// RuntimeName returns the active runtime backend name.
func (a *App) RuntimeName() string {
	a.mu.Lock()
	rt := a.rt
	a.mu.Unlock()
	if rt == nil {
		return a.runtimeMode
	}
	return rt.Name()
}

/* ---------------- fake runtime (real local processes, no container/root) ---------------- */

type fakeRuntime struct {
	app   *App
	mu    sync.Mutex
	procs map[string]*fakeProc
}

type fakeProc struct {
	cmd     *exec.Cmd
	done    chan error
	err     error
	started time.Time
	logFile *os.File
	logPath string
	pid     int
}

func newFakeRuntime(a *App) *fakeRuntime {
	return &fakeRuntime{app: a, procs: map[string]*fakeProc{}}
}

func (r *fakeRuntime) Name() string    { return "fake" }
func (r *fakeRuntime) Available() bool { return true }
func (r *fakeRuntime) Prepare(ctx context.Context, app *AppModel) error {
	if err := os.MkdirAll(r.app.appDir(app.User, app.Slug), 0o755); err != nil {
		return err
	}
	return nil
}

// buildStartEnv composes the process environment for a start request.
func buildStartEnv(req StartRequest) []string {
	env := map[string]string{}
	for _, k := range []string{"PATH", "LANG", "LC_ALL", "TZ"} {
		if v := os.Getenv(k); v != "" {
			env[k] = v
		}
	}
	if env["PATH"] == "" {
		env["PATH"] = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
	}
	env["HOME"] = req.DataDir
	env["DATA_DIR"] = req.DataDir
	env["PORT"] = strconv.Itoa(req.Port)
	env["HOST"] = "0.0.0.0"
	env["HOSTNAME"] = "0.0.0.0"
	env["NODE_ENV"] = "production"
	env["ASPNETCORE_URLS"] = fmt.Sprintf("http://0.0.0.0:%d", req.Port)
	env["SERVER_PORT"] = strconv.Itoa(req.Port)
	for k, v := range req.Bundle.Runtime.Env {
		if k != "" {
			env[k] = v
		}
	}
	for k, v := range req.Env {
		if k != "" {
			env[k] = v
		}
	}
	// PORT/HOST always win over bundle config
	env["PORT"] = strconv.Itoa(req.Port)
	env["HOST"] = "0.0.0.0"
	out := make([]string, 0, len(env))
	for k, v := range env {
		out = append(out, k+"="+v)
	}
	return out
}

// resolveStartCommand maps a bundle start command to argv relative to the release dir.
func resolveStartCommand(b *bundlefmt.Bundle, releaseDir string) ([]string, string, error) {
	artifacts := filepath.Join(releaseDir, "artifacts")
	workDir := artifacts
	if b.Runtime.WorkDir != "" {
		rel, err := normalizeRelPath(b.Runtime.WorkDir)
		if err != nil {
			return nil, "", err
		}
		workDir = filepath.Join(releaseDir, filepath.FromSlash(rel))
	}
	if len(b.Runtime.StartCommand) == 0 {
		return nil, workDir, errors.New("缺少 startCommand")
	}
	argv := append([]string(nil), b.Runtime.StartCommand...)
	first := argv[0]
	switch first {
	case "node", "dotnet", "java":
		// runtime interpreter resolved via PATH
	default:
		if strings.HasPrefix(first, "/") || strings.Contains(first, "..") || strings.ContainsAny(first, " \t;&|`$<>") {
			return nil, "", fmt.Errorf("startCommand[0] 不允许：%s", first)
		}
		// must be an executable inside artifacts
		cand := filepath.Join(workDir, filepath.FromSlash(first))
		if st, err := os.Stat(cand); err != nil || st.IsDir() || st.Mode()&0o111 == 0 {
			return nil, "", fmt.Errorf("startCommand[0] 必须是 artifacts 内的可执行文件：%s", first)
		}
		argv[0] = cand
	}
	return argv, workDir, nil
}

func (r *fakeRuntime) Start(ctx context.Context, req StartRequest) (Instance, error) {
	if req.Stack == bundlefmt.StackStatic {
		return Instance{ID: fmt.Sprintf("static-%s-v%d", req.AppSlug, req.Version), AppID: req.AppID, Version: req.Version, Port: req.Port, Engine: "static"}, nil
	}
	argv, workDir, err := resolveStartCommand(req.Bundle, req.ReleaseDir)
	if err != nil {
		return Instance{}, err
	}
	if err := os.MkdirAll(req.DataDir, 0o755); err != nil {
		return Instance{}, err
	}
	if err := os.MkdirAll(filepath.Dir(req.LogPath), 0o755); err != nil {
		return Instance{}, err
	}
	logFile, err := os.OpenFile(req.LogPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return Instance{}, err
	}
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir = workDir
	cmd.Env = buildStartEnv(req)
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		_ = logFile.Close()
		return Instance{}, fmt.Errorf("启动进程失败：%w", err)
	}
	p := &fakeProc{cmd: cmd, done: make(chan error, 1), started: time.Now(), logFile: logFile, logPath: req.LogPath, pid: cmd.Process.Pid}
	go func() {
		err := cmd.Wait()
		p.err = err
		_ = logFile.Close()
		close(p.done)
	}()
	id := fmt.Sprintf("%s-v%d", req.AppSlug, req.Version)
	if req.PreviewID != "" {
		id = fmt.Sprintf("%s-v%d-preview-%s", req.AppSlug, req.Version, sanitizeSegment(req.PreviewID))
	}
	r.mu.Lock()
	r.procs[id] = p
	r.mu.Unlock()
	return Instance{ID: id, AppID: req.AppID, Version: req.Version, Port: req.Port, Engine: "fake", PID: p.pid}, nil
}

func (r *fakeRuntime) Stop(ctx context.Context, inst Instance) error {
	if inst.Engine == "static" {
		return nil
	}
	r.mu.Lock()
	p := r.procs[inst.ID]
	r.mu.Unlock()
	if p == nil {
		return nil
	}
	select {
	case <-p.done:
		return nil
	default:
	}
	if p.cmd.Process != nil {
		_ = syscall.Kill(-p.cmd.Process.Pid, syscall.SIGTERM)
		select {
		case <-p.done:
		case <-time.After(3 * time.Second):
			_ = syscall.Kill(-p.cmd.Process.Pid, syscall.SIGKILL)
			select {
			case <-p.done:
			case <-time.After(2 * time.Second):
			}
		}
	}
	return nil
}

// stopAll terminates every process started by the fake runtime (used on
// plugin/host shutdown so dev servers do not leave orphan app processes that
// hold ports across restarts).
func (r *fakeRuntime) stopAll() {
	r.mu.Lock()
	procs := make([]*fakeProc, 0, len(r.procs))
	for _, p := range r.procs {
		procs = append(procs, p)
	}
	r.procs = map[string]*fakeProc{}
	r.mu.Unlock()
	for _, p := range procs {
		if p == nil || p.cmd == nil || p.cmd.Process == nil {
			continue
		}
		select {
		case <-p.done:
			continue
		default:
		}
		_ = syscall.Kill(-p.cmd.Process.Pid, syscall.SIGTERM)
		select {
		case <-p.done:
		case <-time.After(2 * time.Second):
			_ = syscall.Kill(-p.cmd.Process.Pid, syscall.SIGKILL)
		}
	}
}

func (r *fakeRuntime) Remove(ctx context.Context, inst Instance) error {
	_ = r.Stop(ctx, inst)
	r.mu.Lock()
	delete(r.procs, inst.ID)
	r.mu.Unlock()
	return nil
}

func (r *fakeRuntime) Status(ctx context.Context, inst Instance) (InstanceStatus, error) {
	if inst.Engine == "static" {
		return InstanceStatus{Running: true, State: "running"}, nil
	}
	r.mu.Lock()
	p := r.procs[inst.ID]
	r.mu.Unlock()
	if p == nil {
		return InstanceStatus{Running: false, State: "unknown"}, nil
	}
	select {
	case <-p.done:
		code := 0
		if p.err != nil {
			if ee, ok := p.err.(*exec.ExitError); ok {
				code = ee.ExitCode()
			} else {
				code = 1
			}
		}
		return InstanceStatus{Running: false, State: "exited", ExitCode: code}, nil
	default:
		return InstanceStatus{Running: true, State: "running"}, nil
	}
}

func (r *fakeRuntime) Logs(ctx context.Context, inst Instance, lines int) ([]string, error) {
	r.mu.Lock()
	p := r.procs[inst.ID]
	r.mu.Unlock()
	if p == nil {
		return []string{}, nil
	}
	return tailLines(p.logPath, lines)
}

// tailLines returns the last n lines of a file.
func tailLines(path string, n int) ([]string, error) {
	if n <= 0 || n > 2000 {
		n = 200
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return []string{}, nil
	}
	all := strings.Split(strings.TrimRight(string(data), "\n"), "\n")
	if len(all) > n {
		all = all[len(all)-n:]
	}
	out := make([]string, 0, len(all))
	for _, l := range all {
		if l == "" && len(all) == 1 {
			continue
		}
		out = append(out, RedactString(l))
	}
	return out, nil
}
