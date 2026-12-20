/**
 * 网盘 / 对象存储（Storage）前后端共享类型与常量（纯类型/常量，无 Node 依赖）。
 */

export type StorageProvider = "aws" | "r2" | "minio" | "aliyun" | "tencent" | "custom";
export type StorageStatus = "unknown" | "online" | "offline";

export const STORAGE_PROVIDERS: StorageProvider[] = ["aws", "r2", "minio", "aliyun", "tencent", "custom"];

export interface ProviderPreset {
  value: StorageProvider;
  label: string;
  short: string;
  desc: string;
  /** 表单 Endpoint 输入框的 placeholder / 提示 */
  endpointHint: string;
  /** 选择该服务商时自动填充的默认 Endpoint（空字符串表示由后端按 Region 推导，仅 AWS 支持） */
  defaultEndpoint: string;
  defaultRegion: string;
  forcePathStyle: boolean;
  color: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    value: "aws",
    label: "AWS S3",
    short: "AWS S3",
    desc: "Amazon Simple Storage Service",
    endpointHint: "留空则按 Region 自动使用 https://s3.<region>.amazonaws.com",
    defaultEndpoint: "",
    defaultRegion: "us-east-1",
    forcePathStyle: false,
    color: "#fbbf24",
  },
  {
    value: "r2",
    label: "Cloudflare R2",
    short: "R2",
    desc: "零出口费用的 S3 兼容对象存储",
    endpointHint: "https://<accountid>.r2.cloudflarestorage.com",
    defaultEndpoint: "",
    defaultRegion: "auto",
    forcePathStyle: false,
    color: "#a78bfa",
  },
  {
    value: "minio",
    label: "MinIO",
    short: "MinIO",
    desc: "自托管高性能 S3 兼容存储",
    endpointHint: "http://127.0.0.1:9000",
    defaultEndpoint: "http://127.0.0.1:9000",
    defaultRegion: "us-east-1",
    forcePathStyle: true,
    color: "#f472b6",
  },
  {
    value: "aliyun",
    label: "阿里云 OSS",
    short: "阿里 OSS",
    desc: "Alibaba Cloud OSS（S3 兼容接口）",
    endpointHint: "https://oss-cn-hangzhou.aliyuncs.com",
    defaultEndpoint: "https://oss-cn-hangzhou.aliyuncs.com",
    defaultRegion: "oss-cn-hangzhou",
    forcePathStyle: false,
    color: "#fb923c",
  },
  {
    value: "tencent",
    label: "腾讯云 COS",
    short: "腾讯 COS",
    desc: "Tencent Cloud COS（S3 兼容接口）",
    endpointHint: "https://cos.ap-guangzhou.myqcloud.com",
    defaultEndpoint: "https://cos.ap-guangzhou.myqcloud.com",
    defaultRegion: "ap-guangzhou",
    forcePathStyle: false,
    color: "#60a5fa",
  },
  {
    value: "custom",
    label: "自定义 S3 兼容",
    short: "自定义",
    desc: "任何兼容 S3 API 的端点（Ceph / 华为 OBS / Backblaze B2 等）",
    endpointHint: "https://s3.example.com 或 http://127.0.0.1:9000",
    defaultEndpoint: "",
    defaultRegion: "us-east-1",
    forcePathStyle: true,
    color: "#22d3ee",
  },
];

export function providerPreset(provider: string | undefined | null): ProviderPreset {
  return PROVIDER_PRESETS.find((p) => p.value === provider) || PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1];
}

export function providerLabel(provider: string | undefined | null): string {
  return providerPreset(provider).label;
}

/** 下发给浏览器的安全视图（绝不包含 secretAccessKey） */
export interface StorageConnectionPublic {
  id: string;
  name: string;
  provider: StorageProvider;
  endpoint: string;
  region: string;
  accessKeyId: string;
  hasSecret: boolean;
  bucket: string;
  prefix: string;
  forcePathStyle: boolean;
  notes: string;
  color: string;
  createdAt: string;
  updatedAt: string;
  lastStatus: StorageStatus;
  lastCheckedAt?: string;
  lastError?: string;
}

export interface StorageConnectionInput {
  name: string;
  provider?: StorageProvider;
  endpoint?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  /** 编辑时：保持已保存的 Secret 不变 */
  keepSecret?: boolean;
  bucket?: string;
  prefix?: string;
  forcePathStyle?: boolean;
  notes?: string;
  color?: string;
}

export interface StorageFolder {
  prefix: string;
  name: string;
}

export interface StorageObject {
  key: string;
  name: string;
  size: number;
  lastModified?: string;
  etag?: string;
  storageClass?: string;
}

export interface BrowseResponse {
  connectionId: string;
  bucket: string;
  prefix: string;
  folders: StorageFolder[];
  objects: StorageObject[];
  nextToken?: string;
  truncated: boolean;
}

export interface StorageTestResult {
  ok: boolean;
  latencyMs: number;
  buckets?: string[];
  error?: string;
}

export interface PresignResponse {
  url: string;
  expiresAt: string;
  expiresSec: number;
  key: string;
  bucket: string;
}

export interface RemoteListEntry {
  name: string;
  path: string;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  mtime: number;
}

export interface RemoteListResponse {
  hostId: string;
  hostName?: string;
  path: string;
  parent: string;
  home?: string;
  entries: RemoteListEntry[];
}

export type TransferDirection = "to-cloud" | "to-host";
export type TransferStatus = "queued" | "running" | "success" | "failed" | "canceled";
export type TransferLogLevel = "info" | "success" | "warn" | "error";

export interface TransferLogEntry {
  ts: string;
  level: TransferLogLevel;
  message: string;
}

export interface TransferJob {
  id: string;
  status: TransferStatus;
  type: "transfer" | "backup";
  direction: TransferDirection;
  connectionId: string;
  connectionName: string;
  hostId: string;
  hostName: string;
  remotePath: string;
  prefix: string;
  bucket: string;
  totalBytes: number;
  transferredBytes: number;
  totalFiles: number;
  completedFiles: number;
  currentItem: string | null;
  message: string;
  error?: string;
  stats: { filesOk: number; filesFailed: number; bytesOk: number };
  logs: TransferLogEntry[];
  startedAt?: string;
  endedAt?: string;
  createdAt: string;
  backupId?: string;
}

export interface TransferInput {
  direction: TransferDirection;
  connectionId: string;
  hostId: string;
  /** to-cloud：远程源路径；to-host：远程目标目录 */
  remotePath: string;
  /** to-cloud：对象存储目标前缀；to-host：对象存储源文件 Key 或前缀 */
  prefix?: string;
  key?: string;
  bucket?: string;
}

export type BackupRunStatus = "idle" | "running" | "success" | "failed";

export interface BackupTask {
  id: string;
  name: string;
  enabled: boolean;
  connectionId: string;
  hostId: string;
  remotePath: string;
  prefix: string;
  intervalMinutes: number;
  lastRunAt?: string;
  lastStatus: BackupRunStatus;
  lastMessage?: string;
  nextRunAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BackupInput {
  name: string;
  enabled?: boolean;
  connectionId: string;
  hostId: string;
  remotePath: string;
  prefix?: string;
  intervalMinutes: number;
}

export interface SchedulerStatus {
  intervalMs: number;
  startedAt?: string;
  lastTickAt?: string | null;
  activeBackups?: number;
  testMode?: boolean;
  minIntervalMinutes?: number;
}

export interface StorageBackupsResponse {
  backups: BackupTask[];
  scheduler?: SchedulerStatus;
}
