package wenyubots

import (
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"unicode/utf8"
)

const (
	maxChatTitleRunes = 80
	defaultChatTitle  = "新聊天"
	homeChatTitle     = "主聊天"
	maxMessagesLimit  = 200
	defaultMsgLimit   = 50
)

func (a *App) registerChats(mux *http.ServeMux) {
	mux.HandleFunc("GET /bots/{id}/chats", a.handleListChats)
	mux.HandleFunc("POST /bots/{id}/chats", a.handleCreateChat)
	mux.HandleFunc("GET /chats/{id}", a.handleGetChat)
	mux.HandleFunc("PATCH /chats/{id}", a.handlePatchChat)
	mux.HandleFunc("DELETE /chats/{id}", a.handleDeleteChat)
	mux.HandleFunc("POST /chats/{id}/read", a.handleReadChat)
}

func (a *App) handleListChats(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	botID := r.PathValue("id")
	db := a.currentDB()
	bot, err := getBotRow(ctx, db, botID, false)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 Bot 失败："+err.Error())
		return
	}
	if bot == nil {
		writeErr(w, http.StatusNotFound, "Bot 不存在")
		return
	}
	chats, err := listChats(ctx, db, botID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取聊天列表失败："+err.Error())
		return
	}
	out := make([]ChatBrief, 0, len(chats))
	for _, c := range chats {
		out = append(out, buildChatBrief(ctx, db, c))
	}
	writeJSON(w, http.StatusOK, map[string]any{"chats": out})
}

func (a *App) handleCreateChat(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	botID := r.PathValue("id")
	db := a.currentDB()
	bot, err := getBotRow(ctx, db, botID, false)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 Bot 失败："+err.Error())
		return
	}
	if bot == nil {
		writeErr(w, http.StatusNotFound, "Bot 不存在")
		return
	}
	var body struct {
		Title string `json:"title"`
	}
	if r.Body != nil {
		if err := parseOptionalJSONBody(r, &body); err != nil {
			if errors.Is(err, errBodyTooLarge) {
				writeDecodeErr(w, err)
				return
			}
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
	}
	title := strings.TrimSpace(body.Title)
	if title == "" {
		title = defaultChatTitle
	}
	if utf8.RuneCountInString(title) > maxChatTitleRunes {
		writeErr(w, http.StatusBadRequest, "聊天标题不超过 80 个字符")
		return
	}
	now := nowISO()
	id := newID("chat")
	err = a.tx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx,
			`INSERT INTO wy_chats(id, bot_id, title, is_home, last_read_seq, last_message_at, last_preview, last_role, active_run_id, closed_at, archived_at, created_at, updated_at)
			 VALUES(?,?,?,0,0,'','','','','','',?,?)`,
			id, botID, title, now, now)
		return err
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "创建聊天失败："+err.Error())
		return
	}
	a.event("chat.updated", botID, id, "", "", map[string]any{"chatId": id, "botId": botID, "action": "created"})
	cur, err := getChatRow(ctx, db, id, true)
	if err != nil || cur == nil {
		writeErr(w, http.StatusInternalServerError, "读取聊天失败")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"chat": buildChatView(ctx, db, *cur)})
}

func (a *App) handleGetChat(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	db := a.currentDB()
	chat, err := getChatRow(ctx, db, id, false)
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
	botNode, err := a.buildBotNode(ctx, db, *bot)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 Bot 失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"chat": buildChatView(ctx, db, *chat),
		"bot":  botNode,
	})
}

func (a *App) handlePatchChat(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	db := a.currentDB()
	chat, err := getChatRow(ctx, db, id, false)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取聊天失败："+err.Error())
		return
	}
	if chat == nil {
		writeErr(w, http.StatusNotFound, "聊天不存在")
		return
	}
	var body struct {
		Title *string `json:"title"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	title := chat.Title
	if body.Title != nil {
		t := strings.TrimSpace(*body.Title)
		if t == "" || utf8.RuneCountInString(t) > maxChatTitleRunes {
			writeErr(w, http.StatusBadRequest, "聊天标题不能为空且不超过 80 个字符")
			return
		}
		title = t
	}
	now := nowISO()
	if _, err := db.ExecContext(ctx, `UPDATE wy_chats SET title=?, updated_at=? WHERE id=? AND archived_at=''`, title, now, id); err != nil {
		writeErr(w, http.StatusInternalServerError, "更新聊天失败："+err.Error())
		return
	}
	a.event("chat.updated", chat.BotID, id, "", "", map[string]any{"chatId": id, "botId": chat.BotID, "action": "updated"})
	cur, err := getChatRow(ctx, db, id, true)
	if err != nil || cur == nil {
		writeErr(w, http.StatusInternalServerError, "读取聊天失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"chat": buildChatView(ctx, db, *cur)})
}

func (a *App) handleDeleteChat(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	db := a.currentDB()
	chat, err := getChatRow(ctx, db, id, true)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取聊天失败："+err.Error())
		return
	}
	if chat == nil {
		writeErr(w, http.StatusNotFound, "聊天不存在")
		return
	}
	if chat.IsHome == 1 {
		writeErr(w, http.StatusConflict, "主聊天不能删除")
		return
	}
	if chat.ArchivedAt == "" {
		now := nowISO()
		if _, err := db.ExecContext(ctx, `UPDATE wy_chats SET archived_at=?, updated_at=? WHERE id=?`, now, now, id); err != nil {
			writeErr(w, http.StatusInternalServerError, "归档聊天失败："+err.Error())
			return
		}
		a.event("chat.updated", chat.BotID, id, "", "", map[string]any{"chatId": id, "botId": chat.BotID, "action": "archived"})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *App) handleReadChat(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	db := a.currentDB()
	chat, err := getChatRow(ctx, db, id, false)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取聊天失败："+err.Error())
		return
	}
	if chat == nil {
		writeErr(w, http.StatusNotFound, "聊天不存在")
		return
	}
	var body struct {
		Seq        int64 `json:"seq"`
		ThroughSeq int64 `json:"throughSeq"`
	}
	if r.Body != nil {
		if err := parseOptionalJSONBody(r, &body); err != nil {
			if errors.Is(err, errBodyTooLarge) {
				writeDecodeErr(w, err)
				return
			}
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
	}
	target := body.Seq
	if target <= 0 {
		target = body.ThroughSeq
	}
	if target <= 0 {
		maxSeq, err := messageMaxSeq(ctx, db, id)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "读取消息失败："+err.Error())
			return
		}
		target = maxSeq
	}
	if target <= chat.LastReadSeq {
		writeJSON(w, http.StatusOK, map[string]any{"chat": buildChatView(ctx, db, *chat)})
		return
	}
	now := nowISO()
	if _, err := db.ExecContext(ctx, `UPDATE wy_chats SET last_read_seq=?, updated_at=? WHERE id=? AND last_read_seq < ?`, target, now, id, target); err != nil {
		writeErr(w, http.StatusInternalServerError, "更新已读位置失败："+err.Error())
		return
	}
	a.event("chat.updated", chat.BotID, id, "", "", map[string]any{"chatId": id, "botId": chat.BotID, "lastReadSeq": target, "action": "read"})
	cur, err := getChatRow(ctx, db, id, true)
	if err != nil || cur == nil {
		writeErr(w, http.StatusInternalServerError, "读取聊天失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"chat": buildChatView(ctx, db, *cur)})
}
