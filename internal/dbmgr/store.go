package dbmgr

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// SavedQuery is a favourite SQL statement stored in <DataDir>/dbmgr.json.
type SavedQuery struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Engine    string `json:"engine"`
	HostID    string `json:"hostId,omitempty"`
	Database  string `json:"database,omitempty"`
	SQL       string `json:"sql"`
	CreatedAt string `json:"createdAt"`
}

type metaFile struct {
	SavedQueries []SavedQuery `json:"savedQueries"`
}

// MetaStore persists saved queries under <DataDir>/dbmgr.json with 0600 perms
// using atomic temp-file + rename writes.
type MetaStore struct {
	mu   sync.Mutex
	path string
	list []SavedQuery
}

// NewMetaStore loads (or initialises) the metadata file for dataDir. If dataDir
// is empty, persistence is disabled and everything stays in memory.
func NewMetaStore(dataDir string) *MetaStore {
	ms := &MetaStore{}
	if strings.TrimSpace(dataDir) != "" {
		ms.path = filepath.Join(dataDir, "dbmgr.json")
	}
	ms.load()
	return ms
}

func (m *MetaStore) load() {
	if m.path == "" {
		return
	}
	data, err := os.ReadFile(m.path)
	if err != nil {
		return
	}
	var mf metaFile
	if json.Unmarshal(data, &mf) == nil && mf.SavedQueries != nil {
		m.list = mf.SavedQueries
	}
}

func (m *MetaStore) saveLocked() error {
	if m.path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(m.path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(metaFile{SavedQueries: m.list}, "", "  ")
	if err != nil {
		return err
	}
	tmp := m.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, m.path)
}

// List returns saved queries, optionally filtered by engine/hostId.
func (m *MetaStore) List(engine, hostID string) []SavedQuery {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]SavedQuery, 0, len(m.list))
	for _, q := range m.list {
		if engine != "" && q.Engine != engine {
			continue
		}
		if hostID != "" && q.HostID != "" && q.HostID != hostID {
			continue
		}
		out = append(out, q)
	}
	return out
}

// Add creates and persists a saved query.
func (m *MetaStore) Add(q SavedQuery) (SavedQuery, error) {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		return SavedQuery{}, err
	}
	q.ID = hex.EncodeToString(b)
	q.CreatedAt = time.Now().UTC().Format(time.RFC3339)
	m.mu.Lock()
	defer m.mu.Unlock()
	m.list = append(m.list, q)
	if err := m.saveLocked(); err != nil {
		m.list = m.list[:len(m.list)-1]
		return SavedQuery{}, err
	}
	return q, nil
}

// Delete removes a saved query by id.
func (m *MetaStore) Delete(id string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	idx := -1
	for i, q := range m.list {
		if q.ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		return false, nil
	}
	removed := m.list[idx]
	m.list = append(m.list[:idx], m.list[idx+1:]...)
	if err := m.saveLocked(); err != nil {
		m.list = append(m.list[:idx], append([]SavedQuery{removed}, m.list[idx:]...)...)
		return false, err
	}
	return true, nil
}
