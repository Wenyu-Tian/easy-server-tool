import type { NextRequest } from "next/server";
import { errorJson, json, readJsonBody } from "@/lib/server/http.mjs";
import { getConnectionCredentials } from "@/lib/storage/store.mjs";
import { presignGet } from "@/lib/storage/s3.mjs";
import { auditStorage, storageErrorResponse, touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface Ctx {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/storage/connections/:id/presign
 * body { key: string, expiresSec?: number, download?: boolean, bucket?: string }
 * → { url, expiresAt, expiresSec, key, bucket }
 */
export async function POST(request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  const body = await readJsonBody(request);
  if (!body.ok) return errorJson(body.error, 400);
  try {
    touchStorageScheduler();
    const creds = getConnectionCredentials(id);
    const b = body.data as Record<string, unknown>;
    const key = typeof b.key === "string" ? b.key.trim() : "";
    if (!key) return errorJson("缺少对象 key", 400);
    const bucket = (typeof b.bucket === "string" && b.bucket.trim()) || creds.bucket;
    if (!bucket) return errorJson("尚未指定 Bucket", 400);
    const expiresSec = b.expiresSec === undefined ? 3600 : Number(b.expiresSec);
    const result = await presignGet(creds, {
      bucket,
      key,
      expiresSec: Number.isFinite(expiresSec) ? expiresSec : 3600,
      download: Boolean(b.download),
    });
    auditStorage({
      type: "storage",
      message: `生成分享链接：${creds.name}/${bucket}/${key}（有效期 ${Math.round(result.expiresSec / 60)} 分钟）`,
      hostName: creds.name,
      meta: { connectionId: id, bucket, key, expiresSec: result.expiresSec, download: Boolean(b.download) },
    });
    return json(result);
  } catch (err) {
    return storageErrorResponse(err, 400);
  }
}
