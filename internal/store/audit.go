package store

import (
	"encoding/json"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/models"
)

const MaxAuditEvents = 2000

// AppendAudit writes an audit event directly to SQLite. Never fails the caller.
func (s *Store) AppendAudit(in models.AuditEventInput) models.AuditEvent {
	ev := models.AuditEvent{ID: NewID("aud"), TS: NowISO(), Type: "system", Message: ""}
	if t := strings.ToLower(strings.TrimSpace(in.Type)); t != "" {
		if r := []rune(t); len(r) > 32 {
			t = string(r[:32])
		}
		ev.Type = t
	}
	msg := strings.TrimSpace(RedactAuditText(in.Message))
	if r := []rune(msg); len(r) > 600 {
		msg = string(r[:600])
	}
	ev.Message = msg
	ev.HostID = strings.TrimSpace(in.HostID)
	ev.HostName = strings.TrimSpace(in.HostName)
	if t := strings.TrimSpace(in.HostName); len([]rune(t)) > 120 {
		ev.HostName = string([]rune(t)[:120])
	}
	if len(in.Meta) > 0 {
		redacted := RedactAuditMeta(in.Meta)
		if b, err := json.Marshal(redacted); err == nil && len(b) <= 4000 {
			ev.Meta = redacted
		} else {
			ev.Meta = map[string]any{"summary": "meta 过大已省略"}
		}
	}
	if in.TS != nil {
		switch v := in.TS.(type) {
		case string:
			if v != "" {
				ev.TS = v
			}
		case float64:
			ev.TS = time.UnixMilli(int64(v)).UTC().Format("2006-01-02T15:04:05.000Z")
		}
	}
	metaStr := ""
	if ev.Meta != nil {
		if b, err := json.Marshal(ev.Meta); err == nil {
			metaStr = string(b)
		}
	}
	if ev.Message == "" {
		ev.Message = "（无描述）"
	}
	_, err := s.DB.Exec(`INSERT INTO audit_events(id,ts,type,message,host_id,host_name,meta) VALUES(?,?,?,?,?,?,?)`,
		ev.ID, ev.TS, ev.Type, ev.Message, ev.HostID, ev.HostName, metaStr)
	if err == nil {
		// trim old events beyond MaxAuditEvents
		_, _ = s.DB.Exec(`DELETE FROM audit_events WHERE seq NOT IN (SELECT seq FROM audit_events ORDER BY seq DESC LIMIT ?)`, MaxAuditEvents)
	}
	return ev
}

func auditFromRow(sc interface{ Scan(...any) error }) (models.AuditEvent, error) {
	var ev models.AuditEvent
	var metaStr string
	err := sc.Scan(&ev.ID, &ev.TS, &ev.Type, &ev.Message, &ev.HostID, &ev.HostName, &metaStr)
	if err == nil && metaStr != "" {
		_ = json.Unmarshal([]byte(metaStr), &ev.Meta)
	}
	return ev, err
}

type AuditQuery struct {
	Limit  int
	Offset int
	HostID string
	Type   string
	Q      string
}

type AuditQueryResult struct {
	Events   []models.AuditEvent `json:"events"`
	Total    int                 `json:"total"`
	Limit    int                 `json:"limit"`
	Offset   int                 `json:"offset"`
	HasMore  bool                `json:"hasMore"`
	Counts   map[string]int      `json:"counts"`
	TotalAll int                 `json:"totalAll"`
}

// ListAudit returns events newest-first with filters.
func (s *Store) ListAudit(q AuditQuery) AuditQueryResult {
	limit := q.Limit
	if limit < 1 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	offset := q.Offset
	if offset < 0 {
		offset = 0
	}
	hostID := strings.TrimSpace(q.HostID)
	if hostID == "all" {
		hostID = ""
	}
	typeRaw := strings.TrimSpace(q.Type)
	if typeRaw == "all" {
		typeRaw = ""
	}
	var types []string
	if typeRaw != "" {
		for _, t := range strings.Split(typeRaw, ",") {
			t = strings.ToLower(strings.TrimSpace(t))
			if t != "" {
				types = append(types, t)
			}
		}
	}
	kw := strings.ToLower(strings.TrimSpace(q.Q))

	rows, err := s.DB.Query(`SELECT id,ts,type,message,host_id,host_name,meta FROM audit_events ORDER BY ts DESC, seq DESC LIMIT 5000`)
	if err != nil {
		return AuditQueryResult{Events: []models.AuditEvent{}, Limit: limit, Offset: offset, Counts: map[string]int{}}
	}
	defer rows.Close()
	all := []models.AuditEvent{}
	for rows.Next() {
		ev, err := auditFromRow(rows)
		if err == nil {
			all = append(all, ev)
		}
	}
	counts := map[string]int{}
	totalAll := 0
	for _, e := range all {
		if hostID != "" && e.HostID != hostID {
			continue
		}
		counts[e.Type]++
		totalAll++
		if len(types) > 0 {
			ok := false
			for _, t := range types {
				if strings.ToLower(e.Type) == t {
					ok = true
					break
				}
			}
			if !ok {
				continue
			}
		}
		// keep for page
	}
	filtered := make([]models.AuditEvent, 0, len(all))
	for _, e := range all {
		if hostID != "" && e.HostID != hostID {
			continue
		}
		if len(types) > 0 {
			ok := false
			for _, t := range types {
				if strings.ToLower(e.Type) == t {
					ok = true
					break
				}
			}
			if !ok {
				continue
			}
		}
		if kw != "" {
			match := strings.Contains(strings.ToLower(e.Message), kw) ||
				strings.Contains(strings.ToLower(e.HostName), kw) ||
				strings.Contains(strings.ToLower(e.Type), kw)
			if !match && e.Meta != nil {
				if b, err := json.Marshal(e.Meta); err == nil {
					match = strings.Contains(strings.ToLower(string(b)), kw)
				}
			}
			if !match {
				continue
			}
		}
		filtered = append(filtered, e)
	}
	total := len(filtered)
	page := []models.AuditEvent{}
	if offset < total {
		end := offset + limit
		if end > total {
			end = total
		}
		page = filtered[offset:end]
	}
	return AuditQueryResult{Events: page, Total: total, Limit: limit, Offset: offset, HasMore: offset+len(page) < total, Counts: counts, TotalAll: totalAll}
}

func (s *Store) ClearAudit(hostID string) int {
	hostID = strings.TrimSpace(hostID)
	if hostID != "" {
		res, err := s.DB.Exec(`DELETE FROM audit_events WHERE host_id=?`, hostID)
		if err != nil {
			return 0
		}
		n, _ := res.RowsAffected()
		return int(n)
	}
	var n int
	_ = s.DB.QueryRow(`SELECT COUNT(*) FROM audit_events`).Scan(&n)
	_, _ = s.DB.Exec(`DELETE FROM audit_events`)
	return n
}

func (s *Store) AuditTotal() int {
	n := 0
	_ = s.DB.QueryRow(`SELECT COUNT(*) FROM audit_events`).Scan(&n)
	return n
}

func (s *Store) RecentAudit(limit int) []models.AuditEvent {
	if limit < 0 {
		limit = 0
	}
	rows, err := s.DB.Query(`SELECT id,ts,type,message,host_id,host_name,meta FROM audit_events ORDER BY seq DESC LIMIT ?`, limit)
	if err != nil {
		return []models.AuditEvent{}
	}
	defer rows.Close()
	out := []models.AuditEvent{}
	for rows.Next() {
		if ev, err := auditFromRow(rows); err == nil {
			out = append(out, ev)
		}
	}
	return out
}

func parseIntDefault(s string, def int) int {
	if n, err := strconv.Atoi(strings.TrimSpace(s)); err == nil {
		return n
	}
	return def
}
