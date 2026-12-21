package wenyubots

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	sseReplayLimit = 512
	ssePingEvery   = 15 * time.Second
	sseWriteWait   = 10 * time.Second
)

func (a *App) registerEvents(mux *http.ServeMux) {
	mux.HandleFunc("GET /events", a.handleEvents)
}

func parseLastEventID(r *http.Request) int64 {
	if r == nil {
		return 0
	}
	raw := strings.TrimSpace(r.Header.Get("Last-Event-ID"))
	if raw == "" {
		raw = strings.TrimSpace(r.URL.Query().Get("after"))
	}
	if raw == "" {
		raw = strings.TrimSpace(r.URL.Query().Get("since"))
	}
	if raw == "" {
		return 0
	}
	if strings.Contains(raw, ",") {
		parts := strings.Split(raw, ",")
		raw = strings.TrimSpace(parts[len(parts)-1])
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n < 0 {
		return 0
	}
	return n
}

// loadEventsAfter returns up to limit+1 persisted events with seq > after.
func loadEventsAfter(ctx context.Context, q wyQueryer, after int64, limit int) ([]Event, error) {
	query := `SELECT seq, ts, kind, bot_id, chat_id, run_id, item_id, payload_json FROM wy_events WHERE seq > ? ORDER BY seq ASC LIMIT ?`
	if q == nil {
		return nil, errors.New("数据库不可用")
	}
	rows, err := q.QueryContext(ctx, query, after, limit+1)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Event{}
	for rows.Next() {
		var ev Event
		var payloadJSON string
		if err := rows.Scan(&ev.Seq, &ev.Ts, &ev.Kind, &ev.BotID, &ev.ChatID, &ev.RunID, &ev.ItemID, &payloadJSON); err != nil {
			return nil, err
		}
		ev.Payload = parseJSONMap(payloadJSON)
		out = append(out, ev)
	}
	return out, rows.Err()
}

func latestEventSeq(ctx context.Context, q wyQueryer) int64 {
	if q == nil {
		return 0
	}
	seq, err := wyScalarInt(ctx, q, `SELECT COALESCE(MAX(seq),0) FROM wy_events`, nil)
	if err != nil {
		return 0
	}
	return seq
}

func writeSSEEvent(buf *bytes.Buffer, ev Event) error {
	raw, err := json.Marshal(ev)
	if err != nil {
		raw = []byte(`{"kind":"unknown"}`)
	}
	if ev.Seq > 0 {
		fmt.Fprintf(buf, "id: %d\n", ev.Seq)
	}
	kind := ev.Kind
	if kind == "" {
		kind = "message"
	}
	// Event names must not contain newlines.
	kind = strings.ReplaceAll(strings.ReplaceAll(kind, "\n", ""), "\r", "")
	fmt.Fprintf(buf, "event: %s\ndata: %s\n\n", kind, raw)
	return nil
}

func writeSSEResync(buf *bytes.Buffer, latest int64) {
	raw, _ := json.Marshal(map[string]any{"seq": latest})
	fmt.Fprintf(buf, "event: resync\ndata: %s\n\n", raw)
}

// handleEvents streams Server-Sent Events (contract §2.2):
//   - GET /events
//   - retry: 3000 first frame, 15s ": ping" keepalives
//   - Last-Event-ID / ?after= replays up to 512 persisted events from wy_events
//   - seq gaps (pruned/lagged events) emit `event: resync` so the client refetches
func (a *App) handleEvents(w http.ResponseWriter, r *http.Request) {
	bus := a.currentBus()
	db := a.currentDB()
	if bus == nil || db == nil {
		writeErr(w, http.StatusServiceUnavailable, "Bots 服务未启动")
		return
	}
	// Write deadlines are set per write and cleared right after so the long
	// lived stream is not cut off by an idle timer.
	rc := http.NewResponseController(w)

	flush := func() error {
		if err := rc.Flush(); err == nil {
			return nil
		}
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
			return nil
		}
		return errors.New("流式响应不支持 Flush")
	}

	last := parseLastEventID(r)

	// Subscribe before reading/replaying so no live event is lost between the
	// replay snapshot and the live stream.
	sub, unsubscribe := bus.Subscribe()
	defer unsubscribe()

	h := w.Header()
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-cache")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	var buf bytes.Buffer
	buf.WriteString("retry: 3000\n\n")
	_, _ = w.Write(buf.Bytes())
	if err := flush(); err != nil {
		return
	}

	latest := latestEventSeq(r.Context(), db)
	cursor := int64(0)
	if last > 0 {
		replayed, err := loadEventsAfter(r.Context(), db, last, sseReplayLimit)
		if err != nil {
			return
		}
		if len(replayed) > sseReplayLimit {
			// More than 512 events behind: deliver the first 512, then resync.
			buf.Reset()
			for _, ev := range replayed[:sseReplayLimit] {
				_ = writeSSEEvent(&buf, ev)
			}
			writeSSEResync(&buf, latest)
			if _, err := w.Write(buf.Bytes()); err != nil {
				return
			}
			if err := flush(); err != nil {
				return
			}
			cursor = latest
		} else if len(replayed) == 0 && last > latest {
			// The DB was rolled back (e.g. backup restore): cursor is ahead.
			buf.Reset()
			writeSSEResync(&buf, latest)
			if _, err := w.Write(buf.Bytes()); err != nil {
				return
			}
			if err := flush(); err != nil {
				return
			}
			cursor = latest
		} else if len(replayed) > 0 && replayed[0].Seq > last+1 {
			// Old events were pruned; tell the client to refetch its snapshot.
			buf.Reset()
			writeSSEResync(&buf, latest)
			if _, err := w.Write(buf.Bytes()); err != nil {
				return
			}
			if err := flush(); err != nil {
				return
			}
			cursor = latest
		} else {
			buf.Reset()
			for _, ev := range replayed {
				_ = writeSSEEvent(&buf, ev)
				cursor = ev.Seq
			}
			if len(replayed) > 0 {
				if _, err := w.Write(buf.Bytes()); err != nil {
					return
				}
				if err := flush(); err != nil {
					return
				}
			}
			if cursor == 0 {
				cursor = last
			}
		}
	} else {
		// Fresh connection without Last-Event-ID: stream from now on.
		cursor = latest
	}

	ping := time.NewTicker(ssePingEvery)
	defer ping.Stop()
	done := bus.Done()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-done:
			return
		case ev, ok := <-sub:
			if !ok {
				// Slow subscriber (lag) or bus closed: drop the connection; the
				// browser reconnects with Last-Event-ID and replays.
				return
			}
			buf.Reset()
			if ev.Kind == "snapshot" {
				_ = writeSSEEvent(&buf, ev)
				if ev.Seq > cursor {
					cursor = ev.Seq
				}
			} else {
				if ev.Seq > 0 && cursor > 0 && ev.Seq <= cursor {
					// Already delivered during replay.
					continue
				}
				if ev.Seq > 0 && cursor > 0 && ev.Seq > cursor+1 {
					writeSSEResync(&buf, ev.Seq)
				}
				_ = writeSSEEvent(&buf, ev)
				if ev.Seq > cursor {
					cursor = ev.Seq
				}
			}
			_ = rc.SetWriteDeadline(time.Now().Add(sseWriteWait))
			_, werr := w.Write(buf.Bytes())
			if werr == nil {
				werr = flush()
			}
			_ = rc.SetWriteDeadline(time.Time{})
			if werr != nil {
				return
			}
		case <-ping.C:
			_ = rc.SetWriteDeadline(time.Now().Add(sseWriteWait))
			_, perr := w.Write([]byte(": ping\n\n"))
			if perr == nil {
				perr = flush()
			}
			_ = rc.SetWriteDeadline(time.Time{})
			if perr != nil {
				return
			}
		}
	}
}

var _ = sql.ErrNoRows
