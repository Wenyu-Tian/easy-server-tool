import { NextResponse } from "next/server";
import { auditLog } from "@/lib/audit";
import { loadPresets } from "@/lib/snippets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/snippets/seed → 加载内置示例命令（跳过已存在的同名/同命令项） */
export async function POST() {
  try {
    const res = loadPresets(true);
    if (res.added > 0) {
      void auditLog({
        type: "snippet",
        message: `加载了 ${res.added} 条示例快捷命令`,
        meta: { action: "seed", added: res.added, skipped: res.skipped },
      });
    }
    return NextResponse.json({ ok: true, ...res });
  } catch (err) {
    console.error("[api/snippets/seed] 失败：", err);
    return NextResponse.json({ error: "加载示例命令失败" }, { status: 500 });
  }
}
