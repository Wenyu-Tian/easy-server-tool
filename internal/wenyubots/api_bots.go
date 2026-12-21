package wenyubots

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"unicode/utf8"
)

const (
	maxBotNameRunes   = 40
	maxBotMemoryBytes = 64 * 1024
	maxColorLen       = 32
)

var reWyColor = regexp.MustCompile(`^(#[0-9a-fA-F]{3,8}|rgba?\([0-9.,%\s]+\))$`)

func (a *App) registerBots(mux *http.ServeMux) {
	mux.HandleFunc("GET /bots", a.handleListBots)
	mux.HandleFunc("POST /bots", a.handleCreateBot)
	mux.HandleFunc("GET /bots/{id}", a.handleGetBot)
	mux.HandleFunc("PATCH /bots/{id}", a.handlePatchBot)
	mux.HandleFunc("DELETE /bots/{id}", a.handleDeleteBot)
	mux.HandleFunc("POST /bots/{id}/pause", a.handlePauseBot)
	mux.HandleFunc("POST /bots/{id}/resume", a.handleResumeBot)
	mux.HandleFunc("POST /bots/{id}/workspaces", a.handleBindWorkspace)
	mux.HandleFunc("DELETE /bots/{id}/workspaces/{workspaceId}", a.handleUnbindWorkspace)
}

func validBotAgent(agent string) bool {
	switch agent {
	case "claude", "codex", "shell":
		return true
	}
	return false
}

func validWyColor(c string) bool {
	if c == "" || len(c) > maxColorLen {
		return false
	}
	return reWyColor.MatchString(c)
}

func (a *App) handleListBots(w http.ResponseWriter, r *http.Request) {
	nodes, err := a.buildBotNodes(r.Context(), a.currentDB())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 Bot 列表失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"bots": nodes})
}

func (a *App) botResponseNode(ctx context.Context, botID string) (BotNode, error) {
	db := a.currentDB()
	b, err := getBotRow(ctx, db, botID, false)
	if err != nil {
		return BotNode{}, err
	}
	if b == nil {
		return BotNode{}, sql.ErrNoRows
	}
	return a.buildBotNode(ctx, db, *b)
}

func (a *App) handleCreateBot(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name            string `json:"name"`
		Agent           string `json:"agent"`
		Model           string `json:"model"`
		Avatar          string `json:"avatar"`
		Color           string `json:"color"`
		Specialty       string `json:"specialty"`
		ReasoningEffort string `json:"reasoningEffort"`
		SoulMD          string `json:"soulMd"`
		MemoryMD        string `json:"memoryMd"`
		SortOrder       int    `json:"sortOrder"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	ctx := r.Context()
	name := strings.TrimSpace(body.Name)
	if name == "" || utf8.RuneCountInString(name) > maxBotNameRunes {
		writeErr(w, http.StatusBadRequest, "名称不能为空且不超过 40 个字符")
		return
	}
	agent := strings.ToLower(strings.TrimSpace(body.Agent))
	if agent == "" {
		agent = "claude"
	}
	if !validBotAgent(agent) {
		writeErr(w, http.StatusBadRequest, "agent 仅支持 claude、codex 或 shell")
		return
	}
	avatar := strings.TrimSpace(body.Avatar)
	if avatar == "" {
		avatar = "mascot:A1"
	}
	color := strings.TrimSpace(body.Color)
	if color == "" {
		color = "#22d3ee"
	}
	if !validWyColor(color) {
		writeErr(w, http.StatusBadRequest, "颜色格式不合法（需为十六进制颜色）")
		return
	}
	if len(body.SoulMD) > maxBotMemoryBytes {
		writeErr(w, http.StatusBadRequest, "soulMd 不能超过 64KB")
		return
	}
	if len(body.MemoryMD) > maxBotMemoryBytes {
		writeErr(w, http.StatusBadRequest, "memoryMd 不能超过 64KB")
		return
	}
	db := a.currentDB()
	// Pre-check duplicate for a clean 409 message.
	if existing, err := wyScalarString(ctx, db, `SELECT id FROM wy_bots WHERE name=? AND archived_at=''`, []any{name}); err == nil && existing != "" {
		writeErr(w, http.StatusConflict, "已存在同名 Bot")
		return
	}
	now := nowISO()
	botID := newID("bot")
	chatID := newID("chat")
	err := a.tx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO wy_bots(id, name, agent, model, reasoning_effort, specialty, avatar, color, soul_md, memory_md, paused, archived_at, sort_order, rev, created_at, updated_at)
			 VALUES(?,?,?,?,?,?,?,?,?,?,0,'',?,1,?,?)`,
			botID, name, agent, strings.TrimSpace(body.Model), strings.TrimSpace(body.ReasoningEffort), strings.TrimSpace(body.Specialty),
			avatar, color, body.SoulMD, body.MemoryMD, body.SortOrder, now, now); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx,
			`INSERT INTO wy_chats(id, bot_id, title, is_home, last_read_seq, last_message_at, last_preview, last_role, active_run_id, closed_at, archived_at, created_at, updated_at)
			 VALUES(?,?,?,1,0,'','','','','','',?,?)`,
			chatID, botID, "主聊天", now, now)
		return err
	})
	if err != nil {
		if wyIsUniqueErr(err) {
			writeErr(w, http.StatusConflict, "已存在同名 Bot")
			return
		}
		writeErr(w, http.StatusInternalServerError, "创建 Bot 失败："+err.Error())
		return
	}
	a.event("bot.updated", botID, chatID, "", "", map[string]any{"botId": botID, "chatId": chatID, "action": "created"})
	a.audit("plugin", "Bots: 创建 Bot「"+name+"」", "", "", map[string]any{"plugin": PluginID, "action": "bot.create", "botId": botID})
	node, err := a.botResponseNode(ctx, botID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 Bot 失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"bot": node})
}

func (a *App) handleGetBot(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	node, err := a.botResponseNode(r.Context(), id)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			writeErr(w, http.StatusNotFound, "Bot 不存在")
			return
		}
		writeErr(w, http.StatusInternalServerError, "读取 Bot 失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"bot": node})
}

func (a *App) handlePatchBot(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ctx := r.Context()
	db := a.currentDB()
	cur, err := getBotRow(ctx, db, id, false)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 Bot 失败："+err.Error())
		return
	}
	if cur == nil {
		writeErr(w, http.StatusNotFound, "Bot 不存在")
		return
	}
	var body struct {
		Name            *string `json:"name"`
		Agent           *string `json:"agent"`
		Model           *string `json:"model"`
		ReasoningEffort *string `json:"reasoningEffort"`
		Specialty       *string `json:"specialty"`
		Avatar          *string `json:"avatar"`
		Color           *string `json:"color"`
		SoulMD          *string `json:"soulMd"`
		MemoryMD        *string `json:"memoryMd"`
		Paused          *bool   `json:"paused"`
		SortOrder       *int    `json:"sortOrder"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	name := cur.Name
	if body.Name != nil {
		n := strings.TrimSpace(*body.Name)
		if n == "" || utf8.RuneCountInString(n) > maxBotNameRunes {
			writeErr(w, http.StatusBadRequest, "名称不能为空且不超过 40 个字符")
			return
		}
		if n != cur.Name {
			if other, err := wyScalarString(ctx, db, `SELECT id FROM wy_bots WHERE name=? AND archived_at='' AND id<>?`, []any{n, id}); err == nil && other != "" {
				writeErr(w, http.StatusConflict, "已存在同名 Bot")
				return
			}
		}
		name = n
	}
	agent := cur.Agent
	if body.Agent != nil {
		ag := strings.ToLower(strings.TrimSpace(*body.Agent))
		if !validBotAgent(ag) {
			writeErr(w, http.StatusBadRequest, "agent 仅支持 claude、codex 或 shell")
			return
		}
		agent = ag
	}
	color := cur.Color
	if body.Color != nil {
		c := strings.TrimSpace(*body.Color)
		if !validWyColor(c) {
			writeErr(w, http.StatusBadRequest, "颜色格式不合法（需为十六进制颜色）")
			return
		}
		color = c
	}
	if body.SoulMD != nil && len(*body.SoulMD) > maxBotMemoryBytes {
		writeErr(w, http.StatusBadRequest, "soulMd 不能超过 64KB")
		return
	}
	if body.MemoryMD != nil && len(*body.MemoryMD) > maxBotMemoryBytes {
		writeErr(w, http.StatusBadRequest, "memoryMd 不能超过 64KB")
		return
	}
	model := cur.Model
	if body.Model != nil {
		model = strings.TrimSpace(*body.Model)
	}
	effort := cur.ReasoningEffort
	if body.ReasoningEffort != nil {
		effort = strings.TrimSpace(*body.ReasoningEffort)
	}
	specialty := cur.Specialty
	if body.Specialty != nil {
		specialty = strings.TrimSpace(*body.Specialty)
	}
	avatar := cur.Avatar
	if body.Avatar != nil {
		if av := strings.TrimSpace(*body.Avatar); av != "" {
			avatar = av
		}
	}
	soul := cur.SoulMD
	if body.SoulMD != nil {
		soul = *body.SoulMD
	}
	memory := cur.MemoryMD
	if body.MemoryMD != nil {
		memory = *body.MemoryMD
	}
	paused := cur.Paused
	if body.Paused != nil {
		if *body.Paused {
			paused = 1
		} else {
			paused = 0
		}
	}
	sortOrder := cur.SortOrder
	if body.SortOrder != nil {
		sortOrder = *body.SortOrder
	}
	now := nowISO()
	if _, err := db.ExecContext(ctx,
		`UPDATE wy_bots SET name=?, agent=?, model=?, reasoning_effort=?, specialty=?, avatar=?, color=?, soul_md=?, memory_md=?, paused=?, sort_order=?, rev=rev+1, updated_at=? WHERE id=? AND archived_at=''`,
		name, agent, model, effort, specialty, avatar, color, soul, memory, paused, sortOrder, now, id); err != nil {
		if wyIsUniqueErr(err) {
			writeErr(w, http.StatusConflict, "已存在同名 Bot")
			return
		}
		writeErr(w, http.StatusInternalServerError, "更新 Bot 失败："+err.Error())
		return
	}
	a.event("bot.updated", id, "", "", "", map[string]any{"botId": id, "action": "updated"})
	a.audit("plugin", "Bots: 更新 Bot「"+name+"」", "", "", map[string]any{"plugin": PluginID, "action": "bot.update", "botId": id})
	node, err := a.botResponseNode(ctx, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 Bot 失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"bot": node})
}

func (a *App) handleDeleteBot(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ctx := r.Context()
	db := a.currentDB()
	cur, err := getBotRow(ctx, db, id, true)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 Bot 失败："+err.Error())
		return
	}
	if cur == nil {
		writeErr(w, http.StatusNotFound, "Bot 不存在")
		return
	}
	if cur.ArchivedAt == "" {
		now := nowISO()
		if _, err := db.ExecContext(ctx, `UPDATE wy_bots SET archived_at=?, updated_at=?, rev=rev+1 WHERE id=?`, now, now, id); err != nil {
			writeErr(w, http.StatusInternalServerError, "归档 Bot 失败："+err.Error())
			return
		}
		a.event("bot.updated", id, "", "", "", map[string]any{"botId": id, "action": "archived"})
		a.audit("plugin", "Bots: 归档 Bot「"+cur.Name+"」", "", "", map[string]any{"plugin": PluginID, "action": "bot.archive", "botId": id})
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *App) setBotPaused(w http.ResponseWriter, r *http.Request, paused int) {
	id := r.PathValue("id")
	ctx := r.Context()
	db := a.currentDB()
	cur, err := getBotRow(ctx, db, id, false)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 Bot 失败："+err.Error())
		return
	}
	if cur == nil {
		writeErr(w, http.StatusNotFound, "Bot 不存在")
		return
	}
	now := nowISO()
	if _, err := db.ExecContext(ctx, `UPDATE wy_bots SET paused=?, updated_at=?, rev=rev+1 WHERE id=? AND archived_at=''`, paused, now, id); err != nil {
		writeErr(w, http.StatusInternalServerError, "更新 Bot 状态失败："+err.Error())
		return
	}
	action := "resumed"
	if paused != 0 {
		action = "paused"
	}
	a.event("bot.updated", id, "", "", "", map[string]any{"botId": id, "action": action, "paused": paused != 0})
	node, err := a.botResponseNode(ctx, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 Bot 失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"bot": node})
}

func (a *App) handlePauseBot(w http.ResponseWriter, r *http.Request) {
	a.setBotPaused(w, r, 1)
}

func (a *App) handleResumeBot(w http.ResponseWriter, r *http.Request) {
	a.setBotPaused(w, r, 0)
}

func (a *App) handleBindWorkspace(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ctx := r.Context()
	var body struct {
		WorkspaceID string `json:"workspaceId"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	wsID := strings.TrimSpace(body.WorkspaceID)
	if wsID == "" {
		writeErr(w, http.StatusBadRequest, "缺少 workspaceId")
		return
	}
	db := a.currentDB()
	bot, err := getBotRow(ctx, db, id, false)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 Bot 失败："+err.Error())
		return
	}
	if bot == nil {
		writeErr(w, http.StatusNotFound, "Bot 不存在")
		return
	}
	ws, err := getWorkspaceRow(ctx, db, wsID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取工作区失败："+err.Error())
		return
	}
	if ws == nil || ws.DeletedAt != "" || ws.Lifecycle == "deleted" {
		writeErr(w, http.StatusNotFound, "工作区不存在")
		return
	}
	if _, err := db.ExecContext(ctx, `INSERT OR IGNORE INTO wy_bot_workspaces(bot_id, workspace_id, assigned_at) VALUES(?,?,?)`, id, wsID, nowISO()); err != nil {
		writeErr(w, http.StatusInternalServerError, "绑定工作区失败："+err.Error())
		return
	}
	a.event("bot.updated", id, "", "", "", map[string]any{"botId": id, "workspaceId": wsID, "action": "workspace.bound"})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *App) handleUnbindWorkspace(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	wsID := r.PathValue("workspaceId")
	ctx := r.Context()
	db := a.currentDB()
	bot, err := getBotRow(ctx, db, id, true)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 Bot 失败："+err.Error())
		return
	}
	if bot == nil {
		writeErr(w, http.StatusNotFound, "Bot 不存在")
		return
	}
	if _, err := db.ExecContext(ctx, `DELETE FROM wy_bot_workspaces WHERE bot_id=? AND workspace_id=?`, id, wsID); err != nil {
		writeErr(w, http.StatusInternalServerError, "解绑工作区失败："+err.Error())
		return
	}
	a.event("bot.updated", id, "", "", "", map[string]any{"botId": id, "workspaceId": wsID, "action": "workspace.unbound"})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
