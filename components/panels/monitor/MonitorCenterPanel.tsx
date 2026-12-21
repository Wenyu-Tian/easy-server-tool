"use client";

import * as React from "react";
import { useUiPref } from "@/lib/ui-prefs";
import {
  Activity,
  Bell,
  BellRing,
  History,
  RefreshCw,
  Server,
  Shield,
  Webhook,
} from "lucide-react";
import { toast } from "sonner";
import type { HostPublic } from "@/lib/types";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  formatClock,
  monApi,
  type AlertRecord,
  type Channel,
  type MonitorPanelProps,
  type OverviewResponse,
  type Rule,
} from "./types";
import { OverviewTab } from "./OverviewTab";
import { RulesTab } from "./RulesTab";
import { ChannelsTab } from "./ChannelsTab";
import { AlertsTab } from "./AlertsTab";
import { F2BTab } from "./F2BTab";

export type { MonitorPanelProps };

type TabKey = "overview" | "rules" | "channels" | "alerts" | "f2b";

const TABS: { key: TabKey; label: string; icon: React.ComponentType<{ className?: string }>; testId: string }[] = [
  { key: "overview", label: "总览", icon: Activity, testId: "mon-tab-overview" },
  { key: "rules", label: "告警规则", icon: Bell, testId: "mon-tab-rules" },
  { key: "channels", label: "通知渠道", icon: Webhook, testId: "mon-tab-channels" },
  { key: "alerts", label: "告警历史", icon: History, testId: "mon-tab-alerts" },
  { key: "f2b", label: "安全防护", icon: Shield, testId: "mon-tab-f2b" },
];

const REFRESH_INTERVAL_MS = 10000;

export function MonitorCenterPanel({ hosts: hostsProp, hostId: hostIdProp, onNotify }: MonitorPanelProps) {
  const notify = React.useCallback(
    (msg: string, type: "info" | "success" | "error" = "info") => {
      if (onNotify) onNotify(msg, type);
      else if (type === "success") toast.success(msg);
      else if (type === "error") toast.error(msg);
      else toast.info(msg);
    },
    [onNotify],
  );

  /* ------------------------------ 主机列表 ------------------------------ */
  const [hosts, setHosts] = React.useState<HostPublic[]>(hostsProp || []);
  const [hostsLoading, setHostsLoading] = React.useState(!hostsProp);
  const [secHostId, setSecHostId] = React.useState(hostIdProp || "");

  React.useEffect(() => {
    if (hostsProp) {
      const t = window.setTimeout(() => {
        setHosts(hostsProp);
        setHostsLoading(false);
        setSecHostId((prev) => prev || hostsProp[0]?.id || "");
      }, 0);
      return () => window.clearTimeout(t);
    }
    let alive = true;
    api<{ hosts: HostPublic[] }>("/api/hosts")
      .then((res) => {
        if (!alive) return;
        const list = res.hosts || [];
        setHosts(list);
        setSecHostId((prev) => prev || list[0]?.id || "");
      })
      .catch((err) => {
        if (alive) toast.error("加载主机列表失败", { description: errorMessage(err) });
      })
      .finally(() => {
        if (alive) setHostsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [hostsProp]);

  React.useEffect(() => {
    if (!hostIdProp || hostIdProp === secHostId) return;
    const t = window.setTimeout(() => setSecHostId(hostIdProp), 0);
    return () => window.clearTimeout(t);
  }, [hostIdProp, secHostId]);

  const hostNameOf = React.useCallback(
    (id: string) => {
      const h = hosts.find((x) => x.id === id);
      return h?.name || id;
    },
    [hosts],
  );

  const secHost = hosts.find((h) => h.id === secHostId) || null;
  React.useEffect(() => {
    if (secHostId && hosts.some((h) => h.id === secHostId)) return;
    if (hosts[0]?.id) {
      const t = window.setTimeout(() => setSecHostId(hosts[0].id), 0);
      return () => window.clearTimeout(t);
    }
  }, [hosts, secHostId]);

  /* ------------------------------ 状态 ------------------------------ */
  const [tabPref, setTabPref] = useUiPref<string>("panelTabs.monitor-center", "overview");
  const tab: TabKey = ["overview", "rules", "channels", "alerts", "f2b"].includes(tabPref) ? (tabPref as TabKey) : "overview";
  const setTab = React.useCallback((next: TabKey) => setTabPref(next), [setTabPref]);
  const [overview, setOverview] = React.useState<OverviewResponse | null>(null);
  const [rules, setRules] = React.useState<Rule[]>([]);
  const [channels, setChannels] = React.useState<Channel[]>([]);
  const [alerts, setAlerts] = React.useState<AlertRecord[]>([]);
  const [rulesLoading, setRulesLoading] = React.useState(false);
  const [channelsLoading, setChannelsLoading] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [lastRefreshed, setLastRefreshed] = React.useState<Date | null>(null);
  const [selectedHost, setSelectedHost] = React.useState("");
  const [autoRefresh, setAutoRefresh] = React.useState(true);
  const [f2bTick, setF2bTick] = React.useState(0);
  const mountedRef = React.useRef(true);
  const seenAlertsRef = React.useRef<Set<string> | null>(null);
  const tabRef = React.useRef<TabKey>("overview");
  tabRef.current = tab;
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadOverview = React.useCallback(async (opts: { silent?: boolean } = {}) => {
    try {
      const res = await monApi<OverviewResponse>("/overview");
      if (!mountedRef.current) return;
      setOverview(res);
    } catch (err) {
      if (!mountedRef.current) return;
      if (!opts.silent) notify(`加载监控总览失败：${errorMessage(err)}`, "error");
    }
  }, [notify]);

  const loadRules = React.useCallback(async (opts: { silent?: boolean } = {}) => {
    if (!opts.silent) setRulesLoading(true);
    try {
      const res = await monApi<{ rules: Rule[] }>("/rules");
      if (!mountedRef.current) return;
      setRules(res.rules || []);
    } catch (err) {
      if (!mountedRef.current) return;
      if (!opts.silent) notify(`加载告警规则失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setRulesLoading(false);
    }
  }, [notify]);

  const loadChannels = React.useCallback(async (opts: { silent?: boolean } = {}) => {
    if (!opts.silent) setChannelsLoading(true);
    try {
      const res = await monApi<{ channels: Channel[] }>("/channels");
      if (!mountedRef.current) return;
      setChannels(res.channels || []);
    } catch (err) {
      if (!mountedRef.current) return;
      if (!opts.silent) notify(`加载通知渠道失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setChannelsLoading(false);
    }
  }, [notify]);

  const loadAlerts = React.useCallback(async (opts: { silent?: boolean; notifyNew?: boolean } = {}) => {
    try {
      const res = await monApi<{ history: AlertRecord[]; latest: AlertRecord[] }>("/alerts?limit=500");
      if (!mountedRef.current) return;
      const hist = res.history || [];
      setAlerts(hist);
      const firing = hist.filter((h) => h.status !== "resolved");
      if (seenAlertsRef.current === null) {
        // 首次加载：记录已有告警，不弹通知（仅当面板打开后产生的新告警才提醒）
        seenAlertsRef.current = new Set(firing.map((h) => h.id));
        return;
      }
      if (opts.notifyNew) {
        const fresh = firing.filter((h) => !seenAlertsRef.current!.has(h.id));
        for (const h of fresh) seenAlertsRef.current!.add(h.id);
        if (fresh.length > 0) {
          const browserEnabled = channels.some((c) => c.type === "browser" && c.enabled);
          for (const h of fresh.slice(-3)) {
            const text = `[${h.severity}] ${h.ruleName}：${h.message}`;
            if (browserEnabled) {
              toast.error(text, { description: h.hostName || h.hostId || undefined });
              try {
                if (typeof Notification !== "undefined" && Notification.permission === "granted") {
                  new Notification("NEBULA 监控告警", { body: text });
                }
              } catch {
                /* ignore */
              }
            }
          }
        }
      }
    } catch (err) {
      if (!mountedRef.current) return;
      if (!opts.silent) notify(`加载告警历史失败：${errorMessage(err)}`, "error");
    }
  }, [channels, notify]);

  // 首次加载
  React.useEffect(() => {
    void Promise.all([loadOverview(), loadRules(), loadChannels(), loadAlerts()]);
    setLastRefreshed(new Date());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refreshAll = React.useCallback(
    async (opts: { silent?: boolean } = {}) => {
      if (!opts.silent) setRefreshing(true);
      await Promise.all([loadOverview(opts), loadRules(opts), loadChannels(opts), loadAlerts({ ...opts, notifyNew: true })]);
      if (mountedRef.current) {
        setLastRefreshed(new Date());
        if (tabRef.current === "f2b") setF2bTick((t) => t + 1);
        if (!opts.silent) setRefreshing(false);
      }
    },
    [loadOverview, loadRules, loadChannels, loadAlerts],
  );

  // 自动刷新（10s）
  React.useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void refreshAll({ silent: true });
    }, REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [autoRefresh, refreshAll]);

  // 告警历史轮询（打开总览/历史时每 5s，用于站内浏览器通知与历史更新）
  React.useEffect(() => {
    if (tab !== "overview" && tab !== "alerts") return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void loadAlerts({ silent: true, notifyNew: true });
    }, 5000);
    return () => window.clearInterval(timer);
  }, [tab, loadAlerts]);

  const handleManualRefresh = () => {
    void refreshAll();
  };

  const openTab = (key: TabKey) => {
    setTab(key);
    if (key === "rules") void loadRules();
    if (key === "channels") void loadChannels();
    if (key === "alerts") void loadAlerts();
    if (key === "f2b") setF2bTick((t) => t + 1);
  };

  const enabledTargets = (overview?.targets || []).filter((t) => t.enabled).length;
  const firingRules = overview?.rules.firing ?? 0;
  const browserChannelEnabled = channels.some((c) => c.type === "browser" && c.enabled);
  const [notifPermission, setNotifPermission] = React.useState<string>(() => (typeof Notification !== "undefined" ? Notification.permission : "unsupported"));

  const requestNotifPermission = async () => {
    try {
      if (typeof Notification === "undefined") {
        notify("当前浏览器不支持系统 Notification API，将仅使用面板内 Toast 提醒", "info");
        return;
      }
      const p = await Notification.requestPermission();
      setNotifPermission(p);
      if (p === "granted") notify("已开启浏览器系统通知", "success");
      else notify("浏览器未授权系统通知，将仅使用面板内 Toast 提醒", "info");
    } catch {
      notify("请求通知权限失败", "error");
    }
  };

  return (
    <div
      data-testid="monitor-root"
      className="glass-panel relative flex h-full min-h-0 flex-col overflow-hidden rounded-2xl"
    >
      <div className="pointer-events-none absolute inset-x-12 top-0 h-px bg-gradient-to-r from-transparent via-rose-400/70 to-transparent" />

      {/* 顶部 header */}
      <div className="flex shrink-0 flex-col gap-3 border-b border-white/[0.07] px-4 py-4 sm:px-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className="relative flex size-10 shrink-0 items-center justify-center rounded-xl text-rose-300"
            style={{
              background: "linear-gradient(145deg, rgba(244,63,94,0.26), rgba(244,63,94,0.06))",
              boxShadow: "inset 0 0 0 1px rgba(244,63,94,0.30), 0 8px 24px -12px rgba(244,63,94,0.75)",
            }}
          >
            <Activity className="size-5" strokeWidth={1.9} />
            <span className={cn("absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-[#0a1020]", firingRules > 0 ? "animate-pulse bg-rose-500" : "bg-emerald-400")} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[17px] font-semibold tracking-tight text-slate-50">监控告警</h1>
              <span className="mono rounded-md border border-rose-400/25 bg-rose-400/[0.08] px-1.5 py-px text-[10px] font-medium text-rose-200">native plugin</span>
              {firingRules > 0 ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-rose-400/40 bg-rose-500/15 px-2 py-px text-[10.5px] font-medium text-rose-200" data-testid="mon-firing-badge">
                  <BellRing className="size-3" />
                  {firingRules} 条规则告警中
                </span>
              ) : null}
            </div>
            <p className="mt-0.5 truncate text-xs text-slate-400">主机指标监控 · 阈值告警 · Webhook 通知 · fail2ban 防护</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-[230px]" data-testid="mon-host-select-wrap">
            <Server className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
            <select
              data-testid="mon-host-select"
              aria-label="选择主机（安全防护 / fail2ban）"
              title="选择要管理 fail2ban 的主机"
              value={secHostId}
              disabled={hostsLoading || hosts.length === 0}
              onChange={(e) => setSecHostId(e.target.value)}
              className="h-10 w-full appearance-none truncate rounded-xl border border-white/[0.09] bg-[#0b1224]/85 pl-8 pr-8 text-[13px] text-slate-100 transition-all hover:border-white/[0.2] focus:border-rose-400/60 focus:outline-none focus:ring-[3px] focus:ring-rose-400/15 disabled:opacity-55"
            >
              {hosts.length === 0 ? <option value="">暂无主机</option> : null}
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}（{h.username}@{h.host}:{h.port}）
                </option>
              ))}
            </select>
            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[10px] text-slate-500">▾</span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-10 shrink-0"
            data-testid="btn-mon-refresh"
            disabled={refreshing}
            onClick={handleManualRefresh}
            title="刷新全部监控数据"
            aria-label="刷新监控数据"
          >
            <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
            <span className="hidden sm:inline">刷新</span>
          </Button>
          <label className="glass-subtle flex h-10 cursor-pointer items-center gap-2 rounded-xl px-2.5 text-[11px] text-slate-300" htmlFor="mon-header-auto-refresh">
            <Switch
              id="mon-header-auto-refresh"
              data-testid="mon-auto-refresh-switch"
              checked={autoRefresh}
              onCheckedChange={setAutoRefresh}
              aria-label="自动刷新"
            />
            <span className="hidden md:inline">自动刷新</span>
          </label>
          <span className="mono hidden text-[10.5px] text-slate-500 xl:inline" data-testid="mon-last-refreshed" title="最近刷新时间">
            {lastRefreshed ? `最近刷新 ${formatClock(lastRefreshed)}` : "尚未刷新"}
          </span>
        </div>
      </div>

      {/* Tabs + 主体 */}
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div
            className="glass-subtle inline-flex flex-wrap items-center gap-1 rounded-2xl p-1"
            role="tablist"
            aria-label="监控告警分区"
            data-testid="mon-tabs"
          >
            {TABS.map((t) => {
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
                  onClick={() => openTab(t.key)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition-all",
                    active
                      ? "bg-gradient-to-r from-rose-500/20 to-amber-400/10 text-rose-100 shadow-[inset_0_0_0_1px_rgba(244,63,94,0.38),0_0_20px_-8px_rgba(244,63,94,0.7)]"
                      : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200",
                  )}
                >
                  <Icon className={cn("size-3.5", active && "text-rose-300")} />
                  {t.label}
                  {t.key === "rules" ? (
                    <span className="mono rounded-full bg-white/[0.07] px-1.5 py-px text-[10px] text-slate-300">{rules.length}</span>
                  ) : null}
                  {t.key === "alerts" && alerts.length > 0 ? (
                    <span className="mono rounded-full bg-rose-500/20 px-1.5 py-px text-[10px] text-rose-200">{alerts.length}</span>
                  ) : null}
                  {t.key === "overview" && enabledTargets > 0 ? (
                    <span className="mono rounded-full bg-white/[0.07] px-1.5 py-px text-[10px] text-slate-300">{enabledTargets}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-2">
            {browserChannelEnabled ? (
              <button
                type="button"
                data-testid="btn-mon-enable-system-notify"
                onClick={() => void requestNotifPermission()}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[10.5px] transition-all",
                  notifPermission === "granted"
                    ? "border-emerald-400/30 bg-emerald-500/10 text-emerald-200"
                    : "border-white/[0.10] bg-white/[0.03] text-slate-300 hover:border-white/[0.2]",
                )}
                title="允许浏览器系统通知（Notification API）"
              >
                <BellRing className="size-3" />
                {notifPermission === "granted" ? "系统通知已开启" : notifPermission === "denied" ? "系统通知被浏览器拒绝" : notifPermission === "unsupported" ? "浏览器不支持系统通知" : "开启系统通知"}
              </button>
            ) : null}
            <span className="mono hidden text-[10.5px] text-slate-500 lg:inline">
              /api/plugins/monitor-center/api
            </span>
          </div>
        </div>

        <div role="tabpanel">
          {tab === "overview" ? (
            <OverviewTab
              overview={overview}
              hosts={hosts}
              hostNameOf={hostNameOf}
              onRefresh={() => void refreshAll({ silent: true })}
              onNotify={notify}
              selectedHost={selectedHost}
              setSelectedHost={setSelectedHost}
              autoRefresh={autoRefresh}
              setAutoRefresh={setAutoRefresh}
            />
          ) : null}
          {tab === "rules" ? (
            <RulesTab
              rules={rules}
              loading={rulesLoading}
              hosts={hosts}
              targets={overview?.targets || []}
              hostNameOf={hostNameOf}
              onChanged={() => {
                void loadRules({ silent: true });
                void loadOverview({ silent: true });
              }}
              onNotify={notify}
            />
          ) : null}
          {tab === "channels" ? (
            <ChannelsTab
              channels={channels}
              loading={channelsLoading}
              onChanged={() => {
                void loadChannels({ silent: true });
                void loadOverview({ silent: true });
              }}
              onNotify={notify}
            />
          ) : null}
          {tab === "alerts" ? (
            <AlertsTab
              alerts={alerts}
              rules={rules}
              hostNameOf={hostNameOf}
              channels={channels}
              onChanged={() => {
                void loadAlerts({ silent: true });
                void loadOverview({ silent: true });
              }}
              onNotify={notify}
            />
          ) : null}
          {tab === "f2b" ? (
            hosts.length === 0 && !hostsLoading ? (
              <div className="glass-subtle flex min-h-[220px] flex-col items-center justify-center gap-2 rounded-2xl text-center" data-testid="mon-f2b-no-hosts">
                <Server className="size-8 text-slate-600" />
                <div className="text-sm font-medium text-slate-200">还没有可管理的主机</div>
                <div className="text-xs text-slate-500">请先在「主机」页面添加一台 SSH 主机，再回到这里管理 fail2ban。</div>
              </div>
            ) : !secHostId ? (
              <div className="glass-subtle flex min-h-[220px] flex-col items-center justify-center gap-2 rounded-2xl text-center">
                <Shield className="size-8 text-slate-600" />
                <div className="text-sm font-medium text-slate-200">请选择目标主机</div>
                <div className="text-xs text-slate-500">在右上角选择要管理 fail2ban 的主机。</div>
              </div>
            ) : (
              <F2BTab
                key={`f2b-${secHostId}`}
                hostId={secHostId}
                hostName={secHost?.name}
                refreshTick={f2bTick}
                onNotify={notify}
              />
            )
          ) : null}
        </div>
      </div>
    </div>
  );
}

export default MonitorCenterPanel;
