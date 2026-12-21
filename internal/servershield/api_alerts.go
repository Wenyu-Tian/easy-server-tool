package servershield

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
)

// registerAlerts registers the alerts/settings/categories routes (contract §3.6).
func (a *App) registerAlerts(mux *http.ServeMux) {
	mux.HandleFunc("GET /alerts", a.handleListAlerts)
	mux.HandleFunc("POST /alerts/ack-all", a.handleAckAllAlerts)
	mux.HandleFunc("POST /alerts/{id}/ack", a.handleAckAlert)
	mux.HandleFunc("DELETE /alerts", a.handleClearAlerts)

	mux.HandleFunc("GET /settings", a.handleGetSettings)
	mux.HandleFunc("PUT /settings", a.handlePutSettings)
	mux.HandleFunc("GET /categories", a.handleCategories)
}

func (a *App) handleListAlerts(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	status := q.Get("status")
	severity := q.Get("severity")
	page, _ := strconv.Atoi(q.Get("page"))
	pageSize, _ := strconv.Atoi(q.Get("pageSize"))
	items, total, counts, err := a.listAlerts(r.Context(), status, severity, page, pageSize)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取告警列表失败："+err.Error())
		return
	}
	if items == nil {
		items = []Alert{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items":  items,
		"total":  total,
		"counts": counts,
	})
}

func (a *App) handleAckAlert(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, "缺少告警 ID")
		return
	}
	err := a.ackAlert(r.Context(), id)
	if errors.Is(err, sql.ErrNoRows) {
		writeErr(w, http.StatusNotFound, errAlertNotFound.Error())
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "确认告警失败："+err.Error())
		return
	}
	a.audit("shield-alerts", "确认安全告警", "", "", map[string]any{"alertId": id})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *App) handleAckAllAlerts(w http.ResponseWriter, r *http.Request) {
	n, err := a.ackAllAlerts(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "全部确认告警失败："+err.Error())
		return
	}
	a.audit("shield-alerts", "全部确认安全告警", "", "", map[string]any{"count": n})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "acknowledged": n})
}

func (a *App) handleClearAlerts(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Confirm bool `json:"confirm"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	if !body.Confirm {
		writeErr(w, http.StatusBadRequest, "清空告警需要 confirm:true 确认")
		return
	}
	n, err := a.clearAlerts(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "清空告警失败："+err.Error())
		return
	}
	a.audit("shield-alerts", "清空全部安全告警", "", "", map[string]any{"count": n})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deleted": n})
}

func (a *App) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	settings, err := a.allSettings(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取设置失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"settings":     settings,
		"writableKeys": writableSettingKeys,
	})
}

// handlePutSettings accepts either {"settings":{...}} or a flat JSON object of
// whitelisted keys. Unknown keys are rejected with 400. null deletes a key.
func (a *App) handlePutSettings(w http.ResponseWriter, r *http.Request) {
	var patch map[string]json.RawMessage
	if err := decodeJSON(r, &patch); err != nil {
		writeDecodeErr(w, err)
		return
	}
	if nested, ok := patch["settings"]; ok && len(patch) == 1 {
		var inner map[string]json.RawMessage
		if err := json.Unmarshal(nested, &inner); err != nil {
			writeErr(w, http.StatusBadRequest, "settings 必须为 JSON 对象")
			return
		}
		patch = inner
	}
	if len(patch) == 0 {
		writeErr(w, http.StatusBadRequest, "没有可保存的设置项")
		return
	}
	// Validate everything before writing anything.
	type kv struct {
		key    string
		value  any
		delete bool
	}
	updates := make([]kv, 0, len(patch))
	for key, raw := range patch {
		if !isWritableSettingKey(key) {
			writeErr(w, http.StatusBadRequest, "不支持的设置项："+key)
			return
		}
		trimmed := strings.TrimSpace(string(raw))
		if trimmed == "null" {
			updates = append(updates, kv{key: key, delete: true})
			continue
		}
		val, err := validateSettingKey(key, raw)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		updates = append(updates, kv{key: key, value: val})
	}

	ctx := r.Context()
	db := a.currentDB()
	if db == nil {
		writeErr(w, http.StatusServiceUnavailable, errDBNotReady.Error())
		return
	}
	saved := make([]string, 0, len(updates))
	for _, u := range updates {
		if u.delete {
			if _, err := db.ExecContext(ctx, `DELETE FROM ss_settings WHERE key=?`, u.key); err != nil {
				writeErr(w, http.StatusInternalServerError, "保存设置失败："+err.Error())
				return
			}
			saved = append(saved, u.key)
			continue
		}
		if err := a.setSetting(ctx, u.key, u.value); err != nil {
			writeErr(w, http.StatusInternalServerError, "保存设置失败："+err.Error())
			return
		}
		saved = append(saved, u.key)
	}
	// 入侵防御开关/间隔以 kv 键保存（S05 入侵防御模块读取 intrusion.enabled / intrusion.intervalSec）
	for _, u := range updates {
		switch u.key {
		case "intrusion_enabled":
			_ = a.setSetting(ctx, "intrusion.enabled", u.value)
		case "intrusion_interval_sec":
			_ = a.setSetting(ctx, "intrusion.intervalSec", u.value)
		}
	}
	a.audit("shield-settings", "更新安全卫士设置", "", "", map[string]any{"keys": saved})
	a.clearCache()
	settings, _ := a.allSettings(ctx)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "saved": saved, "settings": settings})
}

func (a *App) handleCategories(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"items": shieldCategories,
		"total": len(shieldCategories),
	})
}
