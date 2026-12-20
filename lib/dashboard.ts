/**
 * 仪表盘共享类型（纯类型，无 Node 依赖；前端 Vite 构建可直接引用）。
 * 服务端指标采集逻辑已迁移至 Go 后端（internal/api/dashboard.go）。
 */
import type { AuditEvent } from "./audit-shared";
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
    /** 当前已连接的终端会话数 */
    connected: number;
    activeList: { id: string; hostId: string; hostName: string; status: string; startedAt: string }[];
    recent: SessionSummary[];
  };
  snippets: {
    total: number;
  };
  audit: {
    total: number;
    recent: AuditEvent[];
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
