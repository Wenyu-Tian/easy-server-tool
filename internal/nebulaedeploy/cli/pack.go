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
	"net/http"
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
	if err != nil {
		return ""
	}
	line := strings.TrimSpace(strings.Split(string(out), "\n")[0])
	if len(line) > 80 {
		line = line[:80]
	}
	return line
}

func detectTools() []ToolInfo {
	type spec struct {
		name, bin string
		args      []string
		hint      string
		needs     []string
	}
	specs := []spec{
		{"node", "node", []string{"--version"}, "请安装 Node.js 20+（https://nodejs.org）", nil},
		{"npm", "npm", []string{"--version"}, "随 Node.js 一起安装", nil},
		{"go", "go", []string{"version"}, "请安装 Go 1.21+（https://go.dev/dl/）", nil},
		{"java", "java", []string{"-version"}, "请安装 Java 17+（JRE 即可运行，构建需要 JDK）", nil},
		{"mvn", "mvn", []string{"-version"}, "Maven 或 Gradle 二选一", nil},
		{"gradle", "gradle", []string{"--version"}, "Maven 或 Gradle 二选一", nil},
		{"dotnet", "dotnet", []string{"--version"}, "请安装 .NET SDK 8+（https://dotnet.microsoft.com/download）", nil},
		{"docker", "docker", []string{"--version"}, "可选：用于本地临时数据库验证", nil},
		{"tar", "tar", []string{"--version"}, "系统自带", nil},
		{"git", "git", []string{"--version"}, "可选：记录提交信息", nil},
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

/* ---------------- database env variable detection ---------------- */

var reEnvKey = regexp.MustCompile(`^[A-Z][A-Z0-9_]*$`)
var reURLInValue = regexp.MustCompile(`(?i)\b(postgres(?:ql)?|mysql)://`)
var reJdbc = regexp.MustCompile(`(?i)jdbc:(postgresql|mysql)://`)
var rePgURL = regexp.MustCompile(`(?i)^postgres(?:ql)?://`)
var reMysqlURL = regexp.MustCompile(`(?i)^mysql://`)
var reGetenv = regexp.MustCompile(`(?:process\.env|import\.meta\.env|os\.Getenv|os\.getenv|ENV\[|getenv|GetEnv|env\(|Environment\.GetEnvironmentVariable)\s*[\.\(\[]\s*["']?([A-Z][A-Z0-9_]{2,})["']?`)
var reEnvCall = regexp.MustCompile(`env\(\s*["']([A-Z][A-Z0-9_]{2,})["']\s*\)`)
var rePlaceholder = regexp.MustCompile(`\$\{([A-Z][A-Z0-9_]{2,})(?::?[-:][^}]*)?\}`)

type detectedDB struct {
	Engine   string
	URLVars  []string
	PartVars map[string]string
	Sources  []string
}

func parseEnvFile(dir, name string, out *map[string]string) {
	text := readText(filepath.Join(dir, name), 1<<20)
	if text == "" {
		return
	}
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") || !strings.Contains(line, "=") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		eq := strings.Index(line, "=")
		k := strings.TrimSpace(line[:eq])
		if !reEnvKey.MatchString(k) {
			continue
		}
		v := strings.TrimSpace(line[eq+1:])
		v = strings.Trim(v, `"'`)
		if _, exists := (*out)[k]; !exists {
			(*out)[k] = v
		}
	}
}

func scanDockerCompose(dir string) (engines []string, vars []string, sources []string) {
	for _, name := range []string{"docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"} {
		text := readText(filepath.Join(dir, name), 1<<20)
		if text == "" {
			continue
		}
		lines := strings.Split(text, "\n")
		for i, line := range lines {
			low := strings.ToLower(line)
			if strings.Contains(low, "image:") {
				if strings.Contains(low, "postgres") {
					engines = append(engines, "postgres")
					sources = append(sources, name+":"+fmt.Sprint(i+1))
				} else if strings.Contains(low, "mysql") || strings.Contains(low, "mariadb") {
					engines = append(engines, "mysql")
					sources = append(sources, name+":"+fmt.Sprint(i+1))
				}
			}
			trim := strings.TrimSpace(line)
			trim = strings.TrimPrefix(trim, "-")
			trim = strings.TrimSpace(trim)
			trim = strings.Trim(trim, `"'`)
			if idx := strings.Index(trim, ":"); idx > 0 {
				k := strings.TrimSpace(trim[:idx])
				v := strings.TrimSpace(trim[idx+1:])
				if reEnvKey.MatchString(k) && (strings.Contains(k, "DATABASE") || strings.Contains(k, "POSTGRES") || strings.Contains(k, "MYSQL") || strings.Contains(k, "DB_")) {
					if strings.HasSuffix(k, "_PASSWORD") || strings.HasSuffix(k, "_USER") || strings.HasSuffix(k, "_NAME") || strings.HasSuffix(k, "_DB") {
						continue
					}
					vars = append(vars, k)
					sources = append(sources, name+":"+fmt.Sprint(i+1))
					if reURLInValue.MatchString(v) || strings.Contains(v, "://") {
						if strings.HasPrefix(strings.ToLower(v), "mysql") {
							engines = append(engines, "mysql")
						} else if strings.HasPrefix(strings.ToLower(v), "postgres") {
							engines = append(engines, "postgres")
						}
					}
				}
			}
		}
	}
	return
}

// detectDatabases scans .env files, docker-compose, framework configs and
// source files for database env variable names. Values are never emitted.
func detectDatabases(dir string) []bundlefmt.DatabaseSpec {
	envFiles := map[string]string{}
	for _, name := range []string{".env.example", ".env", ".env.local", ".env.production", ".env.production.example"} {
		parseEnvFile(dir, name, &envFiles)
	}
	found := map[string]*detectedDB{}
	get := func(engine string) *detectedDB {
		d := found[engine]
		if d == nil {
			d = &detectedDB{Engine: engine, PartVars: map[string]string{}}
			found[engine] = d
		}
		return d
	}
	// 1) env files
	for k, v := range envFiles {
		lowK := strings.ToLower(k)
		if !(strings.Contains(lowK, "database") || strings.Contains(lowK, "postgres") || strings.Contains(lowK, "mysql") || strings.HasPrefix(lowK, "db_") || strings.Contains(lowK, "db_url") || strings.Contains(lowK, "dsn")) {
			continue
		}
		if strings.HasSuffix(lowK, "_password") || strings.HasSuffix(lowK, "_user") || strings.HasSuffix(lowK, "_username") || strings.HasSuffix(lowK, "_name") || strings.HasSuffix(lowK, "_host") || strings.HasSuffix(lowK, "_port") || strings.HasSuffix(lowK, "_database") {
			continue
		}
		if strings.Contains(lowK, "url") || strings.Contains(lowK, "dsn") || reURLInValue.MatchString(v) || reJdbc.MatchString(v) {
			eng := "postgres"
			if reMysqlURL.MatchString(v) || strings.Contains(strings.ToLower(v), "jdbc:mysql") || strings.Contains(lowK, "mysql") {
				eng = "mysql"
			}
			if rePgURL.MatchString(v) || strings.Contains(strings.ToLower(v), "jdbc:postgresql") || strings.Contains(lowK, "postgres") || strings.Contains(lowK, "pg") {
				eng = "postgres"
			}
			d := get(eng)
			d.URLVars = append(d.URLVars, k)
			d.Sources = append(d.Sources, ".env.example:"+k)
		}
	}
	// 2) docker-compose
	composeEngines, composeVars, composeSources := scanDockerCompose(dir)
	for _, k := range composeVars {
		eng := "postgres"
		if strings.Contains(strings.ToLower(k), "mysql") {
			eng = "mysql"
		}
		if len(composeEngines) == 1 {
			eng = composeEngines[0]
		}
		d := get(eng)
		if d.URLVars == nil || len(d.URLVars) == 0 {
			d.URLVars = append(d.URLVars, k)
		}
		d.Sources = append(d.Sources, composeSources...)
	}
	if len(composeEngines) > 0 && len(composeVars) == 0 {
		d := get(composeEngines[0])
		d.Sources = append(d.Sources, composeSources...)
	}
	// 3) framework configs
	prisma := readText(filepath.Join(dir, "prisma", "schema.prisma"), 1<<20)
	if prisma != "" {
		eng := "postgres"
		if strings.Contains(strings.ToLower(prisma), `provider = "mysql"`) || strings.Contains(strings.ToLower(prisma), `provider = "mariadb"`) {
			eng = "mysql"
		}
		for _, m := range reEnvCall.FindAllStringSubmatch(prisma, -1) {
			d := get(eng)
			d.URLVars = append(d.URLVars, m[1])
			d.Sources = append(d.Sources, "prisma/schema.prisma:"+m[1])
		}
	}
	// Spring application.properties / yml
	for _, name := range []string{"src/main/resources/application.properties", "src/main/resources/application.yml", "src/main/resources/application.yaml"} {
		text := readText(filepath.Join(dir, name), 1<<20)
		if text == "" {
			continue
		}
		eng := "postgres"
		if strings.Contains(strings.ToLower(text), "jdbc:mysql") || strings.Contains(strings.ToLower(text), "mysql") {
			eng = "mysql"
		}
		for _, m := range rePlaceholder.FindAllStringSubmatch(text, -1) {
			k := m[1]
			d := get(eng)
			lowK := strings.ToLower(k)
			switch {
			case strings.HasSuffix(lowK, "_PASSWORD") || strings.HasSuffix(lowK, "PASSWORD"):
				d.PartVars["password"] = k
			case strings.HasSuffix(lowK, "_USER") || strings.HasSuffix(lowK, "_USERNAME") || strings.HasSuffix(lowK, "USERNAME"):
				d.PartVars["username"] = k
			case strings.HasSuffix(lowK, "_HOST"):
				d.PartVars["host"] = k
			case strings.HasSuffix(lowK, "_PORT"):
				d.PartVars["port"] = k
			case strings.HasSuffix(lowK, "_NAME") || strings.HasSuffix(lowK, "_DATABASE") || strings.HasSuffix(lowK, "_DB"):
				d.PartVars["database"] = k
			}
			d.Sources = append(d.Sources, name+":"+k)
		}
	}
	// .NET appsettings*.json connection strings
	for _, name := range []string{"appsettings.json", "appsettings.Production.json"} {
		text := readText(filepath.Join(dir, name), 1<<20)
		if text == "" {
			continue
		}
		var m map[string]any
		if json.Unmarshal([]byte(text), &m) == nil {
			if cs, ok := m["ConnectionStrings"].(map[string]any); ok {
				for cname, cv := range cs {
					if s, ok := cv.(string); ok {
						eng := "postgres"
						if strings.Contains(strings.ToLower(s), "mysql") || strings.Contains(strings.ToLower(cname), "mysql") {
							eng = "mysql"
						}
						d := get(eng)
						matches := rePlaceholder.FindAllStringSubmatch(s, -1)
						if len(matches) > 0 {
							for _, mm := range matches {
								d.URLVars = append(d.URLVars, mm[1])
								d.Sources = append(d.Sources, name+":ConnectionStrings."+cname)
							}
						} else if strings.Contains(s, "Server=") || strings.Contains(s, "Host=") {
							// no env reference; skip
						}
					}
				}
			}
		}
	}
	// 4) source files (bounded walk, skip node_modules/.git/.nebula)
	var sourceExts = map[string]bool{".js": true, ".mjs": true, ".cjs": true, ".ts": true, ".tsx": true, ".jsx": true, ".go": true, ".py": true, ".cs": true, ".java": true, ".kt": true, ".php": true, ".rb": true}
	_ = filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		if info.IsDir() {
			base := info.Name()
			if base == "node_modules" || base == ".git" || base == ".nebula" || base == "vendor" || base == "dist" || base == "bin" || base == "obj" || base == "target" || base == ".next" {
				return filepath.SkipDir
			}
			return nil
		}
		if info.Size() > 2<<20 || !sourceExts[strings.ToLower(filepath.Ext(p))] {
			return nil
		}
		text := readText(p, 2<<20)
		if !strings.Contains(strings.ToLower(text), "database") && !strings.Contains(strings.ToLower(text), "postgres") && !strings.Contains(strings.ToLower(text), "mysql") && !strings.Contains(strings.ToLower(text), "db_host") && !strings.Contains(strings.ToLower(text), "dsn") {
			return nil
		}
		rel, _ := filepath.Rel(dir, p)
		eng := "postgres"
		lowText := strings.ToLower(text)
		if strings.Contains(lowText, "mysql") && !strings.Contains(lowText, "postgres") {
			eng = "mysql"
		}
		// collect env names near database references
		names := []string{}
		for _, m := range reGetenv.FindAllStringSubmatch(text, -1) {
			names = append(names, m[1])
		}
		if strings.Contains(lowText, "envconfig") || strings.Contains(lowText, "viper") {
			for _, m := range regexp.MustCompile(`(?i)(?:envconfig|default|mapstructure):"([A-Z_]+)"`).FindAllStringSubmatch(text, -1) {
				names = append(names, m[1])
			}
		}
		for _, k := range names {
			lowK := strings.ToLower(k)
			if !(strings.Contains(lowK, "database") || strings.Contains(lowK, "postgres") || strings.Contains(lowK, "mysql") || strings.HasPrefix(lowK, "db_") || strings.Contains(lowK, "dsn")) {
				continue
			}
			d := get(eng)
			if strings.HasSuffix(lowK, "_password") || strings.HasSuffix(lowK, "password") {
				d.PartVars["password"] = k
			} else if strings.HasSuffix(lowK, "_user") || strings.HasSuffix(lowK, "_username") || strings.HasSuffix(lowK, "username") {
				d.PartVars["username"] = k
			} else if strings.HasSuffix(lowK, "_host") {
				d.PartVars["host"] = k
			} else if strings.HasSuffix(lowK, "_port") {
				d.PartVars["port"] = k
			} else if strings.HasSuffix(lowK, "_name") || strings.HasSuffix(lowK, "_database") || strings.HasSuffix(lowK, "_db") {
				d.PartVars["database"] = k
			} else if strings.Contains(lowK, "url") || strings.Contains(lowK, "dsn") {
				d.URLVars = append(d.URLVars, k)
				d.Sources = append(d.Sources, rel+":"+k)
			}
		}
		return nil
	})
	// Build specs deterministically: prefer postgres, then mysql.
	engines := make([]string, 0, len(found))
	for e := range found {
		engines = append(engines, e)
	}
	sort.Slice(engines, func(i, j int) bool {
		if engines[i] == "postgres" {
			return true
		}
		if engines[j] == "postgres" {
			return false
		}
		return engines[i] < engines[j]
	})
	specs := []bundlefmt.DatabaseSpec{}
	for _, eng := range engines {
		d := found[eng]
		env := map[string]string{}
		confidence := "high"
		detectedFrom := uniqueStrings(d.Sources)
		if len(d.URLVars) > 0 {
			env["url"] = d.URLVars[0]
		} else if len(d.PartVars) > 0 {
			// Fill parts; default standard DB_* names for missing pieces.
			std := map[string]string{"host": "DB_HOST", "port": "DB_PORT", "database": "DB_NAME", "username": "DB_USER", "password": "DB_PASSWORD"}
			if len(d.PartVars) == 0 {
				env = std
			} else {
				for k, v := range d.PartVars {
					env[k] = v
				}
				// Only fill standard names for the remaining parts when at least host/password detected
				for k, v := range std {
					if _, ok := env[k]; !ok {
						env[k] = v
					}
				}
			}
			if len(d.PartVars) < 3 {
				confidence = "medium"
			}
		} else {
			// Detected engine/config but no explicit variable: use standard names.
			env["url"] = "DATABASE_URL"
			confidence = "default"
		}
		specs = append(specs, bundlefmt.DatabaseSpec{
			Key: "main", Engine: eng, Mode: "managed", Env: env, DetectedFrom: detectedFrom, Confidence: confidence,
		})
	}
	return specs
}

func uniqueStrings(in []string) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, s := range in {
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

// mergeConfiguredDatabases applies explicit nebula.config.json databases over detected ones.
func mergeConfiguredDatabases(configured, detected []bundlefmt.DatabaseSpec) []bundlefmt.DatabaseSpec {
	if len(configured) > 0 {
		for i := range configured {
			if configured[i].Key == "" {
				configured[i].Key = "main"
			}
			if configured[i].Mode == "" {
				configured[i].Mode = "managed"
			}
			if configured[i].Engine == "" {
				configured[i].Engine = "postgres"
			}
			// Fill missing env variable names with standard names so the server
			// can always inject. Prefer detected names when the engine matches.
			if len(configured[i].Env) == 0 {
				for _, d := range detected {
					if d.Engine == configured[i].Engine && len(d.Env) > 0 {
						configured[i].Env = d.Env
						configured[i].DetectedFrom = d.DetectedFrom
						configured[i].Confidence = d.Confidence
						break
					}
				}
			}
			if len(configured[i].Env) == 0 {
				configured[i].Env = map[string]string{"url": "DATABASE_URL"}
				configured[i].Confidence = "default"
			}
		}
		return configured
	}
	return detected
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
	br := &buildResult{Warnings: []string{}}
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
				return nil, fmt.Errorf("构建失败（%s，退出码 %d）：%s", cfg.BuildCommand, code, tailText(out, 1200))
			}
			_ = dur
		} else if pkg := readText(filepath.Join(dir, "package.json"), 1<<20); pkg != "" && strings.Contains(pkg, `"build"`) {
			if which("npm") == "" {
				return nil, errors.New("未检测到 npm：请安装 Node.js")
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
				return nil, errors.New("静态站点缺少 index.html（可用 nebula.config.json 的 staticDir 指定）")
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
			return nil, errors.New("未检测到 node：请安装 Node.js 20+")
		}
		br.Port = cfg.Port
		if br.Port <= 0 {
			br.Port = 3000
		}
		dst := filepath.Join(dir, ".nebula", "build", "node-out")
		_ = os.RemoveAll(dst)
		pkgRaw := readText(filepath.Join(dir, "package.json"), 1<<20)
		if pkgRaw == "" {
			return nil, errors.New("Node 项目缺少 package.json")
		}
		var pkg struct {
			Main         string            `json:"main"`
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
					return nil, fmt.Errorf("安装生产依赖失败：%s", tailText(out, 1200))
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
			if entry == "" {
				for _, e := range []string{"server.js", "index.js", "app.js", "src/server.js", "src/index.js"} {
					if fileExists(filepath.Join(dir, e)) {
						entry = e
						break
					}
				}
			}
		}
		if entry == "" {
			return nil, errors.New("找不到 Node 入口文件：请设置 nebula.config.json 的 entry（如 dist/server.js）")
		}
		if !fileExists(filepath.Join(dir, entry)) {
			return nil, fmt.Errorf("Node 入口文件不存在：%s", entry)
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
			return nil, errors.New("未检测到 node：请安装 Node.js 20+")
		}
		br.Port = cfg.Port
		if br.Port <= 0 {
			br.Port = 3000
		}
		// Check standalone config
		nextCfg := readText(filepath.Join(dir, "next.config.js"), 1<<20) + readText(filepath.Join(dir, "next.config.mjs"), 1<<20) + readText(filepath.Join(dir, "next.config.ts"), 1<<20)
		standaloneConfigured := strings.Contains(nextCfg, "standalone")
		autoTmp := false
		if !standaloneConfigured {
			if cfg.Next != nil && cfg.Next.AutoStandalone {
				br.Warnings = append(br.Warnings, "next.config 未设置 output: 'standalone'，已临时注入 NEXT_PRIVATE_STANDALONE 构建")
				autoTmp = true
			} else {
				return nil, errors.New("Next.js 需要 next.config 设置 output: 'standalone'（或在 nebula.config.json 设置 \"next\": {\"autoStandalone\": true} 由 pack 临时注入）")
			}
		}
		_ = autoTmp
		if err := npmInstallAndBuild(dir, stack, env, br, log); err != nil {
			return nil, err
		}
		standalone := filepath.Join(dir, ".next", "standalone")
		if st, err := os.Stat(standalone); err != nil || !st.IsDir() {
			return nil, errors.New("next build 未产出 .next/standalone（请确认 next.config 设置 output: 'standalone'）")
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
		if cfg.StartCommand != nil {
			br.StartCommand = cfg.StartCommand
		} else {
			br.StartCommand = []string{"node", "server.js"}
		}
		br.WorkDir = "artifacts"
		return br, nil

	case bundlefmt.StackGo:
		if which("go") == "" {
			return nil, errors.New("未检测到 go：请安装 Go 1.21+")
		}
		br.Port = cfg.Port
		if br.Port <= 0 {
			br.Port = 8080
		}
		arch := cfg.TargetArch
		if arch == "" {
			arch = "amd64"
		}
		binName := cfg.App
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
		outBin := filepath.Join(outDir, "artifacts", "bin", binName)
		goCmd := fmt.Sprintf("CGO_ENABLED=0 GOOS=linux GOARCH=%s go build -trimpath -o %s .", arch, outBin)
		if cfg.BuildCommand != "" {
			goCmd = cfg.BuildCommand
		}
		out, code, dur, err := runShell(dir, goCmd, append(env, "CGO_ENABLED=0", "GOOS=linux", "GOARCH="+arch), 8*time.Minute)
		br.BuildCommand = goCmd
		br.BuildTool = "go"
		br.BuildVersion = toolVersion("go", "version")
		if err != nil || code != 0 {
			return nil, fmt.Errorf("Go 构建失败：%s", tailText(out, 1500))
		}
		if !fileExists(filepath.Join(binDir, binName)) {
			// build command may have written elsewhere; look for output
			if cfg.BuildCommand != "" && fileExists(filepath.Join(dir, "bin", binName)) {
				_ = copyFileLocal(filepath.Join(dir, "bin", binName), filepath.Join(binDir, binName), 0o755)
			} else {
				return nil, fmt.Errorf("Go 构建未生成可执行文件 bin/%s（耗时 %s）", binName, dur.Round(time.Millisecond))
			}
		}
		_ = os.Chmod(filepath.Join(binDir, binName), 0o755)
		if cfg.StartCommand != nil {
			br.StartCommand = cfg.StartCommand
		} else {
			br.StartCommand = []string{"./bin/" + binName}
		}
		br.WorkDir = "artifacts"
		return br, nil

	case bundlefmt.StackDotnet:
		if which("dotnet") == "" {
			return nil, errors.New("未检测到 dotnet：请安装 .NET SDK 8+")
		}
		br.Port = cfg.Port
		if br.Port <= 0 {
			br.Port = 5000
		}
		outDir := filepath.Join(dir, ".nebula", "build", "dotnet-out", "artifacts")
		_ = os.RemoveAll(filepath.Dir(outDir))
		sc := "false"
		if cfg.DotnetSelfContained {
			sc = "true"
		}
		cmd := fmt.Sprintf("dotnet publish -c Release -r linux-x64 --self-contained %s -o %s", sc, filepath.Join(".nebula", "build", "dotnet-out", "artifacts"))
		if cfg.BuildCommand != "" {
			cmd = cfg.BuildCommand
		}
		out, code, _, err := runShell(dir, cmd, env, 10*time.Minute)
		br.BuildCommand = cmd
		br.BuildTool = "dotnet"
		br.BuildVersion = toolVersion("dotnet", "--version")
		if err != nil || code != 0 {
			return nil, fmt.Errorf(".NET 构建失败：%s", tailText(out, 1500))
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
			return nil, errors.New(".NET publish 未找到主程序集 .dll")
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
					return nil, errors.New("未检测到 mvn：请安装 Maven 或提供 buildCommand")
				}
				cmd = "mvn -q -DskipTests package"
			} else if fileExists(filepath.Join(dir, "build.gradle")) || fileExists(filepath.Join(dir, "build.gradle.kts")) {
				if fileExists(filepath.Join(dir, "gradlew")) {
					cmd = "./gradlew -q bootJar"
				} else if which("gradle") != "" {
					cmd = "gradle -q bootJar"
				} else {
					return nil, errors.New("未检测到 gradle：请安装 Gradle 或提供 buildCommand")
				}
			} else {
				return nil, errors.New("Java 项目需要 pom.xml 或 build.gradle")
			}
		}
		if which("java") == "" {
			return nil, errors.New("未检测到 java：请安装 Java 17+")
		}
		out, code, _, err := runShell(dir, cmd, env, 12*time.Minute)
		br.BuildCommand = cmd
		br.BuildTool = "java"
		br.BuildVersion = toolVersion("java", "-version")
		if err != nil || code != 0 {
			return nil, fmt.Errorf("Java 构建失败：%s", tailText(out, 1500))
		}
		// find jar/war
		var cands []string
		for _, d := range []string{"target", filepath.Join("build", "libs")} {
			ents, _ := os.ReadDir(filepath.Join(dir, d))
			for _, e := range ents {
				n := e.Name()
				if (strings.HasSuffix(n, ".jar") || strings.HasSuffix(n, ".war")) && !strings.HasSuffix(n, "-plain.jar") && !strings.HasSuffix(n, "-sources.jar") && !strings.HasSuffix(n, "-javadoc.jar") {
					if strings.HasSuffix(n, ".war") {
						// only accept executable war (has Main-Class) — check via unzip if possible
						continue
					}
					cands = append(cands, filepath.Join(d, n))
				}
			}
		}
		if len(cands) == 0 {
			// check for war
			for _, d := range []string{"target", filepath.Join("build", "libs")} {
				ents, _ := os.ReadDir(filepath.Join(dir, d))
				for _, e := range ents {
					if strings.HasSuffix(e.Name(), ".war") {
						if warHasMainClass(filepath.Join(dir, d, e.Name())) {
							cands = append(cands, filepath.Join(d, e.Name()))
						} else {
							return nil, errors.New("war 包缺少 Main-Class（ND_E_STACK_WAR_NO_MAIN）：请改为构建可执行 jar（Spring Boot 默认）")
						}
					}
				}
			}
		}
		if len(cands) == 0 {
			return nil, errors.New("Java 构建未找到可执行 jar/war")
		}
		sort.Strings(cands)
		src := filepath.Join(dir, cands[0])
		ext := filepath.Ext(src)
		dstName := "app" + ext
		if err := copyFileLocal(src, filepath.Join(outDir, dstName), 0o644); err != nil {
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

func warHasMainClass(warPath string) bool {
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
		return errors.New("未检测到 npm：请安装 Node.js")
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
		return fmt.Errorf("依赖安装失败：%s", tailText(out, 1200))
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
		return fmt.Errorf("构建失败（%s，退出码 %d）：%s", buildCmd, code, tailText(out, 1500))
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
			return lv, fmt.Errorf("本地验证命令失败（%s）：%s", cfg.VerifyCommand, tailText(out, 800))
		}
		lv.Checks = append(lv.Checks, check)
	}
	// Enforce: never connect online databases during local verification.
	localDBEnv, dbWarnings, err := prepareLocalDBEnv(dir, bundle, log)
	if err != nil {
		return lv, err
	}
	if len(dbWarnings) > 0 {
		br.Warnings = append(br.Warnings, dbWarnings...)
	}
	artifactsDir := br.ArtifactsDir
	if bundle.Stack == bundlefmt.StackStatic {
		root := filepath.Join(artifactsDir, filepath.FromSlash(strings.TrimPrefix(bundle.Runtime.Static.Root, "artifacts/")))
		if !fileExists(filepath.Join(root, "index.html")) {
			lv.Checks = append(lv.Checks, bundlefmt.VerifyCheck{Name: "static", OK: false, Detail: "缺少 index.html"})
			return lv, errors.New("本地验证失败：静态站点缺少 index.html")
		}
		lv.Checks = append(lv.Checks, bundlefmt.VerifyCheck{Name: "static", OK: true, Detail: "index.html 存在", Status: 200})
		lv.OK = true
		lv.VerifiedAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
		return lv, nil
	}
	// Process apps: start on a random local port, poll health.
	port := 43100 + int(time.Now().UnixNano()%800)
	argv := append([]string(nil), bundle.Runtime.StartCommand...)
	if len(argv) == 0 {
		return lv, errors.New("缺少 startCommand")
	}
	if strings.HasPrefix(argv[0], "./") || strings.HasPrefix(argv[0], "bin/") {
		// resolve within artifacts dir
		argv[0] = filepath.Join(artifactsDir, filepath.FromSlash(strings.TrimPrefix(argv[0], "./")))
		if st, err := os.Stat(argv[0]); err != nil || st.Mode()&0o111 == 0 {
			lv.Checks = append(lv.Checks, bundlefmt.VerifyCheck{Name: "health", OK: false, Detail: "可执行文件不存在或不可执行：" + argv[0]})
			return lv, errors.New("本地验证失败：可执行产物不存在或不可执行")
		}
	} else if which(argv[0]) == "" {
		lv.Checks = append(lv.Checks, bundlefmt.VerifyCheck{Name: "health", OK: false, Detail: "缺少运行工具：" + argv[0]})
		return lv, fmt.Errorf("本地验证需要 %s，但本机未安装", argv[0])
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
	env = append(env,
		fmt.Sprintf("PORT=%d", port), "HOST=0.0.0.0",
		fmt.Sprintf("ASPNETCORE_URLS=http://0.0.0.0:%d", port),
		fmt.Sprintf("SERVER_PORT=%d", port),
		"DATA_DIR="+filepath.Join(dir, ".nebula", "build", "local-data"),
	)
	_ = os.MkdirAll(filepath.Join(dir, ".nebula", "build", "local-data"), 0o755)
	cmd.Env = env
	var outBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &outBuf
	start := time.Now()
	if err := cmd.Start(); err != nil {
		lv.Checks = append(lv.Checks, bundlefmt.VerifyCheck{Name: "health", OK: false, Detail: "启动失败：" + err.Error()})
		return lv, fmt.Errorf("本地验证失败：无法启动产物：%v", err)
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
		return lv, fmt.Errorf("本地验证失败：启动后 %ds 内健康检查 %s 未通过：%s%s\n启动输出：%s", timeoutSec, url, lastErr, hint, tailText(output, 800))
	}
	lv.Checks = append(lv.Checks, bundlefmt.VerifyCheck{Name: "health", OK: true, Port: port, HealthPath: healthPath, Status: 200, DurationMs: dur.Milliseconds()})
	lv.LogHash = sha256Hex([]byte(output))
	lv.OK = true
	lv.VerifiedAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	return lv, nil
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

// prepareLocalDBEnv creates disposable local databases (Docker if available,
// SQLite otherwise) and returns env values for the local verification process.
// Online database URLs in .env are never used.
func prepareLocalDBEnv(dir string, bundle *bundlefmt.Bundle, log func(string)) (map[string]string, []string, error) {
	env := map[string]string{}
	warnings := []string{}
	if len(bundle.Databases) == 0 {
		return env, warnings, nil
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
		// Warn if .env contains a remote database URL (never used).
		if dockerBin != "" && dockerAvailableLocal(dockerBin) {
			port := 44100 + int(time.Now().UnixNano()%500)
			image := "postgres:16"
			if db.Engine == "mysql" {
				image = "mysql:8"
			}
			name := fmt.Sprintf("nebula-deploy-localverify-%s-%d", sanitizeLocal(db.Key), time.Now().UnixNano()%100000)
			pass := randomLocal(16)
			if log != nil {
				log("启动本地临时数据库（" + image + "）…")
			}
			ok := runDockerLocal(dockerBin, db.Engine, name, image, port, pass)
			if ok {
				injectLocalEnv(env, db.Env, "127.0.0.1", port, "verifydb", "verifyuser", pass, db.Engine)
				warnings = append(warnings, fmt.Sprintf("本地验证使用临时 %s 容器（端口 %d），验证结束后销毁；不会连接线上库", db.Engine, port))
				// clean up after verify: registered via defer not usable in return; caller kills
				registerLocalCleanup(dockerBin, name)
				continue
			}
		}
		// fallback: sqlite-compatible stub (not a real DB) with placeholder values
		warnings = append(warnings, "未检测到可用 Docker：数据库 "+db.Key+" 本地验证使用占位配置（不会连接线上库）；建议安装 Docker 以获得真实数据库验证")
		injectLocalEnv(env, db.Env, "127.0.0.1", 1, "local_verify", "local", "local", db.Engine)
	}
	return env, warnings, nil
}

func runDockerLocal(dockerBin, engine, name, image string, port int, pass string) bool {
	_ = exec.Command(dockerBin, "rm", "-f", name).Run()
	var args []string
	if engine == "postgres" {
		args = []string{"run", "-d", "--name", name, "-e", "POSTGRES_PASSWORD=" + pass, "-e", "POSTGRES_DB=verifydb", "-e", "POSTGRES_USER=verifyuser", "-p", fmt.Sprintf("127.0.0.1:%d:5432", port), image}
	} else {
		args = []string{"run", "-d", "--name", name, "-e", "MYSQL_ROOT_PASSWORD=" + pass, "-e", "MYSQL_DATABASE=verifydb", "-e", "MYSQL_USER=verifyuser", "-e", "MYSQL_PASSWORD=" + pass, "-p", fmt.Sprintf("127.0.0.1:%d:3306", port), image}
	}
	if err := exec.Command(dockerBin, args...).Run(); err != nil {
		return false
	}
	deadline := time.Now().Add(30 * time.Second)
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

type localDBContainer struct{ bin, name string }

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

// cmdPack builds the project, runs local verification, writes bundle.json and
// the .ndpack archive, returning paths.
func packProject(dir string, outDir string, skipVerify bool, log func(string)) (bundlePath, packPath string, bundle *bundlefmt.Bundle, err error) {
	cfg, err := loadConfigFile(dir)
	if err != nil {
		return "", "", nil, err
	}
	stack := detectStack(dir, cfg)
	if stack == "" {
		return "", "", nil, errors.New("无法识别项目技术栈：支持 static / node / next / dotnet / go / java（可用 nebula.config.json 的 stack 指定）")
	}
	if !bundlefmt.StackSupported(stack) {
		return "", "", nil, fmt.Errorf("不支持的技术栈：%s", stack)
	}
	appName := cfg.App
	if appName == "" {
		appName = filepath.Base(dir)
	}
	appName = strings.ToLower(regexp.MustCompile(`[^a-zA-Z0-9-]`).ReplaceAllString(appName, "-"))
	appName = strings.Trim(appName, "-")
	reApp := regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,30}$`)
	if !reApp.MatchString(appName) {
		return "", "", nil, fmt.Errorf("应用名 %q 不合法（需 2–31 位小写字母/数字/连字符）：请在 nebula.config.json 设置 app", appName)
	}
	// Stack toolchain check with friendly hint.
	tools := detectTools()
	need := map[string][]string{
		bundlefmt.StackNode:   {"node", "npm"},
		bundlefmt.StackNext:   {"node", "npm"},
		bundlefmt.StackGo:     {"go"},
		bundlefmt.StackDotnet: {"dotnet"},
		bundlefmt.StackJava:   {"java"},
	}
	for _, t := range need[stack] {
		if !toolInstalled(tools, t) {
			hint := ""
			for _, ti := range tools {
				if ti.Name == t {
					hint = ti.Hint
				}
			}
			if stack == bundlefmt.StackJava && t == "java" {
				// mvn/gradle checked in build
			}
			if hint == "" {
				hint = "缺少工具 " + t
			}
			return "", "", nil, fmt.Errorf("本地缺少构建工具 %s：%s", t, hint)
		}
	}
	if log == nil {
		log = func(string) {}
	}
	buildStart := time.Now()
	br, err := buildStack(dir, cfg, stack, log)
	if err != nil {
		return "", "", nil, err
	}
	br.BuildDurationMs = time.Since(buildStart).Milliseconds()
	// For node: move build output's artifacts dir into the conventional location.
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
			for _, e := range ents {
				if e.IsDir() || !strings.HasSuffix(strings.ToLower(e.Name()), ".sql") {
					continue
				}
				idx++
				raw, _ := os.ReadFile(filepath.Join(dir, migDir, e.Name()))
				migrations = append(migrations, bundlefmt.MigrationSpec{
					Name: e.Name(), Path: "migrations/" + e.Name(), SHA256: sha256Hex(raw), Order: idx,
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
		return "", "", nil, errors.New("构建产物为空：没有可打包的文件")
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
	// Local verification
	if skipVerify {
		return "", "", nil, errors.New("--skip-verify 不被允许：本地验证是发布前置条件")
	}
	lv, verr := localVerify(dir, bundle, br, cfg, log)
	if verr != nil {
		return "", "", nil, verr
	}
	// Note: health check used START port; rebuild hashes unaffected.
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
	return bundlePath, packPath, bundle, nil
}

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
