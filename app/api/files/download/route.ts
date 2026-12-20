import type { NextRequest } from "next/server";
import { Readable } from "node:stream";
import { contentDisposition, requireHost, toErrorResponse } from "@/lib/panels/http";
import { FilesApiError, normalizeRemotePath, sftpStat } from "@/lib/panels/sftp";
import { openSftpSession } from "@/lib/panels/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** 下载远程文件（流式传输到浏览器，支持大文件） GET /api/files/download?hostId=...&path=/tmp/a.txt */
export async function GET(request: NextRequest) {
  let session: Awaited<ReturnType<typeof openSftpSession>> | null = null;
  try {
    const sp = request.nextUrl.searchParams;
    const host = requireHost(sp.get("hostId"));
    const target = normalizeRemotePath(sp.get("path"));
    if (target === "/") throw new FilesApiError("不能下载根目录", 400);

    session = await openSftpSession(host.id, 20000);
    const sftp = session.sftp;
    let st;
    try {
      st = await sftpStat(sftp, target);
    } catch {
      throw new FilesApiError("文件不存在或无法访问", 404);
    }
    if (st.isDirectory()) throw new FilesApiError("目标是目录，请使用“打包下载 (zip)”", 400);

    const filename = target.split("/").pop() || "download";
    const size = Number(st.size) || 0;
    const nodeStream = sftp.createReadStream(target, { highWaterMark: 64 * 1024 });
    nodeStream.on("error", () => {});
    // 流结束时关闭 SFTP 会话
    const webStream = Readable.toWeb(nodeStream as unknown as Readable) as unknown as ReadableStream<Uint8Array>;
    const reader = webStream.getReader();
    const s = session;
    const wrapped = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            try {
              s.close();
            } catch {
              /* ignore */
            }
            return;
          }
          controller.enqueue(value);
        } catch (err) {
          controller.error(err);
          try {
            s.close();
          } catch {
            /* ignore */
          }
        }
      },
      cancel() {
        try {
          reader.cancel().catch(() => {});
        } catch {
          /* ignore */
        }
        try {
          s.close();
        } catch {
          /* ignore */
        }
      },
    });
    session = null; // 由流负责关闭

    return new Response(wrapped, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(size),
        "Content-Disposition": contentDisposition(filename, "attachment"),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    try {
      session?.close();
    } catch {
      /* ignore */
    }
    return toErrorResponse(err);
  }
}
