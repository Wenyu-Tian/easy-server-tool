"use client";

import * as React from "react";
import { Command, FileCode2, FolderOpen, LayoutGrid, Loader2, MonitorPlay, Palette, Plus, Server, Sparkles, X, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import type { HostPublic } from "@/lib/types";
import { SessionClient, type ConnectionState, type SessionMeta } from "./sessionClient";
import { TerminalPane } from "./TerminalPane";
import { openTerminalSettings } from "./TerminalAppearance";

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
  fullscreen: boolean;
  /** 工作区是否可见（切换到其它视图时为 false，但终端实例与连接保持常驻） */
  visible?: boolean;
  onToggleFullscreen: () => void;
  onActivateTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onNewTab: (host: HostPublic) => void;
  onDuplicateTab: (tabId: string) => void;
  onAddHost: () => void;
  onOpenFilesForTab: (tab: TerminalTab) => void;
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
  fullscreen,
  visible = true,
  onToggleFullscreen,
  onActivateTab,
  onCloseTab,
  onNewTab,
  onDuplicateTab,
  onAddHost,
  onOpenFilesForTab,
}: TerminalWorkspaceProps) {
  const activeTab = tabs.find((t) => t.tabId === activeTabId) || tabs[0] || null;

  // 标签页横向滚动：激活标签滚入视野
  const tabStripRef = React.useRef<HTMLDivElement | null>(null);
  React.useEffect(() => {
    if (!activeTabId || !tabStripRef.current) return;
    const el = tabStripRef.current.querySelector<HTMLElement>(`[data-tab-id="${activeTabId}"]`);
    el?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
  }, [activeTabId]);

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

  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5" data-testid="terminal-workspace" data-empty="false">
      {/* 标签栏 */}
      <div className="glass-panel flex items-center gap-1 rounded-xl px-1.5 py-1.5" data-testid="terminal-tab-bar">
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

        <div className="flex shrink-0 items-center gap-1 border-l border-[rgba(148,178,255,0.1)] pl-1.5">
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

          {activeTab && (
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
          <Button
            variant="ghost"
            size="icon-sm"
            title={fullscreen ? "退出专注模式" : "专注模式（隐藏侧栏）"}
            aria-label="切换专注模式"
            onClick={onToggleFullscreen}
            data-testid="btn-terminal-fullscreen"
            className={cn("size-8", fullscreen && "bg-cyan-400/15 text-cyan-200")}
          >
            <FileCode2 className="size-4" />
          </Button>
        </div>
      </div>

      {/* 所有标签常驻挂载，通过 CSS hidden 切换，避免 xterm 实例销毁与 WebSocket 断开 */}
      <div className="relative min-h-0 flex-1">
        {tabs.map((tab) => (
          <TerminalPane
            key={tab.tabId}
            client={tab.client}
            host={tab.host}
            active={tab.tabId === activeTabId}
            visible={visible}
            onActivate={() => onActivateTab(tab.tabId)}
            onClose={() => onCloseTab(tab.tabId)}
            onDuplicate={() => onDuplicateTab(tab.tabId)}
          />
        ))}
      </div>
    </div>
  );
}

export { SessionClient };
export type { SessionMeta, ConnectionState };
