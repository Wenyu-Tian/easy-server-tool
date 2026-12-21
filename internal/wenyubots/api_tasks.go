package wenyubots

import (
	"database/sql"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// handleGetTask handles GET /tasks/{id} → {task, dispatches, needs, logTail}.
func (a *App) handleGetTask(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	t, err := wyGetTask(ctx, a.db, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取任务失败")
		return
	}
	if t == nil {
		writeErr(w, http.StatusNotFound, "任务不存在")
		return
	}
	disps, _ := wyQueryDispatches(ctx, a.db, `WHERE task_id=? ORDER BY attempt ASC, rowid ASC`, id)
	needs, _ := wyQueryNeeds(ctx, a.db, `WHERE task_id=? ORDER BY rowid ASC`, id)
	dispViews := make([]DispatchView, 0, len(disps))
	for _, d := range disps {
		dispViews = append(dispViews, wyDispatchView(d))
	}
	needViews := make([]map[string]any, 0, len(needs))
	for _, n := range needs {
		needViews = append(needViews, needToMap(n))
	}
	logTail := ""
	if len(disps) > 0 {
		logTail = wyTailBytes(disps[len(disps)-1].Log, 8192)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"task":       wyTaskView(*t),
		"dispatches": dispViews,
		"needs":      needViews,
		"logTail":    logTail,
	})
}

// wyTaskEditable reports whether a task's spec fields may be edited in its current status.
func wyTaskEditable(status string) bool {
	switch status {
	case TaskPending, TaskReady, TaskBlocked, TaskFailed:
		return true
	}
	return false
}

// handlePatchTask handles PATCH /tasks/{id} {title?, spec?, acceptance?, timeoutMs?}.
func (a *App) handlePatchTask(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	var req struct {
		Title      *string `json:"title"`
		Spec       *string `json:"spec"`
		Acceptance *string `json:"acceptance"`
		TimeoutMs  *int    `json:"timeoutMs"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	t, err := wyGetTask(ctx, a.db, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取任务失败")
		return
	}
	if t == nil {
		writeErr(w, http.StatusNotFound, "任务不存在")
		return
	}
	if !wyTaskEditable(t.Status) {
		writeErr(w, http.StatusConflict, "当前任务状态不允许编辑")
		return
	}
	if req.Title != nil {
		title := strings.TrimSpace(*req.Title)
		if title == "" {
			writeErr(w, http.StatusBadRequest, "任务标题不能为空")
			return
		}
		if len([]rune(title)) > 200 {
			writeErr(w, http.StatusBadRequest, "任务标题过长")
			return
		}
		t.Title = title
	}
	if req.Spec != nil {
		t.Spec = *req.Spec
	}
	if req.Acceptance != nil {
		t.Acceptance = *req.Acceptance
	}
	if req.TimeoutMs != nil {
		if *req.TimeoutMs < 0 || *req.TimeoutMs > 24*3600*1000 {
			writeErr(w, http.StatusBadRequest, "超时时间超出范围")
			return
		}
		t.TimeoutMs = *req.TimeoutMs
	}
	t.UpdatedAt = nowISO()
	res, err := a.db.ExecContext(ctx, `UPDATE wy_tasks SET title=?, spec=?, acceptance=?, timeout_ms=?, updated_at=? WHERE id=? AND status IN ('pending','ready','blocked','failed')`,
		t.Title, t.Spec, t.Acceptance, t.TimeoutMs, t.UpdatedAt, t.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "更新任务失败")
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		writeErr(w, http.StatusConflict, "当前任务状态不允许编辑")
		return
	}
	a.wyEmitEvent("task.updated", "", "", t.RunID, "", map[string]any{"id": t.ID, "status": t.Status})
	writeJSON(w, http.StatusOK, map[string]any{"task": wyTaskView(*t)})
}

// handleRetryTask handles POST /tasks/{id}/retry {mode?, spec?, note?}.
// It resets a failed/blocked task to ready, keeps attempt but raises max_attempts
// so it can run again, and wakes the scheduler to launch immediately.
func (a *App) handleRetryTask(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	var req struct {
		Mode string `json:"mode"`
		Spec string `json:"spec"`
		Note string `json:"note"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if mode == "" {
		mode = "retry"
	}
	if mode != "retry" && mode != "edit" {
		writeErr(w, http.StatusBadRequest, "mode 仅支持 retry 或 edit")
		return
	}
	t, err := wyGetTask(ctx, a.db, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取任务失败")
		return
	}
	if t == nil {
		writeErr(w, http.StatusNotFound, "任务不存在")
		return
	}
	if t.Status != TaskFailed && t.Status != TaskBlocked {
		writeErr(w, http.StatusConflict, "仅失败或阻塞的任务可以重试")
		return
	}
	run, err := wyGetRun(ctx, a.db, t.RunID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取运行失败")
		return
	}
	if run == nil {
		writeErr(w, http.StatusNotFound, "运行不存在")
		return
	}
	if run.Status == RunCancelled {
		writeErr(w, http.StatusConflict, "运行已取消，无法重试")
		return
	}

	now := nowISO()
	if mode == "edit" && strings.TrimSpace(req.Spec) != "" {
		t.Spec = req.Spec
	}
	// Allow the task to run again: attempt stays, max_attempts = attempt + 3.
	t.MaxAttempts = t.Attempt + 3
	t.Status = TaskReady
	t.RetryAt = ""
	t.ErrorCode = ""
	t.ErrorMsg = ""
	t.CancelRequested = 0
	t.EndedAt = ""
	t.UpdatedAt = now

	var disp *DispatchRow
	if a.engine != nil {
		a.engine.mu.Lock()
		err = a.engine.withTx(ctx, func(q wyQR) error {
			// Re-open the run if it had already failed/partially failed.
			if run.Status == RunFailed || run.Status == RunPartialFail || run.Status == RunCompleted {
				if _, rerr := wyCASRun(ctx, q, run.ID, RunRunning, RunFailed, RunPartialFail, RunCompleted); rerr != nil {
					return rerr
				}
				_, _ = q.ExecContext(ctx, `UPDATE wy_runs SET ended_at='', error='', rev=rev+1 WHERE id=?`, run.ID)
				run.Status = RunRunning
				run.EndedAt = ""
			}
			ok, cerr := wyCASTask(ctx, q, t, TaskReady, TaskFailed, TaskBlocked)
			if cerr != nil {
				return cerr
			}
			if !ok {
				return wyErrConflict("任务状态已变更")
			}
			if mode == "edit" && strings.TrimSpace(req.Spec) != "" {
				_, _ = q.ExecContext(ctx, `UPDATE wy_tasks SET spec=? WHERE id=?`, t.Spec, t.ID)
			}
			return nil
		})
		if err == nil {
			a.wyEmitEvent("task.updated", run.BotID, run.ChatID, run.ID, "", map[string]any{
				"id": t.ID, "status": TaskReady, "attempt": t.Attempt, "maxAttempts": t.MaxAttempts,
			})
			a.audit("bots-retry", "重试任务「"+wyTruncate(t.Title, 60)+"」", "", "", map[string]any{
				"action": "task.retry", "runId": run.ID, "taskId": t.ID, "mode": mode, "note": wyTruncate(req.Note, 120),
			})
		}
		a.engine.mu.Unlock()
	}
	if err != nil {
		if ae, ok := err.(*wyAPIError); ok {
			writeErr(w, ae.status, ae.msg)
			return
		}
		writeErr(w, http.StatusInternalServerError, "重试任务失败: "+err.Error())
		return
	}
	// Kick the scheduler so the retried task launches on the next tick promptly.
	if a.engine != nil {
		a.engine.Notify()
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"task": wyTaskView(*t), "dispatch": disp})
}

// handleCancelTask handles POST /tasks/{id}/cancel {reason?}.
func (a *App) handleCancelTask(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	var req struct {
		Reason string `json:"reason"`
	}
	_ = decodeJSON(r, &req)
	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		reason = "用户取消"
	}
	t, err := wyGetTask(ctx, a.db, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取任务失败")
		return
	}
	if t == nil {
		writeErr(w, http.StatusNotFound, "任务不存在")
		return
	}
	switch t.Status {
	case TaskCompleted, TaskFailed, TaskBlocked:
		writeErr(w, http.StatusConflict, "任务已处于终态")
		return
	}
	now := nowISO()
	t.Status = TaskFailed
	t.CancelRequested = 1
	t.ErrorCode = "cancelled"
	t.ErrorMsg = "任务已取消：" + reason
	t.RetryAt = ""
	t.EndedAt = now
	t.UpdatedAt = now
	var dispIDs []string
	err = a.tx(ctx, func(tx *sql.Tx) error {
		ok, cerr := wyCASTask(ctx, tx, t, TaskFailed, TaskPending, TaskReady, TaskDispatched)
		if cerr != nil {
			return cerr
		}
		if !ok {
			return wyErrConflict("任务状态已变更")
		}
		active, derr := wyQueryDispatches(ctx, tx, `WHERE task_id=? AND status IN ('queued','starting','running')`, t.ID)
		if derr != nil {
			return derr
		}
		for _, d := range active {
			res, uerr := tx.ExecContext(ctx, `UPDATE wy_dispatches SET status='cancelled', error_code='user_cancelled', error_msg=?, ended_at=? WHERE id=? AND status IN ('queued','starting','running')`, "任务已取消，执行被中断", now, d.ID)
			if uerr != nil {
				return uerr
			}
			if n, _ := res.RowsAffected(); n > 0 {
				dispIDs = append(dispIDs, d.ID)
			}
		}
		return nil
	})
	if err != nil {
		if ae, ok := err.(*wyAPIError); ok {
			writeErr(w, ae.status, ae.msg)
			return
		}
		writeErr(w, http.StatusInternalServerError, "取消任务失败")
		return
	}
	if a.engine != nil {
		for _, did := range dispIDs {
			a.engine.cancelDispatch(did)
		}
	}
	run, _ := wyGetRun(ctx, a.db, t.RunID)
	botID, chatID := "", ""
	if run != nil {
		botID, chatID = run.BotID, run.ChatID
	}
	nowT := time.Now().UTC()
	if run != nil {
		if a.engine != nil {
			a.engine.mu.Lock()
			a.engine.propagateDepFailure(ctx, a.db, run.ID, t.ID, wyTimeISO(nowT))
			_ = a.engine.reconcileRunLocked(ctx, run.ID)
			a.engine.mu.Unlock()
		}
	}
	a.wyEmitEvent("task.updated", botID, chatID, t.RunID, "", map[string]any{"id": t.ID, "status": t.Status, "errorCode": t.ErrorCode})
	a.audit("bots-cancel", "取消任务「"+wyTruncate(t.Title, 60)+"」", "", "", map[string]any{
		"action": "task.cancel", "runId": t.RunID, "taskId": t.ID, "reason": wyTruncate(reason, 60),
	})
	writeJSON(w, http.StatusOK, map[string]any{"task": wyTaskView(*t)})
}

// handleDispatchLog handles GET /dispatches/{id}/log?after=<offset> → {chunk, nextOffset, done}.
func (a *App) handleDispatchLog(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	d, err := wyGetDispatch(ctx, a.db, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取派发失败")
		return
	}
	if d == nil {
		writeErr(w, http.StatusNotFound, "派发不存在")
		return
	}
	after := 0
	if v := strings.TrimSpace(r.URL.Query().Get("after")); v != "" {
		if n, perr := strconv.Atoi(v); perr == nil && n > 0 {
			after = n
		}
	}
	full := d.Log
	if len(full) > wyDispatchLogMaxBytes {
		full = wyTailBytes(full, wyDispatchLogMaxBytes)
	}
	if after > len(full) {
		after = len(full)
	}
	chunk := full[after:]
	done := wyDispatchTerminal(d.Status)
	writeJSON(w, http.StatusOK, map[string]any{
		"chunk":      chunk,
		"nextOffset": len(full),
		"done":       done,
	})
}

func wyDispatchTerminal(status string) bool {
	switch status {
	case DispSucceeded, DispFailed, DispTimedOut, DispCancelled, DispLost:
		return true
	}
	return false
}
