"use client";

import * as React from "react";
import {
  Bot as BotIcon,
  CircleAlert,
  Loader2,
  MessageSquare,
  Pause,
  Pencil,
  Play,
  Send,
  Settings,
  Sparkles,
  SquareTerminal,
} from "lucide-react";
import { useWenyuState } from "@/lib/panels/wenyubots/store";
import type { BotNode, ChatBrief } from "@/lib/panels/wenyubots/types";
import type { HostPublic } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { act, BotAvatar, RenameChatDialog } from "./BotDialogs";
import { MessageList, runIsActive, runProgress } from "./MessageList";
import { NeedsStrip } from "./NeedsStrip";

type BotStatus = "idle" | "working" | "needs_you" | "paused" | "error";

const STATUS_META: Record<string, { label: string; dot: string; pill: string }> = {
  idle: { label: "空闲", dot: "bg-slate-400", pill: "border-[rgba(148,178,255,0.14)] bg-white/[0.03] text-slate-300" },
  working: { label: "工作中", dot: "bg-emerald-400", pill: "border-emerald-400/30 bg-emerald-500/10 text-emerald-200" },
  needs_you: { label: "需要你", dot: "bg-amber-300", pill: "border-amber-400/35 bg-amber-500/12 text-amber-200" },
  paused: { label: "已暂停", dot: "bg-slate-500", pill: "border-[rgba(148,178,255,0.12)] bg-white/[0.02] text-slate-400" },
  error: { label: "错误", dot: "bg-rose-400", pill: "border-rose-400/35 bg-rose-500/12 text-rose-200" },
};

function statusMeta(status?: string) {
  return (status && STATUS_META[status]) || STATUS_META.idle;
}

export interface ChatViewProps {
  botId: string;
  chatId: string;
  hosts?: HostPublic[];
  onOpenHost?: (hostId: string) => void;
  onOpenNeeds?: () => void;
  onOpenSettings?: () => void;
}

type ComposerMode = "auto" | "chat";

export function ChatView({ botId, chatId, hosts, onOpenHost, onOpenNeeds, onOpenSettings }: ChatViewProps) {
  const state: any = useWenyuState();
  const snapshot = state?.snapshot;
  const bots: BotNode[] = snapshot?.bots || [];
  const bot = React.useMemo(() => bots.find((b: BotNode) => b.id === botId) || null, [bots, botId]);
  const chat: (Partial<ChatBrief> & { id: string; title?: string }) | null = React.useMemo(() => {
    const c = (bot?.chats || []).find((x: any) => x.id === chatId);
    return c || { id: chatId, title: "聊天" };
  }, [bot, chatId]);

  const chatState = state?.chat;
  const run = chatState && (!chatState.chatId || chatState.chatId === chatId) ? chatState.run : null;
  const tasks: any[] = Array.isArray(chatState?.tasks) ? chatState.tasks : [];
  const prog = runIsActive(run) ? runProgress(run, tasks) : null;

  const [renameOpen, setRenameOpen] = React.useState(false);
  const [pauseBusy, setPauseBusy] = React.useState(false);
  const [mode, setMode] = React.useState<ComposerMode>("auto");
  const [text, setText] = React.useState("");
  const [localSending, setLocalSending] = React.useState(false);
  const taRef = React.useRef<HTMLTextAreaElement>(null);

  const conn = String(state?.connection || "idle");
  const disconnected = conn === "offline" || conn === "disabled";
  const sending = localSending || Boolean(chatState?.sending);

  /* 文本变化时自动增高（1–6 行） */
  React.useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "auto";
    const next = Math.min(Math.max(el.scrollHeight, 40), 152);
    el.style.height = `${next}px`;
  }, [text]);

  const status = (bot?.status || (bot?.paused ? "paused" : "idle")) as BotStatus;
  const meta = statusMeta(status);
  const paused = status === "paused" || Boolean(bot?.paused);

  /* 打开绑定主机终端：优先当前选中的工作区，否则任意带 hostId 的工作区 */
  const hostTarget = React.useMemo(() => {
    const ws: any[] = bot?.workspaces || [];
    const selId = state?.selection?.workspaceId;
    const preferred = (selId && ws.find((w: any) => w.id === selId && w.hostId)) || ws.find((w: any) => Boolean(w.hostId));
    if (!preferred?.hostId) return null;
    if (hosts && hosts.length > 0 && !hosts.some((h) => h.id === preferred.hostId)) return null;
    return { hostId: preferred.hostId, wsName: preferred.name };
  }, [bot, hosts, state?.selection?.workspaceId]);

  const handleTogglePause = async () => {
    if (!bot || pauseBusy) return;
    setPauseBusy(true);
    try {
      await act("togglePauseBot", bot);
    } catch {
      /* store 已提示 */
    } finally {
      setPauseBusy(false);
    }
  };

  const handleSend = async () => {
    const trimmed = text.trim();
    if (!trimmed || sending || disconnected) return;
    setLocalSending(true);
    try {
      await act("sendMessage", chatId, trimmed, { mode });
      setText("");
    } catch {
      /* store 已提示；失败保留输入 */
    } finally {
      setLocalSending(false);
    }
  };

  if (!bot) {
    return (
      <div data-testid="chat-view" className="flex h-full min-h-0 flex-col items-center justify-center gap-2 p-6 text-center">
        <div className="flex size-12 items-center justify-center rounded-2xl border border-cyan-400/20 bg-cyan-500/10 text-cyan-300">
          <BotIcon className="size-6" />
        </div>
        {snapshot ? (
          <>
            <div className="text-sm font-medium text-slate-200">Bot 不存在或已删除</div>
            <div className="text-xs text-slate-500">请从左侧选择其他 Bot。</div>
          </>
        ) : (
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
            正在加载 Bot…
          </div>
        )}
      </div>
    );
  }

  return (
    <div data-testid="chat-view" className="flex h-full min-h-0 min-w-0 flex-col">
      {/* 详情头 */}
      <header
        data-testid="bot-detail-header"
        className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-[rgba(148,178,255,0.10)] bg-[#070c1a]/60 px-3 py-2 backdrop-blur sm:px-4"
      >
        <BotAvatar bot={bot} size="sm" />
        <div
          data-testid="bot-detail-title"
          title={`${bot.name} › ${chat.title || "聊天"}`}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-[13px]"
        >
          <span className="max-w-[45%] truncate font-semibold text-slate-100">{bot.name}</span>
          <span className="shrink-0 text-slate-600">›</span>
          <span className="min-w-0 truncate font-normal text-slate-300">{chat.title || "聊天"}</span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <span
            data-testid="bot-detail-status"
            data-status={status}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium",
              meta.pill,
            )}
          >
            <span className={cn("size-1.5 rounded-full", meta.dot, status === "working" && "animate-pulse motion-reduce:animate-none")} />
            {meta.label}
          </span>
          {prog ? (
            <span
              data-testid="bot-detail-run-progress"
              className="inline-flex items-center gap-1 rounded-full border border-cyan-400/25 bg-cyan-500/10 px-2 py-0.5 text-[11px] font-medium text-cyan-200"
            >
              <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
              <span className="whitespace-nowrap">
                运行中 {prog.total > 0 ? `${prog.done}/${prog.total}` : "…"}
              </span>
            </span>
          ) : null}
        </div>

        <div className="flex w-full shrink-0 items-center justify-end gap-1 sm:w-auto">
          {hostTarget && onOpenHost ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="bot-detail-host-open"
              onClick={() => onOpenHost(hostTarget.hostId)}
              title={`在终端中打开 ${hostTarget.wsName || "工作区"}`}
              aria-label="打开绑定主机的终端"
              className="h-8 gap-1 px-2 text-xs text-slate-300"
            >
              <SquareTerminal className="size-3.5" />
              <span className="hidden sm:inline">打开终端</span>
            </Button>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="btn-bot-pause-bot"
            onClick={() => void handleTogglePause()}
            disabled={pauseBusy}
            title={paused ? "恢复 Bot" : "暂停 Bot（暂停后新消息不会自动运行）"}
            aria-label={paused ? "恢复 Bot" : "暂停 Bot"}
            className="h-8 gap-1 px-2 text-xs"
          >
            {pauseBusy ? (
              <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
            ) : paused ? (
              <Play className="size-3.5" />
            ) : (
              <Pause className="size-3.5" />
            )}
            <span className="hidden sm:inline">{paused ? "恢复" : "暂停"}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="btn-bot-chat-rename"
            onClick={() => setRenameOpen(true)}
            title="重命名聊天"
            aria-label="重命名聊天"
            className="size-8"
          >
            <Pencil className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="btn-open-bots-settings"
            onClick={() => {
              if (onOpenSettings) onOpenSettings();
              else void act("openSettings").catch(() => {});
            }}
            title="Bots 设置"
            aria-label="打开 Bots 设置"
            className="size-8"
          >
            <Settings className="size-3.5" />
          </Button>
        </div>
      </header>

      {/* 当前 Bot 的待办 */}
      <NeedsStrip botId={botId} />

      {/* 消息列表 */}
      <MessageList chatId={chatId} />

      {/* 输入框 */}
      <div className="shrink-0 border-t border-[rgba(148,178,255,0.10)] bg-[#070c1a]/70 px-3 pt-2.5 backdrop-blur sm:px-4">
        <div className="mx-auto w-full max-w-3xl pb-[max(0.625rem,env(safe-area-inset-bottom))]">
          <div
            data-testid="bot-composer"
            data-mode={mode}
            className={cn(
              "rounded-2xl border bg-[#0b1328]/85 p-2 shadow-[0_10px_30px_-18px_rgba(0,0,0,0.8)] transition-colors focus-within:border-cyan-400/50 focus-within:ring-2 focus-within:ring-cyan-400/12",
              disconnected ? "border-rose-400/25" : "border-[rgba(148,178,255,0.14)]",
            )}
          >
            <textarea
              ref={taRef}
              data-testid="bot-composer-input"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              rows={1}
              disabled={disconnected}
              placeholder={`给 ${bot.name} 发消息…（Ctrl+Enter 发送）`}
              aria-label={`给 ${bot.name} 发消息`}
              className="scrollbar-thin block max-h-[152px] min-h-[40px] w-full resize-none bg-transparent px-1.5 py-1 text-[13px] leading-[22px] text-slate-100 outline-none placeholder:text-slate-500 disabled:cursor-not-allowed disabled:opacity-60"
              maxLength={32000}
            />
            <div className="mt-1 flex items-center gap-1.5">
              <button
                type="button"
                data-testid="bot-composer-mode"
                data-mode={mode}
                onClick={() => setMode((m) => (m === "auto" ? "chat" : "auto"))}
                aria-label={`发送模式：${mode === "auto" ? "自动分派" : "仅聊天"}，点击切换`}
                title={mode === "auto" ? "自动分派：消息会拆分为任务并自动执行（点击切换为仅聊天）" : "仅聊天：只记录消息，不自动运行任务（点击切换为自动分派）"}
                className={cn(
                  "inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60",
                  mode === "auto"
                    ? "border-cyan-400/35 bg-cyan-400/10 text-cyan-100 hover:bg-cyan-400/16"
                    : "border-[rgba(148,178,255,0.14)] bg-white/[0.03] text-slate-300 hover:bg-white/[0.06]",
                )}
              >
                {mode === "auto" ? <Sparkles className="size-3" /> : <MessageSquare className="size-3" />}
                {mode === "auto" ? "自动分派" : "仅聊天"}
              </button>
              <span className="hidden min-w-0 flex-1 truncate text-[10.5px] text-slate-500 sm:inline">
                {disconnected ? "连接中断，暂不可发送" : "Enter 换行 · Ctrl+Enter 发送"}
              </span>
              <span className="flex-1 sm:hidden" />
              <Button
                type="button"
                size="sm"
                data-testid="btn-bot-send"
                onClick={() => void handleSend()}
                disabled={!text.trim() || sending || disconnected}
                aria-label="发送消息"
                className="h-7 shrink-0 gap-1 px-2.5 text-xs"
              >
                {sending ? (
                  <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
                ) : (
                  <Send className="size-3.5" />
                )}
                发送
              </Button>
            </div>
          </div>
          <div className="mt-1 hidden items-center gap-1.5 px-1 text-[10.5px] text-slate-500 sm:flex">
            {disconnected ? (
              <>
                <CircleAlert className="size-3 text-rose-300" />
                <span className="text-rose-300">连接中断，暂不可发送</span>
              </>
            ) : (
              <span>{mode === "auto" ? "自动分派：消息会自动拆分为任务并执行" : "仅聊天：不触发任务运行"}</span>
            )}
          </div>
        </div>
      </div>

      <RenameChatDialog open={renameOpen} onOpenChange={setRenameOpen} chat={chat} />
    </div>
  );
}

export default ChatView;
