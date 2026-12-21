package wenyubots

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/agentrt"
)

const wyEngineTickInterval = 400 * time.Millisecond

// newEngine creates the orchestration engine for an App. The agent runtime is
// constructed lazily here with a global concurrency cap of 8.
func newEngine(a *App) *Engine {
	e := &Engine{
		a:          a,
		runner:     agentrt.NewRunner(agentrt.Options{GlobalMax: wyEngineGlobalMax}),
		wake:       make(chan struct{}, 1),
		done:       make(chan struct{}),
		dispCancel: map[string]context.CancelFunc{},
	}
	return e
}

// Start recovers orphaned dispatches from a previous process and launches the
// scheduler loop. Safe to call once; a second call is a no-op.
func (e *Engine) Start(ctx context.Context) {
	e.mu.Lock()
	if e.started {
		e.mu.Unlock()
		return
	}
	e.started = true
	runCtx, cancel := context.WithCancel(ctx)
	e.cancel = cancel
	done := make(chan struct{})
	e.done = done
	e.mu.Unlock()

	e.Recover()
	go e.loop(runCtx, done)
}

// Stop cancels the scheduler loop and waits up to 3 seconds for it to exit.
func (e *Engine) Stop(ctx context.Context) {
	e.mu.Lock()
	cancel := e.cancel
	e.cancel = nil
	started := e.started
	done := e.done
	e.started = false
	e.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if !started || done == nil {
		return
	}
	// Cancel all active dispatch contexts so runner.Run unwinds promptly.
	e.cancelAllDispatches()
	timer := time.NewTimer(3 * time.Second)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
	case <-ctx.Done():
	}
	// Wait for the per-dispatch goroutines as well (bounded by the same 3s).
	waitCh := make(chan struct{})
	go func() {
		e.wg.Wait()
		close(waitCh)
	}()
	select {
	case <-waitCh:
	case <-timer.C:
	}
}

// Notify wakes the scheduler loop (non-blocking, coalesced).
func (e *Engine) Notify() {
	if e == nil {
		return
	}
	select {
	case e.wake <- struct{}{}:
	default:
	}
}

// loop runs the scheduler on a ticker plus notify channel until ctx is cancelled.
func (e *Engine) loop(ctx context.Context, done chan struct{}) {
	defer close(done)
	ticker := time.NewTicker(wyEngineTickInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-e.wake:
			e.tick(ctx)
		case <-ticker.C:
			e.tick(ctx)
		}
	}
}

// tick runs one scheduling pass, then any run reconciliations queued by worker callbacks.
func (e *Engine) tick(ctx context.Context) {
	if ctx.Err() != nil {
		return
	}
	e.schedule(ctx)
	e.drainReconcile(ctx)
}

// Recover marks dispatches left in starting/running by a previous process as
// lost (host_restart) and resets/terminalises their tasks, then converges runs.
func (e *Engine) Recover() {
	ctx := e.baseCtx()
	if e.a == nil || e.a.db == nil {
		return
	}
	now := time.Now().UTC()
	nowStr := wyTimeISO(now)
	e.mu.Lock()
	defer e.mu.Unlock()

	var runIDs []string
	_ = e.withTx(ctx, func(q wyQR) error {
		disps, err := wyQueryDispatches(ctx, q, `WHERE status IN ('starting','running') ORDER BY rowid ASC`)
		if err != nil {
			return err
		}
		seenRun := map[string]bool{}
		for _, d := range disps {
			// CAS: only touch rows still starting/running.
			res, err := q.ExecContext(ctx, `UPDATE wy_dispatches SET status='lost', error_code='host_restart', error_msg='宿主重启导致任务中断', ended_at=? WHERE id=? AND status IN ('starting','running')`, nowStr, d.ID)
			if err != nil {
				return err
			}
			if n, _ := res.RowsAffected(); n == 0 {
				continue
			}
			if d.RunID != "" && !seenRun[d.RunID] {
				seenRun[d.RunID] = true
				runIDs = append(runIDs, d.RunID)
			}
			t, err := wyGetTask(ctx, q, d.TaskID)
			if err != nil || t == nil {
				continue
			}
			if t.Status != TaskDispatched {
				continue
			}
			if t.Attempt < t.MaxAttempts {
				t.Status = TaskReady
				t.RetryAt = nowStr
				t.ErrorCode = "host_restart"
				t.ErrorMsg = wyDefaultErrorMessage("host_restart")
				t.EndedAt = ""
				t.UpdatedAt = nowStr
				_, _ = wyCASTask(ctx, q, t, TaskReady, TaskDispatched)
			} else {
				t.Status = TaskFailed
				t.ErrorCode = "host_restart"
				t.ErrorMsg = wyDefaultErrorMessage("host_restart")
				t.RetryAt = ""
				t.EndedAt = nowStr
				t.UpdatedAt = nowStr
				_, _ = wyCASTask(ctx, q, t, TaskFailed, TaskDispatched)
				e.propagateDepFailure(ctx, q, t.RunID, t.ID, nowStr)
			}
		}
		return nil
	})
	for _, rid := range runIDs {
		_ = e.reconcileRunLocked(ctx, rid)
	}
	e.Notify()
}

// baseCtx returns the engine context, falling back to context.Background().
func (e *Engine) baseCtx() context.Context {
	if e != nil && e.a != nil && e.a.ctx != nil {
		return e.a.ctx
	}
	return context.Background()
}

// wyGenerateToken returns a random worker token ("wy_" + 32 hex) and its sha256 hex hash.
func wyGenerateToken() (token, hash string) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		// crypto/rand failing is fatal for token security; fall back to time-seeded bytes.
		t := time.Now().UnixNano()
		for i := range b {
			b[i] = byte(t >> (uint(i%8) * 8))
		}
	}
	token = "wy_" + hex.EncodeToString(b)
	sum := sha256.Sum256([]byte(token))
	return token, hex.EncodeToString(sum[:])
}

// wyHashToken returns the hex sha256 of a worker token.
func wyHashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// --- plan approval need ---

func wyPlanApprovalOptions() string {
	b, _ := json.Marshal([]map[string]string{
		{"value": "approve", "label": "批准"},
		{"value": "reject", "label": "拒绝"},
	})
	return string(b)
}

// wyPlanSummary renders a human-readable plan summary for the approval need and bot message.
func wyPlanSummary(p PlanSpec) string {
	var b strings.Builder
	b.WriteString(fmt.Sprintf("共 %d 个任务：\n", len(p.Tasks)))
	for i, t := range p.Tasks {
		b.WriteString(fmt.Sprintf("%d. %s", i+1, t.Title))
		if len(t.DependsOn) > 0 {
			b.WriteString("（依赖：" + strings.Join(t.DependsOn, ", ") + "）")
		}
		b.WriteString("\n")
	}
	return strings.TrimRight(b.String(), "\n")
}

// wyShouldApprovePlan interprets an approval answer's choice/text.
// approve / 批准 / allow / yes → true; reject / 拒绝 / deny / no → false.
func wyShouldApprovePlan(answer map[string]any) bool {
	if answer == nil {
		return false
	}
	choice := strings.ToLower(strings.TrimSpace(wyAnyToString(answer["choice"])))
	text := strings.ToLower(strings.TrimSpace(wyAnyToString(answer["text"])))
	if choice == "" {
		choice = strings.ToLower(strings.TrimSpace(wyAnyToString(answer["decision"])))
	}
	for _, v := range []string{choice, text} {
		if v == "" {
			continue
		}
		if wyContainsAny(v, "reject", "deny", "拒绝", "驳回", "取消", "no") {
			if v == "no" || strings.Contains(v, "拒绝") || strings.Contains(v, "reject") || strings.Contains(v, "deny") {
				return false
			}
		}
	}
	for _, v := range []string{choice, text} {
		if v == "" {
			continue
		}
		if wyContainsAny(v, "approve", "批准", "同意", "allow", "yes") {
			return true
		}
	}
	return false
}

func wyContainsAny(s string, subs ...string) bool {
	for _, sub := range subs {
		if strings.Contains(s, sub) {
			return true
		}
	}
	return false
}

func wyAnyToString(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case bool:
		if x {
			return "true"
		}
		return "false"
	case json.Number:
		return x.String()
	default:
		return fmt.Sprint(x)
	}
}

// handlePlanApproval applies a plan_approval answer (called by W04's /needs/{id}/answer).
// It returns applied=false when the need is not a plan_approval or the run is no longer
// awaiting_plan; it returns an error when the need no longer exists.
func (a *App) handlePlanApproval(ctx context.Context, needID string, answer map[string]any) (bool, error) {
	if a.engine == nil {
		return false, nil
	}
	return a.engine.handlePlanApproval(ctx, needID, answer)
}

func (e *Engine) handlePlanApproval(ctx context.Context, needID string, answer map[string]any) (bool, error) {
	if e == nil || e.a == nil || e.a.db == nil {
		return false, nil
	}
	e.mu.Lock()
	defer e.mu.Unlock()

	need, err := wyGetNeed(ctx, e.a.db, needID)
	if err != nil {
		return false, err
	}
	if need == nil {
		return false, wyErr("待办不存在")
	}
	if need.Kind != "plan_approval" {
		return false, nil
	}
	run, err := wyGetRun(ctx, e.a.db, need.RunID)
	if err != nil {
		return false, err
	}
	if run == nil {
		return false, nil
	}
	if run.Status != RunAwaitingPlan {
		return false, nil
	}

	approved := wyShouldApprovePlan(answer)
	now := nowISO()
	if !approved {
		reason := strings.TrimSpace(wyAnyToString(answer["reason"]))
		if reason == "" {
			reason = strings.TrimSpace(wyAnyToString(answer["text"]))
		}
		if reason == "" {
			reason = "已拒绝计划"
		}
		if err := e.withTx(ctx, func(q wyQR) error {
			ok, err := wyCASRun(ctx, q, run.ID, RunCancelled, RunAwaitingPlan, RunPlanning)
			if err != nil || !ok {
				return err
			}
			_, err = q.ExecContext(ctx, `UPDATE wy_runs SET error=?, ended_at=?, rev=rev+1 WHERE id=?`, "计划被拒绝："+reason, now, run.ID)
			return err
		}); err != nil {
			return false, err
		}
		_, _ = e.a.wyBotMessage(ctx, run.ChatID, run.ID, "", "", "text", "normal",
			fmt.Sprintf("已拒绝计划（%s），本次运行已取消。", reason), map[string]any{"runId": run.ID, "status": RunCancelled})
		e.a.wyEmitEvent("run.updated", run.BotID, run.ChatID, run.ID, "", map[string]any{"id": run.ID, "status": RunCancelled})
		e.a.audit("bots-plan", "拒绝计划: "+wyTruncate(run.Objective, 60), "", "", map[string]any{
			"action": "plan.reject", "runId": run.ID, "needId": need.ID, "reason": wyTruncate(reason, 60),
		})
		return true, nil
	}

	// Apply optional edits to the plan before materialising.
	plan := wyParsePlanJSON(run.PlanJSON)
	if edits, ok := answer["edits"]; ok && edits != nil {
		if edited, ok2 := wyDecodePlanEdits(edits); ok2 && len(edited.Tasks) > 0 {
			maxTasks := e.settingsMaxTasks(ctx)
			if tasks, verr := wyValidatePlan(edited, maxTasks); verr == nil {
				plan = PlanSpec{Tasks: tasks, Rationale: edited.Rationale, MergeStrategy: edited.MergeStrategy}
				if b, merr := json.Marshal(plan); merr == nil {
					run.PlanJSON = string(b)
				}
			}
		}
	}

	if err := e.materializePlan(ctx, run, plan); err != nil {
		return false, err
	}
	e.a.wyEmitEvent("run.updated", run.BotID, run.ChatID, run.ID, "", map[string]any{"id": run.ID, "status": RunRunning})
	e.a.audit("bots-plan", "批准计划: "+wyTruncate(run.Objective, 60), "", "", map[string]any{
		"action": "plan.approve", "runId": run.ID, "needId": need.ID, "taskCount": len(plan.Tasks),
	})
	e.Notify()
	return true, nil
}

// wyDecodePlanEdits decodes the `edits` field of an approval answer. Accepted shapes:
//   - {"tasks":[...], ...} (full PlanSpec)
//   - [ ...PlanTask ]     (task list only)
func wyDecodePlanEdits(v any) (PlanSpec, bool) {
	b, err := json.Marshal(v)
	if err != nil {
		return PlanSpec{}, false
	}
	var p PlanSpec
	if err := json.Unmarshal(b, &p); err == nil && len(p.Tasks) > 0 {
		return p, true
	}
	var tasks []PlanTask
	if err := json.Unmarshal(b, &tasks); err == nil && len(tasks) > 0 {
		return PlanSpec{Tasks: tasks}, true
	}
	return PlanSpec{}, false
}

// settingsMaxTasks returns the maximum task count (plan cap, default 8).
func (e *Engine) settingsMaxTasks(ctx context.Context) int {
	return wyPlanDefaultMaxTasks
}

// materializePlan inserts the plan's tasks and transitions the run to running
// (from planning or awaiting_plan). mode: "start" (run now) — tasks start pending
// and the scheduler promotes them to ready.
func (e *Engine) materializePlan(ctx context.Context, run *RunRow, plan PlanSpec) error {
	now := nowISO()
	settings := e.a.engineSettings(ctx)
	maxAttempts := settings.MaxAttempts
	if maxAttempts <= 0 {
		maxAttempts = wyDefaultMaxAttempts
	}
	var keys []string
	for _, t := range plan.Tasks {
		keys = append(keys, t.Key)
	}
	keyToID := make(map[string]string, len(plan.Tasks))
	for _, t := range plan.Tasks {
		keyToID[t.Key] = newID("task")
	}
	err := e.withTx(ctx, func(q wyQR) error {
		ok, err := wyCASRun(ctx, q, run.ID, RunRunning, RunPlanning, RunAwaitingPlan)
		if err != nil {
			return err
		}
		if !ok {
			return wyErr("运行状态已变更，无法开始")
		}
		for _, pt := range plan.Tasks {
			deps := make([]string, 0, len(pt.DependsOn))
			for _, d := range pt.DependsOn {
				if id, ok := keyToID[d]; ok {
					deps = append(deps, id)
				}
			}
			onDep := wyNormalizeOnDepFail(pt.OnDepFail)
			row := TaskRow{
				ID:          keyToID[pt.Key],
				RunID:       run.ID,
				Title:       pt.Title,
				Spec:        pt.Spec,
				Role:        pt.Role,
				DepsJSON:    wyEncodeDeps(deps),
				OnDepFail:   onDep,
				VerifyJSON:  wyVerifyJSONFor(pt.VerifyCmd, 0),
				Acceptance:  pt.Acceptance,
				TimeoutMs:   pt.TimeoutMs,
				Status:      TaskPending,
				Attempt:     0,
				MaxAttempts: maxAttempts,
				UpdatedAt:   now,
			}
			if row.Role == "" {
				row.Role = "worker"
			}
			if err := wyInsertTask(ctx, q, row); err != nil {
				return err
			}
		}
		startedAt := run.StartedAt
		if startedAt == "" {
			startedAt = now
		}
		_, err = q.ExecContext(ctx, `UPDATE wy_runs SET status=? , plan_json=?, started_at=?, rev=rev+1 WHERE id=? AND status IN ('planning','awaiting_plan')`,
			RunRunning, wyEncodePlanJSON(plan), startedAt, run.ID)
		return err
	})
	if err != nil {
		return err
	}
	run.Status = RunRunning
	run.PlanJSON = wyEncodePlanJSON(plan)
	if run.StartedAt == "" {
		run.StartedAt = now
	}
	if _, err := e.a.wyBotMessage(ctx, run.ChatID, run.ID, "", "", "text", "normal",
		fmt.Sprintf("已拆分为 %d 个任务，开始执行。", len(plan.Tasks)),
		map[string]any{"runId": run.ID, "taskCount": len(plan.Tasks), "status": RunRunning}); err != nil {
		e.a.audit("bots-run", "写入运行消息失败", "", "", map[string]any{"action": "run.message_error", "runId": run.ID, "error": wyTruncate(err.Error(), 120)})
	}
	return nil
}

// --- startRunForMessage ---

// createRunOptions configures run creation from either a chat message or POST /runs.
type createRunOptions struct {
	ChatID             string
	Message            *MessageRow // optional user message that triggered the run
	Objective          string
	RawObjective       string
	PlanMode           string // auto | single | template
	ExplicitPlan       *PlanSpec
	MaxWorkers         int
	AutoApprove        bool
	RequirePlanSetting string // overrides settings when non-empty (used by API? normally settings)
}

// startRunForMessage creates (and possibly starts) a run for a user message in a chat.
// It returns the run and any needs created (plan approval). If the bot is paused or
// missing, it returns (nil, nil, error) — callers (W01) treat a nil run as "no run".
func (a *App) startRunForMessage(ctx context.Context, chatID string, msg MessageRow, mode string) (*RunRow, []NeedRow, error) {
	if a.engine == nil || a.db == nil {
		return nil, nil, wyErr("引擎未启动")
	}
	objective := strings.TrimSpace(msg.Body)
	if objective == "" {
		return nil, nil, wyErr("消息内容为空")
	}
	chatBot, err := a.wyChatBotID(ctx, chatID)
	if err != nil {
		return nil, nil, err
	}
	if chatBot == "" {
		return nil, nil, wyErr("聊天不存在")
	}
	m := &msg
	if m.ID == "" {
		m = nil
	}
	opts := createRunOptions{
		ChatID:    chatID,
		Message:   m,
		Objective: objective,
		PlanMode:  mode,
	}
	if strings.EqualFold(strings.TrimSpace(mode), "single") || strings.EqualFold(strings.TrimSpace(mode), "chat") {
		opts.PlanMode = "single"
	}
	run, needs, err := a.createRun(ctx, opts)
	if err != nil {
		return nil, nil, err
	}
	return run, needs, nil
}

// wyChatBotID returns the bot_id of a chat ("" when not found).
func (a *App) wyChatBotID(ctx context.Context, chatID string) (string, error) {
	var botID string
	err := wyDBRow(ctx, a.db, `SELECT bot_id FROM wy_chats WHERE id=?`, chatID).Scan(&botID)
	if err != nil {
		if strings.Contains(err.Error(), "no rows") {
			return "", nil
		}
		return "", err
	}
	return botID, nil
}

// createRun handles planning, approval gating and materialisation for both
// startRunForMessage and POST /runs.
func (a *App) createRun(ctx context.Context, opts createRunOptions) (*RunRow, []NeedRow, error) {
	e := a.engine
	if e == nil || a.db == nil {
		return nil, nil, wyErr("引擎未启动")
	}
	if strings.TrimSpace(opts.ChatID) == "" {
		return nil, nil, wyErr("缺少 chatId")
	}
	botID, err := a.wyChatBotID(ctx, opts.ChatID)
	if err != nil {
		return nil, nil, err
	}
	if botID == "" {
		return nil, nil, wyErr("聊天不存在")
	}

	e.mu.Lock()
	defer e.mu.Unlock()

	bot, err := wyGetBot(ctx, a.db, botID)
	if err != nil {
		return nil, nil, err
	}
	if bot == nil {
		return nil, nil, wyErr("Bot 不存在")
	}
	if bot.Paused != 0 {
		return nil, []NeedRow{}, nil
	}

	settings := a.engineSettings(ctx)
	now := time.Now().UTC()
	nowStr := wyTimeISO(now)

	objective := strings.TrimSpace(opts.Objective)
	if objective == "" && opts.Message != nil {
		objective = strings.TrimSpace(opts.Message.Body)
	}
	if opts.Message == nil && opts.Objective == "" {
		// Message is optional for POST /runs when objective is given explicitly.
		objective = "执行任务"
	}

	planSource := objective
	if raw := strings.TrimSpace(opts.RawObjective); raw != "" {
		planSource = raw
	} else if opts.Message != nil {
		// Message body is already redacted on insert; plan from the objective only.
		planSource = objective
	}
	planMode := strings.ToLower(strings.TrimSpace(opts.PlanMode))
	var plan PlanSpec
	switch {
	case opts.ExplicitPlan != nil && len(opts.ExplicitPlan.Tasks) > 0:
		tasks, verr := wyValidatePlan(*opts.ExplicitPlan, wyPlanDefaultMaxTasks)
		if verr != nil {
			return nil, nil, verr
		}
		for i := range tasks {
			tasks[i].Spec = a.redactText(tasks[i].Spec)
			tasks[i].Title = a.redactText(tasks[i].Title)
			tasks[i].Acceptance = a.redactText(tasks[i].Acceptance)
		}
		plan = PlanSpec{Tasks: tasks, Rationale: a.redactText(opts.ExplicitPlan.Rationale), MergeStrategy: opts.ExplicitPlan.MergeStrategy}
	case planMode == "single":
		plan = wySingleTaskPlan(a.redactText(planSource), a.redactText(planSource))
	default:
		p, perr := wyPlanFromMessage(a.redactText(planSource), a.redactText(planSource), wyPlanDefaultMaxTasks)
		if perr != nil {
			return nil, nil, perr
		}
		plan = p
		if planMode == "template" || opts.ExplicitPlan == nil {
			if tasks, verr := wyValidatePlan(plan, wyPlanDefaultMaxTasks); verr == nil {
				plan.Tasks = tasks
			}
		}
	}
	if len(plan.Tasks) == 0 {
		plan = wySingleTaskPlan(a.redactText(planSource), a.redactText(planSource))
	}
	for i := range plan.Tasks {
		plan.Tasks[i].Spec = a.redactText(plan.Tasks[i].Spec)
		plan.Tasks[i].Title = a.redactText(plan.Tasks[i].Title)
		plan.Tasks[i].Acceptance = a.redactText(plan.Tasks[i].Acceptance)
	}

	maxWorkers := opts.MaxWorkers
	if maxWorkers <= 0 {
		maxWorkers = settings.MaxWorkers
	}
	if maxWorkers > 10 {
		maxWorkers = 10
	}

	run := RunRow{
		ID:         newID("run"),
		ChatID:     opts.ChatID,
		BotID:      bot.ID,
		Objective:  objective,
		Status:     RunPlanning,
		PlanJSON:   wyEncodePlanJSON(plan),
		MaxWorkers: maxWorkers,
		CreatedAt:  nowStr,
	}
	if opts.Message != nil {
		run.ChatID = opts.Message.ChatID
	}

	approvalRequired := !opts.AutoApprove && wyNeedPlanApproval(settings.RequirePlanApproval, len(plan.Tasks))
	if approvalRequired {
		run.Status = RunAwaitingPlan
	}

	var need *NeedRow
	if err := e.withTx(ctx, func(q wyQR) error {
		if err := wyInsertRun(ctx, q, run); err != nil {
			return err
		}
		if opts.Message != nil {
			_, _ = q.ExecContext(ctx, `UPDATE wy_messages SET run_id=? WHERE id=?`, run.ID, opts.Message.ID)
			_, _ = q.ExecContext(ctx, `UPDATE wy_chats SET active_run_id=? WHERE id=?`, run.ID, run.ChatID)
		} else {
			_, _ = q.ExecContext(ctx, `UPDATE wy_chats SET active_run_id=? WHERE id=?`, run.ID, run.ChatID)
		}
		if approvalRequired {
			expires := wyTimeISO(now.Add(wyPlanApprovalTTL))
			n := NeedRow{
				ID:          newID("need"),
				BotID:       bot.ID,
				ChatID:      run.ChatID,
				RunID:       run.ID,
				Kind:        "plan_approval",
				Title:       "计划待审批",
				Body:        wyPlanSummary(plan),
				OptionsJSON: wyPlanApprovalOptions(),
				Priority:    "high",
				Status:      NeedPending,
				DedupeKey:   "plan:" + run.ID,
				CreatedAt:   nowStr,
				ExpiresAt:   expires,
			}
			if err := wyInsertNeed(ctx, q, n); err != nil {
				return err
			}
			need = &n
		}
		return nil
	}); err != nil {
		return nil, nil, err
	}

	approvalDesc := "不需要审批"
	if approvalRequired {
		approvalDesc = "等待计划审批"
	}
	a.audit("bots-run", fmt.Sprintf("创建运行: %s（%d 个任务）", wyTruncate(objective, 60), len(plan.Tasks)), "", "", map[string]any{
		"action":           "run.create",
		"runId":            run.ID,
		"chatId":           run.ChatID,
		"botId":            bot.ID,
		"taskCount":        len(plan.Tasks),
		"approvalRequired": approvalRequired,
		"status":           run.Status,
	})

	if approvalRequired {
		_, _ = a.wyBotMessage(ctx, run.ChatID, run.ID, "", "", "text", "normal",
			fmt.Sprintf("已生成执行计划（%s），请审批后开始运行。\n%s", wyPlanSummary(plan), approvalDesc),
			map[string]any{"runId": run.ID, "status": RunAwaitingPlan, "needId": need.ID})
		a.wyEmitEvent("run.updated", bot.ID, run.ChatID, run.ID, "", map[string]any{"id": run.ID, "status": RunAwaitingPlan})
		a.wyEmitEvent("needs.updated", bot.ID, run.ChatID, run.ID, "", map[string]any{"id": need.ID, "status": NeedPending, "kind": "plan_approval"})
		a.enqueueNotify(ctx, "needs.created", "high", map[string]any{
			"needId": need.ID, "kind": "plan_approval", "runId": run.ID, "botId": bot.ID, "chatId": run.ChatID, "title": need.Title,
		})
		out := []NeedRow{*need}
		return &run, out, nil
	}

	if err := e.materializePlan(ctx, &run, plan); err != nil {
		return nil, nil, err
	}
	a.wyEmitEvent("run.updated", bot.ID, run.ChatID, run.ID, "", map[string]any{"id": run.ID, "status": RunRunning})
	e.Notify()
	return &run, []NeedRow{}, nil
}

// --- reconcileRun ---

// reconcileRun converges a run after task/dispatch status changes (called by W04
// worker callbacks and the scheduler). It is a no-op for cancelled runs and for runs
// with non-terminal tasks (it only ensures they are marked running).
func (a *App) reconcileRun(ctx context.Context, runID string) error {
	if a.engine == nil {
		return nil
	}
	e := a.engine
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.reconcileRunLocked(ctx, runID)
}

func (e *Engine) reconcileRunLocked(ctx context.Context, runID string) error {
	if runID == "" || e.a == nil || e.a.db == nil {
		return nil
	}
	run, err := wyGetRun(ctx, e.a.db, runID)
	if err != nil || run == nil {
		return err
	}
	if run.Status == RunCancelled || run.Status == RunCompleted || run.Status == RunPartialFail || run.Status == RunFailed {
		return nil
	}
	tasks, err := wyQueryTasks(ctx, e.a.db, `WHERE run_id=? ORDER BY rowid ASC`, runID)
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	nowStr := wyTimeISO(now)

	if len(tasks) == 0 {
		// A run with no materialised tasks yet (planning/awaiting_plan) is untouched.
		return nil
	}
	if !wyAllTasksTerminal(tasks) {
		if run.Status != RunRunning && run.Status != RunIntegrating {
			_, _ = wyCASRun(ctx, e.a.db, run.ID, RunRunning, RunPlanning)
		}
		return nil
	}

	status := wyAggregateRunStatus(tasks)
	resultMD, summary := wySummarizeRun(*run, tasks, status)
	var bot *engineBot
	bot, _ = wyGetBot(ctx, e.a.db, run.BotID)

	var transitions int
	err = e.withTx(ctx, func(q wyQR) error {
		ok, err := wyCASRun(ctx, q, run.ID, status, RunPlanning, RunAwaitingPlan, RunRunning, RunIntegrating)
		if err != nil {
			return err
		}
		if !ok {
			return nil
		}
		transitions++
		_, err = q.ExecContext(ctx, `UPDATE wy_runs SET result_md=?, ended_at=?, rev=rev+1 WHERE id=?`, resultMD, nowStr, run.ID)
		if err != nil {
			return err
		}
		_, _ = q.ExecContext(ctx, `UPDATE wy_chats SET active_run_id='' WHERE id=? AND active_run_id=?`, run.ChatID, run.ID)
		// Resolve any still-pending plan_approval need for this run.
		_, _ = q.ExecContext(ctx, `UPDATE wy_needs SET status='dismissed', resolved_at=?, resolved_by='system' WHERE run_id=? AND kind='plan_approval' AND status='pending'`, nowStr, run.ID)
		return nil
	})
	if err != nil {
		return err
	}
	if transitions == 0 {
		return nil
	}

	// Bot result message.
	msgBody := summary + "\n\n" + resultMD
	if _, merr := e.a.wyBotMessage(ctx, run.ChatID, run.ID, "", "", "result", "normal", msgBody, map[string]any{
		"runId": run.ID, "status": status, "summary": summary,
	}); merr != nil {
		e.a.audit("bots-run", "写入运行结果消息失败", "", "", map[string]any{"action": "run.result_message_error", "runId": run.ID, "error": wyTruncate(merr.Error(), 120)})
	}

	e.a.wyEmitEvent("run.updated", run.BotID, run.ChatID, run.ID, "", map[string]any{
		"id": run.ID, "status": status, "summary": summary,
	})

	auditType := "bots-run"
	auditMsg := wyRunStatusHeadline(status) + ": " + wyTruncate(run.Objective, 60)
	meta := map[string]any{
		"action": "run." + status, "runId": run.ID, "chatId": run.ChatID, "botId": run.BotID,
		"status": status, "tasks": len(tasks),
	}
	if status != RunCompleted {
		auditType = "bots-run"
		meta["failed"] = true
	}
	e.a.audit(auditType, auditMsg, "", "", meta)

	event := "run.completed"
	priority := "normal"
	botName := ""
	if bot != nil {
		botName = bot.Name
	}
	switch status {
	case RunPartialFail:
		event = "run.partial_failed"
		priority = "high"
	case RunFailed:
		event = "run.failed"
		priority = "high"
	}
	e.a.enqueueNotify(ctx, event, priority, map[string]any{
		"runId": run.ID, "botId": run.BotID, "chatId": run.ChatID, "botName": botName,
		"title": auditMsg, "summary": summary, "status": status,
	})
	return nil
}

// --- cancel ---

// cancelRun transitions a run to cancelled and cancels its active dispatches/tasks.
func (e *Engine) cancelRun(ctx context.Context, runID, reason string) (*RunRow, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	run, err := wyGetRun(ctx, e.a.db, runID)
	if err != nil {
		return nil, err
	}
	if run == nil {
		return nil, sql.ErrNoRows
	}
	if run.Status == RunCancelled {
		return run, nil
	}
	switch run.Status {
	case RunCompleted, RunPartialFail, RunFailed:
		return run, wyErr("运行已结束，无法取消")
	}
	now := nowISO()
	if reason == "" {
		reason = "用户取消"
	}
	var dispIDs []string
	err = e.withTx(ctx, func(q wyQR) error {
		ok, err := wyCASRun(ctx, q, runID, RunCancelled, RunPlanning, RunAwaitingPlan, RunRunning, RunIntegrating)
		if err != nil {
			return err
		}
		if !ok {
			return wyErr("运行状态已变更，无法取消")
		}
		_, err = q.ExecContext(ctx, `UPDATE wy_runs SET ended_at=?, error=?, rev=rev+1 WHERE id=?`, now, "已取消："+reason, runID)
		if err != nil {
			return err
		}
		// Active dispatches → cancelled.
		active, err := wyQueryDispatches(ctx, q, `WHERE run_id=? AND status IN ('queued','starting','running')`, runID)
		if err != nil {
			return err
		}
		for _, d := range active {
			res, err := q.ExecContext(ctx, `UPDATE wy_dispatches SET status='cancelled', error_code='user_cancelled', error_msg=?, ended_at=? WHERE id=? AND status IN ('queued','starting','running')`, "任务已取消，执行被中断", now, d.ID)
			if err != nil {
				return err
			}
			if n, _ := res.RowsAffected(); n > 0 {
				dispIDs = append(dispIDs, d.ID)
			}
		}
		// Non-terminal tasks → failed(cancelled).
		if _, err := q.ExecContext(ctx, `UPDATE wy_tasks SET status='failed', cancel_requested=1, error_code='cancelled', error_msg=?, retry_at='', ended_at=?, updated_at=? WHERE run_id=? AND status IN ('pending','ready','dispatched')`, "任务已取消，未执行", now, now, runID); err != nil {
			return err
		}
		_, _ = q.ExecContext(ctx, `UPDATE wy_chats SET active_run_id='' WHERE id=? AND active_run_id=?`, run.ChatID, runID)
		_, _ = q.ExecContext(ctx, `UPDATE wy_needs SET status='dismissed', resolved_at=?, resolved_by='system' WHERE run_id=? AND status='pending' AND kind IN ('plan_approval','question','gate')`, now, runID)
		return nil
	})
	if err != nil {
		return nil, err
	}
	for _, id := range dispIDs {
		e.cancelDispatch(id)
	}
	e.a.wyEmitEvent("run.updated", run.BotID, run.ChatID, run.ID, "", map[string]any{"id": run.ID, "status": RunCancelled})
	e.a.audit("bots-cancel", "取消运行: "+wyTruncate(run.Objective, 60), "", "", map[string]any{
		"action": "run.cancel", "runId": run.ID, "reason": wyTruncate(reason, 60),
	})
	_, _ = e.a.wyBotMessage(ctx, run.ChatID, run.ID, "", "", "text", "normal",
		"已取消运行（"+reason+"）。", map[string]any{"runId": run.ID, "status": RunCancelled})
	return wyGetRun(ctx, e.a.db, runID)
}

// --- concurrency / CAS helpers ---

// wyActiveDispatchCount counts dispatches in starting/running across all runs, optionally
// excluding a set of dispatch IDs (the ones being launched right now).
func wyActiveDispatchCount(ctx context.Context, q wyQR, exclude map[string]bool) (int, error) {
	rows, err := q.QueryContext(ctx, `SELECT id FROM wy_dispatches WHERE status IN ('starting','running')`)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	n := 0
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return 0, err
		}
		if !exclude[id] {
			n++
		}
	}
	return n, rows.Err()
}

// --- environment helpers ---

// wyDirExists reports whether path is an existing directory.
func wyDirExists(path string) bool {
	if strings.TrimSpace(path) == "" {
		return false
	}
	st, err := os.Stat(path)
	return err == nil && st.IsDir()
}

// wyEnsureDir creates dir with 0700 permissions lazily.
func wyEnsureDir(dir string) error {
	if dir == "" {
		return nil
	}
	if st, err := os.Stat(dir); err == nil && st.IsDir() {
		return nil
	}
	return os.MkdirAll(dir, 0o700)
}

// botDefaultWorkspaceDir returns DATA_DIR/wenyu-bots/workspaces/<botID>.
func (e *Engine) botDefaultWorkspaceDir(botID string) string {
	base := strings.TrimSpace(e.a.deps.DataDir)
	if base == "" {
		return ""
	}
	return filepath.Join(base, "wenyu-bots", "workspaces", botID)
}

// resolveWorkspaceDir returns the working directory for a dispatch, creating the
// bot default directory lazily at dispatch time when no existing workspace path applies.
func (e *Engine) resolveWorkspaceDir(ws *engineWorkspace, botID string) string {
	if ws != nil && ws.Path != "" && wyDirExists(ws.Path) {
		return ws.Path
	}
	if dir := e.botDefaultWorkspaceDir(botID); dir != "" {
		if err := wyEnsureDir(dir); err == nil {
			return dir
		}
	}
	return os.TempDir()
}

// workerBaseURL returns the loopback base URL of the host for worker callbacks.
func (e *Engine) workerBaseURL() string {
	base := strings.TrimSpace(e.a.deps.BaseURL)
	if base == "" {
		return ""
	}
	return strings.TrimRight(base, "/")
}

// reconcileQueue drains pending run reconciliations requested by worker callbacks.
func (e *Engine) drainReconcile(ctx context.Context) {
	for {
		e.recMu.Lock()
		if len(e.reconcile) == 0 {
			e.recMu.Unlock()
			return
		}
		ids := e.reconcile
		e.reconcile = nil
		e.recMu.Unlock()
		for _, id := range ids {
			e.mu.Lock()
			_ = e.reconcileRunLocked(ctx, id)
			e.mu.Unlock()
		}
	}
}
