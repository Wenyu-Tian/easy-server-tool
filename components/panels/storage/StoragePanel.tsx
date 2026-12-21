"use client";

import * as React from "react";
import { useUiPref } from "@/lib/ui-prefs";
import {
  AlertCircle,
  ArrowLeftRight,
  CalendarClock,
  CheckCircle2,
  Cloud,
  CloudCog,
  CloudOff,
  FolderOpen,
  HardDrive,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  ShieldCheck,
  Trash2,
  WifiOff,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EmptyState } from "@/components/ui/empty-state";
import { Spinner } from "@/components/ui/spinner";
import { api, errorMessage } from "@/lib/api";
import { cn, formatDateTime, formatRelativeTime } from "@/lib/utils";
import type { HostPublic } from "@/lib/types";
import {
  providerLabel,
  type StorageConnectionPublic,
  type StorageTestResult,
  type TransferJob,
} from "@/lib/storage/types";
import { ConnectionDialog } from "./ConnectionDialog";
import { StorageBrowser } from "./StorageBrowser";
import { TransferPanel } from "./TransferPanel";
import { BackupsPanel } from "./BackupsPanel";
import { StorageConfirmDialog, notifyErrorWithRetry, useNotify, type NotifyFn } from "./common-ui";
import { providerColor, providerIcon } from "./ui-utils";

export interface StoragePanelProps {
  hosts?: HostPublic[];
  hostId?: string;
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

type TabKey = "browse" | "transfer" | "backups" | "connections";

const TABS: { key: TabKey; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { key: "browse", label: "浏览", icon: FolderOpen },
  { key: "transfer", label: "传输", icon: ArrowLeftRight },
  { key: "backups", label: "定时备份", icon: CalendarClock },
  { key: "connections", label: "连接", icon: Settings2 },
];

function StatusDot({ status, withPulse = false }: { status: StorageConnectionPublic["lastStatus"]; withPulse?: boolean }) {
  const cls =
    status === "online"
      ? "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]"
      : status === "offline"
        ? "bg-rose-400 shadow-[0_0_8px_rgba(251,113,133,0.75)]"
        : "bg-slate-500";
  return <span className={cn("status-dot", cls)} data-static={withPulse ? undefined : "true"} aria-hidden="true" />;
}

function statusLabel(status: StorageConnectionPublic["lastStatus"]): string {
  if (status === "online") return "在线";
  if (status === "offline") return "离线";
  return "未测试";
}

export function StoragePanel(props: StoragePanelProps = {}) {
  const { onNotify } = props;
  const notify = useNotify(onNotify);

  const [connections, setConnections] = React.useState<StorageConnectionPublic[]>([]);
  const [loadingConnections, setLoadingConnections] = React.useState(true);
  const [connectionsError, setConnectionsError] = React.useState<string | null>(null);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [search, setSearch] = React.useState("");
  const [tabPref, setTabPref] = useUiPref<string>("panelTabs.storage", "browse");
  const tab: TabKey = ["browse", "transfer", "backups", "connections"].includes(tabPref) ? (tabPref as TabKey) : "browse";
  const setTab = React.useCallback((next: TabKey) => setTabPref(next), [setTabPref]);
  const [hosts, setHosts] = React.useState<HostPublic[]>(props.hosts || []);
  const [hostsLoading, setHostsLoading] = React.useState(!props.hosts);

  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<StorageConnectionPublic | null>(null);
  const [testingId, setTestingId] = React.useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<StorageConnectionPublic | null>(null);
  const [deleting, setDeleting] = React.useState(false);
  const [jobsTick, setJobsTick] = React.useState(0);

  const mountedRef = React.useRef(true);
  const selectedIdRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  /* ---------------------------- 数据加载 ---------------------------- */

  const fetchConnections = React.useCallback(async (silent = false) => {
    if (!silent) setLoadingConnections(true);
    try {
      const res = await api<{ connections: StorageConnectionPublic[] }>("/api/storage/connections");
      if (!mountedRef.current) return;
      const list = Array.isArray(res.connections) ? res.connections : [];
      setConnections(list);
      setConnectionsError(null);
      setSelectedId((cur) => {
        if (cur && list.some((c) => c.id === cur)) return cur;
        return list[0]?.id ?? null;
      });
    } catch (err) {
      if (mountedRef.current) setConnectionsError(errorMessage(err));
    } finally {
      if (mountedRef.current && !silent) setLoadingConnections(false);
    }
  }, []);

  const fetchHosts = React.useCallback(async () => {
    try {
      const res = await api<{ hosts: HostPublic[] }>("/api/hosts");
      if (!mountedRef.current) return;
      setHosts(Array.isArray(res.hosts) ? res.hosts : []);
    } catch {
      /* 主机列表失败不阻塞网盘浏览 */
    } finally {
      if (mountedRef.current) setHostsLoading(false);
    }
  }, []);

  React.useEffect(() => {
    mountedRef.current = true;
    void fetchConnections(false);
    if (!props.hosts) void fetchHosts();
    return () => {
      mountedRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  React.useEffect(() => {
    if (props.hosts) {
      setHosts(props.hosts);
      setHostsLoading(false);
    }
  }, [props.hosts]);

  // 从传输 / 备份切换到浏览时刷新连接状态（可能已变化）
  const refreshStatuses = React.useCallback(async () => {
    try {
      const res = await api<{ connections: StorageConnectionPublic[] }>("/api/storage/connections");
      if (!mountedRef.current) return;
      setConnections(Array.isArray(res.connections) ? res.connections : []);
    } catch {
      /* ignore */
    }
  }, []);

  const patchConnection = React.useCallback((id: string, patch: Partial<StorageConnectionPublic>) => {
    setConnections((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  }, []);

  /* ---------------------------- 连接操作 ---------------------------- */

  const handleSaved = (saved: StorageConnectionPublic, mode: "create" | "edit") => {
    setConnections((prev) => {
      const exists = prev.some((c) => c.id === saved.id);
      const next = exists ? prev.map((c) => (c.id === saved.id ? saved : c)) : [...prev, saved];
      return next.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    });
    setSelectedId(saved.id);
    if (mode === "create") setTab("browse");
  };

  const handleTest = async (conn: StorageConnectionPublic) => {
    if (testingId) return;
    setTestingId(conn.id);
    try {
      const res = await api<StorageTestResult & { connection?: StorageConnectionPublic }>(
        `/api/storage/connections/${encodeURIComponent(conn.id)}/test`,
        { method: "POST" },
      );
      if (res.connection) patchConnection(conn.id, res.connection);
      else patchConnection(conn.id, { lastStatus: res.ok ? "online" : "offline", lastCheckedAt: new Date().toISOString(), lastError: res.ok ? undefined : res.error });
      if (res.ok) {
        notify(
          `连接「${conn.name}」正常 · ${res.latencyMs} ms${res.buckets?.length ? ` · ${res.buckets.length} 个 Bucket` : ""}`,
          "success",
        );
      } else {
        notifyErrorWithRetry(onNotify, `连接「${conn.name}」测试失败：${res.error || "未知错误"}`, () => void handleTest(conn));
      }
      return res;
    } catch (err) {
      notifyErrorWithRetry(onNotify, `测试连接失败：${errorMessage(err)}`, () => void handleTest(conn));
      return null;
    } finally {
      if (mountedRef.current) setTestingId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    const target = deleteTarget;
    setDeleting(true);
    try {
      await api(`/api/storage/connections/${encodeURIComponent(target.id)}`, { method: "DELETE" });
      setConnections((prev) => {
        const next = prev.filter((c) => c.id !== target.id);
        if (selectedIdRef.current === target.id) {
          setSelectedId(next[0]?.id ?? null);
        }
        return next;
      });
      setDeleteTarget(null);
      notify(`已删除连接「${target.name}」`, "success");
    } catch (err) {
      notifyErrorWithRetry(onNotify, errorMessage(err), () => void confirmDelete());
    } finally {
      setDeleting(false);
    }
  };

  const openCreate = () => {
    setEditing(null);
    setDialogOpen(true);
  };

  const openEdit = (conn: StorageConnectionPublic) => {
    setEditing(conn);
    setDialogOpen(true);
  };

  const handleJobsChange = React.useCallback((jobs: TransferJob[]) => {
    // 任务状态变化时适度触发备份列表刷新（仅当有备份任务在跑于新完成后）
    if (jobs.some((j) => j.type === "backup" && (j.status === "success" || j.status === "failed"))) {
      setJobsTick((n) => n + 1);
    }
  }, []);

  /* ---------------------------- 派生数据 ---------------------------- */

  const filtered = React.useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return connections;
    return connections.filter((c) =>
      [c.name, c.provider, providerLabel(c.provider), c.endpoint, c.bucket, c.notes].some((v) => String(v || "").toLowerCase().includes(q)),
    );
  }, [connections, search]);

  const selected = React.useMemo(() => connections.find((c) => c.id === selectedId) || null, [connections, selectedId]);
  const onlineCount = connections.filter((c) => c.lastStatus === "online").length;
  const SelectedIcon = selected ? providerIcon(selected.provider) : Cloud;

  /* ---------------------------- 渲染 ---------------------------- */

  return (
    <div
      className="glass-panel relative flex h-full min-h-[440px] flex-col overflow-hidden rounded-2xl lg:flex-row"
      data-testid="storage-root"
    >
      {/* 顶部光带 */}
      <div className="pointer-events-none absolute inset-x-10 top-0 z-20 h-px bg-gradient-to-r from-transparent via-cyan-400/70 to-transparent" />

      {/* 左栏：连接列表 */}
      <aside
        className="flex shrink-0 flex-col border-b border-white/[0.07] bg-[#080d1b]/60 lg:w-[248px] lg:border-b-0 lg:border-r xl:w-[268px]"
        data-testid="storage-sidebar"
      >
        <div className="flex items-center gap-2 px-3.5 pb-2.5 pt-3.5">
          <span className="icon-tile size-8 shrink-0">
            <Cloud className="size-4 text-cyan-300" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-sm font-semibold leading-tight text-slate-100">网盘 / 对象存储</div>
            <div className="mt-0.5 flex items-center gap-1.5 text-[11px] leading-none text-slate-500">
              <span className="inline-block size-1.5 rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.9)]" />
              <span className="truncate">
                {connections.length} 个连接 · {onlineCount} 在线
              </span>
            </div>
          </div>
          <Button
            size="icon-sm"
            className="size-8 shrink-0"
            onClick={openCreate}
            aria-label="新建对象存储连接"
            title="新建连接"
            data-testid="btn-add-storage"
          >
            <Plus className="size-4" />
          </Button>
        </div>

        <div className="px-3.5 pb-2.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索连接 / Bucket / 端点…"
              aria-label="搜索连接"
              data-testid="storage-search"
              className="h-8 pl-8 pr-7 text-xs"
            />
            {search ? (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setSearch("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-500 hover:bg-white/10 hover:text-slate-200"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
        </div>

        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-2 pb-2 lg:max-h-none" data-testid="storage-connection-list">
          {loadingConnections ? (
            <div className="space-y-1.5 px-1.5 py-1" data-testid="storage-connections-loading">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="flex items-center gap-2.5 rounded-xl px-2 py-2">
                  <div className="skeleton size-8 rounded-lg" />
                  <div className="flex-1 space-y-1.5">
                    <div className="skeleton h-3 w-24 rounded" />
                    <div className="skeleton h-2.5 w-32 rounded" />
                  </div>
                </div>
              ))}
            </div>
          ) : connectionsError ? (
            <div className="mx-1 mt-2 rounded-xl border border-rose-400/25 bg-rose-500/[0.08] px-3 py-3 text-xs text-rose-200" role="alert">
              <div className="flex items-center gap-1.5 font-medium text-rose-100">
                <AlertCircle className="size-3.5" />
                读取连接失败
              </div>
              <div className="mt-1 break-words text-rose-200/80">{connectionsError}</div>
              <Button size="sm" variant="secondary" className="mt-2 h-7" onClick={() => void fetchConnections(false)}>
                <RotateCcw className="size-3.5" />
                重试
              </Button>
            </div>
          ) : connections.length === 0 ? (
            <div className="px-2 py-4 text-center text-[11.5px] leading-relaxed text-slate-500" data-testid="storage-sidebar-empty">
              还没有连接。
              <br />
              点击右上角 <Plus className="inline size-3 align-[-2px] text-cyan-300" /> 新建 S3 兼容存储连接。
            </div>
          ) : filtered.length === 0 ? (
            <div className="px-2 py-4 text-center text-[11.5px] text-slate-500">
              没有匹配「{search}」的连接
              <button type="button" className="ml-1 text-cyan-300 hover:underline" onClick={() => setSearch("")}>
                清除
              </button>
            </div>
          ) : (
            <ul className="space-y-0.5" role="listbox" aria-label="对象存储连接">
              {filtered.map((conn) => {
                const Icon = providerIcon(conn.provider);
                const active = conn.id === selectedId;
                const color = conn.color || providerColor(conn.provider);
                return (
                  <li key={conn.id} role="option" aria-selected={active}>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedId(conn.id);
                        if (tab === "connections") setTab("browse");
                      }}
                      data-testid={`storage-connection-item-${conn.id}`}
                      data-active={active ? "true" : "false"}
                      className={cn(
                        "group relative flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition-all duration-200",
                        active
                          ? "bg-gradient-to-r from-cyan-400/[0.13] to-violet-400/[0.07] shadow-[inset_0_0_0_1px_rgba(34,211,238,0.30)]"
                          : "hover:bg-white/[0.05]",
                      )}
                    >
                      {active ? (
                        <span className="absolute inset-y-2 left-0 w-[2.5px] rounded-full bg-gradient-to-b from-cyan-300 to-violet-400 shadow-[0_0_8px_rgba(34,211,238,0.9)]" />
                      ) : null}
                      <span
                        className="flex size-8 shrink-0 items-center justify-center rounded-lg transition-transform group-hover:scale-105"
                        style={{ color, backgroundColor: `${color}1a`, boxShadow: `inset 0 0 0 1px ${color}30, 0 0 16px -8px ${color}` }}
                      >
                        <Icon className="size-4" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className={cn("flex items-center gap-1.5 text-[13px] font-medium leading-tight", active ? "text-cyan-50" : "text-slate-200")}>
                          <span className="truncate">{conn.name}</span>
                        </span>
                        <span className="mt-0.5 flex items-center gap-1.5 text-[10.5px] leading-tight text-slate-500">
                          <span className="truncate">{providerLabel(conn.provider)}</span>
                          {conn.bucket ? (
                            <>
                              <span className="text-slate-700">·</span>
                              <span className="mono truncate">{conn.bucket}</span>
                            </>
                          ) : null}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center" title={`${statusLabel(conn.lastStatus)}${conn.lastCheckedAt ? ` · ${formatRelativeTime(conn.lastCheckedAt)}` : ""}`}>
                        <StatusDot status={conn.lastStatus} withPulse={conn.lastStatus === "online"} />
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="hidden shrink-0 items-center gap-1.5 border-t border-white/[0.06] px-3.5 py-2.5 text-[10.5px] text-slate-500 lg:flex">
          <ShieldCheck className="size-3 text-emerald-400/80" />
          <span>凭据 AES-256-GCM 加密存储于服务端</span>
        </div>
      </aside>

      {/* 右侧主区域 */}
      <section className="flex min-h-0 min-w-0 flex-1 flex-col">
        {loadingConnections ? (
          <div className="flex flex-1 items-center justify-center">
            <Spinner label="正在加载对象存储连接…" />
          </div>
        ) : connectionsError && connections.length === 0 ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <EmptyState
              icon={<CloudOff className="size-8" />}
              title="无法加载对象存储连接"
              description={connectionsError}
              action={
                <Button onClick={() => void fetchConnections(false)} className="gap-1.5">
                  <RotateCcw className="size-4" />
                  重试
                </Button>
              }
            />
          </div>
        ) : !selected ? (
          <div className="flex flex-1 flex-col" data-testid="storage-empty-state">
            <div className="flex flex-1 items-center justify-center p-6">
              <EmptyState
                icon={<CloudCog className="size-8" />}
                title={connections.length === 0 ? "还没有对象存储连接" : "选择一个连接开始管理对象"}
                description={
                  connections.length === 0
                    ? "连接 AWS S3、Cloudflare R2、MinIO、阿里云 OSS、腾讯云 COS 或任意 S3 兼容端点，即可浏览上传文件、生成分享链接，并在远程主机与对象存储之间互传、定时备份。"
                    : "从左侧选择一个连接，或新建一个 S3 兼容存储连接。"
                }
                action={
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button onClick={openCreate} className="gap-1.5" data-testid="btn-add-storage-empty">
                      <Plus className="size-4" />
                      新建连接
                    </Button>
                    {connections.length > 0 ? (
                      <Button variant="secondary" onClick={() => setSelectedId(connections[0].id)} className="gap-1.5">
                        <FolderOpen className="size-4" />
                        打开「{connections[0].name}」
                      </Button>
                    ) : null}
                  </div>
                }
              >
                {connections.length === 0 ? (
                  <div className="mt-7 grid max-w-lg grid-cols-2 gap-2 text-left sm:grid-cols-3">
                    {[
                      { icon: FolderOpen, title: "浏览与上传", desc: "目录浏览、拖拽上传、分享链接" },
                      { icon: ArrowLeftRight, title: "远程互传", desc: "SSH 主机 ↔ 对象存储流式传输" },
                      { icon: CalendarClock, title: "定时备份", desc: "按间隔自动备份远程目录" },
                    ].map((f) => {
                      const Icon = f.icon;
                      return (
                        <div key={f.title} className="glass-subtle rounded-xl px-3 py-2.5">
                          <div className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
                            <Icon className="size-3.5 text-cyan-300" />
                            {f.title}
                          </div>
                          <div className="mt-1 text-[11px] leading-relaxed text-slate-500">{f.desc}</div>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </EmptyState>
            </div>
          </div>
        ) : (
          <>
            {/* 连接头部 */}
            <header className="relative z-10 shrink-0 border-b border-white/[0.07] bg-[#0a0f1e]/60 px-3 pb-0 pt-3 sm:px-4">
              <div className="flex flex-wrap items-center gap-2.5">
                <span
                  className="flex size-9 shrink-0 items-center justify-center rounded-xl"
                  style={{
                    color: selected.color || providerColor(selected.provider),
                    backgroundColor: `${selected.color || providerColor(selected.provider)}1a`,
                    boxShadow: `inset 0 0 0 1px ${selected.color || providerColor(selected.provider)}35, 0 0 22px -10px ${selected.color || providerColor(selected.provider)}`,
                  }}
                >
                  <SelectedIcon className="size-[18px]" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <h2 className="truncate text-[15px] font-semibold leading-tight text-slate-50">{selected.name}</h2>
                    <Badge variant="secondary" className="hidden text-[10px] sm:inline-flex">
                      {providerLabel(selected.provider)}
                    </Badge>
                    <Badge
                      variant={selected.lastStatus === "online" ? "success" : selected.lastStatus === "offline" ? "destructive" : "secondary"}
                      className="gap-1 text-[10.5px]"
                      data-testid="storage-connection-status"
                      title={selected.lastError || (selected.lastCheckedAt ? `上次检测：${formatDateTime(selected.lastCheckedAt)}` : "尚未测试连接")}
                    >
                      <StatusDot status={selected.lastStatus} />
                      {statusLabel(selected.lastStatus)}
                    </Badge>
                  </div>
                  <div className="mt-0.5 flex items-center gap-1.5 text-[11px] leading-tight text-slate-500">
                    <span className="mono truncate" title={selected.endpoint || "（AWS 默认端点）"}>
                      {selected.endpoint || `https://s3.${selected.region}.amazonaws.com`}
                    </span>
                    <span className="hidden text-slate-700 sm:inline">·</span>
                    <span className="mono hidden shrink-0 sm:inline">{selected.region}</span>
                    {selected.forcePathStyle ? (
                      <span className="hidden shrink-0 rounded border border-white/[0.08] bg-white/[0.03] px-1 text-[9.5px] text-slate-400 md:inline">
                        path-style
                      </span>
                    ) : null}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    variant="secondary"
                    size="sm"
                    className="h-8"
                    onClick={() => void handleTest(selected)}
                    disabled={testingId === selected.id}
                    aria-label="测试连接"
                    title="测试连接"
                    data-testid="btn-test-connection"
                  >
                    {testingId === selected.id ? <RefreshCw className="size-3.5 animate-spin" /> : <PlugZap className="size-3.5 text-cyan-300" />}
                    <span className="hidden sm:inline">{testingId === selected.id ? "测试中…" : "测试连接"}</span>
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    className="h-8"
                    onClick={() => openEdit(selected)}
                    aria-label="编辑连接"
                    title="编辑连接"
                    data-testid="btn-edit-connection"
                  >
                    <Pencil className="size-3.5" />
                    <span className="hidden sm:inline">编辑</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="size-8 text-slate-400 hover:bg-rose-500/15 hover:text-rose-200"
                    onClick={() => setDeleteTarget(selected)}
                    aria-label="删除连接"
                    title="删除连接"
                    data-testid="btn-delete-connection"
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </div>

              {selected.lastStatus === "offline" && selected.lastError ? (
                <div className="mt-2 flex items-center gap-2 rounded-lg border border-rose-400/20 bg-rose-500/[0.07] px-2.5 py-1.5 text-[11px] text-rose-200" role="status">
                  <WifiOff className="size-3.5 shrink-0 text-rose-300" />
                  <span className="min-w-0 flex-1 truncate" title={selected.lastError}>
                    最近一次测试失败：{selected.lastError}
                  </span>
                  <button type="button" className="shrink-0 text-rose-100 underline-offset-2 hover:underline" onClick={() => void handleTest(selected)}>
                    重试
                  </button>
                </div>
              ) : null}

              {/* 二级 Tabs */}
              <nav className="mt-3 flex items-center gap-0.5 overflow-x-auto scrollbar-thin" aria-label="网盘功能" data-testid="storage-tabs">
                {TABS.map((t) => {
                  const Icon = t.icon;
                  const active = tab === t.key;
                  return (
                    <button
                      key={t.key}
                      type="button"
                      onClick={() => {
                        setTab(t.key);
                        if (t.key !== "browse") void refreshStatuses();
                        if (t.key === "backups") setJobsTick((n) => n + 1);
                      }}
                      data-testid={`storage-tab-${t.key}`}
                      data-active={active ? "true" : "false"}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "relative inline-flex shrink-0 items-center gap-1.5 rounded-t-lg px-3 py-2 text-[12.5px] font-medium transition-colors",
                        active ? "text-cyan-100" : "text-slate-400 hover:bg-white/[0.04] hover:text-slate-200",
                      )}
                    >
                      <Icon className={cn("size-3.5", active ? "text-cyan-300" : "text-slate-500")} />
                      {t.label}
                      {active ? (
                        <span className="absolute inset-x-2 -bottom-px h-[2px] rounded-full bg-gradient-to-r from-cyan-400 via-sky-400 to-violet-400 shadow-[0_0_10px_rgba(34,211,238,0.9)]" />
                      ) : null}
                    </button>
                  );
                })}
                <span className="ml-auto hidden shrink-0 items-center gap-1.5 pb-1.5 text-[10.5px] text-slate-500 xl:flex">
                  {selected.bucket ? (
                    <>
                      <HardDrive className="size-3" />
                      <span className="mono">{selected.bucket}</span>
                    </>
                  ) : (
                    <span className="text-amber-300/80">未设置默认 Bucket</span>
                  )}
                </span>
              </nav>
            </header>

            {/* Tab 内容 */}
            {tab === "browse" ? (
              <StorageBrowser
                key={selected.id}
                connection={selected}
                notify={notify}
                onNotify={onNotify}
                onConnectionPatch={(patch) => patchConnection(selected.id, patch)}
              />
            ) : null}

            {tab === "transfer" ? (
              <TransferPanel
                connections={connections}
                hosts={hosts}
                selectedConnectionId={selected.id}
                notify={notify}
                onJobsChange={handleJobsChange}
              />
            ) : null}

            {tab === "backups" ? (
              <BackupsPanel
                connections={connections}
                hosts={hosts}
                selectedConnectionId={selected.id}
                notify={notify}
                onNotify={onNotify}
                onChanged={() => setJobsTick((n) => n + 1)}
              />
            ) : null}

            {tab === "connections" ? (
              <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-4" data-testid="storage-connections-tab">
                {hostsLoading ? null : null}
                {connections.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<CloudCog className="size-6" />}
                    title="还没有连接"
                    action={
                      <Button size="sm" onClick={openCreate} className="gap-1.5">
                        <Plus className="size-3.5" />
                        新建连接
                      </Button>
                    }
                  />
                ) : (
                  <div className="grid grid-cols-1 gap-2.5 xl:grid-cols-2" data-testid="storage-connections-grid">
                    {connections.map((conn) => {
                      const Icon = providerIcon(conn.provider);
                      const color = conn.color || providerColor(conn.provider);
                      const isSelected = conn.id === selectedId;
                      return (
                        <div
                          key={conn.id}
                          data-testid={`storage-connection-card-${conn.id}`}
                          className={cn(
                            "glass-subtle rounded-2xl px-4 py-3.5 transition-all",
                            isSelected ? "border-cyan-400/30 shadow-[0_0_28px_-18px_rgba(34,211,238,0.9)]" : "hover:border-[rgba(148,178,255,0.2)]",
                          )}
                        >
                          <div className="flex items-start gap-3">
                            <span
                              className="flex size-10 shrink-0 items-center justify-center rounded-xl"
                              style={{ color, backgroundColor: `${color}1a`, boxShadow: `inset 0 0 0 1px ${color}35` }}
                            >
                              <Icon className="size-5" />
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="truncate text-[13.5px] font-semibold text-slate-100">{conn.name}</span>
                                <Badge variant="secondary" className="text-[10px]">
                                  {providerLabel(conn.provider)}
                                </Badge>
                                <Badge
                                  variant={conn.lastStatus === "online" ? "success" : conn.lastStatus === "offline" ? "destructive" : "secondary"}
                                  className="gap-1 text-[10.5px]"
                                >
                                  <StatusDot status={conn.lastStatus} />
                                  {statusLabel(conn.lastStatus)}
                                </Badge>
                              </div>
                              <div className="mono mt-1 truncate text-[11px] text-slate-400" title={conn.endpoint}>
                                {conn.endpoint || `https://s3.${conn.region}.amazonaws.com`}
                                <span className="text-slate-600"> · {conn.region}</span>
                              </div>
                              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500">
                                <span>
                                  Bucket：<span className="mono text-slate-300">{conn.bucket || "未设置"}</span>
                                </span>
                                <span>
                                  前缀：<span className="mono text-slate-300">{conn.prefix ? `${conn.prefix}/` : "—"}</span>
                                </span>
                                <span>
                                  Path Style：<span className="text-slate-300">{conn.forcePathStyle ? "开" : "关"}</span>
                                </span>
                                <span>
                                  Access Key：<span className="mono text-slate-300">{conn.accessKeyId || "—"}</span>
                                </span>
                              </div>
                              {conn.notes ? <p className="mt-1.5 line-clamp-2 text-[11px] leading-relaxed text-slate-500">{conn.notes}</p> : null}
                              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 text-[10.5px] text-slate-500">
                                <span>
                                  最近测试：
                                  {conn.lastCheckedAt ? (
                                    <span title={formatDateTime(conn.lastCheckedAt)} className="text-slate-400">
                                      {formatRelativeTime(conn.lastCheckedAt)}
                                    </span>
                                  ) : (
                                    "从未"
                                  )}
                                </span>
                                <span className="inline-flex items-center gap-1 text-emerald-400/80">
                                  <ShieldCheck className="size-3" />
                                  Secret 已加密{conn.hasSecret ? "" : "（未设置）"}
                                </span>
                              </div>
                            </div>
                          </div>
                          <div className="mt-3 flex flex-wrap items-center justify-end gap-1.5 border-t border-white/[0.05] pt-2.5">
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs"
                              onClick={() => {
                                setSelectedId(conn.id);
                                setTab("browse");
                              }}
                              data-testid={`storage-connection-open-${conn.id}`}
                            >
                              <FolderOpen className="size-3.5" />
                              浏览文件
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs"
                              onClick={() => void handleTest(conn)}
                              disabled={testingId === conn.id}
                              data-testid={`storage-connection-test-${conn.id}`}
                            >
                              {testingId === conn.id ? <RefreshCw className="size-3.5 animate-spin" /> : <PlugZap className="size-3.5" />}
                              测试
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs"
                              onClick={() => openEdit(conn)}
                              data-testid={`storage-connection-edit-${conn.id}`}
                            >
                              <Pencil className="size-3.5" />
                              编辑
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs text-rose-300 hover:bg-rose-500/15 hover:text-rose-200"
                              onClick={() => setDeleteTarget(conn)}
                              data-testid={`storage-connection-delete-${conn.id}`}
                            >
                              <Trash2 className="size-3.5" />
                              删除
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : null}
          </>
        )}
      </section>

      {/* 新建 / 编辑连接对话框 */}
      <ConnectionDialog open={dialogOpen} onOpenChange={setDialogOpen} connection={editing} onSaved={handleSaved} />

      {/* 删除连接确认 */}
      <StorageConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(o) => {
          if (!o && !deleting) setDeleteTarget(null);
        }}
        title="删除对象存储连接"
        description={
          <>
            确定要删除连接 <span className="font-semibold text-slate-100">「{deleteTarget?.name}」</span> 吗？已保存的加密凭据将被永久移除；对象存储中的文件不会被删除，但关联的定时备份任务将无法再执行。
          </>
        }
        confirmText={deleting ? "删除中…" : "删除连接"}
        loading={deleting}
        onConfirm={confirmDelete}
        icon={<Trash2 className="size-5" />}
        testId="storage-connection-delete-dialog"
        confirmTestId="btn-confirm-storage-connection-delete"
        cancelTestId="btn-cancel-storage-connection-delete"
      />

      {/* 保留 jobsTick 以触发备份面板刷新（通过回调机制） */}
      <span className="hidden" data-jobs-tick={jobsTick} aria-hidden="true" />
    </div>
  );
}

export default StoragePanel;
