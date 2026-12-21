package wenyubots

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/crypto"
)

// minSecretLiteralLen avoids registering trivially short values (e.g. "a")
// that would corrupt every redacted text by literal replacement.
const minSecretLiteralLen = 4

// SecretBox keeps decrypted secret plaintexts in memory (never returned to
// callers) so untrusted text can be scrubbed of secret literals before it is
// stored, logged or shown. Values are lazily loaded from wy_secrets.
type SecretBox struct {
	app *App

	mu          sync.Mutex
	loaded      bool
	gen         uint64
	lastAttempt time.Time
	values      map[string]struct{}
	sorted      []string // literals sorted by length desc for replacement
}

// newSecretBox constructs an empty box; Rebuild loads ciphertexts lazily.
func newSecretBox(app *App) *SecretBox {
	return &SecretBox{app: app, values: map[string]struct{}{}}
}

// secretBox returns the App's box, creating it lazily when App.Start has not
// run yet (unit tests, early requests).
func (a *App) secretBox() *SecretBox {
	if a == nil {
		return nil
	}
	a.mu.Lock()
	b := a.secrets
	if b == nil {
		b = newSecretBox(a)
		a.secrets = b
	}
	a.mu.Unlock()
	return b
}

func w5SortLiterals(vals map[string]struct{}) []string {
	if len(vals) == 0 {
		return nil
	}
	out := make([]string, 0, len(vals))
	for v := range vals {
		out = append(out, v)
	}
	sort.Slice(out, func(i, j int) bool {
		li, lj := len([]rune(out[i])), len([]rune(out[j]))
		if li != lj {
			return li > lj
		}
		return out[i] < out[j]
	})
	return out
}

// Rebuild loads all ciphertexts from wy_secrets, decrypts them and caches the
// plaintext literals in memory for ReplaceLiterals. Decrypt failures are
// skipped silently. On DB failure the previous cache is kept.
func (b *SecretBox) Rebuild(ctx context.Context) {
	if b == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if b.app == nil || b.app.db == nil {
		// No database yet: keep whatever literals were registered in memory.
		b.mu.Lock()
		b.loaded = true
		b.lastAttempt = time.Now()
		b.sorted = w5SortLiterals(b.values)
		b.mu.Unlock()
		return
	}
	ok := true
	gen := uint64(0)
	vals := map[string]struct{}{}
	{
		db := b.app.db
		gen = db.Generation()
		rows, err := db.QueryContext(ctx, `SELECT ciphertext FROM wy_secrets WHERE ciphertext<>''`)
		if err != nil {
			ok = false
		} else {
			for rows.Next() {
				var ct string
				if err := rows.Scan(&ct); err != nil {
					continue
				}
				pt, derr := crypto.DecryptSecret(ct)
				if derr != nil || pt == "" {
					continue
				}
				if len([]rune(pt)) >= minSecretLiteralLen {
					vals[pt] = struct{}{}
				}
			}
			if rows.Err() != nil {
				ok = false
			}
			rows.Close()
		}
	}
	if !ok {
		b.mu.Lock()
		b.lastAttempt = time.Now()
		b.mu.Unlock()
		return
	}
	b.mu.Lock()
	b.values = vals
	b.sorted = w5SortLiterals(vals)
	b.loaded = true
	b.gen = gen
	b.lastAttempt = time.Now()
	b.mu.Unlock()
}

// ready reports whether the cache can be used without rebuilding.
func (b *SecretBox) ready() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.loaded {
		if b.app != nil && b.app.db != nil && b.app.db.Generation() != b.gen {
			return false
		}
		return true
	}
	// Avoid hammering the DB while inside a transaction or after a failure.
	return time.Since(b.lastAttempt) < time.Second
}

// ensureLoaded rebuilds the cache on first use (bounded wait so a call made
// from inside a transaction never blocks forever on the single connection).
func (b *SecretBox) ensureLoaded() {
	if b == nil || b.ready() {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 750*time.Millisecond)
	defer cancel()
	b.Rebuild(ctx)
}

// ReplaceLiterals replaces every registered secret plaintext in s with "***".
// Safe on a nil receiver.
func (b *SecretBox) ReplaceLiterals(s string) string {
	if b == nil || s == "" {
		return s
	}
	b.ensureLoaded()
	b.mu.Lock()
	literals := b.sorted
	b.mu.Unlock()
	out := s
	for _, lit := range literals {
		if strings.Contains(out, lit) {
			out = strings.ReplaceAll(out, lit, "***")
		}
	}
	return out
}

// Register adds a plaintext secret to the in-memory literal set.
func (b *SecretBox) Register(plain string) {
	if b == nil || plain == "" {
		return
	}
	if len([]rune(plain)) < minSecretLiteralLen {
		return
	}
	b.mu.Lock()
	if b.values == nil {
		b.values = map[string]struct{}{}
	}
	if _, ok := b.values[plain]; !ok {
		b.values[plain] = struct{}{}
		b.sorted = w5SortLiterals(b.values)
	}
	b.mu.Unlock()
}

// Values decrypts the named secrets visible to botID (bot-scoped secrets take
// precedence over global bot_id=” secrets) and updates last_used_at.
func (b *SecretBox) Values(ctx context.Context, botID string, names []string) (map[string]string, error) {
	out := map[string]string{}
	if b == nil || b.app == nil || b.app.db == nil {
		return out, errors.New("凭据存储未初始化")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if len(names) == 0 {
		return out, nil
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(names)), ",")
	args := make([]any, 0, len(names)+1)
	args = append(args, botID)
	for _, n := range names {
		args = append(args, n)
	}
	query := `SELECT id, name, ciphertext FROM wy_secrets WHERE (bot_id=? OR bot_id='') AND name IN (` + placeholders + `) ORDER BY CASE WHEN bot_id='' THEN 0 ELSE 1 END, updated_at ASC`
	rows, err := b.app.db.QueryContext(ctx, query, args...)
	if err != nil {
		return out, err
	}
	chosen := map[string]string{} // name -> secret id
	plaintexts := map[string]string{}
	for rows.Next() {
		var id, name, ct string
		if err := rows.Scan(&id, &name, &ct); err != nil {
			continue
		}
		pt, derr := crypto.DecryptSecret(ct)
		if derr != nil || pt == "" {
			continue
		}
		chosen[name] = id
		plaintexts[name] = pt
	}
	rerr := rows.Err()
	rows.Close()
	if rerr != nil {
		return out, rerr
	}
	if len(chosen) == 0 {
		return out, nil
	}
	ids := make([]any, 0, len(chosen))
	for name, pt := range plaintexts {
		out[name] = pt
		ids = append(ids, chosen[name])
		b.Register(pt)
	}
	idMarks := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
	if _, uerr := b.app.db.ExecContext(ctx, `UPDATE wy_secrets SET last_used_at=? WHERE id IN (`+idMarks+`)`, append([]any{nowISO()}, ids...)...); uerr != nil {
		return out, nil // best-effort bookkeeping
	}
	return out, nil
}

// w5SecretHint returns "…" + the last 4 runes of the secret.
func w5SecretHint(v string) string {
	r := []rune(v)
	if len(r) > 4 {
		r = r[len(r)-4:]
	}
	return "…" + string(r)
}

// w5SecretFingerprint returns the first 12 hex chars of sha256(value).
func w5SecretFingerprint(v string) string {
	sum := sha256.Sum256([]byte(v))
	return hex.EncodeToString(sum[:])[:12]
}
