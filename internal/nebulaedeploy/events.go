package nebulaedeploy

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// RTEvent is one realtime event persisted in nd_realtime_events and fanned out
// to SSE subscribers. Seq is the global monotonically increasing cursor used
// for Last-Event-ID resume.
type RTEvent struct {
	Seq      int64          `json:"seq"`
	Type     string         `json:"type"` // deploy | confirmation | domain | db
	Kind     string         `json:"kind"` // deploy: step_start|step_end|log|status|done|preview_started ; confirmation: pending|approved|executed|failed|rejected|expired
	DeployID string         `json:"deployId,omitempty"`
	AppID    string         `json:"appId,omitempty"`
	User     string         `json:"user,omitempty"`
	Stage    string         `json:"stage,omitempty"`
	Message  string         `json:"message,omitempty"`
	Data     map[string]any `json:"data,omitempty"`
	TS       string         `json:"ts"`
}

// eventFilter selects persisted events.
type eventFilter struct {
	After    int64
	DeployID string
	AppID    string
	User     string
	Types    []string
	Limit    int
}

// eventSub is one live SSE / long-poll subscriber.
type eventSub struct {
	ch       chan RTEvent
	deployID string
	appID    string
	user     string
	types    map[string]bool
}

// eventHub is the in-process fanout hub plus a bounded ring buffer.
type eventHub struct {
	mu      sync.Mutex
	subs    map[int]*eventSub
	nextID  int
	ring    []RTEvent
	ringMax int
	seq     int64 // fallback sequence when the DB is unavailable
}

func newEventHub() *eventHub {
	return &eventHub{subs: map[int]*eventSub{}, ringMax: 2000}
}

func (h *eventHub) publish(ev RTEvent) {
	h.mu.Lock()
	if ev.Seq == 0 {
		h.seq++
		ev.Seq = h.seq
	} else if ev.Seq > h.seq {
		h.seq = ev.Seq
	}
	h.ring = append(h.ring, ev)
	if len(h.ring) > h.ringMax {
		h.ring = append([]RTEvent(nil), h.ring[len(h.ring)-h.ringMax:]...)
	}
	subs := make([]*eventSub, 0, len(h.subs))
	for _, s := range h.subs {
		subs = append(subs, s)
	}
	h.mu.Unlock()
	for _, s := range subs {
		if !s.matches(ev) {
			continue
		}
		select {
		case s.ch <- ev:
		default:
			// Slow consumer: drop the live notification; it can resume via Last-Event-ID.
		}
	}
}

func (s *eventSub) matches(ev RTEvent) bool {
	if s.deployID != "" && ev.DeployID != s.deployID {
		return false
	}
	if s.appID != "" && ev.AppID != s.appID {
		return false
	}
	if s.user != "" && ev.User != "" && ev.User != s.user {
		return false
	}
	if len(s.types) > 0 && !s.types[ev.Type] {
		return false
	}
	return true
}

func (h *eventHub) subscribe(deployID, appID, user string, types []string) (int, chan RTEvent) {
	typeSet := map[string]bool{}
	for _, t := range types {
		t = strings.ToLower(strings.TrimSpace(t))
		if t != "" {
			typeSet[t] = true
		}
	}
	sub := &eventSub{ch: make(chan RTEvent, 256), deployID: deployID, appID: appID, user: user}
	if len(typeSet) > 0 {
		sub.types = typeSet
	}
	h.mu.Lock()
	h.nextID++
	id := h.nextID
	h.subs[id] = sub
	h.mu.Unlock()
	return id, sub.ch
}

func (h *eventHub) unsubscribe(id int) {
	// The channel is intentionally not closed: publish copies the subscriber
	// list under h.mu and sends after unlocking, so closing here could race
	// with an in-flight send. Removing the entry lets the channel be GC'd.
	h.mu.Lock()
	delete(h.subs, id)
	h.mu.Unlock()
}

/* ---------------- per-App realtime state ---------------- */

type rtState struct {
	hub        *eventHub
	schemaMu   sync.Mutex
	schemaGen  uint64
	schemaDone bool
}

var rtStates sync.Map // map[*App]*rtState

func (a *App) realtimeState() *rtState {
	if v, ok := rtStates.Load(a); ok {
		return v.(*rtState)
	}
	st := &rtState{hub: newEventHub()}
	actual, _ := rtStates.LoadOrStore(a, st)
	return actual.(*rtState)
}

func (a *App) hub() *eventHub { return a.realtimeState().hub }

const realtimeSchemaSQL = `
CREATE TABLE IF NOT EXISTS nd_realtime_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  deploy_id TEXT NOT NULL DEFAULT '',
  app_id TEXT NOT NULL DEFAULT '',
  user TEXT NOT NULL DEFAULT 'admin',
  type TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',
  data_json TEXT NOT NULL DEFAULT '{}',
  ts TEXT NOT NULL
)`

var realtimeSchemaStmts = []string{
	realtimeSchemaSQL,
	`CREATE INDEX IF NOT EXISTS ix_nd_realtime_events_deploy ON nd_realtime_events(deploy_id, seq)`,
	`CREATE INDEX IF NOT EXISTS ix_nd_realtime_events_type ON nd_realtime_events(type, seq)`,
	`CREATE INDEX IF NOT EXISTS ix_nd_realtime_events_app ON nd_realtime_events(app_id, seq)`,
	`CREATE TABLE IF NOT EXISTS nd_previews (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  port INTEGER NOT NULL DEFAULT 0,
  instance_json TEXT NOT NULL DEFAULT '{}',
  data_dir TEXT NOT NULL DEFAULT '',
  log_path TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'running',
  health_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL DEFAULT '',
  stopped_at TEXT NOT NULL DEFAULT ''
)`,
	`CREATE INDEX IF NOT EXISTS ix_nd_previews_app ON nd_previews(app_id, status)`,
}

// ensureRealtimeSchema lazily creates the v1 realtime tables (idempotent; keyed
// on the host DB generation so it re-runs after a database restore).
func (a *App) ensureRealtimeSchema(ctx context.Context) {
	db := a.currentDB()
	if db == nil {
		return
	}
	st := a.realtimeState()
	gen := db.Generation()
	st.schemaMu.Lock()
	defer st.schemaMu.Unlock()
	if st.schemaDone && st.schemaGen == gen {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	for _, stmt := range realtimeSchemaStmts {
		if _, err := db.ExecContext(ctx, stmt); err != nil {
			return
		}
	}
	st.schemaGen = gen
	st.schemaDone = true
}

/* ---------------- publish helpers ---------------- */

// publishEvent persists ev to nd_realtime_events (or falls back to the in-memory
// ring/sequence when the DB is unavailable) and fans it out to live subscribers.
func (a *App) publishEvent(ctx context.Context, ev RTEvent) RTEvent {
	if a == nil {
		return ev
	}
	if ev.TS == "" {
		ev.TS = nowISO()
	}
	if ev.User == "" {
		ev.User = "admin"
	}
	ev.Message = RedactString(ev.Message)
	if ev.Data != nil {
		ev.Data = RedactMap(ev.Data)
	}
	bg, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	a.ensureRealtimeSchema(bg)
	if db := a.currentDB(); db != nil {
		res, err := db.ExecContext(bg, `INSERT INTO nd_realtime_events(deploy_id,app_id,user,type,kind,stage,message,data_json,ts) VALUES(?,?,?,?,?,?,?,?,?)`,
			ev.DeployID, ev.AppID, ev.User, ev.Type, ev.Kind, ev.Stage, ev.Message, marshalJSON(ev.Data), ev.TS)
		if err == nil {
			if id, err2 := res.LastInsertId(); err2 == nil && id > 0 {
				ev.Seq = id
			}
		}
	}
	a.hub().publish(ev)
	return ev
}

func (a *App) emitDeploy(ctx context.Context, dep *Deployment, kind, stage, msg string, data map[string]any) {
	if dep == nil {
		return
	}
	user := "admin"
	if app, _ := a.getApp(context.Background(), dep.AppID); app != nil && app.User != "" {
		user = app.User
	}
	a.publishEvent(ctx, RTEvent{Type: "deploy", Kind: kind, DeployID: dep.ID, AppID: dep.AppID, User: canonicalUser(user), Stage: stage, Message: msg, Data: data})
}

func (a *App) emitLogLines(ctx context.Context, dep *Deployment, lines []string) {
	for _, l := range lines {
		l = strings.TrimSpace(strings.TrimRight(l, "\r\n"))
		if l == "" {
			continue
		}
		a.emitDeploy(ctx, dep, "log", "", l, map[string]any{"level": "info", "version": dep.Version})
	}
}

func (a *App) emitRuntimeLogTail(ctx context.Context, dep *Deployment, logPath string, max int) {
	if max <= 0 {
		max = 5
	}
	lines, _ := tailLines(logPath, max)
	a.emitLogLines(ctx, dep, lines)
}

// finishDeployEvents returns a deferred function that publishes the final
// status and terminal "done" event (closing SSE streams) once a deployment
// attempt returns, using the freshest persisted state.
func (a *App) finishDeployEvents(dep *Deployment) func() {
	return func() {
		if dep == nil {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		cur := dep
		if fresh, err := a.getDeployment(ctx, dep.ID); err == nil && fresh != nil {
			cur = fresh
		}
		a.emitDeploy(ctx, cur, "status", "", "部署状态："+cur.Status, map[string]any{"status": cur.Status, "version": cur.Version, "kind": cur.Kind, "errorCode": cur.ErrorCode, "errorMessage": cur.ErrorMessage})
		a.emitDeploy(ctx, cur, "done", "", "部署结束："+cur.Status, map[string]any{
			"status": cur.Status, "version": cur.Version, "kind": cur.Kind, "ok": cur.Status == "succeeded",
			"errorCode": cur.ErrorCode, "errorMessage": cur.ErrorMessage, "deployId": cur.ID, "appId": cur.AppID,
			"steps": len(cur.Stages), "finishedAt": cur.FinishedAt,
		})
	}
}

func (a *App) emitConfirmation(ctx context.Context, c *Confirmation, kind, msg string) {
	if c == nil {
		return
	}
	data := map[string]any{
		"confirmationId": c.ID, "action": c.Action, "status": c.Status, "title": c.Title, "summary": c.Summary,
		"confirmUrl": c.ConfirmURL, "requiresSecond": c.RequiresSecond, "expiresAt": c.ExpiresAt,
		"decidedAt": c.DecidedAt, "decidedBy": c.DecidedBy,
	}
	if c.ErrorCode != "" {
		data["errorCode"] = c.ErrorCode
	}
	a.publishEvent(ctx, RTEvent{Type: "confirmation", Kind: kind, AppID: c.AppID, User: canonicalUser(c.User), Message: msg, Data: data})
	if kind != "pending" {
		a.event("deploy.confirm."+kind, map[string]any{"id": c.ID, "action": c.Action, "status": c.Status, "appId": c.AppID})
	}
}

func (a *App) emitDomain(ctx context.Context, d *Domain, app *AppModel, kind, msg string) {
	if d == nil {
		return
	}
	user := "admin"
	if app != nil && app.User != "" {
		user = app.User
	}
	a.publishEvent(ctx, RTEvent{Type: "domain", Kind: kind, AppID: d.AppID, User: canonicalUser(user), Message: msg, Data: map[string]any{
		"domainId": d.ID, "domain": d.Domain, "status": d.Status, "dnsOk": d.DNSOK,
		"certExpiresAt": d.CertExpiresAt, "lastError": d.LastError,
	}})
}

func (a *App) emitDB(ctx context.Context, d *Database, kind, msg string, extra map[string]any) {
	if d == nil {
		return
	}
	data := map[string]any{"dbId": d.ID, "name": d.Name, "engine": d.Engine, "mode": d.Mode, "status": d.Status}
	for k, v := range extra {
		data[k] = v
	}
	a.publishEvent(ctx, RTEvent{Type: "db", Kind: kind, AppID: d.AppID, User: canonicalUser(d.User), Message: msg, Data: data})
}

/* ---------------- query ---------------- */

func (a *App) queryEvents(ctx context.Context, f eventFilter) ([]RTEvent, error) {
	bg := ctx
	if bg == nil {
		bg = context.Background()
	}
	a.ensureRealtimeSchema(bg)
	db := a.currentDB()
	if db == nil {
		// Fallback to the in-memory ring when no DB is available.
		all := a.hub().ringSnapshot()
		out := []RTEvent{}
		for _, ev := range all {
			if f.After > 0 && ev.Seq <= f.After {
				continue
			}
			if f.DeployID != "" && ev.DeployID != f.DeployID {
				continue
			}
			if f.AppID != "" && ev.AppID != f.AppID {
				continue
			}
			if f.User != "" && ev.User != "" && ev.User != f.User {
				continue
			}
			if len(f.Types) > 0 && !containsStr(f.Types, ev.Type) {
				continue
			}
			out = append(out, ev)
		}
		if f.Limit > 0 && len(out) > f.Limit {
			out = out[:f.Limit]
		}
		return out, nil
	}
	q := `SELECT seq,deploy_id,app_id,user,type,kind,stage,message,data_json,ts FROM nd_realtime_events`
	conds := []string{}
	args := []any{}
	if f.After > 0 {
		conds = append(conds, "seq > ?")
		args = append(args, f.After)
	}
	if f.DeployID != "" {
		conds = append(conds, "deploy_id = ?")
		args = append(args, f.DeployID)
	}
	if f.AppID != "" {
		conds = append(conds, "app_id = ?")
		args = append(args, f.AppID)
	}
	if f.User != "" {
		conds = append(conds, "(user = ? OR user = '')")
		args = append(args, f.User)
	}
	if len(f.Types) > 0 {
		phs := make([]string, len(f.Types))
		for i, t := range f.Types {
			phs[i] = "?"
			args = append(args, t)
		}
		conds = append(conds, "type IN ("+strings.Join(phs, ",")+")")
	}
	if len(conds) > 0 {
		q += " WHERE " + strings.Join(conds, " AND ")
	}
	q += " ORDER BY seq ASC"
	limit := f.Limit
	if limit <= 0 || limit > 5000 {
		limit = 2000
	}
	q += " LIMIT ?"
	args = append(args, limit)
	rows, err := db.QueryContext(bg, q, args...)
	if err != nil {
		return []RTEvent{}, err
	}
	defer rows.Close()
	out := []RTEvent{}
	for rows.Next() {
		var ev RTEvent
		var data string
		if err := rows.Scan(&ev.Seq, &ev.DeployID, &ev.AppID, &ev.User, &ev.Type, &ev.Kind, &ev.Stage, &ev.Message, &data, &ev.TS); err != nil {
			continue
		}
		if strings.TrimSpace(data) != "" && data != "{}" {
			_ = json.Unmarshal([]byte(data), &ev.Data)
		}
		out = append(out, ev)
	}
	return out, nil
}

func (h *eventHub) ringSnapshot() []RTEvent {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]RTEvent, len(h.ring))
	copy(out, h.ring)
	return out
}

func containsStr(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func parseEventTypes(raw string, def []string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return def
	}
	out := []string{}
	seen := map[string]bool{}
	for _, p := range strings.Split(raw, ",") {
		p = strings.ToLower(strings.TrimSpace(p))
		if p == "" || seen[p] {
			continue
		}
		switch p {
		case "deploy", "confirmation", "domain", "db":
			seen[p] = true
			out = append(out, p)
		}
	}
	if len(out) == 0 {
		return def
	}
	return out
}

func lastEventIDOf(r *http.Request) int64 {
	raw := strings.TrimSpace(r.Header.Get("Last-Event-ID"))
	if raw == "" {
		raw = strings.TrimSpace(r.URL.Query().Get("lastEventId"))
	}
	if raw == "" {
		raw = strings.TrimSpace(r.URL.Query().Get("last_event_id"))
	}
	if strings.Contains(raw, "_") {
		// tolerate "<deployId>_<seq>" style cursors
		if i := strings.LastIndex(raw, "_"); i >= 0 {
			raw = raw[i+1:]
		}
	}
	n, _ := strconv.ParseInt(raw, 10, 64)
	if n < 0 {
		n = 0
	}
	return n
}

func sseHeartbeatInterval() time.Duration {
	ms := envInt("NEBULA_DEPLOY_SSE_HEARTBEAT_MS", 15000)
	if ms < 20 {
		ms = 20
	}
	return time.Duration(ms) * time.Millisecond
}

type sseWriter struct {
	w  http.ResponseWriter
	rc *http.ResponseController
}

func newSSEWriter(w http.ResponseWriter) (*sseWriter, bool) {
	h := w.Header()
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-cache, no-transform")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	s := &sseWriter{w: w, rc: http.NewResponseController(w)}
	_, _ = io.WriteString(w, ": connected\n\n")
	_ = s.rc.Flush()
	return s, true
}

func (s *sseWriter) writeEvent(ev RTEvent, eventName string) error {
	if eventName == "" {
		eventName = ev.Kind
	}
	if eventName == "" {
		eventName = ev.Type
	}
	payload := marshalJSON(ev)
	if _, err := fmt.Fprintf(s.w, "id: %d\nevent: %s\ndata: %s\n\n", ev.Seq, eventName, payload); err != nil {
		return err
	}
	return s.rc.Flush()
}

func (s *sseWriter) heartbeat() error {
	if _, err := io.WriteString(s.w, ": heartbeat\n\n"); err != nil {
		return err
	}
	return s.rc.Flush()
}

/* ---------------- deploy SSE ---------------- */

func isTerminalDeployStatus(status string) bool {
	switch status {
	case "succeeded", "failed", "rolled_back", "noop":
		return true
	}
	return false
}

// streamDeployEvents serves the SSE stream for one deployment: replay from
// Last-Event-ID then live events until the terminal "done" event.
func (a *App) streamDeployEvents(w http.ResponseWriter, r *http.Request, dep *Deployment) {
	ctx := r.Context()
	lastID := lastEventIDOf(r)
	subID, ch := a.hub().subscribe(dep.ID, "", "", []string{"deploy"})
	defer a.hub().unsubscribe(subID)

	sse, _ := newSSEWriter(w)
	hist, _ := a.queryEvents(ctx, eventFilter{After: lastID, DeployID: dep.ID, Types: []string{"deploy"}, Limit: 5000})
	lastSent := lastID
	sentDone := false
	for _, ev := range hist {
		if ev.Seq <= lastSent {
			continue
		}
		if err := sse.writeEvent(ev, ""); err != nil {
			return
		}
		lastSent = ev.Seq
		if ev.Kind == "done" {
			sentDone = true
		}
	}
	cur := dep
	if fresh, err := a.getDeployment(ctx, dep.ID); err == nil && fresh != nil {
		cur = fresh
	}
	if isTerminalDeployStatus(cur.Status) {
		if !sentDone {
			ev := RTEvent{Seq: lastSent, Type: "deploy", Kind: "done", DeployID: cur.ID, AppID: cur.AppID, Message: "部署结束：" + cur.Status,
				Data: map[string]any{"status": cur.Status, "version": cur.Version, "ok": cur.Status == "succeeded", "deployId": cur.ID}, TS: nowISO()}
			_ = sse.writeEvent(ev, "done")
		}
		return
	}
	hb := time.NewTicker(sseHeartbeatInterval())
	defer hb.Stop()
	wake := time.NewTicker(2 * time.Second)
	defer wake.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-hb.C:
			if err := sse.heartbeat(); err != nil {
				return
			}
		case <-wake.C:
			// Safety net: if the deployment reached a terminal state without a
			// live done event (e.g. server restart), close the stream.
			if fresh, err := a.getDeployment(ctx, dep.ID); err == nil && fresh != nil && isTerminalDeployStatus(fresh.Status) {
				// Drain any queued live events first.
			drain:
				for {
					select {
					case ev := <-ch:
						if ev.Seq != 0 && ev.Seq <= lastSent {
							continue
						}
						_ = sse.writeEvent(ev, "")
						lastSent = ev.Seq
						if ev.Kind == "done" {
							return
						}
					default:
						break drain
					}
				}
				ev := RTEvent{Seq: lastSent, Type: "deploy", Kind: "done", DeployID: fresh.ID, AppID: fresh.AppID, Message: "部署结束：" + fresh.Status,
					Data: map[string]any{"status": fresh.Status, "version": fresh.Version, "ok": fresh.Status == "succeeded", "deployId": fresh.ID}, TS: nowISO()}
				_ = sse.writeEvent(ev, "done")
				return
			}
		case ev, ok := <-ch:
			if !ok {
				return
			}
			if ev.Seq != 0 && ev.Seq <= lastSent {
				continue
			}
			if err := sse.writeEvent(ev, ""); err != nil {
				return
			}
			lastSent = ev.Seq
			if ev.Kind == "done" {
				return
			}
		}
	}
}

func (a *App) deploymentForConsole(r *http.Request, depID string) (*Deployment, *apiError) {
	ctx := r.Context()
	dep, err := a.getDeployment(ctx, depID)
	if err != nil || dep == nil {
		return nil, newAPIError(404, "ND_E_NOT_FOUND", "部署记录不存在："+depID, map[string]any{"deployId": depID})
	}
	user := consoleUser(r)
	if app, _ := a.getApp(ctx, dep.AppID); app != nil && app.User != "" && canonicalUser(app.User) != user {
		return nil, newAPIError(403, "ND_E_FORBIDDEN", "无权查看该部署记录", nil)
	}
	return dep, nil
}

func (a *App) handleConsoleDeployEventsSSE(w http.ResponseWriter, r *http.Request) {
	dep, apiErr := a.deploymentForConsole(r, r.PathValue("deployId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	a.streamDeployEvents(w, r, dep)
}

func (a *App) buildDeploymentDetail(ctx context.Context, dep *Deployment) map[string]any {
	a.ensureRealtimeSchema(ctx)
	events, _ := a.queryEvents(ctx, eventFilter{DeployID: dep.ID, Types: []string{"deploy"}, Limit: 5000})
	logs := []string{}
	steps := []StageInfo{}
	if dep.Stages != nil {
		steps = dep.Stages
	}
	okCount, failCount, runCount := 0, 0, 0
	for _, s := range steps {
		switch s.Status {
		case "succeeded":
			okCount++
		case "failed":
			failCount++
		case "running":
			runCount++
		}
	}
	for _, ev := range events {
		if ev.Kind == "log" && strings.TrimSpace(ev.Message) != "" {
			logs = append(logs, ev.Message)
		}
	}
	stepSummary := map[string]any{
		"total": len(steps), "succeeded": okCount, "failed": failCount, "running": runCount,
		"logLines": len(logs), "eventCount": len(events),
		"names": stageNames(steps),
	}
	return map[string]any{
		"ok": true, "deployId": dep.ID, "appId": dep.AppID, "version": dep.Version, "kind": dep.Kind, "status": dep.Status,
		"deployment": dep, "steps": steps, "stages": steps, "stepSummary": stepSummary,
		"logs": logs, "events": events, "total": len(events),
	}
}

func stageNames(steps []StageInfo) []string {
	out := make([]string, 0, len(steps))
	for _, s := range steps {
		out = append(out, s.Name)
	}
	return out
}

func (a *App) handleConsoleDeploymentDetail(w http.ResponseWriter, r *http.Request) {
	dep, apiErr := a.deploymentForConsole(r, r.PathValue("deployId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	writeJSON(w, 200, a.buildDeploymentDetail(r.Context(), dep))
}

func (a *App) handleConsoleDeploymentLog(w http.ResponseWriter, r *http.Request) {
	dep, apiErr := a.deploymentForConsole(r, r.PathValue("deployId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	detail := a.buildDeploymentDetail(r.Context(), dep)
	writeJSON(w, 200, map[string]any{"ok": true, "deployId": dep.ID, "logs": detail["logs"], "events": detail["events"], "steps": detail["steps"], "stepSummary": detail["stepSummary"]})
}

func (a *App) handleAgentDeploymentDetail(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	dep, err := a.getDeployment(r.Context(), r.PathValue("deployId"))
	if err != nil || dep == nil {
		writeAPIError(w, newAPIError(404, "ND_E_NOT_FOUND", "部署记录不存在", nil))
		return
	}
	if _, apiErr := a.requireAppAccess(r, ac, dep.AppID); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	writeJSON(w, 200, a.buildDeploymentDetail(r.Context(), dep))
}

func (a *App) handleAgentDeployEventsSSE(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	dep, err := a.getDeployment(r.Context(), r.PathValue("deployId"))
	if err != nil || dep == nil {
		writeAPIError(w, newAPIError(404, "ND_E_NOT_FOUND", "部署记录不存在", nil))
		return
	}
	if _, apiErr := a.requireAppAccess(r, ac, dep.AppID); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	a.streamDeployEvents(w, r, dep)
}

/* ---------------- console global events SSE + long poll ---------------- */

var allEventTypes = []string{"deploy", "confirmation", "domain", "db"}

func (a *App) handleConsoleEventsSSE(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	user := consoleUser(r)
	types := parseEventTypes(r.URL.Query().Get("types"), allEventTypes)
	appID := strings.TrimSpace(r.URL.Query().Get("appId"))
	lastID := lastEventIDOf(r)
	timeoutSec := 0
	if v := r.URL.Query().Get("timeoutSec"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 && n <= 300 {
			timeoutSec = n
		}
	}
	subID, ch := a.hub().subscribe("", appID, user, types)
	defer a.hub().unsubscribe(subID)

	sse, _ := newSSEWriter(w)
	hist, _ := a.queryEvents(ctx, eventFilter{After: lastID, AppID: appID, User: user, Types: types, Limit: 2000})
	lastSent := lastID
	for _, ev := range hist {
		if ev.Seq <= lastSent {
			continue
		}
		if err := sse.writeEvent(ev, ev.Type); err != nil {
			return
		}
		lastSent = ev.Seq
	}
	hb := time.NewTicker(sseHeartbeatInterval())
	defer hb.Stop()
	var timeoutC <-chan time.Time
	if timeoutSec > 0 {
		t := time.NewTimer(time.Duration(timeoutSec) * time.Second)
		defer t.Stop()
		timeoutC = t.C
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-timeoutC:
			_, _ = io.WriteString(w, "event: close\ndata: {\"reason\":\"timeout\"}\n\n")
			_ = sse.rc.Flush()
			return
		case <-hb.C:
			if err := sse.heartbeat(); err != nil {
				return
			}
		case ev, ok := <-ch:
			if !ok {
				return
			}
			if ev.Seq != 0 && ev.Seq <= lastSent {
				continue
			}
			if err := sse.writeEvent(ev, ev.Type); err != nil {
				return
			}
			lastSent = ev.Seq
		}
	}
}

// handleConsoleEventsPoll is a long-poll alternative to the SSE stream.
// GET /console/events/poll?types=&since=<seq>&timeoutSec=25&appId=
func (a *App) handleConsoleEventsPoll(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	user := consoleUser(r)
	types := parseEventTypes(r.URL.Query().Get("types"), allEventTypes)
	appID := strings.TrimSpace(r.URL.Query().Get("appId"))
	since := lastEventIDOf(r)
	if q := strings.TrimSpace(r.URL.Query().Get("since")); q != "" {
		if n, err := strconv.ParseInt(q, 10, 64); err == nil && n > 0 {
			since = n
		}
	}
	timeoutSec := 25
	if v := r.URL.Query().Get("timeoutSec"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 && n <= 30 {
			timeoutSec = n
		}
	}
	subID, ch := a.hub().subscribe("", appID, user, types)
	defer a.hub().unsubscribe(subID)
	hist, _ := a.queryEvents(ctx, eventFilter{After: since, AppID: appID, User: user, Types: types, Limit: 200})
	if len(hist) > 0 {
		writeJSON(w, 200, map[string]any{"ok": true, "events": hist, "total": len(hist), "lastEventId": hist[len(hist)-1].Seq, "timedOut": false})
		return
	}
	timer := time.NewTimer(time.Duration(timeoutSec) * time.Second)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return
	case <-timer.C:
		writeJSON(w, 200, map[string]any{"ok": true, "events": []RTEvent{}, "total": 0, "lastEventId": since, "timedOut": true})
		return
	case ev, ok := <-ch:
		if !ok {
			return
		}
		out := []RTEvent{ev}
		last := since
		if ev.Seq > last {
			last = ev.Seq
		}
		// Collect any other queued events.
	drain:
		for {
			select {
			case ev2, ok2 := <-ch:
				if !ok2 {
					break drain
				}
				if ev2.Seq > last {
					out = append(out, ev2)
					last = ev2.Seq
				}
			default:
				break drain
			}
		}
		writeJSON(w, 200, map[string]any{"ok": true, "events": out, "total": len(out), "lastEventId": last, "timedOut": false})
	}
}

// handleConsoleAppEventsSSE streams deploy events for all deployments of one app.
func (a *App) handleConsoleAppEventsSSE(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	app, apiErr := a.requireApp(ctx, r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if app.User != "" && canonicalUser(app.User) != consoleUser(r) {
		writeAPIError(w, newAPIError(403, "ND_E_FORBIDDEN", "无权查看该应用事件", nil))
		return
	}
	types := parseEventTypes(r.URL.Query().Get("types"), []string{"deploy"})
	lastID := lastEventIDOf(r)
	timeoutSec := 0
	if v := r.URL.Query().Get("timeoutSec"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 && n <= 300 {
			timeoutSec = n
		}
	}
	subID, ch := a.hub().subscribe("", app.ID, "", types)
	defer a.hub().unsubscribe(subID)
	sse, _ := newSSEWriter(w)
	hist, _ := a.queryEvents(ctx, eventFilter{After: lastID, AppID: app.ID, Types: types, Limit: 2000})
	lastSent := lastID
	for _, ev := range hist {
		if ev.Seq <= lastSent {
			continue
		}
		if err := sse.writeEvent(ev, ev.Type); err != nil {
			return
		}
		lastSent = ev.Seq
	}
	hb := time.NewTicker(sseHeartbeatInterval())
	defer hb.Stop()
	var timeoutC <-chan time.Time
	if timeoutSec > 0 {
		t := time.NewTimer(time.Duration(timeoutSec) * time.Second)
		defer t.Stop()
		timeoutC = t.C
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-timeoutC:
			return
		case <-hb.C:
			if err := sse.heartbeat(); err != nil {
				return
			}
		case ev, ok := <-ch:
			if !ok {
				return
			}
			if ev.Seq != 0 && ev.Seq <= lastSent {
				continue
			}
			if err := sse.writeEvent(ev, ev.Type); err != nil {
				return
			}
			lastSent = ev.Seq
		}
	}
}

var _ = sql.ErrNoRows
