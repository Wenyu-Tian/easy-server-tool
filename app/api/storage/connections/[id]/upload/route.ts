import type { NextRequest } from "next/server";
import { PassThrough } from "node:stream";
import { errorJson, json } from "@/lib/server/http.mjs";
import { getConnectionCredentials } from "@/lib/storage/store.mjs";
import { createS3Client, createS3Upload } from "@/lib/storage/s3.mjs";
import {
  StorageError,
  describeStorageError,
  guessMime,
  joinS3Key,
  normalizeS3Prefix,
  sanitizeFilename,
} from "@/lib/storage/common.mjs";
import { extractBoundary, parseMultipartStream, type MultipartFileSink } from "@/lib/panels/multipart";
import { auditStorage, storageErrorResponse, touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 3600;

interface Ctx {
  params: Promise<{ id: string }>;
}

interface UploadedItem {
  ok: true;
  name: string;
  key: string;
  size: number;
  etag?: string;
}

interface FailedItem {
  ok: false;
  name: string;
  key?: string;
  error: string;
}

type UploadResult = UploadedItem | FailedItem;

const PART_SIZE = 8 * 1024 * 1024;

function errMessage(err: unknown): string {
  return describeStorageError(err).message;
}

/**
 * POST /api/storage/connections/:id/upload?prefix=&bucket=
 * multipart/form-data 流式上传（支持多文件；小文件单次 PUT，大文件自动分片，不整读入内存）
 * → { ok, count, uploaded: [{ name, key, size, etag }], failed: [{ name, error }] }
 */
export async function POST(request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  let client: ReturnType<typeof createS3Client> | null = null;
  try {
    touchStorageScheduler();
    const creds = getConnectionCredentials(id);
    const sp = request.nextUrl.searchParams;
    const bucket = (sp.get("bucket") || "").trim() || creds.bucket;
    if (!bucket) return errorJson("尚未指定 Bucket：请先在连接配置中设置默认 Bucket", 400);
    let prefix = "";
    if (sp.has("prefix")) {
      prefix = normalizeS3Prefix(sp.get("prefix") || "");
    } else {
      prefix = normalizeS3Prefix(creds.prefix || "");
    }
    const boundary = extractBoundary(request.headers.get("content-type"));
    if (!boundary) return errorJson("请求必须是 multipart/form-data 格式", 400);
    if (!request.body) return errorJson("请求体为空", 400);

    client = createS3Client(creds);
    const s3 = client;
    const results: UploadResult[] = [];
    let activeMeta: {
      name: string;
      key: string;
      bytes: number;
      recorded: boolean;
    } | null = null;

    const recordFailure = (name: string, key: string | undefined, err: unknown) => {
      const meta = activeMeta;
      if (meta && !meta.recorded) {
        meta.recorded = true;
        results.push({ ok: false, name: meta.name, key: meta.key, error: errMessage(err) });
        return;
      }
      if (!results.some((r) => !r.ok && r.name === name)) {
        results.push({ ok: false, name, key, error: errMessage(err) });
      }
    };

    const handle = await parseMultipartStream(
      request.body as unknown as ReadableStream<Uint8Array>,
      boundary,
      {
        onFileStart(_fieldName: string, rawFilename: string, contentType?: string): MultipartFileSink {
          let filename: string;
          let key: string;
          try {
            filename = sanitizeFilename(rawFilename);
            key = joinS3Key(prefix, filename);
          } catch (err) {
            // 文件名无效：返回一个直接抛错的 sink
            const failSink: MultipartFileSink = {
              write() {
                throw err;
              },
              end() {
                throw err;
              },
              abort() {
                /* ignore */
              },
            };
            return failSink;
          }
          const meta = { name: filename, key, bytes: 0, recorded: false };
          activeMeta = meta;
          const pass = new PassThrough({ highWaterMark: 1024 * 1024 });
          // 吞掉流上的 error 事件（错误通过 done Promise 传递），避免未监听 'error' 导致进程崩溃
          pass.on("error", () => {});
          let uploadError: unknown = null;
          const upload = createS3Upload(s3, {
            bucket,
            key,
            body: pass,
            contentType: contentType && contentType !== "application/octet-stream" ? contentType : guessMime(filename),
            partSize: PART_SIZE,
            queueSize: 2,
          });
          const done = upload.done().then(
            (res) => res,
            (err) => {
              uploadError = err;
              try {
                pass.destroy();
              } catch {
                /* ignore */
              }
              throw err;
            },
          );
          // 防止未处理的 Promise 拒绝告警（实际错误在 end / write 中捕获）
          done.catch(() => {});

          const waitDrain = (): Promise<void> =>
            new Promise<void>((resolve, reject) => {
              if (uploadError) return reject(uploadError);
              const cleanup = () => {
                pass.off("drain", onDrain);
                pass.off("close", onClose);
                pass.off("error", onErr);
              };
              const onDrain = () => {
                cleanup();
                resolve();
              };
              const onClose = () => {
                cleanup();
                reject(uploadError || new StorageError("上传流已关闭", 502));
              };
              const onErr = (err: Error) => {
                cleanup();
                reject(uploadError || err);
              };
              pass.once("drain", onDrain);
              pass.once("close", onClose);
              pass.once("error", onErr);
            });

          const sink: MultipartFileSink = {
            async write(chunk: Buffer) {
              if (uploadError) throw uploadError;
              meta.bytes += chunk.length;
              const ok = pass.write(chunk);
              if (!ok) await waitDrain();
              if (uploadError) throw uploadError;
            },
            async end() {
              pass.end();
              try {
                const res = await done;
                if (!meta.recorded) {
                  meta.recorded = true;
                  const etag = res && typeof res === "object" && "ETag" in res ? String((res as { ETag?: unknown }).ETag || "").replace(/^"|"$/g, "") : undefined;
                  results.push({ ok: true, name: meta.name, key: meta.key, size: meta.bytes, etag: etag || undefined });
                }
              } catch (err) {
                throw err;
              }
            },
            async abort() {
              try {
                pass.destroy();
              } catch {
                /* ignore */
              }
              try {
                await upload.abort();
              } catch {
                /* ignore */
              }
            },
          };
          return sink;
        },
        onFileError(filename: string, err: unknown) {
          recordFailure(filename, activeMeta?.key, err);
        },
      },
    );

    const uploaded = results.filter((r): r is UploadedItem => r.ok);
    const failed = results.filter((r): r is FailedItem => !r.ok);
    if (handle.files === 0) {
      return errorJson("请求中没有文件（请使用 multipart 字段 file 上传）", 400);
    }
    if (uploaded.length > 0) {
      const totalBytes = uploaded.reduce((sum, u) => sum + u.size, 0);
      auditStorage({
        type: "file-upload",
        message: `上传 ${uploaded.length} 个文件到对象存储「${creds.name}」${bucket}/${prefix ? `${prefix}/` : ""}`,
        hostName: creds.name,
        meta: {
          connectionId: id,
          bucket,
          prefix,
          files: uploaded.length,
          bytes: totalBytes,
          keys: uploaded.map((u) => u.key).slice(0, 20),
        },
      });
    }
    if (uploaded.length === 0 && failed.length > 0) {
      return json({ ok: false, error: failed[0].error || "上传失败", count: 0, uploaded, failed }, 400);
    }
    return json({ ok: failed.length === 0, count: uploaded.length, uploaded, failed });
  } catch (err) {
    return storageErrorResponse(err, 400);
  } finally {
    try {
      client?.destroy();
    } catch {
      /* ignore */
    }
  }
}
