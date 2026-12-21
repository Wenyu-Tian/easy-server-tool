package ngssl

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"
	"time"
)

/* ------------------------------ certificate info ------------------------------ */

// CertInfo describes a parsed X.509 certificate.
type CertInfo struct {
	Subject     string   `json:"subject"`
	Issuer      string   `json:"issuer"`
	NotBefore   string   `json:"notBefore"`
	NotAfter    string   `json:"notAfter"`
	DaysLeft    int      `json:"daysLeft"`
	Serial      string   `json:"serial"`
	SANs        []string `json:"sans"`
	Fingerprint string   `json:"fingerprint,omitempty"`
	Status      string   `json:"status"` // valid | expiring | expired | error
	Error       string   `json:"error,omitempty"`
}

// ParsedCert holds raw values parsed from `openssl x509` output.
type ParsedCert struct {
	Subject      string
	Issuer       string
	NotBefore    time.Time
	NotAfter     time.Time
	NotBeforeRaw string
	NotAfterRaw  string
	Serial       string
	SANs         []string
	Fingerprint  string
}

const (
	StatusValid    = "valid"
	StatusExpiring = "expiring"
	StatusExpired  = "expired"
	StatusError    = "error"

	ExpiringSoonDays = 30
)

// opensslX509Args returns the command used to inspect a certificate file.
func opensslX509Cmd(certPath string) string {
	return "openssl x509 -in " + ShellQuote(certPath) + " -noout -subject -issuer -dates -serial -fingerprint -sha256 -ext subjectAltName 2>/dev/null"
}

// ParseX509Output parses the combined output of
// `openssl x509 -noout -subject -issuer -dates -serial -ext subjectAltName`.
func ParseX509Output(out string) (*ParsedCert, error) {
	pc := &ParsedCert{SANs: []string{}}
	lines := strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n")
	inSAN := false
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "" {
			inSAN = false
			continue
		}
		switch {
		case strings.HasPrefix(line, "subject="):
			pc.Subject = normalizeDN(strings.TrimPrefix(line, "subject="))
			inSAN = false
		case strings.HasPrefix(line, "issuer="):
			pc.Issuer = normalizeDN(strings.TrimPrefix(line, "issuer="))
			inSAN = false
		case strings.HasPrefix(line, "notBefore="):
			rawv := strings.TrimSpace(strings.TrimPrefix(line, "notBefore="))
			t, err := ParseOpenSSLTime(rawv)
			if err != nil {
				return nil, fmt.Errorf("无法解析 notBefore：%v", err)
			}
			pc.NotBefore = t
			pc.NotBeforeRaw = rawv
			inSAN = false
		case strings.HasPrefix(line, "notAfter="):
			rawv := strings.TrimSpace(strings.TrimPrefix(line, "notAfter="))
			t, err := ParseOpenSSLTime(rawv)
			if err != nil {
				return nil, fmt.Errorf("无法解析 notAfter：%v", err)
			}
			pc.NotAfter = t
			pc.NotAfterRaw = rawv
			inSAN = false
		case strings.HasPrefix(line, "serial="):
			pc.Serial = strings.TrimSpace(strings.TrimPrefix(line, "serial="))
			inSAN = false
		case strings.Contains(line, "Fingerprint="):
			if idx := strings.Index(line, "Fingerprint="); idx >= 0 {
				pc.Fingerprint = strings.TrimSpace(line[idx+len("Fingerprint="):])
			}
			inSAN = false
		case strings.Contains(line, "Subject Alternative Name"):
			inSAN = true
		default:
			if inSAN && strings.Contains(line, "DNS:") {
				for _, part := range strings.Split(line, ",") {
					p := strings.TrimSpace(part)
					if strings.HasPrefix(p, "DNS:") {
						d := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(p, "DNS:")))
						if d != "" {
							pc.SANs = append(pc.SANs, d)
						}
					}
				}
			} else if inSAN {
				// e.g. "IP Address:..." or other extension lines: end SAN block.
				if strings.Contains(line, ":") && !strings.HasPrefix(line, "DNS:") {
					inSAN = false
				}
			}
		}
	}
	if pc.Subject == "" && pc.Issuer == "" && pc.NotAfter.IsZero() {
		return nil, fmt.Errorf("openssl 输出中未找到证书字段")
	}
	return pc, nil
}

// normalizeDN trims and collapses whitespace around '=' and ','.
func normalizeDN(s string) string {
	s = strings.TrimSpace(s)
	// OpenSSL default format: "CN = example.com, O = Foo" or "CN=example.com"
	parts := strings.Split(s, ",")
	for i, p := range parts {
		p = strings.TrimSpace(p)
		if idx := strings.Index(p, "="); idx > 0 {
			k := strings.TrimSpace(p[:idx])
			v := strings.TrimSpace(p[idx+1:])
			p = k + "=" + v
		}
		parts[i] = p
	}
	return strings.Join(parts, ", ")
}

// ParseOpenSSLTime parses OpenSSL date strings like "Dec 21 05:02:14 2026 GMT".
func ParseOpenSSLTime(raw string) (time.Time, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, fmt.Errorf("空时间")
	}
	layouts := []string{
		"Jan _2 15:04:05 2006 MST",
		"Jan 2 15:04:05 2006 MST",
		"Jan _2 15:04:05 2006 -0700",
		"Jan _2 15:04:05 2006",
		"2006-01-02 15:04:05 MST",
		time.RFC3339,
	}
	for _, l := range layouts {
		if t, err := time.Parse(l, s); err == nil {
			return t.UTC(), nil
		}
	}
	return time.Time{}, fmt.Errorf("无法解析时间：%q", raw)
}

// BuildCertInfo converts parsed certificate values into API CertInfo and
// computes daysLeft and status at time now.
func BuildCertInfo(pc *ParsedCert, now time.Time) *CertInfo {
	if pc == nil {
		return &CertInfo{Status: StatusError, Error: "证书信息为空", SANs: []string{}}
	}
	now = now.UTC()
	days := int(pc.NotAfter.Sub(now).Hours() / 24)
	if pc.NotAfter.Before(now) && days == 0 {
		// Expired within the last 24h: report negative or 0? Use floor semantics:
		// explicit negative days for clarity when already expired.
		days = -1
	}
	status := StatusValid
	switch {
	case !pc.NotAfter.After(now):
		status = StatusExpired
		if days > 0 {
			days = 0
		}
	case days <= ExpiringSoonDays:
		status = StatusExpiring
	}
	sans := pc.SANs
	if sans == nil {
		sans = []string{}
	}
	return &CertInfo{
		Subject:     pc.Subject,
		Issuer:      pc.Issuer,
		NotBefore:   pc.NotBefore.UTC().Format(time.RFC3339),
		NotAfter:    pc.NotAfter.UTC().Format(time.RFC3339),
		DaysLeft:    days,
		Serial:      pc.Serial,
		SANs:        sans,
		Fingerprint: pc.Fingerprint,
		Status:      status,
	}
}

// CertStatusFor computes status and daysLeft from a NotAfter time.
func CertStatusFor(notAfter, now time.Time) (status string, daysLeft int) {
	now = now.UTC()
	daysLeft = int(notAfter.Sub(now).Hours() / 24)
	if !notAfter.After(now) {
		return StatusExpired, minInt(daysLeft, 0)
	}
	if daysLeft <= ExpiringSoonDays {
		return StatusExpiring, daysLeft
	}
	return StatusValid, daysLeft
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

// CertTypeFromIssuer classifies a certificate's origin.
func CertTypeFromIssuer(issuer, subject string) string {
	low := strings.ToLower(issuer)
	switch {
	case strings.Contains(low, "let's encrypt"):
		return "letsencrypt"
	case strings.Contains(low, "self") || strings.EqualFold(strings.TrimSpace(issuer), strings.TrimSpace(subject)):
		return "self-signed"
	default:
		return "custom"
	}
}

// PEMFingerprint returns the SHA-256 hex digest of PEM bytes (for audit meta;
// never used for private keys in responses).
func PEMFingerprint(pem []byte) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(string(pem))))
	return "sha256:" + hex.EncodeToString(sum[:])
}

/* ------------------------------ PEM validation ------------------------------ */

// PEMValidation is the result of validating an uploaded certificate/key pair.
type PEMValidation struct {
	CertPEM     string
	ChainPEM    string
	KeyPEM      string
	CertInfo    *CertInfo
	Domains     []string
	Fingerprint string
}

// ValidatePEMBasic checks PEM envelope structure and size (no openssl call).
func ValidatePEMBasic(pem, label string) error {
	b := strings.TrimSpace(pem)
	if b == "" {
		return fmt.Errorf("%s不能为空", label)
	}
	if len(b) > maxPEMBytes {
		return fmt.Errorf("%s过大（%d 字节，上限 %d KB）", label, len(b), maxPEMBytes/1024)
	}
	if strings.Contains(b, "\x00") {
		return fmt.Errorf("%s包含非法字符（NUL）", label)
	}
	if !strings.Contains(b, "-----BEGIN ") || !strings.Contains(b, "-----END ") {
		return fmt.Errorf("%s不是合法的 PEM 格式（缺少 -----BEGIN/END----- 标记）", label)
	}
	return nil
}

// NormalizePEM trims whitespace and guarantees a trailing newline.
func NormalizePEM(pem string) string {
	s := strings.ReplaceAll(pem, "\r\n", "\n")
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	return s + "\n"
}

// ValidateCertPEM checks that a PEM block looks like a certificate.
func ValidateCertPEM(pem string) error {
	if err := ValidatePEMBasic(pem, "证书 PEM "); err != nil {
		return err
	}
	if !strings.Contains(pem, "-----BEGIN CERTIFICATE-----") {
		return fmt.Errorf("证书 PEM 格式不合法：缺少 -----BEGIN CERTIFICATE----- 块")
	}
	return nil
}

// ValidateKeyPEM checks that a PEM block looks like a private key. Both
// PKCS#8 ("PRIVATE KEY") and traditional RSA/EC ("RSA PRIVATE KEY" / "EC
// PRIVATE KEY") are accepted.
func ValidateKeyPEM(pem string) error {
	if err := ValidatePEMBasic(pem, "私钥 PEM "); err != nil {
		return err
	}
	if strings.Contains(pem, "-----BEGIN ENCRYPTED PRIVATE KEY-----") {
		return fmt.Errorf("私钥 PEM 为加密私钥，nginx 无法直接读取；请上传未加密的私钥")
	}
	for _, h := range []string{"-----BEGIN PRIVATE KEY-----", "-----BEGIN RSA PRIVATE KEY-----", "-----BEGIN EC PRIVATE KEY-----"} {
		if strings.Contains(pem, h) {
			return nil
		}
	}
	return fmt.Errorf("私钥 PEM 格式不合法：缺少 PRIVATE KEY 块")
}

// ValidateChainPEM checks optional intermediate chain PEM.
func ValidateChainPEM(pem string) error {
	if strings.TrimSpace(pem) == "" {
		return nil
	}
	if err := ValidatePEMBasic(pem, "中间证书链 PEM "); err != nil {
		return err
	}
	if !strings.Contains(pem, "-----BEGIN CERTIFICATE-----") {
		return fmt.Errorf("中间证书链 PEM 格式不合法：缺少 -----BEGIN CERTIFICATE----- 块")
	}
	return nil
}

// CombineFullchain concatenates leaf cert and optional intermediate chain.
func CombineFullchain(certPEM, chainPEM string) string {
	c := NormalizePEM(certPEM)
	ch := NormalizePEM(chainPEM)
	if ch == "" {
		return c
	}
	return c + ch
}

// ExtractDomainsForCert chooses the domains list for metadata: SAN DNS names
// when present, otherwise the CN from the subject.
func ExtractDomainsForCert(ci *CertInfo) []string {
	if ci == nil {
		return []string{}
	}
	if len(ci.SANs) > 0 {
		return append([]string{}, ci.SANs...)
	}
	if cn := CNFromSubject(ci.Subject); cn != "" {
		return []string{strings.ToLower(cn)}
	}
	return []string{}
}

// CNFromSubject extracts the CN value from a normalized subject string.
func CNFromSubject(subject string) string {
	for _, part := range strings.Split(subject, ",") {
		p := strings.TrimSpace(part)
		if strings.HasPrefix(p, "CN=") {
			return strings.TrimSpace(strings.TrimPrefix(p, "CN="))
		}
	}
	return ""
}
