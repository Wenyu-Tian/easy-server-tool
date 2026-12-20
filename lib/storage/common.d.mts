export class StorageError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status?: number, code?: string);
}
export function isCanceledError(err: unknown): boolean;
export function describeStorageError(err: unknown): { message: string; status: number };
export function describeRemoteError(err: unknown): { message: string; status: number };
export function normalizeS3Prefix(input: unknown): string;
export function joinS3Key(prefix: string, rel: string): string;
export function s3Basename(key: string): string;
export function sanitizeFilename(name: unknown): string;
export function validateObjectName(name: unknown): string;
export function formatBytesShort(bytes: number): string;
export function contentDisposition(filename: string, disposition?: "attachment" | "inline"): string;
export function guessMime(filename: string): string;
export function nowIso(): string;
export function sleep(ms: number): Promise<void>;
