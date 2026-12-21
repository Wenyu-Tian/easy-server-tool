package api

import (
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/obs"
	"github.com/nebula-console/nebula/internal/plugins/builtin"
	"github.com/nebula-console/nebula/internal/store"
)

// registerObsRoutes registers system observability, backup and metrics routes.
func (s *Server) registerObsRoutes(m *http.ServeMux) {
	// Prometheus metrics outside /api so it can be scraped without auth.
	m.HandleFunc("GET /metrics", obs.MetricsHandler())
	// Also expose under /api for convenience / proxying.
	m.HandleFunc("GET /api/metrics", obs.MetricsHandler())

	m.HandleFunc("GET /api/system/info", s.handleSystemInfo)
	m.HandleFunc("GET /api/system/logs", s.handleSystemLogs)
	m.HandleFunc("GET /api/system/backups", s.handleListBackups)
	m.HandleFunc("POST /api/system/backups", s.handleCreateBackup)
	m.HandleFunc("POST /api/system/backups/{name}/delete", s.handleDeleteBackup)
	m.HandleFunc("DELETE /api/system/backups/{name}", s.handleDeleteBackup)
	m.HandleFunc("GET /api/system/backups/{name}/download", s.handleDownloadBackup)
	m.HandleFunc("POST /api/system/restore", s.handleRestoreBackup)
}

/* ---------------- GET /api/system/backups ---------------- */

func (s *Server) handleListBackups(w http.ResponseWriter, r *http.Request) {
	list, err := s.DB.ListBackups()
	if err != nil {
		writeErr(w, 500, "读取备份列表失败："+err.Error())
		return
	}
	pol := s.DB.BackupPolicy()
	resp := map[string]any{
		"backups": list,
		"policy": map[string]any{
			"intervalHours": pol.IntervalHours,
			"keep":          pol.Keep,
			"checkMinutes":  pol.CheckMinutes,
			"enabled":       pol.Enabled,
		},
	}
	if last := s.DB.LastBackupAt(); last != "" {
		resp["lastBackupAt"] = last
	}
	resp["backupCount"] = s.DB.BackupCount()
	writeJSON(w, 200, resp)
}

/* ---------------- POST /api/system/backups ---------------- */

func (s *Server) handleCreateBackup(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Note string `json:"note"`
	}
	// Body is optional.
	if r.Body != nil {
		_ = readJSONBodyOptional(r, &body)
	}
	info, err := s.DB.CreateBackup(strings.TrimSpace(body.Note))
	if err != nil {
		obs.L().Error("manual backup failed", "error", err.Error())
		s.audit("system", "手动备份数据库失败："+err.Error(), "", "", map[string]any{"ok": false, "action": "backup"})
		writeErr(w, 500, "备份失败："+err.Error())
		return
	}
	obs.L().Info("manual backup created", "name", info.Name, "size", info.Size)
	s.audit("system", "手动备份数据库「"+info.Name+"」（"+formatSize(info.Size)+"）", "", "", map[string]any{
		"ok": true, "action": "backup", "name": info.Name, "size": info.Size,
	})
	writeJSON(w, 201, map[string]any{"backup": info})
}

func readJSONBodyOptional(r *http.Request, dst any) error {
	if r.Body == nil {
		return nil
	}
	defer r.Body.Close()
	data, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return err
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		return nil
	}
	return readJSONBodyBytes(data, dst)
}

func readJSONBodyBytes(data []byte, dst any) error {
	return jsonUnmarshal(data, dst)
}

/* ---------------- POST /api/system/backups/{name}/delete ---------------- */

func (s *Server) handleDeleteBackup(w http.ResponseWriter, r *http.Request) {
	name := pathParam(r, "name")
	if !store.ValidBackupName(name) {
		writeErr(w, 400, "备份名称不合法")
		return
	}
	if err := s.DB.DeleteBackup(name); err != nil {
		switch {
		case errors.Is(err, store.ErrBackupNotFound):
			writeErr(w, 404, "备份不存在")
		case errors.Is(err, store.ErrBadBackupName):
			writeErr(w, 400, "备份名称不合法")
		default:
			writeErr(w, 500, "删除备份失败："+err.Error())
		}
		return
	}
	obs.L().Info("backup deleted", "name", name)
	s.audit("system", "删除数据库备份「"+name+"」", "", "", map[string]any{"ok": true, "action": "backup-delete", "name": name})
	writeJSON(w, 200, map[string]any{"ok": true, "deleted": name})
}

/* ---------------- GET /api/system/backups/{name}/download ---------------- */

func (s *Server) handleDownloadBackup(w http.ResponseWriter, r *http.Request) {
	name := pathParam(r, "name")
	p, err := s.DB.BackupPath(name)
	if err != nil {
		writeErr(w, 400, "备份名称不合法")
		return
	}
	f, err := os.Open(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, 404, "备份不存在")
			return
		}
		writeErr(w, 500, "读取备份失败")
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.IsDir() {
		writeErr(w, 404, "备份不存在")
		return
	}
	h := w.Header()
	h.Set("Content-Type", "application/octet-stream")
	h.Set("Content-Disposition", `attachment; filename="`+name+`"`)
	h.Set("Content-Length", itoa64(st.Size()))
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(200)
	_, _ = io.Copy(w, f)
}

/* ---------------- POST /api/system/restore ---------------- */

func (s *Server) handleRestoreBackup(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Backup  string `json:"backup"`
		Confirm bool   `json:"confirm"`
	}
	if err := readJSONBody(r, &body); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	name := strings.TrimSpace(body.Backup)
	if name == "" {
		writeErr(w, 400, "缺少 backup 参数")
		return
	}
	if !body.Confirm {
		writeErr(w, 400, "恢复操作会覆盖当前数据库，请传入 confirm: true 确认")
		return
	}
	if !store.ValidBackupName(name) {
		writeErr(w, 400, "备份名称不合法")
		return
	}
	restored, preRestore, err := s.DB.RestoreBackup(name)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrBackupNotFound):
			writeErr(w, 404, "备份不存在")
		case errors.Is(err, store.ErrBadBackupName):
			writeErr(w, 400, "备份名称不合法")
		case errors.Is(err, store.ErrInvalidBackup):
			writeErr(w, 400, "备份文件不是合法的 SQLite 数据库，当前数据库未做任何修改")
		default:
			obs.L().Error("restore failed", "backup", name, "error", err.Error())
			s.audit("system", "恢复数据库备份「"+name+"」失败："+err.Error(), "", "", map[string]any{"ok": false, "action": "restore", "backup": name})
			writeErr(w, 500, "恢复失败："+err.Error())
		}
		return
	}
	// In-memory caches may reference data from the old DB file.
	resetCachesAfterRestore()
	obs.L().Info("database restored", "backup", restored, "preRestoreBackup", preRestore)
	s.audit("system", "从备份「"+restored+"」恢复数据库（恢复前快照："+preRestore+"）", "", "", map[string]any{
		"ok": true, "action": "restore", "backup": restored, "preRestoreBackup": preRestore,
	})
	writeJSON(w, 200, map[string]any{"ok": true, "restored": restored, "preRestoreBackup": preRestore})
}

// resetCachesAfterRestore clears in-memory caches that could hold data from
// the replaced database file.
func resetCachesAfterRestore() {
	clearTmuxStatusCache()
	clearInstallVersionCacheHook()
	builtin.LifecycleRefresh(context.Background())
}

/* ---------------- GET /api/system/info ---------------- */

func (s *Server) handleSystemInfo(w http.ResponseWriter, r *http.Request) {
	dataDir := ""
	dbPath := s.DB.Path
	if s.Cfg != nil {
		dataDir = s.Cfg.DataDir
	}
	if dataDir == "" {
		dataDir = filepath.Dir(dbPath)
	}
	var dbSize, walSize int64
	if st, err := os.Stat(dbPath); err == nil {
		dbSize = st.Size()
	}
	if st, err := os.Stat(dbPath + "-wal"); err == nil {
		walSize = st.Size()
	}
	counts := map[string]int{}
	if hosts, err := s.DB.ListHosts(); err == nil {
		counts["hosts"] = len(hosts)
	}
	if snippets, err := s.DB.ListSnippets(); err == nil {
		counts["snippets"] = len(snippets)
	}
	if sessions, err := s.DB.ListSessions(500); err == nil {
		counts["sessions"] = len(sessions)
	}
	counts["auditEvents"] = s.DB.AuditTotal()
	if rules, err := s.DB.ListForwardRules(); err == nil {
		counts["forwards"] = len(rules)
	}
	if conns, err := s.DB.ListStorageConnections(); err == nil {
		counts["storageConnections"] = len(conns)
	}

	backups, _ := s.DB.ListBackups()
	pol := s.DB.BackupPolicy()
	backupInfo := map[string]any{
		"count":         len(backups),
		"keep":          pol.Keep,
		"intervalHours": pol.IntervalHours,
	}
	if last := s.DB.LastBackupAt(); last != "" {
		backupInfo["lastBackupAt"] = last
	}

	started := s.started
	if started.IsZero() {
		started = obs.CurrentStartedAt()
	}
	writeJSON(w, 200, map[string]any{
		"version":      s.Cfg.Version,
		"goVersion":    runtime.Version(),
		"os":           runtime.GOOS,
		"arch":         runtime.GOARCH,
		"pid":          os.Getpid(),
		"startedAt":    started.UTC().Format(time.RFC3339),
		"uptimeSec":    int(time.Since(started).Seconds()),
		"dataDir":      dataDir,
		"dbPath":       dbPath,
		"dbSizeBytes":  dbSize,
		"walSizeBytes": walSize,
		"counts":       counts,
		"backup":       backupInfo,
	})
}

/* ---------------- GET /api/system/logs ---------------- */

func (s *Server) handleSystemLogs(w http.ResponseWriter, r *http.Request) {
	lines := 200
	if raw := strings.TrimSpace(r.URL.Query().Get("lines")); raw != "" {
		if n, err := atoiSafe(raw); err == nil {
			lines = n
		}
	}
	if lines <= 0 {
		lines = 200
	}
	if lines > 500 {
		lines = 500
	}
	level := strings.TrimSpace(r.URL.Query().Get("level"))
	out, err := obs.ReadLogTail(lines, level)
	if err != nil {
		writeErr(w, 500, "读取日志失败："+err.Error())
		return
	}
	if out == nil {
		out = []string{}
	}
	_, format, lvl := obs.LogStatus()
	files := obs.LogFiles()
	if files == nil {
		files = []obs.LogFileInfo{}
	}
	writeJSON(w, 200, map[string]any{
		"lines":  out,
		"files":  files,
		"level":  lvl,
		"format": format,
	})
}

/* ---------------- small helpers ---------------- */

func formatSize(n int64) string {
	const unit = 1024
	if n < unit {
		return strconv.FormatInt(n, 10) + " B"
	}
	div, exp := int64(unit), 0
	for v := n / unit; v >= unit; v /= unit {
		div *= unit
		exp++
	}
	return strconv.FormatFloat(float64(n)/float64(div), 'f', 1, 64) + " " + string("KMGTPE"[exp]) + "B"
}
