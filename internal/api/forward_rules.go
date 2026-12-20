package api

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/nebula-console/nebula/internal/store"
)

/* ---------------- input parsing ---------------- */

// flexInt accepts a JSON integer number or numeric string; invalid values leave ok=false
// so validation can produce a friendly Chinese port error.
type flexInt struct {
	v  int
	ok bool
}

func (f *flexInt) UnmarshalJSON(b []byte) error {
	f.ok = false
	s := strings.TrimSpace(string(b))
	if s == "" || s == "null" {
		return nil
	}
	if strings.HasPrefix(s, "\"") {
		var str string
		if err := json.Unmarshal(b, &str); err != nil {
			return nil
		}
		s = strings.TrimSpace(str)
		if s == "" {
			return nil
		}
	}
	fl, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(fl) || math.IsInf(fl, 0) || fl != math.Trunc(fl) || fl < math.MinInt32 || fl > math.MaxInt32 {
		return nil
	}
	f.v = int(fl)
	f.ok = true
	return nil
}

// flexBool accepts booleans, 0/1 numbers and "true"/"false" strings.
type flexBool struct {
	v bool
}

func (f *flexBool) UnmarshalJSON(b []byte) error {
	s := strings.TrimSpace(string(b))
	switch s {
	case "true", "1":
		f.v = true
	case "false", "0", "null", "":
		f.v = false
	default:
		if strings.HasPrefix(s, "\"") {
			var str string
			if err := json.Unmarshal(b, &str); err == nil {
				str = strings.ToLower(strings.TrimSpace(str))
				f.v = str != "" && str != "false" && str != "0"
				return nil
			}
		}
		f.v = true
	}
	return nil
}

type forwardInput struct {
	Name       *string   `json:"name"`
	Type       *string   `json:"type"`
	HostID     *string   `json:"hostId"`
	HostName   *string   `json:"hostName"`
	ListenHost *string   `json:"listenHost"`
	ListenPort *flexInt  `json:"listenPort"`
	TargetHost *string   `json:"targetHost"`
	TargetPort *flexInt  `json:"targetPort"`
	AutoStart  *flexBool `json:"autoStart"`
	Enabled    *flexBool `json:"enabled"`
	Notes      *string   `json:"notes"`
}

var (
	forwardListenHostRe = regexp.MustCompile(`^[0-9a-zA-Z.\-:\[\]_]+$`)
	forwardTypes        = map[string]bool{"local": true, "remote": true, "dynamic": true}
)

func validListenHost(h string) bool {
	if h == "" || len(h) > 255 || strings.ContainsAny(h, " \t\r\n") {
		return false
	}
	return forwardListenHostRe.MatchString(h)
}

func validTargetHost(h string) bool {
	if h == "" || len(h) > 255 || strings.ContainsAny(h, " \t\r\n") {
		return false
	}
	return true
}

func forwardTypeLabel(t string) string {
	switch t {
	case "local":
		return "本地转发 -L"
	case "remote":
		return "远程转发 -R"
	default:
		return "动态 SOCKS5 -D"
	}
}

func forwardChainText(r store.ForwardRule) string {
	if r.Type == "dynamic" {
		return fmt.Sprintf("%s:%d (SOCKS5) ⇄ %s", r.ListenHost, r.ListenPort, r.HostName)
	}
	if r.Type == "remote" {
		return fmt.Sprintf("远端 %s:%d → %s → %s:%d", r.ListenHost, r.ListenPort, r.HostName, r.TargetHost, r.TargetPort)
	}
	return fmt.Sprintf("%s:%d → %s → %s:%d", r.ListenHost, r.ListenPort, r.HostName, r.TargetHost, r.TargetPort)
}

// validateForwardInput validates input and builds a rule (partial=true merges over existing).
func (s *Server) validateForwardInput(in forwardInput, existing *store.ForwardRule) (store.ForwardRule, string) {
	partial := existing != nil

	// name
	name := ""
	if in.Name != nil {
		name = strings.TrimSpace(*in.Name)
	} else if partial {
		name = existing.Name
	}
	if name == "" {
		return store.ForwardRule{}, "规则名称不能为空"
	}
	if utf8.RuneCountInString(name) > 60 {
		return store.ForwardRule{}, "规则名称不能超过 60 个字符"
	}

	// type
	typ := ""
	if in.Type != nil {
		typ = strings.TrimSpace(*in.Type)
	} else if partial {
		typ = existing.Type
	}
	if !forwardTypes[typ] {
		return store.ForwardRule{}, "转发类型必须是 local（本地）、remote（远程）或 dynamic（动态 SOCKS5）"
	}

	// host
	hostID := ""
	if in.HostID != nil {
		hostID = strings.TrimSpace(*in.HostID)
	} else if partial {
		hostID = existing.HostID
	}
	if hostID == "" {
		return store.ForwardRule{}, "请选择 SSH 主机"
	}
	host, err := s.DB.GetHostPublic(hostID)
	if err != nil || host == nil {
		return store.ForwardRule{}, "所选 SSH 主机不存在，请重新选择"
	}
	hostName := host.Name
	if in.HostName != nil && strings.TrimSpace(*in.HostName) != "" {
		hostName = strings.TrimSpace(*in.HostName)
	}

	// listen host
	listenHost := ""
	if in.ListenHost != nil {
		listenHost = strings.TrimSpace(*in.ListenHost)
	} else if partial {
		listenHost = existing.ListenHost
	}
	if listenHost == "" {
		listenHost = "127.0.0.1"
	}
	if !validListenHost(listenHost) {
		return store.ForwardRule{}, "监听地址无效（需为 IP 或主机名，不能包含空格或特殊字符）"
	}

	// listen port
	var lp flexInt
	if in.ListenPort != nil {
		lp = *in.ListenPort
	} else if partial {
		lp = flexInt{v: existing.ListenPort, ok: true}
	}
	if !lp.ok || lp.v < 1 || lp.v > 65535 {
		return store.ForwardRule{}, "监听端口必须是 1-65535 之间的整数"
	}

	// target
	targetHost := ""
	targetPort := 0
	if typ == "local" || typ == "remote" {
		if in.TargetHost != nil {
			targetHost = strings.TrimSpace(*in.TargetHost)
		} else if partial && (existing.Type == "local" || existing.Type == "remote") {
			targetHost = existing.TargetHost
		}
		if targetHost == "" {
			targetHost = "127.0.0.1"
		}
		if !validTargetHost(targetHost) {
			return store.ForwardRule{}, "目标地址无效（不能包含空格）"
		}
		var tp flexInt
		if in.TargetPort != nil {
			tp = *in.TargetPort
		} else if partial && (existing.Type == "local" || existing.Type == "remote") && existing.TargetPort > 0 {
			tp = flexInt{v: existing.TargetPort, ok: true}
		}
		if !tp.ok || tp.v < 1 || tp.v > 65535 {
			return store.ForwardRule{}, "目标端口必须是 1-65535 之间的整数"
		}
		targetPort = tp.v
	}

	autoStart := false
	if partial {
		autoStart = existing.AutoStart
	}
	if in.AutoStart != nil {
		autoStart = in.AutoStart.v
	}
	enabled := true
	if partial {
		enabled = existing.Enabled
	}
	if in.Enabled != nil {
		enabled = in.Enabled.v
	}

	notes := ""
	if partial {
		notes = existing.Notes
	}
	if in.Notes != nil {
		notes = strings.TrimSpace(*in.Notes)
	}
	if r := []rune(notes); len(r) > 300 {
		notes = string(r[:300])
	}

	return store.ForwardRule{
		Name:       name,
		Type:       typ,
		HostID:     hostID,
		HostName:   hostName,
		ListenHost: listenHost,
		ListenPort: lp.v,
		TargetHost: targetHost,
		TargetPort: targetPort,
		AutoStart:  autoStart,
		Enabled:    enabled,
		Notes:      notes,
	}, ""
}

/* ---------------- handlers: rules CRUD ---------------- */

// GET /api/forward/rules → { rules: (ForwardRule & ForwardStatus)[] }
func (s *Server) handleForwardListRules(w http.ResponseWriter, r *http.Request) {
	s.fwd.ensureAutoStart()
	rules, err := s.DB.ListForwardRules()
	if err != nil {
		writeErr(w, 500, "读取转发规则失败")
		return
	}
	out := make([]ForwardRuleWithStatus, 0, len(rules))
	for _, rule := range rules {
		out = append(out, s.fwd.withStatus(rule))
	}
	writeJSON(w, 200, map[string]any{"rules": out})
}

// POST /api/forward/rules → 201 { rule }
func (s *Server) handleForwardCreateRule(w http.ResponseWriter, r *http.Request) {
	var in forwardInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	rule, errMsg := s.validateForwardInput(in, nil)
	if errMsg != "" {
		writeErr(w, 400, errMsg)
		return
	}
	ts := store.NowISO()
	rule.ID = store.NewID("fwd")
	rule.CreatedAt = ts
	rule.UpdatedAt = ts
	if err := s.DB.CreateForwardRule(rule); err != nil {
		writeErr(w, 500, "创建转发规则失败")
		return
	}
	s.audit("forward",
		fmt.Sprintf("新建转发规则「%s」（%s %s）", rule.Name, forwardTypeLabel(rule.Type), forwardChainText(rule)),
		rule.HostID, rule.HostName,
		map[string]any{"action": "create", "ruleId": rule.ID, "type": rule.Type, "listen": fmt.Sprintf("%s:%d", rule.ListenHost, rule.ListenPort)})
	writeJSON(w, 201, map[string]any{"rule": s.fwd.withStatus(rule)})
}

// GET /api/forward/rules/{id} → { rule } / 404
func (s *Server) handleForwardGetRule(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	if id == "" {
		writeErr(w, 400, "缺少规则 ID")
		return
	}
	s.fwd.ensureAutoStart()
	rule, err := s.DB.GetForwardRule(id)
	if err != nil {
		writeErr(w, 500, "读取转发规则失败")
		return
	}
	if rule == nil {
		writeErr(w, 404, "转发规则不存在")
		return
	}
	writeJSON(w, 200, map[string]any{"rule": s.fwd.withStatus(*rule)})
}

// PATCH|PUT /api/forward/rules/{id} → { rule }
func (s *Server) handleForwardUpdateRule(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	if id == "" {
		writeErr(w, 400, "缺少规则 ID")
		return
	}
	existing, err := s.DB.GetForwardRule(id)
	if err != nil {
		writeErr(w, 500, "读取转发规则失败")
		return
	}
	if existing == nil {
		writeErr(w, 404, "转发规则不存在")
		return
	}
	var in forwardInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	next, errMsg := s.validateForwardInput(in, existing)
	if errMsg != "" {
		writeErr(w, 400, errMsg)
		return
	}
	next.ID = existing.ID
	next.CreatedAt = existing.CreatedAt
	next.UpdatedAt = store.NowISO()
	if err := s.DB.UpdateForwardRule(next); err != nil {
		writeErr(w, 500, "更新转发规则失败")
		return
	}
	st := s.fwd.reloadForward(next.ID, next)
	s.audit("forward",
		fmt.Sprintf("更新转发规则「%s」（%s %s）", next.Name, forwardTypeLabel(next.Type), forwardChainText(next)),
		next.HostID, next.HostName,
		map[string]any{"action": "update", "ruleId": next.ID, "type": next.Type})
	writeJSON(w, 200, map[string]any{"rule": mergeRuleStatus(next, st)})
}

// DELETE /api/forward/rules/{id} → { ok: true, id }
func (s *Server) handleForwardDeleteRule(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	if id == "" {
		writeErr(w, 400, "缺少规则 ID")
		return
	}
	existing, err := s.DB.GetForwardRule(id)
	if err != nil {
		writeErr(w, 500, "读取转发规则失败")
		return
	}
	if existing == nil {
		writeErr(w, 404, "转发规则不存在")
		return
	}
	s.fwd.forgetForwardRuntime(id)
	if err := s.DB.DeleteForwardRule(id); err != nil {
		writeErr(w, 500, "删除转发规则失败")
		return
	}
	s.audit("forward", fmt.Sprintf("删除转发规则「%s」", existing.Name), existing.HostID, existing.HostName,
		map[string]any{"action": "delete", "ruleId": existing.ID})
	writeJSON(w, 200, map[string]any{"ok": true, "id": id})
}

/* ---------------- handlers: runtime control ---------------- */

// POST /api/forward/rules/{id}/start
func (s *Server) handleForwardStart(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	if id == "" {
		writeErr(w, 400, "缺少规则 ID")
		return
	}
	s.fwd.ensureAutoStart()
	rule, err := s.DB.GetForwardRule(id)
	if err != nil {
		writeErr(w, 500, "读取转发规则失败")
		return
	}
	if rule == nil {
		writeErr(w, 404, "转发规则不存在")
		return
	}
	st, serr := s.fwd.startForward(id)
	merged := mergeRuleStatus(*rule, st)
	if serr != nil {
		msg := serr.Error()
		s.audit("error", fmt.Sprintf("启动转发「%s」失败：%s", rule.Name, msg), rule.HostID, rule.HostName,
			map[string]any{"action": "start-failed", "ruleId": rule.ID, "error": msg})
		writeJSON(w, 400, map[string]any{"error": msg, "status": st, "rule": merged})
		return
	}
	s.audit("connect",
		fmt.Sprintf("启动转发「%s」：%s %s", rule.Name, forwardTypeLabel(rule.Type), forwardChainText(*rule)),
		rule.HostID, rule.HostName,
		map[string]any{"action": "start", "ruleId": rule.ID, "type": rule.Type, "listen": fmt.Sprintf("%s:%d", rule.ListenHost, rule.ListenPort)})
	writeJSON(w, 200, map[string]any{"status": st, "rule": merged})
}

// POST /api/forward/rules/{id}/stop
func (s *Server) handleForwardStop(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	if id == "" {
		writeErr(w, 400, "缺少规则 ID")
		return
	}
	rule, err := s.DB.GetForwardRule(id)
	if err != nil {
		writeErr(w, 500, "读取转发规则失败")
		return
	}
	if rule == nil {
		writeErr(w, 404, "转发规则不存在")
		return
	}
	st := s.fwd.stopForward(id)
	s.audit("disconnect", fmt.Sprintf("停止转发「%s」", rule.Name), rule.HostID, rule.HostName,
		map[string]any{"action": "stop", "ruleId": rule.ID, "bytesIn": st.BytesIn, "bytesOut": st.BytesOut})
	writeJSON(w, 200, map[string]any{"status": st, "rule": mergeRuleStatus(*rule, st)})
}

// POST /api/forward/rules/{id}/restart
func (s *Server) handleForwardRestart(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	if id == "" {
		writeErr(w, 400, "缺少规则 ID")
		return
	}
	s.fwd.ensureAutoStart()
	rule, err := s.DB.GetForwardRule(id)
	if err != nil {
		writeErr(w, 500, "读取转发规则失败")
		return
	}
	if rule == nil {
		writeErr(w, 404, "转发规则不存在")
		return
	}
	st, serr := s.fwd.restartForward(id)
	merged := mergeRuleStatus(*rule, st)
	if serr != nil {
		msg := serr.Error()
		s.audit("error", fmt.Sprintf("重启转发「%s」失败：%s", rule.Name, msg), rule.HostID, rule.HostName,
			map[string]any{"action": "restart-failed", "ruleId": rule.ID, "error": msg})
		writeJSON(w, 400, map[string]any{"error": msg, "status": st, "rule": merged})
		return
	}
	s.audit("connect",
		fmt.Sprintf("重启转发「%s」：%s %s", rule.Name, forwardTypeLabel(rule.Type), forwardChainText(*rule)),
		rule.HostID, rule.HostName,
		map[string]any{"action": "restart", "ruleId": rule.ID, "type": rule.Type})
	writeJSON(w, 200, map[string]any{"status": st, "rule": merged})
}

// GET /api/forward/status → { statuses, rules, generatedAt }
func (s *Server) handleForwardStatus(w http.ResponseWriter, r *http.Request) {
	s.fwd.ensureAutoStart()
	rules, err := s.DB.ListForwardRules()
	if err != nil {
		writeErr(w, 500, "读取转发状态失败")
		return
	}
	merged := make([]ForwardRuleWithStatus, 0, len(rules))
	for _, rule := range rules {
		merged = append(merged, s.fwd.withStatus(rule))
	}
	statuses := s.fwd.listStatuses()
	if statuses == nil {
		statuses = []ForwardStatus{}
	}
	writeJSON(w, 200, map[string]any{
		"statuses":    statuses,
		"rules":       merged,
		"generatedAt": store.NowISO(),
	})
}
