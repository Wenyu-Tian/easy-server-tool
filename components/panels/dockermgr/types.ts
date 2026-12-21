/** Docker 管理面板：API 类型与公共工具 */

export type NotifyType = "info" | "success" | "error";

export interface DockerManagerPanelProps {
  hosts?: import("@/lib/types").HostPublic[];
  hostId?: string;
  onNotify?: (msg: string, type?: NotifyType) => void;
  onOpenPluginPanel?: (pluginId: string, panelId?: string) => void;
}

export interface ContainerCounts {
  total: number;
  running: number;
  paused: number;
  stopped: number;
  exited: number;
  created?: number;
  dead?: number;
  restarting?: number;
}

export interface DockerInfoSummary {
  serverVersion?: string;
  apiVersion?: string;
  operatingSystem?: string;
  architecture?: string;
  cpus?: number;
  memoryTotal?: number;
  driver?: string;
  storageDriver?: string;
  dataRoot?: string;
  loggingDriver?: string;
  kernelVersion?: string;
  rootless?: boolean;
}

export interface DockerStatus {
  hostId?: string;
  installed: boolean;
  running: boolean;
  version?: string;
  apiVersion?: string;
  rootless?: boolean;
  containers: ContainerCounts;
  images: number;
  volumes: number;
  networks: number;
  info?: DockerInfoSummary;
  error?: string;
}

export interface PortInfo {
  hostIp: string;
  hostPort: string;
  containerPort: string;
  protocol: string;
}

export interface NetworkAttachment {
  name: string;
  ip: string;
  gateway?: string;
  networkId?: string;
}

export interface MountInfo {
  type: string;
  source: string;
  destination: string;
  rw: boolean;
  name?: string;
}

export interface ContainerInfo {
  id: string;
  shortId: string;
  name: string;
  image: string;
  imageId?: string;
  command: string;
  createdAt: string;
  state: "running" | "exited" | "paused" | "restarting" | "dead" | "created" | string;
  statusText: string;
  ports: PortInfo[];
  networks: NetworkAttachment[];
  labels: Record<string, string>;
  restartPolicy: string;
  mounts: MountInfo[];
  exitCode?: number;
  error?: string;
  pid?: number;
  cpuPercent?: number;
  memoryUsage?: number;
  memoryLimit?: number;
  memoryPercent?: number;
  netRx?: number;
  netTx?: number;
  blockRead?: number;
  blockWrite?: number;
  pids?: number;
}

export interface ContainerStats {
  id: string;
  name: string;
  cpuPercent: number;
  memoryUsage: number;
  memoryLimit: number;
  memoryPercent: number;
  netRx: number;
  netTx: number;
  blockRead: number;
  blockWrite: number;
  pids: number;
  cpuPercentRaw?: string;
  memUsageRaw?: string;
  netIoRaw?: string;
  blockIoRaw?: string;
}

export interface ImageInfo {
  id: string;
  shortId: string;
  repoTags: string[];
  repoDigests: string[];
  size: number;
  sizeHuman: string;
  createdAt: string;
  containersUsing: number;
}

export interface NetworkInfo {
  id: string;
  shortId: string;
  name: string;
  driver: string;
  scope: string;
  containers: number;
  containerNames?: string[];
  subnet?: string;
  gateway?: string;
  builtin: boolean;
  createdAt?: string;
}

export interface VolumeInfo {
  name: string;
  driver: string;
  mountpoint: string;
  createdAt?: string;
  scope?: string;
  labels?: Record<string, string>;
  containersUsing: number;
}

export interface ContainerDetailResponse {
  container: ContainerInfo;
  inspect: Record<string, unknown>;
  logs?: { id: string; lines: string[]; truncated?: boolean };
}

export interface ContainerLogsResponse {
  id: string;
  lines: string[];
  truncated?: boolean;
  linesRequested?: number;
  timestamps?: boolean;
}

export interface DockerApiError extends Error {
  status: number;
  details?: string;
  output?: string;
  data?: Record<string, unknown>;
}

export async function dockerApi<T>(path: string, init?: RequestInit): Promise<T> {
  const url = `/api/plugins/docker-manager/api${path}`;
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
    const e = new Error("网络请求失败，请检查控制台服务是否在线") as DockerApiError;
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
    const e = new Error(message) as DockerApiError;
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

export function errDetails(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as { details?: unknown; output?: unknown };
    if (typeof e.details === "string" && e.details) return e.details;
    if (typeof e.output === "string" && e.output) return e.output;
  }
  return "";
}

export function formatTime(ts?: string | number | Date | null): string {
  if (!ts) return "-";
  const d = typeof ts === "number" ? new Date(ts < 1e12 ? ts * 1000 : ts) : new Date(ts);
  if (Number.isNaN(d.getTime())) return "-";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatRelative(ts?: string | number | Date | null): string {
  if (!ts) return "-";
  const d = typeof ts === "number" ? new Date(ts < 1e12 ? ts * 1000 : ts) : new Date(ts);
  if (Number.isNaN(d.getTime())) return "-";
  const diff = Date.now() - d.getTime();
  if (diff < 0) return formatTime(d);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return "刚刚";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const days = Math.floor(hr / 24);
  if (days < 30) return `${days} 天前`;
  return formatTime(d);
}

export function formatClock(d: Date | null): string {
  if (!d) return "尚未刷新";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatBytes(n?: number | null): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return "-";
  const v = Math.max(0, n);
  if (v < 1024) return `${v} B`;
  const units = ["KiB", "MiB", "GiB", "TiB", "PiB"];
  let x = v;
  let i = -1;
  do {
    x /= 1024;
    i++;
  } while (x >= 1024 && i < units.length - 1);
  return `${x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2)} ${units[i]}`;
}

export function formatPercent(n?: number | null): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return "-";
  return `${n.toFixed(n >= 10 ? 1 : 2)}%`;
}

export function stateLabel(state: string): string {
  switch (state) {
    case "running":
      return "运行中";
    case "exited":
      return "已停止";
    case "paused":
      return "已暂停";
    case "restarting":
      return "重启中";
    case "dead":
      return "异常";
    case "created":
      return "已创建";
    case "removing":
      return "删除中";
    default:
      return state || "未知";
  }
}

export function stateTone(state: string): "success" | "secondary" | "warning" | "destructive" | "info" {
  switch (state) {
    case "running":
      return "success";
    case "paused":
      return "warning";
    case "restarting":
    case "created":
      return "info";
    case "dead":
      return "destructive";
    default:
      return "secondary";
  }
}

/** Build a stable DOM-safe id from a container/image/resource name. */
export function domSafe(s: string): string {
  return String(s || "")
    .replace(/^\/+/, "")
    .replace(/[^A-Za-z0-9_.-]/g, "_");
}

/** Build a stable key for image cards: prefer the shortest repo tag without a registry prefix. */
export function imageKey(img: ImageInfo): string {
  const tags = img.repoTags || [];
  if (tags.length === 0) return domSafe(img.shortId);
  const simple = tags.filter((t) => !t.includes("/")).sort((a, b) => a.length - b.length);
  return domSafe(simple[0] || tags[0]);
}
