package wenyubots

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
)

// registerEngine registers the orchestration routes (runs, tasks, dispatches) on mux.
func (a *App) registerEngine(mux *http.ServeMux) {
	mux.HandleFunc("GET /runs", a.handleListRuns)
	mux.HandleFunc("POST /runs", a.handleCreateRun)
	mux.HandleFunc("GET /runs/{id}", a.handleGetRun)
	mux.HandleFunc("POST /runs/{id}/cancel", a.handleCancelRun)
	mux.HandleFunc("POST /runs/{id}/plan/approve", a.handleApprovePlan)
	mux.HandleFunc("POST /runs/{id}/plan/reject", a.handleRejectPlan)

	mux.HandleFunc("GET /tasks/{id}", a.handleGetTask)
	mux.HandleFunc("PATCH /tasks/{id}", a.handlePatchTask)
	mux.HandleFunc("POST /tasks/{id}/retry", a.handleRetryTask)
	mux.HandleFunc("POST /tasks/{id}/cancel", a.handleCancelTask)

	mux.HandleFunc("GET /dispatches/{id}/log", a.handleDispatchLog)
}

// wyAPIError carries an HTTP status alongside a Chinese error message.
type wyAPIError struct {
	status int
	msg    string
}

func (e *wyAPIError) Error() string { return e.msg }

func errBadRequest(msg string) error { return &wyAPIError{status: http.StatusBadRequest, msg: msg} }
func wyErrConflict(msg string) error { return &wyAPIError{status: http.StatusConflict, msg: msg} }

// wyRespondErr writes an wyAPIError with its status, or 500 for anything else.
func wyRespondErr(w http.ResponseWriter, err error) {
	if ae, ok := err.(*wyAPIError); ok {
		writeErr(w, ae.status, ae.msg)
		return
	}
	writeErr(w, http.StatusInternalServerError, "服务器内部错误: "+err.Error())
}

// handleListRuns handles GET /runs?status=&limit=.
func (a *App) handleListRuns(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	status := strings.TrimSpace(r.URL.Query().Get("status"))
	limit := 50
	if v := strings.TrimSpace(r.URL.Query().Get("limit")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			limit = n
		}
	}
	if limit > 200 {
		limit = 200
	}
	var runs []RunRow
	var err error
	if status != "" {
		runs, err = wyQueryRuns(ctx, a.db, `WHERE status=? ORDER BY created_at DESC, rowid DESC LIMIT ?`, status, limit)
	} else {
		runs, err = wyQueryRuns(ctx, a.db, `ORDER BY created_at DESC, rowid DESC LIMIT ?`, limit)
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取运行列表失败")
		return
	}
	views := make([]RunView, 0, len(runs))
	for _, run := range runs {
		v := wyRunView(run)
		if tasks, terr := wyQueryTasks(ctx, a.db, `WHERE run_id=? ORDER BY rowid ASC`, run.ID); terr == nil {
			sum := wyTaskSummary(tasks)
			v.TasksSummary = &sum
		}
		views = append(views, v)
	}
	writeJSON(w, http.StatusOK, map[string]any{"runs": views})
}

type createRunRequest struct {
	ChatID      string    `json:"chatId"`
	Message     string    `json:"message"`
	Objective   string    `json:"objective"`
	PlanMode    string    `json:"planMode"`
	Plan        *PlanSpec `json:"plan"`
	MaxWorkers  int       `json:"maxWorkers"`
	AutoApprove bool      `json:"autoApprove"`
	BotID       string    `json:"botId"`
}

// handleCreateRun handles POST /runs. When autoApprove is false and settings
// require approval, the run stays in awaiting_plan with a plan_approval need.
func (a *App) handleCreateRun(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req createRunRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	chatID := strings.TrimSpace(req.ChatID)
	if chatID == "" {
		// Allow botId as a convenience: use the bot's home chat.
		if strings.TrimSpace(req.BotID) != "" {
			_ = wyDBRow(ctx, a.db, `SELECT id FROM wy_chats WHERE bot_id=? AND is_home=1 LIMIT 1`, req.BotID).Scan(&chatID)
		}
		if chatID == "" {
			writeErr(w, http.StatusBadRequest, "缺少 chatId")
			return
		}
	}
	objective := strings.TrimSpace(req.Objective)
	msgText := strings.TrimSpace(req.Message)
	if objective == "" {
		objective = msgText
	}
	if objective == "" {
		writeErr(w, http.StatusBadRequest, "缺少 objective 或 message")
		return
	}
	if req.MaxWorkers < 0 || req.MaxWorkers > 10 {
		writeErr(w, http.StatusBadRequest, "maxWorkers 需在 1–10 之间")
		return
	}
	if req.Plan != nil {
		if _, verr := wyValidatePlan(*req.Plan, wyPlanDefaultMaxTasks); verr != nil {
			writeErr(w, http.StatusBadRequest, verr.Error())
			return
		}
	}
	planMode := strings.ToLower(strings.TrimSpace(req.PlanMode))
	switch planMode {
	case "", "auto", "single", "template":
	default:
		writeErr(w, http.StatusBadRequest, "planMode 仅支持 auto/single/template")
		return
	}

	var msgRow *MessageRow
	if msgText != "" {
		// Record the user message in the chat so it is visible in the conversation.
		m, merr := a.wyInsertUserMessage(ctx, chatID, msgText)
		if merr == nil {
			msgRow = &m
		}
	}
	// Plan from the raw instruction, but never persist raw secrets in the run row/plan.
	rawObjective := objective
	objective = a.redactText(objective)

	run, needs, err := a.createRun(ctx, createRunOptions{
		ChatID:       chatID,
		Message:      msgRow,
		Objective:    objective,
		RawObjective: rawObjective,
		PlanMode:     planMode,
		ExplicitPlan: req.Plan,
		MaxWorkers:   req.MaxWorkers,
		AutoApprove:  req.AutoApprove,
	})
	if err != nil {
		if ae, ok := err.(*wyAPIError); ok {
			writeErr(w, ae.status, ae.msg)
			return
		}
		// Planner validation errors (cycle, empty deps, too many tasks) are 400.
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if run == nil {
		writeErr(w, http.StatusConflict, "Bot 已暂停，未创建运行")
		return
	}
	a.wyEmitEvent("run.updated", run.BotID, run.ChatID, run.ID, "", map[string]any{"id": run.ID, "status": run.Status})
	tasks := []TaskView{}
	if rows, terr := wyQueryTasks(ctx, a.db, `WHERE run_id=? ORDER BY rowid ASC`, run.ID); terr == nil {
		for _, t := range rows {
			tasks = append(tasks, wyTaskView(t))
		}
	}
	needViews := make([]map[string]any, 0, len(needs))
	for _, n := range needs {
		needViews = append(needViews, needToMap(n))
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"run":   wyRunView(*run),
		"tasks": tasks,
		"needs": needViews,
	})
}

// wyInsertUserMessage inserts a user message into a chat (used by POST /runs).
func (a *App) wyInsertUserMessage(ctx context.Context, chatID, text string) (MessageRow, error) {
	now := nowISO()
	body := a.redactText(text)
	m := MessageRow{
		ID:        newID("msg"),
		ChatID:    chatID,
		Role:      "user",
		Kind:      "text",
		Priority:  "normal",
		Body:      body,
		CreatedAt: now,
	}
	err := a.tx(ctx, func(tx *sql.Tx) error {
		if err := wyQueryRow(ctx, tx, `INSERT INTO wy_messages(id, chat_id, run_id, task_id, dispatch_id, role, kind, priority, body, payload_json, client_msg_id, created_at, deleted_at)
			VALUES(?, ?, '', '', '', 'user', 'text', 'normal', ?, '', '', ?, '') RETURNING seq`, m.ID, chatID, m.Body, m.CreatedAt).Scan(&m.Seq); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `UPDATE wy_chats SET last_message_at=?, last_preview=?, last_role='user', updated_at=? WHERE id=?`,
			m.CreatedAt, wyTruncate(strings.TrimSpace(m.Body), 120), m.CreatedAt, chatID)
		return err
	})
	if err != nil {
		return m, err
	}
	a.wyEmitEvent("message.created", "", chatID, "", "", map[string]any{
		"messageId": m.ID, "seq": m.Seq, "role": m.Role, "kind": m.Kind, "preview": wyTruncate(strings.TrimSpace(m.Body), 120),
	})
	return m, nil
}

// handleGetRun handles GET /runs/{id} → {run, tasks, dispatches, needs}.
func (a *App) handleGetRun(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	run, err := wyGetRun(ctx, a.db, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取运行失败")
		return
	}
	if run == nil {
		writeErr(w, http.StatusNotFound, "运行不存在")
		return
	}
	tasks, _ := wyQueryTasks(ctx, a.db, `WHERE run_id=? ORDER BY rowid ASC`, id)
	disps, _ := wyQueryDispatches(ctx, a.db, `WHERE run_id=? ORDER BY rowid ASC`, id)
	needs, _ := wyQueryNeeds(ctx, a.db, `WHERE run_id=? ORDER BY rowid ASC`, id)

	taskViews := make([]TaskView, 0, len(tasks))
	for _, t := range tasks {
		taskViews = append(taskViews, wyTaskView(t))
	}
	dispViews := make([]DispatchView, 0, len(disps))
	for _, d := range disps {
		dispViews = append(dispViews, wyDispatchView(d))
	}
	needViews := make([]map[string]any, 0, len(needs))
	for _, n := range needs {
		needViews = append(needViews, needToMap(n))
	}
	rv := wyRunView(*run)
	sum := wyTaskSummary(tasks)
	rv.TasksSummary = &sum
	writeJSON(w, http.StatusOK, map[string]any{
		"run":        rv,
		"tasks":      taskViews,
		"dispatches": dispViews,
		"needs":      needViews,
	})
}

// handleCancelRun handles POST /runs/{id}/cancel.
func (a *App) handleCancelRun(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	var req struct {
		Reason string `json:"reason"`
	}
	_ = decodeJSON(r, &req)
	if a.engine == nil {
		writeErr(w, http.StatusServiceUnavailable, "引擎未启动")
		return
	}
	run, err := a.engine.cancelRun(ctx, id, strings.TrimSpace(req.Reason))
	if err != nil {
		if err == sql.ErrNoRows {
			writeErr(w, http.StatusNotFound, "运行不存在")
			return
		}
		writeErr(w, http.StatusConflict, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"run": wyRunView(*run)})
}

// wyPendingPlanNeed finds the pending plan_approval need for a run.
func (a *App) wyPendingPlanNeed(ctx context.Context, runID string) (*NeedRow, error) {
	needs, err := wyQueryNeeds(ctx, a.db, `WHERE run_id=? AND kind='plan_approval' AND status='pending' ORDER BY rowid DESC LIMIT 1`, runID)
	if err != nil {
		return nil, err
	}
	if len(needs) == 0 {
		return nil, nil
	}
	return &needs[0], nil
}

// wyAnswerPlanNeed settles the pending plan_approval need (CAS) and delegates to handlePlanApproval.
func (a *App) wyAnswerPlanNeed(ctx context.Context, runID string, answer map[string]any, needStatus string) (*RunRow, error) {
	run, err := wyGetRun(ctx, a.db, runID)
	if err != nil {
		return nil, err
	}
	if run == nil {
		return nil, &wyAPIError{status: http.StatusNotFound, msg: "运行不存在"}
	}
	if run.Status != RunAwaitingPlan {
		return nil, wyErrConflict("运行不在等待计划审批状态")
	}
	need, err := a.wyPendingPlanNeed(ctx, runID)
	if err != nil {
		return nil, err
	}
	if need == nil {
		return nil, wyErrConflict("没有待审批的计划")
	}
	now := nowISO()
	answerJSON := ""
	if b, merr := json.Marshal(answer); merr == nil {
		answerJSON = string(b)
	}
	res, err := a.db.ExecContext(ctx, `UPDATE wy_needs SET status=?, answer_json=?, resolved_at=?, resolved_by='owner' WHERE id=? AND status='pending'`,
		needStatus, answerJSON, now, need.ID)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, wyErrConflict("该待办已处理或已过期")
	}
	a.wyEmitEvent("needs.updated", need.BotID, need.ChatID, need.RunID, need.ItemID, map[string]any{"id": need.ID, "status": needStatus})
	if _, err := a.handlePlanApproval(ctx, need.ID, answer); err != nil {
		return nil, err
	}
	run, err = wyGetRun(ctx, a.db, runID)
	if err != nil {
		return nil, err
	}
	if run == nil {
		return nil, &wyAPIError{status: http.StatusNotFound, msg: "运行不存在"}
	}
	return run, nil
}

// handleApprovePlan handles POST /runs/{id}/plan/approve {edits?}.
func (a *App) handleApprovePlan(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	var req struct {
		Edits any `json:"edits"`
	}
	_ = decodeJSON(r, &req)
	answer := map[string]any{"choice": "approve"}
	if req.Edits != nil {
		if edited, ok := wyDecodePlanEdits(req.Edits); ok {
			if _, verr := wyValidatePlan(edited, wyPlanDefaultMaxTasks); verr != nil {
				writeErr(w, http.StatusBadRequest, verr.Error())
				return
			}
		}
		answer["edits"] = req.Edits
	}
	run, err := a.wyAnswerPlanNeed(ctx, id, answer, "answered")
	if err != nil {
		wyRespondErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"run": wyRunView(*run)})
}

// handleRejectPlan handles POST /runs/{id}/plan/reject {reason?}.
func (a *App) handleRejectPlan(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	var req struct {
		Reason string `json:"reason"`
	}
	_ = decodeJSON(r, &req)
	answer := map[string]any{"choice": "reject", "text": "reject"}
	if strings.TrimSpace(req.Reason) != "" {
		answer["reason"] = strings.TrimSpace(req.Reason)
	}
	run, err := a.wyAnswerPlanNeed(ctx, id, answer, "denied")
	if err != nil {
		wyRespondErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"run": wyRunView(*run)})
}
