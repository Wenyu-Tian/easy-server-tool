import type { NextRequest } from "next/server";
import { json, readJsonBody } from "@/lib/server/http.mjs";
import { audit, requireHost, toErrorResponse } from "@/lib/panels/http";
import { FilesApiError, normalizeRemotePath, removeRemoteTree, withSftp } from "@/lib/panels/sftp";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  try {
    const body = await readJsonBody(request);
    if (!body.ok) throw new FilesApiError(body.error, 400);
    const host = requireHost(body.data.hostId);
    const rawPaths = Array.isArray(body.data.paths) ? body.data.paths : [];
    const paths = Array.from(new Set(rawPaths.map((p) => normalizeRemotePath(p))));
    if (paths.length === 0) throw new FilesApiError("请选择要删除的文件或目录", 400);
    if (paths.length > 500) throw new FilesApiError("单次最多删除 500 项", 400);
    if (paths.includes("/")) throw new FilesApiError("禁止删除根目录", 400);

    const results: { path: string; ok: boolean; error?: string }[] = [];
    await withSftp(host.id, async (sftp) => {
      for (const p of paths) {
        try {
          await removeRemoteTree(sftp, p);
          results.push({ path: p, ok: true });
        } catch (err) {
          results.push({ path: p, ok: false, error: err instanceof Error ? err.message : "删除失败" });
        }
      }
    });

    const okCount = results.filter((r) => r.ok).length;
    for (const r of results.filter((x) => x.ok)) {
      audit({ type: "delete", message: `删除 ${r.path}`, hostId: host.id, hostName: host.name, meta: { path: r.path } });
    }
    const failed = results.filter((r) => !r.ok);
    if (okCount === 0 && failed.length > 0) {
      throw new FilesApiError(`删除失败：${failed[0].error || "未知错误"}`, 502);
    }
    return json({ ok: failed.length === 0, deleted: okCount, results });
  } catch (err) {
    return toErrorResponse(err);
  }
}
