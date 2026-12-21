package plugins

import (
	"context"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
)

// TestMain opts the pre-existing package tests into private URL downloads for
// their local httptest servers (TestSamplesAndURLInstall). The SSRF tests below
// explicitly clear NEBULA_PLUGIN_ALLOW_PRIVATE_URL with t.Setenv so the strict
// policy is always exercised.
func TestMain(m *testing.M) {
	if _, ok := os.LookupEnv("NEBULA_PLUGIN_ALLOW_PRIVATE_URL"); !ok {
		_ = os.Setenv("NEBULA_PLUGIN_ALLOW_PRIVATE_URL", "1")
	}
	os.Exit(m.Run())
}

func TestIsBlockedIP(t *testing.T) {
	blocked := []string{
		"127.0.0.1", "127.255.255.254", "10.0.0.1", "10.255.255.255",
		"172.16.0.1", "172.31.255.255", "192.168.0.1", "169.254.169.254",
		"0.0.0.0", "0.1.2.3", "255.255.255.255", "224.0.0.1",
		"100.64.0.1", "100.64.0.0", "100.127.255.255",
		"::1", "::", "fd00::1", "fc00::1", "fe80::1", "ff02::1",
		"::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:169.254.169.254",
	}
	for _, s := range blocked {
		ip := net.ParseIP(s)
		if ip == nil {
			t.Fatalf("bad test IP %q", s)
		}
		if !isBlockedIP(ip) {
			t.Errorf("isBlockedIP(%s) = false, want true", s)
		}
	}
	allowed := []string{
		"8.8.8.8", "1.1.1.1", "172.15.255.255", "172.32.0.1",
		"100.63.255.255", "100.128.0.0", "2001:4860:4860::8888", "2606:4700:4700::1111",
	}
	for _, s := range allowed {
		ip := net.ParseIP(s)
		if ip == nil {
			t.Fatalf("bad test IP %q", s)
		}
		if isBlockedIP(ip) {
			t.Errorf("isBlockedIP(%s) = true, want false", s)
		}
	}
	if !isBlockedIP(nil) {
		t.Error("isBlockedIP(nil) = false, want true")
	}
	if !isBlockedIP(net.IP{}) {
		t.Error("isBlockedIP(empty) = false, want true")
	}
}

func TestValidateDownloadHost(t *testing.T) {
	t.Setenv("NEBULA_PLUGIN_ALLOW_PRIVATE_URL", "")
	ctx := context.Background()
	const wantMsg = "插件下载地址不允许访问内网/本机地址（如需允许请设置 NEBULA_PLUGIN_ALLOW_PRIVATE_URL=1）"

	cases := []struct {
		host    string
		blocked bool
	}{
		{"127.0.0.1", true},
		{"127.0.0.1:8080", true},
		{"10.0.0.1", true},
		{"10.0.0.1:443", true},
		{"169.254.169.254", true},
		{"100.64.0.1", true},
		{"192.168.1.10:3128", true},
		{"0.0.0.0", true},
		{"::1", true},
		{"[::1]", true},
		{"[::1]:8080", true},
		{"fd00::1", true},
		{"[fd12:3456::1]:443", true},
		{"::ffff:127.0.0.1", true},
		{"localhost", true},
		{"localhost:8080", true},
		{"8.8.8.8", false},
		{"8.8.8.8:443", false},
		{"2001:4860:4860::8888", false},
		{"[2001:4860:4860::8888]:443", false},
	}
	for _, tc := range cases {
		err := validateDownloadHost(ctx, tc.host)
		if tc.blocked {
			if err == nil {
				t.Errorf("validateDownloadHost(%q) = nil, want blocked", tc.host)
				continue
			}
			if !strings.Contains(err.Error(), wantMsg) {
				t.Errorf("validateDownloadHost(%q) error = %q, want %q", tc.host, err.Error(), wantMsg)
			}
			if StatusOf(err) != 400 {
				t.Errorf("validateDownloadHost(%q) status = %d, want 400", tc.host, StatusOf(err))
			}
		} else if err != nil {
			t.Errorf("validateDownloadHost(%q) unexpected error: %v", tc.host, err)
		}
	}

	// Explicit opt-in allows private/loopback literals.
	t.Setenv("NEBULA_PLUGIN_ALLOW_PRIVATE_URL", "1")
	for _, host := range []string{"127.0.0.1", "10.0.0.1", "169.254.169.254", "::1", "fd00::1", "100.64.0.1"} {
		if err := validateDownloadHost(ctx, host); err != nil {
			t.Errorf("with allow env, validateDownloadHost(%q) = %v, want nil", host, err)
		}
	}
}

func TestDownloadZipBlocksPrivateAndBadScheme(t *testing.T) {
	t.Setenv("NEBULA_PLUGIN_ALLOW_PRIVATE_URL", "")
	for _, raw := range []string{
		"http://127.0.0.1:1/x.zip",
		"http://10.0.0.1/x.zip",
		"http://169.254.169.254/latest/meta-data/",
		"http://[::1]:1/x.zip",
		"http://localhost/x.zip",
	} {
		_, err := DownloadZip(raw)
		if err == nil {
			t.Errorf("DownloadZip(%q) succeeded, want blocked", raw)
			continue
		}
		if !strings.Contains(err.Error(), "不允许访问内网/本机地址") {
			t.Errorf("DownloadZip(%q) error = %q, want SSRF block message", raw, err)
		}
		if StatusOf(err) != 400 {
			t.Errorf("DownloadZip(%q) status = %d, want 400", raw, StatusOf(err))
		}
	}
	for _, raw := range []string{"file:///etc/passwd", "ftp://8.8.8.8/x.zip", "gopher://8.8.8.8/"} {
		_, err := DownloadZip(raw)
		if err == nil || StatusOf(err) != 400 {
			t.Errorf("DownloadZip(%q) = %v, want 400", raw, err)
		}
	}
	// Redirect targets are validated too.
	via := []*http.Request{{Method: http.MethodGet}}
	for _, target := range []string{"http://127.0.0.1/x.zip", "http://169.254.169.254/x.zip", "http://[::1]/x.zip", "file:///etc/passwd", "ftp://8.8.8.8/x"} {
		u, perr := url.Parse(target)
		if perr != nil {
			t.Fatalf("parse %q: %v", target, perr)
		}
		req := &http.Request{Method: http.MethodGet, URL: u, Header: http.Header{}}
		if err := urlClient.CheckRedirect(req, via); err == nil {
			t.Errorf("CheckRedirect(%q) = nil, want error", target)
		}
	}
	// A public IP redirect target passes the redirect validator.
	u, _ := url.Parse("https://8.8.8.8/x.zip")
	if err := urlClient.CheckRedirect(&http.Request{Method: http.MethodGet, URL: u}, via); err != nil {
		t.Errorf("CheckRedirect(8.8.8.8) unexpected error: %v", err)
	}
}

func TestZipEntryLimit(t *testing.T) {
	if MaxZipEntries != 2000 {
		t.Fatalf("MaxZipEntries = %d, want 2000", MaxZipEntries)
	}
	build := func(extra int) []byte {
		files := map[string]string{"plugin.json": validManifest, "ui/index.html": "<html></html>"}
		for i := 0; i < extra; i++ {
			files["files/f"+strconv.Itoa(i)+".txt"] = "x"
		}
		return zipBytes(t, files)
	}
	// 2000 entries exactly: passes safety inspection.
	if _, _, err := inspectZip(build(1998), false); err != nil {
		t.Fatalf("2000-entry zip should pass, got: %v", err)
	}
	// 2001 entries: rejected with the entry-count message.
	_, _, err := inspectZip(build(1999), false)
	if err == nil {
		t.Fatal("2001-entry zip should be rejected")
	}
	if !strings.Contains(err.Error(), "文件数量过多（最多 2000 个）") {
		t.Fatalf("unexpected error: %v", err)
	}
	if StatusOf(err) != 400 {
		t.Fatalf("status = %d, want 400", StatusOf(err))
	}
}
