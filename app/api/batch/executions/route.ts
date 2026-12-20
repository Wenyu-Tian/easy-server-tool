import type { NextRequest } from "next/server";
import { errorJson, json } from "@/lib/server/http.mjs";
import { listExecutions } from "@/lib/batch/runner.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/batch/executions?limit=20 → { executions: BatchExecutionSummary[] } */
export async function GET(request: NextRequest) {
  try {
    const limitRaw = Number(request.nextUrl.searchParams.get("limit") || 20);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(50, Math.floor(limitRaw)) : 20;
    return json({ executions: listExecutions(limit) });
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "读取执行历史失败", 500);
  }
}
