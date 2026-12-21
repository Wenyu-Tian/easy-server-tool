package wenyubots

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

// ItemView is the API representation of a wy_items row.
type ItemView struct {
	UID            string `json:"uid"`
	Number         int64  `json:"number"`
	OwnerBotID     string `json:"ownerBotId"`
	ChatID         string `json:"chatId"`
	Title          string `json:"title"`
	Description    string `json:"description"`
	DoneMeans      string `json:"doneMeans"`
	Status         string `json:"status"`
	ResumeStatus   string `json:"resumeStatus"`
	CloseNote      string `json:"closeNote"`
	Version        int    `json:"version"`
	LastActivityAt string `json:"lastActivityAt"`
	CreatedAt      string `json:"createdAt"`
	UpdatedAt      string `json:"updatedAt"`
	ClosedAt       string `json:"closedAt"`
}

const w4ItemCols = `uid,number,owner_bot_id,chat_id,title,description,done_means,status,resume_status,close_note,version,last_activity_at,created_at,updated_at,closed_at`

func scanItem(sc interface{ Scan(dest ...any) error }) (ItemView, error) {
	var it ItemView
	err := sc.Scan(&it.UID, &it.Number, &it.OwnerBotID, &it.ChatID, &it.Title, &it.Description, &it.DoneMeans,
		&it.Status, &it.ResumeStatus, &it.CloseNote, &it.Version, &it.LastActivityAt, &it.CreatedAt, &it.UpdatedAt, &it.ClosedAt)
	return it, err
}

func (a *App) getItem(ctx context.Context, q w4Querier, uid string) (ItemView, error) {
	var it ItemView
	err := w4QueryRow(ctx, q, `SELECT `+w4ItemCols+` FROM wy_items WHERE uid=?`, []any{uid},
		&it.UID, &it.Number, &it.OwnerBotID, &it.ChatID, &it.Title, &it.Description, &it.DoneMeans,
		&it.Status, &it.ResumeStatus, &it.CloseNote, &it.Version, &it.LastActivityAt, &it.CreatedAt, &it.UpdatedAt, &it.ClosedAt)
	return it, err
}

func w4ActorJSON(kind string) string {
	return `{"kind":"` + kind + `"}`
}

// itemNumberTx atomically allocates the next item number.
func itemNumberTx(ctx context.Context, tx *sql.Tx) (int64, error) {
	var n int64
	err := w4QueryRow(ctx, tx,
		`INSERT INTO wy_counters(name,value) VALUES('item.number',1) ON CONFLICT(name) DO UPDATE SET value=value+1 RETURNING value`,
		nil, &n)
	return n, err
}

// insertItemEventTx appends a wy_item_events row and bumps the item's
// version / last_event_seq / last_activity_at / updated_at.
func (a *App) insertItemEventTx(ctx context.Context, tx *sql.Tx, uid, kind, actor string, data map[string]any, now string) (int64, error) {
	if actor == "" {
		actor = w4ActorJSON("owner")
	}
	if data == nil {
		data = map[string]any{}
	}
	dj, err := json.Marshal(data)
	if err != nil {
		dj = []byte("{}")
	}
	var seq int64
	if err := w4QueryRow(ctx, tx,
		`INSERT INTO wy_item_events(item_uid,kind,actor_json,data_json,created_at) VALUES(?,?,?,?,?) RETURNING seq`,
		[]any{uid, kind, actor, string(dj), now}, &seq); err != nil {
		return 0, err
	}
	if _, err := tx.ExecContext(ctx,
		`UPDATE wy_items SET version=version+1, last_event_seq=?, last_activity_at=?, updated_at=? WHERE uid=?`,
		seq, now, now, uid); err != nil {
		return 0, err
	}
	return seq, nil
}

type itemCreate struct {
	OwnerBotID  string
	ChatID      string
	Title       string
	Description string
	DoneMeans   string
	Status      string
	Resume      string
	Source      map[string]any
	Actor       string
	EventData   map[string]any
	LinkKind    string
	LinkRef     string
}

// createItemTx inserts an item, its link and its initial item event.
func (a *App) createItemTx(ctx context.Context, tx *sql.Tx, in itemCreate) (ItemView, error) {
	now := nowISO()
	num, err := itemNumberTx(ctx, tx)
	if err != nil {
		return ItemView{}, err
	}
	uid := newID("item")
	if in.Status == "" {
		in.Status = "planned"
	}
	if in.Resume == "" {
		in.Resume = "working"
	}
	src := "{}"
	if len(in.Source) > 0 {
		if b, err := json.Marshal(in.Source); err == nil {
			src = string(b)
		}
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO wy_items(uid,number,owner_bot_id,chat_id,source_json,title,description,done_means,status,resume_status,snoozed_until,close_note,version,last_event_seq,last_activity_at,created_at,updated_at,closed_at)
		 VALUES(?,?,?,?,?,?,?,?,?,?,'','',1,0,?,?,?,'')`,
		uid, num, in.OwnerBotID, in.ChatID, src, in.Title, in.Description, in.DoneMeans, in.Status, in.Resume, now, now, now); err != nil {
		return ItemView{}, err
	}
	actor := in.Actor
	if actor == "" {
		actor = w4ActorJSON("owner")
	}
	ed := in.EventData
	if ed == nil {
		ed = map[string]any{"title": in.Title}
	}
	if _, err := a.insertItemEventTx(ctx, tx, uid, "made", actor, ed, now); err != nil {
		return ItemView{}, err
	}
	if in.LinkKind != "" && in.LinkRef != "" {
		if _, err := tx.ExecContext(ctx,
			`INSERT OR IGNORE INTO wy_item_links(item_uid,kind,ref,added_at) VALUES(?,?,?,?)`,
			uid, in.LinkKind, in.LinkRef, now); err != nil {
			return ItemView{}, err
		}
	}
	return a.getItem(ctx, tx, uid)
}

// createItemForNeed creates a tracking item for plan_approval / error_escalation
// needs (status needs_you, linked to the dispatch). It runs inside the caller's
// transaction and returns "" when no item is created.
func (a *App) createItemForNeed(ctx context.Context, tx *sql.Tx, need map[string]any) (string, error) {
	kind := needField(need, "kind")
	if kind != "plan_approval" && kind != "error_escalation" {
		return "", nil
	}
	botID := needField(need, "botId", "bot_id")
	if botID == "" {
		return "", nil
	}
	title := strings.TrimSpace(needField(need, "title", "question"))
	if title == "" {
		title = "待处理事项"
	}
	body := needField(need, "body")
	dispatchID := needField(need, "dispatchId", "dispatch_id")
	needID := needField(need, "id", "needId")
	chatID := needField(need, "chatId", "chat_id")
	// Derive chat/bot defaults from the dispatch/run when missing.
	if dispatchID != "" && (chatID == "" || botID == "") {
		if d, err := a.dispatchInfo(ctx, tx, dispatchID); err == nil {
			if chatID == "" {
				chatID = d.ChatID
			}
			if botID == "" {
				botID = d.BotID
			}
		}
	}
	it, err := a.createItemTx(ctx, tx, itemCreate{
		OwnerBotID:  botID,
		ChatID:      chatID,
		Title:       w4TruncateRunes(w4CollapseSpaces(title), 200),
		Description: body,
		Status:      "needs_you",
		Resume:      "working",
		Source:      map[string]any{"needId": needID, "kind": kind},
		Actor:       w4ActorJSON("system"),
		EventData:   map[string]any{"needId": needID, "kind": kind},
		LinkKind:    "dispatch",
		LinkRef:     dispatchID,
	})
	if err != nil {
		return "", err
	}
	return it.UID, nil
}

// resolveItemAfterNeedTx restores an item from needs_you to its resume_status
// when no pending needs remain for it. Returns (changed, newStatus, error).
func (a *App) resolveItemAfterNeedTx(ctx context.Context, tx *sql.Tx, itemUID, needID, now string) (bool, string, error) {
	if itemUID == "" {
		return false, "", nil
	}
	var pending int
	if err := w4QueryRow(ctx, tx, `SELECT COUNT(*) FROM wy_needs WHERE item_id=? AND status='pending'`, []any{itemUID}, &pending); err != nil {
		return false, "", err
	}
	if pending > 0 {
		return false, "", nil
	}
	var status, resume string
	if err := w4QueryRow(ctx, tx, `SELECT COALESCE(status,''), COALESCE(resume_status,'') FROM wy_items WHERE uid=?`, []any{itemUID}, &status, &resume); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return false, "", nil
		}
		return false, "", err
	}
	if status != "needs_you" {
		return false, "", nil
	}
	to := resume
	if to == "" || to == "needs_you" || to == "done" || to == "canceled" {
		to = "working"
	}
	if _, err := tx.ExecContext(ctx, `UPDATE wy_items SET status=?, updated_at=?, last_activity_at=? WHERE uid=?`, to, now, now, itemUID); err != nil {
		return false, "", err
	}
	if _, err := a.insertItemEventTx(ctx, tx, itemUID, "status", w4ActorJSON("system"), map[string]any{"from": "needs_you", "to": to, "needId": needID}, now); err != nil {
		return false, "", err
	}
	return true, to, nil
}

// createGateNeedTx creates a pending gate need for an item in needs_you status
// and returns its id ("" if a pending gate already exists).
func (a *App) createGateNeedTx(ctx context.Context, tx *sql.Tx, it ItemView, now string) (string, bool, error) {
	dedupe := "item:" + it.UID + ":gate"
	opts := "[]"
	title := w4TruncateRunes(w4CollapseSpaces(it.Title), 120)
	if title == "" {
		title = "待处理事项"
	}
	body := it.Description
	if strings.TrimSpace(body) == "" {
		body = it.DoneMeans
	}
	spec := needInsert{
		BotID:       it.OwnerBotID,
		ChatID:      it.ChatID,
		ItemID:      it.UID,
		Kind:        "gate",
		Title:       title,
		Body:        body,
		OptionsJSON: opts,
		Priority:    "normal",
		Risk:        "low",
		DedupeKey:   dedupe,
		CreatedAt:   now,
		ExpiresAt:   w4ISO(time.Now().Add(24 * time.Hour)),
	}
	// Pull dispatch/run/task links so answering can reach a waiting worker.
	var dispID string
	if ref, err := func() (string, error) {
		var r string
		err := w4QueryRow(ctx, tx, `SELECT ref FROM wy_item_links WHERE item_uid=? AND kind='dispatch' ORDER BY added_at DESC LIMIT 1`, []any{it.UID}, &r)
		return r, err
	}(); err == nil && ref != "" {
		dispID = ref
		if d, derr := a.dispatchInfo(ctx, tx, dispID); derr == nil {
			spec.DispatchID = dispID
			spec.RunID = d.RunID
			spec.TaskID = d.TaskID
			if spec.ChatID == "" {
				spec.ChatID = d.ChatID
			}
			if spec.BotID == "" {
				spec.BotID = d.BotID
			}
		}
	}
	if spec.BotID == "" {
		// wy_needs.bot_id is not constrained by FK, but try a sensible default.
		var first string
		if err := w4QueryRow(ctx, tx, `SELECT id FROM wy_bots WHERE archived_at='' ORDER BY sort_order, created_at LIMIT 1`, nil, &first); err == nil {
			spec.BotID = first
		}
	}
	id, existing, err := a.insertNeedTx(ctx, tx, spec)
	if err != nil {
		return "", false, err
	}
	return id, !existing, nil
}
