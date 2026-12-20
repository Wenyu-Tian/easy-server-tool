import type { BackupTask, TransferInput, TransferJob } from "./types";

export function snapshotJob(job: TransferJob | null): TransferJob | null;
export function listTransferJobs(limit?: number): TransferJob[];
export function getTransferJob(jobId: string): TransferJob | null;
export function activeBackupCount(): number;
export function startTransferJob(input: TransferInput): TransferJob;
export function cancelTransferJob(jobId: string): TransferJob | null;
export function startBackupRun(
  backupId: string,
  opts?: { trigger?: "schedule" | "manual" | string },
): { backup?: BackupTask | null; job?: TransferJob; error?: string; status?: number };
