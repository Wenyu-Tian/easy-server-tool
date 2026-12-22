"use client";

import * as React from "react";
import {
  BellRing,
  Database,
  Globe,
  KeyRound,
  Loader2,
  RefreshCw,
  Rocket,
  Settings2,
  ShieldAlert,
  Boxes,
  Wrench,
} from "lucide-react";
import { toast } from "sonner";
import { errorMessage } from "@/lib/api";
import { CONSOLE_EVENTS_URL, getOverview, listConfirmations } from "@/lib/panels/deploy/api";
import {
  normalizeFeatures,
  type DeployEvent,
  type DeployFeatures,
  type DeployOverview,
  type DeployPanelProps,
  type NotifyType,
} from "@/lib/panels/deploy/types";
import { dispatchDeployEvent, useDeployEventStream } from "@/lib/panels/deploy/realtime";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { AppsTab } from "./AppsTab";
import { DatabasesTab } from "./DatabasesTab";
import { DomainsTab } from "./DomainsTab";
import { ConfirmationsTab, type IncomingConfirmNotice } from "./ConfirmationsTab";
import { OpsTab } from "./OpsTab";
import { TokensTab } from "./TokensTab";
import { SettingsTab } from "./SettingsTab";

export type { DeployPanelProps };

type TabKey = "apps" | "databases" | "domains" | "confirmations" | "ops" | "tokens" | "settings";

const TABS: {
  key: TabKey;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  testId: string;
}[] = [
  { key: "apps", label: "应用", icon: Boxes, testId: "deploy-tab-apps" },
  { key: "databases", label: "数据库", icon: Database, testId: "deploy-tab-databases" },
  { key: "domains", label: "域名", icon: Globe, testId: "deploy-tab-domains" },
  { key: "confirmations", label: "待确认", icon: ShieldAlert, testId: "deploy-tab-confirmations" },
  { key: "ops", label: "运维", icon: Wrench, testId: "deploy-tab-ops" },
  { key: "tokens", label: "令牌", icon: KeyRound, testId: "deploy-tab-tokens" },
  { key: "settings", label: "设置", icon: Settings2, testId: "deploy-tab-settings" },
];

const VALID_TABS = new Set<string>(TABS.map((t) => t.key));

function readDeepLink(): { confirmId: string | null; tab: TabKey | null } {
  try {
    const sp = new URLSearchParams(window.location.search);
    const confirmId = (sp.get("confirm") || "").trim() || null;
    const tabParam = (sp.get("tab") || "").trim();
    if (tabParam && VALID_TABS.has(tabParam)) {
      return { confirmId, tab: tabParam as TabKey };
    }
    if (confirmId) return { confirmId, tab: "confirmations" };
    const hash = window.location.hash || "";
    const m = /(?:^|[#&?])tab=([a-z]+)/.exec(hash);
    if (m && VALID_TABS.has(m[1])) return { confirmId, tab: m[1] as TabKey };
    return { confirmId, tab: null };
  } catch {
    return { confirmId: null, tab: null };
  }
}

export function DeployPanel({ pluginId, panelId, onNotify, onOpenPluginPanel }: DeployPanelProps) {
  void pluginId;
  void panelId;

  const notifyRef = React.useRef<(msg: string, type?: NotifyType) => void>(() => {});
  const notify = React.useCallback(
    (msg: string, type: NotifyType = "info") => {
      if (onNotify) onNotify(msg, type);
      else if (type === "success") toast.success(msg);
      else if (type === "error") toast.error(msg);
      else toast.info(msg);
    },
    [onNotify],
  );
  notifyRef.current = notify;

  const initialDeepLink = React.useMemo(() => readDeepLink(), []);
  const [tab, setTab] = React.useState<TabKey>(initialDeepLink.tab || "apps");
  const [focusConfirmId, setFocusConfirmId] = React.useState<string | null>(initialDeepLink.confirmId);

  const [overview, setOverview] = React.useState<DeployOverview | null>(null);
  const [overviewLoading, setOverviewLoading] = React.useState(true);
  const [overviewError, setOverviewError] = React.useState("");
  const [refreshTick, setRefreshTick] = React.useState(0);

  // v1：全局待确认实时到达提示（SSE / 轮询兜底）。用 ref 保存上次已知的 pending 集合。
  const [incoming, setIncoming] = React.useState<IncomingConfirmNotice | null>(null);
  const knownPendingRef = React.useRef<Set<string> | null>(null);
  const lastPendingCountRef = React.useRef<number | null>(null);
  const seenConfirmIdsRef = React.useRef<Set<string>>(new Set());
  const incomingTimerRef = React.useRef<number | null>(null);

  const loadOverview = React.useCallback(async (silent = false) => {
    if (!silent) setOverviewLoading(true);
    setOverviewError("");
    try {
      const res = await getOverview();
      setOverview(res || null);
    } catch (err) {
      setOverviewError(errorMessage(err));
    } finally {
      if (!silent) setOverviewLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const features: DeployFeatures = React.useMemo(
    () => normalizeFeatures(overview?.features, overview?.server),
    [overview?.features, overview?.server],
  );

  const sseAvailable = Boolean(features.sse);

  const announceIncoming = React.useCallback(
    (c: { id: string; title?: string; summary?: string; action?: string }) => {
      if (seenConfirmIdsRef.current.has(c.id)) return;
      seenConfirmIdsRef.current.add(c.id);
      setIncoming((cur) => ({
        id: c.id,
        title: c.title,
        summary: c.summary,
        action: c.action,
        count: (cur?.count || 0) + 1,
        ts: new Date().toISOString(),
      }));
      notifyRef.current?.(`收到新的待确认请求：${c.title || "请在「待确认」页签查看"}`, "info");
      if (typeof window !== "undefined") {
        if (incomingTimerRef.current !== null) window.clearTimeout(incomingTimerRef.current);
        incomingTimerRef.current = window.setTimeout(() => {
          setIncoming(null);
        }, 12000);
      }
    },
    [],
  );

  const checkPending = React.useCallback(async () => {
    try {
      const res = await listConfirmations("pending");
      const list = Array.isArray(res.items) ? res.items : [];
      const ids = new Set(list.filter((c) => c.status === "pending").map((c) => c.id));
      if (knownPendingRef.current !== null) {
        for (const c of list) {
          if (c.status === "pending" && !knownPendingRef.current.has(c.id)) {
            // 首次加载已存在的 pending 不应提示为“新到达”；排除 on-mount 初始化时的列表。
            announceIncoming(c);
          }
        }
      }
      knownPendingRef.current = ids;
      const count = ids.size;
      if (lastPendingCountRef.current !== null && count > lastPendingCountRef.current) {
        void loadOverview(true);
      }
      lastPendingCountRef.current = count;
    } catch {
      /* 轮询失败静默，不打断面板操作 */
    }
  }, [announceIncoming, loadOverview]);

  // 全局事件流（SSE）：后端声明 features.sse 时订阅 /console/events。
  useDeployEventStream(sseAvailable ? CONSOLE_EVENTS_URL : null, {
    enabled: sseAvailable,
    onEvent: (ev: DeployEvent) => {
      dispatchDeployEvent(ev);
      const kind = `${ev.kind || ""} ${ev.type || ""}`.toLowerCase();
      if (kind.includes("confirm")) {
        const status = (ev.status || "").toLowerCase();
        if (!status || status === "pending" || status === "created") {
          const payload = ev.payload || {};
          const id = (typeof payload.id === "string" && payload.id) || (typeof payload.confirmationId === "string" && payload.confirmationId) || "";
          if (id) {
            announceIncoming({
              id,
              title: typeof payload.title === "string" ? payload.title : ev.message,
              summary: typeof payload.summary === "string" ? payload.summary : undefined,
              action: typeof payload.action === "string" ? payload.action : undefined,
            });
          }
          void loadOverview(true);
          void checkPending();
        } else {
          void loadOverview(true);
          void checkPending();
        }
      } else if (kind.includes("deploy") || kind.includes("domain") || kind.includes("db")) {
        void loadOverview(true);
      }
    },
  });

  // 待确认轮询兜底：SSE 不可用（或未声明）时每 5 秒检查一次 pending 数量与新增；页面隐藏时暂停。
  React.useEffect(() => {
    void checkPending();
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void checkPending();
      void loadOverview(true);
    }, sseAvailable ? 15000 : 5000);
    return () => window.clearInterval(timer);
  }, [checkPending, loadOverview, sseAvailable, refreshTick]);

  // 首次真正打开面板后的刷新会重置“已知待确认”，避免把面板内新建的确认当作旧数据；此处仅在列表加载完成后设置初始基线。
  React.useEffect(() => {
    return () => {
      if (incomingTimerRef.current !== null) window.clearTimeout(incomingTimerRef.current);
    };
  }, []);

  // 监听 URL 变化（宿主可能在不刷新整页的情况下更新 query），保持深链可用。
  React.useEffect(() => {
    const onPop = () => {
      const next = readDeepLink();
      if (next.confirmId) {
        setFocusConfirmId(next.confirmId);
        setTab("confirmations");
      }
      if (next.tab) setTab(next.tab);
    };
    window.addEventListener("popstate", onPop);
    window.addEventListener("hashchange", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("hashchange", onPop);
    };
  }, []);

  const pendingCount = typeof overview?.pendingConfirmations === "number" ? overview.pendingConfirmations : 0;
  const server = overview?.server || null;

  const triggerRefresh = React.useCallback(() => {
    setRefreshTick((t) => t + 1);
    void loadOverview(true);
  }, [loadOverview]);

  const handleFocusHandled = React.useCallback(() => {
    setFocusConfirmId(null);
    // 清理 URL 中的 confirm 参数，避免刷新/返回时重复打开（保留其他参数）。
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has("confirm")) {
        url.searchParams.delete("confirm");
        window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
      }
    } catch {
      /* 忽略 history 不可用 */
    }
  }, []);

  const selectTab = (next: TabKey) => {
    setTab(next);
    if (next !== "confirmations") setFocusConfirmId(null);
  };

  return (
    <div
      data-testid="deploy-panel-root"
      className="glass-panel relative flex h-full min-h-0 flex-col overflow-hidden rounded-2xl"
    >
      <div className="pointer-events-none absolute inset-x-12 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/70 to-transparent" />

      {/* 顶部 header */}
      <div className="flex shrink-0 flex-col gap-3 border-b border-white/[0.07] px-4 py-4 sm:px-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className="relative flex size-10 shrink-0 items-center justify-center rounded-xl text-orange-300"
            style={{
              background: "linear-gradient(145deg, rgba(249,115,22,0.24), rgba(139,92,246,0.1))",
              boxShadow: "inset 0 0 0 1px rgba(249,115,22,0.3), 0 8px 24px -12px rgba(249,115,22,0.7)",
            }}
          >
            <Rocket className="size-5" strokeWidth={1.9} />
            <span className="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full bg-cyan-400 ring-2 ring-[#0a1020]" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[17px] font-semibold tracking-tight text-slate-50">NEBULA Deploy</h1>
              <span className="mono rounded-md border border-cyan-400/25 bg-cyan-400/[0.08] px-1.5 py-px text-[10px] font-medium text-cyan-200">
                native plugin
              </span>
              {server?.version ? (
                <span className="mono rounded-md border border-white/10 bg-white/[0.03] px-1.5 py-px text-[10px] text-slate-400">
                  v{server.version}
                </span>
              ) : null}
            </div>
            <p className="mt-0.5 truncate text-xs text-slate-400">
              给 AI 用的服务器发布层：版本化发布 · 蓝绿切换 · 自动回滚 · 托管数据库 · HTTPS 域名
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {server ? (
            <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-slate-400">
              <span className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-white/[0.03] px-2 py-0.5">
                <span
                  className={cn(
                    "size-1.5 rounded-full",
                    server.dockerAvailable ? "bg-emerald-400" : server.systemdAvailable ? "bg-sky-400" : "bg-amber-400",
                  )}
                />
                运行时 <span className="mono text-slate-300">{server.runtimeBackend || server.runtimeMode || "—"}</span>
              </span>
              {server.serverIp ? (
                <span className="mono rounded-full border border-white/10 bg-white/[0.03] px-2 py-0.5">{server.serverIp}</span>
              ) : null}
              {server.proxyPort ? (
                <span className="mono rounded-full border border-white/10 bg-white/[0.03] px-2 py-0.5">:{server.proxyPort}</span>
              ) : null}
            </div>
          ) : null}
          <Button type="button" variant="secondary" size="sm" onClick={triggerRefresh} disabled={overviewLoading}>
            <RefreshCw className={cn("size-3.5", overviewLoading && "animate-spin")} /> 刷新
          </Button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-2.5 sm:px-5">
        <div
          className="glass-subtle inline-flex flex-wrap items-center gap-1 rounded-2xl p-1"
          role="tablist"
          aria-label="NEBULA Deploy 分区"
          data-testid="deploy-tabs"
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
                onClick={() => selectTab(t.key)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition-all",
                  active
                    ? "bg-gradient-to-r from-cyan-400/20 to-violet-400/15 text-cyan-100 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.35),0_0_20px_-8px_rgba(34,211,238,0.7)]"
                    : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200",
                )}
              >
                <Icon className={cn("size-3.5", active && "text-cyan-300")} />
                {t.label}
                {t.key === "confirmations" && pendingCount > 0 ? (
                  <span
                    data-testid="deploy-pending-count-badge"
                    className="ml-0.5 inline-flex min-w-[18px] items-center justify-center rounded-full bg-amber-400/90 px-1.5 py-px text-[10px] font-bold leading-tight text-[#1a1200] shadow-[0_0_12px_-2px_rgba(251,191,36,0.8)]"
                  >
                    {pendingCount}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
        <div className="hidden items-center gap-2 text-[10.5px] text-slate-500 sm:flex">
          {overviewLoading ? (
            <>
              <Loader2 className="size-3 animate-spin text-cyan-300" /> 正在同步状态…
            </>
          ) : overviewError ? (
            <span className="text-amber-300">状态同步失败</span>
          ) : (
            <span>
              应用 <span className="mono text-slate-300">{overview?.apps?.length ?? 0}</span> · 数据库{" "}
              <span className="mono text-slate-300">{overview?.databases?.length ?? 0}</span> · 域名{" "}
              <span className="mono text-slate-300">{overview?.domains?.length ?? 0}</span> · 快照{" "}
              <span className="mono text-slate-300">{overview?.snapshots ?? 0}</span>
            </span>
          )}
        </div>
      </div>

      {/* 主体 */}
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
        {overviewError ? (
          <div
            data-testid="deploy-overview-error"
            className="mb-3 flex items-start gap-2 rounded-xl border border-amber-400/30 bg-amber-400/[0.07] px-3 py-2 text-xs text-amber-100"
          >
            <ShieldAlert className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words">概览加载失败：{overviewError}</span>
            <button
              type="button"
              onClick={() => void loadOverview()}
              className="shrink-0 rounded-md border border-amber-300/30 px-2 py-0.5 text-[11px] transition-colors hover:bg-amber-400/15"
            >
              重试
            </button>
          </div>
        ) : null}

        <div role="tabpanel" aria-label="NEBULA Deploy 内容">
          {tab === "apps" ? (
            <AppsTab
              notify={notify}
              onChanged={triggerRefresh}
              refreshTick={refreshTick}
              features={features}
              onGoTokens={() => selectTab("tokens")}
              onGoSettings={() => selectTab("settings")}
            />
          ) : tab === "databases" ? (
            <DatabasesTab notify={notify} onChanged={triggerRefresh} refreshTick={refreshTick} />
          ) : tab === "domains" ? (
            <DomainsTab notify={notify} onChanged={triggerRefresh} refreshTick={refreshTick} />
          ) : tab === "confirmations" ? (
            <ConfirmationsTab
              notify={notify}
              onChanged={triggerRefresh}
              refreshTick={refreshTick}
              focusId={focusConfirmId}
              onFocusHandled={handleFocusHandled}
              features={features}
              incoming={incoming}
              onIncomingDismiss={() => setIncoming(null)}
            />
          ) : tab === "ops" ? (
            <OpsTab notify={notify} onChanged={triggerRefresh} refreshTick={refreshTick} />
          ) : tab === "tokens" ? (
            <TokensTab notify={notify} onChanged={triggerRefresh} refreshTick={refreshTick} features={features} />
          ) : (
            <SettingsTab notify={notify} onChanged={triggerRefresh} refreshTick={refreshTick} />
          )}
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.05] pt-3 text-[10.5px] text-slate-500">
          <span>
            {onOpenPluginPanel ? (
              <button
                type="button"
                className="text-cyan-300/80 underline-offset-2 hover:text-cyan-200 hover:underline"
                onClick={() => onOpenPluginPanel("nebula-deploy", "nebula-deploy")}
              >
                NEBULA Deploy
              </button>
            ) : (
              "NEBULA Deploy"
            )}{" "}
            · 所有高风险操作均需人工确认并记录审计
          </span>
          <span className="mono">{server?.serverId || "deploy-server"}</span>
        </div>
      </div>
    </div>
  );
}

export default DeployPanel;
