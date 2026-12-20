// @ts-check
/**
 * 路径与持久化辅助。
 *
 * NEBULA Console 使用 SQLite（`<DATA_DIR>/nebula.db`）作为唯一持久化存储。
 * 为保持所有既有模块零改动兼容：
 * - `dataDir()` / `dataFile(name)` 仍返回数据目录及对应路径；
 * - `writeFileAtomic(file, content)` / `readJsonFile(file, fallback)` 在目标路径位于数据目录内时，
 *   透明映射到 SQLite（`kv` 文档表，key 为相对数据目录的 posix 路径；`session-logs/<id>.log` 映射到
 *   `session_logs` 表）；数据目录以外的路径（如 `.env.local`、临时文件）仍走真实文件系统；
 * - 新增 `readTextFile(file, fallback)` / `writeTextFile(file, content)` / `dataFileExists(file)` / `removeDataFile(file)`
 *   供需要原始文本读写的模块使用（同样透明映射到 SQLite）。
 *
 * 环境变量：
 * - `DATA_DIR`：数据目录（相对路径按 ROOT 解析，绝对路径原样使用）；
 * - `NEBULA_DATA_DIR`：桌面端（Electron）指定的用户数据目录，优先级高于 DATA_DIR；
 * - 若既未设置目录且 `<ROOT>/data` 不可写（例如打包后的只读 asar），回退到 `~/.nebula-console/data`。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  setDataDirResolver,
  getDocument,
  setDocument,
  deleteDocument,
  hasDocument,
  getSessionLog,
  setSessionLog,
  deleteSessionLog,
  hasSessionLog,
} from "./sqlite.mjs";

/** 项目根目录 */
export const ROOT = path.resolve(/*turbopackIgnore: true*/ process.env.NEBULA_ROOT || process.cwd());

/** 极简 .env.local 加载器（不覆盖已有环境变量） */
export function loadEnvLocal() {
  const file = path.join(/*turbopackIgnore: true*/ ROOT, ".env.local");
  if (!fs.existsSync(file)) return;
  try {
    const content = fs.readFileSync(file, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = value;
    }
  } catch {
    /* ignore malformed env file */
  }
}

loadEnvLocal();

function writableDir(dir) {
  try {
    ensureDir(dir);
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** 数据目录（NEBULA_DATA_DIR > DATA_DIR > <root>/data；root 只读时回退 ~/.nebula-console/data） */
export function dataDir() {
  const env = process.env.NEBULA_DATA_DIR || process.env.DATA_DIR;
  if (env) {
    const dir = path.resolve(/*turbopackIgnore: true*/ ROOT, env);
    ensureDir(dir);
    return dir;
  }
  const primary = path.join(/*turbopackIgnore: true*/ ROOT, "data");
  if (writableDir(primary)) return primary;
  // 只读根目录（如桌面端打包后的 asar）回退到用户目录
  const fallback = path.join(/*turbopackIgnore: true*/ os.homedir(), ".nebula-console", "data");
  ensureDir(fallback);
  return fallback;
}

// 让 sqlite.mjs 与 dataDir() 共用同一套解析逻辑
setDataDirResolver(dataDir);

export function dataFile(name) {
  return path.join(dataDir(), name);
}

export function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/* ------------------------------ SQLite 映射 ------------------------------ */

function normalizePosix(p) {
  const norm = path.posix.normalize(String(p).replace(/\\/g, "/"));
  return norm.replace(/^\/+/, "");
}

/**
 * 判断 file 是否位于数据目录内；是则返回相对 posix key，否则返回 null。
 * 数据目录内的 key 形如 `hosts.json`、`session-logs/sess_x.log`、`storage/connections.json`。
 */
export function dataKey(file) {
  if (!file) return null;
  const base = path.resolve(dataDir());
  const abs = path.resolve(String(file));
  const rel = path.relative(base, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const key = normalizePosix(rel);
  if (!key || key === ".") return null;
  return key;
}

/** 是否为会话录制日志 key（session-logs/<id>.log） */
function sessionLogIdFromKey(key) {
  const m = /^session-logs\/([^/]+)\.log$/.exec(key);
  return m ? m[1] : null;
}

function toBufferContent(content) {
  if (Buffer.isBuffer(content)) return content.toString("utf8");
  if (typeof content === "string") return content;
  if (content === undefined || content === null) return "";
  return String(content);
}

/** 写文本 / JSON 内容：数据目录内写入 SQLite，目录外原子写文件 */
export function writeTextFile(file, content) {
  const key = dataKey(file);
  if (key) {
    const text = toBufferContent(content);
    const logId = sessionLogIdFromKey(key);
    if (logId) {
      setSessionLog(logId, text, false);
    } else {
      setDocument(key, text);
    }
    return;
  }
  writeFileAtomicRaw(file, content);
}

/** 读文本：数据目录内从 SQLite 读取，目录外读文件 */
export function readTextFile(file, fallback = "") {
  const key = dataKey(file);
  if (key) {
    const logId = sessionLogIdFromKey(key);
    if (logId) {
      const rec = getSessionLog(logId);
      return rec ? rec.output : fallback;
    }
    const value = getDocument(key);
    return value === null ? fallback : value;
  }
  try {
    if (!fs.existsSync(file)) return fallback;
    return fs.readFileSync(file, "utf8");
  } catch {
    return fallback;
  }
}

/** 判断数据文件（SQLite 文档）或普通文件是否存在 */
export function dataFileExists(file) {
  const key = dataKey(file);
  if (key) {
    const logId = sessionLogIdFromKey(key);
    if (logId) return hasSessionLog(logId);
    return hasDocument(key);
  }
  try {
    return fs.existsSync(file);
  } catch {
    return false;
  }
}

/** 删除数据文件（SQLite 文档）或普通文件；不抛错 */
export function removeDataFile(file) {
  const key = dataKey(file);
  if (key) {
    const logId = sessionLogIdFromKey(key);
    if (logId) return deleteSessionLog(logId);
    return deleteDocument(key);
  }
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------ 兼容导出 ------------------------------ */

function writeFileAtomicRaw(file, content) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const data = Buffer.isBuffer(content) ? content : toBufferContent(content);
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * 写入数据文件：
 * - file 位于数据目录内 → 写入 SQLite（kv 文档 / session_logs 表），不再生成 JSON 文件；
 * - 其他路径（.env.local、临时目录等）→ 原子写真实文件（临时文件 + rename）。
 */
export function writeFileAtomic(file, content) {
  const key = dataKey(file);
  if (key) {
    const text = toBufferContent(content);
    const logId = sessionLogIdFromKey(key);
    if (logId) setSessionLog(logId, text, false);
    else setDocument(key, text);
    return;
  }
  writeFileAtomicRaw(file, content);
}

/** 读取 JSON 数据文件：数据目录内读 SQLite，目录外读真实文件；失败返回 fallback */
export function readJsonFile(file, fallback) {
  const key = dataKey(file);
  let text = null;
  if (key) {
    const logId = sessionLogIdFromKey(key);
    if (logId) {
      const rec = getSessionLog(logId);
      text = rec ? rec.output : null;
    } else {
      text = getDocument(key);
    }
  } else {
    try {
      if (!fs.existsSync(file)) return fallback;
      text = fs.readFileSync(file, "utf8");
    } catch {
      return fallback;
    }
  }
  if (text === null || text === undefined) return fallback;
  try {
    if (!String(text).trim()) return fallback;
    return JSON.parse(String(text));
  } catch {
    return fallback;
  }
}
