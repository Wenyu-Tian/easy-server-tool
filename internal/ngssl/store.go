package ngssl

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"
)

/* ------------------------------ metadata store ------------------------------ */

// CertMeta is persisted per site in <DataDir>/nginx-ssl.json. It never holds
// private keys or PEM contents — only public certificate metadata.
type CertMeta struct {
	HostID          string   `json:"hostId"`
	Name            string   `json:"name"`
	Scope           string   `json:"scope"`
	Domains         []string `json:"domains"`
	Issuer          string   `json:"issuer,omitempty"`
	Subject         string   `json:"subject,omitempty"`
	NotBefore       string   `json:"notBefore,omitempty"`
	NotAfter        string   `json:"notAfter,omitempty"`
	Type            string   `json:"type"` // letsencrypt | custom | self-signed | unknown
	AutoRenew       bool     `json:"autoRenew"`
	CertName        string   `json:"certName,omitempty"` // certbot --cert-name lineage
	LastIssueAt     string   `json:"lastIssueAt,omitempty"`
	LastCheckAt     string   `json:"lastCheckAt,omitempty"`
	LastRenewAt     string   `json:"lastRenewAt,omitempty"`
	LastRenewResult string   `json:"lastRenewResult,omitempty"`
	Status          string   `json:"status,omitempty"`
	Error           string   `json:"error,omitempty"`
	CertPath        string   `json:"certPath,omitempty"`
	KeyPath         string   `json:"keyPath,omitempty"`
	Fingerprint     string   `json:"fingerprint,omitempty"`
}

// StoreFile is the on-disk JSON document.
type StoreFile struct {
	Version int                             `json:"version"`
	Updated string                          `json:"updated,omitempty"`
	Sites   map[string]map[string]*CertMeta `json:"sites"` // hostId -> "scope:name" -> meta
}

// MetaStore persists CertMeta atomically with 0600 permissions.
type MetaStore struct {
	mu   sync.Mutex
	path string
}

// NewMetaStore returns a store rooted at dataDir. Empty dataDir disables
// persistence (in-memory only).
func NewMetaStore(dataDir string) *MetaStore {
	if dataDir == "" {
		return &MetaStore{}
	}
	return &MetaStore{path: filepath.Join(dataDir, "nginx-ssl.json")}
}

func metaKey(scope, name string) string { return scope + ":" + name }

func (s *MetaStore) load() (*StoreFile, error) {
	sf := &StoreFile{Version: 1, Sites: map[string]map[string]*CertMeta{}}
	if s == nil || s.path == "" {
		return sf, nil
	}
	data, err := os.ReadFile(s.path)
	if err != nil {
		if os.IsNotExist(err) {
			return sf, nil
		}
		return sf, err
	}
	if len(data) == 0 {
		return sf, nil
	}
	if err := json.Unmarshal(data, sf); err != nil {
		// Corrupt file: return empty but keep error so caller may log.
		return &StoreFile{Version: 1, Sites: map[string]map[string]*CertMeta{}}, err
	}
	if sf.Sites == nil {
		sf.Sites = map[string]map[string]*CertMeta{}
	}
	return sf, nil
}

func (s *MetaStore) save(sf *StoreFile) error {
	if s == nil || s.path == "" {
		return nil
	}
	if sf.Sites == nil {
		sf.Sites = map[string]map[string]*CertMeta{}
	}
	sf.Version = 1
	sf.Updated = time.Now().UTC().Format(time.RFC3339)
	data, err := json.MarshalIndent(sf, "", "  ")
	if err != nil {
		return err
	}
	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".nginx-ssl-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, s.path); err != nil {
		return err
	}
	cleanup = false
	_ = os.Chmod(s.path, 0o600)
	return nil
}

// Get returns the metadata for one site, or nil.
func (s *MetaStore) Get(hostID, scope, name string) (*CertMeta, error) {
	if s == nil {
		return nil, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sf, err := s.load()
	if err != nil {
		return nil, err
	}
	if m, ok := sf.Sites[hostID]; ok {
		if cm, ok2 := m[metaKey(scope, name)]; ok2 && cm != nil {
			cp := *cm
			return &cp, nil
		}
	}
	return nil, nil
}

// ListHost returns all metadata for a host keyed by "scope:name".
func (s *MetaStore) ListHost(hostID string) (map[string]*CertMeta, error) {
	if s == nil {
		return map[string]*CertMeta{}, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sf, err := s.load()
	if err != nil && sf == nil {
		return map[string]*CertMeta{}, err
	}
	out := map[string]*CertMeta{}
	for k, v := range sf.Sites[hostID] {
		if v != nil {
			cp := *v
			out[k] = &cp
		}
	}
	return out, err
}

// Put stores/replaces one site's metadata.
func (s *MetaStore) Put(m *CertMeta) error {
	if s == nil || m == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sf, _ := s.load()
	if sf == nil {
		sf = &StoreFile{Version: 1, Sites: map[string]map[string]*CertMeta{}}
	}
	if sf.Sites[m.HostID] == nil {
		sf.Sites[m.HostID] = map[string]*CertMeta{}
	}
	cp := *m
	if cp.Domains == nil {
		cp.Domains = []string{}
	}
	sf.Sites[m.HostID][metaKey(m.Scope, m.Name)] = &cp
	return s.save(sf)
}

// Update applies fn to existing metadata (creating an empty record if absent)
// and saves it.
func (s *MetaStore) Update(hostID, scope, name string, fn func(*CertMeta)) (*CertMeta, error) {
	if s == nil {
		return nil, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sf, _ := s.load()
	if sf == nil {
		sf = &StoreFile{Version: 1, Sites: map[string]map[string]*CertMeta{}}
	}
	if sf.Sites[hostID] == nil {
		sf.Sites[hostID] = map[string]*CertMeta{}
	}
	key := metaKey(scope, name)
	m := sf.Sites[hostID][key]
	if m == nil {
		m = &CertMeta{HostID: hostID, Name: name, Scope: scope, Domains: []string{}}
	}
	fn(m)
	cp := *m
	if cp.Domains == nil {
		cp.Domains = []string{}
	}
	sf.Sites[hostID][key] = &cp
	if err := s.save(sf); err != nil {
		return nil, err
	}
	res := cp
	return &res, nil
}

// Delete removes one site's metadata.
func (s *MetaStore) Delete(hostID, scope, name string) error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sf, err := s.load()
	if err != nil || sf == nil {
		return err
	}
	if m, ok := sf.Sites[hostID]; ok {
		delete(m, metaKey(scope, name))
		if len(m) == 0 {
			delete(sf.Sites, hostID)
		}
	}
	return s.save(sf)
}
