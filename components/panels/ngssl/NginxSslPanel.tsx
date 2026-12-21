"use client";

import * as React from "react";
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  ChevronDown,
  Clock,
  Eye,
  Globe,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Trash2,
  Upload,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import type { HostPublic } from "@/lib/types";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import {
  type AutoRenewResult,
  type CertbotInstallResult,
  type IssueResult,
  type NginxSslPanelProps,
  type OverviewResult,
  type OverviewSite,
  type RemoveResult,
  type RenewResult,
  type SiteToggleResult,
  certTypeLabel,
  errMsg,
  formatClock,
  formatDate,
  sslApi,
} from "./types";
import { DetailDialog, IssueDialog, RemoveDialog, UploadDialog } from "./Dialogs";

export type { NginxSslPanelProps };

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
    <div ref={rootRef} className="relative w-full sm:w-[260px]" data-testid="ssl-host-select-wrap">
      <button
        type="button"
        data-testid="ssl-host-select"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="选择目标主机"
        title="选择要管理 SSL 证书的目标主机"
        onClick={() => {
          setOpen((o) => !o);
          setQuery("");
          window.setTimeout(() => inputRef.current?.focus(), 0);
        }}
        disabled={loading || hosts.length === 0}
        className={cn(
          "flex h-10 w-full items-center gap-2.5 rounded-xl border bg-[#0b1224]/85 px-3 text-left text-sm transition-all",
          open ? "border-cyan-400/60 shadow-[0_0_0_3px_rgba(34,211,238,0.12)]" : "border-white/[0.09] hover:border-white/[0.2]",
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
          data-testid="ssl-host-options"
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
                  data-testid={`ssl-host-option-${h.id}`}
                  onClick={() => {
                    onChange(h.id);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors",
                    h.id === value ? "bg-cyan-400/[0.12]" : "hover:bg-white/[0.07]",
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
                  {h.id === value ? <Check className="size-4 shrink-0 text-cyan-300" /> : null}
                </button>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------ 状态徽章 ------------------------------ */

type VisualStatus = "valid" | "expiring" | "expired" | "no-ssl" | "error";

function visualStatus(site: OverviewSite): VisualStatus {
  if (!site.ssl.enabled) return "no-ssl";
  switch (site.ssl.cert?.status || site.ssl.status) {
    case "valid":
      return "valid";
    case "expiring":
      return "expiring";
    case "expired":
      return "expired";
    default:
      return "error";
  }
}

function StatusBadge({ site }: { site: OverviewSite }) {
  const vs = visualStatus(site);
  const cert = site.ssl.cert;
  const label =
    vs === "valid"
      ? "有效"
      : vs === "expiring"
        ? `即将到期 · 剩余 ${cert?.daysLeft ?? 0} 天`
        : vs === "expired"
          ? "已过期"
          : vs === "error"
            ? "证书错误"
            : "未启用 SSL";
  const cls =
    vs === "valid"
      ? "border-emerald-400/35 bg-emerald-400/[0.12] text-emerald-200"
      : vs === "expiring"
        ? "border-amber-400/35 bg-amber-400/[0.12] text-amber-200"
        : vs === "expired" || vs === "error"
          ? "border-rose-400/35 bg-rose-500/[0.12] text-rose-200"
          : "border-white/10 bg-white/[0.04] text-slate-400";
  const Icon = vs === "valid" ? ShieldCheck : vs === "expiring" ? Clock : vs === "expired" ? ShieldAlert : vs === "error" ? AlertTriangle : ShieldOff;
  return (
    <span
      data-testid={`ssl-status-${site.name}`}
      data-status={vs}
      className={cn("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium leading-tight", cls)}
    >
      <Icon className="size-3" />
      {label}
    </span>
  );
}

function ScopeBadge({ scope }: { scope: string }) {
  return (
    <span
      className={cn(
        "mono inline-flex items-center rounded-md px-1.5 py-px text-[10px] font-medium leading-tight",
        scope === "conf.d"
          ? "bg-violet-400/10 text-violet-200 ring-1 ring-inset ring-violet-400/25"
          : "bg-sky-400/10 text-sky-200 ring-1 ring-inset ring-sky-400/25",
      )}
    >
      {scope}
    </span>
  );
}

/* ------------------------------ 汇总卡片 ------------------------------ */

function StatCard({
  label,
  value,
  icon: Icon,
  accent,
  testId,
  onClick,
  hint,
}: {
  label: string;
  value: number;
  icon: React.ComponentType<{ className?: string }>;
  accent: "cyan" | "emerald" | "amber" | "rose" | "slate";
  testId: string;
  onClick?: () => void;
  hint?: string;
}) {
  const colors: Record<string, string> = {
    cyan: "from-cyan-400/[0.12] text-cyan-300 ring-cyan-400/25",
    emerald: "from-emerald-400/[0.12] text-emerald-300 ring-emerald-400/25",
    amber: "from-amber-400/[0.12] text-amber-300 ring-amber-400/25",
    rose: "from-rose-500/[0.12] text-rose-300 ring-rose-400/25",
    slate: "from-slate-400/[0.08] text-slate-300 ring-white/10",
  };
  const Comp = onClick ? "button" : "div";
  return (
    <Comp
      type={onClick ? "button" : undefined}
      onClick={onClick}
      title={hint}
      data-testid={testId}
      className={cn(
        "glass-subtle relative flex items-center gap-3 overflow-hidden rounded-2xl bg-gradient-to-br to-transparent px-3.5 py-3 text-left transition-all",
        colors[accent],
        onClick && "hover:border-white/20 hover:brightness-110",
      )}
    >
      <span className={cn("flex size-9 shrink-0 items-center justify-center rounded-xl bg-white/[0.04] ring-1 ring-inset", colors[accent])}>
        <Icon className="size-4" />
      </span>
      <span className="min-w-0">
        <span className="mono block text-xl font-semibold leading-tight text-slate-50">{value}</span>
        <span className="block truncate text-[11px] text-slate-400">{label}</span>
      </span>
    </Comp>
  );
}

/* ------------------------------ 主组件 ------------------------------ */

export function NginxSslPanel({ hosts: hostsProp, hostId, onNotify }: NginxSslPanelProps) {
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

  /* ------------------------------ overview ------------------------------ */
  const [overview, setOverview] = React.useState<OverviewResult | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [lastRefreshed, setLastRefreshed] = React.useState<Date | null>(null);
  const [query, setQuery] = React.useState("");
  const seqRef = React.useRef(0);
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadOverview = React.useCallback(
    async (hid: string, opts: { silent?: boolean } = {}) => {
      if (!hid) return;
      const seq = ++seqRef.current;
      setLoading(true);
      if (!opts.silent) setLoadError(null);
      try {
        const res = await sslApi<OverviewResult>(`/overview?hostId=${encodeURIComponent(hid)}`);
        if (seq !== seqRef.current || !mountedRef.current) return;
        setOverview(res);
        setLoadError(null);
        setLastRefreshed(new Date());
      } catch (err) {
        if (seq !== seqRef.current || !mountedRef.current) return;
        setLoadError(errMsg(err));
        if (!opts.silent) notify(`获取证书概览失败：${errMsg(err)}`, "error");
      } finally {
        if (seq === seqRef.current && mountedRef.current) setLoading(false);
      }
    },
    [notify],
  );

  React.useEffect(() => {
    if (!activeHostId) return;
    setOverview(null);
    setLoadError(null);
    setLastRefreshed(null);
    void loadOverview(activeHostId);
  }, [activeHostId, loadOverview]);

  const sites = overview?.sites || [];
  const summary = overview?.summary;
  const certbot = overview?.certbot;

  const filteredSites = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sites;
    return sites.filter((s) =>
      [s.name, s.scope, ...(s.domains || []), s.ssl.cert?.issuer || "", s.ssl.type || ""].some((v) => String(v).toLowerCase().includes(q)),
    );
  }, [sites, query]);

  /* ------------------------------ 操作状态 ------------------------------ */
  const [busy, setBusy] = React.useState<Record<string, string>>({}); // key -> action
  const [installingCertbot, setInstallingCertbot] = React.useState(false);
  const [actionError, setActionError] = React.useState<{ message: string; details?: string } | null>(null);

  const setSiteBusy = (key: string, action: string | null) => {
    setBusy((prev) => {
      const next = { ...prev };
      if (action) next[key] = action;
      else delete next[key];
      return next;
    });
  };
  const isBusy = (key: string) => Boolean(busy[key]);

  const refreshSilent = React.useCallback(() => {
    if (activeHostId) void loadOverview(activeHostId, { silent: true });
  }, [activeHostId, loadOverview]);

  /* ------------------------------ 拨动开关 ------------------------------ */
  const toggleForceHttps = async (site: OverviewSite, enabled: boolean) => {
    if (!activeHostId) return;
    const key = `${site.scope}:${site.name}`;
    setSiteBusy(key, "force-https");
    setActionError(null);
    try {
      const res = await sslApi<SiteToggleResult>("/force-https", {
        method: "POST",
        body: JSON.stringify({ hostId: activeHostId, name: site.name, scope: site.scope, enabled }),
      });
      notify(res.message || (enabled ? "已启用强制 HTTPS" : "已关闭强制 HTTPS"), "success");
      refreshSilent();
    } catch (err) {
      const e = err as { details?: string };
      setActionError({ message: errMsg(err), details: e?.details });
      notify(`强制 HTTPS 设置失败：${errMsg(err)}`, "error");
    } finally {
      if (mountedRef.current) setSiteBusy(key, null);
    }
  };

  const toggleAutoRenew = async (site: OverviewSite, enabled: boolean) => {
    if (!activeHostId) return;
    const key = `${site.scope}:${site.name}`;
    setSiteBusy(key, "auto-renew");
    setActionError(null);
    try {
      const res = await sslApi<AutoRenewResult>("/auto-renew", {
        method: "POST",
        body: JSON.stringify({ hostId: activeHostId, name: site.name, scope: site.scope, enabled }),
      });
      notify(res.message || "自动续期已更新", "success");
      refreshSilent();
    } catch (err) {
      const e = err as { details?: string };
      setActionError({ message: errMsg(err), details: e?.details });
      notify(`自动续期设置失败：${errMsg(err)}`, "error");
    } finally {
      if (mountedRef.current) setSiteBusy(key, null);
    }
  };

  const handleRenew = async (site: OverviewSite) => {
    if (!activeHostId) return;
    const key = `${site.scope}:${site.name}`;
    setSiteBusy(key, "renew");
    setActionError(null);
    try {
      const res = await sslApi<RenewResult>("/renew", {
        method: "POST",
        body: JSON.stringify({ hostId: activeHostId, name: site.name, scope: site.scope }),
      });
      notify(res.message || "续期检查完成", "success");
      refreshSilent();
    } catch (err) {
      const e = err as { details?: string };
      setActionError({ message: errMsg(err), details: e?.details });
      notify(`续期失败：${errMsg(err)}`, "error");
    } finally {
      if (mountedRef.current) setSiteBusy(key, null);
    }
  };

  const handleInstallCertbot = async () => {
    if (!activeHostId || installingCertbot) return;
    setInstallingCertbot(true);
    setActionError(null);
    try {
      const res = await sslApi<CertbotInstallResult>("/certbot/install", {
        method: "POST",
        body: JSON.stringify({ hostId: activeHostId }),
      });
      notify(res.message ? `${res.message}${res.version ? `（${res.version}）` : ""}` : "certbot 安装成功", "success");
      refreshSilent();
    } catch (err) {
      const e = err as { details?: string };
      setActionError({ message: errMsg(err), details: e?.details });
      notify(`安装 certbot 失败：${errMsg(err)}`, "error");
    } finally {
      if (mountedRef.current) setInstallingCertbot(false);
    }
  };

  /* ------------------------------ 对话框 ------------------------------ */
  const [issueOpen, setIssueOpen] = React.useState(false);
  const [issueSite, setIssueSite] = React.useState<OverviewSite | null>(null);
  const [uploadOpen, setUploadOpen] = React.useState(false);
  const [uploadSite, setUploadSite] = React.useState<OverviewSite | null>(null);
  const [detailSite, setDetailSite] = React.useState<OverviewSite | null>(null);
  const [removeSite, setRemoveSite] = React.useState<OverviewSite | null>(null);

  const openIssue = (site?: OverviewSite) => {
    setIssueSite(site || null);
    setIssueOpen(true);
  };
  const openUpload = (site?: OverviewSite) => {
    setUploadSite(site || null);
    setUploadOpen(true);
  };

  const handleIssueSuccess = (res: IssueResult, siteName: string) => {
    notify(res.message ? `${res.message}（${siteName}）` : `${siteName} 证书签发成功`, "success");
    setActionError(null);
    refreshSilent();
  };
  const handleUploadSuccess = (res: IssueResult, siteName: string) => {
    notify(res.message ? `${res.message}（${siteName}）` : `${siteName} 自定义证书已上传`, "success");
    setActionError(null);
    refreshSilent();
  };
  const handleRemoved = (res: RemoveResult, siteName: string) => {
    notify(res.message ? `${res.message}（${siteName}）` : `${siteName} SSL 已移除`, "success");
    setActionError(null);
    setDetailSite(null);
    refreshSilent();
  };

  // 详情对话框随 overview 刷新同步数据
  const liveDetailSite = detailSite ? sites.find((s) => s.scope === detailSite.scope && s.name === detailSite.name) || detailSite : null;
  const liveRemoveSite = removeSite ? sites.find((s) => s.scope === removeSite.scope && s.name === removeSite.name) || removeSite : null;

  // 到期提醒横幅
  const alerts = React.useMemo(() => {
    return sites.filter((s) => {
      const vs = visualStatus(s);
      return vs === "expired" || vs === "expiring";
    });
  }, [sites]);

  const scrollToSite = (s: OverviewSite) => {
    const el = document.querySelector(`[data-testid="ssl-site-card-${s.name}"]`);
    if (el && typeof (el as HTMLElement).scrollIntoView === "function") {
      (el as HTMLElement).scrollIntoView({ behavior: "smooth", block: "center" });
    }
  };

  const handleRefresh = () => {
    if (activeHostId) void loadOverview(activeHostId);
  };

  return (
    <div data-testid="ssl-root" className="glass-panel relative flex h-full min-h-0 flex-col overflow-hidden rounded-2xl">
      <div className="pointer-events-none absolute inset-x-12 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/70 to-transparent" />

      {/* 顶栏 */}
      <div className="flex shrink-0 flex-col gap-3 border-b border-white/[0.07] px-4 py-4 sm:px-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className="relative flex size-10 shrink-0 items-center justify-center rounded-xl text-cyan-300"
            style={{
              background: "linear-gradient(145deg, rgba(34,211,238,0.24), rgba(34,211,238,0.05))",
              boxShadow: "inset 0 0 0 1px rgba(34,211,238,0.3), 0 8px 24px -12px rgba(34,211,238,0.7)",
            }}
          >
            <ShieldCheck className="size-5" strokeWidth={1.9} />
            <span className="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full bg-emerald-400 ring-2 ring-[#0a1020]" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[17px] font-semibold tracking-tight text-slate-50">SSL 证书</h1>
              <span className="mono rounded-md border border-cyan-400/25 bg-cyan-400/[0.08] px-1.5 py-px text-[10px] font-medium text-cyan-200">
                native plugin
              </span>
            </div>
            <p className="mt-0.5 truncate text-xs text-slate-400">Let's Encrypt 申请 / 自定义上传 / 强制 HTTPS / 到期提醒</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <HostCombobox hosts={hosts} value={activeHostId} onChange={setActiveHostId} loading={hostsLoading} />
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-10 shrink-0"
            data-testid="btn-ssl-refresh"
            disabled={!activeHostId || loading}
            onClick={handleRefresh}
            title="刷新证书概览"
            aria-label="刷新证书概览"
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            <span className="hidden sm:inline">刷新</span>
          </Button>
          <span className="mono hidden text-[10.5px] text-slate-500 md:inline" data-testid="ssl-last-refreshed" title="最近刷新时间">
            {lastRefreshed ? `最近刷新 ${formatClock(lastRefreshed)}` : "尚未刷新"}
          </span>
        </div>
      </div>

      {/* 主体 */}
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
        {hostsLoading && hosts.length === 0 ? (
          <div className="flex h-full min-h-[260px] items-center justify-center gap-2 text-sm text-slate-400">
            <Loader2 className="size-4 animate-spin text-cyan-300" />
            正在加载主机列表…
          </div>
        ) : hosts.length === 0 ? (
          <div className="glass-subtle flex min-h-[260px] flex-col items-center justify-center gap-2 rounded-2xl text-center" data-testid="ssl-no-hosts">
            <Server className="size-8 text-slate-600" />
            <div className="text-sm font-medium text-slate-200">还没有可管理的主机</div>
            <div className="max-w-sm text-xs text-slate-500">请先在「主机」页面添加一台 SSH 主机，再回到这里管理 Nginx SSL 证书。</div>
          </div>
        ) : !activeHostId ? (
          <div className="glass-subtle flex min-h-[260px] flex-col items-center justify-center gap-2 rounded-2xl text-center">
            <ShieldCheck className="size-8 text-slate-600" />
            <div className="text-sm font-medium text-slate-200">请选择目标主机</div>
            <div className="text-xs text-slate-500">在右上角选择要管理 SSL 证书的主机。</div>
          </div>
        ) : loading && !overview ? (
          <div className="glass-subtle flex min-h-[280px] flex-col items-center justify-center gap-3 rounded-2xl text-slate-400" data-testid="ssl-loading">
            <div className="relative flex size-12 items-center justify-center">
              <span className="absolute inset-0 animate-ping rounded-full bg-cyan-400/15" />
              <Loader2 className="size-6 animate-spin text-cyan-300" />
            </div>
            <span className="text-sm">正在连接 {activeHostName || "目标主机"} 并扫描 Nginx 站点证书…</span>
          </div>
        ) : loadError && !overview ? (
          <div className="glass-subtle flex min-h-[280px] flex-col items-center justify-center gap-3 rounded-2xl px-4 text-center" data-testid="ssl-error">
            <span className="flex size-12 items-center justify-center rounded-2xl bg-rose-500/15 text-rose-300 ring-1 ring-inset ring-rose-400/30">
              <AlertTriangle className="size-6" />
            </span>
            <div className="text-sm font-medium text-rose-100">无法获取证书概览</div>
            <div className="max-w-md break-all text-xs text-rose-200/80">{loadError}</div>
            <Button type="button" size="sm" variant="secondary" onClick={() => void loadOverview(activeHostId)}>
              <RefreshCw className="size-3.5" />
              重试
            </Button>
          </div>
        ) : overview ? (
          <div className="space-y-4">
            {/* 汇总卡片 */}
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5" data-testid="ssl-summary">
              <StatCard label="站点总数" value={summary?.total ?? 0} icon={Globe} accent="cyan" testId="ssl-stat-total" />
              <StatCard label="HTTPS 站点" value={summary?.httpsSites ?? 0} icon={Lock} accent="emerald" testId="ssl-stat-https" />
              <StatCard label="即将到期（≤30 天）" value={summary?.expiringSoon ?? 0} icon={Clock} accent="amber" testId="ssl-stat-expiring" hint="点击筛选即将到期站点" />
              <StatCard label="已过期" value={summary?.expired ?? 0} icon={ShieldAlert} accent="rose" testId="ssl-stat-expired" />
              <StatCard label="未启用 SSL" value={summary?.noSsl ?? 0} icon={ShieldOff} accent="slate" testId="ssl-stat-nossl" />
            </div>

            {/* 工具条：certbot 状态 + 操作 */}
            <div className="glass-subtle flex flex-col gap-2.5 rounded-2xl px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between" data-testid="ssl-toolbar">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-slate-400">certbot：</span>
                {certbot?.installed ? (
                  <Badge variant="success" data-testid="ssl-certbot-badge" data-installed="true">
                    <Check className="size-3" />
                    已安装 {certbot.version || "certbot"}
                  </Badge>
                ) : (
                  <Badge variant="warning" data-testid="ssl-certbot-badge" data-installed="false">
                    <AlertTriangle className="size-3" />
                    未安装
                  </Badge>
                )}
                {certbot?.installed && certbot.autoRenewTimer ? (
                  <Badge variant="info" data-testid="ssl-certbot-timer">
                    <Zap className="size-3" />
                    certbot.timer 自动续期运行中
                  </Badge>
                ) : null}
                {overview.nginxTestOk === false ? (
                  <Badge variant="destructive" title={overview.nginxTestOut}>
                    <AlertTriangle className="size-3" />
                    nginx -t 未通过
                  </Badge>
                ) : null}
                {overview.acmeAvailable ? <Badge variant="violet">检测到 acme.sh</Badge> : null}
                <button
                  type="button"
                  data-testid="btn-ssl-install-certbot"
                  onClick={() => void handleInstallCertbot()}
                  disabled={installingCertbot || Boolean(certbot?.installed)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-all",
                    certbot?.installed
                      ? "cursor-default border-white/[0.07] bg-white/[0.03] text-slate-500"
                      : "border-cyan-400/40 bg-cyan-400/15 text-cyan-100 hover:bg-cyan-400/25",
                  )}
                  title={certbot?.installed ? "certbot 已安装" : "在目标主机执行 apt-get install -y certbot"}
                >
                  {installingCertbot ? <Loader2 className="size-3 animate-spin" /> : <Sparkles className="size-3" />}
                  {installingCertbot ? "正在安装 certbot…" : certbot?.installed ? "certbot 已安装" : "一键安装 certbot"}
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[150px] flex-1 sm:w-48 sm:flex-none">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
                  <Input
                    data-testid="input-ssl-search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="搜索站点、域名、颁发者…"
                    aria-label="搜索站点"
                    className="h-8 pl-8 text-xs"
                  />
                </div>
                <Button type="button" size="sm" variant="success" className="h-8" data-testid="btn-ssl-new-issue" onClick={() => openIssue()} disabled={sites.length === 0}>
                  <KeyRound className="size-3.5" />
                  为新站点签发
                </Button>
                <Button type="button" size="sm" variant="secondary" className="h-8" data-testid="btn-ssl-new-upload" onClick={() => openUpload()} disabled={sites.length === 0}>
                  <Upload className="size-3.5" />
                  上传证书
                </Button>
              </div>
            </div>

            {/* 到期提醒横幅 */}
            {alerts.length > 0 ? (
              <div
                data-testid="ssl-expiry-banner"
                className="flex flex-col gap-2 rounded-2xl border border-amber-400/30 bg-gradient-to-r from-amber-400/[0.12] via-amber-400/[0.05] to-transparent px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex items-start gap-2.5 text-xs text-amber-100">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-300" />
                  <div>
                    <div className="font-medium">
                      证书到期提醒：{alerts.some((s) => visualStatus(s) === "expired") ? `${alerts.filter((s) => visualStatus(s) === "expired").length} 个已过期` : ""}
                      {alerts.some((s) => visualStatus(s) === "expired") && alerts.some((s) => visualStatus(s) === "expiring") ? "，" : ""}
                      {alerts.some((s) => visualStatus(s) === "expiring") ? `${alerts.filter((s) => visualStatus(s) === "expiring").length} 个将在 30 天内到期` : ""}
                      ，请及时续期或重新签发。
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {alerts.map((s) => (
                        <button
                          key={`${s.scope}:${s.name}`}
                          type="button"
                          data-testid={`ssl-alert-jump-${s.name}`}
                          onClick={() => scrollToSite(s)}
                          className={cn(
                            "mono inline-flex items-center gap-1 rounded-md border px-1.5 py-px text-[10.5px] transition-colors",
                            visualStatus(s) === "expired"
                              ? "border-rose-400/30 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20"
                              : "border-amber-400/30 bg-amber-400/10 text-amber-200 hover:bg-amber-400/20",
                          )}
                        >
                          {s.name} · {visualStatus(s) === "expired" ? "已过期" : `剩余 ${s.ssl.cert?.daysLeft ?? 0} 天`}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            ) : null}

            {/* 操作错误面板 */}
            {actionError ? (
              <div data-testid="ssl-action-error" role="alert" className="rounded-2xl border border-rose-400/30 bg-rose-500/[0.08] px-3.5 py-2.5 text-xs text-rose-200">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-rose-300" />
                    <div className="min-w-0">
                      <div className="break-words font-medium text-rose-100">{actionError.message}</div>
                      {actionError.details ? (
                        <details className="mt-1">
                          <summary className="cursor-pointer select-none text-[11px] text-rose-300/90">展开错误详情</summary>
                          <pre className="mono scrollbar-thin mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-black/40 p-2 text-[10.5px] leading-relaxed text-rose-100/85">
                            {actionError.details}
                          </pre>
                        </details>
                      ) : null}
                    </div>
                  </div>
                  <button type="button" onClick={() => setActionError(null)} className="shrink-0 rounded-md px-1.5 text-[11px] text-rose-300 hover:bg-white/10">
                    关闭
                  </button>
                </div>
              </div>
            ) : null}

            {/* 站点列表 */}
            {sites.length === 0 ? (
              <div className="glass-subtle flex min-h-[220px] flex-col items-center justify-center gap-2 rounded-2xl text-center" data-testid="ssl-empty">
                <ShieldOff className="size-8 text-slate-600" />
                <div className="text-sm font-medium text-slate-200">未发现 Nginx 站点配置</div>
                <div className="max-w-md text-xs text-slate-500">
                  请先在「Nginx」面板或 <span className="mono">/etc/nginx/sites-available</span>、<span className="mono">conf.d</span> 中创建站点，再回到这里申请或上传 SSL 证书。
                </div>
              </div>
            ) : filteredSites.length === 0 ? (
              <div className="glass-subtle flex min-h-[160px] flex-col items-center justify-center gap-1.5 rounded-2xl text-center" data-testid="ssl-no-match">
                <Search className="size-6 text-slate-600" />
                <div className="text-sm text-slate-300">没有匹配「{query}」的站点</div>
              </div>
            ) : (
              <div className="space-y-2.5" data-testid="ssl-site-list">
                {filteredSites.map((site) => {
                  const key = `${site.scope}:${site.name}`;
                  const vs = visualStatus(site);
                  const cert = site.ssl.cert;
                  const siteBusy = busy[key];
                  const anyBusy = Boolean(siteBusy);
                  const typeLbl = certTypeLabel(site.ssl.type);
                  const canRenew = site.ssl.enabled && site.ssl.type === "letsencrypt";
                  return (
                    <div
                      key={key}
                      data-testid={`ssl-site-card-${site.name}`}
                      data-ssl-enabled={site.ssl.enabled ? "true" : "false"}
                      data-status={vs}
                      className={cn(
                        "glass-subtle group relative overflow-hidden rounded-2xl border px-4 py-3.5 transition-all",
                        vs === "valid"
                          ? "border-emerald-400/15 hover:border-emerald-400/35"
                          : vs === "expiring"
                            ? "border-amber-400/25 hover:border-amber-400/45"
                            : vs === "expired" || vs === "error"
                              ? "border-rose-400/25 hover:border-rose-400/45"
                              : "border-white/[0.06] hover:border-white/[0.16]",
                      )}
                    >
                      <div
                        className={cn(
                          "pointer-events-none absolute inset-y-0 left-0 w-[3px]",
                          vs === "valid"
                            ? "bg-gradient-to-b from-emerald-400 to-cyan-400"
                            : vs === "expiring"
                              ? "bg-gradient-to-b from-amber-300 to-orange-400"
                              : vs === "expired" || vs === "error"
                                ? "bg-gradient-to-b from-rose-400 to-red-500"
                                : "bg-slate-600/60",
                        )}
                      />
                      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold text-slate-50">{site.name}</span>
                            <ScopeBadge scope={site.scope} />
                            {!site.enabled ? <Badge variant="secondary">未启用</Badge> : null}
                            <StatusBadge site={site} />
                            {typeLbl ? (
                              <Badge variant={site.ssl.type === "letsencrypt" ? "info" : site.ssl.type === "custom" ? "violet" : "secondary"}>
                                {typeLbl}
                              </Badge>
                            ) : null}
                            {site.ssl.forceHttps ? (
                              <Badge variant="success" data-testid={`ssl-force-badge-${site.name}`}>
                                <Lock className="size-3" />
                                强制 HTTPS
                              </Badge>
                            ) : null}
                            {siteBusy ? (
                              <span className="inline-flex items-center gap-1 text-[11px] text-cyan-300">
                                <Loader2 className="size-3 animate-spin" />
                                {siteBusy === "force-https"
                                  ? "正在应用…"
                                  : siteBusy === "renew"
                                    ? "正在续期…"
                                    : siteBusy === "auto-renew"
                                      ? "正在设置…"
                                      : "处理中…"}
                              </span>
                            ) : null}
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5">
                            {(site.domains || []).length === 0 ? (
                              <span className="text-[11px] text-slate-500">（未配置 server_name）</span>
                            ) : (
                              (site.domains || []).map((d) => (
                                <span key={d} className="mono rounded-md border border-cyan-400/15 bg-cyan-400/[0.06] px-1.5 py-px text-[10.5px] text-cyan-200/90">
                                  {d}
                                </span>
                              ))
                            )}
                          </div>

                          {site.ssl.enabled ? (
                            <div className="grid grid-cols-1 gap-x-5 gap-y-1 text-[11px] text-slate-400 sm:grid-cols-2">
                              <div className="min-w-0 truncate">
                                <span className="text-slate-500">颁发者：</span>
                                <span className="text-slate-300" title={cert?.issuer || ""}>
                                  {cert?.issuer || "—"}
                                </span>
                              </div>
                              <div className="min-w-0 truncate">
                                <span className="text-slate-500">有效期：</span>
                                <span className="mono text-slate-300">
                                  {cert?.notBefore ? formatDate(cert.notBefore) : "—"} → {cert?.notAfter ? formatDate(cert.notAfter) : "—"}
                                </span>
                                {cert && cert.status !== "error" ? (
                                  <span className={cn("ml-1.5 font-medium", cert.daysLeft <= 0 ? "text-rose-300" : cert.daysLeft <= 30 ? "text-amber-300" : "text-emerald-300")}>
                                    {cert.daysLeft <= 0 ? "已过期" : `剩余 ${cert.daysLeft} 天`}
                                  </span>
                                ) : null}
                              </div>
                              <div className="min-w-0 truncate sm:col-span-2" title={`证书：${site.ssl.certPath || "—"}\n私钥：${site.ssl.keyPath || "—"}`}>
                                <span className="text-slate-500">证书路径：</span>
                                <span className="mono text-slate-400">{site.ssl.certPath || "—"}</span>
                              </div>
                              {site.ssl.error ? (
                                <div className="min-w-0 text-rose-300/90 sm:col-span-2">
                                  <AlertTriangle className="mr-1 inline size-3" />
                                  {site.ssl.error}
                                </div>
                              ) : null}
                            </div>
                          ) : (
                            <div className="text-[11px] text-slate-500">尚未配置 SSL 证书，可申请自签 / Let's Encrypt 证书或上传自定义证书。</div>
                          )}
                        </div>

                        <div className="flex shrink-0 flex-col gap-2 lg:items-end">
                          {site.ssl.enabled ? (
                            <div className="flex flex-wrap items-center gap-3">
                              <label className="flex items-center gap-2 text-[11px] text-slate-300" title="将 HTTP 请求 301 跳转到 HTTPS">
                                <span className="whitespace-nowrap">强制 HTTPS</span>
                                <Switch
                                  data-testid={`switch-ssl-force-https-${site.name}`}
                                  checked={site.ssl.forceHttps}
                                  disabled={anyBusy}
                                  onCheckedChange={(v) => void toggleForceHttps(site, v)}
                                  aria-label={`切换 ${site.name} 强制 HTTPS`}
                                />
                              </label>
                              {canRenew ? (
                                <label className="flex items-center gap-2 text-[11px] text-slate-300" title="启用或停用目标主机的 certbot.timer 自动续期">
                                  <span className="whitespace-nowrap">自动续期</span>
                                  <Switch
                                    data-testid={`switch-ssl-auto-renew-${site.name}`}
                                    checked={site.ssl.autoRenew || Boolean(certbot?.autoRenewTimer)}
                                    disabled={anyBusy}
                                    onCheckedChange={(v) => void toggleAutoRenew(site, v)}
                                    aria-label={`切换 ${site.name} 自动续期`}
                                  />
                                </label>
                              ) : null}
                            </div>
                          ) : null}
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              className="h-7 px-2 text-[11px]"
                              data-testid={`btn-ssl-issue-${site.name}`}
                              disabled={anyBusy}
                              onClick={() => openIssue(site)}
                              title="申请或重新签发证书"
                            >
                              <KeyRound className="size-3" />
                              {site.ssl.enabled ? "重签" : "签发"}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              className="h-7 px-2 text-[11px]"
                              data-testid={`btn-ssl-upload-${site.name}`}
                              disabled={anyBusy}
                              onClick={() => openUpload(site)}
                              title="上传自定义证书与私钥"
                            >
                              <Upload className="size-3" />
                              上传证书
                            </Button>
                            {site.ssl.enabled ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                className="h-7 px-2 text-[11px]"
                                data-testid={`btn-ssl-detail-${site.name}`}
                                disabled={anyBusy}
                                onClick={() => setDetailSite(site)}
                                title="查看证书详情"
                              >
                                <Eye className="size-3" />
                                详情
                              </Button>
                            ) : null}
                            {canRenew ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="h-7 px-2 text-[11px] text-cyan-200"
                                data-testid={`btn-ssl-renew-${site.name}`}
                                disabled={anyBusy}
                                onClick={() => void handleRenew(site)}
                                title="执行 certbot renew"
                              >
                                {siteBusy === "renew" ? <Loader2 className="size-3 animate-spin" /> : <ArrowUpCircle className="size-3" />}
                                续期
                              </Button>
                            ) : null}
                            {site.ssl.enabled ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="h-7 px-2 text-[11px] text-rose-300 hover:bg-rose-500/15 hover:text-rose-200"
                                data-testid={`btn-ssl-remove-${site.name}`}
                                disabled={anyBusy}
                                onClick={() => setRemoveSite(site)}
                                title="移除站点 SSL 配置"
                              >
                                <Trash2 className="size-3" />
                                移除
                              </Button>
                            ) : null}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 px-1 pb-1 text-[10.5px] text-slate-500">
              <span className="mono">/etc/nginx/sites-available · sites-enabled · conf.d · /etc/nginx/ssl</span>
              <span className="mono" data-testid="ssl-checked-at">
                {overview.checkedAt ? `扫描时间 ${formatClock(new Date(overview.checkedAt))}` : ""}
              </span>
            </div>
          </div>
        ) : null}
      </div>

      {/* 对话框 */}
      <IssueDialog
        open={issueOpen}
        onOpenChange={setIssueOpen}
        hostId={activeHostId}
        sites={sites}
        initialSite={issueSite}
        onSuccess={handleIssueSuccess}
      />
      <UploadDialog
        open={uploadOpen}
        onOpenChange={setUploadOpen}
        hostId={activeHostId}
        sites={sites}
        initialSite={uploadSite}
        onSuccess={handleUploadSuccess}
      />
      <DetailDialog site={liveDetailSite} onOpenChange={(o) => !o && setDetailSite(null)} />
      <RemoveDialog site={liveRemoveSite} hostId={activeHostId} onOpenChange={(o) => !o && setRemoveSite(null)} onRemoved={handleRemoved} />
    </div>
  );
}

export default NginxSslPanel;
