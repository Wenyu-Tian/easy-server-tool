// Package storage implements S3-compatible object storage operations, SFTP remote
// helpers and the transfer/backup engine, aligned with the previous Node implementation
// (lib/storage/{common,s3,remote,transfer,scheduler}.mjs).
package storage

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/minio/minio-go/v7"
)

// Error is a storage error with a user-facing Chinese message and HTTP status.
type Error struct {
	Message string
	Status  int
	Code    string
}

func (e *Error) Error() string { return e.Message }

// NewError creates a coded storage error.
func NewError(message string, status int) *Error {
	if message == "" {
		message = "对象存储操作失败"
	}
	if status == 0 {
		status = 400
	}
	return &Error{Message: message, Status: status}
}

// IsCanceled reports whether err represents a user-canceled operation.
func IsCanceled(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.Canceled) {
		return true
	}
	var se *Error
	if errors.As(err, &se) && se.Code == "CANCELED" {
		return true
	}
	return false
}

// CanceledError returns the standard cancellation error.
func CanceledError() error {
	return &Error{Message: "任务已取消", Status: 499, Code: "CANCELED"}
}

func httpStatusFromCode(code string, status int) int {
	if status > 0 {
		return status
	}
	switch code {
	case "InvalidAccessKeyId", "SignatureDoesNotMatch", "AuthorizationHeaderMalformed", "PermanentRedirect", "RequestTimeTooSkewed", "InvalidRequest", "InvalidArgument", "InvalidBucketName":
		return 400
	case "AccessDenied", "AllAccessDisabled":
		return 403
	case "NoSuchBucket", "NoSuchKey", "NotFound":
		return 404
	case "EntityTooLarge":
		return 413
	case "NotImplemented":
		return 501
	}
	return 502
}

// DescribeError translates S3 / network / storage errors into Chinese {message, status}.
func DescribeError(err error) (string, int) {
	if err == nil {
		return "", 0
	}
	var se *Error
	if errors.As(err, &se) {
		st := se.Status
		if st == 0 {
			st = 400
		}
		return se.Message, st
	}
	if errors.Is(err, context.Canceled) {
		return "任务已取消", 499
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "连接超时：Endpoint 无响应", 504
	}
	var er minio.ErrorResponse
	if errors.As(err, &er) && (er.Code != "" || er.StatusCode > 0) {
		code := er.Code
		status := er.StatusCode
		raw := strings.TrimSpace(er.Message)
		pick := func(msg string, st int) (string, int) { return msg, st }
		switch code {
		case "InvalidAccessKeyId":
			return pick("Access Key ID 无效，请检查凭据", 400)
		case "SignatureDoesNotMatch":
			return pick("签名校验失败：Secret Access Key 或 Region 配置不正确", 400)
		case "AccessDenied", "AllAccessDisabled":
			return pick("访问被拒绝：请检查该凭据的 Bucket 权限", 403)
		case "NoSuchBucket":
			return pick("Bucket 不存在或无权限访问", 404)
		case "InvalidBucketName":
			return pick("Bucket 名称不符合规范", 400)
		case "NoSuchKey":
			return pick("对象不存在", 404)
		case "NotFound":
			return pick("Bucket 或对象不存在（也可能无权访问）", 404)
		case "AuthorizationHeaderMalformed", "PermanentRedirect":
			return pick("Endpoint 或 Region 配置不匹配，请检查连接配置", 400)
		case "RequestTimeTooSkewed":
			return pick("本机时间与存储服务时间偏差过大，请校准系统时间", 400)
		case "EntityTooLarge":
			return pick("文件过大，超出存储服务限制", 413)
		case "InvalidRequest", "InvalidArgument":
			if raw != "" {
				return raw, 400
			}
			return "请求参数无效", 400
		case "NotImplemented":
			return pick("当前对象存储服务不支持该操作", 501)
		case "MalformedXML":
			return pick("对象存储服务返回异常：请求格式不被支持", 502)
		}
		if status == 404 {
			return "Bucket 或对象不存在（也可能无权访问）", 404
		}
		if status >= 500 {
			if raw != "" {
				return "对象存储服务异常：" + raw, 502
			}
			return "对象存储服务异常", 502
		}
		if status >= 400 {
			if raw != "" {
				return raw, status
			}
			return "对象存储操作失败", status
		}
		if raw != "" {
			return raw, 502
		}
	}
	raw := err.Error()
	lower := strings.ToLower(raw)
	switch {
	case strings.Contains(lower, "connection refused"):
		return "连接被拒绝：Endpoint 端口未开放或服务未启动", 502
	case strings.Contains(lower, "no such host"), strings.Contains(lower, "getaddrinfo"), strings.Contains(lower, "server misbehaving"):
		return "无法解析 Endpoint 域名，请检查 Endpoint 地址", 502
	case strings.Contains(lower, "i/o timeout"), strings.Contains(lower, "timeout"), strings.Contains(lower, "deadline exceeded"):
		return "连接超时：Endpoint 无响应", 504
	case strings.Contains(lower, "connection reset"), strings.Contains(lower, "broken pipe"), strings.Contains(lower, "eof"):
		return "连接被远端重置，请稍后重试", 502
	case strings.Contains(lower, "certificate"), strings.Contains(lower, "tls"), strings.Contains(lower, "x509"):
		return "TLS 证书校验失败，请检查 Endpoint 或证书配置", 502
	}
	var uerr *url.Error
	if errors.As(err, &uerr) {
		if uerr.Timeout() {
			return "连接超时：Endpoint 无响应", 504
		}
	}
	var nerr net.Error
	if errors.As(err, &nerr) && nerr.Timeout() {
		return "连接超时：Endpoint 无响应", 504
	}
	if raw == "" {
		raw = "对象存储操作失败"
	}
	return raw, 502
}

// DescribeRemoteError translates SFTP / SSH errors into Chinese {message, status}.
func DescribeRemoteError(err error) (string, int) {
	if err == nil {
		return "", 0
	}
	var se *Error
	if errors.As(err, &se) {
		st := se.Status
		if st == 0 {
			st = 400
		}
		return se.Message, st
	}
	msg := err.Error()
	lower := strings.ToLower(msg)
	switch {
	case errors.Is(err, os.ErrNotExist), strings.Contains(lower, "no such file"), strings.Contains(lower, "enoent"):
		return "远程路径不存在", 404
	case errors.Is(err, os.ErrPermission), strings.Contains(lower, "permission denied"), strings.Contains(lower, "eacces"):
		return "权限不足：无法访问远程路径", 403
	case strings.Contains(msg, "主机不存在"):
		return "主机不存在", 404
	case strings.Contains(msg, "连接被拒绝"), strings.Contains(lower, "connection refused"):
		return "SSH 连接被拒绝：目标主机端口未开放", 502
	case strings.Contains(msg, "认证失败"):
		return msg, 502
	}
	if msg == "" {
		msg = "远程操作失败"
	}
	return msg, 502
}

// NormalizePrefix normalizes an object key prefix, rejecting "..".
func NormalizePrefix(input string) (string, error) {
	raw := strings.TrimSpace(strings.ReplaceAll(input, "\\", "/"))
	if strings.ContainsRune(raw, 0) {
		return "", NewError("前缀包含非法字符", 400)
	}
	if len([]rune(raw)) > 1024 {
		return "", NewError("前缀过长", 400)
	}
	parts := []string{}
	for _, seg := range strings.Split(raw, "/") {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			return "", NewError("前缀不能包含 ..", 400)
		}
		parts = append(parts, seg)
	}
	return strings.Join(parts, "/"), nil
}

// JoinKey joins a normalized prefix and relative path.
func JoinKey(prefix, rel string) string {
	p := prefix
	if norm, err := NormalizePrefix(prefix); err == nil {
		p = norm
	}
	r := strings.TrimLeft(rel, "/")
	if p == "" {
		return r
	}
	if r == "" {
		return p
	}
	return p + "/" + r
}

// BaseName returns the last path segment of an object key or path.
func BaseName(key string) string {
	clean := strings.TrimRight(key, "/")
	idx := strings.LastIndex(clean, "/")
	if idx < 0 {
		return clean
	}
	return clean[idx+1:]
}

// SanitizeFilename strips path components and rejects invalid names.
func SanitizeFilename(name string) (string, error) {
	raw := strings.ReplaceAll(name, "\\", "/")
	parts := []string{}
	for _, s := range strings.Split(raw, "/") {
		if s != "" {
			parts = append(parts, s)
		}
	}
	base := ""
	if len(parts) > 0 {
		base = parts[len(parts)-1]
	}
	base = strings.Map(func(r rune) rune {
		if r == 0 || r == '\r' || r == '\n' {
			return -1
		}
		return r
	}, base)
	base = strings.TrimSpace(base)
	if base == "" || base == "." || base == ".." {
		return "", NewError("文件名无效", 400)
	}
	if len([]byte(base)) > 255 {
		return "", NewError("文件名过长（最多 255 字节）", 400)
	}
	return base, nil
}

// ValidateObjectName validates a folder / rename name.
func ValidateObjectName(name string) (string, error) {
	value := strings.TrimSpace(name)
	if value == "" {
		return "", NewError("名称不能为空", 400)
	}
	if value == "." || value == ".." {
		return "", NewError("名称不能为 . 或 ..", 400)
	}
	if strings.ContainsAny(value, "/\\\x00") {
		return "", NewError("名称不能包含斜杠或反斜杠", 400)
	}
	if len([]byte(value)) > 255 {
		return "", NewError("名称过长（最多 255 字节）", 400)
	}
	return value, nil
}

// FormatBytesShort formats a byte count like "1.50 MB".
func FormatBytesShort(bytes int64) string {
	n := bytes
	if n < 0 {
		n = 0
	}
	if n < 1024 {
		return fmt.Sprintf("%d B", n)
	}
	units := []string{"KB", "MB", "GB", "TB"}
	v := float64(n) / 1024
	i := 0
	for v >= 1024 && i < len(units)-1 {
		v /= 1024
		i++
	}
	if v >= 100 {
		return fmt.Sprintf("%.0f %s", v, units[i])
	}
	if v >= 10 {
		return fmt.Sprintf("%.1f %s", v, units[i])
	}
	return fmt.Sprintf("%.2f %s", v, units[i])
}

// ContentDisposition builds an RFC 5987 Content-Disposition header safe for Chinese names.
func ContentDisposition(filename, disposition string) string {
	if disposition == "" {
		disposition = "attachment"
	}
	base := BaseName(filename)
	if base == "" {
		base = "download"
	}
	fallback := strings.Map(func(r rune) rune {
		if r < 0x20 || r > 0x7e || r == '"' || r == '\\' {
			return '_'
		}
		return r
	}, base)
	if fallback == "" {
		fallback = "download"
	}
	encoded := encodeRFC5987(base)
	return fmt.Sprintf(`%s; filename="%s"; filename*=UTF-8''%s`, disposition, fallback, encoded)
}

func encodeRFC5987(s string) string {
	const hex = "0123456789ABCDEF"
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '~' {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(hex[c>>4])
			b.WriteByte(hex[c&0x0f])
		}
	}
	return b.String()
}

var mimeByExt = map[string]string{
	"txt": "text/plain; charset=utf-8", "log": "text/plain; charset=utf-8", "md": "text/markdown; charset=utf-8",
	"json": "application/json; charset=utf-8", "js": "text/javascript; charset=utf-8", "mjs": "text/javascript; charset=utf-8",
	"ts": "text/plain; charset=utf-8", "css": "text/css; charset=utf-8", "html": "text/html; charset=utf-8",
	"htm": "text/html; charset=utf-8", "xml": "application/xml; charset=utf-8", "yml": "text/plain; charset=utf-8",
	"yaml": "text/plain; charset=utf-8", "csv": "text/csv; charset=utf-8", "sh": "text/x-shellscript; charset=utf-8",
	"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp",
	"svg": "image/svg+xml", "pdf": "application/pdf", "zip": "application/zip", "gz": "application/gzip",
	"tar": "application/x-tar", "mp4": "video/mp4", "mp3": "audio/mpeg", "wasm": "application/wasm",
}

// GuessMime returns a MIME type from a file extension.
func GuessMime(filename string) string {
	lower := strings.ToLower(filename)
	idx := strings.LastIndex(lower, ".")
	if idx < 0 {
		return "application/octet-stream"
	}
	ext := lower[idx+1:]
	if m, ok := mimeByExt[ext]; ok {
		return m
	}
	return "application/octet-stream"
}

// NowISO returns the current time in UTC RFC3339 with milliseconds.
func NowISO() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
}

// NormalizeRemotePath normalizes a POSIX remote path.
func NormalizeRemotePath(input, fallback string) (string, error) {
	raw := strings.ReplaceAll(input, "\\", "/")
	raw = strings.TrimSpace(raw)
	if strings.ContainsRune(raw, 0) {
		return "", NewError("路径包含非法字符", 400)
	}
	if raw == "" {
		raw = fallback
	}
	if raw == "" {
		raw = "/"
	}
	if len([]rune(raw)) > 4096 {
		return "", NewError("路径过长", 400)
	}
	if !strings.HasPrefix(raw, "/") {
		raw = "/" + raw
	}
	parts := []string{}
	for _, seg := range strings.Split(raw, "/") {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			if len(parts) > 0 {
				parts = parts[:len(parts)-1]
			}
		} else {
			parts = append(parts, seg)
		}
	}
	return "/" + strings.Join(parts, "/"), nil
}

// JoinRemote joins a remote directory and a name.
func JoinRemote(dir, name string) string {
	if dir == "" || dir == "/" {
		return "/" + name
	}
	return strings.TrimRight(dir, "/") + "/" + name
}

// ParentRemote returns the parent of a remote path.
func ParentRemote(p string) string {
	if p == "" || p == "/" {
		return "/"
	}
	clean := strings.TrimRight(p, "/")
	idx := strings.LastIndex(clean, "/")
	if idx <= 0 {
		return "/"
	}
	return clean[:idx]
}
