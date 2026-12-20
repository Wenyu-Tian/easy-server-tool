import { errorJson, json } from "@/lib/server/http.mjs";
import { ensureForwardsReady, getRuleWithStatus, restartRule } from "@/lib/forward/service";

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
    await ensureForwardsReady();
    const res = await restartRule(id);
    if (res.error) {
      return json({ error: res.error, status: res.status, rule: getRuleWithStatus(id) }, res.httpStatus || 400);
    }
    return json({ status: res.status, rule: getRuleWithStatus(id) });
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "重启转发失败", 500);
  }
}
