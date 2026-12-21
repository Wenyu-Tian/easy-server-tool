package cronmgr

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// RunNowRecord is the locally stored result of the most recent manual run.
type RunNowRecord struct {
	TS         string `json:"ts"`
	Success    bool   `json:"success"`
	ExitCode   int    `json:"exitCode"`
	DurationMs int64  `json:"durationMs,omitempty"`
}

// TaskMeta is per-task local metadata stored in <DataDir>/cron-manager.json.
type TaskMeta struct {
	Name        string        `json:"name"`
	DisplayName string        `json:"displayName,omitempty"`
	Description string        `json:"description,omitempty"`
	Cron        string        `json:"cron,omitempty"`
	OnCalendar  string        `json:"onCalendar,omitempty"`
	Normalized  string        `json:"normalized,omitempty"`
	Command     string        `json:"command,omitempty"`
	User        string        `json:"user,omitempty"`
	TimeoutSec  int           `json:"timeoutSec,omitempty"`
	CreatedAt   string        `json:"createdAt,omitempty"`
	UpdatedAt   string        `json:"updatedAt,omitempty"`
	LastRunNow  *RunNowRecord `json:"lastRunNow,omitempty"`
}

type metaDoc struct {
	Hosts map[string]map[string]*TaskMeta `json:"hosts"`
}

// MetaStore persists task metadata in a JSON file (0600, atomic rename).
type MetaStore struct {
	mu   sync.Mutex
	path string
	mem  *metaDoc
}

// NewMetaStore returns a store rooted at dataDir/cron-manager.json. When
// dataDir is empty an in-memory store is used (useful for unit tests).
func NewMetaStore(dataDir string) *MetaStore {
	path := ""
	if dataDir != "" {
		path = filepath.Join(dataDir, "cron-manager.json")
	}
	return &MetaStore{path: path}
}

func (s *MetaStore) loadLocked() *metaDoc {
	if s.path == "" {
		if s.mem == nil {
			s.mem = &metaDoc{Hosts: map[string]map[string]*TaskMeta{}}
		}
		return s.mem
	}
	doc := &metaDoc{Hosts: map[string]map[string]*TaskMeta{}}
	data, err := os.ReadFile(s.path)
	if err != nil || len(data) == 0 {
		return doc
	}
	var parsed metaDoc
	if err := json.Unmarshal(data, &parsed); err != nil || parsed.Hosts == nil {
		return doc
	}
	return &parsed
}

func (s *MetaStore) saveLocked(doc *metaDoc) error {
	if s.path == "" {
		s.mem = doc
		return nil
	}
	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".cron-manager-*.tmp")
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
	return nil
}

func (s *MetaStore) cloneHost(doc *metaDoc, hostID string) map[string]*TaskMeta {
	out := map[string]*TaskMeta{}
	for name, m := range doc.Hosts[hostID] {
		if m == nil {
			continue
		}
		c := *m
		if m.LastRunNow != nil {
			r := *m.LastRunNow
			c.LastRunNow = &r
		}
		out[name] = &c
	}
	return out
}

// ListHost returns all metadata entries for a host (copy).
func (s *MetaStore) ListHost(hostID string) map[string]*TaskMeta {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cloneHost(s.loadLocked(), hostID)
}

// Get returns one entry for a host.
func (s *MetaStore) Get(hostID, name string) (*TaskMeta, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	doc := s.loadLocked()
	if m, ok := doc.Hosts[hostID][name]; ok && m != nil {
		c := *m
		if m.LastRunNow != nil {
			r := *m.LastRunNow
			c.LastRunNow = &r
		}
		return &c, true
	}
	return nil, false
}

// Put creates or replaces one entry.
func (s *MetaStore) Put(hostID, name string, m *TaskMeta) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	doc := s.loadLocked()
	if doc.Hosts[hostID] == nil {
		doc.Hosts[hostID] = map[string]*TaskMeta{}
	}
	c := *m
	c.Name = name
	now := time.Now().UTC().Format(time.RFC3339)
	if c.CreatedAt == "" {
		if old, ok := doc.Hosts[hostID][name]; ok && old != nil && old.CreatedAt != "" {
			c.CreatedAt = old.CreatedAt
		} else {
			c.CreatedAt = now
		}
	}
	if old, ok := doc.Hosts[hostID][name]; ok && old != nil && c.LastRunNow == nil {
		c.LastRunNow = old.LastRunNow
	}
	c.UpdatedAt = now
	doc.Hosts[hostID][name] = &c
	return s.saveLocked(doc)
}

// Delete removes one entry.
func (s *MetaStore) Delete(hostID, name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	doc := s.loadLocked()
	if doc.Hosts[hostID] != nil {
		delete(doc.Hosts[hostID], name)
		if len(doc.Hosts[hostID]) == 0 {
			delete(doc.Hosts, hostID)
		}
	}
	return s.saveLocked(doc)
}

// RecordRunNow stores the outcome of a manual run for a task.
func (s *MetaStore) RecordRunNow(hostID, name string, rec RunNowRecord) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	doc := s.loadLocked()
	if doc.Hosts[hostID] == nil {
		doc.Hosts[hostID] = map[string]*TaskMeta{}
	}
	m := doc.Hosts[hostID][name]
	if m == nil {
		m = &TaskMeta{Name: name, CreatedAt: rec.TS}
		doc.Hosts[hostID][name] = m
	}
	r := rec
	m.LastRunNow = &r
	m.UpdatedAt = rec.TS
	return s.saveLocked(doc)
}
