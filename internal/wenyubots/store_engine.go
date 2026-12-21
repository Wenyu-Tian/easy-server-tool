package wenyubots

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

// wyQR is the minimal query surface shared by builtin.DBHandle and *sql.Tx.
// builtin.DBHandle (per contract §1) exposes ExecContext/QueryContext only, so
// single-row reads go through wyQueryRow (QueryContext + Scan).
type wyQR interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

// wyRowScanner is satisfied by *sql.Row and *sql.Rows.
type wyRowScanner interface {
	Scan(dest ...any) error
}

// wyQueryRow runs a single-row query through QueryContext and returns a scanner.
// Calling Scan on the returned scanner closes the rows; sql.ErrNoRows is returned
// when no row matched.
func wyQueryRow(ctx context.Context, q wyQR, query string, args ...any) wyRowScanner {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return wyRowErr{err: err}
	}
	if !rows.Next() {
		err := rows.Err()
		rows.Close()
		if err == nil {
			err = sql.ErrNoRows
		}
		return wyRowErr{err: err}
	}
	return &wyRowWrap{rows: rows}
}

// wyRowWrap closes the underlying rows as soon as Scan finishes so the single
// SQLite connection is released immediately.
type wyRowWrap struct{ rows *sql.Rows }

func (r *wyRowWrap) Scan(dest ...any) error {
	defer r.rows.Close()
	return r.rows.Scan(dest...)
}

// wyRowErr implements wyRowScanner for query failures (including sql.ErrNoRows).
type wyRowErr struct{ err error }

func (r wyRowErr) Scan(_ ...any) error { return r.err }

// wyDBRow runs a single-row query directly on builtin.DBHandle.
func wyDBRow(ctx context.Context, h builtin.DBHandle, query string, args ...any) wyRowScanner {
	return wyQueryRow(ctx, wyHandleQR{h: h}, query, args...)
}

// wyHandleQR adapts builtin.DBHandle to wyQR.
type wyHandleQR struct{ h builtin.DBHandle }

func (x wyHandleQR) ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error) {
	return x.h.ExecContext(ctx, query, args...)
}
func (x wyHandleQR) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	return x.h.QueryContext(ctx, query, args...)
}

// withTx runs fn inside a transaction via a.tx. All callers must serialise write
// transactions on the engine mutex.
func (e *Engine) withTx(ctx context.Context, fn func(q wyQR) error) error {
	return e.a.tx(ctx, func(tx *sql.Tx) error { return fn(tx) })
}

// --- wy_runs ---

const wyRunCols = `id, chat_id, bot_id, objective, status, plan_json, result_md, max_workers, budget_json, error, rev, created_at, started_at, ended_at`

func wyScanRun(sc interface{ Scan(...any) error }) (RunRow, error) {
	var r RunRow
	err := sc.Scan(&r.ID, &r.ChatID, &r.BotID, &r.Objective, &r.Status, &r.PlanJSON, &r.ResultMD,
		&r.MaxWorkers, &r.BudgetJSON, &r.Error, &r.Rev, &r.CreatedAt, &r.StartedAt, &r.EndedAt)
	return r, err
}

func wyQueryRuns(ctx context.Context, q wyQR, where string, args ...any) ([]RunRow, error) {
	rows, err := q.QueryContext(ctx, `SELECT `+wyRunCols+` FROM wy_runs `+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []RunRow{}
	for rows.Next() {
		r, err := wyScanRun(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func wyGetRun(ctx context.Context, q wyQR, id string) (*RunRow, error) {
	r, err := wyScanRun(wyQueryRow(ctx, q, `SELECT `+wyRunCols+` FROM wy_runs WHERE id=?`, id))
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	return &r, nil
}

func wyInsertRun(ctx context.Context, q wyQR, r RunRow) error {
	_, err := q.ExecContext(ctx, `INSERT INTO wy_runs(id, chat_id, bot_id, objective, status, plan_json, result_md, max_workers, budget_json, error, rev, created_at, started_at, ended_at)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		r.ID, r.ChatID, r.BotID, r.Objective, r.Status, r.PlanJSON, r.ResultMD, r.MaxWorkers, r.BudgetJSON, r.Error, r.Rev, r.CreatedAt, r.StartedAt, r.EndedAt)
	return err
}

// wyCASRun transitions a run status from any of `from` to `to`.
func wyCASRun(ctx context.Context, q wyQR, id, to string, from ...string) (bool, error) {
	if len(from) == 0 {
		return false, nil
	}
	ph := strings.TrimSuffix(strings.Repeat("?,", len(from)), ",")
	args := []any{to, id}
	for _, f := range from {
		args = append(args, f)
	}
	res, err := q.ExecContext(ctx, `UPDATE wy_runs SET status=?, rev=rev+1 WHERE id=? AND status IN (`+ph+`)`, args...)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// --- wy_tasks ---

const wyTaskCols = `id, run_id, parent_id, title, spec, role, deps_json, on_dep_fail, verify_json, acceptance, timeout_ms, status, cancel_requested, attempt, max_attempts, result_summary, error_code, error_msg, retry_at, updated_at, ended_at`

func wyScanTask(sc interface{ Scan(...any) error }) (TaskRow, error) {
	var t TaskRow
	err := sc.Scan(&t.ID, &t.RunID, &t.ParentID, &t.Title, &t.Spec, &t.Role, &t.DepsJSON, &t.OnDepFail,
		&t.VerifyJSON, &t.Acceptance, &t.TimeoutMs, &t.Status, &t.CancelRequested, &t.Attempt, &t.MaxAttempts,
		&t.ResultSummary, &t.ErrorCode, &t.ErrorMsg, &t.RetryAt, &t.UpdatedAt, &t.EndedAt)
	return t, err
}

func wyQueryTasks(ctx context.Context, q wyQR, where string, args ...any) ([]TaskRow, error) {
	if strings.TrimSpace(where) == "" {
		where = "ORDER BY rowid ASC"
	}
	rows, err := q.QueryContext(ctx, `SELECT `+wyTaskCols+` FROM wy_tasks `+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []TaskRow{}
	for rows.Next() {
		t, err := wyScanTask(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func wyGetTask(ctx context.Context, q wyQR, id string) (*TaskRow, error) {
	t, err := wyScanTask(wyQueryRow(ctx, q, `SELECT `+wyTaskCols+` FROM wy_tasks WHERE id=?`, id))
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	return &t, nil
}

func wyInsertTask(ctx context.Context, q wyQR, t TaskRow) error {
	_, err := q.ExecContext(ctx, `INSERT INTO wy_tasks(id, run_id, parent_id, title, spec, role, deps_json, on_dep_fail, verify_json, acceptance, timeout_ms, status, cancel_requested, attempt, max_attempts, result_summary, error_code, error_msg, retry_at, updated_at, ended_at)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		t.ID, t.RunID, t.ParentID, t.Title, t.Spec, t.Role, t.DepsJSON, t.OnDepFail, t.VerifyJSON, t.Acceptance, t.TimeoutMs,
		t.Status, t.CancelRequested, t.Attempt, t.MaxAttempts, t.ResultSummary, t.ErrorCode, t.ErrorMsg, t.RetryAt, t.UpdatedAt, t.EndedAt)
	return err
}

// wyCASTask transitions a task from any of `from` to `to`, updating attempt/error/summary fields.
func wyCASTask(ctx context.Context, q wyQR, t *TaskRow, to string, from ...string) (bool, error) {
	if len(from) == 0 {
		return false, nil
	}
	ph := strings.TrimSuffix(strings.Repeat("?,", len(from)), ",")
	args := []any{to, t.Attempt, t.MaxAttempts, t.ResultSummary, t.ErrorCode, t.ErrorMsg, t.RetryAt, t.UpdatedAt, t.EndedAt, t.CancelRequested, t.ID}
	for _, f := range from {
		args = append(args, f)
	}
	res, err := q.ExecContext(ctx, `UPDATE wy_tasks SET status=?, attempt=?, max_attempts=?, result_summary=?, error_code=?, error_msg=?, retry_at=?, updated_at=?, ended_at=?, cancel_requested=? WHERE id=? AND status IN (`+ph+`)`, args...)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// --- wy_dispatches ---

const wyDispatchCols = `id, run_id, task_id, attempt, retry_of, status, runtime, agent, model, workspace_id, spec, session_id, usage_json, log, worktree, handle, pid, keep_open, error_code, error_msg, exit_code, report_json, log_bytes, last_heartbeat_at, queued_at, started_at, ended_at, caps_json, token_hash, token_expires_at`

func wyScanDispatch(sc interface{ Scan(...any) error }) (DispatchRow, error) {
	var d DispatchRow
	err := sc.Scan(&d.ID, &d.RunID, &d.TaskID, &d.Attempt, &d.RetryOf, &d.Status, &d.Runtime, &d.Agent, &d.Model,
		&d.WorkspaceID, &d.Spec, &d.SessionID, &d.UsageJSON, &d.Log, &d.Worktree, &d.Handle, &d.PID, &d.KeepOpen,
		&d.ErrorCode, &d.ErrorMsg, &d.ExitCode, &d.ReportJSON, &d.LogBytes, &d.LastHeartbeatAt, &d.QueuedAt,
		&d.StartedAt, &d.EndedAt, &d.CapsJSON, &d.TokenHash, &d.TokenExpiresAt)
	return d, err
}

func wyQueryDispatches(ctx context.Context, q wyQR, where string, args ...any) ([]DispatchRow, error) {
	if strings.TrimSpace(where) == "" {
		where = "ORDER BY rowid ASC"
	}
	rows, err := q.QueryContext(ctx, `SELECT `+wyDispatchCols+` FROM wy_dispatches `+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DispatchRow{}
	for rows.Next() {
		d, err := wyScanDispatch(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func wyGetDispatch(ctx context.Context, q wyQR, id string) (*DispatchRow, error) {
	d, err := wyScanDispatch(wyQueryRow(ctx, q, `SELECT `+wyDispatchCols+` FROM wy_dispatches WHERE id=?`, id))
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	return &d, nil
}

func wyInsertDispatch(ctx context.Context, q wyQR, d DispatchRow) error {
	_, err := q.ExecContext(ctx, `INSERT INTO wy_dispatches(id, run_id, task_id, attempt, retry_of, status, runtime, agent, model, workspace_id, spec, session_id, usage_json, log, worktree, handle, pid, keep_open, error_code, error_msg, exit_code, report_json, log_bytes, last_heartbeat_at, queued_at, started_at, ended_at, caps_json, token_hash, token_expires_at)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		d.ID, d.RunID, d.TaskID, d.Attempt, d.RetryOf, d.Status, d.Runtime, d.Agent, d.Model, d.WorkspaceID, d.Spec,
		d.SessionID, d.UsageJSON, d.Log, d.Worktree, d.Handle, d.PID, d.KeepOpen, d.ErrorCode, d.ErrorMsg, d.ExitCode,
		d.ReportJSON, d.LogBytes, d.LastHeartbeatAt, d.QueuedAt, d.StartedAt, d.EndedAt, d.CapsJSON, d.TokenHash, d.TokenExpiresAt)
	return err
}

// wyCASDispatchTerminal moves a dispatch from starting/running to a terminal state.
func wyCASDispatchTerminal(ctx context.Context, q wyQR, d DispatchRow) (bool, error) {
	res, err := q.ExecContext(ctx, `UPDATE wy_dispatches SET status=?, error_code=?, error_msg=?, exit_code=?, usage_json=?, session_id=?, report_json=?, log=?, log_bytes=?, ended_at=? WHERE id=? AND status IN ('starting','running')`,
		d.Status, d.ErrorCode, d.ErrorMsg, d.ExitCode, d.UsageJSON, d.SessionID, d.ReportJSON, wyTailBytes(d.Log, wyDispatchLogMaxBytes), len(wyTailBytes(d.Log, wyDispatchLogMaxBytes)), d.EndedAt, d.ID)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// --- wy_needs ---

const wyNeedCols = `id, bot_id, chat_id, run_id, task_id, dispatch_id, item_id, kind, title, body, options_json, priority, risk, argv_json, rule_id, status, answer_json, dedupe_key, created_at, expires_at, resolved_at, resolved_by`

func wyScanNeed(sc interface{ Scan(...any) error }) (NeedRow, error) {
	var n NeedRow
	err := sc.Scan(&n.ID, &n.BotID, &n.ChatID, &n.RunID, &n.TaskID, &n.DispatchID, &n.ItemID, &n.Kind, &n.Title, &n.Body,
		&n.OptionsJSON, &n.Priority, &n.Risk, &n.ArgvJSON, &n.RuleID, &n.Status, &n.AnswerJSON, &n.DedupeKey,
		&n.CreatedAt, &n.ExpiresAt, &n.ResolvedAt, &n.ResolvedBy)
	return n, err
}

func wyQueryNeeds(ctx context.Context, q wyQR, where string, args ...any) ([]NeedRow, error) {
	if strings.TrimSpace(where) == "" {
		where = "ORDER BY rowid ASC"
	}
	rows, err := q.QueryContext(ctx, `SELECT `+wyNeedCols+` FROM wy_needs `+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []NeedRow{}
	for rows.Next() {
		n, err := wyScanNeed(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

func wyGetNeed(ctx context.Context, q wyQR, id string) (*NeedRow, error) {
	n, err := wyScanNeed(wyQueryRow(ctx, q, `SELECT `+wyNeedCols+` FROM wy_needs WHERE id=?`, id))
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	return &n, nil
}

func wyInsertNeed(ctx context.Context, q wyQR, n NeedRow) error {
	_, err := q.ExecContext(ctx, `INSERT INTO wy_needs(id, bot_id, chat_id, run_id, task_id, dispatch_id, item_id, kind, title, body, options_json, priority, risk, argv_json, rule_id, status, answer_json, dedupe_key, created_at, expires_at, resolved_at, resolved_by)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		n.ID, n.BotID, n.ChatID, n.RunID, n.TaskID, n.DispatchID, n.ItemID, n.Kind, n.Title, n.Body, n.OptionsJSON,
		n.Priority, n.Risk, n.ArgvJSON, n.RuleID, n.Status, n.AnswerJSON, n.DedupeKey, n.CreatedAt, n.ExpiresAt, n.ResolvedAt, n.ResolvedBy)
	return err
}

// --- bot / workspace helpers used at dispatch time ---

// engineBot is the subset of wy_bots needed to launch a worker.
type engineBot struct {
	ID     string
	Name   string
	Agent  string
	Model  string
	Paused int
	SoulMD string
}

func wyGetBot(ctx context.Context, q wyQR, id string) (*engineBot, error) {
	var b engineBot
	err := wyQueryRow(ctx, q, `SELECT id, name, agent, model, paused, soul_md FROM wy_bots WHERE id=?`, id).
		Scan(&b.ID, &b.Name, &b.Agent, &b.Model, &b.Paused, &b.SoulMD)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	return &b, nil
}

// engineWorkspace is the subset of wy_workspaces needed to launch a worker.
type engineWorkspace struct {
	ID      string
	Path    string
	Branch  string
	Project string
}

// wyFirstBotWorkspace returns the first bound active workspace of the bot that
// has a non-empty path, preferring one that exists on disk.
func wyFirstBotWorkspace(ctx context.Context, q wyQR, botID string) (*engineWorkspace, error) {
	rows, err := q.QueryContext(ctx, `SELECT w.id, w.path, w.branch, COALESCE(p.name,'')
		FROM wy_bot_workspaces bw
		JOIN wy_workspaces w ON w.id = bw.workspace_id
		LEFT JOIN wy_projects p ON p.id = w.project_id
		WHERE bw.bot_id = ? AND w.lifecycle = 'active' AND w.deleted_at = ''
		  AND w.path <> '' AND w.host_id = ''
		ORDER BY bw.assigned_at ASC, w.created_at ASC`, botID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var fallback *engineWorkspace
	for rows.Next() {
		var w engineWorkspace
		if err := rows.Scan(&w.ID, &w.Path, &w.Branch, &w.Project); err != nil {
			return nil, err
		}
		cp := w
		if fallback == nil {
			fallback = &cp
		}
		if wyDirExists(w.Path) {
			return &cp, nil
		}
	}
	return fallback, rows.Err()
}

// --- events / audit / message helpers ---

// wyBotMessage inserts a bot-role message into a chat and emits message.created.
// The body is redacted through a.redactText (W05).
func (a *App) wyBotMessage(ctx context.Context, chatID, runID, taskID, dispatchID, kind, priority, body string, payload map[string]any) (MessageRow, error) {
	now := nowISO()
	body = a.redactText(body)
	var payloadJSON string
	if len(payload) > 0 {
		if b, err := json.Marshal(payload); err == nil {
			payloadJSON = string(b)
		}
	}
	m := MessageRow{
		ID:          newID("msg"),
		ChatID:      chatID,
		RunID:       runID,
		TaskID:      taskID,
		DispatchID:  dispatchID,
		Role:        "bot",
		Kind:        kind,
		Priority:    priority,
		Body:        body,
		PayloadJSON: payloadJSON,
		CreatedAt:   now,
	}
	if m.Priority == "" {
		m.Priority = "normal"
	}
	if m.Kind == "" {
		m.Kind = "text"
	}
	err := a.tx(ctx, func(tx *sql.Tx) error {
		if err := wyQueryRow(ctx, tx, `INSERT INTO wy_messages(id, chat_id, run_id, task_id, dispatch_id, role, kind, priority, body, payload_json, client_msg_id, created_at, deleted_at)
			VALUES(?,?,?,?,?,?,?,?,?,?,'',?,'') RETURNING seq`,
			m.ID, m.ChatID, m.RunID, m.TaskID, m.DispatchID, m.Role, m.Kind, m.Priority, m.Body, m.PayloadJSON, m.CreatedAt).Scan(&m.Seq); err != nil {
			return err
		}
		preview := wyTruncate(strings.TrimSpace(m.Body), 120)
		_, err := tx.ExecContext(ctx, `UPDATE wy_chats SET last_message_at=?, last_preview=?, last_role=?, updated_at=? WHERE id=?`,
			m.CreatedAt, preview, m.Role, m.CreatedAt, m.ChatID)
		return err
	})
	if err != nil {
		return m, err
	}
	a.event("message.created", "", chatID, runID, "", map[string]any{
		"messageId": m.ID, "seq": m.Seq, "role": m.Role, "kind": m.Kind, "preview": wyTruncate(strings.TrimSpace(m.Body), 120),
	})
	return m, nil
}

// eventNoop guards optional App helpers (event/audit are nil-safe too, but be defensive).
func (a *App) wyEmitEvent(kind, botID, chatID, runID, itemID string, payload map[string]any) {
	if a != nil {
		a.event(kind, botID, chatID, runID, itemID, payload)
	}
}

func wyErr(format string, args ...any) error { return fmt.Errorf(format, args...) }
