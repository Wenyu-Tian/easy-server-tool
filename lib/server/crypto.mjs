// @ts-check
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ROOT, ensureDir } from "./paths.mjs";
import { getMeta, setMeta } from "./sqlite.mjs";

const PREFIX = "enc:v1:";
let cachedKey = null;

function parseKey(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, "hex");
  try {
    const buf = Buffer.from(value, "base64");
    if (buf.length === 32) return buf;
  } catch {
    /* ignore */
  }
  // 任意字符串：用 SHA-256 派生 32 字节密钥
  return crypto.createHash("sha256").update(value).digest();
}

function appendEnvLocal(keyHex) {
  const file = path.join(/*turbopackIgnore: true*/ ROOT, ".env.local");
  try {
    ensureDir(ROOT);
    let existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (existing && !existing.endsWith("\n")) existing += "\n";
    if (!/^CONSOLE_ENCRYPTION_KEY=/m.test(existing)) {
      existing += `# 自动生成的加密主密钥（AES-256-GCM），请妥善备份，丢失后已保存的凭据无法解密\nCONSOLE_ENCRYPTION_KEY=${keyHex}\n`;
      fs.writeFileSync(file, existing, { mode: 0o600 });
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* 只读文件系统时退化为仅进程内使用 */
  }
}

/**
 * 获取（或首次自动生成）32 字节主密钥。
 * 优先级：进程环境变量 / .env.local 中的 CONSOLE_ENCRYPTION_KEY → SQLite meta 表 → 自动生成。
 * 自动生成的密钥同时备份到 SQLite（meta.encryption_key）与 .env.local（若根目录可写），
 * 因此桌面端打包后根目录只读时也能在 DATA_DIR 的 nebula.db 中持久保存。
 */
export function getEncryptionKey() {
  if (cachedKey) return cachedKey;
  let raw = process.env.CONSOLE_ENCRYPTION_KEY;
  if (!raw) {
    try {
      raw = getMeta("encryption_key") || "";
    } catch {
      raw = "";
    }
  }
  if (raw) {
    try {
      if (!getMeta("encryption_key")) setMeta("encryption_key", raw);
    } catch {
      /* ignore */
    }
  }
  if (!raw) {
    const fresh = crypto.randomBytes(32).toString("hex");
    appendEnvLocal(fresh);
    try {
      setMeta("encryption_key", fresh);
    } catch {
      /* ignore */
    }
    process.env.CONSOLE_ENCRYPTION_KEY = fresh;
    raw = fresh;
  }
  const key = parseKey(raw);
  if (!key) throw new Error("CONSOLE_ENCRYPTION_KEY 无效");
  cachedKey = key;
  return key;
}

/** 重置缓存（测试用） */
export function resetEncryptionKeyCache() {
  cachedKey = null;
}

/** AES-256-GCM 加密，返回 "enc:v1:<iv>:<tag>:<ciphertext>" */
export function encryptSecret(plain) {
  if (plain === undefined || plain === null || plain === "") return "";
  const text = String(plain);
  if (text.startsWith(PREFIX)) return text; // 已加密则不再二次加密
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

/** 解密；非密文原样返回；密文损坏或密钥不匹配时抛错 */
export function decryptSecret(payload) {
  if (payload === undefined || payload === null || payload === "") return "";
  const text = String(payload);
  if (!text.startsWith(PREFIX)) return text;
  const parts = text.slice(PREFIX.length).split(":");
  if (parts.length !== 3) throw new Error("密文格式无效");
  const [ivB64, tagB64, dataB64] = parts;
  const key = getEncryptionKey();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  try {
    return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("凭据解密失败：主密钥不匹配或密文已损坏");
  }
}

export function isEncrypted(value) {
  return typeof value === "string" && value.startsWith(PREFIX);
}
