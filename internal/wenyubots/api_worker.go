package wenyubots

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

var errW4BodyTooLarge = errors.New("请求体过大")

func w4ReadBodyLimited(r *http.Request, max int64) ([]byte, error) {
	if r.Body == nil {
		return nil, nil
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, max+1))
	if err != nil {
		return nil, errors.New("读取请求体失败")
	}
	if int64(len(data)) > max {
		return nil, errW4BodyTooLarge
	}
	return data, nil
}

func w4JSONUnmarshal(data []byte, dst any) error {
	if err := json.Unmarshal(data, dst); err != nil {
		return errors.New("请求体不是有效的 JSON")
	}
	return nil
}

// w4ReadJSONBody reads an optionally-empty JSON body up to max bytes into dst.
func w4ReadJSONBody(r *http.Request, max int64, dst any) error {
	raw, err := w4ReadBodyLimited(r, max)
	if err != nil {
		return err
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil
	}
	return w4JSONUnmarshal(raw, dst)
}

func writeWorkerBodyErr(w http.ResponseWriter, err error) {
	if w4IsBodyTooLarge(err) {
		writeErr(w, http.StatusRequestEntityTooLarge, "请求体过大")
		return
	}
	writeErr(w, http.StatusBadRequest, "请求体格式错误")
}

func (a *App) registerWorker(mux *http.ServeMux) {
	mux.HandleFunc("POST /worker/heartbeat", a.handleWorkerHeartbeat)
	mux.HandleFunc("POST /worker/progress", a.handleWorkerProgress)
	mux.HandleFunc("POST /worker/report", a.handleWorkerReport)
	mux.HandleFunc("POST /worker/ask", a.handleWorkerAsk)
	mux.HandleFunc("GET /worker/tasks/{taskId}/spec", a.handleWorkerTaskSpec)
}

type dispatchCtxInfo struct {
	ID          string
	RunID       string
	TaskID      string
	BotID       string
	ChatID      string
	WorkspaceID string
}

func (a *App) dispatchInfo(ctx context.Context, q w4Querier, dispatchID string) (dispatchCtxInfo, error) {
	var d dispatchCtxInfo
	err := w4QueryRow(ctx, q,
		`SELECT d.id, COALESCE(d.run_id,''), COALESCE(d.task_id,''), COALESCE(r.bot_id,''), COALESCE(r.chat_id,''), COALESCE(d.workspace_id,'')
		 FROM wy_dispatches d LEFT JOIN wy_runs r ON r.id=d.run_id WHERE d.id=?`,
		[]any{dispatchID}, &d.ID, &d.RunID, &d.TaskID, &d.BotID, &d.ChatID, &d.WorkspaceID)
	return d, err
}

func (a *App) handleWorkerHeartbeat(w http.ResponseWriter, r *http.Request) {
	dispatchID, ok := a.requireWorker(w, r)
	if !ok {
		return
	}
	var body struct {
		DispatchID string `json:"dispatchId"`
	}
	if err := w4ReadJSONBody(r, 16*1024, &body); err != nil {
		writeWorkerBodyErr(w, err)
		return
	}
	if body.DispatchID != "" && body.DispatchID != dispatchID {
		writeErr(w, http.StatusForbidden, "令牌与任务不匹配")
		return
	}
	if _, err := a.db.ExecContext(r.Context(), `UPDATE wy_dispatches SET last_heartbeat_at=? WHERE id=? AND status IN ('starting','running')`, nowISO(), dispatchID); err != nil {
		writeErr(w, http.StatusInternalServerError, "更新心跳失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *App) handleWorkerProgress(w http.ResponseWriter, r *http.Request) {
	dispatchID, ok := a.requireWorker(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	var body struct {
		Phase string `json:"phase"`
		Note  string `json:"note"`
	}
	if err := w4ReadJSONBody(r, 64*1024, &body); err != nil {
		writeWorkerBodyErr(w, err)
		return
	}
	phase := strings.TrimSpace(body.Phase)
	note := w4TruncateRunes(strings.TrimSpace(body.Note), 500)
	if phase == "" && note == "" {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	line := w4FormatProgressLine(nowISO(), phase, note)
	res, err := a.db.ExecContext(ctx,
		`UPDATE wy_dispatches SET log = substr(COALESCE(log,'') || ?, -262144), log_bytes = COALESCE(log_bytes,0) + ? WHERE id=? AND status IN ('starting','running')`,
		line, len(line), dispatchID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "记录进度失败")
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		writeErr(w, http.StatusConflict, "dispatch 已终态")
		return
	}
	runID, botID, chatID := "", "", ""
	if d, derr := a.dispatchInfo(ctx, a.db, dispatchID); derr == nil {
		runID, botID, chatID = d.RunID, d.BotID, d.ChatID
	}
	a.event("dispatch.updated", botID, chatID, runID, "", map[string]any{
		"dispatchId": dispatchID, "phase": phase, "note": note,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func w4FormatProgressLine(ts, phase, note string) string {
	parts := []string{"[" + ts + "]"}
	if phase != "" {
		parts = append(parts, "phase="+phase)
	}
	if note != "" {
		parts = append(parts, note)
	}
	return "\n" + strings.Join(parts, " ") + "\n"
}

// ---- worker report ----

type workerReport struct {
	ReportID      string          `json:"reportId"`
	Outcome       string          `json:"outcome"`
	Summary       string          `json:"summary"`
	Error         json.RawMessage `json:"error"`
	FilesModified []string        `json:"filesModified"`
	ExitCode      *int            `json:"exitCode"`
	Usage         json.RawMessage `json:"usage"`
}

// parseReportError accepts error as {code,message} or a plain string.
func parseReportError(raw json.RawMessage) (code, msg string) {
	s := strings.TrimSpace(string(raw))
	if s == "" || s == "null" {
		return "", ""
	}
	var obj struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(raw, &obj); err == nil {
		return strings.TrimSpace(obj.Code), strings.TrimSpace(obj.Message)
	}
	var str string
	if err := json.Unmarshal(raw, &str); err == nil {
		return "", strings.TrimSpace(str)
	}
	return "", ""
}

// reportHasID reports whether a stored report_json already carries reportID.
func reportHasID(reportJSON, reportID string) bool {
	if reportID == "" || strings.TrimSpace(reportJSON) == "" {
		return false
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(reportJSON), &m); err != nil {
		return false
	}
	s, _ := m["reportId"].(string)
	return s == reportID
}

// reportRetryable reports whether a failed report's error code may be retried.
func reportRetryable(code string) bool {
	switch strings.ToLower(strings.TrimSpace(code)) {
	case "permanent", "delete_failed", "auth":
		return false
	}
	return true
}

func (a *App) handleWorkerReport(w http.ResponseWriter, r *http.Request) {
	dispatchID, ok := a.requireWorker(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	raw, err := w4ReadBodyLimited(r, 256*1024)
	if err != nil {
		if w4IsBodyTooLarge(err) {
			writeErr(w, http.StatusRequestEntityTooLarge, "请求体过大")
			return
		}
		writeErr(w, http.StatusBadRequest, "读取请求体失败")
		return
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		writeErr(w, http.StatusBadRequest, "请求体不能为空")
		return
	}
	var rep workerReport
	if err := w4JSONUnmarshal(raw, &rep); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	rep.Outcome = strings.ToLower(strings.TrimSpace(rep.Outcome))
	if rep.Outcome != "succeeded" && rep.Outcome != "failed" {
		writeErr(w, http.StatusBadRequest, "outcome 必须为 succeeded 或 failed")
		return
	}

	var (
		duplicate      bool
		conflict       bool
		notFound       bool
		dispatchStatus string
		dispatchErr    string
		taskStatus     string
		taskTitle      string
		runID          string
		taskID         string
		botID          string
		chatID         string
	)
	now := nowISO()
	errCode, errMsg := parseReportError(rep.Error)
	if rep.Outcome == "failed" && errMsg == "" {
		errMsg = "任务执行失败"
	}
	if rep.Outcome == "succeeded" {
		errCode, errMsg = "", ""
	}
	exitCode := 0
	if rep.ExitCode != nil {
		exitCode = *rep.ExitCode
	} else if rep.Outcome == "failed" {
		exitCode = 1
	}
	usageJSON := "{}"
	if u := strings.TrimSpace(string(rep.Usage)); u != "" && u != "null" {
		usageJSON = string(rep.Usage)
	}
	reportObj := map[string]any{
		"reportId":      rep.ReportID,
		"outcome":       rep.Outcome,
		"summary":       rep.Summary,
		"error":         rep.Error,
		"filesModified": rep.FilesModified,
		"exitCode":      exitCode,
		"usage":         json.RawMessage(usageJSON),
		"reportedAt":    now,
	}
	reportJSONBytes, _ := json.Marshal(reportObj)
	reportJSON := string(reportJSONBytes)

	txErr := a.tx(ctx, func(tx *sql.Tx) error {
		var curStatus, curRunID, curTaskID, curReport string
		err := w4QueryRow(ctx, tx, `SELECT status, COALESCE(run_id,''), COALESCE(task_id,''), COALESCE(report_json,'') FROM wy_dispatches WHERE id=?`, []any{dispatchID}, &curStatus, &curRunID, &curTaskID, &curReport)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				notFound = true
				return nil
			}
			return err
		}
		if reportHasID(curReport, rep.ReportID) {
			duplicate = true
			return nil
		}
		if curStatus != "starting" && curStatus != "running" {
			conflict = true
			return nil
		}
		runID, taskID = curRunID, curTaskID
		if d, derr := a.dispatchInfo(ctx, tx, dispatchID); derr == nil {
			botID, chatID = d.BotID, d.ChatID
		}
		if rep.Outcome == "succeeded" {
			dispatchStatus = "succeeded"
		} else {
			dispatchStatus = "failed"
		}
		dispatchErr = errMsg
		res, err := tx.ExecContext(ctx,
			`UPDATE wy_dispatches SET status=?, report_json=?, error_code=?, error_msg=?, exit_code=?, ended_at=?, usage_json=? WHERE id=? AND status IN ('starting','running')`,
			dispatchStatus, reportJSON, errCode, errMsg, exitCode, now, usageJSON, dispatchID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			conflict = true
			return nil
		}
		// Update the task.
		var attempt, maxAttempts int
		var curTaskStatus string
		terr := w4QueryRow(ctx, tx, `SELECT COALESCE(title,''), COALESCE(attempt,0), COALESCE(max_attempts,3), COALESCE(status,'') FROM wy_tasks WHERE id=?`,
			[]any{taskID}, &taskTitle, &attempt, &maxAttempts, &curTaskStatus)
		if terr != nil {
			if errors.Is(terr, sql.ErrNoRows) {
				taskStatus = curTaskStatus
				return nil
			}
			return terr
		}
		if maxAttempts <= 0 {
			maxAttempts = 3
		}
		if rep.Outcome == "succeeded" {
			taskStatus = "completed"
			_, err = tx.ExecContext(ctx,
				`UPDATE wy_tasks SET status='completed', result_summary=?, error_code='', error_msg='', retry_at='', updated_at=?, ended_at=? WHERE id=?`,
				w4TruncateRunes(rep.Summary, 16000), now, now, taskID)
			if err != nil {
				return err
			}
			return nil
		}
		if reportRetryable(errCode) && attempt < maxAttempts {
			taskStatus = "ready"
			retryAt := w4ISO(time.Now().Add(retryBackoff(attempt)))
			_, err = tx.ExecContext(ctx,
				`UPDATE wy_tasks SET status='ready', retry_at=?, error_code=?, error_msg=?, updated_at=? WHERE id=?`,
				retryAt, errCode, errMsg, now, taskID)
			if err != nil {
				return err
			}
			return nil
		}
		taskStatus = "failed"
		_, err = tx.ExecContext(ctx,
			`UPDATE wy_tasks SET status='failed', error_code=?, error_msg=?, retry_at='', updated_at=?, ended_at=? WHERE id=?`,
			errCode, errMsg, now, now, taskID)
		return err
	})
	if txErr != nil {
		writeErr(w, http.StatusInternalServerError, "处理任务汇报失败")
		return
	}
	switch {
	case notFound:
		writeErr(w, http.StatusNotFound, "dispatch 不存在")
		return
	case duplicate:
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "duplicate": true})
		return
	case conflict:
		writeErr(w, http.StatusConflict, "dispatch 已终态")
		return
	}

	a.event("task.updated", botID, chatID, runID, "", map[string]any{"taskId": taskID, "status": taskStatus, "dispatchId": dispatchID})
	a.event("dispatch.updated", botID, chatID, runID, "", map[string]any{"dispatchId": dispatchID, "status": dispatchStatus, "taskId": taskID})
	title := taskTitle
	if title == "" {
		title = taskID
	}
	meta := map[string]any{
		"action": "dispatch.report", "runId": runID, "taskId": taskID, "dispatchId": dispatchID,
		"outcome": rep.Outcome, "errorCode": errCode, "taskStatus": taskStatus,
	}
	if dispatchErr != "" {
		meta["errorMsg"] = w4TruncateRunes(dispatchErr, 200)
	}
	a.audit("bots-dispatch", fmt.Sprintf("worker 汇报任务「%s」：%s", truncateTitle(title, 60), rep.Outcome), "", "", meta)

	if runID != "" {
		_ = a.reconcileRun(ctx, runID)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ---- worker ask ----

func askOptionsJSON(kind string, options json.RawMessage) string {
	s := strings.TrimSpace(string(options))
	if s != "" && s != "null" && s != "[]" {
		var arr []any
		if err := json.Unmarshal(options, &arr); err == nil && len(arr) > 0 {
			b, err := json.Marshal(arr)
			if err == nil {
				return string(b)
			}
		}
	}
	if kind == "permission" {
		return `[{"value":"allow","label":"允许"},{"value":"deny","label":"拒绝"}]`
	}
	return "[]"
}

func (a *App) handleWorkerAsk(w http.ResponseWriter, r *http.Request) {
	dispatchID, ok := a.requireWorker(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	var body struct {
		DispatchID string          `json:"dispatchId"`
		Question   string          `json:"question"`
		Options    json.RawMessage `json:"options"`
		Kind       string          `json:"kind"`
		Risk       string          `json:"risk"`
		Argv       []string        `json:"argv"`
		Title      string          `json:"title"`
		WaitMs     int             `json:"waitMs"`
	}
	if err := w4ReadJSONBody(r, 128*1024, &body); err != nil {
		writeWorkerBodyErr(w, err)
		return
	}
	if body.DispatchID != "" && body.DispatchID != dispatchID {
		writeErr(w, http.StatusForbidden, "令牌与任务不匹配")
		return
	}
	question := strings.TrimSpace(body.Question)
	if question == "" {
		writeErr(w, http.StatusBadRequest, "question 不能为空")
		return
	}
	question = w4TruncateRunes(question, 8000)
	kind := strings.ToLower(strings.TrimSpace(body.Kind))
	if kind == "" {
		kind = "question"
	}
	switch kind {
	case "question", "permission", "gate", "error_escalation", "merge_conflict":
	default:
		writeErr(w, http.StatusBadRequest, "不支持的待办类型")
		return
	}
	risk := strings.ToLower(strings.TrimSpace(body.Risk))
	if risk == "" {
		risk = "low"
	}
	priority := "normal"
	if risk == "high" || risk == "urgent" {
		priority = "high"
	}
	title := strings.TrimSpace(body.Title)
	if title == "" {
		title = truncateTitle(question, 60)
	} else {
		title = truncateTitle(title, 120)
	}
	argvJSON := "[]"
	if len(body.Argv) > 0 {
		if b, err := json.Marshal(body.Argv); err == nil {
			argvJSON = string(b)
		}
	}
	now := time.Now()
	nowS := nowISO()
	dedupeKey := needDedupeKey(dispatchID, question)

	var (
		needID   string
		existing bool
		itemID   string
		di       dispatchCtxInfo
	)
	di, _ = a.dispatchInfo(ctx, a.db, dispatchID)
	err := a.tx(ctx, func(tx *sql.Tx) error {
		spec := needInsert{
			BotID:       di.BotID,
			ChatID:      di.ChatID,
			RunID:       di.RunID,
			TaskID:      di.TaskID,
			DispatchID:  dispatchID,
			Kind:        kind,
			Title:       title,
			Body:        question,
			OptionsJSON: askOptionsJSON(kind, body.Options),
			Priority:    priority,
			Risk:        risk,
			ArgvJSON:    argvJSON,
			DedupeKey:   dedupeKey,
			CreatedAt:   nowS,
			ExpiresAt:   w4ISO(now.Add(24 * time.Hour)),
		}
		id, ex, err := a.insertNeedTx(ctx, tx, spec)
		if err != nil {
			return err
		}
		needID = id
		existing = ex
		if ex {
			var iid string
			if err := w4QueryRow(ctx, tx, `SELECT COALESCE(item_id,'') FROM wy_needs WHERE id=?`, []any{needID}, &iid); err == nil {
				itemID = iid
			}
			return nil
		}
		// Optional item tracking for escalation needs.
		if kind == "error_escalation" || kind == "plan_approval" {
			nm := spec.handlerMap()
			uid, err := a.createItemForNeed(ctx, tx, nm)
			if err != nil {
				return err
			}
			if uid != "" {
				if _, err := tx.ExecContext(ctx, `UPDATE wy_needs SET item_id=? WHERE id=?`, uid, needID); err != nil {
					return err
				}
				itemID = uid
			}
		}
		return nil
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "创建待办失败")
		return
	}
	if !existing {
		a.event("needs.updated", di.BotID, di.ChatID, di.RunID, itemID, map[string]any{"id": needID, "status": "pending", "kind": kind})
		a.enqueueNotify(ctx, "needs.created", priority, map[string]any{
			"botId": di.BotID, "chatId": di.ChatID, "runId": di.RunID, "taskId": di.TaskID,
			"dispatchId": dispatchID, "itemId": itemID, "needId": needID, "kind": kind,
			"title": title, "body": w4TruncateRunes(question, 500), "risk": risk, "dedupeKey": "need:" + needID,
		})
	}

	waitMs := body.WaitMs
	if waitMs <= 0 {
		writeJSON(w, http.StatusAccepted, map[string]any{"needId": needID})
		return
	}
	if waitMs > 30000 {
		waitMs = 30000
	}
	ch, unreg := registerNeedWaiter(needID)
	defer unreg()
	// If it was answered before we registered, return immediately.
	if rec, gerr := a.getNeedRec(ctx, needID); gerr == nil && rec.Status != "pending" {
		if rec.Status == "answered" || rec.Status == "denied" {
			writeJSON(w, http.StatusOK, map[string]any{"needId": needID, "answer": workerAskAnswer(rec)})
		} else {
			writeJSON(w, http.StatusOK, map[string]any{"needId": needID, "answer": map[string]any{"status": rec.Status}})
		}
		return
	}
	timer := time.NewTimer(time.Duration(waitMs) * time.Millisecond)
	defer timer.Stop()
	select {
	case <-ch:
		if rec, gerr := a.getNeedRec(ctx, needID); gerr == nil {
			if rec.Status == "answered" || rec.Status == "denied" {
				writeJSON(w, http.StatusOK, map[string]any{"needId": needID, "answer": workerAskAnswer(rec)})
			} else {
				writeJSON(w, http.StatusOK, map[string]any{"needId": needID, "answer": map[string]any{"status": rec.Status}})
			}
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"needId": needID, "answer": map[string]any{}})
	case <-timer.C:
		writeJSON(w, http.StatusAccepted, map[string]any{"needId": needID})
	case <-r.Context().Done():
		return
	}
}

func workerAskAnswer(rec needRec) map[string]any {
	ans := map[string]any{}
	if s := strings.TrimSpace(rec.AnswerJSON); s != "" {
		_ = json.Unmarshal([]byte(s), &ans)
	}
	if ans == nil {
		ans = map[string]any{}
	}
	ans["status"] = rec.Status
	return ans
}

// ---- worker task spec ----

func parseVerifyCmd(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || s == "null" || s == "{}" || s == "[]" {
		return ""
	}
	var str string
	if err := json.Unmarshal([]byte(s), &str); err == nil {
		return strings.TrimSpace(str)
	}
	var obj struct {
		Cmd  string   `json:"cmd"`
		Cmds []string `json:"cmds"`
	}
	if err := json.Unmarshal([]byte(s), &obj); err == nil {
		if strings.TrimSpace(obj.Cmd) != "" {
			return strings.TrimSpace(obj.Cmd)
		}
		if len(obj.Cmds) > 0 {
			return strings.Join(obj.Cmds, " && ")
		}
	}
	return s
}

func (a *App) handleWorkerTaskSpec(w http.ResponseWriter, r *http.Request) {
	dispatchID, ok := a.requireWorker(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	taskID := r.PathValue("taskId")
	di, err := a.dispatchInfo(ctx, a.db, dispatchID)
	if err != nil {
		writeErr(w, http.StatusUnauthorized, "worker 令牌无效")
		return
	}
	if di.TaskID != taskID {
		writeErr(w, http.StatusForbidden, "无权访问该任务")
		return
	}
	var title, spec, acceptance, verifyJSON, status string
	var attempt int
	if err := w4QueryRow(ctx, a.db,
		`SELECT COALESCE(title,''), COALESCE(spec,''), COALESCE(acceptance,''), COALESCE(verify_json,''), COALESCE(attempt,0), COALESCE(status,'') FROM wy_tasks WHERE id=?`,
		[]any{taskID}, &title, &spec, &acceptance, &verifyJSON, &attempt, &status); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			writeErr(w, http.StatusNotFound, "任务不存在")
			return
		}
		writeErr(w, http.StatusInternalServerError, "读取任务失败")
		return
	}
	var objective string
	_ = w4QueryRow(ctx, a.db, `SELECT COALESCE(objective,'') FROM wy_runs WHERE id=?`, []any{di.RunID}, &objective)
	wsPath, wsBranch := "", ""
	if di.WorkspaceID != "" {
		_ = w4QueryRow(ctx, a.db, `SELECT COALESCE(path,''), COALESCE(branch,'') FROM wy_workspaces WHERE id=?`, []any{di.WorkspaceID}, &wsPath, &wsBranch)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"task": map[string]any{
			"id":         taskID,
			"title":      title,
			"spec":       spec,
			"acceptance": acceptance,
			"verifyCmd":  parseVerifyCmd(verifyJSON),
			"attempt":    attempt,
			"status":     status,
		},
		"run":       map[string]any{"id": di.RunID, "objective": objective},
		"workspace": map[string]any{"path": wsPath, "branch": wsBranch},
	})
}

// workerTaskSpec is the typed variant used by tests and future callers.
type workerTaskSpec struct {
	Task struct {
		ID         string `json:"id"`
		Title      string `json:"title"`
		Spec       string `json:"spec"`
		Acceptance string `json:"acceptance"`
		VerifyCmd  string `json:"verifyCmd"`
		Attempt    int    `json:"attempt"`
		Status     string `json:"status"`
	} `json:"task"`
	Run struct {
		ID        string `json:"id"`
		Objective string `json:"objective"`
	} `json:"run"`
	Workspace struct {
		Path   string `json:"path"`
		Branch string `json:"branch"`
	} `json:"workspace"`
}
