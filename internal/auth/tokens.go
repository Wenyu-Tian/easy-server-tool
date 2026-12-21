package auth

import (
	"crypto/subtle"
	"encoding/json"
	"log"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/store"
)

// APIToken is a long-lived automation token. Only its SHA-256 hash is stored.
type APIToken struct {
	ID         string     `json:"id"`
	Name       string     `json:"name"`
	Prefix     string     `json:"prefix"`
	Hash       string     `json:"hash"`
	CreatedAt  time.Time  `json:"createdAt"`
	LastUsedAt *time.Time `json:"lastUsedAt,omitempty"`
	ExpiresAt  *time.Time `json:"expiresAt,omitempty"`
}

// APITokenView is the public representation returned by the tokens API (no hash).
type APITokenView struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Prefix     string `json:"prefix"`
	CreatedAt  string `json:"createdAt"`
	LastUsedAt string `json:"lastUsedAt,omitempty"`
	ExpiresAt  string `json:"expiresAt,omitempty"`
	Expired    bool   `json:"expired"`
}

// View converts an API token to its public API representation.
func (t *APIToken) View(now time.Time) APITokenView {
	v := APITokenView{
		ID:        t.ID,
		Name:      t.Name,
		Prefix:    t.Prefix,
		CreatedAt: iso(t.CreatedAt),
	}
	if t.LastUsedAt != nil {
		v.LastUsedAt = iso(*t.LastUsedAt)
	}
	if t.ExpiresAt != nil {
		v.ExpiresAt = iso(*t.ExpiresAt)
		v.Expired = !now.Before(*t.ExpiresAt)
	}
	return v
}

func (m *Manager) loadTokens() error {
	var list []*APIToken
	if err := m.db.GetKV(KeyTokens, &list); err != nil {
		// Tolerate missing/corrupt KV document.
		return nil
	}
	m.tokMu.Lock()
	defer m.tokMu.Unlock()
	for _, t := range list {
		if t == nil || t.ID == "" || t.Hash == "" {
			continue
		}
		m.tokens[t.ID] = t
	}
	return nil
}

func (m *Manager) persistTokensLocked() {
	list := make([]*APIToken, 0, len(m.tokens))
	for _, t := range m.tokens {
		list = append(list, t)
	}
	if err := m.db.SetKV(KeyTokens, list); err != nil {
		log.Printf("[nebula] 保存 API 令牌失败: %v", err)
	}
}

// CreateToken creates a new API token, returning the plaintext (shown once) and view.
func (m *Manager) CreateToken(name string, expiresInDays int) (string, APITokenView, error) {
	name = strings.TrimSpace(name)
	if name == "" || len([]rune(name)) > 64 {
		return "", APITokenView{}, ErrInvalidTokenName
	}
	if expiresInDays < 0 || expiresInDays > 3650 {
		return "", APITokenView{}, ErrInvalidExpiry
	}
	raw := "nb_" + randomHex(32)
	now := time.Now().UTC()
	t := &APIToken{
		ID:        store.NewID("tok"),
		Name:      name,
		Prefix:    raw[:11], // "nb_" + first 8 hex chars
		Hash:      hashToken(raw),
		CreatedAt: now,
	}
	if expiresInDays > 0 {
		exp := now.Add(time.Duration(expiresInDays) * 24 * time.Hour)
		t.ExpiresAt = &exp
	}
	m.tokMu.Lock()
	m.tokens[t.ID] = t
	m.persistTokensLocked()
	m.tokMu.Unlock()
	return raw, t.View(now), nil
}

// AuthenticateToken validates a plaintext API token, rejects expired ones and
// records lastUsedAt.
func (m *Manager) AuthenticateToken(raw string) (*APIToken, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" || !strings.HasPrefix(raw, TokenPrefix) {
		return nil, false
	}
	h := hashToken(raw)
	now := time.Now().UTC()
	m.tokMu.Lock()
	defer m.tokMu.Unlock()
	var found *APIToken
	for _, t := range m.tokens {
		if subtle.ConstantTimeCompare([]byte(t.Hash), []byte(h)) == 1 {
			found = t
			break
		}
	}
	if found == nil {
		return nil, false
	}
	if found.ExpiresAt != nil && !now.Before(*found.ExpiresAt) {
		return nil, false
	}
	// Persist lastUsedAt at most once per 10 seconds to avoid constant writes.
	if found.LastUsedAt == nil || now.Sub(*found.LastUsedAt) >= 10*time.Second {
		ts := now
		found.LastUsedAt = &ts
		m.persistTokensLocked()
	}
	cp := *found
	return &cp, true
}

// ListTokens returns public views of all tokens.
func (m *Manager) ListTokens() []APITokenView {
	now := time.Now().UTC()
	m.tokMu.Lock()
	defer m.tokMu.Unlock()
	out := make([]APITokenView, 0, len(m.tokens))
	for _, t := range m.tokens {
		out = append(out, t.View(now))
	}
	return out
}

// RevokeToken deletes a token by ID.
func (m *Manager) RevokeToken(id string) bool {
	m.tokMu.Lock()
	defer m.tokMu.Unlock()
	if _, ok := m.tokens[id]; !ok {
		return false
	}
	delete(m.tokens, id)
	m.persistTokensLocked()
	return true
}

// MarshalTokensForTest exposes raw JSON for debugging in tests.
func (m *Manager) MarshalTokensForTest() ([]byte, error) {
	m.tokMu.Lock()
	defer m.tokMu.Unlock()
	return json.Marshal(m.tokens)
}
