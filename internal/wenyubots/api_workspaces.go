package wenyubots

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

const deleteFailedMessage = "删除失败：工作区目录不存在或无法移除"

func (a *App) registerWorkspaces(mux *http.ServeMux) {
	mux.HandleFunc("GET /workspaces", a.handleListWorkspaces)
	mux.HandleFunc("POST /workspaces", a.handleCreateWorkspace)
	mux.HandleFunc("GET /workspaces/{id}", a.handleGetWorkspace)
	mux.HandleFunc("PATCH /workspaces/{id}", a.handlePatchWorkspace)
	mux.HandleFunc("DELETE /workspaces/{id}", a.handleDeleteWorkspace)
	mux.HandleFunc("POST /workspaces/{id}/retry-delete", a.handleRetryDeleteWorkspace)
}

func (a *App) workspaceBriefByID(ctx context.Context, id string, includeDeleted bool) (WorkspaceBrief, error) {
	db := a.currentDB()
	w, err := getWorkspaceRow(ctx, db, id)
	if err != nil {
		return WorkspaceBrief{}, err
	}
	if w == nil {
		return WorkspaceBrief{}, errWorkspaceNotFound
	}
	if !includeDeleted && (w.DeletedAt != "" || w.Lifecycle == "deleted") {
		return WorkspaceBrief{}, errWorkspaceNotFound
	}
	var pr *ProjectRow
	if p, perr := getProjectRow(ctx, db, w.ProjectID, true); perr == nil {
		pr = p
	}
	return a.buildWorkspaceBrief(ctx, db, *w, pr), nil
}

var errWorkspaceNotFound = errors.New("工作区不存在")

func (a *App) handleListWorkspaces(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	db := a.currentDB()
	rows, err := listWorkspaces(ctx, db, strings.TrimSpace(r.URL.Query().Get("projectId")))
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取工作区列表失败："+err.Error())
		return
	}
	out := make([]WorkspaceBrief, 0, len(rows))
	projectCache := map[string]*ProjectRow{}
	for _, row := range rows {
		pr, ok := projectCache[row.ProjectID]
		if !ok {
			if p, perr := getProjectRow(ctx, db, row.ProjectID, true); perr == nil {
				pr = p
			}
			projectCache[row.ProjectID] = pr
		}
		out = append(out, a.buildWorkspaceBrief(ctx, db, row, pr))
	}
	writeJSON(w, http.StatusOK, map[string]any{"workspaces": out})
}

func (a *App) handleGetWorkspace(w http.ResponseWriter, r *http.Request) {
	wb, err := a.workspaceBriefByID(r.Context(), r.PathValue("id"), true)
	if err != nil {
		if errors.Is(err, errWorkspaceNotFound) {
			writeErr(w, http.StatusNotFound, "工作区不存在")
			return
		}
		writeErr(w, http.StatusInternalServerError, "读取工作区失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"workspace": wb})
}

func (a *App) handleCreateWorkspace(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ProjectID  string `json:"projectId"`
		Name       string `json:"name"`
		Path       string `json:"path"`
		HostID     string `json:"hostId"`
		Branch     string `json:"branch"`
		BaseBranch string `json:"baseBranch"`
		IsWorktree bool   `json:"isWorktree"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	ctx := r.Context()
	projectID := strings.TrimSpace(body.ProjectID)
	if projectID == "" {
		writeErr(w, http.StatusBadRequest, "缺少 projectId")
		return
	}
	db := a.currentDB()
	proj, err := getProjectRow(ctx, db, projectID, false)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取项目失败："+err.Error())
		return
	}
	if proj == nil {
		writeErr(w, http.StatusNotFound, "项目不存在")
		return
	}
	rawPath := strings.TrimSpace(body.Path)
	if rawPath == "" {
		writeErr(w, http.StatusBadRequest, "path 不能为空")
		return
	}
	if !filepath.IsAbs(rawPath) {
		writeErr(w, http.StatusBadRequest, "path 必须是绝对路径")
		return
	}
	cleanPath := filepath.Clean(rawPath)
	hostID := strings.TrimSpace(body.HostID)
	name := strings.TrimSpace(body.Name)
	if name == "" {
		name = filepath.Base(cleanPath)
	}
	if name == "" || name == "." || name == string(filepath.Separator) {
		writeErr(w, http.StatusBadRequest, "工作区名称不能为空")
		return
	}
	if utf8.RuneCountInString(name) > 80 {
		writeErr(w, http.StatusBadRequest, "工作区名称不超过 80 个字符")
		return
	}
	if existing, err := wyScalarString(ctx, db, `SELECT id FROM wy_workspaces WHERE host_id=? AND path=? AND deleted_at=''`, []any{hostID, cleanPath}); err == nil && existing != "" {
		writeErr(w, http.StatusConflict, "该路径的工作区已存在")
		return
	}
	now := nowISO()
	id := newID("ws")
	isWT := 0
	if body.IsWorktree {
		isWT = 1
	}
	if _, err := db.ExecContext(ctx,
		`INSERT INTO wy_workspaces(id, project_id, name, host_id, path, branch, base_branch, is_worktree, lifecycle, last_error_code, last_error, last_error_at, rev, created_at, updated_at, deleted_at)
		 VALUES(?,?,?,?,?,?,?,?,'active','','','',1,?,?,'')`,
		id, projectID, name, hostID, cleanPath, strings.TrimSpace(body.Branch), strings.TrimSpace(body.BaseBranch), isWT, now, now); err != nil {
		if wyIsUniqueErr(err) {
			writeErr(w, http.StatusConflict, "该路径的工作区已存在")
			return
		}
		writeErr(w, http.StatusInternalServerError, "创建工作区失败："+err.Error())
		return
	}
	a.event("workspace.updated", "", "", "", "", map[string]any{"workspaceId": id, "projectId": projectID, "action": "created"})
	a.audit("plugin", "Bots: 创建工作区「"+name+"」（"+cleanPath+"）", "", "", map[string]any{"plugin": PluginID, "action": "workspace.create", "workspaceId": id, "projectId": projectID})
	wb, err := a.workspaceBriefByID(ctx, id, true)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取工作区失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"workspace": wb})
}

func (a *App) handlePatchWorkspace(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ctx := r.Context()
	db := a.currentDB()
	cur, err := getWorkspaceRow(ctx, db, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取工作区失败："+err.Error())
		return
	}
	if cur == nil || cur.DeletedAt != "" || cur.Lifecycle == "deleted" {
		writeErr(w, http.StatusNotFound, "工作区不存在")
		return
	}
	var body struct {
		Name   *string `json:"name"`
		Branch *string `json:"branch"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	name := cur.Name
	if body.Name != nil {
		n := strings.TrimSpace(*body.Name)
		if n == "" || utf8.RuneCountInString(n) > 80 {
			writeErr(w, http.StatusBadRequest, "工作区名称不能为空且不超过 80 个字符")
			return
		}
		name = n
	}
	branch := cur.Branch
	if body.Branch != nil {
		branch = strings.TrimSpace(*body.Branch)
	}
	now := nowISO()
	if _, err := db.ExecContext(ctx, `UPDATE wy_workspaces SET name=?, branch=?, rev=rev+1, updated_at=? WHERE id=?`, name, branch, now, id); err != nil {
		writeErr(w, http.StatusInternalServerError, "更新工作区失败："+err.Error())
		return
	}
	a.event("workspace.updated", "", "", "", "", map[string]any{"workspaceId": id, "projectId": cur.ProjectID, "action": "updated"})
	a.audit("plugin", "Bots: 更新工作区「"+name+"」", "", "", map[string]any{"plugin": PluginID, "action": "workspace.update", "workspaceId": id})
	wb, err := a.workspaceBriefByID(ctx, id, true)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取工作区失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"workspace": wb})
}

// parseOptionalJSONBody decodes an optional JSON body (empty body -> zero dst).
func parseOptionalJSONBody(r *http.Request, dst any) error {
	if r == nil || r.Body == nil {
		return nil
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, maxJSONBodyBytes+1))
	if err != nil {
		return errors.New("读取请求体失败")
	}
	if len(data) > maxJSONBodyBytes {
		return errBodyTooLarge
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		return nil
	}
	if err := json.Unmarshal(data, dst); err != nil {
		return errors.New("请求体不是合法的 JSON")
	}
	return nil
}

// attemptWorkspaceDelete performs the deletion state machine:
//
//	active|delete_failed -> deleting -> deleted OR delete_failed
//
// Disk content is never removed: for local workspaces the path must exist
// (registry cleanup only); for remote hosts the host must exist and be online.
// simulateError or a missing path/offline host forces delete_failed.
func (a *App) attemptWorkspaceDelete(ctx context.Context, ws *WorkspaceRow, simulateError bool) WorkspaceBrief {
	db := a.currentDB()
	now := nowISO()
	// 1) Record lifecycle='deleting'.
	_, _ = db.ExecContext(ctx, `UPDATE wy_workspaces SET lifecycle='deleting', rev=rev+1, updated_at=? WHERE id=?`, now, ws.ID)

	fail := simulateError
	if !fail {
		if ws.HostID != "" {
			_, online, exists := a.hostRecord(ws.HostID)
			if !exists || !online {
				fail = true
			}
		} else {
			if st, err := os.Stat(ws.Path); err != nil || !st.IsDir() {
				fail = true
			}
		}
	}

	failAt := nowISO()
	if fail {
		_, _ = db.ExecContext(ctx,
			`UPDATE wy_workspaces SET lifecycle='delete_failed', last_error_code='delete_failed', last_error=?, last_error_at=?, rev=rev+1, updated_at=? WHERE id=?`,
			deleteFailedMessage, failAt, failAt, ws.ID)
		a.event("workspace.updated", "", "", "", "", map[string]any{"workspaceId": ws.ID, "projectId": ws.ProjectID, "status": "delete_failed", "action": "delete_failed"})
		a.audit("plugin", "Bots: 工作区删除失败「"+ws.Name+"」（"+ws.Path+"）："+deleteFailedMessage, "", ws.HostID, map[string]any{
			"plugin": PluginID, "action": "bots-workspace-delete-failed", "workspaceId": ws.ID, "projectId": ws.ProjectID, "errorCode": "delete_failed",
		})
	} else {
		_, _ = db.ExecContext(ctx,
			`UPDATE wy_workspaces SET lifecycle='deleted', last_error_code='', last_error='', last_error_at='', deleted_at=?, rev=rev+1, updated_at=? WHERE id=?`,
			now, now, ws.ID)
		_, _ = db.ExecContext(ctx, `DELETE FROM wy_bot_workspaces WHERE workspace_id=?`, ws.ID)
		a.event("workspace.updated", "", "", "", "", map[string]any{"workspaceId": ws.ID, "projectId": ws.ProjectID, "status": "deleted", "action": "deleted"})
		a.audit("plugin", "Bots: 删除工作区「"+ws.Name+"」（"+ws.Path+"）", "", ws.HostID, map[string]any{"plugin": PluginID, "action": "workspace.delete", "workspaceId": ws.ID, "projectId": ws.ProjectID})
	}
	wb, err := a.workspaceBriefByID(ctx, ws.ID, true)
	if err != nil {
		// Fall back to a minimal view built from the row.
		return WorkspaceBrief{ID: ws.ID, Name: ws.Name, ProjectID: ws.ProjectID, Status: ws.Lifecycle}
	}
	return wb
}

func (a *App) handleDeleteWorkspace(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ctx := r.Context()
	var body struct {
		SimulateError bool `json:"simulateError"`
	}
	if err := parseOptionalJSONBody(r, &body); err != nil {
		if errors.Is(err, errBodyTooLarge) {
			writeDecodeErr(w, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	db := a.currentDB()
	ws, err := getWorkspaceRow(ctx, db, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取工作区失败："+err.Error())
		return
	}
	if ws == nil {
		writeErr(w, http.StatusNotFound, "工作区不存在")
		return
	}
	if ws.DeletedAt != "" || ws.Lifecycle == "deleted" {
		wb, werr := a.workspaceBriefByID(ctx, id, true)
		if werr != nil {
			writeErr(w, http.StatusInternalServerError, "读取工作区失败："+werr.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"workspace": wb})
		return
	}
	wb := a.attemptWorkspaceDelete(ctx, ws, body.SimulateError)
	writeJSON(w, http.StatusOK, map[string]any{"workspace": wb})
}

func (a *App) handleRetryDeleteWorkspace(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ctx := r.Context()
	var body struct {
		SimulateError bool `json:"simulateError"`
	}
	if err := parseOptionalJSONBody(r, &body); err != nil {
		if errors.Is(err, errBodyTooLarge) {
			writeDecodeErr(w, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	db := a.currentDB()
	ws, err := getWorkspaceRow(ctx, db, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取工作区失败："+err.Error())
		return
	}
	if ws == nil {
		writeErr(w, http.StatusNotFound, "工作区不存在")
		return
	}
	if ws.DeletedAt != "" || ws.Lifecycle == "deleted" {
		wb, werr := a.workspaceBriefByID(ctx, id, true)
		if werr != nil {
			writeErr(w, http.StatusInternalServerError, "读取工作区失败："+werr.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"workspace": wb})
		return
	}
	wb := a.attemptWorkspaceDelete(ctx, ws, body.SimulateError)
	writeJSON(w, http.StatusOK, map[string]any{"workspace": wb})
}
