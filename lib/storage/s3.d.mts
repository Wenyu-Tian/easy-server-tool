import type { StorageProvider, StorageTestResult } from "./types";
import type { Readable } from "node:stream";

export interface S3TargetConfig {
  provider?: StorageProvider | string;
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket?: string;
  forcePathStyle?: boolean;
}

export function resolveEndpoint(conn: S3TargetConfig): string;
export function createS3Client(conn: S3TargetConfig): import("@aws-sdk/client-s3").S3Client;
export function testS3Connection(conn: S3TargetConfig): Promise<StorageTestResult>;
export function listBuckets(conn: S3TargetConfig): Promise<{ buckets: string[]; canList: boolean }>;
export function browseBucket(
  conn: S3TargetConfig,
  opts?: { bucket?: string; prefix?: string; delimiter?: string; continuationToken?: string; maxKeys?: number },
): Promise<{
  bucket: string;
  prefix: string;
  folders: { prefix: string; name: string }[];
  objects: { key: string; name: string; size: number; lastModified?: string; etag?: string; storageClass?: string }[];
  nextToken?: string;
  truncated: boolean;
}>;
export function listAllObjects(
  conn: S3TargetConfig,
  bucket: string,
  prefix?: string,
): Promise<{ key: string; size: number; lastModified?: string; etag?: string }[]>;
export function putFolderMarker(conn: S3TargetConfig, bucket: string, key: string): Promise<{ key: string }>;
export function deleteObjects(
  conn: S3TargetConfig,
  bucket: string,
  keys: string[],
  opts?: { recursive?: boolean },
): Promise<{ deleted: number; keys: string[]; expandedKeys: number; folders: string[] }>;
export function headObject(
  conn: S3TargetConfig,
  bucket: string,
  key: string,
): Promise<{ key: string; size: number; etag?: string; lastModified?: string; contentType?: string }>;
export function renameSingleObject(
  conn: S3TargetConfig,
  bucket: string,
  fromKey: string,
  toKey: string,
): Promise<{ fromKey: string; toKey: string; copied: number }>;
export function renameObject(
  conn: S3TargetConfig,
  bucket: string,
  fromKey: string,
  toKey: string,
): Promise<{ fromKey: string; toKey: string; copied: number }>;
export function presignGet(
  conn: S3TargetConfig,
  opts: { bucket?: string; key: string; expiresSec?: number; download?: boolean; filename?: string },
): Promise<{ url: string; bucket: string; key: string; expiresSec: number; expiresAt: string }>;
export function createS3Upload(
  client: unknown,
  params: {
    bucket: string;
    key: string;
    body: Readable | NodeJS.ReadableStream | Uint8Array | string | import("node:stream/web").ReadableStream;
    contentLength?: number;
    contentType?: string;
    partSize?: number;
    queueSize?: number;
    abortController?: AbortController;
  },
): {
  done(): Promise<Record<string, unknown>>;
  abort(): Promise<void>;
  on(event: string, listener: (progress: { loaded: number; total?: number }) => void): unknown;
  off(event: string, listener: (progress: { loaded: number; total?: number }) => void): unknown;
};
export function putEmptyObject(client: import("@aws-sdk/client-s3").S3Client, bucket: string, key: string, contentType?: string): Promise<unknown>;
export function getObjectStream(
  client: import("@aws-sdk/client-s3").S3Client,
  bucket: string,
  key: string,
): Promise<{
  body: Readable;
  contentLength: number;
  contentType: string;
  etag?: string;
  lastModified?: string;
}>;
export { normalizeS3Prefix };
