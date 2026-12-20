import type { NextRequest } from "next/server";
import { Readable } from "node:stream";
import { errorJson } from "@/lib/server/http.mjs";
import { getConnectionCredentials } from "@/lib/storage/store.mjs";
import { createS3Client, getObjectStream } from "@/lib/storage/s3.mjs";
import { contentDisposition, s3Basename } from "@/lib/storage/common.mjs";
import { auditStorage, storageErrorResponse, touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 3600;

interface Ctx {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/storage/connections/:id/download?key=&bucket=
 * 流式下载对象（Content-Disposition 文件名）。→ 200 二进制流
 */
export async function GET(request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  let client: ReturnType<typeof createS3Client> | null = null;
  try {
    touchStorageScheduler();
    const creds = getConnectionCredentials(id);
    const sp = request.nextUrl.searchParams;
    const key = (sp.get("key") || "").trim();
    if (!key) return errorJson("缺少 key 参数", 400);
    const bucket = (sp.get("bucket") || "").trim() || creds.bucket;
    if (!bucket) return errorJson("尚未指定 Bucket", 400);
    if (key.endsWith("/")) return errorJson("不能直接下载文件夹，请选择其中的文件", 400);
    client = createS3Client(creds);
    const obj = await getObjectStream(client, bucket, key);
    let nodeStream: Readable;
    if (obj.body instanceof Readable) {
      nodeStream = obj.body;
    } else if (obj.body && typeof (obj.body as { getReader?: unknown }).getReader === "function") {
      nodeStream = Readable.fromWeb(obj.body as unknown as import("node:stream/web").ReadableStream);
    } else {
      nodeStream = Readable.from(obj.body as AsyncIterable<Uint8Array>);
    }
    const filename = s3Basename(key) || "download";
    const headers: Record<string, string> = {
      "Content-Type": obj.contentType || "application/octet-stream",
      "Content-Disposition": contentDisposition(filename, "attachment"),
      "Cache-Control": "no-store",
    };
    if (obj.contentLength > 0) headers["Content-Length"] = String(obj.contentLength);
    const clientRef = client;
    const cleanup = () => {
      try {
        clientRef.destroy();
      } catch {
        /* ignore */
      }
    };
    nodeStream.once("end", cleanup);
    nodeStream.once("error", cleanup);
    nodeStream.once("close", cleanup);
    // 下载完成时记录审计（不阻塞响应）
    void (async () => {
      nodeStream.once("end", () => {
        auditStorage({
          type: "file-download",
          message: `从对象存储「${creds.name}」${bucket} 下载 ${key}`,
          hostName: creds.name,
          meta: { connectionId: id, bucket, key, size: obj.contentLength },
        });
      });
    })();
    const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
    return new Response(webStream, { status: 200, headers });
  } catch (err) {
    try {
      client?.destroy();
    } catch {
      /* ignore */
    }
    return storageErrorResponse(err, 502);
  }
}
