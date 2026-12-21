package sshpkg

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/nebula-console/nebula/internal/models"
)

/* ---------------- minimal in-process SSH server for tests ---------------- */

type mockSSHServer struct {
	ln       net.Listener
	addr     string
	mu       sync.Mutex
	conns    map[ssh.Conn]struct{}
	accepted atomic.Int64
	closed   atomic.Bool
	wg       sync.WaitGroup
}

func startMockSSHServer(t *testing.T) *mockSSHServer {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate host key: %v", err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatalf("signer: %v", err)
	}
	cfg := &ssh.ServerConfig{
		PasswordCallback: func(c ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
			if c.User() == "tester" && string(pass) == "secret" {
				return nil, nil
			}
			return nil, errors.New("auth failed")
		},
	}
	cfg.AddHostKey(signer)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	s := &mockSSHServer{ln: ln, addr: ln.Addr().String(), conns: map[ssh.Conn]struct{}{}}
	go s.acceptLoop(cfg)
	t.Cleanup(s.Close)
	return s
}

func (s *mockSSHServer) acceptLoop(cfg *ssh.ServerConfig) {
	for {
		nc, err := s.ln.Accept()
		if err != nil {
			return
		}
		s.accepted.Add(1)
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			sc, chans, reqs, err := ssh.NewServerConn(nc, cfg)
			if err != nil {
				nc.Close()
				return
			}
			s.mu.Lock()
			s.conns[sc] = struct{}{}
			s.mu.Unlock()
			go func() {
				for req := range reqs {
					if req.WantReply {
						// keepalive probes succeed; tcpip-forward etc. rejected
						_ = req.Reply(req.Type == "keepalive@nebula" || req.Type == "keepalive@openssh.com", nil)
					}
				}
			}()
			for nc2 := range chans {
				if nc2.ChannelType() != "session" {
					_ = nc2.Reject(ssh.UnknownChannelType, "only session")
					continue
				}
				ch, chreqs, err := nc2.Accept()
				if err != nil {
					continue
				}
				go func() {
					defer ch.Close()
					for req := range chreqs {
						switch req.Type {
						case "exec":
							var payload struct{ Command string }
							_ = ssh.Unmarshal(req.Payload, &payload)
							_ = req.Reply(true, nil)
							_, _ = io.WriteString(ch, "ok:"+payload.Command+"\n")
							status := make([]byte, 4)
							binary.BigEndian.PutUint32(status, 0)
							_, _ = ch.SendRequest("exit-status", false, status)
							ch.CloseWrite()
							return
						case "subsystem":
							_ = req.Reply(false, nil)
						default:
							_ = req.Reply(false, nil)
						}
					}
				}()
			}
			sc.Wait()
			s.mu.Lock()
			delete(s.conns, sc)
			s.mu.Unlock()
		}()
	}
}

func (s *mockSSHServer) Close() {
	if s.closed.Swap(true) {
		return
	}
	_ = s.ln.Close()
	s.mu.Lock()
	for c := range s.conns {
		_ = c.Close()
	}
	s.mu.Unlock()
	s.wg.Wait()
}

// dropAll forcibly closes every server-side connection (simulates remote idle drop).
func (s *mockSSHServer) dropAll() {
	s.mu.Lock()
	for c := range s.conns {
		_ = c.Close()
	}
	s.mu.Unlock()
}

func testHostRecord(addr string) *models.HostRecord {
	host, portStr, _ := net.SplitHostPort(addr)
	var port int
	fmt.Sscanf(portStr, "%d", &port)
	return &models.HostRecord{
		ID: "host_test_1", Name: "mock", Host: host, Port: port,
		Username: "tester", AuthType: "password", Password: "secret",
	}
}

func testOpts() Options {
	return Options{ConnectTimeout: 3 * time.Second}
}

func TestPoolReusesConnection(t *testing.T) {
	srv := startMockSSHServer(t)
	rec := testHostRecord(srv.addr)
	pool := NewPool(time.Minute, 4, nil)
	defer pool.CloseAll()

	conn1, release1, err := pool.Get(rec, testOpts())
	if err != nil {
		t.Fatalf("Get 1: %v", err)
	}
	release1()
	conn2, release2, err := pool.Get(rec, testOpts())
	if err != nil {
		t.Fatalf("Get 2: %v", err)
	}
	if conn2 != conn1 {
		t.Fatalf("expected pooled connection reuse")
	}
	res, err := conn2.Exec("echo hi", 2*time.Second, 1024)
	if err != nil || res.Stdout != "ok:echo hi\n" {
		t.Fatalf("Exec on reused conn: res=%+v err=%v", res, err)
	}
	release2()

	st := pool.Stats()
	if st.Hits != 1 || st.Misses != 1 || st.Created != 1 || st.Open != 1 {
		t.Fatalf("stats unexpected: %+v", st)
	}
	if srv.accepted.Load() != 1 {
		t.Fatalf("server accepted %d dials, want 1", srv.accepted.Load())
	}
}

func TestPoolConcurrentExecOnSharedConn(t *testing.T) {
	srv := startMockSSHServer(t)
	rec := testHostRecord(srv.addr)
	pool := NewPool(time.Minute, 4, nil)
	defer pool.CloseAll()

	// Warm the pool with one idle connection, then borrow concurrently.
	_, rel, err := pool.Get(rec, testOpts())
	if err != nil {
		t.Fatal(err)
	}
	rel()

	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			err := func() error {
				c, r, err := pool.Get(rec, testOpts())
				if err != nil {
					return err
				}
				defer r()
				res, err := c.Exec(fmt.Sprintf("cmd-%d", i), 3*time.Second, 1024)
				if err != nil {
					return err
				}
				want := fmt.Sprintf("ok:cmd-%d\n", i)
				if res.Stdout != want {
					return fmt.Errorf("stdout=%q want %q", res.Stdout, want)
				}
				return nil
			}()
			if err != nil {
				errs <- err
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent exec: %v", err)
	}
	st := pool.Stats()
	if st.Hits < 1 {
		t.Fatalf("expected at least one hit, stats=%+v", st)
	}
	// Every remote session ran successfully; no leaked open conns beyond maxIdle.
	if st.Open > 4 {
		t.Fatalf("idle open=%d exceeds maxIdle=4", st.Open)
	}
}

func TestPoolDetectsDeadConnectionAndRedials(t *testing.T) {
	srv := startMockSSHServer(t)
	rec := testHostRecord(srv.addr)
	pool := NewPool(time.Minute, 4, nil)
	defer pool.CloseAll()

	c1, r1, err := pool.Get(rec, testOpts())
	if err != nil {
		t.Fatal(err)
	}
	r1()
	// Simulate remote idle disconnect.
	srv.dropAll()
	// Wait until the client notices the transport is closed.
	deadline := time.Now().Add(3 * time.Second)
	for !c1.Closed() && time.Now().Before(deadline) {
		// Client may only detect on next write/keepalive; force detect via probe path.
		time.Sleep(20 * time.Millisecond)
		break
	}
	c2, r2, err := pool.Get(rec, testOpts())
	if err != nil {
		t.Fatalf("Get after drop: %v", err)
	}
	defer r2()
	if c2 == c1 {
		t.Fatalf("dead connection was reused instead of redialed")
	}
	res, err := c2.Exec("after-drop", 2*time.Second, 1024)
	if err != nil || res.Stdout != "ok:after-drop\n" {
		t.Fatalf("Exec after redial: res=%+v err=%v", res, err)
	}
	st := pool.Stats()
	if st.Evicted < 1 || st.Misses < 2 || st.Created < 2 {
		t.Fatalf("expected eviction + redial, stats=%+v", st)
	}
}

func TestPoolEvictsIdleAfterTimeout(t *testing.T) {
	srv := startMockSSHServer(t)
	rec := testHostRecord(srv.addr)
	pool := NewPool(30*time.Millisecond, 4, nil)
	defer pool.CloseAll()

	c, r, err := pool.Get(rec, testOpts())
	if err != nil {
		t.Fatal(err)
	}
	r()
	if pool.Stats().Open != 1 {
		t.Fatalf("expected 1 idle conn")
	}
	time.Sleep(60 * time.Millisecond)
	pool.reapIdle()
	st := pool.Stats()
	if st.Open != 0 || st.Evicted != 1 {
		t.Fatalf("expected idle eviction, stats=%+v", st)
	}
	if !c.Closed() {
		t.Fatalf("evicted conn should be closed")
	}
}

func TestPoolMaxIdleClosesExcess(t *testing.T) {
	srv := startMockSSHServer(t)
	rec := testHostRecord(srv.addr)
	pool := NewPool(time.Minute, 1, nil)
	defer pool.CloseAll()

	c1, r1, err := pool.Get(rec, testOpts())
	if err != nil {
		t.Fatal(err)
	}
	c2, r2, err := pool.Get(rec, testOpts())
	if err != nil {
		t.Fatal(err)
	}
	if c1 == c2 {
		t.Fatalf("concurrent borrows must not share a borrowed conn")
	}
	r1()
	r2()
	st := pool.Stats()
	if st.Open != 1 {
		t.Fatalf("idle open=%d want 1 (maxIdle)", st.Open)
	}
	if st.Closed < 1 {
		t.Fatalf("expected excess conn closed, stats=%+v", st)
	}
}

func TestPoolCloseAllAndAfterClose(t *testing.T) {
	srv := startMockSSHServer(t)
	rec := testHostRecord(srv.addr)
	pool := NewPool(time.Minute, 4, nil)

	c, r, err := pool.Get(rec, testOpts())
	if err != nil {
		t.Fatal(err)
	}
	r()
	pool.CloseAll()
	if !c.Closed() {
		t.Fatalf("CloseAll should close idle conns")
	}
	if _, _, err := pool.Get(rec, testOpts()); err == nil {
		t.Fatalf("Get after CloseAll should fail")
	}
	// Borrowed connection released after CloseAll is closed rather than pooled.
	pool2 := NewPool(time.Minute, 4, nil)
	c2, r2, err := pool2.Get(rec, testOpts())
	if err != nil {
		t.Fatal(err)
	}
	pool2.CloseAll()
	r2()
	if !c2.Closed() {
		t.Fatalf("release after CloseAll should close the conn")
	}
}

func TestPoolDialErrorPropagates(t *testing.T) {
	rec := &models.HostRecord{ID: "h", Host: "127.0.0.1", Port: 1, Username: "u", AuthType: "password", Password: "p"}
	pool := NewPool(time.Minute, 2, nil)
	defer pool.CloseAll()
	if _, _, err := pool.Get(rec, Options{ConnectTimeout: 300 * time.Millisecond}); err == nil {
		t.Fatalf("expected dial error")
	}
	st := pool.Stats()
	if st.Misses != 1 || st.Created != 0 || st.Hits != 0 {
		t.Fatalf("stats after dial error: %+v", st)
	}
}

func TestClosedMethod(t *testing.T) {
	var nilConn *Conn
	if !nilConn.Closed() {
		t.Fatalf("nil conn should report closed")
	}
	srv := startMockSSHServer(t)
	rec := testHostRecord(srv.addr)
	c, err := Dial(rec, testOpts())
	if err != nil {
		t.Fatal(err)
	}
	if c.Closed() {
		t.Fatalf("fresh conn should be open")
	}
	_ = c.Close()
	if !c.Closed() {
		t.Fatalf("closed conn should report closed")
	}
}

func TestDefaultPoolStatsSnapshot(t *testing.T) {
	CloseAllPools()
	srv := startMockSSHServer(t)
	rec := testHostRecord(srv.addr)
	p := DefaultPool()
	_, r, err := p.Get(rec, testOpts())
	if err != nil {
		t.Fatal(err)
	}
	r()
	_, r2, err := p.Get(rec, testOpts())
	if err != nil {
		t.Fatal(err)
	}
	r2()
	st := PoolStatsSnapshot()
	if st.Hits != 1 || st.Misses != 1 || st.Open != 1 {
		t.Fatalf("default pool stats: %+v", st)
	}
	CloseAllPools()
	if st2 := PoolStatsSnapshot(); st2.Open != 0 || st2.Hits != 0 {
		t.Fatalf("stats after CloseAllPools: %+v", st2)
	}
}
