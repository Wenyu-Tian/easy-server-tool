package wenyubots

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/agentrt"
)

// schedule is one scheduler pass under the engine mutex: it promotes pending
// tasks whose deps are satisfied, propagates dependency failures, and launches
// dispatches for ready tasks within the global and per-run concurrency caps.
func (e *Engine) schedule(ctx context.Context) {
	if e.a == nil || e.a.db == nil {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()

	now := time.Now().UTC()
	nowStr := wyTimeISO(now)

	runs, err := wyQueryRuns(ctx, e.a.db, `WHERE status IN ('running','integrating') ORDER BY created_at ASC`)
	if err != nil {
		return
	}
	if len(runs) == 0 {
		return
	}

	// Global active dispatches already running (starting/running).
	globalActive, err := wyActiveDispatchCount(ctx, e.a.db, nil)
	if err != nil {
		return
	}
	reserved := 0 // slots acquired in this pass

	for i := range runs {
		run := runs[i]
		if ctx.Err() != nil {
			return
		}
		tasks, err := wyQueryTasks(ctx, e.a.db, `WHERE run_id=? ORDER BY rowid ASC`, run.ID)
		if err != nil {
			continue
		}
		if len(tasks) == 0 {
			continue
		}
		byID := make(map[string]*TaskRow, len(tasks))
		for j := range tasks {
			byID[tasks[j].ID] = &tasks[j]
		}

		// 1) Promote pending → ready / dependency-failure / skip.
		e.promoteTasksLocked(ctx, e.a.db, run.ID, tasks, byID, nowStr)

		// Re-fetch statuses after promotion changes.
		tasks, err = wyQueryTasks(ctx, e.a.db, `WHERE run_id=? ORDER BY rowid ASC`, run.ID)
		if err != nil {
			continue
		}
		if wyAllTasksTerminal(tasks) {
			_ = e.reconcileRunLocked(ctx, run.ID)
			continue
		}
		if run.Status == RunIntegrating {
			// Integration is advanced by reconcileRunLocked; skip dispatch.
			continue
		}
		maxWorkers := run.MaxWorkers
		if maxWorkers <= 0 {
			maxWorkers = wyDefaultMaxWorkers
		}
		if maxWorkers > 10 {
			maxWorkers = 10
		}

		// Count this run's active dispatches (in DB) and reserve in-pass launches.
		activeInRun, _ := wyCountActiveDispatches(ctx, e.a.db, run.ID)
		launchedThisPass := 0

		for idx := range tasks {
			t := tasks[idx]
			if t.Status != TaskReady {
				continue
			}
			if t.Attempt >= t.MaxAttempts {
				// Exhausted ready task → terminal failed.
				e.markTaskFailedLocked(ctx, run.ID, t, "attempts_exhausted", "重试次数已用尽")
				continue
			}
			if !wyDueAt(t.RetryAt, now) {
				continue
			}
			if globalActive+reserved >= wyEngineGlobalMax {
				continue
			}
			if activeInRun+launchedThisPass >= maxWorkers {
				continue
			}
			if _, err := e.launchDispatchLocked(ctx, run, t, now); err != nil {
				// Launch failure (e.g. CAS conflict or DB error) is logged via audit;
				// the task remains ready for the next pass.
				e.a.audit("bots-dispatch", "派发任务失败: "+wyTruncate(t.Title, 60), "", "", map[string]any{
					"action": "dispatch.launch_error", "runId": run.ID, "taskId": t.ID, "error": wyTruncate(err.Error(), 160),
				})
				continue
			}
			reserved++
			launchedThisPass++
		}
	}
}

// wyCountActiveDispatches counts starting/running dispatches of one run.
func wyCountActiveDispatches(ctx context.Context, q wyQR, runID string) (int, error) {
	rows, err := q.QueryContext(ctx, `SELECT COUNT(*) FROM wy_dispatches WHERE run_id=? AND status IN ('starting','running')`, runID)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	n := 0
	if rows.Next() {
		_ = rows.Scan(&n)
	}
	return n, rows.Err()
}

// promoteTasksLocked evaluates pending tasks against their dependencies:
//   - all deps completed → ready (retry_at cleared)
//   - any dep failed/blocked → on_dep_fail: fail → failed, block → blocked, skip → completed("skipped")
//
// It repeats until no further transitions occur so failure cascades converge in one pass.
func (e *Engine) promoteTasksLocked(ctx context.Context, q wyQR, runID string, tasks []TaskRow, byID map[string]*TaskRow, nowStr string) {
	if len(tasks) == 0 {
		return
	}
	for pass := 0; pass < len(tasks)+1; pass++ {
		changed := false
		for j := range tasks {
			t := &tasks[j]
			if t.Status != TaskPending {
				continue
			}
			deps := wyParseDeps(t.DepsJSON)
			allCompleted := true
			anyFailed := false
			for _, id := range deps {
				dep, ok := byID[id]
				if !ok {
					// Missing dependency key → treat as failed to avoid deadlock.
					anyFailed = true
					allCompleted = false
					break
				}
				switch dep.Status {
				case TaskCompleted:
				case TaskFailed, TaskBlocked:
					anyFailed = true
					allCompleted = false
				default:
					allCompleted = false
				}
				if anyFailed {
					break
				}
			}
			if allCompleted {
				t.Status = TaskReady
				t.RetryAt = ""
				t.ErrorCode = ""
				t.ErrorMsg = ""
				t.UpdatedAt = nowStr
				if ok, err := wyCASTask(ctx, q, t, TaskReady, TaskPending); err == nil && ok {
					changed = true
					e.a.wyEmitEvent("task.updated", "", "", runID, "", map[string]any{"id": t.ID, "status": TaskReady})
				}
				continue
			}
			if anyFailed {
				onDep := wyNormalizeOnDepFail(t.OnDepFail)
				var to, code, msg, summary string
				switch onDep {
				case "block":
					to, code, msg = TaskBlocked, "dependency_failed", "依赖任务失败，已阻塞"
				case "skip":
					to, code, msg, summary = TaskCompleted, "skipped_dep_failed", "", "skipped"
					summary = "skipped"
				default:
					to, code, msg = TaskFailed, "dependency_failed", "依赖任务失败"
				}
				t.Status = to
				t.ErrorCode = code
				t.ErrorMsg = msg
				t.RetryAt = ""
				if to == TaskCompleted || to == TaskFailed || to == TaskBlocked {
					t.EndedAt = nowStr
				}
				if summary != "" {
					t.ResultSummary = summary
				}
				t.UpdatedAt = nowStr
				if ok, err := wyCASTask(ctx, q, t, to, TaskPending); err == nil && ok {
					changed = true
					e.a.wyEmitEvent("task.updated", "", "", runID, "", map[string]any{
						"id": t.ID, "status": to, "errorCode": code,
					})
				}
				continue
			}
		}
		if !changed {
			break
		}
	}
}

// propagateDepFailure marks pending tasks that depend (transitively) on a failed task.
func (e *Engine) propagateDepFailure(ctx context.Context, q wyQR, runID, failedTaskID, nowStr string) {
	tasks, err := wyQueryTasks(ctx, q, `WHERE run_id=? ORDER BY rowid ASC`, runID)
	if err != nil || len(tasks) == 0 {
		return
	}
	byID := make(map[string]*TaskRow, len(tasks))
	for i := range tasks {
		byID[tasks[i].ID] = &tasks[i]
	}
	e.promoteTasksLocked(ctx, q, runID, tasks, byID, nowStr)
}

// markTaskFailedLocked marks a ready/distributed task failed and propagates to dependents.
func (e *Engine) markTaskFailedLocked(ctx context.Context, runID string, t TaskRow, code, msg string) {
	nowStr := nowISO()
	t.Status = TaskFailed
	t.ErrorCode = code
	t.ErrorMsg = msg
	t.RetryAt = ""
	t.UpdatedAt = nowStr
	t.EndedAt = nowStr
	ok, err := wyCASTask(ctx, e.a.db, &t, TaskFailed, TaskPending, TaskReady, TaskDispatched)
	if err != nil || !ok {
		return
	}
	e.propagateDepFailure(ctx, e.a.db, runID, t.ID, nowStr)
	e.a.wyEmitEvent("task.updated", "", "", runID, "", map[string]any{"id": t.ID, "status": TaskFailed, "errorCode": code})
}

// launchDispatchLocked creates a wy_dispatches row (starting), moves the task to
// dispatched, and starts the runner goroutine. Caller holds e.mu.
func (e *Engine) launchDispatchLocked(ctx context.Context, run RunRow, t TaskRow, now time.Time) (*DispatchRow, error) {
	nowStr := wyTimeISO(now)
	bot, err := wyGetBot(ctx, e.a.db, run.BotID)
	if err != nil {
		return nil, err
	}
	if bot == nil {
		return nil, wyErr("Bot 不存在")
	}
	ws, _ := wyFirstBotWorkspace(ctx, e.a.db, bot.ID)
	wsID := ""
	if ws != nil {
		wsID = ws.ID
	}
	settings := e.a.engineSettings(ctx)
	timeoutMs := t.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = settings.TaskTimeoutMs
	}
	if timeoutMs <= 0 {
		timeoutMs = wyDefaultTaskTimeoutMs
	}
	timeout := time.Duration(timeoutMs) * time.Millisecond
	token, tokenHash := wyGenerateToken()

	attempt := t.Attempt + 1
	prev, _ := wyQueryDispatches(ctx, e.a.db, `WHERE task_id=? ORDER BY attempt DESC LIMIT 1`, t.ID)
	retryOf := ""
	if len(prev) > 0 {
		retryOf = prev[0].ID
	}

	d := DispatchRow{
		ID:             newID("dsp"),
		RunID:          run.ID,
		TaskID:         t.ID,
		Attempt:        attempt,
		RetryOf:        retryOf,
		Status:         DispStarting,
		Runtime:        "local",
		Agent:          bot.Agent,
		Model:          bot.Model,
		WorkspaceID:    wsID,
		Spec:           t.Spec,
		KeepOpen:       0,
		QueuedAt:       nowStr,
		StartedAt:      nowStr,
		CapsJSON:       wyDispatchCapsJSON,
		TokenHash:      tokenHash,
		TokenExpiresAt: wyTimeISO(now.Add(timeout + 10*time.Minute)),
	}

	t.Attempt = attempt
	t.Status = TaskDispatched
	t.ErrorCode = ""
	t.ErrorMsg = ""
	t.RetryAt = ""
	t.UpdatedAt = nowStr
	if t.MaxAttempts <= 0 {
		t.MaxAttempts = wyDefaultMaxAttempts
	}

	if err := e.withTx(ctx, func(q wyQR) error {
		// Dedupe: a task may only have one active dispatch.
		var active int
		_ = wyQueryRow(ctx, q, `SELECT COUNT(*) FROM wy_dispatches WHERE task_id=? AND status IN ('queued','starting','running')`, t.ID).Scan(&active)
		if active > 0 {
			return wyErr("任务已有进行中的派发")
		}
		ok, err := wyCASTask(ctx, q, &t, TaskDispatched, TaskReady)
		if err != nil {
			return err
		}
		if !ok {
			return wyErr("任务状态已变更，无法派发")
		}
		return wyInsertDispatch(ctx, q, d)
	}); err != nil {
		return nil, err
	}

	cwd := e.resolveWorkspaceDir(ws, bot.ID)
	prompt := wyBuildPrompt(t, run, bot, ws, cwd)
	baseURL := e.workerBaseURL()

	req := agentrt.RunRequest{
		Agent:          bot.Agent,
		Model:          bot.Model,
		Prompt:         prompt,
		Cwd:            cwd,
		WorkDir:        cwd,
		PermissionMode: "safe",
		Timeout:        timeout,
		IdleTimeout:    wyTaskIdleTimeout,
		Env: map[string]string{
			"WENYU_API":         strings.TrimRight(baseURL, "/") + wyWorkerAPIBase,
			"WENYU_TOKEN":       token,
			"WENYU_DISPATCH_ID": d.ID,
			"WENYU_TASK_ID":     t.ID,
			"WENYU_RUN_ID":      run.ID,
		},
		DispatchID: d.ID,
		TaskID:     t.ID,
		RunID:      run.ID,
		Token:      token,
		BaseURL:    baseURL,
		MaxTurns:   0,
	}
	if strings.EqualFold(bot.Agent, "shell") && strings.TrimSpace(t.Spec) != "" {
		// Shell adapter runs Prompt as `sh -c`; use the spec script directly.
		req.Prompt = t.Spec
	}
	// Inject the bot's stored credentials as environment variables (never argv/prompt).
	if injected := e.injectBotSecrets(ctx, bot.ID); len(injected) > 0 {
		if req.Env == nil {
			req.Env = map[string]string{}
		}
		for k, v := range injected {
			req.Env[k] = v
		}
		// Register plaintexts so output/log redaction covers the injected values.
		if e.a.secrets != nil {
			for _, v := range injected {
				e.a.secrets.Register(v)
			}
		}
	}

	e.a.wyEmitEvent("task.updated", run.BotID, run.ChatID, run.ID, "", map[string]any{
		"id": t.ID, "status": TaskDispatched, "attempt": attempt, "dispatchId": d.ID,
	})
	e.a.wyEmitEvent("dispatch.updated", run.BotID, run.ChatID, run.ID, "", map[string]any{
		"id": d.ID, "taskId": t.ID, "status": DispStarting, "attempt": attempt,
	})
	e.a.audit("bots-dispatch", fmt.Sprintf("派发 worker 任务「%s」（第 %d 次）", wyTruncate(t.Title, 60), attempt), "", "", map[string]any{
		"action": "dispatch.start", "runId": run.ID, "taskId": t.ID, "dispatchId": d.ID,
		"agent": bot.Agent, "attempt": attempt, "workspaceId": wsID,
	})

	// Per-dispatch cancelable context derived from the engine/app context.
	base := e.baseCtx()
	runCtx, cancel := context.WithCancel(base)
	e.dispMu.Lock()
	if e.dispCancel == nil {
		e.dispCancel = map[string]context.CancelFunc{}
	}
	e.dispCancel[d.ID] = cancel
	e.dispMu.Unlock()

	e.wg.Add(1)
	go e.runDispatch(runCtx, cancel, d, req, run, t)
	return &d, nil
}

// runDispatch executes the agent runtime for one dispatch and applies the
// outcome with CAS semantics (worker HTTP callbacks may have finalised it first).
func (e *Engine) runDispatch(ctx context.Context, cancel context.CancelFunc, d DispatchRow, req agentrt.RunRequest, run RunRow, t TaskRow) {
	defer e.wg.Done()
	defer func() {
		cancel()
		e.dispMu.Lock()
		delete(e.dispCancel, d.ID)
		e.dispMu.Unlock()
		if r := recover(); r != nil {
			e.finishDispatch(ctx, d, run, t, agentrt.RunResult{
				Status: "failed", ErrorCode: "worker_crashed", ErrorMsg: fmt.Sprintf("worker 内部错误: %v", r),
			})
		}
	}()

	res := e.runner.Run(ctx, req)
	if strings.TrimSpace(res.Status) == "" {
		if res.ExitCode == 0 {
			res.Status = "succeeded"
		} else {
			res.Status = "failed"
		}
	}
	e.finishDispatch(ctx, d, run, t, res)
}

// finishDispatch persists the RunResult only if the dispatch is still
// starting/running (CAS), then updates the task and reconciles the run.
func (e *Engine) finishDispatch(parentCtx context.Context, d DispatchRow, run RunRow, t TaskRow, res agentrt.RunResult) {
	ctx := e.baseCtx()
	if ctx == nil || ctx.Err() != nil {
		// Engine shut down mid-flight: mark dispatch lost so Recover() handles retry.
		ctx = context.Background()
	}
	now := time.Now().UTC()
	nowStr := wyTimeISO(now)

	// Re-read the current dispatch row; if a worker callback already finalised
	// it, only ensure the run is reconciled.
	cur, err := wyGetDispatch(ctx, e.a.db, d.ID)
	if err != nil {
		return
	}
	if cur == nil {
		return
	}

	e.mu.Lock()
	defer e.mu.Unlock()

	if cur.Status != DispStarting && cur.Status != DispRunning {
		// Someone else (worker report / cancel / recovery) finalised it.
		_ = e.reconcileRunLocked(ctx, run.ID)
		return
	}

	status := strings.ToLower(strings.TrimSpace(res.Status))
	var errCode, errMsg string
	switch status {
	case "succeeded":
		errCode, errMsg = res.ErrorCode, res.ErrorMsg
	case "timed_out":
		if res.ErrorCode == "" {
			errCode = "timed_out"
		} else {
			errCode = res.ErrorCode
		}
		if res.ErrorMsg == "" {
			errMsg = wyDefaultErrorMessage("timed_out")
		} else {
			errMsg = res.ErrorMsg
		}
	case "cancelled":
		errCode = wyOrDefault(res.ErrorCode, "user_cancelled")
		errMsg = wyOrDefault(res.ErrorMsg, "任务已取消，执行被中断")
	default:
		status = "failed"
		errCode = res.ErrorCode
		errMsg = res.ErrorMsg
	}
	if status == "succeeded" && res.ErrorCode != "" && !strings.EqualFold(res.ErrorCode, "ok") {
		// A runtime that flags an error code alongside "succeeded" is treated as failure.
		status = "failed"
	}
	if status == "failed" && errCode == "" {
		errCode = "failed"
	}

	redactedOut := e.a.redactText(res.Output)
	logText := wyTailBytes(redactedOut, wyDispatchLogMaxBytes)
	if res.LastMessage != "" && strings.TrimSpace(res.Output) == "" {
		logText = wyTailBytes(e.a.redactText(res.LastMessage), wyDispatchLogMaxBytes)
	}
	errMsg = e.a.redactText(errMsg)
	endStatus := status
	curErrCode, curErrMsg := errCode, errMsg
	if status == "succeeded" {
		curErrCode, curErrMsg = "", ""
	}

	// Persist dispatch terminal state via CAS.
	upd := *cur
	upd.Status = endStatus
	upd.ErrorCode = curErrCode
	upd.ErrorMsg = wyTruncate(curErrMsg, 400)
	upd.ExitCode = res.ExitCode
	upd.UsageJSON = res.UsageJSON
	upd.SessionID = res.SessionID
	upd.Log = logText
	upd.EndedAt = nowStr
	if cur.StartedAt == "" {
		_, _ = e.a.db.ExecContext(ctx, `UPDATE wy_dispatches SET started_at=? WHERE id=? AND started_at=''`, nowStr, d.ID)
	}
	ok, err := wyCASDispatchTerminal(ctx, e.a.db, upd)
	if err != nil {
		return
	}
	if !ok {
		// Lost the race with a worker callback; just reconcile.
		_ = e.reconcileRunLocked(ctx, run.ID)
		return
	}
	e.a.wyEmitEvent("dispatch.updated", run.BotID, run.ChatID, run.ID, "", map[string]any{
		"id": d.ID, "taskId": t.ID, "status": endStatus, "errorCode": curErrCode, "attempt": d.Attempt,
	})

	// Reload the task (a worker report may have moved it).
	task, terr := wyGetTask(ctx, e.a.db, t.ID)
	if terr != nil || task == nil {
		_ = e.reconcileRunLocked(ctx, run.ID)
		return
	}

	e.applyTaskOutcomeLocked(ctx, run, *task, endStatus, curErrCode, curErrMsg, res.Output, now)
	_ = e.reconcileRunLocked(ctx, run.ID)
}

// applyTaskOutcomeLocked moves a dispatched task to completed/ready(retry)/failed
// based on the dispatch terminal state and error classification.
func (e *Engine) applyTaskOutcomeLocked(ctx context.Context, run RunRow, task TaskRow, dispStatus, errCode, errMsg, output string, now time.Time) {
	nowStr := wyTimeISO(now)
	if task.Status != TaskDispatched {
		// Task already terminal (worker report already completed it, or cancelled).
		return
	}
	// Cancelled dispatch → task failed(cancelled) unless already completed.
	if dispStatus == DispCancelled || wyNormErrCode(errCode) == "cancelled" || wyNormErrCode(errCode) == "user_cancelled" {
		task.Status = TaskFailed
		task.ErrorCode = "cancelled"
		task.ErrorMsg = wyOrDefault(errMsg, wyDefaultErrorMessage("cancelled"))
		task.RetryAt = ""
		task.EndedAt = nowStr
		task.UpdatedAt = nowStr
		if ok, err := wyCASTask(ctx, e.a.db, &task, TaskFailed, TaskDispatched); err == nil && ok {
			e.propagateDepFailure(ctx, e.a.db, run.ID, task.ID, nowStr)
			e.a.wyEmitEvent("task.updated", run.BotID, run.ChatID, run.ID, "", map[string]any{
				"id": task.ID, "status": TaskFailed, "errorCode": task.ErrorCode,
			})
		}
		return
	}

	if dispStatus == DispSucceeded {
		summary := strings.TrimSpace(e.a.redactText(output))
		summary = wyTruncate(strings.Join(strings.Fields(summary), " "), 500)
		if summary == "" {
			summary = "已完成"
		}
		task.Status = TaskCompleted
		task.ResultSummary = summary
		task.ErrorCode = ""
		task.ErrorMsg = ""
		task.RetryAt = ""
		task.EndedAt = nowStr
		task.UpdatedAt = nowStr
		if ok, err := wyCASTask(ctx, e.a.db, &task, TaskCompleted, TaskDispatched); err == nil && ok {
			e.a.wyEmitEvent("task.updated", run.BotID, run.ChatID, run.ID, "", map[string]any{
				"id": task.ID, "status": TaskCompleted, "attempt": task.Attempt,
			})
		}
		return
	}

	// Failure / timeout path: classify and decide retry.
	pol := wyClassifyFailure(errCode, errMsg)
	if dispStatus == DispTimedOut {
		pol = wyClassifyFailure("timed_out", errMsg)
	}
	if dispStatus == DispLost {
		pol = wyFailurePolicy{Code: wyOrDefault(errCode, "host_restart"), Message: wyOrDefault(errMsg, wyDefaultErrorMessage("host_restart")), Retryable: true}
	}
	msg := wyTruncate(strings.TrimSpace(pol.Message), 300)
	retry := pol.Retryable && task.Attempt < task.MaxAttempts
	if retry {
		task.Status = TaskReady
		task.ErrorCode = pol.Code
		task.ErrorMsg = msg
		task.RetryAt = wyRetryAtISO(now, pol.Code, task.Attempt)
		task.EndedAt = ""
		task.UpdatedAt = nowStr
		if ok, err := wyCASTask(ctx, e.a.db, &task, TaskReady, TaskDispatched); err == nil && ok {
			e.a.wyEmitEvent("task.updated", run.BotID, run.ChatID, run.ID, "", map[string]any{
				"id": task.ID, "status": TaskReady, "attempt": task.Attempt, "maxAttempts": task.MaxAttempts,
				"errorCode": task.ErrorCode, "retryAt": task.RetryAt,
			})
		}
		return
	}

	task.Status = TaskFailed
	task.ErrorCode = pol.Code
	task.ErrorMsg = msg
	task.RetryAt = ""
	task.EndedAt = nowStr
	task.UpdatedAt = nowStr
	if ok, err := wyCASTask(ctx, e.a.db, &task, TaskFailed, TaskDispatched); err == nil && ok {
		e.propagateDepFailure(ctx, e.a.db, run.ID, task.ID, nowStr)
		e.a.wyEmitEvent("task.updated", run.BotID, run.ChatID, run.ID, "", map[string]any{
			"id": task.ID, "status": TaskFailed, "errorCode": task.ErrorCode, "errorMsg": task.ErrorMsg,
		})
	}
}

// --- dispatch cancellation plumbing ---

func (e *Engine) cancelDispatch(dispatchID string) {
	e.dispMu.Lock()
	cancel := e.dispCancel[dispatchID]
	e.dispMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (e *Engine) cancelAllDispatches() {
	e.dispMu.Lock()
	fns := make([]context.CancelFunc, 0, len(e.dispCancel))
	for _, c := range e.dispCancel {
		fns = append(fns, c)
	}
	e.dispMu.Unlock()
	for _, c := range fns {
		c()
	}
}

// --- prompt builder ---

// wyBuildPrompt composes the worker prompt (Chinese instructions) for a task.
func wyBuildPrompt(t TaskRow, run RunRow, bot *engineBot, ws *engineWorkspace, cwd string) string {
	var b strings.Builder
	botName := "Bot"
	if bot != nil && strings.TrimSpace(bot.Name) != "" {
		botName = bot.Name
	}
	b.WriteString("你是 ")
	b.WriteString(botName)
	b.WriteString("，正在执行一个自动化任务的 worker。\n\n")
	b.WriteString("运行目标：\n")
	b.WriteString(strings.TrimSpace(run.Objective))
	b.WriteString("\n\n")
	b.WriteString("任务标题：")
	b.WriteString(t.Title)
	b.WriteString("\n")
	if strings.TrimSpace(t.Spec) != "" {
		b.WriteString("\n任务说明：\n")
		b.WriteString(strings.TrimSpace(t.Spec))
		b.WriteString("\n")
	}
	if strings.TrimSpace(t.Acceptance) != "" {
		b.WriteString("\n验收标准：\n")
		b.WriteString(strings.TrimSpace(t.Acceptance))
		b.WriteString("\n")
	}
	b.WriteString("\n工作区路径：")
	b.WriteString(cwd)
	b.WriteString("\n")
	if ws != nil && strings.TrimSpace(ws.Branch) != "" {
		b.WriteString("当前分支：")
		b.WriteString(ws.Branch)
		b.WriteString("\n")
	}
	b.WriteString("\n完成后请通过 worker 回调 POST /worker/report 汇报结果（outcome: succeeded 或 failed，附 summary），或者直接退出进程以结束任务。")
	if strings.EqualFold(wyOrDefault(agentOf(bot), ""), "shell") {
		b.WriteString("\n提示：环境变量 WENYU_API / WENYU_TOKEN / WENYU_DISPATCH_ID / WENYU_TASK_ID 可用于回调。")
	}
	return b.String()
}

func agentOf(b *engineBot) string {
	if b == nil {
		return ""
	}
	return b.Agent
}

// injectBotSecrets returns the bot's stored secrets (bot-scoped overrides global)
// as env vars for the worker process. System/control variables are never injected.
func (e *Engine) injectBotSecrets(ctx context.Context, botID string) map[string]string {
	out := map[string]string{}
	if e == nil || e.a == nil || e.a.db == nil || e.a.secrets == nil {
		return out
	}
	rows, err := e.a.db.QueryContext(ctx, `SELECT DISTINCT name FROM wy_secrets WHERE bot_id=? OR bot_id=''`, botID)
	if err != nil {
		return out
	}
	var names []string
	for rows.Next() {
		var n string
		if rows.Scan(&n) == nil && wySecretEnvNameOK(n) {
			names = append(names, n)
		}
	}
	_ = rows.Err()
	rows.Close()
	if len(names) == 0 {
		return out
	}
	vals, err := e.a.secrets.Values(ctx, botID, names)
	if err != nil {
		return out
	}
	for k, v := range vals {
		if wySecretEnvNameOK(k) {
			out[k] = v
		}
	}
	return out
}

// wySecretEnvNameOK accepts only safe env-var names and blocks host/control vars.
func wySecretEnvNameOK(name string) bool {
	if name == "" || len(name) > 64 {
		return false
	}
	for i, r := range name {
		isLetter := (r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z')
		isDigit := r >= '0' && r <= '9'
		if i == 0 && !isLetter && r != '_' {
			return false
		}
		if !isLetter && !isDigit && r != '_' {
			return false
		}
	}
	up := strings.ToUpper(name)
	for _, bad := range []string{"CONSOLE_", "NEBULA_", "WENYU_", "PATH", "HOME", "SHELL", "USER", "LD_", "DYLD_", "NODE_OPTIONS", "CLAUDE_CODE", "CLAUDECODE"} {
		if up == bad || strings.HasPrefix(up, bad) && (strings.HasSuffix(bad, "_") || up == bad) {
			return false
		}
	}
	switch up {
	case "PATH", "HOME", "SHELL", "USER", "LOGNAME", "TMPDIR", "TEMP", "TMP", "TERM", "LANG", "TZ", "NODE_OPTIONS":
		return false
	}
	return true
}
