package nebulaedeploy

import (
	"context"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// CertRequest describes names a certificate must cover (primary first).
type CertRequest struct {
	Domains []string
	AppID   string
	Slug    string
}

// CertResult is the outcome of an issued certificate.
type CertResult struct {
	CertPath   string   `json:"certPath"`
	KeyPath    string   `json:"keyPath"`
	ExpiresAt  string   `json:"expiresAt"`
	Serial     string   `json:"serial,omitempty"`
	Issuer     string   `json:"issuer,omitempty"`
	Domains    []string `json:"domains,omitempty"`
	SelfSigned bool     `json:"selfSigned"`
}

// CertProvider issues and renews TLS certificates.
type CertProvider interface {
	Name() string
	// ChallengeMode returns "webroot", "standalone" or "fake".
	ChallengeMode() string
	Issue(ctx context.Context, req CertRequest) (*CertResult, error)
	Renew(ctx context.Context, req CertRequest) (*CertResult, error)
}

/* ---------------- certificate file inspection ---------------- */

type certFileInfo struct {
	NotAfter  time.Time
	NotBefore time.Time
	Serial    string
	Issuer    string
	DNSNames  []string
}

func readCertBytes(path string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if err == nil {
		return data, nil
	}
	if os.IsPermission(err) && canSudoN() {
		if out, err2 := exec.Command("sudo", "-n", "cat", path).Output(); err2 == nil && len(out) > 0 {
			return out, nil
		}
	}
	return nil, err
}

// parseCertPEM parses the first certificate in a PEM blob.
func parseCertPEM(data []byte) (*x509.Certificate, error) {
	rest := data
	for {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			return nil, errors.New("证书文件不含 CERTIFICATE 块")
		}
		if block.Type == "CERTIFICATE" {
			return x509.ParseCertificate(block.Bytes)
		}
	}
}

// readCertInfo reads expiry, serial, issuer and SAN DNS names from a PEM file.
func readCertInfo(path string) (*certFileInfo, error) {
	data, err := readCertBytes(path)
	if err != nil {
		return nil, err
	}
	cert, err := parseCertPEM(data)
	if err != nil {
		return nil, err
	}
	issuer := ""
	if len(cert.Issuer.Organization) > 0 && cert.Issuer.Organization[0] != "" {
		issuer = cert.Issuer.Organization[0]
	} else if cert.Issuer.CommonName != "" {
		issuer = cert.Issuer.CommonName
	}
	return &certFileInfo{
		NotAfter:  cert.NotAfter.UTC(),
		NotBefore: cert.NotBefore.UTC(),
		Serial:    cert.SerialNumber.Text(16),
		Issuer:    issuer,
		DNSNames:  append([]string(nil), cert.DNSNames...),
	}, nil
}

func certExpiryISO(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

/* ---------------- fake (self-signed) provider ---------------- */

type fakeCertProvider struct{ app *App }

func (c *fakeCertProvider) Name() string          { return "fake" }
func (c *fakeCertProvider) ChallengeMode() string { return "fake" }

func fakeCertFailure(stage, domain string) error {
	mode := strings.ToLower(strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_CERT_FAKE_FAIL")))
	if mode == "" {
		return nil
	}
	if mode != "all" && mode != stage {
		return nil
	}
	if want := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_CERT_FAKE_FAIL_DOMAIN")); want != "" && !strings.EqualFold(want, domain) {
		return nil
	}
	return fmt.Errorf("fake cert %s 失败（测试注入）：%s", stage, domain)
}

func (c *fakeCertProvider) Issue(ctx context.Context, req CertRequest) (*CertResult, error) {
	domains := normalizeDNSNames(req.Domains)
	if len(domains) == 0 {
		return nil, errors.New("缺少域名")
	}
	if err := fakeCertFailure("issue", domains[0]); err != nil {
		return nil, err
	}
	dir := filepath.Join(c.app.hostPath("/etc/nebula/deploy/certs"), sanitizeSegment(strings.ReplaceAll(domains[0], ".", "-")))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	certPath := filepath.Join(dir, "fullchain.pem")
	keyPath := filepath.Join(dir, "privkey.pem")
	exp := time.Now().UTC().Add(90 * 24 * time.Hour)
	if err := writeSelfSignedCertNames(certPath, keyPath, domains, exp); err != nil {
		return nil, err
	}
	res := &CertResult{
		CertPath: certPath, KeyPath: keyPath, ExpiresAt: certExpiryISO(exp),
		Issuer: "nebula-deploy-fake", Domains: domains, SelfSigned: true,
	}
	if info, err := readCertInfo(certPath); err == nil {
		res.ExpiresAt = certExpiryISO(info.NotAfter)
		res.Serial = info.Serial
	}
	return res, nil
}

func (c *fakeCertProvider) Renew(ctx context.Context, req CertRequest) (*CertResult, error) {
	domains := normalizeDNSNames(req.Domains)
	primary := ""
	if len(domains) > 0 {
		primary = domains[0]
	}
	if err := fakeCertFailure("renew", primary); err != nil {
		return nil, err
	}
	return c.Issue(ctx, req)
}

func writeSelfSignedCertNames(certPath, keyPath string, domains []string, notAfter time.Time) error {
	keyPEM, certPEM, err := generateSelfSignedNames(domains, notAfter)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(keyPath), 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(keyPath, keyPEM, 0o600); err != nil {
		return err
	}
	return os.WriteFile(certPath, certPEM, 0o644)
}

func writeSelfSignedCert(certPath, keyPath, domain string, notAfter time.Time) error {
	return writeSelfSignedCertNames(certPath, keyPath, []string{domain}, notAfter)
}

/* ---------------- certbot provider ---------------- */

// certbotConfig is the resolved certbot invocation profile.
type certbotConfig struct {
	Binary    string
	Mode      string // webroot | standalone
	Webroot   string
	Email     string
	TestCert  bool
	ConfigDir string
	WorkDir   string
	LogsDir   string
	HTTPPort  string // optional --http-01-port (standalone)
	Sudo      bool
}

func (a *App) acmeRoot() string {
	if v := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_ACME_ROOT")); v != "" {
		return filepath.Clean(v)
	}
	return a.hostPath("/var/www/nebula-deploy-acme")
}

func certbotEnvBool(key string) bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
	return v == "1" || v == "true" || v == "yes"
}

// certbotConfigForEnv resolves certbot settings from env + App root prefix.
func (a *App) certbotConfigForEnv() certbotConfig {
	mode := strings.ToLower(strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_CERTBOT_MODE")))
	if mode != "standalone" {
		mode = "webroot"
	}
	bin := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_CERTBOT_BIN"))
	if bin == "" {
		bin = "certbot"
	}
	cdir := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_CERTBOT_CONFIG_DIR"))
	if cdir == "" {
		cdir = a.hostPath("/etc/letsencrypt")
	}
	wdir := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_CERTBOT_WORK_DIR"))
	if wdir == "" {
		wdir = a.hostPath("/var/lib/letsencrypt")
	}
	ldir := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_CERTBOT_LOGS_DIR"))
	if ldir == "" {
		ldir = a.hostPath("/var/log/letsencrypt")
	}
	cfg := certbotConfig{
		Binary: bin, Mode: mode, Webroot: a.acmeRoot(),
		Email:     strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_ACME_EMAIL")),
		TestCert:  certbotEnvBool("NEBULA_DEPLOY_CERTBOT_TEST"),
		ConfigDir: filepath.Clean(cdir), WorkDir: filepath.Clean(wdir), LogsDir: filepath.Clean(ldir),
		HTTPPort: strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_CERTBOT_HTTP_PORT")),
	}
	if os.Geteuid() != 0 {
		if canSudoN() {
			cd := filepath.Clean(cfg.ConfigDir)
			if cfg.Mode == "standalone" || strings.HasPrefix(cd, "/etc/") || strings.HasPrefix(cd, "/var/") {
				cfg.Sudo = true
			}
		}
	}
	return cfg
}

func certbotGlobalArgs(cfg certbotConfig) []string {
	args := []string{}
	if cfg.TestCert {
		args = append(args, "--test-cert")
	}
	if cfg.ConfigDir != "" {
		args = append(args, "--config-dir", cfg.ConfigDir)
	}
	if cfg.WorkDir != "" {
		args = append(args, "--work-dir", cfg.WorkDir)
	}
	if cfg.LogsDir != "" {
		args = append(args, "--logs-dir", cfg.LogsDir)
	}
	return args
}

// buildCertbotIssueArgs builds the argument vector (without binary) for
// `certbot certonly` covering every domain with one certificate.
func buildCertbotIssueArgs(cfg certbotConfig, domains []string, email string) []string {
	names := normalizeDNSNames(domains)
	primary := ""
	if len(names) > 0 {
		primary = names[0]
	}
	args := []string{"certonly", "--non-interactive", "--agree-tos", "--force-renewal"}
	if primary != "" {
		args = append(args, "--cert-name", primary)
	}
	if strings.TrimSpace(email) != "" {
		args = append(args, "--email", strings.TrimSpace(email))
	} else {
		args = append(args, "--register-unsafely-without-email")
	}
	mode := cfg.Mode
	if mode != "standalone" {
		mode = "webroot"
	}
	if mode == "standalone" {
		args = append(args, "--standalone", "--preferred-challenges", "http-01")
		if cfg.HTTPPort != "" {
			args = append(args, "--http-01-port", cfg.HTTPPort)
		}
	} else {
		args = append(args, "--webroot", "--webroot-path", cfg.Webroot, "-w", cfg.Webroot)
	}
	for _, d := range names {
		args = append(args, "-d", d)
	}
	args = append(args, certbotGlobalArgs(cfg)...)
	return args
}

// buildCertbotRenewArgs builds the argument vector (without binary) for
// renewing one named certificate.
func buildCertbotRenewArgs(cfg certbotConfig, certName string) []string {
	args := []string{"renew", "--non-interactive", "--cert-name", certName}
	if cfg.TestCert {
		args = append(args, "--test-cert")
	}
	if cfg.ConfigDir != "" {
		args = append(args, "--config-dir", cfg.ConfigDir)
	}
	if cfg.WorkDir != "" {
		args = append(args, "--work-dir", cfg.WorkDir)
	}
	if cfg.LogsDir != "" {
		args = append(args, "--logs-dir", cfg.LogsDir)
	}
	return args
}

type certbotProvider struct{ app *App }

func (c *certbotProvider) Name() string { return "certbot" }

func (c *certbotProvider) ChallengeMode() string {
	return c.app.certbotConfigForEnv().Mode
}

func (c *certbotProvider) runCertbot(ctx context.Context, cfg certbotConfig, args []string) (string, error) {
	if _, err := exec.LookPath(cfg.Binary); err != nil {
		return "", fmt.Errorf("未安装 certbot（%s）", cfg.Binary)
	}
	var cmd *exec.Cmd
	if cfg.Sudo {
		cmd = exec.CommandContext(ctx, "sudo", append([]string{"-n", cfg.Binary}, args...)...)
	} else {
		cmd = exec.CommandContext(ctx, cfg.Binary, args...)
	}
	out, err := cmd.CombinedOutput()
	text := strings.TrimSpace(string(out))
	if err != nil {
		return text, err
	}
	return text, nil
}

func (c *certbotProvider) resultFromDisk(cfg certbotConfig, domains []string) (*CertResult, error) {
	primary := domains[0]
	live := filepath.Join(cfg.ConfigDir, "live", primary)
	certPath := filepath.Join(live, "fullchain.pem")
	keyPath := filepath.Join(live, "privkey.pem")
	res := &CertResult{
		CertPath: certPath, KeyPath: keyPath,
		ExpiresAt: certExpiryISO(time.Now().UTC().Add(90 * 24 * time.Hour)),
		Issuer:    "Let's Encrypt", Domains: domains,
	}
	if info, err := readCertInfo(certPath); err == nil {
		res.ExpiresAt = certExpiryISO(info.NotAfter)
		res.Serial = info.Serial
		if info.Issuer != "" {
			res.Issuer = info.Issuer
		}
	}
	return res, nil
}

func (c *certbotProvider) Issue(ctx context.Context, req CertRequest) (*CertResult, error) {
	domains := normalizeDNSNames(req.Domains)
	if len(domains) == 0 {
		return nil, errors.New("缺少域名")
	}
	cfg := c.app.certbotConfigForEnv()
	email := cfg.Email
	if settings, err := c.app.loadSettings(ctx); err == nil && settings != nil && strings.TrimSpace(settings.ACMEEmail) != "" {
		email = strings.TrimSpace(settings.ACMEEmail)
	}
	if cfg.Mode == "webroot" {
		if err := os.MkdirAll(filepath.Join(cfg.Webroot, ".well-known", "acme-challenge"), 0o755); err != nil {
			return nil, fmt.Errorf("创建 ACME webroot 目录失败：%w", err)
		}
	}
	for _, d := range []string{cfg.WorkDir, cfg.LogsDir} {
		if d != "" {
			_ = os.MkdirAll(d, 0o755)
		}
	}
	args := buildCertbotIssueArgs(cfg, domains, email)
	if out, err := c.runCertbot(ctx, cfg, args); err != nil {
		msg := out
		if msg == "" {
			msg = err.Error()
		}
		return nil, fmt.Errorf("certbot 签发失败（%s 模式）：%s", cfg.Mode, msg)
	}
	return c.resultFromDisk(cfg, domains)
}

func (c *certbotProvider) Renew(ctx context.Context, req CertRequest) (*CertResult, error) {
	domains := normalizeDNSNames(req.Domains)
	if len(domains) == 0 {
		return nil, errors.New("缺少域名")
	}
	cfg := c.app.certbotConfigForEnv()
	args := buildCertbotRenewArgs(cfg, domains[0])
	if out, err := c.runCertbot(ctx, cfg, args); err != nil {
		msg := out
		if msg == "" {
			msg = err.Error()
		}
		return nil, fmt.Errorf("certbot 续期失败：%s", msg)
	}
	return c.resultFromDisk(cfg, domains)
}

func newCertProvider(a *App) CertProvider {
	if a == nil {
		return &fakeCertProvider{}
	}
	switch strings.ToLower(strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_CERT_REAL"))) {
	case "1", "true", "yes":
		return &certbotProvider{app: a}
	case "0", "false", "no":
		return &fakeCertProvider{app: a}
	}
	if a.fake || a.runtimeMode == "fake" {
		return &fakeCertProvider{app: a}
	}
	return &certbotProvider{app: a}
}
