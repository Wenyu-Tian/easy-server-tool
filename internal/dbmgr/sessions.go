package dbmgr

import (
	"crypto/rand"
	"encoding/hex"
	"sync"
	"time"
)

// SessionTTL is how long a custom connection session stays valid.
const SessionTTL = 30 * time.Minute

// Session holds the connection parameters for a custom (remote / non-default)
// database connection. Passwords live only in process memory and are never
// persisted or written to audit logs.
type Session struct {
	ID            string
	HostID        string
	Engine        string
	Host          string
	Port          int
	User          string
	Password      string
	Database      string
	ServerVersion string
	CreatedAt     time.Time
	ExpiresAt     time.Time
}

// PublicSession is the JSON view returned to clients (never includes password).
type PublicSession struct {
	ID            string `json:"sessionId"`
	HostID        string `json:"hostId"`
	Engine        string `json:"engine"`
	Mode          string `json:"mode"`
	Host          string `json:"host"`
	Port          int    `json:"port"`
	User          string `json:"user"`
	Database      string `json:"database,omitempty"`
	ServerVersion string `json:"serverVersion,omitempty"`
	CreatedAt     string `json:"createdAt"`
	ExpiresAt     string `json:"expiresAt"`
}

// Public returns the safe view of the session.
func (s *Session) Public() PublicSession {
	return PublicSession{
		ID:            s.ID,
		HostID:        s.HostID,
		Engine:        s.Engine,
		Mode:          "custom",
		Host:          s.Host,
		Port:          s.Port,
		User:          s.User,
		Database:      s.Database,
		ServerVersion: s.ServerVersion,
		CreatedAt:     s.CreatedAt.UTC().Format(time.RFC3339),
		ExpiresAt:     s.ExpiresAt.UTC().Format(time.RFC3339),
	}
}

// SessionStore is an in-memory, mutex-protected session table with TTL expiry.
type SessionStore struct {
	mu       sync.Mutex
	sessions map[string]*Session
	now      func() time.Time
	ttl      time.Duration
}

// NewSessionStore creates an empty session store.
func NewSessionStore() *SessionStore {
	return &SessionStore{sessions: map[string]*Session{}, now: time.Now, ttl: SessionTTL}
}

func randomToken() (string, error) {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// Create registers a session and returns it (with a fresh random id).
func (st *SessionStore) Create(s *Session) (*Session, error) {
	id, err := randomToken()
	if err != nil {
		return nil, err
	}
	now := st.now()
	cp := *s
	cp.ID = id
	cp.CreatedAt = now
	cp.ExpiresAt = now.Add(st.ttl)
	st.mu.Lock()
	defer st.mu.Unlock()
	st.purgeLocked(now)
	st.sessions[id] = &cp
	out := cp
	return &out, nil
}

// Get returns a live session by id. Expired sessions are removed and treated
// as missing.
func (st *SessionStore) Get(id string) (*Session, bool) {
	if id == "" {
		return nil, false
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	now := st.now()
	s, ok := st.sessions[id]
	if !ok {
		return nil, false
	}
	if !now.Before(s.ExpiresAt) {
		st.wipeLocked(s)
		delete(st.sessions, id)
		return nil, false
	}
	cp := *s
	return &cp, true
}

// Delete removes a session and wipes its credentials from memory.
func (st *SessionStore) Delete(id string) bool {
	st.mu.Lock()
	defer st.mu.Unlock()
	s, ok := st.sessions[id]
	if !ok {
		return false
	}
	st.wipeLocked(s)
	delete(st.sessions, id)
	return true
}

// Len returns the number of live sessions (after purging expired ones).
func (st *SessionStore) Len() int {
	st.mu.Lock()
	defer st.mu.Unlock()
	st.purgeLocked(st.now())
	return len(st.sessions)
}

func (st *SessionStore) wipeLocked(s *Session) {
	// Overwrite password bytes in place before dropping the reference.
	if s.Password != "" {
		b := []byte(s.Password)
		for i := range b {
			b[i] = 0
		}
		s.Password = ""
	}
}

func (st *SessionStore) purgeLocked(now time.Time) {
	for id, s := range st.sessions {
		if !now.Before(s.ExpiresAt) {
			st.wipeLocked(s)
			delete(st.sessions, id)
		}
	}
}
