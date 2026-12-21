"use client";

import * as React from "react";
import {
  Activity,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Clock,
  Cpu,
  FolderTree,
  Gauge,
  HardDrive,
  History,
  LayoutDashboard,
  MemoryStick,
  Package,
  Plus,
  RefreshCw,
  Server,
  Sparkles,
  Terminal,
  Wifi,
  WifiOff,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Spinner } from "@/components/ui/spinner";
import { SystemBackupCard } from "@/components/system/BackupPanel";
import { api, errorMessage } from "@/lib/api";
import type { DashboardOverview, RemoteHostStatsResult } from "@/lib/dashboard";
import type { HostPublic, SessionSummary } from "@/lib/types";
import { emitNavigate, emitNewHost, emitOpenHost, type NebulaView } from "@/lib/nebula-events";
import { cn, formatBytes, formatRelativeTime, formatUptime } from "@/lib/utils";

export interface DashboardProps {
  /** 跳转页面；不传则分发 nebula:navigate 事件 */
  onNavigate?: (view: NebulaView) => void;
  /** 打开主机终端；不传则分发 nebula:open-host 事件 */
  onOpenHost?: (hostId: string) => void;
  /** 新建主机；不传则分发 nebula:new-host 事件 */
  onNewHost?: () => void;
}

interface HistoryPoint {
  t: number;
  cpu: number;
  mem: number;
  disk: number;
}

const POLL_MS = 3000;
const MAX_POINTS = 40;
const REFRESH_MANUAL_MS = 1500;

/* ------------------------------ 迷你面积图（纯 SVG） ------------------------------ */

interface MiniAreaChartProps {
  points: number[];
  color: string;
  gradientId: string;
  height?: number;
  unit?: string;
}

function buildSmoothPath(coords: { x: number; y: number }[]): string {
  if (coords.length === 0) return "";
  if (coords.length === 1) return `M ${coords[0].x} ${coords[0].y}`;
  let d = `M ${coords[0].x.toFixed(2)} ${coords[0].y.toFixed(2)}`;
  for (let i = 0; i < coords.length - 1; i++) {
    const p0 = coords[i - 1] || coords[i];
    const p1 = coords[i];
    const p2 = coords[i + 1];
    const p3 = coords[i + 2] || p2;
    const tension = 0.2;
    const c1x = p1.x + (p2.x - p0.x) * tension;
    const c1y = p1.y + (p2.y - p0.y) * tension;
    const c2x = p2.x - (p3.x - p1.x) * tension;
    const c2y = p2.y - (p3.y - p1.y) * tension;
    d += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${c2x.toFixed(2)} ${c2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return d;
}

function MiniAreaChart({ points, color, gradientId, height = 96, unit = "%" }: MiniAreaChartProps) {
  const width = 320;
  const padX = 4;
  const padTop = 8;
  const padBottom = 6;
  const innerW = width - padX * 2;
  const innerH = height - padTop - padBottom;

  // 以最近 MAX_POINTS 个点绘制；不足时左侧留白，数据靠右对齐（时间从右向左生长）
  const series = points.slice(-MAX_POINTS);
  const slotW = innerW / Math.max(1, MAX_POINTS - 1);
  const startIdx = MAX_POINTS - series.length;
  const coords = series.map((v, i) => {
    const x = padX + (startIdx + i) * slotW;
    const clamped = Math.max(0, Math.min(100, Number.isFinite(v) ? v : 0));
    const y = padTop + innerH - (clamped / 100) * innerH;
    return { x, y, v: clamped };
  });

  const linePath = buildSmoothPath(coords);
  const last = coords[coords.length - 1];
  const first = coords[0];
  const areaPath =
    coords.length >= 2 && last && first
      ? `${linePath} L ${last.x.toFixed(2)} ${(height - padBottom).toFixed(2)} L ${first.x.toFixed(2)} ${(height - padBottom).toFixed(2)} Z`
      : "";
  const latest = series.length ? series[series.length - 1] : 0;

  return (
    <div className="relative w-full" style={{ height }}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        className="h-full w-full overflow-visible"
        role="img"
        aria-label={`实时趋势图，当前 ${latest.toFixed(1)}${unit}`}
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.24" />
            <stop offset="65%" stopColor={color} stopOpacity="0.05" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
          <filter id={`${gradientId}-glow`} x="-20%" y="-40%" width="140%" height="180%">
            <feGaussianBlur stdDeviation="1.4" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        {/* 水平网格线 */}
        {[0, 25, 50, 75, 100].map((g) => {
          const y = padTop + innerH - (g / 100) * innerH;
          return (
            <line
              key={g}
              x1={padX}
              x2={width - padX}
              y1={y}
              y2={y}
              stroke="rgba(255,255,255,0.055)"
              strokeWidth="1"
              strokeDasharray={g === 0 || g === 100 ? undefined : "2 5"}
              vectorEffect="non-scaling-stroke"
            />
          );
        })}

        {areaPath ? <path d={areaPath} fill={`url(#${gradientId})`} className="transition-all duration-700 ease-out" /> : null}
        {linePath ? (
          <path
            d={linePath}
            fill="none"
            stroke={color}
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
            filter={`url(#${gradientId}-glow)`}
            className="transition-all duration-700 ease-out"
          />
        ) : null}

        {last ? (
          <>
            <circle cx={last.x} cy={last.y} r="4.5" fill={color} opacity="0.18" />
            <circle
              cx={last.x}
              cy={last.y}
              r="2.6"
              fill="#111318"
              stroke={color}
              strokeWidth="1.6"
              vectorEffect="non-scaling-stroke"
            />
          </>
        ) : null}
      </svg>
      {/* 纵轴刻度（DOM 叠加避免 SVG 拉伸变形） */}
      <div className="pointer-events-none absolute inset-y-1 right-1 flex flex-col justify-between text-[9px] font-medium leading-none text-slate-500/80">
        <span>100%</span>
        <span>50%</span>
        <span>0%</span>
      </div>
    </div>
  );
}

/* ------------------------------ 进度环 ------------------------------ */

function ProgressRing({
  value,
  size = 52,
  stroke = 5,
  color = "#22d3ee",
  children,
}: {
  value: number;
  size?: number;
  stroke?: number;
  color?: string;
  children?: React.ReactNode;
}) {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - clamped / 100);
  return (
    <div className="relative inline-flex shrink-0 items-center justify-center" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgba(148,178,255,0.12)" strokeWidth={stroke} />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={offset}
          style={{
            transition: "stroke-dashoffset 0.8s cubic-bezier(0.22,1,0.36,1)",
            filter: `drop-shadow(0 0 3px ${color}66)`,
          }}
        />
      </svg>
      <span className="absolute inset-0 flex items-center justify-center text-[11px] font-semibold tabular-nums text-slate-100">
        {children}
      </span>
    </div>
  );
}

/* ------------------------------ 统计卡片 ------------------------------ */

interface StatCardProps {
  testId: string;
  label: string;
  value: string;
  unit?: string;
  sub: React.ReactNode;
  icon: React.ReactNode;
  accent: string;
  glow: string;
  progress?: number;
  ring?: boolean;
  loading?: boolean;
}

function StatCard({ testId, label, value, unit, sub, icon, accent, glow, progress, ring, loading }: StatCardProps) {
  return (
    <div
      data-testid={testId}
      className="group relative overflow-hidden rounded-xl border border-white/[0.07] bg-[#111318]/90 p-4 transition-all duration-200 hover:border-white/[0.13] hover:bg-[#14171d]"
    >
      <div
        className="pointer-events-none absolute -right-10 -top-12 h-28 w-28 rounded-full opacity-40 blur-2xl transition-opacity duration-300 group-hover:opacity-70"
        style={{ background: glow }}
      />
      <div className="relative flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-medium text-slate-400">{label}</p>
          {loading ? (
            <div className="skeleton mt-2 h-7 w-20 rounded-md" />
          ) : (
            <div className="mt-1.5 flex items-baseline gap-1">
              <span className="text-[26px] font-semibold leading-none tracking-tight text-slate-50 tabular-nums">{value}</span>
              {unit ? <span className="text-sm font-medium text-slate-400">{unit}</span> : null}
            </div>
          )}
        </div>
        {ring && typeof progress === "number" ? (
          <ProgressRing value={progress} color={accent} size={46} stroke={4}>
            <span className="text-[10.5px]" style={{ color: accent }}>
              {Math.round(progress)}%
            </span>
          </ProgressRing>
        ) : (
          <div
            className="flex size-9 shrink-0 items-center justify-center rounded-[10px] border"
            style={{ color: accent, background: `${accent}14`, borderColor: `${accent}26` }}
          >
            {icon}
          </div>
        )}
      </div>
      <div className="relative mt-2.5 min-h-[17px] text-[11.5px] leading-snug text-slate-400">{sub}</div>
      {typeof progress === "number" && !ring ? (
        <div className="relative mt-3 h-1 w-full overflow-hidden rounded-full bg-white/[0.06]">
          <div
            className="h-full rounded-full transition-[width] duration-700 ease-out"
            style={{
              width: `${Math.max(0, Math.min(100, progress))}%`,
              background: accent,
              boxShadow: `0 0 8px ${accent}88`,
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------ 会话状态 ------------------------------ */

const SESSION_STATUS_STYLE: Record<string, { label: string; variant: "success" | "warning" | "secondary" | "destructive" | "info" }> = {
  connected: { label: "已连接", variant: "success" },
  connecting: { label: "连接中", variant: "warning" },
  closed: { label: "已关闭", variant: "secondary" },
  error: { label: "错误", variant: "destructive" },
};

/* ------------------------------ 主机状态点 ------------------------------ */

function HostStatusDot({ status }: { status?: HostPublic["lastStatus"] }) {
  const cls =
    status === "online" ? "status-online" : status === "offline" ? "status-offline" : "status-unknown";
  return <span className={cn("status-dot", cls)} data-static="true" aria-hidden="true" />;
}

function hostStatusLabel(status?: HostPublic["lastStatus"]): string {
  if (status === "online") return "在线";
  if (status === "offline") return "离线";
  return "未检测";
}

/* ------------------------------ 主组件 ------------------------------ */

export function Dashboard({ onNavigate, onOpenHost, onNewHost }: DashboardProps = {}) {
  const [data, setData] = React.useState<DashboardOverview | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [refreshing, setRefreshing] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [history, setHistory] = React.useState<HistoryPoint[]>([]);
  const [now, setNow] = React.useState(() => Date.now());
  const [expandedHost, setExpandedHost] = React.useState<string | null>(null);
  const [hostStats, setHostStats] = React.useState<Record<string, RemoteHostStatsResult | "loading">>({});
  const aliveRef = React.useRef(true);
  const lastToastRef = React.useRef(0);
  const fetchingRef = React.useRef(false);

  const load = React.useCallback(async (manual = false) => {
    if (fetchingRef.current) return;
    fetchingRef.current = true;
    if (manual) setRefreshing(true);
    try {
      const res = await api<DashboardOverview>("/api/dashboard/overview");
      if (!aliveRef.current) return;
      setData(res);
      setError(null);
      const sys = res.system;
      setHistory((prev) => {
        const next = [...prev, { t: sys.timestamp || Date.now(), cpu: sys.cpuUsagePercent, mem: sys.memPercent, disk: sys.diskPercent }];
        return next.slice(-MAX_POINTS);
      });
    } catch (err) {
      if (!aliveRef.current) return;
      const msg = errorMessage(err);
      setError(msg);
      const nowTs = Date.now();
      if (manual || nowTs - lastToastRef.current > 15000) {
        lastToastRef.current = nowTs;
        toast.error("仪表盘数据刷新失败", { description: msg });
      }
    } finally {
      fetchingRef.current = false;
      if (aliveRef.current) {
        setLoading(false);
        if (manual) setRefreshing(false);
      }
    }
  }, []);

  React.useEffect(() => {
    aliveRef.current = true;
    void load(false);
    const poll = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void load(false);
    }, POLL_MS);
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      aliveRef.current = false;
      window.clearInterval(poll);
      window.clearInterval(clock);
    };
  }, [load]);

  const navigate = React.useCallback(
    (view: NebulaView) => {
      if (onNavigate) onNavigate(view);
      else emitNavigate(view);
    },
    [onNavigate],
  );
  const openHost = React.useCallback(
    (hostId: string) => {
      if (onOpenHost) onOpenHost(hostId);
      else emitOpenHost(hostId);
    },
    [onOpenHost],
  );
  const newHost = React.useCallback(() => {
    if (onNewHost) onNewHost();
    else emitNewHost();
  }, [onNewHost]);

  const fetchHostStats = React.useCallback(async (hostId: string) => {
    setHostStats((prev) => ({ ...prev, [hostId]: "loading" }));
    try {
      const res = await api<RemoteHostStatsResult>("/api/dashboard/host-stats", {
        method: "POST",
        body: JSON.stringify({ hostId }),
      });
      if (!aliveRef.current) return;
      setHostStats((prev) => ({ ...prev, [hostId]: res }));
      if (res.ok && res.stats) {
        toast.success("已获取远程主机指标", { description: res.stats.uptimeText?.slice(0, 80) });
      } else {
        toast.error("无法获取远程指标", { description: res.error || "请检查主机连通性" });
      }
    } catch (err) {
      if (!aliveRef.current) return;
      const msg = errorMessage(err);
      setHostStats((prev) => ({ ...prev, [hostId]: { hostId, ok: false, stats: null, error: msg } }));
      toast.error("无法获取远程指标", { description: msg });
    }
  }, []);

  const toggleHost = React.useCallback(
    (host: HostPublic) => {
      const next = expandedHost === host.id ? null : host.id;
      setExpandedHost(next);
      if (next && !hostStats[host.id]) void fetchHostStats(host.id);
    },
    [expandedHost, hostStats, fetchHostStats],
  );

  const sys = data?.system;
  const hosts = data?.hosts;
  const hostList = hosts?.list || [];
  const recentSessions: SessionSummary[] = data?.sessions?.recent || [];
  const greeting = React.useMemo(() => {
    const h = new Date(now).getHours();
    if (h < 6) return "夜深了";
    if (h < 12) return "上午好";
    if (h < 14) return "中午好";
    if (h < 18) return "下午好";
    return "晚上好";
  }, [now]);
  const clockText = React.useMemo(() => {
    const d = new Date(now);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }, [now]);

  const cpuHistory = history.map((p) => p.cpu);
  const memHistory = history.map((p) => p.mem);
  const diskHistory = history.map((p) => p.disk);

  const quickActions: { view: NebulaView; label: string; desc: string; icon: React.ReactNode; color: string; testId: string }[] = [
    { view: "terminal", label: "打开终端", desc: "连接主机并进入交互式 Shell", icon: <Terminal className="size-5" />, color: "#22d3ee", testId: "quick-action-terminal" },
    { view: "files", label: "文件管理", desc: "SFTP 浏览、上传与下载文件", icon: <FolderTree className="size-5" />, color: "#a78bfa", testId: "quick-action-files" },
    { view: "software", label: "软件中心", desc: "一键检测并安装常用工具", icon: <Package className="size-5" />, color: "#34d399", testId: "quick-action-software" },
    { view: "snippets", label: "快捷命令", desc: "管理常用命令片段并发送", icon: <Zap className="size-5" />, color: "#fbbf24", testId: "quick-action-snippets" },
  ];

  /* ------------------------------ 首次加载骨架 ------------------------------ */
  if (loading && !data) {
    return (
      <div data-testid="dashboard-root" className="mx-auto w-full max-w-[1400px] space-y-5 p-4 sm:p-6">
        <div className="flex items-center justify-between gap-4">
          <div className="space-y-2">
            <div className="skeleton h-4 w-28 rounded" />
            <div className="skeleton h-7 w-56 rounded-md" />
          </div>
          <div className="skeleton h-8 w-40 rounded-lg" />
        </div>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="rounded-xl border border-white/[0.07] bg-[#111318]/90 p-4">
              <div className="skeleton h-3 w-16 rounded" />
              <div className="skeleton mt-4 h-7 w-20 rounded-md" />
              <div className="skeleton mt-5 h-1.5 w-full rounded" />
            </div>
          ))}
        </div>
        <div className="grid gap-4 md:grid-cols-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="rounded-xl border border-white/[0.07] bg-[#111318]/90 p-5">
              <div className="skeleton h-4 w-24 rounded" />
              <div className="skeleton mt-4 h-8 w-28 rounded-md" />
              <div className="skeleton mt-6 h-24 w-full rounded-lg" />
            </div>
          ))}
        </div>
        <div className="flex items-center justify-center py-6">
          <Spinner label="正在采集系统指标与主机状态…" />
        </div>
      </div>
    );
  }

  /* ------------------------------ 首次加载失败 ------------------------------ */
  if (error && !data) {
    return (
      <div data-testid="dashboard-root" className="mx-auto flex h-full w-full max-w-[1400px] items-center justify-center p-6">
        <div data-testid="dashboard-error" className="w-full max-w-md rounded-2xl border border-white/[0.07] bg-[#111318]/90">
          <EmptyState
            icon={<CircleAlert />}
            title="仪表盘数据加载失败"
            description={error || "无法连接到控制台服务，请稍后重试。"}
            action={
              <Button onClick={() => void load(true)} disabled={refreshing}>
                {refreshing ? <RefreshCw className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
                重新加载
              </Button>
            }
          />
        </div>
      </div>
    );
  }

  if (!sys || !hosts) return null;

  const onlineRatio = hosts.total > 0 ? Math.round((hosts.online / hosts.total) * 100) : 0;
  const load1 = sys.loadAvg?.[0] ?? 0;
  const loadRatio = sys.cpuCount > 0 ? Math.min(100, (load1 / sys.cpuCount) * 100) : 0;

  return (
    <div data-testid="dashboard-root" className="scrollbar-thin mx-auto w-full max-w-[1400px] space-y-5 p-4 pb-10 sm:p-6">
      {/* ============ 顶部标题区 ============ */}
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <div className="mb-1.5 flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.16em] text-slate-500">
            <LayoutDashboard className="size-3.5 text-cyan-300" />
            Mission Control
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-50 sm:text-[26px]">
            {greeting}，<span className="bg-gradient-to-r from-cyan-200 via-sky-200 to-violet-300 bg-clip-text text-transparent">NEBULA 控制台</span>
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            实时掌握主机健康、资源负载与会话动态
            <span className="mx-2 hidden text-slate-600 sm:inline">·</span>
            <span className="mono hidden text-slate-500 sm:inline">{sys.hostname}</span>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2 rounded-full border border-white/[0.07] bg-white/[0.03] px-3 py-1.5 text-xs">
            <span className={cn("status-dot", hosts.online > 0 ? "status-online" : hosts.total > 0 ? "status-offline" : "status-unknown")} data-static="true" />
            <span className="text-slate-300">
              在线 <b className="text-emerald-300 tabular-nums">{hosts.online}</b>
              <span className="mx-1.5 text-slate-600">/</span>
              离线 <b className="text-rose-300 tabular-nums">{hosts.offline}</b>
            </span>
          </div>
          <div className="hidden items-center gap-2 rounded-full border border-white/[0.07] bg-white/[0.03] px-3 py-1.5 text-xs text-slate-300 md:flex">
            <Clock className="size-3.5 text-cyan-300" />
            <span className="mono tabular-nums">{clockText}</span>
          </div>
          <Button
            data-testid="dashboard-refresh"
            variant="outline"
            size="sm"
            onClick={() => void load(true)}
            disabled={refreshing}
            aria-label="刷新仪表盘"
          >
            <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
            刷新
          </Button>
        </div>
      </header>

      {/* 轮询失败但仍有旧数据时的温和提示 */}
      {error && data ? (
        <div className="flex items-center gap-2 rounded-lg border border-amber-400/25 bg-amber-400/10 px-3 py-2 text-xs text-amber-200">
          <CircleAlert className="size-3.5 shrink-0" />
          数据刷新失败，当前显示的是上次采集结果（{error}）
        </div>
      ) : null}

      {/* ============ 统计卡片 ============ */}
      <section aria-label="关键指标" className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
        <StatCard
          testId="dashboard-stat-hosts"
          label="主机总数"
          value={String(hosts.total)}
          sub={
            hosts.total > 0 ? (
              <span>
                在线 <span className="text-emerald-300">{hosts.online}</span> · 离线 <span className="text-rose-300">{hosts.offline}</span>
                {hosts.unknown > 0 ? <> · 未检测 {hosts.unknown}</> : null}
              </span>
            ) : (
              <span>尚未添加主机</span>
            )
          }
          icon={<Server className="size-5" />}
          accent="#22d3ee"
          glow="rgba(34,211,238,0.28)"
          progress={onlineRatio}
        />
        <StatCard
          testId="dashboard-stat-sessions"
          label="活动会话"
          value={String(data.sessions.connected || 0)}
          sub={
            <span>
              累计 <span className="text-violet-300">{data.sessions.total}</span> 次 · 快捷命令{" "}
              <span className="text-amber-300">{data.snippets.total}</span> 条
            </span>
          }
          icon={<Terminal className="size-5" />}
          accent="#a78bfa"
          glow="rgba(167,139,250,0.3)"
        />
        <StatCard
          testId="dashboard-stat-cpu"
          label="CPU 使用率"
          value={sys.cpuUsagePercent.toFixed(1)}
          unit="%"
          sub={
            <span className="truncate">
              {sys.cpuCount} 核 · 负载 {load1.toFixed(2)}
            </span>
          }
          icon={<Cpu className="size-5" />}
          accent="#38bdf8"
          glow="rgba(56,189,248,0.28)"
          progress={sys.cpuUsagePercent}
        />
        <StatCard
          testId="dashboard-stat-mem"
          label="内存使用率"
          value={sys.memPercent.toFixed(1)}
          unit="%"
          sub={
            <span>
              {formatBytes(sys.memUsed)} / {formatBytes(sys.memTotal)}
            </span>
          }
          icon={<MemoryStick className="size-5" />}
          accent="#e879f9"
          glow="rgba(232,121,249,0.26)"
          progress={sys.memPercent}
        />
        <StatCard
          testId="dashboard-stat-disk"
          label="磁盘使用率"
          value={sys.diskPercent.toFixed(1)}
          unit="%"
          sub={
            <span>
              {formatBytes(sys.diskUsed)} / {formatBytes(sys.diskTotal)}
            </span>
          }
          icon={<HardDrive className="size-5" />}
          accent="#fbbf24"
          glow="rgba(251,191,36,0.26)"
          progress={sys.diskPercent}
        />
      </section>

      {/* ============ 实时趋势图 ============ */}
      <section aria-label="资源实时趋势" className="grid gap-4 md:grid-cols-3">
        <ResourceChartCard
          testId="dashboard-chart-cpu"
          title="CPU 负载趋势"
          icon={<Cpu className="size-4" />}
          accent="#38bdf8"
          value={`${sys.cpuUsagePercent.toFixed(1)}%`}
          detail={`${sys.cpuCount} 核 · 负载 ${sys.loadAvg.map((n) => n.toFixed(2)).join(" / ")}`}
          points={cpuHistory}
          gradientId="dash-grad-cpu"
          footer={
            <div className="flex items-center justify-between text-[11px] text-slate-500">
              <span className="truncate">{sys.cpuModel}</span>
              <span className="shrink-0 tabular-nums">每 {POLL_MS / 1000}s 刷新</span>
            </div>
          }
        />
        <ResourceChartCard
          testId="dashboard-chart-mem"
          title="内存使用趋势"
          icon={<MemoryStick className="size-4" />}
          accent="#e879f9"
          value={`${sys.memPercent.toFixed(1)}%`}
          detail={`已用 ${formatBytes(sys.memUsed)} / 可用 ${formatBytes(sys.memAvailable)}`}
          points={memHistory}
          gradientId="dash-grad-mem"
          footer={
            <div className="flex items-center justify-between text-[11px] text-slate-500">
              <span>
                总量 {formatBytes(sys.memTotal)}
                {sys.swapTotal > 0 ? ` · Swap ${formatBytes(sys.swapUsed)}` : ""}
              </span>
              <span className="shrink-0 tabular-nums">每 {POLL_MS / 1000}s 刷新</span>
            </div>
          }
        />
        <ResourceChartCard
          testId="dashboard-chart-disk"
          title="磁盘使用趋势"
          icon={<HardDrive className="size-4" />}
          accent="#fbbf24"
          value={`${sys.diskPercent.toFixed(1)}%`}
          detail={`已用 ${formatBytes(sys.diskUsed)} / 可用 ${formatBytes(sys.diskAvailable)}`}
          points={diskHistory}
          gradientId="dash-grad-disk"
          footer={
            <div className="flex items-center justify-between text-[11px] text-slate-500">
              <span>根分区 {sys.diskMount || "/"}</span>
              <span className="shrink-0 tabular-nums">总量 {formatBytes(sys.diskTotal)}</span>
            </div>
          }
        />
      </section>

      {/* ============ 最近会话 + 快捷入口 ============ */}
      <section className="grid gap-4 lg:grid-cols-3">
        <Card data-testid="dashboard-recent-sessions" className="overflow-hidden rounded-xl border-white/[0.07] bg-[#111318]/90 lg:col-span-2">
          <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] px-5 py-3.5">
            <div className="flex items-center gap-2">
              <span className="flex size-7 items-center justify-center rounded-lg border border-white/[0.07] bg-cyan-400/10 text-cyan-300">
                <History className="size-3.5" />
              </span>
              <h2 className="text-sm font-semibold text-slate-100">最近会话</h2>
              {data.sessions.connected > 0 ? (
                <Badge variant="success" className="ml-1">
                  <span className="status-dot status-online !h-1.5 !w-1.5" data-static="true" />
                  {data.sessions.connected} 个活动
                </Badge>
              ) : null}
            </div>
            <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-cyan-300 hover:text-cyan-200" onClick={() => navigate("audit")}>
              查看全部
              <ArrowRight className="size-3.5" />
            </Button>
          </div>
          {recentSessions.length === 0 ? (
            <EmptyState
              compact
              icon={<Terminal />}
              title="暂无会话记录"
              description="连接一台主机并打开终端后，会话动态会显示在这里。"
              action={
                <Button size="sm" variant="secondary" onClick={() => navigate("terminal")}>
                  <Terminal className="size-3.5" />
                  打开终端
                </Button>
              }
            />
          ) : (
            <ul className="divide-y divide-white/[0.05]">
              {recentSessions.slice(0, 6).map((s) => {
                const st = SESSION_STATUS_STYLE[s.status] || SESSION_STATUS_STYLE.closed;
                return (
                  <li key={s.id} className="group flex items-center gap-3 px-5 py-3 transition-colors hover:bg-[rgba(148,178,255,0.04)]">
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-white/[0.07] bg-white/[0.03] text-slate-400">
                      <Terminal className="size-3.5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <p className="truncate text-sm font-medium text-slate-100">{s.hostName || s.title || "未命名主机"}</p>
                        <Badge variant={st.variant} className="shrink-0">
                          {st.label}
                        </Badge>
                      </div>
                      <p className="mono mt-0.5 truncate text-[11.5px] text-slate-500">
                        {s.username ? `${s.username}@` : ""}
                        {s.host || "-"}
                        {s.port ? `:${s.port}` : ""}
                      </p>
                    </div>
                    <div className="shrink-0 text-right">
                      <p className="text-xs tabular-nums text-slate-300">{formatRelativeTime(s.startedAt)}</p>
                      <p className="mt-0.5 text-[11px] text-slate-500">打开终端会话</p>
                    </div>
                    {s.hostId ? (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="hidden shrink-0 text-slate-400 group-hover:text-cyan-300 sm:inline-flex"
                        onClick={() => openHost(s.hostId)}
                        aria-label={`打开 ${s.hostName || s.host} 的终端`}
                      >
                        <ArrowRight className="size-4" />
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        <Card data-testid="dashboard-quick-actions" className="overflow-hidden rounded-xl border-white/[0.07] bg-[#111318]/90">
          <div className="flex items-center justify-between border-b border-white/[0.06] px-5 py-3.5">
            <div className="flex items-center gap-2">
              <span className="flex size-7 items-center justify-center rounded-lg border border-white/[0.07] bg-amber-400/10 text-amber-300">
                <Sparkles className="size-3.5" />
              </span>
              <h2 className="text-sm font-semibold text-slate-100">快捷入口</h2>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2.5 p-4">
            <button
              type="button"
              data-testid="quick-action-new-host"
              onClick={newHost}
              className="group relative flex flex-col items-start gap-2 overflow-hidden rounded-xl border border-white/[0.07] bg-white/[0.02] p-3 text-left transition-all duration-200 hover:-translate-y-0.5 hover:border-white/[0.16] hover:bg-white/[0.05]"
            >
              <span className="flex size-9 items-center justify-center rounded-[10px] border border-cyan-400/20 bg-cyan-400/10 text-cyan-300">
                <Plus className="size-4" />
              </span>
              <span>
                <span className="block text-[13px] font-medium text-slate-100">新建主机</span>
                <span className="mt-0.5 block text-[11px] leading-snug text-slate-500">添加 SSH 连接配置</span>
              </span>
            </button>
            {quickActions.map((a) => (
              <button
                key={a.view}
                type="button"
                data-testid={a.testId}
                onClick={() => navigate(a.view)}
                className="group relative flex flex-col items-start gap-2 overflow-hidden rounded-xl border border-white/[0.07] bg-white/[0.02] p-3 text-left transition-all duration-200 hover:-translate-y-0.5 hover:border-white/[0.16] hover:bg-white/[0.05]"
              >
                <span
                  className="flex size-9 items-center justify-center rounded-[10px] border"
                  style={{ color: a.color, background: `${a.color}14`, borderColor: `${a.color}26` }}
                >
                  {a.icon}
                </span>
                <span>
                  <span className="block text-[13px] font-medium text-slate-100">{a.label}</span>
                  <span className="mt-0.5 block text-[11px] leading-snug text-slate-500">{a.desc}</span>
                </span>
              </button>
            ))}
          </div>
          {/* 控制台所在服务器摘要 */}
          <div className="mx-4 mb-4 rounded-xl border border-white/[0.06] bg-black/20 p-3">
            <div className="mb-2 flex items-center gap-2 text-[11px] font-medium uppercase tracking-wider text-slate-500">
              <Activity className="size-3.5 text-cyan-300" />
              控制台服务器
            </div>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-500">主机名</dt>
                <dd className="mono truncate text-slate-200">{sys.hostname}</dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-500">运行时间</dt>
                <dd className="truncate text-slate-200">{formatUptime(sys.uptimeSec)}</dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-500">系统</dt>
                <dd className="truncate text-slate-200">{sys.platform} {sys.arch}</dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-500">{/^go\b/i.test(sys.nodeVersion || "") ? "Go 运行时" : "运行时"}</dt>
                <dd className="mono truncate text-slate-200" data-testid="dashboard-runtime-version" title={sys.nodeVersion}>
                  {sys.nodeVersion}
                </dd>
              </div>
            </dl>
          </div>
        </Card>
      </section>

      {/* ============ 主机健康状态 ============ */}
      <Card data-testid="dashboard-host-health" className="overflow-hidden rounded-xl border-white/[0.07] bg-[#111318]/90">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <span className="icon-tile size-7 rounded-lg text-emerald-300">
              <Gauge className="size-3.5" />
            </span>
            <h2 className="text-sm font-semibold text-slate-100">主机健康状态</h2>
            {hosts.byGroup.length > 0 ? (
              <div className="ml-1 hidden flex-wrap items-center gap-1.5 sm:flex">
                {hosts.byGroup.slice(0, 4).map((g) => (
                  <Badge key={g.group} variant="secondary">
                    {g.group} · {g.count}
                  </Badge>
                ))}
              </div>
            ) : null}
          </div>
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-cyan-300 hover:text-cyan-200" onClick={newHost}>
            <Plus className="size-3.5" />
            添加主机
          </Button>
        </div>

        {hostList.length === 0 ? (
          <div data-testid="dashboard-empty-hosts">
            <EmptyState
              icon={<Server />}
              title="还没有任何主机"
              description="添加你的第一台 SSH 主机，开始远程终端管理、文件传输与软件安装。配置仅保存在本地控制台并使用 AES-256-GCM 加密。"
              action={
                <>
                  <Button data-testid="dashboard-add-host-btn" onClick={newHost}>
                    <Plus className="size-4" />
                    添加第一台主机
                  </Button>
                  <Button variant="secondary" onClick={() => navigate("snippets")}>
                    <Zap className="size-4" />
                    先看看快捷命令
                  </Button>
                </>
              }
            />
          </div>
        ) : (
          <ul className="divide-y divide-white/[0.05]">
            {hostList.map((h) => {
              const expanded = expandedHost === h.id;
              const statsEntry = hostStats[h.id];
              return (
                <li key={h.id} data-testid={`dashboard-host-row-${h.id}`} className="transition-colors hover:bg-[rgba(148,178,255,0.035)]">
                  <div className="flex flex-wrap items-center gap-3 px-4 py-3 sm:px-5">
                    <button
                      type="button"
                      onClick={() => openHost(h.id)}
                      className="flex min-w-0 flex-1 items-center gap-3 text-left"
                      aria-label={`打开 ${h.name} 终端`}
                    >
                      <span
                        className="flex size-9 shrink-0 items-center justify-center rounded-lg border text-sm font-semibold"
                        style={{ color: h.color || "#22d3ee", background: `${h.color || "#22d3ee"}14`, borderColor: `${h.color || "#22d3ee"}33` }}
                      >
                        {h.name.slice(0, 1).toUpperCase()}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <HostStatusDot status={h.lastStatus} />
                          <span className="truncate text-sm font-medium text-slate-100">{h.name}</span>
                          <Badge variant="outline" className="hidden shrink-0 sm:inline-flex">
                            {h.group || "未分组"}
                          </Badge>
                        </div>
                        <p className="mono mt-0.5 truncate text-[11.5px] text-slate-500">
                          {h.username}@{h.host}:{h.port}
                        </p>
                      </div>
                    </button>
                    <div className="flex shrink-0 items-center gap-2">
                      <div className="hidden text-right sm:block">
                        <p
                          className={cn(
                            "text-xs font-medium",
                            h.lastStatus === "online" ? "text-emerald-300" : h.lastStatus === "offline" ? "text-rose-300" : "text-slate-400",
                          )}
                        >
                          {hostStatusLabel(h.lastStatus)}
                        </p>
                        <p className="text-[11px] text-slate-500">
                          {h.lastCheckedAt ? formatRelativeTime(h.lastCheckedAt) : "尚未检测"}
                        </p>
                      </div>
                      <Button
                        data-testid={`dashboard-host-stats-btn-${h.id}`}
                        variant="ghost"
                        size="icon-sm"
                        className="text-slate-400 hover:text-cyan-300"
                        onClick={() => toggleHost(h)}
                        aria-label={`查看 ${h.name} 远程指标`}
                        aria-expanded={expanded}
                      >
                        {expanded ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        className="h-8"
                        onClick={() => openHost(h.id)}
                      >
                        <Terminal className="size-3.5" />
                        <span className="hidden sm:inline">终端</span>
                      </Button>
                    </div>
                  </div>

                  {/* 展开：远程主机指标 */}
                  {expanded ? (
                    <div className="animate-fade-in border-t border-dashed border-[rgba(148,178,255,0.08)] bg-[rgba(7,12,26,0.45)] px-5 py-3.5">
                      {statsEntry === "loading" || statsEntry === undefined ? (
                        <Spinner label="正在通过 SSH 采集远程指标…" />
                      ) : statsEntry.ok && statsEntry.stats ? (
                        <div className="space-y-2.5">
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400">
                            {statsEntry.stats.uptimeText ? (
                              <span className="mono inline-flex items-center gap-1.5 break-all text-slate-300">
                                <Clock className="size-3.5 shrink-0 text-cyan-300" />
                                {statsEntry.stats.uptimeText}
                              </span>
                            ) : null}
                            {statsEntry.latencyMs !== undefined ? (
                              <span className="ml-auto shrink-0 text-slate-500">耗时 {statsEntry.latencyMs} ms</span>
                            ) : null}
                          </div>
                          <div className="grid gap-2.5 sm:grid-cols-3">
                            <RemoteMetric
                              label="负载"
                              icon={<Activity className="size-3.5" />}
                              text={
                                statsEntry.stats.loadAvg
                                  ? statsEntry.stats.loadAvg.map((n) => n.toFixed(2)).join(" / ")
                                  : "—"
                              }
                              percent={
                                statsEntry.stats.loadAvg && sys.cpuCount > 0
                                  ? Math.min(100, (statsEntry.stats.loadAvg[0] / sys.cpuCount) * 100)
                                  : undefined
                              }
                              color="#38bdf8"
                            />
                            <RemoteMetric
                              label="内存"
                              icon={<MemoryStick className="size-3.5" />}
                              text={
                                statsEntry.stats.memTotalMb
                                  ? `${statsEntry.stats.memUsedMb ?? 0} / ${statsEntry.stats.memTotalMb} MB`
                                  : "—"
                              }
                              percent={statsEntry.stats.memPercent}
                              color="#e879f9"
                            />
                            <RemoteMetric
                              label="磁盘 /"
                              icon={<HardDrive className="size-3.5" />}
                              text={
                                statsEntry.stats.diskTotal
                                  ? `${statsEntry.stats.diskUsed ?? "?"} / ${statsEntry.stats.diskTotal}`
                                  : "—"
                              }
                              percent={statsEntry.stats.diskPercent}
                              color="#fbbf24"
                            />
                          </div>
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-rose-300">
                          <span className="inline-flex items-center gap-1.5">
                            <WifiOff className="size-3.5 shrink-0" />
                            无法获取远程指标：{statsEntry.error || "连接失败"}
                          </span>
                          <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => void fetchHostStats(h.id)}>
                            <RefreshCw className="size-3" />
                            重试
                          </Button>
                        </div>
                      )}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {/* ============ 数据备份（SQLite 自动备份/恢复） ============ */}
      <SystemBackupCard />

      <footer className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-slate-600">
        <span className="inline-flex items-center gap-1.5">
          <Wifi className="size-3" />
          NEBULA Console · 数据每 {POLL_MS / 1000} 秒自动刷新 · 最近采集 {formatRelativeTime(sys.timestamp)}
        </span>
        <span className="tabular-nums">负载均值 {loadRatio.toFixed(0)}% 容量</span>
      </footer>
    </div>
  );
}

/* ------------------------------ 趋势图卡片 ------------------------------ */

function ResourceChartCard({
  testId,
  title,
  icon,
  accent,
  value,
  detail,
  points,
  gradientId,
  footer,
}: {
  testId: string;
  title: string;
  icon: React.ReactNode;
  accent: string;
  value: string;
  detail: string;
  points: number[];
  gradientId: string;
  footer?: React.ReactNode;
}) {
  return (
    <Card data-testid={testId} className="overflow-hidden rounded-xl border-white/[0.07] bg-[#111318]/90 p-4 sm:p-5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-xs font-medium text-slate-400">
            <span className="inline-flex size-6 items-center justify-center rounded-md border border-white/[0.06]" style={{ color: accent, background: `${accent}14` }}>
              {icon}
            </span>
            {title}
          </div>
          <p className="mt-2 text-[24px] font-semibold leading-none tracking-tight tabular-nums text-slate-50">
            {value}
          </p>
          <p className="mt-1.5 truncate text-[11.5px] text-slate-500">{detail}</p>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-white/[0.07] bg-white/[0.03] px-2 py-0.5 text-[10px] font-medium text-slate-400">
          <span className="size-1.5 rounded-full" style={{ background: accent }} />
          LIVE
        </span>
      </div>
      <div className="mt-3">
        <MiniAreaChart points={points} color={accent} gradientId={gradientId} height={104} />
      </div>
      {footer ? <div className="mt-2 border-t border-[rgba(148,178,255,0.07)] pt-2.5">{footer}</div> : null}
    </Card>
  );
}

/* ------------------------------ 远程指标小条 ------------------------------ */

function RemoteMetric({
  label,
  icon,
  text,
  percent,
  color,
}: {
  label: string;
  icon: React.ReactNode;
  text: string;
  percent?: number;
  color: string;
}) {
  const pct = typeof percent === "number" && Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : undefined;
  return (
    <div className="rounded-lg border border-[rgba(148,178,255,0.09)] bg-[rgba(15,23,44,0.5)] px-3 py-2">
      <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
        <span className="inline-flex items-center gap-1.5" style={{ color }}>
          {icon}
          {label}
        </span>
        {pct !== undefined ? <span className="tabular-nums text-slate-300">{pct.toFixed(0)}%</span> : null}
      </div>
      <p className="mono mt-1 truncate text-xs text-slate-200">{text}</p>
      {pct !== undefined ? (
        <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-[rgba(148,178,255,0.12)]">
          <div className="h-full rounded-full transition-[width] duration-500" style={{ width: `${pct}%`, background: color, boxShadow: `0 0 8px ${color}` }} />
        </div>
      ) : null}
    </div>
  );
}

export default Dashboard;
