package monitor

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

// NewHandler returns the http.Handler serving /api/plugins/monitor-center/api/*.
func NewHandler(deps builtin.Deps) http.Handler {
	return NewHandlerWithDeps(Deps{
		HostCreds: deps.HostCreds,
		Audit:     deps.Audit,
		DataDir:   deps.DataDir,
	})
}

// NewHandlerWithDeps constructs the handler with injectable dependencies
// (used by tests and by the builtin registration factory).
func NewHandlerWithDeps(injected Deps) http.Handler {
	h := &apiHandler{injected: injected}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /hosts", h.handleHosts)
	mux.HandleFunc("GET /series", h.handleSeries)
	mux.HandleFunc("GET /targets", h.handleTargetsList)
	mux.HandleFunc("POST /targets", h.handleTargetSave)
	mux.HandleFunc("POST /targets/save", h.handleTargetSave)
	mux.HandleFunc("DELETE /targets/{hostId}", h.handleTargetDelete)
	mux.HandleFunc("POST /collect-now", h.handleCollectNow)
	mux.HandleFunc("GET /rules", h.handleRulesList)
	mux.HandleFunc("POST /rules", h.handleRuleCreate)
	mux.HandleFunc("PATCH /rules/{id}", h.handleRuleUpdate)
	mux.HandleFunc("PUT /rules/{id}", h.handleRuleUpdate)
	mux.HandleFunc("DELETE /rules/{id}", h.handleRuleDelete)
	mux.HandleFunc("POST /rules/{id}/test", h.handleRuleTest)
	mux.HandleFunc("GET /channels", h.handleChannelsList)
	mux.HandleFunc("POST /channels", h.handleChannelCreate)
	mux.HandleFunc("PATCH /channels/{id}", h.handleChannelUpdate)
	mux.HandleFunc("PUT /channels/{id}", h.handleChannelUpdate)
	mux.HandleFunc("DELETE /channels/{id}", h.handleChannelDelete)
	mux.HandleFunc("POST /channels/{id}/test", h.handleChannelTest)
	mux.HandleFunc("GET /alerts", h.handleAlerts)
	mux.HandleFunc("DELETE /alerts", h.handleAlertsClear)
	mux.HandleFunc("GET /overview", h.handleOverview)
	mux.HandleFunc("GET /f2b/status", h.handleF2BStatus)
	mux.HandleFunc("POST /f2b/action", h.handleF2BAction)
	mux.HandleFunc("GET /f2b/jail", h.handleF2BJail)
	mux.HandleFunc("GET /f2b/config", h.handleF2BConfig)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" || r.URL.Path == "" {
			h.writeJSON(w, 200, map[string]any{
				"plugin": PluginID, "name": "监控告警", "version": "1.0.0",
				"endpoints": []string{
					"GET /hosts", "GET /series", "GET/POST /targets", "DELETE /targets/{hostId}", "POST /collect-now",
					"GET/POST /rules", "PATCH/PUT/DELETE /rules/{id}", "POST /rules/{id}/test",
					"GET/POST /channels", "PATCH/PUT/DELETE /channels/{id}", "POST /channels/{id}/test",
					"GET/DELETE /alerts", "GET /overview",
					"GET /f2b/status", "POST /f2b/action", "GET /f2b/jail", "GET /f2b/config",
				},
			})
			return
		}
		h.writeErr(w, 404, "接口不存在：/api/plugins/"+PluginID+"/api"+r.URL.Path)
	})
	return h.withHeaders(mux)
}

type apiHandler struct {
	injected Deps
	mu       sync.Mutex
	engine   *Engine
}

// engineInstance lazily creates the engine (and starts the background
// collector) on first use; DataDir comes from the injected deps or the host
// builtin deps.
func (h *apiHandler) engineInstance() (*Engine, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.engine != nil {
		return h.engine, nil
	}
	d := h.injected
	if d.DataDir == "" || d.HostCreds == nil || d.Audit == nil {
		gd := builtin.GetDeps()
		if d.DataDir == "" {
			d.DataDir = gd.DataDir
		}
		if d.HostCreds == nil {
			d.HostCreds = gd.HostCreds
		}
		if d.Audit == nil {
			d.Audit = gd.Audit
		}
	}
	e, err := NewEngine(d.DataDir, d)
	if err != nil {
		return nil, err
	}
	h.engine = e
	e.ensureStarted()
	return e, nil
}

func (h *apiHandler) withHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		defer func() {
			if rec := recover(); rec != nil {
				h.writeErr(w, 500, "服务内部错误")
			}
		}()
		next.ServeHTTP(w, r)
	})
}

func (h *apiHandler) writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (h *apiHandler) writeErr(w http.ResponseWriter, status int, msg string) {
	h.writeJSON(w, status, map[string]any{"error": msg})
}

func (h *apiHandler) writeOpErr(w http.ResponseWriter, err error) {
	if oe, ok := asOpError(err); ok {
		m := map[string]any{"error": oe.Msg}
		for k, v := range oe.Extra {
			if k != "error" {
				m[k] = v
			}
		}
		h.writeJSON(w, oe.Status, m)
		return
	}
	h.writeErr(w, 500, "服务内部错误："+err.Error())
}

func (h *apiHandler) readJSON(r *http.Request, dst any) error {
	if r.Body == nil {
		return errors.New("请求体为空")
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return errors.New("读取请求体失败")
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		return errors.New("请求体为空")
	}
	if err := json.Unmarshal(data, dst); err != nil {
		return errors.New("请求体不是合法的 JSON")
	}
	return nil
}

/* ------------------------------ hosts / series ------------------------------ */

func (h *apiHandler) handleHosts(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	if msg := ValidateHostID(hostID); msg != "" {
		h.writeErr(w, 400, msg)
		return
	}
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	if h.engineHostLookup(e, hostID) == nil {
		h.writeErr(w, 404, "主机不存在："+hostID)
		return
	}
	res := e.CollectNow(hostID)
	out := HostsResult{
		HostID: hostID, HostName: res.HostName, Metrics: res.Metrics, Series: res.Series,
		CollectedAt: res.CollectedAt, Error: res.Error, LastMetrics: res.LastMetrics,
	}
	if out.Series == nil {
		out.Series = []SeriesPoint{}
	}
	h.writeJSON(w, 200, out)
}

func (h *apiHandler) handleSeries(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	if msg := ValidateHostID(hostID); msg != "" {
		h.writeErr(w, 400, msg)
		return
	}
	rng := strings.TrimSpace(r.URL.Query().Get("range"))
	if rng == "" {
		rng = "1h"
	}
	if rng != "1h" && rng != "6h" && rng != "12h" {
		h.writeErr(w, 400, "range 仅支持 1h / 6h / 12h")
		return
	}
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	pts := e.SeriesRange(hostID, rng)
	h.writeJSON(w, 200, map[string]any{"hostId": hostID, "range": rng, "series": pts})
}

/* ------------------------------ targets ------------------------------ */

func (h *apiHandler) handleTargetsList(w http.ResponseWriter, r *http.Request) {
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	e.mu.Lock()
	targets := append([]Target(nil), e.store.Targets...)
	latest := map[string]*MetricsSnapshot{}
	for k, v := range e.store.Latest {
		if v != nil {
			cp := *v
			latest[k] = &cp
		}
	}
	e.mu.Unlock()
	out := make([]map[string]any, 0, len(targets))
	for _, t := range targets {
		row := map[string]any{
			"hostId": t.HostID, "name": t.Name, "enabled": t.Enabled, "intervalSec": t.IntervalSec,
			"hostName": e.hostName(t.HostID),
		}
		if snap := latest[t.HostID]; snap != nil {
			row["lastTs"] = snap.TS
			row["lastSnapshot"] = snap
		}
		out = append(out, row)
	}
	h.writeJSON(w, 200, map[string]any{"targets": out})
}

func (h *apiHandler) handleTargetSave(w http.ResponseWriter, r *http.Request) {
	var req struct {
		HostID      string `json:"hostId"`
		Name        string `json:"name"`
		Enabled     *bool  `json:"enabled"`
		IntervalSec int    `json:"intervalSec"`
	}
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	t := Target{HostID: req.HostID, Name: req.Name, IntervalSec: req.IntervalSec, Enabled: true}
	if req.Enabled != nil {
		t.Enabled = *req.Enabled
	}
	if err := ValidateTarget(&t, TestIntervalEnabled()); err != nil {
		h.writeOpErr(w, err)
		return
	}
	// The host must exist when host credentials are available.
	if h.engineHostLookup(e, t.HostID) == nil {
		h.writeErr(w, 404, "主机不存在："+t.HostID)
		return
	}
	hostName := e.hostName(t.HostID)
	e.mu.Lock()
	if len(e.store.Targets) >= MaxTargets {
		e.mu.Unlock()
		h.writeErr(w, 400, "监控目标数量已达上限")
		return
	}
	found := false
	for i := range e.store.Targets {
		if e.store.Targets[i].HostID == t.HostID {
			e.store.Targets[i] = t
			found = true
			break
		}
	}
	if !found {
		e.store.Targets = append(e.store.Targets, t)
	}
	e.saveLocked()
	e.mu.Unlock()
	verb := "更新"
	if !found {
		verb = "添加"
	}
	e.audit("plugin", "监控: "+verb+"监控目标 "+hostName+"（间隔 "+strconv.Itoa(t.IntervalSec)+"s）", t.HostID, hostName,
		map[string]any{"action": "target-save", "hostId": t.HostID, "intervalSec": t.IntervalSec, "enabled": t.Enabled})
	h.writeJSON(w, 200, map[string]any{"ok": true, "target": t, "hostName": hostName})
}

func (h *apiHandler) engineHostLookup(e *Engine, hostID string) any {
	if e.deps.HostCreds == nil {
		return true
	}
	raw, err := e.deps.HostCreds(hostID)
	if err != nil {
		return nil
	}
	return raw
}

func (h *apiHandler) handleTargetDelete(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.PathValue("hostId"))
	if msg := ValidateHostID(hostID); msg != "" {
		h.writeErr(w, 400, msg)
		return
	}
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	hostName := e.hostName(hostID)
	e.mu.Lock()
	idx := -1
	for i := range e.store.Targets {
		if e.store.Targets[i].HostID == hostID {
			idx = i
			break
		}
	}
	if idx < 0 {
		e.mu.Unlock()
		h.writeErr(w, 404, "监控目标不存在："+hostID)
		return
	}
	e.store.Targets = append(e.store.Targets[:idx], e.store.Targets[idx+1:]...)
	delete(e.store.Latest, hostID)
	delete(e.store.Series, hostID)
	delete(e.lastMetrics, hostID)
	e.saveLocked()
	e.mu.Unlock()
	e.audit("plugin", "监控: 删除监控目标 "+hostName, hostID, hostName, map[string]any{"action": "target-delete", "hostId": hostID})
	h.writeJSON(w, 200, map[string]any{"ok": true, "hostId": hostID})
}

func (h *apiHandler) handleCollectNow(w http.ResponseWriter, r *http.Request) {
	var req struct {
		HostID string `json:"hostId"`
	}
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	hostID := strings.TrimSpace(req.HostID)
	if msg := ValidateHostID(hostID); msg != "" {
		h.writeErr(w, 400, msg)
		return
	}
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	res := e.CollectNow(hostID)
	if res.Metrics == nil && res.Error != "" {
		// Return 200 with error field so callers can inspect host_down alerts;
		// missing hosts still map to 404.
		if strings.Contains(res.Error, "主机不存在") {
			h.writeErr(w, 404, res.Error)
			return
		}
	}
	h.writeJSON(w, 200, res)
}

/* ------------------------------ rules ------------------------------ */

func (h *apiHandler) handleRulesList(w http.ResponseWriter, r *http.Request) {
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	e.mu.Lock()
	rules := make([]map[string]any, 0, len(e.store.Rules))
	for _, rl := range e.store.Rules {
		row := ruleToMap(rl)
		// last trigger time from history
		var lastTs int64
		for i := len(e.store.History) - 1; i >= 0; i-- {
			hr := e.store.History[i]
			if hr.RuleID == rl.ID && (hr.Status == "" || hr.Status == "firing") {
				lastTs = hr.TS
				break
			}
		}
		if lastTs > 0 {
			row["lastTriggeredAt"] = lastTs
		}
		row["condition"] = FormatCondition(rl)
		rules = append(rules, row)
	}
	e.mu.Unlock()
	h.writeJSON(w, 200, map[string]any{"rules": rules})
}

func ruleToMap(rl Rule) map[string]any {
	return map[string]any{
		"id": rl.ID, "name": rl.Name, "hostId": rl.HostID, "metric": rl.Metric, "comparator": rl.Comparator,
		"threshold": rl.Threshold, "durationSec": rl.DurationSec, "failCount": rl.FailCount,
		"severity": rl.Severity, "enabled": rl.Enabled, "cooldownSec": rl.CooldownSec,
		"notifyResolved": rl.NotifyResolved, "target": rl.Target, "condition": FormatCondition(rl),
		"metricLabel": metricDisplayName(rl.Metric),
	}
}

// ruleInput is the accepted request shape for create/update.
type ruleInput struct {
	Name           string      `json:"name"`
	HostID         string      `json:"hostId"`
	Metric         string      `json:"metric"`
	Comparator     string      `json:"comparator"`
	Threshold      *float64    `json:"threshold"`
	DurationSec    int         `json:"durationSec"`
	FailCount      int         `json:"failCount"`
	Severity       string      `json:"severity"`
	Enabled        *bool       `json:"enabled"`
	CooldownSec    *int        `json:"cooldownSec"`
	NotifyResolved bool        `json:"notifyResolved"`
	Target         *RuleTarget `json:"target"`
}

func (in ruleInput) toRule(base Rule) Rule {
	r := base
	r.Name = in.Name
	r.HostID = in.HostID
	r.Metric = in.Metric
	r.Comparator = in.Comparator
	if in.Threshold != nil {
		r.Threshold = *in.Threshold
	} else if in.Metric != base.Metric {
		r.Threshold = 0
	}
	r.DurationSec = in.DurationSec
	r.FailCount = in.FailCount
	r.Severity = in.Severity
	if in.Enabled != nil {
		r.Enabled = *in.Enabled
	}
	if in.CooldownSec != nil {
		r.CooldownSec = *in.CooldownSec
	}
	r.NotifyResolved = in.NotifyResolved
	r.Target = in.Target
	return r
}

func (h *apiHandler) handleRuleCreate(w http.ResponseWriter, r *http.Request) {
	var in ruleInput
	if err := h.readJSON(r, &in); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}
	rl := in.toRule(Rule{Enabled: enabled})
	if err := ValidateRule(&rl); err != nil {
		h.writeOpErr(w, err)
		return
	}
	e.mu.Lock()
	if len(e.store.Rules) >= MaxRules {
		e.mu.Unlock()
		h.writeErr(w, 400, "告警规则数量已达上限")
		return
	}
	e.store.Rules = append(e.store.Rules, rl)
	e.saveLocked()
	e.mu.Unlock()
	hostName := ""
	if rl.HostID != "" {
		hostName = e.hostName(rl.HostID)
	}
	e.audit("plugin", "监控: 创建告警规则「"+rl.Name+"」（"+FormatCondition(rl)+"）", rl.HostID, hostName,
		map[string]any{"action": "rule-create", "ruleId": rl.ID, "metric": rl.Metric, "comparator": rl.Comparator, "threshold": rl.Threshold, "severity": rl.Severity})
	row := ruleToMap(rl)
	row["condition"] = FormatCondition(rl)
	h.writeJSON(w, 201, map[string]any{"ok": true, "rule": row})
}

func (h *apiHandler) handleRuleUpdate(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		h.writeErr(w, 400, "缺少规则 ID")
		return
	}
	var in ruleInput
	if err := h.readJSON(r, &in); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	e.mu.Lock()
	idx := -1
	for i := range e.store.Rules {
		if e.store.Rules[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		e.mu.Unlock()
		h.writeErr(w, 404, "告警规则不存在："+id)
		return
	}
	base := e.store.Rules[idx]
	e.mu.Unlock()
	rl := in.toRule(base)
	if in.Enabled == nil {
		rl.Enabled = base.Enabled
	}
	if in.CooldownSec == nil {
		rl.CooldownSec = base.CooldownSec
	}
	if in.Threshold == nil && in.Metric == base.Metric {
		rl.Threshold = base.Threshold
	}
	rl.ID = base.ID
	if err := ValidateRule(&rl); err != nil {
		h.writeOpErr(w, err)
		return
	}
	e.mu.Lock()
	// Re-find index in case of concurrent modification.
	idx = -1
	for i := range e.store.Rules {
		if e.store.Rules[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		e.mu.Unlock()
		h.writeErr(w, 404, "告警规则不存在："+id)
		return
	}
	e.store.Rules[idx] = rl
	// Reset runtime state for the rule when condition changed.
	for k := range e.failCounts {
		if strings.HasPrefix(k, id+"|") {
			delete(e.failCounts, k)
		}
	}
	for k := range e.firing {
		if strings.HasPrefix(k, id+"|") {
			delete(e.firing, k)
		}
	}
	e.saveLocked()
	e.mu.Unlock()
	hostName := ""
	if rl.HostID != "" {
		hostName = e.hostName(rl.HostID)
	}
	e.audit("plugin", "监控: 更新告警规则「"+rl.Name+"」（"+FormatCondition(rl)+"）", rl.HostID, hostName,
		map[string]any{"action": "rule-update", "ruleId": rl.ID, "enabled": rl.Enabled})
	row := ruleToMap(rl)
	row["condition"] = FormatCondition(rl)
	h.writeJSON(w, 200, map[string]any{"ok": true, "rule": row})
}

func (h *apiHandler) handleRuleDelete(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		h.writeErr(w, 400, "缺少规则 ID")
		return
	}
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	e.mu.Lock()
	idx := -1
	for i := range e.store.Rules {
		if e.store.Rules[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		e.mu.Unlock()
		h.writeErr(w, 404, "告警规则不存在："+id)
		return
	}
	removed := e.store.Rules[idx]
	e.store.Rules = append(e.store.Rules[:idx], e.store.Rules[idx+1:]...)
	for k := range e.failCounts {
		if strings.HasPrefix(k, id+"|") {
			delete(e.failCounts, k)
		}
	}
	for k := range e.firing {
		if strings.HasPrefix(k, id+"|") {
			delete(e.firing, k)
		}
	}
	delete(e.lastAlertAt, id)
	e.saveLocked()
	e.mu.Unlock()
	hostName := ""
	if removed.HostID != "" {
		hostName = e.hostName(removed.HostID)
	}
	e.audit("plugin", "监控: 删除告警规则「"+removed.Name+"」", removed.HostID, hostName,
		map[string]any{"action": "rule-delete", "ruleId": id})
	h.writeJSON(w, 200, map[string]any{"ok": true, "id": id})
}

// handleRuleTest evaluates a rule once against the current value without
// writing history or notifying.
func (h *apiHandler) handleRuleTest(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		h.writeErr(w, 400, "缺少规则 ID")
		return
	}
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	e.mu.Lock()
	var rl *Rule
	for i := range e.store.Rules {
		if e.store.Rules[i].ID == id {
			cp := e.store.Rules[i]
			rl = &cp
			break
		}
	}
	targets := append([]Target(nil), e.store.Targets...)
	e.mu.Unlock()
	if rl == nil {
		h.writeErr(w, 404, "告警规则不存在："+id)
		return
	}
	// Optional override body {hostId}.
	var req struct {
		HostID string `json:"hostId"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&req)
	hostID := strings.TrimSpace(req.HostID)
	if hostID == "" {
		hostID = rl.HostID
	}
	if hostID == "" && rl.Target != nil {
		hostID = rl.Target.HostID
	}
	if hostID == "" {
		for _, t := range targets {
			if t.Enabled {
				hostID = t.HostID
				break
			}
		}
	}
	if hostID == "" && len(targets) > 0 {
		hostID = targets[0].HostID
	}
	if hostID == "" {
		h.writeErr(w, 400, "没有可测试的目标主机，请先添加监控目标或指定 hostId")
		return
	}
	name := e.hostName(hostID)
	runner, rec, closeFn, err := e.openHost(hostID)
	if err != nil {
		// Evaluable only for host_down.
		if rl.Metric == "host_down" {
			v := 1.0
			trig := EvaluateNumeric(*rl, v)
			h.writeJSON(w, 200, map[string]any{
				"ok": true, "ruleId": rl.ID, "hostId": hostID, "hostName": name, "metric": rl.Metric,
				"value": v, "threshold": rl.Threshold, "triggered": trig, "error": err.Error(),
				"message": BuildAlertMessage(*rl, name, v), "condition": FormatCondition(*rl),
			})
			return
		}
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	var value float64
	var triggered bool
	switch {
	case IsNumericMetric(rl.Metric):
		m, err := CollectMetrics(runner, 20*time.Second)
		if err != nil {
			h.writeOpErr(w, err)
			return
		}
		v, _ := MetricValue(m, rl.Metric)
		value = v
		triggered = EvaluateNumeric(*rl, v)
	case rl.Metric == "host_down":
		value = 0
		triggered = EvaluateNumeric(*rl, 0)
	case rl.Metric == "nginx_down":
		active, _, err := CheckNginxActive(runner)
		if err != nil {
			h.writeOpErr(w, err)
			return
		}
		if !active {
			value = 1
		}
		triggered = EvaluateNumeric(*rl, value)
	case rl.Metric == "site_down":
		if rl.Target == nil {
			h.writeErr(w, 400, "规则缺少站点目标")
			return
		}
		pr, err := ProbeSite(runner, rl.Target.URL, rl.Target.Domain, rl.Target.Port)
		if err != nil {
			h.writeOpErr(w, err)
			return
		}
		if !pr.Up {
			value = 1
		}
		triggered = EvaluateNumeric(*rl, value)
	case rl.Metric == "process_missing":
		if rl.Target == nil || rl.Target.ProcessName == "" {
			h.writeErr(w, 400, "规则缺少进程名")
			return
		}
		n, err := CheckProcess(runner, rl.Target.ProcessName)
		if err != nil {
			h.writeOpErr(w, err)
			return
		}
		if n == 0 {
			value = 1
		}
		triggered = EvaluateNumeric(*rl, value)
	}
	out := map[string]any{
		"ok": true, "ruleId": rl.ID, "hostId": hostID, "hostName": rec.Name, "metric": rl.Metric,
		"value": value, "threshold": rl.Threshold, "triggered": triggered,
		"message": BuildAlertMessage(*rl, rec.Name, value), "condition": FormatCondition(*rl),
		"valueText": FormatMetricValue(rl.Metric, value), "requiredFails": RequiredFails(*rl, 0),
	}
	if rl.Target != nil && rl.Metric == "site_down" {
		// Provide probe details opportunistically (best-effort; ignore).
	}
	h.writeJSON(w, 200, out)
}

/* ------------------------------ channels ------------------------------ */

func (h *apiHandler) handleChannelsList(w http.ResponseWriter, r *http.Request) {
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	e.mu.Lock()
	chs := append([]Channel(nil), e.store.Channels...)
	e.mu.Unlock()
	// Always expose the built-in browser channel (not persisted) for clarity.
	hasBrowser := false
	for _, c := range chs {
		if c.Type == "browser" {
			hasBrowser = true
		}
	}
	out := map[string]any{"channels": chs, "browserChannelBuiltin": !hasBrowser}
	h.writeJSON(w, 200, out)
}

func (h *apiHandler) handleChannelCreate(w http.ResponseWriter, r *http.Request) {
	var in Channel
	if err := h.readJSON(r, &in); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	// Default enabled true when omitted.
	if in.Enabled == false && in.ID == "" {
		// Can't distinguish omitted vs false in plain bool; UI always sends it.
	}
	if err := ValidateChannel(&in); err != nil {
		h.writeOpErr(w, err)
		return
	}
	e.mu.Lock()
	if len(e.store.Channels) >= MaxChannels {
		e.mu.Unlock()
		h.writeErr(w, 400, "通知渠道数量已达上限")
		return
	}
	e.store.Channels = append(e.store.Channels, in)
	e.saveLocked()
	e.mu.Unlock()
	e.audit("plugin", "监控: 创建通知渠道「"+in.Name+"」（"+in.Type+"）", "", "",
		map[string]any{"action": "channel-create", "channelId": in.ID, "type": in.Type})
	h.writeJSON(w, 201, map[string]any{"ok": true, "channel": in})
}

func (h *apiHandler) handleChannelUpdate(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		h.writeErr(w, 400, "缺少渠道 ID")
		return
	}
	var patch map[string]any
	if err := h.readJSON(r, &patch); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	e.mu.Lock()
	idx := -1
	for i := range e.store.Channels {
		if e.store.Channels[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		e.mu.Unlock()
		h.writeErr(w, 404, "通知渠道不存在："+id)
		return
	}
	ch := e.store.Channels[idx]
	e.mu.Unlock()
	// Apply patch fields conservatively.
	baseBytes, _ := json.Marshal(ch)
	var merged map[string]any
	_ = json.Unmarshal(baseBytes, &merged)
	for k, v := range patch {
		if k == "id" {
			continue
		}
		merged[k] = v
	}
	nb, _ := json.Marshal(merged)
	var next Channel
	if err := json.Unmarshal(nb, &next); err != nil {
		h.writeErr(w, 400, "请求体字段无效")
		return
	}
	next.ID = id
	if err := ValidateChannel(&next); err != nil {
		h.writeOpErr(w, err)
		return
	}
	e.mu.Lock()
	for i := range e.store.Channels {
		if e.store.Channels[i].ID == id {
			e.store.Channels[i] = next
			break
		}
	}
	e.saveLocked()
	e.mu.Unlock()
	e.audit("plugin", "监控: 更新通知渠道「"+next.Name+"」", "", "",
		map[string]any{"action": "channel-update", "channelId": id, "enabled": next.Enabled})
	h.writeJSON(w, 200, map[string]any{"ok": true, "channel": next})
}

func (h *apiHandler) handleChannelDelete(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		h.writeErr(w, 400, "缺少渠道 ID")
		return
	}
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	e.mu.Lock()
	idx := -1
	for i := range e.store.Channels {
		if e.store.Channels[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		e.mu.Unlock()
		h.writeErr(w, 404, "通知渠道不存在："+id)
		return
	}
	removed := e.store.Channels[idx]
	e.store.Channels = append(e.store.Channels[:idx], e.store.Channels[idx+1:]...)
	e.saveLocked()
	e.mu.Unlock()
	e.audit("plugin", "监控: 删除通知渠道「"+removed.Name+"」", "", "",
		map[string]any{"action": "channel-delete", "channelId": id})
	h.writeJSON(w, 200, map[string]any{"ok": true, "id": id})
}

func (h *apiHandler) handleChannelTest(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		h.writeErr(w, 400, "缺少渠道 ID")
		return
	}
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	e.mu.Lock()
	var ch *Channel
	for i := range e.store.Channels {
		if e.store.Channels[i].ID == id {
			cp := e.store.Channels[i]
			ch = &cp
			break
		}
	}
	e.mu.Unlock()
	if ch == nil {
		h.writeErr(w, 404, "通知渠道不存在："+id)
		return
	}
	if ch.Type == "browser" {
		h.writeJSON(w, 200, map[string]any{"ok": true, "status": "browser", "message": "站内浏览器通知已启用（无需测试请求）"})
		return
	}
	payload := map[string]any{
		"event": "nebula.test", "id": newID("test_"), "channelId": ch.ID, "channelName": ch.Name,
		"message": "这是一条来自 NEBULA Console 监控告警的测试通知", "ts": nowUnix(),
	}
	res := SendWebhook(*ch, payload)
	out := map[string]any{"ok": res.OK, "status": res.Status, "channel": ch.Name}
	if res.OK {
		out["message"] = "测试通知已发送（HTTP " + strconv.Itoa(res.Status) + "）"
	} else {
		out["error"] = res.Error
	}
	h.writeJSON(w, 200, out)
}

/* ------------------------------ alerts ------------------------------ */

func (h *apiHandler) handleAlerts(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	f := HistoryFilter{
		Severity: strings.TrimSpace(q.Get("severity")),
		RuleID:   strings.TrimSpace(q.Get("ruleId")),
		HostID:   strings.TrimSpace(q.Get("hostId")),
		Status:   strings.TrimSpace(q.Get("status")),
	}
	if v := q.Get("limit"); v != "" {
		f.Limit = atoiDefault(v, 100)
		if f.Limit <= 0 {
			f.Limit = 100
		}
		if f.Limit > MaxHistory {
			f.Limit = MaxHistory
		}
	} else {
		f.Limit = 100
	}
	if v := q.Get("since"); v != "" {
		f.Since = int64(atofDefault(v, 0))
	}
	if f.Severity != "" && !severitySet[f.Severity] {
		h.writeErr(w, 400, "severity 仅支持 info / warning / critical")
		return
	}
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	history := e.QueryAlerts(f)
	latest := e.QueryAlerts(HistoryFilter{Limit: 20})
	h.writeJSON(w, 200, map[string]any{"history": history, "latest": latest, "total": len(history)})
}

func (h *apiHandler) handleAlertsClear(w http.ResponseWriter, r *http.Request) {
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	e.mu.Lock()
	n := len(e.store.History)
	e.store.History = []AlertRecord{}
	e.firing = map[string]bool{}
	e.lastAlertAt = map[string]int64{}
	e.lastNotify = map[string]int64{}
	e.saveLocked()
	e.mu.Unlock()
	e.audit("plugin", "监控: 清空告警历史（"+strconv.Itoa(n)+" 条）", "", "", map[string]any{"action": "alerts-clear", "count": n})
	h.writeJSON(w, 200, map[string]any{"ok": true, "cleared": n})
}

/* ------------------------------ overview ------------------------------ */

func (h *apiHandler) handleOverview(w http.ResponseWriter, r *http.Request) {
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	now := nowUnix()
	dayStart := now - (now % 86400)
	e.mu.Lock()
	targetsOut := make([]map[string]any, 0, len(e.store.Targets))
	for _, t := range e.store.Targets {
		row := map[string]any{
			"hostId": t.HostID, "name": t.Name, "enabled": t.Enabled, "intervalSec": t.IntervalSec,
			"hostName": e.hostName(t.HostID),
		}
		if snap := e.store.Latest[t.HostID]; snap != nil {
			cp := *snap
			row["lastSnapshot"] = &cp
			row["lastTs"] = cp.TS
		}
		targetsOut = append(targetsOut, row)
	}
	rulesTotal, rulesEnabled, rulesFiring := 0, 0, 0
	for _, rl := range e.store.Rules {
		rulesTotal++
		if rl.Enabled {
			rulesEnabled++
		}
		for k, on := range e.firing {
			if on && strings.HasPrefix(k, rl.ID+"|") {
				rulesFiring++
				break
			}
		}
	}
	channelsOut := append([]Channel{}, e.store.Channels...)
	latestPerHost := make([]map[string]any, 0, len(e.store.Latest))
	for hostID, snap := range e.store.Latest {
		if snap == nil {
			continue
		}
		cp := *snap
		latestPerHost = append(latestPerHost, map[string]any{
			"hostId": hostID, "hostName": e.hostName(hostID), "ts": cp.TS, "metrics": &cp,
		})
	}
	alertsToday := 0
	for _, hr := range e.store.History {
		if hr.TS >= dayStart && (hr.Status == "" || hr.Status == "firing") {
			alertsToday++
		}
	}
	historyTotal := len(e.store.History)
	e.mu.Unlock()
	h.writeJSON(w, 200, map[string]any{
		"targets":       targetsOut,
		"rules":         map[string]any{"total": rulesTotal, "enabled": rulesEnabled, "firing": rulesFiring},
		"channels":      channelsOut,
		"alertsToday":   alertsToday,
		"historyTotal":  historyTotal,
		"latestPerHost": latestPerHost,
		"serverTime":    now,
	})
}

/* ------------------------------ fail2ban ------------------------------ */

func (h *apiHandler) handleF2BStatus(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	runner, rec, closeFn, err := e.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	st, err := F2BStatus(runner, rec.ID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, st)
}

func (h *apiHandler) handleF2BAction(w http.ResponseWriter, r *http.Request) {
	var req F2BActionReq
	if err := h.readJSON(r, &req); err != nil {
		h.writeErr(w, 400, err.Error())
		return
	}
	if msg := ValidateHostID(req.HostID); msg != "" {
		h.writeErr(w, 400, msg)
		return
	}
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	runner, rec, closeFn, err := e.openHost(req.HostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	res, err := F2BAction(runner, req)
	if err != nil {
		oe, ok := asOpError(err)
		if !ok {
			oe = &OpError{Status: 500, Msg: err.Error()}
		}
		e.audit("plugin", "fail2ban: 操作 "+strings.ToLower(strings.TrimSpace(req.Action))+" 失败："+oe.Msg, rec.ID, rec.Name,
			map[string]any{"action": "f2b-" + strings.ToLower(strings.TrimSpace(req.Action)), "jail": req.Jail, "ip": req.IP, "ok": false, "error": oe.Msg})
		h.writeOpErr(w, err)
		return
	}
	msg := "fail2ban: " + f2bVerb(res.Action)
	if req.Jail != "" && req.IP != "" {
		msg += " " + req.IP + "（jail " + req.Jail + "）"
	}
	e.audit("plugin", msg, rec.ID, rec.Name,
		map[string]any{"action": "f2b-" + res.Action, "jail": req.Jail, "ip": req.IP, "ok": true})
	h.writeJSON(w, 200, res)
}

func f2bVerb(a string) string {
	switch a {
	case "ban":
		return "封禁 IP"
	case "unban":
		return "解封 IP"
	case "reload":
		return "重载配置"
	case "start":
		return "启动服务"
	case "stop":
		return "停止服务"
	case "restart":
		return "重启服务"
	}
	return a
}

func (h *apiHandler) handleF2BJail(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := strings.TrimSpace(q.Get("hostId"))
	jail := strings.TrimSpace(q.Get("jail"))
	if msg := ValidateHostID(hostID); msg != "" {
		h.writeErr(w, 400, msg)
		return
	}
	if msg := ValidateJailName(jail); msg != "" {
		h.writeErr(w, 400, msg)
		return
	}
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	runner, rec, closeFn, err := e.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	detail, err := F2BJailDetail(runner, rec.ID, jail)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, detail)
}

func (h *apiHandler) handleF2BConfig(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	if msg := ValidateHostID(hostID); msg != "" {
		h.writeErr(w, 400, msg)
		return
	}
	e, err := h.engineInstance()
	if err != nil {
		h.writeErr(w, 500, "初始化监控存储失败："+err.Error())
		return
	}
	runner, rec, closeFn, err := e.openHost(hostID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	defer closeFn()
	cfg, err := F2BConfig(runner, rec.ID)
	if err != nil {
		h.writeOpErr(w, err)
		return
	}
	h.writeJSON(w, 200, cfg)
}

// compile-time guard for fmt usage in future edits.
var _ = fmt.Sprintf
