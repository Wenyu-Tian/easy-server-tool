/** 批量执行共享类型（前后端通用，无 Node 依赖） */

export type BatchResultStatus = "pending" | "running" | "success" | "error" | "timeout";
export type BatchExecutionStatus = "running" | "done" | "canceled";

export interface BatchHostResult {
  hostId: string;
  hostName: string;
  host: string;
  status: BatchResultStatus;
  exitCode?: number;
  stdout: string;
  stderr: string;
  error?: string;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
}

export interface BatchCounts {
  success: number;
  error: number;
  timeout: number;
  running: number;
  pending: number;
}

export interface BatchExecution {
  id: string;
  command: string;
  startedAt: string;
  endedAt?: string;
  status: BatchExecutionStatus;
  total: number;
  finished: number;
  timeoutMs: number;
  concurrency: number;
  durationMs?: number;
  canceled?: boolean;
  interrupted?: boolean;
  results: BatchHostResult[];
}

export interface BatchExecutionSummary {
  id: string;
  command: string;
  startedAt: string;
  endedAt?: string;
  status: BatchExecutionStatus;
  total: number;
  finished: number;
  timeoutMs: number;
  concurrency: number;
  durationMs?: number;
  canceled?: boolean;
  counts: BatchCounts;
  hosts: {
    hostId: string;
    hostName: string;
    host: string;
    status: BatchResultStatus;
    exitCode?: number;
    durationMs?: number;
    error?: string;
  }[];
}
