/** Worker B 路由通用辅助 */
import { getHostPublic } from "@/lib/db";
import type { HostPublic } from "@/lib/types";
import { emitAudit } from "@/lib/server/auditBus.mjs";
import { errorJson } from "@/lib/server/http.mjs";
import { FilesApiError, describeSftpError } from "./sftp";

export function toErrorResponse(err: unknown): Response {
  if (err instanceof FilesApiError) return errorJson(err.message, err.status);
  const { message, status } = describeSftpError(err);
  return errorJson(message, status >= 400 && status < 600 ? status : 500);
}

/** 校验 hostId 存在并返回主机安全视图 */
export function requireHost(hostId: unknown): HostPublic {
  const id = typeof hostId === "string" ? hostId.trim() : "";
  if (!id) throw new FilesApiError("缺少 hostId 参数", 400);
  const host = getHostPublic(id);
  if (!host) throw new FilesApiError("主机不存在，请刷新主机列表后重试", 404);
  return host;
}

export function audit(event: { type: string; message: string; hostId?: string; hostName?: string; meta?: Record<string, unknown> }) {
  try {
    emitAudit(event);
  } catch {
    /* 审计失败不影响主流程 */
  }
}

/** RFC 5987 / Content-Disposition 编码（中文文件名安全） */
export function contentDisposition(filename: string, disposition: "attachment" | "inline" = "attachment"): string {
  const fallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "download";
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/** 粗略 MIME 类型（下载预览用） */
const MIME: Record<string, string> = {
  txt: "text/plain; charset=utf-8", log: "text/plain; charset=utf-8", md: "text/markdown; charset=utf-8",
  json: "application/json; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8",
  ts: "text/plain; charset=utf-8", tsx: "text/plain; charset=utf-8", jsx: "text/plain; charset=utf-8",
  css: "text/css; charset=utf-8", html: "text/html; charset=utf-8", xml: "application/xml; charset=utf-8",
  yml: "text/plain; charset=utf-8", yaml: "text/plain; charset=utf-8", sh: "text/x-shellscript; charset=utf-8",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  pdf: "application/pdf", zip: "application/zip", gz: "application/gzip", tar: "application/x-tar",
  mp4: "video/mp4", mp3: "audio/mpeg", wasm: "application/wasm",
};
export function guessMime(filename: string): string {
  const ext = filename.toLowerCase().split(".").pop() || "";
  return MIME[ext] || "application/octet-stream";
}
