import type { NextRequest } from "next/server";
import { getHostPublic, updateHostStatus } from "@/lib/db";
import { testHostConnection } from "@/lib/ssh";
import { errorJson, json } from "@/lib/server/http.mjs";
import { emitAudit } from "@/lib/server/auditBus.mjs";

export const dynamic = "force-dynamic";

interface Ctx {
  params: Promise<{ id: string }>;
}

export async function POST(_request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  const existing = getHostPublic(id);
  if (!existing) return errorJson("主机不存在", 404);

  let result: { ok: boolean; latencyMs: number; error?: string; serverInfo?: string };
  try {
    result = await testHostConnection(id, 10000);
  } catch (err) {
    result = { ok: false, latencyMs: 0, error: err instanceof Error ? err.message : "连接测试失败" };
  }
  const host = updateHostStatus(id, result.ok ? "online" : "offline", result.error);
  emitAudit({
    type: result.ok ? "test" : "error",
    message: result.ok
      ? `测试连接成功：${existing.name}（${existing.username}@${existing.host}:${existing.port}，${result.latencyMs} ms）`
      : `测试连接失败：${existing.name}（${existing.username}@${existing.host}:${existing.port}）— ${result.error}`,
    hostId: id,
    hostName: existing.name,
    meta: { latencyMs: result.latencyMs, ok: result.ok },
  });
  return json({
    ok: result.ok,
    latencyMs: result.latencyMs,
    error: result.error,
    serverInfo: result.serverInfo,
    host: host || existing,
  });
}
