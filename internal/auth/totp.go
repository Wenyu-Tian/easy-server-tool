package auth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base32"
	"encoding/binary"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/crypto"
)

const (
	// TotpPeriod is the TOTP time step in seconds (RFC 6238 default).
	TotpPeriod = 30
	// TotpDigits is the number of digits in a TOTP code.
	TotpDigits = 6
	// TotpIssuer is shown in authenticator apps.
	TotpIssuer = "NEBULA Console"
)

// TotpState is the persisted TOTP configuration (secret stored encrypted).
type TotpState struct {
	Enabled      bool   `json:"enabled"`
	Secret       string `json:"secret"`
	LastUsedStep int64  `json:"lastUsedStep"`
	EnabledAt    string `json:"enabledAt,omitempty"`
}

var (
	// ErrTotpNotSetup is returned when enabling TOTP without a pending setup.
	ErrTotpNotSetup = errors.New("尚未开始动态口令配置，请先获取密钥")
	// ErrTotpInvalidCode is returned when the provided code does not verify.
	ErrTotpInvalidCode = errors.New("动态口令验证码错误或已过期")
	// ErrTotpReplay is returned when a code from an already-used step is replayed.
	ErrTotpReplay = errors.New("动态口令验证码已被使用，请等待下一个验证码")
)

// GenerateTotpSecret returns a new random base32 TOTP secret (20 random bytes).
func GenerateTotpSecret() string {
	b := make([]byte, 20)
	_, _ = rand.Read(b)
	return base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(b)
}

func decodeTotpSecret(secret string) ([]byte, error) {
	s := strings.ToUpper(strings.TrimSpace(secret))
	s = strings.TrimRight(s, "=")
	s = strings.ReplaceAll(s, " ", "")
	if s == "" {
		return nil, errors.New("动态口令密钥为空")
	}
	return base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(s)
}

// TotpCodeAt computes the 6-digit TOTP code for secret at the given time step
// (RFC 6238, HMAC-SHA1, 30-second step).
func TotpCodeAt(secret string, step int64) (string, error) {
	key, err := decodeTotpSecret(secret)
	if err != nil {
		return "", err
	}
	var counter [8]byte
	binary.BigEndian.PutUint64(counter[:], uint64(step))
	mac := hmac.New(sha1.New, key)
	mac.Write(counter[:])
	sum := mac.Sum(nil)
	offset := sum[len(sum)-1] & 0x0f
	code := (binary.BigEndian.Uint32(sum[offset:offset+4]) & 0x7fffffff) % 1000000
	return fmt.Sprintf("%06d", code), nil
}

// TotpCode computes the code for the current time.
func TotpCode(secret string) (string, error) {
	return TotpCodeAt(secret, time.Now().Unix()/TotpPeriod)
}

func normalizeTotpCode(code string) string {
	return strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, strings.TrimSpace(code))
}

func verifyTotpCode(secret, code string, now time.Time) (int64, bool) {
	code = normalizeTotpCode(code)
	if len(code) != TotpDigits {
		return 0, false
	}
	step := now.Unix() / TotpPeriod
	for _, delta := range []int64{0, -1, 1} {
		want, err := TotpCodeAt(secret, step+delta)
		if err == nil && subtleEqual(want, code) {
			return step + delta, true
		}
	}
	return 0, false
}

func subtleEqual(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	var diff byte
	for i := 0; i < len(a); i++ {
		diff |= a[i] ^ b[i]
	}
	return diff == 0
}

// TotpURI builds an otpauth:// provisioning URI for authenticator apps.
func TotpURI(user, secret string) string {
	if strings.TrimSpace(user) == "" {
		user = DefaultUser
	}
	label := TotpIssuer + ":" + user
	// Minimal percent-encoding for the label/issuer.
	enc := func(v string) string {
		r := strings.NewReplacer(" ", "%20", ":", "%3A", "/", "%2F", "@", "%40", "+", "%2B")
		return r.Replace(v)
	}
	return fmt.Sprintf("otpauth://totp/%s?secret=%s&issuer=%s&algorithm=SHA1&digits=%d&period=%d",
		enc(label), secret, enc(TotpIssuer), TotpDigits, TotpPeriod)
}

func (m *Manager) loadTotpState() TotpState {
	var st TotpState
	_ = m.db.GetKV(KeyTotp, &st)
	return st
}

func (m *Manager) saveTotpState(st TotpState) error {
	return m.db.SetKV(KeyTotp, st)
}

// TotpEnabled reports whether TOTP is enabled for the admin account.
func (m *Manager) TotpEnabled() bool {
	m.totpMu.Lock()
	defer m.totpMu.Unlock()
	st := m.loadTotpState()
	if !st.Enabled || st.Secret == "" {
		return false
	}
	if _, err := crypto.DecryptSecret(st.Secret); err != nil {
		return false
	}
	return true
}

// TotpSetup generates a new pending secret and returns (secret, otpauth URI).
func (m *Manager) TotpSetup() (string, string, error) {
	m.totpMu.Lock()
	defer m.totpMu.Unlock()
	secret := GenerateTotpSecret()
	enc, err := crypto.EncryptSecret(secret)
	if err != nil {
		return "", "", errors.New("加密动态口令密钥失败")
	}
	if err := m.db.SetKV(KeyTotpPending, map[string]any{"secret": enc, "createdAt": time.Now().UTC().Format(time.RFC3339)}); err != nil {
		return "", "", errors.New("保存动态口令密钥失败")
	}
	return secret, TotpURI(m.opts.User, secret), nil
}

// TotpPendingSecret returns the plaintext pending setup secret (tests / status).
func (m *Manager) TotpPendingSecret() (string, bool) {
	m.totpMu.Lock()
	defer m.totpMu.Unlock()
	var p map[string]any
	if err := m.db.GetKV(KeyTotpPending, &p); err != nil || p == nil {
		return "", false
	}
	enc, _ := p["secret"].(string)
	if enc == "" {
		return "", false
	}
	plain, err := crypto.DecryptSecret(enc)
	if err != nil || plain == "" {
		return "", false
	}
	return plain, true
}

// TotpEnable verifies the code against the pending setup secret and enables TOTP.
func (m *Manager) TotpEnable(code string) error {
	m.totpMu.Lock()
	defer m.totpMu.Unlock()
	secret, ok := m.pendingSecretLocked()
	if !ok {
		return ErrTotpNotSetup
	}
	step, valid := verifyTotpCode(secret, code, time.Now())
	if !valid {
		return ErrTotpInvalidCode
	}
	enc, err := crypto.EncryptSecret(secret)
	if err != nil {
		return errors.New("加密动态口令密钥失败")
	}
	st := TotpState{
		Enabled:      true,
		Secret:       enc,
		LastUsedStep: step,
		EnabledAt:    time.Now().UTC().Format(time.RFC3339),
	}
	if err := m.saveTotpState(st); err != nil {
		return errors.New("保存动态口令配置失败")
	}
	_ = m.db.SetKV(KeyTotpPending, nil)
	return nil
}

func (m *Manager) pendingSecretLocked() (string, bool) {
	var p map[string]any
	if err := m.db.GetKV(KeyTotpPending, &p); err != nil || p == nil {
		return "", false
	}
	enc, _ := p["secret"].(string)
	if enc == "" {
		return "", false
	}
	plain, err := crypto.DecryptSecret(enc)
	if err != nil || plain == "" {
		return "", false
	}
	return plain, true
}

// TotpDisable disables TOTP after verifying the current admin password.
func (m *Manager) TotpDisable(password string) error {
	if !m.VerifyPassword(m.opts.User, password) {
		return ErrCurrentPasswordIncorrect
	}
	m.totpMu.Lock()
	defer m.totpMu.Unlock()
	_ = m.db.SetKV(KeyTotp, TotpState{})
	_ = m.db.SetKV(KeyTotpPending, nil)
	return nil
}

// VerifyTotp checks a login code against the enabled secret, rejecting replays
// of a code from an already-consumed time step.
func (m *Manager) VerifyTotp(code string) error {
	m.totpMu.Lock()
	defer m.totpMu.Unlock()
	st := m.loadTotpState()
	if !st.Enabled || st.Secret == "" {
		return nil
	}
	secret, err := crypto.DecryptSecret(st.Secret)
	if err != nil || secret == "" {
		return ErrTotpInvalidCode
	}
	step, ok := verifyTotpCode(secret, code, time.Now())
	if !ok {
		return ErrTotpInvalidCode
	}
	if step <= st.LastUsedStep {
		return ErrTotpReplay
	}
	st.LastUsedStep = step
	if err := m.saveTotpState(st); err != nil {
		return ErrTotpInvalidCode
	}
	return nil
}
