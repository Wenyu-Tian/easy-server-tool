package api

import (
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"strconv"
	"strings"

	"github.com/nebula-console/nebula/internal/sftpfs"
)

/* ---------------- POST /api/files/upload ---------------- */

type filesUploadItem struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	Size  int64  `json:"size"`
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

type filesUploaded struct {
	Name string `json:"name"`
	Path string `json:"path"`
	Size int64  `json:"size"`
}

type filesUploadFailed struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	Error string `json:"error"`
}

// partFilename extracts (isFile, filename) from a multipart part's
// Content-Disposition header. It parses the raw header (rather than relying on
// multipart.Part.FileName, which calls filepath.Base) so backslash-separated
// paths can be stripped to their basename as well.
func partFilename(partHeader string) (bool, string) {
	if partHeader == "" {
		return false, ""
	}
	_, params, err := mime.ParseMediaType(partHeader)
	if err != nil {
		return false, ""
	}
	fn, ok := params["filename"]
	if !ok {
		return false, ""
	}
	return true, fn
}

func baseNameOf(filename string) string {
	clean := strings.ReplaceAll(filename, "\\", "/")
	if idx := strings.LastIndex(clean, "/"); idx >= 0 {
		return clean[idx+1:]
	}
	return clean
}

func (s *Server) handleFilesUpload(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := q.Get("hostId")
	if strings.TrimSpace(hostID) == "" {
		hostID = r.Header.Get("x-host-id")
	}
	if err := s.filesRequireHost(hostID); err != nil {
		writeFilesErr(w, err)
		return
	}
	hostID = strings.TrimSpace(hostID)

	dirParam := q.Get("path")
	if strings.TrimSpace(dirParam) == "" {
		dirParam = "/"
	}
	destDir, err := sftpfs.NormalizePath(dirParam)
	if err != nil {
		writeFilesErr(w, err)
		return
	}

	ct := r.Header.Get("Content-Type")
	mediaType, _, perr := mime.ParseMediaType(ct)
	if perr != nil || !strings.EqualFold(mediaType, "multipart/form-data") {
		writeErr(w, 400, "请求必须是 multipart/form-data 格式")
		return
	}
	if r.Body == nil {
		writeErr(w, 400, "请求体为空")
		return
	}
	mr, err := r.MultipartReader()
	if err != nil {
		writeErr(w, 400, "请求必须是 multipart/form-data 格式")
		return
	}

	conn, rec, cl, err := s.filesDial(hostID)
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	defer conn.Close()
	defer cl.Close()

	// Confirm the destination directory exists and is a directory.
	dst, err := cl.Stat(destDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, 404, "目标目录不存在")
			return
		}
		if _, status := sftpfs.DescribeError(err); status == 404 {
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

	results := make([]filesUploadItem, 0, 4)
	fileCount := 0
	buf := make([]byte, 128*1024)

	recordFailure := func(filename string, cause error) {
		base := baseNameOf(filename)
		msg, _ := sftpfs.DescribeError(cause)
		if msg == "" {
			if cause != nil {
				msg = cause.Error()
			} else {
				msg = "上传失败"
			}
		}
		results = append(results, filesUploadItem{
			Name: base, Path: sftpfs.Join(destDir, base), Size: 0, OK: false, Error: msg,
		})
	}

	for {
		if r.Context().Err() != nil {
			break
		}
		part, nerr := mr.NextPart()
		if nerr != nil {
			if msg, tooBig := isBodyTooLarge(nerr); tooBig {
				writeErr(w, 413, msg)
				return
			}
			if !errors.Is(nerr, io.EOF) {
				// Malformed / truncated multipart body.
				recordFailure("未知文件", errors.New("上传中断：请求体不完整"))
			}
			break
		}
		hasFile, rawFilename := partFilename(part.Header.Get("Content-Disposition"))
		if !hasFile {
			// Regular form field: drain and ignore.
			_, _ = io.Copy(io.Discard, part)
			_ = part.Close()
			continue
		}
		fileCount++
		base := baseNameOf(rawFilename)
		name, verr := sftpfs.ValidateName(base)
		if verr != nil {
			_, _ = io.Copy(io.Discard, part)
			_ = part.Close()
			results = append(results, filesUploadItem{
				Name: base, Path: sftpfs.Join(destDir, base), Size: 0, OK: false, Error: verr.Error(),
			})
			continue
		}
		remotePath := sftpfs.Join(destDir, name)
		f, oerr := cl.OpenFile(remotePath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC)
		if oerr != nil {
			_, _ = io.Copy(io.Discard, part)
			_ = part.Close()
			recordFailure(rawFilename, oerr)
			continue
		}
		// Best-effort: align new file permissions with the old Node behaviour (0644).
		_ = f.Chmod(0o644)

		var size int64
		var copyErr error
		for {
			n, rerr := part.Read(buf)
			if n > 0 {
				written, werr := f.Write(buf[:n])
				size += int64(written)
				if werr != nil {
					copyErr = werr
					break
				}
				if written != n {
					copyErr = io.ErrShortWrite
					break
				}
			}
			if rerr == io.EOF {
				break
			}
			if rerr != nil {
				copyErr = rerr
				break
			}
			if r.Context().Err() != nil {
				copyErr = errors.New("上传已取消")
				break
			}
		}
		_ = part.Close()
		if copyErr == nil {
			if cerr := f.Close(); cerr != nil {
				copyErr = cerr
			}
		}
		if copyErr != nil {
			_ = f.Close()
			_ = cl.Remove(remotePath)
			if msg, tooBig := isBodyTooLarge(copyErr); tooBig {
				writeErr(w, 413, msg)
				return
			}
			msg, _ := sftpfs.DescribeError(copyErr)
			if msg == "" {
				msg = copyErr.Error()
			}
			results = append(results, filesUploadItem{
				Name: name, Path: remotePath, Size: 0, OK: false, Error: msg,
			})
			continue
		}
		results = append(results, filesUploadItem{
			Name: name, Path: remotePath, Size: size, OK: true,
		})
	}

	if fileCount == 0 {
		writeErr(w, 400, "没有找到上传的文件字段")
		return
	}

	uploaded := make([]filesUploaded, 0, len(results))
	failed := make([]filesUploadFailed, 0)
	for _, res := range results {
		if res.OK {
			uploaded = append(uploaded, filesUploaded{Name: res.Name, Path: res.Path, Size: res.Size})
		} else {
			msg := res.Error
			if msg == "" {
				msg = "上传失败"
			}
			failed = append(failed, filesUploadFailed{Name: res.Name, Path: res.Path, Error: msg})
		}
	}

	if len(uploaded) == 0 && len(failed) > 0 {
		writeErr(w, 502, "上传失败："+failed[0].Error)
		return
	}

	for _, r := range uploaded {
		s.audit("file-upload", "上传文件 "+r.Name+" 到 "+destDir+"（"+strconv.FormatInt(r.Size, 10)+" 字节）", hostID, rec.Name, map[string]any{"path": r.Path, "size": r.Size})
	}

	status := 201
	if len(failed) > 0 {
		status = 207
	}
	writeJSON(w, status, map[string]any{
		"ok":       len(failed) == 0,
		"count":    len(uploaded),
		"uploaded": uploaded,
		"failed":   failed,
		"results":  results,
	})
}
