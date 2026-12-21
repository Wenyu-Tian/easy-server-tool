package servershield

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func httptestRecorder() *httptest.ResponseRecorder { return httptest.NewRecorder() }

func httptestGET(path string) *http.Request {
	return httptest.NewRequest(http.MethodGet, path, nil)
}

func TestFakeRootPathMapping(t *testing.T) {
	tdb := newTestDB(t)
	root := t.TempDir()
	app := newTestApp(t, tdb, root)

	if got := app.hostPath("/etc/ssh/sshd_config"); got != filepath.Join(root, "etc/ssh/sshd_config") {
		t.Fatalf("hostPath = %q", got)
	}
	if got := app.hostPath("/"); got != root {
		t.Fatalf("hostPath(/) = %q", got)
	}
	// Writing through writeHostFileAtomic lands under the fake root, not /etc.
	target := filepath.Join(root, "etc/os-release")
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("PRETTY_NAME=\"Ubuntu 22.04 LTS\"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	data, err := app.readHostFile("/etc/os-release")
	if err != nil {
		t.Fatalf("readHostFile: %v", err)
	}
	if !strings.Contains(string(data), "Ubuntu 22.04") {
		t.Fatalf("unexpected content: %q", data)
	}
	info := app.osInfo()
	if info.Distro != "Ubuntu 22.04 LTS" {
		t.Errorf("Distro = %q, want Ubuntu 22.04 LTS", info.Distro)
	}
	if info.GOOS != "linux" || info.OS != "linux" {
		t.Errorf("GOOS = %q OS = %q", info.GOOS, info.OS)
	}
	if len(info.IPs) == 0 {
		t.Errorf("expected at least one non-loopback IP")
	}
}

func TestFakeRootTimezoneAndUptime(t *testing.T) {
	tdb := newTestDB(t)
	root := t.TempDir()
	writeFixture(t, root, "etc/timezone", "Asia/Shanghai\n")
	writeFixture(t, root, "proc/uptime", "12345.67 9999.00\n")
	writeFixture(t, root, "proc/sys/kernel/osrelease", "5.15.0-91-generic\n")
	writeFixture(t, root, "etc/hostname", "shield-host\n")
	app := newTestApp(t, tdb, root)
	info := app.osInfo()
	if info.Timezone != "Asia/Shanghai" {
		t.Errorf("Timezone = %q", info.Timezone)
	}
	if info.UptimeSec != 12345 {
		t.Errorf("UptimeSec = %d, want 12345", info.UptimeSec)
	}
	if info.Kernel != "5.15.0-91-generic" {
		t.Errorf("Kernel = %q", info.Kernel)
	}
	if info.Hostname != "shield-host" {
		t.Errorf("Hostname = %q", info.Hostname)
	}
}

func writeFixture(t *testing.T, root, rel, content string) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestWriteHostFileAtomicBackupAndRestore(t *testing.T) {
	tdb := newTestDB(t)
	root := t.TempDir()
	app := newTestApp(t, tdb, root)
	ctx := context.Background()

	orig := []byte("Port 22\n")
	writeFixture(t, root, "etc/ssh/sshd_config", string(orig))

	if err := app.writeHostFileAtomic("/etc/ssh/sshd_config", []byte("Port 2222\n"), 0o600); err != nil {
		t.Fatalf("writeHostFileAtomic: %v", err)
	}
	got, err := app.readHostFile("/etc/ssh/sshd_config")
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "Port 2222\n" {
		t.Fatalf("new content = %q", got)
	}
	// A backup should have been recorded for the original content.
	backups := app.listBackups("/etc/ssh/sshd_config")
	if len(backups) != 1 {
		t.Fatalf("listBackups = %d, want 1", len(backups))
	}
	if len(backups[0].Paths) != 1 || backups[0].Paths[0] != "/etc/ssh/sshd_config" {
		t.Fatalf("backup paths = %v", backups[0].Paths)
	}
	// Restore returns the original content.
	if err := app.restoreBackup(ctx, backups[0].ID); err != nil {
		t.Fatalf("restoreBackup: %v", err)
	}
	got, err = app.readHostFile("/etc/ssh/sshd_config")
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(orig) {
		t.Fatalf("restored content = %q, want %q", got, orig)
	}
	// Restoring an unknown / invalid ID errors.
	if err := app.restoreBackup(ctx, "does-not-exist"); err == nil {
		t.Errorf("expected error for unknown backup id")
	}
	if err := app.restoreBackup(ctx, "../escape"); err == nil {
		t.Errorf("expected error for invalid backup id")
	}
}

func TestWriteHostFileAtomicNewFileNoBackup(t *testing.T) {
	tdb := newTestDB(t)
	root := t.TempDir()
	app := newTestApp(t, tdb, root)
	if err := app.writeHostFileAtomic("/etc/ssh/sshd_config.d/99-nebula-shield.conf", []byte("Port 2222\n"), 0o644); err != nil {
		t.Fatalf("write new file: %v", err)
	}
	if b := app.listBackups(""); len(b) != 0 {
		t.Errorf("expected no backups for new file, got %d", len(b))
	}
	got, err := app.readHostFile("/etc/ssh/sshd_config.d/99-nebula-shield.conf")
	if err != nil || !bytes.Equal(got, []byte("Port 2222\n")) {
		t.Fatalf("content = %q err=%v", got, err)
	}
}

func TestBackupFileThroughHostPath(t *testing.T) {
	tdb := newTestDB(t)
	root := t.TempDir()
	app := newTestApp(t, tdb, root)
	writeFixture(t, root, "etc/passwd", "root:x:0:0::/root:/bin/bash\n")
	// Caller may pass either the virtual path or the already-mapped fake path.
	id1, err := app.backupFile(context.Background(), "/etc/passwd")
	if err != nil {
		t.Fatalf("backupFile virtual: %v", err)
	}
	id2, err := app.backupFile(context.Background(), app.hostPath("/etc/passwd"))
	if err != nil {
		t.Fatalf("backupFile real: %v", err)
	}
	if id1 == id2 {
		t.Errorf("expected distinct backup ids")
	}
	list := app.listBackups("/etc")
	if len(list) != 2 {
		t.Fatalf("listBackups(/etc) = %d, want 2", len(list))
	}
}

func TestFakeRunnerFileLookup(t *testing.T) {
	root := t.TempDir()
	r := NewFakeRunner(root)
	writeFixture(t, root, "fake/sshd_-T.out", "port 22\npermitrootlogin yes\n")
	out, stderr, code, err := r.Run(context.Background(), "sshd", "-T")
	if err != nil || code != 0 || stderr != "" {
		t.Fatalf("FakeRunner.Run err=%v code=%d stderr=%q", err, code, stderr)
	}
	if !strings.Contains(out, "port 22") {
		t.Fatalf("out = %q", out)
	}
	writeFixture(t, root, "fake/ufw_status.out", "Status: active\n")
	out, _, _, _ = r.Run(context.Background(), "ufw", "status", "verbose")
	if !strings.Contains(out, "Status: active") {
		t.Fatalf("ufw out = %q", out)
	}
	out, _, code, err = r.Run(context.Background(), "nonexistent-cmd", "x")
	if err != nil || code != 0 || out != "" {
		t.Fatalf("missing fixture: out=%q code=%d err=%v", out, code, err)
	}
	if FakeKey("systemctl", "is-active", "ssh") != "systemctl_is-active" {
		t.Errorf("FakeKey = %q", FakeKey("systemctl", "is-active", "ssh"))
	}
}

func TestFakeModeRunDoesNotExecuteRealCommands(t *testing.T) {
	tdb := newTestDB(t)
	root := t.TempDir()
	app := newTestApp(t, tdb, root)
	res := app.run(context.Background(), "sh", "-c", "exit 1")
	// FakeRunner returns the empty success fallback and never touches the host.
	if res.ExitCode != 0 || res.Stdout != "" {
		t.Fatalf("fake run = %+v", res)
	}
	marker := filepath.Join(t.TempDir(), "should-not-exist")
	res = app.shell(context.Background(), "touch "+marker, 2*time.Second)
	if res.Err != "" {
		t.Fatalf("fake shell err = %q", res.Err)
	}
	if _, err := os.Stat(marker); err == nil {
		t.Fatalf("fake shell executed a real command")
	}
}
