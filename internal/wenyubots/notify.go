package wenyubots

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/crypto"
)

const (
	channelsKVKey = "wenyu.channels"
)

// NotifyChannel is a persisted notification channel. Webhook secrets are stored
// encrypted in the Secret field (enc:v1:...) and never returned by the API.
type NotifyChannel struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Type      string   `json:"type"` // "browser" | "webhook"
	URL       string   `json:"url,omitempty"`
	Secret    string   `json:"secret,omitempty"`
	HasSecret bool     `json:"hasSecret,omitempty"`
	Events    []string `json:"events,omitempty"`
	Enabled   bool     `json:"enabled"`
}

type notifyChannelInput struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Type    string   `json:"type"`
	URL     string   `json:"url"`
	Secret  string   `json:"secret"`
	Events  []string `json:"events"`
	Enabled *bool    `json:"enabled"`
}

// ---- kv helpers (host `kv` table) ----

func (a *App) w4KVGet(ctx context.Context, key string, dst any) error {
	var raw string
	err := w4QueryRow(ctx, a.db, `SELECT value FROM kv WHERE key=?`, []any{key}, &raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if raw == "" || dst == nil {
		return nil
	}
	return json.Unmarshal([]byte(raw), dst)
}

func (a *App) w4KVSet(ctx context.Context, key string, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	_, err = a.db.ExecContext(ctx,
		`INSERT INTO kv(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
		key, string(b), nowISO())
	return err
}

// loadChannels returns the persisted channels with secrets still encrypted.
func (a *App) loadChannels(ctx context.Context) ([]NotifyChannel, error) {
	var raw []NotifyChannel
	if err := a.w4KVGet(ctx, channelsKVKey, &raw); err != nil {
		return nil, err
	}
	if raw == nil {
		raw = []NotifyChannel{}
	}
	return raw, nil
}

// saveChannels persists channels (secrets already encrypted).
func (a *App) saveChannels(ctx context.Context, chs []NotifyChannel) error {
	if chs == nil {
		chs = []NotifyChannel{}
	}
	for i := range chs {
		chs[i].HasSecret = false
	}
	return a.w4KVSet(ctx, channelsKVKey, chs)
}

func w4MaskChannels(chs []NotifyChannel) []NotifyChannel {
	out := make([]NotifyChannel, 0, len(chs))
	for _, ch := range chs {
		has := ch.Secret != ""
		ch.Secret = ""
		ch.HasSecret = has
		if ch.Events == nil {
			ch.Events = []string{}
		}
		out = append(out, ch)
	}
	return out
}

func w4CleanEventNames(in []string) []string {
	out := []string{}
	seen := map[string]bool{}
	for _, e := range in {
		e = strings.TrimSpace(e)
		if e == "" || seen[e] {
			continue
		}
		seen[e] = true
		out = append(out, e)
	}
	return out
}

// notifyChannelMatches reports whether a channel subscribes to event.
// Empty events means "all events"; "*" is also treated as a wildcard.
func notifyChannelMatches(ch NotifyChannel, event string) bool {
	if len(ch.Events) == 0 {
		return true
	}
	for _, e := range ch.Events {
		if e == event || e == "*" {
			return true
		}
	}
	return false
}

// ---- routes ----

func (a *App) registerNotify(mux *http.ServeMux) {
	mux.HandleFunc("GET /notify/channels", a.handleGetChannels)
	mux.HandleFunc("PUT /notify/channels", a.handlePutChannels)
	mux.HandleFunc("POST /notify/test", a.handleNotifyTest)
	mux.HandleFunc("GET /notify/outbox", a.handleGetOutbox)
}

func (a *App) handleGetChannels(w http.ResponseWriter, r *http.Request) {
	chs, err := a.loadChannels(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取通知通道失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"channels": w4MaskChannels(chs)})
}

func (a *App) handlePutChannels(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var body struct {
		Channels []notifyChannelInput `json:"channels"`
	}
	if err := decodeJSON(r, &body); err != nil {
		if w4IsBodyTooLarge(err) {
			writeErr(w, http.StatusRequestEntityTooLarge, "请求体过大")
			return
		}
		writeErr(w, http.StatusBadRequest, "请求体格式错误")
		return
	}
	if len(body.Channels) > 50 {
		writeErr(w, http.StatusBadRequest, "通知通道数量过多")
		return
	}
	existing, err := a.loadChannels(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取通知通道失败")
		return
	}
	existingByID := map[string]NotifyChannel{}
	for _, ch := range existing {
		existingByID[ch.ID] = ch
	}
	used := map[string]bool{}
	out := make([]NotifyChannel, 0, len(body.Channels))
	for _, in := range body.Channels {
		name := strings.TrimSpace(in.Name)
		if name == "" {
			writeErr(w, http.StatusBadRequest, "通道名称不能为空")
			return
		}
		typ := strings.ToLower(strings.TrimSpace(in.Type))
		if typ == "" {
			typ = "browser"
		}
		if typ != "browser" && typ != "webhook" {
			writeErr(w, http.StatusBadRequest, "不支持的通道类型")
			return
		}
		url := strings.TrimSpace(in.URL)
		if typ == "webhook" {
			if !strings.HasPrefix(url, "http://") && !strings.HasPrefix(url, "https://") {
				writeErr(w, http.StatusBadRequest, "Webhook 地址必须以 http:// 或 https:// 开头")
				return
			}
		} else {
			url = ""
		}
		id := strings.TrimSpace(in.ID)
		if id == "" || used[id] {
			id = newID("nch")
		}
		used[id] = true
		secretEnc := ""
		if in.Secret != "" {
			enc, err := crypto.EncryptSecret(in.Secret)
			if err != nil {
				writeErr(w, http.StatusInternalServerError, "加密通道密钥失败")
				return
			}
			secretEnc = enc
		} else if prev, ok := existingByID[id]; ok && prev.Secret != "" {
			secretEnc = prev.Secret
		}
		enabled := true
		if in.Enabled != nil {
			enabled = *in.Enabled
		}
		out = append(out, NotifyChannel{
			ID:      id,
			Name:    name,
			Type:    typ,
			URL:     url,
			Secret:  secretEnc,
			Events:  w4CleanEventNames(in.Events),
			Enabled: enabled,
		})
	}
	if err := a.saveChannels(ctx, out); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存通知通道失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"channels": w4MaskChannels(out)})
}

func (a *App) handleNotifyTest(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var body struct {
		ChannelID string `json:"channelId"`
	}
	_ = w4ReadJSONBody(r, 64*1024, &body)
	if body.ChannelID != "" {
		chs, err := a.loadChannels(ctx)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "读取通知通道失败")
			return
		}
		found := false
		for _, ch := range chs {
			if ch.ID == body.ChannelID {
				found = true
				break
			}
		}
		if !found {
			writeErr(w, http.StatusNotFound, "通道不存在")
			return
		}
	}
	payload := map[string]any{
		"title":     "测试通知",
		"body":      "这是一条来自 Wenyu Bots 的测试通知",
		"dedupeKey": "notify.test:" + newID("tst"),
	}
	if body.ChannelID != "" {
		payload["channelId"] = body.ChannelID
	}
	a.enqueueNotify(ctx, "notify.test", "normal", payload)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "event": "notify.test"})
}

type outboxView struct {
	ID        string         `json:"id"`
	DedupeKey string         `json:"dedupeKey"`
	Event     string         `json:"event"`
	Priority  string         `json:"priority"`
	Payload   map[string]any `json:"payload"`
	Status    string         `json:"status"`
	Attempts  int            `json:"attempts"`
	LastError string         `json:"lastError"`
	NextTryAt string         `json:"nextTryAt"`
	CreatedAt string         `json:"createdAt"`
	SentAt    string         `json:"sentAt"`
}

func (a *App) handleGetOutbox(w http.ResponseWriter, r *http.Request) {
	limit := 50
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}
	if limit > 200 {
		limit = 200
	}
	rows, err := a.db.QueryContext(r.Context(),
		`SELECT id,COALESCE(dedupe_key,''),event,COALESCE(priority,''),COALESCE(payload_json,'{}'),status,COALESCE(attempts,0),COALESCE(last_error,''),COALESCE(next_try_at,''),COALESCE(created_at,''),COALESCE(sent_at,'')
		 FROM wy_outbox ORDER BY created_at DESC, id DESC LIMIT ?`, limit)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取通知队列失败")
		return
	}
	defer rows.Close()
	out := []outboxView{}
	for rows.Next() {
		var v outboxView
		var pj string
		if err := rows.Scan(&v.ID, &v.DedupeKey, &v.Event, &v.Priority, &pj, &v.Status, &v.Attempts, &v.LastError, &v.NextTryAt, &v.CreatedAt, &v.SentAt); err != nil {
			continue
		}
		v.Payload = map[string]any{}
		if s := strings.TrimSpace(pj); s != "" {
			_ = json.Unmarshal([]byte(s), &v.Payload)
		}
		out = append(out, v)
	}
	writeJSON(w, http.StatusOK, map[string]any{"outbox": out})
}

func w4IsBodyTooLarge(err error) bool {
	var mbe *http.MaxBytesError
	return errors.As(err, &mbe) || errors.Is(err, errW4BodyTooLarge)
}

// enqueueNotify records a notification in wy_outbox, emits a browser SSE event
// when a browser channel (or the default browser behavior) is enabled, and wakes
// the outbox pump so webhook delivery starts immediately.
func (a *App) enqueueNotify(ctx context.Context, event, priority string, payload map[string]any) {
	if event == "" {
		return
	}
	if priority == "" {
		priority = "normal"
	}
	dedupe := ""
	if payload != nil {
		if s, ok := payload["dedupeKey"].(string); ok {
			dedupe = s
		}
	}
	if dedupe == "" {
		scope := ""
		if payload != nil {
			for _, k := range []string{"runId", "needId", "taskId", "dispatchId"} {
				if v, ok := payload[k].(string); ok && v != "" {
					scope = ":" + v
					break
				}
			}
		}
		dedupe = fmt.Sprintf("%s%s:%d", event, scope, time.Now().Unix()/5)
	}
	p := map[string]any{}
	for k, v := range payload {
		p[k] = v
	}
	p["event"] = event
	p["priority"] = priority
	p["dedupeKey"] = dedupe
	if s, _ := p["title"].(string); strings.TrimSpace(s) == "" {
		p["title"] = event
	}
	if _, ok := p["body"]; !ok {
		if s, ok := p["summary"].(string); ok && s != "" {
			p["body"] = s
		} else if s, ok := p["title"].(string); ok {
			p["body"] = s
		}
	}
	// Dedupe: skip when an identical key is still pending or was already sent.
	var existing string
	err := w4QueryRow(ctx, a.db, `SELECT id FROM wy_outbox WHERE dedupe_key=? AND status IN ('pending','sent') LIMIT 1`, []any{dedupe}, &existing)
	if err == nil && existing != "" {
		return
	}
	pj, err := json.Marshal(p)
	if err != nil {
		return
	}
	id := newID("obx")
	now := nowISO()
	if _, err := a.db.ExecContext(ctx,
		`INSERT INTO wy_outbox(id,dedupe_key,event,priority,payload_json,status,attempts,last_error,next_try_at,created_at,sent_at) VALUES(?,?,?,?,?,'pending',0,'',?,?,'')`,
		id, dedupe, event, priority, string(pj), now, now); err != nil {
		return
	}
	channels, _ := a.loadChannels(ctx)
	browser := len(channels) == 0
	for _, ch := range channels {
		if ch.Enabled && ch.Type == "browser" && notifyChannelMatches(ch, event) {
			browser = true
			break
		}
	}
	if browser {
		a.event("notify", needField(p, "botId"), needField(p, "chatId"), needField(p, "runId"), needField(p, "itemId"), p)
	}
	a.wakeOutbox()
}
