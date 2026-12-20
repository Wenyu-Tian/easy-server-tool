/**
 * 可供下载/打包/上传等流式路由使用的 SFTP 会话（显式关闭）。
 */
import type { Client, SFTPWrapper } from "ssh2";
import { connectSsh, getHostConnectionConfig } from "@/lib/ssh";
import { describeSftpError, FilesApiError } from "./sftp";

export interface SftpSession {
  client: Client;
  sftp: SFTPWrapper;
  close(): void;
}

export async function openSftpSession(hostId: string, timeoutMs = 15000): Promise<SftpSession> {
  if (!hostId || typeof hostId !== "string") throw new FilesApiError("缺少 hostId 参数", 400);
  let client: Client;
  try {
    const creds = getHostConnectionConfig(hostId);
    client = await connectSsh(creds, timeoutMs);
  } catch (err) {
    const { message, status } = describeSftpError(err);
    throw new FilesApiError(message, status);
  }
  try {
    const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
      const timer = setTimeout(() => reject(new FilesApiError("打开 SFTP 子系统超时", 504)), timeoutMs);
      client.sftp((err, s) => {
        clearTimeout(timer);
        if (err) reject(new FilesApiError(`无法启动 SFTP 子系统：${err.message}`, 502));
        else resolve(s);
      });
    });
    sftp.on("error", () => {});
    let closed = false;
    return {
      client,
      sftp,
      close() {
        if (closed) return;
        closed = true;
        try {
          sftp.end?.();
        } catch {
          /* ignore */
        }
        try {
          client.end();
        } catch {
          /* ignore */
        }
        setTimeout(() => {
          try {
            client.destroy();
          } catch {
            /* ignore */
          }
        }, 800).unref?.();
      },
    };
  } catch (err) {
    try {
      client.end();
    } catch {
      /* ignore */
    }
    const { message, status } = describeSftpError(err);
    throw new FilesApiError(message, status);
  }
}
