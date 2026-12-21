package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"

	"github.com/nebula-console/nebula/internal/config"
	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/sshpkg"
	"github.com/nebula-console/nebula/internal/store"
)

const (
	termMaxInputFrame   = 1024 * 1024
	termPersistInterval = 2 * time.Second
	termPersistBytes    = 64 * 1024
	termWriteWait       = 10 * time.Second
	termDialTimeout     = 15 * time.Second
	termHeartbeatMsg    = "心跳超时：与远端主机的连接已失去响应"
	termTickMs          = 100
)

var hostIDRe = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)

var termUpgrader = websocket.Upgrader{
	ReadBufferSize:  4096,
	WriteBufferSize: 4096,
	CheckOrigin:     pluginWSOriginAllowed,
}

// pluginWSOriginAllowed validates the Origin header for WebSocket upgrades.
// Non-browser clients (CLI, tests, native apps) typically omit Origin and are
// allowed. When an Origin is present it must match the request host (honoring
// X-Forwarded-Host for reverse proxies), preventing cross-site WebSocket
// hijacking of cookie-authenticated sessions.
func pluginWSOriginAllowed(r *http.Request) bool {
	present, same := sameOrigin(r)
	if !present {
		return true
	}
	return same
}

func termClampInt(v, min, max, def int) int {
	if v < min || v > max {
		return def
	}
	return v
}

func cfgOr(v, def int) int {
	if v > 0 {
		return v
	}
	return def
}

// activeTerm describes one live WebSocket <-> SSH PTY session.
type activeTerm struct {
	hub *terminalHub

	id        string
	hostID    string
	hostName  string
	host      string
	port      int
	username  string
	title     string
	startedAt string
	clientIP  string

	mu          sync.Mutex
	status      string
	connectedAt string
	bytesIn     int64
	bytesOut    int64
	recorded    strings.Builder
	recordedLen int // runes recorded so far
	truncated   bool
	exitCode    *int
	exitSignal  string

	// runtime handles (set once / under mu)
	ws        *websocket.Conn
	wsMu      sync.Mutex
	wsClosed  bool
	stdinMu   sync.Mutex
	sshConn   *sshpkg.Conn
	shell     *sshpkg.PtyShell
	sshClient *ssh.Client

	// shutdown coordination
	closeOnce sync.Once
	dropOnce  sync.Once
	pumpOnce  sync.Once
	closedCh  chan struct{}
	pumpDone  chan struct{} // closed when the SSH output pump has drained

	recording bool
	recLimit  int

	// heartbeat / timing configuration (milliseconds)
	sshKeepAliveMs   int
	sshKeepAliveMax  int
	shellHeartbeatMs int
	wsPingMs         int
	wsPongTimeoutMs  int
	idleTimeoutMs    int

	lastUserInputAt atomic.Int64 // unix milli
	lastActivityAt  atomic.Int64 // unix milli (ws message / pong / ssh output)
	heartbeatCount  atomic.Int64
	pendingBytes    atomic.Int64 // unix bytes since last persist
}

func (t *activeTerm) view() terminalActiveView {
	t.mu.Lock()
	defer t.mu.Unlock()
	return terminalActiveView{
		ID: t.id, HostID: t.hostID, HostName: t.hostName, Host: t.host, Port: t.port,
		Username: t.username, Title: t.title, StartedAt: t.startedAt, Status: t.status,
		BytesIn: t.bytesIn, BytesOut: t.bytesOut, ClientIP: t.clientIP, ConnectedAt: t.connectedAt,
	}
}

/* ---------------- outgoing JSON frames ---------------- */

func (t *activeTerm) sendJSON(v any) bool {
	b, err := json.Marshal(v)
	if err != nil {
		return false
	}
	t.wsMu.Lock()
	defer t.wsMu.Unlock()
	if t.wsClosed || t.ws == nil {
		return false
	}
	_ = t.ws.SetWriteDeadline(time.Now().Add(termWriteWait))
	if err := t.ws.WriteMessage(websocket.TextMessage, b); err != nil {
		return false
	}
	return true
}

func (t *activeTerm) sendStatus(status, message string) {
	m := map[string]any{"type": "status", "status": status}
	if message != "" {
		m["message"] = message
	}
	t.sendJSON(m)
}

func (t *activeTerm) sendError(message string) {
	t.sendJSON(map[string]any{"type": "error", "message": message})
}

func (t *activeTerm) sendExit(reason string, code *int, signal string) {
	m := map[string]any{"type": "exit", "reason": reason}
	if code != nil {
		m["code"] = *code
	}
	if signal != "" {
		m["signal"] = signal
	}
	t.sendJSON(m)
}

// closeWS sends a close frame and closes the underlying socket. Safe to call
// multiple times and from any goroutine.
func (t *activeTerm) closeWS(code int, reason string) {
	t.wsMu.Lock()
	if t.wsClosed || t.ws == nil {
		t.wsMu.Unlock()
		return
	}
	t.wsClosed = true
	_ = t.ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
	_ = t.ws.Close()
	t.wsMu.Unlock()
}

func (t *activeTerm) writeStdin(data []byte) error {
	t.mu.Lock()
	sh := t.shell
	t.mu.Unlock()
	if sh == nil || sh.Stdin == nil {
		return io.ErrClosedPipe
	}
	t.stdinMu.Lock()
	defer t.stdinMu.Unlock()
	_, err := sh.Stdin.Write(data)
	return err
}

/* ---------------- lifecycle ---------------- */

// requestShutdown can be called from any goroutine (hub / admin API / ticker).
func (t *activeTerm) requestShutdown(reason string) {
	t.shutdown(reason, true, false)
}

// shutdown finalizes the session exactly once: persists the final record, saves
// the recording, emits the disconnect audit, closes the remote shell and SSH
// connection and, if notify is set, sends an exit frame and closes the WS.
// finalErr selects status "error" instead of "closed".
func (t *activeTerm) shutdown(reason string, notify bool, finalErr bool) {
	t.closeOnce.Do(func() {
		t.mu.Lock()
		if reason == "" {
			reason = "会话结束"
		}
		if finalErr {
			t.status = "error"
		} else if t.status == "error" {
			// keep error status
		} else {
			t.status = "closed"
		}
		finalStatus := t.status
		endedAt := store.NowISO()
		recording := t.recording
		var exitCode *int
		exitSignal := ""
		sh := t.shell
		conn := t.sshConn
		t.mu.Unlock()

		close(t.closedCh)
		t.hub.remove(t.id)

		// Tear down remote shell then SSH transport. Do this before writing the
		// final frames so the transport watcher sees closedCh first and doesn't
		// race to send a spurious "connection lost" error, and so the pump can
		// flush any already-buffered output before the socket closes.
		if sh != nil {
			if sh.Session != nil {
				_ = sh.Session.Close()
			}
			_ = sh.Stdin.Close()
		}
		if conn != nil {
			_ = conn.Close()
		}
		// Give the output pump a moment to drain already-received bytes so the
		// last data frames are delivered before "exit" and included in the log.
		// Skip when the shell never started or when shutdown is called from the
		// pump itself (it marks pumpDone before invoking shutdown).
		if sh != nil {
			select {
			case <-t.pumpDone:
			case <-time.After(2 * time.Second):
			}
		}

		t.mu.Lock()
		bytesIn, bytesOut := t.bytesIn, t.bytesOut
		rec := t.recorded.String()
		trunc := t.truncated
		exitCode = t.exitCode
		exitSignal = t.exitSignal
		t.mu.Unlock()

		if notify {
			t.sendExit(reason, exitCode, exitSignal)
			if finalErr {
				t.closeWS(websocket.CloseInternalServerErr, "error")
			} else {
				t.closeWS(websocket.CloseNormalClosure, "closed")
			}
		} else if finalErr {
			t.closeWS(websocket.CloseInternalServerErr, "error")
		} else {
			t.closeWS(websocket.CloseGoingAway, "closed")
		}

		// Persist final session summary and recording after the last data
		// frames have been flushed by the pump (outWG.Wait in pumpShell).
		_ = t.hub.s.DB.UpsertSession(models.SessionSummary{
			ID: t.id, HostID: t.hostID, HostName: t.hostName, Host: t.host, Port: t.port,
			Username: t.username, Title: t.title, StartedAt: t.startedAt, EndedAt: endedAt,
			Status: finalStatus, BytesIn: bytesIn, BytesOut: bytesOut, CloseReason: reason, ClientIP: t.clientIP,
		})
		if recording {
			if len(rec) > 0 {
				t.hub.s.DB.SaveSessionOutput(t.id, rec, trunc)
				_ = t.hub.s.DB.UpsertSession(models.SessionSummary{ID: t.id, HasLog: true, LogTruncated: trunc})
			} else {
				t.hub.s.DB.DeleteSessionOutput(t.id)
			}
		}

		durationSec := int64(time.Since(t.startedTime()).Seconds())
		if durationSec < 0 {
			durationSec = 0
		}
		t.hub.s.audit("disconnect",
			fmt.Sprintf("终端会话已断开：%s（%s@%s:%d）— %s", t.hostName, t.username, t.host, t.port, reason),
			t.hostID, t.hostName,
			map[string]any{"sessionId": t.id, "durationSec": durationSec, "bytesIn": bytesIn, "bytesOut": bytesOut, "reason": reason})
	})
}

func (t *activeTerm) startedTime() time.Time {
	if ts, err := time.Parse("2006-01-02T15:04:05.000Z", t.startedAt); err == nil {
		return ts
	}
	return time.Now()
}

// persist writes the current summary to the store.
func (t *activeTerm) persist() {
	t.pendingBytes.Store(0)
	t.mu.Lock()
	v := terminalActiveView{
		ID: t.id, HostID: t.hostID, HostName: t.hostName, Host: t.host, Port: t.port,
		Username: t.username, Title: t.title, StartedAt: t.startedAt, Status: t.status,
		BytesIn: t.bytesIn, BytesOut: t.bytesOut, ClientIP: t.clientIP, ConnectedAt: t.connectedAt,
	}
	t.mu.Unlock()
	_ = t.hub.s.DB.UpsertSession(models.SessionSummary{
		ID: v.ID, HostID: v.HostID, HostName: v.HostName, Host: v.Host, Port: v.Port,
		Username: v.Username, Title: v.Title, StartedAt: v.StartedAt, Status: v.Status,
		BytesIn: v.BytesIn, BytesOut: v.BytesOut, ClientIP: v.ClientIP,
	})
}

// saveRecording flushes the recording buffer to the store.
func (t *activeTerm) saveRecording() {
	t.mu.Lock()
	if !t.recording || t.recordedLen == 0 {
		t.mu.Unlock()
		return
	}
	rec := t.recorded.String()
	trunc := t.truncated
	t.mu.Unlock()
	t.hub.s.DB.SaveSessionOutput(t.id, rec, trunc)
}

/* ---------------- HTTP entry point ---------------- */

func (s *Server) handleTerminalWS(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := strings.TrimSpace(q.Get("hostId"))
	cols, _ := strconv.Atoi(q.Get("cols"))
	rows, _ := strconv.Atoi(q.Get("rows"))
	cols = termClampInt(cols, 2, 500, 120)
	rows = termClampInt(rows, 1, 200, 32)

	ws, err := termUpgrader.Upgrade(w, r, nil)
	if err != nil {
		// Upgrade already wrote an HTTP error response.
		return
	}
	ws.SetReadLimit(termMaxInputFrame)

	writeAndClose := func(code int, reason, errMsg string) {
		if errMsg != "" {
			_ = ws.WriteJSON(map[string]any{"type": "error", "message": errMsg})
		}
		_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
		_ = ws.Close()
	}

	if hostID == "" || !hostIDRe.MatchString(hostID) {
		writeAndClose(4400, "missing hostId", "缺少或非法的主机标识 hostId")
		return
	}

	rec, err := s.hostCreds(hostID)
	if err != nil {
		writeAndClose(4404, "host not found", sshpkg.DescribeError(err))
		return
	}

	cfg := s.Cfg
	if cfg == nil {
		cfg = &config.Config{}
	}
	recording := cfg.Recording && cfg.RecLimit > 0

	now := time.Now()
	t := &activeTerm{
		hub:              s.wsHub,
		id:               store.NewID("sess"),
		hostID:           hostID,
		hostName:         rec.Name,
		host:             rec.Host,
		port:             rec.Port,
		username:         rec.Username,
		title:            fmt.Sprintf("%s@%s", rec.Username, rec.Name),
		startedAt:        now.UTC().Format("2006-01-02T15:04:05.000Z"),
		clientIP:         clientIP(r),
		status:           "connecting",
		ws:               ws,
		closedCh:         make(chan struct{}),
		pumpDone:         make(chan struct{}),
		recording:        recording,
		recLimit:         cfg.RecLimit,
		sshKeepAliveMs:   cfgOr(cfg.SSHKeepAliveMs, 15000),
		sshKeepAliveMax:  cfgOr(cfg.SSHKeepAliveCountMax, 5),
		shellHeartbeatMs: cfg.ShellHeartbeatMs,
		wsPingMs:         cfg.WSPingMs,
		wsPongTimeoutMs:  cfgOr(cfg.WSPongTimeoutMs, 90000),
		idleTimeoutMs:    cfgOr(cfg.SessionIdleTimeoutMs, 30*60*1000),
	}
	if t.port <= 0 {
		t.port = 22
	}
	t.lastUserInputAt.Store(now.UnixMilli())
	t.lastActivityAt.Store(now.UnixMilli())

	s.wsHub.add(t)
	_ = s.DB.UpsertSession(models.SessionSummary{
		ID: t.id, HostID: t.hostID, HostName: t.hostName, Host: t.host, Port: t.port,
		Username: t.username, Title: t.title, StartedAt: t.startedAt, Status: "connecting",
		BytesIn: 0, BytesOut: 0, CloseReason: "", ClientIP: t.clientIP,
	})
	t.sendStatus("connecting", fmt.Sprintf("正在连接 %s@%s:%d …", rec.Username, rec.Host, t.port))
	s.audit("connect", fmt.Sprintf("已连接 %s（%s@%s:%d）", rec.Name, rec.Username, rec.Host, t.port), hostID, rec.Name, map[string]any{"sessionId": t.id})

	go t.run(cols, rows)
}

/* ---------------- session runtime ---------------- */

func (t *activeTerm) run(cols, rows int) {
	s := t.hub.s
	var wg sync.WaitGroup
	defer wg.Wait()

	// WebSocket reader starts immediately so ping/pong messages during the SSH
	// handshake are consumed (and a client "disconnect" can cancel the dial).
	wg.Add(1)
	go func() {
		defer wg.Done()
		t.readLoop()
	}()

	// Dial SSH.
	conn, _, dialErr := s.dialHost(t.hostID, termDialTimeout)
	if dialErr != nil {
		select {
		case <-t.closedCh:
			// Client disconnected while connecting: normal cancellation.
			return
		default:
		}
		msg := sshpkg.DescribeError(dialErr)
		t.mu.Lock()
		t.status = "error"
		t.mu.Unlock()
		t.sendError(msg)
		t.sendStatus("error", msg)
		s.audit("error", fmt.Sprintf("终端连接失败：%s — %s", t.hostName, msg), t.hostID, t.hostName, map[string]any{"sessionId": t.id})
		t.shutdown(msg, false, true)
		return
	}
	t.mu.Lock()
	t.sshConn = conn
	t.mu.Unlock()
	select {
	case <-t.closedCh:
		_ = conn.Close()
		return
	default:
	}

	// Start the PTY shell.
	sh, shErr := conn.Shell(cols, rows, "xterm-256color")
	if shErr != nil {
		msg := "无法启动远程 Shell：" + sshpkg.DescribeError(shErr)
		t.mu.Lock()
		t.status = "error"
		t.mu.Unlock()
		t.sendError(msg)
		t.sendStatus("error", msg)
		s.audit("error", fmt.Sprintf("终端连接失败：%s — %s", t.hostName, msg), t.hostID, t.hostName, map[string]any{"sessionId": t.id})
		t.shutdown(msg, true, true)
		return
	}
	t.mu.Lock()
	t.shell = sh
	t.sshClient = conn.Client
	t.connectedAt = store.NowISO()
	t.status = "connected"
	connectedAt := t.connectedAt
	t.mu.Unlock()
	select {
	case <-t.closedCh:
		_ = sh.Session.Close()
		_ = sh.Stdin.Close()
		_ = conn.Close()
		return
	default:
	}

	s.audit("session", fmt.Sprintf("终端会话已建立：%s（%s@%s:%d）", t.hostName, t.username, t.host, t.port), t.hostID, t.hostName,
		map[string]any{"sessionId": t.id, "cols": cols, "rows": rows})
	t.persist()

	hostPub := models.HostPublic{
		ID: t.hostID, Name: t.hostName, Host: t.host, Port: t.port, Username: t.username,
	}
	t.sendJSON(map[string]any{
		"type":      "ready",
		"sessionId": t.id,
		"startedAt": connectedAt,
		"host":      hostPub,
		"heartbeat": map[string]any{
			"sshKeepaliveMs":       t.sshKeepAliveMs,
			"sshKeepaliveCountMax": t.sshKeepAliveMax,
			"shellIntervalMs":      t.shellHeartbeatMs,
			"wsPingMs":             t.wsPingMs,
		},
	})
	t.sendStatus("connected", "")

	// Periodic ticker: shell heartbeat, ws ping, idle timeout, persistence.
	wg.Add(1)
	go func() {
		defer wg.Done()
		t.tickerLoop()
	}()

	// SSH transport watcher: detects connection loss (keepalive max exceeded or
	// remote reset) even if the channel read hasn't reported EOF yet.
	wg.Add(1)
	go func() {
		defer wg.Done()
		err := conn.Client.Wait()
		select {
		case <-t.closedCh:
			return
		default:
		}
		_ = err
		t.handleTransportDrop(err)
	}()

	// SSH output pump (stdout + stderr) and remote exit watcher.
	wg.Add(1)
	go func() {
		defer wg.Done()
		t.pumpShell(sh)
	}()

	// Wait until the session is closed (by pump, ticker, ws reader or hub).
	<-t.closedCh
}

// readLoop reads client JSON messages; also drives the WS pong handler/deadline.
func (t *activeTerm) readLoop() {
	ws := t.ws
	pongTimeout := time.Duration(t.wsPongTimeoutMs) * time.Millisecond
	setDeadline := func() {
		if t.wsPingMs > 0 {
			_ = ws.SetReadDeadline(time.Now().Add(pongTimeout))
		}
	}
	setDeadline()
	if t.wsPingMs > 0 {
		ws.SetPongHandler(func(string) error {
			t.lastActivityAt.Store(time.Now().UnixMilli())
			setDeadline()
			return nil
		})
	}

	for {
		_, data, err := ws.ReadMessage()
		if err != nil {
			select {
			case <-t.closedCh:
				// Already shutting down (e.g. server closed the socket).
				return
			default:
			}
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				t.sendError(termHeartbeatMsg)
				t.sendStatus("error", termHeartbeatMsg)
				t.hub.s.audit("error", fmt.Sprintf("终端连接中断：%s — %s", t.hostName, termHeartbeatMsg), t.hostID, t.hostName, map[string]any{"sessionId": t.id})
				t.shutdown("心跳超时，连接已断开", true, true)
				return
			}
			var ce *websocket.CloseError
			if errors.As(err, &ce) {
				t.shutdown("客户端断开连接", false, false)
			} else {
				t.shutdown("WebSocket 连接异常", false, false)
			}
			return
		}
		now := time.Now().UnixMilli()
		t.lastActivityAt.Store(now)
		setDeadline()
		t.handleMessage(data)
	}
}

type termClientMsg struct {
	Type string          `json:"type"`
	Data string          `json:"data"`
	Cols json.RawMessage `json:"cols"`
	Rows json.RawMessage `json:"rows"`
	TS   json.RawMessage `json:"ts"`
}

func jsonInt(raw json.RawMessage) (int, bool) {
	if len(raw) == 0 {
		return 0, false
	}
	var f float64
	if err := json.Unmarshal(raw, &f); err == nil {
		return int(f), true
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		if n, err := strconv.Atoi(strings.TrimSpace(s)); err == nil {
			return n, true
		}
	}
	return 0, false
}

func (t *activeTerm) handleMessage(raw []byte) {
	var msg termClientMsg
	if err := json.Unmarshal(raw, &msg); err != nil {
		return
	}
	switch msg.Type {
	case "input":
		if msg.Data == "" {
			return
		}
		t.lastUserInputAt.Store(time.Now().UnixMilli())
		t.mu.Lock()
		t.bytesIn += int64(len(msg.Data))
		t.mu.Unlock()
		if err := t.writeStdin([]byte(msg.Data)); err != nil {
			// Remote side gone; shell pump / conn watcher handles shutdown.
			return
		}
		if t.pendingBytes.Add(int64(len(msg.Data))) >= termPersistBytes {
			t.persist()
		}
	case "resize":
		c, okC := jsonInt(msg.Cols)
		r, okR := jsonInt(msg.Rows)
		if !okC || !okR || c < 2 || c > 500 || r < 1 || r > 200 {
			return
		}
		t.mu.Lock()
		sh := t.shell
		t.mu.Unlock()
		if sh != nil && sh.Session != nil {
			_ = sh.Session.WindowChange(r, c)
		}
	case "ping":
		var tsVal any = time.Now().UnixMilli()
		if len(msg.TS) > 0 {
			var v any
			if err := json.Unmarshal(msg.TS, &v); err == nil {
				tsVal = v
			}
		}
		t.sendJSON(map[string]any{"type": "pong", "ts": tsVal, "serverTs": time.Now().UnixMilli()})
	case "disconnect":
		go t.shutdown("用户主动断开", true, false)
	}
}

// pumpShell forwards remote PTY output to the browser and records it, then
// waits for the remote shell to exit and shuts the session down.
func (t *activeTerm) markPumpDone() { t.pumpOnce.Do(func() { close(t.pumpDone) }) }

func (t *activeTerm) pumpShell(sh *sshpkg.PtyShell) {
	defer t.markPumpDone()
	var outWG sync.WaitGroup
	readStream := func(r io.Reader) {
		defer outWG.Done()
		if r == nil {
			return
		}
		buf := make([]byte, 32*1024)
		for {
			n, err := r.Read(buf)
			if n > 0 {
				t.onRemoteData(buf[:n])
			}
			if err != nil {
				return
			}
		}
	}
	outWG.Add(2)
	go readStream(sh.Stdout)
	go readStream(sh.Stderr)

	waitErr := sh.Session.Wait()
	outWG.Wait()
	// Output fully drained: mark done before shutdown so shutdown's drain wait
	// returns immediately when called from this goroutine.
	t.markPumpDone()

	select {
	case <-t.closedCh:
		return
	default:
	}

	reason := "远程 Shell 已退出"
	var codePtr *int
	signal := ""
	if waitErr != nil {
		var ee *ssh.ExitError
		var em *ssh.ExitMissingError
		switch {
		case errors.As(waitErr, &ee):
			c := ee.ExitStatus()
			codePtr = &c
			signal = ee.Signal()
			if signal != "" {
				reason = fmt.Sprintf("远程 Shell 已退出（退出码 %d，信号 %s）", c, signal)
			} else {
				reason = fmt.Sprintf("远程 Shell 已退出（退出码 %d）", c)
			}
		case errors.As(waitErr, &em):
			// Clean channel teardown without exit status -> transport drop.
			t.handleTransportDrop(waitErr)
			return
		default:
			t.handleTransportDrop(waitErr)
			return
		}
	} else {
		z := 0
		codePtr = &z
		reason = "远程 Shell 已退出（退出码 0）"
	}
	t.mu.Lock()
	t.exitCode = codePtr
	t.exitSignal = signal
	t.mu.Unlock()
	t.shutdown(reason, true, false)
}

func (t *activeTerm) handleTransportDrop(err error) {
	select {
	case <-t.closedCh:
		return
	default:
	}
	msg := termHeartbeatMsg
	if err != nil && !isTransportDrop(err) {
		if d := sshpkg.DescribeError(err); d != "" {
			msg = d
		}
	}
	t.dropOnce.Do(func() {
		t.sendError(msg)
		t.sendStatus("error", msg)
		t.hub.s.audit("error", fmt.Sprintf("终端连接中断：%s — %s", t.hostName, msg), t.hostID, t.hostName, map[string]any{"sessionId": t.id})
	})
	t.shutdown(msg, true, true)
}

func isTransportDrop(err error) bool {
	if err == nil {
		return false
	}
	m := strings.ToLower(err.Error())
	return strings.Contains(m, "timeout") || strings.Contains(m, "deadline") ||
		strings.Contains(m, "eof") || strings.Contains(m, "closed") ||
		strings.Contains(m, "reset") || strings.Contains(m, "without exit status")
}

// onRemoteData handles a chunk of remote output.
func (t *activeTerm) onRemoteData(chunk []byte) {
	t.lastActivityAt.Store(time.Now().UnixMilli())
	text := string(chunk)
	t.mu.Lock()
	t.bytesOut += int64(len(chunk))
	if t.recording && t.recLimit > 0 {
		if t.recordedLen < t.recLimit {
			remain := t.recLimit - t.recordedLen
			r := []rune(text)
			if len(r) > remain {
				t.recorded.WriteString(string(r[:remain]))
				t.recordedLen += remain
				t.truncated = true
			} else {
				t.recorded.WriteString(text)
				t.recordedLen += len(r)
			}
		} else {
			t.truncated = true
		}
	}
	t.mu.Unlock()

	if !utf8.ValidString(text) {
		text = strings.ToValidUTF8(text, "\uFFFD")
	}
	t.sendJSON(map[string]any{"type": "data", "data": text})
	if t.pendingBytes.Add(int64(len(chunk))) >= termPersistBytes {
		t.persist()
	}
}

// tickerLoop drives the shell heartbeat, WS ping/pong timeout, idle timeout and
// periodic persistence.
func (t *activeTerm) tickerLoop() {
	hbInterval := time.Duration(t.shellHeartbeatMs) * time.Millisecond
	pingInterval := time.Duration(t.wsPingMs) * time.Millisecond
	pongTimeout := time.Duration(t.wsPongTimeoutMs) * time.Millisecond
	idleTimeout := time.Duration(t.idleTimeoutMs) * time.Millisecond

	tk := time.NewTicker(termTickMs * time.Millisecond)
	defer tk.Stop()

	lastHB := time.Now()
	lastPing := time.Now()
	lastPersist := time.Now()

	for {
		select {
		case <-t.closedCh:
			return
		case now := <-tk.C:
			// 1. Shell layer heartbeat: NUL byte to pty stdin when idle.
			if hbInterval > 0 && now.Sub(lastHB) >= hbInterval {
				lastHB = now
				t.shellHeartbeat(hbInterval)
			}
			// 2. WebSocket ping + pong timeout.
			if pingInterval > 0 && now.Sub(lastPing) >= pingInterval {
				lastPing = now
				if now.UnixMilli()-t.lastActivityAt.Load() > pongTimeout.Milliseconds() {
					t.sendError(termHeartbeatMsg)
					t.sendStatus("error", termHeartbeatMsg)
					t.hub.s.audit("error", fmt.Sprintf("终端连接中断：%s — %s", t.hostName, termHeartbeatMsg), t.hostID, t.hostName, map[string]any{"sessionId": t.id})
					t.shutdown("心跳超时，连接已断开", true, true)
					return
				}
				t.wsMu.Lock()
				if !t.wsClosed && t.ws != nil {
					_ = t.ws.WriteControl(websocket.PingMessage, []byte("nebula"), now.Add(termWriteWait))
				}
				t.wsMu.Unlock()
			}
			// 3. Idle timeout: no client message / pong / output beyond limit.
			if idleTimeout > 0 {
				last := time.UnixMilli(t.lastActivityAt.Load())
				if now.Sub(last) >= idleTimeout {
					t.shutdown("空闲超时，会话已自动断开", true, false)
					return
				}
			}
			// 4. Periodic persistence & recording flush.
			if now.Sub(lastPersist) >= termPersistInterval {
				lastPersist = now
				t.persist()
				t.saveRecording()
			}
		}
	}
}

// shellHeartbeat writes a single NUL byte to the PTY stdin when there has been
// no user input within the interval, then emits a heartbeat JSON frame.
func (t *activeTerm) shellHeartbeat(interval time.Duration) {
	select {
	case <-t.closedCh:
		return
	default:
	}
	now := time.Now()
	if now.UnixMilli()-t.lastUserInputAt.Load() < interval.Milliseconds() {
		return
	}
	if err := t.writeStdin([]byte{0}); err != nil {
		return
	}
	n := t.heartbeatCount.Add(1)
	t.sendJSON(map[string]any{
		"type":       "heartbeat",
		"ts":         now.UnixMilli(),
		"count":      n,
		"intervalMs": interval.Milliseconds(),
	})
}
