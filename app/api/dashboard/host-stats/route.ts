import { NextResponse } from "next/server";
import { getRemoteHostStats } from "@/lib/dashboard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/dashboard/host-stats  { hostId }
 * 通过 SSH 执行 uptime; free -m; df -h / 并解析；超时 8s，失败优雅返回 { ok: false, stats: null, error }。
 */
export async function POST(request: Request) {
  let body: unknown = null;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  const hostId =
    body && typeof body === "object" && "hostId" in body && typeof (body as { hostId?: unknown }).hostId === "string"
      ? (body as { hostId: string }).hostId.trim()
      : "";
  if (!hostId) {
    return NextResponse.json({ error: "缺少 hostId" }, { status: 400 });
  }
  try {
    const result = await getRemoteHostStats(hostId);
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("[api/dashboard/host-stats] 失败：", err);
    return NextResponse.json({ hostId, ok: false, stats: null, error: "获取远程指标失败" }, { status: 200 });
  }
}
