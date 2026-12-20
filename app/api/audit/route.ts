import { NextResponse } from "next/server";
import { auditLog, auditTypeCounts, clearAudit, listAudit } from "@/lib/audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/audit?limit=&offset=&hostId=&type=&q=
 * → { events, total, limit, offset, hasMore, counts }
 */
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const limit = Number(url.searchParams.get("limit") || 50);
    const offset = Number(url.searchParams.get("offset") || 0);
    const hostId = url.searchParams.get("hostId") || undefined;
    const type = url.searchParams.get("type") || undefined;
    const q = url.searchParams.get("q") || undefined;
    const result = listAudit({ limit, offset, hostId, type, q });
    const counts = auditTypeCounts(hostId && hostId !== "all" ? hostId : undefined);
    const totalAll = Object.values(counts).reduce((a, b) => a + b, 0);
    return NextResponse.json(
      { ...result, counts, totalAll },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    console.error("[api/audit] 查询失败：", err);
    return NextResponse.json({ error: "读取审计记录失败" }, { status: 500 });
  }
}

/** POST /api/audit  body { type, message, hostId?, hostName?, meta? } → 201 { event } */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求体必须是合法的 JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "请求体格式无效" }, { status: 400 });
  }
  const b = body as Record<string, unknown>;
  if (typeof b.message !== "string" || !b.message.trim()) {
    return NextResponse.json({ error: "message 不能为空" }, { status: 400 });
  }
  if (typeof b.type !== "string" || !b.type.trim()) {
    return NextResponse.json({ error: "type 不能为空" }, { status: 400 });
  }
  try {
    const event = await auditLog({
      type: b.type,
      message: b.message,
      hostId: typeof b.hostId === "string" ? b.hostId : undefined,
      hostName: typeof b.hostName === "string" ? b.hostName : undefined,
      meta: b.meta && typeof b.meta === "object" ? (b.meta as Record<string, unknown>) : undefined,
      ts: typeof b.ts === "string" || typeof b.ts === "number" ? b.ts : undefined,
    });
    return NextResponse.json({ event }, { status: 201 });
  } catch (err) {
    console.error("[api/audit] 写入失败：", err);
    return NextResponse.json({ error: "写入审计记录失败" }, { status: 500 });
  }
}

/** DELETE /api/audit?hostId=optional → { ok: true, removed } */
export async function DELETE(request: Request) {
  try {
    const url = new URL(request.url);
    const hostId = url.searchParams.get("hostId") || undefined;
    const removed = clearAudit(hostId);
    return NextResponse.json({ ok: true, removed });
  } catch (err) {
    console.error("[api/audit] 清空失败：", err);
    return NextResponse.json({ error: "清空审计记录失败" }, { status: 500 });
  }
}
