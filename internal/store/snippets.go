package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"sort"
	"strings"

	"github.com/nebula-console/nebula/internal/models"
)

type SnippetInput struct {
	Name        *string          `json:"name"`
	Command     *string          `json:"command"`
	Description *string          `json:"description"`
	Category    *string          `json:"category"`
	Tags        *json.RawMessage `json:"tags"`
	AppendEnter *bool            `json:"appendEnter"`
	ActionMode  *string          `json:"actionMode"`
}

func NormalizeTags(raw json.RawMessage) []string {
	var arr []string
	if len(raw) == 0 {
		return []string{}
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		arr = strings.FieldsFunc(s, func(r rune) bool {
			return r == ',' || r == '，' || r == ';' || r == '；' || r == '\n' || r == '\r'
		})
	} else {
		_ = json.Unmarshal(raw, &arr)
	}
	seen := map[string]bool{}
	out := []string{}
	for _, t := range arr {
		t = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(t), "#"))
		if r := []rune(t); len(r) > 20 {
			t = string(r[:20])
		}
		key := strings.ToLower(t)
		if t == "" || seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, t)
		if len(out) >= 10 {
			break
		}
	}
	return out
}

const snippetCols = `id,name,command,description,category,tags,append_enter,action_mode,created_at,updated_at`

func scanSnippet(sc interface{ Scan(...any) error }) (models.Snippet, error) {
	var m models.Snippet
	var tags string
	var ae int
	err := sc.Scan(&m.ID, &m.Name, &m.Command, &m.Description, &m.Category, &tags, &ae, &m.ActionMode, &m.CreatedAt, &m.UpdatedAt)
	m.AppendEnter = ae != 0
	_ = json.Unmarshal([]byte(tags), &m.Tags)
	if m.Tags == nil {
		m.Tags = []string{}
	}
	return m, err
}

func (s *Store) ListSnippets() ([]models.Snippet, error) {
	rows, err := s.DB.Query(`SELECT ` + snippetCols + ` FROM snippets`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []models.Snippet{}
	for rows.Next() {
		m, err := scanSnippet(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	return out, rows.Err()
}

func (s *Store) GetSnippet(id string) (*models.Snippet, error) {
	m, err := scanSnippet(s.DB.QueryRow(`SELECT `+snippetCols+` FROM snippets WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &m, nil
}

func (s *Store) CreateSnippet(in SnippetInput) (*models.Snippet, string, int, error) {
	name := ""
	if in.Name != nil {
		name = strings.TrimSpace(*in.Name)
	}
	cmd := ""
	if in.Command != nil {
		cmd = strings.TrimSpace(*in.Command)
	}
	if name == "" {
		return nil, "命令名称不能为空", 400, nil
	}
	if cmd == "" {
		return nil, "命令内容不能为空", 400, nil
	}
	if len([]rune(cmd)) > 8000 {
		return nil, "命令内容不能超过 8000 个字符", 400, nil
	}
	ts := NowISO()
	m := models.Snippet{ID: NewID("snip"), Name: truncRunes(name, 80), Command: cmd, Category: "通用", Tags: []string{}, AppendEnter: true, ActionMode: "send", CreatedAt: ts, UpdatedAt: ts}
	if in.Description != nil {
		m.Description = truncRunes(strings.TrimSpace(*in.Description), 300)
	}
	if in.Category != nil && strings.TrimSpace(*in.Category) != "" {
		m.Category = truncRunes(strings.TrimSpace(*in.Category), 30)
	}
	if in.Tags != nil {
		m.Tags = NormalizeTags(*in.Tags)
	}
	if in.AppendEnter != nil {
		m.AppendEnter = *in.AppendEnter
	}
	if in.ActionMode != nil && *in.ActionMode == "copy" {
		m.ActionMode = "copy"
	}
	tags, _ := json.Marshal(m.Tags)
	ae := 0
	if m.AppendEnter {
		ae = 1
	}
	_, err := s.DB.Exec(`INSERT INTO snippets(`+snippetCols+`) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		m.ID, m.Name, m.Command, m.Description, m.Category, string(tags), ae, m.ActionMode, m.CreatedAt, m.UpdatedAt)
	if err != nil {
		return nil, "保存失败", 500, err
	}
	return &m, "", 201, nil
}

func (s *Store) UpdateSnippet(id string, in SnippetInput) (*models.Snippet, string, int, error) {
	cur, err := s.GetSnippet(id)
	if err != nil {
		return nil, "更新失败", 500, err
	}
	if cur == nil {
		return nil, "快捷命令不存在", 404, nil
	}
	if in.Name != nil {
		v := strings.TrimSpace(*in.Name)
		if v == "" {
			return nil, "命令名称不能为空", 400, nil
		}
		cur.Name = truncRunes(v, 80)
	}
	if in.Command != nil {
		v := strings.TrimSpace(*in.Command)
		if v == "" {
			return nil, "命令内容不能为空", 400, nil
		}
		if len([]rune(v)) > 8000 {
			return nil, "命令内容不能超过 8000 个字符", 400, nil
		}
		cur.Command = v
	}
	if in.Description != nil {
		cur.Description = truncRunes(strings.TrimSpace(*in.Description), 300)
	}
	if in.Category != nil {
		c := truncRunes(strings.TrimSpace(*in.Category), 30)
		if c == "" {
			c = "通用"
		}
		cur.Category = c
	}
	if in.Tags != nil {
		cur.Tags = NormalizeTags(*in.Tags)
	}
	if in.AppendEnter != nil {
		cur.AppendEnter = *in.AppendEnter
	}
	if in.ActionMode != nil {
		if *in.ActionMode == "copy" {
			cur.ActionMode = "copy"
		} else {
			cur.ActionMode = "send"
		}
	}
	cur.UpdatedAt = NowISO()
	tags, _ := json.Marshal(cur.Tags)
	ae := 0
	if cur.AppendEnter {
		ae = 1
	}
	_, err = s.DB.Exec(`UPDATE snippets SET name=?,command=?,description=?,category=?,tags=?,append_enter=?,action_mode=?,updated_at=? WHERE id=?`,
		cur.Name, cur.Command, cur.Description, cur.Category, string(tags), ae, cur.ActionMode, cur.UpdatedAt, id)
	if err != nil {
		return nil, "更新失败", 500, err
	}
	return cur, "", 200, nil
}

func (s *Store) DeleteSnippet(id string) (*models.Snippet, string, int, error) {
	cur, err := s.GetSnippet(id)
	if err != nil {
		return nil, "删除失败", 500, err
	}
	if cur == nil {
		return nil, "快捷命令不存在", 404, nil
	}
	if _, err := s.DB.Exec(`DELETE FROM snippets WHERE id=?`, id); err != nil {
		return nil, "删除失败", 500, err
	}
	return cur, "", 200, nil
}

func truncRunes(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n])
	}
	return s
}

// ---------------- Settings ----------------

func (s *Store) GetSettings() map[string]any {
	out := map[string]any{"recordingEnabled": strings.TrimSpace(os.Getenv("SESSION_RECORDING")) != "false"}
	rows, err := s.DB.Query(`SELECT key, value FROM settings`)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var k, v string
		if rows.Scan(&k, &v) == nil {
			var anyv any
			if json.Unmarshal([]byte(v), &anyv) == nil {
				out[k] = anyv
			} else {
				out[k] = v
			}
		}
	}
	return out
}

func (s *Store) UpdateSettings(patch map[string]any) map[string]any {
	cur := s.GetSettings()
	for k, v := range patch {
		cur[k] = v
	}
	for k, v := range cur {
		b, _ := json.Marshal(v)
		_, _ = s.DB.Exec(`INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, k, string(b))
	}
	return cur
}

// ---------------- Sessions ----------------

const sessionCols = `id,host_id,host_name,host,port,username,title,started_at,ended_at,status,bytes_in,bytes_out,close_reason,client_ip,has_log,log_truncated`

func scanSession(sc interface{ Scan(...any) error }) (models.SessionSummary, error) {
	var m models.SessionSummary
	var hl, lt int
	err := sc.Scan(&m.ID, &m.HostID, &m.HostName, &m.Host, &m.Port, &m.Username, &m.Title, &m.StartedAt, &m.EndedAt, &m.Status,
		&m.BytesIn, &m.BytesOut, &m.CloseReason, &m.ClientIP, &hl, &lt)
	m.HasLog = hl != 0
	m.LogTruncated = lt != 0
	return m, err
}

// UpsertSession inserts or merges a session summary.
func (s *Store) UpsertSession(m models.SessionSummary) error {
	s.Lock()
	defer s.Unlock()
	cur, err := scanSession(s.DB.QueryRow(`SELECT `+sessionCols+` FROM sessions WHERE id=?`, m.ID))
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if err == nil {
		// merge non-zero fields from m onto cur
		if m.HostID != "" {
			cur.HostID = m.HostID
		}
		if m.HostName != "" {
			cur.HostName = m.HostName
		}
		if m.Host != "" {
			cur.Host = m.Host
		}
		if m.Port != 0 {
			cur.Port = m.Port
		}
		if m.Username != "" {
			cur.Username = m.Username
		}
		if m.Title != "" {
			cur.Title = m.Title
		}
		if m.StartedAt != "" {
			cur.StartedAt = m.StartedAt
		}
		if m.EndedAt != "" {
			cur.EndedAt = m.EndedAt
		}
		if m.Status != "" {
			cur.Status = m.Status
		}
		if m.BytesIn != 0 {
			cur.BytesIn = m.BytesIn
		}
		if m.BytesOut != 0 {
			cur.BytesOut = m.BytesOut
		}
		if m.CloseReason != "" {
			cur.CloseReason = m.CloseReason
		}
		if m.ClientIP != "" {
			cur.ClientIP = m.ClientIP
		}
		if m.HasLog {
			cur.HasLog = true
		}
		if m.LogTruncated {
			cur.LogTruncated = true
		}
		m = cur
	}
	hl, lt := 0, 0
	if m.HasLog {
		hl = 1
	}
	if m.LogTruncated {
		lt = 1
	}
	_, err = s.DB.Exec(`INSERT INTO sessions(`+sessionCols+`) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET host_id=excluded.host_id,host_name=excluded.host_name,host=excluded.host,port=excluded.port,username=excluded.username,
		title=excluded.title,started_at=excluded.started_at,ended_at=excluded.ended_at,status=excluded.status,bytes_in=excluded.bytes_in,bytes_out=excluded.bytes_out,
		close_reason=excluded.close_reason,client_ip=excluded.client_ip,has_log=excluded.has_log,log_truncated=excluded.log_truncated`,
		m.ID, m.HostID, m.HostName, m.Host, m.Port, m.Username, m.Title, m.StartedAt, m.EndedAt, m.Status, m.BytesIn, m.BytesOut, m.CloseReason, m.ClientIP, hl, lt)
	return err
}

func (s *Store) ListSessions(limit int) ([]models.SessionSummary, error) {
	if limit < 1 {
		limit = 50
	}
	if limit > 500 {
		limit = 500
	}
	rows, err := s.DB.Query(`SELECT `+sessionCols+` FROM sessions ORDER BY started_at DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []models.SessionSummary{}
	for rows.Next() {
		m, err := scanSession(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Store) GetSession(id string) (*models.SessionSummary, error) {
	m, err := scanSession(s.DB.QueryRow(`SELECT `+sessionCols+` FROM sessions WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &m, nil
}

func (s *Store) DeleteSession(id string) (bool, error) {
	res, err := s.DB.Exec(`DELETE FROM sessions WHERE id=?`, id)
	if err != nil {
		return false, err
	}
	_, _ = s.DB.Exec(`DELETE FROM session_logs WHERE session_id=?`, id)
	n, _ := res.RowsAffected()
	return n > 0, nil
}

func (s *Store) SaveSessionOutput(id, output string, truncated bool) {
	lt := 0
	if truncated {
		lt = 1
	}
	_, _ = s.DB.Exec(`INSERT INTO session_logs(session_id,output,truncated,updated_at) VALUES(?,?,?,?)
		ON CONFLICT(session_id) DO UPDATE SET output=excluded.output,truncated=excluded.truncated,updated_at=excluded.updated_at`, id, output, lt, NowISO())
	_, _ = s.DB.Exec(`UPDATE sessions SET has_log=1, log_truncated=? WHERE id=?`, lt, id)
}

func (s *Store) ReadSessionOutput(id string) (string, bool) {
	var out string
	var lt int
	err := s.DB.QueryRow(`SELECT output,truncated FROM session_logs WHERE session_id=?`, id).Scan(&out, &lt)
	if err != nil {
		return "", false
	}
	return out, lt != 0
}

func (s *Store) DeleteSessionOutput(id string) {
	_, _ = s.DB.Exec(`DELETE FROM session_logs WHERE session_id=?`, id)
}
