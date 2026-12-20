import type { NextRequest } from "next/server";
import { json, readJsonBody } from "@/lib/server/http.mjs";
import { audit, requireHost, toErrorResponse } from "@/lib/panels/http";
import { FilesApiError, normalizeRemotePath, sftpLstat, validateName, withSftp } from "@/lib/panels/sftp";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  try {
    const body = await readJsonBody(request);
    if (!body.ok) throw new FilesApiError(body.error, 400);
    const host = requireHost(body.data.hostId);
    const oldPath = normalizeRemotePath(body.data.oldPath);
    if (oldPath === "/") throw new FilesApiError("不能重命名根目录", 400);

    let newPath: string;
    if (typeof body.data.newPath === "string" && body.data.newPath.trim()) {
      newPath = normalizeRemotePath(body.data.newPath);
    } else {
      const idx = oldPath.lastIndexOf("/");
      const parent = idx <= 0 ? "/" : oldPath.slice(0, idx);
      const newName = validateName(body.data.newName);
      newPath = parent === "/" ? `/${newName}` : `${parent}/${newName}`;
    }
    if (newPath === oldPath) throw new FilesApiError("新旧名称相同，无需重命名", 400);
    if (newPath === "/") throw new FilesApiError("目标路径无效", 400);
    if (oldPath.startsWith(`${newPath}/`)) throw new FilesApiError("不能把目录移动到其子目录中", 400);

    await withSftp(host.id, async (sftp) => {
      try {
        await sftpLstat(sftp, oldPath);
      } catch {
        throw new FilesApiError("源文件或目录不存在", 404);
      }
      let exists = false;
      try {
        await sftpLstat(sftp, newPath);
        exists = true;
      } catch {
        exists = false;
      }
      if (exists) throw new FilesApiError("目标名称已存在，请换一个名称", 409);
      await new Promise<void>((resolve, reject) => sftp.rename(oldPath, newPath, (err) => (err ? reject(err) : resolve())));
    });

    audit({
      type: "rename",
      message: `重命名 ${oldPath} 为 ${newPath}`,
      hostId: host.id,
      hostName: host.name,
      meta: { from: oldPath, to: newPath },
    });
    return json({ ok: true, oldPath, newPath });
  } catch (err) {
    return toErrorResponse(err);
  }
}
