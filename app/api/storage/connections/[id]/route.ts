import type { NextRequest } from "next/server";
import { errorJson, json, readJsonBody } from "@/lib/server/http.mjs";
import {
  deleteConnection,
  getConnectionPublic,
  updateConnection,
} from "@/lib/storage/store.mjs";
import { auditStorage, storageErrorResponse, touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface Ctx {
  params: Promise<{ id: string }>;
}

/** GET /api/storage/connections/:id → { connection } */
export async function GET(_request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  try {
    touchStorageScheduler();
    const connection = getConnectionPublic(id);
    if (!connection) return errorJson("对象存储连接不存在", 404);
    return json({ connection });
  } catch (err) {
    return storageErrorResponse(err, 500);
  }
}

/** PATCH /api/storage/connections/:id → { connection }（支持 keepSecret） */
export async function PATCH(request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  const body = await readJsonBody(request);
  if (!body.ok) return errorJson(body.error, 400);
  try {
    touchStorageScheduler();
    const result = updateConnection(id, body.data as unknown as Parameters<typeof updateConnection>[1]);
    if (result.error || !result.connection) {
      return json({ error: result.error || "更新连接失败", errors: result.errors }, result.status || 400);
    }
    auditStorage({
      type: "storage",
      message: `更新对象存储连接「${result.connection.name}」`,
      hostName: result.connection.name,
      meta: { connectionId: result.connection.id, provider: result.connection.provider, endpoint: result.connection.endpoint, bucket: result.connection.bucket },
    });
    return json({ connection: result.connection });
  } catch (err) {
    return storageErrorResponse(err, 400);
  }
}

export async function PUT(request: NextRequest, ctx: Ctx) {
  return PATCH(request, ctx);
}

/** DELETE /api/storage/connections/:id → { ok: true, id } */
export async function DELETE(_request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  try {
    touchStorageScheduler();
    const result = deleteConnection(id);
    if (result.error || !result.ok) return errorJson(result.error || "删除连接失败", result.status || 404);
    auditStorage({
      type: "storage",
      message: `删除对象存储连接「${result.connection?.name || id}」`,
      hostName: result.connection?.name,
      meta: { connectionId: id, provider: result.connection?.provider, bucket: result.connection?.bucket },
    });
    return json({ ok: true, id });
  } catch (err) {
    return storageErrorResponse(err, 500);
  }
}
