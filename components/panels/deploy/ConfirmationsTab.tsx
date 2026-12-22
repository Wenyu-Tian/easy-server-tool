"use client";

import * as React from "react";
import {
  AlertTriangle,
  BellRing,
  ChevronRight,
  Clock,
  Loader2,
  Radio,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { errorMessage } from "@/lib/api";
import { CONSOLE_EVENTS_URL, listConfirmations } from "@/lib/panels/deploy/api";
import {
  actionLabel,
  asArray,
  confirmStatusMeta,
  fmtTime,
  riskMeta,
  type Confirmation,
  type DeployFeatures,
  type NotifyType,
} from "@/lib/panels/deploy/types";
import { useDeployEventStream, useDeployEvents, type RealtimeMode } from "@/lib/panels/deploy/realtime";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ErrorBanner, InfoBanner, LoadingBlock, StatusBadge } from "./shared";
import { ConfirmPage } from "./ConfirmPage";

export interface IncomingConfirmNotice {
  id?: string;
  title?: string;
  summary?: string;
  action?: string;
  count: number;
  ts: string;
}

export interface ConfirmationsTabProps {
  notify: (msg: string, type?: NotifyType) => void;
  onChanged: () => void;
  refreshTick: number;
  /** 外部深链指定的确认 ID（来自 ?confirm=）。 */
  focusId?: string | null;
  onFocusHandled?: () => void;
  /** 后端能力标记（SSE 是否可用）。 */
  features?: DeployFeatures;
  /** 来自 DeployPanel 全局事件流的实时到达通知（如轮询兜底或页面级 SSE）。 */
  incoming?: IncomingConfirmNotice | null;
  onIncomingDismiss?: () => void;
}

export function ConfirmationsTab({
  notify,
  onChanged,
  refreshTick,
  focusId,
  onFocusHandled,
  features,
  incoming,
  onIncomingDismiss,
}: ConfirmationsTabProps) {
  const [mode, setMode] = React.useState<"pending" | "all">("pending");
  const [items, setItems] = React.useState<Confirmation[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [liveMode, setLiveMode] = React.useState<RealtimeMode>(features?.sse ? "idle" : "polling");
  const [newIds, setNewIds] = React.useState<Set<string>>(() => new Set());
  const [liveHint, setLiveHint] = React.useState("");
  const prevIdsRef = React.useRef<Set<string>>(new Set());
  const initialLoadedRef = React.useRef(false);

  // 页签级实时到达提示：SSE 连接 + 轮询兜底（每 5 秒检查 pending 数量；页面隐藏时暂停）。
  useDeployEventStream(features?.sse ? CONSOLE_EVENTS_URL : null, {
    enabled: Boolean(features?.sse) && mode === "pending" && !selectedId,
    onEvent: (ev) => {
      const kind = (ev.kind || "").toLowerCase();
      if (!kind.includes("confirm")) return;
      const status = (ev.status || "").toLowerCase();
      if (status && status !== "pending" && status !== "created") return;
      setLiveHint(`收到新事件（${fmtTime(ev.ts || new Date().toISOString())}）`);
      void load(true, "pending");
    },
    onModeChange: (m) => {
      if (m === "sse") setLiveMode("sse");
      else if (m === "polling") setLiveMode("polling");
    },
  });

  useDeployEvents((ev) => {
    const kind = `${ev.kind || ""} ${ev.type || ""}`.toLowerCase();
    if (kind.includes("confirm")) {
      void load(true, "pending");
    }
  }, !selectedId);

  // 深链：自动打开对应确认页
  React.useEffect(() => {
    if (focusId) {
      setSelectedId(focusId);
      onFocusHandled?.();
    }
  }, [focusId, onFocusHandled]);

  // 对比新旧列表，标记“新到达”的待确认行。
  const applyItems = React.useCallback(
    (next: Confirmation[]) => {
      const prev = prevIdsRef.current;
      const pendingNext = next.filter((c) => c.status === "pending");
      if (!initialLoadedRef.current) {
        initialLoadedRef.current = true;
        prevIdsRef.current = new Set(pendingNext.map((c) => c.id));
        setItems(next);
        return;
      }
      const fresh = pendingNext.filter((c) => !prev.has(c.id));
      if (fresh.length > 0) {
        setNewIds((cur) => {
          const s = new Set(cur);
          for (const f of fresh) s.add(f.id);
          return s;
        });
        const first = fresh[0];
        const msg = `收到 ${fresh.length} 个新的待确认请求：${first.title || actionLabel(first.action)}`;
        setLiveHint(msg);
      }
      prevIdsRef.current = new Set(pendingNext.map((c) => c.id));
      setItems(next);
    },
    [notify],
  );

  const load = React.useCallback(
    async (silent = false, targetMode: "pending" | "all" = mode) => {
      if (!silent) setLoading(true);
      setError("");
      try {
        const res = await listConfirmations(targetMode);
        applyItems(asArray(res.items));
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [mode, applyItems],
  );

  React.useEffect(() => {
    void load();
  }, [load, refreshTick]);

  // 轮询兜底：pending 模式下每 5 秒静默刷新一次，检测到新的待确认时高亮并提示。
  React.useEffect(() => {
    if (mode !== "pending" || selectedId) return;
    const tick = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      void load(true, "pending");
    };
    const timer = window.setInterval(tick, 5000);
    return () => window.clearInterval(timer);
  }, [mode, selectedId, load]);

  const switchMode = (next: "pending" | "all") => {
    if (next === mode) return;
    setMode(next);
  };

  if (selectedId) {
    return (
      <div data-testid="deploy-confirmations-tab">
        <ConfirmPage
          id={selectedId}
          notify={notify}
          onBack={() => {
            setSelectedId(null);
            void load();
            onChanged();
          }}
          onDecided={() => {
            void load(true);
            onChanged();
          }}
        />
      </div>
    );
  }

  return (
    <div className="space-y-3" data-testid="deploy-confirmations-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="glass-subtle inline-flex items-center gap-1 rounded-2xl p-1" role="tablist" aria-label="确认状态筛选">
          <button
            type="button"
            data-testid="deploy-confirmations-filter-pending"
            data-active={mode === "pending" ? "true" : "false"}
            onClick={() => switchMode("pending")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition-all",
              mode === "pending"
                ? "bg-gradient-to-r from-cyan-400/20 to-violet-400/15 text-cyan-100 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.35)]"
                : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200",
            )}
          >
            <ShieldAlert className="size-3.5" /> 待确认
          </button>
          <button
            type="button"
            data-testid="deploy-confirmations-filter-all"
            data-active={mode === "all" ? "true" : "false"}
            onClick={() => switchMode("all")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition-all",
              mode === "all"
                ? "bg-gradient-to-r from-cyan-400/20 to-violet-400/15 text-cyan-100 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.35)]"
                : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200",
            )}
          >
            <Clock className="size-3.5" /> 全部
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span
            data-testid="deploy-confirmations-live"
            data-mode={liveMode}
            className={cn(
              "inline-flex items-center gap-1 rounded-full border px-2 py-1 text-[10.5px] font-medium",
              liveMode === "sse"
                ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-300"
                : "border-sky-400/30 bg-sky-400/10 text-sky-300",
            )}
            title={liveMode === "sse" ? "已连接实时事件流（SSE）" : "每 5 秒自动检查新的待确认请求（轮询兜底）"}
          >
            {liveMode === "sse" ? <Radio className="size-3" /> : <RefreshCw className="size-3 animate-spin [animation-duration:3s]" />}
            {liveMode === "sse" ? "实时推送" : "自动检查新请求"}
          </span>
          <Button type="button" variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} /> 刷新
          </Button>
        </div>
      </div>

      {/* 新到达到达提示（SSE 或轮询兜底检测到新请求时显示） */}
      {incoming && incoming.count > 0 ? (
        <div
          data-testid="deploy-confirm-incoming"
          className="flex flex-wrap items-center gap-2 rounded-xl border border-amber-400/35 bg-amber-400/[0.08] px-3 py-2 text-xs text-amber-100"
        >
          <BellRing className="size-4 shrink-0 text-amber-300" />
          <span className="min-w-0 flex-1">
            有 <span className="mono font-semibold">{incoming.count}</span> 个新的待确认请求到达
            {incoming.title ? `（${incoming.title}）` : ""}，请查看并决定是否执行。
          </span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="deploy-confirm-incoming-view"
            onClick={() => {
              if (incoming.id) setSelectedId(incoming.id);
              onIncomingDismiss?.();
            }}
          >
            查看
          </Button>
          <Button type="button" variant="ghost" size="sm" data-testid="deploy-confirm-incoming-dismiss" onClick={() => onIncomingDismiss?.()}>
            忽略
          </Button>
        </div>
      ) : null}
      {liveHint ? (
        <InfoBanner tone="amber" testId="deploy-confirm-live-hint" className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <BellRing className="size-3.5 shrink-0" />
            <span className="break-words">{liveHint}</span>
          </span>
          <button
            type="button"
            className="shrink-0 text-[11px] text-amber-200/80 underline-offset-2 hover:underline"
            onClick={() => {
              setLiveHint("");
              setNewIds(new Set());
            }}
          >
            知道了
          </button>
        </InfoBanner>
      ) : null}

      <ErrorBanner message={error} onRetry={() => void load()} testId="deploy-confirmations-error" />

      {loading && items.length === 0 ? (
        <LoadingBlock label="正在加载待确认请求…" testId="deploy-confirmations-loading" />
      ) : items.length === 0 ? (
        <div
          className="glass-subtle flex min-h-[180px] flex-col items-center justify-center gap-2 rounded-2xl px-4 text-center"
          data-testid="deploy-confirmations-empty"
        >
          <span className="flex size-12 items-center justify-center rounded-2xl bg-emerald-400/10 text-emerald-300 ring-1 ring-inset ring-emerald-400/25">
            <ShieldCheck className="size-6" />
          </span>
          <div className="text-sm font-semibold text-slate-100">
            {mode === "pending" ? "没有待确认的操作" : "暂无确认记录"}
          </div>
          <div className="max-w-md text-xs leading-relaxed text-slate-400">
            {mode === "pending"
              ? "当 AI 请求绑定域名、恢复数据、删除应用等高风险操作时，会出现在这里等待你确认。"
              : "已处理的确认请求会保留在这里，方便回溯。"}
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          {items.map((c) => {
            const meta = confirmStatusMeta(c.status);
            const risk = c.risk ? riskMeta(c.risk) : null;
            const isNew = newIds.has(c.id) && c.status === "pending";
            const remainingMs = c.status === "pending" && c.expiresAt ? Date.parse(c.expiresAt) - Date.now() : NaN;
            const expiringSoon = Number.isFinite(remainingMs) && remainingMs > 0 && remainingMs < 5 * 60 * 1000;
            return (
              <button
                key={c.id}
                type="button"
                data-testid={`deploy-confirmation-row-${c.id}`}
                data-new={isNew ? "true" : "false"}
                onClick={() => {
                  setNewIds((cur) => {
                    if (!cur.has(c.id)) return cur;
                    const next = new Set(cur);
                    next.delete(c.id);
                    return next;
                  });
                  setSelectedId(c.id);
                }}
                className={cn(
                  "glass-subtle group flex w-full items-start gap-3 rounded-2xl px-3.5 py-3 text-left transition-all hover:border-cyan-400/35 hover:bg-cyan-400/[0.04]",
                  c.status === "pending" && "border-amber-400/25",
                  isNew && "border-amber-300/60 bg-amber-400/[0.07] shadow-[0_0_0_1px_rgba(251,191,36,0.25)]",
                )}
              >
                <span
                  className={cn(
                    "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl ring-1 ring-inset",
                    c.status === "pending"
                      ? "bg-amber-400/10 text-amber-300 ring-amber-400/30"
                      : "bg-white/[0.04] text-slate-400 ring-white/10",
                  )}
                >
                  {c.requiresSecond ? <AlertTriangle className="size-4" /> : <ShieldAlert className="size-4" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-sm font-semibold text-slate-100">{c.title || actionLabel(c.action)}</span>
                    <StatusBadge meta={meta} />
                    {risk ? <StatusBadge meta={risk} /> : null}
                    {c.requiresSecond ? (
                      <span className="rounded-full border border-rose-400/30 bg-rose-400/[0.08] px-1.5 py-0.5 text-[10px] text-rose-200">
                        高风险 · 二次确认
                      </span>
                    ) : null}
                    {isNew ? (
                      <span
                        data-testid={`deploy-confirmation-new-${c.id}`}
                        className="inline-flex items-center gap-1 rounded-full border border-amber-300/50 bg-amber-400/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-100"
                      >
                        <BellRing className="size-3" /> 新到达
                      </span>
                    ) : null}
                    {expiringSoon ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-rose-400/30 bg-rose-400/[0.08] px-1.5 py-0.5 text-[10px] text-rose-200">
                        <Clock className="size-3" /> 即将过期
                      </span>
                    ) : null}
                  </span>
                  {c.summary ? (
                    <span className="mt-1 block line-clamp-2 break-words text-xs leading-relaxed text-slate-400">{c.summary}</span>
                  ) : null}
                  <span className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] text-slate-500">
                    <span>{actionLabel(c.action)}</span>
                    {c.appId ? <span className="mono">应用 {c.appId}</span> : null}
                    <span>创建 {fmtTime(c.createdAt)}</span>
                    {c.status === "pending" && c.expiresAt ? <span>过期 {fmtTime(c.expiresAt)}</span> : null}
                    <span className="mono">{c.id}</span>
                  </span>
                </span>
                <ChevronRight className="mt-1 size-4 shrink-0 text-slate-500 transition-colors group-hover:text-cyan-300" />
              </button>
            );
          })}
        </div>
      )}
      {loading && items.length > 0 ? (
        <div className="flex items-center justify-center gap-1.5 text-[11px] text-slate-500">
          <Loader2 className="size-3 animate-spin" /> 正在刷新…
        </div>
      ) : null}
    </div>
  );
}
