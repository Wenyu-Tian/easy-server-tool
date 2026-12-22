/**
 * NEBULA Deploy 内置插件 Console API 薄封装。
 * 所有请求经宿主 lib/api.ts 的 api()（自动附带 X-Requested-With，并处理 401）；
 * 错误统一抛出 ApiRequestError，消息为服务端返回的中文 error 字段。
 */

import { api } from "@/lib/api";
import type {
  AppActionResponse,
  BatchAppResult,
  AppDetailResponse,
  AppLogsResponse,
  AppSummary,
  AppsListResponse,
  ApproveConfirmationResponse,
  AuditResponse,
  BackupCreateResponse,
  BackupsResponse,
  BatchActionResponse,
  ConfirmationResponse,
  ConfirmationsResponse,
  CreateTokenResponse,
  DatabaseMutationResponse,
  DatabasesResponse,
  DeleteAppResponse,
  DeployOverview,
  DeployResult,
  DeploySettings,
  DomainMutationResponse,
  DomainsResponse,
  ExternalDbTestResponse,
  PreheatListResponse,
  PreheatResponse,
  ProjectsResponse,
  QueryResult,
  RejectConfirmationResponse,
  RestoreResponse,
  RotateTokenResponse,
  SettingsPatchResponse,
  SettingsResponse,
  SnapshotCreateResponse,
  TokenInfo,
  TokensResponse,
  UsageResponse,
  WebhookDeliveriesResponse,
  WebhookMutationResponse,
  WebhookSubscription,
  WebhookTestResponse,
  WebhooksResponse,
} from "./types";

export const DEPLOY_API_BASE = "/api/plugins/nebula-deploy/api/console";

/** Console 事件流（SSE）地址：待确认/部署/域名/数据库事件推送（v1 realtime 包）。 */
export const CONSOLE_EVENTS_URL = `${DEPLOY_API_BASE}/events`;

/**
 * 某次部署的实时步骤/日志 SSE 地址（v1 realtime 包：GET /console/deployments/{deployId}/events）。
 * 不可用时前端自动降级为轮询。
 */
export function deployEventsUrl(_appId: string, deployId: string): string {
  return `${DEPLOY_API_BASE}/deployments/${seg(deployId)}/events`;
}

function seg(id: string): string {
  return encodeURIComponent(id);
}

function request<T>(path: string, init?: RequestInit): Promise<T> {
  return api<T>(`${DEPLOY_API_BASE}${path}`, init);
}

function post<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(path, { method: "POST", body: JSON.stringify(body ?? {}) });
}

function patch<T>(path: string, body: unknown): Promise<T> {
  return request<T>(path, { method: "PATCH", body: JSON.stringify(body) });
}

function del<T>(path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method: "DELETE" };
  if (body !== undefined) init.body = JSON.stringify(body);
  return request<T>(path, init);
}

/**
 * 明确表示“服务端未实现该可选能力”的错误码。
 * 普通 404（资源/应用/域名不存在等）不代表能力缺失，不能静默降级。
 */
const UNSUPPORTED_CODES = new Set([
  "ND_E_NOT_IMPLEMENTED",
  "ND_E_FEATURE_UNSUPPORTED",
  "ND_E_UNSUPPORTED",
  "ND_E_ENDPOINT_NOT_IMPLEMENTED",
]);

/**
 * 判断错误是否为“后端明确声明该可选能力尚未提供”。
 * 仅当 HTTP 501 或响应带有明确的 capability 错误码时返回 true；
 * 真实 404/405（资源不存在、路由错误等）返回 false，由 UI 显示具体 endpoint 错误。
 */
export function isUnsupportedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: unknown; code?: unknown };
  const status = typeof e.status === "number" ? e.status : 0;
  const code = typeof e.code === "string" ? e.code : "";
  if (code && UNSUPPORTED_CODES.has(code)) return true;
  if (status !== 501) return false;
  // 501 仅在带有明确 capability 标记（或无冲突业务码）时才视为能力未实现。
  return !code || UNSUPPORTED_CODES.has(code);
}


/* ------------------------------ 概览 ------------------------------ */

export function getOverview(): Promise<DeployOverview> {
  return request<DeployOverview>("/overview");
}

export function getHealth(): Promise<Record<string, unknown>> {
  return request<Record<string, unknown>>("/health");
}

/* ------------------------------ 应用 ------------------------------ */

export function listApps(): Promise<AppsListResponse> {
  return request<AppsListResponse>("/apps");
}

export function getApp(appId: string): Promise<AppDetailResponse> {
  return request<AppDetailResponse>(`/apps/${seg(appId)}`);
}

export function rollbackApp(appId: string, body: { toVersion?: number; reason?: string } = {}): Promise<DeployResult> {
  return post<DeployResult>(`/apps/${seg(appId)}/rollback`, body);
}

/* ------------------------------ v1：版本预热 / 版本列表 / 批量 ------------------------------ */

/** 列出某应用的版本历史（包含 current/previous 标记，取决于后端版本）。 */
export function getAppVersions(appId: string): Promise<{ items?: import("./types").ReleaseVersion[] | null; total?: number }> {
  return request(`/apps/${seg(appId)}/versions`);
}

/**
 * 预热指定版本（启动预览实例但不切流量）。
 * TODO(v1-frontend): 路径以 realtime 包最终实现为准；当前按 /apps/{appId}/preheat 调用，
 * 后端未提供时返回 404，界面会显示「后端尚未提供预热接口」的优雅降级提示。
 */
export function preheatVersion(appId: string, body: { version?: number } = {}): Promise<PreheatResponse> {
  return post<PreheatResponse>(`/apps/${seg(appId)}/preheat`, body);
}

/** 列出应用当前运行中的预热实例（realtime：GET /console/apps/{appId}/previews）。 */
export function listPreheats(appId: string): Promise<PreheatListResponse> {
  return request<PreheatListResponse>(`/apps/${seg(appId)}/previews`);
}

/** 停止预热实例（realtime：POST /console/apps/{appId}/previews/{previewId}/stop）。 */
export function stopPreheat(appId: string, instanceId: string): Promise<{ ok?: boolean }> {
  return post<{ ok?: boolean }>(`/apps/${seg(appId)}/previews/${seg(instanceId)}/stop`, {});
}

/** 回滚到指定版本（hemlper: 危险操作，UI 需弹窗确认）。 */
export function rollbackToVersion(appId: string, toVersion: number, reason?: string): Promise<DeployResult> {
  return rollbackApp(appId, { toVersion, reason: reason || "console rollback to version" });
}

/* ------------------------------ v1：运维（用量 / 项目 / 批量 / Webhook） ------------------------------ */

export function getUsage(): Promise<UsageResponse> {
  return request<UsageResponse>("/usage");
}

export function listProjects(): Promise<ProjectsResponse> {
  return request<ProjectsResponse>("/projects").catch(async (err) => {
    if (isUnsupportedError(err)) return { items: [], total: 0 };
    throw err;
  });
}

export function createProject(body: { name: string; description?: string }): Promise<{ ok?: boolean; project?: import("./types").ProjectInfo | null }> {
  return post("/projects", body);
}

/** 批量操作：action = start | stop | restart | rollback */
export function batchApps(
  action: "start" | "stop" | "restart" | "rollback",
  appIds: string[],
  body: Record<string, unknown> = {},
): Promise<BatchActionResponse> {
  return post<BatchActionResponse>("/batch", { action, appIds, ...body }).catch(async (err) => {
    if (isUnsupportedError(err)) return post<BatchActionResponse>("/apps/batch", { action, appIds, ...body });
    throw err;
  });
}

/**
 * 批量操作（带优雅降级）：优先调用后端批量接口；后端尚未提供（404/405/501）时，
 * 逐项调用单应用接口并汇总逐项结果（每项独立成功/失败）。返回 fallback=true 时由 UI 提示。
 */
export async function runBatchApps(
  action: "start" | "stop" | "restart" | "rollback",
  appIds: string[],
): Promise<{ res: BatchActionResponse; fallback: boolean }> {
  try {
    const res = await batchApps(action, appIds);
    return { res, fallback: false };
  } catch (err) {
    if (!isUnsupportedError(err)) throw err;
  }
  const out: BatchAppResult[] = [];
  for (const id of appIds) {
    try {
      if (action === "start") {
        await startApp(id);
        out.push({ appId: id, ok: true, message: "已启动" });
      } else if (action === "stop") {
        await stopApp(id);
        out.push({ appId: id, ok: true, message: "已停止" });
      } else if (action === "restart") {
        await restartApp(id);
        out.push({ appId: id, ok: true, message: "已重启" });
      } else {
        const rb = await rollbackApp(id, { reason: "console batch rollback" });
        if (rb.ok === false || rb.status === "failed") {
          out.push({ appId: id, ok: false, error: rb.error?.message || rb.message || "回滚失败" });
        } else {
          out.push({ appId: id, ok: true, version: rb.version, status: rb.status, message: rb.message || "已回滚" });
        }
      }
    } catch (e) {
      out.push({ appId: id, ok: false, error: errorMessageInner(e) });
    }
  }
  const failed = out.filter((r) => r.ok === false).length;
  return {
    res: { ok: failed === 0, action, results: out, succeeded: out.length - failed, failed, total: out.length },
    fallback: true,
  };
}

function errorMessageInner(err: unknown): string {
  if (err instanceof Error) return err.message;
  return "操作失败";
}

export function listWebhooks(): Promise<WebhooksResponse> {
  return request<WebhooksResponse>("/webhooks");
}

export function createWebhook(body: {
  name?: string;
  url: string;
  events: string[];
  enabled?: boolean;
  secret?: string;
}): Promise<WebhookMutationResponse> {
  return post<WebhookMutationResponse>("/webhooks", body);
}

export function updateWebhook(
  id: string,
  body: Partial<Pick<WebhookSubscription, "name" | "url" | "events" | "enabled" | "secret">>,
): Promise<WebhookMutationResponse> {
  return patch<WebhookMutationResponse>(`/webhooks/${seg(id)}`, body);
}

export function deleteWebhook(id: string): Promise<{ ok?: boolean }> {
  return del<{ ok?: boolean }>(`/webhooks/${seg(id)}`);
}

export function testWebhook(id: string): Promise<WebhookTestResponse> {
  return post<WebhookTestResponse>(`/webhooks/${seg(id)}/test`, {});
}

export function listWebhookDeliveries(id: string, limit = 30): Promise<WebhookDeliveriesResponse> {
  return request<WebhookDeliveriesResponse>(`/webhooks/${seg(id)}/deliveries?limit=${encodeURIComponent(String(limit))}`);
}

export function createSnapshot(appId: string, label: string): Promise<SnapshotCreateResponse> {
  return post<SnapshotCreateResponse>(`/apps/${seg(appId)}/snapshots`, { label });
}

export function getAppLogs(appId: string, lines = 300, version?: number): Promise<AppLogsResponse> {
  const q = `lines=${encodeURIComponent(String(lines))}${version ? `&version=${encodeURIComponent(String(version))}` : ""}`;
  return request<AppLogsResponse>(`/apps/${seg(appId)}/logs?${q}`);
}

export function startApp(appId: string): Promise<AppActionResponse> {
  return post<AppActionResponse>(`/apps/${seg(appId)}/start`, {});
}

export function stopApp(appId: string): Promise<AppActionResponse> {
  return post<AppActionResponse>(`/apps/${seg(appId)}/stop`, {});
}

export function restartApp(appId: string): Promise<AppActionResponse> {
  return post<AppActionResponse>(`/apps/${seg(appId)}/restart`, {});
}

export function deleteApp(appId: string, deleteData: boolean): Promise<DeleteAppResponse> {
  return del<DeleteAppResponse>(`/apps/${seg(appId)}`, { confirm: true, secondConfirm: true, deleteData });
}

export type { AppSummary };

/* ------------------------------ 待确认 ------------------------------ */

export function listConfirmations(status: "pending" | "all" = "pending"): Promise<ConfirmationsResponse> {
  return request<ConfirmationsResponse>(`/confirmations?status=${encodeURIComponent(status)}`);
}

export function getConfirmation(id: string): Promise<ConfirmationResponse> {
  return request<ConfirmationResponse>(`/confirmations/${seg(id)}`);
}

export function approveConfirmation(id: string, secondConfirm: boolean): Promise<ApproveConfirmationResponse> {
  const body: Record<string, unknown> = {};
  if (secondConfirm) body.secondConfirm = true;
  return post<ApproveConfirmationResponse>(`/confirmations/${seg(id)}/approve`, body);
}

export function rejectConfirmation(id: string): Promise<RejectConfirmationResponse> {
  return post<RejectConfirmationResponse>(`/confirmations/${seg(id)}/reject`, {});
}

/* ------------------------------ 令牌 ------------------------------ */

export function listTokens(): Promise<TokensResponse> {
  return request<TokensResponse>("/tokens");
}

export function createToken(body: {
  name: string;
  tier: "reader" | "deployer" | "admin";
  apps?: string[];
  actions?: string[];
  expiresInDays?: number;
  noExpiry?: boolean;
}): Promise<CreateTokenResponse> {
  return post<CreateTokenResponse>("/tokens", { apps: ["*"], expiresInDays: 90, ...body });
}

export function revokeToken(id: string): Promise<{ ok?: boolean; id?: string }> {
  return del<{ ok?: boolean; id?: string }>(`/tokens/${seg(id)}`);
}

/**
 * 轮换令牌：服务端生成同名同权限的新令牌（明文仅返回一次），旧令牌立即吊销/过期。
 * TODO(v1-frontend): realtime 包提供 POST /console/tokens/{id}/rotate；未提供时返回 404 优雅提示。
 */
export function rotateToken(id: string): Promise<RotateTokenResponse> {
  return post<RotateTokenResponse>(`/tokens/${seg(id)}/rotate`, {});
}

export type { TokenInfo };

/* ------------------------------ 数据库 ------------------------------ */

export function listDatabases(): Promise<DatabasesResponse> {
  return request<DatabasesResponse>("/databases");
}

export function createDatabase(body: {
  name: string;
  engine: "postgres" | "mysql";
  appId?: string;
  quotaMb?: number;
}): Promise<DatabaseMutationResponse> {
  return post<DatabaseMutationResponse>("/databases", body);
}

export function createExternalDatabase(body: {
  name: string;
  engine: "postgres" | "mysql";
  url: string;
  appId?: string;
  test?: boolean;
}): Promise<DatabaseMutationResponse> {
  return post<DatabaseMutationResponse>("/databases/external", body);
}

/**
 * 测试外部数据库连接串是否可达（v1 db-real 包）。
 * 先尝试无副作用的 POST /databases/external/test；404 时回退到带 test:true 的保存接口。
 * 注意：连接串只随请求发送，不会写入日志或回显。
 */
export function testExternalDatabase(body: {
  name?: string;
  engine: "postgres" | "mysql";
  url: string;
}): Promise<ExternalDbTestResponse> {
  return post<ExternalDbTestResponse>("/databases/external/test", body).catch(async (err) => {
    if (isUnsupportedError(err)) {
      // 后端未提供独立测试接口：返回明确标记，由 UI 提示“测试接口待后端提供”。
      return { ok: false, reachable: false, message: "当前后端尚未提供外部数据库连接测试接口（待 v1 db-real 包合入）" };
    }
    throw err;
  });
}

/** 测试已保存的外部数据库连接（可选接口）。 */
export function testSavedDatabase(id: string): Promise<ExternalDbTestResponse> {
  return post<ExternalDbTestResponse>(`/databases/${seg(id)}/test`, {}).catch(async (err) => {
    if (isUnsupportedError(err)) {
      return { ok: false, reachable: false, message: "当前后端尚未提供连接测试接口（待 v1 db-real 包合入）" };
    }
    throw err;
  });
}

export function deleteDatabase(id: string, opts: { force?: boolean; purge?: boolean } = {}): Promise<{ ok?: boolean }> {
  const body: Record<string, unknown> = { confirm: true };
  if (opts.force) body.force = true;
  if (opts.purge) body.purge = true;
  return del<{ ok?: boolean }>(`/databases/${seg(id)}`, body);
}

export function backupDatabase(id: string): Promise<BackupCreateResponse> {
  return post<BackupCreateResponse>(`/databases/${seg(id)}/backup`, {});
}

export function listBackups(id: string): Promise<BackupsResponse> {
  return request<BackupsResponse>(`/databases/${seg(id)}/backups`);
}

export function restoreBackup(id: string, backupId: string): Promise<RestoreResponse> {
  return post<RestoreResponse>(`/databases/${seg(id)}/restore`, { backupId, confirm: true });
}

export function queryDatabase(
  id: string,
  body: { sql: string; limit?: number; timeoutMs?: number },
): Promise<QueryResult> {
  return post<QueryResult>(`/databases/${seg(id)}/query`, body);
}

/* ------------------------------ 域名 ------------------------------ */

export function listDomains(): Promise<DomainsResponse> {
  return request<DomainsResponse>("/domains");
}

export function bindDomain(body: {
  appId: string;
  domain: string;
  www?: boolean;
  confirm?: boolean;
}): Promise<DomainMutationResponse> {
  return post<DomainMutationResponse>("/domains/bind", {
    appId: body.appId,
    domain: body.domain,
    www: Boolean(body.www),
    confirm: body.confirm !== false,
  });
}

export function checkDomain(body: { appId: string; domain?: string }): Promise<DomainMutationResponse> {
  return post<DomainMutationResponse>("/domains/check", body);
}

/** 手动触发证书续期（v1 proxy-cert 包，可选接口）。 */
export function renewDomain(body: { appId: string; domain: string }): Promise<DomainMutationResponse> {
  return post<DomainMutationResponse>("/domains/renew", body).catch(async (err) => {
    if (isUnsupportedError(err)) {
      // 回退：renew 可能由 /domains/recheck 触发（CONTRACT §7 配置项）；再失败则返回明确提示。
      try {
        const r = await post<DomainMutationResponse>("/domains/recheck", body);
        return r;
      } catch (err2) {
        if (isUnsupportedError(err2)) {
          return { ok: false, message: "当前后端尚未提供手动续期接口（证书会在到期前 30 天内自动续期）" };
        }
        throw err2;
      }
    }
    throw err;
  });
}

export function unbindDomain(body: { appId: string; domain: string }): Promise<DomainMutationResponse> {
  return post<DomainMutationResponse>("/domains/unbind", {
    appId: body.appId,
    domain: body.domain,
    confirm: true,
  });
}

/* ------------------------------ 设置 / 审计 ------------------------------ */

export function getSettings(): Promise<SettingsResponse> {
  return request<SettingsResponse>("/settings");
}

export function patchSettings(patchBody: Partial<DeploySettings>): Promise<SettingsPatchResponse> {
  return patch<SettingsPatchResponse>("/settings", patchBody);
}

export function getAudit(limit = 100): Promise<AuditResponse> {
  return request<AuditResponse>(`/audit?limit=${encodeURIComponent(String(limit))}`);
}
