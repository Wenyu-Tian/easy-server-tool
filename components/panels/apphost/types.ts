/** 应用管理面板（apps-manager）：API 类型与公共工具 */

import type { HostPublic } from "@/lib/types";

export type NotifyType = "info" | "success" | "error";

export interface AppManagerPanelProps {
  pluginId?: string;
  panelId?: string;
  hosts?: HostPublic[];
  hostId?: string;
  onNotify?: (msg: string, type?: NotifyType) => void;
  onOpenPluginPanel?: (pluginId: string, panelId?: string) => void;
}

export type AppRuntime = "node" | "java" | "go" | "python" | "php-fpm" | "custom";

export interface ToolInfo {
  installed: boolean;
  version?: string;
  path?: string;
}

export interface NodeRuntime extends ToolInfo {
  realPath?: string;
  binDir?: string;
}

export interface PHPRuntime extends ToolInfo {
  fpmInstalled: boolean;
  fpmPath?: string;
  fpmService?: string;
  fpmSock?: string;
  fpmState?: string;
}

export interface SystemdInfo {
  installed: boolean;
  version?: string;
  state?: string;
}

export interface Runtimes {
  hostId: string;
  sudo: "root" | "passwordless" | "none";
  systemd: SystemdInfo;
  node: NodeRuntime;
  npm: ToolInfo;
  pm2: ToolInfo;
  java: ToolInfo;
  go: ToolInfo;
  python3: ToolInfo;
  pip: ToolInfo;
  php: PHPRuntime;
  pathDirs?: string[];
  user?: string;
}

export interface PM2Info {
  name: string;
  status: string;
  pid?: number;
  memoryBytes?: number;
  cpuPercent?: number;
  restarts?: number;
  uptimeSeconds?: number;
}

export interface AppInfo {
  id: string;
  name: string;
  displayName: string;
  runtime: AppRuntime | string;
  cwd: string;
  startCommand: string;
  port?: number;
  env: Record<string, string>;
  user: string;
  status: "active" | "inactive" | "failed" | "activating" | "deactivating" | "reloading" | string;
  subState?: string;
  enabled: boolean;
  memoryBytes?: number;
  cpuPercent?: number;
  mainPID?: number;
  uptimeSeconds?: number;
  uptime?: string;
  restarts: number;
  exitStatus?: number;
  startedAt?: string;
  unitPath: string;
  unitName?: string;
  processManager?: "systemd" | "pm2" | string;
  pm2?: PM2Info;
  memoryLimitMb?: number;
  autoRestart: boolean;
  createdAt?: string;
  updatedAt?: string;
  lastAction?: string;
  lastActionAt?: string;
  managed?: boolean;
}

export interface AppsResponse {
  hostId: string;
  apps: AppInfo[];
}

export interface AppDetail extends AppInfo {
  unitContent: string;
  env: Record<string, string>;
  envFileContent: string;
  recentLogs: string[];
  diskUsage?: string;
  unitExists: boolean;
}

export interface AppLogsResponse {
  lines: string[];
  unit: string;
}

export interface PortInfo {
  addr: string;
  port: number;
  pid?: number;
  process?: string;
  unit?: string;
  app?: string;
  managed?: boolean;
}

export interface PortsResponse {
  hostId: string;
  ports: PortInfo[];
  checkedAt?: string;
}

export interface CreateAppResponse {
  ok: boolean;
  app: AppInfo;
  logs: string[];
}

export interface ActionResult {
  ok: boolean;
  app: AppInfo;
  output: string;
}

export interface UpdateAppResponse {
  ok: boolean;
  app: AppInfo;
  logs: string[];
  envBackup?: string;
  unitBackup?: string;
  rolledBack?: boolean;
}

export interface DeleteAppResponse {
  ok: boolean;
  deleted: string;
  filesDeleted: boolean;
  unitRemoved: boolean;
}

export interface EnvRow {
  key: string;
  value: string;
}

/** 解析 API 错误对象（保留 details / rolledBack / conflict 等额外字段） */
export interface AppApiError extends Error {
  status: number;
  details?: string;
  output?: string;
  rolledBack?: boolean;
  conflict?: boolean;
  data?: Record<string, unknown>;
}

export async function apphostApi<T>(path: string, init?: RequestInit): Promise<T> {
  const url = `/api/plugins/apps-manager/api${path}`;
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
    const e = new Error("网络请求失败，请检查控制台服务是否在线") as AppApiError;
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
    const e = new Error(message) as AppApiError;
    e.status = res.status;
    e.details = typeof obj.details === "string" ? obj.details : undefined;
    e.output = typeof obj.output === "string" ? obj.output : undefined;
    e.rolledBack = obj.rolledBack === true;
    e.conflict = obj.conflict === true;
    e.data = obj;
    throw e;
  }
  return data as T;
}

export function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message;
  return "发生未知错误";
}

/* ------------------------------ 展示常量与格式化 ------------------------------ */

export interface RuntimeMeta {
  key: AppRuntime;
  label: string;
  short: string;
  badgeClass: string;
  dotClass: string;
  gradient: string;
  placeholder: string;
  hint: string;
}

export const RUNTIME_META: Record<string, RuntimeMeta> = {
  node: {
    key: "node",
    label: "Node.js",
    short: "node",
    badgeClass: "border-emerald-400/30 bg-emerald-400/10 text-emerald-200",
    dotClass: "bg-emerald-400",
    gradient: "from-emerald-400/20 to-teal-400/10",
    placeholder: "node server.js",
    hint: "Node.js 服务，推荐 systemd 直接托管（可选 pm2）",
  },
  java: {
    key: "java",
    label: "Java",
    short: "java",
    badgeClass: "border-orange-400/30 bg-orange-400/10 text-orange-200",
    dotClass: "bg-orange-400",
    gradient: "from-orange-400/20 to-amber-400/10",
    placeholder: "java -jar app.jar",
    hint: "JAR 包服务，需主机已安装 JDK/JRE",
  },
  go: {
    key: "go",
    label: "Go",
    short: "go",
    badgeClass: "border-cyan-400/30 bg-cyan-400/10 text-cyan-200",
    dotClass: "bg-cyan-400",
    gradient: "from-cyan-400/20 to-sky-400/10",
    placeholder: "./app",
    hint: "编译后的 Go 二进制，直接执行二进制路径",
  },
  python: {
    key: "python",
    label: "Python",
    short: "python",
    badgeClass: "border-blue-400/30 bg-blue-400/10 text-blue-200",
    dotClass: "bg-blue-400",
    gradient: "from-blue-400/20 to-indigo-400/10",
    placeholder: "python3 app.py",
    hint: "Python3 应用（Flask / FastAPI / http.server 等）",
  },
  "php-fpm": {
    key: "php-fpm",
    label: "PHP-FPM",
    short: "php-fpm",
    badgeClass: "border-violet-400/30 bg-violet-400/10 text-violet-200",
    dotClass: "bg-violet-400",
    gradient: "from-violet-400/20 to-fuchsia-400/10",
    placeholder: "php-fpm -F",
    hint: "PHP-FPM 进程或自定义脚本，需主机已安装 php-fpm",
  },
  custom: {
    key: "custom",
    label: "自定义",
    short: "custom",
    badgeClass: "border-slate-400/30 bg-slate-400/10 text-slate-200",
    dotClass: "bg-slate-400",
    gradient: "from-slate-400/20 to-slate-500/10",
    placeholder: "./run.sh",
    hint: "任意可执行命令，由 systemd 托管",
  },
};

export function runtimeMeta(rt: string): RuntimeMeta {
  return RUNTIME_META[rt] || RUNTIME_META.custom;
}

export const DIALOG_RUNTIMES: AppRuntime[] = ["node", "java", "go", "python", "php-fpm", "custom"];

export function runtimeAvailable(rt: string, runtimes: Runtimes | null): boolean {
  if (!runtimes) return true;
  switch (rt) {
    case "node":
      return Boolean(runtimes.node?.installed);
    case "java":
      return Boolean(runtimes.java?.installed);
    case "go":
      return Boolean(runtimes.go?.installed);
    case "python":
      return Boolean(runtimes.python3?.installed);
    case "php-fpm":
      return Boolean(runtimes.php?.fpmInstalled);
    default:
      return true;
  }
}

export function shortVersionText(raw?: string): string {
  const t = (raw || "").trim().split("\n")[0] || "";
  if (!t) return "";
  const py = t.match(/Python\s+([\d.]+)/);
  if (py) return `Python ${py[1]}`;
  const go = t.match(/\b(go[\d.]+)/);
  if (go) return go[1];
  const java = t.match(/version\s+"?([^"\s]+)/);
  if (java) return java[1];
  const sd = t.match(/systemd\s+(\d+)/);
  if (sd) return `v${sd[1]}`;
  const php = t.match(/PHP\s+([\d.]+)/);
  if (php) return `PHP ${php[1]}`;
  return t.length > 20 ? `${t.slice(0, 20)}…` : t;
}

export function runtimeVersionText(rt: string, runtimes: Runtimes | null): string {
  if (!runtimes) return "";
  switch (rt) {
    case "node":
      return runtimes.node?.installed ? shortVersionText(runtimes.node.version) : "未安装";
    case "java":
      return runtimes.java?.installed ? shortVersionText(runtimes.java.version) : "未安装";
    case "go":
      return runtimes.go?.installed ? shortVersionText(runtimes.go.version) : "未安装";
    case "python":
      return runtimes.python3?.installed ? shortVersionText(runtimes.python3.version) : "未安装";
    case "php-fpm":
      return runtimes.php?.fpmInstalled ? (runtimes.php.version ? shortVersionText(runtimes.php.version) : runtimes.php.fpmService || "已安装") : "未安装";
    default:
      return "任意命令";
  }
}

export function formatBytes(n?: number): string {
  if (!n || n <= 0) return "-";
  if (n < 1024) return `${n} B`;
  const kb = n / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatUptime(sec?: number): string {
  if (!sec || sec <= 0) return "-";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (d > 0) return `${d}天 ${h}小时`;
  if (h > 0) return `${h}小时 ${m}分`;
  if (m > 0) return `${m}分 ${s}秒`;
  return `${s}秒`;
}

export function formatClock(d: Date | null): string {
  if (!d) return "尚未刷新";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatDateTime(ts?: string | null): string {
  if (!ts) return "-";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function isSafeDeleteDir(cwd?: string): boolean {
  if (!cwd || !cwd.startsWith("/opt/nebula-apps/")) return false;
  const rest = cwd.slice("/opt/nebula-apps/".length);
  if (!rest || rest.startsWith("/")) return false;
  if (cwd.split("/").some((s) => s === ".." || s === ".")) return false;
  return true;
}

export type StatusTone = "running" | "stopped" | "failed" | "starting" | "unknown";

export function statusTone(status: string): StatusTone {
  switch (status) {
    case "active":
      return "running";
    case "inactive":
      return "stopped";
    case "failed":
      return "failed";
    case "activating":
    case "reloading":
      return "starting";
    default:
      return "unknown";
  }
}

export const STATUS_LABEL: Record<string, string> = {
  active: "运行中",
  inactive: "已停止",
  failed: "失败",
  activating: "启动中",
  deactivating: "停止中",
  reloading: "重载中",
};
