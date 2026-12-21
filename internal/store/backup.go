package store

import (
	"database/sql"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/crypto"
	"github.com/nebula-console/nebula/internal/obs"
)

// Backup related errors.
var (
	ErrBadBackupName  = errors.New("备份名称不合法")
	ErrBackupNotFound = errors.New("备份不存在")
	ErrInvalidBackup  = errors.New("备份文件不是合法的 SQLite 数据库")
)

var backupNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.db$`)

// BackupInfo describes one SQLite backup snapshot file.
type BackupInfo struct {
	Name      string `json:"name"`
	Path      string `json:"path"`
	Size      int64  `json:"size"`
	CreatedAt string `json:"createdAt"`
}

// BackupPolicy controls automatic backups.
type BackupPolicy struct {
	Dir           string `json:"-"`
	IntervalHours int    `json:"intervalHours"`
	Keep          int    `json:"keep"`
	// CheckMinutes is the scheduler poll interval in minutes (0 = disabled).
	CheckMinutes int  `json:"-"`
	Enabled      bool `json:"-"`
}

func envIntLocal(key string, def int) (int, bool) {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return def, false
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return def, false
	}
	return n, true
}

// BackupDir returns DATA_DIR/backups.
func BackupDir(dataDir string) string { return filepath.Join(dataDir, "backups") }

// BackupPolicyFromEnv resolves the backup policy from environment variables:
//
//	BACKUP_INTERVAL_HOURS   default 24
//	BACKUP_INTERVAL_MINUTES optional; 0 disables scheduled/startup backups
//	BACKUP_KEEP             default 7
func BackupPolicyFromEnv(dataDir string) BackupPolicy {
	p := BackupPolicy{
		Dir:           BackupDir(dataDir),
		IntervalHours: 24,
		Keep:          7,
		CheckMinutes:  60,
		Enabled:       true,
	}
	if h, ok := envIntLocal("BACKUP_INTERVAL_HOURS", 24); ok && h > 0 {
		p.IntervalHours = h
	}
	if k, ok := envIntLocal("BACKUP_KEEP", 7); ok && k > 0 {
		p.Keep = k
	}
	if m, ok := envIntLocal("BACKUP_INTERVAL_MINUTES", 60); ok {
		if m <= 0 {
			p.CheckMinutes = 0
			p.Enabled = false
		} else {
			p.CheckMinutes = m
		}
	}
	return p
}

// ValidBackupName reports whether name is a safe backup file name (no path separators).
func ValidBackupName(name string) bool {
	if name == "" || strings.ContainsAny(name, `/\`) || strings.Contains(name, "..") {
		return false
	}
	return backupNameRe.MatchString(name)
}

// BackupPath resolves the on-disk path for a validated backup name.
func (s *Store) BackupPath(name string) (string, error) {
	if !ValidBackupName(name) {
		return "", ErrBadBackupName
	}
	return filepath.Join(s.backupDir(), name), nil
}

func (s *Store) backupDir() string {
	// Allow Settings Center override (systemSettings.backup.dir). Falls back to
	// <DataDir>/backups when unset or when the value is unusable.
	if doc := s.GetSystemSettingsRaw(); doc != nil {
		if b, ok := doc["backup"].(map[string]any); ok {
			if dir, _ := b["dir"].(string); strings.HasPrefix(strings.TrimSpace(dir), "/") {
				return filepath.Clean(strings.TrimSpace(dir))
			}
		}
	}
	dd := filepath.Dir(s.Path)
	if s.DataDir != "" {
		dd = s.DataDir
	}
	return BackupDir(dd)
}

// ListBackups returns on-disk backups ordered newest first.
func (s *Store) ListBackups() ([]BackupInfo, error) {
	dir := s.backupDir()
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []BackupInfo{}, nil
		}
		return nil, err
	}
	type item struct {
		info BackupInfo
		mod  time.Time
	}
	items := make([]item, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".db") || !ValidBackupName(e.Name()) {
			continue
		}
		full := filepath.Join(dir, e.Name())
		st, err := os.Stat(full)
		if err != nil {
			continue
		}
		items = append(items, item{
			info: BackupInfo{
				Name:      e.Name(),
				Path:      full,
				Size:      st.Size(),
				CreatedAt: st.ModTime().UTC().Format(time.RFC3339),
			},
			mod: st.ModTime(),
		})
	}
	sort.Slice(items, func(i, j int) bool {
		if !items[i].mod.Equal(items[j].mod) {
			return items[i].mod.After(items[j].mod)
		}
		return items[i].info.Name > items[j].info.Name
	})
	out := make([]BackupInfo, 0, len(items))
	for _, it := range items {
		out = append(out, it.info)
	}
	return out, nil
}

func uniqueBackupPath(dir, base string) string {
	p := filepath.Join(dir, base)
	if _, err := os.Stat(p); errors.Is(err, os.ErrNotExist) {
		return p
	}
	stem := strings.TrimSuffix(base, ".db")
	for i := 2; i < 1000; i++ {
		cand := filepath.Join(dir, fmt.Sprintf("%s-%d.db", stem, i))
		if _, err := os.Stat(cand); errors.Is(err, os.ErrNotExist) {
			return cand
		}
	}
	return filepath.Join(dir, fmt.Sprintf("%s-%d.db", stem, time.Now().UnixNano()))
}

func sqlQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", "''") + "'" }

// vacuumInto produces a consistent snapshot of the live database at dst.
// It runs a TRUNCATE WAL checkpoint first so the snapshot is self-contained.
func (s *Store) vacuumInto(dst string) error {
	if s == nil || s.DB == nil {
		return errors.New("数据库未打开")
	}
	// Best-effort checkpoint; failure here does not prevent VACUUM INTO.
	_, _ = s.DB.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
	if _, err := s.DB.Exec(`VACUUM INTO ` + sqlQuote(dst)); err != nil {
		_ = os.Remove(dst)
		return err
	}
	return nil
}

// CreateBackup creates an immediate consistent backup named
// nebula-<YYYYMMDD-HHMMSS>.db (or pre-restore-... for internal restore safety
// copies) in DATA_DIR/backups, updates meta and enforces the retention policy.
func (s *Store) CreateBackup(note string) (*BackupInfo, error) {
	name, info, err := s.createBackupWithPrefix("nebula", true)
	if err != nil {
		return nil, err
	}
	_ = note
	_ = name
	return info, nil
}

func (s *Store) createBackupWithPrefix(prefix string, applyRetention bool) (string, *BackupInfo, error) {
	s.backupMu.Lock()
	defer s.backupMu.Unlock()
	return s.createBackupLocked(prefix, applyRetention)
}

func (s *Store) createBackupLocked(prefix string, applyRetention bool) (string, *BackupInfo, error) {
	dir := s.backupDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", nil, fmt.Errorf("创建备份目录失败: %w", err)
	}
	ts := time.Now().Format("20060102-150405")
	full := uniqueBackupPath(dir, fmt.Sprintf("%s-%s.db", prefix, ts))
	if err := s.vacuumInto(full); err != nil {
		return "", nil, fmt.Errorf("备份数据库失败: %w", err)
	}
	st, err := os.Stat(full)
	if err != nil {
		return "", nil, fmt.Errorf("读取备份文件失败: %w", err)
	}
	now := time.Now().UTC().Format(time.RFC3339)
	info := &BackupInfo{
		Name:      filepath.Base(full),
		Path:      full,
		Size:      st.Size(),
		CreatedAt: now,
	}
	if prefix == "nebula" {
		_ = s.SetMeta("db.lastBackupAt", now)
		prev, _ := s.GetMeta("db.backupCount")
		n, _ := strconv.Atoi(prev)
		_ = s.SetMeta("db.backupCount", strconv.Itoa(n+1))
		if applyRetention {
			s.pruneBackupsLocked()
		}
	}
	return info.Name, info, nil
}

// pruneBackupsLocked enforces BACKUP_KEEP over automatic backups (nebula-*.db).
// Manual pre-restore-* safety copies are never pruned automatically.
func (s *Store) pruneBackupsLocked() {
	pol := BackupPolicyFromEnv(filepath.Dir(s.Path))
	if s.DataDir != "" {
		pol = BackupPolicyFromEnv(s.DataDir)
	}
	if pol.Keep <= 0 {
		return
	}
	list, err := s.ListBackups()
	if err != nil {
		return
	}
	auto := make([]BackupInfo, 0, len(list))
	for _, b := range list {
		if strings.HasPrefix(b.Name, "nebula-") {
			auto = append(auto, b)
		}
	}
	// list is newest first; anything beyond Keep gets removed.
	for i := pol.Keep; i < len(auto); i++ {
		if err := os.Remove(auto[i].Path); err != nil {
			obs.L().Warn("prune backup failed", "name", auto[i].Name, "error", err.Error())
		} else {
			obs.L().Info("pruned old backup", "name", auto[i].Name)
		}
	}
}

// BackupPolicy returns the current backup policy for the store's data dir.
func (s *Store) BackupPolicy() BackupPolicy {
	dd := s.DataDir
	if dd == "" {
		dd = filepath.Dir(s.Path)
	}
	return BackupPolicyFromEnv(dd)
}

// LastBackupAt returns meta db.lastBackupAt (empty when never backed up).
func (s *Store) LastBackupAt() string {
	v, _ := s.GetMeta("db.lastBackupAt")
	return v
}

// BackupCount returns meta db.backupCount.
func (s *Store) BackupCount() int {
	v, _ := s.GetMeta("db.backupCount")
	n, _ := strconv.Atoi(v)
	return n
}

// DeleteBackup removes a backup file from the backups directory.
func (s *Store) DeleteBackup(name string) error {
	p, err := s.BackupPath(name)
	if err != nil {
		return err
	}
	s.backupMu.Lock()
	defer s.backupMu.Unlock()
	if err := os.Remove(p); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ErrBackupNotFound
		}
		return err
	}
	return nil
}

// CheckSQLiteFile validates that path is a readable SQLite database that
// passes PRAGMA integrity_check. It never modifies the file.
func CheckSQLiteFile(path string) error {
	st, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ErrBackupNotFound
		}
		return err
	}
	if st.IsDir() || st.Size() < 100 {
		return ErrInvalidBackup
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	head := make([]byte, 16)
	_, rerr := io.ReadFull(f, head)
	f.Close()
	if rerr != nil || string(head) != "SQLite format 3\x00" {
		return ErrInvalidBackup
	}
	dsn := "file:" + filepath.ToSlash(path) + "?mode=ro&immutable=1"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return ErrInvalidBackup
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	var result string
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&result); err != nil {
		return ErrInvalidBackup
	}
	if !strings.EqualFold(strings.TrimSpace(result), "ok") {
		return ErrInvalidBackup
	}
	return nil
}

// RestoreBackup replaces the live database with the named backup.
//
// Steps:
//  1. validate the name stays inside DATA_DIR/backups and passes integrity_check
//  2. take a pre-restore-<ts>.db safety snapshot of the current database
//  3. close the live DB, copy the backup to a temp file, atomically rename it
//     over nebula.db (removing stale -wal/-shm files) and reopen
//  4. on any failure before the rename the live DB is untouched; failures after
//     the rename roll back from the pre-restore snapshot
func (s *Store) RestoreBackup(name string) (restored string, preRestore string, err error) {
	src, perr := s.BackupPath(name)
	if perr != nil {
		return "", "", perr
	}
	if _, serr := os.Stat(src); serr != nil {
		if errors.Is(serr, os.ErrNotExist) {
			return "", "", ErrBackupNotFound
		}
		return "", "", serr
	}
	if verr := CheckSQLiteFile(src); verr != nil {
		return "", "", verr
	}

	s.backupMu.Lock()
	defer s.backupMu.Unlock()

	// Step 2: safety snapshot of current DB (also checkpoints WAL).
	preName, _, berr := s.createBackupLocked("pre-restore", false)
	if berr != nil {
		return "", "", fmt.Errorf("创建恢复前快照失败: %w", berr)
	}
	prePath := filepath.Join(s.backupDir(), preName)

	// Step 3: copy backup next to the live DB, then swap.
	dir := filepath.Dir(s.Path)
	tmp := filepath.Join(dir, fmt.Sprintf(".nebula.restore-%d.tmp", time.Now().UnixNano()))
	if err := copyFile(src, tmp); err != nil {
		_ = os.Remove(tmp)
		_ = os.Remove(prePath)
		return "", "", fmt.Errorf("复制备份文件失败: %w", err)
	}

	if err := s.DB.Close(); err != nil {
		_ = os.Remove(tmp)
		_ = os.Remove(prePath)
		return "", "", fmt.Errorf("关闭数据库失败: %w", err)
	}
	s.DB = nil

	rollback := func() {
		// Restore the pre-restore snapshot over the live file and reopen.
		rbTmp := filepath.Join(dir, fmt.Sprintf(".nebula.rollback-%d.tmp", time.Now().UnixNano()))
		if cerr := copyFile(prePath, rbTmp); cerr == nil {
			_ = os.Remove(s.Path + "-wal")
			_ = os.Remove(s.Path + "-shm")
			_ = os.Rename(rbTmp, s.Path)
		} else {
			_ = os.Remove(rbTmp)
		}
		s.reopenLocked()
	}

	_ = os.Remove(s.Path + "-wal")
	_ = os.Remove(s.Path + "-shm")
	if rerr := os.Rename(tmp, s.Path); rerr != nil {
		_ = os.Remove(tmp)
		rollback()
		return "", "", fmt.Errorf("替换数据库文件失败: %w", rerr)
	}
	if reopenErr := s.reopenLocked(); reopenErr != nil {
		_ = os.Remove(prePath)
		// DB failed to open: attempt rollback from pre-restore snapshot.
		rbTmp := filepath.Join(dir, fmt.Sprintf(".nebula.rollback-%d.tmp", time.Now().UnixNano()))
		if cerr := copyFile(prePath, rbTmp); cerr == nil {
			_ = os.Remove(s.Path + "-wal")
			_ = os.Remove(s.Path + "-shm")
			_ = os.Rename(rbTmp, s.Path)
		}
		_ = s.reopenLocked()
		return "", "", fmt.Errorf("重新打开数据库失败: %w", reopenErr)
	}
	// Refresh meta bookkeeping on the restored DB.
	_ = s.SetMeta("db.lastRestoreAt", time.Now().UTC().Format(time.RFC3339))
	_ = s.SetMeta("db.lastRestoreFrom", name)
	s.generation.Add(1)
	return name, preName, nil
}

// reopenLocked opens the SQLite file at s.Path and reconfigures the crypto key
// callbacks. Caller holds backupMu (or is otherwise serialized).
func (s *Store) reopenLocked() error {
	p := s.Path
	db, err := sql.Open("sqlite", p)
	if err != nil {
		return err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return fmt.Errorf("初始化数据库失败: %w", err)
	}
	s.DB = db
	crypto.Reset()
	crypto.Configure(
		func() (string, error) { return s.GetMeta("encryption_key") },
		func(v string) error { return s.SetMeta("encryption_key", v) },
	)
	return nil
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		_ = os.Remove(dst)
		return err
	}
	if err := out.Sync(); err != nil {
		out.Close()
		_ = os.Remove(dst)
		return err
	}
	return out.Close()
}

// IntegrityCheck runs PRAGMA integrity_check on the live DB.
func (s *Store) IntegrityCheck() error {
	if s == nil || s.DB == nil {
		return errors.New("数据库未打开")
	}
	var result string
	if err := s.DB.QueryRow(`PRAGMA integrity_check`).Scan(&result); err != nil {
		return err
	}
	if !strings.EqualFold(strings.TrimSpace(result), "ok") {
		return fmt.Errorf("完整性检查失败: %s", result)
	}
	return nil
}

// Checkpoint runs PRAGMA wal_checkpoint(TRUNCATE) to flush the WAL into the db.
func (s *Store) Checkpoint() error {
	if s == nil || s.DB == nil {
		return nil
	}
	_, err := s.DB.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
	return err
}

// LatestValidBackup returns the newest backup that passes integrity_check.
func (s *Store) LatestValidBackup() (string, error) {
	list, err := s.ListBackups()
	if err != nil {
		return "", err
	}
	for _, b := range list {
		if strings.HasPrefix(b.Name, "pre-restore-") {
			continue
		}
		if CheckSQLiteFile(b.Path) == nil {
			return b.Name, nil
		}
	}
	return "", ErrBackupNotFound
}

/* ---------------- scheduler ---------------- */

var (
	backupSchedMu   sync.Mutex
	backupSchedStop chan struct{}
	backupSchedDone chan struct{}
)

// StartBackupScheduler runs the startup policy check and starts the background
// backup goroutine. It is safe to call once per Store; calling again stops the
// previous scheduler first. Failures are logged and never block serving.
func (s *Store) StartBackupScheduler() {
	pol := s.BackupPolicy()
	s.BackupPolicy() // no-op sanity
	StopBackupScheduler()
	if !pol.Enabled || pol.CheckMinutes <= 0 {
		obs.L().Info("backup scheduler disabled", "BACKUP_INTERVAL_MINUTES", 0)
		return
	}
	stop := make(chan struct{})
	done := make(chan struct{})
	backupSchedMu.Lock()
	backupSchedStop = stop
	backupSchedDone = done
	backupSchedMu.Unlock()

	// Startup check: backup when no backup exists or last one is older than interval.
	shouldBackup := func() bool {
		last := s.LastBackupAt()
		if last == "" {
			if list, err := s.ListBackups(); err == nil && len(list) > 0 {
				return false
			}
			return true
		}
		t, err := time.Parse(time.RFC3339, last)
		if err != nil {
			return true
		}
		return time.Since(t) >= time.Duration(pol.IntervalHours)*time.Hour
	}
	runIfDue := func(trigger string) {
		if !shouldBackup() {
			return
		}
		info, err := s.CreateBackup(trigger)
		if err != nil {
			obs.L().Error("automatic backup failed", "trigger", trigger, "error", err.Error())
			return
		}
		obs.L().Info("automatic backup created", "trigger", trigger, "name", info.Name, "size", info.Size)
	}

	go func() {
		defer close(done)
		runIfDue("startup")
		interval := time.Duration(pol.CheckMinutes) * time.Minute
		t := time.NewTicker(interval)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-t.C:
				runIfDue("schedule")
			}
		}
	}()
	obs.L().Info("backup scheduler started", "intervalHours", pol.IntervalHours, "checkMinutes", pol.CheckMinutes, "keep", pol.Keep, "dir", pol.Dir)
}

// StopBackupScheduler stops the background backup goroutine (idempotent).
func StopBackupScheduler() {
	backupSchedMu.Lock()
	stop := backupSchedStop
	done := backupSchedDone
	backupSchedStop = nil
	backupSchedDone = nil
	backupSchedMu.Unlock()
	if stop != nil {
		close(stop)
		if done != nil {
			<-done
		}
	}
}
