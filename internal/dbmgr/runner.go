package dbmgr

import (
	"bytes"
	"errors"
	"io"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/plugins/builtin"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

// Runner executes a shell command on the target host with optional stdin and
// returns exit code and captured output. It is abstracted so unit tests can
// inject a fake runner without SSH.
type Runner interface {
	Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error)
}

// StreamRunner is implemented by runners that can stream command stdout to an
// io.Writer (used for backup downloads). Runners that do not implement it fall
// back to Run.
type StreamRunner interface {
	Stream(w io.Writer, command string, timeout time.Duration) (int64, error)
}

// sshRunner runs commands through an established sshpkg.Conn.
type sshRunner struct {
	conn *sshpkg.Conn
}

const maxExecBytes = 16 << 20

type limitedBuf struct {
	bytes.Buffer
	max int
}

func (b *limitedBuf) Write(p []byte) (int, error) {
	if b.Len() < b.max {
		remain := b.max - b.Len()
		if len(p) > remain {
			_, _ = b.Buffer.Write(p[:remain])
		} else {
			_, _ = b.Buffer.Write(p)
		}
	}
	return len(p), nil
}

func (r *sshRunner) Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error) {
	if r.conn == nil || r.conn.Client == nil {
		return sshpkg.ExecResult{}, errors.New("SSH 连接不可用")
	}
	if timeout <= 0 {
		timeout = 25 * time.Second
	}
	sess, err := r.conn.Client.NewSession()
	if err != nil {
		return sshpkg.ExecResult{}, errors.New(sshpkg.DescribeError(err))
	}
	defer sess.Close()
	var outBuf, errBuf limitedBuf
	outBuf.max = maxExecBytes
	errBuf.max = 1 << 20
	sess.Stdout = &outBuf
	sess.Stderr = &errBuf
	if len(stdin) > 0 {
		sess.Stdin = bytes.NewReader(stdin)
	} else {
		sess.Stdin = bytes.NewReader(nil)
	}
	done := make(chan error, 1)
	go func() { done <- sess.Run(command) }()
	select {
	case err := <-done:
		code := 0
		if err != nil {
			var ee *ssh.ExitError
			if errors.As(err, &ee) {
				code = ee.ExitStatus()
			} else if strings.Contains(err.Error(), "exited") || strings.Contains(err.Error(), "Exit") {
				code = 1
			} else {
				return sshpkg.ExecResult{Code: code, Stdout: outBuf.String(), Stderr: errBuf.String()}, err
			}
		}
		return sshpkg.ExecResult{Code: code, Stdout: outBuf.String(), Stderr: errBuf.String()}, nil
	case <-time.After(timeout):
		_ = sess.Close()
		return sshpkg.ExecResult{Stdout: outBuf.String(), Stderr: errBuf.String()}, errors.New("命令执行超时")
	}
}

// Stream runs command and copies stdout directly to w.
func (r *sshRunner) Stream(w io.Writer, command string, timeout time.Duration) (int64, error) {
	if r.conn == nil || r.conn.Client == nil {
		return 0, errors.New("SSH 连接不可用")
	}
	if timeout <= 0 {
		timeout = 120 * time.Second
	}
	sess, err := r.conn.Client.NewSession()
	if err != nil {
		return 0, errors.New(sshpkg.DescribeError(err))
	}
	defer sess.Close()
	cw := &countingWriter{w: w}
	var errBuf limitedBuf
	errBuf.max = 64 << 10
	sess.Stdout = cw
	sess.Stderr = &errBuf
	sess.Stdin = bytes.NewReader(nil)
	done := make(chan error, 1)
	go func() { done <- sess.Run(command) }()
	select {
	case err := <-done:
		if err != nil {
			var ee *ssh.ExitError
			if errors.As(err, &ee) {
				return cw.n, errors.New("下载失败（退出码 " + itoa(ee.ExitStatus()) + "）：" + strings.TrimSpace(errBuf.String()))
			}
			return cw.n, err
		}
		return cw.n, nil
	case <-time.After(timeout):
		_ = sess.Close()
		return cw.n, errors.New("命令执行超时")
	}
}

type countingWriter struct {
	w io.Writer
	n int64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

/* ------------------------------ errors ------------------------------ */

// OpError is a structured API error with an HTTP status, Chinese message,
// optional engine details and extra JSON fields.
type OpError struct {
	Status  int
	Msg     string
	Details string
	Extra   map[string]any
}

func (e *OpError) Error() string { return e.Msg }

func errBad(msg string) *OpError      { return &OpError{Status: 400, Msg: msg} }
func errNotFound(msg string) *OpError { return &OpError{Status: 404, Msg: msg} }
func errConflict(msg string) *OpError { return &OpError{Status: 409, Msg: msg} }
func errBadGateway(msg string) *OpError {
	return &OpError{Status: 502, Msg: msg}
}
func errWithDetails(status int, msg, details string) *OpError {
	return &OpError{Status: status, Msg: msg, Details: strings.TrimSpace(details)}
}

func asOpError(err error) (*OpError, bool) {
	var oe *OpError
	if errors.As(err, &oe) {
		return oe, true
	}
	return nil, false
}

// Deps is the optional override for host services; zero-valued fields fall back
// to builtin.GetDeps().
type Deps struct {
	HostCreds func(id string) (any, error)
	Audit     func(typ, message, hostID, hostName string, meta map[string]any)
	DataDir   string
	Dial      func(rec *models.HostRecord) (*sshpkg.Conn, error)
	NewRunner func(rec *models.HostRecord) (Runner, func(), error)
}

func (d Deps) resolve() Deps {
	gd := builtin.GetDeps()
	if d.HostCreds == nil {
		d.HostCreds = gd.HostCreds
	}
	if d.Audit == nil {
		d.Audit = gd.Audit
	}
	if d.DataDir == "" {
		d.DataDir = gd.DataDir
	}
	return d
}
