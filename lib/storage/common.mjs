// @ts-nocheck
/**
 * 网盘 / 对象存储公共工具：错误类型、错误翻译、S3 Key / 路径规范化、MIME 与 Content-Disposition。
 * 纯 Node 工具模块（无外部依赖），供 store / s3 / remote / transfer / scheduler 共用。
 */

export class StorageError extends Error {
  constructor(message, status = 400, code = undefined) {
    super(message || "对象存储操作失败");
    this.name = "StorageError";
    this.status = status;
    if (code) this.code = code;
  }
}

export function isCanceledError(err) {
  return Boolean(err && (err.code === "CANCELED" || err.name === "CanceledError" || err.name === "AbortError"));
}

/** 把 AWS SDK / 网络 / StorageError 翻译为中文 { message, status } */
export function describeStorageError(err) {
  if (err instanceof StorageError) return { message: err.message, status: err.status || 400 };
  const e = err && typeof err === "object" ? err : {};
  const name = String(e.name || "");
  const code = String(e.code || e.Code || "");
  const status = Number(e.$metadata?.httpStatusCode || 0);
  const raw = String(e.message || err || "");
  const pick = (message, st) => ({ message, status: st });

  if (name === "CanceledError" || name === "AbortError" || code === "CANCELED") return pick("任务已取消", 499);
  if (code === "ENOTFOUND" || /ENOTFOUND|getaddrinfo/i.test(raw)) return pick("无法解析 Endpoint 域名，请检查 Endpoint 地址", 502);
  if (code === "ECONNREFUSED" || /ECONNREFUSED/i.test(raw)) return pick("连接被拒绝：Endpoint 端口未开放或服务未启动", 502);
  if (code === "ETIMEDOUT" || name === "TimeoutError" || /timed out|timeout/i.test(raw)) return pick("连接超时：Endpoint 无响应", 504);
  if (code === "ECONNRESET" || code === "EPIPE" || /ECONNRESET|socket hang up/i.test(raw)) return pick("连接被远端重置，请稍后重试", 502);
  if (name === "InvalidAccessKeyId" || code === "InvalidAccessKeyId") return pick("Access Key ID 无效，请检查凭据", 400);
  if (name === "SignatureDoesNotMatch" || code === "SignatureDoesNotMatch") return pick("签名校验失败：Secret Access Key 或 Region 配置不正确", 400);
  if (name === "AccessDenied" || code === "AccessDenied" || name === "AllAccessDisabled") return pick("访问被拒绝：请检查该凭据的 Bucket 权限", 403);
  if (name === "NoSuchBucket" || name === "InvalidBucketName" || (code === "NoSuchBucket")) {
    if (name === "InvalidBucketName") return pick("Bucket 名称不符合规范", 400);
    return pick("Bucket 不存在或无权限访问", 404);
  }
  if (name === "NoSuchKey" || code === "NoSuchKey") return pick("对象不存在", 404);
  if (name === "NotFound" || status === 404) return pick("Bucket 或对象不存在（也可能无权访问）", 404);
  if (name === "AuthorizationHeaderMalformed" || name === "PermanentRedirect" || code === "PermanentRedirect") {
    return pick("Endpoint 或 Region 配置不匹配，请检查连接配置", 400);
  }
  if (name === "RequestTimeTooSkewed") return pick("本机时间与存储服务时间偏差过大，请校准系统时间", 400);
  if (name === "EntityTooLarge") return pick("文件过大，超出存储服务限制", 413);
  if (name === "InvalidRequest" || name === "InvalidArgument") return pick(raw || "请求参数无效", 400);
  if (name === "NotImplemented") return pick("当前对象存储服务不支持该操作", 501);
  if (status >= 500) return pick(raw ? `对象存储服务异常：${raw}` : "对象存储服务异常", 502);
  if (status >= 400) return pick(raw || "对象存储操作失败", status);
  return pick(raw || "对象存储操作失败", 502);
}

/** 把 SFTP / SSH 错误翻译为中文 { message, status } */
export function describeRemoteError(err) {
  if (err instanceof StorageError) return { message: err.message, status: err.status || 400 };
  const e = err && typeof err === "object" ? err : {};
  const code = e.code;
  const msg = String(e.message || err || "");
  if (code === 2 || /No such file|ENOENT/i.test(msg)) return { message: "远程路径不存在", status: 404 };
  if (code === 3 || /Permission denied|EACCES/i.test(msg)) return { message: "权限不足：无法访问远程路径", status: 403 };
  if (/HOST_NOT_FOUND|主机不存在/.test(`${code} ${msg}`)) return { message: "主机不存在", status: 404 };
  if (/连接被拒绝|ECONNREFUSED/.test(msg)) return { message: "SSH 连接被拒绝：目标主机端口未开放", status: 502 };
  if (/认证失败/.test(msg)) return { message: msg, status: 502 };
  return { message: msg || "远程操作失败", status: 502 };
}

/** 规范化对象存储前缀：去掉首尾斜杠与重复斜杠，禁止 .. 段 */
export function normalizeS3Prefix(input) {
  let raw = typeof input === "string" ? input : input === undefined || input === null ? "" : String(input);
  if (raw.includes("\0")) throw new StorageError("前缀包含非法字符", 400);
  raw = raw.replace(/\\/g, "/").trim();
  if (raw.length > 1024) throw new StorageError("前缀过长", 400);
  const parts = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") throw new StorageError("前缀不能包含 ..", 400);
    parts.push(seg);
  }
  return parts.join("/");
}

/** 拼接 S3 前缀与相对路径（前缀为空时直接返回相对路径） */
export function joinS3Key(prefix, rel) {
  const p = normalizeS3Prefix(prefix);
  const r = String(rel || "").replace(/^\/+/, "");
  if (!p) return r;
  if (!r) return p;
  return `${p}/${r}`;
}

export function s3Basename(key) {
  const clean = String(key || "").replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx < 0 ? clean : clean.slice(idx + 1);
}

/** 校验并清理上传文件名（去掉路径部分，拒绝空名称） */
export function sanitizeFilename(name) {
  let raw = typeof name === "string" ? name.replace(/\\/g, "/") : "";
  const base = raw.split("/").filter(Boolean).pop() || "";
  const clean = base.replace(/[\0\r\n]/g, "").trim();
  if (!clean || clean === "." || clean === "..") throw new StorageError("文件名无效", 400);
  if (Buffer.byteLength(clean) > 255) throw new StorageError("文件名过长（最多 255 字节）", 400);
  return clean;
}

/** 校验新建文件夹 / 重命名的名称 */
export function validateObjectName(name) {
  if (typeof name !== "string") throw new StorageError("名称不能为空", 400);
  const value = name.trim();
  if (!value) throw new StorageError("名称不能为空", 400);
  if (value === "." || value === "..") throw new StorageError("名称不能为 . 或 ..", 400);
  if (/[\/\0\\]/.test(value)) throw new StorageError("名称不能包含斜杠或反斜杠", 400);
  if (Buffer.byteLength(value) > 255) throw new StorageError("名称过长（最多 255 字节）", 400);
  return value;
}

export function formatBytesShort(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[i]}`;
}

/** RFC 5987 / Content-Disposition 编码（中文文件名安全） */
export function contentDisposition(filename, disposition = "attachment") {
  const base = String(filename || "download").replace(/^.*[\\/]/, "") || "download";
  const fallback = base.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "download";
  const encoded = encodeURIComponent(base).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

const MIME = {
  txt: "text/plain; charset=utf-8",
  log: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  json: "application/json; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  ts: "text/plain; charset=utf-8",
  css: "text/css; charset=utf-8",
  html: "text/html; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  yml: "text/plain; charset=utf-8",
  yaml: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  sh: "text/x-shellscript; charset=utf-8",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  mp4: "video/mp4",
  mp3: "audio/mpeg",
  wasm: "application/wasm",
};

export function guessMime(filename) {
  const ext = String(filename || "").toLowerCase().split(".").pop() || "";
  return MIME[ext] || "application/octet-stream";
}

export function nowIso() {
  return new Date().toISOString();
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
