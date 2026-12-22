/**
 * NEBULA Deploy 内置插件 Console API 薄封装。
 * 所有请求经宿主 lib/api.ts 的 api()（自动附带 X-Requested-With，并处理 401）；
 * 错误统一抛出 ApiRequestError，消息为服务端返回的中文 error 字段。
 */

import { api } from "@/lib/api";
import type {
  AppActionResponse,
  AppDetailResponse,
  AppLogsResponse,
  AppSummary,
  AppsListResponse,
  ApproveConfirmationResponse,
  AuditResponse,
  BackupCreateResponse,
  BackupsResponse,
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
  QueryResult,
  RejectConfirmationResponse,
  RestoreResponse,
  SettingsPatchResponse,
  SettingsResponse,
  SnapshotCreateResponse,
  TokenInfo,
  TokensResponse,
} from "./types";

export const DEPLOY_API_BASE = "/api/plugins/nebula-deploy/api/console";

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

export function createSnapshot(appId: string, label: string): Promise<SnapshotCreateResponse> {
  return post<SnapshotCreateResponse>(`/apps/${seg(appId)}/snapshots`, { label });
}

export function getAppLogs(appId: string, lines = 300): Promise<AppLogsResponse> {
  return request<AppLogsResponse>(`/apps/${seg(appId)}/logs?lines=${encodeURIComponent(String(lines))}`);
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
  expiresInDays?: number;
}): Promise<CreateTokenResponse> {
  return post<CreateTokenResponse>("/tokens", { apps: ["*"], expiresInDays: 90, ...body });
}

export function revokeToken(id: string): Promise<{ ok?: boolean; id?: string }> {
  return del<{ ok?: boolean; id?: string }>(`/tokens/${seg(id)}`);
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
}): Promise<DatabaseMutationResponse> {
  return post<DatabaseMutationResponse>("/databases/external", body);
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
