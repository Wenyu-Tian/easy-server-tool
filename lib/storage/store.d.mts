import type {
  BackupInput,
  BackupRunStatus,
  BackupTask,
  StorageConnectionInput,
  StorageConnectionPublic,
  StorageProvider,
  StorageStatus,
  TransferJob,
} from "./types";

export interface StorageConnectionCredentials extends StorageConnectionPublic {
  secretAccessKey: string;
}

export type StoreResult<T> = ({ [K in keyof T]: T[K] } & { error?: undefined; errors?: undefined; status?: undefined }) | { error: string; errors?: string[]; status?: number };

export function invalidateStorageCache(): void;
export function toPublicConnection(rec: unknown): StorageConnectionPublic | null;
export function listConnections(): StorageConnectionPublic[];
export function getConnectionPublic(id: string): StorageConnectionPublic | null;
export function getConnectionRecord(id: string): Record<string, unknown> | null;
export function getConnectionCredentials(id: string): StorageConnectionCredentials;
export function createConnection(input: StorageConnectionInput): { connection?: StorageConnectionPublic; error?: string; errors?: string[] };
export function updateConnection(id: string, input: Partial<StorageConnectionInput>): { connection?: StorageConnectionPublic; error?: string; errors?: string[]; status?: number };
export function deleteConnection(id: string): { ok?: boolean; connection?: StorageConnectionPublic; error?: string; status?: number };
export function updateConnectionStatus(id: string, status: "online" | "offline", error?: string): StorageConnectionPublic | null;

export function minBackupIntervalMinutes(): number;
export function listBackups(): BackupTask[];
export function listBackupRecords(): Array<Record<string, unknown>>;
export function getBackup(id: string): BackupTask | null;
export function getBackupRecord(id: string): Record<string, unknown> | null;
export function createBackup(input: BackupInput): { backup?: BackupTask; error?: string; errors?: string[] };
export function updateBackup(id: string, input: Partial<BackupInput>): { backup?: BackupTask; error?: string; errors?: string[]; status?: number };
export function deleteBackup(id: string): { ok?: boolean; backup?: BackupTask; error?: string; status?: number };
export function updateBackupRun(
  id: string,
  patch: { lastRunAt?: string; lastStatus?: BackupRunStatus; lastMessage?: string; nextRunAt?: string | null; updatedAt?: string },
): BackupTask | null;

export function persistJobs(): void;
export function listJobRecords(limit?: number): TransferJob[];
export function getJobRecord(id: string): TransferJob | null;
export function createJobRecord(data: Partial<TransferJob>): TransferJob;
export function appendJobLog(job: TransferJob, level: "info" | "success" | "warn" | "error", message: string): void;
export const MAX_LOGS: number;
