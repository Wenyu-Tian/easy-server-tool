// @ts-nocheck
/**
 * 端口转发规则持久化（data/forwards.json）。
 *
 * 规则不保存任何密钥，只记录 hostId / hostName 引用；运行时通过 lib/server/ssh.mjs 的
 * getHostConnectionConfig(hostId) 获取解密后的凭据。
 *
 * 使用 globalThis.__nebula_forwards_rules__ 单例缓存，保证 Next.js 不同 route bundle 与
 * 其他模块共享同一份内存与磁盘状态。
 */
import crypto from "node:crypto";
import { dataFile, readJsonFile, writeFileAtomic } from "../server/paths.mjs";
import { getHostPublic } from "../server/store.mjs";

const GLOBAL_KEY = "__nebula_forwards_rules__";

export const FORWARD_TYPES = /** @type {const} */ (["local", "remote", "dynamic"]);

/**
 * @typedef {"local" | "remote" | "dynamic"} ForwardType
 * @typedef {{
 *   id: string;
 *   name: string;
 *   type: ForwardType;
 *   hostId: string;
 *   hostName: string;
 *   listenHost: string;
 *   listenPort: number;
 *   targetHost?: string;
 *   targetPort?: number;
 *   autoStart: boolean;
 *   enabled: boolean;
 *   notes?: string;
 *   createdAt: string;
 *   updatedAt: string;
 * }} ForwardRule
 */

function cache() {
  const g = /** @type {any} */ (globalThis);
  if (!g[GLOBAL_KEY]) g[GLOBAL_KEY] = { rules: null };
  return g[GLOBAL_KEY];
}

function rulesFile() {
  return dataFile("forwards.json");
}

function nowIso() {
  return new Date().toISOString();
}

function newId() {
  return `fwd_${crypto.randomBytes(8).toString("hex")}`;
}

function loadRules() {
  const c = cache();
  if (c.rules) return c.rules;
  const raw = readJsonFile(rulesFile(), { rules: [] });
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.rules) ? raw.rules : [];
  c.rules = list.filter((r) => r && typeof r === "object" && typeof r.id === "string");
  return c.rules;
}

function persistRules() {
  const c = cache();
  writeFileAtomic(rulesFile(), JSON.stringify({ version: 1, rules: c.rules || [] }, null, 2));
}

/** 使内存缓存失效（外部修改文件后调用） */
export function invalidateForwardRulesCache() {
  cache().rules = null;
}

/** 列表（按创建时间倒序：新的在前） */
export function listForwardRules() {
  const list = loadRules();
  return [...list].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** @returns {ForwardRule | null} */
export function getForwardRule(id) {
  if (!id) return null;
  const found = loadRules().find((r) => r.id === id);
  return found ? { ...found } : null;
}

function str(v) {
  return typeof v === "string" ? v.trim() : v === undefined || v === null ? "" : String(v).trim();
}

function parsePort(v) {
  if (v === undefined || v === null || v === "") return NaN;
  const n = Number(v);
  return Number.isInteger(n) ? n : NaN;
}

/** 监听地址基础校验：允许 IPv4 / IPv6 / localhost / 域名 */
function isValidListenHost(host) {
  if (!host) return false;
  if (/\s/.test(host)) return false;
  if (host.length > 255) return false;
  return /^[0-9a-zA-Z.\-:\[\]_]+$/.test(host);
}

function isValidTargetHost(host) {
  if (!host) return false;
  if (/\s/.test(host)) return false;
  return host.length <= 255;
}

/**
 * 校验并规范化规则输入。
 * @param {any} input
 * @param {{ partial?: boolean, existing?: ForwardRule | null }} [opts]
 * @returns {{ rule?: Omit<ForwardRule, "id" | "createdAt" | "updatedAt">, error?: string }}
 */
export function validateForwardInput(input, opts = {}) {
  const { partial = false, existing = null } = opts;
  const src = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const has = (k) => Object.prototype.hasOwnProperty.call(src, k);

  const pick = (key, fallback) => {
    if (partial && !has(key) && existing) return existing[key];
    if (!has(key) && existing) return existing[key];
    return src[key] !== undefined ? src[key] : fallback;
  };

  const name = str(pick("name", ""));
  if (!name) return { error: "规则名称不能为空" };
  if (name.length > 60) return { error: "规则名称不能超过 60 个字符" };

  const typeRaw = str(pick("type", ""));
  if (!FORWARD_TYPES.includes(/** @type {any} */ (typeRaw))) {
    return { error: "转发类型必须是 local（本地）、remote（远程）或 dynamic（动态 SOCKS5）" };
  }
  const type = /** @type {ForwardType} */ (typeRaw);

  const hostId = str(pick("hostId", ""));
  if (!hostId) return { error: "请选择 SSH 主机" };
  const host = getHostPublic(hostId);
  if (!host) return { error: "所选 SSH 主机不存在，请重新选择" };
  const hostName = str(pick("hostName", "")) || host.name;

  let listenHost = str(pick("listenHost", ""));
  if (!listenHost) listenHost = "127.0.0.1";
  if (!isValidListenHost(listenHost)) return { error: "监听地址无效（需为 IP 或主机名，不能包含空格或特殊字符）" };

  const listenPort = parsePort(pick("listenPort", undefined));
  if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
    return { error: "监听端口必须是 1-65535 之间的整数" };
  }

  let targetHost = "";
  let targetPort = NaN;
  if (type === "local" || type === "remote") {
    targetHost = str(pick("targetHost", "")) || "127.0.0.1";
    if (!isValidTargetHost(targetHost)) return { error: "目标地址无效（不能包含空格）" };
    targetPort = parsePort(pick("targetPort", undefined));
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      return { error: "目标端口必须是 1-65535 之间的整数" };
    }
  } else {
    // dynamic（SOCKS5）无固定目标
    targetHost = "";
    targetPort = NaN;
  }

  const autoStart = has("autoStart") ? Boolean(src.autoStart) : existing ? Boolean(existing.autoStart) : false;
  const enabled = has("enabled") ? Boolean(src.enabled) : existing ? Boolean(existing.enabled) : true;
  const notes = str(pick("notes", "")).slice(0, 300);

  /** @type {Omit<ForwardRule, "id" | "createdAt" | "updatedAt">} */
  const rule = {
    name,
    type,
    hostId,
    hostName,
    listenHost,
    listenPort,
    autoStart,
    enabled,
    ...(type === "dynamic" ? {} : { targetHost, targetPort }),
    ...(notes ? { notes } : {}),
  };
  return { rule };
}

/** 创建规则 */
export function createForwardRule(input) {
  const v = validateForwardInput(input);
  if (v.error || !v.rule) return { error: v.error || "规则校验失败" };
  const ts = nowIso();
  /** @type {ForwardRule} */
  const record = { id: newId(), ...v.rule, createdAt: ts, updatedAt: ts };
  const list = loadRules();
  list.push(record);
  persistRules();
  return { rule: { ...record } };
}

/** 更新规则（部分字段） */
export function updateForwardRule(id, input) {
  const list = loadRules();
  const idx = list.findIndex((r) => r.id === id);
  if (idx < 0) return { error: "转发规则不存在", status: 404 };
  const existing = list[idx];
  const v = validateForwardInput(input, { partial: true, existing });
  if (v.error || !v.rule) return { error: v.error || "规则校验失败", status: 400 };
  /** @type {ForwardRule} */
  const next = { ...existing, ...v.rule, id: existing.id, createdAt: existing.createdAt, updatedAt: nowIso() };
  if (next.type === "dynamic") {
    delete next.targetHost;
    delete next.targetPort;
  }
  if (!next.notes) delete next.notes;
  list[idx] = next;
  persistRules();
  return { rule: { ...next } };
}

/** 删除规则 */
export function deleteForwardRule(id) {
  const list = loadRules();
  const idx = list.findIndex((r) => r.id === id);
  if (idx < 0) return { error: "转发规则不存在", status: 404 };
  const [removed] = list.splice(idx, 1);
  persistRules();
  return { rule: removed };
}

/** 所有规则（内部使用） */
export function allForwardRules() {
  return loadRules().map((r) => ({ ...r }));
}

/** 找出占用同一监听地址+端口的其他 local/dynamic 规则（用于冲突提示） */
export function findListenConflict(rule, excludeId) {
  if (rule.type === "remote") return null;
  const norm = (h) => {
    const v = String(h || "127.0.0.1").toLowerCase();
    // 0.0.0.0 / :: / localhost / 127.0.0.1 视为同一类通配绑定
    if (v === "0.0.0.0" || v === "::" || v === "localhost") return "*";
    return v;
  };
  const a = norm(rule.listenHost);
  for (const r of loadRules()) {
    if (r.id === excludeId) continue;
    if (r.type === "remote") continue;
    if (r.listenPort !== rule.listenPort) continue;
    const b = norm(r.listenHost);
    if (a === b || a === "*" || b === "*") return r;
  }
  return null;
}
