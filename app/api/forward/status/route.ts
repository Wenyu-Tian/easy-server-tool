import { errorJson, json } from "@/lib/server/http.mjs";
import { ensureForwardsReady, listRulesWithStatus, listStatuses } from "@/lib/forward/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/forward/status → { statuses: ForwardStatus[], rules: (ForwardRule & ForwardStatus)[], generatedAt } */
export async function GET() {
  try {
    await ensureForwardsReady();
    return json({
      statuses: listStatuses(),
      rules: listRulesWithStatus(),
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "读取转发状态失败", 500);
  }
}
