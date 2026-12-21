/** 计划任务面板：API 类型与公共工具 */

export type NotifyType = "info" | "success" | "error";

export interface CronManagerPanelProps {
  hosts?: import("@/lib/types").HostPublic[];
  hostId?: string;
  onNotify?: (msg: string, type?: NotifyType) => void;
}

export interface ScheduleInfo {
  cron?: string;
  onCalendar: string;
  normalized?: string;
  human?: string;
}

export interface LastRunInfo {
  ts: string;
  exitCode?: number;
  result?: string;
}

export interface TaskInfo {
  name: string;
  unit: string;
  displayName: string;
  description?: string;
  schedule: ScheduleInfo;
  command: string;
  user: string;
  enabled: boolean;
  activeState: string;
  status: "active" | "inactive" | "failed";
  nextRun?: string;
  lastRun?: LastRunInfo;
  serviceState?: string;
  timeoutSec?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface CronLine {
  schedule: string;
  user?: string;
  command: string;
  raw: string;
}

export interface CrontabEntry {
  user: string;
  lines: CronLine[];
}

export interface EtcCronDFile {
  file: string;
  lines: CronLine[];
}

export interface SystemCron {
  rootCrontab: string[];
  userCrontabs: CrontabEntry[];
  etcCronD: EtcCronDFile[];
}

export interface CronService {
  active: boolean;
  enabled: boolean;
  activeState?: string;
  enabledState?: string;
}

export interface TasksResponse {
  hostId: string;
  tasks: TaskInfo[];
  systemCron: SystemCron;
  cronService: CronService;
  systemdTimers: number;
}

export interface SystemCronResponse {
  crontabs: CrontabEntry[];
  etcCronD: EtcCronDFile[];
  errors?: string[];
}

export interface JournalRun {
  ts: string;
  result: string;
  exitCode?: number;
  message?: string;
}

export interface LogsResponse {
  hostId: string;
  name: string;
  lines: string[];
  runs: JournalRun[];
}

export interface RunNowResult {
  success: boolean;
  exitCode: number;
  result?: string;
  output: string;
  durationMs: number;
  ts: string;
}

export interface ActionResponse {
  ok: boolean;
  action: string;
  output?: string;
  activeState?: string;
  enabledState?: string;
  task?: TaskInfo;
}

export interface TaskSaveResponse {
  ok: boolean;
  task: TaskInfo;
  nextRun?: string;
}

/** 解析 API 错误对象（保留 details 等额外字段） */
export interface CronApiError extends Error {
  status: number;
  details?: string;
  data?: Record<string, unknown>;
}

export async function cronApi<T>(path: string, init?: RequestInit): Promise<T> {
  const url = `/api/plugins/cron-manager/api${path}`;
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
    const e = new Error("网络请求失败，请检查控制台服务是否在线") as CronApiError;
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
    const e = new Error(message) as CronApiError;
    e.status = res.status;
    e.details = typeof obj.details === "string" ? obj.details : undefined;
    e.data = obj;
    throw e;
  }
  return data as T;
}

export function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err || "未知错误");
}

export function relativeTime(iso: string | undefined, now: number = Date.now()): string {
  if (!iso) return "";
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "";
  const diff = t - now;
  const abs = Math.abs(diff);
  const suffix = diff >= 0 ? "后" : "前";
  if (abs < 10_000) return diff >= 0 ? "即将" : "刚刚";
  if (abs < 60_000) return `${Math.round(abs / 1000)} 秒${suffix}`;
  if (abs < 3_600_000) return `${Math.round(abs / 60_000)} 分钟${suffix}`;
  if (abs < 86_400_000) return `${Math.round(abs / 3_600_000)} 小时${suffix}`;
  return `${Math.round(abs / 86_400_000)} 天${suffix}`;
}

export function formatClock(iso: string | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
