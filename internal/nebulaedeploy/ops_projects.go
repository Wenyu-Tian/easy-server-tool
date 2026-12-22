package nebulaedeploy

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Project groups multiple applications (contract v1: projects / batch).
type Project struct {
	ID          string `json:"id"`
	ProjectID   string `json:"projectId"`
	User        string `json:"user,omitempty"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	CreatedAt   string `json:"createdAt"`
	UpdatedAt   string `json:"updatedAt"`
}

const projectCols = `id,user,name,description,created_at,updated_at,deleted_at`

func scanProject(row interface{ Scan(...any) error }) (*Project, error) {
	var p Project
	var deleted string
	if err := row.Scan(&p.ID, &p.User, &p.Name, &p.Description, &p.CreatedAt, &p.UpdatedAt, &deleted); err != nil {
		return nil, err
	}
	p.ProjectID = p.ID
	return &p, nil
}

func (a *App) getProjectByID(ctx context.Context, id string) (*Project, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	if !strings.HasPrefix(strings.TrimSpace(id), "prj_") {
		return nil, nil
	}
	row := queryRowContext(ctx, db, `SELECT `+projectCols+` FROM nd_projects WHERE id=? AND deleted_at=''`, id)
	p, err := scanProject(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return p, err
}

func (a *App) getProjectByName(ctx context.Context, user, name string) (*Project, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	row := queryRowContext(ctx, db, `SELECT `+projectCols+` FROM nd_projects WHERE user=? AND name=? AND deleted_at=''`, user, name)
	p, err := scanProject(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return p, err
}

func (a *App) listProjectRows(ctx context.Context, user string) ([]Project, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	rows, err := db.QueryContext(ctx, `SELECT `+projectCols+` FROM nd_projects WHERE user=? AND deleted_at='' ORDER BY created_at ASC`, user)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Project{}
	for rows.Next() {
		if p, err := scanProject(rows); err == nil {
			out = append(out, *p)
		}
	}
	return out, nil
}

func (a *App) insertProject(ctx context.Context, p *Project) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `INSERT INTO nd_projects(id,user,name,description,created_at,updated_at,deleted_at) VALUES(?,?,?,?,?,?,?)`,
		p.ID, p.User, p.Name, p.Description, p.CreatedAt, p.UpdatedAt, "")
	return err
}

func (a *App) updateProject(ctx context.Context, p *Project) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	p.UpdatedAt = nowISO()
	_, err := db.ExecContext(ctx, `UPDATE nd_projects SET name=?, description=?, updated_at=? WHERE id=?`, p.Name, p.Description, p.UpdatedAt, p.ID)
	return err
}

func (a *App) softDeleteProject(ctx context.Context, id string) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `UPDATE nd_projects SET deleted_at=?, updated_at=? WHERE id=?`, nowISO(), nowISO(), id)
	return err
}

// ensureProjectForApp materializes a project row for apps that were created
// before projects existed (each app carries a generated prj_ id).
func (a *App) ensureProjectForApp(ctx context.Context, app *AppModel) *Project {
	if app == nil || strings.TrimSpace(app.ProjectID) == "" {
		return nil
	}
	if p, _ := a.getProjectByID(ctx, app.ProjectID); p != nil {
		return p
	}
	// Also check if a project with the same id exists (even soft-deleted edge).
	name := app.Name
	if ex, _ := a.getProjectByName(ctx, app.User, name); ex != nil {
		// Name taken by another project: derive a unique name.
		suffix := "prj"
		if trimmed := strings.TrimPrefix(app.ProjectID, "prj_"); len(trimmed) >= 4 {
			suffix = sanitizeSegment(trimmed[:4])
		}
		name = app.Name + "-" + suffix
		if ex2, _ := a.getProjectByName(ctx, app.User, name); ex2 != nil {
			name = app.Name + "-" + randomHex(4)
		}
	}
	now := app.CreatedAt
	if now == "" {
		now = nowISO()
	}
	p := &Project{ID: app.ProjectID, ProjectID: app.ProjectID, User: app.User, Name: name, Description: "", CreatedAt: now, UpdatedAt: nowISO()}
	if err := a.insertProject(ctx, p); err != nil {
		if isUniqueErr(err) {
			if ex, _ := a.getProjectByID(ctx, app.ProjectID); ex != nil {
				return ex
			}
			if ex, _ := a.getProjectByName(ctx, app.User, name); ex != nil {
				return ex
			}
		}
		return p
	}
	return p
}

// projectName returns the display name for a project id (best effort, no writes).
func (a *App) projectName(ctx context.Context, projectID string) string {
	if strings.TrimSpace(projectID) == "" {
		return ""
	}
	if p, _ := a.getProjectByID(ctx, projectID); p != nil {
		return p.Name
	}
	return ""
}

// resolveProjectRef resolves a project by id or name for a user.
func (a *App) resolveProjectRef(ctx context.Context, user, ref string) (*Project, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return nil, nil
	}
	if strings.HasPrefix(ref, "prj_") {
		return a.getProjectByID(ctx, ref)
	}
	return a.getProjectByName(ctx, user, ref)
}

func validProjectName(s string) bool {
	s = strings.TrimSpace(s)
	if s == "" || len([]rune(s)) > 64 {
		return false
	}
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

// listProjects returns projects materialized for every active app.
func (a *App) listProjects(ctx context.Context, user string) ([]Project, error) {
	apps, _ := a.listApps(ctx, user)
	seen := map[string]bool{}
	for i := range apps {
		seen[apps[i].ProjectID] = true
	}
	for pid := range seen {
		// materialize lazily
		for i := range apps {
			if apps[i].ProjectID == pid {
				a.ensureProjectForApp(ctx, &apps[i])
				break
			}
		}
	}
	return a.listProjectRows(ctx, user)
}

func (a *App) projectApps(ctx context.Context, user, projectID string) []AppModel {
	apps, _ := a.listApps(ctx, user)
	out := []AppModel{}
	for _, m := range apps {
		if m.ProjectID == projectID {
			out = append(out, m)
		}
	}
	return out
}

// filterAppsByProject filters apps by project id or name.
func (a *App) filterAppsByProject(ctx context.Context, user string, apps []AppModel, ref string) []AppModel {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return apps
	}
	projectID := ref
	if !strings.HasPrefix(ref, "prj_") {
		if p, _ := a.getProjectByName(ctx, user, ref); p != nil {
			projectID = p.ID
		} else {
			// also allow legacy projectId that has not been materialized yet
			projectID = ref
		}
	}
	out := []AppModel{}
	for _, m := range apps {
		if m.ProjectID == projectID {
			out = append(out, m)
		}
	}
	return out
}

/* ---------------- console project handlers ---------------- */

func (a *App) registerConsoleProjectOps(mux *http.ServeMux) {
	mux.HandleFunc("GET /console/projects", a.handleConsoleListProjects)
	mux.HandleFunc("POST /console/projects", a.handleConsoleCreateProject)
	mux.HandleFunc("GET /console/projects/{projectId}", a.handleConsoleGetProject)
	mux.HandleFunc("PATCH /console/projects/{projectId}", a.handleConsolePatchProject)
	mux.HandleFunc("DELETE /console/projects/{projectId}", a.handleConsoleDeleteProject)
	mux.HandleFunc("GET /console/projects/{projectId}/apps", a.handleConsoleProjectApps)
	mux.HandleFunc("POST /console/projects/{projectId}/deploy", a.handleConsoleProjectDeploy)
	mux.HandleFunc("GET /console/projects/{projectId}/status", a.handleConsoleProjectStatus)
	mux.HandleFunc("POST /console/projects/{projectId}/status", a.handleConsoleProjectStatus)
	mux.HandleFunc("POST /console/projects/{projectId}/rollback", a.handleConsoleProjectRollback)
	// The generic per-app batch endpoints are not implemented in this build.
	// Return an explicit capability error (not a generic 404) so clients can
	// distinguish a missing capability from a broken route and decide to fall
	// back to per-app operations.
	mux.HandleFunc("POST /console/batch", a.handleConsoleBatchUnsupported)
	mux.HandleFunc("POST /console/apps/batch", a.handleConsoleBatchUnsupported)
}

func (a *App) handleConsoleBatchUnsupported(w http.ResponseWriter, r *http.Request) {
	writeAPIError(w, newAPIError(501, "ND_E_NOT_IMPLEMENTED", "批量操作接口尚未提供："+r.URL.Path, map[string]any{"capability": "batch", "endpoint": r.URL.Path}))
}

func projectView(p *Project, apps []AppModel) map[string]any {
	statusCounts := map[string]int{}
	for _, m := range apps {
		statusCounts[m.Status]++
	}
	return map[string]any{
		"id": p.ID, "projectId": p.ID, "name": p.Name, "description": p.Description,
		"appCount": len(apps), "statusCounts": statusCounts, "createdAt": p.CreatedAt, "updatedAt": p.UpdatedAt,
	}
}

func (a *App) handleConsoleListProjects(w http.ResponseWriter, r *http.Request) {
	user := canonicalUser(consoleUser(r))
	list, err := a.listProjects(r.Context(), user)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询项目列表失败", nil))
		return
	}
	apps, _ := a.listApps(r.Context(), user)
	items := []map[string]any{}
	for i := range list {
		var pa []AppModel
		for _, m := range apps {
			if m.ProjectID == list[i].ID {
				pa = append(pa, m)
			}
		}
		items = append(items, projectView(&list[i], pa))
	}
	writeJSON(w, 200, map[string]any{"items": items, "projects": items, "total": len(items)})
}

func (a *App) handleConsoleCreateProject(w http.ResponseWriter, r *http.Request) {
	user := canonicalUser(consoleUser(r))
	var body struct {
		Name        string `json:"name"`
		Description string `json:"description"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	body.Name = strings.TrimSpace(body.Name)
	if !validProjectName(body.Name) {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "项目名称需为 1–64 个字符且不能包含控制字符", map[string]any{"field": "name"}))
		return
	}
	if ex, _ := a.getProjectByName(r.Context(), user, body.Name); ex != nil {
		writeAPIError(w, newAPIError(409, "ND_E_PROJECT_NAME_TAKEN", "同名项目已存在："+body.Name, map[string]any{"projectId": ex.ID}))
		return
	}
	now := nowISO()
	p := &Project{ID: newID("prj"), User: user, Name: body.Name, Description: strings.TrimSpace(body.Description), CreatedAt: now, UpdatedAt: now}
	p.ProjectID = p.ID
	if err := a.insertProject(r.Context(), p); err != nil {
		if isUniqueErr(err) {
			writeAPIError(w, newAPIError(409, "ND_E_PROJECT_NAME_TAKEN", "同名项目已存在："+body.Name, nil))
			return
		}
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "创建项目失败", nil))
		return
	}
	a.audit(r.Context(), "console", "", "", "create_project", RiskAuto, true, "创建项目 "+p.Name, map[string]any{"projectId": p.ID, "name": p.Name})
	writeJSON(w, 201, map[string]any{"ok": true, "project": projectView(p, nil)})
}

func (a *App) requireProject(ctx context.Context, ref string) (*Project, *apiError) {
	p, err := a.resolveProjectRef(ctx, "admin", ref)
	if err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "查询项目失败", nil)
	}
	if p == nil {
		// A legacy app projectId may not yet be materialized: materialize now.
		apps, _ := a.listApps(ctx, "admin")
		for i := range apps {
			if apps[i].ProjectID == ref {
				p = a.ensureProjectForApp(ctx, &apps[i])
				break
			}
		}
	}
	if p == nil {
		return nil, newAPIError(404, "ND_E_NOT_FOUND", "项目不存在："+ref, map[string]any{"projectId": ref, "resource": "project"})
	}
	return p, nil
}

func (a *App) handleConsoleGetProject(w http.ResponseWriter, r *http.Request) {
	p, apiErr := a.requireProject(r.Context(), r.PathValue("projectId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	apps := a.projectApps(r.Context(), canonicalUser(consoleUser(r)), p.ID)
	summaries := []map[string]any{}
	var agg struct{ releases, data, bak, logs, db, total int64 }
	for i := range apps {
		summaries = append(summaries, appSummary(a, r.Context(), &apps[i]))
		u := a.computeAppUsage(r.Context(), &apps[i])
		agg.releases += u.ReleasesBytes
		agg.data += u.DataBytes
		agg.bak += u.BackupsBytes
		agg.logs += u.LogsBytes
		agg.db += u.DBBytes
		agg.total += u.TotalBytes
	}
	v := projectView(p, apps)
	v["apps"] = summaries
	v["usage"] = map[string]any{"releasesBytes": agg.releases, "dataBytes": agg.data, "backupsBytes": agg.bak, "logsBytes": agg.logs, "dbBytes": agg.db, "totalBytes": agg.total}
	writeJSON(w, 200, map[string]any{"ok": true, "project": v, "apps": summaries, "usage": v["usage"]})
}

func (a *App) handleConsolePatchProject(w http.ResponseWriter, r *http.Request) {
	p, apiErr := a.requireProject(r.Context(), r.PathValue("projectId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	var body struct {
		Name        *string `json:"name"`
		Description *string `json:"description"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	if body.Name != nil {
		n := strings.TrimSpace(*body.Name)
		if !validProjectName(n) {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "项目名称需为 1–64 个字符且不能包含控制字符", map[string]any{"field": "name"}))
			return
		}
		if ex, _ := a.getProjectByName(r.Context(), p.User, n); ex != nil && ex.ID != p.ID {
			writeAPIError(w, newAPIError(409, "ND_E_PROJECT_NAME_TAKEN", "同名项目已存在："+n, map[string]any{"projectId": ex.ID}))
			return
		}
		p.Name = n
	}
	if body.Description != nil {
		p.Description = strings.TrimSpace(*body.Description)
	}
	if err := a.updateProject(r.Context(), p); err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "更新项目失败", nil))
		return
	}
	a.audit(r.Context(), "console", "", "", "update_project", RiskAuto, true, "更新项目 "+p.Name, map[string]any{"projectId": p.ID})
	writeJSON(w, 200, map[string]any{"ok": true, "project": projectView(p, a.projectApps(r.Context(), p.User, p.ID))})
}

func (a *App) handleConsoleDeleteProject(w http.ResponseWriter, r *http.Request) {
	p, apiErr := a.requireProject(r.Context(), r.PathValue("projectId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	apps := a.projectApps(r.Context(), p.User, p.ID)
	if len(apps) > 0 {
		writeAPIError(w, newAPIError(409, "ND_E_VALIDATION", "项目下仍有应用，不能删除（请先移除/删除应用）", map[string]any{"appCount": len(apps), "apps": appIDsOf(apps)}))
		return
	}
	if err := a.softDeleteProject(r.Context(), p.ID); err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "删除项目失败", nil))
		return
	}
	a.audit(r.Context(), "console", "", "", "delete_project", RiskAuto, true, "删除项目 "+p.Name, map[string]any{"projectId": p.ID})
	writeJSON(w, 200, map[string]any{"ok": true, "projectId": p.ID, "deleted": true})
}

func appIDsOf(apps []AppModel) []string {
	out := make([]string, 0, len(apps))
	for _, m := range apps {
		out = append(out, m.ID)
	}
	return out
}

func (a *App) handleConsoleProjectApps(w http.ResponseWriter, r *http.Request) {
	p, apiErr := a.requireProject(r.Context(), r.PathValue("projectId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	apps := a.projectApps(r.Context(), p.User, p.ID)
	items := []map[string]any{}
	for i := range apps {
		items = append(items, appSummary(a, r.Context(), &apps[i]))
	}
	writeJSON(w, 200, map[string]any{"projectId": p.ID, "items": items, "apps": items, "total": len(items)})
}

/* ---------------- batch deploy ---------------- */

type batchDeployItem struct {
	AppID         string
	BundleText    string
	PackageBase64 string
	PkgPath       string // for multipart items already written to disk
	Force         bool
	Snapshot      bool
}

func bundleRawToText(raw json.RawMessage) string {
	t := bytes.TrimSpace(raw)
	if len(t) == 0 || bytes.Equal(t, []byte("null")) {
		return ""
	}
	if t[0] == '"' {
		var s string
		if err := json.Unmarshal(t, &s); err == nil {
			return s
		}
	}
	return string(t)
}

// readBatchDeployRequest parses either JSON ({items:[{appId, bundle, packageBase64}]})
// or multipart (field "apps"/"manifest" JSON + file parts named "package:<appId>"
// or "<appId>"). Multipart temp dirs are returned for cleanup by the caller.
func (a *App) readBatchDeployRequest(r *http.Request) ([]batchDeployItem, string, *apiError) {
	ct := strings.ToLower(r.Header.Get("Content-Type"))
	if strings.HasPrefix(ct, "multipart/form-data") {
		if err := r.ParseMultipartForm(32 << 20); err != nil {
			return nil, "", newAPIError(413, "ND_E_TOO_LARGE", "批量发布上传包过大或格式错误", nil)
		}
		tmpDir, err := os.MkdirTemp(a.hostPath("/var/lib/nebula/deploy/tmp"), "batch-upload-")
		if err != nil {
			return nil, "", newAPIError(500, "ND_E_INTERNAL", "创建上传临时目录失败", nil)
		}
		cleanup := func() {
			_ = os.RemoveAll(tmpDir)
		}
		var raw struct {
			Items []struct {
				AppID      string          `json:"appId"`
				Bundle     json.RawMessage `json:"bundle"`
				Force      bool            `json:"force"`
				Snapshot   bool            `json:"snapshot"`
				PackageKey string          `json:"packageField"`
			} `json:"items"`
			Apps []struct {
				AppID  string          `json:"appId"`
				Bundle json.RawMessage `json:"bundle"`
			} `json:"apps"`
		}
		meta := r.FormValue("apps")
		if meta == "" {
			meta = r.FormValue("manifest")
		}
		if meta != "" {
			if err := json.Unmarshal([]byte(meta), &raw); err != nil {
				// Also accept a bare array of items.
				raw.Items = nil
				if err2 := json.Unmarshal([]byte(meta), &raw.Items); err2 != nil {
					_ = r.MultipartForm.RemoveAll()
					cleanup()
					return nil, "", newAPIError(400, "ND_E_BAD_REQUEST", "multipart 批量发布缺少合法的 apps/manifest JSON", nil)
				}
			}
		}
		entries := raw.Items
		if len(entries) == 0 {
			for _, x := range raw.Apps {
				entries = append(entries, struct {
					AppID      string          `json:"appId"`
					Bundle     json.RawMessage `json:"bundle"`
					Force      bool            `json:"force"`
					Snapshot   bool            `json:"snapshot"`
					PackageKey string          `json:"packageField"`
				}{AppID: x.AppID, Bundle: x.Bundle})
			}
		}
		if len(entries) == 0 {
			_ = r.MultipartForm.RemoveAll()
			cleanup()
			return nil, "", newAPIError(400, "ND_E_VALIDATION", "批量发布没有提供任何应用条目（apps/manifest）", nil)
		}
		items := make([]batchDeployItem, 0, len(entries))
		for i, e := range entries {
			it := batchDeployItem{AppID: strings.TrimSpace(e.AppID), BundleText: bundleRawToText(e.Bundle), Force: e.Force, Snapshot: e.Snapshot}
			if it.AppID == "" {
				_ = r.MultipartForm.RemoveAll()
				cleanup()
				return nil, "", newAPIError(400, "ND_E_VALIDATION", "批量发布第 "+strconvItoa(i+1)+" 项缺少 appId", nil)
			}
			key := e.PackageKey
			if key == "" {
				key = it.AppID
			}
			var f multipart.File
			var ferr error
			for _, cand := range []string{"package:" + key, "pkg:" + key, key, "package:" + it.AppID, it.AppID} {
				if file, hdr, err := r.FormFile(cand); err == nil && file != nil {
					f = file
					_ = hdr
					ferr = nil
					break
				} else if err != nil {
					ferr = err
				}
			}
			if f == nil {
				// Allow pre-uploaded packages via packageId? Not supported; item gets a clear error at execution.
				_ = ferr
				items = append(items, it)
				continue
			}
			p := filepath.Join(tmpDir, "item-"+strconvItoa(i)+"-"+randomHex(6)+".ndpack")
			out, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
			if err != nil {
				_ = f.Close()
				_ = r.MultipartForm.RemoveAll()
				cleanup()
				return nil, "", newAPIError(500, "ND_E_INTERNAL", "保存上传包失败", nil)
			}
			_, cerr := io.Copy(out, io.LimitReader(f, maxBundleBytes()+1))
			_ = out.Close()
			_ = f.Close()
			if cerr != nil {
				_ = r.MultipartForm.RemoveAll()
				cleanup()
				return nil, "", newAPIError(500, "ND_E_INTERNAL", "保存上传包失败", nil)
			}
			if st, _ := os.Stat(p); st != nil && st.Size() > maxBundleBytes() {
				_ = r.MultipartForm.RemoveAll()
				cleanup()
				return nil, "", newAPIError(413, "ND_E_TOO_LARGE", "应用 "+it.AppID+" 的上传包超过大小上限", nil)
			}
			it.PkgPath = p
			items = append(items, it)
		}
		_ = r.MultipartForm.RemoveAll()
		return items, tmpDir, nil
	}
	var body struct {
		Items []struct {
			AppID         string          `json:"appId"`
			Bundle        json.RawMessage `json:"bundle"`
			PackageBase64 string          `json:"packageBase64"`
			Force         bool            `json:"force"`
			Snapshot      bool            `json:"snapshot"`
		} `json:"items"`
	}
	if err := decodeJSON(r, &body); err != nil {
		return nil, "", decodeErrToAPI(err)
	}
	if len(body.Items) == 0 {
		return nil, "", newAPIError(400, "ND_E_VALIDATION", "批量发布没有提供任何应用条目（items）", nil)
	}
	items := make([]batchDeployItem, 0, len(body.Items))
	for i, e := range body.Items {
		it := batchDeployItem{AppID: strings.TrimSpace(e.AppID), BundleText: bundleRawToText(e.Bundle), PackageBase64: strings.TrimSpace(e.PackageBase64), Force: e.Force, Snapshot: e.Snapshot}
		if it.AppID == "" {
			return nil, "", newAPIError(400, "ND_E_VALIDATION", "批量发布第 "+strconvItoa(i+1)+" 项缺少 appId", nil)
		}
		items = append(items, it)
	}
	return items, "", nil
}

func decodeErrToAPI(err error) *apiError {
	if errors.Is(err, errBodyTooLarge) {
		return newAPIError(413, "ND_E_TOO_LARGE", err.Error(), nil)
	}
	return newAPIError(400, "ND_E_BAD_REQUEST", err.Error(), nil)
}

func strconvItoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

func (a *App) handleConsoleProjectDeploy(w http.ResponseWriter, r *http.Request) {
	p, apiErr := a.requireProject(r.Context(), r.PathValue("projectId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	items, tmpDir, apiErr2 := a.readBatchDeployRequest(r)
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	if tmpDir != "" {
		defer os.RemoveAll(tmpDir)
	}
	results := make([]map[string]any, 0, len(items))
	succeeded, failed := 0, 0
	for _, it := range items {
		res := a.executeBatchDeployItem(r.Context(), p, it, tmpDir)
		if ok, _ := res["ok"].(bool); ok {
			succeeded++
		} else {
			failed++
		}
		results = append(results, res)
	}
	resp := map[string]any{
		"ok": failed == 0, "projectId": p.ID, "total": len(results), "succeeded": succeeded, "failed": failed,
		"results": results, "items": results,
	}
	writeJSON(w, 200, resp)
}

func (a *App) executeBatchDeployItem(ctx context.Context, p *Project, it batchDeployItem, tmpDir string) (out map[string]any) {
	out = map[string]any{"appId": it.AppID}
	defer func() {
		if rec := recover(); rec != nil {
			out["ok"] = false
			out["error"] = map[string]any{"code": "ND_E_INTERNAL", "message": "批量发布单项异常"}
			out["status"] = "failed"
		}
	}()
	app, err := a.getApp(ctx, it.AppID)
	if err != nil || app == nil {
		out["ok"] = false
		out["status"] = "failed"
		out["error"] = map[string]any{"code": "ND_E_APP_NOT_FOUND", "message": "应用不存在：" + it.AppID}
		return out
	}
	out["name"] = app.Name
	if app.ProjectID != p.ID {
		out["ok"] = false
		out["status"] = "failed"
		out["error"] = map[string]any{"code": "ND_E_VALIDATION", "message": "应用不属于该项目：" + app.Name, "details": map[string]any{"appId": app.ID, "projectId": app.ProjectID}}
		return out
	}
	pkgPath := it.PkgPath
	var cleanupPkg string
	if pkgPath == "" {
		if strings.TrimSpace(it.PackageBase64) == "" {
			out["ok"] = false
			out["status"] = "failed"
			out["error"] = map[string]any{"code": "ND_E_VALIDATION", "message": "缺少 package：请提供 packageBase64 或 multipart 文件字段"}
			return out
		}
		raw, derr := base64.StdEncoding.DecodeString(it.PackageBase64)
		if derr != nil || len(raw) == 0 {
			out["ok"] = false
			out["status"] = "failed"
			out["error"] = map[string]any{"code": "ND_E_VALIDATION", "message": "packageBase64 不是合法的 base64"}
			return out
		}
		if int64(len(raw)) > maxBundleBytes() {
			out["ok"] = false
			out["status"] = "failed"
			out["error"] = map[string]any{"code": "ND_E_TOO_LARGE", "message": "产物包超过大小上限"}
			return out
		}
		if tmpDir == "" {
			tmpDir = a.hostPath("/var/lib/nebula/deploy/tmp")
		}
		_ = os.MkdirAll(tmpDir, 0o700)
		f, ferr := os.CreateTemp(tmpDir, "batch-pkg-*.ndpack")
		if ferr != nil {
			out["ok"] = false
			out["status"] = "failed"
			out["error"] = map[string]any{"code": "ND_E_INTERNAL", "message": "保存上传包失败"}
			return out
		}
		_, werr := f.Write(raw)
		_ = f.Close()
		if werr != nil {
			_ = os.Remove(f.Name())
			out["ok"] = false
			out["status"] = "failed"
			out["error"] = map[string]any{"code": "ND_E_INTERNAL", "message": "保存上传包失败"}
			return out
		}
		pkgPath = f.Name()
		cleanupPkg = pkgPath
		defer os.Remove(cleanupPkg)
	}
	if strings.TrimSpace(it.BundleText) == "" {
		out["ok"] = false
		out["status"] = "failed"
		out["error"] = map[string]any{"code": "ND_E_BUNDLE_INVALID", "message": "缺少 bundle.json 文本"}
		return out
	}
	if ent := len(it.BundleText); ent == 0 {
		_ = ent
	}
	res, apiErr := a.Deploy(ctx, DeployInput{
		AppID: app.ID, PkgPath: pkgPath, BundleRaw: []byte(it.BundleText), Force: it.Force, Snapshot: it.Snapshot,
		Actor: "console", TokenID: "",
	})
	if apiErr != nil {
		out["ok"] = false
		out["status"] = "failed"
		out["error"] = map[string]any{"code": apiErr.Code, "message": apiErr.Message, "details": apiErr.Details}
		out["errorCode"] = apiErr.Code
		out["httpStatus"] = apiErr.Status
		return out
	}
	ok := res.OK && (res.Status == "succeeded" || res.Status == "noop")
	out["ok"] = ok
	out["status"] = res.Status
	out["version"] = res.Version
	out["deployId"] = res.DeployID
	out["url"] = res.URL
	out["tempUrl"] = res.TempURL
	if res.Error != nil {
		out["error"] = res.Error
	}
	if res.Message != "" {
		out["message"] = res.Message
	}
	return out
}

/* ---------------- project status / rollback ---------------- */

func (a *App) projectStatusItems(ctx context.Context, apps []AppModel, appFilter map[string]bool) []map[string]any {
	items := make([]map[string]any, 0, len(apps))
	for i := range apps {
		app := &apps[i]
		if len(appFilter) > 0 && !appFilter[app.ID] && !appFilter[app.Name] {
			continue
		}
		item := map[string]any{
			"appId": app.ID, "name": app.Name, "projectId": app.ProjectID, "environment": app.Environment, "stack": app.Stack,
			"status": app.Status, "currentVersion": app.CurrentVersion, "previousVersion": app.PreviousVersion,
			"url": a.appURL(ctx, app), "tempUrl": a.tempURL(app), "port": app.Port, "quota": app.Quota,
			"health": map[string]any{"status": app.Status},
			"usage":  a.appUsageView(ctx, app),
			"ok":     true,
		}
		if last, _ := a.lastDeployment(ctx, app.ID); last != nil {
			item["lastDeploy"] = map[string]any{
				"deployId": last.ID, "version": last.Version, "kind": last.Kind, "status": last.Status,
				"errorCode": last.ErrorCode, "errorMessage": last.ErrorMessage, "finishedAt": last.FinishedAt,
			}
			item["health"] = map[string]any{"status": app.Status, "lastDeploy": item["lastDeploy"]}
		}
		if bindings, _ := a.listAppDatabases(ctx, app.ID); len(bindings) > 0 {
			item["databases"] = len(bindings)
		}
		if doms, _ := a.listDomains(ctx, app.ID, false); len(doms) > 0 {
			item["domains"] = len(doms)
		}
		items = append(items, item)
	}
	return items
}

func (a *App) handleConsoleProjectStatus(w http.ResponseWriter, r *http.Request) {
	p, apiErr := a.requireProject(r.Context(), r.PathValue("projectId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	filter := map[string]bool{}
	var body struct {
		AppIDs []string `json:"appIds"`
	}
	if r.Method == http.MethodPost && r.ContentLength > 0 {
		_ = decodeJSON(r, &body)
		for _, id := range body.AppIDs {
			filter[strings.TrimSpace(id)] = true
		}
	}
	apps := a.projectApps(r.Context(), p.User, p.ID)
	items := a.projectStatusItems(r.Context(), apps, filter)
	writeJSON(w, 200, map[string]any{"ok": true, "projectId": p.ID, "items": items, "apps": items, "total": len(items), "sampledAt": nowISO()})
}

func (a *App) handleConsoleProjectRollback(w http.ResponseWriter, r *http.Request) {
	p, apiErr := a.requireProject(r.Context(), r.PathValue("projectId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	var body struct {
		ToVersion int      `json:"toVersion"`
		Reason    string   `json:"reason"`
		AppIDs    []string `json:"appIds"`
	}
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &body); err != nil {
			writeDecodeErr(w, err)
			return
		}
	}
	if body.ToVersion < 0 {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "toVersion 不能为负", map[string]any{"field": "toVersion"}))
		return
	}
	filter := map[string]bool{}
	for _, id := range body.AppIDs {
		filter[strings.TrimSpace(id)] = true
	}
	apps := a.projectApps(r.Context(), p.User, p.ID)
	reason := nonBlankOr(body.Reason, "project batch rollback")
	results := []map[string]any{}
	succeeded, failed := 0, 0
	for i := range apps {
		app := &apps[i]
		if len(filter) > 0 && !filter[app.ID] && !filter[app.Name] {
			continue
		}
		item := map[string]any{"appId": app.ID, "name": app.Name}
		if body.ToVersion == 0 && app.PreviousVersion <= 0 {
			item["ok"] = false
			item["status"] = "failed"
			item["error"] = map[string]any{"code": "ND_E_VALIDATION", "message": "没有可回滚的上一版本"}
			failed++
			results = append(results, item)
			continue
		}
		res, apiErr2 := a.RollbackTo(r.Context(), app.ID, body.ToVersion, reason, "console", "")
		if apiErr2 != nil {
			item["ok"] = false
			item["status"] = "failed"
			item["error"] = map[string]any{"code": apiErr2.Code, "message": apiErr2.Message, "details": apiErr2.Details}
			failed++
			results = append(results, item)
			continue
		}
		item["ok"] = true
		item["status"] = res.Status
		item["version"] = res.Version
		item["deployId"] = res.DeployID
		item["message"] = res.Message
		succeeded++
		results = append(results, item)
	}
	a.audit(r.Context(), "console", "", "", "batch_rollback", RiskAuto, failed == 0, "项目批量回滚："+p.Name, map[string]any{"projectId": p.ID, "toVersion": body.ToVersion, "succeeded": succeeded, "failed": failed})
	writeJSON(w, 200, map[string]any{"ok": failed == 0, "projectId": p.ID, "total": len(results), "succeeded": succeeded, "failed": failed, "results": results, "items": results})
}

// ensureProjectForNewApp creates a default project row named after a newly
// created app when no project was specified.
func (a *App) ensureProjectForNewApp(ctx context.Context, app *AppModel) *Project {
	if app == nil {
		return nil
	}
	if p, _ := a.getProjectByID(ctx, app.ProjectID); p != nil {
		return p
	}
	now := nowISO()
	p := &Project{ID: app.ProjectID, ProjectID: app.ProjectID, User: app.User, Name: app.Name, Description: "", CreatedAt: now, UpdatedAt: now}
	if app.CreatedAt != "" {
		p.CreatedAt = app.CreatedAt
	}
	if err := a.insertProject(ctx, p); err != nil {
		if isUniqueErr(err) {
			if ex, _ := a.getProjectByID(ctx, app.ProjectID); ex != nil {
				return ex
			}
			// name collision: fallback unique name
			p.Name = app.Name + "-" + randomHex(4)
			if err2 := a.insertProject(ctx, p); err2 != nil {
				if ex, _ := a.getProjectByID(ctx, app.ProjectID); ex != nil {
					return ex
				}
			}
		}
	}
	return p
}

var _ = time.Now
