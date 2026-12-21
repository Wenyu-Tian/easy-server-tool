package apphost

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"
)

/* ------------------------------ local metadata ------------------------------ */

// AppMeta is the locally persisted metadata for a managed app. Live status is
// always queried from systemd/pm2; this only stores configuration + history.
type AppMeta struct {
	ID             string            `json:"id"`
	Name           string            `json:"name"`
	DisplayName    string            `json:"displayName"`
	Runtime        string            `json:"runtime"`
	Cwd            string            `json:"cwd"`
	StartCommand   string            `json:"startCommand"`
	Port           int               `json:"port,omitempty"`
	Env            map[string]string `json:"env"`
	User           string            `json:"user"`
	MemoryLimitMb  int               `json:"memoryLimitMb,omitempty"`
	AutoRestart    bool              `json:"autoRestart"`
	ProcessManager string            `json:"processManager,omitempty"`
	CreatedAt      string            `json:"createdAt"`
	UpdatedAt      string            `json:"updatedAt,omitempty"`
	LastAction     string            `json:"lastAction,omitempty"`
	LastActionAt   string            `json:"lastActionAt,omitempty"`
}

type metaFile struct {
	Version int                            `json:"version"`
	Apps    map[string]map[string]*AppMeta `json:"apps"` // hostID -> name -> meta
}

// MetaStore persists app metadata as JSON (atomic write, 0600). It is safe
// for concurrent use within the process.
type MetaStore struct {
	mu   sync.Mutex
	path string
	data metaFile
}

// NewMetaStore opens (or lazily creates) <dataDir>/apps-manager.json.
func NewMetaStore(dataDir string) *MetaStore {
	if dataDir == "" {
		dataDir = os.TempDir()
	}
	ms := &MetaStore{
		path: filepath.Join(dataDir, "apps-manager.json"),
		data: metaFile{Version: 1, Apps: map[string]map[string]*AppMeta{}},
	}
	ms.load()
	return ms
}

// Path returns the backing file path (for tests/diagnostics).
func (m *MetaStore) Path() string { return m.path }

func (m *MetaStore) load() {
	raw, err := os.ReadFile(m.path)
	if err != nil {
		return
	}
	var mf metaFile
	if err := json.Unmarshal(raw, &mf); err != nil {
		return
	}
	if mf.Apps == nil {
		mf.Apps = map[string]map[string]*AppMeta{}
	}
	if mf.Version == 0 {
		mf.Version = 1
	}
	m.data = mf
}

func (m *MetaStore) saveLocked() error {
	if err := os.MkdirAll(filepath.Dir(m.path), 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(m.data, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmp := m.path + ".tmp-" + randomHex(4)
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	_ = os.Chmod(tmp, 0o600)
	if err := os.Rename(tmp, m.path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// Get returns a copy of an app's metadata.
func (m *MetaStore) Get(hostID, name string) (*AppMeta, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	hm := m.data.Apps[hostID]
	if hm == nil {
		return nil, false
	}
	am, ok := hm[name]
	if !ok || am == nil {
		return nil, false
	}
	c := *am
	c.Env = copyEnv(am.Env)
	return &c, true
}

// List returns copies of all app metadata for a host.
func (m *MetaStore) List(hostID string) []*AppMeta {
	m.mu.Lock()
	defer m.mu.Unlock()
	hm := m.data.Apps[hostID]
	out := make([]*AppMeta, 0, len(hm))
	for _, am := range hm {
		if am == nil {
			continue
		}
		c := *am
		c.Env = copyEnv(am.Env)
		out = append(out, &c)
	}
	return out
}

// HasAnyPM2 reports whether any app for hostID uses pm2.
func (m *MetaStore) HasAnyPM2(hostID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, am := range m.data.Apps[hostID] {
		if am != nil && am.ProcessManager == "pm2" {
			return true
		}
	}
	return false
}

// Put saves app metadata, assigning ID/createdAt on first insert.
func (m *MetaStore) Put(hostID string, meta *AppMeta) error {
	if meta == nil {
		return errors.New("nil meta")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.data.Apps == nil {
		m.data.Apps = map[string]map[string]*AppMeta{}
	}
	if m.data.Apps[hostID] == nil {
		m.data.Apps[hostID] = map[string]*AppMeta{}
	}
	c := *meta
	c.Env = copyEnv(meta.Env)
	if existing, ok := m.data.Apps[hostID][c.Name]; ok && existing != nil {
		if c.ID == "" {
			c.ID = existing.ID
		}
		if c.CreatedAt == "" {
			c.CreatedAt = existing.CreatedAt
		}
	}
	if c.ID == "" {
		c.ID = "app_" + randomHex(4)
	}
	if c.CreatedAt == "" {
		c.CreatedAt = nowISO()
	}
	if c.Env == nil {
		c.Env = map[string]string{}
	}
	m.data.Apps[hostID][c.Name] = &c
	return m.saveLocked()
}

// Delete removes app metadata.
func (m *MetaStore) Delete(hostID, name string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	hm := m.data.Apps[hostID]
	if hm == nil {
		return nil
	}
	if _, ok := hm[name]; !ok {
		return nil
	}
	delete(hm, name)
	if len(hm) == 0 {
		delete(m.data.Apps, hostID)
	}
	return m.saveLocked()
}

// Touch records the last action on metadata (best effort).
func (m *MetaStore) Touch(hostID, name, action string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	hm := m.data.Apps[hostID]
	if hm == nil {
		return
	}
	am := hm[name]
	if am == nil {
		return
	}
	am.LastAction = action
	am.LastActionAt = nowISO()
	_ = m.saveLocked()
}

func copyEnv(env map[string]string) map[string]string {
	out := make(map[string]string, len(env))
	for k, v := range env {
		out[k] = v
	}
	return out
}

func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "00000000"
	}
	return hex.EncodeToString(b)
}

func nowISO() string {
	return time.Now().UTC().Format(time.RFC3339)
}
