// @ts-check
/**
 * 审计事件总线（解耦层）。
 *
 * 终端网关 / 主机 API 等核心模块调用 emitAudit(event) 上报事件，
 * 而审计事件的持久化与查询由 lib/audit.ts（auditLog）负责。
 *
 * lib/audit.ts 加载时调用一次 bindAuditSink(auditLog) 即可：
 *   - 已绑定：直接转发给 auditLog（同步或异步均可，抛错会被吞掉）
 *   - 未绑定：事件暂存在内存与 data/pending-audit.json 中，绑定后自动回放
 *
 * event 形状：{ type: string, message: string, hostId?: string, hostName?: string, meta?: Record<string, unknown>, ts?: string }
 */
import fs from "node:fs";
import { dataFile, writeFileAtomic, readJsonFile } from "./paths.mjs";

const KEY = "__nebula_audit_bus__";
const MAX_PENDING = 1000;

function state() {
  const g = /** @type {any} */ (globalThis);
  if (!g[KEY]) {
    let pending = [];
    try {
      const raw = readJsonFile(dataFile("pending-audit.json"), []);
      if (Array.isArray(raw)) pending = raw;
    } catch {
      pending = [];
    }
    g[KEY] = { sink: null, pending };
  }
  return g[KEY];
}

function persistPending() {
  const s = state();
  try {
    if (s.pending.length === 0) {
      const file = dataFile("pending-audit.json");
      if (fs.existsSync(file)) fs.rmSync(file, { force: true });
    } else {
      writeFileAtomic(dataFile("pending-audit.json"), JSON.stringify(s.pending));
    }
  } catch {
    /* ignore */
  }
}

/** 绑定持久化接收器（通常是 lib/audit.ts 的 auditLog） */
export function bindAuditSink(sink) {
  const s = state();
  s.sink = typeof sink === "function" ? sink : null;
  flushPendingAudit();
}

export function isAuditSinkBound() {
  return typeof state().sink === "function";
}

/** 回放暂存事件 */
export function flushPendingAudit() {
  const s = state();
  if (typeof s.sink !== "function" || s.pending.length === 0) return 0;
  const items = s.pending.splice(0, s.pending.length);
  let ok = 0;
  for (const ev of items) {
    try {
      const r = s.sink(ev);
      if (r && typeof r.catch === "function") r.catch(() => {});
      ok++;
    } catch {
      s.pending.push(ev);
    }
  }
  persistPending();
  return ok;
}

/** 上报一条审计事件（永不抛错） */
export function emitAudit(event) {
  if (!event || typeof event !== "object") return;
  const ev = { ts: new Date().toISOString(), ...event };
  const s = state();
  if (typeof s.sink === "function") {
    try {
      const r = s.sink(ev);
      if (r && typeof r.catch === "function") r.catch(() => {});
      return;
    } catch {
      /* fallthrough to queue */
    }
  }
  s.pending.push(ev);
  if (s.pending.length > MAX_PENDING) s.pending.splice(0, s.pending.length - MAX_PENDING);
  persistPending();
}
