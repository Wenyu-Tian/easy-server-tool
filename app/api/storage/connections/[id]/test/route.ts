import type { NextRequest } from "next/server";
import { json } from "@/lib/server/http.mjs";
import { getConnectionCredentials, updateConnectionStatus } from "@/lib/storage/store.mjs";
import { testS3Connection } from "@/lib/storage/s3.mjs";
import { auditStorage, storageErrorResponse, touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface Ctx {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/storage/connections/:id/test
 * 测试已保存连接的连通性，更新 lastStatus / lastCheckedAt / lastError。
 * → 200 { ok, latencyMs, buckets?, error?, connection }
 */
export async function POST(_request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  try {
    touchStorageScheduler();
    const creds = getConnectionCredentials(id);
    const result = await testS3Connection(creds);
    const connection = updateConnectionStatus(id, result.ok ? "online" : "offline", result.error);
    auditStorage({
      type: "test",
      message: result.ok
        ? `对象存储连接「${creds.name}」测试成功（${result.latencyMs} ms）`
        : `对象存储连接「${creds.name}」测试失败：${result.error || "未知错误"}`,
      hostName: creds.name,
      meta: { connectionId: id, provider: creds.provider, endpoint: creds.endpoint, bucket: creds.bucket, ok: result.ok, latencyMs: result.latencyMs },
    });
    return json({ ...result, connection });
  } catch (err) {
    return storageErrorResponse(err, 400);
  }
}
