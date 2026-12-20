// @ts-check
/**
 * 审计事件文件存储（底层，无业务耦合）。
 *
 * - lib/audit.ts（Worker C 的审计模块）与 lib/server/auditBus.mjs（核心模块的事件总线）共用本模块读写 data/audit.json，
 *   保证无论哪个 Next.js 路由 bundle 或自定义服务器进程最先写入，事件都落在同一份文件与缓存中。
 * - 通过 globalThis 共享缓存，写操作原子落盘。
 */
import crypto from "node:crypto";
import { dataFile, readJsonFile, writeFileAtomic } from "./paths.mjs";

const GLOBAL_KEY = "__nebula_audit_store__";
const MAX_EVENTS = 2000;

/** 一致的审计类型集合（与 lib/audit-shared.ts 保持同步） */
export const AUDIT_TYPES = [
  "connect",
  "disconnect",
  "session",
  "test",
  "error",
  "command",
  "file-upload",
  "file-download",
  "file-delete",
  "file-rename",
  "mkdir",
  "install",
  "snippet",
  "host",
  "forward",
  "batch",
  "storage",
  "auth",
  "system",
];

function cache() {
  const g = /** @type {any} */ (globalThis);
  if (!g[GLOBAL_KEY]) g[GLOBAL_KEY] = { events: null };
  return g[GLOBAL_KEY];
}

function auditFile() {
  return dataFile("audit.json");
}

function clip(value, max) {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim();
  if (!s) return undefined;
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function sanitizeMeta(meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  try {
    const json = JSON.stringify(meta);
    if (json.length > 4000) return { summary: `${json.slice(0, 3900)}…` };
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

/** 读取全部审计事件（按时间倒序，最新在前） */
export function loadAuditEvents() {
  const c = cache();
  if (c.events) return c.events;
  const raw = readJsonFile(auditFile(), { events: [] });
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.events) ? raw.events : [];
  c.events = list.filter((e) => e && typeof e === "object" && typeof e.id === "string");
  return c.events;
}

export function persistAuditEvents(events) {
  const c = cache();
  c.events = events;
  try {
    writeFileAtomic(auditFile(), JSON.stringify({ version: 1, events }, null, 2));
  } catch (err) {
    console.warn("[audit] 写入审计日志失败：", err instanceof Error ? err.message : err);
  }
}

export function invalidateAuditCache() {
  cache().events = null;
}

/** 规范化并写入一条审计事件（同步）。永不抛错，返回写入的事件对象。 */
export function appendAuditEvent(event) {
  const src = event && typeof event === "object" ? event : {};
  const tsDate = src.ts !== undefined ? new Date(src.ts) : new Date();
  const ts = Number.isNaN(tsDate.getTime()) ? new Date().toISOString() : tsDate.toISOString();
  const type = String(src.type || "system").trim().toLowerCase().slice(0, 32) || "system";
  const hostId = clip(src.hostId, 80);
  const hostName = clip(src.hostName, 120);
  const meta = sanitizeMeta(src.meta);
  /** @type {Record<string, unknown>} */
  const entry = {
    id: `aud_${crypto.randomBytes(8).toString("hex")}`,
    ts,
    type,
    message: clip(src.message, 600) || "（无描述）",
  };
  if (hostId) entry.hostId = hostId;
  if (hostName) entry.hostName = hostName;
  if (meta) entry.meta = meta;
  try {
    const list = loadAuditEvents();
    list.unshift(/** @type {any} */ (entry));
    if (list.length > MAX_EVENTS) list.length = MAX_EVENTS;
    persistAuditEvents(list);
  } catch (err) {
    console.warn("[audit] 写入审计事件失败：", err instanceof Error ? err.message : err);
  }
  return entry;
}

/** 清空全部审计事件 */
export function clearAuditEvents() {
  persistAuditEvents([]);
}
