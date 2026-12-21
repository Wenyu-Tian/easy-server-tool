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
	"sessionkey", "encryptionkey", "workertoken", "worker_token",
	"secretvalue", "private_token", "session_cookie",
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
	// Bare ("key") or qualified ("signing_key") key names. Avoid matching
	// policyKey-like identifiers which are not secret material.
	if k == "key" || strings.HasSuffix(k, "_key") {
		return true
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
	kvSecretRe      = regexp.MustCompile(`(?i)\b(password|passphrase|pass|pwd|secret|secret[_-]?access[_-]?key|access[_-]?token|token|apikey|api_key|private_key|authorization)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)`)
	// aws-like access key ids: AKIA + 16 uppercase alphanumerics
	awsKeyIDRe = regexp.MustCompile(`\b(AKIA|ASIA)[0-9A-Z]{16}\b`)
	// Well-known token formats embedded in free-form text.
	tokenPatterns = []*regexp.Regexp{
		regexp.MustCompile(`sk-ant-[A-Za-z0-9_-]{16,}`),
		regexp.MustCompile(`sk-[A-Za-z0-9_-]{20,}`),
		regexp.MustCompile(`gh[pousr]_[A-Za-z0-9]{20,}`),
		regexp.MustCompile(`github_pat_[A-Za-z0-9_]{20,}`),
		regexp.MustCompile(`xox[baprs]-[A-Za-z0-9-]{10,}`),
		regexp.MustCompile(`nb_[0-9a-f]{32,}`),
		regexp.MustCompile(`\b(?:wt|wy)_[A-Za-z0-9_-]{20,}`),
		regexp.MustCompile(`(?i)bearer\s+[A-Za-z0-9._~+/-]{16,}=*`),
	}
	urlUserinfoRe = regexp.MustCompile(`://[^/\s:@]+:[^/\s@]+@`)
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
	for _, re := range tokenPatterns {
		out = re.ReplaceAllString(out, "***")
	}
	if strings.Contains(out, "://") && strings.Contains(out, "@") {
		out = urlUserinfoRe.ReplaceAllString(out, "://***@")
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
