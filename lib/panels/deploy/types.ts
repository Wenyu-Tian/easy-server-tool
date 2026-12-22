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
  /** 可选能力标记：后端 realtime 包提供 SSE 时设为 true（或通过 overview.features.sse）。 */
  sse?: boolean;
  features?: DeployFeatures | string[] | null;
}

/**
 * 前端可选 v1 能力标记（向后兼容 MVP 后端）。
 * TODO(v1-frontend): 与 realtime / ops / db-real 后端包合入后统一由 overview.features 提供；
 * 缺失时：交互型能力按默认实现并在 404 时优雅提示；SSE 仅在后端声明后启用（否则轮询兜底）。
 */
export interface DeployFeatures {
  sse?: boolean;
  preheat?: boolean;
  projects?: boolean;
  batch?: boolean;
  usage?: boolean;
  webhooks?: boolean;
  tokenRotate?: boolean;
  externalDbTest?: boolean;
  domainRenew?: boolean;
}

export interface DeployOverview {
  server?: DeployServerInfo | null;
  apps?: AppSummary[] | null;
  databases?: DbSummary[] | null;
  domains?: DomainInfo[] | null;
  pendingConfirmations?: number | null;
  snapshots?: number | null;
  audit?: AuditRow[] | null;
  /** 可选：后端 v1 能力标记（对象或字符串数组，如 ["sse","preheat"]）。 */
  features?: DeployFeatures | string[] | null;
}

/** 把后端返回的 features（对象 / 字符串数组 / 缺失）归一化为对象形式。 */
export function normalizeFeatures(
  raw: DeployFeatures | string[] | null | undefined,
  server?: DeployServerInfo | null,
): DeployFeatures {
  const out: DeployFeatures = {};
  const merge = (v: DeployFeatures | string[] | null | undefined) => {
    if (!v) return;
    if (Array.isArray(v)) {
      for (const k of v) {
        if (typeof k === "string" && k.trim()) {
          const key = k.trim();
          if (key === "sse" || key === "events" || key === "realtime") out.sse = true;
          else if (key === "preheat" || key === "versions") out.preheat = true;
          else if (key === "projects" || key === "batch") out.projects = true;
          else if (key === "usage" || key === "quota" || key === "metrics") out.usage = true;
          else if (key === "webhooks") out.webhooks = true;
          else if (key === "tokenRotate" || key === "token.rotate" || key === "tokens") out.tokenRotate = true;
          else if (key === "externalDbTest" || key === "externalDb") out.externalDbTest = true;
          else if (key === "domainRenew" || key === "renew") out.domainRenew = true;
          else if (key === "batch") out.batch = true;
        }
      }
      return;
    }
    if (typeof v === "object") {
      for (const k of Object.keys(v) as (keyof DeployFeatures)[]) {
        if (v[k]) out[k] = true;
      }
    }
  };
  merge(raw);
  merge(server?.features);
  if (server?.sse) out.sse = true;
  return out;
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
  /** 可选：后端若直接返回预热实例列表，前端启动时回填。 */
  preheats?: PreheatInstance[] | null;
}

/** ReleaseVersion 的可选 v1 扩展字段（后端 versions 接口或前端按 current/previous 推导）。 */
export interface VersionHistoryItem extends ReleaseVersion {
  current?: boolean;
  previous?: boolean;
  rollbackable?: boolean;
  summary?: string;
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
  stages?: StageInfo[] | null;
  dataRecoveryAvailable?: boolean;
  recoverHint?: string;
}

/** 版本预热（preheat）实例。字段按 CONTRACT 命名风格，后端返回 previewUrl/url/port 任一即可。 */
export interface PreheatInstance {
  id?: string;
  instanceId?: string;
  version: number;
  status?: string;
  port?: number;
  previewUrl?: string;
  url?: string;
  tempUrl?: string;
  startedAt?: string;
  expiresAt?: string;
  error?: string;
}

export interface PreheatResponse {
  ok?: boolean;
  preheat?: PreheatInstance | null;
  preview?: PreheatInstance | null;
  previewId?: string;
  version?: number;
  port?: number;
  previewUrl?: string;
  url?: string;
  message?: string;
}

export interface PreheatListResponse {
  items?: PreheatInstance[] | null;
  total?: number;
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
  /** 细化为动作子集：deploy / read / db / domain / admin 等（v1 realtime 包）。 */
  actions?: string[] | null;
  permissions?: unknown;
  domains?: unknown;
}

/** 令牌作用域动作选项（与 CONTRACT 工具分组对应）。 */
export const TOKEN_ACTION_OPTIONS: { key: string; label: string; desc: string }[] = [
  { key: "read", label: "只读 read", desc: "查看应用、日志、状态、域名检查、数据库概览与只读查询、用量与镜像列表" },
  { key: "deploy", label: "发布 deploy", desc: "发布、回滚普通版本、预热版本（兼容上传与迁移 dry-run）" },
  { key: "db", label: "数据库 db", desc: "数据库备份、恢复请求、只读查询、删除请求" },
  { key: "domain", label: "域名 domain", desc: "绑定/检查/解绑域名（提交待确认）" },
  { key: "admin", label: "管理 admin", desc: "创建/轮换令牌、删除应用、镜像导入等管理操作（仍受确认约束）" },
  { key: "upload", label: "上传 upload", desc: "分段上传、断点续传、产物查询与校验" },
  { key: "migrate", label: "迁移 migrate", desc: "迁移历史/计划/dry-run、快照列表" },
  { key: "usage", label: "用量 usage", desc: "应用资源用量与配额查询" },
  { key: "images", label: "镜像 images", desc: "运行时镜像列表、预拉取与离线导入" },
];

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
  /** v1：令牌被轮换后的替代令牌 ID / 来源令牌 ID（后端可选返回）。 */
  rotatedFrom?: string;
  rotatedTo?: string;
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

export interface RotateTokenResponse extends CreateTokenResponse {
  rotatedFrom?: string;
  oldTokenId?: string;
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
  /** v1（db-real 包，可选）：外部库连接状态/最近测试时间/只读统计。 */
  connected?: boolean;
  lastCheckedAt?: string;
  lastError?: string;
  tableCount?: number;
  rowCount?: number;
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

/** 外部数据库连接测试结果（v1 db-real 包：POST /databases/external/test 或 /databases/{id}/test）。 */
export interface ExternalDbTestResponse {
  ok?: boolean;
  reachable?: boolean;
  latencyMs?: number;
  version?: string;
  message?: string;
  error?: string;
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
  /** 可选：后端返回的备份保留策略。 */
  retention?: BackupRetention | null;
}

/** 备份保留策略（设置项 backupRetentionDays / 每日备份开关等）。 */
export interface BackupRetention {
  retentionDays?: number;
  backupRetentionDays?: number;
  dailyBackupEnabled?: boolean;
  dailyBackupTime?: string;
  lastRunAt?: string;
  nextRunAt?: string;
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
  daysLeft?: number;
  status?: string;
  renewing?: boolean;
  lastRenewedAt?: string;
  lastError?: string;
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
  /** 后端若直接返回的证书到期字段（与 cert.expiresAt 等价）。 */
  certExpiresAt?: string;
  /** 可选：DNS 期望配置（指导小白配置解析）。 */
  dns?: DomainDnsGuide | null;
}

export interface DomainDnsGuide {
  expected?: string;
  recordType?: string;
  recordName?: string;
  recordValue?: string;
  check?: string;
}

export interface DomainsResponse {
  items?: DomainInfo[] | null;
  total?: number;
}

export interface DomainMutationResponse {
  ok?: boolean;
  domain?: DomainInfo | null;
  status?: string;
  message?: string;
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

/* ------------------------------ 运维：用量 / 项目 / 批量 / Webhook ------------------------------ */

export interface ResourceMetric {
  used?: number;
  limit?: number;
  unit?: string;
  percent?: number;
}

export interface AppUsage {
  appId: string;
  name?: string;
  projectId?: string;
  projectName?: string;
  status?: string;
  /** 内存（MB；used 为实时采样，缺失时只显示配额） */
  memoryMb?: ResourceMetric | number;
  cpu?: ResourceMetric | number;
  /** 磁盘（MB 或字节；沿用后端返回单位，做自适应换算） */
  diskMb?: ResourceMetric | number;
  disk?: ResourceMetric | number;
  dataSizeBytes?: number;
  releaseSizeBytes?: number;
  backupSizeBytes?: number;
  logSizeBytes?: number;
  dbSizeBytes?: number;
  totalSizeBytes?: number;
  quota?: AppQuota | null;
  /** 是否已超配额（后端标记） */
  exceeded?: boolean;
  quotaExceeded?: boolean;
  overQuota?: boolean;
  warnings?: string[] | null;
  updatedAt?: string;
}

export interface UsageResponse {
  ok?: boolean;
  /** 系统级磁盘 */
  disk?: {
    totalBytes?: number;
    usedBytes?: number;
    freeBytes?: number;
    percent?: number;
    path?: string;
    low?: boolean;
  } | null;
  server?: {
    cpuPercent?: number;
    memoryPercent?: number;
    memoryTotalBytes?: number;
    memoryUsedBytes?: number;
    diskPercent?: number;
    diskTotalBytes?: number;
    diskFreeBytes?: number;
  } | null;
  thresholdPercent?: number;
  items?: AppUsage[] | null;
  apps?: AppUsage[] | null;
  total?: number;
  totalSizeBytes?: number;
}

export interface ProjectInfo {
  id: string;
  name?: string;
  appCount?: number;
  createdAt?: string;
  updatedAt?: string;
  description?: string;
}

export interface ProjectsResponse {
  items?: ProjectInfo[] | null;
  total?: number;
}

export interface BatchAppResult {
  appId: string;
  name?: string;
  ok?: boolean;
  status?: string;
  version?: number;
  message?: string;
  error?: { code?: string; message?: string } | string | null;
}

export interface BatchActionResponse {
  ok?: boolean;
  action?: string;
  results?: BatchAppResult[] | null;
  items?: BatchAppResult[] | null;
  succeeded?: number;
  failed?: number;
  total?: number;
  message?: string;
}

export type WebhookEventType =
  | "deploy.succeeded"
  | "deploy.failed"
  | "deploy.rolled_back"
  | "rollback"
  | "recover"
  | "db.backup.failed"
  | "db.backup.succeeded"
  | "domain.active"
  | "domain.error"
  | "quota.exceeded"
  | "confirmation.pending"
  | "token.rotated"
  | "app.created";

export const WEBHOOK_EVENT_OPTIONS: { key: WebhookEventType; label: string; desc: string }[] = [
  { key: "deploy.succeeded", label: "deploy.succeeded", desc: "发布成功" },
  { key: "deploy.failed", label: "deploy.failed", desc: "发布失败" },
  { key: "deploy.rolled_back", label: "deploy.rolled_back", desc: "自动/人工回滚" },
  { key: "recover", label: "recover", desc: "恢复代码与数据" },
  { key: "db.backup.failed", label: "db.backup.failed", desc: "数据库备份失败" },
  { key: "domain.active", label: "domain.active", desc: "域名 HTTPS 启用" },
  { key: "quota.exceeded", label: "quota.exceeded", desc: "配额超限" },
  { key: "confirmation.pending", label: "confirmation.pending", desc: "有新的待确认请求" },
];

export interface WebhookSubscription {
  id: string;
  name?: string;
  url: string;
  events?: string[] | null;
  enabled?: boolean;
  hasSecret?: boolean;
  secret?: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
  lastStatus?: string;
  lastDeliveryAt?: string;
  lastStatusCode?: number;
  failureCount?: number;
}

export interface WebhooksResponse {
  items?: WebhookSubscription[] | null;
  total?: number;
}

export interface WebhookMutationResponse {
  ok?: boolean;
  webhook?: WebhookSubscription | null;
  id?: string;
}

export interface WebhookDelivery {
  id: string;
  webhookId?: string;
  event?: string;
  eventType?: string;
  status?: string;
  statusCode?: number;
  attempt?: number;
  durationMs?: number;
  error?: string;
  requestBody?: string;
  responseBody?: string;
  createdAt?: string;
  deliveredAt?: string;
  nextRetryAt?: string;
}

export interface WebhookDeliveriesResponse {
  items?: WebhookDelivery[] | null;
  total?: number;
}

export interface WebhookTestResponse {
  ok?: boolean;
  status?: string;
  statusCode?: number;
  delivery?: WebhookDelivery | null;
  message?: string;
  error?: string;
}

/* ------------------------------ 实时事件（SSE / 兜底轮询） ------------------------------ */

export interface DeployEvent {
  id?: string | number;
  seq?: number;
  ts?: string;
  kind?: string;
  type?: string;
  appId?: string;
  deployId?: string;
  version?: number;
  status?: string;
  step?: string;
  level?: string;
  message?: string;
  line?: string;
  payload?: Record<string, unknown> | null;
}

export interface DeployStepLogEvent {
  seq: number;
  ts: string;
  kind: string;
  step?: string;
  status?: string;
  level?: string;
  message: string;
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
  rotate_token: "轮换部署令牌",
  update_settings: "更新设置",
  reject: "拒绝确认",
  preheat: "预热版本",
  batch_deploy: "批量发布",
  batch_rollback: "批量回滚",
  batch_start: "批量启动",
  batch_stop: "批量停止",
  webhook_create: "创建 Webhook",
  webhook_update: "更新 Webhook",
  webhook_delete: "删除 Webhook",
  webhook_test: "测试 Webhook",
  test_external_db: "测试外部数据库连接",
  create_project: "创建项目",
  update_quota: "更新配额",
};

/** 步骤名中文标签（部署/回滚/恢复/预热阶段）。 */
const STAGE_LABELS: Record<string, string> = {
  validate: "校验产物",
  validating: "校验产物",
  extract: "解包校验",
  snapshot: "创建快照",
  snapshotting: "创建快照",
  bind_db: "绑定数据库",
  migrate: "执行迁移",
  migrating: "执行迁移",
  start: "启动新版本",
  starting: "启动新版本",
  health: "健康检查",
  health_checking: "健康检查",
  switch: "切换流量",
  switching: "切换流量",
  stop: "停止旧版本",
  cleanup: "清理旧实例",
  finish: "完成",
  done: "完成",
  preheat: "预热版本",
  preheat_start: "预热启动",
  preheat_health: "预热健康检查",
  rollback: "回滚",
  switch_version: "切换代码版本",
  restore_data: "恢复数据目录",
  restore_db: "恢复数据库",
  queued: "排队中",
  pending: "等待中",
};

export function stageLabel(name?: string | null): string {
  const key = (name || "").trim();
  if (!key) return "步骤";
  return STAGE_LABELS[key] || STAGE_LABELS[key.toLowerCase()] || key;
}

export function eventLabel(kind?: string | null): string {
  const k = (kind || "").trim();
  const map: Record<string, string> = {
    step: "步骤",
    log: "日志",
    line: "日志",
    stdout: "日志",
    stderr: "错误输出",
    status: "状态",
    deploy: "部署",
    rollback: "回滚",
    recover: "恢复",
    done: "结束",
    end: "结束",
    error: "错误",
    confirmation: "待确认",
    confirmation_pending: "新待确认",
    domain: "域名",
    db: "数据库",
    heartbeat: "心跳",
    hello: "已连接",
  };
  return map[k.toLowerCase()] || k || "事件";
}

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
