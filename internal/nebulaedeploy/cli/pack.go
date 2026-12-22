package cli

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

// Config is nebula.config.json (project root, optional).
type Config struct {
	App                 string                   `json:"app"`
	Stack               string                   `json:"stack"`
	Entry               string                   `json:"entry"`
	Port                int                      `json:"port"`
	Health              *HealthCfg               `json:"health"`
	BuildCommand        string                   `json:"buildCommand"`
	VerifyCommand       string                   `json:"verifyCommand"`
	StaticDir           string                   `json:"staticDir"`
	Env                 map[string]string        `json:"env"`
	Databases           []bundlefmt.DatabaseSpec `json:"databases"`
	StartCommand        []string                 `json:"startCommand"`
	MigrationsDir       string                   `json:"migrationsDir"`
	TargetArch          string                   `json:"targetArch"`
	Environment         string                   `json:"environment"`
	Next                *NextCfg                 `json:"next,omitempty"`
	DotnetSelfContained bool                     `json:"dotnetSelfContained,omitempty"`
	DotnetRID           string                   `json:"dotnetRid,omitempty"`
	DotnetProject       string                   `json:"dotnetProject,omitempty"`
	JavaWar             bool                     `json:"javaWar,omitempty"`
}

// HealthCfg is nebula.config.json health settings.
type HealthCfg struct {
	Path       string `json:"path"`
	TimeoutSec int    `json:"timeoutSec"`
	IntervalMs int    `json:"intervalMs"`
	Checks     int    `json:"checks"`
}

// NextCfg tunes Next.js packaging.
type NextCfg struct {
	AutoStandalone bool `json:"autoStandalone,omitempty"`
}

func loadConfigFile(dir string) (*Config, error) {
	for _, name := range []string{"nebula.config.json", ".nebula/config.json"} {
		raw, err := os.ReadFile(filepath.Join(dir, name))
		if err == nil {
			var c Config
			if jerr := json.Unmarshal(raw, &c); jerr != nil {
				return nil, fmt.Errorf("%s 不是合法 JSON：%v", name, jerr)
			}
			return &c, nil
		}
	}
	return &Config{}, nil
}

/* ---------------- environment detection ---------------- */

type ToolInfo struct {
	Name      string `json:"name"`
	Installed bool   `json:"installed"`
	Version   string `json:"version"`
	Path      string `json:"path"`
	Hint      string `json:"hint,omitempty"`
	Required  bool   `json:"required,omitempty"`
}

func which(bin string) string {
	p, err := exec.LookPath(bin)
	if err != nil {
		return ""
	}
	return p
}

func toolVersion(bin string, args ...string) string {
	p := which(bin)
	if p == "" {
		return ""
	}
	out, err := exec.Command(p, args...).CombinedOutput()
	if err != nil && len(out) == 0 {
		return ""
	}
	// Some tools (java -version) print to stderr only.
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	line := ""
	for _, l := range lines {
		l = strings.TrimSpace(l)
		if l != "" {
			line = l
			break
		}
	}
	if len(line) > 100 {
		line = line[:100]
	}
	return line
}

// firstVersionNumber extracts the first x.y(.z) version token from text.
func firstVersionNumber(text string) (major, minor int) {
	re := regexp.MustCompile(`(\d+)\.(\d+)`)
	m := re.FindStringSubmatch(text)
	if m == nil {
		return 0, 0
	}
	fmt.Sscanf(m[1], "%d", &major)
	fmt.Sscanf(m[2], "%d", &minor)
	return
}

func detectTools() []ToolInfo {
	type spec struct {
		name, bin string
		args      []string
		hint      string
	}
	specs := []spec{
		{"node", "node", []string{"--version"}, "请安装 Node.js 20+（https://nodejs.org）"},
		{"npm", "npm", []string{"--version"}, "随 Node.js 一起安装"},
		{"go", "go", []string{"version"}, "请安装 Go 1.21+（https://go.dev/dl/）"},
		{"java", "java", []string{"-version"}, "请安装 Java 17+（JRE 即可运行，构建需要 JDK，https://adoptium.net）"},
		{"javac", "javac", []string{"-version"}, "构建 Java 项目需要 JDK（含 javac）"},
		{"mvn", "mvn", []string{"-version"}, "Maven 或 Gradle 二选一（https://maven.apache.org/download.cgi）"},
		{"gradle", "gradle", []string{"--version"}, "Maven 或 Gradle 二选一（或使用项目内 ./gradlew）"},
		{"dotnet", "dotnet", []string{"--version"}, "请安装 .NET SDK 8+（https://dotnet.microsoft.com/download）"},
		{"docker", "docker", []string{"--version"}, "可选：用于本地临时数据库验证（或使用 --db-url-env 指定本机临时库）"},
		{"podman", "podman", []string{"--version"}, "可选：Docker 替代品，用于本地临时数据库验证"},
		{"unzip", "unzip", []string{"-v"}, "可选：检查 Java war 包是否可执行"},
		{"tar", "tar", []string{"--version"}, "系统自带"},
		{"git", "git", []string{"--version"}, "可选：记录提交信息"},
	}
	out := []ToolInfo{}
	for _, s := range specs {
		p := which(s.bin)
		v := ""
		if p != "" {
			v = toolVersion(s.bin, s.args...)
		}
		ti := ToolInfo{Name: s.name, Installed: p != "", Version: v, Path: p}
		if p == "" {
			ti.Hint = s.hint
		}
		out = append(out, ti)
	}
	return out
}

func toolInstalled(tools []ToolInfo, name string) bool {
	for _, t := range tools {
		if t.Name == name && t.Installed {
			return true
		}
	}
	return false
}

func toolHint(tools []ToolInfo, name string) string {
	for _, t := range tools {
		if t.Name == name {
			if t.Hint != "" {
				return t.Hint
			}
			return "请安装 " + name
		}
	}
	return "请安装 " + name
}

// markRequiredTools marks tools required for the given stack as Required.
func markRequiredTools(tools []ToolInfo, dir, stack string) {
	need := map[string][]string{
		bundlefmt.StackNode:   {"node", "npm"},
		bundlefmt.StackNext:   {"node", "npm"},
		bundlefmt.StackGo:     {"go"},
		bundlefmt.StackDotnet: {"dotnet"},
		bundlefmt.StackJava:   {"java"},
	}
	if stack == bundlefmt.StackJava {
		if fileExists(filepath.Join(dir, "pom.xml")) {
			need[stack] = append(need[stack], "mvn")
		} else if fileExists(filepath.Join(dir, "build.gradle")) || fileExists(filepath.Join(dir, "build.gradle.kts")) {
			if !fileExists(filepath.Join(dir, "gradlew")) {
				need[stack] = append(need[stack], "gradle")
			}
		}
	}
	req := map[string]bool{}
	for _, n := range need[stack] {
		req[n] = true
	}
	for i := range tools {
		if req[tools[i].Name] {
			tools[i].Required = true
		}
	}
}

// stackReady reports whether the required tools for the stack are installed.
// For static projects that need npm to build, node/npm are required.
func stackReady(dir, stack string, tools []ToolInfo) (bool, []string) {
	missing := []string{}
	need := map[string][]string{
		bundlefmt.StackNode:   {"node", "npm"},
		bundlefmt.StackNext:   {"node", "npm"},
		bundlefmt.StackGo:     {"go"},
		bundlefmt.StackDotnet: {"dotnet"},
		bundlefmt.StackJava:   {"java"},
	}
	switch stack {
	case bundlefmt.StackStatic:
		if pkg := readText(filepath.Join(dir, "package.json"), 1<<20); pkg != "" && strings.Contains(pkg, `"build"`) {
			need[stack] = []string{"node", "npm"}
		}
	case bundlefmt.StackJava:
		if fileExists(filepath.Join(dir, "pom.xml")) {
			need[stack] = append(need[stack], "mvn")
		} else if fileExists(filepath.Join(dir, "build.gradle")) || fileExists(filepath.Join(dir, "build.gradle.kts")) {
			if !fileExists(filepath.Join(dir, "gradlew")) {
				need[stack] = append(need[stack], "gradle")
			}
		}
	}
	for _, t := range need[stack] {
		if !toolInstalled(tools, t) {
			missing = append(missing, t)
		}
	}
	return len(missing) == 0, missing
}

/* ---------------- stack detection ---------------- */

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func readText(p string, max int) string {
	raw, err := os.ReadFile(p)
	if err != nil {
		return ""
	}
	if len(raw) > max {
		raw = raw[:max]
	}
	return string(raw)
}

// detectStack implements CONTRACT §2.2:
// explicit config stack > Go (go.mod) > Next (package.json dep next) > Node (package.json)
// > .NET (*.csproj/*.sln) > Java (pom.xml/build.gradle*) > static (index.html).
func detectStack(dir string, cfg *Config) string {
	if cfg != nil && cfg.Stack != "" {
		return strings.ToLower(strings.TrimSpace(cfg.Stack))
	}
	if fileExists(filepath.Join(dir, "go.mod")) {
		return bundlefmt.StackGo
	}
	pkgText := readText(filepath.Join(dir, "package.json"), 1<<20)
	if pkgText != "" {
		var pkg struct {
			Dependencies    map[string]any `json:"dependencies"`
			DevDependencies map[string]any `json:"devDependencies"`
		}
		if json.Unmarshal([]byte(pkgText), &pkg) == nil {
			if _, ok := pkg.Dependencies["next"]; ok {
				return bundlefmt.StackNext
			}
			if _, ok := pkg.DevDependencies["next"]; ok {
				return bundlefmt.StackNext
			}
		}
		return bundlefmt.StackNode
	}
	// .NET: *.csproj or *.sln
	if entries, err := os.ReadDir(dir); err == nil {
		for _, e := range entries {
			if !e.IsDir() && (strings.HasSuffix(strings.ToLower(e.Name()), ".csproj") || strings.HasSuffix(strings.ToLower(e.Name()), ".sln")) {
				return bundlefmt.StackDotnet
			}
			if !e.IsDir() && (e.Name() == "pom.xml" || strings.HasPrefix(e.Name(), "build.gradle")) {
				return bundlefmt.StackJava
			}
		}
	}
	if fileExists(filepath.Join(dir, "index.html")) {
		return bundlefmt.StackStatic
	}
	return ""
}

// targetArch maps cfg.TargetArch to GOARCH / RID values.
func targetArch(cfg *Config) string {
	a := strings.ToLower(strings.TrimSpace(cfg.TargetArch))
	switch a {
	case "", "amd64", "x86_64", "x64", "linux/amd64":
		return "amd64"
	case "arm64", "aarch64", "linux/arm64":
		return "arm64"
	case "arm", "armv7", "linux/arm":
		return "arm"
	case "386", "x86", "linux/386":
		return "386"
	}
	return a
}

func dotnetRID(cfg *Config) string {
	rid := strings.ToLower(strings.TrimSpace(cfg.DotnetRID))
	if rid != "" {
		return rid
	}
	switch targetArch(cfg) {
	case "arm64":
		return "linux-arm64"
	case "arm":
		return "linux-arm"
	case "386":
		return "linux-x86"
	}
	return "linux-x64"
}

/* ---------------- build ---------------- */

type buildResult struct {
	ArtifactsDir    string
	BuildDurationMs int64
	StartCommand    []string
	Port            int
	StaticRoot      string
	WorkDir         string
	BuildCommand    string
	BuildTool       string
	BuildVersion    string
	Warnings        []string
	Notes           []string
}

func runShell(dir, command string, env []string, timeout time.Duration) (string, int, time.Duration, error) {
	start := time.Now()
	cmd := exec.Command("bash", "-lc", command)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), env...)
	var buf bytes.Buffer
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	if timeout <= 0 {
		timeout = 10 * time.Minute
	}
	done := make(chan error, 1)
	if err := cmd.Start(); err != nil {
		return "", -1, 0, err
	}
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		code := 0
		if err != nil {
			if ee, ok := err.(*exec.ExitError); ok {
				code = ee.ExitCode()
			} else {
				code = 1
			}
		}
		return buf.String(), code, time.Since(start), err
	case <-time.After(timeout):
		_ = cmd.Process.Kill()
		return buf.String(), -1, time.Since(start), errors.New("命令超时")
	}
}

func copyTree(src, dst string) error {
	return filepath.Walk(src, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if info.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			link, err := os.Readlink(p)
			if err != nil {
				return nil
			}
			_ = os.Remove(target)
			return os.Symlink(link, target)
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		mode := os.FileMode(0o644)
		if info.Mode()&0o111 != 0 {
			mode = 0o755
		}
		return copyFileLocal(p, target, mode)
	})
}

func copyFileLocal(src, dst string, mode os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	_, cerr := io.Copy(out, in)
	if err := out.Close(); err != nil && cerr == nil {
		cerr = err
	}
	return cerr
}

// buildStack builds the project and returns the artifacts to package.
func buildStack(dir string, cfg *Config, stack string, log func(string)) (*buildResult, error) {
	br := &buildResult{Warnings: []string{}, Notes: []string{}}
	env := []string{}
	for k, v := range cfg.Env {
		env = append(env, k+"="+v)
	}
	switch stack {
	case bundlefmt.StackStatic:
		br.StaticRoot = "artifacts/dist"
		br.Port = cfg.Port
		if cfg.BuildCommand != "" {
			out, code, dur, err := runShell(dir, cfg.BuildCommand, env, 10*time.Minute)
			br.BuildCommand = cfg.BuildCommand
			br.BuildTool = "shell"
			if err != nil || code != 0 {
				return nil, errLocalVerify(fmt.Sprintf("构建失败（%s，退出码 %d）：%s", cfg.BuildCommand, code, tailText(out, 1200)), "", nil)
			}
			_ = dur
		} else if pkg := readText(filepath.Join(dir, "package.json"), 1<<20); pkg != "" && strings.Contains(pkg, `"build"`) {
			if which("npm") == "" {
				return nil, errToolMissing("未检测到 npm", "请安装 Node.js 20+（https://nodejs.org）")
			}
			if err := npmInstallAndBuild(dir, stack, env, br, log); err != nil {
				return nil, err
			}
		}
		srcDir := cfg.StaticDir
		if srcDir == "" {
			for _, cand := range []string{"dist", "build", "out", "public"} {
				if st, err := os.Stat(filepath.Join(dir, cand)); err == nil && st.IsDir() {
					if fileExists(filepath.Join(dir, cand, "index.html")) || cand == "dist" {
						srcDir = cand
						break
					}
				}
			}
		}
		if srcDir == "" || !fileExists(filepath.Join(dir, srcDir, "index.html")) {
			// plain static project: copy root html/css/js
			if fileExists(filepath.Join(dir, "index.html")) {
				srcDir = "."
			} else {
				return nil, errLocalVerify("静态站点缺少 index.html（可用 nebula.config.json 的 staticDir 指定）", "请确认构建产物目录中包含 index.html", nil)
			}
		}
		dst := filepath.Join(dir, ".nebula", "build", "static-out", "dist")
		_ = os.RemoveAll(filepath.Dir(dst))
		if err := copyStaticSources(dir, srcDir, dst); err != nil {
			return nil, err
		}
		return br, nil

	case bundlefmt.StackNode:
		if which("node") == "" {
			return nil, errToolMissing("未检测到 node", "请安装 Node.js 20+（https://nodejs.org）")
		}
		br.Port = cfg.Port
		if br.Port <= 0 {
			br.Port = 3000
		}
		dst := filepath.Join(dir, ".nebula", "build", "node-out")
		_ = os.RemoveAll(dst)
		pkgRaw := readText(filepath.Join(dir, "package.json"), 1<<20)
		if pkgRaw == "" {
			return nil, errLocalVerify("Node 项目缺少 package.json", "请在项目根目录添加 package.json", nil)
		}
		var pkg struct {
			Main         string            `json:"main"`
			Module       string            `json:"module"`
			Scripts      map[string]string `json:"scripts"`
			Dependencies map[string]string `json:"dependencies"`
		}
		_ = json.Unmarshal([]byte(pkgRaw), &pkg)
		needBuild := cfg.BuildCommand != "" || pkg.Scripts["build"] != ""
		if needBuild {
			if err := npmInstallAndBuild(dir, stack, env, br, log); err != nil {
				return nil, err
			}
		}
		// Install production dependencies (if any) into a clean tree unless build already leaves node_modules.
		hasDeps := len(pkg.Dependencies) > 0
		if hasDeps {
			if br.BuildCommand == "" || !dirHas(filepath.Join(dir, "node_modules")) {
				cmd := "npm ci --omit=dev --no-audit --no-fund"
				if !fileExists(filepath.Join(dir, "package-lock.json")) {
					cmd = "npm install --omit=dev --no-audit --no-fund"
				}
				out, code, _, err := runShell(dir, cmd, env, 8*time.Minute)
				if err != nil || code != 0 {
					return nil, errLocalVerify("安装生产依赖失败："+tailText(out, 1200), "请检查 package.json/package-lock.json 与网络", nil)
				}
			} else {
				// Build already ran npm ci (with dev deps). Prune dev deps in place.
				out, code, _, _ := runShell(dir, "npm prune --omit=dev --no-audit --no-fund", env, 5*time.Minute)
				if code != 0 {
					br.Warnings = append(br.Warnings, "npm prune 未成功："+tailText(out, 200))
				}
			}
		}
		if err := os.MkdirAll(filepath.Join(dst, "node_modules"), 0o755); err != nil {
			return nil, err
		}
		// Determine output directory and entry.
		entry := cfg.Entry
		outDir := ""
		for _, cand := range []string{"dist", "build", "out"} {
			if st, err := os.Stat(filepath.Join(dir, cand)); err == nil && st.IsDir() {
				outDir = cand
				break
			}
		}
		if entry == "" {
			if outDir != "" {
				// Try common compiled entry names
				for _, e := range []string{"server.js", "index.js", "main.js", "app.js"} {
					if fileExists(filepath.Join(dir, outDir, e)) {
						entry = filepath.Join(outDir, e)
						break
					}
				}
			}
			if entry == "" && pkg.Main != "" && fileExists(filepath.Join(dir, pkg.Main)) {
				entry = pkg.Main
			}
			if entry == "" && pkg.Module != "" && fileExists(filepath.Join(dir, pkg.Module)) {
				entry = pkg.Module
			}
			if entry == "" {
				for _, e := range []string{"server.js", "index.js", "app.js", "index.mjs", "server.mjs", "src/server.js", "src/index.js"} {
					if fileExists(filepath.Join(dir, e)) {
						entry = e
						break
					}
				}
			}
		}
		if entry == "" {
			return nil, errLocalVerify("找不到 Node 入口文件", "请设置 nebula.config.json 的 entry（如 dist/server.js）", nil)
		}
		if !fileExists(filepath.Join(dir, entry)) {
			return nil, errLocalVerify("Node 入口文件不存在："+entry, "请检查 nebula.config.json 的 entry 或 package.json 的 main", nil)
		}
		// Copy output dir (if any) + entry
		artDst := filepath.Join(dst, "artifacts")
		if outDir != "" {
			if err := copyTree(filepath.Join(dir, outDir), filepath.Join(artDst, outDir)); err != nil {
				return nil, err
			}
		}
		if outDir == "" || !strings.HasPrefix(filepath.ToSlash(filepath.Clean(entry)), outDir+"/") {
			rel := filepath.ToSlash(filepath.Clean(entry))
			_ = os.MkdirAll(filepath.Dir(filepath.Join(artDst, rel)), 0o755)
			if err := copyFileLocal(filepath.Join(dir, entry), filepath.Join(artDst, rel), 0o644); err != nil {
				return nil, err
			}
		}
		// Plain Node projects without a build output dir often read sibling
		// assets (templates, config json, static files) at runtime: bundle the
		// source tree except dependencies/VCS/secrets/build dirs.
		if outDir == "" {
			skip := map[string]bool{"node_modules": true, ".git": true, ".nebula": true, "dist": true, "build": true, "out": true, "coverage": true, ".next": true, "test": true, "tests": true, "__tests__": true}
			ents, _ := os.ReadDir(dir)
			for _, e := range ents {
				name := e.Name()
				if skip[name] || strings.HasPrefix(name, ".env") || name == "package-lock.json" || name == "nebula.config.json" || name == ".gitignore" || name == "Dockerfile" {
					continue
				}
				p := filepath.Join(dir, name)
				if e.IsDir() {
					if err := copyTree(p, filepath.Join(artDst, name)); err != nil {
						return nil, err
					}
				} else if !fileExists(filepath.Join(artDst, name)) {
					_ = copyFileLocal(p, filepath.Join(artDst, name), 0o644)
				}
			}
		}
		// package.json (strip scripts? keep as-is minus devDependencies)
		cleanPkg := readText(filepath.Join(dir, "package.json"), 1<<20)
		_ = os.WriteFile(filepath.Join(artDst, "package.json"), []byte(cleanPkg), 0o644)
		if dirHas(filepath.Join(dir, "node_modules")) {
			if err := copyTree(filepath.Join(dir, "node_modules"), filepath.Join(artDst, "node_modules")); err != nil {
				return nil, err
			}
		} else {
			_ = os.Remove(filepath.Join(artDst, "node_modules"))
		}
		// static public dir if present
		if st, err := os.Stat(filepath.Join(dir, "public")); err == nil && st.IsDir() {
			_ = copyTree(filepath.Join(dir, "public"), filepath.Join(artDst, "public"))
		}
		if cfg.StartCommand != nil {
			br.StartCommand = cfg.StartCommand
		} else {
			br.StartCommand = []string{"node", filepath.ToSlash(filepath.Clean(entry))}
		}
		br.WorkDir = "artifacts"
		return br, nil

	case bundlefmt.StackNext:
		if which("node") == "" {
			return nil, errToolMissing("未检测到 node", "请安装 Node.js 20+（https://nodejs.org）")
		}
		br.Port = cfg.Port
		if br.Port <= 0 {
			br.Port = 3000
		}
		// Check standalone config
		nextCfg := readText(filepath.Join(dir, "next.config.js"), 1<<20) + readText(filepath.Join(dir, "next.config.mjs"), 1<<20) + readText(filepath.Join(dir, "next.config.ts"), 1<<20) + readText(filepath.Join(dir, "next.config.js"), 1<<20)
		standaloneConfigured := regexp.MustCompile(`output\s*:\s*["']standalone["']`).MatchString(nextCfg)
		autoTmp := false
		if !standaloneConfigured {
			if cfg.Next != nil && cfg.Next.AutoStandalone {
				br.Warnings = append(br.Warnings, "next.config 未设置 output: 'standalone'，已临时注入 NEXT_PRIVATE_STANDALONE=true 构建（未修改仓库文件）")
				autoTmp = true
			} else {
				return nil, errLocalVerify(
					"Next.js 需要 next.config.js/mjs/ts 设置 output: 'standalone'",
					"请在 next.config 中加入 output: 'standalone' 后重新 pack；或在 nebula.config.json 设置 \"next\": {\"autoStandalone\": true} 由 pack 临时注入。standalone 产物才能脱离 node_modules 独立运行。",
					map[string]any{"stack": "next", "needsStandalone": true})
			}
		}
		_ = autoTmp
		if err := npmInstallAndBuild(dir, stack, env, br, log); err != nil {
			return nil, err
		}
		standalone := filepath.Join(dir, ".next", "standalone")
		if st, err := os.Stat(standalone); err != nil || !st.IsDir() {
			return nil, errLocalVerify(
				"next build 未产出 .next/standalone",
				"请确认 next.config 设置 output: 'standalone' 且 Next.js 版本 ≥ 12；若已设置仍失败，请检查构建日志",
				map[string]any{"stack": "next", "needsStandalone": true})
		}
		dst := filepath.Join(dir, ".nebula", "build", "next-out", "artifacts")
		_ = os.RemoveAll(filepath.Dir(dst))
		if err := copyTree(standalone, dst); err != nil {
			return nil, err
		}
		if st, err := os.Stat(filepath.Join(dir, ".next", "static")); err == nil && st.IsDir() {
			_ = copyTree(filepath.Join(dir, ".next", "static"), filepath.Join(dst, ".next", "static"))
		}
		if st, err := os.Stat(filepath.Join(dir, "public")); err == nil && st.IsDir() {
			_ = copyTree(filepath.Join(dir, "public"), filepath.Join(dst, "public"))
		}
		if !fileExists(filepath.Join(dst, "server.js")) {
			return nil, errLocalVerify("Next.js standalone 产物缺少 server.js", "请确认 next.config 设置 output: 'standalone' 并使用 Next.js 13+", nil)
		}
		if cfg.StartCommand != nil {
			br.StartCommand = cfg.StartCommand
		} else {
			br.StartCommand = []string{"node", "server.js"}
		}
		br.WorkDir = "artifacts"
		return br, nil

	case bundlefmt.StackGo:
		if which("go") == "" {
			return nil, errToolMissing("未检测到 go", "请安装 Go 1.21+（https://go.dev/dl/）")
		}
		br.Port = cfg.Port
		if br.Port <= 0 {
			br.Port = 8080
		}
		arch := targetArch(cfg)
		switch arch {
		case "amd64", "arm64", "arm", "386":
		default:
			return nil, errLocalVerify("不支持的目标架构："+cfg.TargetArch, "targetArch 可为 amd64 / arm64 / arm / 386", map[string]any{"field": "targetArch"})
		}
		binName := cfg.App
		if binName == "" {
			// module name from go.mod is a better default than directory name
			for _, line := range strings.Split(readText(filepath.Join(dir, "go.mod"), 1<<16), "\n") {
				if strings.HasPrefix(strings.TrimSpace(line), "module ") {
					mod := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(line), "module "))
					parts := strings.Split(mod, "/")
					if len(parts) > 0 && parts[len(parts)-1] != "" {
						binName = parts[len(parts)-1]
					}
					break
				}
			}
		}
		if binName == "" {
			binName = filepath.Base(dir)
		}
		binName = regexp.MustCompile(`[^a-zA-Z0-9_-]`).ReplaceAllString(binName, "")
		if binName == "" {
			binName = "app"
		}
		outDir := filepath.Join(dir, ".nebula", "build", "go-out")
		_ = os.RemoveAll(outDir)
		binDir := filepath.Join(outDir, "artifacts", "bin")
		_ = os.MkdirAll(binDir, 0o755)
		outBin := filepath.Join(binDir, binName)
		goCmd := fmt.Sprintf("CGO_ENABLED=0 GOOS=linux GOARCH=%s go build -trimpath -o %s .", arch, outBin)
		if cfg.BuildCommand != "" {
			goCmd = cfg.BuildCommand
		}
		out, code, dur, err := runShell(dir, goCmd, append(env, "CGO_ENABLED=0", "GOOS=linux", "GOARCH="+arch), 8*time.Minute)
		br.BuildCommand = goCmd
		br.BuildTool = "go"
		br.BuildVersion = toolVersion("go", "version")
		if err != nil || code != 0 {
			return nil, errLocalVerify("Go 构建失败："+tailText(out, 1500), "请检查 Go 源码与依赖后重新 pack", nil)
		}
		if !fileExists(filepath.Join(binDir, binName)) {
			// build command may have written elsewhere; look for output
			if cfg.BuildCommand != "" && fileExists(filepath.Join(dir, "bin", binName)) {
				_ = copyFileLocal(filepath.Join(dir, "bin", binName), filepath.Join(binDir, binName), 0o755)
			} else {
				return nil, errLocalVerify(fmt.Sprintf("Go 构建未生成可执行文件 bin/%s（耗时 %s）", binName, dur.Round(time.Millisecond)), "请确认 buildCommand 输出到 .nebula/build/go-out/artifacts/bin/", nil)
			}
		}
		_ = os.Chmod(filepath.Join(binDir, binName), 0o755)
		// when cross compiling to a different arch, local verification can only run when host matches.
		if arch != goArchHost() {
			br.Notes = append(br.Notes, fmt.Sprintf("Go 目标架构 %s 与本机 %s 不同：本地验证无法直接运行交叉编译产物", arch, goArchHost()))
		}
		if cfg.StartCommand != nil {
			br.StartCommand = cfg.StartCommand
		} else {
			br.StartCommand = []string{"./bin/" + binName}
		}
		br.WorkDir = "artifacts"
		return br, nil

	case bundlefmt.StackDotnet:
		if which("dotnet") == "" {
			return nil, errToolMissing("未检测到 dotnet", "请安装 .NET SDK 8+（https://dotnet.microsoft.com/download）")
		}
		br.Port = cfg.Port
		if br.Port <= 0 {
			br.Port = 5000
		}
		outRel := filepath.Join(".nebula", "build", "dotnet-out", "artifacts")
		outDir := filepath.Join(dir, outRel)
		_ = os.RemoveAll(filepath.Dir(outDir))
		sc := "false"
		if cfg.DotnetSelfContained {
			sc = "true"
		}
		rid := dotnetRID(cfg)
		project := strings.TrimSpace(cfg.DotnetProject)
		if project == "" {
			// choose root *.csproj if unique
			if ents, err := os.ReadDir(dir); err == nil {
				cands := []string{}
				for _, e := range ents {
					if !e.IsDir() && strings.HasSuffix(strings.ToLower(e.Name()), ".csproj") {
						cands = append(cands, e.Name())
					}
				}
				sort.Strings(cands)
				if len(cands) == 1 {
					project = cands[0]
				}
			}
		}
		target := "."
		if project != "" {
			target = project
		}
		cmd := fmt.Sprintf("dotnet publish %s -c Release -r %s --self-contained %s -o %s", target, rid, sc, outRel)
		if cfg.BuildCommand != "" {
			cmd = cfg.BuildCommand
		}
		out, code, _, err := runShell(dir, cmd, env, 10*time.Minute)
		br.BuildCommand = cmd
		br.BuildTool = "dotnet"
		br.BuildVersion = toolVersion("dotnet", "--version")
		if err != nil || code != 0 {
			hint := "请检查 .csproj 与 .NET SDK；如目标架构不是 linux-" + strings.TrimPrefix(rid, "linux-") + "，可在 nebula.config.json 设置 dotnetRid"
			return nil, errLocalVerify(".NET 构建失败："+tailText(out, 1500), hint, map[string]any{"rid": rid})
		}
		// find <name>.dll
		entries, _ := os.ReadDir(outDir)
		dll := ""
		entriesRoot, _ := os.ReadDir(dir)
		csprojName := ""
		for _, e := range entriesRoot {
			if strings.HasSuffix(strings.ToLower(e.Name()), ".csproj") {
				csprojName = strings.TrimSuffix(e.Name(), filepath.Ext(e.Name()))
				break
			}
		}
		for _, e := range entries {
			if strings.HasSuffix(e.Name(), ".dll") && !strings.HasPrefix(e.Name(), "System.") && !strings.HasPrefix(e.Name(), "Microsoft.") {
				if csprojName != "" && e.Name() == csprojName+".dll" {
					dll = e.Name()
					break
				}
				if dll == "" {
					dll = e.Name()
				}
			}
		}
		if dll == "" {
			return nil, errLocalVerify(".NET publish 未找到主程序集 .dll", "请确认 dotnet publish 输出目录 .nebula/build/dotnet-out/artifacts 中存在应用 dll", nil)
		}
		if !cfg.DotnetSelfContained {
			br.Notes = append(br.Notes, ".NET 产物为框架依赖（self-contained=false）：服务器需安装 ASP.NET Core Runtime 8（或将 dotnetSelfContained 设为 true 打包运行时）")
		}
		if cfg.StartCommand != nil {
			br.StartCommand = cfg.StartCommand
		} else {
			br.StartCommand = []string{"dotnet", dll}
		}
		br.WorkDir = "artifacts"
		return br, nil

	case bundlefmt.StackJava:
		br.Port = cfg.Port
		if br.Port <= 0 {
			br.Port = 8080
		}
		outDir := filepath.Join(dir, ".nebula", "build", "java-out", "artifacts")
		_ = os.RemoveAll(filepath.Dir(outDir))
		_ = os.MkdirAll(outDir, 0o755)
		cmd := cfg.BuildCommand
		if cmd == "" {
			if fileExists(filepath.Join(dir, "pom.xml")) {
				if which("mvn") == "" {
					return nil, errToolMissing("未检测到 mvn", "请安装 Maven（https://maven.apache.org/download.cgi）或提供 buildCommand")
				}
				cmd = "mvn -q -DskipTests package"
			} else if fileExists(filepath.Join(dir, "build.gradle")) || fileExists(filepath.Join(dir, "build.gradle.kts")) {
				if fileExists(filepath.Join(dir, "gradlew")) {
					cmd = "./gradlew -q bootJar"
					if !fileExists(filepath.Join(dir, "build.gradle")) {
						// Gradle war fallback: bootJar may not exist for war projects
						cmd = "./gradlew -q bootJar"
					}
				} else if which("gradle") != "" {
					cmd = "gradle -q bootJar"
				} else {
					return nil, errToolMissing("未检测到 gradle", "请安装 Gradle（https://gradle.org/install/）或提供 buildCommand")
				}
			} else {
				return nil, errLocalVerify("Java 项目需要 pom.xml 或 build.gradle", "请在项目根目录提供 Maven 或 Gradle 构建文件", nil)
			}
		}
		if which("java") == "" {
			return nil, errToolMissing("未检测到 java", "请安装 Java 17+（https://adoptium.net）")
		}
		out, code, _, err := runShell(dir, cmd, env, 12*time.Minute)
		br.BuildCommand = cmd
		br.BuildTool = "java"
		br.BuildVersion = toolVersion("java", "-version")
		if err != nil || code != 0 {
			return nil, errLocalVerify("Java 构建失败："+tailText(out, 1500), "请检查 Maven/Gradle 构建日志", nil)
		}
		// find jar/war (exclude -plain/-sources/-javadoc/-original)
		var jars, wars []string
		for _, d := range []string{"target", filepath.Join("build", "libs")} {
			ents, _ := os.ReadDir(filepath.Join(dir, d))
			for _, e := range ents {
				n := e.Name()
				low := strings.ToLower(n)
				if strings.HasSuffix(low, "-plain.jar") || strings.HasSuffix(low, "-sources.jar") || strings.HasSuffix(low, "-javadoc.jar") || strings.HasSuffix(low, "-plain.war") {
					continue
				}
				if strings.HasSuffix(n, ".jar") {
					jars = append(jars, filepath.Join(d, n))
				} else if strings.HasSuffix(n, ".war") {
					wars = append(wars, filepath.Join(d, n))
				}
			}
		}
		sort.Strings(jars)
		sort.Strings(wars)
		src := ""
		if len(jars) > 0 && !cfg.JavaWar {
			src = jars[0]
		} else if len(wars) > 0 {
			// Prefer executable war (has Main-Class) — run with java -jar.
			for _, w := range wars {
				if warHasMainClass(filepath.Join(dir, w)) {
					src = w
					break
				}
			}
			if src == "" {
				return nil, codedError("ND_E_STACK_WAR_NO_MAIN", ExitLocalVerify,
					"war 包缺少 Main-Class（ND_E_STACK_WAR_NO_MAIN）：当前服务器运行时仅支持可执行 jar/war（java -jar）",
					"请在构建中启用 Spring Boot 可执行 jar（默认：mvn package 产出普通 jar，而非 -war 打包），或使用可执行 war（MANIFEST 含 Main-Class）后重新 pack；此前需要外部 Tomcat 的 war 暂不支持自动部署",
					map[string]any{"war": wars[0]})
			}
		} else if len(jars) == 0 {
			return nil, errLocalVerify("Java 构建未找到可执行 jar/war", "请确认 mvn/gradle 输出到 target/ 或 build/libs/", nil)
		}
		ext := filepath.Ext(src)
		dstName := "app" + ext
		if err := copyFileLocal(filepath.Join(dir, src), filepath.Join(outDir, dstName), 0o644); err != nil {
			return nil, err
		}
		if cfg.StartCommand != nil {
			br.StartCommand = cfg.StartCommand
		} else {
			br.StartCommand = []string{"java", "-jar", dstName}
		}
		br.WorkDir = "artifacts"
		return br, nil
	}
	return nil, fmt.Errorf("不支持的技术栈：%s", stack)
}

func goArchHost() string {
	switch runtime.GOARCH {
	case "amd64":
		return "amd64"
	case "arm64":
		return "arm64"
	case "arm":
		return "arm"
	case "386":
		return "386"
	}
	return runtime.GOARCH
}

func warHasMainClass(warPath string) bool {
	// Use Go's zip reader instead of relying on unzip being installed.
	zr, err := openZip(warPath)
	if err == nil {
		defer zr.Close()
		for _, f := range zr.File {
			if strings.EqualFold(f.Name, "META-INF/MANIFEST.MF") {
				rc, err := f.Open()
				if err != nil {
					return false
				}
				raw, _ := io.ReadAll(io.LimitReader(rc, 1<<20))
				_ = rc.Close()
				return strings.Contains(string(raw), "Main-Class")
			}
		}
		return false
	}
	out, err := exec.Command("unzip", "-p", warPath, "META-INF/MANIFEST.MF").Output()
	if err != nil {
		return false
	}
	return strings.Contains(string(out), "Main-Class")
}

func dirHas(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

func tailText(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	return s[len(s)-n:]
}

func npmInstallAndBuild(dir, stack string, env []string, br *buildResult, log func(string)) error {
	if which("npm") == "" {
		return errToolMissing("未检测到 npm", "请安装 Node.js 20+（https://nodejs.org）")
	}
	installCmd := "npm ci --no-audit --no-fund"
	if !fileExists(filepath.Join(dir, "package-lock.json")) {
		installCmd = "npm install --no-audit --no-fund"
	}
	if log != nil {
		log("安装依赖：" + installCmd)
	}
	out, code, _, err := runShell(dir, installCmd, env, 8*time.Minute)
	if err != nil || code != 0 {
		return errLocalVerify("依赖安装失败："+tailText(out, 1200), "请检查网络与 npm 配置（可配置 npm 镜像）", nil)
	}
	buildCmd := "npm run build"
	if stack == bundlefmt.StackNext {
		buildCmd = "NEXT_TELEMETRY_DISABLED=1 npm run build"
	}
	envWith := append(env, "NEXT_TELEMETRY_DISABLED=1")
	if stack == bundlefmt.StackNext {
		envWith = append(envWith, "NEXT_PRIVATE_STANDALONE=true")
	}
	if log != nil {
		log("本地构建：" + buildCmd)
	}
	out, code, dur, err := runShell(dir, buildCmd, envWith, 10*time.Minute)
	br.BuildCommand = buildCmd
	br.BuildTool = "npm"
	br.BuildVersion = toolVersion("node", "--version")
	_ = dur
	if err != nil || code != 0 {
		return errLocalVerify(fmt.Sprintf("构建失败（%s，退出码 %d）：%s", buildCmd, code, tailText(out, 1500)), "请根据构建日志修复后重新 pack", nil)
	}
	return nil
}

func copyStaticSources(dir, srcDir, dst string) error {
	if srcDir == "." {
		skip := map[string]bool{"node_modules": true, ".git": true, ".nebula": true, "dist": true, "build": true, "out": true}
		ents, _ := os.ReadDir(dir)
		for _, e := range ents {
			if skip[e.Name()] || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			p := filepath.Join(dir, e.Name())
			if e.IsDir() {
				if err := copyTree(p, filepath.Join(dst, e.Name())); err != nil {
					return err
				}
			} else if err := copyFileLocal(p, filepath.Join(dst, e.Name()), 0o644); err != nil {
				return err
			}
		}
		return nil
	}
	return copyTree(filepath.Join(dir, srcDir), dst)
}

/* ---------------- local verification ---------------- */

func localVerify(dir string, bundle *bundlefmt.Bundle, br *buildResult, cfg *Config, log func(string)) (bundlefmt.LocalVerify, error) {
	lv := bundlefmt.LocalVerify{OK: false, VerifiedAt: time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), Checks: []bundlefmt.VerifyCheck{}}
	lv.Checks = append(lv.Checks, bundlefmt.VerifyCheck{Name: "build", OK: true, Command: br.BuildCommand, ExitCode: 0, DurationMs: br.BuildDurationMs})
	if cfg.VerifyCommand != "" {
		out, code, dur, err := runShell(dir, cfg.VerifyCommand, nil, 10*time.Minute)
		check := bundlefmt.VerifyCheck{Name: "verify", OK: code == 0 && err == nil, Command: cfg.VerifyCommand, ExitCode: code, DurationMs: dur.Milliseconds()}
		if !check.OK {
			check.Detail = tailText(out, 600)
			lv.Checks = append(lv.Checks, check)
			return lv, errLocalVerify("本地验证命令失败（"+cfg.VerifyCommand+"）："+tailText(out, 800), "请修复 verifyCommand 报告的测试失败后重试", nil)
		}
		lv.Checks = append(lv.Checks, check)
	}
	// Enforce: never connect online databases during local verification.
	localDBEnv, dbWarnings, dbNote, err := prepareLocalDBEnv(dir, bundle, cfg, log)
	if err != nil {
		return lv, err
	}
	if len(dbWarnings) > 0 {
		br.Warnings = append(br.Warnings, dbWarnings...)
	}
	if dbNote != "" {
		br.Notes = append(br.Notes, dbNote)
	}
	// Tools probe persists into localVerify.checks (CONTRACT §2.3).
	{
		tools := detectTools()
		used := []string{}
		for _, t := range tools {
			if t.Installed && (t.Name == "node" || t.Name == "npm" || t.Name == "go" || t.Name == "java" || t.Name == "dotnet" || t.Name == "docker" || t.Name == "mvn" || t.Name == "gradle") {
				used = append(used, t.Name+"="+firstNonEmpty(t.Version, "ok"))
			}
		}
		lv.Checks = append(lv.Checks, bundlefmt.VerifyCheck{Name: "tools", OK: true, Detail: strings.Join(used, "; ")})
	}
	artifactsDir := br.ArtifactsDir
	if bundle.Stack == bundlefmt.StackStatic {
		root := filepath.Join(artifactsDir, filepath.FromSlash(strings.TrimPrefix(bundle.Runtime.Static.Root, "artifacts/")))
		if !fileExists(filepath.Join(root, "index.html")) {
			lv.Checks = append(lv.Checks, bundlefmt.VerifyCheck{Name: "static", OK: false, Detail: "缺少 index.html"})
			return lv, errLocalVerify("本地验证失败：静态站点缺少 index.html", "请确认 staticDir 或构建产物中包含 index.html", nil)
		}
		lv.Checks = append(lv.Checks, bundlefmt.VerifyCheck{Name: "static", OK: true, Detail: "index.html 存在", Status: 200})
		lv.OK = true
		lv.VerifiedAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
		return lv, nil
	}
	// Cross-compiled binaries cannot be executed locally; validate structure instead.
	if bundle.Stack == bundlefmt.StackGo && strings.HasPrefix(strings.Join(bundle.Runtime.StartCommand, " "), "./bin/") {
		arch := targetArch(cfg)
		if arch != goArchHost() {
			rel := strings.TrimPrefix(bundle.Runtime.StartCommand[0], "./")
			binPath := filepath.Join(artifactsDir, filepath.FromSlash(rel))
			raw, rerr := os.ReadFile(binPath)
			if rerr != nil || len(raw) < 4 || raw[0] != 0x7f || string(raw[1:4]) != "ELF" {
				lv.Checks = append(lv.Checks, bundlefmt.VerifyCheck{Name: "health", OK: false, Detail: "交叉编译产物不是 ELF 可执行文件"})
				return lv, errLocalVerify("本地验证失败：交叉编译产物不是 ELF 可执行文件", "请确认 Go 构建成功", nil)
			}
			lv.Checks = append(lv.Checks, bundlefmt.VerifyCheck{Name: "health", OK: true, Detail: "交叉编译目标 " + arch + "（本机 " + goArchHost() + " 无法执行，已校验 ELF 头）", Status: 200})
			lv.LogHash = sha256Hex(raw[:minInt(len(raw), 4096)])
			lv.OK = true
			lv.VerifiedAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
			return lv, nil
		}
	}
	// Process apps: start on a random local port, poll health.
	port := 43100 + int(time.Now().UnixNano()%800)
	for portBusy(port) {
		port++
		if port > 43999 {
			port = 43100
		}
	}
	argv := append([]string(nil), bundle.Runtime.StartCommand...)
	if len(argv) == 0 {
		return lv, errLocalVerify("缺少 startCommand", "请在 nebula.config.json 提供 startCommand", nil)
	}
	if strings.HasPrefix(argv[0], "./") || strings.HasPrefix(argv[0], "bin/") {
		// resolve within artifacts dir
		argv[0] = filepath.Join(artifactsDir, filepath.FromSlash(strings.TrimPrefix(argv[0], "./")))
		if st, err := os.Stat(argv[0]); err != nil || st.Mode()&0o111 == 0 {
			lv.Checks = append(lv.Checks, bundlefmt.VerifyCheck{Name: "health", OK: false, Detail: "可执行文件不存在或不可执行：" + argv[0]})
			return lv, errLocalVerify("本地验证失败：可执行产物不存在或不可执行", "请确认构建产出并设置 0755 权限", nil)
		}
	} else if which(argv[0]) == "" {
		lv.Checks = append(lv.Checks, bundlefmt.VerifyCheck{Name: "health", OK: false, Detail: "缺少运行工具：" + argv[0]})
		return lv, errToolMissing("本地验证需要 "+argv[0]+"，但本机未安装", "请安装 "+argv[0]+" 后重新 pack")
	}
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir = filepath.Join(artifactsDir, filepath.FromSlash(strings.TrimPrefix(br.WorkDir, "artifacts")))
	env := os.Environ()
	for k, v := range bundle.Runtime.Env {
		env = append(env, k+"="+v)
	}
	for k, v := range localDBEnv {
		env = append(env, k+"="+v)
	}
	localData := filepath.Join(dir, ".nebula", "build", "local-data")
	env = append(env,
		fmt.Sprintf("PORT=%d", port), "HOST=0.0.0.0", "HOSTNAME=0.0.0.0",
		fmt.Sprintf("ASPNETCORE_URLS=http://0.0.0.0:%d", port),
		fmt.Sprintf("SERVER_PORT=%d", port),
		"DATA_DIR="+localData,
		"LOCAL_VERIFY=1",
	)
	_ = os.MkdirAll(localData, 0o755)
	cmd.Env = env
	var outBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &outBuf
	start := time.Now()
	if err := cmd.Start(); err != nil {
		lv.Checks = append(lv.Checks, bundlefmt.VerifyCheck{Name: "health", OK: false, Detail: "启动失败：" + err.Error()})
		return lv, errLocalVerify("本地验证失败：无法启动产物："+err.Error(), "请检查 startCommand 与可执行文件权限", nil)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	timeoutSec := bundle.Runtime.Health.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = 30
	}
	healthPath := bundle.Runtime.Health.Path
	if healthPath == "" {
		healthPath = "/"
	}
	url := fmt.Sprintf("http://127.0.0.1:%d%s", port, healthPath)
	client := &http.Client{Timeout: 1500 * time.Millisecond}
	healthy := false
	lastErr := ""
	exited := false
	statusCode := 0
	deadline := time.Now().Add(time.Duration(timeoutSec) * time.Second)
	for time.Now().Before(deadline) {
		select {
		case <-done:
			exited = true
		default:
		}
		if exited {
			lastErr = "进程已退出"
			break
		}
		resp, err := client.Get(url)
		if err != nil {
			lastErr = err.Error()
		} else {
			_ = resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 400 {
				healthy = true
				statusCode = resp.StatusCode
				break
			}
			lastErr = fmt.Sprintf("HTTP %d", resp.StatusCode)
		}
		time.Sleep(250 * time.Millisecond)
	}
	// terminate process group/timeout
	if cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
	if !exited {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
	}
	dur := time.Since(start)
	output := outBuf.String()
	// detect config mismatch hints for user
	if !healthy {
		lv.Checks = append(lv.Checks, bundlefmt.VerifyCheck{Name: "health", OK: false, Port: port, HealthPath: healthPath, DurationMs: dur.Milliseconds(), Detail: lastErr + " " + tailText(output, 400)})
		hint := ""
		low := strings.ToLower(output)
		if strings.Contains(low, "database_url") || strings.Contains(low, "econnrefused") || strings.Contains(low, "password authentication failed") {
			hint = "（疑似数据库环境变量配置问题：请检查 bundle.databases[].env 中的变量名与应用读取的一致）"
		}
		return lv, errLocalVerify(fmt.Sprintf("本地验证失败：启动后 %ds 内健康检查 %s 未通过：%s%s\n启动输出：%s", timeoutSec, url, lastErr, hint, tailText(output, 800)),
			"修复后在本地重新运行 nebula pack；本地验证未通过不能发布", map[string]any{"port": port, "healthPath": healthPath, "logTail": splitTailLines(output, 30)})
	}
	lv.Checks = append(lv.Checks, bundlefmt.VerifyCheck{Name: "health", OK: true, Port: port, HealthPath: healthPath, Status: statusCode, DurationMs: dur.Milliseconds()})
	lv.LogHash = sha256Hex([]byte(output))
	lv.OK = true
	lv.VerifiedAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	return lv, nil
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func splitTailLines(s string, n int) []string {
	s = strings.TrimRight(s, "\n")
	if s == "" {
		return []string{}
	}
	lines := strings.Split(s, "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return lines
}

func portBusy(port int) bool {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return true
	}
	_ = ln.Close()
	return false
}

func sha256Hex(b []byte) string { return bundlefmt.SHA256Hex(b) }

// sha256FileLocal streams a file through sha256 (large artifacts never loaded fully into memory).
func sha256FileLocal(p string) (string, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// isLocalDBURL reports whether a database URL points at localhost only
// (used by --db-url-env; remote URLs are never allowed for local verification).
func isLocalDBURL(raw string) bool {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return false
	}
	if strings.HasPrefix(raw, "postgres://") || strings.HasPrefix(raw, "postgresql://") || strings.HasPrefix(raw, "mysql://") {
		u, err := url.Parse(raw)
		if err != nil {
			return false
		}
		host := strings.ToLower(u.Hostname())
		return host == "localhost" || host == "127.0.0.1" || host == "::1" || strings.HasPrefix(u.Host, "/")
	}
	// unix socket DSN like postgres:///db?host=/tmp or host=/var/run/postgresql
	low := strings.ToLower(raw)
	return strings.Contains(low, "host=/tmp") || strings.Contains(low, "host=/var/run/postgresql") || strings.Contains(low, "host=/run/mysqld")
}

// prepareLocalDBEnv creates disposable local databases (Docker if available,
// SQLite-compatible placeholder otherwise) and returns env values for the local
// verification process. Online database URLs in .env are never used.
func prepareLocalDBEnv(dir string, bundle *bundlefmt.Bundle, cfg *Config, log func(string)) (map[string]string, []string, string, error) {
	env := map[string]string{}
	warnings := []string{}
	note := ""
	if len(bundle.Databases) == 0 {
		return env, warnings, note, nil
	}
	// --db-url-env NAME or NEBULA_DEPLOY_LOCAL_DB_URL: use an explicit local
	// temporary DB URL supplied by the developer (must be localhost).
	explicitVar := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_DB_URL_ENV"))
	if explicitVar != "" {
		val := strings.TrimSpace(os.Getenv(explicitVar))
		if val == "" {
			return env, warnings, note, errLocalVerify("--db-url-env 指定的环境变量 "+explicitVar+" 为空", "请先导出该变量为本机临时数据库连接串，例如 postgres://user:pass@127.0.0.1:5432/testdb", nil)
		}
		if !isLocalDBURL(val) {
			return env, warnings, note, errLocalVerify("--db-url-env 指定的数据库不是本机数据库（仅允许 localhost/127.0.0.1/::1/unix socket）", "本地验证禁止连接线上数据库；请使用本机临时数据库连接串", nil)
		}
		for _, db := range bundle.Databases {
			if db.Env["url"] != "" {
				env[db.Env["url"]] = val
			} else {
				injectLocalEnv(env, db.Env, "127.0.0.1", 5432, "local_verify", "local", "local", db.Engine)
			}
		}
		warnings = append(warnings, "本地验证使用 --db-url-env 指定的本机临时数据库（不会连接线上库）")
		return env, warnings, note, nil
	}
	dockerBin := which("docker")
	if dockerBin == "" {
		dockerBin = which("podman")
	}
	for _, db := range bundle.Databases {
		if db.Mode == "external" {
			warnings = append(warnings, "数据库 "+db.Key+" 为外部库：本地验证不会连接线上库，仅注入占位连接串")
			injectLocalEnv(env, db.Env, "127.0.0.1", 1, "local_verify", "local", "local", db.Engine)
			continue
		}
		if dockerBin != "" && dockerAvailableLocal(dockerBin) {
			port := 44100 + int(time.Now().UnixNano()%500)
			for portBusy(port) {
				port++
				if port > 44699 {
					port = 44100
				}
			}
			image := "postgres:16"
			if db.Engine == "mysql" {
				image = "mysql:8"
			}
			if custom := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_LOCALDB_IMAGE_" + strings.ToUpper(db.Engine))); custom != "" {
				image = custom
			}
			// Only start containers for images that exist locally or can be pulled quickly.
			name := fmt.Sprintf("nebula-deploy-localverify-%s-%d", sanitizeLocal(db.Key), time.Now().UnixNano()%100000)
			pass := randomLocal(16)
			if log != nil {
				log("启动本地临时数据库（" + image + "）…")
			}
			ok := runDockerLocal(dockerBin, db.Engine, name, image, port, pass)
			if ok {
				injectLocalEnv(env, db.Env, "127.0.0.1", port, "verifydb", "verifyuser", pass, db.Engine)
				warnings = append(warnings, fmt.Sprintf("本地验证使用临时 %s 容器（端口 %d），验证结束后销毁；不会连接线上库", db.Engine, port))
				registerLocalCleanup(dockerBin, name)
				continue
			}
			_ = exec.Command(dockerBin, "rm", "-f", name).Run()
		}
		// fallback: SQLite-compatible stub with placeholder values (never a real DB)
		warnings = append(warnings, "未检测到可用 Docker/Podman（或镜像拉取失败）：数据库 "+db.Key+" 本地验证使用本机占位配置（不会连接线上库）；如需真实数据库验证请安装 Docker，或使用 nebula dev-db / --db-url-env 指定本机临时库")
		note = "本地验证使用临时占位数据库配置（不会连接线上库）"
		injectLocalEnv(env, db.Env, "127.0.0.1", 1, "local_verify", "local", "local", db.Engine)
	}
	return env, warnings, note, nil
}

func runDockerLocal(dockerBin, engine, name, image string, port int, pass string) bool {
	_ = exec.Command(dockerBin, "rm", "-f", name).Run()
	// Ensure the image is present; try pull with a bounded timeout.
	if exec.Command(dockerBin, "image", "inspect", image).Run() != nil {
		if err := exec.Command(dockerBin, "pull", image).Run(); err != nil {
			return false
		}
	}
	var args []string
	if engine == "postgres" {
		args = []string{"run", "-d", "--name", name, "-e", "POSTGRES_PASSWORD=" + pass, "-e", "POSTGRES_DB=verifydb", "-e", "POSTGRES_USER=verifyuser", "-p", fmt.Sprintf("127.0.0.1:%d:5432", port), image}
	} else {
		args = []string{"run", "-d", "--name", name, "-e", "MYSQL_ROOT_PASSWORD=" + pass, "-e", "MYSQL_DATABASE=verifydb", "-e", "MYSQL_USER=verifyuser", "-e", "MYSQL_PASSWORD=" + pass, "-p", fmt.Sprintf("127.0.0.1:%d:3306", port), image}
	}
	if err := exec.Command(dockerBin, args...).Run(); err != nil {
		return false
	}
	deadline := time.Now().Add(45 * time.Second)
	for time.Now().Before(deadline) {
		var probe *exec.Cmd
		if engine == "postgres" {
			probe = exec.Command(dockerBin, "exec", name, "pg_isready", "-U", "verifyuser", "-d", "verifydb")
		} else {
			probe = exec.Command(dockerBin, "exec", "-e", "MYSQL_PWD="+pass, name, "mysqladmin", "ping", "-u", "verifyuser", "--silent")
		}
		if probe.Run() == nil {
			return true
		}
		time.Sleep(500 * time.Millisecond)
	}
	return false
}

func dockerAvailableLocal(bin string) bool {
	cmd := exec.Command(bin, "info", "--format", "{{.ServerVersion}}")
	return cmd.Run() == nil
}

var localDBContainers []localDBContainer

type localDBContainer struct {
	bin, name, engine string
	port              int
	user, pass, db    string
}

// CleanupLocalDBs removes temporary local verification database containers.
func CleanupLocalDBs() {
	for _, c := range localDBContainers {
		_ = exec.Command(c.bin, "rm", "-f", c.name).Run()
	}
	localDBContainers = nil
}

func registerLocalCleanup(dockerBin, name string) {
	localDBContainers = append(localDBContainers, localDBContainer{bin: dockerBin, name: name})
}

func injectLocalEnv(env map[string]string, names map[string]string, host string, port int, dbName, user, pass, engine string) {
	if names["url"] != "" {
		scheme := "postgres"
		q := "?sslmode=disable"
		if engine == "mysql" {
			scheme = "mysql"
			q = "?charset=utf8mb4"
		}
		env[names["url"]] = fmt.Sprintf("%s://%s:%s@%s:%d/%s%s", scheme, user, pass, host, port, dbName, q)
		return
	}
	if names["host"] != "" {
		env[names["host"]] = host
	}
	if names["port"] != "" {
		env[names["port"]] = fmt.Sprint(port)
	}
	if names["database"] != "" {
		env[names["database"]] = dbName
	}
	if names["username"] != "" {
		env[names["username"]] = user
	}
	if names["password"] != "" {
		env[names["password"]] = pass
	}
}

func sanitizeLocal(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return "db"
	}
	return b.String()
}

func randomLocal(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)[:n]
}

/* ---------------- package assembly ---------------- */

// packProject builds the project, runs local verification, writes bundle.json
// and the .ndpack archive, returning paths.
func packProject(dir string, outDir string, skipVerify bool, log func(string)) (bundlePath, packPath string, bundle *bundlefmt.Bundle, err error) {
	cfg, err := loadConfigFile(dir)
	if err != nil {
		return "", "", nil, err
	}
	stack := detectStack(dir, cfg)
	if stack == "" {
		return "", "", nil, errLocalVerify("无法识别项目技术栈：支持 static / node / next / dotnet / go / java", "请在 nebula.config.json 中用 \"stack\" 显式指定技术栈", map[string]any{"supported": []string{"static", "node", "next", "dotnet", "go", "java"}})
	}
	if !bundlefmt.StackSupported(stack) {
		return "", "", nil, errLocalVerify("不支持的技术栈："+stack, "支持 static / node / next / dotnet / go / java", nil)
	}
	appName := cfg.App
	if appName == "" {
		appName = filepath.Base(dir)
	}
	appName = strings.ToLower(regexp.MustCompile(`[^a-zA-Z0-9-]`).ReplaceAllString(appName, "-"))
	appName = strings.Trim(appName, "-")
	reApp := regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,30}$`)
	if !reApp.MatchString(appName) {
		return "", "", nil, errLocalVerify(fmt.Sprintf("应用名 %q 不合法（需 2–31 位小写字母/数字/连字符）", appName), "请在 nebula.config.json 设置 app（如 \"my-app\"）", map[string]any{"field": "app"})
	}
	// Stack toolchain check with friendly hint.
	tools := detectTools()
	ready, missing := stackReady(dir, stack, tools)
	if !ready {
		parts := []string{}
		for _, m := range missing {
			parts = append(parts, m+"："+toolHint(tools, m))
		}
		return "", "", nil, errToolMissing("本地缺少构建工具 "+strings.Join(missing, "、")+"："+strings.Join(parts, "；"), strings.Join(parts, "；"))
	}
	if log == nil {
		log = func(string) {}
	}
	buildStart := time.Now()
	br, err := buildStack(dir, cfg, stack, log)
	if err != nil {
		// Ensure errors are coded so exit codes follow CONTRACT §12.
		return "", "", nil, err
	}
	br.BuildDurationMs = time.Since(buildStart).Milliseconds()
	var artifactsDir string
	switch stack {
	case bundlefmt.StackStatic:
		artifactsDir = filepath.Join(dir, ".nebula", "build", "static-out")
	case bundlefmt.StackNode:
		artifactsDir = filepath.Join(dir, ".nebula", "build", "node-out", "artifacts")
	case bundlefmt.StackNext:
		artifactsDir = filepath.Join(dir, ".nebula", "build", "next-out", "artifacts")
		br.StaticRoot = ""
	case bundlefmt.StackGo:
		artifactsDir = filepath.Join(dir, ".nebula", "build", "go-out", "artifacts")
	case bundlefmt.StackDotnet:
		artifactsDir = filepath.Join(dir, ".nebula", "build", "dotnet-out", "artifacts")
	case bundlefmt.StackJava:
		artifactsDir = filepath.Join(dir, ".nebula", "build", "java-out", "artifacts")
	}
	br.ArtifactsDir = artifactsDir
	// Health config
	health := bundlefmt.HealthSpec{Path: "/", TimeoutSec: 30, IntervalMs: 500, Checks: 3}
	if cfg.Health != nil {
		if cfg.Health.Path != "" {
			health.Path = cfg.Health.Path
		}
		if cfg.Health.TimeoutSec > 0 {
			health.TimeoutSec = cfg.Health.TimeoutSec
		}
		if cfg.Health.IntervalMs > 0 {
			health.IntervalMs = cfg.Health.IntervalMs
		}
		if cfg.Health.Checks > 0 {
			health.Checks = cfg.Health.Checks
		}
	}
	port := br.Port
	if port <= 0 {
		port = 3000
	}
	// Migrations
	migrations := []bundlefmt.MigrationSpec{}
	migDir := cfg.MigrationsDir
	if migDir == "" && dirHas(filepath.Join(dir, "migrations")) {
		migDir = "migrations"
	}
	if migDir != "" {
		if ents, err := os.ReadDir(filepath.Join(dir, migDir)); err == nil {
			idx := 0
			names := []string{}
			for _, e := range ents {
				if e.IsDir() || !strings.HasSuffix(strings.ToLower(e.Name()), ".sql") {
					continue
				}
				names = append(names, e.Name())
			}
			sort.Strings(names)
			for _, n := range names {
				idx++
				raw, _ := os.ReadFile(filepath.Join(dir, migDir, n))
				migrations = append(migrations, bundlefmt.MigrationSpec{
					Name: n, Path: "migrations/" + n, SHA256: sha256Hex(raw), Order: idx,
				})
			}
		}
	}
	// Databases
	databases := mergeConfiguredDatabases(cfg.Databases, detectDatabases(dir))
	// Artifacts list
	artifacts := []bundlefmt.ArtifactSpec{}
	err = filepath.Walk(artifactsDir, func(p string, info os.FileInfo, werr error) error {
		if werr != nil {
			return werr
		}
		if info.IsDir() {
			return nil
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return nil
		}
		rel, _ := filepath.Rel(artifactsDir, p)
		relSlash := "artifacts/" + filepath.ToSlash(rel)
		sum, serr := sha256FileLocal(p)
		if serr != nil {
			return serr
		}
		mode := "0644"
		if info.Mode()&0o111 != 0 {
			mode = "0755"
		}
		artifacts = append(artifacts, bundlefmt.ArtifactSpec{Path: relSlash, SHA256: sum, Size: info.Size(), Mode: mode})
		return nil
	})
	if err != nil {
		return "", "", nil, err
	}
	if len(artifacts) == 0 {
		return "", "", nil, errLocalVerify("构建产物为空：没有可打包的文件", "请检查构建命令与输出目录", nil)
	}
	sort.Slice(artifacts, func(i, j int) bool { return artifacts[i].Path < artifacts[j].Path })
	// Runtime spec
	rt := bundlefmt.RuntimeSpec{
		StartCommand: br.StartCommand, Port: port, Health: health, Env: cfg.Env,
		Resources: bundlefmt.Resources{MemoryMb: 512, CPU: 1.0, Pids: 128},
	}
	if stack == bundlefmt.StackStatic {
		rt.StartCommand = nil
		rt.Static = &bundlefmt.StaticSpec{Root: br.StaticRoot}
	}
	if br.WorkDir != "" {
		rt.WorkDir = br.WorkDir
	}
	if rt.Env == nil {
		rt.Env = map[string]string{}
	}
	// envNames: bundle runtime env + declared database env variable names
	envNames := []string{}
	for k := range rt.Env {
		envNames = append(envNames, k)
	}
	for _, db := range databases {
		for _, v := range db.Env {
			if v != "" {
				envNames = append(envNames, v)
			}
		}
	}
	sort.Strings(envNames)
	rt.EnvNames = envNames
	// load project binding if any
	proj, _ := loadProject(dir)
	appRef := bundlefmt.AppRef{Name: appName}
	if cfg.Environment != "" {
		appRef.Environment = cfg.Environment
	} else {
		appRef.Environment = "prod"
	}
	if proj != nil {
		if proj.AppID != "" {
			appRef.AppID = proj.AppID
		}
		if proj.ProjectID != "" {
			appRef.ProjectID = proj.ProjectID
		}
		if proj.Environment != "" && cfg.Environment == "" {
			appRef.Environment = proj.Environment
		}
		if proj.Name != "" && cfg.App == "" {
			appRef.Name = proj.Name
		}
	}
	if cfg.Environment == "" && os.Getenv("NEBULA_DEPLOY_ENVIRONMENT") != "" {
		appRef.Environment = os.Getenv("NEBULA_DEPLOY_ENVIRONMENT")
	}
	bundle = &bundlefmt.Bundle{
		SchemaVersion: bundlefmt.SchemaVersion,
		App:           appRef,
		Stack:         stack,
		StackVersion:  "1",
		Runtime:       rt,
		Databases:     databases,
		Migrations:    migrations,
		Artifacts:     artifacts,
		CreatedAt:     time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
	}
	if bundle.Databases == nil {
		bundle.Databases = []bundlefmt.DatabaseSpec{}
	}
	bundle.Hashes = bundlefmt.ComputeHashes(bundle)
	if skipVerify {
		return "", "", nil, errors.New("--skip-verify 不被允许：本地验证是发布前置条件")
	}
	lv, verr := localVerify(dir, bundle, br, cfg, log)
	if verr != nil {
		return "", "", nil, verr
	}
	bundle.LocalVerify = lv
	bundle.Build = bundlefmt.BuildInfo{
		Tool: br.BuildTool, ToolVersion: br.BuildVersion, OS: runtime.GOOS, Arch: runtime.GOARCH,
		Command: br.BuildCommand, DurationMs: br.BuildDurationMs,
	}
	if out, err := exec.Command("git", "-C", dir, "rev-parse", "--short", "HEAD").Output(); err == nil {
		branch, _ := exec.Command("git", "-C", dir, "rev-parse", "--abbrev-ref", "HEAD").Output()
		dirtyOut, _ := exec.Command("git", "-C", dir, "status", "--porcelain").Output()
		bundle.Git = &bundlefmt.GitInfo{Commit: strings.TrimSpace(string(out)), Branch: strings.TrimSpace(string(branch)), Dirty: strings.TrimSpace(string(dirtyOut)) != ""}
	}
	bundle.Hashes = bundlefmt.ComputeHashes(bundle)
	bundle.BundleID = bundlefmt.ComputeBundleID(bundle)
	// Write bundle.json
	buildDir := filepath.Join(dir, ".nebula", "build")
	_ = os.MkdirAll(buildDir, 0o755)
	bundlePath = filepath.Join(buildDir, "bundle.json")
	raw, _ := json.MarshalIndent(bundle, "", "  ")
	if err := os.WriteFile(bundlePath, raw, 0o644); err != nil {
		return "", "", nil, err
	}
	// Write .ndpack tar.gz (bundle.json + artifacts/ + migrations/)
	if outDir == "" {
		outDir = filepath.Join(dir, ".nebula", "dist")
	}
	_ = os.MkdirAll(outDir, 0o755)
	packPath = filepath.Join(outDir, fmt.Sprintf("%s-%s.ndpack", appName, time.Now().UTC().Format("20060102-150405")))
	if err := writePack(packPath, raw, artifactsDir, dir, cfg.MigrationsDir, migDir, migrations); err != nil {
		return "", "", nil, err
	}
	// Persist warnings/notes alongside bundle for CLI reporting.
	lastBuildNotes = append(append([]string{}, br.Warnings...), br.Notes...)
	return bundlePath, packPath, bundle, nil
}

// lastBuildNotes holds build warnings/notes of the most recent packProject call.
var lastBuildNotes []string

func writePack(packPath string, bundleRaw []byte, artifactsDir, projectDir, cfgMigDir, migDir string, migrations []bundlefmt.MigrationSpec) error {
	f, err := os.Create(packPath)
	if err != nil {
		return err
	}
	gz := gzip.NewWriter(f)
	tw := tar.NewWriter(gz)
	addFile := func(name string, data []byte, mode int64) error {
		hdr := &tar.Header{Name: name, Mode: mode, Size: int64(len(data)), ModTime: time.Now(), Typeflag: tar.TypeReg}
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		_, err := tw.Write(data)
		return err
	}
	addFileStream := func(name, src string, size int64, mode int64) error {
		hdr := &tar.Header{Name: name, Mode: mode, Size: size, ModTime: time.Now(), Typeflag: tar.TypeReg}
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		in, err := os.Open(src)
		if err != nil {
			return err
		}
		defer in.Close()
		n, err := io.Copy(tw, in)
		if err != nil {
			return err
		}
		if n != size {
			return fmt.Errorf("读取产物文件时大小变化：%s", name)
		}
		return nil
	}
	if err := addFile("bundle.json", bundleRaw, 0o644); err != nil {
		f.Close()
		return err
	}
	var walkErr error
	filepath.Walk(artifactsDir, func(p string, info os.FileInfo, err error) error {
		if err != nil || walkErr != nil {
			return nil
		}
		if info.IsDir() || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return nil
		}
		rel, _ := filepath.Rel(artifactsDir, p)
		mode := int64(0o644)
		if info.Mode()&0o111 != 0 {
			mode = 0o755
		}
		if err := addFileStream("artifacts/"+filepath.ToSlash(rel), p, info.Size(), mode); err != nil {
			walkErr = err
		}
		return nil
	})
	if walkErr != nil {
		f.Close()
		return walkErr
	}
	for _, m := range migrations {
		base := filepath.Base(m.Name)
		srcDir := migDir
		if srcDir == "" {
			srcDir = "migrations"
		}
		data, err := os.ReadFile(filepath.Join(projectDir, srcDir, base))
		if err != nil {
			f.Close()
			return err
		}
		if err := addFile("migrations/"+base, data, 0o644); err != nil {
			f.Close()
			return err
		}
	}
	if err := tw.Close(); err != nil {
		f.Close()
		return err
	}
	if err := gz.Close(); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}
