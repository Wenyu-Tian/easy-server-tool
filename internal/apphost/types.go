package apphost

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
)

/* ------------------------------ constants ------------------------------ */

const (
	pluginID       = "apps-manager"
	unitPrefix     = "nebula-app-"
	unitSuffix     = ".service"
	unitDir        = "/etc/systemd/system"
	envDir         = "/etc/nebula-apps"
	defaultAppsDir = "/opt/nebula-apps"

	maxStartCommandLen = 4096
	maxEnvKeys         = 128
	maxEnvValueLen     = 8192
	maxEnvBytes        = 64 * 1024
	maxCwdLen          = 512
	maxDisplayNameLen  = 100
	maxFiles           = 32
	maxFileBytes       = 1 << 20
	maxFilesTotal      = 2 << 20
	maxLogLines        = 1000
)

var (
	appNameRe       = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,30}$`)
	envKeyRe        = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
	cwdRe           = regexp.MustCompile(`^/[A-Za-z0-9._/@+\-]+$`)
	unixUserRe      = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`)
	allowedRuntimes = map[string]bool{
		"node": true, "java": true, "go": true, "python": true, "php-fpm": true, "custom": true,
	}
	allowedUsers = map[string]bool{"ubuntu": true, "root": true}
)

/* ------------------------------ API models ------------------------------ */

// ToolInfo describes a detected runtime/tool on the target host.
type ToolInfo struct {
	Installed bool   `json:"installed"`
	Version   string `json:"version,omitempty"`
	Path      string `json:"path,omitempty"`
}

// NodeRuntime adds bin directory hints used to build the service PATH.
type NodeRuntime struct {
	Installed bool   `json:"installed"`
	Version   string `json:"version,omitempty"`
	Path      string `json:"path,omitempty"`
	RealPath  string `json:"realPath,omitempty"`
	BinDir    string `json:"binDir,omitempty"`
}

// PHPRuntime describes PHP CLI and PHP-FPM service/socket detection.
type PHPRuntime struct {
	Installed    bool   `json:"installed"`
	Version      string `json:"version,omitempty"`
	Path         string `json:"path,omitempty"`
	FpmInstalled bool   `json:"fpmInstalled"`
	FpmPath      string `json:"fpmPath,omitempty"`
	FpmService   string `json:"fpmService,omitempty"`
	FpmSock      string `json:"fpmSock,omitempty"`
	FpmState     string `json:"fpmState,omitempty"`
}

// SystemdInfo describes the host init system.
type SystemdInfo struct {
	Installed bool   `json:"installed"`
	Version   string `json:"version,omitempty"`
	State     string `json:"state,omitempty"`
}

// Runtimes is the response of GET /runtimes.
type Runtimes struct {
	HostID    string      `json:"hostId"`
	Sudo      string      `json:"sudo"` // root | passwordless | none
	Systemd   SystemdInfo `json:"systemd"`
	Node      NodeRuntime `json:"node"`
	Npm       ToolInfo    `json:"npm"`
	PM2       ToolInfo    `json:"pm2"`
	Java      ToolInfo    `json:"java"`
	Go        ToolInfo    `json:"go"`
	Python3   ToolInfo    `json:"python3"`
	Pip       ToolInfo    `json:"pip"`
	PHP       PHPRuntime  `json:"php"`
	PathDirs  []string    `json:"pathDirs,omitempty"`
	User      string      `json:"user,omitempty"`
	CheckedAt string      `json:"checkedAt,omitempty"`
}

// PM2Info holds status details mapped from `pm2 jlist`.
type PM2Info struct {
	Name     string  `json:"name"`
	Status   string  `json:"status"`
	PID      int     `json:"pid,omitempty"`
	Memory   int64   `json:"memoryBytes,omitempty"`
	CPU      float64 `json:"cpuPercent,omitempty"`
	Restarts int     `json:"restarts,omitempty"`
	Uptime   int64   `json:"uptimeSeconds,omitempty"`
}

// AppInfo is the unified application view returned by the API.
type AppInfo struct {
	ID             string            `json:"id"`
	Name           string            `json:"name"`
	DisplayName    string            `json:"displayName"`
	Runtime        string            `json:"runtime"`
	Cwd            string            `json:"cwd"`
	StartCommand   string            `json:"startCommand"`
	Port           int               `json:"port,omitempty"`
	Env            map[string]string `json:"env"`
	User           string            `json:"user"`
	Status         string            `json:"status"`
	SubState       string            `json:"subState,omitempty"`
	Enabled        bool              `json:"enabled"`
	MemoryBytes    int64             `json:"memoryBytes,omitempty"`
	CPUPercent     *float64          `json:"cpuPercent,omitempty"`
	MainPID        int               `json:"mainPID,omitempty"`
	Uptime         int64             `json:"uptimeSeconds,omitempty"`
	UptimeText     string            `json:"uptime,omitempty"`
	Restarts       int               `json:"restarts"`
	ExitStatus     int               `json:"exitStatus,omitempty"`
	StartedAt      string            `json:"startedAt,omitempty"`
	UnitPath       string            `json:"unitPath"`
	UnitName       string            `json:"unitName,omitempty"`
	ProcessManager string            `json:"processManager,omitempty"`
	PM2            *PM2Info          `json:"pm2,omitempty"`
	MemoryLimitMb  int               `json:"memoryLimitMb,omitempty"`
	AutoRestart    bool              `json:"autoRestart"`
	CreatedAt      string            `json:"createdAt,omitempty"`
	UpdatedAt      string            `json:"updatedAt,omitempty"`
	LastAction     string            `json:"lastAction,omitempty"`
	LastActionAt   string            `json:"lastActionAt,omitempty"`
	Managed        bool              `json:"managed"`
	LogsTail       []string          `json:"logsTail,omitempty"`
}

// AppDetail is the response of GET /apps/detail.
type AppDetail struct {
	AppInfo
	UnitContent    string            `json:"unitContent"`
	Env            map[string]string `json:"env"`
	EnvFileContent string            `json:"envFileContent"`
	RecentLogs     []string          `json:"recentLogs"`
	DiskUsage      string            `json:"diskUsage,omitempty"`
	UnitExists     bool              `json:"unitExists"`
}

// PortInfo describes a listening socket mapped to a process / unit.
type PortInfo struct {
	Addr    string `json:"addr"`
	Port    int    `json:"port"`
	PID     int    `json:"pid,omitempty"`
	Process string `json:"process,omitempty"`
	Unit    string `json:"unit,omitempty"`
	App     string `json:"app,omitempty"`
	Managed bool   `json:"managed,omitempty"`
}

// FileSpec is an optional file written inside cwd on create.
type FileSpec struct {
	Path    string `json:"path"`
	Content string `json:"content"`
}

/* ------------------------------ validation ------------------------------ */

func errBad(msg string) *OpError        { return &OpError{Status: 400, Msg: msg} }
func errNotFound(msg string) *OpError   { return &OpError{Status: 404, Msg: msg} }
func errConflict(msg string) *OpError   { return &OpError{Status: 409, Msg: msg} }
func errBadGateway(msg string) *OpError { return &OpError{Status: 502, Msg: msg} }

func validateAppName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", errBad("应用名称不能为空")
	}
	if raw != name {
		return "", errBad("应用名称不合法：不能包含空白字符")
	}
	if !appNameRe.MatchString(name) {
		return "", errBad("应用名称不合法：仅支持小写字母、数字和连字符，须以字母或数字开头，长度 2–31 个字符")
	}
	return name, nil
}

func validateRuntime(raw string) (string, error) {
	rt := strings.ToLower(strings.TrimSpace(raw))
	if rt == "" {
		return "", errBad("缺少 runtime 参数")
	}
	if !allowedRuntimes[rt] {
		return "", errBad("不支持的运行时：" + raw + "（支持 node / java / go / python / php-fpm / custom）")
	}
	return rt, nil
}

func validateUser(raw string) (string, error) {
	u := strings.TrimSpace(raw)
	if u == "" {
		return "ubuntu", nil
	}
	if !allowedUsers[u] {
		return "", errBad("运行用户仅支持 ubuntu 或 root")
	}
	return u, nil
}

// validateCwd validates an absolute working directory path.
func validateCwd(raw string) (string, error) {
	p := strings.TrimSpace(raw)
	if p == "" {
		return "", errBad("工作目录不能为空")
	}
	if len(p) > maxCwdLen {
		return "", errBad("工作目录路径过长")
	}
	if !strings.HasPrefix(p, "/") {
		return "", errBad("工作目录必须是绝对路径（以 / 开头）")
	}
	if p == "/" {
		return "", errBad("工作目录不能是根目录 /")
	}
	if strings.ContainsAny(p, " \t\r\n\x00'\"`$;|&<>\\") {
		return "", errBad("工作目录包含不允许的字符（空白、引号、shell 元字符等）")
	}
	if !cwdRe.MatchString(p) {
		return "", errBad("工作目录包含不允许的字符（仅支持字母、数字、._/@+-）")
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == ".." || seg == "." {
			return "", errBad("工作目录不能包含 . 或 .. 路径段")
		}
	}
	if len(p) > 1 {
		p = strings.TrimRight(p, "/")
	}
	if p == "" || p == "/" {
		return "", errBad("工作目录不能是根目录 /")
	}
	return p, nil
}

// validateStartCommand rejects empty commands and control characters that
// would corrupt the generated systemd unit / shell wrapper.
func validateStartCommand(raw string) (string, error) {
	cmd := strings.TrimSpace(raw)
	if cmd == "" {
		return "", errBad("启动命令不能为空")
	}
	if len(cmd) > maxStartCommandLen {
		return "", errBad(fmt.Sprintf("启动命令过长（最大 %d 字符）", maxStartCommandLen))
	}
	if strings.ContainsAny(cmd, "\n\r\x00") {
		return "", errBad("启动命令不能包含换行符或空字符")
	}
	return cmd, nil
}

func validateDisplayName(raw, fallback string) (string, error) {
	dn := strings.TrimSpace(raw)
	if dn == "" {
		dn = fallback
	}
	if len([]rune(dn)) > maxDisplayNameLen {
		return "", errBad(fmt.Sprintf("显示名称过长（最大 %d 个字符）", maxDisplayNameLen))
	}
	if strings.ContainsAny(dn, "\r\n\x00") {
		return "", errBad("显示名称不能包含换行符或空字符")
	}
	return dn, nil
}

func validatePort(port int) error {
	if port == 0 {
		return nil
	}
	if port < 1 || port > 65535 {
		return errBad("端口必须在 1–65535 之间")
	}
	return nil
}

func validateMemoryLimit(mb int) error {
	if mb == 0 {
		return nil
	}
	if mb < 8 || mb > 1048576 {
		return errBad("内存限制必须在 8–1048576 MB 之间（0 表示不限制）")
	}
	return nil
}

// validateEnvKey / validateEnvValue enforce safe EnvironmentFile syntax.
func validateEnvKey(k string) error {
	if k == "" {
		return errBad("环境变量名不能为空")
	}
	if len(k) > 128 || !envKeyRe.MatchString(k) {
		return errBad("环境变量名不合法：" + k + "（仅支持字母、数字、下划线，且不能以数字开头）")
	}
	return nil
}

func validateEnvValue(k, v string) error {
	if len(v) > maxEnvValueLen {
		return errBad("环境变量 " + k + " 的值过长")
	}
	if strings.ContainsAny(v, "\n\r\x00") {
		return errBad("环境变量 " + k + " 的值不能包含换行符或空字符")
	}
	return nil
}

// maxTotalEnvBytes is the cumulative limit for all env values.
const maxTotalEnvBytes = maxEnvBytes

// sortedEnvKeys returns deterministic key order.
func sortedEnvKeys(env map[string]string) []string {
	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// normalizeEnv validates and copies an env map.
func normalizeEnv(env map[string]string) (map[string]string, error) {
	if env == nil {
		return map[string]string{}, nil
	}
	if len(env) > maxEnvKeys {
		return nil, errBad(fmt.Sprintf("环境变量数量过多（最多 %d 个）", maxEnvKeys))
	}
	out := make(map[string]string, len(env))
	total := 0
	keys := sortedEnvKeys(env)
	for _, k := range keys {
		if k == "" || strings.TrimSpace(k) != k {
			return nil, errBad("环境变量名不合法：" + k)
		}
		if err := validateEnvKey(k); err != nil {
			return nil, err
		}
		v := env[k]
		if err := validateEnvValue(k, v); err != nil {
			return nil, err
		}
		total += len(k) + len(v) + 2
		if total > maxEnvBytes {
			return nil, errBad("环境变量总大小超过限制（64KB）")
		}
		out[k] = v
	}
	return out, nil
}

// parseEnvInput accepts either a JSON object {K:V} or an array of {key,value}
// (also tolerating {k,v}). Returns (env, provided, error); provided is false
// when env is absent / null.
func parseEnvInput(raw json.RawMessage) (map[string]string, bool, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil, false, nil
	}
	if strings.HasPrefix(trimmed, "[") {
		var arr []struct {
			Key   string `json:"key"`
			Value string `json:"value"`
			K     string `json:"k"`
			V     string `json:"v"`
		}
		if err := json.Unmarshal(raw, &arr); err != nil {
			return nil, false, errBad("env 数组格式不合法（应为 [{key,value}]）")
		}
		out := map[string]string{}
		for _, it := range arr {
			k := it.Key
			if k == "" {
				k = it.K
			}
			v := it.Value
			if k == "" && it.Value == "" && it.V != "" {
				v = it.V
			}
			if strings.TrimSpace(k) == "" {
				if strings.TrimSpace(v) == "" {
					continue
				}
				return nil, false, errBad("环境变量缺少 key")
			}
			if _, dup := out[k]; dup {
				return nil, false, errBad("环境变量重复：" + k)
			}
			out[k] = v
		}
		env, err := normalizeEnv(out)
		if err != nil {
			return nil, false, err
		}
		return env, true, nil
	}
	var obj map[string]string
	if err := json.Unmarshal(raw, &obj); err != nil {
		return nil, false, errBad("env 格式不合法（应为对象 {K:V} 或数组 [{key,value}]）")
	}
	env, err := normalizeEnv(obj)
	if err != nil {
		return nil, false, err
	}
	return env, true, nil
}

// validateFiles validates optional files written inside cwd.
func validateFiles(files []FileSpec) ([]FileSpec, error) {
	if len(files) == 0 {
		return nil, nil
	}
	if len(files) > maxFiles {
		return nil, errBad(fmt.Sprintf("文件数量过多（最多 %d 个）", maxFiles))
	}
	out := make([]FileSpec, 0, len(files))
	total := 0
	for _, f := range files {
		p := strings.TrimSpace(f.Path)
		if p == "" {
			return nil, errBad("文件路径不能为空")
		}
		if len(p) > 512 {
			return nil, errBad("文件路径过长：" + p)
		}
		if strings.HasPrefix(p, "/") || strings.Contains(p, "\\") {
			return nil, errBad("文件路径必须是相对工作目录的路径：" + p)
		}
		if strings.ContainsAny(p, "\r\n\x00") {
			return nil, errBad("文件路径包含非法字符：" + p)
		}
		for _, seg := range strings.Split(p, "/") {
			if seg == ".." || seg == "." || seg == "" {
				return nil, errBad("文件路径不能包含 . 或 .. 或空路径段：" + p)
			}
		}
		if len(f.Content) > maxFileBytes {
			return nil, errBad("文件内容过大（单个文件最大 1MB）：" + p)
		}
		total += len(f.Content)
		if total > maxFilesTotal {
			return nil, errBad("文件内容总大小超过限制（2MB）")
		}
		out = append(out, FileSpec{Path: p, Content: f.Content})
	}
	return out, nil
}

// validateServiceUser is a stricter check used when rendering the unit's User=.
func validateServiceUser(u string) error {
	if u != "ubuntu" && u != "root" {
		return errBad("运行用户仅支持 ubuntu 或 root")
	}
	return nil
}

var _ = unixUserRe
