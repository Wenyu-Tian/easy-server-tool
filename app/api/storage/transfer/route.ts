import type { NextRequest } from "next/server";
import { errorJson, json, readJsonBody } from "@/lib/server/http.mjs";
import { listTransferJobs, startTransferJob } from "@/lib/storage/transfer.mjs";
import { storageErrorResponse, touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET /api/storage/transfer?limit=20 → { jobs: TransferJob[] } */
export async function GET(request: NextRequest) {
  try {
    touchStorageScheduler();
    const limit = Number(request.nextUrl.searchParams.get("limit") || 20);
    return json({ jobs: listTransferJobs(Number.isFinite(limit) ? limit : 20) });
  } catch (err) {
    return storageErrorResponse(err, 500);
  }
}

/**
 * POST /api/storage/transfer
 * body { direction: "to-cloud" | "to-host", connectionId, hostId, remotePath, prefix? | key?, bucket? }
 * → 202 { job }（后台执行，通过 GET /api/storage/transfer/:jobId 轮询进度）
 */
export async function POST(request: NextRequest) {
  const body = await readJsonBody(request);
  if (!body.ok) return errorJson(body.error, 400);
  try {
    touchStorageScheduler();
    const job = startTransferJob(body.data as unknown as Parameters<typeof startTransferJob>[0]);
    return json({ job }, 202);
  } catch (err) {
    return storageErrorResponse(err, 400);
  }
}
