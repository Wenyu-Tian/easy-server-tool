package nebulaedeploy

import (
	"archive/tar"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

const (
	maxTarEntries   = 20000
	maxTarSingle    = 20 << 20
	defaultHTTPBody = 64 << 20
)

// normalizeRelPath rejects absolute paths, traversal and backslashes.
func normalizeRelPath(p string) (string, error) {
	if p == "" {
		return "", errors.New("空路径")
	}
	if strings.ContainsRune(p, 0) || strings.Contains(p, "\\") {
		return "", errors.New("非法路径字符")
	}
	if strings.HasPrefix(p, "/") || filepath.IsAbs(p) {
		return "", errors.New("不允许绝对路径")
	}
	clean := path.Clean(p)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") || strings.Contains(clean, "/../") {
		return "", errors.New("路径穿越被拒绝")
	}
	return clean, nil
}

// maxBundleBytes returns the upload size cap from the environment.
// Default 60MB (contract §0.1); v1 chunked uploads allow raising it up to 2GB.
func maxBundleBytes() int64 {
	mb := envInt("NEBULA_DEPLOY_MAX_BUNDLE_MB", defaultBundleMB)
	if mb <= 0 {
		mb = defaultBundleMB
	}
	if mb > 2048 {
		mb = 2048
	}
	return int64(mb) << 20
}

// maxTarSingleBytes returns the per-file uncompressed limit. Contract MVP
// fixed it at 20MB; v1 large packages raise it to the bundle cap by default
// and can be pinned with NEBULA_DEPLOY_MAX_SINGLE_MB.
func maxTarSingleBytes() int64 {
	if mb := envInt("NEBULA_DEPLOY_MAX_SINGLE_MB", 0); mb > 0 {
		if mb > 2048 {
			mb = 2048
		}
		return int64(mb) << 20
	}
	return maxBundleBytes()
}

// validateBundle checks the bundle.json structure against the contract.
func validateBundle(b *bundlefmt.Bundle) *apiError {
	if b == nil {
		return newAPIError(422, "ND_E_BUNDLE_INVALID", "缺少 bundle.json", nil)
	}
	if b.SchemaVersion != bundlefmt.SchemaVersion {
		return newAPIError(422, "ND_E_BUNDLE_INVALID", fmt.Sprintf("不支持的 bundle schemaVersion=%d（支持 %d）", b.SchemaVersion, bundlefmt.SchemaVersion), map[string]any{"field": "schemaVersion"})
	}
	if strings.TrimSpace(b.App.Name) == "" {
		return newAPIError(422, "ND_E_BUNDLE_INVALID", "bundle.json 缺少 app.name", map[string]any{"field": "app.name"})
	}
	if !reAppName.MatchString(b.App.Name) {
		return newAPIError(422, "ND_E_BUNDLE_INVALID", "app.name 只能包含小写字母、数字和连字符（2–31 位）", map[string]any{"field": "app.name"})
	}
	if !bundlefmt.StackSupported(b.Stack) {
		return newAPIError(422, "ND_E_BUNDLE_UNSUPPORTED_STACK", "不支持的技术栈："+b.Stack, map[string]any{"stack": b.Stack, "supported": []string{"static", "node", "next", "dotnet", "go", "java"}})
	}
	if b.Stack == bundlefmt.StackStatic {
		if b.Runtime.Static == nil || strings.TrimSpace(b.Runtime.Static.Root) == "" {
			return newAPIError(422, "ND_E_BUNDLE_INVALID", "静态站点必须声明 runtime.static.root", map[string]any{"field": "runtime.static.root"})
		}
		root, err := normalizeRelPath(strings.TrimSpace(b.Runtime.Static.Root))
		if err != nil {
			return newAPIError(422, "ND_E_BUNDLE_INVALID", "runtime.static.root 非法："+b.Runtime.Static.Root+"（"+err.Error()+"）", map[string]any{"field": "runtime.static.root", "value": b.Runtime.Static.Root})
		}
		if root != b.Runtime.Static.Root {
			return newAPIError(422, "ND_E_BUNDLE_INVALID", "runtime.static.root 未规范化："+b.Runtime.Static.Root, map[string]any{"field": "runtime.static.root", "value": b.Runtime.Static.Root})
		}
		if !strings.HasPrefix(root, "artifacts/") {
			return newAPIError(422, "ND_E_BUNDLE_INVALID", "runtime.static.root 必须位于 artifacts/ 目录下："+b.Runtime.Static.Root, map[string]any{"field": "runtime.static.root", "value": b.Runtime.Static.Root})
		}
	} else {
		if len(b.Runtime.StartCommand) == 0 {
			return newAPIError(422, "ND_E_BUNDLE_INVALID", "进程类应用必须声明 runtime.startCommand", map[string]any{"field": "runtime.startCommand"})
		}
		if b.Runtime.Port <= 0 || b.Runtime.Port > 65535 {
			return newAPIError(422, "ND_E_BUNDLE_INVALID", "runtime.port 必须是 1–65535", map[string]any{"field": "runtime.port"})
		}
	}
	if b.Runtime.Health.Path == "" {
		b.Runtime.Health.Path = "/"
	}
	if !strings.HasPrefix(b.Runtime.Health.Path, "/") {
		return newAPIError(422, "ND_E_BUNDLE_INVALID", "runtime.health.path 必须以 / 开头", map[string]any{"field": "runtime.health.path"})
	}
	if len(b.Artifacts) == 0 {
		return newAPIError(422, "ND_E_BUNDLE_INVALID", "bundle.json 没有任何 artifacts", map[string]any{"field": "artifacts"})
	}
	for _, art := range b.Artifacts {
		rel, err := normalizeRelPath(art.Path)
		if err != nil {
			return newAPIError(422, "ND_E_BUNDLE_INVALID", "artifact 路径非法："+art.Path, map[string]any{"path": art.Path})
		}
		if art.Path != rel {
			return newAPIError(422, "ND_E_BUNDLE_INVALID", "artifact 路径未规范化："+art.Path, map[string]any{"path": art.Path})
		}
		if len(art.SHA256) != 64 {
			return newAPIError(422, "ND_E_BUNDLE_INVALID", "artifact 缺少 sha256："+art.Path, nil)
		}
	}
	for _, db := range b.Databases {
		if db.Key == "" || db.Engine == "" {
			return newAPIError(422, "ND_E_BUNDLE_INVALID", "databases[] 必须包含 key 与 engine", nil)
		}
		if db.Engine != "postgres" && db.Engine != "mysql" {
			return newAPIError(422, "ND_E_BUNDLE_INVALID", "不支持的数据库引擎："+db.Engine, map[string]any{"engine": db.Engine})
		}
		if db.Mode == "" {
			db.Mode = "managed"
		}
		if db.Mode != "managed" && db.Mode != "external" {
			return newAPIError(422, "ND_E_BUNDLE_INVALID", "数据库 mode 只能是 managed 或 external", nil)
		}
		if len(db.Env) == 0 {
			return newAPIError(422, "ND_E_BUNDLE_INVALID", "databases["+db.Key+"].env 不能为空", nil)
		}
		if db.Mode == "managed" {
			if _, ok := db.Env["url"]; !ok {
				if db.Env["host"] == "" {
					return newAPIError(422, "ND_E_BUNDLE_INVALID", "databases["+db.Key+"].env 需包含 url 或 host/port/database/username/password", nil)
				}
			}
		}
	}
	for _, m := range b.Migrations {
		if !strings.HasSuffix(strings.ToLower(m.Name), ".sql") {
			return newAPIError(400, "ND_E_MIGRATION_UNSUPPORTED", "迁移脚本仅支持 .sql："+m.Name, nil)
		}
		if _, err := normalizeRelPath(m.Path); err != nil {
			return newAPIError(422, "ND_E_BUNDLE_INVALID", "迁移路径非法："+m.Path, nil)
		}
	}
	// localVerify is mandatory
	if !b.LocalVerify.OK {
		return newAPIError(422, "ND_E_BUNDLE_LOCAL_VERIFY", "localVerify.ok 必须为 true：本地验证未通过的产物不能发布", nil)
	}
	if strings.TrimSpace(b.LocalVerify.VerifiedAt) == "" {
		return newAPIError(422, "ND_E_BUNDLE_LOCAL_VERIFY", "localVerify.verifiedAt 缺失", nil)
	}
	if t, ok := parseISO(b.LocalVerify.VerifiedAt); !ok {
		return newAPIError(422, "ND_E_BUNDLE_LOCAL_VERIFY", "localVerify.verifiedAt 格式非法", nil)
	} else if t.Before(nowUTCAdd(-24 * 3600 * 1e9)) {
		return newAPIError(422, "ND_E_BUNDLE_LOCAL_VERIFY", "本地验证已超过 24 小时，请重新运行 nebula pack", nil)
	}
	hasBuild, hasHealth := false, false
	for _, c := range b.LocalVerify.Checks {
		if !c.OK {
			return newAPIError(422, "ND_E_BUNDLE_LOCAL_VERIFY", "本地验证项未通过："+c.Name, map[string]any{"check": c.Name})
		}
		if c.Name == "build" || c.Name == "static" || c.Name == "verify" {
			hasBuild = true
		}
		if c.Name == "health" || c.Name == "static" {
			hasHealth = true
		}
	}
	if !hasBuild || !hasHealth {
		return newAPIError(422, "ND_E_BUNDLE_LOCAL_VERIFY", "localVerify.checks 必须包含构建与健康检查记录", nil)
	}
	if b.BundleID == "" {
		return newAPIError(422, "ND_E_BUNDLE_INVALID", "bundle.json 缺少 bundleId", nil)
	}
	if bundlefmt.ComputeBundleID(b) != b.BundleID {
		return newAPIError(422, "ND_E_BUNDLE_HASH_MISMATCH", "bundleId 与内容不符（bundle.json 被修改）", nil)
	}
	wantHashes := bundlefmt.ComputeHashes(b)
	if b.Hashes != wantHashes {
		return newAPIError(422, "ND_E_BUNDLE_HASH_MISMATCH", "hashes 与 artifacts/runtime 声明不符", map[string]any{"declared": b.Hashes, "computed": wantHashes})
	}
	return nil
}

// extractPackage safely extracts a .ndpack (tar.gz) into destDir, returning the
// extracted size and the bundle.json bytes. Rejects symlinks, devices,
// traversal, oversized entries and excessive entry counts.
func extractPackage(pkgPath, destDir string, maxBytes int64) ([]byte, int64, *apiError) {
	f, err := os.Open(pkgPath)
	if err != nil {
		return nil, 0, newAPIError(400, "ND_E_BUNDLE_INVALID", "无法读取上传包", nil)
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return nil, 0, newAPIError(422, "ND_E_BUNDLE_INVALID", "产物包不是合法的 tar.gz", nil)
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return nil, 0, newAPIError(500, "ND_E_INTERNAL", "创建解包目录失败", nil)
	}
	var bundleBytes []byte
	var total int64
	entries := 0
	seen := map[string]bool{}
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, 0, newAPIError(422, "ND_E_BUNDLE_INVALID", "解包失败："+err.Error(), nil)
		}
		entries++
		if entries > maxTarEntries {
			return nil, 0, newAPIError(413, "ND_E_TOO_LARGE", "产物包条目过多", nil)
		}
		name := strings.TrimPrefix(hdr.Name, "./")
		if name == "" || name == "." {
			continue
		}
		rel, err := normalizeRelPath(name)
		if err != nil {
			return nil, 0, newAPIError(422, "ND_E_BUNDLE_INVALID", "产物包包含非法路径："+hdr.Name, map[string]any{"path": hdr.Name})
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(filepath.Join(destDir, rel), 0o755); err != nil {
				return nil, 0, newAPIError(500, "ND_E_INTERNAL", "创建目录失败", nil)
			}
			continue
		case tar.TypeReg, tar.TypeRegA:
		default:
			return nil, 0, newAPIError(422, "ND_E_BUNDLE_INVALID", "产物包包含不允许的条目类型（仅允许普通文件与目录）："+hdr.Name, map[string]any{"path": hdr.Name})
		}
		singleMax := maxTarSingleBytes()
		if hdr.Size > singleMax {
			return nil, 0, newAPIError(413, "ND_E_TOO_LARGE", "产物包单文件过大："+rel, map[string]any{"path": rel, "limitBytes": singleMax})
		}
		total += hdr.Size
		if total > maxBytes {
			return nil, 0, newAPIError(413, "ND_E_TOO_LARGE", "产物包解压后超出大小上限", nil)
		}
		if seen[rel] {
			return nil, 0, newAPIError(422, "ND_E_BUNDLE_INVALID", "产物包包含重复文件："+rel, nil)
		}
		seen[rel] = true
		dst := filepath.Join(destDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return nil, 0, newAPIError(500, "ND_E_INTERNAL", "创建目录失败", nil)
		}
		mode := os.FileMode(0o644)
		if hdr.FileInfo().Mode()&0o111 != 0 || strings.HasPrefix(rel, "artifacts/bin/") {
			mode = 0o755
		}
		out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
		if err != nil {
			return nil, 0, newAPIError(500, "ND_E_INTERNAL", "写入解包文件失败", nil)
		}
		n, err := io.Copy(out, io.LimitReader(tr, singleMax+1))
		cerr := out.Close()
		if err != nil || cerr != nil {
			return nil, 0, newAPIError(500, "ND_E_INTERNAL", "写入解包文件失败", nil)
		}
		if n != hdr.Size {
			return nil, 0, newAPIError(422, "ND_E_BUNDLE_INVALID", "产物包条目大小异常："+rel, nil)
		}
		if rel == "bundle.json" {
			bundleBytes, err = os.ReadFile(dst)
			if err != nil || len(bundleBytes) > 4<<20 {
				return nil, 0, newAPIError(422, "ND_E_BUNDLE_INVALID", "bundle.json 过大或不可读", nil)
			}
		}
	}
	if len(bundleBytes) == 0 {
		return nil, 0, newAPIError(422, "ND_E_BUNDLE_INVALID", "产物包根目录缺少 bundle.json", nil)
	}
	return bundleBytes, total, nil
}

// verifyExtractedFiles verifies every declared artifact and migration file
// exists with the declared hash and size (contract §2.7).
func verifyExtractedFiles(b *bundlefmt.Bundle, dir string) *apiError {
	if len(b.Artifacts) == 0 {
		return newAPIError(422, "ND_E_BUNDLE_INVALID", "bundle.json 没有任何 artifacts", nil)
	}
	declared := map[string]bool{}
	for _, art := range b.Artifacts {
		rel, err := normalizeRelPath(art.Path)
		if err != nil {
			return newAPIError(422, "ND_E_BUNDLE_INVALID", "artifact 路径非法："+art.Path, nil)
		}
		if !strings.HasPrefix(rel, "artifacts/") {
			return newAPIError(422, "ND_E_BUNDLE_INVALID", "artifact 必须位于 artifacts/ 下："+art.Path, nil)
		}
		full := filepath.Join(dir, filepath.FromSlash(rel))
		st, err := os.Stat(full)
		if err != nil || !st.Mode().IsRegular() {
			return newAPIError(422, "ND_E_BUNDLE_HASH_MISMATCH", "产物包缺少声明的文件："+rel, map[string]any{"path": rel})
		}
		if st.Size() != art.Size {
			return newAPIError(422, "ND_E_BUNDLE_HASH_MISMATCH", "文件大小与 bundle.json 不符："+rel, map[string]any{"path": rel, "declared": art.Size, "actual": st.Size()})
		}
		sum, err := fileSHA256(full)
		if err != nil {
			return newAPIError(500, "ND_E_INTERNAL", "计算哈希失败", nil)
		}
		if !strings.EqualFold(sum, art.SHA256) {
			return newAPIError(422, "ND_E_BUNDLE_HASH_MISMATCH", "文件哈希与 bundle.json 不符："+rel, map[string]any{"path": rel})
		}
		declared[rel] = true
	}
	// Verify migrations.
	for _, m := range b.Migrations {
		rel, err := normalizeRelPath(m.Path)
		if err != nil || !strings.HasPrefix(rel, "migrations/") {
			return newAPIError(422, "ND_E_BUNDLE_INVALID", "迁移路径非法："+m.Path, nil)
		}
		full := filepath.Join(dir, filepath.FromSlash(rel))
		sum, err := fileSHA256(full)
		if err != nil {
			return newAPIError(422, "ND_E_BUNDLE_HASH_MISMATCH", "缺少迁移脚本："+rel, nil)
		}
		if m.SHA256 != "" && !strings.EqualFold(sum, m.SHA256) {
			return newAPIError(422, "ND_E_BUNDLE_HASH_MISMATCH", "迁移脚本哈希不符："+rel, map[string]any{"path": rel})
		}
		declared[rel] = true
	}
	// Reject undeclared files under artifacts/ (immutability / tamper check).
	artRoot := filepath.Join(dir, "artifacts")
	err := filepath.Walk(artRoot, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		if info.IsDir() {
			return nil
		}
		rel, rerr := filepath.Rel(dir, p)
		if rerr != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)
		if !declared[rel] {
			return fmt.Errorf("未声明的产物文件：%s", rel)
		}
		return nil
	})
	if err != nil {
		return newAPIError(422, "ND_E_BUNDLE_INVALID", "产物包包含未在 bundle.json 声明的文件："+strings.TrimPrefix(err.Error(), "未声明的产物文件："), nil)
	}
	return nil
}

func parseBundleJSON(raw []byte) (*bundlefmt.Bundle, *apiError) {
	var b bundlefmt.Bundle
	if err := json.Unmarshal(raw, &b); err != nil {
		return nil, newAPIError(422, "ND_E_BUNDLE_INVALID", "bundle.json 不是合法 JSON："+err.Error(), nil)
	}
	return &b, nil
}
