/**
 * 会话审计 / 操作日志（服务端存储 + 类型定义）
 *
 * 其他模块（终端、SFTP、软件中心）可以直接：
 *   import { auditLog } from "@/lib/audit";
 *   await auditLog({ type: "connect", message: "已连接主机 ...", hostId, hostName });
 *
 * 存储位置：data/audit.json（只保留最近 MAX_EVENTS 条）。auditLog 永不抛错。
 */
import crypto from "node:crypto";
import { dataFile, readJsonFile, writeFileAtomic } from "./server/paths.mjs";
import { bindAuditSink } from "./server/auditBus.mjs";

import {
  AUDIT_TYPES,
  AUDIT_TYPE_LABELS,
  AUDIT_TYPE_STYLES,
  auditTypeLabel,
  auditTypeStyle,
  type AuditEvent,
  type AuditEventInput,
  type AuditQuery,
  type AuditQueryResult,
  type AuditType,
  type AuditTypeInput,
} from "./audit-shared";

export {
  AUDIT_TYPES,
  AUDIT_TYPE_LABELS,
  AUDIT_TYPE_STYLES,
  auditTypeLabel,
  auditTypeStyle,
};
export type { AuditEvent, AuditEventInput, AuditQuery, AuditQueryResult, AuditType, AuditTypeInput };

const MAX_EVENTS = 2000;
const GLOBAL_KEY = "__nebula_audit_store__";

interface AuditCache {
  events: AuditEvent[] | null;
}

function cache(): AuditCache {
  const g = globalThis as unknown as Record<string, AuditCache | undefined>;
  if (!g[GLOBAL_KEY]) g[GLOBAL_KEY] = { events: null };
  return g[GLOBAL_KEY] as AuditCache;
}

function auditFile(): string {
  return dataFile("audit.json");
}

function load(): AuditEvent[] {
  const c = cache();
  if (c.events) return c.events;
  const raw = readJsonFile<{ events?: unknown } | unknown[]>(auditFile(), { events: [] });
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.events) ? raw.events : [];
  c.events = (list as AuditEvent[]).filter((e) => e && typeof e === "object" && typeof e.id === "string");
  return c.events;
}

function persist(events: AuditEvent[]) {
  const c = cache();
  c.events = events;
  try {
    writeFileAtomic(auditFile(), JSON.stringify({ version: 1, events }, null, 2));
  } catch (err) {
    console.warn("[audit] 写入审计日志失败：", err instanceof Error ? err.message : err);
  }
}

function normalizeType(type: unknown): AuditTypeInput {
  const value = String(type || "").trim().toLowerCase();
  if (!value) return "session";
  return value.slice(0, 32);
}

/** 外部进入的字符串做长度限制，避免审计文件被超长内容撑爆 */
function clip(value: unknown, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim();
  if (!s) return undefined;
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function sanitizeMeta(meta: unknown): Record<string, unknown> | undefined {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  try {
    const json = JSON.stringify(meta);
    if (json.length > 4000) return { summary: `${json.slice(0, 3900)}…` };
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * 写入一条审计事件。永不抛错；返回写入后的事件对象（写入失败时仍返回对象但不落盘）。
 */
export async function auditLog(event: AuditEventInput): Promise<AuditEvent> {
  const tsDate = event?.ts !== undefined ? new Date(event.ts) : new Date();
  const ts = Number.isNaN(tsDate.getTime()) ? new Date().toISOString() : tsDate.toISOString();
  const entry: AuditEvent = {
    id: `aud_${crypto.randomBytes(8).toString("hex")}`,
    ts,
    type: normalizeType(event?.type),
    message: clip(event?.message, 600) || "（无描述）",
    ...(clip(event?.hostId, 80) ? { hostId: clip(event?.hostId, 80) } : {}),
    ...(clip(event?.hostName, 120) ? { hostName: clip(event?.hostName, 120) } : {}),
    ...(sanitizeMeta(event?.meta) ? { meta: sanitizeMeta(event?.meta) } : {}),
  };
  try {
    const list = load();
    list.unshift(entry);
    if (list.length > MAX_EVENTS) list.length = MAX_EVENTS;
    persist(list);
  } catch (err) {
    console.warn("[audit] auditLog 失败：", err instanceof Error ? err.message : err);
  }
  return entry;
}

/** 查询审计事件（按时间倒序），支持主机 / 类型 / 关键字筛选与分页 */
export function listAudit(query: AuditQuery = {}): AuditQueryResult {
  const limit = Math.max(1, Math.min(Number(query.limit) || 50, 200));
  const offset = Math.max(0, Number(query.offset) || 0);
  const hostId = query.hostId && query.hostId !== "all" ? String(query.hostId) : "";
  const typeRaw = query.type && query.type !== "all" ? String(query.type) : "";
  const types = typeRaw ? typeRaw.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean) : [];
  const q = query.q ? String(query.q).trim().toLowerCase() : "";

  let events = load();
  if (!Array.isArray(events)) events = [];
  if (hostId) events = events.filter((e) => e.hostId === hostId);
  if (types.length) events = events.filter((e) => types.includes(String(e.type).toLowerCase()));
  if (q) {
    events = events.filter((e) => {
      if (e.message && e.message.toLowerCase().includes(q)) return true;
      if (e.hostName && e.hostName.toLowerCase().includes(q)) return true;
      if (e.type && String(e.type).toLowerCase().includes(q)) return true;
      if (e.meta) {
        try {
          if (JSON.stringify(e.meta).toLowerCase().includes(q)) return true;
        } catch {
          /* ignore */
        }
      }
      return false;
    });
  }
  const total = events.length;
  const page = events.slice(offset, offset + limit);
  return { events: page, total, limit, offset, hasMore: offset + page.length < total };
}

/** 清空审计事件；可传入 hostId 只清空某台主机 */
export function clearAudit(hostId?: string): number {
  const list = load();
  let removed = 0;
  if (hostId) {
    const next = list.filter((e) => e.hostId !== hostId);
    removed = list.length - next.length;
    persist(next);
  } else {
    removed = list.length;
    persist([]);
  }
  return removed;
}

/** 统计各类型事件数量（用于筛选栏徽标） */
export function auditTypeCounts(hostId?: string): Record<string, number> {
  const list = load();
  const counts: Record<string, number> = {};
  for (const e of list) {
    if (hostId && e.hostId !== hostId) continue;
    const key = String(e.type);
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

/** 最近 N 条事件（仪表盘使用） */
export function recentAudit(limit = 6): AuditEvent[] {
  return load().slice(0, Math.max(0, Math.min(limit, 50)));
}

/* 绑定审计总线：终端网关 / 主机测试等模块通过 auditBus.emitAudit 上报的事件会自动写入审计日志 */
try {
  bindAuditSink((ev) => auditLog(ev as AuditEventInput));
} catch (err) {
  console.warn("[audit] 绑定 auditBus 失败：", err instanceof Error ? err.message : err);
}
