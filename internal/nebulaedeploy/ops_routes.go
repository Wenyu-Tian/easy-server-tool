package nebulaedeploy

import "net/http"

// registerConsoleOps wires the v1 ops endpoints (usage/quotas, projects/batch,
// webhooks/events, maintenance). Called once from registerConsole.
func (a *App) registerConsoleOps(mux *http.ServeMux) {
	a.registerConsoleUsageOps(mux)
	a.registerConsoleProjectOps(mux)
	a.registerConsoleWebhookOps(mux)
	a.registerConsoleMaintenanceOps(mux)
}

// registerAgentOps wires agent read-only usage/quota endpoints. Called once
// from registerAgent.
func (a *App) registerAgentOps(mux *http.ServeMux) {
	a.registerAgentUsageOps(mux)
}
