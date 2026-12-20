// Package sftpfs holds SFTP filesystem helpers used by the /api/files/* handlers:
// path normalization, name validation, permission formatting, friendly Chinese
// error translation, recursive removal, and directory tree collection for zip.
package sftpfs

import (
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"

	"github.com/pkg/sftp"
	"golang.org/x/text/collate"
	"golang.org/x/text/language"

	"github.com/nebula-console/nebula/internal/sshpkg"
)

// APIError is a user-facing error with an HTTP status code (mirrors the old
// Node FilesApiError).
type APIError struct {
	Status int
	Msg    string
}

func (e *APIError) Error() string { return e.Msg }

// NewAPIError builds an APIError.
func NewAPIError(status int, msg string) *APIError {
	return &APIError{Status: status, Msg: msg}
}

/* ---------------- path helpers ---------------- */

// NormalizePath canonicalizes a remote POSIX path: rejects NUL bytes, converts
// backslashes, collapses duplicate slashes and resolves "." / ".." segments.
// An empty input becomes "/".
func NormalizePath(input string) (string, error) {
	if strings.ContainsRune(input, '\x00') {
		return "", NewAPIError(400, "路径包含非法字符")
	}
	raw := strings.ReplaceAll(input, "\\", "/")
	raw = strings.TrimSpace(raw)
	if raw == "" {
		raw = "/"
	}
	if len(raw) > 4096 {
		return "", NewAPIError(400, "路径过长")
	}
	if !strings.HasPrefix(raw, "/") {
		raw = "/" + raw
	}
	parts := make([]string, 0, 8)
	for _, seg := range strings.Split(raw, "/") {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			if len(parts) > 0 {
				parts = parts[:len(parts)-1]
			}
			continue
		}
		parts = append(parts, seg)
	}
	return "/" + strings.Join(parts, "/"), nil
}

// ValidateName validates a single path segment (used by mkdir / rename).
func ValidateName(name string) (string, error) {
	value := strings.TrimSpace(name)
	if value == "" {
		return "", NewAPIError(400, "名称不能为空")
	}
	if value == "." || value == ".." {
		return "", NewAPIError(400, "名称不能为 . 或 ..")
	}
	if strings.ContainsAny(value, "/\\\x00") {
		return "", NewAPIError(400, "名称不能包含斜杠或反斜杠")
	}
	if len(value) > 255 {
		return "", NewAPIError(400, "名称过长（最多 255 字节）")
	}
	return value, nil
}

// Join joins a remote directory and a single entry name.
func Join(dir, name string) string {
	if dir == "/" || dir == "" {
		return "/" + name
	}
	return strings.TrimRight(dir, "/") + "/" + name
}

// Parent returns the remote parent directory of p ("/" for root / top level).
func Parent(p string) string {
	if p == "" || p == "/" {
		return "/"
	}
	trimmed := strings.TrimRight(p, "/")
	idx := strings.LastIndex(trimmed, "/")
	if idx <= 0 {
		return "/"
	}
	return trimmed[:idx]
}

/* ---------------- file info helpers ---------------- */

// EntryInfo is the wire-neutral description of a remote file entry.
type EntryInfo struct {
	Type  string // "file" | "dir" | "symlink" | "other"
	Size  int64
	Mtime int64  // unix milliseconds
	Mode  uint32 // permission bits (& 0o7777)
}

// DescribeFileInfo converts an os.FileInfo returned by pkg/sftp (or a local
// stat) into an EntryInfo.
func DescribeFileInfo(fi os.FileInfo) EntryInfo {
	var mode uint32
	if st, ok := fi.Sys().(*sftp.FileStat); ok && st != nil {
		mode = st.Mode & 0o7777
	} else {
		mode = uint32(fi.Mode().Perm())
	}
	m := fi.Mode()
	typ := "other"
	switch {
	case m&os.ModeSymlink != 0:
		typ = "symlink"
	case m.IsDir():
		typ = "dir"
	case m.IsRegular():
		typ = "file"
	}
	return EntryInfo{Type: typ, Size: fi.Size(), Mtime: fi.ModTime().UnixMilli(), Mode: mode}
}

// ModeToPermissions renders a 10-character drwxr-xr-x style permission string
// (including the leading type character).
func ModeToPermissions(mode uint32, typ string) string {
	var b strings.Builder
	b.Grow(10)
	switch typ {
	case "dir":
		b.WriteByte('d')
	case "symlink":
		b.WriteByte('l')
	default:
		b.WriteByte('-')
	}
	const chars = "rwxrwxrwx"
	for i := 0; i < 9; i++ {
		if mode&(1<<uint(8-i)) != 0 {
			b.WriteByte(chars[i])
		} else {
			b.WriteByte('-')
		}
	}
	return b.String()
}

/* ---------------- natural sorting ---------------- */

// NewCollator returns a zh-CN collator with numeric-aware, case/diacritic
// insensitive comparison (matching the old
// localeCompare(name, "zh-CN", { numeric: true, sensitivity: "base" })).
// Collators are NOT safe for concurrent use; create one per sort.
func NewCollator() *collate.Collator {
	return collate.New(language.Chinese, collate.Numeric, collate.Loose)
}

// CompareNames compares two names naturally using col.
func CompareNames(col *collate.Collator, a, b string) int {
	if c := col.CompareString(a, b); c != 0 {
		if c < 0 {
			return -1
		}
		return 1
	}
	return 0
}

/* ---------------- error translation ---------------- */

// DescribeError maps SSH/SFTP errors to a friendly Chinese message and HTTP
// status, aligned with the old Node describeSftpError().
func DescribeError(err error) (string, int) {
	if err == nil {
		return "", 200
	}
	var ae *APIError
	if errors.As(err, &ae) {
		return ae.Msg, ae.Status
	}
	msg := err.Error()
	var se *sftp.StatusError
	if errors.As(err, &se) {
		switch se.FxCode() {
		case sftp.ErrSSHFxNoSuchFile:
			return "文件或目录不存在", 404
		case sftp.ErrSSHFxPermissionDenied:
			return "权限不足：无法访问该路径", 403
		case sftp.ErrSSHFxFailure:
			return "远端操作失败（可能是目标已存在、目录非空或文件系统不支持）", 409
		case sftp.ErrSSHFxOpUnsupported:
			return "远端 SFTP 服务器不支持该操作", 501
		}
	}
	switch {
	case errors.Is(err, os.ErrNotExist), errors.Is(err, sftp.ErrSSHFxNoSuchFile):
		return "文件或目录不存在", 404
	case errors.Is(err, os.ErrPermission), errors.Is(err, sftp.ErrSSHFxPermissionDenied):
		return "权限不足：无法访问该路径", 403
	case errors.Is(err, sftp.ErrSSHFxFailure):
		return "远端操作失败（可能是目标已存在、目录非空或文件系统不支持）", 409
	case errors.Is(err, sftp.ErrSSHFxOpUnsupported):
		return "远端 SFTP 服务器不支持该操作", 501
	case errors.Is(err, sftp.ErrSSHFxConnectionLost), errors.Is(err, sftp.ErrSSHFxNoConnection):
		return "SFTP 连接已断开", 502
	}
	lower := strings.ToLower(msg)
	switch {
	case strings.Contains(msg, "主机不存在"):
		return "主机不存在", 404
	case strings.Contains(lower, "no such file"), strings.Contains(lower, "enoent"):
		return "文件或目录不存在", 404
	case strings.Contains(lower, "permission denied"), strings.Contains(lower, "eacces"):
		return "权限不足：无法访问该路径", 403
	case strings.Contains(lower, "host_not_found"):
		return "主机不存在", 404
	case strings.Contains(lower, "eof"), strings.Contains(lower, "connection lost"), strings.Contains(lower, "broken pipe"):
		return "远端连接已断开", 502
	}
	friendly := sshpkg.DescribeError(err)
	if friendly != "" {
		return friendly, 502
	}
	if msg != "" {
		return msg, 502
	}
	return "SFTP 操作失败", 502
}

/* ---------------- recursive removal ---------------- */

// RemoveTree removes a remote file, symlink or directory tree. Symlinks are
// unlinked without following them. A missing target is treated as success.
func RemoveTree(c *sftp.Client, target string) error {
	if target == "/" {
		return NewAPIError(400, "禁止删除根目录")
	}
	fi, err := c.Lstat(target)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if fi.IsDir() && fi.Mode()&os.ModeSymlink == 0 {
		list, err := c.ReadDir(target)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		for _, item := range list {
			name := item.Name()
			if name == "" || name == "." || name == ".." {
				continue
			}
			if err := RemoveTree(c, Join(target, name)); err != nil {
				return err
			}
		}
		if err := c.RemoveDirectory(target); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	}
	if err := c.Remove(target); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

/* ---------------- zip tree collection ---------------- */

// ArchiveItem is one entry of a zip archive plan.
type ArchiveItem struct {
	// Name is the path inside the archive (POSIX; directories end with "/").
	Name string
	// RemotePath is the absolute remote path.
	RemotePath string
	// Type is "file", "dir" or "symlink".
	Type string
	// Size is the logical size (0 for dirs / symlinks).
	Size int64
	// Mtime is unix milliseconds.
	Mtime int64
	// Mode is the permission bits (& 0o7777).
	Mode uint32
	// LinkTarget is the symlink target (only for Type == "symlink").
	LinkTarget string
}

// CollectOptions bounds tree traversal.
type CollectOptions struct {
	MaxEntries int
	MaxDepth   int
}

// CollectTree walks a remote directory tree WITHOUT following symlinks and
// returns the archive entries in deterministic order (directory entry first,
// then children sorted naturally). rootInfo should be the (Stat-followed)
// FileInfo of the root; children are inspected with Lstat.
func CollectTree(c *sftp.Client, target, baseName string, rootInfo os.FileInfo, opts CollectOptions) ([]ArchiveItem, error) {
	maxEntries := opts.MaxEntries
	if maxEntries <= 0 {
		maxEntries = 4000
	}
	maxDepth := opts.MaxDepth
	if maxDepth <= 0 {
		maxDepth = 16
	}
	items := make([]ArchiveItem, 0, 64)
	col := NewCollator()
	var walk func(abs, rel string, depth int, info os.FileInfo) error
	walk = func(abs, rel string, depth int, info os.FileInfo) error {
		if len(items) >= maxEntries {
			return NewAPIError(413, fmt.Sprintf("目录文件数超过 %d 个，无法打包", maxEntries))
		}
		if depth > maxDepth {
			return NewAPIError(400, "目录层级过深，无法打包")
		}
		if info == nil {
			var err error
			info, err = c.Lstat(abs)
			if err != nil {
				return err
			}
		}
		ei := DescribeFileInfo(info)
		switch ei.Type {
		case "symlink":
			link, lerr := c.ReadLink(abs)
			if lerr != nil {
				link = ""
			}
			items = append(items, ArchiveItem{
				Name: rel, RemotePath: abs, Type: "symlink", Size: 0, Mtime: ei.Mtime, Mode: ei.Mode, LinkTarget: link,
			})
			return nil
		case "dir":
			items = append(items, ArchiveItem{
				Name: strings.TrimSuffix(rel, "/") + "/", RemotePath: abs, Type: "dir", Size: 0, Mtime: ei.Mtime, Mode: ei.Mode,
			})
			list, err := c.ReadDir(abs)
			if err != nil {
				return err
			}
			names := make([]string, 0, len(list))
			for _, entry := range list {
				n := entry.Name()
				if n == "" || n == "." || n == ".." {
					continue
				}
				names = append(names, n)
			}
			sort.SliceStable(names, func(i, j int) bool {
				if cmp := CompareNames(col, names[i], names[j]); cmp != 0 {
					return cmp < 0
				}
				return names[i] < names[j]
			})
			for _, n := range names {
				if err := walk(Join(abs, n), strings.TrimSuffix(rel, "/")+"/"+n, depth+1, nil); err != nil {
					return err
				}
			}
			return nil
		case "file":
			items = append(items, ArchiveItem{
				Name: rel, RemotePath: abs, Type: "file", Size: ei.Size, Mtime: ei.Mtime, Mode: ei.Mode,
			})
			return nil
		default:
			// sockets, devices, fifos: skip
			return nil
		}
	}
	if err := walk(target, baseName, 0, rootInfo); err != nil {
		return nil, err
	}
	return items, nil
}

/* ---------------- HTTP header helpers ---------------- */

// ContentDisposition builds an RFC 5987 / RFC 6266 Content-Disposition header
// value with an ASCII fallback and UTF-8 percent-encoded filename*.
func ContentDisposition(filename, disposition string) string {
	if disposition == "" {
		disposition = "attachment"
	}
	var fb strings.Builder
	for _, r := range filename {
		if r >= 0x20 && r <= 0x7e && r != '"' && r != '\\' {
			fb.WriteRune(r)
		} else {
			fb.WriteByte('_')
		}
	}
	fallback := fb.String()
	if fallback == "" {
		fallback = "download"
	}
	// Equivalent of JS encodeURIComponent(filename).replace(/['()*]/g, %XX)
	// with uppercase hex digits.
	var enc strings.Builder
	const hex = "0123456789ABCDEF"
	for i := 0; i < len(filename); i++ {
		c := filename[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '!' || c == '~' {
			enc.WriteByte(c)
		} else {
			enc.WriteByte('%')
			enc.WriteByte(hex[c>>4])
			enc.WriteByte(hex[c&0x0f])
		}
	}
	return fmt.Sprintf(`%s; filename="%s"; filename*=UTF-8''%s`, disposition, fallback, enc.String())
}

var mimeByExt = map[string]string{
	"txt": "text/plain; charset=utf-8", "log": "text/plain; charset=utf-8", "md": "text/markdown; charset=utf-8",
	"json": "application/json; charset=utf-8", "js": "text/javascript; charset=utf-8", "mjs": "text/javascript; charset=utf-8",
	"ts": "text/plain; charset=utf-8", "tsx": "text/plain; charset=utf-8", "jsx": "text/plain; charset=utf-8",
	"css": "text/css; charset=utf-8", "html": "text/html; charset=utf-8", "xml": "application/xml; charset=utf-8",
	"yml": "text/plain; charset=utf-8", "yaml": "text/plain; charset=utf-8", "sh": "text/x-shellscript; charset=utf-8",
	"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp", "svg": "image/svg+xml",
	"pdf": "application/pdf", "zip": "application/zip", "gz": "application/gzip", "tar": "application/x-tar",
	"mp4": "video/mp4", "mp3": "audio/mpeg", "wasm": "application/wasm",
}

// GuessMime returns a MIME type inferred from the filename extension.
func GuessMime(filename string) string {
	lower := strings.ToLower(filename)
	ext := lower
	if idx := strings.LastIndex(lower, "."); idx >= 0 {
		ext = lower[idx+1:]
	}
	if v, ok := mimeByExt[ext]; ok {
		return v
	}
	return "application/octet-stream"
}
