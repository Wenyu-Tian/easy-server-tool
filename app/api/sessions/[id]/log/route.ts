import type { NextRequest } from "next/server";
import { getSession, readSessionOutput } from "@/lib/db";
import { errorJson, json } from "@/lib/server/http.mjs";

export const dynamic = "force-dynamic";

interface Ctx {
  params: Promise<{ id: string }>;
}

export async function GET(request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  const session = getSession(id);
  if (!session) return errorJson("会话不存在", 404);
  const { output, truncated } = readSessionOutput(id);
  if (request.nextUrl.searchParams.get("download") === "1") {
    const filename = `session-${id}.log`;
    const text = `# NEBULA Console 会话录制日志\n# 主机: ${session.hostName} (${session.username}@${session.host}:${session.port})\n# 开始: ${session.startedAt}\n# 结束: ${session.endedAt || "-"}\n# 关闭原因: ${session.closeReason || "-"}\n\n${output}`;
    return new Response(text, {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
      },
    });
  }
  return json({ session, output, truncated });
}
