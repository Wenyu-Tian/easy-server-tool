"use client";

import * as React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  DatabaseBackup,
  Download,
  FileText,
  HardDrive,
  Info,
  Loader2,
  RefreshCw,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "@/components/ui/dialog";
import { api, errorMessage } from "@/lib/api";
import { cn, formatBytes, formatDateTime, formatRelativeTime, formatUptime } from "@/lib/utils";

/* ------------------------------ types ------------------------------ */

export interface SystemBackup {
  name: string;
  path: string;
  size: number;
  createdAt: string;
}

export interface SystemBackupPolicy {
  intervalHours: number;
  keep: number;
  checkMinutes?: number;
  enabled?: boolean;
}

export interface SystemBackupsResponse {
  backups: SystemBackup[];
  policy: SystemBackupPolicy;
  lastBackupAt?: string;
  backupCount?: number;
}

export interface SystemInfoResponse {
  version: string;
  goVersion: string;
  os: string;
  arch: string;
  pid: number;
  startedAt: string;
  uptimeSec: number;
  dataDir: string;
  dbPath: string;
  dbSizeBytes: number;
  walSizeBytes: number;
  counts: Record<string, number>;
  backup: {
    count?: number;
    keep?: number;
    intervalHours?: number;
    lastBackupAt?: string;
  };
}

interface SystemLogsResponse {
  lines: string[];
  files: { name: string; size: number }[];
  level: string;
  format: string;
}

const POLL_MS = 30_000;

/* ------------------------------ main card ------------------------------ */

export function SystemBackupCard() {
  const [data, setData] = React.useState<SystemBackupsResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [refreshing, setRefreshing] = React.useState(false);
  const [backingUp, setBackingUp] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const [restoreTarget, setRestoreTarget] = React.useState<SystemBackup | null>(null);
  const [restoring, setRestoring] = React.useState(false);
  const [deleteTarget, setDeleteTarget] = React.useState<SystemBackup | null>(null);
  const [deleting, setDeleting] = React.useState(false);
  const [infoOpen, setInfoOpen] = React.useState(false);

  const aliveRef = React.useRef(true);

  const load = React.useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const res = await api<SystemBackupsResponse>("/api/system/backups");
      if (!aliveRef.current) return;
      setData(res);
      setError(null);
    } catch (err) {
      if (!aliveRef.current) return;
      setError(errorMessage(err));
    } finally {
      if (aliveRef.current) {
        setLoading(false);
        if (manual) setRefreshing(false);
      }
    }
  }, []);

  React.useEffect(() => {
    aliveRef.current = true;
    void load();
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void load();
    }, POLL_MS);
    return () => {
      aliveRef.current = false;
      window.clearInterval(timer);
    };
  }, [load]);

  const backups = data?.backups ?? [];
  const policy = data?.policy;
  const lastAt = data?.lastBackupAt || backups[0]?.createdAt || "";

  const handleBackupNow = async () => {
    if (backingUp) return;
    setBackingUp(true);
    try {
      const res = await api<{ backup: SystemBackup }>("/api/system/backups", {
        method: "POST",
        body: JSON.stringify({}),
      });
      toast.success("数据库备份已完成", { description: `${res.backup.name} · ${formatBytes(res.backup.size)}` });
      await load();
    } catch (err) {
      toast.error("立即备份失败", { description: errorMessage(err) });
    } finally {
      if (aliveRef.current) setBackingUp(false);
    }
  };

  const handleRestoreConfirm = async () => {
    if (!restoreTarget || restoring) return;
    setRestoring(true);
    try {
      const res = await api<{ ok: boolean; restored: string; preRestoreBackup?: string }>("/api/system/restore", {
        method: "POST",
        body: JSON.stringify({ backup: restoreTarget.name, confirm: true }),
      });
      toast.success("数据库已从备份恢复", {
        description: res.preRestoreBackup ? `恢复前快照：${res.preRestoreBackup}` : res.restored,
      });
      setRestoreTarget(null);
      await load();
    } catch (err) {
      toast.error("恢复失败", { description: errorMessage(err) });
    } finally {
      if (aliveRef.current) setRestoring(false);
    }
  };

  const handleDeleteConfirm = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await api<{ ok: boolean }>(`/api/system/backups/${encodeURIComponent(deleteTarget.name)}/delete`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      toast.success("备份已删除", { description: deleteTarget.name });
      setDeleteTarget(null);
      await load();
    } catch (err) {
      toast.error("删除备份失败", { description: errorMessage(err) });
    } finally {
      if (aliveRef.current) setDeleting(false);
    }
  };

  return (
    <>
      <Card
        data-testid="system-backup-card"
        className="overflow-hidden rounded-xl border-white/[0.07] bg-[#111318]/90 p-4 sm:p-5"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl border border-cyan-400/20 bg-cyan-400/10 text-cyan-300">
              <DatabaseBackup className="size-4" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-slate-100">数据备份</h2>
                {policy ? (
                  <Badge variant="secondary" className="text-[10px] font-normal">
                    每 {policy.intervalHours} 小时 · 保留 {policy.keep} 份
                  </Badge>
                ) : null}
              </div>
              <p className="mt-0.5 text-xs text-slate-400">
                最近备份：
                <span className="text-slate-200" data-testid="backup-last-at">
                  {lastAt ? `${formatRelativeTime(lastAt)}（${formatDateTime(lastAt)}）` : "暂无备份"}
                </span>
                <span className="mx-1.5 text-slate-600">·</span>
                共 <span className="tabular-nums text-slate-200">{backups.length}</span> 份 SQLite 快照
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-testid="btn-system-info"
              variant="outline"
              size="sm"
              onClick={() => setInfoOpen(true)}
            >
              <Info className="size-3.5" />
              系统信息
            </Button>
            <Button
              data-testid="btn-backup-refresh"
              variant="ghost"
              size="icon-sm"
              onClick={() => void load(true)}
              disabled={refreshing}
              aria-label="刷新备份列表"
            >
              <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
            </Button>
            <Button data-testid="btn-backup-now" size="sm" onClick={() => void handleBackupNow()} disabled={backingUp}>
              {backingUp ? <Loader2 className="size-3.5 animate-spin" /> : <DatabaseBackup className="size-3.5" />}
              {backingUp ? "备份中…" : "立即备份"}
            </Button>
          </div>
        </div>

        {error ? (
          <div className="mt-3 flex items-center gap-2 rounded-lg border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            <AlertTriangle className="size-3.5 shrink-0" />
            加载备份列表失败：{error}
          </div>
        ) : null}

        <div className="mt-4">
          {loading && !data ? (
            <Spinner label="正在读取备份列表…" />
          ) : backups.length === 0 ? (
            <div className="rounded-lg border border-dashed border-white/10 px-3 py-5 text-center text-xs text-slate-500">
              暂无备份。点击「立即备份」创建第一份 SQLite 一致性快照。
            </div>
          ) : (
            <ul className="divide-y divide-white/[0.05] overflow-hidden rounded-lg border border-white/[0.06] bg-[rgba(7,12,26,0.4)]">
              {backups.map((b) => (
                <li
                  key={b.name}
                  data-testid={`backup-row-${b.name}`}
                  className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <HardDrive className="size-3.5 shrink-0 text-slate-500" />
                    <div className="min-w-0">
                      <p className="mono truncate text-xs text-slate-200">{b.name}</p>
                      <p className="mt-0.5 text-[11px] text-slate-500">
                        <span className="tabular-nums">{formatBytes(b.size)}</span>
                        <span className="mx-1.5 text-slate-600">·</span>
                        {formatDateTime(b.createdAt)}
                        <span className="mx-1.5 text-slate-600">·</span>
                        {formatRelativeTime(b.createdAt)}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      data-testid={`btn-backup-download-${b.name}`}
                      variant="ghost"
                      size="icon-sm"
                      asChild
                      aria-label={`下载 ${b.name}`}
                      title="下载备份"
                    >
                      <a href={`/api/system/backups/${encodeURIComponent(b.name)}/download`} download={b.name}>
                        <Download className="size-3.5" />
                      </a>
                    </Button>
                    <Button
                      data-testid={`btn-backup-restore-${b.name}`}
                      variant="outline"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      onClick={() => setRestoreTarget(b)}
                    >
                      <RotateCcw className="size-3" />
                      恢复
                    </Button>
                    <Button
                      data-testid={`btn-backup-delete-${b.name}`}
                      variant="ghost"
                      size="icon-sm"
                      className="text-rose-300 hover:bg-rose-500/10 hover:text-rose-200"
                      onClick={() => setDeleteTarget(b)}
                      aria-label={`删除 ${b.name}`}
                      title="删除备份"
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Card>

      {/* 恢复确认对话框 */}
      <Dialog
        open={Boolean(restoreTarget)}
        onOpenChange={(open) => {
          if (!open && !restoring) setRestoreTarget(null);
        }}
      >
        <DialogPanel data-testid="backup-restore-dialog" className="max-w-md" onOpenAutoFocus={(e) => e.preventDefault()}>
          <div className="flex shrink-0 items-center gap-3 border-b border-[rgba(148,178,255,0.1)] px-5 pb-3 pt-4">
            <div className="icon-tile flex size-9 shrink-0 items-center justify-center rounded-xl border border-amber-400/20 bg-amber-400/10 text-amber-300">
              <RotateCcw className="size-4" />
            </div>
            <DialogHeader className="min-w-0 flex-1">
              <DialogTitle className="text-base">从备份恢复数据库</DialogTitle>
              <DialogDescription className="truncate text-xs">该操作会覆盖当前数据库，恢复前会自动保存一份快照。</DialogDescription>
            </DialogHeader>
          </div>
          <DialogBody className="space-y-3 px-5 py-3.5">
            <div className="flex items-start gap-2 rounded-xl border border-amber-400/25 bg-amber-400/10 px-3 py-2 text-xs text-amber-200">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span>
                当前数据库将被替换为备份 <span className="mono font-medium text-amber-100">{restoreTarget?.name}</span>
                （{restoreTarget ? formatBytes(restoreTarget.size) : ""}）。恢复期间正在运行的操作可能受到影响。
              </span>
            </div>
            <p className="text-xs text-slate-400">
              恢复前系统会自动把当前数据库备份为 <span className="mono text-slate-300">pre-restore-*.db</span>，如果恢复结果不符合预期，可以再次从该快照恢复。恢复完成后请刷新页面。
            </p>
          </DialogBody>
          <DialogFooter className="shrink-0 border-t border-[rgba(148,178,255,0.1)] px-5 py-3">
            <Button variant="outline" size="sm" onClick={() => setRestoreTarget(null)} disabled={restoring}>
              取消
            </Button>
            <Button
              data-testid="btn-backup-restore-confirm"
              variant="destructive"
              size="sm"
              onClick={() => void handleRestoreConfirm()}
              disabled={restoring}
            >
              {restoring ? <Loader2 className="size-3.5 animate-spin" /> : <CheckCircle2 className="size-3.5" />}
              {restoring ? "恢复中…" : "确认恢复"}
            </Button>
          </DialogFooter>
        </DialogPanel>
      </Dialog>

      {/* 删除确认对话框 */}
      <Dialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
      >
        <DialogPanel data-testid="backup-delete-dialog" className="max-w-md" onOpenAutoFocus={(e) => e.preventDefault()}>
          <div className="flex shrink-0 items-center gap-3 border-b border-[rgba(148,178,255,0.1)] px-5 pb-3 pt-4">
            <div className="icon-tile flex size-9 shrink-0 items-center justify-center rounded-xl border border-rose-400/20 bg-rose-400/10 text-rose-300">
              <Trash2 className="size-4" />
            </div>
            <DialogHeader className="min-w-0 flex-1">
              <DialogTitle className="text-base">删除备份</DialogTitle>
              <DialogDescription className="truncate text-xs">删除后无法找回该备份文件。</DialogDescription>
            </DialogHeader>
          </div>
          <DialogBody className="px-5 py-3.5">
            <p className="text-xs text-slate-300">
              确认删除备份 <span className="mono text-rose-200">{deleteTarget?.name}</span> 吗？
            </p>
          </DialogBody>
          <DialogFooter className="shrink-0 border-t border-[rgba(148,178,255,0.1)] px-5 py-3">
            <Button variant="outline" size="sm" onClick={() => setDeleteTarget(null)} disabled={deleting}>
              取消
            </Button>
            <Button
              data-testid="btn-backup-delete-confirm"
              variant="destructive"
              size="sm"
              onClick={() => void handleDeleteConfirm()}
              disabled={deleting}
            >
              {deleting ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
              {deleting ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogPanel>
      </Dialog>

      <SystemInfoDialog open={infoOpen} onOpenChange={setInfoOpen} />
    </>
  );
}

/* ------------------------------ system info + logs dialog ------------------------------ */

export function SystemInfoDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [info, setInfo] = React.useState<SystemInfoResponse | null>(null);
  const [logs, setLogs] = React.useState<SystemLogsResponse | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [level, setLevel] = React.useState("");

  const load = React.useCallback(async (lvl: string) => {
    setLoading(true);
    try {
      const q = new URLSearchParams({ lines: "200" });
      if (lvl) q.set("level", lvl);
      const [infoRes, logsRes] = await Promise.all([
        api<SystemInfoResponse>("/api/system/info"),
        api<SystemLogsResponse>(`/api/system/logs?${q.toString()}`),
      ]);
      setInfo(infoRes);
      setLogs(logsRes);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (!open) return;
    void load(level);
  }, [open, level, load]);

  const counts = info?.counts ?? {};

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPanel data-testid="system-info-dialog" className="max-w-2xl" onOpenAutoFocus={(e) => e.preventDefault()}>
        <div className="flex shrink-0 items-center gap-3 border-b border-[rgba(148,178,255,0.1)] px-5 pb-3 pt-4">
          <div className="icon-tile flex size-9 shrink-0 items-center justify-center rounded-xl border border-cyan-400/20 bg-cyan-400/10 text-cyan-300">
            <Info className="size-4" />
          </div>
          <DialogHeader className="min-w-0 flex-1">
            <DialogTitle className="text-base">系统信息与日志</DialogTitle>
            <DialogDescription className="truncate text-xs">运行环境、数据库统计与最近日志（来自 DATA_DIR/logs/nebula.log）。</DialogDescription>
          </DialogHeader>
        </div>
        <DialogBody className="space-y-4 px-5 py-3.5">
          {error ? (
            <div className="flex items-center gap-2 rounded-lg border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              <AlertTriangle className="size-3.5 shrink-0" />
              {error}
            </div>
          ) : null}
          {info ? (
            <section className="grid grid-cols-2 gap-2 sm:grid-cols-3" data-testid="system-info-grid">
              <InfoTile label="版本" value={info.version} />
              <InfoTile label="运行时长" value={formatUptime(info.uptimeSec)} />
              <InfoTile label="进程 PID" value={String(info.pid)} />
              <InfoTile label="Go 版本" value={info.goVersion} />
              <InfoTile label="平台" value={`${info.os}/${info.arch}`} />
              <InfoTile label="数据库" value={`${formatBytes(info.dbSizeBytes)}（WAL ${formatBytes(info.walSizeBytes)}）`} />
              <InfoTile label="主机" value={String(counts.hosts ?? 0)} />
              <InfoTile label="快捷命令" value={String(counts.snippets ?? 0)} />
              <InfoTile label="会话" value={String(counts.sessions ?? 0)} />
              <InfoTile label="审计事件" value={String(counts.auditEvents ?? 0)} />
              <InfoTile label="转发规则" value={String(counts.forwards ?? 0)} />
              <InfoTile label="对象存储" value={String(counts.storageConnections ?? 0)} />
              <div className="col-span-2 rounded-lg border border-white/[0.06] bg-[rgba(7,12,26,0.4)] px-3 py-2 sm:col-span-3">
                <p className="text-[11px] text-slate-500">数据目录：<span className="mono text-slate-300">{info.dataDir}</span></p>
                <p className="mt-1 break-all text-[11px] text-slate-500">数据库路径：<span className="mono text-slate-300">{info.dbPath}</span></p>
              </div>
            </section>
          ) : open && loading ? (
            <Spinner label="正在读取系统信息…" />
          ) : null}

          <section className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-300">
                <FileText className="size-3.5 text-cyan-300" />
                最近日志
                {logs ? <span className="text-[11px] font-normal text-slate-500">（{logs.lines.length} 行 · {logs.format.toUpperCase()}）</span> : null}
              </h3>
              <div className="flex items-center gap-1.5">
                {[
                  { v: "", label: "全部" },
                  { v: "info", label: "INFO" },
                  { v: "warn", label: "WARN" },
                  { v: "error", label: "ERROR" },
                ].map((opt) => (
                  <button
                    key={opt.v || "all"}
                    type="button"
                    onClick={() => setLevel(opt.v)}
                    className={cn(
                      "rounded-md border px-2 py-0.5 text-[10px] font-medium transition-colors",
                      level === opt.v
                        ? "border-cyan-400/40 bg-cyan-400/10 text-cyan-200"
                        : "border-white/[0.08] bg-white/[0.02] text-slate-400 hover:text-slate-200",
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="size-7"
                  onClick={() => void load(level)}
                  disabled={loading}
                  aria-label="刷新日志"
                >
                  <RefreshCw className={cn("size-3", loading && "animate-spin")} />
                </Button>
              </div>
            </div>
            <pre
              data-testid="system-logs-content"
              className="mono max-h-[240px] min-h-[120px] overflow-auto whitespace-pre-wrap break-all rounded-lg border border-white/[0.06] bg-[#05070f]/80 p-3 text-[11px] leading-relaxed text-slate-300 scrollbar-thin"
            >
              {logs && logs.lines.length > 0 ? logs.lines.join("\n") : "（暂无日志行）"}
            </pre>
          </section>
        </DialogBody>
        <DialogFooter className="shrink-0 border-t border-[rgba(148,178,255,0.1)] px-5 py-3">
          <Button data-testid="btn-system-info-close" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            关闭
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  );
}

function InfoTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-white/[0.06] bg-[rgba(15,23,44,0.5)] px-3 py-2">
      <p className="text-[10px] uppercase tracking-wide text-slate-500">{label}</p>
      <p className="mono mt-1 truncate text-xs text-slate-200" title={value}>
        {value}
      </p>
    </div>
  );
}

export default SystemBackupCard;
