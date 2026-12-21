package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/pkg/sftp"

	"github.com/nebula-console/nebula/internal/sftpfs"
	"github.com/nebula-console/nebula/internal/sshpkg"
	"github.com/nebula-console/nebula/internal/store"
)

/*
体验增强 —— SFTP 在线编辑 / 预览 / 权限 / 压缩解压（docs/GO-ux.md）。

接口：
  GET  /api/files/read?hostId=&path=&maxBytes=262144
  POST /api/files/write         {hostId, path, content, encoding?}
  POST /api/files/chmod         {hostId, path, mode}
  POST /api/files/compress      {hostId, paths, name?}
  POST /api/files/extract       {hostId, path, dest?}
*/

const (
	filesReadDefaultMax   = 262144             // 256 KiB
	filesReadHardMax      = 4 * 1024 * 1024    // 4 MiB
	filesWriteMaxBytes    = 2 * 1024 * 1024    // 2 MiB
	filesExtractMaxBytes  = int64(1024) << 20  // 1 GiB 压缩包上限
	filesOpsExecTimeout   = 120 * time.Second
	filesOpsMaxCompressIn = 200
)

/* ---------------- shared helpers ---------------- */

// filesResolveTarget normalizes a remote path and rejects the root directory.
func filesResolveTarget(raw, what string) (string, error) {
	if strings.TrimSpace(raw) == "" {
		return "", sftpfs.NewAPIError(400, "缺少 path 参数")
	}
	p, err := sftpfs.NormalizePath(raw)
	if err != nil {
		return "", err
	}
	if p == "/" {
		return "", sftpfs.NewAPIError(400, "不能对根目录执行"+what)
	}
	return p, nil
}

func remoteStatNotExist(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, os.ErrNotExist) {
		return true
	}
	_, status := sftpfs.DescribeError(err)
	return status == 404
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func remoteHasCommand(conn *sshpkg.Conn, name string) bool {
	res, err := conn.Exec("command -v "+name+" >/dev/null 2>&1", 10*time.Second, 1024)
	return err == nil && res.Code == 0
}

func shortRemoteErr(res sshpkg.ExecResult) string {
	msg := strings.TrimSpace(res.Stderr)
	if msg == "" {
		msg = strings.TrimSpace(res.Stdout)
	}
	if msg == "" {
		msg = fmt.Sprintf("退出码 %d", res.Code)
	}
	msg = strings.ReplaceAll(msg, "\r", "")
	lines := strings.Split(msg, "\n")
	if len(lines) > 3 {
		lines = lines[len(lines)-3:]
	}
	msg = strings.TrimSpace(strings.Join(lines, "；"))
	if len([]rune(msg)) > 300 {
		msg = string([]rune(msg)[:300]) + "…"
	}
	return msg
}

func formatModeOctal(mode uint32) string {
	return fmt.Sprintf("%03o", mode&0o7777)
}

// trimIncompleteUTF8Tail drops an incomplete UTF-8 sequence at the end of b
// (only the trailing rune can be cut when a file is read up to a byte limit).
func trimIncompleteUTF8Tail(b []byte) []byte {
	if len(b) == 0 {
		return b
	}
	start := len(b) - 1
	for start >= 0 && len(b)-start < 4 && b[start]&0xC0 == 0x80 {
		start--
	}
	if start < 0 {
		return b
	}
	if !utf8.FullRune(b[start:]) {
		return b[:start]
	}
	return b
}

/* ---------------- GET /api/files/read ---------------- */

type filesReadResponse struct {
	Path        string `json:"path"`
	Name        string `json:"name"`
	Size        int64  `json:"size"`
	Content     string `json:"content"`
	Truncated   bool   `json:"truncated"`
	Binary      bool   `json:"binary"`
	Mode        uint32 `json:"mode"`
	Permissions string `json:"permissions"`
}

func (s *Server) handleFilesRead(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := q.Get("hostId")
	if err := s.filesRequireHost(hostID); err != nil {
		writeFilesErr(w, err)
		return
	}
	hostID = strings.TrimSpace(hostID)

	target, err := filesResolveTarget(q.Get("path"), "读取操作")
	if err != nil {
		writeFilesErr(w, err)
		return
	}

	maxBytes := int64(filesReadDefaultMax)
	if raw := strings.TrimSpace(q.Get("maxBytes")); raw != "" {
		if n, perr := strconv.ParseInt(raw, 10, 64); perr == nil && n > 0 {
			maxBytes = n
		}
	}
	if maxBytes > filesReadHardMax {
		maxBytes = filesReadHardMax
	}

	conn, rec, cl, err := s.filesDial(hostID)
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	defer conn.Close()
	defer cl.Close()

	st, err := cl.Stat(target)
	if err != nil {
		if remoteStatNotExist(err) {
			writeErr(w, 404, "文件不存在或无法访问")
			return
		}
		writeFilesErr(w, err)
		return
	}
	if st.IsDir() {
		writeErr(w, 400, "目标是目录，无法作为文本读取")
		return
	}
	ei := sftpfs.DescribeFileInfo(st)
	size := ei.Size

	f, err := cl.Open(target)
	if err != nil {
		if remoteStatNotExist(err) {
			writeErr(w, 404, "文件不存在或无法访问")
			return
		}
		writeFilesErr(w, err)
		return
	}
	defer f.Close()

	data, rerr := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if rerr != nil {
		msg, status := sftpfs.DescribeError(rerr)
		writeErr(w, status, "读取文件失败："+msg)
		return
	}
	truncated := int64(len(data)) > maxBytes || size > int64(len(data))
	if int64(len(data)) > maxBytes {
		data = data[:maxBytes]
	}
	if truncated {
		data = trimIncompleteUTF8Tail(data)
	}

	binary := bytes.IndexByte(data, 0) >= 0 || !utf8.Valid(data)
	content := ""
	if !binary {
		content = string(data)
	} else {
		truncated = false
	}

	typ := "file"
	if ei.Type == "symlink" {
		typ = "file"
	}
	resp := filesReadResponse{
		Path:        target,
		Name:        path.Base(target),
		Size:        size,
		Content:     content,
		Truncated:   truncated,
		Binary:      binary,
		Mode:        ei.Mode,
		Permissions: sftpfs.ModeToPermissions(ei.Mode, typ),
	}
	_ = rec
	writeJSON(w, 200, resp)
}

/* ---------------- POST /api/files/write ---------------- */

type filesWriteInput struct {
	HostID   string `json:"hostId"`
	Path     string `json:"path"`
	Content  string `json:"content"`
	Encoding string `json:"encoding"`
}

func (s *Server) handleFilesWrite(w http.ResponseWriter, r *http.Request) {
	var in filesWriteInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if err := s.filesRequireHost(in.HostID); err != nil {
		writeFilesErr(w, err)
		return
	}
	enc := strings.ToLower(strings.TrimSpace(in.Encoding))
	if enc != "" && enc != "utf-8" && enc != "utf8" {
		writeErr(w, 400, "暂仅支持 UTF-8 编码")
		return
	}
	target, err := filesResolveTarget(in.Path, "写入操作")
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	contentBytes := []byte(in.Content)
	if len(contentBytes) > filesWriteMaxBytes {
		writeErr(w, 413, "文件内容超过 2MB 上限，请下载后使用本地编辑器修改")
		return
	}

	conn, rec, cl, err := s.filesDial(in.HostID)
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	defer conn.Close()
	defer cl.Close()

	// Follow symlinks so editing a link updates its target instead of replacing the link.
	if lst, lerr := cl.Lstat(target); lerr == nil && lst.Mode()&os.ModeSymlink != 0 {
		if rp, rerr := cl.RealPath(target); rerr == nil {
			if np, nerr := sftpfs.NormalizePath(rp); nerr == nil && np != "/" {
				target = np
			}
		}
	}

	parent := sftpfs.Parent(target)
	name := path.Base(target)
	if _, verr := sftpfs.ValidateName(name); verr != nil {
		writeFilesErr(w, verr)
		return
	}
	pst, err := cl.Stat(parent)
	if err != nil {
		if remoteStatNotExist(err) {
			writeErr(w, 404, "上级目录不存在")
			return
		}
		writeFilesErr(w, err)
		return
	}
	if !pst.IsDir() {
		writeErr(w, 400, "上级路径不是目录")
		return
	}

	mode := uint32(0o644)
	hadExisting := false
	if st, serr := cl.Stat(target); serr == nil {
		if st.IsDir() {
			writeErr(w, 400, "目标是目录，无法写入文件")
			return
		}
		hadExisting = true
		ei := sftpfs.DescribeFileInfo(st)
		if ei.Mode&0o7777 != 0 {
			mode = ei.Mode & 0o7777
		}
	} else if !remoteStatNotExist(serr) {
		writeFilesErr(w, serr)
		return
	}

	tmp := sftpfs.Join(parent, ".nebula-"+store.NewID("tmp")+".part")
	removeTmp := func() {
		_ = cl.Remove(tmp)
	}

	f, err := cl.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC)
	if err != nil {
		msg, status := sftpfs.DescribeError(err)
		writeErr(w, status, "无法创建临时文件："+msg)
		return
	}
	written, werr := 0, error(nil)
	if len(contentBytes) > 0 {
		written, werr = f.Write(contentBytes)
		if werr == nil && written != len(contentBytes) {
			werr = io.ErrShortWrite
		}
	}
	// 写入临时文件后即设置权限，rename 之后再次 chmod 作为兜底。
	if werr == nil {
		_ = f.Chmod(os.FileMode(mode))
	}
	cerr := f.Close()
	if werr == nil {
		werr = cerr
	}
	if werr != nil {
		removeTmp()
		msg, status := sftpfs.DescribeError(werr)
		if status < 400 || status >= 600 {
			status = 502
		}
		writeErr(w, status, "写入文件失败："+msg)
		return
	}
	_ = cl.Chmod(tmp, os.FileMode(mode))

	renameErr := cl.PosixRename(tmp, target)
	if renameErr != nil {
		renameErr = cl.Rename(tmp, target)
		if renameErr != nil && hadExisting {
			// 某些 SFTP 服务器不支持覆盖重命名：仅在该错误为通用失败时退化为先删后改名。
			var se *sftp.StatusError
			if errors.As(renameErr, &se) && se.FxCode() == sftp.ErrSSHFxFailure {
				if _, sterr := cl.Lstat(target); sterr == nil {
					if rerr := cl.Remove(target); rerr == nil {
						renameErr = cl.Rename(tmp, target)
					}
				}
			}
		}
	}
	if renameErr != nil {
		removeTmp()
		msg, status := sftpfs.DescribeError(renameErr)
		if status < 400 || status >= 600 {
			status = 502
		}
		writeErr(w, status, "替换目标文件失败："+msg)
		return
	}
	_ = cl.Chmod(target, os.FileMode(mode))

	s.audit("file-upload", "保存文件 "+target, in.HostID, rec.Name, map[string]any{
		"path": target, "size": len(contentBytes), "mode": formatModeOctal(mode), "action": "save",
	})
	writeJSON(w, 200, map[string]any{
		"ok":          true,
		"path":        target,
		"size":        len(contentBytes),
		"mode":        formatModeOctal(mode),
		"permissions": sftpfs.ModeToPermissions(mode, "file"),
	})
}

/* ---------------- POST /api/files/chmod ---------------- */

type filesChmodInput struct {
	HostID string          `json:"hostId"`
	Path   string          `json:"path"`
	Mode   json.RawMessage `json:"mode"`
}

// parseChmodMode accepts a 3/4 digit octal string ("755", "0644", "0o700") or a
// JSON number. Numbers whose decimal digits are all 0-7 and 3-4 digits long
// (e.g. 755, 600, 1777) are interpreted as octal digit sequences; other numbers
// (e.g. 493 == 0o755) are interpreted as raw permission bits. Range 0–07777.
func parseChmodMode(raw json.RawMessage) (uint32, string, error) {
	bad := func(msg string) (uint32, string, error) {
		return 0, "", sftpfs.NewAPIError(400, msg)
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return bad("缺少权限模式 mode")
	}
	if strings.HasPrefix(trimmed, "\"") {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return bad("权限模式格式无效")
		}
		s = strings.TrimSpace(s)
		s = strings.TrimPrefix(strings.TrimPrefix(s, "0o"), "0O")
		if len(s) < 3 || len(s) > 4 {
			return bad("权限模式无效：请使用 3–4 位八进制数字，如 755 或 0644")
		}
		for _, c := range s {
			if c < '0' || c > '7' {
				return bad("权限模式无效：只能包含 0–7 的八进制数字")
			}
		}
		v, err := strconv.ParseUint(s, 8, 32)
		if err != nil || v > 0o7777 {
			return bad("权限模式超出范围（0–07777）")
		}
		return uint32(v), formatModeOctal(uint32(v)), nil
	}
	var num json.Number
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&num); err != nil {
		return bad("权限模式格式无效")
	}
	n, err := strconv.ParseInt(num.String(), 10, 64)
	if err != nil || n < 0 {
		return bad("权限模式格式无效")
	}
	digits := num.String()
	if n < 0 {
		return bad("权限模式格式无效")
	}
	// 3–4 位且仅含 0–7 的数字（如 755 / 600 / 0644）按八进制数字序列解释；
	// 其余数字（如 493 == 0o755）按原始权限位解释。
	octalLike := len(digits) >= 3 && len(digits) <= 4
	if octalLike {
		for _, c := range digits {
			if c < '0' || c > '7' {
				octalLike = false
				break
			}
		}
	}
	if octalLike {
		v, perr := strconv.ParseUint(digits, 8, 32)
		if perr != nil || v > 0o7777 {
			return bad("权限模式超出范围（0–07777）")
		}
		return uint32(v), formatModeOctal(uint32(v)), nil
	}
	if n > 0o7777 {
		return bad("权限模式超出范围（0–07777）")
	}
	return uint32(n), formatModeOctal(uint32(n)), nil
}

func (s *Server) handleFilesChmod(w http.ResponseWriter, r *http.Request) {
	var in filesChmodInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if err := s.filesRequireHost(in.HostID); err != nil {
		writeFilesErr(w, err)
		return
	}
	target, err := filesResolveTarget(in.Path, "权限修改")
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	mode, modeStr, err := parseChmodMode(in.Mode)
	if err != nil {
		writeFilesErr(w, err)
		return
	}

	conn, rec, cl, err := s.filesDial(in.HostID)
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	defer conn.Close()
	defer cl.Close()

	st, err := cl.Stat(target)
	if err != nil {
		if remoteStatNotExist(err) {
			writeErr(w, 404, "文件或目录不存在")
			return
		}
		writeFilesErr(w, err)
		return
	}
	typ := "file"
	if st.IsDir() {
		typ = "dir"
	}
	if err := cl.Chmod(target, os.FileMode(mode)); err != nil {
		writeFilesErr(w, err)
		return
	}
	s.audit("file-chmod", "修改权限 "+target+" 为 "+modeStr, in.HostID, rec.Name, map[string]any{
		"path": target, "mode": modeStr, "modeNumeric": mode,
	})
	writeJSON(w, 200, map[string]any{
		"ok":          true,
		"path":        target,
		"mode":        modeStr,
		"modeNumeric": mode,
		"permissions": sftpfs.ModeToPermissions(mode, typ),
	})
}

/* ---------------- POST /api/files/compress ---------------- */

type filesCompressInput struct {
	HostID string   `json:"hostId"`
	Paths  []string `json:"paths"`
	Name   string   `json:"name"`
}

func (s *Server) handleFilesCompress(w http.ResponseWriter, r *http.Request) {
	var in filesCompressInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if err := s.filesRequireHost(in.HostID); err != nil {
		writeFilesErr(w, err)
		return
	}
	if len(in.Paths) == 0 {
		writeErr(w, 400, "请选择要压缩的文件或目录")
		return
	}
	if len(in.Paths) > filesOpsMaxCompressIn {
		writeErr(w, 400, fmt.Sprintf("单次最多压缩 %d 项", filesOpsMaxCompressIn))
		return
	}
	paths := make([]string, 0, len(in.Paths))
	seen := make(map[string]struct{}, len(in.Paths))
	for _, raw := range in.Paths {
		p, err := filesResolveTarget(raw, "压缩")
		if err != nil {
			writeFilesErr(w, err)
			return
		}
		if _, dup := seen[p]; dup {
			continue
		}
		seen[p] = struct{}{}
		paths = append(paths, p)
	}
	if len(paths) == 0 {
		writeErr(w, 400, "请选择要压缩的文件或目录")
		return
	}
	parent := sftpfs.Parent(paths[0])
	for _, p := range paths[1:] {
		if sftpfs.Parent(p) != parent {
			writeErr(w, 400, "所选项目必须位于同一目录下才能一起压缩")
			return
		}
	}

	// 目标名称与格式
	rawName := strings.TrimSpace(in.Name)
	if rawName == "" {
		if len(paths) == 1 {
			rawName = path.Base(paths[0]) + ".tar.gz"
		} else {
			base := path.Base(parent)
			if base == "" || base == "." || base == "/" {
				base = "archive"
			}
			rawName = base + ".tar.gz"
		}
	}
	name, nerr := sftpfs.ValidateName(rawName)
	if nerr != nil {
		writeFilesErr(w, nerr)
		return
	}
	lower := strings.ToLower(name)
	format := "tar.gz"
	switch {
	case strings.HasSuffix(lower, ".tar.gz"), strings.HasSuffix(lower, ".tgz"):
		format = "tar.gz"
	case strings.HasSuffix(lower, ".zip"):
		format = "zip"
	default:
		name += ".tar.gz"
		format = "tar.gz"
	}
	outPath := sftpfs.Join(parent, name)

	conn, rec, cl, err := s.filesDial(in.HostID)
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	defer conn.Close()
	defer cl.Close()

	pst, err := cl.Stat(parent)
	if err != nil {
		if remoteStatNotExist(err) {
			writeErr(w, 404, "所在目录不存在")
			return
		}
		writeFilesErr(w, err)
		return
	}
	if !pst.IsDir() {
		writeErr(w, 400, "所选项目不在目录中")
		return
	}
	basenames := make([]string, 0, len(paths))
	for _, p := range paths {
		if _, serr := cl.Lstat(p); serr != nil {
			if remoteStatNotExist(serr) {
				writeErr(w, 404, "文件或目录不存在："+p)
				return
			}
			writeFilesErr(w, serr)
			return
		}
		basenames = append(basenames, path.Base(p))
	}
	if _, oerr := cl.Lstat(outPath); oerr == nil {
		writeErr(w, 409, "「"+name+"」已存在，请换一个名称")
		return
	} else if !remoteStatNotExist(oerr) {
		writeFilesErr(w, oerr)
		return
	}

	var cmd string
	if format == "zip" {
		if !remoteHasCommand(conn, "zip") {
			writeErr(w, 400, "远端未安装 zip 命令，无法创建 .zip 压缩包")
			return
		}
		args := make([]string, 0, len(basenames))
		for _, b := range basenames {
			args = append(args, shellQuote("./"+b))
		}
		cmd = "cd " + shellQuote(parent) + " && zip -r -q " + shellQuote(outPath) + " " + strings.Join(args, " ")
	} else {
		if !remoteHasCommand(conn, "tar") {
			writeErr(w, 400, "远端未安装 tar 命令，无法创建 .tar.gz 压缩包")
			return
		}
		if !remoteHasCommand(conn, "gzip") {
			writeErr(w, 400, "远端未安装 gzip 命令，无法创建 .tar.gz 压缩包，可改用 .zip")
			return
		}
		args := make([]string, 0, len(basenames))
		for _, b := range basenames {
			args = append(args, shellQuote(b))
		}
		cmd = "tar -czf " + shellQuote(outPath) + " -C " + shellQuote(parent) + " -- " + strings.Join(args, " ")
	}

	res, err := conn.Exec(cmd, filesOpsExecTimeout, 256*1024)
	if err != nil {
		writeErr(w, 502, "压缩失败："+sshpkg.DescribeError(err))
		return
	}
	if res.Code != 0 {
		_ = cl.Remove(outPath)
		writeErr(w, 502, "压缩失败："+shortRemoteErr(res))
		return
	}
	st, err := cl.Stat(outPath)
	if err != nil {
		writeErr(w, 502, "压缩命令已执行，但未生成压缩包："+shortRemoteErr(res))
		return
	}
	s.audit("file-compress", "压缩 "+strconv.Itoa(len(paths))+" 项为 "+outPath, in.HostID, rec.Name, map[string]any{
		"path": outPath, "sources": paths, "size": st.Size(), "format": format,
	})
	writeJSON(w, 200, map[string]any{
		"ok":     true,
		"path":   outPath,
		"name":   name,
		"size":   st.Size(),
		"format": format,
	})
}

/* ---------------- POST /api/files/extract ---------------- */

type filesExtractInput struct {
	HostID string `json:"hostId"`
	Path   string `json:"path"`
	Dest   string `json:"dest"`
}

type extractFormat struct {
	id    string // zip | tar.gz | tar | tar.bz2 | tar.xz
	label string
	sfx   string
	list  string // command prefix for listing entries
}

func detectExtractFormat(name string) (extractFormat, bool) {
	lower := strings.ToLower(name)
	switch {
	case strings.HasSuffix(lower, ".zip"):
		return extractFormat{id: "zip", label: "ZIP", sfx: ".zip", list: "unzip -Z1"}, true
	case strings.HasSuffix(lower, ".tar.gz"), strings.HasSuffix(lower, ".tgz"):
		sfx := ".tar.gz"
		if strings.HasSuffix(lower, ".tgz") {
			sfx = ".tgz"
		}
		return extractFormat{id: "tar.gz", label: "TAR.GZ", sfx: sfx, list: "tar -tzf"}, true
	case strings.HasSuffix(lower, ".tar"):
		return extractFormat{id: "tar", label: "TAR", sfx: ".tar", list: "tar -tf"}, true
	case strings.HasSuffix(lower, ".tar.bz2"), strings.HasSuffix(lower, ".tbz2"), strings.HasSuffix(lower, ".tbz"):
		sfx := ".tar.bz2"
		for _, s := range []string{".tbz2", ".tbz", ".tar.bz2"} {
			if strings.HasSuffix(lower, s) {
				sfx = s
				break
			}
		}
		return extractFormat{id: "tar.bz2", label: "TAR.BZ2", sfx: sfx, list: "tar -tjf"}, true
	case strings.HasSuffix(lower, ".tar.xz"), strings.HasSuffix(lower, ".txz"):
		sfx := ".tar.xz"
		if strings.HasSuffix(lower, ".txz") {
			sfx = ".txz"
		}
		return extractFormat{id: "tar.xz", label: "TAR.XZ", sfx: sfx, list: "tar -tJf"}, true
	}
	return extractFormat{}, false
}

func defaultExtractDest(archive string, f extractFormat) string {
	parent := sftpfs.Parent(archive)
	base := path.Base(archive)
	lower := strings.ToLower(base)
	if strings.HasSuffix(lower, f.sfx) {
		base = base[:len(base)-len(f.sfx)]
	} else if idx := strings.LastIndex(base, "."); idx > 0 {
		base = base[:idx]
	}
	base = strings.TrimSpace(base)
	if base == "" || base == "." || base == ".." || base == "/" {
		base = "extracted"
	}
	return sftpfs.Join(parent, base)
}

// unsafeArchiveEntry reports whether an archive entry could escape the
// extraction directory (absolute path or ".." traversal components).
func unsafeArchiveEntry(name string) bool {
	n := strings.TrimSpace(strings.ReplaceAll(name, "\\", "/"))
	if n == "" {
		return true
	}
	if strings.HasPrefix(n, "/") {
		return true
	}
	if len(n) >= 2 && n[1] == ':' {
		return true
	}
	for _, seg := range strings.Split(n, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func (s *Server) handleFilesExtract(w http.ResponseWriter, r *http.Request) {
	var in filesExtractInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if err := s.filesRequireHost(in.HostID); err != nil {
		writeFilesErr(w, err)
		return
	}
	archive, err := filesResolveTarget(in.Path, "解压")
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	format, ok := detectExtractFormat(archive)
	if !ok {
		writeErr(w, 400, "仅支持解压 .zip / .tar.gz / .tgz / .tar / .tar.bz2 / .tar.xz 格式的压缩包")
		return
	}

	var dest string
	if strings.TrimSpace(in.Dest) == "" {
		dest = defaultExtractDest(archive, format)
	} else {
		dest, err = filesResolveTarget(in.Dest, "解压")
		if err != nil {
			writeFilesErr(w, err)
			return
		}
	}
	if dest == archive {
		writeErr(w, 400, "解压目标不能与压缩包本身相同")
		return
	}
	if strings.HasPrefix(dest+"/", archive+"/") || strings.HasPrefix(archive+"/", dest+"/") {
		writeErr(w, 400, "解压目标与压缩包路径冲突，请选择其它目录")
		return
	}

	conn, rec, cl, err := s.filesDial(in.HostID)
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	defer conn.Close()
	defer cl.Close()

	st, err := cl.Stat(archive)
	if err != nil {
		if remoteStatNotExist(err) {
			writeErr(w, 404, "压缩包不存在或无法访问")
			return
		}
		writeFilesErr(w, err)
		return
	}
	if st.IsDir() {
		writeErr(w, 400, "目标是目录，不是压缩包")
		return
	}
	if st.Size() > filesExtractMaxBytes {
		writeErr(w, 413, "压缩包超过 1GB 上限，无法在线解压，请登录终端后手动解压")
		return
	}

	// 检查解压工具
	needTools := []string{"tar"}
	switch format.id {
	case "zip":
		needTools = []string{"unzip"}
	case "tar.gz":
		needTools = []string{"tar", "gzip"}
	case "tar.bz2":
		needTools = []string{"tar", "bzip2"}
	case "tar.xz":
		needTools = []string{"tar", "xz"}
	}
	for _, tool := range needTools {
		if !remoteHasCommand(conn, tool) {
			writeErr(w, 400, "远端未安装 "+tool+" 命令，无法解压 "+format.label+" 压缩包")
			return
		}
	}

	// 检查目标目录：不存在则创建；存在必须是目录
	if dst, derr := cl.Stat(dest); derr == nil {
		if !dst.IsDir() {
			writeErr(w, 400, "解压目标已存在且不是目录")
			return
		}
	} else if remoteStatNotExist(derr) {
		// 用 ssh mkdir -p 兼容多级不存在的路径
		mk := "mkdir -p " + shellQuote(dest)
		mres, merr := conn.Exec(mk, 15*time.Second, 64*1024)
		if merr != nil || mres.Code != 0 {
			msg := ""
			if merr != nil {
				msg = sshpkg.DescribeError(merr)
			} else {
				msg = shortRemoteErr(mres)
			}
			writeErr(w, 502, "无法创建解压目标目录："+msg)
			return
		}
	} else {
		writeFilesErr(w, derr)
		return
	}

	// 路径穿越防护：先列出条目，拒绝绝对路径或包含 .. 的条目
	listCmd := format.list + " " + shellQuote(archive)
	lres, lerr := conn.Exec(listCmd, 60*time.Second, 8*1024*1024)
	if lerr != nil || lres.Code != 0 {
		msg := ""
		if lerr != nil {
			msg = sshpkg.DescribeError(lerr)
		} else {
			msg = shortRemoteErr(lres)
		}
		writeErr(w, 502, "无法读取压缩包目录："+msg)
		return
	}
	if len(lres.Stdout) >= 8*1024*1024 {
		writeErr(w, 413, "压缩包条目过多，无法在线校验，请登录终端后手动解压")
		return
	}
	for _, line := range strings.Split(lres.Stdout, "\n") {
		entry := strings.TrimRight(line, "\r")
		if strings.TrimSpace(entry) == "" {
			continue
		}
		if unsafeArchiveEntry(entry) {
			writeErr(w, 400, "压缩包包含不安全的路径（绝对路径或路径穿越），已拒绝解压")
			return
		}
	}

	var cmd string
	switch format.id {
	case "zip":
		cmd = "unzip -o -q " + shellQuote(archive) + " -d " + shellQuote(dest)
	case "tar.gz":
		cmd = "tar -xzf " + shellQuote(archive) + " -C " + shellQuote(dest) + " --no-same-owner"
	case "tar":
		cmd = "tar -xf " + shellQuote(archive) + " -C " + shellQuote(dest) + " --no-same-owner"
	case "tar.bz2":
		cmd = "tar -xjf " + shellQuote(archive) + " -C " + shellQuote(dest) + " --no-same-owner"
	case "tar.xz":
		cmd = "tar -xJf " + shellQuote(archive) + " -C " + shellQuote(dest) + " --no-same-owner"
	}
	res, err := conn.Exec(cmd, filesOpsExecTimeout, 256*1024)
	if err != nil {
		writeErr(w, 502, "解压失败："+sshpkg.DescribeError(err))
		return
	}
	if res.Code != 0 {
		writeErr(w, 502, "解压失败："+shortRemoteErr(res))
		return
	}
	s.audit("file-extract", "解压 "+archive+" 到 "+dest, in.HostID, rec.Name, map[string]any{
		"path": archive, "dest": dest, "format": format.id,
	})
	writeJSON(w, 200, map[string]any{
		"ok":     true,
		"dest":   dest,
		"format": format.id,
		"path":   archive,
	})
}

/* ---------------- POST /api/files/copy ---------------- */

type filesCopyInput struct {
	HostID  string   `json:"hostId"`
	Paths   []string `json:"paths"`
	DestDir string   `json:"destDir"`
}

type filesCopyFailure struct {
	Path  string `json:"path"`
	Error string `json:"error"`
}

// copySFTPTree copies a remote file/symlink/directory into dest (which must not exist).
func copySFTPTree(cl *sftp.Client, src, dest string, depth int) error {
	if depth > 32 {
		return sftpfs.NewAPIError(400, "目录层级过深，无法复制")
	}
	fi, err := cl.Lstat(src)
	if err != nil {
		return err
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		link, lerr := cl.ReadLink(src)
		if lerr != nil {
			return lerr
		}
		return cl.Symlink(link, dest)
	}
	ei := sftpfs.DescribeFileInfo(fi)
	if fi.IsDir() {
		if err := cl.Mkdir(dest); err != nil {
			return err
		}
		list, rerr := cl.ReadDir(src)
		if rerr != nil {
			return rerr
		}
		for _, item := range list {
			name := item.Name()
			if name == "" || name == "." || name == ".." {
				continue
			}
			if cerr := copySFTPTree(cl, sftpfs.Join(src, name), sftpfs.Join(dest, name), depth+1); cerr != nil {
				return cerr
			}
		}
		if ei.Mode&0o7777 != 0 {
			_ = cl.Chmod(dest, os.FileMode(ei.Mode&0o7777))
		}
		return nil
	}
	in, err := cl.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := cl.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_TRUNC)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = cl.Remove(dest)
		return err
	}
	if err := out.Close(); err != nil {
		_ = cl.Remove(dest)
		return err
	}
	if ei.Mode&0o7777 != 0 {
		_ = cl.Chmod(dest, os.FileMode(ei.Mode&0o7777))
	}
	return nil
}

func (s *Server) handleFilesCopy(w http.ResponseWriter, r *http.Request) {
	var in filesCopyInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if err := s.filesRequireHost(in.HostID); err != nil {
		writeFilesErr(w, err)
		return
	}
	if len(in.Paths) == 0 {
		writeErr(w, 400, "请选择要复制的文件或目录")
		return
	}
	if len(in.Paths) > 100 {
		writeErr(w, 400, "单次最多复制 100 项")
		return
	}
	if strings.TrimSpace(in.DestDir) == "" {
		writeErr(w, 400, "缺少目标目录 destDir")
		return
	}
	destDir, err := sftpfs.NormalizePath(in.DestDir)
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	srcs := make([]string, 0, len(in.Paths))
	for _, raw := range in.Paths {
		p, perr := filesResolveTarget(raw, "复制")
		if perr != nil {
			writeFilesErr(w, perr)
			return
		}
		srcs = append(srcs, p)
	}

	conn, rec, cl, err := s.filesDial(in.HostID)
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	defer conn.Close()
	defer cl.Close()

	dst, err := cl.Stat(destDir)
	if err != nil {
		if remoteStatNotExist(err) {
			writeErr(w, 404, "目标目录不存在")
			return
		}
		writeFilesErr(w, err)
		return
	}
	if !dst.IsDir() {
		writeErr(w, 400, "目标路径不是目录")
		return
	}

	copied := 0
	failed := make([]filesCopyFailure, 0)
	for _, src := range srcs {
		if _, serr := cl.Lstat(src); serr != nil {
			if remoteStatNotExist(serr) {
				failed = append(failed, filesCopyFailure{Path: src, Error: "源文件或目录不存在"})
				continue
			}
			msg, _ := sftpfs.DescribeError(serr)
			failed = append(failed, filesCopyFailure{Path: src, Error: msg})
			continue
		}
		target := sftpfs.Join(destDir, path.Base(src))
		if target == src || strings.HasPrefix(target+"/", src+"/") {
			failed = append(failed, filesCopyFailure{Path: src, Error: "不能复制到自身或其子目录"})
			continue
		}
		if _, lerr := cl.Lstat(target); lerr == nil {
			if rerr := sftpfs.RemoveTree(cl, target); rerr != nil {
				msg, _ := sftpfs.DescribeError(rerr)
				failed = append(failed, filesCopyFailure{Path: src, Error: msg})
				continue
			}
		}
		if cerr := copySFTPTree(cl, src, target, 0); cerr != nil {
			msg, _ := sftpfs.DescribeError(cerr)
			if msg == "" {
				msg = "复制失败"
			}
			failed = append(failed, filesCopyFailure{Path: src, Error: msg})
			continue
		}
		copied++
	}
	if copied > 0 {
		s.audit("file-upload", "复制 "+strconv.Itoa(copied)+" 项到 "+destDir, in.HostID, rec.Name, map[string]any{
			"destDir": destDir, "count": copied, "sources": srcs, "action": "copy",
		})
	}
	if copied == 0 && len(failed) > 0 {
		writeErr(w, 502, "复制失败："+failed[0].Error)
		return
	}
	writeJSON(w, 200, map[string]any{"ok": len(failed) == 0, "copied": copied, "failed": failed})
}
