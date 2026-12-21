"use client";

import * as React from "react";
import { useUiPref } from "@/lib/ui-prefs";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  FileCode2,
  Globe,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Server,
  Terminal,
} from "lucide-react";
import { toast } from "sonner";
import type { HostPublic } from "@/lib/types";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { type NginxPanelProps, type NginxStatus, type ServiceResult, type SiteInfo, type SitesResponse, type SiteTemplate, nginxApi, errMsg, formatClock } from "./types";
import { StatusBar, NotInstalledState } from "./StatusBar";
import { SitesTab } from "./SitesTab";
import { ConfigTab, LogsTab, UpstreamsTab } from "./ConfigLogsUpstreams";

export type { NginxPanelProps };

type TabKey = "sites" | "config" | "logs" | "upstreams";

const TABS: { key: TabKey; label: string; icon: React.ComponentType<{ className?: string }>; testId: string }[] = [
  { key: "sites", label: "站点", icon: Globe, testId: "nginx-tab-sites" },
  { key: "config", label: "主配置", icon: FileCode2, testId: "nginx-tab-config" },
  { key: "logs", label: "日志", icon: Terminal, testId: "nginx-tab-logs" },
  { key: "upstreams", label: "上游", icon: Layers, testId: "nginx-tab-upstreams" },
];

interface HostsResponse {
  hosts: HostPublic[];
}

/* ------------------------------ 主机搜索组合框 ------------------------------ */

function HostCombobox({
  hosts,
  value,
  onChange,
  loading,
}: {
  hosts: HostPublic[];
  value: string;
  onChange: (id: string) => void;
  loading?: boolean;
}) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const selected = hosts.find((h) => h.id === value) || null;

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return hosts;
    return hosts.filter((h) =>
      [h.name, h.host, h.username, h.group].some((s) => String(s || "").toLowerCase().includes(q)),
    );
  }, [hosts, query]);

  React.useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
        inputRef.current?.blur();
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative w-full sm:w-[280px]" data-testid="nginx-host-select-wrap">
      <button
        type="button"
        data-testid="nginx-host-select"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="选择目标主机"
        title="选择要运维 Nginx 的目标主机"
        onClick={() => {
          setOpen((o) => !o);
          setQuery("");
          window.setTimeout(() => inputRef.current?.focus(), 0);
        }}
        disabled={loading || hosts.length === 0}
        className={cn(
          "flex h-10 w-full items-center gap-2.5 rounded-xl border bg-[#0b1224]/85 px-3 text-left text-sm transition-all",
          open ? "border-emerald-400/60 shadow-[0_0_0_3px_rgba(52,211,153,0.12)]" : "border-white/[0.09] hover:border-white/[0.2]",
          (loading || hosts.length === 0) && "cursor-not-allowed opacity-55",
        )}
      >
        {selected ? (
          <>
            <span className="relative flex size-7 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: `${selected.color}22`, color: selected.color }}>
              <Server className="size-3.5" />
              <span
                className={cn(
                  "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-[#0b1224]",
                  selected.lastStatus === "online" ? "bg-emerald-400" : selected.lastStatus === "offline" ? "bg-rose-400" : "bg-slate-500",
                )}
              />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium leading-tight text-slate-100">{selected.name}</span>
              <span className="mono block truncate text-[11px] leading-tight text-slate-400">
                {selected.username}@{selected.host}:{selected.port}
              </span>
            </span>
          </>
        ) : (
          <>
            <Server className="size-4 shrink-0 text-slate-500" />
            <span className="flex-1 truncate text-slate-400">{hosts.length === 0 ? "暂无主机" : "选择目标主机…"}</span>
          </>
        )}
        <ChevronDown className={cn("size-4 shrink-0 text-slate-400 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div
          className="glass-strong absolute left-0 top-[calc(100%+6px)] z-50 w-full min-w-[260px] overflow-hidden rounded-xl shadow-2xl animate-fade-in"
          role="listbox"
          data-testid="nginx-host-options"
        >
          <div className="border-b border-white/[0.07] p-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
              <Input
                ref={inputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索主机名、地址或分组…"
                className="h-8 pl-8 text-xs"
                aria-label="搜索主机"
                onKeyDown={(e) => {
                  if (e.key === "Enter" && filtered[0]) {
                    onChange(filtered[0].id);
                    setOpen(false);
                  }
                }}
              />
            </div>
          </div>
          <div className="scrollbar-thin max-h-[260px] overflow-y-auto p-1.5">
            {filtered.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs text-slate-500">没有匹配的主机</div>
            ) : (
              filtered.map((h) => (
                <button
                  key={h.id}
                  type="button"
                  role="option"
                  aria-selected={h.id === value}
                  data-testid={`nginx-host-option-${h.id}`}
                  onClick={() => {
                    onChange(h.id);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors",
                    h.id === value ? "bg-emerald-400/[0.12]" : "hover:bg-white/[0.07]",
                  )}
                >
                  <span className="relative flex size-7 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: `${h.color}22`, color: h.color }}>
                    <Server className="size-3.5" />
                    <span
                      className={cn(
                        "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-[#0c1429]",
                        h.lastStatus === "online" ? "bg-emerald-400" : h.lastStatus === "offline" ? "bg-rose-400" : "bg-slate-500",
                      )}
                    />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-slate-100">{h.name}</span>
                    <span className="mono block truncate text-[11px] text-slate-500">
                      {h.username}@{h.host}:{h.port}
                    </span>
                  </span>
                  {h.id === value ? <Check className="size-4 shrink-0 text-emerald-300" /> : null}
                </button>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

type ServiceActionKey = "start" | "stop" | "restart" | "reload" | "test" | "enable" | "disable";

const ACTION_LABELS: Record<ServiceActionKey, string> = {
  start: "启动",
  stop: "停止",
  restart: "重启",
  reload: "重载",
  test: "测试配置",
  enable: "开启开机自启",
  disable: "关闭开机自启",
};

/* ------------------------------ 主组件 ------------------------------ */

export function NginxPanel({ hosts: hostsProp, hostId, onNotify }: NginxPanelProps) {
  const notify = React.useCallback(
    (msg: string, type: "info" | "success" | "error" = "info") => {
      if (onNotify) onNotify(msg, type);
      else if (type === "success") toast.success(msg);
      else if (type === "error") toast.error(msg);
      else toast.info(msg);
    },
    [onNotify],
  );

  const [hosts, setHosts] = React.useState<HostPublic[]>(hostsProp || []);
  const [hostsLoading, setHostsLoading] = React.useState(!hostsProp);
  const [activeHostId, setActiveHostId] = React.useState(hostId || "");

  // 主机列表：未传入时自取 /api/hosts
  React.useEffect(() => {
    if (hostsProp) {
      const t = window.setTimeout(() => {
        setHosts(hostsProp);
        setHostsLoading(false);
      }, 0);
      return () => window.clearTimeout(t);
    }
    let alive = true;
    api<HostsResponse>("/api/hosts")
      .then((res) => {
        if (!alive) return;
        const list = res.hosts || [];
        setHosts(list);
        setActiveHostId((prev) => prev || list[0]?.id || "");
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

  // 同步外部 hostId
  React.useEffect(() => {
    if (!hostId || hostId === activeHostId) return;
    const t = window.setTimeout(() => setActiveHostId(hostId), 0);
    return () => window.clearTimeout(t);
  }, [hostId, activeHostId]);

  // 当前未选择或主机已被删除时自动选第一个
  React.useEffect(() => {
    if (activeHostId && hosts.some((h) => h.id === activeHostId)) return;
    const next = hosts[0]?.id || "";
    if (!next) return;
    const t = window.setTimeout(() => setActiveHostId(next), 0);
    return () => window.clearTimeout(t);
  }, [hosts, activeHostId]);

  const activeHost = hosts.find((h) => h.id === activeHostId) || null;
  const activeHostName = activeHost?.name;

  /* ------------------------------ 状态 ------------------------------ */
  const [status, setStatus] = React.useState<NginxStatus | null>(null);
  const [statusLoading, setStatusLoading] = React.useState(false);
  const [statusError, setStatusError] = React.useState<string | null>(null);
  const [lastRefreshed, setLastRefreshed] = React.useState<Date | null>(null);
  const statusSeq = React.useRef(0);
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadStatus = React.useCallback(
    async (hid: string, opts: { silent?: boolean } = {}) => {
      if (!hid) return;
      const seq = ++statusSeq.current;
      setStatusLoading(true);
      if (!opts.silent) setStatusError(null);
      try {
        const res = await nginxApi<NginxStatus>(`/status?hostId=${encodeURIComponent(hid)}`);
        if (seq !== statusSeq.current || !mountedRef.current) return;
        setStatus(res);
        setStatusError(res.error || null);
        setLastRefreshed(new Date());
      } catch (err) {
        if (seq !== statusSeq.current || !mountedRef.current) return;
        setStatusError(errMsg(err));
        setStatus(null);
        if (!opts.silent) notify(`获取 Nginx 状态失败：${errMsg(err)}`, "error");
      } finally {
        if (seq === statusSeq.current && mountedRef.current) setStatusLoading(false);
      }
    },
    [notify],
  );

  // 切换主机：重置并加载
  React.useEffect(() => {
    if (!activeHostId) return;
    setStatus(null);
    setStatusError(null);
    setLastRefreshed(null);
    setServiceError(null);
    setServiceOutput("");
    setSites([]);
    setSitesError(null);
    setConfigDirtyTick((t) => t + 1);
    void loadStatus(activeHostId);
  }, [activeHostId, loadStatus]);

  /* ------------------------------ 服务操作 ------------------------------ */
  const [serviceAction, setServiceAction] = React.useState<ServiceActionKey | null>(null);
  const [serviceError, setServiceError] = React.useState<string | null>(null);
  const [serviceOutput, setServiceOutput] = React.useState("");

  const handleService = React.useCallback(
    async (action: ServiceActionKey) => {
      if (!activeHostId || serviceAction) return;
      setServiceAction(action);
      setServiceError(null);
      setServiceOutput("");
      try {
        const res = await nginxApi<ServiceResult>("/service", {
          method: "POST",
          body: JSON.stringify({ hostId: activeHostId, action }),
        });
        if (!mountedRef.current) return;
        notify(`Nginx ${ACTION_LABELS[action]}成功`, "success");
        if (res.status) {
          setStatus(res.status);
          setLastRefreshed(new Date());
          setStatusError(res.status.error || null);
        } else {
          void loadStatus(activeHostId, { silent: true });
        }
        setSitesRefreshTick((t) => t + 1);
      } catch (err) {
        if (!mountedRef.current) return;
        const e = err as { message?: string; output?: string; details?: string; data?: Record<string, unknown> };
        const message = errMsg(err);
        const output = e.output || e.details || (e.data && typeof e.data.output === "string" ? (e.data.output as string) : "");
        setServiceError(message);
        setServiceOutput(output || "");
        notify(`Nginx ${ACTION_LABELS[action]}失败：${message}`, "error");
        void loadStatus(activeHostId, { silent: true });
      } finally {
        if (mountedRef.current) setServiceAction(null);
      }
    },
    [activeHostId, serviceAction, notify, loadStatus],
  );

  /* ------------------------------ Tabs ------------------------------ */
  const [tabPref, setTabPref] = useUiPref<string>("panelTabs.nginx", "sites");
  const tab: TabKey = ["sites", "config", "logs", "upstreams"].includes(tabPref) ? (tabPref as TabKey) : "sites";
  const setTab = React.useCallback((next: TabKey) => setTabPref(next), [setTabPref]);
  const [configDirtyTick, setConfigDirtyTick] = React.useState(0);
  const [sitesRefreshTick, setSitesRefreshTick] = React.useState(0);

  /* ------------------------------ 站点 ------------------------------ */
  const [sites, setSites] = React.useState<SiteInfo[]>([]);
  const [sitesLoading, setSitesLoading] = React.useState(false);
  const [sitesError, setSitesError] = React.useState<string | null>(null);
  const sitesSeq = React.useRef(0);
  const installed = Boolean(status?.installed);

  const loadSites = React.useCallback(
    async (hid: string, opts: { silent?: boolean } = {}) => {
      if (!hid) return;
      const seq = ++sitesSeq.current;
      setSitesLoading(true);
      if (!opts.silent) setSitesError(null);
      try {
        const res = await nginxApi<SitesResponse>(`/sites?hostId=${encodeURIComponent(hid)}`);
        if (seq !== sitesSeq.current || !mountedRef.current) return;
        setSites(res.sites || []);
        setSitesError(null);
      } catch (err) {
        if (seq !== sitesSeq.current || !mountedRef.current) return;
        setSitesError(errMsg(err));
      } finally {
        if (seq === sitesSeq.current && mountedRef.current) setSitesLoading(false);
      }
    },
    [],
  );

  React.useEffect(() => {
    if (!activeHostId || !installed) return;
    void loadSites(activeHostId);
  }, [activeHostId, installed, sitesRefreshTick, loadSites]);

  /* ------------------------------ 模板 / 上游 ------------------------------ */
  const [templates, setTemplates] = React.useState<SiteTemplate[]>([]);
  React.useEffect(() => {
    let alive = true;
    nginxApi<{ templates: SiteTemplate[] }>("/templates")
      .then((res) => {
        if (alive) setTemplates(res.templates || []);
      })
      .catch(() => {
        /* fallback templates exist in dialog */
      });
    return () => {
      alive = false;
    };
  }, []);

  const [upstreams, setUpstreams] = React.useState<import("./types").Upstream[]>([]);
  const [upstreamsLoading, setUpstreamsLoading] = React.useState(false);
  const [upstreamsError, setUpstreamsError] = React.useState<string | null>(null);
  const loadUpstreams = React.useCallback(async (hid: string, opts: { silent?: boolean } = {}) => {
    if (!hid) return;
    setUpstreamsLoading(true);
    if (!opts.silent) setUpstreamsError(null);
    try {
      const res = await nginxApi<import("./types").UpstreamsResponse>(`/upstreams?hostId=${encodeURIComponent(hid)}`);
      if (!mountedRef.current) return;
      setUpstreams(res.upstreams || []);
      setUpstreamsError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setUpstreamsError(errMsg(err));
    } finally {
      if (mountedRef.current) setUpstreamsLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (!activeHostId || !installed || tab !== "upstreams") return;
    void loadUpstreams(activeHostId);
  }, [activeHostId, installed, tab, sitesRefreshTick, loadUpstreams]);

  const openTab = (key: TabKey) => {
    setTab(key);
    if (key === "upstreams" && activeHostId && installed) void loadUpstreams(activeHostId);
  };

  const handleRefresh = () => {
    if (!activeHostId) return;
    void loadStatus(activeHostId);
    if (installed) {
      setSitesRefreshTick((t) => t + 1);
      setConfigDirtyTick((t) => t + 1);
    }
  };

  const handleAfterChange = React.useCallback(() => {
    if (!activeHostId) return;
    void loadStatus(activeHostId, { silent: true });
    setSitesRefreshTick((t) => t + 1);
  }, [activeHostId, loadStatus]);

  const [createSignal, setCreateSignal] = React.useState(0);

  return (
    <div
      data-testid="nginx-root"
      className="glass-panel relative flex h-full min-h-0 flex-col overflow-hidden rounded-2xl"
    >
      <div className="pointer-events-none absolute inset-x-12 top-0 h-px bg-gradient-to-r from-transparent via-emerald-400/70 to-transparent" />

      {/* 顶部 header */}
      <div className="flex shrink-0 flex-col gap-3 border-b border-white/[0.07] px-4 py-4 sm:px-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className="relative flex size-10 shrink-0 items-center justify-center rounded-xl text-emerald-300"
            style={{
              background: "linear-gradient(145deg, rgba(52,211,153,0.24), rgba(52,211,153,0.06))",
              boxShadow: "inset 0 0 0 1px rgba(52,211,153,0.28), 0 8px 24px -12px rgba(52,211,153,0.7)",
            }}
          >
            <Globe className="size-5" strokeWidth={1.9} />
            <span className="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full bg-emerald-400 ring-2 ring-[#0a1020]" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[17px] font-semibold tracking-tight text-slate-50">Nginx 运维</h1>
              <span className="mono rounded-md border border-emerald-400/25 bg-emerald-400/[0.08] px-1.5 py-px text-[10px] font-medium text-emerald-200">
                native plugin
              </span>
            </div>
            <p className="mt-0.5 truncate text-xs text-slate-400">
              可视化维护 Nginx 服务、站点、主配置与日志 · 改动自动备份并经 nginx -t 校验回滚
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <HostCombobox hosts={hosts} value={activeHostId} onChange={setActiveHostId} loading={hostsLoading} />
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-10 shrink-0"
            data-testid="btn-nginx-refresh"
            disabled={!activeHostId || statusLoading}
            onClick={handleRefresh}
            title="刷新 Nginx 状态与站点"
            aria-label="刷新 Nginx 状态"
          >
            <RefreshCw className={cn("size-3.5", statusLoading && "animate-spin")} />
            <span className="hidden sm:inline">刷新</span>
          </Button>
          <span className="mono hidden text-[10.5px] text-slate-500 md:inline" data-testid="nginx-last-refreshed" title="最近刷新时间">
            {lastRefreshed ? `最近刷新 ${formatClock(lastRefreshed)}` : "尚未刷新"}
          </span>
        </div>
      </div>

      {/* 主体（内部滚动） */}
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
        {hostsLoading && hosts.length === 0 ? (
          <div className="flex h-full min-h-[260px] items-center justify-center gap-2 text-sm text-slate-400">
            <Loader2 className="size-4 animate-spin text-emerald-300" />
            正在加载主机列表…
          </div>
        ) : hosts.length === 0 ? (
          <div className="glass-subtle flex min-h-[260px] flex-col items-center justify-center gap-2 rounded-2xl text-center" data-testid="nginx-no-hosts">
            <Server className="size-8 text-slate-600" />
            <div className="text-sm font-medium text-slate-200">还没有可管理的主机</div>
            <div className="max-w-sm text-xs text-slate-500">请先在「主机」页面添加一台 SSH 主机，再回到这里安装或管理 Nginx。</div>
          </div>
        ) : !activeHostId ? (
          <div className="glass-subtle flex min-h-[260px] flex-col items-center justify-center gap-2 rounded-2xl text-center">
            <Globe className="size-8 text-slate-600" />
            <div className="text-sm font-medium text-slate-200">请选择目标主机</div>
            <div className="text-xs text-slate-500">在右上角选择要运维 Nginx 的主机。</div>
          </div>
        ) : statusLoading && !status ? (
          <div className="glass-subtle flex min-h-[280px] flex-col items-center justify-center gap-3 rounded-2xl text-slate-400" data-testid="nginx-loading">
            <div className="relative flex size-12 items-center justify-center">
              <span className="absolute inset-0 animate-ping rounded-full bg-emerald-400/15" />
              <Loader2 className="size-6 animate-spin text-emerald-300" />
            </div>
            <span className="text-sm">正在连接 {activeHostName || "目标主机"} 并检测 Nginx 状态…</span>
          </div>
        ) : statusError && !status ? (
          <div className="glass-subtle flex min-h-[280px] flex-col items-center justify-center gap-3 rounded-2xl px-4 text-center" data-testid="nginx-status-error">
            <span className="flex size-12 items-center justify-center rounded-2xl bg-rose-500/15 text-rose-300 ring-1 ring-inset ring-rose-400/30">
              <AlertTriangle className="size-6" />
            </span>
            <div className="text-sm font-medium text-rose-100">无法获取 Nginx 状态</div>
            <div className="max-w-md break-all text-xs text-rose-200/80">{statusError}</div>
            <Button type="button" size="sm" variant="secondary" onClick={() => void loadStatus(activeHostId)}>
              <RefreshCw className="size-3.5" />
              重试
            </Button>
          </div>
        ) : status && !status.installed ? (
          <NotInstalledState
            hostId={activeHostId}
            hostName={activeHostName}
            onInstalled={() => {
              void loadStatus(activeHostId);
              setSitesRefreshTick((t) => t + 1);
            }}
            onNotify={notify}
          />
        ) : status ? (
          <div className="space-y-4">
            <StatusBar
              hostId={activeHostId}
              hostName={activeHostName}
              status={status}
              loading={statusLoading}
              error={statusError}
              onRefresh={() => void loadStatus(activeHostId)}
              onService={handleService}
              serviceAction={serviceAction}
              serviceError={serviceError}
              serviceOutput={serviceOutput}
              onDismissServiceError={() => {
                setServiceError(null);
                setServiceOutput("");
              }}
              onInstalled={() => void loadStatus(activeHostId)}
            />

            {/* 二级 Tabs */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                className="glass-subtle inline-flex flex-wrap items-center gap-1 rounded-2xl p-1"
                role="tablist"
                aria-label="Nginx 运维分区"
                data-testid="nginx-tabs"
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
                          ? "bg-gradient-to-r from-emerald-400/20 to-cyan-400/15 text-emerald-100 shadow-[inset_0_0_0_1px_rgba(52,211,153,0.35),0_0_20px_-8px_rgba(52,211,153,0.7)]"
                          : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200",
                      )}
                    >
                      <Icon className={cn("size-3.5", active && "text-emerald-300")} />
                      {t.label}
                      {t.key === "sites" ? (
                        <span className="mono rounded-full bg-white/[0.07] px-1.5 py-px text-[10px] text-slate-300">{sites.length}</span>
                      ) : null}
                      {t.key === "upstreams" && upstreams.length > 0 ? (
                        <span className="mono rounded-full bg-white/[0.07] px-1.5 py-px text-[10px] text-slate-300">{upstreams.length}</span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
              {tab === "sites" ? (
                <span className="mono hidden text-[10.5px] text-slate-500 sm:inline">
                  /etc/nginx/sites-available · sites-enabled · conf.d
                </span>
              ) : null}
            </div>

            <div role="tabpanel">
              {tab === "sites" ? (
                <SitesTab
                  key={`sites-${activeHostId}`}
                  hostId={activeHostId}
                  hostName={activeHostName}
                  sites={sites}
                  loading={sitesLoading}
                  error={sitesError}
                  templates={templates}
                  onRefresh={() => {
                    void loadSites(activeHostId);
                    void loadStatus(activeHostId, { silent: true });
                  }}
                  onNotify={notify}
                  onChanged={handleAfterChange}
                  openCreateSignal={createSignal}
                />
              ) : null}
              {tab === "config" ? (
                <ConfigTab key={`config-${activeHostId}-${configDirtyTick}`} hostId={activeHostId} onNotify={notify} onChanged={handleAfterChange} />
              ) : null}
              {tab === "logs" ? <LogsTab key={`logs-${activeHostId}`} hostId={activeHostId} onNotify={notify} /> : null}
              {tab === "upstreams" ? (
                <UpstreamsTab
                  key={`upstreams-${activeHostId}`}
                  hostId={activeHostId}
                  loading={upstreamsLoading}
                  error={upstreamsError}
                  upstreams={upstreams}
                  onRefresh={() => void loadStatus(activeHostId, { silent: true })}
                />
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {/* 窄屏底部快捷：新建站点（仅在站点标签页可见） */}
      {installed && tab === "sites" && status ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-white/[0.06] px-4 py-2 sm:hidden">
          <span className="truncate text-[10.5px] text-slate-500">{activeHostName || ""} · {sites.length} 个站点</span>
          <Button type="button" size="sm" variant="success" className="h-8" data-testid="btn-nginx-new-site-mobile" onClick={() => setCreateSignal((n) => n + 1)}>
            <Plus className="size-3.5" />
            新建站点
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export default NginxPanel;
