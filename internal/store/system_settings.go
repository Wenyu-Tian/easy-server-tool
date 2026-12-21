package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// SystemSettingsKVKey is the kv table key holding the System Settings Center document.
const SystemSettingsKVKey = "systemSettings"

// SysAlertTask is a lightweight built-in alert task for the Settings Center.
type SysAlertTask struct {
	ID        string   `json:"id"`
	Title     string   `json:"title"`
	Enabled   bool     `json:"enabled"`
	Methods   []string `json:"methods"`
	Events    []string `json:"events"`
	CreatedAt string   `json:"createdAt"`
	UpdatedAt string   `json:"updatedAt"`
}

// SysAlertLog is one triggered alert record.
type SysAlertLog struct {
	ID        string `json:"id"`
	TS        string `json:"ts"`
	TaskID    string `json:"taskId"`
	TaskTitle string `json:"taskTitle"`
	Event     string `json:"event"`
	Message   string `json:"message"`
	Result    string `json:"result"`
	OK        bool   `json:"ok"`
}

// GetSystemSettingsRaw loads the persisted System Settings Center document (nil when absent).
func (s *Store) GetSystemSettingsRaw() map[string]any {
	var doc map[string]any
	if err := s.GetKV(SystemSettingsKVKey, &doc); err != nil || doc == nil {
		return nil
	}
	return doc
}

// SaveSystemSettingsRaw persists the System Settings Center document.
func (s *Store) SaveSystemSettingsRaw(doc map[string]any) error {
	return s.SetKV(SystemSettingsKVKey, doc)
}

/* ---------------- sys_alerts ---------------- */

func scanSysAlert(sc interface{ Scan(...any) error }) (SysAlertTask, error) {
	var t SysAlertTask
	var enabled int
	var methods, events string
	err := sc.Scan(&t.ID, &t.Title, &enabled, &methods, &events, &t.CreatedAt, &t.UpdatedAt)
	t.Enabled = enabled != 0
	_ = json.Unmarshal([]byte(methods), &t.Methods)
	_ = json.Unmarshal([]byte(events), &t.Events)
	if t.Methods == nil {
		t.Methods = []string{}
	}
	if t.Events == nil {
		t.Events = []string{}
	}
	return t, err
}

// ListSysAlerts returns all alert tasks newest first.
func (s *Store) ListSysAlerts() ([]SysAlertTask, error) {
	rows, err := s.DB.Query(`SELECT id,title,enabled,methods,events,created_at,updated_at FROM sys_alerts ORDER BY created_at DESC, id DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SysAlertTask{}
	for rows.Next() {
		t, err := scanSysAlert(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// GetSysAlert loads one alert task.
func (s *Store) GetSysAlert(id string) (*SysAlertTask, error) {
	t, err := scanSysAlert(s.DB.QueryRow(`SELECT id,title,enabled,methods,events,created_at,updated_at FROM sys_alerts WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &t, nil
}

// CreateSysAlert inserts a new alert task.
func (s *Store) CreateSysAlert(title string, enabled bool, methods, events []string) (*SysAlertTask, error) {
	ts := NowISO()
	t := SysAlertTask{
		ID:        NewID("alt"),
		Title:     strings.TrimSpace(title),
		Enabled:   enabled,
		Methods:   methods,
		Events:    events,
		CreatedAt: ts,
		UpdatedAt: ts,
	}
	if t.Methods == nil {
		t.Methods = []string{}
	}
	if t.Events == nil {
		t.Events = []string{}
	}
	mb, _ := json.Marshal(t.Methods)
	eb, _ := json.Marshal(t.Events)
	en := 0
	if t.Enabled {
		en = 1
	}
	if _, err := s.DB.Exec(`INSERT INTO sys_alerts(id,title,enabled,methods,events,created_at,updated_at) VALUES(?,?,?,?,?,?,?)`,
		t.ID, t.Title, en, string(mb), string(eb), t.CreatedAt, t.UpdatedAt); err != nil {
		return nil, err
	}
	return &t, nil
}

// UpdateSysAlert patches an existing alert task; nil fields are left unchanged.
func (s *Store) UpdateSysAlert(id string, title *string, enabled *bool, methods, events []string) (*SysAlertTask, error) {
	cur, err := s.GetSysAlert(id)
	if err != nil {
		return nil, err
	}
	if cur == nil {
		return nil, nil
	}
	if title != nil {
		cur.Title = strings.TrimSpace(*title)
	}
	if enabled != nil {
		cur.Enabled = *enabled
	}
	if methods != nil {
		cur.Methods = methods
	}
	if events != nil {
		cur.Events = events
	}
	cur.UpdatedAt = NowISO()
	mb, _ := json.Marshal(cur.Methods)
	eb, _ := json.Marshal(cur.Events)
	en := 0
	if cur.Enabled {
		en = 1
	}
	if _, err := s.DB.Exec(`UPDATE sys_alerts SET title=?,enabled=?,methods=?,events=?,updated_at=? WHERE id=?`,
		cur.Title, en, string(mb), string(eb), cur.UpdatedAt, id); err != nil {
		return nil, err
	}
	return cur, nil
}

// DeleteSysAlert removes an alert task.
func (s *Store) DeleteSysAlert(id string) (bool, error) {
	res, err := s.DB.Exec(`DELETE FROM sys_alerts WHERE id=?`, id)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

/* ---------------- sys_alert_logs ---------------- */

// AppendSysAlertLog records one alert trigger result and trims old rows.
func (s *Store) AppendSysAlertLog(taskID, taskTitle, event, message, result string, ok bool) SysAlertLog {
	lg := SysAlertLog{
		ID:        NewID("algl"),
		TS:        NowISO(),
		TaskID:    taskID,
		TaskTitle: strings.TrimSpace(taskTitle),
		Event:     event,
		Message:   truncRunes(strings.TrimSpace(message), 400),
		Result:    truncRunes(strings.TrimSpace(result), 400),
		OK:        ok,
	}
	okv := 0
	if ok {
		okv = 1
	}
	if _, err := s.DB.Exec(`INSERT INTO sys_alert_logs(id,ts,task_id,task_title,event,message,result,ok) VALUES(?,?,?,?,?,?,?,?)`,
		lg.ID, lg.TS, lg.TaskID, lg.TaskTitle, lg.Event, lg.Message, lg.Result, okv); err != nil {
		return lg
	}
	_, _ = s.DB.Exec(`DELETE FROM sys_alert_logs WHERE seq NOT IN (SELECT seq FROM sys_alert_logs ORDER BY seq DESC LIMIT 1000)`)
	return lg
}

// ListSysAlertLogs returns recent alert logs newest first.
func (s *Store) ListSysAlertLogs(limit int) ([]SysAlertLog, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	rows, err := s.DB.Query(`SELECT id,ts,task_id,task_title,event,message,result,ok FROM sys_alert_logs ORDER BY seq DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SysAlertLog{}
	for rows.Next() {
		var lg SysAlertLog
		var ok int
		if err := rows.Scan(&lg.ID, &lg.TS, &lg.TaskID, &lg.TaskTitle, &lg.Event, &lg.Message, &lg.Result, &ok); err != nil {
			return nil, err
		}
		lg.OK = ok != 0
		out = append(out, lg)
	}
	return out, rows.Err()
}

// ClearSysAlertLogs removes all alert logs and returns the count removed.
func (s *Store) ClearSysAlertLogs() int {
	res, err := s.DB.Exec(`DELETE FROM sys_alert_logs`)
	if err != nil {
		return 0
	}
	n, _ := res.RowsAffected()
	return int(n)
}

/* ---------------- backup dir override helpers ---------------- */

// BackupNames returns the set of backup file names currently present in the backup dir.
func (s *Store) BackupNames() []string {
	list, _ := s.ListBackups()
	out := make([]string, 0, len(list))
	for _, b := range list {
		out = append(out, b.Name)
	}
	sort.Strings(out)
	return out
}

// WriteUploadedBackup stores an uploaded SQLite backup (.db) into the backup
// directory after validating the SQLite header. Returns the stored name.
func (s *Store) WriteUploadedBackup(fileName string, data []byte) (string, error) {
	if len(data) < 100 || string(data[:16]) != "SQLite format 3\x00" {
		return "", ErrInvalidBackup
	}
	base := sanitizeBackupBase(fileName)
	if base == "" {
		return "", ErrBadBackupName
	}
	if !strings.HasSuffix(strings.ToLower(base), ".db") {
		base += ".db"
	}
	dir := s.backupDir()
	if err := s.ensureDir(dir); err != nil {
		return "", err
	}
	dst := uniqueBackupPath(dir, base)
	if err := writeFileExclusive(dst, data); err != nil {
		return "", err
	}
	if err := CheckSQLiteFile(dst); err != nil {
		_ = removeFile(dst)
		return "", err
	}
	return baseNameOf(dst), nil
}

func (s *Store) ensureDir(dir string) error {
	return mkdirAll0700(dir)
}

func sanitizeBackupBase(name string) string {
	name = strings.TrimSpace(name)
	if i := strings.LastIndexAny(name, `/\`); i >= 0 {
		name = name[i+1:]
	}
	name = strings.TrimPrefix(name, ".")
	var b strings.Builder
	for _, r := range name {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '.', r == '_', r == '-':
			b.WriteRune(r)
		default:
			b.WriteRune('_')
		}
	}
	out := b.String()
	if len(out) > 100 {
		out = out[len(out)-100:]
	}
	if out == "" || !strings.Contains(out, ".") {
		if out == "" {
			return ""
		}
	}
	return out
}

func mkdirAll0700(dir string) error                     { return os.MkdirAll(dir, 0o700) }
func writeFileExclusive(path string, data []byte) error { return os.WriteFile(path, data, 0o600) }
func removeFile(path string) error                      { return os.Remove(path) }
func baseNameOf(path string) string                     { return filepath.Base(path) }
