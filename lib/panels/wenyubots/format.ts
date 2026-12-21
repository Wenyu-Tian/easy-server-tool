/**
 * WENYU Bots 展示辅助（相对时间 / 状态文案），纯函数，无副作用。
 */

/** 尝试把 ISO/时间戳/Date 解析为毫秒；失败返回 null。 */
export function parseTimeMs(value?: string | number | Date | null): number | null {
  if (value === undefined || value === null || value === "") return null;
  const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 仿 Orca 风格的紧凑相对时间（02 §3.4）：
 * `<60s` → 现在；`<60m` → N分钟；`<24h` → N小时；`<30d` → N天；否则 MM-DD。
 */
export function formatOrcaTime(value: string | number | Date | null | undefined, now: number = Date.now()): string {
  const ms = parseTimeMs(value);
  if (ms === null) return "";
  const diff = Math.max(0, now - ms);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return "现在";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}分钟`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour}小时`;
  const day = Math.floor(hour / 24);
  if (day < 30) return `${day}天`;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 完整本地时间 `YYYY-MM-DD HH:mm:ss`（作为 title 提示）。解析失败返回空串。 */
export function formatFullTime(value?: string | number | Date | null): string {
  const ms = parseTimeMs(value);
  if (ms === null) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const STATUS_LABELS: Record<string, string> = {
  idle: "空闲",
  working: "工作中",
  needs_you: "需要你",
  error: "错误",
  paused: "已暂停",
};

/** Bot 状态中文文案 */
export function botStatusLabel(status: string | undefined | null): string {
  if (!status) return "空闲";
  return STATUS_LABELS[status] ?? status;
}

const ERROR_CODE_LABELS: Record<string, string> = {
  delete_failed: "删除失败",
  push_failed: "推送失败",
  merge_conflict: "合并冲突",
  verify_failed: "校验失败",
  auth_required: "需要授权",
  rate_limited: "请求限流",
};

/** 工作区错误码中文文案（未知码回退为原始码/通用文案） */
export function workspaceErrorLabel(code: string | undefined | null): string {
  if (!code) return "出错了";
  return ERROR_CODE_LABELS[code] ?? code;
}

/** 名称缩写：取前 2 个大写字符（用于项目缩写兜底） */
export function initials(name: string | undefined | null): string {
  const s = (name ?? "").trim();
  if (!s) return "??";
  // 中文名取前 2 字；英文按单词首字母或前 2 字符
  return s.slice(0, 2).toUpperCase();
}
