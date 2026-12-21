"use client";

import * as React from "react";
import {
  AlertCircle,
  CalendarClock,
  CheckCircle2,
  Clock,
  FolderOpen,
  HardDrive,
  History,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  Timer,
  Trash2,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { api, errorMessage } from "@/lib/api";
import { cn, formatDateTime, formatRelativeTime } from "@/lib/utils";
import type { HostPublic } from "@/lib/types";
import type {
  BackupInput,
  BackupTask,
  SchedulerStatus,
  StorageBackupsResponse,
  StorageConnectionPublic,
} from "@/lib/storage/types";
import { RemotePathPicker, StorageConfirmDialog, notifyErrorWithRetry, type NotifyFn } from "./common-ui";
import { formatShortTime } from "./ui-utils";

export interface BackupsPanelProps {
  connections: StorageConnectionPublic[];
  hosts: HostPublic[];
  selectedConnectionId?: string | null;
  notify: NotifyFn;
  onNotify?: NotifyFn;
  /** 备份状态变化时通知外层（例如刷新任务列表） */
  onChanged?: () => void;
}

const RUN_META: Record<string, { label: string; variant: "secondary" | "info" | "success" | "destructive"; icon: React.ComponentType<{ className?: string }> }> = {
  idle: { label: "未运行", variant: "secondary", icon: Clock },
  running: { label: "运行中", variant: "info", icon: Loader2 },
  success: { label: "成功", variant: "success", icon: CheckCircle2 },
  failed: { label: "失败", variant: "destructive", icon: XCircle },
};

const INTERVAL_PRESETS = [
  { value: 15, label: "15 分钟" },
  { value: 60, label: "1 小时" },
  { value: 360, label: "6 小时" },
  { value: 1440, label: "每天" },
  { value: 10080, label: "每周" },
];

function formatInterval(minutes: number): string {
  if (minutes % 10080 === 0) return `每 ${minutes / 10080} 周`;
  if (minutes % 1440 === 0) return `每 ${minutes / 1440} 天`;
  if (minutes % 60 === 0) return `每 ${minutes / 60} 小时`;
  return `每 ${minutes} 分钟`;
}

export function BackupsPanel({ connections, hosts, selectedConnectionId, notify, onNotify, onChanged }: BackupsPanelProps) {
  const [backups, setBackups] = React.useState<BackupTask[]>([]);
  const [scheduler, setScheduler] = React.useState<SchedulerStatus | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [watchUntil, setWatchUntil] = React.useState(0);

  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<BackupTask | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<BackupTask | null>(null);
  const [deleting, setDeleting] = React.useState(false);
  const [runningIds, setRunningIds] = React.useState<Set<string>>(new Set());

  const mountedRef = React.useRef(true);
  const pollRef = React.useRef<number | null>(null);
  const statusRef = React.useRef<Map<string, string>>(new Map());
  const notifyRef = React.useRef(notify);
  const onChangedRef = React.useRef(onChanged);
  React.useEffect(() => {
    notifyRef.current = notify;
  }, [notify]);
  React.useEffect(() => {
    onChangedRef.current = onChanged;
  }, [onChanged]);

  const applyBackups = React.useCallback((list: BackupTask[], sched?: SchedulerStatus) => {
    for (const b of list) {
      const prev = statusRef.current.get(b.id);
      if (prev && prev !== b.lastStatus) {
        if (b.lastStatus === "success") notifyRef.current(`定时备份「${b.name}」完成：${b.lastMessage || ""}`, "success");
        else if (b.lastStatus === "failed") notifyRef.current(`定时备份「${b.name}」失败：${b.lastMessage || ""}`, "error");
      }
      statusRef.current.set(b.id, b.lastStatus);
    }
    setBackups(list);
    if (sched) setScheduler(sched);
  }, []);

  const fetchBackups = React.useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await api<StorageBackupsResponse>("/api/storage/backups");
        if (!mountedRef.current) return;
        setError(null);
        applyBackups(Array.isArray(res.backups) ? res.backups : [], res.scheduler);
      } catch (err) {
        if (mountedRef.current) setError(errorMessage(err));
      } finally {
        if (mountedRef.current && !silent) setLoading(false);
      }
    },
    [applyBackups],
  );

  React.useEffect(() => {
    mountedRef.current = true;
    void fetchBackups(false);
    return () => {
      mountedRef.current = false;
      if (pollRef.current) window.clearInterval(pollRef.current);
    };
  }, [fetchBackups]);

  const anyRunning = backups.some((b) => b.lastStatus === "running");
  const watching = anyRunning || Date.now() < watchUntil;

  React.useEffect(() => {
    if (pollRef.current) window.clearInterval(pollRef.current);
    const interval = watching ? 1200 : 8000;
    pollRef.current = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void fetchBackups(true);
    }, interval);
    return () => {
      if (pollRef.current) window.clearInterval(pollRef.current);
    };
  }, [watching, fetchBackups, watchUntil]);

  const openCreate = () => {
    setEditing(null);
    setDialogOpen(true);
  };

  const openEdit = (backup: BackupTask) => {
    setEditing(backup);
    setDialogOpen(true);
  };

  const handleToggle = async (backup: BackupTask, enabled: boolean) => {
    // 乐观更新
    setBackups((prev) => prev.map((b) => (b.id === backup.id ? { ...b, enabled } : b)));
    try {
      const res = await api<{ backup: BackupTask }>(`/api/storage/backups/${encodeURIComponent(backup.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled }),
      });
      setBackups((prev) => prev.map((b) => (b.id === backup.id ? res.backup : b)));
      notify(enabled ? `已启用「${backup.name}」，下次运行：${formatShortTime(res.backup.nextRunAt)}` : `已暂停「${backup.name}」`, "info");
    } catch (err) {
      setBackups((prev) => prev.map((b) => (b.id === backup.id ? { ...b, enabled: backup.enabled } : b)));
      notifyErrorWithRetry(onNotify, errorMessage(err), () => void handleToggle(backup, enabled));
    }
  };

  const handleRunNow = async (backup: BackupTask) => {
    if (runningIds.has(backup.id)) return;
    setRunningIds((prev) => new Set(prev).add(backup.id));
    setBackups((prev) => prev.map((b) => (b.id === backup.id ? { ...b, lastStatus: "running", lastMessage: "手动触发备份…" } : b)));
    setWatchUntil(Date.now() + 20000);
    try {
      const res = await api<{ backup: BackupTask; job?: { id: string } }>(`/api/storage/backups/${encodeURIComponent(backup.id)}/run`, {
        method: "POST",
      });
      if (res.backup) setBackups((prev) => prev.map((b) => (b.id === backup.id ? res.backup! : b)));
      notify(`已开始运行备份「${backup.name}」`, "success");
      onChangedRef.current?.();
    } catch (err) {
      notifyErrorWithRetry(onNotify, `启动备份失败：${errorMessage(err)}`, () => void handleRunNow(backup));
      void fetchBackups(true);
    } finally {
      setRunningIds((prev) => {
        const next = new Set(prev);
        next.delete(backup.id);
        return next;
      });
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    const target = deleteTarget;
    setDeleting(true);
    try {
      await api(`/api/storage/backups/${encodeURIComponent(target.id)}`, { method: "DELETE" });
      setDeleteTarget(null);
      statusRef.current.delete(target.id);
      setBackups((prev) => prev.filter((b) => b.id !== target.id));
      notify(`已删除定时备份「${target.name}」`, "success");
    } catch (err) {
      notifyErrorWithRetry(onNotify, errorMessage(err), () => void confirmDelete());
    } finally {
      setDeleting(false);
    }
  };

  const intervalMin = scheduler?.minIntervalMinutes ?? 5;

  return (
    <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-4" data-testid="backups-panel">
      {/* 头部说明 + 新建 */}
      <div className="glass-subtle mb-4 flex flex-wrap items-center gap-3 rounded-2xl px-4 py-3">
        <span className="icon-tile size-9 shrink-0">
          <CalendarClock className="size-4 text-violet-300" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-slate-100">定时备份（远程主机 → 对象存储）</h3>
          <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
            按设定间隔自动把远程目录递归备份到对象存储前缀。
            {scheduler
              ? ` 调度器每 ${Math.max(1, Math.round(scheduler.intervalMs / 1000))} 秒检查一次到期任务，最短间隔 ${intervalMin} 分钟。`
              : " 调度器每 30 秒检查一次到期任务。"}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-8 text-slate-400"
            onClick={() => void fetchBackups(false)}
            disabled={loading}
            aria-label="刷新备份列表"
            title="刷新"
            data-testid="backups-refresh"
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
          </Button>
          <Button onClick={openCreate} size="sm" className="h-8 gap-1.5" data-testid="btn-add-backup">
            <Plus className="size-3.5" />
            新建备份任务
          </Button>
        </div>
      </div>

      {error ? (
        <div
          className="mb-3 flex items-start gap-2.5 rounded-xl border border-rose-400/25 bg-rose-500/[0.08] px-3 py-2.5 text-xs text-rose-200"
          role="alert"
          data-testid="backups-error-banner"
        >
          <AlertCircle className="mt-0.5 size-4 shrink-0 text-rose-300" />
          <div className="min-w-0 flex-1">
            <div className="font-medium text-rose-100">无法读取备份任务</div>
            <div className="mt-0.5 break-words text-rose-200/80">{error}</div>
          </div>
          <Button size="sm" variant="secondary" className="h-7 shrink-0 border-rose-400/30 bg-rose-500/10 text-rose-100" onClick={() => void fetchBackups(false)}>
            <RotateCcw className="size-3.5" />
            重试
          </Button>
        </div>
      ) : null}

      {loading && backups.length === 0 ? (
        <div className="space-y-2" data-testid="backups-loading">
          {Array.from({ length: 2 }).map((_, i) => (
            <div key={i} className="glass-subtle rounded-2xl p-4">
              <div className="flex items-center gap-3">
                <div className="skeleton size-9 rounded-xl" />
                <div className="flex-1 space-y-2">
                  <div className="skeleton h-3.5 w-44 rounded" />
                  <div className="skeleton h-3 w-72 max-w-full rounded" />
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : backups.length === 0 ? (
        <div className="glass-subtle rounded-2xl" data-testid="backups-empty">
          <EmptyState
            compact
            icon={<CalendarClock className="size-6" />}
            title="还没有定时备份任务"
            description="创建备份任务后，调度器会按间隔自动把远程主机目录同步到对象存储；也可以随时点击“立即运行”。"
            action={
              <Button size="sm" onClick={openCreate} className="gap-1.5" data-testid="btn-add-backup-empty">
                <Plus className="size-3.5" />
                新建备份任务
              </Button>
            }
          />
        </div>
      ) : (
        <ul className="space-y-2" data-testid="backups-list">
          {backups.map((backup) => {
            const runMeta = RUN_META[backup.lastStatus] || RUN_META.idle;
            const RunIcon = runMeta.icon;
            const conn = connections.find((c) => c.id === backup.connectionId);
            const host = hosts.find((h) => h.id === backup.hostId);
            const busy = backup.lastStatus === "running" || runningIds.has(backup.id);
            return (
              <li
                key={backup.id}
                data-testid={`backup-row-${backup.id}`}
                data-status={backup.lastStatus}
                data-enabled={backup.enabled ? "true" : "false"}
                className={cn(
                  "glass-subtle rounded-2xl px-4 py-3.5 transition-colors",
                  backup.lastStatus === "running" && "border-cyan-400/25 shadow-[0_0_28px_-18px_rgba(34,211,238,0.9)]",
                  backup.lastStatus === "failed" && "border-rose-400/20",
                  !backup.enabled && "opacity-80",
                )}
              >
                <div className="flex flex-wrap items-start gap-3">
                  {/* 启用开关 */}
                  <div className="flex flex-col items-center gap-1 pt-0.5">
                    <Switch
                      checked={backup.enabled}
                      onCheckedChange={(v) => void handleToggle(backup, v)}
                      data-testid={`backup-enabled-${backup.id}`}
                      aria-label={`${backup.enabled ? "暂停" : "启用"}备份任务 ${backup.name}`}
                    />
                    <span className="text-[10px] text-slate-500">{backup.enabled ? "启用" : "暂停"}</span>
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[13px] font-semibold text-slate-100">{backup.name}</span>
                      <Badge variant={runMeta.variant} className="gap-1 text-[10.5px]" data-testid={`backup-status-${backup.id}`}>
                        <RunIcon className={cn("size-3", busy && "animate-spin")} />
                        {runMeta.label}
                      </Badge>
                      <Badge variant="secondary" className="gap-1 font-mono text-[10.5px]">
                        <Timer className="size-3" />
                        {formatInterval(backup.intervalMinutes)}
                      </Badge>
                      {backup.enabled && backup.nextRunAt ? (
                        <span className="inline-flex items-center gap-1 text-[11px] text-slate-400" title={formatDateTime(backup.nextRunAt)}>
                          <History className="size-3 text-slate-500" />
                          下次：{formatRelativeTime(backup.nextRunAt)}
                        </span>
                      ) : (
                        <span className="text-[11px] text-slate-500">已暂停自动运行</span>
                      )}
                    </div>

                    <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-slate-400">
                      <span className="inline-flex items-center gap-1">
                        <Server className="size-3 text-slate-500" />
                        {host?.name || <span className="text-rose-300">主机已删除</span>}
                        <span className="mono text-slate-500">:{backup.remotePath}</span>
                      </span>
                      <span className="text-slate-600">→</span>
                      <span className="inline-flex items-center gap-1">
                        <HardDrive className="size-3 text-slate-500" />
                        {conn?.name || <span className="text-rose-300">连接已删除</span>}
                        <span className="mono text-slate-500">
                          /{conn?.bucket || "?"}/{backup.prefix ? `${backup.prefix}/` : ""}
                        </span>
                      </span>
                    </div>

                    <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px]">
                      <span className="text-slate-500">
                        上次运行：
                        {backup.lastRunAt ? (
                          <span className="text-slate-300" title={formatDateTime(backup.lastRunAt)}>
                            {formatRelativeTime(backup.lastRunAt)}（{formatDateTime(backup.lastRunAt).slice(5, 16)}）
                          </span>
                        ) : (
                          <span className="text-slate-500">从未</span>
                        )}
                      </span>
                      {backup.lastMessage ? (
                        <span
                          className={cn(
                            "min-w-0 truncate",
                            backup.lastStatus === "failed" ? "text-rose-300" : backup.lastStatus === "success" ? "text-emerald-300/90" : "text-slate-400",
                          )}
                          title={backup.lastMessage}
                        >
                          {backup.lastMessage}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  {/* 操作 */}
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      variant="secondary"
                      size="sm"
                      className="h-8 gap-1.5"
                      onClick={() => void handleRunNow(backup)}
                      disabled={busy}
                      aria-label={`立即运行备份 ${backup.name}`}
                      title="立即运行"
                      data-testid={`backup-run-${backup.id}`}
                    >
                      {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5 text-cyan-300" />}
                      <span className="hidden sm:inline">{busy ? "运行中…" : "立即运行"}</span>
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="size-8 text-slate-400 hover:text-cyan-200"
                      onClick={() => openEdit(backup)}
                      aria-label={`编辑备份 ${backup.name}`}
                      title="编辑"
                      data-testid={`backup-edit-${backup.id}`}
                    >
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="size-8 text-slate-400 hover:bg-rose-500/15 hover:text-rose-200"
                      onClick={() => setDeleteTarget(backup)}
                      aria-label={`删除备份 ${backup.name}`}
                      title="删除"
                      data-testid={`backup-delete-${backup.id}`}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {/* 新建 / 编辑对话框 */}
      <BackupDialog
        open={dialogOpen}
        onOpenChange={(o) => (!o ? setDialogOpen(false) : setDialogOpen(true))}
        backup={editing}
        connections={connections}
        hosts={hosts}
        defaultConnectionId={selectedConnectionId || null}
        minInterval={intervalMin}
        onSaved={(saved, mode) => {
          statusRef.current.set(saved.id, saved.lastStatus);
          setBackups((prev) => {
            if (mode === "edit") return prev.map((b) => (b.id === saved.id ? saved : b));
            return [saved, ...prev.filter((b) => b.id !== saved.id)].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
          });
          setDialogOpen(false);
          toast.success(mode === "edit" ? `备份任务「${saved.name}」已更新` : `备份任务「${saved.name}」已创建`, {
            description: saved.enabled ? `下次运行：${formatDateTime(saved.nextRunAt)}` : "任务已暂停，不会自动运行",
          });
        }}
      />

      {/* 删除确认 */}
      <StorageConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(o) => {
          if (!o && !deleting) setDeleteTarget(null);
        }}
        title="删除定时备份任务"
        description={
          <>
            确定要删除备份任务 <span className="font-semibold text-slate-100">「{deleteTarget?.name}」</span> 吗？调度器将不再自动执行该任务，已备份到对象存储中的文件不会被删除。
          </>
        }
        confirmText={deleting ? "删除中…" : "删除任务"}
        loading={deleting}
        onConfirm={confirmDelete}
        icon={<Trash2 className="size-5" />}
        testId="backup-delete-dialog"
        confirmTestId="btn-confirm-backup-delete"
        cancelTestId="btn-cancel-backup-delete"
      />
    </div>
  );
}

/* ========================================================================== */
/*                         新建 / 编辑备份任务对话框                            */
/* ========================================================================== */

interface BackupDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  backup: BackupTask | null;
  connections: StorageConnectionPublic[];
  hosts: HostPublic[];
  defaultConnectionId?: string | null;
  minInterval: number;
  onSaved: (backup: BackupTask, mode: "create" | "edit") => void;
}

function BackupDialog(props: BackupDialogProps) {
  const { open, backup } = props;
  const formKey = open ? `${backup?.id || "new"}:${backup?.updatedAt || ""}` : "closed";
  return (
    <Dialog open={open} onOpenChange={(next) => props.onOpenChange(next)}>
      {open ? <BackupDialogBody key={formKey} {...props} /> : null}
    </Dialog>
  );
}

function BackupDialogBody({ onOpenChange, backup, connections, hosts, defaultConnectionId, minInterval, onSaved }: BackupDialogProps) {
  const isEdit = Boolean(backup);
  const initialConn =
    backup?.connectionId ||
    (defaultConnectionId && connections.some((c) => c.id === defaultConnectionId) ? defaultConnectionId : "") ||
    connections[0]?.id ||
    "";
  const [name, setName] = React.useState(backup?.name || "");
  const [connectionId, setConnectionId] = React.useState(initialConn);
  const [hostId, setHostId] = React.useState(backup?.hostId || hosts[0]?.id || "");
  const [remotePath, setRemotePath] = React.useState(backup?.remotePath || "/");
  const [prefix, setPrefix] = React.useState(() => {
    if (backup) return backup.prefix || "";
    const conn = connections.find((c) => c.id === initialConn);
    return conn?.prefix ? `${conn.prefix.replace(/\/+$/, "")}/` : "backups/";
  });
  const [intervalMinutes, setIntervalMinutes] = React.useState(String(backup?.intervalMinutes || 60));
  const [enabled, setEnabled] = React.useState(backup ? backup.enabled : true);
  const [error, setError] = React.useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({});
  const [saving, setSaving] = React.useState(false);
  const [pickerOpen, setPickerOpen] = React.useState(false);
  const nameRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    const t = window.setTimeout(() => nameRef.current?.focus(), 60);
    return () => window.clearTimeout(t);
  }, []);

  const selectedConn = connections.find((c) => c.id === connectionId) || null;
  const selectedHost = hosts.find((h) => h.id === hostId) || null;

  const handleConnChange = (nextId: string) => {
    setConnectionId(nextId);
    if (!isEdit) {
      const conn = connections.find((c) => c.id === nextId);
      setPrefix(conn?.prefix ? `${conn.prefix.replace(/\/+$/, "")}/` : "");
    }
    setError(null);
  };

  const validate = (): boolean => {
    const fe: Record<string, string> = {};
    if (!name.trim()) fe.name = "请输入备份任务名称";
    else if (name.trim().length > 80) fe.name = "名称不能超过 80 个字符";
    if (!connectionId) fe.connectionId = "请选择对象存储连接";
    if (!hostId) fe.hostId = "请选择远程主机";
    if (!remotePath.trim()) fe.remotePath = "请输入远程源路径";
    else if (!remotePath.trim().startsWith("/")) fe.remotePath = "远程路径需为绝对路径（以 / 开头）";
    const n = Number(intervalMinutes);
    if (!Number.isInteger(n) || n < minInterval) fe.intervalMinutes = `间隔需为不少于 ${minInterval} 的整数（分钟）`;
    else if (n > 43200) fe.intervalMinutes = "间隔不能超过 43200 分钟（30 天）";
    setFieldErrors(fe);
    if (Object.keys(fe).length > 0) {
      setError("请检查表单中标红的字段");
      return false;
    }
    return true;
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (saving) return;
    if (!validate()) return;
    setSaving(true);
    setError(null);
    try {
      const payload: BackupInput = {
        name: name.trim(),
        enabled,
        connectionId,
        hostId,
        remotePath: remotePath.trim(),
        prefix: prefix.trim().replace(/^\/+/, ""),
        intervalMinutes: Number(intervalMinutes),
      };
      const res = isEdit
        ? await api<{ backup: BackupTask }>(`/api/storage/backups/${encodeURIComponent(backup!.id)}`, {
            method: "PATCH",
            body: JSON.stringify(payload),
          })
        : await api<{ backup: BackupTask }>("/api/storage/backups", {
            method: "POST",
            body: JSON.stringify(payload),
          });
      onSaved(res.backup, isEdit ? "edit" : "create");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <DialogPanel data-testid="backup-dialog" onOpenAutoFocus={(e) => e.preventDefault()}>
      <div className="flex shrink-0 items-center gap-3 border-b border-[rgba(148,178,255,0.1)] px-5 pb-3 pt-4">
        <div className="icon-tile size-9 shrink-0 rounded-xl text-violet-300">
          <CalendarClock className="size-4" />
        </div>
        <DialogHeader className="min-w-0 flex-1">
          <DialogTitle className="text-base">{isEdit ? "编辑定时备份任务" : "新建定时备份任务"}</DialogTitle>
          <DialogDescription className="truncate text-xs">按固定间隔把远程主机目录递归上传到对象存储前缀；首次运行时间为保存后经过一个间隔。</DialogDescription>
        </DialogHeader>
      </div>

      <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col" noValidate>
        <DialogBody className="space-y-3 px-5 py-3.5">
        {error ? (
          <div className="flex items-start gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" role="alert" data-testid="backup-form-error">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span>{error}</span>
          </div>
        ) : null}

        <div className="space-y-1.5">
          <Label htmlFor="backup-name">
            任务名称 <span className="text-rose-400">*</span>
          </Label>
          <Input
            id="backup-name"
            ref={nameRef}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
            placeholder="例如：每日备份 /var/www 到 R2"
            data-testid="input-backup-name"
            className={fieldErrors.name ? "border-rose-400/60" : ""}
            maxLength={80}
            autoComplete="off"
          />
          {fieldErrors.name ? <p className="text-xs text-rose-300">{fieldErrors.name}</p> : null}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="backup-connection">
              对象存储连接 <span className="text-rose-400">*</span>
            </Label>
            <select
              id="backup-connection"
              data-testid="input-backup-connection"
              value={connectionId}
              onChange={(e) => handleConnChange(e.target.value)}
              className={cn(
                "h-9 w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 text-sm text-slate-100 outline-none transition-colors hover:border-[rgba(148,178,255,0.28)] focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/15",
                fieldErrors.connectionId && "border-rose-400/60",
              )}
            >
              {connections.length === 0 ? <option value="">（暂无连接）</option> : null}
              {connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} · {c.bucket || "未设桶"}
                </option>
              ))}
            </select>
            {selectedConn ? (
              <p className="mono truncate text-[11px] text-slate-500">目标桶：{selectedConn.bucket || "未设置（需先编辑连接填写 Bucket）"}</p>
            ) : (
              <p className="text-[11px] text-amber-300/80">请先新建对象存储连接</p>
            )}
            {fieldErrors.connectionId ? <p className="text-xs text-rose-300">{fieldErrors.connectionId}</p> : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="backup-host">
              远程主机 <span className="text-rose-400">*</span>
            </Label>
            <select
              id="backup-host"
              data-testid="input-backup-host"
              value={hostId}
              onChange={(e) => {
                setHostId(e.target.value);
                setError(null);
              }}
              className={cn(
                "h-9 w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 text-sm text-slate-100 outline-none transition-colors hover:border-[rgba(148,178,255,0.28)] focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/15",
                fieldErrors.hostId && "border-rose-400/60",
              )}
            >
              {hosts.length === 0 ? <option value="">（暂无主机）</option> : null}
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name} · {h.username}@{h.host}
                </option>
              ))}
            </select>
            {selectedHost ? (
              <p className="mono truncate text-[11px] text-slate-500">
                {selectedHost.username}@{selectedHost.host}:{selectedHost.port}
              </p>
            ) : (
              <p className="text-[11px] text-amber-300/80">请先添加 SSH 主机</p>
            )}
            {fieldErrors.hostId ? <p className="text-xs text-rose-300">{fieldErrors.hostId}</p> : null}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="backup-remote-path">
              远程源路径（文件或目录） <span className="text-rose-400">*</span>
            </Label>
            <div className="flex items-center gap-1.5">
              <Input
                id="backup-remote-path"
                data-testid="input-backup-remote-path"
                value={remotePath}
                onChange={(e) => {
                  setRemotePath(e.target.value);
                  setError(null);
                }}
                placeholder="/var/www/html"
                className={cn("mono h-9 text-xs", fieldErrors.remotePath && "border-rose-400/60")}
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
                data-testid="backup-browse-remote"
              >
                <FolderOpen className="size-4" />
              </Button>
            </div>
            {fieldErrors.remotePath ? <p className="text-xs text-rose-300">{fieldErrors.remotePath}</p> : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="backup-prefix">目标前缀（对象存储）</Label>
            <div className="flex items-center gap-2">
              <span className="mono hidden h-9 shrink-0 items-center rounded-lg border border-white/[0.08] bg-black/25 px-2 text-[11px] text-slate-400 sm:inline-flex">
                {selectedConn?.bucket || "bucket"}/
              </span>
              <Input
                id="backup-prefix"
                data-testid="input-backup-prefix"
                value={prefix}
                onChange={(e) => setPrefix(e.target.value)}
                placeholder="backups/web-01/"
                className="mono h-9 text-xs"
                spellCheck={false}
                autoComplete="off"
              />
            </div>
            <p className="text-[11px] text-slate-500">每次备份都会覆盖写入同一前缀下的同名文件（增量按修改时间覆盖）。</p>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
          <div className="space-y-1.5">
            <Label htmlFor="backup-interval">
              间隔（分钟） <span className="text-rose-400">*</span>
            </Label>
            <div className="flex flex-wrap items-center gap-1.5">
              <Input
                id="backup-interval"
                type="number"
                min={minInterval}
                max={43200}
                step={1}
                value={intervalMinutes}
                onChange={(e) => {
                  setIntervalMinutes(e.target.value);
                  setError(null);
                }}
                data-testid="input-backup-interval"
                className={cn("mono h-9 w-[110px] text-xs", fieldErrors.intervalMinutes && "border-rose-400/60")}
              />
              {INTERVAL_PRESETS.filter((p) => p.value >= minInterval).map((p) => (
                <button
                  key={p.value}
                  type="button"
                  onClick={() => {
                    setIntervalMinutes(String(p.value));
                    setError(null);
                  }}
                  className={cn(
                    "rounded-full border px-2.5 py-1 text-[11px] transition-colors",
                    Number(intervalMinutes) === p.value
                      ? "border-cyan-400/50 bg-cyan-400/15 text-cyan-100"
                      : "border-[rgba(148,178,255,0.14)] bg-white/[0.02] text-slate-400 hover:border-cyan-400/40 hover:text-cyan-200",
                  )}
                >
                  {p.label}
                </button>
              ))}
            </div>
            {fieldErrors.intervalMinutes ? (
              <p className="text-xs text-rose-300">{fieldErrors.intervalMinutes}</p>
            ) : (
              <p className="text-[11px] text-slate-500">最短 {minInterval} 分钟；保存后经过一个间隔执行首次备份。</p>
            )}
          </div>

          <div className="flex items-center justify-between gap-4 rounded-xl border border-[rgba(148,178,255,0.12)] bg-[rgba(148,178,255,0.03)] px-3.5 py-2.5 sm:min-w-[180px]">
            <div>
              <Label htmlFor="backup-enabled" className="cursor-pointer text-[13px] text-slate-200">
                启用自动备份
              </Label>
              <p className="mt-0.5 text-[11px] text-slate-500">{enabled ? "调度器将按间隔自动执行" : "仅保存，不自动运行"}</p>
            </div>
            <Switch id="backup-enabled" checked={enabled} onCheckedChange={setEnabled} data-testid="switch-backup-enabled" aria-label="启用自动备份" />
          </div>
        </div>
        </DialogBody>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[rgba(148,178,255,0.1)] bg-[#070c1a]/60 px-5 py-3 backdrop-blur">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving} data-testid="btn-cancel-backup">
            取消
          </Button>
          <Button type="button" onClick={() => void handleSubmit()} disabled={saving} data-testid="btn-save-backup" className="gap-1.5">
            {saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
            {saving ? "保存中…" : isEdit ? "保存修改" : "创建任务"}
          </Button>
        </div>
      </form>

      <RemotePathPicker
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        hostId={hostId}
        hostName={selectedHost?.name}
        initialPath={remotePath || "/"}
        allowFiles
        title="选择备份源文件或目录"
        onPick={(p) => {
          setRemotePath(p);
          setError(null);
          setPickerOpen(false);
        }}
      />
    </DialogPanel>
  );
}
