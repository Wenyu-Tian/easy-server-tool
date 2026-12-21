package nginxwiz

import (
	"encoding/base64"
	"errors"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/sshpkg"
)

/* ------------------------------ runner helpers ------------------------------ */

func encodeBase64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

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

// execChecked runs cmd and maps sudo / transport failures to OpErrors.
func execChecked(r Runner, cmd string, timeout time.Duration) (sshpkg.ExecResult, error) {
	if r == nil {
		return sshpkg.ExecResult{}, errors.New("SSH 连接不可用")
	}
	res, err := r.Run(cmd, nil, timeout)
	if err != nil {
		return res, errBadGateway("SSH 执行失败：" + sshpkg.DescribeError(err))
	}
	if res.Code == 97 || strings.Contains(res.Stderr, "NEBULA_NEED_SUDO") {
		return res, &OpError{Status: 400, Msg: "需要免密 sudo 权限（sudo -n）：当前用户无法免密执行 sudo，请为远程用户配置 NOPASSWD 或使用 root 账号连接"}
	}
	return res, nil
}

// splitMarkers splits output lines into body lines and NEBULA_ marker lines.
func splitMarkers(out string) (body []string, markers []string) {
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		if strings.HasPrefix(line, "NEBULA_") {
			markers = append(markers, line)
		} else {
			body = append(body, line)
		}
	}
	return body, markers
}

func markerValue(markers []string, key string) (string, bool) {
	prefix := key + "="
	for _, m := range markers {
		if strings.HasPrefix(m, prefix) {
			return m[len(prefix):], true
		}
	}
	return "", false
}

func hasMarker(markers []string, key string) bool {
	for _, m := range markers {
		if m == key || strings.HasPrefix(m, key+"=") || strings.HasPrefix(m, key+"|") {
			return true
		}
	}
	return false
}

func sectionBetween(out, begin, end string) string {
	i := strings.Index(out, begin)
	if i < 0 {
		return ""
	}
	rest := out[i+len(begin):]
	if end == "" {
		return rest
	}
	j := strings.Index(rest, end)
	if j < 0 {
		return rest
	}
	return rest[:j]
}

func bodyTrimmed(body []string) string {
	for len(body) > 0 && strings.TrimSpace(body[0]) == "" {
		body = body[1:]
	}
	for len(body) > 0 && strings.TrimSpace(body[len(body)-1]) == "" {
		body = body[:len(body)-1]
	}
	return strings.Join(body, "\n")
}

// sudoCheck via SSH id/sudo -n.
func probeSudo() string {
	return `if [ "$(id -u)" = "0" ]; then echo "NEBULA_RT|sudo|root"
elif sudo -n true 2>/dev/null; then echo "NEBULA_RT|sudo|passwordless"
else echo "NEBULA_RT|sudo|none"; fi
`
}
