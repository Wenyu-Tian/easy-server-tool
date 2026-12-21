"use client";

import * as React from "react";
import {
  Activity,
  Bell,
  BellRing,
  CheckCheck,
  FileCode2,
  Flame,
  Globe,
  Hammer,
  Info,
  KeyRound,
  Loader2,
  Radar,
  RefreshCw,
  ScanSearch,
  Server,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  TriangleAlert,
  Type,
  X,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import type { NativePanelProps } from "@/components/plugins/nativePanels";
import { ApiRequestError, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { shieldApi } from "@/lib/panels/servershield/api";
import type { AlertsResponse, ShieldHostInfo, ShieldOverview, ShieldTabKey } from "@/lib/panels/servershield/types";
import { ConfirmDialog, EmptyHint, ErrorBanner, Pill, SectionCard, SeverityBadge, Toggle, formatTime } from "./common";
import { ServerTab } from "./ServerTab";
import { SshTab } from "./SshTab";
import { FirewallTab } from "./FirewallTab";
import { WebTab } from "./WebTab";
import { DetectTab } from "./DetectTab";
import { WordsTab } from "./WordsTab";
import { PhpTab } from "./PhpTab";
import { IntrusionTab } from "./IntrusionTab";
import { HardeningTab } from "./HardeningTab";
import { ScanDetectTab } from "./ScanDetectTab";

export type ShieldPanelProps = NativePanelProps;

const TAB_STORAGE_KEY = "shield:tab";
const OVERVIEW_POLL_MS = 15000;
const ALERTS_POLL_MS = 30000;

export const SHIELD_TABS: { key: ShieldTabKey; label: string; icon: LucideIcon; testId: string }[] = [
  { key: "firewall", label: "系统防火墙", icon: Flame, testId: "shield-tab-firewall" },
  { key: "ssh", label: "SSH管理", icon: Terminal, testId: "shield-tab-ssh" },
  { key: "server", label: "服务器安全", icon: Server, testId: "shield-tab-server" },
  { key: "web", label: "网站安全", icon: Globe, testId: "shield-tab-web" },
  { key: "detect", label: "安全检测", icon: ScanSearch, testId: "shield-tab-detect" },
  { key: "words", label: "违规词检测", icon: Type, testId: "shield-tab-words" },
  { key: "php", label: "PHP网站安全", icon: FileCode2, testId: "shield-tab-php" },
  { key: "intrusion", label: "入侵防御", icon: ShieldAlert, testId: "shield-tab-intrusion" },
  { key: "hardening", label: "系统加固", icon: Hammer, testId: "shield-tab-hardening" },
  { key: "scan", label: "扫描感知", icon: Radar, testId: "shield-tab-scan" },
];

const VALID_TABS = new Set<string>(SHIELD_TABS.map((t) => t.key));

function readInitialTab(): ShieldTabKey {
  try {
    const sp = new URLSearchParams(window.location.search);
    const fromQuery = sp.get("tab");
    if (fromQuery && VALID_TABS.has(fromQuery)) return fromQuery as ShieldTabKey;
    const hash = window.location.hash || "";
    const m = /(?:^|[#&?])tab=([a-z]+)/.exec(hash);
    if (m && VALID_TABS.has(m[1])) return m[1] as ShieldTabKey;
    const saved = window.localStorage.getItem(TAB_STORAGE_KEY);
    if (saved && VALID_TABS.has(saved)) return saved as ShieldTabKey;
  } catch {
    /* localStorage / URL 不可用时回退默认 */
  }
  return "server";
}

function persistTab(tab: ShieldTabKey) {
  try {
    window.localStorage.setItem(TAB_STORAGE_KEY, tab);
  } catch {
    /* ignore */
  }
}

export function ShieldPanel({ pluginId, panelId, onNotify, onNavigate, onOpenPluginPanel }: ShieldPanelProps) {
  void pluginId;
  void panelId;
  void onOpenPluginPanel;

  const notify = React.useCallback(
    (msg: string, type: "info" | "success" | "error" = "info") => {
      if (onNotify) onNotify(msg, type);
      else if (type === "success") toast.success(msg);
      else if (type === "error") toast.error(msg);
      else toast.info(msg);
    },
    [onNotify],
  );

  const [tab, setTabState] = React.useState<ShieldTabKey>(() => readInitialTab());
  const setTab = React.useCallback((next: ShieldTabKey) => {
    setTabState(next);
    persistTab(next);
  }, []);

  const [overview, setOverview] = React.useState<ShieldOverview | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [disabled, setDisabled] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [refreshTick, setRefreshTick] = React.useState(0);
  const [lastRefreshed, setLastRefreshed] = React.useState<Date | null>(null);
  const [protectionBusy, setProtectionBusy] = React.useState(false);
  const [hostMeta, setHostMeta] = React.useState<ShieldHostInfo | null>(null);
  const [platform, setPlatform] = React.useState<string>("");

  const [alerts, setAlerts] = React.useState<AlertsResponse | null>(null);
  const [alertsOpen, setAlertsOpen] = React.useState(false);
  const [alertsLoading, setAlertsLoading] = React.useState(false);
  const [alertsBusy, setAlertsBusy] = React.useState<string | null>(null);
  const [confirmClearAlerts, setConfirmClearAlerts] = React.useState(false);

  const mountedRef = React.useRef(true);
  const seqRef = React.useRef(0);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadOverview = React.useCallback(async (opts: { silent?: boolean; refresh?: boolean } = {}) => {
    const seq = ++seqRef.current;
    if (!opts.silent) setLoading(true);
    try {
      const res = await shieldApi.getOverview({ refresh: opts.refresh });
      if (!mountedRef.current || seq !== seqRef.current) return;
      setOverview(res);
      setError(null);
      setDisabled(false);
      setLastRefreshed(new Date());
      if (res.platform) setPlatform(String(res.platform));
      if (res.host && (res.host.hostname || res.host.distro)) setHostMeta(res.host);
    } catch (err) {
      if (!mountedRef.current || seq !== seqRef.current) return;
      const status = err instanceof ApiRequestError ? err.status : 0;
      if (status === 503) {
        setDisabled(true);
        setError(errorMessage(err) || "安全卫士插件未启用或尚未就绪");
      } else if (status === 404) {
        // Windows 降级等场景：保持页面可用，仅在无数据时占位
        setError(null);
        setOverview((prev) => prev ?? { platform: "windows" });
      } else {
        setError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current && seq === seqRef.current) setLoading(false);
    }
  }, []);

  const loadHostMeta = React.useCallback(async () => {
    try {
      const res = await shieldApi.getHost();
      if (!mountedRef.current || !res) return;
      const h = (res.host && typeof res.host === "object" ? res.host : res) as ShieldHostInfo;
      if (h && (h.hostname || h.distro || h.os)) {
        setHostMeta((prev) => ({ ...(prev || ({} as ShieldHostInfo)), ...h }));
      }
      const p = (res.platform as string | undefined) || (h?.os as string | undefined) || "";
      if (p) setPlatform((prev) => prev || String(p));
    } catch {
      /* /host 为可选端点（404 时回退 overview.host） */
    }
  }, []);

  const loadAlerts = React.useCallback(async (opts: { silent?: boolean } = {}) => {
    if (!opts.silent) setAlertsLoading(true);
    try {
      const res = await shieldApi.getAlerts({ pageSize: 50 });
      if (!mountedRef.current) return;
      setAlerts(res && Array.isArray(res.items) ? res : { items: [], total: 0 });
    } catch {
      if (!mountedRef.current) return;
      if (!opts.silent) setAlerts((prev) => prev ?? { items: [], total: 0 });
    } finally {
      if (mountedRef.current && !opts.silent) setAlertsLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadOverview();
    void loadAlerts({ silent: true });
    // /host 为可选端点：仅在尚未从 overview 获得宿主机信息时请求
    void loadHostMeta();
  }, [loadOverview, loadHostMeta, loadAlerts]);

  /* 15s 轮询 overview（页面可见时） */
  React.useEffect(() => {
    if (disabled) return;
    const id = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void loadOverview({ silent: true });
      void loadAlerts({ silent: true });
    }, OVERVIEW_POLL_MS);
    return () => window.clearInterval(id);
  }, [disabled, loadOverview, loadAlerts]);

  /* 告警弹窗打开时较短间隔刷新 */
  React.useEffect(() => {
    if (!alertsOpen) return;
    void loadAlerts();
    const id = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void loadAlerts({ silent: true });
    }, ALERTS_POLL_MS);
    return () => window.clearInterval(id);
  }, [alertsOpen, loadAlerts]);

  const handleRefresh = React.useCallback(async () => {
    setRefreshing(true);
    try {
      await loadOverview({ silent: true, refresh: true });
      void loadHostMeta();
      void loadAlerts({ silent: true });
      setRefreshTick((n) => n + 1);
      notify("已刷新安全态势", "success");
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  }, [loadOverview, loadHostMeta, loadAlerts, notify]);

  const protectionEnabled = Boolean(overview?.protection?.enabled);
  const protectionConfigurable = overview?.protection?.configurable !== false;

  const handleToggleProtection = React.useCallback(
    async (next: boolean) => {
      setProtectionBusy(true);
      try {
        const res = await shieldApi.putProtection(next);
        if (!mountedRef.current) return;
        const enabled = typeof res?.enabled === "boolean" ? res.enabled : next;
        setOverview((prev) => (prev ? { ...prev, protection: { ...(prev.protection || {}), enabled } } : prev));
        notify(enabled ? "已开启安全防护总开关" : "已关闭安全防护总开关（自动响应类后台任务将暂停）", enabled ? "success" : "info");
        void loadOverview({ silent: true });
      } catch (err) {
        if (mountedRef.current) notify(`切换防护开关失败：${errorMessage(err)}`, "error");
      } finally {
        if (mountedRef.current) setProtectionBusy(false);
      }
    },
    [notify, loadOverview],
  );

  const handleAck = async (id: string) => {
    setAlertsBusy(id);
    try {
      await shieldApi.ackAlert(id);
      notify("已确认告警", "success");
      await loadAlerts({ silent: true });
    } catch (err) {
      notify(`确认告警失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setAlertsBusy(null);
    }
  };

  const handleAckAll = async () => {
    setAlertsBusy("all");
    try {
      await shieldApi.ackAllAlerts();
      notify("已全部标记为已确认", "success");
      await loadAlerts({ silent: true });
    } catch (err) {
      notify(`批量确认失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setAlertsBusy(null);
    }
  };

  const handleClearAlerts = async () => {
    setAlertsBusy("clear");
    try {
      await shieldApi.clearAlerts();
      setConfirmClearAlerts(false);
      notify("已清空告警记录", "success");
      await loadAlerts({ silent: true });
    } catch (err) {
      notify(`清空告警失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setAlertsBusy(null);
    }
  };

  const openAlertCount = React.useMemo(() => {
    if (!alerts) return 0;
    if (alerts.counts && typeof alerts.counts.open === "number") return alerts.counts.open;
    if (alerts.counts) {
      const sum = Number(alerts.counts.high || 0) + Number(alerts.counts.medium || 0) + Number(alerts.counts.low || 0);
      if (sum > 0) return sum;
    }
    return alerts.items.filter((a) => (a.status || "open") === "open").length;
  }, [alerts]);

  const reloadOverview = React.useCallback(
    (opts?: { silent?: boolean; refresh?: boolean }) => loadOverview({ silent: opts?.silent, refresh: opts?.refresh }),
    [loadOverview],
  );
  const patchOverview = React.useCallback((updater: (prev: ShieldOverview) => ShieldOverview) => {
    setOverview((prev) => (prev ? updater(prev) : prev));
  }, []);

  const host = hostMeta || overview?.host || null;
  // overview.platform 为准；其次 /host 返回的 platform，再回退 host.os
  const effectivePlatform = (overview?.platform || platform || host?.os || "").toLowerCase();
  const isWindows = effectivePlatform === "windows";
  const hostLine = [host?.hostname, host?.distro, host?.kernel].filter(Boolean).join(" · ");
  const alertItems = alerts?.items || [];
  const openAlerts = alertItems.filter((a) => (a.status || "open") === "open");

  const tabProps = {
    notify,
    refreshTick,
    platform: effectivePlatform,
    onNavigate,
    onSwitchTab: setTab,
  };

  return (
    <div
      className="glass-panel relative flex h-full min-h-0 flex-col overflow-hidden rounded-2xl"
      data-testid="shield-root"
      data-platform={effectivePlatform || "unknown"}
      data-tab={tab}
    >
      <div className="pointer-events-none absolute inset-x-12 top-0 h-px bg-gradient-to-r from-transparent via-rose-400/70 to-transparent" />

      {/* 顶部 header */}
      <div className="flex shrink-0 flex-col gap-3 border-b border-white/[0.07] px-4 py-3.5 sm:px-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className="relative flex size-10 shrink-0 items-center justify-center rounded-xl text-rose-300"
            style={{
              background: "linear-gradient(145deg, rgba(244,63,94,0.26), rgba(244,63,94,0.06))",
              boxShadow: "inset 0 0 0 1px rgba(244,63,94,0.30), 0 8px 24px -12px rgba(244,63,94,0.75)",
            }}
          >
            <ShieldAlert className="size-5" strokeWidth={1.9} />
            <span className={cn("absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-[#0a1020]", protectionEnabled ? "bg-emerald-400" : "bg-slate-500")} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[17px] font-semibold tracking-tight text-slate-50">安全卫士</h1>
              <span className="mono rounded-md border border-rose-400/25 bg-rose-400/[0.08] px-1.5 py-px text-[10px] font-medium text-rose-200">server-shield</span>
              {isWindows ? <Pill tone="amber">Windows · 降级模式</Pill> : null}
            </div>
            <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-400" data-testid="shield-host-pill">
              <span className="truncate font-medium text-slate-200">{host?.hostname || "本机宿主机"}</span>
              {host?.distro ? <span className="truncate">{host.distro}</span> : null}
              {host?.kernel ? <span className="mono hidden truncate text-[11px] text-slate-500 sm:inline">{host.kernel}</span> : null}
              <span className="mono text-[10.5px] uppercase text-slate-500">{isWindows ? "windows" : effectivePlatform || "linux"}</span>
              {host?.isRoot === false && host?.canSudo === false ? <Pill tone="amber">无 sudo 权限</Pill> : null}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="glass-subtle flex h-9 items-center gap-2 rounded-xl px-2.5 text-[11px] text-slate-300" title="安全防护总开关：关闭后自动响应类后台任务不执行">
            <ShieldCheck className={cn("size-3.5", protectionEnabled ? "text-emerald-300" : "text-slate-500")} />
            <span className="whitespace-nowrap">{protectionEnabled ? "防护已开启" : "防护已关闭"}</span>
            <Toggle
              checked={protectionEnabled}
              onChange={(v) => void handleToggleProtection(v)}
              disabled={!overview || disabled || protectionBusy}
              busy={protectionBusy}
              size="sm"
              tone="emerald"
              testId="shield-protection-toggle"
              ariaLabel="安全防护总开关"
            />
          </div>
          <button
            type="button"
            onClick={() => setAlertsOpen(true)}
            className={cn(
              "relative inline-flex h-9 items-center gap-1.5 rounded-xl border px-2.5 text-xs transition-all",
              openAlertCount > 0
                ? "border-rose-400/40 bg-rose-500/12 text-rose-100 hover:bg-rose-500/20"
                : "border-white/[0.1] bg-white/[0.03] text-slate-300 hover:border-white/[0.2]",
            )}
            data-testid="shield-alert-btn"
            title="查看安全告警"
            aria-label="安全告警"
          >
            {openAlertCount > 0 ? <BellRing className="size-3.5 animate-pulse" /> : <Bell className="size-3.5" />}
            <span className="hidden sm:inline">告警</span>
            <span
              className={cn(
                "mono inline-flex min-w-[1.25rem] items-center justify-center rounded-full px-1.5 py-px text-[10.5px] font-semibold",
                openAlertCount > 0 ? "bg-rose-500/25 text-rose-100" : "bg-white/[0.07] text-slate-300",
              )}
              data-testid="shield-alert-count"
            >
              {openAlertCount}
            </span>
          </button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-9 shrink-0"
            data-testid="btn-shield-refresh"
            disabled={refreshing || disabled}
            onClick={() => void handleRefresh()}
            title="刷新全部安全数据"
          >
            <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
            <span className="hidden sm:inline">刷新</span>
          </Button>
        </div>
      </div>

      {/* 顶部页签（横向可滚动） */}
      <div className="shrink-0 border-b border-white/[0.06] px-3 py-2 sm:px-4">
        <div
          className="scrollbar-thin flex max-w-full items-center gap-1 overflow-x-auto rounded-xl border border-white/[0.06] bg-[rgba(8,14,30,0.55)] p-1"
          role="tablist"
          aria-label="安全卫士功能分区"
          data-testid="shield-tabs"
        >
          {SHIELD_TABS.map((t) => {
            const Icon = t.icon;
            const active = tab === t.key;
            return (
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={t.testId}
                data-active={active ? "true" : "false"}
                onClick={() => setTab(t.key)}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-all sm:px-3",
                  active
                    ? "bg-gradient-to-r from-rose-500/22 to-amber-400/10 text-rose-50 shadow-[inset_0_0_0_1px_rgba(244,63,94,0.42),0_0_20px_-8px_rgba(244,63,94,0.75)]"
                    : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200",
                )}
              >
                <Icon className={cn("size-3.5", active ? "text-rose-300" : "text-slate-500")} />
                <span className="whitespace-nowrap">{t.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* 内容区 */}
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-4 sm:px-5">
        {isWindows ? (
          <div
            className="mb-3 flex items-start gap-2 rounded-xl border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-100"
            data-testid="shield-windows-banner"
            role="note"
          >
            <Info className="mt-0.5 size-3.5 shrink-0 text-amber-300" />
            <span>当前宿主为 Windows：部分安全能力仅支持只读检测或不可用。</span>
          </div>
        ) : null}

        {disabled ? (
          <div
            className="mb-3 flex items-start gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-100"
            data-testid="shield-disabled-banner"
            role="alert"
          >
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-rose-300" />
            <div className="min-w-0 flex-1">
              <div className="font-medium">安全卫士插件当前不可用</div>
              <div className="mt-0.5 break-words text-rose-200/85">{error || "插件可能已被停用或后端尚未启动（HTTP 503）。"}</div>
            </div>
          </div>
        ) : null}

        {error && !disabled ? <ErrorBanner className="mb-3" message={`加载总览失败：${error}`} onRetry={() => void loadOverview()} testId="shield-overview-error" /> : null}

        <div role="tabpanel" data-testid={`shield-panel-${tab}`} className="min-w-0">
          {tab === "server" ? (
            <ServerTab
              overview={overview}
              loading={loading && !overview}
              error={disabled ? null : error}
              platform={effectivePlatform}
              notify={notify}
              refreshTick={refreshTick}
              onNavigate={onNavigate}
              onSwitchTab={setTab}
              onReloadOverview={reloadOverview}
              onOverviewPatch={patchOverview}
            />
          ) : null}
          {tab === "ssh" ? <SshTab {...tabProps} /> : null}
          {tab === "firewall" ? <FirewallTab {...tabProps} /> : null}
          {tab === "web" ? <WebTab {...tabProps} /> : null}
          {tab === "detect" ? <DetectTab {...tabProps} /> : null}
          {tab === "words" ? <WordsTab {...tabProps} /> : null}
          {tab === "php" ? <PhpTab {...tabProps} /> : null}
          {tab === "intrusion" ? <IntrusionTab {...tabProps} /> : null}
          {tab === "hardening" ? <HardeningTab {...tabProps} /> : null}
          {tab === "scan" ? <ScanDetectTab {...tabProps} /> : null}
        </div>

        <div className="mono mt-4 flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-slate-600">
          <span>所有写操作均记录审计日志 · 配置变更自动备份并校验</span>
          <span>{lastRefreshed ? `最近刷新 ${formatTime(lastRefreshed.toISOString())}` : "尚未刷新"}</span>
        </div>
      </div>

      {/* 告警弹窗 */}
      <Dialog open={alertsOpen} onOpenChange={setAlertsOpen}>
        <DialogContent className="max-w-xl" data-testid="shield-alerts-dialog">
          <DialogHeader>
            <div className="flex items-center gap-2.5">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-rose-400/30 bg-rose-500/15 text-rose-300">
                <BellRing className="size-4" />
              </span>
              <div className="min-w-0">
                <DialogTitle>安全告警</DialogTitle>
                <DialogDescription>
                  共 {alerts?.total ?? alertItems.length} 条 · 待处理 <span className="text-rose-200">{openAlertCount}</span> 条
                </DialogDescription>
              </div>
            </div>
          </DialogHeader>
          <DialogBody className="-mx-1 px-1">
            {alertsLoading && alertItems.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-8 text-xs text-slate-400">
                <Loader2 className="size-4 animate-spin text-cyan-300" />
                正在加载告警…
              </div>
            ) : alertItems.length === 0 ? (
              <EmptyHint icon={<ShieldCheck />} title="暂无安全告警" description="系统运行平稳。当检测到异常登录、暴力破解、扫描或入侵事件时，会在这里提醒你。" testId="shield-alerts-empty" />
            ) : (
              <ul className="space-y-2" data-testid="shield-alerts-list">
                {alertItems.map((a) => {
                  const isOpen = (a.status || "open") === "open";
                  return (
                    <li key={a.id} className={cn("rounded-xl border p-3", isOpen ? "border-rose-400/25 bg-rose-500/[0.06]" : "border-white/[0.07] bg-white/[0.02] opacity-80")} data-testid={`shield-alert-${a.id}`}>
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <SeverityBadge severity={a.severity} />
                            {a.kind ? <span className="mono rounded bg-white/[0.06] px-1.5 py-px text-[10px] text-slate-400">{a.kind}</span> : null}
                            {!isOpen ? <Pill tone="slate">已确认</Pill> : null}
                          </div>
                          <div className="mt-1 break-words text-xs font-medium text-slate-100">{a.title || "未命名告警"}</div>
                          {a.detail ? <div className="mt-0.5 break-words text-[11px] leading-relaxed text-slate-400">{a.detail}</div> : null}
                          <div className="mono mt-1 text-[10.5px] text-slate-500">
                            {formatTime(a.createdAt)}
                            {a.source ? ` · 来源 ${a.source}` : ""}
                          </div>
                        </div>
                        {isOpen ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 shrink-0 px-2 text-[11px]"
                            disabled={alertsBusy === a.id}
                            onClick={() => void handleAck(a.id)}
                            data-testid={`btn-shield-alert-ack-${a.id}`}
                          >
                            {alertsBusy === a.id ? <Loader2 className="size-3 animate-spin" /> : <CheckCheck className="size-3" />}
                            确认
                          </Button>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </DialogBody>
          <DialogFooter className="mt-2 flex-wrap">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-8 text-xs text-slate-400 hover:text-rose-200"
              onClick={() => setConfirmClearAlerts(true)}
              disabled={Boolean(alertsBusy) || alertItems.length === 0}
              data-testid="btn-shield-alert-clear"
            >
              <Trash2 className="size-3.5" />
              清空记录
            </Button>
            <div className="flex-1" />
            <Button type="button" size="sm" variant="secondary" onClick={() => void loadAlerts()} disabled={Boolean(alertsBusy)} className="h-8 text-xs">
              <RefreshCw className={cn("size-3.5", alertsLoading && "animate-spin")} />
              刷新
            </Button>
            <Button type="button" size="sm" variant="default" onClick={() => void handleAckAll()} disabled={Boolean(alertsBusy) || openAlerts.length === 0} className="h-8 text-xs" data-testid="btn-shield-alert-ack-all">
              {alertsBusy === "all" ? <Loader2 className="size-3.5 animate-spin" /> : <CheckCheck className="size-3.5" />}
              全部确认
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmClearAlerts}
        onOpenChange={setConfirmClearAlerts}
        title="清空全部告警记录？"
        description="将删除所有已确认与待处理的告警历史，此操作不可恢复。"
        confirmText="清空"
        busy={alertsBusy === "clear"}
        onConfirm={handleClearAlerts}
        dialogTestId="shield-alerts-clear-dialog"
        confirmTestId="btn-shield-alert-clear-confirm"
        cancelTestId="btn-shield-alert-clear-cancel"
      />
    </div>
  );
}

export default ShieldPanel;
