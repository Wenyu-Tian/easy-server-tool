package nebulaedeploy

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

// systemdRuntime runs each app version as an unprivileged systemd service
// under a dedicated no-login system user (CONTRACT §3.1 / §9.4).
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

// ndUserName returns the dedicated no-login system user for an app:
// nd-<user>-<app> (<= 32 chars for useradd compatibility).
func ndUser(user, slug string) string {
	u := "nd-" + sanitizeSegment(user) + "-" + sanitizeSegment(slug)
	if len(u) > 32 {
		u = strings.TrimRight(u[:32], "-_")
	}
	return u
}

func unitName(user, slug string, version int) string {
	return fmt.Sprintf("nebula-deploy-%s-%s-v%d.service", sanitizeSegment(user), sanitizeSegment(slug), version)
}

// SystemdUserAddArgs returns the useradd invocation for the dedicated service user.
func SystemdUserAddArgs(userName string) []string {
	return []string{"useradd", "--system", "--no-create-home", "--shell", "/usr/sbin/nologin", "--user-group", userName}
}

func systemdQuote(s string) string {
	if s != "" && !strings.ContainsAny(s, " \t\"'\\") {
		return s
	}
	return `"` + strings.ReplaceAll(strings.ReplaceAll(s, `\`, `\\`), `"`, `\"`) + `"`
}

func systemdExecStart(argv []string) string {
	parts := make([]string, 0, len(argv))
	for _, a := range argv {
		parts = append(parts, systemdQuote(a))
	}
	return strings.Join(parts, " ")
}

// SystemdUnitParams carries everything needed to render one unit; kept pure so
// the security properties can be unit tested without root/systemd.
type SystemdUnitParams struct {
	AppName        string
	AppID          string
	User           string // deployment account (e.g. admin)
	Slug           string
	Version        int
	ServiceUser    string // nd-<user>-<slug>
	WorkDir        string // absolute host work dir
	ReleaseDir     string // absolute read-only release dir
	DataDir        string // absolute writable data dir
	LogDir         string // absolute writable log dir
	EnvFile        string // absolute env file path (0600 root-only)
	ExecStart      []string
	MemoryMb       int
	CPU            float64
	Pids           int
	Port           int
	RestartSec     int
	ReadWritePaths []string // optional extra writable paths
}

// RenderSystemdUnit renders the hardened unit file. The hardening is applied
// unconditionally: no new privileges, strict ProtectSystem, read-only release
// tree, private tmp, restricted address families, explicit writable paths.
func RenderSystemdUnit(p SystemdUnitParams) string {
	if p.ServiceUser == "" {
		p.ServiceUser = ndUser(p.User, p.Slug)
	}
	if p.MemoryMb <= 0 {
		p.MemoryMb = 512
	}
	if p.CPU <= 0 {
		p.CPU = 1.0
	}
	if p.Pids <= 0 {
		p.Pids = 128
	}
	if p.RestartSec <= 0 {
		p.RestartSec = 2
	}
	rw := []string{p.DataDir, p.LogDir}
	for _, extra := range p.ReadWritePaths {
		if extra != "" {
			rw = append(rw, extra)
		}
	}
	rw = dedupeStrings(rw)
	description := "NEBULA Deploy " + p.Slug + " v" + strconv.Itoa(p.Version)
	var b strings.Builder
	fmt.Fprintf(&b, "[Unit]\nDescription=%s\nAfter=network-online.target\nWants=network-online.target\n\n", description)
	b.WriteString("[Service]\n")
	b.WriteString("Type=simple\n")
	fmt.Fprintf(&b, "User=%s\nGroup=%s\n", p.ServiceUser, p.ServiceUser)
	fmt.Fprintf(&b, "WorkingDirectory=%s\n", p.WorkDir)
	fmt.Fprintf(&b, "EnvironmentFile=%s\n", p.EnvFile)
	fmt.Fprintf(&b, "ExecStart=%s\n", systemdExecStart(p.ExecStart))
	b.WriteString("Restart=on-failure\n")
	fmt.Fprintf(&b, "RestartSec=%d\n", p.RestartSec)
	b.WriteString("TimeoutStopSec=10\n")
	b.WriteString("KillMode=mixed\n")
	b.WriteString("NoNewPrivileges=yes\n")
	b.WriteString("PrivateTmp=yes\n")
	b.WriteString("PrivateDevices=yes\n")
	b.WriteString("ProtectSystem=strict\n")
	b.WriteString("ProtectHome=yes\n")
	b.WriteString("ProtectKernelTunables=yes\n")
	b.WriteString("ProtectKernelModules=yes\n")
	b.WriteString("ProtectControlGroups=yes\n")
	b.WriteString("RestrictSUIDSGID=yes\n")
	b.WriteString("RestrictRealtime=yes\n")
	b.WriteString("RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX\n")
	b.WriteString("LockPersonality=yes\n")
	b.WriteString("CapabilityBoundingSet=\n")
	b.WriteString("AmbientCapabilities=\n")
	fmt.Fprintf(&b, "ReadOnlyPaths=%s\n", p.ReleaseDir)
	fmt.Fprintf(&b, "ReadWritePaths=%s\n", strings.Join(rw, " "))
	fmt.Fprintf(&b, "MemoryMax=%dM\n", p.MemoryMb)
	fmt.Fprintf(&b, "CPUQuota=%d%%\n", int(p.CPU*100))
	fmt.Fprintf(&b, "TasksMax=%d\n", p.Pids)
	b.WriteString("\n[Install]\nWantedBy=multi-user.target\n")
	return b.String()
}

// RenderSystemdEnvFile renders the 0600 EnvironmentFile content. Entries with
// newlines/NUL are rejected; keys are validated and sorted for determinism.
func RenderSystemdEnvFile(env map[string]string) (string, error) {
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
		// systemd EnvironmentFile double quotes allow spaces; escape \ and ".
		if strings.ContainsAny(v, " \t\"'\\") {
			esc := strings.ReplaceAll(strings.ReplaceAll(v, `\`, `\\`), `"`, `\"`)
			fmt.Fprintf(&b, "%s=\"%s\"\n", k, esc)
		} else {
			fmt.Fprintf(&b, "%s=%s\n", k, v)
		}
	}
	return b.String(), nil
}

// systemdEnvMap builds the environment for a systemd service. DATA_DIR is the
// host data directory; PORT/HOST are injected by buildStartEnv.
func systemdEnvMap(req StartRequest) map[string]string {
	env := map[string]string{}
	for _, kv := range buildStartEnv(req) {
		i := strings.IndexByte(kv, '=')
		if i <= 0 {
			continue
		}
		env[kv[:i]] = kv[i+1:]
	}
	env["DATA_DIR"] = req.DataDir
	env["PORT"] = strconv.Itoa(req.Port)
	env["HOST"] = "127.0.0.1"
	env["HOSTNAME"] = "127.0.0.1"
	return env
}

// ensureServiceUser creates the no-login system user if missing.
func (r *systemdRuntime) ensureServiceUser(ctx context.Context, userName string) error {
	pre := r.sudoPrefix()
	args := append(append([]string{}, pre...), "id", "-u", userName)
	if err := exec.CommandContext(ctx, args[0], args[1:]...).Run(); err == nil {
		return nil
	}
	add := append(append([]string{}, pre...), SystemdUserAddArgs(userName)...)
	if _, stderr, err := r.exec(ctx, 15*time.Second, add...); err != nil {
		return fmt.Errorf("创建应用系统用户失败：%s", strings.TrimSpace(stderr))
	}
	return nil
}

func (r *systemdRuntime) Prepare(ctx context.Context, app *AppModel) error {
	u := ndUser(app.User, app.Slug)
	if err := r.ensureServiceUser(ctx, u); err != nil {
		return err
	}
	dir := r.app.appDir(app.User, app.Slug)
	_ = os.MkdirAll(filepath.Join(dir, "data"), 0o750)
	_ = os.MkdirAll(filepath.Join(dir, "logs"), 0o750)
	pre := r.sudoPrefix()
	for _, sub := range []string{"data", "logs"} {
		chown := append(append([]string{}, pre...), "chown", "-R", u+":"+u, filepath.Join(dir, sub))
		_, _, _ = r.exec(ctx, 15*time.Second, chown...)
	}
	return nil
}

func (r *systemdRuntime) Start(ctx context.Context, req StartRequest) (Instance, error) {
	if req.Stack == bundlefmt.StackStatic {
		return Instance{ID: fmt.Sprintf("static-%s-v%d", req.AppSlug, req.Version), AppID: req.AppID, Version: req.Version, Port: req.Port, Engine: "static"}, nil
	}
	if !r.Available() {
		return Instance{}, newRuntimeError("ND_E_RUNTIME_UNAVAILABLE", "systemd 运行时不可用（需要 systemd 与 root/免密 sudo）", map[string]any{"runtimeMode": "systemd"})
	}
	argv, workDir, err := resolveStartCommand(req.Bundle, req.ReleaseDir)
	if err != nil {
		return Instance{}, err
	}
	// systemd services must bind loopback only per contract §3.1.
	u := ndUser(req.User, req.AppSlug)
	if err := r.ensureServiceUser(ctx, u); err != nil {
		return Instance{}, err
	}
	unit := unitName(req.User, req.AppSlug, req.Version)
	envDir := filepath.Join(r.app.etcDeployDir(), "apps", sanitizeSegment(req.User), sanitizeSegment(req.AppSlug))
	if err := os.MkdirAll(envDir, 0o700); err != nil && !os.IsPermission(err) {
		return Instance{}, err
	}
	envFile := filepath.Join(envDir, fmt.Sprintf("v%d.env", req.Version))
	envBody, err := RenderSystemdEnvFile(systemdEnvMap(req))
	if err != nil {
		return Instance{}, err
	}
	// Env file must be root-only 0600 (holds injected DB passwords/secrets).
	if os.Geteuid() == 0 {
		if err := os.WriteFile(envFile, []byte(envBody), 0o600); err != nil {
			return Instance{}, err
		}
		_ = os.Chmod(envFile, 0o600)
	} else {
		tmp := filepath.Join(os.TempDir(), "nd-env-"+randomHex(8))
		if err := os.WriteFile(tmp, []byte(envBody), 0o600); err != nil {
			return Instance{}, err
		}
		defer os.Remove(tmp)
		pre := r.sudoPrefix()
		// install -m 600 as root so the file is root:root 0600 (never readable by the service user or group).
		cp := append(append([]string{}, pre...), "install", "-m", "600", "-o", "root", "-g", "root", tmp, envFile)
		if _, stderr, err := r.exec(ctx, 15*time.Second, cp...); err != nil {
			return Instance{}, fmt.Errorf("安装环境文件失败：%s", strings.TrimSpace(stderr))
		}
	}

	dir := r.app.appDir(req.User, req.AppSlug)
	unitBody := RenderSystemdUnit(SystemdUnitParams{
		AppName: req.AppSlug, AppID: req.AppID, User: req.User, Slug: req.AppSlug, Version: req.Version,
		ServiceUser: u, WorkDir: workDir, ReleaseDir: req.ReleaseDir, DataDir: req.DataDir,
		LogDir: filepath.Dir(req.LogPath), EnvFile: envFile, ExecStart: argv,
		MemoryMb: req.Resources.MemoryMb, CPU: req.Resources.CPU, Pids: req.Resources.Pids, Port: req.Port,
	})
	unitPath := filepath.Join(r.app.hostPath("/etc/systemd/system"), unit)
	pre := r.sudoPrefix()
	if os.Geteuid() == 0 {
		if err := os.WriteFile(unitPath, []byte(unitBody), 0o644); err != nil {
			return Instance{}, fmt.Errorf("写入 systemd 单元失败：%w", err)
		}
	} else {
		tmp := filepath.Join(os.TempDir(), "nd-unit-"+randomHex(8)+".service")
		if err := os.WriteFile(tmp, []byte(unitBody), 0o644); err != nil {
			return Instance{}, err
		}
		defer os.Remove(tmp)
		cp := append(append([]string{}, pre...), "install", "-m", "644", "-o", "root", "-g", "root", tmp, unitPath)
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
	// Best-effort journal capture into logs/runtime-vN.log for consistent log reads.
	r.startJournalFollower(unit, req.LogPath)

	inst := Instance{ID: fmt.Sprintf("%s-v%d", req.AppSlug, req.Version), AppID: req.AppID, Version: req.Version, Port: req.Port, Unit: unit, Engine: "systemd"}
	_ = dir
	return inst, nil
}

// startJournalFollower streams journal output into the version log file.
func (r *systemdRuntime) startJournalFollower(unit, logPath string) {
	f, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o640)
	if err != nil {
		return
	}
	cmd := exec.Command("journalctl", "-u", unit, "-f", "-n", "0", "--no-pager", "-o", "cat")
	cmd.Stdout = f
	cmd.Stderr = f
	if err := cmd.Start(); err != nil {
		_ = f.Close()
		return
	}
	go func() {
		_ = cmd.Wait()
		_ = f.Close()
	}()
}

func (r *systemdRuntime) Stop(ctx context.Context, inst Instance) error {
	if inst.Unit == "" {
		return nil
	}
	if _, _, err := r.exec(ctx, 30*time.Second, append(r.sudoPrefix(), "systemctl", "stop", inst.Unit)...); err != nil {
		return nil
	}
	return nil
}

func (r *systemdRuntime) Remove(ctx context.Context, inst Instance) error {
	if inst.Unit == "" {
		return nil
	}
	pre := r.sudoPrefix()
	_, _, _ = r.exec(ctx, 30*time.Second, append(pre, "systemctl", "disable", inst.Unit)...)
	rm := append(append([]string{}, pre...), "rm", "-f", filepath.Join(r.app.hostPath("/etc/systemd/system"), inst.Unit))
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
	// Prefer the captured runtime log file when available.
	if r.app != nil {
		if app, _ := r.app.requireApp(ctx, inst.AppID); app != nil {
			logPath := filepath.Join(r.app.appDir(app.User, app.Slug), "logs", fmt.Sprintf("runtime-v%d.log", inst.Version))
			if out, err := tailLines(logPath, lines); err == nil && len(out) > 0 {
				return out, nil
			}
		}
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

func dedupeStrings(in []string) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, s := range in {
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

var _ = errors.New
