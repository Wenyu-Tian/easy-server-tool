import type { SchedulerStatus } from "./types";

export interface SchedulerState {
  intervalMs: number;
  startedAt: string;
  lastTickAt: string | null;
  ticking: boolean;
  runs: number;
  timer: ReturnType<typeof setInterval> | null;
  initialTimer: ReturnType<typeof setTimeout> | null;
}

export function getSchedulerStatus(): SchedulerStatus;
export function tickStorageScheduler(): Promise<{ skipped: boolean; checked?: number; due?: string[]; started?: string[]; errors?: string[] }>;
export function ensureStorageScheduler(): SchedulerState;
export function stopStorageScheduler(): boolean;
