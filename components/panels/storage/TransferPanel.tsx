"use client";

import * as React from "react";
import {
  AlertCircle,
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowUpFromLine,
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FolderOpen,
  HardDrive,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Server,
  SkipForward,
  Terminal,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Spinner } from "@/components/ui/spinner";
import { EmptyState } from "@/components/ui/empty-state";
import { api, errorMessage } from "@/lib/api";
import { cn, formatDateTime, formatRelativeTime } from "@/lib/utils";
import type { HostPublic } from "@/lib/types";
import type {
  StorageConnectionPublic,
  TransferDirection,
  TransferJob,
  TransferStatus,
} from "@/lib/storage/types";
import { RemotePathPicker, type NotifyFn } from "./common-ui";
import { formatBytes, formatClock, formatSpeed, providerIcon } from "./ui-utils";

export interface TransferPanelProps {
  connections: StorageConnectionPublic[];
  hosts: HostPublic[];
  selectedConnectionId?: string | null;
  notify: NotifyFn;
  /** 有传输任务完成时回调（可用于刷新通知） */
  onJobsChange?: (jobs: TransferJob[]) => void;
}

const STATUS_META: Record<TransferStatus, { label: string; variant: "secondary" | "info" | "success" | "destructive" | "warning"; icon: React.ComponentType<{ className?: string }> }> = {
  queued: { label: "排队中", variant: "secondary", icon: Clock },
  running: { label: "运行中", variant: "info", icon: Loader2 },
  success: { label: "成功", variant: "success", icon: CheckCircle2 },
  failed: { label: "失败", variant: "destructive", icon: XCircle },
  canceled: { label: "已取消", variant: "warning", icon: Ban },
};

export function TransferPanel({ connections, hosts, selectedConnectionId, notify, onJobsChange }: TransferPanelProps) {
  const [direction, setDirection] = React.useState<TransferDirection>("to-cloud");
  const [connectionId, setConnectionId] = React.useState<string>("");
  const [hostId, setHostId] = React.useState<string>("");
  const [remotePath, setRemotePath] = React.useState("/tmp");
  const [prefix, setPrefix] = React.useState("");
  const [pickerOpen, setPickerOpen] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [starting, setStarting] = React.useState(false);

  const [jobs, setJobs] = React.useState<TransferJob[]>([]);
  const [loadingJobs, setLoadingJobs] = React.useState(true);
  const [jobsError, setJobsError] = React.useState<string | null>(null);
  const [expandedLogs, setExpandedLogs] = React.useState<Set<string>>(new Set());
  const [canceling, setCanceling] = React.useState<Set<string>>(new Set());
  const [speeds, setSpeeds] = React.useState<Record<string, number>>({});
  const prevSamplesRef = React.useRef<Map<string, { bytes: number; time: number }>>(new Map());
  const pollRef = React.useRef<number | null>(null);
  const mountedRef = React.useRef(true);
  const prefixTouchedRef = React.useRef(false);
  const lastStatusRef = React.useRef<Map<string, TransferStatus>>(new Map());

  const connection = React.useMemo(() => connections.find((c) => c.id === connectionId) || null, [connections, connectionId]);
  const host = React.useMemo(() => hosts.find((h) => h.id === hostId) || null, [hosts, hostId]);

  // 默认选择：当前连接 / 第一台主机
  React.useEffect(() => {
    if (!connectionId || !connections.some((c) => c.id === connectionId)) {
      const pick = connections.find((c) => c.id === selectedConnectionId) || connections[0];
      if (pick) setConnectionId(pick.id);
    }
  }, [connections, selectedConnectionId, connectionId]);
  React.useEffect(() => {
    if (!hostId || !hosts.some((h) => h.id === hostId)) {
      if (hosts[0]) setHostId(hosts[0].id);
    }
  }, [hosts, hostId]);

  // 连接切换时更新默认前缀（用户未手动修改过时）
  React.useEffect(() => {
    if (!prefixTouchedRef.current) {
      setPrefix(connection?.prefix ? `${connection.prefix.replace(/\/+$/, "")}/` : "");
    }
  }, [connection]);

  const applyJobs = React.useCallback(
    (list: TransferJob[]) => {
      const now = Date.now();
      const nextSpeeds: Record<string, number> = {};
      const samples = prevSamplesRef.current;
      let statusChanged = false;
      for (const job of list) {
        const prevStatus = lastStatusRef.current.get(job.id);
        if (prevStatus && prevStatus !== job.status) {
          statusChanged = true;
          if (job.status === "success") notify(job.type === "backup" ? `定时备份任务完成：${job.message}` : `传输完成：${job.stats.filesOk} 个文件`, "success");
          else if (job.status === "failed") notify(job.type === "backup" ? `定时备份失败：${job.error || job.message}` : `传输失败：${job.error || job.message}`, "error");
          else if (job.status === "canceled") notify("传输任务已取消", "info");
        }
        lastStatusRef.current.set(job.id, job.status);
        if (job.status === "running") {
          const prev = samples.get(job.id);
          if (prev && now > prev.time) {
            const delta = Math.max(0, job.transferredBytes - prev.bytes);
            const rate = delta / ((now - prev.time) / 1000);
            const old = speeds[job.id];
            nextSpeeds[job.id] = rate;
            void old;
          } else {
            nextSpeeds[job.id] = 0;
          }
          samples.set(job.id, { bytes: job.transferredBytes, time: now });
        } else {
          samples.delete(job.id);
        }
      }
      setSpeeds((prev) => {
        const merged: Record<string, number> = {};
        for (const job of list) {
          if (job.status === "running") merged[job.id] = nextSpeeds[job.id] ?? prev[job.id] ?? 0;
        }
        return merged;
      });
      setJobs(list);
      onJobsChange?.(list);
      if (statusChanged || list.some((j) => j.status === "running" || j.status === "queued")) return true;
      return false;
    },
    [notify, onJobsChange, speeds],
  );

  const onNotifyRef = React.useRef(notify);
  React.useEffect(() => {
    onNotifyRef.current = notify;
  }, [notify]);

  const fetchJobs = React.useCallback(async (silent = false) => {
    if (!silent) setLoadingJobs(true);
    try {
      const res = await api<{ jobs: TransferJob[] }>("/api/storage/transfer?limit=12");
      if (!mountedRef.current) return false;
      setJobsError(null);
      return applyJobs(Array.isArray(res.jobs) ? res.jobs : []);
    } catch (err) {
      if (mountedRef.current) setJobsError(errorMessage(err));
      return false;
    } finally {
      if (mountedRef.current && !silent) setLoadingJobs(false);
    }
  }, [applyJobs]);

  const anyActive = jobs.some((j) => j.status === "running" || j.status === "queued");

  // 轮询：有活动任务时每 1 秒，否则每 5 秒
  React.useEffect(() => {
    mountedRef.current = true;
    void fetchJobs(false);
    return () => {
      mountedRef.current = false;
      if (pollRef.current) window.clearInterval(pollRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  React.useEffect(() => {
    if (pollRef.current) window.clearInterval(pollRef.current);
    const interval = anyActive ? 1000 : 5000;
    pollRef.current = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void fetchJobs(true);
    }, interval);
    return () => {
      if (pollRef.current) window.clearInterval(pollRef.current);
    };
  }, [anyActive, fetchJobs]);

  const validate = (): string | null => {
    if (!connectionId) return "请选择对象存储连接";
    if (!hostId) return "请选择远程主机";
    if (!connection) return "所选的对象存储连接不存在";
    if (!connection.bucket) return "该连接未设置默认 Bucket，请先在「连接」中编辑连接填写 Bucket";
    if (!remotePath.trim()) return direction === "to-cloud" ? "请输入远程源路径" : "请输入远程目标目录";
    if (direction === "to-cloud" && !/^\//.test(remotePath.trim())) return "远程路径需为绝对路径（以 / 开头）";
    if (direction === "to-host" && !/^\//.test(remotePath.trim())) return "远程目录需为绝对路径（以 / 开头）";
    return null;
  };

  const handleStart = async () => {
    if (starting) return;
    const problem = validate();
    if (problem) {
      setFormError(problem);
      return;
    }
    setFormError(null);
    setStarting(true);
    try {
      const res = await api<{ job: TransferJob }>("/api/storage/transfer", {
        method: "POST",
        body: JSON.stringify({
          direction,
          connectionId,
          hostId,
          remotePath: remotePath.trim(),
          prefix: direction === "to-cloud" ? prefix.trim() : prefix.trim(),
        }),
      });
      notify(
        direction === "to-cloud"
          ? `已启动上传：${host?.name || "主机"}:${remotePath.trim()} → ${connection?.bucket}/${prefix.trim()}`
          : `已启动下载：${connection?.bucket}/${prefix.trim() || "全部"} → ${host?.name || "主机"}:${remotePath.trim()}`,
        "success",
      );
      setJobs((prev) => [res.job, ...prev.filter((j) => j.id !== res.job.id)]);
      lastStatusRef.current.set(res.job.id, res.job.status);
      void fetchJobs(true);
    } catch (err) {
      setFormError(errorMessage(err));
      notify(`启动传输失败：${errorMessage(err)}`, "error");
    } finally {
      setStarting(false);
    }
  };

  const handleCancel = async (jobId: string) => {
    if (canceling.has(jobId)) return;
    setCanceling((prev) => new Set(prev).add(jobId));
    try {
      const res = await api<{ job: TransferJob }>(`/api/storage/transfer/${encodeURIComponent(jobId)}/cancel`, { method: "POST" });
      setJobs((prev) => prev.map((j) => (j.id === jobId ? res.job : j)));
      void fetchJobs(true);
    } catch (err) {
      notify(`取消失败：${errorMessage(err)}`, "error");
    } finally {
      setCanceling((prev) => {
        const next = new Set(prev);
        next.delete(jobId);
        return next;
      });
    }
  };

  const toggleLogs = (jobId: string) => {
    setExpandedLogs((prev) => {
      const next = new Set(prev);
      if (next.has(jobId)) next.delete(jobId);
      else next.add(jobId);
      return next;
    });
  };

  const ConnIcon = connection ? providerIcon(connection.provider) : HardDrive;
  const pickingForSource = direction === "to-cloud";

  return (
    <div className="scrollbar-thin min-h-0 flex-1 space-y-4 overflow-y-auto px-3 py-3 sm:px-4" data-testid="transfer-panel">
      {/* 启动传输表单 */}
      <section className="glass-subtle rounded-2xl p-4" data-testid="transfer-form">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <span className="icon-tile size-8">
            <ArrowLeftRight className="size-4 text-cyan-300" />
          </span>
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-slate-100">远程主机 ↔ 对象存储 互传</h3>
            <p className="text-[11px] text-slate-500">后台流式传输（SFTP ↔ S3 Multipart），实时显示文件级与字节级进度，可随时取消。</p>
          </div>
          <div className="ml-auto flex items-center gap-1 rounded-xl border border-[rgba(148,178,255,0.12)] bg-black/25 p-1" role="radiogroup" aria-label="传输方向">
            <button
              type="button"
              role="radio"
              aria-checked={direction === "to-cloud"}
              onClick={() => {
                setDirection("to-cloud");
                setFormError(null);
              }}
              data-testid="transfer-direction-to-cloud"
              className={cn(
                "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-all",
                direction === "to-cloud"
                  ? "bg-gradient-to-r from-cyan-400/20 to-sky-500/15 text-cyan-50 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.38)]"
                  : "text-slate-400 hover:bg-white/[0.05] hover:text-slate-200",
              )}
            >
              <ArrowUpFromLine className="size-3.5" />
              主机 → 网盘
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={direction === "to-host"}
              onClick={() => {
                setDirection("to-host");
                setFormError(null);
              }}
              data-testid="transfer-direction-to-host"
              className={cn(
                "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-all",
                direction === "to-host"
                  ? "bg-gradient-to-r from-violet-500/25 to-fuchsia-500/15 text-violet-50 shadow-[inset_0_0_0_1px_rgba(167,139,250,0.42)]"
                  : "text-slate-400 hover:bg-white/[0.05] hover:text-slate-200",
              )}
            >
              <ArrowDownToLine className="size-3.5" />
              网盘 → 主机
            </button>
          </div>
        </div>

        {formError ? (
          <div className="mb-3 flex items-start gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" role="alert" data-testid="transfer-form-error">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span>{formError}</span>
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
          {/* 连接 */}
          <div className="space-y-1.5">
            <Label htmlFor="transfer-connection">对象存储连接</Label>
            <select
              id="transfer-connection"
              data-testid="transfer-connection-select"
              value={connectionId}
              onChange={(e) => {
                setConnectionId(e.target.value);
                setFormError(null);
              }}
              className="h-9 w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 text-sm text-slate-100 outline-none transition-colors hover:border-[rgba(148,178,255,0.28)] focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/15"
            >
              {connections.length === 0 ? <option value="">（暂无连接）</option> : null}
              {connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} · {c.bucket || "未设桶"}
                </option>
              ))}
            </select>
            {connection ? (
              <p className="flex items-center gap-1.5 truncate text-[11px] text-slate-500">
                <ConnIcon className="size-3 shrink-0" />
                <span className="mono truncate">{connection.bucket || "未设置 Bucket"}</span>
                {connection.prefix ? <span className="mono truncate text-slate-600">/ {connection.prefix}/</span> : null}
              </p>
            ) : (
              <p className="text-[11px] text-amber-300/80">请先在左侧新建对象存储连接</p>
            )}
          </div>

          {/* 主机 */}
          <div className="space-y-1.5">
            <Label htmlFor="transfer-host">远程主机（SSH）</Label>
            <select
              id="transfer-host"
              data-testid="transfer-host-select"
              value={hostId}
              onChange={(e) => {
                setHostId(e.target.value);
                setFormError(null);
              }}
              className="h-9 w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 text-sm text-slate-100 outline-none transition-colors hover:border-[rgba(148,178,255,0.28)] focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/15"
            >
              {hosts.length === 0 ? <option value="">（暂无主机）</option> : null}
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name} · {h.username}@{h.host}:{h.port}
                </option>
              ))}
            </select>
            {hosts.length === 0 ? (
              <p className="text-[11px] text-amber-300/80">还没有 SSH 主机，请先在终端页添加主机</p>
            ) : (
              <p className="flex items-center gap-1.5 truncate text-[11px] text-slate-500">
                <Server className="size-3 shrink-0" />
                <span className="mono truncate">
                  {host?.username}@{host?.host}:{host?.port}
                </span>
                <span
                  className={cn(
                    "ml-1 inline-block size-1.5 rounded-full",
                    host?.lastStatus === "online" ? "bg-emerald-400" : host?.lastStatus === "offline" ? "bg-rose-400" : "bg-slate-600",
                  )}
                />
              </p>
            )}
          </div>

          {/* 远程路径 */}
          <div className="space-y-1.5 md:col-span-2 xl:col-span-1">
            <Label htmlFor="transfer-remote-path">
              {direction === "to-cloud" ? "远程源路径（文件或目录）" : "远程目标目录（自动创建）"}
            </Label>
            <div className="flex items-center gap-1.5">
              <Input
                id="transfer-remote-path"
                data-testid="transfer-remote-path"
                value={remotePath}
                onChange={(e) => {
                  setRemotePath(e.target.value);
                  if (formError) setFormError(null);
                }}
                placeholder={direction === "to-cloud" ? "/var/log/nginx 或 /tmp/file.tar.gz" : "/tmp/restore"}
                className="mono h-9 text-xs"
                spellCheck={false}
                autoComplete="off"
              />
              <Button
                type="button"
                variant="secondary"
                size="icon"
                className="size-9 shrink-0"
                onClick={() => setPickerOpen(true)}
                disabled={!hostId}
                aria-label="浏览远程目录"
                title="浏览远程目录"
                data-testid="transfer-browse-remote"
              >
                <FolderOpen className="size-4" />
              </Button>
            </div>
            <p className="text-[11px] leading-relaxed text-slate-500">
              {direction === "to-cloud"
                ? "目录会被递归扫描（跳过符号链接），按相对路径上传到下方前缀下。"
                : "对象存储中的文件会按相对路径写入此目录，并自动创建子目录。"}
            </p>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-[1fr_auto] md:items-end">
          <div className="space-y-1.5">
            <Label htmlFor="transfer-prefix">
              {direction === "to-cloud" ? "对象存储目标前缀（可留空）" : "对象存储源文件 Key 或前缀（留空表示整个 Bucket）"}
            </Label>
            <div className="flex items-center gap-2">
              <span className="mono hidden h-9 shrink-0 items-center rounded-lg border border-white/[0.08] bg-black/25 px-2.5 text-[11px] text-slate-400 sm:inline-flex">
                {connection?.bucket || "bucket"}/
              </span>
              <Input
                id="transfer-prefix"
                data-testid="transfer-prefix"
                value={prefix}
                onChange={(e) => {
                  prefixTouchedRef.current = true;
                  setPrefix(e.target.value);
                }}
                placeholder={direction === "to-cloud" ? "backups/web-01/" : "backups/web-01/ 或 path/to/file.txt"}
                className="mono h-9 text-xs"
                spellCheck={false}
                autoComplete="off"
              />
            </div>
          </div>
          <Button
            onClick={() => void handleStart()}
            disabled={starting || !connection || !host}
            data-testid="transfer-start"
            className="h-9 gap-2"
            variant={direction === "to-cloud" ? "default" : "violet"}
          >
            {starting ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />}
            {starting ? "正在启动…" : direction === "to-cloud" ? "开始上传" : "开始下载"}
          </Button>
        </div>
      </section>

      {/* 任务列表 */}
      <section className="space-y-2" data-testid="transfer-jobs">
        <div className="flex items-center gap-2 px-1">
          <h3 className="text-sm font-semibold text-slate-100">传输任务</h3>
          <span className="text-[11px] text-slate-500">
            {jobs.length > 0 ? `最近 ${jobs.length} 条 · ${anyActive ? "实时刷新中" : "每 5 秒自动刷新"}` : ""}
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            className="ml-auto size-7 text-slate-400"
            onClick={() => void fetchJobs(false)}
            disabled={loadingJobs}
            aria-label="刷新任务列表"
            title="刷新"
            data-testid="transfer-jobs-refresh"
          >
            <RefreshCw className={cn("size-3.5", loadingJobs && "animate-spin")} />
          </Button>
        </div>

        {jobsError ? (
          <div className="flex items-center gap-2 rounded-xl border border-rose-400/25 bg-rose-500/[0.08] px-3 py-2 text-xs text-rose-200" role="alert">
            <AlertCircle className="size-4 shrink-0" />
            <span className="min-w-0 flex-1">读取任务列表失败：{jobsError}</span>
            <Button size="sm" variant="secondary" className="h-7" onClick={() => void fetchJobs(false)}>
              <RotateCcw className="size-3.5" />
              重试
            </Button>
          </div>
        ) : null}

        {loadingJobs && jobs.length === 0 ? (
          <div className="space-y-2" data-testid="transfer-jobs-loading">
            {Array.from({ length: 2 }).map((_, i) => (
              <div key={i} className="glass-subtle rounded-2xl p-4">
                <div className="flex items-center gap-3">
                  <div className="skeleton size-9 rounded-xl" />
                  <div className="flex-1 space-y-2">
                    <div className="skeleton h-3.5 w-40 rounded" />
                    <div className="skeleton h-3 w-64 max-w-full rounded" />
                  </div>
                </div>
                <div className="skeleton mt-3 h-2 w-full rounded-full" />
              </div>
            ))}
          </div>
        ) : jobs.length === 0 ? (
          <div className="glass-subtle rounded-2xl" data-testid="transfer-empty">
            <EmptyState
              compact
              icon={<ArrowLeftRight className="size-6" />}
              title="还没有传输任务"
              description="在上方选择传输方向、连接与主机，即可把远程文件同步到对象存储，或把对象存储中的文件恢复到远程主机。"
            />
          </div>
        ) : (
          <ul className="space-y-2">
            {jobs.map((job) => {
              const meta = STATUS_META[job.status] || STATUS_META.queued;
              const StatusIcon = meta.icon;
              const isActive = job.status === "running" || job.status === "queued";
              const pct =
                job.totalBytes > 0
                  ? Math.min(100, Math.round((job.transferredBytes / job.totalBytes) * 100))
                  : job.status === "success"
                    ? 100
                    : 0;
              const logsOpen = expandedLogs.has(job.id);
              const speed = speeds[job.id] || 0;
              const isBackup = job.type === "backup";
              return (
                <li
                  key={job.id}
                  data-testid={`transfer-job-${job.id}`}
                  data-status={job.status}
                  className={cn(
                    "glass-subtle overflow-hidden rounded-2xl transition-colors",
                    job.status === "running" && "border-cyan-400/25 shadow-[0_0_28px_-18px_rgba(34,211,238,0.9)]",
                    job.status === "failed" && "border-rose-400/20",
                  )}
                >
                  <div className="p-3.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={cn(
                          "flex size-9 shrink-0 items-center justify-center rounded-xl border",
                          job.direction === "to-cloud"
                            ? "border-cyan-400/25 bg-cyan-400/10 text-cyan-300"
                            : "border-violet-400/25 bg-violet-400/10 text-violet-300",
                        )}
                      >
                        {job.direction === "to-cloud" ? <ArrowUpFromLine className="size-4" /> : <ArrowDownToLine className="size-4" />}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[13px] font-medium text-slate-100">
                            {job.direction === "to-cloud" ? "主机 → 网盘" : "网盘 → 主机"}
                          </span>
                          {isBackup ? (
                            <Badge variant="violet" className="text-[10px]">
                              定时备份
                            </Badge>
                          ) : null}
                          <Badge variant={meta.variant} className="gap-1 text-[10.5px]">
                            <StatusIcon className={cn("size-3", job.status === "running" && "animate-spin")} />
                            {meta.label}
                          </Badge>
                          <span className="mono text-[10.5px] text-slate-500">{job.id}</span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-400">
                          <span className="inline-flex items-center gap-1">
                            <Server className="size-3 text-slate-500" />
                            {job.hostName}
                          </span>
                          <span className="text-slate-600">↔</span>
                          <span className="inline-flex items-center gap-1">
                            <HardDrive className="size-3 text-slate-500" />
                            {job.connectionName}
                          </span>
                          <span className="text-slate-600">·</span>
                          <span title={formatDateTime(job.createdAt)}>{formatRelativeTime(job.createdAt)}</span>
                        </div>
                      </div>
                      {isActive ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          className="h-7 border-rose-400/30 bg-rose-500/10 text-rose-100 hover:bg-rose-500/20"
                          onClick={() => void handleCancel(job.id)}
                          disabled={canceling.has(job.id)}
                          data-testid={`transfer-job-cancel-${job.id}`}
                        >
                          {canceling.has(job.id) ? <Loader2 className="size-3.5 animate-spin" /> : <Ban className="size-3.5" />}
                          {canceling.has(job.id) ? "取消中…" : "取消"}
                        </Button>
                      ) : null}
                    </div>

                    {/* 路径 */}
                    <div className="mt-2.5 flex flex-col gap-1 rounded-xl border border-white/[0.06] bg-black/25 px-2.5 py-1.5 text-[11px] text-slate-400 sm:flex-row sm:items-center sm:gap-2">
                      <span className="mono min-w-0 flex-1 truncate" title={`${job.hostName}:${job.remotePath}`}>
                        <span className="text-slate-500">{job.hostName}:</span>
                        {job.remotePath}
                      </span>
                      <span className="shrink-0 text-center text-slate-600">
                        {job.direction === "to-cloud" ? "→" : "←"}
                      </span>
                      <span className="mono min-w-0 flex-1 truncate text-right sm:text-left" title={`${job.bucket}/${job.prefix}`}>
                        <span className="text-slate-500">{job.bucket}/</span>
                        {job.prefix}
                      </span>
                    </div>

                    {/* 进度 */}
                    {isBackup ? null : (
                      <div className="mt-3 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                          <span className="text-slate-300">
                            {job.status === "running" ? (
                              <span className="inline-flex items-center gap-1.5">
                                <Loader2 className="size-3 animate-spin text-cyan-300" />
                                <span className="mono">{pct}%</span>
                                <span className="text-slate-500">·</span>
                                <span className="mono">
                                  {formatBytes(job.transferredBytes)} / {formatBytes(job.totalBytes || 0)}
                                </span>
                                {speed > 0 ? (
                                  <>
                                    <span className="text-slate-500">·</span>
                                    <span className="mono text-cyan-200">{formatSpeed(speed)}</span>
                                  </>
                                ) : null}
                              </span>
                            ) : (
                              <span className="mono">
                                {formatBytes(job.transferredBytes)} / {formatBytes(job.totalBytes || 0)} · {pct}%
                              </span>
                            )}
                          </span>
                          <span className="text-slate-500">
                            文件 <span className="mono text-slate-300">{job.completedFiles}</span> / <span className="mono">{job.totalFiles}</span>
                            {job.stats.filesFailed > 0 ? <span className="ml-1.5 text-rose-300">失败 {job.stats.filesFailed}</span> : null}
                          </span>
                        </div>
                        <Progress
                          value={pct}
                          className="h-2"
                          indicatorClassName={cn(
                            job.status === "failed" && "bg-gradient-to-r from-rose-500 to-rose-400 shadow-[0_0_12px_rgba(244,63,94,0.5)]",
                            job.status === "success" && "bg-gradient-to-r from-emerald-400 via-teal-400 to-cyan-400 shadow-[0_0_12px_rgba(52,211,153,0.55)]",
                            job.status === "canceled" && "bg-gradient-to-r from-amber-500 to-amber-400",
                          )}
                        />
                        {job.currentItem && job.status === "running" ? (
                          <div className="mono flex items-center gap-1.5 truncate text-[11px] text-cyan-200/80" title={job.currentItem}>
                            <span className="text-slate-500">当前：</span>
                            {job.currentItem}
                          </div>
                        ) : null}
                      </div>
                    )}

                    {/* 状态信息 */}
                    <div className="mt-2 flex flex-wrap items-start gap-x-2 gap-y-1 text-[11.5px]">
                      {job.status === "failed" ? (
                        <span className="inline-flex items-start gap-1.5 text-rose-200" data-testid={`transfer-job-error-${job.id}`}>
                          <XCircle className="mt-0.5 size-3.5 shrink-0" />
                          <span className="break-words">{job.error || job.message}</span>
                        </span>
                      ) : job.status === "success" ? (
                        <span className="inline-flex items-center gap-1.5 text-emerald-300">
                          <CheckCircle2 className="size-3.5" />
                          {job.message}
                        </span>
                      ) : job.status === "canceled" ? (
                        <span className="inline-flex items-center gap-1.5 text-amber-300">
                          <Ban className="size-3.5" />
                          {job.message}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-slate-400">
                          <SkipForward className="size-3.5 text-cyan-300" />
                          {job.message}
                        </span>
                      )}
                    </div>

                    {/* 日志折叠 */}
                    <div className="mt-2 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => toggleLogs(job.id)}
                        data-testid={`transfer-job-logs-toggle-${job.id}`}
                        aria-expanded={logsOpen}
                        className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-cyan-200"
                      >
                        {logsOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                        <Terminal className="size-3" />
                        日志（{job.logs?.length || 0}）
                      </button>
                      {job.startedAt ? (
                        <span className="mono ml-auto text-[10.5px] text-slate-600">
                          {formatClock(job.startedAt)}
                          {job.endedAt ? ` → ${formatClock(job.endedAt)}` : ""}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  {logsOpen ? (
                    <div
                      className="scrollbar-thin max-h-[190px] overflow-y-auto border-t border-white/[0.06] bg-black/35 px-3.5 py-2 font-mono text-[11px] leading-relaxed"
                      data-testid={`transfer-job-logs-${job.id}`}
                    >
                      {(job.logs || []).length === 0 ? (
                        <div className="text-slate-600">暂无日志</div>
                      ) : (
                        (job.logs || []).map((line, i) => (
                          <div key={i} className="flex gap-2">
                            <span className="shrink-0 text-slate-600">{formatClock(line.ts)}</span>
                            <span
                              className={cn(
                                "min-w-0 break-words",
                                line.level === "success"
                                  ? "text-emerald-300"
                                  : line.level === "error"
                                    ? "text-rose-300"
                                    : line.level === "warn"
                                      ? "text-amber-300"
                                      : "text-slate-300",
                              )}
                            >
                              {line.message}
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* 远程目录选择器 */}
      <RemotePathPicker
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        hostId={hostId}
        hostName={host?.name}
        initialPath={remotePath || "/"}
        allowFiles={pickingForSource}
        title={pickingForSource ? "选择远程文件或目录" : "选择远程目标目录"}
        onPick={(p, kind) => {
          setRemotePath(p);
          setFormError(null);
          setPickerOpen(false);
          if (!pickingForSource && kind === "file") {
            // 目标目录不应是文件，取其父目录
            const idx = p.lastIndexOf("/");
            setRemotePath(idx <= 0 ? "/" : p.slice(0, idx));
          }
        }}
      />
    </div>
  );
}
