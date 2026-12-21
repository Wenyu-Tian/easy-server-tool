/** Nginx 建站向导面板：API 类型与工具 */

export type NotifyType = "info" | "success" | "error";

export interface NginxWizardPanelProps {
  pluginId?: string;
  panelId?: string;
  hosts?: import("@/lib/types").HostPublic[];
  hostId?: string;
  onNotify?: (msg: string, type?: NotifyType) => void;
  onOpenPluginPanel?: (pluginId: string, panelId?: string) => void;
}

export interface PHPRuntime {
  installed: boolean;
  version?: string;
  fpmService?: string;
  fpmSock?: string;
}

export interface RuntimeBin {
  installed: boolean;
  version?: string;
  binPath?: string;
}

export interface Runtimes {
  hostId?: string;
  os: string;
  distro: string;
  php: PHPRuntime;
  node: RuntimeBin;
  java: RuntimeBin;
  go: RuntimeBin;
  python3: RuntimeBin;
  pm2: { installed: boolean };
  systemd: boolean;
  sudo: "root" | "passwordless" | "none" | string;
  nginx: { installed: boolean; version?: string; running: boolean };
  sites: { count: number };
}

export type WizardType = "static" | "php" | "node" | "java" | "go" | "python" | "proxy";

export interface EnvPair {
  key: string;
  value: string;
}

export interface AppSpec {
  port: number;
  startCommand?: string;
  cwd?: string;
  user?: string;
  env?: EnvPair[];
  healthPath?: string;
}

export interface WizardRequest {
  hostId: string;
  type: WizardType;
  name: string;
  domains: string[];
  listenPort?: number;
  scope?: "sites-available" | "conf.d";
  phpVersion?: string;
  app?: AppSpec;
  root?: string;
  ssl?: boolean;
  proxyTarget?: string;
  forceHttps?: boolean;
  createIndex?: boolean;
  installPhp?: boolean;
}

export interface PlanFile {
  path: string;
  content: string;
  description: string;
  mode?: string;
}

export interface PlanCommand {
  description: string;
  command: string;
}

export interface WizardPlan {
  ok: boolean;
  type: string;
  name: string;
  files: PlanFile[];
  commands: PlanCommand[];
  warnings: string[];
  ports: number[];
  installPackages?: string[];
  appSpec?: AppSpec;
  service?: string;
  url?: string;
  domain?: string[];
}

export interface StepResult {
  title: string;
  ok: boolean;
  output?: string;
}

export interface CreatedSite {
  name: string;
  scope: string;
  path: string;
  enabled: boolean;
  domains: string[];
  listenPort: number;
  type: string;
  appPort?: number;
}

export interface WizardCreateResult {
  ok: boolean;
  site: CreatedSite;
  service?: { name: string; active: boolean; status: string };
  files: string[];
  steps: StepResult[];
  url: string;
}

export interface SiteSummary {
  name: string;
  scope: "sites-available" | "conf.d" | string;
  enabled: boolean;
  path: string;
  domains: string[];
  listens: string[];
  hasSsl: boolean;
  hasApp: boolean;
  appType?: string;
  updatedAt: number;
  status: "ok" | "error" | "disabled" | string;
  size?: number;
  summary?: string;
}

export interface SiteRef {
  name: string;
  scope: string;
}

export interface BatchItemResult {
  name: string;
  scope: string;
  action: string;
  ok: boolean;
  error?: string;
}

export interface BatchResult {
  ok: boolean;
  action: string;
  results: BatchItemResult[];
  reloaded: boolean;
}

export interface BackupSiteEntry {
  name: string;
  scope: string;
  enabled: boolean;
  path?: string;
  size?: number;
}

export interface BackupInfo {
  id: string;
  createdAt: string;
  note: string;
  sites: BackupSiteEntry[];
  sizeBytes: number;
}

export interface RestoreResult {
  ok: boolean;
  restored: string[];
  skipped: string[];
  reloaded: boolean;
  backupId: string;
}

export interface WizardApiError extends Error {
  status: number;
  details?: string;
  rolledBack?: boolean;
  log?: string;
  steps?: StepResult[];
  data?: Record<string, unknown>;
}

export async function wizApi<T>(path: string, init?: RequestInit): Promise<T> {
  const url = `/api/plugins/nginx-wizard/api${path}`;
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
    const e = new Error("网络请求失败，请检查控制台服务是否在线") as WizardApiError;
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
    const e = new Error(message) as WizardApiError;
    e.status = res.status;
    e.details = typeof obj.details === "string" ? obj.details : undefined;
    e.rolledBack = typeof obj.rolledBack === "boolean" ? obj.rolledBack : undefined;
    e.log = typeof obj.log === "string" ? obj.log : undefined;
    e.steps = Array.isArray(obj.steps) ? (obj.steps as StepResult[]) : undefined;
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

export function formatBytes(n?: number): string {
  if (!n || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export function splitDomains(raw: string): string[] {
  return raw
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}
