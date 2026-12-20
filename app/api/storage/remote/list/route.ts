import type { NextRequest } from "next/server";
import { errorJson, json } from "@/lib/server/http.mjs";
import { listRemoteDir } from "@/lib/storage/remote.mjs";
import { storageErrorResponse, touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/storage/remote/list?hostId=&path=
 * 通过 SFTP 列出远程目录（供传输 / 备份表单的路径选择器使用）。
 * → { hostId, hostName, path, parent, home?, entries: [{name,path,type,size,mtime}] }
 */
export async function GET(request: NextRequest) {
  try {
    touchStorageScheduler();
    const sp = request.nextUrl.searchParams;
    const hostId = (sp.get("hostId") || "").trim();
    if (!hostId) return errorJson("缺少 hostId 参数", 400);
    const path = sp.get("path") || "/";
    const result = await listRemoteDir(hostId, path);
    return json(result);
  } catch (err) {
    return storageErrorResponse(err, 502);
  }
}
