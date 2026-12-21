package servershield

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

// CmdResult is the normalized outcome of a host command (contract §1).
type CmdResult struct {
	Stdout   string
	Stderr   string
	ExitCode int
	Err      string
}

// OK reports whether the command exited with status 0.
func (c CmdResult) OK() bool { return c.ExitCode == 0 && c.Err == "" }

// OsInfo describes the local host (contract §1). The JSON tags match the
// `host` object of GET /overview plus the extra fields of osInfo().
type OsInfo struct {
	GOOS      string   `json:"goos"`
	Distro    string   `json:"distro"`
	Kernel    string   `json:"kernel"`
	Hostname  string   `json:"hostname"`
	IPs       []string `json:"ips"`
	Timezone  string   `json:"timezone"`
	CanSudo   bool     `json:"canSudo"`
	IsRoot    bool     `json:"isRoot"`
	Arch      string   `json:"arch"`
	UptimeSec int64    `json:"uptimeSec"`
	OS        string   `json:"os"`
	Time      string   `json:"time"`
}

// BackupInfo describes one backup directory under <DataDir>/shield/backups.
type BackupInfo struct {
	ID        string   `json:"id"`
	CreatedAt string   `json:"createdAt"`
	Paths     []string `json:"paths"`
}

type backupEntry struct {
	Path    string `json:"path"`
	File    string `json:"file"`
	Existed bool   `json:"existed"`
	Size    int64  `json:"size"`
	Mode    uint32 `json:"mode"`
}

type backupManifest struct {
	ID        string        `json:"id"`
	CreatedAt string        `json:"createdAt"`
	Entries   []backupEntry `json:"entries"`
}

/* ---------------- host path mapping ---------------- */

// hostPath maps an absolute host path to the real filesystem path, or to
// <root>/<path> in fake mode (NEBULA_SHIELD_FAKE=1 + NEBULA_SHIELD_ROOT).
func (a *App) hostPath(p string) string {
	if a == nil {
		return p
	}
	root := a.rootDir()
	if root == "" {
		return p
	}
	if p == "" || p == "/" {
		return root
	}
	clean := filepath.ToSlash(p)
	clean = strings.TrimPrefix(clean, "/")
	if clean == "" {
		return root
	}
	return filepath.Join(root, filepath.FromSlash(clean))
}

// rootDir returns the configured fake root ("" = real host root).
func (a *App) rootDir() string {
	if a == nil {
		return ""
	}
	a.mu.Lock()
	r := a.root
	a.mu.Unlock()
	return r
}

// effectiveRoot returns the fake root ("" when running against the real host).
func (a *App) effectiveRoot() string { return a.rootDir() }

func (a *App) readHostFile(p string) ([]byte, error) {
	return os.ReadFile(a.hostPath(p))
}

func shieldRandHex(n int) string {
	if n <= 0 {
		n = 8
	}
	b := make([]byte, (n+1)/2)
	if _, err := rand.Read(b); err != nil {
		return strconv.FormatInt(time.Now().UnixNano(), 16)
	}
	return hex.EncodeToString(b)[:n]
}

func (a *App) writeFileDirect(p string, data []byte, perm os.FileMode) error {
	if perm == 0 {
		perm = 0o644
	}
	dir := filepath.Dir(p)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp := p + ".tmp-" + shieldRandHex(8)
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, perm)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	_ = os.Chmod(tmp, perm)
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// writeHostFileAtomic writes data to host path p atomically. If a file
// already exists at p it is first backed up under
// <DataDir>/shield/backups/<backupID>/<sanitized path> (see listBackups /
// restoreBackup).
func (a *App) writeHostFileAtomic(p string, data []byte, perm os.FileMode) error {
	hostP := a.hostPath(p)
	if st, err := os.Stat(hostP); err == nil && !st.IsDir() {
		if _, berr := a.backupFile(context.Background(), p); berr != nil {
			return fmt.Errorf("备份原文件失败：%w", berr)
		}
	}
	if perm == 0 {
		perm = 0o644
	}
	return a.writeFileDirect(hostP, data, perm)
}

/* ---------------- command execution ---------------- */

// isRoot reports whether the process runs as root (false on Windows).
func (a *App) isRoot() bool {
	if runtime.GOOS == "windows" {
		return false
	}
	return os.Geteuid() == 0
}

// canSudo reports whether password-less sudo (sudo -n) is available.
func (a *App) canSudo() bool {
	if a.isRoot() {
		return true
	}
	if a != nil && a.fake {
		return false
	}
	if runtime.GOOS == "windows" {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, "sudo", "-n", "true").Run() == nil
}

// run executes a host command. In fake mode it dispatches to the FakeRunner
// and never runs anything real. On a real host it prefixes `sudo -n` when the
// process is not root and password-less sudo is available.
func (a *App) run(ctx context.Context, name string, args ...string) CmdResult {
	if a == nil || a.runner == nil {
		return CmdResult{ExitCode: 127, Err: "命令执行器未初始化"}
	}
	if ctx == nil {
		ctx = context.Background()
	}
	useName, useArgs := name, args
	if !a.fake && !a.isRoot() {
		if a.canSudo() {
			useName = "sudo"
			useArgs = append([]string{"-n", name}, args...)
		}
	}
	stdout, stderr, code, err := a.runner.Run(ctx, useName, useArgs...)
	res := CmdResult{Stdout: stdout, Stderr: stderr, ExitCode: code}
	if err != nil {
		res.Err = strings.TrimSpace(stderr)
		if res.Err == "" {
			res.Err = err.Error()
		}
	}
	return res
}

// shell runs a shell script with timeout. In fake mode nothing is executed.
func (a *App) shell(ctx context.Context, script string, timeout time.Duration) CmdResult {
	if a == nil || a.runner == nil {
		return CmdResult{ExitCode: 127, Err: "命令执行器未初始化"}
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	stdout, stderr, code, err := a.runner.RunShell(ctx, script, timeout)
	res := CmdResult{Stdout: stdout, Stderr: stderr, ExitCode: code}
	if err != nil {
		res.Err = strings.TrimSpace(stderr)
		if res.Err == "" {
			res.Err = err.Error()
		}
	}
	return res
}

/* ---------------- backups ---------------- */

func (a *App) backupsDir() string {
	dataDir := ""
	if a != nil {
		a.mu.Lock()
		dataDir = a.deps.DataDir
		a.mu.Unlock()
	}
	if strings.TrimSpace(dataDir) != "" {
		return filepath.Join(dataDir, "shield", "backups")
	}
	if r := a.rootDir(); r != "" {
		return filepath.Join(r, ".shield-backups")
	}
	return filepath.Join(os.TempDir(), "nebula-shield-backups")
}

// sanitizeBackupPath turns "/etc/ssh/sshd_config" into "etc__ssh__sshd_config".
func sanitizeBackupPath(p string) string {
	s := filepath.ToSlash(strings.TrimSpace(p))
	s = strings.TrimPrefix(s, "/")
	if s == "" {
		return "root"
	}
	s = strings.ReplaceAll(s, "/", "__")
	s = strings.ReplaceAll(s, "..", "_")
	return s
}

// resolveBackupPath converts a caller-supplied path (virtual host path or an
// already-mapped fake path) into (virtualPath, realPath).
func (a *App) resolveBackupPath(p string) (virt, real string) {
	root := a.rootDir()
	clean := filepath.Clean(p)
	if root != "" && (clean == filepath.Clean(root) || strings.HasPrefix(clean, filepath.Clean(root)+string(os.PathSeparator))) {
		rel, err := filepath.Rel(root, clean)
		if err == nil && !strings.HasPrefix(rel, "..") {
			virt = "/" + filepath.ToSlash(rel)
			return virt, clean
		}
	}
	if !strings.HasPrefix(p, "/") {
		virt = "/" + filepath.ToSlash(p)
	} else {
		virt = filepath.ToSlash(clean)
	}
	return virt, a.hostPath(virt)
}

func validBackupID(id string) bool {
	if id == "" || len(id) > 96 {
		return false
	}
	for _, c := range id {
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9', c == '_', c == '-', c == '.':
		default:
			return false
		}
	}
	return id != "." && id != ".." && !strings.Contains(id, "..")
}

func (a *App) writeBackupManifest(dir string, m backupManifest) error {
	b, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "manifest.json"), b, 0o600)
}

func (a *App) readBackupManifest(dir string) (*backupManifest, error) {
	b, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		return nil, err
	}
	var m backupManifest
	if err := json.Unmarshal(b, &m); err != nil {
		return nil, err
	}
	return &m, nil
}

// backupFile copies host file `path` into a new backup directory and returns
// its backup ID. The ID can later be passed to restoreBackup or listed with
// listBackups.
func (a *App) backupFile(ctx context.Context, path string) (string, error) {
	if ctx != nil && ctx.Err() != nil {
		return "", ctx.Err()
	}
	if strings.TrimSpace(path) == "" {
		return "", errors.New("备份路径为空")
	}
	virt, real := a.resolveBackupPath(path)
	st, err := os.Stat(real)
	if err != nil {
		return "", fmt.Errorf("读取待备份文件失败：%w", err)
	}
	if st.IsDir() {
		return "", errors.New("不支持备份目录")
	}
	data, err := os.ReadFile(real)
	if err != nil {
		return "", fmt.Errorf("读取待备份文件失败：%w", err)
	}
	now := time.Now().UTC()
	id := "bk_" + now.Format("20060102-150405") + "_" + shieldRandHex(6)
	dir := filepath.Join(a.backupsDir(), id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", fmt.Errorf("创建备份目录失败：%w", err)
	}
	mode := uint32(st.Mode().Perm())
	if mode == 0 {
		mode = 0o644
	}
	file := sanitizeBackupPath(virt)
	if err := os.MkdirAll(filepath.Join(dir, "files"), 0o700); err != nil {
		_ = os.RemoveAll(dir)
		return "", fmt.Errorf("创建备份目录失败：%w", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "files", file), data, 0o600); err != nil {
		_ = os.RemoveAll(dir)
		return "", fmt.Errorf("写入备份失败：%w", err)
	}
	m := backupManifest{
		ID:        id,
		CreatedAt: now.Format("2006-01-02T15:04:05.000Z"),
		Entries: []backupEntry{{
			Path:    virt,
			File:    file,
			Existed: true,
			Size:    int64(len(data)),
			Mode:    mode,
		}},
	}
	if err := a.writeBackupManifest(dir, m); err != nil {
		_ = os.RemoveAll(dir)
		return "", fmt.Errorf("写入备份清单失败：%w", err)
	}
	return id, nil
}

// listBackups returns backups newest first. When prefix is non-empty a backup
// matches when its ID starts with prefix or any backed-up path starts with prefix.
func (a *App) listBackups(prefix string) []BackupInfo {
	out := []BackupInfo{}
	base := a.backupsDir()
	ents, err := os.ReadDir(base)
	if err != nil {
		return out
	}
	prefix = strings.TrimSpace(prefix)
	for _, e := range ents {
		if !e.IsDir() || !validBackupID(e.Name()) {
			continue
		}
		dir := filepath.Join(base, e.Name())
		m, err := a.readBackupManifest(dir)
		if err != nil {
			continue
		}
		paths := make([]string, 0, len(m.Entries))
		match := prefix == "" || strings.HasPrefix(m.ID, prefix) || strings.HasPrefix(e.Name(), prefix)
		for _, en := range m.Entries {
			paths = append(paths, en.Path)
			if prefix != "" && strings.HasPrefix(en.Path, prefix) {
				match = true
			}
		}
		if !match {
			continue
		}
		id := m.ID
		if id == "" {
			id = e.Name()
		}
		out = append(out, BackupInfo{ID: id, CreatedAt: m.CreatedAt, Paths: paths})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt > out[j].CreatedAt
		}
		return out[i].ID > out[j].ID
	})
	return out
}

// restoreBackup restores every file recorded in backupID back to its host
// path (files that did not exist before are removed).
func (a *App) restoreBackup(ctx context.Context, backupID string) error {
	if ctx != nil && ctx.Err() != nil {
		return ctx.Err()
	}
	backupID = strings.TrimSpace(backupID)
	if !validBackupID(backupID) {
		return errors.New("备份 ID 不合法")
	}
	dir := filepath.Join(a.backupsDir(), backupID)
	m, err := a.readBackupManifest(dir)
	if err != nil {
		return fmt.Errorf("备份不存在：%s", backupID)
	}
	if len(m.Entries) == 0 {
		return errors.New("备份中没有可恢复的文件")
	}
	for _, en := range m.Entries {
		real := a.hostPath(en.Path)
		if !en.Existed {
			if err := os.Remove(real); err != nil && !os.IsNotExist(err) {
				return fmt.Errorf("删除新增文件失败：%w", err)
			}
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, "files", en.File))
		if err != nil {
			return fmt.Errorf("读取备份文件失败：%w", err)
		}
		mode := os.FileMode(en.Mode)
		if mode == 0 {
			mode = 0o644
		}
		if err := a.writeFileDirect(real, data, mode); err != nil {
			return fmt.Errorf("恢复文件失败：%w", err)
		}
	}
	return nil
}

/* ---------------- host info ---------------- */

// osInfo collects best-effort information about the local host. In fake mode
// files under NEBULA_SHIELD_ROOT are read when present.
func (a *App) osInfo() OsInfo {
	now := time.Now().UTC()
	info := OsInfo{
		GOOS:     runtime.GOOS,
		OS:       runtime.GOOS,
		Arch:     runtime.GOARCH,
		IPs:      []string{},
		IsRoot:   a.isRoot(),
		CanSudo:  a.canSudo(),
		Time:     now.Format("2006-01-02T15:04:05.000Z"),
		Timezone: "UTC",
	}
	hostGOOS := runtime.GOOS
	if a != nil && a.runner != nil {
		hostGOOS = a.runner.GOOS()
	}
	info.GOOS = hostGOOS
	info.OS = hostGOOS
	if hostGOOS == "windows" {
		info.Distro = "Windows"
		info.Kernel = "Windows"
		if h, err := os.Hostname(); err == nil {
			info.Hostname = h
		}
		if tz, _ := time.Now().Zone(); tz != "" {
			info.Timezone = tz
		}
		info.IPs = hostIPs()
		info.IsRoot = false
		info.CanSudo = false
		return info
	}

	// distro from /etc/os-release
	if b, err := a.readHostFile("/etc/os-release"); err == nil {
		info.Distro = parseOSReleaseDistro(string(b))
	}
	if info.Distro == "" {
		info.Distro = "Linux"
	}
	// kernel
	if b, err := a.readHostFile("/proc/sys/kernel/osrelease"); err == nil && strings.TrimSpace(string(b)) != "" {
		info.Kernel = strings.TrimSpace(string(b))
	}
	if info.Kernel == "" {
		if b, err := a.readHostFile("/proc/version"); err == nil && strings.TrimSpace(string(b)) != "" {
			info.Kernel = strings.TrimSpace(strings.SplitN(string(b), "\n", 2)[0])
		}
	}
	if info.Kernel == "" && a != nil && !a.fake && a.runner != nil {
		if res := a.run(context.Background(), "uname", "-r"); res.ExitCode == 0 {
			info.Kernel = strings.TrimSpace(res.Stdout)
		}
	}
	if info.Kernel == "" {
		info.Kernel = "Linux"
	}
	// hostname
	if b, err := a.readHostFile("/etc/hostname"); err == nil {
		line := strings.TrimSpace(strings.SplitN(string(b), "\n", 2)[0])
		info.Hostname = line
	}
	if info.Hostname == "" {
		if h, err := os.Hostname(); err == nil {
			info.Hostname = h
		}
	}
	// timezone
	if b, err := a.readHostFile("/etc/timezone"); err == nil {
		if tz := strings.TrimSpace(strings.SplitN(string(b), "\n", 2)[0]); tz != "" {
			info.Timezone = tz
		}
	}
	if info.Timezone == "UTC" {
		loc := a.hostPath("/etc/localtime")
		if target, err := os.Readlink(loc); err == nil {
			if idx := strings.Index(filepath.ToSlash(target), "zoneinfo/"); idx >= 0 {
				info.Timezone = filepath.ToSlash(target)[idx+len("zoneinfo/"):]
			}
		} else if a.rootDir() == "" {
			if tz, ok := systemTimezoneName(); ok {
				info.Timezone = tz
			}
		}
	}
	// uptime
	if b, err := a.readHostFile("/proc/uptime"); err == nil {
		fields := strings.Fields(string(b))
		if len(fields) > 0 {
			if f, err := strconv.ParseFloat(fields[0], 64); err == nil && f >= 0 {
				info.UptimeSec = int64(f)
			}
		}
	}
	info.IPs = hostIPs()
	return info
}

func systemTimezoneName() (string, bool) {
	if target, err := os.Readlink("/etc/localtime"); err == nil {
		if idx := strings.Index(filepath.ToSlash(target), "zoneinfo/"); idx >= 0 {
			return filepath.ToSlash(target)[idx+len("zoneinfo/"):], true
		}
	}
	name := time.Local.String()
	if name == "" || name == "Local" {
		return "UTC", false
	}
	return name, true
}

func parseOSReleaseDistro(content string) string {
	pretty, name, version := "", "", ""
	for _, line := range strings.Split(content, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		v = strings.Trim(strings.TrimSpace(v), `"'`)
		switch strings.TrimSpace(k) {
		case "PRETTY_NAME":
			pretty = v
		case "NAME":
			name = v
		case "VERSION_ID":
			version = v
		}
	}
	if pretty != "" {
		return pretty
	}
	if name != "" && version != "" {
		return name + " " + version
	}
	if name != "" {
		return name
	}
	return version
}

func hostIPs() []string {
	out := []string{}
	ifaces, err := net.Interfaces()
	if err != nil {
		return out
	}
	seen := map[string]bool{}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch v := addr.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil || ip.IsLoopback() || ip.IsUnspecified() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() {
				continue
			}
			s := ip.String()
			if seen[s] {
				continue
			}
			seen[s] = true
			out = append(out, s)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		i4 := strings.Contains(out[i], ".")
		j4 := strings.Contains(out[j], ".")
		if i4 != j4 {
			return i4
		}
		return out[i] < out[j]
	})
	return out
}

// platform returns "linux" or "windows" for the overview `platform` field.
func (a *App) platform() string {
	goos := runtime.GOOS
	if a != nil && a.runner != nil {
		goos = a.runner.GOOS()
	}
	if goos == "windows" {
		return "windows"
	}
	return "linux"
}
