package nginx

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/nebula-console/nebula/internal/sshpkg"
)

/* ------------------------------ runner abstraction ------------------------------ */

// Runner executes a shell command on the target host with optional stdin and
// returns its exit code and captured output. It is abstracted so unit tests
// can inject a fake without SSH.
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
			b.Bytes()
			_, _ = b.Buffer.Write(p[:remain])
		} else {
			_, _ = b.Buffer.Write(p)
		}
	}
	return len(p), nil
}

/* ------------------------------ errors ------------------------------ */

// OpError is a structured API error carrying an HTTP status, Chinese message,
// optional details (e.g. nginx -t output) and extra JSON fields.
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
func errTestFail(details string) *OpError {
	return &OpError{Status: 400, Msg: "配置校验失败，已回滚", Details: strings.TrimSpace(details)}
}

func asOpError(err error) (*OpError, bool) {
	var oe *OpError
	if errors.As(err, &oe) {
		return oe, true
	}
	return nil, false
}

/* ------------------------------ helpers ------------------------------ */

func encodeBase64(s string) string {
	return base64.StdEncoding.EncodeToString([]byte(s))
}

func decodeBase64(s string) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", nil
	}
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// execChecked runs cmd and maps sudo / transport failures to OpErrors.
func execChecked(r Runner, cmd string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error) {
	if r == nil {
		return sshpkg.ExecResult{}, errors.New("SSH 连接不可用")
	}
	res, err := r.Run(cmd, stdin, timeout)
	if err != nil {
		return res, errBadGateway("SSH 执行失败：" + sshpkg.DescribeError(err))
	}
	if res.Code == 97 || strings.Contains(res.Stderr, "NEBULA_NEED_SUDO") {
		return res, &OpError{Status: 400, Msg: "需要免密 sudo 权限（sudo -n）：当前用户无法免密执行 sudo，请为远程用户配置 NOPASSWD 或使用 root 账号连接"}
	}
	return res, nil
}

// writeTempFile streams content (base64) to a remote temp file via stdin.
func writeTempFile(r Runner, tmpPath, content string) error {
	cmd := "umask 077; base64 -d > " + ShellQuote(tmpPath) + " && chmod 600 " + ShellQuote(tmpPath)
	res, err := execChecked(r, cmd, []byte(encodeBase64(content)), 20*time.Second)
	if err != nil {
		return err
	}
	if res.Code != 0 {
		return &OpError{Status: 502, Msg: "写入远程临时文件失败", Details: strings.TrimSpace(res.Stdout + res.Stderr)}
	}
	return nil
}

func cleanupTempFile(r Runner, tmpPath string) {
	_, _ = r.Run(buildTempCleanupScript(tmpPath), nil, 8*time.Second)
}

// markerLines splits output into non-marker lines, marker lines (starting with
// NEBULA_) and key/value map.
func splitOutput(out string) (body []string, markers map[string]string, raw []string) {
	markers = map[string]string{}
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		raw = append(raw, line)
		if strings.HasPrefix(line, "NEBULA_") {
			if knownMarkerLine(line) {
				if idx := strings.Index(line, "="); idx > 0 {
					markers[line[:idx]] = line[idx+1:]
				} else {
					markers[line] = "1"
				}
				continue
			}
		}
		body = append(body, line)
	}
	return body, markers, raw
}

func knownMarkerLine(line string) bool {
	for _, p := range []string{
		"NEBULA_INSTALLED=", "NEBULA_VERSION=", "NEBULA_NO_SUDO=", "NEBULA_ACTIVE=", "NEBULA_PID=", "NEBULA_TEST_SKIP=",
		"NEBULA_TEST_RC=", "NEBULA_TEST_OUT_BEGIN", "NEBULA_TEST_OUT_END", "NEBULA_SITE_COUNT=", "NEBULA_OK=1",
		"NEBULA_EXISTS", "NEBULA_NOTFOUND", "NEBULA_BACKUP=", "NEBULA_RELOADED=", "NEBULA_RELOAD_FAIL",
		"NEBULA_TEST_FAIL", "NEBULA_MKDIR_FAIL", "NEBULA_BACKUP_FAIL", "NEBULA_INSTALL_FAIL", "NEBULA_LINK_FAIL",
		"NEBULA_MOVE_FAIL", "NEBULA_OUT_BEGIN", "NEBULA_OUT_END", "NEBULA_RC=", "NEBULA_CONTENT_BEGIN",
		"NEBULA_CONTENT_END", "NEBULA_BACKUPS_BEGIN", "NEBULA_BACKUPS_END", "NEBULA_LOG_MISSING",
		"NEBULA_LOG_PATH_BEGIN", "NEBULA_LOG_PATH_END",
	} {
		if line == p || strings.HasPrefix(line, p) {
			return true
		}
	}
	return false
}

// bodyTrimmed joins body lines (trimming trailing empty lines).
func bodyTrimmed(body []string) string {
	for len(body) > 0 && strings.TrimSpace(body[len(body)-1]) == "" {
		body = body[:len(body)-1]
	}
	for len(body) > 0 && strings.TrimSpace(body[0]) == "" {
		body = body[1:]
	}
	return strings.Join(body, "\n")
}

func sectionBetween(out, begin, end string) string {
	i := strings.Index(out, begin)
	if i < 0 {
		return ""
	}
	rest := out[i+len(begin):]
	if end == "" {
		return rest
	}
	j := strings.Index(rest, end)
	if j < 0 {
		return rest
	}
	return rest[:j]
}

/* ------------------------------ status ------------------------------ */

type ConfigTest struct {
	OK     bool   `json:"ok"`
	Output string `json:"output"`
}

// StatusResult is the response of GET /status.
type StatusResult struct {
	HostID      string      `json:"hostId"`
	Installed   bool        `json:"installed"`
	Version     string      `json:"version,omitempty"`
	Running     bool        `json:"running"`
	ActiveState string      `json:"activeState,omitempty"`
	PID         int         `json:"pid,omitempty"`
	ConfigTest  *ConfigTest `json:"configTest,omitempty"`
	Ports       []int       `json:"ports,omitempty"`
	SiteCount   *int        `json:"siteCount,omitempty"`
	Error       string      `json:"error,omitempty"`
}

// GetStatus collects nginx install/service/config state in one round trip plus
// an optional sites scan for listening ports.
func GetStatus(r Runner, hostID string) (*StatusResult, error) {
	res, err := execChecked(r, statusScript, nil, 25*time.Second)
	if err != nil {
		return nil, err
	}
	st := &StatusResult{HostID: hostID, ActiveState: "inactive"}
	_, markers, _ := splitOutput(res.Stdout)
	if markers["NEBULA_INSTALLED"] != "1" {
		st.Installed = false
		st.Running = false
		return st, nil
	}
	st.Installed = true
	st.Version = strings.TrimSpace(markers["NEBULA_VERSION"])
	active := strings.TrimSpace(markers["NEBULA_ACTIVE"])
	if active == "" {
		active = "inactive"
	}
	st.ActiveState = active
	st.Running = active == "active" || active == "reloading"
	if pidStr := strings.TrimSpace(markers["NEBULA_PID"]); pidStr != "" {
		if pid, err := strconv.Atoi(pidStr); err == nil && pid > 0 {
			st.PID = pid
		}
	}
	if markers["NEBULA_TEST_SKIP"] == "1" {
		st.ConfigTest = &ConfigTest{OK: false, Output: "需要免密 sudo 权限（sudo -n）才能运行 nginx -t"}
		st.Error = "需要免密 sudo 权限（sudo -n）"
	} else if rc, ok := markers["NEBULA_TEST_RC"]; ok {
		out := strings.TrimSpace(sectionBetween(res.Stdout, "NEBULA_TEST_OUT_BEGIN", "NEBULA_TEST_OUT_END"))
		st.ConfigTest = &ConfigTest{OK: rc == "0", Output: out}
	}
	if sc, err := strconv.Atoi(strings.TrimSpace(markers["NEBULA_SITE_COUNT"])); err == nil {
		n := sc
		st.SiteCount = &n
	}
	// Best-effort scan of enabled sites for listening ports.
	if sites, serr := listSitesInternal(r); serr == nil {
		ports := []int{}
		for i := range sites {
			if !sites[i].Enabled {
				continue
			}
			for _, p := range sites[i].ports {
				ports = appendUniqueInt(ports, p)
			}
		}
		sort.Ints(ports)
		st.Ports = ports
		n := len(sites)
		st.SiteCount = &n
	}
	return st, nil
}

/* ------------------------------ service ------------------------------ */

// ServiceResult is the response of POST /service.
type ServiceResult struct {
	OK     bool          `json:"ok"`
	Action string        `json:"action"`
	Output string        `json:"output"`
	Status *StatusResult `json:"status,omitempty"`
}

// ServiceAction runs start/stop/restart/reload/test/enable/disable on nginx.
func ServiceAction(r Runner, hostID, action string) (*ServiceResult, error) {
	valid := map[string]bool{"start": true, "stop": true, "restart": true, "reload": true, "test": true, "enable": true, "disable": true}
	if !valid[action] {
		return nil, errBad("不支持的服务操作：" + action)
	}
	res, err := execChecked(r, serviceScript(action), nil, 30*time.Second)
	if err != nil {
		return nil, err
	}
	out := strings.TrimSpace(sectionBetween(res.Stdout, "NEBULA_OUT_BEGIN", "NEBULA_OUT_END"))
	rc := res.Code
	_, markers, _ := splitOutput(res.Stdout)
	if v, ok := markers["NEBULA_RC"]; ok {
		if n, e := strconv.Atoi(strings.TrimSpace(v)); e == nil {
			rc = n
		}
	}
	out = strings.TrimSpace(out)
	if rc != 0 {
		verb := serviceVerb(action)
		return nil, &OpError{Status: 400, Msg: verb + " 失败", Details: out, Extra: map[string]any{"output": out}}
	}
	sr := &ServiceResult{OK: true, Action: action, Output: out}
	// Refresh status after the action (best effort; do not fail the action).
	if st, serr := GetStatus(r, hostID); serr == nil {
		sr.Status = st
	}
	return sr, nil
}

func serviceVerb(action string) string {
	switch action {
	case "start":
		return "启动 nginx"
	case "stop":
		return "停止 nginx"
	case "restart":
		return "重启 nginx"
	case "reload":
		return "重载 nginx"
	case "test":
		return "测试 nginx 配置"
	case "enable":
		return "设置 nginx 开机自启"
	case "disable":
		return "关闭 nginx 开机自启"
	}
	return "操作 nginx"
}

/* ------------------------------ sites ------------------------------ */

// Targets summarizes root / proxy_pass / return directives of a site.
type Targets struct {
	Root      []string `json:"root,omitempty"`
	ProxyPass []string `json:"proxyPass,omitempty"`
	Redirect  []string `json:"redirect,omitempty"`
}

// SiteInfo is one site config file summary.
type SiteInfo struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Scope         string   `json:"scope"`
	Enabled       bool     `json:"enabled"`
	Path          string   `json:"path"`
	AvailablePath string   `json:"availablePath,omitempty"`
	HasSSL        bool     `json:"hasSsl"`
	ServerNames   []string `json:"serverNames"`
	Listens       []string `json:"listens"`
	Targets       Targets  `json:"targets"`
	Size          int64    `json:"size"`
	Mtime         int64    `json:"mtime,omitempty"`
	Summary       string   `json:"summary"`
	Truncated     bool     `json:"truncated,omitempty"`

	content string
	ports   []int
	parsed  *ParsedConfig
}

type rawSiteFile struct {
	scope   string
	base    string // canonical name
	path    string
	enabled bool
	size    int64
	mtime   int64
	content string
	trunc   bool
}

func listSitesInternal(r Runner) ([]*SiteInfo, error) {
	res, err := execChecked(r, siteDumpScript, nil, 40*time.Second)
	if err != nil {
		return nil, err
	}
	links := map[string]string{}
	rawFiles := []rawSiteFile{}

	lines := strings.Split(strings.ReplaceAll(res.Stdout, "\r\n", "\n"), "\n")
	inLinks := false
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		switch {
		case line == "NEBULA_LINKS_BEGIN":
			inLinks = true
			continue
		case line == "NEBULA_LINKS_END":
			inLinks = false
			continue
		case inLinks:
			if idx := strings.Index(line, "|"); idx > 0 {
				links[line[:idx]] = line[idx+1:]
			}
			continue
		case strings.HasPrefix(line, "NEBULA_FILE|"):
			parts := strings.SplitN(line, "|", 5)
			if len(parts) < 5 {
				continue
			}
			scope, bn := parts[1], parts[2]
			sz, _ := strconv.ParseInt(strings.TrimSpace(parts[3]), 10, 64)
			mt, _ := strconv.ParseInt(strings.TrimSpace(parts[4]), 10, 64)
			// Collect base64 payload lines until NEBULA_FILE_END.
			var b64 strings.Builder
			for i+1 < len(lines) && lines[i+1] != "NEBULA_FILE_END" {
				i++
				b64.WriteString(strings.TrimSpace(lines[i]))
			}
			if i+1 < len(lines) && lines[i+1] == "NEBULA_FILE_END" {
				i++
			}
			content, derr := decodeBase64(b64.String())
			trunc := false
			if derr != nil {
				content = ""
				trunc = true
			}
			if sz > maxConfigBytes {
				trunc = true
				content = ""
			}
			base := bn
			enabled := true
			path := "/etc/nginx/conf.d/" + bn
			if scope == scopeConfD {
				if strings.HasSuffix(bn, ".conf.disabled") {
					base = strings.TrimSuffix(bn, ".conf.disabled")
					enabled = false
				} else if strings.HasSuffix(bn, ".conf") {
					base = strings.TrimSuffix(bn, ".conf")
				}
			} else {
				path = sitesAvailableDir + "/" + bn
				_, ok := links[bn]
				enabled = ok
			}
			rawFiles = append(rawFiles, rawSiteFile{
				scope: scope, base: base, path: path, enabled: enabled,
				size: sz, mtime: mt, content: content, trunc: trunc,
			})
		}
	}

	out := make([]*SiteInfo, 0, len(rawFiles))
	for _, f := range rawFiles {
		info := buildSiteInfo(f)
		out = append(out, info)
	}
	// sites-available links pointing to missing files: nothing to show.
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Scope != out[j].Scope {
			return out[i].Scope == scopeSitesAvailable
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}

func buildSiteInfo(f rawSiteFile) *SiteInfo {
	info := &SiteInfo{
		ID:          f.scope + ":" + f.base,
		Name:        f.base,
		Scope:       f.scope,
		Enabled:     f.enabled,
		Path:        f.path,
		HasSSL:      false,
		ServerNames: []string{},
		Listens:     []string{},
		Targets:     Targets{Root: []string{}, ProxyPass: []string{}, Redirect: []string{}},
		Size:        f.size,
		Mtime:       f.mtime,
		Truncated:   f.trunc,
		content:     f.content,
	}
	if f.scope == scopeSitesAvailable {
		info.AvailablePath = sitesAvailableDir + "/" + f.base
	}
	if f.trunc {
		info.Summary = BuildSummary(nil, true)
		info.Targets = Targets{Root: []string{}, ProxyPass: []string{}, Redirect: []string{}}
		info.parsed = &ParsedConfig{Servers: []ServerBlock{}, Upstreams: []Upstream{}, AccessLogs: []string{}, ErrorLogs: []string{}}
		return info
	}
	parsed := ParseConfig(f.content)
	info.parsed = parsed
	info.Summary = BuildSummary(parsed, false)
	for i := range parsed.Servers {
		sb := &parsed.Servers[i]
		if sb.HasSSL {
			info.HasSSL = true
		}
		for _, n := range sb.ServerNames {
			info.ServerNames = appendUniqueStr(info.ServerNames, n)
		}
		for _, l := range sb.Listens {
			info.Listens = appendUniqueStr(info.Listens, l)
		}
		for _, p := range sb.ListenPorts {
			info.ports = appendUniqueInt(info.ports, p)
		}
		for _, v := range sb.Roots {
			info.Targets.Root = appendUniqueStr(info.Targets.Root, v)
		}
		for _, v := range sb.ProxyPasses {
			info.Targets.ProxyPass = appendUniqueStr(info.Targets.ProxyPass, v)
		}
		for _, v := range sb.Redirects {
			info.Targets.Redirect = appendUniqueStr(info.Targets.Redirect, v)
		}
	}
	return info
}

// ListSites returns all sites from sites-available and conf.d.
func ListSites(r Runner) ([]SiteInfo, error) {
	sites, err := listSitesInternal(r)
	if err != nil {
		return nil, err
	}
	out := make([]SiteInfo, 0, len(sites))
	for _, s := range sites {
		out = append(out, *s)
	}
	return out, nil
}

// GetSiteDetail returns a site summary plus its raw config content.
func GetSiteDetail(r Runner, hostID, scopeRaw, nameRaw string) (*SiteInfo, string, error) {
	scope, err := NormalizeScope(scopeRaw)
	if err != nil {
		return nil, "", errBad(err.Error())
	}
	base, err := ValidateSiteName(scope, nameRaw)
	if err != nil {
		return nil, "", errBad(err.Error())
	}
	sites, err := listSitesInternal(r)
	if err != nil {
		return nil, "", err
	}
	for _, s := range sites {
		if s.Scope == scope && s.Name == base {
			cp := *s
			cp.content = ""
			return &cp, s.content, nil
		}
	}
	return nil, "", errNotFound("站点不存在：" + base)
}

// SaveSiteParams is the input to SaveSite.
type SaveSiteParams struct {
	Scope     string
	Name      string
	Content   string
	Create    bool
	Overwrite bool
	Enabled   *bool
	Reload    bool
}

// SaveSiteResult is the output of SaveSite.
type SaveSiteResult struct {
	Site     SiteInfo `json:"site"`
	Tested   bool     `json:"tested"`
	Reloaded bool     `json:"reloaded"`
	Backup   string   `json:"backup,omitempty"`
}

// SaveSite validates, backs up, writes, tests and optionally reloads a site.
func SaveSite(r Runner, p SaveSiteParams) (*SaveSiteResult, error) {
	scope, err := NormalizeScope(p.Scope)
	if err != nil {
		return nil, errBad(err.Error())
	}
	base, err := ValidateSiteName(scope, p.Name)
	if err != nil {
		return nil, errBad(err.Error())
	}
	if strings.TrimSpace(p.Content) == "" {
		return nil, errBad("配置内容不能为空")
	}
	if len(p.Content) > maxConfigBytes {
		return nil, errBad("配置内容过大（上限 256KB）")
	}
	if strings.ContainsRune(p.Content, 0) {
		return nil, errBad("配置内容包含非法空字节")
	}
	tmp := fmt.Sprintf("/tmp/nebula-nginx-%d.conf.tmp", time.Now().UnixNano())
	if err := writeTempFile(r, tmp, p.Content); err != nil {
		return nil, err
	}
	cmd := buildSiteSaveScript(siteSaveParams{
		Scope: scope, Name: base, TmpPath: tmp, Create: p.Create, Overwrite: p.Overwrite,
		Enabled: p.Enabled, Reload: p.Reload,
	})
	res, err := execChecked(r, cmd, nil, 40*time.Second)
	if err != nil {
		cleanupTempFile(r, tmp)
		return nil, err
	}
	_, markers, _ := splitOutput(res.Stdout)
	if res.Code != 0 || markers["NEBULA_OK"] != "1" {
		if markers["NEBULA_EXISTS"] == "1" || res.Code == 10 && markers["NEBULA_EXISTS"] == "1" {
			return nil, errConflict("同名的 " + base + " 站点已存在（作用域 " + scope + "），如需覆盖请传入 overwrite:true")
		}
		if markers["NEBULA_TEST_FAIL"] == "1" {
			return nil, errTestFail(extractFailedTestOutput(res.Stdout))
		}
		if markers["NEBULA_RELOAD_FAIL"] == "1" {
			return nil, &OpError{Status: 400, Msg: "配置已保存并通过校验，但 nginx 重载失败", Details: extractReloadOutput(res.Stdout), Extra: map[string]any{"output": extractReloadOutput(res.Stdout)}}
		}
		msg := "保存站点配置失败"
		for k, v := range map[string]string{"NEBULA_MKDIR_FAIL": "创建 nginx 配置目录失败", "NEBULA_BACKUP_FAIL": "备份原配置失败", "NEBULA_INSTALL_FAIL": "写入站点配置失败", "NEBULA_LINK_FAIL": "更新 sites-enabled 链接失败"} {
			if markers[k] == "1" {
				msg = v
			}
		}
		return nil, &OpError{Status: 502, Msg: msg, Details: strings.TrimSpace(res.Stderr)}
	}
	out := &SaveSiteResult{
		Tested:   true,
		Reloaded: markers["NEBULA_RELOADED"] == "1",
		Backup:   strings.TrimSpace(markers["NEBULA_BACKUP"]),
	}
	sites, lerr := listSitesInternal(r)
	if lerr == nil {
		for _, s := range sites {
			if s.Scope == scope && s.Name == base {
				out.Site = *s
				break
			}
		}
	}
	return out, nil
}

func extractFailedTestOutput(stdout string) string {
	// Output produced by the failing `nginx -t` is everything in the body that
	// is not a marker line; keep the final lines up to NEBULA_TEST_FAIL.
	idx := strings.Index(stdout, "NEBULA_TEST_FAIL")
	if idx < 0 {
		return ""
	}
	before := stdout[:idx]
	body, _, _ := splitOutput(before)
	return bodyTrimmed(body)
}

func extractReloadOutput(stdout string) string {
	idx := strings.Index(stdout, "NEBULA_RELOAD_FAIL")
	if idx < 0 {
		return ""
	}
	parts := strings.Split(stdout[:idx], "NEBULA_RELOADED=")
	tail := parts[len(parts)-1]
	body, _, _ := splitOutput(tail)
	return bodyTrimmed(body)
}

// ToggleSiteParams is the input to ToggleSite.
type ToggleSiteParams struct {
	Scope   string
	Name    string
	Enabled bool
	Reload  bool
}

// ToggleSite enables or disables a site, rolling back on nginx -t failure.
func ToggleSite(r Runner, p ToggleSiteParams) (*SaveSiteResult, error) {
	scope, err := NormalizeScope(p.Scope)
	if err != nil {
		return nil, errBad(err.Error())
	}
	base, err := ValidateSiteName(scope, p.Name)
	if err != nil {
		return nil, errBad(err.Error())
	}
	cmd := buildSiteToggleScript(siteToggleParams{Scope: scope, Name: base, Enabled: p.Enabled, Reload: p.Reload})
	res, err := execChecked(r, cmd, nil, 40*time.Second)
	if err != nil {
		return nil, err
	}
	_, markers, _ := splitOutput(res.Stdout)
	if res.Code != 0 || markers["NEBULA_OK"] != "1" {
		if markers["NEBULA_NOTFOUND"] == "1" {
			return nil, errNotFound("站点不存在：" + base)
		}
		if markers["NEBULA_TEST_FAIL"] == "1" {
			return nil, errTestFail(extractFailedTestOutput(res.Stdout))
		}
		if markers["NEBULA_RELOAD_FAIL"] == "1" {
			return nil, &OpError{Status: 400, Msg: "站点状态已更新，但 nginx 重载失败", Details: extractReloadOutput(res.Stdout)}
		}
		return nil, &OpError{Status: 502, Msg: "切换站点启用状态失败", Details: strings.TrimSpace(res.Stderr)}
	}
	out := &SaveSiteResult{Tested: true, Reloaded: markers["NEBULA_RELOADED"] == "1"}
	sites, lerr := listSitesInternal(r)
	if lerr == nil {
		for _, s := range sites {
			if s.Scope == scope && s.Name == base {
				out.Site = *s
				break
			}
		}
	}
	return out, nil
}

// DeleteSiteParams is the input to DeleteSite.
type DeleteSiteParams struct {
	Scope  string
	Name   string
	Reload bool
}

// DeleteSiteResult is the output of DeleteSite.
type DeleteSiteResult struct {
	OK       bool   `json:"ok"`
	Deleted  string `json:"deleted"`
	Backup   string `json:"backup,omitempty"`
	Reloaded bool   `json:"reloaded"`
}

// DeleteSite removes a site (and its enabled link/disabled variant) with backup.
func DeleteSite(r Runner, p DeleteSiteParams) (*DeleteSiteResult, error) {
	scope, err := NormalizeScope(p.Scope)
	if err != nil {
		return nil, errBad(err.Error())
	}
	base, err := ValidateSiteName(scope, p.Name)
	if err != nil {
		return nil, errBad(err.Error())
	}
	cmd := buildSiteDeleteScript(siteDeleteParams{Scope: scope, Name: base, Reload: p.Reload})
	res, err := execChecked(r, cmd, nil, 40*time.Second)
	if err != nil {
		return nil, err
	}
	_, markers, _ := splitOutput(res.Stdout)
	if res.Code != 0 || markers["NEBULA_OK"] != "1" {
		if markers["NEBULA_NOTFOUND"] == "1" {
			return nil, errNotFound("站点不存在：" + base)
		}
		if markers["NEBULA_TEST_FAIL"] == "1" {
			return nil, errTestFail(extractFailedTestOutput(res.Stdout))
		}
		if markers["NEBULA_RELOAD_FAIL"] == "1" {
			return nil, &OpError{Status: 400, Msg: "站点已删除并通过校验，但 nginx 重载失败", Details: extractReloadOutput(res.Stdout)}
		}
		msg := "删除站点失败"
		for _, k := range []string{"NEBULA_BACKUP_FAIL", "NEBULA_LINK_FAIL", "NEBULA_MOVE_FAIL"} {
			if markers[k] == "1" {
				msg = "删除站点失败（备份或文件操作失败）"
			}
		}
		return nil, &OpError{Status: 502, Msg: msg, Details: strings.TrimSpace(res.Stderr)}
	}
	return &DeleteSiteResult{
		OK:       true,
		Deleted:  base,
		Backup:   strings.TrimSpace(markers["NEBULA_BACKUP"]),
		Reloaded: markers["NEBULA_RELOADED"] == "1",
	}, nil
}

/* ------------------------------ config ------------------------------ */

// ConfigResult is the response of GET /config.
type ConfigResult struct {
	Path    string   `json:"path"`
	Content string   `json:"content"`
	Backups []string `json:"backups,omitempty"`
}

// GetConfig reads /etc/nginx/nginx.conf and lists recent backups.
func GetConfig(r Runner) (*ConfigResult, error) {
	res, err := execChecked(r, configReadScript, nil, 25*time.Second)
	if err != nil {
		return nil, err
	}
	_, markers, _ := splitOutput(res.Stdout)
	if markers["NEBULA_NOTFOUND"] == "1" {
		return nil, errNotFound("未找到 /etc/nginx/nginx.conf，请确认已安装 nginx")
	}
	if res.Code != 0 {
		return nil, &OpError{Status: 502, Msg: "读取 nginx.conf 失败", Details: strings.TrimSpace(res.Stdout + res.Stderr)}
	}
	b64 := strings.Join(strings.Fields(sectionBetween(res.Stdout, "NEBULA_CONTENT_BEGIN", "NEBULA_CONTENT_END")), "")
	content, derr := decodeBase64(b64)
	if derr != nil {
		return nil, &OpError{Status: 502, Msg: "解析 nginx.conf 内容失败"}
	}
	backups := []string{}
	for _, line := range strings.Split(sectionBetween(res.Stdout, "NEBULA_BACKUPS_BEGIN", "NEBULA_BACKUPS_END"), "\n") {
		line = strings.TrimSpace(line)
		if line != "" && !strings.HasPrefix(line, "NEBULA_") {
			backups = append(backups, line)
		}
	}
	return &ConfigResult{Path: nginxConfPath, Content: content, Backups: backups}, nil
}

// SaveConfigResult is the response of POST /config/save.
type SaveConfigResult struct {
	OK       bool   `json:"ok"`
	Tested   bool   `json:"tested"`
	Reloaded bool   `json:"reloaded"`
	Backup   string `json:"backup,omitempty"`
}

// SaveConfig writes nginx.conf with backup, validation and rollback.
func SaveConfig(r Runner, content string, reload bool) (*SaveConfigResult, error) {
	if strings.TrimSpace(content) == "" {
		return nil, errBad("配置内容不能为空")
	}
	if len(content) > maxConfigBytes {
		return nil, errBad("配置内容过大（上限 256KB）")
	}
	if strings.ContainsRune(content, 0) {
		return nil, errBad("配置内容包含非法空字节")
	}
	tmp := fmt.Sprintf("/tmp/nebula-nginx-main-%d.conf.tmp", time.Now().UnixNano())
	if err := writeTempFile(r, tmp, content); err != nil {
		return nil, err
	}
	res, err := execChecked(r, buildConfigSaveScript(tmp, reload), nil, 40*time.Second)
	if err != nil {
		cleanupTempFile(r, tmp)
		return nil, err
	}
	_, markers, _ := splitOutput(res.Stdout)
	if res.Code != 0 || markers["NEBULA_OK"] != "1" {
		if markers["NEBULA_TEST_FAIL"] == "1" {
			return nil, errTestFail(extractFailedTestOutput(res.Stdout))
		}
		if markers["NEBULA_RELOAD_FAIL"] == "1" {
			return nil, &OpError{Status: 400, Msg: "主配置已保存并通过校验，但 nginx 重载失败", Details: extractReloadOutput(res.Stdout)}
		}
		return nil, &OpError{Status: 502, Msg: "保存 nginx.conf 失败", Details: strings.TrimSpace(res.Stderr)}
	}
	return &SaveConfigResult{
		OK:       true,
		Tested:   true,
		Reloaded: markers["NEBULA_RELOADED"] == "1",
		Backup:   strings.TrimSpace(markers["NEBULA_BACKUP"]),
	}, nil
}

/* ------------------------------ logs ------------------------------ */

// LogsResult is the response of GET /logs.
type LogsResult struct {
	Type      string   `json:"type"`
	Path      string   `json:"path"`
	Lines     []string `json:"lines"`
	Available bool     `json:"available"`
	Error     string   `json:"error,omitempty"`
}

// ResolveLogPaths parses nginx.conf (best effort) to find custom access_log /
// error_log paths, falling back to the distro defaults.
func ResolveLogPaths(cfgContent string) (accessPath, errorPath string) {
	accessPath, errorPath = defaultAccessLog, defaultErrorLog
	parsed := ParseConfig(cfgContent)
	if len(parsed.AccessLogs) > 0 {
		accessPath = parsed.AccessLogs[0]
	}
	if len(parsed.ErrorLogs) > 0 {
		errorPath = parsed.ErrorLogs[0]
	}
	return
}

// GetLogs tails access/error log lines from the host.
func GetLogs(r Runner, typ string, lines int, cfgContent string) (*LogsResult, error) {
	if typ == "" {
		typ = "access"
	}
	if typ != "access" && typ != "error" {
		return nil, errBad("不支持的日志类型：" + typ + "（仅支持 access 或 error）")
	}
	if lines <= 0 {
		lines = 200
	}
	if lines > 1000 {
		lines = 1000
	}
	accessPath, errorPath := ResolveLogPaths(cfgContent)
	path := accessPath
	if typ == "error" {
		path = errorPath
	}
	if !validAbsPath(path) {
		path = defaultAccessLog
		if typ == "error" {
			path = defaultErrorLog
		}
	}
	res, err := execChecked(r, buildLogsScript(path, lines), nil, 25*time.Second)
	if err != nil {
		return nil, err
	}
	out := &LogsResult{Type: typ, Path: path, Lines: []string{}}
	if strings.Contains(res.Stdout, "NEBULA_LOG_MISSING") {
		out.Available = false
		out.Error = "日志文件不存在：" + path
		return out, nil
	}
	if res.Code != 0 {
		out.Available = false
		out.Error = strings.TrimSpace(res.Stderr + res.Stdout)
		if out.Error == "" {
			out.Error = "读取日志失败（退出码非 0）"
		}
		// Keep path from output when present.
		if p := strings.TrimSpace(sectionBetween(res.Stdout, "NEBULA_LOG_PATH_BEGIN", "NEBULA_LOG_PATH_END")); p != "" {
			out.Path = p
		}
		return out, nil
	}
	out.Available = true
	body := sectionBetween(res.Stdout, "NEBULA_LOG_PATH_END", "")
	body = strings.TrimPrefix(body, "\n")
	body = strings.TrimRight(body, "\n")
	if body == "" {
		out.Lines = []string{}
	} else {
		out.Lines = strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n")
	}
	return out, nil
}

/* ------------------------------ upstreams ------------------------------ */

// UpstreamListResult is the response of GET /upstreams.
type UpstreamListResult struct {
	Upstreams []Upstream `json:"upstreams"`
}

// GetUpstreams aggregates upstream blocks from all site files and nginx.conf.
func GetUpstreams(r Runner, cfgContent string) (*UpstreamListResult, error) {
	out := []Upstream{}
	seen := map[string]bool{}
	add := func(u Upstream, site string) {
		cp := u
		cp.Site = site
		if cp.Servers == nil {
			cp.Servers = []UpstreamServer{}
		}
		key := site + "\x00" + cp.Name
		if seen[key] {
			return
		}
		seen[key] = true
		out = append(out, cp)
	}
	sites, err := listSitesInternal(r)
	if err != nil {
		return nil, err
	}
	for _, s := range sites {
		if s.parsed == nil {
			continue
		}
		for _, u := range s.parsed.Upstreams {
			add(u, s.Name)
		}
	}
	if cfgContent != "" {
		for _, u := range ParseUpstreams(cfgContent) {
			add(u, "nginx.conf")
		}
	}
	return &UpstreamListResult{Upstreams: out}, nil
}

/* ------------------------------ templates ------------------------------ */

// SiteTemplate is a starter configuration shown in the new-site dialog.
type SiteTemplate struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Hint    string `json:"hint"`
	Content string `json:"content"`
}

// SiteTemplates returns the built-in starter templates.
func SiteTemplates() []SiteTemplate {
	return []SiteTemplate{
		{
			ID:    "static",
			Label: "静态站点",
			Hint:  "托管静态文件目录，请替换域名、端口与 root 路径。",
			Content: "# 静态站点示例：请按需替换 server_name、listen 与 root 路径\n" +
				"server {\n" +
				"    listen 80;\n" +
				"    server_name example.com www.example.com;\n" +
				"\n" +
				"    root /var/www/example;\n" +
				"    index index.html index.htm;\n" +
				"\n" +
				"    location / {\n" +
				"        try_files $uri $uri/ =404;\n" +
				"    }\n" +
				"\n" +
				"    location ~* \\.(css|js|png|jpg|jpeg|gif|ico|svg|woff2?)$ {\n" +
				"        expires 7d;\n" +
				"        add_header Cache-Control \"public\";\n" +
				"    }\n" +
				"}\n",
		},
		{
			ID:    "proxy",
			Label: "反向代理",
			Hint:  "将请求转发到上游应用（请替换域名、端口与后端地址）。",
			Content: "# 反向代理示例：请按需替换 server_name、listen 与 proxy_pass 地址\n" +
				"server {\n" +
				"    listen 80;\n" +
				"    server_name app.example.com;\n" +
				"\n" +
				"    location / {\n" +
				"        proxy_pass http://127.0.0.1:3000;\n" +
				"        proxy_http_version 1.1;\n" +
				"        proxy_set_header Host $host;\n" +
				"        proxy_set_header X-Real-IP $remote_addr;\n" +
				"        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n" +
				"        proxy_set_header X-Forwarded-Proto $scheme;\n" +
				"        proxy_set_header Upgrade $http_upgrade;\n" +
				"        proxy_set_header Connection \"upgrade\";\n" +
				"        proxy_read_timeout 60s;\n" +
				"    }\n" +
				"}\n",
		},
		{
			ID:    "https",
			Label: "HTTPS 站点",
			Hint:  "启用 TLS 并 301 跳转 HTTP → HTTPS；请替换域名与证书路径。",
			Content: "# HTTPS 站点示例：请替换域名与 ssl_certificate / ssl_certificate_key 路径\n" +
				"server {\n" +
				"    listen 80;\n" +
				"    server_name secure.example.com;\n" +
				"    return 301 https://$host$request_uri;\n" +
				"}\n" +
				"\n" +
				"server {\n" +
				"    listen 443 ssl;\n" +
				"    server_name secure.example.com;\n" +
				"\n" +
				"    ssl_certificate /etc/ssl/certs/example.crt;\n" +
				"    ssl_certificate_key /etc/ssl/private/example.key;\n" +
				"    ssl_protocols TLSv1.2 TLSv1.3;\n" +
				"    ssl_ciphers HIGH:!aNULL:!MD5;\n" +
				"\n" +
				"    location / {\n" +
				"        proxy_pass http://127.0.0.1:3000;\n" +
				"        proxy_set_header Host $host;\n" +
				"        proxy_set_header X-Forwarded-Proto $scheme;\n" +
				"    }\n" +
				"}\n",
		},
		{
			ID:    "redirect",
			Label: "重定向 301",
			Hint:  "将旧域名永久重定向到新地址；请替换域名与目标地址。",
			Content: "# 301 重定向示例：请按需替换 server_name 与目标地址\n" +
				"server {\n" +
				"    listen 80;\n" +
				"    server_name old.example.com;\n" +
				"    return 301 https://new.example.com$request_uri;\n" +
				"}\n",
		},
		{
			ID:    "upstream",
			Label: "负载均衡 upstream",
			Hint:  "多后端负载均衡；请替换 upstream 名称、后端地址与域名。",
			Content: "# 负载均衡示例：请按需替换 upstream 名称、后端地址与域名\n" +
				"upstream backend_pool {\n" +
				"    server 127.0.0.1:3001 weight=3;\n" +
				"    server 127.0.0.1:3002 weight=1;\n" +
				"    server 127.0.0.1:3003 backup;\n" +
				"    keepalive 16;\n" +
				"}\n" +
				"\n" +
				"server {\n" +
				"    listen 80;\n" +
				"    server_name lb.example.com;\n" +
				"\n" +
				"    location / {\n" +
				"        proxy_pass http://backend_pool;\n" +
				"        proxy_http_version 1.1;\n" +
				"        proxy_set_header Host $host;\n" +
				"        proxy_set_header X-Real-IP $remote_addr;\n" +
				"        proxy_set_header Connection \"\";\n" +
				"    }\n" +
				"}\n",
		},
	}
}
