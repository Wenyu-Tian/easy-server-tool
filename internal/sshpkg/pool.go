package sshpkg

import (
	"errors"
	"sync"
	"sync/atomic"
	"time"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/obs"
)

// Pool tuning defaults.
const (
	DefaultPoolIdleTimeout = 60 * time.Second
	DefaultPoolMaxIdle     = 16
	poolProbeTimeout       = 2 * time.Second
	poolReapInterval       = 15 * time.Second
)

// PoolStats is a snapshot of a Pool's counters.
type PoolStats struct {
	Open    int    `json:"open"`
	Hits    uint64 `json:"hits"`
	Misses  uint64 `json:"misses"`
	Created uint64 `json:"created"`
	Closed  uint64 `json:"closed"`
	Evicted uint64 `json:"evicted"`
}

type pooledConn struct {
	conn     *Conn
	lastUsed time.Time
	hostID   string
}

// Pool caches idle SSH connections per hostId. Connections are borrowed with
// Get and returned to the idle list via the release func. Multiple concurrent
// callers on the same host simply open multiple channels on a shared connection
// (x/crypto/ssh supports concurrent channels); a borrowed connection is never
// handed to a second borrower until released, so at most maxIdle idle
// connections per pool are kept and bursts create temporary extra connections.
type Pool struct {
	mu          sync.Mutex
	idle        map[string][]*pooledConn // hostID -> LIFO idle stack
	dialFn      func(*models.HostRecord, Options) (*Conn, error)
	idleTimeout time.Duration
	maxIdle     int

	hits    uint64
	misses  uint64
	created uint64
	closed  uint64
	evicted uint64

	closedFlag atomic.Bool
	stopCh     chan struct{}
	doneCh     chan struct{}
	closeOnce  sync.Once
	nowFn      func() time.Time
}

// NewPool creates a standalone pool with custom limits and dialer (nil dialer
// uses Dial). A zero idleTimeout/maxIdle falls back to the defaults.
func NewPool(idleTimeout time.Duration, maxIdle int, dialFn func(*models.HostRecord, Options) (*Conn, error)) *Pool {
	if idleTimeout <= 0 {
		idleTimeout = DefaultPoolIdleTimeout
	}
	if maxIdle <= 0 {
		maxIdle = DefaultPoolMaxIdle
	}
	if dialFn == nil {
		dialFn = Dial
	}
	p := &Pool{
		idle:        make(map[string][]*pooledConn),
		dialFn:      dialFn,
		idleTimeout: idleTimeout,
		maxIdle:     maxIdle,
		stopCh:      make(chan struct{}),
		doneCh:      make(chan struct{}),
		nowFn:       time.Now,
	}
	go p.reapLoop()
	return p
}

// Get borrows a connection for rec. If an idle connection exists and passes a
// health probe it is reused (hit); otherwise a new connection is dialed. If a
// pooled connection turns out to be dead at Get time it is dropped and a fresh
// connection is dialed once (counted as evicted + miss).
func (p *Pool) Get(rec *models.HostRecord, opts Options) (*Conn, func(), error) {
	if rec == nil {
		return nil, nil, errors.New("主机不存在")
	}
	hostID := rec.ID
	if hostID == "" {
		hostID = rec.Host
	}

	for {
		if p.closedFlag.Load() {
			return nil, nil, errors.New("SSH 连接池已关闭")
		}
		pc := p.popIdle(hostID)
		if pc == nil {
			break
		}
		if pc.conn == nil || pc.conn.Closed() || !probeConn(pc.conn) {
			p.mu.Lock()
			p.evicted++
			p.closed++
			p.mu.Unlock()
			publishStats(p)
			if pc.conn != nil {
				_ = pc.conn.Close()
			}
			continue
		}
		obs.IncSSHOp("pool_reuse")
		p.mu.Lock()
		p.hits++
		p.mu.Unlock()
		publishStats(p)
		return pc.conn, p.makeRelease(hostID, pc.conn), nil
	}

	// Miss: dial a new connection outside the lock.
	p.mu.Lock()
	p.misses++
	p.mu.Unlock()
	conn, err := p.dialFn(rec, opts)
	if err != nil {
		publishStats(p)
		return nil, nil, err
	}
	obs.IncSSHOp("dial")
	p.mu.Lock()
	p.created++
	p.mu.Unlock()
	publishStats(p)
	return conn, p.makeRelease(hostID, conn), nil
}

func (p *Pool) makeRelease(hostID string, conn *Conn) func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			if p.closedFlag.Load() {
				p.mu.Lock()
				p.closed++
				p.mu.Unlock()
				_ = conn.Close()
				publishStats(p)
				return
			}
			if conn == nil || conn.Closed() {
				p.mu.Lock()
				p.closed++
				p.mu.Unlock()
				publishStats(p)
				return
			}
			now := p.nowFn()
			p.mu.Lock()
			if len(p.idle[hostID]) >= p.maxIdle || p.closedFlag.Load() {
				p.closed++
				p.mu.Unlock()
				_ = conn.Close()
				publishStats(p)
				return
			}
			p.idle[hostID] = append(p.idle[hostID], &pooledConn{conn: conn, lastUsed: now, hostID: hostID})
			p.mu.Unlock()
			publishStats(p)
		})
	}
}

// popIdle removes and returns the most recently used idle conn for hostID.
func (p *Pool) popIdle(hostID string) *pooledConn {
	p.mu.Lock()
	defer p.mu.Unlock()
	stack := p.idle[hostID]
	if len(stack) == 0 {
		return nil
	}
	pc := stack[len(stack)-1]
	stack[len(stack)-1] = nil
	stack = stack[:len(stack)-1]
	if len(stack) == 0 {
		delete(p.idle, hostID)
	} else {
		p.idle[hostID] = stack
	}
	return pc
}

// probeConn verifies a pooled connection is still usable with a lightweight
// keepalive global request bounded by poolProbeTimeout.
func probeConn(c *Conn) bool {
	if c == nil || c.Client == nil || c.Closed() {
		return false
	}
	ch := make(chan error, 1)
	go func() {
		_, _, err := c.Client.SendRequest("keepalive@nebula", true, nil)
		ch <- err
	}()
	select {
	case err := <-ch:
		if err != nil {
			return false
		}
		return !c.Closed()
	case <-time.After(poolProbeTimeout):
		// Unresponsive connection: close it so the goroutine unblocks.
		_ = c.Close()
		return false
	}
}

func (p *Pool) reapLoop() {
	defer close(p.doneCh)
	t := time.NewTicker(poolReapInterval)
	defer t.Stop()
	for {
		select {
		case <-p.stopCh:
			return
		case <-t.C:
			p.reapIdle()
		}
	}
}

// reapIdle evicts idle connections older than idleTimeout.
func (p *Pool) reapIdle() {
	now := p.nowFn()
	var toClose []*Conn
	p.mu.Lock()
	for hostID, stack := range p.idle {
		keep := stack[:0]
		for _, pc := range stack {
			if now.Sub(pc.lastUsed) > p.idleTimeout || pc.conn == nil || pc.conn.Closed() {
				if pc.conn != nil {
					toClose = append(toClose, pc.conn)
				}
				p.evicted++
			} else {
				keep = append(keep, pc)
			}
		}
		if len(keep) == 0 {
			delete(p.idle, hostID)
		} else {
			p.idle[hostID] = keep
		}
	}
	p.mu.Unlock()
	for _, c := range toClose {
		_ = c.Close()
	}
	if len(toClose) > 0 {
		publishStats(p)
	}
}

// Stats returns a snapshot of the pool counters. Open is the number of idle
// connections currently held by the pool.
func (p *Pool) Stats() PoolStats {
	p.mu.Lock()
	defer p.mu.Unlock()
	open := 0
	for _, stack := range p.idle {
		open += len(stack)
	}
	return PoolStats{Open: open, Hits: p.hits, Misses: p.misses, Created: p.created, Closed: p.closed, Evicted: p.evicted}
}

// CloseAll closes every idle connection and stops the reaper. Connections
// currently borrowed are closed when released. The pool is unusable afterwards.
func (p *Pool) CloseAll() {
	p.closeOnce.Do(func() {
		p.closedFlag.Store(true)
		close(p.stopCh)
		<-p.doneCh
		var toClose []*Conn
		p.mu.Lock()
		for hostID, stack := range p.idle {
			for _, pc := range stack {
				if pc.conn != nil {
					toClose = append(toClose, pc.conn)
					p.closed++
				}
			}
			delete(p.idle, hostID)
		}
		p.mu.Unlock()
		for _, c := range toClose {
			_ = c.Close()
		}
		publishStats(p)
	})
}

/* ---------------- process-wide default pool ---------------- */

var (
	defaultPoolMu sync.Mutex
	defaultPool   *Pool
)

// DefaultPool returns the process-wide SSH connection pool, creating it lazily.
func DefaultPool() *Pool {
	defaultPoolMu.Lock()
	defer defaultPoolMu.Unlock()
	if defaultPool == nil {
		defaultPool = NewPool(DefaultPoolIdleTimeout, DefaultPoolMaxIdle, nil)
	}
	return defaultPool
}

// PoolStatsSnapshot returns stats of the default pool (zero values before init).
func PoolStatsSnapshot() PoolStats { return DefaultPool().Stats() }

// CloseAllPools closes and resets the default pool (called from Shutdown). Any
// later DefaultPool call starts a fresh pool.
func CloseAllPools() {
	defaultPoolMu.Lock()
	p := defaultPool
	defaultPool = nil
	defaultPoolMu.Unlock()
	if p != nil {
		p.CloseAll()
	}
	publishStats(nil)
}

func publishStats(p *Pool) {
	if p == nil {
		obs.SetSSHPoolSnapshot(0, 0, 0, 0, 0, 0)
		return
	}
	st := p.Stats()
	obs.SetSSHPoolSnapshot(int64(st.Open), st.Hits, st.Misses, st.Created, st.Closed, st.Evicted)
}

// Closed reports whether the connection has been closed.
func (c *Conn) Closed() bool {
	if c == nil {
		return true
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closed
}
