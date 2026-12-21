// Package sshpkg wraps golang.org/x/crypto/ssh with host credentials, keepalives,
// command execution, PTY shells and SFTP helpers.
package sshpkg

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/obs"
)

// Options tune connection behaviour.
type Options struct {
	ConnectTimeout time.Duration
	KeepAliveEvery time.Duration
	KeepAliveMax   int
	// HostKeyPolicy overrides the process default SSH host key policy
	// ("accept-new" | "strict" | "off"). Empty means use the default.
	HostKeyPolicy string
	// HostKeyRecorder (optional) is called with every host key record written
	// during verification (useful for tests / telemetry).
	HostKeyRecorder func(rec models.HostKeyInfo)
	// HostKeyDryRun evaluates the host key policy read-only: no records are
	// written and no audit events are emitted (used by draft connection tests
	// before a host is saved).
	HostKeyDryRun bool
	// HostKeyObserved (optional) receives the fingerprint of the server key seen
	// during the handshake (for reporting in draft tests).
	HostKeyObserved func(fingerprint, keyType string)
}

var DefaultOptions = Options{
	ConnectTimeout: 15 * time.Second,
	KeepAliveEvery: 15 * time.Second,
	KeepAliveMax:   5,
}

// Conn wraps *ssh.Client with keepalive control.
type Conn struct {
	Client *ssh.Client
	opts   Options

	closeOnce sync.Once
	done      chan struct{}
	mu        sync.Mutex
	closed    bool
}

// Dial connects to host using decrypted credentials.
// Auth: privateKey (with optional passphrase) or password; keyboard-interactive answered with password.
func Dial(rec *models.HostRecord, opts Options) (*Conn, error) {
	if rec == nil {
		return nil, errors.New("主机不存在")
	}
	if rec.AuthType == "password" && rec.Password == "" {
		return nil, errors.New("该主机未保存密码，请编辑主机补充凭据")
	}
	if rec.AuthType == "privateKey" && rec.PrivateKey == "" {
		return nil, errors.New("该主机未保存私钥，请编辑主机补充凭据")
	}
	var auths []ssh.AuthMethod
	if rec.PrivateKey != "" {
		var signer ssh.Signer
		var err error
		key := normalizeKey(rec.PrivateKey)
		if rec.Passphrase != "" {
			signer, err = ssh.ParsePrivateKeyWithPassphrase([]byte(key), []byte(rec.Passphrase))
		} else {
			signer, err = ssh.ParsePrivateKey([]byte(key))
		}
		if err != nil {
			if strings.Contains(strings.ToLower(err.Error()), "passphrase") {
				return nil, errors.New("私钥格式无效或私钥密码（passphrase）不正确")
			}
			return nil, errors.New("私钥格式无效或私钥密码（passphrase）不正确")
		}
		auths = append(auths, ssh.PublicKeys(signer))
	}
	if rec.Password != "" {
		auths = append(auths, ssh.Password(rec.Password))
		pw := rec.Password
		auths = append(auths, ssh.KeyboardInteractive(func(user, instruction string, questions []string, echos []bool) ([]string, error) {
			ans := make([]string, len(questions))
			for i := range ans {
				ans[i] = pw
			}
			return ans, nil
		}))
	}
	host := rec.Host
	port := rec.Port
	if port <= 0 {
		port = 22
	}
	policy := opts.HostKeyPolicy
	if policy == "" {
		policy = defaultPolicy()
	} else {
		policy = normalizePolicy(policy)
	}
	addr := net.JoinHostPort(host, fmt.Sprintf("%d", port))
	var hkErr *HostKeyError
	cfg := &ssh.ClientConfig{
		User: rec.Username,
		Auth: auths,
		HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
			if opts.HostKeyObserved != nil {
				opts.HostKeyObserved(HostKeyFingerprint(key), key.Type())
			}
			var verr error
			if opts.HostKeyDryRun {
				verr = verifyHostKeyDryRun(rec, host, port, key, policy)
			} else {
				verr = verifyHostKey(rec, host, port, key, policy, opts.HostKeyRecorder)
			}
			if verr != nil {
				if he, ok := verr.(*HostKeyError); ok {
					hkErr = he
				}
				return verr
			}
			return nil
		},
		Timeout: opts.ConnectTimeout,
	}
	client, err := ssh.Dial("tcp", addr, cfg)
	if err != nil {
		if hkErr != nil {
			return nil, hkErr
		}
		return nil, errors.New(DescribeError(err))
	}
	obs.IncSSHOp("dial")
	c := &Conn{Client: client, opts: opts, done: make(chan struct{})}
	if opts.KeepAliveEvery > 0 {
		go c.keepAliveLoop()
	}
	return c, nil
}

func normalizeKey(k string) string {
	k = strings.TrimSpace(k)
	if !strings.HasSuffix(k, "\n") {
		k += "\n"
	}
	return k
}

// keepAliveLoop sends keepalive@openssh.com global requests every interval.
// After max consecutive failures, the connection is closed so the session marks the drop.
func (c *Conn) keepAliveLoop() {
	interval := c.opts.KeepAliveEvery
	if interval <= 0 {
		interval = 15 * time.Second
	}
	max := c.opts.KeepAliveMax
	if max <= 0 {
		max = 5
	}
	t := time.NewTicker(interval)
	defer t.Stop()
	fails := 0
	for {
		select {
		case <-c.done:
			return
		case <-t.C:
			okCh := make(chan error, 1)
			go func() {
				_, _, err := c.Client.SendRequest("keepalive@openssh.com", true, nil)
				okCh <- err
			}()
			select {
			case err := <-okCh:
				if err != nil {
					fails++
					if fails >= max {
						c.Close()
						return
					}
				} else {
					fails = 0
				}
			case <-time.After(interval):
				fails++
				if fails >= max {
					c.Close()
					return
				}
			}
		}
	}
}

// Close ends the underlying client.
func (c *Conn) Close() error {
	if c == nil || c.Client == nil {
		return nil
	}
	var err error
	c.closeOnce.Do(func() {
		c.mu.Lock()
		c.closed = true
		c.mu.Unlock()
		close(c.done)
		err = c.Client.Close()
	})
	return err
}

// ExecResult holds command output.
type ExecResult struct {
	Code   int
	Stdout string
	Stderr string
}

// Exec runs a command and collects stdout/stderr up to maxBytes each.
// Exec, SFTP and Shell are safe for concurrent use on one Conn: each opens an
// independent SSH channel on the shared transport.
func (c *Conn) Exec(command string, timeout time.Duration, maxBytes int) (ExecResult, error) {
	if c == nil || c.Client == nil {
		return ExecResult{}, errors.New("SSH 连接不可用")
	}
	obs.IncSSHOp("exec")
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	if maxBytes <= 0 {
		maxBytes = 2 * 1024 * 1024
	}
	sess, err := c.Client.NewSession()
	if err != nil {
		return ExecResult{}, errors.New(DescribeError(err))
	}
	defer sess.Close()
	var outBuf, errBuf limitedBuffer
	outBuf.max = maxBytes
	errBuf.max = maxBytes
	sess.Stdout = &outBuf
	sess.Stderr = &errBuf
	sess.Stdin = bytes.NewReader(nil)
	done := make(chan error, 1)
	go func() { done <- sess.Run(command) }()
	select {
	case err := <-done:
		code := 0
		if err != nil {
			var ee *ssh.ExitError
			if errors.As(err, &ee) {
				code = ee.ExitStatus()
			} else {
				return ExecResult{Code: code, Stdout: outBuf.String(), Stderr: errBuf.String()}, err
			}
		}
		return ExecResult{Code: code, Stdout: outBuf.String(), Stderr: errBuf.String()}, nil
	case <-time.After(timeout):
		_ = sess.Close()
		return ExecResult{Stdout: outBuf.String(), Stderr: errBuf.String()}, errors.New("命令执行超时")
	}
}

type limitedBuffer struct {
	buf bytes.Buffer
	max int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if b.buf.Len() < b.max {
		remain := b.max - b.buf.Len()
		if len(p) > remain {
			b.buf.Write(p[:remain])
		} else {
			b.buf.Write(p)
		}
	}
	return len(p), nil
}
func (b *limitedBuffer) String() string { return b.buf.String() }

// SFTP opens a new SFTP client over the connection.
func (c *Conn) SFTP() (*sftp.Client, error) {
	if c == nil || c.Client == nil {
		return nil, errors.New("SSH 连接不可用")
	}
	obs.IncSSHOp("sftp")
	return sftp.NewClient(c.Client)
}

// PtyShell opens an interactive shell with a PTY.
type PtyShell struct {
	Session *ssh.Session
	Stdin   io.WriteCloser
	Stdout  io.Reader
	Stderr  io.Reader
}

// Shell opens a PTY shell with raw terminal modes.
func (c *Conn) Shell(cols, rows int, term string) (*PtyShell, error) {
	if cols <= 0 {
		cols = 120
	}
	if rows <= 0 {
		rows = 32
	}
	if term == "" {
		term = "xterm-256color"
	}
	obs.IncSSHOp("shell")
	sess, err := c.Client.NewSession()
	if err != nil {
		return nil, errors.New(DescribeError(err))
	}
	modes := ssh.TerminalModes{
		ssh.ECHO:          1,
		ssh.TTY_OP_ISPEED: 38400,
		ssh.TTY_OP_OSPEED: 38400,
	}
	if err := sess.RequestPty(term, rows, cols, modes); err != nil {
		sess.Close()
		return nil, fmt.Errorf("请求 PTY 失败: %w", err)
	}
	stdin, err := sess.StdinPipe()
	if err != nil {
		sess.Close()
		return nil, err
	}
	stdout, err := sess.StdoutPipe()
	if err != nil {
		sess.Close()
		return nil, err
	}
	stderr, err := sess.StderrPipe()
	if err != nil {
		sess.Close()
		return nil, err
	}
	if err := sess.Shell(); err != nil {
		sess.Close()
		return nil, fmt.Errorf("启动 Shell 失败: %w", err)
	}
	return &PtyShell{Session: sess, Stdin: stdin, Stdout: stdout, Stderr: stderr}, nil
}

// DescribeError translates common SSH errors to friendly Chinese messages.
func DescribeError(err error) string {
	if err == nil {
		return ""
	}
	var hke *HostKeyError
	if errors.As(err, &hke) {
		return hke.Message
	}
	msg := err.Error()
	lower := strings.ToLower(msg)
	switch {
	case strings.Contains(lower, "unable to authenticate"), strings.Contains(lower, "authentication failed"), strings.Contains(lower, "no supported methods remain"):
		return "认证失败：用户名、密码或私钥不正确"
	case strings.Contains(lower, "no such host"), strings.Contains(lower, "lookup "):
		return "无法解析主机地址（DNS 解析失败）"
	case strings.Contains(lower, "connection refused"):
		return "连接被拒绝：目标端口未开放或 SSH 服务未运行"
	case strings.Contains(lower, "network is unreachable"), strings.Contains(lower, "no route to host"):
		return "主机不可达：请检查网络或 IP 地址"
	case strings.Contains(lower, "i/o timeout"), strings.Contains(lower, "handshake failed"), strings.Contains(lower, "deadline exceeded"):
		return "连接超时：目标主机无响应，请检查地址、端口或防火墙"
	case strings.Contains(lower, "connection reset"), strings.Contains(lower, "eof"):
		return "连接被远端重置"
	case strings.Contains(lower, "passphrase"), strings.Contains(lower, "parse private key"), strings.Contains(lower, "encrypted private key"):
		return "私钥格式无效或私钥密码（passphrase）不正确"
	case strings.Contains(msg, "主机不存在"):
		return "主机不存在"
	case strings.Contains(msg, "解密"):
		return msg
	}
	return msg
}

// TestConnection dials and runs `uname -sr` to measure latency and grab server banner.
type TestResult struct {
	OK                 bool   `json:"ok"`
	LatencyMs          int64  `json:"latencyMs"`
	Error              string `json:"error,omitempty"`
	ServerInfo         string `json:"serverInfo,omitempty"`
	HostKeyMismatch    bool   `json:"hostKeyMismatch,omitempty"`
	HostKeyReason      string `json:"hostKeyReason,omitempty"` // mismatch | untrusted
	HostKeyExpected    string `json:"hostKeyExpected,omitempty"`
	HostKeyActual      string `json:"hostKeyActual,omitempty"`
	HostKeyFingerprint string `json:"hostKeyFingerprint,omitempty"`
}

// TestConnection dials with DefaultOptions and the default host key policy.
func TestConnection(rec *models.HostRecord, timeout time.Duration) TestResult {
	opts := DefaultOptions
	opts.ConnectTimeout = timeout
	return TestConnectionWithOptions(rec, opts)
}

// TestConnectionWithOptions dials and runs `uname -sr`. Host key verification
// failures are reported with hostKeyMismatch/expected/actual fields.
func TestConnectionWithOptions(rec *models.HostRecord, opts Options) TestResult {
	start := time.Now()
	timeout := opts.ConnectTimeout
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	opts.ConnectTimeout = timeout
	seenFP := ""
	prevObserved := opts.HostKeyObserved
	opts.HostKeyObserved = func(fp, _ string) {
		seenFP = fp
		if prevObserved != nil {
			prevObserved(fp, "")
		}
	}
	c, err := Dial(rec, opts)
	if err != nil {
		res := TestResult{OK: false, LatencyMs: time.Since(start).Milliseconds(), Error: DescribeError(err), HostKeyFingerprint: seenFP}
		var hke *HostKeyError
		if errors.As(err, &hke) {
			res.HostKeyReason = hke.Reason
			res.HostKeyExpected = hke.Expected
			res.HostKeyActual = hke.Actual
			if hke.Reason == "mismatch" {
				res.HostKeyMismatch = true
			}
		}
		return res
	}
	defer c.Close()
	lat := time.Since(start).Milliseconds()
	var banner string
	if res, err := c.Exec("uname -sr 2>/dev/null || echo unknown", 4*time.Second, 4096); err == nil {
		lines := strings.Split(strings.TrimSpace(res.Stdout), "\n")
		if len(lines) > 0 {
			banner = strings.TrimSpace(lines[0])
		}
	}
	return TestResult{OK: true, LatencyMs: lat, ServerInfo: banner, HostKeyFingerprint: seenFP}
}

// JSON helper for embedding structs in audit meta.
func JSON(v any) map[string]any {
	b, _ := json.Marshal(v)
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	return m
}

var _ = context.Background
