package plugins

import (
	"archive/zip"
	"bytes"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
)

const (
	// MaxZipBytes is the maximum allowed plugin archive size (20 MB).
	MaxZipBytes = 20 << 20
	// MaxUnzipBytes is the maximum allowed total uncompressed size (100 MB).
	MaxUnzipBytes = 100 << 20
	// MaxZipEntries caps the number of archive entries.
	MaxZipEntries = 2000
)

// zipEntry describes a validated archive member ready for extraction.
type zipEntry struct {
	file *zip.File
	rel  string // path relative to plugin root (after stripping the top-level folder)
}

// PeekManifestID validates a zip archive and returns the manifest id without
// installing anything (used by the upgrade endpoint to verify the target id).
func PeekManifestID(data []byte) (string, error) {
	m, _, err := inspectZip(data, false)
	if err != nil {
		return "", err
	}
	return m.ID, nil
}

// inspectZip validates the archive safety rules and locates the unique
// plugin.json manifest (at the archive root or inside a single top-level
// directory). It returns the normalized manifest bytes, the manifest bytes,
// and the list of entries with the common root prefix stripped.
func inspectZip(data []byte, builtin bool) (*Manifest, []zipEntry, error) {
	if len(data) == 0 {
		return nil, nil, errf(400, "插件包为空")
	}
	if len(data) > MaxZipBytes {
		return nil, nil, errf(400, "插件包过大：最大允许 20MB")
	}
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, nil, errf(400, "插件包不是合法的 zip 文件")
	}
	if len(zr.File) == 0 {
		return nil, nil, errf(400, "插件包为空")
	}
	if len(zr.File) > MaxZipEntries {
		return nil, nil, errf(400, "插件包文件数量过多（最多 %d 个）", MaxZipEntries)
	}

	type rawEntry struct {
		f  *zip.File
		ok bool // regular file (dirs are skipped)
	}
	raws := make([]rawEntry, 0, len(zr.File))
	manifestPaths := []string{}
	var total uint64
	for _, f := range zr.File {
		name := f.Name
		if strings.ContainsRune(name, 0) || strings.Contains(name, "\\") {
			return nil, nil, errf(400, "插件包包含非法路径：%q", name)
		}
		if strings.HasPrefix(name, "/") || (len(name) > 1 && name[1] == ':') {
			return nil, nil, errf(400, "插件包包含绝对路径：%q", name)
		}
		// Reject any path traversal component before cleaning.
		for _, seg := range strings.Split(name, "/") {
			if seg == ".." {
				return nil, nil, errf(400, "插件包包含越界路径（..）：%q", name)
			}
		}
		clean := path.Clean(name)
		if clean == "." || clean == "" || strings.HasPrefix(clean, "../") || clean == ".." {
			return nil, nil, errf(400, "插件包包含非法路径：%q", name)
		}
		mode := f.Mode()
		if mode&os.ModeSymlink != 0 {
			return nil, nil, errf(400, "插件包不允许包含符号链接：%q", name)
		}
		if f.FileInfo().IsDir() || strings.HasSuffix(name, "/") {
			continue
		}
		if !mode.IsRegular() {
			return nil, nil, errf(400, "插件包包含不支持的特殊文件：%q", name)
		}
		total += f.UncompressedSize64
		if total > MaxUnzipBytes {
			return nil, nil, errf(400, "插件包解压后过大：最大允许 100MB")
		}
		if clean == "plugin.json" || strings.HasSuffix(clean, "/plugin.json") {
			manifestPaths = append(manifestPaths, clean)
		}
		raws = append(raws, rawEntry{f: f, ok: true})
	}
	if len(manifestPaths) == 0 {
		return nil, nil, errf(400, "插件包中未找到 plugin.json 清单文件")
	}
	if len(manifestPaths) > 1 {
		// Allow exactly one manifest at root or in one top-level directory.
		// Nested deeper manifests (e.g. ui/node_modules/...) are rejected to
		// keep the layout unambiguous.
		return nil, nil, errf(400, "插件包中找到多个 plugin.json（%s），请确保只有一个清单文件", strings.Join(manifestPaths, ", "))
	}
	manifestPath := manifestPaths[0]
	prefix := ""
	if manifestPath != "plugin.json" {
		parts := strings.Split(manifestPath, "/")
		if len(parts) != 2 {
			return nil, nil, errf(400, "plugin.json 必须位于插件包根目录或单一顶层目录内（当前：%s）", manifestPath)
		}
		prefix = parts[0] + "/"
	}

	// Extract manifest bytes and validate.
	var manifestBytes []byte
	for _, re := range raws {
		if path.Clean(re.f.Name) != manifestPath {
			continue
		}
		if re.f.UncompressedSize64 > 1<<20 {
			return nil, nil, errf(400, "plugin.json 过大（最大 1MB）")
		}
		rc, err := re.f.Open()
		if err != nil {
			return nil, nil, errf(400, "读取 plugin.json 失败")
		}
		b, err := io.ReadAll(io.LimitReader(rc, 1<<20+1))
		rc.Close()
		if err != nil {
			return nil, nil, errf(400, "读取 plugin.json 失败")
		}
		if len(b) > 1<<20 {
			return nil, nil, errf(400, "plugin.json 过大（最大 1MB）")
		}
		manifestBytes = b
		break
	}
	m, err := ParseManifest(manifestBytes, builtin)
	if err != nil {
		return nil, nil, err
	}

	entries := make([]zipEntry, 0, len(raws))
	for _, re := range raws {
		clean := path.Clean(re.f.Name)
		if prefix != "" {
			if !strings.HasPrefix(clean, prefix) {
				// Files outside the single top-level directory are ignored
				// (e.g. __MACOSX/ or .DS_Store at archive root).
				continue
			}
			clean = strings.TrimPrefix(clean, prefix)
			if clean == "" {
				continue
			}
		}
		if !safeRelPath(clean) {
			return nil, nil, errf(400, "插件包包含非法路径：%q", re.f.Name)
		}
		entries = append(entries, zipEntry{file: re.f, rel: clean})
	}
	// Verify referenced frontend entries exist in the archive.
	if fe := m.DefaultFrontendEntry(); fe != "" {
		found := false
		for _, e := range entries {
			if e.rel == fe {
				found = true
				break
			}
		}
		if !found {
			return nil, nil, errf(400, "插件清单声明的入口文件「%s」未包含在插件包中", fe)
		}
	}
	for _, p := range m.Contributes.Panels {
		if p.Type != "iframe" {
			continue
		}
		found := false
		for _, e := range entries {
			if e.rel == p.Entry {
				found = true
				break
			}
		}
		if !found {
			return nil, nil, errf(400, "面板「%s」的入口文件「%s」未包含在插件包中", p.ID, p.Entry)
		}
	}
	if m.Backend != nil && m.Backend.Mode == "sidecar" {
		bin := m.Backend.Command[0]
		if !allowedSidecarBinaries[bin] {
			// Relative executable inside the plugin dir must exist.
			found := false
			for _, e := range entries {
				if e.rel == strings.TrimPrefix(bin, "./") {
					found = true
					break
				}
			}
			if !found {
				return nil, nil, errf(400, "sidecar 启动命令「%s」指向的文件未包含在插件包中", bin)
			}
		}
	}
	return m, entries, nil
}

// extractZip writes validated entries into dstDir. It guards against
// decompression bombs by limiting the total bytes written (re-checking actual
// decompressed sizes rather than trusting the header).
func extractZip(entries []zipEntry, dstDir string) error {
	var written int64
	for _, e := range entries {
		target := filepath.Join(dstDir, filepath.FromSlash(e.rel))
		absDst, err := filepath.Abs(dstDir)
		if err != nil {
			return errf(500, "解析安装目录失败")
		}
		absTarget, err := filepath.Abs(target)
		if err != nil || !strings.HasPrefix(absTarget, absDst+string(os.PathSeparator)) {
			return errf(400, "插件包包含越界路径：%q", e.rel)
		}
		if err := os.MkdirAll(filepath.Dir(absTarget), 0o755); err != nil {
			return errf(500, "创建插件目录失败：%s", err.Error())
		}
		rc, err := e.file.Open()
		if err != nil {
			return errf(400, "解压文件 %s 失败", e.rel)
		}
		isExec := e.file.Mode()&0o111 != 0
		perm := os.FileMode(0o644)
		if isExec {
			perm = 0o755
		}
		out, err := os.OpenFile(absTarget, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, perm)
		if err != nil {
			rc.Close()
			return errf(500, "写入插件文件失败：%s", err.Error())
		}
		remaining := int64(MaxUnzipBytes) - written
		n, copyErr := io.Copy(out, io.LimitReader(rc, remaining+1))
		closeErr := out.Close()
		rc.Close()
		written += n
		if copyErr != nil || closeErr != nil {
			return errf(500, "解压插件文件失败：%s", e.rel)
		}
		if written > MaxUnzipBytes {
			return errf(400, "插件包解压后过大：最大允许 100MB")
		}
	}
	return nil
}
