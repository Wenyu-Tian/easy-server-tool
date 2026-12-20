import { errorJson, json } from "@/lib/server/http.mjs";
import { getExecution } from "@/lib/batch/runner.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface Ctx {
  params: Promise<{ id: string }>;
}

/** GET /api/batch/executions/:id → { execution } */
export async function GET(_request: Request, ctx: Ctx) {
  const { id: raw } = await ctx.params;
  const id = raw ? decodeURIComponent(raw) : "";
  if (!id) return errorJson("缺少任务 ID", 400);
  try {
    const execution = getExecution(id);
    if (!execution) return errorJson("执行任务不存在（可能服务已重启或历史已过期）", 404);
    return json({ execution });
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "读取执行详情失败", 500);
  }
}
