// @ts-nocheck
/**
 * 远程主机 SFTP 工具（网盘模块自用，复用 Worker A 的 SSH 连接工厂 lib/server/ssh.mjs）。
 */
import { withSsh, describeSshError } from "../server/ssh.mjs";
import { getHostPublic } from "../server/store.mjs";
import { StorageError, describeRemoteError } from "./common.mjs";

/** 规范化远程 POSIX 路径 */
export function normalizeRemotePath(input, fallback = "/") {
  let raw = typeof input === "string" ? input : "";
  if (raw.includes("\0")) throw new StorageError("路径包含非法字符", 400);
  raw = raw.replace(/\\/g, "/").trim();
  if (!raw) raw = fallback;
  if (raw.length > 4096) throw new StorageError("路径过长", 400);
  if (!raw.startsWith("/")) raw = `/${raw}`;
  const parts = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return "/" + parts.join("/");
}

export function joinRemote(dir, name) {
  if (!dir || dir === "/") return `/${name}`;
  return `${dir.replace(/\/+$/, "")}/${name}`;
}

export function parentRemote(p) {
  if (!p || p === "/") return "/";
  const idx = p.replace(/\/+$/, "").lastIndexOf("/");
  return idx <= 0 ? "/" : p.slice(0, idx);
}

/** 打开 SFTP 子系统（在已连接的 ssh2 Client 上） */
export function sftpFromClient(client, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new StorageError("打开 SFTP 子系统超时", 504)), timeoutMs);
    client.sftp((err, sftp) => {
      clearTimeout(timer);
      if (err) return reject(new StorageError(`无法启动 SFTP 子系统：${describeSshError(err)}`, 502));
      sftp.on("error", () => {});
      resolve(sftp);
    });
  });
}

/** 在一次性 SSH 连接上打开 SFTP 并执行回调 */
export async function withSftp(hostId, fn, timeoutMs = 15000) {
  if (!hostId || typeof hostId !== "string") throw new StorageError("缺少 hostId 参数", 400);
  if (!getHostPublic(hostId)) throw new StorageError("主机不存在", 404);
  try {
    return await withSsh(
      hostId,
      async (client) => {
        const sftp = await sftpFromClient(client, timeoutMs);
        return await fn(sftp, client);
      },
      timeoutMs,
    );
  } catch (err) {
    if (err instanceof StorageError) throw err;
    const { message, status } = describeRemoteError(err);
    throw new StorageError(message, status);
  }
}

export function sftpCall(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    const fn = sftp[method];
    if (typeof fn !== "function") return reject(new StorageError(`远端 SFTP 不支持 ${method}`, 501));
    fn.call(sftp, ...args, (err, result) => (err ? reject(err) : resolve(result)));
  });
}

export function sftpStat(sftp, p) {
  return new Promise((resolve, reject) => sftp.stat(p, (err, st) => (err ? reject(err) : resolve(st))));
}

export function sftpLstat(sftp, p) {
  return new Promise((resolve, reject) => sftp.lstat(p, (err, st) => (err ? reject(err) : resolve(st))));
}

export function sftpReaddir(sftp, p) {
  return new Promise((resolve, reject) => sftp.readdir(p, (err, list) => (err ? reject(err) : resolve(list))));
}

/** 递归创建远程目录（已存在则忽略） */
export async function sftpMkdirp(sftp, dir) {
  const target = normalizeRemotePath(dir);
  if (target === "/") return;
  const parts = target.split("/").filter(Boolean);
  let cur = "";
  for (const part of parts) {
    cur += `/${part}`;
    try {
      const st = await sftpStat(sftp, cur);
      if (st.isDirectory()) continue;
      throw new StorageError(`远程路径不是目录：${cur}`, 409);
    } catch (err) {
      if (err instanceof StorageError) throw err;
      const code = err && typeof err === "object" ? err.code : undefined;
      if (code === 2) {
        try {
          await sftpCall(sftp, "mkdir", cur, 0o755);
        } catch (mkErr) {
          // 并发/已存在：再次 stat 确认
          try {
            const st2 = await sftpStat(sftp, cur);
            if (st2.isDirectory()) continue;
          } catch {
            /* ignore */
          }
          throw new StorageError(`创建远程目录失败：${describeSshError(mkErr)}`, 502);
        }
      } else {
        throw new StorageError(describeRemoteError(err).message, 502);
      }
    }
  }
}

/** 列出远程目录，供「远程路径浏览」对话框使用 */
export async function listRemoteDir(hostId, pathInput) {
  const host = getHostPublic(hostId);
  if (!host) throw new StorageError("主机不存在", 404);
  const path = normalizeRemotePath(pathInput || "/", "/");
  return await withSftp(hostId, async (sftp) => {
    let home;
    try {
      home = await new Promise((resolve, reject) => sftp.realpath(".", (err, p) => (err ? reject(err) : resolve(p))));
    } catch {
      home = undefined;
    }
    let list;
    try {
      list = await sftpReaddir(sftp, path);
    } catch (err) {
      throw new StorageError(describeRemoteError(err).message, describeRemoteError(err).status);
    }
    const entries = [];
    for (const item of list) {
      if (item.filename === "." || item.filename === "..") continue;
      const attrs = item.attrs || {};
      const mode = attrs.mode || 0;
      const isDir = (mode & 0o170000) === 0o040000 || Boolean(attrs.isDirectory?.());
      const isLink = (mode & 0o170000) === 0o120000;
      const isFile = (mode & 0o170000) === 0o100000;
      entries.push({
        name: item.filename,
        path: joinRemote(path, item.filename),
        type: isLink ? "symlink" : isDir ? "dir" : isFile ? "file" : "other",
        size: Number(attrs.size) || 0,
        mtime: Math.floor((Number(attrs.mtime) || 0) * 1000),
      });
    }
    entries.sort((a, b) => {
      const ad = a.type === "dir" ? 0 : 1;
      const bd = b.type === "dir" ? 0 : 1;
      if (ad !== bd) return ad - bd;
      return a.name.localeCompare(b.name, "zh-CN");
    });
    return {
      hostId,
      hostName: host.name,
      path,
      parent: parentRemote(path),
      home,
      entries,
    };
  });
}
