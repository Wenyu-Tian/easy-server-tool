package api

import (
	"archive/zip"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"path"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/sftpfs"
)

/* ---------------- GET /api/files/zip ---------------- */

const (
	zipMaxEntries = 4000
	zipMaxDepth   = 16
)

func zipModeFromEntry(typ string, perm uint32) os.FileMode {
	m := os.FileMode(perm & 0o7777)
	switch typ {
	case "dir":
		m |= os.ModeDir
	case "symlink":
		m |= os.ModeSymlink
	}
	return m
}

func (s *Server) handleFilesZip(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := q.Get("hostId")
	if err := s.filesRequireHost(hostID); err != nil {
		writeFilesErr(w, err)
		return
	}
	hostID = strings.TrimSpace(hostID)

	target, err := sftpfs.NormalizePath(q.Get("path"))
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	if target == "/" {
		writeErr(w, 400, "不能打包下载根目录，请选择具体目录")
		return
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
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, 404, "文件或目录不存在")
			return
		}
		if _, status := sftpfs.DescribeError(err); status == 404 {
			writeErr(w, 404, "文件或目录不存在")
			return
		}
		writeFilesErr(w, err)
		return
	}
	baseName := path.Base(target)
	if baseName == "" || baseName == "." || baseName == "/" {
		baseName = "archive"
	}

	var items []sftpfs.ArchiveItem
	if st.IsDir() {
		collected, cerr := sftpfs.CollectTree(cl, target, baseName, st, sftpfs.CollectOptions{MaxEntries: zipMaxEntries, MaxDepth: zipMaxDepth})
		if cerr != nil {
			writeFilesErr(w, cerr)
			return
		}
		items = collected
	} else {
		ei := sftpfs.DescribeFileInfo(st)
		items = []sftpfs.ArchiveItem{{
			Name: baseName, RemotePath: target, Type: "file", Size: ei.Size, Mtime: ei.Mtime, Mode: ei.Mode,
		}}
	}

	s.audit("file-download", "打包下载 "+target, hostID, rec.Name, map[string]any{"path": target, "zip": baseName + ".zip", "entries": len(items)})

	h := w.Header()
	h.Set("Content-Type", "application/zip")
	h.Set("Content-Disposition", sftpfs.ContentDisposition(baseName+".zip", "attachment"))
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(200)

	zw := zip.NewWriter(w)
	buf := make([]byte, 64*1024)

	for _, it := range items {
		if r.Context().Err() != nil {
			break
		}
		hdr := &zip.FileHeader{
			Name:   it.Name,
			Method: zip.Deflate,
		}
		if it.Mtime > 0 {
			hdr.Modified = time.UnixMilli(it.Mtime)
		}
		hdr.SetMode(zipModeFromEntry(it.Type, it.Mode))
		if it.Type == "dir" {
			// Directories carry no data.
			if _, werr := zw.CreateHeader(hdr); werr != nil {
				log.Printf("[files] zip dir header %s: %v", it.Name, werr)
				break
			}
			continue
		}
		if it.Type == "symlink" {
			// Store the link target as the entry body without following it.
			sw, werr := zw.CreateHeader(hdr)
			if werr != nil {
				log.Printf("[files] zip symlink header %s: %v", it.Name, werr)
				break
			}
			if _, werr := io.WriteString(sw, it.LinkTarget); werr != nil {
				log.Printf("[files] zip symlink write %s: %v", it.Name, werr)
				break
			}
			continue
		}
		f, oerr := cl.Open(it.RemotePath)
		if oerr != nil {
			log.Printf("[files] zip open %s: %v", it.RemotePath, oerr)
			continue
		}
		ew, werr := zw.CreateHeader(hdr)
		if werr != nil {
			_ = f.Close()
			log.Printf("[files] zip header %s: %v", it.Name, werr)
			break
		}
		var copyErr error
		for {
			n, rerr := f.Read(buf)
			if n > 0 {
				if _, werr := ew.Write(buf[:n]); werr != nil {
					copyErr = werr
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
				copyErr = r.Context().Err()
				break
			}
		}
		_ = f.Close()
		if copyErr != nil {
			log.Printf("[files] zip copy %s: %v", it.RemotePath, copyErr)
			if r.Context().Err() != nil {
				break
			}
			// Continue with remaining items; the entry is already partially written
			// and will be closed by zw.Close below.
		}
	}
	if err := zw.Close(); err != nil {
		log.Printf("[files] zip close: %v", err)
	}
}
