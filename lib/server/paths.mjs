// @ts-check
import fs from "node:fs";
import path from "node:path";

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

/** 数据目录（默认 <root>/data，可通过 DATA_DIR 覆盖） */
export function dataDir() {
  const dir = process.env.DATA_DIR ? path.resolve(/*turbopackIgnore: true*/ ROOT, process.env.DATA_DIR) : path.join(/*turbopackIgnore: true*/ ROOT, "data");
  ensureDir(dir);
  return dir;
}

export function dataFile(name) {
  return path.join(dataDir(), name);
}

export function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** 原子写文件：先写临时文件再 rename */
export function writeFileAtomic(file, content) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readJsonFile(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const text = fs.readFileSync(file, "utf8");
    if (!text.trim()) return fallback;
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}
