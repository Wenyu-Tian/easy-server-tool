package nebulaedeploy

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// RuntimeError is a structured runtime failure carrying a contract error code
// (e.g. ND_E_IMAGE_PULL / ND_E_RUNTIME_UNAVAILABLE). The deploy engine maps it
// onto the deployment result / API error so callers see a stable code + hint.
type RuntimeError struct {
	Code    string
	Message string
	Details map[string]any
}

func (e *RuntimeError) Error() string { return e.Message }

func newRuntimeError(code, msg string, details map[string]any) *RuntimeError {
	return &RuntimeError{Code: code, Message: msg, Details: details}
}

// stackImageDefaults is the configurable default runtime base image table
// (CONTRACT §9.4). A settings override (Settings.Images) or the
// NEBULA_DEPLOY_IMAGE_<STACK> env var takes precedence.
var stackImageDefaults = map[string]string{
	"static": "nginx:alpine",
	"node":   "node:24-alpine",
	"next":   "node:24-alpine",
	"go":     "debian:bookworm-slim",
	"java":   "eclipse-temurin:21-jre",
	"dotnet": "mcr.microsoft.com/dotnet/aspnet:8.0",
}

// stackImageOrder is the deterministic listing order for the image table.
var stackImageOrder = []string{"static", "node", "next", "go", "java", "dotnet"}

// ImageStatus describes one stack's configured runtime image and its local
// Docker cache state.
type ImageStatus struct {
	Stack        string `json:"stack"`
	Image        string `json:"image"`
	DefaultImage string `json:"defaultImage"`
	Source       string `json:"source"` // default | settings | env
	Present      bool   `json:"present"`
	Pulled       bool   `json:"pulled"`
	ID           string `json:"id,omitempty"`
	SizeBytes    int64  `json:"sizeBytes,omitempty"`
	Error        string `json:"error,omitempty"`
	ErrorCode    string `json:"errorCode,omitempty"`
	Hint         string `json:"hint,omitempty"`
}

var imageRefRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,200}$`)

func validImageRef(s string) bool { return imageRefRe.MatchString(strings.TrimSpace(s)) }

func defaultImagesMap() map[string]string {
	out := make(map[string]string, len(stackImageDefaults))
	for k, v := range stackImageDefaults {
		out[k] = v
	}
	return out
}

// effectiveImages returns the merged stack -> image table (defaults overlaid by
// settings overrides). Env vars are applied at resolve time so they always win.
func effectiveImages(s *Settings) map[string]string {
	out := defaultImagesMap()
	if s != nil {
		for k, v := range s.Images {
			if _, ok := stackImageDefaults[k]; ok && strings.TrimSpace(v) != "" && validImageRef(v) {
				out[k] = strings.TrimSpace(v)
			}
		}
	}
	return out
}

// resolveImageForStack resolves the image for stack using env > settings > default.
func resolveImageForStack(s *Settings, stack string) (image, source string) {
	stack = strings.ToLower(strings.TrimSpace(stack))
	if v := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_IMAGE_" + strings.ToUpper(stack))); v != "" {
		return v, "env"
	}
	if s != nil {
		if v := strings.TrimSpace(s.Images[stack]); v != "" && validImageRef(v) && v != stackImageDefaults[stack] {
			return v, "settings"
		}
	}
	if v, ok := stackImageDefaults[stack]; ok {
		return v, "default"
	}
	if stack == "next" {
		return stackImageDefaults["node"], "default"
	}
	return "", ""
}

func imagePullEnabled() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_IMAGE_PULL")))
	return v != "0" && v != "false" && v != "no"
}

func imagePullTimeout() time.Duration {
	sec := envInt("NEBULA_DEPLOY_IMAGE_PULL_TIMEOUT", 300)
	if sec <= 0 {
		sec = 300
	}
	return time.Duration(sec) * time.Second
}

// dockerImageInspect returns the local image ID/size, or ok=false when absent.
func dockerImageInspect(ctx context.Context, bin, image string) (id string, size int64, ok bool) {
	if bin == "" || image == "" {
		return "", 0, false
	}
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(cctx, bin, "image", "inspect", "--format", "{{.Id}}|{{.Size}}", image).Output()
	if err != nil {
		return "", 0, false
	}
	parts := strings.Split(strings.TrimSpace(string(out)), "|")
	if len(parts) == 0 || parts[0] == "" {
		return "", 0, false
	}
	id = parts[0]
	if len(parts) > 1 {
		if n, err := strconv.ParseInt(parts[1], 10, 64); err == nil {
			size = n
		}
	}
	return id, size, true
}

// ensureImage guarantees the image exists locally (inspect hit skips pull) and
// pulls it when missing & pulls are enabled. Failure yields ND_E_IMAGE_PULL
// with actionable details (offline docker load / preloaded image override).
func ensureImage(ctx context.Context, bin, image, stack string) (pulled bool, err error) {
	if bin == "" {
		return false, newRuntimeError("ND_E_RUNTIME_UNAVAILABLE", "未检测到 Docker/Podman", map[string]any{"stack": stack, "image": image})
	}
	if id, _, ok := dockerImageInspect(ctx, bin, image); ok && id != "" {
		return false, nil
	}
	details := map[string]any{
		"stack": stack, "image": image, "pullEnabled": imagePullEnabled(),
		"hint": "可在 Console 设置 images 中改用本机已有镜像名（按技术栈覆盖），或离线执行 docker load -i <镜像归档.tar> 后重试，或检查网络/镜像仓库后手动 docker pull " + image,
	}
	if !imagePullEnabled() {
		return false, newRuntimeError("ND_E_IMAGE_PULL", "运行镜像不在本地缓存且已禁用拉取："+image, details)
	}
	timeout := imagePullTimeout()
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(cctx, bin, "pull", image)
	out, runErr := cmd.CombinedOutput()
	if runErr != nil {
		msg := strings.TrimSpace(string(out))
		if len(msg) > 800 {
			msg = msg[len(msg)-800:]
		}
		if cctx.Err() == context.DeadlineExceeded {
			details["reason"] = "timeout"
			details["timeoutSec"] = int(timeout.Seconds())
			return false, newRuntimeError("ND_E_IMAGE_PULL", fmt.Sprintf("拉取运行镜像超时（%ds）：%s", int(timeout.Seconds()), image), details)
		}
		details["reason"] = "pull_failed"
		details["pullError"] = RedactString(msg)
		return false, newRuntimeError("ND_E_IMAGE_PULL", "拉取运行镜像失败："+image, details)
	}
	if id, _, ok := dockerImageInspect(ctx, bin, image); !ok || id == "" {
		details["reason"] = "verify_failed"
		return false, newRuntimeError("ND_E_IMAGE_PULL", "镜像拉取后仍无法在本机找到："+image, details)
	}
	return true, nil
}

// imageStatusList reports the configured runtime images and local cache state.
func (a *App) imageStatusList(ctx context.Context, stacks []string) []ImageStatus {
	s, _ := a.loadSettings(ctx)
	merged := effectiveImages(s)
	bin := dockerBinary()
	avail := dockerAvailable()
	want := stacks
	if len(want) == 0 {
		want = stackImageOrder
	}
	seen := map[string]bool{}
	out := []ImageStatus{}
	for _, stack := range want {
		stack = strings.ToLower(strings.TrimSpace(stack))
		if stack == "" || seen[stack] {
			continue
		}
		seen[stack] = true
		image, source := resolveImageForStack(s, stack)
		if image == "" {
			continue
		}
		st := ImageStatus{Stack: stack, Image: image, DefaultImage: stackImageDefaults[stack], Source: source}
		if s != nil && source == "settings" && s.Images[stack] != "" {
			st.Image = strings.TrimSpace(s.Images[stack])
		}
		if avail && bin != "" {
			if id, size, ok := dockerImageInspect(ctx, bin, image); ok {
				st.Present = true
				st.ID = id
				st.SizeBytes = size
			}
		}
		out = append(out, st)
	}
	_ = merged
	return out
}

// warmImages pulls missing runtime images (inspect hit skips pull). Returns the
// status list and a structured ND_E_IMAGE_PULL error if any pull failed.
func (a *App) warmImages(ctx context.Context, stacks []string) ([]ImageStatus, *apiError) {
	bin := dockerBinary()
	if !dockerAvailable() {
		return nil, newAPIError(503, "ND_E_RUNTIME_UNAVAILABLE", "Docker 不可用，无法预热镜像", map[string]any{"dockerAvailable": false})
	}
	s, _ := a.loadSettings(ctx)
	if len(stacks) == 0 {
		stacks = stackImageOrder
	}
	statuses := []ImageStatus{}
	failures := []map[string]any{}
	seen := map[string]bool{}
	for _, stack := range stacks {
		stack = strings.ToLower(strings.TrimSpace(stack))
		if stack == "" || seen[stack] {
			continue
		}
		seen[stack] = true
		image, source := resolveImageForStack(s, stack)
		if image == "" {
			continue
		}
		st := ImageStatus{Stack: stack, Image: image, DefaultImage: stackImageDefaults[stack], Source: source}
		pulled, err := ensureImage(ctx, bin, image, stack)
		if err != nil {
			st.Error = RedactString(err.Error())
			st.ErrorCode = "ND_E_IMAGE_PULL"
			if re, ok := err.(*RuntimeError); ok && re.Code != "" {
				st.ErrorCode = re.Code
				if hint, ok := re.Details["hint"].(string); ok {
					st.Hint = hint
				}
			}
			statuses = append(statuses, st)
			failures = append(failures, map[string]any{"stack": stack, "image": image, "code": st.ErrorCode, "error": st.Error, "hint": st.Hint})
			continue
		}
		st.Pulled = pulled
		if id, size, ok := dockerImageInspect(ctx, bin, image); ok {
			st.Present = true
			st.ID = id
			st.SizeBytes = size
		}
		statuses = append(statuses, st)
	}
	if len(failures) > 0 {
		code := "ND_E_IMAGE_PULL"
		return statuses, newAPIError(502, code, "部分运行镜像拉取失败", map[string]any{
			"images": statuses, "failures": failures,
			"hint": "可离线 docker load 导入镜像，或在 Console 设置 images 中按技术栈改用本机已有镜像名（NEBULA_DEPLOY_IMAGE_<STACK> 环境变量亦可覆盖）",
		})
	}
	return statuses, nil
}

// loadImageTar imports an offline image archive via `docker load -i <path>`
// (operator action; Console API / CLI `nebula images --load`).
func (a *App) loadImageTar(ctx context.Context, path string) (map[string]any, *apiError) {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil, newAPIError(400, "ND_E_VALIDATION", "缺少镜像归档路径（path）", map[string]any{"field": "path"})
	}
	st, err := os.Stat(path)
	if err != nil || st.IsDir() || !st.Mode().IsRegular() {
		return nil, newAPIError(400, "ND_E_VALIDATION", "镜像归档不存在或不是普通文件", map[string]any{"field": "path"})
	}
	bin := dockerBinary()
	if bin == "" || !dockerAvailable() {
		return nil, newAPIError(503, "ND_E_RUNTIME_UNAVAILABLE", "Docker 不可用，无法导入镜像", nil)
	}
	cctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	args := []string{"load", "-i", path}
	cmd := exec.CommandContext(cctx, bin, args...)
	out, err := cmd.CombinedOutput()
	if err != nil && strings.Contains(strings.ToLower(string(out)), "permission denied") && os.Geteuid() != 0 && canSudoN() {
		cmd = exec.CommandContext(cctx, "sudo", "-n", bin, "load", "-i", path)
		out, err = cmd.CombinedOutput()
	}
	text := strings.TrimSpace(string(out))
	loaded := []string{}
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		for _, prefix := range []string{"Loaded image:", "Loaded image ID:"} {
			if strings.HasPrefix(line, prefix) {
				loaded = append(loaded, strings.TrimSpace(strings.TrimPrefix(line, prefix)))
			}
		}
	}
	if err != nil {
		return nil, newAPIError(422, "ND_E_IMAGE_PULL", "离线导入镜像失败", map[string]any{"path": path, "output": RedactString(tailString(text, 600))})
	}
	return map[string]any{"ok": true, "path": path, "loaded": loaded, "output": RedactString(tailString(text, 600))}, nil
}

func tailString(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[len(s)-n:]
}

// sortedStacks returns known stacks in deterministic order (used by CLI/API).
func sortedStacks() []string {
	out := append([]string(nil), stackImageOrder...)
	sort.Strings(out)
	return out
}
