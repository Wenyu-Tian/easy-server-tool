package installer

import (
	"errors"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/nebula-console/nebula/internal/sshpkg"
)

// ShellPrefix loads common PATH locations (nvm, ~/.local/bin, /usr/local/bin) and
// sources nvm when present. Non-interactive. Mirrors SHELL_PREFIX in installer.ts.
const ShellPrefix = `export PATH="$HOME/.local/share/nvm/versions/node/*/bin:$HOME/.nvm/versions/node/*/bin:$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; ` +
	`if [ -s "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true; fi; `

// Quote wraps value in single quotes for POSIX shells (only whitelisted values are passed).
func Quote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", `'\''`) + "'"
}

func toolBins(t *InstallerTool) []struct{ bin, cmd string } {
	out := []struct{ bin, cmd string }{{t.Bin, t.VersionCmd}}
	for _, b := range t.ExtraBins {
		out = append(out, struct{ bin, cmd string }{b.Bin, b.VersionCmd})
	}
	return out
}

// BuildCheckCommand generates the static check command for a whitelisted tool.
func BuildCheckCommand(toolID string) string {
	tool := GetTool(toolID)
	if tool == nil {
		return ""
	}
	lines := make([]string, 0, 1+len(tool.ExtraBins))
	for _, b := range toolBins(tool) {
		lines = append(lines,
			"P=$(command -v "+b.bin+" 2>/dev/null || true); "+
				"if [ -n \"$P\" ]; then printf '%s\\t%s\\t%s\\n' "+Quote(b.bin)+" \"$P\" \"$("+b.cmd+" 2>&1 | head -n 1 | tr -d '\\r')\"; "+
				"else printf '%s\\t\\t\\n' "+Quote(b.bin)+"; fi")
	}
	return ShellPrefix + strings.Join(lines, "; ")
}

// HostPlatform is the result of remote platform detection.
type HostPlatform struct {
	OS                string `json:"os"`
	Distro            string `json:"distro"`
	PkgManager        string `json:"pkgManager"`
	Sudo              string `json:"sudo"`
	User              string `json:"user"`
	Home              string `json:"home"`
	Node              string `json:"node,omitempty"`
	NpmPrefixWritable string `json:"npmPrefixWritable,omitempty"`
	Nvm               bool   `json:"nvm"`
}

// PlatformScript mirrors PLATFORM_SCRIPT verbatim.
const PlatformScript = ShellPrefix + `
echo "OS=$(uname -s 2>/dev/null || echo unknown)"
if [ -r /etc/os-release ]; then . /etc/os-release 2>/dev/null; echo "DISTRO=${ID:-unknown}"; echo "DISTRO_NAME=${PRETTY_NAME:-${NAME:-unknown}}"; else echo "DISTRO=unknown"; echo "DISTRO_NAME=unknown"; fi
echo "USER=$(id -un)"
echo "HOME=$HOME"
if [ "$(id -u)" = "0" ]; then echo "SUDO=root"; elif sudo -n true 2>/dev/null; then echo "SUDO=passwordless"; else echo "SUDO=none"; fi
if command -v apt-get >/dev/null 2>&1; then echo "PKG=apt"; elif command -v dnf >/dev/null 2>&1; then echo "PKG=dnf"; elif command -v yum >/dev/null 2>&1; then echo "PKG=yum"; elif command -v apk >/dev/null 2>&1; then echo "PKG=apk"; elif command -v pacman >/dev/null 2>&1; then echo "PKG=pacman"; else echo "PKG=unknown"; fi
if command -v node >/dev/null 2>&1; then echo "NODE=$(node -v 2>/dev/null)"; else echo "NODE="; fi
if [ -s "$HOME/.nvm/nvm.sh" ]; then echo "NVM=yes"; else echo "NVM=no"; fi
NP=$(npm config get prefix 2>/dev/null | head -n 1 || true)
if [ -n "$NP" ] && [ -w "$NP" -o -w "$NP/lib" ] 2>/dev/null; then echo "NPMPREFIX_WRITABLE=$NP"; else echo "NPMPREFIX_WRITABLE="; fi
echo "DONE=1"
`

var lineSplitRe = regexp.MustCompile(`\r?\n`)

func parseKv(text string) map[string]string {
	out := map[string]string{}
	for _, line := range lineSplitRe.Split(text, -1) {
		idx := strings.Index(line, "=")
		if idx <= 0 {
			continue
		}
		out[line[:idx]] = line[idx+1:]
	}
	return out
}

// DetectPlatform runs the platform detection script over an existing SSH connection.
func DetectPlatform(conn *sshpkg.Conn, timeoutMs int) (HostPlatform, error) {
	if timeoutMs <= 0 {
		timeoutMs = 12000
	}
	res, err := conn.Exec(PlatformScript, time.Duration(timeoutMs)*time.Millisecond, 64*1024)
	if err != nil {
		return HostPlatform{}, err
	}
	kv := parseKv(res.Stdout)
	p := HostPlatform{
		OS:                kv["OS"],
		Distro:            kv["DISTRO"],
		PkgManager:        kv["PKG"],
		Sudo:              kv["SUDO"],
		User:              kv["USER"],
		Home:              kv["HOME"],
		Node:              kv["NODE"],
		Nvm:               kv["NVM"] == "yes",
		NpmPrefixWritable: kv["NPMPREFIX_WRITABLE"],
	}
	if p.OS == "" {
		p.OS = "Linux"
	}
	if p.Distro == "" {
		p.Distro = "unknown"
	}
	switch p.PkgManager {
	case "apt", "dnf", "yum", "apk", "pacman":
	default:
		p.PkgManager = "unknown"
	}
	if p.Sudo != "root" && p.Sudo != "passwordless" {
		p.Sudo = "none"
	}
	if p.Home == "" {
		p.Home = "~"
	}
	return p, nil
}

// ToolCheck is the per-tool check result sent to the frontend.
type ToolCheck struct {
	ID        string `json:"id"`
	Installed bool   `json:"installed"`
	Version   string `json:"version,omitempty"`
	Path      string `json:"path,omitempty"`
	Detail    string `json:"detail,omitempty"`
}

func parseCheckOutput(tool *InstallerTool, stdout string) ToolCheck {
	type row struct{ path, version string }
	rows := map[string]row{}
	for _, line := range lineSplitRe.Split(stdout, -1) {
		if strings.TrimSpace(line) == "" {
			continue
		}
		parts := strings.Split(line, "\t")
		bin := parts[0]
		if bin == "" {
			continue
		}
		p := ""
		if len(parts) > 1 {
			p = parts[1]
		}
		ver := ""
		if len(parts) > 2 {
			ver = strings.TrimSpace(strings.Join(parts[2:], "\t"))
		}
		rows[bin] = row{path: p, version: ver}
	}
	main, ok := rows[tool.Bin]
	if ok && main.path != "" {
		var missing []string
		for _, e := range tool.ExtraBins {
			if r, ok := rows[e.Bin]; !ok || r.path == "" {
				missing = append(missing, e.Label)
			}
		}
		if len(missing) > 0 {
			return ToolCheck{
				ID:        tool.ID,
				Installed: false,
				Version:   main.version,
				Path:      main.path,
				Detail:    "缺少 " + strings.Join(missing, "、"),
			}
		}
		var extraParts []string
		for _, e := range tool.ExtraBins {
			if r, ok := rows[e.Bin]; ok && r.version != "" {
				extraParts = append(extraParts, e.Label+" "+r.version)
			}
		}
		extraText := strings.Join(extraParts, " · ")
		version := main.version
		if extraText != "" {
			sep := ""
			if main.version != "" {
				sep = " · "
			}
			version = main.version + sep + extraText
		}
		return ToolCheck{ID: tool.ID, Installed: true, Version: version, Path: main.path}
	}
	return ToolCheck{ID: tool.ID, Installed: false, Detail: "未检测到可执行文件"}
}

// CheckTool checks one tool over an existing SSH connection.
func CheckTool(conn *sshpkg.Conn, toolID string, timeoutMs int) ToolCheck {
	tool := GetTool(toolID)
	if tool == nil {
		return ToolCheck{ID: toolID, Installed: false, Detail: "未知工具"}
	}
	if timeoutMs <= 0 {
		timeoutMs = 10000
	}
	res, err := conn.Exec(BuildCheckCommand(toolID), time.Duration(timeoutMs)*time.Millisecond, 16*1024)
	if err != nil {
		return ToolCheck{ID: toolID, Installed: false, Detail: err.Error()}
	}
	return parseCheckOutput(tool, res.Stdout)
}

// CheckTools concurrently checks multiple tools on a single SSH connection and
// preserves the request order.
func CheckTools(conn *sshpkg.Conn, toolIDs []string, concurrency, timeoutMs int) []ToolCheck {
	if concurrency <= 0 {
		concurrency = 4
	}
	if timeoutMs <= 0 {
		timeoutMs = 12000
	}
	results := make([]ToolCheck, len(toolIDs))
	if len(toolIDs) == 0 {
		return results
	}
	n := concurrency
	if n > len(toolIDs) {
		n = len(toolIDs)
	}
	jobs := make(chan int)
	var wg sync.WaitGroup
	for w := 0; w < n; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for idx := range jobs {
				results[idx] = CheckTool(conn, toolIDs[idx], timeoutMs)
			}
		}()
	}
	for i := range toolIDs {
		jobs <- i
	}
	close(jobs)
	wg.Wait()
	return results
}

// CheckResult is returned by CheckToolsForHost.
type CheckResult struct {
	Checks   []ToolCheck
	Platform HostPlatform
}

// CheckToolsForHost dials the host once, detects the platform and checks the
// requested tools. When toolIDs is empty all catalog tools are checked.
func CheckToolsForHost(dial func(timeoutMs int) (*sshpkg.Conn, error), toolIDs []string) (*CheckResult, error) {
	ids := make([]string, 0, len(toolIDs))
	if len(toolIDs) > 0 {
		for _, id := range toolIDs {
			if GetTool(id) != nil {
				ids = append(ids, id)
			}
		}
	} else {
		ids = AllToolIDs()
	}
	conn, err := dial(15000)
	if err != nil {
		if errors.Is(err, ErrHostNotFound) {
			return nil, err
		}
		return nil, err
	}
	defer conn.Close()
	platform, err := DetectPlatform(conn, 12000)
	if err != nil {
		return nil, err
	}
	checks := CheckTools(conn, ids, 4, 12000)
	if checks == nil {
		checks = []ToolCheck{}
	}
	return &CheckResult{Checks: checks, Platform: platform}, nil
}

// ErrHostNotFound is returned by a dial function when the host record is missing.
var ErrHostNotFound = errors.New("主机不存在")

// CheckToolsOnConn detects the platform and checks toolIDs over an already
// borrowed SSH connection (caller retains ownership and must not close it
// here). Used by the API layer's pooled connection path.
func CheckToolsOnConn(conn *sshpkg.Conn, toolIDs []string) (*CheckResult, error) {
	ids := make([]string, 0, len(toolIDs))
	if len(toolIDs) > 0 {
		for _, id := range toolIDs {
			if GetTool(id) != nil {
				ids = append(ids, id)
			}
		}
	} else {
		ids = AllToolIDs()
	}
	platform, err := DetectPlatform(conn, 12000)
	if err != nil {
		return nil, err
	}
	checks := CheckTools(conn, ids, 4, 12000)
	if checks == nil {
		checks = []ToolCheck{}
	}
	return &CheckResult{Checks: checks, Platform: platform}, nil
}
