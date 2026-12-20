import { NextResponse } from "next/server";
import { getOverview } from "@/lib/dashboard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const data = await getOverview();
    return NextResponse.json(data, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("[api/dashboard/overview] 失败：", err);
    return NextResponse.json({ error: "获取仪表盘数据失败" }, { status: 500 });
  }
}
