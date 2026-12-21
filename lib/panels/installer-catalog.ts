/**
 * 软件中心工具清单（纯数据，前后端共用；不含任何 Node 依赖）。
 */
export type ToolCategory = "ai" | "runtime" | "package-manager" | "dev" | "ops" | "utility";
export type InstallMethod = "npm" | "nvm" | "apt";

export interface InstallerTool {
  id: string;
  name: string;
  /** 一句话卖点 */
  tagline: string;
  description: string;
  category: ToolCategory;
  /** lucide-react 图标名（前端映射） */
  icon: string;
  /** 强调色 */
  color: string;
  /** 安装后可执行文件名 */
  bin: string;
  versionCmd: string;
  method: InstallMethod;
  /** npm 包名 / apt 包名 */
  pkg: string;
  /** 安装后用于验证的命令（默认同 versionCmd） */
  featured?: boolean;
  needsNode?: boolean;
  needsSudo?: boolean;
  /** 预计耗时提示 */
  eta: string;
  /** 安装后说明 */
  note?: string;
  /** 额外验证：需要同时存在的命令 */
  extraBins?: { bin: string; versionCmd: string; label: string }[];
}

export const TOOL_CATEGORY_LABELS: Record<ToolCategory, string> = {
  ai: "AI 工具",
  runtime: "运行时",
  "package-manager": "包管理",
  dev: "开发工具",
  ops: "运维工具",
  utility: "系统工具",
};

export const TOOL_CATEGORY_ORDER: ToolCategory[] = ["ai", "runtime", "package-manager", "dev", "ops", "utility"];

export const INSTALLER_TOOLS: InstallerTool[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    tagline: "Anthropic 官方终端 AI 编程助手",
    description: "在终端中直接读写代码库、执行命令与调试的代理式编程工具。通过 npm 全局安装 @anthropic-ai/claude-code，支持交互式与无头模式。",
    category: "ai",
    icon: "Sparkles",
    color: "#fb923c",
    bin: "claude",
    versionCmd: "claude --version",
    method: "npm",
    pkg: "@anthropic-ai/claude-code",
    featured: true,
    needsNode: true,
    eta: "约 30–90 秒",
    note: "安装后首次运行 `claude` 需登录 Anthropic 账号或配置 API Key。",
  },
  {
    id: "codex",
    name: "Codex CLI",
    tagline: "OpenAI 终端编码代理",
    description: "OpenAI 开源的命令行编码助手，可在本地仓库中理解上下文、生成补丁并运行测试。通过 npm 全局安装 @openai/codex。",
    category: "ai",
    icon: "Terminal",
    color: "#34d399",
    bin: "codex",
    versionCmd: "codex --version",
    method: "npm",
    pkg: "@openai/codex",
    featured: true,
    needsNode: true,
    eta: "约 30–90 秒",
    note: "安装后运行 `codex` 并完成 OpenAI 账号登录。",
  },
  {
    id: "nodejs",
    name: "Node.js LTS",
    tagline: "JavaScript 运行时与 npm",
    description: "包含 Node.js LTS 与 npm。优先检测系统已有版本；未安装时通过 nvm（自动安装 nvm 脚本）安装最新 LTS 版本并设为默认。",
    category: "runtime",
    icon: "Hexagon",
    color: "#84cc16",
    bin: "node",
    versionCmd: "node -v",
    method: "nvm",
    pkg: "lts/*",
    featured: true,
    eta: "约 1–3 分钟",
    note: "通过 nvm 安装，无需 sudo；新终端会自动加载 nvm 配置。",
    extraBins: [{ bin: "npm", versionCmd: "npm -v", label: "npm" }],
  },
  {
    id: "pnpm",
    name: "pnpm",
    tagline: "高效、节省磁盘的包管理器",
    description: "基于内容寻址存储的快速包管理器，硬链接复用依赖，安装速度更快、占用空间更小。",
    category: "package-manager",
    icon: "Package",
    color: "#fbbf24",
    bin: "pnpm",
    versionCmd: "pnpm --version",
    method: "npm",
    pkg: "pnpm",
    needsNode: true,
    eta: "约 20–60 秒",
  },
  {
    id: "yarn",
    name: "Yarn",
    tagline: "经典 JavaScript 包管理器",
    description: "Facebook 推出的包管理工具，适合维护仍使用 Yarn Classic 的项目。",
    category: "package-manager",
    icon: "Boxes",
    color: "#60a5fa",
    bin: "yarn",
    versionCmd: "yarn --version",
    method: "npm",
    pkg: "yarn",
    needsNode: true,
    eta: "约 20–60 秒",
  },
  {
    id: "git",
    name: "Git",
    tagline: "分布式版本控制系统",
    description: "现代软件开发的基础工具，用于克隆仓库、管理提交与分支。",
    category: "dev",
    icon: "GitBranch",
    color: "#f97316",
    bin: "git",
    versionCmd: "git --version",
    method: "apt",
    pkg: "git",
    needsSudo: true,
    eta: "约 30–90 秒",
  },
  {
    id: "ripgrep",
    name: "ripgrep",
    tagline: "极速代码搜索工具 rg",
    description: "递归搜索当前目录的正则匹配，默认尊重 .gitignore，速度远超传统 grep。",
    category: "dev",
    icon: "SearchCode",
    color: "#a78bfa",
    bin: "rg",
    versionCmd: "rg --version",
    method: "apt",
    pkg: "ripgrep",
    needsSudo: true,
    eta: "约 20–60 秒",
  },
  {
    id: "jq",
    name: "jq",
    tagline: "命令行 JSON 处理器",
    description: "轻量灵活的 JSON 过滤与转换工具，运维脚本与 API 调试必备。",
    category: "utility",
    icon: "Braces",
    color: "#22d3ee",
    bin: "jq",
    versionCmd: "jq --version",
    method: "apt",
    pkg: "jq",
    needsSudo: true,
    eta: "约 15–45 秒",
  },
  {
    id: "curl",
    name: "curl",
    tagline: "命令行 HTTP 客户端",
    description: "通过 URL 传输数据的标准工具，支持 HTTP/HTTPS/FTP 等协议。",
    category: "utility",
    icon: "Globe",
    color: "#38bdf8",
    bin: "curl",
    versionCmd: "curl --version",
    method: "apt",
    pkg: "curl",
    needsSudo: true,
    eta: "约 15–45 秒",
  },
  {
    id: "wget",
    name: "wget",
    tagline: "稳定的文件下载器",
    description: "支持断点续传与递归下载的命令行下载工具，常用于脚本中拉取安装包。",
    category: "utility",
    icon: "Download",
    color: "#2dd4bf",
    bin: "wget",
    versionCmd: "wget --version",
    method: "apt",
    pkg: "wget",
    needsSudo: true,
    eta: "约 15–45 秒",
  },
  {
    id: "tmux",
    name: "tmux",
    tagline: "终端复用器",
    description: "在单个终端窗口中管理多个会话与窗格，断开 SSH 后任务仍可在后台持续运行。",
    category: "ops",
    icon: "PanelsTopLeft",
    color: "#4ade80",
    bin: "tmux",
    versionCmd: "tmux -V",
    method: "apt",
    pkg: "tmux",
    needsSudo: true,
    eta: "约 15–45 秒",
  },
  {
    id: "htop",
    name: "htop",
    tagline: "交互式进程与资源监视器",
    description: "比 top 更直观的进程查看器，彩色显示 CPU、内存与交换分区占用，支持鼠标操作。",
    category: "ops",
    icon: "Activity",
    color: "#f472b6",
    bin: "htop",
    versionCmd: "htop --version",
    method: "apt",
    pkg: "htop",
    needsSudo: true,
    eta: "约 15–45 秒",
  },
  {
    id: "docker",
    name: "Docker Engine",
    tagline: "容器运行时（可选）",
    description: "通过 apt 安装 docker.io 引擎与 CLI。安装完成后可使用 docker 命令管理容器与镜像。",
    category: "ops",
    icon: "Container",
    color: "#60a5fa",
    bin: "docker",
    versionCmd: "docker --version",
    method: "apt",
    pkg: "docker.io",
    needsSudo: true,
    eta: "约 1–3 分钟",
    note: "如需以非 root 用户运行容器，请将当前用户加入 docker 组并重新登录。",
  },
];

export const TOOL_MAP: Record<string, InstallerTool> = Object.fromEntries(INSTALLER_TOOLS.map((t) => [t.id, t]));

export function getTool(id: string): InstallerTool | null {
  return Object.prototype.hasOwnProperty.call(TOOL_MAP, id) ? TOOL_MAP[id] : null;
}

/** 前端/接口返回的公开工具视图（与服务端检测结果合并） */
export interface ToolPublicInfo {
  id: string;
  name: string;
  tagline: string;
  description: string;
  category: ToolCategory;
  categoryLabel: string;
  icon: string;
  color: string;
  bin: string;
  method: InstallMethod;
  pkg: string;
  featured: boolean;
  needsNode: boolean;
  needsSudo: boolean;
  eta: string;
  note?: string;
  /** 是否支持版本选择（npm / nvm / apt 工具均为 true） */
  versioned: boolean;
  versionKind: InstallMethod;
  versionLabel: string;
  versionPlaceholder: string;
  defaultVersion: string;
}

export function toPublicTool(t: InstallerTool): ToolPublicInfo {
  return {
    id: t.id,
    name: t.name,
    tagline: t.tagline,
    description: t.description,
    category: t.category,
    categoryLabel: TOOL_CATEGORY_LABELS[t.category],
    icon: t.icon,
    color: t.color,
    bin: t.bin,
    method: t.method,
    pkg: t.pkg,
    featured: Boolean(t.featured),
    needsNode: Boolean(t.needsNode),
    needsSudo: Boolean(t.needsSudo),
    eta: t.eta,
    note: t.note,
    versioned: true,
    versionKind: t.method,
    versionLabel: t.method === "npm" ? "npm 版本" : t.method === "nvm" ? "Node 版本 (nvm)" : "apt 版本",
    versionPlaceholder:
      t.method === "npm"
        ? "如 1.2.3、latest、next、^18"
        : t.method === "nvm"
          ? "如 lts/*、lts/iron、22、20.11.1、node"
          : "如指定 apt 源中可用版本（可留空=仓库最新）",
    defaultVersion: t.method === "npm" ? "latest" : t.method === "nvm" ? "lts/*" : "",
  };
}

/** GET /api/install/versions 响应 */
export interface VersionOption {
  version: string;
  tag?: string;
  codename?: string;
  repo?: string;
  isLatest?: boolean;
  isLTS?: boolean;
  isLatestLts?: boolean;
}

export interface LTSLine {
  name: string;
  major: number;
  label: string;
}

export interface VersionsResponse {
  toolId: string;
  hostId: string;
  source: string;
  latest?: string;
  tags?: Record<string, string>;
  versions: VersionOption[];
  quickOptions?: string[];
  ltsNames?: LTSLine[];
  candidate?: string;
  total: number;
  cached?: boolean;
  fetchedAt: string;
  error?: string;
  note?: string;
}

export interface ToolCheck {
  id: string;
  installed: boolean;
  version?: string;
  path?: string;
  detail?: string;
}

/** NDJSON 流事件 */
export type InstallStreamEvent =
  | { type: "status"; phase: "connect" | "check" | "prep" | "install" | "verify" | "done" | "error" | "cancel"; message: string; ts: number }
  | { type: "log"; stream: "stdout" | "stderr" | "system"; line: string; ts: number }
  | { type: "meta"; toolId: string; toolName: string; target: string; versionRequested?: string; version?: string; ts: number }
  | {
      type: "done";
      ok: boolean;
      toolId: string;
      installed: boolean;
      version?: string;
      versionRequested?: string;
      durationMs: number;
      error?: string;
      cancelled?: boolean;
      ts: number;
    };
