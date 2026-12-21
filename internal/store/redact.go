package store

import (
	"regexp"
	"strings"
)

// SensitiveMetaKeyParts are lowercase substrings that mark an audit meta key
// as secret-bearing; its value is replaced with "***" before persistence.
var SensitiveMetaKeyParts = []string{
	"password", "secret", "privatekey", "private_key", "passphrase",
	"token", "authorization", "credential", "apikey", "api_key", "accesskey",
	"sessionkey", "encryptionkey",
}

// IsSensitiveAuditKey reports whether an audit meta key should be redacted.
func IsSensitiveAuditKey(key string) bool {
	k := strings.ToLower(strings.TrimSpace(key))
	k = strings.ReplaceAll(k, "-", "_")
	// Access key *IDs* identify but are not secrets; only secret access keys are masked.
	if k == "access_key_id" || k == "accesskeyid" {
		return false
	}
	for _, part := range SensitiveMetaKeyParts {
		if strings.Contains(k, part) {
			return true
		}
	}
	return false
}

// redactAuditValue recursively redacts secret-bearing keys in nested maps/slices.
func redactAuditValue(v any) any {
	switch t := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(t))
		for k, val := range t {
			if IsSensitiveAuditKey(k) {
				out[k] = "***"
				continue
			}
			out[k] = redactAuditValue(val)
		}
		return out
	case []any:
		out := make([]any, len(t))
		for i, val := range t {
			out[i] = redactAuditValue(val)
		}
		return out
	case []string:
		out := make([]any, len(t))
		for i, val := range t {
			out[i] = redactAuditMessage(val)
		}
		return out
	case string:
		return redactAuditMessage(t)
	default:
		return v
	}
}

var (
	pemPrivateKeyRe = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	kvSecretRe      = regexp.MustCompile(`(?i)\b(password|passphrase|pass|pwd|secret|secret[_-]?access[_-]?key|access[_-]?token|token)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)`)
	// aws-like access key ids: AKIA + 16 uppercase alphanumerics
	awsKeyIDRe = regexp.MustCompile(`\b(AKIA|ASIA)[0-9A-Z]{16}\b`)
)

// redactAuditMessage removes PEM private key blocks and inline secret values
// from an audit message / meta string.
func redactAuditMessage(s string) string {
	if s == "" {
		return s
	}
	out := s
	if strings.Contains(out, "PRIVATE KEY-----") {
		out = pemPrivateKeyRe.ReplaceAllString(out, "[已脱敏私钥]")
	}
	out = kvSecretRe.ReplaceAllString(out, "${1}${2}***")
	if strings.Contains(out, "AKIA") || strings.Contains(out, "ASIA") {
		out = awsKeyIDRe.ReplaceAllString(out, "***")
	}
	return out
}

// RedactAuditMeta returns a copy of meta with secret-bearing keys/values
// masked as "***" (nil stays nil).
func RedactAuditMeta(meta map[string]any) map[string]any {
	if meta == nil {
		return nil
	}
	out := make(map[string]any, len(meta))
	for k, v := range meta {
		if IsSensitiveAuditKey(k) {
			out[k] = "***"
			continue
		}
		out[k] = redactAuditValue(v)
	}
	return out
}

// RedactAuditText masks secret values inside a free-form audit message.
func RedactAuditText(s string) string { return redactAuditMessage(s) }
