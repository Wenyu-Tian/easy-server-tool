"use client";

import * as React from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FolderKanban,
  FolderOpen,
  GitBranch,
  Loader2,
  RefreshCw,
  RotateCcw,
  Server,
  SquareTerminal,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useWenyuState, retryWorkspaceDelete, bindWorkspace, unbindWorkspace, retryTask } from "@/lib/panels/wenyubots/store";
import { getRun, getRuns, getWorkspaces, cancelTask } from "@/lib/panels/wenyubots/api";
import type { BotNode, DispatchView, TaskView, WorkspaceBrief } from "@/lib/panels/wenyubots/types";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { errorMessage } from "@/lib/api";
import { cn, formatDateTime } from "@/lib/utils";

export interface WorkspaceViewProps {
  onOpenHost?: (hostId: string) => void;
  onNavigate?: (view: string) => void;
}

interface WorkspaceTaskRow {
  task: TaskView;
  /** 该任务在本工作区内的最新派发（用于展示日志/状态） */
  dispatch: DispatchView | null;
}

const TASK_LOG_TAIL_LIMIT = 64 * 1024;

function projectInitials(name: string | undefined | null): string {
  const text = (name || "").trim();
  if (!text) return "WS";
  if (/[\u4e00-\u9fff]/.test(text)) return text.slice(0, 1);
  const parts = text.split(/[\s_-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return text.slice(0, 2).toUpperCase();
}

function findWorkspace(
  snapshot: { bots?: BotNode[]; projects?: { id: string; name: string; abbr: string; color?: string; workspaces: WorkspaceBrief[] }[] } | null,
  wsId: string,
): { ws: WorkspaceBrief; projectName: string; projectAbbr: string; projectColor?: string } | null {
  if (!snapshot) return null;
  for (const proj of snapshot.projects ?? []) {
    const ws = (proj.workspaces ?? []).find((w) => w.id === wsId);
    if (ws) {
      return {
        ws,
        projectName: proj.name,
        projectAbbr: proj.abbr || ws.projectAbbr || projectInitials(proj.name),
        projectColor: proj.color || ws.color,
      };
    }
  }
  for (const bot of snapshot.bots ?? []) {
    const ws = (bot.workspaces ?? []).find((w) => w.id === wsId);
    if (ws) {
      const proj = (snapshot.projects ?? []).find((p) => p.id === ws.projectId);
      return {
        ws,
        projectName: proj?.name || "",
        projectAbbr: proj?.abbr || ws.projectAbbr || projectInitials(proj?.name || ws.name),
        projectColor: proj?.color || ws.color,
      };
    }
  }
  return null;
}

function statusPill(ws: WorkspaceBrief): { label: string; className: string; dot: string } {
  const status = ws.status as string;
  if (status === "delete_failed" || ws.error) {
    return { label: "删除失败", className: "border-rose-400/40 bg-rose-500/15 text-rose-200", dot: "bg-rose-400" };
  }
  if (status === "offline") {
    return { label: "离线", className: "border-slate-500/40 bg-slate-500/15 text-slate-300", dot: "bg-slate-400" };
  }
  if (status === "working" || (status === "active" && (ws.activeDispatches ?? 0) > 0)) {
    return { label: "运行中", className: "border-emerald-400/40 bg-emerald-500/15 text-emerald-200", dot: "bg-emerald-400" };
  }
  if (status === "active") {
    return { label: "活跃", className: "border-emerald-400/30 bg-emerald-400/10 text-emerald-300", dot: "bg-emerald-400" };
  }
  if (status === "deleting") {
    return { label: "删除中", className: "border-amber-400/40 bg-amber-500/15 text-amber-200", dot: "bg-amber-400" };
  }
  if (status === "deleted") {
    return { label: "已删除", className: "border-slate-500/40 bg-slate-500/15 text-slate-400", dot: "bg-slate-500" };
  }
  return { label: status || "未知", className: "border-slate-500/40 bg-slate-500/15 text-slate-300", dot: "bg-slate-400" };
}

function taskStatusInfo(status: string | undefined): {
  label: string;
  dot: string;
  text: string;
  spin?: boolean;
  pulse?: boolean;
} {
  switch (status) {
    case "completed":
      return { label: "已完成", dot: "bg-emerald-400", text: "text-emerald-300" };
    case "failed":
      return { label: "失败", dot: "bg-rose-500", text: "text-rose-300" };
    case "dispatched":
    case "running":
    case "starting":
      return { label: status === "dispatched" ? "执行中" : "运行中", dot: "bg-cyan-400", text: "text-cyan-200", spin: true, pulse: true };
    case "ready":
      return { label: "就绪", dot: "bg-amber-400", text: "text-amber-200" };
    case "blocked":
      return { label: "阻塞", dot: "bg-orange-400", text: "text-orange-200" };
    case "pending":
      return { label: "等待中", dot: "bg-slate-500", text: "text-slate-400" };
    case "cancelled":
    case "canceled":
      return { label: "已取消", dot: "bg-slate-500", text: "text-slate-400" };
    default:
      return { label: status || "未知", dot: "bg-slate-500", text: "text-slate-400" };
  }
}

function latestDispatch(dispatches: DispatchView[]): DispatchView | null {
  if (!dispatches.length) return null;
  return [...dispatches].sort((a, b) => (b.attempt ?? 0) - (a.attempt ?? 0))[0] ?? null;
}

function tailLog(log: string | undefined | null): string {
  if (!log) return "";
  if (log.length <= TASK_LOG_TAIL_LIMIT) return log;
  return log.slice(log.length - TASK_LOG_TAIL_LIMIT);
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to legacy fallback */
  }
  try {
    if (typeof document !== "undefined") {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    }
  } catch {
    /* ignore */
  }
  return false;
}

export function WorkspaceView({ onOpenHost, onNavigate }: WorkspaceViewProps = {}) {
  const state = useWenyuState();
  const wsId = state.selection.workspaceId;
  const found = React.useMemo(() => (wsId ? findWorkspace(state.snapshot, wsId) : null), [state.snapshot, wsId]);
  const ws = found?.ws ?? null;

  /* ---------------- 工作区路径/分支补全（sidebar 快照可能不含 path/branch） ---------------- */
  const [detail, setDetail] = React.useState<WorkspaceBrief | null>(null);
  const needDetail = Boolean(ws && !ws.path && !ws.branch && ws.id);
  React.useEffect(() => {
    setDetail(null);
    if (!ws || !needDetail) return;
    let alive = true;
    (async () => {
      try {
        const res = await getWorkspaces();
        if (!alive) return;
        const match = (res.workspaces ?? []).find((w) => w.id === ws.id);
        if (match) setDetail(match);
      } catch {
        /* 详情补全失败时降级展示已有字段 */
      }
    })();
    return () => {
      alive = false;
    };
  }, [ws?.id, needDetail]);

  const mergedWs: WorkspaceBrief | null = ws
    ? {
        ...ws,
        path: ws.path ?? detail?.path,
        branch: ws.branch ?? detail?.branch,
        baseBranch: ws.baseBranch ?? detail?.baseBranch,
        isWorktree: ws.isWorktree ?? detail?.isWorktree,
        hostName: ws.hostName ?? detail?.hostName,
        hostId: ws.hostId ?? detail?.hostId,
        projectAbbr: ws.projectAbbr || detail?.projectAbbr || "",
        color: ws.color ?? detail?.color,
      }
    : null;
  const pathValue = mergedWs?.path || "";
  const branchValue = mergedWs?.branch || "";
  const hostId = mergedWs?.hostId || "";
  const hostLabel = mergedWs?.hostName || (hostId ? mergedWs?.hostOfflineLabel || hostId : "本机");

  const [copied, setCopied] = React.useState<"path" | "cmd" | null>(null);
  const copyTimerRef = React.useRef<number | null>(null);
  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  /* ---------------- 绑定/解绑 ---------------- */
  const snapshotBots = state.snapshot?.bots ?? [];
  const boundBots = React.useMemo(
    () => (ws ? snapshotBots.filter((b) => (b.workspaces ?? []).some((w) => w.id === ws.id)) : []),
    [snapshotBots, ws],
  );
  const boundIds = React.useMemo(() => new Set(boundBots.map((b) => b.id)), [boundBots]);
  const bindableBots = React.useMemo(() => snapshotBots.filter((b) => !boundIds.has(b.id)), [snapshotBots, boundIds]);
  const [bindBotId, setBindBotId] = React.useState("");
  const [bindPending, setBindPending] = React.useState(false);
  const [unbindingId, setUnbindingId] = React.useState<string | null>(null);

  React.useEffect(() => {
    // 当前选中 bot 已被绑定或不在可选列表时重置
    setBindBotId((prev) => (prev && bindableBots.some((b) => b.id === prev) ? prev : ""));
  }, [bindableBots]);

  /* ---------------- 错误卡 / 重试删除 ---------------- */
  const [retryDeleting, setRetryDeleting] = React.useState(false);
  const wsError = mergedWs?.error ?? null;
  const currentWsId = mergedWs?.id ?? "";
  const currentWsStatus = mergedWs?.status ?? "";

  React.useEffect(() => {
    // 切换到其他工作区或删除成功后清空重试状态
    if (retryDeleting && currentWsStatus !== "delete_failed" && !wsError) setRetryDeleting(false);
  }, [retryDeleting, currentWsStatus, wsError]);

  const handleRetryDelete = async () => {
    if (!currentWsId || retryDeleting) return;
    setRetryDeleting(true);
    try {
      const updated = await retryWorkspaceDelete(currentWsId);
      if (updated && (updated as WorkspaceBrief).status === "delete_failed") {
        toast.error("重试删除失败，请检查工作区目录或主机状态");
      } else {
        toast.success("工作区已删除");
      }
    } catch {
      /* store 已 toast 错误 */
    } finally {
      setRetryDeleting(false);
    }
  };

  /* ---------------- 打开终端 / 文件 ---------------- */
  const handleOpenTerminal = async () => {
    if (!mergedWs) return;
    if (hostId) {
      if (onOpenHost) onOpenHost(hostId);
      else window.dispatchEvent(new CustomEvent("nebula:open-host", { detail: { hostId } }));
      toast.success("正在打开主机终端");
      return;
    }
    const cmd = `cd -- '${(pathValue || "").replace(/'/g, `'\\''`)}'`;
    const ok = await copyText(cmd);
    if (ok) {
      toast.success("已复制目录路径，可在终端中粘贴");
      setCopied("cmd");
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(null), 1600);
    } else {
      toast.error("复制失败，请手动复制目录路径");
    }
  };

  const handleOpenFiles = () => {
    if (!mergedWs) return;
    if (hostId) {
      window.dispatchEvent(new CustomEvent("nebula:open-files", { detail: { hostId, path: pathValue } }));
      if (onNavigate) onNavigate("files");
    } else {
      toast.info("本机工作区请在终端中查看");
    }
  };

  /* ---------------- 任务与派发 ---------------- */
  const [taskRows, setTaskRows] = React.useState<WorkspaceTaskRow[]>([]);
  const [tasksLoading, setTasksLoading] = React.useState(false);
  const [tasksError, setTasksError] = React.useState<string | null>(null);
  const [tasksLoaded, setTasksLoaded] = React.useState(false);
  const [expandedTaskId, setExpandedTaskId] = React.useState<string | null>(null);
  const [taskBusyId, setTaskBusyId] = React.useState<string | null>(null);
  const loadSeqRef = React.useRef(0);

  const loadTasks = React.useCallback(async (targetWsId: string, silent = false) => {
    const seq = ++loadSeqRef.current;
    if (!silent) setTasksLoading(true);
    setTasksError(null);
    try {
      const { runs } = await getRuns({ limit: 50 });
      const runList = Array.isArray(runs) ? runs : [];
      const detailList = await Promise.all(
        runList.map(async (r) => {
          try {
            return await getRun(r.id);
          } catch {
            return null;
          }
        }),
      );
      const rows: WorkspaceTaskRow[] = [];
      const seenTask = new Set<string>();
      for (const detailRes of detailList) {
        if (!detailRes) continue;
        const dispatches = Array.isArray(detailRes.dispatches) ? detailRes.dispatches : [];
        const wsDispatches = dispatches.filter((d) => d.workspaceId === targetWsId);
        const byTask = new Map<string, DispatchView[]>();
        for (const d of wsDispatches) {
          const list = byTask.get(d.taskId);
          if (list) list.push(d);
          else byTask.set(d.taskId, [d]);
        }
        for (const task of detailRes.tasks ?? []) {
          const taskWsId = (task as TaskView & { workspaceId?: string }).workspaceId;
          const matched = byTask.get(task.id) ?? [];
          if (taskWsId === targetWsId || matched.length > 0) {
            if (seenTask.has(task.id)) continue;
            seenTask.add(task.id);
            rows.push({ task, dispatch: latestDispatch(matched) });
          }
        }
      }
      if (seq !== loadSeqRef.current) return;
      setTaskRows(rows);
      setTasksLoaded(true);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setTasksError(errorMessage(err));
      setTasksLoaded(true);
    } finally {
      if (seq === loadSeqRef.current) setTasksLoading(false);
    }
  }, []);

  React.useEffect(() => {
    setExpandedTaskId(null);
    setTaskRows([]);
    setTasksLoaded(false);
    setTasksError(null);
    if (!wsId) return;
    void loadTasks(wsId);
  }, [wsId, loadTasks]);

  const handleTaskRetry = async (task: TaskView) => {
    if (!wsId || taskBusyId) return;
    setTaskBusyId(task.id);
    try {
      await retryTask(task.id, { mode: "retry" });
      toast.success("已重新排队任务");
      await loadTasks(wsId, true);
    } catch {
      /* store 已 toast 错误 */
    } finally {
      setTaskBusyId(null);
    }
  };

  const handleTaskCancel = async (task: TaskView) => {
    if (!wsId || taskBusyId) return;
    setTaskBusyId(task.id);
    try {
      await cancelTask(task.id);
      toast.success("已请求取消任务");
      await loadTasks(wsId, true);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setTaskBusyId(null);
    }
  };

  /* ---------------- 未选择 / 找不到工作区 ---------------- */
  if (!wsId || !mergedWs) {
    return (
      <div data-testid="workspace-view" className="scrollbar-thin min-h-0 flex-1 overflow-y-auto p-4">
        <div data-testid="workspace-view-empty" className="rounded-xl border border-[rgba(148,178,255,0.12)] bg-[#070c1a]/60">
          <EmptyState
            icon={<FolderKanban />}
            title="请选择一个工作区"
            description="在左侧 Bot 或项目列表中选择一个工作区，查看路径、绑定 Bot 与任务派发记录"
            compact
          />
        </div>
      </div>
    );
  }

  const pill = statusPill(mergedWs);
  const abbr = found?.projectAbbr || projectInitials(mergedWs.name);
  const color = found?.projectColor || mergedWs.color || "#22d3ee";
  const projectName = found?.projectName || "";
  const canBind = Boolean(bindBotId) && !bindPending;

  const handleBind = async () => {
    if (!wsId || !bindBotId || bindPending) return;
    setBindPending(true);
    try {
      await bindWorkspace(bindBotId, wsId);
      setBindBotId("");
      toast.success("已绑定到 Bot");
    } catch {
      /* store 已 toast 错误 */
    } finally {
      setBindPending(false);
    }
  };

  const handleUnbind = async (botId: string) => {
    if (!wsId || unbindingId) return;
    setUnbindingId(botId);
    try {
      await unbindWorkspace(botId, wsId);
      toast.success("已解除绑定");
    } catch {
      /* store 已 toast 错误 */
    } finally {
      setUnbindingId(null);
    }
  };

  return (
    <div
      data-testid="workspace-view"
      data-workspace-id={mergedWs.id}
      data-host-id={hostId || undefined}
      data-status={mergedWs.status}
      className="scrollbar-thin min-h-0 flex-1 overflow-y-auto p-4 space-y-4"
    >
      {/* Header */}
      <div className="rounded-xl border border-[rgba(148,178,255,0.12)] bg-[#070c1a]/60 p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <span
              className="flex h-8 min-w-[38px] shrink-0 items-center justify-center rounded-lg px-1.5 font-mono text-xs font-semibold tracking-wide"
              style={{ backgroundColor: `${color}24`, color }}
              title={projectName ? `项目 · ${projectName}` : mergedWs.name}
              aria-hidden="true"
            >
              {abbr.slice(0, 2).toUpperCase()}
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="min-w-0 break-words text-[17px] font-semibold tracking-tight text-slate-50">{mergedWs.name}</h1>
                <span
                  data-testid="workspace-status-pill"
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-px text-[11px] font-medium",
                    pill.className,
                  )}
                >
                  <span className={cn("size-1.5 rounded-full", pill.dot)} aria-hidden="true" />
                  {pill.label}
                </span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-400">
                {projectName ? (
                  <span className="inline-flex min-w-0 items-center gap-1">
                    <FolderKanban className="size-3 shrink-0" />
                    <span className="truncate">{projectName}</span>
                  </span>
                ) : null}
                <span className="inline-flex items-center gap-1">
                  <Server className="size-3 shrink-0" />
                  <span className="truncate">{hostLabel}</span>
                </span>
                {mergedWs.activeDispatches > 0 ? (
                  <span className="text-emerald-300">{mergedWs.activeDispatches} 个派发运行中</span>
                ) : null}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="btn-workspace-open-terminal"
              onClick={() => void handleOpenTerminal()}
              title={hostId ? "在主机终端中打开" : "复制 cd 命令到剪贴板"}
            >
              <SquareTerminal className="size-3.5" />
              在终端打开
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="btn-workspace-open-files"
              onClick={handleOpenFiles}
              title={hostId ? "在文件管理中打开" : "本机工作区请在终端中查看"}
            >
              <FolderOpen className="size-3.5" />
              在文件管理打开
            </Button>
          </div>
        </div>

        {/* Path / Branch */}
        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="min-w-0">
            <div className="mb-1 text-[11px] uppercase tracking-wide text-slate-500">路径</div>
            <div className="flex items-start gap-2 rounded-lg border border-[rgba(148,178,255,0.10)] bg-[rgba(7,12,26,0.7)] px-2.5 py-2">
              <Terminal className="mt-0.5 size-3.5 shrink-0 text-slate-500" />
              <code className="mono min-w-0 flex-1 break-all text-xs leading-relaxed text-slate-200" data-testid="workspace-path">
                {pathValue || "—"}
              </code>
              <button
                type="button"
                data-testid="btn-workspace-copy-path"
                aria-label="复制路径"
                title="复制路径"
                disabled={!pathValue}
                onClick={async () => {
                  if (!pathValue) return;
                  const ok = await copyText(pathValue);
                  if (ok) {
                    toast.success("已复制路径");
                    setCopied("path");
                    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
                    copyTimerRef.current = window.setTimeout(() => setCopied(null), 1600);
                  } else {
                    toast.error("复制失败，请手动复制");
                  }
                }}
                className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-[rgba(148,178,255,0.10)] hover:text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/50 disabled:pointer-events-none disabled:opacity-40"
              >
                {copied === "path" ? <Check className="size-3.5 text-emerald-300" /> : <Copy className="size-3.5" />}
              </button>
            </div>
          </div>
          <div className="min-w-0">
            <div className="mb-1 text-[11px] uppercase tracking-wide text-slate-500">分支</div>
            <div className="flex items-center gap-2 rounded-lg border border-[rgba(148,178,255,0.10)] bg-[rgba(7,12,26,0.7)] px-2.5 py-2">
              <GitBranch className="size-3.5 shrink-0 text-slate-500" />
              <code className="mono min-w-0 flex-1 truncate text-xs text-slate-200" data-testid="workspace-branch">
                {branchValue || "—"}
              </code>
              {mergedWs.isWorktree ? (
                <span className="shrink-0 rounded border border-violet-400/30 bg-violet-400/10 px-1.5 py-px text-[10px] text-violet-200">
                  worktree
                </span>
              ) : null}
            </div>
            {mergedWs.baseBranch ? (
              <div className="mt-1 truncate text-[11px] text-slate-500">基线分支：{mergedWs.baseBranch}</div>
            ) : null}
          </div>
        </div>

        {/* 绑定 Bot */}
        <div className="mt-4 border-t border-[rgba(148,178,255,0.08)] pt-3">
          <div className="mb-2 text-[11px] uppercase tracking-wide text-slate-500">绑定的 Bot</div>
          <div className="flex flex-wrap items-center gap-2">
            {boundBots.length === 0 ? (
              <span className="text-xs text-slate-500">尚未绑定任何 Bot</span>
            ) : (
              boundBots.map((bot) => (
                <span
                  key={bot.id}
                  data-testid={`workspace-bound-bot-${bot.id}`}
                  className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.06)] py-0.5 pl-2 pr-1 text-xs text-slate-200"
                >
                  <span className="max-w-[140px] truncate">{bot.name}</span>
                  <button
                    type="button"
                    data-testid={`btn-workspace-unbind-${bot.id}`}
                    aria-label={`解除与 ${bot.name} 的绑定`}
                    title={`解除与 ${bot.name} 的绑定`}
                    disabled={unbindingId === bot.id}
                    onClick={() => void handleUnbind(bot.id)}
                    className="inline-flex size-5 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-rose-500/20 hover:text-rose-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/50 disabled:opacity-40"
                  >
                    {unbindingId === bot.id ? <Loader2 className="size-3 animate-spin" /> : <X className="size-3" />}
                  </button>
                </span>
              ))
            )}
          </div>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
            <select
              data-testid="workspace-bind-bot-select"
              aria-label="选择要绑定的 Bot"
              value={bindBotId}
              onChange={(e) => setBindBotId(e.target.value)}
              disabled={bindableBots.length === 0 || bindPending}
              className="h-9 w-full min-w-0 rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 text-sm text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/50 disabled:cursor-not-allowed disabled:opacity-50 sm:w-64"
            >
              <option value="">{bindableBots.length === 0 ? "没有可绑定的 Bot" : "选择 Bot…"}</option>
              {bindableBots.map((b) => (
                <option key={b.id} value={b.id} className="bg-[#0b1224] text-slate-100">
                  {b.name}
                </option>
              ))}
            </select>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="btn-workspace-bind"
              disabled={!canBind}
              onClick={() => void handleBind()}
              className="shrink-0"
            >
              {bindPending ? <Loader2 className="size-3.5 animate-spin" /> : null}
              绑定到 Bot
            </Button>
          </div>
        </div>
      </div>

      {/* 错误卡 */}
      {wsError ? (
        <div
          role="alert"
          data-testid="workspace-error-card"
          data-code={wsError.code || "delete_failed"}
          className="rounded-xl border border-rose-400/35 bg-rose-500/10 p-4"
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-rose-300" />
              <div className="min-w-0">
                <div className="text-sm font-medium text-rose-200">
                  {wsError.code === "delete_failed" || !wsError.code ? "删除失败" : wsError.code}
                </div>
                <div className="mt-0.5 break-words text-xs text-rose-200/90">{wsError.message || "工作区目录不存在或无法移除"}</div>
                {wsError.at ? (
                  <div className="mt-1 text-[11px] text-rose-300/70" title={wsError.at}>
                    发生于 {formatDateTime(wsError.at)}
                  </div>
                ) : null}
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              data-testid="btn-workspace-retry-delete"
              disabled={retryDeleting}
              onClick={() => void handleRetryDelete()}
              className="shrink-0"
            >
              {retryDeleting ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
              重试删除
            </Button>
          </div>
        </div>
      ) : null}

      {/* 任务与派发 */}
      <section
        data-testid="workspace-tasks"
        className="rounded-xl border border-[rgba(148,178,255,0.12)] bg-[#070c1a]/60 p-4"
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-100">任务与派发</h2>
            <p className="mt-0.5 text-xs text-slate-400">
              {tasksLoaded && !tasksLoading ? `共 ${taskRows.length} 个任务派发到此工作区` : "汇总派发到该工作区的任务与最新日志"}
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="btn-workspace-tasks-refresh"
            disabled={tasksLoading}
            onClick={() => void loadTasks(mergedWs.id, taskRows.length === 0)}
            aria-label="刷新任务列表"
            title="刷新任务列表"
          >
            <RefreshCw className={cn("size-3.5", tasksLoading && "animate-spin")} />
            刷新
          </Button>
        </div>

        {tasksLoading && !tasksLoaded ? (
          <div className="space-y-2" data-testid="workspace-tasks-loading" aria-busy="true">
            {[0, 1, 2].map((i) => (
              <div key={i} className="skeleton h-14 rounded-lg" />
            ))}
          </div>
        ) : tasksError ? (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
          >
            <span className="min-w-0 flex-1 break-words">加载任务失败：{tasksError}</span>
            <Button type="button" size="sm" variant="outline" onClick={() => void loadTasks(mergedWs.id)}>
              重试
            </Button>
          </div>
        ) : taskRows.length === 0 ? (
          <div className="py-6 text-center text-xs text-slate-500" data-testid="workspace-tasks-empty">
            该工作区还没有任务
          </div>
        ) : (
          <ul className="space-y-2">
            {taskRows.map(({ task, dispatch }) => {
              const info = taskStatusInfo(task.status);
              const expanded = expandedTaskId === task.id;
              const busy = taskBusyId === task.id;
              const canRetry = task.status === "failed" || task.status === "blocked";
              const canCancel =
                task.status === "pending" ||
                task.status === "ready" ||
                task.status === "dispatched" ||
                task.status === "running" ||
                task.status === "blocked";
              const logText = tailLog(dispatch?.log);
              return (
                <li
                  key={task.id}
                  data-testid={`workspace-task-${task.id}`}
                  data-status={task.status}
                  className="rounded-lg border border-[rgba(148,178,255,0.10)] bg-[rgba(7,12,26,0.7)]"
                >
                  <div className="flex flex-col gap-2 p-2.5 sm:flex-row sm:items-start sm:justify-between">
                    <button
                      type="button"
                      data-testid={`btn-workspace-task-toggle-${task.id}`}
                      aria-expanded={expanded}
                      onClick={() => setExpandedTaskId((prev) => (prev === task.id ? null : task.id))}
                      className="flex min-w-0 flex-1 items-start gap-2 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/50"
                      title="点击查看最新尝试的日志"
                    >
                      <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
                        {info.spin ? (
                          <Loader2 className="size-3.5 animate-spin text-cyan-300 motion-reduce:animate-none" aria-label={info.label} />
                        ) : (
                          <span className={cn("size-2 rounded-full", info.dot)} aria-hidden="true" />
                        )}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="min-w-0 break-words text-sm text-slate-100">{task.title || task.id}</span>
                          <span className={cn("shrink-0 text-[11px] font-medium", info.text)}>{info.label}</span>
                        </span>
                        <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500">
                          <span>
                            尝试 {task.attempt ?? 0}/{task.maxAttempts ?? "—"}
                          </span>
                          {dispatch ? (
                            <span>
                              {dispatch.agent || dispatch.runtime || "agent"}
                              {dispatch.status ? ` · ${dispatch.status}` : ""}
                            </span>
                          ) : null}
                          {task.updatedAt ? (
                            <span title={task.updatedAt}>{formatDateTime(task.updatedAt)}</span>
                          ) : null}
                        </span>
                        {task.errorCode || task.errorMsg ? (
                          <span className="mt-1 block break-words text-[11px] leading-relaxed text-rose-300">
                            {task.errorCode ? `[${task.errorCode}] ` : ""}
                            {task.errorMsg || ""}
                          </span>
                        ) : null}
                      </span>
                      <span className="mt-0.5 shrink-0 text-slate-500" aria-hidden="true">
                        {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                      </span>
                    </button>
                    <div className="flex shrink-0 items-center gap-1.5 self-end sm:self-start">
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        data-testid={`btn-workspace-task-retry-${task.id}`}
                        disabled={!canRetry || busy}
                        onClick={() => void handleTaskRetry(task)}
                        title={canRetry ? "重试任务" : "仅失败或阻塞的任务可以重试"}
                        className="h-7 px-2 text-[11px]"
                      >
                        {busy ? <Loader2 className="size-3 animate-spin" /> : <RotateCcw className="size-3" />}
                        重试
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid={`btn-workspace-task-cancel-${task.id}`}
                        disabled={!canCancel || busy}
                        onClick={() => void handleTaskCancel(task)}
                        title={canCancel ? "取消任务" : "任务已结束，无法取消"}
                        className="h-7 px-2 text-[11px] hover:border-rose-400/40 hover:text-rose-200"
                      >
                        {busy ? <Loader2 className="size-3 animate-spin" /> : <Trash2 className="size-3" />}
                        取消
                      </Button>
                    </div>
                  </div>
                  {expanded ? (
                    <div
                      data-testid={`workspace-task-log-${task.id}`}
                      className="border-t border-[rgba(148,178,255,0.08)] px-2.5 py-2"
                    >
                      <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                        <span>
                          {dispatch
                            ? `最新派发 ${dispatch.id} · 第 ${dispatch.attempt ?? "—"} 次尝试 · ${dispatch.status || ""}`
                            : "该任务还没有派发记录"}
                        </span>
                        {dispatch?.endedAt ? <span title={dispatch.endedAt}>结束于 {formatDateTime(dispatch.endedAt)}</span> : null}
                      </div>
                      <pre className="scrollbar-thin mono max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[rgba(148,178,255,0.08)] bg-[#050912] p-2.5 text-[11px] leading-relaxed text-slate-300">
                        {logText || "（暂无日志输出）"}
                      </pre>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
