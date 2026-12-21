package wenyubots

import (
	"errors"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"
)

const maxProjectNameRunes = 60

func (a *App) registerProjects(mux *http.ServeMux) {
	mux.HandleFunc("GET /projects", a.handleListProjects)
	mux.HandleFunc("POST /projects", a.handleCreateProject)
	mux.HandleFunc("GET /projects/{id}", a.handleGetProject)
	mux.HandleFunc("PATCH /projects/{id}", a.handlePatchProject)
	mux.HandleFunc("DELETE /projects/{id}", a.handleDeleteProject)
}

// defaultProjectAbbr derives a 2-letter uppercase badge from the name:
// "terminal-console" -> "TC"; a single word / CJK name -> first two runes.
func defaultProjectAbbr(name string) string {
	name = strings.TrimSpace(name)
	if name == "" {
		return "P"
	}
	words := strings.FieldsFunc(name, func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r)
	})
	if len(words) >= 2 {
		var b strings.Builder
		for _, w := range words {
			if len([]rune(b.String())) >= 2 {
				break
			}
			r := []rune(w)
			if len(r) > 0 {
				b.WriteString(strings.ToUpper(string(r[0])))
			}
		}
		if s := b.String(); utf8.RuneCountInString(s) >= 2 {
			return s
		}
	}
	r := []rune(name)
	if len(r) >= 2 {
		return strings.ToUpper(string(r[:2]))
	}
	return strings.ToUpper(string(r))
}

func (a *App) handleListProjects(w http.ResponseWriter, r *http.Request) {
	nodes, err := a.buildProjectNodes(r.Context(), a.currentDB())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取项目列表失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"projects": nodes})
}

func (a *App) projectNodeByID(r *http.Request, id string, includeArchived bool) (ProjectNode, error) {
	db := a.currentDB()
	p, err := getProjectRow(r.Context(), db, id, includeArchived)
	if err != nil {
		return ProjectNode{}, err
	}
	if p == nil {
		return ProjectNode{}, errProjectNotFound
	}
	return a.buildProjectNode(r.Context(), db, *p)
}

var errProjectNotFound = errors.New("项目不存在")

func (a *App) handleGetProject(w http.ResponseWriter, r *http.Request) {
	node, err := a.projectNodeByID(r, r.PathValue("id"), true)
	if err != nil {
		if errors.Is(err, errProjectNotFound) {
			writeErr(w, http.StatusNotFound, "项目不存在")
			return
		}
		writeErr(w, http.StatusInternalServerError, "读取项目失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"project": node})
}

func (a *App) handleCreateProject(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name        string `json:"name"`
		Abbr        string `json:"abbr"`
		Color       string `json:"color"`
		Description string `json:"description"`
		SortOrder   int    `json:"sortOrder"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	ctx := r.Context()
	name := strings.TrimSpace(body.Name)
	if name == "" || utf8.RuneCountInString(name) > maxProjectNameRunes {
		writeErr(w, http.StatusBadRequest, "项目名称不能为空且不超过 60 个字符")
		return
	}
	db := a.currentDB()
	if existing, err := wyScalarString(ctx, db, `SELECT id FROM wy_projects WHERE name=? AND archived_at=''`, []any{name}); err == nil && existing != "" {
		writeErr(w, http.StatusConflict, "已存在同名项目")
		return
	}
	abbr := strings.ToUpper(strings.TrimSpace(body.Abbr))
	if abbr == "" {
		abbr = defaultProjectAbbr(name)
	}
	if utf8.RuneCountInString(abbr) > 8 {
		writeErr(w, http.StatusBadRequest, "abbr 不超过 8 个字符")
		return
	}
	color := strings.TrimSpace(body.Color)
	if color == "" {
		color = "#22d3ee"
	}
	if !validWyColor(color) {
		writeErr(w, http.StatusBadRequest, "颜色格式不合法（需为十六进制颜色）")
		return
	}
	now := nowISO()
	id := newID("prj")
	if _, err := db.ExecContext(ctx,
		`INSERT INTO wy_projects(id, name, abbr, color, description, sort_order, rev, archived_at, created_at, updated_at) VALUES(?,?,?,?,?,?,1,'',?,?)`,
		id, name, abbr, color, strings.TrimSpace(body.Description), body.SortOrder, now, now); err != nil {
		if wyIsUniqueErr(err) {
			writeErr(w, http.StatusConflict, "已存在同名项目")
			return
		}
		writeErr(w, http.StatusInternalServerError, "创建项目失败："+err.Error())
		return
	}
	a.event("workspace.updated", "", "", "", "", map[string]any{"projectId": id, "action": "created"})
	a.audit("plugin", "Bots: 创建项目「"+name+"」", "", "", map[string]any{"plugin": PluginID, "action": "project.create", "projectId": id})
	node, err := a.projectNodeByID(r, id, false)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取项目失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"project": node})
}

func (a *App) handlePatchProject(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ctx := r.Context()
	db := a.currentDB()
	cur, err := getProjectRow(ctx, db, id, false)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取项目失败："+err.Error())
		return
	}
	if cur == nil {
		writeErr(w, http.StatusNotFound, "项目不存在")
		return
	}
	var body struct {
		Name        *string `json:"name"`
		Abbr        *string `json:"abbr"`
		Color       *string `json:"color"`
		Description *string `json:"description"`
		SortOrder   *int    `json:"sortOrder"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	name := cur.Name
	if body.Name != nil {
		n := strings.TrimSpace(*body.Name)
		if n == "" || utf8.RuneCountInString(n) > maxProjectNameRunes {
			writeErr(w, http.StatusBadRequest, "项目名称不能为空且不超过 60 个字符")
			return
		}
		if n != cur.Name {
			if other, err := wyScalarString(ctx, db, `SELECT id FROM wy_projects WHERE name=? AND archived_at='' AND id<>?`, []any{n, id}); err == nil && other != "" {
				writeErr(w, http.StatusConflict, "已存在同名项目")
				return
			}
		}
		name = n
	}
	abbr := cur.Abbr
	if body.Abbr != nil {
		ab := strings.ToUpper(strings.TrimSpace(*body.Abbr))
		if ab == "" {
			ab = defaultProjectAbbr(name)
		}
		if utf8.RuneCountInString(ab) > 8 {
			writeErr(w, http.StatusBadRequest, "abbr 不超过 8 个字符")
			return
		}
		abbr = ab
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
	desc := cur.Description
	if body.Description != nil {
		desc = strings.TrimSpace(*body.Description)
	}
	sortOrder := cur.SortOrder
	if body.SortOrder != nil {
		sortOrder = *body.SortOrder
	}
	now := nowISO()
	if _, err := db.ExecContext(ctx,
		`UPDATE wy_projects SET name=?, abbr=?, color=?, description=?, sort_order=?, rev=rev+1, updated_at=? WHERE id=? AND archived_at=''`,
		name, abbr, color, desc, sortOrder, now, id); err != nil {
		if wyIsUniqueErr(err) {
			writeErr(w, http.StatusConflict, "已存在同名项目")
			return
		}
		writeErr(w, http.StatusInternalServerError, "更新项目失败："+err.Error())
		return
	}
	a.event("workspace.updated", "", "", "", "", map[string]any{"projectId": id, "action": "updated"})
	a.audit("plugin", "Bots: 更新项目「"+name+"」", "", "", map[string]any{"plugin": PluginID, "action": "project.update", "projectId": id})
	node, err := a.projectNodeByID(r, id, false)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取项目失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"project": node})
}

func (a *App) handleDeleteProject(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ctx := r.Context()
	db := a.currentDB()
	cur, err := getProjectRow(ctx, db, id, true)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取项目失败："+err.Error())
		return
	}
	if cur == nil {
		writeErr(w, http.StatusNotFound, "项目不存在")
		return
	}
	if cur.ArchivedAt != "" {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	activeWS, err := wyScalarInt(ctx, db, `SELECT COUNT(*) FROM wy_workspaces WHERE project_id=? AND deleted_at='' AND lifecycle<>'deleted'`, []any{id})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取项目工作区失败："+err.Error())
		return
	}
	if activeWS > 0 {
		writeErr(w, http.StatusConflict, "项目下仍有工作区")
		return
	}
	now := nowISO()
	if _, err := db.ExecContext(ctx, `UPDATE wy_projects SET archived_at=?, updated_at=?, rev=rev+1 WHERE id=? AND archived_at=''`, now, now, id); err != nil {
		writeErr(w, http.StatusInternalServerError, "归档项目失败："+err.Error())
		return
	}
	a.event("workspace.updated", "", "", "", "", map[string]any{"projectId": id, "action": "archived"})
	a.audit("plugin", "Bots: 归档项目「"+cur.Name+"」", "", "", map[string]any{"plugin": PluginID, "action": "project.archive", "projectId": id})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
