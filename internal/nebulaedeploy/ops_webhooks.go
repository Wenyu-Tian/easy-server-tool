package nebulaedeploy

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Webhook event catalogue (v1). Subscriptions may use "*" or any of these.
var knownWebhookEvents = []string{
	"deploy.succeeded",
	"deploy.failed",
	"deploy.rolled_back",
	"rolled_back",
	"recover",
	"db.backup.failed",
	"domain.active",
	"quota.exceeded",
	"confirmation.pending",
	"disk.low",
	"app.created",
	"maintenance.failed",
	"webhook.test",
}

// webhookEventGroups maps event aliases to a canonical group. Subscribing to
// any member receives events emitted under any other member of the group.
var webhookEventGroups = [][]string{
	{"rolled_back", "deploy.rolled_back"},
	{"confirmation.pending", "deploy.confirm.pending"},
}

// normalizeWebhookEventType maps internal/host event names to the webhook
// event type exposed to subscribers.
func normalizeWebhookEventType(kind string) string {
	switch kind {
	case "deploy.confirm.pending":
		return "confirmation.pending"
	}
	if strings.TrimSpace(kind) == "" {
		return "unknown"
	}
	return kind
}

func webhookEventMatches(subscribed []string, eventType string) bool {
	for _, s := range subscribed {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if s == "*" || s == eventType {
			return true
		}
		for _, g := range webhookEventGroups {
			inGroupS, inGroupE := false, false
			for _, m := range g {
				if m == s {
					inGroupS = true
				}
				if m == eventType {
					inGroupE = true
				}
			}
			if inGroupS && inGroupE {
				return true
			}
		}
	}
	return false
}

// Webhook is a subscription record. SecretEnc is never exposed over APIs.
type Webhook struct {
	ID           string   `json:"id"`
	User         string   `json:"user,omitempty"`
	Name         string   `json:"name"`
	URL          string   `json:"url"`
	Events       []string `json:"events"`
	SecretEnc    string   `json:"-"`
	SecretHint   string   `json:"secretHint,omitempty"`
	TimeoutMs    int      `json:"timeoutMs"`
	MaxAttempts  int      `json:"maxAttempts"`
	RetryBaseMs  int      `json:"retryBaseMs"`
	Enabled      bool     `json:"enabled"`
	AllowPrivate bool     `json:"allowPrivate"`
	CreatedAt    string   `json:"createdAt"`
	UpdatedAt    string   `json:"updatedAt"`
	DeletedAt    string   `json:"-"`
}

// WebhookDelivery is one delivery attempt log row.
type WebhookDelivery struct {
	ID             string `json:"id"`
	WebhookID      string `json:"webhookId"`
	EventID        string `json:"eventId,omitempty"`
	EventType      string `json:"eventType"`
	URL            string `json:"url"`
	Status         string `json:"status"` // pending | retrying | success | failed
	Attempts       int    `json:"attempts"`
	MaxAttempts    int    `json:"maxAttempts"`
	LastStatusCode int    `json:"lastStatusCode"`
	LastError      string `json:"lastError,omitempty"`
	RequestBody    string `json:"-"`
	ResponseBody   string `json:"responseBody,omitempty"`
	NextAttemptAt  string `json:"nextAttemptAt,omitempty"`
	CreatedAt      string `json:"createdAt"`
	UpdatedAt      string `json:"updatedAt"`
	FinishedAt     string `json:"finishedAt,omitempty"`
	DurationMs     int64  `json:"durationMs"`
	Signature      string `json:"-"`
}

const webhookCols = `id,user,name,url,events_json,secret_enc,secret_hint,timeout_ms,max_attempts,retry_base_ms,enabled,allow_private,created_at,updated_at,deleted_at`

func scanWebhook(row interface{ Scan(...any) error }) (*Webhook, error) {
	var w Webhook
	var events string
	var enabled, allowPriv int
	var deleted string
	if err := row.Scan(&w.ID, &w.User, &w.Name, &w.URL, &events, &w.SecretEnc, &w.SecretHint, &w.TimeoutMs, &w.MaxAttempts, &w.RetryBaseMs, &enabled, &allowPriv, &w.CreatedAt, &w.UpdatedAt, &deleted); err != nil {
		return nil, err
	}
	w.Events = []string{}
	_ = json.Unmarshal([]byte(events), &w.Events)
	w.Enabled = enabled != 0
	w.AllowPrivate = allowPriv != 0
	w.DeletedAt = deleted
	return &w, nil
}

func (a *App) getWebhook(ctx context.Context, id string) (*Webhook, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	row := queryRowContext(ctx, db, `SELECT `+webhookCols+` FROM nd_webhooks WHERE id=? AND deleted_at=''`, id)
	w, err := scanWebhook(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return w, err
}

func (a *App) listWebhooks(ctx context.Context, user string) ([]Webhook, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	rows, err := db.QueryContext(ctx, `SELECT `+webhookCols+` FROM nd_webhooks WHERE user=? AND deleted_at='' ORDER BY created_at DESC`, user)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Webhook{}
	for rows.Next() {
		if w, err := scanWebhook(rows); err == nil {
			out = append(out, *w)
		}
	}
	return out, nil
}

func (a *App) insertWebhook(ctx context.Context, w *Webhook) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `INSERT INTO nd_webhooks(id,user,name,url,events_json,secret_enc,secret_hint,timeout_ms,max_attempts,retry_base_ms,enabled,allow_private,created_at,updated_at,deleted_at)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		w.ID, w.User, w.Name, w.URL, marshalJSON(w.Events), w.SecretEnc, w.SecretHint, w.TimeoutMs, w.MaxAttempts, w.RetryBaseMs, boolInt(w.Enabled), boolInt(w.AllowPrivate), w.CreatedAt, w.UpdatedAt, "")
	return err
}

func (a *App) updateWebhook(ctx context.Context, w *Webhook) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	w.UpdatedAt = nowISO()
	_, err := db.ExecContext(ctx, `UPDATE nd_webhooks SET name=?,url=?,events_json=?,secret_enc=?,secret_hint=?,timeout_ms=?,max_attempts=?,retry_base_ms=?,enabled=?,allow_private=?,updated_at=? WHERE id=?`,
		w.Name, w.URL, marshalJSON(w.Events), w.SecretEnc, w.SecretHint, w.TimeoutMs, w.MaxAttempts, w.RetryBaseMs, boolInt(w.Enabled), boolInt(w.AllowPrivate), w.UpdatedAt, w.ID)
	return err
}

func (a *App) softDeleteWebhook(ctx context.Context, id string) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `UPDATE nd_webhooks SET deleted_at=?, updated_at=? WHERE id=?`, nowISO(), nowISO(), id)
	return err
}

/* ---------------- URL / SSRF validation ---------------- */

func isBlockedWebhookIP(ip net.IP, allowPrivate bool) bool {
	if ip == nil {
		return true
	}
	if v4 := ip.To4(); v4 != nil {
		ip = v4
	}
	// Always block unspecified / multicast / link-local (cloud metadata lives here).
	if ip.IsUnspecified() || ip.IsMulticast() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsInterfaceLocalMulticast() {
		return true
	}
	if ip.IsLoopback() || ip.IsPrivate() {
		return !allowPrivate
	}
	if v4 := ip.To4(); v4 != nil {
		// 100.64.0.0/10 (CGNAT) and 0.0.0.0/8
		if v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127 {
			return !allowPrivate
		}
		if v4[0] == 0 {
			return true
		}
	}
	return false
}

// validateWebhookURL enforces basic SSRF protection: http/https only, no
// embedded credentials, host must resolve to public addresses unless
// allowPrivate is set.
func validateWebhookURL(ctx context.Context, raw string, allowPrivate bool) *apiError {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > 2048 {
		return newAPIError(400, "ND_E_VALIDATION", "webhook URL 不能为空且长度需 ≤ 2048", map[string]any{"field": "url"})
	}
	u, err := url.Parse(raw)
	if err != nil {
		return newAPIError(400, "ND_E_VALIDATION", "webhook URL 格式不合法", map[string]any{"field": "url"})
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return newAPIError(400, "ND_E_VALIDATION", "webhook URL 只支持 http/https", map[string]any{"field": "url", "reason": "bad_scheme"})
	}
	if u.Host == "" {
		return newAPIError(400, "ND_E_VALIDATION", "webhook URL 缺少主机名", map[string]any{"field": "url"})
	}
	if u.User != nil {
		return newAPIError(400, "ND_E_VALIDATION", "webhook URL 不允许内嵌用户名/密码", map[string]any{"field": "url", "reason": "userinfo"})
	}
	host := u.Hostname()
	if host == "" {
		return newAPIError(400, "ND_E_VALIDATION", "webhook URL 缺少主机名", map[string]any{"field": "url"})
	}
	if ip := net.ParseIP(host); ip != nil {
		if isBlockedWebhookIP(ip, allowPrivate) {
			return newAPIError(400, "ND_E_VALIDATION", "webhook URL 指向被禁止的内网/保留地址："+host, map[string]any{"field": "url", "reason": "ssrf_blocked", "ip": host, "hint": "如确需回调内网地址，请在订阅中设置 allowPrivate:true（或开启全局 webhookAllowPrivate）"})
		}
		return nil
	}
	// Hostname: reject localhost aliases explicitly, then resolve.
	lh := strings.ToLower(strings.TrimSuffix(host, "."))
	if lh == "localhost" || strings.HasSuffix(lh, ".localhost") || strings.HasSuffix(lh, ".local") || lh == "metadata.google.internal" {
		if !allowPrivate {
			return newAPIError(400, "ND_E_VALIDATION", "webhook URL 指向被禁止的内网主机名："+host, map[string]any{"field": "url", "reason": "ssrf_blocked", "host": host})
		}
	}
	rctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	ips, err := net.DefaultResolver.LookupIPAddr(rctx, host)
	if err != nil || len(ips) == 0 {
		return newAPIError(400, "ND_E_VALIDATION", "无法解析 webhook 主机："+host, map[string]any{"field": "url", "reason": "dns_error", "host": host})
	}
	for _, ia := range ips {
		if isBlockedWebhookIP(ia.IP, allowPrivate) {
			return newAPIError(400, "ND_E_VALIDATION", "webhook URL 解析到被禁止的内网/保留地址："+host+" → "+ia.IP.String(), map[string]any{"field": "url", "reason": "ssrf_blocked", "host": host, "ip": ia.IP.String()})
		}
	}
	return nil
}

// webhookDialContext resolves the host and refuses to dial blocked IPs at
// connection time (mitigates DNS rebinding).
func webhookDialContext(allowPrivate bool) func(ctx context.Context, network, addr string) (net.Conn, error) {
	d := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, err
		}
		var ips []net.IP
		if ip := net.ParseIP(host); ip != nil {
			ips = []net.IP{ip}
		} else {
			addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil {
				return nil, err
			}
			for _, a := range addrs {
				ips = append(ips, a.IP)
			}
		}
		var lastErr error
		for _, ip := range ips {
			if isBlockedWebhookIP(ip, allowPrivate) {
				lastErr = fmt.Errorf("SSRF 防护：拒绝连接到内网/保留地址 %s", ip.String())
				continue
			}
			conn, derr := d.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			if derr == nil {
				return conn, nil
			}
			lastErr = derr
		}
		if lastErr == nil {
			lastErr = errors.New("没有可用的目标地址")
		}
		return nil, lastErr
	}
}

func newWebhookHTTPClient(timeout time.Duration, allowPrivate bool) *http.Client {
	tr := &http.Transport{
		Proxy:                 nil, // never honor env proxies (SSRF bypass)
		DisableKeepAlives:     true,
		DialContext:           webhookDialContext(allowPrivate),
		TLSHandshakeTimeout:   5 * time.Second,
		ResponseHeaderTimeout: timeout,
		ExpectContinueTimeout: time.Second,
	}
	client := &http.Client{Timeout: timeout, Transport: tr}
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= 3 {
			return errors.New("webhook 重定向次数过多")
		}
		if err := checkURLHostIPs(req.Context(), req.URL, allowPrivate); err != nil {
			return err
		}
		return nil
	}
	return client
}

func checkURLHostIPs(ctx context.Context, u *url.URL, allowPrivate bool) error {
	if u == nil {
		return errors.New("无效 URL")
	}
	if s := strings.ToLower(u.Scheme); s != "http" && s != "https" {
		return errors.New("不支持的重定向协议")
	}
	host := u.Hostname()
	if ip := net.ParseIP(host); ip != nil {
		if isBlockedWebhookIP(ip, allowPrivate) {
			return errors.New("重定向到被禁止的内网地址")
		}
		return nil
	}
	rctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	ips, err := net.DefaultResolver.LookupIPAddr(rctx, host)
	if err != nil {
		return err
	}
	for _, ia := range ips {
		if isBlockedWebhookIP(ia.IP, allowPrivate) {
			return errors.New("重定向到被禁止的内网地址")
		}
	}
	return nil
}

/* ---------------- signing & publishing ---------------- */

func signWebhookBody(secret string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

func (a *App) webhookAllowsPrivate(ctx context.Context, w *Webhook) bool {
	if w != nil && w.AllowPrivate {
		return true
	}
	ops := a.loadOpsSettings(ctx)
	return ops != nil && ops.WebhookAllowPrivate
}

// publishWebhookEvent records an event and enqueues deliveries for matching
// enabled webhooks. It never blocks the caller on network I/O.
func (a *App) publishWebhookEvent(kind string, payload map[string]any) {
	if a == nil {
		return
	}
	ctx := context.Background()
	if a.ctx != nil {
		ctx = a.ctx
	}
	db := a.currentDB()
	if db == nil {
		return
	}
	eventType := normalizeWebhookEventType(kind)
	if eventType == "deploy.succeeded" || eventType == "app.created" {
		// nothing special; kept for clarity
	}
	eventID := newID("evt")
	createdAt := nowISO()
	appID := ""
	if payload != nil {
		if v, ok := payload["appId"].(string); ok {
			appID = v
		}
	}
	_ = func() error {
		_, err := db.ExecContext(ctx, `INSERT INTO nd_events(id,type,app_id,payload_json,created_at) VALUES(?,?,?,?,?)`,
			eventID, eventType, appID, marshalJSON(RedactMap(payload)), createdAt)
		return err
	}()
	subs, err := a.listWebhooks(ctx, "admin")
	if err != nil {
		return
	}
	envelopeData := RedactMap(payload)
	if envelopeData == nil {
		envelopeData = map[string]any{}
	}
	envelope := map[string]any{
		"id": eventID, "type": eventType, "createdAt": createdAt, "serverId": a.ServerID(), "data": envelopeData,
	}
	bodyBytes, _ := json.Marshal(envelope)
	now := nowISO()
	queued := false
	for i := range subs {
		w := &subs[i]
		if !w.Enabled {
			continue
		}
		if !webhookEventMatches(w.Events, eventType) {
			continue
		}
		d := &WebhookDelivery{
			ID: newID("whd"), WebhookID: w.ID, EventID: eventID, EventType: eventType, URL: w.URL,
			Status: "pending", MaxAttempts: w.MaxAttempts, RequestBody: string(bodyBytes),
			NextAttemptAt: now, CreatedAt: now, UpdatedAt: now,
		}
		if d.MaxAttempts <= 0 {
			d.MaxAttempts = 4
		}
		if a.insertWebhookDelivery(ctx, d) == nil {
			queued = true
		}
	}
	if queued {
		a.ops().wakeWebhooks()
	}
}

func (a *App) insertWebhookDelivery(ctx context.Context, d *WebhookDelivery) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	_, err := db.ExecContext(ctx, `INSERT INTO nd_webhook_deliveries(id,webhook_id,event_id,event_type,url,status,attempts,max_attempts,last_status_code,last_error,request_body,response_body,next_attempt_at,created_at,updated_at,finished_at,duration_ms,signature)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		d.ID, d.WebhookID, d.EventID, d.EventType, d.URL, d.Status, d.Attempts, d.MaxAttempts, d.LastStatusCode, d.LastError, d.RequestBody, d.ResponseBody, d.NextAttemptAt, d.CreatedAt, d.UpdatedAt, d.FinishedAt, d.DurationMs, d.Signature)
	return err
}

func (a *App) updateWebhookDelivery(ctx context.Context, d *WebhookDelivery) error {
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	d.UpdatedAt = nowISO()
	_, err := db.ExecContext(ctx, `UPDATE nd_webhook_deliveries SET status=?,attempts=?,last_status_code=?,last_error=?,response_body=?,next_attempt_at=?,updated_at=?,finished_at=?,duration_ms=?,signature=? WHERE id=?`,
		d.Status, d.Attempts, d.LastStatusCode, d.LastError, d.ResponseBody, d.NextAttemptAt, d.UpdatedAt, d.FinishedAt, d.DurationMs, d.Signature, d.ID)
	return err
}

const webhookDeliveryCols = `id,webhook_id,event_id,event_type,url,status,attempts,max_attempts,last_status_code,last_error,request_body,response_body,next_attempt_at,created_at,updated_at,finished_at,duration_ms,signature`

func scanWebhookDelivery(row interface{ Scan(...any) error }) (*WebhookDelivery, error) {
	var d WebhookDelivery
	err := row.Scan(&d.ID, &d.WebhookID, &d.EventID, &d.EventType, &d.URL, &d.Status, &d.Attempts, &d.MaxAttempts,
		&d.LastStatusCode, &d.LastError, &d.RequestBody, &d.ResponseBody, &d.NextAttemptAt, &d.CreatedAt, &d.UpdatedAt, &d.FinishedAt, &d.DurationMs, &d.Signature)
	if err != nil {
		return nil, err
	}
	return &d, nil
}

func (a *App) listWebhookDeliveries(ctx context.Context, webhookID, status string, limit int) ([]WebhookDelivery, error) {
	db := a.currentDB()
	if db == nil {
		return nil, errDBNotReady
	}
	if limit <= 0 || limit > 500 {
		limit = 50
	}
	q := `SELECT ` + webhookDeliveryCols + ` FROM nd_webhook_deliveries WHERE 1=1`
	args := []any{}
	if webhookID != "" {
		q += ` AND webhook_id=?`
		args = append(args, webhookID)
	}
	if status != "" {
		q += ` AND status=?`
		args = append(args, status)
	}
	q += ` ORDER BY created_at DESC, id DESC LIMIT ?`
	args = append(args, limit)
	rows, err := db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []WebhookDelivery{}
	for rows.Next() {
		if d, err := scanWebhookDelivery(rows); err == nil {
			out = append(out, *d)
		}
	}
	return out, nil
}

func webhookDeliveryView(d *WebhookDelivery) map[string]any {
	resp := d.ResponseBody
	if len(resp) > 512 {
		resp = resp[:512] + "…"
	}
	deliveredAt := d.FinishedAt
	if deliveredAt == "" && (d.Status == "success" || d.Status == "failed") {
		deliveredAt = d.UpdatedAt
	}
	return map[string]any{
		"id": d.ID, "webhookId": d.WebhookID, "eventId": d.EventID, "eventType": d.EventType, "event": d.EventType, "url": d.URL,
		"status": d.Status, "attempts": d.Attempts, "attempt": d.Attempts, "maxAttempts": d.MaxAttempts,
		"lastStatusCode": d.LastStatusCode, "statusCode": d.LastStatusCode, "lastError": d.LastError, "error": d.LastError,
		"responseBody": resp, "nextAttemptAt": d.NextAttemptAt, "nextRetryAt": d.NextAttemptAt,
		"createdAt": d.CreatedAt, "updatedAt": d.UpdatedAt, "finishedAt": d.FinishedAt, "deliveredAt": deliveredAt,
		"durationMs": d.DurationMs,
	}
}

/* ---------------- delivery worker ---------------- */

func (a *App) webhookLoop(ctx context.Context) {
	st := a.ops()
	timer := time.NewTimer(100 * time.Millisecond)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-st.whWake:
		case <-timer.C:
		}
		a.processDueWebhookDeliveries(ctx)
		next := a.nextWebhookDueAt(ctx)
		delay := 5 * time.Second
		if !next.IsZero() {
			delay = time.Until(next)
		}
		if delay < 25*time.Millisecond {
			delay = 25 * time.Millisecond
		}
		if delay > 5*time.Second {
			delay = 5 * time.Second
		}
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
		timer.Reset(delay)
	}
}

func (a *App) processDueWebhookDeliveries(ctx context.Context) {
	db := a.currentDB()
	if db == nil {
		return
	}
	now := nowISO()
	// Claim due deliveries by transitioning them to status='sending' atomically.
	for i := 0; i < 10; i++ {
		row := queryRowContext(ctx, db, `SELECT `+webhookDeliveryCols+` FROM nd_webhook_deliveries WHERE status IN ('pending','retrying') AND (next_attempt_at='' OR next_attempt_at<=?) ORDER BY next_attempt_at ASC, created_at ASC LIMIT 1`, now)
		d, err := scanWebhookDelivery(row)
		if err != nil || d == nil {
			return
		}
		// Optimistic claim: only one worker should attempt a delivery.
		res, err := db.ExecContext(ctx, `UPDATE nd_webhook_deliveries SET status='sending', updated_at=? WHERE id=? AND status=?`, nowISO(), d.ID, d.Status)
		if err != nil {
			return
		}
		if n, _ := res.RowsAffected(); n == 0 {
			continue
		}
		a.attemptWebhookDelivery(ctx, d)
	}
}

func (a *App) nextWebhookDueAt(ctx context.Context) time.Time {
	db := a.currentDB()
	if db == nil {
		return time.Time{}
	}
	var nextStr string
	err := queryRowContext(ctx, db, `SELECT next_attempt_at FROM nd_webhook_deliveries WHERE status IN ('pending','retrying') ORDER BY next_attempt_at ASC LIMIT 1`).Scan(&nextStr)
	if err != nil {
		return time.Time{}
	}
	if strings.TrimSpace(nextStr) == "" {
		return time.Now()
	}
	if t, ok := parseISO(nextStr); ok {
		return t
	}
	return time.Now()
}

func backoffDelay(baseMs, attempts int) time.Duration {
	if baseMs <= 0 {
		baseMs = 500
	}
	if attempts < 1 {
		attempts = 1
	}
	shift := attempts - 1
	if shift > 10 {
		shift = 10
	}
	ms := baseMs << shift
	if ms > 300000 {
		ms = 300000
	}
	return time.Duration(ms) * time.Millisecond
}

func (a *App) attemptWebhookDelivery(ctx context.Context, d *WebhookDelivery) {
	start := time.Now()
	w, err := a.getWebhook(ctx, d.WebhookID)
	if err != nil || w == nil || !w.Enabled {
		d.Status = "failed"
		d.LastError = "订阅不存在或已停用"
		d.FinishedAt = nowISO()
		d.DurationMs = time.Since(start).Milliseconds()
		_ = a.updateWebhookDelivery(ctx, d)
		return
	}
	timeout := time.Duration(w.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	allowPrivate := a.webhookAllowsPrivate(ctx, w)
	// Re-validate URL at delivery time (DNS may have changed).
	if apiErr := validateWebhookURL(ctx, w.URL, allowPrivate); apiErr != nil {
		d.Attempts++
		d.LastError = apiErr.Message
		d.LastStatusCode = 0
		if d.Attempts >= d.MaxAttempts {
			d.Status = "failed"
			d.FinishedAt = nowISO()
			d.LastError = apiErr.Message
		} else {
			d.Status = "retrying"
			d.NextAttemptAt = time.Now().UTC().Add(backoffDelay(w.RetryBaseMs, d.Attempts)).Format("2006-01-02T15:04:05.000Z")
		}
		d.DurationMs = time.Since(start).Milliseconds()
		_ = a.updateWebhookDelivery(ctx, d)
		return
	}
	secret, derr := decryptSecret(w.SecretEnc)
	if derr != nil {
		secret = ""
	}
	body := []byte(d.RequestBody)
	sig := signWebhookBody(secret, body)
	d.Signature = sig
	req, rerr := http.NewRequestWithContext(ctx, http.MethodPost, w.URL, bytes.NewReader(body))
	if rerr != nil {
		d.Attempts++
		d.LastError = "构造请求失败：" + rerr.Error()
		d.Status = "failed"
		d.FinishedAt = nowISO()
		_ = a.updateWebhookDelivery(ctx, d)
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "nebula-deploy-webhook/1.0")
	req.Header.Set("X-Nebula-Event", d.EventType)
	req.Header.Set("X-Nebula-Delivery", d.ID)
	req.Header.Set("X-Nebula-Event-Id", d.EventID)
	req.Header.Set("X-Nebula-Timestamp", strconv.FormatInt(time.Now().Unix(), 10))
	req.Header.Set("X-Nebula-Signature", sig)
	client := newWebhookHTTPClient(timeout, allowPrivate)
	resp, err := client.Do(req)
	d.Attempts++
	statusCode := 0
	respBody := ""
	if err != nil {
		d.LastError = RedactString(err.Error())
		if len(d.LastError) > 500 {
			d.LastError = d.LastError[:500]
		}
	} else {
		statusCode = resp.StatusCode
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
		_ = resp.Body.Close()
		respBody = RedactString(string(raw))
		if len(respBody) > 2048 {
			respBody = respBody[:2048]
		}
		if statusCode >= 200 && statusCode < 300 {
			d.LastError = ""
		} else {
			d.LastError = fmt.Sprintf("接收端返回 HTTP %d", statusCode)
		}
	}
	d.LastStatusCode = statusCode
	d.ResponseBody = respBody
	d.DurationMs = time.Since(start).Milliseconds()
	if statusCode >= 200 && statusCode < 300 {
		d.Status = "success"
		d.FinishedAt = nowISO()
		d.NextAttemptAt = ""
		_ = a.updateWebhookDelivery(ctx, d)
		return
	}
	if d.Attempts >= d.MaxAttempts {
		d.Status = "failed"
		d.FinishedAt = nowISO()
		d.NextAttemptAt = ""
		_ = a.updateWebhookDelivery(ctx, d)
		return
	}
	d.Status = "retrying"
	d.NextAttemptAt = time.Now().UTC().Add(backoffDelay(w.RetryBaseMs, d.Attempts)).Format("2006-01-02T15:04:05.000Z")
	_ = a.updateWebhookDelivery(ctx, d)
}

/* ---------------- console webhook handlers ---------------- */

func (a *App) registerConsoleWebhookOps(mux *http.ServeMux) {
	mux.HandleFunc("GET /console/webhooks", a.handleConsoleListWebhooks)
	mux.HandleFunc("POST /console/webhooks", a.handleConsoleCreateWebhook)
	mux.HandleFunc("GET /console/webhooks/{id}", a.handleConsoleGetWebhook)
	mux.HandleFunc("PATCH /console/webhooks/{id}", a.handleConsolePatchWebhook)
	mux.HandleFunc("DELETE /console/webhooks/{id}", a.handleConsoleDeleteWebhook)
	mux.HandleFunc("POST /console/webhooks/{id}/test", a.handleConsoleTestWebhook)
	mux.HandleFunc("GET /console/webhooks/{id}/deliveries", a.handleConsoleWebhookDeliveries)
	mux.HandleFunc("GET /console/webhooks/deliveries", a.handleConsoleWebhookDeliveries)
	mux.HandleFunc("GET /console/events/history", a.handleConsoleHistoryEvents)
	mux.HandleFunc("GET /console/events/log", a.handleConsoleHistoryEvents)
}

func webhookView(ctx context.Context, a *App, w *Webhook) map[string]any {
	last, _ := a.listWebhookDeliveries(ctx, w.ID, "", 1)
	deliveries, _ := a.listWebhookDeliveries(ctx, w.ID, "", 200)
	stats := map[string]int{"total": len(deliveries), "success": 0, "failed": 0, "pending": 0, "retrying": 0}
	for _, d := range deliveries {
		switch d.Status {
		case "success":
			stats["success"]++
		case "failed":
			stats["failed"]++
		default:
			stats["pending"]++
		}
	}
	v := map[string]any{
		"id": w.ID, "webhookId": w.ID, "name": w.Name, "url": w.URL, "events": w.Events, "enabled": w.Enabled,
		"allowPrivate": w.AllowPrivate, "timeoutMs": w.TimeoutMs, "maxAttempts": w.MaxAttempts, "retryBaseMs": w.RetryBaseMs,
		"hasSecret": w.SecretEnc != "", "secretHint": w.SecretHint, "stats": stats,
		"createdAt": w.CreatedAt, "updatedAt": w.UpdatedAt,
	}
	if len(last) > 0 {
		v["lastDelivery"] = webhookDeliveryView(&last[0])
		v["lastStatus"] = last[0].Status
		v["lastStatusCode"] = last[0].LastStatusCode
		v["lastDeliveryAt"] = last[0].FinishedAt
		if v["lastDeliveryAt"] == "" {
			v["lastDeliveryAt"] = last[0].UpdatedAt
		}
	} else {
		v["lastDelivery"] = nil
		v["lastStatus"] = ""
		v["lastStatusCode"] = 0
		v["lastDeliveryAt"] = ""
	}
	v["failureCount"] = stats["failed"]
	return v
}

func validateWebhookEvents(events []string) ([]string, *apiError) {
	out := []string{}
	seen := map[string]bool{}
	for _, e := range events {
		e = strings.TrimSpace(e)
		if e == "" || seen[e] {
			continue
		}
		if e == "*" {
			out = []string{"*"}
			return out, nil
		}
		known := false
		for _, k := range knownWebhookEvents {
			if k == e || (e == "deploy.confirm.pending") {
				known = true
				break
			}
		}
		if !known {
			return nil, newAPIError(400, "ND_E_VALIDATION", "未知的 webhook 事件类型："+e, map[string]any{"field": "events", "unknown": e, "supported": knownWebhookEvents})
		}
		if e == "deploy.confirm.pending" {
			e = "confirmation.pending"
		}
		if !seen[e] {
			seen[e] = true
			out = append(out, e)
		}
	}
	if len(out) == 0 {
		return nil, newAPIError(400, "ND_E_VALIDATION", "至少需要订阅一个事件类型（或 \"*\"）", map[string]any{"field": "events"})
	}
	return out, nil
}

func maskSecretHint(secret string) string {
	if len(secret) <= 4 {
		return "****"
	}
	return "****" + secret[len(secret)-4:]
}

func (a *App) handleConsoleListWebhooks(w http.ResponseWriter, r *http.Request) {
	user := canonicalUser(consoleUser(r))
	list, err := a.listWebhooks(r.Context(), user)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询 webhook 列表失败", nil))
		return
	}
	items := []map[string]any{}
	for i := range list {
		items = append(items, webhookView(r.Context(), a, &list[i]))
	}
	writeJSON(w, 200, map[string]any{"items": items, "webhooks": items, "total": len(items), "supportedEvents": knownWebhookEvents})
}

func (a *App) handleConsoleCreateWebhook(w http.ResponseWriter, r *http.Request) {
	user := canonicalUser(consoleUser(r))
	var body struct {
		Name         string   `json:"name"`
		URL          string   `json:"url"`
		Events       []string `json:"events"`
		Secret       string   `json:"secret"`
		TimeoutMs    int      `json:"timeoutMs"`
		MaxAttempts  int      `json:"maxAttempts"`
		RetryBaseMs  int      `json:"retryBaseMs"`
		Enabled      *bool    `json:"enabled"`
		AllowPrivate bool     `json:"allowPrivate"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	body.Name = strings.TrimSpace(body.Name)
	if body.Name == "" {
		if u, perr := url.Parse(strings.TrimSpace(body.URL)); perr == nil && u.Hostname() != "" {
			body.Name = u.Hostname()
		}
	}
	if body.Name == "" || len([]rune(body.Name)) > 64 {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "webhook 名称需为 1–64 个字符", map[string]any{"field": "name"}))
		return
	}
	events := body.Events
	if len(events) == 0 {
		events = []string{"*"}
	}
	ev, apiErr := validateWebhookEvents(events)
	if apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	ops := a.loadOpsSettings(r.Context())
	allowPrivate := body.AllowPrivate || ops.WebhookAllowPrivate
	if apiErr := validateWebhookURL(r.Context(), body.URL, allowPrivate); apiErr != nil {
		writeAPIError(w, apiErr)
		return
	}
	timeoutMs := body.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = ops.WebhookTimeoutMs
	}
	if timeoutMs < 100 || timeoutMs > 60000 {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "timeoutMs 必须在 100–60000 之间", map[string]any{"field": "timeoutMs"}))
		return
	}
	maxAttempts := body.MaxAttempts
	if maxAttempts <= 0 {
		maxAttempts = ops.WebhookMaxAttempts
	}
	if maxAttempts < 1 || maxAttempts > 10 {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "maxAttempts 必须在 1–10 之间", map[string]any{"field": "maxAttempts"}))
		return
	}
	retryBase := body.RetryBaseMs
	if retryBase <= 0 {
		retryBase = ops.WebhookRetryBaseMs
	}
	if retryBase < 10 || retryBase > 600000 {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "retryBaseMs 必须在 10–600000 之间", map[string]any{"field": "retryBaseMs"}))
		return
	}
	secret := strings.TrimSpace(body.Secret)
	generated := false
	if secret == "" {
		secret = "whsec_" + randomSecret(24)
		generated = true
	}
	if len(secret) < 8 {
		writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "webhook secret 至少 8 个字符", map[string]any{"field": "secret"}))
		return
	}
	enc, err := encryptSecret(secret)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "加密 webhook secret 失败", nil))
		return
	}
	enabled := true
	if body.Enabled != nil {
		enabled = *body.Enabled
	}
	now := nowISO()
	wh := &Webhook{
		ID: newID("wh"), User: user, Name: body.Name, URL: strings.TrimSpace(body.URL), Events: ev,
		SecretEnc: enc, SecretHint: maskSecretHint(secret), TimeoutMs: timeoutMs, MaxAttempts: maxAttempts,
		RetryBaseMs: retryBase, Enabled: enabled, AllowPrivate: body.AllowPrivate, CreatedAt: now, UpdatedAt: now,
	}
	if wh.AllowPrivate && ops.WebhookAllowPrivate {
		// keep explicit flag if set; global remains independent
	}
	if err := a.insertWebhook(r.Context(), wh); err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "保存 webhook 失败", nil))
		return
	}
	a.audit(r.Context(), "console", "", "", "create_webhook", RiskAuto, true, "创建 webhook 订阅 "+wh.Name, map[string]any{"webhookId": wh.ID, "events": ev, "allowPrivate": wh.AllowPrivate})
	resp := map[string]any{"ok": true, "webhook": webhookView(r.Context(), a, wh)}
	// Plaintext secret is returned exactly once on creation.
	resp["secret"] = secret
	if generated {
		resp["secretGenerated"] = true
	}
	writeJSON(w, 201, resp)
}

func (a *App) handleConsoleGetWebhook(w http.ResponseWriter, r *http.Request) {
	wh, err := a.getWebhook(r.Context(), r.PathValue("id"))
	if err != nil || wh == nil {
		writeAPIError(w, newAPIError(404, "ND_E_NOT_FOUND", "webhook 不存在", nil))
		return
	}
	deliveries, _ := a.listWebhookDeliveries(r.Context(), wh.ID, "", 20)
	dv := []map[string]any{}
	for i := range deliveries {
		dv = append(dv, webhookDeliveryView(&deliveries[i]))
	}
	writeJSON(w, 200, map[string]any{"ok": true, "webhook": webhookView(r.Context(), a, wh), "deliveries": dv})
}

func (a *App) handleConsolePatchWebhook(w http.ResponseWriter, r *http.Request) {
	wh, err := a.getWebhook(r.Context(), r.PathValue("id"))
	if err != nil || wh == nil {
		writeAPIError(w, newAPIError(404, "ND_E_NOT_FOUND", "webhook 不存在", nil))
		return
	}
	var body struct {
		Name         *string   `json:"name"`
		URL          *string   `json:"url"`
		Events       *[]string `json:"events"`
		Secret       *string   `json:"secret"`
		RotateSecret bool      `json:"rotateSecret"`
		TimeoutMs    *int      `json:"timeoutMs"`
		MaxAttempts  *int      `json:"maxAttempts"`
		RetryBaseMs  *int      `json:"retryBaseMs"`
		Enabled      *bool     `json:"enabled"`
		AllowPrivate *bool     `json:"allowPrivate"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeDecodeErr(w, err)
		return
	}
	newAllowPrivate := wh.AllowPrivate
	if body.AllowPrivate != nil {
		newAllowPrivate = *body.AllowPrivate
	}
	if body.Name != nil {
		n := strings.TrimSpace(*body.Name)
		if n == "" || len([]rune(n)) > 64 {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "webhook 名称需为 1–64 个字符", map[string]any{"field": "name"}))
			return
		}
		wh.Name = n
	}
	if body.URL != nil {
		ops := a.loadOpsSettings(r.Context())
		if apiErr := validateWebhookURL(r.Context(), *body.URL, newAllowPrivate || ops.WebhookAllowPrivate); apiErr != nil {
			writeAPIError(w, apiErr)
			return
		}
		wh.URL = strings.TrimSpace(*body.URL)
	}
	wh.AllowPrivate = newAllowPrivate
	if body.Events != nil {
		ev, apiErr := validateWebhookEvents(*body.Events)
		if apiErr != nil {
			writeAPIError(w, apiErr)
			return
		}
		wh.Events = ev
	}
	if body.TimeoutMs != nil {
		if *body.TimeoutMs < 100 || *body.TimeoutMs > 60000 {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "timeoutMs 必须在 100–60000 之间", map[string]any{"field": "timeoutMs"}))
			return
		}
		wh.TimeoutMs = *body.TimeoutMs
	}
	if body.MaxAttempts != nil {
		if *body.MaxAttempts < 1 || *body.MaxAttempts > 10 {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "maxAttempts 必须在 1–10 之间", map[string]any{"field": "maxAttempts"}))
			return
		}
		wh.MaxAttempts = *body.MaxAttempts
	}
	if body.RetryBaseMs != nil {
		if *body.RetryBaseMs < 10 || *body.RetryBaseMs > 600000 {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "retryBaseMs 必须在 10–600000 之间", map[string]any{"field": "retryBaseMs"}))
			return
		}
		wh.RetryBaseMs = *body.RetryBaseMs
	}
	if body.Enabled != nil {
		wh.Enabled = *body.Enabled
	}
	var returnedSecret string
	if body.RotateSecret || (body.Secret != nil && strings.TrimSpace(*body.Secret) != "") {
		secret := ""
		if body.Secret != nil {
			secret = strings.TrimSpace(*body.Secret)
		}
		if secret == "" {
			secret = "whsec_" + randomSecret(24)
		}
		if len(secret) < 8 {
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "webhook secret 至少 8 个字符", map[string]any{"field": "secret"}))
			return
		}
		enc, err := encryptSecret(secret)
		if err != nil {
			writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "加密 webhook secret 失败", nil))
			return
		}
		wh.SecretEnc = enc
		wh.SecretHint = maskSecretHint(secret)
		returnedSecret = secret
	}
	if err := a.updateWebhook(r.Context(), wh); err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "更新 webhook 失败", nil))
		return
	}
	a.audit(r.Context(), "console", "", "", "update_webhook", RiskAuto, true, "更新 webhook 订阅 "+wh.Name, map[string]any{"webhookId": wh.ID, "events": wh.Events, "enabled": wh.Enabled})
	resp := map[string]any{"ok": true, "webhook": webhookView(r.Context(), a, wh)}
	if returnedSecret != "" {
		resp["secret"] = returnedSecret
	}
	writeJSON(w, 200, resp)
}

func (a *App) handleConsoleDeleteWebhook(w http.ResponseWriter, r *http.Request) {
	wh, err := a.getWebhook(r.Context(), r.PathValue("id"))
	if err != nil || wh == nil {
		writeAPIError(w, newAPIError(404, "ND_E_NOT_FOUND", "webhook 不存在", nil))
		return
	}
	if err := a.softDeleteWebhook(r.Context(), wh.ID); err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "删除 webhook 失败", nil))
		return
	}
	a.audit(r.Context(), "console", "", "", "delete_webhook", RiskAuto, true, "删除 webhook 订阅 "+wh.Name, map[string]any{"webhookId": wh.ID})
	writeJSON(w, 200, map[string]any{"ok": true, "webhookId": wh.ID, "deleted": true})
}

// queueTestWebhook enqueues a webhook.test event delivery (async, with retries).
func (a *App) queueTestWebhook(ctx context.Context, wh *Webhook) (*WebhookDelivery, error) {
	eventID := newID("evt")
	now := nowISO()
	envelope := map[string]any{
		"id": eventID, "type": "webhook.test", "createdAt": now, "serverId": a.ServerID(),
		"data": map[string]any{"webhookId": wh.ID, "message": "这是一条来自 NEBULA Deploy 的测试事件（webhook.test）", "test": true},
	}
	body, _ := json.Marshal(envelope)
	d := &WebhookDelivery{
		ID: newID("whd"), WebhookID: wh.ID, EventID: eventID, EventType: "webhook.test", URL: wh.URL,
		Status: "pending", MaxAttempts: wh.MaxAttempts, RequestBody: string(body),
		NextAttemptAt: now, CreatedAt: now, UpdatedAt: now,
	}
	if d.MaxAttempts <= 0 {
		d.MaxAttempts = 4
	}
	if err := a.insertWebhookDelivery(ctx, d); err != nil {
		return nil, err
	}
	_ = func() error {
		db := a.currentDB()
		if db == nil {
			return nil
		}
		_, err := db.ExecContext(ctx, `INSERT INTO nd_events(id,type,app_id,payload_json,created_at) VALUES(?,?,?,?,?)`,
			eventID, "webhook.test", "", marshalJSON(map[string]any{"webhookId": wh.ID, "test": true}), now)
		return err
	}()
	a.ops().wakeWebhooks()
	return d, nil
}

func (a *App) handleConsoleTestWebhook(w http.ResponseWriter, r *http.Request) {
	wh, err := a.getWebhook(r.Context(), r.PathValue("id"))
	if err != nil || wh == nil {
		writeAPIError(w, newAPIError(404, "ND_E_NOT_FOUND", "webhook 不存在", nil))
		return
	}
	d, err := a.queueTestWebhook(r.Context(), wh)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "创建测试投递失败", nil))
		return
	}
	a.audit(r.Context(), "console", "", "", "test_webhook", RiskAuto, true, "测试发送 webhook "+wh.Name, map[string]any{"webhookId": wh.ID, "deliveryId": d.ID})
	writeJSON(w, 200, map[string]any{"ok": true, "queued": true, "deliveryId": d.ID, "delivery": webhookDeliveryView(d)})
}

func (a *App) handleConsoleWebhookDeliveries(w http.ResponseWriter, r *http.Request) {
	whID := r.PathValue("id")
	if whID == "" {
		whID = r.URL.Query().Get("webhookId")
	}
	limit := 100
	if n, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && n > 0 {
		limit = n
	}
	list, err := a.listWebhookDeliveries(r.Context(), whID, r.URL.Query().Get("status"), limit)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询投递日志失败", nil))
		return
	}
	items := []map[string]any{}
	for i := range list {
		items = append(items, webhookDeliveryView(&list[i]))
	}
	writeJSON(w, 200, map[string]any{"items": items, "deliveries": items, "total": len(items)})
}

func (a *App) handleConsoleHistoryEvents(w http.ResponseWriter, r *http.Request) {
	db := a.currentDB()
	if db == nil {
		writeAPIError(w, newAPIError(503, "ND_E_DB_UNAVAILABLE", errDBNotReady.Error(), nil))
		return
	}
	limit := 100
	if n, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && n > 0 && n <= 500 {
		limit = n
	}
	q := `SELECT id,type,app_id,payload_json,created_at FROM nd_events WHERE 1=1`
	args := []any{}
	if t := r.URL.Query().Get("type"); t != "" {
		q += ` AND type=?`
		args = append(args, t)
	}
	q += ` ORDER BY created_at DESC, id DESC LIMIT ?`
	args = append(args, limit)
	rows, err := db.QueryContext(r.Context(), q, args...)
	if err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "查询事件失败", nil))
		return
	}
	defer rows.Close()
	items := []map[string]any{}
	for rows.Next() {
		var id, typ, appID, payload, createdAt string
		if rows.Scan(&id, &typ, &appID, &payload, &createdAt) != nil {
			continue
		}
		var p any
		_ = json.Unmarshal([]byte(payload), &p)
		items = append(items, map[string]any{"id": id, "type": typ, "appId": appID, "payload": p, "createdAt": createdAt})
	}
	writeJSON(w, 200, map[string]any{"items": items, "total": len(items)})
}
