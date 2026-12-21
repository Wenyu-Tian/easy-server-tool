package wenyubots

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/agentrt"
)

// Status constants for runs, tasks, dispatches and needs (see contract §2.3).
const (
	RunPlanning     = "planning"
	RunAwaitingPlan = "awaiting_plan"
	RunRunning      = "running"
	RunIntegrating  = "integrating"
	RunCompleted    = "completed"
	RunPartialFail  = "partial_failed"
	RunFailed       = "failed"
	RunCancelled    = "cancelled"

	TaskPending    = "pending"
	TaskReady      = "ready"
	TaskDispatched = "dispatched"
	TaskCompleted  = "completed"
	TaskFailed     = "failed"
	TaskBlocked    = "blocked"

	DispQueued    = "queued"
	DispStarting  = "starting"
	DispRunning   = "running"
	DispSucceeded = "succeeded"
	DispFailed    = "failed"
	DispTimedOut  = "timed_out"
	DispCancelled = "cancelled"
	DispLost      = "lost"

	NeedPending = "pending"
)

// EngineSettings mirrors the kv `wenyu.settings` object (defaults live in W01).
type EngineSettings struct {
	MaxWorkers           int    `json:"maxWorkers"`
	MaxAttempts          int    `json:"maxAttempts"`
	TaskTimeoutMs        int    `json:"taskTimeoutMs"`
	HeartbeatTimeoutMs   int    `json:"heartbeatTimeoutMs"`
	RequirePlanApproval  string `json:"requirePlanApproval"`
	BrowserNotifyDefault bool   `json:"browserNotifyDefault"`
	RetentionDays        int    `json:"retentionDays"`
}

const (
	wyDefaultMaxWorkers    = 4
	wyDefaultMaxAttempts   = 3
	wyDefaultTaskTimeoutMs = 1800000
	wyEngineGlobalMax      = 8
	wyDispatchLogMaxBytes  = 256 * 1024
	wyDispatchCapsJSON     = `["worker:report","worker:ask","worker:heartbeat"]`
	wyTaskIdleTimeout      = 10 * time.Minute
	wyPlanApprovalTTL      = 24 * time.Hour
	// workerEnvBase is the API base path appended to BaseURL for the agent runtime.
	wyWorkerAPIBase = "/api/plugins/wenyu-bots/api"
)

// Engine is the single-goroutine orchestration engine (scheduler + dispatch supervision).
type Engine struct {
	a       *App
	runner  agentrt.Runner
	wake    chan struct{}
	mu      sync.Mutex
	done    chan struct{}
	cancel  context.CancelFunc
	started bool

	dispMu     sync.Mutex
	dispCancel map[string]context.CancelFunc

	wg        sync.WaitGroup
	recMu     sync.Mutex
	reconcile []string
}

// RunRow maps a row of wy_runs.
type RunRow struct {
	ID         string `json:"id"`
	ChatID     string `json:"chatId"`
	BotID      string `json:"botId"`
	Objective  string `json:"objective"`
	Status     string `json:"status"`
	PlanJSON   string `json:"-"`
	ResultMD   string `json:"resultMd"`
	MaxWorkers int    `json:"maxWorkers"`
	BudgetJSON string `json:"-"`
	Error      string `json:"error"`
	Rev        int    `json:"rev"`
	CreatedAt  string `json:"createdAt"`
	StartedAt  string `json:"startedAt"`
	EndedAt    string `json:"endedAt"`
}

// TaskRow maps a row of wy_tasks.
type TaskRow struct {
	ID              string `json:"id"`
	RunID           string `json:"runId"`
	ParentID        string `json:"parentId"`
	Title           string `json:"title"`
	Spec            string `json:"spec"`
	Role            string `json:"role"`
	DepsJSON        string `json:"-"`
	OnDepFail       string `json:"onDepFail"`
	VerifyJSON      string `json:"-"`
	Acceptance      string `json:"acceptance"`
	TimeoutMs       int    `json:"timeoutMs"`
	Status          string `json:"status"`
	CancelRequested int    `json:"cancelRequested"`
	Attempt         int    `json:"attempt"`
	MaxAttempts     int    `json:"maxAttempts"`
	ResultSummary   string `json:"resultSummary"`
	ErrorCode       string `json:"errorCode"`
	ErrorMsg        string `json:"errorMsg"`
	RetryAt         string `json:"retryAt"`
	UpdatedAt       string `json:"updatedAt"`
	EndedAt         string `json:"endedAt"`
}

// DispatchRow maps a row of wy_dispatches.
type DispatchRow struct {
	ID              string `json:"id"`
	RunID           string `json:"runId"`
	TaskID          string `json:"taskId"`
	Attempt         int    `json:"attempt"`
	RetryOf         string `json:"retryOf"`
	Status          string `json:"status"`
	Runtime         string `json:"runtime"`
	Agent           string `json:"agent"`
	Model           string `json:"model"`
	WorkspaceID     string `json:"workspaceId"`
	Spec            string `json:"-"`
	SessionID       string `json:"-"`
	UsageJSON       string `json:"-"`
	Log             string `json:"-"`
	Worktree        string `json:"worktree"`
	Handle          string `json:"-"`
	PID             int    `json:"-"`
	KeepOpen        int    `json:"-"`
	ErrorCode       string `json:"errorCode"`
	ErrorMsg        string `json:"errorMsg"`
	ExitCode        int    `json:"exitCode"`
	ReportJSON      string `json:"-"`
	LogBytes        int    `json:"-"`
	LastHeartbeatAt string `json:"lastHeartbeatAt"`
	QueuedAt        string `json:"queuedAt"`
	StartedAt       string `json:"startedAt"`
	EndedAt         string `json:"endedAt"`
	CapsJSON        string `json:"-"`
	TokenHash       string `json:"-"`
	TokenExpiresAt  string `json:"-"`
}

// MessageRow maps a row of wy_messages. Body is serialised to JSON as "text"
// through MarshalJSON/messageToMap.
type MessageRow struct {
	Seq         int64  `json:"seq"`
	ID          string `json:"id"`
	ChatID      string `json:"chatId"`
	RunID       string `json:"runId"`
	TaskID      string `json:"taskId"`
	DispatchID  string `json:"dispatchId"`
	Role        string `json:"role"`
	Kind        string `json:"kind"`
	Priority    string `json:"priority"`
	Body        string `json:"-"`
	PayloadJSON string `json:"-"`
	ClientMsgID string `json:"clientMsgId"`
	CreatedAt   string `json:"createdAt"`
}

// MarshalJSON renders the API message object (see messageToMap).
func (m MessageRow) MarshalJSON() ([]byte, error) {
	return json.Marshal(messageToMap(m))
}

// NeedRow maps a row of wy_needs (shared with W04).
type NeedRow struct {
	ID          string `json:"id"`
	BotID       string `json:"botId"`
	ChatID      string `json:"chatId"`
	RunID       string `json:"runId"`
	TaskID      string `json:"taskId"`
	DispatchID  string `json:"dispatchId"`
	ItemID      string `json:"itemId"`
	Kind        string `json:"kind"`
	Title       string `json:"title"`
	Body        string `json:"body"`
	OptionsJSON string `json:"-"`
	Priority    string `json:"priority"`
	Risk        string `json:"risk"`
	ArgvJSON    string `json:"-"`
	RuleID      string `json:"ruleId"`
	Status      string `json:"status"`
	AnswerJSON  string `json:"answerJson"`
	DedupeKey   string `json:"-"`
	CreatedAt   string `json:"createdAt"`
	ExpiresAt   string `json:"expiresAt"`
	ResolvedAt  string `json:"resolvedAt"`
	ResolvedBy  string `json:"resolvedBy"`
}

// PlanSpec / PlanTask are the planner output and the accepted `plan` body of POST /runs.
type PlanSpec struct {
	Tasks         []PlanTask `json:"tasks"`
	Rationale     string     `json:"rationale,omitempty"`
	MergeStrategy string     `json:"mergeStrategy,omitempty"`
}

// PlanTask is one planned task before materialisation.
type PlanTask struct {
	Key        string   `json:"key"`
	Title      string   `json:"title"`
	Spec       string   `json:"spec"`
	Role       string   `json:"role,omitempty"`
	DependsOn  []string `json:"dependsOn,omitempty"`
	OnDepFail  string   `json:"onDepFail,omitempty"`
	Acceptance string   `json:"acceptance,omitempty"`
	VerifyCmd  string   `json:"verifyCmd,omitempty"`
	TimeoutMs  int      `json:"timeoutMs,omitempty"`
	Worktree   string   `json:"worktree,omitempty"`
}

// TaskSummary is the aggregate task counter shown on RunView.
type TaskSummary struct {
	Total     int `json:"total"`
	Completed int `json:"completed"`
	Failed    int `json:"failed"`
	Blocked   int `json:"blocked"`
	Active    int `json:"active"`
	Pending   int `json:"pending"`
}

// RunView is the API view of a run.
type RunView struct {
	ID           string       `json:"id"`
	ChatID       string       `json:"chatId"`
	BotID        string       `json:"botId"`
	Objective    string       `json:"objective"`
	Status       string       `json:"status"`
	MaxWorkers   int          `json:"maxWorkers"`
	Plan         PlanSpec     `json:"plan"`
	ResultMd     string       `json:"resultMd"`
	Error        string       `json:"error"`
	CreatedAt    string       `json:"createdAt"`
	StartedAt    string       `json:"startedAt"`
	EndedAt      string       `json:"endedAt"`
	TasksSummary *TaskSummary `json:"tasksSummary,omitempty"`
}

// TaskView is the API view of a task.
type TaskView struct {
	ID            string   `json:"id"`
	RunID         string   `json:"runId"`
	Title         string   `json:"title"`
	Spec          string   `json:"spec"`
	Role          string   `json:"role"`
	Deps          []string `json:"deps"`
	OnDepFail     string   `json:"onDepFail"`
	Acceptance    string   `json:"acceptance"`
	VerifyCmd     string   `json:"verifyCmd"`
	TimeoutMs     int      `json:"timeoutMs"`
	Status        string   `json:"status"`
	Attempt       int      `json:"attempt"`
	MaxAttempts   int      `json:"maxAttempts"`
	ResultSummary string   `json:"resultSummary"`
	ErrorCode     string   `json:"errorCode"`
	ErrorMsg      string   `json:"errorMsg"`
	RetryAt       string   `json:"retryAt"`
	UpdatedAt     string   `json:"updatedAt"`
	EndedAt       string   `json:"endedAt"`
}

// DispatchView is the API view of a dispatch.
type DispatchView struct {
	ID              string `json:"id"`
	RunID           string `json:"runId"`
	TaskID          string `json:"taskId"`
	Attempt         int    `json:"attempt"`
	Status          string `json:"status"`
	Agent           string `json:"agent"`
	Model           string `json:"model"`
	WorkspaceID     string `json:"workspaceId"`
	ErrorCode       string `json:"errorCode"`
	ErrorMsg        string `json:"errorMsg"`
	ExitCode        int    `json:"exitCode"`
	Log             string `json:"log"`
	Usage           any    `json:"usage"`
	StartedAt       string `json:"startedAt"`
	EndedAt         string `json:"endedAt"`
	LastHeartbeatAt string `json:"lastHeartbeatAt"`
}

// messageToMap renders the API message object (shared with W01).
func messageToMap(m MessageRow) map[string]any {
	var payload any
	if strings.TrimSpace(m.PayloadJSON) != "" {
		_ = json.Unmarshal([]byte(m.PayloadJSON), &payload)
	}
	return map[string]any{
		"seq":         m.Seq,
		"id":          m.ID,
		"chatId":      m.ChatID,
		"role":        m.Role,
		"kind":        m.Kind,
		"priority":    m.Priority,
		"text":        m.Body,
		"payload":     payload,
		"runId":       m.RunID,
		"taskId":      m.TaskID,
		"dispatchId":  m.DispatchID,
		"clientMsgId": m.ClientMsgID,
		"createdAt":   m.CreatedAt,
	}
}

// needToMap renders the API NeedView object (shared with W04).
func needToMap(n NeedRow) map[string]any {
	return map[string]any{
		"id":         n.ID,
		"botId":      n.BotID,
		"chatId":     n.ChatID,
		"runId":      n.RunID,
		"taskId":     n.TaskID,
		"dispatchId": n.DispatchID,
		"itemId":     n.ItemID,
		"kind":       n.Kind,
		"title":      n.Title,
		"question":   n.Title,
		"body":       n.Body,
		"options":    wyParseNeedOptions(n.OptionsJSON),
		"priority":   n.Priority,
		"risk":       n.Risk,
		"status":     n.Status,
		"createdAt":  n.CreatedAt,
		"expiresAt":  n.ExpiresAt,
		"resolvedAt": n.ResolvedAt,
	}
}

// wyParseNeedOptions parses options_json into a list of {value,label} objects.
// Strings are promoted to {value:s,label:s}; malformed JSON yields an empty list.
func wyParseNeedOptions(raw string) []map[string]any {
	out := []map[string]any{}
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return out
	}
	var arr []any
	if err := json.Unmarshal([]byte(raw), &arr); err != nil {
		return out
	}
	for _, it := range arr {
		switch v := it.(type) {
		case string:
			out = append(out, map[string]any{"value": v, "label": v})
		case map[string]any:
			val, ok := v["value"]
			if !ok {
				if val, ok = v["id"]; !ok {
					continue
				}
			}
			label, _ := v["label"].(string)
			if label == "" {
				if s, ok := val.(string); ok {
					label = s
				}
			}
			out = append(out, map[string]any{"value": val, "label": label})
		}
	}
	return out
}

// effectiveSettings fills defaults for missing/out-of-range values.
func (s EngineSettings) normalized() EngineSettings {
	if s.MaxWorkers <= 0 {
		s.MaxWorkers = wyDefaultMaxWorkers
	}
	if s.MaxWorkers > 10 {
		s.MaxWorkers = 10
	}
	if s.MaxAttempts <= 0 {
		s.MaxAttempts = wyDefaultMaxAttempts
	}
	if s.TaskTimeoutMs <= 0 {
		s.TaskTimeoutMs = wyDefaultTaskTimeoutMs
	}
	switch strings.ToLower(strings.TrimSpace(s.RequirePlanApproval)) {
	case "always", "true", "on", "yes", "manual":
		s.RequirePlanApproval = "always"
	case "never", "false", "off", "no":
		s.RequirePlanApproval = "never"
	default:
		s.RequirePlanApproval = "auto"
	}
	return s
}

// engineSettings reads kv `wenyu.settings` (nil-safe: missing/invalid returns defaults).
func (a *App) engineSettings(ctx context.Context) EngineSettings {
	var s EngineSettings
	if a.db != nil {
		var raw string
		if err := wyDBRow(ctx, a.db, `SELECT value FROM kv WHERE key=?`, "wenyu.settings").Scan(&raw); err == nil {
			_ = json.Unmarshal([]byte(raw), &s)
		}
	}
	return s.normalized()
}

// wyNeedPlanApproval decides whether a plan of n tasks must be approved before running.
func wyNeedPlanApproval(mode string, n int) bool {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "always", "true", "on", "yes", "manual":
		return true
	case "never", "false", "off", "no":
		return false
	default: // "auto"
		return n > 1
	}
}

// wyParseDeps decodes a deps_json column into task keys (never nil).
func wyParseDeps(raw string) []string {
	out := []string{}
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return out
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return []string{}
	}
	if out == nil {
		out = []string{}
	}
	return out
}

// wyEncodeDeps encodes a dependency list as JSON.
func wyEncodeDeps(deps []string) string {
	if len(deps) == 0 {
		return "[]"
	}
	b, err := json.Marshal(deps)
	if err != nil {
		return "[]"
	}
	return string(b)
}

// wyParsePlanJSON decodes plan_json tolerantly (empty → empty PlanSpec).
func wyParsePlanJSON(raw string) PlanSpec {
	var p PlanSpec
	if strings.TrimSpace(raw) != "" {
		_ = json.Unmarshal([]byte(raw), &p)
	}
	return p
}

// wyEncodePlanJSON serialises a PlanSpec.
func wyEncodePlanJSON(p PlanSpec) string {
	b, err := json.Marshal(p)
	if err != nil {
		return `{"tasks":[]}`
	}
	return string(b)
}

// wyRunView converts a RunRow into the API RunView.
func wyRunView(r RunRow) RunView {
	return RunView{
		ID:         r.ID,
		ChatID:     r.ChatID,
		BotID:      r.BotID,
		Objective:  r.Objective,
		Status:     r.Status,
		MaxWorkers: r.MaxWorkers,
		Plan:       wyParsePlanJSON(r.PlanJSON),
		ResultMd:   r.ResultMD,
		Error:      r.Error,
		CreatedAt:  r.CreatedAt,
		StartedAt:  r.StartedAt,
		EndedAt:    r.EndedAt,
	}
}

// wyTaskView converts a TaskRow into TaskView.
func wyTaskView(t TaskRow) TaskView {
	onDep := t.OnDepFail
	if onDep == "" {
		onDep = "fail"
	}
	return TaskView{
		ID:            t.ID,
		RunID:         t.RunID,
		Title:         t.Title,
		Spec:          t.Spec,
		Role:          t.Role,
		Deps:          wyParseDeps(t.DepsJSON),
		OnDepFail:     onDep,
		Acceptance:    t.Acceptance,
		VerifyCmd:     wyVerifyCmdOf(t.VerifyJSON),
		TimeoutMs:     t.TimeoutMs,
		Status:        t.Status,
		Attempt:       t.Attempt,
		MaxAttempts:   t.MaxAttempts,
		ResultSummary: t.ResultSummary,
		ErrorCode:     t.ErrorCode,
		ErrorMsg:      t.ErrorMsg,
		RetryAt:       t.RetryAt,
		UpdatedAt:     t.UpdatedAt,
		EndedAt:       t.EndedAt,
	}
}

// verifyJSON mirrors the verify_json column: {"cmd":"...","timeoutMs":n} or a JSON string.
func wyVerifyJSONFor(cmd string, timeoutMs int) string {
	cmd = strings.TrimSpace(cmd)
	if cmd == "" {
		return ""
	}
	b, _ := json.Marshal(map[string]any{"cmd": cmd, "timeoutMs": timeoutMs})
	return string(b)
}

func wyVerifyCmdOf(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	var s string
	if err := json.Unmarshal([]byte(raw), &s); err == nil {
		return s
	}
	var obj struct {
		Cmd string `json:"cmd"`
	}
	if err := json.Unmarshal([]byte(raw), &obj); err == nil {
		return obj.Cmd
	}
	return ""
}

// wyDispatchView converts a DispatchRow into DispatchView; log is tail-truncated.
func wyDispatchView(d DispatchRow) DispatchView {
	var usage any
	if strings.TrimSpace(d.UsageJSON) != "" {
		_ = json.Unmarshal([]byte(d.UsageJSON), &usage)
	}
	return DispatchView{
		ID:              d.ID,
		RunID:           d.RunID,
		TaskID:          d.TaskID,
		Attempt:         d.Attempt,
		Status:          d.Status,
		Agent:           d.Agent,
		Model:           d.Model,
		WorkspaceID:     d.WorkspaceID,
		ErrorCode:       d.ErrorCode,
		ErrorMsg:        d.ErrorMsg,
		ExitCode:        d.ExitCode,
		Log:             wyTailBytes(d.Log, wyDispatchLogMaxBytes),
		Usage:           usage,
		StartedAt:       d.StartedAt,
		EndedAt:         d.EndedAt,
		LastHeartbeatAt: d.LastHeartbeatAt,
	}
}

// wyTruncate cuts s to at most n runes.
func wyTruncate(s string, n int) string {
	if n <= 0 {
		return ""
	}
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

// wyTailBytes keeps at most the last n bytes of s (valid UTF-8 is not guaranteed on raw cut).
func wyTailBytes(s string, n int) string {
	if n <= 0 || len(s) <= n {
		return s
	}
	return s[len(s)-n:]
}

// wyAppendLog appends chunk to existing and keeps only the last max bytes.
func wyAppendLog(existing, chunk string, max int) string {
	if chunk == "" {
		return wyTailBytes(existing, max)
	}
	if existing == "" {
		return wyTailBytes(chunk, max)
	}
	return wyTailBytes(existing+"\n"+chunk, max)
}

// wyParseTime parses the UTC RFC3339-millis timestamps written by nowISO().
func wyParseTime(s string) (time.Time, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{"2006-01-02T15:04:05.000Z", time.RFC3339Nano, time.RFC3339} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}

// wyTimeISO formats t the same way as nowISO().
func wyTimeISO(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}
