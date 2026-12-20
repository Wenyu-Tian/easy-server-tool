package api

import (
	"errors"
	"net/http"
	"os"
	"strings"

	"github.com/nebula-console/nebula/internal/sftpfs"
)

/* ---------------- POST /api/files/mkdir ---------------- */

type filesMkdirInput struct {
	HostID string `json:"hostId"`
	Path   string `json:"path"`
	Name   string `json:"name"`
}

func (s *Server) handleFilesMkdir(w http.ResponseWriter, r *http.Request) {
	var in filesMkdirInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if err := s.filesRequireHost(in.HostID); err != nil {
		writeFilesErr(w, err)
		return
	}
	parentRaw := in.Path
	if strings.TrimSpace(parentRaw) == "" {
		parentRaw = "/"
	}
	parent, err := sftpfs.NormalizePath(parentRaw)
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	name, err := sftpfs.ValidateName(in.Name)
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	target := sftpfs.Join(parent, name)

	conn, rec, cl, err := s.filesDial(in.HostID)
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	defer conn.Close()
	defer cl.Close()

	pst, err := cl.Stat(parent)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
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
	if _, err := cl.Lstat(target); err == nil {
		writeErr(w, 409, "「"+name+"」已存在")
		return
	} else if !errors.Is(err, os.ErrNotExist) {
		if _, status := sftpfs.DescribeError(err); status != 404 {
			writeFilesErr(w, err)
			return
		}
	}
	if err := cl.Mkdir(target); err != nil {
		if _, status := sftpfs.DescribeError(err); status == 404 {
			writeErr(w, 404, "上级目录不存在")
			return
		}
		writeFilesErr(w, err)
		return
	}
	s.audit("mkdir", "新建文件夹 "+target, in.HostID, rec.Name, map[string]any{"path": target, "name": name})
	writeJSON(w, 201, map[string]any{"ok": true, "path": target, "name": name})
}

/* ---------------- POST /api/files/rename ---------------- */

type filesRenameInput struct {
	HostID  string `json:"hostId"`
	OldPath string `json:"oldPath"`
	NewPath string `json:"newPath"`
	NewName string `json:"newName"`
}

func (s *Server) handleFilesRename(w http.ResponseWriter, r *http.Request) {
	var in filesRenameInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if err := s.filesRequireHost(in.HostID); err != nil {
		writeFilesErr(w, err)
		return
	}
	oldPath, err := sftpfs.NormalizePath(in.OldPath)
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	if oldPath == "/" {
		writeErr(w, 400, "不能重命名根目录")
		return
	}

	var newPath string
	if strings.TrimSpace(in.NewPath) != "" {
		newPath, err = sftpfs.NormalizePath(in.NewPath)
		if err != nil {
			writeFilesErr(w, err)
			return
		}
	} else {
		newName, verr := sftpfs.ValidateName(in.NewName)
		if verr != nil {
			writeFilesErr(w, verr)
			return
		}
		newPath = sftpfs.Join(sftpfs.Parent(oldPath), newName)
	}
	if newPath == oldPath {
		writeErr(w, 400, "新旧名称相同，无需重命名")
		return
	}
	if newPath == "/" {
		writeErr(w, 400, "目标路径无效")
		return
	}
	if strings.HasPrefix(newPath, oldPath+"/") {
		writeErr(w, 400, "不能把目录移动到其子目录中")
		return
	}

	conn, rec, cl, err := s.filesDial(in.HostID)
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	defer conn.Close()
	defer cl.Close()

	if _, err := cl.Lstat(oldPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, 404, "源文件或目录不存在")
			return
		}
		writeFilesErr(w, err)
		return
	}
	if _, err := cl.Lstat(newPath); err == nil {
		writeErr(w, 409, "目标名称已存在，请换一个名称")
		return
	}
	if err := cl.Rename(oldPath, newPath); err != nil {
		// OpenSSH sftp-server without posix-rename rejects existing targets.
		if _, status := sftpfs.DescribeError(err); status == 409 {
			writeErr(w, 409, "目标名称已存在，请换一个名称")
			return
		}
		writeFilesErr(w, err)
		return
	}
	s.audit("rename", "重命名 "+oldPath+" 为 "+newPath, in.HostID, rec.Name, map[string]any{"from": oldPath, "to": newPath})
	writeJSON(w, 200, map[string]any{"ok": true, "oldPath": oldPath, "newPath": newPath})
}

/* ---------------- POST /api/files/delete ---------------- */

type filesDeleteInput struct {
	HostID string   `json:"hostId"`
	Paths  []string `json:"paths"`
}

type filesDeleteResult struct {
	Path  string `json:"path"`
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

func (s *Server) handleFilesDelete(w http.ResponseWriter, r *http.Request) {
	var in filesDeleteInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if err := s.filesRequireHost(in.HostID); err != nil {
		writeFilesErr(w, err)
		return
	}
	paths := make([]string, 0, len(in.Paths))
	seen := make(map[string]struct{}, len(in.Paths))
	for _, raw := range in.Paths {
		p, err := sftpfs.NormalizePath(raw)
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
		writeErr(w, 400, "请选择要删除的文件或目录")
		return
	}
	if len(paths) > 500 {
		writeErr(w, 400, "单次最多删除 500 项")
		return
	}
	for _, p := range paths {
		if p == "/" {
			writeErr(w, 400, "禁止删除根目录")
			return
		}
	}

	conn, rec, cl, err := s.filesDial(in.HostID)
	if err != nil {
		writeFilesErr(w, err)
		return
	}
	defer conn.Close()
	defer cl.Close()

	results := make([]filesDeleteResult, 0, len(paths))
	okCount := 0
	for _, p := range paths {
		if rerr := sftpfs.RemoveTree(cl, p); rerr != nil {
			msg, _ := sftpfs.DescribeError(rerr)
			if msg == "" {
				msg = "删除失败"
			}
			results = append(results, filesDeleteResult{Path: p, OK: false, Error: msg})
			continue
		}
		okCount++
		results = append(results, filesDeleteResult{Path: p, OK: true})
		s.audit("delete", "删除 "+p, in.HostID, rec.Name, map[string]any{"path": p})
	}
	failedCount := len(results) - okCount
	if okCount == 0 && failedCount > 0 {
		first := results[0].Error
		if first == "" {
			first = "未知错误"
		}
		writeErr(w, 502, "删除失败："+first)
		return
	}
	writeJSON(w, 200, map[string]any{
		"ok":      failedCount == 0,
		"deleted": okCount,
		"results": results,
	})
}
