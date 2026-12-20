import { errorJson, json } from "@/lib/server/http.mjs";
import { startBackupRun } from "@/lib/storage/transfer.mjs";
import { touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface Ctx {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/storage/backups/:id/run
 * 立即运行一次定时备份（后台执行，配合 GET /api/storage/backups 轮询状态）。
 * → 202 { backup, job }
 */
export async function POST(_request: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  try {
    touchStorageScheduler();
    const result = startBackupRun(id, { trigger: "manual" });
    if (result.error) {
      return json({ error: result.error, backup: result.backup }, result.status || 400);
    }
    return json({ backup: result.backup, job: result.job }, 202);
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "启动备份失败", 500);
  }
}
