"use client";

import * as React from "react";
import { useUiPref } from "@/lib/ui-prefs";
import { Archive, Check, ChevronDown, ListChecks, Loader2, RefreshCw, Search, Server, Wand2 } from "lucide-react";
import { toast } from "sonner";
import type { HostPublic } from "@/lib/types";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { WizardTab } from "./WizardTab";
import { BatchTab } from "./BatchTab";
import { BackupsTab } from "./BackupsTab";
import { errMsg, formatTime, wizApi, type BatchResult, type NotifyType, type NginxWizardPanelProps, type Runtimes, type SiteRef, type SiteSummary } from "./types";

export type { NginxWizardPanelProps };

type TabKey = "wizard" | "batch" | "backups";

const TABS: { key: TabKey; label: string; icon: React.ComponentType<{ className?: string }>; testId: string }[] = [
  { key: "wizard", label: "建站向导", icon: Wand2, testId: "wizard-tab-btn" },
  { key: "batch", label: "批量管理", icon: ListChecks, testId: "wizard-tab-batch" },
  { key: "backups", label: "备份还原", icon: Archive, testId: "wizard-tab-backups" },
];

interface HostsResponse {
  hosts: HostPublic[];
}

/* ------------------------------ 主机搜索组合框 ------------------------------ */

function HostCombobox({ hosts, value, onChange, loading }: { hosts: HostPublic[]; value: string; onChange: (id: string) => void; loading?: boolean }) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const selected = hosts.find((h) => h.id === value) || null;

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return hosts;
    return hosts.filter((h) => [h.name, h.host, h.username, h.group].some((s) => String(s || "").toLowerCase().includes(q)));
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
    <div ref={rootRef} className="relative w-full sm:w-[280px]" data-testid="wizard-host-select-wrap">
      <button
        type="button"
        data-testid="wizard-host-select"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="选择目标主机"
        title="选择要创建站点的目标主机"
        onClick={() => {
          setOpen((o) => !o);
          setQuery("");
          window.setTimeout(() => inputRef.current?.focus(), 0);
        }}
        disabled={loading || hosts.length === 0}
        className={cn(
          "flex h-10 w-full items-center gap-2.5 rounded-xl border bg-[#0b1224]/85 px-3 text-left text-sm transition-all",
          open ? "border-violet-400/60 shadow-[0_0_0_3px_rgba(167,139,250,0.14)]" : "border-white/[0.09] hover:border-white/[0.2]",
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
        <div className="glass-strong absolute left-0 top-[calc(100%+6px)] z-50 w-full min-w-[260px] overflow-hidden rounded-xl shadow-2xl animate-fade-in" role="listbox" data-testid="wizard-host-options">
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
                  data-testid={`wizard-host-option-${h.id}`}
                  onClick={() => {
                    onChange(h.id);
                    setOpen(false);
                  }}
                  className={cn("flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors", h.id === value ? "bg-violet-400/[0.12]" : "hover:bg-white/[0.07]")}
                >
                  <span className="relative flex size-7 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: `${h.color}22`, color: h.color }}>
                    <Server className="size-3.5" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-slate-100">{h.name}</span>
                    <span className="mono block truncate text-[11px] text-slate-500">
                      {h.username}@{h.host}:{h.port}
                    </span>
                  </span>
                  {h.id === value ? <Check className="size-4 shrink-0 text-violet-300" /> : null}
                </button>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------ 主组件 ------------------------------ */

export function NginxWizardPanel({ hosts: hostsProp, hostId, onNotify, onOpenPluginPanel }: NginxWizardPanelProps) {
  const notify = React.useCallback(
    (msg: string, type: NotifyType = "info") => {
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

  React.useEffect(() => {
    if (!hostId || hostId === activeHostId) return;
    const t = window.setTimeout(() => setActiveHostId(hostId), 0);
    return () => window.clearTimeout(t);
  }, [hostId, activeHostId]);

  React.useEffect(() => {
    if (activeHostId && hosts.some((h) => h.id === activeHostId)) return;
    const next = hosts[0]?.id || "";
    if (!next) return;
    const t = window.setTimeout(() => setActiveHostId(next), 0);
    return () => window.clearTimeout(t);
  }, [hosts, activeHostId]);

  const activeHost = hosts.find((h) => h.id === activeHostId) || null;
  const activeHostName = activeHost?.name;

  /* ------------------------------ tab ------------------------------ */
  const [tabPref, setTabPref] = useUiPref<string>("panelTabs.nginx-wizard", "wizard");
  const tab: TabKey = ["wizard", "batch", "backups"].includes(tabPref) ? (tabPref as TabKey) : "wizard";
  const setTab = React.useCallback((next: TabKey) => setTabPref(next), [setTabPref]);

  /* ------------------------------ runtimes ------------------------------ */
  const [runtimes, setRuntimes] = React.useState<Runtimes | null>(null);
  const [rtLoading, setRtLoading] = React.useState(false);
  const [rtError, setRtError] = React.useState<string | null>(null);
  const [lastRefreshed, setLastRefreshed] = React.useState<Date | null>(null);
  const rtSeq = React.useRef(0);
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadRuntimes = React.useCallback(
    async (hid: string, opts: { silent?: boolean } = {}) => {
      if (!hid) return;
      const seq = ++rtSeq.current;
      setRtLoading(true);
      if (!opts.silent) setRtError(null);
      try {
        const res = await wizApi<Runtimes>(`/runtimes?hostId=${encodeURIComponent(hid)}`);
        if (seq !== rtSeq.current || !mountedRef.current) return;
        setRuntimes(res);
        setRtError(null);
        setLastRefreshed(new Date());
      } catch (err) {
        if (seq !== rtSeq.current || !mountedRef.current) return;
        setRtError(errMsg(err));
        setRuntimes(null);
        if (!opts.silent) notify(`检测运行环境失败：${errMsg(err)}`, "error");
      } finally {
        if (seq === rtSeq.current && mountedRef.current) setRtLoading(false);
      }
    },
    [notify],
  );

  /* ------------------------------ sites ------------------------------ */
  const [sites, setSites] = React.useState<SiteSummary[]>([]);
  const [sitesLoading, setSitesLoading] = React.useState(false);
  const [sitesError, setSitesError] = React.useState<string | null>(null);
  const sitesSeq = React.useRef(0);
  const [backupVersion, setBackupVersion] = React.useState(0);

  const loadSites = React.useCallback(
    async (hid: string, opts: { silent?: boolean } = {}) => {
      if (!hid) return;
      const seq = ++sitesSeq.current;
      setSitesLoading(true);
      if (!opts.silent) setSitesError(null);
      try {
        const res = await wizApi<{ sites: SiteSummary[] }>(`/sites?hostId=${encodeURIComponent(hid)}`);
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

  // Switching host resets everything and reloads runtimes + sites.
  React.useEffect(() => {
    if (!activeHostId) return;
    let cancelled = false;
    window.setTimeout(() => {
      if (cancelled) return;
      setRuntimes(null);
      setRtError(null);
      setLastRefreshed(null);
      setSites([]);
      setSitesError(null);
      setSelectedRefs([]);
    }, 0);
    void loadRuntimes(activeHostId);
    void loadSites(activeHostId);
    return () => {
      cancelled = true;
    };
  }, [activeHostId, loadRuntimes, loadSites]);

  const handleRefresh = () => {
    if (!activeHostId) return;
    void loadRuntimes(activeHostId);
    void loadSites(activeHostId, { silent: true });
  };

  const afterSiteMutation = React.useCallback(() => {
    if (!activeHostId) return;
    void loadSites(activeHostId, { silent: true });
    void loadRuntimes(activeHostId, { silent: true });
  }, [activeHostId, loadSites, loadRuntimes]);

  // Selected refs lifted from BatchTab? We manage selection inside BatchTab for simplicity,
  // but BackupsTab needs the selected sites; BatchTab reports selection changes upward.
  const [selectedRefs, setSelectedRefs] = React.useState<SiteRef[]>([]);

  const handleBatch = React.useCallback(
    async (action: "enable" | "disable" | "delete" | "reload", names: SiteRef[]): Promise<BatchResult> => {
      return wizApi<BatchResult>("/sites/batch", {
        method: "POST",
        body: JSON.stringify({ hostId: activeHostId, action, names }),
      });
    },
    [activeHostId],
  );

  const openNginxPanel = React.useCallback(() => {
    if (onOpenPluginPanel) onOpenPluginPanel("nginx", "nginx");
    else {
      window.dispatchEvent(new CustomEvent("nebula:navigate", { detail: { view: "plugin-panel:nginx:nginx" } }));
      notify("正在跳转到「Nginx 运维」面板，可查看站点详情与配置", "info");
    }
  }, [onOpenPluginPanel, notify]);

  return (
    <div data-testid="nginxwiz-root" className="glass-panel relative flex h-full min-h-0 flex-col overflow-hidden rounded-2xl">
      <div className="pointer-events-none absolute inset-x-12 top-0 h-px bg-gradient-to-r from-transparent via-violet-400/70 to-transparent" />

      {/* 顶部 header */}
      <div className="flex shrink-0 flex-col gap-3 border-b border-white/[0.07] px-4 py-4 sm:px-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className="relative flex size-10 shrink-0 items-center justify-center rounded-xl text-violet-300"
            style={{
              background: "linear-gradient(145deg, rgba(167,139,250,0.26), rgba(167,139,250,0.06))",
              boxShadow: "inset 0 0 0 1px rgba(167,139,250,0.30), 0 8px 24px -12px rgba(167,139,250,0.75)",
            }}
          >
            <Wand2 className="size-5" strokeWidth={1.9} />
            <span className="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full bg-violet-400 ring-2 ring-[#0a1020]" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[17px] font-semibold tracking-tight text-slate-50">建站向导</h1>
              <span className="mono rounded-md border border-violet-400/25 bg-violet-400/[0.08] px-1.5 py-px text-[10px] font-medium text-violet-200">native plugin</span>
            </div>
            <p className="mt-0.5 truncate text-xs text-slate-400">可视化向导创建站点（静态/PHP/Node/Java/Go/Python/反代）· 站点批量管理 · 备份还原</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <HostCombobox hosts={hosts} value={activeHostId} onChange={setActiveHostId} loading={hostsLoading} />
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-10 shrink-0"
            data-testid="btn-wizard-refresh-runtimes"
            disabled={!activeHostId || rtLoading}
            onClick={handleRefresh}
            title="刷新运行环境与站点列表"
            aria-label="刷新运行环境"
          >
            <RefreshCw className={cn("size-3.5", rtLoading && "animate-spin")} />
            <span className="hidden sm:inline">刷新运行环境</span>
          </Button>
          <span className="mono hidden text-[10.5px] text-slate-500 md:inline" data-testid="wizard-last-refreshed" title="最近刷新时间">
            {lastRefreshed ? `最近刷新 ${formatTime(lastRefreshed.getTime()).slice(11)}` : "尚未刷新"}
          </span>
        </div>
      </div>

      {/* 主体 */}
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
        {hostsLoading && hosts.length === 0 ? (
          <div className="flex h-full min-h-[260px] items-center justify-center gap-2 text-sm text-slate-400" data-testid="wizard-hosts-loading">
            <Loader2 className="size-4 animate-spin text-violet-300" />
            正在加载主机列表…
          </div>
        ) : hosts.length === 0 ? (
          <div className="glass-subtle flex min-h-[260px] flex-col items-center justify-center gap-2 rounded-2xl text-center" data-testid="wizard-no-hosts">
            <Server className="size-8 text-slate-600" />
            <div className="text-sm font-medium text-slate-200">还没有可管理的主机</div>
            <div className="max-w-sm text-xs text-slate-500">请先在「主机」页面添加一台 SSH 主机，再回到这里使用建站向导。</div>
          </div>
        ) : !activeHostId ? (
          <div className="glass-subtle flex min-h-[260px] flex-col items-center justify-center gap-2 rounded-2xl text-center">
            <Wand2 className="size-8 text-slate-600" />
            <div className="text-sm font-medium text-slate-200">请选择目标主机</div>
            <div className="text-xs text-slate-500">在右上角选择要创建站点的目标主机。</div>
          </div>
        ) : (
          <div className="space-y-4">
            {/* 二级 Tabs */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="glass-subtle inline-flex flex-wrap items-center gap-1 rounded-2xl p-1" role="tablist" aria-label="建站向导分区" data-testid="wizard-tabs">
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
                      onClick={() => {
                        setTab(t.key);
                        if (t.key === "batch" || t.key === "backups") void loadSites(activeHostId, { silent: true });
                      }}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition-all",
                        active
                          ? "bg-gradient-to-r from-violet-400/20 to-fuchsia-400/15 text-violet-100 shadow-[inset_0_0_0_1px_rgba(167,139,250,0.35),0_0_20px_-8px_rgba(167,139,250,0.7)]"
                          : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200",
                      )}
                    >
                      <Icon className={cn("size-3.5", active && "text-violet-300")} />
                      {t.label}
                      {t.key === "batch" ? <span className="mono rounded-full bg-white/[0.07] px-1.5 py-px text-[10px] text-slate-300">{sites.length}</span> : null}
                    </button>
                  );
                })}
              </div>
              <span className="mono hidden text-[10.5px] text-slate-500 sm:inline">
                {activeHostName ? `${activeHostName} · ` : ""}/etc/nginx/sites-available · sites-enabled · conf.d
              </span>
            </div>

            <div role="tabpanel">
              {tab === "wizard" ? (
                <WizardTab
                  key={`wizard-${activeHostId}`}
                  hostId={activeHostId}
                  hostName={activeHostName}
                  runtimes={runtimes}
                  rtLoading={rtLoading}
                  rtError={rtError}
                  onRefreshRuntimes={() => void loadRuntimes(activeHostId, { silent: true })}
                  onNotify={notify}
                  onOpenNginxPanel={openNginxPanel}
                  onCreated={afterSiteMutation}
                />
              ) : null}
              {tab === "batch" ? (
                <BatchTab
                  key={`batch-${activeHostId}`}
                  siteKey={activeHostId}
                  sites={sites}
                  loading={sitesLoading}
                  error={sitesError}
                  refreshing={sitesLoading}
                  onReload={() => void loadSites(activeHostId)}
                  onNotify={notify}
                  onBatch={handleBatch}
                  onAfterMutation={afterSiteMutation}
                  onSelectionChange={setSelectedRefs}
                />
              ) : null}
              {tab === "backups" ? (
                <BackupsTab
                  key={`backups-${activeHostId}`}
                  hostId={activeHostId}
                  siteKey={activeHostId}
                  backupVersion={backupVersion}
                  selectedSites={selectedRefs}
                  onNotify={notify}
                  onChanged={() => {
                    void loadSites(activeHostId, { silent: true });
                    void loadRuntimes(activeHostId, { silent: true });
                    setBackupVersion((v) => v + 1);
                  }}
                  onGoBatch={() => setTab("batch")}
                />
              ) : null}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default NginxWizardPanel;
