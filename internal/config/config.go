// Package config holds runtime configuration resolved from environment variables
// and (optionally) a .env.local file next to the working directory / executable.
package config

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

type Config struct {
	Host      string
	Port      int
	DataDir   string
	Version   string
	Recording bool
	RecLimit  int
	// Keepalive / heartbeat settings
	SSHKeepAliveMs       int
	SSHKeepAliveCountMax int
	ShellHeartbeatMs     int
	WSPingMs             int
	WSPongTimeoutMs      int
	SessionIdleTimeoutMs int
	// Authentication settings (enabled by default; disable with NEBULA_AUTH_DISABLED=1)
	AuthEnabled     bool
	AuthUser        string
	SessionTTLHours int
	CookieSecure    bool
	// SSHHostKeyPolicy controls SSH host key verification behaviour:
	// "accept-new" (default, TOFU), "strict" (only pre-trusted keys) or "off" (legacy, record only).
	SSHHostKeyPolicy string
	// TestHooks enables non-production test-only API hooks (NEBULA_TEST_HOOKS=1).
	TestHooks bool
	// Wenyu bots agent runtime settings.
	WenyuMaxAgents int    // WENYU_MAX_AGENTS; 0 = derived/default (8)
	WenyuAgentRoot string // WENYU_AGENT_ROOT; optional root for agent binaries
}

func getenv(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func getenvInt(key string, def int) int {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

// LoadDotEnv loads KEY=VALUE pairs from .env.local (and .env) in dir without overriding
// existing process environment variables.
func LoadDotEnv(dir string) {
	for _, name := range []string{".env", ".env.local"} {
		f, err := os.Open(filepath.Join(dir, name))
		if err != nil {
			continue
		}
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			eq := strings.Index(line, "=")
			if eq <= 0 {
				continue
			}
			k := strings.TrimSpace(line[:eq])
			v := strings.TrimSpace(line[eq+1:])
			v = strings.Trim(v, `"'`)
			if _, exists := os.LookupEnv(k); !exists {
				os.Setenv(k, v)
			}
		}
		f.Close()
	}
}

// DefaultDataDir resolves the data directory:
//   - DATA_DIR / NEBULA_DATA_DIR env (absolute or relative to cwd)
//   - otherwise ./data if writable
//   - otherwise <UserConfigDir>/nebula-console/data
func DefaultDataDir() string {
	dir := getenv("NEBULA_DATA_DIR", getenv("DATA_DIR", ""))
	if dir != "" {
		if abs, err := filepath.Abs(dir); err == nil {
			dir = abs
		}
		_ = os.MkdirAll(dir, 0o700)
		return dir
	}
	cwd, _ := os.Getwd()
	candidate := filepath.Join(cwd, "data")
	if err := os.MkdirAll(candidate, 0o700); err == nil {
		if f, err := os.OpenFile(filepath.Join(candidate, ".write-test"), os.O_CREATE|os.O_WRONLY, 0o600); err == nil {
			f.Close()
			_ = os.Remove(filepath.Join(candidate, ".write-test"))
			return candidate
		}
	}
	base, err := os.UserConfigDir()
	if err != nil || base == "" {
		base = filepath.Join(os.TempDir(), "nebula-console")
	}
	fallback := filepath.Join(base, "nebula-console", "data")
	_ = os.MkdirAll(fallback, 0o700)
	return fallback
}

// Load builds the configuration. dataDirOverride (may be empty) takes precedence.
func Load(dataDirOverride string) *Config {
	LoadDotEnv(mustCwd())
	dd := dataDirOverride
	if dd != "" {
		if abs, err := filepath.Abs(dd); err == nil {
			dd = abs
		}
		_ = os.MkdirAll(dd, 0o700)
	} else {
		dd = DefaultDataDir()
	}
	return &Config{
		Host:                 getenv("HOST", "127.0.0.1"),
		Port:                 getenvInt("PORT", 3000),
		DataDir:              dd,
		Version:              getenv("NEBULA_VERSION", "2.0.0-go"),
		Recording:            getenv("SESSION_RECORDING", "true") != "false",
		RecLimit:             getenvInt("SESSION_RECORD_LIMIT", 200000),
		SSHKeepAliveMs:       getenvInt("SSH_KEEPALIVE_INTERVAL_MS", 15000),
		SSHKeepAliveCountMax: getenvInt("SSH_KEEPALIVE_COUNT_MAX", 5),
		ShellHeartbeatMs:     getenvInt("SHELL_HEARTBEAT_INTERVAL_MS", 60000),
		WSPingMs:             getenvInt("WS_PING_INTERVAL_MS", 30000),
		WSPongTimeoutMs:      getenvInt("WS_PONG_TIMEOUT_MS", 90000),
		SessionIdleTimeoutMs: getenvInt("SESSION_IDLE_TIMEOUT_MS", 30*60*1000),
		AuthEnabled:          !isTruthy(getenv("NEBULA_AUTH_DISABLED", "")),
		AuthUser:             getenv("NEBULA_AUTH_USER", "admin"),
		SessionTTLHours:      getenvInt("NEBULA_SESSION_TTL_HOURS", 168),
		CookieSecure:         isTruthy(getenv("NEBULA_COOKIE_SECURE", "")),
		SSHHostKeyPolicy:     NormalizeSSHHostKeyPolicy(getenv("SSH_HOST_KEY_POLICY", "accept-new")),
		TestHooks:            getenv("NEBULA_TEST_HOOKS", "") == "1" || strings.EqualFold(getenv("NEBULA_TEST_HOOKS", ""), "true"),
		WenyuMaxAgents:       getenvInt("WENYU_MAX_AGENTS", 0),
		WenyuAgentRoot:       getenv("WENYU_AGENT_ROOT", ""),
	}
}

// NormalizeSSHHostKeyPolicy canonicalizes the SSH host key policy value.
// Unknown or empty values fall back to "accept-new".
func NormalizeSSHHostKeyPolicy(v string) string {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "strict":
		return "strict"
	case "off", "none", "disabled", "insecure":
		return "off"
	case "accept-new", "accept_new", "tofu":
		return "accept-new"
	default:
		return "accept-new"
	}
}

func mustCwd() string {
	wd, err := os.Getwd()
	if err != nil {
		return "."
	}
	return wd
}

func isTruthy(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}

// RandomHex returns n random bytes hex-encoded (2n chars).
func RandomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
