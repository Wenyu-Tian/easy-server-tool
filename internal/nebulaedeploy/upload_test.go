package nebulaedeploy

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

// memDB is a minimal in-memory DBHandle stub for pure unit tests of upload
// helpers that do not touch SQLite.
type memDB struct {
	gen uint64
}

func (m *memDB) ExecContext(ctx context.Context, q string, args ...any) (sql.Result, error) {
	return nil, errors.New("not implemented")
}
func (m *memDB) QueryContext(ctx context.Context, q string, args ...any) (*sql.Rows, error) {
	return nil, errors.New("not implemented")
}
func (m *memDB) BeginTx(ctx context.Context, opts *sql.TxOptions) (*sql.Tx, error) {
	return nil, errors.New("not implemented")
}
func (m *memDB) Generation() uint64 { return m.gen }

func TestValidSHA256AndSanitizeFileName(t *testing.T) {
	good := strings.Repeat("a1", 32)
	if validSHA256(good) != good {
		t.Fatalf("valid sha rejected")
	}
	if validSHA256(strings.ToUpper(good)) != good {
		t.Fatalf("uppercase sha should normalize to lowercase")
	}
	for _, bad := range []string{"", "abc", strings.Repeat("g", 64), "../../etc/passwd", good + "0"} {
		if validSHA256(bad) != "" {
			t.Errorf("invalid sha accepted: %q", bad)
		}
	}
	cases := map[string]string{
		"app.ndpack":                  "app.ndpack",
		"../../etc/passwd":            "passwd",
		`C:\tmp\evil.ndpack`:          "evil.ndpack",
		"":                            "package.ndpack",
		".":                           "package.ndpack",
		strings.Repeat("x", 200) + "": strings.Repeat("x", 128),
	}
	for in, want := range cases {
		if got := sanitizeFileName(in); got != want {
			t.Errorf("sanitizeFileName(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestExpectedChunkSizeAndMissing(t *testing.T) {
	u := &UploadSession{TotalSize: 10, ChunkSize: 4, TotalChunks: 3}
	want := []int64{4, 4, 2}
	for i, w := range want {
		if got := expectedChunkSize(u, i); got != w {
			t.Errorf("chunk %d size = %d, want %d", i, got, w)
		}
	}
	have := []UploadChunkInfo{{Index: 2}, {Index: 0}}
	missing := chunkMissing(3, have)
	if len(missing) != 1 || missing[0] != 1 {
		t.Errorf("missing = %v, want [1]", missing)
	}
	if m := chunkMissing(3, []UploadChunkInfo{{Index: 0}, {Index: 1}, {Index: 2}}); len(m) != 0 {
		t.Errorf("expected no missing, got %v", m)
	}
}

func TestArtifactRelPathAndConfig(t *testing.T) {
	sha := strings.Repeat("ab", 32)
	rel := artifactRelPath(sha)
	if rel != filepath.Join("sha256", "ab", sha+".ndpack") {
		t.Fatalf("unexpected rel path: %s", rel)
	}
	app := &App{root: "/tmp/root"}
	if got := app.artifactPath(sha); got != filepath.Join("/tmp/root/var/lib/nebula/artifacts/sha256/ab", sha+".ndpack") {
		t.Fatalf("unexpected artifact path: %s", got)
	}
	if app.uploadDir("upl_x") != filepath.Join("/tmp/root/var/lib/nebula/deploy/uploads", "upl_x") {
		t.Fatalf("unexpected upload dir: %s", app.uploadDir("upl_x"))
	}
	// Quota / limits honour env overrides within bounds.
	t.Setenv("NEBULA_DEPLOY_ARTIFACT_QUOTA_MB", "12")
	if artifactQuotaBytes() != 12<<20 {
		t.Errorf("artifactQuotaBytes env override failed: %d", artifactQuotaBytes())
	}
	t.Setenv("NEBULA_DEPLOY_ARTIFACT_QUOTA_MB", "0")
	if artifactQuotaBytes() != artifactQuotaDefaultMB<<20 {
		t.Errorf("artifactQuotaBytes default failed")
	}
	t.Setenv("NEBULA_DEPLOY_MAX_UPLOAD_MB", "300")
	if maxUploadBytes() != 300<<20 {
		t.Errorf("maxUploadBytes env override failed: %d", maxUploadBytes())
	}
	t.Setenv("NEBULA_DEPLOY_UPLOAD_TTL_MIN", "5")
	if uploadTTL().Minutes() != 5 {
		t.Errorf("uploadTTL env override failed: %v", uploadTTL())
	}
	t.Setenv("NEBULA_DEPLOY_ARTIFACT_RETENTION_DAYS", "3")
	if artifactRetention().Hours() != 72 {
		t.Errorf("artifactRetention env override failed: %v", artifactRetention())
	}
	// maxBundleBytes allows >60MB override (v1) and caps at 2048.
	t.Setenv("NEBULA_DEPLOY_MAX_BUNDLE_MB", "256")
	if maxBundleBytes() != 256<<20 {
		t.Errorf("maxBundleBytes override failed: %d", maxBundleBytes())
	}
	t.Setenv("NEBULA_DEPLOY_MAX_BUNDLE_MB", "9999")
	if maxBundleBytes() != 2048<<20 {
		t.Errorf("maxBundleBytes cap failed: %d", maxBundleBytes())
	}
	t.Setenv("NEBULA_DEPLOY_MAX_BUNDLE_MB", "60")
	t.Setenv("NEBULA_DEPLOY_MAX_SINGLE_MB", "30")
	if maxTarSingleBytes() != 30<<20 {
		t.Errorf("maxTarSingleBytes override failed: %d", maxTarSingleBytes())
	}
	t.Setenv("NEBULA_DEPLOY_MAX_SINGLE_MB", "")
	if maxTarSingleBytes() != 60<<20 {
		t.Errorf("maxTarSingleBytes default should follow bundle cap: %d", maxTarSingleBytes())
	}
}

// buildTestPack creates a minimal valid ndpack in memory for reader tests.
func buildTestPack(t *testing.T, bundleRaw []byte, files map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	add := func(name string, data []byte) {
		hdr := &tar.Header{Name: name, Mode: 0o644, Size: int64(len(data)), Typeflag: tar.TypeReg}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	add("bundle.json", bundleRaw)
	for name, data := range files {
		add(name, data)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestReadBundleJSONFromPackage(t *testing.T) {
	body := []byte("<!doctype html><h1>hi</h1>")
	b := &bundlefmt.Bundle{
		SchemaVersion: bundlefmt.SchemaVersion, App: bundlefmt.AppRef{Name: "reader-test", Environment: "prod"},
		Stack: bundlefmt.StackStatic, Runtime: bundlefmt.RuntimeSpec{Static: &bundlefmt.StaticSpec{Root: "artifacts/dist"}, Health: bundlefmt.HealthSpec{Path: "/"}},
		Artifacts: []bundlefmt.ArtifactSpec{{Path: "artifacts/dist/index.html", SHA256: bundlefmt.SHA256Hex(body), Size: int64(len(body)), Mode: "0644"}},
	}
	b.Hashes = bundlefmt.ComputeHashes(b)
	b.BundleID = bundlefmt.ComputeBundleID(b)
	bundleRaw := []byte(bundlefmt.CanonicalJSON(b))
	pack := buildTestPack(t, bundleRaw, map[string][]byte{"artifacts/dist/index.html": body})
	dir := t.TempDir()
	pkgPath := filepath.Join(dir, "pkg.ndpack")
	if err := os.WriteFile(pkgPath, pack, 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := readBundleJSONFromPackage(pkgPath)
	if err != nil {
		t.Fatalf("readBundleJSONFromPackage: %v", err)
	}
	if !bytes.Equal(got, bundleRaw) {
		t.Fatalf("bundle.json round-trip mismatch")
	}
	// Not a tar.gz
	if err := os.WriteFile(pkgPath, []byte("garbage"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readBundleJSONFromPackage(pkgPath); err == nil {
		t.Fatalf("expected error for invalid package")
	}
	// Valid tar.gz without bundle.json
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	_ = tw.WriteHeader(&tar.Header{Name: "artifacts/a.txt", Mode: 0o644, Size: 1, Typeflag: tar.TypeReg})
	_, _ = tw.Write([]byte("x"))
	_ = tw.Close()
	_ = gz.Close()
	_ = os.WriteFile(pkgPath, buf.Bytes(), 0o600)
	if _, err := readBundleJSONFromPackage(pkgPath); err == nil {
		t.Fatalf("expected error when bundle.json missing")
	}
}

func TestArtifactStoreAvailableAndQuotaError(t *testing.T) {
	root := t.TempDir()
	a := &App{root: root, db: &memDB{}}
	// Layout helpers create paths under root.
	sha := strings.Repeat("cd", 32)
	blob := a.artifactPath(sha)
	if err := os.MkdirAll(filepath.Dir(blob), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(blob, []byte("payload"), 0o444); err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(blob)
	if err != nil || st.Size() != 7 {
		t.Fatalf("blob stat failed: %v", err)
	}
	// quotaError with a stub DB cannot query sums; used=0, so large request triggers quota.
	t.Setenv("NEBULA_DEPLOY_ARTIFACT_QUOTA_MB", "1")
	if apiErr := a.quotaError(context.Background(), 2<<20); apiErr == nil || apiErr.Code != "ND_E_QUOTA" || apiErr.Status != 413 {
		t.Fatalf("expected ND_E_QUOTA 413, got %+v", apiErr)
	}
	if apiErr := a.quotaError(context.Background(), 1024); apiErr != nil {
		// query fails silently -> used=0, within quota
		t.Fatalf("smaller request should fit quota, got %+v", apiErr)
	}
	// diskSpaceError normally passes on a real filesystem.
	if apiErr := a.diskSpaceError(root, 1024); apiErr != nil {
		t.Fatalf("diskSpaceError unexpected: %+v", apiErr)
	}
}

func TestGPSFileReaderLimits(t *testing.T) {
	// Ensure maxTarSingleBytes is used by extractPackage: a 2KB file exceeds a 1KB cap.
	t.Setenv("NEBULA_DEPLOY_MAX_SINGLE_MB", "1") // 1MB
	dir := t.TempDir()
	body := bytes.Repeat([]byte("a"), 2<<20)
	b := &bundlefmt.Bundle{
		SchemaVersion: bundlefmt.SchemaVersion, App: bundlefmt.AppRef{Name: "limit-test", Environment: "prod"},
		Stack: bundlefmt.StackStatic, Runtime: bundlefmt.RuntimeSpec{Static: &bundlefmt.StaticSpec{Root: "artifacts/dist"}, Health: bundlefmt.HealthSpec{Path: "/"}},
		Artifacts: []bundlefmt.ArtifactSpec{{Path: "artifacts/dist/big.bin", SHA256: bundlefmt.SHA256Hex(body), Size: int64(len(body)), Mode: "0644"}},
	}
	b.Hashes = bundlefmt.ComputeHashes(b)
	b.BundleID = bundlefmt.ComputeBundleID(b)
	pack := buildTestPack(t, []byte(bundlefmt.CanonicalJSON(b)), map[string][]byte{"artifacts/dist/big.bin": body})
	pkgPath := filepath.Join(dir, "big.ndpack")
	if err := os.WriteFile(pkgPath, pack, 0o600); err != nil {
		t.Fatal(err)
	}
	_, _, apiErr := extractPackage(pkgPath, filepath.Join(dir, "out"), 8<<20)
	if apiErr == nil || apiErr.Code != "ND_E_TOO_LARGE" || !strings.Contains(apiErr.Message, "单文件过大") {
		t.Fatalf("expected per-file ND_E_TOO_LARGE, got %+v", apiErr)
	}
	// Raising the per-file cap lets it through.
	t.Setenv("NEBULA_DEPLOY_MAX_SINGLE_MB", "4")
	f, err := os.Open(pkgPath)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := io.Copy(io.Discard, f); err != nil {
		t.Fatal(err)
	}
	_, _, apiErr = extractPackage(pkgPath, filepath.Join(dir, "out2"), 8<<20)
	if apiErr != nil {
		t.Fatalf("expected extraction under raised cap, got %+v", apiErr)
	}
}

func TestUploadLocksAndNewAppIsolation(t *testing.T) {
	l1 := uploadLock("upl_a")
	l2 := uploadLock("upl_a")
	l3 := uploadLock("upl_b")
	if l1 != l2 || l1 == l3 {
		t.Fatalf("uploadLock should return same mutex per id and different for others")
	}
	var wg sync.WaitGroup
	counter := 0
	var mu sync.Mutex
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			l1.Lock()
			mu.Lock()
			counter++
			mu.Unlock()
			l1.Unlock()
		}()
	}
	wg.Wait()
	if counter != 20 {
		t.Fatalf("counter = %d", counter)
	}
	// Two Apps are independent for lazy upload schema caching.
	a1 := &App{root: t.TempDir(), db: &memDB{gen: 1}}
	a2 := &App{root: t.TempDir(), db: &memDB{gen: 1}}
	uploadSchemaState.Store(a1, uint64(1))
	uploadSchemaState.Store(a2, uint64(1))
	defer uploadSchemaState.Delete(a1)
	defer uploadSchemaState.Delete(a2)
	if err := a1.ensureUploadSchema(context.Background()); err != nil {
		t.Fatalf("cached schema should short-circuit: %v", err)
	}
	_ = builtin.Deps{}
}
