package wenyubots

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
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/crypto"
)

const (
	webhookKVKey            = "wenyu.hooks"
	webhookSecretPrefix     = "whsec_"
	webhookTimestampSkew    = 300 * time.Second
	webhookBodyMaxBytes     = 64 * 1024
	webhookMessageMaxRunes  = 32000
	webhookDedupeTTL        = 24 * time.Hour
	webhookDedupeMaxEntries = 10000
	webhookMaxHooks         = 100
)

// Exported verification errors (testable without HTTP).
var (
	ErrWebhookBadTimestamp = errors.New("webhook 时间戳无效")
	ErrWebhookExpired      = errors.New("webhook 时间戳超出允许范围")
	ErrWebhookSignature    = errors.New("webhook 签名无效")
	ErrWebhookNoSecret     = errors.New("webhook 密钥缺失")
)

// VerifyWebhook checks X-Nebula-Signature ("sha256=" + hex(HMAC-SHA256(secret,
// ts+"."+body))) and the X-Nebula-Timestamp against now (±300s).
func VerifyWebhook(secret string, ts, sig string, body []byte, now time.Time) error {
	if strings.TrimSpace(secret) == "" {
		return ErrWebhookNoSecret
	}
	ts = strings.TrimSpace(ts)
	if ts == "" {
		return ErrWebhookBadTimestamp
	}
	sec, err := strconv.ParseInt(ts, 10, 64)
	if err != nil {
		return ErrWebhookBadTimestamp
	}
	if now.IsZero() {
		now = time.Now()
	}
	diff := now.Unix() - sec
	if diff < 0 {
		diff = -diff
	}
	if diff > int64(webhookTimestampSkew/time.Second) {
		return ErrWebhookExpired
	}
	sig = strings.TrimSpace(sig)
	if sig == "" {
		return ErrWebhookSignature
	}
	const prefix = "sha256="
	if len(sig) <= len(prefix) || !strings.EqualFold(sig[:len(prefix)], prefix) {
		return ErrWebhookSignature
	}
	gotHex := strings.ToLower(sig[len(prefix):])
	if _, derr := hex.DecodeString(gotHex); derr != nil {
		return ErrWebhookSignature
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(ts))
	mac.Write([]byte("."))
	mac.Write(body)
	wantHex := hex.EncodeToString(mac.Sum(nil))
	if !hmac.Equal([]byte(gotHex), []byte(wantHex)) {
		return ErrWebhookSignature
	}
	return nil
}

// webhookSignatureHeader computes the X-Nebula-Signature header value for a
// timestamp and body (helper for tests/clients).
func webhookSignatureHeader(secret, ts string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(ts))
	mac.Write([]byte("."))
	mac.Write(body)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

/* ---------------- delivery nonce dedupe ---------------- */

type deliveryCache struct {
	mu   sync.Mutex
	seen map[string]time.Time
}

var webhookDeliveries = &deliveryCache{seen: map[string]time.Time{}}

// seenRecently reports whether key was recorded within the TTL. When it is
// new, it records key and returns false.
func (c *deliveryCache) seenRecently(key string, now time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.seen == nil {
		c.seen = map[string]time.Time{}
	}
	if t, ok := c.seen[key]; ok && now.Sub(t) < webhookDedupeTTL {
		return true
	}
	if len(c.seen) >= webhookDedupeMaxEntries {
		// Prune expired entries first.
		for k, t := range c.seen {
			if now.Sub(t) >= webhookDedupeTTL {
				delete(c.seen, k)
			}
		}
		// Still full: evict the oldest entries.
		for len(c.seen) >= webhookDedupeMaxEntries {
			oldestKey := ""
			var oldest time.Time
			for k, t := range c.seen {
				if oldestKey == "" || t.Before(oldest) {
					oldestKey, oldest = k, t
				}
			}
			if oldestKey == "" {
				break
			}
			delete(c.seen, oldestKey)
		}
	}
	c.seen[key] = now
	return false
}

/* ---------------- hook storage (kv wenyu.hooks) ---------------- */

type webhookRecord struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	SecretEnc string `json:"secretEnc"`
	BotID     string `json:"botId"`
	ChatID    string `json:"chatId"`
	Template  string `json:"template,omitempty"`
	CreatedAt string `json:"createdAt"`
}

func (h webhookRecord) view() map[string]any {
	v := map[string]any{
		"id":        h.ID,
		"name":      h.Name,
		"botId":     h.BotID,
		"chatId":    h.ChatID,
		"hasSecret": h.SecretEnc != "",
		"createdAt": h.CreatedAt,
	}
	if h.Template != "" {
		v["template"] = h.Template
	}
	return v
}

func (a *App) loadWebhooks(ctx context.Context) ([]webhookRecord, error) {
	db := a.db
	if db == nil {
		return nil, errors.New("数据库不可用")
	}
	var raw string
	err := w5QueryRowScan(ctx, db, []any{&raw}, `SELECT value FROM kv WHERE key=?`, webhookKVKey)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return []webhookRecord{}, nil
		}
		return nil, err
	}
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return []webhookRecord{}, nil
	}
	var out []webhookRecord
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return []webhookRecord{}, nil
	}
	if out == nil {
		out = []webhookRecord{}
	}
	return out, nil
}

func (a *App) saveWebhooks(ctx context.Context, hooks []webhookRecord) error {
	db := a.db
	if db == nil {
		return errors.New("数据库不可用")
	}
	if hooks == nil {
		hooks = []webhookRecord{}
	}
	b, err := json.Marshal(hooks)
	if err != nil {
		return err
	}
	_, err = db.ExecContext(ctx,
		`INSERT INTO kv(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
		webhookKVKey, string(b), nowISO())
	return err
}

/* ---------------- webhook API handlers ---------------- */

func (a *App) handleListWebhooks(w http.ResponseWriter, r *http.Request) {
	hooks, err := a.loadWebhooks(r.Context())
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, "读取 Webhook 失败")
		return
	}
	out := make([]map[string]any, 0, len(hooks))
	for _, h := range hooks {
		out = append(out, h.view())
	}
	writeJSON(w, http.StatusOK, map[string]any{"webhooks": out})
}

func (a *App) handleCreateWebhook(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	db := a.db
	if db == nil {
		writeErr(w, http.StatusServiceUnavailable, "数据库不可用")
		return
	}
	var body struct {
		Name     string `json:"name"`
		BotID    string `json:"botId"`
		ChatID   string `json:"chatId"`
		Template string `json:"template"`
	}
	if err := w5DecodeBody(r, 64*1024, &body); err != nil {
		w5WriteBodyErr(w, err)
		return
	}
	name := strings.TrimSpace(body.Name)
	botID := strings.TrimSpace(body.BotID)
	chatID := strings.TrimSpace(body.ChatID)
	tmpl := strings.TrimSpace(body.Template)
	if name == "" || len([]rune(name)) > 80 {
		writeErr(w, http.StatusBadRequest, "Webhook 名称需为 1–80 个字符")
		return
	}
	if botID == "" {
		writeErr(w, http.StatusBadRequest, "缺少 botId")
		return
	}
	if len([]rune(tmpl)) > 4000 {
		writeErr(w, http.StatusBadRequest, "消息模板过长（上限 4000 字）")
		return
	}
	if n, _ := w5Count(ctx, db, `SELECT COUNT(*) FROM wy_bots WHERE id=? AND archived_at=''`, botID); n == 0 {
		writeErr(w, http.StatusBadRequest, "Bot 不存在")
		return
	}
	if chatID == "" {
		var home string
		if err := w5QueryRowScan(ctx, db, []any{&home}, `SELECT id FROM wy_chats WHERE bot_id=? AND is_home=1 AND archived_at='' LIMIT 1`, botID); err != nil || home == "" {
			writeErr(w, http.StatusBadRequest, "Bot 缺少主聊天")
			return
		}
		chatID = home
	} else {
		var chatBot string
		if err := w5QueryRowScan(ctx, db, []any{&chatBot}, `SELECT bot_id FROM wy_chats WHERE id=? AND archived_at=''`, chatID); err != nil {
			writeErr(w, http.StatusBadRequest, "聊天不存在")
			return
		}
		if chatBot != botID {
			writeErr(w, http.StatusBadRequest, "聊天不属于该 Bot")
			return
		}
	}
	hooks, err := a.loadWebhooks(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 Webhook 失败")
		return
	}
	if len(hooks) >= webhookMaxHooks {
		writeErr(w, http.StatusBadRequest, "Webhook 数量已达上限")
		return
	}
	secret := webhookSecretPrefix + w5RandomHex(32)
	enc, err := crypto.EncryptSecret(secret)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "加密 Webhook 密钥失败")
		return
	}
	rec := webhookRecord{
		ID:        newID("hook"),
		Name:      name,
		SecretEnc: enc,
		BotID:     botID,
		ChatID:    chatID,
		Template:  tmpl,
		CreatedAt: nowISO(),
	}
	hooks = append(hooks, rec)
	if err := a.saveWebhooks(ctx, hooks); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存 Webhook 失败")
		return
	}
	a.audit("bots-policy", "新增 Webhook "+name, "", "", map[string]any{
		"action": "webhook.create", "webhookId": rec.ID, "botId": botID, "chatId": chatID,
	})
	writeJSON(w, http.StatusCreated, map[string]any{"webhook": rec.view(), "secret": secret})
}

func (a *App) handleDeleteWebhook(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := strings.TrimSpace(r.PathValue("id"))
	hooks, err := a.loadWebhooks(ctx)
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, "读取 Webhook 失败")
		return
	}
	idx := -1
	for i := range hooks {
		if hooks[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		writeErr(w, http.StatusNotFound, "Webhook 不存在")
		return
	}
	removed := hooks[idx]
	hooks = append(hooks[:idx], hooks[idx+1:]...)
	if err := a.saveWebhooks(ctx, hooks); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存 Webhook 失败")
		return
	}
	a.audit("bots-policy", "删除 Webhook "+removed.Name, "", "", map[string]any{
		"action": "webhook.delete", "webhookId": removed.ID, "botId": removed.BotID, "chatId": removed.ChatID,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *App) handleTriggerWebhook(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	db := a.db
	if db == nil {
		writeErr(w, http.StatusServiceUnavailable, "数据库不可用")
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	hooks, err := a.loadWebhooks(ctx)
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, "读取 Webhook 失败")
		return
	}
	var hook *webhookRecord
	for i := range hooks {
		if hooks[i].ID == id {
			h := hooks[i]
			hook = &h
			break
		}
	}
	if hook == nil {
		writeErr(w, http.StatusNotFound, "Webhook 不存在")
		return
	}
	body, rerr := w5ReadBody(r, webhookBodyMaxBytes)
	if rerr != nil {
		if errors.Is(rerr, errW5BodyTooLarge) {
			writeErr(w, http.StatusRequestEntityTooLarge, "请求体过大（上限 64KB）")
			return
		}
		writeErr(w, http.StatusBadRequest, rerr.Error())
		return
	}
	secret, derr := crypto.DecryptSecret(hook.SecretEnc)
	if derr != nil || secret == "" {
		writeErr(w, http.StatusInternalServerError, "Webhook 密钥不可用")
		return
	}
	ts := strings.TrimSpace(r.Header.Get("X-Nebula-Timestamp"))
	sig := strings.TrimSpace(r.Header.Get("X-Nebula-Signature"))
	if ts == "" && sig == "" {
		writeErr(w, http.StatusUnauthorized, "缺少 webhook 签名头")
		return
	}
	now := time.Now()
	if verr := VerifyWebhook(secret, ts, sig, body, now); verr != nil {
		writeErr(w, http.StatusUnauthorized, verr.Error())
		return
	}
	delivery := strings.TrimSpace(r.Header.Get("X-Nebula-Delivery"))
	if len(delivery) > 200 {
		writeErr(w, http.StatusBadRequest, "X-Nebula-Delivery 过长")
		return
	}
	if delivery != "" && webhookDeliveries.seenRecently(hook.ID+":"+delivery, now) {
		writeErr(w, http.StatusConflict, "重复的 webhook 投递")
		return
	}

	var payload struct {
		Message string `json:"message"`
		Text    string `json:"text"`
		ChatID  string `json:"chatId"`
	}
	if len(bytes.TrimSpace(body)) > 0 {
		if jerr := json.Unmarshal(body, &payload); jerr != nil {
			writeErr(w, http.StatusBadRequest, "请求体不是合法的 JSON")
			return
		}
	}
	msgText := strings.TrimSpace(payload.Message)
	if msgText == "" {
		msgText = strings.TrimSpace(payload.Text)
	}
	if hook.Template != "" {
		if msgText != "" && strings.Contains(hook.Template, "{{message}}") {
			msgText = strings.ReplaceAll(hook.Template, "{{message}}", msgText)
		} else if msgText == "" {
			msgText = hook.Template
		}
	}
	if msgText == "" {
		writeErr(w, http.StatusBadRequest, "缺少消息内容")
		return
	}
	if len([]rune(msgText)) > webhookMessageMaxRunes {
		writeErr(w, http.StatusBadRequest, "消息内容过长")
		return
	}
	chatID := hook.ChatID
	if chatID == "" {
		chatID = strings.TrimSpace(payload.ChatID)
	}
	if chatID == "" {
		writeErr(w, http.StatusBadRequest, "缺少目标聊天")
		return
	}
	var chatBot string
	if qerr := w5QueryRowScan(ctx, db, []any{&chatBot}, `SELECT bot_id FROM wy_chats WHERE id=? AND archived_at=''`, chatID); qerr != nil {
		writeErr(w, http.StatusNotFound, "聊天不存在")
		return
	}
	if hook.BotID != "" && chatBot != hook.BotID {
		writeErr(w, http.StatusBadRequest, "聊天不属于该 Bot")
		return
	}
	msgText = a.redactText(msgText)
	nowStr := nowISO()
	payloadMap := map[string]any{"source": "webhook", "webhookId": hook.ID}
	if delivery != "" {
		payloadMap["delivery"] = delivery
	}
	payloadJSON, _ := json.Marshal(payloadMap)
	msg := MessageRow{
		ID:          newID("msg"),
		ChatID:      chatID,
		Role:        "user",
		Kind:        "text",
		Priority:    "normal",
		Body:        msgText,
		PayloadJSON: string(payloadJSON),
		CreatedAt:   nowStr,
	}
	if err := a.tx(ctx, func(tx *sql.Tx) error {
		if err := w5QueryRowScan(ctx, tx, []any{&msg.Seq},
			`INSERT INTO wy_messages(id, chat_id, run_id, task_id, dispatch_id, role, kind, priority, body, payload_json, client_msg_id, created_at, deleted_at)
			 VALUES(?,?,'','','','user','text','normal',?,?,'',?,'') RETURNING seq`,
			msg.ID, msg.ChatID, msg.Body, msg.PayloadJSON, msg.CreatedAt); err != nil {
			return err
		}
		preview := w5ClipRunes(strings.TrimSpace(msg.Body), 120)
		_, err := tx.ExecContext(ctx, `UPDATE wy_chats SET last_message_at=?, last_preview=?, last_role='user', updated_at=? WHERE id=?`,
			msg.CreatedAt, preview, msg.CreatedAt, msg.ChatID)
		return err
	}); err != nil {
		writeErr(w, http.StatusInternalServerError, "写入消息失败")
		return
	}
	a.event("message.created", chatBot, chatID, "", "", map[string]any{
		"messageId": msg.ID, "seq": msg.Seq, "role": "user", "kind": "text",
		"preview": w5ClipRunes(strings.TrimSpace(msg.Body), 120),
	})
	deliveryHash := ""
	if delivery != "" {
		deliveryHash = w5DedupeHash(delivery)
	}
	a.audit("bots-policy", "Webhook 触发："+hook.Name, "", "", map[string]any{
		"action": "webhook.trigger", "webhookId": hook.ID, "botId": chatBot, "chatId": chatID,
		"messageId": msg.ID, "deliveryHash": deliveryHash,
	})
	resp := map[string]any{
		"ok":        true,
		"messageId": msg.ID,
		"seq":       msg.Seq,
		"chatId":    chatID,
		"botId":     chatBot,
	}
	if run, _, rerr := a.startRunForMessage(ctx, chatID, msg, "auto"); rerr != nil {
		resp["runError"] = fmt.Sprintf("%v", rerr)
	} else if run != nil {
		resp["runId"] = run.ID
		resp["runStatus"] = run.Status
	}
	writeJSON(w, http.StatusOK, resp)
}
