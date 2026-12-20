/**
 * 仪表盘服务端逻辑：本机系统指标采集、远程主机指标（SSH 执行 uptime/free/df 并解析）、总览聚合。
 */
import os from "node:os";
import fs from "node:fs";
import { listHosts, listSessions } from "./server/store.mjs";
import { listActiveSessions } from "./server/sessions.mjs";
import { withSsh, execSshCommand, describeSshError } from "./ssh";
import { listAudit } from "./audit";
import { listSnippets } from "./snippets";
import type { HostPublic, SessionSummary } from "./types";

export interface DashboardSystemMetrics {
  timestamp: number;
  hostname: string;
  platform: string;
  release: string;
  arch: string;
  uptimeSec: number;
  loadAvg: [number, number, number];
  cpuCount: number;
  cpuModel: string;
  cpuUsagePercent: number;
  memTotal: number;
  memUsed: number;
  memFree: number;
  memAvailable: number;
  memPercent: number;
  swapTotal: number;
  swapUsed: number;
  diskMount: string;
  diskTotal: number;
  diskUsed: number;
  diskAvailable: number;
  diskPercent: number;
  nodeVersion: string;
  currentTime: string;
}

export interface DashboardOverview {
  generatedAt: string;
  system: DashboardSystemMetrics;
  hosts: {
    total: number;
    online: number;
    offline: number;
    unknown: number;
    byGroup: { group: string; count: number; online: number }[];
    list: HostPublic[];
  };
  sessions: {
    total: number;
    active: number;
    /** 当前已连接的终端会话数（跨 Next.js 与 server.mjs 的 globalThis 注册表） */
    connected: number;
    activeList: { id: string; hostId: string; hostName: string; status: string; startedAt: string }[];
    recent: SessionSummary[];
  };
  snippets: {
    total: number;
  };
  audit: {
    total: number;
    recent: ReturnType<typeof listAudit>["events"];
  };
}

export interface RemoteHostStats {
  timestamp: number;
  uptimeText?: string;
  uptimeSec?: number;
  loadAvg: [number, number, number] | null;
  memTotalMb?: number;
  memUsedMb?: number;
  memFreeMb?: number;
  memAvailableMb?: number;
  memPercent?: number;
  diskTotal?: string;
  diskUsed?: string;
  diskAvail?: string;
  diskPercent?: number;
  diskMount?: string;
}

export interface RemoteHostStatsResult {
  hostId: string;
  ok: boolean;
  stats: RemoteHostStats | null;
  error?: string;
  latencyMs?: number;
  raw?: string;
}

const GLOBAL_KEY = "__nebula_dashboard_cache__";
const CPU_SAMPLE_MS = 150;
const LOCAL_CACHE_MS = 2000;
const MAX_OVERVIEW_HOSTS = 200;

interface CpuSnapshot {
  idle: number;
  total: number;
}

interface DashboardCache {
  cpuPrev?: CpuSnapshot;
  cpuPercent?: number;
  lastLocal?: { ts: number; data: DashboardSystemMetrics };
  cpuPending?: Promise<DashboardSystemMetrics> | null;
}

function cache(): DashboardCache {
  const g = globalThis as unknown as Record<string, DashboardCache | undefined>;
  if (!g[GLOBAL_KEY]) g[GLOBAL_KEY] = {};
  return g[GLOBAL_KEY] as DashboardCache;
}

function cpuSnapshot(): CpuSnapshot {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function clampPercent(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, round1(n)));
}

/** 读取根分区容量（fs.statfs）。失败时返回 0 值而不抛错。 */
function readDisk(mount = "/"): { total: number; used: number; available: number; percent: number } {
  try {
    const anyFs = fs as unknown as {
      statfs?: (path: string, cb: (err: NodeJS.ErrnoException | null, stats: Record<string, number>) => void) => void;
      statfsSync?: (path: string) => Record<string, number>;
    };
    if (typeof fs.statfsSync === "function") {
      const s = fs.statfsSync(mount);
      const bsize = Number(s.bsize) || 0;
      const blocks = Number(s.blocks) || 0;
      const bfree = Number(s.bfree) || 0;
      const bavail = Number(s.bavail) || 0;
      const total = blocks * bsize;
      const used = Math.max(0, (blocks - bfree) * bsize);
      const available = Math.max(0, bavail * bsize);
      const denom = used + available || total || 1;
      return { total, used, available, percent: clampPercent((used / denom) * 100) };
    }
    void anyFs;
  } catch {
    /* ignore */
  }
  return { total: 0, used: 0, available: 0, percent: 0 };
}

function readMemory(): { total: number; free: number; available: number; used: number; percent: number } {
  const total = os.totalmem();
  const free = os.freemem();
  let available = free;
  // Linux：/proc/meminfo 的 MemAvailable 更准确（free 不包含可回收缓存）
  try {
    if (process.platform === "linux") {
      const text = fs.readFileSync("/proc/meminfo", "utf8");
      const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(text);
      if (m) available = Math.min(total, Number(m[1]) * 1024);
      else {
        const fb = /^MemFree:\s+(\d+)\s+kB/m.exec(text);
        const cb = /^Cached:\s+(\d+)\s+kB/m.exec(text);
        if (fb) available = Math.min(total, (Number(fb[1]) + (cb ? Number(cb[1]) : 0)) * 1024);
      }
    }
  } catch {
    /* ignore */
  }
  const used = Math.max(0, total - available);
  return { total, free, available, used, percent: total > 0 ? clampPercent((used / total) * 100) : 0 };
}

function readSwap(): { total: number; used: number } {
  try {
    if (process.platform === "linux") {
      const text = fs.readFileSync("/proc/meminfo", "utf8");
      const t = /^SwapTotal:\s+(\d+)\s+kB/m.exec(text);
      const f = /^SwapFree:\s+(\d+)\s+kB/m.exec(text);
      if (t) {
        const total = Number(t[1]) * 1024;
        const free = f ? Number(f[1]) * 1024 : 0;
        return { total, used: Math.max(0, total - free) };
      }
    }
  } catch {
    /* ignore */
  }
  return { total: 0, used: 0 };
}

function collectSystemMetrics(cpuUsagePercent: number): DashboardSystemMetrics {
  const cpus = os.cpus();
  const load = os.loadavg();
  const mem = readMemory();
  const swap = readSwap();
  const disk = readDisk("/");
  const now = new Date();
  return {
    timestamp: now.getTime(),
    hostname: os.hostname(),
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    uptimeSec: Math.round(os.uptime()),
    loadAvg: [round2(load[0]), round2(load[1]), round2(load[2])],
    cpuCount: cpus.length || 1,
    cpuModel: (cpus[0]?.model || "Unknown CPU").replace(/\s+/g, " ").trim(),
    cpuUsagePercent: clampPercent(cpuUsagePercent),
    memTotal: mem.total,
    memUsed: mem.used,
    memFree: mem.free,
    memAvailable: mem.available,
    memPercent: mem.percent,
    swapTotal: swap.total,
    swapUsed: swap.used,
    diskMount: "/",
    diskTotal: disk.total,
    diskUsed: disk.used,
    diskAvailable: disk.available,
    diskPercent: disk.percent,
    nodeVersion: process.version,
    currentTime: now.toISOString(),
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * 获取本机系统指标。
 * CPU 使用率通过两次采样求差值；若有全局缓存（≤ 2 秒）会直接复用，
 * 并把“上一次采样”作为下一次的基线，因此连续轮询的 CPU 百分比更平滑准确。
 */
export async function getSystemMetrics(): Promise<DashboardSystemMetrics> {
  const c = cache();
  if (c.lastLocal && Date.now() - c.lastLocal.ts < LOCAL_CACHE_MS) return c.lastLocal.data;
  if (c.cpuPending) return c.cpuPending;

  const run = (async () => {
    const before = cpuSnapshot();
    const base = c.cpuPrev || before;
    await new Promise<void>((resolve) => setTimeout(resolve, CPU_SAMPLE_MS));
    const after = cpuSnapshot();
    const idleDelta = after.idle - (c.cpuPrev ? before.idle : base.idle);
    const totalDelta = after.total - (c.cpuPrev ? before.total : base.total);
    let percent = c.cpuPercent ?? 0;
    if (totalDelta > 0) {
      percent = clampPercent((1 - idleDelta / totalDelta) * 100);
    }
    c.cpuPrev = after;
    c.cpuPercent = percent;
    const data = collectSystemMetrics(percent);
    c.lastLocal = { ts: Date.now(), data };
    return data;
  })();
  c.cpuPending = run;
  try {
    return await run;
  } finally {
    c.cpuPending = null;
  }
}

/* ------------------------------ 远程主机指标 ------------------------------ */

const REMOTE_COMMAND = `LC_ALL=C sh -c 'uptime; echo "@@SPLIT@@"; free -m; echo "@@SPLIT@@"; df -h /'`;
const REMOTE_TIMEOUT_MS = 8000;

/** 解析 `LC_ALL=C uptime; free -m; df -h /` 的输出 */
export function parseRemoteStats(output: string): RemoteHostStats {
  const stats: RemoteHostStats = { timestamp: Date.now(), loadAvg: null };
  const sections = output.split("@@SPLIT@@");
  const uptimeText = (sections[0] || "").trim();
  const freeText = (sections[1] || "").trim();
  const dfText = (sections[2] || "").trim();

  // ---- uptime ----
  if (uptimeText) {
    const firstLine = uptimeText.split(/\r?\n/).find((l) => l.trim()) || "";
    stats.uptimeText = firstLine.trim();
    const loadMatch = /load averages?:\s*([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)/i.exec(firstLine);
    if (loadMatch) {
      stats.loadAvg = [Number(loadMatch[1]), Number(loadMatch[2]), Number(loadMatch[3])];
    }
    // 解析 up 时长：
    //   " up 3 days,  4:12,  2 users" / " up  4:12,  1 user" / " up 23 min" / " up 1:05"
    const upMatch = /\bup\s+(.*?)(?:,\s*\d+\s+users?|\s+load averages?:|$)/i.exec(firstLine);
    if (upMatch) {
      const upText = upMatch[1].trim();
      let sec = 0;
      const dayM = /(\d+)\s+days?/i.exec(upText);
      if (dayM) sec += Number(dayM[1]) * 86400;
      const hm = /(\d+):(\d+)/.exec(upText);
      if (hm) sec += Number(hm[1]) * 3600 + Number(hm[2]) * 60;
      const minM = /(\d+)\s+min/i.exec(upText);
      if (!hm && minM) sec += Number(minM[1]) * 60;
      if (sec > 0) stats.uptimeSec = sec;
    }
  }

  // ---- free -m ----
  const memLine = freeText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /^Mem:/i.test(l));
  if (memLine) {
    const parts = memLine.split(/\s+/).slice(1).map((v) => Number(v.replace(",", ".")));
    // total used free shared buff/cache available
    if (parts.length >= 3 && parts.slice(0, 3).every((n) => Number.isFinite(n))) {
      stats.memTotalMb = parts[0];
      stats.memUsedMb = parts[1];
      stats.memFreeMb = parts[2];
      // available 在部分老版本 free 中不存在
      const avail = parts.length >= 6 && Number.isFinite(parts[5]) ? parts[5] : parts[2];
      stats.memAvailableMb = avail;
      // 与 Linux free 的 used 口径保持一致：used = total - available
      const usedBasis = parts.length >= 6 ? Math.max(0, parts[0] - avail) : parts[1];
      stats.memUsedMb = usedBasis;
      stats.memPercent = parts[0] > 0 ? clampPercent((usedBasis / parts[0]) * 100) : 0;
    }
  }

  // ---- df -h / ----
  const dfLines = dfText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const dfRow = dfLines.length >= 2 ? dfLines[dfLines.length - 1] : "";
  if (dfRow) {
    const cols = dfRow.split(/\s+/);
    // Filesystem Size Used Avail Use% Mounted on（文件系统名可能含空格则取尾部 6 列）
    if (cols.length >= 6) {
      const tail = cols.slice(-6);
      if (tail[0] && tail[1] && tail[2] && tail[3] && /\d+%/.test(tail[4])) {
        stats.diskTotal = tail[1];
        stats.diskUsed = tail[2];
        stats.diskAvail = tail[3];
        stats.diskPercent = clampPercent(parseFloat(tail[4]));
        stats.diskMount = tail[5];
      }
    }
  }
  return stats;
}

/** 通过 SSH 在指定主机上执行 uptime/free/df 并解析；8 秒超时，失败优雅返回 ok:false + stats:null */
export async function getRemoteHostStats(hostId: string): Promise<RemoteHostStatsResult> {
  const started = Date.now();
  if (!hostId) return { hostId: "", ok: false, stats: null, error: "缺少 hostId" };
  try {
    const raw = await withSsh(
      hostId,
      async (client) => {
        const res = await execSshCommand(client, REMOTE_COMMAND, REMOTE_TIMEOUT_MS, { maxBytes: 64 * 1024 });
        return res.stdout || "";
      },
      REMOTE_TIMEOUT_MS,
    );
    const stats = parseRemoteStats(raw);
    return { hostId, ok: true, stats, latencyMs: Date.now() - started, raw: raw.slice(0, 1200) };
  } catch (err) {
    let message: string;
    try {
      message = describeSshError(err);
    } catch {
      message = err instanceof Error ? err.message : "连接失败";
    }
    return { hostId, ok: false, stats: null, error: message || "无法获取远程指标", latencyMs: Date.now() - started };
  }
}

/* ------------------------------ 总览聚合 ------------------------------ */

export async function getOverview(): Promise<DashboardOverview> {
  const system = await getSystemMetrics();
  let hosts: HostPublic[] = [];
  try {
    hosts = listHosts().slice(0, MAX_OVERVIEW_HOSTS);
  } catch {
    hosts = [];
  }
  const groupMap = new Map<string, { group: string; count: number; online: number }>();
  let online = 0;
  let offline = 0;
  let unknown = 0;
  for (const h of hosts) {
    const g = h.group || "未分组";
    if (!groupMap.has(g)) groupMap.set(g, { group: g, count: 0, online: 0 });
    const entry = groupMap.get(g)!;
    entry.count += 1;
    if (h.lastStatus === "online") {
      online += 1;
      entry.online += 1;
    } else if (h.lastStatus === "offline") offline += 1;
    else unknown += 1;
  }
  const byGroup = [...groupMap.values()].sort((a, b) => b.count - a.count || a.group.localeCompare(b.group, "zh-CN"));

  let sessions: SessionSummary[] = [];
  try {
    sessions = listSessions(500) as SessionSummary[];
  } catch {
    sessions = [];
  }
  let activeList: DashboardOverview["sessions"]["activeList"] = [];
  try {
    activeList = listActiveSessions().map((s) => ({
      id: s.id,
      hostId: s.hostId,
      hostName: s.hostName,
      status: s.status,
      startedAt: s.startedAt,
    }));
  } catch {
    activeList = [];
  }
  const active = sessions.filter((s) => s.status === "connected" || s.status === "connecting").length;
  const connected = activeList.filter((s) => s.status === "connected").length || active;
  const recentSessions = [...sessions]
    .sort((a, b) => String(b.startedAt || "").localeCompare(String(a.startedAt || "")))
    .slice(0, 8);

  let snippetTotal = 0;
  try {
    snippetTotal = listSnippets().length;
  } catch {
    snippetTotal = 0;
  }

  let auditRecent: DashboardOverview["audit"]["recent"] = [];
  let auditTotal = 0;
  try {
    const res = listAudit({ limit: 8 });
    auditRecent = res.events;
    auditTotal = res.total;
  } catch {
    auditRecent = [];
  }

  return {
    generatedAt: new Date().toISOString(),
    system,
    hosts: { total: hosts.length, online, offline, unknown, byGroup, list: hosts },
    sessions: { total: sessions.length, active, connected, activeList, recent: recentSessions },
    snippets: { total: snippetTotal },
    audit: { total: auditTotal, recent: auditRecent },
  };
}
