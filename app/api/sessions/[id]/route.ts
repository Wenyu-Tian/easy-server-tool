import type { NextRequest } from "next/server";
import { deleteSession, deleteSessionOutput } from "@/lib/db";
import { errorJson, json } from "@/lib/server/http.mjs";
import { closeActiveSession } from "@/lib/server/sessions.mjs";

export const dynamic = "force-dynamic";

interface Ctx {
  params: Promise<{ id: string }>;
}

export async function DELETE(_request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  const active = closeActiveSession(id, "会话记录已删除");
  const removed = deleteSession(id);
  deleteSessionOutput(id);
  if (!removed && !active) return errorJson("会话不存在", 404);
  return json({ ok: true, id });
}
