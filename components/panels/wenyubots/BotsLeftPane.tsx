"use client";

import * as React from "react";
import {
  AlertCircle,
  Bot as BotIcon,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  House,
  Loader2,
  MessageCircle,
  MessageSquare,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  WifiOff,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useWenyuState } from "@/lib/panels/wenyubots/store";
import { buildLeftRows } from "@/lib/panels/wenyubots/tree";
import { useWindowedRows } from "@/lib/panels/wenyubots/useWindowedRows";
import type { BotNode, ChatBrief, ProjectNode, WorkspaceBrief, SidebarSnapshot } from "@/lib/panels/wenyubots/types";
import type { HostPublic } from "@/lib/types";
import { errorMessage } from "@/lib/api";
import { cn, colorForHost, formatDateTime, formatRelativeTime } from "@/lib/utils";
import { useUiPref } from "@/lib/ui-prefs";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { EmptyState } from "@/components/ui/empty-state";
import { ConfirmDialog } from "@/components/hosts/ConfirmDialog";
import { AbbrBadge, abbrOf, act, BotAvatar, BotDialog, errLabel, WorkspaceErrorDialog } from "./BotDialogs";

const EMPTY_MAP: Record<string, boolean> = {};
const EMPTY_IDS: Record<string, boolean> = {};
const MAX_COLLAPSED_KEYS = 80;
const WINDOW_THRESHOLD = 200;
const WINDOW_ROW_HEIGHT = 56;
const WINDOW_OVERSCAN = 10;
const BOT_KINDS = new Set(["bot", "chat", "workspace", "add-chat", "empty"]);
const PROJECT_KINDS = new Set(["project", "project-ws"]);

type FilterKey = "all" | "needs" | "working";

export interface BotsLeftPaneProps {
  hosts?: HostPublic[];
  onOpenHost?: (hostId: string) => void;
  onNewBot?: () => void;
  onNewProject?: () => void;
  onNewWorkspace?: (projectId?: string) => void;
  onItemSelected?: () => void;
  onClose?: () => void;
  drawer?: boolean;
  width?: number;
}

function previewOf(bot: BotNode): string {
  const raw: any = (bot as any).lastPreview;
  if (!raw) return "";
  if (typeof raw === "string") return raw;
  if (typeof raw === "object") {
    const text = String(raw.text || raw.preview || "").replace(/\s+/g, " ").trim();
    if (!text) return "";
    if (raw.kind === "tool") return `运行命令 · ${text}`;
    if (raw.kind === "run") return `任务 · ${text}`;
    return text;
  }
  return String(raw);
}

function chatIsHome(chat: any): boolean {
  return Boolean(chat?.home || chat?.isHome);
}

function chatUnread(chat: any): number {
  const n = chat?.unreadCount ?? chat?.unread ?? 0;
  return typeof n === "number" && n > 0 ? n : 0;
}

function wsStatus(ws: any): string {
  const status = String(ws?.status || "");
  if (ws?.error || status === "delete_failed" || status === "error") return "error";
  if (status === "offline") return "offline";
  if ((ws?.activeDispatches || 0) > 0 || status === "working") return "working";
  return "idle";
}

function rowIds(row: any): string[] {
  const out: string[] = [];
  const cands = [
    row?.id,
    row?.botId,
    row?.chatId,
    row?.workspaceId,
    row?.wsId,
    row?.projectId,
    row?.key,
    row?.bot?.id,
    row?.chat?.id,
    row?.workspace?.id,
    row?.ws?.id,
    row?.project?.id,
    row?.data?.id,
  ];
  for (const c of cands) {
    if (typeof c === "string" && c && !out.includes(c)) out.push(c);
  }
  return out;
}

export function BotsLeftPane({
  hosts,
  onOpenHost,
  onNewBot,
  onNewProject,
  onNewWorkspace,
  onItemSelected,
  onClose,
  drawer = false,
  width = 320,
}: BotsLeftPaneProps) {
  const state: any = useWenyuState();
  const snapshot: SidebarSnapshot | null = state?.snapshot ?? null;
  const selection = state?.selection || {};
  const selBotId: string | null = selection.botId || null;
  const selChatId: string | null = selection.chatId || null;
  const selWsId: string | null = selection.workspaceId || null;
  const conn = String(state?.connection || "idle");
  const counts = snapshot?.counts || { needsYou: 0, unread: 0, working: 0 };

  /* ------------------------------ 偏好状态 ------------------------------ */
  const [collapsedBotsRaw, setCollapsedBotsPref] = useUiPref<Record<string, boolean>>("wenyu.collapsedBots", EMPTY_MAP);
  const [collapsedProjectsRaw, setCollapsedProjectsPref] = useUiPref<Record<string, boolean>>("wenyu.collapsedProjects", EMPTY_MAP);
  const [filterRaw, setFilterPref] = useUiPref<string>("wenyu.filter", "all");
  const collapsedBots = collapsedBotsRaw && typeof collapsedBotsRaw === "object" && !Array.isArray(collapsedBotsRaw) ? collapsedBotsRaw : EMPTY_MAP;
  const collapsedProjects =
    collapsedProjectsRaw && typeof collapsedProjectsRaw === "object" && !Array.isArray(collapsedProjectsRaw) ? collapsedProjectsRaw : EMPTY_MAP;
  const filter: FilterKey = filterRaw === "needs" || filterRaw === "working" ? filterRaw : "all";

  const pruneMap = (map: Record<string, boolean>): Record<string, boolean> => {
    const keys = Object.keys(map).filter((k) => map[k]);
    if (keys.length <= MAX_COLLAPSED_KEYS) return keyedPrune(map);
    const keep = new Set(keys.slice(-MAX_COLLAPSED_KEYS));
    const out: Record<string, boolean> = {};
    for (const k of keep) out[k] = true;
    return out;
  };
  const keyedPrune = (map: Record<string, boolean>): Record<string, boolean> => {
    const out: Record<string, boolean> = {};
    for (const k of Object.keys(map)) if (map[k]) out[k] = true;
    return out;
  };

  const toggleCollapsedBot = React.useCallback(
    (id: string) => {
      const next = { ...collapsedBots };
      if (next[id]) delete next[id];
      else next[id] = true;
      setCollapsedBotsPref(pruneMap(next));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [collapsedBots, setCollapsedBotsPref],
  );

  const toggleCollapsedProject = React.useCallback(
    (id: string) => {
      const next = { ...collapsedProjects };
      if (next[id]) delete next[id];
      else next[id] = true;
      setCollapsedProjectsPref(pruneMap(next));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [collapsedProjects, setCollapsedProjectsPref],
  );

  /* ------------------------------ 搜索（120ms 防抖） ------------------------------ */
  const [queryInput, setQueryInput] = React.useState("");
  const [query, setQuery] = React.useState("");
  const searchRef = React.useRef<HTMLInputElement>(null);
  React.useEffect(() => {
    const t = window.setTimeout(() => setQuery(queryInput.trim()), 120);
    return () => window.clearTimeout(t);
  }, [queryInput]);

  const clearSearch = React.useCallback(() => {
    setQueryInput("");
    setQuery("");
    searchRef.current?.focus();
  }, []);

  /* `/` 聚焦搜索，Esc 清空 */
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const t = e.target as HTMLElement | null;
        const tag = (t?.tagName || "").toLowerCase();
        if (tag === "input" || tag === "textarea" || tag === "select" || t?.isContentEditable) return;
        const mod = t?.getAttribute?.("role");
        if (mod === "combobox" || mod === "textbox") return;
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /* 相对时间每 30s 刷新一次（隐藏页暂停） */
  const [, setTick] = React.useState(0);
  React.useEffect(() => {
    const id = window.setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState !== "hidden") setTick((n) => n + 1);
    }, 30000);
    return () => window.clearInterval(id);
  }, []);

  /* ------------------------------ 对话框状态 ------------------------------ */
  const [editBot, setEditBot] = React.useState<BotNode | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<BotNode | null>(null);
  const [errorWs, setErrorWs] = React.useState<WorkspaceBrief | null>(null);

  /* ------------------------------ 行构建 ------------------------------ */
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const rows: any[] = React.useMemo(() => {
    if (!snapshot) return [];
    try {
      const res = buildLeftRows(snapshot, {
        query,
        collapsedBots,
        collapsedProjects,
        filter,
        selection: { botId: selBotId, chatId: selChatId, workspaceId: selWsId, mainTab: selection.mainTab },
      });
      return Array.isArray(res) ? (res as any[]) : [];
    } catch {
      return [];
    }
  }, [snapshot, query, collapsedBots, collapsedProjects, filter, selBotId, selChatId, selWsId, selection.mainTab]);

  const contentRows = React.useMemo(() => rows.filter((r) => r && r.kind && r.kind !== "section" && r.kind !== "empty"), [rows]);
  const [viewportH, setViewportH] = React.useState(800);
  React.useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      const h = el.clientHeight || 800;
      setViewportH((prev) => (Math.abs(prev - h) < 8 ? prev : h));
    };
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, []);
  const win = useWindowedRows(contentRows, WINDOW_ROW_HEIGHT, viewportH, WINDOW_OVERSCAN);
  const sliceRows = win.end > win.start ? contentRows.slice(win.start, win.end) : contentRows;
  const botSlice = sliceRows.filter((r) => BOT_KINDS.has(r.kind));
  const projectSlice = sliceRows.filter((r) => PROJECT_KINDS.has(r.kind));

  const bots: BotNode[] = snapshot?.bots || [];
  const projects: ProjectNode[] = snapshot?.projects || [];
  const totalCount = bots.length;

  /* ------------------------------ 解析工具 ------------------------------ */
  const findBotByRow = React.useCallback(
    (row: any): BotNode | null => {
      const direct = row?.bot || row?.data?.bot || row?.node;
      if (direct && direct.id) return direct as BotNode;
      const ids = rowIds(row);
      for (const id of ids) {
        const hit = bots.find((b) => b.id === id);
        if (hit) return hit;
      }
      // bot 行可能只给出 chat / workspace id
      for (const id of ids) {
        const hit = bots.find((b) => (b.chats || []).some((c: any) => c.id === id) || (b.workspaces || []).some((w: any) => w.id === id));
        if (hit) return hit;
      }
      return null;
    },
    [bots],
  );

  const resolveChat = React.useCallback(
    (row: any): { bot: BotNode | null; chat: ChatBrief | null } => {
      const owner = findBotByRow(row);
      const direct = row?.chat || row?.data?.chat;
      if (direct && direct.id) {
        const bot = owner || bots.find((b) => (b.chats || []).some((c: any) => c.id === direct.id)) || null;
        return { bot, chat: direct as ChatBrief };
      }
      const ids = rowIds(row);
      if (owner) {
        for (const id of ids) {
          const c = (owner.chats || []).find((x: any) => x.id === id);
          if (c) return { bot: owner, chat: c };
        }
      }
      for (const b of bots) {
        for (const id of ids) {
          const c = (b.chats || []).find((x: any) => x.id === id);
          if (c) return { bot: b, chat: c };
        }
      }
      return { bot: owner, chat: null };
    },
    [bots, findBotByRow],
  );

  const resolveWorkspace = React.useCallback(
    (row: any): { bot: BotNode | null; project: ProjectNode | null; ws: WorkspaceBrief | null } => {
      const direct = row?.workspace || row?.ws || row?.data?.workspace || row?.data?.ws;
      const ids = rowIds(row);
      const project = row?.project || projects.find((p) => ids.includes(p.id)) || null;
      if (direct && direct.id) {
        const ws = direct as WorkspaceBrief;
        const bot =
          findBotByRow(row) || bots.find((b) => (b.workspaces || []).some((w: any) => w.id === ws.id)) || null;
        const prj = project || projects.find((p) => p.id === ws.projectId) || null;
        return { bot, project: prj, ws };
      }
      const bot = findBotByRow(row);
      if (bot) {
        for (const id of ids) {
          const w = (bot.workspaces || []).find((x: any) => x.id === id);
          if (w) return { bot, project: project || projects.find((p) => p.id === w.projectId) || null, ws: w };
        }
      }
      for (const b of bots) {
        for (const id of ids) {
          const w = (b.workspaces || []).find((x: any) => x.id === id);
          if (w) return { bot: b, project: project || projects.find((p) => p.id === w.projectId) || null, ws: w };
        }
      }
      for (const p of projects) {
        for (const id of ids) {
          const w = (p.workspaces || []).find((x: any) => x.id === id);
          if (w) return { bot: null, project: p, ws: w };
        }
      }
      return { bot, project, ws: null };
    },
    [bots, projects, findBotByRow],
  );

  const resolveProject = React.useCallback(
    (row: any): ProjectNode | null => {
      const direct = row?.project || row?.data?.project;
      if (direct && direct.id) return direct as ProjectNode;
      const ids = rowIds(row);
      for (const id of ids) {
        const p = projects.find((x) => x.id === id);
        if (p) return p;
      }
      return null;
    },
    [projects],
  );

  const hostNameOf = React.useCallback(
    (ws: any): string => {
      if (!ws?.hostId) return "本机";
      if (ws.hostName) return String(ws.hostName);
      const h = (hosts || []).find((x) => x.id === ws.hostId);
      if (h?.name) return h.name;
      if (ws.hostOfflineLabel) return `${ws.hostId}（${ws.hostOfflineLabel}）`;
      return String(ws.hostId);
    },
    [hosts],
  );

  const fireSelected = React.useCallback(() => {
    onItemSelected?.();
  }, [onItemSelected]);

  /* ------------------------------ 交互 ------------------------------ */
  const handleSelectBot = React.useCallback(
    (botId: string) => {
      void act("selectBot", botId)
        .catch(() => {})
        .finally(() => fireSelected());
    },
    [fireSelected],
  );

  const handleSelectChat = React.useCallback(
    (botId: string, chatId: string) => {
      void act("selectChat", botId, chatId)
        .catch(() => {})
        .finally(() => fireSelected());
    },
    [fireSelected],
  );

  const handleNewChat = React.useCallback(
    async (botId: string) => {
      try {
        const res = await act("createChat", botId);
        const cid: string | undefined = res?.id || res?.chat?.id || res?.chatId;
        if (cid) await act("selectChat", botId, cid);
      } catch {
        /* store 已提示 */
      }
      fireSelected();
    },
    [fireSelected],
  );

  const handleSelectWorkspace = React.useCallback(
    (wsId: string) => {
      void act("selectWorkspace", wsId)
        .catch(() => {})
        .finally(() => fireSelected());
    },
    [fireSelected],
  );

  const handleTogglePause = React.useCallback(async (bot: BotNode) => {
    try {
      await act("togglePauseBot", bot);
    } catch {
      /* store 已提示 */
    }
  }, []);

  const handleDeleteBot = React.useCallback(async () => {
    const target = deleteTarget;
    if (!target) return;
    try {
      await act("deleteBot", target.id);
      toast.success(`已删除 Bot「${target.name}」`);
    } catch (err) {
      toast.error("删除 Bot 失败", { description: errorMessage(err) });
    } finally {
      setDeleteTarget(null);
    }
  }, [deleteTarget]);

  /* ------------------------------ 行渲染 ------------------------------ */
  const renderBotRow = (row: any, key: string) => {
    const bot = findBotByRow(row);
    if (!bot) return null;
    const active = selBotId === bot.id;
    const collapsed = Boolean(collapsedBots[bot.id]);
    const status = String(bot.status || (bot.paused ? "paused" : "idle"));
    const preview = previewOf(bot);
    const needs = Number(bot.pendingNeedsYou || 0);
    const unread = Number(bot.unread || 0);
    const paused = status === "paused" || Boolean(bot.paused);

    let glyph: React.ReactNode;
    if (status === "working") {
      glyph = (
        <Loader2
          className="size-3.5 animate-spin text-emerald-300 motion-reduce:animate-none"
          aria-label="工作中"
          data-testid={`bot-status-glyph-${bot.id}`}
          data-status={status}
        />
      );
    } else if (status === "needs_you") {
      glyph = (
        <MessageCircle
          className="size-3.5 text-amber-300"
          aria-label="需要你"
          data-testid={`bot-status-glyph-${bot.id}`}
          data-status={status}
        />
      );
    } else if (status === "error") {
      glyph = (
        <AlertCircle
          className="size-3.5 text-rose-400"
          aria-label="错误"
          data-testid={`bot-status-glyph-${bot.id}`}
          data-status={status}
        />
      );
    } else if (status === "paused") {
      glyph = (
        <Pause
          className="size-3.5 text-slate-500"
          aria-label="已暂停"
          data-testid={`bot-status-glyph-${bot.id}`}
          data-status={status}
        />
      );
    } else {
      glyph = (
        <span
          className="inline-flex size-3.5 items-center justify-center"
          aria-label="空闲"
          data-testid={`bot-status-glyph-${bot.id}`}
          data-status="idle"
        >
          <span className="size-1.5 rounded-full bg-slate-600" />
        </span>
      );
    }

    return (
      <div
        key={key}
        role="button"
        tabIndex={0}
        data-testid={`bot-row-${bot.id}`}
        data-id={bot.id}
        data-status={status}
        data-active={active ? "1" : "0"}
        aria-current={active ? "true" : undefined}
        aria-expanded={!collapsed}
        onClick={() => handleSelectBot(bot.id)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleSelectBot(bot.id);
          }
        }}
        className={cn(
          "group relative flex cursor-pointer flex-col gap-1 rounded-xl border px-2 py-2 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-cyan-400/60",
          active
            ? "border-cyan-400/25 bg-gradient-to-r from-cyan-400/[0.12] to-violet-400/[0.06] shadow-[0_0_24px_-14px_rgba(34,211,238,0.85)]"
            : "border-transparent hover:bg-white/[0.04]",
          paused && !active && "opacity-75",
        )}
      >
        {active ? (
          <span className="pointer-events-none absolute inset-y-2 left-0 w-[2px] rounded-full bg-cyan-400" aria-hidden="true" />
        ) : null}
        <div className="flex items-start gap-2">
          <button
            type="button"
            data-testid={`bot-toggle-${bot.id}`}
            aria-label={collapsed ? `展开 ${bot.name}` : `折叠 ${bot.name}`}
            aria-expanded={!collapsed}
            title={collapsed ? "展开" : "折叠"}
            onClick={(e) => {
              e.stopPropagation();
              toggleCollapsedBot(bot.id);
            }}
            className="mt-2.5 flex size-4 shrink-0 items-center justify-center rounded text-slate-500 transition-colors hover:bg-white/10 hover:text-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
          >
            <ChevronRight className={cn("size-3.5 transition-transform duration-150", !collapsed && "rotate-90")} />
          </button>

          <BotAvatar bot={bot} size="md" testId={`bot-avatar-${bot.id}`} title={`${bot.name}${bot.specialty ? ` · ${bot.specialty}` : ""}`} />

          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <span data-testid={`bot-name-${bot.id}`} className="truncate text-[13px] font-semibold leading-5 text-slate-100" title={bot.name}>
                {bot.name}
              </span>
              {bot.specialty ? (
                <span className="truncate text-[11px] leading-5 text-slate-500" title={bot.specialty}>
                  {bot.specialty}
                </span>
              ) : null}
            </div>
            <div
              data-testid={`bot-preview-${bot.id}`}
              title={preview || "暂无消息"}
              className={cn("truncate text-[11.5px] leading-4", preview ? "text-slate-400" : "italic text-slate-600")}
            >
              {preview || "暂无消息"}
            </div>
          </div>

          <div className="flex shrink-0 flex-col items-end gap-1">
            <div className="flex items-center gap-1.5">
              <span
                data-testid={`bot-time-${bot.id}`}
                className="whitespace-nowrap text-[10.5px] tabular-nums text-slate-500"
                title={bot.lastActivityAt ? formatDateTime(bot.lastActivityAt) : "暂无活动"}
              >
                {bot.lastActivityAt ? formatRelativeTime(bot.lastActivityAt) : ""}
              </span>
              <span className="inline-flex items-center">{glyph}</span>
            </div>
            <div className="flex items-center gap-1.5">
              {unread > 0 ? (
                <span
                  data-testid={`bot-unread-${bot.id}`}
                  data-count={unread}
                  aria-label={`${unread} 条未读`}
                  title={`${unread} 条未读`}
                  className="size-2 rounded-full bg-cyan-400 shadow-[0_0_8px_rgba(34,211,238,0.9)]"
                />
              ) : null}
              {needs > 0 ? (
                <button
                  type="button"
                  data-testid={`bot-needs-badge-${bot.id}`}
                  data-count={needs}
                  aria-label={`${needs} 项待你处理`}
                  title={`${needs} 项待你处理`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void act("selectBot", bot.id)
                      .then(() => act("openNeeds"))
                      .catch(() => {})
                      .finally(() => fireSelected());
                  }}
                  className="inline-flex items-center gap-0.5 rounded-full border border-amber-400/40 bg-amber-500/15 px-1.5 py-px text-[10px] font-bold leading-4 text-amber-200 transition-colors hover:bg-amber-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
                >
                  <span aria-hidden="true">💬</span>
                  <span>{needs > 99 ? "99+" : needs}</span>
                </button>
              ) : null}
              <span onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()} className="inline-flex">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      data-testid={`btn-bot-more-${bot.id}`}
                      aria-label={`${bot.name} 更多操作`}
                      title="更多操作"
                      onClick={(e) => e.stopPropagation()}
                      className="inline-flex size-6 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-white/10 hover:text-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 data-[state=open]:bg-white/10 data-[state=open]:text-slate-100"
                    >
                      <MoreHorizontal className="size-3.5" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    data-testid="bot-ctx-menu"
                    data-bot-id={bot.id}
                    align="end"
                    sideOffset={4}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <DropdownMenuItem
                      data-testid="btn-bot-more-pause"
                      onSelect={(e) => {
                        e.preventDefault();
                        void handleTogglePause(bot);
                      }}
                    >
                      {paused ? <Play className="size-4" /> : <Pause className="size-4" />}
                      {paused ? "恢复" : "暂停"}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      data-testid="btn-bot-more-rename"
                      onSelect={() => {
                        window.setTimeout(() => setEditBot(bot), 0);
                      }}
                    >
                      <Pencil className="size-4" />
                      重命名
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      data-testid="btn-bot-more-delete"
                      className="text-rose-300 focus:bg-rose-500/15 focus:text-rose-100 [&_svg]:text-rose-300"
                      onSelect={() => {
                        window.setTimeout(() => setDeleteTarget(bot), 0);
                      }}
                    >
                      <Trash2 className="size-4" />
                      删除
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </span>
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderChatRow = (row: any, key: string) => {
    const { bot, chat } = resolveChat(row);
    if (!chat) return null;
    const botId = bot?.id || String(row?.botId || "");
    const active = selChatId === chat.id;
    const home = chatIsHome(chat);
    const unread = chatUnread(chat);
    return (
      <div key={key} className="ml-[26px] border-l border-[rgba(148,178,255,0.10)] pl-1.5">
        <div
          role="button"
          tabIndex={0}
          data-testid={`bot-chat-${chat.id}`}
          data-id={chat.id}
          data-chat-id={chat.id}
          data-bot-id={botId}
          data-home={home ? "1" : "0"}
          data-unread={unread > 0 ? "1" : "0"}
          data-active={active ? "1" : "0"}
          aria-current={active ? "true" : undefined}
          onClick={() => botId && handleSelectChat(botId, chat.id)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              if (botId) handleSelectChat(botId, chat.id);
            }
          }}
          className={cn(
            "flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border-l-2 px-2 text-[12.5px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-cyan-400/60",
            active
              ? "border-cyan-400 bg-cyan-400/[0.10] text-cyan-50"
              : "border-transparent text-slate-300 hover:bg-white/[0.04] hover:text-slate-100",
          )}
          title={chat.title || "聊天"}
        >
          {home ? (
            <House className={cn("size-3.5 shrink-0", active ? "text-cyan-300" : "text-slate-400")} aria-label="主聊天" />
          ) : (
            <MessageSquare className={cn("size-3.5 shrink-0", active ? "text-cyan-300" : "text-slate-400")} aria-hidden="true" />
          )}
          <span
            className={cn(
              "min-w-0 flex-1 truncate",
              home || unread > 0 || active ? "font-semibold" : "font-normal",
            )}
          >
            {chat.title || "新聊天"}
          </span>
          {unread > 0 ? (
            <span
              data-testid={`bot-chat-unread-${chat.id}`}
              data-count={unread}
              aria-label={`${unread} 条未读`}
              title={`${unread} 条未读`}
              className="inline-flex h-4 min-w-[16px] shrink-0 items-center justify-center rounded-full bg-cyan-400 px-1 text-[10px] font-bold leading-none text-[#03131a]"
            >
              {unread > 99 ? "99+" : unread}
            </span>
          ) : (
            <span
              data-testid={`bot-chat-time-${chat.id}`}
              className="shrink-0 whitespace-nowrap text-[10px] tabular-nums text-slate-500"
              title={chat.lastActivityAt ? formatDateTime(chat.lastActivityAt) : undefined}
            >
              {chat.lastActivityAt ? formatRelativeTime(chat.lastActivityAt) : ""}
            </span>
          )}
        </div>
      </div>
    );
  };

  const renderAddChatRow = (row: any, key: string) => {
    const botId = sampleBotId(row);
    if (!botId) return null;
    return (
      <div key={key} className="ml-[26px] border-l border-[rgba(148,178,255,0.10)] pl-1.5">
        <button
          type="button"
          data-testid={`btn-bot-new-chat-${botId}`}
          onClick={(e) => {
            e.stopPropagation();
            void handleNewChat(botId);
          }}
          className="flex h-7 w-full items-center gap-1.5 rounded-lg px-2 text-left text-[12px] text-slate-500 transition-colors hover:bg-white/[0.04] hover:text-cyan-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
          aria-label="新建聊天"
          title="新建聊天"
        >
          <Plus className="size-3" />
          新聊天
        </button>
      </div>
    );
  };

  function sampleBotId(row: any): string {
    const direct = row?.botId || row?.bot?.id || row?.data?.botId;
    if (typeof direct === "string" && direct) return direct;
    const ids = rowIds(row);
    for (const id of ids) {
      if (bots.some((b) => b.id === id)) return id;
    }
    return ids[0] || "";
  }

  const renderWorkspaceRow = (row: any, key: string) => {
    const { ws, project } = resolveWorkspace(row);
    if (!ws) return null;
    const active = selWsId === ws.id;
    const st = wsStatus(ws);
    const err = (ws as any).error as { code: string; message?: string; at?: string } | null | undefined;
    const prj: any = project || projects.find((p) => p.id === ws.projectId) || null;
    const abbr = prj?.abbr || (ws as any).projectAbbr || abbrOf(prj?.name || ws.name);
    const color = (ws as any).color || prj?.color || colorForHost(prj?.name || ws.name || ws.id);
    const hostName = hostNameOf(ws);
    const workers = Number((ws as any).activeDispatches || 0);
    const hostId = String((ws as any).hostId || "");

    return (
      <div key={key} className="ml-[26px] border-l border-[rgba(148,178,255,0.10)] pl-1.5">
        <div
          role="button"
          tabIndex={0}
          data-testid={`bot-ws-${ws.id}`}
          data-id={ws.id}
          data-active={active ? "1" : "0"}
          data-host-id={hostId}
          data-status={st}
          data-activity={st}
          aria-current={active ? "true" : undefined}
          onClick={() => handleSelectWorkspace(ws.id)}
          onDoubleClick={() => {
            if (hostId && onOpenHost) onOpenHost(hostId);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              handleSelectWorkspace(ws.id);
            }
          }}
          className={cn(
            "flex cursor-pointer flex-col rounded-lg border-l-2 px-1.5 py-0.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-cyan-400/60",
            active
              ? "border-cyan-400 bg-cyan-400/[0.10]"
              : "border-transparent hover:bg-white/[0.04]",
          )}
        >
          <div className="flex min-h-[26px] items-center gap-1.5">
            <span
              data-testid={`bot-ws-dot-${ws.id}`}
              data-status={st}
              aria-label={st === "working" ? "运行中" : st === "error" ? "错误" : st === "offline" ? "离线" : "空闲"}
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                st === "working" && "bg-emerald-400 animate-pulse motion-reduce:animate-none",
                st === "error" && "bg-rose-400 shadow-[0_0_6px_rgba(251,113,133,0.7)]",
                st === "offline" && "bg-slate-500",
                st === "idle" && "bg-slate-600",
              )}
            />
            <span
              data-testid={`bot-ws-name-${ws.id}`}
              title={ws.name}
              className={cn(
                "min-w-0 flex-1 truncate text-[12.5px] leading-5",
                active ? "font-medium text-cyan-50" : st === "offline" ? "text-slate-500" : "text-slate-200",
              )}
            >
              {ws.name}
            </span>
            {workers > 0 ? (
              <span className="flex shrink-0 items-center gap-0.5" aria-label={`${workers} 个 worker 运行中`} title={`${workers} 个 worker 运行中`}>
                {Array.from({ length: Math.min(workers, 4) }).map((_, i) => (
                  <span
                    key={i}
                    data-testid={`bot-ws-worker-${ws.id}-${i}`}
                    className="size-1.5 rounded-full bg-amber-300 shadow-[0_0_6px_rgba(251,191,36,0.8)] animate-pulse motion-reduce:animate-none"
                  />
                ))}
                {workers > 4 ? <span className="text-[9.5px] leading-none text-amber-300/80">+{workers - 4}</span> : null}
              </span>
            ) : null}
            <AbbrBadge
              testId={`bot-ws-abbr-${ws.id}`}
              abbr={abbr}
              color={color}
              error={Boolean(err) || st === "error"}
              title={`项目 · ${prj?.name || abbr}`}
            />
          </div>
          <div className="flex min-w-0 items-center gap-1.5 pl-3">
            <span
              data-testid={`bot-ws-host-${ws.id}`}
              title={hostId ? `主机：${hostName}` : "本机工作区"}
              className="inline-flex max-w-full shrink-0 items-center truncate rounded border border-[rgba(148,178,255,0.14)] bg-white/[0.03] px-1 py-px font-mono text-[10px] leading-4 text-slate-400"
            >
              <span className="truncate">{hostName}</span>
            </span>
            {st === "offline" ? <span className="truncate text-[10.5px] text-slate-500">离线</span> : null}
          </div>
          {err ? (
            <button
              type="button"
              data-testid={`bot-ws-error-${ws.id}`}
              data-code={err.code || "error"}
              title={err.message || errLabel(err.code, err.message)}
              onClick={(e) => {
                e.stopPropagation();
                setErrorWs(ws);
              }}
              className="mt-0.5 flex items-center gap-1 self-start rounded px-1 text-[11px] leading-4 text-rose-300 transition-colors hover:bg-rose-500/10 hover:text-rose-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
            >
              <CircleAlert className="size-3 shrink-0" />
              <span className="truncate">{errLabel(err.code, err.message)}</span>
            </button>
          ) : null}
        </div>
      </div>
    );
  };

  const renderProjectRow = (row: any, key: string) => {
    const project = resolveProject(row);
    if (!project) return null;
    const expanded = !collapsedProjects[project.id];
    const wsCount = (project.workspaces || []).length;
    const abbr = project.abbr || abbrOf(project.name);
    const color = project.color || colorForHost(project.name || project.id);
    return (
      <React.Fragment key={key}>
        <button
          type="button"
          data-testid={`bot-project-${project.id}`}
          data-id={project.id}
          data-expanded={expanded ? "1" : "0"}
          aria-expanded={expanded}
          onClick={() => toggleCollapsedProject(project.id)}
          className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors hover:bg-white/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
          title={project.name}
        >
          <ChevronRight className={cn("size-3.5 shrink-0 text-slate-500 transition-transform duration-150", expanded && "rotate-90")} />
          <AbbrBadge testId={`bot-project-abbr-${project.id}`} abbr={abbr} color={color} title={`项目 · ${project.name}`} />
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-slate-200">{project.name}</span>
          <span className="shrink-0 text-[11px] tabular-nums text-slate-500">{wsCount}</span>
          <span
            role="button"
            tabIndex={0}
            data-testid={`btn-project-ws-new-${project.id}`}
            aria-label={`为项目 ${project.name} 新建工作区`}
            title="新建工作区"
            onClick={(e) => {
              e.stopPropagation();
              onNewWorkspace?.(project.id);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                e.stopPropagation();
                onNewWorkspace?.(project.id);
              }
            }}
            className="inline-flex size-5 shrink-0 items-center justify-center rounded text-slate-500 transition-colors hover:bg-cyan-400/10 hover:text-cyan-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
          >
            <Plus className="size-3.5" />
          </span>
        </button>
        {expanded && wsCount === 0 ? (
          <div className="ml-[26px] flex items-center justify-between gap-2 border-l border-[rgba(148,178,255,0.10)] py-0.5 pl-3 pr-2 text-[11.5px] text-slate-600">
            <span>暂无工作区</span>
            <button
              type="button"
              data-testid={`btn-project-ws-new-empty-${project.id}`}
              onClick={(e) => {
                e.stopPropagation();
                onNewWorkspace?.(project.id);
              }}
              className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[11px] text-cyan-300/85 transition-colors hover:bg-cyan-400/10 hover:text-cyan-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
              aria-label={`为项目 ${project.name} 新建工作区`}
            >
              <Plus className="size-3" />
              工作区
            </button>
          </div>
        ) : null}
      </React.Fragment>
    );
  };

  const renderProjectWsRow = (row: any, key: string) => {
    const { ws, project: foundPrj } = resolveWorkspace(row);
    if (!ws) return null;
    const project = foundPrj || projects.find((p) => p.id === ws.projectId) || null;
    const active = selWsId === ws.id;
    const st = wsStatus(ws);
    const err = (ws as any).error as { code: string; message?: string } | null | undefined;
    const hostId = String((ws as any).hostId || "");
    const offline = st === "offline" || Boolean((ws as any).hostOfflineLabel);
    const hostOnline = hostId ? !offline : true;
    const home = Boolean((ws as any).isHome || (ws as any).home);
    const abbr = project?.abbr || (ws as any).projectAbbr || abbrOf(project?.name || ws.name);
    const color = (ws as any).color || project?.color || colorForHost(project?.name || ws.name || ws.id);
    const boundBot = bots.find((b) => (b.workspaces || []).some((w: any) => w.id === ws.id)) || null;
    const hostName = hostNameOf(ws);
    const offlineLabel = (ws as any).hostOfflineLabel || "离线";
    const timeText = st === "offline" ? offlineLabel : ws.lastActivityAt ? formatRelativeTime(ws.lastActivityAt) : "";
    return (
      <div key={key} className="ml-[14px] border-l border-[rgba(148,178,255,0.10)] pl-1.5">
        <div
          role="button"
          tabIndex={0}
          data-testid={`bot-project-ws-${ws.id}`}
          data-id={ws.id}
          data-home={home ? "1" : "0"}
          data-host-online={hostOnline ? "1" : "0"}
          data-activity={st}
          data-status={st}
          data-active={active ? "1" : "0"}
          aria-current={active ? "true" : undefined}
          onClick={() => handleSelectWorkspace(ws.id)}
          onDoubleClick={() => {
            if (hostId && onOpenHost) onOpenHost(hostId);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              handleSelectWorkspace(ws.id);
            }
          }}
          className={cn(
            "flex cursor-pointer flex-col gap-0.5 rounded-lg border-l-2 px-1.5 py-1 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-cyan-400/60",
            active ? "border-cyan-400 bg-cyan-400/[0.10]" : "border-transparent hover:bg-white/[0.04]",
          )}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              data-testid={`bot-project-ws-dot-${ws.id}`}
              data-status={st}
              aria-label={st === "working" ? "运行中" : st === "error" ? "错误" : st === "offline" ? "离线" : "空闲"}
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                st === "working" && "bg-emerald-400 animate-pulse motion-reduce:animate-none",
                st === "error" && "bg-rose-400 shadow-[0_0_6px_rgba(251,113,133,0.7)]",
                st === "offline" && "bg-slate-500",
                st === "idle" && "bg-slate-600",
              )}
            />
            {home ? <House className="size-3 shrink-0 text-slate-400" aria-label="主工作区" /> : null}
            <AbbrBadge
              testId={`bot-project-ws-abbr-${ws.id}`}
              abbr={abbr}
              color={color}
              error={Boolean(err) || st === "error"}
              title={`项目 · ${project?.name || abbr}`}
            />
            <span
              data-testid={`bot-project-ws-name-${ws.id}`}
              title={ws.name}
              className={cn("min-w-0 flex-1 truncate text-[12.5px] leading-5", active ? "font-medium text-cyan-50" : "text-slate-200")}
            >
              {ws.name}
            </span>
            {timeText ? (
              <span
                data-testid={`bot-project-ws-time-${ws.id}`}
                className="shrink-0 whitespace-nowrap text-[10px] tabular-nums text-slate-500"
                title={ws.lastActivityAt ? formatDateTime(ws.lastActivityAt) : timeText}
              >
                {timeText}
              </span>
            ) : null}
            {boundBot ? (
              <span
                data-testid={`bot-project-ws-plug-${ws.id}`}
                title={`已绑定 Bot：${boundBot.name}`}
                aria-label={`已绑定 Bot：${boundBot.name}`}
                className="inline-flex shrink-0 items-center text-cyan-300/80"
              >
                <Plug className="size-3" />
              </span>
            ) : null}
          </div>
          <div className="flex min-w-0 items-center gap-1.5 pl-3">
            <span
              data-testid={`bot-project-ws-host-${ws.id}`}
              data-online={hostOnline ? "1" : "0"}
              title={hostId ? `主机：${hostName}${offline ? `（${offlineLabel}）` : ""}` : "本机工作区"}
              className={cn(
                "inline-flex max-w-full shrink-0 items-center gap-1 rounded border px-1 py-px font-mono text-[10px] leading-4",
                offline
                  ? "border-rose-400/25 bg-rose-500/[0.06] text-rose-300/80"
                  : "border-[rgba(148,178,255,0.14)] bg-white/[0.03] text-slate-400",
              )}
            >
              {offline ? <WifiOff className="size-2.5 shrink-0" /> : <span className="size-1.5 shrink-0 rounded-full bg-emerald-400/80" />}
              <span className="truncate">{hostName}</span>
            </span>
            {err ? (
              <button
                type="button"
                data-testid={`bot-project-ws-error-${ws.id}`}
                data-code={err.code || "error"}
                title={err.message || errLabel(err.code, err.message)}
                onClick={(e) => {
                  e.stopPropagation();
                  setErrorWs(ws);
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded px-1 text-[10.5px] leading-4 text-rose-300 hover:bg-rose-500/10 hover:text-rose-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
              >
                <CircleAlert className="size-3 shrink-0" />
                <span className="truncate">{errLabel(err.code, err.message)}</span>
                <span className="sr-only">点击查看错误详情</span>
              </button>
            ) : null}
          </div>
        </div>
      </div>
    );
  };

  const renderRow = (row: any, idx: number) => {
    const ids = rowIds(row);
    const key = `${row.kind || "row"}:${ids.join("|") || idx}`;
    switch (row.kind) {
      case "bot":
        return renderBotRow(row, key);
      case "chat":
        return renderChatRow(row, key);
      case "workspace":
        return renderWorkspaceRow(row, key);
      case "add-chat":
        return renderAddChatRow(row, key);
      case "project":
        return renderProjectRow(row, key);
      case "project-ws":
        return renderProjectWsRow(row, key);
      default:
        return null;
    }
  };

  /* ------------------------------ 空 / 加载 / 错误态 ------------------------------ */
  const hasSnapshot = Boolean(snapshot);
  const showLoading = !hasSnapshot && (conn === "idle" || conn === "connecting" || (!state?.error && conn !== "offline" && conn !== "disabled"));
  const showFatalError = !hasSnapshot && !showLoading;
  const hasQuery = queryInput.trim().length > 0 || query.length > 0;
  const noContent = contentRows.length === 0;
  const showNoMatch = hasSnapshot && noContent && Boolean(query);
  const showFilterEmpty = hasSnapshot && noContent && !query && filter !== "all";
  const showRailEmpty = hasSnapshot && bots.length === 0 && !query && filter === "all";

  const errorText = state?.error ? String(state.error) : conn === "disabled" ? "Bots 插件已禁用，请在插件管理中启用" : "无法连接 Bots 服务";

  const handleRetry = () => {
    void act("refreshWenyu", true).catch(() => {});
  };

  const resetFilter = () => setFilterPref("all");

  const connInfo = (() => {
    switch (conn) {
      case "live":
        return { dot: "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]", text: "实时", tone: "text-slate-400" };
      case "polling":
        return { dot: "bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.8)]", text: "轮询", tone: "text-amber-300/90" };
      case "offline":
        return { dot: "bg-rose-400 shadow-[0_0_8px_rgba(251,113,133,0.8)]", text: "离线", tone: "text-rose-300/90" };
      case "disabled":
        return { dot: "bg-slate-500", text: "已禁用", tone: "text-slate-500" };
      case "restoring":
        return { dot: "bg-amber-400", text: "恢复中", tone: "text-amber-300/90" };
      default:
        return { dot: "bg-amber-400/80 animate-pulse motion-reduce:animate-none", text: "连接中", tone: "text-slate-500" };
    }
  })();

  return (
    <aside
      data-testid="bots-rail"
      data-drawer={drawer ? "1" : "0"}
      aria-label="Bots 与项目"
      style={{ width: drawer ? "min(320px, 88vw)" : `${width}px` }}
      className={cn(
        "flex h-full min-h-0 shrink-0 flex-col border-r border-[rgba(148,178,255,0.10)] bg-[#070c1a]/85 text-slate-200 backdrop-blur-xl",
        drawer && "shadow-[24px_0_60px_-24px_rgba(0,0,0,0.8)]",
      )}
    >
      {/* 头部 */}
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-white/[0.06] px-3">
        <div className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-cyan-400/25 bg-cyan-400/10 text-cyan-300">
          <BotIcon className="size-4" />
        </div>
        <div className="flex min-w-0 items-baseline gap-1.5">
          <h2 className="text-sm font-semibold tracking-tight text-slate-100">Bots</h2>
          <span data-testid="bots-count" className="text-[11px] tabular-nums text-slate-500" title={`共 ${totalCount} 个 Bot`}>
            {totalCount}
          </span>
        </div>
        <div className="min-w-0 flex-1" />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid="btn-bot-settings"
          onClick={() => void act("openSettings").catch(() => {})}
          title="Bots 设置"
          aria-label="Bots 设置"
          className="size-8 shrink-0 text-slate-400 hover:text-slate-100"
        >
          <Settings className="size-4" />
        </Button>
        <Button
          type="button"
          variant="default"
          size="sm"
          data-testid="btn-bot-new"
          onClick={() => onNewBot?.()}
          title="新建 Bot"
          aria-label="新建 Bot"
          className="h-8 shrink-0 gap-1 px-2.5 text-xs"
        >
          <Plus className="size-3.5" />
          <span className="hidden min-[380px]:inline">新建</span>
        </Button>
        {drawer && onClose ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="btn-bots-rail-close"
            onClick={onClose}
            title="关闭左栏"
            aria-label="关闭左栏"
            className="size-8 shrink-0 text-slate-400 hover:text-slate-100"
          >
            <X className="size-4" />
          </Button>
        ) : null}
      </div>

      {/* 搜索 */}
      <div className="shrink-0 px-3 pb-2 pt-2.5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" aria-hidden="true" />
          <Input
            ref={searchRef}
            data-testid="bots-search"
            type="search"
            value={queryInput}
            onChange={(e) => setQueryInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                clearSearch();
              }
            }}
            placeholder="搜索 bots / 聊天 / 工作区…"
            aria-label="搜索 bots、聊天、工作区与项目"
            autoComplete="off"
            spellCheck={false}
            className="h-8 rounded-xl bg-[#070c1a]/70 pl-8 pr-8 text-[12.5px] [&::-webkit-search-cancel-button]:hidden"
          />
          {queryInput ? (
            <button
              type="button"
              data-testid="btn-bots-search-clear"
              onClick={clearSearch}
              aria-label="清空搜索"
              title="清空搜索 (Esc)"
              className="absolute right-1.5 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-white/10 hover:text-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
            >
              <X className="size-3.5" />
            </button>
          ) : (
            <span className="kbd pointer-events-none absolute right-2 top-1/2 hidden -translate-y-1/2 text-[10px] min-[380px]:inline-flex">/</span>
          )}
        </div>
      </div>

      {/* 过滤 chips */}
      <div className="scrollbar-thin flex shrink-0 items-center gap-1.5 overflow-x-auto px-3 pb-2">
        {(
          [
            { key: "all", testId: "bots-filter-all", label: "全部" },
            { key: "needs", testId: "bots-filter-needs", label: "待你", count: Number(counts.needsYou ?? 0) },
            { key: "working", testId: "bots-filter-working", label: "运行中", count: Number(counts.working ?? 0) },
          ] as { key: FilterKey; testId: string; label: string; count?: number }[]
        ).map((c) => {
          const on = filter === c.key;
          return (
            <button
              key={c.key}
              type="button"
              data-testid={c.testId}
              data-active={on ? "1" : "0"}
              aria-pressed={on}
              onClick={() => setFilterPref(c.key)}
              className={cn(
                "inline-flex h-6 shrink-0 items-center gap-1 rounded-full border px-2.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60",
                on
                  ? "border-cyan-400/40 bg-cyan-400/12 text-cyan-100 shadow-[0_0_18px_-10px_rgba(34,211,238,0.8)]"
                  : "border-[rgba(148,178,255,0.12)] bg-white/[0.02] text-slate-400 hover:bg-white/[0.05] hover:text-slate-200",
              )}
              aria-label={c.key === "needs" ? `待你处理 ${counts.needsYou ?? 0}` : c.key === "working" ? `运行中 ${counts.working ?? 0}` : "全部"}
            >
              {c.label}
              {c.key === "needs" ? (
                <span
                  data-testid="bots-filter-count"
                  data-count={counts.needsYou ?? 0}
                  className={cn(
                    "inline-flex h-4 min-w-[16px] items-center justify-center rounded-full px-1 text-[10px] font-bold leading-none",
                    (counts.needsYou ?? 0) > 0 ? "bg-amber-400 text-[#1a1204]" : "bg-white/10 text-slate-400",
                  )}
                >
                  {(counts.needsYou ?? 0) > 99 ? "99+" : counts.needsYou ?? 0}
                </span>
              ) : c.key === "working" && (c.count ?? 0) > 0 ? (
                <span data-testid="bots-filter-working-count" className="text-[10px] tabular-nums text-emerald-300/90">
                  {c.count}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      {/* 待你处理汇总 */}
      {(counts.needsYou ?? 0) > 0 ? (
        <div className="shrink-0 px-3 pb-2">
          <button
            type="button"
            data-testid="bots-needs-summary"
            data-count={counts.needsYou}
            aria-live="polite"
            onClick={() => {
              void act("openNeeds")
                .catch(() => {})
                .finally(() => fireSelected());
            }}
            className="flex w-full items-center gap-1.5 rounded-xl border border-amber-400/30 bg-amber-500/10 px-2.5 py-1.5 text-left text-[12px] font-medium text-amber-200 transition-colors hover:bg-amber-500/16 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
            title="查看所有待你处理的事项"
          >
            <span aria-hidden="true">⚠</span>
            <span className="min-w-0 flex-1 truncate">{counts.needsYou} 项待你处理</span>
            <ChevronRight className="size-3.5 shrink-0 opacity-70" />
          </button>
        </div>
      ) : null}

      {/* 滚动列表 */}
      <div ref={scrollRef} className="scrollbar-thin relative min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {showLoading ? (
          <div data-testid="bots-rail-loading" aria-busy="true" aria-label="正在加载 Bots" className="space-y-1.5 px-1 pt-1">
            {Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="flex items-center gap-2.5 rounded-xl px-2 py-2">
                <div className="skeleton size-9 shrink-0 rounded-full" />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="skeleton h-3 w-1/3 rounded" />
                  <div className="skeleton h-2.5 w-2/3 rounded" />
                </div>
                <div className="skeleton h-2.5 w-8 rounded" />
              </div>
            ))}
          </div>
        ) : null}

        {showFatalError ? (
          <div
            data-testid="bots-rail-error"
            role="alert"
            className="mx-1 mt-2 flex flex-col items-center gap-2.5 rounded-xl border border-rose-400/25 bg-rose-500/[0.06] px-3 py-6 text-center"
          >
            <div className="flex size-10 items-center justify-center rounded-xl border border-rose-400/30 bg-rose-500/15 text-rose-300">
              <AlertCircle className="size-5" />
            </div>
            <div className="text-[13px] font-semibold text-slate-100">加载失败</div>
            <div className="max-w-full break-words text-[11.5px] leading-relaxed text-rose-200/80">{errorText}</div>
            <Button type="button" size="sm" variant="secondary" data-testid="btn-bots-retry" onClick={handleRetry} className="h-8 gap-1.5 text-xs">
              <RefreshCw className="size-3.5" />
              重试
            </Button>
          </div>
        ) : null}

        {hasSnapshot ? (
          <>
            {conn === "disabled" ? (
              <div
                data-testid="bots-rail-disabled"
                role="status"
                className="mx-1 mb-2 flex items-center gap-2 rounded-lg border border-amber-400/25 bg-amber-500/[0.08] px-2 py-1.5 text-[11px] text-amber-200"
              >
                <AlertCircle className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 break-words">Bots 插件已禁用，请在插件管理中启用后重试。</span>
              </div>
            ) : null}

            {state?.error && !showFatalError && conn !== "disabled" && conn !== "restoring" ? (
              <div
                data-testid="bots-rail-error"
                role="alert"
                className="mx-1 mb-2 flex items-center gap-2 rounded-lg border border-rose-400/25 bg-rose-500/[0.06] px-2 py-1.5 text-[11px] text-rose-200"
              >
                <AlertCircle className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate" title={String(state.error)}>
                  刷新失败：{String(state.error)}
                </span>
                <button
                  type="button"
                  data-testid="btn-bots-retry"
                  onClick={handleRetry}
                  className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-cyan-200 hover:bg-cyan-400/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
                >
                  重试
                </button>
              </div>
            ) : null}

            {showNoMatch ? (
              <div data-testid="bots-no-match" className="flex flex-col items-center gap-2 px-4 py-10 text-center">
                <div className="flex size-10 items-center justify-center rounded-xl border border-[rgba(148,178,255,0.14)] bg-white/[0.03] text-slate-400">
                  <Search className="size-5" />
                </div>
                <div className="text-[13px] font-medium text-slate-200">没有匹配的 Bot / 项目</div>
                <div className="text-[11.5px] text-slate-500">换个关键词试试，或清空搜索查看全部。</div>
                <Button type="button" size="sm" variant="outline" data-testid="btn-bots-no-match-clear" onClick={clearSearch} className="mt-1 h-7 text-xs">
                  清空搜索
                </Button>
              </div>
            ) : null}

            {showFilterEmpty ? (
              <div data-testid="bots-filter-empty" className="flex flex-col items-center gap-2 px-4 py-10 text-center">
                <div className="flex size-10 items-center justify-center rounded-xl border border-[rgba(148,178,255,0.14)] bg-white/[0.03] text-slate-400">
                  <BotIcon className="size-5" />
                </div>
                <div className="text-[13px] font-medium text-slate-200">
                  {filter === "needs" ? "没有等待你处理的 Bot" : "当前没有运行中的 Bot"}
                </div>
                <Button type="button" size="sm" variant="outline" data-testid="btn-bots-filter-reset" onClick={resetFilter} className="mt-1 h-7 text-xs">
                  查看全部
                </Button>
              </div>
            ) : null}

            {!showNoMatch && !showFilterEmpty ? (
              <>
                {win.topPad > 0 ? <div style={{ height: win.topPad }} aria-hidden="true" /> : null}

                {/* Bots 区 */}
                <section data-testid="bots-section-bots" aria-label="Bots" className="mb-2">
                  <div className="flex h-7 items-center gap-2 px-2">
                    <span className="text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-500">Bots</span>
                    {totalCount > 0 ? <span className="text-[10px] tabular-nums text-slate-600">{totalCount}</span> : null}
                    <div className="h-px min-w-0 flex-1 bg-[rgba(148,178,255,0.08)]" />
                  </div>

                  {showRailEmpty ? (
                    <div data-testid="bots-rail-empty">
                      <EmptyState
                        compact
                        icon={<BotIcon />}
                        title="还没有 Bot"
                        description="新建一个 Bot，开始对话并自动分派任务。"
                        action={
                          <Button type="button" size="sm" data-testid="btn-bot-empty-new" onClick={() => onNewBot?.()} className="h-8 gap-1.5 text-xs">
                            <Plus className="size-3.5" />
                            新建 Bot
                          </Button>
                        }
                      />
                    </div>
                  ) : (
                    <div className="flex flex-col gap-1" role="group" aria-label="Bot 列表">
                      {botSlice.map((row, idx) => renderRow(row, idx))}
                    </div>
                  )}
                </section>

                {/* 项目区 */}
                <section data-testid="bots-section-projects" aria-label="项目">
                  <div className="flex h-8 items-center gap-2 px-2">
                    <span className="text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-500">项目</span>
                    {projects.length > 0 ? <span className="text-[10px] tabular-nums text-slate-600">{projects.length}</span> : null}
                    <div className="h-px min-w-0 flex-1 bg-[rgba(148,178,255,0.08)]" />
                    <button
                      type="button"
                      data-testid="btn-project-new"
                      onClick={() => onNewProject?.()}
                      aria-label="新建项目"
                      title="新建项目"
                      className="inline-flex size-6 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-white/10 hover:text-cyan-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
                    >
                      <Plus className="size-3.5" />
                    </button>
                  </div>
                  {projectSlice.length === 0 ? (
                    <div className="px-3 py-2 text-[11.5px] text-slate-600">暂无项目</div>
                  ) : (
                    <div className="flex flex-col gap-0.5" role="group" aria-label="项目列表">
                      {projectSlice.map((row, idx) => renderRow(row, idx))}
                    </div>
                  )}
                </section>

                {win.bottomPad > 0 ? <div style={{ height: win.bottomPad }} aria-hidden="true" /> : null}
              </>
            ) : null}
          </>
        ) : null}
      </div>

      {/* 底栏连接指示 */}
      <div className="flex h-8 shrink-0 items-center gap-2 border-t border-white/[0.06] px-3 text-[10.5px] text-slate-500">
        <span data-testid="bots-conn-indicator" data-state={conn} className={cn("inline-flex items-center gap-1.5", connInfo.tone)} title={`连接状态：${conn}`}>
          <span className={cn("size-1.5 rounded-full", connInfo.dot)} />
          {connInfo.text}
        </span>
        {state?.stale && conn !== "restoring" && conn !== "polling" && conn !== "offline" ? (
          <span className="text-amber-300/80">数据可能过期</span>
        ) : null}
        <span className="min-w-0 flex-1" />
        <span className="tabular-nums text-slate-600" title="事件序号">
          #{Number(state?.seq || 0)}
        </span>
      </div>

      {/* 行级对话框 */}
      <BotDialog open={Boolean(editBot)} onOpenChange={(o) => !o && setEditBot(null)} bot={editBot} />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(o) => !o && setDeleteTarget(null)}
        title={`删除 Bot「${deleteTarget?.name || ""}」？`}
        description="该 Bot 将被归档，其聊天与工作区绑定不再显示在左栏。此操作不可撤销。"
        confirmText="删除 Bot"
        destructive
        onConfirm={handleDeleteBot}
      />

      <WorkspaceErrorDialog open={Boolean(errorWs)} onOpenChange={(o) => !o && setErrorWs(null)} ws={errorWs} />
    </aside>
  );
}

export default BotsLeftPane;
