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

/* ---------------- docker runtime ---------------- */

type dockerRuntime struct {
	app *App
	bin string
	mu  sync.Mutex
}

func newDockerRuntime(a *App) *dockerRuntime {
	return &dockerRuntime{app: a, bin: dockerBinary()}
}

func (r *dockerRuntime) Name() string    { return "docker" }
func (r *dockerRuntime) Available() bool { return dockerAvailable() }

func (r *dockerRuntime) run(ctx context.Context, timeout time.Duration, args ...string) (string, string, error) {
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(cctx, r.bin, args...)
	var out, errb strings.Builder
	cmd.Stdout = &out
	cmd.Stderr = &errb
	err := cmd.Run()
	if cctx.Err() == context.DeadlineExceeded {
		return out.String(), errb.String(), errors.New("docker 命令超时")
	}
	return out.String(), errb.String(), err
}

func (r *dockerRuntime) imageFor(stack string) string {
	if v := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_IMAGE_" + strings.ToUpper(stack))); v != "" {
		return v
	}
	switch stack {
	case bundlefmt.StackNode, bundlefmt.StackNext:
		return "node:24-alpine"
	case bundlefmt.StackGo:
		return "debian:bookworm-slim"
	case bundlefmt.StackJava:
		return "eclipse-temurin:21-jre"
	case bundlefmt.StackDotnet:
		return "mcr.microsoft.com/dotnet/aspnet:8.0"
	}
	return ""
}

func (r *dockerRuntime) networkName(user string) string {
	return "nebula-deploy-" + sanitizeSegment(user)
}

func (r *dockerRuntime) Prepare(ctx context.Context, app *AppModel) error {
	if !r.Available() {
		return errors.New("Docker 不可用")
	}
	net := r.networkName(app.User)
	if _, _, err := r.run(ctx, 15*time.Second, "network", "inspect", net); err != nil {
		if _, stderr, err2 := r.run(ctx, 20*time.Second, "network", "create", net); err2 != nil {
			return fmt.Errorf("创建 Docker 网络失败：%s", strings.TrimSpace(stderr))
		}
	}
	return nil
}

func (r *dockerRuntime) Start(ctx context.Context, req StartRequest) (Instance, error) {
	if req.Stack == bundlefmt.StackStatic {
		return Instance{ID: fmt.Sprintf("static-%s-v%d", req.AppSlug, req.Version), AppID: req.AppID, Version: req.Version, Port: req.Port, Engine: "static"}, nil
	}
	img := r.imageFor(req.Stack)
	if img == "" {
		return Instance{}, fmt.Errorf("没有为 %s 配置运行镜像", req.Stack)
	}
	argv, workDir, err := resolveStartCommand(req.Bundle, req.ReleaseDir)
	if err != nil {
		return Instance{}, err
	}
	name := fmt.Sprintf("nebula-deploy-%s-%s-v%d", sanitizeSegment(req.User), sanitizeSegment(req.AppSlug), req.Version)
	if req.PreviewID != "" {
		name = fmt.Sprintf("nebula-deploy-%s-%s-v%d-preview-%s", sanitizeSegment(req.User), sanitizeSegment(req.AppSlug), req.Version, sanitizeSegment(req.PreviewID))
	}
	_, _, _ = r.run(ctx, 15*time.Second, "rm", "-f", name)

	// env file for secrets (0600, deleted right after container start)
	tmpDir := r.app.hostPath("/var/lib/nebula/deploy/tmp")
	_ = os.MkdirAll(tmpDir, 0o700)
	envPath := filepath.Join(tmpDir, "env-"+name+"-"+randomHex(8))
	var envBuf strings.Builder
	for k, v := range req.Bundle.Runtime.Env {
		if k != "" {
			envBuf.WriteString(k + "=" + v + "\n")
		}
	}
	for k, v := range req.Env {
		if k != "" {
			envBuf.WriteString(k + "=" + v + "\n")
		}
	}
	envBuf.WriteString("PORT=" + strconv.Itoa(req.Port) + "\n")
	envBuf.WriteString("HOST=0.0.0.0\n")
	if err := os.WriteFile(envPath, []byte(envBuf.String()), 0o600); err != nil {
		return Instance{}, errors.New("写入运行环境文件失败")
	}
	defer os.Remove(envPath)

	containerWork := "/app/artifacts"
	if rel, err := filepath.Rel(filepath.Join(req.ReleaseDir, "artifacts"), workDir); err == nil && rel != "." {
		containerWork = "/app/artifacts/" + filepath.ToSlash(rel)
	}
	args := []string{
		"run", "-d", "--name", name,
		"--label", "nebula.deploy=1", "--label", "nebula.app=" + req.AppID,
		"--network", r.networkName(req.User),
		"--restart", "no",
		"--memory", fmt.Sprintf("%dm", req.Resources.MemoryMb),
		"--cpus", fmt.Sprintf("%.2f", req.Resources.CPU),
		"--pids-limit", strconv.Itoa(req.Resources.Pids),
		"--cap-drop", "ALL",
		"--security-opt", "no-new-privileges",
		"--read-only", "--tmpfs", "/tmp:rw,size=64m",
		"--user", fmt.Sprintf("%d:%d", req.UID, req.GID),
		"-v", req.ReleaseDir + ":/app:ro",
		"-v", req.DataDir + ":/data:rw",
		"-w", containerWork,
		"-p", fmt.Sprintf("127.0.0.1:%d:%d", req.Port, req.Port),
		"--env-file", envPath,
		img,
	}
	for i, a := range argv {
		if i == 0 && strings.HasPrefix(a, "/") {
			// reroot executable path inside /app
			if rel, err := filepath.Rel(req.ReleaseDir, a); err == nil {
				args = append(args, "/app/"+filepath.ToSlash(rel))
				continue
			}
		}
		args = append(args, a)
	}
	_, stderr, err := r.run(ctx, 60*time.Second, args...)
	if err != nil {
		msg := strings.TrimSpace(stderr)
		if len(msg) > 600 {
			msg = msg[len(msg)-600:]
		}
		return Instance{}, fmt.Errorf("启动容器失败：%s", msg)
	}
	return Instance{ID: name, AppID: req.AppID, Version: req.Version, Port: req.Port, Container: name, Engine: "docker"}, nil
}

func (r *dockerRuntime) Stop(ctx context.Context, inst Instance) error {
	if inst.Engine == "static" || inst.Container == "" {
		return nil
	}
	_, _, _ = r.run(ctx, 20*time.Second, "stop", "-t", "5", inst.Container)
	return nil
}

func (r *dockerRuntime) Remove(ctx context.Context, inst Instance) error {
	if inst.Engine == "static" || inst.Container == "" {
		return nil
	}
	_, _, _ = r.run(ctx, 20*time.Second, "rm", "-f", inst.Container)
	return nil
}

func (r *dockerRuntime) Status(ctx context.Context, inst Instance) (InstanceStatus, error) {
	if inst.Engine == "static" {
		return InstanceStatus{Running: true, State: "running"}, nil
	}
	out, _, err := r.run(ctx, 10*time.Second, "inspect", "--format", "{{.State.Running}} {{.State.Status}}", inst.Container)
	if err != nil {
		return InstanceStatus{Running: false, State: "missing"}, nil
	}
	fields := strings.Fields(strings.TrimSpace(out))
	st := InstanceStatus{}
	if len(fields) >= 2 {
		st.Running = fields[0] == "true"
		st.State = fields[1]
	}
	return st, nil
}

func (r *dockerRuntime) Logs(ctx context.Context, inst Instance, lines int) ([]string, error) {
	if inst.Container == "" {
		return []string{}, nil
	}
	if lines <= 0 || lines > 2000 {
		lines = 200
	}
	out, _, err := r.run(ctx, 15*time.Second, "logs", "--tail", strconv.Itoa(lines), inst.Container)
	if err != nil {
		return []string{}, nil
	}
	raw := strings.Split(strings.TrimRight(out, "\n"), "\n")
	res := make([]string, 0, len(raw))
	for _, l := range raw {
		res = append(res, RedactString(l))
	}
	return res, nil
}

/* ---------------- systemd runtime ---------------- */

type systemdRuntime struct {
	app *App
}

func newSystemdRuntime(a *App) *systemdRuntime { return &systemdRuntime{app: a} }

func (r *systemdRuntime) Name() string    { return "systemd" }
func (r *systemdRuntime) Available() bool { return systemdAvailable() }

func (r *systemdRuntime) sudoPrefix() []string {
	if os.Geteuid() == 0 {
		return nil
	}
	return []string{"sudo", "-n"}
}

func (r *systemdRuntime) exec(ctx context.Context, timeout time.Duration, args ...string) (string, string, error) {
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(cctx, args[0], args[1:]...)
	var out, errb strings.Builder
	cmd.Stdout = &out
	cmd.Stderr = &errb
	err := cmd.Run()
	return out.String(), errb.String(), err
}

func ndUser(user, slug string) string {
	u := "nd-" + sanitizeSegment(user) + "-" + sanitizeSegment(slug)
	if len(u) > 30 {
		u = u[:30]
	}
	return strings.TrimRight(u, "-")
}

func unitName(user, slug string, version int) string {
	return fmt.Sprintf("nebula-deploy-%s-%s-v%d.service", sanitizeSegment(user), sanitizeSegment(slug), version)
}

func (r *systemdRuntime) Prepare(ctx context.Context, app *AppModel) error {
	u := ndUser(app.User, app.Slug)
	pre := r.sudoPrefix()
	args := append([]string{}, pre...)
	args = append(args, "id", "-u", u)
	if err := exec.CommandContext(ctx, args[0], args[1:]...).Run(); err != nil {
		add := append([]string{}, pre...)
		add = append(add, "useradd", "--system", "--no-create-home", "--shell", "/usr/sbin/nologin", u)
		if _, stderr, err := r.exec(ctx, 15*time.Second, add...); err != nil {
			return fmt.Errorf("创建应用系统用户失败：%s", strings.TrimSpace(stderr))
		}
	}
	dir := r.app.appDir(app.User, app.Slug)
	_ = os.MkdirAll(filepath.Join(dir, "data"), 0o750)
	chown := append([]string{}, pre...)
	chown = append(chown, "chown", "-R", u+":"+u, filepath.Join(dir, "data"))
	_, _, _ = r.exec(ctx, 15*time.Second, chown...)
	return nil
}

func (r *systemdRuntime) Start(ctx context.Context, req StartRequest) (Instance, error) {
	if req.Stack == bundlefmt.StackStatic {
		return Instance{ID: fmt.Sprintf("static-%s-v%d", req.AppSlug, req.Version), AppID: req.AppID, Version: req.Version, Port: req.Port, Engine: "static"}, nil
	}
	argv, workDir, err := resolveStartCommand(req.Bundle, req.ReleaseDir)
	if err != nil {
		return Instance{}, err
	}
	u := ndUser(req.User, req.AppSlug)
	unit := unitName(req.User, req.AppSlug, req.Version)
	envDir := filepath.Join(r.app.etcDeployDir(), "apps", sanitizeSegment(req.User), sanitizeSegment(req.AppSlug))
	if err := os.MkdirAll(envDir, 0o755); err != nil {
		return Instance{}, err
	}
	envFile := filepath.Join(envDir, fmt.Sprintf("v%d.env", req.Version))
	if req.PreviewID != "" {
		psuf := sanitizeSegment(req.PreviewID)
		unit = fmt.Sprintf("nebula-deploy-%s-%s-v%d-preview-%s.service", sanitizeSegment(req.User), sanitizeSegment(req.AppSlug), req.Version, psuf)
		envFile = filepath.Join(envDir, fmt.Sprintf("v%d-preview-%s.env", req.Version, psuf))
	}
	var envBuf strings.Builder
	for _, kv := range buildStartEnv(req) {
		if strings.HasPrefix(kv, "PATH=") || strings.HasPrefix(kv, "LANG=") {
			envBuf.WriteString(kv + "\n")
		}
	}
	for _, kv := range buildStartEnv(req) {
		if strings.HasPrefix(kv, "PATH=") || strings.HasPrefix(kv, "LANG=") {
			continue
		}
		envBuf.WriteString(kv + "\n")
	}
	if err := os.WriteFile(envFile, []byte(envBuf.String()), 0o600); err != nil {
		return Instance{}, err
	}
	execStart := ""
	for i, a := range argv {
		if i > 0 {
			execStart += " "
		}
		execStart += systemdQuote(a)
	}
	limits := fmt.Sprintf("MemoryMax=%dM\nCPUQuota=%d%%\nTasksMax=%d\n", req.Resources.MemoryMb, int(req.Resources.CPU*100), req.Resources.Pids)
	unitBody := fmt.Sprintf(`[Unit]
Description=NEBULA Deploy %s v%d
After=network-online.target

[Service]
Type=simple
User=%s
Group=%s
WorkingDirectory=%s
EnvironmentFile=%s
ExecStart=%s
Restart=on-failure
RestartSec=2
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadOnlyPaths=%s
ReadWritePaths=%s %s
%s
[Install]
WantedBy=multi-user.target
`, req.AppSlug, req.Version, u, u, workDir, envFile, execStart, req.ReleaseDir,
		req.DataDir, filepath.Dir(req.LogPath), limits)
	unitPath := filepath.Join(r.app.hostPath("/etc/systemd/system"), unit)
	pre := r.sudoPrefix()
	if os.Geteuid() == 0 {
		_ = os.WriteFile(unitPath, []byte(unitBody), 0o644)
	} else {
		tmp := filepath.Join(os.TempDir(), "nd-unit-"+randomHex(8)+".service")
		_ = os.WriteFile(tmp, []byte(unitBody), 0o644)
		defer os.Remove(tmp)
		cp := append([]string{}, pre...)
		cp = append(cp, "cp", tmp, unitPath)
		if _, stderr, err := r.exec(ctx, 15*time.Second, cp...); err != nil {
			return Instance{}, fmt.Errorf("安装 systemd 单元失败：%s", strings.TrimSpace(stderr))
		}
	}
	if _, stderr, err := r.exec(ctx, 30*time.Second, append(pre, "systemctl", "daemon-reload")...); err != nil {
		return Instance{}, fmt.Errorf("systemctl daemon-reload 失败：%s", strings.TrimSpace(stderr))
	}
	if _, stderr, err := r.exec(ctx, 30*time.Second, append(pre, "systemctl", "start", unit)...); err != nil {
		return Instance{}, fmt.Errorf("systemctl start 失败：%s", strings.TrimSpace(stderr))
	}
	return Instance{ID: fmt.Sprintf("%s-v%d", req.AppSlug, req.Version), AppID: req.AppID, Version: req.Version, Port: req.Port, Unit: unit, Engine: "systemd"}, nil
}

func systemdQuote(s string) string {
	if s != "" && !strings.ContainsAny(s, " \t\"'\\") {
		return s
	}
	return `"` + strings.ReplaceAll(strings.ReplaceAll(s, `\`, `\\`), `"`, `\"`) + `"`
}

func (r *systemdRuntime) Stop(ctx context.Context, inst Instance) error {
	if inst.Unit == "" {
		return nil
	}
	_, _, _ = r.exec(ctx, 30*time.Second, append(r.sudoPrefix(), "systemctl", "stop", inst.Unit)...)
	return nil
}

func (r *systemdRuntime) Remove(ctx context.Context, inst Instance) error {
	if inst.Unit == "" {
		return nil
	}
	pre := r.sudoPrefix()
	_, _, _ = r.exec(ctx, 30*time.Second, append(pre, "systemctl", "disable", inst.Unit)...)
	rm := append([]string{}, pre...)
	rm = append(rm, "rm", "-f", filepath.Join(r.app.hostPath("/etc/systemd/system"), inst.Unit))
	_, _, _ = r.exec(ctx, 15*time.Second, rm...)
	_, _, _ = r.exec(ctx, 30*time.Second, append(pre, "systemctl", "daemon-reload")...)
	return nil
}

func (r *systemdRuntime) Status(ctx context.Context, inst Instance) (InstanceStatus, error) {
	if inst.Engine == "static" {
		return InstanceStatus{Running: true, State: "running"}, nil
	}
	if inst.Unit == "" {
		return InstanceStatus{Running: false, State: "missing"}, nil
	}
	out, _, _ := r.exec(ctx, 10*time.Second, append(r.sudoPrefix(), "systemctl", "is-active", inst.Unit)...)
	state := strings.TrimSpace(out)
	return InstanceStatus{Running: state == "active", State: state}, nil
}

func (r *systemdRuntime) Logs(ctx context.Context, inst Instance, lines int) ([]string, error) {
	if inst.Unit == "" {
		return []string{}, nil
	}
	if lines <= 0 || lines > 2000 {
		lines = 200
	}
	out, _, _ := r.exec(ctx, 15*time.Second, "journalctl", "-u", inst.Unit, "-n", strconv.Itoa(lines), "--no-pager", "-o", "cat")
	raw := strings.Split(strings.TrimRight(out, "\n"), "\n")
	res := make([]string, 0, len(raw))
	for _, l := range raw {
		if strings.TrimSpace(l) == "" {
			continue
		}
		res = append(res, RedactString(l))
	}
	return res, nil
}
