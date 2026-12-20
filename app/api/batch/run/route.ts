import type { NextRequest } from "next/server";
import { listHosts } from "@/lib/db";
import { auditLog } from "@/lib/audit";
import { errorJson, json, readJsonBody } from "@/lib/server/http.mjs";
import { createExecution } from "@/lib/batch/runner.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/batch/run  body { hostIds: string[], command: string, timeoutMs?, concurrency? } → 202 { executionId } */
export async function POST(request: NextRequest) {
  const body = await readJsonBody(request);
  if (!body.ok) return errorJson(body.error, 400);
  const src = (body.data || {}) as Record<string, unknown>;

  const rawHostIds = Array.isArray(src.hostIds) ? src.hostIds : [];
  const hostIds: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawHostIds) {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    hostIds.push(id);
  }
  if (hostIds.length === 0) return errorJson("请至少选择一台目标主机", 400);
  const command = typeof src.command === "string" ? src.command : "";
  if (!command.trim()) return errorJson("执行命令不能为空", 400);

  // 校验主机存在并构建元数据
  let hosts: ReturnType<typeof listHosts>;
  try {
    hosts = listHosts();
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "读取主机列表失败", 500);
  }
  const byId = new Map(hosts.map((h) => [h.id, h]));
  const missing = hostIds.filter((id) => !byId.has(id));
  if (missing.length > 0) {
    const names = missing.map((id) => byId.get(id)?.name || id).slice(0, 3).join("、");
    return errorJson(`主机不存在或已被删除：${names}${missing.length > 3 ? " 等" : ""}`, 400);
  }
  const hostMeta: Record<string, { name: string; host: string; port: number; username: string }> = {};
  for (const id of hostIds) {
    const h = byId.get(id)!;
    hostMeta[id] = { name: h.name, host: h.host, port: h.port, username: h.username };
  }

  const res = createExecution({
    hostIds,
    command,
    timeoutMs: typeof src.timeoutMs === "number" ? src.timeoutMs : undefined,
    concurrency: typeof src.concurrency === "number" ? src.concurrency : undefined,
    hosts: hostMeta,
  });
  if (res.error || !res.executionId) return errorJson(res.error || "创建批量执行任务失败", 400);

  const preview = command.replace(/\s+/g, " ").trim().slice(0, 60);
  const first = byId.get(hostIds[0]);
  try {
    void auditLog({
      type: "command",
      message: `批量执行: ${preview}${command.trim().length > 60 ? "…" : ""} (${hostIds.length} 台主机)`,
      hostId: first?.id,
      hostName: hostIds.length === 1 ? first?.name : `${first?.name || "多主机"} 等 ${hostIds.length} 台`,
      meta: {
        action: "batch-run",
        executionId: res.executionId,
        hostCount: hostIds.length,
        hostIds: hostIds.slice(0, 20),
        hostNames: hostIds.slice(0, 20).map((id) => byId.get(id)?.name || id),
        timeoutMs: res.execution?.timeoutMs,
        concurrency: res.execution?.concurrency,
        command: command.slice(0, 300),
      },
    });
  } catch {
    /* 审计失败不影响主流程 */
  }
  return json({ executionId: res.executionId, execution: res.execution }, 202);
}
