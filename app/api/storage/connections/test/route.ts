import type { NextRequest } from "next/server";
import { errorJson, json, readJsonBody } from "@/lib/server/http.mjs";
import { getConnectionCredentials } from "@/lib/storage/store.mjs";
import { testS3Connection } from "@/lib/storage/s3.mjs";
import { providerPreset } from "@/lib/storage/types";
import { touchStorageScheduler } from "@/lib/storage/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function normalizeEndpoint(raw: unknown, provider: string): string {
  let ep = typeof raw === "string" ? raw.trim() : "";
  if (!ep) return provider === "aws" ? "" : "";
  if (!/^https?:\/\//i.test(ep)) ep = `https://${ep}`;
  return ep.replace(/\/+$/, "");
}

/**
 * POST /api/storage/connections/test
 * 保存前测试连接（不写入存储）。body：StorageConnectionInput 草稿 + 可选 id（编辑已有连接时，
 * Secret 留空则使用已保存的密钥）。
 * → 200 { ok, latencyMs, buckets?, error? }
 */
export async function POST(request: NextRequest) {
  const body = await readJsonBody(request);
  if (!body.ok) return errorJson(body.error, 400);
  try {
    touchStorageScheduler();
    const b = body.data as Record<string, unknown>;
    let saved: ReturnType<typeof getConnectionCredentials> | null = null;
    const id = typeof b.id === "string" ? b.id.trim() : "";
    if (id) {
      try {
        saved = getConnectionCredentials(id);
      } catch {
        saved = null;
      }
    }
    const provider = (typeof b.provider === "string" && b.provider) || saved?.provider || "custom";
    const preset = providerPreset(provider);
    const endpoint = normalizeEndpoint(b.endpoint !== undefined ? b.endpoint : saved?.endpoint || "", provider);
    const region = (typeof b.region === "string" && b.region.trim()) || saved?.region || preset.defaultRegion;
    const accessKeyId = (typeof b.accessKeyId === "string" && b.accessKeyId.trim()) || saved?.accessKeyId || "";
    const typedSecret = typeof b.secretAccessKey === "string" ? b.secretAccessKey.trim() : "";
    const secretAccessKey = typedSecret || saved?.secretAccessKey || "";
    const bucket = (typeof b.bucket === "string" ? b.bucket.trim() : saved?.bucket || "").replace(/^\/+|\/+$/g, "");
    const forcePathStyle = b.forcePathStyle !== undefined ? Boolean(b.forcePathStyle) : Boolean(saved?.forcePathStyle ?? preset.forcePathStyle);

    if (!accessKeyId) return errorJson("Access Key ID 不能为空", 400);
    if (!secretAccessKey) return errorJson("Secret Access Key 不能为空", 400);
    if (!endpoint && provider !== "aws") return errorJson("Endpoint 不能为空", 400);

    const result = await testS3Connection({
      provider,
      endpoint,
      region,
      accessKeyId,
      secretAccessKey,
      bucket,
      forcePathStyle,
    });
    return json(result, 200);
  } catch (err) {
    return errorJson(err instanceof Error ? err.message : "测试连接失败", 500);
  }
}
