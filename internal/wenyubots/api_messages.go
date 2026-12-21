package wenyubots

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	maxMessageRunes   = 32000
	maxClientMsgIDLen = 200
	maxMessagePreview = 120
)

func (a *App) registerMessages(mux *http.ServeMux) {
	mux.HandleFunc("GET /chats/{id}/messages", a.handleListMessages)
	mux.HandleFunc("POST /chats/{id}/messages", a.handleCreateMessage)
	mux.HandleFunc("GET /messages/{id}", a.handleGetMessage)
}

func (a *App) handleListMessages(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	chatID := r.PathValue("id")
	db := a.currentDB()
	chat, err := getChatRow(ctx, db, chatID, false)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取聊天失败："+err.Error())
		return
	}
	if chat == nil {
		writeErr(w, http.StatusNotFound, "聊天不存在")
		return
	}
	limit := defaultMsgLimit
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if n, perr := strconv.Atoi(raw); perr == nil && n > 0 {
			limit = n
		}
	}
	if limit > maxMessagesLimit {
		limit = maxMessagesLimit
	}
	if limit < 1 {
		limit = 1
	}
	var before int64
	if raw := strings.TrimSpace(r.URL.Query().Get("before")); raw != "" {
		if n, perr := strconv.ParseInt(raw, 10, 64); perr == nil && n > 0 {
			before = n
		}
	}
	query := `SELECT ` + messageCols + ` FROM wy_messages WHERE chat_id=? AND deleted_at=''`
	args := []any{chatID}
	if before > 0 {
		query += ` AND seq < ?`
		args = append(args, before)
	}
	query += ` ORDER BY seq DESC LIMIT ?`
	args = append(args, limit+1)

	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取消息失败："+err.Error())
		return
	}
	list := make([]MessageRow, 0, limit)
	for rows.Next() {
		m, serr := scanMessageRow(rows)
		if serr != nil {
			rows.Close()
			writeErr(w, http.StatusInternalServerError, "读取消息失败："+serr.Error())
			return
		}
		list = append(list, *m)
	}
	rerr := rows.Err()
	rows.Close()
	if rerr != nil {
		writeErr(w, http.StatusInternalServerError, "读取消息失败："+rerr.Error())
		return
	}
	hasMore := false
	if len(list) > limit {
		hasMore = true
		list = list[:limit]
	}
	// Reverse into ascending seq order.
	for i, j := 0, len(list)-1; i < j; i, j = i+1, j-1 {
		list[i], list[j] = list[j], list[i]
	}
	writeJSON(w, http.StatusOK, map[string]any{"messages": list, "hasMore": hasMore})
}

func (a *App) handleGetMessage(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	db := a.currentDB()
	msg, err := getMessageByID(ctx, db, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取消息失败："+err.Error())
		return
	}
	if msg == nil {
		writeErr(w, http.StatusNotFound, "消息不存在")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"message": msg})
}

// shouldAutoRun decides whether a user message should trigger a run.
func shouldAutoRun(bot *BotRow, mode string, autoRun *bool) bool {
	if bot == nil || bot.Paused != 0 || bot.ArchivedAt != "" {
		return false
	}
	if autoRun != nil && !*autoRun {
		return false
	}
	if strings.EqualFold(strings.TrimSpace(mode), "chat") {
		return false
	}
	return true
}

func (a *App) handleCreateMessage(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	chatID := r.PathValue("id")
	db := a.currentDB()

	var body struct {
		Text        string `json:"text"`
		ClientMsgID string `json:"clientMsgId"`
		Mode        string `json:"mode"`
		AutoRun     *bool  `json:"autoRun"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}

	text := body.Text
	if strings.TrimSpace(text) == "" {
		writeErr(w, http.StatusBadRequest, "消息内容不能为空")
		return
	}
	if utf8.RuneCountInString(text) > maxMessageRunes {
		writeErr(w, http.StatusBadRequest, "消息内容不能超过 32000 个字符")
		return
	}
	clientMsgID := strings.TrimSpace(body.ClientMsgID)
	if len(clientMsgID) > maxClientMsgIDLen {
		writeErr(w, http.StatusBadRequest, "clientMsgId 过长")
		return
	}

	chat, err := getChatRow(ctx, db, chatID, false)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取聊天失败："+err.Error())
		return
	}
	if chat == nil {
		writeErr(w, http.StatusNotFound, "聊天不存在")
		return
	}
	bot, err := getBotRow(ctx, db, chat.BotID, true)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 Bot 失败："+err.Error())
		return
	}
	if bot == nil {
		writeErr(w, http.StatusNotFound, "Bot 不存在")
		return
	}

	// Idempotency: an existing (chat_id, client_msg_id) returns the original
	// message with duplicate=true (HTTP 200).
	if clientMsgID != "" {
		if existing, qerr := getMessageByClientID(ctx, db, chatID, clientMsgID); qerr == nil && existing != nil {
			writeJSON(w, http.StatusOK, map[string]any{"message": existing, "duplicate": true})
			return
		}
	}

	// Redact before persisting (W05 provides redactText).
	redacted := a.redactText(text)
	now := nowISO()
	msg := MessageRow{
		ID:          newID("msg"),
		ChatID:      chatID,
		Role:        "user",
		Kind:        "text",
		Priority:    "normal",
		Body:        redacted,
		PayloadJSON: "{}",
		ClientMsgID: clientMsgID,
		CreatedAt:   now,
	}
	preview := wyClipRunes(strings.TrimSpace(redacted), maxMessagePreview)
	err = a.tx(ctx, func(tx *sql.Tx) error {
		seq, ierr := wyReturningInt64(ctx, tx,
			`INSERT INTO wy_messages(id, chat_id, run_id, task_id, dispatch_id, role, kind, priority, body, payload_json, client_msg_id, created_at, deleted_at)
			 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'') RETURNING seq`,
			msg.ID, msg.ChatID, "", "", "", msg.Role, msg.Kind, msg.Priority, msg.Body, msg.PayloadJSON, msg.ClientMsgID, msg.CreatedAt)
		if ierr != nil {
			return ierr
		}
		msg.Seq = seq
		_, uerr := tx.ExecContext(ctx,
			`UPDATE wy_chats SET last_message_at=?, last_preview=?, last_role=?, updated_at=? WHERE id=?`,
			msg.CreatedAt, preview, msg.Role, msg.CreatedAt, chatID)
		return uerr
	})
	if err != nil {
		if wyIsUniqueErr(err) && clientMsgID != "" {
			if existing, qerr := getMessageByClientID(ctx, db, chatID, clientMsgID); qerr == nil && existing != nil {
				writeJSON(w, http.StatusOK, map[string]any{"message": existing, "duplicate": true})
				return
			}
		}
		writeErr(w, http.StatusInternalServerError, "发送消息失败："+err.Error())
		return
	}

	a.event("message.created", bot.ID, chatID, "", "", map[string]any{
		"messageId": msg.ID,
		"seq":       msg.Seq,
		"role":      msg.Role,
		"kind":      msg.Kind,
		"preview":   preview,
	})

	resp := map[string]any{"message": msg}

	// Auto-run hook (W03 implements startRunForMessage). Skipped for chat-only
	// mode, autoRun=false, paused or archived bots.
	if shouldAutoRun(bot, body.Mode, body.AutoRun) {
		run, _, rerr := a.startRunForMessage(ctx, chatID, msg, strings.TrimSpace(body.Mode))
		if rerr == nil && run != nil {
			resp["run"] = run
		}
		// A nil run (engine not ready / paused race) simply returns the message.
	}

	writeJSON(w, http.StatusCreated, resp)
}

var (
	_ = context.Background
	_ = errors.New
)
