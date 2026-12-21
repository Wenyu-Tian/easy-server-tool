package auth

import (
	"math"
	"sync"
	"time"
)

const (
	// LoginMaxFailures is the number of failed logins from one IP before lockout.
	LoginMaxFailures = 5
	// LoginLockout is how long an IP stays locked after too many failures.
	LoginLockout = 60 * time.Second
	// LoginFailureWindow is the sliding window in which failures are counted.
	LoginFailureWindow = 10 * time.Minute
)

// LoginLimiter is an in-memory per-IP sliding-window login failure limiter.
type LoginLimiter struct {
	mu       sync.Mutex
	maxFails int
	lockout  time.Duration
	window   time.Duration
	failures map[string][]time.Time
	now      func() time.Time
}

// NewLoginLimiter returns a limiter with the default policy: 5 failures → 60s lockout.
func NewLoginLimiter() *LoginLimiter {
	return &LoginLimiter{
		maxFails: LoginMaxFailures,
		lockout:  LoginLockout,
		window:   LoginFailureWindow,
		failures: map[string][]time.Time{},
		now:      time.Now,
	}
}

func (l *LoginLimiter) pruneLocked(ip string, now time.Time) {
	list := l.failures[ip]
	if len(list) == 0 {
		return
	}
	cut := now.Add(-l.window)
	kept := list[:0]
	for _, ts := range list {
		if ts.After(cut) {
			kept = append(kept, ts)
		}
	}
	if len(kept) == 0 {
		delete(l.failures, ip)
		return
	}
	l.failures[ip] = kept
}

// Check reports whether ip may attempt a login. When blocked, retryAfterSec is the
// number of seconds remaining until the lockout expires (at least 1).
func (l *LoginLimiter) Check(ip string) (allowed bool, retryAfterSec int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	l.pruneLocked(ip, now)
	list := l.failures[ip]
	if len(list) < l.maxFails {
		return true, 0
	}
	last := list[len(list)-1]
	elapsed := now.Sub(last)
	if elapsed < l.lockout {
		rem := l.lockout - elapsed
		sec := int(math.Ceil(rem.Seconds()))
		if sec < 1 {
			sec = 1
		}
		return false, sec
	}
	// Lockout has elapsed: clear the failure history and allow a fresh window.
	delete(l.failures, ip)
	return true, 0
}

// RecordFailure records one failed login attempt for ip.
func (l *LoginLimiter) RecordFailure(ip string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	l.pruneLocked(ip, now)
	l.failures[ip] = append(l.failures[ip], now)
	if len(l.failures[ip]) > l.maxFails*4 {
		l.failures[ip] = l.failures[ip][len(l.failures[ip])-l.maxFails*4:]
	}
}

// Reset clears the failure history for ip (called after a successful login).
func (l *LoginLimiter) Reset(ip string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.failures, ip)
}
