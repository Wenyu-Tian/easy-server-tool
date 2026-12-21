package wenyubots

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"runtime"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/agentrt"
)

// ServeHTTP is the native plugin handler entry (relative paths after the host
// stripped /api/plugins/wenyu-bots/api).
func (a *App) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	if a.db == nil && a.deps.DB != nil {
		a.db = a.deps.DB
	}
	dbReady := a.db != nil
	a.mu.Unlock()
	if !dbReady {
		writeErr(w, http.StatusServiceUnavailable, "宿主能力缺失：数据库不可用")
		return
	}
	if err := a.ensureSchemaIfStale(r.Context()); err != nil {
		if errors.Is(err, errSchemaTooNew) {
			writeErr(w, http.StatusServiceUnavailable, err.Error())
			return
		}
		writeErr(w, http.StatusServiceUnavailable, "初始化 Bots 数据失败："+err.Error())
		return
	}
	a.routes().ServeHTTP(w, r)
}

func (a *App) routes() http.Handler {
	a.muxOnce.Do(func() {
		mux := http.NewServeMux()
		a.registerCore(mux)
		a.registerEngine(mux)
		a.registerNeeds(mux)
		a.registerSecurity(mux)
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			writeErr(w, http.StatusNotFound, "接口不存在")
		})
		a.mux = mux
	})
	return a.mux
}

// registerCore registers the W01-owned core endpoints.
func (a *App) registerCore(mux *http.ServeMux) {
	mux.HandleFunc("GET /{$}", a.handleIndex)
	mux.HandleFunc("GET /health", a.handlePluginHealth)
	mux.HandleFunc("GET /settings", a.handleGetSettings)
	mux.HandleFunc("PATCH /settings", a.handlePatchSettings)
	mux.HandleFunc("GET /doctor", a.handleDoctor)

	a.registerEvents(mux)
	a.registerSidebar(mux)
	a.registerBots(mux)
	a.registerProjects(mux)
	a.registerWorkspaces(mux)
	a.registerChats(mux)
	a.registerMessages(mux)
	a.registerSearch(mux)
}

var coreEndpoints = []string{
	"GET /",
	"GET /health",
	"GET /sidebar",
	"GET /events",
	"POST /events",
	"GET /bots",
	"POST /bots",
	"GET /bots/{id}",
	"PATCH /bots/{id}",
	"DELETE /bots/{id}",
	"POST /bots/{id}/pause",
	"POST /bots/{id}/resume",
	"GET /bots/{id}/chats",
	"POST /bots/{id}/chats",
	"POST /bots/{id}/workspaces",
	"DELETE /bots/{id}/workspaces/{workspaceId}",
	"GET /chats/{id}",
	"PATCH /chats/{id}",
	"DELETE /chats/{id}",
	"POST /chats/{id}/read",
	"GET /chats/{id}/messages",
	"POST /chats/{id}/messages",
	"GET /messages/{id}",
	"GET /projects",
	"POST /projects",
	"PATCH /projects/{id}",
	"DELETE /projects/{id}",
	"GET /workspaces",
	"POST /workspaces",
	"PATCH /workspaces/{id}",
	"DELETE /workspaces/{id}",
	"POST /workspaces/{id}/retry-delete",
	"GET /search",
	"GET /settings",
	"PATCH /settings",
	"GET /doctor",
	"GET /runs",
	"GET /tasks/{id}",
	"GET /needs",
	"GET /items",
	"GET /secrets",
	"GET /approvals/rules",
}

func (a *App) handleIndex(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"plugin":    PluginID,
		"version":   PluginVersion,
		"endpoints": coreEndpoints,
	})
}

func (a *App) handlePluginHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, a.Health())
}

/* ---------------- settings ---------------- */

// wySettings is the kv `wenyu.settings` document (contract §2.4).
type wySettings struct {
	MaxWorkers           int    `json:"maxWorkers"`
	MaxAttempts          int    `json:"maxAttempts"`
	TaskTimeoutMs        int    `json:"taskTimeoutMs"`
	HeartbeatTimeoutMs   int    `json:"heartbeatTimeoutMs"`
	RequirePlanApproval  string `json:"requirePlanApproval"`
	BrowserNotifyDefault bool   `json:"browserNotifyDefault"`
	RetentionDays        int    `json:"retentionDays"`
}

func defaultWySettings() wySettings {
	return wySettings{
		MaxWorkers:           4,
		MaxAttempts:          3,
		TaskTimeoutMs:        1800000,
		HeartbeatTimeoutMs:   60000,
		RequirePlanApproval:  "auto",
		BrowserNotifyDefault: true,
		RetentionDays:        14,
	}
}

// loadWySettings reads kv["wenyu.settings"] and fills defaults for missing or
// invalid values.
func (a *App) loadWySettings(ctx context.Context) wySettings {
	out := defaultWySettings()
	db := a.currentDB()
	if db == nil {
		return out
	}
	raw, err := wyScalarString(ctx, db, `SELECT value FROM kv WHERE key=?`, []any{"wenyu.settings"})
	if err != nil || strings.TrimSpace(raw) == "" {
		return out
	}
	var got wySettings
	if err := json.Unmarshal([]byte(raw), &got); err != nil {
		return out
	}
	if got.MaxWorkers > 0 {
		out.MaxWorkers = got.MaxWorkers
	}
	if got.MaxAttempts > 0 {
		out.MaxAttempts = got.MaxAttempts
	}
	if got.TaskTimeoutMs > 0 {
		out.TaskTimeoutMs = got.TaskTimeoutMs
	}
	if got.HeartbeatTimeoutMs > 0 {
		out.HeartbeatTimeoutMs = got.HeartbeatTimeoutMs
	}
	switch got.RequirePlanApproval {
	case "auto", "always", "never":
		out.RequirePlanApproval = got.RequirePlanApproval
	}
	if got.BrowserNotifyDefault {
		out.BrowserNotifyDefault = true
	}
	if got.RetentionDays > 0 {
		out.RetentionDays = got.RetentionDays
	}
	return out
}

func (a *App) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"settings": a.loadWySettings(r.Context())})
}

func (a *App) handlePatchSettings(w http.ResponseWriter, r *http.Request) {
	var body struct {
		MaxWorkers           *int    `json:"maxWorkers"`
		MaxAttempts          *int    `json:"maxAttempts"`
		TaskTimeoutMs        *int    `json:"taskTimeoutMs"`
		HeartbeatTimeoutMs   *int    `json:"heartbeatTimeoutMs"`
		RequirePlanApproval  *string `json:"requirePlanApproval"`
		BrowserNotifyDefault *bool   `json:"browserNotifyDefault"`
		RetentionDays        *int    `json:"retentionDays"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	cur := a.loadWySettings(r.Context())
	if body.MaxWorkers != nil {
		if *body.MaxWorkers < 1 || *body.MaxWorkers > 8 {
			writeErr(w, http.StatusBadRequest, "maxWorkers 需在 1–8 之间")
			return
		}
		cur.MaxWorkers = *body.MaxWorkers
	}
	if body.MaxAttempts != nil {
		if *body.MaxAttempts < 1 || *body.MaxAttempts > 10 {
			writeErr(w, http.StatusBadRequest, "maxAttempts 需在 1–10 之间")
			return
		}
		cur.MaxAttempts = *body.MaxAttempts
	}
	if body.TaskTimeoutMs != nil {
		if *body.TaskTimeoutMs < 1000 || *body.TaskTimeoutMs > 86400000 {
			writeErr(w, http.StatusBadRequest, "taskTimeoutMs 需在 1000–86400000 之间")
			return
		}
		cur.TaskTimeoutMs = *body.TaskTimeoutMs
	}
	if body.HeartbeatTimeoutMs != nil {
		if *body.HeartbeatTimeoutMs < 5000 || *body.HeartbeatTimeoutMs > 3600000 {
			writeErr(w, http.StatusBadRequest, "heartbeatTimeoutMs 需在 5000–3600000 之间")
			return
		}
		cur.HeartbeatTimeoutMs = *body.HeartbeatTimeoutMs
	}
	if body.RequirePlanApproval != nil {
		v := strings.ToLower(strings.TrimSpace(*body.RequirePlanApproval))
		switch v {
		case "auto", "always", "never":
			cur.RequirePlanApproval = v
		default:
			writeErr(w, http.StatusBadRequest, "requirePlanApproval 仅支持 auto / always / never")
			return
		}
	}
	if body.BrowserNotifyDefault != nil {
		cur.BrowserNotifyDefault = *body.BrowserNotifyDefault
	}
	if body.RetentionDays != nil {
		if *body.RetentionDays < 1 || *body.RetentionDays > 365 {
			writeErr(w, http.StatusBadRequest, "retentionDays 需在 1–365 之间")
			return
		}
		cur.RetentionDays = *body.RetentionDays
	}
	raw, err := json.Marshal(cur)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "保存设置失败")
		return
	}
	db := a.currentDB()
	if _, err := db.ExecContext(r.Context(),
		`INSERT INTO kv(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
		"wenyu.settings", string(raw), nowISO()); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存设置失败："+err.Error())
		return
	}
	a.event("settings.updated", "", "", "", "", map[string]any{"settings": cur})
	writeJSON(w, http.StatusOK, map[string]any{"settings": cur})
}

/* ---------------- doctor ---------------- */

func (a *App) handleDoctor(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 6*time.Second)
	defer cancel()
	agents := agentrt.Doctor(ctx)
	if agents == nil {
		agents = []agentrt.AgentInfo{}
	}
	hostname, _ := os.Hostname()
	node := map[string]any{
		"hostname": hostname,
		"platform": runtime.GOOS,
		"arch":     runtime.GOARCH,
	}
	if a.deps.Version != "" {
		node["version"] = a.deps.Version
	}
	if a.deps.DataDir != "" {
		node["dataDir"] = a.deps.DataDir
	}
	if b := a.baseURL(); b != "" {
		node["baseUrl"] = b
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"agents": agents,
		"node":   node,
	})
}
