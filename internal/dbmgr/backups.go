package dbmgr

import (
	"io"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/sshpkg"
)

// BackupInfo describes a backup file under /var/backups/nebula-db.
type BackupInfo struct {
	File       string `json:"file"`
	Database   string `json:"database"`
	SizeBytes  int64  `json:"sizeBytes"`
	SizeHuman  string `json:"sizeHuman"`
	Mtime      int64  `json:"mtime"`
	CreatedAt  string `json:"createdAt"`
	Compressed bool   `json:"compressed"`
}

// BackupResult is returned after a successful backup.
type BackupResult struct {
	OK         bool   `json:"ok"`
	File       string `json:"file"`
	Database   string `json:"database"`
	SizeBytes  int64  `json:"sizeBytes"`
	SizeHuman  string `json:"sizeHuman"`
	DurationMs int64  `json:"durationMs"`
}

// CreateBackup dumps the database into /var/backups/nebula-db (0700 dir) with
// optional gzip compression.
func (s *Service) CreateBackup(r Runner, c ConnSpec, database string, compress bool) (*BackupResult, error) {
	dbName, err := ValidateIdent(database, "数据库名称")
	if err != nil {
		return nil, err
	}
	started := time.Now()
	if c.Engine == EnginePostgreSQL {
		ok, err := s.pgDatabaseExists(r, c, dbName)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, errNotFound("数据库「" + dbName + "」不存在")
		}
	} else {
		ok, err := s.mysqlDatabaseExists(r, c, dbName)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, errNotFound("数据库「" + dbName + "」不存在")
		}
	}
	var dumpCmd string
	if c.Engine == EnginePostgreSQL {
		dumpCmd = buildPGDumpExec(c, dbName)
	} else {
		dumpCmd = buildMySQLDumpExec(c, dbName)
	}
	cmd, stdin := buildBackupScript(c, dbName, compress, dumpCmd)
	res, err := s.execRaw(r, cmd, stdin, 10*time.Minute)
	if err != nil {
		if oe, ok := asOpError(err); ok && strings.Contains(oe.Msg, "超时") {
			return nil, errBad("备份超时，请检查数据库大小或磁盘空间")
		}
		return nil, err
	}
	if res.Code != 0 {
		details := strings.TrimSpace(res.Stderr)
		// Extract backup stderr block if present.
		if i := strings.Index(details, "NEBULA_BACKUP_STDERR_BEGIN"); i >= 0 {
			body := details[i+len("NEBULA_BACKUP_STDERR_BEGIN"):]
			if j := strings.Index(body, "NEBULA_BACKUP_STDERR_END"); j >= 0 {
				body = body[:j]
			}
			if t := strings.TrimSpace(body); t != "" {
				details = t
			}
		}
		msg := "备份失败："
		if c.Engine == EnginePostgreSQL {
			msg += PgErrorSummary(details)
		} else {
			msg += MySQLErrorSummary(details)
		}
		return nil, errWithDetails(400, msg, details)
	}
	mk := parseMarkers(res.Stdout)
	file := mk["NEBULA_BACKUP_FILE"]
	size := atoi64Safe(mk["NEBULA_BACKUP_SIZE"])
	if file == "" {
		return nil, errWithDetails(502, "备份未生成文件", FirstLine(res.Stdout+res.Stderr, 300))
	}
	if _, err := ValidateBackupFile(file); err != nil {
		return nil, &OpError{Status: 502, Msg: "备份文件名异常：" + file}
	}
	return &BackupResult{
		OK: true, File: file, Database: dbName, SizeBytes: size, SizeHuman: FormatBytes(size),
		DurationMs: time.Since(started).Milliseconds(),
	}, nil
}

// ListBackups lists backup files, optionally filtered by database name.
func (s *Service) ListBackups(r Runner, database string) ([]BackupInfo, error) {
	res, err := s.execRaw(r, buildListBackupsScript(), nil, 20*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 {
		return nil, execResultError(res, EnginePostgreSQL, "读取备份列表失败：")
	}
	out := []BackupInfo{}
	filterDB := strings.TrimSpace(database)
	for _, line := range strings.Split(strings.ReplaceAll(res.Stdout, "\r\n", "\n"), "\n") {
		if !strings.HasPrefix(line, "NEBULA_BACKUP_ITEM=") {
			continue
		}
		val := strings.TrimPrefix(line, "NEBULA_BACKUP_ITEM=")
		parts := strings.Split(val, "|")
		if len(parts) < 3 {
			continue
		}
		file := parts[0]
		if _, err := ValidateBackupFile(file); err != nil {
			continue
		}
		db := BackupDBFromFile(file)
		if filterDB != "" && db != filterDB {
			continue
		}
		size := atoi64Safe(parts[1])
		mtime := atoi64Safe(parts[2])
		out = append(out, BackupInfo{
			File: file, Database: db, SizeBytes: size, SizeHuman: FormatBytes(size),
			Mtime: mtime, CreatedAt: time.Unix(mtime, 0).UTC().Format(time.RFC3339),
			Compressed: strings.HasSuffix(file, ".gz"),
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Mtime != out[j].Mtime {
			return out[i].Mtime > out[j].Mtime
		}
		return out[i].File > out[j].File
	})
	return out, nil
}

// StatBackup checks that a backup exists and returns its size.
func (s *Service) StatBackup(r Runner, file string) (int64, error) {
	f, err := ValidateBackupFile(file)
	if err != nil {
		return 0, err
	}
	res, err := s.execRaw(r, buildBackupStatScript(f), nil, 15*time.Second)
	if err != nil {
		return 0, err
	}
	if res.Code == 4 || strings.Contains(res.Stdout, "NEBULA_BACKUP_NOT_FOUND") {
		return 0, errNotFound("备份文件不存在：" + f)
	}
	if res.Code != 0 {
		return 0, errWithDetails(502, "读取备份文件失败", strings.TrimSpace(res.Stderr))
	}
	return atoi64Safe(strings.TrimSpace(res.Stdout)), nil
}

// StreamBackup writes the backup file content to w.
func (s *Service) StreamBackup(r Runner, file string, w io.Writer) error {
	f, err := ValidateBackupFile(file)
	if err != nil {
		return err
	}
	cmd := buildBackupDownloadScript(f)
	if sr, ok := r.(StreamRunner); ok {
		_, err := sr.Stream(w, cmd, 5*time.Minute)
		if err != nil {
			if strings.Contains(err.Error(), "命令执行超时") {
				return errBad("下载超时")
			}
			return errBadGateway("下载失败：" + err.Error())
		}
		return nil
	}
	res, err := s.execRaw(r, cmd, nil, 2*time.Minute)
	if err != nil {
		return err
	}
	if res.Code != 0 {
		return errBadGateway("下载失败：" + FirstLine(res.Stderr, 200))
	}
	_, err = w.Write([]byte(res.Stdout))
	return err
}

// RestoreBackup restores a backup into an existing database. It requires
// confirm:true and validates the file name strictly.
func (s *Service) RestoreBackup(r Runner, c ConnSpec, database, file string, confirm bool) (map[string]any, error) {
	if !confirm {
		return nil, errBad("危险操作需要 confirm:true 确认：恢复将覆盖目标数据库中的现有对象与数据")
	}
	dbName, err := ValidateIdent(database, "数据库名称")
	if err != nil {
		return nil, err
	}
	f, err := ValidateBackupFile(file)
	if err != nil {
		return nil, err
	}
	if IsSystemDatabase(c.Engine, dbName) {
		return nil, errBad("禁止向系统数据库「" + dbName + "」恢复备份")
	}
	started := time.Now()
	if c.Engine == EnginePostgreSQL {
		ok, err := s.pgDatabaseExists(r, c, dbName)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, errNotFound("数据库「" + dbName + "」不存在")
		}
	} else {
		ok, err := s.mysqlDatabaseExists(r, c, dbName)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, errNotFound("数据库「" + dbName + "」不存在")
		}
	}
	cmd, stdin := buildRestoreScript(c, c.Engine, dbName, f)
	res, err := s.execRaw(r, cmd, stdin, 10*time.Minute)
	if err != nil {
		if oe, ok := asOpError(err); ok {
			return nil, oe
		}
		return nil, err
	}
	if res.Code == 92 || strings.Contains(res.Stderr, "NEBULA_BACKUP_NOT_FOUND") {
		return nil, errNotFound("备份文件不存在：" + f)
	}
	if res.Code != 0 {
		details := strings.TrimSpace(res.Stderr)
		if details == "" {
			details = strings.TrimSpace(res.Stdout)
		}
		var summary string
		if c.Engine == EnginePostgreSQL {
			summary = PgErrorSummary(details)
		} else {
			summary = MySQLErrorSummary(details)
		}
		if summary == "" {
			summary = FirstLine(details, 160)
		}
		return nil, errWithDetails(400, "恢复失败："+summary, details)
	}
	return map[string]any{
		"ok": true, "file": f, "database": dbName,
		"durationMs": time.Since(started).Milliseconds(),
	}, nil
}

// DeleteBackup removes a backup file.
func (s *Service) DeleteBackup(r Runner, file string) (map[string]any, error) {
	f, err := ValidateBackupFile(file)
	if err != nil {
		return nil, err
	}
	res, err := s.execRaw(r, buildBackupDeleteScript(f), nil, 15*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code == 4 || strings.Contains(res.Stdout, "NEBULA_BACKUP_NOT_FOUND") {
		return nil, errNotFound("备份文件不存在：" + f)
	}
	if res.Code != 0 {
		return nil, errWithDetails(502, "删除备份失败", strings.TrimSpace(res.Stderr))
	}
	return map[string]any{"ok": true, "file": f}, nil
}

var _ = strconv.Itoa
var _ = sshpkg.ExecResult{}
