"use client";

import * as React from "react";
import { useUiPref } from "@/lib/ui-prefs";
import {
  AlertTriangle,
  Boxes,
  Check,
  ChevronDown,
  Container,
  Database,
  HardDrive,
  Images,
  Layers,
  Loader2,
  Network,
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
import { Switch } from "@/components/ui/switch";
import { EmptyState } from "@/components/ui/empty-state";
import {
  dockerApi,
  errMsg,
  formatBytes,
  formatClock,
  type ContainerInfo,
  type ContainerStats,
  type DockerManagerPanelProps,
  type DockerStatus,
  type ImageInfo,
  type NetworkInfo,
  type VolumeInfo,
} from "./types";
import { ContainersTab } from "./ContainersTab";
import { ImagesTab, NetworksTab, VolumesTab } from "./ResourceTabs";

export type { DockerManagerPanelProps };

type TabKey = "containers" | "images" | "networks" | "volumes";

const TABS: { key: TabKey; label: string; icon: React.ComponentType<{ className?: string }>; testId: string }[] = [
  { key: "containers", label: "容器", icon: Container, testId: "docker-tab-containers" },
  { key: "images", label: "镜像", icon: Images, testId: "docker-tab-images" },
  { key: "networks", label: "网络", icon: Network, testId: "docker-tab-networks" },
  { key: "volumes", label: "卷", icon: Database, testId: "docker-tab-volumes" },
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
    <div ref={rootRef} className="relative w-full sm:w-[260px]" data-testid="docker-host-select-wrap">
      <button
        type="button"
        data-testid="docker-host-select"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="选择目标主机"
        title="选择要管理 Docker 的目标主机"
        onClick={() => {
          setOpen((o) => !o);
          setQuery("");
          window.setTimeout(() => inputRef.current?.focus(), 0);
        }}
        disabled={loading || hosts.length === 0}
        className={cn(
          "flex h-10 w-full items-center gap-2.5 rounded-xl border bg-[#0b1224]/85 px-3 text-left text-sm transition-all",
          open ? "border-sky-400/60 shadow-[0_0_0_3px_rgba(36,150,237,0.16)]" : "border-white/[0.09] hover:border-white/[0.2]",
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
          className="glass-strong absolute left-0 top-[calc(100%+6px)] z-50 w-full min-w-[250px] overflow-hidden rounded-xl shadow-2xl animate-fade-in"
          role="listbox"
          data-testid="docker-host-options"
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
                  data-testid={`docker-host-option-${h.id}`}
                  onClick={() => {
                    onChange(h.id);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors",
                    h.id === value ? "bg-sky-400/[0.12]" : "hover:bg-white/[0.07]",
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
                  {h.id === value ? <Check className="size-4 shrink-0 text-sky-300" /> : null}
                </button>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------ 状态概览 ------------------------------ */

function UnavailableState({
  installed,
  error,
  hostName,
  onRetry,
  onOpenSoftware,
}: {
  installed: boolean;
  error?: string;
  hostName?: string;
  onRetry: () => void;
  onOpenSoftware?: () => void;
}) {
  const isStopped = installed;
  return (
    <div
      className="glass-panel relative overflow-hidden rounded-2xl"
      data-testid={isStopped ? "docker-not-running" : "docker-not-installed"}
    >
      <div className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-transparent via-sky-400/70 to-transparent" />
      <EmptyState
        icon={<Container className="size-8" />}
        title={isStopped ? "Docker 引擎未运行" : "目标主机尚未安装 Docker"}
        description={
          isStopped
            ? `已检测到 docker CLI${hostName ? `（主机「${hostName}」）` : ""}，但 Docker 守护进程不可用或当前用户无访问权限。请在主机上执行 systemctl start docker；若为权限问题，请将用户加入 docker 组或配置免密 sudo。`
            : `当前主机${hostName ? `「${hostName}」` : ""}未检测到 docker 命令。请先到「软件中心」安装 Docker（内置工具 docker），或在目标主机执行 apt install -y docker.io 后重新检测。`
        }
        action={
          <div className="flex flex-col items-center gap-3">
            <div className="flex flex-wrap items-center justify-center gap-2">
              {onOpenSoftware ? (
                <Button type="button" variant="default" size="lg" data-testid="btn-docker-open-software" onClick={onOpenSoftware}>
                  <Layers className="size-4" />
                  前往软件中心安装 Docker
                </Button>
              ) : null}
              <Button type="button" variant="secondary" size="lg" data-testid="btn-docker-retry" onClick={onRetry}>
                <RefreshCw className="size-4" />
                重新检测
              </Button>
            </div>
            <div className="space-y-1 text-center">
              <div className="mono text-[11px] text-slate-500">apt install -y docker.io</div>
              {isStopped ? <div className="mono text-[11px] text-slate-500">sudo systemctl start docker</div> : null}
            </div>
          </div>
        }
      >
        {error ? (
          <div className="mx-4 mt-4 max-w-xl break-all rounded-lg border border-rose-400/20 bg-rose-500/10 px-3 py-2 text-left text-[11px] text-rose-200" data-testid="docker-unavailable-error">
            {error}
          </div>
        ) : null}
      </EmptyState>
    </div>
  );
}

function StatTile({
  label,
  value,
  hint,
  icon,
  tone = "sky",
  testId,
}: {
  label: string;
  value: React.ReactNode;
  hint?: string;
  icon: React.ReactNode;
  tone?: "sky" | "emerald" | "amber" | "violet" | "rose";
  testId?: string;
}) {
  const toneMap: Record<string, string> = {
    sky: "text-sky-300 bg-sky-400/10 ring-sky-400/25",
    emerald: "text-emerald-300 bg-emerald-400/10 ring-emerald-400/25",
    amber: "text-amber-300 bg-amber-400/10 ring-amber-400/25",
    violet: "text-violet-300 bg-violet-400/10 ring-violet-400/25",
    rose: "text-rose-300 bg-rose-400/10 ring-rose-400/25",
  };
  return (
    <div className="glass-subtle flex items-center gap-3 rounded-xl px-3 py-2.5" data-testid={testId}>
      <span className={cn("flex size-9 shrink-0 items-center justify-center rounded-lg ring-1 ring-inset", toneMap[tone])}>{icon}</span>
      <div className="min-w-0">
        <div className="text-[10.5px] uppercase tracking-wide text-slate-500">{label}</div>
        <div className="mono truncate text-[15px] font-semibold leading-tight text-slate-50">{value}</div>
        {hint ? <div className="truncate text-[10.5px] text-slate-500">{hint}</div> : null}
      </div>
    </div>
  );
}

function StatusOverview({ status }: { status: DockerStatus }) {
  const info = status.info;
  const mem = info?.memoryTotal ? formatBytes(info.memoryTotal) : "-";
  return (
    <div className="space-y-3" data-testid="docker-status-overview">
      <div className="glass-subtle rounded-2xl p-3.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="inline-flex items-center gap-1.5 rounded-lg border border-sky-400/30 bg-sky-400/10 px-2 py-1 text-xs font-medium text-sky-200" data-testid="docker-version">
            <Container className="size-3.5" />
            Docker {status.version || info?.serverVersion || "unknown"}
          </span>
          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs font-medium",
              status.running
                ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-200"
                : "border-rose-400/30 bg-rose-400/10 text-rose-200",
            )}
            data-testid="docker-engine-badge"
            data-state={status.running ? "running" : "stopped"}
          >
            <span className={cn("size-2 rounded-full", status.running ? "animate-pulse bg-emerald-400" : "bg-rose-400")} />
            {status.running ? "引擎运行中" : "引擎未运行"}
          </span>
          {status.rootless ? (
            <span className="rounded-md border border-violet-400/25 bg-violet-400/10 px-1.5 py-0.5 text-[10.5px] text-violet-200">rootless</span>
          ) : null}
          {info ? (
            <span className="mono hidden truncate text-[11px] text-slate-400 md:inline" data-testid="docker-system-info">
              {info.operatingSystem || "-"} · {info.architecture || "-"} · {info.cpus ?? "-"} vCPU · {mem} · 存储驱动 {info.storageDriver || info.driver || "-"}
            </span>
          ) : null}
        </div>
        {info ? (
          <div className="mono mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[10.5px] text-slate-500 md:hidden" data-testid="docker-system-info-mobile">
            <span>{info.operatingSystem || "-"}</span>
            <span>{info.architecture || "-"}</span>
            <span>{info.cpus ?? "-"} vCPU</span>
            <span>{mem}</span>
            <span>存储驱动 {info.storageDriver || info.driver || "-"}</span>
          </div>
        ) : null}
      </div>
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
        <StatTile
          label="容器"
          value={status.containers.total}
          hint={`运行中 ${status.containers.running} · 已停止 ${status.containers.stopped}`}
          icon={<Container className="size-4" />}
          tone="emerald"
          testId="docker-stat-containers"
        />
        <StatTile label="运行中" value={status.containers.running} hint={`暂停 ${status.containers.paused || 0}`} icon={<Boxes className="size-4" />} tone="sky" testId="docker-stat-running" />
        <StatTile label="镜像" value={status.images} hint="本地镜像数" icon={<Images className="size-4" />} tone="violet" testId="docker-stat-images" />
        <StatTile label="卷" value={status.volumes} hint="数据卷" icon={<Database className="size-4" />} tone="amber" testId="docker-stat-volumes" />
        <StatTile label="网络" value={status.networks} hint="网络数" icon={<Network className="size-4" />} tone="sky" testId="docker-stat-networks" />
      </div>
    </div>
  );
}

/* ------------------------------ 主组件 ------------------------------ */

export function DockerManagerPanel({ hosts: hostsProp, hostId, onNotify, onOpenPluginPanel }: DockerManagerPanelProps) {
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

  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /* ------------------------------ 状态 ------------------------------ */
  const [status, setStatus] = React.useState<DockerStatus | null>(null);
  const [statusLoading, setStatusLoading] = React.useState(false);
  const [statusError, setStatusError] = React.useState<string | null>(null);
  const [lastRefreshed, setLastRefreshed] = React.useState<Date | null>(null);
  const statusSeq = React.useRef(0);

  const loadStatus = React.useCallback(
    async (hid: string, opts: { silent?: boolean } = {}) => {
      if (!hid) return;
      const seq = ++statusSeq.current;
      setStatusLoading(true);
      if (!opts.silent) setStatusError(null);
      try {
        const res = await dockerApi<DockerStatus>(`/status?hostId=${encodeURIComponent(hid)}`);
        if (seq !== statusSeq.current || !mountedRef.current) return;
        setStatus(res);
        setStatusError(res.error || null);
        setLastRefreshed(new Date());
      } catch (err) {
        if (seq !== statusSeq.current || !mountedRef.current) return;
        setStatusError(errMsg(err));
        setStatus(null);
        if (!opts.silent) notify(`获取 Docker 状态失败：${errMsg(err)}`, "error");
      } finally {
        if (seq === statusSeq.current && mountedRef.current) setStatusLoading(false);
      }
    },
    [notify],
  );

  /* ------------------------------ 容器 / 资源数据 ------------------------------ */
  const [tabPref, setTabPref] = useUiPref<string>("panelTabs.docker-manager", "containers");
  const tab: TabKey = ["containers", "images", "networks", "volumes"].includes(tabPref) ? (tabPref as TabKey) : "containers";
  const setTab = React.useCallback((next: TabKey) => setTabPref(next), [setTabPref]);
  const [containers, setContainers] = React.useState<ContainerInfo[]>([]);
  const [containersLoading, setContainersLoading] = React.useState(false);
  const [containersError, setContainersError] = React.useState<string | null>(null);
  const [stats, setStats] = React.useState<ContainerStats[]>([]);
  const [autoRefresh, setAutoRefresh] = React.useState(true);
  const [images, setImages] = React.useState<ImageInfo[]>([]);
  const [imagesLoading, setImagesLoading] = React.useState(false);
  const [imagesError, setImagesError] = React.useState<string | null>(null);
  const [networks, setNetworks] = React.useState<NetworkInfo[]>([]);
  const [networksLoading, setNetworksLoading] = React.useState(false);
  const [networksError, setNetworksError] = React.useState<string | null>(null);
  const [volumes, setVolumes] = React.useState<VolumeInfo[]>([]);
  const [volumesLoading, setVolumesLoading] = React.useState(false);
  const [volumesError, setVolumesError] = React.useState<string | null>(null);
  const containersSeq = React.useRef(0);
  const statsSeq = React.useRef(0);

  const installed = Boolean(status?.installed && status?.running);

  const loadStats = React.useCallback(async (hid: string) => {
    if (!hid) return;
    const seq = ++statsSeq.current;
    try {
      const res = await dockerApi<{ stats: ContainerStats[] }>(`/stats?hostId=${encodeURIComponent(hid)}`);
      if (seq !== statsSeq.current || !mountedRef.current) return;
      setStats(res.stats || []);
    } catch {
      /* stats are best-effort; ignore failures in background refresh */
    }
  }, []);

  const loadContainers = React.useCallback(
    async (hid: string, opts: { silent?: boolean; withStats?: boolean } = {}) => {
      if (!hid) return;
      const seq = ++containersSeq.current;
      setContainersLoading(true);
      if (!opts.silent) setContainersError(null);
      try {
        const res = await dockerApi<{ containers: ContainerInfo[] }>(`/containers?hostId=${encodeURIComponent(hid)}&all=1`);
        if (seq !== containersSeq.current || !mountedRef.current) return;
        setContainers(res.containers || []);
        setContainersError(null);
        if (opts.withStats !== false) void loadStats(hid);
      } catch (err) {
        if (seq !== containersSeq.current || !mountedRef.current) return;
        setContainersError(errMsg(err));
      } finally {
        if (seq === containersSeq.current && mountedRef.current) setContainersLoading(false);
      }
    },
    [loadStats],
  );

  const loadImages = React.useCallback(async (hid: string, opts: { silent?: boolean } = {}) => {
    if (!hid) return;
    setImagesLoading(true);
    if (!opts.silent) setImagesError(null);
    try {
      const res = await dockerApi<{ images: ImageInfo[] }>(`/images?hostId=${encodeURIComponent(hid)}`);
      if (!mountedRef.current) return;
      setImages(res.images || []);
      setImagesError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setImagesError(errMsg(err));
    } finally {
      if (mountedRef.current) setImagesLoading(false);
    }
  }, []);

  const loadNetworks = React.useCallback(async (hid: string, opts: { silent?: boolean } = {}) => {
    if (!hid) return;
    setNetworksLoading(true);
    if (!opts.silent) setNetworksError(null);
    try {
      const res = await dockerApi<{ networks: NetworkInfo[] }>(`/networks?hostId=${encodeURIComponent(hid)}`);
      if (!mountedRef.current) return;
      setNetworks(res.networks || []);
      setNetworksError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setNetworksError(errMsg(err));
    } finally {
      if (mountedRef.current) setNetworksLoading(false);
    }
  }, []);

  const loadVolumes = React.useCallback(async (hid: string, opts: { silent?: boolean } = {}) => {
    if (!hid) return;
    setVolumesLoading(true);
    if (!opts.silent) setVolumesError(null);
    try {
      const res = await dockerApi<{ volumes: VolumeInfo[] }>(`/volumes?hostId=${encodeURIComponent(hid)}`);
      if (!mountedRef.current) return;
      setVolumes(res.volumes || []);
      setVolumesError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setVolumesError(errMsg(err));
    } finally {
      if (mountedRef.current) setVolumesLoading(false);
    }
  }, []);

  const refreshAll = React.useCallback(
    async (hid: string, opts: { silent?: boolean } = {}) => {
      if (!hid) return;
      await loadStatus(hid, opts);
      void loadContainers(hid, opts);
      void loadImages(hid, opts);
      void loadNetworks(hid, opts);
      void loadVolumes(hid, opts);
    },
    [loadStatus, loadContainers, loadImages, loadNetworks, loadVolumes],
  );

  // 切换主机：重置并加载
  React.useEffect(() => {
    if (!activeHostId) return;
    setStatus(null);
    setStatusError(null);
    setLastRefreshed(null);
    setContainers([]);
    setContainersError(null);
    setStats([]);
    setImages([]);
    setImagesError(null);
    setNetworks([]);
    setNetworksError(null);
    setVolumes([]);
    setVolumesError(null);
    void loadStatus(activeHostId);
  }, [activeHostId, loadStatus]);

  // 当状态显示 Docker 可用时加载资源
  const runningKey = status?.running ? "1" : "0";
  React.useEffect(() => {
    if (!activeHostId || runningKey !== "1") return;
    void loadContainers(activeHostId);
    void loadImages(activeHostId);
    void loadNetworks(activeHostId);
    void loadVolumes(activeHostId);
  }, [activeHostId, runningKey, loadContainers, loadImages, loadNetworks, loadVolumes]);

  // 自动刷新 stats（仅当开启且 Docker 运行中）
  React.useEffect(() => {
    if (!activeHostId || !installed || !autoRefresh) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void loadStats(activeHostId);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [activeHostId, installed, autoRefresh, loadStats]);

  const handleRefresh = () => {
    if (!activeHostId) return;
    void refreshAll(activeHostId);
  };

  const handleAfterMutation = React.useCallback(() => {
    if (!activeHostId) return;
    void loadStatus(activeHostId, { silent: true });
    void loadContainers(activeHostId, { silent: true });
    void loadImages(activeHostId, { silent: true });
    void loadNetworks(activeHostId, { silent: true });
    void loadVolumes(activeHostId, { silent: true });
  }, [activeHostId, loadStatus, loadContainers, loadImages, loadNetworks, loadVolumes]);

  const openTab = (key: TabKey) => {
    setTab(key);
    if (!activeHostId || !installed) return;
    if (key === "containers") void loadContainers(activeHostId, { silent: true });
    if (key === "images") void loadImages(activeHostId, { silent: true });
    if (key === "networks") void loadNetworks(activeHostId, { silent: true });
    if (key === "volumes") void loadVolumes(activeHostId, { silent: true });
  };

  const tabCounts: Record<TabKey, number | undefined> = {
    containers: status?.containers.total ?? containers.length,
    images: status?.images ?? images.length,
    networks: status?.networks ?? networks.length,
    volumes: status?.volumes ?? volumes.length,
  };

  return (
    <div
      data-testid="docker-root"
      className="glass-panel relative flex h-full min-h-0 flex-col overflow-hidden rounded-2xl"
    >
      <div className="pointer-events-none absolute inset-x-12 top-0 h-px bg-gradient-to-r from-transparent via-sky-400/80 to-transparent" />

      {/* 顶部 header */}
      <div className="flex shrink-0 flex-col gap-3 border-b border-white/[0.07] px-4 py-4 sm:px-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className="relative flex size-10 shrink-0 items-center justify-center rounded-xl text-sky-300"
            style={{
              background: "linear-gradient(145deg, rgba(36,150,237,0.28), rgba(36,150,237,0.07))",
              boxShadow: "inset 0 0 0 1px rgba(36,150,237,0.35), 0 8px 24px -12px rgba(36,150,237,0.85)",
            }}
          >
            <Container className="size-5" strokeWidth={1.9} />
            <span className="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full bg-sky-400 ring-2 ring-[#0a1020]" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[17px] font-semibold tracking-tight text-slate-50">Docker</h1>
              <span className="mono rounded-md border border-sky-400/25 bg-sky-400/[0.08] px-1.5 py-px text-[10px] font-medium text-sky-200">
                native plugin
              </span>
            </div>
            <p className="mt-0.5 truncate text-xs text-slate-400">
              Docker 容器 / 镜像 / 网络 / 卷 可视化管理与实时资源
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <HostCombobox hosts={hosts} value={activeHostId} onChange={setActiveHostId} loading={hostsLoading} />
          <label
            className="glass-subtle inline-flex h-10 cursor-pointer items-center gap-2 rounded-xl px-2.5 text-[11px] text-slate-300"
            title="每 4 秒自动刷新容器资源统计（CPU / 内存 / 网络）"
          >
            <Switch
              checked={autoRefresh}
              onCheckedChange={setAutoRefresh}
              aria-label="自动刷新资源统计"
              data-testid="docker-auto-refresh"
            />
            <span className="hidden sm:inline">自动刷新</span>
          </label>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-10 shrink-0"
            data-testid="btn-docker-refresh"
            disabled={!activeHostId || statusLoading}
            onClick={handleRefresh}
            title="刷新 Docker 状态与资源列表"
            aria-label="刷新 Docker 状态"
          >
            <RefreshCw className={cn("size-3.5", statusLoading && "animate-spin")} />
            <span className="hidden sm:inline">刷新</span>
          </Button>
          <span className="mono hidden shrink-0 whitespace-nowrap text-[10.5px] text-slate-500 lg:inline" data-testid="docker-last-refreshed" title="最近刷新时间">
            {lastRefreshed ? `最近刷新 ${formatClock(lastRefreshed)}` : "尚未刷新"}
          </span>
        </div>
      </div>

      {/* 主体（内部滚动） */}
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
        {hostsLoading && hosts.length === 0 ? (
          <div className="flex h-full min-h-[260px] items-center justify-center gap-2 text-sm text-slate-400">
            <Loader2 className="size-4 animate-spin text-sky-300" />
            正在加载主机列表…
          </div>
        ) : hosts.length === 0 ? (
          <div className="glass-subtle flex min-h-[260px] flex-col items-center justify-center gap-2 rounded-2xl text-center" data-testid="docker-no-hosts">
            <Server className="size-8 text-slate-600" />
            <div className="text-sm font-medium text-slate-200">还没有可管理的主机</div>
            <div className="max-w-sm text-xs text-slate-500">请先在「主机」页面添加一台 SSH 主机，再回到这里管理 Docker。</div>
          </div>
        ) : !activeHostId ? (
          <div className="glass-subtle flex min-h-[260px] flex-col items-center justify-center gap-2 rounded-2xl text-center">
            <Container className="size-8 text-slate-600" />
            <div className="text-sm font-medium text-slate-200">请选择目标主机</div>
            <div className="text-xs text-slate-500">在右上角选择要管理 Docker 的主机。</div>
          </div>
        ) : statusLoading && !status ? (
          <div className="glass-subtle flex min-h-[280px] flex-col items-center justify-center gap-3 rounded-2xl text-slate-400" data-testid="docker-loading">
            <div className="relative flex size-12 items-center justify-center">
              <span className="absolute inset-0 animate-ping rounded-full bg-sky-400/15" />
              <Loader2 className="size-6 animate-spin text-sky-300" />
            </div>
            <span className="text-sm">正在连接 {activeHostName || "目标主机"} 并检测 Docker 状态…</span>
          </div>
        ) : statusError && !status ? (
          <div className="glass-subtle flex min-h-[280px] flex-col items-center justify-center gap-3 rounded-2xl px-4 text-center" data-testid="docker-status-error">
            <span className="flex size-12 items-center justify-center rounded-2xl bg-rose-500/15 text-rose-300 ring-1 ring-inset ring-rose-400/30">
              <AlertTriangle className="size-6" />
            </span>
            <div className="text-sm font-medium text-rose-100">无法获取 Docker 状态</div>
            <div className="max-w-md break-all text-xs text-rose-200/80">{statusError}</div>
            <Button type="button" size="sm" variant="secondary" onClick={() => void loadStatus(activeHostId)}>
              <RefreshCw className="size-3.5" />
              重试
            </Button>
          </div>
        ) : status && !status.installed ? (
          <UnavailableState
            installed={false}
            error={status.error || statusError || undefined}
            hostName={activeHostName}
            onRetry={() => void loadStatus(activeHostId)}
            onOpenSoftware={onOpenPluginPanel ? () => onOpenPluginPanel("software", "software") : undefined}
          />
        ) : status && !status.running ? (
          <UnavailableState
            installed
            error={status.error || statusError || undefined}
            hostName={activeHostName}
            onRetry={() => void loadStatus(activeHostId)}
          />
        ) : status ? (
          <div className="space-y-4">
            <StatusOverview status={status} />

            {/* 二级 Tabs */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                className="glass-subtle inline-flex flex-wrap items-center gap-1 rounded-2xl p-1"
                role="tablist"
                aria-label="Docker 管理分区"
                data-testid="docker-tabs"
              >
                {TABS.map((t) => {
                  const Icon = t.icon;
                  const active = tab === t.key;
                  const count = tabCounts[t.key];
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
                          ? "bg-gradient-to-r from-sky-400/25 to-cyan-400/15 text-sky-100 shadow-[inset_0_0_0_1px_rgba(36,150,237,0.45),0_0_20px_-8px_rgba(36,150,237,0.85)]"
                          : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200",
                      )}
                    >
                      <Icon className={cn("size-3.5", active && "text-sky-300")} />
                      {t.label}
                      {typeof count === "number" ? (
                        <span className="mono rounded-full bg-white/[0.07] px-1.5 py-px text-[10px] text-slate-300">{count}</span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
              {tab === "containers" ? (
                <span className="mono hidden items-center gap-1.5 text-[10.5px] text-slate-500 sm:inline-flex">
                  <Terminal className="size-3" />
                  只读展示全部容器 · 请勿误操作非本面板创建的容器
                </span>
              ) : null}
            </div>

            <div role="tabpanel">
              {tab === "containers" ? (
                <ContainersTab
                  key={`containers-${activeHostId}`}
                  hostId={activeHostId}
                  hostName={activeHostName}
                  containers={containers}
                  stats={stats}
                  loading={containersLoading}
                  error={containersError}
                  images={images}
                  networks={networks}
                  onRefresh={() => {
                    void loadContainers(activeHostId);
                    void loadStatus(activeHostId, { silent: true });
                  }}
                  onNotify={notify}
                  onChanged={handleAfterMutation}
                />
              ) : null}
              {tab === "images" ? (
                <ImagesTab
                  key={`images-${activeHostId}`}
                  hostId={activeHostId}
                  images={images}
                  loading={imagesLoading}
                  error={imagesError}
                  containers={containers}
                  networks={networks}
                  onRefresh={() => {
                    void loadImages(activeHostId);
                    void loadStatus(activeHostId, { silent: true });
                  }}
                  onNotify={notify}
                  onChanged={handleAfterMutation}
                />
              ) : null}
              {tab === "networks" ? (
                <NetworksTab
                  key={`networks-${activeHostId}`}
                  hostId={activeHostId}
                  networks={networks}
                  loading={networksLoading}
                  error={networksError}
                  onRefresh={() => {
                    void loadNetworks(activeHostId);
                    void loadStatus(activeHostId, { silent: true });
                  }}
                  onNotify={notify}
                  onChanged={handleAfterMutation}
                />
              ) : null}
              {tab === "volumes" ? (
                <VolumesTab
                  key={`volumes-${activeHostId}`}
                  hostId={activeHostId}
                  volumes={volumes}
                  loading={volumesLoading}
                  error={volumesError}
                  onRefresh={() => {
                    void loadVolumes(activeHostId);
                    void loadStatus(activeHostId, { silent: true });
                  }}
                  onNotify={notify}
                  onChanged={handleAfterMutation}
                />
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {/* 窄屏底部快捷：「运行容器」 */}
      {installed && tab === "containers" && status ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-white/[0.06] px-4 py-2 sm:hidden">
          <span className="truncate text-[10.5px] text-slate-500">
            {activeHostName || ""} · {containers.length} 个容器
          </span>
        </div>
      ) : null}
    </div>
  );
}

export default DockerManagerPanel;
