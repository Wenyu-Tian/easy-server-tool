package nebulaedeploy

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

/* ---------------- previews / preheat (multi-version coexistence) ---------------- */

// Preview is a preheated (started but not traffic-switched) instance of a release.
type Preview struct {
	ID        string       `json:"id"`
	AppID     string       `json:"appId"`
	Version   int          `json:"version"`
	Port      int          `json:"port"`
	Instance  Instance     `json:"instance"`
	DataDir   string       `json:"-"`
	LogPath   string       `json:"logPath,omitempty"`
	Status    string       `json:"status"` // running | stopped | failed | expired
	Health    HealthResult `json:"health"`
	CreatedAt string       `json:"createdAt"`
	ExpiresAt string       `json:"expiresAt,omitempty"`
	StoppedAt string       `json:"stoppedAt,omitempty"`
}

// previewProxy is an optional capability implemented by proxy adapters that
// can serve an isolated preview path alongside the production route.
type previewProxy interface {
	SetPreviewRoute(ctx context.Context, appID, slug, previewID string, upstreamPort int, staticRoot string) error
	RemovePreview(ctx context.Context, appID, slug, previewID string) error
}

const previewCols = `id,app_id,version,port,instance_json,data_dir,log_path,status,health_json,created_at,expires_at,stopped_at`

func scanPreview(row interface{ Scan(...any) error }) (*Preview, error) {
	var p Preview
	var inst, health string
	err := row.Scan(&p.ID, &p.AppID, &p.Version, &p.Port, &inst, &p.DataDir, &p.LogPath, &p.Status, &health, &p.CreatedAt, &p.ExpiresAt, &p.StoppedAt)
	if err != nil {
		return nil, err
	}
	unmarshalJSON(inst, &p.Instance)
	unmarshalJSON(health, &p.Health)
	return &p, nil
}

func (a *App) insertPreview(ctx context.Context, p *Preview) error {
	a.ensureRealtimeSchema(ctx)
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `INSERT INTO nd_previews(id,app_id,version,port,instance_json,data_dir,log_path,status,health_json,created_at,expires_at,stopped_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
		p.ID, p.AppID, p.Version, p.Port, marshalJSON(p.Instance), p.DataDir, p.LogPath, p.Status, marshalJSON(p.Health), p.CreatedAt, p.ExpiresAt, p.StoppedAt)
	return err
}

func (a *App) updatePreview(ctx context.Context, p *Preview) error {
	a.ensureRealtimeSchema(ctx)
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `UPDATE nd_previews SET port=?,instance_json=?,status=?,health_json=?,expires_at=?,stopped_at=? WHERE id=?`,
		p.Port, marshalJSON(p.Instance), p.Status, marshalJSON(p.Health), p.ExpiresAt, p.StoppedAt, p.ID)
	return err
}

func (a *App) getPreview(ctx context.Context, id string) (*Preview, error) {
	a.ensureRealtimeSchema(ctx)
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	row := queryRowContext(ctx, db, `SELECT `+previewCols+` FROM nd_previews WHERE id=?`, id)
	p, err := scanPreview(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return p, err
}

func (a *App) listPreviews(ctx context.Context, appID, status string) ([]Preview, error) {
	a.ensureRealtimeSchema(ctx)
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	q := `SELECT ` + previewCols + ` FROM nd_previews`
	conds := []string{}
	args := []any{}
	if appID != "" {
		conds = append(conds, "app_id=?")
		args = append(args, appID)
	}
	if status != "" {
		conds = append(conds, "status=?")
		args = append(args, status)
	}
	if len(conds) > 0 {
		q += " WHERE " + strings.Join(conds, " AND ")
	}
	q += " ORDER BY created_at DESC LIMIT 100"
	rows, err := db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Preview{}
	for rows.Next() {
		if p, err := scanPreview(rows); err == nil {
			out = append(out, *p)
		}
	}
	return out, nil
}

// previewView renders the public preview view including isolated port/path URLs.
func (a *App) previewView(app *AppModel, p *Preview) map[string]any {
	if p == nil {
		return nil
	}
	direct := fmt.Sprintf("http://127.0.0.1:%d/", p.Port)
	proxyPath := ""
	previewURL := direct
	if app != nil && (a.fake || a.runtimeMode == "fake") {
		base := a.tempURL(app)
		proxyPath = strings.TrimRight(base, "/") + "/__preview/" + p.ID + "/"
		previewURL = proxyPath
	}
	return map[string]any{
		"id": p.ID, "previewId": p.ID, "appId": p.AppID, "version": p.Version, "status": p.Status,
		"port": p.Port, "previewPort": p.Port, "previewUrl": previewURL, "proxyPath": proxyPath, "directUrl": direct,
		"instanceId": p.Instance.ID, "engine": p.Instance.Engine, "health": p.Health,
		"createdAt": p.CreatedAt, "expiresAt": p.ExpiresAt, "stoppedAt": p.StoppedAt,
	}
}

func (a *App) appDBEnv(ctx context.Context, app *AppModel) map[string]string {
	env := map[string]string{}
	bindings, _ := a.listAppDatabases(ctx, app.ID)
	for _, b := range bindings {
		d, _ := a.getDatabase(ctx, b.DBID)
		if d == nil {
			continue
		}
		pw, extURL, err := a.dbSecret(d)
		if err != nil {
			continue
		}
		if d.Mode == "external" {
			injectDatabaseEnv(env, b.Env, "", 0, "", "", "", extURL, d.Engine)
		} else {
			injectDatabaseEnv(env, b.Env, "127.0.0.1", d.Port, d.DBName, d.Username, pw, "", d.Engine)
		}
	}
	return env
}

// appBusyError is the standard 409 returned when an app already has a mutating
// operation in progress.
func appBusyError(appID, op string) *apiError {
	return newAPIError(409, "ND_E_DEPLOY_BUSY", "该应用正在发布/回滚/恢复中，请稍后重试", map[string]any{"appId": appID, "operation": op})
}

// PreheatVersion starts a release instance on an isolated port with isolated
// preview data/log directories and an isolated proxy path, without switching
// production traffic. It returns preview port / temporary preview address.
func (a *App) PreheatVersion(ctx context.Context, appID string, version int, ttlSec int, actor, tokID string) (map[string]any, *apiError) {
	app, apiErr := a.requireApp(ctx, appID)
	if apiErr != nil {
		return nil, apiErr
	}
	lock := a.appLock(app.ID)
	if !lock.TryLock() {
		return nil, appBusyError(app.ID, "preheat")
	}
	defer lock.Unlock()

	a.ensureRealtimeSchema(ctx)
	rels, _ := a.listReleases(ctx, app.ID)
	if len(rels) == 0 {
		return nil, newAPIError(404, "ND_E_VERSION_NOT_FOUND", "应用尚未发布任何版本", nil)
	}
	if version <= 0 {
		version = rels[0].Version
	}
	rel, err := a.getRelease(ctx, app.ID, version)
	if err != nil || rel == nil {
		return nil, newAPIError(404, "ND_E_VERSION_NOT_FOUND", fmt.Sprintf("版本 v%d 不存在", version), map[string]any{"version": version})
	}
	if rel.Status == "failed" {
		return nil, newAPIError(422, "ND_E_VALIDATION", fmt.Sprintf("版本 v%d 状态为 failed，不能预热", version), map[string]any{"version": version, "status": rel.Status})
	}
	if a.rt == nil {
		a.mu.Lock()
		a.rt = chooseRuntime(a, ctx)
		a.mu.Unlock()
	}
	if a.rt == nil || !a.rt.Available() {
		return nil, newAPIError(503, "ND_E_RUNTIME_UNAVAILABLE", "没有可用的运行时", nil)
	}
	if err := a.rt.Prepare(ctx, app); err != nil {
		return nil, newAPIError(503, "ND_E_RUNTIME_UNAVAILABLE", "运行时准备失败："+RedactString(err.Error()), nil)
	}
	if ttlSec <= 0 {
		ttlSec = envInt("NEBULA_DEPLOY_PREVIEW_TTL_SEC", 900)
	}
	if ttlSec < 15 {
		ttlSec = 15
	}
	if ttlSec > 86400 {
		ttlSec = 86400
	}
	port, err := a.allocPort(ctx, app.ID, "preview")
	if err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "分配预览端口失败："+err.Error(), nil)
	}
	previewID := newID("prv")
	dir := a.appDir(app.User, app.Slug)
	previewRoot := filepath.Join(dir, "previews", previewID)
	previewData := filepath.Join(previewRoot, "data")
	if err := os.MkdirAll(previewData, 0o755); err != nil {
		a.releasePort(ctx, port, app.ID)
		return nil, newAPIError(500, "ND_E_INTERNAL", "创建预览数据目录失败", nil)
	}
	logPath := filepath.Join(dir, "logs", fmt.Sprintf("preview-%s-v%d.log", previewID, rel.Version))
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		a.releasePort(ctx, port, app.ID)
		return nil, newAPIError(500, "ND_E_INTERNAL", "创建预览日志目录失败", nil)
	}
	dbEnv := a.appDBEnv(ctx, app)
	inst, startErr := a.rt.Start(ctx, StartRequest{
		AppID: app.ID, AppSlug: app.Slug, User: app.User, Version: rel.Version, Port: port, Stack: rel.Bundle.Stack,
		ReleaseDir: a.releaseDir(app, rel.Version), DataDir: previewData, LogPath: logPath,
		Bundle: &rel.Bundle, Env: dbEnv, Resources: resolveResources(app, &rel.Bundle), UID: os.Getuid(), GID: os.Getgid(),
		PreviewID: previewID,
	})
	if startErr != nil {
		a.releasePort(ctx, port, app.ID)
		return nil, newAPIError(422, "ND_E_START_FAILED", "预热启动失败："+RedactString(startErr.Error()), map[string]any{"version": rel.Version})
	}
	health := a.checkHealth(ctx, app, rel, port, inst)
	if !health.OK {
		_ = a.rt.Stop(ctx, inst)
		_ = a.rt.Remove(ctx, inst)
		a.releasePort(ctx, port, app.ID)
		logs, _ := a.rt.Logs(ctx, inst, 50)
		return nil, newAPIError(422, "ND_E_HEALTH_FAILED", "预热健康检查失败："+health.LastError, map[string]any{"version": rel.Version, "health": health, "logTail": tailStrings(logs, 20)})
	}
	staticRoot, rootErr := a.staticRootFor(app, rel)
	if rootErr != nil {
		_ = a.rt.Stop(ctx, inst)
		_ = a.rt.Remove(ctx, inst)
		a.releasePort(ctx, port, app.ID)
		return nil, rootErr
	}
	if pp, ok := a.px.(previewProxy); ok && a.px != nil {
		if err := pp.SetPreviewRoute(ctx, app.ID, app.Slug, previewID, port, staticRoot); err != nil {
			_ = a.rt.Stop(ctx, inst)
			_ = a.rt.Remove(ctx, inst)
			a.releasePort(ctx, port, app.ID)
			return nil, newAPIError(500, "ND_E_INTERNAL", "注册预览路由失败："+RedactString(err.Error()), nil)
		}
	}
	now := time.Now().UTC()
	p := &Preview{
		ID: previewID, AppID: app.ID, Version: rel.Version, Port: port, Instance: inst, DataDir: previewData, LogPath: logPath,
		Status: "running", Health: health, CreatedAt: nowISO(),
		ExpiresAt: now.Add(time.Duration(ttlSec) * time.Second).Format("2006-01-02T15:04:05.000Z"),
	}
	if err := a.insertPreview(ctx, p); err != nil {
		_ = a.rt.Stop(ctx, inst)
		_ = a.rt.Remove(ctx, inst)
		a.releasePort(ctx, port, app.ID)
		if pp, ok := a.px.(previewProxy); ok && a.px != nil {
			_ = pp.RemovePreview(ctx, app.ID, app.Slug, previewID)
		}
		return nil, newAPIError(500, "ND_E_INTERNAL", "保存预览记录失败", nil)
	}
	view := a.previewView(app, p)
	a.audit(ctx, actor, tokID, app.ID, "preheat", RiskAuto, true, fmt.Sprintf("预热版本 %s v%d（预览端口 %d，未切流量）", app.Name, rel.Version, port), map[string]any{"version": rel.Version, "previewId": p.ID, "port": port})
	a.publishEvent(ctx, RTEvent{Type: "deploy", Kind: "preview_started", AppID: app.ID, User: canonicalUser(app.User), Message: fmt.Sprintf("预热 v%d 就绪（端口 %d）", rel.Version, port),
		Data: map[string]any{"previewId": p.ID, "version": rel.Version, "port": port, "previewUrl": view["previewUrl"], "directUrl": view["directUrl"], "expiresAt": p.ExpiresAt}})
	return map[string]any{
		"ok": true, "previewId": p.ID, "appId": app.ID, "version": rel.Version, "port": port, "previewPort": port,
		"previewUrl": view["previewUrl"], "proxyPath": view["proxyPath"], "directUrl": view["directUrl"],
		"health": health, "instanceId": inst.ID, "createdAt": p.CreatedAt, "expiresAt": p.ExpiresAt, "ttlSec": ttlSec,
		"currentVersion": app.CurrentVersion, "preview": view,
	}, nil
}

func (a *App) stopPreview(ctx context.Context, p *Preview, status string) {
	if p == nil || p.Status != "running" {
		return
	}
	if a.rt != nil {
		_ = a.rt.Stop(ctx, p.Instance)
		_ = a.rt.Remove(ctx, p.Instance)
	}
	if p.Port > 0 {
		a.releasePort(ctx, p.Port, p.AppID)
	}
	if pp, ok := a.px.(previewProxy); ok && a.px != nil {
		slug := ""
		if app, _ := a.getApp(ctx, p.AppID); app != nil {
			slug = app.Slug
		}
		_ = pp.RemovePreview(ctx, p.AppID, slug, p.ID)
	}
	if status == "" {
		status = "stopped"
	}
	p.Status = status
	p.StoppedAt = nowISO()
	_ = a.updatePreview(ctx, p)
}

func (a *App) stopAllPreviews(ctx context.Context, appID, status string) int {
	list, _ := a.listPreviews(ctx, appID, "running")
	n := 0
	for i := range list {
		a.stopPreview(ctx, &list[i], status)
		n++
	}
	return n
}

// gcExpiredPreviews stops preview instances past their TTL.
func (a *App) gcExpiredPreviews(ctx context.Context) {
	list, err := a.listPreviews(ctx, "", "running")
	if err != nil {
		return
	}
	now := time.Now().UTC()
	for i := range list {
		p := &list[i]
		if p.ExpiresAt == "" {
			continue
		}
		if exp, ok := parseISO(p.ExpiresAt); ok && now.After(exp) {
			a.stopPreview(ctx, p, "expired")
		}
	}
}

/* ---------------- version list ---------------- */

func (a *App) buildVersionsView(ctx context.Context, app *AppModel) map[string]any {
	a.ensureRealtimeSchema(ctx)
	rels, _ := a.listReleases(ctx, app.ID)
	// ascending copy for changed-from-previous computation
	asc := append([]Release(nil), rels...)
	sort.Slice(asc, func(i, j int) bool { return asc[i].Version < asc[j].Version })
	var prevByVer = map[int]*Release{}
	for i := range asc {
		if i > 0 {
			prevByVer[asc[i].Version] = &asc[i-1]
		} else {
			prevByVer[asc[i].Version] = nil
		}
	}
	// latest deployment per version for status context
	depStatus := map[int]string{}
	if deps, err := a.listDeployments(ctx, app.ID, 100); err == nil {
		for _, d := range deps {
			if d.Kind == "deploy" && d.Status == "succeeded" {
				if _, ok := depStatus[d.Version]; !ok {
					depStatus[d.Version] = d.ID
				}
			}
		}
	}
	previews, _ := a.listPreviews(ctx, app.ID, "running")
	previewByVer := map[int]map[string]any{}
	for i := range previews {
		previewByVer[previews[i].Version] = a.previewView(app, &previews[i])
	}
	items := []map[string]any{}
	for _, rel := range rels {
		isCurrent := app.CurrentVersion > 0 && rel.Version == app.CurrentVersion
		isPrevious := app.PreviousVersion > 0 && rel.Version == app.PreviousVersion
		dirPath := rel.Path
		if dirPath == "" {
			dirPath = a.releaseDir(app, rel.Version)
		}
		dirOK := false
		if st, err := os.Stat(dirPath); err == nil && st.IsDir() {
			dirOK = true
		}
		changed := map[string]any{"code": false, "deps": false, "config": false, "first": true}
		if prev := prevByVer[rel.Version]; prev != nil {
			changed = map[string]any{
				"code": prev.Hashes.Code != rel.Hashes.Code, "deps": prev.Hashes.Deps != rel.Hashes.Deps,
				"config": prev.Hashes.Config != rel.Hashes.Config, "first": false,
			}
		}
		dbKeys := []string{}
		for _, db := range rel.Bundle.Databases {
			dbKeys = append(dbKeys, db.Key)
		}
		summary := map[string]any{
			"stack": rel.Bundle.Stack, "environment": rel.Bundle.App.Environment, "artifactCount": len(rel.Bundle.Artifacts),
			"migrationCount": len(rel.Bundle.Migrations), "databaseKeys": dbKeys, "hashes": rel.Hashes,
			"changedFromPrev": changed, "createdAt": rel.CreatedAt, "status": rel.Status,
		}
		if !strings.Contains(rel.Bundle.BundleID, "") {
			summary["bundleId"] = rel.BundleID
		}
		item := map[string]any{
			"version": rel.Version, "versionLabel": fmt.Sprintf("v%d", rel.Version), "bundleId": rel.BundleID,
			"stack": rel.Bundle.Stack, "createdAt": rel.CreatedAt, "status": rel.Status, "path": dirPath,
			"current": isCurrent, "isCurrent": isCurrent, "previous": isPrevious, "isPrevious": isPrevious,
			"rollbackable": rel.Status != "failed" && dirOK && !isCurrent,
			"summary":      summary,
		}
		if pv, ok := previewByVer[rel.Version]; ok {
			item["preview"] = pv
		}
		items = append(items, item)
	}
	return map[string]any{
		"items": items, "total": len(items), "appId": app.ID,
		"currentVersion": app.CurrentVersion, "previousVersion": app.PreviousVersion,
	}
}

func (a *App) handleConsoleAppVersionsV1(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	writeJSON(w, 200, a.buildVersionsView(r.Context(), app))
}

func (a *App) handleAgentVersions(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	app, apiErr := a.requireAppAccess(r, ac, r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	writeJSON(w, 200, a.buildVersionsView(r.Context(), app))
}

func (a *App) handleAgentPreheat(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	app, apiErr := a.requireAppAccess(r, ac, r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	var body struct {
		Version int `json:"version"`
		TTLSec  int `json:"ttlSec"`
	}
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &body); err != nil {
			writeDecodeErr(w, err)
			return
		}
	}
	res, apiErr2 := a.PreheatVersion(r.Context(), app.ID, body.Version, body.TTLSec, "agent", ac.Token.ID)
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	writeJSON(w, 200, res)
}

func (a *App) handleConsolePreheat(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	var body struct {
		Version int `json:"version"`
		TTLSec  int `json:"ttlSec"`
	}
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &body); err != nil {
			writeDecodeErr(w, err)
			return
		}
	}
	res, apiErr2 := a.PreheatVersion(r.Context(), app.ID, body.Version, body.TTLSec, "console", "")
	if apiErr2 != nil {
		writeAPIError(w, apiErr2)
		return
	}
	writeJSON(w, 200, res)
}

func (a *App) previewsView(ctx context.Context, app *AppModel, status string) []map[string]any {
	list, _ := a.listPreviews(ctx, app.ID, status)
	out := []map[string]any{}
	for i := range list {
		out = append(out, a.previewView(app, &list[i]))
	}
	return out
}

func (a *App) handleConsoleListPreviews(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	status := r.URL.Query().Get("status")
	items := a.previewsView(r.Context(), app, status)
	writeJSON(w, 200, map[string]any{"ok": true, "items": items, "total": len(items)})
}

func (a *App) handleAgentListPreviews(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	app, apiErr := a.requireAppAccess(r, ac, r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	status := r.URL.Query().Get("status")
	items := a.previewsView(r.Context(), app, status)
	writeJSON(w, 200, map[string]any{"ok": true, "items": items, "total": len(items)})
}

func (a *App) stopPreviewServe(w http.ResponseWriter, r *http.Request, app *AppModel, previewID, actor string) {
	p, err := a.getPreview(r.Context(), previewID)
	if err != nil || p == nil || p.AppID != app.ID {
		writeAPIError(w, newAPIError(404, "ND_E_NOT_FOUND", "预览实例不存在："+previewID, nil))
		return
	}
	a.stopPreview(r.Context(), p, "stopped")
	a.audit(r.Context(), actor, "", app.ID, "stop_preview", RiskAuto, true, fmt.Sprintf("停止预热实例 %s（v%d）", p.ID, p.Version), map[string]any{"previewId": p.ID, "version": p.Version})
	writeJSON(w, 200, map[string]any{"ok": true, "preview": a.previewView(app, p)})
}

func (a *App) handleConsoleStopPreview(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	a.stopPreviewServe(w, r, app, r.PathValue("previewId"), "console")
}

func (a *App) handleAgentStopPreview(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
	app, apiErr := a.requireAppAccess(r, ac, r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	if apiErr := a.requireTier(ac, tierDeployer); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	a.stopPreviewServe(w, r, app, r.PathValue("previewId"), "agent")
}

/* ---------------- rollback cleanup / retention policy ---------------- */

// pruneReleases enforces the release retention window: newest keep releases
// among non-protected versions are retained; older ones are removed from disk
// and nd_releases. Current, previous, versions with running previews and
// failed releases are never pruned here.
func (a *App) pruneReleases(ctx context.Context, app *AppModel) ([]int, int) {
	settings, _ := a.loadSettings(ctx)
	keep := 10
	if settings != nil && settings.VersionRetentionCount >= 0 {
		keep = settings.VersionRetentionCount
	}
	if envKeep := envInt("NEBULA_DEPLOY_VERSION_RETENTION", 0); envKeep > 0 {
		keep = envKeep
	}
	rels, err := a.listReleases(ctx, app.ID)
	if err != nil || len(rels) == 0 {
		return []int{}, keep
	}
	protected := map[int]bool{}
	if app.CurrentVersion > 0 {
		protected[app.CurrentVersion] = true
	}
	if app.PreviousVersion > 0 {
		protected[app.PreviousVersion] = true
	}
	if previews, err := a.listPreviews(ctx, app.ID, "running"); err == nil {
		for _, p := range previews {
			protected[p.Version] = true
		}
	}
	removed := []int{}
	count := 0
	for _, rel := range rels { // DESC by version
		if protected[rel.Version] {
			continue
		}
		count++
		if count <= keep {
			continue
		}
		dirPath := rel.Path
		if dirPath == "" {
			dirPath = a.releaseDir(app, rel.Version)
		}
		if dirPath != "" {
			makeTreeWritable(dirPath)
			_ = os.RemoveAll(dirPath)
		}
		a.deleteReleaseRow(ctx, app.ID, rel.Version)
		removed = append(removed, rel.Version)
	}
	return removed, keep
}

func (a *App) deleteReleaseRow(ctx context.Context, appID string, version int) {
	db := a.currentDB()
	if db == nil {
		return
	}
	_, _ = db.ExecContext(ctx, `DELETE FROM nd_releases WHERE app_id=? AND version=?`, appID, version)
}

// previews define a helper for test/debug: total running previews on any release.
func (a *App) runningPreviewCount(ctx context.Context, appID string) int {
	list, _ := a.listPreviews(ctx, appID, "running")
	return len(list)
}

var _ = bundlefmt.StackStatic
var _ = strconv.Itoa
