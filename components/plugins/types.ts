/** 插件系统前端共享类型（与 internal/plugins 的 JSON 视图一致）。 */

export type PluginStatus = "running" | "stopped" | "starting" | "error";

export interface PluginPanelSpec {
  id: string;
  title: string;
  description?: string;
  category?: string;
  icon?: string;
  type: "iframe" | "native";
  entry: string;
  order?: number;
}

export interface PluginToolBrief {
  id: string;
  name: string;
}

export interface PluginContribSummary {
  panels: PluginPanelSpec[];
  tools: PluginToolBrief[];
  snippets: number;
  themes: number;
  terminalMenu: number;
}

export interface PluginView {
  id: string;
  name: string;
  version: string;
  description: string;
  author?: string;
  homepage?: string;
  icon: string;
  color: string;
  category: string;
  builtin: boolean;
  removable: boolean;
  enabled: boolean;
  status: PluginStatus;
  port?: number;
  lastError?: string;
  permissions: string[];
  contributes: PluginContribSummary;
  installDir?: string;
  source?: string;
  installedAt?: string;
  updatedAt?: string;
  hasBackend: boolean;
  hasFrontend: boolean;
  backendMode: string;
}

export interface PluginLogLine {
  ts: string;
  stream: "stdout" | "stderr";
  line: string;
}

export interface PluginLogsResponse {
  lines: PluginLogLine[];
  running: boolean;
}

export interface SamplePlugin {
  id: string;
  name: string;
  version: string;
  description: string;
  icon: string;
  color: string;
  category: string;
  kind: "data" | "iframe" | "sidecar" | string;
  installed: boolean;
  enabled: boolean;
  hasZip: boolean;
}

export interface PanelContribution extends PluginPanelSpec {
  pluginId: string;
  pluginName: string;
  color?: string;
  builtin: boolean;
}

export interface ThemeContribution {
  id: string;
  label: string;
  light?: boolean;
  palette: Record<string, string>;
  pluginId: string;
}

export interface SnippetContribution {
  id: string;
  name: string;
  command: string;
  description: string;
  category: string;
  tags: string[];
  fromPlugin: string;
  pluginName: string;
  readOnly: boolean;
}

export interface PluginContributions {
  tools: { id: string; name: string; pluginId: string }[];
  themes: ThemeContribution[];
  snippets: SnippetContribution[];
  panels: PanelContribution[];
  terminalMenu: { id: string; label: string; command: string; description?: string; pluginId: string; pluginName: string }[];
}

export const PLUGIN_STATUS_LABEL: Record<PluginStatus, string> = {
  running: "运行中",
  stopped: "已停止",
  starting: "启动中",
  error: "错误",
};

export const PERMISSION_LABELS: Record<string, string> = {
  "hosts:read": "读取主机列表",
  "snippets:read": "读取快捷命令",
  "terminal:write": "向终端发送命令",
  "clipboard:write": "写入剪贴板",
  notifications: "宿主通知",
  "api:proxy": "后端代理",
  "storage:read": "读取网盘概览",
  "settings:read": "读取设置",
  network: "外部网络请求",
  "ssh:exec": "远程 SSH 执行",
  "host:read": "读取主机",
  "audit:write": "写入审计",
};

export const CATEGORY_LABELS: Record<string, string> = {
  utility: "实用工具",
  theme: "主题外观",
  ops: "运维",
  dev: "开发",
  ai: "AI",
  runtime: "运行时",
  "package-manager": "包管理",
};

/** 插件启用/禁用/安装/卸载后派发的窗口事件，供 ConsoleShell 刷新动态导航与终端外观主题。 */
export const PLUGINS_CHANGED_EVENT = "nebula:plugins-changed";

export function emitPluginsChanged(): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new CustomEvent(PLUGINS_CHANGED_EVENT));
  } catch {
    /* ignore */
  }
}
