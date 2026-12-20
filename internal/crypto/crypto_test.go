package crypto

import (
	"encoding/base64"
	"os"
	"strings"
	"testing"
)

const (
	testKeyHex = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
	// Generated with Node 24 `crypto.createCipheriv("aes-256-gcm", key, iv)` using
	// testKeyHex and iv 0a0b0c0d0e0f101112131415 (12 bytes).
	nodeVectorPlain = "你好 Nebula 🔐 secret"
	nodeVector      = "enc:v1:CgsMDQ4PEBESExQV:SppfCpd/Vof1uJQXRTCRjA==:DeSOArqhziJZ+5fBMMEU9qmMK726xYHNFw=="
	// Same layout with a random base64 key (KEY2) and ASCII password.
	key2B64    = "OyVSl1+SHRVm/3D/19B+HKiv4J7sreDYhfKui+iMyN0="
	key2Hex    = "3b2552975f921d1566ff70ffd7d07e1ca8afe09eecade0d885f2ae8be88cc8dd"
	key2Plain  = "root-pass-123!"
	key2Vector = "enc:v1:AQIDBAUGBwgJCgsM:T5gQ7H4HcRoI6EOACrKAdw==:mE827f0T13zgFS80PV8="
	// Key derived as sha256("nebula-test-passphrase") for the arbitrary-string path.
	passphraseVector        = "enc:v1:EBESExQVFhcYGRob:1IyvMgFZSUqe61I1XQF+mw==:VM/69nMrRXpdFI6fM9oAXnuH8w=="
	passphraseVectorPlain   = "派生密钥-测试"
	passphraseVectorKeyText = "nebula-test-passphrase"
)

func setupKey(t *testing.T, key string) {
	t.Helper()
	Reset()
	Configure(nil, nil)
	t.Setenv("CONSOLE_ENCRYPTION_KEY", key)
	t.Cleanup(func() {
		Reset()
		Configure(nil, nil)
	})
}

func TestRoundTrip(t *testing.T) {
	setupKey(t, testKeyHex)
	cases := []struct {
		name  string
		plain string
	}{
		{"ascii", "s3cr3t-password"},
		{"chinese", "中文密码·星云控制台"},
		{"emoji", "🔐🌌 pass-🔑"},
		{"long", strings.Repeat("长文本 long-text-0123456789 ", 200)},
		{"whitespace", "  leading and trailing  \n\t"},
		{"json-looking", `{"key":"enc:v1:not:really:encrypted"}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			enc, err := EncryptSecret(tc.plain)
			if err != nil {
				t.Fatalf("EncryptSecret: %v", err)
			}
			if !strings.HasPrefix(enc, Prefix) {
				t.Fatalf("ciphertext missing prefix: %q", enc)
			}
			if strings.Contains(enc, tc.plain) {
				t.Fatalf("ciphertext leaks plaintext")
			}
			parts := strings.Split(strings.TrimPrefix(enc, Prefix), ":")
			if len(parts) != 3 {
				t.Fatalf("expected 3 parts, got %d: %q", len(parts), enc)
			}
			iv, _ := base64.StdEncoding.DecodeString(parts[0])
			if len(iv) != 12 {
				t.Fatalf("iv length = %d, want 12", len(iv))
			}
			tag, _ := base64.StdEncoding.DecodeString(parts[1])
			if len(tag) != 16 {
				t.Fatalf("tag length = %d, want 16", len(tag))
			}
			dec, err := DecryptSecret(enc)
			if err != nil {
				t.Fatalf("DecryptSecret: %v", err)
			}
			if dec != tc.plain {
				t.Fatalf("round trip mismatch: got %q want %q", dec, tc.plain)
			}
		})
	}
}

func TestRandomIV(t *testing.T) {
	setupKey(t, testKeyHex)
	a, err := EncryptSecret("same")
	if err != nil {
		t.Fatal(err)
	}
	b, err := EncryptSecret("same")
	if err != nil {
		t.Fatal(err)
	}
	if a == b {
		t.Fatalf("two encryptions produced identical ciphertext (IV reuse?)")
	}
	// Both must decrypt fine.
	for _, c := range []string{a, b} {
		if p, err := DecryptSecret(c); err != nil || p != "same" {
			t.Fatalf("decrypt %q -> %q, %v", c, p, err)
		}
	}
}

func TestEmptyAndPlainPassthrough(t *testing.T) {
	setupKey(t, testKeyHex)
	if got, err := EncryptSecret(""); err != nil || got != "" {
		t.Fatalf("EncryptSecret(empty) = %q, %v", got, err)
	}
	if got, err := DecryptSecret(""); err != nil || got != "" {
		t.Fatalf("DecryptSecret(empty) = %q, %v", got, err)
	}
	if got, err := DecryptSecret("plain-value"); err != nil || got != "plain-value" {
		t.Fatalf("DecryptSecret(plain) = %q, %v", got, err)
	}
}

func TestNoDoubleEncrypt(t *testing.T) {
	setupKey(t, testKeyHex)
	enc, err := EncryptSecret("double-check")
	if err != nil {
		t.Fatal(err)
	}
	again, err := EncryptSecret(enc)
	if err != nil {
		t.Fatal(err)
	}
	if again != enc {
		t.Fatalf("already-encrypted value was re-encrypted")
	}
}

func TestIsEncrypted(t *testing.T) {
	if !IsEncrypted(nodeVector) || !IsEncrypted(Prefix) {
		t.Fatal("IsEncrypted should be true for enc:v1: prefix")
	}
	if IsEncrypted("enc:v2:abc") || IsEncrypted("plain") || IsEncrypted("") {
		t.Fatal("IsEncrypted should be false for non-v1 values")
	}
}

func TestDecryptNodeVectors(t *testing.T) {
	t.Run("hex key", func(t *testing.T) {
		setupKey(t, testKeyHex)
		got, err := DecryptSecret(nodeVector)
		if err != nil {
			t.Fatalf("DecryptSecret(nodeVector): %v", err)
		}
		want, _ := base64.StdEncoding.DecodeString("5L2g5aW9IE5lYnVsYSDwn5SQIHNlY3JldA==")
		if got != nodeVectorPlain || got != string(want) {
			t.Fatalf("got %q want %q", got, nodeVectorPlain)
		}
	})
	t.Run("base64 key", func(t *testing.T) {
		setupKey(t, key2B64)
		got, err := DecryptSecret(key2Vector)
		if err != nil {
			t.Fatalf("DecryptSecret(key2Vector): %v", err)
		}
		if got != key2Plain {
			t.Fatalf("got %q want %q", got, key2Plain)
		}
	})
	t.Run("base64 key equals hex key", func(t *testing.T) {
		setupKey(t, key2Hex)
		got, err := DecryptSecret(key2Vector)
		if err != nil || got != key2Plain {
			t.Fatalf("hex form of key2 failed: %q, %v", got, err)
		}
	})
	t.Run("arbitrary string key uses sha256", func(t *testing.T) {
		setupKey(t, passphraseVectorKeyText)
		got, err := DecryptSecret(passphraseVector)
		if err != nil {
			t.Fatalf("DecryptSecret(passphraseVector): %v", err)
		}
		if got != passphraseVectorPlain {
			t.Fatalf("got %q want %q", got, passphraseVectorPlain)
		}
	})
	t.Run("node-formatted ciphertext decrypts after Go encrypt", func(t *testing.T) {
		setupKey(t, testKeyHex)
		// Go's output must be decryptable by the exact Node algorithm: split
		// the payload back into iv/tag/data and verify the format.
		enc, err := EncryptSecret(nodeVectorPlain)
		if err != nil {
			t.Fatal(err)
		}
		parts := strings.Split(strings.TrimPrefix(enc, Prefix), ":")
		if len(parts) != 3 {
			t.Fatalf("bad format: %q", enc)
		}
		for i, p := range parts {
			if _, err := base64.StdEncoding.DecodeString(p); err != nil {
				t.Fatalf("part %d not base64: %v", i, err)
			}
		}
		if got, err := DecryptSecret(enc); err != nil || got != nodeVectorPlain {
			t.Fatalf("roundtrip failed: %q %v", got, err)
		}
	})
}

func TestWrongKeyFails(t *testing.T) {
	setupKey(t, testKeyHex)
	enc, err := EncryptSecret("top-secret")
	if err != nil {
		t.Fatal(err)
	}
	// Switch to a different key (valid hex of the same length).
	setupKey(t, key2Hex)
	if _, err := DecryptSecret(enc); err == nil {
		t.Fatal("expected error when decrypting with a different key")
	} else if !strings.Contains(err.Error(), "解密失败") {
		t.Fatalf("unexpected error text: %v", err)
	}
}

func TestMalformedCiphertext(t *testing.T) {
	setupKey(t, testKeyHex)
	bad := []string{
		"enc:v1:onlytwo:parts",
		"enc:v1:!!!:!!!:!!!",
		"enc:v1:AAAA:BBBB:CCCC",
		nodeVector + "tampered",
	}
	for _, b := range bad {
		if _, err := DecryptSecret(b); err == nil {
			t.Fatalf("expected error for malformed payload %q", b)
		}
	}
}

func TestParseKeyFormats(t *testing.T) {
	if got := parseKey(testKeyHex); len(got) != 32 || got[0] != 0x00 || got[31] != 0xff {
		t.Fatalf("hex parse failed: %x", got)
	}
	if got := parseKey(key2B64); len(got) != 32 {
		t.Fatalf("base64 parse length: %d", len(got))
	}
	if got := parseKey(key2Hex); len(got) != 32 {
		t.Fatalf("hex parse length: %d", len(got))
	}
	if got := parseKey(""); got != nil {
		t.Fatalf("empty key should be nil")
	}
	a := parseKey("arbitrary")
	b := parseKey("arbitrary")
	if len(a) != 32 || string(a) != string(b) {
		t.Fatalf("arbitrary key derivation not deterministic")
	}
	if string(parseKey("arbitrary")) == string(parseKey("arbitrary2")) {
		t.Fatalf("different strings derived the same key")
	}
}

func TestAutoGeneratedKeyPersistedViaCallbacks(t *testing.T) {
	Reset()
	Configure(nil, nil)
	// Ensure the env var is absent so a fresh key is generated.
	old, had := os.LookupEnv("CONSOLE_ENCRYPTION_KEY")
	_ = os.Unsetenv("CONSOLE_ENCRYPTION_KEY")
	t.Cleanup(func() {
		if had {
			_ = os.Setenv("CONSOLE_ENCRYPTION_KEY", old)
		} else {
			_ = os.Unsetenv("CONSOLE_ENCRYPTION_KEY")
		}
		Reset()
		Configure(nil, nil)
	})
	var stored string
	Configure(func() (string, error) { return stored, nil }, func(v string) error { stored = v; return nil })
	enc, err := EncryptSecret("auto-key-secret")
	if err != nil {
		t.Fatal(err)
	}
	if len(stored) != 64 {
		t.Fatalf("generated key not persisted via callback: %q", stored)
	}
	// Simulate restart: clear cache + env, keep stored meta key; decrypt must work.
	Reset()
	_ = os.Unsetenv("CONSOLE_ENCRYPTION_KEY")
	Configure(func() (string, error) { return stored, nil }, func(v string) error { stored = v; return nil })
	got, err := DecryptSecret(enc)
	if err != nil || got != "auto-key-secret" {
		t.Fatalf("decrypt after simulated restart: %q, %v", got, err)
	}
}

func TestEnvKeyPersistedToMetaOnce(t *testing.T) {
	Reset()
	var stored string
	Configure(func() (string, error) { return stored, nil }, func(v string) error { stored = v; return nil })
	t.Setenv("CONSOLE_ENCRYPTION_KEY", key2Hex)
	t.Cleanup(func() {
		Reset()
		Configure(nil, nil)
	})
	if _, err := EncryptSecret("x"); err != nil {
		t.Fatal(err)
	}
	if stored != key2Hex {
		t.Fatalf("env key should be persisted into meta, got %q", stored)
	}
	// Existing meta key must not be overwritten by a different env key.
	Reset()
	t.Setenv("CONSOLE_ENCRYPTION_KEY", testKeyHex)
	Configure(func() (string, error) { return stored, nil }, func(v string) error { stored = v; return nil })
	if _, err := EncryptSecret("y"); err != nil {
		t.Fatal(err)
	}
	if stored != key2Hex {
		t.Fatalf("existing meta key was overwritten: %q", stored)
	}
}
