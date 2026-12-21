package wenyubots

import "sync"

// Event is a real-time event published over SSE (GET /events). Seq matches
// wy_events.seq for persisted events.
type Event struct {
	Seq     int64          `json:"seq"`
	Ts      string         `json:"ts"`
	Kind    string         `json:"kind"`
	BotID   string         `json:"botId,omitempty"`
	ChatID  string         `json:"chatId,omitempty"`
	RunID   string         `json:"runId,omitempty"`
	ItemID  string         `json:"itemId,omitempty"`
	Payload map[string]any `json:"payload,omitempty"`
}

const busSubscriberBuffer = 64

type busSub struct {
	ch     chan Event
	closed bool
	lag    bool
}

// Bus is the in-process fan-out for SSE subscribers. Publish never blocks: a
// subscriber whose 64-event buffer is full is marked lag and disconnected; it
// can reconnect with Last-Event-ID to replay from wy_events.
type Bus struct {
	mu     sync.Mutex
	subs   map[*busSub]struct{}
	closed bool
	done   chan struct{}
}

func newBus() *Bus {
	return &Bus{
		subs: map[*busSub]struct{}{},
		done: make(chan struct{}),
	}
}

// Publish fans ev out to all live subscribers (non-blocking). Slow
// subscribers are marked lag and closed so they do not hold up others.
func (b *Bus) Publish(ev Event) {
	if b == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return
	}
	for sub := range b.subs {
		if sub.closed {
			delete(b.subs, sub)
			continue
		}
		select {
		case sub.ch <- ev:
		default:
			sub.lag = true
			sub.closed = true
			close(sub.ch)
			delete(b.subs, sub)
		}
	}
}

// Subscribe registers a subscriber and returns its channel plus an idempotent
// cancel function.
func (b *Bus) Subscribe() (<-chan Event, func()) {
	sub := &busSub{ch: make(chan Event, busSubscriberBuffer)}
	if b == nil {
		close(sub.ch)
		return sub.ch, func() {}
	}
	b.mu.Lock()
	if b.closed {
		sub.closed = true
		close(sub.ch)
		b.mu.Unlock()
		return sub.ch, func() {}
	}
	b.subs[sub] = struct{}{}
	b.mu.Unlock()

	var once sync.Once
	cancel := func() {
		once.Do(func() {
			b.mu.Lock()
			defer b.mu.Unlock()
			if sub.closed {
				return
			}
			sub.closed = true
			close(sub.ch)
			delete(b.subs, sub)
		})
	}
	return sub.ch, cancel
}

// Close closes every subscriber channel and marks the bus closed. Idempotent.
func (b *Bus) Close() {
	if b == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return
	}
	b.closed = true
	close(b.done)
	for sub := range b.subs {
		if !sub.closed {
			sub.closed = true
			close(sub.ch)
		}
		delete(b.subs, sub)
	}
}

// Clients returns the number of active subscribers.
func (b *Bus) Clients() int {
	if b == nil {
		return 0
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.subs)
}

// Done returns a channel closed when the bus is closed.
func (b *Bus) Done() <-chan struct{} {
	if b == nil {
		ch := make(chan struct{})
		close(ch)
		return ch
	}
	return b.done
}

func (b *Bus) isClosed() bool {
	if b == nil {
		return true
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.closed
}
