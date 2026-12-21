/**
 * 共享类型定义（前端与后端通用）
 */

export type AuthType = "password" | "privateKey";

export interface HostRecord {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  /** 仅服务端持有，绝不下发到浏览器 */
  password?: string;
  privateKey?: string;
  passphrase?: string;
  group: string;
  color: string;
  notes: string;
  /** 最近一次测试连接结果 */
  lastStatus?: "online" | "offline" | "unknown";
  lastCheckedAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

/** 下发给浏览器的安全视图（不含任何明文密钥） */
export interface HostPublic {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  hasPassword: boolean;
  hasKey: boolean;
  hasPassphrase: boolean;
  group: string;
  color: string;
  notes: string;
  lastStatus?: "online" | "offline" | "unknown";
  lastCheckedAt?: string;
  lastError?: string;
  /** SSH 主机密钥指纹（TOFU）信息，由 API 层从 kv 合并 */
  hostKeyFingerprint?: string;
  hostKeyStatus?: "trusted" | "pending" | "mismatch";
  hostKeyUpdatedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** SSH 主机密钥指纹记录（GET /api/hosts/{id}/hostkey） */
export interface HostKeyInfo {
  hostId: string;
  fingerprint?: string;
  keyType?: string;
  status?: "trusted" | "pending" | "mismatch";
  host?: string;
  port?: number;
  firstSeenAt?: string;
  lastVerifiedAt?: string;
  actualFingerprint?: string;
  lastMismatchAt?: string;
  policy?: "accept-new" | "strict" | "off";
}

export interface HostTestResult {
  ok: boolean;
  latencyMs?: number;
  error?: string;
  serverInfo?: string;
  host?: HostPublic;
  hostKeyFingerprint?: string;
  hostKeyMismatch?: boolean;
  hostKeyUntrusted?: boolean;
  hostKeyReason?: "mismatch" | "untrusted";
  expected?: string;
  actual?: string;
}

export interface HostInput {
  name: string;
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  /** 编辑时：保持原有密钥不变 */
  keepSecret?: boolean;
  group?: string;
  color?: string;
  notes?: string;
}

export interface SystemMetrics {
  timestamp: number;
  hostname: string;
  platform: string;
  release: string;
  arch: string;
  uptimeSec: number;
  loadAvg: [number, number, number];
  cpuCount: number;
  cpuUsagePercent: number;
  memTotal: number;
  memUsed: number;
  memPercent: number;
  diskTotal: number;
  diskUsed: number;
  diskPercent: number;
  nodeVersion: string;
}

export type SessionStatus = "connecting" | "connected" | "closed" | "error";

export interface SessionSummary {
  id: string;
  hostId: string;
  hostName: string;
  host: string;
  port: number;
  username: string;
  title: string;
  startedAt: string;
  endedAt?: string;
  status: SessionStatus;
  bytesIn: number;
  bytesOut: number;
  closeReason?: string;
  clientIp?: string;
}

export interface SessionLog extends SessionSummary {
  output: string;
  outputTruncated?: boolean;
}

export interface Snippet {
  id: string;
  name: string;
  command: string;
  description: string;
  category: string;
  tags: string[];
  /** 发送到终端时是否自动追加回车（默认 true） */
  appendEnter: boolean;
  /** send = 发送到终端执行；copy = 仅复制到剪贴板 */
  actionMode: "send" | "copy";
  createdAt: string;
  updatedAt: string;
}

export interface SnippetInput {
  name: string;
  command: string;
  description?: string;
  category?: string;
  tags?: string[] | string;
  appendEnter?: boolean;
  actionMode?: "send" | "copy";
}

export type InstallStatus = "installed" | "missing" | "partial" | "unknown";

export interface ToolCheckResult {
  toolId: string;
  status: InstallStatus;
  version?: string;
  path?: string;
  detail?: string;
  checkedAt: string;
}

export interface SoftwareTool {
  id: string;
  name: string;
  category: "ai" | "runtime" | "package-manager" | "dev" | "ops" | "utility";
  tagline: string;
  description: string;
  icon: string;
  color: string;
  /** 安装后在 SHELL 中可用的命令名 */
  bin: string;
  /** 用于解析版本的命令 */
  versionCmd: string;
  /** 是否标记为重点推荐 */
  featured?: boolean;
  /** 是否需要较新的 Node 运行时 */
  needsNode?: boolean;
  /** 安装完成后是否需要刷新 PATH（如 nvm） */
  postInstallNote?: string;
}

export interface ApiError {
  error: string;
}
