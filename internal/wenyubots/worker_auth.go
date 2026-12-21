package wenyubots

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"net/http"
	"strings"
	"sync"
	"time"
)

type workerCtxKey struct{}

// workerRateLimiter is a sliding-window in-memory limiter keyed by dispatch id.
type workerRateLimiter struct {
	mu     sync.Mutex
	limit  int
	window time.Duration
	hits   map[string][]time.Time
}

func newWorkerRateLimiter(limit int, window time.Duration) *workerRateLimiter {
	if limit <= 0 {
		limit = 60
	}
	if window <= 0 {
		window = time.Minute
	}
	return &workerRateLimiter{limit: limit, window: window, hits: map[string][]time.Time{}}
}

func (rl *workerRateLimiter) allow(key string, now time.Time) bool {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	cutoff := now.Add(-rl.window)
	list := rl.hits[key]
	kept := list[:0]
	for _, t := range list {
		if t.After(cutoff) {
			kept = append(kept, t)
		}
	}
	if len(kept) >= rl.limit {
		rl.hits[key] = kept
		return false
	}
	kept = append(kept, now)
	rl.hits[key] = kept
	return true
}

var workerLimiter = newWorkerRateLimiter(60, time.Minute)

// authWorker validates X-Wenyu-Worker-Token against active dispatches.
// On success it stashes the dispatch id in the request context.
// On failure it returns ("", false); callers decide the HTTP status via
// requireWorker. Rate limiting (60 req/min per dispatch) yields 429.
func (a *App) authWorker(r *http.Request) (dispatchID string, ok bool) {
	id, status := a.authWorkerStatus(r)
	if status == 0 && id != "" {
		*r = *r.WithContext(context.WithValue(r.Context(), workerCtxKey{}, id))
		return id, true
	}
	return "", false
}

// authWorkerStatus returns the dispatch id and 0 on success, or an HTTP status
// (401 invalid token, 429 rate limited) on failure.
func (a *App) authWorkerStatus(r *http.Request) (dispatchID string, status int) {
	token := strings.TrimSpace(r.Header.Get(WorkerTokenHeader))
	if token == "" || !strings.HasPrefix(token, WorkerTokenPrefix) || len(token) <= len(WorkerTokenPrefix) {
		return "", http.StatusUnauthorized
	}
	sum := sha256.Sum256([]byte(token))
	want := hex.EncodeToString(sum[:])
	rows, err := a.db.QueryContext(r.Context(),
		`SELECT id, COALESCE(token_hash,'') FROM wy_dispatches WHERE status IN ('starting','running') AND (COALESCE(token_expires_at,'')='' OR token_expires_at > ?)`,
		nowISO())
	if err != nil {
		return "", http.StatusUnauthorized
	}
	defer rows.Close()
	matched := ""
	for rows.Next() {
		var id, hash string
		if err := rows.Scan(&id, &hash); err != nil {
			continue
		}
		if len(hash) == len(want) && subtle.ConstantTimeCompare([]byte(hash), []byte(want)) == 1 {
			matched = id
		}
	}
	if err := rows.Err(); err != nil || matched == "" {
		return "", http.StatusUnauthorized
	}
	if !workerLimiter.allow(matched, time.Now()) {
		return "", http.StatusTooManyRequests
	}
	return matched, 0
}

// requireWorker authenticates the worker token and writes 401/429 on failure.
func (a *App) requireWorker(w http.ResponseWriter, r *http.Request) (string, bool) {
	id, status := a.authWorkerStatus(r)
	switch status {
	case 0:
		*r = *r.WithContext(context.WithValue(r.Context(), workerCtxKey{}, id))
		return id, true
	case http.StatusTooManyRequests:
		writeErr(w, http.StatusTooManyRequests, "请求过于频繁")
	default:
		writeErr(w, http.StatusUnauthorized, "worker 令牌无效")
	}
	return "", false
}

// workerDispatchID returns the dispatch id authenticated for this request.
func (a *App) workerDispatchID(r *http.Request) string {
	if v, ok := r.Context().Value(workerCtxKey{}).(string); ok {
		return v
	}
	return ""
}
