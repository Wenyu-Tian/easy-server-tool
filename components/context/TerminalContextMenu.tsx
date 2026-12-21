"use client";

/**
 * 终端 / 标签右键菜单：动作上下文、菜单构建与打开逻辑。
 *  - TerminalPane 的 xterm 容器与头部栏右键 → openTerminalContextMenu
 *  - TerminalWorkspace 的标签右键 → openTabContextMenu
 *  - 外部操作（新标签、关闭其他、跳转软件中心等）通过 TerminalMenuActions 注入（ConsoleShell 实现）
 */

import * as React from "react";
import {
  ArrowDownToLine,
  ClipboardCopy,
  ClipboardPaste,
  Copy,
  Eraser,
  Files,
  Info,
  Palette,
  Plug,
  Plus,
  PlugZap,
  RefreshCw,
  Search,
  SquareTerminal,
  Terminal,
  X,
  Zap,
  Loader2,
} from "lucide-react";
import { toast } from "sonner";
import {
  closeContextMenu,
  openContextMenu,
  type ContextMenuHandle,
  type ContextMenuItem,
} from "@/components/common/ContextMenu";
import {
  TMUX_COMMANDS,
  fetchTmuxStatus,
  getCachedTmuxStatus,
  peekCachedTmuxStatus,
  setCachedTmuxStatus,
  type TmuxSessionInfo,
  type TmuxStatus,
} from "@/lib/tmux";
import { TERMINAL_THEME_PRESETS, type TerminalThemeId } from "@/components/terminal/TerminalAppearance";
import { api, errorMessage } from "@/lib/api";
import { copyToClipboard } from "@/lib/utils";
import type { HostPublic, Snippet } from "@/lib/types";
import type { ConnectionState } from "@/components/terminal/sessionClient";
import { buildSshCommand } from "./helpers";
import { buildTmuxMenuItems, openTmuxKillDialog, openTmuxNewDialog, openTmuxRenameDialog, type TmuxMenuContext } from "./TmuxQuickActions";

/* ================================ 动作上下文 ================================ */

export interface TerminalMenuActions {
  hosts: HostPublic[];
  onNewTab: (host: HostPublic) => void;
  onActivateTab: (tabId: string) => void;
  onDuplicateTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onCloseOtherTabs: (tabId: string) => void;
  onCloseDisconnectedTabs: () => void;
  onOpenFiles: (host: HostPublic) => void;
  /** 在已连接终端发送命令；无已连接终端时打开该主机终端并在就绪后发送（不新建多余标签） */
  onRunForHost: (host: HostPublic, command: string, opts?: { quietToast?: boolean }) => void;
  /** 跳转软件中心并选中主机 */
  onGoInstall: (host: HostPublic) => void;
}

export const TerminalMenuContext = React.createContext<TerminalMenuActions | null>(null);

export function TerminalMenuProvider({
  value,
  children,
}: {
  value: TerminalMenuActions | null;
  children: React.ReactNode;
}) {
  return <TerminalMenuContext.Provider value={value}>{children}</TerminalMenuContext.Provider>;
}

export function useTerminalMenuActions(): TerminalMenuActions | null {
  return React.useContext(TerminalMenuContext);
}

/* ================================ 共享小工具 ================================ */

export type TerminalBufferMode = "all" | "visible";

/** 提取 xterm 缓冲区的纯文本（过滤空行）。mode=all 读取整个缓冲区；visible 仅当前视口。 */
export function extractTerminalBufferText(term: import("@xterm/xterm").Terminal | null, mode: TerminalBufferMode = "all"): string {
  if (!term) return "";
  try {
    const buf = term.buffer.active;
    const start = mode === "visible" ? Math.max(0, buf.viewportY) : 0;
    const end = mode === "visible" ? Math.min(buf.length, buf.viewportY + term.rows) : buf.length;
    const lines: string[] = [];
    for (let i = start; i < end; i++) {
      const line = buf.getLine(i);
      if (!line) continue;
      const text = line.translateToString(true).replace(/\s+$/, "");
      if (text.trim().length > 0) lines.push(text);
    }
    return lines.join("\n");
  } catch {
    return "";
  }
}

export function countTerminalBufferLines(term: import("@xterm/xterm").Terminal | null): number {
  const text = extractTerminalBufferText(term, "all");
  return text ? text.split("\n").length : 0;
}

function suggestTmuxSessionName(status: TmuxStatus | null): string {
  const names = new Set((status?.sessions || []).map((s) => s.name));
  if (!names.has("main")) return "main";
  for (let i = 1; i < 1000; i++) {
    const candidate = `s${i}`;
    if (!names.has(candidate)) return candidate;
  }
  return `s${Date.now() % 100000}`;
}

function themeSubmenu(currentTheme: string, onSelectTheme: (id: TerminalThemeId) => void, onOpenAppearance: () => void): ContextMenuItem[] {
  const items: ContextMenuItem[] = TERMINAL_THEME_PRESETS.map((preset) => ({
    label: preset.name,
    checked: currentTheme === preset.id,
    hint: preset.light ? "浅色" : undefined,
    testId: `ctx-term-theme-${preset.id}`,
    onSelect: () => onSelectTheme(preset.id),
  }));
  items.push({ type: "separator" });
  items.push({ label: "更多外观设置…", icon: Palette, testId: "ctx-term-theme-more", onSelect: onOpenAppearance });
  return items;
}

interface TmuxAsyncState {
  loading: boolean;
  status: TmuxStatus | null;
  error: string | null;
}

/* ================================ 终端右键菜单 ================================ */

export interface TerminalContextMenuOptions {
  x: number;
  y: number;
  target?: HTMLElement | null;
  host: { id: string; name: string };
  tabId: string;
  state: ConnectionState;
  /** 右键瞬间的选区文本 */
  selection: string;
  appearanceTheme: string;
  /** 缓冲区非空行数（用于「复制全部输出」提示与禁用） */
  bufferLines: number;
  actions: TerminalMenuActions | null;
  onCopySelection: (selection: string) => void;
  onCopyBuffer: () => void;
  onPaste: () => void;
  onSearch: () => void;
  onClear: () => void;
  onReconnect: () => void;
  onDisconnect: () => void;
  onScrollToBottom: () => void;
  onOpenAppearance: () => void;
  onSelectTheme: (theme: TerminalThemeId) => void;
  onSendCommand: (command: string, appendEnter: boolean) => void;
  onSendSnippet: (snippet: Snippet) => void;
  onDuplicate?: () => void;
  onClose: () => void;
}

export function openTerminalContextMenu(opts: TerminalContextMenuOptions): void {
  const { x, y, host, tabId, state, selection, actions } = opts;
  const connected = state === "connected";
  const canDisconnect = state === "connected" || state === "connecting";
  const canReconnect = state === "disconnected" || state === "error";

  let tmux: TmuxAsyncState = { loading: true, status: peekCachedTmuxStatus(host.id), error: null };
  let snippets: Snippet[] | null = null;
  // 插件贡献的终端菜单命令（GET /api/plugins/contributions → terminalMenu）
  let pluginMenu: { id: string; label: string; command: string; description?: string; pluginId: string; pluginName: string }[] = [];
  let handle: ContextMenuHandle | null = null;
  let disposed = false;

  const publicHost = (): HostPublic | null => {
    if (!actions) return null;
    return actions.hosts.find((h) => h.id === host.id) || null;
  };

  const buildTmuxCtx = (): TmuxMenuContext => ({
    host: { id: host.id, name: host.name },
    status: tmux.status,
    loading: tmux.loading,
    error: tmux.error,
    terminalConnected: connected,
    sendCommand: (command, label, o) => {
      if (!connected) {
        toast.warning("终端尚未连接", { description: "请等待终端连接成功后再执行 tmux 操作" });
        return false;
      }
      opts.onSendCommand(command, o?.appendEnter !== false);
      if (label) toast.success(`已发送：${label}`, { description: command });
      return true;
    },
    attachSession: (name) => {
      if (!connected) {
        toast.warning("终端尚未连接", { description: "请等待连接成功后再附加 tmux 会话" });
        return;
      }
      const cmd = TMUX_COMMANDS.attach(name);
      opts.onSendCommand(cmd, true);
      toast.success(`正在附加 tmux 会话「${name}」`, { description: cmd });
    },
    refresh: () => {
      tmux = { loading: true, status: tmux.status, error: null };
      handle?.update(build());
      void loadTmux();
    },
    goInstall: () => {
      const ph = publicHost();
      if (actions && ph) actions.onGoInstall(ph);
      else window.dispatchEvent(new CustomEvent("nebula:navigate", { detail: { view: "software" } }));
    },
    openNewSession: () => {
      openTmuxNewDialog({
        host: { id: host.id, name: host.name },
        terminalAvailable: connected,
        defaultName: suggestTmuxSessionName(tmux.status),
        sendToTerminal: (cmd) => {
          if (!connected) return false;
          opts.onSendCommand(cmd, true);
          return true;
        },
        onDone: () => {
          void refreshTmuxAfterMutation();
        },
      });
    },
    renameSession: (name) => {
      openTmuxRenameDialog({
        host: { id: host.id, name: host.name },
        sessionName: name,
        sendToTerminal: (cmd) => {
          if (!connected) return false;
          opts.onSendCommand(cmd, true);
          return true;
        },
        onDone: () => {
          void refreshTmuxAfterMutation();
        },
      });
    },
    killSession: (name) => {
      const session = tmux.status?.sessions.find((s) => s.name === name);
      openTmuxKillDialog({
        host: { id: host.id, name: host.name },
        session: { name, windows: session?.windows, attached: session?.attached },
        onDone: () => {
          void refreshTmuxAfterMutation();
        },
      });
    },
  });

  const build = (): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [];
    const sel = selection;
    const selChars = sel.length;

    /* 剪贴板 */
    items.push({ type: "label", label: "剪贴板", testId: "ctx-term-group-clipboard" });
    items.push({
      label: "复制选中",
      icon: Copy,
      kbd: "Ctrl+Shift+C",
      hint: selChars > 0 ? `已选 ${selChars} 字符` : "无选区",
      disabled: selChars === 0,
      testId: "ctx-term-copy",
      onSelect: () => opts.onCopySelection(sel),
    });
    items.push({
      label: "粘贴",
      icon: ClipboardPaste,
      hint: connected ? undefined : "会话未连接",
      disabled: !connected,
      testId: "ctx-term-paste",
      onSelect: () => opts.onPaste(),
    });
    items.push({
      label: "复制全部输出",
      icon: ClipboardCopy,
      hint: opts.bufferLines > 0 ? `${opts.bufferLines} 行` : "暂无可复制文本",
      disabled: opts.bufferLines === 0,
      testId: "ctx-term-copy-buffer",
      onSelect: () => opts.onCopyBuffer(),
    });

    /* 终端 */
    items.push({ type: "separator" });
    items.push({ type: "label", label: "终端", testId: "ctx-term-group-terminal" });
    items.push({
      label: "搜索",
      icon: Search,
      kbd: "Ctrl+Shift+F",
      testId: "ctx-term-search",
      onSelect: () => opts.onSearch(),
    });
    items.push({
      label: "清屏",
      icon: Eraser,
      kbd: "Ctrl+Shift+K",
      testId: "ctx-term-clear",
      onSelect: () => opts.onClear(),
    });
    items.push({
      label: canReconnect ? "重新连接" : "重新连接",
      icon: RefreshCw,
      hint: canReconnect ? undefined : connected || state === "connecting" ? "当前已连接" : "仅断开时可用",
      disabled: !canReconnect,
      testId: "ctx-term-reconnect",
      onSelect: () => opts.onReconnect(),
    });
    items.push({
      label: "断开连接",
      icon: Plug,
      hint: canDisconnect ? undefined : "会话未连接",
      disabled: !canDisconnect,
      testId: "ctx-term-disconnect",
      onSelect: () => opts.onDisconnect(),
    });
    items.push({
      label: "滚动到底部",
      icon: ArrowDownToLine,
      testId: "ctx-term-scroll-bottom",
      onSelect: () => opts.onScrollToBottom(),
    });

    /* 外观 */
    items.push({ type: "separator" });
    items.push({ type: "label", label: "外观", testId: "ctx-term-group-appearance" });
    items.push({
      label: "终端外观设置…",
      icon: Palette,
      testId: "ctx-term-appearance",
      onSelect: () => opts.onOpenAppearance(),
    });
    items.push({
      label: "切换主题",
      icon: Palette,
      hint: TERMINAL_THEME_PRESETS.find((p) => p.id === opts.appearanceTheme)?.name || undefined,
      testId: "ctx-term-theme-menu",
      submenuTestId: "ctx-term-theme-submenu",
      submenu: themeSubmenu(opts.appearanceTheme, opts.onSelectTheme, opts.onOpenAppearance),
    });

    /* 快捷命令（加载失败或无数据时隐藏） */
    if (snippets && snippets.length > 0) {
      items.push({ type: "separator" });
      items.push({ type: "label", label: "快捷命令", testId: "ctx-snippets-section" });
      for (const s of snippets) {
        items.push({
          label: s.name,
          icon: Zap,
          hint: s.command.replace(/\s+/g, " ").slice(0, 22) + (s.command.length > 22 ? "…" : ""),
          disabled: !connected,
          testId: `ctx-snippet-${s.id}`,
          onSelect: () => opts.onSendSnippet(s),
        });
      }
    }

    /* 插件命令（由已启用插件的 contributes.terminalMenu 提供） */
    if (pluginMenu.length > 0) {
      items.push({ type: "separator" });
      items.push({ type: "label", label: "插件命令", testId: "ctx-plugin-menu-section" });
      for (const pm of pluginMenu) {
        items.push({
          label: pm.label,
          icon: Plug,
          hint: pm.description ? pm.description.slice(0, 28) : `插件 ${pm.pluginName}`,
          disabled: !connected,
          testId: `ctx-plugin-menu-${pm.pluginId}-${pm.id}`,
          onSelect: () => opts.onSendCommand(pm.command, true),
        });
      }
    }

    /* 标签 */
    items.push({ type: "separator" });
    items.push({ type: "label", label: "标签", testId: "ctx-term-group-tabs" });
    if (actions && actions.hosts.length > 0) {
      items.push({
        label: "新标签页",
        icon: Plus,
        testId: "ctx-term-new-tab",
        submenuTestId: "ctx-term-new-tab-submenu",
        submenu: [
          { type: "label", label: "选择主机" },
          ...actions.hosts.map(
            (h): ContextMenuItem => ({
              label: h.name,
              icon: SquareTerminal,
              hint: h.host,
              testId: `ctx-term-newtab-${h.id}`,
              onSelect: () => actions.onNewTab(h),
            }),
          ),
        ],
      });
    } else {
      items.push({ label: "新标签页", icon: Plus, hint: "暂无已保存的主机", disabled: true, testId: "ctx-term-new-tab" });
    }
    items.push({
      label: "复制当前标签",
      icon: PlugZap,
      disabled: !opts.onDuplicate,
      testId: "ctx-term-duplicate",
      onSelect: () => opts.onDuplicate?.(),
    });
    items.push({
      label: "关闭标签",
      icon: X,
      testId: "ctx-term-close",
      onSelect: () => opts.onClose(),
    });
    items.push({
      label: "关闭其他标签",
      icon: X,
      hint: actions ? undefined : "不可用",
      disabled: !actions,
      testId: "ctx-term-close-others",
      onSelect: () => actions?.onCloseOtherTabs(tabId),
    });
    items.push({
      label: "关闭已断开标签",
      icon: X,
      hint: actions ? undefined : "不可用",
      disabled: !actions,
      testId: "ctx-term-close-disconnected",
      onSelect: () => actions?.onCloseDisconnectedTabs(),
    });

    /* tmux（动态检测） */
    items.push({ type: "separator" });
    items.push(...buildTmuxMenuItems(buildTmuxCtx(), { compact: true }));

    return items;
  };

  const loadTmux = async () => {
    try {
      const st = await fetchTmuxStatus(host.id, { refresh: true });
      if (disposed) return;
      tmux = { loading: false, status: st, error: null };
      setCachedTmuxStatus(host.id, st);
    } catch (err) {
      if (disposed) return;
      tmux = { loading: false, status: null, error: errorMessage(err) };
    }
    handle?.update(build());
  };

  const refreshTmuxAfterMutation = async () => {
    try {
      const st = await fetchTmuxStatus(host.id, { refresh: true });
      setCachedTmuxStatus(host.id, st);
      tmux = { loading: false, status: st, error: null };
    } catch {
      /* 静默：下次打开菜单会重新检测 */
    }
    if (!disposed) handle?.update(build());
  };

  handle = openContextMenu({
    x,
    y,
    target: opts.target,
    testId: "term-ctx-menu",
    ariaLabel: `终端操作 · ${host.name}`,
    items: build(),
    onClose: () => {
      disposed = true;
    },
  });

  // 异步加载：tmux 状态 + 快捷命令 + 插件命令（返回后分别更新菜单）
  void loadTmux();
  void api<{
    terminalMenu?: { id: string; label: string; command: string; description?: string; pluginId: string; pluginName: string }[];
  }>("/api/plugins/contributions", { cache: "no-store" })
    .then((res) => {
      if (disposed) return;
      const list = Array.isArray(res?.terminalMenu) ? res.terminalMenu : [];
      if (list.length === 0) return;
      pluginMenu = list.slice(0, 8);
      handle?.update(build());
    })
    .catch(() => {
      /* 插件接口不可用：隐藏插件命令分组 */
    });
  void api<{ snippets: Snippet[] }>("/api/snippets", { cache: "no-store" })
    .then((res) => {
      if (disposed) return;
      const list = Array.isArray(res?.snippets) ? res.snippets : [];
      if (list.length === 0) return;
      snippets = list.slice(0, 5);
      handle?.update(build());
    })
    .catch(() => {
      /* 加载失败：隐藏快捷命令分组 */
    });

  // 终端上下文菜单加载期间若用户滚动/切换，onClose 会设置 disposed；正常关闭时释放
  void tabId;
}

/* ================================ 标签右键菜单 ================================ */

export interface TabMenuClient {
  state: ConnectionState;
  sendCommand: (command: string, appendEnter?: boolean) => void;
  disconnect: () => void;
  reconnect: () => void;
}

export interface TabMenuTab {
  tabId: string;
  hostId: string;
  host: HostPublic;
  client: TabMenuClient;
  state: ConnectionState;
  sessionId: string | null;
}

export interface TabContextMenuParams<T extends TabMenuTab> {
  actions: TerminalMenuActions | null;
  isActive: boolean;
  onActivateTab: (tabId: string) => void;
  onDuplicateTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onOpenFilesForTab: (tab: T) => void;
  /** 由 TerminalWorkspace 提供的终端状态（client.state 为最新值） */
  onActivateForTmux?: (tabId: string) => void;
}

const TAB_STATE_LABEL: Record<ConnectionState, string> = {
  idle: "待机",
  connecting: "连接中",
  connected: "已连接",
  disconnected: "已断开",
  error: "连接失败",
};

export function openTabContextMenu<T extends TabMenuTab>(
  tab: T,
  event: { clientX: number; clientY: number; currentTarget?: EventTarget | null; preventDefault?: () => void; stopPropagation?: () => void },
  params: TabContextMenuParams<T>,
): void {
  event.preventDefault?.();
  event.stopPropagation?.();
  const { actions } = params;
  const host = tab.host;
  const state: ConnectionState = tab.client.state || tab.state;
  const connected = state === "connected";
  const canDisconnect = state === "connected" || state === "connecting";
  const canReconnect = state === "disconnected" || state === "error";

  let tmux: TmuxAsyncState = { loading: true, status: peekCachedTmuxStatus(host.id), error: null };
  let handle: ContextMenuHandle | null = null;
  let disposed = false;

  const sendToTab = (cmd: string): boolean => {
    if (tab.client.state !== "connected") return false;
    tab.client.sendCommand(cmd, true);
    return true;
  };

  const buildTmuxCtx = (): TmuxMenuContext => ({
    host: { id: host.id, name: host.name },
    status: tmux.status,
    loading: tmux.loading,
    error: tmux.error,
    terminalConnected: connected,
    sendCommand: (command, label, o) => {
      if (!connected) {
        toast.warning("该标签的终端尚未连接", { description: "请等待连接成功后再执行 tmux 操作" });
        return false;
      }
      tab.client.sendCommand(command, o?.appendEnter !== false);
      if (label) toast.success(`已发送：${label}`, { description: command });
      return true;
    },
    attachSession: (name) => {
      if (!connected) {
        toast.warning("该标签的终端尚未连接", { description: "请等待连接成功后再附加 tmux 会话" });
        return;
      }
      const cmd = TMUX_COMMANDS.attach(name);
      params.onActivateForTmux?.(tab.tabId);
      tab.client.sendCommand(cmd, true);
      toast.success(`正在附加 tmux 会话「${name}」`, { description: cmd });
    },
    refresh: () => {
      tmux = { loading: true, status: tmux.status, error: null };
      handle?.update(build());
      void loadTmux();
    },
    goInstall: () => {
      if (actions) actions.onGoInstall(host);
      else window.dispatchEvent(new CustomEvent("nebula:navigate", { detail: { view: "software" } }));
    },
    openNewSession: () => {
      openTmuxNewDialog({
        host: { id: host.id, name: host.name },
        terminalAvailable: connected,
        defaultName: suggestTmuxSessionName(tmux.status),
        sendToTerminal: (cmd) => {
          if (tab.client.state !== "connected") return false;
          tab.client.sendCommand(cmd, true);
          return true;
        },
        onDone: () => {
          void refreshTmuxAfterMutation();
        },
      });
    },
    renameSession: (name) => {
      openTmuxRenameDialog({
        host: { id: host.id, name: host.name },
        sessionName: name,
        sendToTerminal: (cmd) => sendToTab(cmd),
        onDone: () => {
          void refreshTmuxAfterMutation();
        },
      });
    },
    killSession: (name) => {
      const session = tmux.status?.sessions.find((s) => s.name === name);
      openTmuxKillDialog({
        host: { id: host.id, name: host.name },
        session: { name, windows: session?.windows, attached: session?.attached },
        onDone: () => {
          void refreshTmuxAfterMutation();
        },
      });
    },
  });

  const build = (): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [];
    items.push({ type: "label", label: `${host.name} · ${TAB_STATE_LABEL[state] || state}`, testId: "ctx-tab-header" });
    items.push({
      label: "激活标签",
      icon: SquareTerminal,
      hint: params.isActive ? "当前标签" : undefined,
      disabled: params.isActive,
      testId: "ctx-tab-activate",
      onSelect: () => params.onActivateTab(tab.tabId),
    });
    items.push({
      label: "复制会话（新标签）",
      icon: PlugZap,
      testId: "ctx-tab-duplicate",
      onSelect: () => params.onDuplicateTab(tab.tabId),
    });
    items.push({
      label: "断开连接",
      icon: Plug,
      disabled: !canDisconnect,
      testId: "ctx-tab-disconnect",
      onSelect: () => {
        tab.client.disconnect();
        toast.info("已断开终端连接");
      },
    });
    items.push({
      label: "重新连接",
      icon: RefreshCw,
      disabled: !canReconnect,
      hint: canReconnect ? undefined : connected || state === "connecting" ? "当前已连接" : undefined,
      testId: "ctx-tab-reconnect",
      onSelect: () => {
        params.onActivateTab(tab.tabId);
        tab.client.reconnect();
        toast.info("正在重新连接…");
      },
    });
    items.push({
      label: "复制 SSH 命令",
      icon: Copy,
      testId: "ctx-tab-copy-ssh",
      onSelect: async () => {
        const cmd = buildSshCommand(host);
        const ok = await copyToClipboard(cmd);
        if (ok) toast.success("已复制 SSH 命令", { description: cmd });
        else toast.error("复制失败");
      },
    });
    items.push({
      label: "打开文件管理",
      icon: Files,
      testId: "ctx-tab-files",
      onSelect: () => params.onOpenFilesForTab(tab),
    });

    items.push({ type: "separator" });
    items.push(...buildTmuxMenuItems(buildTmuxCtx(), { compact: true }));

    items.push({ type: "separator" });
    items.push({
      label: "关闭标签",
      icon: X,
      danger: true,
      testId: "ctx-tab-close",
      onSelect: () => params.onCloseTab(tab.tabId),
    });
    items.push({
      label: "关闭其他标签",
      icon: X,
      disabled: !actions,
      testId: "ctx-tab-close-others",
      onSelect: () => actions?.onCloseOtherTabs(tab.tabId),
    });
    items.push({
      label: "关闭已断开标签",
      icon: X,
      disabled: !actions,
      testId: "ctx-tab-close-disconnected",
      onSelect: () => actions?.onCloseDisconnectedTabs(),
    });
    return items;
  };

  const loadTmux = async () => {
    try {
      const st = await fetchTmuxStatus(host.id, { refresh: true });
      if (disposed) return;
      tmux = { loading: false, status: st, error: null };
      setCachedTmuxStatus(host.id, st);
    } catch (err) {
      if (disposed) return;
      tmux = { loading: false, status: null, error: errorMessage(err) };
    }
    handle?.update(build());
  };

  const refreshTmuxAfterMutation = async () => {
    try {
      const st = await fetchTmuxStatus(host.id, { refresh: true });
      setCachedTmuxStatus(host.id, st);
      tmux = { loading: false, status: st, error: null };
    } catch {
      /* ignore */
    }
    if (!disposed) handle?.update(build());
  };

  handle = openContextMenu({
    x: event.clientX,
    y: event.clientY,
    target: (event.currentTarget as HTMLElement | null) ?? null,
    testId: "tab-ctx-menu",
    ariaLabel: `标签操作 · ${host.name}`,
    items: build(),
    onClose: () => {
      disposed = true;
    },
  });
  void loadTmux();
}

/* ================================ 工具栏 tmux 菜单 ================================ */

export interface TmuxToolbarMenuOptions {
  x: number;
  y: number;
  target?: HTMLElement | null;
  host: { id: string; name: string };
  state: ConnectionState;
  actions: TerminalMenuActions | null;
  onSendCommand: (command: string, appendEnter: boolean) => void;
}

/** 工具栏「tmux」按钮打开的专用菜单（testid=tmux-menu），列出会话、新建、attach、分屏、窗口、detach 等 */
export function openTmuxToolbarMenu(opts: TmuxToolbarMenuOptions): void {
  const { host, state, actions } = opts;
  const connected = state === "connected";
  let tmux: TmuxAsyncState = { loading: true, status: peekCachedTmuxStatus(host.id), error: null };
  let handle: ContextMenuHandle | null = null;
  let disposed = false;

  const buildTmuxCtx = (): TmuxMenuContext => ({
    host: { id: host.id, name: host.name },
    status: tmux.status,
    loading: tmux.loading,
    error: tmux.error,
    terminalConnected: connected,
    sendCommand: (command, label, o) => {
      if (!connected) {
        toast.warning("终端尚未连接", { description: "请等待终端连接成功后再执行 tmux 操作" });
        return false;
      }
      opts.onSendCommand(command, o?.appendEnter !== false);
      if (label) toast.success(`已发送：${label}`, { description: command });
      return true;
    },
    attachSession: (name) => {
      if (!connected) {
        toast.warning("终端尚未连接", { description: "请等待连接成功后再附加 tmux 会话" });
        return;
      }
      const cmd = TMUX_COMMANDS.attach(name);
      opts.onSendCommand(cmd, true);
      toast.success(`正在附加 tmux 会话「${name}」`, { description: cmd });
    },
    refresh: () => {
      tmux = { loading: true, status: tmux.status, error: null };
      handle?.update(build());
      void loadTmux();
    },
    goInstall: () => {
      const ph = actions?.hosts.find((h) => h.id === host.id);
      if (actions && ph) actions.onGoInstall(ph);
      else window.dispatchEvent(new CustomEvent("nebula:navigate", { detail: { view: "software" } }));
    },
    openNewSession: () => {
      openTmuxNewDialog({
        host: { id: host.id, name: host.name },
        terminalAvailable: connected,
        defaultName: suggestTmuxSessionName(tmux.status),
        sendToTerminal: (cmd) => {
          if (!connected) return false;
          opts.onSendCommand(cmd, true);
          return true;
        },
        onDone: () => {
          void refreshTmuxAfterMutation();
        },
      });
    },
    renameSession: (name) => {
      openTmuxRenameDialog({
        host: { id: host.id, name: host.name },
        sessionName: name,
        sendToTerminal: (cmd) => {
          if (!connected) return false;
          opts.onSendCommand(cmd, true);
          return true;
        },
        onDone: () => {
          void refreshTmuxAfterMutation();
        },
      });
    },
    killSession: (name) => {
      const session = tmux.status?.sessions.find((s) => s.name === name);
      openTmuxKillDialog({
        host: { id: host.id, name: host.name },
        session: { name, windows: session?.windows, attached: session?.attached },
        onDone: () => {
          void refreshTmuxAfterMutation();
        },
      });
    },
  });

  const build = (): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [];
    items.push({ type: "label", label: `tmux 快捷操作 · ${host.name}`, testId: "tmux-menu-title" });
    if (tmux.loading && tmux.status && tmux.status.installed) {
      items.push({ label: "正在刷新 tmux 状态…", icon: Loader2, loading: true, disabled: true, testId: "ctx-tmux-refreshing" });
    }
    items.push(...buildTmuxMenuItems(buildTmuxCtx(), { compact: false }));
    return items;
  };

  const loadTmux = async () => {
    try {
      const st = await fetchTmuxStatus(host.id, { refresh: true });
      if (disposed) return;
      tmux = { loading: false, status: st, error: null };
      setCachedTmuxStatus(host.id, st);
    } catch (err) {
      if (disposed) return;
      tmux = { loading: false, status: null, error: errorMessage(err) };
    }
    handle?.update(build());
  };

  const refreshTmuxAfterMutation = async () => {
    try {
      const st = await fetchTmuxStatus(host.id, { refresh: true });
      setCachedTmuxStatus(host.id, st);
      tmux = { loading: false, status: st, error: null };
    } catch {
      /* ignore */
    }
    if (!disposed) handle?.update(build());
  };

  handle = openContextMenu({
    x: opts.x,
    y: opts.y,
    target: opts.target,
    testId: "tmux-menu",
    ariaLabel: `tmux 快捷操作 · ${host.name}`,
    items: build(),
    onClose: () => {
      disposed = true;
    },
  });
  void loadTmux();
}

/** 关闭菜单的便捷导出（供 TerminalPane 等在特定流程中调用） */
export { closeContextMenu };

/** 供其他模块复用的缓存读取（避免重复导入） */
export { getCachedTmuxStatus };

/** 标签 tmux 会话列表项（保留类型导出，供文档/测试引用） */
export type { TmuxSessionInfo };
