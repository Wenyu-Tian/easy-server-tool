// @ts-check
/**
 * 审计事件总线（解耦层）。
 *
 * 终端网关 / 主机 API 等核心模块调用 emitAudit(event) 上报事件。
 * 事件直接写入共享的审计存储（lib/server/auditStore.mjs → data/audit.json），
 * 与 lib/audit.ts（审计面板 / 仪表盘的读取与查询模块）读取同一份文件与缓存；
 * 因此即使审计面板模块从未被加载，连接/断开/测试/安装等事件也不会丢失。
 *
 * event 形状：{ type: string, message: string, hostId?: string, hostName?: string, meta?: Record<string, unknown>, ts?: string }
 */
import { appendAuditEvent, invalidateAuditCache } from "./auditStore.mjs";

/** 兼容旧接口：若调用方提供了额外的持久化接收器，则在写入共享存储后转发一份（可选） */
const KEY = "__nebula_audit_sink__";

export function bindAuditSink(sink) {
  const g = /** @type {any} */ (globalThis);
  g[KEY] = typeof sink === "function" ? sink : null;
}

export function isAuditSinkBound() {
  const g = /** @type {any} */ (globalThis);
  return typeof g[KEY] === "function";
}

/** 兼容旧接口：事件已实时写入共享存储，无暂存队列 */
export function flushPendingAudit() {
  return 0;
}

/** 上报一条审计事件（永不抛错） */
export function emitAudit(event) {
  try {
    const entry = appendAuditEvent(event);
    const g = /** @type {any} */ (globalThis);
    if (typeof g[KEY] === "function" && g[KEY] !== appendAuditEvent) {
      try {
        const r = g[KEY](event);
        if (r && typeof r.catch === "function") r.catch(() => {});
      } catch {
        /* 转发失败不影响已写入的事件 */
      }
    }
    return entry;
  } catch {
    return null;
  }
}

export { invalidateAuditCache };
