package api

import (
	"errors"
	"fmt"
	"io"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/nebula-console/nebula/internal/sshpkg"
	"github.com/nebula-console/nebula/internal/store"
)

/* ---------------- wire types ---------------- */

// ForwardStatus is the runtime state of a forward rule.
type ForwardStatus struct {
	ID              string `json:"id"`
	Running         bool   `json:"running"`
	Status          string `json:"status"`
	Error           string `json:"error,omitempty"`
	LastError       string `json:"lastError,omitempty"`
	StartedAt       string `json:"startedAt,omitempty"`
	ConnectionCount int64  `json:"connectionCount"`
	BytesIn         int64  `json:"bytesIn"`
	BytesOut        int64  `json:"bytesOut"`
	SSHConnected    bool   `json:"sshConnected"`
}

// ForwardRuleWithStatus is a rule merged with its runtime status (flat fields, matching the UI contract).
type ForwardRuleWithStatus struct {
	store.ForwardRule
	Running         bool   `json:"running"`
	Status          string `json:"status"`
	Error           string `json:"error,omitempty"`
	LastError       string `json:"lastError,omitempty"`
	StartedAt       string `json:"startedAt,omitempty"`
	ConnectionCount int64  `json:"connectionCount"`
	BytesIn         int64  `json:"bytesIn"`
	BytesOut        int64  `json:"bytesOut"`
	SSHConnected    bool   `json:"sshConnected"`
}

func defaultForwardStatus(id string) ForwardStatus {
	return ForwardStatus{ID: id, Running: false, Status: "stopped", ConnectionCount: 0, BytesIn: 0, BytesOut: 0, SSHConnected: false}
}

func mergeRuleStatus(rule store.ForwardRule, st ForwardStatus) ForwardRuleWithStatus {
	return ForwardRuleWithStatus{
		ForwardRule:     rule,
		Running:         st.Running,
		Status:          st.Status,
		Error:           st.Error,
		LastError:       st.LastError,
		StartedAt:       st.StartedAt,
		ConnectionCount: st.ConnectionCount,
		BytesIn:         st.BytesIn,
		BytesOut:        st.BytesOut,
		SSHConnected:    st.SSHConnected,
	}
}

/* ---------------- manager ---------------- */

const (
	forwardSSHReadyTimeout = 15 * time.Second
	forwardListenTimeout   = 8 * time.Second
	forwardDialTimeout     = 12 * time.Second
)

var errSSHListenTimeout = errors.New("ssh listen timeout")

type fwdEntry struct {
	id   string
	rule store.ForwardRule

	// guarded by forwardManager.mu
	status       string
	errMsg       string
	lastError    string
	startedAt    string
	sshConnected bool
	lifecycle    uint64
	stopping     bool
	startDone    chan struct{}
	sshConn      *sshpkg.Conn
	listener     net.Listener
	conns        map[net.Conn]struct{}

	// atomics (lock-free updates from pipe goroutines)
	connectionCount atomic.Int64
	bytesIn         atomic.Int64
	bytesOut        atomic.Int64
}

type forwardManager struct {
	s       *Server
	mu      sync.Mutex
	entries map[string]*fwdEntry
	stopped bool

	autoStartMu      sync.Mutex
	autoStartStarted bool
	autoStartDone    chan struct{}
}

// newForwardManager creates the runtime manager and kicks off autoStart in the background.
func newForwardManager(s *Server) *forwardManager {
	m := &forwardManager{s: s, entries: make(map[string]*fwdEntry)}
	go m.ensureAutoStart()
	return m
}

func (m *forwardManager) ensureEntryLocked(id string, rule store.ForwardRule) *fwdEntry {
	e := m.entries[id]
	if e == nil {
		e = &fwdEntry{id: id, rule: rule, status: "stopped", conns: make(map[net.Conn]struct{})}
		m.entries[id] = e
	}
	return e
}

func (m *forwardManager) statusLocked(e *fwdEntry) ForwardStatus {
	st := e.status
	if st == "" {
		st = "stopped"
	}
	return ForwardStatus{
		ID:              e.id,
		Running:         st == "running",
		Status:          st,
		Error:           e.errMsg,
		LastError:       e.lastError,
		StartedAt:       e.startedAt,
		ConnectionCount: e.connectionCount.Load(),
		BytesIn:         e.bytesIn.Load(),
		BytesOut:        e.bytesOut.Load(),
		SSHConnected:    e.sshConnected,
	}
}

// statusOf returns a copy of the runtime status for a rule id.
func (m *forwardManager) statusOf(id string) ForwardStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	if e := m.entries[id]; e != nil {
		return m.statusLocked(e)
	}
	return defaultForwardStatus(id)
}

// withStatus merges a persisted rule with its runtime status.
func (m *forwardManager) withStatus(rule store.ForwardRule) ForwardRuleWithStatus {
	return mergeRuleStatus(rule, m.statusOf(rule.ID))
}

// listStatuses returns copies of all runtime entries.
func (m *forwardManager) listStatuses() []ForwardStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]ForwardStatus, 0, len(m.entries))
	for _, e := range m.entries {
		out = append(out, m.statusLocked(e))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

type fwdResources struct {
	listener net.Listener
	conns    []net.Conn
	sshConn  *sshpkg.Conn
}

func (m *forwardManager) detachResourcesLocked(e *fwdEntry) fwdResources {
	res := fwdResources{listener: e.listener, sshConn: e.sshConn}
	e.listener = nil
	e.sshConn = nil
	e.sshConnected = false
	if len(e.conns) > 0 {
		res.conns = make([]net.Conn, 0, len(e.conns))
		for c := range e.conns {
			res.conns = append(res.conns, c)
		}
		e.conns = make(map[net.Conn]struct{})
	}
	return res
}

func closeListenerSafe(ln net.Listener) {
	done := make(chan struct{})
	go func() {
		_ = ln.Close()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
	}
}

func closeForwardResources(res fwdResources) {
	if res.listener != nil {
		closeListenerSafe(res.listener)
	}
	for _, c := range res.conns {
		_ = c.Close()
	}
	if res.sshConn != nil {
		_ = res.sshConn.Close()
	}
}

func (m *forwardManager) finishStartLocked(e *fwdEntry, done chan struct{}) {
	if done == nil || e.startDone != done {
		return
	}
	e.startDone = nil
	close(done)
}

/* ---------------- lifecycle ---------------- */

// startForward starts a rule; returns the resulting status and a friendly Chinese error on failure.
func (m *forwardManager) startForward(id string) (ForwardStatus, error) {
	rulePtr, err := m.s.DB.GetForwardRule(id)
	if err != nil {
		return defaultForwardStatus(id), errors.New("读取转发规则失败")
	}
	if rulePtr == nil {
		return defaultForwardStatus(id), errors.New("转发规则不存在")
	}
	rule := *rulePtr

	m.mu.Lock()
	if m.stopped {
		m.mu.Unlock()
		return defaultForwardStatus(id), errors.New("服务正在关闭，无法启动转发")
	}
	e := m.ensureEntryLocked(id, rule)
	e.rule = rule

	if !rule.Enabled {
		msg := "规则已禁用，请先启用后再启动"
		res := m.detachResourcesLocked(e)
		e.lifecycle++
		e.status = "error"
		e.errMsg = msg
		e.lastError = msg
		e.startedAt = ""
		e.stopping = false
		m.finishStartLocked(e, e.startDone)
		st := m.statusLocked(e)
		m.mu.Unlock()
		closeForwardResources(res)
		return st, errors.New(msg)
	}

	if e.status == "running" && e.sshConn != nil {
		st := m.statusLocked(e)
		m.mu.Unlock()
		return st, nil
	}
	if e.status == "starting" && e.startDone != nil {
		done := e.startDone
		m.mu.Unlock()
		<-done
		st := m.statusOf(id)
		if st.Status == "error" && st.Error != "" {
			return st, errors.New(st.Error)
		}
		return st, nil
	}

	// Port conflict detection among active rules (local/dynamic: local listen; remote: same host + port).
	var conflictMsg string
	for _, other := range m.entries {
		if other.id == id {
			continue
		}
		if other.status != "running" && other.status != "starting" {
			continue
		}
		if rule.Type == "remote" || other.rule.Type == "remote" {
			if rule.Type == "remote" && other.rule.Type == "remote" &&
				other.rule.HostID == rule.HostID && other.rule.ListenPort == rule.ListenPort &&
				hostsOverlap(other.rule.ListenHost, rule.ListenHost) {
				conflictMsg = fmt.Sprintf("远程转发端口 %s:%d 已被规则「%s」占用", rule.ListenHost, rule.ListenPort, other.rule.Name)
				break
			}
			continue
		}
		if other.rule.ListenPort == rule.ListenPort && hostsOverlap(other.rule.ListenHost, rule.ListenHost) {
			conflictMsg = fmt.Sprintf("监听端口 %s:%d 已被规则「%s」占用，请更换端口或先停止该规则", rule.ListenHost, rule.ListenPort, other.rule.Name)
			break
		}
	}
	if conflictMsg != "" {
		res := m.detachResourcesLocked(e)
		e.lifecycle++
		e.status = "error"
		e.errMsg = conflictMsg
		e.lastError = conflictMsg
		e.startedAt = ""
		e.stopping = false
		m.finishStartLocked(e, e.startDone)
		st := m.statusLocked(e)
		m.mu.Unlock()
		closeForwardResources(res)
		return st, errors.New(conflictMsg)
	}

	e.lifecycle++
	lc := e.lifecycle
	e.status = "starting"
	e.errMsg = ""
	e.lastError = ""
	e.startedAt = ""
	e.sshConnected = false
	e.stopping = false
	e.connectionCount.Store(0)
	e.bytesIn.Store(0)
	e.bytesOut.Store(0)
	done := make(chan struct{})
	e.startDone = done
	m.mu.Unlock()

	// 1) Persistent SSH connection
	conn, _, derr := m.s.dialHost(rule.HostID, forwardSSHReadyTimeout)
	if derr != nil {
		return m.failStart(e, lc, done, describeForwardDialError(derr))
	}

	m.mu.Lock()
	if m.stopped || e.lifecycle != lc || e.stopping {
		st := m.statusLocked(e)
		m.finishStartLocked(e, done)
		m.mu.Unlock()
		_ = conn.Close()
		return st, nil
	}
	e.sshConn = conn
	e.sshConnected = true
	m.mu.Unlock()

	// Detect unexpected SSH disconnect.
	go func() {
		_ = conn.Client.Wait()
		m.onSSHClosed(e, lc, conn)
	}()

	// 2) Establish forwarding
	var listener net.Listener
	addr := net.JoinHostPort(rule.ListenHost, strconv.Itoa(rule.ListenPort))
	switch rule.Type {
	case "local", "dynamic":
		ln, lerr := net.Listen("tcp", addr)
		if lerr != nil {
			return m.failStart(e, lc, done, friendlyListenError(lerr, rule.ListenHost, rule.ListenPort))
		}
		listener = ln
	case "remote":
		ln, lerr := sshListenWithTimeout(conn.Client, addr, forwardListenTimeout)
		if lerr != nil {
			return m.failStart(e, lc, done, friendlyRemoteForwardError(lerr, rule.ListenHost, rule.ListenPort))
		}
		listener = ln
	default:
		return m.failStart(e, lc, done, "不支持的转发类型")
	}

	m.mu.Lock()
	if m.stopped || e.lifecycle != lc || e.stopping || e.sshConn != conn || e.status != "starting" {
		st := m.statusLocked(e)
		m.finishStartLocked(e, done)
		m.mu.Unlock()
		closeListenerSafe(listener)
		if st.Status == "error" && st.Error != "" {
			return st, errors.New(st.Error)
		}
		return st, nil
	}
	e.listener = listener
	m.mu.Unlock()

	go m.acceptLoop(e, lc, rule, listener, conn.Client)

	// 3) Finalize
	m.mu.Lock()
	stale := m.stopped || e.lifecycle != lc || e.stopping || e.sshConn != conn || e.status != "starting"
	if !stale {
		e.status = "running"
		e.startedAt = store.NowISO()
	}
	st := m.statusLocked(e)
	m.finishStartLocked(e, done)
	m.mu.Unlock()
	if stale && st.Status == "error" && st.Error != "" {
		return st, errors.New(st.Error)
	}
	return st, nil
}

func (m *forwardManager) failStart(e *fwdEntry, lc uint64, done chan struct{}, msg string) (ForwardStatus, error) {
	m.mu.Lock()
	if e.lifecycle != lc {
		st := m.statusLocked(e)
		m.finishStartLocked(e, done)
		m.mu.Unlock()
		if st.Status == "error" && st.Error != "" {
			return st, errors.New(st.Error)
		}
		return st, errors.New(msg)
	}
	// Preserve an SSH-drop error recorded while we were setting up.
	if e.status == "error" && e.errMsg != "" && e.sshConn == nil {
		msg = e.errMsg
	}
	res := m.detachResourcesLocked(e)
	e.status = "error"
	e.errMsg = msg
	e.lastError = msg
	e.startedAt = ""
	e.stopping = false
	st := m.statusLocked(e)
	m.finishStartLocked(e, done)
	m.mu.Unlock()
	closeForwardResources(res)
	return st, errors.New(msg)
}

// stopForward stops a rule, releasing listeners/connections/SSH and resetting counters.
func (m *forwardManager) stopForward(id string) ForwardStatus {
	m.mu.Lock()
	e := m.entries[id]
	if e == nil {
		m.mu.Unlock()
		return defaultForwardStatus(id)
	}
	e.lifecycle++
	e.stopping = true
	res := m.detachResourcesLocked(e)
	e.status = "stopped"
	e.errMsg = ""
	e.startedAt = ""
	e.stopping = false
	e.connectionCount.Store(0)
	e.bytesIn.Store(0)
	e.bytesOut.Store(0)
	m.finishStartLocked(e, e.startDone)
	st := m.statusLocked(e)
	m.mu.Unlock()
	closeForwardResources(res)
	return st
}

// restartForward stops then starts a rule.
func (m *forwardManager) restartForward(id string) (ForwardStatus, error) {
	rulePtr, err := m.s.DB.GetForwardRule(id)
	if err != nil {
		return defaultForwardStatus(id), errors.New("读取转发规则失败")
	}
	if rulePtr == nil {
		return defaultForwardStatus(id), errors.New("转发规则不存在")
	}
	m.stopForward(id)
	return m.startForward(id)
}

// reloadForward applies an edited rule: stops it, updates entry rule, restarts when it was active.
func (m *forwardManager) reloadForward(id string, rule store.ForwardRule) ForwardStatus {
	m.mu.Lock()
	e := m.entries[id]
	wasActive := e != nil && (e.status == "running" || e.status == "starting" || e.sshConnected || e.sshConn != nil)
	m.mu.Unlock()
	m.stopForward(id)
	m.mu.Lock()
	if e2 := m.entries[id]; e2 != nil {
		e2.rule = rule
	}
	m.mu.Unlock()
	if wasActive && rule.Enabled {
		_, _ = m.startForward(id)
	}
	return m.statusOf(id)
}

// forgetForwardRuntime stops a rule and removes its runtime entry.
func (m *forwardManager) forgetForwardRuntime(id string) {
	m.stopForward(id)
	m.mu.Lock()
	delete(m.entries, id)
	m.mu.Unlock()
}

// stopAllForHost stops all runtime rules bound to the given host.
func (m *forwardManager) stopAllForHost(hostID string) {
	m.mu.Lock()
	ids := make([]string, 0)
	for id, e := range m.entries {
		if e.rule.HostID == hostID {
			ids = append(ids, id)
		}
	}
	m.mu.Unlock()
	for _, id := range ids {
		m.stopForward(id)
	}
}

// stopAll stops every rule and releases resources (Shutdown).
func (m *forwardManager) stopAll() {
	m.mu.Lock()
	m.stopped = true
	ids := make([]string, 0, len(m.entries))
	for id := range m.entries {
		ids = append(ids, id)
	}
	m.mu.Unlock()
	for _, id := range ids {
		m.stopForward(id)
	}
	m.mu.Lock()
	for id := range m.entries {
		delete(m.entries, id)
	}
	m.mu.Unlock()
}

// ensureAutoStart lazily starts all enabled+autoStart rules once (idempotent, concurrency-safe).
func (m *forwardManager) ensureAutoStart() {
	m.autoStartMu.Lock()
	if !m.autoStartStarted {
		m.autoStartStarted = true
		done := make(chan struct{})
		m.autoStartDone = done
		go func() {
			defer close(done)
			m.runAutoStart()
		}()
	}
	done := m.autoStartDone
	m.autoStartMu.Unlock()
	if done != nil {
		<-done
	}
}

func (m *forwardManager) runAutoStart() {
	rules, err := m.s.DB.ListForwardRules()
	if err != nil {
		return
	}
	// oldest first, matching the previous JSON-file order
	for i := len(rules) - 1; i >= 0; i-- {
		r := rules[i]
		if !r.Enabled || !r.AutoStart {
			continue
		}
		m.mu.Lock()
		stopped := m.stopped
		m.mu.Unlock()
		if stopped {
			return
		}
		_, _ = m.startForward(r.ID) // failures are recorded in runtime status
	}
}

/* ---------------- connection handling ---------------- */

func (m *forwardManager) onSSHClosed(e *fwdEntry, lc uint64, conn *sshpkg.Conn) {
	m.mu.Lock()
	if e.lifecycle != lc || e.stopping || m.stopped || e.sshConn != conn {
		m.mu.Unlock()
		return
	}
	res := m.detachResourcesLocked(e)
	msg := "SSH 连接已断开，转发已停止"
	e.status = "error"
	e.errMsg = msg
	e.lastError = msg
	e.startedAt = ""
	e.stopping = false
	m.finishStartLocked(e, e.startDone)
	m.mu.Unlock()
	_ = conn.Close()
	if res.listener != nil {
		closeListenerSafe(res.listener)
	}
	for _, c := range res.conns {
		_ = c.Close()
	}
}

func (m *forwardManager) trackConn(e *fwdEntry, lc uint64, c net.Conn) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.stopped || e.lifecycle != lc || e.stopping || (e.status != "starting" && e.status != "running") {
		return false
	}
	e.conns[c] = struct{}{}
	return true
}

func (m *forwardManager) dropConn(e *fwdEntry, c net.Conn) {
	m.mu.Lock()
	delete(e.conns, c)
	m.mu.Unlock()
	_ = c.Close()
}

func closeWriteSide(c net.Conn) {
	if cw, ok := c.(interface{ CloseWrite() error }); ok {
		_ = cw.CloseWrite()
		return
	}
	_ = c.Close()
}

// pipePair copies data bidirectionally with byte accounting.
// inbound: user-facing side (client), outbound: far side (ssh channel / target).
// bytesIn counts inbound→outbound, bytesOut counts outbound→inbound.
func (m *forwardManager) pipePair(e *fwdEntry, inbound, outbound net.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		n, _ := io.Copy(outbound, inbound)
		e.bytesIn.Add(n)
		closeWriteSide(outbound)
	}()
	go func() {
		defer wg.Done()
		n, _ := io.Copy(inbound, outbound)
		e.bytesOut.Add(n)
		closeWriteSide(inbound)
	}()
	wg.Wait()
	_ = inbound.Close()
	_ = outbound.Close()
	m.mu.Lock()
	delete(e.conns, inbound)
	delete(e.conns, outbound)
	m.mu.Unlock()
}

func (m *forwardManager) acceptLoop(e *fwdEntry, lc uint64, rule store.ForwardRule, ln net.Listener, sshClient *ssh.Client) {
	for {
		c, err := ln.Accept()
		if err != nil {
			m.onAcceptError(e, lc, ln, err)
			return
		}
		if !m.trackConn(e, lc, c) {
			_ = c.Close()
			continue
		}
		switch rule.Type {
		case "local":
			go m.handleLocalConn(e, lc, rule, sshClient, c)
		case "dynamic":
			go m.handleSocksConn(e, lc, c, sshClient)
		case "remote":
			go m.handleRemoteConn(e, lc, rule, c)
		default:
			m.dropConn(e, c)
		}
	}
}

func (m *forwardManager) onAcceptError(e *fwdEntry, lc uint64, ln net.Listener, err error) {
	m.mu.Lock()
	if e.lifecycle != lc || e.stopping || m.stopped || e.listener != ln {
		m.mu.Unlock()
		return
	}
	msg := "转发监听已中断：" + err.Error()
	if errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) {
		msg = "SSH 连接已断开，转发已停止"
	}
	res := m.detachResourcesLocked(e)
	e.status = "error"
	e.errMsg = msg
	e.lastError = msg
	e.startedAt = ""
	e.stopping = false
	m.finishStartLocked(e, e.startDone)
	m.mu.Unlock()
	closeForwardResources(res)
}

func targetAddr(rule store.ForwardRule) string {
	host := rule.TargetHost
	if host == "" {
		host = "127.0.0.1"
	}
	return net.JoinHostPort(host, strconv.Itoa(rule.TargetPort))
}

func (m *forwardManager) handleLocalConn(e *fwdEntry, lc uint64, rule store.ForwardRule, sshClient *ssh.Client, clientConn net.Conn) {
	dest := targetAddr(rule)
	type dialRes struct {
		c   net.Conn
		err error
	}
	ch := make(chan dialRes, 1)
	go func() {
		c, err := sshClient.Dial("tcp", dest)
		ch <- dialRes{c, err}
	}()
	var remote net.Conn
	select {
	case r := <-ch:
		if r.err != nil || r.c == nil {
			m.dropConn(e, clientConn)
			return
		}
		remote = r.c
	case <-time.After(forwardSSHReadyTimeout):
		go func() {
			r := <-ch
			if r.c != nil {
				_ = r.c.Close()
			}
		}()
		m.dropConn(e, clientConn)
		return
	}
	if !m.trackConn(e, lc, remote) {
		_ = remote.Close()
		m.dropConn(e, clientConn)
		return
	}
	e.connectionCount.Add(1)
	m.pipePair(e, clientConn, remote)
}

func (m *forwardManager) handleRemoteConn(e *fwdEntry, lc uint64, rule store.ForwardRule, inbound net.Conn) {
	dest := targetAddr(rule)
	upstream, err := net.DialTimeout("tcp", dest, 10*time.Second)
	if err != nil {
		m.dropConn(e, inbound)
		return
	}
	if !m.trackConn(e, lc, upstream) {
		_ = upstream.Close()
		m.dropConn(e, inbound)
		return
	}
	e.connectionCount.Add(1)
	m.pipePair(e, inbound, upstream)
}

/* ---------------- errors / helpers ---------------- */

func hostsOverlap(a, b string) bool {
	norm := func(v string) string {
		s := strings.TrimSpace(strings.ToLower(v))
		if s == "" {
			s = "127.0.0.1"
		}
		s = strings.TrimPrefix(s, "[")
		s = strings.TrimSuffix(s, "]")
		if s == "0.0.0.0" || s == "::" || s == "localhost" {
			return "*"
		}
		return s
	}
	x, y := norm(a), norm(b)
	return x == y || x == "*" || y == "*"
}

func friendlyListenError(err error, host string, port int) string {
	switch {
	case errors.Is(err, syscall.EADDRINUSE):
		return fmt.Sprintf("监听地址 %s:%d 已被占用，请更换端口或先停止占用该端口的程序", host, port)
	case errors.Is(err, syscall.EACCES):
		return fmt.Sprintf("无权限监听 %s:%d（1024 以下端口通常需要管理员权限）", host, port)
	case errors.Is(err, syscall.EADDRNOTAVAIL):
		return fmt.Sprintf("无法绑定监听地址 %s（本机不存在该地址）", host)
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return fmt.Sprintf("无法解析监听地址 %s", host)
	}
	lower := strings.ToLower(err.Error())
	if strings.Contains(lower, "address already in use") {
		return fmt.Sprintf("监听地址 %s:%d 已被占用，请更换端口或先停止占用该端口的程序", host, port)
	}
	if strings.Contains(lower, "permission denied") {
		return fmt.Sprintf("无权限监听 %s:%d（1024 以下端口通常需要管理员权限）", host, port)
	}
	return fmt.Sprintf("监听 %s:%d 失败：%s", host, port, err.Error())
}

func describeForwardDialError(err error) string {
	if err == nil {
		return ""
	}
	msg := sshpkg.DescribeError(err)
	if strings.Contains(msg, "主机不存在") {
		return "所选 SSH 主机不存在，请重新选择"
	}
	return msg
}

func friendlyRemoteForwardError(err error, host string, port int) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, errSSHListenTimeout) {
		return fmt.Sprintf("远程端口转发请求超时（%s:%d）", host, port)
	}
	lower := strings.ToLower(err.Error())
	switch {
	case strings.Contains(lower, "denied by peer"), strings.Contains(lower, "administratively prohibited"),
		strings.Contains(lower, "forwarding refused"), strings.Contains(lower, "not permitted"),
		strings.Contains(lower, "open failed"), strings.Contains(lower, "prohibited"),
		strings.Contains(lower, "port forwarding failed"):
		return fmt.Sprintf("远程主机拒绝监听 %s:%d（可能端口被占用，或 sshd 未开启 AllowTcpForwarding / GatewayPorts）", host, port)
	case strings.Contains(lower, "closed"), strings.Contains(lower, "eof"), strings.Contains(lower, "broken pipe"):
		return "SSH 连接已断开，转发已停止"
	}
	return fmt.Sprintf("远程端口转发失败：%s", sshpkg.DescribeError(err))
}

func sshListenWithTimeout(client *ssh.Client, addr string, timeout time.Duration) (net.Listener, error) {
	type result struct {
		ln  net.Listener
		err error
	}
	ch := make(chan result, 1)
	go func() {
		ln, err := client.Listen("tcp", addr)
		ch <- result{ln, err}
	}()
	select {
	case r := <-ch:
		return r.ln, r.err
	case <-time.After(timeout):
		go func() {
			r := <-ch
			if r.ln != nil {
				_ = r.ln.Close()
			}
		}()
		return nil, errSSHListenTimeout
	}
}
