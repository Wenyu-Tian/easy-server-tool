package nebulaedeploy

import (
	"net/http"
	"strings"
)

// registerImageRoutes wires the runtime image cache endpoints (Console & Agent).
//
//	GET  /console/images          list configured runtime images + local cache state
//	POST /console/images/warm     pull missing images (inspect hit skips pull)
//	POST /console/images/load     offline `docker load -i <path>`
//	GET  /agent/images            same listing (reader tier)
//	POST /agent/images/warm       warm missing images (admin tier)
//	POST /agent/images/load       offline import (admin tier)
func (a *App) registerImageRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /console/images", a.handleConsoleImages)
	mux.HandleFunc("POST /console/images/warm", a.handleConsoleImagesWarm)
	mux.HandleFunc("POST /console/images/load", a.handleConsoleImagesLoad)
}

func (a *App) registerAgentImageRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /agent/images", a.agentHandlerWith(func(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
		if apiErr := a.requireTier(ac, tierReader); apiErr != nil {
			writeAPIError(w, apiErr)
			return
		}
		a.writeImagesResponse(w, r, nil)
	}))
	mux.HandleFunc("POST /agent/images/warm", a.agentHandlerWith(func(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
		if apiErr := a.requireTier(ac, tierAdmin); apiErr != nil {
			writeAPIError(w, apiErr)
			return
		}
		stacks := parseImageStacks(r)
		statuses, apiErr := a.warmImages(r.Context(), stacks)
		if apiErr == nil && len(statuses) > 0 {
			a.audit(r.Context(), "agent", ac.Token.ID, "", "images_warm", RiskAuto, true, "预热运行镜像（"+strings.Join(stacks, ",")+"）", map[string]any{"stacks": stacks})
		}
		if apiErr != nil {
			apiErr.Details["images"] = statuses
			writeAPIError(w, apiErr)
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "items": statuses, "total": len(statuses), "runtime": map[string]any{"dockerAvailable": dockerAvailable(), "pullEnabled": imagePullEnabled()}})
	}))
	mux.HandleFunc("POST /agent/images/load", a.agentHandlerWith(func(w http.ResponseWriter, r *http.Request, ac *AgentContext) {
		if apiErr := a.requireTier(ac, tierAdmin); apiErr != nil {
			writeAPIError(w, apiErr)
			return
		}
		var body struct {
			Path string `json:"path"`
		}
		if err := decodeJSON(r, &body); err != nil {
			writeDecodeErr(w, err)
			return
		}
		res, apiErr := a.loadImageTar(r.Context(), body.Path)
		if apiErr != nil {
			writeAPIError(w, apiErr)
			return
		}
		a.audit(r.Context(), "agent", ac.Token.ID, "", "images_load", RiskAuto, true, "离线导入运行镜像（"+body.Path+"）", map[string]any{"path": body.Path, "loaded": res["loaded"]})
		writeJSON(w, 200, res)
	}))
}

func parseImageStacks(r *http.Request) []string {
	raw := strings.TrimSpace(r.URL.Query().Get("stacks"))
	var body struct {
		Stacks []string `json:"stacks"`
	}
	if r.Body != nil && r.ContentLength != 0 {
		_ = decodeJSON(r, &body)
	}
	out := []string{}
	for _, s := range body.Stacks {
		if s = strings.ToLower(strings.TrimSpace(s)); s != "" {
			out = append(out, s)
		}
	}
	if len(out) == 0 && raw != "" {
		for _, s := range strings.Split(raw, ",") {
			if s = strings.ToLower(strings.TrimSpace(s)); s != "" {
				out = append(out, s)
			}
		}
	}
	return out
}

func (a *App) writeImagesResponse(w http.ResponseWriter, r *http.Request, _ *apiError) {
	statuses := a.imageStatusList(r.Context(), parseImageStacks(r))
	s, _ := a.loadSettings(r.Context())
	writeJSON(w, 200, map[string]any{
		"items":     statuses,
		"total":     len(statuses),
		"defaults":  defaultImagesMap(),
		"effective": effectiveImages(s),
		"order":     stackImageOrder,
		"runtime": map[string]any{
			"dockerAvailable": dockerAvailable(),
			"pullEnabled":     imagePullEnabled(),
			"pullTimeoutSec":  int(imagePullTimeout().Seconds()),
		},
	})
}

func (a *App) handleConsoleImages(w http.ResponseWriter, r *http.Request) {
	a.writeImagesResponse(w, r, nil)
}

func (a *App) handleConsoleImagesWarm(w http.ResponseWriter, r *http.Request) {
	stacks := parseImageStacks(r)
	statuses, apiErr := a.warmImages(r.Context(), stacks)
	if apiErr != nil {
		a.audit(r.Context(), "console", "", "", "images_warm", RiskAuto, false, "预热运行镜像失败", map[string]any{"stacks": stacks})
		writeAPIError(w, apiErr)
		return
	}
	if len(stacks) == 0 {
		stacks = stackImageOrder
	}
	a.audit(r.Context(), "console", "", "", "images_warm", RiskAuto, true, "预热运行镜像（"+strings.Join(stacks, ",")+"）", map[string]any{"stacks": stacks})
	writeJSON(w, 200, map[string]any{
		"ok": true, "items": statuses, "total": len(statuses), "defaults": defaultImagesMap(),
		"runtime": map[string]any{"dockerAvailable": dockerAvailable(), "pullEnabled": imagePullEnabled()},
	})
}

func (a *App) handleConsoleImagesLoad(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path string `json:"path"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	res, apiErr := a.loadImageTar(r.Context(), body.Path)
	if apiErr != nil {
		a.audit(r.Context(), "console", "", "", "images_load", RiskAuto, false, "离线导入运行镜像失败", map[string]any{"path": body.Path})
		writeAPIError(w, apiErr)
		return
	}
	a.audit(r.Context(), "console", "", "", "images_load", RiskAuto, true, "离线导入运行镜像（"+body.Path+"）", map[string]any{"path": body.Path, "loaded": res["loaded"]})
	writeJSON(w, 200, res)
}
