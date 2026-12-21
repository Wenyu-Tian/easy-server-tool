package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/installer"
	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

/* ---------------- GET /api/install/tools ---------------- */

func (s *Server) handleInstallTools(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{
		"tools":      installer.PublicTools(),
		"categories": installer.Categories(),
	})
}

/* ---------------- GET /api/install/versions ---------------- */

func (s *Server) handleInstallVersions(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	host, status, msg := s.requireHostPublic(q.Get("hostId"))
	if status != 0 {
		writeErr(w, status, msg)
		return
	}
	toolID := strings.TrimSpace(q.Get("toolId"))
	if toolID == "" {
		writeErr(w, 400, "缺少 toolId 参数")
		return
	}
	tool := installer.GetTool(toolID)
	if tool == nil {
		writeErr(w, 400, "未知工具：不在允许安装的白名单中")
		return
	}
	refresh := q.Get("refresh") == "1" || strings.EqualFold(q.Get("refresh"), "true")
	var res *installer.VersionsResult
	err := s.WithHostSSH(host.ID, 15*time.Second, func(conn *sshpkg.Conn) error {
		res = installer.QueryVersions(conn, host.ID, tool, refresh)
		return nil
	})
	if err != nil {
		msg := sshpkg.DescribeError(err)
		if err.Error() == "主机不存在" {
			writeErr(w, 404, "主机不存在")
			return
		}
		writeErr(w, 502, "连接主机失败："+msg)
		return
	}
	if qv := strings.TrimSpace(q.Get("q")); qv != "" {
		res.Versions = installer.FilterVersionOptions(res.Versions, qv)
		res.Total = len(res.Versions)
	}
	writeJSON(w, 200, res)
}

/* ---------------- GET|POST /api/install/check ---------------- */

type installCheckRequest struct {
	HostID  any `json:"hostId"`
	ToolIDs any `json:"toolIds"`
}

func (s *Server) requireHostPublic(hostIDRaw any) (*models.HostPublic, int, string) {
	id, _ := hostIDRaw.(string)
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, 400, "缺少 hostId 参数"
	}
	host, err := s.DB.GetHostPublic(id)
	if err != nil {
		return nil, 500, "读取主机失败"
	}
	if host == nil {
		return nil, 404, "主机不存在，请刷新主机列表后重试"
	}
	return host, 0, ""
}

func (s *Server) handleInstallCheck(w http.ResponseWriter, r *http.Request) {
	var hostIDRaw any
	var toolIDs []string
	var hasToolIDs bool

	if r.Method == http.MethodGet {
		hostIDRaw = r.URL.Query().Get("hostId")
		if raw := r.URL.Query().Get("toolIds"); raw != "" {
			// Old route filters invalid IDs silently and falls back to all tools
			// when none remain valid.
			for _, p := range strings.Split(raw, ",") {
				if p != "" && installer.GetTool(p) != nil {
					toolIDs = append(toolIDs, p)
				}
			}
			if len(toolIDs) > 0 {
				hasToolIDs = true
			}
		}
	} else {
		var body installCheckRequest
		if err := readJSONBody(r, &body); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		hostIDRaw = body.HostID
		if arr, ok := body.ToolIDs.([]any); ok {
			hasToolIDs = true
			for _, x := range arr {
				if v, ok := x.(string); ok && installer.GetTool(v) != nil {
					toolIDs = append(toolIDs, v)
				}
			}
			if len(toolIDs) == 0 {
				writeErr(w, 400, "toolIds 不包含任何有效工具 ID")
				return
			}
			if len(toolIDs) > 50 {
				writeErr(w, 400, "单次最多检测 50 个工具")
				return
			}
		}
	}

	host, status, msg := s.requireHostPublic(hostIDRaw)
	if status != 0 {
		writeErr(w, status, msg)
		return
	}

	ids := []string(nil)
	if hasToolIDs {
		ids = toolIDs
	}
	// Reuse a pooled SSH connection; concurrent per-tool exec sessions run as
	// channels on the shared connection.
	var res *installer.CheckResult
	err := s.WithHostSSH(host.ID, 15*time.Second, func(conn *sshpkg.Conn) error {
		var cerr error
		res, cerr = installer.CheckToolsOnConn(conn, ids)
		return cerr
	})
	if err != nil {
		if err.Error() == "主机不存在" || errors.Is(err, installer.ErrHostNotFound) {
			writeErr(w, 404, "主机不存在")
			return
		}
		writeErr(w, 502, sshpkg.DescribeError(err))
		return
	}
	writeJSON(w, 200, map[string]any{
		"hostId":    host.ID,
		"hostName":  host.Name,
		"checks":    res.Checks,
		"platform":  res.Platform,
		"checkedAt": time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
	})
}

/* ---------------- POST /api/install/run ---------------- */

type installRunRequest struct {
	HostID  any    `json:"hostId"`
	ToolID  string `json:"toolId"`
	Version string `json:"version"`
}

type ndjsonWriter struct {
	mu      sync.Mutex
	w       http.ResponseWriter
	flusher http.Flusher
	closed  bool
}

func (n *ndjsonWriter) send(v any) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.closed {
		return
	}
	b, err := json.Marshal(v)
	if err != nil {
		return
	}
	b = append(b, '\n')
	if _, err := n.w.Write(b); err != nil {
		n.closed = true
		return
	}
	if n.flusher != nil {
		n.flusher.Flush()
	}
}

func nowMs() int64 { return time.Now().UnixMilli() }

func collapseWhitespace(s string) string {
	fields := strings.Fields(s)
	return strings.Join(fields, " ")
}

func sliceRunes(s string, max int) string {
	r := []rune(s)
	if len(r) > max {
		return string(r[:max])
	}
	return s
}

func lastLines(s string, n int, sep string) string {
	lines := strings.Split(s, "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, sep)
}

func (s *Server) handleInstallRun(w http.ResponseWriter, r *http.Request) {
	var body installRunRequest
	if err := readJSONBody(r, &body); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	host, status, msg := s.requireHostPublic(body.HostID)
	if status != 0 {
		writeErr(w, status, msg)
		return
	}
	toolID := strings.TrimSpace(body.ToolID)
	tool := installer.GetTool(toolID)
	if tool == nil {
		if s.plugins != nil {
			if v, err := s.plugins.Get(toolID); err == nil {
				_ = v
			}
		}
		writeErr(w, 400, "未知工具：不在允许安装的白名单中（若为已禁用插件贡献的工具，请先在插件管理中启用该插件）")
		return
	}
	versionRequested := strings.TrimSpace(body.Version)
	if err := installer.ValidateVersion(versionRequested); err != nil {
		writeErr(w, 400, err.Error())
		return
	}

	flusher, _ := w.(http.Flusher)
	w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store, no-transform")
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set("Connection", "keep-alive")
	w.WriteHeader(200)
	if flusher != nil {
		flusher.Flush()
	}

	out := &ndjsonWriter{w: w, flusher: flusher}
	hostID := host.ID
	hostName := host.Name
	username := host.Username
	hostAddr := host.Host
	port := host.Port
	if port <= 0 {
		port = 22
	}

	statusEvent := func(phase, message string) {
		out.send(map[string]any{"type": "status", "phase": phase, "message": message, "ts": nowMs()})
	}
	logEvent := func(line, streamKind string) {
		out.send(map[string]any{"type": "log", "stream": streamKind, "line": line, "ts": nowMs()})
	}

	startedAt := time.Now()
	ctx := r.Context()

	s.finishInstallRun(ctx, out, statusEvent, logEvent, startedAt, hostID, hostName, username, hostAddr, port, toolID, tool, versionRequested, flusher)
	// Ensure the client sees the final flushed bytes.
	if flusher != nil {
		flusher.Flush()
	}
}

func (s *Server) finishInstallRun(
	ctx context.Context,
	out *ndjsonWriter,
	statusEvent func(phase, message string),
	logEvent func(line, streamKind string),
	startedAt time.Time,
	hostID, hostName, username, hostAddr string,
	port int,
	toolID string,
	tool *installer.InstallerTool,
	versionRequested string,
	flusher http.Flusher,
) {
	// versionSwitch is the concrete version to install/switch to; empty when
	// the request asked for the default (omitted / "" / "latest" npm / "lts/*").
	versionSwitch := ""
	if versionRequested != "" && !installer.IsDefaultVersion(tool.Method, versionRequested) {
		versionSwitch = versionRequested
	}
	auditVersionReq := versionRequested
	if auditVersionReq == "" {
		auditVersionReq = "default"
	}
	_ = versionSwitch
	finished := false
	finish := func(ok bool, installed *bool, version, errMsg string, cancelled bool) {
		if finished {
			return
		}
		finished = true
		durationMs := time.Since(startedAt).Milliseconds()
		installedVal := ok
		if installed != nil {
			installedVal = *installed
		}
		if cancelled {
			statusEvent("cancel", "安装已取消")
		} else if ok {
			suffix := ""
			if version != "" {
				suffix = "（" + version + "）"
			}
			statusEvent("done", "安装完成："+tool.Name+suffix)
			if version != "" {
				logEvent("✔ 安装成功："+tool.Name+" 版本 "+version, "system")
			} else {
				logEvent("✔ 安装成功："+tool.Name, "system")
			}
		} else {
			e := errMsg
			if e == "" {
				e = "未知错误"
			}
			statusEvent("error", "安装失败："+e)
		}
		doneEv := map[string]any{
			"type":             "done",
			"ok":               ok,
			"toolId":           toolID,
			"installed":        installedVal,
			"durationMs":       durationMs,
			"versionRequested": auditVersionReq,
			"ts":               nowMs(),
		}
		if version != "" {
			doneEv["version"] = version
		}
		if errMsg != "" {
			doneEv["error"] = errMsg
		}
		if cancelled {
			doneEv["cancelled"] = true
		}
		out.send(doneEv)

		auditMsg := ""
		if ok {
			auditMsg = "安装 " + tool.Name + " 成功"
			if version != "" {
				auditMsg += "（版本 " + version + "）"
			}
		} else if cancelled {
			auditMsg = "取消安装 " + tool.Name
		} else {
			e := errMsg
			if e == "" {
				e = "未知错误"
			}
			auditMsg = "安装 " + tool.Name + " 失败：" + e
		}
		meta := map[string]any{
			"toolId":           toolID,
			"ok":               ok,
			"durationMs":       durationMs,
			"cancelled":        cancelled,
			"versionRequested": auditVersionReq,
		}
		if version != "" {
			meta["version"] = version
		}
		s.audit("install", auditMsg, hostID, hostName, meta)
	}

	// meta + connect phase
	metaEv := map[string]any{
		"type":             "meta",
		"toolId":           toolID,
		"toolName":         tool.Name,
		"target":           fmt.Sprintf("%s@%s:%d", username, hostAddr, port),
		"versionRequested": auditVersionReq,
		"ts":               nowMs(),
	}
	if versionSwitch != "" {
		metaEv["version"] = versionSwitch
	}
	out.send(metaEv)
	statusEvent("connect", fmt.Sprintf("正在连接 %s@%s:%d …", username, hostAddr, port))
	logEvent(fmt.Sprintf("$ ssh %s@%s -p %d", username, hostAddr, port), "system")
	if ctx.Err() != nil {
		finish(false, nil, "", "已取消", true)
		return
	}

	// Dial (cancellable while in progress).
	type dialRes struct {
		conn *sshpkg.Conn
		err  error
	}
	dialCh := make(chan dialRes, 1)
	go func() {
		conn, _, err := s.dialHost(hostID, 15*time.Second)
		dialCh <- dialRes{conn, err}
	}()
	var conn *sshpkg.Conn
	select {
	case dr := <-dialCh:
		if dr.err != nil {
			msg := sshpkg.DescribeError(dr.err)
			if dr.err.Error() == "主机不存在" {
				msg = "主机不存在"
			}
			finish(false, nil, "", "连接主机失败："+msg, false)
			return
		}
		conn = dr.conn
	case <-ctx.Done():
		go func() {
			if dr := <-dialCh; dr.conn != nil {
				dr.conn.Close()
			}
		}()
		finish(false, nil, "", "已取消", true)
		return
	}
	defer conn.Close()
	logEvent("✔ SSH 连接已建立", "system")

	verLabel := func(v string) string {
		if tool.Method == "apt" {
			return v
		}
		return installer.DisplayVersion(v)
	}
	if versionSwitch != "" {
		logEvent("目标版本："+tool.Name+" "+verLabel(versionSwitch), "system")
	}

	// Platform detection
	statusEvent("check", "检测系统环境与当前安装状态…")
	platform, err := installer.DetectPlatform(conn, 12000)
	if err != nil {
		finish(false, nil, "", "环境检测失败："+err.Error(), false)
		return
	}
	logEvent(fmt.Sprintf("系统：%s / %s · 包管理器：%s · 用户：%s", platform.OS, platform.Distro, platform.PkgManager, platform.User), "system")
	sudoText := "无免密 sudo（将安装到用户目录）"
	if platform.Sudo == "root" {
		sudoText = "root"
	} else if platform.Sudo == "passwordless" {
		sudoText = "免密 sudo 可用"
	}
	nodeText := " · 未检测到 Node.js"
	if platform.Node != "" {
		nodeText = " · Node " + platform.Node
	}
	nvmText := ""
	if platform.Nvm {
		nvmText = " · 已安装 nvm"
	}
	logEvent("权限："+sudoText+nodeText+nvmText, "system")

	before := installer.CheckTool(conn, toolID, 12000)
	if before.Installed {
		pathText := ""
		if before.Path != "" {
			pathText = "（" + before.Path + "）"
		}
		logEvent("当前已安装："+tool.Name+" "+before.Version+pathText, "system")
	} else {
		detailText := ""
		if before.Detail != "" {
			detailText = "（" + before.Detail + "）"
		}
		logEvent("当前未安装："+tool.Name+detailText, "system")
	}

	doVerify := func() (ok bool, version, detail string, cancelled bool) {
		statusEvent("verify", "验证 "+tool.Name+" 是否可用…")
		verifyCmd := installer.BuildVerifyCommand(toolID)
		verifyResult, execErr := installer.ExecStreaming(ctx, conn, verifyCmd, 20000, func(ev installer.ExecEvent) {
			if ev.Stream == "stdout" {
				if strings.HasPrefix(ev.Line, "NEBULA_OK ") {
					rest := ev.Line[len("NEBULA_OK "):]
					parts := strings.Split(rest, "\t")
					bin := parts[0]
					p := ""
					if len(parts) > 1 {
						p = parts[1]
					}
					ver := ""
					if len(parts) > 2 {
						ver = strings.TrimSpace(strings.Join(parts[2:], "\t"))
					}
					suffix := ""
					if ver != "" {
						suffix = "（" + ver + "）"
					}
					logEvent("  "+bin+" → "+p+suffix, "stdout")
				} else if strings.HasPrefix(ev.Line, "NEBULA_MISS ") {
					logEvent("  "+ev.Line[len("NEBULA_MISS "):]+" 未找到", "stderr")
				} else {
					logEvent(ev.Line, "stdout")
				}
			} else {
				logEvent(ev.Line, "stderr")
			}
		})
		if execErr != nil {
			return false, "", "版本验证执行失败：" + execErr.Error(), false
		}
		if verifyResult.Cancelled {
			return false, "", "cancelled", true
		}
		after := installer.CheckTool(conn, toolID, 12000)
		if after.Installed && verifyResult.Code == 0 {
			return true, after.Version, "", false
		}
		hint := after.Detail
		if hint == "" {
			hint = lastLines(verifyResult.StderrTail, 2, "；")
		}
		if hint == "" {
			hint = "安装后未能检测到可执行文件"
		}
		return false, after.Version, hint, false
	}

	// Explicit version requested on an already-installed tool:
	//   - same version already installed → verify only;
	//   - different version → perform a real switch (npm install pkg@ver /
	//     nvm install spec / apt-get install pkg=ver).
	if before.Installed && before.Version != "" && versionSwitch != "" {
		// apt's version command only reports the upstream version (e.g. "jq-1.6")
		// while the requested spec is the full package version; always let
		// apt-get verify / apply the exact package version instead of skipping.
		if tool.Method != "apt" && installer.VersionMatches(before.Version, versionSwitch) {
			ok, version, detail, cancelled := doVerify()
			if cancelled {
				finish(false, nil, "", "用户已取消安装", true)
				return
			}
			if !ok {
				d := detail
				if d == "" {
					d = "版本验证未通过"
				}
				finish(false, boolPtr(false), "", "当前安装状态异常："+d, false)
				return
			}
			logEvent("✔ 已安装目标版本 "+verLabel(versionSwitch)+"，无需重复安装", "system")
			finish(true, boolPtr(true), version, "", false)
			return
		}
		if tool.Method == "apt" {
			statusEvent("install", "安装指定版本："+tool.Name+" "+verLabel(versionSwitch))
			logEvent("安装指定版本："+tool.Name+" "+verLabel(versionSwitch)+"（当前 "+before.Version+"）", "system")
		} else {
			statusEvent("install", "切换版本："+tool.Name+" "+verLabel(versionSwitch))
			logEvent("切换版本："+tool.Name+" "+before.Version+" → "+verLabel(versionSwitch), "system")
		}
	} else if before.Installed && before.Version != "" {
		// Already installed with a readable version: skip download and just verify.
		ok, version, detail, cancelled := doVerify()
		if cancelled {
			finish(false, nil, "", "用户已取消安装", true)
			return
		}
		if !ok {
			d := detail
			if d == "" {
				d = "版本验证未通过"
			}
			finish(false, boolPtr(false), "", "当前安装状态异常："+d, false)
			return
		}
		logEvent("✔ 已是最新可用状态，无需重复安装", "system")
		if tool.Method == "nvm" || tool.NeedsNode {
			logEvent("提示：通过 nvm 安装的 Node 在新交互式终端中会自动加载；如未生效请执行 `source ~/.nvm/nvm.sh`。", "system")
		}
		finish(true, boolPtr(true), version, "", false)
		return
	}

	plan, err := installer.BuildInstallPlan(toolID, platform, versionSwitch)
	if err != nil {
		installed := boolPtr(before.Installed)
		finish(false, installed, before.Version, err.Error(), false)
		return
	}
	for _, wmsg := range plan.Warnings {
		logEvent("提示："+wmsg, "system")
	}

	failure := ""
	for _, step := range plan.Steps {
		if ctx.Err() != nil {
			finish(false, nil, "", "已取消", true)
			return
		}
		phase := "install"
		if step.Phase == "prep" {
			phase = "prep"
		}
		statusEvent(phase, step.Label)
		logEvent("▶ "+step.Label, "system")
		logEvent("$ "+sliceRunes(collapseWhitespace(step.Command), 600), "system")
		result, execErr := installer.ExecStreaming(ctx, conn, step.Command, step.TimeoutMs, func(ev installer.ExecEvent) {
			logEvent(ev.Line, ev.Stream)
		})
		if execErr != nil {
			failure = "执行步骤「" + step.Label + "」失败：" + execErr.Error()
			break
		}
		if result.Cancelled {
			finish(false, nil, "", "用户已取消安装", true)
			return
		}
		if result.TimedOut {
			failure = fmt.Sprintf("步骤「%s」执行超时（%d 秒），已终止远端进程。", step.Label, (step.TimeoutMs+500)/1000)
			break
		}
		if result.Code != 0 {
			tail := lastLines(strings.TrimSpace(result.StderrTail), 4, "；")
			msg := fmt.Sprintf("步骤「%s」失败（退出码 %d）", step.Label, result.Code)
			if tail != "" {
				msg += "：" + sliceRunes(tail, 400)
			}
			failure = msg
			break
		}
		logEvent("✔ "+step.Label+" 完成", "system")
	}

	if failure != "" {
		finish(false, boolPtr(false), "", failure, false)
		return
	}

	ok, version, detail, cancelled := doVerify()
	if cancelled {
		finish(false, nil, "", "用户已取消安装", true)
		return
	}
	if !ok {
		d := detail
		if d == "" {
			d = "未知原因"
		}
		finish(false, boolPtr(false), version, "安装命令已执行，但版本验证未通过："+d, false)
		return
	}
	if tool.Method == "nvm" || tool.NeedsNode {
		logEvent("提示：通过 nvm 安装的 Node 在新交互式终端中会自动加载；如未生效请执行 `source ~/.nvm/nvm.sh`。", "system")
	}
	if versionSwitch != "" && version != "" && tool.Method != "apt" && !installer.VersionMatches(version, versionSwitch) {
		// An nvm alias such as "lts/*", "node" or major "22" verifies to the
		// concrete resolved version, so only flag a genuine mismatch.
		logEvent("提示：已请求版本 "+verLabel(versionSwitch)+"，当前实际版本为 "+version+"。", "system")
	}
	finish(true, boolPtr(true), version, "", false)
}

func boolPtr(b bool) *bool { return &b }
