"use client";

import * as React from "react";
import {
  Bot as BotIcon,
  CircleAlert,
  ListChecks,
  Loader2,
  MessageCircleQuestion,
  RotateCcw,
} from "lucide-react";
import { useWenyuState } from "@/lib/panels/wenyubots/store";
import type { BotNode, ChatMessage } from "@/lib/panels/wenyubots/types";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { act, BotAvatar } from "./BotDialogs";

const MAX_MOUNTED_MESSAGES = 200;
const NEAR_BOTTOM_PX = 120;
const ACTIVE_RUN_STATUSES = ["planning", "awaiting_plan", "running", "integrating"];

export function runIsActive(run: any): boolean {
  if (!run) return false;
  return ACTIVE_RUN_STATUSES.includes(String(run.status || ""));
}

export interface RunProgress {
  total: number;
  done: number;
  failed: number;
  running: number;
  label: string;
}

export function runProgress(run: any, tasks?: any[]): RunProgress {
  const list: any[] = Array.isArray(tasks) && tasks.length > 0 ? tasks : Array.isArray(run?.tasks) ? run.tasks : [];
  let total = list.length;
  let done = list.filter((t) => t?.status === "completed" || t?.status === "succeeded").length;
  let failed = list.filter((t) => t?.status === "failed" || t?.status === "blocked").length;
  const running = list.filter((t) => t?.status === "dispatched" || t?.status === "ready" || t?.status === "running").length;
  if (total === 0) {
    total = Number(run?.totalTasks ?? run?.tasksTotal ?? run?.taskCount ?? run?.progress?.total ?? 0) || 0;
    done = Number(run?.doneTasks ?? run?.completedTasks ?? run?.tasksDone ?? run?.progress?.done ?? 0) || 0;
    failed = Number(run?.failedTasks ?? run?.failed ?? run?.progress?.failed ?? 0) || 0;
  }
  const status = String(run?.status || "");
  let label: string;
  if (total > 0) label = `任务 ${done}/${total}`;
  else if (status === "planning") label = "正在规划任务…";
  else if (status === "awaiting_plan") label = "计划待审批";
  else if (status === "integrating") label = "正在汇总结果…";
  else label = "运行中…";
  return { total, done, failed, running, label };
}

function formatMsgTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface MessageItemProps {
  msg: ChatMessage;
  bot: BotNode | null;
  onRetry: (m: ChatMessage) => void;
}

const MessageItem = React.memo(function MessageItem({ msg: m, bot, onRetry }: MessageItemProps) {
  const role = String(m.role || "bot");
  const kind = String(m.kind || "text");
  const text = m.text || "";
  const pending = Boolean(m.pending);
  const failed = Boolean(m.failed);
  const time = formatMsgTime(m.createdAt);
  const testId = `bot-msg-${m.id || m.clientMsgId || m.seq || "tmp"}`;
  const common = {
    "data-testid": testId,
    "data-role": role,
    "data-kind": kind,
    "data-pending": pending ? "1" : "0",
    "data-failed": failed ? "1" : "0",
    "data-id": m.id || "",
  } as const;

  const pendingNode = pending ? (
    <span className="inline-flex items-center gap-1 text-[10.5px] text-slate-400">
      <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
      发送中…
    </span>
  ) : null;

  const failedNode = failed ? (
    <span className="inline-flex items-center gap-1.5 text-[10.5px] text-rose-300" data-testid={`bot-msg-failed-${m.id}`}>
      <CircleAlert className="size-3" />
      发送失败
      <button
        type="button"
        data-testid={`btn-bot-msg-retry-${m.id}`}
        onClick={() => onRetry(m)}
        className="inline-flex items-center gap-1 rounded-md border border-rose-400/30 bg-rose-500/10 px-1.5 py-0.5 text-[10.5px] font-medium text-rose-200 transition-colors hover:bg-rose-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
        aria-label="重试发送"
        title="重试发送"
      >
        <RotateCcw className="size-2.5" />
        重试
      </button>
    </span>
  ) : null;

  if (role === "system") {
    return (
      <div {...common} className="flex flex-col items-center gap-1 py-0.5">
        <div className="max-w-[88%] whitespace-pre-wrap break-words text-center text-[11px] leading-relaxed text-slate-500">
          {text || "（空消息）"}
        </div>
        {pendingNode || failedNode ? (
          <div className="flex items-center gap-2">
            {pendingNode}
            {failedNode}
          </div>
        ) : null}
      </div>
    );
  }

  if (kind === "result") {
    return (
      <div {...common} className="flex w-full">
        <div
          data-testid="bot-result-card"
          className="w-full max-w-[92%] rounded-xl border border-emerald-400/25 bg-emerald-500/[0.06] p-3 backdrop-blur-sm"
        >
          <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-emerald-300">
            <ListChecks className="size-3.5 shrink-0" />
            <span>结果</span>
            {time ? <span className="ml-auto font-normal normal-case tracking-normal text-slate-500">{time}</span> : null}
          </div>
          <div className="whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-slate-200">
            {text || "（无结果内容）"}
          </div>
          {pendingNode || failedNode ? (
            <div className="mt-1.5 flex items-center gap-2">
              {pendingNode}
              {failedNode}
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  if (role === "worker") {
    return (
      <div {...common} className="flex w-full flex-col items-start gap-1">
        <div className="flex items-center gap-1.5 text-[10.5px] text-slate-500">
          <span className="rounded border border-white/10 bg-white/[0.04] px-1 py-px font-mono text-[10px]">worker</span>
          {time ? <span>{time}</span> : null}
          {kind === "error" ? (
            <span className="inline-flex items-center gap-1 text-rose-300">
              <CircleAlert className="size-3" />
              错误
            </span>
          ) : null}
        </div>
        <div
          className={cn(
            "max-w-[90%] whitespace-pre-wrap break-words rounded-xl rounded-tl-md border px-3 py-2 text-[12.5px] leading-relaxed",
            kind === "error"
              ? "border-rose-400/40 bg-rose-500/[0.08] text-rose-100"
              : kind === "question"
                ? "border-amber-400/40 bg-amber-500/[0.08] text-amber-50"
                : "border-[rgba(148,178,255,0.10)] bg-white/[0.03] text-slate-300",
          )}
        >
          {text || "（无内容）"}
        </div>
        {pendingNode || failedNode ? (
          <div className="flex items-center gap-2 px-0.5">
            {pendingNode}
            {failedNode}
          </div>
        ) : null}
      </div>
    );
  }

  if (role === "user") {
    return (
      <div {...common} className="flex w-full flex-col items-end gap-1">
        <div className="flex max-w-[88%] flex-col items-end gap-1 sm:max-w-[78%]">
          <div
            className={cn(
              "whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-gradient-to-br from-cyan-500 to-indigo-500 px-3.5 py-2 text-[13px] leading-relaxed text-white shadow-[0_8px_24px_-12px_rgba(34,211,238,0.7)]",
              failed && "opacity-70 ring-1 ring-rose-400/70",
            )}
          >
            {text || "（空消息）"}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 px-0.5">
            {time && !pending && !failed ? (
              <span data-testid="bot-msg-time" className="text-[10px] tabular-nums text-slate-500">
                {time}
              </span>
            ) : null}
            {pendingNode}
            {failedNode}
          </div>
        </div>
      </div>
    );
  }

  // 默认：bot 消息
  const toneCls =
    kind === "error"
      ? "border-rose-400/40 bg-rose-500/[0.08] text-rose-100"
      : kind === "question"
        ? "border-amber-400/40 bg-amber-500/[0.08] text-amber-50"
        : "border-[rgba(148,178,255,0.12)] bg-[#0d1630]/75 text-slate-200";
  return (
    <div {...common} className="flex w-full items-start gap-2">
      <BotAvatar bot={bot || { name: "Bot" }} size="sm" className="mt-0.5" />
      <div className="flex min-w-0 max-w-[90%] flex-col items-start gap-1 sm:max-w-[82%]">
        <div className="flex items-center gap-1.5 px-0.5 text-[11px] text-slate-400">
          <span className="font-medium text-slate-300">{bot?.name || "Bot"}</span>
          {time ? (
            <span data-testid="bot-msg-time" className="text-[10px] tabular-nums text-slate-500">
              {time}
            </span>
          ) : null}
          {kind === "error" ? (
            <span className="inline-flex items-center gap-1 text-rose-300">
              <CircleAlert className="size-3" />
              错误
            </span>
          ) : null}
          {kind === "question" ? (
            <span className="inline-flex items-center gap-1 text-amber-300">
              <MessageCircleQuestion className="size-3" />
              提问
            </span>
          ) : null}
        </div>
        <div
          className={cn(
            "whitespace-pre-wrap break-words rounded-2xl rounded-tl-md border px-3.5 py-2 text-[13px] leading-relaxed backdrop-blur-sm",
            toneCls,
          )}
        >
          {text || "（空消息）"}
        </div>
        {pendingNode || failedNode ? (
          <div className="flex items-center gap-2 px-0.5">
            {pendingNode}
            {failedNode}
          </div>
        ) : null}
      </div>
    </div>
  );
});

function RunStrip({ run, tasks }: { run: any; tasks: any[] }) {
  const [busy, setBusy] = React.useState<string | null>(null);
  const status = String(run?.status || "");
  const prog = runProgress(run, tasks);
  const awaiting = status === "awaiting_plan";

  const runAct = async (key: string, fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(key);
    try {
      await fn();
    } catch {
      /* store 已提示 */
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      data-testid="bot-run-strip"
      data-status={status}
      data-run-id={run?.id || ""}
      className="flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xl border border-cyan-400/20 bg-[#0a1428]/80 px-3 py-2 text-xs text-slate-300 backdrop-blur"
    >
      {awaiting ? (
        <MessageCircleQuestion className="size-4 shrink-0 text-cyan-300" />
      ) : (
        <Loader2 className="size-4 shrink-0 animate-spin text-cyan-300 motion-reduce:animate-none" />
      )}
      {run?.objective ? (
        <span className="min-w-0 max-w-[40%] truncate text-slate-400" title={String(run.objective)}>
          {String(run.objective)}
        </span>
      ) : null}
      <span className="font-medium text-slate-100">{prog.label}</span>
      {prog.failed > 0 ? <span className="text-rose-300">失败 {prog.failed}</span> : null}
      {status === "integrating" ? <span className="text-slate-500">整合中</span> : null}
      <div className="ml-auto flex flex-wrap items-center gap-1.5">
        {awaiting ? (
          <>
            <Button
              type="button"
              size="sm"
              data-testid="btn-bot-plan-approve"
              disabled={busy !== null}
              onClick={() => void runAct("approve", () => act("approvePlan", run.id))}
              className="h-7 px-2.5 text-xs"
            >
              {busy === "approve" ? <Loader2 className="size-3 animate-spin motion-reduce:animate-none" /> : null}
              批准计划
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="btn-bot-plan-reject"
              disabled={busy !== null}
              onClick={() => void runAct("reject", () => act("rejectPlan", run.id, "用户拒绝"))}
              className="h-7 px-2.5 text-xs"
            >
              {busy === "reject" ? <Loader2 className="size-3 animate-spin motion-reduce:animate-none" /> : null}
              拒绝
            </Button>
          </>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="btn-bot-run-cancel"
          disabled={busy !== null}
          onClick={() => void runAct("cancel", () => act("cancelRun", run.id))}
          className="h-7 border-rose-400/25 px-2.5 text-xs text-rose-200 hover:border-rose-400/50 hover:bg-rose-500/10 hover:text-rose-100"
        >
          {busy === "cancel" ? <Loader2 className="size-3 animate-spin motion-reduce:animate-none" /> : null}
          取消运行
        </Button>
      </div>
    </div>
  );
}

export interface MessageListProps {
  chatId: string;
}

export function MessageList({ chatId }: MessageListProps) {
  const state: any = useWenyuState();
  const chat = state?.chat;
  const snapshot = state?.snapshot;
  const stateRef = React.useRef(state);
  stateRef.current = state;

  const isCurrent = !chat?.chatId || chat.chatId === chatId;
  const allMessages: ChatMessage[] = isCurrent && Array.isArray(chat?.messages) ? (chat.messages as ChatMessage[]) : [];
  const loadingOlder = Boolean(isCurrent && chat?.loadingOlder);
  const hasMore = Boolean(isCurrent && chat?.hasMore);
  const run = isCurrent ? chat?.run : null;
  const tasks: any[] = isCurrent && Array.isArray(chat?.tasks) ? chat.tasks : [];

  const bot = React.useMemo(() => {
    const bots: BotNode[] = snapshot?.bots || [];
    for (const b of bots) {
      if ((b.chats || []).some((c: any) => c.id === chatId)) return b;
    }
    return null;
  }, [snapshot, chatId]);

  const scrollRef = React.useRef<HTMLDivElement>(null);
  const nearBottomRef = React.useRef(true);
  const initializedRef = React.useRef(false);
  const anchorRef = React.useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const requestedRef = React.useRef<string | null>(null);

  /* 切换聊天时重置滚动状态并拉取消息 */
  React.useEffect(() => {
    initializedRef.current = false;
    nearBottomRef.current = true;
    anchorRef.current = null;
  }, [chatId]);

  React.useEffect(() => {
    if (requestedRef.current === chatId) return;
    requestedRef.current = chatId;
    act("loadMessages", chatId).catch(() => {
      /* store 已提示 */
    });
  }, [chatId]);

  const visible = React.useMemo(
    () => (allMessages.length > MAX_MOUNTED_MESSAGES ? allMessages.slice(-MAX_MOUNTED_MESSAGES) : allMessages),
    [allMessages],
  );
  const hiddenCount = allMessages.length - visible.length;

  const applyAnchor = React.useCallback(() => {
    const el = scrollRef.current;
    const a = anchorRef.current;
    if (!el || !a) return false;
    el.scrollTop = el.scrollHeight - a.scrollHeight + a.scrollTop;
    anchorRef.current = null;
    return true;
  }, []);

  /* 预插入旧消息后恢复滚动位置；否则在贴底时自动滚动到底部 */
  React.useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (anchorRef.current) {
      applyAnchor();
      return;
    }
    if (!initializedRef.current) {
      el.scrollTop = el.scrollHeight;
      initializedRef.current = true;
      nearBottomRef.current = true;
      return;
    }
    if (nearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [visible.length, chatId, run?.status, run?.id, applyAnchor]);

  const handleScroll = React.useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX;
  }, []);

  const handleLoadOlder = React.useCallback(async () => {
    const el = scrollRef.current;
    if (!el || loadingOlder) return;
    const first = visible[0];
    const before = typeof first?.seq === "number" ? first.seq : undefined;
    anchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
    try {
      await act("loadMessages", chatId, before != null ? { before } : undefined);
      // 若消息数量未变化（布局 effect 未触发），在下一帧兜底恢复
      requestAnimationFrame(() => {
        if (anchorRef.current) applyAnchor();
      });
    } catch {
      anchorRef.current = null;
    }
  }, [applyAnchor, chatId, loadingOlder, visible]);

  const handleRetry = React.useCallback(
    async (m: ChatMessage) => {
      const text = String(m.text || "").trim();
      if (!text) return;
      try {
        await act("sendMessage", chatId, text, {});
      } catch {
        /* store 已提示 */
      }
    },
    [chatId],
  );

  return (
    <div
      ref={scrollRef}
      data-testid="bot-messages"
      onScroll={handleScroll}
      role="log"
      aria-label="聊天消息"
      aria-live="polite"
      className="scrollbar-thin relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3 sm:px-5"
    >
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-3">
        {hasMore && visible.length > 0 ? (
          <div className="flex justify-center py-1">
            <button
              type="button"
              data-testid="btn-bot-load-older"
              onClick={() => void handleLoadOlder()}
              disabled={loadingOlder}
              className="inline-flex h-7 items-center gap-1.5 rounded-full border border-[rgba(148,178,255,0.14)] bg-white/[0.03] px-3 text-[11.5px] text-slate-300 transition-colors hover:border-cyan-400/40 hover:bg-cyan-400/10 hover:text-cyan-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 disabled:opacity-50"
            >
              {loadingOlder ? <Loader2 className="size-3 animate-spin motion-reduce:animate-none" /> : null}
              {loadingOlder ? "加载中…" : "加载更早消息"}
            </button>
          </div>
        ) : null}

        {hiddenCount > 0 ? (
          <div className="text-center text-[11px] text-slate-500">已隐藏更早的 {hiddenCount} 条消息（最多渲染最近 200 条）</div>
        ) : null}

        {!isCurrent ? (
          <div className="flex items-center justify-center gap-2 py-10 text-xs text-slate-500">
            <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
            正在加载消息…
          </div>
        ) : null}

        {isCurrent && visible.length === 0 ? (
          <div data-testid="bot-messages-empty" className="flex flex-col items-center justify-center gap-2 py-12 text-center">
            <div className="flex size-12 items-center justify-center rounded-2xl border border-cyan-400/25 bg-cyan-500/10 text-cyan-300">
              <BotIcon className="size-6" />
            </div>
            <div className="text-sm font-medium text-slate-200">和 {bot?.name || "Bot"} 开始对话吧</div>
            <div className="max-w-sm text-xs leading-relaxed text-slate-500">
              消息会自动分派为任务（shell 模式可执行命令）
            </div>
          </div>
        ) : null}

        {visible.map((m, idx) => (
          <MessageItem
            key={String(m.id || m.clientMsgId || m.seq || `m-${idx}`)}
            msg={m}
            bot={bot}
            onRetry={handleRetry}
          />
        ))}

        {run && runIsActive(run) ? <RunStrip run={run} tasks={tasks} /> : null}
      </div>
    </div>
  );
}

export default MessageList;
