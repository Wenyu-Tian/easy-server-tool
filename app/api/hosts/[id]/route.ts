import type { NextRequest } from "next/server";
import { deleteHost, getHostPublic, updateHost } from "@/lib/db";
import { errorJson, json, readJsonBody } from "@/lib/server/http.mjs";

export const dynamic = "force-dynamic";

interface Ctx {
  params: Promise<{ id: string }>;
}

export async function GET(_request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  const host = getHostPublic(id);
  if (!host) return errorJson("主机不存在", 404);
  return json({ host });
}

export async function PATCH(request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  const body = await readJsonBody(request);
  if (!body.ok) return errorJson(body.error, 400);
  try {
    const result = updateHost(id, body.data);
    if (result.error || !result.host) return errorJson(result.error || "更新主机失败", result.status || 400);
    return json({ host: result.host });
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "更新主机失败", 500);
  }
}

export async function PUT(request: NextRequest, ctx: Ctx) {
  return PATCH(request, ctx);
}

export async function DELETE(_request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  try {
    const result = deleteHost(id);
    if (result.error) return errorJson(result.error, result.status || 404);
    return json({ ok: true, id });
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "删除主机失败", 500);
  }
}
