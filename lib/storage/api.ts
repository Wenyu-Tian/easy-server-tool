/**
 * 网盘 API 路由公共辅助：惰性启动调度器、统一错误响应、审计上报。
 */
import { errorJson } from "@/lib/server/http.mjs";
import { emitAudit } from "@/lib/server/auditBus.mjs";
import { describeStorageError } from "./common.mjs";
import { ensureStorageScheduler } from "./scheduler.mjs";

/** 每次 storage API 调用时惰性确保调度器已启动（幂等、不抛错） */
export function touchStorageScheduler(): void {
  try {
    ensureStorageScheduler();
  } catch (err) {
    console.warn("[storage] 启动调度器失败：", err instanceof Error ? err.message : err);
  }
}

/** 把任意错误转换为统一 `{ error: "中文" }` + 非 2xx 响应 */
export function storageErrorResponse(err: unknown, fallbackStatus = 500): Response {
  const { message, status } = describeStorageError(err);
  const code = typeof status === "number" && status >= 400 && status < 600 ? status : fallbackStatus;
  if (code >= 500) {
    console.warn("[storage] 请求失败：", message);
  }
  return errorJson(message, code);
}

export function auditStorage(event: {
  type: string;
  message: string;
  hostId?: string;
  hostName?: string;
  meta?: Record<string, unknown>;
}): void {
  try {
    emitAudit(event);
  } catch {
    /* 审计失败不影响主流程 */
  }
}
