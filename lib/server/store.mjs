// @ts-check
/**
 * 主机 / 快捷命令 / 会话记录 / 设置 的持久化存储。
 * 数据保存在 SQLite（`<DATA_DIR>/nebula.db`，通过 paths.mjs 的透明映射写入 kv 文档表与 session_logs 表），
 * 主机凭据使用 AES-256-GCM 加密后落盘。
 * 同时作为 Next.js 路由与服务端代码的共享模块（通过 globalThis 单例避免多 bundle 实例不一致）。
 */
import path from "node:path";
import crypto from "node:crypto";
import {
  dataDir,
  dataFile,
  readJsonFile,
  writeFileAtomic,
  readTextFile,
  dataFileExists,
  removeDataFile,
} from "./paths.mjs";
import { getSessionLog, setSessionLog, deleteSessionLog } from "./sqlite.mjs";
import { encryptSecret, decryptSecret, isEncrypted } from "./crypto.mjs";

const GLOBAL_KEY = "__nebula_store__";
const SECRET_FIELDS = ["password", "privateKey", "passphrase"];

/** @returns {{hosts: any[] | null, snippets: any[] | null, settings: any | null}} */
function cache() {
  const g = /** @type {any} */ (globalThis);
  if (!g[GLOBAL_KEY]) g[GLOBAL_KEY] = { hosts: null, snippets: null, settings: null };
  return g[GLOBAL_KEY];
}

function hostsFile() {
  return dataFile("hosts.json");
}
function snippetsFile() {
  return dataFile("snippets.json");
}
function settingsFile() {
  return dataFile("settings.json");
}

function nowIso() {
  return new Date().toISOString();
}

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

function loadHosts() {
  const c = cache();
  if (c.hosts) return c.hosts;
  const raw = readJsonFile(hostsFile(), { hosts: [] });
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.hosts) ? raw.hosts : [];
  c.hosts = list;
  return c.hosts;
}

function persistHosts() {
  const c = cache();
  writeFileAtomic(hostsFile(), JSON.stringify({ version: 1, hosts: c.hosts || [] }, null, 2));
}

/** 去掉所有密钥字段，返回可安全下发到浏览器的视图 */
export function toPublicHost(record) {
  if (!record) return null;
  const out = {
    id: record.id,
    name: record.name,
    host: record.host,
    port: record.port,
    username: record.username,
    authType: record.authType,
    hasPassword: Boolean(record.password),
    hasKey: Boolean(record.privateKey),
    hasPassphrase: Boolean(record.passphrase),
    group: record.group || "未分组",
    color: record.color || "#22d3ee",
    notes: record.notes || "",
    lastStatus: record.lastStatus || "unknown",
    lastCheckedAt: record.lastCheckedAt || undefined,
    lastError: record.lastError || undefined,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
  return out;
}

/** 列出主机（安全视图），按分组/名称排序 */
export function listHosts() {
  return loadHosts()
    .map(toPublicHost)
    .sort((a, b) => {
      if (a.group !== b.group) return String(a.group).localeCompare(String(b.group), "zh-CN");
      return String(a.name).localeCompare(String(b.name), "zh-CN");
    });
}

export function getHostPublic(id) {
  const rec = loadHosts().find((h) => h.id === id);
  return rec ? toPublicHost(rec) : null;
}

/** 原始记录（密文态），仅服务端使用 */
export function getHostRecord(id) {
  const rec = loadHosts().find((h) => h.id === id);
  return rec ? { ...rec } : null;
}

/** 返回带明文凭据的主机对象，供 SSH/SFTP 连接使用。绝不可直接返回给浏览器。 */
export function getHostCredentials(id) {
  const rec = getHostRecord(id);
  if (!rec) return null;
  const out = { ...rec };
  for (const field of SECRET_FIELDS) {
    if (rec[field]) {
      try {
        out[field] = decryptSecret(rec[field]);
      } catch (err) {
        throw new Error(`无法解密主机「${rec.name}」的凭据：${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      delete out[field];
    }
  }
  return out;
}

function validateHostInput(input, { partial = false } = {}) {
  const errors = [];
  const has = (k) => input && Object.prototype.hasOwnProperty.call(input, k);
  const str = (v) => (typeof v === "string" ? v.trim() : v === undefined || v === null ? "" : String(v).trim());

  if (!partial || has("name")) {
    const name = str(input?.name);
    if (!name) errors.push("主机名称不能为空");
    else if (name.length > 60) errors.push("主机名称不能超过 60 个字符");
  }
  if (!partial || has("host")) {
    const host = str(input?.host);
    if (!host) errors.push("主机地址不能为空");
    else if (/\s/.test(host)) errors.push("主机地址不能包含空格");
    else if (host.length > 255) errors.push("主机地址过长");
  }
  if (!partial || has("port")) {
    const port = Number(input?.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push("端口必须是 1-65535 之间的整数");
  }
  if (!partial || has("username")) {
    const username = str(input?.username);
    if (!username) errors.push("用户名不能为空");
    else if (/\s/.test(username)) errors.push("用户名不能包含空格");
  }
  if (!partial || has("authType")) {
    const authType = input?.authType;
    if (authType !== "password" && authType !== "privateKey") errors.push("认证方式必须是 password 或 privateKey");
  }
  if (has("group") && str(input.group).length > 30) errors.push("分组名称不能超过 30 个字符");
  if (has("notes") && str(input.notes).length > 500) errors.push("备注不能超过 500 个字符");
  if (has("color") && input.color && !/^#[0-9a-fA-F]{3,8}$/.test(String(input.color))) errors.push("颜色格式无效");
  return errors;
}

/** 创建主机 */
export function createHost(input) {
  const errors = validateHostInput(input);
  if (errors.length) return { error: errors[0], errors };
  const id = newId("host");
  const ts = nowIso();
  const record = {
    id,
    name: String(input.name).trim(),
    host: String(input.host).trim(),
    port: Number(input.port),
    username: String(input.username).trim(),
    authType: input.authType,
    password: input.authType === "password" && input.password ? encryptSecret(String(input.password)) : "",
    privateKey: input.authType === "privateKey" && input.privateKey ? encryptSecret(String(input.privateKey)) : "",
    passphrase: input.authType === "privateKey" && input.passphrase ? encryptSecret(String(input.passphrase)) : "",
    group: input.group ? String(input.group).trim() : "未分组",
    color: input.color ? String(input.color) : "#22d3ee",
    notes: input.notes ? String(input.notes).trim() : "",
    lastStatus: "unknown",
    lastCheckedAt: undefined,
    lastError: undefined,
    createdAt: ts,
    updatedAt: ts,
  };
  // 校验认证信息
  if (record.authType === "password" && !input.password) {
    return { error: "密码认证方式需要填写密码", errors: ["密码认证方式需要填写密码"] };
  }
  if (record.authType === "privateKey" && !input.privateKey) {
    return { error: "私钥认证方式需要粘贴私钥内容", errors: ["私钥认证方式需要粘贴私钥内容"] };
  }
  const c = cache();
  loadHosts();
  c.hosts.push(record);
  persistHosts();
  return { host: toPublicHost(record) };
}

/** 更新主机；keepSecret 为 true 时保留原有密钥 */
export function updateHost(id, input) {
  const c = cache();
  loadHosts();
  const list = c.hosts || [];
  const idx = list.findIndex((h) => h.id === id);
  if (idx < 0) return { error: "主机不存在", status: 404 };
  const existing = list[idx];
  const errors = validateHostInput(input, { partial: true });
  if (errors.length) return { error: errors[0], errors };

  const next = { ...existing };
  for (const key of ["name", "host", "username", "group", "notes", "color"]) {
    if (input[key] !== undefined) next[key] = typeof input[key] === "string" ? input[key].trim() : input[key];
  }
  if (input.port !== undefined) next.port = Number(input.port);
  if (input.authType !== undefined) next.authType = input.authType;
  if (!next.group) next.group = "未分组";
  if (!next.color) next.color = "#22d3ee";

  const keep = input.keepSecret === true;
  if (next.authType === "password") {
    // 切换为密码认证时清除私钥
    next.privateKey = "";
    next.passphrase = "";
    if (input.password) next.password = encryptSecret(String(input.password));
    else if (!keep && input.password === "") next.password = "";
    else if (!keep && input.password === undefined && !existing.password) {
      return { error: "密码认证方式需要填写密码", status: 400 };
    }
    if (!next.password && !keep) return { error: "密码认证方式需要填写密码", status: 400 };
    if (!next.password && keep && existing.authType === "privateKey") {
      return { error: "已切换为密码认证，请填写密码", status: 400 };
    }
  } else {
    next.password = "";
    if (input.privateKey) next.privateKey = encryptSecret(String(input.privateKey));
    else if (keep && existing.privateKey) next.privateKey = existing.privateKey;
    else if (!keep && !input.privateKey) {
      return { error: "私钥认证方式需要粘贴私钥内容", status: 400 };
    }
    if (input.passphrase !== undefined && input.passphrase !== "") next.passphrase = encryptSecret(String(input.passphrase));
    else if (input.passphrase === "" && !keep) next.passphrase = "";
    else if (keep && existing.authType !== "privateKey") next.passphrase = "";
    if (!next.privateKey) return { error: "私钥认证方式需要粘贴私钥内容", status: 400 };
  }
  next.updatedAt = nowIso();
  list[idx] = next;
  c.hosts = list;
  persistHosts();
  return { host: toPublicHost(next) };
}

/** 删除主机 */
export function deleteHost(id) {
  const c = cache();
  const list = loadHosts();
  const idx = list.findIndex((h) => h.id === id);
  if (idx < 0) return { error: "主机不存在", status: 404 };
  const [removed] = list.splice(idx, 1);
  c.hosts = list;
  persistHosts();
  return { host: toPublicHost(removed) };
}

/** 更新主机最近一次连接测试结果 */
export function updateHostStatus(id, status, lastError) {
  const list = loadHosts();
  const rec = list.find((h) => h.id === id);
  if (!rec) return null;
  rec.lastStatus = status === "online" ? "online" : "offline";
  rec.lastCheckedAt = nowIso();
  rec.lastError = status === "online" ? undefined : lastError || "连接失败";
  persistHosts();
  return toPublicHost(rec);
}

/* ------------------------------ 快捷命令 ------------------------------ */

/** 规范化标签：去重、trim、最多 10 个、每个 ≤ 20 字符；兼容逗号分隔字符串 */
function normalizeTags(input) {
  let arr = [];
  if (Array.isArray(input)) arr = input;
  else if (typeof input === "string") arr = input.split(/[,，]/);
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const tag = String(raw ?? "").trim().slice(0, 20);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= 10) break;
  }
  return out;
}

function loadSnippets() {
  const c = cache();
  if (c.snippets) return c.snippets;
  const raw = readJsonFile(snippetsFile(), { snippets: [] });
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.snippets) ? raw.snippets : [];
  c.snippets = list;
  return c.snippets;
}

function persistSnippets() {
  const c = cache();
  writeFileAtomic(snippetsFile(), JSON.stringify({ version: 1, snippets: c.snippets || [] }, null, 2));
}

export function listSnippets() {
  return [...loadSnippets()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export function createSnippet(input) {
  const name = String(input?.name || "").trim();
  const command = String(input?.command || "").trim();
  if (!name) return { error: "命令名称不能为空" };
  if (!command) return { error: "命令内容不能为空" };
  const c = cache();
  const list = loadSnippets();
  const ts = nowIso();
  const snippet = {
    id: newId("snip"),
    name: name.slice(0, 80),
    command,
    description: String(input?.description || "").trim().slice(0, 300),
    category: String(input?.category || "通用").trim().slice(0, 30) || "通用",
    tags: normalizeTags(input?.tags),
    appendEnter: input?.appendEnter === undefined ? true : Boolean(input.appendEnter),
    actionMode: input?.actionMode === "copy" ? "copy" : "send",
    createdAt: ts,
    updatedAt: ts,
  };
  list.push(snippet);
  c.snippets = list;
  persistSnippets();
  return { snippet };
}

export function updateSnippet(id, input) {
  const c = cache();
  const list = loadSnippets();
  const item = list.find((s) => s.id === id);
  if (!item) return { error: "快捷命令不存在", status: 404 };
  if (input.name !== undefined) {
    const name = String(input.name).trim();
    if (!name) return { error: "命令名称不能为空", status: 400 };
    item.name = name.slice(0, 80);
  }
  if (input.command !== undefined) {
    const command = String(input.command).trim();
    if (!command) return { error: "命令内容不能为空", status: 400 };
    item.command = command;
  }
  if (input.description !== undefined) item.description = String(input.description).trim().slice(0, 300);
  if (input.category !== undefined) item.category = String(input.category).trim().slice(0, 30) || "通用";
  if (input.tags !== undefined) item.tags = normalizeTags(input.tags);
  if (input.appendEnter !== undefined) item.appendEnter = Boolean(input.appendEnter);
  if (input.actionMode !== undefined) item.actionMode = input.actionMode === "copy" ? "copy" : "send";
  item.updatedAt = nowIso();
  c.snippets = list;
  persistSnippets();
  return { snippet: item };
}

export function deleteSnippet(id) {
  const c = cache();
  const list = loadSnippets();
  const idx = list.findIndex((s) => s.id === id);
  if (idx < 0) return { error: "快捷命令不存在", status: 404 };
  const [removed] = list.splice(idx, 1);
  c.snippets = list;
  persistSnippets();
  return { snippet: removed };
}

/* ------------------------------ 设置 ------------------------------ */

export function getSettings() {
  const c = cache();
  if (c.settings) return c.settings;
  const defaults = { recordingEnabled: process.env.SESSION_RECORDING !== "false" };
  const raw = readJsonFile(settingsFile(), defaults);
  c.settings = { ...defaults, ...(raw && typeof raw === "object" ? raw : {}) };
  return c.settings;
}

export function updateSettings(patch) {
  const c = cache();
  const next = { ...getSettings(), ...patch };
  c.settings = next;
  writeFileAtomic(settingsFile(), JSON.stringify(next, null, 2));
  return next;
}

/* ------------------------------ 会话记录 ------------------------------ */

function sessionsFile() {
  return dataFile("sessions.json");
}

function loadSessions() {
  const raw = readJsonFile(sessionsFile(), { sessions: [] });
  return Array.isArray(raw?.sessions) ? raw.sessions : [];
}

function persistSessions(list) {
  writeFileAtomic(sessionsFile(), JSON.stringify({ version: 1, sessions: list }, null, 2));
}

/** 新增或更新会话摘要（服务端 / 自动化脚本使用） */
export function upsertSession(session) {
  if (!session || !session.id) return null;
  const list = loadSessions();
  const idx = list.findIndex((s) => s.id === session.id);
  if (idx >= 0) list[idx] = { ...list[idx], ...session };
  else list.unshift({ ...session });
  persistSessions(list.slice(0, 500));
  return session;
}

export function listSessions(limit = 50) {
  return loadSessions().slice(0, Math.max(1, Math.min(limit, 500)));
}

export function getSession(id) {
  return loadSessions().find((s) => s.id === id) || null;
}

export function deleteSession(id) {
  const list = loadSessions();
  const next = list.filter((s) => s.id !== id);
  if (next.length === list.length) return false;
  persistSessions(next);
  return true;
}

/**
 * 会话录制日志的逻辑目录（兼容导出）。实际日志内容存储在 SQLite 的 session_logs 表，
 * 不再在磁盘上创建/写入 session-logs 目录。
 */
export function sessionLogsDir() {
  return path.join(dataDir(), "session-logs");
}

export function saveSessionOutput(id, output, truncated = false) {
  try {
    // session_logs 表（session_id 主键，输出与截断标记一并存储）
    setSessionLog(id, output, Boolean(truncated));
    const list = loadSessions();
    const idx = list.findIndex((s) => s.id === id);
    if (idx >= 0) {
      list[idx].hasLog = true;
      list[idx].logTruncated = truncated;
      persistSessions(list);
    }
    return true;
  } catch {
    return false;
  }
}

export function readSessionOutput(id) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return { output: "", truncated: false };
  const log = getSessionLog(id);
  if (!log) {
    // 兼容：若仍有遗留在磁盘上的旧日志文件（例如迁移失败回退），按原逻辑读取
    const file = path.join(dataDir(), "session-logs", `${id}.log`);
    if (!dataFileExists(file)) return { output: "", truncated: false };
    const output = readTextFile(file, "");
    const rec = loadSessions().find((s) => s.id === id);
    return { output, truncated: Boolean(rec?.logTruncated) };
  }
  const rec = loadSessions().find((s) => s.id === id);
  return { output: log.output, truncated: Boolean(rec?.logTruncated ?? log.truncated) };
}

export function deleteSessionOutput(id) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return;
  try {
    deleteSessionLog(id);
    removeDataFile(path.join(dataDir(), "session-logs", `${id}.log`));
  } catch {
    /* ignore */
  }
}

/** 清空内存缓存（测试 / 外部修改文件后使用） */
export function invalidateStoreCache() {
  const c = cache();
  c.hosts = null;
  c.snippets = null;
  c.settings = null;
}

export { isEncrypted };
