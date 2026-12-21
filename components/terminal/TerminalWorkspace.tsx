"use client";

import * as React from "react";
import {
  ChevronDown,
  Command,
  FileCode2,
  FolderOpen,
  LayoutGrid,
  Loader2,
  Maximize2,
  MonitorPlay,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  PanelTopClose,
  PanelTopOpen,
  Plus,
  RadioTower,
  Server,
  Sparkles,
  X,
  Zap,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { HostPublic } from "@/lib/types";
import { SessionClient, type ConnectionState, type SessionMeta } from "./sessionClient";
import { TerminalPane } from "./TerminalPane";
import { setBroadcastDispatcher } from "./terminalBroadcast";
import { openTerminalSettings } from "./TerminalAppearance";
import {
  TerminalMenuProvider,
  openTabContextMenu,
  type TerminalMenuActions,
} from "@/components/context/TerminalContextMenu";
import {
  SHORTCUT_FOCUS_MODE,
  SHORTCUT_TOGGLE_SIDEBAR,
  toggleSidebarCollapsed,
  toggleTabBarCollapsed,
  useTerminalLayout,
} from "./TerminalChrome";

export interface TerminalTab {
  tabId: string;
  hostId: string;
  host: HostPublic;
  client: SessionClient;
  sessionId: string | null;
  state: ConnectionState;
}

export interface TerminalWorkspaceProps {
  tabs: TerminalTab[];
  activeTabId: string | null;
  hosts: HostPublic[];
  /** 专注模式是否开启（由 TerminalChrome store 驱动） */
  focusMode: boolean;
  /** 左侧主机侧栏是否已折叠为窄条 */
  sidebarCollapsed: boolean;
  /** 工作区是否可见（切换到其它视图时为 false，但终端实例与连接保持常驻） */
  visible?: boolean;
  onToggleFocusMode: () => void;
  onActivateTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onNewTab: (host: HostPublic) => void;
  onDuplicateTab: (tabId: string) => void;
  onAddHost: () => void;
  onOpenFilesForTab: (tab: TerminalTab) => void;
  /** 终端/标签右键菜单需要的外部动作（ConsoleShell 注入）；缺省时仅提供基础菜单项 */
  menuActions?: TerminalMenuActions | null;
  /** 广播输入开关（由 ConsoleShell 持有） */
  broadcast?: boolean;
  onBroadcastChange?: (next: boolean) => void;
}

function tabDotClass(state: ConnectionState): string {
  switch (state) {
    case "connected":
      return "status-online";
    case "connecting":
      return "status-connecting";
    case "error":
    case "disconnected":
      return "status-offline";
    default:
      return "status-unknown";
  }
}

export function TerminalWorkspace({
  tabs,
  activeTabId,
  hosts,
  focusMode,
  sidebarCollapsed,
  visible = true,
  onToggleFocusMode,
  onActivateTab,
  onCloseTab,
  onNewTab,
  onDuplicateTab,
  onAddHost,
  onOpenFilesForTab,
  menuActions = null,
  broadcast = false,
  onBroadcastChange,
}: TerminalWorkspaceProps) {
  const activeTab = tabs.find((t) => t.tabId === activeTabId) || tabs[0] || null;
  const { layout } = useTerminalLayout();
  const tabBarCollapsed = layout.tabBarCollapsed;

  // 广播输入：记录最新 tabs 供 dispatcher 读取（避免闭包过期）
  const tabsRef = React.useRef(tabs);
  React.useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);
  React.useEffect(() => {
    setBroadcastDispatcher((sourceTabId, data) => {
      if (!data) return;
      for (const t of tabsRef.current) {
        if (t.tabId === sourceTabId) continue;
        if (t.client.state !== "connected") continue;
        try {
          t.client.sendInput(data);
        } catch {
          /* ignore */
        }
      }
    });
    return () => setBroadcastDispatcher(null);
  }, []);

  const connectedCount = tabs.filter((t) => t.client.state === "connected").length;
  const broadcastAvailable = connectedCount >= 2;
  const broadcastActive = broadcast && broadcastAvailable;
  // 已连接标签不足 2 个时自动关闭广播
  React.useEffect(() => {
    if (broadcast && !broadcastAvailable && onBroadcastChange) onBroadcastChange(false);
  }, [broadcast, broadcastAvailable, onBroadcastChange]);

  // 广播开启时按 Esc 关闭（仅在焦点不位于终端输入区时，避免抢占终端内的 Esc）
  React.useEffect(() => {
    if (!broadcastActive) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest?.(".xterm") || target?.closest?.("input, textarea, [contenteditable='true']")) return;
      if (target?.closest?.('[role="dialog"]')) return;
      ev.preventDefault();
      onBroadcastChange?.(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [broadcastActive, onBroadcastChange]);

  const handleTabContextMenu = React.useCallback(
    (tab: TerminalTab, e: React.MouseEvent<HTMLElement>) => {
      openTabContextMenu(tab, e, {
        actions: menuActions ?? null,
        isActive: tab.tabId === activeTabId,
        onActivateTab,
        onDuplicateTab,
        onCloseTab,
        onOpenFilesForTab,
        onActivateForTmux: onActivateTab,
      });
    },
    [menuActions, activeTabId, onActivateTab, onDuplicateTab, onCloseTab, onOpenFilesForTab],
  );

  // 标签页横向滚动：激活标签滚入视野
  const tabStripRef = React.useRef<HTMLDivElement | null>(null);
  React.useEffect(() => {
    if (!activeTabId || !tabStripRef.current) return;
    const el = tabStripRef.current.querySelector<HTMLElement>(`[data-tab-id="${activeTabId}"]`);
    el?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
  }, [activeTabId, tabBarCollapsed]);

  if (tabs.length === 0) {
    return (
      <div className="flex h-full min-h-0 flex-col" data-testid="terminal-workspace" data-empty="true">
        <div className="glass-panel relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden rounded-2xl">
          <div className="pointer-events-none absolute inset-0 grid-bg opacity-70" />
          <EmptyState
            icon={<MonitorPlay className="size-8" />}
            title="终端工作区空空如也"
            description={
              hosts.length > 0
                ? "从左侧主机列表或下方快捷入口选择一台服务器，即可在浏览器中打开全功能交互式 SSH 终端。支持多标签、搜索、复制粘贴与断线重连。"
                : "还没有可连接的 SSH 主机。先添加一台服务器并保存凭据，然后回到这里一键建立终端会话。"
            }
            action={
              <>
                {hosts.length > 0 ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button data-testid="empty-quick-connect" className="gap-1.5">
                        <Zap className="size-4" />
                        快速连接主机
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="center" className="w-64">
                      <DropdownMenuLabel>选择要连接的主机</DropdownMenuLabel>
                      {hosts.map((h) => (
                        <DropdownMenuItem key={h.id} onSelect={() => onNewTab(h)} className="gap-2.5">
                          <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: h.color, boxShadow: `0 0 8px ${h.color}` }} />
                          <span className="min-w-0 flex-1 truncate">{h.name}</span>
                          <span className="mono truncate text-[11px] text-slate-500">{h.host}</span>
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : (
                  <Button onClick={onAddHost} className="gap-1.5" data-testid="empty-add-host">
                    <Plus className="size-4" />
                    添加第一台主机
                  </Button>
                )}
                <Button
                  variant="outline"
                  className="gap-1.5"
                  onClick={() => window.dispatchEvent(new CustomEvent("nebula:navigate", { detail: { view: "software" } }))}
                >
                  <Sparkles className="size-4" />
                  前往软件中心
                </Button>
                <Button
                  variant="outline"
                  className="gap-1.5"
                  onClick={openTerminalSettings}
                  data-testid="btn-empty-terminal-settings"
                  title="终端外观设置（字体 / 字号 / 主题 / 光标）"
                >
                  <Palette className="size-4" />
                  终端外观
                </Button>
              </>
            }
            className="relative"
          />

          {/* 特性介绍条 */}
          <div className="relative mx-auto mb-8 grid w-full max-w-3xl grid-cols-1 gap-3 px-6 sm:grid-cols-3">
            {[
              { icon: <Command className="size-4" />, title: "xterm.js 真彩终端", desc: "256 色 / TrueColor、滚动回放、自适应尺寸" },
              { icon: <LayoutGrid className="size-4" />, title: "多标签并行会话", desc: "切换标签不断开，每个会话独立保持连接" },
              { icon: <FolderOpen className="size-4" />, title: "终端 + SFTP 一体", desc: "同一主机可同时打开终端与文件管理器" },
            ].map((f) => (
              <div key={f.title} className="glass-subtle flex items-start gap-3 rounded-xl px-3.5 py-3">
                <div className="icon-tile size-8 shrink-0 rounded-lg text-cyan-300">{f.icon}</div>
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-slate-100">{f.title}</div>
                  <div className="mt-0.5 text-[11px] leading-relaxed text-slate-400">{f.desc}</div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  const activeSid = activeTab ? activeTab.sessionId || activeTab.tabId : "";

  return (
    <TerminalMenuProvider value={menuActions ?? null}>
    <div
      className={cn("flex h-full min-h-0 flex-col gap-2.5 transition-[gap] duration-200 ease-out", focusMode && "gap-0")}
      data-testid="terminal-workspace"
      data-empty="false"
      data-tab-bar-collapsed={tabBarCollapsed ? "true" : "false"}
      data-focus-mode={focusMode ? "true" : "false"}
      style={{ gap: focusMode ? 0 : tabBarCollapsed ? "6px" : undefined }}
    >
      {/* 标签栏：展开（整行多标签） / 折叠（紧凑胶囊 + 快速切换下拉） / 专注模式（隐藏） */}
      <div
        className={cn(
          "terminal-tabbar glass-panel flex shrink-0 items-center gap-1 overflow-hidden px-1.5 transition-[height,padding,opacity] duration-200 ease-out",
          tabBarCollapsed ? "h-8 rounded-lg py-0.5" : "h-12 rounded-xl py-1.5",
          focusMode && "hidden",
        )}
        data-testid="terminal-tab-bar"
        data-collapsed={tabBarCollapsed ? "true" : "false"}
        data-focus-hidden={focusMode ? "true" : "false"}
      >
        {tabBarCollapsed ? (
          /* ---------- 折叠态：当前标签胶囊（可下拉切换）+ 计数徽标 + 展开按钮 ---------- */
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  data-testid="tabbar-collapsed-switcher"
                  aria-label={`切换标签（当前 ${activeTab?.host.name || ""}，共 ${tabs.length} 个）`}
                  title="点击切换标签（右键打开标签菜单）"
                  onContextMenu={(e) => {
                    if (activeTab) handleTabContextMenu(activeTab, e);
                  }}
                  className="group flex h-6 min-w-0 max-w-[240px] items-center gap-1.5 rounded-md border border-cyan-400/35 bg-gradient-to-b from-cyan-400/15 to-violet-400/[0.07] px-2 text-[11px] font-medium text-slate-50 transition-colors hover:border-cyan-300/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
                >
                  {activeTab && (
                    <span className={cn("status-dot !size-[6px]", tabDotClass(activeTab.state))} data-static={activeTab.state === "connected" ? "false" : "true"} />
                  )}
                  <span className="truncate">{activeTab?.host.name || "终端"}</span>
                  {activeTab?.state === "connecting" && <Loader2 className="size-3 shrink-0 animate-spin text-amber-300" />}
                  <ChevronDown className="size-3 shrink-0 text-slate-400 transition-transform group-data-[state=open]:rotate-180" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-64">
                <DropdownMenuLabel className="flex items-center justify-between">
                  <span>切换终端标签</span>
                  <span className="mono text-[10px] text-slate-500">{tabs.length} 个会话</span>
                </DropdownMenuLabel>
                {tabs.map((tab) => {
                  const sid = tab.sessionId || tab.tabId;
                  const isActive = tab.tabId === activeTabId;
                  return (
                    <DropdownMenuItem
                      key={tab.tabId}
                      onSelect={() => onActivateTab(tab.tabId)}
                      data-testid={`tabbar-collapsed-item-${sid}`}
                      className={cn("gap-2", isActive && "bg-cyan-400/10 text-cyan-100")}
                    >
                      <span className={cn("status-dot !size-[6px]", tabDotClass(tab.state))} data-static="true" />
                      <span className="min-w-0 flex-1 truncate">{tab.host.name}</span>
                      <span className="mono truncate text-[10px] text-slate-500">{tab.host.host}</span>
                      {isActive && <span className="size-1.5 rounded-full bg-cyan-300" aria-hidden />}
                    </DropdownMenuItem>
                  );
                })}
                <DropdownMenuSeparator />
                <div className="flex items-center gap-1 px-1 pb-1">
                  {hosts.map((h) => (
                    <button
                      key={h.id}
                      type="button"
                      title={`新建会话：${h.name}`}
                      aria-label={`新建会话：${h.name}`}
                      data-testid={`new-tab-host-${h.id}`}
                      onClick={() => onNewTab(h)}
                      className="flex size-6 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-cyan-400/15 hover:text-cyan-100"
                    >
                      <Plus className="size-3.5" />
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={onAddHost}
                    className="ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-slate-400 transition-colors hover:bg-white/5 hover:text-slate-100"
                  >
                    <Server className="size-3" /> 添加主机
                  </button>
                </div>
              </DropdownMenuContent>
            </DropdownMenu>
            <span
              className="mono inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full border border-[rgba(148,178,255,0.18)] bg-[rgba(148,178,255,0.08)] px-1.5 text-[10px] font-semibold tabular-nums text-slate-300"
              data-testid="tabbar-tab-count"
              title={`共 ${tabs.length} 个终端标签`}
            >
              {tabs.length}
            </span>
          </div>
        ) : (
          <div ref={tabStripRef} className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto scrollbar-thin" role="tablist" aria-label="终端会话标签">
            {tabs.map((tab) => {
              const active = tab.tabId === activeTabId;
              const sid = tab.sessionId || tab.tabId;
              return (
                <div
                  key={tab.tabId}
                  role="tab"
                  aria-selected={active}
                  data-tab-id={tab.tabId}
                  data-testid={`terminal-tab-${sid}`}
                  onClick={() => onActivateTab(tab.tabId)}
                  onContextMenu={(e) => handleTabContextMenu(tab, e)}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      onCloseTab(tab.tabId);
                    }
                  }}
                  title={`${tab.host.name} · ${tab.host.username}@${tab.host.host}:${tab.host.port}`}
                  className={cn(
                    "group relative flex max-w-[230px] shrink-0 cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-all duration-200",
                    active
                      ? "border-cyan-400/40 bg-gradient-to-b from-cyan-400/15 to-violet-400/[0.07] text-slate-50 shadow-[0_0_20px_-10px_rgba(34,211,238,0.9)]"
                      : "border-transparent text-slate-400 hover:border-[rgba(148,178,255,0.14)] hover:bg-[rgba(148,178,255,0.06)] hover:text-slate-200",
                  )}
                >
                  {active && <span className="absolute inset-x-2 -bottom-[7px] h-[2px] rounded-full bg-gradient-to-r from-cyan-400 to-violet-400" />}
                  <span className={cn("status-dot !size-[7px]", tabDotClass(tab.state))} data-static={tab.state === "connected" ? "false" : "true"} />
                  <span className="truncate font-medium">{tab.host.name}</span>
                  {tab.state === "connecting" && <Loader2 className="size-3 shrink-0 animate-spin text-amber-300" />}
                  {tab.state === "error" && <Badge variant="destructive" className="hidden px-1 py-0 text-[9px] sm:inline-flex">失败</Badge>}
                  <button
                    type="button"
                    aria-label={`关闭 ${tab.host.name} 标签`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseTab(tab.tabId);
                    }}
                    data-testid={`terminal-tab-close-${sid}`}
                    className="-mr-1 ml-0.5 rounded p-0.5 text-slate-500 opacity-70 transition-all hover:bg-rose-500/20 hover:text-rose-200 group-hover:opacity-100"
                  >
                    <X className="size-3" />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        <div className={cn("flex shrink-0 items-center gap-0.5 border-l border-[rgba(148,178,255,0.1)] pl-1.5", tabBarCollapsed && "gap-0")}>
          {tabBarCollapsed ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  title="新建终端会话"
                  aria-label="新建终端会话"
                  data-testid="btn-new-tab"
                  className="size-6"
                  onClick={(e) => {
                    // 折叠态直接展开标签栏并生成新标签（有主机时取第一台；否则展开栏选择）
                    if (hosts.length > 0 && activeTab) {
                      onNewTab(activeTab.host);
                    } else {
                      e.preventDefault();
                      toggleTabBarCollapsed();
                    }
                  }}
                  aria-disabled={!activeTab || hosts.length === 0}
                >
                  <Plus className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">新建终端会话</TooltipContent>
            </Tooltip>
          ) : (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" title="新建终端会话" aria-label="新建终端会话" data-testid="btn-new-tab" className="size-8">
                  <Plus className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64">
                <DropdownMenuLabel>新建终端会话</DropdownMenuLabel>
                {hosts.length === 0 ? (
                  <DropdownMenuItem disabled>暂无已保存的主机</DropdownMenuItem>
                ) : (
                  hosts.map((h) => (
                    <DropdownMenuItem key={h.id} onSelect={() => onNewTab(h)} className="gap-2.5" data-testid={`new-tab-host-${h.id}`}>
                      <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: h.color, boxShadow: `0 0 8px ${h.color}` }} />
                      <span className="min-w-0 flex-1 truncate">{h.name}</span>
                      <span className="mono truncate text-[11px] text-slate-500">{h.host}</span>
                    </DropdownMenuItem>
                  ))
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={onAddHost}>
                  <Server /> 添加新主机…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {activeTab && !tabBarCollapsed && (
            <Button
              variant="ghost"
              size="icon-sm"
              title="为此会话打开 SFTP 文件管理"
              aria-label="打开文件管理"
              data-testid="btn-tab-files"
              className="size-8"
              onClick={() => onOpenFilesForTab(activeTab)}
            >
              <FolderOpen className="size-4" />
            </Button>
          )}
          {activeTab && tabBarCollapsed && (
            <Button
              variant="ghost"
              size="icon-sm"
              title="为此会话打开 SFTP 文件管理"
              aria-label="打开文件管理"
              data-testid="btn-tab-files"
              className="size-6"
              onClick={() => onOpenFilesForTab(activeTab)}
            >
              <FolderOpen className="size-3.5" />
            </Button>
          )}
          {!tabBarCollapsed && (
            <Button
              variant="ghost"
              size="icon-sm"
              title="终端外观设置（字体 / 字号 / 主题 / 光标）"
              aria-label="终端外观设置"
              data-testid="btn-workspace-appearance"
              onClick={openTerminalSettings}
              className="size-8"
            >
              <Palette className="size-4" />
            </Button>
          )}
          {/* 广播输入：仅当已连接标签 ≥ 2 时可用 */}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                title={
                  broadcastActive
                    ? `关闭广播输入（当前 ${connectedCount} 个已连接会话）`
                    : broadcastAvailable
                      ? `广播输入：输入将同时发送到 ${connectedCount} 个已连接会话`
                      : "广播输入需要至少 2 个已连接的终端标签"
                }
                aria-label={broadcastActive ? "关闭广播输入" : "开启广播输入"}
                aria-pressed={broadcastActive}
                disabled={!broadcastAvailable}
                data-testid="btn-term-broadcast"
                data-active={broadcastActive ? "true" : "false"}
                onClick={() => onBroadcastChange?.(!broadcastActive)}
                className={cn(
                  tabBarCollapsed ? "size-6" : "size-8",
                  broadcastActive
                    ? "bg-amber-400/20 text-amber-200 shadow-[inset_0_0_0_1px_rgba(251,191,36,0.55)] hover:bg-amber-400/25 hover:text-amber-100"
                    : "text-slate-300 hover:text-cyan-200",
                )}
              >
                <RadioTower className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="max-w-[260px]">
              {broadcastActive ? `广播输入已开启：${connectedCount} 个已连接会话` : broadcastAvailable ? "广播输入到所有已连接标签" : "需要至少 2 个已连接的终端标签"}
            </TooltipContent>
          </Tooltip>
          {/* 侧栏折叠（仅终端视图生效，Alt+B） */}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                title={`${sidebarCollapsed ? "展开" : "折叠"}主机侧栏 (${SHORTCUT_TOGGLE_SIDEBAR})`}
                aria-label={sidebarCollapsed ? "展开主机侧栏" : "折叠主机侧栏"}
                aria-pressed={sidebarCollapsed}
                data-testid="btn-toggle-sidebar"
                onClick={() => toggleSidebarCollapsed()}
                className={cn("hidden lg:inline-flex", tabBarCollapsed ? "size-6" : "size-8", sidebarCollapsed && "text-cyan-200")}
              >
                {sidebarCollapsed ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="flex items-center gap-2">
              <span>{sidebarCollapsed ? "展开主机侧栏" : "折叠主机侧栏"}</span>
              <span className="kbd">{SHORTCUT_TOGGLE_SIDEBAR}</span>
            </TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                title={`${tabBarCollapsed ? "展开" : "折叠"}标签栏`}
                aria-label={tabBarCollapsed ? "展开标签栏" : "折叠标签栏"}
                aria-expanded={!tabBarCollapsed}
                data-testid="btn-toggle-tab-bar"
                onClick={() => toggleTabBarCollapsed()}
                className={cn("text-slate-300 hover:text-cyan-200", tabBarCollapsed ? "size-6" : "size-8")}
              >
                {tabBarCollapsed ? <PanelTopOpen className="size-3.5" /> : <PanelTopClose className="size-4" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{tabBarCollapsed ? "展开标签栏" : "折叠标签栏"}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                title={`专注模式 (${SHORTCUT_FOCUS_MODE})`}
                aria-label="进入专注模式"
                data-testid="btn-toggle-focus-mode"
                data-legacy-testid="btn-terminal-fullscreen"
                onClick={onToggleFocusMode}
                className={cn("text-slate-300 hover:text-cyan-200", tabBarCollapsed ? "size-6" : "size-8")}
              >
                <Maximize2 className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="flex items-center gap-2">
              <span>专注模式（隐藏标签/头部/状态栏/侧栏/顶栏）</span>
              <span className="kbd">{SHORTCUT_FOCUS_MODE}</span>
            </TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* 广播输入提示条 */}
      {broadcastActive ? (
        <div
          className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-amber-400/40 bg-amber-400/[0.1] px-3 py-1.5 text-xs text-amber-100 shadow-[0_0_24px_-12px_rgba(251,191,36,0.8)]"
          data-testid="term-broadcast-banner"
          role="status"
        >
          <span className="relative flex size-2 items-center justify-center">
            <span className="absolute inline-flex size-2 animate-ping rounded-full bg-amber-400/70" />
            <span className="relative inline-flex size-1.5 rounded-full bg-amber-300" />
          </span>
          <RadioTower className="size-3.5" />
          <span className="min-w-0 flex-1">
            广播输入已开启：输入将同时发送到 <span className="font-semibold text-amber-50">{connectedCount}</span> 个已连接会话
          </span>
          <button
            type="button"
            data-testid="btn-term-broadcast-off"
            onClick={() => onBroadcastChange?.(false)}
            className="rounded-md border border-amber-400/35 bg-amber-400/10 px-2 py-0.5 text-[11px] text-amber-100 transition-colors hover:bg-amber-400/20"
          >
            关闭广播 (Esc)
          </button>
        </div>
      ) : null}

      {/* 所有标签常驻挂载，通过 CSS hidden 切换，避免 xterm 实例销毁与 WebSocket 断开 */}
      <div className="relative min-h-0 flex-1">
        {tabs.map((tab) => (
          <TerminalPane
            key={tab.tabId}
            client={tab.client}
            host={tab.host}
            active={tab.tabId === activeTabId}
            visible={visible}
            focusMode={focusMode}
            broadcast={broadcastActive}
            onActivate={() => onActivateTab(tab.tabId)}
            onClose={() => onCloseTab(tab.tabId)}
            onDuplicate={() => onDuplicateTab(tab.tabId)}
          />
        ))}
      </div>
    </div>
    </TerminalMenuProvider>
  );
}

export { SessionClient };
export type { SessionMeta, ConnectionState };
