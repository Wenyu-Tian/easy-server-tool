package store

import (
	"encoding/json"
	"errors"
	"strings"

	"github.com/nebula-console/nebula/internal/models"
)

// SSHHostKeysKVKey is the SQLite kv key holding the JSON map of recorded host
// key fingerprints. Map key = hostId (for managed hosts) or "host:port" (bare).
const SSHHostKeysKVKey = "ssh_hostkeys.json"

// LoadHostKeys reads the whole host-key map fresh from SQLite kv (never cached,
// so external edits to the kv row are observed immediately).
func (s *Store) LoadHostKeys() (map[string]models.HostKeyInfo, error) {
	out := map[string]models.HostKeyInfo{}
	var raw string
	err := s.DB.QueryRow(`SELECT value FROM kv WHERE key=?`, SSHHostKeysKVKey).Scan(&raw)
	if err != nil {
		// Errors (including no rows) mean no keys recorded yet.
		return out, nil
	}
	if strings.TrimSpace(raw) == "" {
		return out, nil
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return map[string]models.HostKeyInfo{}, nil
	}
	if out == nil {
		out = map[string]models.HostKeyInfo{}
	}
	return out, nil
}

// GetHostKey returns the record stored under key (hostId or host:port).
func (s *Store) GetHostKey(key string) (*models.HostKeyInfo, error) {
	all, err := s.LoadHostKeys()
	if err != nil {
		return nil, err
	}
	rec, ok := all[key]
	if !ok {
		return nil, nil
	}
	cp := rec
	return &cp, nil
}

// SaveHostKey inserts or updates one host-key record (read-modify-write under lock).
func (s *Store) SaveHostKey(key string, info models.HostKeyInfo) error {
	key = strings.TrimSpace(key)
	if key == "" {
		return errors.New("host key 记录键为空")
	}
	s.Lock()
	defer s.Unlock()
	all, err := s.LoadHostKeys()
	if err != nil {
		return err
	}
	all[key] = info
	return s.SetKV(SSHHostKeysKVKey, all)
}

// DeleteHostKey forgets the record stored under key.
func (s *Store) DeleteHostKey(key string) error {
	key = strings.TrimSpace(key)
	if key == "" {
		return nil
	}
	s.Lock()
	defer s.Unlock()
	all, err := s.LoadHostKeys()
	if err != nil {
		return err
	}
	if _, ok := all[key]; !ok {
		return nil
	}
	delete(all, key)
	return s.SetKV(SSHHostKeysKVKey, all)
}
