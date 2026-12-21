package agentrt

import (
	"context"
	"path/filepath"
	"sync"
)

// runner is the default Runner implementation. It enforces a global
// concurrency cap (sem) and serializes dispatches sharing a working directory
// (locks).
type runner struct {
	globalMax int
	agentRoot string

	sem   chan struct{}
	mu    sync.Mutex
	locks map[string]*dirLock
}

// dirLock is a reference-counted per-directory mutex with a ctx-aware acquire.
type dirLock struct {
	ch   chan struct{}
	refs int
}

// acquireDir waits until the directory key is free or ctx is done. The
// returned release function is idempotent. ok is false when ctx was cancelled.
func (r *runner) acquireDir(ctx context.Context, dir string) (release func(), ok bool) {
	key := filepath.Clean(dir)
	if abs, err := filepath.Abs(key); err == nil {
		key = abs
	}

	r.mu.Lock()
	dl := r.locks[key]
	if dl == nil {
		dl = &dirLock{ch: make(chan struct{}, 1)}
		r.locks[key] = dl
	}
	dl.refs++
	r.mu.Unlock()

	select {
	case dl.ch <- struct{}{}:
	case <-ctx.Done():
		r.releaseRef(key, dl)
		return nil, false
	}

	var once sync.Once
	return func() {
		once.Do(func() {
			<-dl.ch
			r.releaseRef(key, dl)
		})
	}, true
}

func (r *runner) releaseRef(key string, dl *dirLock) {
	r.mu.Lock()
	dl.refs--
	if dl.refs == 0 && r.locks[key] == dl {
		delete(r.locks, key)
	}
	r.mu.Unlock()
}
