package storage

import (
	"errors"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/pkg/sftp"

	"github.com/nebula-console/nebula/internal/sshpkg"
)

func classifyMode(mode os.FileMode) string {
	switch {
	case mode&os.ModeSymlink != 0:
		return "symlink"
	case mode.IsDir():
		return "dir"
	case mode.IsRegular():
		return "file"
	default:
		return "other"
	}
}

func isLinkMode(fi os.FileInfo) bool {
	if fi == nil {
		return false
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return true
	}
	return fi.Mode().String()[0] == 'L'
}

func isFileMode(fi os.FileInfo) bool {
	if fi == nil {
		return false
	}
	if fi.Mode().IsRegular() {
		return true
	}
	// Some SFTP servers report unusual bits; fall back to the type letter.
	if fi.IsDir() || isLinkMode(fi) {
		return false
	}
	s := fi.Mode().String()
	return len(s) > 0 && s[0] == '-'
}

// RemoteEntry is one entry for the remote directory listing response.
type RemoteEntry struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	Type  string `json:"type"`
	Size  int64  `json:"size"`
	Mtime int64  `json:"mtime"`
}

// RemoteListResult is the /remote/list response payload.
type RemoteListResult struct {
	HostID   string        `json:"hostId"`
	HostName string        `json:"hostName,omitempty"`
	Path     string        `json:"path"`
	Parent   string        `json:"parent"`
	Home     string        `json:"home,omitempty"`
	Entries  []RemoteEntry `json:"entries"`
}

// ListRemoteDir opens SFTP and lists a remote directory.
func ListRemoteDir(hostID, hostName, pathInput string, dial func() (*sshpkg.Conn, error)) (RemoteListResult, error) {
	path, err := NormalizeRemotePath(pathInput, "/")
	if err != nil {
		return RemoteListResult{}, err
	}
	conn, err := dial()
	if err != nil {
		msg, st := DescribeRemoteError(err)
		return RemoteListResult{}, NewError(msg, st)
	}
	defer conn.Close()
	sftpClient, err := conn.SFTP()
	if err != nil {
		return RemoteListResult{}, NewError("无法启动 SFTP 子系统："+sshpkg.DescribeError(err), 502)
	}
	defer sftpClient.Close()
	home := ""
	if p, err := sftpClient.RealPath("."); err == nil {
		home = p
	}
	list, err := sftpClient.ReadDir(path)
	if err != nil {
		msg, st := DescribeRemoteError(err)
		return RemoteListResult{}, NewError(msg, st)
	}
	entries := make([]RemoteEntry, 0, len(list))
	for _, item := range list {
		name := item.Name()
		if name == "." || name == ".." {
			continue
		}
		typ := classifyMode(item.Mode())
		if typ == "dir" && isLinkMode(item) {
			typ = "symlink"
		}
		entries = append(entries, RemoteEntry{
			Name:  name,
			Path:  JoinRemote(path, name),
			Type:  typ,
			Size:  item.Size(),
			Mtime: item.ModTime().UnixMilli(),
		})
	}
	sort.SliceStable(entries, func(i, j int) bool {
		ad, bd := 1, 1
		if entries[i].Type == "dir" {
			ad = 0
		}
		if entries[j].Type == "dir" {
			bd = 0
		}
		if ad != bd {
			return ad < bd
		}
		return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
	})
	return RemoteListResult{
		HostID: hostID, HostName: hostName, Path: path, Parent: ParentRemote(path), Home: home, Entries: entries,
	}, nil
}

// sftpMkdirp recursively creates a remote directory (like mkdir -p).
func sftpMkdirp(c *sftp.Client, dir string) error {
	target, err := NormalizeRemotePath(dir, "/")
	if err != nil {
		return err
	}
	if target == "/" {
		return nil
	}
	parts := strings.Split(strings.Trim(target, "/"), "/")
	cur := ""
	for _, part := range parts {
		if part == "" {
			continue
		}
		cur += "/" + part
		fi, err := c.Stat(cur)
		if err == nil {
			if fi.IsDir() {
				continue
			}
			return NewError("远程路径不是目录："+cur, 409)
		}
		if !errors.Is(err, os.ErrNotExist) {
			msg, _ := DescribeRemoteError(err)
			return NewError(msg, 502)
		}
		if mkErr := c.Mkdir(cur); mkErr != nil {
			if fi2, err2 := c.Stat(cur); err2 == nil && fi2.IsDir() {
				continue
			}
			return NewError("创建远程目录失败："+sshpkg.DescribeError(mkErr), 502)
		}
	}
	return nil
}

// sftpLstat is a small helper with a consistent nil handling.
func sftpLstat(c *sftp.Client, p string) (os.FileInfo, error) {
	return c.Lstat(p)
}

var _ = time.Now
