"use client";

import * as React from "react";
import { ArrowLeft, CheckCircle2, Loader2, MessageCircleQuestion, RefreshCw } from "lucide-react";
import { useWenyuState, fetchNeeds, openChatTab } from "@/lib/panels/wenyubots/store";
import type { BotNode, NeedView } from "@/lib/panels/wenyubots/types";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import { NeedsStrip } from "./NeedsStrip";

/** `mascot:A1`..`A8` → emoji（未知值回退到 🤖） */
const MASCOT_EMOJI = ["🤖", "🐱", "🦊", "🦉", "🐼", "🐸", "🐙", "🦄"];

function avatarEmoji(avatar?: string): string {
  if (!avatar) return MASCOT_EMOJI[0];
  const m = /^mascot:A([1-8])$/.exec(avatar.trim());
  if (m) return MASCOT_EMOJI[Number(m[1]) - 1] ?? MASCOT_EMOJI[0];
  // 非 mascot 值：若本身像 emoji/短文本则原样展示，否则用首字母
  if (avatar.trim().length <= 4 && !/^[a-zA-Z0-9_-]+$/.test(avatar.trim())) return avatar.trim();
  return avatar.trim().slice(0, 1).toUpperCase();
}

interface BotGroup {
  key: string;
  botId: string;
  bot: BotNode | null;
  needs: NeedView[];
  /** 「其他」分组下各未知 botId（分别传给 NeedsStrip 过滤，避免重复渲染） */
  memberBotIds: string[];
  /** 仅包含 botId 为空的待办，且在无其它分组时以无过滤方式渲染 */
  hasEmptyBotId: boolean;
}

export function NeedsView() {
  const state = useWenyuState();
  const [refreshing, setRefreshing] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [loadedOnce, setLoadedOnce] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);

  const pendingNeeds = React.useMemo(
    () => (state.needs || []).filter((n) => (n.status || "pending") === "pending"),
    [state.needs],
  );

  const load = React.useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    setLoadError(null);
    try {
      await fetchNeeds();
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "加载失败");
    } finally {
      setRefreshing(false);
      setLoading(false);
      setLoadedOnce(true);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  // 按 botId 分组（保持 snapshot bots 顺序，未在 snapshot 中的 bot 归入「其他」）
  const groups = React.useMemo<BotGroup[]>(() => {
    const snapshotBots = state.snapshot?.bots ?? [];
    const byBot = new Map<string, NeedView[]>();
    for (const n of pendingNeeds) {
      const key = n.botId || "";
      const list = byBot.get(key);
      if (list) list.push(n);
      else byBot.set(key, [n]);
    }
    const result: BotGroup[] = [];
    const seen = new Set<string>();
    for (const bot of snapshotBots) {
      const list = byBot.get(bot.id);
      if (list && list.length > 0) {
        result.push({ key: bot.id, botId: bot.id, bot, needs: list, memberBotIds: [bot.id], hasEmptyBotId: false });
        seen.add(bot.id);
      }
    }
    // 未在快照中的 bot + botId 为空的待办 → 合并为一个「其他」分组
    const others: NeedView[] = [];
    const otherBotIds: string[] = [];
    let hasEmpty = false;
    for (const [botId, list] of byBot) {
      if (seen.has(botId)) continue;
      others.push(...list);
      if (botId) {
        otherBotIds.push(botId);
      } else {
        hasEmpty = true;
      }
    }
    if (others.length > 0) {
      result.push({ key: "__other__", botId: "", bot: null, needs: others, memberBotIds: otherBotIds, hasEmptyBotId: hasEmpty });
    }
    return result;
  }, [pendingNeeds, state.snapshot]);

  const hasNeeds = pendingNeeds.length > 0;

  return (
    <div
      data-testid="bots-needs-view"
      className="scrollbar-thin min-h-0 flex-1 overflow-y-auto p-4 space-y-4"
    >
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className="relative flex size-10 shrink-0 items-center justify-center rounded-xl text-orange-300"
            style={{
              background: "linear-gradient(145deg, rgba(251,146,60,0.26), rgba(251,146,60,0.06))",
              boxShadow: "inset 0 0 0 1px rgba(251,146,60,0.30), 0 8px 24px -12px rgba(251,146,60,0.75)",
            }}
          >
            <MessageCircleQuestion className="size-5" strokeWidth={1.9} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[17px] font-semibold tracking-tight text-slate-50">待你处理</h1>
              {hasNeeds ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-orange-400/40 bg-orange-500/15 px-2 py-px text-[10.5px] font-medium text-orange-200">
                  {pendingNeeds.length} 项
                </span>
              ) : null}
            </div>
            <p className="mt-0.5 truncate text-xs text-slate-400">任务需要你的批准或回答</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="btn-needs-refresh"
            disabled={refreshing}
            onClick={() => void load(true)}
            aria-label="刷新待办"
            title="刷新待办"
          >
            <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
            刷新
          </Button>
        </div>
      </div>

      {loadError ? (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
        >
          <span className="min-w-0 flex-1 break-words">加载待办失败：{loadError}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => void load(true)}>
            重试
          </Button>
        </div>
      ) : null}

      {/* 首次加载且尚无待办数据时给出轻量加载提示 */}
      {!hasNeeds ? (
        loading && !loadedOnce ? (
          <div className="space-y-3" data-testid="bots-needs-loading" aria-busy="true">
            {[0, 1].map((i) => (
              <div key={i} className="skeleton h-28 rounded-xl" />
            ))}
          </div>
        ) : (
          <div data-testid="bots-needs-empty" className="rounded-xl border border-[rgba(148,178,255,0.12)] bg-[#070c1a]/60">
            <EmptyState
              icon={<CheckCircle2 />}
              title="现在没有待你处理的事项"
              description="Bot 请求权限、提问或计划需要审批时会出现在这里"
              compact
              action={
                <Button type="button" size="sm" variant="secondary" data-testid="btn-needs-back-chat" onClick={() => openChatTab()}>
                  <ArrowLeft className="size-3.5" />
                  返回聊天
                </Button>
              }
            />
          </div>
        )
      ) : (
        <div className="space-y-4" data-testid="bots-needs-groups">
          {groups.map((g) => {
            const label = g.bot ? g.bot.name : "其他";
            const emoji = g.bot ? avatarEmoji(g.bot.avatar) : "❔";
            const color = g.bot?.color || "#22d3ee";
            return (
              <section
                key={g.key}
                data-testid={`bots-needs-group-${g.key}`}
                className="rounded-xl border border-[rgba(148,178,255,0.12)] bg-[#070c1a]/60 p-3"
              >
                <div className="sticky top-0 z-10 -mx-1 mb-2 flex items-center gap-2 rounded-lg bg-[#070c1a]/90 px-1 py-1.5 backdrop-blur-sm">
                  <span
                    className="flex size-7 shrink-0 items-center justify-center rounded-full text-sm leading-none"
                    style={{ backgroundColor: `${color}22`, boxShadow: `inset 0 0 0 1px ${color}55` }}
                    aria-hidden="true"
                  >
                    {emoji}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-slate-100" title={label}>
                    {label}
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-orange-400/35 bg-orange-500/12 px-2 py-px text-[11px] font-medium text-orange-200">
                    {g.needs.length}
                  </span>
                </div>
                {g.bot ? (
                  <div className="-mx-3">
                    <NeedsStrip botId={g.botId} />
                  </div>
                ) : (
                  <div className="space-y-2">
                    {g.memberBotIds.map((id) => (
                      <div key={id} className="-mx-3">
                        <NeedsStrip botId={id} />
                      </div>
                    ))}
                    {g.hasEmptyBotId && groups.length === 1 ? (
                      <div className="-mx-3">
                        <NeedsStrip />
                      </div>
                    ) : null}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
