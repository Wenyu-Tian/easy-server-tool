package servershield

import (
	"time"
)

// cached returns the cached value for key when it is still fresh, otherwise it
// runs fn and stores its result for ttl. Errors are not cached. A ttl <= 0
// disables caching for that call.
func (a *App) cached(key string, ttl time.Duration, fn func() (any, error)) (any, error) {
	if a == nil || ttl <= 0 {
		return fn()
	}
	now := time.Now()
	a.cacheMu.Lock()
	if e, ok := a.cache[key]; ok && now.Before(e.expires) {
		a.cacheMu.Unlock()
		return e.val, nil
	}
	a.cacheMu.Unlock()

	val, err := fn()
	if err != nil {
		return nil, err
	}
	a.cacheMu.Lock()
	if a.cache == nil {
		a.cache = map[string]cacheEntry{}
	}
	a.cache[key] = cacheEntry{val: val, expires: time.Now().Add(ttl)}
	a.cacheMu.Unlock()
	return val, nil
}

// clearCache drops all cached values (called on Refresh and after writes).
func (a *App) clearCache() {
	if a == nil {
		return
	}
	a.cacheMu.Lock()
	a.cache = map[string]cacheEntry{}
	a.cacheMu.Unlock()
}

// invalidateCache drops cached values whose key equals prefix or starts with
// prefix+":" or prefix+"/".
func (a *App) invalidateCache(prefix string) {
	if a == nil || prefix == "" {
		return
	}
	a.cacheMu.Lock()
	defer a.cacheMu.Unlock()
	for k := range a.cache {
		if k == prefix || (len(k) > len(prefix) && (k[:len(prefix)+1] == prefix+":" || k[:len(prefix)+1] == prefix+"/")) {
			delete(a.cache, k)
		}
	}
}
