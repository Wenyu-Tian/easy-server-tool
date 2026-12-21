// Package auth implements single-user authentication for NEBULA Console:
// bcrypt admin password, persistent sessions, API tokens and login rate limiting.
package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"

	"github.com/nebula-console/nebula/internal/store"
)

const (
	// KeyPasswordHash is the meta key holding the bcrypt hash of the admin password.
	KeyPasswordHash = "auth.password_hash"
	// KeyFirstRun marks that the initial password was generated (and not yet changed).
	KeyFirstRun = "auth.first_run"
	// KeySessions is the meta key persisting the active session list (JSON).
	KeySessions = "auth.sessions"
	// KeyTokens is the meta key persisting API tokens (JSON).
	KeyTokens = "auth.tokens"
	// KeyPasswordChangedAt is the meta key holding when the admin password was last set (RFC3339).
	KeyPasswordChangedAt = "auth.password_changed_at"
	// KeyTotp is the kv key persisting TOTP state (encrypted secret + replay guard).
	KeyTotp = "auth.totp"
	// KeyTotpPending is the kv key persisting a pending TOTP setup secret (encrypted).
	KeyTotpPending = "auth.totp_pending"
	// KeyTempTokens is the kv key persisting temporary access tokens.
	KeyTempTokens = "auth.temp_tokens"
	// PasswordFileName is the file (inside DATA_DIR) receiving the generated initial password.
	PasswordFileName = "initial-admin-password.txt"
	// MinPasswordLen is the minimum password length accepted.
	MinPasswordLen = 8
	// DefaultUser is the default admin username.
	DefaultUser = "admin"
	// DefaultSessionTTL is the default session lifetime (7 days).
	DefaultSessionTTL = 168 * time.Hour
	// TokenPrefix is the prefix of all API tokens.
	TokenPrefix = "nb_"
)

var (
	// ErrCurrentPasswordIncorrect is returned when the supplied current password is wrong.
	ErrCurrentPasswordIncorrect = errors.New("当前密码错误")
	// ErrWeakPassword is returned when the new password does not meet the strength policy.
	ErrWeakPassword = errors.New("新密码长度至少 8 位")
	// ErrInvalidTokenName is returned for empty / overlong token names.
	ErrInvalidTokenName = errors.New("令牌名称不能为空且不超过 64 个字符")
	// ErrInvalidExpiry is returned when expiresInDays is out of range.
	ErrInvalidExpiry = errors.New("有效期必须在 0 到 3650 天之间")
)

// Options configures the auth manager.
type Options struct {
	User         string
	SessionTTL   time.Duration
	CookieSecure bool
	DataDir      string
	// BcryptCost overrides the bcrypt cost (0 = bcrypt.DefaultCost). Only for tests.
	BcryptCost int
}

// Manager owns password verification, sessions, tokens and rate limiting.
type Manager struct {
	db         *store.Store
	opts       Options
	bcryptCost int

	pwdMu sync.Mutex

	sessMu      sync.Mutex
	sessions    map[string]*Session // keyed by session ID
	idleTimeout time.Duration

	tokMu  sync.Mutex
	tokens map[string]*APIToken // keyed by token ID

	limiter *LoginLimiter

	polMu sync.Mutex
	policy PasswordPolicy

	totpMu sync.Mutex
	tempMu sync.Mutex
	temps  map[string]*TempToken
}

// New initializes the auth manager. On first startup (no stored password hash) it
// initializes the admin password from NEBULA_AUTH_PASSWORD or a generated random
// password (printed once to stdout and written to <DATA_DIR>/initial-admin-password.txt).
func New(db *store.Store, opts Options) (*Manager, error) {
	if strings.TrimSpace(opts.User) == "" {
		opts.User = DefaultUser
	}
	if opts.SessionTTL <= 0 {
		opts.SessionTTL = DefaultSessionTTL
	}
	cost := opts.BcryptCost
	if cost == 0 {
		cost = bcrypt.DefaultCost
	}
	m := &Manager{
		db:         db,
		opts:       opts,
		bcryptCost: cost,
		sessions:   map[string]*Session{},
		tokens:     map[string]*APIToken{},
		limiter:    NewLoginLimiter(),
		temps:      map[string]*TempToken{},
	}
	if err := m.ensurePassword(); err != nil {
		return nil, err
	}
	if err := m.loadSessions(); err != nil {
		return nil, err
	}
	if err := m.loadTokens(); err != nil {
		return nil, err
	}
	if err := m.loadTempTokens(); err != nil {
		return nil, err
	}
	if err := m.ensurePasswordChangedAt(); err != nil {
		return nil, err
	}
	return m, nil
}

// User returns the configured admin username.
func (m *Manager) User() string { return m.opts.User }

// SessionTTL returns the configured session lifetime.
func (m *Manager) SessionTTL() time.Duration { return m.opts.SessionTTL }

// SetSessionTTL overrides the session lifetime at runtime (session timeout setting).
func (m *Manager) SetSessionTTL(d time.Duration) {
	if d <= 0 {
		d = DefaultSessionTTL
	}
	m.sessMu.Lock()
	m.opts.SessionTTL = d
	m.sessMu.Unlock()
}

// Policy returns the active password policy.
func (m *Manager) Policy() PasswordPolicy {
	m.polMu.Lock()
	defer m.polMu.Unlock()
	return m.policy
}

// SetPolicy installs the runtime password policy (complexity / expiry / idle timeout).
func (m *Manager) SetPolicy(p PasswordPolicy) {
	m.polMu.Lock()
	m.policy = p
	m.polMu.Unlock()
	if p.IdleTimeout > 0 {
		m.sessMu.Lock()
		m.idleTimeout = p.IdleTimeout
		m.sessMu.Unlock()
	}
}

// CookieSecure reports whether cookies must always carry the Secure attribute.
func (m *Manager) CookieSecure() bool { return m.opts.CookieSecure }

// Limiter returns the login rate limiter.
func (m *Manager) Limiter() *LoginLimiter { return m.limiter }

// FirstRunHint reports whether the initial password has not been changed yet.
func (m *Manager) FirstRunHint() bool {
	v, _ := m.db.GetMeta(KeyFirstRun)
	return v == "1"
}

// PasswordFilePath returns the path of the generated initial password file.
func PasswordFilePath(dataDir string) string {
	return filepath.Join(dataDir, PasswordFileName)
}

func (m *Manager) ensurePassword() error {
	hash, err := m.db.GetMeta(KeyPasswordHash)
	if err != nil {
		return err
	}
	if hash != "" {
		return nil
	}
	envPwd := strings.TrimSpace(os.Getenv("NEBULA_AUTH_PASSWORD"))
	generated := false
	pwd := envPwd
	if pwd == "" {
		pwd = GeneratePassword(16)
		generated = true
	}
	if err := m.setPasswordHash(pwd); err != nil {
		return err
	}
	if !generated {
		// Password was supplied explicitly; do not write a hint file.
		return nil
	}
	if err := m.db.SetMeta(KeyFirstRun, "1"); err != nil {
		return err
	}
	if err := writePasswordFile(m.opts.DataDir, m.opts.User, pwd); err != nil {
		fmt.Printf("[nebula] 警告: 无法写入初始密码文件 %s: %v\n", PasswordFilePath(m.opts.DataDir), err)
	}
	PrintInitialPassword(m.opts.User, pwd, PasswordFilePath(m.opts.DataDir))
	return nil
}

// PrintInitialPassword prints the generated initial password block once.
func PrintInitialPassword(user, pwd, filePath string) {
	fmt.Printf("\n  ┌──────────────────────────────────────────────────────────────┐\n")
	fmt.Printf("  │  NEBULA Console 首次启动：已生成管理员初始密码               │\n")
	fmt.Printf("  │  用户名: %-51s │\n", user)
	fmt.Printf("  │  初始密码: %-49s │\n", pwd)
	fmt.Printf("  │  密码也已写入: %-43s │\n", filePath)
	fmt.Printf("  │  请登录后在「账户 → 修改密码」中修改密码（文件会自动删除）   │\n")
	fmt.Printf("  └──────────────────────────────────────────────────────────────┘\n\n")
}

func writePasswordFile(dataDir, user, pwd string) error {
	if dataDir == "" {
		return nil
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return err
	}
	p := PasswordFilePath(dataDir)
	content := fmt.Sprintf("# NEBULA Console 初始管理员密码（首次登录后请修改密码并删除本文件）\nusername: %s\npassword: %s\n", user, pwd)
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		return err
	}
	return os.Chmod(p, 0o600)
}

func removePasswordFile(dataDir string) {
	if dataDir == "" {
		return
	}
	_ = os.Remove(PasswordFilePath(dataDir))
}

// GeneratePassword returns a cryptographically random password of length n using an
// unambiguous alphabet.
func GeneratePassword(n int) string {
	const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*"
	if n <= 0 {
		n = 16
	}
	out := make([]byte, n)
	max := big.NewInt(int64(len(alphabet)))
	for i := 0; i < n; i++ {
		num, err := rand.Int(rand.Reader, max)
		if err != nil {
			// crypto/rand failure is practically impossible; fall back to fixed char.
			out[i] = alphabet[0]
			continue
		}
		out[i] = alphabet[num.Int64()]
	}
	return string(out)
}

func (m *Manager) setPasswordHash(pwd string) error {
	hash, err := bcrypt.GenerateFromPassword([]byte(pwd), m.bcryptCost)
	if err != nil {
		return err
	}
	if err := m.db.SetMeta(KeyPasswordHash, string(hash)); err != nil {
		return err
	}
	_ = m.db.SetMeta(KeyPasswordChangedAt, time.Now().UTC().Format(time.RFC3339))
	return nil
}

// PasswordChangedAt returns when the admin password was last changed (zero if unknown).
func (m *Manager) PasswordChangedAt() time.Time {
	v, _ := m.db.GetMeta(KeyPasswordChangedAt)
	if v == "" {
		return time.Time{}
	}
	t, err := time.Parse(time.RFC3339, v)
	if err != nil {
		return time.Time{}
	}
	return t
}

// ensurePasswordChangedAt records the initial password timestamp on first run.
func (m *Manager) ensurePasswordChangedAt() error {
	v, err := m.db.GetMeta(KeyPasswordChangedAt)
	if err != nil {
		return err
	}
	if strings.TrimSpace(v) != "" {
		return nil
	}
	return m.db.SetMeta(KeyPasswordChangedAt, time.Now().UTC().Format(time.RFC3339))
}

// PasswordExpired reports whether the admin password is past the policy expiry window.
func (m *Manager) PasswordExpired() bool {
	pol := m.Policy()
	if pol.ExpireDays <= 0 {
		return false
	}
	changed := m.PasswordChangedAt()
	if changed.IsZero() {
		return false
	}
	return time.Since(changed) > time.Duration(pol.ExpireDays)*24*time.Hour
}

// ValidatePassword checks password strength (length >= 8, <= 256).
func ValidatePassword(pwd string) error {
	n := len([]rune(pwd))
	if n < MinPasswordLen || n > 256 {
		return ErrWeakPassword
	}
	return nil
}

// ValidatePasswordWithPolicy validates pwd against the configured complexity policy.
func ValidatePasswordWithPolicy(pwd string, pol PasswordPolicy) error {
	if err := ValidatePassword(pwd); err != nil {
		return err
	}
	if !pol.ComplexityEnabled {
		return nil
	}
	minLen := pol.MinLength
	if minLen < MinPasswordLen {
		minLen = MinPasswordLen
	}
	if len([]rune(pwd)) < minLen {
		return fmt.Errorf("密码长度至少 %d 位", minLen)
	}
	classes := 0
	var upper, lower, digit, special bool
	for _, r := range pwd {
		switch {
		case r >= 'A' && r <= 'Z':
			upper = true
		case r >= 'a' && r <= 'z':
			lower = true
		case r >= '0' && r <= '9':
			digit = true
		case r >= 33 && r <= 126:
			special = true
		}
	}
	for _, ok := range []bool{upper, lower, digit, special} {
		if ok {
			classes++
		}
	}
	minClasses := pol.MinClasses
	if minClasses < 1 {
		minClasses = 1
	}
	if classes < minClasses {
		return fmt.Errorf("密码必须同时包含大写字母、小写字母、数字、特殊字符中的至少 %d 类", minClasses)
	}
	return nil
}

// VerifyPassword checks the username and password against the stored bcrypt hash.
func (m *Manager) VerifyPassword(user, pwd string) bool {
	hash, err := m.db.GetMeta(KeyPasswordHash)
	if err != nil || hash == "" {
		return false
	}
	pwOK := bcrypt.CompareHashAndPassword([]byte(hash), []byte(pwd)) == nil
	userOK := user == m.opts.User
	return pwOK && userOK
}

// ChangePassword verifies currentPassword and stores the hash of newPassword.
// On success the first-run hint file/flag is cleared.
func (m *Manager) ChangePassword(currentPassword, newPassword string) error {
	if err := ValidatePasswordWithPolicy(newPassword, m.Policy()); err != nil {
		return err
	}
	m.pwdMu.Lock()
	defer m.pwdMu.Unlock()
	if !m.VerifyPassword(m.opts.User, currentPassword) {
		return ErrCurrentPasswordIncorrect
	}
	if err := m.setPasswordHash(newPassword); err != nil {
		return err
	}
	_ = m.db.SetMeta(KeyFirstRun, "")
	removePasswordFile(m.opts.DataDir)
	return nil
}

// ResetPassword generates a new random admin password, stores its hash, invalidates
// all sessions and writes the new password to the initial password file.
func ResetPassword(db *store.Store, dataDir, user string) (string, error) {
	if strings.TrimSpace(user) == "" {
		user = DefaultUser
	}
	pwd := GeneratePassword(16)
	hash, err := bcrypt.GenerateFromPassword([]byte(pwd), bcrypt.DefaultCost)
	if err != nil {
		return "", err
	}
	if err := db.SetMeta(KeyPasswordHash, string(hash)); err != nil {
		return "", err
	}
	if err := db.SetMeta(KeyFirstRun, "1"); err != nil {
		return "", err
	}
	_ = db.SetKV(KeySessions, []*Session{})
	if err := writePasswordFile(dataDir, user, pwd); err != nil {
		return pwd, err
	}
	return pwd, nil
}

/* ---------------- shared helpers ---------------- */

func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		// Fall back to time-based pseudo randomness; never expected in practice.
		for i := range b {
			b[i] = byte(time.Now().UnixNano() >> uint(i))
		}
	}
	return hex.EncodeToString(b)
}

func hashToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func truncateRunes(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max])
}
