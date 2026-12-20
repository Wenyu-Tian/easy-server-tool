import type { NextRequest } from "next/server";
import { json } from "@/lib/server/http.mjs";
import { getConnectionCredentials } from "@/lib/storage/store.mjs";
import { browseBucket } from "@/lib/storage/s3.mjs";
import { storageErrorResponse, touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface Ctx {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/storage/connections/:id/browse?prefix=&continuationToken=&delimiter=/&bucket=
 * → { connectionId, bucket, prefix, folders:[{prefix,name}], objects:[{key,name,size,lastModified,etag,storageClass}], nextToken?, truncated }
 */
export async function GET(request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  try {
    touchStorageScheduler();
    const creds = getConnectionCredentials(id);
    const sp = request.nextUrl.searchParams;
    const result = await browseBucket(creds, {
      prefix: sp.get("prefix") || "",
      continuationToken: sp.get("continuationToken") || undefined,
      delimiter: sp.has("delimiter") ? sp.get("delimiter") || "" : "/",
      bucket: sp.get("bucket") || undefined,
      maxKeys: sp.get("maxKeys") ? Number(sp.get("maxKeys")) : undefined,
    });
    return json({ connectionId: id, ...result });
  } catch (err) {
    return storageErrorResponse(err, 502);
  }
}
