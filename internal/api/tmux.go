package api

import (
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/installer"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

/*
 * tmux 快捷操作 API
 *   GET  /api/tmux/session?hostId=  (别名 GET /api/tmux/status) — 检测远端 tmux 与运行中的会话
 *   POST /api/tmux/sessions         {hostId, name, command?}    — 后台创建 detached 会话
 *   POST /api/tmux/kill             {hostId, name}              — 结束会话
 *
 * 安全约束：
 *   - 会话名仅允许 [A-Za-z0-9_-]{1,32}（白名单正则 + 最大长度）
 *   - 所有进入远端 shell 的参数均经过 installer.Quote 单引号转义
 *   - 远端执行不依赖交互式 PATH（显式补充常见 PATH）
 */

const (
	tmuxNameMaxLen      = 32
	tmuxCommandMaxLen   = 512
	tmuxStatusCacheTTL  = 3 * time.Second
	tmuxExecTimeout     = 12 * time.Second
	tmuxConnectTimeout  = 8 * time.Second
	tmuxOutputMaxBytes  = 256 * 1024
	tmuxMissingMarker   = "NEBULA_TMUX_MISSING"
	tmuxInstalledMarker = "NEBULA_TMUX_INSTALLED"
)

// tmuxPathPrefix ensures tmux is discoverable in non-interactive SSH shells.
const tmuxPathPrefix = `export PATH="$HOME/.local/bin:$HOME/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; `

// 免于被误解析为会话名的字段（防御性，虽已用 \t 分隔 + 严格校验）。
var tmuxSessionNameRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)

// TmuxSession 描述一个运行中的 tmux 会话。
type TmuxSession struct {
	Name     string `json:"name"`
	Windows  int    `json:"windows"`
	Attached int    `json:"attached"`
	Created  int64  `json:"created"`
	Activity int64  `json:"activity"`
}

// TmuxStatus 是 GET /api/tmux/session 的响应。
type TmuxStatus struct {
	HostID    string        `json:"hostId"`
	Installed bool          `json:"installed"`
	Version   string        `json:"version,omitempty"`
	Sessions  []TmuxSession `json:"sessions"`
}

type tmuxCacheEntry struct {
	at     time.Time
	status TmuxStatus
}

var (
	tmuxStatusCacheMu sync.Mutex
	tmuxStatusCache   = map[string]tmuxCacheEntry{}
)

func tmuxCacheKey(s *Server, hostID string) string {
	dataDir := ""
	if s != nil && s.Cfg != nil {
		dataDir = s.Cfg.DataDir
	}
	return dataDir + "|" + hostID
}

func getCachedTmuxStatus(s *Server, hostID string) (TmuxStatus, bool) {
	tmuxStatusCacheMu.Lock()
	defer tmuxStatusCacheMu.Unlock()
	entry, ok := tmuxStatusCache[tmuxCacheKey(s, hostID)]
	if !ok || time.Since(entry.at) > tmuxStatusCacheTTL {
		return TmuxStatus{}, false
	}
	return cloneTmuxStatus(entry.status), true
}

func setCachedTmuxStatus(s *Server, hostID string, status TmuxStatus) {
	tmuxStatusCacheMu.Lock()
	defer tmuxStatusCacheMu.Unlock()
	tmuxStatusCache[tmuxCacheKey(s, hostID)] = tmuxCacheEntry{at: time.Now(), status: cloneTmuxStatus(status)}
}

func invalidateTmuxStatus(s *Server, hostID string) {
	tmuxStatusCacheMu.Lock()
	defer tmuxStatusCacheMu.Unlock()
	delete(tmuxStatusCache, tmuxCacheKey(s, hostID))
}

func cloneTmuxStatus(st TmuxStatus) TmuxStatus {
	out := st
	out.Sessions = make([]TmuxSession, len(st.Sessions))
	copy(out.Sessions, st.Sessions)
	return out
}

/* ---------------- validation / quoting ---------------- */

// ValidTmuxSessionName 校验会话名白名单：字母、数字、下划线、连字符，长度 1–32。
func ValidTmuxSessionName(name string) bool {
	return tmuxSessionNameRe.MatchString(name)
}

// validateTmuxCommand 校验可选初始命令：禁止控制字符（含换行/NUL），限制长度。
func validateTmuxCommand(cmd string) error {
	if len(cmd) > tmuxCommandMaxLen {
		return fmt.Errorf("初始命令过长（最多 %d 个字符）", tmuxCommandMaxLen)
	}
	for _, r := range cmd {
		if r < 0x20 || r == 0x7f {
			return fmt.Errorf("初始命令包含非法控制字符")
		}
	}
	return nil
}

// tmuxQuote wraps value in single quotes for POSIX shells.
func tmuxQuote(value string) string {
	return installer.Quote(value)
}

// buildTmuxStatusCommand 生成远端检测脚本：一次 SSH 往返返回安装状态、版本与会话列表。
func buildTmuxStatusCommand() string {
	format := "#{session_name}\t#{session_windows}\t#{session_created}\t#{session_attached}\t#{session_activity}"
	return tmuxPathPrefix +
		`if command -v tmux >/dev/null 2>&1; then ` +
		`echo ` + tmuxInstalledMarker + `; ` +
		`tmux -V 2>/dev/null || true; ` +
		`tmux list-sessions -F '` + format + `' 2>/dev/null || true; ` +
		`else echo ` + tmuxMissingMarker + `; fi`
}

// parseTmuxSessionLine 解析单行 list-sessions 输出；格式不符返回 false。
func parseTmuxSessionLine(line string) (TmuxSession, bool) {
	line = strings.TrimRight(line, "\r")
	if line == "" {
		return TmuxSession{}, false
	}
	fields := strings.Split(line, "\t")
	if len(fields) != 5 {
		return TmuxSession{}, false
	}
	name := strings.TrimSpace(fields[0])
	if name == "" {
		return TmuxSession{}, false
	}
	windows, err := strconv.Atoi(strings.TrimSpace(fields[1]))
	if err != nil {
		return TmuxSession{}, false
	}
	created, _ := strconv.ParseInt(strings.TrimSpace(fields[2]), 10, 64)
	attached, err := strconv.Atoi(strings.TrimSpace(fields[3]))
	if err != nil {
		attached = 0
	}
	activity, _ := strconv.ParseInt(strings.TrimSpace(fields[4]), 10, 64)
	return TmuxSession{Name: name, Windows: windows, Attached: attached, Created: created, Activity: activity}, true
}

// parseTmuxStatusOutput 解析 buildTmuxStatusCommand 的输出，容错处理混合 stdout/stderr 文本。
func parseTmuxStatusOutput(hostID, raw string) TmuxStatus {
	status := TmuxStatus{HostID: hostID, Sessions: []TmuxSession{}}
	var versionSet bool
	for _, line := range strings.Split(raw, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if trimmed == tmuxMissingMarker {
			return TmuxStatus{HostID: hostID, Installed: false, Sessions: []TmuxSession{}}
		}
		if trimmed == tmuxInstalledMarker {
			status.Installed = true
			continue
		}
		if !status.Installed {
			continue
		}
		if sess, ok := parseTmuxSessionLine(line); ok {
			status.Sessions = append(status.Sessions, sess)
			continue
		}
		// 安装标记后的第一行非会话输出视为 tmux -V 的版本信息
		if !versionSet {
			status.Version = trimmed
			versionSet = true
		}
	}
	if !status.Installed {
		// 未看到任何标记：保守地视为未安装，但保留原始错误提示为空，由上层决定是否报错
		status.Installed = false
		status.Sessions = []TmuxSession{}
	}
	return status
}

/* ---------------- HTTP handlers ---------------- */

func (s *Server) tmuxRequireHostID(w http.ResponseWriter, raw string) string {
	id := strings.TrimSpace(raw)
	if id == "" {
		writeErr(w, 400, "缺少 hostId 参数")
		return ""
	}
	return id
}

func (s *Server) tmuxLoadHost(w http.ResponseWriter, hostID string) *tmuxHostInfo {
	host, err := s.DB.GetHostPublic(hostID)
	if err != nil {
		writeErr(w, 500, "读取主机失败")
		return nil
	}
	if host == nil {
		writeErr(w, 404, "主机不存在，请刷新主机列表后重试")
		return nil
	}
	return &tmuxHostInfo{ID: host.ID, Name: host.Name, Username: host.Username, Host: host.Host, Port: host.Port}
}

type tmuxHostInfo struct {
	ID       string
	Name     string
	Username string
	Host     string
	Port     int
}

func (s *Server) tmuxDialError(w http.ResponseWriter, host *tmuxHostInfo, err error) {
	writeErr(w, 502, fmt.Sprintf("无法通过 SSH 连接主机「%s」（%s@%s:%d）：%s", host.Name, host.Username, host.Host, host.Port, err.Error()))
}

// handleTmuxSession GET /api/tmux/session?hostId=...&refresh=1
func (s *Server) handleTmuxSession(w http.ResponseWriter, r *http.Request) {
	hostID := s.tmuxRequireHostID(w, r.URL.Query().Get("hostId"))
	if hostID == "" {
		return
	}
	refresh := r.URL.Query().Get("refresh") == "1" || r.URL.Query().Get("refresh") == "true"
	if !refresh {
		if cached, ok := getCachedTmuxStatus(s, hostID); ok {
			writeJSON(w, 200, cached)
			return
		}
	}
	host := s.tmuxLoadHost(w, hostID)
	if host == nil {
		return
	}
	var res sshpkg.ExecResult
	err := s.WithHostSSH(hostID, tmuxConnectTimeout, func(conn *sshpkg.Conn) error {
		var xerr error
		res, xerr = conn.Exec(buildTmuxStatusCommand(), tmuxExecTimeout, tmuxOutputMaxBytes)
		return xerr
	})
	if err != nil {
		if isTmuxConnErr(err) {
			s.tmuxDialError(w, host, err)
			return
		}
		writeErr(w, 502, fmt.Sprintf("检测 tmux 失败：%s", err.Error()))
		return
	}
	raw := res.Stdout
	if !strings.Contains(raw, tmuxInstalledMarker) && !strings.Contains(raw, tmuxMissingMarker) {
		// 命令异常结束且无标记：结合 stderr 返回错误
		msg := strings.TrimSpace(res.Stderr)
		if msg == "" {
			msg = "远端未返回检测结果"
		}
		writeErr(w, 502, fmt.Sprintf("检测 tmux 失败：%s", msg))
		return
	}
	status := parseTmuxStatusOutput(hostID, raw)
	setCachedTmuxStatus(s, hostID, status)
	writeJSON(w, 200, status)
}

type tmuxCreateSessionRequest struct {
	HostID  string `json:"hostId"`
	Name    string `json:"name"`
	Command string `json:"command"`
}

// handleTmuxCreateSession POST /api/tmux/sessions {hostId, name, command?}
// 在远端后台创建 detached tmux 会话（tmux new-session -d -s <name> [command]）。
func (s *Server) handleTmuxCreateSession(w http.ResponseWriter, r *http.Request) {
	var in tmuxCreateSessionRequest
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	in.HostID = strings.TrimSpace(in.HostID)
	in.Name = strings.TrimSpace(in.Name)
	in.Command = strings.TrimSpace(in.Command)
	if in.HostID == "" {
		writeErr(w, 400, "缺少 hostId 参数")
		return
	}
	if !ValidTmuxSessionName(in.Name) {
		writeErr(w, 400, "会话名称无效：仅允许字母、数字、下划线和连字符，长度 1–32")
		return
	}
	if in.Command != "" {
		if err := validateTmuxCommand(in.Command); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
	}
	host := s.tmuxLoadHost(w, in.HostID)
	if host == nil {
		return
	}
	createCmd := tmuxPathPrefix +
		`if ! command -v tmux >/dev/null 2>&1; then echo ` + tmuxMissingMarker + `; exit 127; fi; ` +
		`tmux new-session -d -s ` + tmuxQuote(in.Name)
	if in.Command != "" {
		createCmd += ` ` + tmuxQuote(in.Command)
	}
	createCmd += ` 2>&1`
	var res sshpkg.ExecResult
	var sessions []TmuxSession
	err := s.WithHostSSH(host.ID, tmuxConnectTimeout, func(conn *sshpkg.Conn) error {
		var xerr error
		res, xerr = conn.Exec(createCmd, tmuxExecTimeout, 64*1024)
		if xerr != nil {
			return xerr
		}
		// Best-effort list refresh on the same connection.
		if listRes, lerr := conn.Exec(buildTmuxStatusCommand(), tmuxExecTimeout, tmuxOutputMaxBytes); lerr == nil {
			sessions = parseTmuxStatusOutput(host.ID, listRes.Stdout).Sessions
		}
		return nil
	})
	if err != nil {
		if isTmuxConnErr(err) {
			s.tmuxDialError(w, host, err)
			return
		}
		writeErr(w, 502, fmt.Sprintf("创建 tmux 会话失败：%s", err.Error()))
		return
	}
	out := strings.TrimSpace(res.Stdout + "\n" + res.Stderr)
	lower := strings.ToLower(out)
	if strings.Contains(out, tmuxMissingMarker) || res.Code == 127 || strings.Contains(lower, "command not found") || strings.Contains(lower, "tmux: not found") {
		writeErr(w, 400, "远端主机未安装 tmux，请先在软件中心安装")
		return
	}
	if strings.Contains(lower, "duplicate session") || strings.Contains(out, "已存在") {
		writeErr(w, 409, fmt.Sprintf("tmux 会话「%s」已存在", in.Name))
		return
	}
	if res.Code != 0 {
		if out == "" {
			out = "未知错误"
		}
		writeErr(w, 502, fmt.Sprintf("创建 tmux 会话失败：%s", truncateTmuxMsg(out, 200)))
		return
	}

	// 读取最新会话列表（失败时返回空列表，不影响创建成功结果）
	if sessions == nil {
		sessions = []TmuxSession{}
	}
	invalidateTmuxStatus(s, host.ID)
	meta := map[string]any{"tmux": true, "name": in.Name}
	if in.Command != "" {
		meta["command"] = in.Command
	}
	s.audit("session", fmt.Sprintf("创建 tmux 会话「%s」", in.Name), host.ID, host.Name, meta)
	writeJSON(w, 200, map[string]any{"ok": true, "name": in.Name, "sessions": sessions})
}

type tmuxKillRequest struct {
	HostID string `json:"hostId"`
	Name   string `json:"name"`
}

// handleTmuxKillSession POST /api/tmux/kill {hostId, name}
func (s *Server) handleTmuxKillSession(w http.ResponseWriter, r *http.Request) {
	var in tmuxKillRequest
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	in.HostID = strings.TrimSpace(in.HostID)
	in.Name = strings.TrimSpace(in.Name)
	if in.HostID == "" {
		writeErr(w, 400, "缺少 hostId 参数")
		return
	}
	if !ValidTmuxSessionName(in.Name) {
		writeErr(w, 400, "会话名称无效：仅允许字母、数字、下划线和连字符，长度 1–32")
		return
	}
	host := s.tmuxLoadHost(w, in.HostID)
	if host == nil {
		return
	}
	killCmd := tmuxPathPrefix +
		`if ! command -v tmux >/dev/null 2>&1; then echo ` + tmuxMissingMarker + `; exit 127; fi; ` +
		`tmux kill-session -t ` + tmuxQuote(in.Name) + ` 2>&1`
	var res sshpkg.ExecResult
	err := s.WithHostSSH(host.ID, tmuxConnectTimeout, func(conn *sshpkg.Conn) error {
		var xerr error
		res, xerr = conn.Exec(killCmd, tmuxExecTimeout, 64*1024)
		return xerr
	})
	if err != nil {
		if isTmuxConnErr(err) {
			s.tmuxDialError(w, host, err)
			return
		}
		writeErr(w, 502, fmt.Sprintf("结束 tmux 会话失败：%s", err.Error()))
		return
	}
	out := strings.TrimSpace(res.Stdout + "\n" + res.Stderr)
	lower := strings.ToLower(out)
	if strings.Contains(out, tmuxMissingMarker) || res.Code == 127 {
		writeErr(w, 400, "远端主机未安装 tmux，请先在软件中心安装")
		return
	}
	if strings.Contains(lower, "can't find session") || strings.Contains(lower, "no server running") || strings.Contains(lower, "session not found") {
		writeErr(w, 404, fmt.Sprintf("tmux 会话「%s」不存在或已结束", in.Name))
		return
	}
	if res.Code != 0 {
		if out == "" {
			out = "未知错误"
		}
		writeErr(w, 502, fmt.Sprintf("结束 tmux 会话失败：%s", truncateTmuxMsg(out, 200)))
		return
	}
	invalidateTmuxStatus(s, host.ID)
	s.audit("session", fmt.Sprintf("结束 tmux 会话「%s」", in.Name), host.ID, host.Name, map[string]any{"tmux": true, "name": in.Name})
	writeJSON(w, 200, map[string]any{"ok": true, "name": in.Name})
}

func truncateTmuxMsg(s string, max int) string {
	s = strings.Join(strings.Fields(strings.ReplaceAll(s, "\n", " ")), " ")
	if len(s) > max {
		return s[:max] + "…"
	}
	return s
}

// isTmuxConnErr reports whether err came from resolving host credentials or
// dialing/borrowing the SSH connection rather than from remote command failure.
func isTmuxConnErr(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "主机不存在") || strings.Contains(msg, "该主机未保存") ||
		strings.Contains(msg, "认证失败") || strings.Contains(msg, "连接被拒绝") ||
		strings.Contains(msg, "连接超时") || strings.Contains(msg, "无法解析主机") ||
		strings.Contains(msg, "主机不可达") || strings.Contains(msg, "连接被远端重置") ||
		strings.Contains(msg, "SSH 连接池") || strings.Contains(msg, "私钥格式")
}
