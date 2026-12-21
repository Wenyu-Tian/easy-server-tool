package wenyubots

import (
	"database/sql"
	"net/http"
	"strings"
	"unicode/utf8"
)

func (a *App) registerSearch(mux *http.ServeMux) {
	mux.HandleFunc("GET /search", a.handleSearch)
}

type searchBot struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type searchChat struct {
	ID    string `json:"id"`
	BotID string `json:"botId"`
	Title string `json:"title"`
}

type searchProject struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Abbr string `json:"abbr"`
}

type searchWorkspace struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	ProjectID string `json:"projectId"`
}

type searchMessage struct {
	Seq       int64  `json:"seq"`
	ID        string `json:"id"`
	ChatID    string `json:"chatId"`
	Body      string `json:"body"`
	CreatedAt string `json:"createdAt"`
}

// buildFTSQuery wraps q as a quoted FTS5 phrase (escaping embedded quotes).
func buildFTSQuery(q string) string {
	return `"` + strings.ReplaceAll(q, `"`, `""`) + `"`
}

func (a *App) handleSearch(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	db := a.currentDB()
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	out := map[string]any{
		"query":      q,
		"bots":       []searchBot{},
		"chats":      []searchChat{},
		"projects":   []searchProject{},
		"workspaces": []searchWorkspace{},
		"messages":   []searchMessage{},
	}
	if q == "" {
		writeJSON(w, http.StatusOK, out)
		return
	}
	like := "%" + escapeLike(q) + "%"

	// bots (name / specialty)
	bots := []searchBot{}
	err := wyEach(ctx, db,
		`SELECT id, name FROM wy_bots WHERE archived_at='' AND (LOWER(name) LIKE LOWER(?) ESCAPE '\' OR LOWER(specialty) LIKE LOWER(?) ESCAPE '\') ORDER BY sort_order ASC, created_at ASC LIMIT 10`,
		[]any{like, like}, func(rows *sql.Rows) error {
			var b searchBot
			if err := rows.Scan(&b.ID, &b.Name); err != nil {
				return err
			}
			bots = append(bots, b)
			return nil
		})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "搜索失败："+err.Error())
		return
	}
	out["bots"] = bots

	// chats (title)
	chats := []searchChat{}
	err = wyEach(ctx, db,
		`SELECT id, bot_id, title FROM wy_chats WHERE archived_at='' AND LOWER(title) LIKE LOWER(?) ESCAPE '\' ORDER BY COALESCE(NULLIF(last_message_at,''), updated_at) DESC LIMIT 10`,
		[]any{like}, func(rows *sql.Rows) error {
			var c searchChat
			if err := rows.Scan(&c.ID, &c.BotID, &c.Title); err != nil {
				return err
			}
			chats = append(chats, c)
			return nil
		})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "搜索失败："+err.Error())
		return
	}
	out["chats"] = chats

	// projects (name / abbr)
	projects := []searchProject{}
	err = wyEach(ctx, db,
		`SELECT id, name, abbr FROM wy_projects WHERE archived_at='' AND (LOWER(name) LIKE LOWER(?) ESCAPE '\' OR LOWER(abbr) LIKE LOWER(?) ESCAPE '\') ORDER BY sort_order ASC, created_at ASC LIMIT 10`,
		[]any{like, like}, func(rows *sql.Rows) error {
			var p searchProject
			if err := rows.Scan(&p.ID, &p.Name, &p.Abbr); err != nil {
				return err
			}
			projects = append(projects, p)
			return nil
		})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "搜索失败："+err.Error())
		return
	}
	out["projects"] = projects

	// workspaces (name / path / branch)
	workspaces := []searchWorkspace{}
	err = wyEach(ctx, db,
		`SELECT id, name, project_id FROM wy_workspaces WHERE deleted_at='' AND lifecycle<>'deleted' AND (LOWER(name) LIKE LOWER(?) ESCAPE '\' OR LOWER(path) LIKE LOWER(?) ESCAPE '\' OR LOWER(branch) LIKE LOWER(?) ESCAPE '\') ORDER BY created_at ASC LIMIT 10`,
		[]any{like, like, like}, func(rows *sql.Rows) error {
			var ws searchWorkspace
			if err := rows.Scan(&ws.ID, &ws.Name, &ws.ProjectID); err != nil {
				return err
			}
			workspaces = append(workspaces, ws)
			return nil
		})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "搜索失败："+err.Error())
		return
	}
	out["workspaces"] = workspaces

	// messages: FTS5 for q >= 3 runes when available, else LIKE (limit 20).
	messages := []searchMessage{}
	const msgLimit = 20
	useFTS := utf8.RuneCountInString(q) >= 3 && a.hasFTS()
	if useFTS {
		var ftsErr error
		rows, qerr := db.QueryContext(ctx,
			`SELECT m.seq, m.id, m.chat_id, m.body, m.created_at
			 FROM wy_messages_fts JOIN wy_messages m ON m.seq = wy_messages_fts.rowid
			 WHERE wy_messages_fts MATCH ? AND m.deleted_at='' ORDER BY m.seq DESC LIMIT ?`,
			buildFTSQuery(q), msgLimit)
		if qerr != nil {
			ftsErr = qerr
		} else {
			for rows.Next() {
				var msg searchMessage
				if serr := rows.Scan(&msg.Seq, &msg.ID, &msg.ChatID, &msg.Body, &msg.CreatedAt); serr != nil {
					ftsErr = serr
					break
				}
				messages = append(messages, msg)
			}
			if rerr := rows.Err(); rerr != nil {
				ftsErr = rerr
			}
			rows.Close()
		}
		if ftsErr != nil {
			messages = messages[:0]
			useFTS = false
		}
	}
	if !useFTS || len(messages) == 0 {
		likeMsgs := []searchMessage{}
		lerr := wyEach(ctx, db,
			`SELECT seq, id, chat_id, body, created_at FROM wy_messages WHERE deleted_at='' AND body LIKE ? ESCAPE '\' ORDER BY seq DESC LIMIT ?`,
			[]any{like, msgLimit}, func(rows *sql.Rows) error {
				var msg searchMessage
				if err := rows.Scan(&msg.Seq, &msg.ID, &msg.ChatID, &msg.Body, &msg.CreatedAt); err != nil {
					return err
				}
				likeMsgs = append(likeMsgs, msg)
				return nil
			})
		if lerr != nil {
			writeErr(w, http.StatusInternalServerError, "搜索失败："+lerr.Error())
			return
		}
		if len(messages) == 0 {
			messages = likeMsgs
		}
	}
	out["messages"] = messages
	writeJSON(w, http.StatusOK, out)
}
