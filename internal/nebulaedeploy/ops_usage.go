package nebulaedeploy

import (
	"context"
	"math"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

// effectiveQuota fills unset fields of an app quota from ops defaults.
func effectiveQuota(q AppQuota, ops *OpsSettings) AppQuota {
	if ops == nil {
		d := defaultOpsSettings()
		ops = &d
	}
	out := q
	if out.MemoryMb <= 0 {
		out.MemoryMb = ops.DefaultMemoryMb
	}
	if out.CPU <= 0 {
		out.CPU = ops.DefaultCPU
	}
	if out.DiskMb <= 0 {
		out.DiskMb = ops.DefaultDiskMb
	}
	if out.Pids <= 0 {
		out.Pids = ops.DefaultPids
	}
	return out
}

// UsageBreakdown is the per-app resource usage snapshot.
type UsageBreakdown struct {
	AppID         string          `json:"appId"`
	ProjectID     string          `json:"projectId,omitempty"`
	Name          string          `json:"name"`
	Status        string          `json:"status,omitempty"`
	User          string          `json:"user,omitempty"`
	ReleasesBytes int64           `json:"releasesBytes"`
	DataBytes     int64           `json:"dataBytes"`
	BackupsBytes  int64           `json:"backupsBytes"`
	LogsBytes     int64           `json:"logsBytes"`
	DBBytes       int64           `json:"dbBytes"`
	TotalBytes    int64           `json:"totalBytes"`
	Quota         AppQuota        `json:"quota"`
	LimitBytes    int64           `json:"limitBytes"`
	UsagePercent  float64         `json:"usagePercent"`
	OverQuota     bool            `json:"overQuota"`
	Over          []string        `json:"over"`
	DBs           []DBUsageDetail `json:"databases,omitempty"`
	SampledAt     string          `json:"sampledAt,omitempty"`
}

// DBUsageDetail reports a bound database's data size and quota state.
type DBUsageDetail struct {
	DBID      string `json:"dbId"`
	Name      string `json:"name"`
	Engine    string `json:"engine"`
	DataBytes int64  `json:"dataBytes"`
	QuotaMb   int    `json:"quotaMb"`
	OverQuota bool   `json:"overQuota"`
}

// computeAppUsage measures on-disk sizes for an app.
func (a *App) computeAppUsage(ctx context.Context, app *AppModel) UsageBreakdown {
	dir := a.appDir(app.User, app.Slug)
	u := UsageBreakdown{
		AppID: app.ID, ProjectID: app.ProjectID, Name: app.Name, Status: app.Status, User: app.User,
		ReleasesBytes: dirSize(filepath.Join(dir, "releases")),
		DataBytes:     dirSize(filepath.Join(dir, "data")),
		BackupsBytes:  dirSize(filepath.Join(dir, "backups")),
		LogsBytes:     dirSize(filepath.Join(dir, "logs")),
		Over:          []string{},
	}
	bindings, _ := a.listAppDatabases(ctx, app.ID)
	seen := map[string]bool{}
	for _, b := range bindings {
		if seen[b.DBID] {
			continue
		}
		seen[b.DBID] = true
		d, _ := a.getDatabase(ctx, b.DBID)
		if d == nil || d.Mode == "external" {
			continue
		}
		sz := dirSize(a.dbDataDir(d))
		// also count dumps size? databases size is data volume; keep dumps under backups category of the db itself
		u.DBBytes += sz
		overDB := d.QuotaMb > 0 && sz > int64(d.QuotaMb)<<20
		u.DBs = append(u.DBs, DBUsageDetail{DBID: d.ID, Name: d.Name, Engine: d.Engine, DataBytes: sz, QuotaMb: d.QuotaMb, OverQuota: overDB})
		if overDB && !containsStr(u.Over, "database") {
			u.Over = append(u.Over, "database")
		}
	}
	u.TotalBytes = u.ReleasesBytes + u.DataBytes + u.BackupsBytes + u.LogsBytes + u.DBBytes
	ops := a.loadOpsSettings(ctx)
	u.Quota = effectiveQuota(app.Quota, ops)
	u.LimitBytes = int64(u.Quota.DiskMb) << 20
	if u.LimitBytes > 0 {
		u.UsagePercent = math.Round(float64(u.TotalBytes)/float64(u.LimitBytes)*10000) / 100
	}
	if u.LimitBytes > 0 && u.TotalBytes > u.LimitBytes {
		u.OverQuota = true
		if !containsStr(u.Over, "disk") {
			u.Over = append([]string{"disk"}, u.Over...)
		}
	}
	if len(u.Over) > 0 {
		u.OverQuota = true
	}
	return u
}

// serverDiskInfo returns the system disk snapshot and threshold state.
func (a *App) serverDiskInfo(ctx context.Context) map[string]any {
	ops := a.loadOpsSettings(ctx)
	st := a.ops()
	st.diskMu.Lock()
	cached, has := st.diskHasStat, st.diskAt.Add(2*time.Second).After(time.Now())
	ds := st.diskStat
	st.diskMu.Unlock()
	rootPath := a.hostPath("/")
	if !(has && cached) {
		ds, ok := statDisk(rootPath)
		if ok {
			st.diskMu.Lock()
			st.diskStat = ds
			st.diskAt = time.Now()
			st.diskHasStat = true
			st.diskMu.Unlock()
		}
	}
	low := false
	if ds.TotalBytes > 0 {
		if ds.UsedPct >= ops.DiskWarnPercent {
			low = true
		}
		if ops.MinFreeDiskMb > 0 && ds.FreeBytes < uint64(ops.MinFreeDiskMb)<<20 {
			low = true
		}
	}
	return map[string]any{
		"path": ds.Path, "totalBytes": ds.TotalBytes, "usedBytes": ds.UsedBytes, "freeBytes": ds.FreeBytes,
		"usedPercent": math.Round(ds.UsedPct*100) / 100, "diskWarnPercent": ops.DiskWarnPercent,
		"minFreeDiskMb": ops.MinFreeDiskMb, "low": low,
	}
}

func appUsageView(u UsageBreakdown) map[string]any {
	usedMb := math.Round(float64(u.TotalBytes)/1048576*10) / 10
	disk := map[string]any{"used": usedMb, "limit": u.Quota.DiskMb, "unit": "MB", "percent": u.UsagePercent}
	warnings := []string{}
	for _, o := range u.Over {
		switch o {
		case "disk":
			warnings = append(warnings, "磁盘用量超出配额")
		case "database":
			warnings = append(warnings, "数据库用量超出配额")
		default:
			warnings = append(warnings, o+" 超出配额")
		}
	}
	mem := map[string]any{"limit": u.Quota.MemoryMb, "unit": "MB"}
	cpu := map[string]any{"limit": u.Quota.CPU, "unit": "核"}
	return map[string]any{
		"appId": u.AppID, "projectId": u.ProjectID, "name": u.Name, "status": u.Status,
		"releasesBytes": u.ReleasesBytes, "dataBytes": u.DataBytes, "backupsBytes": u.BackupsBytes,
		"logsBytes": u.LogsBytes, "dbBytes": u.DBBytes, "totalBytes": u.TotalBytes,
		"dataSizeBytes": u.DataBytes, "releaseSizeBytes": u.ReleasesBytes, "backupSizeBytes": u.BackupsBytes,
		"logSizeBytes": u.LogsBytes, "dbSizeBytes": u.DBBytes, "totalSizeBytes": u.TotalBytes,
		"disk": disk, "memoryMb": mem, "cpu": cpu,
		"quota": u.Quota, "limitBytes": u.LimitBytes, "usagePercent": u.UsagePercent,
		"overQuota": u.OverQuota, "exceeded": u.OverQuota, "over": u.Over, "warnings": warnings,
		"databases": u.DBs,
	}
}

// collectUsage builds the console usage overview (live measurement).
func (a *App) collectUsage(ctx context.Context, user string) map[string]any {
	apps, _ := a.listApps(ctx, user)
	items := []map[string]any{}
	var totals struct {
		Apps, Releases, Data, Backups, Logs, DB, Total int64
	}
	overApps := []string{}
	for i := range apps {
		u := a.computeAppUsage(ctx, &apps[i])
		items = append(items, appUsageView(u))
		totals.Apps++
		totals.Releases += u.ReleasesBytes
		totals.Data += u.DataBytes
		totals.Backups += u.BackupsBytes
		totals.Logs += u.LogsBytes
		totals.DB += u.DBBytes
		totals.Total += u.TotalBytes
		if u.OverQuota {
			overApps = append(overApps, apps[i].ID)
		}
	}
	diskInfo := a.serverDiskInfo(ctx)
	diskView := map[string]any{
		"path": diskInfo["path"], "totalBytes": diskInfo["totalBytes"], "usedBytes": diskInfo["usedBytes"],
		"freeBytes": diskInfo["freeBytes"], "percent": diskInfo["usedPercent"], "low": diskInfo["low"],
	}
	server := map[string]any{}
	for k, v := range diskInfo {
		server[k] = v
	}
	hm := hostMetrics()
	server["cpuPercent"] = hm.CPUPercent
	server["memoryPercent"] = hm.MemoryPercent
	server["memoryTotalBytes"] = hm.MemoryTotalBytes
	server["memoryUsedBytes"] = hm.MemoryUsedBytes
	server["diskPercent"] = diskInfo["usedPercent"]
	server["diskTotalBytes"] = diskInfo["totalBytes"]
	server["diskFreeBytes"] = diskInfo["freeBytes"]
	return map[string]any{
		"server":    server,
		"disk":      diskView,
		"apps":      items,
		"items":     items,
		"total":     len(items),
		"totals":    map[string]any{"apps": totals.Apps, "releasesBytes": totals.Releases, "dataBytes": totals.Data, "backupsBytes": totals.Backups, "logsBytes": totals.Logs, "dbBytes": totals.DB, "totalBytes": totals.Total},
		"overQuota": overApps,
		"sampledAt": nowISO(),
	}
}

// sampleMetrics is the metrics_sample maintenance task: records usage samples
// into nd_usage_samples and emits quota.exceeded / disk.low alerts.
func (a *App) sampleMetrics(ctx context.Context) (map[string]any, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	ops := a.loadOpsSettings(ctx)
	ts := nowISO()
	disk := a.serverDiskInfo(ctx)
	diskTotal := toInt64Any(disk["totalBytes"])
	diskUsed := toInt64Any(disk["usedBytes"])
	diskFree := toInt64Any(disk["freeBytes"])
	diskPct := toFloatAny(disk["usedPercent"])
	diskLow, _ := disk["low"].(bool)

	insert := func(projectID, appID string, u *UsageBreakdown) {
		id := newID("usg")
		over := 0
		if u != nil && u.OverQuota {
			over = 1
		}
		var rel, data, bak, logs, dbB, tot int64
		quotaJSON := "{}"
		if u != nil {
			rel, data, bak, logs, dbB, tot = u.ReleasesBytes, u.DataBytes, u.BackupsBytes, u.LogsBytes, u.DBBytes, u.TotalBytes
			quotaJSON = marshalJSON(u.Quota)
		}
		_, _ = db.ExecContext(ctx, `INSERT INTO nd_usage_samples(id,ts,project_id,app_id,user,releases_bytes,data_bytes,backups_bytes,logs_bytes,db_bytes,total_bytes,disk_total_bytes,disk_used_bytes,disk_free_bytes,disk_used_pct,over_quota,quota_json,created_at)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			id, ts, projectID, appID, "admin", rel, data, bak, logs, dbB, tot, diskTotal, diskUsed, diskFree, diskPct, over, quotaJSON, ts)
	}
	// host-level sample (app_id empty)
	insert("", "", nil)

	apps, _ := a.listApps(ctx, "admin")
	overApps := []string{}
	dbOver := []string{}
	for i := range apps {
		app := &apps[i]
		u := a.computeAppUsage(ctx, app)
		insert(u.ProjectID, app.ID, &u)
		// persist last-known sizes (best effort)
		_, _ = db.ExecContext(ctx, `UPDATE nd_apps SET data_size_bytes=? WHERE id=?`, u.DataBytes, app.ID)
		for _, dbu := range u.DBs {
			_, _ = db.ExecContext(ctx, `UPDATE nd_databases SET size_bytes=? WHERE id=?`, dbu.DataBytes, dbu.DBID)
			if dbu.OverQuota {
				dbOver = append(dbOver, dbu.DBID)
				key := "quota.exceeded:db:" + dbu.DBID
				if a.ops().shouldEmitAlert(key, time.Hour) {
					a.event("quota.exceeded", map[string]any{
						"resource": "database", "dbId": dbu.DBID, "dbName": dbu.Name, "appId": app.ID, "appName": app.Name,
						"sizeBytes": dbu.DataBytes, "limitMb": dbu.QuotaMb, "limitBytes": int64(dbu.QuotaMb) << 20, "source": "monitor",
					})
				}
			}
		}
		if u.OverQuota {
			overApps = append(overApps, app.ID)
			overByDisk := false
			for _, o := range u.Over {
				if o == "disk" {
					overByDisk = true
				}
			}
			if overByDisk {
				key := "quota.exceeded:app:" + app.ID
				if a.ops().shouldEmitAlert(key, time.Hour) {
					a.event("quota.exceeded", map[string]any{
						"resource": "disk", "appId": app.ID, "appName": app.Name, "projectId": app.ProjectID,
						"usageBytes": u.TotalBytes, "limitBytes": u.LimitBytes, "limitMb": u.Quota.DiskMb,
						"over": u.Over, "source": "monitor",
					})
				}
			}
		}
	}
	if diskLow {
		// Include the active thresholds in the throttle key so an operator changing
		// thresholds receives a fresh alert instead of being suppressed by an earlier one.
		key := "disk.low:" + strconv.FormatFloat(ops.DiskWarnPercent, 'g', -1, 64) + ":" + strconv.Itoa(ops.MinFreeDiskMb)
		if a.ops().shouldEmitAlert(key, time.Hour) {
			payload := map[string]any{
				"path": disk["path"], "totalBytes": diskTotal, "usedBytes": diskUsed, "freeBytes": diskFree,
				"usedPercent": diskPct, "diskWarnPercent": disk["diskWarnPercent"], "minFreeDiskMb": disk["minFreeDiskMb"],
			}
			a.event("disk.low", payload)
			a.audit(ctx, "system", "", "", "disk_low", RiskAuto, false, "磁盘空间低于告警阈值（可用 "+strconv.FormatInt(diskFree>>20, 10)+"MB）", payload)
		}
	}
	return map[string]any{
		"apps": len(apps), "samples": len(apps) + 1, "overQuota": overApps, "dbOverQuota": dbOver,
		"diskLow": diskLow, "diskFreeBytes": diskFree, "diskUsedPercent": diskPct,
	}, nil
}

func toInt64Any(v any) int64 {
	switch t := v.(type) {
	case int64:
		return t
	case int:
		return int64(t)
	case uint64:
		return int64(t)
	case float64:
		return int64(t)
	}
	return 0
}

func toFloatAny(v any) float64 {
	switch t := v.(type) {
	case float64:
		return t
	case int:
		return float64(t)
	}
	return 0
}

// checkDeployQuota enforces per-app disk/memory/cpu quotas and global disk
// free space before a release is written. Returns ND_E_QUOTA (422) on limit.
func (a *App) checkDeployQuota(ctx context.Context, app *AppModel, newBytes int64, bundle *bundlefmt.Bundle) *apiError {
	ops := a.loadOpsSettings(ctx)
	quota := effectiveQuota(app.Quota, ops)
	block := func(resource, msg string, details map[string]any) *apiError {
		details["resource"] = resource
		details["appId"] = app.ID
		details["appName"] = app.Name
		details["quota"] = quota
		a.event("quota.exceeded", map[string]any{
			"resource": resource, "appId": app.ID, "appName": app.Name, "projectId": app.ProjectID,
			"details": details, "source": "deploy",
		})
		a.audit(ctx, "agent", "", app.ID, "quota_exceeded", RiskAuto, false, "发布被配额拦截（"+resource+"）："+app.Name, details)
		return newAPIError(422, "ND_E_QUOTA", msg, details)
	}
	if bundle != nil {
		if req := bundle.Runtime.Resources.MemoryMb; req > 0 && req > quota.MemoryMb {
			return block("memory", "内存配额不足：产物申请 "+strconv.Itoa(req)+"MB，应用配额为 "+strconv.Itoa(quota.MemoryMb)+"MB", map[string]any{
				"requestedMb": req, "limitMb": quota.MemoryMb, "hint": "请在 Console 调高该应用的 memoryMb 配额，或降低产物 runtime.resources.memoryMb",
			})
		}
		if req := bundle.Runtime.Resources.CPU; req > 0 && req > quota.CPU+1e-9 {
			return block("cpu", "CPU 配额不足：产物申请 "+strconv.FormatFloat(req, 'g', -1, 64)+" 核，应用配额为 "+strconv.FormatFloat(quota.CPU, 'g', -1, 64)+" 核", map[string]any{
				"requestedCpu": req, "limitCpu": quota.CPU, "hint": "请在 Console 调高该应用的 cpu 配额，或降低产物 runtime.resources.cpu",
			})
		}
		if req := bundle.Runtime.Resources.Pids; req > 0 && req > quota.Pids {
			return block("pids", "进程数配额不足：产物申请 "+strconv.Itoa(req)+"，应用配额为 "+strconv.Itoa(quota.Pids), map[string]any{
				"requestedPids": req, "limitPids": quota.Pids,
			})
		}
	}
	// System disk free space check.
	disk := a.serverDiskInfo(ctx)
	if free := toInt64Any(disk["freeBytes"]); free > 0 && ops.MinFreeDiskMb > 0 && free < int64(ops.MinFreeDiskMb)<<20 {
		return block("systemDisk", "服务器磁盘剩余空间不足（可用 "+strconv.FormatInt(free>>20, 10)+"MB，低于阈值 "+strconv.Itoa(ops.MinFreeDiskMb)+"MB），已阻止发布", map[string]any{
			"freeBytes": free, "minFreeDiskMb": ops.MinFreeDiskMb, "disk": disk,
			"hint": "请清理磁盘空间或调低 ops 设置中的 minFreeDiskMb",
		})
	}
	if quota.DiskMb > 0 {
		u := a.computeAppUsage(ctx, app)
		limit := int64(quota.DiskMb) << 20
		projected := u.TotalBytes + newBytes
		if projected > limit {
			return block("disk", "磁盘配额不足：应用已用 "+strconv.FormatInt(u.TotalBytes>>10, 10)+"KB，新版本 "+strconv.FormatInt(newBytes>>10, 10)+"KB，配额 "+strconv.Itoa(quota.DiskMb)+"MB", map[string]any{
				"usageBytes": u.TotalBytes, "newReleaseBytes": newBytes, "projectedBytes": projected,
				"limitBytes": limit, "limitMb": quota.DiskMb, "usage": appUsageView(u),
				"hint": "请在 Console 调高该应用的 diskMb 配额，或清理 data/backups 后再发布",
			})
		}
	}
	return nil
}

/* ---------------- console & agent usage/quota handlers ---------------- */

func (a *App) registerConsoleUsageOps(mux *http.ServeMux) {
	mux.HandleFunc("GET /console/usage", a.handleConsoleUsage)
	mux.HandleFunc("GET /console/usage/apps/{appId}", a.handleConsoleAppUsage)
	mux.HandleFunc("GET /console/usage/history", a.handleConsoleUsageHistory)
	mux.HandleFunc("GET /console/apps/{appId}/usage", a.handleConsoleAppUsage)
	mux.HandleFunc("GET /console/apps/{appId}/quota", a.handleConsoleGetQuota)
	mux.HandleFunc("PUT /console/apps/{appId}/quota", a.handleConsolePutQuota)
	mux.HandleFunc("PATCH /console/apps/{appId}/quota", a.handleConsolePutQuota)
	mux.HandleFunc("GET /console/ops-settings", a.handleConsoleGetOpsSettings)
	mux.HandleFunc("PATCH /console/ops-settings", a.handleConsolePatchOpsSettings)
}

func (a *App) registerAgentUsageOps(mux *http.ServeMux) {
	mux.HandleFunc("GET /agent/apps/{appId}/usage", a.agentHandlerWith(func(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
		app, apiErr := a.requireAppAccess(r, ac, r.PathValue("appId"))
		if apiErr != nil {
			writeAPIError(w, apiErr)
			return
		}
		u := a.computeAppUsage(r.Context(), app)
		writeJSON(w, 200, map[string]any{"ok": true, "appId": app.ID, "usage": appUsageView(u)})
	}))
	mux.HandleFunc("GET /agent/apps/{appId}/quota", a.agentHandlerWith(func(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
		app, apiErr := a.requireAppAccess(r, ac, r.PathValue("appId"))
		if apiErr != nil {
			writeAPIError(w, apiErr)
			return
		}
		u := a.computeAppUsage(r.Context(), app)
		writeJSON(w, 200, map[string]any{"ok": true, "appId": app.ID, "quota": u.Quota, "configured": app.Quota, "usage": appUsageView(u)})
	}))
	mux.HandleFunc("GET /agent/usage", a.agentHandlerWith(func(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
		apps, _ := a.listApps(r.Context(), ac.User)
		items := []map[string]any{}
		for i := range apps {
			if !a.tokenAllowsApp(ac.Token, apps[i].ID) && !a.tokenAllowsApp(ac.Token, apps[i].Name) {
				continue
			}
			u := a.computeAppUsage(r.Context(), &apps[i])
			items = append(items, appUsageView(u))
		}
		writeJSON(w, 200, map[string]any{"ok": true, "items": items, "total": len(items), "server": a.serverDiskInfo(r.Context())})
	}))
}

func (a *App) handleConsoleUsage(w http.ResponseWriter, r *http.Request) {
	user := canonicalUser(consoleUser(r))
	out := a.collectUsage(r.Context(), user)
	if r.URL.Query().Get("history") == "1" || r.URL.Query().Get("history") == "true" {
		out["history"] = a.listUsageSamples(r.Context(), r.URL.Query().Get("appId"), 100)
	}
	writeJSON(w, 200, out)
}

func (a *App) handleConsoleAppUsage(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	u := a.computeAppUsage(r.Context(), app)
	writeJSON(w, 200, map[string]any{"ok": true, "appId": app.ID, "usage": appUsageView(u), "server": a.serverDiskInfo(r.Context())})
}

func (a *App) handleConsoleUsageHistory(w http.ResponseWriter, r *http.Request) {
	limit := 100
	if n, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && n > 0 && n <= 1000 {
		limit = n
	}
	items := a.listUsageSamples(r.Context(), r.URL.Query().Get("appId"), limit)
	writeJSON(w, 200, map[string]any{"items": items, "total": len(items)})
}

func (a *App) listUsageSamples(ctx context.Context, appID string, limit int) []map[string]any {
	db := a.currentDB()
	out := []map[string]any{}
	if db == nil {
		return out
	}
	if limit <= 0 {
		limit = 100
	}
	q := `SELECT id,ts,project_id,app_id,releases_bytes,data_bytes,backups_bytes,logs_bytes,db_bytes,total_bytes,disk_total_bytes,disk_used_bytes,disk_free_bytes,disk_used_pct,over_quota FROM nd_usage_samples`
	args := []any{}
	if appID != "" {
		q += ` WHERE app_id=?`
		args = append(args, appID)
	}
	q += ` ORDER BY ts DESC, id DESC LIMIT ?`
	args = append(args, limit)
	rows, err := db.QueryContext(ctx, q, args...)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var id, ts, projectID, aid string
		var rel, data, bak, logs, dbB, tot, dt, du, df int64
		var pct float64
		var over int
		if rows.Scan(&id, &ts, &projectID, &aid, &rel, &data, &bak, &logs, &dbB, &tot, &dt, &du, &df, &pct, &over) != nil {
			continue
		}
		out = append(out, map[string]any{
			"id": id, "ts": ts, "projectId": projectID, "appId": aid,
			"releasesBytes": rel, "dataBytes": data, "backupsBytes": bak, "logsBytes": logs, "dbBytes": dbB, "totalBytes": tot,
			"diskTotalBytes": dt, "diskUsedBytes": du, "diskFreeBytes": df, "diskUsedPercent": pct, "overQuota": over == 1,
		})
	}
	return out
}

func (a *App) handleConsoleGetQuota(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	ops := a.loadOpsSettings(r.Context())
	u := a.computeAppUsage(r.Context(), app)
	writeJSON(w, 200, map[string]any{
		"ok": true, "appId": app.ID, "quota": effectiveQuota(app.Quota, ops), "configured": app.Quota,
		"defaults": map[string]any{"memoryMb": ops.DefaultMemoryMb, "cpu": ops.DefaultCPU, "diskMb": ops.DefaultDiskMb, "pids": ops.DefaultPids},
		"usage":    appUsageView(u),
	})
}

func (a *App) handleConsolePutQuota(w http.ResponseWriter, r *http.Request) {
	app, apiErr := a.requireApp(r.Context(), r.PathValue("appId"))
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	var raw map[string]any
	if err := decodeJSON(r, &raw); err != nil {
		writeDecodeErr(w, err)
		return
	}
	if nested, ok := raw["quota"].(map[string]any); ok {
		raw = nested
	}
	num := func(k string) (float64, bool, bool) { // value, present, valid
		v, ok := raw[k]
		if !ok {
			return 0, false, true
		}
		switch t := v.(type) {
		case float64:
			return t, true, true
		case int:
			return float64(t), true, true
		}
		return 0, true, false
	}
	q := app.Quota
	if f, present, valid := num("diskMb"); present {
		if !valid || f < 1 || f > 1_048_576 {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "diskMb 必须在 1–1048576 之间", map[string]any{"field": "diskMb"}))
			return
		}
		q.DiskMb = int(f)
	}
	if f, present, valid := num("memoryMb"); present {
		if !valid || f < 32 || f > 1_048_576 {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "memoryMb 必须在 32–1048576 之间", map[string]any{"field": "memoryMb"}))
			return
		}
		q.MemoryMb = int(f)
	}
	if f, present, valid := num("cpu"); present {
		if !valid || f < 0.05 || f > 256 {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "cpu 必须在 0.05–256 之间", map[string]any{"field": "cpu"}))
			return
		}
		q.CPU = f
	}
	if f, present, valid := num("pids"); present {
		if !valid || f < 8 || f > 65536 {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "pids 必须在 8–65536 之间", map[string]any{"field": "pids"}))
			return
		}
		q.Pids = int(f)
	}
	app.Quota = q
	if err := a.updateApp(r.Context(), app); err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "保存配额失败", nil))
		return
	}
	a.audit(r.Context(), "console", "", app.ID, "update_quota", RiskAuto, true, "更新应用配额 "+app.Name, map[string]any{"appId": app.ID, "quota": q})
	ops := a.loadOpsSettings(r.Context())
	u := a.computeAppUsage(r.Context(), app)
	if u.OverQuota {
		a.event("quota.exceeded", map[string]any{
			"resource": "disk", "appId": app.ID, "appName": app.Name, "usageBytes": u.TotalBytes, "limitBytes": u.LimitBytes,
			"limitMb": u.Quota.DiskMb, "source": "quota_update",
		})
	}
	writeJSON(w, 200, map[string]any{"ok": true, "appId": app.ID, "quota": effectiveQuota(app.Quota, ops), "configured": app.Quota, "usage": appUsageView(u)})
}

// usageForAppView is a convenience used by app detail/status responses.
func (a *App) appUsageView(ctx context.Context, app *AppModel) map[string]any {
	u := a.computeAppUsage(ctx, app)
	return appUsageView(u)
}

var _ = strings.TrimSpace
