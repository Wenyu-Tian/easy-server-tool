/**
 * NEBULA Console 前端跨组件事件约定（Worker C 分发，外壳/终端监听）。
 * 纯常量与工具函数，浏览器端安全；SSR 时调用会自动忽略。
 */

export type NebulaView = "dashboard" | "terminal" | "files" | "software" | "snippets" | "audit";

export const NEBULA_EVENTS = {
  /** detail: { view: NebulaView }（也兼容字符串） */
  navigate: "nebula:navigate",
  /** detail: { hostId: string } */
  openHost: "nebula:open-host",
  /** detail: {} — 打开“新建主机”对话框 */
  newHost: "nebula:new-host",
  /** detail: { command: string }（监听方也应兼容字符串 detail）— 发送到活动终端 */
  sendCommand: "nebula:send-command",
  /** 切换命令面板开关 */
  toggleCommandPalette: "nebula:toggle-command-palette",
  /** 显式打开命令面板 */
  openCommandPalette: "nebula:open-command-palette",
} as const;

export const NEBULA_VIEW_LABELS: Record<NebulaView, string> = {
  dashboard: "仪表盘",
  terminal: "终端",
  files: "文件管理",
  software: "软件中心",
  snippets: "快捷命令",
  audit: "会话记录",
};

function canDispatch(): boolean {
  return typeof window !== "undefined" && typeof window.dispatchEvent === "function";
}

export function emitNavigate(view: NebulaView): void {
  if (!canDispatch()) return;
  window.dispatchEvent(new CustomEvent(NEBULA_EVENTS.navigate, { detail: { view } }));
}

export function emitOpenHost(hostId: string): void {
  if (!canDispatch() || !hostId) return;
  window.dispatchEvent(new CustomEvent(NEBULA_EVENTS.openHost, { detail: { hostId } }));
}

export function emitNewHost(): void {
  if (!canDispatch()) return;
  window.dispatchEvent(new CustomEvent(NEBULA_EVENTS.newHost, { detail: {} }));
}

export function emitSendCommand(command: string): void {
  if (!canDispatch() || !command) return;
  window.dispatchEvent(new CustomEvent(NEBULA_EVENTS.sendCommand, { detail: { command } }));
}

export function emitToggleCommandPalette(): void {
  if (!canDispatch()) return;
  window.dispatchEvent(new CustomEvent(NEBULA_EVENTS.toggleCommandPalette));
}

export function emitOpenCommandPalette(): void {
  if (!canDispatch()) return;
  window.dispatchEvent(new CustomEvent(NEBULA_EVENTS.openCommandPalette));
}
