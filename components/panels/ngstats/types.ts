/** Nginx 访问统计面板：API 类型与工具函数 */

export type NotifyType = "info" | "success" | "error";

export interface NginxStatsPanelProps {
  pluginId?: string;
  panelId?: string;
  hosts?: import("@/lib/types").HostPublic[];
  hostId?: string;
  onNotify?: (msg: string, type?: NotifyType) => void;
  onOpenPluginPanel?: (pluginId: string, panelId?: string) => void;
}

export type StatsRange = "1h" | "6h" | "24h" | "7d" | "all";

export interface LogFileInfo {
  path: string;
  sizeBytes: number;
  sites?: string[];
  missing?: boolean;
}

export interface SourcesResponse {
  accessLogs: LogFileInfo[];
  errorLogs: LogFileInfo[];
  available: boolean;
  notices?: string[];
}

export interface TrendBucket {
  bucket: string;
  requests: number;
  errors: number;
  bytes: number;
  uniqueVisitors: number;
}

export interface CodeCount {
  code: number;
  count: number;
}

export interface MethodCount {
  method: string;
  count: number;
}

export interface PathStat {
  path: string;
  count: number;
  bytes: number;
  errors: number;
  share: number;
}

export interface RefererStat {
  referer: string;
  count: number;
  share: number;
}

export interface UAStat {
  ua: string;
  count: number;
  share: number;
}

export interface IPStat {
  ip: string;
  count: number;
  bytes: number;
  share: number;
  private?: boolean;
}

export interface BrowserShare {
  name: string;
  count: number;
  share: number;
}

export interface AnalyzeResponse {
  range: StatsRange;
  rangeLabel?: string;
  generatedAt: string;
  sourcePaths: string[];
  source?: string;
  windowStart?: string;
  windowEnd?: string;
  bucketSeconds: number;
  totalRequests: number;
  linesParsed: number;
  linesSkipped: number;
  truncated: boolean;
  uniqueVisitors: number;
  bandwidthBytes: number;
  avgBytesPerRequest: number;
  requestsPerSec: number;
  errorRate: number;
  statusClasses: Record<string, number>;
  statusCodes: CodeCount[];
  methodDist: MethodCount[];
  topPaths: PathStat[];
  topReferers: RefererStat[];
  topUserAgents: UAStat[];
  topIps: IPStat[];
  trend: TrendBucket[];
  botShare: number;
  botRequests?: number;
  browserRequests?: number;
  browsers?: BrowserShare[];
  notices?: string[];
  maxLines?: number;
  cached?: boolean;
  available?: boolean;
  site?: string;
  logFile?: string;
  sourceFiles?: LogFileInfo[];
}

export interface ErrorLine {
  ts?: string;
  level: string;
  message: string;
  raw?: string;
}

export interface ErrorPattern {
  pattern: string;
  count: number;
  sample: string;
  level?: string;
  lastTs?: string;
}

export interface ErrorsResponse {
  lines: ErrorLine[];
  byLevel: Record<string, number>;
  topMessages: ErrorPattern[];
  total: number;
  linesParsed?: number;
  linesSkipped?: number;
  sourcePaths: string[];
  truncated: boolean;
  notices?: string[];
  available?: boolean;
  range?: StatsRange;
  rangeLabel?: string;
}

export interface StatsApiError extends Error {
  status: number;
}

export async function statsApi<T>(path: string, init?: RequestInit): Promise<T> {
  const url = `/api/plugins/nginx-stats/api${path}`;
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      credentials: "same-origin",
      headers: {
        "X-Requested-With": "XMLHttpRequest",
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers || {}),
      },
    });
  } catch {
    const e = new Error("网络请求失败，请检查控制台服务是否在线") as StatsApiError;
    e.status = 0;
    throw e;
  }
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    const message = typeof obj.error === "string" && obj.error ? obj.error : `请求失败（HTTP ${res.status}）`;
    const e = new Error(message) as StatsApiError;
    e.status = res.status;
    throw e;
  }
  return data as T;
}

export function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message;
  return "发生未知错误";
}

export function fmtNumber(n: number): string {
  if (!Number.isFinite(n)) return "-";
  return Math.round(n).toLocaleString("en-US");
}

export function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "-";
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const v = bytes / Math.pow(1024, i);
  return `${i === 0 ? Math.round(v) : v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)} ${units[i]}`;
}

export function fmtPercent(ratio: number, digits = 1): string {
  if (!Number.isFinite(ratio)) return "-";
  return `${(ratio * 100).toFixed(digits)}%`;
}

export function fmtRate(n: number): string {
  if (!Number.isFinite(n)) return "-";
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  if (n >= 10) return n.toFixed(1);
  if (n >= 1) return n.toFixed(2);
  return n.toFixed(3);
}

export function fmtClock(d: Date | null): string {
  if (!d) return "尚未刷新";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function fmtBucketLabel(iso: string, range: StatsRange, bucketSeconds: number): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  const span = (range === "1h" ? 3600 : range === "6h" ? 6 * 3600 : range === "24h" ? 86400 : 86400 * 7);
  const useMonth = range === "all" && bucketSeconds >= 86400;
  const useYear = range === "all" && bucketSeconds >= 30 * 86400;
  if (useYear) return `${d.getFullYear()}-${p(d.getMonth() + 1)}`;
  if (useMonth || range === "7d" || range === "all") {
    if (bucketSeconds >= 86400) return `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  if (span >= 86400 * 2) return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmtFullTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function shortPath(p: string, max = 42): string {
  if (p.length <= max) return p;
  return `${p.slice(0, max - 1)}…`;
}
