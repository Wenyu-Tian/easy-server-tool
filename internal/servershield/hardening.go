package servershield

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync/atomic"
	"time"
)

// HardeningCheck is one system-hardening baseline item.
type HardeningCheck struct {
	ID       string `json:"id"`
	Category string `json:"category"`
	Title    string `json:"title"`
	Desc     string `json:"desc"`
	Risk     string `json:"risk"`
	Current  string `json:"current"`
	Expected string `json:"expected"`
	Status   string `json:"status"` // passed | failed | unknown | skipped
	AutoFix  bool   `json:"autoFix"`
	Requires string `json:"requires"`
}

// hwWindowsNote is shown for every check on a Windows host.
const hwWindowsNote = "当前宿主为 Windows，暂不支持该加固检查"

// hwCacheSeq is bumped after write operations so the next read bypasses any
// stale cached check snapshot.
var hwCacheSeq atomic.Uint64

// hwEnv is the pure evaluation environment: a (possibly fake) root prefix, the
// host GOOS, precollected sysctl/service probe results.
type hwEnv struct {
	root          string
	goos          string
	sysctlMap     map[string]string
	serviceActive map[string]bool
	apparmorOK    bool
}

func hwPath(root, p string) string {
	if root == "" {
		return p
	}
	clean := filepath.Clean("/" + p)
	return filepath.Join(root, strings.TrimPrefix(clean, "/"))
}

func hwLogical(root, full string) string {
	if root == "" {
		return filepath.ToSlash(filepath.Clean(full))
	}
	rel, err := filepath.Rel(root, full)
	if err != nil || strings.HasPrefix(rel, "..") {
		return filepath.ToSlash(full)
	}
	return "/" + filepath.ToSlash(rel)
}

func hwReadFile(root, p string) ([]byte, bool) {
	b, err := os.ReadFile(hwPath(root, p))
	if err != nil {
		return nil, false
	}
	return b, true
}

func hwFileExists(root, p string) bool {
	fi, err := os.Stat(hwPath(root, p))
	return err == nil && !fi.IsDir()
}

func hwPathExists(root, p string) bool {
	_, err := os.Stat(hwPath(root, p))
	return err == nil
}

func hwStat(root, p string) (os.FileInfo, bool) {
	fi, err := os.Stat(hwPath(root, p))
	if err != nil {
		return nil, false
	}
	return fi, true
}

// hwGlob returns logical paths matching an absolute pattern under root.
func hwGlob(root, pattern string) []string {
	matches, err := filepath.Glob(hwPath(root, pattern))
	if err != nil {
		return nil
	}
	sort.Strings(matches)
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		out = append(out, hwLogical(root, m))
	}
	return out
}

func hwReadDirNames(root, p string) []string {
	entries, err := os.ReadDir(hwPath(root, p))
	if err != nil {
		return nil
	}
	out := make([]string, 0, len(entries))
	for _, e := range entries {
		out = append(out, e.Name())
	}
	sort.Strings(out)
	return out
}

func hwCountStatuses(items []HardeningCheck) (passed, failed int) {
	for _, c := range items {
		switch c.Status {
		case "passed":
			passed++
		case "failed":
			failed++
		}
	}
	return
}

// hardeningChecks evaluates all hardening checks, cached for 30 seconds.
func (a *App) hardeningChecks(ctx context.Context) []HardeningCheck {
	key := fmt.Sprintf("hardening.checks.v1.%d", hwCacheSeq.Load())
	if v, err := a.cached(key, 30*time.Second, func() (any, error) {
		return a.collectHardeningChecks(ctx), nil
	}); err == nil {
		if items, ok := v.([]HardeningCheck); ok {
			return items
		}
	}
	return a.collectHardeningChecks(ctx)
}

// collectHardeningChecks runs fresh evaluation against the host (or fake root).
func (a *App) collectHardeningChecks(ctx context.Context) []HardeningCheck {
	if ctx == nil {
		ctx = context.Background()
	}
	goos := runtime.GOOS
	if a != nil {
		if info := a.osInfo(); info.GOOS != "" {
			goos = strings.ToLower(info.GOOS)
		}
	}
	env := hwEnv{root: a.root, goos: goos}
	if goos == "windows" {
		return evalHardeningChecks(env)
	}
	if env.root == "" {
		// Real host: prefer `sysctl -n <key>` for effective runtime values.
		probe := map[string]string{}
		for _, key := range hwAllSysctlKeys() {
			res := a.run(ctx, "sysctl", "-n", key)
			if res.ExitCode == 0 {
				if v := strings.TrimSpace(res.Stdout); v != "" {
					probe[key] = v
				}
			}
		}
		env.sysctlMap = probe
	}
	active := map[string]bool{}
	if res := a.run(ctx, "systemctl", "is-active", "auditd"); res.ExitCode == 0 && strings.TrimSpace(res.Stdout) == "active" {
		active["auditd"] = true
	}
	env.serviceActive = active
	if res := a.run(ctx, "aa-status"); res.ExitCode == 0 && strings.Contains(strings.ToLower(res.Stdout), "apparmor module is loaded") {
		env.apparmorOK = true
	}
	return evalHardeningChecks(env)
}
