/** 数据库管理面板：API 类型与公共工具 */

import type { HostPublic } from "@/lib/types";

export type EngineId = "postgresql" | "mysql";
export type NotifyType = "info" | "success" | "error";

export interface DatabaseManagerPanelProps {
  pluginId?: string;
  panelId?: string;
  hosts?: HostPublic[];
  hostId?: string;
  onNotify?: (msg: string, type?: NotifyType) => void;
}

export interface DiskInfo {
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  totalHuman: string;
  usedHuman: string;
  usedPercent: number;
}

export interface ServerInfo {
  hostname: string;
  disk?: DiskInfo;
}

export interface EngineStatus {
  id: EngineId;
  name: string;
  installed: boolean;
  active: boolean;
  version?: string;
  serverVersion?: string;
  port?: number;
  socket?: string;
  dataDir?: string;
  sudoAvailable: boolean;
  canConnect: boolean;
  connectError?: string;
  databases?: number;
  mode: "local" | "custom";
  variant?: string;
  customHost?: string;
  customPort?: number;
  customUser?: string;
  note?: string;
}

export interface StatusResponse {
  hostId: string;
  engines: EngineStatus[];
  server: ServerInfo;
}

export interface CustomSession {
  sessionId: string;
  engine: EngineId;
  host: string;
  port: number;
  user: string;
  database?: string;
  serverVersion?: string;
  expiresAt?: string;
}

export interface ConnCtx {
  hostId: string;
  engine: EngineId;
  sid?: string;
  session?: CustomSession;
}

export interface DatabaseInfo {
  name: string;
  owner?: string;
  encoding?: string;
  collation?: string;
  sizeBytes: number;
  sizeHuman: string;
  tables?: number;
  description?: string;
  isSystem: boolean;
}

export interface DatabasesResponse {
  engine: EngineId;
  databases: DatabaseInfo[];
}

export interface TableInfo {
  schema: string;
  name: string;
  type: "table" | "view" | "materialized_view" | "sequence" | "foreign_table" | string;
  rows: number;
  sizeBytes: number;
  sizeHuman: string;
  comment?: string;
  columns?: number;
}

export interface TablesResponse {
  engine: EngineId;
  database: string;
  tables: TableInfo[];
}

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  defaultValue?: string | null;
  primaryKey: boolean;
  unique: boolean;
  comment?: string;
  maxLength?: number;
  autoIncrement: boolean;
}

export interface IndexInfo {
  name: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
  type?: string;
  definition?: string;
}

export interface ForeignKeyInfo {
  name: string;
  columns: string[];
  refSchema?: string;
  refTable: string;
  refColumns: string[];
  onDelete?: string;
}

export interface TableSchemaResponse {
  engine: EngineId;
  database: string;
  schema: string;
  table: string;
  type?: string;
  columns: ColumnInfo[];
  indexes: IndexInfo[];
  foreignKeys: ForeignKeyInfo[];
  ddl?: string;
  ddlGenerated?: boolean;
}

export interface ColumnType {
  name: string;
  type: string;
}

export interface TableDataResponse {
  engine: EngineId;
  database: string;
  schema: string;
  table: string;
  columns: string[];
  columnTypes: ColumnType[];
  rows: (string | null)[][];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  orderBy?: string;
  orderDir: "asc" | "desc";
  search?: string;
}

export interface QueryResult {
  ok: boolean;
  columns: string[];
  rows: (string | null)[][];
  rowCount: number;
  affectedRows?: number;
  durationMs: number;
  truncated: boolean;
  message?: string;
  readonly: boolean;
  engine: EngineId;
  database: string;
}

export interface UserInfo {
  name: string;
  host?: string;
  isAdmin: boolean;
  canLogin: boolean;
  passwordSet: boolean;
  privilegesCount: number;
  system: boolean;
  canCreateDb?: boolean;
}

export interface UsersResponse {
  engine: EngineId;
  users: UserInfo[];
}

export interface BackupInfo {
  file: string;
  database: string;
  sizeBytes: number;
  sizeHuman: string;
  mtime: number;
  createdAt: string;
  compressed: boolean;
}

export interface BackupsResponse {
  engine: EngineId;
  backups: BackupInfo[];
}

export interface BackupResult {
  ok: boolean;
  file: string;
  database: string;
  sizeBytes: number;
  sizeHuman: string;
  durationMs: number;
}

export const API_PREFIX = "/api/plugins/database-manager/api";

export class DbApiError extends Error {
  status: number;
  details?: string;
  constructor(message: string, status: number, details?: string) {
    super(message);
    this.name = "DbApiError";
    this.status = status;
    this.details = details;
  }
}

/** 发起 API 请求；HTTP 错误抛出 DbApiError（含 details）。 */
export async function dbRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_PREFIX}${path}`, {
      method,
      credentials: "same-origin",
      headers: {
        "X-Requested-With": "XMLHttpRequest",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new DbApiError("网络请求失败，请检查控制台服务是否在线", 0);
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const obj = (data || {}) as { error?: unknown; details?: unknown };
    const message = typeof obj.error === "string" ? obj.error : `请求失败（HTTP ${res.status}）`;
    const details = typeof obj.details === "string" ? obj.details : undefined;
    throw new DbApiError(message, res.status, details);
  }
  return data as T;
}

export function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message;
  return "发生未知错误";
}

export function errDetails(err: unknown): string {
  if (err instanceof DbApiError && err.details) return err.details;
  return "";
}

export function qs(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

export function ctxQuery(ctx: ConnCtx, extra?: Record<string, string | number | undefined | null>): string {
  return qs({ hostId: ctx.hostId, engine: ctx.engine, sid: ctx.sid, ...(extra || {}) });
}

/** 浏览器下载链接（用于备份下载，带 sid）。 */
export function downloadUrl(ctx: ConnCtx, file: string): string {
  return `${API_PREFIX}/backup/download${qs({ hostId: ctx.hostId, engine: ctx.engine, sid: ctx.sid, file })}`;
}

export const selectClass =
  "h-9 w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 py-1.5 text-sm text-slate-100 shadow-sm transition-all duration-200 hover:border-[rgba(148,178,255,0.28)] focus:border-cyan-400/65 focus:outline-none focus:ring-[3px] focus:ring-cyan-400/15 disabled:cursor-not-allowed disabled:opacity-50";

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return i === 0 ? `${Math.round(v)} B` : `${v.toFixed(1)} ${units[i]}`;
}

export function formatTime(input?: string | number | Date | null): string {
  if (input === undefined || input === null || input === "") return "—";
  const d = input instanceof Date ? input : typeof input === "number" ? new Date(input < 1e12 ? input * 1000 : input) : new Date(input);
  if (Number.isNaN(d.getTime())) return String(input);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function engineLabel(engine: EngineId): string {
  return engine === "postgresql" ? "PostgreSQL" : "MySQL";
}

export function privilegeLabel(p?: string): string {
  if (p === "readonly") return "只读";
  if (p === "custom") return "自定义";
  return "全部权限";
}

export function passwordStrength(pw: string): { label: string; score: number; tone: string } {
  let score = 0;
  if (pw.length >= 8) score++;
  if (pw.length >= 12) score++;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score++;
  if (/\d/.test(pw)) score++;
  if (/[^A-Za-z0-9]/.test(pw)) score++;
  if (!pw) return { label: "未输入", score: 0, tone: "text-slate-500" };
  if (pw.length < 8) return { label: "过弱（至少 8 位）", score: 1, tone: "text-rose-300" };
  if (score <= 2) return { label: "弱", score: 1, tone: "text-amber-300" };
  if (score === 3) return { label: "中", score: 2, tone: "text-cyan-300" };
  return { label: "强", score: 3, tone: "text-emerald-300" };
}

/** 判断 SQL 是否为只读查询类语句（用于前端决定是否弹写操作确认框）。 */
export function looksLikeQuerySQL(sql: string): boolean {
  const cleaned = sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*#.*$/gm, " ")
    .trim()
    .replace(/^\(+/, "")
    .trim();
  const m = /^([A-Za-z]+)/.exec(cleaned);
  const kw = (m ? m[1] : "").toUpperCase();
  return ["SELECT", "WITH", "SHOW", "EXPLAIN", "DESCRIBE", "DESC", "VALUES", "TABLE"].includes(kw);
}

export const SYSTEM_DATABASES: Record<EngineId, string[]> = {
  postgresql: ["postgres", "template0", "template1"],
  mysql: ["mysql", "information_schema", "performance_schema", "sys"],
};

export function isSystemDatabase(engine: EngineId, name: string): boolean {
  return SYSTEM_DATABASES[engine].includes(name.toLowerCase());
}

export function isSystemUser(engine: EngineId, name: string): boolean {
  const u = name.toLowerCase();
  if (engine === "postgresql") return u === "postgres" || u === "root" || u.startsWith("pg_");
  return u === "root" || u === "debian-sys-maint" || u.startsWith("mysql.");
}
