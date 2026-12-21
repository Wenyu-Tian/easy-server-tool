package sshpkg

import (
	"crypto/ed25519"
	"crypto/rand"
	"fmt"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/nebula-console/nebula/internal/models"
)

// memHostKeyStore is a concurrency-safe in-memory HostKeyStore for tests.
type memHostKeyStore struct {
	mu   sync.Mutex
	data map[string]models.HostKeyInfo
}

func newMemStore() *memHostKeyStore {
	return &memHostKeyStore{data: map[string]models.HostKeyInfo{}}
}

func (m *memHostKeyStore) GetHostKey(key string) (*models.HostKeyInfo, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if rec, ok := m.data[key]; ok {
		cp := rec
		return &cp, nil
	}
	return nil, nil
}

func (m *memHostKeyStore) SaveHostKey(key string, info models.HostKeyInfo) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.data[key] = info
	return nil
}

func (m *memHostKeyStore) DeleteHostKey(key string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.data, key)
	return nil
}

func (m *memHostKeyStore) snapshot() map[string]models.HostKeyInfo {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make(map[string]models.HostKeyInfo, len(m.data))
	for k, v := range m.data {
		out[k] = v
	}
	return out
}

type auditEvent struct {
	typ, msg, hostID string
	meta             map[string]any
}

type fakeSSHServer struct {
	addr      string
	host      string
	port      int
	signer    ssh.Signer
	clientKey ssh.PublicKey
	ln        net.Listener
	closeOnce sync.Once
}

func newSigner(t *testing.T) ssh.Signer {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatalf("NewSignerFromKey: %v", err)
	}
	return signer
}

func newFakeSSHServer(t *testing.T, signer ssh.Signer) *fakeSSHServer {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	s := &fakeSSHServer{ln: ln, signer: signer}
	host, portStr, _ := net.SplitHostPort(ln.Addr().String())
	s.host = host
	_, _ = fmt.Sscanf(portStr, "%d", &s.port)
	go s.serve()
	t.Cleanup(s.Close)
	return s
}

func (s *fakeSSHServer) Close() {
	s.closeOnce.Do(func() { _ = s.ln.Close() })
}

func (s *fakeSSHServer) serve() {
	for {
		nConn, err := s.ln.Accept()
		if err != nil {
			return
		}
		go func(c net.Conn) {
			defer c.Close()
			cfg := &ssh.ServerConfig{
				PasswordCallback: func(conn ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
					if len(pass) > 0 {
						return &ssh.Permissions{}, nil
					}
					return nil, fmt.Errorf("denied")
				},
				PublicKeyCallback: func(conn ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
					return &ssh.Permissions{}, nil
				},
			}
			cfg.AddHostKey(s.signer)
			_, chans, reqs, herr := ssh.NewServerConn(c, cfg)
			if herr != nil {
				return
			}
			go ssh.DiscardRequests(reqs)
			for ch := range chans {
				// Reject all channels; handshake success is all we test for Dial.
				_ = ch.Reject(ssh.Prohibited, "test server")
			}
		}(nConn)
	}
}

func hostRec(id, host string, port int) *models.HostRecord {
	return &models.HostRecord{
		ID: id, Name: "测试主机-" + id, Host: host, Port: port,
		Username: "ubuntu", AuthType: "password", Password: "secret",
	}
}

func setupHooks(t *testing.T, policy string) (*memHostKeyStore, *[]auditEvent) {
	t.Helper()
	store := newMemStore()
	events := &[]auditEvent{}
	var mu sync.Mutex
	SetHostKeyStore(store)
	SetDefaultHostKeyPolicy(policy)
	SetAuditHook(func(typ, msg, hostID, hostName string, meta map[string]any) {
		mu.Lock()
		*events = append(*events, auditEvent{typ: typ, msg: msg, hostID: hostID, meta: meta})
		mu.Unlock()
	})
	t.Cleanup(func() {
		SetHostKeyStore(nil)
		SetAuditHook(nil)
		SetDefaultHostKeyPolicy(HostKeyPolicyAcceptNew)
	})
	return store, events
}

func TestHostKeyFingerprint(t *testing.T) {
	signer := newSigner(t)
	fp := HostKeyFingerprint(signer.PublicKey())
	if !strings.HasPrefix(fp, "SHA256:") {
		t.Fatalf("fingerprint = %q, want SHA256: prefix", fp)
	}
	// Must equal OpenSSH's canonical fingerprint for the same key.
	if want := ssh.FingerprintSHA256(signer.PublicKey()); fp != want {
		t.Fatalf("fingerprint mismatch: got %q want %q", fp, want)
	}
	if HostKeyFingerprint(nil) != "" {
		t.Fatal("nil key should yield empty fingerprint")
	}
}

func TestAcceptNewFirstConnectionRecordsTrusted(t *testing.T) {
	srv := newFakeSSHServer(t, newSigner(t))
	store, events := setupHooks(t, HostKeyPolicyAcceptNew)
	rec := hostRec("host_a", srv.host, srv.port)
	c, err := Dial(rec, DefaultOptions)
	if err != nil {
		t.Fatalf("first Dial should succeed under accept-new: %v", err)
	}
	c.Close()
	got := store.snapshot()["host_a"]
	wantFP := HostKeyFingerprint(srv.signer.PublicKey())
	if got.Fingerprint != wantFP {
		t.Fatalf("recorded fingerprint = %q, want %q", got.Fingerprint, wantFP)
	}
	if got.Status != HostKeyStatusTrusted {
		t.Fatalf("status = %q, want trusted", got.Status)
	}
	if got.KeyType != "ssh-ed25519" {
		t.Fatalf("keyType = %q", got.KeyType)
	}
	if got.Host != srv.host || got.Port != srv.port {
		t.Fatalf("host/port = %s:%d", got.Host, got.Port)
	}
	if got.FirstSeenAt == "" || got.LastVerifiedAt == "" {
		t.Fatalf("timestamps missing: %+v", got)
	}
	if len(*events) == 0 || (*events)[0].typ != "sshkey" || !strings.Contains((*events)[0].msg, "已记录主机密钥指纹") {
		t.Fatalf("expected sshkey audit on first record, got %+v", *events)
	}
	// Second connection with same key succeeds and keeps the record.
	c2, err := Dial(rec, DefaultOptions)
	if err != nil {
		t.Fatalf("second Dial should succeed: %v", err)
	}
	c2.Close()
	if again := store.snapshot()["host_a"]; again.Fingerprint != wantFP || again.Status != HostKeyStatusTrusted {
		t.Fatalf("record changed unexpectedly: %+v", again)
	}
}

func TestAcceptNewMismatchIsRejected(t *testing.T) {
	srv := newFakeSSHServer(t, newSigner(t))
	store, events := setupHooks(t, HostKeyPolicyAcceptNew)
	rec := hostRec("host_b", srv.host, srv.port)
	c, err := Dial(rec, DefaultOptions)
	if err != nil {
		t.Fatalf("first Dial: %v", err)
	}
	c.Close()
	stale := "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	cur := store.snapshot()["host_b"]
	cur.Fingerprint = stale
	_ = store.SaveHostKey("host_b", cur)

	_, err = Dial(rec, DefaultOptions)
	if err == nil {
		t.Fatal("Dial should fail when host key fingerprint changed")
	}
	var hke *HostKeyError
	if !asHostKeyError(err, &hke) {
		t.Fatalf("expected *HostKeyError, got %T: %v", err, err)
	}
	if hke.Reason != "mismatch" {
		t.Fatalf("reason = %q", hke.Reason)
	}
	actual := HostKeyFingerprint(srv.signer.PublicKey())
	if hke.Expected != stale || hke.Actual != actual {
		t.Fatalf("expected/actual = %q / %q, want %q / %q", hke.Expected, hke.Actual, stale, actual)
	}
	msg := DescribeError(err)
	if !strings.Contains(msg, "主机密钥指纹不匹配！可能存在中间人攻击") || !strings.Contains(msg, stale) || !strings.Contains(msg, actual) {
		t.Fatalf("DescribeError = %q", msg)
	}
	after := store.snapshot()["host_b"]
	if after.Status != HostKeyStatusMismatch || after.ActualFingerprint != actual {
		t.Fatalf("stored record after mismatch = %+v", after)
	}
	foundErrorAudit := false
	for _, ev := range *events {
		if ev.typ == "error" && strings.Contains(ev.msg, "主机密钥指纹不匹配") {
			foundErrorAudit = true
			if ev.meta["expected"] != stale || ev.meta["actual"] != actual {
				t.Fatalf("audit meta = %+v", ev.meta)
			}
		}
	}
	if !foundErrorAudit {
		t.Fatalf("expected error audit on mismatch, got %+v", *events)
	}
}

func TestTestConnectionReportsMismatchFields(t *testing.T) {
	srv := newFakeSSHServer(t, newSigner(t))
	store, _ := setupHooks(t, HostKeyPolicyAcceptNew)
	rec := hostRec("host_t", srv.host, srv.port)
	// Prime the record, then tamper.
	_ = store.SaveHostKey("host_t", models.HostKeyInfo{
		HostID: "host_t", Fingerprint: "SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB", KeyType: "ssh-ed25519",
		Host: srv.host, Port: srv.port, Status: HostKeyStatusTrusted,
	})
	res := TestConnection(rec, 3*time.Second)
	if res.OK {
		t.Fatal("TestConnection should fail on mismatch")
	}
	if !res.HostKeyMismatch || res.HostKeyReason != "mismatch" {
		t.Fatalf("result = %+v", res)
	}
	if res.HostKeyExpected != "SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" || res.HostKeyActual != HostKeyFingerprint(srv.signer.PublicKey()) {
		t.Fatalf("expected/actual = %q / %q", res.HostKeyExpected, res.HostKeyActual)
	}
	if !strings.Contains(res.Error, "主机密钥指纹不匹配") {
		t.Fatalf("error = %q", res.Error)
	}
}

func TestStrictPolicyRequiresTrust(t *testing.T) {
	srv := newFakeSSHServer(t, newSigner(t))
	store, events := setupHooks(t, HostKeyPolicyStrict)
	rec := hostRec("host_s", srv.host, srv.port)

	_, err := Dial(rec, DefaultOptions)
	if err == nil {
		t.Fatal("strict mode must reject unknown host key")
	}
	var hke *HostKeyError
	if !asHostKeyError(err, &hke) || hke.Reason != "untrusted" {
		t.Fatalf("expected untrusted HostKeyError, got %T %v", err, err)
	}
	if !strings.Contains(hke.Message, "尚未信任") {
		t.Fatalf("message = %q", hke.Message)
	}
	got := store.snapshot()["host_s"]
	if got.Status != HostKeyStatusPending {
		t.Fatalf("pending record status = %q", got.Status)
	}
	if got.Fingerprint != HostKeyFingerprint(srv.signer.PublicKey()) {
		t.Fatalf("pending record fingerprint = %q", got.Fingerprint)
	}
	// Simulate manual trust approval (what POST /hostkey/trust does).
	got.Status = HostKeyStatusTrusted
	_ = store.SaveHostKey("host_s", got)
	c, err := Dial(rec, DefaultOptions)
	if err != nil {
		t.Fatalf("strict Dial after trust: %v", err)
	}
	c.Close()

	// Mismatch under strict still rejected.
	got.Fingerprint = "SHA256:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC"
	_ = store.SaveHostKey("host_s", got)
	if _, err := Dial(rec, DefaultOptions); err == nil {
		t.Fatal("strict mode must reject changed host key")
	} else if hke := err.(*HostKeyError); hke.Reason != "mismatch" {
		t.Fatalf("reason = %q", hke.Reason)
	}
	_ = events
}

func TestOffPolicyNeverBlocksAndRecords(t *testing.T) {
	srv := newFakeSSHServer(t, newSigner(t))
	store, events := setupHooks(t, HostKeyPolicyOff)
	rec := hostRec("host_o", srv.host, srv.port)
	// First connection records trusted with off notice.
	c, err := Dial(rec, DefaultOptions)
	if err != nil {
		t.Fatalf("off policy first Dial: %v", err)
	}
	c.Close()
	fp := HostKeyFingerprint(srv.signer.PublicKey())
	if got := store.snapshot()["host_o"]; got.Fingerprint != fp || got.Status != HostKeyStatusTrusted {
		t.Fatalf("off record = %+v", got)
	}
	// Mismatch is recorded but does not block.
	cur := store.snapshot()["host_o"]
	cur.Fingerprint = "SHA256:DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD"
	cur.Status = HostKeyStatusTrusted
	_ = store.SaveHostKey("host_o", cur)
	c2, err := Dial(rec, DefaultOptions)
	if err != nil {
		t.Fatalf("off policy must not block on mismatch: %v", err)
	}
	c2.Close()
	after := store.snapshot()["host_o"]
	if after.Status != HostKeyStatusMismatch || after.ActualFingerprint != fp {
		t.Fatalf("off record after mismatch = %+v", after)
	}
	found := false
	for _, ev := range *events {
		if ev.meta["policy"] == "off" && ev.meta["blocked"] == false {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected off-policy mismatch audit, got %+v", *events)
	}
}

func TestOptionsPolicyOverride(t *testing.T) {
	srv := newFakeSSHServer(t, newSigner(t))
	_, _ = setupHooks(t, HostKeyPolicyAcceptNew)
	rec := hostRec("host_ov", srv.host, srv.port)
	opts := DefaultOptions
	opts.HostKeyPolicy = HostKeyPolicyStrict
	if _, err := Dial(rec, opts); err == nil {
		t.Fatal("Options.HostKeyPolicy=strict should override default accept-new")
	}
}

func TestBareConnectionKeyedByHostPort(t *testing.T) {
	srv := newFakeSSHServer(t, newSigner(t))
	store, _ := setupHooks(t, HostKeyPolicyAcceptNew)
	rec := hostRec("", srv.host, srv.port)
	c, err := Dial(rec, DefaultOptions)
	if err != nil {
		t.Fatalf("bare Dial: %v", err)
	}
	c.Close()
	key := HostKeyRecordKey("", srv.host, srv.port)
	if _, ok := store.snapshot()[key]; !ok {
		t.Fatalf("expected bare record under %q, got keys %v", key, store.snapshot())
	}
}

func TestLocationChangeTreatedAsNewHost(t *testing.T) {
	srv := newFakeSSHServer(t, newSigner(t))
	store, events := setupHooks(t, HostKeyPolicyAcceptNew)
	_ = store.SaveHostKey("host_loc", models.HostKeyInfo{
		HostID: "host_loc", Fingerprint: "SHA256:EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE",
		Host: "10.0.0.1", Port: 22, Status: HostKeyStatusTrusted,
	})
	rec := hostRec("host_loc", srv.host, srv.port)
	c, err := Dial(rec, DefaultOptions)
	if err != nil {
		t.Fatalf("Dial after host change should record new key, not reject: %v", err)
	}
	c.Close()
	got := store.snapshot()["host_loc"]
	if got.Fingerprint != HostKeyFingerprint(srv.signer.PublicKey()) || got.Host != srv.host || got.Port != srv.port {
		t.Fatalf("record not refreshed for new location: %+v", got)
	}
	found := false
	for _, ev := range *events {
		if ev.meta["event"] == "host_changed" {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected host_changed audit, got %+v", *events)
	}
}

func TestRecorderCallbackInvoked(t *testing.T) {
	srv := newFakeSSHServer(t, newSigner(t))
	_, _ = setupHooks(t, HostKeyPolicyAcceptNew)
	rec := hostRec("host_rec", srv.host, srv.port)
	var got []models.HostKeyInfo
	opts := DefaultOptions
	opts.HostKeyRecorder = func(info models.HostKeyInfo) { got = append(got, info) }
	c, err := Dial(rec, opts)
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	c.Close()
	if len(got) == 0 || got[0].Status != HostKeyStatusTrusted || got[0].Fingerprint == "" {
		t.Fatalf("recorder = %+v", got)
	}
}

func TestHostKeyMismatchMessage(t *testing.T) {
	msg := HostKeyMismatchMessage("SHA256:aaa", "SHA256:bbb")
	for _, want := range []string{"主机密钥指纹不匹配！可能存在中间人攻击", "期望 SHA256:aaa", "实际 SHA256:bbb"} {
		if !strings.Contains(msg, want) {
			t.Errorf("message missing %q: %s", want, msg)
		}
	}
}

func asHostKeyError(err error, target **HostKeyError) bool {
	for err != nil {
		if e, ok := err.(*HostKeyError); ok {
			*target = e
			return true
		}
		type unwrapper interface{ Unwrap() error }
		u, ok := err.(unwrapper)
		if !ok {
			return false
		}
		err = u.Unwrap()
	}
	return false
}
