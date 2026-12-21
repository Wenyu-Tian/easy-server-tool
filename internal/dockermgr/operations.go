package dockermgr

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/nebula-console/nebula/internal/sshpkg"
)

/* ------------------------------ runner abstraction ------------------------------ */

// Runner executes a shell command on the target host with optional stdin and
// returns its exit code and captured output. Abstracted so unit tests can
// inject a fake without SSH.
type Runner interface {
	Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error)
}

type sshRunner struct {
	conn *sshpkg.Conn
}

func (r *sshRunner) Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error) {
	if r.conn == nil || r.conn.Client == nil {
		return sshpkg.ExecResult{}, errors.New("SSH 连接不可用")
	}
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	sess, err := r.conn.Client.NewSession()
	if err != nil {
		return sshpkg.ExecResult{}, errors.New(sshpkg.DescribeError(err))
	}
	defer sess.Close()
	const maxBytes = 16 << 20
	var outBuf, errBuf limitedBuf
	outBuf.max = maxBytes
	errBuf.max = maxBytes
	sess.Stdout = &outBuf
	sess.Stderr = &errBuf
	if len(stdin) > 0 {
		sess.Stdin = bytes.NewReader(stdin)
	} else {
		sess.Stdin = bytes.NewReader(nil)
	}
	done := make(chan error, 1)
	go func() { done <- sess.Run(command) }()
	select {
	case err := <-done:
		code := 0
		if err != nil {
			var ee *ssh.ExitError
			if errors.As(err, &ee) {
				code = ee.ExitStatus()
			} else {
				return sshpkg.ExecResult{Code: code, Stdout: outBuf.String(), Stderr: errBuf.String()}, err
			}
		}
		return sshpkg.ExecResult{Code: code, Stdout: outBuf.String(), Stderr: errBuf.String()}, nil
	case <-time.After(timeout):
		_ = sess.Close()
		return sshpkg.ExecResult{Stdout: outBuf.String(), Stderr: errBuf.String()}, errors.New("命令执行超时")
	}
}

type limitedBuf struct {
	bytes.Buffer
	max int
}

func (b *limitedBuf) Write(p []byte) (int, error) {
	if b.Len() < b.max {
		remain := b.max - b.Len()
		if len(p) > remain {
			_, _ = b.Buffer.Write(p[:remain])
		} else {
			_, _ = b.Buffer.Write(p)
		}
	}
	return len(p), nil
}

/* ------------------------------ timeouts / constants ------------------------------ */

const (
	timeoutQuick = 15 * time.Second
	timeoutStats = 30 * time.Second
	timeoutPull  = 300 * time.Second
	timeoutRun   = 300 * time.Second
	timeoutLogs  = 20 * time.Second
	maxLogLines  = 2000
)

// dockerPrefix returns the shell prefix that invokes docker: "sudo -n docker"
// for non-root users, or plain "docker" for root. If sudo is not available
// (or the user is in the docker group) the script falls back to plain docker.
// The resolution happens on the remote host inside dockerCmd, so the same
// prefix works across hosts:
//
//	if [ "$(id -u)" = "0" ]; then DOCKER="docker"; elif docker info >/dev/null 2>&1; then DOCKER="docker"; else DOCKER="sudo -n docker"; fi
//
// A helper shell function D() is emitted by dockerShellHeader().
const dockerShellHeader = `D() { if [ "$(id -u)" = "0" ]; then docker "$@"; elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then docker "$@"; else sudo -n docker "$@"; fi; }`

// DockerAvailable checks whether the docker CLI exists and returns true if
// `docker info` succeeds (engine reachable).
func (o *Ops) dockerShell() string { return dockerShellHeader }

// Ops bundles the runner used for docker operations. All exported methods are
// pure functions of the runner and validated inputs, so they are unit-testable.
type Ops struct {
	R Runner
}

func NewOps(r Runner) *Ops { return &Ops{R: r} }

// run executes a remote shell snippet with the docker helper header prefixed.
func (o *Ops) run(script string, timeout time.Duration) (sshpkg.ExecResult, error) {
	if o.R == nil {
		return sshpkg.ExecResult{}, errors.New("SSH 连接不可用")
	}
	cmd := dockerShellHeader + "\n" + script
	res, err := o.R.Run(cmd, nil, timeout)
	if err != nil {
		return res, errBadGateway("SSH 执行失败：" + sshpkg.DescribeError(err))
	}
	return res, nil
}

func decodeBase64(s string) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", nil
	}
	// Strip whitespace/newlines produced by `base64` line wrapping.
	var b strings.Builder
	for _, r := range s {
		if r == '\n' || r == '\r' || r == ' ' || r == '\t' {
			continue
		}
		b.WriteRune(r)
	}
	raw, err := base64.StdEncoding.DecodeString(b.String())
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

func combinedOutput(res sshpkg.ExecResult) string {
	s := strings.TrimSpace(strings.Join([]string{strings.TrimSpace(res.Stdout), strings.TrimSpace(res.Stderr)}, "\n"))
	return strings.TrimSpace(s)
}

/* ------------------------------ status ------------------------------ */

// DockerInfoJSON mirrors the subset of `docker info --format '{{json .}}'`.
type DockerInfoJSON struct {
	ServerVersion     string   `json:"ServerVersion"`
	OperatingSystem   string   `json:"OperatingSystem"`
	Architecture      string   `json:"Architecture"`
	NCPU              int      `json:"NCPU"`
	MemTotal          int64    `json:"MemTotal"`
	Driver            string   `json:"Driver"`
	DockerRootDir     string   `json:"DockerRootDir"`
	LoggingDriver     string   `json:"LoggingDriver"`
	KernelVersion     string   `json:"KernelVersion"`
	Containers        int      `json:"Containers"`
	ContainersRunning int      `json:"ContainersRunning"`
	ContainersPaused  int      `json:"ContainersPaused"`
	ContainersStopped int      `json:"ContainersStopped"`
	Images            int      `json:"Images"`
	SecurityOptions   []string `json:"SecurityOptions"`
}

// ParseDockerInfo parses `docker info --format '{{json .}}'` output.
func ParseDockerInfo(raw string) (*DockerInfoJSON, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, errors.New("docker info 输出为空")
	}
	var info DockerInfoJSON
	if err := json.Unmarshal([]byte(s), &info); err != nil {
		return nil, fmt.Errorf("解析 docker info 失败：%v", err)
	}
	return &info, nil
}

// IsRootlessInfo reports whether security options indicate rootless docker.
func IsRootlessInfo(info *DockerInfoJSON) bool {
	if info == nil {
		return false
	}
	for _, s := range info.SecurityOptions {
		if strings.Contains(strings.ToLower(s), "rootless") {
			return true
		}
	}
	return false
}

// GetStatus inspects docker availability on the target host using a single
// remote script. Never errors for "docker not installed"; returns Installed=false.
func (o *Ops) GetStatus(hostID string) (*StatusResponse, error) {
	script := `
if ! command -v docker >/dev/null 2>&1; then
  echo "NEBULA_INSTALLED=0"
  exit 0
fi
echo "NEBULA_INSTALLED=1"
VER="$(docker --version 2>/dev/null | sed -n 's/.*[Vv]ersion[[:space:]]*\([0-9][0-9A-Za-z.+-]*\).*/\1/p' | head -n1)"
echo "NEBULA_CLI_VERSION=${VER}"
D() { if [ "$(id -u)" = "0" ]; then docker "$@"; elif docker info >/dev/null 2>&1; then docker "$@"; else sudo -n docker "$@"; fi; }
if ! D info >/dev/null 2>&1; then
  ERR="$(D info 2>&1 | tail -n 3 | tr '\n' ' ')"
  echo "NEBULA_INFO=0"
  echo "NEBULA_ERROR=${ERR}"
  exit 0
fi
echo "NEBULA_INFO=1"
D info --format '{{json .}}' 2>/dev/null | base64 | tr -d '\n'
echo
echo "NEBULA_API_VERSION=$(D version --format '{{.Server.APIVersion}}' 2>/dev/null)"
echo "NEBULA_IMAGES=$(D images -q 2>/dev/null | sort -u | wc -l | tr -d ' ')"
echo "NEBULA_VOLUMES=$(D volume ls -q 2>/dev/null | wc -l | tr -d ' ')"
echo "NEBULA_NETWORKS=$(D network ls -q 2>/dev/null | wc -l | tr -d ' ')"
D ps -a --format '{{.State}}' 2>/dev/null | sort | uniq -c | while read -r cnt st; do echo "NEBULA_STATE_${st}=${cnt}"; done
`
	res, err := o.run(script, timeoutQuick)
	if err != nil {
		return nil, err
	}
	if res.Code == 97 || strings.Contains(res.Stderr, "NEBULA_NEED_SUDO") || strings.Contains(res.Stderr, "sudo: a password is required") {
		return nil, errBad("需要免密 sudo 权限（sudo -n）或 docker 组权限：无法执行 docker info")
	}
	markers := parseMarkers(res.Stdout)
	st := &StatusResponse{HostID: hostID}
	// Gather body lines (everything after the marker header line + base64 blob).
	lines := strings.Split(strings.ReplaceAll(res.Stdout, "\r\n", "\n"), "\n")
	base64Blob := ""
	seenInfo := false
	for _, ln := range lines {
		t := strings.TrimSpace(ln)
		if t == "" || strings.HasPrefix(t, "NEBULA_") {
			continue
		}
		if !seenInfo {
			// first non-marker line after NEBULA_INFO=1 is base64 blob
			base64Blob = t
			seenInfo = true
		}
	}
	if markers["NEBULA_INSTALLED"] != "1" {
		st.Installed = false
		st.Running = false
		st.Error = "未检测到 Docker（command -v docker 失败）"
		return st, nil
	}
	st.Installed = true
	st.Version = markers["NEBULA_CLI_VERSION"]
	st.Running = markers["NEBULA_INFO"] == "1"
	st.APIVersion = markers["NEBULA_API_VERSION"]
	if !st.Running {
		st.Error = strings.TrimSpace(markers["NEBULA_ERROR"])
		if st.Error == "" {
			st.Error = "Docker 守护进程未运行或当前用户无权限访问 docker.sock"
		}
		return st, nil
	}
	if base64Blob != "" {
		if raw, derr := decodeBase64(base64Blob); derr == nil {
			if info, perr := ParseDockerInfo(raw); perr == nil {
				st.Info = &DockerInfoSummary{
					ServerVersion:   info.ServerVersion,
					OperatingSystem: info.OperatingSystem,
					Architecture:    info.Architecture,
					CPUs:            info.NCPU,
					MemoryTotal:     info.MemTotal,
					Driver:          info.Driver,
					StorageDriver:   info.Driver,
					DataRoot:        info.DockerRootDir,
					LoggingDriver:   info.LoggingDriver,
					KernelVersion:   info.KernelVersion,
					Rootless:        IsRootlessInfo(info),
				}
				if info.ServerVersion != "" {
					st.Version = info.ServerVersion
				}
				st.Rootless = IsRootlessInfo(info)
				st.Containers = ContainerCounts{
					Total:   info.Containers,
					Running: info.ContainersRunning,
					Paused:  info.ContainersPaused,
					Stopped: info.ContainersStopped,
					Exited:  info.ContainersStopped,
				}
				st.Images = info.Images
			}
		}
	}
	if n, ok := atoiOK(markers["NEBULA_IMAGES"]); ok {
		st.Images = n
	}
	if n, ok := atoiOK(markers["NEBULA_VOLUMES"]); ok {
		st.Volumes = n
	}
	if n, ok := atoiOK(markers["NEBULA_NETWORKS"]); ok {
		st.Networks = n
	}
	// Refine state counts from `docker ps -a --format '{{.State}}'`.
	exited, created, dead, restarting, paused, running := 0, 0, 0, 0, 0, 0
	for k, v := range markers {
		if !strings.HasPrefix(k, "NEBULA_STATE_") {
			continue
		}
		state := strings.ToLower(strings.TrimPrefix(k, "NEBULA_STATE_"))
		n, _ := atoiOK(v)
		switch state {
		case "running":
			running = n
		case "exited":
			exited = n
		case "created":
			created = n
		case "dead":
			dead = n
		case "restarting":
			restarting = n
		case "paused":
			paused = n
		}
	}
	if running+exited+created+dead+restarting+paused > 0 || st.Containers.Total > 0 {
		st.Containers = ContainerCounts{
			Total:      running + exited + created + dead + restarting + paused,
			Running:    running,
			Paused:     paused,
			Stopped:    exited + created + dead,
			Exited:     exited,
			Created:    created,
			Dead:       dead,
			Restarting: restarting,
		}
	}
	return st, nil
}

func parseMarkers(out string) map[string]string {
	m := map[string]string{}
	for _, ln := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		t := strings.TrimSpace(ln)
		if !strings.HasPrefix(t, "NEBULA_") {
			continue
		}
		if idx := strings.Index(t, "="); idx > 0 {
			m[t[:idx]] = t[idx+1:]
		}
	}
	return m
}

func atoiOK(s string) (int, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, false
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return 0, false
	}
	return n, true
}

/* ------------------------------ inspect parsing ------------------------------ */

// InspectJSON mirrors the subset of `docker inspect` fields we consume.
type InspectJSON struct {
	ID              string                 `json:"Id"`
	Created         string                 `json:"Created"`
	Path            string                 `json:"Path"`
	Args            []string               `json:"Args"`
	Name            string                 `json:"Name"`
	RestartCount    int                    `json:"RestartCount"`
	Driver          string                 `json:"Driver"`
	Platform        string                 `json:"Platform"`
	Image           string                 `json:"Image"`
	State           InspectState           `json:"State"`
	Config          InspectConfig          `json:"Config"`
	HostConfig      InspectHostConfig      `json:"HostConfig"`
	NetworkSettings InspectNetworkSettings `json:"NetworkSettings"`
	Mounts          []InspectMount         `json:"Mounts"`
}

type InspectState struct {
	Status     string `json:"Status"`
	Running    bool   `json:"Running"`
	Paused     bool   `json:"Paused"`
	Restarting bool   `json:"Restarting"`
	OOMKilled  bool   `json:"OOMKilled"`
	Dead       bool   `json:"Dead"`
	Pid        int    `json:"Pid"`
	ExitCode   int    `json:"ExitCode"`
	Error      string `json:"Error"`
	StartedAt  string `json:"StartedAt"`
	FinishedAt string `json:"FinishedAt"`
}

type InspectHealth struct {
	Status string `json:"Status"`
}

type InspectConfig struct {
	Hostname     string            `json:"Hostname"`
	User         string            `json:"User"`
	ExposedPorts map[string]any    `json:"ExposedPorts"`
	Env          []string          `json:"Env"`
	Cmd          []string          `json:"Cmd"`
	Image        string            `json:"Image"`
	Volumes      map[string]any    `json:"Volumes"`
	WorkingDir   string            `json:"WorkingDir"`
	Entrypoint   []string          `json:"Entrypoint"`
	Labels       map[string]string `json:"Labels"`
	StopSignal   string            `json:"StopSignal"`
	Healthcheck  *InspectHealth    `json:"Healthcheck,omitempty"`
	Image2       string            `json:"-"`
}

type InspectPortBinding struct {
	HostIP   string `json:"HostIp"`
	HostPort string `json:"HostPort"`
}

type InspectRestartPolicy struct {
	Name              string `json:"Name"`
	MaximumRetryCount int    `json:"MaximumRetryCount"`
}

type InspectHostConfig struct {
	Binds          []string                        `json:"Binds"`
	NetworkMode    string                          `json:"NetworkMode"`
	PortBindings   map[string][]InspectPortBinding `json:"PortBindings"`
	RestartPolicy  InspectRestartPolicy            `json:"RestartPolicy"`
	AutoRemove     bool                            `json:"AutoRemove"`
	Privileged     bool                            `json:"Privileged"`
	ReadonlyRootfs bool                            `json:"ReadonlyRootfs"`
	Memory         int64                           `json:"Memory"`
	NanoCpus       int64                           `json:"NanoCpus"`
	PidMode        string                          `json:"PidMode"`
	Runtime        string                          `json:"Runtime"`
}

type InspectNetEndpoint struct {
	NetworkID   string `json:"NetworkID"`
	Gateway     string `json:"Gateway"`
	IPAddress   string `json:"IPAddress"`
	IPPrefixLen int    `json:"IPPrefixLen"`
	MacAddress  string `json:"MacAddress"`
	IPv6Gateway string `json:"IPv6Gateway"`
}

type InspectNetworkSettings struct {
	Ports     map[string][]InspectPortBinding `json:"Ports"`
	Networks  map[string]InspectNetEndpoint   `json:"Networks"`
	Gateway   string                          `json:"Gateway"`
	IPAddress string                          `json:"IPAddress"`
}

type InspectMount struct {
	Type        string `json:"Type"`
	Name        string `json:"Name"`
	Source      string `json:"Source"`
	Destination string `json:"Destination"`
	Driver      string `json:"Driver"`
	Mode        string `json:"Mode"`
	RW          bool   `json:"RW"`
	Propagation string `json:"Propagation"`
}

// ParseInspect parses the JSON array output of `docker inspect <ids>` into
// raw InspectJSON structs.
func ParseInspect(raw string) ([]InspectJSON, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, nil
	}
	var out []InspectJSON
	if err := json.Unmarshal([]byte(s), &out); err != nil {
		return nil, fmt.Errorf("解析 docker inspect 输出失败：%v", err)
	}
	return out, nil
}

// ParseContainerPortKey splits "5432/tcp" into ("5432", "tcp").
func ParseContainerPortKey(key string) (port, proto string) {
	k := strings.TrimSpace(key)
	if idx := strings.LastIndex(k, "/"); idx >= 0 {
		return k[:idx], k[idx+1:]
	}
	return k, "tcp"
}

// BuildContainerInfo converts an InspectJSON into the API ContainerInfo.
func BuildContainerInfo(in InspectJSON) ContainerInfo {
	name := strings.TrimPrefix(in.Name, "/")
	state := strings.ToLower(strings.TrimSpace(in.State.Status))
	if state == "" {
		if in.State.Paused {
			state = "paused"
		} else if in.State.Running {
			state = "running"
		} else if in.State.Restarting {
			state = "restarting"
		} else if in.State.Dead {
			state = "dead"
		} else {
			state = "exited"
		}
	}
	if state == "exited" && in.State.Running {
		state = "running"
	}
	image := in.Config.Image
	if image == "" {
		image = in.Image
	}
	cmdParts := append([]string{}, in.Path)
	cmdParts = append(cmdParts, in.Args...)
	if in.Path == "" && len(in.Config.Cmd) > 0 {
		cmdParts = append([]string{}, in.Config.Entrypoint...)
		cmdParts = append(cmdParts, in.Config.Cmd...)
	}
	command := strings.TrimSpace(strings.Join(cmdParts, " "))
	createdAt := normalizeTime(in.Created)

	ports := []PortInfo{}
	seen := map[string]bool{}
	addBinding := func(containerPort, proto, hostIP, hostPort string) {
		if hostPort == "" {
			return
		}
		k := hostIP + "|" + hostPort + "|" + containerPort + "|" + proto
		if seen[k] {
			return
		}
		seen[k] = true
		ports = append(ports, PortInfo{HostIP: hostIP, HostPort: hostPort, ContainerPort: containerPort, Protocol: proto})
	}
	// Primary source: NetworkSettings.Ports (actual bindings); fallback HostConfig.PortBindings.
	if len(in.NetworkSettings.Ports) > 0 {
		keys := make([]string, 0, len(in.NetworkSettings.Ports))
		for k := range in.NetworkSettings.Ports {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			cp, proto := ParseContainerPortKey(k)
			for _, b := range in.NetworkSettings.Ports[k] {
				addBinding(cp, proto, b.HostIP, b.HostPort)
			}
		}
	}
	if len(ports) == 0 && len(in.HostConfig.PortBindings) > 0 {
		keys := make([]string, 0, len(in.HostConfig.PortBindings))
		for k := range in.HostConfig.PortBindings {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			cp, proto := ParseContainerPortKey(k)
			for _, b := range in.HostConfig.PortBindings[k] {
				addBinding(cp, proto, b.HostIP, b.HostPort)
			}
		}
	}
	sort.SliceStable(ports, func(i, j int) bool {
		if ports[i].HostPort != ports[j].HostPort {
			return ports[i].HostPort < ports[j].HostPort
		}
		return ports[i].ContainerPort < ports[j].ContainerPort
	})

	networks := []NetworkAttachment{}
	if len(in.NetworkSettings.Networks) > 0 {
		names := make([]string, 0, len(in.NetworkSettings.Networks))
		for n := range in.NetworkSettings.Networks {
			names = append(names, n)
		}
		sort.Strings(names)
		for _, n := range names {
			ep := in.NetworkSettings.Networks[n]
			networks = append(networks, NetworkAttachment{
				Name: n, IP: ep.IPAddress, Gateway: ep.Gateway, NetworkID: ep.NetworkID,
			})
		}
	} else if in.HostConfig.NetworkMode != "" {
		networks = append(networks, NetworkAttachment{Name: in.HostConfig.NetworkMode})
	}

	labels := map[string]string{}
	for k, v := range in.Config.Labels {
		labels[k] = v
	}

	rp := strings.TrimSpace(in.HostConfig.RestartPolicy.Name)
	if rp == "" {
		rp = "no"
	}
	if rp == "on-failure" && in.HostConfig.RestartPolicy.MaximumRetryCount > 0 {
		rp = fmt.Sprintf("on-failure:%d", in.HostConfig.RestartPolicy.MaximumRetryCount)
	}

	mounts := make([]MountInfo, 0, len(in.Mounts))
	for _, m := range in.Mounts {
		mounts = append(mounts, MountInfo{
			Type: m.Type, Source: m.Source, Destination: m.Destination, RW: m.RW, Name: m.Name,
		})
	}

	return ContainerInfo{
		ID:            in.ID,
		ShortID:       shortID(in.ID),
		Name:          name,
		Image:         image,
		ImageID:       in.Image,
		Command:       command,
		CreatedAt:     createdAt,
		State:         state,
		StatusText:    statusText(in),
		Ports:         ports,
		Networks:      networks,
		Labels:        labels,
		RestartPolicy: rp,
		Mounts:        mounts,
		ExitCode:      in.State.ExitCode,
		Error:         in.State.Error,
		Pid:           in.State.Pid,
	}
}

func statusText(in InspectJSON) string {
	state := strings.ToLower(in.State.Status)
	created := parseDockerTime(in.Created)
	switch state {
	case "running":
		if in.State.Paused {
			return "Paused"
		}
		if t := parseDockerTime(in.State.StartedAt); !t.IsZero() {
			return "Up " + humanDuration(time.Since(t))
		}
		return "Up"
	case "paused":
		return "Paused"
	case "restarting":
		return "Restarting"
	case "exited":
		if !created.IsZero() {
			fin := parseDockerTime(in.State.FinishedAt)
			if !fin.IsZero() && fin.After(created) {
				return fmt.Sprintf("Exited (%d) %s ago", in.State.ExitCode, humanDuration(time.Since(fin)))
			}
		}
		return fmt.Sprintf("Exited (%d)", in.State.ExitCode)
	case "created":
		return "Created"
	case "dead":
		return "Dead"
	case "removing":
		return "Removing"
	}
	return state
}

// humanDuration formats a duration like docker's "2 hours", "5 minutes", "3 days".
func humanDuration(d time.Duration) string {
	if d < 0 {
		d = 0
	}
	sec := int64(d.Seconds())
	if sec < 1 {
		return "Less than a second"
	}
	if sec == 1 {
		return "1 second"
	}
	if sec < 60 {
		return fmt.Sprintf("%d seconds", sec)
	}
	min := sec / 60
	if min < 60 {
		if min == 1 {
			return "1 minute"
		}
		return fmt.Sprintf("%d minutes", min)
	}
	hr := min / 60
	if hr < 24 {
		if hr == 1 {
			return "1 hour"
		}
		return fmt.Sprintf("%d hours", hr)
	}
	days := hr / 24
	if days == 1 {
		return "1 day"
	}
	return fmt.Sprintf("%d days", days)
}

var dockerTimeLayouts = []string{
	time.RFC3339Nano,
	time.RFC3339,
	"2006-01-02T15:04:05.999999999Z07:00",
	"2006-01-02 15:04:05.999999999 -0700 MST",
	"2006-01-02 15:04:05 -0700 MST",
	"2006-01-02 15:04:05 -0700",
	"2006-01-02 15:04:05",
	dockerCliTimeLayout,
}

const dockerCliTimeLayout = "2006-01-02 15:04:05 -0700 MST"

func parseDockerTime(s string) time.Time {
	s = strings.TrimSpace(s)
	if s == "" || strings.HasPrefix(s, "0001-01-01") {
		return time.Time{}
	}
	for _, layout := range dockerTimeLayouts {
		if t, err := time.Parse(layout, s); err == nil {
			return t
		}
	}
	// Try trimming monotonic suffix / fractional seconds with timezone offset forms.
	for _, layout := range []string{"2006-01-02 15:04:05.999999999 -0700 MST", "2006-01-02 15:04:05 -0700 MST"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t
		}
	}
	return time.Time{}
}

// normalizeTime converts a docker timestamp string to RFC3339 (UTC) when parseable.
func normalizeTime(s string) string {
	t := parseDockerTime(s)
	if t.IsZero() {
		return strings.TrimSpace(s)
	}
	return t.UTC().Format(time.RFC3339)
}

func shortID(id string) string {
	s := strings.TrimPrefix(id, "sha256:")
	if len(s) > 12 {
		return s[:12]
	}
	return s
}

/* ------------------------------ containers ------------------------------ */

// ListContainers returns all containers (including stopped) via a single
// `docker inspect` over `docker ps -aq` ids.
func (o *Ops) ListContainers() ([]ContainerInfo, error) {
	script := `
set -o pipefail 2>/dev/null || true
IDS="$(D ps -aq 2>/dev/null | tr '\n' ' ')"
if [ -z "$(echo "$IDS" | tr -d ' ')" ]; then
  echo "[]"
  exit 0
fi
D inspect $IDS 2>&1
`
	res, err := o.run(script, timeoutQuick)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 {
		out := combinedOutput(res)
		if isDockerUnavailable(out) {
			return nil, dockerUnavailableErr(out)
		}
		return nil, errBadDetails("获取容器列表失败", out)
	}
	raw := strings.TrimSpace(res.Stdout)
	if raw == "" {
		raw = "[]"
	}
	items, err := ParseInspect(raw)
	if err != nil {
		return nil, errBadDetails("解析容器信息失败", raw)
	}
	out := make([]ContainerInfo, 0, len(items))
	for _, it := range items {
		out = append(out, BuildContainerInfo(it))
	}
	sort.SliceStable(out, func(i, j int) bool {
		// running first, then by name
		ri := out[i].State == "running"
		rj := out[j].State == "running"
		if ri != rj {
			return ri
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}

// InspectContainer runs `docker inspect` for a single container.
func (o *Ops) InspectContainer(id string) (InspectJSON, error) {
	script := "D inspect " + ShellQuote(id) + " 2>&1"
	res, err := o.run(script, timeoutQuick)
	if err != nil {
		return InspectJSON{}, err
	}
	out := combinedOutput(res)
	if res.Code != 0 {
		if isNoSuchContainer(out) {
			return InspectJSON{}, errNotFound("容器不存在：" + id)
		}
		if isDockerUnavailable(out) {
			return InspectJSON{}, dockerUnavailableErr(out)
		}
		return InspectJSON{}, mapDockerError("获取容器详情失败", out)
	}
	items, perr := ParseInspect(res.Stdout)
	if perr != nil || len(items) == 0 {
		return InspectJSON{}, errBadDetails("解析容器详情失败", out)
	}
	return items[0], nil
}

// GetContainerDetail returns container info, a redacted simplified inspect
// and (best-effort) stats.
func (o *Ops) GetContainerDetail(id string) (map[string]any, error) {
	raw, err := o.InspectContainer(id)
	if err != nil {
		return nil, err
	}
	info := BuildContainerInfo(raw)
	statsMap, _ := o.GetStats()
	if st, ok := statsMap[info.ID]; ok {
		applyStats(&info, st)
	}
	// Redacted simplified inspect.
	slim := map[string]any{
		"Id":      raw.ID,
		"Name":    raw.Name,
		"Image":   raw.Image,
		"Created": raw.Created,
		"Path":    raw.Path,
		"Args":    raw.Args,
		"State":   raw.State,
		"Config": map[string]any{
			"Hostname":     raw.Config.Hostname,
			"User":         raw.Config.User,
			"Env":          RedactEnvList(raw.Config.Env),
			"EnvRedacted":  true,
			"Cmd":          raw.Config.Cmd,
			"Entrypoint":   raw.Config.Entrypoint,
			"Image":        raw.Config.Image,
			"WorkingDir":   raw.Config.WorkingDir,
			"ExposedPorts": raw.Config.ExposedPorts,
			"Labels":       raw.Config.Labels,
			"StopSignal":   raw.Config.StopSignal,
		},
		"HostConfig":      raw.HostConfig,
		"NetworkSettings": raw.NetworkSettings,
		"Mounts":          raw.Mounts,
	}
	// Redact PortBindings is not needed (host ports are not secret).
	// Ensure any env inside HostConfig (unlikely) is absent.
	return map[string]any{"container": info, "inspect": slim}, nil
}

/* ------------------------------ stats ------------------------------ */

// ParseByteSize parses docker human byte strings ("12.3MiB", "1.2kB", "0B", "1.95GB").
func ParseByteSize(raw string) (uint64, error) {
	s := strings.TrimSpace(raw)
	if s == "" || s == "--" || s == "N/A" {
		return 0, fmt.Errorf("空字节大小")
	}
	// Split numeric prefix from unit.
	i := 0
	for i < len(s) && ((s[i] >= '0' && s[i] <= '9') || s[i] == '.') {
		i++
	}
	if i == 0 {
		return 0, fmt.Errorf("无效字节大小：%s", raw)
	}
	num, err := strconv.ParseFloat(s[:i], 64)
	if err != nil {
		return 0, fmt.Errorf("无效字节大小：%s", raw)
	}
	unit := strings.ToLower(strings.TrimSpace(s[i:]))
	var mult float64
	switch unit {
	case "", "b":
		mult = 1
	case "k", "kb":
		mult = 1e3
	case "ki", "kib":
		mult = 1024
	case "m", "mb":
		mult = 1e6
	case "mi", "mib":
		mult = 1024 * 1024
	case "g", "gb":
		mult = 1e9
	case "gi", "gib":
		mult = 1024 * 1024 * 1024
	case "t", "tb":
		mult = 1e12
	case "ti", "tib":
		mult = 1024 * 1024 * 1024 * 1024
	case "p", "pb":
		mult = 1e15
	case "pi", "pib":
		mult = 1024 * 1024 * 1024 * 1024 * 1024
	default:
		return 0, fmt.Errorf("未知字节单位：%s", raw)
	}
	v := num * mult
	if v < 0 {
		return 0, fmt.Errorf("无效字节大小：%s", raw)
	}
	return uint64(math.Round(v)), nil
}

// ParsePercent parses "3.57%" → 3.57.
func ParsePercent(raw string) (float64, error) {
	s := strings.TrimSpace(raw)
	s = strings.TrimSuffix(s, "%")
	s = strings.TrimSpace(s)
	if s == "" || s == "--" {
		return 0, fmt.Errorf("空百分比")
	}
	v, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return 0, fmt.Errorf("无效百分比：%s", raw)
	}
	return v, nil
}

// ParsePairIO parses "1.2kB / 3.4kB" into two byte sizes.
func ParsePairIO(raw string) (uint64, uint64, error) {
	parts := strings.Split(raw, "/")
	if len(parts) != 2 {
		return 0, 0, fmt.Errorf("无效 IO 格式：%s", raw)
	}
	a, err := ParseByteSize(parts[0])
	if err != nil {
		return 0, 0, err
	}
	b, err := ParseByteSize(parts[1])
	if err != nil {
		return 0, 0, err
	}
	return a, b, nil
}

// ParseMemUsage parses "12.3MiB / 256MiB" → usage, limit.
func ParseMemUsage(raw string) (uint64, uint64, error) { return ParsePairIO(raw) }

// ParseStatsLine parses one JSON line from `docker stats --no-stream --format '{{json .}}'`.
func ParseStatsLine(line string) (*ContainerStats, error) {
	var obj struct {
		BlockIO   string `json:"BlockIO"`
		CPUPerc   string `json:"CPUPerc"`
		Container string `json:"Container"`
		ID        string `json:"ID"`
		MemPerc   string `json:"MemPerc"`
		MemUsage  string `json:"MemUsage"`
		Name      string `json:"Name"`
		NetIO     string `json:"NetIO"`
		PIDs      string `json:"PIDs"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(line)), &obj); err != nil {
		return nil, fmt.Errorf("解析 stats 行失败：%v", err)
	}
	st := &ContainerStats{
		ID:            obj.Container,
		Name:          obj.Name,
		CPUPercentRaw: strings.TrimSpace(obj.CPUPerc),
		MemUsageRaw:   strings.TrimSpace(obj.MemUsage),
		NetIORaw:      strings.TrimSpace(obj.NetIO),
		BlockIORaw:    strings.TrimSpace(obj.BlockIO),
	}
	if v, err := ParsePercent(obj.CPUPerc); err == nil {
		st.CPUPercent = v
	}
	if u, l, err := ParseMemUsage(obj.MemUsage); err == nil {
		st.MemoryUsage = u
		st.MemoryLimit = l
	}
	if v, err := ParsePercent(obj.MemPerc); err == nil {
		st.MemoryPercent = v
	}
	if rx, tx, err := ParsePairIO(obj.NetIO); err == nil {
		st.NetRx = rx
		st.NetTx = tx
	}
	if rd, wr, err := ParsePairIO(obj.BlockIO); err == nil {
		st.BlockRead = rd
		st.BlockWrite = wr
	}
	if n, err := strconv.Atoi(strings.TrimSpace(obj.PIDs)); err == nil {
		st.PIDs = n
	}
	if obj.ID != "" && st.ID == "" {
		st.ID = obj.ID
	}
	return st, nil
}

// ParseStats parses the full multi-line `docker stats --no-stream --format '{{json .}}'` output.
func ParseStats(raw string) ([]ContainerStats, error) {
	out := []ContainerStats{}
	for _, ln := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		t := strings.TrimSpace(ln)
		if t == "" {
			continue
		}
		if !strings.HasPrefix(t, "{") {
			continue
		}
		st, err := ParseStatsLine(t)
		if err != nil {
			continue
		}
		out = append(out, *st)
	}
	return out, nil
}

// GetStats returns a map keyed by full container ID and also allows lookup by
// 12-char prefix through the returned slice.
func (o *Ops) GetStats() (map[string]ContainerStats, error) {
	return o.GetStatsList()
}

// GetStatsList runs `docker stats --no-stream --format '{{json .}}'`.
func (o *Ops) GetStatsList() (map[string]ContainerStats, error) {
	script := "D stats --no-stream --format '{{json .}}' 2>&1"
	res, err := o.run(script, timeoutStats)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 {
		out := combinedOutput(res)
		if isDockerUnavailable(out) {
			return nil, dockerUnavailableErr(out)
		}
		// Container list may be empty → docker stats returns nothing/0.
		if strings.TrimSpace(res.Stdout) == "" {
			return map[string]ContainerStats{}, nil
		}
		return nil, errBadDetails("获取容器资源统计失败", out)
	}
	list, _ := ParseStats(res.Stdout)
	m := make(map[string]ContainerStats, len(list))
	for _, st := range list {
		m[st.ID] = st
	}
	return m, nil
}

// StatsResponse builds the /stats response keyed by full container IDs.
func (o *Ops) StatsResponse() (map[string]any, error) {
	list, err := o.GetStatsList()
	if err != nil {
		return nil, err
	}
	// docker stats "Container" field is the full ID; match with inspect IDs when possible.
	raw, _ := o.R.Run(dockerShellHeader+"\nD ps -aq --no-trunc 2>/dev/null", nil, timeoutQuick)
	fullIDs := strings.Fields(raw.Stdout)
	if len(fullIDs) > 0 {
		mapped := map[string]ContainerStats{}
		for _, fid := range fullIDs {
			if st, ok := list[fid]; ok {
				mapped[fid] = st
				continue
			}
			found := false
			for k, st := range list {
				if strings.HasPrefix(fid, k) || strings.HasPrefix(k, fid) {
					mapped[fid] = st
					found = true
					break
				}
				if st.Name != "" {
					// fall through — handled below
				}
			}
			if !found {
				_ = fid
			}
		}
		// Fallback: match by 12-char short ID against `docker ps` output.
		psRaw, _ := o.R.Run(dockerShellHeader+"\nD ps -a --no-trunc --format '{{.ID}} {{.Names}}' 2>/dev/null", nil, timeoutQuick)
		idByName := map[string]string{}
		for _, ln := range strings.Split(psRaw.Stdout, "\n") {
			fs := strings.Fields(ln)
			if len(fs) == 2 {
				idByName[fs[1]] = fs[0]
			}
		}
		for k, st := range list {
			if _, ok := mapped[k]; ok {
				continue
			}
			if st.Name != "" {
				if fid, ok := idByName[st.Name]; ok {
					mapped[fid] = st
					continue
				}
			}
			for _, fid := range fullIDs {
				if len(k) > 0 && strings.HasPrefix(fid, k) {
					mapped[fid] = st
					break
				}
			}
		}
		list = mapped
	}
	stats := make([]ContainerStats, 0, len(list))
	for _, st := range list {
		stats = append(stats, st)
	}
	sort.SliceStable(stats, func(i, j int) bool { return stats[i].Name < stats[j].Name })
	return map[string]any{"stats": stats}, nil
}

func applyStats(info *ContainerInfo, st ContainerStats) {
	cpu := st.CPUPercent
	mem := st.MemoryUsage
	lim := st.MemoryLimit
	mp := st.MemoryPercent
	rx, tx := st.NetRx, st.NetTx
	rd, wr := st.BlockRead, st.BlockWrite
	pids := st.PIDs
	info.CPUPercent = &cpu
	info.MemoryUsage = &mem
	info.MemoryLimit = &lim
	info.MemoryPercent = &mp
	info.NetRx = &rx
	info.NetTx = &tx
	info.BlockRead = &rd
	info.BlockWrite = &wr
	info.PIDs = &pids
}

// AttachStats merges /stats data into a container list by full ID or name.
func AttachStats(list []ContainerInfo, stats []ContainerStats) {
	byID := map[string]ContainerStats{}
	byName := map[string]ContainerStats{}
	byShort := map[string]ContainerStats{}
	for _, st := range stats {
		byID[st.ID] = st
		if len(st.ID) >= 12 {
			byShort[st.ID[:12]] = st
		}
		if st.Name != "" {
			byName[st.Name] = st
		}
	}
	for i := range list {
		st, ok := byID[list[i].ID]
		if !ok {
			st, ok = byName[list[i].Name]
		}
		if !ok {
			st, ok = byShort[list[i].ShortID]
		}
		if ok {
			applyStats(&list[i], st)
		}
	}
}

/* ------------------------------ container actions ------------------------------ */

var validActions = map[string]bool{
	"start": true, "stop": true, "restart": true, "pause": true, "unpause": true, "kill": true, "remove": true,
}

// ContainerAction performs start/stop/restart/pause/unpause/kill on a container.
func (o *Ops) ContainerAction(id, action string, timeoutSec int) (map[string]any, error) {
	act := strings.ToLower(strings.TrimSpace(action))
	if !validActions[act] || act == "remove" {
		return nil, errBad("不支持的操作：" + action + "（支持 start/stop/restart/pause/unpause/kill）")
	}
	cleanID, err := ValidateContainerID(id)
	if err != nil {
		return nil, errBad(err.Error())
	}
	if timeoutSec < 0 || timeoutSec > 600 {
		return nil, errBad("timeoutSec 必须在 0-600 之间")
	}
	timeoutArg := ""
	if (act == "stop" || act == "restart" || act == "kill") && timeoutSec > 0 {
		if act == "kill" {
			timeoutArg = " -s KILL"
		} else {
			timeoutArg = " --time " + strconv.Itoa(timeoutSec)
		}
	}
	script := "D " + act + timeoutArg + " " + ShellQuote(cleanID) + " 2>&1"
	res, err := o.run(script, 45*time.Second)
	if err != nil {
		return nil, err
	}
	out := combinedOutput(res)
	if res.Code != 0 {
		if isNoSuchContainer(out) {
			return nil, &OpError{Status: 404, Msg: "容器不存在：" + cleanID, Details: out}
		}
		if isDockerUnavailable(out) {
			return nil, dockerUnavailableErr(out)
		}
		return nil, mapContainerActionError(act, out)
	}
	// Re-fetch container info (best-effort).
	var cinfo *ContainerInfo
	if raw, ierr := o.InspectContainer(cleanID); ierr == nil {
		ci := BuildContainerInfo(raw)
		cinfo = &ci
	}
	resp := map[string]any{"ok": true, "output": out}
	if cinfo != nil {
		resp["container"] = cinfo
	}
	return resp, nil
}

// RemoveContainer runs `docker rm [-f] [-v] <id>`.
func (o *Ops) RemoveContainer(id string, force, removeVolumes bool) (map[string]any, error) {
	cleanID, err := ValidateContainerID(id)
	if err != nil {
		return nil, errBad(err.Error())
	}
	// Check current state first so a running container without force yields a
	// friendly Chinese message (and is never force-removed implicitly).
	if raw, ierr := o.InspectContainer(cleanID); ierr == nil {
		if (raw.State.Running || raw.State.Paused) && !force {
			return nil, &OpError{Status: 400, Msg: "容器正在运行，请先停止或使用强制删除（force）"}
		}
	}
	args := "D rm"
	if force {
		args += " -f"
	}
	if removeVolumes {
		args += " -v"
	}
	args += " " + ShellQuote(cleanID) + " 2>&1"
	res, err := o.run(args, 45*time.Second)
	if err != nil {
		return nil, err
	}
	out := combinedOutput(res)
	if res.Code != 0 {
		if isNoSuchContainer(out) {
			return nil, &OpError{Status: 404, Msg: "容器不存在：" + cleanID, Details: out}
		}
		if isDockerUnavailable(out) {
			return nil, dockerUnavailableErr(out)
		}
		low := strings.ToLower(out)
		if strings.Contains(low, "is running") || strings.Contains(low, "container is running") {
			return nil, &OpError{Status: 400, Msg: "容器正在运行，请先停止或使用强制删除（force）", Details: out}
		}
		return nil, mapDockerError("删除容器失败", out)
	}
	return map[string]any{"ok": true, "deleted": cleanID, "output": out}, nil
}

/* ------------------------------ build run args ------------------------------ */

// BuildRunArgs validates a RunRequest and returns the `docker run` argv (without
// the "docker" binary prefix) plus the parsed normalized request. Every
// element is passed individually to ShellQuote by BuildRunCommand.
func BuildRunArgs(req RunRequest) ([]string, error) {
	image, err := ValidateImageRef(req.Image)
	if err != nil {
		return nil, errBad(err.Error())
	}
	args := []string{"run", "-d"}
	name := ""
	if strings.TrimSpace(req.Name) != "" {
		name, err = ValidateContainerName(req.Name)
		if err != nil {
			return nil, errBad(err.Error())
		}
		args = append(args, "--name", name)
	}
	// Restart policy
	rp := strings.TrimSpace(req.RestartPolicy)
	if rp == "" {
		rp = "no"
	}
	switch rp {
	case "no", "always", "unless-stopped":
		if rp != "no" {
			args = append(args, "--restart", rp)
		}
	case "on-failure":
		args = append(args, "--restart", "on-failure")
	default:
		if strings.HasPrefix(rp, "on-failure:") {
			rest := strings.TrimPrefix(rp, "on-failure:")
			n, perr := strconv.Atoi(rest)
			if perr != nil || n < 1 || n > 100 {
				return nil, errBad("重启策略不合法：" + rp)
			}
			args = append(args, "--restart", rp)
		} else {
			return nil, errBad("不支持的重启策略：" + rp + "（支持 no/always/unless-stopped/on-failure）")
		}
	}
	// Network
	if strings.TrimSpace(req.Network) != "" {
		net, nerr := ValidateResourceName("网络", req.Network)
		if nerr != nil {
			return nil, errBad(nerr.Error())
		}
		args = append(args, "--network", net)
	}
	// Ports
	if len(req.Ports) > 64 {
		return nil, errBad("端口映射过多（最多 64 个）")
	}
	usedHost := map[string]string{}
	for _, p := range req.Ports {
		hp, perr := ValidatePortNumber(p.HostPort)
		if perr != nil {
			return nil, errBad(perr.Error())
		}
		cp, perr := ValidatePortNumber(p.ContainerPort)
		if perr != nil {
			return nil, errBad("容器端口不合法：" + perr.Error())
		}
		proto := strings.ToLower(strings.TrimSpace(p.Protocol))
		if proto == "" {
			proto = "tcp"
		}
		if proto != "tcp" && proto != "udp" {
			return nil, errBad("端口协议仅支持 tcp 或 udp")
		}
		hostIP := strings.TrimSpace(p.HostIP)
		if hostIP != "" {
			if !regexp.MustCompile(`^[0-9a-fA-F:.]+$`).MatchString(hostIP) || strings.Contains(hostIP, "..") {
				return nil, errBad("宿主监听地址不合法：" + hostIP)
			}
		}
		key := hostIP + ":" + hp + "/" + proto
		if prev, dup := usedHost[key]; dup {
			return nil, errBad(fmt.Sprintf("端口映射冲突：宿主端口 %s/%s 已被映射到 %s（重复映射）", hp, proto, prev))
		}
		usedHost[key] = cp
		spec := ""
		if hostIP != "" {
			spec = hostIP + ":" + hp + ":" + cp + "/" + proto
		} else {
			spec = hp + ":" + cp + "/" + proto
		}
		args = append(args, "-p", spec)
	}
	// Env
	if len(req.Env) > 200 {
		return nil, errBad("环境变量过多（最多 200 个）")
	}
	seenEnv := map[string]bool{}
	for _, e := range req.Env {
		k := strings.TrimSpace(e.Key)
		if k == "" && strings.TrimSpace(e.Value) == "" {
			continue
		}
		if err := ValidateEnvPair(k, e.Value); err != nil {
			return nil, errBad(err.Error())
		}
		if seenEnv[k] {
			return nil, errBad("环境变量重复：" + k)
		}
		seenEnv[k] = true
		args = append(args, "-e", k+"="+e.Value)
	}
	// Volumes
	if len(req.Volumes) > 64 {
		return nil, errBad("卷挂载过多（最多 64 个）")
	}
	for _, v := range req.Volumes {
		hp, verr := ValidateHostPath(v.HostPath)
		if verr != nil {
			return nil, errBad(verr.Error())
		}
		cp, verr := ValidateContainerPath(v.ContainerPath)
		if verr != nil {
			return nil, errBad(verr.Error())
		}
		spec := hp + ":" + cp
		if v.ReadOnly {
			spec += ":ro"
		}
		args = append(args, "-v", spec)
	}
	// Labels
	if len(req.Labels) > 64 {
		return nil, errBad("标签过多（最多 64 个）")
	}
	labelKeys := make([]string, 0, len(req.Labels))
	for k := range req.Labels {
		labelKeys = append(labelKeys, k)
	}
	sort.Strings(labelKeys)
	for _, k := range labelKeys {
		if !labelKeyRe.MatchString(k) {
			return nil, errBad("标签键不合法：" + k)
		}
		val := req.Labels[k]
		if strings.ContainsAny(val, "\x00\r\n") {
			return nil, errBad("标签值不能包含 NUL 或换行符：" + k)
		}
		args = append(args, "--label", k+"="+val)
	}
	args = append(args, image)
	cmd, cerr := ParseCommand(req.CommandRaw)
	if cerr != nil {
		return nil, errBad(cerr.Error())
	}
	args = append(args, cmd...)
	return args, nil
}

// BuildRunCommand builds the shell command string for `docker run` with every
// argv element single-quoted via ShellQuote. The remote helper `D` resolves
// sudo/docker automatically.
func BuildRunCommand(req RunRequest) (string, []string, error) {
	args, err := BuildRunArgs(req)
	if err != nil {
		return "", nil, err
	}
	quoted := make([]string, 0, len(args)+1)
	quoted = append(quoted, "D")
	for _, a := range args {
		quoted = append(quoted, ShellQuote(a))
	}
	return strings.Join(quoted, " ") + " 2>&1", args, nil
}

/* ------------------------------ run container ------------------------------ */

// RunContainer validates and executes `docker run -d ...`. If autoPull is true
// (default), a missing local image is pulled first; if false, a missing image
// returns a clear error. Returns {ok, containerId, container, pullLog?}.
func (o *Ops) RunContainer(req RunRequest) (map[string]any, error) {
	image, err := ValidateImageRef(req.Image)
	if err != nil {
		return nil, errBad(err.Error())
	}
	// Build args validates everything (name/ports/env/volumes/command/etc.)
	cmdStr, _, err := BuildRunCommand(req)
	if err != nil {
		return nil, err
	}
	name := strings.TrimSpace(req.Name)
	if name != "" {
		// Must not already exist → 409.
		if exists, eerr := o.containerNameExists(name); eerr == nil && exists {
			return nil, errConflict("容器名称已存在：" + name + "，请更换名称或先删除同名容器")
		}
	}
	pullLog := ""
	// Check whether image exists locally; pull when missing and allowed.
	chk, cerr := o.run("D image inspect "+ShellQuote(image)+" >/dev/null 2>&1 && echo NEBULA_IMG=1 || echo NEBULA_IMG=0", timeoutQuick)
	if cerr != nil {
		return nil, cerr
	}
	if strings.TrimSpace(chk.Stdout) != "NEBULA_IMG=1" {
		autoPull := true
		if req.AutoPull != nil {
			autoPull = *req.AutoPull
		}
		if !autoPull {
			return nil, errBad("本地不存在镜像 " + image + "；请开启自动拉取（autoPull）或先手动拉取该镜像")
		}
		pullRes, perr := o.PullImage(image)
		if perr != nil {
			return nil, perr
		}
		if s, ok := pullRes["output"].(string); ok {
			pullLog = s
		}
	}
	res, rerr := o.run(cmdStr, timeoutRun)
	if rerr != nil {
		return nil, rerr
	}
	out := combinedOutput(res)
	if res.Code != 0 {
		return nil, mapRunError(out)
	}
	cid := strings.TrimSpace(res.Stdout)
	if idx := strings.IndexAny(cid, "\r\n"); idx >= 0 {
		cid = strings.TrimSpace(cid[:idx])
	}
	resp := map[string]any{"ok": true, "containerId": cid, "output": out}
	if pullLog != "" {
		resp["pullLog"] = pullLog
	}
	if raw, ierr := o.InspectContainer(cid); ierr == nil {
		resp["container"] = BuildContainerInfo(raw)
	} else if name != "" {
		if raw2, ierr2 := o.InspectContainer(name); ierr2 == nil {
			resp["container"] = BuildContainerInfo(raw2)
		}
	}
	return resp, nil
}

func (o *Ops) containerNameExists(name string) (bool, error) {
	// Use `docker inspect` on the name: exit 0 → exists.
	res, err := o.run("D inspect "+ShellQuote(name)+" >/dev/null 2>&1 && echo YES || echo NO", timeoutQuick)
	if err != nil {
		return false, err
	}
	return strings.TrimSpace(res.Stdout) == "YES", nil
}

/* ------------------------------ logs ------------------------------ */

// GetContainerLogs runs `docker logs --tail N [--timestamps] <id> 2>&1`.
func (o *Ops) GetContainerLogs(id string, lines int, timestamps bool) (map[string]any, error) {
	cleanID, err := ValidateContainerID(id)
	if err != nil {
		return nil, errBad(err.Error())
	}
	if lines <= 0 {
		lines = 200
	}
	if lines > maxLogLines {
		lines = maxLogLines
	}
	// Check the container exists for clean 404.
	if _, ierr := o.InspectContainer(cleanID); ierr != nil {
		return nil, ierr
	}
	script := "D logs --tail " + strconv.Itoa(lines)
	if timestamps {
		script += " --timestamps"
	}
	script += " " + ShellQuote(cleanID) + " 2>&1"
	res, err := o.run(script, timeoutLogs)
	if err != nil {
		return nil, err
	}
	out := res.Stdout
	if res.Stderr != "" {
		out += res.Stderr
	}
	if res.Code != 0 && strings.TrimSpace(out) == "" {
		return nil, errBadDetails("读取容器日志失败", combinedOutput(res))
	}
	normalized := strings.ReplaceAll(out, "\r\n", "\n")
	normalized = strings.TrimRight(normalized, "\n")
	arr := []string{}
	if normalized != "" {
		arr = strings.Split(normalized, "\n")
	}
	// Cap response size (~2MB) to avoid huge payloads.
	truncated := false
	if len(arr) > maxLogLines {
		arr = arr[len(arr)-maxLogLines:]
		truncated = true
	}
	totalBytes := 0
	for _, l := range arr {
		totalBytes += len(l) + 1
	}
	if totalBytes > 2<<20 {
		// Drop leading lines until under 1.5MB.
		cut := 0
		for i, l := range arr {
			totalBytes -= len(l) + 1
			if totalBytes <= 3<<19 {
				cut = i + 1
				break
			}
		}
		if cut > 0 {
			arr = arr[cut:]
			truncated = true
		}
	}
	return map[string]any{"id": cleanID, "lines": arr, "truncated": truncated}, nil
}

/* ------------------------------ images ------------------------------ */

// ParseImages parses `docker images --no-trunc --digests --format '{{json .}}'`
// lines and merges rows sharing the same image ID (multiple tags/digests).
func ParseImages(raw string) ([]ImageInfo, error) {
	type row struct {
		Containers   string `json:"Containers"`
		CreatedAt    string `json:"CreatedAt"`
		CreatedSince string `json:"CreatedSince"`
		Digest       string `json:"Digest"`
		ID           string `json:"ID"`
		Repository   string `json:"Repository"`
		SharedSize   string `json:"SharedSize"`
		Size         string `json:"Size"`
		Tag          string `json:"Tag"`
		UniqueSize   string `json:"UniqueSize"`
	}
	byID := map[string]*ImageInfo{}
	order := []string{}
	for _, ln := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		t := strings.TrimSpace(ln)
		if t == "" {
			continue
		}
		var r row
		if err := json.Unmarshal([]byte(t), &r); err != nil {
			continue
		}
		if r.ID == "" {
			continue
		}
		img, ok := byID[r.ID]
		if !ok {
			size, _ := ParseByteSize(r.Size)
			created := normalizeTime(r.CreatedAt)
			if created == "" {
				created = r.CreatedAt
			}
			img = &ImageInfo{
				ID:              r.ID,
				ShortID:         shortID(r.ID),
				RepoTags:        []string{},
				RepoDigests:     []string{},
				Size:            int64(size),
				SizeHuman:       r.Size,
				CreatedAt:       created,
				ContainersUsing: 0,
			}
			byID[r.ID] = img
			order = append(order, r.ID)
		}
		if r.Repository != "" && r.Repository != "<none>" {
			tag := r.Tag
			if tag == "" || tag == "<none>" {
				tag = "latest"
			}
			tagRef := r.Repository + ":" + tag
			img.RepoTags = appendUnique(img.RepoTags, tagRef)
			if r.Digest != "" && r.Digest != "<none>" {
				ref := r.Repository + "@" + r.Digest
				img.RepoDigests = appendUnique(img.RepoDigests, ref)
			}
		}
		if n, err := strconv.Atoi(r.Containers); err == nil && n > img.ContainersUsing {
			img.ContainersUsing = n
		}
	}
	out := make([]ImageInfo, 0, len(order))
	for _, id := range order {
		img := byID[id]
		sort.Strings(img.RepoTags)
		sort.Strings(img.RepoDigests)
		out = append(out, *img)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt > out[j].CreatedAt
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

// ListImages lists all local images with container usage counts.
func (o *Ops) ListImages() ([]ImageInfo, error) {
	script := "D images --no-trunc --digests --format '{{json .}}' 2>&1"
	res, err := o.run(script, timeoutQuick)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 {
		out := combinedOutput(res)
		if isDockerUnavailable(out) {
			return nil, dockerUnavailableErr(out)
		}
		return nil, errBadDetails("获取镜像列表失败", out)
	}
	imgs, _ := ParseImages(res.Stdout)
	if imgs == nil {
		imgs = []ImageInfo{}
	}
	// Compute usage counts from containers (imageId + image ref match).
	if containers, cerr := o.ListContainers(); cerr == nil {
		byImageID := map[string]int{}
		byImageRef := map[string]int{}
		for _, c := range containers {
			if c.ImageID != "" {
				byImageID[c.ImageID]++
			}
			byImageRef[c.Image]++
		}
		for i := range imgs {
			n := byImageID[imgs[i].ID]
			if n == 0 {
				for _, t := range imgs[i].RepoTags {
					n += byImageRef[t]
				}
			}
			if n > imgs[i].ContainersUsing {
				imgs[i].ContainersUsing = n
			}
		}
	}
	return imgs, nil
}

// PullImage runs `docker pull <ref>` (300s timeout).
func (o *Ops) PullImage(ref string) (map[string]any, error) {
	clean, err := ValidateImageRef(ref)
	if err != nil {
		return nil, errBad(err.Error())
	}
	res, rerr := o.run("D pull "+ShellQuote(clean)+" 2>&1", timeoutPull)
	if rerr != nil {
		return nil, rerr
	}
	out := combinedOutput(res)
	if res.Code != 0 {
		return nil, mapPullError(clean, out)
	}
	resp := map[string]any{"ok": true, "output": out, "ref": clean}
	if imgs, ierr := o.ListImages(); ierr == nil {
		for _, im := range imgs {
			for _, t := range im.RepoTags {
				if t == clean || strings.HasSuffix(t, "/"+clean) {
					resp["image"] = im
					break
				}
			}
			if _, ok := resp["image"]; ok {
				break
			}
		}
	}
	return resp, nil
}

// RemoveImage runs `docker rmi [-f] <id>`.
//
// Safety: when the image is used by any container (running or stopped) and
// force is false, the removal is refused up front with a Chinese error. This
// matters for multi-tag images where `docker rmi <tag>` would otherwise only
// untag the image (returning success) even though containers depend on it.
// With force=true the docker CLI semantics apply (running containers still
// cause docker to refuse deleting the underlying image).
func (o *Ops) RemoveImage(id string, force bool) (map[string]any, error) {
	clean, err := ValidateImageID(id)
	if err != nil {
		return nil, errBad(err.Error())
	}
	// Usage pre-check: resolve the image id then count containers using it.
	chkScript := `
IMGID="$(D image inspect ` + ShellQuote(clean) + ` --format '{{.Id}}' 2>/dev/null | head -n1)"
if [ -z "$IMGID" ]; then
  echo "NEBULA_IMG_MISSING=1"
  exit 0
fi
USING="$(D ps -a --filter "ancestor=$IMGID" -q 2>/dev/null | wc -l | tr -d ' ')"
echo "NEBULA_IMG_ID=$IMGID"
echo "NEBULA_IMG_USING=$USING"
`
	chk, cerr := o.run(chkScript, timeoutQuick)
	if cerr != nil {
		return nil, cerr
	}
	if chk.Code != 0 && strings.TrimSpace(chk.Stdout) == "" {
		out := combinedOutput(chk)
		if isDockerUnavailable(out) {
			return nil, dockerUnavailableErr(out)
		}
		return nil, errBadDetails("删除镜像失败", out)
	}
	markers := parseMarkers(chk.Stdout)
	if markers["NEBULA_IMG_MISSING"] == "1" {
		return nil, &OpError{Status: 404, Msg: "镜像不存在：" + clean}
	}
	if using, ok := atoiOK(markers["NEBULA_IMG_USING"]); ok && using > 0 && !force {
		return nil, &OpError{Status: 400, Msg: fmt.Sprintf("镜像正在被 %d 个容器使用，无法删除；请先删除使用该镜像的容器", using)}
	}
	cmd := "D rmi"
	if force {
		cmd += " -f"
	}
	cmd += " " + ShellQuote(clean) + " 2>&1"
	res, rerr := o.run(cmd, 60*time.Second)
	if rerr != nil {
		return nil, rerr
	}
	out := combinedOutput(res)
	if res.Code != 0 {
		if isDockerUnavailable(out) {
			return nil, dockerUnavailableErr(out)
		}
		return nil, mapImageRemoveError(out)
	}
	return map[string]any{"ok": true, "deleted": clean, "output": out}, nil
}

/* ------------------------------ networks ------------------------------ */

// ParseNetworkLS parses `docker network ls --no-trunc --format '{{json .}}'`.
func ParseNetworkLS(raw string) ([]NetworkInfo, error) {
	var out []NetworkInfo
	for _, ln := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		t := strings.TrimSpace(ln)
		if t == "" {
			continue
		}
		var obj struct {
			Name      string `json:"Name"`
			ID        string `json:"ID"`
			Driver    string `json:"Driver"`
			Scope     string `json:"Scope"`
			IPv4      string `json:"IPv4"`
			Internal  string `json:"Internal"`
			CreatedAt string `json:"CreatedAt"`
		}
		if err := json.Unmarshal([]byte(t), &obj); err != nil || obj.ID == "" {
			continue
		}
		created := obj.CreatedAt
		if ts := parseDockerTime(obj.CreatedAt); !ts.IsZero() {
			created = ts.UTC().Format(time.RFC3339)
		}
		out = append(out, NetworkInfo{
			ID:        obj.ID,
			ShortID:   shortID(obj.ID),
			Name:      obj.Name,
			Driver:    obj.Driver,
			Scope:     obj.Scope,
			Builtin:   isBuiltinNetwork(obj.Name),
			CreatedAt: created,
		})
	}
	return out, nil
}

func isBuiltinNetwork(name string) bool {
	switch name {
	case "bridge", "host", "none":
		return true
	}
	return false
}

// ParseNetworkInspect parses `docker network inspect` output (subset).
type NetworkInspect struct {
	Name    string `json:"Name"`
	ID      string `json:"Id"`
	Driver  string `json:"Driver"`
	Scope   string `json:"Scope"`
	Created string `json:"Created"`
	IPAM    struct {
		Config []struct {
			Subnet  string `json:"Subnet"`
			Gateway string `json:"Gateway"`
		} `json:"Config"`
	} `json:"IPAM"`
	Containers map[string]struct {
		Name        string `json:"Name"`
		IPv4Address string `json:"IPv4Address"`
	} `json:"Containers"`
	Labels map[string]string `json:"Labels"`
}

// ParseNetworkInspectOutput parses the JSON array from `docker network inspect`.
func ParseNetworkInspectOutput(raw string) ([]NetworkInspect, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, nil
	}
	var out []NetworkInspect
	if err := json.Unmarshal([]byte(s), &out); err != nil {
		return nil, fmt.Errorf("解析网络信息失败：%v", err)
	}
	return out, nil
}

// ListNetworks lists networks with subnet/gateway and attached container counts.
func (o *Ops) ListNetworks() ([]NetworkInfo, error) {
	script := `
D network ls --no-trunc --format '{{json .}}' 2>/dev/null
echo "NEBULA_SPLIT"
D network inspect $(D network ls -q 2>/dev/null) 2>/dev/null
`
	res, err := o.run(script, 20*time.Second)
	if err != nil {
		return nil, err
	}
	out := res.Stdout
	idx := strings.Index(out, "NEBULA_SPLIT")
	lsPart := out
	inspPart := ""
	if idx >= 0 {
		lsPart = out[:idx]
		inspPart = out[idx+len("NEBULA_SPLIT"):]
	}
	// If lsPart contains an error message (docker unavailable), map it.
	if res.Code != 0 && strings.TrimSpace(lsPart) == "" {
		combined := combinedOutput(res)
		if isDockerUnavailable(combined) {
			return nil, dockerUnavailableErr(combined)
		}
		return nil, errBadDetails("获取网络列表失败", combined)
	}
	nets, _ := ParseNetworkLS(lsPart)
	if nets == nil {
		nets = []NetworkInfo{}
	}
	inspected, _ := ParseNetworkInspectOutput(inspPart)
	byID := map[string]NetworkInspect{}
	byName := map[string]NetworkInspect{}
	for _, ni := range inspected {
		byID[ni.ID] = ni
		byName[ni.Name] = ni
	}
	for i := range nets {
		ni, ok := byID[nets[i].ID]
		if !ok {
			ni, ok = byName[nets[i].Name]
		}
		if !ok {
			continue
		}
		if len(ni.IPAM.Config) > 0 {
			nets[i].Subnet = ni.IPAM.Config[0].Subnet
			nets[i].Gateway = ni.IPAM.Config[0].Gateway
		}
		nets[i].Containers = len(ni.Containers)
		names := make([]string, 0, len(ni.Containers))
		for _, c := range ni.Containers {
			names = append(names, c.Name)
		}
		sort.Strings(names)
		nets[i].ContainerNames = names
	}
	sort.SliceStable(nets, func(i, j int) bool {
		if nets[i].Builtin != nets[j].Builtin {
			return nets[i].Builtin
		}
		return nets[i].Name < nets[j].Name
	})
	return nets, nil
}

// CreateNetwork creates a user-defined network.
func (o *Ops) CreateNetwork(name, driver, subnet, gateway string) (map[string]any, error) {
	cleanName, err := ValidateResourceName("网络", name)
	if err != nil {
		return nil, errBad(err.Error())
	}
	drv := strings.ToLower(strings.TrimSpace(driver))
	if drv == "" {
		drv = "bridge"
	}
	if !networkDriverRe.MatchString(drv) {
		return nil, errBad("网络驱动不合法：" + driver)
	}
	subnet = strings.TrimSpace(subnet)
	gateway = strings.TrimSpace(gateway)
	if subnet != "" && !isCIDRish(subnet) {
		return nil, errBad("子网格式不合法（示例：172.28.0.0/16）")
	}
	if gateway != "" && !isIPv4ish(gateway) {
		return nil, errBad("网关格式不合法（示例：172.28.0.1）")
	}
	if gateway != "" && subnet == "" {
		return nil, errBad("指定网关时必须同时指定子网")
	}
	// Existing? → 409
	chk, cerr := o.run("D network inspect "+ShellQuote(cleanName)+" >/dev/null 2>&1 && echo YES || echo NO", timeoutQuick)
	if cerr != nil {
		return nil, cerr
	}
	if strings.TrimSpace(chk.Stdout) == "YES" {
		return nil, errConflict("网络已存在：" + cleanName)
	}
	cmd := "D network create --driver " + ShellQuote(drv)
	if subnet != "" {
		cmd += " --subnet " + ShellQuote(subnet)
	}
	if gateway != "" {
		cmd += " --gateway " + ShellQuote(gateway)
	}
	cmd += " " + ShellQuote(cleanName) + " 2>&1"
	res, rerr := o.run(cmd, 30*time.Second)
	if rerr != nil {
		return nil, rerr
	}
	out := combinedOutput(res)
	if res.Code != 0 {
		if isDockerUnavailable(out) {
			return nil, dockerUnavailableErr(out)
		}
		if strings.Contains(strings.ToLower(out), "already exists") {
			return nil, errConflict("网络已存在：" + cleanName)
		}
		return nil, mapDockerError("创建网络失败", out)
	}
	resp := map[string]any{"ok": true, "id": strings.TrimSpace(res.Stdout), "name": cleanName, "output": out}
	return resp, nil
}

// RemoveNetwork removes a user-defined network. Built-in networks are refused.
func (o *Ops) RemoveNetwork(idOrName string) (map[string]any, error) {
	raw := strings.TrimSpace(idOrName)
	if raw == "" {
		return nil, errBad("缺少网络 ID 或名称")
	}
	if isBuiltinNetwork(raw) {
		return nil, errBad("内置网络（bridge/host/none）不可删除")
	}
	if strings.HasPrefix(raw, "-") || strings.Contains(raw, "..") || strings.ContainsAny(raw, shellUnsafeChars) {
		return nil, errBad("网络 ID/名称不合法")
	}
	if !regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`).MatchString(raw) {
		return nil, errBad("网络 ID/名称不合法")
	}
	// Resolve name against builtin list too.
	res, rerr := o.run("D network rm "+ShellQuote(raw)+" 2>&1", 30*time.Second)
	if rerr != nil {
		return nil, rerr
	}
	out := combinedOutput(res)
	if res.Code != 0 {
		if isDockerUnavailable(out) {
			return nil, dockerUnavailableErr(out)
		}
		low := strings.ToLower(out)
		if strings.Contains(low, "no such network") {
			return nil, &OpError{Status: 404, Msg: "网络不存在：" + raw, Details: out}
		}
		if strings.Contains(low, "has active endpoints") || strings.Contains(low, "in use") || strings.Contains(low, "active endpoints") {
			return nil, &OpError{Status: 400, Msg: "网络正在被容器使用，请先断开或删除关联容器", Details: out}
		}
		if strings.Contains(low, "predefined") || strings.Contains(low, "builtin") {
			return nil, &OpError{Status: 400, Msg: "内置网络（bridge/host/none）不可删除", Details: out}
		}
		return nil, mapDockerError("删除网络失败", out)
	}
	return map[string]any{"ok": true, "deleted": raw, "output": out}, nil
}

func isCIDRish(s string) bool {
	m := regexp.MustCompile(`^[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}$`)
	if !m.MatchString(s) {
		return false
	}
	parts := strings.Split(s, "/")
	ipParts := strings.Split(parts[0], ".")
	for _, p := range ipParts {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 || n > 255 {
			return false
		}
	}
	bits, err := strconv.Atoi(parts[1])
	return err == nil && bits >= 8 && bits <= 32
}

func isIPv4ish(s string) bool {
	m := regexp.MustCompile(`^[0-9]{1,3}(\.[0-9]{1,3}){3}$`)
	if !m.MatchString(s) {
		return false
	}
	for _, p := range strings.Split(s, ".") {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 || n > 255 {
			return false
		}
	}
	return true
}

/* ------------------------------ volumes ------------------------------ */

// ParseVolumeLS parses `docker volume ls --format '{{json .}}'`.
func ParseVolumeLS(raw string) ([]VolumeInfo, error) {
	var out []VolumeInfo
	for _, ln := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		t := strings.TrimSpace(ln)
		if t == "" {
			continue
		}
		var obj struct {
			Name       string `json:"Name"`
			Driver     string `json:"Driver"`
			Mountpoint string `json:"Mountpoint"`
			Scope      string `json:"Scope"`
			Labels     string `json:"Labels"`
		}
		if err := json.Unmarshal([]byte(t), &obj); err != nil || obj.Name == "" {
			continue
		}
		out = append(out, VolumeInfo{
			Name:       obj.Name,
			Driver:     obj.Driver,
			Mountpoint: obj.Mountpoint,
			Scope:      obj.Scope,
		})
	}
	return out, nil
}

// VolumeInspect mirrors `docker volume inspect` subset.
type VolumeInspect struct {
	CreatedAt  string            `json:"CreatedAt"`
	Driver     string            `json:"Driver"`
	Labels     map[string]string `json:"Labels"`
	Mountpoint string            `json:"Mountpoint"`
	Name       string            `json:"Name"`
	Scope      string            `json:"Scope"`
}

// ParseVolumeInspectOutput parses the JSON array from `docker volume inspect`.
func ParseVolumeInspectOutput(raw string) ([]VolumeInspect, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, nil
	}
	var out []VolumeInspect
	if err := json.Unmarshal([]byte(s), &out); err != nil {
		return nil, fmt.Errorf("解析卷信息失败：%v", err)
	}
	return out, nil
}

// ListVolumes lists volumes with inspect details and usage counts.
func (o *Ops) ListVolumes() ([]VolumeInfo, error) {
	script := `
D volume ls --format '{{json .}}' 2>/dev/null
echo "NEBULA_SPLIT"
D volume inspect $(D volume ls -q 2>/dev/null) 2>/dev/null
`
	res, err := o.run(script, 20*time.Second)
	if err != nil {
		return nil, err
	}
	out := res.Stdout
	idx := strings.Index(out, "NEBULA_SPLIT")
	lsPart, inspPart := out, ""
	if idx >= 0 {
		lsPart = out[:idx]
		inspPart = out[idx+len("NEBULA_SPLIT"):]
	}
	if res.Code != 0 && strings.TrimSpace(lsPart) == "" {
		combined := combinedOutput(res)
		if isDockerUnavailable(combined) {
			return nil, dockerUnavailableErr(combined)
		}
		return nil, errBadDetails("获取卷列表失败", combined)
	}
	vols, _ := ParseVolumeLS(lsPart)
	if vols == nil {
		vols = []VolumeInfo{}
	}
	inspected, _ := ParseVolumeInspectOutput(inspPart)
	byName := map[string]VolumeInspect{}
	for _, vi := range inspected {
		byName[vi.Name] = vi
	}
	usage := map[string]int{}
	if containers, cerr := o.ListContainers(); cerr == nil {
		for _, c := range containers {
			seen := map[string]bool{}
			for _, m := range c.Mounts {
				if m.Type == "volume" && m.Name != "" && !seen[m.Name] {
					seen[m.Name] = true
					usage[m.Name]++
				}
			}
		}
	}
	for i := range vols {
		if vi, ok := byName[vols[i].Name]; ok {
			if vi.Mountpoint != "" {
				vols[i].Mountpoint = vi.Mountpoint
			}
			if vi.Driver != "" {
				vols[i].Driver = vi.Driver
			}
			if vi.Scope != "" {
				vols[i].Scope = vi.Scope
			}
			vols[i].CreatedAt = vi.CreatedAt
			if len(vi.Labels) > 0 {
				vols[i].Labels = vi.Labels
			}
		}
		vols[i].ContainersUsing = usage[vols[i].Name]
	}
	sort.SliceStable(vols, func(i, j int) bool { return vols[i].Name < vols[j].Name })
	return vols, nil
}

// CreateVolume creates a named volume.
func (o *Ops) CreateVolume(name, driver string) (map[string]any, error) {
	clean, err := ValidateResourceName("卷", name)
	if err != nil {
		return nil, errBad(err.Error())
	}
	drv := strings.ToLower(strings.TrimSpace(driver))
	if drv == "" {
		drv = "local"
	}
	if !networkDriverRe.MatchString(drv) {
		return nil, errBad("卷驱动不合法：" + driver)
	}
	chk, cerr := o.run("D volume inspect "+ShellQuote(clean)+" >/dev/null 2>&1 && echo YES || echo NO", timeoutQuick)
	if cerr != nil {
		return nil, cerr
	}
	if strings.TrimSpace(chk.Stdout) == "YES" {
		return nil, errConflict("卷已存在：" + clean)
	}
	res, rerr := o.run("D volume create --driver "+ShellQuote(drv)+" "+ShellQuote(clean)+" 2>&1", 30*time.Second)
	if rerr != nil {
		return nil, rerr
	}
	out := combinedOutput(res)
	if res.Code != 0 {
		if isDockerUnavailable(out) {
			return nil, dockerUnavailableErr(out)
		}
		if strings.Contains(strings.ToLower(out), "already exists") {
			return nil, errConflict("卷已存在：" + clean)
		}
		return nil, mapDockerError("创建卷失败", out)
	}
	return map[string]any{"ok": true, "name": strings.TrimSpace(res.Stdout), "output": out}, nil
}

// RemoveVolume removes a named volume.
func (o *Ops) RemoveVolume(name string, force bool) (map[string]any, error) {
	clean, err := ValidateResourceName("卷", name)
	if err != nil {
		return nil, errBad(err.Error())
	}
	cmd := "D volume rm"
	if force {
		cmd += " -f"
	}
	cmd += " " + ShellQuote(clean) + " 2>&1"
	res, rerr := o.run(cmd, 30*time.Second)
	if rerr != nil {
		return nil, rerr
	}
	out := combinedOutput(res)
	if res.Code != 0 {
		if isDockerUnavailable(out) {
			return nil, dockerUnavailableErr(out)
		}
		low := strings.ToLower(out)
		if strings.Contains(low, "no such volume") {
			return nil, &OpError{Status: 404, Msg: "卷不存在：" + clean, Details: out}
		}
		if strings.Contains(low, "in use") || strings.Contains(low, "being used") || strings.Contains(low, "volume is in use") {
			return nil, &OpError{Status: 400, Msg: "卷正在被容器使用，请先删除或停止使用该卷的容器", Details: out}
		}
		return nil, mapDockerError("删除卷失败", out)
	}
	return map[string]any{"ok": true, "deleted": clean, "output": out}, nil
}

/* ------------------------------ error mapping ------------------------------ */

func isNoSuchContainer(out string) bool {
	low := strings.ToLower(out)
	return strings.Contains(low, "no such container") || strings.Contains(low, "no such object")
}

func isDockerUnavailable(out string) bool {
	low := strings.ToLower(out)
	if strings.Contains(low, "cannot connect to the docker daemon") ||
		strings.Contains(low, "is the docker daemon running") ||
		strings.Contains(low, "permission denied while trying to connect to the docker daemon socket") ||
		strings.Contains(low, "dial unix /var/run/docker.sock: connect: permission denied") ||
		strings.Contains(low, "sudo: a password is required") ||
		strings.Contains(low, "docker: command not found") ||
		strings.Contains(low, "docker: not found") {
		return true
	}
	return false
}

func dockerUnavailableErr(out string) *OpError {
	low := strings.ToLower(out)
	if strings.Contains(low, "command not found") || strings.Contains(low, ": not found") {
		return &OpError{Status: 400, Msg: "目标主机未安装 Docker，请先在软件中心安装 Docker", Details: strings.TrimSpace(out)}
	}
	if strings.Contains(low, "sudo: a password is required") {
		return &OpError{Status: 400, Msg: "需要免密 sudo 权限（sudo -n）或将用户加入 docker 组", Details: strings.TrimSpace(out)}
	}
	return &OpError{Status: 400, Msg: "Docker 引擎未运行或当前用户无权限访问 docker.sock，请检查 Docker 服务状态", Details: strings.TrimSpace(out)}
}

// TranslateRunError maps docker run failures to friendly Chinese messages.
// Exported for tests.
func TranslateRunError(out string) (string, bool) {
	low := strings.ToLower(out)
	switch {
	case strings.Contains(low, "bind for") && (strings.Contains(low, "failed") || strings.Contains(low, "address already in use")) ||
		strings.Contains(low, "port is already allocated") ||
		strings.Contains(low, "address already in use"):
		return "端口已被占用：宿主端口正在被其他进程或容器使用，请更换宿主端口", true
	case strings.Contains(low, "no such image") || strings.Contains(low, "pull access denied") || strings.Contains(low, "not found: manifest unknown"):
		return "镜像不存在或无法拉取，请检查镜像名称", true
	case strings.Contains(low, "conflict") && strings.Contains(low, "container name"):
		return "容器名称已存在，请更换名称或先删除同名容器", true
	case strings.Contains(low, "unable to find user") || strings.Contains(low, "executable file not found"):
		return "容器启动失败：找不到指定的可执行文件或用户", true
	case strings.Contains(low, "no such file or directory") && strings.Contains(low, "mount"):
		return "挂载失败：宿主路径不存在或无法访问", true
	case strings.Contains(low, "invalid ip") || strings.Contains(low, "invalid subnet"):
		return "网络参数不合法", true
	case strings.Contains(low, "no such network"):
		return "指定的网络不存在", true
	case strings.Contains(low, "must be a valid name") || strings.Contains(low, "invalid container name"):
		return "容器名称不合法", true
	case strings.Contains(low, "permission denied") && strings.Contains(low, "docker.sock"):
		return "当前用户无权限访问 Docker（需要免密 sudo 或加入 docker 组）", true
	}
	return "", false
}

func mapRunError(out string) *OpError {
	if msg, ok := TranslateRunError(out); ok {
		status := 400
		if strings.Contains(msg, "容器名称已存在") {
			status = 409
		}
		return &OpError{Status: status, Msg: msg, Details: strings.TrimSpace(out)}
	}
	if isDockerUnavailable(out) {
		return dockerUnavailableErr(out)
	}
	return errBadDetails("启动容器失败", strings.TrimSpace(out))
}

func mapImageRemoveError(out string) *OpError {
	low := strings.ToLower(out)
	switch {
	case strings.Contains(low, "no such image"):
		return &OpError{Status: 404, Msg: "镜像不存在", Details: strings.TrimSpace(out)}
	case strings.Contains(low, "image is being used by running container") ||
		strings.Contains(low, "image is being used by stopped container") ||
		strings.Contains(low, "image has dependent child images") ||
		strings.Contains(low, "conflict"):
		return &OpError{Status: 400, Msg: "镜像正在被容器使用，无法删除；请先删除使用该镜像的容器", Details: strings.TrimSpace(out)}
	case strings.Contains(low, "must be forced") || strings.Contains(low, "image is referenced in multiple repositories"):
		return &OpError{Status: 400, Msg: "镜像被多个仓库标签引用，请使用强制删除或先移除多余标签", Details: strings.TrimSpace(out)}
	}
	return &OpError{Status: 400, Msg: "删除镜像失败", Details: strings.TrimSpace(out)}
}

func mapPullError(ref, out string) *OpError {
	low := strings.ToLower(out)
	switch {
	case strings.Contains(low, "timeout") || strings.Contains(low, "deadline exceeded") || strings.Contains(low, "context deadline"):
		return &OpError{Status: 502, Msg: "拉取镜像超时（300s）：" + ref, Details: strings.TrimSpace(out)}
	case strings.Contains(low, "manifest unknown") || strings.Contains(low, "not found") || strings.Contains(low, "pull access denied") || strings.Contains(low, "repository does not exist"):
		return &OpError{Status: 400, Msg: "镜像不存在或仓库拒绝访问：" + ref, Details: strings.TrimSpace(out)}
	case strings.Contains(low, "tls handshake timeout") || strings.Contains(low, "i/o timeout") || strings.Contains(low, "connection refused") || strings.Contains(low, "network is unreachable") || strings.Contains(low, "no such host") || strings.Contains(low, "client.timeout") || strings.Contains(low, "proxyconnect"):
		return &OpError{Status: 502, Msg: "拉取镜像失败：无法连接镜像仓库（网络不可达或超时）", Details: strings.TrimSpace(out)}
	}
	return &OpError{Status: 400, Msg: "拉取镜像失败：" + ref, Details: strings.TrimSpace(out)}
}

func mapContainerActionError(act, out string) *OpError {
	low := strings.ToLower(out)
	switch {
	case strings.Contains(low, "is not running") || strings.Contains(low, "not running"):
		if act == "stop" || act == "kill" || act == "pause" || act == "restart" {
			return &OpError{Status: 400, Msg: "容器未在运行，无法执行该操作", Details: strings.TrimSpace(out)}
		}
	case strings.Contains(low, "is paused") || strings.Contains(low, "paused"):
		if act == "stop" || act == "restart" || act == "kill" {
			return &OpError{Status: 400, Msg: "容器已暂停，请先恢复（unpause）后再操作", Details: strings.TrimSpace(out)}
		}
	case strings.Contains(low, "is already running"):
		return &OpError{Status: 400, Msg: "容器已在运行中", Details: strings.TrimSpace(out)}
	case strings.Contains(low, "is not paused") || strings.Contains(low, "not paused"):
		if act == "unpause" {
			return &OpError{Status: 400, Msg: "容器未处于暂停状态", Details: strings.TrimSpace(out)}
		}
	}
	labels := map[string]string{
		"start": "启动", "stop": "停止", "restart": "重启", "pause": "暂停", "unpause": "恢复", "kill": "强制终止",
	}
	return &OpError{Status: 400, Msg: labels[act] + "容器失败", Details: strings.TrimSpace(out)}
}

func mapDockerError(prefix, out string) *OpError {
	if isDockerUnavailable(out) {
		return dockerUnavailableErr(out)
	}
	if isNoSuchContainer(out) {
		return &OpError{Status: 404, Msg: "容器不存在", Details: strings.TrimSpace(out)}
	}
	return &OpError{Status: 400, Msg: prefix, Details: strings.TrimSpace(out)}
}

func appendUnique(list []string, s string) []string {
	for _, v := range list {
		if v == s {
			return list
		}
	}
	return append(list, s)
}
