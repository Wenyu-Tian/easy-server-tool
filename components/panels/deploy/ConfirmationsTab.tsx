"use client";

import * as React from "react";
import {
  AlertTriangle,
  ChevronRight,
  Clock,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { errorMessage } from "@/lib/api";
import { listConfirmations } from "@/lib/panels/deploy/api";
import {
  actionLabel,
  asArray,
  confirmStatusMeta,
  fmtTime,
  riskMeta,
  type Confirmation,
  type NotifyType,
} from "@/lib/panels/deploy/types";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ErrorBanner, LoadingBlock, StatusBadge } from "./shared";
import { ConfirmPage } from "./ConfirmPage";

export interface ConfirmationsTabProps {
  notify: (msg: string, type?: NotifyType) => void;
  onChanged: () => void;
  refreshTick: number;
  /** 外部深链指定的确认 ID（来自 ?confirm=）。 */
  focusId?: string | null;
  onFocusHandled?: () => void;
}

export function ConfirmationsTab({ notify, onChanged, refreshTick, focusId, onFocusHandled }: ConfirmationsTabProps) {
  const [mode, setMode] = React.useState<"pending" | "all">("pending");
  const [items, setItems] = React.useState<Confirmation[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const [selectedId, setSelectedId] = React.useState<string | null>(null);

  // 深链：自动打开对应确认页
  React.useEffect(() => {
    if (focusId) {
      setSelectedId(focusId);
      onFocusHandled?.();
    }
  }, [focusId, onFocusHandled]);

  const load = React.useCallback(
    async (silent = false, targetMode: "pending" | "all" = mode) => {
      if (!silent) setLoading(true);
      setError("");
      try {
        const res = await listConfirmations(targetMode);
        setItems(asArray(res.items));
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [mode],
  );

  React.useEffect(() => {
    void load();
  }, [load, refreshTick]);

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
        <Button type="button" variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} /> 刷新
        </Button>
      </div>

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
            return (
              <button
                key={c.id}
                type="button"
                data-testid={`deploy-confirmation-row-${c.id}`}
                onClick={() => setSelectedId(c.id)}
                className={cn(
                  "glass-subtle group flex w-full items-start gap-3 rounded-2xl px-3.5 py-3 text-left transition-all hover:border-cyan-400/35 hover:bg-cyan-400/[0.04]",
                  c.status === "pending" && "border-amber-400/25",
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
