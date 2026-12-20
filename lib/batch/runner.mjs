// @ts-nocheck
/**
 * 批量执行（多主机命令执行）运行时。
 *
 * - 任务记录通过 globalThis.__nebula_batch__ 单例保存在内存中（跨 Next.js route bundle 共享）
 * - 最近 50 条执行历史落盘到 data/batch-history.json（输出截断，便于服务重启/刷新后查看）
 * - 使用 ssh2 直连（并发池），支持超时、取消、输出长度限制
 *
 * 导出：createExecution(input), getExecution(id), listExecutions(limit), cancelExecution(id),
 *       executionSummary(exec), getRunnerInfo()
 */
import crypto from "node:crypto";
import { connectSsh, describeSshError, getHostConnectionConfig } from "../server/ssh.mjs";
import { dataFile, readJsonFile, writeFileAtomic } from "../server/paths.mjs";

const GLOBAL_KEY = "__nebula_batch__";
const MAX_HISTORY = 50;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TIMEOUT_MS = 120000;
const DEFAULT_CONCURRENCY = 8;
const MAX_CONCURRENCY = 32;
const STDOUT_LIMIT = 200 * 1024;
const STDERR_LIMIT = 64 * 1024;
const HISTORY_STDOUT_LIMIT = 16 * 1024;
const HISTORY_STDERR_LIMIT = 8 * 1024;
const MAX_COMMAND_LENGTH = 16000;
const MAX_HOSTS = 200;

/** @typedef {"pending" | "running" | "success" | "error" | "timeout"} BatchResultStatus */

function state() {
  const g = /** @type {any} */ (globalThis);
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = { executions: new Map(), loaded: false, activeClients: new Map() };
  }
  const s = g[GLOBAL_KEY];
  if (!s.loaded) {
    s.loaded = true;
    loadHistoryInto(s);
  }
  return s;
}

function historyFile() {
  return dataFile("batch-history.json");
}

function truncate(text, limit) {
  const s = typeof text === "string" ? text : "";
  if (s.length <= limit) return s;
  return `${s.slice(0, limit)}\n…[输出过长已截断，共 ${s.length} 字符]`;
}

function loadHistoryInto(s) {
  try {
    const raw = readJsonFile(historyFile(), { executions: [] });
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.executions) ? raw.executions : [];
    // 文件中按时间正序或倒序都可能；统一按 startedAt 倒序加载，Map 中旧→新以便裁剪
    const sorted = list
      .filter((e) => e && typeof e === "object" && typeof e.id === "string")
      .sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
    for (const exec of sorted) {
      if (s.executions.has(exec.id)) continue;
      // 进程重启前仍在运行的任务标记为中断
      if (exec.status === "running") {
        exec.status = "done";
        exec.endedAt = exec.endedAt || new Date().toISOString();
        exec.interrupted = true;
        for (const r of exec.results || []) {
          if (r.status === "pending" || r.status === "running") {
            r.status = "error";
            r.error = r.error || "服务重启，任务已中断";
            r.endedAt = r.endedAt || exec.endedAt;
          }
        }
        exec.finished = (exec.results || []).filter((r) => r.status !== "pending" && r.status !== "running").length;
      }
      s.executions.set(exec.id, exec);
    }
    trimHistory(s);
  } catch (err) {
    console.warn("[batch] 读取历史失败：", err instanceof Error ? err.message : err);
  }
}

function trimHistory(s) {
  while (s.executions.size > MAX_HISTORY) {
    const oldest = s.executions.keys().next().value;
    if (oldest === undefined) break;
    s.executions.delete(oldest);
  }
}

function persistHistory(s) {
  try {
    const list = Array.from(s.executions.values()).map((exec) => ({
      ...exec,
      results: (exec.results || []).map((r) => ({
        ...r,
        stdout: truncate(r.stdout || "", HISTORY_STDOUT_LIMIT),
        stderr: truncate(r.stderr || "", HISTORY_STDERR_LIMIT),
      })),
    }));
    writeFileAtomic(historyFile(), JSON.stringify({ version: 1, executions: list }, null, 2));
  } catch (err) {
    console.warn("[batch] 写入历史失败：", err instanceof Error ? err.message : err);
  }
}

/** 给前端的执行摘要（不含完整输出） */
export function executionSummary(exec) {
  const counts = { success: 0, error: 0, timeout: 0, running: 0, pending: 0 };
  for (const r of exec.results || []) {
    if (r.status in counts) counts[r.status] += 1;
  }
  return {
    id: exec.id,
    command: exec.command,
    startedAt: exec.startedAt,
    endedAt: exec.endedAt,
    status: exec.status,
    total: exec.total,
    finished: exec.finished,
    timeoutMs: exec.timeoutMs,
    concurrency: exec.concurrency,
    durationMs: exec.durationMs,
    canceled: Boolean(exec.canceled),
    counts,
    hosts: (exec.results || []).map((r) => ({
      hostId: r.hostId,
      hostName: r.hostName,
      host: r.host,
      status: r.status,
      exitCode: r.exitCode,
      durationMs: r.durationMs,
      error: r.error,
    })),
  };
}

function newId() {
  return `batch_${crypto.randomBytes(8).toString("hex")}`;
}

/**
 * 在已连接的 client 上执行命令（自实现以分别限制 stdout/stderr 长度并在超时时强制关闭通道）
 * @param {any} client
 * @param {string} command
 * @param {number} timeoutMs
 * @returns {Promise<{ code: number, stdout: string, stderr: string, timedOut?: boolean }>}
 */
function execOnClient(client, command, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stream = null;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        stream?.close();
      } catch {
        /* ignore */
      }
      resolve({ code: -1, stdout, stderr, timedOut: true });
    }, Math.max(1, timeoutMs));
    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };
    try {
      client.exec(command, (err, s) => {
        if (err) return finish(reject, err);
        stream = s;
        if (settled) {
          try {
            s.close();
          } catch {
            /* ignore */
          }
          return;
        }
        try {
          s.end();
        } catch {
          /* ignore */
        }
        s.on("data", (d) => {
          if (stdout.length < STDOUT_LIMIT) {
            stdout += d.toString("utf8");
            if (stdout.length >= STDOUT_LIMIT) {
              stdout = truncate(stdout, STDOUT_LIMIT);
              stdoutTruncated = true;
            }
          } else if (!stdoutTruncated) {
            stdoutTruncated = true;
          }
        });
        s.stderr.on("data", (d) => {
          if (stderr.length < STDERR_LIMIT) {
            stderr += d.toString("utf8");
            if (stderr.length >= STDERR_LIMIT) {
              stderr = truncate(stderr, STDERR_LIMIT);
              stderrTruncated = true;
            }
          } else if (!stderrTruncated) {
            stderrTruncated = true;
          }
        });
        s.on("close", (code) => {
          finish(resolve, { code: typeof code === "number" ? code : 0, stdout, stderr });
        });
        s.on("error", (e) => {
          finish(reject, e);
        });
      });
    } catch (err) {
      finish(reject, err);
    }
  });
}

function settleResult(exec, result) {
  if (result.status === "pending" || result.status === "running") return;
  exec.finished = (exec.results || []).filter((r) => r.status !== "pending" && r.status !== "running").length;
}

async function runHost(exec, result, cancelFlag) {
  if (cancelFlag.canceled) {
    result.status = "error";
    result.error = "任务已取消，未执行";
    result.startedAt = new Date().toISOString();
    result.endedAt = result.startedAt;
    result.durationMs = 0;
    settleResult(exec, result);
    return;
  }
  const startedAtMs = Date.now();
  result.status = "running";
  result.startedAt = new Date(startedAtMs).toISOString();
  let client = null;

  const applyProgress = () => {
    result.endedAt = new Date().toISOString();
    result.durationMs = Date.now() - startedAtMs;
    settleResult(exec, result);
  };

  try {
    let creds;
    try {
      creds = getHostConnectionConfig(result.hostId);
    } catch (err) {
      if (err && err.code === "HOST_NOT_FOUND") throw Object.assign(new Error("主机不存在或已被删除"), { batchKind: "nohost" });
      throw err;
    }
    const connectTimeout = Math.min(exec.timeoutMs, 15000);
    try {
      client = await connectSsh(creds, connectTimeout);
    } catch (err) {
      if (cancelFlag.canceled) throw Object.assign(new Error("任务已取消"), { batchKind: "canceled" });
      if (/超时|timeout/i.test(String(err?.message || "")) && exec.timeoutMs <= 15000) {
        throw Object.assign(new Error(`连接超时（${exec.timeoutMs}ms）`), { batchKind: "timeout" });
      }
      throw err;
    }
    cancelFlag.clients.add(client);
    if (cancelFlag.canceled) {
      throw Object.assign(new Error("任务已取消"), { batchKind: "canceled" });
    }
    const elapsed = Date.now() - startedAtMs;
    const remaining = exec.timeoutMs - elapsed;
    if (remaining <= 0) {
      throw Object.assign(new Error(`命令执行超时（${exec.timeoutMs}ms）`), { batchKind: "timeout" });
    }
    const r = await execOnClient(client, exec.command, remaining);
    if (r.timedOut) {
      result.status = "timeout";
      result.error = `命令执行超时（${exec.timeoutMs}ms）`;
      result.stdout = r.stdout || "";
      result.stderr = r.stderr || "";
    } else if (cancelFlag.canceled) {
      // 取消时被强制中断的连接：若已正常结束则按结果记录
      result.stdout = r.stdout || "";
      result.stderr = r.stderr || "";
      result.exitCode = r.code;
      result.status = "error";
      result.error = "任务已取消，执行被中断";
    } else {
      result.stdout = r.stdout || "";
      result.stderr = r.stderr || "";
      result.exitCode = r.code;
      if (r.code === 0) {
        result.status = "success";
      } else {
        result.status = "error";
        result.error = `命令以退出码 ${r.code} 结束`;
      }
    }
  } catch (err) {
    const kind = err && err.batchKind;
    const rawMsg = err instanceof Error ? err.message : String(err);
    if (kind === "timeout" || /命令执行超时/.test(rawMsg)) {
      result.status = "timeout";
      result.error = kind === "timeout" ? rawMsg : `命令执行超时（${exec.timeoutMs}ms）`;
    } else {
      result.status = "error";
      if (kind === "canceled") result.error = "任务已取消，执行被中断";
      else if (kind === "nohost") result.error = "主机不存在或已被删除";
      else if (cancelFlag.canceled) result.error = "任务已取消，执行被中断";
      else result.error = describeSshError(err) || rawMsg;
    }
  } finally {
    if (client) {
      cancelFlag.clients.delete(client);
      try {
        client.end();
      } catch {
        /* ignore */
      }
    }
    applyProgress();
  }
}

/**
 * 创建并异步启动一个批量执行任务。
 * @param {{ hostIds: string[], command: string, timeoutMs?: number, concurrency?: number, hosts?: Record<string, { name: string, host: string, port: number, username: string }> }} input
 * @returns {{ error?: string, executionId?: string, execution?: any }}
 */
export function createExecution(input) {
  const src = input && typeof input === "object" ? input : {};
  const rawHostIds = Array.isArray(src.hostIds) ? src.hostIds : [];
  /** @type {string[]} */
  const hostIds = [];
  const seen = new Set();
  for (const id of rawHostIds) {
    const s = typeof id === "string" ? id.trim() : String(id ?? "").trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    hostIds.push(s);
  }
  if (hostIds.length === 0) return { error: "请至少选择一台目标主机" };
  if (hostIds.length > MAX_HOSTS) return { error: `一次最多对 ${MAX_HOSTS} 台主机执行命令` };
  const command = typeof src.command === "string" ? src.command : "";
  if (!command.trim()) return { error: "执行命令不能为空" };
  if (command.length > MAX_COMMAND_LENGTH) return { error: `命令过长（最多 ${MAX_COMMAND_LENGTH} 个字符）` };

  let timeoutMs = src.timeoutMs === undefined || src.timeoutMs === null || src.timeoutMs === "" ? DEFAULT_TIMEOUT_MS : Number(src.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) timeoutMs = DEFAULT_TIMEOUT_MS;
  timeoutMs = Math.max(100, Math.min(MAX_TIMEOUT_MS, Math.round(timeoutMs)));

  let concurrency = src.concurrency === undefined || src.concurrency === null || src.concurrency === "" ? DEFAULT_CONCURRENCY : Number(src.concurrency);
  if (!Number.isFinite(concurrency) || concurrency <= 0) concurrency = DEFAULT_CONCURRENCY;
  concurrency = Math.max(1, Math.min(MAX_CONCURRENCY, Math.round(concurrency)));

  const s = state();
  const hostMeta = src.hosts && typeof src.hosts === "object" ? src.hosts : {};
  const results = hostIds.map((hostId) => {
    const meta = hostMeta[hostId] || {};
    return {
      hostId,
      hostName: String(meta.name || hostId),
      host: String(meta.host || ""),
      status: /** @type {BatchResultStatus} */ ("pending"),
      stdout: "",
      stderr: "",
    };
  });
  const startedAt = new Date().toISOString();
  const exec = {
    id: newId(),
    command,
    startedAt,
    endedAt: undefined,
    status: /** @type {"running" | "done" | "canceled"} */ ("running"),
    total: results.length,
    finished: 0,
    results,
    timeoutMs,
    concurrency,
    canceled: false,
    durationMs: undefined,
  };
  s.executions.set(exec.id, exec);
  trimHistory(s);
  const cancelFlag = { canceled: false, clients: new Set() };
  s.activeClients.set(exec.id, cancelFlag);

  // 异步执行：立即返回 executionId
  const run = (async () => {
    try {
      let cursor = 0;
      const worker = async () => {
        while (true) {
          if (cancelFlag.canceled) return;
          const idx = cursor++;
          if (idx >= results.length) return;
          await runHost(exec, results[idx], cancelFlag);
        }
      };
      const workers = Array.from({ length: Math.min(concurrency, results.length) }, () => worker());
      await Promise.all(workers);
      if (cancelFlag.canceled) {
        // 未执行的 pending 结果统一标记
        for (const r of results) {
          if (r.status === "pending") {
            r.status = "error";
            r.error = "任务已取消，未执行";
            r.endedAt = new Date().toISOString();
            r.durationMs = 0;
          }
        }
        exec.status = "canceled";
      } else {
        exec.status = "done";
      }
      exec.endedAt = new Date().toISOString();
      exec.durationMs = Math.max(0, new Date(exec.endedAt).getTime() - new Date(exec.startedAt).getTime());
      exec.finished = results.filter((r) => r.status !== "pending" && r.status !== "running").length;
    } catch (err) {
      console.error("[batch] 执行异常：", err);
      exec.status = "done";
      exec.endedAt = exec.endedAt || new Date().toISOString();
      for (const r of results) {
        if (r.status === "pending" || r.status === "running") {
          r.status = "error";
          r.error = r.error || "执行器内部错误";
        }
      }
      exec.finished = results.filter((r) => r.status !== "pending" && r.status !== "running").length;
    } finally {
      s.activeClients.delete(exec.id);
      trimHistory(s);
      persistHistory(s);
    }
  })();
  // 避免未处理的 rejection
  run.catch(() => {});

  return { executionId: exec.id, execution: exec };
}

/** 获取任务详情 */
export function getExecution(id) {
  if (!id) return null;
  const s = state();
  return s.executions.get(id) || null;
}

/** 列出历史执行摘要（新的在前） */
export function listExecutions(limit = 20) {
  const s = state();
  const n = Math.max(1, Math.min(MAX_HISTORY, Number(limit) || 20));
  const all = Array.from(s.executions.values()).sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  return all.slice(0, n).map(executionSummary);
}

/** 取消执行：后续主机不再执行，正在执行的连接被强制中断 */
export function cancelExecution(id) {
  const s = state();
  const exec = s.executions.get(id);
  if (!exec) return { error: "执行任务不存在", status: 404 };
  if (exec.status !== "running") {
    return { execution: exec, alreadyDone: true };
  }
  const flag = s.activeClients.get(id);
  if (flag) {
    flag.canceled = true;
    for (const client of flag.clients) {
      try {
        // destroy 立即中断正在执行的通道（例如 sleep）
        if (typeof client.destroy === "function") client.destroy();
        else client.end();
      } catch {
        /* ignore */
      }
    }
  }
  exec.canceled = true;
  // 注意：最终 status 由执行循环设置为 canceled；这里不立即置 done
  return { execution: exec, canceled: true };
}

/** 运行器信息（供调试/文档） */
export function getRunnerInfo() {
  return {
    defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
    maxTimeoutMs: MAX_TIMEOUT_MS,
    defaultConcurrency: DEFAULT_CONCURRENCY,
    maxConcurrency: MAX_CONCURRENCY,
    stdoutLimit: STDOUT_LIMIT,
    stderrLimit: STDERR_LIMIT,
    maxHistory: MAX_HISTORY,
    historyFile: "data/batch-history.json",
  };
}
