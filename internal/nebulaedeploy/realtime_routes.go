package nebulaedeploy

import "net/http"

// registerRealtime wires the v1 realtime endpoints (SSE deploy logs, console
// events SSE + long-poll, deployment step/log queries, multi-version preheat,
// token rotation/cleanup) onto the plugin mux.
func (a *App) registerRealtime(mux *http.ServeMux) {
	/* ---- Console API (session / cookie; GET requests are CSRF-exempt) ---- */
	mux.HandleFunc("GET /console/events", a.handleConsoleEventsSSE)
	mux.HandleFunc("GET /console/events/poll", a.handleConsoleEventsPoll)
	mux.HandleFunc("GET /console/deployments/{deployId}", a.handleConsoleDeploymentDetail)
	mux.HandleFunc("GET /console/deployments/{deployId}/events", a.handleConsoleDeployEventsSSE)
	mux.HandleFunc("GET /console/deployments/{deployId}/log", a.handleConsoleDeploymentLog)
	mux.HandleFunc("GET /console/apps/{appId}/events", a.handleConsoleAppEventsSSE)
	mux.HandleFunc("GET /console/apps/{appId}/previews", a.handleConsoleListPreviews)
	mux.HandleFunc("POST /console/apps/{appId}/preheat", a.handleConsolePreheat)
	mux.HandleFunc("POST /console/apps/{appId}/previews/{previewId}/stop", a.handleConsoleStopPreview)
	mux.HandleFunc("POST /console/tokens/{id}/rotate", a.handleConsoleRotateToken)
	mux.HandleFunc("POST /console/tokens/cleanup", a.handleConsoleCleanupTokens)

	/* ---- Agent API (Bearer ndt_...; action scopes enforced in handleAgent) ---- */
	mux.HandleFunc("POST /agent/apps/{appId}/preheat", a.agentHandlerWith(a.handleAgentPreheat))
	mux.HandleFunc("GET /agent/apps/{appId}/versions", a.agentHandlerWith(a.handleAgentVersions))
	mux.HandleFunc("GET /agent/apps/{appId}/previews", a.agentHandlerWith(a.handleAgentListPreviews))
	mux.HandleFunc("POST /agent/apps/{appId}/previews/{previewId}/stop", a.agentHandlerWith(a.handleAgentStopPreview))
	mux.HandleFunc("GET /agent/deployments/{deployId}", a.agentHandlerWith(a.handleAgentDeploymentDetail))
	mux.HandleFunc("GET /agent/deployments/{deployId}/events", a.agentHandlerWith(a.handleAgentDeployEventsSSE))
	mux.HandleFunc("POST /agent/me/token/rotate", a.agentHandlerWith(a.handleAgentRotateToken))
	mux.HandleFunc("POST /agent/me/rotate", a.agentHandlerWith(a.handleAgentRotateToken))
	mux.HandleFunc("POST /agent/token/rotate", a.agentHandlerWith(a.handleAgentRotateToken))
}
