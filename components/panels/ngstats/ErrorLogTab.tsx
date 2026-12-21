"use client";

import * as React from "react";
import { AlertTriangle, Copy, Loader2, RefreshCw, ScrollText, Terminal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { cn, copyToClipboard, formatBytes } from "@/lib/utils";
import {
  errMsg,
  fmtFullTime,
  fmtNumber,
  statsApi,
  type ErrorsResponse,
  type LogFileInfo,
  type StatsRange,
} from "./types";

const LEVEL_STYLES: Record<string, { bg: string; text: string; border: string; label: string }> = {
  emerg: { bg: "bg-rose-500/20", text: "text-rose-200", border: "border-rose-400/40", label: "emerg" },
  alert: { bg: "bg-rose-500/20", text: "text-rose-200", border: "border-rose-400/40", label: "alert" },
  crit: { bg: "bg-rose-500/15", text: "text-rose-300", border: "border-rose-400/30", label: "crit" },
  error: { bg: "bg-rose-500/10", text: "text-rose-300", border: "border-rose-400/25", label: "error" },
  warn: { bg: "bg-amber-500/10", text: "text-amber-300", border: "border-amber-400/25", label: "warn" },
  notice: { bg: "bg-sky-500/10", text: "text-sky-300", border: "border-sky-400/25", label: "notice" },
  info: { bg: "bg-cyan-500/10", text: "text-cyan-300", border: "border-cyan-400/25", label: "info" },
  debug: { bg: "bg-slate-500/10", text: "text-slate-400", border: "border-slate-500/25", label: "debug" },
  unknown: { bg: "bg-slate-500/10", text: "text-slate-400", border: "border-slate-500/25", label: "unknown" },
};

const LEVEL_ORDER = ["emerg", "alert", "crit", "error", "warn", "notice", "info", "debug", "unknown"];

function levelStyle(level: string) {
  return LEVEL_STYLES[level] || { bg: "bg-slate-500/10", text: "text-slate-300", border: "border-slate-500/25", label: level };
}

export interface ErrorLogTabProps {
  hostId: string;
  range: StatsRange;
  logFile?: string;
  refreshTick: number;
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

export function ErrorLogTab({ hostId, range, logFile, refreshTick, onNotify }: ErrorLogTabProps) {
  const [data, setData] = React.useState<ErrorsResponse | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [levelFilter, setLevelFilter] = React.useState<string | null>(null);
  const [tick, setTick] = React.useState(0);
  const [copied, setCopied] = React.useState(false);
  const seqRef = React.useRef(0);

  const load = React.useCallback(
    async (force: boolean) => {
      if (!hostId) return;
      const seq = ++seqRef.current;
      setLoading(true);
      setError(null);
      try {
        let url = `/errors?hostId=${encodeURIComponent(hostId)}&range=${encodeURIComponent(range)}&limit=100`;
        if (logFile && logFile !== "all" && logFile.includes("error")) url += `&logFile=${encodeURIComponent(logFile)}`;
        if (force) url += "&refresh=1";
        const res = await statsApi<ErrorsResponse>(url);
        if (seq !== seqRef.current) return;
        setData(res);
      } catch (err) {
        if (seq !== seqRef.current) return;
        setError(errMsg(err));
      } finally {
        if (seq === seqRef.current) setLoading(false);
      }
    },
    [hostId, range, logFile],
  );

  React.useEffect(() => {
    void load(false);
  }, [load, refreshTick, tick]);

  // By default, recent-lines list hides noisy notice/info/debug lines when
  // more severe levels exist; the level chips let the user inspect any level.
  const noiseLevels = React.useMemo(() => new Set(["notice", "info", "debug"]), []);
  const hasSevere = React.useMemo(() => {
    if (!data) return false;
    return !!data.lines.some((l) => !noiseLevels.has(l.level) && l.level !== "unknown");
  }, [data, noiseLevels]);
  const [showNoise, setShowNoise] = React.useState(false);
  React.useEffect(() => {
    setShowNoise(false);
  }, [hostId, range, logFile]);
  const lines = React.useMemo(() => {
    if (!data) return [];
    if (levelFilter) return data.lines.filter((l) => l.level === levelFilter);
    if (hasSevere && !showNoise) return data.lines.filter((l) => !noiseLevels.has(l.level));
    return data.lines;
  }, [data, levelFilter, noiseLevels, hasSevere, showNoise]);

  const topMessages = React.useMemo(() => {
    const all = data?.topMessages || [];
    if (!hasSevere) return all;
    const severe = all.filter((m) => !noiseLevels.has(m.level || ""));
    return severe.length > 0 ? severe : all;
  }, [data, hasSevere, noiseLevels]);

  const orderedLevels = React.useMemo(() => {
    if (!data) return [];
    const seen = Object.keys(data.byLevel);
    return [...LEVEL_ORDER.filter((l) => seen.includes(l)), ...seen.filter((l) => !LEVEL_ORDER.includes(l))];
  }, [data]);

  const copyAll = async () => {
    if (!data) return;
    const text = lines.map((l) => l.raw || `${l.ts || ""} [${l.level}] ${l.message}`).join("\n");
    const ok = await copyToClipboard(text);
    setCopied(ok);
    window.setTimeout(() => setCopied(false), 1500);
    if (!ok) onNotify?.("复制失败，请检查浏览器剪贴板权限", "error");
  };

  if (loading && !data) {
    return (
      <div className="glass-subtle flex min-h-[260px] flex-col items-center justify-center gap-3 rounded-2xl text-sm text-slate-400" data-testid="stats-errors-loading">
        <Loader2 className="size-5 animate-spin text-cyan-300" />
        正在读取错误日志…
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="glass-subtle flex min-h-[260px] flex-col items-center justify-center gap-3 rounded-2xl px-4 text-center" data-testid="stats-errors-error">
        <span className="flex size-12 items-center justify-center rounded-2xl bg-rose-500/15 text-rose-300 ring-1 ring-inset ring-rose-400/30">
          <AlertTriangle className="size-6" />
        </span>
        <div className="text-sm font-medium text-rose-100">读取错误日志失败</div>
        <div className="max-w-md break-all text-xs text-rose-200/80">{error}</div>
        <Button type="button" size="sm" variant="secondary" onClick={() => void load(true)}>
          <RefreshCw className="size-3.5" />
          重试
        </Button>
      </div>
    );
  }

  const available = data?.available !== false && (data?.linesParsed ?? 0) > 0;
  const notices = data?.notices || [];

  return (
    <div className="space-y-3" data-testid="stats-errors-panel">
      {notices.length > 0 ? (
        <div className="flex flex-col gap-1 rounded-xl border border-amber-400/20 bg-amber-500/[0.06] px-3 py-2 text-[11px] text-amber-200/90">
          {notices.map((n, i) => (
            <div key={i} className="flex items-start gap-1.5">
              <AlertTriangle className="mt-0.5 size-3 shrink-0 text-amber-300" />
              <span className="break-all">{n}</span>
            </div>
          ))}
        </div>
      ) : null}

      {!available ? (
        <div className="glass-subtle rounded-2xl" data-testid="stats-errors-empty">
          <EmptyState
            compact
            icon={<ScrollText />}
            title="没有可用的错误日志"
            description={
              data?.sourcePaths && data.sourcePaths.length > 0
                ? `已发现错误日志 ${data.sourcePaths.join("、")}，但当前时间范围内没有匹配的记录。`
                : "未在 Nginx 配置中发现可读取的错误日志文件，或当前时间范围内没有错误记录。"
            }
            action={
              <Button type="button" size="sm" variant="secondary" onClick={() => void load(true)}>
                <RefreshCw className="size-3.5" />
                重新读取
              </Button>
            }
          />
        </div>
      ) : (
        <>
          {/* Level summary */}
          <div className="glass-subtle rounded-2xl p-3.5" data-testid="stats-errors-summary">
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-100">
                <Terminal className="size-3.5 text-cyan-300" />
                级别统计
                <span className="mono rounded-full bg-white/[0.06] px-1.5 py-px text-[10px] font-normal text-slate-400">
                  共 {fmtNumber(data?.total || 0)} 条
                </span>
                {data?.rangeLabel ? <span className="text-[10.5px] font-normal text-slate-500">· {data.rangeLabel}</span> : null}
              </div>
              <span className="mono truncate text-[10.5px] text-slate-500" title={(data?.sourcePaths || []).join("\n")}>
                {(data?.sourcePaths || []).join(" · ")}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => setLevelFilter(null)}
                className={cn(
                  "mono inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] tabular-nums transition-colors",
                  levelFilter === null ? "border-cyan-400/45 bg-cyan-400/10 text-cyan-200" : "border-white/[0.08] text-slate-300 hover:bg-white/[0.05]",
                )}
                data-testid="stats-errors-level-all"
              >
                全部
                <span className="text-slate-400">{fmtNumber(data?.total || 0)}</span>
              </button>
              {orderedLevels.map((lv) => {
                const st = levelStyle(lv);
                const active = levelFilter === lv;
                return (
                  <button
                    key={lv}
                    type="button"
                    onClick={() => setLevelFilter((cur) => (cur === lv ? null : lv))}
                    className={cn(
                      "mono inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] tabular-nums transition-all",
                      st.bg,
                      st.text,
                      st.border,
                      active ? "ring-2 ring-cyan-400/40" : "opacity-90 hover:opacity-100",
                    )}
                    data-testid={`stats-errors-level-${lv}`}
                  >
                    {st.label}
                    <span className="opacity-80">{fmtNumber(data?.byLevel[lv] || 0)}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Top message templates */}
          <div className="glass-subtle rounded-2xl" data-testid="stats-errors-top">
            <div className="flex items-center justify-between border-b border-white/[0.06] px-3.5 py-2.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-100">
                <AlertTriangle className="size-3.5 text-amber-300" />
                Top 错误模板
              </div>
              <span className="text-[10.5px] text-slate-500">已归一化数字 / IP / 引号内容</span>
            </div>
            {topMessages.length === 0 ? (
              <div className="px-3.5 py-6 text-center text-xs text-slate-500">暂无错误模板</div>
            ) : (
              <ul className="divide-y divide-white/[0.04]">
                {topMessages.slice(0, 10).map((m, i) => {
                  const st = levelStyle(m.level || "error");
                  return (
                    <li key={i} className="px-3.5 py-2.5" data-testid={`stats-error-pattern-${i}`}>
                      <div className="flex items-start gap-2">
                        <span className={cn("mono mt-0.5 shrink-0 rounded border px-1.5 py-px text-[10px]", st.bg, st.text, st.border)}>{st.label}</span>
                        <span className="mono min-w-0 flex-1 break-all text-[11.5px] leading-relaxed text-slate-200">{m.pattern}</span>
                        <span className="mono shrink-0 rounded-full bg-white/[0.06] px-2 py-0.5 text-[10.5px] tabular-nums text-slate-200">×{fmtNumber(m.count)}</span>
                      </div>
                      <div className="mono mt-1 break-all pl-1 text-[10.5px] text-slate-500" title="样例">
                        样例：{m.sample}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Recent log lines */}
          <div className="glass-subtle rounded-2xl" data-testid="stats-errors-recent">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] px-3.5 py-2.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-100">
                <ScrollText className="size-3.5 text-cyan-300" />
                最近错误日志
                <span className="mono rounded-full bg-white/[0.06] px-1.5 py-px text-[10px] font-normal text-slate-400">{fmtNumber(lines.length)} 行</span>
                {loading ? <Loader2 className="size-3.5 animate-spin text-cyan-300" /> : null}
                {!levelFilter && hasSevere ? (
                  <label className="flex cursor-pointer items-center gap-1.5 text-[10.5px] font-normal text-slate-400" title="同时显示 notice / info / debug 等提示性日志">
                    <input
                      type="checkbox"
                      checked={showNoise}
                      onChange={(e) => setShowNoise(e.target.checked)}
                      className="size-3 accent-cyan-400"
                      data-testid="stats-errors-show-noise"
                    />
                    含提示日志
                  </label>
                ) : null}
              </div>
              <div className="flex items-center gap-1.5">
                <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px]" onClick={() => void copyAll()} disabled={lines.length === 0}>
                  <Copy className="size-3.5" />
                  {copied ? "已复制" : "复制"}
                </Button>
                <Button type="button" size="sm" variant="secondary" className="h-7 px-2 text-[11px]" onClick={() => void load(true)} disabled={loading} data-testid="stats-errors-refresh">
                  <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
                  刷新
                </Button>
              </div>
            </div>
            <div className="scrollbar-thin max-h-[420px] overflow-auto p-2 font-mono text-[11px] leading-relaxed" data-testid="stats-errors-list">
              {lines.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-500">当前筛选条件下没有错误日志</div>
              ) : (
                <ol className="space-y-0.5">
                  {lines.map((l, i) => {
                    const st = levelStyle(l.level);
                    return (
                      <li key={i} className="flex items-start gap-2 rounded-md px-2 py-1 hover:bg-white/[0.03]">
                        <span className="w-[118px] shrink-0 truncate text-[10.5px] tabular-nums text-slate-500" title={l.ts}>
                          {l.ts ? fmtFullTime(l.ts) : "—"}
                        </span>
                        <span className={cn("shrink-0 rounded border px-1.5 text-[10px]", st.bg, st.text, st.border)}>{l.level}</span>
                        <span className="min-w-0 flex-1 break-all text-slate-300">{l.message}</span>
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>
          </div>
        </>
      )}
      {data?.truncated ? (
        <div className="text-center text-[10.5px] text-slate-500">
          样本已截断；完整内容请查看目标主机上的错误日志文件{data.sourcePaths.length ? `（${data.sourcePaths.map((p) => `${p}`).join("、")}）` : ""}
        </div>
      ) : null}
    </div>
  );
}

// re-export helper for potential future use
export { formatBytes };
