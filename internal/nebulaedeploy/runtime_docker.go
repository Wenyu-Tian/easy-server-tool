package nebulaedeploy

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

// dockerRuntime runs each app version in its own hardened container.
//
// Hardening (CONTRACT §3.1 / §9.4):
//   - per-app container name nebula-deploy-<user>-<app>-vN
//   - private user bridge network nebula-deploy-<user>
//   - read-only root filesystem + tmpfs /tmp
//   - release dir bind-mounted read-only at /app, data dir read-write at /data
//   - CPU / memory / pids limits, --cap-drop ALL, no-new-privileges, non-root user
//   - only 127.0.0.1:<port> published
//   - secrets passed via a 0600 temp --env-file deleted right after start
//   - no docker socket or arbitrary host paths mounted
//   - stdout/stderr followed into <app>/logs/runtime-vN.log
type dockerRuntime struct {
	app *App
	bin string

	mu      sync.Mutex
	loggers map[string]*dockerLogFollower
}

type dockerLogFollower struct {
	cmd  *exec.Cmd
	done chan struct{}
}

func newDockerRuntime(a *App) *dockerRuntime {
	return &dockerRuntime{app: a, bin: dockerBinary(), loggers: map[string]*dockerLogFollower{}}
}

func (r *dockerRuntime) Name() string    { return "docker" }
func (r *dockerRuntime) Available() bool { return dockerAvailable() }

func (r *dockerRuntime) binary() string {
	if r.bin != "" {
		return r.bin
	}
	r.bin = dockerBinary()
	return r.bin
}

func envDuration(key string, def time.Duration) time.Duration {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if sec, err := strconv.Atoi(v); err == nil && sec > 0 {
			return time.Duration(sec) * time.Second
		}
	}
	return def
}

func (r *dockerRuntime) run(ctx context.Context, timeout time.Duration, args ...string) (string, string, error) {
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(cctx, r.binary(), args...)
	var out, errb strings.Builder
	cmd.Stdout = &out
	cmd.Stderr = &errb
	err := cmd.Run()
	if cctx.Err() == context.DeadlineExceeded {
		return out.String(), errb.String(), errors.New("docker 命令超时（" + args[0] + "）")
	}
	return out.String(), errb.String(), err
}

func containerName(user, slug string, version int) string {
	return fmt.Sprintf("nebula-deploy-%s-%s-v%d", sanitizeSegment(user), sanitizeSegment(slug), version)
}

func (r *dockerRuntime) networkName(user string) string {
	return "nebula-deploy-" + sanitizeSegment(user)
}

func (r *dockerRuntime) imageFor(ctx context.Context, stack string) (string, error) {
	s, _ := r.app.loadSettings(ctx)
	img, _ := resolveImageForStack(s, stack)
	if img == "" {
		return "", newRuntimeError("ND_E_RUNTIME_UNAVAILABLE", "没有为 "+stack+" 配置运行镜像", map[string]any{"stack": stack})
	}
	return img, nil
}

func (r *dockerRuntime) Prepare(ctx context.Context, app *AppModel) error {
	if !r.Available() {
		return errors.New("Docker 不可用")
	}
	net := r.networkName(app.User)
	if _, _, err := r.run(ctx, 15*time.Second, "network", "inspect", net); err != nil {
		if _, stderr, err2 := r.run(ctx, 20*time.Second, "network", "create", "--driver", "bridge", "--label", "nebula.deploy=1", net); err2 != nil {
			return fmt.Errorf("创建 Docker 网络失败：%s", strings.TrimSpace(stderr))
		}
	}
	return nil
}

// dockerRunSpec is the full, declarative description of one `docker run`.
type dockerRunSpec struct {
	Name       string
	Image      string
	Network    string
	Labels     map[string]string
	MemoryMb   int
	CPU        float64
	Pids       int
	UID        int
	GID        int
	Port       int
	ReleaseDir string
	DataDir    string
	// ExtraMounts are additional read-only file/dir bind mounts (e.g. nginx.conf).
	ExtraMounts []dockerMount
	WorkDir     string
	EnvFile     string
	TmpfsSizeMb int
	Entrypoint  string
	Command     []string
}

type dockerMount struct {
	Source   string
	Target   string
	ReadOnly bool
}

// buildDockerRunArgs renders the hardened `docker run -d ...` argument vector.
// It is a pure function so the security-relevant flags can be unit tested
// without a Docker daemon.
func buildDockerRunArgs(spec dockerRunSpec) []string {
	mem := spec.MemoryMb
	if mem <= 0 {
		mem = 512
	}
	cpu := spec.CPU
	if cpu <= 0 {
		cpu = 1.0
	}
	pids := spec.Pids
	if pids <= 0 {
		pids = 128
	}
	tmpfs := spec.TmpfsSizeMb
	if tmpfs <= 0 {
		tmpfs = 64
	}
	args := []string{
		"run", "-d",
		"--name", spec.Name,
		"--pull", "never",
	}
	labelKeys := make([]string, 0, len(spec.Labels))
	for k := range spec.Labels {
		labelKeys = append(labelKeys, k)
	}
	sort.Strings(labelKeys)
	for _, k := range labelKeys {
		args = append(args, "--label", k+"="+spec.Labels[k])
	}
	if spec.Network != "" {
		args = append(args, "--network", spec.Network)
	}
	args = append(args,
		"--restart=no",
		"--log-driver", "json-file",
		"--log-opt", "max-size=10m",
		"--log-opt", "max-file=2",
		"--memory", fmt.Sprintf("%dm", mem),
		"--cpus", fmt.Sprintf("%.2f", cpu),
		"--pids-limit", strconv.Itoa(pids),
		"--cap-drop", "ALL",
		"--security-opt", "no-new-privileges",
		"--read-only",
		"--tmpfs", fmt.Sprintf("/tmp:rw,nosuid,nodev,size=%dm", tmpfs),
		"--user", fmt.Sprintf("%d:%d", spec.UID, spec.GID),
	)
	// Release tree read-only; persistent data read-write; explicit extra mounts.
	if spec.ReleaseDir != "" {
		args = append(args, "-v", spec.ReleaseDir+":/app:ro")
	}
	if spec.DataDir != "" {
		args = append(args, "-v", spec.DataDir+":/data:rw")
	}
	for _, m := range spec.ExtraMounts {
		mode := "rw"
		if m.ReadOnly {
			mode = "ro"
		}
		args = append(args, "-v", m.Source+":"+m.Target+":"+mode)
	}
	if spec.WorkDir != "" {
		args = append(args, "-w", spec.WorkDir)
	}
	if spec.Port > 0 {
		args = append(args, "-p", fmt.Sprintf("127.0.0.1:%d:%d", spec.Port, spec.Port))
	}
	if spec.EnvFile != "" {
		args = append(args, "--env-file", spec.EnvFile)
	}
	if spec.Entrypoint != "" {
		args = append(args, "--entrypoint", spec.Entrypoint)
	}
	args = append(args, spec.Image)
	args = append(args, spec.Command...)
	return args
}

// appContainerUID returns the uid/gid used to run app containers. Production
// (root server) uses the fixed app uid 1000:1000 per CONTRACT §3.1; a non-root
// server keeps its own uid so host directories it created stay writable.
func appContainerUID(req StartRequest) (int, int) {
	if v := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_APP_UID")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 {
			gid := n
			if gv := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_APP_GID")); gv != "" {
				if gn, err := strconv.Atoi(gv); err == nil && gn >= 0 {
					gid = gn
				}
			}
			return n, gid
		}
	}
	if os.Geteuid() == 0 {
		return 1000, 1000
	}
	if req.UID > 0 {
		gid := req.GID
		if gid <= 0 {
			gid = req.UID
		}
		return req.UID, gid
	}
	return os.Getuid(), os.Getgid()
}

// dockerEnvMap builds the container environment: bundle env + injected
// DB/secret env + runtime vars, with container-internal paths (never host
// paths) for DATA_DIR/HOME/PATH.
func dockerEnvMap(req StartRequest) (map[string]string, error) {
	env := map[string]string{}
	for _, kv := range buildStartEnv(req) {
		i := strings.IndexByte(kv, '=')
		if i <= 0 {
			continue
		}
		env[kv[:i]] = kv[i+1:]
	}
	env["DATA_DIR"] = "/data"
	env["HOME"] = "/tmp"
	env["TMPDIR"] = "/tmp"
	env["PATH"] = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
	delete(env, "LC_ALL")
	env["PORT"] = strconv.Itoa(req.Port)
	env["HOST"] = "0.0.0.0"
	env["HOSTNAME"] = "0.0.0.0"
	return env, nil
}

var envKeyRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// renderDockerEnvFile validates and renders KEY=VALUE lines for docker's
// --env-file. Newlines/NUL in keys or values are rejected so the temp file
// cannot be abused to inject extra variables outside the allowed set.
func renderDockerEnvFile(env map[string]string) (string, error) {
	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	for _, k := range keys {
		v := env[k]
		if !envKeyRe.MatchString(k) {
			return "", fmt.Errorf("非法环境变量名：%s", k)
		}
		if strings.ContainsAny(v, "\n\r\x00") {
			return "", fmt.Errorf("环境变量 %s 的值包含换行或 NUL 字符", k)
		}
		b.WriteString(k + "=" + v + "\n")
	}
	return b.String(), nil
}

// containerCommand maps the validated host start command onto container paths
// (/app is the read-only release mount).
func containerCommand(argv []string, releaseDir, workDir string) ([]string, string, error) {
	if len(argv) == 0 {
		return nil, "", errors.New("缺少 startCommand")
	}
	containerWork := "/app/artifacts"
	if rel, err := filepath.Rel(releaseDir, workDir); err == nil && rel != "." && !strings.HasPrefix(rel, "..") {
		containerWork = "/app/" + filepath.ToSlash(rel)
	}
	out := append([]string(nil), argv...)
	if strings.HasPrefix(out[0], "/") {
		rel, err := filepath.Rel(releaseDir, out[0])
		if err != nil || strings.HasPrefix(rel, "..") {
			return nil, "", fmt.Errorf("可执行文件不在版本目录内：%s", out[0])
		}
		out[0] = "/app/" + filepath.ToSlash(rel)
	}
	for i := 1; i < len(out); i++ {
		if strings.HasPrefix(out[i], "/") {
			if rel, err := filepath.Rel(releaseDir, out[i]); err == nil && !strings.HasPrefix(rel, "..") {
				out[i] = "/app/" + filepath.ToSlash(rel)
			}
		}
	}
	return out, containerWork, nil
}

// staticNginxConfig renders the minimal read-only-safe nginx config used for
// static bundles in Docker mode. All writable temp paths live under /tmp.
func staticNginxConfig(port int, containerRoot string) string {
	return fmt.Sprintf(`worker_processes 1;
pid /tmp/nginx.pid;
error_log /dev/stderr warn;
events { worker_connections 1024; }
http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;
    access_log /dev/stdout;
    sendfile on;
    client_body_temp_path /tmp/client_temp;
    proxy_temp_path /tmp/proxy_temp;
    fastcgi_temp_path /tmp/fastcgi_temp;
    uwsgi_temp_path /tmp/uwsgi_temp;
    scgi_temp_path /tmp/scgi_temp;
    server {
        listen %d;
        root %s;
        index index.html index.htm;
        location / {
            try_files $uri $uri/ /index.html;
        }
    }
}
`, port, containerRoot)
}

// staticContainerRoot resolves runtime.static.root inside the release mount.
func staticContainerRoot(b *bundlefmt.Bundle) (string, error) {
	if b == nil || b.Runtime.Static == nil || strings.TrimSpace(b.Runtime.Static.Root) == "" {
		return "", errors.New("静态站点缺少 runtime.static.root")
	}
	rel, err := normalizeRelPath(b.Runtime.Static.Root)
	if err != nil {
		return "", err
	}
	if !strings.HasPrefix(rel, "artifacts/") {
		return "", errors.New("runtime.static.root 必须位于 artifacts/ 目录下")
	}
	return "/app/" + filepath.ToSlash(rel), nil
}

func (r *dockerRuntime) Start(ctx context.Context, req StartRequest) (Instance, error) {
	image, err := r.imageFor(ctx, req.Stack)
	if err != nil {
		return Instance{}, err
	}
	bin := r.binary()
	if bin == "" {
		return Instance{}, newRuntimeError("ND_E_RUNTIME_UNAVAILABLE", "未检测到 Docker/Podman", map[string]any{"stack": req.Stack})
	}
	// Image cache: inspect first, pull only when missing (ND_E_IMAGE_PULL on failure).
	if _, err := ensureImage(ctx, bin, image, req.Stack); err != nil {
		return Instance{}, err
	}

	name := containerName(req.User, req.AppSlug, req.Version)
	// A stopped container with the same name (rollback / restart / failed
	// previous start) must be removed before reuse; kill any old log follower.
	r.stopFollower(name)
	_, _, _ = r.run(ctx, 20*time.Second, "rm", "-f", name)

	if err := os.MkdirAll(req.DataDir, 0o750); err != nil {
		return Instance{}, fmt.Errorf("创建数据目录失败：%w", err)
	}
	if err := os.MkdirAll(filepath.Dir(req.LogPath), 0o755); err != nil {
		return Instance{}, fmt.Errorf("创建日志目录失败：%w", err)
	}
	uid, gid := appContainerUID(req)
	if os.Geteuid() == 0 && (uid != 0 || gid != 0) {
		// Production (root): hand the data dir to the fixed app uid so the
		// non-root container can write /data.
		_ = exec.CommandContext(ctx, "chown", "-R", fmt.Sprintf("%d:%d", uid, gid), req.DataDir).Run()
	}

	var command []string
	workDir := "/app/artifacts"
	entrypoint := ""
	extraMounts := []dockerMount{}
	if req.Stack == bundlefmt.StackStatic {
		root, err := staticContainerRoot(req.Bundle)
		if err != nil {
			return Instance{}, err
		}
		appDir := filepath.Dir(filepath.Dir(req.ReleaseDir))
		confDir := filepath.Join(appDir, "run", fmt.Sprintf("v%d", req.Version))
		if err := os.MkdirAll(confDir, 0o755); err != nil {
			return Instance{}, fmt.Errorf("创建运行配置目录失败：%w", err)
		}
		confPath := filepath.Join(confDir, "nginx.conf")
		if err := os.WriteFile(confPath, []byte(staticNginxConfig(req.Port, root)), 0o644); err != nil {
			return Instance{}, fmt.Errorf("写入 nginx 配置失败：%w", err)
		}
		_ = os.Chmod(confPath, 0o644)
		entrypoint = "nginx"
		command = []string{"-g", "daemon off;"}
		workDir = "/app/artifacts"
		extraMounts = append(extraMounts, dockerMount{Source: confPath, Target: "/etc/nginx/nginx.conf", ReadOnly: true})
	} else {
		argv, hostWorkDir, err := resolveStartCommand(req.Bundle, req.ReleaseDir)
		if err != nil {
			return Instance{}, err
		}
		command, workDir, err = containerCommand(argv, req.ReleaseDir, hostWorkDir)
		if err != nil {
			return Instance{}, err
		}
	}

	envMap, err := dockerEnvMap(req)
	if err != nil {
		return Instance{}, err
	}
	envBody, err := renderDockerEnvFile(envMap)
	if err != nil {
		return Instance{}, err
	}
	tmpDir := r.app.hostPath("/var/lib/nebula/deploy/tmp")
	if err := os.MkdirAll(tmpDir, 0o700); err != nil {
		return Instance{}, fmt.Errorf("创建临时目录失败：%w", err)
	}
	envPath := filepath.Join(tmpDir, "env-"+name+"-"+randomHex(8))
	if err := os.WriteFile(envPath, []byte(envBody), 0o600); err != nil {
		return Instance{}, errors.New("写入运行环境文件失败")
	}
	defer os.Remove(envPath)

	spec := dockerRunSpec{
		Name: name, Image: image, Network: r.networkName(req.User),
		Labels: map[string]string{
			"nebula.deploy": "1", "nebula.app": req.AppID, "nebula.appSlug": req.AppSlug,
			"nebula.user": sanitizeSegment(req.User), "nebula.version": strconv.Itoa(req.Version),
			"nebula.stack": req.Stack, "nebula.managed": "true",
		},
		MemoryMb: req.Resources.MemoryMb, CPU: req.Resources.CPU, Pids: req.Resources.Pids,
		UID: uid, GID: gid, Port: req.Port,
		ReleaseDir: req.ReleaseDir, DataDir: req.DataDir, ExtraMounts: extraMounts,
		WorkDir: workDir, EnvFile: envPath, Entrypoint: entrypoint, Command: command,
	}
	runArgs := buildDockerRunArgs(spec)
	startTimeout := envDuration("NEBULA_DEPLOY_DOCKER_START_TIMEOUT", 60*time.Second)
	_, stderr, err := r.run(ctx, startTimeout, runArgs...)
	if err != nil {
		msg := strings.TrimSpace(stderr)
		if len(msg) > 800 {
			msg = msg[len(msg)-800:]
		}
		if msg == "" {
			msg = err.Error()
		}
		return Instance{}, fmt.Errorf("启动容器失败：%s", msg)
	}

	// Touch the runtime log file immediately (callers/tests expect it to exist)
	// then follow container output into it in the background.
	if f, ferr := os.OpenFile(req.LogPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o640); ferr == nil {
		_ = f.Close()
	}
	r.startFollower(name, req.LogPath)

	return Instance{ID: name, AppID: req.AppID, Version: req.Version, Port: req.Port, Container: name, Engine: "docker"}, nil
}

func (r *dockerRuntime) startFollower(container, logPath string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.loggers == nil {
		r.loggers = map[string]*dockerLogFollower{}
	}
	if old := r.loggers[container]; old != nil {
		_ = old.cmd.Process.Kill()
	}
	f, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o640)
	if err != nil {
		return
	}
	cmd := exec.Command(r.binary(), "logs", "-f", container)
	cmd.Stdout = f
	cmd.Stderr = f
	if err := cmd.Start(); err != nil {
		_ = f.Close()
		return
	}
	lf := &dockerLogFollower{cmd: cmd, done: make(chan struct{})}
	r.loggers[container] = lf
	go func() {
		_ = cmd.Wait()
		_ = f.Close()
		close(lf.done)
	}()
}

func (r *dockerRuntime) stopFollower(container string) {
	r.mu.Lock()
	lf := r.loggers[container]
	delete(r.loggers, container)
	r.mu.Unlock()
	if lf != nil && lf.cmd != nil && lf.cmd.Process != nil {
		_ = lf.cmd.Process.Kill()
	}
}

func (r *dockerRuntime) Stop(ctx context.Context, inst Instance) error {
	if inst.Engine == "static" || inst.Container == "" {
		return nil
	}
	grace := int(envDuration("NEBULA_DEPLOY_DOCKER_STOP_TIMEOUT", 10*time.Second).Seconds())
	if _, _, err := r.run(ctx, time.Duration(grace+15)*time.Second, "stop", "-t", strconv.Itoa(grace), inst.Container); err != nil {
		// Best effort: if the container is gone or already stopped this is fine.
		return nil
	}
	return nil
}

func (r *dockerRuntime) Remove(ctx context.Context, inst Instance) error {
	if inst.Engine == "static" || inst.Container == "" {
		return nil
	}
	r.stopFollower(inst.Container)
	_, _, _ = r.run(ctx, 30*time.Second, "rm", "-f", inst.Container)
	return nil
}

func (r *dockerRuntime) Status(ctx context.Context, inst Instance) (InstanceStatus, error) {
	if inst.Engine == "static" {
		return InstanceStatus{Running: true, State: "running"}, nil
	}
	if inst.Container == "" {
		return InstanceStatus{Running: false, State: "missing"}, nil
	}
	out, _, err := r.run(ctx, 10*time.Second, "inspect", "--format", "{{.State.Running}}|{{.State.Status}}|{{.State.ExitCode}}", inst.Container)
	if err != nil {
		return InstanceStatus{Running: false, State: "missing"}, nil
	}
	parts := strings.Split(strings.TrimSpace(out), "|")
	st := InstanceStatus{}
	if len(parts) >= 2 {
		st.Running = parts[0] == "true"
		st.State = parts[1]
	}
	if len(parts) >= 3 {
		if n, err := strconv.Atoi(strings.TrimSpace(parts[2])); err == nil {
			st.ExitCode = n
		}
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
	// Prefer the captured runtime log file (written by the follower).
	if r.app != nil {
		app, _ := r.app.requireApp(ctx, inst.AppID)
		if app != nil {
			logPath := filepath.Join(r.app.appDir(app.User, app.Slug), "logs", fmt.Sprintf("runtime-v%d.log", inst.Version))
			if out, err := tailLines(logPath, lines); err == nil && len(out) > 0 {
				return out, nil
			}
		}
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
