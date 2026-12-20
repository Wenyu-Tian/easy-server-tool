import type { NextRequest } from "next/server";
import { errorJson, json, readJsonBody } from "@/lib/server/http.mjs";
import { getConnectionCredentials } from "@/lib/storage/store.mjs";
import { renameObject } from "@/lib/storage/s3.mjs";
import { auditStorage, storageErrorResponse, touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface Ctx {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/storage/connections/:id/rename
 * body { fromKey: string, toKey: string, bucket?: string }
 * 文件：CopyObject + DeleteObject；文件夹（fromKey 以 / 结尾）：前缀批量 Copy + Delete。
 * → { ok: true, fromKey, toKey, copied }
 */
export async function POST(request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  const body = await readJsonBody(request);
  if (!body.ok) return errorJson(body.error, 400);
  try {
    touchStorageScheduler();
    const creds = getConnectionCredentials(id);
    const b = body.data as Record<string, unknown>;
    const fromKey = typeof b.fromKey === "string" ? b.fromKey.trim() : "";
    const toKey = typeof b.toKey === "string" ? b.toKey.trim() : "";
    if (!fromKey || !toKey) return errorJson("源 key 与目标 key 不能为空", 400);
    const bucket = (typeof b.bucket === "string" && b.bucket.trim()) || creds.bucket;
    if (!bucket) return errorJson("尚未指定 Bucket", 400);
    const result = await renameObject(creds, bucket, fromKey, toKey);
    auditStorage({
      type: "rename",
      message: `重命名对象存储「${creds.name}」${bucket} 中的 ${fromKey} → ${toKey}`,
      hostName: creds.name,
      meta: { connectionId: id, bucket, fromKey, toKey, copied: result.copied },
    });
    return json({ ok: true, ...result });
  } catch (err) {
    return storageErrorResponse(err, 400);
  }
}
