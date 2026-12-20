package api

import (
	"sort"
	"sync"
)

// terminalHub keeps track of all active interactive terminal sessions.
// It is shared between the WebSocket gateway (/ws/terminal) and the REST
// handlers (GET /api/sessions, DELETE /api/sessions/{id}, dashboard, shutdown).
type terminalHub struct {
	s        *Server
	mu       sync.Mutex
	sessions map[string]*activeTerm
}

func newTerminalHub(s *Server) *terminalHub {
	return &terminalHub{s: s, sessions: make(map[string]*activeTerm)}
}

func (h *terminalHub) add(t *activeTerm) {
	if h == nil || t == nil {
		return
	}
	h.mu.Lock()
	if h.sessions == nil {
		h.sessions = make(map[string]*activeTerm)
	}
	h.sessions[t.id] = t
	h.mu.Unlock()
}

func (h *terminalHub) remove(id string) {
	if h == nil {
		return
	}
	h.mu.Lock()
	delete(h.sessions, id)
	h.mu.Unlock()
}

// terminalActiveView is the public JSON view of an active session returned in
// GET /api/sessions (`active`) and GET /api/dashboard/overview.
type terminalActiveView struct {
	ID          string `json:"id"`
	HostID      string `json:"hostId"`
	HostName    string `json:"hostName"`
	Host        string `json:"host"`
	Port        int    `json:"port"`
	Username    string `json:"username"`
	Title       string `json:"title"`
	StartedAt   string `json:"startedAt"`
	Status      string `json:"status"`
	BytesIn     int64  `json:"bytesIn"`
	BytesOut    int64  `json:"bytesOut"`
	ClientIP    string `json:"clientIp"`
	ConnectedAt string `json:"connectedAt"`
}

// activeList returns a snapshot of all active terminal sessions.
func (h *terminalHub) activeList() []any {
	out := []any{}
	if h == nil {
		return out
	}
	h.mu.Lock()
	list := make([]*activeTerm, 0, len(h.sessions))
	for _, t := range h.sessions {
		list = append(list, t)
	}
	h.mu.Unlock()
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].startedAt != list[j].startedAt {
			return list[i].startedAt < list[j].startedAt
		}
		return list[i].id < list[j].id
	})
	for _, t := range list {
		out = append(out, t.view())
	}
	return out
}

// closeSession asks the session with the given id to terminate. It returns
// true when such an active session exists.
func (h *terminalHub) closeSession(id, reason string) bool {
	if h == nil {
		return false
	}
	h.mu.Lock()
	t := h.sessions[id]
	h.mu.Unlock()
	if t == nil {
		return false
	}
	if reason == "" {
		reason = "管理员终止会话"
	}
	t.requestShutdown(reason)
	return true
}

// closeAll terminates every active session (used on server shutdown).
func (h *terminalHub) closeAll() {
	if h == nil {
		return
	}
	h.mu.Lock()
	list := make([]*activeTerm, 0, len(h.sessions))
	for _, t := range h.sessions {
		list = append(list, t)
	}
	h.mu.Unlock()
	for _, t := range list {
		t.requestShutdown("服务关闭，会话已终止")
	}
}
