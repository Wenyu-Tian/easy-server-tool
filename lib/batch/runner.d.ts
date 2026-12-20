import type { BatchExecution, BatchExecutionSummary } from "./types";

export function createExecution(input: {
  hostIds?: unknown;
  command?: unknown;
  timeoutMs?: number;
  concurrency?: number;
  hosts?: Record<string, { name?: string; host?: string; port?: number; username?: string }>;
}): { error?: string; executionId?: string; execution?: BatchExecution };
export function getExecution(id: string): BatchExecution | null;
export function executionSummary(exec: BatchExecution): BatchExecutionSummary;
export function listExecutions(limit?: number): BatchExecutionSummary[];
export function cancelExecution(id: string): { error?: string; status?: number; execution?: BatchExecution; alreadyDone?: boolean; canceled?: boolean };
export function getRunnerInfo(): Record<string, unknown>;
