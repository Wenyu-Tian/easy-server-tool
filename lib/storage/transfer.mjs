// @ts-nocheck
/**
 * 远程主机 ↔ 对象存储 传输引擎（后台任务 + 轮询）与定时备份执行器。
 *
 * - 任务记录持久化到 data/storage-jobs.json（最多 100 条），进度实时写入共享内存并节流落盘。
 * - 大文件全程流式：SFTP read stream → S3 Upload（自动分片）；S3 GetObject stream → SFTP write stream。
 * - 支持取消：运行中任务可中止流并清理半成品文件 / 中止分片上传。
 */
import { Transform, Readable } from "node:stream";
import {
  getConnectionCredentials,
  getHostPublic,
  createJobRecord,
  getJobRecord,
  listJobRecords,
  persistJobs,
  appendJobLog,
  getBackupRecord,
  getBackup,
  updateBackupRun,
} from "./store.mjs";
import { getHostPublic as getHostPublicRecord } from "../server/store.mjs";
import {
  StorageError,
  isCanceledError,
  describeStorageError,
  describeRemoteError,
  normalizeS3Prefix,
  joinS3Key,
  s3Basename,
  guessMime,
  formatBytesShort,
  nowIso,
} from "./common.mjs";
import {
  createS3Client,
  createS3Upload,
  putEmptyObject,
  getObjectStream,
  headObject,
  listAllObjects,
} from "./s3.mjs";
import { withSftp, sftpLstat, sftpStat, sftpReaddir, sftpMkdirp, normalizeRemotePath, joinRemote, parentRemote } from "./remote.mjs";
import { emitAudit } from "../server/auditBus.mjs";

const RUNTIME_KEY = "__nebula_storage_runtime__";
const MAX_FILES_PER_JOB = 10000;
const MAX_WALK_DEPTH = 32;
const PART_SIZE = 8 * 1024 * 1024;

function runtimeState() {
  const g = globalThis;
  if (!g[RUNTIME_KEY]) {
    g[RUNTIME_KEY] = { active: new Map(), activeBackups: new Set(), timers: new Map() };
  }
  return g[RUNTIME_KEY];
}

function canceledError() {
  return new StorageError("任务已取消", 499, "CANCELED");
}

function persistSoon(job) {
  const rt = runtimeState();
  if (rt.timers.has(job.id)) return;
  const timer = setTimeout(() => {
    rt.timers.delete(job.id);
    persistJobs();
  }, 350);
  timer.unref?.();
  rt.timers.set(job.id, timer);
}

function persistNow(job) {
  const rt = runtimeState();
  const timer = rt.timers.get(job.id);
  if (timer) {
    clearTimeout(timer);
    rt.timers.delete(job.id);
  }
  persistJobs();
}

function logLine(job, level, message) {
  appendJobLog(job, level, message);
}

export function snapshotJob(job) {
  if (!job) return null;
  return {
    ...job,
    stats: { ...(job.stats || { filesOk: 0, filesFailed: 0, bytesOk: 0 }) },
    logs: Array.isArray(job.logs) ? job.logs.map((l) => ({ ...l })) : [],
  };
}

export function listTransferJobs(limit = 20) {
  return listJobRecords(limit).map(snapshotJob);
}

export function getTransferJob(jobId) {
  return snapshotJob(getJobRecord(jobId));
}

export function activeBackupCount() {
  return runtimeState().activeBackups.size;
}

function safeAudit(event) {
  try {
    emitAudit(event);
  } catch {
    /* 审计失败不影响主流程 */
  }
}

/* ========================================================================== */
/*                           SFTP 遍历 / 流式读写                              */
/* ========================================================================== */

async function collectRemoteFiles(sftp, rootPath, runtime, job) {
  let rootStat;
  try {
    rootStat = await sftpLstat(sftp, rootPath);
    if (rootStat.isSymbolicLink()) {
      // 根路径是符号链接时跟随一次
      rootStat = await sftpStat(sftp, rootPath);
    }
  } catch (err) {
    const { message, status } = describeRemoteError(err);
    throw new StorageError(`无法访问远程路径 ${rootPath}：${message}`, status === 404 ? 404 : 502);
  }
  const items = [];
  let skippedLinks = 0;

  if (rootStat.isFile()) {
    items.push({ abs: rootPath, rel: s3Basename(rootPath), size: Number(rootStat.size) || 0 });
    return { items, skippedLinks };
  }
  if (!rootStat.isDirectory()) {
    throw new StorageError("远程路径既不是文件也不是目录", 400);
  }

  async function walk(dirAbs, relPrefix, depth) {
    if (runtime.canceled) throw canceledError();
    if (depth > MAX_WALK_DEPTH) throw new StorageError("远程目录层级过深（超过 32 层）", 400);
    let list;
    try {
      list = await sftpReaddir(sftp, dirAbs);
    } catch (err) {
      const { message } = describeRemoteError(err);
      throw new StorageError(`无法读取远程目录 ${dirAbs}：${message}`, 502);
    }
    list.sort((a, b) => a.filename.localeCompare(b.filename));
    for (const entry of list) {
      if (runtime.canceled) throw canceledError();
      const name = entry.filename;
      if (!name || name === "." || name === "..") continue;
      const attrs = entry.attrs || {};
      const mode = attrs.mode || 0;
      const typeBits = mode & 0o170000;
      const isLink = typeBits === 0o120000 || Boolean(attrs.isSymbolicLink?.());
      const isDir = typeBits === 0o040000 || Boolean(attrs.isDirectory?.());
      const isFile = typeBits === 0o100000 || Boolean(attrs.isFile?.());
      const abs = joinRemote(dirAbs, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (isLink) {
        skippedLinks += 1;
        continue;
      }
      if (isDir) {
        await walk(abs, rel, depth + 1);
        continue;
      }
      if (isFile) {
        if (items.length >= MAX_FILES_PER_JOB) {
          throw new StorageError(`文件数量超过 ${MAX_FILES_PER_JOB} 个，请拆分目录后分批传输`, 413);
        }
        items.push({ abs, rel, size: Number(attrs.size) || 0 });
      }
    }
  }

  await walk(rootPath, "", 0);
  return { items, skippedLinks };
}

async function uploadRemoteFileToS3({ sftp, client, bucket, key, remoteAbs, size, job, runtime, contentType }) {
  if (runtime.canceled) throw canceledError();
  if (size <= 0) {
    await putEmptyObject(client, bucket, key, contentType);
    return;
  }
  const source = sftp.createReadStream(remoteAbs, { autoClose: true });
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      if (runtime.canceled) return cb(canceledError());
      job.transferredBytes += chunk.length;
      persistSoon(job);
      cb(null, chunk);
    },
  });
  const onCancel = () => {
    try {
      source.destroy();
    } catch {
      /* ignore */
    }
    try {
      counter.destroy(canceledError());
    } catch {
      /* ignore */
    }
  };
  runtime.cancelFns.add(onCancel);
  const onSourceError = (err) => {
    try {
      counter.destroy(err);
    } catch {
      /* ignore */
    }
  };
  source.on("error", onSourceError);
  source.pipe(counter);
  const upload = createS3Upload(client, {
    bucket,
    key,
    body: counter,
    contentLength: size,
    contentType,
    partSize: PART_SIZE,
    queueSize: 2,
  });
  try {
    await upload.done();
  } catch (err) {
    try {
      await upload.abort();
    } catch {
      /* ignore */
    }
    try {
      source.destroy();
    } catch {
      /* ignore */
    }
    try {
      counter.destroy();
    } catch {
      /* ignore */
    }
    if (runtime.canceled || isCanceledError(err)) throw canceledError();
    throw err;
  } finally {
    runtime.cancelFns.delete(onCancel);
    source.removeListener("error", onSourceError);
    try {
      source.destroy();
    } catch {
      /* ignore */
    }
  }
}

function writeS3StreamToRemote({ sftp, destPath, body, job, runtime }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let source = body;
    if (!source || typeof source.pipe !== "function") {
      try {
        source = Readable.fromWeb(body);
      } catch (err) {
        return reject(new StorageError("无法读取对象存储返回的数据流", 502));
      }
    }
    const ws = sftp.createWriteStream(destPath, { flags: "w", mode: 0o644 });
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        if (runtime.canceled) return cb(canceledError());
        job.transferredBytes += chunk.length;
        persistSoon(job);
        cb(null, chunk);
      },
    });
    const cleanup = () => {
      runtime.cancelFns.delete(onCancel);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        source.destroy();
      } catch {
        /* ignore */
      }
      try {
        counter.destroy();
      } catch {
        /* ignore */
      }
      try {
        ws.destroy();
      } catch {
        /* ignore */
      }
      try {
        sftp.unlink(destPath, () => {});
      } catch {
        /* ignore */
      }
      reject(err);
    };
    const succeed = () => {
      if (settled) return;
      if (runtime.canceled) return fail(canceledError());
      settled = true;
      cleanup();
      resolve();
    };
    const onCancel = () => fail(canceledError());
    runtime.cancelFns.add(onCancel);
    source.on("error", fail);
    counter.on("error", fail);
    ws.on("error", fail);
    ws.on("close", () => {
      if (!settled) {
        if (runtime.canceled) fail(canceledError());
        else succeed();
      }
    });
    try {
      source.pipe(counter).pipe(ws);
    } catch (err) {
      fail(err);
    }
  });
}

/* ========================================================================== */
/*                               to-cloud                                     */
/* ========================================================================== */

async function runToCloud(job, conn, runtime) {
  const bucket = job.bucket;
  if (!bucket) throw new StorageError("连接未设置 Bucket，无法传输", 400);
  const client = createS3Client(conn);
  const basePrefix = normalizeS3Prefix(job.prefix || "");
  try {
    await withSftp(job.hostId, async (sftp) => {
      job.message = "正在扫描远程目录…";
      logLine(job, "info", `连接主机成功，扫描远程路径 ${job.remotePath}`);
      const { items, skippedLinks } = await collectRemoteFiles(sftp, job.remotePath, runtime, job);
      if (runtime.canceled) throw canceledError();
      if (!items.length) {
        throw new StorageError("远程路径下没有可上传的文件", 404);
      }
      job.totalFiles = items.length;
      job.totalBytes = items.reduce((sum, it) => sum + (Number(it.size) || 0), 0);
      logLine(job, "info", `发现 ${items.length} 个文件，共 ${formatBytesShort(job.totalBytes)}`);
      if (skippedLinks > 0) logLine(job, "warn", `已跳过 ${skippedLinks} 个符号链接`);
      persistNow(job);

      for (const item of items) {
        if (runtime.canceled) throw canceledError();
        const key = joinS3Key(basePrefix, item.rel);
        job.currentItem = item.rel;
        job.message = `正在上传 ${item.rel}`;
        const before = job.transferredBytes;
        try {
          await uploadRemoteFileToS3({
            sftp,
            client,
            bucket,
            key,
            remoteAbs: item.abs,
            size: item.size,
            job,
            runtime,
            contentType: guessMime(s3Basename(key)),
          });
          if (job.transferredBytes < before + item.size) {
            // 极少数情况下计数滞后，以文件大小校准
            job.transferredBytes = before + item.size;
          }
          job.stats.filesOk += 1;
          job.stats.bytesOk += item.size;
          job.completedFiles += 1;
          logLine(job, "success", `已上传 ${item.rel}（${formatBytesShort(item.size)}）→ ${key}`);
          persistSoon(job);
        } catch (err) {
          if (runtime.canceled || isCanceledError(err)) throw canceledError();
          job.transferredBytes = before;
          job.stats.filesFailed += 1;
          job.completedFiles += 1;
          const { message } = describeStorageError(err);
          logLine(job, "error", `上传失败 ${item.rel}：${message}`);
          persistSoon(job);
        }
      }
    }, 20000);
  } finally {
    try {
      client.destroy();
    } catch {
      /* ignore */
    }
  }
}

/* ========================================================================== */
/*                                 to-host                                    */
/* ========================================================================== */

async function listSourceObjects(job, conn) {
  const bucket = job.bucket;
  const source = normalizeS3Prefix(job.source || job.prefix || "");
  // 1) 先尝试按单个文件 key 查找
  if (source) {
    try {
      const head = await headObject(conn, bucket, source);
      return {
        single: true,
        basePrefix: source,
        objects: [{ key: source, rel: s3Basename(source), size: head.size, isMarker: false }],
      };
    } catch (err) {
      const { status } = describeStorageError(err);
      if (status !== 404) throw err;
    }
  }
  // 2) 按前缀列出全部对象
  const basePrefix = source ? `${source}/` : "";
  const all = await listAllObjects(conn, bucket, basePrefix);
  const out = [];
  for (const o of all) {
    const rel = o.key.slice(basePrefix.length);
    if (!rel) continue;
    out.push({
      key: o.key,
      rel,
      size: Number(o.size) || 0,
      isMarker: o.key.endsWith("/"),
    });
  }
  return { single: false, basePrefix, objects: out };
}

function isUnsafeRel(rel) {
  const parts = String(rel || "").split("/");
  return parts.some((p) => p === ".." || p === ".");
}

async function runToHost(job, conn, runtime) {
  const bucket = job.bucket;
  if (!bucket) throw new StorageError("连接未设置 Bucket，无法传输", 400);
  const client = createS3Client(conn);
  try {
    job.message = "正在列举对象存储中的文件…";
    const src = await listSourceObjects(job, conn);
    const files = src.objects.filter((o) => !o.isMarker && !isUnsafeRel(o.rel));
    const markers = src.objects.filter((o) => o.isMarker && !isUnsafeRel(o.rel));
    if (!files.length && !markers.length) {
      throw new StorageError("对象存储中没有找到匹配的文件", 404);
    }
    job.totalFiles = files.length;
    job.totalBytes = files.reduce((sum, o) => sum + (Number(o.size) || 0), 0);
    logLine(job, "info", `共找到 ${files.length} 个文件，共 ${formatBytesShort(job.totalBytes)}`);
    persistNow(job);
    const destRoot = normalizeRemotePath(job.remotePath || "/", "/");
    await withSftp(job.hostId, async (sftp) => {
      job.message = "正在准备远程目录…";
      await sftpMkdirp(sftp, destRoot);
      const ensuredDirs = new Set([destRoot]);
      const ensureDir = async (dir) => {
        if (ensuredDirs.has(dir)) return;
        await sftpMkdirp(sftp, dir);
        ensuredDirs.add(dir);
      };
      for (const marker of markers) {
        if (runtime.canceled) throw canceledError();
        const dirRel = marker.rel.replace(/\/+$/, "");
        if (!dirRel) continue;
        await ensureDir(joinRemote(destRoot, dirRel));
      }
      for (const item of files) {
        if (runtime.canceled) throw canceledError();
        const destPath = joinRemote(destRoot, item.rel);
        job.currentItem = item.rel;
        job.message = `正在下载 ${item.rel}`;
        const before = job.transferredBytes;
        try {
          await ensureDir(parentRemote(destPath));
          const obj = await getObjectStream(client, bucket, item.key);
          await writeS3StreamToRemote({ sftp, destPath, body: obj.body, job, runtime });
          if (job.transferredBytes < before + item.size) job.transferredBytes = before + item.size;
          job.stats.filesOk += 1;
          job.stats.bytesOk += item.size;
          job.completedFiles += 1;
          logLine(job, "success", `已下载 ${item.key} → ${destPath}（${formatBytesShort(item.size)}）`);
          persistSoon(job);
        } catch (err) {
          if (runtime.canceled || isCanceledError(err)) throw canceledError();
          job.transferredBytes = before;
          job.stats.filesFailed += 1;
          job.completedFiles += 1;
          const { message } = describeStorageError(err);
          logLine(job, "error", `下载失败 ${item.key}：${message}`);
          persistSoon(job);
        }
      }
    }, 20000);
  } finally {
    try {
      client.destroy();
    } catch {
      /* ignore */
    }
  }
}

/* ========================================================================== */
/*                               任务调度执行                                  */
/* ========================================================================== */

async function runJob(job, conn, backupInfo) {
  const rt = runtimeState();
  const runtime = { canceled: false, cancelFns: new Set() };
  rt.active.set(job.id, runtime);
  const startedMs = Date.now();
  job.status = "running";
  job.startedAt = nowIso();
  job.message = "正在启动…";
  persistNow(job);
  let status = "failed";
  let errorMessage = "";
  try {
    if (runtime.canceled) throw canceledError();
    logLine(job, "info", job.direction === "to-cloud" ? `开始上传：${job.hostName}:${job.remotePath} → ${job.bucket}/${job.prefix}` : `开始下载：${job.bucket}/${job.prefix} → ${job.hostName}:${job.remotePath}`);
    persistNow(job);
    if (job.direction === "to-cloud") await runToCloud(job, conn, runtime);
    else await runToHost(job, conn, runtime);
    if (runtime.canceled) throw canceledError();
    if (job.stats.filesFailed > 0) {
      status = "failed";
      errorMessage = `${job.stats.filesFailed} 个文件传输失败（成功 ${job.stats.filesOk} 个）`;
      job.message = errorMessage;
      logLine(job, "error", `任务结束：${errorMessage}`);
    } else {
      status = "success";
      job.message = `传输完成：${job.stats.filesOk} 个文件，共 ${formatBytesShort(job.stats.bytesOk)}`;
      logLine(job, "success", job.message);
    }
  } catch (err) {
    if (runtime.canceled || isCanceledError(err)) {
      status = "canceled";
      errorMessage = "";
      job.message = "任务已取消";
      logLine(job, "warn", "任务已取消");
    } else {
      status = "failed";
      errorMessage = describeStorageError(err).message;
      job.message = `任务失败：${errorMessage}`;
      logLine(job, "error", errorMessage);
    }
  } finally {
    job.status = status;
    if (errorMessage) job.error = errorMessage;
    else delete job.error;
    job.currentItem = null;
    job.endedAt = nowIso();
    if (status === "success" || status === "failed") {
      job.transferredBytes = Math.max(job.transferredBytes, job.stats.bytesOk);
    }
    runtime.cancelFns.clear();
    rt.active.delete(job.id);
    persistNow(job);
    // 审计
    const ok = status === "success";
    const verb = job.direction === "to-cloud" ? "上传" : "下载";
    if (job.type === "backup" && job.backupId) {
      const backupRec = getBackupRecord(job.backupId);
      const interval = Number(backupInfo?.intervalMinutes || backupRec?.intervalMinutes || 60);
      const nextRunAt = backupRec && backupRec.enabled === false ? null : new Date(startedMs + interval * 60000).toISOString();
      const lastMessage =
        status === "success"
          ? `成功上传 ${job.stats.filesOk} 个文件（${formatBytesShort(job.stats.bytesOk)}）`
          : job.message || "备份失败";
      try {
        updateBackupRun(job.backupId, {
          lastRunAt: new Date(startedMs).toISOString(),
          lastStatus: ok ? "success" : "failed",
          lastMessage,
          nextRunAt,
        });
      } catch {
        /* ignore */
      }
      rt.activeBackups.delete(job.backupId);
      safeAudit({
        type: "storage",
        message: ok
          ? `定时备份「${backupRec?.name || job.backupId}」完成：${job.hostName}:${job.remotePath} → ${job.bucket}/${job.prefix}（${job.stats.filesOk} 个文件，${formatBytesShort(job.stats.bytesOk)}）`
          : `定时备份「${backupRec?.name || job.backupId}」失败：${errorMessage || job.message}`,
        hostId: job.hostId,
        hostName: job.hostName,
        meta: {
          kind: "backup",
          backupId: job.backupId,
          jobId: job.id,
          connectionId: job.connectionId,
          bucket: job.bucket,
          prefix: job.prefix,
          remotePath: job.remotePath,
          files: job.stats.filesOk,
          failed: job.stats.filesFailed,
          bytes: job.stats.bytesOk,
          status,
        },
      });
    } else {
      safeAudit({
        type: "storage",
        message: ok || status === "canceled"
          ? `远程传输${status === "canceled" ? "已取消" : "完成"}：${job.hostName} ↔ ${job.connectionName}，${verb} ${job.stats.filesOk} 个文件（${formatBytesShort(job.stats.bytesOk)}）${job.direction === "to-cloud" ? ` 到 ${job.bucket}/${job.prefix}` : ` 到 ${job.remotePath}`}`
          : `远程传输失败：${job.hostName} ↔ ${job.connectionName}，${errorMessage}`,
        hostId: job.hostId,
        hostName: job.hostName,
        meta: {
          kind: "transfer",
          direction: job.direction,
          jobId: job.id,
          connectionId: job.connectionId,
          connectionName: job.connectionName,
          bucket: job.bucket,
          prefix: job.prefix,
          remotePath: job.remotePath,
          files: job.stats.filesOk,
          failed: job.stats.filesFailed,
          bytes: job.stats.bytesOk,
          status,
        },
      });
    }
  }
}

function launchJob(job, conn, backupInfo) {
  const run = () => {
    runJob(job, conn, backupInfo).catch((err) => {
      // 理论上 runJob 已捕获所有错误；这里兜底，避免未处理的 Promise 拒绝
      try {
        job.status = "failed";
        job.error = describeStorageError(err).message;
        job.message = `任务失败：${job.error}`;
        job.endedAt = nowIso();
        persistJobs();
      } catch {
        /* ignore */
      }
    });
  };
  if (typeof setImmediate === "function") setImmediate(run);
  else setTimeout(run, 0);
}

/* ========================================================================== */
/*                              对外 API 接口                                  */
/* ========================================================================== */

/** 创建并启动一个远程 ↔ 对象存储传输任务 */
export function startTransferJob(input) {
  const src = input && typeof input === "object" ? input : {};
  const direction = src.direction === "to-host" ? "to-host" : src.direction === "to-cloud" ? "to-cloud" : "";
  if (!direction) throw new StorageError("传输方向无效（必须是 to-cloud 或 to-host）", 400);
  const connectionId = String(src.connectionId || "").trim();
  const hostId = String(src.hostId || "").trim();
  if (!connectionId) throw new StorageError("请选择对象存储连接", 400);
  if (!hostId) throw new StorageError("请选择远程主机", 400);

  const conn = getConnectionCredentials(connectionId); // 不存在 / 解密失败会抛 StorageError
  const host = getHostPublic(hostId);
  if (!host) throw new StorageError("主机不存在", 404);

  const bucket = String(src.bucket || "").trim() || conn.bucket || "";
  if (!bucket) throw new StorageError("该连接未设置默认 Bucket，请先编辑连接或指定 Bucket", 400);

  const remotePath = normalizeRemotePath(src.remotePath || "/", "/");
  let prefix = "";
  let source = "";
  if (direction === "to-cloud") {
    prefix = normalizeS3Prefix(src.prefix === undefined || src.prefix === null ? conn.prefix || "" : src.prefix);
  } else {
    const rawSource = src.key !== undefined && src.key !== null && String(src.key) !== "" ? src.key : src.prefix !== undefined && src.prefix !== null ? src.prefix : conn.prefix || "";
    source = normalizeS3Prefix(rawSource);
    prefix = source;
  }

  const job = createJobRecord({
    status: "queued",
    type: "transfer",
    direction,
    connectionId,
    connectionName: conn.name,
    hostId,
    hostName: host.name,
    remotePath,
    prefix,
    bucket,
    source: direction === "to-host" ? source : undefined,
    message: "已加入队列",
  });
  launchJob(job, conn, null);
  return snapshotJob(job);
}

export function cancelTransferJob(jobId) {
  const job = getJobRecord(jobId);
  if (!job) return null;
  if (job.status === "success" || job.status === "failed" || job.status === "canceled") {
    return snapshotJob(job);
  }
  const rt = runtimeState();
  const runtime = rt.active.get(job.id);
  if (runtime) {
    runtime.canceled = true;
    for (const fn of Array.from(runtime.cancelFns)) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
    job.message = "正在取消…";
    logLine(job, "warn", "收到取消请求…");
    persistSoon(job);
  } else if (job.status === "queued") {
    job.status = "canceled";
    job.message = "任务已取消";
    job.endedAt = nowIso();
    logLine(job, "warn", "任务在开始前已取消");
    persistNow(job);
  }
  return snapshotJob(job);
}

/**
 * 立即运行一个定时备份任务（手动触发或调度器调用）。
 * 返回 { backup, job } 或 { error, status, backup? }。
 */
export function startBackupRun(backupId, opts = {}) {
  const backupRec = getBackupRecord(backupId);
  if (!backupRec) return { error: "定时备份任务不存在", status: 404 };
  const rt = runtimeState();
  const nowMs = Date.now();
  const interval = Number(backupRec.intervalMinutes) || 60;
  const nextRunAt = backupRec.enabled === false ? null : new Date(nowMs + interval * 60000).toISOString();

  if (rt.activeBackups.has(backupId)) {
    return { error: "该备份任务正在运行中，请等待本次备份完成", status: 409, backup: getBackup(backupId) };
  }

  let conn;
  let host;
  try {
    conn = getConnectionCredentials(backupRec.connectionId);
  } catch (err) {
    const msg = describeStorageError(err).message;
    updateBackupRun(backupId, {
      lastRunAt: new Date(nowMs).toISOString(),
      lastStatus: "failed",
      lastMessage: msg,
      nextRunAt,
    });
    safeAudit({
      type: "storage",
      message: `定时备份「${backupRec.name}」失败：${msg}`,
      hostId: backupRec.hostId,
      meta: { kind: "backup", backupId, trigger: opts.trigger || "manual", status: "failed" },
    });
    return { error: msg, status: err instanceof StorageError ? err.status : 400, backup: getBackup(backupId) };
  }
  host = getHostPublicRecord(backupRec.hostId);
  if (!host) {
    const msg = "所选的主机不存在";
    updateBackupRun(backupId, {
      lastRunAt: new Date(nowMs).toISOString(),
      lastStatus: "failed",
      lastMessage: msg,
      nextRunAt,
    });
    safeAudit({
      type: "storage",
      message: `定时备份「${backupRec.name}」失败：${msg}`,
      hostId: backupRec.hostId,
      meta: { kind: "backup", backupId, trigger: opts.trigger || "manual", status: "failed" },
    });
    return { error: msg, status: 404, backup: getBackup(backupId) };
  }
  if (!conn.bucket) {
    const msg = "对象存储连接未设置默认 Bucket";
    updateBackupRun(backupId, {
      lastRunAt: new Date(nowMs).toISOString(),
      lastStatus: "failed",
      lastMessage: msg,
      nextRunAt,
    });
    safeAudit({
      type: "storage",
      message: `定时备份「${backupRec.name}」失败：${msg}`,
      hostId: backupRec.hostId,
      meta: { kind: "backup", backupId, trigger: opts.trigger || "manual", status: "failed" },
    });
    return { error: msg, status: 400, backup: getBackup(backupId) };
  }

  rt.activeBackups.add(backupId);
  updateBackupRun(backupId, {
    lastRunAt: new Date(nowMs).toISOString(),
    lastStatus: "running",
    lastMessage: opts.trigger === "schedule" ? "调度器已触发备份…" : "手动触发备份…",
    nextRunAt,
  });
  const job = createJobRecord({
    status: "queued",
    type: "backup",
    backupId,
    direction: "to-cloud",
    connectionId: backupRec.connectionId,
    connectionName: conn.name,
    hostId: backupRec.hostId,
    hostName: host.name,
    remotePath: backupRec.remotePath || "/",
    prefix: normalizeS3Prefix(backupRec.prefix || ""),
    bucket: conn.bucket,
    message: "已加入队列",
  });
  launchJob(job, conn, { backupId, startedAtMs: nowMs, intervalMinutes: interval, trigger: opts.trigger || "manual" });
  return { backup: getBackup(backupId), job: snapshotJob(job) };
}
