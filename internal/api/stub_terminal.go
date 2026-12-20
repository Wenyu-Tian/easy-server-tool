package api

import "net/http"

// terminalHub is implemented by worker T1 in terminal.go / ws_terminal.go.
// This stub only keeps the package compiling.
type terminalHub struct{}

func newTerminalHub(s *Server) *terminalHub { return &terminalHub{} }
func (h *terminalHub) activeList() []any    { return []any{} }
func (h *terminalHub) closeSession(id, reason string) bool {
	return false
}
func (s *Server) handleTerminalWS(w http.ResponseWriter, r *http.Request) {
	http.Error(w, "terminal gateway not implemented", http.StatusNotImplemented)
}

func (h *terminalHub) closeAll() {}
