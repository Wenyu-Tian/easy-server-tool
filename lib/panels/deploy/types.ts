/** NEBULA Deploy 内置插件（nebula-deploy）：前端类型、状态文案与格式化工具 */

import type { HostPublic } from "@/lib/types";
import { formatDateTime } from "@/lib/utils";

export type NotifyType = "info" | "success" | "error";

/** 与宿主的 NativePanelProps 结构一致，保持面板自包含。 */
export interface DeployPanelProps {
  pluginId: string;
  panelId: string;
  hosts?: HostPublic[];
  hostId?: string;
  onNotify?: (msg: string, type?: NotifyType) => void;
  onNavigate?: (view: string) => void;
  onOpenHost?: (hostId: string) => void;
  onOpenPluginPanel?: (pluginId: string, panelId?: string) => void;
}

export type Tone = "emerald" | "cyan" | "amber" | "rose" | "slate" | "violet" | "sky";

export interface StatusMeta {
  label: string;
  tone: Tone;
}

/* ------------------------------ 概览 / 服务器 ------------------------------ */

export interface DeployServerInfo {
  serverId?: string;
  version?: string;
  runtimeMode?: string;
  runtimeBackend?: string;
  dockerAvailable?: boolean;
  systemdAvailable?: boolean;
  serverIp?: string;
  proxyPort?: number;
}

export interface DeployOverview {
  server?: DeployServerInfo | null;
  apps?: AppSummary[] | null;
  databases?: DbSummary[] | null;
  domains?: DomainInfo[] | null;
  pendingConfirmations?: number | null;
  snapshots?: number | null;
  audit?: AuditRow[] | null;
}

/* ------------------------------ 应用 ------------------------------ */

export interface AppSummary {
  appId: string;
  projectId?: string;
  name?: string;
  environment?: string;
  stack?: string;
  status?: string;
  currentVersion?: number;
  previousVersion?: number;
  url?: string;
  tempUrl?: string;
  port?: number;
  runtime?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface AppsListResponse {
  apps?: AppSummary[] | null;
  items?: AppSummary[] | null;
  total?: number;
}

export interface ChangedFlags {
  code?: boolean;
  deps?: boolean;
  config?: boolean;
}

export interface StageInfo {
  name?: string;
  status?: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  detail?: string;
}

export interface HealthResult {
  ok?: boolean;
  attempts?: number;
  durationMs?: number;
  statusCode?: number;
  lastError?: string;
}

export interface RollbackInfo {
  automatic?: boolean;
  toVersion?: number;
  reason?: string;
}

export interface DeploymentRecord {
  deployId: string;
  appId?: string;
  version?: number;
  kind?: string;
  status?: string;
  changed?: ChangedFlags | null;
  snapshotId?: string;
  errorCode?: string;
  errorMessage?: string;
  errorDetail?: unknown;
  health?: HealthResult | null;
  startedAt?: string;
  finishedAt?: string;
  rollback?: RollbackInfo | null;
  stages?: StageInfo[] | null;
  dataRecoveryAvailable?: boolean;
  recoverHint?: string;
}

export interface ReleaseVersion {
  version: number;
  bundleId?: string;
  stack?: string;
  status?: string;
  createdAt?: string;
  path?: string;
  hashes?: unknown;
}

export interface SnapshotDbInfo {
  dbId?: string;
  key?: string;
  engine?: string;
  file?: string;
  sha256?: string;
  size?: number;
  external?: boolean;
}

export interface SnapshotInfo {
  id: string;
  kind?: string;
  fromVersion?: number;
  label?: string;
  createdAt?: string;
  sizeBytes?: number;
  dbs?: SnapshotDbInfo[] | null;
  path?: string;
  expiresAt?: string;
}

export interface AppQuota {
  memoryMb?: number;
  cpu?: number;
  diskMb?: number;
  pids?: number;
}

export interface AppRuntimeInfo {
  runtime?: string;
  port?: number;
  dataSizeBytes?: number;
}

export interface AppDbBinding {
  key?: string;
  dbId?: string;
  name?: string;
  engine?: string;
  mode?: string;
  status?: string;
  env?: Record<string, string> | null;
}

export interface AppDetailResponse {
  app?: AppSummary | null;
  manifest?: string;
  versions?: ReleaseVersion[] | null;
  deployments?: DeploymentRecord[] | null;
  snapshots?: SnapshotInfo[] | null;
  domains?: DomainInfo[] | null;
  databases?: AppDbBinding[] | null;
  quota?: AppQuota | null;
  runtimeInfo?: AppRuntimeInfo | null;
}

export interface DeployResult {
  ok?: boolean;
  appId?: string;
  deployId?: string;
  version?: number;
  status?: string;
  health?: HealthResult | null;
  error?: { code?: string; message?: string } | null;
  message?: string;
  url?: string;
  tempUrl?: string;
  rollback?: RollbackInfo | null;
}

export interface AppLogsResponse {
  lines?: string[] | null;
  version?: number;
  truncated?: boolean;
}

export interface AppActionResponse {
  ok?: boolean;
  app?: AppSummary | null;
}

export interface SnapshotCreateResponse {
  ok?: boolean;
  snapshot?: SnapshotInfo | null;
}

export interface DeleteAppResponse {
  ok?: boolean;
  appId?: string;
  deleted?: boolean;
}

/* ------------------------------ 待确认 ------------------------------ */

export interface Confirmation {
  id: string;
  appId?: string;
  dbId?: string;
  tokenId?: string;
  user?: string;
  action?: string;
  title?: string;
  summary?: string;
  risk?: string;
  payload?: Record<string, unknown> | null;
  status?: string;
  requiresSecond?: boolean;
  secondConfirmedAt?: string;
  result?: Record<string, unknown> | null;
  errorCode?: string;
  errorDetail?: string;
  confirmUrl?: string;
  createdAt?: string;
  expiresAt?: string;
  decidedAt?: string;
  decidedBy?: string;
}

export interface ConfirmationsResponse {
  items?: Confirmation[] | null;
  total?: number;
}

export interface ConfirmationResponse {
  confirmation?: Confirmation | null;
}

export interface ApproveConfirmationResponse {
  ok?: boolean;
  confirmation?: Confirmation | null;
}

export interface RejectConfirmationResponse {
  ok?: boolean;
  status?: string;
  confirmation?: Confirmation | null;
}

/* ------------------------------ 令牌 ------------------------------ */

export interface TokenScopes {
  applications?: string[] | null;
  permissions?: unknown;
  domains?: unknown;
}

export interface TokenInfo {
  id: string;
  user?: string;
  name?: string;
  tier?: string;
  scopes?: TokenScopes | null;
  tokenPrefix?: string;
  prefix?: string;
  expiresAt?: string;
  revokedAt?: string;
  lastUsedAt?: string;
  createdAt?: string;
  expired?: boolean;
}

export interface TokensResponse {
  tokens?: TokenInfo[] | null;
  items?: TokenInfo[] | null;
  total?: number;
}

export interface CreateTokenResponse {
  ok?: boolean;
  token?: string;
  id?: string;
  info?: TokenInfo | null;
}

/* ------------------------------ 数据库 ------------------------------ */

export interface DbDumpInfo {
  count?: number;
  latestAt?: string;
}

export interface DbSummary {
  id: string;
  name?: string;
  engine?: string;
  mode?: string;
  status?: string;
  host?: string;
  port?: number;
  database?: string;
  username?: string;
  boundApps?: string[] | null;
  envNames?: string[] | null;
  sizeBytes?: number;
  engineVersion?: string;
  version?: string;
  quotaMb?: number;
  dumps?: DbDumpInfo | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface DatabasesResponse {
  items?: DbSummary[] | null;
  databases?: DbSummary[] | null;
  total?: number;
}

export interface DatabaseMutationResponse {
  ok?: boolean;
  database?: DbSummary | null;
}

export interface BackupInfo {
  id: string;
  dbId?: string;
  file?: string;
  sizeBytes?: number;
  sha256?: string;
  kind?: string;
  status?: string;
  createdAt?: string;
}

export interface BackupsResponse {
  items?: BackupInfo[] | null;
  total?: number;
}

export interface BackupCreateResponse {
  ok?: boolean;
  backup?: BackupInfo | null;
}

export interface RestoreResponse {
  ok?: boolean;
  restored?: boolean;
  dbId?: string;
  backupId?: string;
}

export interface QueryResult {
  engine?: string;
  columns?: string[] | null;
  rows?: unknown[][] | null;
  rowCount?: number;
  truncated?: boolean;
  limitApplied?: number;
  durationMs?: number;
  redactedColumns?: string[] | null;
  timeoutMs?: number;
}

/* ------------------------------ 域名 ------------------------------ */

export interface DomainCertInfo {
  issued?: boolean;
  expiresAt?: string;
  issuer?: string;
}

export interface DomainInfo {
  id: string;
  domain?: string;
  appId?: string;
  status?: string;
  dnsOk?: boolean;
  resolvedIps?: string[] | null;
  cert?: DomainCertInfo | null;
  httpsUrl?: string;
  httpUrl?: string;
  lastError?: string;
  lastCheckAt?: string;
  hint?: string;
}

export interface DomainsResponse {
  items?: DomainInfo[] | null;
  total?: number;
}

export interface DomainMutationResponse {
  ok?: boolean;
  domain?: DomainInfo | null;
  status?: string;
}

/* ------------------------------ 设置 / 审计 ------------------------------ */

export interface DeploySettings {
  acmeEmail?: string;
  serverIp?: string;
  autoHttps?: boolean;
  proxyPort?: number;
  snapshotRetentionCount?: number;
  backupRetentionDays?: number;
  allowExternalMigrations?: boolean;
  confirmTtlMinutes?: number;
}

export interface DeployRuntimeInfo {
  mode?: string;
  backend?: string;
  fake?: boolean;
  dockerAvailable?: boolean;
  systemdAvailable?: boolean;
}

export interface SettingsResponse {
  settings?: DeploySettings | null;
  runtime?: DeployRuntimeInfo | null;
}

export interface SettingsPatchResponse {
  ok?: boolean;
  settings?: DeploySettings | null;
}

export interface AuditRow {
  id: string;
  ts?: string;
  user?: string;
  actor?: string;
  tokenId?: string;
  appId?: string;
  action?: string;
  risk?: string;
  ok?: boolean;
  summary?: string;
  meta?: Record<string, unknown> | null;
}

export interface AuditResponse {
  items?: AuditRow[] | null;
  total?: number;
}

/* ------------------------------ 状态文案 ------------------------------ */

const FALLBACK: StatusMeta = { label: "未知", tone: "slate" };

function metaFor(map: Record<string, StatusMeta>, status: string | null | undefined): StatusMeta {
  const key = (status || "").trim();
  if (!key) return FALLBACK;
  return map[key] || FALLBACK;
}

const APP_STATUS: Record<string, StatusMeta> = {
  creating: { label: "创建中", tone: "cyan" },
  deploying: { label: "部署中", tone: "sky" },
  running: { label: "运行中", tone: "emerald" },
  stopped: { label: "已停止", tone: "slate" },
  failed: { label: "失败", tone: "rose" },
  rolled_back: { label: "已回滚", tone: "amber" },
};

const DB_STATUS: Record<string, StatusMeta> = {
  creating: { label: "创建中", tone: "cyan" },
  running: { label: "运行中", tone: "emerald" },
  stopped: { label: "已停止", tone: "slate" },
  error: { label: "异常", tone: "rose" },
  deleted: { label: "已删除", tone: "slate" },
};

const DOMAIN_STATUS: Record<string, StatusMeta> = {
  pending_dns: { label: "等待 DNS", tone: "amber" },
  verifying: { label: "验证中", tone: "sky" },
  issuing: { label: "签发证书中", tone: "cyan" },
  active: { label: "已启用", tone: "emerald" },
  dns_error: { label: "DNS 错误", tone: "rose" },
  issue_error: { label: "证书签发失败", tone: "rose" },
  renewing: { label: "续期中", tone: "sky" },
  unbound: { label: "已解绑", tone: "slate" },
};

const CONFIRM_STATUS: Record<string, StatusMeta> = {
  pending: { label: "待确认", tone: "amber" },
  approved: { label: "已批准", tone: "cyan" },
  rejected: { label: "已拒绝", tone: "slate" },
  expired: { label: "已过期", tone: "slate" },
  executing: { label: "执行中", tone: "sky" },
  executed: { label: "已执行", tone: "emerald" },
  failed: { label: "执行失败", tone: "rose" },
};

const DEPLOY_STATUS: Record<string, StatusMeta> = {
  pending: { label: "等待中", tone: "slate" },
  validating: { label: "校验中", tone: "sky" },
  snapshotting: { label: "快照中", tone: "sky" },
  migrating: { label: "迁移中", tone: "sky" },
  starting: { label: "启动中", tone: "cyan" },
  health_checking: { label: "健康检查中", tone: "cyan" },
  switching: { label: "切换中", tone: "cyan" },
  succeeded: { label: "成功", tone: "emerald" },
  failed: { label: "失败", tone: "rose" },
  rolled_back: { label: "已回滚", tone: "amber" },
};

const TOKEN_TIER: Record<string, StatusMeta> = {
  reader: { label: "只读 reader", tone: "sky" },
  deployer: { label: "部署 deployer", tone: "cyan" },
  admin: { label: "管理员 admin", tone: "violet" },
};

const RISK: Record<string, StatusMeta> = {
  auto: { label: "自动", tone: "emerald" },
  confirm: { label: "需确认", tone: "amber" },
  never: { label: "禁止", tone: "rose" },
};

const ACTION_LABELS: Record<string, string> = {
  recover: "恢复代码与数据",
  bind_domain: "绑定域名",
  unbind_domain: "解绑域名",
  db_restore: "恢复数据库备份",
  delete_app: "删除应用",
  db_delete: "删除数据库",
  deploy: "发布",
  rollback: "回滚",
  start: "启动应用",
  stop: "停止应用",
  restart: "重启应用",
  create_database: "创建数据库",
  create_external_db: "保存外部数据库",
  db_backup: "数据库备份",
  db_query: "只读查询",
  create_token: "创建部署令牌",
  revoke_token: "撤销部署令牌",
  update_settings: "更新设置",
  reject: "拒绝确认",
};

export function appStatusMeta(status?: string | null): StatusMeta {
  return metaFor(APP_STATUS, status);
}
export function dbStatusMeta(status?: string | null): StatusMeta {
  return metaFor(DB_STATUS, status);
}
export function domainStatusMeta(status?: string | null): StatusMeta {
  return metaFor(DOMAIN_STATUS, status);
}
export function confirmStatusMeta(status?: string | null): StatusMeta {
  return metaFor(CONFIRM_STATUS, status);
}
export function deployStatusMeta(status?: string | null): StatusMeta {
  return metaFor(DEPLOY_STATUS, status);
}
export function tokenTierMeta(tier?: string | null): StatusMeta {
  return metaFor(TOKEN_TIER, tier);
}
export function riskMeta(risk?: string | null): StatusMeta {
  return metaFor(RISK, risk);
}

export function actionLabel(action?: string | null): string {
  const key = (action || "").trim();
  if (!key) return "—";
  return ACTION_LABELS[key] || key;
}

export function engineLabel(engine?: string | null): string {
  const e = (engine || "").toLowerCase();
  if (e === "postgres" || e === "postgresql") return "PostgreSQL";
  if (e === "mysql" || e === "mariadb") return "MySQL";
  return engine || "—";
}

export function fmtTime(ts?: string | null): string {
  if (!ts) return "—";
  const v = formatDateTime(ts);
  return v === "-" ? ts : v;
}

export function fmtBytes(n?: number | null): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "—";
  if (n === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return i === 0 ? `${Math.round(v)} B` : `${v.toFixed(1)} ${units[i]}`;
}

/** 安全地把未知值转为数组（后端 null / 缺字段时不崩溃）。 */
export function asArray<T>(value: T[] | null | undefined): T[] {
  return Array.isArray(value) ? value : [];
}

/** 把未知 JSON 值转成可展示文本。 */
export function stringifyUnknown(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
