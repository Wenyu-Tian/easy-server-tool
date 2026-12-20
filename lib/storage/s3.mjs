// @ts-nocheck
/**
 * S3 兼容对象存储操作封装（AWS S3 / Cloudflare R2 / MinIO / 阿里云 OSS / 腾讯云 COS / 其他 S3 兼容端点）。
 * 所有函数接受「含明文 secretAccessKey」的连接配置对象（由 store.getConnectionCredentials 提供）。
 */
import * as s3Ns from "@aws-sdk/client-s3";
import * as libStorageNs from "@aws-sdk/lib-storage";
import * as presignerNs from "@aws-sdk/s3-request-presigner";
import { StorageError, describeStorageError, normalizeS3Prefix, s3Basename, contentDisposition, guessMime } from "./common.mjs";

// 兼容两种模块解析：Node 原生 ESM（CJS 入口 → default）与 Turbopack/ESM 入口（命名导出）
function unwrapNs(ns) {
  if (!ns) return {};
  const keys = Object.keys(ns).filter((k) => k !== "default" && k !== "__esModule");
  if (keys.length > 0) return ns;
  return ns.default && typeof ns.default === "object" ? ns.default : ns;
}
const s3Pkg = unwrapNs(s3Ns);
const libStoragePkg = unwrapNs(libStorageNs);
const presignerPkg = unwrapNs(presignerNs);

const {
  S3Client,
  HeadBucketCommand,
  ListBucketsCommand,
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  CopyObjectCommand,
  HeadObjectCommand,
} = s3Pkg;
const Upload = libStoragePkg.Upload || libStorageNs.Upload;
const getSignedUrl = presignerPkg.getSignedUrl || presignerNs.getSignedUrl;

export function resolveEndpoint(conn) {
  const ep = String(conn.endpoint || "").trim();
  if (ep) return ep;
  if (conn.provider === "aws") {
    const region = conn.region || "us-east-1";
    return `https://s3.${region}.amazonaws.com`;
  }
  return "";
}

export function createS3Client(conn) {
  const endpoint = resolveEndpoint(conn);
  if (!endpoint) throw new StorageError("Endpoint 不能为空，请检查连接配置", 400);
  if (!conn.accessKeyId || !conn.secretAccessKey) throw new StorageError("缺少 Access Key ID 或 Secret Access Key", 400);
  const cfg = {
    region: conn.region || "us-east-1",
    forcePathStyle: Boolean(conn.forcePathStyle),
    credentials: { accessKeyId: conn.accessKeyId, secretAccessKey: conn.secretAccessKey },
    // 与 MinIO / R2 / s3rver 等第三方 S3 实现保持最大兼容
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    maxAttempts: 2,
  };
  if (endpoint) cfg.endpoint = endpoint;
  return new S3Client(cfg);
}

function destroyClient(client) {
  try {
    client?.destroy?.();
  } catch {
    /* ignore */
  }
}

function wantBucket(conn, bucket) {
  const b = String(bucket === undefined || bucket === null || bucket === "" ? conn.bucket || "" : bucket).trim();
  if (!b) throw new StorageError("尚未指定 Bucket：请在连接配置中填写默认 Bucket，或在页面顶部选择 Bucket", 400);
  return b;
}

/** 测试连通性：优先 HeadBucket（指定了 Bucket），否则 ListBuckets；尽力返回可见 Bucket 列表 */
export async function testS3Connection(conn) {
  const started = Date.now();
  let client;
  try {
    client = createS3Client(conn);
  } catch (err) {
    const { message } = describeStorageError(err);
    return { ok: false, latencyMs: Date.now() - started, error: message };
  }
  try {
    let buckets;
    if (conn.bucket) {
      await client.send(new HeadBucketCommand({ Bucket: conn.bucket }));
    } else {
      const r = await client.send(new ListBucketsCommand({}));
      buckets = (r.Buckets || []).map((b) => b.Name).filter(Boolean);
    }
    if (!buckets) {
      try {
        const r = await client.send(new ListBucketsCommand({}));
        buckets = (r.Buckets || []).map((b) => b.Name).filter(Boolean);
      } catch {
        /* 某些服务商（如 R2 受限令牌 / OSS）不允许 ListBuckets，忽略 */
      }
    }
    return { ok: true, latencyMs: Date.now() - started, buckets };
  } catch (err) {
    let message = describeStorageError(err).message;
    if (conn.bucket && /Bucket 或对象不存在/.test(message)) {
      message = `Bucket「${conn.bucket}」不存在或无权限访问`;
    }
    return { ok: false, latencyMs: Date.now() - started, error: message };
  } finally {
    destroyClient(client);
  }
}

/** 列出可见 Bucket；不允许 ListBuckets 时降级为仅返回默认 Bucket */
export async function listBuckets(conn) {
  const client = createS3Client(conn);
  try {
    const r = await client.send(new ListBucketsCommand({}));
    const buckets = (r.Buckets || []).map((b) => b.Name).filter(Boolean).sort((a, b) => a.localeCompare(b));
    return { buckets, canList: true };
  } catch (err) {
    const name = String(err?.name || err?.Code || "");
    if (name === "AccessDenied" || name === "NotImplemented" || name === "MethodNotAllowed" || name === "AllAccessDisabled") {
      return { buckets: conn.bucket ? [conn.bucket] : [], canList: false };
    }
    throw err;
  } finally {
    destroyClient(client);
  }
}

function folderNameFromPrefix(prefix, basePrefix) {
  const rel = String(prefix || "").slice(String(basePrefix || "").length).replace(/\/+$/, "");
  const idx = rel.lastIndexOf("/");
  return idx >= 0 ? rel.slice(idx + 1) : rel || prefix;
}

/** 浏览 Bucket：用 Delimiter 模拟目录 */
export async function browseBucket(conn, opts = {}) {
  const bucket = wantBucket(conn, opts.bucket);
  const delimiter = opts.delimiter === "" ? "" : "/";
  let prefix = String(opts.prefix === undefined || opts.prefix === null ? "" : opts.prefix).replace(/^\/+/, "");
  if (prefix.includes("\0")) throw new StorageError("前缀包含非法字符", 400);
  if (delimiter === "/" && prefix) {
    prefix = prefix.replace(/\/+$/, "") + "/";
  }
  const maxKeys = Math.max(1, Math.min(Number(opts.maxKeys) || 200, 1000));
  const client = createS3Client(conn);
  try {
    const res = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix || undefined,
        Delimiter: delimiter || undefined,
        ContinuationToken: opts.continuationToken || undefined,
        MaxKeys: maxKeys,
      }),
    );
    const folders = (res.CommonPrefixes || [])
      .map((p) => p.Prefix)
      .filter(Boolean)
      .map((p) => ({ prefix: p, name: folderNameFromPrefix(p, prefix) }));
    const objects = (res.Contents || [])
      .filter((o) => o.Key && o.Key !== prefix)
      .filter((o) => {
        if (delimiter !== "/") return true;
        // 理论上 Delimiter='/' 不会返回嵌套 key，这里兜底过滤
        const rel = o.Key.slice(prefix.length);
        return rel && !rel.includes("/");
      })
      .map((o) => ({
        key: o.Key,
        name: delimiter === "/" ? o.Key.slice(prefix.length) : s3Basename(o.Key),
        size: Number(o.Size) || 0,
        lastModified: o.LastModified ? new Date(o.LastModified).toISOString() : undefined,
        etag: o.ETag ? String(o.ETag).replace(/^"|"$/g, "") : undefined,
        storageClass: o.StorageClass || undefined,
      }));
    return {
      bucket,
      prefix,
      folders,
      objects,
      nextToken: res.IsTruncated ? res.NextContinuationToken : undefined,
      truncated: Boolean(res.IsTruncated),
    };
  } finally {
    destroyClient(client);
  }
}

/** 列出前缀下的全部对象（不分隔符，分页拉全） */
export async function listAllObjects(conn, bucket, prefix = "") {
  const client = createS3Client(conn);
  try {
    const out = [];
    let token;
    let guard = 0;
    do {
      const res = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix || undefined,
          ContinuationToken: token,
          MaxKeys: 1000,
        }),
      );
      for (const o of res.Contents || []) {
        if (!o.Key) continue;
        out.push({
          key: o.Key,
          size: Number(o.Size) || 0,
          lastModified: o.LastModified ? new Date(o.LastModified).toISOString() : undefined,
          etag: o.ETag ? String(o.ETag).replace(/^"|"$/g, "") : undefined,
        });
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
      guard += 1;
      if (guard > 10000) throw new StorageError("对象数量过多，已中止列举", 413);
    } while (token);
    return out;
  } finally {
    destroyClient(client);
  }
}

/** 用 0 字节对象 key（以 / 结尾）表示文件夹 */
export async function putFolderMarker(conn, bucket, key) {
  const client = createS3Client(conn);
  try {
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: "" }));
    return { key };
  } finally {
    destroyClient(client);
  }
}

/** 删除对象；recursive=true 时，以 / 结尾的 key 视为文件夹前缀并递归删除其下全部对象 */
export async function deleteObjects(conn, bucket, keys, opts = {}) {
  const recursive = Boolean(opts.recursive);
  const inputKeys = (Array.isArray(keys) ? keys : []).map((k) => String(k || "").trim()).filter(Boolean);
  if (!inputKeys.length) throw new StorageError("缺少要删除的对象 key", 400);
  if (inputKeys.length > 5000) throw new StorageError("单次删除的对象数量过多", 400);
  const client = createS3Client(conn);
  try {
    const expanded = new Set();
    const folderKeys = [];
    for (const key of inputKeys) {
      if (recursive && key.endsWith("/")) {
        folderKeys.push(key);
        const children = await listAllObjects(conn, bucket, key);
        for (const child of children) expanded.add(child.key);
        // 即使没有任何子对象也把标记本身加入（删除不存在的 key 对 S3 是幂等的）
        expanded.add(key);
      } else {
        expanded.add(key);
      }
    }
    const all = Array.from(expanded);
    let deleted = 0;
    for (let i = 0; i < all.length; i += 1000) {
      const batch = all.slice(i, i + 1000);
      try {
        const res = await client.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
          }),
        );
        const errs = res.Errors || [];
        if (errs.length) {
          const first = errs[0];
          throw new StorageError(`部分对象删除失败：${first.Message || first.Code || first.Key || "未知错误"}`, 502);
        }
        deleted += batch.length;
      } catch (err) {
        const name = String(err?.name || err?.Code || "");
        if (name === "NotImplemented" || name === "MethodNotAllowed") {
          for (const Key of batch) {
            await client.send(new DeleteObjectCommand({ Bucket: bucket, Key }));
            deleted += 1;
          }
        } else {
          throw err;
        }
      }
    }
    return { deleted, keys: inputKeys, expandedKeys: all.length, folders: folderKeys };
  } finally {
    destroyClient(client);
  }
}

function encodeCopySource(bucket, key) {
  const encodedKey = String(key)
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return `${encodeURIComponent(bucket)}/${encodedKey}`;
}

export async function headObject(conn, bucket, key) {
  const client = createS3Client(conn);
  try {
    const res = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return {
      key,
      size: Number(res.ContentLength) || 0,
      etag: res.ETag ? String(res.ETag).replace(/^"|"$/g, "") : undefined,
      lastModified: res.LastModified ? new Date(res.LastModified).toISOString() : undefined,
      contentType: res.ContentType || undefined,
    };
  } finally {
    destroyClient(client);
  }
}

/** 重命名单个对象（CopyObject + DeleteObject） */
export async function renameSingleObject(conn, bucket, fromKey, toKey) {
  if (fromKey === toKey) throw new StorageError("新名称与原名称相同", 400);
  const client = createS3Client(conn);
  try {
    await client.send(
      new CopyObjectCommand({
        Bucket: bucket,
        Key: toKey,
        CopySource: encodeCopySource(bucket, fromKey),
      }),
    );
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: fromKey }));
    return { fromKey, toKey, copied: 1 };
  } finally {
    destroyClient(client);
  }
}

/** 重命名对象或文件夹前缀（Copy + Delete；文件夹递归批量处理） */
export async function renameObject(conn, bucket, fromKeyRaw, toKeyRaw) {
  const fromKey = String(fromKeyRaw || "").replace(/^\/+/, "");
  const toKey = String(toKeyRaw || "").replace(/^\/+/, "");
  if (!fromKey || !toKey) throw new StorageError("源 key 与目标 key 不能为空", 400);
  if (fromKey === toKey) throw new StorageError("新名称与原名称相同", 400);
  if (fromKey.length > 1024 || toKey.length > 1024) throw new StorageError("路径过长", 400);
  if (!fromKey.endsWith("/")) {
    return await renameSingleObject(conn, bucket, fromKey, toKey);
  }
  // 文件夹重命名
  if (!toKey.endsWith("/")) throw new StorageError("文件夹目标路径必须以 / 结尾", 400);
  if (toKey.startsWith(fromKey)) throw new StorageError("不能将文件夹移动到自身内部", 400);
  const objects = await listAllObjects(conn, bucket, fromKey);
  if (!objects.length) throw new StorageError("源文件夹不存在或为空", 404);
  const client = createS3Client(conn);
  const jobs = objects.map((o) => {
    const suffix = o.key.slice(fromKey.length);
    return { src: o.key, dst: toKey + suffix, isMarker: o.key.endsWith("/") };
  });
  const hadMarker = objects.some((o) => o.key === fromKey);
  try {
    // 并发 4 个拷贝
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const idx = cursor++;
        if (idx >= jobs.length) return;
        const job = jobs[idx];
        if (job.isMarker) {
          await client.send(new PutObjectCommand({ Bucket: bucket, Key: job.dst, Body: "" }));
        } else {
          await client.send(
            new CopyObjectCommand({
              Bucket: bucket,
              Key: job.dst,
              CopySource: encodeCopySource(bucket, job.src),
            }),
          );
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, () => worker()));
    if (!hadMarker) {
      // 源文件夹没有占位标记时，也补一个目标标记保持可见
      try {
        await client.send(new PutObjectCommand({ Bucket: bucket, Key: toKey, Body: "" }));
      } catch {
        /* ignore */
      }
    }
    const oldKeys = objects.map((o) => o.key);
    for (let i = 0; i < oldKeys.length; i += 1000) {
      const batch = oldKeys.slice(i, i + 1000);
      try {
        await client.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
          }),
        );
      } catch (err) {
        const name = String(err?.name || "");
        if (name === "NotImplemented" || name === "MethodNotAllowed") {
          for (const Key of batch) await client.send(new DeleteObjectCommand({ Bucket: bucket, Key }));
        } else {
          throw err;
        }
      }
    }
    return { fromKey, toKey, copied: jobs.length };
  } finally {
    destroyClient(client);
  }
}

/** 生成预签名 GET URL（用于分享） */
export async function presignGet(conn, opts = {}) {
  const bucket = wantBucket(conn, opts.bucket);
  const key = String(opts.key || "").replace(/^\/+/, "");
  if (!key) throw new StorageError("缺少对象 key", 400);
  const expiresSec = Math.max(60, Math.min(Number(opts.expiresSec) || 3600, 604800));
  const filename = opts.filename || s3Basename(key) || "download";
  const client = createS3Client(conn);
  try {
    const params = { Bucket: bucket, Key: key };
    if (opts.download) params.ResponseContentDisposition = contentDisposition(filename, "attachment");
    const url = await getSignedUrl(client, new GetObjectCommand(params), { expiresIn: expiresSec });
    return {
      url,
      bucket,
      key,
      expiresSec,
      expiresAt: new Date(Date.now() + expiresSec * 1000).toISOString(),
    };
  } finally {
    destroyClient(client);
  }
}

/** 创建流式上传（小文件单次 PUT，大文件自动分片 Multipart，不整读入内存） */
export function createS3Upload(client, params) {
  const { bucket, key, body, contentLength, contentType, partSize = 8 * 1024 * 1024, queueSize = 2, abortController } = params;
  const uploadParams = {
    Bucket: bucket,
    Key: key,
    Body: body,
    ContentType: contentType || guessMime(key),
  };
  if (typeof contentLength === "number" && contentLength >= 0) uploadParams.ContentLength = contentLength;
  return new Upload({
    client,
    params: uploadParams,
    partSize,
    queueSize,
    leavePartsOnError: false,
    abortController,
  });
}

/** 创建 0 字节对象（用于空文件） */
export async function putEmptyObject(client, bucket, key, contentType) {
  return client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: "", ContentType: contentType || guessMime(key) }));
}

/** 获取对象元信息与可读流 */
export async function getObjectStream(client, bucket, key) {
  const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return {
    body: res.Body,
    contentLength: Number(res.ContentLength) || 0,
    contentType: res.ContentType || guessMime(key),
    etag: res.ETag ? String(res.ETag).replace(/^"|"$/g, "") : undefined,
    lastModified: res.LastModified ? new Date(res.LastModified).toISOString() : undefined,
  };
}

export { normalizeS3Prefix };
