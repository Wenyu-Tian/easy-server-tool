package monitor

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

// Deps is the optional override for host services; when zero-valued the
// engine reads builtin.GetDeps() injected by the API layer.
type Deps struct {
	HostCreds func(id string) (any, error)
	Audit     func(typ, message, hostID, hostName string, meta map[string]any)
	DataDir   string
	Dial      func(rec *models.HostRecord) (*sshpkg.Conn, error)   // test hook (optional)
	NewRunner func(rec *models.HostRecord) (Runner, func(), error) // test hook (optional)
}

// openHost resolves hostId, loads credentials, dials SSH and returns a runner,
// the host record and a closer. Errors are OpErrors.
func (e *Engine) openHost(hostIDRaw string) (Runner, *models.HostRecord, func(), error) {
	id := strings.TrimSpace(hostIDRaw)
	if id == "" {
		return nil, nil, nil, errBad("缺少 hostId 参数")
	}
	d := e.deps
	if d.HostCreds == nil {
		return nil, nil, nil, &OpError{Status: 503, Msg: "插件宿主服务尚未就绪（未注入主机凭据访问）"}
	}
	raw, err := d.HostCreds(id)
	if err != nil {
		msg := err.Error()
		if strings.Contains(msg, "不存在") {
			return nil, nil, nil, errNotFound("主机不存在：" + id)
		}
		return nil, nil, nil, &OpError{Status: 500, Msg: "读取主机凭据失败：" + msg}
	}
	if raw == nil {
		return nil, nil, nil, errNotFound("主机不存在：" + id)
	}
	rec, ok := raw.(*models.HostRecord)
	if !ok || rec == nil {
		if v, ok2 := raw.(models.HostRecord); ok2 {
			rec = &v
		} else {
			return nil, nil, nil, &OpError{Status: 500, Msg: "主机凭据类型无效"}
		}
	}
	if d.NewRunner != nil {
		runner, closer, err := d.NewRunner(rec)
		if err != nil {
			if oe, ok := asOpError(err); ok {
				return nil, nil, nil, oe
			}
			return nil, nil, nil, errBadGateway("SSH 连接失败：" + sshpkg.DescribeError(err))
		}
		if closer == nil {
			closer = func() {}
		}
		return runner, rec, closer, nil
	}
	var conn *sshpkg.Conn
	closer := func() { _ = conn.Close() }
	if d.Dial != nil {
		conn, err = d.Dial(rec)
	} else {
		var release func()
		conn, release, err = sshpkg.DefaultPool().Get(rec, sshpkg.DefaultOptions)
		if release != nil {
			closer = release
		}
	}
	if err != nil {
		return nil, nil, nil, errBadGateway("SSH 连接失败：" + sshpkg.DescribeError(err))
	}
	return &sshRunner{conn: conn}, rec, closer, nil
}

func (e *Engine) hostName(hostID string) string {
	d := e.deps
	if d.HostCreds == nil || hostID == "" {
		return ""
	}
	raw, err := d.HostCreds(hostID)
	if err != nil || raw == nil {
		return ""
	}
	if rec, ok := raw.(*models.HostRecord); ok && rec != nil {
		return rec.Name
	}
	if rec, ok := raw.(models.HostRecord); ok {
		return rec.Name
	}
	return ""
}

func (e *Engine) audit(typ, message, hostID, hostName string, meta map[string]any) {
	d := e.deps
	if d.Audit == nil {
		return
	}
	func() {
		defer func() { _ = recover() }()
		if meta == nil {
			meta = map[string]any{}
		}
		meta["plugin"] = PluginID
		d.Audit(typ, message, hostID, hostName, meta)
	}()
}

/* ------------------------------ channel delivery ------------------------------ */

// webhookClient is used for all outbound webhook requests.
var webhookClient = &http.Client{Timeout: 5 * time.Second}

// WebhookResult captures a webhook delivery attempt.
type WebhookResult struct {
	OK     bool
	Status int
	Error  string
}

// SendWebhook posts payload as JSON to the channel URL with optional custom
// headers and a 5s timeout (2xx counts as success).
func SendWebhook(ch Channel, payload any) WebhookResult {
	if ch.Type != "webhook" {
		return WebhookResult{OK: false, Error: "非 webhook 渠道"}
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return WebhookResult{OK: false, Error: "序列化 payload 失败"}
	}
	method := strings.ToUpper(strings.TrimSpace(ch.Method))
	if method == "" {
		method = "POST"
	}
	if method != "POST" && method != "PUT" {
		method = "POST"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, ch.URL, bytes.NewReader(body))
	if err != nil {
		return WebhookResult{OK: false, Error: "构造请求失败：" + err.Error()}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "Nebula-Console-Monitor/1.0")
	for k, v := range ch.Headers {
		req.Header.Set(k, v)
	}
	resp, err := webhookClient.Do(req)
	if err != nil {
		msg := err.Error()
		if ctx.Err() == context.DeadlineExceeded {
			msg = "请求超时（5s）"
		}
		return WebhookResult{OK: false, Error: msg}
	}
	defer resp.Body.Close()
	snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 256))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := fmt.Sprintf("HTTP %d", resp.StatusCode)
		if s := strings.TrimSpace(string(snippet)); s != "" {
			if len(s) > 120 {
				s = s[:120]
			}
			msg += "：" + s
		}
		return WebhookResult{OK: false, Status: resp.StatusCode, Error: msg}
	}
	return WebhookResult{OK: true, Status: resp.StatusCode}
}

// deliverChannels sends payload to all enabled channels. Browser channels are
// recorded as ok (the frontend polls /alerts/history for in-app toasts).
func deliverChannels(channels []Channel, payload any) []NotifyResult {
	out := make([]NotifyResult, 0, len(channels))
	for _, ch := range channels {
		if !ch.Enabled {
			continue
		}
		if ch.Type == "browser" {
			out = append(out, NotifyResult{ChannelID: ch.ID, OK: true, Status: "browser"})
			continue
		}
		res := SendWebhook(ch, payload)
		nr := NotifyResult{ChannelID: ch.ID, OK: res.OK}
		if !res.OK {
			nr.Error = res.Error
		}
		out = append(out, nr)
	}
	return out
}

/* ------------------------------ collection ------------------------------ */

// CollectResult is the response of GET /hosts?hostId= and POST /collect-now.
type CollectResult struct {
	HostID      string           `json:"hostId"`
	HostName    string           `json:"hostName,omitempty"`
	Metrics     *Metrics         `json:"metrics,omitempty"`
	Series      []SeriesPoint    `json:"series"`
	Latest      *MetricsSnapshot `json:"latest,omitempty"`
	CollectedAt int64            `json:"collectedAt"`
	Error       string           `json:"error,omitempty"`
	LastMetrics *MetricsSnapshot `json:"lastMetrics,omitempty"`
}

// HostsResult is the response of GET /hosts?hostId=.
type HostsResult struct {
	HostID      string           `json:"hostId"`
	HostName    string           `json:"hostName,omitempty"`
	Metrics     *Metrics         `json:"metrics"`
	Series      []SeriesPoint    `json:"series"`
	CollectedAt int64            `json:"collectedAt"`
	Error       string           `json:"error,omitempty"`
	LastMetrics *MetricsSnapshot `json:"lastMetrics,omitempty"`
}

// CollectNow collects a host once and evaluates rules. SSH failure is returned
// as an error string alongside nil metrics (and host_down rules are evaluated).
func (e *Engine) CollectNow(hostID string) CollectResult {
	hostID = strings.TrimSpace(hostID)
	res := CollectResult{HostID: hostID, Series: []SeriesPoint{}}
	runner, rec, closeFn, err := e.openHost(hostID)
	if err != nil {
		msg := err.Error()
		e.handleHostUnreachable(hostID, msg)
		res.Error = msg
		res.Latest, res.Series, res.LastMetrics = e.hostCache(hostID)
		res.CollectedAt = nowUnixMilli()
		res.HostName = e.hostName(hostID)
		return res
	}
	defer closeFn()
	res.HostName = rec.Name
	m, err := CollectMetrics(runner, 20*time.Second)
	if err != nil {
		msg := err.Error()
		e.handleHostUnreachable(hostID, msg)
		res.Error = msg
		res.Latest, res.Series, res.LastMetrics = e.hostCache(hostID)
		res.CollectedAt = nowUnixMilli()
		return res
	}
	e.storeSample(hostID, m, "collect-now")
	e.evaluateRulesForHost(hostID, rec.Name, m, runner)
	res.Metrics = m
	res.Latest, res.Series, res.LastMetrics = e.hostCache(hostID)
	res.CollectedAt = m.CollectedAt
	res.HostName = rec.Name
	return res
}

// hostCache returns copies of latest/series/lastMetrics for hostID.
func (e *Engine) hostCache(hostID string) (*MetricsSnapshot, []SeriesPoint, *MetricsSnapshot) {
	e.mu.Lock()
	defer e.mu.Unlock()
	var latest *MetricsSnapshot
	if v := e.store.Latest[hostID]; v != nil {
		cp := *v
		latest = &cp
	}
	series := append([]SeriesPoint{}, e.store.Series[hostID]...)
	return latest, series, latest
}

// storeSample updates latest, series ring and lastMetrics for hostID.
func (e *Engine) storeSample(hostID string, m *Metrics, source string) {
	e.mu.Lock()
	prev := e.lastMetrics[hostID]
	if prev == nil {
		if snap := e.store.Latest[hostID]; snap != nil {
			// reconstruct net counters for rate calculation
			prev = &Metrics{TS: snap.TS, NetRxBytes: snap.NetRxBytes, NetTxBytes: snap.NetTxBytes}
		}
	}
	ComputeRates(prev, m)
	e.lastMetrics[hostID] = m
	e.store.Latest[hostID] = snapshotOf(m)
	pts := append(e.store.Series[hostID], seriesOf(m))
	if len(pts) > MaxSeries {
		pts = pts[len(pts)-MaxSeries:]
	}
	e.store.Series[hostID] = pts
	e.saveLocked()
	e.mu.Unlock()
	_ = source
}

/* ------------------------------ rule evaluation ------------------------------ */

type evalOutcome struct {
	triggered bool
	value     float64
	hasValue  bool
}

// evaluateRulesForHost evaluates all enabled rules applicable to hostID using
// the freshly collected metrics m.
func (e *Engine) evaluateRulesForHost(hostID, hostName string, m *Metrics, runner Runner) {
	e.mu.Lock()
	rules := append([]Rule(nil), e.store.Rules...)
	e.mu.Unlock()
	for _, r := range rules {
		if !r.Enabled {
			continue
		}
		effHost := ruleEffectiveHost(r, hostID)
		if effHost != "" && effHost != hostID {
			// Rule targets a different host: reset our fail counter for this
			// host so stale state doesn't linger, then skip.
			e.resetFail(r.ID, hostID)
			continue
		}
		// Global status rules that require probing run against the host being
		// collected (effHost == hostID when global).
		if r.HostID != "" || (r.Target != nil && r.Target.HostID != "") {
			if effHost != hostID {
				continue
			}
		}
		var out evalOutcome
		switch {
		case IsNumericMetric(r.Metric):
			if m == nil {
				continue
			}
			v, ok := MetricValue(m, r.Metric)
			if !ok {
				continue
			}
			out.value = v
			out.triggered = EvaluateNumeric(r, v)
			out.hasValue = true
		case r.Metric == "host_down":
			// Host is reachable here; not down.
			out.value = 0
			out.triggered = EvaluateNumeric(r, 0)
			out.hasValue = true
		case r.Metric == "nginx_down":
			active, _, err := CheckNginxActive(runner)
			if err != nil {
				continue
			}
			v := 0.0
			if !active {
				v = 1
			}
			out.value, out.triggered = v, EvaluateNumeric(r, v)
			out.hasValue = true
		case r.Metric == "site_down":
			if r.Target == nil {
				continue
			}
			pr, err := ProbeSite(runner, r.Target.URL, r.Target.Domain, r.Target.Port)
			if err != nil {
				continue
			}
			v := 0.0
			if !pr.Up {
				v = 1
			}
			out.value, out.triggered = v, EvaluateNumeric(r, v)
			out.hasValue = true
		case r.Metric == "process_missing":
			if r.Target == nil || r.Target.ProcessName == "" {
				continue
			}
			n, err := CheckProcess(runner, r.Target.ProcessName)
			if err != nil {
				continue
			}
			v := 0.0
			if n == 0 {
				v = 1
			}
			out.value, out.triggered = v, EvaluateNumeric(r, v)
			out.hasValue = true
		}
		if !out.hasValue {
			continue
		}
		e.applyOutcome(r, hostID, hostName, out, "collect-now")
	}
}

// handleHostUnreachable evaluates host_down rules when SSH fails. Other
// metrics cannot be collected; their fail counters are left untouched.
func (e *Engine) handleHostUnreachable(hostID, reason string) {
	name := e.hostName(hostID)
	e.mu.Lock()
	rules := append([]Rule(nil), e.store.Rules...)
	e.mu.Unlock()
	for _, r := range rules {
		if !r.Enabled || r.Metric != "host_down" {
			continue
		}
		effHost := ruleEffectiveHost(r, hostID)
		if effHost != "" && effHost != hostID {
			continue
		}
		v := 1.0
		triggered := EvaluateNumeric(r, v)
		e.applyOutcome(r, hostID, name, evalOutcome{triggered: triggered, value: v, hasValue: true}, "host-down")
		if triggered {
			// Remember the last error in the message context.
			_ = reason
		}
	}
}

func ruleEffectiveHost(r Rule, currentHost string) string {
	if r.HostID != "" {
		return r.HostID
	}
	if r.Target != nil && r.Target.HostID != "" {
		return r.Target.HostID
	}
	_ = currentHost
	return ""
}

func (e *Engine) resetFail(ruleID, hostID string) {
	e.mu.Lock()
	delete(e.failCounts, ruleID+"|"+hostID)
	e.mu.Unlock()
}

func stateKey(ruleID, hostID string) string { return ruleID + "|" + hostID }

// applyOutcome updates fail counters, firing state, history and notifications.
func (e *Engine) applyOutcome(r Rule, hostID, hostName string, out evalOutcome, source string) {
	now := nowUnix()
	key := stateKey(r.ID, hostID)
	var fire bool
	var resolve bool
	var rec AlertRecord
	var channels []Channel
	interval := 0
	e.mu.Lock()
	if t := e.findTargetLocked(hostID); t != nil {
		interval = t.IntervalSec
	}
	if out.triggered {
		e.failCounts[key]++
		need := RequiredFails(r, interval)
		if e.failCounts[key] >= need {
			if !e.firing[key] {
				e.firing[key] = true
			}
			last := e.lastAlertAt[r.ID]
			if last == 0 || now-last >= int64(r.CooldownSec) {
				fire = true
				e.lastAlertAt[r.ID] = now
				e.lastNotify[key] = now
			}
		}
	} else {
		e.failCounts[key] = 0
		if e.firing[key] {
			e.firing[key] = false
			if r.NotifyResolved {
				resolve = true
				e.lastResolved[r.ID] = now
			}
		}
	}
	if fire || resolve {
		status := "firing"
		if resolve {
			status = "resolved"
		}
		v := out.value
		if r.Metric == "host_down" && resolve {
			v = 0
		}
		rec = AlertRecord{
			ID: newID("alert_"), TS: now, RuleID: r.ID, RuleName: r.Name,
			HostID: hostID, HostName: hostName, Metric: r.Metric, Value: v, Threshold: r.Threshold,
			Severity: r.Severity, Status: status,
			Message:  BuildAlertMessage(r, hostName, v),
			Notified: []NotifyResult{},
		}
		if r.Metric == "host_down" && fire && source == "host-down" {
			rec.Message += "（SSH 连接失败）"
		}
		e.store.History = append(e.store.History, rec)
		if len(e.store.History) > MaxHistory {
			e.store.History = e.store.History[len(e.store.History)-MaxHistory:]
		}
		for _, ch := range e.store.Channels {
			if ch.Enabled {
				channels = append(channels, ch)
			}
		}
		e.saveLocked()
	}
	if !fire && !resolve {
		e.mu.Unlock()
		return
	}
	// Deliver notifications without holding the engine lock.
	payload := BuildAlertPayload(rec)
	results := deliverChannels(channels, payload)
	rec.Notified = results
	for i := len(e.store.History) - 1; i >= 0; i-- {
		if e.store.History[i].ID == rec.ID {
			e.store.History[i].Notified = results
			break
		}
	}
	e.saveLocked()
	e.mu.Unlock()

	meta := map[string]any{"ruleId": r.ID, "ruleName": r.Name, "metric": r.Metric, "value": rec.Value, "threshold": r.Threshold, "severity": r.Severity, "hostId": hostID, "status": rec.Status}
	if rec.Status == "resolved" {
		e.audit("plugin", "告警恢复："+r.Name+" "+rec.Message, hostID, hostName, meta)
	} else {
		typ := "plugin"
		if r.Severity == "critical" {
			typ = "error"
		}
		e.audit(typ, "告警触发："+r.Name+" "+rec.Message, hostID, hostName, meta)
	}
}

func (e *Engine) findTargetLocked(hostID string) *Target {
	for i := range e.store.Targets {
		if e.store.Targets[i].HostID == hostID {
			return &e.store.Targets[i]
		}
	}
	return nil
}

/* ------------------------------ background collector ------------------------------ */

// ensureStarted lazily launches the background collector goroutine. It runs
// for the lifetime of the host process.
func (e *Engine) ensureStarted() {
	if os.Getenv("NEBULA_MONITOR_DISABLE_COLLECTOR") == "1" {
		return
	}
	e.mu.Lock()
	if e.started {
		e.mu.Unlock()
		return
	}
	e.started = true
	e.mu.Unlock()
	go e.collectorLoop()
}

func (e *Engine) collectorLoop() {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	// Initial quick tick so targets collect soon after start.
	for {
		select {
		case <-e.stopCh:
			return
		case <-ticker.C:
			e.collectorTick()
		}
	}
}

// StopCollector stops the background loop (used in tests).
func (e *Engine) StopCollector() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.started {
		close(e.stopCh)
		e.started = false
	}
}

func (e *Engine) collectorTick() {
	now := nowUnix()
	e.mu.Lock()
	targets := append([]Target(nil), e.store.Targets...)
	e.mu.Unlock()
	for _, t := range targets {
		if !t.Enabled {
			continue
		}
		iv := t.IntervalSec
		if iv < 1 {
			iv = DefaultIntervalSec
		}
		e.mu.Lock()
		key := "bg|" + t.HostID
		if e.collecting[key] {
			e.mu.Unlock()
			continue
		}
		last := e.lastCollect[t.HostID]
		if last != 0 && now-last < int64(iv) {
			e.mu.Unlock()
			continue
		}
		e.collecting[key] = true
		e.lastCollect[t.HostID] = now
		e.mu.Unlock()
		go func(hostID string) {
			defer func() {
				e.mu.Lock()
				delete(e.collecting, "bg|"+hostID)
				e.mu.Unlock()
			}()
			e.backgroundCollect(hostID)
		}(t.HostID)
	}
}

// backgroundCollect is the unattended collection path: a short connect
// timeout avoids piling up on unreachable hosts.
func (e *Engine) backgroundCollect(hostID string) {
	runner, rec, closeFn, err := e.openHost(hostID)
	if err != nil {
		e.handleHostUnreachable(hostID, err.Error())
		return
	}
	defer closeFn()
	m, err := CollectMetrics(runner, 20*time.Second)
	if err != nil {
		e.handleHostUnreachable(hostID, err.Error())
		return
	}
	e.storeSample(hostID, m, "background")
	e.evaluateRulesForHost(hostID, rec.Name, m, runner)
}

/* ------------------------------ query helpers ------------------------------ */

// SeriesRange returns series points within the requested range.
func (e *Engine) SeriesRange(hostID, rng string) []SeriesPoint {
	var dur int64
	switch rng {
	case "1h":
		dur = 3600
	case "6h":
		dur = 6 * 3600
	case "12h":
		dur = 12 * 3600
	default:
		dur = 3600
	}
	cutoff := nowUnix() - dur
	e.mu.Lock()
	defer e.mu.Unlock()
	src := e.store.Series[hostID]
	out := make([]SeriesPoint, 0, len(src))
	for _, p := range src {
		if p.TS >= cutoff {
			out = append(out, p)
		}
	}
	if out == nil {
		out = []SeriesPoint{}
	}
	return out
}

// HistoryFilter filters history records.
type HistoryFilter struct {
	Limit    int
	Severity string
	RuleID   string
	HostID   string
	Since    int64
	Status   string
}

// QueryAlerts returns filtered history (newest first?) — we keep chronological
// order for the timeline, filtered and limited to the most recent records.
func (e *Engine) QueryAlerts(f HistoryFilter) []AlertRecord {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := make([]AlertRecord, 0, len(e.store.History))
	for _, h := range e.store.History {
		if f.Severity != "" && h.Severity != f.Severity {
			continue
		}
		if f.RuleID != "" && h.RuleID != f.RuleID {
			continue
		}
		if f.HostID != "" && h.HostID != f.HostID {
			continue
		}
		if f.Since > 0 && h.TS < f.Since {
			continue
		}
		if f.Status != "" && h.Status != f.Status {
			continue
		}
		cp := h
		cp.Notified = append([]NotifyResult{}, h.Notified...)
		out = append(out, cp)
	}
	if f.Limit > 0 && len(out) > f.Limit {
		out = out[len(out)-f.Limit:]
	}
	return out
}

// LatestSnapshots returns latest snapshots sorted by hostId.
func (e *Engine) LatestSnapshots() []map[string]any {
	e.mu.Lock()
	defer e.mu.Unlock()
	ids := make([]string, 0, len(e.store.Latest))
	for id := range e.store.Latest {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	out := make([]map[string]any, 0, len(ids))
	for _, id := range ids {
		snap := e.store.Latest[id]
		if snap == nil {
			continue
		}
		row := map[string]any{
			"hostId": id, "ts": snap.TS, "metrics": snap,
			"latest": snap,
		}
		out = append(out, row)
	}
	return out
}
