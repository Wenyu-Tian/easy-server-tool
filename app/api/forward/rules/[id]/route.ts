import type { NextRequest } from "next/server";
import { errorJson, json, readJsonBody } from "@/lib/server/http.mjs";
import { ensureForwardsReady, getRuleWithStatus, removeRule, updateRule } from "@/lib/forward/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Ctx {
  params: Promise<{ id: string }>;
}

async function resolveId(ctx: Ctx): Promise<string> {
  try {
    const p = await ctx.params;
    return p?.id ? decodeURIComponent(p.id) : "";
  } catch {
    return "";
  }
}

export async function GET(_request: NextRequest, ctx: Ctx) {
  const id = await resolveId(ctx);
  if (!id) return errorJson("缺少规则 ID", 400);
  try {
    await ensureForwardsReady();
    const rule = getRuleWithStatus(id);
    if (!rule) return errorJson("转发规则不存在", 404);
    return json({ rule });
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "读取转发规则失败", 500);
  }
}

export async function PATCH(request: NextRequest, ctx: Ctx) {
  const id = await resolveId(ctx);
  if (!id) return errorJson("缺少规则 ID", 400);
  const body = await readJsonBody(request);
  if (!body.ok) return errorJson(body.error, 400);
  try {
    const res = await updateRule(id, body.data);
    if (res.error || !res.rule) return errorJson(res.error || "更新转发规则失败", res.status || 400);
    return json({ rule: res.rule });
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "更新转发规则失败", 500);
  }
}

export async function PUT(request: NextRequest, ctx: Ctx) {
  return PATCH(request, ctx);
}

export async function DELETE(_request: NextRequest, ctx: Ctx) {
  const id = await resolveId(ctx);
  if (!id) return errorJson("缺少规则 ID", 400);
  try {
    const res = await removeRule(id);
    if (res.error) return errorJson(res.error, res.status || 400);
    return json({ ok: true, id });
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "删除转发规则失败", 500);
  }
}
