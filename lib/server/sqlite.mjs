// @ts-check
/**
 * NEBULA Console — SQLite 持久化引擎（单文件数据库 data/nebula.db）。
 *
 * 设计目标：
 * - 所有数据（主机 / 快捷命令 / 设置 / 会话摘要 / 会话录制日志 / 审计 / 转发规则 / 批量历史 /
 *   网盘连接与任务等）统一存储在 `<DATA_DIR>/nebula.db`，WAL 模式、外键开启、busy_timeout；
 * - 通过 `globalThis.__nebula_db__` 单例在 Next.js 多个 route bundle 与自定义服务器 server.mjs 之间共享同一连接；
 * - 通用文档表 `kv (key, value, updated_at)`：key 为相对于数据目录的 posix 路径（如 `hosts.json`、
 *   `session-logs/<id>.log`），value 为原 JSON / 文本内容，与旧的 JSON 文件数据形状完全一致；
 * - 专用表 `session_logs (session_id, output, truncated, updated_at)` 存储终端录制日志；
 * - 首次打开时自动把旧 `data/*.json` 与 `data/session-logs/*.log` 迁移进 SQLite，并把旧文件移动到
 *   `data/legacy-json-backup/`（幂等、事务、失败不丢数据）。
 *
 * 驱动：优先 `better-sqlite3`（同步、成熟），加载失败时自动回退到 Node 24 内置 `node:sqlite`（DatabaseSync）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const GLOBAL_KEY = "__nebula_db__";
const EXIT_HOOK_KEY = "__nebula_db_exit_hook__";
const SCHEMA_VERSION = "1";
export const DB_FILENAME = "nebula.db";
export const LEGACY_BACKUP_DIR = "legacy-json-backup";

/** @type {null | (() => string)} */
let dataDirResolver = null;

/** paths.mjs 加载时调用，使 sqlite 模块自身也能解析出与 paths.dataDir() 完全一致的目录 */
export function setDataDirResolver(fn) {
  dataDirResolver = typeof fn === "function" ? fn : null;
}

function computeRoot() {
  return path.resolve(/*turbopackIgnore: true*/ process.env.NEBULA_ROOT || process.cwd());
}

/** 与 lib/server/paths.mjs 的 dataDir() 保持一致的解析逻辑（未注册 resolver 时的兜底） */
function computeDataDir() {
  if (dataDirResolver) {
    try {
      return dataDirResolver();
    } catch {
      /* fall through */
    }
  }
  const env = process.env.NEBULA_DATA_DIR || process.env.DATA_DIR;
  const root = computeRoot();
  if (env) {
    const dir = path.resolve(/*turbopackIgnore: true*/ root, env);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  const primary = path.join(root, "data");
  try {
    fs.mkdirSync(primary, { recursive: true, mode: 0o700 });
    fs.accessSync(primary, fs.constants.W_OK);
    return primary;
  } catch {
    // root 只读（例如打包后的 asar）时回退到用户目录
    const fallback = path.join(os.homedir(), ".nebula-console", "data");
    fs.mkdirSync(fallback, { recursive: true, mode: 0o700 });
    return fallback;
  }
}

/* ------------------------------ 驱动加载 ------------------------------ */

/** @returns {{ name: string, open: (file: string) => any }} */
function loadDriver() {
  const preferred = String(process.env.NEBULA_SQLITE_DRIVER || "").toLowerCase();
  if (preferred !== "node") {
    try {
      const require = createRequire(import.meta.url);
      const Database = require("better-sqlite3");
      return {
        name: "better-sqlite3",
        open: (file) => wrapBetterSqlite(new Database(file)),
      };
    } catch (err) {
      if (preferred === "better-sqlite3") {
        throw new Error(`better-sqlite3 加载失败：${err instanceof Error ? err.message : String(err)}`);
      }
      // 继续尝试 node:sqlite
    }
  }
  const nodeSqlite = loadNodeSqlite();
  if (!nodeSqlite) throw new Error("没有可用的 SQLite 驱动（better-sqlite3 与 node:sqlite 均不可用）");
  return { name: "node:sqlite", open: (file) => wrapNodeSqlite(nodeSqlite, file) };
}

function loadNodeSqlite() {
  try {
    const proc = /** @type {any} */ (process);
    if (typeof proc.getBuiltinModule === "function") {
      const mod = proc.getBuiltinModule("node:sqlite");
      if (mod && typeof mod.DatabaseSync === "function") return mod;
    }
  } catch {
    /* ignore */
  }
  try {
    const require = createRequire(import.meta.url);
    const mod = require("node:sqlite");
    if (mod && typeof mod.DatabaseSync === "function") return mod;
  } catch {
    /* ignore */
  }
  return null;
}

/** 统一的轻量同步数据库接口：exec / prepare(sql).run/get/all / close */
function wrapBetterSqlite(raw) {
  return {
    driver: "better-sqlite3",
    raw,
    exec(sql) {
      raw.exec(sql);
    },
    prepare(sql) {
      const stmt = raw.prepare(sql);
      return {
        run(...params) {
          const r = stmt.run(...params);
          return { changes: Number(r?.changes ?? 0), lastInsertRowid: r?.lastInsertRowid };
        },
        get(...params) {
          return stmt.get(...params);
        },
        all(...params) {
          return stmt.all(...params);
        },
      };
    },
    close() {
      raw.close();
    },
  };
}

function wrapNodeSqlite(mod, file) {
  const raw = new mod.DatabaseSync(file);
  return {
    driver: "node:sqlite",
    raw,
    exec(sql) {
      raw.exec(sql);
    },
    prepare(sql) {
      const stmt = raw.prepare(sql);
      return {
        run(...params) {
          const r = stmt.run(...params);
          return { changes: Number(r?.changes ?? 0), lastInsertRowid: r?.lastInsertRowid };
        },
        get(...params) {
          const row = stmt.get(...params);
          return row ? { ...row } : undefined;
        },
        all(...params) {
          return stmt.all(...params).map((row) => ({ ...row }));
        },
      };
    },
    close() {
      raw.close();
    },
  };
}

/* ------------------------------ 表结构 ------------------------------ */

function createSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS session_logs (
      session_id TEXT PRIMARY KEY,
      output TEXT NOT NULL,
      truncated INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_kv_updated_at ON kv(updated_at);
    CREATE INDEX IF NOT EXISTS idx_session_logs_updated_at ON session_logs(updated_at);
  `);
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get("schema_version");
  if (!row) {
    db.prepare("INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)").run("schema_version", SCHEMA_VERSION, new Date().toISOString());
  }
}

/* ------------------------------ 单例 / 打开 ------------------------------ */

function globalSlot() {
  const g = /** @type {any} */ (globalThis);
  if (!(GLOBAL_KEY in g)) g[GLOBAL_KEY] = null;
  return g;
}

function hookExit() {
  const g = /** @type {any} */ (globalThis);
  if (g[EXIT_HOOK_KEY]) return;
  g[EXIT_HOOK_KEY] = true;
  try {
    process.once("exit", () => {
      try {
        const state = /** @type {any} */ (globalThis)[GLOBAL_KEY];
        if (state && state.db) state.db.close();
      } catch {
        /* ignore */
      }
    });
  } catch {
    /* ignore */
  }
}

/**
 * 打开（或复用）全局 SQLite 连接并执行表结构与旧数据迁移。
 * @param {string} [dir] 数据目录；默认使用 paths.dataDir()
 * @returns {any} 统一的数据库句柄
 */
export function openDb(dir) {
  const state = ensureState(dir);
  return state.db;
}

function ensureState(dir) {
  const targetDir = dir ? path.resolve(/*turbopackIgnore: true*/ dir) : computeDataDir();
  const g = globalSlot();
  /** @type {any} */
  const existing = g[GLOBAL_KEY];
  if (existing && existing.dir === targetDir && existing.db) return existing;
  if (existing && existing.db) {
    try {
      existing.db.close();
    } catch {
      /* ignore */
    }
    g[GLOBAL_KEY] = null;
  }
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const dbPath = path.join(targetDir, DB_FILENAME);
  const driver = loadDriver();
  const db = driver.open(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  createSchema(db);
  const state = {
    db,
    dir: targetDir,
    path: dbPath,
    driver: driver.name,
    openedAt: new Date().toISOString(),
    migrated: /** @type {any} */ (null),
  };
  // 迁移旧 JSON 文件（先写 DB 事务，再把旧文件移入备份目录）
  try {
    state.migrated = migrateLegacyData(state);
  } catch (err) {
    console.warn("[sqlite] 旧数据迁移失败（未移动旧文件，下次启动会重试）：", err instanceof Error ? err.message : err);
    state.migrated = { importedDocuments: 0, importedLogs: 0, movedFiles: 0, error: err instanceof Error ? err.message : String(err) };
  }
  g[GLOBAL_KEY] = state;
  hookExit();
  return state;
}

/** 关闭全局连接（测试 / 优雅关闭用）；下次访问会自动重新打开 */
export function closeDb() {
  const g = globalSlot();
  /** @type {any} */
  const state = g[GLOBAL_KEY];
  if (!state || !state.db) return false;
  try {
    state.db.close();
  } catch {
    /* ignore */
  }
  g[GLOBAL_KEY] = null;
  return true;
}

/** 当前数据库文件路径（不打开连接时按数据目录解析） */
export function getDbPath(dir) {
  const state = globalSlot()[GLOBAL_KEY];
  if (!dir && state && state.path) return state.path;
  return path.join(dir ? path.resolve(dir) : computeDataDir(), DB_FILENAME);
}

/** 是否已有打开的连接 */
export function isDbOpen() {
  const state = globalSlot()[GLOBAL_KEY];
  return Boolean(state && state.db);
}

/* ------------------------------ 通用文档（kv） ------------------------------ */

export function getDocument(key) {
  const { db } = ensureState();
  const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(String(key));
  return row && typeof row.value === "string" ? row.value : null;
}

export function hasDocument(key) {
  const { db } = ensureState();
  const row = db.prepare("SELECT 1 AS ok FROM kv WHERE key = ?").get(String(key));
  return Boolean(row);
}

export function setDocument(key, value) {
  const { db } = ensureState();
  db.prepare(
    "INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(String(key), String(value ?? ""), new Date().toISOString());
}

export function deleteDocument(key) {
  const { db } = ensureState();
  const r = db.prepare("DELETE FROM kv WHERE key = ?").run(String(key));
  return Number(r?.changes || 0) > 0;
}

export function listDocuments() {
  const { db } = ensureState();
  return db
    .prepare("SELECT key, length(value) AS bytes, updated_at AS updatedAt FROM kv ORDER BY key")
    .all()
    .map((r) => ({ key: String(r.key), bytes: Number(r.bytes || 0), updatedAt: String(r.updatedAt || "") }));
}

/* ------------------------------ 会话日志（session_logs） ------------------------------ */

export function getSessionLog(sessionId) {
  const { db } = ensureState();
  const row = db
    .prepare("SELECT session_id, output, truncated, updated_at FROM session_logs WHERE session_id = ?")
    .get(String(sessionId));
  if (!row) return null;
  return {
    sessionId: String(row.session_id),
    output: String(row.output ?? ""),
    truncated: Boolean(row.truncated),
    updatedAt: String(row.updated_at || ""),
  };
}

export function hasSessionLog(sessionId) {
  const { db } = ensureState();
  const row = db.prepare("SELECT 1 AS ok FROM session_logs WHERE session_id = ?").get(String(sessionId));
  return Boolean(row);
}

export function setSessionLog(sessionId, output, truncated = false) {
  const { db } = ensureState();
  db.prepare(
    "INSERT INTO session_logs (session_id, output, truncated, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(session_id) DO UPDATE SET output = excluded.output, truncated = excluded.truncated, updated_at = excluded.updated_at",
  ).run(String(sessionId), String(output ?? ""), truncated ? 1 : 0, new Date().toISOString());
}

export function deleteSessionLog(sessionId) {
  const { db } = ensureState();
  const r = db.prepare("DELETE FROM session_logs WHERE session_id = ?").run(String(sessionId));
  return Number(r?.changes || 0) > 0;
}

export function listSessionLogIds() {
  const { db } = ensureState();
  return db
    .prepare("SELECT session_id FROM session_logs ORDER BY session_id")
    .all()
    .map((r) => String(r.session_id));
}

/* ------------------------------ 元数据（meta） ------------------------------ */

export function getMeta(key) {
  const { db } = ensureState();
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(String(key));
  return row && typeof row.value === "string" ? row.value : null;
}

export function setMeta(key, value) {
  const { db } = ensureState();
  db.prepare(
    "INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(String(key), String(value ?? ""), new Date().toISOString());
}

export function deleteMeta(key) {
  const { db } = ensureState();
  const r = db.prepare("DELETE FROM meta WHERE key = ?").run(String(key));
  return Number(r?.changes || 0) > 0;
}

/* ------------------------------ 事务 ------------------------------ */

/** 在单个事务中执行 fn（BEGIN IMMEDIATE / COMMIT / ROLLBACK） */
export function runInTransaction(fn) {
  const { db } = ensureState();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/* ------------------------------ 旧 JSON 迁移 ------------------------------ */

const IGNORED_TOP_NAMES = new Set([DB_FILENAME, `${DB_FILENAME}-wal`, `${DB_FILENAME}-shm`, LEGACY_BACKUP_DIR, "backups", "backup"]);
const IGNORED_DIR_NAMES = new Set([LEGACY_BACKUP_DIR, "backups", "backup", "node_modules"]);

function isLegacyCandidate(rel) {
  const lower = rel.toLowerCase();
  if (lower.endsWith(".json")) return true;
  if (/^session-logs\/[^/]+\.log$/.test(rel)) return true;
  return false;
}

function collectLegacyFiles(dataDir) {
  /** @type {string[]} */
  const out = [];
  const walk = (absDir, relPrefix, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const abs = path.join(absDir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (IGNORED_DIR_NAMES.has(ent.name)) continue;
        if (depth >= 4) continue;
        walk(abs, rel, depth + 1);
        continue;
      }
      if (!ent.isFile()) continue;
      if (!relPrefix && IGNORED_TOP_NAMES.has(ent.name)) continue;
      if (isLegacyCandidate(rel)) out.push(rel);
    }
  };
  walk(dataDir, "", 0);
  out.sort();
  return out;
}

function readLegacySessionsMeta(dataDir) {
  /** @type {Record<string, any>} */
  const map = {};
  try {
    const file = path.join(dataDir, "sessions.json");
    if (!fs.existsSync(file)) return map;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.sessions) ? parsed.sessions : [];
    for (const s of list) {
      if (s && typeof s === "object" && typeof s.id === "string") map[s.id] = s;
    }
  } catch {
    /* ignore */
  }
  return map;
}

function moveToLegacyBackup(dataDir, rel) {
  const src = path.join(dataDir, ...rel.split("/"));
  const backupRoot = path.join(dataDir, LEGACY_BACKUP_DIR);
  let dest = path.join(backupRoot, ...rel.split("/"));
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  if (fs.existsSync(dest)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    dest = `${dest}.dup-${stamp}`;
  }
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    if (err && /** @type {any} */ (err).code === "EXDEV") {
      fs.copyFileSync(src, dest);
      fs.unlinkSync(src);
    } else {
      throw err;
    }
  }
}

/**
 * 幂等迁移：把数据目录下旧的 *.json 与 session-logs/*.log 写入 SQLite（事务），
 * 提交成功后再把旧文件移动到 legacy-json-backup/。已存在于 DB 的 key 不覆盖。
 */
export function migrateLegacyData(state) {
  const { db, dir: dataDir } = state;
  const files = collectLegacyFiles(dataDir);
  const summary = { importedDocuments: 0, importedLogs: 0, skippedExisting: 0, movedFiles: 0, failedFiles: [], keys: [] };
  if (files.length === 0) return summary;

  const sessionsMeta = readLegacySessionsMeta(dataDir);
  /** @type {{ rel: string, isLog: boolean, id?: string, content: string, truncated?: boolean }[]} */
  const pendingToMove = [];

  const now = new Date().toISOString();
  const hasDocStmt = db.prepare("SELECT 1 AS ok FROM kv WHERE key = ?");
  const insertDocStmt = db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)");
  const hasLogStmt = db.prepare("SELECT 1 AS ok FROM session_logs WHERE session_id = ?");
  const insertLogStmt = db.prepare("INSERT INTO session_logs (session_id, output, truncated, updated_at) VALUES (?, ?, ?, ?)");

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const rel of files) {
      const abs = path.join(dataDir, ...rel.split("/"));
      let content;
      try {
        content = fs.readFileSync(abs, "utf8");
      } catch {
        continue; // 读不了的文件保持原样
      }
      const logMatch = /^session-logs\/([^/]+)\.log$/.exec(rel);
      if (logMatch) {
        const id = logMatch[1];
        if (hasLogStmt.get(id)) {
          summary.skippedExisting += 1;
        } else {
          const truncated = Boolean(sessionsMeta[id]?.logTruncated);
          insertLogStmt.run(id, content, truncated ? 1 : 0, now);
          summary.importedLogs += 1;
          summary.keys.push(`session_logs:${id}`);
        }
        pendingToMove.push({ rel, isLog: true, id, content, truncated: Boolean(sessionsMeta[id]?.logTruncated) });
      } else {
        if (hasDocStmt.get(rel)) {
          summary.skippedExisting += 1;
        } else {
          insertDocStmt.run(rel, content, now);
          summary.importedDocuments += 1;
          summary.keys.push(`kv:${rel}`);
        }
        pendingToMove.push({ rel, isLog: false, content });
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  }

  // 事务已提交，安全地把旧文件移入备份目录
  for (const item of pendingToMove) {
    try {
      moveToLegacyBackup(dataDir, item.rel);
      summary.movedFiles += 1;
    } catch (err) {
      summary.failedFiles.push(`${item.rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const totalImported = summary.importedDocuments + summary.importedLogs;
  if (totalImported > 0 || summary.movedFiles > 0) {
    console.log(
      `[sqlite] 已迁移旧数据到 ${DB_FILENAME}：文档 ${summary.importedDocuments}、会话日志 ${summary.importedLogs}，旧文件已备份至 ${LEGACY_BACKUP_DIR}/（${summary.movedFiles} 个）`,
    );
  }
  if (summary.failedFiles.length > 0) {
    console.warn("[sqlite] 部分旧文件备份移动失败：", summary.failedFiles.join("; "));
  }
  return summary;
}

/* ------------------------------ 信息 / 备份 ------------------------------ */

function fileSize(p) {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
}

/** 获取数据库信息（路径、大小、journal_mode、各表 / 文档数量、驱动、迁移摘要） */
export function getDbInfo() {
  const state = ensureState();
  const { db } = state;
  const journalRow = db.prepare("PRAGMA journal_mode").get();
  const journalMode = String(journalRow?.journal_mode || "unknown");
  const count = (sql) => Number(db.prepare(sql).get()?.c || 0);
  const documents = listDocuments();
  const sessionLogIds = listSessionLogIds();
  const fileSizeBytes = fileSize(state.path);
  const walSizeBytes = fileSize(`${state.path}-wal`);
  const shmSizeBytes = fileSize(`${state.path}-shm`);
  return {
    path: state.path,
    dataDir: state.dir,
    driver: state.driver,
    journalMode,
    schemaVersion: getMeta("schema_version") || SCHEMA_VERSION,
    fileSizeBytes,
    walSizeBytes,
    shmSizeBytes,
    totalSizeBytes: fileSizeBytes + walSizeBytes + shmSizeBytes,
    openedAt: state.openedAt,
    migration: state.migrated,
    tables: {
      kv: count("SELECT COUNT(*) AS c FROM kv"),
      session_logs: count("SELECT COUNT(*) AS c FROM session_logs"),
      meta: count("SELECT COUNT(*) AS c FROM meta"),
    },
    documents,
    documentKeys: documents.map((d) => d.key),
    sessionLogIds,
  };
}

/**
 * 在线备份数据库到指定文件（VACUUM INTO，生成一致的完整 SQLite 文件）。
 * 目标文件必须不存在；返回 { path, sizeBytes }。
 */
export function backupDatabase(destPath) {
  if (!destPath) throw new Error("缺少备份目标路径");
  const state = ensureState();
  const abs = path.resolve(/*turbopackIgnore: true*/ String(destPath));
  fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
  if (fs.existsSync(abs)) throw new Error(`备份目标已存在：${abs}`);
  const escaped = abs.replace(/'/g, "''");
  state.db.exec(`VACUUM INTO '${escaped}'`);
  try {
    fs.chmodSync(abs, 0o600);
  } catch {
    /* ignore */
  }
  return { path: abs, sizeBytes: fileSize(abs) };
}
