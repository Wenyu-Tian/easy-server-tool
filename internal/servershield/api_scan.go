package servershield

import (
	"net/http"
	"strings"
)

/*
 * HTTP handlers for scan detection ("扫描感知").
 */

// registerScanDetect mounts the /scan-detect/* API routes.
func (a *App) registerScanDetect(mux *http.ServeMux) {
	mux.HandleFunc("GET /scan-detect", a.handleScanDetect)
	mux.HandleFunc("POST /scan-detect/analyze", a.handleScanAnalyze)
	mux.HandleFunc("POST /scan-detect/block", a.handleScanBlock)
	mux.HandleFunc("GET /scan-detect/history", a.handleScanHistory)
}

func (a *App) handleScanDetect(w http.ResponseWriter, r *http.Request) {
	view := a.GetScanDetect(r.Context())
	writeJSON(w, http.StatusOK, view)
}

func (a *App) handleScanAnalyze(w http.ResponseWriter, r *http.Request) {
	var body struct {
		DryRun bool `json:"dryRun"`
	}
	if err := fwDecodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	res, err := a.AnalyzeScans(r.Context(), body.DryRun)
	if err != nil {
		fwWriteHTTPError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (a *App) handleScanBlock(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IP        string `json:"ip"`
		Permanent bool   `json:"permanent"`
		Minutes   int    `json:"minutes"`
		Reason    string `json:"reason"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	ip := strings.TrimSpace(body.IP)
	if ip == "" {
		writeErr(w, http.StatusBadRequest, "缺少 IP 地址")
		return
	}
	reason := strings.TrimSpace(body.Reason)
	if reason == "" {
		reason = "手动封禁"
	}
	if err := a.firewallBlockIP(r.Context(), ip, body.Permanent, body.Minutes, reason, "scan"); err != nil {
		fwWriteHTTPError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"ip":      ip,
		"message": "已封禁 IP " + ip,
	})
}

func (a *App) handleScanHistory(w http.ResponseWriter, r *http.Request) {
	limit := fwParseIntQuery(r, "limit", 50)
	items := a.GetScanHistory(r.Context(), limit)
	if items == nil {
		items = make([]ScanRun, 0)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items": items,
		"total": len(items),
	})
}
