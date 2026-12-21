package monitor

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
)

// StoreFile is the file name inside DataDir.
const StoreFile = "monitor-center.json"

// NewStore returns an empty initialized store.
func NewStore() *Store {
	return &Store{
		Targets:  []Target{},
		Rules:    []Rule{},
		Channels: []Channel{},
		History:  []AlertRecord{},
		Latest:   map[string]*MetricsSnapshot{},
		Series:   map[string][]SeriesPoint{},
	}
}

func (s *Store) normalize() {
	if s.Targets == nil {
		s.Targets = []Target{}
	}
	if s.Rules == nil {
		s.Rules = []Rule{}
	}
	if s.Channels == nil {
		s.Channels = []Channel{}
	}
	if s.History == nil {
		s.History = []AlertRecord{}
	}
	if s.Latest == nil {
		s.Latest = map[string]*MetricsSnapshot{}
	}
	if s.Series == nil {
		s.Series = map[string][]SeriesPoint{}
	}
	for i := range s.History {
		if s.History[i].Notified == nil {
			s.History[i].Notified = []NotifyResult{}
		}
	}
}

// LoadStore reads the store from dir. A missing file yields an empty store.
func LoadStore(dir string) (*Store, error) {
	st := NewStore()
	if dir == "" {
		return st, nil
	}
	path := filepath.Join(dir, StoreFile)
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return st, nil
		}
		return nil, err
	}
	if len(data) == 0 {
		return st, nil
	}
	if err := json.Unmarshal(data, st); err != nil {
		return nil, err
	}
	st.normalize()
	if len(st.History) > MaxHistory {
		st.History = st.History[len(st.History)-MaxHistory:]
	}
	for host, pts := range st.Series {
		if len(pts) > MaxSeries {
			st.Series[host] = pts[len(pts)-MaxSeries:]
		}
	}
	return st, nil
}

// SaveStore atomically writes the store to dir with 0600 permissions.
func SaveStore(dir string, st *Store) error {
	if dir == "" || st == nil {
		return nil
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	return atomicWriteFile(filepath.Join(dir, StoreFile), data, 0o600)
}

func atomicWriteFile(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".monitor-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if err := tmp.Chmod(perm); err != nil {
		cleanup()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	_ = os.Chmod(path, perm)
	return nil
}

// Engine holds the in-memory store plus runtime state (fail counters, last
// notify timestamps, background collector bookkeeping).
type Engine struct {
	mu    sync.Mutex
	dir   string
	store *Store
	deps  Deps
	// runtime state (not persisted)
	failCounts   map[string]int   // ruleID|hostID -> consecutive failures
	lastAlertAt  map[string]int64 // ruleID -> last alert notification ts
	lastResolved map[string]int64 // ruleID -> last resolved ts
	lastNotify   map[string]int64 // ruleID|hostID -> last firing notify ts (for cooldown)
	lastCollect  map[string]int64 // hostId -> last background collection unix sec
	collecting   map[string]bool
	firing       map[string]bool // ruleID|hostID currently firing (for resolved notification)
	lastMetrics  map[string]*Metrics
	started      bool
	stopCh       chan struct{}
	saveDirty    bool
}

// NewEngine loads the store from dir.
func NewEngine(dir string, deps Deps) (*Engine, error) {
	st, err := LoadStore(dir)
	if err != nil {
		return nil, err
	}
	e := &Engine{
		dir: dir, store: st, deps: deps,
		failCounts: map[string]int{}, lastAlertAt: map[string]int64{}, lastResolved: map[string]int64{},
		lastNotify: map[string]int64{}, lastCollect: map[string]int64{}, collecting: map[string]bool{},
		firing: map[string]bool{}, lastMetrics: map[string]*Metrics{}, stopCh: make(chan struct{}),
	}
	// Seed firing state from history: rules currently firing (latest alert is
	// firing within a sane window) allow resolved notifications after restart.
	now := nowUnix()
	for _, h := range st.History {
		key := h.RuleID + "|" + h.HostID
		if h.Status == "resolved" {
			e.firing[key] = false
			e.lastResolved[h.RuleID] = h.TS
		} else if h.Status == "" || h.Status == "firing" {
			e.firing[key] = true
			e.lastAlertAt[h.RuleID] = h.TS
			e.lastNotify[key] = h.TS
			_ = now
		}
	}
	return e, nil
}

// save persists the store. Caller must hold e.mu.
func (e *Engine) saveLocked() {
	if e.dir == "" {
		return
	}
	_ = SaveStore(e.dir, e.store)
}

// Save persists the store (exported for tests).
func (e *Engine) Save() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.saveLocked()
}

// StoreSnapshot returns a deep-ish copy of persisted data for handlers.
func (e *Engine) snapshotLocked() Store {
	out := Store{
		Targets:  append([]Target(nil), e.store.Targets...),
		Rules:    append([]Rule(nil), e.store.Rules...),
		Channels: append([]Channel(nil), e.store.Channels...),
		History:  append([]AlertRecord(nil), e.store.History...),
		Latest:   map[string]*MetricsSnapshot{},
		Series:   map[string][]SeriesPoint{},
	}
	for k, v := range e.store.Latest {
		if v != nil {
			cp := *v
			out.Latest[k] = &cp
		}
	}
	for k, v := range e.store.Series {
		out.Series[k] = append([]SeriesPoint(nil), v...)
	}
	return out
}
