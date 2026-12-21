package sshpkg

import (
	"fmt"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/nebula-console/nebula/internal/models"
)

// Host key verification policies (SSH_HOST_KEY_POLICY).
const (
	HostKeyPolicyAcceptNew = "accept-new" // TOFU: trust and record on first use, reject changes
	HostKeyPolicyStrict    = "strict"     // only pre-recorded / manually trusted keys are accepted
	HostKeyPolicyOff       = "off"        // legacy: do not verify, record only
)

// HostKey statuses persisted in the store.
const (
	HostKeyStatusTrusted  = "trusted"
	HostKeyStatusPending  = "pending"
	HostKeyStatusMismatch = "mismatch"
)

// HostKeyStore is the persistence hook injected by the API layer so sshpkg does
// not import internal/store (avoids an import cycle).
type HostKeyStore interface {
	GetHostKey(key string) (*models.HostKeyInfo, error)
	SaveHostKey(key string, info models.HostKeyInfo) error
	DeleteHostKey(key string) error
}

// AuditHook receives security audit events emitted by the host key verifier.
type AuditHook func(typ, message, hostID, hostName string, meta map[string]any)

var (
	hooksMu      sync.RWMutex
	globalStore  HostKeyStore
	globalPolicy = HostKeyPolicyAcceptNew
	globalAudit  AuditHook
)

// SetHostKeyStore injects the persistent host key store (API layer).
func SetHostKeyStore(s HostKeyStore) {
	hooksMu.Lock()
	globalStore = s
	hooksMu.Unlock()
}

// SetDefaultHostKeyPolicy sets the process-wide default policy used when
// Options.HostKeyPolicy is empty (e.g. direct sshpkg.Dial callers).
func SetDefaultHostKeyPolicy(policy string) {
	hooksMu.Lock()
	globalPolicy = normalizePolicy(policy)
	hooksMu.Unlock()
}

// SetAuditHook injects the audit sink for sshkey events.
func SetAuditHook(fn AuditHook) {
	hooksMu.Lock()
	globalAudit = fn
	hooksMu.Unlock()
}

func currentStore() HostKeyStore {
	hooksMu.RLock()
	defer hooksMu.RUnlock()
	return globalStore
}

func currentAudit() AuditHook {
	hooksMu.RLock()
	defer hooksMu.RUnlock()
	return globalAudit
}

func defaultPolicy() string {
	hooksMu.RLock()
	p := globalPolicy
	hooksMu.RUnlock()
	if p == "" {
		return HostKeyPolicyAcceptNew
	}
	return p
}

func normalizePolicy(p string) string {
	switch strings.ToLower(strings.TrimSpace(p)) {
	case HostKeyPolicyStrict:
		return HostKeyPolicyStrict
	case "off", "none", "disabled", "insecure":
		return HostKeyPolicyOff
	case "accept-new", "accept_new", "tofu":
		return HostKeyPolicyAcceptNew
	default:
		return HostKeyPolicyAcceptNew
	}
}

// HostKeyFingerprint returns the OpenSSH SHA256 fingerprint of a public key.
func HostKeyFingerprint(pub ssh.PublicKey) string {
	if pub == nil {
		return ""
	}
	return ssh.FingerprintSHA256(pub)
}

// HostKeyError describes a host key verification failure with machine-readable
// details so callers (test connection, UI) can surface expected/actual values.
type HostKeyError struct {
	Reason   string `json:"reason"` // mismatch | untrusted
	Policy   string `json:"policy"`
	Expected string `json:"expected,omitempty"`
	Actual   string `json:"actual"`
	KeyType  string `json:"keyType,omitempty"`
	Host     string `json:"host,omitempty"`
	Port     int    `json:"port,omitempty"`
	Message  string `json:"error"`
}

func (e *HostKeyError) Error() string { return e.Message }

// HostKeyRecordKey returns the kv map key for a host: hostId when present,
// otherwise host:port for bare connections.
func HostKeyRecordKey(hostID, host string, port int) string {
	if strings.TrimSpace(hostID) != "" {
		return strings.TrimSpace(hostID)
	}
	if port <= 0 {
		port = 22
	}
	return net.JoinHostPort(host, strconv.Itoa(port))
}

// HostKeyMismatchMessage formats the prominent Chinese mismatch error.
func HostKeyMismatchMessage(expected, actual string) string {
	return fmt.Sprintf("主机密钥指纹不匹配！可能存在中间人攻击（期望 %s，实际 %s）。如确认主机密钥已合法变更，请在主机设置中核对并「信任此指纹」。", expected, actual)
}

// verifyHostKey evaluates pubKey against the recorded fingerprint according to
// policy. It updates the store and emits audit events as a side effect.
// Returns nil when the connection is allowed.
func verifyHostKey(rec *models.HostRecord, host string, port int, pubKey ssh.PublicKey, policy string, onRecord func(models.HostKeyInfo)) error {
	policy = normalizePolicy(policy)
	fp := HostKeyFingerprint(pubKey)
	keyType := ""
	if pubKey != nil {
		keyType = pubKey.Type()
	}
	hostID := ""
	name := ""
	if rec != nil {
		hostID = rec.ID
		name = rec.Name
	}
	key := HostKeyRecordKey(hostID, host, port)
	now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	store := currentStore()
	audit := currentAudit()

	emit := func(typ, msg string, meta map[string]any) {
		if audit != nil {
			audit(typ, msg, hostID, name, meta)
		}
	}
	save := func(info models.HostKeyInfo) {
		if store != nil {
			_ = store.SaveHostKey(key, info)
		}
		if onRecord != nil {
			onRecord(info)
		}
	}

	var existing *models.HostKeyInfo
	if store != nil {
		if got, err := store.GetHostKey(key); err == nil && got != nil {
			existing = got
		}
	}
	// A changed host/port is treated as a brand-new host: the old record does not apply.
	if existing != nil && (existing.Host != host || (existing.Port > 0 && existing.Port != port)) {
		old := *existing
		existing = nil
		emit("sshkey", fmt.Sprintf("主机地址已变更（%s:%d → %s:%d），旧主机密钥指纹 %s 不再适用", old.Host, old.Port, host, port, old.Fingerprint),
			map[string]any{"event": "host_changed", "oldHost": old.Host, "oldPort": old.Port, "host": host, "port": port, "oldFingerprint": old.Fingerprint})
	}

	switch policy {
	case HostKeyPolicyOff:
		// Legacy behaviour: never block, but keep the fingerprint record.
		if existing == nil {
			info := models.HostKeyInfo{
				HostID: hostID, Fingerprint: fp, KeyType: keyType, Host: host, Port: port,
				FirstSeenAt: now, LastVerifiedAt: now, Status: HostKeyStatusTrusted,
			}
			save(info)
			emit("sshkey", fmt.Sprintf("已记录主机密钥指纹 %s（%s:%d，策略 off 未校验）", fp, host, port),
				map[string]any{"event": "recorded", "fingerprint": fp, "keyType": keyType, "host": host, "port": port, "policy": policy})
			return nil
		}
		if existing.Fingerprint == fp {
			existing.LastVerifiedAt = now
			existing.Status = HostKeyStatusTrusted
			existing.ActualFingerprint = ""
			save(*existing)
			return nil
		}
		existing.Status = HostKeyStatusMismatch
		existing.ActualFingerprint = fp
		existing.LastMismatchAt = now
		save(*existing)
		msg := HostKeyMismatchMessage(existing.Fingerprint, fp) + "（当前策略为 off，未阻止连接）"
		emit("error", msg, map[string]any{"event": "mismatch", "expected": existing.Fingerprint, "actual": fp, "host": host, "port": port, "policy": policy, "blocked": false})
		return nil

	case HostKeyPolicyStrict:
		if existing == nil {
			info := models.HostKeyInfo{
				HostID: hostID, Fingerprint: fp, KeyType: keyType, Host: host, Port: port,
				FirstSeenAt: now, Status: HostKeyStatusPending,
			}
			if store != nil {
				save(info)
			}
			msg := fmt.Sprintf("主机密钥指纹尚未信任（strict 模式）：请核对指纹 %s 后在主机设置中手动批准信任", fp)
			emit("sshkey", fmt.Sprintf("主机 %s:%d 的主机密钥指纹待批准：%s", host, port, fp),
				map[string]any{"event": "untrusted", "fingerprint": fp, "keyType": keyType, "host": host, "port": port, "policy": policy})
			return &HostKeyError{Reason: "untrusted", Policy: policy, Actual: fp, KeyType: keyType, Host: host, Port: port, Message: msg}
		}
		if existing.Fingerprint != fp {
			existing.Status = HostKeyStatusMismatch
			existing.ActualFingerprint = fp
			existing.LastMismatchAt = now
			save(*existing)
			msg := HostKeyMismatchMessage(existing.Fingerprint, fp)
			emit("error", msg, map[string]any{"event": "mismatch", "expected": existing.Fingerprint, "actual": fp, "host": host, "port": port, "policy": policy, "blocked": true})
			return &HostKeyError{Reason: "mismatch", Policy: policy, Expected: existing.Fingerprint, Actual: fp, KeyType: keyType, Host: host, Port: port, Message: msg}
		}
		if existing.Status != HostKeyStatusTrusted {
			msg := fmt.Sprintf("主机密钥指纹尚未信任（strict 模式）：请核对指纹 %s 后在主机设置中手动批准信任", existing.Fingerprint)
			emit("sshkey", fmt.Sprintf("主机 %s:%d 的主机密钥指纹待批准：%s", host, port, existing.Fingerprint),
				map[string]any{"event": "untrusted", "fingerprint": existing.Fingerprint, "keyType": keyType, "host": host, "port": port, "policy": policy})
			return &HostKeyError{Reason: "untrusted", Policy: policy, Expected: existing.Fingerprint, Actual: fp, KeyType: keyType, Host: host, Port: port, Message: msg}
		}
		existing.LastVerifiedAt = now
		existing.ActualFingerprint = ""
		save(*existing)
		return nil

	default: // accept-new (TOFU)
		if existing == nil {
			info := models.HostKeyInfo{
				HostID: hostID, Fingerprint: fp, KeyType: keyType, Host: host, Port: port,
				FirstSeenAt: now, LastVerifiedAt: now, Status: HostKeyStatusTrusted,
			}
			save(info)
			emit("sshkey", fmt.Sprintf("已记录主机密钥指纹 %s（%s:%d）", fp, host, port),
				map[string]any{"event": "recorded", "fingerprint": fp, "keyType": keyType, "host": host, "port": port, "policy": policy})
			return nil
		}
		if existing.Fingerprint != fp {
			existing.Status = HostKeyStatusMismatch
			existing.ActualFingerprint = fp
			existing.LastMismatchAt = now
			save(*existing)
			msg := HostKeyMismatchMessage(existing.Fingerprint, fp)
			emit("error", msg, map[string]any{"event": "mismatch", "expected": existing.Fingerprint, "actual": fp, "host": host, "port": port, "policy": policy, "blocked": true})
			return &HostKeyError{Reason: "mismatch", Policy: policy, Expected: existing.Fingerprint, Actual: fp, KeyType: keyType, Host: host, Port: port, Message: msg}
		}
		existing.LastVerifiedAt = now
		existing.Status = HostKeyStatusTrusted
		existing.ActualFingerprint = ""
		save(*existing)
		return nil
	}
}

// verifyHostKeyDryRun evaluates the host key policy without any side effects
// (no store writes, no audit events). Used for testing unsaved drafts.
//   - off: always accept
//   - accept-new: no record yet → accept; record matches → accept; differs → mismatch error
//   - strict: no record or not trusted → untrusted error; differs → mismatch error
func verifyHostKeyDryRun(rec *models.HostRecord, host string, port int, pubKey ssh.PublicKey, policy string) error {
	policy = normalizePolicy(policy)
	fp := HostKeyFingerprint(pubKey)
	keyType := ""
	if pubKey != nil {
		keyType = pubKey.Type()
	}
	hostID := ""
	if rec != nil {
		hostID = rec.ID
	}
	key := HostKeyRecordKey(hostID, host, port)
	var existing *models.HostKeyInfo
	if st := currentStore(); st != nil {
		if got, err := st.GetHostKey(key); err == nil && got != nil {
			existing = got
		}
	}
	if existing != nil && (existing.Host != host || (existing.Port > 0 && existing.Port != port)) {
		existing = nil
	}
	switch policy {
	case HostKeyPolicyOff:
		return nil
	case HostKeyPolicyStrict:
		if existing == nil {
			return &HostKeyError{Reason: "untrusted", Policy: policy, Actual: fp, KeyType: keyType, Host: host, Port: port,
				Message: fmt.Sprintf("主机密钥指纹尚未信任（strict 模式）：请核对指纹 %s 后在主机设置中手动批准信任", fp)}
		}
		if existing.Fingerprint != fp {
			return &HostKeyError{Reason: "mismatch", Policy: policy, Expected: existing.Fingerprint, Actual: fp, KeyType: keyType, Host: host, Port: port,
				Message: HostKeyMismatchMessage(existing.Fingerprint, fp)}
		}
		if existing.Status != HostKeyStatusTrusted {
			return &HostKeyError{Reason: "untrusted", Policy: policy, Expected: existing.Fingerprint, Actual: fp, KeyType: keyType, Host: host, Port: port,
				Message: fmt.Sprintf("主机密钥指纹尚未信任（strict 模式）：请核对指纹 %s 后在主机设置中手动批准信任", existing.Fingerprint)}
		}
		return nil
	default: // accept-new
		if existing == nil {
			return nil
		}
		if existing.Fingerprint != fp {
			return &HostKeyError{Reason: "mismatch", Policy: policy, Expected: existing.Fingerprint, Actual: fp, KeyType: keyType, Host: host, Port: port,
				Message: HostKeyMismatchMessage(existing.Fingerprint, fp)}
		}
		return nil
	}
}
