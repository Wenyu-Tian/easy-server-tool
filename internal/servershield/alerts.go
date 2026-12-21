package servershield

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Alert is one row of ss_alerts.
type Alert struct {
	ID             string `json:"id"`
	Kind           string `json:"kind"`
	Severity       string `json:"severity"`
	Title          string `json:"title"`
	Detail         string `json:"detail"`
	HostTarget     string `json:"hostTarget"`
	Source         string `json:"source"`
	RefID          string `json:"refId"`
	Status         string `json:"status"`
	CreatedAt      string `json:"createdAt"`
	AcknowledgedAt string `json:"acknowledgedAt"`
}

// WebhookConfig is stored in ss_settings["notify_webhook"].
type WebhookConfig struct {
	URL    string   `json:"url"`
	Secret string   `json:"secret"`
	Events []string `json:"events"`
}

// AlertEventsConfig is stored in ss_settings["alert_events"].
type AlertEventsConfig struct {
	SSHLogin   bool   `json:"ssh_login"`
	PanelLogin bool   `json:"panel_login"`
	Channel    string `json:"channel,omitempty"` // "site" | "webhook" | both
	Site       bool   `json:"site,omitempty"`
	Webhook    bool   `json:"webhook,omitempty"`
}

/* ---------------- settings KV helpers ---------------- */

// getSetting reads a raw value from ss_settings ("" when absent).
func (a *App) getSetting(ctx context.Context, key string) (string, error) {
	db := a.currentDB()
	if db == nil {
		return "", errDBNotReady
	}
	if ctx == nil {
		ctx = context.Background()
	}
	rows, err := db.QueryContext(ctx, `SELECT value FROM ss_settings WHERE key=?`, key)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	if rows.Next() {
		var v string
		if err := rows.Scan(&v); err != nil {
			return "", err
		}
		return v, nil
	}
	return "", rows.Err()
}

// setSetting upserts a JSON-encoded value into ss_settings.
func (a *App) setSetting(ctx context.Context, key string, value any) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	if ctx == nil {
		ctx = context.Background()
	}
	b, err := json.Marshal(value)
	if err != nil {
		return err
	}
	_, err = db.ExecContext(ctx,
		`INSERT INTO ss_settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
		key, string(b), nowISO())
	if err == nil {
		a.invalidateCache("overview")
	}
	return err
}

// settingJSON unmarshals ss_settings[key] into dst (false when missing/invalid).
func (a *App) settingJSON(ctx context.Context, key string, dst any) bool {
	raw, err := a.getSetting(ctx, key)
	if err != nil || strings.TrimSpace(raw) == "" {
		return false
	}
	return json.Unmarshal([]byte(raw), dst) == nil
}

// getBoolSetting reads a boolean setting with a default.
func (a *App) getBoolSetting(ctx context.Context, key string, def bool) bool {
	raw, err := a.getSetting(ctx, key)
	if err != nil || strings.TrimSpace(raw) == "" {
		return def
	}
	var b bool
	if json.Unmarshal([]byte(raw), &b) == nil {
		return b
	}
	return strings.TrimSpace(strings.Trim(raw, `"`)) == "true" || raw == "1"
}

// protectionEnabled reports the master protection switch (default true).
func (a *App) protectionEnabled(ctx context.Context) bool {
	return a.getBoolSetting(ctx, "protection_enabled", true)
}

/* ---------------- events & alerts ---------------- */

// event inserts a row into ss_events and forwards to the optional host event
// sink (contract §1).
func (a *App) event(kind string, payload map[string]any) {
	if a == nil {
		return
	}
	if payload == nil {
		payload = map[string]any{}
	}
	payloadJSON := "{}"
	if b, err := json.Marshal(payload); err == nil {
		payloadJSON = string(b)
	}
	if db := a.currentDB(); db != nil {
		_, _ = db.ExecContext(context.Background(),
			`INSERT INTO ss_events(ts, kind, payload_json) VALUES(?,?,?)`,
			nowISO(), kind, payloadJSON)
	}
	if a.deps.Events != nil {
		a.deps.Events(kind, payload)
	}
}

// alert records an alert in ss_alerts, appends an ss_events row, delivers it
// to a configured Webhook asynchronously and notifies deps.Events.
func (a *App) alert(ctx context.Context, kind, severity, title, detail, source, refID string) {
	if a == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	severity = normalizeSeverity(severity)
	kind = strings.TrimSpace(kind)
	if kind == "" {
		kind = "general"
	}
	title = strings.TrimSpace(title)
	if title == "" {
		title = "安全告警"
	}
	ts := nowISO()
	id := newID("alr")
	payload := map[string]any{
		"alertId":  id,
		"kind":     kind,
		"severity": severity,
		"title":    title,
		"detail":   detail,
		"source":   source,
		"refId":    refID,
		"ts":       ts,
	}
	payloadJSON := "{}"
	if b, err := json.Marshal(payload); err == nil {
		payloadJSON = string(b)
	}
	db := a.currentDB()
	if db != nil {
		_, _ = db.ExecContext(ctx,
			`INSERT INTO ss_alerts(id,kind,severity,title,detail,host_target,source,ref_id,status,created_at,acknowledged_at)
			 VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
			id, kind, severity, clipRunes(title, 200), clipRunes(detail, 2000), "local", clipRunes(source, 64), clipRunes(refID, 128), "open", ts, "")
		_, _ = db.ExecContext(ctx,
			`INSERT INTO ss_events(ts, kind, payload_json) VALUES(?,?,?)`,
			ts, "alert:"+kind, payloadJSON)
	}
	a.invalidateCache("overview")
	a.invalidateCache("alerts")

	if a.deps.Events != nil {
		a.deps.Events("shield.alert", payload)
	}
	// Asynchronous webhook delivery: 5s timeout, no retry.
	if cfg, ok := a.webhookFor(ctx, kind); ok {
		body, _ := json.Marshal(payload)
		go deliverWebhook(cfg, body)
	}
}

func normalizeSeverity(s string) string {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "critical", "high", "严重", "高":
		if strings.EqualFold(strings.TrimSpace(s), "critical") || strings.TrimSpace(s) == "严重" {
			return "critical"
		}
		return "high"
	case "medium", "中":
		return "medium"
	case "low", "info", "低":
		if strings.EqualFold(strings.TrimSpace(s), "info") {
			return "info"
		}
		return "low"
	default:
		return "medium"
	}
}

// webhookFor loads notify_webhook and checks whether kind is subscribed.
func (a *App) webhookFor(ctx context.Context, kind string) (WebhookConfig, bool) {
	var cfg WebhookConfig
	if !a.settingJSON(ctx, "notify_webhook", &cfg) {
		return cfg, false
	}
	cfg.URL = strings.TrimSpace(cfg.URL)
	if cfg.URL == "" || !validWebhookURL(cfg.URL) {
		return cfg, false
	}
	if len(cfg.Events) == 0 {
		return cfg, true
	}
	for _, ev := range cfg.Events {
		ev = strings.TrimSpace(ev)
		if ev == "" {
			continue
		}
		if ev == "*" || ev == "all" || ev == "alert" || ev == kind || strings.EqualFold(ev, kind) {
			return cfg, true
		}
	}
	return cfg, false
}

func validWebhookURL(raw string) bool {
	if raw == "" || strings.ContainsAny(raw, " \t\r\n\"'") {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return false
	}
	return u.Host != ""
}

// signWebhook computes the X-Nebula-Signature value for body.
func signWebhook(secret string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write(body)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

func deliverWebhook(cfg WebhookConfig, body []byte) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.URL, bytes.NewReader(body))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "NebulaConsole-ServerShield/"+PluginVersion)
	req.Header.Set("X-Nebula-Signature", signWebhook(cfg.Secret, body))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
}

/* ---------------- alert listing helpers ---------------- */

func scanAlert(sc interface{ Scan(...any) error }) (Alert, error) {
	var al Alert
	err := sc.Scan(&al.ID, &al.Kind, &al.Severity, &al.Title, &al.Detail, &al.HostTarget, &al.Source, &al.RefID, &al.Status, &al.CreatedAt, &al.AcknowledgedAt)
	return al, err
}

// listAlerts returns alerts filtered by status/severity with pagination.
func (a *App) listAlerts(ctx context.Context, status, severity string, page, pageSize int) ([]Alert, int, map[string]int, error) {
	db := a.currentDB()
	if db == nil {
		return nil, 0, nil, errDBNotReady
	}
	if ctx == nil {
		ctx = context.Background()
	}
	status = strings.ToLower(strings.TrimSpace(status))
	switch status {
	case "ack":
		status = "acknowledged"
	case "all", "":
		status = ""
	}
	severity = strings.ToLower(strings.TrimSpace(severity))
	where := []string{"1=1"}
	args := []any{}
	if status != "" {
		where = append(where, "status=?")
		args = append(args, status)
	}
	if severity != "" && severity != "all" {
		where = append(where, "severity=?")
		args = append(args, severity)
	}
	cond := strings.Join(where, " AND ")

	// counts over open alerts (unfiltered)
	counts := map[string]int{"open": 0, "high": 0, "medium": 0, "low": 0}
	crows, err := db.QueryContext(ctx, `SELECT severity, COUNT(*) FROM ss_alerts WHERE status='open' GROUP BY severity`)
	if err == nil {
		for crows.Next() {
			var sev string
			var n int
			if crows.Scan(&sev, &n) == nil {
				counts["open"] += n
				if _, ok := counts[sev]; ok {
					counts[sev] += n
				} else if sev == "critical" {
					counts["high"] += n
				}
			}
		}
		_ = crows.Close()
	}

	total := 0
	if rows, err := db.QueryContext(ctx, `SELECT COUNT(*) FROM ss_alerts WHERE `+cond, args...); err == nil {
		if rows.Next() {
			_ = rows.Scan(&total)
		}
		_ = rows.Close()
	}
	if page < 1 {
		page = 1
	}
	if pageSize < 1 {
		pageSize = 50
	}
	if pageSize > 200 {
		pageSize = 200
	}
	offset := (page - 1) * pageSize
	q := `SELECT id,kind,severity,title,detail,host_target,source,ref_id,status,created_at,acknowledged_at FROM ss_alerts WHERE ` + cond + ` ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
	qargs := append(append([]any{}, args...), pageSize, offset)
	rows, err := db.QueryContext(ctx, q, qargs...)
	if err != nil {
		return nil, 0, counts, err
	}
	defer rows.Close()
	items := []Alert{}
	for rows.Next() {
		if al, err := scanAlert(rows); err == nil {
			items = append(items, al)
		}
	}
	return items, total, counts, rows.Err()
}

// ackAlert marks one alert acknowledged. Returns sql.ErrNoRows when missing.
func (a *App) ackAlert(ctx context.Context, id string) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	if ctx == nil {
		ctx = context.Background()
	}
	rows, err := db.QueryContext(ctx, `SELECT status FROM ss_alerts WHERE id=?`, id)
	if err != nil {
		return err
	}
	found := rows.Next()
	_ = rows.Close()
	if !found {
		return sql.ErrNoRows
	}
	if _, err := db.ExecContext(ctx, `UPDATE ss_alerts SET status='acknowledged', acknowledged_at=? WHERE id=? AND status<>'acknowledged'`, nowISO(), id); err != nil {
		return err
	}
	a.invalidateCache("overview")
	a.invalidateCache("alerts")
	return nil
}

func (a *App) ackAllAlerts(ctx context.Context) (int, error) {
	db := a.currentDB()
	if db == nil {
		return 0, errDBNotReady
	}
	if ctx == nil {
		ctx = context.Background()
	}
	res, err := db.ExecContext(ctx, `UPDATE ss_alerts SET status='acknowledged', acknowledged_at=? WHERE status='open'`, nowISO())
	if err != nil {
		return 0, err
	}
	n, _ := res.RowsAffected()
	a.invalidateCache("overview")
	a.invalidateCache("alerts")
	return int(n), nil
}

func (a *App) clearAlerts(ctx context.Context) (int, error) {
	db := a.currentDB()
	if db == nil {
		return 0, errDBNotReady
	}
	if ctx == nil {
		ctx = context.Background()
	}
	res, err := db.ExecContext(ctx, `DELETE FROM ss_alerts`)
	if err != nil {
		return 0, err
	}
	n, _ := res.RowsAffected()
	a.invalidateCache("overview")
	a.invalidateCache("alerts")
	return int(n), nil
}

// errAlertNotFound is returned when an alert id does not exist.
var errAlertNotFound = errors.New("告警不存在")
