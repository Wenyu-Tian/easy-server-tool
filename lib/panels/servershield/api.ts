/**
 * 安全卫士（server-shield）API 薄封装（前缀 /api/plugins/server-shield/api）。
 * 全部经宿主 lib/api.ts 的 api()（自动带 X-Requested-With / 处理 401）。
 * 错误统一抛出 ApiRequestError（带 status，可用于 409 等分支处理）。
 */
import { ApiRequestError, api } from "@/lib/api";
import type {
  AlertsResponse,
  BlockEntry,
  DetectIgnoredItem,
  DetectRunResponse,
  DetectScanRecord,
  FirewallEnableResponse,
  FirewallPortsResponse,
  FirewallRuleInput,
  FirewallRuleResponse,
  FirewallRulesResponse,
  FirewallStatus,
  FirewallTemplatesResponse,
  HardeningApplyResult,
  HardeningBackup,
  HardeningChecksResponse,
  HardeningPlanResponse,
  IntrusionEventsResponse,
  IntrusionScanResponse,
  IntrusionStatus,
  IntrusionWhitelist,
  PhpFinding,
  PhpFixResult,
  PhpPoolBody,
  PhpPoolResult,
  PhpScanResponse,
  PhpStatus,
  ProtectionResponse,
  ScanDetectResponse,
  SshAccount,
  SshAccountCreateBody,
  SshAccountCreateResponse,
  SshAccountPatch,
  SshBlockBody,
  SshConfigPatch,
  SshConfigResponse,
  SshConfigResult,
  SshKeysResponse,
  SshKickBody,
  SshLogsQuery,
  SshLogsResponse,
  SshService,
  SshServiceActionResponse,
  SshStats,
  WebIntegrityResponse,
  WebIpRulesBody,
  WebMutationResult,
  WebRateLimitBody,
  WebSitesResponse,
  WebWafBody,
  WebshellScanResponse,
  WordScanResponse,
  WordsResponse,
  ShieldAlert,
  ShieldCategoryMeta,
  ShieldOverview,
  ShieldSettings,
} from "./types";

export const SHIELD_API = "/api/plugins/server-shield/api";

/* ---------------- helpers ---------------- */

function seg(id: string): string {
  return encodeURIComponent(id);
}

function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

function bodyInit(method: string, body?: unknown): RequestInit {
  const init: RequestInit = { method };
  if (body !== undefined) init.body = JSON.stringify(body);
  return init;
}

function getJson<T>(path: string): Promise<T> {
  return api<T>(`${SHIELD_API}${path}`);
}

function postJson<T>(path: string, body?: unknown): Promise<T> {
  return api<T>(`${SHIELD_API}${path}`, bodyInit("POST", body ?? {}));
}

function putJson<T>(path: string, body?: unknown): Promise<T> {
  return api<T>(`${SHIELD_API}${path}`, bodyInit("PUT", body ?? {}));
}

function patchJson<T>(path: string, body?: unknown): Promise<T> {
  return api<T>(`${SHIELD_API}${path}`, bodyInit("PATCH", body ?? {}));
}

function deleteJson<T>(path: string, body?: unknown): Promise<T> {
  return api<T>(`${SHIELD_API}${path}`, bodyInit("DELETE", body));
}

/* ---------------- 宿主信息（可选，404 时回退 overview.host） ---------------- */

export function getHost(): Promise<{ host?: ShieldOverview["host"]; platform?: string } & Partial<NonNullable<ShieldOverview["host"]>>> {
  return getJson("/host");
}

/* ---------------- 3.1 总览 / 评分 ---------------- */

export function getOverview(opts?: { refresh?: boolean }): Promise<ShieldOverview> {
  return getJson<ShieldOverview>(`/overview${qs({ refresh: opts?.refresh ? 1 : undefined })}`);
}

export function getSshStats(opts?: { refresh?: boolean }): Promise<SshStats> {
  return getJson<SshStats>(`/ssh/stats${qs({ refresh: opts?.refresh ? 1 : undefined })}`);
}

export function getProtection(): Promise<ProtectionResponse> {
  return getJson<ProtectionResponse>("/protection");
}

export function putProtection(enabled: boolean): Promise<ProtectionResponse> {
  return putJson<ProtectionResponse>("/protection", { enabled });
}

/* ---------------- 3.2 SSH 管理 ---------------- */

export function getSshService(): Promise<SshService> {
  return getJson<SshService>("/ssh/service");
}

export function sshServiceAction(action: "start" | "stop" | "restart" | "reload", confirm?: boolean): Promise<SshServiceActionResponse> {
  const body: Record<string, unknown> = { action };
  if (confirm) body.confirm = true;
  return postJson<SshServiceActionResponse>("/ssh/service", body);
}

export function getSshConfig(): Promise<SshConfigResponse> {
  return getJson<SshConfigResponse>("/ssh/config");
}

export function putSshConfig(patch: SshConfigPatch): Promise<SshConfigResult> {
  return putJson<SshConfigResult>("/ssh/config", patch);
}

export function getSshAccounts(): Promise<{ accounts: SshAccount[] }> {
  return getJson<{ accounts: SshAccount[] }>("/ssh/accounts");
}

export function createSshAccount(body: SshAccountCreateBody): Promise<SshAccountCreateResponse> {
  return postJson<SshAccountCreateResponse>("/ssh/accounts", body);
}

export function patchSshAccount(user: string, body: SshAccountPatch): Promise<{ ok: boolean; account?: SshAccount }> {
  return patchJson<{ ok: boolean; account?: SshAccount }>(`/ssh/accounts/${seg(user)}`, body);
}

export function deleteSshAccount(user: string, body?: { removeHome?: boolean; confirm: true }): Promise<{ ok: boolean }> {
  return deleteJson<{ ok: boolean }>(`/ssh/accounts/${seg(user)}`, { confirm: true, ...(body || {}) });
}

export function getSshAccountKeys(user: string): Promise<SshKeysResponse> {
  return getJson<SshKeysResponse>(`/ssh/accounts/${seg(user)}/keys`);
}

export function addSshAccountKey(user: string, body: { key: string; comment?: string }): Promise<{ ok?: boolean; key?: unknown; keys?: SshKeysResponse["keys"] }> {
  return postJson(`/ssh/accounts/${seg(user)}/keys`, body);
}

export function deleteSshAccountKey(user: string, keyId: string): Promise<{ ok: boolean }> {
  return deleteJson<{ ok: boolean }>(`/ssh/accounts/${seg(user)}/keys/${seg(keyId)}`);
}

export function toggleSshAccountKey(user: string, keyId: string, disabled: boolean): Promise<{ ok: boolean }> {
  return patchJson<{ ok: boolean }>(`/ssh/accounts/${seg(user)}/keys/${seg(keyId)}`, { disabled });
}

export function getSshLogs(query?: SshLogsQuery): Promise<SshLogsResponse> {
  return getJson<SshLogsResponse>(
    `/ssh/logs${qs({
      status: query?.status,
      user: query?.user,
      ip: query?.ip,
      q: query?.q,
      from: query?.from,
      to: query?.to,
      page: query?.page,
      pageSize: query?.pageSize,
    })}`,
  );
}

export function sshBlock(body: SshBlockBody): Promise<{ ok: boolean; entry?: BlockEntry }> {
  return postJson("/ssh/block", body);
}

export function sshBlockRelease(ip: string): Promise<{ ok: boolean }> {
  return postJson("/ssh/block/release", { ip });
}

export function getSshBlocks(): Promise<{ items: BlockEntry[] }> {
  return getJson<{ items: BlockEntry[] }>("/ssh/blocks");
}

export function sshKick(body: SshKickBody): Promise<{ ok: boolean; message?: string }> {
  return postJson("/ssh/kick", { ...body, confirm: true });
}

/* ---------------- 3.3 系统防火墙 + 扫描感知 ---------------- */

export function getFirewallStatus(): Promise<FirewallStatus> {
  return getJson<FirewallStatus>("/firewall/status");
}

export function getFirewallRules(): Promise<FirewallRulesResponse> {
  return getJson<FirewallRulesResponse>("/firewall/rules");
}

export function addFirewallRule(body: FirewallRuleInput): Promise<FirewallRuleResponse> {
  return postJson<FirewallRuleResponse>("/firewall/rules", body);
}

export function deleteFirewallRule(id: string): Promise<{ ok: boolean; rules?: FirewallRulesResponse["rules"]; message?: string }> {
  return postJson(`/firewall/rules/delete`, { id });
}

/** 带 HTTP 状态的原始响应（用于 409 防锁死 / 需要读取 sshPort 等附加字段的接口）。 */
export interface RawResponse<T> {
  status: number;
  ok: boolean;
  data: (T & { error?: string; sshPort?: number; warning?: string; message?: string }) | null;
}

async function postRaw<T>(path: string, body?: unknown): Promise<RawResponse<T>> {
  let res: Response;
  try {
    res = await fetch(`${SHIELD_API}${path}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "X-Requested-With": "XMLHttpRequest", "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
  } catch {
    throw new ApiRequestError("网络请求失败，请检查控制台服务是否在线", 0);
  }
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (res.status === 401) {
    throw new ApiRequestError("未登录或会话已过期", 401);
  }
  return { status: res.status, ok: res.ok, data: (data as RawResponse<T>["data"]) ?? null };
}

export function enableFirewallRaw(force?: boolean): Promise<RawResponse<FirewallEnableResponse>> {
  return postRaw<FirewallEnableResponse>("/firewall/enable", force ? { force: true } : {});
}

export function addFirewallRuleRaw(body: FirewallRuleInput): Promise<RawResponse<FirewallRuleResponse>> {
  return postRaw<FirewallRuleResponse>("/firewall/rules", body);
}

export function applyFirewallTemplateRaw(id: string, body?: { from?: string; force?: boolean }): Promise<RawResponse<FirewallRuleResponse>> {
  return postRaw<FirewallRuleResponse>(`/firewall/templates/${seg(id)}/apply`, body ?? {});
}

export function enableFirewall(force?: boolean): Promise<FirewallEnableResponse> {
  return postJson<FirewallEnableResponse>("/firewall/enable", force ? { force: true } : {});
}

export function disableFirewall(): Promise<FirewallEnableResponse> {
  return postJson<FirewallEnableResponse>("/firewall/disable", { confirm: true });
}

export function getFirewallPorts(): Promise<FirewallPortsResponse> {
  return getJson<FirewallPortsResponse>("/firewall/ports");
}

export function getFirewallTemplates(): Promise<FirewallTemplatesResponse> {
  return getJson<FirewallTemplatesResponse>("/firewall/templates");
}

export function applyFirewallTemplate(id: string, body?: { from?: string; force?: boolean }): Promise<FirewallRuleResponse> {
  return postJson<FirewallRuleResponse>(`/firewall/templates/${seg(id)}/apply`, body ?? {});
}

export function scanDetectAnalyze(dryRun?: boolean): Promise<IntrusionScanResponse & { findings?: ScanDetectResponse["findings"]; lastRunAt?: string }> {
  return postJson("/scan-detect/analyze", dryRun ? { dryRun: true } : {});
}

export function getScanDetect(): Promise<ScanDetectResponse> {
  return getJson<ScanDetectResponse>("/scan-detect");
}

export function scanDetectBlock(ip: string): Promise<{ ok: boolean; entry?: BlockEntry }> {
  return postJson("/scan-detect/block", { ip });
}

/* ---------------- 3.4 系统加固 + 安全检测 ---------------- */

export function getHardeningChecks(opts?: { refresh?: boolean }): Promise<HardeningChecksResponse> {
  return getJson<HardeningChecksResponse>(`/hardening/checks${qs({ refresh: opts?.refresh ? 1 : undefined })}`);
}

export function planHardening(ids?: string[]): Promise<HardeningPlanResponse> {
  return postJson<HardeningPlanResponse>("/hardening/plan", ids ? { ids } : {});
}

export function applyHardening(body: { ids: string[]; dryRun?: boolean; confirm?: boolean }): Promise<HardeningApplyResult> {
  return postJson<HardeningApplyResult>("/hardening/apply", { ids: body.ids, ...(body.dryRun ? { dryRun: true } : {}), ...(body.confirm ? { confirm: true } : {}) });
}

export function rollbackHardening(backupId: string): Promise<{ ok: boolean; message?: string; restored?: string[] }> {
  return postJson("/hardening/rollback", { backupId });
}

export function getHardeningBackups(): Promise<{ items?: HardeningBackup[]; backups?: HardeningBackup[] }> {
  return getJson("/hardening/backups");
}

export function runDetect(body: { types?: string[]; dryRun?: boolean }): Promise<DetectRunResponse> {
  return postJson<DetectRunResponse>("/detect/run", body);
}

export function getDetectLatest(): Promise<DetectRunResponse> {
  return getJson<DetectRunResponse>("/detect/latest");
}

export function getDetectScans(): Promise<{ items?: DetectScanRecord[]; scans?: DetectScanRecord[] }> {
  return getJson("/detect/scans");
}

export function dismissDetect(findingId: string): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>("/detect/dismiss", { findingId });
}

export function getDetectIgnored(): Promise<{ items?: DetectIgnoredItem[]; ignored?: DetectIgnoredItem[] }> {
  return getJson("/detect/ignored");
}

export function undismissDetect(findingId: string): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>("/detect/undismiss", { findingId });
}

/* ---------------- 3.5 网站安全 / PHP / 违规词 / 入侵防御 ---------------- */

export function getWebSites(opts?: { refresh?: boolean }): Promise<WebSitesResponse> {
  return getJson<WebSitesResponse>(`/web/sites${qs({ refresh: opts?.refresh ? 1 : undefined })}`);
}

export function getWebSite(id: string, refresh?: boolean): Promise<WebSitesResponse["sites"][number]> {
  return getJson(`/web/sites/${seg(id)}${qs({ refresh: refresh ? 1 : undefined })}`);
}

export function saveWebWaf(siteId: string, body: WebWafBody): Promise<WebMutationResult> {
  return postJson<WebMutationResult>(`/web/sites/${seg(siteId)}/waf`, body);
}

export function saveWebRateLimit(siteId: string, body: WebRateLimitBody): Promise<WebMutationResult> {
  return postJson<WebMutationResult>(`/web/sites/${seg(siteId)}/ratelimit`, body);
}

export function saveWebIpRules(siteId: string, body: WebIpRulesBody): Promise<WebMutationResult> {
  return postJson<WebMutationResult>(`/web/sites/${seg(siteId)}/ip-rules`, body);
}

export function getWebIntegrity(siteId: string): Promise<WebIntegrityResponse> {
  return getJson<WebIntegrityResponse>(`/web/sites/${seg(siteId)}/integrity`);
}

export function createWebBaseline(siteId: string): Promise<WebMutationResult & WebIntegrityResponse> {
  return postJson(`/web/sites/${seg(siteId)}/integrity/baseline`, {});
}

export function scanWebIntegrity(siteId: string): Promise<WebMutationResult & WebIntegrityResponse> {
  return postJson(`/web/sites/${seg(siteId)}/integrity/scan`, {});
}

export function restoreWebIntegrity(siteId: string, path: string): Promise<WebMutationResult> {
  return postJson<WebMutationResult>(`/web/sites/${seg(siteId)}/integrity/restore`, { path });
}

export function scanWebshell(siteId?: string): Promise<WebshellScanResponse> {
  return postJson<WebshellScanResponse>("/web/webshell/scan", siteId ? { siteId } : {});
}

export function quarantineWebshell(path: string): Promise<WebMutationResult> {
  return postJson<WebMutationResult>("/web/webshell/quarantine", { path });
}

export function deleteWebshell(path: string): Promise<WebMutationResult> {
  return postJson<WebMutationResult>("/web/webshell/delete", { path, confirm: true });
}

export function getPhpStatus(): Promise<PhpStatus> {
  return getJson<PhpStatus>("/php/status");
}

export function getPhpFindings(): Promise<{ items?: PhpFinding[]; findings?: PhpFinding[] }> {
  return getJson("/php/findings");
}

export function fixPhp(body: { ids: string[]; dryRun?: boolean }): Promise<PhpFixResult> {
  return postJson<PhpFixResult>("/php/fix", body);
}

export function savePhpPool(body: PhpPoolBody): Promise<PhpPoolResult> {
  return postJson<PhpPoolResult>("/php/pool", body);
}

export function getPhpSites(): Promise<{ sites?: WebSitesResponse["sites"]; items?: WebSitesResponse["sites"] }> {
  return getJson("/php/sites");
}

export function scanPhpCode(body?: { siteId?: string }): Promise<PhpScanResponse> {
  return postJson<PhpScanResponse>("/php/scan", body ?? {});
}

export function getWords(): Promise<WordsResponse> {
  return getJson<WordsResponse>("/wordfilter/words");
}

export function addWord(body: { word: string; category?: string }): Promise<{ ok?: boolean; item?: unknown }> {
  return postJson("/wordfilter/words", body);
}

export function deleteWord(word: string): Promise<{ ok: boolean }> {
  return deleteJson<{ ok: boolean }>("/wordfilter/words", { word });
}

export function importWords(body: { text: string; category?: string }): Promise<{ ok?: boolean; added?: number; imported?: number; total?: number; message?: string }> {
  return postJson("/wordfilter/import", body);
}

export function excludeWords(words: string[]): Promise<{ ok?: boolean; exclude?: string[]; items?: string[] }> {
  return postJson("/wordfilter/exclude", { words });
}

export function scanWords(body: { siteId?: string; path?: string; extensions?: string[]; maxFileBytes?: number }): Promise<WordScanResponse> {
  return postJson<WordScanResponse>("/wordfilter/scan", body);
}

export function getWordsLatest(): Promise<WordScanResponse> {
  return getJson<WordScanResponse>("/wordfilter/latest");
}

/**
 * 导出违规词报告（JSON / CSV 文本）。后端可能直接返回 text/csv 文本而非 JSON，
 * 因此这里用原始 fetch 读取文本（仍带 X-Requested-With 并处理 401）。
 */
export async function getWordReport(format: "json" | "csv"): Promise<{ text: string; contentType: string }> {
  const url = `${SHIELD_API}/wordfilter/report${qs({ format })}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "GET",
      credentials: "same-origin",
      headers: { "X-Requested-With": "XMLHttpRequest", Accept: format === "csv" ? "text/csv, application/json" : "application/json" },
    });
  } catch {
    throw new ApiRequestError("网络请求失败，请检查控制台服务是否在线", 0);
  }
  const text = await res.text();
  if (!res.ok) {
    let msg = `请求失败（HTTP ${res.status}）`;
    try {
      const data = JSON.parse(text);
      if (data && typeof data === "object" && typeof data.error === "string") msg = data.error;
    } catch {
      /* 非 JSON 错误体 */
    }
    throw new ApiRequestError(msg, res.status);
  }
  return { text, contentType: res.headers.get("Content-Type") || (format === "csv" ? "text/csv" : "application/json") };
}

export function getIntrusionStatus(): Promise<IntrusionStatus> {
  return getJson<IntrusionStatus>("/intrusion/status");
}

export function runIntrusionScan(dryRun?: boolean): Promise<IntrusionScanResponse> {
  return postJson<IntrusionScanResponse>("/intrusion/scan", dryRun ? { dryRun: true } : {});
}

export function getIntrusionEvents(query?: { type?: string; severity?: string; page?: number; pageSize?: number; status?: string }): Promise<IntrusionEventsResponse> {
  return getJson<IntrusionEventsResponse>(`/intrusion/events${qs({ ...(query || {}) })}`);
}

export function handleIntrusionEvent(id: string, action: "ignore" | "resolved"): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>(`/intrusion/events/${seg(id)}/handle`, { action });
}

export function respondIntrusion(body: { type: "block_ip"; ip: string } | { type: "kill_process"; pid: number; confirm: true }): Promise<{ ok: boolean; message?: string }> {
  return postJson<{ ok: boolean; message?: string }>("/intrusion/respond", body);
}

export function getIntrusionWhitelist(): Promise<IntrusionWhitelist> {
  return getJson<IntrusionWhitelist>("/intrusion/whitelist");
}

export function saveIntrusionWhitelist(body: { path?: string[] | string; process?: string[] | string; ip?: string[] | string }): Promise<{ ok?: boolean } & IntrusionWhitelist> {
  return postJson("/intrusion/whitelist", body);
}

/* ---------------- 3.6 告警与通用设置 ---------------- */

export function getAlerts(query?: { status?: string; severity?: string; page?: number; pageSize?: number }): Promise<AlertsResponse> {
  return getJson<AlertsResponse>(`/alerts${qs({ ...(query || {}) })}`);
}

export function ackAlert(id: string): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>(`/alerts/${seg(id)}/ack`);
}

export function ackAllAlerts(): Promise<{ ok: boolean; count?: number }> {
  return postJson("/alerts/ack-all");
}

export function clearAlerts(): Promise<{ ok: boolean }> {
  return deleteJson<{ ok: boolean }>("/alerts", { confirm: true });
}

export function getSettings(): Promise<ShieldSettings & { settings?: ShieldSettings }> {
  return getJson("/settings");
}

export function putSettings(patch: Partial<ShieldSettings>): Promise<{ ok?: boolean; settings?: ShieldSettings } & ShieldSettings> {
  return putJson("/settings", patch);
}

export function getCategories(): Promise<{ items?: ShieldCategoryMeta[]; categories?: ShieldCategoryMeta[] }> {
  return getJson("/categories");
}

export type { ShieldAlert };

/* ---------------- 聚合导出 ---------------- */

export const shieldApi = {
  getHost,
  getOverview,
  getSshStats,
  getProtection,
  putProtection,
  getSshService,
  sshServiceAction,
  getSshConfig,
  putSshConfig,
  getSshAccounts,
  createSshAccount,
  patchSshAccount,
  deleteSshAccount,
  getSshAccountKeys,
  addSshAccountKey,
  deleteSshAccountKey,
  toggleSshAccountKey,
  getSshLogs,
  sshBlock,
  sshBlockRelease,
  getSshBlocks,
  sshKick,
  getFirewallStatus,
  getFirewallRules,
  addFirewallRule,
  deleteFirewallRule,
  enableFirewall,
  enableFirewallRaw,
  addFirewallRuleRaw,
  applyFirewallTemplateRaw,
  disableFirewall,
  getFirewallPorts,
  getFirewallTemplates,
  applyFirewallTemplate,
  scanDetectAnalyze,
  getScanDetect,
  scanDetectBlock,
  getHardeningChecks,
  planHardening,
  applyHardening,
  rollbackHardening,
  getHardeningBackups,
  runDetect,
  getDetectLatest,
  getDetectScans,
  dismissDetect,
  getDetectIgnored,
  undismissDetect,
  getWebSites,
  getWebSite,
  saveWebWaf,
  saveWebRateLimit,
  saveWebIpRules,
  getWebIntegrity,
  createWebBaseline,
  scanWebIntegrity,
  restoreWebIntegrity,
  scanWebshell,
  quarantineWebshell,
  deleteWebshell,
  getPhpStatus,
  getPhpFindings,
  fixPhp,
  savePhpPool,
  getPhpSites,
  scanPhpCode,
  getWords,
  addWord,
  deleteWord,
  importWords,
  excludeWords,
  scanWords,
  getWordsLatest,
  getWordReport,
  getIntrusionStatus,
  runIntrusionScan,
  getIntrusionEvents,
  handleIntrusionEvent,
  respondIntrusion,
  getIntrusionWhitelist,
  saveIntrusionWhitelist,
  getAlerts,
  ackAlert,
  ackAllAlerts,
  clearAlerts,
  getSettings,
  putSettings,
  getCategories,
};

export { ApiRequestError };
