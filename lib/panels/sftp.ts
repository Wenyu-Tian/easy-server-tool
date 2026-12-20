/**
 * SFTP 服务端工具（Worker B）：连接 + 错误翻译 + 路径规范化 + 递归遍历。
 * 复用 Worker A 的 SSH 连接工厂（@/lib/ssh）与主机存储（@/lib/db）。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { withSsh, describeSshError } from "@/lib/ssh";
import type { SFTPWrapper, Stats, FileEntryWithStats } from "ssh2";

export class FilesApiError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "FilesApiError";
    this.status = status;
  }
}

/** 把 ssh2 / SFTP 错误翻译为友好中文 */
export function describeSftpError(err: unknown): { message: string; status: number } {
  const e = err as { message?: string; code?: number | string; level?: string } | null;
  if (err instanceof FilesApiError) return { message: err.message, status: err.status };
  const code = e?.code;
  const msg = String(e?.message || "");
  if (code === 2 || /No such file|ENOENT/i.test(msg)) return { message: "文件或目录不存在", status: 404 };
  if (code === 3 || /Permission denied|EACCES/i.test(msg)) return { message: "权限不足：无法访问该路径", status: 403 };
  if (code === 4 && /failure/i.test(msg)) return { message: "远端操作失败（可能是目标已存在、目录非空或文件系统不支持）", status: 409 };
  if (code === 8 || /unsupported/i.test(msg)) return { message: "远端 SFTP 服务器不支持该操作", status: 501 };
  if (/HOST_NOT_FOUND|主机不存在/.test(`${code} ${msg}`)) return { message: "主机不存在", status: 404 };
  const friendly = describeSshError(err);
  return { message: friendly || msg || "SFTP 操作失败", status: 502 };
}

/** 规范化远端 POSIX 路径（防止空字节、反斜杠、重复斜杠、.. 等异常） */
export function normalizeRemotePath(input: unknown, fallback = "/"): string {
  let raw = typeof input === "string" ? input : "";
  if (raw.includes("\0")) throw new FilesApiError("路径包含非法字符", 400);
  raw = raw.replace(/\\/g, "/").trim();
  if (!raw) raw = fallback;
  if (raw.length > 4096) throw new FilesApiError("路径过长", 400);
  if (!raw.startsWith("/")) raw = `/${raw}`;
  const parts: string[] = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return "/" + parts.join("/");
}

/** 校验单个文件名（新建、重命名时使用） */
export function validateName(name: unknown): string {
  if (typeof name !== "string") throw new FilesApiError("名称不能为空", 400);
  const value = name.trim();
  if (!value) throw new FilesApiError("名称不能为空", 400);
  if (value === "." || value === "..") throw new FilesApiError("名称不能为 . 或 ..", 400);
  if (/[\/\0\\]/.test(value)) throw new FilesApiError("名称不能包含斜杠或反斜杠", 400);
  if (Buffer.byteLength(value) > 255) throw new FilesApiError("名称过长（最多 255 字节）", 400);
  return value;
}

export function joinRemote(dir: string, name: string): string {
  return dir === "/" ? `/${name}` : `${dir.replace(/\/+$/, "")}/${name}`;
}

export function parentRemote(p: string): string {
  if (!p || p === "/") return "/";
  const idx = p.replace(/\/+$/, "").lastIndexOf("/");
  return idx <= 0 ? "/" : p.slice(0, idx);
}

/** 在一次性 SSH 连接上打开 SFTP 子系统并执行回调；回调结束后自动关闭 */
export async function withSftp<T>(hostId: string, fn: (sftp: SFTPWrapper) => Promise<T>, timeoutMs = 15000): Promise<T> {
  if (!hostId || typeof hostId !== "string") throw new FilesApiError("缺少 hostId 参数", 400);
  try {
    return await withSsh(
      hostId,
      (client) =>
        new Promise<T>((resolve, reject) => {
          const timer = setTimeout(() => reject(new FilesApiError("打开 SFTP 子系统超时", 504)), timeoutMs);
          client.sftp((err, sftp) => {
            clearTimeout(timer);
            if (err) return reject(new FilesApiError(`无法启动 SFTP 子系统：${describeSshError(err)}`, 502));
            sftp.on("error", () => {});
            Promise.resolve()
              .then(() => fn(sftp))
              .then(resolve, reject);
          });
        }),
      timeoutMs,
    );
  } catch (err) {
    const { message, status } = describeSftpError(err);
    throw new FilesApiError(message, status);
  }
}

export function sftpCall<T>(sftp: SFTPWrapper, method: string, ...args: unknown[]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const fn = (sftp as unknown as Record<string, (...a: unknown[]) => void>)[method];
    if (typeof fn !== "function") return reject(new FilesApiError(`SFTP 不支持 ${method}`, 501));
    fn.call(sftp, ...args, (err: unknown, result: T) => (err ? reject(err) : resolve(result)));
  });
}

export function sftpStat(sftp: SFTPWrapper, p: string): Promise<Stats> {
  return new Promise((resolve, reject) => sftp.stat(p, (err, st) => (err ? reject(err) : resolve(st))));
}

export function sftpLstat(sftp: SFTPWrapper, p: string): Promise<Stats> {
  return new Promise((resolve, reject) => sftp.lstat(p, (err, st) => (err ? reject(err) : resolve(st))));
}

export function sftpReadlink(sftp: SFTPWrapper, p: string): Promise<string> {
  return new Promise((resolve, reject) => sftp.readlink(p, (err, target) => (err ? reject(err) : resolve(target))));
}

export function sftpReaddir(sftp: SFTPWrapper, p: string): Promise<FileEntryWithStats[]> {
  return new Promise((resolve, reject) => sftp.readdir(p, (err, list) => (err ? reject(err) : resolve(list))));
}

export interface RemoteEntry {
  name: string;
  path: string;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  mtime: number;
  mode: number;
  permissions: string;
  isHidden: boolean;
  target?: string;
}

export function modeToPermissions(mode: number, type: RemoteEntry["type"]): string {
  const chars = "rwxrwxrwx";
  let out = type === "dir" ? "d" : type === "symlink" ? "l" : "-";
  for (let i = 0; i < 9; i++) out += mode & (1 << (8 - i)) ? chars[i] : "-";
  return out;
}

/** 安全删除目录树（不跟随符号链接） */
export async function removeRemoteTree(sftp: SFTPWrapper, target: string): Promise<void> {
  if (target === "/") throw new FilesApiError("禁止删除根目录", 400);
  let st: Stats;
  try {
    st = await sftpLstat(sftp, target);
  } catch (err) {
    const code = (err as { code?: number }).code;
    if (code === 2) return; // 已不存在视为成功
    throw err;
  }
  if (!st.isDirectory()) {
    await sftpCall<void>(sftp, "unlink", target);
    return;
  }
  const list = await sftpReaddir(sftp, target);
  for (const item of list) {
    if (item.filename === "." || item.filename === "..") continue;
    await removeRemoteTree(sftp, joinRemote(target, item.filename));
  }
  await sftpCall<void>(sftp, "rmdir", target);
}

/** 递归收集目录下的所有文件条目（用于 zip 打包） */
export interface ArchiveItem {
  /** 压缩包内相对路径（POSIX） */
  name: string;
  /** 远端绝对路径 */
  remotePath: string;
  type: "file" | "dir" | "symlink";
  size: number;
  mtime: number;
}

export async function collectTree(
  sftp: SFTPWrapper,
  remotePath: string,
  baseName: string,
  opts: { maxEntries?: number; maxDepth?: number } = {},
): Promise<ArchiveItem[]> {
  const maxEntries = opts.maxEntries ?? 5000;
  const maxDepth = opts.maxDepth ?? 20;
  const items: ArchiveItem[] = [];
  async function walk(abs: string, rel: string, depth: number) {
    if (items.length >= maxEntries) throw new FilesApiError(`目录文件数超过 ${maxEntries} 个，无法打包`, 413);
    if (depth > maxDepth) throw new FilesApiError("目录层级过深，无法打包", 400);
    const st = await sftpLstat(sftp, abs);
    const mtime = Math.floor((st.mtime || 0) * 1000);
    if (st.isSymbolicLink()) {
      items.push({ name: rel, remotePath: abs, type: "symlink", size: 0, mtime });
      return;
    }
    if (st.isDirectory()) {
      items.push({ name: `${rel}/`, remotePath: abs, type: "dir", size: 0, mtime });
      const list = await sftpReaddir(sftp, abs);
      list.sort((a, b) => a.filename.localeCompare(b.filename));
      for (const item of list) {
        if (item.filename === "." || item.filename === "..") continue;
        await walk(joinRemote(abs, item.filename), `${rel}/${item.filename}`, depth + 1);
      }
      return;
    }
    if (st.isFile()) {
      items.push({ name: rel, remotePath: abs, type: "file", size: st.size || 0, mtime });
    }
  }
  await walk(remotePath, baseName, 0);
  return items;
}

/* --------------------------- 本地临时下载/流式工具 --------------------------- */

const TMP_ROOT_KEY = "__nebula_sftp_tmp__";
export function tempWorkDir(prefix = "nebula-sftp-"): string {
  const g = globalThis as unknown as Record<string, string | undefined>;
  if (!g[TMP_ROOT_KEY] || !fs.existsSync(g[TMP_ROOT_KEY])) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    g[TMP_ROOT_KEY] = dir;
    const cleanup = () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    };
    process.once("exit", cleanup);
  }
  fs.mkdirSync(g[TMP_ROOT_KEY], { recursive: true });
  return g[TMP_ROOT_KEY];
}

/** 异步迭代 Node 可读流 */
export async function* iterateStream<T = Buffer>(stream: NodeJS.ReadableStream): AsyncGenerator<T> {
  for await (const chunk of stream) yield chunk as T;
}
