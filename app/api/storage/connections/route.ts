import type { NextRequest } from "next/server";
import { errorJson, json, readJsonBody } from "@/lib/server/http.mjs";
import { createConnection, listConnections } from "@/lib/storage/store.mjs";
import { auditStorage, storageErrorResponse, touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET /api/storage/connections → { connections: StorageConnectionPublic[] }（绝不返回 secretAccessKey） */
export async function GET() {
  try {
    touchStorageScheduler();
    return json({ connections: listConnections() });
  } catch (err) {
    return storageErrorResponse(err, 500);
  }
}

/** POST /api/storage/connections → 201 { connection } */
export async function POST(request: NextRequest) {
  const body = await readJsonBody(request);
  if (!body.ok) return errorJson(body.error, 400);
  try {
    touchStorageScheduler();
    const result = createConnection(body.data as unknown as Parameters<typeof createConnection>[0]);
    if (result.error || !result.connection) {
      return json({ error: result.error || "创建连接失败", errors: result.errors }, 400);
    }
    auditStorage({
      type: "storage",
      message: `新建对象存储连接「${result.connection.name}」（${result.connection.provider}）`,
      hostName: result.connection.name,
      meta: { connectionId: result.connection.id, provider: result.connection.provider, endpoint: result.connection.endpoint, bucket: result.connection.bucket },
    });
    return json({ connection: result.connection }, 201);
  } catch (err) {
    return storageErrorResponse(err, 400);
  }
}
