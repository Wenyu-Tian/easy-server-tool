/**
 * 端口转发服务层（Next.js 路由与组件类型定义统一从这里 import）。
 * 规则 CRUD + 运行时控制 + 审计写入（审计失败不影响主流程）。
 */
import { auditLog } from "@/lib/audit";
import {
  listForwardRules,
  getForwardRule,
  createForwardRule,
  updateForwardRule,
  deleteForwardRule,
  findListenConflict,
} from "./rules.mjs";
import {
  ensureAutoStartForwards,
  startForward,
  stopForward,
  restartForward,
  reloadForward,
  getForwardStatus,
  listForwardStatuses,
  forgetForwardRuntime,
} from "./manager.mjs";

export type ForwardType = "local" | "remote" | "dynamic";
export type ForwardRuntimeStatus = "stopped" | "starting" | "running" | "error";

export interface ForwardRule {
  id: string;
  name: string;
  type: ForwardType;
  hostId: string;
  hostName: string;
  listenHost: string;
  listenPort: number;
  targetHost?: string;
  targetPort?: number;
  autoStart: boolean;
  enabled: boolean;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ForwardStatus {
  id: string;
  running: boolean;
  status: ForwardRuntimeStatus;
  error?: string;
  lastError?: string;
  startedAt?: string;
  connectionCount: number;
  bytesIn: number;
  bytesOut: number;
  sshConnected: boolean;
}

export type ForwardRuleWithStatus = ForwardRule & ForwardStatus & { runtime: ForwardStatus };

function defaultStatus(id: string): ForwardStatus {
  return { id, running: false, status: "stopped", connectionCount: 0, bytesIn: 0, bytesOut: 0, sshConnected: false };
}

async function safeAudit(event: Parameters<typeof auditLog>[0]) {
  try {
    await auditLog(event);
  } catch {
    /* 审计失败不影响主流程 */
  }
}

export function forwardTypeLabel(type: string): string {
  if (type === "local") return "本地转发 -L";
  if (type === "remote") return "远程转发 -R";
  return "动态 SOCKS5 -D";
}

export function forwardChainText(rule: Pick<ForwardRule, "type" | "listenHost" | "listenPort" | "hostName" | "targetHost" | "targetPort">): string {
  if (rule.type === "dynamic") return `${rule.listenHost}:${rule.listenPort} (SOCKS5) ⇄ ${rule.hostName}`;
  if (rule.type === "remote") return `远端 ${rule.listenHost}:${rule.listenPort} → ${rule.hostName} → ${rule.targetHost}:${rule.targetPort}`;
  return `${rule.listenHost}:${rule.listenPort} → ${rule.hostName} → ${rule.targetHost}:${rule.targetPort}`;
}

/** 确保惰性 autoStart 已触发 */
export async function ensureForwardsReady(): Promise<void> {
  try {
    await ensureAutoStartForwards();
  } catch {
    /* ignore */
  }
}

/** 列出规则并附带运行时状态 */
export function listRulesWithStatus(): ForwardRuleWithStatus[] {
  const statuses = new Map((listForwardStatuses() as ForwardStatus[]).map((s) => [s.id, s]));
  return (listForwardRules() as ForwardRule[]).map((rule) => {
    const st = statuses.get(rule.id) || defaultStatus(rule.id);
    return { ...rule, ...st, runtime: st };
  });
}

/** 获取单条规则 + 状态 */
export function getRuleWithStatus(id: string): ForwardRuleWithStatus | null {
  const rule = getForwardRule(id) as ForwardRule | null;
  if (!rule) return null;
  const st = getForwardStatus(id) as ForwardStatus;
  return { ...rule, ...st, runtime: st };
}

/** 全部运行时状态 */
export function listStatuses(): ForwardStatus[] {
  return listForwardStatuses() as ForwardStatus[];
}

export async function createRule(
  input: unknown,
): Promise<{ rule?: ForwardRuleWithStatus; error?: string; status: number }> {
  const res = createForwardRule(input) as { rule?: ForwardRule; error?: string };
  if (res.error || !res.rule) return { error: res.error || "创建转发规则失败", status: 400 };
  const rule = res.rule;
  await safeAudit({
    type: "forward",
    message: `新建转发规则「${rule.name}」（${forwardTypeLabel(rule.type)} ${forwardChainText(rule)}）`,
    hostId: rule.hostId,
    hostName: rule.hostName,
    meta: { action: "create", ruleId: rule.id, type: rule.type, listen: `${rule.listenHost}:${rule.listenPort}` },
  });
  return { rule: getRuleWithStatus(rule.id) || undefined, status: 201 };
}

export async function updateRule(
  id: string,
  input: unknown,
): Promise<{ rule?: ForwardRuleWithStatus; error?: string; status?: number }> {
  const existing = getForwardRule(id) as ForwardRule | null;
  if (!existing) return { error: "转发规则不存在", status: 404 };
  const res = updateForwardRule(id, input) as { rule?: ForwardRule; error?: string; status?: number };
  if (res.error || !res.rule) return { error: res.error || "更新转发规则失败", status: res.status || 400 };
  const rule = res.rule;
  if (rule.type !== "remote") {
    // 仅提示，不阻止保存（冲突的可能是已停止规则）；启动时仍会做冲突检查
    void findListenConflict(rule, rule.id);
  }
  try {
    await reloadForward(id);
  } catch {
    /* 编辑后的自动重启失败会记录在 runtime status 中 */
  }
  await safeAudit({
    type: "forward",
    message: `更新转发规则「${rule.name}」（${forwardTypeLabel(rule.type)} ${forwardChainText(rule)}）`,
    hostId: rule.hostId,
    hostName: rule.hostName,
    meta: { action: "update", ruleId: rule.id, type: rule.type },
  });
  return { rule: getRuleWithStatus(id) || { ...rule, ...defaultStatus(id), runtime: defaultStatus(id) } };
}

export async function removeRule(id: string): Promise<{ rule?: ForwardRule; error?: string; status?: number }> {
  const existing = getForwardRule(id) as ForwardRule | null;
  if (!existing) return { error: "转发规则不存在", status: 404 };
  await forgetForwardRuntime(id);
  const res = deleteForwardRule(id) as { rule?: ForwardRule; error?: string; status?: number };
  if (res.error) return { error: res.error, status: res.status || 404 };
  await safeAudit({
    type: "forward",
    message: `删除转发规则「${existing.name}」`,
    hostId: existing.hostId,
    hostName: existing.hostName,
    meta: { action: "delete", ruleId: existing.id },
  });
  return { rule: existing };
}

export async function startRule(
  id: string,
): Promise<{ status?: ForwardStatus; error?: string; httpStatus?: number }> {
  const rule = getForwardRule(id) as ForwardRule | null;
  if (!rule) return { error: "转发规则不存在", httpStatus: 404 };
  try {
    const status = (await startForward(id)) as ForwardStatus;
    await safeAudit({
      type: "connect",
      message: `启动转发「${rule.name}」：${forwardTypeLabel(rule.type)} ${forwardChainText(rule)}`,
      hostId: rule.hostId,
      hostName: rule.hostName,
      meta: { action: "start", ruleId: rule.id, type: rule.type, listen: `${rule.listenHost}:${rule.listenPort}` },
    });
    return { status };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = getForwardStatus(id) as ForwardStatus;
    await safeAudit({
      type: "error",
      message: `启动转发「${rule.name}」失败：${msg}`,
      hostId: rule.hostId,
      hostName: rule.hostName,
      meta: { action: "start-failed", ruleId: rule.id, error: msg },
    });
    return { error: msg, status, httpStatus: 400 };
  }
}

export async function stopRule(id: string): Promise<{ status?: ForwardStatus; error?: string; httpStatus?: number }> {
  const rule = getForwardRule(id) as ForwardRule | null;
  if (!rule) return { error: "转发规则不存在", httpStatus: 404 };
  const status = (await stopForward(id)) as ForwardStatus;
  await safeAudit({
    type: "disconnect",
    message: `停止转发「${rule.name}」`,
    hostId: rule.hostId,
    hostName: rule.hostName,
    meta: { action: "stop", ruleId: rule.id, bytesIn: status.bytesIn, bytesOut: status.bytesOut },
  });
  return { status };
}

export async function restartRule(
  id: string,
): Promise<{ status?: ForwardStatus; error?: string; httpStatus?: number }> {
  const rule = getForwardRule(id) as ForwardRule | null;
  if (!rule) return { error: "转发规则不存在", httpStatus: 404 };
  try {
    const status = (await restartForward(id)) as ForwardStatus;
    await safeAudit({
      type: "connect",
      message: `重启转发「${rule.name}」：${forwardTypeLabel(rule.type)} ${forwardChainText(rule)}`,
      hostId: rule.hostId,
      hostName: rule.hostName,
      meta: { action: "restart", ruleId: rule.id, type: rule.type },
    });
    return { status };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = getForwardStatus(id) as ForwardStatus;
    await safeAudit({
      type: "error",
      message: `重启转发「${rule.name}」失败：${msg}`,
      hostId: rule.hostId,
      hostName: rule.hostName,
      meta: { action: "restart-failed", ruleId: rule.id, error: msg },
    });
    return { error: msg, status, httpStatus: 400 };
  }
}
