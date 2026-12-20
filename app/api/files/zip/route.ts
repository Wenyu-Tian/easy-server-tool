import type { NextRequest } from "next/server";
import { Readable } from "node:stream";
import { ZipArchive } from "archiver";
import { contentDisposition, requireHost, toErrorResponse } from "@/lib/panels/http";
import { FilesApiError, collectTree, normalizeRemotePath, sftpStat } from "@/lib/panels/sftp";
import { openSftpSession } from "@/lib/panels/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface ArchiveItem {
  name: string;
  remotePath: string;
  type: "file" | "dir" | "symlink";
  size: number;
  mtime: number;
}

/**
 * 将远程文件或目录打包为 zip 下载（流式）
 * GET /api/files/zip?hostId=...&path=/tmp/some-dir
 * 一次请求最多打包 2500 个文件，防止误操作占用过多资源。
 */
export async function GET(request: NextRequest) {
  let session: Awaited<ReturnType<typeof openSftpSession>> | null = null;
  try {
    const sp = request.nextUrl.searchParams;
    const host = requireHost(sp.get("hostId"));
    const target = normalizeRemotePath(sp.get("path"));
    if (target === "/") throw new FilesApiError("不能打包下载根目录，请选择具体目录", 400);

    session = await openSftpSession(host.id, 20000);
    const sftp = session.sftp;
    let st;
    try {
      st = await sftpStat(sftp, target);
    } catch {
      throw new FilesApiError("文件或目录不存在", 404);
    }
    const baseName = target.split("/").filter(Boolean).pop() || "archive";

    const zip = new ZipArchive({ zlib: { level: 6 } });
    const nodeStream = Readable.toWeb(zip as unknown as Readable) as unknown as ReadableStream<Uint8Array>;
    const s = session;
    session = null;

    const closeSession = () => {
      try {
        s.close();
      } catch {
        /* ignore */
      }
    };
    zip.on("end", closeSession);
    zip.on("error", closeSession);

    void (async () => {
      try {
        if (st.isDirectory()) {
          const items = (await collectTree(sftp, target, baseName, { maxEntries: 2500 })) as unknown as ArchiveItem[];
          const files = items.filter((e) => e.type === "file");
          const dirs = items.filter((e) => e.type === "dir");
          // 保留空目录结构
          for (const d of dirs) zip.append(Buffer.alloc(0), { name: d.name.endsWith("/") ? d.name : `${d.name}/` });
          if (files.length === 0 && dirs.length === 0) zip.append(Buffer.alloc(0), { name: `${baseName}/` });
          for (const f of files) {
            zip.append(sftp.createReadStream(f.remotePath), { name: f.name });
          }
        } else {
          zip.append(sftp.createReadStream(target), { name: baseName });
        }
        await zip.finalize();
      } catch (err) {
        try {
          zip.destroy(err instanceof Error ? err : new Error(String(err)));
        } catch {
          /* ignore */
        }
        closeSession();
      }
    })();

    return new Response(nodeStream, {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": contentDisposition(`${baseName}.zip`, "attachment"),
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    try {
      session?.close();
    } catch {
      /* ignore */
    }
    return toErrorResponse(err);
  }
}
