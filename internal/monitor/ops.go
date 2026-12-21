package monitor

import (
	"bytes"
	"errors"
	"os"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/nebula-console/nebula/internal/sshpkg"
)

// Runner executes a shell command on a target host. It is abstracted so unit
// tests can inject a fake without SSH.
type Runner interface {
	Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error)
}

// sshRunner runs commands through an established sshpkg.Conn.
type sshRunner struct {
	conn *sshpkg.Conn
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
	outBuf.max = 4 << 20
	errBuf.max = 4 << 20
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

/* ------------------------------ errors ------------------------------ */

// OpError is a structured API error with HTTP status and Chinese message.
type OpError struct {
	Status int
	Msg    string
	Extra  map[string]any
}

func (e *OpError) Error() string { return e.Msg }

func errBad(msg string) *OpError        { return &OpError{Status: 400, Msg: msg} }
func errNotFound(msg string) *OpError   { return &OpError{Status: 404, Msg: msg} }
func errConflict(msg string) *OpError   { return &OpError{Status: 409, Msg: msg} }
func errBadGateway(msg string) *OpError { return &OpError{Status: 502, Msg: msg} }

func asOpError(err error) (*OpError, bool) {
	var oe *OpError
	if errors.As(err, &oe) {
		return oe, true
	}
	return nil, false
}

/* ------------------------------ helpers ------------------------------ */

// ShellQuote wraps s in single quotes, escaping inner single quotes.
func ShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func getenv(k string) string { return os.Getenv(k) }

func nowUnix() int64      { return time.Now().Unix() }
func nowUnixNano() int64  { return time.Now().UnixNano() }
func nowMillis() int64    { return time.Now().UnixMilli() }
func nowUnixMilli() int64 { return time.Now().UnixMilli() }

// execChecked runs cmd and maps transport / sudo failures to OpErrors.
func execChecked(r Runner, cmd string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error) {
	if r == nil {
		return sshpkg.ExecResult{}, errors.New("SSH 连接不可用")
	}
	res, err := r.Run(cmd, stdin, timeout)
	if err != nil {
		return res, errBadGateway("SSH 执行失败：" + sshpkg.DescribeError(err))
	}
	if res.Code == 97 || strings.Contains(res.Stderr, "NEBULA_NEED_SUDO") {
		return res, &OpError{Status: 400, Msg: "需要免密 sudo 权限（sudo -n）：当前用户无法免密执行 sudo，请为远程用户配置 NOPASSWD 或使用 root 账号连接"}
	}
	return res, nil
}
