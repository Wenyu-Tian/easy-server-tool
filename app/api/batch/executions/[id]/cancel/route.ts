import { errorJson, json } from "@/lib/server/http.mjs";
import { cancelExecution, executionSummary, getExecution } from "@/lib/batch/runner.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Ctx {
  params: Promise<{ id: string }>;
}

/** POST /api/batch/executions/:id/cancel → { ok, canceled, execution } */
export async function POST(_request: Request, ctx: Ctx) {
  const { id: raw } = await ctx.params;
  const id = raw ? decodeURIComponent(raw) : "";
  if (!id) return errorJson("缺少任务 ID", 400);
  try {
    const res = cancelExecution(id);
    if (res.error) return errorJson(res.error, res.status || 404);
    const execution = getExecution(id);
    return json({
      ok: true,
      canceled: Boolean(res.canceled),
      alreadyDone: Boolean(res.alreadyDone),
      execution: execution ? executionSummary(execution) : undefined,
    });
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "取消执行失败", 500);
  }
}
