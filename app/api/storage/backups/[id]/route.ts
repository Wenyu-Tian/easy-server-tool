import type { NextRequest } from "next/server";
import { errorJson, json, readJsonBody } from "@/lib/server/http.mjs";
import { deleteBackup, getBackup, updateBackup } from "@/lib/storage/store.mjs";
import { auditStorage, storageErrorResponse, touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface Ctx {
  params: Promise<{ id: string }>;
}

/** GET /api/storage/backups/:id → { backup } */
export async function GET(_request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  try {
    touchStorageScheduler();
    const backup = getBackup(id);
    if (!backup) return errorJson("定时备份任务不存在", 404);
    return json({ backup });
  } catch (err) {
    return storageErrorResponse(err, 500);
  }
}

/** PATCH /api/storage/backups/:id → { backup } */
export async function PATCH(request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  const body = await readJsonBody(request);
  if (!body.ok) return errorJson(body.error, 400);
  try {
    touchStorageScheduler();
    const result = updateBackup(id, body.data as unknown as Partial<Parameters<typeof updateBackup>[1]>);
    if (result.error || !result.backup) {
      return json({ error: result.error || "更新备份任务失败", errors: result.errors }, result.status || 400);
    }
    auditStorage({
      type: "storage",
      message: `更新定时备份任务「${result.backup.name}」`,
      meta: {
        kind: "backup-update",
        backupId: id,
        enabled: result.backup.enabled,
        intervalMinutes: result.backup.intervalMinutes,
        prefix: result.backup.prefix,
      },
    });
    return json({ backup: result.backup });
  } catch (err) {
    return storageErrorResponse(err, 400);
  }
}

export async function PUT(request: NextRequest, ctx: Ctx) {
  return PATCH(request, ctx);
}

/** DELETE /api/storage/backups/:id → { ok: true, id } */
export async function DELETE(_request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  try {
    touchStorageScheduler();
    const result = deleteBackup(id);
    if (result.error || !result.ok) return errorJson(result.error || "删除备份任务失败", result.status || 404);
    auditStorage({
      type: "storage",
      message: `删除定时备份任务「${result.backup?.name || id}」`,
      meta: { kind: "backup-delete", backupId: id },
    });
    return json({ ok: true, id });
  } catch (err) {
    return storageErrorResponse(err, 500);
  }
}
