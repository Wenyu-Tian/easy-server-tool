import type { NextRequest } from "next/server";
import { createHost, listHosts } from "@/lib/db";
import { errorJson, json, readJsonBody } from "@/lib/server/http.mjs";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return json({ hosts: listHosts() });
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "读取主机列表失败", 500);
  }
}

export async function POST(request: NextRequest) {
  const body = await readJsonBody(request);
  if (!body.ok) return errorJson(body.error, 400);
  try {
    const result = createHost(body.data);
    if (result.error || !result.host) return errorJson(result.error || "创建主机失败", 400);
    return json({ host: result.host }, 201);
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "创建主机失败", 500);
  }
}
