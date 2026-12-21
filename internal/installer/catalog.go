// Package installer implements the Software Center backend: the static tool
// catalog, remote platform detection / tool checks, install plan generation
// and streaming SSH command execution. All install commands are built from
// the fixed whitelist below; user input is never concatenated into commands.
package installer

// ToolCategory values mirror lib/panels/installer-catalog.ts.
type ExtraBin struct {
	Bin        string `json:"bin"`
	VersionCmd string `json:"versionCmd"`
	Label      string `json:"label"`
}

// InstallerTool is the full catalog entry (mirrors the TS InstallerTool).
type InstallerTool struct {
	ID          string     `json:"id"`
	Name        string     `json:"name"`
	Tagline     string     `json:"tagline"`
	Description string     `json:"description"`
	Category    string     `json:"category"`
	Icon        string     `json:"icon"`
	Color       string     `json:"color"`
	Bin         string     `json:"bin"`
	VersionCmd  string     `json:"versionCmd"`
	Method      string     `json:"method"`
	Pkg         string     `json:"pkg"`
	Featured    bool       `json:"featured,omitempty"`
	NeedsNode   bool       `json:"needsNode,omitempty"`
	NeedsSudo   bool       `json:"needsSudo,omitempty"`
	Eta         string     `json:"eta"`
	Note        string     `json:"note,omitempty"`
	ExtraBins   []ExtraBin `json:"extraBins,omitempty"`
}

// ToolPublicInfo is the public view returned by GET /api/install/tools.
type ToolPublicInfo struct {
	ID                 string `json:"id"`
	Name               string `json:"name"`
	Tagline            string `json:"tagline"`
	Description        string `json:"description"`
	Category           string `json:"category"`
	CategoryLabel      string `json:"categoryLabel"`
	Icon               string `json:"icon"`
	Color              string `json:"color"`
	Bin                string `json:"bin"`
	Method             string `json:"method"`
	Pkg                string `json:"pkg"`
	Featured           bool   `json:"featured"`
	NeedsNode          bool   `json:"needsNode"`
	NeedsSudo          bool   `json:"needsSudo"`
	Eta                string `json:"eta"`
	Note               string `json:"note,omitempty"`
	Versioned          bool   `json:"versioned"`
	VersionKind        string `json:"versionKind"`
	VersionLabel       string `json:"versionLabel"`
	VersionPlaceholder string `json:"versionPlaceholder"`
	DefaultVersion     string `json:"defaultVersion"`
	PluginID           string `json:"pluginId,omitempty"`
}

// ToolCategory is one entry of the categories list.
type ToolCategory struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Count int    `json:"count"`
}

var toolCategoryLabels = map[string]string{
	"ai":              "AI 工具",
	"runtime":         "运行时",
	"package-manager": "包管理",
	"dev":             "开发工具",
	"ops":             "运维工具",
	"utility":         "系统工具",
}

var toolCategoryOrder = []string{"ai", "runtime", "package-manager", "dev", "ops", "utility"}

// InstallerTools is a verbatim port of INSTALLER_TOOLS from the legacy TS catalog.
var InstallerTools = []InstallerTool{
	{
		ID:          "claude-code",
		Name:        "Claude Code",
		Tagline:     "Anthropic 官方终端 AI 编程助手",
		Description: "在终端中直接读写代码库、执行命令与调试的代理式编程工具。通过 npm 全局安装 @anthropic-ai/claude-code，支持交互式与无头模式。",
		Category:    "ai",
		Icon:        "Sparkles",
		Color:       "#fb923c",
		Bin:         "claude",
		VersionCmd:  "claude --version",
		Method:      "npm",
		Pkg:         "@anthropic-ai/claude-code",
		Featured:    true,
		NeedsNode:   true,
		Eta:         "约 30–90 秒",
		Note:        "安装后首次运行 `claude` 需登录 Anthropic 账号或配置 API Key。",
	},
	{
		ID:          "codex",
		Name:        "Codex CLI",
		Tagline:     "OpenAI 终端编码代理",
		Description: "OpenAI 开源的命令行编码助手，可在本地仓库中理解上下文、生成补丁并运行测试。通过 npm 全局安装 @openai/codex。",
		Category:    "ai",
		Icon:        "Terminal",
		Color:       "#34d399",
		Bin:         "codex",
		VersionCmd:  "codex --version",
		Method:      "npm",
		Pkg:         "@openai/codex",
		Featured:    true,
		NeedsNode:   true,
		Eta:         "约 30–90 秒",
		Note:        "安装后运行 `codex` 并完成 OpenAI 账号登录。",
	},
	{
		ID:          "nodejs",
		Name:        "Node.js LTS",
		Tagline:     "JavaScript 运行时与 npm",
		Description: "包含 Node.js LTS 与 npm。优先检测系统已有版本；未安装时通过 nvm（自动安装 nvm 脚本）安装最新 LTS 版本并设为默认。",
		Category:    "runtime",
		Icon:        "Hexagon",
		Color:       "#84cc16",
		Bin:         "node",
		VersionCmd:  "node -v",
		Method:      "nvm",
		Pkg:         "lts/*",
		Featured:    true,
		Eta:         "约 1–3 分钟",
		Note:        "通过 nvm 安装，无需 sudo；新终端会自动加载 nvm 配置。",
		ExtraBins:   []ExtraBin{{Bin: "npm", VersionCmd: "npm -v", Label: "npm"}},
	},
	{
		ID:          "pnpm",
		Name:        "pnpm",
		Tagline:     "高效、节省磁盘的包管理器",
		Description: "基于内容寻址存储的快速包管理器，硬链接复用依赖，安装速度更快、占用空间更小。",
		Category:    "package-manager",
		Icon:        "Package",
		Color:       "#fbbf24",
		Bin:         "pnpm",
		VersionCmd:  "pnpm --version",
		Method:      "npm",
		Pkg:         "pnpm",
		NeedsNode:   true,
		Eta:         "约 20–60 秒",
	},
	{
		ID:          "yarn",
		Name:        "Yarn",
		Tagline:     "经典 JavaScript 包管理器",
		Description: "Facebook 推出的包管理工具，适合维护仍使用 Yarn Classic 的项目。",
		Category:    "package-manager",
		Icon:        "Boxes",
		Color:       "#60a5fa",
		Bin:         "yarn",
		VersionCmd:  "yarn --version",
		Method:      "npm",
		Pkg:         "yarn",
		NeedsNode:   true,
		Eta:         "约 20–60 秒",
	},
	{
		ID:          "git",
		Name:        "Git",
		Tagline:     "分布式版本控制系统",
		Description: "现代软件开发的基础工具，用于克隆仓库、管理提交与分支。",
		Category:    "dev",
		Icon:        "GitBranch",
		Color:       "#f97316",
		Bin:         "git",
		VersionCmd:  "git --version",
		Method:      "apt",
		Pkg:         "git",
		NeedsSudo:   true,
		Eta:         "约 30–90 秒",
	},
	{
		ID:          "ripgrep",
		Name:        "ripgrep",
		Tagline:     "极速代码搜索工具 rg",
		Description: "递归搜索当前目录的正则匹配，默认尊重 .gitignore，速度远超传统 grep。",
		Category:    "dev",
		Icon:        "SearchCode",
		Color:       "#a78bfa",
		Bin:         "rg",
		VersionCmd:  "rg --version",
		Method:      "apt",
		Pkg:         "ripgrep",
		NeedsSudo:   true,
		Eta:         "约 20–60 秒",
	},
	{
		ID:          "jq",
		Name:        "jq",
		Tagline:     "命令行 JSON 处理器",
		Description: "轻量灵活的 JSON 过滤与转换工具，运维脚本与 API 调试必备。",
		Category:    "utility",
		Icon:        "Braces",
		Color:       "#22d3ee",
		Bin:         "jq",
		VersionCmd:  "jq --version",
		Method:      "apt",
		Pkg:         "jq",
		NeedsSudo:   true,
		Eta:         "约 15–45 秒",
	},
	{
		ID:          "curl",
		Name:        "curl",
		Tagline:     "命令行 HTTP 客户端",
		Description: "通过 URL 传输数据的标准工具，支持 HTTP/HTTPS/FTP 等协议。",
		Category:    "utility",
		Icon:        "Globe",
		Color:       "#38bdf8",
		Bin:         "curl",
		VersionCmd:  "curl --version",
		Method:      "apt",
		Pkg:         "curl",
		NeedsSudo:   true,
		Eta:         "约 15–45 秒",
	},
	{
		ID:          "wget",
		Name:        "wget",
		Tagline:     "稳定的文件下载器",
		Description: "支持断点续传与递归下载的命令行下载工具，常用于脚本中拉取安装包。",
		Category:    "utility",
		Icon:        "Download",
		Color:       "#2dd4bf",
		Bin:         "wget",
		VersionCmd:  "wget --version",
		Method:      "apt",
		Pkg:         "wget",
		NeedsSudo:   true,
		Eta:         "约 15–45 秒",
	},
	{
		ID:          "tmux",
		Name:        "tmux",
		Tagline:     "终端复用器",
		Description: "在单个终端窗口中管理多个会话与窗格，断开 SSH 后任务仍可在后台持续运行。",
		Category:    "ops",
		Icon:        "PanelsTopLeft",
		Color:       "#4ade80",
		Bin:         "tmux",
		VersionCmd:  "tmux -V",
		Method:      "apt",
		Pkg:         "tmux",
		NeedsSudo:   true,
		Eta:         "约 15–45 秒",
	},
	{
		ID:          "htop",
		Name:        "htop",
		Tagline:     "交互式进程与资源监视器",
		Description: "比 top 更直观的进程查看器，彩色显示 CPU、内存与交换分区占用，支持鼠标操作。",
		Category:    "ops",
		Icon:        "Activity",
		Color:       "#f472b6",
		Bin:         "htop",
		VersionCmd:  "htop --version",
		Method:      "apt",
		Pkg:         "htop",
		NeedsSudo:   true,
		Eta:         "约 15–45 秒",
	},
	{
		ID:          "docker",
		Name:        "Docker Engine",
		Tagline:     "容器运行时（可选）",
		Description: "通过 apt 安装 docker.io 引擎与 CLI。安装完成后可使用 docker 命令管理容器与镜像。",
		Category:    "ops",
		Icon:        "Container",
		Color:       "#60a5fa",
		Bin:         "docker",
		VersionCmd:  "docker --version",
		Method:      "apt",
		Pkg:         "docker.io",
		NeedsSudo:   true,
		Eta:         "约 1–3 分钟",
		Note:        "如需以非 root 用户运行容器，请将当前用户加入 docker 组并重新登录。",
	},
}

var toolMap = func() map[string]*InstallerTool {
	m := make(map[string]*InstallerTool, len(InstallerTools))
	for i := range InstallerTools {
		m[InstallerTools[i].ID] = &InstallerTools[i]
	}
	return m
}()

// GetTool returns the whitelisted tool for id, or nil when unknown.
// Built-in catalog tools take precedence; plugin-contributed tools (registered
// via RegisterExternalToolsProvider / RegisterExternalToolSource) are merged in.
func GetTool(id string) *InstallerTool {
	if t, ok := toolMap[id]; ok {
		return t
	}
	return GetExternalTool(id)
}

// ToPublicTool strips server-only fields and adds categoryLabel (matches toPublicTool).
func ToPublicTool(t InstallerTool) ToolPublicInfo {
	note := t.Note
	return ToolPublicInfo{
		ID:                 t.ID,
		Name:               t.Name,
		Tagline:            t.Tagline,
		Description:        t.Description,
		Category:           t.Category,
		CategoryLabel:      toolCategoryLabels[t.Category],
		Icon:               t.Icon,
		Color:              t.Color,
		Bin:                t.Bin,
		Method:             t.Method,
		Pkg:                t.Pkg,
		Featured:           t.Featured,
		NeedsNode:          t.NeedsNode,
		NeedsSudo:          t.NeedsSudo,
		Eta:                t.Eta,
		Note:               note,
		Versioned:          true,
		VersionKind:        t.Method,
		VersionLabel:       versionLabelFor(t.Method),
		VersionPlaceholder: versionPlaceholderFor(t.Method),
		DefaultVersion:     defaultVersionFor(t.Method),
		PluginID:           ExternalToolPluginID(t.ID),
	}
}

func versionLabelFor(method string) string {
	switch method {
	case "npm":
		return "npm 版本"
	case "nvm":
		return "Node 版本 (nvm)"
	default:
		return "apt 版本"
	}
}

func versionPlaceholderFor(method string) string {
	switch method {
	case "npm":
		return "如 1.2.3、latest、next、^18"
	case "nvm":
		return "如 lts/*、lts/iron、22、20.11.1、node"
	default:
		return "如指定 apt 源中可用版本（可留空=仓库最新）"
	}
}

func defaultVersionFor(method string) string {
	switch method {
	case "npm":
		return "latest"
	case "nvm":
		return "lts/*"
	default:
		return ""
	}
}

// PublicTools returns the public view of all tools (built-in catalog first,
// then tools contributed by enabled plugins).
func PublicTools() []ToolPublicInfo {
	all := AllTools()
	out := make([]ToolPublicInfo, 0, len(all))
	for _, t := range all {
		out = append(out, ToPublicTool(t))
	}
	return out
}

// Categories returns the ordered category list with tool counts (including
// tools contributed by enabled plugins).
func Categories() []ToolCategory {
	all := AllTools()
	out := make([]ToolCategory, 0, len(toolCategoryOrder))
	for _, id := range toolCategoryOrder {
		count := 0
		for _, t := range all {
			if t.Category == id {
				count++
			}
		}
		out = append(out, ToolCategory{ID: id, Label: toolCategoryLabels[id], Count: count})
	}
	return out
}

// AllToolIDs returns the catalog tool IDs in declaration order, followed by
// plugin-contributed tool IDs.
func AllToolIDs() []string {
	all := AllTools()
	out := make([]string, 0, len(all))
	for _, t := range all {
		out = append(out, t.ID)
	}
	return out
}
