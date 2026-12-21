package api

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/sshpkg"
	"github.com/nebula-console/nebula/internal/store"
)

/* ---------------- hosts ---------------- */

func (s *Server) handleListHosts(w http.ResponseWriter, r *http.Request) {
	list, err := s.DB.ListHosts()
	if err != nil {
		writeErr(w, 500, "读取主机列表失败")
		return
	}
	if list == nil {
		list = []models.HostPublic{}
	}
	list = s.decorateHosts(list)
	writeJSON(w, 200, map[string]any{"hosts": list})
}

func (s *Server) handleCreateHost(w http.ResponseWriter, r *http.Request) {
	var in store.HostInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	host, errMsg, errs, err := s.DB.CreateHost(in)
	if err != nil {
		writeErr(w, 500, "创建主机失败")
		return
	}
	if errMsg != "" {
		writeErrWith(w, 400, errMsg, map[string]any{"errors": errs})
		return
	}
	s.audit("host", "新增主机「"+host.Name+"」（"+host.Username+"@"+host.Host+"）", host.ID, host.Name, map[string]any{"port": host.Port, "authType": host.AuthType})
	writeJSON(w, 201, map[string]any{"host": s.decorateHost(host)})
}

func (s *Server) handleGetHost(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	h, err := s.DB.GetHostPublic(id)
	if err != nil {
		writeErr(w, 500, "读取主机失败")
		return
	}
	if h == nil {
		writeErr(w, 404, "主机不存在")
		return
	}
	writeJSON(w, 200, map[string]any{"host": s.decorateHost(h)})
}

func (s *Server) handleUpdateHost(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	var in store.HostInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	prev, _ := s.DB.GetHostPublic(id)
	host, errMsg, errs, status, err := s.DB.UpdateHost(id, in)
	if err != nil {
		writeErr(w, status, "更新主机失败")
		return
	}
	if errMsg != "" {
		writeErrWith(w, status, errMsg, map[string]any{"errors": errs})
		return
	}
	s.audit("host", "编辑主机「"+host.Name+"」", host.ID, host.Name, nil)
	if prev != nil {
		// A changed host/port is a different endpoint: the old fingerprint no longer applies.
		s.hostKeyStaleAfterLocationChange(id, prev.Host, prev.Port, host.Host, host.Port)
	}
	writeJSON(w, 200, map[string]any{"host": s.decorateHost(host)})
}

func (s *Server) handleDeleteHost(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	host, errMsg, status, err := s.DB.DeleteHost(id)
	if err != nil || errMsg != "" {
		writeErr(w, status, errMsg)
		return
	}
	// stop forwards bound to this host
	s.fwd.stopAllForHost(id)
	_ = s.DB.DeleteHostKey(id)
	s.audit("host", "删除主机「"+host.Name+"」", host.ID, host.Name, nil)
	writeJSON(w, 200, map[string]any{"ok": true, "id": id})
}

func (s *Server) handleTestHost(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	existing, err := s.DB.GetHostPublic(id)
	if err != nil {
		writeErr(w, 500, "读取主机失败")
		return
	}
	if existing == nil {
		writeErr(w, 404, "主机不存在")
		return
	}
	rec, err := s.hostCreds(id)
	res := sshpkg.TestResult{}
	if err != nil {
		res = sshpkg.TestResult{OK: false, Error: err.Error()}
	} else {
		opts := sshpkg.DefaultOptions
		opts.ConnectTimeout = 10 * time.Second
		opts.HostKeyPolicy = s.hostKeyPolicy()
		res = sshpkg.TestConnectionWithOptions(rec, opts)
	}
	status := "offline"
	if res.OK {
		status = "online"
	}
	host, _ := s.DB.UpdateHostStatus(id, status, res.Error)
	if host == nil {
		host = existing
	}
	typ := "error"
	msg := "测试连接失败：" + existing.Name + "（" + existing.Username + "@" + existing.Host + "）— " + res.Error
	meta := map[string]any{"latencyMs": res.LatencyMs, "ok": res.OK}
	if res.HostKeyMismatch || res.HostKeyReason != "" {
		typ = "sshkey"
		meta["hostKeyMismatch"] = res.HostKeyMismatch
		meta["hostKeyReason"] = res.HostKeyReason
		meta["expected"] = res.HostKeyExpected
		meta["actual"] = res.HostKeyActual
		msg = "测试连接失败（主机密钥指纹校验）：" + existing.Name + " — " + res.Error
	}
	if res.OK {
		typ = "test"
		msg = "测试连接成功：" + existing.Name + "（" + existing.Username + "@" + existing.Host + ":" + strconv.Itoa(existing.Port) + "，" + strconv.FormatInt(res.LatencyMs, 10) + " ms）"
	}
	s.audit(typ, msg, id, existing.Name, meta)
	out := map[string]any{
		"ok": res.OK, "latencyMs": res.LatencyMs, "error": res.Error, "serverInfo": res.ServerInfo,
		"host": s.decorateHost(host),
	}
	if res.HostKeyMismatch {
		out["hostKeyMismatch"] = true
		out["expected"] = res.HostKeyExpected
		out["actual"] = res.HostKeyActual
		out["hostKeyReason"] = "mismatch"
	} else if res.HostKeyReason == "untrusted" {
		out["hostKeyUntrusted"] = true
		out["hostKeyReason"] = "untrusted"
		out["expected"] = res.HostKeyActual
		out["actual"] = res.HostKeyActual
	}
	writeJSON(w, 200, out)
}

/* ---------------- snippets ---------------- */

func (s *Server) handleListSnippets(w http.ResponseWriter, r *http.Request) {
	list, err := s.DB.ListSnippets()
	if err != nil {
		writeErr(w, 500, "读取快捷命令失败")
		return
	}
	// 合并已启用插件贡献的只读快捷命令（fromPlugin / readOnly 字段）。
	out := make([]any, 0, len(list)+4)
	for _, sn := range list {
		out = append(out, sn)
	}
	for _, ps := range s.pluginSnippetsView() {
		out = append(out, ps)
	}
	writeJSON(w, 200, map[string]any{"snippets": out})
}

// handleGetPluginSnippet returns a single read-only plugin snippet by id.
func (s *Server) handleGetPluginSnippet(w http.ResponseWriter, id string) bool {
	if sn, ok := s.pluginSnippetByID(id); ok {
		writeJSON(w, 200, map[string]any{"snippet": sn})
		return true
	}
	return false
}

func (s *Server) handleCreateSnippet(w http.ResponseWriter, r *http.Request) {
	var in store.SnippetInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	sn, errMsg, status, err := s.DB.CreateSnippet(in)
	if err != nil {
		writeErr(w, 500, "创建快捷命令失败")
		return
	}
	if errMsg != "" {
		writeErr(w, status, errMsg)
		return
	}
	s.audit("snippet", "新建快捷命令「"+sn.Name+"」", "", "", nil)
	writeJSON(w, 201, map[string]any{"snippet": sn})
}

func (s *Server) handleGetSnippet(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	if s.handleGetPluginSnippet(w, id) {
		return
	}
	sn, err := s.DB.GetSnippet(id)
	if err != nil {
		writeErr(w, 500, "读取失败")
		return
	}
	if sn == nil {
		writeErr(w, 404, "快捷命令不存在")
		return
	}
	writeJSON(w, 200, map[string]any{"snippet": sn})
}

func (s *Server) handleUpdateSnippet(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	if s.rejectPluginSnippetMutation(w, id) {
		return
	}
	var in store.SnippetInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	sn, errMsg, status, err := s.DB.UpdateSnippet(id, in)
	if err != nil {
		writeErr(w, 500, "更新快捷命令失败")
		return
	}
	if errMsg != "" {
		writeErr(w, status, errMsg)
		return
	}
	s.audit("snippet", "编辑快捷命令「"+sn.Name+"」", "", "", nil)
	writeJSON(w, 200, map[string]any{"snippet": sn})
}

func (s *Server) handleDeleteSnippet(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	if s.rejectPluginSnippetMutation(w, id) {
		return
	}
	sn, errMsg, status, err := s.DB.DeleteSnippet(id)
	if err != nil {
		writeErr(w, 500, "删除快捷命令失败")
		return
	}
	if errMsg != "" {
		writeErr(w, status, errMsg)
		return
	}
	s.audit("snippet", "删除快捷命令「"+sn.Name+"」", "", "", nil)
	writeJSON(w, 200, map[string]any{"ok": true, "snippet": sn})
}

func (s *Server) handleSeedSnippets(w http.ResponseWriter, r *http.Request) {
	existing, _ := s.DB.ListSnippets()
	haveNames := map[string]bool{}
	haveCmds := map[string]bool{}
	for _, e := range existing {
		haveNames[strings.ToLower(e.Name)] = true
		haveCmds[strings.TrimSpace(e.Command)] = true
	}
	added, skipped := 0, 0
	for _, p := range presetSnippets {
		if haveNames[strings.ToLower(p.Name)] || haveCmds[strings.TrimSpace(p.Command)] {
			skipped++
			continue
		}
		name, cmd, desc, cat, tags := p.Name, p.Command, p.Description, p.Category, p.Tags
		raw, _ := json.Marshal(tags)
		rr := json.RawMessage(raw)
		if _, msg, _, err := s.DB.CreateSnippet(store.SnippetInput{Name: &name, Command: &cmd, Description: &desc, Category: &cat, Tags: &rr}); err == nil && msg == "" {
			added++
			haveNames[strings.ToLower(p.Name)] = true
			haveCmds[strings.TrimSpace(p.Command)] = true
		}
	}
	if added > 0 {
		s.audit("snippet", "加载了 "+strconv.Itoa(added)+" 条示例快捷命令", "", "", map[string]any{"action": "seed", "added": added, "skipped": skipped})
	}
	all, _ := s.DB.ListSnippets()
	writeJSON(w, 200, map[string]any{"ok": true, "added": added, "skipped": skipped, "snippets": all})
}

type presetSnippet struct {
	Name, Command, Description, Category string
	Tags                                 []string
}

var presetSnippets = []presetSnippet{
	{"系统信息", "uname -a", "查看内核与系统架构信息", "系统", []string{"system"}},
	{"磁盘使用", "df -h", "查看各挂载点磁盘使用情况", "系统", []string{"disk"}},
	{"实时进程", "htop", "交互式进程与资源监控", "监控", []string{"process"}},
	{"Docker 容器", "docker ps", "列出运行中的容器", "容器", []string{"docker"}},
	{"PM2 列表", "pm2 list", "查看 PM2 管理的进程", "进程", []string{"pm2"}},
	{"监听端口", "ss -tulpn", "查看本机监听端口", "网络", []string{"network"}},
	{"内存占用 TOP", "ps aux --sort=-%mem | head -n 15", "按内存占用排序前 15 进程", "监控", []string{"process"}},
	{"运行时间", "uptime", "查看负载与运行时长", "系统", []string{"system"}},
	{"最近登录", "last -n 20", "最近 20 条登录记录", "安全", []string{"auth"}},
	{"系统日志", "journalctl -f", "实时跟踪 systemd 日志", "日志", []string{"log"}},
}

/* ---------------- audit ---------------- */

func (s *Server) handleListAudit(w http.ResponseWriter, r *http.Request) {
	limit, _ := strconv.Atoi(queryStr(r, "limit", "50"))
	offset, _ := strconv.Atoi(queryStr(r, "offset", "0"))
	res := s.DB.ListAudit(store.AuditQuery{Limit: limit, Offset: offset, HostID: queryStr(r, "hostId", ""), Type: queryStr(r, "type", ""), Q: queryStr(r, "q", "")})
	writeJSON(w, 200, res)
}

func (s *Server) handleCreateAudit(w http.ResponseWriter, r *http.Request) {
	var in models.AuditEventInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if strings.TrimSpace(in.Type) == "" || strings.TrimSpace(in.Message) == "" {
		writeErr(w, 400, "type 和 message 为必填项")
		return
	}
	ev := s.DB.AppendAudit(in)
	writeJSON(w, 201, map[string]any{"event": ev})
}

func (s *Server) handleClearAudit(w http.ResponseWriter, r *http.Request) {
	hostID := queryStr(r, "hostId", "")
	removed := s.DB.ClearAudit(hostID)
	msg := "清空全部会话记录"
	if hostID != "" {
		msg = "清空主机 " + hostID + " 的会话记录"
	}
	// Note: clear itself removes audit rows; keep the audit table empty on full clear
	// (existing tests/UI expect cleared list) and record the event in alert logs instead.
	s.fireSystemEvent("audit_clear", msg+"（"+strconv.Itoa(removed)+" 条）", map[string]any{"ip": panelClientIP(r), "removed": removed, "hostId": hostID})
	writeJSON(w, 200, map[string]any{"ok": true, "removed": removed})
}

/* ---------------- sessions ---------------- */

func (s *Server) handleListSessions(w http.ResponseWriter, r *http.Request) {
	limit, _ := strconv.Atoi(queryStr(r, "limit", "100"))
	list, _ := s.DB.ListSessions(limit)
	if list == nil {
		list = []models.SessionSummary{}
	}
	writeJSON(w, 200, map[string]any{"sessions": list, "active": s.wsHub.activeList()})
}

func (s *Server) handleDeleteSession(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	active := s.wsHub.closeSession(id, "管理员终止会话")
	removed, _ := s.DB.DeleteSession(id)
	if !removed && !active {
		writeErr(w, 404, "会话不存在")
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "id": id})
}

func (s *Server) handleSessionLog(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	sess, _ := s.DB.GetSession(id)
	if sess == nil {
		writeErr(w, 404, "会话不存在")
		return
	}
	out, trunc := s.DB.ReadSessionOutput(id)
	if queryStr(r, "download", "") == "1" {
		ended := sess.EndedAt
		if ended == "" {
			ended = "-"
		}
		reason := sess.CloseReason
		if reason == "" {
			reason = "-"
		}
		text := "# NEBULA Console 会话录制日志\n" +
			"# 主机: " + sess.HostName + " (" + sess.Username + "@" + sess.Host + ":" + strconv.Itoa(sess.Port) + ")\n" +
			"# 开始: " + sess.StartedAt + "\n" +
			"# 结束: " + ended + "\n" +
			"# 关闭原因: " + reason + "\n\n" + out
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="session-`+id+`.log"`)
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte(text))
		return
	}
	writeJSON(w, 200, map[string]any{"session": sess, "output": out, "truncated": trunc})
}
