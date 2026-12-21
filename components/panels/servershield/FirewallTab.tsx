"use client";

import * as React from "react";
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Flame,
  Info,
  Loader2,
  Network,
  Plus,
  Power,
  PowerOff,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Unlock,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { shieldApi } from "@/lib/panels/servershield/api";
import type {
  FirewallPortItem,
  FirewallRule,
  FirewallStatus,
  FirewallTemplate,
} from "@/lib/panels/servershield/types";
import {
  ConfirmDialog,
  EmptyHint,
  ErrorBanner,
  Field,
  InfoNote,
  LoadingBlock,
  NativeSelect,
  Pill,
  SectionCard,
  TableWrap,
  Td,
  Th,
  formatTime,
  looseBool,
  num,
  riskLabel,
  type TabProps,
} from "./common";

const BACKEND_LABEL: Record<string, string> = {
  ufw: "UFW",
  firewalld: "firewalld",
  nftables: "nftables",
  iptables: "iptables",
  none: "未检测到防火墙",
};

const DEFAULT_TEMPLATES: FirewallTemplate[] = [
  { id: "http", name: "放行 HTTP (80)", action: "allow", protocol: "tcp", port: "80", from: "any" },
  { id: "https", name: "放行 HTTPS (443)", action: "allow", protocol: "tcp", port: "443", from: "any" },
  { id: "ssh", name: "放行 SSH (22)", action: "allow", protocol: "tcp", port: "22", from: "any" },
  { id: "allow-ip-ssh", name: "仅允许指定 IP 访问 SSH", action: "allow", protocol: "tcp", port: "22", from: "", needsIp: true },
];

type LockoutState = {
  message: string;
  action: "add" | "enable" | "template";
  payload: Record<string, unknown>;
  templateId?: string;
};

export function FirewallTab({ notify, refreshTick }: TabProps) {
  const [status, setStatus] = React.useState<FirewallStatus | null>(null);
  const [rules, setRules] = React.useState<FirewallRule[]>([]);
  const [ports, setPorts] = React.useState<FirewallPortItem[]>([]);
  const [portsAvailable, setPortsAvailable] = React.useState(true);
  const [templates, setTemplates] = React.useState<FirewallTemplate[]>(DEFAULT_TEMPLATES);
  const [blocks, setBlocks] = React.useState<import("@/lib/panels/servershield/types").BlockEntry[]>([]);

  const [loading, setLoading] = React.useState(true);
  const [rulesLoading, setRulesLoading] = React.useState(true);
  const [portsLoading, setPortsLoading] = React.useState(true);
  const [blocksLoading, setBlocksLoading] = React.useState(true);

  const [statusError, setStatusError] = React.useState<string | null>(null);
  const [rulesError, setRulesError] = React.useState<string | null>(null);
  const [portsError, setPortsError] = React.useState<string | null>(null);
  const [blocksError, setBlocksError] = React.useState<string | null>(null);

  const [fwBusy, setFwBusy] = React.useState<string | null>(null);
  const [confirmDisable, setConfirmDisable] = React.useState(false);

  /* 添加规则表单 */
  const [action, setAction] = React.useState("allow");
  const [proto, setProto] = React.useState("tcp");
  const [port, setPort] = React.useState("");
  const [from, setFrom] = React.useState("");
  const [comment, setComment] = React.useState("");
  const [addBusy, setAddBusy] = React.useState(false);
  const [addError, setAddError] = React.useState<string | null>(null);
  const [addResult, setAddResult] = React.useState<{ ok: boolean; text: string } | null>(null);
  const [ruleDelBusy, setRuleDelBusy] = React.useState<string | null>(null);
  const [confirmDelRule, setConfirmDelRule] = React.useState<FirewallRule | null>(null);

  /* 409 防锁死 */
  const [lockout, setLockout] = React.useState<LockoutState | null>(null);
  const [forceBusy, setForceBusy] = React.useState(false);
  /* enable 409 带 sshPort → 快捷放行 */
  const [enableBlocked, setEnableBlocked] = React.useState<{ message: string; sshPort: number } | null>(null);
  const [allowSshBusy, setAllowSshBusy] = React.useState(false);

  /* 模板 */
  const [tplBusy, setTplBusy] = React.useState<string | null>(null);
  const [ipPrompt, setIpPrompt] = React.useState<{ tpl: FirewallTemplate; id: string } | null>(null);
  const [ipPromptValue, setIpPromptValue] = React.useState("");

  /* 手动封禁 */
  const [blockIp, setBlockIp] = React.useState("");
  const [blockDuration, setBlockDuration] = React.useState<"10" | "60" | "permanent">("permanent");
  const [blockBusy, setBlockBusy] = React.useState(false);
  const [blockError, setBlockError] = React.useState<string | null>(null);
  const [unblockBusy, setUnblockBusy] = React.useState<string | null>(null);

  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadStatus = React.useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoading(true);
    try {
      const res = await shieldApi.getFirewallStatus();
      if (!mountedRef.current) return;
      setStatus(res);
      setStatusError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setStatus(null);
      setStatusError(errorMessage(err));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  const loadRules = React.useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setRulesLoading(true);
    try {
      const res = await shieldApi.getFirewallRules();
      if (!mountedRef.current) return;
      setRules(res.rules || []);
      setRulesError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof Error && "status" in err && (err as { status?: number }).status === 404) {
        setRules([]);
        setRulesError(null);
      } else {
        setRulesError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current) setRulesLoading(false);
    }
  }, []);

  const loadPorts = React.useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setPortsLoading(true);
    try {
      const res = await shieldApi.getFirewallPorts();
      if (!mountedRef.current) return;
      setPorts(res.listening || []);
      setPortsAvailable(true);
      setPortsError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setPorts([]);
      const st = err instanceof Error && "status" in err ? (err as { status?: number }).status : 0;
      if (st === 404 || st === 503) setPortsAvailable(false);
      else setPortsError(errorMessage(err));
    } finally {
      if (mountedRef.current) setPortsLoading(false);
    }
  }, []);

  const loadBlocks = React.useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setBlocksLoading(true);
    try {
      const res = await shieldApi.getSshBlocks();
      if (!mountedRef.current) return;
      setBlocks(res.items || []);
      setBlocksError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setBlocks([]);
      const st = err instanceof Error && "status" in err ? (err as { status?: number }).status : 0;
      if (st !== 404) setBlocksError(errorMessage(err));
    } finally {
      if (mountedRef.current) setBlocksLoading(false);
    }
  }, []);

  const loadTemplates = React.useCallback(async () => {
    try {
      const res = await shieldApi.getFirewallTemplates();
      const list = res.templates || res.items || [];
      if (mountedRef.current && list.length > 0) setTemplates(list);
    } catch {
      /* 使用内置默认模板 */
    }
  }, []);

  const reloadAll = React.useCallback(
    async (opts?: { silent?: boolean }) => {
      await Promise.all([loadStatus(opts), loadRules(opts), loadPorts(opts), loadBlocks(opts)]);
    },
    [loadStatus, loadRules, loadPorts, loadBlocks],
  );

  React.useEffect(() => {
    void reloadAll();
    void loadTemplates();
  }, [reloadAll, loadTemplates]);

  const firstTickRef = React.useRef(true);
  React.useEffect(() => {
    if (firstTickRef.current) {
      firstTickRef.current = false;
      return;
    }
    void reloadAll({ silent: true });
  }, [refreshTick, reloadAll]);

  /* 启用防火墙 */
  const handleEnable = async (force?: boolean) => {
    setFwBusy("enable");
    setEnableBlocked(null);
    try {
      const res = await shieldApi.enableFirewallRaw(Boolean(force));
      if (!mountedRef.current) return;
      if (res.status === 409) {
        const sshPort = Number(res.data?.sshPort || 0) || 22;
        const msg = res.data?.error || "启用前需先放行 SSH 端口，避免锁死远程连接";
        setEnableBlocked({ message: msg, sshPort });
        notify(`无法启用防火墙：${msg}`, "error");
        return;
      }
      if (!res.ok) {
        notify(`启用防火墙失败：${res.data?.error || `HTTP ${res.status}`}`, "error");
        return;
      }
      const warn = res.data?.warning;
      notify(warn ? `防火墙已启用（${warn}）` : "系统防火墙已启用", "success");
      await reloadAll({ silent: true });
    } catch (err) {
      notify(`启用防火墙失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setFwBusy(null);
    }
  };

  const allowSshAndEnable = async () => {
    if (!enableBlocked) return;
    const sshPort = enableBlocked.sshPort || 22;
    setAllowSshBusy(true);
    try {
      await shieldApi.addFirewallRule({ action: "allow", protocol: "tcp", port: String(sshPort), from: "any", comment: "允许 SSH 远程连接" });
      notify(`已放行 SSH 端口 ${sshPort}`, "success");
      const res = await shieldApi.enableFirewallRaw(false);
      if (res.status === 409) {
        notify(res.data?.error || "仍无法启用防火墙，请检查端口规则", "error");
      } else if (!res.ok) {
        notify(`启用失败：${res.data?.error || `HTTP ${res.status}`}`, "error");
      } else {
        notify("SSH 端口已放行，防火墙已启用", "success");
        setEnableBlocked(null);
      }
      await reloadAll({ silent: true });
    } catch (err) {
      notify(`操作失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setAllowSshBusy(false);
    }
  };

  const handleDisable = async () => {
    setFwBusy("disable");
    try {
      await shieldApi.disableFirewall();
      notify("系统防火墙已关闭", "info");
      setConfirmDisable(false);
      await reloadAll({ silent: true });
    } catch (err) {
      notify(`关闭防火墙失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setFwBusy(null);
    }
  };

  /* 添加规则（409 防锁死 → lockout 对话框 → force） */
  const submitRule = async (force?: boolean) => {
    const portStr = port.trim();
    if (!portStr) {
      setAddError("请输入端口号（如 80、443 或 8000:8100）");
      return;
    }
    const payload = {
      action,
      protocol: proto,
      port: portStr,
      ...(from.trim() ? { from: from.trim() } : {}),
      ...(comment.trim() ? { comment: comment.trim() } : {}),
    };
    if (force) {
      setForceBusy(true);
    } else {
      setAddBusy(true);
      setAddError(null);
      setAddResult(null);
    }
    try {
      const res = await shieldApi.addFirewallRuleRaw({ ...payload, ...(force ? { force: true } : {}) });
      if (!mountedRef.current) return;
      if (res.status === 409) {
        setLockout({ message: res.data?.error || "该规则可能阻断 SSH 连接", action: "add", payload });
        return;
      }
      if (!res.ok) {
        const msg = res.data?.error || `请求失败（HTTP ${res.status}）`;
        setAddError(msg);
        notify(`添加规则失败：${msg}`, "error");
        return;
      }
      const warn = res.data?.warning;
      const msg = res.data?.message || `已添加规则：${action} ${proto} ${portStr}`;
      setLockout(null);
      setAddResult({ ok: true, text: warn ? `${msg}（${warn}）` : msg });
      notify(warn ? `规则已添加：${warn}` : "防火墙规则已添加", "success");
      setPort("");
      setComment("");
      setFrom("");
      await reloadAll({ silent: true });
    } catch (err) {
      const msg = errorMessage(err);
      setAddError(msg);
      notify(`添加规则失败：${msg}`, "error");
    } finally {
      if (mountedRef.current) {
        setAddBusy(false);
        setForceBusy(false);
      }
    }
  };

  const forceLockoutAction = async () => {
    if (!lockout) return;
    if (lockout.action === "add") {
      // 用 force:true 重发当前表单（保留原 payload）
      setForceBusy(true);
      try {
        const res = await shieldApi.addFirewallRuleRaw({ ...(lockout.payload as { action: string; protocol: string; port: string; from?: string; comment?: string }), force: true });
        if (!mountedRef.current) return;
        if (!res.ok && res.status !== 409) {
          const msg = res.data?.error || `请求失败（HTTP ${res.status}）`;
          setAddError(msg);
          notify(`强制添加失败：${msg}`, "error");
          setLockout(null);
          return;
        }
        setLockout(null);
        setAddResult({ ok: true, text: res.data?.message || "已强制添加规则" });
        notify(res.data?.warning ? `已强制添加规则：${res.data.warning}` : "已强制添加防火墙规则", "success");
        setPort("");
        setComment("");
        setFrom("");
        await reloadAll({ silent: true });
      } catch (err) {
        notify(`强制添加失败：${errorMessage(err)}`, "error");
      } finally {
        if (mountedRef.current) setForceBusy(false);
      }
      return;
    }
    if (lockout.action === "template" && lockout.templateId) {
      setForceBusy(true);
      try {
        const res = await shieldApi.applyFirewallTemplateRaw(lockout.templateId, { ...(lockout.payload as { from?: string }), force: true });
        if (!mountedRef.current) return;
        if (!res.ok && res.status !== 409) {
          notify(`模板应用失败：${res.data?.error || `HTTP ${res.status}`}`, "error");
          setLockout(null);
          return;
        }
        setLockout(null);
        notify(res.data?.warning ? `模板已应用：${res.data.warning}` : "规则模板已应用", "success");
        await reloadAll({ silent: true });
      } catch (err) {
        notify(`模板应用失败：${errorMessage(err)}`, "error");
      } finally {
        if (mountedRef.current) setForceBusy(false);
      }
      return;
    }
    if (lockout.action === "enable") {
      setForceBusy(true);
      try {
        await shieldApi.enableFirewallRaw(true);
        setLockout(null);
        notify("已强制启用防火墙", "success");
        await reloadAll({ silent: true });
      } catch (err) {
        notify(`启用失败：${errorMessage(err)}`, "error");
      } finally {
        if (mountedRef.current) setForceBusy(false);
      }
    }
  };

  const deleteRule = async (r: FirewallRule) => {
    setRuleDelBusy(r.id);
    try {
      await shieldApi.deleteFirewallRule(r.id);
      notify("规则已删除", "success");
      setConfirmDelRule(null);
      await reloadAll({ silent: true });
    } catch (err) {
      notify(`删除规则失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setRuleDelBusy(null);
    }
  };

  /* 模板应用 */
  const applyTemplate = async (tpl: FirewallTemplate, id: string, extra?: { from?: string }) => {
    setTplBusy(id);
    try {
      const res = await shieldApi.applyFirewallTemplateRaw(id, extra || {});
      if (!mountedRef.current) return;
      if (res.status === 404) {
        // 后端未提供模板接口时，回退为按模板内容添加规则
        const fallbackPort = extra?.from ? "22" : tpl.port || "80";
        const fallback = await shieldApi.addFirewallRuleRaw({
          action: tpl.action || "allow",
          protocol: tpl.protocol || "tcp",
          port: fallbackPort,
          from: extra?.from || tpl.from || "any",
          comment: tpl.name || `模板 ${id}`,
        });
        if (fallback.status === 409) {
          setLockout({ message: fallback.data?.error || "该规则可能阻断 SSH 连接", action: "add", payload: { action: tpl.action || "allow", protocol: tpl.protocol || "tcp", port: fallbackPort, from: extra?.from || tpl.from || "any", comment: tpl.name || `模板 ${id}` } });
        } else if (!fallback.ok) {
          notify(`应用模板失败：${fallback.data?.error || `HTTP ${fallback.status}`}`, "error");
        } else {
          notify(`已应用模板：${tpl.name || id}`, "success");
          await reloadAll({ silent: true });
        }
        return;
      }
      if (res.status === 409) {
        setLockout({ message: res.data?.error || "该规则可能阻断 SSH 连接", action: "template", templateId: id, payload: extra || {} });
        return;
      }
      if (!res.ok) {
        notify(`应用模板失败：${res.data?.error || `HTTP ${res.status}`}`, "error");
        return;
      }
      notify(res.data?.warning ? `已应用模板：${res.data.warning}` : `已应用模板：${tpl.name || id}`, "success");
      await reloadAll({ silent: true });
    } catch (err) {
      notify(`应用模板失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setTplBusy(null);
    }
  };

  const clickTemplate = (tpl: FirewallTemplate, id: string) => {
    const needsIp = tpl.needsIp || id === "allow-ip-ssh" || /ip/i.test(id) || (id === "allow-ip-ssh" && !tpl.port);
    if (needsIp) {
      setIpPromptValue("");
      setIpPrompt({ tpl, id });
      return;
    }
    void applyTemplate(tpl, id);
  };

  /* 手动封禁 */
  const submitBlock = async () => {
    const ip = blockIp.trim();
    if (!ip) {
      setBlockError("请输入要封禁的 IP 地址");
      return;
    }
    setBlockBusy(true);
    setBlockError(null);
    try {
      await shieldApi.sshBlock(
        blockDuration === "permanent"
          ? { ip, permanent: true, reason: "手动封禁" }
          : { ip, minutes: Number(blockDuration), reason: "手动封禁" },
      );
      notify(`已封禁 IP ${ip}`, "success");
      setBlockIp("");
      await loadBlocks({ silent: true });
      void loadStatus({ silent: true });
    } catch (err) {
      setBlockError(errorMessage(err));
    } finally {
      if (mountedRef.current) setBlockBusy(false);
    }
  };

  const unblock = async (ip: string) => {
    setUnblockBusy(ip);
    try {
      await shieldApi.sshBlockRelease(ip);
      notify(`已解封 ${ip}`, "success");
      await loadBlocks({ silent: true });
      void loadStatus({ silent: true });
    } catch (err) {
      notify(`解封失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setUnblockBusy(null);
    }
  };

  const backend = status?.backend || "none";
  const backendLabel = BACKEND_LABEL[backend] || backend;
  const fwEnabled = Boolean(status?.enabled);
  const fwAvailable = status ? status.available !== false && backend !== "none" : false;
  const supportsWrite = status ? status.supportsWrite !== false : true;
  const activeBlocks = blocks.filter((b) => !b.releasedAt && looseBool(b.active, true));

  return (
    <div className="space-y-3" data-testid="shield-firewall-tab">
      {/* 状态卡 */}
      <SectionCard
        tone="rose"
        title="系统防火墙"
        subtitle={status?.note || "统一管理宿主机防火墙规则与端口访问策略"}
        icon={<Flame />}
        testId="fw-status-card"
        actions={
          <>
            <Button type="button" size="sm" variant="ghost" className="h-8 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={() => void reloadAll()} disabled={loading}>
              <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
              刷新
            </Button>
            <Pill tone={fwEnabled ? "emerald" : "amber"} testId="fw-enabled-pill">
              {loading && !status ? "读取中…" : !fwAvailable ? "未安装" : fwEnabled ? "已启用" : "已关闭"}
            </Pill>
          </>
        }
      >
        {statusError ? <ErrorBanner className="mb-3" message={`读取防火墙状态失败：${statusError}`} onRetry={() => void loadStatus()} testId="fw-status-error" /> : null}
        {loading && !status ? (
          <LoadingBlock text="正在探测防火墙状态…" />
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
                <div className="text-[11px] text-slate-500">防火墙后端</div>
                <div className="mt-1 flex items-center gap-1.5">
                  <span className="text-sm font-semibold text-slate-100" data-testid="fw-backend">
                    {backendLabel}
                  </span>
                  {fwEnabled ? <CheckCircle2 className="size-3.5 text-emerald-400" /> : <AlertTriangle className="size-3.5 text-amber-400" />}
                </div>
              </div>
              <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
                <div className="text-[11px] text-slate-500">默认入站策略</div>
                <div className="mt-1 text-sm font-semibold text-slate-100" data-testid="fw-default-incoming">
                  {status?.defaultIncoming || "—"}
                </div>
              </div>
              <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
                <div className="text-[11px] text-slate-500">默认出站策略</div>
                <div className="mt-1 text-sm font-semibold text-slate-100" data-testid="fw-default-outgoing">
                  {status?.defaultOutgoing || "—"}
                </div>
              </div>
              <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
                <div className="text-[11px] text-slate-500">规则数量</div>
                <div className="mono mt-1 text-sm font-semibold text-cyan-200" data-testid="fw-rules-count">
                  {status?.rulesCount ?? rules.length}
                </div>
              </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              {!fwEnabled ? (
                <Button type="button" size="sm" variant="success" className="h-9" disabled={fwBusy === "enable" || !fwAvailable || !supportsWrite} onClick={() => void handleEnable(false)} data-testid="fw-enable-btn">
                  {fwBusy === "enable" ? <Loader2 className="size-3.5 animate-spin" /> : <Power className="size-3.5" />}
                  启用防火墙
                </Button>
              ) : (
                <Button type="button" size="sm" variant="destructive" className="h-9" disabled={fwBusy === "disable" || !supportsWrite} onClick={() => setConfirmDisable(true)} data-testid="fw-disable-btn">
                  {fwBusy === "disable" ? <Loader2 className="size-3.5 animate-spin" /> : <PowerOff className="size-3.5" />}
                  关闭防火墙
                </Button>
              )}
              {!fwAvailable && !loading ? <span className="text-[11px] text-amber-200">未检测到可用的系统防火墙（ufw / firewalld / nftables / iptables）。</span> : null}
              {!supportsWrite ? <span className="text-[11px] text-amber-200">当前后端不支持写入规则（只读模式）。</span> : null}
            </div>

            {enableBlocked ? (
              <div className="mt-3 flex flex-col gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 p-3 text-xs text-rose-100 sm:flex-row sm:items-center sm:justify-between" data-testid="fw-enable-blocked">
                <div className="flex items-start gap-2">
                  <ShieldAlert className="mt-0.5 size-4 shrink-0 text-rose-300" />
                  <div>
                    <div className="font-medium">启用前需要先放行 SSH 端口，避免远程连接被阻断</div>
                    <div className="mt-0.5 text-[11px] text-rose-200/85">{enableBlocked.message}</div>
                  </div>
                </div>
                <Button type="button" size="sm" variant="success" className="h-8 shrink-0" disabled={allowSshBusy} onClick={() => void allowSshAndEnable()} data-testid="btn-fw-allow-ssh">
                  {allowSshBusy ? <Loader2 className="size-3.5 animate-spin" /> : <ShieldCheck className="size-3.5" />}
                  放行 SSH（{enableBlocked.sshPort}/tcp）并启用
                </Button>
              </div>
            ) : null}
          </>
        )}
      </SectionCard>

      {/* 规则模板 + 添加规则 */}
      <div className="grid gap-3 lg:grid-cols-12">
        <SectionCard className="lg:col-span-5" title="规则模板" subtitle="一键添加常用放行规则" icon={<Shield />} tone="cyan" testId="fw-templates-card">
          <div className="flex flex-wrap gap-2" data-testid="fw-templates">
            {templates.map((t) => {
              const tid = t.id;
              const label = t.title || t.name || tid;
              return (
                <Button
                  key={tid}
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8"
                  disabled={!fwAvailable || !supportsWrite || tplBusy === tid}
                  onClick={() => clickTemplate(t, tid)}
                  data-testid={`fw-template-${tid}`}
                >
                  {tplBusy === tid ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
                  {label}
                </Button>
              );
            })}
          </div>
          <InfoNote tone="slate" className="mt-3">
            模板会按当前防火墙后端转换为对应规则；「仅允许指定 IP 访问 SSH」会提示输入来源 IP / CIDR。
          </InfoNote>
        </SectionCard>

        <SectionCard className="lg:col-span-7" title="添加规则" subtitle="放行 / 拒绝 / 限速入站规则" icon={<Plus />} tone="emerald" testId="fw-add-rule-card">
          <div className="grid gap-2.5 sm:grid-cols-12">
            <Field className="sm:col-span-3" label="动作">
              <NativeSelect value={action} onChange={setAction} testId="fw-rule-action" ariaLabel="规则动作">
                <option value="allow">允许 allow</option>
                <option value="deny">拒绝 deny</option>
                <option value="limit">限速 limit</option>
              </NativeSelect>
            </Field>
            <Field className="sm:col-span-3" label="协议">
              <NativeSelect value={proto} onChange={setProto} testId="fw-rule-proto" ariaLabel="规则协议">
                <option value="tcp">tcp</option>
                <option value="udp">udp</option>
                <option value="any">any</option>
              </NativeSelect>
            </Field>
            <Field className="sm:col-span-3" label="端口">
              <Input value={port} onChange={(e) => setPort(e.target.value)} placeholder="如 80 或 8000:8100" className="mono h-9" data-testid="fw-rule-port" aria-label="端口" />
            </Field>
            <Field className="sm:col-span-3" label="来源（默认 any）">
              <Input value={from} onChange={(e) => setFrom(e.target.value)} placeholder="any / IP / CIDR" className="mono h-9" data-testid="fw-rule-from" aria-label="来源" />
            </Field>
            <Field className="sm:col-span-9" label="备注">
              <Input value={comment} onChange={(e) => setComment(e.target.value)} placeholder="例如：放行网站 HTTP" className="h-9" data-testid="fw-rule-comment" aria-label="备注" />
            </Field>
            <div className="flex items-end sm:col-span-3">
              <Button type="button" size="sm" variant="success" className="h-9 w-full" disabled={addBusy || !fwAvailable || !supportsWrite} onClick={() => void submitRule(false)} data-testid="btn-fw-add-rule">
                {addBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
                添加规则
              </Button>
            </div>
          </div>
          {addError ? <ErrorBanner className="mt-3" message={addError} testId="fw-add-error" /> : null}
          {addResult ? (
            <InfoNote tone={addResult.ok ? "emerald" : "rose"} className="mt-3" testId="fw-add-result">
              {addResult.text}
            </InfoNote>
          ) : null}
          <div className="mt-2 text-[10.5px] text-slate-500">端口支持单个（80）、范围（8000:8100）或逗号列表（80,443），最多 20 项；拒绝规则若可能阻断 SSH 会二次确认。</div>
        </SectionCard>
      </div>

      {/* 规则表 */}
      <SectionCard
        tone="rose"
        title="防火墙规则"
        subtitle={rulesError ? "读取规则失败" : `共 ${rules.length} 条规则（${backendLabel}）`}
        icon={<ListIcon />}
        testId="fw-rules-card"
      >
        {rulesError ? <ErrorBanner className="mb-3" message={`读取规则失败：${rulesError}`} onRetry={() => void loadRules()} /> : null}
        {rulesLoading && rules.length === 0 ? (
          <LoadingBlock text="正在读取防火墙规则…" />
        ) : rules.length === 0 ? (
          <EmptyHint icon={<Shield />} title="暂无防火墙规则" description="可使用上方的「添加规则」或「规则模板」快速创建常用规则。" testId="fw-rules-empty" />
        ) : (
          <TableWrap testId="fw-rules-table">
            <thead>
              <tr>
                <Th>动作</Th>
                <Th>方向</Th>
                <Th>协议</Th>
                <Th>端口</Th>
                <Th>来源</Th>
                <Th>备注</Th>
                <Th>来源后端</Th>
                <Th className="text-right">操作</Th>
              </tr>
            </thead>
            <tbody>
              {rules.map((r, idx) => (
                <tr key={r.id || idx} data-testid={`fw-rule-row-${idx}`}>
                  <Td>
                    <Pill tone={r.action === "allow" ? "emerald" : r.action === "deny" ? "rose" : "amber"} testId={`fw-rule-action-${idx}`}>
                      {r.action}
                    </Pill>
                  </Td>
                  <Td className="mono text-slate-400">{r.direction || "in"}</Td>
                  <Td className="mono text-slate-300">{r.protocol || "any"}</Td>
                  <Td className="mono whitespace-nowrap text-slate-100">{r.port || "any"}</Td>
                  <Td className="mono whitespace-nowrap text-slate-300">{r.from || "any"}</Td>
                  <Td className="max-w-[180px] truncate text-slate-400" title={r.comment || r.raw || ""}>
                    {r.comment || "—"}
                  </Td>
                  <Td className="mono text-[10.5px] text-slate-500">{r.source || "—"}</Td>
                  <Td>
                    <div className="flex justify-end">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-[11px] text-rose-300 hover:bg-rose-500/10 hover:text-rose-200"
                        disabled={ruleDelBusy === r.id || !supportsWrite}
                        onClick={() => setConfirmDelRule(r)}
                        data-testid={`btn-fw-rule-del-${idx}`}
                      >
                        {ruleDelBusy === r.id ? <Loader2 className="size-3 animate-spin" /> : <Trash2 className="size-3" />}
                        删除
                      </Button>
                    </div>
                  </Td>
                </tr>
              ))}
            </tbody>
          </TableWrap>
        )}
      </SectionCard>

      {/* 端口视角 + 黑名单 */}
      <div className="grid gap-3 lg:grid-cols-12">
        <SectionCard className="lg:col-span-7" tone="cyan" title="端口视角" subtitle="当前监听端口与防火墙放行状态交叉比对" icon={<Network />} testId="fw-ports-card">
          {portsError ? <ErrorBanner className="mb-3" message={`读取端口列表失败：${portsError}`} onRetry={() => void loadPorts()} /> : null}
          {portsLoading && ports.length === 0 ? (
            <LoadingBlock text="正在枚举监听端口…" />
          ) : !portsAvailable ? (
            <EmptyHint icon={<Info />} title="当前环境不支持端口视角" description="未检测到 ss 命令或防火墙模块不可用。" testId="fw-ports-unavailable" />
          ) : ports.length === 0 ? (
            <EmptyHint icon={<Network />} title="暂无监听端口" description="未发现处于监听状态的 TCP/UDP 端口。" testId="fw-ports-empty" />
          ) : (
            <TableWrap testId="fw-ports-table">
              <thead>
                <tr>
                  <Th>端口</Th>
                  <Th>协议</Th>
                  <Th>监听地址</Th>
                  <Th>进程</Th>
                  <Th>防火墙放行</Th>
                  <Th>风险</Th>
                </tr>
              </thead>
              <tbody>
                {ports.map((p, i) => (
                  <tr key={`${p.proto}-${p.addr}-${p.port}-${i}`} data-testid={`fw-port-row-${i}`}>
                    <Td className="mono font-medium text-slate-100">{p.port}</Td>
                    <Td className="mono text-slate-400">{p.proto}</Td>
                    <Td className="mono whitespace-nowrap text-slate-400">{p.addr}</Td>
                    <Td className="max-w-[160px] truncate text-slate-300" title={p.process ? `${p.process}${p.pid ? ` (pid ${p.pid})` : ""}` : ""}>
                      {p.process || "—"}
                    </Td>
                    <Td>
                      <Pill tone={p.firewallOpen ? "emerald" : "slate"}>{p.firewallOpen ? "已放行" : "未放行"}</Pill>
                    </Td>
                    <Td>
                      {p.risk ? (
                        <Pill tone={p.risk === "high" ? "rose" : p.risk === "medium" ? "amber" : "sky"} testId={`fw-port-risk-${i}`}>
                          {riskLabel(p.risk)}
                        </Pill>
                      ) : (
                        <span className="text-slate-600">—</span>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </TableWrap>
          )}
          {(status?.ports || []).length > 0 ? (
            <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
              <span className="text-slate-500">防火墙端口状态：</span>
              {(status?.ports || []).slice(0, 16).map((pp, i) => (
                <span
                  key={`${pp.proto}-${pp.port}-${i}`}
                  className={cn(
                    "mono rounded-md border px-1.5 py-px text-[10.5px]",
                    pp.state === "open" ? "border-emerald-400/30 bg-emerald-500/10 text-emerald-200" : "border-white/[0.08] bg-white/[0.02] text-slate-400",
                  )}
                >
                  {pp.port}/{pp.proto} · {pp.state === "open" ? "open" : pp.state || "closed"}
                </span>
              ))}
            </div>
          ) : null}
        </SectionCard>

        <SectionCard className="lg:col-span-5" tone="rose" title="IP 黑名单" subtitle={`当前生效 ${activeBlocks.length} 条 / 共 ${blocks.length} 条`} icon={<Ban />} testId="fw-blocklist-card">
          <div className="mb-3 flex flex-col gap-2 rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input value={blockIp} onChange={(e) => setBlockIp(e.target.value)} placeholder="IP 地址，如 203.0.113.10" className="mono h-8 flex-1 text-xs" data-testid="fw-block-ip" aria-label="手动封禁 IP" />
              <NativeSelect value={blockDuration} onChange={(v) => setBlockDuration(v as "10" | "60" | "permanent")} testId="fw-block-duration" ariaLabel="封禁时长" className="h-8 w-full text-xs sm:w-28">
                <option value="10">10 分钟</option>
                <option value="60">1 小时</option>
                <option value="permanent">永久</option>
              </NativeSelect>
              <Button type="button" size="sm" variant="destructive" className="h-8 shrink-0" disabled={blockBusy || !blockIp.trim()} onClick={() => void submitBlock()} data-testid="btn-fw-block">
                {blockBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Ban className="size-3.5" />}
                封禁
              </Button>
            </div>
            {blockError ? <div className="text-[11px] text-rose-300" data-testid="fw-block-error">{blockError}</div> : null}
            <div className="text-[10.5px] text-slate-500">手动封禁默认永久，仅允许手动解封；支持 10 分钟 / 1 小时临时封禁。</div>
          </div>

          {blocksError ? <ErrorBanner className="mb-3" message={`读取黑名单失败：${blocksError}`} onRetry={() => void loadBlocks()} /> : null}
          {blocksLoading && blocks.length === 0 ? (
            <LoadingBlock text="正在读取黑名单…" />
          ) : blocks.length === 0 ? (
            <EmptyHint icon={<ShieldCheck />} title="黑名单为空" description="没有被封禁的 IP 地址。" testId="fw-blocklist-empty" />
          ) : (
            <TableWrap testId="fw-blocklist-table">
              <thead>
                <tr>
                  <Th>IP</Th>
                  <Th>原因</Th>
                  <Th>来源</Th>
                  <Th>时长</Th>
                  <Th className="text-right">操作</Th>
                </tr>
              </thead>
              <tbody>
                {blocks.map((b, idx) => {
                  const active = !b.releasedAt && looseBool(b.active, true);
                  return (
                    <tr key={b.id || `${b.ip}-${idx}`} data-testid={`fw-block-row-${idx}`} data-active={active ? "1" : "0"}>
                      <Td className="mono whitespace-nowrap text-slate-100">{b.ip}</Td>
                      <Td className="max-w-[140px] truncate text-slate-400" title={b.reason || ""}>
                        {b.reason || "—"}
                      </Td>
                      <Td className="text-slate-400">{b.source || "—"}</Td>
                      <Td className="whitespace-nowrap text-[11px] text-slate-400">
                        {looseBool(b.permanent) ? <Pill tone="rose">永久</Pill> : b.expiresAt ? `至 ${formatTime(b.expiresAt)}` : "临时"}
                      </Td>
                      <Td>
                        <div className="flex justify-end">
                          {active ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 px-2 text-[11px] text-emerald-200 hover:border-emerald-400/50"
                              disabled={unblockBusy === b.ip}
                              onClick={() => void unblock(b.ip)}
                              data-testid={`btn-fw-unblock-${b.ip}`}
                            >
                              {unblockBusy === b.ip ? <Loader2 className="size-3 animate-spin" /> : <Unlock className="size-3" />}
                              解封
                            </Button>
                          ) : (
                            <Pill tone="slate">已解封</Pill>
                          )}
                        </div>
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </TableWrap>
          )}
        </SectionCard>
      </div>

      <InfoNote tone="amber">
        安全提示：防火墙规则可能阻断当前 SSH 连接。添加拒绝规则或启用防火墙前，系统会自动检查 SSH 端口是否已放行；请同时确认云厂商安全组配置。
      </InfoNote>

      {/* 关闭防火墙确认 */}
      <ConfirmDialog
        open={confirmDisable}
        onOpenChange={setConfirmDisable}
        title="关闭系统防火墙？"
        description="关闭后所有端口将不再受防火墙规则保护，主机暴露面会增大。确定要继续吗？"
        confirmText="确认关闭"
        busy={fwBusy === "disable"}
        onConfirm={handleDisable}
        dialogTestId="fw-disable-confirm"
        confirmTestId="btn-fw-disable-confirm"
      />

      {/* 删除规则确认 */}
      <ConfirmDialog
        open={Boolean(confirmDelRule)}
        onOpenChange={(v) => (!v ? setConfirmDelRule(null) : undefined)}
        title="删除该防火墙规则？"
        description={
          confirmDelRule ? (
            <>
              将删除规则：<span className="mono text-slate-200">{confirmDelRule.action} {confirmDelRule.protocol || "any"} {confirmDelRule.port || "any"} from {confirmDelRule.from || "any"}</span>
              {confirmDelRule.comment ? `（${confirmDelRule.comment}）` : ""}。
            </>
          ) : undefined
        }
        confirmText="删除"
        busy={Boolean(confirmDelRule && ruleDelBusy === confirmDelRule.id)}
        onConfirm={async () => {
          if (confirmDelRule) await deleteRule(confirmDelRule);
        }}
        dialogTestId="fw-rule-del-confirm"
        confirmTestId="btn-fw-rule-del-confirm"
      />

      {/* 409 防锁死确认 */}
      <Dialog open={Boolean(lockout)} onOpenChange={(v) => (!v && !forceBusy ? setLockout(null) : undefined)}>
        <DialogContent className="max-w-md" data-testid="fw-lockout-dialog">
          <DialogHeader>
            <div className="flex items-center gap-2.5">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-rose-400/30 bg-rose-500/15 text-rose-300">
                <ShieldAlert className="size-5" />
              </span>
              <div>
                <DialogTitle>检测到锁死风险</DialogTitle>
                <DialogDescription>{lockout?.message || "该规则可能阻断 SSH 连接。"}</DialogDescription>
              </div>
            </div>
          </DialogHeader>
          <InfoNote tone="amber">
            继续操作可能导致你无法通过 SSH 远程连接本机。请确认你可以通过本地控制台 / VNC / 云厂商救援通道恢复访问，或调整规则来源后再试。
          </InfoNote>
          <DialogFooter>
            <Button type="button" size="sm" variant="outline" onClick={() => setLockout(null)} disabled={forceBusy} data-testid="btn-fw-lockout-cancel">
              取消
            </Button>
            <Button type="button" size="sm" variant="destructive" onClick={() => void forceLockoutAction()} disabled={forceBusy} data-testid="btn-fw-force">
              {forceBusy ? <Loader2 className="size-3.5 animate-spin" /> : <AlertTriangle className="size-3.5" />}
              我已了解风险，强制继续
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 模板输入 IP */}
      <Dialog open={Boolean(ipPrompt)} onOpenChange={(v) => (!v ? setIpPrompt(null) : undefined)}>
        <DialogContent className="max-w-md" data-testid="fw-template-ip-dialog">
          <DialogHeader>
            <DialogTitle>{ipPrompt?.tpl.title || ipPrompt?.tpl.name || "仅允许指定 IP 访问"}</DialogTitle>
            <DialogDescription>请输入允许访问 SSH 的来源 IP 或 CIDR（如 203.0.113.10 或 203.0.113.0/24）。</DialogDescription>
          </DialogHeader>
          <Field label="允许的来源 IP / CIDR" htmlFor="fw-template-from">
            <Input
              id="fw-template-from"
              value={ipPromptValue}
              onChange={(e) => setIpPromptValue(e.target.value)}
              placeholder="例如 203.0.113.10"
              className="mono"
              data-testid="fw-template-from"
              autoFocus
            />
          </Field>
          <DialogFooter>
            <Button type="button" size="sm" variant="outline" onClick={() => setIpPrompt(null)}>
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              variant="success"
              disabled={!ipPromptValue.trim() || Boolean(tplBusy)}
              onClick={() => {
                if (!ipPrompt) return;
                const fromVal = ipPromptValue.trim();
                const { tpl, id } = ipPrompt;
                setIpPrompt(null);
                void applyTemplate({ ...tpl, port: tpl.port || "22" }, id, { from: fromVal });
              }}
              data-testid="btn-fw-template-apply"
            >
              应用
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

    </div>
  );
}

function ListIcon() {
  return <Flame className="size-4" />;
}

export default FirewallTab;
