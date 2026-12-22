package nebulaedeploy

import (
	"sync"
	"time"
)

// opsState holds per-App runtime state for the v1 ops package (scheduler,
// webhook worker, alert throttling). It lives in a package-level sync.Map keyed
// by *App so app.go's App struct does not need new fields.
type opsState struct {
	instanceID string

	// webhook worker wake channel
	whWake chan struct{}
	whOnce sync.Once

	// alert throttling for monitor-originated events (key -> last emit time)
	alertMu   sync.Mutex
	lastAlert map[string]time.Time

	// maintenance scheduler status
	schedMu      sync.Mutex
	schedRunning bool
	schedStarted string
	tickCount    int64
	lastTickAt   string
	taskRunning  map[string]bool

	// ops settings cache
	settingsMu sync.Mutex
	settings   *OpsSettings

	// cached disk stat for fast usage requests (short TTL)
	diskMu      sync.Mutex
	diskAt      time.Time
	diskStat    diskStatResult
	diskHasStat bool
}

var opsStates sync.Map // *App -> *opsState

func (a *App) ops() *opsState {
	if a == nil {
		return &opsState{}
	}
	if v, ok := opsStates.Load(a); ok {
		return v.(*opsState)
	}
	st := &opsState{
		instanceID:  "nd-" + randomHex(12),
		whWake:      make(chan struct{}, 1),
		lastAlert:   map[string]time.Time{},
		taskRunning: map[string]bool{},
	}
	actual, _ := opsStates.LoadOrStore(a, st)
	return actual.(*opsState)
}

func (s *opsState) wakeWebhooks() {
	if s == nil || s.whWake == nil {
		return
	}
	select {
	case s.whWake <- struct{}{}:
	default:
	}
}

// shouldEmitAlert throttles an alert key to at most once per interval.
func (s *opsState) shouldEmitAlert(key string, interval time.Duration) bool {
	s.alertMu.Lock()
	defer s.alertMu.Unlock()
	if s.lastAlert == nil {
		s.lastAlert = map[string]time.Time{}
	}
	now := time.Now()
	if last, ok := s.lastAlert[key]; ok && now.Sub(last) < interval {
		return false
	}
	s.lastAlert[key] = now
	return true
}

// isTaskRunning reports whether a maintenance task is currently executing in-process.
func (s *opsState) isTaskRunning(name string) bool {
	s.schedMu.Lock()
	defer s.schedMu.Unlock()
	return s.taskRunning[name]
}
