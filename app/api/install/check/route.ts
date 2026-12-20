import type { NextRequest } from "next/server";
import { json, readJsonBody } from "@/lib/server/http.mjs";
import { requireHost, toErrorResponse } from "@/lib/panels/http";
import { describeSftpError, FilesApiError } from "@/lib/panels/sftp";
import { checkToolsForHost } from "@/lib/panels/installer";
import { getTool } from "@/lib/panels/installer-catalog";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function runCheck(hostId: unknown, toolIdsRaw: unknown) {
  const host = requireHost(hostId);
  let toolIds: string[] | undefined;
  if (Array.isArray(toolIdsRaw)) {
    const ids = toolIdsRaw.filter((x): x is string => typeof x === "string" && Boolean(getTool(x)));
    if (ids.length === 0) throw new FilesApiError("toolIds 不包含任何有效工具 ID", 400);
    if (ids.length > 50) throw new FilesApiError("单次最多检测 50 个工具", 400);
    toolIds = ids;
  }
  try {
    const { checks, platform } = await checkToolsForHost(host.id, toolIds);
    return json({
      hostId: host.id,
      hostName: host.name,
      checks,
      platform,
      checkedAt: new Date().toISOString(),
    });
  } catch (err) {
    const { message, status } = describeSftpError(err);
    throw new FilesApiError(message, status === 404 ? 404 : 502);
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await readJsonBody(request);
    if (!body.ok) throw new FilesApiError(body.error, 400);
    return await runCheck(body.data.hostId, body.data.toolIds);
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function GET(request: NextRequest) {
  try {
    const sp = request.nextUrl.searchParams;
    const toolIds = sp.get("toolIds") ? sp.get("toolIds")!.split(",").filter(Boolean) : undefined;
    return await runCheck(sp.get("hostId"), toolIds);
  } catch (err) {
    return toErrorResponse(err);
  }
}
