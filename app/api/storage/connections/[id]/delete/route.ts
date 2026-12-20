import type { NextRequest } from "next/server";
import { errorJson, json, readJsonBody } from "@/lib/server/http.mjs";
import { getConnectionCredentials } from "@/lib/storage/store.mjs";
import { deleteObjects } from "@/lib/storage/s3.mjs";
import { auditStorage, storageErrorResponse, touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface Ctx {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/storage/connections/:id/delete
 * body { keys: string[], recursive?: boolean, bucket?: string }
 * recursive=true 时，以 / 结尾的 key 视为文件夹前缀，递归删除其下所有对象。
 * → { ok: true, deleted, keys, expandedKeys }
 */
export async function POST(request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  const body = await readJsonBody(request);
  if (!body.ok) return errorJson(body.error, 400);
  try {
    touchStorageScheduler();
    const creds = getConnectionCredentials(id);
    const b = body.data as Record<string, unknown>;
    const keys = Array.isArray(b.keys) ? b.keys.map((k) => String(k)) : [];
    if (!keys.length) return errorJson("请选择要删除的对象", 400);
    const bucket = (typeof b.bucket === "string" && b.bucket.trim()) || creds.bucket;
    if (!bucket) return errorJson("尚未指定 Bucket", 400);
    const result = await deleteObjects(creds, bucket, keys, { recursive: Boolean(b.recursive) });
    auditStorage({
      type: "delete",
      message: `删除对象存储「${creds.name}」${bucket} 中的 ${result.expandedKeys} 个对象`,
      hostName: creds.name,
      meta: { connectionId: id, bucket, keys: keys.slice(0, 20), deleted: result.expandedKeys, recursive: Boolean(b.recursive) },
    });
    return json({ ok: true, deleted: result.deleted, expandedKeys: result.expandedKeys, keys });
  } catch (err) {
    return storageErrorResponse(err, 400);
  }
}
