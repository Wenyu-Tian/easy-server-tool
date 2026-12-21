package apphost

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

// Runner executes a shell command on the target host and returns its exit code
// and captured output. Abstracted so unit tests can inject a fake without SSH.
type Runner interface {
	Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error)
}

// sshRunner runs commands through an established sshpkg.Conn.
type sshRunner struct {
	conn *sshpkg.Conn
}

func (r *sshRunner) Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error) {
	if r.conn == nil || r.conn.Client == nil {
		return sshpkg.ExecResult{}, errors.New("SSH 连接不可用")
	}
	if timeout <= 0 {
		timeout = 25 * time.Second
	}
	sess, err := r.conn.Client.NewSession()
	if err != nil {
		return sshpkg.ExecResult{}, errors.New(sshpkg.DescribeError(err))
	}
	defer sess.Close()
	const maxBytes = 8 << 20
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

/* ------------------------------ errors ------------------------------ */

// OpError is a structured API error carrying an HTTP status, Chinese message,
// optional details and extra JSON fields (e.g. rolledBack).
type OpError struct {
	Status  int
	Msg     string
	Details string
	Extra   map[string]any
}

func (e *OpError) Error() string { return e.Msg }

func asOpError(err error) (*OpError, bool) {
	var oe *OpError
	if errors.As(err, &oe) {
		return oe, true
	}
	return nil, false
}

/* ------------------------------ script helpers ------------------------------ */

func runScript(runner Runner, script string, timeout time.Duration) (sshpkg.ExecResult, error) {
	res, err := runner.Run(script, nil, timeout)
	if err != nil {
		return res, errBadGateway("执行远程命令失败：" + err.Error())
	}
	if res.Code == 97 || strings.Contains(res.Stderr, "NEBULA_NEED_SUDO") {
		return res, errBad("需要免密 sudo 权限（sudo -n）：当前用户无法免密执行 sudo，请为远程用户配置 NOPASSWD 或使用 root 账号连接")
	}
	return res, nil
}

// parseKVLines parses lines of the form KEY=value (splitting on first '=').
func parseKVLines(out string) map[string]string {
	kv := map[string]string{}
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		line = strings.TrimRight(line, "\r")
		idx := strings.Index(line, "=")
		if idx <= 0 {
			continue
		}
		k := line[:idx]
		if strings.ContainsAny(k, " \t") {
			continue
		}
		kv[k] = line[idx+1:]
	}
	return kv
}

func decodeB64Value(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	raw, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return ""
	}
	return string(raw)
}

// kvB64 extracts and base64-decodes KEY=<b64> from script output.
func kvB64(out, key string) string {
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		line = strings.TrimRight(line, "\r")
		if strings.HasPrefix(line, key+"=") {
			return decodeB64Value(line[len(key)+1:])
		}
	}
	return ""
}

func splitLines(s string) []string {
	s = strings.TrimRight(s, "\n")
	if s == "" {
		return []string{}
	}
	lines := strings.Split(s, "\n")
	for i := range lines {
		lines[i] = strings.TrimRight(lines[i], "\r")
	}
	return lines
}

func sectionBetween(out, beginMarker, endMarker string) string {
	si := strings.Index(out, beginMarker)
	if si < 0 {
		return ""
	}
	si += len(beginMarker)
	ei := strings.Index(out[si:], endMarker)
	if ei < 0 {
		return out[si:]
	}
	return out[si : si+ei]
}

/* ------------------------------ runtimes ------------------------------ */

// ProbeRuntimes detects installed runtimes and sudo capability on the host.
func ProbeRuntimes(runner Runner) (*Runtimes, error) {
	res, err := runScript(runner, probeScript, 40*time.Second)
	if err != nil {
		return nil, err
	}
	kv := parseKVLines(res.Stdout)
	rt := &Runtimes{
		Sudo: kv["SUDO"],
		User: kv["USER_NAME"],
	}
	if rt.Sudo == "" {
		rt.Sudo = "none"
	}
	if kv["SYSTEMD_PATH"] != "" {
		rt.Systemd = SystemdInfo{Installed: true, Version: kv["SYSTEMD_VER"], State: kv["SYSTEMD_STATE"]}
	}
	if p := kv["NODE_PATH"]; p != "" {
		rt.Node = NodeRuntime{Installed: true, Version: kv["NODE_VER"], Path: p, RealPath: kv["NODE_REAL"], BinDir: dirOf(p)}
	}
	if p := kv["NPM_PATH"]; p != "" {
		rt.Npm = ToolInfo{Installed: true, Version: kv["NPM_VER"], Path: p}
	}
	if p := kv["PM2_PATH"]; p != "" {
		rt.PM2 = ToolInfo{Installed: true, Version: kv["PM2_VER"], Path: p}
	}
	if p := kv["JAVA_PATH"]; p != "" {
		rt.Java = ToolInfo{Installed: true, Version: kv["JAVA_VER"], Path: p}
	}
	if p := kv["GO_PATH"]; p != "" {
		rt.Go = ToolInfo{Installed: true, Version: kv["GO_VER"], Path: p}
	}
	if p := kv["PY_PATH"]; p != "" {
		rt.Python3 = ToolInfo{Installed: true, Version: kv["PY_VER"], Path: p}
	}
	if p := kv["PIP_PATH"]; p != "" {
		rt.Pip = ToolInfo{Installed: true, Version: kv["PIP_VER"], Path: p}
	}
	phpPath := kv["PHP_PATH"]
	fpmPath := kv["FPM_PATH"]
	php := PHPRuntime{
		Installed:    phpPath != "",
		Version:      kv["PHP_VER"],
		Path:         phpPath,
		FpmInstalled: fpmPath != "" || kv["FPM_SVC"] != "",
		FpmPath:      fpmPath,
		FpmService:   kv["FPM_SVC"],
		FpmSock:      kv["FPM_SOCK"],
		FpmState:     kv["FPM_STATE"],
	}
	if php.Version == "" && fpmPath != "" {
		php.Version = ""
	}
	rt.PHP = php
	rt.PathDirs = strings.Split(BuildServicePath(rt), ":")
	rt.CheckedAt = nowISO()
	return rt, nil
}

// runtimeInstalled reports whether the detected runtimes satisfy the required
// runtime, returning a Chinese error otherwise.
func runtimeInstalled(rt *Runtimes, runtime string) error {
	if rt == nil {
		return errBad("无法探测目标主机运行时")
	}
	switch runtime {
	case "node":
		if !rt.Node.Installed {
			return errBad("目标主机未安装 Node.js 运行时，请先安装 Node.js（推荐 nvm）后重试")
		}
	case "java":
		if !rt.Java.Installed {
			return errBad("目标主机未安装 Java 运行时（JDK/JRE），请先安装 Java 后重试")
		}
	case "go":
		if !rt.Go.Installed {
			return errBad("目标主机未安装 Go 运行时，请先安装 Go 后重试")
		}
	case "python":
		if !rt.Python3.Installed {
			return errBad("目标主机未安装 Python3 运行时，请先安装 python3 后重试")
		}
	case "php-fpm":
		if !rt.PHP.FpmInstalled {
			return errBad("目标主机未安装 PHP-FPM，请先安装 php-fpm 后重试")
		}
	}
	return nil
}

/* ------------------------------ systemd show parsing ------------------------------ */

// UnitProps holds the subset of systemctl show properties we consume.
type UnitProps struct {
	ID                            string
	ActiveState                   string
	SubState                      string
	UnitFileState                 string
	MainPID                       int
	ActiveEnterTimestamp          string
	ActiveEnterTimestampMonotonic int64 // microseconds
	MemoryCurrent                 int64
	NRestarts                     int
	ExecMainStatus                int
	FragmentPath                  string
	LoadState                     string
	CPUUsageNSec                  int64
	Result                        string
}

// parseSystemdShow parses `systemctl show` output for one or more units
// (blocks separated by blank lines) into a map keyed by unit Id.
func parseSystemdShow(out string) map[string]*UnitProps {
	res := map[string]*UnitProps{}
	var cur *UnitProps
	flush := func() {
		if cur != nil && cur.ID != "" {
			res[cur.ID] = cur
		}
		cur = nil
	}
	for _, rawLine := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		line := strings.TrimRight(rawLine, "\r")
		if strings.TrimSpace(line) == "" {
			flush()
			continue
		}
		idx := strings.Index(line, "=")
		if idx <= 0 {
			continue
		}
		k := line[:idx]
		v := line[idx+1:]
		if k == "Id" {
			if cur != nil && cur.ID != "" {
				flush()
			}
			if cur == nil {
				cur = &UnitProps{}
			}
			cur.ID = v
			continue
		}
		if cur == nil {
			cur = &UnitProps{}
		}
		switch k {
		case "ActiveState":
			cur.ActiveState = v
		case "SubState":
			cur.SubState = v
		case "UnitFileState":
			cur.UnitFileState = v
		case "MainPID":
			cur.MainPID = atoiSafe(v)
		case "ActiveEnterTimestamp":
			cur.ActiveEnterTimestamp = v
		case "ActiveEnterTimestampMonotonic":
			cur.ActiveEnterTimestampMonotonic = atoi64Safe(v)
		case "MemoryCurrent":
			if n := atoi64Safe(v); n > 0 && n < (1<<62) {
				cur.MemoryCurrent = n
			}
		case "NRestarts":
			cur.NRestarts = atoiSafe(v)
		case "ExecMainStatus":
			cur.ExecMainStatus = atoiSafe(v)
		case "FragmentPath":
			cur.FragmentPath = v
		case "LoadState":
			cur.LoadState = v
		case "CPUUsageNSec":
			cur.CPUUsageNSec = atoi64Safe(v)
		case "Result":
			cur.Result = v
		}
	}
	flush()
	return res
}

func atoiSafe(s string) int {
	n, err := strconv.Atoi(strings.TrimSpace(s))
	if err != nil {
		return 0
	}
	return n
}

func atoi64Safe(s string) int64 {
	n, err := strconv.ParseInt(strings.TrimSpace(s), 10, 64)
	if err != nil {
		return 0
	}
	return n
}

/* ------------------------------ pm2 parsing ------------------------------ */

type pm2Proc struct {
	Name   string `json:"name"`
	PID    int    `json:"pid"`
	PM2Env struct {
		Status      string `json:"status"`
		RestartTime int    `json:"restart_time"`
		PmUptime    int64  `json:"pm_uptime"`
		PmExecPath  string `json:"pm_exec_path"`
		PmCwd       string `json:"pm_cwd"`
	} `json:"pm2_env"`
	Monit struct {
		Memory int64   `json:"memory"`
		CPU    float64 `json:"cpu"`
	} `json:"monit"`
}

func parsePM2List(raw string) []pm2Proc {
	end := strings.LastIndex(raw, "]")
	if end < 0 {
		return nil
	}
	// Find the first '[' that begins a JSON array (skip pm2 preamble tags like
	// "[PM2][WARN] ..." by requiring the next non-space char to be '{' or ']').
	start := -1
	for i := 0; i < end; i++ {
		if raw[i] != '[' {
			continue
		}
		j := i + 1
		for j < end && (raw[j] == ' ' || raw[j] == '\n' || raw[j] == '\r' || raw[j] == '\t') {
			j++
		}
		if j <= end && (raw[j] == '{' || raw[j] == ']') {
			start = i
			break
		}
	}
	if start < 0 || end <= start {
		return nil
	}
	var out []pm2Proc
	if err := json.Unmarshal([]byte(raw[start:end+1]), &out); err != nil {
		return nil
	}
	return out
}

func pm2StatusToAppStatus(s string) (string, string) {
	switch strings.ToLower(s) {
	case "online":
		return "active", "running"
	case "launching":
		return "activating", "start"
	case "stopped":
		return "inactive", "dead"
	case "errored", "stopping":
		return "failed", strings.ToLower(s)
	default:
		return "inactive", strings.ToLower(s)
	}
}

/* ------------------------------ formatting ------------------------------ */

func formatUptime(sec int64) string {
	if sec <= 0 {
		return ""
	}
	days := sec / 86400
	hours := (sec % 86400) / 3600
	mins := (sec % 3600) / 60
	secs := sec % 60
	if days > 0 {
		return fmt.Sprintf("%d天 %d小时", days, hours)
	}
	if hours > 0 {
		return fmt.Sprintf("%d小时 %d分", hours, mins)
	}
	if mins > 0 {
		return fmt.Sprintf("%d分 %d秒", mins, secs)
	}
	return fmt.Sprintf("%d秒", secs)
}

// buildAppInfoFromProps merges systemd properties with local metadata.
func buildAppInfoFromProps(name string, props *UnitProps, meta *AppMeta, procUptime float64) AppInfo {
	unitName := UnitName(name)
	info := AppInfo{
		ID:             unitName,
		Name:           name,
		DisplayName:    name,
		Runtime:        "custom",
		Env:            map[string]string{},
		User:           "ubuntu",
		Status:         "inactive",
		Enabled:        false,
		UnitPath:       UnitPath(name),
		UnitName:       unitName,
		ProcessManager: "systemd",
		AutoRestart:    true,
		Managed:        false,
	}
	if props != nil {
		if props.ActiveState != "" {
			info.Status = props.ActiveState
		}
		info.SubState = props.SubState
		info.Enabled = strings.HasPrefix(props.UnitFileState, "enabled")
		info.MainPID = props.MainPID
		info.MemoryBytes = props.MemoryCurrent
		info.Restarts = props.NRestarts
		info.ExitStatus = props.ExecMainStatus
		info.StartedAt = props.ActiveEnterTimestamp
		if props.FragmentPath != "" {
			info.UnitPath = UnitPath(name)
		}
		if props.ActiveEnterTimestampMonotonic > 0 && (props.ActiveState == "active" || props.ActiveState == "reloading") && procUptime > 0 {
			up := int64(procUptime - float64(props.ActiveEnterTimestampMonotonic)/1e6)
			if up > 0 {
				info.Uptime = up
				info.UptimeText = formatUptime(up)
				if props.CPUUsageNSec > 0 {
					cpuSec := float64(props.CPUUsageNSec) / 1e9
					pct := math.Round(cpuSec/float64(up)*100*100) / 100
					info.CPUPercent = &pct
				}
			}
		}
	}
	if meta != nil {
		info.ID = meta.ID
		if info.ID == "" {
			info.ID = unitName
		}
		info.DisplayName = meta.DisplayName
		if info.DisplayName == "" {
			info.DisplayName = name
		}
		info.Runtime = meta.Runtime
		info.Cwd = meta.Cwd
		info.StartCommand = meta.StartCommand
		info.Port = meta.Port
		info.Env = copyEnv(meta.Env)
		if info.Env == nil {
			info.Env = map[string]string{}
		}
		info.User = meta.User
		if info.User == "" {
			info.User = "ubuntu"
		}
		info.MemoryLimitMb = meta.MemoryLimitMb
		info.AutoRestart = meta.AutoRestart
		info.CreatedAt = meta.CreatedAt
		info.UpdatedAt = meta.UpdatedAt
		info.LastAction = meta.LastAction
		info.LastActionAt = meta.LastActionAt
		info.Managed = true
		if meta.ProcessManager == "pm2" {
			info.ProcessManager = "pm2"
		} else {
			info.ProcessManager = "systemd"
		}
	}
	return info
}

func applyPM2Info(info *AppInfo, p *pm2Proc, nowMs int64) {
	status, sub := pm2StatusToAppStatus(p.PM2Env.Status)
	info.Status = status
	info.SubState = sub
	info.MainPID = p.PID
	info.MemoryBytes = p.Monit.Memory
	info.Restarts = p.PM2Env.RestartTime
	info.Enabled = false
	info.CPUPercent = nil
	if p.Monit.CPU > 0 {
		cpu := p.Monit.CPU
		info.CPUPercent = &cpu
	}
	if p.PM2Env.PmUptime > 0 && status == "active" {
		up := (nowMs - p.PM2Env.PmUptime) / 1000
		if up > 0 {
			info.Uptime = up
			info.UptimeText = formatUptime(up)
		}
		info.StartedAt = time.UnixMilli(p.PM2Env.PmUptime).Format("2006-01-02 15:04:05")
	}
	if p.PM2Env.PmCwd != "" && info.Cwd == "" {
		info.Cwd = p.PM2Env.PmCwd
	}
	info.PM2 = &PM2Info{
		Name:     p.Name,
		Status:   p.PM2Env.Status,
		PID:      p.PID,
		Memory:   p.Monit.Memory,
		CPU:      p.Monit.CPU,
		Restarts: p.PM2Env.RestartTime,
		Uptime:   info.Uptime,
	}
}

/* ------------------------------ list apps ------------------------------ */

// ListApps queries systemd (and pm2 for pm2-managed apps) and merges local
// metadata. Result is sorted by name.
func ListApps(runner Runner, meta *MetaStore, hostID string) ([]AppInfo, error) {
	wantPM2 := meta.HasAnyPM2(hostID)
	script := buildListScript(wantPM2)
	res, err := runScript(runner, script, 30*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 {
		return nil, &OpError{Status: 500, Msg: "查询应用列表失败", Details: strings.TrimSpace(res.Stderr + "\n" + res.Stdout)}
	}
	procUptime, _ := strconv.ParseFloat(strings.TrimSpace(parseKVLines(res.Stdout)["NEBULA_UPTIME"]), 64)

	unitsSection := sectionBetween(res.Stdout, "NEBULA_UNITS_BEGIN", "NEBULA_UNITS_END")
	unitSet := map[string]bool{}
	for _, line := range splitLines(unitsSection) {
		u := strings.TrimSpace(line)
		if u != "" {
			unitSet[u] = true
		}
	}
	showSection := sectionBetween(res.Stdout, "NEBULA_SHOW_BEGIN", "NEBULA_SHOW_END")
	propsMap := parseSystemdShow(showSection)

	metaMap := map[string]*AppMeta{}
	for _, am := range meta.List(hostID) {
		metaMap[am.Name] = am
	}

	byName := map[string]AppInfo{}
	// Units from systemd.
	for unit := range unitSet {
		name, ok := nameFromUnit(unit)
		if !ok {
			continue
		}
		var props *UnitProps
		if p, ok := propsMap[unit]; ok {
			props = p
		}
		am := metaMap[name]
		if am != nil && am.ProcessManager == "pm2" {
			continue
		}
		byName[name] = buildAppInfoFromProps(name, props, am, procUptime)
	}
	for unit, props := range propsMap {
		name, ok := nameFromUnit(unit)
		if !ok {
			continue
		}
		if _, exists := byName[name]; exists {
			continue
		}
		am := metaMap[name]
		if am != nil && am.ProcessManager == "pm2" {
			continue
		}
		byName[name] = buildAppInfoFromProps(name, props, am, procUptime)
	}

	// PM2-managed apps.
	pm2Section := sectionBetween(res.Stdout, "NEBULA_PM2_BEGIN", "NEBULA_PM2_END")
	var pm2Procs []pm2Proc
	if wantPM2 {
		pm2Procs = parsePM2List(pm2Section)
	}
	pm2ByName := map[string]*pm2Proc{}
	for i := range pm2Procs {
		pm2ByName[pm2Procs[i].Name] = &pm2Procs[i]
	}
	nowMs := time.Now().UnixMilli()
	for name, am := range metaMap {
		if am.ProcessManager != "pm2" {
			continue
		}
		info := buildAppInfoFromProps(name, nil, am, 0)
		info.Status = "inactive"
		info.SubState = "missing"
		info.ProcessManager = "pm2"
		if p, ok := pm2ByName[UnitName(name)]; ok {
			applyPM2Info(&info, p, nowMs)
		}
		byName[name] = info
	}

	out := make([]AppInfo, 0, len(byName))
	for _, a := range byName {
		out = append(out, a)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func nameFromUnit(unit string) (string, bool) {
	if !strings.HasPrefix(unit, unitPrefix) || !strings.HasSuffix(unit, unitSuffix) {
		return "", false
	}
	name := strings.TrimSuffix(strings.TrimPrefix(unit, unitPrefix), unitSuffix)
	if !appNameRe.MatchString(name) {
		return "", false
	}
	return name, true
}

// GetApp returns a single app's merged info or a 404 OpError.
func GetApp(runner Runner, meta *MetaStore, hostID, name string) (*AppInfo, error) {
	apps, err := ListApps(runner, meta, hostID)
	if err != nil {
		return nil, err
	}
	for i := range apps {
		if apps[i].Name == name {
			a := apps[i]
			return &a, nil
		}
	}
	return nil, errNotFound("应用不存在：" + name)
}

/* ------------------------------ detail ------------------------------ */

// DetailResult carries the response fields for GET /apps/detail.
type DetailResult struct {
	App            AppInfo
	UnitContent    string
	Env            map[string]string
	EnvFileContent string
	RecentLogs     []string
	DiskUsage      string
	UnitExists     bool
}

// GetAppDetail loads unit/env/logs/disk usage for an app.
func GetAppDetail(runner Runner, meta *MetaStore, hostID, name string) (*DetailResult, error) {
	am, hasMeta := meta.Get(hostID, name)
	cwd := ""
	if hasMeta {
		cwd = am.Cwd
	}
	wantPM2 := meta.HasAnyPM2(hostID) || (hasMeta && am.ProcessManager == "pm2")
	script := buildDetailScript(name, cwd, wantPM2)
	res, err := runScript(runner, script, 35*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 {
		return nil, &OpError{Status: 500, Msg: "读取应用详情失败", Details: strings.TrimSpace(res.Stderr + "\n" + res.Stdout)}
	}
	kv := parseKVLines(res.Stdout)
	unitExists := kv["NEBULA_UNIT_EXISTS"] == "1"
	unitContent := kvB64(res.Stdout, "NEBULA_UNIT_B64")
	envFileContent := kvB64(res.Stdout, "NEBULA_ENV_B64")
	showSection := sectionBetween(res.Stdout, "NEBULA_SHOW_BEGIN", "NEBULA_SHOW_END")
	propsMap := parseSystemdShow(showSection)
	props := propsMap[UnitName(name)]
	recentLogsRaw := kvB64(res.Stdout, "NEBULA_LOGS_B64")
	recentLogs := splitLines(recentLogsRaw)
	diskUsage := strings.TrimSpace(kv["NEBULA_DISK"])
	procUptime, _ := strconv.ParseFloat(strings.TrimSpace(kv["NEBULA_UPTIME"]), 64)

	var pm2Procs []pm2Proc
	if wantPM2 {
		pm2Procs = parsePM2List(sectionBetween(res.Stdout, "NEBULA_PM2_BEGIN", "NEBULA_PM2_END"))
	}

	isPM2 := hasMeta && am.ProcessManager == "pm2"
	if !unitExists && !hasMeta && !isPM2 {
		return nil, errNotFound("应用不存在：" + name)
	}

	var info AppInfo
	if isPM2 {
		info = buildAppInfoFromProps(name, nil, am, 0)
		info.Status = "inactive"
		info.SubState = "missing"
		info.ProcessManager = "pm2"
		for i := range pm2Procs {
			if pm2Procs[i].Name == UnitName(name) {
				applyPM2Info(&info, &pm2Procs[i], time.Now().UnixMilli())
				break
			}
		}
	} else {
		info = buildAppInfoFromProps(name, props, am, procUptime)
		if !hasMeta && unitExists && unitContent != "" {
			// Adopt fields from an orphan unit for display.
			pu := ParseUnitContent(unitContent)
			if pu.Description != "" {
				info.DisplayName = pu.Description
			}
			info.Cwd = pu.WorkingDirectory
			info.StartCommand = pu.ExecStart
			if pu.User != "" {
				info.User = pu.User
			}
			info.MemoryLimitMb = parseMemoryMaxMb(pu.MemoryMax)
			info.AutoRestart = pu.Restart != "no"
			if !props.MainPIDUnused() {
				_ = props
			}
		}
	}

	// Env: prefer the remote EnvironmentFile, fall back to metadata.
	env := map[string]string{}
	if envFileContent != "" {
		env = ParseEnvFile(envFileContent)
	} else if hasMeta {
		env = copyEnv(am.Env)
	}
	info.Env = env

	detail := &DetailResult{
		App:            info,
		UnitContent:    unitContent,
		Env:            env,
		EnvFileContent: envFileContent,
		RecentLogs:     recentLogs,
		DiskUsage:      diskUsage,
		UnitExists:     unitExists,
	}
	return detail, nil
}

// MainPIDUnused is a small helper kept for readability of DetailResult logic.
func (p *UnitProps) MainPIDUnused() bool { return p == nil }

/* ------------------------------ port parsing ------------------------------ */

var ssProcRe = regexp.MustCompile(`\("([^"]*)",pid=(\d+)`)

// parseSSLine parses one `ss -ltnp` data line.
func parseSSLine(line string) (addr string, port int, pid int, proc string, ok bool) {
	fields := strings.Fields(line)
	if len(fields) < 4 {
		return "", 0, 0, "", false
	}
	idx := -1
	for i, f := range fields {
		if f == "LISTEN" {
			idx = i
			break
		}
	}
	localIdx := idx + 3
	if idx < 0 {
		// No state column (unlikely); assume standard layout.
		localIdx = 3
	}
	if localIdx >= len(fields) {
		return "", 0, 0, "", false
	}
	local := fields[localIdx]
	var portStr string
	if strings.HasPrefix(local, "[") {
		pos := strings.LastIndex(local, "]:")
		if pos < 0 {
			return "", 0, 0, "", false
		}
		addr = local[1:pos]
		portStr = local[pos+2:]
	} else {
		pos := strings.LastIndex(local, ":")
		if pos < 0 {
			return "", 0, 0, "", false
		}
		addr = local[:pos]
		portStr = local[pos+1:]
	}
	// Strip "%iface" zone suffix for readability.
	if pct := strings.Index(addr, "%"); pct > 0 {
		addr = addr[:pct]
	}
	p, err := strconv.Atoi(portStr)
	if err != nil || p <= 0 || p > 65535 {
		return "", 0, 0, "", false
	}
	rest := strings.Join(fields[localIdx+1:], " ")
	if m := ssProcRe.FindStringSubmatch(rest); len(m) == 3 {
		proc = m[1]
		pid = atoiSafe(m[2])
	}
	return addr, p, pid, proc, true
}

func parsePortsOutput(out string) []PortInfo {
	section := sectionBetween(out, "NEBULA_PORTS_BEGIN", "NEBULA_PORTS_END")
	var ports []PortInfo
	for _, line := range splitLines(section) {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		addr, port, pid, proc, ok := parseSSLine(line)
		if !ok {
			continue
		}
		ports = append(ports, PortInfo{Addr: addr, Port: port, PID: pid, Process: proc})
	}
	return ports
}

// parseCgroupMap parses PIDUNIT|pid|unit lines.
func parseCgroupMap(out string) map[int]string {
	m := map[int]string{}
	for _, line := range splitLines(out) {
		if !strings.HasPrefix(line, "PIDUNIT|") {
			continue
		}
		parts := strings.SplitN(line, "|", 3)
		if len(parts) != 3 {
			continue
		}
		pid := atoiSafe(parts[1])
		if pid > 0 && parts[2] != "" {
			m[pid] = parts[2]
		}
	}
	return m
}

// ListPorts returns listening ports with process and unit/app mapping.
func ListPorts(runner Runner, meta *MetaStore, hostID string) ([]PortInfo, error) {
	res, err := runScript(runner, portsScript, 25*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 {
		return nil, &OpError{Status: 500, Msg: "查询监听端口失败", Details: strings.TrimSpace(res.Stderr + "\n" + res.Stdout)}
	}
	ports := parsePortsOutput(res.Stdout)
	pidSet := map[int]bool{}
	var pids []int
	for _, p := range ports {
		if p.PID > 0 && !pidSet[p.PID] {
			pidSet[p.PID] = true
			pids = append(pids, p.PID)
		}
	}
	unitByPID := map[int]string{}
	if len(pids) > 0 {
		cgScript := buildCgroupScript(pids)
		if cgRes, cerr := runner.Run(cgScript, nil, 15*time.Second); cerr == nil && cgRes.Code == 0 {
			unitByPID = parseCgroupMap(cgRes.Stdout)
		}
	}
	managedNames := map[string]bool{}
	for _, am := range meta.List(hostID) {
		managedNames[am.Name] = true
	}
	for i := range ports {
		p := &ports[i]
		if unit, ok := unitByPID[p.PID]; ok {
			p.Unit = unit
			if strings.HasPrefix(unit, unitPrefix) && strings.HasSuffix(unit, unitSuffix) {
				name := strings.TrimSuffix(strings.TrimPrefix(unit, unitPrefix), unitSuffix)
				if appNameRe.MatchString(name) {
					p.App = name
					p.Managed = true
				}
			}
		}
	}
	sort.Slice(ports, func(i, j int) bool {
		if ports[i].Port != ports[j].Port {
			return ports[i].Port < ports[j].Port
		}
		return ports[i].Addr < ports[j].Addr
	})
	return ports, nil
}

// findPortConflict returns the first listening port entry matching port.
func findPortConflict(runner Runner, port int) (*PortInfo, error) {
	res, err := runScript(runner, portsScript, 25*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 {
		return nil, &OpError{Status: 500, Msg: "检测端口占用失败", Details: strings.TrimSpace(res.Stderr + "\n" + res.Stdout)}
	}
	for _, p := range parsePortsOutput(res.Stdout) {
		if p.Port == port {
			cp := p
			return &cp, nil
		}
	}
	return nil, nil
}

func portConflictError(port int, c *PortInfo) *OpError {
	var who []string
	if c != nil {
		if c.Process != "" {
			s := "进程 " + c.Process
			if c.PID > 0 {
				s += fmt.Sprintf("（PID %d）", c.PID)
			}
			who = append(who, s)
		}
		if c.Addr != "" {
			who = append(who, "监听地址 "+c.Addr)
		}
	}
	msg := fmt.Sprintf("端口 %d 已被占用", port)
	if len(who) > 0 {
		msg += "：" + strings.Join(who, "，")
	}
	msg += "，请更换端口或先停止占用该端口的服务"
	return &OpError{Status: 400, Msg: msg, Extra: map[string]any{"port": port, "conflict": true}}
}

/* ------------------------------ create ------------------------------ */

// CreateParams is the normalized, validated input for CreateApp.
type CreateParams struct {
	HostID         string
	Name           string
	DisplayName    string
	Runtime        string
	Cwd            string
	CreateDir      bool
	StartCommand   string
	Port           int
	Env            map[string]string
	User           string
	MemoryLimitMb  int
	AutoRestart    bool
	ProcessManager string
	Files          []FileSpec
	Start          bool
	Enable         bool
}

// CreateResult is returned on successful creation.
type CreateResult struct {
	App  *AppInfo
	Logs []string
}

// CreateApp validates host runtime prerequisites and creates the app.
func CreateApp(runner Runner, meta *MetaStore, hostID string, p CreateParams) (*CreateResult, error) {
	if _, exists := meta.Get(hostID, p.Name); exists {
		return nil, errConflict("应用已存在：" + p.Name)
	}
	rt, err := ProbeRuntimes(runner)
	if err != nil {
		return nil, err
	}
	if rt.Sudo == "none" {
		return nil, errBad("需要免密 sudo 权限（sudo -n）：当前用户无法免密执行 sudo，请为远程用户配置 NOPASSWD 或使用 root 账号连接")
	}
	if err := runtimeInstalled(rt, p.Runtime); err != nil {
		return nil, err
	}
	if p.ProcessManager == "pm2" {
		if p.Runtime != "node" {
			return nil, errBad("仅 Node 运行时支持 pm2 进程管理")
		}
		if !rt.PM2.Installed {
			return nil, errBad("目标主机未安装 pm2（可通过 npm install -g pm2 安装，或选择 systemd 进程管理）")
		}
	}
	if p.Port > 0 {
		conflict, err := findPortConflict(runner, p.Port)
		if err != nil {
			return nil, err
		}
		if conflict != nil {
			return nil, portConflictError(p.Port, conflict)
		}
	}
	envContent := SerializeEnvFile(p.Env)

	if p.ProcessManager == "pm2" {
		wrapper := BuildPM2Wrapper(p.Name, p.StartCommand)
		script := buildPM2CreateScript(p.Name, p.Cwd, p.User, rt.PM2.Path, envContent, wrapper, p.Files, p.Start)
		res, err := runScript(runner, script, 60*time.Second)
		if err != nil {
			return nil, err
		}
		if res.Code != 0 || !strings.Contains(res.Stdout, "NEBULA_OK=1") {
			return nil, mapCreateFailure(res)
		}
		logs := splitLines(kvB64(res.Stdout, "NEBULA_LOGS_B64"))
		m := &AppMeta{
			Name:           p.Name,
			DisplayName:    p.DisplayName,
			Runtime:        p.Runtime,
			Cwd:            p.Cwd,
			StartCommand:   p.StartCommand,
			Port:           p.Port,
			Env:            copyEnv(p.Env),
			User:           p.User,
			MemoryLimitMb:  p.MemoryLimitMb,
			AutoRestart:    p.AutoRestart,
			ProcessManager: "pm2",
			UpdatedAt:      nowISO(),
		}
		if err := meta.Put(hostID, m); err != nil {
			return nil, &OpError{Status: 500, Msg: "保存本地元数据失败：" + err.Error()}
		}
		app, gerr := GetApp(runner, meta, hostID, p.Name)
		if gerr != nil {
			app = &AppInfo{ID: m.ID, Name: p.Name, DisplayName: p.DisplayName, Runtime: p.Runtime, Cwd: p.Cwd,
				StartCommand: p.StartCommand, Port: p.Port, Env: copyEnv(p.Env), User: p.User, Status: "active",
				UnitPath: UnitPath(p.Name), UnitName: UnitName(p.Name), ProcessManager: "pm2", Managed: true}
		}
		return &CreateResult{App: app, Logs: logs}, nil
	}

	unitContent := BuildUnit(UnitSpec{
		Name:          p.Name,
		DisplayName:   p.DisplayName,
		Runtime:       p.Runtime,
		Cwd:           p.Cwd,
		StartCommand:  p.StartCommand,
		User:          p.User,
		Env:           p.Env,
		MemoryLimitMb: p.MemoryLimitMb,
		AutoRestart:   p.AutoRestart,
		PathDirs:      rt.PathDirs,
	}, rt)
	script := buildCreateScript(createScriptParams{
		Name:        p.Name,
		Cwd:         p.Cwd,
		User:        p.User,
		CreateDir:   p.CreateDir,
		EnvContent:  envContent,
		UnitContent: unitContent,
		Files:       p.Files,
		Start:       p.Start,
		Enable:      p.Enable,
		WaitSeconds: "1.2",
	})
	res, err := runScript(runner, script, 60*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 || !strings.Contains(res.Stdout, "NEBULA_OK=1") {
		return nil, mapCreateFailure(res)
	}
	logs := splitLines(kvB64(res.Stdout, "NEBULA_LOGS_B64"))
	m := &AppMeta{
		Name:           p.Name,
		DisplayName:    p.DisplayName,
		Runtime:        p.Runtime,
		Cwd:            p.Cwd,
		StartCommand:   p.StartCommand,
		Port:           p.Port,
		Env:            copyEnv(p.Env),
		User:           p.User,
		MemoryLimitMb:  p.MemoryLimitMb,
		AutoRestart:    p.AutoRestart,
		ProcessManager: "systemd",
		UpdatedAt:      nowISO(),
		LastAction:     "create",
		LastActionAt:   nowISO(),
	}
	if err := meta.Put(hostID, m); err != nil {
		return nil, &OpError{Status: 500, Msg: "保存本地元数据失败：" + err.Error()}
	}
	app, gerr := GetApp(runner, meta, hostID, p.Name)
	if gerr != nil {
		app = &AppInfo{ID: m.ID, Name: p.Name, DisplayName: p.DisplayName, Runtime: p.Runtime, Cwd: p.Cwd,
			StartCommand: p.StartCommand, Port: p.Port, Env: copyEnv(p.Env), User: p.User, Status: "active",
			UnitPath: UnitPath(p.Name), UnitName: UnitName(p.Name), ProcessManager: "systemd", Managed: true}
	}
	return &CreateResult{App: app, Logs: logs}, nil
}

func mapCreateFailure(res sshpkg.ExecResult) error {
	out := res.Stdout
	switch {
	case res.Code == 10 || strings.Contains(out, "NEBULA_EXISTS"):
		return errConflict("应用已存在：systemd unit 或 pm2 进程已存在")
	case res.Code == 12 || strings.Contains(out, "NEBULA_NO_DIR"):
		return errBad("工作目录不存在，请勾选自动创建目录或先创建该目录")
	case res.Code == 20 || strings.Contains(out, "NEBULA_START_FAIL") || strings.Contains(out, "NEBULA_CMD_FAIL"):
		logs := strings.TrimSpace(kvB64(out, "NEBULA_LOGS_B64"))
		cmdOut := strings.TrimSpace(kvB64(out, "NEBULA_CMD_OUT_B64"))
		details := logs
		if details == "" {
			details = cmdOut
		} else if cmdOut != "" {
			details = cmdOut + "\n" + details
		}
		return &OpError{
			Status:  400,
			Msg:     "应用启动失败",
			Details: details,
			Extra:   map[string]any{"rolledBack": true},
		}
	case strings.Contains(out, "NEBULA_FILE_FAIL"):
		return &OpError{Status: 500, Msg: "写入应用文件失败", Details: strings.TrimSpace(res.Stderr + "\n" + out)}
	case strings.Contains(out, "NEBULA_ETC_FAIL"), strings.Contains(out, "NEBULA_ENV_FAIL"), strings.Contains(out, "NEBULA_UNIT_FAIL"):
		return &OpError{Status: 500, Msg: "写入 systemd unit 或环境文件失败", Details: strings.TrimSpace(res.Stderr + "\n" + out)}
	case strings.Contains(out, "NEBULA_MKDIR_FAIL"):
		return &OpError{Status: 500, Msg: "创建应用目录失败", Details: strings.TrimSpace(res.Stderr + "\n" + out)}
	case strings.Contains(out, "NEBULA_DAEMON_FAIL"):
		return &OpError{Status: 500, Msg: "systemctl daemon-reload 失败", Details: strings.TrimSpace(res.Stderr + "\n" + out)}
	default:
		return &OpError{Status: 500, Msg: fmt.Sprintf("创建应用失败（远程退出码 %d）", res.Code), Details: strings.TrimSpace(res.Stderr + "\n" + out)}
	}
}

/* ------------------------------ update ------------------------------ */

// UpdateParams carries optional update fields (nil = keep existing).
type UpdateParams struct {
	DisplayName   *string
	StartCommand  *string
	ScriptPath    *string
	Port          *int
	Env           map[string]string
	EnvProvided   bool
	User          *string
	MemoryLimitMb *int
	Cwd           *string
	AutoRestart   *bool
}

// UpdateResult is returned on successful update.
type UpdateResult struct {
	App        *AppInfo
	Logs       []string
	EnvBackup  string
	UnitBackup string
}

// UpdateApp rewrites env/unit with backups, restarts if active, and rolls back
// on failure.
func UpdateApp(runner Runner, meta *MetaStore, hostID, name string, up UpdateParams) (*UpdateResult, error) {
	am, hasMeta := meta.Get(hostID, name)
	if !hasMeta {
		d, err := GetAppDetail(runner, meta, hostID, name)
		if err != nil {
			return nil, err
		}
		if !d.UnitExists {
			return nil, errNotFound("应用不存在（无 systemd unit）：" + name)
		}
		// Build a baseline config from the orphan unit.
		am = &AppMeta{
			Name:           name,
			DisplayName:    d.App.DisplayName,
			Runtime:        d.App.Runtime,
			Cwd:            d.App.Cwd,
			StartCommand:   d.App.StartCommand,
			Port:           d.App.Port,
			Env:            copyEnv(d.Env),
			User:           d.App.User,
			MemoryLimitMb:  d.App.MemoryLimitMb,
			AutoRestart:    d.App.AutoRestart,
			ProcessManager: "systemd",
		}
	}
	if am.ProcessManager == "pm2" {
		return nil, errBad("pm2 进程管理的应用暂不支持在线编辑，请删除后重建或改用 systemd 进程管理")
	}
	if am.User == "" {
		am.User = "ubuntu"
	}
	// Merge fields.
	newDisplay := am.DisplayName
	if up.DisplayName != nil {
		dn, err := validateDisplayName(*up.DisplayName, name)
		if err != nil {
			return nil, err
		}
		newDisplay = dn
	}
	newCmd := am.StartCommand
	if up.StartCommand != nil || up.ScriptPath != nil {
		rawCmd := ""
		if up.StartCommand != nil {
			rawCmd = *up.StartCommand
		}
		if strings.TrimSpace(rawCmd) == "" && up.ScriptPath != nil && strings.TrimSpace(*up.ScriptPath) != "" {
			sp := strings.TrimSpace(*up.ScriptPath)
			if strings.ContainsAny(sp, "\n\r\x00") || strings.Contains(sp, "..") || strings.HasPrefix(sp, "/") {
				return nil, errBad("scriptPath 不合法：必须是工作目录下的相对路径")
			}
			switch am.Runtime {
			case "node":
				rawCmd = "node " + sp
			case "python":
				rawCmd = "python3 " + sp
			case "java":
				rawCmd = "java -jar " + sp
			default:
				rawCmd = sp
			}
		}
		cmd, err := validateStartCommand(rawCmd)
		if err != nil {
			return nil, err
		}
		newCmd = cmd
	}
	if newCmd == "" {
		return nil, errBad("启动命令不能为空")
	}
	newPort := am.Port
	if up.Port != nil {
		if err := validatePort(*up.Port); err != nil {
			return nil, err
		}
		newPort = *up.Port
	}
	newEnv := copyEnv(am.Env)
	if up.EnvProvided {
		env, err := normalizeEnv(up.Env)
		if err != nil {
			return nil, err
		}
		newEnv = env
	}
	newUser := am.User
	if up.User != nil {
		u, err := validateUser(*up.User)
		if err != nil {
			return nil, err
		}
		newUser = u
	}
	newMem := am.MemoryLimitMb
	if up.MemoryLimitMb != nil {
		if err := validateMemoryLimit(*up.MemoryLimitMb); err != nil {
			return nil, err
		}
		newMem = *up.MemoryLimitMb
	}
	newCwd := am.Cwd
	cwdChanged := false
	if up.Cwd != nil {
		c, err := validateCwd(*up.Cwd)
		if err != nil {
			return nil, err
		}
		if c != am.Cwd {
			cwdChanged = true
			newCwd = c
		}
	}
	if newCwd == "" {
		newCwd = DefaultCwd(name)
	}
	newAuto := am.AutoRestart
	if up.AutoRestart != nil {
		newAuto = *up.AutoRestart
	}
	if newPort > 0 && newPort != am.Port {
		conflict, err := findPortConflict(runner, newPort)
		if err != nil {
			return nil, err
		}
		if conflict != nil {
			return nil, portConflictError(newPort, conflict)
		}
	}
	rt, err := ProbeRuntimes(runner)
	if err != nil {
		return nil, err
	}
	if rt.Sudo == "none" {
		return nil, errBad("需要免密 sudo 权限（sudo -n）：当前用户无法免密执行 sudo，请为远程用户配置 NOPASSWD 或使用 root 账号连接")
	}
	if err := validateServiceUser(newUser); err != nil {
		return nil, err
	}
	unitContent := BuildUnit(UnitSpec{
		Name:          name,
		DisplayName:   newDisplay,
		Runtime:       am.Runtime,
		Cwd:           newCwd,
		StartCommand:  newCmd,
		User:          newUser,
		Env:           newEnv,
		MemoryLimitMb: newMem,
		AutoRestart:   newAuto,
		PathDirs:      rt.PathDirs,
	}, rt)
	envContent := SerializeEnvFile(newEnv)
	checkCwd := ""
	if cwdChanged {
		checkCwd = newCwd
	}
	script := buildUpdateScript(name, checkCwd, unitContent, envContent)
	res, err := runScript(runner, script, 60*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 || !strings.Contains(res.Stdout, "NEBULA_OK=1") {
		switch {
		case res.Code == 44 || strings.Contains(res.Stdout, "NEBULA_NO_UNIT"):
			return nil, errNotFound("应用不存在或 systemd unit 文件缺失：" + name)
		case res.Code == 12 || strings.Contains(res.Stdout, "NEBULA_NO_DIR"):
			return nil, errBad("工作目录不存在：" + newCwd)
		case res.Code == 20 || strings.Contains(res.Stdout, "NEBULA_UPDATE_FAIL"):
			logs := strings.TrimSpace(kvB64(res.Stdout, "NEBULA_LOGS_B64"))
			cmdOut := strings.TrimSpace(kvB64(res.Stdout, "NEBULA_CMD_OUT_B64"))
			details := logs
			if details == "" {
				details = cmdOut
			} else if cmdOut != "" {
				details = cmdOut + "\n" + details
			}
			oldState := parseKVLines(res.Stdout)["NEBULA_OLD_STATE"]
			extra := map[string]any{"rolledBack": true, "oldState": oldState}
			return nil, &OpError{Status: 400, Msg: "应用更新失败，已回滚到旧版本", Details: details, Extra: extra}
		default:
			return nil, &OpError{Status: 500, Msg: fmt.Sprintf("更新应用失败（远程退出码 %d）", res.Code), Details: strings.TrimSpace(res.Stderr + "\n" + res.Stdout)}
		}
	}
	kv := parseKVLines(res.Stdout)
	logs := splitLines(kvB64(res.Stdout, "NEBULA_LOGS_B64"))
	next := &AppMeta{
		ID:             am.ID,
		Name:           name,
		DisplayName:    newDisplay,
		Runtime:        am.Runtime,
		Cwd:            newCwd,
		StartCommand:   newCmd,
		Port:           newPort,
		Env:            copyEnv(newEnv),
		User:           newUser,
		MemoryLimitMb:  newMem,
		AutoRestart:    newAuto,
		ProcessManager: "systemd",
		CreatedAt:      am.CreatedAt,
		UpdatedAt:      nowISO(),
		LastAction:     "update",
		LastActionAt:   nowISO(),
	}
	if err := meta.Put(hostID, next); err != nil {
		return nil, &OpError{Status: 500, Msg: "保存本地元数据失败：" + err.Error()}
	}
	app, gerr := GetApp(runner, meta, hostID, name)
	if gerr != nil {
		app = &AppInfo{ID: next.ID, Name: name, DisplayName: newDisplay, Runtime: am.Runtime, Cwd: newCwd,
			StartCommand: newCmd, Port: newPort, Env: copyEnv(newEnv), User: newUser, Status: "active",
			UnitPath: UnitPath(name), UnitName: UnitName(name), ProcessManager: "systemd", Managed: true}
	}
	return &UpdateResult{
		App:        app,
		Logs:       logs,
		EnvBackup:  kv["NEBULA_ENV_BAK"],
		UnitBackup: kv["NEBULA_UNIT_BAK"],
	}, nil
}

/* ------------------------------ action ------------------------------ */

// ActionResult is returned by AppAction.
type ActionResult struct {
	OK     bool
	App    *AppInfo
	Output string
	Logs   []string
}

var validActions = map[string]bool{
	"start": true, "stop": true, "restart": true, "reload": true, "enable": true, "disable": true,
}

// AppAction runs start/stop/restart/reload/enable/disable on an app.
func AppAction(runner Runner, meta *MetaStore, hostID, name, action string) (*ActionResult, error) {
	action = strings.ToLower(strings.TrimSpace(action))
	if !validActions[action] {
		return nil, errBad("不支持的 action：" + action + "（支持 start / stop / restart / reload / enable / disable）")
	}
	am, hasMeta := meta.Get(hostID, name)
	isPM2 := hasMeta && am.ProcessManager == "pm2"
	if isPM2 {
		return pm2Action(runner, meta, hostID, name, action)
	}
	script := buildActionScript(name, action)
	res, err := runScript(runner, script, 45*time.Second)
	if err != nil {
		return nil, err
	}
	out := kvB64(res.Stdout, "NEBULA_OUT_B64")
	logsRaw := kvB64(res.Stdout, "NEBULA_LOGS_B64")
	if res.Code == 44 || strings.Contains(res.Stdout, "NEBULA_NOT_FOUND") {
		return nil, errNotFound("应用不存在：" + name)
	}
	if res.Code != 0 || !strings.Contains(res.Stdout, "NEBULA_OK=1") {
		combined := strings.TrimSpace(out)
		if l := strings.TrimSpace(logsRaw); l != "" {
			if combined != "" {
				combined += "\n"
			}
			combined += l
		}
		if combined == "" {
			combined = strings.TrimSpace(res.Stderr)
		}
		msg := actionFailureMsg(action)
		return nil, &OpError{Status: 400, Msg: msg, Details: combined, Extra: map[string]any{"output": combined}}
	}
	meta.Touch(hostID, name, action)
	app, gerr := GetApp(runner, meta, hostID, name)
	if gerr != nil {
		return nil, gerr
	}
	return &ActionResult{OK: true, App: app, Output: strings.TrimSpace(out), Logs: splitLines(logsRaw)}, nil
}

func actionFailureMsg(action string) string {
	switch action {
	case "start":
		return "启动应用失败：进程未能保持运行"
	case "stop":
		return "停止应用失败"
	case "restart":
		return "重启应用失败：进程未能保持运行"
	case "reload":
		return "重载应用失败（该应用可能未定义 ExecReload，请使用重启）"
	case "enable":
		return "开启开机自启失败"
	case "disable":
		return "关闭开机自启失败"
	default:
		return "操作应用失败"
	}
}

func pm2Action(runner Runner, meta *MetaStore, hostID, name, action string) (*ActionResult, error) {
	if action == "enable" || action == "disable" {
		return nil, errBad("pm2 进程管理的应用不支持开机自启开关（由 pm2 save / pm2 startup 管理）")
	}
	mapping := action
	if action == "reload" {
		mapping = "restart"
	}
	unit := UnitName(name)
	script := fmt.Sprintf(`if command -v pm2 >/dev/null 2>&1; then PM2=pm2; elif [ -x /usr/local/bin/pm2 ]; then PM2=/usr/local/bin/pm2; else echo 'NEBULA_NO_PM2'; exit 45; fi
OUT=$($PM2 %s %s 2>&1); RC=$?
echo "NEBULA_OUT_B64=$(printf '%%s' "$OUT" | base64 | tr -d '\n')"
echo "NEBULA_RC=$RC"
if [ "$RC" != "0" ]; then echo 'NEBULA_FAIL=1'; exit 20; fi
echo 'NEBULA_OK=1'
`, mapping, ShellQuote(unit))
	res, err := runScript(runner, script, 40*time.Second)
	if err != nil {
		return nil, err
	}
	if strings.Contains(res.Stdout, "NEBULA_NO_PM2") {
		return nil, errBad("目标主机未安装 pm2")
	}
	if res.Code != 0 || !strings.Contains(res.Stdout, "NEBULA_OK=1") {
		out := kvB64(res.Stdout, "NEBULA_OUT_B64")
		return nil, &OpError{Status: 400, Msg: actionFailureMsg(action), Details: strings.TrimSpace(out), Extra: map[string]any{"output": strings.TrimSpace(out)}}
	}
	meta.Touch(hostID, name, action)
	app, gerr := GetApp(runner, meta, hostID, name)
	if gerr != nil {
		return nil, gerr
	}
	return &ActionResult{OK: true, App: app, Output: strings.TrimSpace(kvB64(res.Stdout, "NEBULA_OUT_B64"))}, nil
}

/* ------------------------------ delete ------------------------------ */

// DeleteResult is returned by DeleteApp.
type DeleteResult struct {
	Deleted      string
	FilesDeleted bool
	UnitRemoved  bool
	Dir          string
}

// isSafeDeleteDir restricts recursive deletion to /opt/nebula-apps/<subdir>.
func isSafeDeleteDir(cwd string) bool {
	if cwd == "" {
		return false
	}
	if !strings.HasPrefix(cwd, defaultAppsDir+"/") {
		return false
	}
	rest := strings.TrimPrefix(cwd, defaultAppsDir+"/")
	if rest == "" || strings.HasPrefix(rest, "/") {
		return false
	}
	if strings.ContainsAny(cwd, " \t\r\n\x00'\"`$;|&<>\\") {
		return false
	}
	for _, seg := range strings.Split(cwd, "/") {
		if seg == ".." || seg == "." {
			return false
		}
	}
	return true
}

// DeleteApp stops/disables the unit, removes unit/env/backups, optionally
// removes the app directory, and deletes local metadata.
func DeleteApp(runner Runner, meta *MetaStore, hostID, name string, deleteFiles, forceFiles bool) (*DeleteResult, error) {
	am, hasMeta := meta.Get(hostID, name)
	isPM2 := hasMeta && am.ProcessManager == "pm2"
	cwd := ""
	if hasMeta {
		cwd = am.Cwd
	}
	if !hasMeta && !isPM2 {
		// Check whether an orphan unit exists; recover its cwd from the unit.
		d, err := GetAppDetail(runner, meta, hostID, name)
		if err != nil {
			if oe, ok := asOpError(err); ok && oe.Status == 404 {
				return nil, errNotFound("应用不存在：" + name)
			}
			return nil, err
		}
		cwd = d.App.Cwd
	}
	if deleteFiles {
		if strings.TrimSpace(cwd) == "" {
			return nil, errBad("无法确定应用目录，拒绝删除文件")
		}
		if !isSafeDeleteDir(cwd) && !forceFiles {
			return nil, errBad("拒绝删除应用目录：" + cwd + " 不在 " + defaultAppsDir + "/ 下（如确认删除请显式传 forceFiles:true）")
		}
	}
	script := buildDeleteScript(name, cwd, deleteFiles, forceFiles, isPM2)
	res, err := runScript(runner, script, 40*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 || !strings.Contains(res.Stdout, "NEBULA_OK=1") {
		if strings.Contains(res.Stdout, "NEBULA_RMDIR_FAIL") {
			return nil, &OpError{Status: 500, Msg: "删除应用目录失败", Details: strings.TrimSpace(res.Stderr + "\n" + res.Stdout)}
		}
		return nil, &OpError{Status: 500, Msg: fmt.Sprintf("删除应用失败（远程退出码 %d）", res.Code), Details: strings.TrimSpace(res.Stderr + "\n" + res.Stdout)}
	}
	kv := parseKVLines(res.Stdout)
	unitExisted := kv["NEBULA_UNIT_EXISTS"] == "1" || (isPM2 && kv["NEBULA_PM2_EXISTS"] == "1")
	if !hasMeta && !unitExisted {
		return nil, errNotFound("应用不存在：" + name)
	}
	filesDeleted := kv["NEBULA_FILES_DELETED"] == "1"
	if err := meta.Delete(hostID, name); err != nil {
		return nil, &OpError{Status: 500, Msg: "删除本地元数据失败：" + err.Error()}
	}
	res2 := &DeleteResult{Deleted: name, FilesDeleted: filesDeleted, UnitRemoved: true}
	if filesDeleted {
		res2.Dir = cwd
	}
	return res2, nil
}

/* ------------------------------ logs ------------------------------ */

// LogsResult is returned by GetAppLogs.
type LogsResult struct {
	Lines []string
	Unit  string
}

// GetAppLogs returns the last N journal (or pm2 log) lines for an app.
func GetAppLogs(runner Runner, meta *MetaStore, hostID, name string, lines int) (*LogsResult, error) {
	if lines <= 0 {
		lines = 200
	}
	if lines > maxLogLines {
		lines = maxLogLines
	}
	am, hasMeta := meta.Get(hostID, name)
	isPM2 := hasMeta && am.ProcessManager == "pm2"
	script := buildLogsScript(name, lines, isPM2)
	res, err := runScript(runner, script, 30*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code == 44 || strings.Contains(res.Stdout, "NEBULA_NOT_FOUND") {
		return nil, errNotFound("应用不存在：" + name)
	}
	if res.Code != 0 || !strings.Contains(res.Stdout, "NEBULA_OK=1") {
		return nil, &OpError{Status: 500, Msg: "读取应用日志失败", Details: strings.TrimSpace(res.Stderr + "\n" + res.Stdout)}
	}
	raw := kvB64(res.Stdout, "NEBULA_LOGS_B64")
	return &LogsResult{Lines: splitLines(raw), Unit: UnitName(name)}, nil
}
