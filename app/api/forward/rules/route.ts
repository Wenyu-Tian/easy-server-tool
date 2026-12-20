import type { NextRequest } from "next/server";
import { errorJson, json, readJsonBody } from "@/lib/server/http.mjs";
import { createRule, ensureForwardsReady, listRulesWithStatus } from "@/lib/forward/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/forward/rules → { rules: (ForwardRule & ForwardStatus)[] } */
export async function GET() {
  try {
    await ensureForwardsReady();
    return json({ rules: listRulesWithStatus() });
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "读取转发规则失败", 500);
  }
}

/** POST /api/forward/rules → 201 { rule } */
export async function POST(request: NextRequest) {
  const body = await readJsonBody(request);
  if (!body.ok) return errorJson(body.error, 400);
  try {
    const res = await createRule(body.data);
    if (res.error || !res.rule) return errorJson(res.error || "创建转发规则失败", res.status || 400);
    return json({ rule: res.rule }, res.status || 201);
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "创建转发规则失败", 500);
  }
}
