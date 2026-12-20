import type { NextRequest } from "next/server";
import { json, readJsonBody } from "@/lib/server/http.mjs";
import { requireHost, toErrorResponse } from "@/lib/panels/http";
import { FilesApiError, joinRemote, normalizeRemotePath, sftpStat, validateName, withSftp } from "@/lib/panels/sftp";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  try {
    const body = await readJsonBody(request);
    if (!body.ok) throw new FilesApiError(body.error, 400);
    const host = requireHost(body.data.hostId);
    const parent = normalizeRemotePath(body.data.path || "/");
    const name = validateName(body.data.name);
    const target = joinRemote(parent, name);

    await withSftp(host.id, async (sftp) => {
      try {
        await sftpStat(sftp, parent);
      } catch {
        throw new FilesApiError("上级目录不存在", 404);
      }
      let exists = false;
      try {
        await sftpStat(sftp, target);
        exists = true;
      } catch {
        exists = false;
      }
      if (exists) throw new FilesApiError(`「${name}」已存在`, 409);
      await new Promise<void>((resolve, reject) => sftp.mkdir(target, (err) => (err ? reject(err) : resolve())));
    });

    return json({ ok: true, path: target, name }, 201);
  } catch (err) {
    return toErrorResponse(err);
  }
}
