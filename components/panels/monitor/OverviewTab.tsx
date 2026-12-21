"use client";

import * as React from "react";
import {
  Activity,
  AlertTriangle,
  Cpu,
  Download,
  HardDrive,
  MemoryStick,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  Wifi,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import { CHART_LINES, MetricBar, SeriesChart } from "./SeriesChart";
import {
  formatBytes,
  formatRate,
  formatTs,
  formatUptime,
  monApi,
  errMsg,
  type CollectNowResponse,
  type HostMetricsResponse,
  type Metrics,
  type OverviewResponse,
  type SeriesPoint,
  type Target,
} from "./types";
import { AddTargetDialog } from "./MonitorDialogs";

type RangeKey = "1h" | "6h" | "12h";

function useChartLines(metric: "percent" | "load") {
  return React.useMemo(
    () =>
      metric === "load"
        ? [{ key: "load1" as const, label: "1 分钟负载", color: "#34d399", get: (p: SeriesPoint) => p.load1 }]
        : CHART_LINES,
    [metric],
  );
}

function TargetCard({
  target,
  selected,
  onSelect,
  onCollect,
  onRemove,
  collecting,
  hostLabel,
}: {
  target: Target;
  selected: boolean;
  onSelect: () => void;
  onCollect: () => void;
  onRemove: () => void;
  collecting: boolean;
  hostLabel: string;
}) {
  const snap = target.lastSnapshot;
  const online = Boolean(snap && target.lastTs && Date.now() / 1000 - target.lastTs < 3600);
  const cpu = snap?.cpu ?? 0;
  const mem = snap?.mem ?? 0;
  const disk = snap?.disk ?? 0;
  const cpuColor = cpu >= 85 ? "#f43f5e" : cpu >= 60 ? "#f59e0b" : "#22d3ee";
  const memColor = mem >= 85 ? "#f43f5e" : mem >= 60 ? "#f59e0b" : "#a78bfa";
  const diskColor = disk >= 85 ? "#f43f5e" : disk >= 60 ? "#f59e0b" : "#34d399";
  return (
    <div
      role="button"
      tabIndex={0}
      data-testid={`mon-target-card-${target.hostId}`}
      data-selected={selected ? "true" : "false"}
      data-online={online ? "true" : "false"}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") onSelect();
      }}
      className={cn(
        "group relative cursor-pointer overflow-hidden rounded-2xl border p-3.5 text-left transition-all",
        selected
          ? "border-rose-400/50 bg-gradient-to-br from-rose-500/[0.12] to-[#0b1224]/80 shadow-[0_0_32px_-14px_rgba(244,63,94,0.8)]"
          : "border-white/[0.07] bg-[#0a1020]/70 hover:border-white/[0.18]",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "relative flex size-7 shrink-0 items-center justify-center rounded-lg",
              online ? "bg-emerald-400/15 text-emerald-300" : "bg-rose-500/15 text-rose-300",
            )}
          >
            <Server className="size-3.5" />
            <span
              className={cn(
                "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-[#0b1224]",
                online ? "bg-emerald-400" : "bg-rose-400",
              )}
              data-testid={`mon-target-status-dot-${target.hostId}`}
              title={online ? "在线" : "离线 / 未采集"}
            />
          </span>
          <div className="min-w-0">
            <div className="truncate text-[13px] font-medium text-slate-100">{target.hostName || target.name || target.hostId}</div>
            <div className="mono truncate text-[10.5px] text-slate-500">
              {hostLabel} · 每 {target.intervalSec}s
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid={`btn-mon-collect-${target.hostId}`}
            title="立即采集"
            aria-label="立即采集"
            disabled={collecting}
            onClick={(e) => {
              e.stopPropagation();
              onCollect();
            }}
            className="rounded-md p-1.5 text-slate-400 transition-colors hover:bg-rose-500/15 hover:text-rose-200 disabled:opacity-50"
          >
            <RefreshCw className={cn("size-3.5", collecting && "animate-spin")} />
          </button>
          <button
            type="button"
            data-testid={`btn-mon-remove-target-${target.hostId}`}
            title="移除监控目标"
            aria-label="移除监控目标"
            onClick={(e) => {
              e.stopPropagation();
              onRemove();
            }}
            className="rounded-md p-1.5 text-slate-500 transition-colors hover:bg-rose-500/15 hover:text-rose-300"
          >
            <Trash2 className="size-3.5" />
          </button>
        </div>
      </div>

      {snap ? (
        <>
          <div className="mt-3 grid grid-cols-3 gap-2">
            {[
              { label: "CPU", value: cpu, color: cpuColor, id: "cpu" },
              { label: "内存", value: mem, color: memColor, id: "mem" },
              { label: "磁盘", value: disk, color: diskColor, id: "disk" },
            ].map((m) => (
              <div key={m.id}>
                <div className="flex items-baseline justify-between">
                  <span className="text-[10px] text-slate-500">{m.label}</span>
                  <span className="mono text-[11.5px] font-semibold text-slate-100" data-testid={`mon-target-${m.id}-${target.hostId}`}>
                    {m.value.toFixed(1)}%
                  </span>
                </div>
                <MetricBar value={m.value} color={m.color} className="mt-1" />
              </div>
            ))}
          </div>
          <div className="mono mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-slate-400">
            <span data-testid={`mon-target-load-${target.hostId}`}>负载 {snap.load1.toFixed(2)} / {snap.load5.toFixed(2)} / {snap.load15.toFixed(2)}</span>
            <span>运行 {formatUptime(snap.uptimeSec)}</span>
            <span>{snap.processCount} 进程</span>
          </div>
          <div className="mono mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-slate-500">
            <span>↓ {formatRate(snap.netRxRate)} ↑ {formatRate(snap.netTxRate)}</span>
            <span className="ml-auto" data-testid={`mon-target-ts-${target.hostId}`}>
              {formatTs(snap.ts, true)}
            </span>
          </div>
        </>
      ) : (
        <div className="mt-3 rounded-lg border border-dashed border-white/[0.08] px-2 py-3 text-center text-[11px] text-slate-500">
          尚未采集 · 点击右上角 ⟳ 立即采集
        </div>
      )}
      {!target.enabled ? (
        <span className="absolute right-2 top-2 rounded-full border border-slate-500/40 bg-slate-800/80 px-1.5 py-px text-[9.5px] text-slate-400">已停用</span>
      ) : null}
    </div>
  );
}

export function OverviewTab({
  overview,
  hosts,
  hostNameOf,
  onRefresh,
  onNotify,
  selectedHost,
  setSelectedHost,
  autoRefresh,
  setAutoRefresh,
}: {
  overview: OverviewResponse | null;
  hosts: import("@/lib/types").HostPublic[];
  hostNameOf: (hostId: string) => string;
  onRefresh: () => void;
  onNotify: (msg: string, type?: "info" | "success" | "error") => void;
  selectedHost: string;
  setSelectedHost: (id: string) => void;
  autoRefresh: boolean;
  setAutoRefresh: (v: boolean) => void;
}) {
  const [detail, setDetail] = React.useState<HostMetricsResponse | null>(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [detailError, setDetailError] = React.useState<string | null>(null);
  const [series, setSeries] = React.useState<SeriesPoint[]>([]);
  const [range, setRange] = React.useState<RangeKey>("1h");
  const [collecting, setCollecting] = React.useState<Record<string, boolean>>({});
  const [addOpen, setAddOpen] = React.useState(false);
  const [removeTarget, setRemoveTarget] = React.useState<Target | null>(null);
  const [removing, setRemoving] = React.useState(false);
  const percentLines = useChartLines("percent");
  const loadLines = useChartLines("load");
  const seqRef = React.useRef(0);
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const targets = overview?.targets || [];

  // 默认选中第一个目标
  React.useEffect(() => {
    if (targets.length === 0) return;
    if (!selectedHost || !targets.some((t) => t.hostId === selectedHost)) {
      setSelectedHost(targets[0].hostId);
    }
  }, [targets, selectedHost, setSelectedHost]);

  const loadDetail = React.useCallback(
    async (hostId: string, rng: RangeKey, opts: { silent?: boolean } = {}) => {
      if (!hostId) return;
      const seq = ++seqRef.current;
      if (!opts.silent) setDetailLoading(true);
      try {
        const [s, latest] = await Promise.all([
          monApi<{ series: SeriesPoint[] }>(`/series?hostId=${encodeURIComponent(hostId)}&range=${rng}`),
          monApi<HostMetricsResponse>(`/hosts?hostId=${encodeURIComponent(hostId)}`),
        ]);
        if (seq !== seqRef.current || !mountedRef.current) return;
        setSeries(s.series || []);
        setDetail(latest);
        setDetailError(latest.error || null);
      } catch (err) {
        if (seq !== seqRef.current || !mountedRef.current) return;
        setDetailError(errMsg(err));
        if (!opts.silent) onNotify(`加载主机指标失败：${errMsg(err)}`, "error");
      } finally {
        if (seq === seqRef.current && mountedRef.current) setDetailLoading(false);
      }
    },
    [onNotify],
  );

  React.useEffect(() => {
    if (!selectedHost) {
      setDetail(null);
      setSeries([]);
      return;
    }
    void loadDetail(selectedHost, range);
  }, [selectedHost, range, loadDetail]);

  const handleCollect = React.useCallback(
    async (hostId: string) => {
      setCollecting((prev) => ({ ...prev, [hostId]: true }));
      try {
        const res = await monApi<CollectNowResponse>("/collect-now", { method: "POST", body: JSON.stringify({ hostId }) });
        if (!mountedRef.current) return;
        if (res.error) {
          onNotify(`采集失败：${res.error}`, "error");
        } else if (res.metrics) {
          onNotify(`已采集 ${hostNameOf(hostId)}：CPU ${res.metrics.cpuPercent.toFixed(1)}% · 内存 ${res.metrics.memPercent.toFixed(1)}%`, "success");
        }
        onRefresh();
        if (hostId === selectedHost) {
          // Use returned series immediately, then pull fresh series in the background.
          if (res.series) setSeries(res.series);
          void loadDetail(hostId, range, { silent: true });
        }
      } catch (err) {
        if (mountedRef.current) onNotify(`采集失败：${errMsg(err)}`, "error");
      } finally {
        if (mountedRef.current) setCollecting((prev) => ({ ...prev, [hostId]: false }));
      }
    },
    [onNotify, onRefresh, selectedHost, range, loadDetail, hostNameOf],
  );

  const confirmRemove = async () => {
    if (!removeTarget) return;
    setRemoving(true);
    try {
      await monApi(`/targets/${encodeURIComponent(removeTarget.hostId)}`, { method: "DELETE" });
      onNotify("已移除监控目标", "success");
      if (selectedHost === removeTarget.hostId) setSelectedHost("");
      setRemoveTarget(null);
      onRefresh();
    } catch (err) {
      onNotify(`移除失败：${errMsg(err)}`, "error");
    } finally {
      setRemoving(false);
    }
  };

  const metrics: Metrics | null = detail?.metrics || null;
  const fallbackSnap = targets.find((t) => t.hostId === selectedHost)?.lastSnapshot || null;
  const summary = overview;
  const selectedTarget = targets.find((t) => t.hostId === selectedHost) || null;

  return (
    <div className="space-y-4" data-testid="mon-overview-tab">
      {/* 概览统计 */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        {[
          { label: "监控主机", value: `${targets.filter((t) => t.enabled).length} / ${targets.length}`, hint: "启用 / 全部", icon: Server, color: "text-cyan-300" },
          { label: "告警规则", value: `${summary?.rules.enabled ?? 0} / ${summary?.rules.total ?? 0}`, hint: "启用 / 全部", icon: AlertTriangle, color: "text-amber-300" },
          { label: "当前触发", value: String(summary?.rules.firing ?? 0), hint: "正在告警的规则", icon: Activity, color: summary?.rules.firing ? "text-rose-300" : "text-emerald-300" },
          { label: "今日告警", value: String(summary?.alertsToday ?? 0), hint: "今日触发次数", icon: Wifi, color: "text-violet-300" },
        ].map((s) => {
          const Icon = s.icon;
          return (
            <div key={s.label} className="glass-subtle flex items-center gap-3 rounded-xl px-3 py-2.5">
              <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-lg bg-white/[0.05]", s.color)}>
                <Icon className="size-4" />
              </span>
              <div className="min-w-0">
                <div className="mono text-base font-semibold leading-tight text-slate-50">{s.value}</div>
                <div className="truncate text-[10.5px] text-slate-500">
                  {s.label} · {s.hint}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* 目标卡片 */}
      <div>
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">监控目标主机</h2>
          <div className="flex items-center gap-2">
            <span className="hidden items-center gap-1.5 text-[10.5px] text-slate-500 sm:flex" title="顶栏「自动刷新」每 10 秒刷新一次">
              {autoRefresh ? "每 10 秒自动刷新" : "自动刷新已关闭"}
            </span>
            <Button type="button" size="sm" variant="secondary" className="h-8" data-testid="btn-mon-add-target" onClick={() => setAddOpen(true)}>
              <Plus className="size-3.5" />
              添加监控主机
            </Button>
          </div>
        </div>
        {targets.length === 0 ? (
          <EmptyState
            compact
            icon={<Activity className="size-6" />}
            title="还没有监控目标主机"
            description="添加一台 SSH 主机作为监控目标，即可采集 CPU、内存、磁盘、负载与进程指标并配置阈值告警。"
            action={
              <Button type="button" size="sm" data-testid="btn-mon-add-target-empty" onClick={() => setAddOpen(true)}>
                <Plus className="size-3.5" />
                添加监控主机
              </Button>
            }
          />
        ) : (
          <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3" data-testid="mon-target-grid">
            {targets.map((t) => (
              <TargetCard
                key={t.hostId}
                target={t}
                selected={t.hostId === selectedHost}
                onSelect={() => setSelectedHost(t.hostId)}
                onCollect={() => void handleCollect(t.hostId)}
                onRemove={() => setRemoveTarget(t)}
                collecting={Boolean(collecting[t.hostId])}
                hostLabel={hosts.find((h) => h.id === t.hostId) ? `${hosts.find((h) => h.id === t.hostId)?.username}@${hosts.find((h) => h.id === t.hostId)?.host}` : t.hostId}
              />
            ))}
          </div>
        )}
      </div>

      {/* 选中主机详情 */}
      {selectedHost ? (
        <div className="glass-subtle rounded-2xl p-4" data-testid="mon-host-detail">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="flex size-8 items-center justify-center rounded-lg bg-rose-500/15 text-rose-300">
                <Activity className="size-4" />
              </span>
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold text-slate-100" data-testid="mon-detail-hostname">
                  {hostNameOf(selectedHost)}
                </div>
                <div className="mono text-[10.5px] text-slate-500">
                  {detailLoading ? "正在采集…" : detail?.error ? `采集异常：${detail.error}` : metrics ? `采集于 ${formatTs(metrics.ts, true)} · ${metrics.collectionMs ?? 0}ms` : "等待数据"}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <div className="glass-subtle inline-flex items-center gap-0.5 rounded-lg p-0.5" role="tablist" aria-label="趋势范围">
                {(["1h", "6h", "12h"] as RangeKey[]).map((r) => (
                  <button
                    key={r}
                    type="button"
                    role="tab"
                    aria-selected={range === r}
                    data-testid={`mon-range-${r}`}
                    onClick={() => setRange(r)}
                    className={cn(
                      "rounded-md px-2.5 py-1 text-[11px] font-medium transition-all",
                      range === r ? "bg-rose-500/20 text-rose-100 ring-1 ring-rose-400/40" : "text-slate-400 hover:text-slate-200",
                    )}
                  >
                    {r}
                  </button>
                ))}
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-8"
                data-testid={`btn-mon-collect-${selectedHost}`}
                disabled={Boolean(collecting[selectedHost])}
                onClick={() => void handleCollect(selectedHost)}
              >
                <RefreshCw className={cn("size-3.5", collecting[selectedHost] && "animate-spin")} />
                立即采集
              </Button>
            </div>
          </div>

          {detail?.error && !metrics ? (
            <div className="mb-3 flex items-start gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" data-testid="mon-detail-error">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <div>
                <div className="font-medium">采集失败：{detail.error}</div>
                {fallbackSnap ? <div className="mt-0.5 text-[11px] text-rose-200/70">下方显示最近一次成功采集的缓存快照（{formatTs(fallbackSnap.ts, true)}）</div> : null}
              </div>
            </div>
          ) : null}

          {/* 实时指标 */}
          <div className="mb-4 grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
            {[
              { id: "cpu", label: "CPU 使用率", icon: Cpu, value: metrics ? `${metrics.cpuPercent.toFixed(1)}%` : fallbackSnap ? `${fallbackSnap.cpu.toFixed(1)}%` : "-", sub: metrics ? `${metrics.cpuCores ?? 1} 核` : "", pct: metrics?.cpuPercent ?? fallbackSnap?.cpu, color: "#22d3ee" },
              { id: "mem", label: "内存使用率", icon: MemoryStick, value: metrics ? `${metrics.memPercent.toFixed(1)}%` : fallbackSnap ? `${fallbackSnap.mem.toFixed(1)}%` : "-", sub: metrics ? `${formatBytes(metrics.memUsed)} / ${formatBytes(metrics.memTotal)}` : fallbackSnap ? `${formatBytes(fallbackSnap.memUsed)} / ${formatBytes(fallbackSnap.memTotal)}` : "", pct: metrics?.memPercent ?? fallbackSnap?.mem, color: "#a78bfa" },
              { id: "disk", label: "磁盘使用率", icon: HardDrive, value: metrics ? `${metrics.diskPercent.toFixed(1)}%` : fallbackSnap ? `${fallbackSnap.disk.toFixed(1)}%` : "-", sub: metrics ? `${formatBytes(metrics.diskUsed)} / ${formatBytes(metrics.diskTotal)}` : fallbackSnap ? `${formatBytes(fallbackSnap.diskUsed)} / ${formatBytes(fallbackSnap.diskTotal)}` : "", pct: metrics?.diskPercent ?? fallbackSnap?.disk, color: "#34d399" },
              { id: "swap", label: "Swap 使用率", icon: MemoryStick, value: metrics ? `${metrics.swapPercent.toFixed(1)}%` : fallbackSnap ? `${fallbackSnap.swap.toFixed(1)}%` : "-", sub: metrics ? `${formatBytes(metrics.swapUsed)} / ${formatBytes(metrics.swapTotal)}` : "", pct: metrics?.swapPercent ?? fallbackSnap?.swap, color: "#f59e0b" },
              { id: "load", label: "系统负载", icon: Activity, value: metrics ? metrics.load1.toFixed(2) : fallbackSnap ? fallbackSnap.load1.toFixed(2) : "-", sub: metrics ? `${metrics.load5.toFixed(2)} · ${metrics.load15.toFixed(2)} · 每核 ${metrics.loadPerCore.toFixed(2)}` : fallbackSnap ? `${fallbackSnap.load5.toFixed(2)} · ${fallbackSnap.load15.toFixed(2)}` : "", pct: undefined, color: "#f43f5e" },
              { id: "net", label: "网络吞吐", icon: Wifi, value: formatRate(metrics?.netRxRate ?? fallbackSnap?.netRxRate), sub: `发送 ${formatRate(metrics?.netTxRate ?? fallbackSnap?.netTxRate)}`, pct: undefined, color: "#38bdf8" },
            ].map((c) => {
              const Icon = c.icon;
              return (
                <div key={c.id} className="rounded-xl border border-white/[0.06] bg-[#0a1020]/70 p-2.5" data-testid={`mon-metric-${c.id}`}>
                  <div className="flex items-center justify-between text-[10.5px] text-slate-500">
                    <span>{c.label}</span>
                    <Icon className="size-3.5" style={{ color: c.color }} />
                  </div>
                  <div className="mono mt-1 text-base font-semibold text-slate-50">{c.value}</div>
                  {c.pct !== undefined ? <MetricBar value={c.pct} color={c.color} className="mt-1.5" /> : null}
                  <div className="mono mt-1 truncate text-[10px] text-slate-500" title={c.sub}>
                    {c.sub || "\u00a0"}
                  </div>
                </div>
              );
            })}
          </div>

          {/* 趋势图 */}
          <div className="grid gap-3 lg:grid-cols-3">
            <div className="lg:col-span-2">
              <SeriesChart points={series} lines={percentLines} height={230} testId="mon-series-chart" />
            </div>
            <div className="space-y-3">
              <div>
                <div className="mb-1 text-[11px] font-medium text-slate-400">负载趋势（1 分钟）</div>
                <SeriesChart points={series} lines={loadLines} height={110} showLegend={false} testId="mon-load-chart" emptyText="暂无负载趋势" />
              </div>
              <div className="rounded-xl border border-white/[0.06] bg-[#0a1020]/70 px-3 py-2 text-[11px] text-slate-400">
                <div className="flex items-center justify-between">
                  <span>运行时长</span>
                  <span className="mono text-slate-200" data-testid="mon-detail-uptime">{formatUptime(metrics?.uptimeSec ?? fallbackSnap?.uptimeSec)}</span>
                </div>
                <div className="mt-1 flex items-center justify-between">
                  <span>进程数</span>
                  <span className="mono text-slate-200" data-testid="mon-detail-procs">{metrics?.processCount ?? fallbackSnap?.processCount ?? "-"}</span>
                </div>
                <div className="mt-1 flex items-center justify-between">
                  <span>累计流量</span>
                  <span className="mono text-slate-200">↓{formatBytes(metrics?.netRxBytes ?? fallbackSnap?.netRxBytes)} ↑{formatBytes(metrics?.netTxBytes ?? fallbackSnap?.netTxBytes)}</span>
                </div>
                <div className="mt-1 flex items-center justify-between">
                  <span>磁盘挂载点</span>
                  <span className="mono text-slate-200">{metrics?.diskMount || "/"}</span>
                </div>
              </div>
            </div>
          </div>

          {/* Top 进程 */}
          <div className="mt-4 grid gap-3 sm:grid-cols-2" data-testid="mon-top-procs">
            {[
              { title: "Top CPU 进程", list: metrics?.topCpu || [], key: "pcpu" as const },
              { title: "Top 内存进程", list: metrics?.topMem || [], key: "pmem" as const },
            ].map((sec) => (
              <div key={sec.title} className="overflow-hidden rounded-xl border border-white/[0.06] bg-[#0a1020]/70">
                <div className="border-b border-white/[0.05] px-3 py-1.5 text-[11px] font-medium text-slate-300">{sec.title}</div>
                {sec.list.length === 0 ? (
                  <div className="px-3 py-4 text-center text-[11px] text-slate-500">暂无进程数据</div>
                ) : (
                  <table className="w-full text-left text-[11px]">
                    <thead className="text-[10px] uppercase text-slate-500">
                      <tr>
                        <th className="px-3 py-1 font-normal">PID</th>
                        <th className="px-2 py-1 font-normal">进程</th>
                        <th className="px-2 py-1 text-right font-normal">CPU%</th>
                        <th className="px-3 py-1 text-right font-normal">内存%</th>
                      </tr>
                    </thead>
                    <tbody className="mono">
                      {sec.list.map((p) => (
                        <tr key={`${sec.key}-${p.pid}`} className="border-t border-white/[0.04] text-slate-300">
                          <td className="px-3 py-1 text-slate-500">{p.pid}</td>
                          <td className="max-w-[140px] truncate px-2 py-1 font-sans text-slate-200" title={p.comm}>{p.comm}</td>
                          <td className={cn("px-2 py-1 text-right", p.pcpu >= 50 ? "text-rose-300" : "")}>{p.pcpu.toFixed(1)}</td>
                          <td className="px-3 py-1 text-right">{p.pmem.toFixed(1)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            ))}
          </div>
        </div>
      ) : targets.length > 0 ? (
        <div className="glass-subtle flex items-center justify-center rounded-2xl px-4 py-8 text-xs text-slate-500">请选择一台监控主机查看详情</div>
      ) : null}

      {/* 添加监控主机 */}
      <AddTargetDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        hosts={hosts}
        existingTargets={targets}
        onSaved={(t) => {
          onNotify(`已添加监控目标：${t.hostName || t.hostId}（每 ${t.intervalSec}s）`, "success");
          setSelectedHost(t.hostId);
          onRefresh();
          void handleCollect(t.hostId);
        }}
      />

      {/* 移除目标确认 */}
      {removeTarget ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#02040a]/75 p-4 backdrop-blur-sm" data-testid="mon-remove-target-dialog" role="dialog" aria-modal="true">
          <div className="glass-strong w-full max-w-sm rounded-2xl p-5">
            <div className="flex items-center gap-2">
              <span className="flex size-8 items-center justify-center rounded-lg bg-rose-500/15 text-rose-300">
                <AlertTriangle className="size-4" />
              </span>
              <div className="text-sm font-semibold text-slate-100">移除监控目标</div>
              <button type="button" className="ml-auto rounded p-1 text-slate-400 hover:bg-white/10" onClick={() => setRemoveTarget(null)} aria-label="关闭">
                <X className="size-4" />
              </button>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-slate-400">
              确认移除「{selectedTarget && selectedTarget.hostId === removeTarget.hostId ? hostNameOf(removeTarget.hostId) : removeTarget.hostName || removeTarget.hostId}」的监控配置？该主机的趋势序列与最近快照会被清除（主机本身不受影响）。
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <Button type="button" variant="secondary" size="sm" onClick={() => setRemoveTarget(null)}>
                取消
              </Button>
              <Button type="button" variant="destructive" size="sm" disabled={removing} onClick={() => void confirmRemove()} data-testid="btn-mon-remove-target-confirm">
                {removing ? "移除中…" : "确认移除"}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
