"use client";

import * as React from "react";
import { useUiPref } from "@/lib/ui-prefs";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Check,
  ChevronDown,
  Clock,
  Database,
  FileWarning,
  Gauge,
  Loader2,
  RefreshCw,
  ScrollText,
  Server,
  TrendingUp,
  Users,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import type { HostPublic } from "@/lib/types";
import { api, errorMessage } from "@/lib/api";
import { cn, formatBytes } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { EmptyState } from "@/components/ui/empty-state";
import {
  errMsg,
  fmtBytes,
  fmtClock,
  fmtNumber,
  fmtPercent,
  fmtRate,
  statsApi,
  type AnalyzeResponse,
  type LogFileInfo,
  type NginxStatsPanelProps,
  type StatsRange,
} from "./types";
import { Sparkline, StatusChart, TrendChart, MethodBars } from "./Charts";
import { TopIPsCard, TopPathsCard, TopReferersCard, TopUAsCard } from "./Tables";
import { ErrorLogTab } from "./ErrorLogTab";

export type { NginxStatsPanelProps };

const RANGES: { key: StatsRange; label: string; short: string }[] = [
  { key: "1h", label: "1 小时", short: "1h" },
  { key: "6h", label: "6 小时", short: "6h" },
  { key: "24h", label: "24 小时", short: "24h" },
  { key: "7d", label: "7 天", short: "7d" },
  { key: "all", label: "全部", short: "all" },
];

interface HostsResponse {
  hosts: HostPublic[];
}

/* ------------------------------ host selector ------------------------------ */

function HostSelect({
  hosts,
  value,
  onChange,
  loading,
}: {
  hosts: HostPublic[];
  value: string;
  onChange: (id: string) => void;
  loading?: boolean;
}) {
  const [open, setOpen] = React.useState(false);
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const selected = hosts.find((h) => h.id === value) || null;

  React.useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative w-full sm:w-[250px]" data-testid="stats-host-select-wrap">
      <button
        type="button"
        data-testid="stats-host-select"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="选择目标主机"
        title="选择要分析访问日志的目标主机"
        disabled={loading || hosts.length === 0}
        onClick={() => setOpen((o) => !o)}
        className={cn(
          "flex h-10 w-full items-center gap-2.5 rounded-xl border bg-[#0b1224]/85 px-3 text-left text-sm transition-all",
          open ? "border-cyan-400/60 shadow-[0_0_0_3px_rgba(34,211,238,0.12)]" : "border-white/[0.09] hover:border-white/[0.2]",
          (loading || hosts.length === 0) && "cursor-not-allowed opacity-55",
        )}
      >
        {selected ? (
          <>
            <span className="relative flex size-7 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: `${selected.color || "#22d3ee"}22`, color: selected.color || "#22d3ee" }}>
              <Server className="size-3.5" />
              <span
                className={cn(
                  "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-[#0b1224]",
                  selected.lastStatus === "online" ? "bg-emerald-400" : selected.lastStatus === "offline" ? "bg-rose-400" : "bg-slate-500",
                )}
              />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium leading-tight text-slate-100">{selected.name}</span>
              <span className="mono block truncate text-[11px] leading-tight text-slate-400">
                {selected.username}@{selected.host}:{selected.port}
              </span>
            </span>
          </>
        ) : (
          <>
            <Server className="size-4 shrink-0 text-slate-500" />
            <span className="flex-1 truncate text-slate-400">{hosts.length === 0 ? "暂无主机" : "选择目标主机…"}</span>
          </>
        )}
        <ChevronDown className={cn("size-4 shrink-0 text-slate-400 transition-transform", open && "rotate-180")} />
      </button>
      {open ? (
        <div
          className="glass-strong absolute left-0 top-[calc(100%+6px)] z-50 w-full min-w-[240px] overflow-hidden rounded-xl shadow-2xl animate-fade-in"
          role="listbox"
          data-testid="stats-host-options"
        >
          <div className="scrollbar-thin max-h-[260px] overflow-y-auto p-1.5">
            {hosts.map((h) => (
              <button
                key={h.id}
                type="button"
                role="option"
                aria-selected={h.id === value}
                data-testid={`stats-host-option-${h.id}`}
                onClick={() => {
                  onChange(h.id);
                  setOpen(false);
                }}
                className={cn(
                  "flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors",
                  h.id === value ? "bg-cyan-400/[0.12]" : "hover:bg-white/[0.07]",
                )}
              >
                <span className="relative flex size-7 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: `${h.color || "#22d3ee"}22`, color: h.color || "#22d3ee" }}>
                  <Server className="size-3.5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium text-slate-100">{h.name}</span>
                  <span className="mono block truncate text-[11px] text-slate-500">
                    {h.username}@{h.host}:{h.port}
                  </span>
                </span>
                {h.id === value ? <Check className="size-4 shrink-0 text-cyan-300" /> : null}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------ stat tile ------------------------------ */

function StatTile({
  testId,
  label,
  value,
  sub,
  icon,
  color,
  spark,
  loading,
}: {
  testId: string;
  label: string;
  value: string;
  sub?: string;
  icon: React.ReactNode;
  color: string;
  spark?: number[];
  loading?: boolean;
}) {
  return (
    <div
      className="glass-subtle relative flex min-w-0 flex-col justify-between gap-2 overflow-hidden rounded-2xl border border-white/[0.06] p-3.5"
      data-testid={testId}
    >
      <div className="pointer-events-none absolute -right-6 -top-8 size-24 rounded-full opacity-20 blur-2xl" style={{ backgroundColor: color }} />
      <div className="flex items-center gap-1.5">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: `${color}1f`, color }}>
          {icon}
        </span>
        <span className="min-w-0 flex-1 truncate whitespace-nowrap text-[11px] font-medium text-slate-400" title={label}>
          {label}
        </span>
      </div>
      {spark && spark.length > 1 ? (
        <Sparkline values={spark} color={color} height={24} className="pointer-events-none absolute right-2 top-8 hidden w-14 opacity-45 sm:block" />
      ) : null}
      {loading ? (
        <div className="h-7 w-24 animate-pulse rounded-md bg-white/[0.08]" />
      ) : (
        <div className="mono min-w-0 truncate text-[18px] font-semibold leading-tight tracking-tight text-slate-50 tabular-nums sm:text-[21px]" title={value}>
          {value}
        </div>
      )}
      <div className="truncate text-[10.5px] text-slate-500" title={sub}>
        {sub || "\u00a0"}
      </div>
    </div>
  );
}

/* ------------------------------ main component ------------------------------ */

type MainTab = "overview" | "errors";

export function NginxStatsPanel({ hosts: hostsProp, hostId, onNotify }: NginxStatsPanelProps) {
  const notify = React.useCallback(
    (msg: string, type: "info" | "success" | "error" = "info") => {
      if (onNotify) onNotify(msg, type);
      else if (type === "success") toast.success(msg);
      else if (type === "error") toast.error(msg);
      else toast.info(msg);
    },
    [onNotify],
  );

  const [hosts, setHosts] = React.useState<HostPublic[]>(hostsProp || []);
  const [hostsLoading, setHostsLoading] = React.useState(!hostsProp);
  const [activeHostId, setActiveHostId] = React.useState(hostId || "");
  const [range, setRange] = React.useState<StatsRange>("1h");
  const [tabPref, setTabPref] = useUiPref<string>("panelTabs.nginx-stats", "overview");
  const tab: MainTab = ["overview", "errors"].includes(tabPref) ? (tabPref as MainTab) : "overview";
  const setTab = React.useCallback((next: MainTab) => setTabPref(next), [setTabPref]);
  const [autoRefresh, setAutoRefresh] = React.useState(false);
  const [sourceWebOnly, setSourceWebOnly] = React.useState(false);
  const [logFile, setLogFile] = React.useState("all");
  const [refreshTick, setRefreshTick] = React.useState(0);

  // hosts loading
  React.useEffect(() => {
    if (hostsProp) {
      const t = window.setTimeout(() => {
        setHosts(hostsProp);
        setHostsLoading(false);
      }, 0);
      return () => window.clearTimeout(t);
    }
    let alive = true;
    api<HostsResponse>("/api/hosts")
      .then((res) => {
        if (!alive) return;
        const list = res.hosts || [];
        setHosts(list);
        setActiveHostId((prev) => prev || list[0]?.id || "");
      })
      .catch((err) => {
        if (alive) toast.error("加载主机列表失败", { description: errorMessage(err) });
      })
      .finally(() => {
        if (alive) setHostsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [hostsProp]);

  React.useEffect(() => {
    if (!hostId || hostId === activeHostId) return;
    const t = window.setTimeout(() => setActiveHostId(hostId), 0);
    return () => window.clearTimeout(t);
  }, [hostId, activeHostId]);

  React.useEffect(() => {
    if (activeHostId && hosts.some((h) => h.id === activeHostId)) return;
    const next = hosts[0]?.id || "";
    if (!next) return;
    const t = window.setTimeout(() => setActiveHostId(next), 0);
    return () => window.clearTimeout(t);
  }, [hosts, activeHostId]);

  const activeHost = hosts.find((h) => h.id === activeHostId) || null;

  /* ------------------------------ analyze data ------------------------------ */
  const [data, setData] = React.useState<AnalyzeResponse | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<{ message: string; status: number } | null>(null);
  const [lastRefreshed, setLastRefreshed] = React.useState<Date | null>(null);
  const [forceRefresh, setForceRefresh] = React.useState(0);
  const seqRef = React.useRef(0);
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = React.useCallback(
    async (opts: { force?: boolean; silent?: boolean } = {}) => {
      if (!activeHostId) return;
      const seq = ++seqRef.current;
      setLoading(true);
      if (!opts.silent) setError(null);
      try {
        const params = new URLSearchParams({
          hostId: activeHostId,
          range,
          limit: "50",
          source: sourceWebOnly ? "web" : "all",
        });
        if (logFile && logFile !== "all") params.set("logFile", logFile);
        if (opts.force) params.set("refresh", "1");
        const res = await statsApi<AnalyzeResponse>(`/analyze?${params.toString()}`);
        if (seq !== seqRef.current || !mountedRef.current) return;
        setData(res);
        setError(null);
        setLastRefreshed(new Date());
      } catch (err) {
        if (seq !== seqRef.current || !mountedRef.current) return;
        const status = (err as { status?: number }).status || 0;
        setError({ message: errMsg(err), status });
        if (!opts.silent) notify(`加载访问统计失败：${errMsg(err)}`, "error");
      } finally {
        if (seq === seqRef.current && mountedRef.current) setLoading(false);
      }
    },
    [activeHostId, range, sourceWebOnly, logFile, notify],
  );

  // Reset when switching host
  React.useEffect(() => {
    if (!activeHostId) return;
    setData(null);
    setError(null);
    setLastRefreshed(null);
    // 保留用户记忆的 Tab（useUiPref），切换主机不再强制回到 overview
    setLogFile("all");
    setForceRefresh((n) => n + 1);
  }, [activeHostId]);

  React.useEffect(() => {
    if (!activeHostId) return;
    void load({ force: forceRefresh > 0 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeHostId, range, sourceWebOnly, logFile, refreshTick, forceRefresh]);

  // Auto refresh every 10s
  React.useEffect(() => {
    if (!autoRefresh || !activeHostId) return;
    const timer = window.setInterval(() => {
      setRefreshTick((n) => n + 1);
    }, 10000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, activeHostId]);

  const handleRefresh = React.useCallback(() => {
    setRefreshTick((n) => n + 1);
  }, []);

  // If the chosen log file disappears from discovered sources, fall back to all.
  React.useEffect(() => {
    if (!data || logFile === "all") return;
    const known = (data.sourceFiles || []).some((f) => f.path === logFile) || (data.sourcePaths || []).includes(logFile);
    if (!known && data.totalRequests === 0) setLogFile("all");
  }, [data, logFile]);

  /* ------------------------------ derived stats ------------------------------ */
  const trendRequests = React.useMemo(() => (data?.trend || []).map((b) => b.requests), [data]);
  const trendErrors = React.useMemo(() => (data?.trend || []).map((b) => b.errors), [data]);
  const trendBytes = React.useMemo(() => (data?.trend || []).map((b) => b.bytes), [data]);
  const trendVisitors = React.useMemo(() => (data?.trend || []).map((b) => b.uniqueVisitors), [data]);

  const sourceFiles: LogFileInfo[] = data?.sourceFiles || [];
  const notices = data?.notices || [];
  const hasData = Boolean(data && data.available !== false && data.totalRequests > 0);
  const noLogs = Boolean(data && data.available === false);
  const isEmptyWindow = Boolean(data && data.available !== false && data.totalRequests === 0);

  return (
    <div data-testid="stats-root" className="glass-panel relative flex h-full min-h-0 flex-col overflow-hidden rounded-2xl">
      <div className="pointer-events-none absolute inset-x-12 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/70 to-transparent" />

      {/* header */}
      <div className="flex shrink-0 flex-col gap-3 border-b border-white/[0.07] px-4 py-4 sm:px-5 xl:flex-row xl:items-center xl:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className="relative flex size-10 shrink-0 items-center justify-center rounded-xl text-cyan-300"
            style={{
              background: "linear-gradient(145deg, rgba(34,211,238,0.24), rgba(34,211,238,0.06))",
              boxShadow: "inset 0 0 0 1px rgba(34,211,238,0.28), 0 8px 24px -12px rgba(34,211,238,0.7)",
            }}
          >
            <BarChart3 className="size-5" strokeWidth={1.9} />
            <span className="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full bg-cyan-400 ring-2 ring-[#0a1020]" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[17px] font-semibold tracking-tight text-slate-50">访问统计</h1>
              <span className="mono rounded-md border border-cyan-400/25 bg-cyan-400/[0.08] px-1.5 py-px text-[10px] font-medium text-cyan-200">nginx-stats</span>
            </div>
            <p className="mt-0.5 truncate text-xs text-slate-400">Nginx 访问日志分析（只读）· PV/UV、状态码、Top 路径/来源/UA/IP、流量趋势与错误日志摘要</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <HostSelect hosts={hosts} value={activeHostId} onChange={setActiveHostId} loading={hostsLoading} />
          <div className="glass-subtle inline-flex items-center rounded-xl p-0.5" role="group" aria-label="时间范围" data-testid="stats-range-group">
            {RANGES.map((r) => {
              const active = range === r.key;
              return (
                <button
                  key={r.key}
                  type="button"
                  data-testid={`btn-stats-range-${r.key}`}
                  data-active={active ? "true" : "false"}
                  aria-pressed={active}
                  onClick={() => setRange(r.key)}
                  title={`时间范围：${r.label}`}
                  className={cn(
                    "rounded-lg px-2.5 py-1.5 text-[11.5px] font-medium transition-all",
                    active
                      ? "bg-gradient-to-r from-cyan-400/25 to-sky-400/15 text-cyan-100 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.4),0_0_18px_-8px_rgba(34,211,238,0.8)]"
                      : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200",
                  )}
                >
                  {r.label}
                </button>
              );
            })}
          </div>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-10 shrink-0"
            data-testid="btn-stats-refresh"
            disabled={!activeHostId || loading}
            onClick={handleRefresh}
            title="刷新统计数据"
            aria-label="刷新统计数据"
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            <span className="hidden sm:inline">刷新</span>
          </Button>
          <label className="flex h-10 cursor-pointer items-center gap-2 rounded-xl border border-white/[0.08] bg-[#0b1224]/60 px-2.5 text-[11.5px] text-slate-300" title="每 10 秒自动刷新">
            <Switch checked={autoRefresh} onCheckedChange={setAutoRefresh} data-testid="stats-auto-refresh" aria-label="自动刷新" />
            <span className="hidden lg:inline">自动刷新</span>
            <span className="mono hidden text-[10px] text-slate-500 xl:inline">10s</span>
          </label>
        </div>
      </div>

      {/* body */}
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
        {hostsLoading && hosts.length === 0 ? (
          <div className="flex h-full min-h-[260px] items-center justify-center gap-2 text-sm text-slate-400">
            <Loader2 className="size-4 animate-spin text-cyan-300" />
            正在加载主机列表…
          </div>
        ) : hosts.length === 0 ? (
          <div className="glass-subtle flex min-h-[260px] flex-col items-center justify-center gap-2 rounded-2xl text-center" data-testid="stats-no-hosts">
            <Server className="size-8 text-slate-600" />
            <div className="text-sm font-medium text-slate-200">还没有可分析的主机</div>
            <div className="max-w-sm text-xs text-slate-500">请先在「主机」页面添加一台 SSH 主机，再回到这里分析 Nginx 访问日志。</div>
          </div>
        ) : !activeHostId ? (
          <div className="glass-subtle flex min-h-[260px] flex-col items-center justify-center gap-2 rounded-2xl text-center">
            <BarChart3 className="size-8 text-slate-600" />
            <div className="text-sm font-medium text-slate-200">请选择目标主机</div>
            <div className="text-xs text-slate-500">在右上角选择要分析 Nginx 访问日志的主机。</div>
          </div>
        ) : loading && !data && !error ? (
          <div className="space-y-4" data-testid="stats-loading">
            <div className="glass-subtle flex items-center gap-3 rounded-2xl px-4 py-3 text-xs text-slate-400">
              <Loader2 className="size-4 animate-spin text-cyan-300" />
              正在读取 {activeHost?.name || "目标主机"} 的 Nginx 日志并分析…
            </div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="glass-subtle h-[104px] animate-pulse rounded-2xl border border-white/[0.05]" />
              ))}
            </div>
            <div className="glass-subtle h-[300px] animate-pulse rounded-2xl border border-white/[0.05]" />
            <div className="grid gap-3 lg:grid-cols-2">
              <div className="glass-subtle h-[240px] animate-pulse rounded-2xl border border-white/[0.05]" />
              <div className="glass-subtle h-[240px] animate-pulse rounded-2xl border border-white/[0.05]" />
            </div>
          </div>
        ) : error && !data ? (
          <div className="glass-subtle flex min-h-[280px] flex-col items-center justify-center gap-3 rounded-2xl px-4 text-center" data-testid="stats-error">
            <span className="flex size-12 items-center justify-center rounded-2xl bg-rose-500/15 text-rose-300 ring-1 ring-inset ring-rose-400/30">
              <AlertTriangle className="size-6" />
            </span>
            <div className="text-sm font-medium text-rose-100">
              {error.status === 400 && error.message.includes("sudo") ? "需要免密 sudo 权限" : "无法加载访问统计"}
            </div>
            <div className="max-w-md break-all text-xs text-rose-200/80">{error.message}</div>
            <Button type="button" size="sm" variant="secondary" onClick={() => void load({ force: true })} data-testid="btn-stats-retry">
              <RefreshCw className="size-3.5" />
              重试
            </Button>
          </div>
        ) : data ? (
          <div className="space-y-4">
            {/* source status bar */}
            <div className="glass-subtle flex flex-col gap-2 rounded-2xl border border-white/[0.06] px-3.5 py-2.5" data-testid="stats-source-bar">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px]">
                <span className="flex items-center gap-1.5 font-medium text-slate-200">
                  <Database className="size-3.5 text-cyan-300" />
                  日志来源
                </span>
                <select
                  value={logFile}
                  onChange={(e) => setLogFile(e.target.value)}
                  className="mono h-7 max-w-[260px] rounded-lg border border-white/[0.09] bg-[#0b1224]/85 px-2 text-[10.5px] text-slate-200 outline-none focus:border-cyan-400/60"
                  aria-label="选择要分析的访问日志文件"
                  title="选择要分析的访问日志文件（默认汇总全部已发现的 access_log）"
                  data-testid="stats-log-select"
                >
                  <option value="all">全部日志汇总</option>
                  {(data.sourceFiles || []).map((f) => (
                    <option key={f.path} value={f.path}>
                      {f.path}
                    </option>
                  ))}
                </select>
                <span className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-slate-400">
                  <span data-testid="stats-lines-parsed">
                    样本解析 <span className="mono tabular-nums text-slate-200">{fmtNumber(data.linesParsed)}</span> 行
                  </span>
                  <span data-testid="stats-lines-skipped">
                    跳过 <span className="mono tabular-nums text-slate-200">{fmtNumber(data.linesSkipped)}</span> 行
                  </span>
                  <span className="mono" data-testid="stats-last-refreshed">
                    {lastRefreshed ? `更新于 ${fmtClock(lastRefreshed)}` : "尚未刷新"}
                  </span>
                  <label className="flex cursor-pointer items-center gap-1.5 text-[10.5px] text-slate-400" title="仅统计浏览器类 User-Agent（排除 bot/curl/探针）">
                    <input
                      type="checkbox"
                      checked={sourceWebOnly}
                      onChange={(e) => setSourceWebOnly(e.target.checked)}
                      className="size-3 accent-cyan-400"
                      data-testid="stats-source-web"
                    />
                    仅浏览器 UA
                  </label>
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5" data-testid="stats-source-paths">
                {sourceFiles.length > 0 ? (
                  sourceFiles.map((f) => (
                    <span
                      key={f.path}
                      className={cn(
                        "mono inline-flex max-w-full items-center gap-1.5 rounded-lg border px-2 py-0.5 text-[10.5px]",
                        logFile === f.path ? "border-cyan-400/40 bg-cyan-400/[0.08] text-cyan-100" : "border-white/[0.07] bg-white/[0.03] text-slate-300",
                      )}
                      title={`${f.path}${f.sites?.length ? `\n站点：${f.sites.join(", ")}` : ""}`}
                    >
                      <span className="truncate">{f.path}</span>
                      <span className="shrink-0 text-slate-500">{formatBytes(f.sizeBytes)}</span>
                    </span>
                  ))
                ) : data.sourcePaths.length > 0 ? (
                  data.sourcePaths.map((p) => (
                    <span key={p} className="mono truncate rounded-lg border border-white/[0.07] bg-white/[0.03] px-2 py-0.5 text-[10.5px] text-slate-300">
                      {p}
                    </span>
                  ))
                ) : (
                  <span className="text-[10.5px] text-slate-500">未发现访问日志</span>
                )}
              </div>
              {data.truncated || notices.length > 0 ? (
                <div className="flex flex-col gap-1 rounded-lg border border-amber-400/20 bg-amber-500/[0.06] px-2.5 py-1.5 text-[10.5px] text-amber-200/90" data-testid="stats-notices">
                  {data.truncated ? (
                    <div className="flex items-center gap-1.5">
                      <FileWarning className="size-3 shrink-0 text-amber-300" />
                      <span>样本已截断（最多读取最近 {fmtNumber(data.maxLines || 100000)} 行 / 32MB），统计仅基于样本。</span>
                    </div>
                  ) : null}
                  {notices.map((n, i) => (
                    <div key={i} className="flex items-start gap-1.5">
                      <AlertTriangle className="mt-0.5 size-3 shrink-0 text-amber-300" />
                      <span className="break-all">{n}</span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>

            {/* tabs */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="glass-subtle inline-flex items-center gap-1 rounded-2xl p-1" role="tablist" aria-label="访问统计分区" data-testid="stats-tabs">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "overview"}
                  data-testid="stats-overview-tab"
                  data-active={tab === "overview" ? "true" : "false"}
                  onClick={() => setTab("overview")}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition-all",
                    tab === "overview"
                      ? "bg-gradient-to-r from-cyan-400/20 to-sky-400/15 text-cyan-100 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.35),0_0_20px_-8px_rgba(34,211,238,0.7)]"
                      : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200",
                  )}
                >
                  <Activity className="size-3.5" />
                  概览
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "errors"}
                  data-testid="stats-errors-tab"
                  data-active={tab === "errors" ? "true" : "false"}
                  onClick={() => setTab("errors")}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition-all",
                    tab === "errors"
                      ? "bg-gradient-to-r from-rose-400/20 to-amber-400/10 text-rose-100 shadow-[inset_0_0_0_1px_rgba(251,113,133,0.35),0_0_20px_-8px_rgba(251,113,133,0.7)]"
                      : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200",
                  )}
                >
                  <ScrollText className="size-3.5" />
                  错误日志
                </button>
              </div>
              {data.rangeLabel ? (
                <span className="mono text-[10.5px] text-slate-500">
                  {data.rangeLabel} · 分桶 {data.bucketSeconds >= 3600 ? `${Math.round(data.bucketSeconds / 3600)}h` : `${Math.round(data.bucketSeconds / 60)}m`}
                  {data.cached ? " · 缓存命中" : ""}
                </span>
              ) : null}
            </div>

            {tab === "overview" ? (
              noLogs ? (
                <div className="glass-subtle rounded-2xl" data-testid="stats-empty">
                  <EmptyState
                    icon={<Database />}
                    title="未找到可读取的 Nginx 访问日志"
                    description={notices[0] || "请确认目标主机已安装并运行 Nginx，且 sudo -n 可读取 /var/log/nginx 下的日志文件。"}
                    action={
                      <Button type="button" size="sm" variant="secondary" onClick={() => void load({ force: true })}>
                        <RefreshCw className="size-3.5" />
                        重试
                      </Button>
                    }
                  />
                </div>
              ) : isEmptyWindow ? (
                <div className="space-y-4">
                  <div className="glass-subtle rounded-2xl" data-testid="stats-empty">
                    <EmptyState
                      compact
                      icon={<BarChart3 />}
                      title={`${data.rangeLabel || "当前范围"}内没有访问记录`}
                      description={`已读取 ${sourceFiles.length || data.sourcePaths.length} 个访问日志文件（样本 ${fmtNumber(data.linesParsed)} 行），但该时间范围内没有请求。可切换时间范围（如「全部」）或刷新重试。`}
                      action={
                        <Button type="button" size="sm" variant="secondary" onClick={() => setRange("all")}>
                          <Clock className="size-3.5" />
                          查看全部时间
                        </Button>
                      }
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  {/* stat tiles */}
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6" data-testid="stats-tiles">
                    <StatTile
                      testId="stats-pv"
                      label="总请求数 PV"
                      value={fmtNumber(data.totalRequests)}
                      sub={`解析 ${fmtNumber(data.linesParsed)} 行 · 跳过 ${fmtNumber(data.linesSkipped)}`}
                      icon={<Activity className="size-3.5" />}
                      color="#22d3ee"
                      spark={trendRequests}
                    />
                    <StatTile
                      testId="stats-uv"
                      label="独立访客 UV"
                      value={fmtNumber(data.uniqueVisitors)}
                      sub="按客户端 IP 去重"
                      icon={<Users className="size-3.5" />}
                      color="#a78bfa"
                      spark={trendVisitors}
                    />
                    <StatTile
                      testId="stats-bandwidth"
                      label="总流量"
                      value={fmtBytes(data.bandwidthBytes)}
                      sub={`${fmtNumber(data.bandwidthBytes)} 字节`}
                      icon={<TrendingUp className="size-3.5" />}
                      color="#34d399"
                      spark={trendBytes}
                    />
                    <StatTile
                      testId="stats-avg-bytes"
                      label="平均响应字节"
                      value={`${fmtNumber(Math.round(data.avgBytesPerRequest))} B`}
                      sub={`≈ ${fmtBytes(Math.round(data.avgBytesPerRequest))} / 请求`}
                      icon={<Database className="size-3.5" />}
                      color="#60a5fa"
                    />
                    <StatTile
                      testId="stats-error-rate"
                      label="错误率 (4xx+5xx)"
                      value={fmtPercent(data.errorRate, 2)}
                      sub={`${fmtNumber((data.statusClasses["4xx"] || 0) + (data.statusClasses["5xx"] || 0))} 次错误请求`}
                      icon={<AlertTriangle className="size-3.5" />}
                      color="#fb7185"
                      spark={trendErrors}
                    />
                    <StatTile
                      testId="stats-rps"
                      label="请求速率"
                      value={`${fmtRate(data.requestsPerSec)} req/s`}
                      sub={`${data.rangeLabel || ""} 平均值`}
                      icon={<Gauge className="size-3.5" />}
                      color="#fbbf24"
                    />
                  </div>

                  {/* trend chart */}
                  <div className="glass-subtle rounded-2xl border border-white/[0.06] p-3.5" data-testid="stats-trend-card">
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-xs font-semibold text-slate-100">
                        <Zap className="size-3.5 text-cyan-300" />
                        请求与流量趋势
                        <span className="text-[10.5px] font-normal text-slate-500">
                          {data.rangeLabel} · 每桶 {data.bucketSeconds >= 3600 ? `${Math.round(data.bucketSeconds / 3600)} 小时` : `${Math.round(data.bucketSeconds / 60)} 分钟`} · {data.trend.length} 桶
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-3 text-[10.5px] text-slate-400">
                        <span className="flex items-center gap-1.5">
                          <span className="inline-block h-0.5 w-4 rounded bg-cyan-300" />
                          请求数（左轴）
                        </span>
                        <span className="flex items-center gap-1.5">
                          <span className="inline-block h-0.5 w-4 rounded bg-rose-400" />
                          错误数
                        </span>
                        <span className="flex items-center gap-1.5">
                          <span className="inline-block h-0.5 w-4 rounded border-t border-dashed border-violet-400" />
                          流量（右轴）
                        </span>
                      </div>
                    </div>
                    <TrendChart data={data.trend} range={range} bucketSeconds={data.bucketSeconds} height={250} />
                  </div>

                  {/* status + methods */}
                  <div className="grid gap-3 lg:grid-cols-3">
                    <div className="glass-subtle rounded-2xl border border-white/[0.06] p-3.5 lg:col-span-2" data-testid="stats-status-card">
                      <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-slate-100">
                        <Activity className="size-3.5 text-cyan-300" />
                        状态码分布
                      </div>
                      <StatusChart classes={data.statusClasses} codes={data.statusCodes} total={data.totalRequests} />
                    </div>
                    <div className="glass-subtle rounded-2xl border border-white/[0.06] p-3.5" data-testid="stats-method-card">
                      <div className="mb-3 flex items-center justify-between gap-2 text-xs font-semibold text-slate-100">
                        <span className="flex items-center gap-2">
                          <Zap className="size-3.5 text-violet-300" />
                          请求方法分布
                        </span>
                        <span className="mono text-[10.5px] font-normal text-slate-500">{data.methodDist.length} 种</span>
                      </div>
                      <MethodBars methods={data.methodDist} total={data.totalRequests} />
                      <div className="mt-4 border-t border-white/[0.06] pt-3">
                        <div className="mb-2 flex items-center justify-between text-[11px] text-slate-400">
                          <span>Bot / 非浏览器占比</span>
                          <span className="mono tabular-nums text-amber-300">{fmtPercent(data.botShare)}</span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[rgba(148,178,255,0.10)]">
                          <div className="h-full rounded-full bg-gradient-to-r from-amber-400 to-rose-400" style={{ width: `${Math.min(100, data.botShare * 100)}%` }} />
                        </div>
                        {data.browsers && data.browsers.length > 0 ? (
                          <div className="mt-3 flex flex-wrap gap-1.5" data-testid="stats-browsers">
                            {data.browsers.slice(0, 6).map((b) => (
                              <span key={b.name} className="mono inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.03] px-1.5 py-0.5 text-[10.5px] text-slate-300" title={`${b.name}：${fmtNumber(b.count)}（${fmtPercent(b.share)}）`}>
                                {b.name}
                                <span className="text-slate-500">{fmtPercent(b.share, 0)}</span>
                              </span>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  {/* tables */}
                  <div className="grid gap-3 lg:grid-cols-2">
                    <TopPathsCard paths={data.topPaths} totalRequests={data.totalRequests} />
                    <div className="flex min-w-0 flex-col gap-3">
                      <TopUAsCard uas={data.topUserAgents} />
                      <TopIPsCard ips={data.topIps} />
                    </div>
                    <TopReferersCard referers={data.topReferers} />
                  </div>
                </div>
              )
            ) : (
              <ErrorLogTab hostId={activeHostId} range={range} logFile={logFile} refreshTick={refreshTick} onNotify={notify} />
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export default NginxStatsPanel;
