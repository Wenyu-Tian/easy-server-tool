/** Nginx 运维面板：API 类型与公共工具 */

export type NotifyType = "info" | "success" | "error";

export interface NginxPanelProps {
  hosts?: import("@/lib/types").HostPublic[];
  hostId?: string;
  onNotify?: (msg: string, type?: NotifyType) => void;
}

export interface ConfigTest {
  ok: boolean;
  output: string;
}

export interface NginxStatus {
  hostId: string;
  installed: boolean;
  version?: string;
  running: boolean;
  activeState?: string;
  pid?: number;
  configTest?: ConfigTest;
  ports?: number[];
  siteCount?: number;
  error?: string;
}

export interface ServiceResult {
  ok: boolean;
  action: string;
  output: string;
  status?: NginxStatus;
}

export interface SiteTargets {
  root?: string[];
  proxyPass?: string[];
  redirect?: string[];
}

export interface SiteInfo {
  id: string;
  name: string;
  scope: "sites-available" | "conf.d";
  enabled: boolean;
  path: string;
  availablePath?: string;
  hasSsl: boolean;
  serverNames: string[];
  listens: string[];
  targets: SiteTargets;
  size: number;
  mtime?: number;
  summary: string;
  truncated?: boolean;
}

export interface SitesResponse {
  hostId: string;
  sites: SiteInfo[];
}

export interface SiteDetailResponse {
  site: SiteInfo;
  content: string;
}

export interface SiteSaveResponse {
  ok: boolean;
  site?: SiteInfo;
  tested: boolean;
  reloaded: boolean;
  backup?: string;
}

export interface SiteDeleteResponse {
  ok: boolean;
  deleted: string;
  backup?: string;
  reloaded?: boolean;
}

export interface ConfigResponse {
  path: string;
  content: string;
  backups?: string[];
}

export interface ConfigSaveResponse {
  ok: boolean;
  tested: boolean;
  reloaded: boolean;
  backup?: string;
}

export interface LogsResponse {
  type: "access" | "error";
  path: string;
  lines: string[];
  available: boolean;
  error?: string;
}

export interface UpstreamServer {
  addr: string;
  weight?: number;
  backup?: boolean;
  down?: boolean;
}

export interface Upstream {
  name: string;
  servers: UpstreamServer[];
  site?: string;
}

export interface UpstreamsResponse {
  upstreams: Upstream[];
}

export interface SiteTemplate {
  id: string;
  label: string;
  hint: string;
  content: string;
}

/** 解析 API 错误对象（保留 details 等额外字段） */
export interface NginxApiError extends Error {
  status: number;
  details?: string;
  output?: string;
  data?: Record<string, unknown>;
}

export async function nginxApi<T>(path: string, init?: RequestInit): Promise<T> {
  const url = `/api/plugins/nginx/api${path}`;
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: {
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers || {}),
      },
    });
  } catch {
    const e = new Error("网络请求失败，请检查控制台服务是否在线") as NginxApiError;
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
    const e = new Error(message) as NginxApiError;
    e.status = res.status;
    e.details = typeof obj.details === "string" ? obj.details : undefined;
    e.output = typeof obj.output === "string" ? obj.output : undefined;
    e.data = obj;
    throw e;
  }
  return data as T;
}

export function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message;
  return "发生未知错误";
}

export function formatTime(ts?: number | string | null): string {
  if (!ts) return "-";
  const d = typeof ts === "number" ? new Date(ts < 1e12 ? ts * 1000 : ts) : new Date(ts);
  if (Number.isNaN(d.getTime())) return "-";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatClock(d: Date | null): string {
  if (!d) return "尚未刷新";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
