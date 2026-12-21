/**
 * tmux 快捷操作：前端类型、API 封装、会话名/命令校验与固定命令模板。
 *
 * 安全约定：发送到终端的 tmux 命令只能由本文件的固定模板 + 校验后的会话名/命令拼接而成，
 * 所有插入 shell 的参数都经过 shellQuote（POSIX 单引号转义）。
 */

import { api } from "@/lib/api";

export interface TmuxSessionInfo {
  name: string;
  windows: number;
  attached: number;
  created: number;
  activity: number;
}

export interface TmuxStatus {
  hostId: string;
  installed: boolean;
  version?: string;
  sessions: TmuxSessionInfo[];
}

export interface TmuxCreateResult {
  ok: boolean;
  name: string;
  sessions?: TmuxSessionInfo[];
}

export interface TmuxKillResult {
  ok: boolean;
  name: string;
}

export const TMUX_NAME_MAX_LEN = 32;
export const TMUX_COMMAND_MAX_LEN = 512;
export const TMUX_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

/** 会话名白名单校验（与后端 ValidTmuxSessionName 保持一致） */
export function isValidTmuxSessionName(name: string): boolean {
  return TMUX_NAME_RE.test(name);
}

/** 校验可选初始命令：禁止控制字符、限制长度；返回中文错误或 null */
export function validateTmuxCommand(command: string): string | null {
  const cmd = command.trim();
  if (!cmd) return null;
  if (cmd.length > TMUX_COMMAND_MAX_LEN) return `初始命令过长（最多 ${TMUX_COMMAND_MAX_LEN} 个字符）`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(cmd)) return "初始命令不能包含换行或控制字符";
  return null;
}

/** POSIX 单引号转义（与后端 installer.Quote 一致） */
export function shellQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function safeTmuxName(name: string): string {
  if (!isValidTmuxSessionName(name)) {
    throw new Error("会话名称无效：仅允许字母、数字、下划线和连字符，长度 1–32");
  }
  return name;
}

/** 固定 tmux 命令模板（仅来自白名单会话名 + 单引号转义） */
export const TMUX_COMMANDS = {
  /** 附加到已有会话 */
  attach: (name: string) => `tmux attach -t ${shellQuote(safeTmuxName(name))}`,
  /** 新建会话并立即附加（已存在则直接附加） */
  newSessionAttach: (name: string, command?: string) => {
    let cmd = `tmux new-session -A -s ${shellQuote(safeTmuxName(name))}`;
    const c = command?.trim();
    if (c) cmd += ` ${shellQuote(c)}`;
    return cmd;
  },
  /** 新建会话（不附加） */
  newSession: (name: string) => `tmux new-session -s ${shellQuote(safeTmuxName(name))}`,
  /** 后台新建 detached 会话（terminal fallback 时使用） */
  newSessionDetached: (name: string, command?: string) => {
    let cmd = `tmux new-session -d -s ${shellQuote(safeTmuxName(name))}`;
    const c = command?.trim();
    if (c) cmd += ` ${shellQuote(c)}`;
    return cmd;
  },
  splitH: "tmux split-window -h",
  splitV: "tmux split-window -v",
  newWindow: "tmux new-window",
  newWindowFor: (name: string) => `tmux new-window -t ${shellQuote(safeTmuxName(name))}`,
  nextWindow: "tmux next-window",
  previousWindow: "tmux previous-window",
  listSessions: "tmux list-sessions",
  listWindows: "tmux list-windows",
  detach: "tmux detach-client",
  renameWindow: "tmux rename-window",
  renameWindowTo: (newName: string) => `tmux rename-window ${shellQuote(newName)}`,
  renameSession: (oldName: string, newName: string) =>
    `tmux rename-session -t ${shellQuote(safeTmuxName(oldName))} ${shellQuote(safeTmuxName(newName))}`,
  selectWindow: (index: number) => `tmux select-window -t ${shellQuote(String(Math.max(0, Math.floor(index))))}`,
  killSession: (name: string) => `tmux kill-session -t ${shellQuote(safeTmuxName(name))}`,
} as const;

export function sessionStatusLabel(session: Pick<TmuxSessionInfo, "attached">): string {
  return session.attached > 0 ? "已连接" : "已分离";
}

/* ---------------- API 封装 ---------------- */

export async function fetchTmuxStatus(hostId: string, opts?: { refresh?: boolean; signal?: AbortSignal }): Promise<TmuxStatus> {
  const params = new URLSearchParams({ hostId });
  if (opts?.refresh) params.set("refresh", "1");
  const res = await api<TmuxStatus>(`/api/tmux/session?${params.toString()}`, {
    method: "GET",
    cache: "no-store",
    signal: opts?.signal,
  });
  return {
    hostId: res?.hostId || hostId,
    installed: Boolean(res?.installed),
    version: res?.version || undefined,
    sessions: Array.isArray(res?.sessions) ? res.sessions : [],
  };
}

export async function createTmuxSession(
  hostId: string,
  input: { name: string; command?: string },
): Promise<TmuxCreateResult> {
  const name = input.name.trim();
  if (!isValidTmuxSessionName(name)) {
    throw new Error("会话名称无效：仅允许字母、数字、下划线和连字符，长度 1–32");
  }
  const command = input.command?.trim() || "";
  const cmdErr = validateTmuxCommand(command);
  if (cmdErr) throw new Error(cmdErr);
  return api<TmuxCreateResult>("/api/tmux/sessions", {
    method: "POST",
    body: JSON.stringify({ hostId, name, command: command || undefined }),
  });
}

export async function killTmuxSession(hostId: string, name: string): Promise<TmuxKillResult> {
  const clean = name.trim();
  if (!isValidTmuxSessionName(clean)) {
    throw new Error("会话名称无效：仅允许字母、数字、下划线和连字符，长度 1–32");
  }
  invalidateTmuxStatus(hostId);
  return api<TmuxKillResult>("/api/tmux/kill", {
    method: "POST",
    body: JSON.stringify({ hostId, name: clean }),
  });
}

/* ---------------- 页面会话内缓存（工具栏高亮 / 菜单即时回显） ---------------- */

interface CacheEntry {
  at: number;
  status: TmuxStatus;
}

const statusCache = new Map<string, CacheEntry>();
const listeners = new Set<() => void>();
const SNAPSHOT_TTL_MS = 15_000;

function notify() {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
}

export function getCachedTmuxStatus(hostId: string): TmuxStatus | null {
  const entry = statusCache.get(hostId);
  if (!entry) return null;
  if (Date.now() - entry.at > SNAPSHOT_TTL_MS) return null;
  return entry.status;
}

/** 任意缓存的 tmux 状态（忽略 TTL，用于菜单打开瞬间立即显示） */
export function peekCachedTmuxStatus(hostId: string): TmuxStatus | null {
  return statusCache.get(hostId)?.status ?? null;
}

export function setCachedTmuxStatus(hostId: string, status: TmuxStatus): void {
  statusCache.set(hostId, { at: Date.now(), status });
  notify();
}

export function invalidateTmuxStatus(hostId: string): void {
  if (statusCache.delete(hostId)) notify();
}

export function subscribeTmuxStatus(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
