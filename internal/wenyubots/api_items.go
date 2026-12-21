package wenyubots

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
)

var (
	errItemNotFound      = errors.New("事项不存在")
	errItemBadStatus     = errors.New("无效的事项状态")
	errItemBadTitle      = errors.New("标题不能为空")
	errItemBadTransition = errors.New("已关闭的事项不能设为待处理")
)

func w4ValidItemStatus(s string) bool {
	switch s {
	case "planned", "working", "waiting", "needs_you", "done", "canceled":
		return true
	}
	return false
}

func w4IsClosedItemStatus(s string) bool { return s == "done" || s == "canceled" }

// ItemEventView is the API representation of a wy_item_events row.
type ItemEventView struct {
	Seq       int64          `json:"seq"`
	UID       string         `json:"uid"`
	Kind      string         `json:"kind"`
	Actor     map[string]any `json:"actor"`
	Data      map[string]any `json:"data"`
	CreatedAt string         `json:"createdAt"`
}

func w4ParseEventView(seq int64, uid, kind, actorJSONStr, dataJSONStr, createdAt string) ItemEventView {
	ev := ItemEventView{Seq: seq, UID: uid, Kind: kind, CreatedAt: createdAt, Actor: map[string]any{}, Data: map[string]any{}}
	if s := strings.TrimSpace(actorJSONStr); s != "" && s != "{}" {
		_ = json.Unmarshal([]byte(s), &ev.Actor)
	}
	if s := strings.TrimSpace(dataJSONStr); s != "" && s != "{}" {
		_ = json.Unmarshal([]byte(s), &ev.Data)
	}
	if ev.Actor == nil {
		ev.Actor = map[string]any{}
	}
	if ev.Data == nil {
		ev.Data = map[string]any{}
	}
	return ev
}

func (a *App) registerItems(mux *http.ServeMux) {
	mux.HandleFunc("GET /items", a.handleListItems)
	mux.HandleFunc("POST /items", a.handleCreateItem)
	mux.HandleFunc("GET /items/{uid}", a.handleGetItem)
	mux.HandleFunc("PATCH /items/{uid}", a.handlePatchItem)
	mux.HandleFunc("POST /items/{uid}/comment", a.handleCommentItem)
	mux.HandleFunc("POST /items/{uid}/done", a.handleDoneItem)
	mux.HandleFunc("POST /items/{uid}/cancel", a.handleCancelItem)
}

func (a *App) handleListItems(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	q := r.URL.Query()
	botID := strings.TrimSpace(q.Get("botId"))
	status := strings.TrimSpace(q.Get("status"))
	sqlStr := `SELECT ` + w4ItemCols + ` FROM wy_items`
	where := []string{}
	args := []any{}
	if botID != "" {
		where = append(where, "owner_bot_id=?")
		args = append(args, botID)
	}
	if status != "" {
		if status == "open" {
			where = append(where, "status NOT IN ('done','canceled')")
		} else {
			if !w4ValidItemStatus(status) {
				writeErr(w, http.StatusBadRequest, "无效的事项状态")
				return
			}
			where = append(where, "status=?")
			args = append(args, status)
		}
	}
	if len(where) > 0 {
		sqlStr += " WHERE " + strings.Join(where, " AND ")
	}
	sqlStr += " ORDER BY last_activity_at DESC, created_at DESC LIMIT 500"
	rows, err := a.db.QueryContext(ctx, sqlStr, args...)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取事项列表失败")
		return
	}
	defer rows.Close()
	items := []ItemView{}
	for rows.Next() {
		it, err := scanItem(rows)
		if err != nil {
			continue
		}
		items = append(items, it)
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (a *App) handleCreateItem(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var body struct {
		Title       string `json:"title"`
		DoneMeans   string `json:"doneMeans"`
		BotID       string `json:"botId"`
		ChatID      string `json:"chatId"`
		Description string `json:"description"`
	}
	if err := decodeJSON(r, &body); err != nil {
		if w4IsBodyTooLarge(err) {
			writeErr(w, http.StatusRequestEntityTooLarge, "请求体过大")
			return
		}
		writeErr(w, http.StatusBadRequest, "请求体格式错误")
		return
	}
	title := strings.TrimSpace(body.Title)
	if title == "" {
		writeErr(w, http.StatusBadRequest, "标题不能为空")
		return
	}
	if len([]rune(title)) > 200 {
		writeErr(w, http.StatusBadRequest, "标题过长")
		return
	}
	botID := strings.TrimSpace(body.BotID)
	if botID == "" {
		if err := w4QueryRow(ctx, a.db, `SELECT id FROM wy_bots WHERE archived_at='' ORDER BY sort_order, created_at LIMIT 1`, nil, &botID); err != nil {
			writeErr(w, http.StatusBadRequest, "请先创建 Bot")
			return
		}
	} else {
		var exists string
		if err := w4QueryRow(ctx, a.db, `SELECT id FROM wy_bots WHERE id=?`, []any{botID}, &exists); err != nil {
			writeErr(w, http.StatusBadRequest, "Bot 不存在")
			return
		}
	}
	var created ItemView
	err := a.tx(ctx, func(tx *sql.Tx) error {
		it, err := a.createItemTx(ctx, tx, itemCreate{
			OwnerBotID:  botID,
			ChatID:      strings.TrimSpace(body.ChatID),
			Title:       title,
			Description: w4TruncateRunes(body.Description, 8000),
			DoneMeans:   w4TruncateRunes(body.DoneMeans, 2000),
			Status:      "planned",
			Resume:      "working",
			Source:      map[string]any{},
			Actor:       w4ActorJSON("owner"),
			EventData:   map[string]any{"title": title},
		})
		if err != nil {
			return err
		}
		created = it
		return nil
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "创建事项失败")
		return
	}
	a.event("item.updated", botID, created.ChatID, "", created.UID, map[string]any{"uid": created.UID, "status": created.Status})
	writeJSON(w, http.StatusCreated, map[string]any{"item": created})
}

func (a *App) handleGetItem(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	uid := r.PathValue("uid")
	it, err := a.getItem(ctx, a.db, uid)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			writeErr(w, http.StatusNotFound, "事项不存在")
			return
		}
		writeErr(w, http.StatusInternalServerError, "读取事项失败")
		return
	}
	rows, err := a.db.QueryContext(ctx, `SELECT seq,item_uid,kind,COALESCE(actor_json,'{}'),COALESCE(data_json,'{}'),created_at FROM wy_item_events WHERE item_uid=? ORDER BY seq ASC LIMIT 500`, uid)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取事项事件失败")
		return
	}
	defer rows.Close()
	events := []ItemEventView{}
	for rows.Next() {
		var seq int64
		var u, kind, actor, data, created string
		if err := rows.Scan(&seq, &u, &kind, &actor, &data, &created); err != nil {
			continue
		}
		events = append(events, w4ParseEventView(seq, u, kind, actor, data, created))
	}
	writeJSON(w, http.StatusOK, map[string]any{"item": it, "events": events})
}

type itemPatch struct {
	Status      *string
	Title       *string
	Description *string
	CloseNote   *string
}

type itemPatchResult struct {
	Item          ItemView
	Changed       bool
	StatusChanged bool
	From          string
	GateNeed      *needRec
	Dismissed     []string
}

func (a *App) applyItemPatch(ctx context.Context, uid string, p itemPatch) (*itemPatchResult, error) {
	if _, err := a.getItem(ctx, a.db, uid); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, errItemNotFound
		}
		return nil, err
	}
	res := &itemPatchResult{}
	now := nowISO()
	botID, chatID := "", ""
	err := a.tx(ctx, func(tx *sql.Tx) error {
		it, err := a.getItem(ctx, tx, uid)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return errItemNotFound
			}
			return err
		}
		botID, chatID = it.OwnerBotID, it.ChatID
		res.Item = it
		res.From = it.Status
		sets := []string{}
		args := []any{}
		statusChanged := false
		newStatus := it.Status
		if p.Status != nil {
			ns := strings.TrimSpace(*p.Status)
			if ns != it.Status {
				if !w4ValidItemStatus(ns) {
					return errItemBadStatus
				}
				newStatus = ns
				statusChanged = true
			}
		}
		closeNoteChanged := false
		if p.CloseNote != nil {
			cn := w4TruncateRunes(strings.TrimSpace(*p.CloseNote), 2000)
			if cn != it.CloseNote {
				sets = append(sets, "close_note=?")
				args = append(args, cn)
				closeNoteChanged = true
			}
		}
		if statusChanged {
			switch {
			case newStatus == "needs_you":
				if w4IsClosedItemStatus(it.Status) {
					return errItemBadTransition
				}
				resume := it.ResumeStatus
				if it.Status != "needs_you" {
					resume = it.Status
				}
				if resume == "" || resume == "needs_you" || w4IsClosedItemStatus(resume) {
					resume = "working"
				}
				sets = append(sets, "status=?", "resume_status=?")
				args = append(args, newStatus, resume)
			case w4IsClosedItemStatus(newStatus):
				closedAt := it.ClosedAt
				if closedAt == "" {
					closedAt = now
				}
				sets = append(sets, "status=?", "closed_at=?")
				args = append(args, newStatus, closedAt)
			default:
				if w4IsClosedItemStatus(it.Status) {
					sets = append(sets, "status=?", "closed_at=''")
					args = append(args, newStatus)
				} else {
					sets = append(sets, "status=?")
					args = append(args, newStatus)
				}
			}
		}
		if p.Title != nil {
			t := strings.TrimSpace(*p.Title)
			if t == "" {
				return errItemBadTitle
			}
			if len([]rune(t)) > 200 {
				return errors.New("标题过长")
			}
			if t != it.Title {
				sets = append(sets, "title=?")
				args = append(args, t)
			}
		}
		if p.Description != nil {
			d := w4TruncateRunes(*p.Description, 8000)
			if d != it.Description {
				sets = append(sets, "description=?")
				args = append(args, d)
			}
		}
		if len(sets) == 0 {
			return nil
		}
		sets = append(sets, "updated_at=?", "version=version+1")
		args = append(args, now)
		if statusChanged {
			sets = append(sets, "last_activity_at=?")
			args = append(args, now)
		}
		args = append(args, uid)
		if _, err := tx.ExecContext(ctx, `UPDATE wy_items SET `+strings.Join(sets, ", ")+` WHERE uid=?`, args...); err != nil {
			return err
		}
		res.Changed = true
		res.StatusChanged = statusChanged
		if statusChanged {
			evData := map[string]any{"from": it.Status, "to": newStatus}
			if closeNoteChanged {
				evData["closeNote"] = w4TruncateRunes(strings.TrimSpace(*p.CloseNote), 200)
			}
			if _, err := a.insertItemEventTx(ctx, tx, uid, "status", w4ActorJSON("owner"), evData, now); err != nil {
				return err
			}
		}
		updated, err := a.getItem(ctx, tx, uid)
		if err != nil {
			return err
		}
		res.Item = updated
		if statusChanged && newStatus == "needs_you" {
			needID, created, err := a.createGateNeedTx(ctx, tx, updated, now)
			if err != nil {
				return err
			}
			if needID != "" {
				if rec, gerr := a.getNeedRecQ(ctx, tx, needID); gerr == nil && created {
					r := rec
					res.GateNeed = &r
				}
			}
		}
		if statusChanged && it.Status == "needs_you" && newStatus != "needs_you" {
			rows, err := tx.QueryContext(ctx, `SELECT id FROM wy_needs WHERE item_id=? AND kind='gate' AND status='pending' AND COALESCE(dedupe_key,'')=?`, uid, "item:"+uid+":gate")
			if err != nil {
				return err
			}
			var ids []string
			for rows.Next() {
				var id string
				if err := rows.Scan(&id); err == nil {
					ids = append(ids, id)
				}
			}
			_ = rows.Close()
			for _, id := range ids {
				if _, err := tx.ExecContext(ctx, `UPDATE wy_needs SET status='dismissed', resolved_at=?, resolved_by='owner' WHERE id=? AND status='pending'`, now, id); err != nil {
					return err
				}
				res.Dismissed = append(res.Dismissed, id)
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if res.Changed {
		a.event("item.updated", botID, chatID, "", uid, map[string]any{"uid": uid, "status": res.Item.Status})
	}
	if res.GateNeed != nil {
		gn := *res.GateNeed
		a.event("needs.updated", gn.BotID, gn.ChatID, gn.RunID, uid, map[string]any{"id": gn.ID, "status": "pending", "kind": "gate"})
		a.enqueueNotify(ctx, "needs.created", "normal", map[string]any{
			"botId": gn.BotID, "chatId": gn.ChatID, "runId": gn.RunID, "taskId": gn.TaskID,
			"dispatchId": gn.DispatchID, "itemId": uid, "needId": gn.ID, "kind": "gate",
			"title": gn.Title, "body": w4TruncateRunes(gn.Body, 500), "risk": gn.Risk, "dedupeKey": "need:" + gn.ID,
		})
	}
	for _, id := range res.Dismissed {
		a.event("needs.updated", botID, chatID, "", uid, map[string]any{"id": id, "status": "dismissed"})
		signalNeedWaiter(id, map[string]any{"status": "dismissed"})
	}
	return res, nil
}

func (a *App) writeItemError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errItemNotFound):
		writeErr(w, http.StatusNotFound, "事项不存在")
	case errors.Is(err, errItemBadStatus):
		writeErr(w, http.StatusBadRequest, "无效的事项状态")
	case errors.Is(err, errItemBadTitle):
		writeErr(w, http.StatusBadRequest, "标题不能为空")
	case errors.Is(err, errItemBadTransition):
		writeErr(w, http.StatusConflict, "已关闭的事项不能设为待处理")
	default:
		if err != nil && err.Error() == "标题过长" {
			writeErr(w, http.StatusBadRequest, "标题过长")
			return
		}
		writeErr(w, http.StatusInternalServerError, "更新事项失败")
	}
}

func (a *App) handlePatchItem(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Status      *string `json:"status"`
		Title       *string `json:"title"`
		Description *string `json:"description"`
		CloseNote   *string `json:"closeNote"`
	}
	if err := decodeJSON(r, &body); err != nil {
		if w4IsBodyTooLarge(err) {
			writeErr(w, http.StatusRequestEntityTooLarge, "请求体过大")
			return
		}
		writeErr(w, http.StatusBadRequest, "请求体格式错误")
		return
	}
	if body.Status == nil && body.Title == nil && body.Description == nil && body.CloseNote == nil {
		writeErr(w, http.StatusBadRequest, "没有可更新的字段")
		return
	}
	res, err := a.applyItemPatch(r.Context(), r.PathValue("uid"), itemPatch{
		Status:      body.Status,
		Title:       body.Title,
		Description: body.Description,
		CloseNote:   body.CloseNote,
	})
	if err != nil {
		a.writeItemError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"item": res.Item})
}

func (a *App) handleCommentItem(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	uid := r.PathValue("uid")
	var body struct {
		Text string `json:"text"`
	}
	if err := decodeJSON(r, &body); err != nil {
		if w4IsBodyTooLarge(err) {
			writeErr(w, http.StatusRequestEntityTooLarge, "请求体过大")
			return
		}
		writeErr(w, http.StatusBadRequest, "请求体格式错误")
		return
	}
	text := strings.TrimSpace(body.Text)
	if text == "" {
		writeErr(w, http.StatusBadRequest, "评论内容不能为空")
		return
	}
	text = w4TruncateRunes(text, 8000)
	now := nowISO()
	var ev ItemEventView
	botID, chatID := "", ""
	err := a.tx(ctx, func(tx *sql.Tx) error {
		it, err := a.getItem(ctx, tx, uid)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return errItemNotFound
			}
			return err
		}
		botID, chatID = it.OwnerBotID, it.ChatID
		seq, err := a.insertItemEventTx(ctx, tx, uid, "commented", w4ActorJSON("owner"), map[string]any{"text": text}, now)
		if err != nil {
			return err
		}
		var actor, data string
		if err := w4QueryRow(ctx, tx, `SELECT COALESCE(actor_json,'{}'), COALESCE(data_json,'{}') FROM wy_item_events WHERE seq=?`, []any{seq}, &actor, &data); err != nil {
			return err
		}
		ev = w4ParseEventView(seq, uid, "commented", actor, data, now)
		return nil
	})
	if err != nil {
		a.writeItemError(w, err)
		return
	}
	a.event("item.updated", botID, chatID, "", uid, map[string]any{"uid": uid, "event": "commented"})
	writeJSON(w, http.StatusCreated, map[string]any{"event": ev})
}

func (a *App) handleItemClose(w http.ResponseWriter, r *http.Request, status string) {
	var body struct {
		Note string `json:"note"`
	}
	if err := w4ReadJSONBody(r, 64*1024, &body); err != nil {
		writeWorkerBodyErr(w, err)
		return
	}
	p := itemPatch{Status: &status}
	if body.Note != "" {
		p.CloseNote = &body.Note
	}
	res, err := a.applyItemPatch(r.Context(), r.PathValue("uid"), p)
	if err != nil {
		a.writeItemError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"item": res.Item})
}

func (a *App) handleDoneItem(w http.ResponseWriter, r *http.Request) {
	a.handleItemClose(w, r, "done")
}

func (a *App) handleCancelItem(w http.ResponseWriter, r *http.Request) {
	a.handleItemClose(w, r, "canceled")
}

func (a *App) getNeedRecQ(ctx context.Context, q w4Querier, id string) (needRec, error) {
	var rec needRec
	err := w4QueryRow(ctx, q, `SELECT `+w4NeedCols+` FROM wy_needs WHERE id=?`, []any{id}, rec.scanDest()...)
	return rec, err
}
