import type { NextRequest } from "next/server";
import { errorJson, json, readJsonBody } from "@/lib/server/http.mjs";
import { getConnectionCredentials } from "@/lib/storage/store.mjs";
import { putFolderMarker } from "@/lib/storage/s3.mjs";
import { normalizeS3Prefix, validateObjectName } from "@/lib/storage/common.mjs";
import { auditStorage, storageErrorResponse, touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface Ctx {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/storage/connections/:id/mkdir
 * body { prefix: string, name: string, bucket?: string }
 * 创建 0 字节对象 key（以 / 结尾）表示文件夹 → { ok: true, key }
 */
export async function POST(request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  const body = await readJsonBody(request);
  if (!body.ok) return errorJson(body.error, 400);
  try {
    touchStorageScheduler();
    const creds = getConnectionCredentials(id);
    const b = body.data as Record<string, unknown>;
    const name = validateObjectName(typeof b.name === "string" ? b.name : "");
    const prefix = normalizeS3Prefix(typeof b.prefix === "string" ? b.prefix : "");
    const key = `${prefix ? `${prefix}/` : ""}${name}/`;
    const bucket = (typeof b.bucket === "string" && b.bucket.trim()) || creds.bucket;
    if (!bucket) return errorJson("尚未指定 Bucket", 400);
    await putFolderMarker(creds, bucket, key);
    auditStorage({
      type: "mkdir",
      message: `在对象存储「${creds.name}」${bucket} 中新建文件夹 ${key}`,
      hostName: creds.name,
      meta: { connectionId: id, bucket, key },
    });
    return json({ ok: true, key }, 201);
  } catch (err) {
    return storageErrorResponse(err, 400);
  }
}
