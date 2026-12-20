import type { NextRequest } from "next/server";
import { listSessions } from "@/lib/db";
import { json } from "@/lib/server/http.mjs";
import { listActiveSessions } from "@/lib/server/sessions.mjs";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const limitParam = Number(request.nextUrl.searchParams.get("limit") || "100");
  const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(500, limitParam)) : 100;
  return json({ sessions: listSessions(limit), active: listActiveSessions() });
}
