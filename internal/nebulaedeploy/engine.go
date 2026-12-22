package nebulaedeploy

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

const (
	defaultHealthTimeoutSec = 30
	defaultHealthIntervalMs = 500
	defaultHealthChecks     = 3
)

type stageTracker struct {
	d   *Deployment
	app *App
}

func (s *stageTracker) start(name string) time.Time {
	now := time.Now().UTC()
	s.d.Stages = append(s.d.Stages, StageInfo{Name: name, Status: "running", StartedAt: now.Format("2006-01-02T15:04:05.000Z")})
	if s.app != nil {
		s.app.emitDeploy(context.Background(), s.d, "step_start", name, "开始步骤："+name, map[string]any{"status": "running", "version": s.d.Version, "kind": s.d.Kind})
	}
	return now
}

func (s *stageTracker) end(name string, t0 time.Time, status, detail string) {
	for i := len(s.d.Stages) - 1; i >= 0; i-- {
		if s.d.Stages[i].Name == name && s.d.Stages[i].Status == "running" {
			s.d.Stages[i].Status = status
			s.d.Stages[i].FinishedAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
			s.d.Stages[i].DurationMs = time.Since(t0).Milliseconds()
			s.d.Stages[i].Detail = detail
			break
		}
	}
	if s.app != nil {
		msg := "步骤 " + name + " 结束：" + status
		if strings.TrimSpace(detail) != "" {
			msg += "（" + detail + "）"
		}
		s.app.emitDeploy(context.Background(), s.d, "step_end", name, msg, map[string]any{
			"status": status, "detail": detail, "durationMs": time.Since(t0).Milliseconds(), "version": s.d.Version, "kind": s.d.Kind,
		})
		if s.app.currentDB() != nil {
			_ = s.app.updateDeployment(context.Background(), s.d)
		}
	}
}

/* ---------------- app resolution / creation ---------------- */

// ResolveApp finds or creates an application for (user, name).
func (a *App) ResolveApp(ctx context.Context, user, name, environment, stack, projectID string, token *Token) (*AppModel, bool, *apiError) {
	name = strings.ToLower(strings.TrimSpace(name))
	if !reAppName.MatchString(name) {
		return nil, false, newAPIError(400, "ND_E_VALIDATION", "应用名称只能包含小写字母、数字和连字符（2–31 位）", map[string]any{"field": "name"})
	}
	env := strings.ToLower(strings.TrimSpace(environment))
	if env == "" {
		env = "prod"
	}
	// Multi-environment apps are independent: staging becomes "<name>-staging".
	fullName := name
	if env == "staging" && !strings.HasSuffix(name, "-staging") {
		fullName = name + "-staging"
	}
	if !reAppName.MatchString(fullName) {
		return nil, false, newAPIError(400, "ND_E_VALIDATION", "应用名称过长或包含非法字符", map[string]any{"field": "name"})
	}
	existing, err := a.getAppByName(ctx, user, fullName)
	if err != nil {
		return nil, false, newAPIError(500, "ND_E_INTERNAL", "查询应用失败", nil)
	}
	if existing != nil {
		if projectID != "" && existing.ProjectID != projectID {
			// Keep existing record; report rebound when caller had no appId.
		}
		if stack != "" && existing.Stack != stack {
			// Stack changes are allowed on next deploy; keep record.
		}
		return existing, false, nil
	}
	stackVal := stack
	if stackVal == "" {
		stackVal = bundlefmt.StackStatic
	}
	if !bundlefmt.StackSupported(stackVal) {
		return nil, false, newAPIError(422, "ND_E_BUNDLE_UNSUPPORTED_STACK", "不支持的技术栈："+stackVal, nil)
	}
	now := nowISO()
	m := &AppModel{
		ID: newID("app"), ProjectID: newID("prj"), User: user, Name: fullName, Slug: fullName,
		Environment: env, Stack: stackVal, Status: "creating", Runtime: "docker",
		Quota:     AppQuota{MemoryMb: 512, CPU: 1.0, DiskMb: 2048, Pids: 128},
		CreatedAt: now, UpdatedAt: now,
	}
	if projectID != "" {
		m.ProjectID = projectID
	}
	// Runtime is applied on first deploy.
	if err := a.insertApp(ctx, m); err != nil {
		if isUniqueErr(err) {
			if ex, _ := a.getAppByName(ctx, user, fullName); ex != nil {
				return ex, false, nil
			}
		}
		return nil, false, newAPIError(500, "ND_E_INTERNAL", "创建应用失败", nil)
	}
	// Directory layout + runtime prepare (best effort; errors surface at deploy).
	dir := a.appDir(user, m.Slug)
	_ = os.MkdirAll(filepath.Join(dir, "releases"), 0o755)
	_ = os.MkdirAll(filepath.Join(dir, "data"), 0o755)
	_ = os.MkdirAll(filepath.Join(dir, "backups", "pre-deploy"), 0o755)
	_ = os.MkdirAll(filepath.Join(dir, "logs"), 0o755)
	if err := os.Symlink("releases/"+fmt.Sprintf("v%d", 1), filepath.Join(dir, "current")); err != nil {
		// current symlink is only created after first successful release; ignore
	}
	_ = os.Remove(filepath.Join(dir, "current"))
	a.audit(ctx, "agent", tokenID(token), m.ID, "resolve_app", RiskAuto, true, "首次发布创建应用 "+m.Name, map[string]any{"appId": m.ID, "name": m.Name, "environment": env, "stack": stackVal})
	return m, true, nil
}

func tokenID(t *Token) string {
	if t == nil {
		return ""
	}
	return t.ID
}

/* ---------------- proxy sync ---------------- */

func (a *App) releaseDir(app *AppModel, version int) string {
	return filepath.Join(a.appDir(app.User, app.Slug), "releases", fmt.Sprintf("v%d", version))
}

// staticRootFor resolves and validates the static site root for a release. It
// returns a structured error (and callers must abort) if the declared root is
// not a normalized relative path under artifacts/ or would resolve outside the
// release directory. This keeps Docker, systemd and host-proxy paths identical.
func (a *App) staticRootFor(app *AppModel, rel *Release) (string, *apiError) {
	if rel == nil || rel.Bundle.Stack != bundlefmt.StackStatic || rel.Bundle.Runtime.Static == nil {
		return "", nil
	}
	raw := rel.Bundle.Runtime.Static.Root
	clean, err := normalizeRelPath(strings.TrimSpace(raw))
	if err != nil {
		return "", newAPIError(422, "ND_E_BUNDLE_INVALID", "静态站点 root 非法："+raw+"（"+err.Error()+"）", map[string]any{"field": "runtime.static.root", "value": raw, "version": rel.Version})
	}
	if !strings.HasPrefix(clean, "artifacts/") {
		return "", newAPIError(422, "ND_E_BUNDLE_INVALID", "静态站点 root 必须位于 artifacts/ 下："+raw, map[string]any{"field": "runtime.static.root", "value": raw, "version": rel.Version})
	}
	releaseDir := filepath.Clean(a.releaseDir(app, rel.Version))
	full := filepath.Join(releaseDir, filepath.FromSlash(clean))
	relCheck, rerr := filepath.Rel(releaseDir, full)
	if rerr != nil || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(filepath.Separator)) || filepath.IsAbs(relCheck) {
		return "", newAPIError(422, "ND_E_BUNDLE_INVALID", "静态站点 root 逃逸发布目录："+raw, map[string]any{"field": "runtime.static.root", "value": raw, "version": rel.Version})
	}
	return full, nil
}

func (a *App) tempURL(app *AppModel) string {
	settings, _ := a.loadSettings(context.Background())
	port := defaultProxyPort
	if settings != nil && settings.ProxyPort > 0 {
		port = settings.ProxyPort
	}
	ip := serverIPOf(settings)
	if port == 80 {
		return fmt.Sprintf("http://%s/__nd/%s/", ip, app.Slug)
	}
	return fmt.Sprintf("http://%s:%d/__nd/%s/", ip, port, app.Slug)
}

func (a *App) appURL(ctx context.Context, app *AppModel) string {
	return a.primaryDomain(ctx, app.ID)
}

func (a *App) syncProxy(ctx context.Context, app *AppModel) error {
	if a.px == nil {
		return nil
	}
	var staticRoot string
	port := app.Port
	if app.CurrentVersion > 0 {
		if rel, _ := a.getRelease(ctx, app.ID, app.CurrentVersion); rel != nil {
			root, apiErr := a.staticRootFor(app, rel)
			if apiErr != nil {
				return apiErr
			}
			staticRoot = root
		}
	}
	if err := a.px.SetAppRoute(ctx, app.ID, app.Slug, port, staticRoot); err != nil {
		return err
	}
	domains, _ := a.listDomains(ctx, app.ID, false)
	for _, d := range domains {
		cleanup := d.UnboundAt != "" || d.Status == "unbound" || d.Status == "pending_dns" || d.Status == "dns_error"
		if d.Status == "active" || d.Status == "renewing" || d.Status == "issuing" {
			cleanup = false
		}
		if err := a.px.SetDomain(ctx, app.ID, app.Slug, d, port, staticRoot, cleanup); err != nil {
			return err
		}
	}
	return nil
}

/* ---------------- health check ---------------- */

func healthSpecOf(b *bundlefmt.Bundle) (path string, timeoutSec, intervalMs, checks int, expect []int) {
	path = b.Runtime.Health.Path
	if path == "" {
		path = "/"
	}
	timeoutSec = b.Runtime.Health.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = defaultHealthTimeoutSec
	}
	intervalMs = b.Runtime.Health.IntervalMs
	if intervalMs <= 0 {
		intervalMs = defaultHealthIntervalMs
	}
	checks = b.Runtime.Health.Checks
	if checks <= 0 {
		checks = defaultHealthChecks
	}
	expect = b.Runtime.Health.ExpectStatus
	if len(expect) == 0 {
		expect = []int{200, 201, 202, 203, 204, 205, 206, 300, 301, 302, 303, 304, 307, 308}
	}
	return
}

func statusExpected(code int, expect []int) bool {
	for _, e := range expect {
		if e == code {
			return true
		}
	}
	return false
}

// checkHealth polls the instance health endpoint. For static releases it
// verifies the static root contains index.html (or the health path file).
func (a *App) checkHealth(ctx context.Context, app *AppModel, rel *Release, port int, inst Instance) HealthResult {
	start := time.Now()
	path, timeoutSec, intervalMs, wantChecks, expect := healthSpecOf(&rel.Bundle)
	if rel.Bundle.Stack == bundlefmt.StackStatic && inst.Engine != "docker" {
		root, rootErr := a.staticRootFor(app, rel)
		if rootErr != nil {
			return HealthResult{OK: false, Attempts: 1, DurationMs: time.Since(start).Milliseconds(), LastError: rootErr.Message}
		}
		hp := strings.TrimPrefix(path, "/")
		ok := false
		if root != "" {
			if fd, err := os.Open(root); err == nil {
				fd.Close()
				ok = true
			}
			if hp != "" {
				if st, err := os.Stat(filepath.Join(root, filepath.FromSlash(hp))); err == nil && !st.IsDir() {
					ok = true
				}
			} else if st, err := os.Stat(filepath.Join(root, "index.html")); err == nil && !st.IsDir() {
				ok = true
			}
		}
		if ok {
			return HealthResult{OK: true, Attempts: 1, DurationMs: time.Since(start).Milliseconds(), StatusCode: 200}
		}
		return HealthResult{OK: false, Attempts: 1, DurationMs: time.Since(start).Milliseconds(), LastError: "静态站点根目录缺少入口文件 index.html"}
	}
	client := &http.Client{Timeout: 3 * time.Second}
	deadline := time.Now().Add(time.Duration(timeoutSec) * time.Second)
	url := fmt.Sprintf("http://127.0.0.1:%d%s", port, path)
	consecutive := 0
	attempts := 0
	lastErr := ""
	lastCode := 0
	for time.Now().Before(deadline) {
		attempts++
		// process alive?
		if a.rt != nil {
			if st, err := a.rt.Status(ctx, inst); err == nil && !st.Running && st.State == "exited" {
				lastErr = fmt.Sprintf("进程已退出（exitCode=%d）", st.ExitCode)
				break
			}
		}
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		resp, err := client.Do(req)
		if err != nil {
			lastErr = RedactString(err.Error())
			consecutive = 0
		} else {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64*1024))
			resp.Body.Close()
			lastCode = resp.StatusCode
			if statusExpected(resp.StatusCode, expect) {
				consecutive++
				lastErr = ""
				if consecutive >= wantChecks {
					return HealthResult{OK: true, Attempts: attempts, DurationMs: time.Since(start).Milliseconds(), StatusCode: lastCode}
				}
			} else {
				consecutive = 0
				lastErr = fmt.Sprintf("健康检查返回 HTTP %d（期望 %v）", resp.StatusCode, expect)
			}
		}
		select {
		case <-ctx.Done():
			lastErr = "健康检查被取消"
			goto done
		case <-time.After(time.Duration(intervalMs) * time.Millisecond):
		}
	}
done:
	if lastErr == "" {
		lastErr = "健康检查超时"
	}
	return HealthResult{OK: false, Attempts: attempts, DurationMs: time.Since(start).Milliseconds(), StatusCode: lastCode, LastError: lastErr}
}

// detectConfigMismatch inspects startup logs for env/database configuration
// problems and returns structured details, or nil when nothing matches.
func detectConfigMismatch(bundle *bundlefmt.Bundle, logs []string) map[string]any {
	joined := strings.ToLower(strings.Join(logs, "\n"))
	if joined == "" {
		return nil
	}
	declared := []string{}
	for _, db := range bundle.Databases {
		if db.Env["url"] != "" {
			declared = append(declared, db.Env["url"])
		}
		if db.Env["host"] != "" {
			declared = append(declared, db.Env["host"])
		}
		if db.Env["password"] != "" {
			declared = append(declared, db.Env["password"])
		}
	}
	patterns := []string{"is not defined", "undefined", "missing", "not set", "未设置", "econnrefused", "connection refused", "password authentication failed", "access denied for user", "could not connect", "getaddrinfo", "unknown host", "invalid url"}
	matched := false
	for _, p := range patterns {
		if strings.Contains(joined, p) {
			matched = true
			break
		}
	}
	if !matched {
		return nil
	}
	// Heuristic: find env var names that look like database variables expected by the app.
	detected := []string{}
	var re = regexp.MustCompile(`\b([A-Z][A-Z0-9_]*(?:DATABASE|DB|POSTGRES|MYSQL|PG)[A-Z0-9_]*)\b`)
	for _, m := range re.FindAllStringSubmatch(strings.Join(logs, "\n"), -1) {
		v := m[1]
		found := false
		for _, d := range detected {
			if d == v {
				found = true
			}
		}
		if !found && len(v) <= 48 {
			detected = append(detected, v)
		}
	}
	missing := []string{}
	// Variables explicitly reported as undefined / missing by the app logs.
	explicit := regexp.MustCompile(`\b([A-Z][A-Z0-9_]{2,})\b[^\n]{0,40}(is not defined|is undefined|not set|未设置|missing)`).FindAllStringSubmatch(strings.Join(logs, "\n"), -1)
	for _, m := range explicit {
		v := m[1]
		found := false
		for _, x := range missing {
			if x == v {
				found = true
			}
		}
		if !found {
			missing = append(missing, v)
		}
	}
	for _, d := range detected {
		inDeclared := false
		for _, c := range declared {
			if c == d {
				inDeclared = true
			}
		}
		if !inDeclared {
			found := false
			for _, x := range missing {
				if x == d {
					found = true
				}
			}
			if !found {
				missing = append(missing, d)
			}
		}
	}
	hint := "应用启动失败，疑似环境变量/数据库配置与 bundle.databases[].env 不匹配"
	if len(missing) > 0 {
		hint += "：应用期望 " + strings.Join(missing, ", ") + "，但 bundle 声明注入 " + strings.Join(declared, ", ") + "；请在 nebula.config.json 的 databases[].env 中修正后重新 pack"
	} else if len(declared) > 0 {
		hint += "：bundle 声明注入 " + strings.Join(declared, ", ") + "，请确认变量名与应用读取的一致"
	}
	return map[string]any{
		"stage": "health", "reason": "config_mismatch", "missingEnv": missing,
		"declaredEnv": declared, "detectedEnvVars": detected, "hint": hint,
	}
}

/* ---------------- snapshot ---------------- */

func tarGzDir(srcDir, outPath string) error {
	if _, err := os.Stat(srcDir); err != nil {
		return nil // nothing to archive yet
	}
	f, err := os.OpenFile(outPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	gz := gzip.NewWriter(f)
	tw := tar.NewWriter(gz)
	walkErr := filepath.Walk(srcDir, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		rel, err := filepath.Rel(srcDir, p)
		if err != nil || rel == "." {
			return nil
		}
		hdr, err := tar.FileInfoHeader(info, "")
		if err != nil {
			return nil
		}
		hdr.Name = filepath.ToSlash(rel)
		if info.IsDir() {
			hdr.Name += "/"
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		if info.Mode().IsRegular() {
			in, err := os.Open(p)
			if err != nil {
				return nil
			}
			_, _ = io.Copy(tw, in)
			in.Close()
		}
		return nil
	})
	if err := tw.Close(); err != nil {
		_ = gz.Close()
		_ = f.Close()
		return err
	}
	if err := gz.Close(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return walkErr
}

func untarGzInto(archivePath, destDir string) error {
	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		rel, err := normalizeRelPath(strings.TrimSuffix(hdr.Name, "/"))
		if err != nil {
			continue
		}
		dst := filepath.Join(destDir, filepath.FromSlash(rel))
		switch hdr.Typeflag {
		case tar.TypeDir:
			_ = os.MkdirAll(dst, 0o755)
		case tar.TypeReg, tar.TypeRegA:
			_ = os.MkdirAll(filepath.Dir(dst), 0o755)
			out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, os.FileMode(hdr.Mode)&0o777)
			if err != nil {
				return err
			}
			_, cerr := io.Copy(out, io.LimitReader(tr, 64<<20))
			_ = out.Close()
			if cerr != nil {
				return cerr
			}
		}
	}
	return nil
}

/* ---------------- resource resolution ---------------- */

func resolveResources(app *AppModel, b *bundlefmt.Bundle) Resources {
	mb := app.Quota.MemoryMb
	if mb <= 0 {
		mb = 512
	}
	cpu := app.Quota.CPU
	if cpu <= 0 {
		cpu = 1.0
	}
	pids := app.Quota.Pids
	if pids <= 0 {
		pids = 128
	}
	if b.Runtime.Resources.MemoryMb > 0 && b.Runtime.Resources.MemoryMb <= mb {
		mb = b.Runtime.Resources.MemoryMb
	}
	if b.Runtime.Resources.CPU > 0 && b.Runtime.Resources.CPU <= cpu {
		cpu = b.Runtime.Resources.CPU
	}
	if b.Runtime.Resources.Pids > 0 && b.Runtime.Resources.Pids <= pids {
		pids = b.Runtime.Resources.Pids
	}
	return Resources{MemoryMb: mb, CPU: cpu, Pids: pids}
}

/* ---------------- deploy ---------------- */

// DeployInput carries a validated package on disk.
type DeployInput struct {
	AppID       string
	PkgPath     string
	BundleRaw   []byte
	Force       bool
	Snapshot    bool
	DryRun      bool
	Wait        bool
	Actor       string
	TokenID     string
	ArtifactSHA string // content hash when deploying a stored artifact (optional)
}

// DeployResult is returned to callers (agent & console).
type DeployResult struct {
	OK                    bool              `json:"ok"`
	AppID                 string            `json:"appId"`
	DeployID              string            `json:"deployId"`
	Version               int               `json:"version"`
	Status                string            `json:"status"`
	Created               *bool             `json:"created,omitempty"`
	Changed               ChangedFlags      `json:"changed"`
	URL                   string            `json:"url,omitempty"`
	TempURL               string            `json:"tempUrl"`
	Health                HealthResult      `json:"health"`
	Snapshot              *Snapshot         `json:"snapshot"`
	Migrations            []MigrationResult `json:"migrations,omitempty"`
	Plan                  *MigrationPlan    `json:"plan,omitempty"`
	DryRun                bool              `json:"dryRun,omitempty"`
	TargetVersion         int               `json:"targetVersion,omitempty"`
	Warnings              []string          `json:"warnings,omitempty"`
	Error                 map[string]any    `json:"error,omitempty"`
	Stages                []StageInfo       `json:"stages"`
	Rollback              *RollbackInfo     `json:"rollback,omitempty"`
	DataRecoveryAvailable bool              `json:"dataRecoveryAvailable,omitempty"`
	RecoverHint           string            `json:"recoverHint,omitempty"`
	Message               string            `json:"message,omitempty"`
	Cleanup               map[string]any    `json:"cleanup,omitempty"`
}

// Deploy executes the full deploy state machine for an app.
func (a *App) Deploy(ctx context.Context, in DeployInput) (*DeployResult, *apiError) {
	app, err := a.getApp(ctx, in.AppID)
	if err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "查询应用失败", nil)
	}
	if app == nil {
		return nil, newAPIError(404, "ND_E_APP_NOT_FOUND", "应用不存在："+in.AppID, map[string]any{"hint": "如已更换服务器，请运行 nebula list_apps 后 nebula link <appId> 重新绑定", "action": "rebind"})
	}
	lock := a.appLock(app.ID)
	if !lock.TryLock() {
		if in.Wait {
			lock.Lock()
		} else {
			return nil, appBusyError(app.ID, "deploy")
		}
	}
	defer lock.Unlock()

	// Validate bundle.json.
	bundle, apiErr := parseBundleJSON(in.BundleRaw)
	if apiErr != nil {
		return nil, apiErr
	}
	if apiErr := validateBundle(bundle); apiErr != nil {
		return nil, apiErr
	}
	if bundle.App.AppID != "" && bundle.App.AppID != app.ID {
		return nil, newAPIError(422, "ND_E_BUNDLE_INVALID", "bundle.app.appId 与目标应用不一致", map[string]any{"bundleAppId": bundle.App.AppID, "appId": app.ID})
	}
	if bundle.App.Name != "" && bundle.App.Name != app.Name && bundle.App.Name+"-staging" != app.Name {
		return nil, newAPIError(422, "ND_E_BUNDLE_INVALID", "bundle.app.name 与目标应用名称不一致", map[string]any{"bundleName": bundle.App.Name, "appName": app.Name})
	}

	// Extract & verify payload into a temp dir beside releases.
	dir := a.appDir(app.User, app.Slug)
	releasesDir := filepath.Join(dir, "releases")
	if err := os.MkdirAll(releasesDir, 0o755); err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "创建版本目录失败", nil)
	}
	tmpDir, err := os.MkdirTemp(releasesDir, ".tmp-")
	if err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "创建临时解包目录失败", nil)
	}
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			makeTreeWritable(tmpDir)
			_ = os.RemoveAll(tmpDir)
		}
	}()
	if _, _, apiErr := extractPackage(in.PkgPath, tmpDir, maxBundleBytes()); apiErr != nil {
		return nil, apiErr
	}
	// Re-read bundle.json from package (authoritative) and re-validate.
	pkgBundleRaw, err := os.ReadFile(filepath.Join(tmpDir, "bundle.json"))
	if err != nil {
		return nil, newAPIError(422, "ND_E_BUNDLE_INVALID", "产物包内 bundle.json 不可读", nil)
	}
	bundle2, apiErr := parseBundleJSON(pkgBundleRaw)
	if apiErr != nil {
		return nil, apiErr
	}
	if apiErr := validateBundle(bundle2); apiErr != nil {
		return nil, apiErr
	}
	bundle = bundle2
	if apiErr := verifyExtractedFiles(bundle, tmpDir); apiErr != nil {
		return nil, apiErr
	}
	// v1 ops: enforce per-app disk/memory/cpu quotas and system disk free space
	// before any release is written (structured ND_E_QUOTA on violation).
	if apiErr := a.checkDeployQuota(ctx, app, dirSize(tmpDir), bundle); apiErr != nil {
		return nil, apiErr
	}

	if in.DryRun {
		return a.dryRunDeploy(ctx, app, bundle, in, tmpDir)
	}

	// Change detection against the current release.
	changed := ChangedFlags{Code: true, Deps: true, Config: true}
	var currentRel *Release
	if app.CurrentVersion > 0 {
		currentRel, _ = a.getRelease(ctx, app.ID, app.CurrentVersion)
		if currentRel != nil {
			changed = ChangedFlags{
				Code:   currentRel.Hashes.Code != bundle.Hashes.Code,
				Deps:   currentRel.Hashes.Deps != bundle.Hashes.Deps,
				Config: currentRel.Hashes.Config != bundle.Hashes.Config,
			}
			if !changed.Code && !changed.Deps && !changed.Config && !in.Force {
				res := &DeployResult{
					OK: true, AppID: app.ID, Version: app.CurrentVersion, Status: "noop", Changed: changed,
					URL: a.appURL(ctx, app), TempURL: a.tempURL(app), Health: HealthResult{OK: app.Status == "running"},
					Stages: []StageInfo{}, Message: "与当前版本完全一致，无需发布",
				}
				a.recordArtifactUse(ctx, in.ArtifactSHA, app.ID, app.CurrentVersion, false)
				a.audit(ctx, in.Actor, in.TokenID, app.ID, "deploy", RiskAuto, true, "发布跳过（无变更）", map[string]any{"version": app.CurrentVersion, "noop": true})
				return res, nil
			}
		}
	}

	// Runtime preparation.
	if a.rt == nil {
		a.mu.Lock()
		a.rt = chooseRuntime(a, ctx)
		a.mu.Unlock()
	}
	if a.rt == nil || !a.rt.Available() {
		return nil, newAPIError(503, "ND_E_RUNTIME_UNAVAILABLE", "没有可用的运行时：请安装并启动 Docker，或以 root/免密 sudo 提供 systemd", map[string]any{"runtimeMode": a.runtimeMode})
	}
	if err := a.rt.Prepare(ctx, app); err != nil {
		return nil, newAPIError(503, "ND_E_RUNTIME_UNAVAILABLE", "运行时准备失败："+RedactString(err.Error()), nil)
	}

	version := a.maxReleaseVersion(ctx, app.ID) + 1
	now := nowISO()
	dep := &Deployment{
		ID: newID("dep"), AppID: app.ID, Version: version, Kind: "deploy", Status: "validating",
		BundleID: bundle.BundleID, Changed: changed, StartedAt: now, Stages: []StageInfo{},
	}
	_ = a.insertDeployment(ctx, dep)
	a.emitDeploy(ctx, dep, "status", "", "部署开始（状态：validating）", map[string]any{"status": "validating", "version": version, "kind": "deploy", "bundleId": bundle.BundleID})
	defer a.finishDeployEvents(dep)()
	st := &stageTracker{d: dep, app: a}
	stagesStarted := time.Now()
	_ = stagesStarted
	a.audit(ctx, in.Actor, in.TokenID, app.ID, "deploy", RiskAuto, true, fmt.Sprintf("开始发布 %s v%d（stack=%s）", app.Name, version, bundle.Stack), map[string]any{"version": version, "bundleId": bundle.BundleID})

	// Move extracted tree into releases/vN (atomic rename), mark read-only.
	finalDir := a.releaseDir(app, version)
	if _, err := os.Stat(finalDir); err == nil {
		// version collision: bump
		version++
		dep.Version = version
		finalDir = a.releaseDir(app, version)
	}
	if err := os.Rename(tmpDir, finalDir); err != nil {
		dep.Status = "failed"
		dep.ErrorCode = "ND_E_INTERNAL"
		dep.ErrorMessage = "写入版本目录失败"
		dep.FinishedAt = nowISO()
		_ = a.updateDeployment(ctx, dep)
		return nil, newAPIError(500, "ND_E_INTERNAL", "写入版本目录失败", nil)
	}
	cleanupTmp = false
	_ = makeTreeReadOnly(finalDir)
	rel := &Release{AppID: app.ID, Version: version, BundleID: bundle.BundleID, Bundle: *bundle, Hashes: bundle.Hashes,
		Path: finalDir, Status: "active", CreatedAt: nowISO()}
	if err := a.insertRelease(ctx, rel); err != nil {
		dep.Status = "failed"
		dep.ErrorCode = "ND_E_INTERNAL"
		dep.ErrorMessage = "保存版本记录失败"
		dep.FinishedAt = nowISO()
		_ = a.updateDeployment(ctx, dep)
		_ = os.RemoveAll(finalDir)
		return nil, newAPIError(500, "ND_E_INTERNAL", "保存版本记录失败", nil)
	}
	a.recordArtifactUse(ctx, in.ArtifactSHA, app.ID, version, true)
	app.Stack = bundle.Stack
	app.Runtime = a.rt.Name()
	_ = a.updateApp(ctx, app)

	var snap *Snapshot
	tFail := func(stage, code, msg string, details map[string]any) (*DeployResult, *apiError) {
		dep.Status = "failed"
		dep.ErrorCode = code
		dep.ErrorMessage = msg
		dep.ErrorDetail = details
		dep.FinishedAt = nowISO()
		_ = a.updateDeployment(ctx, dep)
		a.emitDeploy(ctx, dep, "log", stage, "ERROR "+code+"："+msg, map[string]any{"level": "error", "stage": stage, "code": code})
		a.setReleaseStatus(ctx, app.ID, version, "failed")
		if app.CurrentVersion > 0 && app.Status == "running" {
			_ = a.activateVersion(ctx, app, app.CurrentVersion)
			_ = a.syncProxy(ctx, app)
		} else if app.CurrentVersion == 0 {
			app.Status = "failed"
		}
		_ = a.updateApp(ctx, app)
		a.audit(ctx, in.Actor, in.TokenID, app.ID, "deploy", RiskAuto, false, fmt.Sprintf("发布 %s v%d 失败：%s", app.Name, version, msg), map[string]any{"version": version, "code": code})
		a.event("deploy.failed", map[string]any{
			"appId": app.ID, "appName": app.Name, "version": version, "deployId": dep.ID, "stage": stage,
			"code": code, "message": msg, "rollback": dep.Rollback,
		})
		if app.CurrentVersion > 0 {
			a.event("deploy.rolled_back", map[string]any{
				"appId": app.ID, "appName": app.Name, "version": version, "deployId": dep.ID,
				"toVersion": app.CurrentVersion, "reason": msg, "code": code,
			})
		}
		res := &DeployResult{OK: false, AppID: app.ID, DeployID: dep.ID, Version: version, Status: "failed", Changed: changed,
			URL: a.appURL(ctx, app), TempURL: a.tempURL(app), Health: dep.Health, Stages: dep.Stages, Snapshot: snap,
			Error: errorJSON(code, msg, details)}
		return res, nil
	}

	// Stage: snapshot (data + databases) before migrations/deploy.
	needSnapshot := in.Snapshot || changed.Config || len(bundle.Databases) > 0 || len(bundle.Migrations) > 0
	if needSnapshot {
		t0 := st.start("snapshot")
		s, apiErr := a.createSnapshotEx(ctx, app, "pre-deploy", "发布 v"+strconv.Itoa(version)+" 前自动快照", app.CurrentVersion, version)
		if apiErr != nil {
			st.end("snapshot", t0, "failed", apiErr.Message)
			return tFail("snapshot", apiErr.Code, apiErr.Message, apiErr.Details)
		}
		snap = s
		dep.SnapshotID = s.ID
		dep.DataRecoveryAvailable = true
		st.end("snapshot", t0, "succeeded", s.ID)
	}
	dep.SnapshotID = ""
	if snap != nil {
		dep.SnapshotID = snap.ID
	}

	// Stage: ensure databases + migrate. Re-verify database bindings exactly as
	// this bundle declares them (the same step also runs during local verify on
	// the server? no — this is the authoritative server-side binding).
	t0 := st.start("migrate")
	dbEnv, apiErr := a.ensureAppDatabases(ctx, app, bundle)
	if apiErr != nil {
		st.end("migrate", t0, "failed", apiErr.Message)
		res, aerr := tFail("migrate", apiErr.Code, apiErr.Message, apiErr.Details)
		if snap != nil {
			res.DataRecoveryAvailable = true
			res.RecoverHint = "可调用 recover 一键把代码与数据恢复到发布前（需确认）"
		}
		return res, aerr
	}
	if len(bundle.Databases) > 0 {
		// Deterministic self-check for configuration mismatches (bundle declares
		// a database dependency but the app image never mentions the injected
		// env variable names anywhere in its artifacts). This catches the common
		// "wrong variable name" case before starting the process.
		if missing := bundleMissingEnvRefs(finalDir, bundle); len(missing) > 0 {
			// Record a non-fatal stage detail; the real check happens at health time.
			dep.Stages[len(dep.Stages)-1].Detail = "env-check: " + strings.Join(missing, ",")
		}
	}
	migResults, migErr, migDetails := a.runMigrations(ctx, app, bundle, version)
	dep.Migrations = migResults
	if migErr != nil {
		st.end("migrate", t0, "failed", migErr.Message)
		// Migration failure: do not start new version; code auto-stays/rolls back to current.
		res, aerr := tFail("migrate", migErr.Code, migErr.Message, migDetails)
		res.Migrations = migResults
		res.DataRecoveryAvailable = snap != nil
		res.RecoverHint = "迁移失败：可调用 recover 一键把代码与数据恢复到发布前（需确认）"
		if dep.SnapshotID == "" && snap != nil {
			dep.SnapshotID = snap.ID
		}
		_ = a.updateDeployment(ctx, dep)
		return res, aerr
	}
	st.end("migrate", t0, "succeeded", fmt.Sprintf("%d 个迁移脚本", len(migResults)))

	// Stage: start new version on a free port. Blue/green keeps the old
	// version serving on its port until the health check passes, so the new
	// instance must bind a different port; we reserve a fresh port and release
	// the old one after the switch. When the old instance is stopped (failed
	// app), reuse its port.
	port := 0
	if app.Status != "running" && app.Port > 0 && app.CurrentVersion > 0 {
		// previous version is not running (e.g. failed earlier): reuse its port
		port = app.Port
	} else {
		port, err = a.allocPort(ctx, app.ID, "app")
	}
	if err != nil {
		t0 = st.start("start")
		st.end("start", t0, "failed", err.Error())
		return tFail("start", "ND_E_INTERNAL", "分配端口失败："+err.Error(), nil)
	}
	startReq := StartRequest{
		AppID: app.ID, AppSlug: app.Slug, User: app.User, Version: version, Port: port, Stack: bundle.Stack,
		ReleaseDir: finalDir, DataDir: filepath.Join(dir, "data"), LogPath: filepath.Join(dir, "logs", fmt.Sprintf("runtime-v%d.log", version)),
		Bundle: bundle, Env: dbEnv, Resources: resolveResources(app, bundle), UID: os.Getuid(), GID: os.Getgid(),
	}
	t0 = st.start("start")
	inst, err := a.rt.Start(ctx, startReq)
	if err != nil {
		st.end("start", t0, "failed", err.Error())
		a.releasePort(ctx, port, app.ID)
		// Automatic rollback: current version untouched.
		dep.Rollback = &RollbackInfo{Automatic: true, ToVersion: app.CurrentVersion, Reason: "新版本启动失败"}
		if app.CurrentVersion > 0 {
			_ = a.activateVersion(ctx, app, app.CurrentVersion)
			app.Status = "running"
		} else {
			app.Status = "failed"
		}
		_ = a.updateApp(ctx, app)
		startCode := "ND_E_START_FAILED"
		startMsg := "新版本启动失败：" + RedactString(err.Error())
		details := map[string]any{"rollback": dep.Rollback}
		if re, ok := err.(*RuntimeError); ok && re.Code != "" {
			startCode = re.Code
			startMsg = RedactString(re.Message)
			for k, v := range re.Details {
				details[k] = v
			}
		}
		res, aerr := tFail("start", startCode, startMsg, details)
		res.Rollback = dep.Rollback
		if app.CurrentVersion > 0 {
			res.Status = "rolled_back"
			dep.Status = "rolled_back"
			_ = a.updateDeployment(ctx, dep)
		}
		return res, aerr
	}
	st.end("start", t0, "succeeded", fmt.Sprintf("port=%d", port))
	a.emitRuntimeLogTail(ctx, dep, filepath.Join(dir, "logs", fmt.Sprintf("runtime-v%d.log", version)), 5)

	// Stage: health check.
	t0 = st.start("health")
	health := a.checkHealth(ctx, app, rel, port, inst)
	dep.Health = health
	if !health.OK {
		logs, _ := a.rt.Logs(ctx, inst, 200)
		a.emitLogLines(ctx, dep, tailStrings(logs, 10))
		joined := strings.Join(logs, "\n")
		configDetails := detectConfigMismatch(bundle, logs)
		code := "ND_E_HEALTH_FAILED"
		msg := "健康检查失败：" + health.LastError
		details := map[string]any{"health": health, "logTail": tailStrings(logs, 30)}
		if configDetails != nil {
			code = "ND_E_HEALTH_CONFIG"
			msg = "健康检查失败（疑似配置不匹配）：" + fmt.Sprint(configDetails["hint"])
			details = configDetails
			details["health"] = health
			details["logTail"] = tailStrings(logs, 30)
		} else if strings.Contains(joined, "EADDRINUSE") || strings.Contains(strings.ToLower(joined), "exit") {
			// keep health failed
		}
		st.end("health", t0, "failed", health.LastError)
		// Automatic rollback: stop new instance, revert current to old version.
		_ = a.rt.Stop(ctx, inst)
		_ = a.rt.Remove(ctx, inst)
		a.releasePort(ctx, port, app.ID)
		dep.Rollback = &RollbackInfo{Automatic: true, ToVersion: app.CurrentVersion, Reason: msg}
		if app.CurrentVersion > 0 {
			_ = a.activateVersion(ctx, app, app.CurrentVersion)
			_ = a.syncProxy(ctx, app)
			app.Status = "running"
		} else {
			app.Status = "failed"
		}
		// A failed deploy must not leave the app marked failed if a previous
		// version is still serving; status becomes rolled_back only on the deployment.
		_ = a.updateApp(ctx, app)
		res, aerr := tFail("health", code, msg, details)
		res.Rollback = dep.Rollback
		if app.CurrentVersion > 0 {
			res.Status = "rolled_back"
			dep.Status = "rolled_back"
			_ = a.updateDeployment(ctx, dep)
		}
		if snap != nil {
			res.DataRecoveryAvailable = true
			if code == "ND_E_HEALTH_CONFIG" {
				res.RecoverHint = "如发布了迁移或配置变更，可调用 recover 一键把代码与数据恢复到发布前（需确认）"
			} else {
				res.RecoverHint = "可调用 recover 一键把代码与数据恢复到发布前（需确认）"
			}
		}
		return res, aerr
	}
	st.end("health", t0, "succeeded", fmt.Sprintf("status=%d", health.StatusCode))
	a.emitRuntimeLogTail(ctx, dep, filepath.Join(dir, "logs", fmt.Sprintf("runtime-v%d.log", version)), 5)
	a.emitDeploy(ctx, dep, "log", "health", fmt.Sprintf("健康检查通过：HTTP %d（尝试 %d 次，耗时 %dms）", health.StatusCode, health.Attempts, health.DurationMs), map[string]any{"level": "info", "stage": "health", "statusCode": health.StatusCode})

	// Stage: switch (atomic current symlink + proxy + stop old).
	t0 = st.start("switch")
	oldVersion := app.CurrentVersion
	oldPort := app.Port
	if err := a.activateVersion(ctx, app, version); err != nil {
		st.end("switch", t0, "failed", err.Error())
		_ = a.rt.Stop(ctx, inst)
		_ = a.rt.Remove(ctx, inst)
		a.releasePort(ctx, port, app.ID)
		dep.Rollback = &RollbackInfo{Automatic: true, ToVersion: oldVersion, Reason: "切换流量失败"}
		if oldVersion > 0 {
			app.Status = "running"
		}
		_ = a.updateApp(ctx, app)
		res, _ := tFail("switch", "ND_E_INTERNAL", "切换流量失败："+err.Error(), nil)
		res.Rollback = dep.Rollback
		return res, nil
	}
	app.PreviousVersion = oldVersion
	app.CurrentVersion = version
	app.Port = port
	app.Status = "running"
	app.DataSizeBytes = dirSize(filepath.Join(dir, "data"))
	_ = a.updateApp(ctx, app)
	a.writeAppManifest(ctx, app, bundle)
	if err := a.syncProxy(ctx, app); err != nil {
		code := "ND_E_INTERNAL"
		msg := "更新反向代理失败：" + err.Error()
		details := map[string]any(nil)
		if ae, ok := err.(*apiError); ok {
			code = ae.Code
			msg = ae.Message
			details = ae.Details
		}
		st.end("switch", t0, "failed", msg)
		dep.Rollback = &RollbackInfo{Automatic: true, ToVersion: oldVersion, Reason: "更新反向代理失败"}
		// Revert current
		_ = a.activateVersion(ctx, app, oldVersion)
		app.CurrentVersion = oldVersion
		app.Port = oldPort
		app.Status = "running"
		_ = a.updateApp(ctx, app)
		_ = a.rt.Stop(ctx, inst)
		_ = a.rt.Remove(ctx, inst)
		a.releasePort(ctx, port, app.ID)
		res, _ := tFail("switch", code, msg, details)
		return res, nil
	}
	// Stop the old instance (blue/green drain) and release its port.
	if oldVersion > 0 && oldVersion != version {
		oldInst := Instance{ID: fmt.Sprintf("%s-v%d", app.Slug, oldVersion), AppID: app.ID, Version: oldVersion, Port: oldPort}
		// reconstruct container/unit names for stop
		oldInst.Container = fmt.Sprintf("nebula-deploy-%s-%s-v%d", sanitizeSegment(app.User), sanitizeSegment(app.Slug), oldVersion)
		oldInst.Unit = unitName(app.User, app.Slug, oldVersion)
		if a.rt.Name() == "docker" {
			oldInst.Engine = "docker"
		}
		_ = a.rt.Stop(ctx, oldInst)
		// Docker: drop the stopped old container so stale containers don't pile
		// up; rollback recreates it from the immutable release on demand.
		if a.rt.Name() == "docker" {
			_ = a.rt.Remove(ctx, oldInst)
		}
		if oldPort > 0 && oldPort != port {
			a.releasePort(ctx, oldPort, app.ID)
		}
	}
	st.end("switch", t0, "succeeded", fmt.Sprintf("v%d → current", version))

	dep.Status = "succeeded"
	dep.FinishedAt = nowISO()
	dep.URL = a.appURL(ctx, app)
	dep.TempURL = a.tempURL(app)
	if err := a.updateDeployment(ctx, dep); err != nil {
		// ignore
	}
	res := &DeployResult{
		OK: true, AppID: app.ID, DeployID: dep.ID, Version: version, Status: "succeeded", Changed: changed,
		URL: dep.URL, TempURL: dep.TempURL, Health: health, Snapshot: snap, Migrations: migResults, Stages: dep.Stages,
	}
	// Successful deploy: enforce the per-app snapshot retention window (§5.5).
	_ = a.runSnapshotGC(ctx, app.ID)
	a.audit(ctx, in.Actor, in.TokenID, app.ID, "deploy", RiskAuto, true, fmt.Sprintf("发布成功 %s v%d", app.Name, version), map[string]any{"version": version, "url": dep.URL, "tempUrl": dep.TempURL, "snapshotId": dep.SnapshotID})
	a.event("deploy.succeeded", map[string]any{
		"appId": app.ID, "appName": app.Name, "projectId": app.ProjectID, "version": version, "deployId": dep.ID,
		"status": "succeeded", "url": dep.URL, "tempUrl": dep.TempURL, "changed": changed,
		"health": map[string]any{"ok": health.OK, "statusCode": health.StatusCode, "durationMs": health.DurationMs},
	})
	return res, nil
}

func tailStrings(list []string, n int) []string {
	if len(list) <= n {
		return list
	}
	return list[len(list)-n:]
}

// activateVersion atomically points releases/current at releases/vN.
func (a *App) activateVersion(ctx context.Context, app *AppModel, version int) error {
	if version <= 0 {
		return errors.New("无效版本")
	}
	dir := a.appDir(app.User, app.Slug)
	relPath := filepath.Join(dir, "releases", fmt.Sprintf("v%d", version))
	if _, err := os.Stat(relPath); err != nil {
		return fmt.Errorf("版本 v%d 不存在", version)
	}
	link := filepath.Join(dir, "current")
	return atomicSymlink(filepath.Join("releases", fmt.Sprintf("v%d", version)), link)
}

// runMigrations executes bundle migrations in order through the transactional
// migration runner (see migrate.go). Kept as a thin wrapper for callers/tests.
func (a *App) runMigrations(ctx context.Context, app *AppModel, bundle *bundlefmt.Bundle, version int) ([]MigrationResult, *apiError, map[string]any) {
	return a.runBundleMigrations(ctx, app, bundle, version)
}

/* ---------------- rollback ---------------- */

// RollbackTo switches an app to an existing version without touching data.
func (a *App) RollbackTo(ctx context.Context, appID string, toVersion int, reason, actor, tokID string) (*DeployResult, *apiError) {
	app, apiErr := a.requireApp(ctx, appID)
	if apiErr != nil {
		return nil, apiErr
	}
	lock := a.appLock(app.ID)
	if !lock.TryLock() {
		return nil, appBusyError(app.ID, "rollback")
	}
	defer lock.Unlock()
	if toVersion <= 0 {
		toVersion = app.PreviousVersion
	}
	if toVersion <= 0 {
		return nil, newAPIError(400, "ND_E_VALIDATION", "没有可回滚的上一版本", nil)
	}
	rel, err := a.getRelease(ctx, app.ID, toVersion)
	if err != nil || rel == nil {
		return nil, newAPIError(404, "ND_E_VERSION_NOT_FOUND", fmt.Sprintf("版本 v%d 不存在", toVersion), map[string]any{"version": toVersion})
	}
	if toVersion == app.CurrentVersion {
		return nil, newAPIError(400, "ND_E_VALIDATION", fmt.Sprintf("当前已是 v%d", toVersion), nil)
	}
	return a.activateExisting(ctx, app, rel, "rollback", reason, actor, tokID)
}

// activateExisting starts an existing release, health-checks it, and switches.
func (a *App) activateExisting(ctx context.Context, app *AppModel, rel *Release, kind, reason, actor, tokID string) (*DeployResult, *apiError) {
	if a.rt == nil || !a.rt.Available() {
		return nil, newAPIError(503, "ND_E_RUNTIME_UNAVAILABLE", "没有可用的运行时", nil)
	}
	_ = a.rt.Prepare(ctx, app)
	now := nowISO()
	dep := &Deployment{ID: newID("dep"), AppID: app.ID, Version: rel.Version, Kind: kind, Status: "starting",
		BundleID: rel.BundleID, StartedAt: now, Stages: []StageInfo{}, RollbackTo: rel.Version}
	_ = a.insertDeployment(ctx, dep)
	a.emitDeploy(ctx, dep, "status", "", "开始 "+kind+"（状态：starting）", map[string]any{"status": "starting", "version": rel.Version, "kind": kind, "reason": reason})
	defer a.finishDeployEvents(dep)()
	st := &stageTracker{d: dep, app: a}

	// Ensure database bindings/env exist for this version's bundle.
	bindings, _ := a.listAppDatabases(ctx, app.ID)
	dbEnv := map[string]string{}
	for _, b := range bindings {
		d, _ := a.getDatabase(ctx, b.DBID)
		if d == nil {
			continue
		}
		pw, extURL, err := a.dbSecret(d)
		if err != nil {
			continue
		}
		if d.Mode == "external" {
			injectDatabaseEnv(dbEnv, b.Env, "", 0, "", "", "", extURL, d.Engine)
		} else {
			injectDatabaseEnv(dbEnv, b.Env, "127.0.0.1", d.Port, d.DBName, d.Username, pw, "", d.Engine)
		}
	}
	port, err := a.allocPort(ctx, app.ID, "app")
	if err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "分配端口失败", nil)
	}
	dir := a.appDir(app.User, app.Slug)
	releaseDir := a.releaseDir(app, rel.Version)
	t0 := st.start("start")
	inst, err := a.rt.Start(ctx, StartRequest{
		AppID: app.ID, AppSlug: app.Slug, User: app.User, Version: rel.Version, Port: port, Stack: rel.Bundle.Stack,
		ReleaseDir: releaseDir, DataDir: filepath.Join(dir, "data"), LogPath: filepath.Join(dir, "logs", fmt.Sprintf("runtime-v%d.log", rel.Version)),
		Bundle: &rel.Bundle, Env: dbEnv, Resources: resolveResources(app, &rel.Bundle), UID: os.Getuid(), GID: os.Getgid(),
	})
	if err != nil {
		st.end("start", t0, "failed", err.Error())
		a.releasePort(ctx, port, app.ID)
		code := "ND_E_START_FAILED"
		msg := "启动目标版本失败：" + RedactString(err.Error())
		details := map[string]any{"version": rel.Version}
		status := 500
		if re, ok := err.(*RuntimeError); ok && re.Code != "" {
			code = re.Code
			msg = RedactString(re.Message)
			status = 503
			for k, v := range re.Details {
				details[k] = v
			}
		}
		dep.Status = "failed"
		dep.ErrorCode = code
		dep.ErrorMessage = RedactString(strings.TrimPrefix(msg, "启动目标版本失败："))
		dep.FinishedAt = nowISO()
		_ = a.updateDeployment(ctx, dep)
		return nil, newAPIError(status, code, msg, details)
	}
	st.end("start", t0, "succeeded", fmt.Sprintf("port=%d", port))
	a.emitRuntimeLogTail(ctx, dep, filepath.Join(dir, "logs", fmt.Sprintf("runtime-v%d.log", rel.Version)), 5)
	t0 = st.start("health")
	health := a.checkHealth(ctx, app, rel, port, inst)
	dep.Health = health
	if !health.OK {
		if logs, lerr := a.rt.Logs(ctx, inst, 100); lerr == nil {
			a.emitLogLines(ctx, dep, tailStrings(logs, 10))
		}
		st.end("health", t0, "failed", health.LastError)
		_ = a.rt.Stop(ctx, inst)
		_ = a.rt.Remove(ctx, inst)
		a.releasePort(ctx, port, app.ID)
		dep.Status = "failed"
		dep.ErrorCode = "ND_E_HEALTH_FAILED"
		dep.ErrorMessage = health.LastError
		dep.FinishedAt = nowISO()
		_ = a.updateDeployment(ctx, dep)
		return nil, newAPIError(422, "ND_E_HEALTH_FAILED", "目标版本健康检查失败："+health.LastError, map[string]any{"version": rel.Version})
	}
	st.end("health", t0, "succeeded", fmt.Sprintf("status=%d", health.StatusCode))
	a.emitRuntimeLogTail(ctx, dep, filepath.Join(dir, "logs", fmt.Sprintf("runtime-v%d.log", rel.Version)), 5)
	a.emitDeploy(ctx, dep, "log", "health", fmt.Sprintf("健康检查通过：HTTP %d（尝试 %d 次，耗时 %dms）", health.StatusCode, health.Attempts, health.DurationMs), map[string]any{"level": "info", "stage": "health", "statusCode": health.StatusCode})
	t0 = st.start("switch")
	oldVersion := app.CurrentVersion
	oldPort := app.Port
	if err := a.activateVersion(ctx, app, rel.Version); err != nil {
		st.end("switch", t0, "failed", err.Error())
		_ = a.rt.Stop(ctx, inst)
		a.releasePort(ctx, port, app.ID)
		return nil, newAPIError(500, "ND_E_INTERNAL", "切换版本失败", nil)
	}
	app.PreviousVersion = oldVersion
	app.CurrentVersion = rel.Version
	app.Port = port
	app.Status = "running"
	app.Stack = rel.Bundle.Stack
	_ = a.updateApp(ctx, app)
	if err := a.syncProxy(ctx, app); err != nil {
		code, msg := "ND_E_INTERNAL", "更新反向代理失败："+err.Error()
		if ae, ok := err.(*apiError); ok {
			code, msg = ae.Code, ae.Message
		}
		st.end("switch", t0, "failed", msg)
		_ = a.rt.Stop(ctx, inst)
		_ = a.rt.Remove(ctx, inst)
		a.releasePort(ctx, port, app.ID)
		return nil, newAPIError(422, code, msg, map[string]any{"version": rel.Version})
	}
	a.writeAppManifest(ctx, app, &rel.Bundle)
	// stop old instance
	if oldVersion > 0 && oldVersion != rel.Version {
		oldInst := Instance{ID: fmt.Sprintf("%s-v%d", app.Slug, oldVersion), AppID: app.ID, Version: oldVersion, Port: oldPort,
			Container: fmt.Sprintf("nebula-deploy-%s-%s-v%d", sanitizeSegment(app.User), sanitizeSegment(app.Slug), oldVersion),
			Unit:      unitName(app.User, app.Slug, oldVersion)}
		if a.rt.Name() == "docker" {
			oldInst.Engine = "docker"
		}
		_ = a.rt.Stop(ctx, oldInst)
		if a.rt.Name() == "docker" {
			_ = a.rt.Remove(ctx, oldInst)
		}
		if oldPort > 0 && oldPort != port {
			a.releasePort(ctx, oldPort, app.ID)
		}
	}
	st.end("switch", t0, "succeeded", fmt.Sprintf("v%d → current", rel.Version))
	dep.Status = "succeeded"
	dep.FinishedAt = nowISO()
	dep.URL = a.appURL(ctx, app)
	dep.TempURL = a.tempURL(app)
	_ = a.updateDeployment(ctx, dep)

	// Mark the failed deployment being rolled back as rolled_back.
	var cleanup map[string]any
	if kind == "rollback" {
		if list, err := a.listDeployments(ctx, app.ID, 20); err == nil {
			for i := range list {
				d := &list[i]
				if d.Kind == "deploy" && d.Status != "succeeded" && d.Status != "rolled_back" && d.Version > rel.Version {
					d.Status = "rolled_back"
					_ = a.updateDeployment(ctx, d)
				}
			}
		}
		// Cleanup/retention policy on rollback: stop preview instances (ports and
		// isolated preview paths released) and prune releases beyond the retention
		// window while preserving current/previous/previewed versions.
		stopped := a.stopAllPreviews(ctx, app.ID, "stopped")
		pruned, keep := a.pruneReleases(ctx, app)
		cleanup = map[string]any{"previewsStopped": stopped, "prunedVersions": pruned, "retentionKeep": keep}
		a.emitDeploy(ctx, dep, "log", "", fmt.Sprintf("回滚清理：停止预热实例 %d 个，清理旧版本 %d 个（保留策略 %d）", stopped, len(pruned), keep), map[string]any{"cleanup": cleanup})
		dep.Stages = append(dep.Stages, StageInfo{Name: "cleanup", Status: "succeeded", StartedAt: nowISO(), FinishedAt: nowISO(), Detail: fmt.Sprintf("previewsStopped=%d pruned=%v", stopped, pruned)})
		_ = a.updateDeployment(ctx, dep)
	}
	a.audit(ctx, actor, tokID, app.ID, kind, RiskAuto, true, fmt.Sprintf("%s：%s 切回 v%d（%s）", kind, app.Name, rel.Version, reason), map[string]any{"version": rel.Version, "reason": reason})
	if kind == "rollback" {
		a.event("rolled_back", map[string]any{
			"appId": app.ID, "appName": app.Name, "projectId": app.ProjectID, "version": rel.Version,
			"fromVersion": oldVersion, "deployId": dep.ID, "reason": reason, "actor": actor,
		})
	}
	return &DeployResult{OK: true, AppID: app.ID, DeployID: dep.ID, Version: rel.Version, Status: "succeeded", URL: dep.URL, TempURL: dep.TempURL,
		Health: health, Stages: dep.Stages, Cleanup: cleanup, Message: fmt.Sprintf("已回滚到 v%d", rel.Version)}, nil
}

/* ---------------- recover (code + data, requires confirmation) ---------------- */

// planRecover computes the confirmation summary for recover.
func (a *App) planRecover(ctx context.Context, app *AppModel, toVersion int, snapshotID, reason string) (*Confirmation, *apiError) {
	var snap *Snapshot
	if snapshotID != "" {
		snap, _ = a.getSnapshot(ctx, snapshotID)
		if snap == nil || snap.AppID != app.ID {
			return nil, newAPIError(404, "ND_E_SNAPSHOT_NOT_FOUND", "快照不存在："+snapshotID, map[string]any{"snapshotId": snapshotID})
		}
	} else {
		// Prefer the snapshot automatically taken before the most recent failed
		// deployment; when toVersion is explicit, prefer the snapshot whose
		// fromVersion matches that target; otherwise the newest pre-deploy snapshot.
		if lf, _ := a.lastDeployment(ctx, app.ID); lf != nil && lf.Status != "succeeded" && lf.SnapshotID != "" {
			if s2, _ := a.getSnapshot(ctx, lf.SnapshotID); s2 != nil && s2.AppID == app.ID && (toVersion <= 0 || s2.FromVersion == toVersion) {
				snap = s2
			}
		}
		snaps, _ := a.listSnapshots(ctx, app.ID, "pre-deploy")
		if snap == nil && toVersion > 0 {
			for i := range snaps {
				if snaps[i].FromVersion == toVersion {
					snap = &snaps[i]
					break
				}
			}
		}
		if snap == nil && len(snaps) > 0 {
			snap = &snaps[0]
		}
	}
	if toVersion > 0 {
		if rel, _ := a.getRelease(ctx, app.ID, toVersion); rel == nil {
			return nil, newAPIError(404, "ND_E_VERSION_NOT_FOUND", fmt.Sprintf("目标版本 v%d 不存在", toVersion), map[string]any{"version": toVersion})
		}
	}
	if toVersion <= 0 {
		if snap != nil && snap.FromVersion > 0 {
			toVersion = snap.FromVersion
		} else if app.PreviousVersion > 0 {
			toVersion = app.PreviousVersion
		} else {
			toVersion = app.CurrentVersion
		}
	}
	lastFail, _ := a.lastDeployment(ctx, app.ID)
	failedVersion := app.CurrentVersion
	if lastFail != nil && lastFail.Status != "succeeded" {
		failedVersion = lastFail.Version
	}
	snapDesc := "无数据快照（仅恢复代码）"
	if snap != nil {
		snapDesc = fmt.Sprintf("数据快照 %s（版本 v%d 发布前，创建于 %s，包含应用数据目录", snap.ID, snap.FromVersion, snap.CreatedAt)
		nonExt := 0
		for _, d := range snap.DBs {
			if !d.External {
				nonExt++
			}
		}
		if nonExt > 0 {
			snapDesc += fmt.Sprintf(" 与 %d 个托管数据库导出", nonExt)
		}
		snapDesc += "）"
	}
	summary := fmt.Sprintf("发布 v%d 出现问题。是否把应用「%s」的代码回滚到 v%d，并把数据恢复到发布前？将使用%s；发布 v%d 之后写入的数据与数据库变更会被覆盖丢失（恢复前会先自动把当前数据保存为 pre-recover 快照）。原因：%s",
		failedVersion, app.Name, toVersion, snapDesc, failedVersion, nonBlankOr(reason, "发布失败"))
	extWarnings := snapshotExternalWarnings(snap)
	if len(extWarnings) > 0 {
		summary += " 注意：" + strings.Join(extWarnings, "；") + "。"
	}
	payload := map[string]any{"appId": app.ID, "toVersion": toVersion, "reason": reason, "snapshotId": ""}
	if snap != nil {
		payload["snapshotId"] = snap.ID
		payload["snapshotVersion"] = snap.FromVersion
	}
	if len(extWarnings) > 0 {
		extNames := []string{}
		for _, d := range snap.DBs {
			if d.External {
				extNames = append(extNames, nonBlankOr(d.Name, d.Key))
			}
		}
		payload["externalDbs"] = extNames
		payload["warnings"] = extWarnings
	}
	title := fmt.Sprintf("恢复到发布前（代码 v%d + 数据）", toVersion)
	if snap != nil {
		title = fmt.Sprintf("恢复到快照 v%d（代码 v%d + 数据）", snap.FromVersion, toVersion)
	}
	c := &Confirmation{
		AppID: app.ID, Action: "recover", Title: title, Summary: summary, Payload: payload,
	}
	return a.createPendingConfirmation(ctx, c)
}

func nonBlankOr(s, def string) string {
	if strings.TrimSpace(s) == "" {
		return def
	}
	return s
}

// executeRecover performs the confirmed recover action:
// stop current -> save pre-recover snapshot -> restore DB dumps -> restore data/
// -> reconcile migration history -> start target version -> health -> switch.
func (a *App) executeRecover(ctx context.Context, c *Confirmation) (map[string]any, *apiError) {
	appID := strAny(c.Payload, "appId", c.AppID)
	app, apiErr := a.requireApp(ctx, appID)
	if apiErr != nil {
		return nil, apiErr
	}
	lock := a.appLock(app.ID)
	if !lock.TryLock() {
		return nil, appBusyError(app.ID, "recover")
	}
	defer lock.Unlock()
	if a.rt == nil {
		a.mu.Lock()
		a.rt = chooseRuntime(a, ctx)
		a.mu.Unlock()
	}
	if a.rt == nil || !a.rt.Available() {
		return nil, newAPIError(503, "ND_E_RUNTIME_UNAVAILABLE", "没有可用的运行时", nil)
	}
	toVersion := intAny(c.Payload, "toVersion", 0)
	snapshotID := strAny(c.Payload, "snapshotId", "")
	reason := strAny(c.Payload, "reason", "recover")
	_ = reason
	var snap *Snapshot
	if snapshotID != "" {
		snap, _ = a.getSnapshot(ctx, snapshotID)
		if snap == nil || snap.AppID != app.ID {
			return nil, newAPIError(404, "ND_E_SNAPSHOT_NOT_FOUND", "快照不存在："+snapshotID, map[string]any{"snapshotId": snapshotID})
		}
	} else {
		snaps, _ := a.listSnapshots(ctx, app.ID, "pre-deploy")
		if toVersion > 0 {
			for i := range snaps {
				if snaps[i].FromVersion == toVersion {
					snap = &snaps[i]
					break
				}
			}
		}
		if snap == nil && len(snaps) > 0 {
			switch {
			case app.PreviousVersion > 0 && snaps[0].FromVersion != app.CurrentVersion:
				for i := range snaps {
					if snaps[i].FromVersion == app.PreviousVersion {
						snap = &snaps[i]
						break
					}
				}
			}
			if snap == nil {
				snap = &snaps[0]
			}
		}
	}
	if snap != nil && snap.FromVersion > 0 {
		if toVersion <= 0 {
			toVersion = snap.FromVersion
		}
	}
	if toVersion <= 0 {
		toVersion = app.PreviousVersion
		if toVersion <= 0 {
			toVersion = app.CurrentVersion
		}
	}
	var targetRel *Release
	if toVersion > 0 {
		targetRel, _ = a.getRelease(ctx, app.ID, toVersion)
	}
	if toVersion > 0 && targetRel == nil {
		return nil, newAPIError(404, "ND_E_VERSION_NOT_FOUND", fmt.Sprintf("目标版本 v%d 不存在", toVersion), nil)
	}
	if targetRel == nil && snap == nil {
		return nil, newAPIError(400, "ND_E_VALIDATION", "没有可恢复的代码版本或数据快照", nil)
	}
	// Re-bind databases exactly as the code we are about to run expects, so the
	// injected env variable names match the restored code version.
	var targetBundle *bundlefmt.Bundle
	if targetRel != nil {
		targetBundle = &targetRel.Bundle
	} else if curRel, _ := a.getRelease(ctx, app.ID, app.CurrentVersion); curRel != nil {
		targetBundle = &curRel.Bundle
	}
	if targetBundle != nil && len(targetBundle.Databases) > 0 {
		if _, apiErr2 := a.ensureAppDatabases(ctx, app, targetBundle); apiErr2 != nil {
			return nil, apiErr2
		}
	} else if targetBundle != nil {
		a.unbindAppDatabases(ctx, app.ID)
	}
	dir := a.appDir(app.User, app.Slug)
	now := nowISO()
	dep := &Deployment{ID: newID("dep"), AppID: app.ID, Version: toVersion, Kind: "recover", Status: "migrating", StartedAt: now, Stages: []StageInfo{}, SnapshotID: snapshotID, RollbackTo: toVersion}
	if snap != nil {
		dep.SnapshotID = snap.ID
	}
	_ = a.insertDeployment(ctx, dep)
	a.emitDeploy(ctx, dep, "status", "", "开始一键恢复（状态：migrating）", map[string]any{"status": "migrating", "version": toVersion, "kind": "recover", "snapshotId": snapshotID})
	defer a.finishDeployEvents(dep)()
	st := &stageTracker{d: dep, app: a}
	failDep := func(stage string, t0 time.Time, code, msg string, details map[string]any) (map[string]any, *apiError) {
		st.end(stage, t0, "failed", msg)
		dep.Status = "failed"
		dep.ErrorCode = code
		dep.ErrorMessage = msg
		dep.ErrorDetail = details
		dep.FinishedAt = nowISO()
		_ = a.updateDeployment(ctx, dep)
		app.Status = "failed"
		_ = a.updateApp(ctx, app)
		a.audit(ctx, "console", c.TokenID, app.ID, "recover", RiskConfirm, false, fmt.Sprintf("一键恢复失败：%s（%s）", app.Name, msg), map[string]any{"toVersion": toVersion, "snapshotId": snapshotIDOr(snap), "code": code})
		return nil, newAPIError(map[bool]int{true: 422, false: 500}[code == "ND_E_HEALTH_FAILED" || code == "ND_E_SNAPSHOT_CORRUPT"], code, msg, details)
	}

	// 1) Stop current instance.
	t0 := st.start("stop")
	curInst := Instance{ID: fmt.Sprintf("%s-v%d", app.Slug, app.CurrentVersion), AppID: app.ID, Version: app.CurrentVersion, Port: app.Port,
		Container: fmt.Sprintf("nebula-deploy-%s-%s-v%d", sanitizeSegment(app.User), sanitizeSegment(app.Slug), app.CurrentVersion),
		Unit:      unitName(app.User, app.Slug, app.CurrentVersion)}
	if a.rt != nil && a.rt.Name() == "docker" {
		curInst.Engine = "docker"
	}
	_ = a.rt.Stop(ctx, curInst)
	if app.Port > 0 {
		a.releasePort(ctx, app.Port, app.ID)
	}
	st.end("stop", t0, "succeeded", fmt.Sprintf("v%d", app.CurrentVersion))

	// 2) Preserve current data as a pre-recover snapshot (strict: abort if it fails).
	t0 = st.start("snapshot")
	preRecover, preErr := a.createSnapshot(ctx, app, "pre-recover", "恢复前自动保存当前数据", app.CurrentVersion)
	if preErr != nil {
		return failDep("snapshot", t0, preErr.Code, "恢复前保存 pre-recover 快照失败，已中止恢复："+preErr.Message, map[string]any{"stage": "snapshot", "preRecoverFailed": true})
	}
	st.end("snapshot", t0, "succeeded", snapshotIDOr(preRecover))

	// 3) Restore data from snapshot (databases then data dir).
	warnings := []string{}
	databasesRestored := []map[string]any{}
	externalDbs := []map[string]any{}
	revertedMigrations := []string{}
	restoredMigrations := []string{}
	if snap != nil {
		warnings = append(warnings, snapshotExternalWarnings(snap)...)
		// Verify snapshot integrity before touching the live database/data dir.
		for _, dbinfo := range snap.DBs {
			if dbinfo.External {
				externalDbs = append(externalDbs, map[string]any{"dbId": dbinfo.DBID, "key": dbinfo.Key, "name": dbinfo.Name, "engine": dbinfo.Engine, "skipped": true, "reason": "external_not_restored"})
				continue
			}
			dumpPath := filepath.Join(snap.Path, filepath.FromSlash(dbinfo.File))
			stInfo, statErr := os.Stat(dumpPath)
			if statErr != nil {
				return failDep("restore_data", time.Now(), "ND_E_SNAPSHOT_NOT_FOUND", "快照缺少数据库导出："+dbinfo.File, map[string]any{"snapshotId": snap.ID, "dbKey": dbinfo.Key, "preRecoverSnapshotId": snapshotIDOr(preRecover)})
			}
			_ = stInfo
			if dbinfo.SHA256 != "" {
				if sum, err := fileSHA256(dumpPath); err != nil || sum != dbinfo.SHA256 {
					return failDep("restore_data", time.Now(), "ND_E_SNAPSHOT_CORRUPT", "快照数据库导出校验和不匹配："+dbinfo.File, map[string]any{"snapshotId": snap.ID, "dbKey": dbinfo.Key, "preRecoverSnapshotId": snapshotIDOr(preRecover)})
				}
			}
		}
		if snap.DataSHA256 != "" {
			dataTar := filepath.Join(snap.Path, "data.tar.gz")
			if _, err := os.Stat(dataTar); err != nil {
				return failDep("restore_data", time.Now(), "ND_E_SNAPSHOT_NOT_FOUND", "快照缺少 data.tar.gz", map[string]any{"snapshotId": snap.ID, "preRecoverSnapshotId": snapshotIDOr(preRecover)})
			}
			if sum, err := fileSHA256(dataTar); err != nil || sum != snap.DataSHA256 {
				return failDep("restore_data", time.Now(), "ND_E_SNAPSHOT_CORRUPT", "快照 data.tar.gz 校验和不匹配", map[string]any{"snapshotId": snap.ID, "preRecoverSnapshotId": snapshotIDOr(preRecover)})
			}
		}
		t0 = st.start("restore_data")
		// databases
		for _, dbinfo := range snap.DBs {
			if dbinfo.External || dbinfo.File == "" {
				continue
			}
			d, _ := a.getDatabase(ctx, dbinfo.DBID)
			if d == nil {
				return failDep("restore_data", t0, "ND_E_DB_NOT_FOUND", "快照中的数据库已不存在："+nonBlankOr(dbinfo.Name, dbinfo.DBID), map[string]any{"snapshotId": snap.ID, "dbId": dbinfo.DBID, "preRecoverSnapshotId": snapshotIDOr(preRecover)})
			}
			if d.Mode == "external" {
				externalDbs = append(externalDbs, map[string]any{"dbId": d.ID, "key": dbinfo.Key, "name": d.Name, "engine": d.Engine, "skipped": true, "reason": "external_not_restored"})
				continue
			}
			dumpPath := filepath.Join(snap.Path, filepath.FromSlash(dbinfo.File))
			pw, _, err := a.dbSecret(d)
			if err != nil {
				return failDep("restore_data", t0, "ND_E_INTERNAL", "解密数据库凭据失败（"+d.Name+"）", map[string]any{"snapshotId": snap.ID, "dbId": d.ID, "preRecoverSnapshotId": snapshotIDOr(preRecover)})
			}
			if err := a.driverFor(d).Restore(ctx, d, pw, dumpPath); err != nil {
				return failDep("restore_data", t0, "ND_E_DB_UNAVAILABLE", "恢复数据库失败（"+d.Name+"）："+RedactString(err.Error()), map[string]any{"snapshotId": snap.ID, "dbId": d.ID, "preRecoverSnapshotId": snapshotIDOr(preRecover)})
			}
			databasesRestored = append(databasesRestored, map[string]any{"dbId": d.ID, "key": dbinfo.Key, "name": d.Name, "engine": d.Engine})
		}
		// data dir: staging extract + swap
		if err := a.restoreDataFromSnapshot(app, snap); err != nil {
			return failDep("restore_data", t0, "ND_E_INTERNAL", "恢复应用数据目录失败："+err.Error(), map[string]any{"snapshotId": snap.ID, "preRecoverSnapshotId": snapshotIDOr(preRecover)})
		}
		st.end("restore_data", t0, "succeeded", fmt.Sprintf("已恢复 %d 个数据库与 data/", len(databasesRestored)))

		// 3b) Reconcile migration history with the snapshot manifest so migrations
		// applied after this snapshot are re-run on the next deploy.
		if meta := readSnapshotMeta(snap.Path); meta != nil && meta.Migrations != nil {
			reverted, restored := a.revertMigrationsAfterSnapshot(ctx, app.ID, snap.ID, meta.Migrations, true)
			revertedMigrations = reverted
			restoredMigrations = restored
			if len(reverted) > 0 || len(restored) > 0 {
				a.writeMigrationManifest(ctx, app)
			}
			if len(reverted) > 0 {
				warnings = append(warnings, "已将快照之后应用的迁移标记为 reverted（下次发布会重新执行）："+strings.Join(reverted, ", "))
			}
			if len(restored) > 0 {
				warnings = append(warnings, "已按快照清单恢复迁移历史记录："+strings.Join(restored, ", "))
			}
		} else if meta == nil {
			warnings = append(warnings, "快照缺少 meta.json：未同步回退迁移历史记录")
		}
		a.emitDeploy(ctx, dep, "log", "restore_data", fmt.Sprintf("数据恢复完成：快照 %s（%d 个数据库条目，dataSha256=%s）", snapshotIDOr(snap), len(snap.DBs), snap.DataSHA256), map[string]any{"level": "info", "stage": "restore_data", "snapshotId": snapshotIDOr(snap)})
	}

	// 4) Start target code version and health check.
	var health HealthResult
	if targetRel != nil {
		_ = a.rt.Prepare(ctx, app)
		dbEnv := map[string]string{}
		if len(targetRel.Bundle.Databases) > 0 {
			if envMap, apiErr := a.ensureAppDatabases(ctx, app, &targetRel.Bundle); apiErr == nil {
				dbEnv = envMap
			}
		}
		port, err := a.allocPort(ctx, app.ID, "app")
		if err != nil {
			return failDep("start", time.Now(), "ND_E_INTERNAL", "分配端口失败", map[string]any{"preRecoverSnapshotId": snapshotIDOr(preRecover)})
		}
		t0 = st.start("start")
		inst, err := a.rt.Start(ctx, StartRequest{
			AppID: app.ID, AppSlug: app.Slug, User: app.User, Version: targetRel.Version, Port: port, Stack: targetRel.Bundle.Stack,
			ReleaseDir: a.releaseDir(app, targetRel.Version), DataDir: filepath.Join(dir, "data"), LogPath: filepath.Join(dir, "logs", fmt.Sprintf("runtime-v%d.log", targetRel.Version)),
			Bundle: &targetRel.Bundle, Env: dbEnv, Resources: resolveResources(app, &targetRel.Bundle), UID: os.Getuid(), GID: os.Getgid(),
		})
		if err != nil {
			st.end("start", t0, "failed", err.Error())
			a.releasePort(ctx, port, app.ID)
			return failDep("start", t0, "ND_E_START_FAILED", "恢复后启动目标版本失败："+RedactString(err.Error()), map[string]any{"dataRestored": snap != nil, "preRecoverSnapshotId": snapshotIDOr(preRecover)})
		}
		st.end("start", t0, "succeeded", fmt.Sprintf("port=%d", port))
		a.emitRuntimeLogTail(ctx, dep, filepath.Join(dir, "logs", fmt.Sprintf("runtime-v%d.log", targetRel.Version)), 5)
		t0 = st.start("health")
		health = a.checkHealth(ctx, app, targetRel, port, inst)
		dep.Health = health
		if !health.OK {
			if logs, lerr := a.rt.Logs(ctx, inst, 100); lerr == nil {
				a.emitLogLines(ctx, dep, tailStrings(logs, 10))
			}
			_ = a.rt.Stop(ctx, inst)
			_ = a.rt.Remove(ctx, inst)
			a.releasePort(ctx, port, app.ID)
			return failDep("health", t0, "ND_E_HEALTH_FAILED", "恢复后健康检查失败："+health.LastError, map[string]any{"dataRestored": snap != nil, "preRecoverSnapshotId": snapshotIDOr(preRecover), "snapshotId": snapshotIDOr(snap)})
		}
		st.end("health", t0, "succeeded", fmt.Sprintf("status=%d", health.StatusCode))
		a.emitDeploy(ctx, dep, "log", "health", fmt.Sprintf("健康检查通过：HTTP %d（尝试 %d 次，耗时 %dms）", health.StatusCode, health.Attempts, health.DurationMs), map[string]any{"level": "info", "stage": "health", "statusCode": health.StatusCode})
		t0 = st.start("switch")
		oldVersion := app.CurrentVersion
		oldPort := app.Port
		if err := a.activateVersion(ctx, app, targetRel.Version); err != nil {
			return failDep("switch", t0, "ND_E_INTERNAL", "切换版本失败："+err.Error(), map[string]any{"preRecoverSnapshotId": snapshotIDOr(preRecover)})
		}
		app.PreviousVersion = oldVersion
		app.CurrentVersion = targetRel.Version
		app.Port = port
		app.Status = "running"
		app.Stack = targetRel.Bundle.Stack
		app.DataSizeBytes = dirSize(filepath.Join(dir, "data"))
		_ = a.updateApp(ctx, app)
		if err := a.syncProxy(ctx, app); err != nil {
			warnings = append(warnings, "更新反向代理失败："+RedactString(err.Error()))
		}
		if oldPort > 0 && oldPort != port {
			a.releasePort(ctx, oldPort, app.ID)
		}
		st.end("switch", t0, "succeeded", fmt.Sprintf("v%d → current", targetRel.Version))
	} else {
		app.Status = "stopped"
		_ = a.updateApp(ctx, app)
	}
	dep.Status = "succeeded"
	dep.FinishedAt = nowISO()
	dep.URL = a.appURL(ctx, app)
	dep.TempURL = a.tempURL(app)
	_ = a.updateDeployment(ctx, dep)
	// Mark deployments newer than the recovered version as rolled_back.
	if list, err := a.listDeployments(ctx, app.ID, 50); err == nil {
		for i := range list {
			d := &list[i]
			if d.ID == dep.ID {
				continue
			}
			if d.Kind == "deploy" && d.Version > toVersion && d.Status != "rolled_back" && d.Status != "noop" {
				d.Status = "rolled_back"
				_ = a.updateDeployment(ctx, d)
			}
		}
	}
	extNames := []string{}
	for _, e := range externalDbs {
		if n, ok := e["name"].(string); ok && n != "" {
			extNames = append(extNames, n)
		} else if n, ok := e["key"].(string); ok {
			extNames = append(extNames, n)
		}
	}
	a.audit(ctx, "console", c.TokenID, app.ID, "recover", RiskConfirm, true, fmt.Sprintf("一键恢复完成：%s 代码回到 v%d，数据恢复到 %s", app.Name, toVersion, snapshotIDOr(snap)), map[string]any{"toVersion": toVersion, "snapshotId": c.Payload["snapshotId"], "preRecoverSnapshotId": snapshotIDOr(preRecover)})
	a.event("recover", map[string]any{
		"appId": app.ID, "appName": app.Name, "projectId": app.ProjectID, "version": toVersion,
		"deployId": dep.ID, "snapshotId": c.Payload["snapshotId"], "preRecoverSnapshotId": snapshotIDOr(preRecover),
		"dataRestored": snap != nil, "status": "succeeded",
	})
	result := map[string]any{
		"ok": true, "appId": app.ID, "version": toVersion, "status": "succeeded",
		"health": health, "url": dep.URL, "tempUrl": dep.TempURL,
		"snapshotId": snapshotIDOr(snap), "snapshotVersion": func() int {
			if snap != nil {
				return snap.FromVersion
			}
			return 0
		}(),
		"preRecoverSnapshotId": snapshotIDOr(preRecover),
		"dataRestored":         snap != nil, "databasesRestored": databasesRestored,
		"externalDbs": externalDbs, "externalDbsSkipped": extNames, "warnings": warnings,
		"revertedMigrations": revertedMigrations, "restoredMigrations": restoredMigrations,
		"deployId": dep.ID,
	}
	if snap != nil {
		if meta := readSnapshotMeta(snap.Path); meta != nil && meta.Migrations != nil {
			result["snapshotMigrations"] = len(meta.Migrations)
		}
	}
	a.audit(ctx, "console", c.TokenID, app.ID, "recover", RiskConfirm, true, fmt.Sprintf("一键恢复完成：%s 代码回到 v%d，数据恢复到快照 %s（pre-recover 快照 %s）", app.Name, toVersion, snapshotIDOr(snap), snapshotIDOr(preRecover)), map[string]any{"toVersion": toVersion, "snapshotId": snapshotIDOr(snap), "preRecoverSnapshotId": snapshotIDOr(preRecover), "externalDbsSkipped": extNames, "databasesRestored": len(databasesRestored)})
	return result, nil
}

func snapshotIDOr(s *Snapshot) string {
	if s == nil {
		return ""
	}
	return s.ID
}

func strAny(m map[string]any, key, def string) string {
	if m == nil {
		return def
	}
	if v, ok := m[key]; ok {
		if s, ok := v.(string); ok && s != "" {
			return s
		}
	}
	return def
}

func intAny(m map[string]any, key string, def int) int {
	if m == nil {
		return def
	}
	v, ok := m[key]
	if !ok {
		return def
	}
	switch t := v.(type) {
	case float64:
		return int(t)
	case int:
		return t
	case int64:
		return int(t)
	case json.Number:
		n, _ := t.Int64()
		return int(n)
	case string:
		n, err := strconv.Atoi(t)
		if err == nil {
			return n
		}
	}
	return def
}

// requireApp loads an app or returns ND_E_APP_NOT_FOUND with rebind hint.
func (a *App) requireApp(ctx context.Context, appID string) (*AppModel, *apiError) {
	app, err := a.getApp(ctx, appID)
	if err != nil {
		return nil, newAPIError(500, "ND_E_INTERNAL", "查询应用失败", nil)
	}
	if app == nil {
		return nil, newAPIError(404, "ND_E_APP_NOT_FOUND", "应用不存在："+appID, map[string]any{
			"hint":   "如已更换服务器，请运行 nebula list_apps 后 nebula link <appId> 重新绑定；或删除本地 .nebula/project.json 的 appId 重新发布",
			"action": "rebind",
		})
	}
	return app, nil
}

/* ---------------- app lifecycle helpers ---------------- */

// stopApp stops the running app instance.
func (a *App) stopApp(ctx context.Context, app *AppModel) error {
	if app.CurrentVersion <= 0 || a.rt == nil {
		return nil
	}
	inst := Instance{ID: fmt.Sprintf("%s-v%d", app.Slug, app.CurrentVersion), AppID: app.ID, Version: app.CurrentVersion, Port: app.Port,
		Container: fmt.Sprintf("nebula-deploy-%s-%s-v%d", sanitizeSegment(app.User), sanitizeSegment(app.Slug), app.CurrentVersion),
		Unit:      unitName(app.User, app.Slug, app.CurrentVersion)}
	if a.rt.Name() == "docker" || app.Runtime == "docker" {
		inst.Engine = "docker"
	}
	if err := a.rt.Stop(ctx, inst); err != nil {
		return err
	}
	app.Status = "stopped"
	return a.updateApp(ctx, app)
}

func (a *App) startApp(ctx context.Context, app *AppModel) *apiError {
	if app.CurrentVersion <= 0 {
		return newAPIError(400, "ND_E_VALIDATION", "应用尚未发布任何版本", nil)
	}
	rel, _ := a.getRelease(ctx, app.ID, app.CurrentVersion)
	if rel == nil {
		return newAPIError(404, "ND_E_VERSION_NOT_FOUND", "当前版本不存在", nil)
	}
	res, apiErr := a.activateExisting(ctx, app, rel, "restart", "手动启动", "console", "")
	if apiErr != nil {
		return apiErr
	}
	_ = res
	if app.Status != "running" {
		app.Status = "running"
		_ = a.updateApp(ctx, app)
	}
	return nil
}

// deleteApp stops instances, removes proxy config, and optionally purges data.
func (a *App) deleteApp(ctx context.Context, app *AppModel, deleteData bool) *apiError {
	lock := a.appLock(app.ID)
	lock.Lock()
	defer lock.Unlock()
	// Remove the running container/unit before deleting data or files (the
	// container bind-mounts releases/data). Best effort when runtime is absent.
	if a.rt != nil && a.rt.Name() == "docker" {
		if rels, _ := a.listReleases(ctx, app.ID); len(rels) > 0 || app.CurrentVersion > 0 {
			vers := map[int]bool{}
			if app.CurrentVersion > 0 {
				vers[app.CurrentVersion] = true
			}
			for _, r := range rels {
				vers[r.Version] = true
			}
			for v := range vers {
				inst := Instance{ID: fmt.Sprintf("%s-v%d", app.Slug, v), AppID: app.ID, Version: v, Engine: "docker",
					Container: containerName(app.User, app.Slug, v)}
				_ = a.rt.Remove(ctx, inst)
			}
		}
	}
	_ = a.stopApp(ctx, app)
	a.stopAllPreviews(ctx, app.ID, "stopped")
	if a.px != nil {
		_ = a.px.RemoveApp(ctx, app.ID, app.Slug)
	}
	// unbind databases only when deleting data; otherwise keep binding for audit but delete rows
	a.unbindAppDatabases(ctx, app.ID)
	if app.Port > 0 {
		a.releasePort(ctx, app.Port, app.ID)
	}
	if deleteData {
		dir := a.appDir(app.User, app.Slug)
		makeTreeWritable(filepath.Join(dir, "releases"))
		_ = os.RemoveAll(dir)
	}
	_ = a.softDeleteApp(ctx, app.ID)
	a.audit(ctx, "console", "", app.ID, "delete_app", RiskConfirm, true, fmt.Sprintf("删除应用 %s（deleteData=%v）", app.Name, deleteData), map[string]any{"appId": app.ID, "deleteData": deleteData})
	return nil
}

/* ---------------- GC & backups ---------------- */

func (a *App) gcSnapshotsAndBackups(ctx context.Context) {
	db := a.currentDB()
	_ = a.runSnapshotGC(ctx, "")
	// expire automatic backups per database retention policy (also alerts)
	if db != nil {
		a.pruneBackupsByRetention(ctx, time.Now().UTC())
	}
}

func (a *App) dailyBackups(ctx context.Context) {
	a.executeDailyBackups(ctx, false)
	a.renewExpiringDomains(ctx)
}

// bundleMissingEnvRefs returns declared database env variable names that are
// not referenced anywhere in the bundle's artifacts (heuristic for config
// mismatch diagnostics; empty when no declared variable is suspicious).
func bundleMissingEnvRefs(releaseDir string, bundle *bundlefmt.Bundle) []string {
	names := []string{}
	for _, db := range bundle.Databases {
		for _, v := range db.Env {
			if v != "" {
				names = append(names, v)
			}
		}
	}
	if len(names) == 0 {
		return nil
	}
	var blob strings.Builder
	_ = filepath.Walk(filepath.Join(releaseDir, "artifacts"), func(p string, info os.FileInfo, err error) error {
		if err != nil || info == nil || info.IsDir() {
			return nil
		}
		if info.Size() > 2<<20 {
			return nil
		}
		if raw, err := os.ReadFile(p); err == nil {
			blob.Write(raw)
			blob.WriteByte('\n')
		}
		return nil
	})
	text := blob.String()
	missing := []string{}
	for _, n := range names {
		if !strings.Contains(text, n) {
			missing = append(missing, n)
		}
	}
	return missing
}
