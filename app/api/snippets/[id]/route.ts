import { NextResponse } from "next/server";
import { auditLog } from "@/lib/audit";
import { deleteSnippet, getSnippet, updateSnippet } from "@/lib/snippets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

async function resolveId(context: RouteContext): Promise<string> {
  try {
    const p = await context.params;
    return p?.id ? decodeURIComponent(p.id) : "";
  } catch {
    return "";
  }
}

/** GET /api/snippets/:id → { snippet } */
export async function GET(_request: Request, context: RouteContext) {
  const id = await resolveId(context);
  if (!id) return NextResponse.json({ error: "缺少命令 ID" }, { status: 400 });
  const snippet = getSnippet(id);
  if (!snippet) return NextResponse.json({ error: "快捷命令不存在" }, { status: 404 });
  return NextResponse.json({ snippet }, { headers: { "Cache-Control": "no-store" } });
}

async function handleUpdate(request: Request, context: RouteContext) {
  const id = await resolveId(context);
  if (!id) return NextResponse.json({ error: "缺少命令 ID" }, { status: 400 });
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
    const res = updateSnippet(id, body as Record<string, unknown>);
    if (res.error || !res.snippet) {
      return NextResponse.json({ error: res.error || "更新快捷命令失败" }, { status: res.status || 400 });
    }
    void auditLog({
      type: "snippet",
      message: `更新快捷命令「${res.snippet.name}」`,
      meta: { action: "update", snippetId: res.snippet.id },
    });
    return NextResponse.json({ snippet: res.snippet });
  } catch (err) {
    console.error("[api/snippets/:id] 更新失败：", err);
    return NextResponse.json({ error: "更新快捷命令失败" }, { status: 500 });
  }
}

export async function PUT(request: Request, context: RouteContext) {
  return handleUpdate(request, context);
}

export async function PATCH(request: Request, context: RouteContext) {
  return handleUpdate(request, context);
}

/** DELETE /api/snippets/:id → { ok: true, snippet } */
export async function DELETE(_request: Request, context: RouteContext) {
  const id = await resolveId(context);
  if (!id) return NextResponse.json({ error: "缺少命令 ID" }, { status: 400 });
  try {
    const res = deleteSnippet(id);
    if (res.error || !res.snippet) {
      return NextResponse.json({ error: res.error || "删除快捷命令失败" }, { status: res.status || 400 });
    }
    void auditLog({
      type: "snippet",
      message: `删除快捷命令「${res.snippet.name}」`,
      meta: { action: "delete", snippetId: id },
    });
    return NextResponse.json({ ok: true, snippet: res.snippet });
  } catch (err) {
    console.error("[api/snippets/:id] 删除失败：", err);
    return NextResponse.json({ error: "删除快捷命令失败" }, { status: 500 });
  }
}
