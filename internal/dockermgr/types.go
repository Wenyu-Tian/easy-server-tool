// Package dockermgr implements the built-in native plugin "docker-manager":
// a read/write dashboard for Docker containers, images, networks and volumes
// executed on the target host over SSH via `sudo -n docker ...` (or `docker`
// directly when the remote user is in the docker group).
//
// Safety: the plugin never touches containers/images/networks/volumes that it
// was not explicitly asked to operate on. Every user-supplied argument is
// validated and passed as a single-quoted shell token (ShellQuote); no raw
// user input is ever concatenated into a shell command.
package dockermgr

import (
	"fmt"
	"regexp"
	"strings"
)

/* ------------------------------ API response types ------------------------------ */

type PortInfo struct {
	HostIP        string `json:"hostIp"`
	HostPort      string `json:"hostPort"`
	ContainerPort string `json:"containerPort"`
	Protocol      string `json:"protocol"`
}

type NetworkAttachment struct {
	Name      string `json:"name"`
	IP        string `json:"ip"`
	Gateway   string `json:"gateway,omitempty"`
	NetworkID string `json:"networkId,omitempty"`
}

type MountInfo struct {
	Type        string `json:"type"`
	Source      string `json:"source"`
	Destination string `json:"destination"`
	RW          bool   `json:"rw"`
	Name        string `json:"name,omitempty"`
}

type ContainerInfo struct {
	ID            string              `json:"id"`
	ShortID       string              `json:"shortId"`
	Name          string              `json:"name"`
	Image         string              `json:"image"`
	ImageID       string              `json:"imageId,omitempty"`
	Command       string              `json:"command"`
	CreatedAt     string              `json:"createdAt"`
	State         string              `json:"state"`
	StatusText    string              `json:"statusText"`
	Ports         []PortInfo          `json:"ports"`
	Networks      []NetworkAttachment `json:"networks"`
	Labels        map[string]string   `json:"labels"`
	RestartPolicy string              `json:"restartPolicy"`
	Mounts        []MountInfo         `json:"mounts"`
	ExitCode      int                 `json:"exitCode"`
	Error         string              `json:"error,omitempty"`
	Pid           int                 `json:"pid,omitempty"`
	// 来自 /stats（可选，在 /containers 中不填充）
	CPUPercent    *float64 `json:"cpuPercent,omitempty"`
	MemoryUsage   *uint64  `json:"memoryUsage,omitempty"`
	MemoryLimit   *uint64  `json:"memoryLimit,omitempty"`
	MemoryPercent *float64 `json:"memoryPercent,omitempty"`
	NetRx         *uint64  `json:"netRx,omitempty"`
	NetTx         *uint64  `json:"netTx,omitempty"`
	BlockRead     *uint64  `json:"blockRead,omitempty"`
	BlockWrite    *uint64  `json:"blockWrite,omitempty"`
	PIDs          *int     `json:"pids,omitempty"`
}

type ContainerStats struct {
	ID            string  `json:"id"`
	Name          string  `json:"name"`
	CPUPercent    float64 `json:"cpuPercent"`
	MemoryUsage   uint64  `json:"memoryUsage"`
	MemoryLimit   uint64  `json:"memoryLimit"`
	MemoryPercent float64 `json:"memoryPercent"`
	NetRx         uint64  `json:"netRx"`
	NetTx         uint64  `json:"netTx"`
	BlockRead     uint64  `json:"blockRead"`
	BlockWrite    uint64  `json:"blockWrite"`
	PIDs          int     `json:"pids"`
	CPUPercentRaw string  `json:"cpuPercentRaw,omitempty"`
	MemUsageRaw   string  `json:"memUsageRaw,omitempty"`
	NetIORaw      string  `json:"netIoRaw,omitempty"`
	BlockIORaw    string  `json:"blockIoRaw,omitempty"`
}

type ImageInfo struct {
	ID              string   `json:"id"`
	ShortID         string   `json:"shortId"`
	RepoTags        []string `json:"repoTags"`
	RepoDigests     []string `json:"repoDigests"`
	Size            int64    `json:"size"`
	SizeHuman       string   `json:"sizeHuman"`
	CreatedAt       string   `json:"createdAt"`
	ContainersUsing int      `json:"containersUsing"`
}

type NetworkInfo struct {
	ID             string   `json:"id"`
	ShortID        string   `json:"shortId"`
	Name           string   `json:"name"`
	Driver         string   `json:"driver"`
	Scope          string   `json:"scope"`
	Containers     int      `json:"containers"`
	ContainerNames []string `json:"containerNames,omitempty"`
	Subnet         string   `json:"subnet,omitempty"`
	Gateway        string   `json:"gateway,omitempty"`
	Builtin        bool     `json:"builtin"`
	CreatedAt      string   `json:"createdAt,omitempty"`
}

type VolumeInfo struct {
	Name            string            `json:"name"`
	Driver          string            `json:"driver"`
	Mountpoint      string            `json:"mountpoint"`
	CreatedAt       string            `json:"createdAt,omitempty"`
	Scope           string            `json:"scope,omitempty"`
	Labels          map[string]string `json:"labels,omitempty"`
	ContainersUsing int               `json:"containersUsing"`
}

type ContainerCounts struct {
	Total      int `json:"total"`
	Running    int `json:"running"`
	Paused     int `json:"paused"`
	Stopped    int `json:"stopped"`
	Exited     int `json:"exited"`
	Created    int `json:"created"`
	Dead       int `json:"dead"`
	Restarting int `json:"restarting"`
}

type DockerInfoSummary struct {
	ServerVersion   string `json:"serverVersion"`
	APIVersion      string `json:"apiVersion,omitempty"`
	OperatingSystem string `json:"operatingSystem"`
	Architecture    string `json:"architecture"`
	CPUs            int    `json:"cpus"`
	MemoryTotal     int64  `json:"memoryTotal"`
	Driver          string `json:"driver"`
	StorageDriver   string `json:"storageDriver"`
	DataRoot        string `json:"dataRoot,omitempty"`
	LoggingDriver   string `json:"loggingDriver,omitempty"`
	KernelVersion   string `json:"kernelVersion,omitempty"`
	Rootless        bool   `json:"rootless"`
}

type StatusResponse struct {
	HostID     string             `json:"hostId,omitempty"`
	Installed  bool               `json:"installed"`
	Running    bool               `json:"running"`
	Version    string             `json:"version,omitempty"`
	APIVersion string             `json:"apiVersion,omitempty"`
	Rootless   bool               `json:"rootless"`
	Containers ContainerCounts    `json:"containers"`
	Images     int                `json:"images"`
	Volumes    int                `json:"volumes"`
	Networks   int                `json:"networks"`
	Info       *DockerInfoSummary `json:"info,omitempty"`
	Error      string             `json:"error,omitempty"`
}

type RunPort struct {
	HostIP        string `json:"hostIp,omitempty"`
	HostPort      string `json:"hostPort"`
	ContainerPort string `json:"containerPort"`
	Protocol      string `json:"protocol,omitempty"`
}

type EnvPair struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

type RunVolume struct {
	HostPath      string `json:"hostPath"`
	ContainerPath string `json:"containerPath"`
	ReadOnly      bool   `json:"readOnly,omitempty"`
}

type RunRequest struct {
	HostID        string            `json:"hostId"`
	Image         string            `json:"image"`
	Name          string            `json:"name,omitempty"`
	Command       []string          `json:"-"` // parsed from CommandRaw
	CommandRaw    any               `json:"command,omitempty"`
	Ports         []RunPort         `json:"ports,omitempty"`
	Env           []EnvPair         `json:"env,omitempty"`
	Volumes       []RunVolume       `json:"volumes,omitempty"`
	RestartPolicy string            `json:"restartPolicy,omitempty"`
	Network       string            `json:"network,omitempty"`
	Labels        map[string]string `json:"labels,omitempty"`
	Detach        *bool             `json:"detach,omitempty"`
	AutoPull      *bool             `json:"autoPull,omitempty"`
}

/* ------------------------------ errors ------------------------------ */

type OpError struct {
	Status  int
	Msg     string
	Details string
	Extra   map[string]any
}

func (e *OpError) Error() string { return e.Msg }

func errBad(msg string) *OpError        { return &OpError{Status: 400, Msg: msg} }
func errNotFound(msg string) *OpError   { return &OpError{Status: 404, Msg: msg} }
func errConflict(msg string) *OpError   { return &OpError{Status: 409, Msg: msg} }
func errBadGateway(msg string) *OpError { return &OpError{Status: 502, Msg: msg} }

func errBadDetails(msg, details string) *OpError {
	return &OpError{Status: 400, Msg: msg, Details: details}
}

func asOpError(err error) (*OpError, bool) {
	if err == nil {
		return nil, false
	}
	if oe, ok := err.(*OpError); ok {
		return oe, true
	}
	return nil, false
}

/* ------------------------------ validation ------------------------------ */

var (
	imageRefRe      = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,200}$`)
	containerNameRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$`)
	resourceNameRe  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$`)
	imageIDRe       = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,220}$`)
	envKeyRe        = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_.-]{0,127}$`)
	networkDriverRe = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)
	labelKeyRe      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/-]{0,253}$`)
)

// shellUnsafeChars are rejected anywhere in identifiers/arguments even before
// ShellQuote — defense in depth against injection and shell metacharacters.
const shellUnsafeChars = "\\;'\"`$|&<>(){}[]*?!~#%^ \t\r\n\x00"

// ValidateImageRef validates a docker image reference (e.g. nginx:alpine,
// registry.local:5000/team/app@sha256:...). Rejects shell metacharacters.
func ValidateImageRef(raw string) (string, error) {
	ref := strings.TrimSpace(raw)
	if ref == "" {
		return "", fmt.Errorf("镜像名称不能为空")
	}
	if strings.Contains(ref, "..") || strings.HasPrefix(ref, "-") {
		return "", fmt.Errorf("镜像名称不合法：包含不允许的字符")
	}
	if strings.ContainsAny(ref, shellUnsafeChars) || !imageRefRe.MatchString(ref) {
		return "", fmt.Errorf("镜像名称不合法：仅支持字母、数字及 . _ - / : @，且须以字母或数字开头（最长 201 字符）")
	}
	return ref, nil
}

// ValidateContainerName validates a user-chosen container name.
func ValidateContainerName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", fmt.Errorf("容器名称不能为空")
	}
	if strings.Contains(name, "..") || strings.ContainsAny(name, shellUnsafeChars) || !containerNameRe.MatchString(name) {
		return "", fmt.Errorf("容器名称不合法：仅支持字母、数字及 . _ -，且须以字母或数字开头（最长 63 字符）")
	}
	return name, nil
}

// ValidateResourceName validates network/volume names.
func ValidateResourceName(kind, raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", fmt.Errorf("%s名称不能为空", kind)
	}
	if strings.Contains(name, "..") || strings.ContainsAny(name, shellUnsafeChars) || !resourceNameRe.MatchString(name) {
		return "", fmt.Errorf("%s名称不合法：仅支持字母、数字及 . _ -，且须以字母或数字开头（最长 63 字符）", kind)
	}
	return name, nil
}

// ValidateContainerID validates a container id or name used in an operation.
// Accepts full/short hex ids and names (must not start with '-').
func ValidateContainerID(raw string) (string, error) {
	id := strings.TrimSpace(raw)
	if id == "" {
		return "", fmt.Errorf("缺少容器 ID 或名称")
	}
	if len(id) > 256 || strings.HasPrefix(id, "-") || strings.Contains(id, "..") || strings.ContainsAny(id, shellUnsafeChars) {
		return "", fmt.Errorf("容器 ID/名称不合法：包含不允许的字符")
	}
	if !regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$`).MatchString(id) {
		return "", fmt.Errorf("容器 ID/名称不合法")
	}
	return id, nil
}

// ValidateImageID validates an image id/ref used for removal.
func ValidateImageID(raw string) (string, error) {
	id := strings.TrimSpace(raw)
	if id == "" {
		return "", fmt.Errorf("缺少镜像 ID")
	}
	if strings.HasPrefix(id, "-") || strings.Contains(id, "..") || strings.ContainsAny(id, shellUnsafeChars) || !imageIDRe.MatchString(id) {
		return "", fmt.Errorf("镜像 ID 不合法")
	}
	return id, nil
}

// ValidatePortNumber validates a TCP/UDP port (1-65535).
func ValidatePortNumber(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", fmt.Errorf("端口不能为空")
	}
	if len(s) > 5 {
		return "", fmt.Errorf("端口不合法：%s", s)
	}
	n := 0
	for _, c := range s {
		if c < '0' || c > '9' {
			return "", fmt.Errorf("端口不合法：%s（必须为 1-65535 的整数）", s)
		}
		n = n*10 + int(c-'0')
	}
	if n < 1 || n > 65535 {
		return "", fmt.Errorf("端口不合法：%s（必须为 1-65535）", s)
	}
	return s, nil
}

// ValidateEnvPair validates an environment variable key/value.
// Values must not contain NUL or newlines (docker itself allows only certain
// characters; newlines are rejected to keep env passing and logs sane).
func ValidateEnvPair(key, value string) error {
	k := strings.TrimSpace(key)
	if k == "" {
		return fmt.Errorf("环境变量名不能为空")
	}
	if !envKeyRe.MatchString(k) {
		return fmt.Errorf("环境变量名不合法：%s", key)
	}
	if strings.ContainsRune(value, '\x00') {
		return fmt.Errorf("环境变量 %s 的值不能包含 NUL 字符", k)
	}
	if strings.ContainsAny(value, "\r\n") {
		return fmt.Errorf("环境变量 %s 的值不能包含换行符", k)
	}
	if len(value) > 32*1024 {
		return fmt.Errorf("环境变量 %s 的值过长", k)
	}
	return nil
}

// ValidateHostPath validates a bind-mount host path: must be absolute, free of
// ".." segments and shell metacharacters.
func ValidateHostPath(raw string) (string, error) {
	p := strings.TrimSpace(raw)
	if p == "" {
		return "", fmt.Errorf("宿主挂载路径不能为空")
	}
	if !strings.HasPrefix(p, "/") {
		return "", fmt.Errorf("宿主挂载路径必须为绝对路径：%s", p)
	}
	if len(p) > 512 {
		return "", fmt.Errorf("宿主挂载路径过长")
	}
	if strings.ContainsAny(p, "\x00\r\n;'\"`$|&<>(){}[]*?!~#") || strings.Contains(p, "..") {
		return "", fmt.Errorf("宿主挂载路径不合法：%s", p)
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == ".." {
			return "", fmt.Errorf("宿主挂载路径不能包含 ..：%s", p)
		}
	}
	return p, nil
}

// ValidateContainerPath validates an in-container mount path (absolute).
func ValidateContainerPath(raw string) (string, error) {
	p := strings.TrimSpace(raw)
	if p == "" {
		return "", fmt.Errorf("容器内路径不能为空")
	}
	if !strings.HasPrefix(p, "/") {
		return "", fmt.Errorf("容器内路径必须为绝对路径：%s", p)
	}
	if len(p) > 512 || strings.Contains(p, "..") || strings.ContainsAny(p, "\x00\r\n;'\"`$|&<>(){}[]*?!~#") {
		return "", fmt.Errorf("容器内路径不合法：%s", p)
	}
	return p, nil
}

// ParseCommand accepts a string (split with shell-like quoting) or []string.
func ParseCommand(raw any) ([]string, error) {
	if raw == nil {
		return nil, nil
	}
	switch v := raw.(type) {
	case string:
		return SplitCommand(v)
	case []any:
		out := make([]string, 0, len(v))
		for _, it := range v {
			s, ok := it.(string)
			if !ok {
				return nil, fmt.Errorf("命令参数必须为字符串")
			}
			if err := validateCommandArg(s); err != nil {
				return nil, err
			}
			out = append(out, s)
		}
		if len(out) > 128 {
			return nil, fmt.Errorf("命令参数过多")
		}
		return out, nil
	case []string:
		out := make([]string, 0, len(v))
		for _, s := range v {
			if err := validateCommandArg(s); err != nil {
				return nil, err
			}
			out = append(out, s)
		}
		if len(out) > 128 {
			return nil, fmt.Errorf("命令参数过多")
		}
		return out, nil
	default:
		return nil, fmt.Errorf("command 必须为字符串或字符串数组")
	}
}

func validateCommandArg(s string) error {
	if strings.ContainsAny(s, "\x00\r\n") {
		return fmt.Errorf("命令参数不能包含 NUL 或换行符")
	}
	if len(s) > 4096 {
		return fmt.Errorf("命令参数过长")
	}
	return nil
}

// SplitCommand splits a command string into argv respecting single/double
// quotes and backslash escapes (no shell expansion).
func SplitCommand(s string) ([]string, error) {
	var args []string
	var cur strings.Builder
	inWord := false
	inSingle := false
	inDouble := false
	escaped := false
	for _, r := range s {
		if escaped {
			if r == '\n' || r == '\r' || r == 0 {
				return nil, fmt.Errorf("命令不能包含 NUL 或换行符")
			}
			cur.WriteRune(r)
			escaped = false
			inWord = true
			continue
		}
		if inSingle {
			if r == '\'' {
				inSingle = false
			} else {
				cur.WriteRune(r)
			}
			inWord = true
			continue
		}
		if inDouble {
			if r == '"' {
				inDouble = false
			} else if r == '\\' {
				escaped = true
			} else {
				cur.WriteRune(r)
			}
			inWord = true
			continue
		}
		switch r {
		case '\\':
			escaped = true
			inWord = true
		case '\'':
			inSingle = true
			inWord = true
		case '"':
			inDouble = true
			inWord = true
		case ' ', '\t':
			if inWord {
				args = append(args, cur.String())
				cur.Reset()
				inWord = false
			}
		case '\n', '\r', 0:
			return nil, fmt.Errorf("命令不能包含 NUL 或换行符")
		default:
			cur.WriteRune(r)
			inWord = true
		}
	}
	if escaped || inSingle || inDouble {
		return nil, fmt.Errorf("命令中的引号或转义未闭合")
	}
	if inWord {
		args = append(args, cur.String())
	}
	if len(args) > 128 {
		return nil, fmt.Errorf("命令参数过多")
	}
	for _, a := range args {
		if err := validateCommandArg(a); err != nil {
			return nil, err
		}
	}
	return args, nil
}

// ShellQuote wraps s in single quotes for POSIX shells, escaping embedded
// single quotes as '\”.
func ShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// SplitEnvLine splits "KEY=VALUE" into key/value (first '=' only).
func SplitEnvLine(line string) (string, string, bool) {
	idx := strings.Index(line, "=")
	if idx <= 0 {
		return line, "", false
	}
	return line[:idx], line[idx+1:], true
}

var sensitiveEnvTokens = []string{"PASSWORD", "PASSWD", "SECRET", "TOKEN", "APIKEY", "API_KEY", "PRIVATE_KEY", "ACCESS_KEY", "CREDENTIAL", "AUTH"}

// IsSensitiveEnvKey reports whether an environment variable name looks like a
// secret (PASSWORD/SECRET/TOKEN/KEY/etc.) and should be redacted in API output.
func IsSensitiveEnvKey(key string) bool {
	up := strings.ToUpper(strings.TrimSpace(key))
	for _, tok := range sensitiveEnvTokens {
		if strings.Contains(up, tok) {
			return true
		}
	}
	// Catch bare *_KEY (e.g. DB_KEY, ENCRYPTION_KEY) without matching e.g. KEYSTORE? keep broad but exclude KEYBOARD-ish.
	if strings.HasSuffix(up, "_KEY") || up == "KEY" || strings.HasSuffix(up, "KEYID") {
		return true
	}
	return false
}

// RedactEnvLine redacts the value of a "KEY=VALUE" string when the key is
// sensitive. Returns the redacted line and whether redaction occurred.
func RedactEnvLine(line string) (string, bool) {
	k, _, ok := SplitEnvLine(line)
	if !ok {
		return line, false
	}
	if IsSensitiveEnvKey(k) {
		return k + "=***", true
	}
	return line, false
}

// RedactEnvList returns a redacted copy of an env list (never mutates input).
func RedactEnvList(env []string) []string {
	out := make([]string, 0, len(env))
	for _, e := range env {
		r, _ := RedactEnvLine(e)
		out = append(out, r)
	}
	return out
}
