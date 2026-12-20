// Package crypto implements AES-256-GCM secret encryption compatible with the
// previous Node implementation: "enc:v1:<iv_b64>:<tag_b64>:<cipher_b64>".
package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"strings"
	"sync"
)

const Prefix = "enc:v1:"

var (
	mu     sync.RWMutex
	key    []byte
	keySrc func() (string, error) // optional meta lookup fallback
	keyDst func(string) error     // optional meta persist callback
)

// Configure wires storage callbacks for the master key (SQLite meta table).
func Configure(get func() (string, error), set func(string) error) {
	mu.Lock()
	defer mu.Unlock()
	keySrc = get
	keyDst = set
}

func parseKey(raw string) []byte {
	v := strings.TrimSpace(raw)
	if v == "" {
		return nil
	}
	if len(v) == 64 {
		if b, err := hex.DecodeString(v); err == nil && len(b) == 32 {
			return b
		}
	}
	if b, err := base64.StdEncoding.DecodeString(v); err == nil && len(b) == 32 {
		return b
	}
	if b, err := base64.RawStdEncoding.DecodeString(v); err == nil && len(b) == 32 {
		return b
	}
	sum := sha256.Sum256([]byte(v))
	return sum[:]
}

func getKey() ([]byte, error) {
	mu.RLock()
	if key != nil {
		k := key
		mu.RUnlock()
		return k, nil
	}
	mu.RUnlock()

	mu.Lock()
	defer mu.Unlock()
	if key != nil {
		return key, nil
	}
	raw := strings.TrimSpace(os.Getenv("CONSOLE_ENCRYPTION_KEY"))
	if raw == "" && keySrc != nil {
		if v, err := keySrc(); err == nil {
			raw = strings.TrimSpace(v)
		}
	}
	if raw == "" {
		b := make([]byte, 32)
		_, _ = rand.Read(b)
		raw = hex.EncodeToString(b)
		if keyDst != nil {
			_ = keyDst(raw)
		}
		_ = os.Setenv("CONSOLE_ENCRYPTION_KEY", raw)
	} else if keySrc != nil && keyDst != nil {
		// Persist an env-provided key into SQLite meta (same as the Node version),
		// so the database stays decryptable after restart without the env var.
		if v, err := keySrc(); err == nil && strings.TrimSpace(v) == "" {
			_ = keyDst(raw)
		}
	}
	k := parseKey(raw)
	if len(k) != 32 {
		return nil, errors.New("CONSOLE_ENCRYPTION_KEY 无效")
	}
	key = k
	return key, nil
}

// Reset clears the cached key (tests).
func Reset() {
	mu.Lock()
	key = nil
	mu.Unlock()
}

func IsEncrypted(v string) bool {
	return strings.HasPrefix(v, Prefix)
}

// EncryptSecret encrypts plain text; empty input or already-encrypted stays unchanged.
func EncryptSecret(plain string) (string, error) {
	if plain == "" {
		return "", nil
	}
	if IsEncrypted(plain) {
		return plain, nil
	}
	k, err := getKey()
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(k)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	iv := make([]byte, 12)
	if _, err := rand.Read(iv); err != nil {
		return "", err
	}
	ct := gcm.Seal(nil, iv, []byte(plain), nil)
	// Seal appends tag at the end; Node stores tag separately.
	tag := ct[len(ct)-gcm.Overhead():]
	data := ct[:len(ct)-gcm.Overhead()]
	return Prefix + base64.StdEncoding.EncodeToString(iv) + ":" +
		base64.StdEncoding.EncodeToString(tag) + ":" +
		base64.StdEncoding.EncodeToString(data), nil
}

// DecryptSecret decrypts an "enc:v1:" payload; plaintext is returned unchanged.
func DecryptSecret(payload string) (string, error) {
	if payload == "" || !IsEncrypted(payload) {
		return payload, nil
	}
	parts := strings.Split(strings.TrimPrefix(payload, Prefix), ":")
	if len(parts) != 3 {
		return "", errors.New("密文格式无效")
	}
	iv, err := base64.StdEncoding.DecodeString(parts[0])
	if err != nil {
		return "", errors.New("密文格式无效")
	}
	tag, err := base64.StdEncoding.DecodeString(parts[1])
	if err != nil {
		return "", errors.New("密文格式无效")
	}
	data, err := base64.StdEncoding.DecodeString(parts[2])
	if err != nil {
		return "", errors.New("密文格式无效")
	}
	// gcm.Open panics when the nonce is not 12 bytes or the tag is not 16 bytes;
	// validate so corrupted ciphertext yields an error instead of crashing the server.
	if len(iv) != 12 {
		return "", errors.New("密文格式无效")
	}
	if len(tag) != 16 {
		return "", errors.New("解密失败：密钥不匹配或密文已损坏")
	}
	k, err := getKey()
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(k)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	combined := append(append([]byte{}, data...), tag...)
	plain, err := gcm.Open(nil, iv, combined, nil)
	if err != nil {
		return "", errors.New("解密失败：密钥不匹配或密文已损坏")
	}
	return string(plain), nil
}
