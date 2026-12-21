package ngssl

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

/* ------------------------------ openssl parsing ------------------------------ */

func TestParseX509Output(t *testing.T) {
	out := `subject=CN = custom-test.local, O = Example Org
issuer=C = US, O = Let's Encrypt, CN = R3
notBefore=Dec  1 05:10:55 2026 GMT
notAfter=Mar  1 05:10:55 2027 GMT
serial=49773D6477CBE94473B61E6EC42155B9EDE38AA7
sha256 Fingerprint=75:09:D6:B9:5D:75:BB:C2:61:8B:DA:51:C3:68:57:F9:BE:F3:06:B5:4D:E9:9C:4C:79:5D:49:E2:88:2A:19:3A
X509v3 Subject Alternative Name:
    DNS:custom-test.local, DNS:www.custom-test.local
`
	pc, err := ParseX509Output(out)
	if err != nil {
		t.Fatalf("ParseX509Output: %v", err)
	}
	if pc.Subject != "CN=custom-test.local, O=Example Org" {
		t.Errorf("subject = %q", pc.Subject)
	}
	if !strings.Contains(pc.Issuer, "Let's Encrypt") || !strings.Contains(pc.Issuer, "CN=R3") {
		t.Errorf("issuer = %q", pc.Issuer)
	}
	if len(pc.SANs) != 2 || pc.SANs[0] != "custom-test.local" || pc.SANs[1] != "www.custom-test.local" {
		t.Errorf("sans = %v", pc.SANs)
	}
	if pc.Serial != "49773D6477CBE94473B61E6EC42155B9EDE38AA7" {
		t.Errorf("serial = %q", pc.Serial)
	}
	if !strings.HasPrefix(pc.Fingerprint, "75:09:D6") {
		t.Errorf("fingerprint = %q", pc.Fingerprint)
	}
	if pc.NotBefore.Year() != 2026 || pc.NotBefore.Month() != 12 || pc.NotBefore.Day() != 1 {
		t.Errorf("notBefore = %v", pc.NotBefore)
	}
	if pc.NotAfter.Year() != 2027 || pc.NotAfter.Month() != 3 {
		t.Errorf("notAfter = %v", pc.NotAfter)
	}
}

func TestParseX509NoExtensions(t *testing.T) {
	out := `subject=CN = ssl-test1.local
issuer=CN = ssl-test1.local
notBefore=Dec 21 05:02:14 2026 GMT
notAfter=Dec 23 05:02:14 2026 GMT
serial=04D40836F4F4E0A4E2F422169CEC03C19AA83E4E
`
	pc, err := ParseX509Output(out)
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	if len(pc.SANs) != 0 {
		t.Errorf("expected no SANs, got %v", pc.SANs)
	}
	if pc.NotAfter.Day() != 23 {
		t.Errorf("notAfter = %v", pc.NotAfter)
	}
}

func TestParseX509RejectsGarbage(t *testing.T) {
	if _, err := ParseX509Output("not a certificate"); err == nil {
		t.Fatal("expected error for garbage")
	}
}

func TestBuildCertInfoDaysLeftAndStatus(t *testing.T) {
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	mk := func(days float64) *ParsedCert {
		return &ParsedCert{
			Subject: "CN=a.local", Issuer: "CN=a.local",
			NotBefore: now.Add(-time.Hour),
			NotAfter:  now.Add(time.Duration(days * 24 * float64(time.Hour))),
			Serial:    "01",
		}
	}
	ci := BuildCertInfo(mk(90), now)
	if ci.Status != StatusValid || ci.DaysLeft < 89 || ci.DaysLeft > 90 {
		t.Errorf("valid: status=%s days=%d", ci.Status, ci.DaysLeft)
	}
	ci = BuildCertInfo(mk(30), now)
	if ci.Status != StatusExpiring || ci.DaysLeft != 30 {
		t.Errorf("expiring boundary: status=%s days=%d", ci.Status, ci.DaysLeft)
	}
	ci = BuildCertInfo(mk(31), now)
	if ci.Status != StatusValid {
		t.Errorf("31 days should be valid, got %s", ci.Status)
	}
	ci = BuildCertInfo(mk(10), now)
	if ci.Status != StatusExpiring || ci.DaysLeft != 10 {
		t.Errorf("expiring: status=%s days=%d", ci.Status, ci.DaysLeft)
	}
	ci = BuildCertInfo(mk(-2), now)
	if ci.Status != StatusExpired || ci.DaysLeft > 0 {
		t.Errorf("expired: status=%s days=%d", ci.Status, ci.DaysLeft)
	}
	if ci.NotAfter != mk(-2).NotAfter.UTC().Format(time.RFC3339) {
		t.Errorf("notAfter RFC3339 = %q", ci.NotAfter)
	}
	st, d := CertStatusFor(now.Add(-time.Second), now)
	if st != StatusExpired || d > 0 {
		t.Errorf("CertStatusFor expired = %s %d", st, d)
	}
}

func TestCertTypeFromIssuer(t *testing.T) {
	cases := []struct {
		issuer, subject, want string
	}{
		{"C=US, O=Let's Encrypt, CN=R3", "CN=example.com", "letsencrypt"},
		{"CN=ssl-test1.local", "CN=ssl-test1.local", "self-signed"},
		{"C=US, O=DigiCert Inc, CN=DigiCert TLS RSA SHA256", "CN=example.com", "custom"},
	}
	for _, c := range cases {
		if got := CertTypeFromIssuer(c.issuer, c.subject); got != c.want {
			t.Errorf("CertTypeFromIssuer(%q)=%q want %q", c.issuer, got, c.want)
		}
	}
}

func TestParseOpenSSLTime(t *testing.T) {
	for _, s := range []string{"Dec 21 05:02:14 2026 GMT", "Dec  1 05:10:55 2026 GMT", "Jan  2 15:04:05 2027 GMT"} {
		if _, err := ParseOpenSSLTime(s); err != nil {
			t.Errorf("ParseOpenSSLTime(%q): %v", s, err)
		}
	}
	if _, err := ParseOpenSSLTime("bogus"); err == nil {
		t.Error("expected error")
	}
}

func TestCNFromSubjectAndDomains(t *testing.T) {
	if cn := CNFromSubject("CN=custom-test.local, O=Foo"); cn != "custom-test.local" {
		t.Errorf("CN = %q", cn)
	}
	domains := ExtractDomainsForCert(&CertInfo{Subject: "CN=x.local", SANs: []string{"x.local", "www.x.local"}})
	if len(domains) != 2 || domains[1] != "www.x.local" {
		t.Errorf("domains = %v", domains)
	}
	domains = ExtractDomainsForCert(&CertInfo{Subject: "CN=onlycn.local", SANs: nil})
	if len(domains) != 1 || domains[0] != "onlycn.local" {
		t.Errorf("cn fallback domains = %v", domains)
	}
}

/* ------------------------------ validation ------------------------------ */

func TestValidateSiteName(t *testing.T) {
	good := []string{"ssl-test1", "a", "site_1", "my.site", "A1-b_c.d"}
	for _, n := range good {
		base, err := ValidateSiteName(scopeSitesAvailable, n)
		if err != nil || base != n {
			t.Errorf("ValidateSiteName(%q) = %q, %v", n, base, err)
		}
	}
	bad := []string{"", "..", "../etc/passwd", "a/b", "a;b", "a b", "a'b", `a"b`, "a`b", "$(id)", "-lead", ".hidden", "a\\b", "a\nb", strings.Repeat("a", 65)}
	for _, n := range bad {
		if _, err := ValidateSiteName(scopeSitesAvailable, n); err == nil {
			t.Errorf("expected invalid name %q", n)
		}
	}
	if _, err := ValidateSiteName("other", "ok"); err == nil {
		t.Error("expected invalid scope error")
	}
	for _, n := range []string{"app", "app.conf", "app.conf.disabled"} {
		base, err := ValidateSiteName(scopeConfD, n)
		if err != nil || base != "app" {
			t.Errorf("conf.d name %q => %q, %v", n, base, err)
		}
	}
}

func TestValidateDomainAndDomains(t *testing.T) {
	good := []string{"example.com", "www.example.com", "a-b.c1.io", "Sub.Example.COM"}
	for _, d := range good {
		if _, err := ValidateDomain(d); err != nil {
			t.Errorf("ValidateDomain(%q): %v", d, err)
		}
	}
	bad := []string{"", "*.example.com", "localhost", "127.0.0.1", "::1", "a b.com", "a;b.com", "-bad.com", "bad-.com", "http://x.com", "a/b.com", "$(id).com", "nodot"}
	for _, d := range bad {
		if _, err := ValidateDomain(d); err == nil {
			t.Errorf("expected invalid domain %q", d)
		}
	}
	ds, err := ValidateDomains([]string{"Example.com, www.example.com", "example.com"})
	if err != nil {
		t.Fatalf("ValidateDomains: %v", err)
	}
	if len(ds) != 2 || ds[0] != "example.com" || ds[1] != "www.example.com" {
		t.Errorf("domains = %v", ds)
	}
	if _, err := ValidateDomains(nil); err == nil {
		t.Error("expected error for empty list")
	}
}

func TestIsReservedDomain(t *testing.T) {
	reserved := []string{"ssl-test1.local", "localhost", "127.0.0.1", "foo.internal", "example.com", "a.test", "plain"}
	for _, d := range reserved {
		if !IsReservedDomain(d) {
			t.Errorf("expected reserved: %s", d)
		}
	}
	public := []string{"example.org", "mysite.io", "blog.example.net"}
	for _, d := range public {
		// example.org/.net are reserved by convention; only mysite.io is public.
		if d == "mysite.io" {
			if IsReservedDomain(d) {
				t.Errorf("expected public: %s", d)
			}
			continue
		}
		if !IsReservedDomain(d) {
			t.Errorf("expected reserved: %s", d)
		}
	}
}

func TestValidateEmail(t *testing.T) {
	if _, err := ValidateEmail("ops@example.com"); err != nil {
		t.Errorf("valid email: %v", err)
	}
	for _, e := range []string{"", "not-an-email", "a@b", "a b@c.com", "a@b.c", "@x.com", "a@.com"} {
		if _, err := ValidateEmail(e); err == nil {
			t.Errorf("expected invalid email %q", e)
		}
	}
}

func TestValidateWebrootAndCertPath(t *testing.T) {
	for _, w := range []string{"/var/www/html", "/srv/site_1/public", "/opt/a-b.c/www"} {
		if _, err := ValidateWebroot(w); err != nil {
			t.Errorf("ValidateWebroot(%q): %v", w, err)
		}
	}
	if w, _ := ValidateWebroot(""); w != "/var/www/html" {
		t.Errorf("default webroot = %q", w)
	}
	for _, w := range []string{"relative/path", "/var/www/../etc", "/var/www/a b", "/var;id", "/a$(id)"} {
		if _, err := ValidateWebroot(w); err == nil {
			t.Errorf("expected invalid webroot %q", w)
		}
	}
	if !ValidateCertPath("/etc/nginx/ssl/site/cert.pem") {
		t.Error("expected valid cert path")
	}
	for _, p := range []string{"", "relative", "/etc/../x", "/a b", "/a;b", "/a'b"} {
		if ValidateCertPath(p) {
			t.Errorf("expected invalid cert path %q", p)
		}
	}
}

func TestShellQuote(t *testing.T) {
	if got := ShellQuote("a'b"); got != `'a'\''b'` {
		t.Errorf("ShellQuote = %q", got)
	}
}

/* ------------------------------ PEM validation ------------------------------ */

func TestPEMValidation(t *testing.T) {
	cert := "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
	key := "-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n"
	rsaKey := "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----\n"
	if err := ValidateCertPEM(cert); err != nil {
		t.Errorf("cert: %v", err)
	}
	if err := ValidateKeyPEM(key); err != nil {
		t.Errorf("key: %v", err)
	}
	if err := ValidateKeyPEM(rsaKey); err != nil {
		t.Errorf("rsa key: %v", err)
	}
	if err := ValidateChainPEM(""); err != nil {
		t.Errorf("empty chain should pass: %v", err)
	}
	if err := ValidateChainPEM(cert); err != nil {
		t.Errorf("chain: %v", err)
	}
	if err := ValidateCertPEM(""); err == nil {
		t.Error("empty cert should fail")
	}
	if err := ValidateCertPEM("hello world"); err == nil {
		t.Error("non-pem should fail")
	}
	if err := ValidateCertPEM(key); err == nil {
		t.Error("key given as cert should fail")
	}
	if err := ValidateKeyPEM(cert); err == nil {
		t.Error("cert given as key should fail")
	}
	if err := ValidateKeyPEM("-----BEGIN ENCRYPTED PRIVATE KEY-----\nabc\n-----END ENCRYPTED PRIVATE KEY-----\n"); err == nil {
		t.Error("encrypted key should fail")
	}
	if err := ValidateCertPEM("-----BEGIN CERTIFICATE-----\n" + strings.Repeat("A", 70*1024) + "\n-----END CERTIFICATE-----\n"); err == nil {
		t.Error("oversized pem should fail")
	}
	if err := ValidateChainPEM("bad"); err == nil {
		t.Error("bad chain should fail")
	}
}

func TestCombineFullchain(t *testing.T) {
	cert := "-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----"
	chain := "-----BEGIN CERTIFICATE-----\nBBB\n-----END CERTIFICATE-----\n"
	fc := CombineFullchain(cert, chain)
	if !strings.HasPrefix(fc, cert+"\n") || !strings.HasSuffix(fc, chain) {
		t.Errorf("fullchain = %q", fc)
	}
	if got := CombineFullchain(cert, ""); got != cert+"\n" {
		t.Errorf("fullchain no chain = %q", got)
	}
}

/* ------------------------------ config rewriting ------------------------------ */

const siteNon80 = `server {
    listen 127.0.0.1:18094;
    server_name ssl-test1.local;

    location / {
        return 200 "nebulasslok";
        add_header Content-Type text/plain;
    }
}
`

func TestEnableSSLConfigNon80Site(t *testing.T) {
	out, err := EnableSSLConfig(siteNon80, SSLConfigParams{
		CertPath: "/etc/nginx/ssl/ssl-test1/cert.pem",
		KeyPath:  "/etc/nginx/ssl/ssl-test1/privkey.pem",
	})
	if err != nil {
		t.Fatalf("EnableSSLConfig: %v", err)
	}
	for _, kw := range []string{
		"listen 127.0.0.1:18094 ssl;",
		"ssl_certificate /etc/nginx/ssl/ssl-test1/cert.pem;",
		"ssl_certificate_key /etc/nginx/ssl/ssl-test1/privkey.pem;",
		"ssl_protocols TLSv1.2 TLSv1.3;",
		"ssl_session_cache shared:NebulaSSL:10m;",
		"ssl_ciphers ",
	} {
		if !strings.Contains(out, kw) {
			t.Errorf("output missing %q:\n%s", kw, out)
		}
	}
	if strings.Contains(out, "error_page 497") && strings.Contains(out, "=301") {
		t.Errorf("forceHttps=false should not add 497 redirect:\n%s", out)
	}
	// Must not add a separate 443 listen for a non-80 port.
	if strings.Contains(out, "listen 443") {
		t.Errorf("unexpected 443 listen:\n%s", out)
	}
	snap := AnalyzeSite(out)
	if !snap.SSLEnabled || snap.CertPath != "/etc/nginx/ssl/ssl-test1/cert.pem" || snap.KeyPath != "/etc/nginx/ssl/ssl-test1/privkey.pem" {
		t.Errorf("snapshot = %+v", snap)
	}
	if snap.ForceHTTPS {
		t.Error("forceHttps should be false")
	}
	if len(snap.Domains) != 1 || snap.Domains[0] != "ssl-test1.local" {
		t.Errorf("domains = %v", snap.Domains)
	}
	if len(snap.ListenPorts) != 1 || snap.ListenPorts[0] != 18094 {
		t.Errorf("ports = %v", snap.ListenPorts)
	}
	// Idempotent re-apply (existing SSL block, replace cert path).
	out2, err := EnableSSLConfig(out, SSLConfigParams{
		CertPath: "/etc/nginx/ssl/newdir/fullchain.pem",
		KeyPath:  "/etc/nginx/ssl/newdir/privkey.pem",
	})
	if err != nil {
		t.Fatalf("re-apply: %v", err)
	}
	if strings.Count(out2, "ssl_certificate ") != 1 || !strings.Contains(out2, "ssl_certificate /etc/nginx/ssl/newdir/fullchain.pem;") {
		t.Errorf("re-apply cert paths wrong:\n%s", out2)
	}
	if strings.Count(out2, "listen 127.0.0.1:18094 ssl;") != 1 {
		t.Errorf("listen duplicated:\n%s", out2)
	}
}

const sitePort80 = `server {
    listen 80;
    listen [::]:80;
    server_name example.com www.example.com;
    root /var/www/example;
    index index.html;

    location / {
        try_files $uri $uri/ =404;
    }
}
`

func TestEnableSSLConfigPort80Site(t *testing.T) {
	out, err := EnableSSLConfig(sitePort80, SSLConfigParams{
		CertPath:   "/etc/nginx/ssl/example/fullchain.pem",
		KeyPath:    "/etc/nginx/ssl/example/privkey.pem",
		ForceHTTPS: true,
	})
	if err != nil {
		t.Fatalf("EnableSSLConfig: %v", err)
	}
	for _, kw := range []string{
		"listen 80;",
		"listen [::]:80;",
		"listen 443 ssl;",
		"listen [::]:443 ssl;",
		"ssl_certificate /etc/nginx/ssl/example/fullchain.pem;",
		"ssl_certificate_key /etc/nginx/ssl/example/privkey.pem;",
		"if ($scheme != https) { return 301 https://$host$request_uri; }",
	} {
		if !strings.Contains(out, kw) {
			t.Errorf("output missing %q:\n%s", kw, out)
		}
	}
	snap := AnalyzeSite(out)
	if !snap.SSLEnabled || !snap.ForceHTTPS {
		t.Errorf("snapshot = %+v", snap)
	}
	if snap.Webroot != "/var/www/example" {
		t.Errorf("webroot = %q", snap.Webroot)
	}
	if len(snap.Domains) != 2 {
		t.Errorf("domains = %v", snap.Domains)
	}
	// Disable force https → if removed, 443 kept.
	off, err := SetForceHTTPSConfig(out, false)
	if err != nil {
		t.Fatalf("SetForceHTTPSConfig(false): %v", err)
	}
	if strings.Contains(off, "$scheme != https") {
		t.Errorf("force redirect not removed:\n%s", off)
	}
	if !strings.Contains(off, "listen 443 ssl;") {
		t.Errorf("443 listen should stay:\n%s", off)
	}
	snapOff := AnalyzeSite(off)
	if snapOff.ForceHTTPS || !snapOff.SSLEnabled {
		t.Errorf("snapOff = %+v", snapOff)
	}
}

func TestForceHTTPSOnNon80Site(t *testing.T) {
	base, err := EnableSSLConfig(siteNon80, SSLConfigParams{
		CertPath: "/etc/nginx/ssl/ssl-test1/cert.pem",
		KeyPath:  "/etc/nginx/ssl/ssl-test1/privkey.pem",
	})
	if err != nil {
		t.Fatal(err)
	}
	on, err := SetForceHTTPSConfig(base, true)
	if err != nil {
		t.Fatalf("enable: %v", err)
	}
	if !strings.Contains(on, "error_page 497 =301 https://$host:$server_port$request_uri;") {
		t.Errorf("missing 497 redirect:\n%s", on)
	}
	if !AnalyzeSite(on).ForceHTTPS {
		t.Error("AnalyzeSite should detect forceHttps")
	}
	// Enabling twice is idempotent.
	on2, err := SetForceHTTPSConfig(on, true)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(on2, "error_page 497") != 1 {
		t.Errorf("duplicate 497:\n%s", on2)
	}
	off, err := SetForceHTTPSConfig(on, false)
	if err != nil {
		t.Fatalf("disable: %v", err)
	}
	if AnalyzeSite(off).ForceHTTPS {
		t.Errorf("forceHttps still true:\n%s", off)
	}
	if !strings.Contains(off, "error_page 497 =200 $uri;") {
		t.Errorf("expected 200 fallback on SSL-only port:\n%s", off)
	}
	// Re-enable after fallback.
	on3, err := SetForceHTTPSConfig(off, true)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(on3, "error_page 497 =301 https://$host:$server_port$request_uri;") || strings.Count(on3, "error_page 497") != 1 {
		t.Errorf("re-enable wrong:\n%s", on3)
	}
}

func TestForceHTTPSRequiresSSL(t *testing.T) {
	if _, err := SetForceHTTPSConfig(siteNon80, true); err == nil {
		t.Error("expected error when site has no SSL")
	}
}

func TestRemoveSSLConfigRestoresOriginal(t *testing.T) {
	// Non-80 site round trip.
	out, err := EnableSSLConfig(siteNon80, SSLConfigParams{
		CertPath: "/etc/nginx/ssl/ssl-test1/cert.pem", KeyPath: "/etc/nginx/ssl/ssl-test1/privkey.pem", ForceHTTPS: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	removed, err := RemoveSSLConfig(out)
	if err != nil {
		t.Fatalf("RemoveSSLConfig: %v", err)
	}
	snap := AnalyzeSite(removed)
	if snap.SSLEnabled || snap.ForceHTTPS {
		t.Errorf("SSL still enabled after remove:\n%s", removed)
	}
	for _, gone := range []string{"ssl_certificate", "ssl_protocols", "ssl_ciphers", "error_page 497", "ssl_session_cache"} {
		if strings.Contains(removed, gone) {
			t.Errorf("removed config still contains %q:\n%s", gone, removed)
		}
	}
	if !strings.Contains(removed, "listen 127.0.0.1:18094;") {
		t.Errorf("listen not restored without ssl:\n%s", removed)
	}
	if strings.Contains(removed, "18094 ssl") {
		t.Errorf("ssl flag still present:\n%s", removed)
	}
	if !strings.Contains(removed, "return 200") || !strings.Contains(removed, "ssl-test1.local") {
		t.Errorf("site body lost:\n%s", removed)
	}

	// Port-80 site round trip: 443 listens removed, 80 kept.
	out80, err := EnableSSLConfig(sitePort80, SSLConfigParams{
		CertPath: "/etc/nginx/ssl/example/fullchain.pem", KeyPath: "/etc/nginx/ssl/example/privkey.pem", ForceHTTPS: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	rem80, err := RemoveSSLConfig(out80)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(rem80, "443") {
		t.Errorf("443 listen not removed:\n%s", rem80)
	}
	if !strings.Contains(rem80, "listen 80;") || !strings.Contains(rem80, "listen [::]:80;") {
		t.Errorf("80 listens lost:\n%s", rem80)
	}
	if AnalyzeSite(rem80).SSLEnabled {
		t.Errorf("still SSL enabled:\n%s", rem80)
	}
}

func TestAnalyzeSiteDetectsForceHTTPSVariants(t *testing.T) {
	cfg := `server {
  listen 443 ssl;
  server_name a.example.com;
  ssl_certificate /etc/nginx/ssl/a/cert.pem;
  ssl_certificate_key /etc/nginx/ssl/a/privkey.pem;
  if ($scheme != https) { return 301 https://$host$request_uri; }
  location / { return 200 ok; }
}
server {
  listen 80;
  server_name a.example.com;
  location / { return 301 https://$host$request_uri; }
}`
	snap := AnalyzeSite(cfg)
	if !snap.SSLEnabled || !snap.ForceHTTPS || snap.CertPath != "/etc/nginx/ssl/a/cert.pem" {
		t.Errorf("snap = %+v", snap)
	}
	// SSL-enabled site via ssl_certificate only, no listen ssl.
	cfg2 := `server { listen 443; server_name b.example.com; ssl_certificate /x/cert.pem; ssl_certificate_key /x/key.pem; }`
	if snap := AnalyzeSite(cfg2); !snap.SSLEnabled {
		t.Errorf("cfg2 snap = %+v", snap)
	}
}

func TestEnableSSLConfigPort80ExplicitIP(t *testing.T) {
	cfg := "server {\n  listen 127.0.0.1:80;\n  server_name ip.local;\n  location / { return 200 ok; }\n}\n"
	out, err := EnableSSLConfig(cfg, SSLConfigParams{CertPath: "/etc/nginx/ssl/ip/cert.pem", KeyPath: "/etc/nginx/ssl/ip/privkey.pem"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "listen 127.0.0.1:443 ssl;") {
		t.Errorf("missing derived 443 listen:\n%s", out)
	}
	if strings.Contains(out, "listen 443 ssl;") {
		t.Errorf("unexpected wildcard 443:\n%s", out)
	}
}

func TestEnableSSLConfigRejectsBadPaths(t *testing.T) {
	if _, err := EnableSSLConfig(siteNon80, SSLConfigParams{CertPath: "/etc/nginx/ssl/x/cert.pem; rm -rf /", KeyPath: "/k"}); err == nil {
		t.Error("expected error for bad path")
	}
	if _, err := EnableSSLConfig("not a config", SSLConfigParams{CertPath: "/a", KeyPath: "/b"}); err == nil {
		t.Error("expected error for no server blocks")
	}
}

/* ------------------------------ store ------------------------------ */

func TestMetaStoreAtomic0600(t *testing.T) {
	dir := t.TempDir()
	st := NewMetaStore(dir)
	if _, err := st.Update("h1", "sites-available", "site1", func(m *CertMeta) {
		m.Domains = []string{"a.example.com"}
		m.Type = "self-signed"
		m.AutoRenew = false
	}); err != nil {
		t.Fatalf("Update: %v", err)
	}
	got, err := st.Get("h1", "sites-available", "site1")
	if err != nil || got == nil || got.Type != "self-signed" || got.Domains[0] != "a.example.com" {
		t.Fatalf("Get = %+v, %v", got, err)
	}
	// Fresh store instance reads from disk.
	st2 := NewMetaStore(dir)
	got2, _ := st2.Get("h1", "sites-available", "site1")
	if got2 == nil || got2.Type != "self-signed" {
		t.Fatalf("persisted Get = %+v", got2)
	}
	// File permissions 0600.
	path := dir + "/nginx-ssl.json"
	if err := checkFileMode(path, 0o600); err != nil {
		t.Errorf("mode: %v", err)
	}
	// No temp files left behind.
	entries, _ := readDirNames(dir)
	for _, e := range entries {
		if strings.HasSuffix(e, ".tmp") {
			t.Errorf("leftover temp file %s", e)
		}
	}
	if err := st.Delete("h1", "sites-available", "site1"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if g, _ := st2.Get("h1", "sites-available", "site1"); g != nil {
		t.Errorf("expected deleted, got %+v", g)
	}
}

/* ------------------------------ helpers for tests ------------------------------ */

type fakeRunner struct {
	calls   []string
	handler func(cmd string, stdin []byte) (sshpkg.ExecResult, error)
}

func (f *fakeRunner) Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error) {
	f.calls = append(f.calls, command)
	if f.handler != nil {
		return f.handler(command, stdin)
	}
	return sshpkg.ExecResult{Code: 0}, nil
}

func testDeps(r Runner, audited *[]map[string]any) Deps {
	return testDepsWithDir(r, audited, testTempDir())
}

func testDepsWithDir(r Runner, audited *[]map[string]any, dir string) Deps {
	return Deps{
		HostCreds: func(id string) (any, error) {
			if id != "h1" {
				return nil, errNotFound("主机不存在")
			}
			return &models.HostRecord{ID: "h1", Name: "test-host", Host: "127.0.0.1"}, nil
		},
		Audit: func(typ, message, hostID, hostName string, meta map[string]any) {
			if audited != nil {
				*audited = append(*audited, meta)
			}
		},
		NewRunner: func(rec *models.HostRecord) (Runner, func(), error) {
			return r, func() {}, nil
		},
		Store: NewMetaStore(dir),
	}
}

func testTempDir() string {
	d, err := os.MkdirTemp("", "ngssl-test-*")
	if err != nil {
		panic(err)
	}
	return d
}

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

const sampleCertOut = `subject=CN = ssl-test1.local
issuer=CN = ssl-test1.local
notBefore=Dec 21 05:02:14 2026 GMT
notAfter=Dec 21 05:02:14 2028 GMT
serial=04D40836F4F4E0A4E2F422169CEC03C19AA83E4E
`

// dumpWith builds a fake dump output containing one site file.
func dumpWith(scope, name, content string, enabled bool) string {
	var b strings.Builder
	b.WriteString("NEBULA_LINKS_BEGIN\n")
	if scope == scopeSitesAvailable && enabled {
		b.WriteString(name + "|/etc/nginx/sites-available/" + name + "\n")
	}
	b.WriteString("NEBULA_LINKS_END\n")
	bn := name
	if scope == scopeConfD {
		bn = name + ".conf"
	}
	b.WriteString("NEBULA_FILE|" + scope + "|" + bn + "|" + itoa(len(content)) + "|1700000000\n")
	b.WriteString(b64(content))
	b.WriteString("\nNEBULA_FILE_END\n")
	return b.String()
}

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

/* ------------------------------ operation tests ------------------------------ */

func TestIssueSelfSignedFlowAndAudit(t *testing.T) {
	var audited []map[string]any
	var lastStdin []byte
	currentConf := siteNon80
	fr := &fakeRunner{}
	fr.handler = func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_LINKS_BEGIN"):
			return sshpkg.ExecResult{Code: 0, Stdout: dumpWith(scopeSitesAvailable, "ssl-test1", currentConf, true)}, nil
		case strings.Contains(cmd, "openssl req -x509"):
			lastStdin = stdin
			currentConf = string(stdin)
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_BACKUP=/etc/nginx/.nebula-backups/x-ssl-test1\nNEBULA_RELOADED=1\nNEBULA_CERT_INFO_B64=" + b64(sampleCertOut) + "\nNEBULA_OK=1\n"}, nil
		case strings.Contains(cmd, "NEBULA_CERT|"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_TEST_RC=0\nNEBULA_CERTBOT=0\nNEBULA_CERT|/etc/nginx/ssl/ssl-test1/cert.pem|OK|" + b64(sampleCertOut) + "\n"}, nil
		case strings.Contains(cmd, "NEBULA_CERTBOT"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_CERTBOT=0\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0}, nil
	}
	h := NewHandlerWithDeps(testDeps(fr, &audited))
	reqBody := `{"hostId":"h1","name":"ssl-test1","scope":"sites-available","domains":["ssl-test1.local"],"method":"self-signed"}`
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/issue", strings.NewReader(reqBody)))
	if rec.Code != 200 {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	var out IssueResult
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("json: %v", err)
	}
	if !out.OK || out.Type != "self-signed" || !out.Tested {
		t.Errorf("out = %+v", out)
	}
	if out.Cert == nil || !strings.Contains(out.Cert.Issuer, "ssl-test1.local") || out.Cert.Status != "valid" {
		t.Errorf("cert = %+v", out.Cert)
	}
	if out.Site == nil || !out.Site.SSL.Enabled || out.Site.SSL.CertPath != "/etc/nginx/ssl/ssl-test1/cert.pem" {
		t.Errorf("site = %+v", out.Site)
	}
	// The stdin config must contain the rewritten site with listen ... ssl.
	if !strings.Contains(string(lastStdin), "listen 127.0.0.1:18094 ssl;") || !strings.Contains(string(lastStdin), "ssl_certificate /etc/nginx/ssl/ssl-test1/cert.pem;") {
		t.Errorf("stdin config wrong:\n%s", lastStdin)
	}
	// Script uses 0700 dir, 0600 key, backup and nginx -t rollback.
	var script string
	for _, c := range fr.calls {
		if strings.Contains(c, "openssl req -x509") {
			script = c
		}
	}
	for _, kw := range []string{"chmod 700", "chmod 600", "BACKUP_DIR=/etc/nginx/.nebula-backups", "nginx -t", "rollback", "systemctl reload nginx", "cp -a --"} {
		if !strings.Contains(script, kw) {
			t.Errorf("self-signed script missing %q", kw)
		}
	}
	if len(audited) == 0 {
		t.Error("expected audit entry")
	}
}

func TestIssueSelfSignedRollbackOnNginxTestFail(t *testing.T) {
	var audited []map[string]any
	fr := &fakeRunner{}
	fr.handler = func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "NEBULA_LINKS_BEGIN") {
			return sshpkg.ExecResult{Code: 0, Stdout: dumpWith(scopeSitesAvailable, "ssl-test1", siteNon80, true)}, nil
		}
		if strings.Contains(cmd, "openssl req -x509") {
			return sshpkg.ExecResult{Code: 11, Stdout: "NEBULA_TEST_FAIL\nNEBULA_TEST_RC=1\nNEBULA_TEST_OUT_B64=" + b64("nginx: [emerg] invalid certificate") + "\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0}, nil
	}
	h := NewHandlerWithDeps(testDeps(fr, &audited))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/issue", strings.NewReader(`{"hostId":"h1","name":"ssl-test1","scope":"sites-available","domains":["ssl-test1.local"],"method":"self-signed"}`)))
	if rec.Code != 400 {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	var m map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &m)
	if !strings.Contains(m["error"].(string), "已回滚") {
		t.Errorf("error = %v", m["error"])
	}
	if !strings.Contains(m["details"].(string), "invalid certificate") {
		t.Errorf("details = %v", m["details"])
	}
	if len(audited) == 0 || audited[len(audited)-1]["ok"] != false {
		t.Errorf("expected failed audit, got %v", audited)
	}
}

func TestIssueWebrootErrors(t *testing.T) {
	fr := &fakeRunner{}
	fr.handler = func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_LINKS_BEGIN"):
			return sshpkg.ExecResult{Code: 0, Stdout: dumpWith(scopeSitesAvailable, "site1", siteNon80, true)}, nil
		case strings.Contains(cmd, "NEBULA_CERTBOT"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_CERTBOT=0\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0}, nil
	}
	h := NewHandlerWithDeps(testDeps(fr, nil))

	// 1. agreeTos missing → 400 Chinese.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/issue", strings.NewReader(`{"hostId":"h1","name":"site1","scope":"sites-available","domains":["www.mysite.io"],"method":"webroot","email":"ops@example.com"}`)))
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "服务条款") {
		t.Errorf("agreeTos: %d %s", rec.Code, rec.Body.String())
	}
	// 2. reserved/local domain → 400 中文 hint self-signed.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/issue", strings.NewReader(`{"hostId":"h1","name":"site1","scope":"sites-available","domains":["site1.local"],"method":"webroot","email":"ops@example.com","agreeTos":true}`)))
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "自签") {
		t.Errorf("reserved domain: %d %s", rec.Code, rec.Body.String())
	}
	// 3. public domain, certbot missing → 400 「未安装 certbot」.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/issue", strings.NewReader(`{"hostId":"h1","name":"site1","scope":"sites-available","domains":["www.mysite.io"],"method":"webroot","email":"ops@example.com","agreeTos":true}`)))
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "未安装 certbot") {
		t.Errorf("certbot missing: %d %s", rec.Code, rec.Body.String())
	}
	// 4. invalid email → 400.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/issue", strings.NewReader(`{"hostId":"h1","name":"site1","scope":"sites-available","domains":["www.mysite.io"],"method":"webroot","email":"bad","agreeTos":true}`)))
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "邮箱") {
		t.Errorf("bad email: %d %s", rec.Code, rec.Body.String())
	}
	// 5. dns-manual → 400 中文.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/issue", strings.NewReader(`{"hostId":"h1","name":"site1","scope":"sites-available","domains":["www.mysite.io"],"method":"dns-manual"}`)))
	if rec.Code != 400 {
		t.Errorf("dns-manual: %d %s", rec.Code, rec.Body.String())
	}
}

func TestIssueWebrootCertbotFailureFriendlyError(t *testing.T) {
	fr := &fakeRunner{}
	fr.handler = func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_LINKS_BEGIN"):
			return sshpkg.ExecResult{Code: 0, Stdout: dumpWith(scopeSitesAvailable, "site1", siteNon80, true)}, nil
		case strings.Contains(cmd, "certbot certonly"):
			out := "Challenge failed for domain www.mysite.io\nDetail: Invalid response ... NXDOMAIN looking up A record"
			return sshpkg.ExecResult{Code: 33, Stdout: "NEBULA_CERTBOT_RC=1\nNEBULA_OUT_B64=" + b64(out) + "\nNEBULA_CERTBOT_FAIL\n"}, nil
		case strings.Contains(cmd, "NEBULA_CERTBOT"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_CERTBOT=1\nNEBULA_CERTBOT_VERSION_B64=" + b64("certbot 1.21.0") + "\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0}, nil
	}
	h := NewHandlerWithDeps(testDeps(fr, nil))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/issue", strings.NewReader(`{"hostId":"h1","name":"site1","scope":"sites-available","domains":["www.mysite.io"],"method":"webroot","email":"ops@example.com","agreeTos":true,"webroot":"/var/www/html"}`)))
	if rec.Code != 400 {
		t.Fatalf("status=%d %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "HTTP-01") {
		t.Errorf("expected friendly DNS/HTTP-01 hint: %s", rec.Body.String())
	}
	// Verify the certbot command uses webroot + agree-tos + non-interactive.
	for _, c := range fr.calls {
		if strings.Contains(c, "certbot certonly") {
			for _, kw := range []string{"--non-interactive", "--agree-tos", "--webroot -w \"$WEBROOT\"", "WEBROOT='/var/www/html'", "CERT_NAME='www.mysite.io'", "-d 'www.mysite.io'", "--cert-name \"$CERT_NAME\""} {
				if !strings.Contains(c, kw) {
					t.Errorf("certbot cmd missing %q: %s", kw, c)
				}
			}
		}
	}
}

func TestUploadCertKeyMatchAndSecretNotLeaked(t *testing.T) {
	var audited []map[string]any
	const secretKey = "-----BEGIN PRIVATE KEY-----\nSECRETKEYMATERIAL\n-----END PRIVATE KEY-----\n"
	fr := &fakeRunner{}
	fr.handler = func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_LINKS_BEGIN"):
			return sshpkg.ExecResult{Code: 0, Stdout: dumpWith(scopeSitesAvailable, "ssl-test2", siteNon80, true)}, nil
		case strings.Contains(cmd, "NEBULA_BAD_CERT"):
			// First call: mismatched pair.
			if len(fr.calls) <= 2 {
				return sshpkg.ExecResult{Code: 22, Stdout: "NEBULA_KEY_MISMATCH\n"}, nil
			}
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_CERT_INFO_B64=" + b64(sampleCertOut) + "\nNEBULA_BACKUP=/b\nNEBULA_RELOADED=1\nNEBULA_OK=1\n"}, nil
		case strings.Contains(cmd, "NEBULA_CERT|"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_TEST_RC=0\nNEBULA_CERTBOT=0\nNEBULA_CERT|/etc/nginx/ssl/ssl-test2/fullchain.pem|OK|" + b64(sampleCertOut) + "\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0}, nil
	}
	h := NewHandlerWithDeps(testDeps(fr, &audited))
	certPEM := "-----BEGIN CERTIFICATE-----\nCERTDATA\n-----END CERTIFICATE-----\n"
	body := `{"hostId":"h1","name":"ssl-test2","scope":"sites-available","certPem":"` + strings.ReplaceAll(certPEM, "\n", `\n`) + `","keyPem":"` + strings.ReplaceAll(secretKey, "\n", `\n`) + `"}`
	// 1. mismatch → 400.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/cert", strings.NewReader(body)))
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "不匹配") {
		t.Fatalf("mismatch: %d %s", rec.Code, rec.Body.String())
	}
	// 2. invalid PEM → 400 Chinese.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/cert", strings.NewReader(`{"hostId":"h1","name":"ssl-test2","scope":"sites-available","certPem":"garbage","keyPem":"`+strings.ReplaceAll(secretKey, "\n", `\n`)+`"}`)))
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "PEM") {
		t.Fatalf("invalid pem: %d %s", rec.Code, rec.Body.String())
	}
	// 3. success → 200 type custom; response and audit must not contain key material.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/cert", strings.NewReader(body)))
	if rec.Code != 200 {
		t.Fatalf("upload: %d %s", rec.Code, rec.Body.String())
	}
	var out IssueResult
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if !out.OK || out.Type != "custom" {
		t.Errorf("out = %+v", out)
	}
	if strings.Contains(rec.Body.String(), "SECRETKEYMATERIAL") {
		t.Error("private key leaked in response")
	}
	for _, meta := range audited {
		jb, _ := json.Marshal(meta)
		if strings.Contains(string(jb), "SECRETKEYMATERIAL") || strings.Contains(string(jb), "keyPem") {
			t.Errorf("private key leaked in audit meta: %s", jb)
		}
	}
	// Verify the upload script enforces key match, 0600 key, backup, nginx -t.
	var script string
	for _, c := range fr.calls {
		if strings.Contains(c, "NEBULA_BAD_CERT") {
			script = c
		}
	}
	for _, kw := range []string{"openssl x509 -in", "openssl pkey -in", "-pubkey -noout", "-pubout", "install -m 600", "BACKUP_DIR=/etc/nginx/.nebula-backups", "nginx -t", "rollback"} {
		if !strings.Contains(script, kw) {
			t.Errorf("upload script missing %q", kw)
		}
	}
}

func TestRenewSelfSignedReturnsChineseError(t *testing.T) {
	sslSite := "server {\n  listen 127.0.0.1:18094 ssl;\n  server_name ssl-test1.local;\n  ssl_certificate /etc/nginx/ssl/ssl-test1/cert.pem;\n  ssl_certificate_key /etc/nginx/ssl/ssl-test1/privkey.pem;\n  location / { return 200 ok; }\n}\n"
	fr := &fakeRunner{}
	fr.handler = func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "NEBULA_LINKS_BEGIN") {
			return sshpkg.ExecResult{Code: 0, Stdout: dumpWith(scopeSitesAvailable, "ssl-test1", sslSite, true)}, nil
		}
		if strings.Contains(cmd, "NEBULA_CERT|") {
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_TEST_RC=0\nNEBULA_CERTBOT=0\nNEBULA_CERT|/etc/nginx/ssl/ssl-test1/cert.pem|OK|" + b64(sampleCertOut) + "\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0}, nil
	}
	h := NewHandlerWithDeps(testDeps(fr, nil))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/renew", strings.NewReader(`{"hostId":"h1","name":"ssl-test1","scope":"sites-available"}`)))
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "不支持自动续期") {
		t.Errorf("renew self-signed: %d %s", rec.Code, rec.Body.String())
	}
}

func TestOverviewSummaryAndCounts(t *testing.T) {
	now := time.Now().UTC()
	soon := now.Add(10 * 24 * time.Hour).Format("Jan _2 15:04:05 2006 MST")
	expired := now.Add(-48 * time.Hour).Format("Jan _2 15:04:05 2006 MST")
	valid := now.Add(120 * 24 * time.Hour).Format("Jan _2 15:04:05 2006 MST")
	mkCert := func(notAfter string) string {
		return "subject=CN = x.local\nissuer=CN = x.local\nnotBefore=Dec 1 00:00:00 2026 GMT\nnotAfter=" + notAfter + "\nserial=01\n"
	}
	siteA := "server {\n listen 127.0.0.1:18094 ssl;\n server_name a.local;\n ssl_certificate /etc/nginx/ssl/a/cert.pem;\n ssl_certificate_key /etc/nginx/ssl/a/privkey.pem;\n location / { return 200 ok; }\n}\n"
	siteB := "server {\n listen 127.0.0.1:18095 ssl;\n server_name b.local;\n ssl_certificate /etc/nginx/ssl/b/cert.pem;\n ssl_certificate_key /etc/nginx/ssl/b/privkey.pem;\n location / { return 200 ok; }\n}\n"
	siteC := "server {\n listen 127.0.0.1:18096;\n server_name c.local;\n location / { return 200 ok; }\n}\n"
	dump := dumpWith(scopeSitesAvailable, "a", siteA, true) + dumpWith(scopeSitesAvailable, "b", siteB, true) + dumpWith(scopeSitesAvailable, "c", siteC, true)
	fr := &fakeRunner{}
	fr.handler = func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "NEBULA_LINKS_BEGIN") {
			return sshpkg.ExecResult{Code: 0, Stdout: dump}, nil
		}
		return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_TEST_RC=0\nNEBULA_CERTBOT=1\nNEBULA_CERTBOT_VERSION_B64=" + b64("certbot 1.21.0") + "\nNEBULA_TIMER_ENABLED=enabled\nNEBULA_TIMER_ACTIVE=active\nNEBULA_ACME=0\n" +
			"NEBULA_CERT|/etc/nginx/ssl/a/cert.pem|OK|" + b64(mkCert(expired)) + "\n" +
			"NEBULA_CERT|/etc/nginx/ssl/b/cert.pem|OK|" + b64(mkCert(soon)) + "\n"}, nil
	}
	// Third site cert missing.
	h := NewHandlerWithDeps(testDeps(fr, nil))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/overview?hostId=h1", nil))
	if rec.Code != 200 {
		t.Fatalf("status=%d %s", rec.Code, rec.Body.String())
	}
	var ov OverviewResult
	if err := json.Unmarshal(rec.Body.Bytes(), &ov); err != nil {
		t.Fatalf("json: %v", err)
	}
	if ov.Summary.Total != 3 || ov.Summary.HTTPSSites != 2 || ov.Summary.NoSSL != 1 || ov.Summary.Expired != 1 || ov.Summary.ExpiringSoon != 1 {
		t.Errorf("summary = %+v", ov.Summary)
	}
	if !ov.Certbot.Installed || ov.Certbot.Version != "certbot 1.21.0" || !ov.Certbot.AutoRenewTimer {
		t.Errorf("certbot = %+v", ov.Certbot)
	}
	if ov.NginxTestOK == nil || !*ov.NginxTestOK {
		t.Errorf("nginxTestOk = %v", ov.NginxTestOK)
	}
	find := func(name string) *OverviewSite {
		for i := range ov.Sites {
			if ov.Sites[i].Name == name {
				return &ov.Sites[i]
			}
		}
		return nil
	}
	if s := find("c"); s == nil || s.SSL.Enabled || s.SSL.Status != "no-ssl" {
		t.Errorf("site c = %+v", s)
	}
	if s := find("a"); s == nil || s.SSL.Status != StatusExpired || s.SSL.Cert == nil {
		t.Errorf("site a = %+v", s)
	}
	if s := find("b"); s == nil || s.SSL.Status != StatusExpiring || s.SSL.Cert.DaysLeft < 9 || s.SSL.Cert.DaysLeft > 10 {
		t.Errorf("site b = %+v", s)
	}
	_ = valid
}

func TestOverviewMissingCertAndCertbotAbsent(t *testing.T) {
	site := "server { listen 443 ssl; server_name m.local; ssl_certificate /etc/nginx/ssl/m/cert.pem; ssl_certificate_key /etc/nginx/ssl/m/privkey.pem; location / { return 200 ok; } }\n"
	fr := &fakeRunner{}
	fr.handler = func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "NEBULA_LINKS_BEGIN") {
			return sshpkg.ExecResult{Code: 1, Stdout: dumpWith(scopeSitesAvailable, "m", site, false)}, nil
		}
		return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_TEST_RC=0\nNEBULA_CERTBOT=0\nNEBULA_TIMER_ENABLED=unknown\nNEBULA_TIMER_ACTIVE=unknown\nNEBULA_CERT|/etc/nginx/ssl/m/cert.pem|MISSING\n"}, nil
	}
	h := NewHandlerWithDeps(testDeps(fr, nil))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/overview?hostId=h1", nil))
	if rec.Code != 200 {
		t.Fatalf("status=%d %s", rec.Code, rec.Body.String())
	}
	var ov OverviewResult
	_ = json.Unmarshal(rec.Body.Bytes(), &ov)
	if len(ov.Sites) != 1 {
		t.Fatalf("sites = %+v", ov.Sites)
	}
	s := ov.Sites[0]
	if s.Enabled {
		t.Error("site should be disabled")
	}
	if s.SSL.Status != StatusError || s.SSL.Error == "" || s.SSL.Cert == nil || !strings.Contains(s.SSL.Cert.Error, "不存在") {
		t.Errorf("ssl = %+v cert=%+v", s.SSL, s.SSL.Cert)
	}
	if ov.Summary.Errors != 1 || ov.Certbot.Installed {
		t.Errorf("summary=%+v certbot=%+v", ov.Summary, ov.Certbot)
	}
}

func TestRemoveSSLCallsApplyAndDeletesDirFlag(t *testing.T) {
	var audited []map[string]any
	site := "server {\n  listen 127.0.0.1:18094 ssl;\n  server_name r.local;\n  ssl_certificate /etc/nginx/ssl/r/cert.pem;\n  ssl_certificate_key /etc/nginx/ssl/r/privkey.pem;\n  error_page 497 =301 https://$host:$server_port$request_uri;\n  location / { return 200 ok; }\n}\n"
	var appliedConf, applyScript string
	fr := &fakeRunner{}
	fr.handler = func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_LINKS_BEGIN"):
			return sshpkg.ExecResult{Code: 0, Stdout: dumpWith(scopeSitesAvailable, "r", site, true)}, nil
		case strings.Contains(cmd, "NEBULA_CERT|"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_TEST_RC=0\nNEBULA_CERTBOT=1\nNEBULA_TIMER_ENABLED=enabled\nNEBULA_TIMER_ACTIVE=active\nNEBULA_CERT|/etc/nginx/ssl/r/cert.pem|OK|" + b64(sampleCertOut) + "\n"}, nil
		case strings.Contains(cmd, "REMOVE_DIR="):
			appliedConf = string(stdin)
			applyScript = cmd
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_BACKUP=/b\nNEBULA_RELOADED=1\nNEBULA_DIR_REMOVED=1\nNEBULA_OK=1\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0}, nil
	}
	h := NewHandlerWithDeps(testDeps(fr, &audited))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/remove", strings.NewReader(`{"hostId":"h1","name":"r","scope":"sites-available","deleteFiles":true}`)))
	if rec.Code != 200 {
		t.Fatalf("status=%d %s", rec.Code, rec.Body.String())
	}
	var out RemoveResult
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if !out.OK || !out.DirRemoved || out.FilesDir != "/etc/nginx/ssl/r" {
		t.Errorf("out = %+v", out)
	}
	if strings.Contains(appliedConf, "ssl_certificate") || strings.Contains(appliedConf, "ssl;") {
		t.Errorf("applied config still has ssl:\n%s", appliedConf)
	}
	if !strings.Contains(appliedConf, "listen 127.0.0.1:18094;") {
		t.Errorf("applied config listen wrong:\n%s", appliedConf)
	}
	if !strings.Contains(applyScript, "REMOVE_DIR='/etc/nginx/ssl/r'") {
		t.Errorf("script missing remove dir: %s", applyScript)
	}
	// Remove on non-SSL site → 400.
	sitePlain := "server { listen 127.0.0.1:18099; server_name p.local; location / { return 200 ok; } }\n"
	fr2 := &fakeRunner{handler: func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 0, Stdout: dumpWith(scopeSitesAvailable, "p", sitePlain, true)}, nil
	}}
	h2 := NewHandlerWithDeps(testDeps(fr2, nil))
	rec = httptest.NewRecorder()
	h2.ServeHTTP(rec, httptest.NewRequest("POST", "/remove", strings.NewReader(`{"hostId":"h1","name":"p","scope":"sites-available"}`)))
	if rec.Code != 400 {
		t.Errorf("remove non-ssl: %d %s", rec.Code, rec.Body.String())
	}
}

func TestAutoRenewWithoutCertbot(t *testing.T) {
	site := "server {\n  listen 127.0.0.1:18094 ssl;\n  server_name ar.local;\n  ssl_certificate /etc/nginx/ssl/ar/cert.pem;\n  ssl_certificate_key /etc/nginx/ssl/ar/privkey.pem;\n  location / { return 200 ok; }\n}\n"
	fr := &fakeRunner{}
	fr.handler = func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_LINKS_BEGIN"):
			return sshpkg.ExecResult{Code: 0, Stdout: dumpWith(scopeSitesAvailable, "ar", site, true)}, nil
		case strings.Contains(cmd, "NEBULA_CERTBOT_MISSING"):
			return sshpkg.ExecResult{Code: 32, Stdout: "NEBULA_CERTBOT_MISSING\n"}, nil
		case strings.Contains(cmd, "NEBULA_CERT|"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_TEST_RC=0\nNEBULA_CERTBOT=0\nNEBULA_CERT|/etc/nginx/ssl/ar/cert.pem|OK|" + b64(sampleCertOut) + "\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0}, nil
	}
	h := NewHandlerWithDeps(testDeps(fr, nil))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/auto-renew", strings.NewReader(`{"hostId":"h1","name":"ar","scope":"sites-available","enabled":true}`)))
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "未安装 certbot") {
		t.Errorf("auto-renew: %d %s", rec.Code, rec.Body.String())
	}
}

func TestHandlerValidationAndErrors(t *testing.T) {
	fr := &fakeRunner{}
	h := NewHandlerWithDeps(testDeps(fr, nil))
	cases := []struct {
		method, path, body string
		want               int
		contains           string
	}{
		{"GET", "/overview", "", 400, "hostId"},
		{"GET", "/overview?hostId=nope", "", 404, "不存在"},
		{"POST", "/issue", `{"hostId":"h1","name":"../x","domains":["a.com"]}`, 400, "站点名称"},
		{"POST", "/issue", `{"hostId":"h1","name":"ok","scope":"sites-available","domains":["127.0.0.1"]}`, 400, "IP"},
		{"POST", "/issue", `{"hostId":"h1","name":"ok","domains":[]}`, 400, "域名"},
		{"POST", "/force-https", `{"hostId":"h1","name":"ok"}`, 400, "enabled"},
		{"POST", "/renew", `{}`, 400, "hostId"},
		{"GET", "/unknown", "", 404, "接口不存在"},
		{"POST", "/issue", `not-json`, 400, "JSON"},
	}
	for _, c := range cases {
		var req *http.Request
		if c.body != "" {
			req = httptest.NewRequest(c.method, c.path, strings.NewReader(c.body))
		} else {
			req = httptest.NewRequest(c.method, c.path, nil)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != c.want || !strings.Contains(rec.Body.String(), c.contains) {
			t.Errorf("%s %s => %d %s (want %d contains %q)", c.method, c.path, rec.Code, rec.Body.String(), c.want, c.contains)
		}
	}
}

func TestIndexAndPluginManifest(t *testing.T) {
	h := NewHandlerWithDeps(Deps{})
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/", nil))
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "nginx-ssl") {
		t.Errorf("index: %d %s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("Cache-Control = %q", rec.Header().Get("Cache-Control"))
	}
}

func checkFileMode(path string, want os.FileMode) error {
	fi, err := os.Stat(path)
	if err != nil {
		return err
	}
	if fi.Mode().Perm() != want {
		return fmt.Errorf("mode=%o want %o", fi.Mode().Perm(), want)
	}
	return nil
}

func readDirNames(dir string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(entries))
	for _, e := range entries {
		out = append(out, e.Name())
	}
	return out, nil
}

func TestForceHTTPSEndpointAndRollback(t *testing.T) {
	site := "server {\n  listen 127.0.0.1:18094 ssl;\n  server_name f.local;\n  ssl_certificate /etc/nginx/ssl/f/cert.pem;\n  ssl_certificate_key /etc/nginx/ssl/f/privkey.pem;\n  error_page 497 =200 $uri;\n  location / { return 200 ok; }\n}\n"
	cur := site
	var audited []map[string]any
	fr := &fakeRunner{}
	fr.handler = func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_LINKS_BEGIN"):
			return sshpkg.ExecResult{Code: 0, Stdout: dumpWith(scopeSitesAvailable, "f", cur, true)}, nil
		case strings.Contains(cmd, "REMOVE_DIR="):
			if strings.Contains(string(stdin), "=301") {
				// Simulate nginx -t failure on the rewrite.
				return sshpkg.ExecResult{Code: 11, Stdout: "NEBULA_TEST_FAIL\nNEBULA_TEST_OUT_B64=" + b64("nginx: [emerg] boom") + "\n"}, nil
			}
			cur = string(stdin)
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_BACKUP=/b\nNEBULA_RELOADED=1\nNEBULA_OK=1\n"}, nil
		case strings.Contains(cmd, "NEBULA_CERT|"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_TEST_RC=0\nNEBULA_CERTBOT=1\nNEBULA_TIMER_ENABLED=enabled\nNEBULA_TIMER_ACTIVE=active\nNEBULA_CERT|/etc/nginx/ssl/f/cert.pem|OK|" + b64(sampleCertOut) + "\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0}, nil
	}
	h := NewHandlerWithDeps(testDeps(fr, &audited))

	// Enabling force-https fails nginx -t → 400 已回滚, config unchanged.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/force-https", strings.NewReader(`{"hostId":"h1","name":"f","scope":"sites-available","enabled":true}`)))
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "已回滚") || !strings.Contains(rec.Body.String(), "boom") {
		t.Fatalf("rollback: %d %s", rec.Code, rec.Body.String())
	}
	if cur != site {
		t.Errorf("config mutated despite rollback")
	}
	if len(audited) == 0 || audited[len(audited)-1]["ok"] != false {
		t.Errorf("expected failure audit, got %v", audited)
	}
	// Disabling succeeds (uses 200 fallback, no 301 in config).
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/disable", strings.NewReader(`{"hostId":"h1","name":"f","scope":"sites-available"}`)))
	if rec.Code != 200 {
		t.Fatalf("disable: %d %s", rec.Code, rec.Body.String())
	}
	if AnalyzeSite(cur).ForceHTTPS {
		t.Errorf("force https still detected:\n%s", cur)
	}
}

func TestAutoRenewWithCertbotSuccess(t *testing.T) {
	site := "server {\n  listen 127.0.0.1:18094 ssl;\n  server_name ar.local;\n  ssl_certificate /etc/nginx/ssl/ar/cert.pem;\n  ssl_certificate_key /etc/nginx/ssl/ar/privkey.pem;\n  location / { return 200 ok; }\n}\n"
	fr := &fakeRunner{}
	fr.handler = func(cmd string, stdin []byte) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "NEBULA_LINKS_BEGIN"):
			return sshpkg.ExecResult{Code: 0, Stdout: dumpWith(scopeSitesAvailable, "ar", site, true)}, nil
		case strings.Contains(cmd, "systemctl enable --now certbot.timer"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_RC=0\nNEBULA_OUT_B64=" + b64("Created symlink") + "\nNEBULA_TIMER_ENABLED=enabled\nNEBULA_TIMER_ACTIVE=active\nNEBULA_OK=1\n"}, nil
		case strings.Contains(cmd, "NEBULA_CERT|"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_TEST_RC=0\nNEBULA_CERTBOT=1\nNEBULA_TIMER_ENABLED=enabled\nNEBULA_TIMER_ACTIVE=active\nNEBULA_CERT|/etc/nginx/ssl/ar/cert.pem|OK|" + b64(sampleCertOut) + "\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0}, nil
	}
	h := NewHandlerWithDeps(testDeps(fr, nil))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/auto-renew", strings.NewReader(`{"hostId":"h1","name":"ar","scope":"sites-available","enabled":true}`)))
	if rec.Code != 200 {
		t.Fatalf("auto-renew: %d %s", rec.Code, rec.Body.String())
	}
	var out AutoRenewResult
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if !out.OK || !out.Enabled || out.TimerEnabled != "enabled" || out.TimerActive != "active" {
		t.Errorf("out = %+v", out)
	}
}
