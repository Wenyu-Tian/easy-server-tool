package store

import (
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/nebula-console/nebula/internal/models"
)

func addTestSnippet(t *testing.T, s *Store, name string) {
	t.Helper()
	if _, msg, _, err := s.CreateSnippet(SnippetInput{Name: strp(name), Command: strp("echo hi")}); err != nil || msg != "" {
		t.Fatalf("CreateSnippet(%s): msg=%q err=%v", name, msg, err)
	}
}

func TestCreateBackupVacuumIntoAndMeta(t *testing.T) {
	s := openTestStore(t)
	addTestSnippet(t, s, "snp-one")

	info, err := s.CreateBackup("unit-test")
	if err != nil {
		t.Fatalf("CreateBackup: %v", err)
	}
	if !strings.HasPrefix(info.Name, "nebula-") || !strings.HasSuffix(info.Name, ".db") {
		t.Fatalf("backup name unexpected: %q", info.Name)
	}
	if info.Size <= 0 {
		t.Fatalf("backup size=%d", info.Size)
	}
	if dir := filepath.Dir(info.Path); dir != filepath.Join(s.DataDir, "backups") {
		t.Fatalf("backup dir=%q", dir)
	}
	if err := CheckSQLiteFile(info.Path); err != nil {
		t.Fatalf("CheckSQLiteFile: %v", err)
	}
	if last := s.LastBackupAt(); last == "" {
		t.Fatalf("db.lastBackupAt not set")
	}
	if cnt := s.BackupCount(); cnt != 1 {
		t.Fatalf("db.backupCount=%d want 1", cnt)
	}
	list, err := s.ListBackups()
	if err != nil || len(list) != 1 {
		t.Fatalf("ListBackups len=%d err=%v", len(list), err)
	}
	if list[0].Name != info.Name || list[0].Size != info.Size {
		t.Fatalf("ListBackups mismatch: %+v", list[0])
	}
}

func TestBackupRetentionPolicy(t *testing.T) {
	s := openTestStore(t)
	t.Setenv("BACKUP_KEEP", "2")
	for i := 0; i < 4; i++ {
		if _, err := s.CreateBackup(""); err != nil {
			t.Fatalf("CreateBackup %d: %v", i, err)
		}
		// ensure distinct timestamps / names
		time.Sleep(10 * time.Millisecond)
	}
	list, err := s.ListBackups()
	if err != nil {
		t.Fatalf("ListBackups: %v", err)
	}
	if len(list) != 2 {
		t.Fatalf("expected 2 backups kept, got %d: %+v", len(list), list)
	}
	if cnt := s.BackupCount(); cnt != 4 {
		t.Fatalf("db.backupCount=%d want 4", cnt)
	}
}

func TestRestoreBackupRoundTrip(t *testing.T) {
	s := openTestStore(t)
	addTestSnippet(t, s, "keep-me")
	info, err := s.CreateBackup("")
	if err != nil {
		t.Fatalf("CreateBackup: %v", err)
	}
	// Mutate: delete the snippet and add another.
	list, _ := s.ListSnippets()
	var keepID string
	for _, sn := range list {
		if sn.Name == "keep-me" {
			keepID = sn.ID
		}
	}
	if keepID == "" {
		t.Fatalf("snippet keep-me not found")
	}
	if _, msg, _, err := s.DeleteSnippet(keepID); err != nil || msg != "" {
		t.Fatalf("DeleteSnippet: msg=%q err=%v", msg, err)
	}
	addTestSnippet(t, s, "after-backup")

	restored, pre, err := s.RestoreBackup(info.Name)
	if err != nil {
		t.Fatalf("RestoreBackup: %v", err)
	}
	if restored != info.Name {
		t.Fatalf("restored=%q want %q", restored, info.Name)
	}
	if !strings.HasPrefix(pre, "pre-restore-") {
		t.Fatalf("pre-restore backup name=%q", pre)
	}
	if _, err := os.Stat(filepath.Join(s.DataDir, "backups", pre)); err != nil {
		t.Fatalf("pre-restore file missing: %v", err)
	}
	// Verify data came back and after-backup snp is gone.
	snips, err := s.ListSnippets()
	if err != nil {
		t.Fatalf("ListSnippets after restore: %v", err)
	}
	names := map[string]bool{}
	for _, sn := range snips {
		names[sn.Name] = true
	}
	if !names["keep-me"] {
		t.Fatalf("keep-me missing after restore: %v", names)
	}
	if names["after-backup"] {
		t.Fatalf("after-backup should be gone after restore: %v", names)
	}
	// DB must still be writable and healthy.
	addTestSnippet(t, s, "post-restore-write")
	if err := s.IntegrityCheck(); err != nil {
		t.Fatalf("IntegrityCheck: %v", err)
	}
	// Crypto key callback must work after reopen (encrypt round trip via host).
	if _, msg, _, err := s.CreateHost(validHostInput()); err != nil || msg != "" {
		t.Fatalf("CreateHost after restore: msg=%q err=%v", msg, err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
}

func TestRestoreInvalidBackupLeavesDBUntouched(t *testing.T) {
	s := openTestStore(t)
	addTestSnippet(t, s, "untouched")
	backupsDir := filepath.Join(s.DataDir, "backups")
	if err := os.MkdirAll(backupsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Fake "SQLite" file: has magic header but random garbage body.
	fake := filepath.Join(backupsDir, "fake.db")
	content := append([]byte("SQLite format 3\x00"), []byte(strings.Repeat("garbage-not-a-db", 200))...)
	if err := os.WriteFile(fake, content, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.RestoreBackup("fake.db"); err == nil {
		t.Fatalf("expected error restoring fake backup")
	} else if err != ErrInvalidBackup {
		t.Fatalf("expected ErrInvalidBackup, got %v", err)
	}
	// Valid SQLite but not our schema / wrong file: still untouched.
	if _, _, err := s.RestoreBackup("missing.db"); err != ErrBackupNotFound {
		t.Fatalf("expected ErrBackupNotFound, got %v", err)
	}
	if _, _, err := s.RestoreBackup("../nebula.db"); err != ErrBadBackupName {
		t.Fatalf("expected ErrBadBackupName, got %v", err)
	}
	snips, err := s.ListSnippets()
	if err != nil {
		t.Fatalf("ListSnippets: %v", err)
	}
	if len(snips) != 1 || snips[0].Name != "untouched" {
		t.Fatalf("DB was modified by failed restore: %+v", snips)
	}
	if err := s.IntegrityCheck(); err != nil {
		t.Fatalf("IntegrityCheck after failed restore: %v", err)
	}
}

func TestRestoreInvalidSQLiteContentRejected(t *testing.T) {
	s := openTestStore(t)
	backupsDir := filepath.Join(s.DataDir, "backups")
	_ = os.MkdirAll(backupsDir, 0o700)
	// A plain text file.
	if err := os.WriteFile(filepath.Join(backupsDir, "notes.db"), []byte("not a database at all, just text padding to exceed 100 bytes "+strings.Repeat("x", 120)), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := CheckSQLiteFile(filepath.Join(backupsDir, "notes.db")); err != ErrInvalidBackup {
		t.Fatalf("expected ErrInvalidBackup, got %v", err)
	}
	// A real SQLite DB created independently passes CheckSQLiteFile.
	other := filepath.Join(t.TempDir(), "other.db")
	db, err := sql.Open("sqlite", other)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE t(x); INSERT INTO t VALUES (1)`); err != nil {
		t.Fatal(err)
	}
	db.Close()
	if err := CheckSQLiteFile(other); err != nil {
		t.Fatalf("valid sqlite rejected: %v", err)
	}
	_ = s
}

func TestDeleteBackupAndPolicyFromEnv(t *testing.T) {
	s := openTestStore(t)
	info, err := s.CreateBackup("")
	if err != nil {
		t.Fatalf("CreateBackup: %v", err)
	}
	if err := s.DeleteBackup(info.Name); err != nil {
		t.Fatalf("DeleteBackup: %v", err)
	}
	if err := s.DeleteBackup(info.Name); err != ErrBackupNotFound {
		t.Fatalf("expected ErrBackupNotFound, got %v", err)
	}
	if err := s.DeleteBackup("../x.db"); err != ErrBadBackupName {
		t.Fatalf("expected ErrBadBackupName, got %v", err)
	}

	t.Setenv("BACKUP_INTERVAL_HOURS", "6")
	t.Setenv("BACKUP_KEEP", "3")
	t.Setenv("BACKUP_INTERVAL_MINUTES", "0")
	pol := BackupPolicyFromEnv(s.DataDir)
	if pol.IntervalHours != 6 || pol.Keep != 3 || pol.CheckMinutes != 0 || pol.Enabled {
		t.Fatalf("policy unexpected: %+v", pol)
	}
	t.Setenv("BACKUP_INTERVAL_MINUTES", "")
	pol = BackupPolicyFromEnv(s.DataDir)
	if pol.CheckMinutes != 60 || !pol.Enabled || pol.IntervalHours != 6 || pol.Keep != 3 {
		t.Fatalf("default policy unexpected: %+v", pol)
	}
}

func TestStartupBackupSchedulerCreatesInitialBackup(t *testing.T) {
	s := openTestStore(t)
	t.Setenv("BACKUP_INTERVAL_MINUTES", "60")
	t.Setenv("BACKUP_KEEP", "7")
	StopBackupScheduler()
	t.Cleanup(StopBackupScheduler)
	s.StartBackupScheduler()
	deadline := time.Now().Add(3 * time.Second)
	for {
		list, _ := s.ListBackups()
		if len(list) >= 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("startup backup was not created")
		}
		time.Sleep(20 * time.Millisecond)
	}
	// Second start within interval should not create another backup.
	StopBackupScheduler()
	s.StartBackupScheduler()
	time.Sleep(150 * time.Millisecond)
	list, _ := s.ListBackups()
	if len(list) != 1 {
		t.Fatalf("expected 1 backup, got %d", len(list))
	}
}

func TestLatestValidBackupSkipsInvalid(t *testing.T) {
	s := openTestStore(t)
	addTestSnippet(t, s, "x")
	good, err := s.CreateBackup("")
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(15 * time.Millisecond)
	// Newer but corrupt file should be skipped.
	bad := filepath.Join(s.DataDir, "backups", "nebula-20990101-000000.db")
	_ = os.WriteFile(bad, []byte("corrupt"), 0o600)
	name, err := s.LatestValidBackup()
	if err != nil || name != good.Name {
		t.Fatalf("LatestValidBackup=%q err=%v want %q", name, err, good.Name)
	}
	_ = models.AuditEventInput{}
}
