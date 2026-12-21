package wenyubots

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

const w4NeedCols = `id,bot_id,chat_id,run_id,task_id,dispatch_id,item_id,kind,title,body,options_json,priority,risk,argv_json,rule_id,status,answer_json,dedupe_key,created_at,expires_at,resolved_at,resolved_by`

type needRec struct {
	ID, BotID, ChatID, RunID, TaskID, DispatchID, ItemID string
	Kind, Title, Body, OptionsJSON, Priority, Risk       string
	ArgvJSON, RuleID, Status, AnswerJSON, DedupeKey      string
	CreatedAt, ExpiresAt, ResolvedAt, ResolvedBy         string
}

func (n *needRec) scanDest() []any {
	return []any{
		&n.ID, &n.BotID, &n.ChatID, &n.RunID, &n.TaskID, &n.DispatchID, &n.ItemID,
		&n.Kind, &n.Title, &n.Body, &n.OptionsJSON, &n.Priority, &n.Risk,
		&n.ArgvJSON, &n.RuleID, &n.Status, &n.AnswerJSON, &n.DedupeKey,
		&n.CreatedAt, &n.ExpiresAt, &n.ResolvedAt, &n.ResolvedBy,
	}
}

func scanNeed(sc interface{ Scan(dest ...any) error }) (needRec, error) {
	var n needRec
	err := sc.Scan(n.scanDest()...)
	return n, err
}

// viewMap builds the NeedView JSON object exposed by the API.
func (n needRec) viewMap() map[string]any {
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
		"options":    parseOptions(n.OptionsJSON),
		"priority":   n.Priority,
		"risk":       n.Risk,
		"argv":       w4ParseJSONArray(n.ArgvJSON),
		"ruleId":     n.RuleID,
		"status":     n.Status,
		"createdAt":  n.CreatedAt,
		"expiresAt":  n.ExpiresAt,
		"resolvedAt": n.ResolvedAt,
	}
}

// handlerMap is the map passed to cross-worker helpers (W05 applyPermissionAnswer,
// W03/W05 createItemForNeed). It carries both camelCase and snake_case aliases so
// callers can read either convention.
func (n needRec) handlerMap() map[string]any {
	m := n.viewMap()
	m["argv"] = w4ParseJSONArray(n.ArgvJSON)
	m["argv_json"] = n.ArgvJSON
	m["ruleId"] = n.RuleID
	m["rule_id"] = n.RuleID
	m["dedupeKey"] = n.DedupeKey
	m["resolvedBy"] = n.ResolvedBy
	m["options_json"] = n.OptionsJSON
	m["bot_id"] = n.BotID
	m["chat_id"] = n.ChatID
	m["run_id"] = n.RunID
	m["task_id"] = n.TaskID
	m["dispatch_id"] = n.DispatchID
	m["item_id"] = n.ItemID
	return m
}

// ---- shared DB helpers (prefix w4 to avoid collisions within package) ----

type w4Querier interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

// w4QueryRow runs a query and scans a single row. Returns sql.ErrNoRows when empty.
func w4QueryRow(ctx context.Context, q w4Querier, query string, args []any, dest ...any) error {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return err
		}
		return sql.ErrNoRows
	}
	return rows.Scan(dest...)
}

func w4ISO(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

func w4TruncateRunes(s string, n int) string {
	if n <= 0 {
		return ""
	}
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	if n == 1 {
		return string(r[:1])
	}
	return string(r[:n-1]) + "…"
}

func w4CollapseSpaces(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func truncateTitle(s string, n int) string {
	s = w4CollapseSpaces(s)
	if n <= 0 {
		return ""
	}
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	if n == 1 {
		return string(r[:1])
	}
	return string(r[:n-1]) + "…"
}

func w4ParseJSONArray(raw string) []any {
	out := []any{}
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return out
	}
	_ = json.Unmarshal([]byte(raw), &out)
	if out == nil {
		out = []any{}
	}
	return out
}

// parseOptions parses options_json into a list of {value,label} maps.
// Plain string entries are normalized to {value:s,label:s}.
func parseOptions(raw string) []map[string]any {
	out := []map[string]any{}
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return out
	}
	var arr []any
	if err := json.Unmarshal([]byte(raw), &arr); err != nil {
		return out
	}
	for _, item := range arr {
		switch v := item.(type) {
		case map[string]any:
			out = append(out, v)
		case string:
			out = append(out, map[string]any{"value": v, "label": v})
		}
	}
	return out
}

// normalizeChoice maps UI/API choices and free text to a canonical decision:
// "allow", "deny", or the raw lowercased value.
func normalizeChoice(choice, text string) string {
	c := strings.ToLower(strings.TrimSpace(choice))
	if c != "" {
		switch c {
		case "deny", "denied", "reject", "rejected", "no", "拒绝", "拒绝执行", "不同意":
			return "deny"
		case "allow", "allowed", "approve", "approved", "yes", "允许", "批准", "同意", "ok":
			return "allow"
		}
		return c
	}
	rawT := strings.TrimSpace(text)
	t := strings.ToLower(rawT)
	if t == "" {
		return ""
	}
	switch t {
	case "deny", "denied", "reject", "rejected", "no", "拒绝", "拒绝执行", "不同意":
		return "deny"
	case "allow", "allowed", "approve", "approved", "yes", "允许", "批准", "同意", "ok":
		return "allow"
	}
	if strings.HasPrefix(t, "deny") || strings.HasPrefix(rawT, "拒绝") {
		return "deny"
	}
	if strings.HasPrefix(t, "approve") || strings.HasPrefix(t, "allow") ||
		strings.HasPrefix(rawT, "批准") || strings.HasPrefix(rawT, "允许") {
		return "allow"
	}
	return t
}

// parseAnswerPayload parses a /needs/{id}/answer request body.
func parseAnswerPayload(body []byte) (map[string]any, error) {
	out := map[string]any{}
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return out, nil
	}
	var raw map[string]any
	if err := json.Unmarshal(trimmed, &raw); err != nil {
		return nil, errors.New("请求体不是有效的 JSON")
	}
	for k, v := range raw {
		out[k] = v
	}
	return out, nil
}

type needAnswerInput struct {
	Choice      string `json:"choice"`
	Text        string `json:"text"`
	Reason      string `json:"reason"`
	Remember    any    `json:"remember"`
	Edits       any    `json:"edits"`
	AlwaysAllow any    `json:"alwaysAllow"`
}

func buildAnswerMap(in needAnswerInput) map[string]any {
	m := map[string]any{}
	if in.Choice != "" {
		m["choice"] = in.Choice
	}
	if in.Text != "" {
		m["text"] = in.Text
	}
	if in.Reason != "" {
		m["reason"] = in.Reason
	}
	if in.Remember != nil {
		m["remember"] = in.Remember
	}
	if in.Edits != nil {
		m["edits"] = in.Edits
	}
	if in.AlwaysAllow != nil {
		m["alwaysAllow"] = in.AlwaysAllow
	}
	return m
}

// extractAnswerLabel picks the human-readable answer for chat messages / logs.
func extractAnswerLabel(options []map[string]any, choice, text string) string {
	if t := strings.TrimSpace(text); t != "" {
		return w4TruncateRunes(t, 2000)
	}
	c := strings.TrimSpace(choice)
	if c != "" {
		for _, o := range options {
			if v, _ := o["value"].(string); v == c {
				if l, _ := o["label"].(string); l != "" {
					return l
				}
			}
		}
		return c
	}
	return "已确认"
}

func needDedupeKey(dispatchID, question string) string {
	sum := sha256.Sum256([]byte(question))
	return dispatchID + ":" + hex.EncodeToString(sum[:])[:16]
}

// ---- waiter registry for /worker/ask long polling ----

var (
	needWaiterMu sync.Mutex
	needWaiters  = map[string]chan map[string]any{}
)

func registerNeedWaiter(needID string) (chan map[string]any, func()) {
	ch := make(chan map[string]any, 1)
	needWaiterMu.Lock()
	needWaiters[needID] = ch
	needWaiterMu.Unlock()
	return ch, func() {
		needWaiterMu.Lock()
		if cur, ok := needWaiters[needID]; ok && cur == ch {
			delete(needWaiters, needID)
		}
		needWaiterMu.Unlock()
	}
}

func signalNeedWaiter(needID string, answer map[string]any) {
	needWaiterMu.Lock()
	ch, ok := needWaiters[needID]
	if ok {
		delete(needWaiters, needID)
	}
	needWaiterMu.Unlock()
	if !ok {
		return
	}
	cp := map[string]any{}
	for k, v := range answer {
		cp[k] = v
	}
	select {
	case ch <- cp:
	default:
	}
}

// ---- background goroutines (expiry ticker + outbox pump) ----

type w4BgEntry struct {
	ctx    context.Context
	cancel context.CancelFunc
}

var (
	bgMu     sync.Mutex
	bgStarts = map[*App]w4BgEntry{}
)

// startBackground starts the needs expiry ticker and outbox pump for this App.
// It is idempotent: a second call with the same context is a no-op; a call
// with a new context cancels the previous goroutines first.
func (a *App) startBackground(ctx context.Context) {
	if ctx == nil {
		ctx = context.Background()
	}
	bgMu.Lock()
	if prev, ok := bgStarts[a]; ok && prev.ctx == ctx {
		bgMu.Unlock()
		return
	}
	child, cancel := context.WithCancel(ctx)
	if prev, ok := bgStarts[a]; ok {
		prev.cancel()
	}
	bgStarts[a] = w4BgEntry{ctx: ctx, cancel: cancel}
	bgMu.Unlock()
	go a.needsExpiryLoop(child)
	go a.outboxLoop(child)
}

func (a *App) needsExpiryLoop(ctx context.Context) {
	t := time.NewTicker(30 * time.Second)
	defer t.Stop()
	a.expireNeeds(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			a.expireNeeds(ctx)
		}
	}
}

// expireNeeds moves overdue pending needs to 'expired' and notifies.
func (a *App) expireNeeds(ctx context.Context) {
	if ctx.Err() != nil {
		return
	}
	now := nowISO()
	rows, err := a.db.QueryContext(ctx, `SELECT `+w4NeedCols+` FROM wy_needs WHERE status='pending' AND COALESCE(expires_at,'')<>'' AND expires_at < ?`, now)
	if err != nil {
		return
	}
	var list []needRec
	for rows.Next() {
		if rec, err := scanNeed(rows); err == nil {
			list = append(list, rec)
		}
	}
	_ = rows.Close()
	for _, rec := range list {
		if ctx.Err() != nil {
			return
		}
		changed := false
		itemResumed := false
		itemNewStatus := ""
		err := a.tx(ctx, func(tx *sql.Tx) error {
			res, err := tx.ExecContext(ctx, `UPDATE wy_needs SET status='expired', resolved_at=?, resolved_by='system' WHERE id=? AND status='pending'`, now, rec.ID)
			if err != nil {
				return err
			}
			if n, _ := res.RowsAffected(); n == 0 {
				return nil
			}
			changed = true
			if rec.ItemID != "" {
				ok, ns, err := a.resolveItemAfterNeedTx(ctx, tx, rec.ItemID, rec.ID, now)
				if err != nil {
					return err
				}
				itemResumed, itemNewStatus = ok, ns
			}
			return nil
		})
		if err != nil || !changed {
			continue
		}
		a.event("needs.updated", rec.BotID, rec.ChatID, rec.RunID, rec.ItemID, map[string]any{"id": rec.ID, "status": "expired"})
		if itemResumed {
			a.event("item.updated", rec.BotID, rec.ChatID, "", rec.ItemID, map[string]any{"uid": rec.ItemID, "status": itemNewStatus})
		}
		signalNeedWaiter(rec.ID, map[string]any{"status": "expired"})
		a.enqueueNotify(ctx, "needs.expired", "normal", map[string]any{
			"botId": rec.BotID, "chatId": rec.ChatID, "runId": rec.RunID, "itemId": rec.ItemID,
			"taskId": rec.TaskID, "dispatchId": rec.DispatchID, "needId": rec.ID, "kind": rec.Kind,
			"title": "待办已过期", "body": w4TruncateRunes(rec.Title, 200), "dedupeKey": "needs.expired:" + rec.ID,
		})
	}
}

// ---- need storage helpers ----

func (a *App) getNeedRec(ctx context.Context, id string) (needRec, error) {
	var rec needRec
	err := w4QueryRow(ctx, a.db, `SELECT `+w4NeedCols+` FROM wy_needs WHERE id=?`, []any{id}, rec.scanDest()...)
	return rec, err
}

type needInsert struct {
	BotID, ChatID, RunID, TaskID, DispatchID, ItemID string
	Kind, Title, Body, OptionsJSON                   string
	Priority, Risk, ArgvJSON, RuleID, DedupeKey      string
	CreatedAt, ExpiresAt                             string
}

func (n needInsert) handlerMap() map[string]any {
	if n.Kind == "" {
		n.Kind = "question"
	}
	if n.Priority == "" {
		n.Priority = "normal"
	}
	if n.Risk == "" {
		n.Risk = "low"
	}
	return map[string]any{
		"id": "", "title": n.Title, "question": n.Title, "body": n.Body,
		"kind": n.Kind, "priority": n.Priority, "risk": n.Risk,
		"options": parseOptions(n.OptionsJSON), "options_json": n.OptionsJSON,
		"argv": w4ParseJSONArray(n.ArgvJSON), "argv_json": n.ArgvJSON,
		"botId": n.BotID, "chatId": n.ChatID, "runId": n.RunID, "taskId": n.TaskID,
		"dispatchId": n.DispatchID, "itemId": n.ItemID, "ruleId": n.RuleID,
		"bot_id": n.BotID, "chat_id": n.ChatID, "run_id": n.RunID, "task_id": n.TaskID,
		"dispatch_id": n.DispatchID, "item_id": n.ItemID, "rule_id": n.RuleID,
	}
}

// insertNeedTx inserts a pending need. When dedupe_key collides with an existing
// pending need the INSERT OR IGNORE is a no-op and the existing id is returned
// with existing=true.
func (a *App) insertNeedTx(ctx context.Context, tx *sql.Tx, n needInsert) (id string, existing bool, err error) {
	if n.Kind == "" {
		n.Kind = "question"
	}
	if n.Priority == "" {
		n.Priority = "normal"
	}
	if n.Risk == "" {
		n.Risk = "low"
	}
	if n.OptionsJSON == "" {
		n.OptionsJSON = "[]"
	}
	if n.ArgvJSON == "" {
		n.ArgvJSON = "[]"
	}
	if n.CreatedAt == "" {
		n.CreatedAt = nowISO()
	}
	id = newID("need")
	var dk any
	if n.DedupeKey != "" {
		dk = n.DedupeKey
	}
	res, err := tx.ExecContext(ctx,
		`INSERT OR IGNORE INTO wy_needs(id,bot_id,chat_id,run_id,task_id,dispatch_id,item_id,kind,title,body,options_json,priority,risk,argv_json,rule_id,status,answer_json,dedupe_key,created_at,expires_at,resolved_at,resolved_by)
		 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending','',?,?,?, '', '')`,
		id, n.BotID, n.ChatID, n.RunID, n.TaskID, n.DispatchID, n.ItemID,
		n.Kind, n.Title, n.Body, n.OptionsJSON, n.Priority, n.Risk,
		n.ArgvJSON, n.RuleID, dk, n.CreatedAt, n.ExpiresAt)
	if err != nil {
		return "", false, err
	}
	if cnt, _ := res.RowsAffected(); cnt > 0 {
		return id, false, nil
	}
	if n.DedupeKey == "" {
		return "", false, errors.New("创建待办失败")
	}
	var ex string
	if err := w4QueryRow(ctx, tx, `SELECT id FROM wy_needs WHERE dedupe_key=? AND status='pending' LIMIT 1`, []any{n.DedupeKey}, &ex); err != nil {
		return "", false, err
	}
	return ex, true, nil
}

var (
	errNeedNotFound  = errors.New("待办不存在")
	errNeedConflict  = errors.New("该待办已处理或已过期")
	errNeedEmptyBody = errors.New("缺少回答内容")
)

type needAnswerResult struct {
	Need    needRec
	Applied bool
	Reason  string
	Rule    map[string]any
	Message int64 // seq of the chat message written, if any
}

// answerNeed resolves a pending need by kind, then runs post-commit side effects.
func (a *App) answerNeed(ctx context.Context, id string, in needAnswerInput) (*needAnswerResult, error) {
	rec, err := a.getNeedRec(ctx, id)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, errNeedNotFound
		}
		return nil, err
	}
	if rec.Status != "pending" {
		return nil, errNeedConflict
	}
	if strings.TrimSpace(in.Choice) == "" && strings.TrimSpace(in.Text) == "" {
		return nil, errNeedEmptyBody
	}
	norm := normalizeChoice(in.Choice, in.Text)
	newStatus := "answered"
	if norm == "deny" {
		newStatus = "denied"
	}
	ansMap := buildAnswerMap(in)
	if norm != "" {
		ansMap["decision"] = norm
	}
	switch rec.Kind {
	case "plan_approval":
		if norm == "allow" {
			ansMap["choice"] = "approve"
		} else if norm == "deny" {
			ansMap["choice"] = "reject"
		}
	case "permission":
		if norm == "allow" || norm == "deny" {
			ansMap["choice"] = norm
		}
	}
	ansJSON, _ := json.Marshal(ansMap)

	recordAnswer := rec.Kind == "question" || rec.Kind == "gate" || rec.Kind == "error_escalation" || rec.Kind == "merge_conflict"
	options := parseOptions(rec.OptionsJSON)
	label := extractAnswerLabel(options, in.Choice, in.Text)
	msgBody := "回答：" + label
	now := nowISO()
	var msgSeq int64
	msgID := ""
	itemResumed, itemNewStatus := false, ""

	err = a.tx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `UPDATE wy_needs SET status=?, answer_json=?, resolved_at=?, resolved_by='owner' WHERE id=? AND status='pending'`, newStatus, string(ansJSON), now, rec.ID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return errNeedConflict
		}
		if recordAnswer {
			if rec.ChatID != "" {
				msgID = newID("msg")
				preview := w4TruncateRunes(w4CollapseSpaces(msgBody), 120)
				if err := w4QueryRow(ctx, tx,
					`INSERT INTO wy_messages(id,chat_id,run_id,task_id,dispatch_id,role,kind,priority,body,payload_json,client_msg_id,created_at,deleted_at)
					 VALUES(?,?,?,?,?,'bot','text','normal',?,'{}','',?,'') RETURNING seq`,
					[]any{msgID, rec.ChatID, rec.RunID, rec.TaskID, rec.DispatchID, msgBody, now}, &msgSeq); err != nil {
					return err
				}
				if _, err := tx.ExecContext(ctx, `UPDATE wy_chats SET last_message_at=?, last_preview=?, last_role='bot', updated_at=? WHERE id=?`, now, preview, now, rec.ChatID); err != nil {
					return err
				}
			}
			if rec.DispatchID != "" {
				line := fmt.Sprintf("\n[%s] owner 回答：%s\n", now, label)
				if _, err := tx.ExecContext(ctx,
					`UPDATE wy_dispatches SET log = substr(COALESCE(log,'') || ?, -262144), log_bytes = log_bytes + ? WHERE id=?`,
					line, len(line), rec.DispatchID); err != nil {
					return err
				}
			}
		}
		if rec.ItemID != "" {
			ok, ns, err := a.resolveItemAfterNeedTx(ctx, tx, rec.ItemID, rec.ID, now)
			if err != nil {
				return err
			}
			itemResumed, itemNewStatus = ok, ns
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	result := &needAnswerResult{Need: rec, Message: msgSeq}
	result.Need.Status = newStatus
	result.Need.ResolvedAt = now
	result.Need.ResolvedBy = "owner"
	result.Need.AnswerJSON = string(ansJSON)

	// Post-commit dispatch to owning subsystems.
	switch rec.Kind {
	case "plan_approval":
		applied, herr := a.handlePlanApproval(ctx, rec.ID, ansMap)
		result.Applied = applied
		if herr != nil {
			result.Reason = herr.Error()
		}
	case "permission":
		applied, rule, perr := a.applyPermissionAnswer(ctx, rec.handlerMap(), ansMap)
		result.Applied = applied
		result.Rule = rule
		if perr != nil {
			result.Reason = perr.Error()
		}
	default:
		result.Applied = true
	}

	a.event("needs.updated", rec.BotID, rec.ChatID, rec.RunID, rec.ItemID, map[string]any{"id": rec.ID, "status": newStatus})
	if msgSeq > 0 {
		a.event("message.created", rec.BotID, rec.ChatID, rec.RunID, "", map[string]any{
			"messageId": msgID, "seq": msgSeq, "role": "bot", "preview": w4TruncateRunes(w4CollapseSpaces(msgBody), 120),
		})
	}
	if itemResumed {
		a.event("item.updated", rec.BotID, rec.ChatID, "", rec.ItemID, map[string]any{"uid": rec.ItemID, "status": itemNewStatus})
	}

	// Audit: never store free-text answer bodies.
	verb := "回答"
	switch {
	case newStatus == "denied":
		verb = "拒绝"
	case rec.Kind == "plan_approval" && norm == "allow":
		verb = "批准"
	case rec.Kind == "permission" && norm == "allow":
		verb = "允许"
	}
	alwaysAllow := in.Remember != nil || in.AlwaysAllow == true
	a.audit("bots-approve", fmt.Sprintf("%s待办「%s」", verb, truncateTitle(rec.Title, 60)), "", "", map[string]any{
		"action": "needs.answer", "needId": rec.ID, "kind": rec.Kind, "decision": norm,
		"alwaysAllow": alwaysAllow, "runId": rec.RunID, "taskId": rec.TaskID,
	})

	// Wake a waiting /worker/ask call if any.
	sig := map[string]any{}
	for k, v := range ansMap {
		sig[k] = v
	}
	sig["status"] = newStatus
	signalNeedWaiter(rec.ID, sig)

	if updated, gerr := a.getNeedRec(ctx, rec.ID); gerr == nil {
		result.Need = updated
	}
	return result, nil
}

// dismissNeed marks a pending need dismissed.
func (a *App) dismissNeed(ctx context.Context, id string) (needRec, error) {
	rec, err := a.getNeedRec(ctx, id)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return rec, errNeedNotFound
		}
		return rec, err
	}
	if rec.Status != "pending" {
		return rec, errNeedConflict
	}
	now := nowISO()
	itemResumed, itemNewStatus := false, ""
	err = a.tx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `UPDATE wy_needs SET status='dismissed', resolved_at=?, resolved_by='owner' WHERE id=? AND status='pending'`, now, rec.ID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return errNeedConflict
		}
		if rec.ItemID != "" {
			ok, ns, err := a.resolveItemAfterNeedTx(ctx, tx, rec.ItemID, rec.ID, now)
			if err != nil {
				return err
			}
			itemResumed, itemNewStatus = ok, ns
		}
		return nil
	})
	if err != nil {
		return rec, err
	}
	a.event("needs.updated", rec.BotID, rec.ChatID, rec.RunID, rec.ItemID, map[string]any{"id": rec.ID, "status": "dismissed"})
	if itemResumed {
		a.event("item.updated", rec.BotID, rec.ChatID, "", rec.ItemID, map[string]any{"uid": rec.ItemID, "status": itemNewStatus})
	}
	a.audit("bots-approve", fmt.Sprintf("忽略待办「%s」", truncateTitle(rec.Title, 60)), "", "", map[string]any{
		"action": "needs.dismiss", "needId": rec.ID, "kind": rec.Kind, "decision": "dismissed",
		"runId": rec.RunID, "taskId": rec.TaskID,
	})
	signalNeedWaiter(rec.ID, map[string]any{"status": "dismissed"})
	if updated, gerr := a.getNeedRec(ctx, rec.ID); gerr == nil {
		rec = updated
	} else {
		rec.Status = "dismissed"
		rec.ResolvedAt = now
		rec.ResolvedBy = "owner"
	}
	return rec, nil
}

// needField reads a string field from a need map using any of the given keys.
func needField(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if s, ok := v.(string); ok && s != "" {
				return s
			}
		}
	}
	return ""
}
