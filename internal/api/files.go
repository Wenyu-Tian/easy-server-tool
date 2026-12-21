package api

import (
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"path"
	"sort"
	"strings"
	"time"

	"github.com/pkg/sftp"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/obs"
	"github.com/nebula-console/nebula/internal/sftpfs"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

/*
SFTP file management API (replaces the old Next.js /api/files/* routes).
Contract: docs/INTEGRATION-B.md §1 and docs/GO-files.md.
*/

const filesDialTimeout = 15 * time.Second

/* ---------------- shared helpers ---------------- */

// filesRequireHost validates that hostId is present and refers to a known host.
func (s *Server) filesRequireHost(hostID string) error {
	id := strings.TrimSpace(hostID)
	if id == "" {
		return sftpfs.NewAPIError(400, "缺少 hostId 参数")
	}
	h, err := s.DB.GetHostPublic(id)
	if err != nil {
		return sftpfs.NewAPIError(500, "读取主机信息失败")
	}
	if h == nil {
		return sftpfs.NewAPIError(404, "主机不存在")
	}
	return nil
}

// filesDial opens an SSH connection and an SFTP subsystem for hostID. The
// caller owns closing both (conn.Close() also closes the SFTP channel).
func (s *Server) filesDial(hostID string) (*sshpkg.Conn, *models.HostRecord, *sftp.Client, error) {
	id := strings.TrimSpace(hostID)
	if err := s.filesRequireHost(id); err != nil {
		return nil, nil, nil, err
	}
	conn, rec, err := s.dialHost(id, filesDialTimeout)
	if err != nil {
		msg, status := sftpfs.DescribeError(err)
		return nil, rec, nil, sftpfs.NewAPIError(status, msg)
	}
	cl, err := conn.SFTP()
	if err != nil {
		_ = conn.Close()
		msg, status := sftpfs.DescribeError(err)
		return nil, rec, nil, sftpfs.NewAPIError(status, "无法启动 SFTP 子系统："+msg)
	}
	return conn, rec, cl, nil
}

// writeFilesErr maps an error to the unified { error } JSON response.
func writeFilesErr(w http.ResponseWriter, err error) {
	if err == nil {
		return
	}
	msg, status := sftpfs.DescribeError(err)
	if status < 400 || status >= 600 {
		status = 500
	}
	writeErr(w, status, msg)
}

/* ---------------- GET /api/files/list ---------------- */

type filesListEntry struct {
	Name        string `json:"name"`
	Path        string `json:"path"`
	Type        string `json:"type"`
	Size        int64  `json:"size"`
	Mtime       int64  `json:"mtime"`
	Mode        uint32 `json:"mode"`
	Permissions string `json:"permissions"`
	IsHidden    bool   `json:"isHidden"`
	Target      string `json:"target,omitempty"`
}

type filesListResponse struct {
	HostID   string           `json:"hostId"`
	HostName string           `json:"hostName"`
	Path     string           `json:"path"`
	Parent   string           `json:"parent"`
	Home     string           `json:"home"`
	IsRoot   bool             `json:"isRoot"`
	Entries  []filesListEntry `json:"entries"`
	Total    int              `json:"total"`
}

func (s *Server) handleFilesList(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	hostID := q.Get("hostId")
	if err := s.filesRequireHost(hostID); err != nil {
		writeFilesErr(w, err)
		return
	}
	hostID = strings.TrimSpace(hostID)
	hostPub, _ := s.DB.GetHostPublic(hostID)
	hostName := ""
	if hostPub != nil {
		hostName = hostPub.Name
	}
	rawPath := q.Get("path")
	showHiddenVal := q.Get("showHidden")
	showHidden := showHiddenVal != "0" && showHiddenVal != "false"

	// File listing is a short-lived operation: borrow a pooled SSH connection
	// and open a temporary SFTP session (channel) on it.
	var resp filesListResponse
	err := s.WithHostSSH(hostID, filesDialTimeout, func(conn *sshpkg.Conn) error {
		obs.IncSFTPOp("list")
		cl, serr := conn.SFTP()
		if serr != nil {
			msg, status := sftpfs.DescribeError(serr)
			return sftpfs.NewAPIError(status, "无法启动 SFTP 子系统："+msg)
		}
		defer cl.Close()

		home := ""
		if real, rerr := cl.RealPath("."); rerr == nil {
			if p, perr := sftpfs.NormalizePath(real); perr == nil {
				home = p
			}
		}

		var target string
		switch {
		case rawPath == "" || rawPath == "." || rawPath == "~":
			if home != "" {
				target = home
			} else {
				target = "/"
			}
		case strings.HasPrefix(rawPath, "~/"):
			h := home
			if h == "" {
				h = "/"
			}
			var nerr error
			target, nerr = sftpfs.NormalizePath(sftpfs.Join(h, rawPath[2:]))
			if nerr != nil {
				return nerr
			}
		default:
			var nerr error
			target, nerr = sftpfs.NormalizePath(rawPath)
			if nerr != nil {
				return nerr
			}
		}

		st, serr2 := cl.Stat(target)
		if serr2 != nil {
			return serr2
		}
		if !st.IsDir() {
			return sftpfs.NewAPIError(400, "目标路径不是目录")
		}

		list, rerr := cl.ReadDir(target)
		if rerr != nil {
			return rerr
		}

		entries := make([]filesListEntry, 0, len(list))
		for _, item := range list {
			name := item.Name()
			if name == "" || name == "." || name == ".." {
				continue
			}
			if len(name) > 1024 {
				continue
			}
			ei := sftpfs.DescribeFileInfo(item)
			entries = append(entries, filesListEntry{
				Name:        name,
				Path:        sftpfs.Join(target, name),
				Type:        ei.Type,
				Size:        ei.Size,
				Mtime:       ei.Mtime,
				Mode:        ei.Mode,
				Permissions: sftpfs.ModeToPermissions(ei.Mode, ei.Type),
				IsHidden:    strings.HasPrefix(name, "."),
			})
		}

		// Enrich up to the first 40 symbolic links with their target and (followed)
		// stat information. Failures keep the original lstat values.
		enriched := 0
		for i := range entries {
			if entries[i].Type != "symlink" {
				continue
			}
			if enriched >= 40 {
				break
			}
			enriched++
			link, lerr := cl.ReadLink(entries[i].Path)
			if lerr != nil {
				continue
			}
			entries[i].Target = link
			tst, serr3 := cl.Stat(entries[i].Path)
			if serr3 != nil {
				continue
			}
			tei := sftpfs.DescribeFileInfo(tst)
			typ := "file"
			if tst.IsDir() {
				typ = "dir"
			}
			entries[i].Size = tei.Size
			entries[i].Mtime = tei.Mtime
			entries[i].Mode = tei.Mode
			entries[i].Permissions = sftpfs.ModeToPermissions(tei.Mode, typ)
		}

		col := sftpfs.NewCollator()
		sort.SliceStable(entries, func(i, j int) bool {
			a, b := entries[i], entries[j]
			aDir := a.Type == "dir"
			bDir := b.Type == "dir"
			if aDir != bDir {
				return aDir
			}
			return sftpfs.CompareNames(col, a.Name, b.Name) < 0
		})

		total := len(entries)
		if !showHidden {
			visible := make([]filesListEntry, 0, len(entries))
			for _, e := range entries {
				if !e.IsHidden {
					visible = append(visible, e)
				}
			}
			entries = visible
		}
		homeOut := home
		if homeOut == "" {
			homeOut = "/"
		}
		resp = filesListResponse{
			HostID:   hostID,
			HostName: hostName,
			Path:     target,
			Parent:   sftpfs.Parent(target),
			Home:     homeOut,
			IsRoot:   target == "/",
			Entries:  entries,
			Total:    total,
		}
		return nil
	})
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, 404, "目录不存在")
			return
		}
		writeFilesErr(w, err)
		return
	}
	writeJSON(w, 200, resp)
}

/* ---------------- GET /api/files/download ---------------- */

func (s *Server) handleFilesDownload(w http.ResponseWriter, r *http.Request) {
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
		writeErr(w, 400, "不能下载根目录")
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
			writeErr(w, 404, "文件不存在或无法访问")
			return
		}
		writeFilesErr(w, err)
		return
	}
	if st.IsDir() {
		writeErr(w, 400, "目标是目录，请使用“打包下载 (zip)”")
		return
	}

	filename := path.Base(target)
	if filename == "" || filename == "." || filename == "/" {
		filename = "download"
	}
	f, err := cl.Open(target)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, 404, "文件不存在或无法访问")
			return
		}
		writeFilesErr(w, err)
		return
	}
	defer f.Close()

	inline := false
	switch strings.ToLower(strings.TrimSpace(q.Get("inline"))) {
	case "1", "true", "yes":
		inline = true
	}
	disposition := "attachment"
	if inline {
		disposition = "inline"
	}

	s.audit("file-download", "下载文件 "+target, hostID, rec.Name, map[string]any{"path": target, "size": st.Size()})

	h := w.Header()
	h.Set("Content-Type", sftpfs.GuessMime(filename))
	h.Set("Content-Disposition", sftpfs.ContentDisposition(filename, disposition))
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(200)

	buf := make([]byte, 64*1024)
	for {
		n, rerr := f.Read(buf)
		if n > 0 {
			if _, werr := w.Write(buf[:n]); werr != nil {
				return
			}
		}
		if rerr == io.EOF {
			return
		}
		if rerr != nil {
			log.Printf("[files] download stream error for %s: %v", target, rerr)
			return
		}
	}
}
