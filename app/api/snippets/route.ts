import { NextResponse } from "next/server";
import { auditLog } from "@/lib/audit";
import { createSnippet, listSnippets } from "@/lib/snippets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/snippets → { snippets: Snippet[] } */
export async function GET() {
  try {
    return NextResponse.json({ snippets: listSnippets() }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("[api/snippets] 读取失败：", err);
    return NextResponse.json({ error: "读取快捷命令失败" }, { status: 500 });
  }
}

/** POST /api/snippets  body { name, command, description?, category?, tags? } → 201 { snippet } */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求体必须是合法的 JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "请求体格式无效" }, { status: 400 });
  }
  try {
    const res = createSnippet(body as Record<string, unknown>);
    if (res.error || !res.snippet) {
      return NextResponse.json({ error: res.error || "创建快捷命令失败" }, { status: 400 });
    }
    void auditLog({
      type: "snippet",
      message: `新建快捷命令「${res.snippet.name}」`,
      meta: { action: "create", snippetId: res.snippet.id, category: res.snippet.category },
    });
    return NextResponse.json({ snippet: res.snippet }, { status: 201 });
  } catch (err) {
    console.error("[api/snippets] 创建失败：", err);
    return NextResponse.json({ error: "创建快捷命令失败" }, { status: 500 });
  }
}
