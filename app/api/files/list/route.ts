import type { NextRequest } from "next/server";
import { json } from "@/lib/server/http.mjs";
import { requireHost, toErrorResponse } from "@/lib/panels/http";
import {
  FilesApiError,
  joinRemote,
  modeToPermissions,
  normalizeRemotePath,
  parentRemote,
  sftpReaddir,
  sftpReadlink,
  sftpStat,
  withSftp,
  type RemoteEntry,
} from "@/lib/panels/sftp";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    const sp = request.nextUrl.searchParams;
    const host = requireHost(sp.get("hostId"));
    const rawPath = sp.get("path") || "";
    const showHidden = sp.get("showHidden") !== "0" && sp.get("showHidden") !== "false";

    const result = await withSftp(host.id, async (sftp) => {
      let target: string;
      let home: string | undefined;
      try {
        const real = await new Promise<string>((resolve, reject) =>
          sftp.realpath(".", (e, p) => (e ? reject(e) : resolve(p))),
        );
        home = normalizeRemotePath(real);
      } catch {
        home = undefined;
      }
      if (!rawPath || rawPath === "." || rawPath === "~") target = home || "/";
      else if (rawPath.startsWith("~/")) target = normalizeRemotePath(`${home || "/"}/${rawPath.slice(2)}`);
      else target = normalizeRemotePath(rawPath);

      const st = await sftpStat(sftp, target);
      if (!st.isDirectory()) throw new FilesApiError("目标路径不是目录", 400);

      // 用 stat 取真实 size（部分 SFTP 服务器在 readdir 中返回 size=0）
      const dirStat = { size: Number(st.size) || 0 };
      const list = await sftpReaddir(sftp, target);
      const entries: RemoteEntry[] = [];
      for (const item of list) {
        const name = item.filename;
        if (!name || name === "." || name === "..") continue;
        if (Buffer.byteLength(name) > 1024) continue;
        const a = item.attrs;
        let type: RemoteEntry["type"];
        if (a.isSymbolicLink()) type = "symlink";
        else if (a.isDirectory()) type = "dir";
        else if (a.isFile()) type = "file";
        else type = "other";
        entries.push({
          name,
          path: joinRemote(target, name),
          type,
          size: Number(a.size) || 0,
          mtime: Math.floor((Number(a.mtime) || 0) * 1000),
          mode: Number(a.mode) & 0o7777,
          permissions: modeToPermissions(Number(a.mode) || 0, type),
          isHidden: name.startsWith("."),
        });
      }

      // 为前 40 个符号链接补充目标与有效性（不阻塞整体）
      const links = entries.filter((e) => e.type === "symlink").slice(0, 40);
      await Promise.all(
        links.map(async (entry) => {
          try {
            entry.target = await sftpReadlink(sftp, entry.path);
            const tst = await sftpStat(sftp, entry.path);
            entry.size = Number(tst.size) || 0;
            entry.mtime = Math.floor((Number(tst.mtime) || 0) * 1000);
            entry.mode = Number(tst.mode) & 0o7777;
            entry.permissions = modeToPermissions(Number(tst.mode) || 0, tst.isDirectory() ? "dir" : "file");
          } catch {
            /* 悬空链接：保留原始信息 */
          }
        }),
      );

      entries.sort((a, b) => {
        if (a.type === "dir" && b.type !== "dir") return -1;
        if (a.type !== "dir" && b.type === "dir") return 1;
        return a.name.localeCompare(b.name, "zh-CN", { numeric: true, sensitivity: "base" });
      });

      void dirStat;
      return {
        hostId: host.id,
        hostName: host.name,
        path: target,
        parent: parentRemote(target),
        home: home || "/",
        isRoot: target === "/",
        entries: showHidden ? entries : entries.filter((e) => !e.isHidden),
        total: entries.length,
      };
    });

    return json(result);
  } catch (err) {
    return toErrorResponse(err);
  }
}
