package auth

import (
	"encoding/json"
	"log"
	"time"

	"github.com/nebula-console/nebula/internal/store"
)

// Session is a server-side login session. Only the SHA-256 hash of the cookie
// token is persisted; the plaintext token lives only in the client's cookie.
type Session struct {
	ID         string    `json:"id"`
	TokenHash  string    `json:"tokenHash"`
	IP         string    `json:"ip"`
	UA         string    `json:"ua"`
	CreatedAt  time.Time `json:"createdAt"`
	LastSeenAt time.Time `json:"lastSeenAt"`
	ExpiresAt  time.Time `json:"expiresAt"`
}

// SessionView is the public representation returned by the sessions API.
type SessionView struct {
	ID         string `json:"id"`
	IP         string `json:"ip"`
	UA         string `json:"ua"`
	CreatedAt  string `json:"createdAt"`
	LastSeenAt string `json:"lastSeenAt"`
	ExpiresAt  string `json:"expiresAt"`
	Current    bool   `json:"current"`
}

func iso(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

// View converts a session to its API representation.
func (s *Session) View(current bool) SessionView {
	return SessionView{
		ID:         s.ID,
		IP:         s.IP,
		UA:         s.UA,
		CreatedAt:  iso(s.CreatedAt),
		LastSeenAt: iso(s.LastSeenAt),
		ExpiresAt:  iso(s.ExpiresAt),
		Current:    current,
	}
}

func (m *Manager) loadSessions() error {
	var list []*Session
	if err := m.db.GetKV(KeySessions, &list); err != nil {
		return nil
	}
	now := time.Now()
	m.sessMu.Lock()
	defer m.sessMu.Unlock()
	for _, s := range list {
		if s == nil || s.ID == "" || s.TokenHash == "" {
			continue
		}
		if !s.ExpiresAt.IsZero() && !now.Before(s.ExpiresAt) {
			continue
		}
		m.sessions[s.ID] = s
	}
	return nil
}

func (m *Manager) persistSessionsLocked() {
	list := make([]*Session, 0, len(m.sessions))
	for _, s := range m.sessions {
		list = append(list, s)
	}
	if err := m.db.SetKV(KeySessions, list); err != nil {
		log.Printf("[nebula] 保存会话列表失败: %v", err)
	}
}

func (m *Manager) pruneSessionsLocked(now time.Time) bool {
	changed := false
	for id, s := range m.sessions {
		if !s.ExpiresAt.IsZero() && !now.Before(s.ExpiresAt) {
			delete(m.sessions, id)
			changed = true
		}
	}
	return changed
}

// CreateSession issues a new session and returns it together with the plaintext
// cookie token (which is never persisted).
func (m *Manager) CreateSession(ip, ua string) (*Session, string, error) {
	raw := randomHex(32)
	now := time.Now().UTC()
	m.sessMu.Lock()
	defer m.sessMu.Unlock()
	m.pruneSessionsLocked(now)
	ttl := m.opts.SessionTTL
	if ttl <= 0 {
		ttl = DefaultSessionTTL
	}
	s := &Session{
		ID:         store.NewID("ses"),
		TokenHash:  hashToken(raw),
		IP:         truncateRunes(ip, 128),
		UA:         truncateRunes(ua, 300),
		CreatedAt:  now,
		LastSeenAt: now,
		ExpiresAt:  now.Add(ttl),
	}
	m.sessions[s.ID] = s
	m.persistSessionsLocked()
	cp := *s
	return &cp, raw, nil
}

// AuthenticateSession looks up a session by its plaintext cookie token and updates
// its lastSeenAt (throttled to at most once per 15 seconds).
// An optional idle timeout (runtime password policy) expires inactive sessions.
func (m *Manager) AuthenticateSession(raw string) (*Session, bool) {
	if raw == "" {
		return nil, false
	}
	h := hashToken(raw)
	now := time.Now().UTC()
	m.sessMu.Lock()
	defer m.sessMu.Unlock()
	var found *Session
	for _, s := range m.sessions {
		if s.TokenHash == h {
			found = s
			break
		}
	}
	if found == nil {
		return nil, false
	}
	if !found.ExpiresAt.IsZero() && !now.Before(found.ExpiresAt) {
		delete(m.sessions, found.ID)
		m.persistSessionsLocked()
		return nil, false
	}
	if m.idleTimeout > 0 && now.Sub(found.LastSeenAt) > m.idleTimeout {
		delete(m.sessions, found.ID)
		m.persistSessionsLocked()
		return nil, false
	}
	if now.Sub(found.LastSeenAt) >= 15*time.Second {
		found.LastSeenAt = now
		m.persistSessionsLocked()
	}
	cp := *found
	return &cp, true
}

// DeleteSessionByToken revokes the session identified by the plaintext cookie token.
func (m *Manager) DeleteSessionByToken(raw string) bool {
	if raw == "" {
		return false
	}
	h := hashToken(raw)
	m.sessMu.Lock()
	defer m.sessMu.Unlock()
	for id, s := range m.sessions {
		if s.TokenHash == h {
			delete(m.sessions, id)
			m.persistSessionsLocked()
			return true
		}
	}
	return false
}

// DeleteSession revokes a session by ID.
func (m *Manager) DeleteSession(id string) bool {
	m.sessMu.Lock()
	defer m.sessMu.Unlock()
	if _, ok := m.sessions[id]; !ok {
		return false
	}
	delete(m.sessions, id)
	m.persistSessionsLocked()
	return true
}

// ListSessions returns all active (non-expired) sessions, optionally marking currentID.
func (m *Manager) ListSessions(currentID string) []SessionView {
	now := time.Now().UTC()
	m.sessMu.Lock()
	defer m.sessMu.Unlock()
	if m.pruneSessionsLocked(now) {
		m.persistSessionsLocked()
	}
	out := make([]SessionView, 0, len(m.sessions))
	for _, s := range m.sessions {
		out = append(out, s.View(s.ID == currentID))
	}
	return out
}

// DeleteAllSessions revokes every active session and returns how many were removed.
func (m *Manager) DeleteAllSessions() int {
	m.sessMu.Lock()
	defer m.sessMu.Unlock()
	n := len(m.sessions)
	m.sessions = map[string]*Session{}
	m.persistSessionsLocked()
	return n
}

// CountSessions returns the number of active sessions.
func (m *Manager) CountSessions() int {
	m.sessMu.Lock()
	defer m.sessMu.Unlock()
	m.pruneSessionsLocked(time.Now().UTC())
	return len(m.sessions)
}

// MarshalSessionsForTest exposes raw JSON for debugging in tests.
func (m *Manager) MarshalSessionsForTest() ([]byte, error) {
	m.sessMu.Lock()
	defer m.sessMu.Unlock()
	return json.Marshal(m.sessions)
}
