package wenyubots

import (
	"database/sql"
	"errors"
	"net/http"
	"strings"
)

// registerNeeds wires the needs, worker, items and notify routes.
func (a *App) registerNeeds(mux *http.ServeMux) {
	mux.HandleFunc("GET /needs", a.handleListNeeds)
	mux.HandleFunc("GET /needs/{id}", a.handleGetNeed)
	mux.HandleFunc("POST /needs/{id}/answer", a.handleAnswerNeed)
	mux.HandleFunc("POST /needs/{id}/deny", a.handleDenyNeed)
	mux.HandleFunc("POST /needs/{id}/dismiss", a.handleDismissNeed)

	a.registerWorker(mux)
	a.registerItems(mux)
	a.registerNotify(mux)
}

func (a *App) handleListNeeds(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	q := r.URL.Query()
	status := strings.TrimSpace(q.Get("status"))
	if status == "" {
		status = "pending"
	}
	chatID := strings.TrimSpace(q.Get("chatId"))
	botID := strings.TrimSpace(q.Get("botId"))

	sqlStr := `SELECT ` + w4NeedCols + ` FROM wy_needs`
	where := []string{}
	args := []any{}
	if status != "all" {
		where = append(where, "status=?")
		args = append(args, status)
	}
	if chatID != "" {
		where = append(where, "chat_id=?")
		args = append(args, chatID)
	}
	if botID != "" {
		where = append(where, "bot_id=?")
		args = append(args, botID)
	}
	if len(where) > 0 {
		sqlStr += " WHERE " + strings.Join(where, " AND ")
	}
	sqlStr += " ORDER BY created_at ASC, id ASC LIMIT 500"

	rows, err := a.db.QueryContext(ctx, sqlStr, args...)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取待办列表失败")
		return
	}
	needs := []map[string]any{}
	for rows.Next() {
		rec, err := scanNeed(rows)
		if err != nil {
			continue
		}
		needs = append(needs, rec.viewMap())
	}
	_ = rows.Close()

	byBot := map[string]int{}
	byRun := map[string]int{}
	countRows, err := a.db.QueryContext(ctx, `SELECT COALESCE(bot_id,''), COALESCE(run_id,'') FROM wy_needs WHERE status='pending'`)
	if err == nil {
		for countRows.Next() {
			var b, rn string
			if err := countRows.Scan(&b, &rn); err != nil {
				continue
			}
			if b != "" {
				byBot[b]++
			}
			if rn != "" {
				byRun[rn]++
			}
		}
		_ = countRows.Close()
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"needs":  needs,
		"counts": map[string]any{"byBot": byBot, "byRun": byRun},
	})
}

func (a *App) handleGetNeed(w http.ResponseWriter, r *http.Request) {
	rec, err := a.getNeedRec(r.Context(), r.PathValue("id"))
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			writeErr(w, http.StatusNotFound, "待办不存在")
			return
		}
		writeErr(w, http.StatusInternalServerError, "读取待办失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"need": rec.viewMap()})
}

func (a *App) writeNeedError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errNeedNotFound):
		writeErr(w, http.StatusNotFound, "待办不存在")
	case errors.Is(err, errNeedConflict):
		writeErr(w, http.StatusConflict, "该待办已处理或已过期")
	case errors.Is(err, errNeedEmptyBody):
		writeErr(w, http.StatusBadRequest, "缺少回答内容")
	case w4IsBodyTooLarge(err):
		writeErr(w, http.StatusRequestEntityTooLarge, "请求体过大")
	default:
		writeErr(w, http.StatusInternalServerError, "处理待办失败")
	}
}

func (a *App) handleAnswerNeed(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var in needAnswerInput
	raw, err := w4ReadBodyLimited(r, 1<<20)
	if err != nil {
		a.writeNeedError(w, err)
		return
	}
	if _, perr := parseAnswerPayload(raw); perr != nil {
		writeErr(w, http.StatusBadRequest, perr.Error())
		return
	}
	if len(raw) > 0 {
		_ = w4JSONUnmarshal(raw, &in)
	}
	res, err := a.answerNeed(ctx, r.PathValue("id"), in)
	if err != nil {
		a.writeNeedError(w, err)
		return
	}
	resp := map[string]any{
		"need":    res.Need.viewMap(),
		"applied": res.Applied,
	}
	if res.Reason != "" {
		resp["reason"] = res.Reason
	}
	if res.Rule != nil {
		resp["rule"] = res.Rule
	}
	writeJSON(w, http.StatusOK, resp)
}

func (a *App) handleDenyNeed(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var body struct {
		Reason string `json:"reason"`
	}
	raw, err := w4ReadBodyLimited(r, 64*1024)
	if err != nil {
		a.writeNeedError(w, err)
		return
	}
	if len(raw) > 0 {
		if err := w4JSONUnmarshal(raw, &body); err != nil {
			writeErr(w, http.StatusBadRequest, "请求体格式错误")
			return
		}
	}
	in := needAnswerInput{Choice: "deny", Reason: body.Reason}
	if strings.TrimSpace(body.Reason) != "" {
		in.Text = strings.TrimSpace(body.Reason)
	}
	res, err := a.answerNeed(ctx, r.PathValue("id"), in)
	if err != nil {
		a.writeNeedError(w, err)
		return
	}
	resp := map[string]any{
		"need":    res.Need.viewMap(),
		"applied": res.Applied,
	}
	if res.Reason != "" {
		resp["reason"] = res.Reason
	}
	if res.Rule != nil {
		resp["rule"] = res.Rule
	}
	writeJSON(w, http.StatusOK, resp)
}

func (a *App) handleDismissNeed(w http.ResponseWriter, r *http.Request) {
	rec, err := a.dismissNeed(r.Context(), r.PathValue("id"))
	if err != nil {
		a.writeNeedError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"need": rec.viewMap()})
}
