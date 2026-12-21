package auth

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"

	"github.com/nebula-console/nebula/internal/store"
)

func openTestStore(t *testing.T) (*store.Store, string) {
	t.Helper()
	dir := t.TempDir()
	db, err := store.Open(dir)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db, dir
}

func fastOpts(dir string) Options {
	return Options{User: "admin", SessionTTL: time.Hour, DataDir: dir, BcryptCost: bcrypt.MinCost}
}

func TestPasswordInitFromEnv(t *testing.T) {
	db, dir := openTestStore(t)
	t.Setenv("NEBULA_AUTH_PASSWORD", "EnvPass#2026")
	m, err := New(db, fastOpts(dir))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if !m.VerifyPassword("admin", "EnvPass#2026") {
		t.Fatal("env password should verify")
	}
	if m.VerifyPassword("admin", "wrong") {
		t.Fatal("wrong password should not verify")
	}
	if m.VerifyPassword("root", "EnvPass#2026") {
		t.Fatal("wrong username should not verify")
	}
	hash, _ := db.GetMeta(KeyPasswordHash)
	if !strings.HasPrefix(hash, "$2") {
		t.Fatalf("stored hash is not bcrypt: %q", hash)
	}
	if _, err := os.Stat(PasswordFilePath(dir)); !os.IsNotExist(err) {
		t.Fatal("password file should not be written when env password is provided")
	}
	if m.FirstRunHint() {
		t.Fatal("firstRunHint should be false when env password is provided")
	}
}

func TestPasswordGeneratedOnFirstRun(t *testing.T) {
	db, dir := openTestStore(t)
	t.Setenv("NEBULA_AUTH_PASSWORD", "")
	m, err := New(db, fastOpts(dir))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	p := PasswordFilePath(dir)
	st, err := os.Stat(p)
	if err != nil {
		t.Fatalf("password file missing: %v", err)
	}
	if perm := st.Mode().Perm(); perm != 0o600 {
		t.Fatalf("password file mode = %o, want 600", perm)
	}
	data, _ := os.ReadFile(p)
	var pwd string
	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, "password: ") {
			pwd = strings.TrimPrefix(line, "password: ")
		}
	}
	if len(pwd) != 16 {
		t.Fatalf("generated password length = %d, want 16", len(pwd))
	}
	if !m.VerifyPassword("admin", pwd) {
		t.Fatal("generated password should verify")
	}
	if !m.FirstRunHint() {
		t.Fatal("firstRunHint should be true after generated password")
	}
	// Restarting with same DB must keep the same hash (no regeneration).
	m2, err := New(db, fastOpts(dir))
	if err != nil {
		t.Fatalf("New(2): %v", err)
	}
	if !m2.VerifyPassword("admin", pwd) {
		t.Fatal("password should persist across restart")
	}
}

func TestPasswordStrengthAndChange(t *testing.T) {
	db, dir := openTestStore(t)
	t.Setenv("NEBULA_AUTH_PASSWORD", "InitPass#2026")
	m, err := New(db, fastOpts(dir))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := ValidatePassword("short"); err == nil {
		t.Fatal("short password should be rejected")
	}
	if err := m.ChangePassword("InitPass#2026", "1234567"); err == nil {
		t.Fatal("weak new password should be rejected")
	}
	if err := m.ChangePassword("wrong", "NewPass#2026"); err != ErrCurrentPasswordIncorrect {
		t.Fatalf("wrong current password err = %v", err)
	}
	if err := m.ChangePassword("InitPass#2026", "NewPass#2026"); err != nil {
		t.Fatalf("ChangePassword: %v", err)
	}
	if m.VerifyPassword("admin", "InitPass#2026") {
		t.Fatal("old password should no longer verify")
	}
	if !m.VerifyPassword("admin", "NewPass#2026") {
		t.Fatal("new password should verify")
	}
}

func TestChangePasswordClearsFirstRunFile(t *testing.T) {
	db, dir := openTestStore(t)
	t.Setenv("NEBULA_AUTH_PASSWORD", "")
	m, err := New(db, fastOpts(dir))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if _, err := os.Stat(PasswordFilePath(dir)); err != nil {
		t.Fatalf("expected initial password file: %v", err)
	}
	if err := m.ChangePassword("", "NewPass#2026"); err != ErrCurrentPasswordIncorrect {
		// current password is wrong; verify hint file still exists
		if _, err := os.Stat(PasswordFilePath(dir)); err != nil {
			t.Fatalf("file should remain after failed change: %v", err)
		}
	}
	// Extract generated password from the file to perform a valid change.
	data, _ := os.ReadFile(PasswordFilePath(dir))
	cur := ""
	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, "password: ") {
			cur = strings.TrimPrefix(line, "password: ")
		}
	}
	if err := m.ChangePassword(cur, "NewPass#2026"); err != nil {
		t.Fatalf("ChangePassword: %v", err)
	}
	if _, err := os.Stat(PasswordFilePath(dir)); !os.IsNotExist(err) {
		t.Fatal("initial password file should be removed after password change")
	}
	if m.FirstRunHint() {
		t.Fatal("firstRunHint should clear after password change")
	}
}

func TestResetPassword(t *testing.T) {
	db, dir := openTestStore(t)
	t.Setenv("NEBULA_AUTH_PASSWORD", "InitPass#2026")
	m, err := New(db, fastOpts(dir))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if _, _, err := m.CreateSession("127.0.0.1", "ua"); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	pwd, err := ResetPassword(db, dir, "admin")
	if err != nil {
		t.Fatalf("ResetPassword: %v", err)
	}
	if len(pwd) != 16 {
		t.Fatalf("reset password length = %d", len(pwd))
	}
	hash, _ := db.GetMeta(KeyPasswordHash)
	if bcrypt.CompareHashAndPassword([]byte(hash), []byte(pwd)) != nil {
		t.Fatal("reset password hash mismatch")
	}
	// Reload manager: sessions were cleared by reset.
	m2, err := New(db, fastOpts(dir))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if m2.CountSessions() != 0 {
		t.Fatalf("sessions after reset = %d, want 0", m2.CountSessions())
	}
	if !m2.VerifyPassword("admin", pwd) {
		t.Fatal("reset password should verify after reload")
	}
}

func TestSessionLifecycle(t *testing.T) {
	db, dir := openTestStore(t)
	t.Setenv("NEBULA_AUTH_PASSWORD", "InitPass#2026")
	m, err := New(db, fastOpts(dir))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	s1, raw1, err := m.CreateSession("10.0.0.1", "UA-1")
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if len(raw1) != 64 {
		t.Fatalf("raw token length = %d, want 64 hex chars", len(raw1))
	}
	if s1.TokenHash == raw1 {
		t.Fatal("plaintext token must not be stored")
	}
	_, raw2, err := m.CreateSession("10.0.0.2", "UA-2")
	if err != nil {
		t.Fatalf("CreateSession(2): %v", err)
	}
	if sess, ok := m.AuthenticateSession(raw1); !ok || sess.ID != s1.ID {
		t.Fatal("raw1 should authenticate")
	}
	if _, ok := m.AuthenticateSession("bogus"); ok {
		t.Fatal("bogus token should not authenticate")
	}
	list := m.ListSessions(s1.ID)
	if len(list) != 2 {
		t.Fatalf("sessions = %d, want 2", len(list))
	}
	curCount := 0
	for _, sv := range list {
		if sv.Current {
			curCount++
		}
	}
	if curCount != 1 {
		t.Fatalf("current sessions = %d, want 1", curCount)
	}
	if !m.DeleteSessionByToken(raw1) {
		t.Fatal("DeleteSessionByToken should succeed")
	}
	if _, ok := m.AuthenticateSession(raw1); ok {
		t.Fatal("revoked session should not authenticate")
	}
	if _, ok := m.AuthenticateSession(raw2); !ok {
		t.Fatal("other session should remain valid")
	}
	// Persistence across reload.
	m2, err := New(db, fastOpts(dir))
	if err != nil {
		t.Fatalf("New(reload): %v", err)
	}
	if _, ok := m2.AuthenticateSession(raw2); !ok {
		t.Fatal("session should persist across restart")
	}
	if m2.DeleteAllSessions() != 1 {
		t.Fatalf("DeleteAllSessions count mismatch")
	}
	if _, ok := m2.AuthenticateSession(raw2); ok {
		t.Fatal("session should be invalid after DeleteAllSessions")
	}
}

func TestSessionExpiry(t *testing.T) {
	db, dir := openTestStore(t)
	t.Setenv("NEBULA_AUTH_PASSWORD", "InitPass#2026")
	opts := fastOpts(dir)
	opts.SessionTTL = 20 * time.Millisecond
	m, err := New(db, opts)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	_, raw, err := m.CreateSession("127.0.0.1", "ua")
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if _, ok := m.AuthenticateSession(raw); !ok {
		t.Fatal("fresh session should authenticate")
	}
	time.Sleep(40 * time.Millisecond)
	if _, ok := m.AuthenticateSession(raw); ok {
		t.Fatal("expired session should not authenticate")
	}
	if m.CountSessions() != 0 {
		t.Fatal("expired session should be pruned")
	}
}

func TestTokens(t *testing.T) {
	db, dir := openTestStore(t)
	t.Setenv("NEBULA_AUTH_PASSWORD", "InitPass#2026")
	m, err := New(db, fastOpts(dir))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if _, _, err := m.CreateToken("", 0); err != ErrInvalidTokenName {
		t.Fatalf("empty name err = %v", err)
	}
	if _, _, err := m.CreateToken("ci", -1); err != ErrInvalidExpiry {
		t.Fatalf("negative expiry err = %v", err)
	}
	raw, view, err := m.CreateToken("ci-token", 30)
	if err != nil {
		t.Fatalf("CreateToken: %v", err)
	}
	if !strings.HasPrefix(raw, "nb_") || len(raw) != len("nb_")+64 {
		t.Fatalf("token format unexpected: len=%d", len(raw))
	}
	if view.Prefix == raw || !strings.HasPrefix(raw, view.Prefix) {
		t.Fatalf("prefix %q does not match token", view.Prefix)
	}
	rawJSON, _ := m.MarshalTokensForTest()
	if strings.Contains(string(rawJSON), raw) {
		t.Fatal("plaintext token leaked into persisted storage")
	}
	got, ok := m.AuthenticateToken(raw)
	if !ok || got.ID != view.ID {
		t.Fatal("token should authenticate")
	}
	if got.LastUsedAt == nil {
		t.Fatal("lastUsedAt should be set after authentication")
	}
	for _, tv := range m.ListTokens() {
		if strings.Contains(tv.Prefix, raw[len(raw)-8:]) {
			t.Fatal("list should not expose full token")
		}
	}
	if _, ok := m.AuthenticateToken("nb_deadbeef"); ok {
		t.Fatal("unknown token should fail")
	}
	if _, ok := m.AuthenticateToken("not-a-token"); ok {
		t.Fatal("malformed token should fail")
	}
	// Persist across restart.
	m2, err := New(db, fastOpts(dir))
	if err != nil {
		t.Fatalf("New(reload): %v", err)
	}
	if _, ok := m2.AuthenticateToken(raw); !ok {
		t.Fatal("token should persist across restart")
	}
	if !m2.RevokeToken(view.ID) {
		t.Fatal("RevokeToken should succeed")
	}
	if _, ok := m2.AuthenticateToken(raw); ok {
		t.Fatal("revoked token should fail")
	}
	if m2.RevokeToken(view.ID) {
		t.Fatal("revoking again should return false")
	}
}

func TestTokenExpiry(t *testing.T) {
	db, dir := openTestStore(t)
	t.Setenv("NEBULA_AUTH_PASSWORD", "InitPass#2026")
	m, err := New(db, fastOpts(dir))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	raw, view, err := m.CreateToken("short", 1)
	if err != nil {
		t.Fatalf("CreateToken: %v", err)
	}
	if view.ExpiresAt == "" {
		t.Fatal("expected expiresAt")
	}
	// Force expiry in the past.
	m.tokMu.Lock()
	past := time.Now().Add(-time.Hour)
	m.tokens[view.ID].ExpiresAt = &past
	m.tokMu.Unlock()
	if _, ok := m.AuthenticateToken(raw); ok {
		t.Fatal("expired token should fail")
	}
	if list := m.ListTokens(); len(list) != 1 || !list[0].Expired {
		t.Fatal("expired token should be reported as expired")
	}
}

func TestLoginLimiter(t *testing.T) {
	l := NewLoginLimiter()
	now := time.Now()
	l.now = func() time.Time { return now }
	ip := "203.0.113.5"
	for i := 0; i < LoginMaxFailures; i++ {
		if ok, _ := l.Check(ip); !ok {
			t.Fatalf("attempt %d should be allowed", i+1)
		}
		l.RecordFailure(ip)
	}
	ok, retry := l.Check(ip)
	if ok {
		t.Fatal("6th attempt should be blocked")
	}
	if retry < 1 || retry > 60 {
		t.Fatalf("retryAfter = %d, want 1..60", retry)
	}
	// Other IP unaffected.
	if ok, _ := l.Check("203.0.113.6"); !ok {
		t.Fatal("other IP should be allowed")
	}
	now = now.Add(61 * time.Second)
	if ok, _ := l.Check(ip); !ok {
		t.Fatal("after lockout the IP should be allowed again")
	}
	// Success resets failures.
	for i := 0; i < 4; i++ {
		l.RecordFailure(ip)
	}
	l.Reset(ip)
	for i := 0; i < LoginMaxFailures; i++ {
		if ok, _ := l.Check(ip); !ok {
			t.Fatalf("attempt %d after reset should be allowed", i+1)
		}
		l.RecordFailure(ip)
	}
	if ok, _ := l.Check(ip); ok {
		t.Fatal("should be locked after 5 fresh failures")
	}
}

func TestPasswordFileContent(t *testing.T) {
	db, dir := openTestStore(t)
	t.Setenv("NEBULA_AUTH_PASSWORD", "")
	if _, err := New(db, fastOpts(dir)); err != nil {
		t.Fatalf("New: %v", err)
	}
	data, err := os.ReadFile(filepath.Join(dir, PasswordFileName))
	if err != nil {
		t.Fatalf("read password file: %v", err)
	}
	if !strings.Contains(string(data), "username: admin") {
		t.Fatalf("password file content unexpected: %s", data)
	}
}
