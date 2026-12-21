package wenyubots

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/crypto"
)

// webhookSignature returns "sha256=<hex(HMAC-SHA256(secret, body))>".
func webhookSignature(secret string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

// nextBackoff returns the outbox delivery retry delay for a given attempt count
// (attempts is the number of failures so far, starting at 1): 1s, 5s, 30s.
func nextBackoff(attempts int) time.Duration {
	steps := []time.Duration{1 * time.Second, 5 * time.Second, 30 * time.Second}
	if attempts < 1 {
		attempts = 1
	}
	idx := attempts - 1
	if idx >= len(steps) {
		idx = len(steps) - 1
	}
	return steps[idx]
}

// retryBackoff is the task retry delay after a failed worker report:
// 1s, 4s, 15s based on the task's current attempt number.
func retryBackoff(attempt int) time.Duration {
	steps := []time.Duration{1 * time.Second, 4 * time.Second, 15 * time.Second}
	if attempt < 1 {
		attempt = 1
	}
	idx := attempt - 1
	if idx >= len(steps) {
		idx = len(steps) - 1
	}
	return steps[idx]
}

// ---- pump wake registry ----

var (
	outboxWakeMu sync.Mutex
	outboxWakeCh = map[*App]chan struct{}{}
)

func outboxWakeChan(a *App) chan struct{} {
	outboxWakeMu.Lock()
	defer outboxWakeMu.Unlock()
	if ch, ok := outboxWakeCh[a]; ok {
		return ch
	}
	ch := make(chan struct{}, 1)
	outboxWakeCh[a] = ch
	return ch
}

func (a *App) wakeOutbox() {
	select {
	case outboxWakeChan(a) <- struct{}{}:
	default:
	}
}

type outboxRow struct {
	ID          string
	DedupeKey   string
	Event       string
	Priority    string
	PayloadJSON string
	Status      string
	Attempts    int
	LastError   string
	NextTryAt   string
	CreatedAt   string
	SentAt      string
}

// outboxLoop pumps the outbox every 2s and on wake signals until ctx is done.
func (a *App) outboxLoop(ctx context.Context) {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	wake := outboxWakeChan(a)
	a.pumpOutboxBatch(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-wake:
		}
		a.pumpOutboxBatch(ctx)
	}
}

// pumpOutboxBatch delivers due pending outbox rows to matching webhook channels.
func (a *App) pumpOutboxBatch(ctx context.Context) {
	if ctx.Err() != nil {
		return
	}
	now := nowISO()
	rows, err := a.db.QueryContext(ctx,
		`SELECT id,COALESCE(dedupe_key,''),event,COALESCE(priority,''),COALESCE(payload_json,'{}'),status,COALESCE(attempts,0),COALESCE(last_error,''),COALESCE(next_try_at,''),COALESCE(created_at,''),COALESCE(sent_at,'')
		 FROM wy_outbox WHERE status='pending' AND COALESCE(next_try_at,'')<=? ORDER BY created_at ASC, id ASC LIMIT 20`, now)
	if err != nil {
		return
	}
	var batch []outboxRow
	for rows.Next() {
		var ob outboxRow
		if err := rows.Scan(&ob.ID, &ob.DedupeKey, &ob.Event, &ob.Priority, &ob.PayloadJSON, &ob.Status, &ob.Attempts, &ob.LastError, &ob.NextTryAt, &ob.CreatedAt, &ob.SentAt); err != nil {
			continue
		}
		batch = append(batch, ob)
	}
	_ = rows.Close()
	if len(batch) == 0 {
		return
	}
	channels, err := a.loadChannels(ctx)
	if err != nil {
		return
	}
	client := &http.Client{Timeout: 5 * time.Second}
	var wg sync.WaitGroup
	for _, ob := range batch {
		wg.Add(1)
		go func(ob outboxRow) {
			defer wg.Done()
			a.deliverOutbox(ctx, client, channels, ob)
		}(ob)
	}
	wg.Wait()
}

func (a *App) deliverOutbox(ctx context.Context, client *http.Client, channels []NotifyChannel, ob outboxRow) {
	payload := map[string]any{}
	if s := ob.PayloadJSON; s != "" {
		_ = json.Unmarshal([]byte(s), &payload)
	}
	targetID := needField(payload, "channelId")
	var targets []NotifyChannel
	for _, ch := range channels {
		if !ch.Enabled || ch.Type != "webhook" || (ob.Event != "notify.test" && !notifyChannelMatches(ch, ob.Event)) {
			continue
		}
		if targetID != "" && ch.ID != targetID {
			continue
		}
		targets = append(targets, ch)
	}
	now := nowISO()
	// Nothing to deliver (browser-only setup): mark the row sent so it leaves the queue.
	if len(targets) == 0 {
		_, _ = a.db.ExecContext(ctx, `UPDATE wy_outbox SET status='sent', sent_at=?, last_error='' WHERE id=? AND status='pending'`, now, ob.ID)
		return
	}
	bodyMap := map[string]any{}
	for k, v := range payload {
		bodyMap[k] = v
	}
	bodyMap["event"] = ob.Event
	bodyMap["priority"] = ob.Priority
	bodyMap["ts"] = now
	body, err := json.Marshal(bodyMap)
	if err != nil {
		a.outboxFailure(ctx, ob, "解析通知内容失败", "")
		return
	}
	lastErr := ""
	lastChannel := ""
	for _, ch := range targets {
		plain, derr := crypto.DecryptSecret(ch.Secret)
		if derr != nil {
			lastErr, lastChannel = "解密通道密钥失败", ch.ID
			continue
		}
		req, rerr := http.NewRequestWithContext(ctx, http.MethodPost, ch.URL, bytes.NewReader(body))
		if rerr != nil {
			lastErr, lastChannel = "Webhook 地址无效", ch.ID
			continue
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("User-Agent", "Nebula-Wenyu-Bots/1.0")
		req.Header.Set("X-Nebula-Event", ob.Event)
		req.Header.Set("X-Nebula-Delivery", ob.ID)
		req.Header.Set("X-Nebula-Signature", webhookSignature(plain, body))
		resp, herr := client.Do(req)
		if herr != nil {
			lastErr, lastChannel = w4TruncateRunes(herr.Error(), 300), ch.ID
			continue
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			lastErr = fmt.Sprintf("HTTP %d", resp.StatusCode)
			lastChannel = ch.ID
		}
	}
	if lastErr != "" {
		a.outboxFailure(ctx, ob, lastErr, lastChannel)
		return
	}
	_, _ = a.db.ExecContext(ctx, `UPDATE wy_outbox SET status='sent', last_error='', sent_at=? WHERE id=? AND status='pending'`, now, ob.ID)
}

func (a *App) outboxFailure(ctx context.Context, ob outboxRow, msg, channelID string) {
	attempts := ob.Attempts + 1
	now := nowISO()
	if attempts >= 3 {
		_, _ = a.db.ExecContext(ctx,
			`UPDATE wy_outbox SET status='failed', attempts=?, last_error=?, next_try_at=? WHERE id=? AND status='pending'`,
			attempts, msg, now, ob.ID)
		meta := map[string]any{"action": "notify.failed", "event": ob.Event, "outboxId": ob.ID, "attempts": attempts, "error": msg}
		if channelID != "" {
			meta["channelId"] = channelID
		}
		a.audit("bots-notify", fmt.Sprintf("通知投递失败：%s", ob.Event), "", "", meta)
		return
	}
	next := w4ISO(time.Now().Add(nextBackoff(attempts)))
	_, _ = a.db.ExecContext(ctx,
		`UPDATE wy_outbox SET status='pending', attempts=?, last_error=?, next_try_at=? WHERE id=? AND status='pending'`,
		attempts, msg, next, ob.ID)
}
