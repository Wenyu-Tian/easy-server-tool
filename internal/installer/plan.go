package installer

import (
	"errors"
	"regexp"
	"strings"
)

// PlanStep is one executable step of an install plan.
type PlanStep struct {
	Phase     string // "check" | "prep" | "install" | "verify"
	Label     string
	Command   string
	TimeoutMs int
}

// InstallPlan is the plan derived from a whitelisted tool + platform detection.
type InstallPlan struct {
	Tool          *InstallerTool
	Platform      HostPlatform
	Steps         []PlanStep
	NeedsNodePrep bool
	Warnings      []string
}

func aptInstallCommand(pkg string) string {
	return aptInstallCommandVersion(pkg, "")
}

// aptInstallCommandVersion builds the apt-get command. When version is
// non-empty the package is pinned as pkg=version with --allow-downgrades so
// switching to an older repository version works as well.
func aptInstallCommandVersion(pkg, version string) string {
	pkgSpec := pkg
	downgrade := ""
	if version != "" {
		pkgSpec = pkg + "=" + version
		downgrade = " --allow-downgrades"
	}
	return ShellPrefix +
		`if [ "$(id -u)" = "0" ]; then SUDO=''; else SUDO='sudo -n'; fi; ` +
		`$SUDO env DEBIAN_FRONTEND=noninteractive apt-get update -qq && ` +
		`$SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq` + downgrade + ` -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold ` + Quote(pkgSpec)
}

func nvmSnippet(versionSpec string) string {
	return ShellPrefix +
		`if [ ! -s "$HOME/.nvm/nvm.sh" ]; then ` +
		`echo '[nebula] 未检测到 nvm，正在安装 nvm...'; ` +
		`curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh -o /tmp/nebula-nvm-install.sh && bash /tmp/nebula-nvm-install.sh; rm -f /tmp/nebula-nvm-install.sh; ` +
		`fi; ` +
		`. "$HOME/.nvm/nvm.sh"; ` +
		`echo '[nebula] 使用 nvm 安装 Node ` + versionSpec + ` ...'; ` +
		`nvm install ` + Quote(versionSpec) + ` && nvm alias default ` + Quote(versionSpec) + ` && nvm use ` + Quote(versionSpec) + ` && ` +
		`echo "[nebula] node $(node -v) / npm $(npm -v)"`
}

func npmInstallCommand(pkg string, platform HostPlatform) (command string, warnings []string) {
	return npmInstallCommandVersion(pkg, "", platform)
}

// npmInstallCommandVersion builds the npm global install command for pkgSpec
// (already validated; e.g. "pnpm@9.15.0" or "pnpm").
func npmInstallCommandVersion(pkgSpec string, _ string, platform HostPlatform) (command string, warnings []string) {
	base := ShellPrefix
	// 1) root or passwordless sudo: install globally to the system prefix.
	if platform.Sudo != "none" {
		sudo := ""
		if platform.Sudo != "root" {
			sudo = `sudo -n env PATH="$PATH" `
		}
		return base + sudo + `npm install -g --no-audit --no-fund ` + Quote(pkgSpec), nil
	}
	// 2) no sudo, npm global prefix is writable by the current user.
	if platform.NpmPrefixWritable != "" {
		return base + `npm install -g --no-audit --no-fund ` + Quote(pkgSpec), nil
	}
	// 3) fallback to ~/.npm-global and export PATH via ~/.bashrc.
	warnings = append(warnings, "当前用户无免密 sudo，已安装到用户目录 ~/.npm-global/bin（已自动加入 PATH 与 ~/.bashrc）")
	command = base +
		`NPM_GLOBAL="$HOME/.npm-global"; mkdir -p "$NPM_GLOBAL"; ` +
		`export NPM_CONFIG_PREFIX="$NPM_GLOBAL"; export PATH="$NPM_GLOBAL/bin:$PATH"; ` +
		`npm install -g --no-audit --no-fund ` + Quote(pkgSpec) + ` && ` +
		`if ! grep -q 'npm-global/bin' "$HOME/.bashrc" 2>/dev/null; then printf '\nexport PATH="$HOME/.npm-global/bin:$PATH"\n' >> "$HOME/.bashrc"; fi`
	return command, warnings
}

// BuildInstallPlan mirrors buildInstallPlan in installer.ts. Commands only
// incorporate whitelisted static values, validated version specs and detected
// platform facts. An optional version argument selects a specific version:
//   - npm: <pkg>@<version> (e.g. pnpm@9.15.0, pnpm@next, pnpm@^9)
//   - nvm: nvm install <spec> (lts/*, lts/jod, 22, 22.11.0, node)
//   - apt: apt-get install --allow-downgrades <pkg>=<version>
//
// Empty version (or "latest" for npm / "lts/*" for nvm) keeps the legacy
// default behaviour.
func BuildInstallPlan(toolID string, platform HostPlatform, versionArg ...string) (*InstallPlan, error) {
	tool := GetTool(toolID)
	if tool == nil {
		return nil, errors.New("未知工具")
	}
	version := ""
	if len(versionArg) > 0 {
		version = strings.TrimSpace(versionArg[0])
	}
	if err := ValidateVersion(version); err != nil {
		return nil, err
	}
	if IsDefaultVersion(tool.Method, version) {
		version = ""
	}
	plan := &InstallPlan{Tool: tool, Platform: platform}
	effectiveNode := platform.Node

	if tool.NeedsNode && platform.Node == "" {
		plan.NeedsNodePrep = true
		if platform.PkgManager != "apt" && !platform.Nvm {
			plan.Warnings = append(plan.Warnings, "未检测到 Node.js，且系统不是 apt 系；将尝试通过 nvm 安装 Node LTS。")
		}
		plan.Steps = append(plan.Steps, PlanStep{
			Phase:     "prep",
			Label:     "安装 Node.js LTS 运行时（nvm）",
			Command:   nvmSnippet("lts/*") + `; export PATH="$HOME/.nvm/versions/node/$(ls "$HOME/.nvm/versions/node" 2>/dev/null | sort -V | tail -n 1)/bin:$PATH"`,
			TimeoutMs: 480000,
		})
		effectiveNode = "lts"
	}

	switch tool.Method {
	case "nvm":
		spec := "lts/*"
		label := "通过 nvm 安装 Node.js LTS"
		if platform.Node != "" {
			label = "通过 nvm 确认 / 升级 Node.js LTS"
		}
		if version != "" {
			spec = version
			label = "通过 nvm 安装 Node.js " + spec
		}
		plan.Steps = append(plan.Steps, PlanStep{
			Phase:     "install",
			Label:     label,
			Command:   nvmSnippet(spec),
			TimeoutMs: 480000,
		})
	case "npm":
		p := platform
		p.Node = effectiveNode
		pkgSpec := tool.Pkg
		label := "npm 全局安装 " + tool.Pkg
		if version != "" {
			pkgSpec = tool.Pkg + "@" + version
			label = "npm 全局安装 " + pkgSpec
		}
		cmd, warns := npmInstallCommandVersion(pkgSpec, version, p)
		plan.Warnings = append(plan.Warnings, warns...)
		plan.Steps = append(plan.Steps, PlanStep{
			Phase:     "install",
			Label:     label,
			Command:   cmd,
			TimeoutMs: 420000,
		})
	case "apt":
		if version != "" && platform.PkgManager != "apt" {
			return nil, errors.New("当前系统使用 " + platform.PkgManager + " 包管理器，暂不支持指定版本安装；请留空版本使用默认安装。")
		}
		switch platform.PkgManager {
		case "apt":
			if platform.Sudo == "none" {
				return nil, errors.New("该工具需要通过 apt-get 安装，但当前用户没有 root 权限且 sudo 需要密码。请为管理员配置免密 sudo，或手动以 root 身份安装。")
			}
			label := "apt-get 安装 " + tool.Pkg
			if version != "" {
				label = "apt-get 安装 " + tool.Pkg + "=" + version
			}
			plan.Steps = append(plan.Steps, PlanStep{
				Phase:     "install",
				Label:     label,
				Command:   aptInstallCommandVersion(tool.Pkg, version),
				TimeoutMs: 480000,
			})
		case "dnf", "yum":
			if platform.Sudo == "none" {
				return nil, errors.New("该工具需要通过系统包管理器安装，但当前用户没有 sudo 权限。")
			}
			sudo := ""
			if platform.Sudo != "root" {
				sudo = "sudo -n "
			}
			pm := platform.PkgManager
			plan.Steps = append(plan.Steps, PlanStep{
				Phase:     "install",
				Label:     pm + " 安装 " + tool.Pkg,
				Command:   ShellPrefix + sudo + pm + " install -y " + Quote(tool.Pkg),
				TimeoutMs: 480000,
			})
			plan.Warnings = append(plan.Warnings, "系统为 "+platform.Distro+"，已使用 "+pm+" 尝试安装同名软件包；若包名不同请手动安装。")
		case "apk":
			sudo := ""
			if platform.Sudo != "root" {
				sudo = "sudo -n "
			}
			plan.Steps = append(plan.Steps, PlanStep{
				Phase:     "install",
				Label:     "apk 安装 " + tool.Pkg,
				Command:   ShellPrefix + sudo + "apk add --no-cache " + Quote(tool.Pkg),
				TimeoutMs: 480000,
			})
			plan.Warnings = append(plan.Warnings, "系统为 Alpine，已使用 apk 尝试安装同名软件包。")
		case "pacman":
			sudo := ""
			if platform.Sudo != "root" {
				sudo = "sudo -n "
			}
			labelPkg := tool.Pkg
			if labelPkg == "ripgrep" {
				labelPkg = "ripgrep"
			}
			plan.Steps = append(plan.Steps, PlanStep{
				Phase:     "install",
				Label:     "pacman 安装 " + labelPkg,
				Command:   ShellPrefix + sudo + "pacman -Sy --noconfirm " + Quote(tool.Pkg),
				TimeoutMs: 480000,
			})
		default:
			return nil, errors.New("不支持的 Linux 发行版（" + platform.Distro + "）：未找到 apt-get/dnf/yum/apk/pacman，请手动安装 " + tool.Name + "。")
		}
	}
	return plan, nil
}

// BuildVerifyCommand returns the multi-path version verification command.
func BuildVerifyCommand(toolID string) string {
	tool := GetTool(toolID)
	if tool == nil {
		return ""
	}
	bins := toolBins(tool)
	lines := make([]string, 0, len(bins))
	for _, b := range bins {
		lines = append(lines,
			"P=$(command -v "+b.bin+" 2>/dev/null || true); "+
				"if [ -n \"$P\" ]; then printf 'NEBULA_OK %s\\t%s\\t%s\\n' "+Quote(b.bin)+" \"$P\" \"$("+b.cmd+" 2>&1 | head -n 1 | tr -d '\\r')\"; "+
				"else printf 'NEBULA_MISS %s\\n' "+Quote(b.bin)+"; fi")
	}
	return ShellPrefix + strings.Join(lines, "; ")
}

var nebulaOkRe = regexp.MustCompile(`^NEBULA_OK (\S+)\t`)

// VerifySucceeded reports whether every expected binary reported NEBULA_OK.
func VerifySucceeded(toolID, stdout string) bool {
	tool := GetTool(toolID)
	if tool == nil {
		return false
	}
	ok := map[string]bool{}
	for _, line := range lineSplitRe.Split(stdout, -1) {
		if m := nebulaOkRe.FindStringSubmatch(line); m != nil {
			ok[m[1]] = true
		}
	}
	for _, b := range toolBins(tool) {
		if !ok[b.bin] {
			return false
		}
	}
	return true
}
