package auth

import (
	"errors"
	"log"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/store"
)

// TempToken grants time-limited, use-limited panel access without the admin password.
type TempToken struct {
	ID         string     `json:"id"`
	Name       string     `json:"name"`
	Prefix     string     `json:"prefix"`
	Hash       string     `json:"hash"`
	CreatedAt  time.Time  `json:"createdAt"`
	ExpiresAt  time.Time  `json:"expiresAt"`
	MaxUses    int        `json:"maxUses"`
	Uses       int        `json:"uses"`
	Revoked    bool       `json:"revoked"`
	LastUsedAt *time.Time `json:"lastUsedAt,omitempty"`
}

// TempTokenView is the public representation returned by the temp-token API.
type TempTokenView struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Prefix     string `json:"prefix"`
	CreatedAt  string `json:"createdAt"`
	ExpiresAt  string `json:"expiresAt"`
	MaxUses    int    `json:"maxUses"`
	Uses       int    `json:"uses"`
	Revoked    bool   `json:"revoked"`
	Expired    bool   `json:"expired"`
	LastUsedAt string `json:"lastUsedAt,omitempty"`
}

var (
	// ErrTempTokenInvalid is returned when a temporary token is unknown, revoked or expired.
	ErrTempTokenInvalid = errors.New("临时访问令牌无效、已过期或已达使用次数上限")
	// ErrTempTokenInput is returned for invalid temp-token creation parameters.
	ErrTempTokenInput = errors.New("有效期需在 1 分钟到 30 天之间，使用次数需在 1 到 100 之间")
)

func (t *TempToken) View(now time.Time) TempTokenView {
	v := TempTokenView{
		ID:        t.ID,
		Name:      t.Name,
		Prefix:    t.Prefix,
		CreatedAt: iso(t.CreatedAt),
		ExpiresAt: iso(t.ExpiresAt),
		MaxUses:   t.MaxUses,
		Uses:      t.Uses,
		Revoked:   t.Revoked,
		Expired:   !now.Before(t.ExpiresAt),
	}
	if t.LastUsedAt != nil {
		v.LastUsedAt = iso(*t.LastUsedAt)
	}
	return v
}

func (m *Manager) loadTempTokens() error {
	var list []*TempToken
	if err := m.db.GetKV(KeyTempTokens, &list); err != nil {
		return nil
	}
	m.tempMu.Lock()
	defer m.tempMu.Unlock()
	for _, t := range list {
		if t == nil || t.ID == "" || t.Hash == "" {
			continue
		}
		m.temps[t.ID] = t
	}
	return nil
}

func (m *Manager) persistTempTokensLocked() {
	list := make([]*TempToken, 0, len(m.temps))
	for _, t := range m.temps {
		list = append(list, t)
	}
	if err := m.db.SetKV(KeyTempTokens, list); err != nil {
		log.Printf("[nebula] 保存临时访问令牌失败: %v", err)
	}
}

// CreateTempToken creates a temporary access token. The plaintext token is
// returned once and never persisted.
func (m *Manager) CreateTempToken(name string, expiresInMinutes int, maxUses int) (string, TempTokenView, error) {
	name = strings.TrimSpace(name)
	if len([]rune(name)) > 64 {
		name = string([]rune(name)[:64])
	}
	if name == "" {
		name = "临时授权"
	}
	if expiresInMinutes < 1 || expiresInMinutes > 30*24*60 {
		return "", TempTokenView{}, ErrTempTokenInput
	}
	if maxUses < 1 || maxUses > 100 {
		return "", TempTokenView{}, ErrTempTokenInput
	}
	raw := "tmp_" + randomHex(24)
	now := time.Now().UTC()
	t := &TempToken{
		ID:        store.NewID("tmp"),
		Name:      name,
		Prefix:    raw[:12],
		Hash:      hashToken(raw),
		CreatedAt: now,
		ExpiresAt: now.Add(time.Duration(expiresInMinutes) * time.Minute),
		MaxUses:   maxUses,
	}
	m.tempMu.Lock()
	m.temps[t.ID] = t
	m.persistTempTokensLocked()
	m.tempMu.Unlock()
	return raw, t.View(now), nil
}

// ListTempTokens returns all temp-token views.
func (m *Manager) ListTempTokens() []TempTokenView {
	now := time.Now().UTC()
	m.tempMu.Lock()
	defer m.tempMu.Unlock()
	out := make([]TempTokenView, 0, len(m.temps))
	for _, t := range m.temps {
		out = append(out, t.View(now))
	}
	return out
}

// RevokeTempToken revokes (deletes) a temp token by ID.
func (m *Manager) RevokeTempToken(id string) bool {
	m.tempMu.Lock()
	defer m.tempMu.Unlock()
	if _, ok := m.temps[id]; !ok {
		return false
	}
	delete(m.temps, id)
	m.persistTempTokensLocked()
	return true
}

// RedeemTempToken validates a plaintext temp token, consumes one use and returns the token view.
func (m *Manager) RedeemTempToken(raw string) (*TempToken, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, ErrTempTokenInvalid
	}
	h := hashToken(raw)
	now := time.Now().UTC()
	m.tempMu.Lock()
	defer m.tempMu.Unlock()
	var found *TempToken
	for _, t := range m.temps {
		if subtleEqual(t.Hash, h) {
			found = t
			break
		}
	}
	if found == nil || found.Revoked || !now.Before(found.ExpiresAt) || found.Uses >= found.MaxUses {
		return nil, ErrTempTokenInvalid
	}
	found.Uses++
	ts := now
	found.LastUsedAt = &ts
	m.persistTempTokensLocked()
	cp := *found
	return &cp, nil
}

// TempTokenByID returns the stored token (tests).
func (m *Manager) TempTokenByID(id string) *TempToken {
	m.tempMu.Lock()
	defer m.tempMu.Unlock()
	if t, ok := m.temps[id]; ok {
		cp := *t
		return &cp
	}
	return nil
}
