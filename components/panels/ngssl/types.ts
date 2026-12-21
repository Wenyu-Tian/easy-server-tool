/** SSL 证书管理面板：API 类型与公共工具 */

export type NotifyType = "info" | "success" | "error";

export interface NginxSslPanelProps {
  hosts?: import("@/lib/types").HostPublic[];
  hostId?: string;
  onNotify?: (msg: string, type?: NotifyType) => void;
}

export type CertStatus = "valid" | "expiring" | "expired" | "error";

export interface CertSummary {
  subject: string;
  issuer: string;
  notBefore: string;
  notAfter: string;
  daysLeft: number;
  serial: string;
  sans: string[];
  fingerprint?: string;
  status: CertStatus;
  error?: string;
  pemSummary?: string;
}

export interface SiteSSLInfo {
  enabled: boolean;
  certPath?: string;
  keyPath?: string;
  forceHttps: boolean;
  type?: string;
  autoRenew: boolean;
  lastIssueAt?: string;
  lastCheckAt?: string;
  status?: string;
  error?: string;
  cert?: CertSummary;
}

export interface OverviewSite {
  name: string;
  scope: "sites-available" | "conf.d";
  enabled: boolean;
  path: string;
  domains: string[];
  ssl: SiteSSLInfo;
  listenPorts?: number[];
  webroot?: string;
  mtime?: number;
  truncated?: boolean;
}

export interface OverviewSummary {
  total: number;
  httpsSites: number;
  expiringSoon: number;
  expired: number;
  noSsl: number;
  errors?: number;
}

export interface CertbotStatus {
  installed: boolean;
  version?: string;
  autoRenewTimer: boolean;
  timerEnabled?: string;
  timerActive?: string;
}

export interface OverviewResult {
  hostId: string;
  sites: OverviewSite[];
  summary: OverviewSummary;
  certbot: CertbotStatus;
  acmeAvailable?: boolean;
  nginxTestOk?: boolean;
  nginxTestOut?: string;
  checkedAt: string;
}

export interface IssueResult {
  ok: boolean;
  site?: OverviewSite;
  cert?: CertSummary;
  type: string;
  tested: boolean;
  reloaded: boolean;
  backup?: string;
  output?: string;
  message?: string;
}

export interface SiteToggleResult {
  ok: boolean;
  site?: OverviewSite;
  forceHttps: boolean;
  tested: boolean;
  reloaded: boolean;
  backup?: string;
  message: string;
}

export interface RemoveResult {
  ok: boolean;
  removed: string;
  filesDir?: string;
  dirRemoved: boolean;
  tested: boolean;
  reloaded: boolean;
  backup?: string;
  site?: OverviewSite;
  message: string;
}

export interface RenewResult {
  ok: boolean;
  type?: string;
  renewed: string[];
  output?: string;
  message: string;
}

export interface CertbotInstallResult {
  ok: boolean;
  installed: boolean;
  version?: string;
  alreadyInstalled?: boolean;
  output?: string;
  message: string;
}

export interface AutoRenewResult {
  ok: boolean;
  enabled: boolean;
  timerEnabled?: string;
  timerActive?: string;
  output?: string;
  message: string;
  site?: OverviewSite;
}

export interface SslApiError extends Error {
  status: number;
  details?: string;
  data?: Record<string, unknown>;
}

export async function sslApi<T>(path: string, init?: RequestInit): Promise<T> {
  const url = `/api/plugins/nginx-ssl/api${path}`;
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: {
        "X-Requested-With": "XMLHttpRequest",
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers || {}),
      },
    });
  } catch {
    const e = new Error("网络请求失败，请检查控制台服务是否在线") as SslApiError;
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
    const e = new Error(message) as SslApiError;
    e.status = res.status;
    e.details = typeof obj.details === "string" ? obj.details : undefined;
    e.data = obj;
    throw e;
  }
  return data as T;
}

export function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message;
  return "发生未知错误";
}

export function formatDate(iso?: string | null): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function formatDateTime(iso?: string | null): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatClock(d: Date | null): string {
  if (!d) return "尚未刷新";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function certTypeLabel(t?: string): string {
  switch (t) {
    case "letsencrypt":
      return "Let's Encrypt";
    case "self-signed":
      return "自签证书";
    case "custom":
      return "自定义上传";
    case "unknown":
      return "未知";
    default:
      return "";
  }
}

export function siteKey(s: { scope: string; name: string }): string {
  return `${s.scope}:${s.name}`;
}
