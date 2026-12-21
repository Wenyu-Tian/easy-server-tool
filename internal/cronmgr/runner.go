package cronmgr

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

// Runner executes a shell command on the target host.
type Runner interface {
	Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error)
}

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
	const maxBytes = 8 << 20
	var outBuf, errBuf limitedBuf
	outBuf.max = maxBytes
	errBuf.max = maxBytes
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

// OpError is a structured API error carrying an HTTP status, Chinese message,
// optional details (e.g. systemd-analyze output) and extra JSON fields.
type OpError struct {
	Status  int
	Msg     string
	Details string
	Extra   map[string]any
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

// ShellQuote wraps s in single quotes for POSIX shells.
func ShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func encodeBase64(s string) string {
	return base64.StdEncoding.EncodeToString([]byte(s))
}

func decodeBase64(s string) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", nil
	}
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// sectionParser collects marker lines (KEY=VALUE), BEGIN/END sections and
// other raw lines from remote script output.
type sectionParser struct {
	markers  map[string]string
	sections map[string]string
	other    []string
	order    []string
}

func parseSections(out string) *sectionParser {
	p := &sectionParser{markers: map[string]string{}, sections: map[string]string{}}
	cur := ""
	var buf []string
	flush := func() {
		if cur != "" {
			p.sections[cur] = strings.Join(buf, "\n")
			p.order = append(p.order, cur)
		}
		buf = nil
		cur = ""
	}
	lines := strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n")
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		trimmed := strings.TrimSpace(line)
		if cur != "" {
			if strings.HasPrefix(trimmed, "NEBULA_") && strings.HasSuffix(trimmed, "_END") {
				name := strings.TrimSuffix(strings.TrimPrefix(trimmed, "NEBULA_"), "_END")
				if name == cur {
					flush()
					continue
				}
			}
			buf = append(buf, line)
			continue
		}
		if strings.HasPrefix(trimmed, "NEBULA_") && strings.HasSuffix(trimmed, "_BEGIN") {
			name := strings.TrimSuffix(strings.TrimPrefix(trimmed, "NEBULA_"), "_BEGIN")
			cur = name
			buf = nil
			continue
		}
		if strings.HasPrefix(trimmed, "NEBULA_") {
			if idx := strings.Index(trimmed, "="); idx > 0 {
				p.markers[trimmed[:idx]] = trimmed[idx+1:]
				continue
			}
		}
		p.other = append(p.other, line)
	}
	flush()
	return p
}

func (p *sectionParser) marker(key string) string {
	if p == nil {
		return ""
	}
	return p.markers["NEBULA_"+key]
}

func (p *sectionParser) section(name string) string {
	if p == nil {
		return ""
	}
	return p.sections[name]
}

func (p *sectionParser) hasSection(name string) bool {
	if p == nil {
		return false
	}
	_, ok := p.sections[name]
	return ok
}

func (p *sectionParser) nonEmptyLines() []string {
	out := make([]string, 0, len(p.other))
	for _, l := range p.other {
		if strings.TrimSpace(l) != "" {
			out = append(out, l)
		}
	}
	return out
}

// execChecked runs a remote script and maps sudo / transport failures.
func execChecked(r Runner, cmd string, timeout time.Duration) (*sectionParser, sshpkg.ExecResult, error) {
	if r == nil {
		return nil, sshpkg.ExecResult{}, errors.New("SSH 连接不可用")
	}
	res, err := r.Run(cmd, nil, timeout)
	if err != nil {
		return nil, res, errBadGateway("SSH 执行失败：" + sshpkg.DescribeError(err))
	}
	combined := res.Stdout + "\n" + res.Stderr
	if res.Code == 97 || strings.Contains(combined, "NEBULA_NEED_SUDO") {
		return nil, res, &OpError{Status: 400, Msg: "需要免密 sudo 权限（sudo -n）：当前用户无法免密执行 sudo，请为远程用户配置 NOPASSWD 或使用 root 账号连接"}
	}
	p := parseSections(res.Stdout)
	p.other = append(p.other, parseSections(res.Stderr).other...)
	return p, res, nil
}

// parseShowBlocks parses `systemctl show` multi-unit output into
// unitName → property map.
func parseShowBlocks(out string) map[string]map[string]string {
	blocks := map[string]map[string]string{}
	cur := map[string]string{}
	flush := func() {
		if len(cur) > 0 {
			if id := cur["Id"]; id != "" {
				blocks[id] = cur
			}
			cur = map[string]string{}
		}
	}
	for _, raw := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" {
			flush()
			continue
		}
		if idx := strings.Index(line, "="); idx > 0 {
			cur[line[:idx]] = line[idx+1:]
		}
	}
	flush()
	return blocks
}

// splitNumberedSections parses multi-line sections of the form:
//
//	NEBULA_X_FILE=name
//	<base64 payload>
//	NEBULA_X_FILE=name2
//	<base64 payload>
func parseFileSections(section string, markPrefix string) []struct{ Name, Content string } {
	out := make([]struct{ Name, Content string }, 0)
	prefix := markPrefix + "="
	lines := strings.Split(strings.ReplaceAll(section, "\r\n", "\n"), "\n")
	i := 0
	for i < len(lines) {
		line := strings.TrimSpace(lines[i])
		if !strings.HasPrefix(line, prefix) {
			i++
			continue
		}
		name := strings.TrimPrefix(line, prefix)
		i++
		var b64 strings.Builder
		for i < len(lines) && !strings.HasPrefix(strings.TrimSpace(lines[i]), markPrefix+"=") {
			b64.WriteString(strings.TrimSpace(lines[i]))
			i++
		}
		content, err := decodeBase64(b64.String())
		if err != nil {
			content = ""
		}
		out = append(out, struct{ Name, Content string }{Name: name, Content: content})
	}
	return out
}

func mustJSONNumber(v any) int64 {
	switch n := v.(type) {
	case float64:
		return int64(n)
	case int64:
		return n
	case int:
		return int64(n)
	case string:
		var out int64
		_, _ = fmt.Sscanf(n, "%d", &out)
		return out
	}
	return 0
}

func asHostRecord(raw any) (*models.HostRecord, error) {
	if raw == nil {
		return nil, errors.New("主机不存在")
	}
	if rec, ok := raw.(*models.HostRecord); ok && rec != nil {
		return rec, nil
	}
	if v, ok := raw.(models.HostRecord); ok {
		return &v, nil
	}
	return nil, errors.New("主机凭据类型无效")
}
