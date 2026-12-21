/** 监控告警面板：API 类型与公共工具 */

import { api } from "@/lib/api";

export type NotifyType = "info" | "success" | "error";

export interface MonitorPanelProps {
  hosts?: import("@/lib/types").HostPublic[];
  hostId?: string;
  onNotify?: (msg: string, type?: NotifyType) => void;
}

export type Severity = "info" | "warning" | "critical";

export interface TopProc {
  pid: number;
  pcpu: number;
  pmem: number;
  comm: string;
}

export interface Metrics {
  ts: number;
  cpuPercent: number;
  memTotal: number;
  memUsed: number;
  memAvailable: number;
  memPercent: number;
  swapTotal: number;
  swapUsed: number;
  swapPercent: number;
  load1: number;
  load5: number;
  load15: number;
  loadPerCore: number;
  cpuCores?: number;
  diskMount: string;
  diskTotal: number;
  diskUsed: number;
  diskAvailable: number;
  diskPercent: number;
  uptimeSec: number;
  processCount: number;
  netRxBytes: number;
  netTxBytes: number;
  netRxRate?: number;
  netTxRate?: number;
  topCpu: TopProc[];
  topMem: TopProc[];
  collectedAt?: number;
  collectionMs?: number;
}

export interface MetricsSnapshot {
  ts: number;
  cpu: number;
  mem: number;
  disk: number;
  load1: number;
  load5: number;
  load15: number;
  loadPerCore: number;
  swap: number;
  uptimeSec: number;
  processCount: number;
  memUsed: number;
  memTotal: number;
  diskUsed: number;
  diskTotal: number;
  netRxBytes: number;
  netTxBytes: number;
  netRxRate?: number;
  netTxRate?: number;
}

export interface SeriesPoint {
  ts: number;
  cpu: number;
  mem: number;
  disk: number;
  load1: number;
  load5: number;
  load15: number;
  netRxRate?: number;
  netTxRate?: number;
}

export interface Target {
  hostId: string;
  name?: string;
  hostName?: string;
  enabled: boolean;
  intervalSec: number;
  lastTs?: number;
  lastSnapshot?: MetricsSnapshot;
}

export interface RuleTarget {
  hostId?: string;
  url?: string;
  domain?: string;
  port?: number;
  processName?: string;
}

export interface Rule {
  id: string;
  name: string;
  hostId?: string;
  metric: string;
  comparator: string;
  threshold: number;
  durationSec?: number;
  failCount?: number;
  severity: Severity;
  enabled: boolean;
  cooldownSec: number;
  notifyResolved?: boolean;
  target?: RuleTarget | null;
  condition?: string;
  metricLabel?: string;
  lastTriggeredAt?: number;
}

export interface Channel {
  id: string;
  name: string;
  type: "webhook" | "browser";
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  enabled: boolean;
}

export interface NotifyResult {
  channelId: string;
  ok: boolean;
  error?: string;
  status?: string;
}

export interface AlertRecord {
  id: string;
  ts: number;
  ruleId: string;
  ruleName: string;
  hostId?: string;
  hostName?: string;
  metric: string;
  value: number;
  threshold: number;
  severity: Severity;
  message: string;
  status?: "firing" | "resolved";
  notified: NotifyResult[];
}

export interface OverviewResponse {
  targets: Target[];
  rules: { total: number; enabled: number; firing: number };
  channels: Channel[];
  alertsToday: number;
  historyTotal?: number;
  latestPerHost: { hostId: string; hostName?: string; ts: number; metrics: MetricsSnapshot }[];
  serverTime: number;
}

export interface HostMetricsResponse {
  hostId: string;
  hostName?: string;
  metrics: Metrics | null;
  series: SeriesPoint[];
  collectedAt: number;
  error?: string;
  lastMetrics?: MetricsSnapshot;
}

export interface CollectNowResponse extends HostMetricsResponse {
  latest?: MetricsSnapshot;
}

export interface RuleTestResponse {
  ok: boolean;
  ruleId: string;
  hostId: string;
  hostName?: string;
  metric: string;
  value: number;
  threshold: number;
  triggered: boolean;
  message?: string;
  condition?: string;
  valueText?: string;
  error?: string;
}

export interface JailStatus {
  name: string;
  currentlyFailed: number;
  totalFailed: number;
  currentlyBanned: number;
  totalBanned: number;
  bannedIps?: string[];
  bannedIpsDetail?: { ip: string }[];
  findtime?: number;
  bantime?: number;
  maxretry?: number;
  logpath?: string;
  ignoreself?: boolean | null;
}

export interface F2BStatus {
  hostId: string;
  installed: boolean;
  version?: string;
  active: boolean;
  state?: string;
  jails: JailStatus[];
  bannedTotal: number;
  error?: string;
}

export interface F2BActionResponse {
  ok: boolean;
  action: string;
  output: string;
  status?: F2BStatus;
}

export interface F2BJailDetailResponse {
  hostId: string;
  jail: string;
  status?: JailStatus;
  bantime?: number;
  findtime?: number;
  maxretry?: number;
  logpath?: string;
  actions?: string;
  raw?: string;
}

export interface F2BConfigResponse {
  hostId: string;
  path: string;
  exists: boolean;
  content: string;
  jailD?: string[];
  note?: string;
  truncated?: boolean;
}

/** 插件 API 封装（走 lib/api：自动带 X-Requested-With / CSRF 与 401 处理） */
export function monApi<T>(path: string, init?: RequestInit): Promise<T> {
  return api<T>(`/api/plugins/monitor-center/api${path}`, init);
}

export function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message;
  return "发生未知错误";
}

export const METRIC_OPTIONS: { value: string; label: string; numeric: boolean; unit?: string }[] = [
  { value: "cpu_percent", label: "CPU 使用率", numeric: true, unit: "%" },
  { value: "mem_percent", label: "内存使用率", numeric: true, unit: "%" },
  { value: "disk_percent", label: "磁盘使用率", numeric: true, unit: "%" },
  { value: "load1", label: "1 分钟负载", numeric: true },
  { value: "load_per_core", label: "每核负载", numeric: true },
  { value: "swap_percent", label: "Swap 使用率", numeric: true, unit: "%" },
  { value: "site_down", label: "站点不可访问", numeric: false },
  { value: "host_down", label: "主机离线", numeric: false },
  { value: "nginx_down", label: "Nginx 未运行", numeric: false },
  { value: "process_missing", label: "进程不存在", numeric: false },
];

export const METRIC_LABEL: Record<string, string> = Object.fromEntries(METRIC_OPTIONS.map((m) => [m.value, m.label]));

export const SEVERITY_LABEL: Record<string, string> = { info: "提示", warning: "警告", critical: "严重" };

export const COMPARATOR_LABEL: Record<string, string> = {
  ">": "> 大于",
  ">=": "≥ 大于等于",
  "<": "< 小于",
  "<=": "≤ 小于等于",
  "==": "= 等于",
  "!=": "≠ 不等于",
  down: "不可用 / 触发",
};

export function formatTs(ts?: number | null, withSeconds = false): string {
  if (!ts) return "-";
  const d = new Date(ts < 1e12 ? ts * 1000 : ts);
  if (Number.isNaN(d.getTime())) return "-";
  const pad = (n: number) => String(n).padStart(2, "0");
  const base = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return withSeconds ? `${base}:${pad(d.getSeconds())}` : base;
}

export function formatClock(d: Date | null): string {
  if (!d) return "尚未刷新";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatBytes(n?: number): string {
  if (!n || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

export function formatRate(n?: number): string {
  if (!n || n <= 0) return "0 B/s";
  return `${formatBytes(n)}/s`;
}

export function formatUptime(sec?: number): string {
  if (!sec || sec <= 0) return "-";
  const s = Math.floor(sec);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}天 ${h}小时`;
  if (h > 0) return `${h}小时 ${m}分`;
  return `${m}分 ${s % 60}秒`;
}

export function formatDuration(sec?: number): string {
  if (sec === undefined || sec === null || sec === 0) return "-";
  if (sec < 0) return "永久";
  if (sec >= 86400) return `${Math.round(sec / 86400)} 天`;
  if (sec >= 3600) return `${Math.round(sec / 3600)} 小时`;
  if (sec >= 60) return `${Math.round(sec / 60)} 分钟`;
  return `${sec} 秒`;
}

export function severityBadgeClass(sev: string): string {
  switch (sev) {
    case "critical":
      return "border-rose-400/40 bg-rose-500/15 text-rose-200";
    case "warning":
      return "border-amber-400/40 bg-amber-500/15 text-amber-200";
    default:
      return "border-sky-400/40 bg-sky-500/15 text-sky-200";
  }
}
