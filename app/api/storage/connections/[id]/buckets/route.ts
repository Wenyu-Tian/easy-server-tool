import type { NextRequest } from "next/server";
import { json } from "@/lib/server/http.mjs";
import { getConnectionCredentials } from "@/lib/storage/store.mjs";
import { listBuckets } from "@/lib/storage/s3.mjs";
import { storageErrorResponse, touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface Ctx {
  params: Promise<{ id: string }>;
}

/** GET /api/storage/connections/:id/buckets → { buckets: string[], canList: boolean, bucket? } */
export async function GET(_request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  try {
    touchStorageScheduler();
    const creds = getConnectionCredentials(id);
    const result = await listBuckets(creds);
    return json({ ...result, bucket: creds.bucket || undefined });
  } catch (err) {
    return storageErrorResponse(err, 400);
  }
}
