import type { NextRequest } from "next/server";
import type { SFTPWrapper, WriteStream } from "ssh2";
import { json } from "@/lib/server/http.mjs";
import { audit, requireHost, toErrorResponse } from "@/lib/panels/http";
import { FilesApiError, describeSftpError, joinRemote, normalizeRemotePath, validateName } from "@/lib/panels/sftp";
import { openSftpSession } from "@/lib/panels/session";
import { extractBoundary, parseMultipartStream } from "@/lib/panels/multipart";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// 大文件上传不受平台默认超时限制（实际仍由远端/连接超时控制）
export const maxDuration = 3600;

interface UploadResult {
  name: string;
  path: string;
  size: number;
  ok: boolean;
  error?: string;
}

interface ActiveUpload {
  ws: WriteStream;
  remotePath: string;
  size: number;
  finalized: boolean;
  failed: boolean;
  finalize: () => Promise<void>;
  abort: () => Promise<void>;
}

function createUpload(sftp: SFTPWrapper, remotePath: string, mode = 0o644): ActiveUpload {
  const ws = sftp.createWriteStream(remotePath, { flags: "w", mode });
  let writeError: Error | null = null;
  let writeDone: ((err?: Error) => void) | null = null;
  ws.on("error", (err: Error) => {
    writeError = err;
    if (writeDone) {
      const done = writeDone;
      writeDone = null;
      done(err);
    }
  });
  const state: ActiveUpload = {
    ws,
    remotePath,
    size: 0,
    finalized: false,
    failed: false,
    finalize() {
      if (state.finalized) return Promise.resolve();
      state.finalized = true;
      return new Promise<void>((resolve, reject) => {
        if (writeError) return reject(writeError);
        if (ws.destroyed) return reject(writeError || new Error("写入流已关闭"));
        const onClose = () => {
          ws.removeListener("close", onClose);
          ws.removeListener("error", onErr);
          if (writeError) reject(writeError);
          else resolve();
        };
        const onErr = (err: Error) => {
          ws.removeListener("close", onClose);
          reject(err);
        };
        ws.once("close", onClose);
        ws.once("error", onErr);
        ws.end();
      });
    },
    abort() {
      state.failed = true;
      return new Promise<void>((resolve) => {
        try {
          ws.destroy();
        } catch {
          /* ignore */
        }
        try {
          sftp.unlink(remotePath, () => resolve());
        } catch {
          resolve();
        }
      });
    },
  };
  return state;
}

async function writeChunk(upload: ActiveUpload, chunk: Buffer): Promise<void> {
  if (upload.failed) throw new Error("上传已取消");
  const ws = upload.ws;
  await new Promise<void>((resolve, reject) => {
    if (ws.destroyed) return reject(new Error("写入流已关闭"));
    const ok = ws.write(chunk, (err?: Error | null) => {
      if (err) reject(err);
      else resolve();
    });
    if (!ok) {
      // 等待 drain（若回调尚未被调用且流报错，下方 error 监听会触发回调）
    }
  });
  upload.size += chunk.length;
}

export async function POST(request: NextRequest) {
  let session: Awaited<ReturnType<typeof openSftpSession>> | null = null;
  try {
    const sp = request.nextUrl.searchParams;
    const host = requireHost(sp.get("hostId") || request.headers.get("x-host-id"));
    const dirParam = sp.get("path") || "/";
    const destDir = normalizeRemotePath(dirParam);
    const boundary = extractBoundary(request.headers.get("content-type"));
    if (!boundary) throw new FilesApiError("请求必须是 multipart/form-data 格式", 400);
    if (!request.body) throw new FilesApiError("请求体为空", 400);

    session = await openSftpSession(host.id);
    const sftp = session.sftp;
    // 确认目标目录存在
    await new Promise<void>((resolve, reject) => {
      sftp.stat(destDir, (err, st) => {
        if (err) reject(new FilesApiError("目标目录不存在", 404));
        else if (!st.isDirectory()) reject(new FilesApiError("目标路径不是目录", 400));
        else resolve();
      });
    });

    const results: UploadResult[] = [];
    let current: ActiveUpload | null = null;
    let currentName = "";
    try {
      const stats = await parseMultipartStream(request.body, boundary, {
        onFileStart: async (_field, filename) => {
          // 只取文件名部分，防止路径穿越
          const cleanRaw = filename.replace(/\\/g, "/");
          const base = cleanRaw.slice(cleanRaw.lastIndexOf("/") + 1);
          let name: string;
          try {
            name = validateName(base);
          } catch (err) {
            throw new FilesApiError(err instanceof Error ? err.message : "文件名无效", 400);
          }
          currentName = name;
          const remotePath = joinRemote(destDir, name);
          current = createUpload(sftp, remotePath);
          return {
            write: async (chunk: Buffer) => {
              if (current) await writeChunk(current, chunk);
            },
            end: async () => {
              const up = current;
              current = null;
              if (!up) return;
              await up.finalize();
              results.push({ name, path: remotePath, size: up.size, ok: true });
            },
            abort: async () => {
              const up = current;
              current = null;
              if (up) await up.abort();
            },
          };
        },
        onFileError: async (filename, err) => {
          const up = current;
          current = null;
          if (up) {
            try {
              await up.abort();
            } catch {
              /* ignore */
            }
          }
          const { message } = describeSftpError(err);
          const base = String(filename).replace(/\\/g, "/").split("/").pop() || currentName || "未知文件";
          results.push({ name: base, path: joinRemote(destDir, base), size: 0, ok: false, error: message });
        },
      });
      if (stats.files === 0) throw new FilesApiError("没有找到上传的文件字段", 400);
    } finally {
      // 请求取消时清理未完成的远端文件
      if (current) {
        const up = current as ActiveUpload | null;
        current = null;
        if (up) await up.abort();
      }
    }

    const okItems = results.filter((r) => r.ok);
    const failedItems = results.filter((r) => !r.ok);
    if (okItems.length === 0 && failedItems.length > 0) {
      throw new FilesApiError(`上传失败：${failedItems[0].error || "未知错误"}`, 502);
    }
    for (const r of okItems) {
      audit({
        type: "file-upload",
        message: `上传文件 ${r.name} 到 ${destDir}（${r.size} 字节）`,
        hostId: host.id,
        hostName: host.name,
        meta: { path: r.path, size: r.size },
      });
    }
    return json(
      {
        ok: failedItems.length === 0,
        count: okItems.length,
        uploaded: okItems.map((r) => ({ name: r.name, path: r.path, size: r.size })),
        failed: failedItems.map((r) => ({ name: r.name, path: r.path, error: r.error || "上传失败" })),
        results,
      },
      failedItems.length ? 207 : 201,
    );
  } catch (err) {
    return toErrorResponse(err);
  } finally {
    if (session) session.close();
  }
}
