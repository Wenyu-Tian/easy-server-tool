import { errorJson, json } from "@/lib/server/http.mjs";
import { getRuleWithStatus, stopRule } from "@/lib/forward/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Ctx {
  params: Promise<{ id: string }>;
}

export async function POST(_request: Request, ctx: Ctx) {
  const { id: raw } = await ctx.params;
  const id = raw ? decodeURIComponent(raw) : "";
  if (!id) return errorJson("缺少规则 ID", 400);
  try {
    const res = await stopRule(id);
    if (res.error) return errorJson(res.error, res.httpStatus || 400);
    return json({ status: res.status, rule: getRuleWithStatus(id) });
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "停止转发失败", 500);
  }
}
