"use client";

import * as React from "react";
import {
  AlertCircle,
  ArrowLeft,
  Bot as BotIcon,
  ListChecks,
  Loader2,
  MessageSquare,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Settings,
} from "lucide-react";
import * as wenyuStore from "@/lib/panels/wenyubots/store";
import { ensureWenyuSync, useWenyuState } from "@/lib/panels/wenyubots/store";
import type { BotNode } from "@/lib/panels/wenyubots/types";
import type { HostPublic } from "@/lib/types";
import { cn } from "@/lib/utils";
import { getUiPref, setUiPref, useUiPref } from "@/lib/ui-prefs";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { act, BotDialog, ProjectDialog, WorkspaceDialog } from "./BotDialogs";
import { BotsConnBanner } from "./BotsConnBanner";
import { BotsLeftPane } from "./BotsLeftPane";
import { ChatView } from "./ChatView";
import { NeedsView } from "./NeedsView";
import { WorkspaceView } from "./WorkspaceView";
import { BotsSettingsView } from "./BotsSettingsView";

const MIN_RAIL_WIDTH = 260;
const MAX_RAIL_WIDTH = 420;
const DEFAULT_RAIL_WIDTH = 320;
const NARROW_BREAKPOINT = 1024;
const PHONE_BREAKPOINT = 640;

function clampWidth(w: number): number {
  if (!Number.isFinite(w)) return DEFAULT_RAIL_WIDTH;
  return Math.min(MAX_RAIL_WIDTH, Math.max(MIN_RAIL_WIDTH, Math.round(w)));
}

function persistLeftWidth(w: number) {
  const mod = wenyuStore as unknown as Record<string, any>;
  const helper =
    mod && typeof mod.setWenyuLeftWidth === "function"
      ? (mod.setWenyuLeftWidth as (v: number) => void)
      : mod && typeof mod.setLeftWidth === "function"
        ? (mod.setLeftWidth as (v: number) => void)
        : null;
  if (helper) {
    try {
      helper(w);
      return;
    } catch {
      /* 回退到通用偏好 */
    }
  }
  setUiPref("wenyu.leftWidth", w);
}

export interface WenyuBotsPanelProps {
  pluginId: string;
  panelId: string;
  hosts?: HostPublic[];
  hostId?: string;
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
  onNavigate?: (view: string) => void;
  onOpenHost?: (hostId: string) => void;
  onOpenPluginPanel?: (pluginId: string, panelId?: string) => void;
}

export function WenyuBotsPanel({
  pluginId,
  panelId,
  hosts,
  hostId,
  onNotify,
  onNavigate,
  onOpenHost,
  onOpenPluginPanel,
}: WenyuBotsPanelProps) {
  void hostId;

  const state: any = useWenyuState();
  const snapshot = state?.snapshot ?? null;
  const bots: BotNode[] = snapshot?.bots || [];
  const sel = state?.selection || {};
  const selBotId: string | null = sel.botId || null;
  const selChatId: string | null = sel.chatId || null;
  const selWsId: string | null = sel.workspaceId || null;
  const mainTab = String(sel.mainTab || "chat");
  const conn = String(state?.connection || "idle");

  const selectedBot = React.useMemo(() => bots.find((b) => b.id === selBotId) || null, [bots, selBotId]);
  const fallbackChat = React.useMemo(() => {
    if (!selectedBot) return null;
    const chats = selectedBot.chats || [];
    return chats.find((c: any) => c.home || c.isHome) || chats[0] || null;
  }, [selectedBot]);
  const effectiveChatId: string | null = selChatId || fallbackChat?.id || null;

  /* ------------------------------ 视口响应式 ------------------------------ */
  const [viewportWidth, setViewportWidth] = React.useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );
  React.useEffect(() => {
    let raf = 0;
    const onResize = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        setViewportWidth((prev) => (prev === window.innerWidth ? prev : window.innerWidth));
      });
    };
    window.addEventListener("resize", onResize);
    onResize();
    return () => {
      window.removeEventListener("resize", onResize);
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);
  const isNarrow = viewportWidth <= NARROW_BREAKPOINT;
  const isPhone = viewportWidth <= PHONE_BREAKPOINT;

  const [mobileRailOpen, setMobileRailOpen] = React.useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth <= NARROW_BREAKPOINT : true,
  );
  const prevNarrowRef = React.useRef<boolean>(isNarrow);
  React.useEffect(() => {
    if (prevNarrowRef.current !== isNarrow) {
      prevNarrowRef.current = isNarrow;
      setMobileRailOpen(isNarrow);
    }
  }, [isNarrow]);

  /* ------------------------------ 左栏宽度（可拖拽 260–420） ------------------------------ */
  const [prefWidth, setPrefWidth] = useUiPref<number>("wenyu.leftWidth", DEFAULT_RAIL_WIDTH);
  const [dragWidth, setDragWidth] = React.useState<number | null>(null);
  const [dragging, setDragging] = React.useState(false);
  const baseWidth = clampWidth(typeof prefWidth === "number" ? prefWidth : DEFAULT_RAIL_WIDTH);
  const leftWidth = clampWidth(dragWidth ?? baseWidth);
  const leftWidthRef = React.useRef(leftWidth);
  leftWidthRef.current = leftWidth;
  const dragRef = React.useRef<{ startX: number; startWidth: number } | null>(null);

  const onResizerMouseDown = React.useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragRef.current = { startX: e.clientX, startWidth: leftWidthRef.current };
    setDragging(true);
    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMove = (ev: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      setDragWidth(clampWidth(d.startWidth + (ev.clientX - d.startX)));
    };
    const onUp = (ev: MouseEvent) => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
      const d = dragRef.current;
      dragRef.current = null;
      const finalW = clampWidth(d ? d.startWidth + (ev.clientX - d.startX) : leftWidthRef.current);
      setDragging(false);
      setDragWidth(null);
      persistLeftWidth(finalW);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, []);

  const onResizerKeyDown = React.useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const delta = (e.key === "ArrowLeft" ? -16 : 16) * (e.shiftKey ? 2 : 1);
        const next = clampWidth(leftWidthRef.current + delta);
        setDragWidth(next);
        setDragWidth(null);
        persistLeftWidth(next);
      } else if (e.key === "Home") {
        e.preventDefault();
        setDragWidth(null);
        persistLeftWidth(DEFAULT_RAIL_WIDTH);
      }
    },
    [],
  );

  const onResizerDoubleClick = React.useCallback(() => {
    setDragWidth(null);
    persistLeftWidth(DEFAULT_RAIL_WIDTH);
  }, []);

  /* ------------------------------ 同步 & 自动选择 ------------------------------ */
  React.useEffect(() => {
    try {
      ensureWenyuSync();
    } catch {
      /* store 不可用时静默 */
    }
  }, []);

  const attemptedRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    const snap = snapshot;
    if (!snap) return;
    const list: BotNode[] = snap.bots || [];
    if (list.length === 0) return;
    const curBotId: string | null = state?.selection?.botId || null;
    const curChatId: string | null = state?.selection?.chatId || null;
    const curMainTab = String(state?.selection?.mainTab || "chat");

    if (curBotId && list.some((b) => b.id === curBotId)) {
      if (!curChatId && curMainTab === "chat") {
        const b = list.find((x) => x.id === curBotId)!;
        const chats = b.chats || [];
        const c = chats.find((x: any) => x.home || x.isHome) || chats[0];
        const key = `chat:${curBotId}:${c?.id || ""}`;
        if (c && attemptedRef.current !== key) {
          attemptedRef.current = key;
          void act("selectChat", curBotId, c.id).catch(() => {});
        }
      }
      return;
    }

    // 优先使用偏好中持久化的 lastBotId，其次第一个 bot
    const persisted = getUiPref<string | null>("wenyu.lastBotId", null);
    const pick = (persisted && list.find((b) => b.id === persisted)?.id) || list[0].id;
    const key = `bot:${pick}`;
    if (attemptedRef.current === key) return;
    attemptedRef.current = key;
    void act("selectBot", pick).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot, state?.selection?.botId, state?.selection?.chatId, state?.selection?.mainTab]);

  /* ------------------------------ 对话框 ------------------------------ */
  const [botDialogOpen, setBotDialogOpen] = React.useState(false);
  const [projectDialogOpen, setProjectDialogOpen] = React.useState(false);
  const [workspaceDialogOpen, setWorkspaceDialogOpen] = React.useState(false);
  const [workspaceDialogProjectId, setWorkspaceDialogProjectId] = React.useState<string | null>(null);

  const handleNewBot = React.useCallback(() => setBotDialogOpen(true), []);
  const handleNewProject = React.useCallback(() => setProjectDialogOpen(true), []);
  const handleNewWorkspace = React.useCallback((projectId?: string) => {
    setWorkspaceDialogProjectId(projectId ?? null);
    setWorkspaceDialogOpen(true);
  }, []);

  const openNeeds = React.useCallback(() => {
    void act("openNeeds").catch(() => {});
  }, []);
  const openSettings = React.useCallback(() => {
    void act("openSettings").catch(() => {});
  }, []);
  const openChat = React.useCallback(() => {
    void act("openChatTab").catch(() => {});
  }, []);

  const handleCreateChatForSelected = React.useCallback(async () => {
    if (!selectedBot) return;
    try {
      const res = await act("createChat", selectedBot.id);
      const cid: string | undefined = res?.id || res?.chat?.id || res?.chatId;
      if (cid) await act("selectChat", selectedBot.id, cid);
    } catch {
      /* store 已提示 */
    }
  }, [selectedBot]);

  /* ------------------------------ 派生状态 ------------------------------ */
  const railMode = isNarrow && mobileRailOpen ? "single" : "split";
  const needsPending = Array.isArray(state?.needs) ? (state.needs as any[]).filter((n) => (n?.status || "pending") === "pending").length : 0;
  const needsCount = Number(snapshot?.counts?.needsYou ?? needsPending) || 0;
  const totalBots = bots.length;
  const showMobileBack = isNarrow && !mobileRailOpen && isPhone && Boolean(selectedBot);
  const showRailOpen = isNarrow && !mobileRailOpen && !showMobileBack;

  const tabs: {
    key: string;
    label: string;
    testId: string;
    icon: React.ComponentType<{ className?: string }>;
    active: boolean;
    count?: number;
    onClick: () => void;
  }[] = [
    { key: "chat", label: "聊天", testId: "btn-bots-tab-chat", icon: MessageSquare, active: mainTab === "chat", onClick: openChat },
    { key: "needs", label: "待办", testId: "btn-bots-tab-needs", icon: ListChecks, active: mainTab === "needs", count: needsCount, onClick: openNeeds },
    { key: "settings", label: "设置", testId: "btn-bots-tab-settings", icon: Settings, active: mainTab === "settings", onClick: openSettings },
  ];

  let detailBody: React.ReactNode;
  if (mainTab === "needs") {
    detailBody = <NeedsView />;
  } else if (mainTab === "settings") {
    detailBody = <BotsSettingsView onNavigate={onNavigate} />;
  } else if (mainTab === "workspace" && selWsId) {
    detailBody = <WorkspaceView onOpenHost={onOpenHost} onNavigate={onNavigate} />;
  } else if (!snapshot) {
    if (state?.error || conn === "disabled" || conn === "offline") {
      detailBody = (
        <div data-testid="bots-detail-error" role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-12 text-center">
          <div className="flex size-12 items-center justify-center rounded-2xl border border-rose-400/30 bg-rose-500/12 text-rose-300">
            <AlertCircle className="size-6" />
          </div>
          <div className="text-sm font-semibold text-slate-100">加载 Bots 失败</div>
          <div className="max-w-sm break-words text-xs leading-relaxed text-slate-400">
            {state?.error ? String(state.error) : conn === "disabled" ? "Bots 插件已禁用，请在插件管理中启用。" : "无法连接到 Bots 服务，请稍后重试。"}
          </div>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="btn-bots-detail-retry"
            onClick={() => void act("refreshWenyu", true).catch(() => {})}
            className="h-8 gap-1.5 text-xs"
          >
            <RefreshCw className="size-3.5" />
            重试
          </Button>
        </div>
      );
    } else {
      detailBody = (
        <div data-testid="bots-detail-loading" aria-busy="true" className="flex flex-1 flex-col items-center justify-center gap-3 text-slate-400">
          <Loader2 className="size-6 animate-spin text-cyan-300 motion-reduce:animate-none" />
          <div className="text-xs">正在加载 Bots…</div>
        </div>
      );
    }
  } else if (totalBots === 0) {
    detailBody = (
      <div data-testid="bots-detail-empty" className="flex flex-1 items-center justify-center p-4">
        <EmptyState
          icon={<BotIcon />}
          title="还没有 Bot"
          description="创建一个 Bot，开始与它对话；消息会自动分派为任务，并在绑定的工作区中执行。"
          action={
            <Button type="button" data-testid="btn-bot-empty-new-detail" onClick={handleNewBot} className="gap-1.5">
              <Plus className="size-4" />
              新建 Bot
            </Button>
          }
        />
      </div>
    );
  } else if (selectedBot && effectiveChatId) {
    detailBody = (
      <ChatView
        key={`${selectedBot.id}:${effectiveChatId}`}
        botId={selectedBot.id}
        chatId={effectiveChatId}
        hosts={hosts}
        onOpenHost={onOpenHost}
        onOpenNeeds={openNeeds}
        onOpenSettings={openSettings}
      />
    );
  } else if (selectedBot && !effectiveChatId) {
    detailBody = (
      <div data-testid="bots-detail-no-chat" className="flex flex-1 items-center justify-center p-4">
        <EmptyState
          compact
          icon={<MessageSquare />}
          title={`「${selectedBot.name}」还没有聊天`}
          description="新建一个聊天开始对话。"
          action={
            <Button
              type="button"
              size="sm"
              data-testid="btn-bot-empty-new-chat"
              onClick={() => void handleCreateChatForSelected()}
              className="h-8 gap-1.5 text-xs"
            >
              <Plus className="size-3.5" />
              新建聊天
            </Button>
          }
        />
      </div>
    );
  } else {
    detailBody = (
      <div data-testid="bots-detail-loading" aria-busy="true" className="flex flex-1 flex-col items-center justify-center gap-3 text-slate-400">
        <Loader2 className="size-6 animate-spin text-cyan-300 motion-reduce:animate-none" />
        <div className="text-xs">正在选择 Bot…</div>
      </div>
    );
  }

  const leftPaneCommon = {
    hosts,
    onOpenHost,
    onNewBot: handleNewBot,
    onNewProject: handleNewProject,
    onNewWorkspace: handleNewWorkspace,
  };

  return (
    <div
      data-testid="wenyu-bots-root"
      data-plugin-id={pluginId}
      data-panel-id={panelId}
      data-has-notify={onNotify ? "1" : "0"}
      data-has-plugin-panel={onOpenPluginPanel ? "1" : "0"}
      data-rail-mode={railMode}
      data-stale={state?.stale ? "1" : "0"}
      className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-[#050914]/60 text-slate-200 selection:bg-cyan-400/30"
    >
      <BotsConnBanner />

      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {!isNarrow ? (
          <>
            <BotsLeftPane {...leftPaneCommon} width={leftWidth} />
            <div
              data-testid="bots-rail-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label="调整左栏宽度"
              aria-valuemin={MIN_RAIL_WIDTH}
              aria-valuemax={MAX_RAIL_WIDTH}
              aria-valuenow={leftWidth}
              tabIndex={0}
              title="拖动调整左栏宽度（双击重置为 320px）"
              onMouseDown={onResizerMouseDown}
              onDoubleClick={onResizerDoubleClick}
              onKeyDown={onResizerKeyDown}
              className={cn(
                "group relative z-10 -ml-1 flex w-2 shrink-0 cursor-col-resize items-center justify-center focus-visible:outline-none",
              )}
            >
              <span
                className={cn(
                  "h-10 w-[3px] rounded-full transition-colors duration-150",
                  dragging
                    ? "bg-cyan-400/80 shadow-[0_0_12px_rgba(34,211,238,0.7)]"
                    : "bg-transparent group-hover:bg-cyan-400/50 group-focus-visible:bg-cyan-400/70",
                )}
              />
            </div>
          </>
        ) : null}

        {/* 右侧详情区 */}
        <div data-testid="bots-detail" className="flex min-h-0 min-w-0 flex-1 flex-col bg-[#070c1a]/55">
          {/* 顶部视图切换条 */}
          <div className="flex h-11 shrink-0 items-center gap-1 border-b border-[rgba(148,178,255,0.10)] bg-[#070c1a]/75 px-2 backdrop-blur sm:px-3">
            {showMobileBack ? (
              <button
                type="button"
                data-testid="bots-mobile-back"
                onClick={() => setMobileRailOpen(true)}
                aria-label="返回 Bots 列表"
                title="返回 Bots 列表"
                className="mr-1 inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-[rgba(148,178,255,0.14)] bg-white/[0.03] px-2 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
              >
                <ArrowLeft className="size-3.5" />
                返回
              </button>
            ) : null}
            {showRailOpen ? (
              <button
                type="button"
                data-testid="bots-rail-open"
                onClick={() => setMobileRailOpen(true)}
                aria-label="打开 Bots 与项目列表"
                title="打开 Bots 与项目列表"
                className="mr-1 inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-[rgba(148,178,255,0.14)] bg-white/[0.03] text-slate-200 transition-colors hover:bg-white/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
              >
                <PanelLeftOpen className="size-4" />
              </button>
            ) : null}

            <div role="tablist" aria-label="Bots 详情视图" className="flex min-w-0 items-center gap-1">
              {tabs.map((t) => {
                const Icon = t.icon;
                return (
                  <button
                    key={t.key}
                    type="button"
                    role="tab"
                    aria-selected={t.active}
                    data-testid={t.testId}
                    data-active={t.active ? "1" : "0"}
                    onClick={t.onClick}
                    className={cn(
                      "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60",
                      t.active
                        ? "border-cyan-400/35 bg-cyan-400/12 text-cyan-100 shadow-[0_0_20px_-12px_rgba(34,211,238,0.8)]"
                        : "border-transparent text-slate-400 hover:bg-white/[0.05] hover:text-slate-200",
                    )}
                  >
                    <Icon className="size-3.5" />
                    <span>{t.label}</span>
                    {t.key === "needs" ? (
                      <span
                        data-testid="bots-tab-needs-count"
                        data-count={t.count ?? 0}
                        aria-label={`${t.count ?? 0} 项待办`}
                        className={cn(
                          "inline-flex h-4 min-w-[16px] items-center justify-center rounded-full px-1 text-[10px] font-bold leading-none",
                          (t.count ?? 0) > 0 ? "bg-amber-400 text-[#1a1204]" : "bg-white/10 text-slate-500",
                        )}
                      >
                        {(t.count ?? 0) > 99 ? "99+" : t.count ?? 0}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>

            <div className="min-w-0 flex-1" />
            {selectedBot ? (
              <div
                data-testid="bots-detail-crumb"
                className="hidden min-w-0 max-w-[40%] items-center gap-1.5 text-[11px] text-slate-500 sm:flex"
                title={`${selectedBot.name}${selectedBot.specialty ? ` · ${selectedBot.specialty}` : ""}`}
              >
                <span className="truncate">{selectedBot.name}</span>
                {selectedBot.agent ? (
                  <span className="shrink-0 rounded border border-[rgba(148,178,255,0.14)] bg-white/[0.03] px-1 py-px font-mono text-[10px] leading-4 text-slate-400">
                    {selectedBot.agent}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>

          {/* 详情主体 */}
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">{detailBody}</div>
        </div>

        {/* 窄屏抽屉 */}
        {isNarrow && mobileRailOpen ? (
          <div className="absolute inset-0 z-[60] flex" role="dialog" aria-modal="true" aria-label="Bots 与项目">
            <button
              type="button"
              data-testid="bots-drawer-backdrop"
              aria-label="关闭左栏"
              tabIndex={-1}
              onClick={() => setMobileRailOpen(false)}
              className="absolute inset-0 cursor-default bg-[#02040a]/70 backdrop-blur-sm"
            />
            <div className="relative z-10 h-full min-h-0 animate-slide-in-right motion-reduce:animate-none">
              <BotsLeftPane
                {...leftPaneCommon}
                drawer
                onItemSelected={() => setMobileRailOpen(false)}
                onClose={() => setMobileRailOpen(false)}
              />
            </div>
          </div>
        ) : null}
      </div>

      {/* 面板级对话框 */}
      <BotDialog open={botDialogOpen} onOpenChange={setBotDialogOpen} />
      <ProjectDialog open={projectDialogOpen} onOpenChange={setProjectDialogOpen} />
      <WorkspaceDialog
        open={workspaceDialogOpen}
        onOpenChange={(o) => {
          setWorkspaceDialogOpen(o);
          if (!o) setWorkspaceDialogProjectId(null);
        }}
        projectId={workspaceDialogProjectId}
        hosts={hosts}
      />
    </div>
  );
}

export default WenyuBotsPanel;
