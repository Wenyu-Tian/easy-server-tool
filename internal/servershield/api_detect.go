package servershield

import (
	"context"
	"net/http"
	"strings"
)

// registerDetect mounts the 安全检测 endpoints.
func (a *App) registerDetect(mux *http.ServeMux) {
	mux.HandleFunc("/detect/run", a.handleDetectRun)
	mux.HandleFunc("/detect/latest", a.handleDetectLatest)
	mux.HandleFunc("/detect/scans", a.handleDetectScans)
	mux.HandleFunc("/detect/dismiss", a.handleDetectDismiss)
	mux.HandleFunc("/detect/undismiss", a.handleDetectUndismiss)
	mux.HandleFunc("/detect/ignored", a.handleDetectIgnored)
}

type detectRunRequest struct {
	Types  []string `json:"types"`
	DryRun bool     `json:"dryRun"`
}

// POST /detect/run
func (a *App) handleDetectRun(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "请求方法不支持")
		return
	}
	var req detectRunRequest
	if err := hwDecodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求参数格式错误")
		return
	}
	types, err := detectNormalizeTypes(req.Types)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	res, err := a.detectRun(r.Context(), types, req.DryRun)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// GET /detect/latest
func (a *App) handleDetectLatest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "请求方法不支持")
		return
	}
	res, err := a.detectLatest(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// GET /detect/scans
func (a *App) handleDetectScans(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "请求方法不支持")
		return
	}
	items, err := a.detectScans(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
}

// GET /detect/ignored
func (a *App) handleDetectIgnored(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "请求方法不支持")
		return
	}
	items, err := a.detectIgnored(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
}

type detectDismissRequest struct {
	FindingID string `json:"findingId"`
}

// POST /detect/dismiss
func (a *App) handleDetectDismiss(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "请求方法不支持")
		return
	}
	var req detectDismissRequest
	if err := hwDecodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求参数格式错误")
		return
	}
	req.FindingID = strings.TrimSpace(req.FindingID)
	if req.FindingID == "" {
		writeErr(w, http.StatusBadRequest, "缺少 findingId")
		return
	}
	ctx := r.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	id, err := a.detectDismiss(ctx, req.FindingID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	a.hdDetectAudit(ctx, "忽略检测项："+req.FindingID, map[string]any{"findingId": req.FindingID})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": id, "findingId": req.FindingID})
}

// POST /detect/undismiss
func (a *App) handleDetectUndismiss(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "请求方法不支持")
		return
	}
	var req detectDismissRequest
	if err := hwDecodeBody(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求参数格式错误")
		return
	}
	req.FindingID = strings.TrimSpace(req.FindingID)
	if req.FindingID == "" {
		writeErr(w, http.StatusBadRequest, "缺少 findingId")
		return
	}
	ctx := r.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	removed, err := a.detectUndismiss(ctx, req.FindingID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	a.hdDetectAudit(ctx, "取消忽略检测项："+req.FindingID, map[string]any{"findingId": req.FindingID})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "findingId": req.FindingID, "removed": removed})
}
