import type { NextRequest } from "next/server";
import { errorJson, json, readJsonBody } from "@/lib/server/http.mjs";
import { createBackup, listBackups } from "@/lib/storage/store.mjs";
import { getSchedulerStatus } from "@/lib/storage/scheduler.mjs";
import { auditStorage, storageErrorResponse, touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET /api/storage/backups → { backups: BackupTask[], scheduler } */
export async function GET() {
  try {
    touchStorageScheduler();
    return json({ backups: listBackups(), scheduler: getSchedulerStatus() });
  } catch (err) {
    return storageErrorResponse(err, 500);
  }
}

/** POST /api/storage/backups → 201 { backup } */
export async function POST(request: NextRequest) {
  const body = await readJsonBody(request);
  if (!body.ok) return errorJson(body.error, 400);
  try {
    touchStorageScheduler();
    const result = createBackup(body.data as unknown as Parameters<typeof createBackup>[0]);
    if (result.error || !result.backup) {
      return json({ error: result.error || "创建备份任务失败", errors: result.errors }, 400);
    }
    auditStorage({
      type: "storage",
      message: `新建定时备份任务「${result.backup.name}」（每 ${result.backup.intervalMinutes} 分钟）`,
      meta: {
        kind: "backup-create",
        backupId: result.backup.id,
        connectionId: result.backup.connectionId,
        hostId: result.backup.hostId,
        remotePath: result.backup.remotePath,
        prefix: result.backup.prefix,
        intervalMinutes: result.backup.intervalMinutes,
      },
    });
    return json({ backup: result.backup }, 201);
  } catch (err) {
    return storageErrorResponse(err, 400);
  }
}
