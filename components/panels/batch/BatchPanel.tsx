"use client";

import * as React from "react";
import {
  AlertTriangle,
  Ban,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock,
  Copy,
  Download,
  FileJson,
  History,
  ListChecks,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Server,
  Settings2,
  SquareTerminal,
  Timer,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api, errorMessage } from "@/lib/api";
import type { HostPublic, Snippet } from "@/lib/types";
import { cn, copyToClipboard, formatDateTime } from "@/lib/utils";
import type {
  BatchCounts,
  BatchExecution,
  BatchExecutionStatus,
  BatchExecutionSummary,
  BatchHostResult,
  BatchResultStatus,
} from "@/lib/batch/types";

export interface BatchPanelProps {
  /** 可选：外部传入的主机列表；不传则自行请求 /api/hosts */
  hosts?: HostPublic[];
  /** 可选：通知回调；不传则使用 sonner toast */
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

const POLL_MS = 600;
const HISTORY_POLL_MS = 5000;

const PRESET_COMMANDS: { label: string; command: string }[] = [
  { label: "uname -a", command: "uname -a" },
  { label: "df -h", command: "df -h" },
  { label: "uptime", command: "uptime" },
  { label: "free -m", command: "free -m" },
  { label: "whoami", command: "whoami" },
  { label: "docker ps", command: "docker ps" },
];

const RESULT_META: Record<
  BatchResultStatus,
  {
    label: string;
    badge: "success" | "destructive" | "warning" | "default" | "secondary";
    icon: React.ComponentType<{ className?: string }>;
    border: string;
    dot: string;
  }
> = {
  pending: {
    label: "等待中",
    badge: "secondary",
    icon: CircleDashed,
    border: "border-[rgba(148,178,255,0.1)]",
    dot: "bg-slate-500",
  },
  running: {
    label: "运行中",
    badge: "default",
    icon: Loader2,
    border: "border-cyan-400/30",
    dot: "bg-cyan-400",
  },
  success: {
    label: "成功",
    badge: "success",
    icon: CircleCheck,
    border: "border-emerald-400/25",
    dot: "bg-emerald-400",
  },
  error: {
    label: "失败",
    badge: "destructive",
    icon: CircleX,
    border: "border-rose-400/30",
    dot: "bg-rose-400",
  },
  timeout: {
    label: "超时",
    badge: "warning",
    icon: Timer,
    border: "border-amber-400/30",
    dot: "bg-amber-400",
  },
};

function formatMs(ms?: number): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return "-";
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return `${m}m ${s}s`;
}

function formatTime(iso?: string): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleTimeString("zh-CN", { hour12: false });
}

function countsOf(results: BatchHostResult[]): BatchCounts {
  const c: BatchCounts = { success: 0, error: 0, timeout: 0, running: 0, pending: 0 };
  for (const r of results) {
    if (r.status in c) c[r.status] += 1;
  }
  return c;
}

function useNotify(onNotify?: BatchPanelProps["onNotify"]) {
  return React.useCallback(
    (msg: string, type: "info" | "success" | "error" = "info") => {
      if (onNotify) onNotify(msg, type);
      else if (type === "success") toast.success(msg);
      else if (type === "error") toast.error(msg);
      else toast.info(msg);
    },
    [onNotify],
  );
}

function HostDot({ status }: { status?: HostPublic["lastStatus"] }) {
  const cls = status === "online" ? "status-online" : status === "offline" ? "status-offline" : "status-unknown";
  return <span className={cn("status-dot", cls)} data-static="true" aria-hidden="true" />;
}

/* ------------------------------ 终端风格输出块 ------------------------------ */

function OutputBlock({
  label,
  text,
  tone,
  testId,
}: {
  label: string;
  text: string;
  tone: "stdout" | "stderr";
  testId?: string;
}) {
  const [copied, setCopied] = React.useState(false);
  const copy = async () => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } else {
      toast.error("复制失败");
    }
  };
  return (
    <div
      data-testid={testId}
      className={cn(
        "overflow-hidden rounded-lg border",
        tone === "stderr" ? "border-rose-400/20 bg-[#160a10]" : "border-[rgba(148,178,255,0.1)] bg-[#04070f]",
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-white/[0.05] px-2.5 py-1">
        <span
          className={cn(
            "flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.14em]",
            tone === "stderr" ? "text-rose-300/80" : "text-slate-500",
          )}
        >
          <span className={cn("size-1.5 rounded-full", tone === "stderr" ? "bg-rose-400" : "bg-emerald-400/70")} />
          {label}
        </span>
        <button
          type="button"
          onClick={() => void copy()}
          aria-label={`复制 ${label}`}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-slate-200"
        >
          {copied ? <Check className="size-3 text-emerald-400" /> : <Copy className="size-3" />}
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre
        className={cn(
          "mono scrollbar-thin max-h-64 overflow-auto whitespace-pre-wrap break-words px-3 py-2.5 text-[12px] leading-relaxed",
          tone === "stderr" ? "text-rose-200" : "text-slate-200",
        )}
      >
        {text || <span className="text-slate-600">（无输出）</span>}
      </pre>
    </div>
  );
}

/* ------------------------------ 单主机结果卡片 ------------------------------ */

function ResultCard({
  result,
  defaultOpen,
}: {
  result: BatchHostResult;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = React.useState(defaultOpen);
  const meta = RESULT_META[result.status];
  const Icon = meta.icon;
  const hasStderr = Boolean(result.stderr && result.stderr.length > 0);
  const hasStdout = Boolean(result.stdout && result.stdout.length > 0);

  React.useEffect(() => {
    if (result.status === "error" || result.status === "timeout") setOpen(true);
  }, [result.status]);

  const stdoutLines = result.stdout ? result.stdout.split("\n").filter((l) => l.length > 0).length : 0;
  const stderrLines = result.stderr ? result.stderr.split("\n").filter((l) => l.length > 0).length : 0;

  return (
    <div
      data-testid={`batch-result-${result.hostId}`}
      data-status={result.status}
      className={cn(
        "overflow-hidden rounded-xl border bg-[#0b1122]/80 transition-all duration-200",
        meta.border,
        result.status === "running" && "shadow-[0_0_24px_-14px_rgba(34,211,238,0.7)]",
      )}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-3 px-3.5 py-3 text-left transition-colors hover:bg-white/[0.025]"
      >
        {open ? (
          <ChevronDown className="size-3.5 shrink-0 text-slate-500" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0 text-slate-500" />
        )}
        <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-lg border", meta.border, "bg-white/[0.03]")}>
          {result.status === "running" ? (
            <Loader2 className="size-4 animate-spin text-cyan-300" />
          ) : (
            <Icon
              className={cn(
                "size-4",
                result.status === "success"
                  ? "text-emerald-300"
                  : result.status === "error"
                    ? "text-rose-300"
                    : result.status === "timeout"
                      ? "text-amber-300"
                      : "text-slate-500",
              )}
            />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-sm font-semibold text-slate-100">{result.hostName}</span>
            <Badge variant={meta.badge} data-testid={`batch-result-status-${result.hostId}`}>
              {result.status === "running" ? <Loader2 className="animate-spin" /> : <Icon />}
              {meta.label}
            </Badge>
            {result.exitCode !== undefined ? (
              <span
                className={cn(
                  "mono rounded border px-1.5 py-0.5 text-[10.5px] font-medium",
                  result.exitCode === 0
                    ? "border-emerald-400/20 bg-emerald-400/[0.07] text-emerald-300"
                    : "border-rose-400/25 bg-rose-400/[0.08] text-rose-300",
                )}
              >
                退出码 {result.exitCode}
              </span>
            ) : null}
          </div>
          <div className="mono mt-0.5 truncate text-xs text-slate-500">{result.host || "—"}</div>
        </div>
        <div className="hidden shrink-0 items-center gap-3 text-right text-[11px] text-slate-500 sm:flex">
          {result.startedAt ? (
            <span className="inline-flex items-center gap-1">
              <Clock className="size-3" />
              {formatTime(result.startedAt)}
            </span>
          ) : null}
          {result.durationMs !== undefined ? (
            <span className="mono inline-flex items-center gap-1 tabular-nums">
              <Timer className="size-3" />
              {formatMs(result.durationMs)}
            </span>
          ) : null}
          {hasStdout || hasStderr ? (
            <span className="mono hidden text-slate-600 md:inline">
              {stdoutLines > 0 ? `out ${stdoutLines}L` : ""}
              {stdoutLines > 0 && stderrLines > 0 ? " · " : ""}
              {stderrLines > 0 ? `err ${stderrLines}L` : ""}
            </span>
          ) : null}
        </div>
      </button>

      {open ? (
        <div className="space-y-2.5 border-t border-[rgba(148,178,255,0.07)] px-3.5 py-3">
          {result.error ? (
            <div
              data-testid={`batch-result-error-${result.hostId}`}
              className={cn(
                "flex items-start gap-2 rounded-lg border px-3 py-2 text-xs",
                result.status === "timeout"
                  ? "border-amber-400/25 bg-amber-400/[0.08] text-amber-200"
                  : "border-rose-400/25 bg-rose-500/[0.08] text-rose-200",
              )}
            >
              {result.status === "timeout" ? (
                <Timer className="mt-0.5 size-3.5 shrink-0" />
              ) : (
                <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
              )}
              <span className="break-words leading-relaxed">{result.error}</span>
            </div>
          ) : null}
          {result.status === "pending" ? (
            <div className="flex items-center gap-2 text-xs text-slate-500">
              <CircleDashed className="size-3.5" />
              排队等待执行（受并发数限制）…
            </div>
          ) : result.status === "running" ? (
            <div className="flex items-center gap-2 text-xs text-cyan-200/90">
              <Loader2 className="size-3.5 animate-spin" />
              正在执行命令，等待远端输出…
            </div>
          ) : (
            <>
              {hasStdout ? (
                <OutputBlock label="stdout" text={result.stdout} tone="stdout" testId={`batch-stdout-${result.hostId}`} />
              ) : null}
              {hasStderr ? (
                <OutputBlock label="stderr" text={result.stderr} tone="stderr" testId={`batch-stderr-${result.hostId}`} />
              ) : null}
              {!hasStdout && !hasStderr ? (
                <div className="rounded-lg border border-dashed border-white/[0.08] px-3 py-2.5 text-xs text-slate-500">
                  {result.status === "timeout" ? "命令在超时前未产生任何标准输出或标准错误。" : "命令已结束，没有任何标准输出或标准错误。"}
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------ 历史执行视图 ------------------------------ */

function HistoryView({
  history,
  loading,
  onRefresh,
  onSelect,
  onBack,
}: {
  history: BatchExecutionSummary[];
  loading: boolean;
  onRefresh: () => void;
  onSelect: (id: string) => void;
  onBack: () => void;
}) {
  return (
    <div data-testid="batch-history" className="rounded-2xl border border-[rgba(148,178,255,0.1)] bg-[#0b1122]/70">
      <div className="flex items-center justify-between gap-3 border-b border-[rgba(148,178,255,0.08)] px-4 py-3">
        <div className="flex items-center gap-2">
          <History className="size-4 text-cyan-300" />
          <h2 className="text-sm font-semibold text-slate-100">历史执行</h2>
          <span className="text-xs text-slate-500">最近 {history.length} 条（最多保留 50 条）</span>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" onClick={onRefresh} disabled={loading} aria-label="刷新历史">
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            刷新
          </Button>
          <Button size="sm" variant="ghost" onClick={onBack}>
            返回执行
          </Button>
        </div>
      </div>
      {loading && history.length === 0 ? (
        <div className="space-y-2 p-4">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="skeleton h-16 rounded-xl" />
          ))}
        </div>
      ) : history.length === 0 ? (
        <EmptyState
          compact
          icon={<History />}
          title="暂无历史执行记录"
          description="执行一次批量命令后，记录会保存在这里，方便回看各主机的输出。"
        />
      ) : (
        <div className="divide-y divide-[rgba(148,178,255,0.06)]">
          {history.map((h) => {
            const counts = h.counts || { success: 0, error: 0, timeout: 0, running: 0, pending: 0 };
            return (
              <button
                key={h.id}
                type="button"
                data-testid={`batch-history-row-${h.id}`}
                onClick={() => onSelect(h.id)}
                className="flex w-full flex-col gap-2 px-4 py-3 text-left transition-colors hover:bg-[rgba(148,178,255,0.05)] sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={h.status === "running" ? "default" : h.status === "canceled" ? "warning" : "secondary"}>
                      {h.status === "running" ? "运行中" : h.status === "canceled" ? "已取消" : "已完成"}
                    </Badge>
                    <span className="mono truncate text-sm text-slate-100">{h.command}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-500">
                    <span className="inline-flex items-center gap-1">
                      <Clock className="size-3" />
                      {formatDateTime(h.startedAt)}
                    </span>
                    <span>{h.total} 台主机</span>
                    {h.durationMs !== undefined ? <span className="mono">耗时 {formatMs(h.durationMs)}</span> : null}
                    <span className="mono text-slate-600">{h.id}</span>
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="rounded-full border border-emerald-400/25 bg-emerald-400/[0.08] px-2 py-0.5 text-emerald-300">
                    成功 {counts.success}
                  </span>
                  <span className="rounded-full border border-rose-400/25 bg-rose-400/[0.08] px-2 py-0.5 text-rose-300">
                    失败 {counts.error}
                  </span>
                  <span className="rounded-full border border-amber-400/25 bg-amber-400/[0.08] px-2 py-0.5 text-amber-300">
                    超时 {counts.timeout}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ------------------------------ 主组件 ------------------------------ */

export function BatchPanel({ hosts: hostsProp, onNotify }: BatchPanelProps = {}) {
  const notify = useNotify(onNotify);
  const [hosts, setHosts] = React.useState<HostPublic[]>(hostsProp || []);
  const [hostsLoading, setHostsLoading] = React.useState(!hostsProp);
  const [hostsError, setHostsError] = React.useState<string | null>(null);
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [hostQuery, setHostQuery] = React.useState("");
  const [command, setCommand] = React.useState("");
  const [timeoutMs, setTimeoutMs] = React.useState(15000);
  const [concurrency, setConcurrency] = React.useState(8);
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const [snippets, setSnippets] = React.useState<Snippet[]>([]);
  const [runningExecId, setRunningExecId] = React.useState<string | null>(null);
  const [execution, setExecution] = React.useState<BatchExecution | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const [canceling, setCanceling] = React.useState(false);
  const [execError, setExecError] = React.useState<string | null>(null);
  const [history, setHistory] = React.useState<BatchExecutionSummary[]>([]);
  const [historyLoading, setHistoryLoading] = React.useState(false);
  const [tab, setTab] = React.useState<"run" | "history">("run");
  const [viewingHistoryId, setViewingHistoryId] = React.useState<string | null>(null);
  const [historyDetailLoading, setHistoryDetailLoading] = React.useState(false);
  const [filterMode, setFilterMode] = React.useState<"all" | "failed">("all");
  const [resultSearch, setResultSearch] = React.useState("");
  const aliveRef = React.useRef(true);
  const lastToastRef = React.useRef(0);
  const commandRef = React.useRef<HTMLTextAreaElement | null>(null);

  React.useEffect(() => {
    if (hostsProp) {
      setHosts(hostsProp);
      setHostsLoading(false);
    }
  }, [hostsProp]);

  const loadHosts = React.useCallback(async () => {
    if (hostsProp) return;
    setHostsLoading(true);
    try {
      const res = await api<{ hosts: HostPublic[] }>("/api/hosts");
      if (!aliveRef.current) return;
      const list = res.hosts || [];
      setHosts(list);
      setHostsError(null);
      setSelected((prev) => {
        const valid = new Set(list.map((h) => h.id));
        const next = new Set(Array.from(prev).filter((id) => valid.has(id)));
        return next.size === prev.size ? prev : next;
      });
    } catch (err) {
      if (!aliveRef.current) return;
      const msg = errorMessage(err);
      setHostsError(msg);
      toast.error("加载主机列表失败", {
        description: msg,
        action: { label: "重试", onClick: () => void loadHosts() },
      });
    } finally {
      if (aliveRef.current) setHostsLoading(false);
    }
  }, [hostsProp]);

  const loadSnippets = React.useCallback(async () => {
    try {
      const res = await api<{ snippets: Snippet[] }>("/api/snippets");
      if (!aliveRef.current) return;
      setSnippets((res.snippets || []).filter((s) => s && s.command).slice(0, 12));
    } catch {
      /* 快捷命令接口不可用时仅使用内置预设 */
    }
  }, []);

  const loadHistory = React.useCallback(async (silent = false) => {
    if (!silent) setHistoryLoading(true);
    try {
      const res = await api<{ executions: BatchExecutionSummary[] }>("/api/batch/executions?limit=20");
      if (!aliveRef.current) return;
      setHistory(res.executions || []);
    } catch (err) {
      if (!aliveRef.current) return;
      if (!silent) {
        toast.error("加载执行历史失败", {
          description: errorMessage(err),
          action: { label: "重试", onClick: () => void loadHistory(false) },
        });
      }
    } finally {
      if (aliveRef.current && !silent) setHistoryLoading(false);
    }
  }, []);

  React.useEffect(() => {
    aliveRef.current = true;
    if (!hostsProp) void loadHosts();
    void loadSnippets();
    void loadHistory(true);
    const histTimer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (tab === "history") void loadHistory(true);
    }, HISTORY_POLL_MS);
    return () => {
      aliveRef.current = false;
      window.clearInterval(histTimer);
    };
  }, [hostsProp, loadHosts, loadSnippets, loadHistory, tab]);

  // 轮询当前运行任务
  React.useEffect(() => {
    if (!runningExecId) return;
    let stopped = false;
    let timer: number | null = null;
    const tick = async () => {
      try {
        const res = await api<{ execution: BatchExecution }>(`/api/batch/executions/${encodeURIComponent(runningExecId)}`);
        if (stopped || !aliveRef.current) return;
        const exec = res.execution;
        setExecution(exec);
        setExecError(null);
        if (exec.status !== "running") {
          setRunningExecId(null);
          void loadHistory(true);
          const c = countsOf(exec.results);
          const summary = `成功 ${c.success} / 失败 ${c.error} / 超时 ${c.timeout}`;
          if (exec.status === "canceled") {
            notify(`批量执行已取消 · ${summary}`, "info");
          } else {
            notify(`批量执行完成 · ${summary}`, c.error === 0 && c.timeout === 0 ? "success" : "info");
          }
          return;
        }
        timer = window.setTimeout(tick, POLL_MS);
      } catch (err) {
        if (stopped || !aliveRef.current) return;
        const msg = errorMessage(err);
        setExecError(msg);
        const ts = Date.now();
        if (ts - lastToastRef.current > 10000) {
          lastToastRef.current = ts;
          toast.error("获取执行进度失败", {
            description: msg,
            action: { label: "重试", onClick: () => void tick() },
          });
        }
        timer = window.setTimeout(tick, 1500);
      }
    };
    void tick();
    return () => {
      stopped = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [runningExecId, loadHistory, notify]);

  // 打开历史详情
  const openHistoryDetail = React.useCallback(async (id: string) => {
    setViewingHistoryId(id);
    setHistoryDetailLoading(true);
    setTab("run");
    setResultSearch("");
    setFilterMode("all");
    try {
      const res = await api<{ execution: BatchExecution }>(`/api/batch/executions/${encodeURIComponent(id)}`);
      if (!aliveRef.current) return;
      setExecution(res.execution);
      setExecError(null);
      if (res.execution.status === "running") setRunningExecId(res.execution.id);
      else setRunningExecId(null);
    } catch (err) {
      if (!aliveRef.current) return;
      const msg = errorMessage(err);
      toast.error("加载历史执行详情失败", {
        description: msg,
        action: { label: "重试", onClick: () => void openHistoryDetail(id) },
      });
      setViewingHistoryId(null);
    } finally {
      if (aliveRef.current) setHistoryDetailLoading(false);
    }
  }, []);

  const filteredHosts = React.useMemo(() => {
    const q = hostQuery.trim().toLowerCase();
    const list = q
      ? hosts.filter((h) => `${h.name} ${h.username}@${h.host}:${h.port} ${h.group}`.toLowerCase().includes(q) || q.split(/\s+/).every((p) => `${h.name} ${h.username}@${h.host}:${h.port} ${h.group}`.toLowerCase().includes(p)))
      : hosts;
    return list;
  }, [hosts, hostQuery]);

  const groupedHosts = React.useMemo(() => {
    const map = new Map<string, HostPublic[]>();
    for (const h of filteredHosts) {
      const g = h.group || "未分组";
      const arr = map.get(g);
      if (arr) arr.push(h);
      else map.set(g, [h]);
    }
    return Array.from(map.entries());
  }, [filteredHosts]);

  const selectedHosts = React.useMemo(() => hosts.filter((h) => selected.has(h.id)), [hosts, selected]);

  const toggleHost = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const allFilteredSelected = filteredHosts.length > 0 && filteredHosts.every((h) => selected.has(h.id));

  const toggleSelectAll = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) {
        for (const h of filteredHosts) next.delete(h.id);
      } else {
        for (const h of filteredHosts) next.add(h.id);
      }
      return next;
    });
  };

  const clearSelection = () => setSelected(new Set());

  const pickCommand = (cmd: string, replace = false) => {
    setCommand((prev) => {
      if (replace || !prev.trim()) return cmd;
      return prev.endsWith("\n") || prev.endsWith(";") || prev.endsWith("&&") ? `${prev}${cmd}` : `${prev} && ${cmd}`;
    });
    commandRef.current?.focus();
  };

  const isRunning = runningExecId !== null;
  const busy = isRunning || submitting;

  const handleRun = async () => {
    if (busy) return;
    const hostIds = Array.from(selected);
    if (hostIds.length === 0) {
      toast.error("请先选择至少一台目标主机");
      setExecError("请先在左侧勾选至少一台目标主机");
      return;
    }
    if (!command.trim()) {
      toast.error("请输入要执行的命令");
      setExecError("执行命令不能为空");
      commandRef.current?.focus();
      return;
    }
    const t = Number(timeoutMs);
    if (!Number.isFinite(t) || t < 100 || t > 120000) {
      toast.error("超时时间需在 100 到 120000 毫秒之间");
      return;
    }
    const c = Number(concurrency);
    if (!Number.isFinite(c) || c < 1 || c > 32) {
      toast.error("并发数需在 1 到 32 之间");
      return;
    }
    setSubmitting(true);
    setExecError(null);
    setViewingHistoryId(null);
    setFilterMode("all");
    setResultSearch("");
    try {
      const res = await api<{ executionId: string; execution: BatchExecution }>("/api/batch/run", {
        method: "POST",
        body: JSON.stringify({ hostIds, command, timeoutMs: Math.round(t), concurrency: Math.round(c) }),
      });
      if (!aliveRef.current) return;
      setExecution(res.execution || null);
      setRunningExecId(res.executionId);
      setTab("run");
      notify(`已开始对 ${hostIds.length} 台主机执行命令`, "info");
      void loadHistory(true);
    } catch (err) {
      const msg = errorMessage(err);
      lastToastRef.current = Date.now();
      toast.error("批量执行启动失败", {
        description: msg,
        action: { label: "重试", onClick: () => void handleRun() },
      });
      setExecError(msg);
    } finally {
      if (aliveRef.current) setSubmitting(false);
    }
  };

  const handleCancel = async () => {
    if (!runningExecId || canceling) return;
    setCanceling(true);
    try {
      await api(`/api/batch/executions/${encodeURIComponent(runningExecId)}/cancel`, { method: "POST" });
      notify("正在取消批量执行…", "info");
    } catch (err) {
      const msg = errorMessage(err);
      toast.error("取消执行失败", {
        description: msg,
        action: { label: "重试", onClick: () => void handleCancel() },
      });
    } finally {
      if (aliveRef.current) setCanceling(false);
    }
  };

  const results = execution?.results || [];
  const counts = React.useMemo(() => countsOf(results), [results]);
  const total = execution?.total || results.length;
  const finishedCount = execution ? execution.finished ?? counts.success + counts.error + counts.timeout : 0;
  const progressPct = total > 0 ? Math.round((finishedCount / total) * 100) : 0;

  const visibleResults = React.useMemo(() => {
    let list = results;
    if (filterMode === "failed") {
      list = list.filter((r) => r.status === "error" || r.status === "timeout");
    }
    const q = resultSearch.trim().toLowerCase();
    if (q) {
      list = list.filter((r) => {
        const hay = `${r.hostName} ${r.host} ${r.stdout} ${r.stderr} ${r.error || ""}`.toLowerCase();
        return q.split(/\s+/).every((p) => hay.includes(p));
      });
    }
    return list;
  }, [results, filterMode, resultSearch]);

  const buildExport = () => {
    if (!execution) return "";
    const payload = {
      exportedAt: new Date().toISOString(),
      id: execution.id,
      command: execution.command,
      status: execution.status,
      startedAt: execution.startedAt,
      endedAt: execution.endedAt,
      durationMs: execution.durationMs,
      timeoutMs: execution.timeoutMs,
      concurrency: execution.concurrency,
      summary: counts,
      results: execution.results.map((r) => ({
        hostId: r.hostId,
        hostName: r.hostName,
        host: r.host,
        status: r.status,
        exitCode: r.exitCode,
        durationMs: r.durationMs,
        error: r.error,
        stdout: r.stdout,
        stderr: r.stderr,
      })),
    };
    return JSON.stringify(payload, null, 2);
  };

  const handleExportJson = async () => {
    if (!execution) return;
    const json = buildExport();
    try {
      const blob = new Blob([json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `batch-${execution.id}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success("已导出结果 JSON");
    } catch {
      const ok = await copyToClipboard(json);
      if (ok) toast.success("已复制结果 JSON 到剪贴板");
      else toast.error("导出失败");
    }
  };

  const handleCopyAll = async () => {
    if (!execution) return;
    const lines: string[] = [];
    lines.push(`# 批量执行 ${execution.id}`);
    lines.push(`# 命令: ${execution.command}`);
    lines.push(`# 状态: ${execution.status} · 成功 ${counts.success} / 失败 ${counts.error} / 超时 ${counts.timeout}`);
    lines.push("");
    for (const r of execution.results) {
      lines.push(`===== ${r.hostName} (${r.host || "-"}) [${RESULT_META[r.status].label}${r.exitCode !== undefined ? ` · exit ${r.exitCode}` : ""}] =====`);
      if (r.error) lines.push(`# ${r.error}`);
      if (r.stdout) lines.push(r.stdout.trimEnd());
      if (r.stderr) {
        lines.push("--- stderr ---");
        lines.push(r.stderr.trimEnd());
      }
      lines.push("");
    }
    const ok = await copyToClipboard(lines.join("\n"));
    if (ok) toast.success("已复制全部输出", { description: `${execution.results.length} 台主机` });
    else toast.error("复制失败");
  };

  const selectedCount = selected.size;
  const externalHosts = Boolean(hostsProp);

  return (
    <div data-testid="batch-root" className="scrollbar-thin mx-auto w-full max-w-[1500px] space-y-5 p-4 pb-10 sm:p-6">
      {/* 顶部标题 */}
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <div className="mb-1.5 flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.16em] text-slate-500">
            <ListChecks className="size-3.5 text-cyan-300" />
            Fleet Command Runner
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-50 sm:text-[26px]">
            <span className="bg-gradient-to-r from-cyan-200 via-sky-200 to-violet-300 bg-clip-text text-transparent">批量执行</span>
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            一次选择多台主机并发执行 Shell 命令，实时汇总退出码、标准输出与错误信息
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex rounded-lg border border-[rgba(148,178,255,0.14)] bg-[rgba(7,12,26,0.6)] p-0.5" role="tablist" aria-label="视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "run"}
              data-testid="batch-tab-run"
              onClick={() => setTab("run")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-all",
                tab === "run" ? "bg-cyan-400/15 text-cyan-100 shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]" : "text-slate-400 hover:text-slate-200",
              )}
            >
              <SquareTerminal className="size-3.5" />
              执行
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "history"}
              data-testid="batch-tab-history"
              onClick={() => {
                setTab("history");
                void loadHistory(false);
              }}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-all",
                tab === "history" ? "bg-cyan-400/15 text-cyan-100 shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]" : "text-slate-400 hover:text-slate-200",
              )}
            >
              <History className="size-3.5" />
              历史执行
              {history.length > 0 ? (
                <span className="mono rounded bg-white/[0.06] px-1 text-[10px] text-slate-400">{history.length}</span>
              ) : null}
            </button>
          </div>
          <Button
            variant="outline"
            size="sm"
            data-testid="btn-batch-refresh"
            onClick={() => {
              if (!externalHosts) void loadHosts();
              void loadHistory(true);
            }}
            aria-label="刷新主机与历史"
          >
            <RefreshCw className="size-3.5" />
            刷新
          </Button>
        </div>
      </header>

      {tab === "history" ? (
        <HistoryView
          history={history}
          loading={historyLoading}
          onRefresh={() => void loadHistory(false)}
          onSelect={(id) => void openHistoryDetail(id)}
          onBack={() => setTab("run")}
        />
      ) : (
        <div className="grid gap-4 lg:grid-cols-[320px_minmax(0,1fr)] xl:grid-cols-[340px_minmax(0,1fr)]">
          {/* ============ 左侧：主机多选区 ============ */}
          <aside className="glass-panel flex max-h-[calc(100vh-220px)] min-h-[360px] flex-col overflow-hidden rounded-2xl lg:sticky lg:top-2 lg:self-start">
            <div className="border-b border-[rgba(148,178,255,0.08)] p-3.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Server className="size-4 text-cyan-300" />
                  <h2 className="text-sm font-semibold text-slate-100">目标主机</h2>
                  <span
                    data-testid="batch-selected-count"
                    className={cn(
                      "mono rounded-full border px-2 py-0.5 text-[11px] font-semibold tabular-nums",
                      selectedCount > 0
                        ? "border-cyan-400/35 bg-cyan-400/15 text-cyan-200"
                        : "border-[rgba(148,178,255,0.14)] bg-white/[0.03] text-slate-500",
                    )}
                  >
                    已选 {selectedCount} / {hosts.length}
                  </span>
                </div>
              </div>
              <div className="mt-3 flex items-center gap-2">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
                  <Input
                    value={hostQuery}
                    onChange={(e) => setHostQuery(e.target.value)}
                    placeholder="搜索主机 / 地址 / 分组…"
                    data-testid="batch-host-search"
                    className="h-8 pl-8 text-xs"
                    aria-label="搜索主机"
                  />
                </div>
              </div>
              <div className="mt-2.5 flex items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="batch-select-all"
                  onClick={toggleSelectAll}
                  disabled={filteredHosts.length === 0}
                  className="h-7 flex-1 gap-1.5 px-2 text-[11px]"
                >
                  {allFilteredSelected ? <X className="size-3" /> : <Check className="size-3" />}
                  {allFilteredSelected ? "取消全选" : "全选"}
                  {hostQuery.trim() ? "（筛选结果）" : ""}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid="batch-clear-selection"
                  onClick={clearSelection}
                  disabled={selectedCount === 0}
                  className="h-7 gap-1 px-2 text-[11px]"
                >
                  <Trash2 className="size-3" />
                  清空
                </Button>
              </div>
            </div>

            <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto p-2" data-testid="batch-host-list" role="group" aria-label="主机列表">
              {hostsLoading && hosts.length === 0 ? (
                <div className="space-y-2 p-1">
                  {Array.from({ length: 5 }).map((_, i) => (
                    <div key={i} className="skeleton h-12 rounded-lg" />
                  ))}
                </div>
              ) : hostsError && hosts.length === 0 ? (
                <div className="px-2 py-8 text-center">
                  <CircleAlert className="mx-auto mb-2 size-6 text-rose-300/80" />
                  <p className="text-xs text-slate-400">主机列表加载失败</p>
                  <p className="mt-1 text-[11px] text-slate-500">{hostsError}</p>
                  <Button size="sm" variant="outline" className="mt-3 h-7 text-[11px]" onClick={() => void loadHosts()}>
                    <RefreshCw className="size-3" />
                    重试
                  </Button>
                </div>
              ) : hosts.length === 0 ? (
                <EmptyState
                  compact
                  icon={<Server />}
                  title="还没有可用的主机"
                  description="请先在侧边栏添加 SSH 主机，再回来批量执行命令。"
                />
              ) : filteredHosts.length === 0 ? (
                <div className="px-2 py-8 text-center text-xs text-slate-500">没有匹配「{hostQuery}」的主机</div>
              ) : (
                groupedHosts.map(([group, list]) => (
                  <div key={group} className="mb-2">
                    <div className="flex items-center justify-between px-2 pb-1 pt-1.5">
                      <span className="text-[10px] font-medium uppercase tracking-[0.12em] text-slate-500">{group}</span>
                      <span className="mono text-[10px] text-slate-600">{list.length}</span>
                    </div>
                    <div className="space-y-1">
                      {list.map((h) => {
                        const checked = selected.has(h.id);
                        return (
                          <label
                            key={h.id}
                            data-testid={`batch-host-item-${h.id}`}
                            className={cn(
                              "flex cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 transition-all duration-150",
                              checked
                                ? "border-cyan-400/40 bg-cyan-400/[0.08] shadow-[0_0_18px_-12px_rgba(34,211,238,0.9)]"
                                : "border-transparent hover:border-[rgba(148,178,255,0.14)] hover:bg-[rgba(148,178,255,0.05)]",
                            )}
                          >
                            <input
                              type="checkbox"
                              data-testid={`batch-host-checkbox-${h.id}`}
                              checked={checked}
                              onChange={() => toggleHost(h.id)}
                              className="peer sr-only"
                              aria-label={`选择主机 ${h.name}`}
                            />
                            <span
                              aria-hidden="true"
                              className={cn(
                                "flex size-4 shrink-0 items-center justify-center rounded border transition-all",
                                checked
                                  ? "border-cyan-400 bg-cyan-400 text-[#03131a]"
                                  : "border-[rgba(148,178,255,0.28)] bg-transparent peer-focus-visible:ring-2 peer-focus-visible:ring-cyan-400/60",
                              )}
                            >
                              {checked ? <Check className="size-3 stroke-[3]" /> : null}
                            </span>
                            <span
                              className="size-2 shrink-0 rounded-full"
                              style={{ backgroundColor: h.color || "#22d3ee", boxShadow: `0 0 6px ${h.color || "#22d3ee"}99` }}
                              title={`主机标记色`}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <HostDot status={h.lastStatus} />
                                <span className="truncate text-[13px] font-medium text-slate-100">{h.name}</span>
                              </div>
                              <div className="mono truncate text-[11px] text-slate-500">
                                {h.username}@{h.host}:{h.port}
                              </div>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="border-t border-[rgba(148,178,255,0.08)] px-3.5 py-2 text-[11px] text-slate-500">
              {selectedCount > 0 ? (
                <span className="flex items-center gap-1.5 text-cyan-200/90">
                  <Check className="size-3" />
                  已选 {selectedCount} 台：{selectedHosts.slice(0, 3).map((h) => h.name).join("、")}
                  {selectedCount > 3 ? ` 等` : ""}
                </span>
              ) : (
                <span>勾选要执行命令的主机（支持分组与搜索）</span>
              )}
            </div>
          </aside>

          {/* ============ 右侧：命令 + 结果 ============ */}
          <div className="min-w-0 space-y-4">
            {/* 命令输入卡片 */}
            <section className="glass-panel overflow-hidden rounded-2xl">
              <div className="border-b border-[rgba(148,178,255,0.08)] px-4 py-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <SquareTerminal className="size-4 text-cyan-300" />
                    <h2 className="text-sm font-semibold text-slate-100">执行命令</h2>
                  </div>
                  <span className="hidden text-[11px] text-slate-500 sm:inline">
                    Ctrl/⌘ + Enter 快速执行
                  </span>
                </div>
              </div>
              <div className="space-y-3 p-4">
                <div className="relative">
                  <Textarea
                    ref={commandRef}
                    data-testid="input-batch-command"
                    value={command}
                    onChange={(e) => {
                      setCommand(e.target.value);
                      setExecError(null);
                    }}
                    onKeyDown={(e) => {
                      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                        e.preventDefault();
                        void handleRun();
                      }
                    }}
                    placeholder={"输入要在所有选中主机上执行的命令，支持多行…\n例如：echo batch-ok && hostname && uname -s"}
                    rows={4}
                    spellCheck={false}
                    disabled={isRunning}
                    aria-label="批量执行命令"
                    className="mono min-h-[104px] resize-y bg-[#04070f]/90 text-[13px] leading-relaxed"
                  />
                  <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-500">
                    <span>命令将在每台主机上通过 SSH exec 独立执行，互不影响</span>
                    <span className="mono tabular-nums">{command.length} 字符</span>
                  </div>
                </div>

                {/* 快捷命令芯片 */}
                <div>
                  <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-slate-400">
                    <Zap className="size-3 text-amber-300" />
                    快捷命令
                    <span className="text-slate-600">（点击追加；按住 Alt 点击替换）</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5" data-testid="batch-presets">
                    {PRESET_COMMANDS.map((p) => (
                      <Tooltip key={p.label}>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            disabled={isRunning}
                            data-testid={`batch-preset-${p.label.replace(/\s+/g, "-")}`}
                            onClick={(e) => pickCommand(p.command, e.altKey)}
                            className="mono rounded-md border border-[rgba(148,178,255,0.14)] bg-[rgba(7,12,26,0.6)] px-2 py-1 text-[11px] text-slate-300 transition-all hover:border-cyan-400/40 hover:bg-cyan-400/[0.08] hover:text-cyan-100 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {p.label}
                          </button>
                        </TooltipTrigger>
                        <TooltipContent>
                          点击追加到命令；Alt+点击替换为 <span className="mono">{p.command}</span>
                        </TooltipContent>
                      </Tooltip>
                    ))}
                    {snippets.map((s) => (
                      <Tooltip key={s.id}>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            disabled={isRunning}
                            data-testid={`batch-snippet-${s.id}`}
                            onClick={(e) => pickCommand(s.command, e.altKey)}
                            className="inline-flex max-w-[200px] items-center gap-1 rounded-md border border-violet-400/20 bg-violet-400/[0.07] px-2 py-1 text-[11px] text-violet-200 transition-all hover:border-violet-400/45 hover:bg-violet-400/[0.14] disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <Zap className="size-2.5 shrink-0" />
                            <span className="truncate">{s.name}</span>
                          </button>
                        </TooltipTrigger>
                        <TooltipContent>
                          <span className="text-slate-400">快捷命令：</span>
                          <span className="mono">{s.command.length > 80 ? `${s.command.slice(0, 80)}…` : s.command}</span>
                        </TooltipContent>
                      </Tooltip>
                    ))}
                  </div>
                </div>

                {/* 高级设置（折叠） */}
                <div className="rounded-xl border border-[rgba(148,178,255,0.1)] bg-[rgba(7,12,26,0.45)]">
                  <button
                    type="button"
                    data-testid="btn-batch-advanced"
                    onClick={() => setAdvancedOpen((v) => !v)}
                    aria-expanded={advancedOpen}
                    className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs font-medium text-slate-300 transition-colors hover:text-slate-100"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Settings2 className="size-3.5 text-slate-400" />
                      高级设置
                      <span className="mono rounded bg-white/[0.05] px-1.5 py-0.5 text-[10.5px] font-normal text-slate-400">
                        超时 {(timeoutMs / 1000).toFixed(timeoutMs % 1000 === 0 ? 0 : 2)}s · 并发 {concurrency}
                      </span>
                    </span>
                    {advancedOpen ? <ChevronDown className="size-3.5 text-slate-500" /> : <ChevronRight className="size-3.5 text-slate-500" />}
                  </button>
                  {advancedOpen ? (
                    <div className="grid gap-3 border-t border-[rgba(148,178,255,0.08)] p-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor="batch-timeout">超时时间（毫秒）</Label>
                        <Input
                          id="batch-timeout"
                          data-testid="input-batch-timeout"
                          type="number"
                          min={100}
                          max={120000}
                          step={1000}
                          value={timeoutMs}
                          disabled={isRunning}
                          onChange={(e) => setTimeoutMs(Number(e.target.value))}
                          className="mono h-8"
                        />
                        <p className="text-[11px] text-slate-500">单台主机最长执行时间，100 – 120000 ms（默认 15000）</p>
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="batch-concurrency">并发数</Label>
                        <Input
                          id="batch-concurrency"
                          data-testid="input-batch-concurrency"
                          type="number"
                          min={1}
                          max={32}
                          value={concurrency}
                          disabled={isRunning}
                          onChange={(e) => setConcurrency(Number(e.target.value))}
                          className="mono h-8"
                        />
                        <p className="text-[11px] text-slate-500">同时连接的主机数量，1 – 32（默认 8）</p>
                      </div>
                    </div>
                  ) : null}
                </div>

                {/* 操作行 */}
                <div className="flex flex-wrap items-center gap-2.5">
                  {isRunning ? (
                    <Button
                      variant="destructive"
                      data-testid="btn-batch-cancel"
                      onClick={() => void handleCancel()}
                      disabled={canceling}
                      className="gap-1.5"
                    >
                      {canceling ? <Spinner className="size-4 text-white" /> : <Ban className="size-4" />}
                      {canceling ? "取消中…" : "取消执行"}
                    </Button>
                  ) : (
                    <Button
                      data-testid="btn-batch-run"
                      onClick={() => void handleRun()}
                      disabled={submitting || selectedCount === 0 || !command.trim()}
                      className="gap-1.5 px-5"
                    >
                      {submitting ? <Spinner className="size-4 text-cyan-900" /> : <Play className="size-4 fill-current" />}
                      {submitting ? "启动中…" : `执行（${selectedCount} 台主机）`}
                    </Button>
                  )}
                  {isRunning ? (
                    <span className="text-xs text-slate-400">
                      正在执行中… 可随时取消，未开始的主机将不再执行
                    </span>
                  ) : (
                    <span className="text-xs text-slate-500">
                      {selectedCount === 0
                        ? "请先在左侧选择目标主机"
                        : !command.trim()
                          ? "请输入要执行的命令"
                          : `将在 ${selectedCount} 台主机上并发执行`}
                    </span>
                  )}
                </div>

                {execError ? (
                  <div
                    data-testid="batch-error"
                    role="alert"
                    className="flex items-center gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
                  >
                    <CircleAlert className="size-3.5 shrink-0" />
                    <span className="flex-1">{execError}</span>
                    <button
                      type="button"
                      onClick={() => setExecError(null)}
                      className="rounded p-0.5 text-rose-300/80 hover:bg-rose-400/10 hover:text-rose-100"
                      aria-label="关闭错误提示"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                ) : null}
              </div>
            </section>

            {/* 进度条（运行中或刚完成） */}
            {execution ? (
              <section
                data-testid="batch-progress"
                data-status={execution.status}
                className={cn(
                  "glass-panel overflow-hidden rounded-2xl",
                  execution.status === "running" && "border-cyan-400/25",
                )}
              >
                <div className="space-y-3 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      {execution.status === "running" ? (
                        <Loader2 className="size-4 animate-spin text-cyan-300" />
                      ) : execution.status === "canceled" ? (
                        <Ban className="size-4 text-amber-300" />
                      ) : (
                        <ListChecks className="size-4 text-emerald-300" />
                      )}
                      <span className="text-sm font-semibold text-slate-100">
                        {execution.status === "running"
                          ? "正在执行"
                          : execution.status === "canceled"
                            ? "已取消"
                            : "执行完成"}
                      </span>
                      <span className="mono text-xs text-slate-400" data-testid="batch-progress-text">
                        已完成 {finishedCount} / {total}
                      </span>
                      {viewingHistoryId ? (
                        <Badge variant="outline" className="ml-1">
                          <History />
                          历史记录
                        </Badge>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-2 text-xs text-slate-400">
                      <Clock className="size-3.5" />
                      <span className="mono tabular-nums">
                        开始 {formatTime(execution.startedAt)}
                        {execution.durationMs !== undefined ? ` · 耗时 ${formatMs(execution.durationMs)}` : ""}
                      </span>
                    </div>
                  </div>
                  <Progress
                    value={progressPct}
                    className="h-2"
                    indicatorClassName={
                      execution.status === "canceled"
                        ? "from-amber-400 to-orange-400"
                        : counts.error > 0 || counts.timeout > 0
                          ? "from-emerald-400 via-cyan-400 to-amber-400"
                          : undefined
                    }
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="mono truncate rounded-md border border-[rgba(148,178,255,0.1)] bg-[#04070f]/80 px-2 py-1 text-slate-300">
                      $ {execution.command.length > 90 ? `${execution.command.slice(0, 90)}…` : execution.command}
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded-full border border-emerald-400/25 bg-emerald-400/[0.08] px-2 py-0.5 text-emerald-300">
                        成功 {counts.success}
                      </span>
                      <span className="rounded-full border border-rose-400/25 bg-rose-400/[0.08] px-2 py-0.5 text-rose-300">
                        失败 {counts.error}
                      </span>
                      <span className="rounded-full border border-amber-400/25 bg-amber-400/[0.08] px-2 py-0.5 text-amber-300">
                        超时 {counts.timeout}
                      </span>
                      {counts.running > 0 ? (
                        <span className="rounded-full border border-cyan-400/25 bg-cyan-400/[0.08] px-2 py-0.5 text-cyan-200">
                          运行中 {counts.running}
                        </span>
                      ) : null}
                      {counts.pending > 0 ? (
                        <span className="rounded-full border border-[rgba(148,178,255,0.14)] bg-white/[0.03] px-2 py-0.5 text-slate-400">
                          等待 {counts.pending}
                        </span>
                      ) : null}
                    </div>
                  </div>
                </div>
              </section>
            ) : null}

            {/* 结果汇总 + 结果列表 */}
            {execution ? (
              <section className="space-y-3" data-testid="batch-results">
                {/* 汇总条 */}
                <div
                  data-testid="batch-summary"
                  className="glass-panel flex flex-col gap-3 rounded-2xl p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                      <ListChecks className="size-4 text-cyan-300" />
                      执行结果
                      <span className="text-xs font-normal text-slate-500">
                        {total} 台主机 · 总耗时 {formatMs(execution.durationMs)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="outline"
                        data-testid="btn-batch-copy-all"
                        onClick={() => void handleCopyAll()}
                        className="h-7 gap-1.5 px-2.5 text-[11px]"
                      >
                        <Copy className="size-3" />
                        复制全部输出
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        data-testid="btn-batch-export-json"
                        onClick={() => void handleExportJson()}
                        disabled={execution.status === "running"}
                        className="h-7 gap-1.5 px-2.5 text-[11px]"
                      >
                        <FileJson className="size-3" />
                        导出 JSON
                      </Button>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    <div className="rounded-lg border border-emerald-400/20 bg-emerald-400/[0.06] px-3 py-2">
                      <div className="flex items-center gap-1.5 text-[10.5px] font-medium uppercase tracking-wider text-emerald-300/80">
                        <CircleCheck className="size-3" />
                        成功
                      </div>
                      <div className="mono mt-0.5 text-lg font-semibold tabular-nums text-emerald-300" data-testid="batch-count-success">
                        {counts.success}
                      </div>
                    </div>
                    <div className="rounded-lg border border-rose-400/20 bg-rose-400/[0.06] px-3 py-2">
                      <div className="flex items-center gap-1.5 text-[10.5px] font-medium uppercase tracking-wider text-rose-300/80">
                        <CircleX className="size-3" />
                        失败
                      </div>
                      <div className="mono mt-0.5 text-lg font-semibold tabular-nums text-rose-300" data-testid="batch-count-error">
                        {counts.error}
                      </div>
                    </div>
                    <div className="rounded-lg border border-amber-400/20 bg-amber-400/[0.06] px-3 py-2">
                      <div className="flex items-center gap-1.5 text-[10.5px] font-medium uppercase tracking-wider text-amber-300/80">
                        <Timer className="size-3" />
                        超时
                      </div>
                      <div className="mono mt-0.5 text-lg font-semibold tabular-nums text-amber-300" data-testid="batch-count-timeout">
                        {counts.timeout}
                      </div>
                    </div>
                    <div className="rounded-lg border border-cyan-400/20 bg-cyan-400/[0.06] px-3 py-2">
                      <div className="flex items-center gap-1.5 text-[10.5px] font-medium uppercase tracking-wider text-cyan-300/80">
                        <Loader2 className={cn("size-3", counts.running > 0 && "animate-spin")} />
                        运行中 / 等待
                      </div>
                      <div className="mono mt-0.5 text-lg font-semibold tabular-nums text-cyan-200" data-testid="batch-count-running">
                        {counts.running + counts.pending}
                      </div>
                    </div>
                  </div>

                  {/* 结果搜索与筛选 */}
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex rounded-lg border border-[rgba(148,178,255,0.14)] bg-[rgba(7,12,26,0.6)] p-0.5">
                      <button
                        type="button"
                        data-testid="batch-filter-all"
                        onClick={() => setFilterMode("all")}
                        className={cn(
                          "rounded-md px-2.5 py-1 text-[11px] font-medium transition-all",
                          filterMode === "all" ? "bg-cyan-400/15 text-cyan-100" : "text-slate-400 hover:text-slate-200",
                        )}
                      >
                        全部 {results.length}
                      </button>
                      <button
                        type="button"
                        data-testid="batch-filter-failed"
                        onClick={() => setFilterMode("failed")}
                        className={cn(
                          "rounded-md px-2.5 py-1 text-[11px] font-medium transition-all",
                          filterMode === "failed" ? "bg-rose-400/15 text-rose-200" : "text-slate-400 hover:text-slate-200",
                        )}
                      >
                        只看失败 {counts.error + counts.timeout}
                      </button>
                    </div>
                    <div className="relative min-w-[160px] flex-1">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
                      <Input
                        value={resultSearch}
                        onChange={(e) => setResultSearch(e.target.value)}
                        placeholder="搜索主机名或输出内容…"
                        data-testid="batch-result-search"
                        className="h-8 pl-8 text-xs"
                        aria-label="搜索结果"
                      />
                    </div>
                  </div>
                </div>

                {/* 结果卡片列表 */}
                {visibleResults.length === 0 ? (
                  <div className="glass-subtle rounded-xl px-4 py-10 text-center">
                    <p className="text-sm text-slate-300">
                      {filterMode === "failed" && counts.error + counts.timeout === 0
                        ? "没有失败或超时的主机 🎉"
                        : "没有符合筛选条件的结果"}
                    </p>
                    <p className="mt-1 text-xs text-slate-500">尝试切换筛选或清空搜索关键字</p>
                    {(filterMode !== "all" || resultSearch) && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="mt-3 h-7 text-[11px]"
                        onClick={() => {
                          setFilterMode("all");
                          setResultSearch("");
                        }}
                      >
                        清除筛选
                      </Button>
                    )}
                  </div>
                ) : (
                  <div className="space-y-2.5" data-testid="batch-result-list">
                    {visibleResults.map((r) => (
                      <ResultCard
                        key={r.hostId}
                        result={r}
                        defaultOpen={results.length === 1 || r.status === "error" || r.status === "timeout"}
                      />
                    ))}
                  </div>
                )}
              </section>
            ) : historyDetailLoading ? (
              <div className="glass-panel flex items-center justify-center rounded-2xl py-12">
                <Spinner label="正在加载历史执行详情…" />
              </div>
            ) : (
              /* 尚未执行的空状态 */
              <section className="glass-panel relative overflow-hidden rounded-2xl" data-testid="batch-empty">
                <div className="pointer-events-none absolute inset-0 grid-bg opacity-50" />
                <EmptyState
                  className="relative"
                  icon={<SquareTerminal />}
                  title={selectedCount === 0 ? "选择主机并输入命令开始批量执行" : `已选择 ${selectedCount} 台主机，等待执行`}
                  description={
                    selectedCount === 0
                      ? "在左侧勾选一台或多台主机，输入命令（或点击快捷命令芯片），然后点击「执行」。任务会并发运行并实时显示每台主机的输出与退出码。"
                      : "在右侧输入命令，或点击快捷命令芯片快速填入，然后点击「执行」按钮。也可以按 Ctrl/⌘ + Enter 直接运行。"
                  }
                  action={
                    <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-slate-500">
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-[rgba(148,178,255,0.12)] bg-white/[0.03] px-3 py-1.5">
                        <CircleCheck className="size-3 text-emerald-400" /> 并发执行
                      </span>
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-[rgba(148,178,255,0.12)] bg-white/[0.03] px-3 py-1.5">
                        <Timer className="size-3 text-amber-400" /> 超时保护
                      </span>
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-[rgba(148,178,255,0.12)] bg-white/[0.03] px-3 py-1.5">
                        <History className="size-3 text-cyan-400" /> 历史可回溯
                      </span>
                    </div>
                  }
                />
              </section>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default BatchPanel;
