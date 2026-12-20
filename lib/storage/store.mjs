// @ts-nocheck
/**
 * 网盘 / 对象存储持久化存储：
 * - data/storage-connections.json  （连接配置，secretAccessKey 使用 AES-256-GCM 加密）
 * - data/storage-backups.json      （定时备份任务）
 * - data/storage-jobs.json         （传输 / 备份任务记录，最多保留 100 条）
 * 通过 globalThis 单例缓存，供 Next.js 路由与 server.mjs（调度器）共享。
 */
import crypto from "node:crypto";
import { dataFile, readJsonFile, writeFileAtomic } from "../server/paths.mjs";
import { encryptSecret, decryptSecret, isEncrypted } from "../server/crypto.mjs";
import { getHostPublic } from "../server/store.mjs";
import { StorageError, normalizeS3Prefix } from "./common.mjs";

const GLOBAL_KEY = "__nebula_storage_store__";
const PROVIDERS = ["aws", "r2", "minio", "aliyun", "tencent", "custom"];
const PROVIDER_DEFAULT_REGION = {
  aws: "us-east-1",
  r2: "auto",
  minio: "us-east-1",
  aliyun: "oss-cn-hangzhou",
  tencent: "ap-guangzhou",
  custom: "us-east-1",
};
const PROVIDER_DEFAULT_COLOR = {
  aws: "#fbbf24",
  r2: "#a78bfa",
  minio: "#f472b6",
  aliyun: "#fb923c",
  tencent: "#60a5fa",
  custom: "#22d3ee",
};
const MAX_JOBS = 100;
const MAX_LOGS = 160;

function cache() {
  const g = globalThis;
  if (!g[GLOBAL_KEY]) g[GLOBAL_KEY] = { connections: null, backups: null, jobs: null };
  return g[GLOBAL_KEY];
}

function connectionsFile() {
  return dataFile("storage-connections.json");
}
function backupsFile() {
  return dataFile("storage-backups.json");
}
function jobsFile() {
  return dataFile("storage-jobs.json");
}

function nowIso() {
  return new Date().toISOString();
}
function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}
function str(v) {
  return typeof v === "string" ? v.trim() : v === undefined || v === null ? "" : String(v).trim();
}
function has(obj, key) {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

/* ========================================================================== */
/*                              连接管理                                       */
/* ========================================================================== */

function loadConnections() {
  const c = cache();
  if (c.connections) return c.connections;
  const raw = readJsonFile(connectionsFile(), { connections: [] });
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.connections) ? raw.connections : [];
  c.connections = list.filter((x) => x && typeof x === "object" && typeof x.id === "string");
  return c.connections;
}

function persistConnections() {
  const c = cache();
  writeFileAtomic(connectionsFile(), JSON.stringify({ version: 1, connections: c.connections || [] }, null, 2));
}

/** 测试 / 外部修改文件后刷新缓存 */
export function invalidateStorageCache() {
  const c = cache();
  c.connections = null;
  c.backups = null;
  c.jobs = null;
}

/** 去掉密钥字段的安全视图（绝不返回 secretAccessKey） */
export function toPublicConnection(rec) {
  if (!rec) return null;
  return {
    id: rec.id,
    name: rec.name,
    provider: rec.provider || "custom",
    endpoint: rec.endpoint || "",
    region: rec.region || "us-east-1",
    accessKeyId: rec.accessKeyId || "",
    hasSecret: Boolean(rec.secretAccessKey),
    bucket: rec.bucket || "",
    prefix: rec.prefix || "",
    forcePathStyle: Boolean(rec.forcePathStyle),
    notes: rec.notes || "",
    color: rec.color || "#22d3ee",
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    lastStatus: rec.lastStatus || "unknown",
    lastCheckedAt: rec.lastCheckedAt || undefined,
    lastError: rec.lastError || undefined,
  };
}

export function listConnections() {
  return loadConnections()
    .map(toPublicConnection)
    .sort((a, b) => String(a.name).localeCompare(String(b.name), "zh-CN"));
}

export function getConnectionPublic(id) {
  const rec = loadConnections().find((c) => c.id === id);
  return rec ? toPublicConnection(rec) : null;
}

/** 原始记录（密文态） */
export function getConnectionRecord(id) {
  const rec = loadConnections().find((c) => c.id === id);
  return rec ? { ...rec } : null;
}

/** 返回含明文 secretAccessKey 的连接对象（仅服务端使用，绝不可下发到浏览器） */
export function getConnectionCredentials(id) {
  const rec = getConnectionRecord(id);
  if (!rec) throw new StorageError("对象存储连接不存在", 404);
  const out = { ...toPublicConnection(rec), secretAccessKey: "" };
  if (rec.secretAccessKey) {
    try {
      out.secretAccessKey = decryptSecret(rec.secretAccessKey);
    } catch (err) {
      throw new StorageError(
        `无法解密连接「${rec.name}」的 Secret Access Key：${err instanceof Error ? err.message : String(err)}`,
        500,
      );
    }
  }
  return out;
}

function normalizeEndpoint(provider, raw) {
  let ep = str(raw);
  if (!ep) {
    if (provider === "aws") return "";
    return null; // 非 AWS 必填
  }
  if (!/^https?:\/\//i.test(ep)) ep = `https://${ep}`;
  ep = ep.replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(ep);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;
  if (ep.length > 500) return null;
  return ep;
}

function normalizeColor(provider, raw) {
  const value = str(raw);
  if (value && /^#[0-9a-fA-F]{3,8}$/.test(value)) return value;
  return PROVIDER_DEFAULT_COLOR[provider] || "#22d3ee";
}

/** 校验并规范化连接输入；返回 { errors, value } */
function validateConnection(inp, { partial = false, existing = null } = {}) {
  const errors = [];
  const value = {};
  const src = inp && typeof inp === "object" ? inp : {};

  if (!partial || has(src, "name")) {
    const name = str(src.name);
    if (!name) errors.push("连接名称不能为空");
    else if (name.length > 60) errors.push("连接名称不能超过 60 个字符");
    value.name = name;
  }
  if (!partial || has(src, "provider")) {
    const p = str(src.provider) || "custom";
    if (!PROVIDERS.includes(p)) errors.push("不支持的服务商类型");
    value.provider = p;
  }
  if (!partial || has(src, "endpoint")) {
    const ep = normalizeEndpoint(value.provider || existing?.provider || "custom", src.endpoint);
    if (ep === null) errors.push("Endpoint 格式无效（需为 http:// 或 https:// 开头的地址；AWS S3 可留空）");
    else value.endpoint = ep;
  } else if (has(src, "provider") && existing?.endpoint) {
    // 仅切换服务商时验证已有 endpoint 仍然可用
    const ep = normalizeEndpoint(value.provider || "custom", existing.endpoint);
    value.endpoint = ep === null ? "" : ep;
  }
  if (!partial || has(src, "region")) {
    const region = str(src.region) || PROVIDER_DEFAULT_REGION[value.provider || existing?.provider || "custom"] || "us-east-1";
    if (region.length > 64 || /\s/.test(region)) errors.push("Region 格式无效");
    value.region = region;
  }
  if (!partial || has(src, "accessKeyId")) {
    const ak = str(src.accessKeyId);
    if (!partial && !ak) errors.push("Access Key ID 不能为空");
    else if (ak.length > 200) errors.push("Access Key ID 过长");
    else if (ak || !existing) value.accessKeyId = ak;
  }
  if (!partial || has(src, "secretAccessKey") || has(src, "keepSecret")) {
    const keep = existing && (src.keepSecret === true || !str(src.secretAccessKey));
    if (!keep) {
      const secret = typeof src.secretAccessKey === "string" ? src.secretAccessKey.trim() : "";
      if (!secret) {
        if (!existing) errors.push("Secret Access Key 不能为空");
      } else if (secret.length > 500) {
        errors.push("Secret Access Key 过长");
      } else {
        value.secretAccessKey = encryptSecret(secret);
        value._secretChanged = true;
      }
    }
  }
  if (has(src, "bucket")) {
    const bucket = str(src.bucket).replace(/^\/+|\/+$/g, "");
    if (bucket.length > 128) errors.push("Bucket 名称过长");
    else if (/\s/.test(bucket)) errors.push("Bucket 名称不能包含空格");
    else value.bucket = bucket;
  }
  if (has(src, "prefix")) {
    try {
      value.prefix = normalizeS3Prefix(src.prefix);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : "默认前缀无效");
    }
  }
  if (has(src, "forcePathStyle")) {
    value.forcePathStyle = Boolean(src.forcePathStyle);
  }
  if (has(src, "notes")) {
    const notes = typeof src.notes === "string" ? src.notes.trim() : "";
    if (notes.length > 500) errors.push("备注不能超过 500 个字符");
    value.notes = notes;
  }
  if (has(src, "color")) {
    if (src.color && !/^#[0-9a-fA-F]{3,8}$/.test(String(src.color))) errors.push("颜色格式无效");
    else value.color = normalizeColor(value.provider || existing?.provider, src.color);
  }
  return { errors, value };
}

/** 创建连接 → { connection } | { error, errors } */
export function createConnection(input) {
  const { errors, value } = validateConnection(input, { partial: false });
  if (errors.length) return { error: errors[0], errors };
  const ts = nowIso();
  const record = {
    id: newId("scn"),
    name: value.name,
    provider: value.provider || "custom",
    endpoint: value.endpoint || "",
    region: value.region || "us-east-1",
    accessKeyId: value.accessKeyId || "",
    secretAccessKey: value.secretAccessKey || "",
    bucket: value.bucket || "",
    prefix: value.prefix || "",
    forcePathStyle: Boolean(value.forcePathStyle),
    notes: value.notes || "",
    color: normalizeColor(value.provider, value.color),
    createdAt: ts,
    updatedAt: ts,
    lastStatus: "unknown",
    lastCheckedAt: undefined,
    lastError: undefined,
  };
  const list = loadConnections();
  list.push(record);
  persistConnections();
  return { connection: toPublicConnection(record) };
}

/** 更新连接（支持 keepSecret）→ { connection } | { error, status? } */
export function updateConnection(id, input) {
  const list = loadConnections();
  const rec = list.find((c) => c.id === id);
  if (!rec) return { error: "对象存储连接不存在", status: 404 };
  const src = input && typeof input === "object" ? input : {};
  // 若只传了部分字段，先补齐 provider/endpoint 的校验上下文
  const { errors, value } = validateConnection(src, { partial: true, existing: rec });
  if (errors.length) return { error: errors[0], errors, status: 400 };

  const connKeys = ["provider", "endpoint", "region", "accessKeyId", "bucket", "forcePathStyle"];
  let connectionChanged = false;
  for (const k of connKeys) {
    if (has(value, k) && value[k] !== rec[k]) connectionChanged = true;
  }
  if (value._secretChanged) connectionChanged = true;
  delete value._secretChanged;

  Object.assign(rec, value);
  if (has(value, "provider") && !has(src, "color")) {
    rec.color = normalizeColor(rec.provider, rec.color);
  }
  if (!rec.endpoint && rec.provider !== "aws") rec.endpoint = "";
  rec.updatedAt = nowIso();
  if (connectionChanged) {
    rec.lastStatus = "unknown";
    rec.lastCheckedAt = undefined;
    rec.lastError = undefined;
  }
  persistConnections();
  return { connection: toPublicConnection(rec) };
}

export function deleteConnection(id) {
  const list = loadConnections();
  const idx = list.findIndex((c) => c.id === id);
  if (idx < 0) return { error: "对象存储连接不存在", status: 404 };
  const [removed] = list.splice(idx, 1);
  persistConnections();
  return { ok: true, connection: toPublicConnection(removed) };
}

/** 更新连接最近一次连通性测试状态 */
export function updateConnectionStatus(id, status, error) {
  const list = loadConnections();
  const rec = list.find((c) => c.id === id);
  if (!rec) return null;
  rec.lastStatus = status === "online" ? "online" : "offline";
  rec.lastCheckedAt = nowIso();
  rec.lastError = status === "online" ? undefined : error || "连接失败";
  persistConnections();
  return toPublicConnection(rec);
}

/* ========================================================================== */
/*                              定时备份                                       */
/* ========================================================================== */

function loadBackups() {
  const c = cache();
  if (c.backups) return c.backups;
  const raw = readJsonFile(backupsFile(), { backups: [] });
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.backups) ? raw.backups : [];
  c.backups = list.filter((x) => x && typeof x === "object" && typeof x.id === "string");
  return c.backups;
}

function persistBackups() {
  const c = cache();
  writeFileAtomic(backupsFile(), JSON.stringify({ version: 1, backups: c.backups || [] }, null, 2));
}

export function minBackupIntervalMinutes() {
  return process.env.NEBULA_STORAGE_TEST_MODE === "1" ? 1 : 5;
}

function toBackupPublic(rec) {
  return {
    id: rec.id,
    name: rec.name,
    enabled: Boolean(rec.enabled),
    connectionId: rec.connectionId,
    hostId: rec.hostId,
    remotePath: rec.remotePath || "/",
    prefix: rec.prefix || "",
    intervalMinutes: Number(rec.intervalMinutes) || 60,
    lastRunAt: rec.lastRunAt || undefined,
    lastStatus: rec.lastStatus || "idle",
    lastMessage: rec.lastMessage || "",
    nextRunAt: rec.nextRunAt === undefined ? null : rec.nextRunAt,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

export function listBackups() {
  return loadBackups()
    .map(toBackupPublic)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export function listBackupRecords() {
  return loadBackups().map((r) => ({ ...r }));
}

export function getBackup(id) {
  const rec = loadBackups().find((b) => b.id === id);
  return rec ? toBackupPublic(rec) : null;
}

export function getBackupRecord(id) {
  const rec = loadBackups().find((b) => b.id === id);
  return rec ? { ...rec } : null;
}

function normalizeRemotePathInput(raw) {
  let value = typeof raw === "string" ? raw.trim().replace(/\\/g, "/") : "";
  if (!value) return null;
  if (value.includes("\0")) return null;
  if (value.length > 1024) return null;
  if (!value.startsWith("/")) value = `/${value}`;
  const parts = [];
  for (const seg of value.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return "/" + parts.join("/");
}

function nextRunFor(intervalMinutes, fromMs = Date.now()) {
  return new Date(fromMs + Math.max(1, Number(intervalMinutes) || 60) * 60000).toISOString();
}

function validateBackupInput(src, { partial = false, existing = null } = {}) {
  const errors = [];
  const value = {};
  const inp = src && typeof src === "object" ? src : {};

  if (!partial || has(inp, "name")) {
    const name = str(inp.name);
    if (!name) errors.push("备份任务名称不能为空");
    else if (name.length > 80) errors.push("备份任务名称不能超过 80 个字符");
    value.name = name;
  }
  if (!partial || has(inp, "connectionId")) {
    const cid = str(inp.connectionId);
    if (!cid) errors.push("请选择对象存储连接");
    else if (!loadConnections().some((c) => c.id === cid)) errors.push("所选的对象存储连接不存在");
    value.connectionId = cid;
  }
  if (!partial || has(inp, "hostId")) {
    const hid = str(inp.hostId);
    if (!hid) errors.push("请选择远程主机");
    else if (!getHostPublic(hid)) errors.push("所选的主机不存在");
    value.hostId = hid;
  }
  if (!partial || has(inp, "remotePath")) {
    const rp = normalizeRemotePathInput(inp.remotePath);
    if (!rp) errors.push("远程路径不能为空或格式无效");
    else value.remotePath = rp;
  }
  if (has(inp, "prefix")) {
    try {
      value.prefix = normalizeS3Prefix(inp.prefix);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : "目标前缀无效");
    }
  } else if (!partial) {
    value.prefix = "";
  }
  if (!partial || has(inp, "intervalMinutes")) {
    const min = minBackupIntervalMinutes();
    const n = Number(inp.intervalMinutes);
    if (!Number.isInteger(n) || n < min) errors.push(`备份间隔不能少于 ${min} 分钟`);
    else if (n > 43200) errors.push("备份间隔不能超过 30 天（43200 分钟）");
    value.intervalMinutes = n;
  }
  if (has(inp, "enabled")) value.enabled = Boolean(inp.enabled);
  else if (!partial) value.enabled = true;
  return { errors, value };
}

export function createBackup(input) {
  const { errors, value } = validateBackupInput(input, { partial: false });
  if (errors.length) return { error: errors[0], errors };
  const ts = nowIso();
  const enabled = value.enabled !== false;
  const record = {
    id: newId("bkp"),
    name: value.name,
    enabled,
    connectionId: value.connectionId,
    hostId: value.hostId,
    remotePath: value.remotePath,
    prefix: value.prefix || "",
    intervalMinutes: value.intervalMinutes,
    lastRunAt: undefined,
    lastStatus: "idle",
    lastMessage: "",
    nextRunAt: enabled ? nextRunFor(value.intervalMinutes) : null,
    createdAt: ts,
    updatedAt: ts,
  };
  const list = loadBackups();
  list.push(record);
  persistBackups();
  return { backup: toBackupPublic(record) };
}

export function updateBackup(id, input) {
  const list = loadBackups();
  const rec = list.find((b) => b.id === id);
  if (!rec) return { error: "定时备份任务不存在", status: 404 };
  const { errors, value } = validateBackupInput(input, { partial: true, existing: rec });
  if (errors.length) return { error: errors[0], errors, status: 400 };
  const wasEnabled = Boolean(rec.enabled);
  const prevInterval = rec.intervalMinutes;
  Object.assign(rec, value);
  const now = Date.now();
  if (!rec.enabled) {
    rec.nextRunAt = null;
  } else if (!wasEnabled || prevInterval !== rec.intervalMinutes || !rec.nextRunAt) {
    rec.nextRunAt = nextRunFor(rec.intervalMinutes, now);
  }
  rec.updatedAt = nowIso();
  persistBackups();
  return { backup: toBackupPublic(rec) };
}

export function deleteBackup(id) {
  const list = loadBackups();
  const idx = list.findIndex((b) => b.id === id);
  if (idx < 0) return { error: "定时备份任务不存在", status: 404 };
  const [removed] = list.splice(idx, 1);
  persistBackups();
  return { ok: true, backup: toBackupPublic(removed) };
}

/** 调度器 / 执行器内部使用：更新运行态字段，不重新计算 nextRunAt（除非显式传入） */
export function updateBackupRun(id, patch) {
  const list = loadBackups();
  const rec = list.find((b) => b.id === id);
  if (!rec) return null;
  for (const key of ["lastRunAt", "lastStatus", "lastMessage", "nextRunAt"]) {
    if (has(patch, key)) rec[key] = patch[key];
  }
  if (has(patch, "updatedAt")) rec.updatedAt = patch.updatedAt;
  persistBackups();
  return toBackupPublic(rec);
}

/* ========================================================================== */
/*                        传输 / 备份任务记录（jobs）                           */
/* ========================================================================== */

function normalizeLoadedJob(job) {
  if (!job || typeof job !== "object") return null;
  const out = { ...job };
  if (!out.stats || typeof out.stats !== "object") out.stats = { filesOk: 0, filesFailed: 0, bytesOk: 0 };
  if (!Array.isArray(out.logs)) out.logs = [];
  if (out.status === "running" || out.status === "queued") {
    out.status = "failed";
    out.error = out.error || "服务已重启，任务中断";
    out.message = "服务已重启，任务中断";
    out.endedAt = out.endedAt || new Date().toISOString();
    out.currentItem = null;
  }
  return out;
}

function loadJobs() {
  const c = cache();
  if (c.jobs) return c.jobs;
  const raw = readJsonFile(jobsFile(), { jobs: [] });
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.jobs) ? raw.jobs : [];
  c.jobs = list.map(normalizeLoadedJob).filter(Boolean);
  return c.jobs;
}

export function persistJobs() {
  const c = cache();
  if (!c.jobs) return;
  try {
    writeFileAtomic(jobsFile(), JSON.stringify({ version: 1, jobs: c.jobs }, null, 2));
  } catch (err) {
    console.warn("[storage] 写入任务记录失败：", err instanceof Error ? err.message : err);
  }
}

export function listJobRecords(limit = 20) {
  const max = Math.max(1, Math.min(Number(limit) || 20, MAX_JOBS));
  return loadJobs()
    .slice()
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, max);
}

export function getJobRecord(id) {
  return loadJobs().find((j) => j.id === id) || null;
}

export function createJobRecord(data) {
  const list = loadJobs();
  const job = {
    id: newId("job"),
    status: "queued",
    type: "transfer",
    direction: "to-cloud",
    connectionId: "",
    connectionName: "",
    hostId: "",
    hostName: "",
    remotePath: "/",
    prefix: "",
    bucket: "",
    totalBytes: 0,
    transferredBytes: 0,
    totalFiles: 0,
    completedFiles: 0,
    currentItem: null,
    message: "已加入队列",
    stats: { filesOk: 0, filesFailed: 0, bytesOk: 0 },
    logs: [],
    createdAt: nowIso(),
    ...data,
  };
  list.unshift(job);
  if (list.length > MAX_JOBS) list.length = MAX_JOBS;
  persistJobs();
  return job;
}

export function appendJobLog(job, level, message) {
  if (!job) return;
  if (!Array.isArray(job.logs)) job.logs = [];
  job.logs.push({ ts: nowIso(), level, message: String(message).slice(0, 500) });
  if (job.logs.length > MAX_LOGS) job.logs.splice(0, job.logs.length - MAX_LOGS);
}

export { MAX_LOGS };
