// @ts-nocheck
/**
 * 定时备份调度器。
 *
 * - ensureStorageScheduler(): 通过 globalThis 守卫保证单进程只启动一次；每 STORAGE_SCHEDULER_INTERVAL_MS
 *   （默认 30000ms）检查一次到期任务（enabled && nextRunAt <= now），执行 to-cloud 备份。
 * - 首次调用任意 storage API 时惰性启动；server.mjs 启动时也会尝试调用（可选）。
 * - 同一时刻只启动一个备份任务（其余到期任务在下一个 tick 继续）。
 */
import { listBackupRecords } from "./store.mjs";
import { startBackupRun, activeBackupCount } from "./transfer.mjs";

const KEY = "__nebula_storage_scheduler__";

function resolveIntervalMs() {
  const raw = Number(process.env.STORAGE_SCHEDULER_INTERVAL_MS);
  if (Number.isFinite(raw) && raw >= 300) return Math.min(Math.floor(raw), 3600000);
  return 30000;
}

function isTestMode() {
  return process.env.NEBULA_STORAGE_TEST_MODE === "1";
}

export function getSchedulerStatus() {
  const g = globalThis;
  const state = g[KEY];
  return {
    intervalMs: state?.intervalMs ?? resolveIntervalMs(),
    startedAt: state?.startedAt,
    lastTickAt: state?.lastTickAt ?? null,
    activeBackups: activeBackupCount(),
    testMode: isTestMode(),
    minIntervalMinutes: isTestMode() ? 1 : 5,
  };
}

export async function tickStorageScheduler() {
  const g = globalThis;
  const state = g[KEY];
  if (state?.ticking) return { skipped: true, started: [] };
  if (state) state.ticking = true;
  const result = { skipped: false, checked: 0, due: [], started: [], errors: [] };
  try {
    const now = Date.now();
    let backups = [];
    try {
      backups = listBackupRecords();
    } catch (err) {
      result.errors.push(err instanceof Error ? err.message : String(err));
      return result;
    }
    result.checked = backups.length;
    const due = backups.filter(
      (b) => b && b.enabled && b.nextRunAt && new Date(b.nextRunAt).getTime() <= now && b.lastStatus !== "running",
    );
    result.due = due.map((b) => b.id);
    if (!due.length) return result;
    // 串行：已有备份正在运行时跳过，等下一个 tick 继续
    if (activeBackupCount() > 0) {
      result.skipped = true;
      return result;
    }
    for (const backup of due) {
      if (activeBackupCount() > 0) break;
      try {
        const r = startBackupRun(backup.id, { trigger: "schedule" });
        if (r && r.error) result.errors.push(`${backup.id}: ${r.error}`);
        else if (r && r.job) result.started.push(r.job.id);
      } catch (err) {
        result.errors.push(`${backup.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return result;
  } finally {
    if (state) {
      state.ticking = false;
      state.lastTickAt = new Date().toISOString();
      state.runs = (state.runs || 0) + 1;
    }
  }
}

/**
 * 惰性启动调度器（幂等）。返回内部状态对象。
 */
export function ensureStorageScheduler() {
  const g = globalThis;
  const existing = g[KEY];
  if (existing && existing.timer) return existing;
  const intervalMs = resolveIntervalMs();
  const state = {
    intervalMs,
    startedAt: new Date().toISOString(),
    lastTickAt: null,
    ticking: false,
    runs: 0,
    timer: null,
    initialTimer: null,
  };
  const safeTick = () => {
    tickStorageScheduler().catch((err) => {
      console.warn("[storage-scheduler] tick 失败：", err instanceof Error ? err.message : err);
    });
  };
  state.timer = setInterval(safeTick, intervalMs);
  state.timer.unref?.();
  state.initialTimer = setTimeout(safeTick, Math.min(1500, intervalMs));
  state.initialTimer.unref?.();
  g[KEY] = state;
  return state;
}

/** 停止调度器（测试 / 优雅关闭用） */
export function stopStorageScheduler() {
  const g = globalThis;
  const state = g[KEY];
  if (!state) return false;
  try {
    if (state.timer) clearInterval(state.timer);
    if (state.initialTimer) clearTimeout(state.initialTimer);
  } catch {
    /* ignore */
  }
  delete g[KEY];
  return true;
}
