import { errorJson, json } from "@/lib/server/http.mjs";
import { getTransferJob } from "@/lib/storage/transfer.mjs";
import { touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface Ctx {
  params: Promise<{ jobId: string }>;
}

/** GET /api/storage/transfer/:jobId → { job } */
export async function GET(_request: Request, ctx: Ctx) {
  const { jobId } = await ctx.params;
  try {
    touchStorageScheduler();
    const job = getTransferJob(jobId);
    if (!job) return errorJson("传输任务不存在", 404);
    return json({ job });
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "读取传输任务失败", 500);
  }
}
