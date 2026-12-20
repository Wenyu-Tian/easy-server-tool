/**
 * 会话审计 / 操作日志（服务端存储 + 类型定义）
 *
 * 其他模块（终端、SFTP、软件中心）可以直接：
 *   import { auditLog } from "@/lib/audit";
 *   await auditLog({ type: "connect", message: "已连接主机 ...", hostId, hostName });
 *
 * 存储位置：data/audit.json（只保留最近 MAX_EVENTS 条）。auditLog 永不抛错。
 */
import {
  AUDIT_TYPES as SHARED_AUDIT_TYPES,
  loadAuditEvents,
  persistAuditEvents,
  appendAuditEvent,
  clearAuditEvents,
} from "./server/auditStore.mjs";

import {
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
  AUDIT_TYPE_LABELS,
  AUDIT_TYPE_STYLES,
  auditTypeLabel,
  auditTypeStyle,
};
export type { AuditEvent, AuditEventInput, AuditQuery, AuditQueryResult, AuditType, AuditTypeInput };
export const AUDIT_TYPES = SHARED_AUDIT_TYPES;

const g0 = globalThis as unknown as { __nebula_audit_store__?: { events: AuditEvent[] | null } };
function load(): AuditEvent[] {
  if (!g0.__nebula_audit_store__) g0.__nebula_audit_store__ = { events: null };
  return loadAuditEvents() as unknown as AuditEvent[];
}

/**
 * 写入一条审计事件。永不抛错；返回写入后的事件对象（写入失败时仍返回对象但不落盘）。
 * 与 lib/server/auditBus.mjs（终端网关 / 主机测试等）共享同一份存储与缓存。
 */
export async function auditLog(event: AuditEventInput): Promise<AuditEvent> {
  const entry = appendAuditEvent((event || {}) as unknown as Record<string, unknown>) as unknown as AuditEvent;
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
    persistAuditEvents(next as unknown as Array<Record<string, unknown>>);
  } else {
    removed = list.length;
    clearAuditEvents();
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

/* 说明：终端网关 / 主机测试等模块通过 auditBus.emitAudit 上报的事件直接写入共享的 data/audit.json（lib/server/auditStore.mjs），本模块的读取函数与其共享同一份缓存，无需额外绑定。 */

