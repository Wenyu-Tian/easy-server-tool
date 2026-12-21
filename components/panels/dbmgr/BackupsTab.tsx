"use client";

import * as React from "react";
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Clock,
  Database,
  Download,
  HardDriveDownload,
  Loader2,
  RefreshCw,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  type BackupInfo,
  type BackupResult,
  type BackupsResponse,
  type ConnCtx,
  type DatabaseInfo,
  type DatabasesResponse,
  type NotifyType,
  ctxQuery,
  dbRequest,
  downloadUrl,
  engineLabel,
  errMsg,
  formatBytes,
  formatTime,
  selectClass,
} from "./types";

export function BackupsTab({
  ctx,
  refreshTick,
  onNotify,
  favoriteDb,
}: {
  ctx: ConnCtx;
  refreshTick: number;
  onNotify: (msg: string, type?: NotifyType) => void;
  favoriteDb?: string;
}) {
  const [backups, setBackups] = React.useState<BackupInfo[]>([]);
  const [databases, setDatabases] = React.useState<DatabaseInfo[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [tick, setTick] = React.useState(0);
  const [lastResult, setLastResult] = React.useState<{ kind: "backup" | "restore"; text: string; ok: boolean } | null>(null);
  const aliveRef = React.useRef(true);
  React.useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [bRes, dRes] = await Promise.all([
        dbRequest<BackupsResponse>("GET", `/backups${ctxQuery(ctx)}`),
        dbRequest<DatabasesResponse>("GET", `/databases${ctxQuery(ctx)}`).catch(() => null),
      ]);
      if (!aliveRef.current) return;
      setBackups(bRes.backups || []);
      setDatabases(dRes?.databases || []);
    } catch (err) {
      if (!aliveRef.current) return;
      setError(errMsg(err));
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, [ctx.hostId, ctx.engine, ctx.sid]);

  React.useEffect(() => {
    void load();
  }, [load, refreshTick, tick]);

  React.useEffect(() => {
    setLastResult(null);
  }, [ctx.hostId, ctx.engine, ctx.sid]);

  /* ------------------------------ 创建备份 ------------------------------ */
  const [createOpen, setCreateOpen] = React.useState(false);
  const [createDb, setCreateDb] = React.useState("");
  const [compress, setCompress] = React.useState(true);
  const [createError, setCreateError] = React.useState("");
  const [creating, setCreating] = React.useState(false);

  const openCreate = () => {
    const preferred =
      favoriteDb && databases.some((d) => d.name === favoriteDb && !d.isSystem)
        ? favoriteDb
        : databases.find((d) => !d.isSystem)?.name || "";
    setCreateDb(preferred);
    setCompress(true);
    setCreateError("");
    setCreateOpen(true);
  };

  const submitCreate = async () => {
    if (creating) return;
    if (!createDb) {
      setCreateError("请选择要备份的数据库");
      return;
    }
    setCreating(true);
    setCreateError("");
    try {
      const res = await dbRequest<BackupResult>("POST", "/backup", {
        hostId: ctx.hostId,
        engine: ctx.engine,
        sid: ctx.sid,
        database: createDb,
        compress,
      });
      setCreateOpen(false);
      setLastResult({
        kind: "backup",
        ok: true,
        text: `备份完成：${res.file}（${res.sizeHuman || formatBytes(res.sizeBytes)}，耗时 ${res.durationMs} ms）`,
      });
      onNotify(`数据库「${createDb}」备份完成`, "success");
      setTick((t) => t + 1);
    } catch (err) {
      setCreateError(errMsg(err));
    } finally {
      setCreating(false);
    }
  };

  /* ------------------------------ 恢复 ------------------------------ */
  const [restoreTarget, setRestoreTarget] = React.useState<BackupInfo | null>(null);
  const [restoreError, setRestoreError] = React.useState("");
  const [restoring, setRestoring] = React.useState(false);
  const [restoreDb, setRestoreDb] = React.useState("");

  const openRestore = (b: BackupInfo) => {
    setRestoreTarget(b);
    setRestoreDb(b.database && databases.some((d) => d.name === b.database) ? b.database : (databases.find((d) => !d.isSystem)?.name || b.database));
    setRestoreError("");
  };

  const confirmRestore = async () => {
    if (!restoreTarget || restoring) return;
    if (!restoreDb) {
      setRestoreError("请选择恢复目标数据库");
      return;
    }
    setRestoring(true);
    setRestoreError("");
    try {
      const res = await dbRequest<{ ok: boolean; durationMs?: number }>("POST", "/restore", {
        hostId: ctx.hostId,
        engine: ctx.engine,
        sid: ctx.sid,
        database: restoreDb,
        file: restoreTarget.file,
        confirm: true,
      });
      setRestoreTarget(null);
      setLastResult({ kind: "restore", ok: true, text: `已从 ${restoreTarget.file} 恢复到数据库「${restoreDb}」（耗时 ${res.durationMs ?? 0} ms）` });
      onNotify(`备份已恢复到数据库「${restoreDb}」`, "success");
      setTick((t) => t + 1);
    } catch (err) {
      setRestoreError(errMsg(err));
    } finally {
      setRestoring(false);
    }
  };

  /* ------------------------------ 删除 ------------------------------ */
  const [deleteTarget, setDeleteTarget] = React.useState<BackupInfo | null>(null);
  const [deleteError, setDeleteError] = React.useState("");
  const [deleting, setDeleting] = React.useState(false);

  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError("");
    try {
      await dbRequest("POST", "/backup/delete", {
        hostId: ctx.hostId,
        engine: ctx.engine,
        sid: ctx.sid,
        file: deleteTarget.file,
      });
      onNotify(`备份文件「${deleteTarget.file}」已删除`, "success");
      setDeleteTarget(null);
      setTick((t) => t + 1);
    } catch (err) {
      setDeleteError(errMsg(err));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="db-backups-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-cyan-400/25 bg-cyan-400/[0.07] px-2.5 py-1 text-[11px] text-cyan-200">
            <Archive className="size-3.5" />
            {engineLabel(ctx.engine)} 备份
          </span>
          <span>
            共 <span className="mono font-semibold text-slate-200">{backups.length}</span> 个备份
          </span>
          <span className="mono hidden text-[10.5px] text-slate-500 sm:inline">/var/backups/nebula-db</span>
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" variant="secondary" onClick={() => setTick((t) => t + 1)} disabled={loading} data-testid="btn-db-backups-refresh">
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            刷新
          </Button>
          <Button type="button" size="sm" onClick={openCreate} data-testid="btn-db-backup-create">
            <HardDriveDownload className="size-3.5" />
            备份当前数据库
          </Button>
        </div>
      </div>

      {lastResult ? (
        <div
          data-testid="db-backup-last-result"
          className={cn(
            "flex items-start gap-2 rounded-xl border px-3.5 py-2.5 text-xs",
            lastResult.ok ? "border-emerald-400/30 bg-emerald-400/[0.07] text-emerald-100" : "border-rose-400/30 bg-rose-500/[0.08] text-rose-100",
          )}
        >
          {lastResult.ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-300" /> : <AlertTriangle className="mt-0.5 size-4 shrink-0 text-rose-300" />}
          <span className="mono break-all">{lastResult.text}</span>
        </div>
      ) : null}

      {error ? (
        <div className="flex items-start gap-2.5 rounded-xl border border-rose-400/30 bg-rose-500/[0.08] px-3.5 py-3 text-xs text-rose-100" data-testid="db-backups-error">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-rose-300" />
          <div className="min-w-0 flex-1">
            <div className="break-words font-medium">加载备份列表失败：{error}</div>
            <Button type="button" size="sm" variant="secondary" className="mt-2 h-7" onClick={() => void load()}>
              <RefreshCw className="size-3.5" />
              重试
            </Button>
          </div>
        </div>
      ) : loading && backups.length === 0 ? (
        <div className="glass-subtle flex min-h-[200px] items-center justify-center gap-2 rounded-2xl text-sm text-slate-400" data-testid="db-backups-loading">
          <Loader2 className="size-4 animate-spin text-cyan-300" />
          正在读取备份列表…
        </div>
      ) : backups.length === 0 ? (
        <div className="glass-subtle flex min-h-[220px] flex-col items-center justify-center gap-2 rounded-2xl text-center" data-testid="db-backups-empty">
          <Archive className="size-9 text-slate-600" />
          <div className="text-sm font-medium text-slate-200">还没有备份文件</div>
          <div className="max-w-sm text-xs text-slate-500">
            点击「备份当前数据库」创建 {engineLabel(ctx.engine)} 数据库备份，文件保存在目标主机的 /var/backups/nebula-db 目录。
          </div>
          <Button type="button" size="sm" variant="secondary" className="mt-2" onClick={openCreate} data-testid="btn-db-backup-create-empty">
            <HardDriveDownload className="size-3.5" />
            备份当前数据库
          </Button>
        </div>
      ) : (
        <div className="glass-subtle overflow-hidden rounded-2xl">
          <div className="hidden grid-cols-[minmax(0,2fr)_minmax(0,1fr)_100px_150px_230px] gap-2 border-b border-white/[0.06] px-4 py-2 text-[11px] uppercase tracking-wider text-slate-500 lg:grid">
            <span>文件名</span>
            <span>所属数据库</span>
            <span>大小</span>
            <span>时间</span>
            <span className="text-right">操作</span>
          </div>
          <div className="divide-y divide-white/[0.05]">
            {backups.map((b) => (
              <div
                key={b.file}
                data-testid={`db-backup-row-${b.file}`}
                data-database={b.database}
                className="grid grid-cols-1 gap-2 px-4 py-3 transition-colors hover:bg-white/[0.03] lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_100px_150px_230px] lg:items-center"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-cyan-400/20 bg-cyan-400/[0.07] text-cyan-300">
                    <Archive className="size-3.5" />
                  </span>
                  <div className="min-w-0">
                    <div className="mono truncate text-[12px] font-medium text-slate-100" title={b.file}>{b.file}</div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-slate-500">
                      {b.compressed ? <Badge variant="info" className="px-1.5 py-0 text-[10px]">gzip</Badge> : <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">SQL</Badge>}
                      <span>nebula-db 备份</span>
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 text-xs text-slate-300">
                  <Database className="size-3.5 text-slate-500" />
                  <span className="mono truncate">{b.database || "—"}</span>
                </div>
                <div className="mono text-xs text-slate-300" title={`${b.sizeBytes} 字节`}>{b.sizeHuman || formatBytes(b.sizeBytes)}</div>
                <div className="mono flex items-center gap-1.5 text-[11px] text-slate-400">
                  <Clock className="size-3 text-slate-500" />
                  {formatTime(b.mtime)}
                </div>
                <div className="flex flex-wrap items-center gap-1.5 lg:justify-end">
                  <a
                    href={downloadUrl(ctx, b.file)}
                    download={b.file}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-[rgba(148,178,255,0.14)] bg-[rgba(148,178,255,0.08)] px-2 text-[11px] font-medium text-slate-100 transition-colors hover:border-cyan-400/40 hover:text-cyan-100"
                    data-testid={`btn-db-backup-download-${b.file}`}
                    title="下载备份文件"
                  >
                    <Download className="size-3.5" />
                    下载
                  </a>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-7 gap-1 px-2 text-[11px]"
                    onClick={() => openRestore(b)}
                    data-testid={`btn-db-backup-restore-${b.file}`}
                    title="恢复备份到数据库"
                  >
                    <RotateCcw className="size-3.5" />
                    恢复
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 gap-1 px-2 text-[11px] text-rose-300/80 hover:bg-rose-500/10 hover:text-rose-200"
                    onClick={() => {
                      setDeleteError("");
                      setDeleteTarget(b);
                    }}
                    data-testid={`btn-db-backup-delete-${b.file}`}
                    title="删除备份文件"
                  >
                    <Trash2 className="size-3.5" />
                    删除
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 创建备份对话框 */}
      <Dialog open={createOpen} onOpenChange={(o) => !creating && setCreateOpen(o)}>
        <DialogContent className="max-w-md" data-testid="db-backup-create-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <span className="flex size-8 items-center justify-center rounded-lg border border-cyan-400/25 bg-cyan-400/10 text-cyan-300">
                <HardDriveDownload className="size-4" />
              </span>
              备份数据库
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3.5">
            <div className="space-y-1.5">
              <Label htmlFor="db-backup-database">数据库 *</Label>
              <select
                id="db-backup-database"
                className={cn(selectClass, "mono")}
                value={createDb}
                onChange={(e) => setCreateDb(e.target.value)}
                data-testid="select-db-backup-database"
              >
                <option value="">请选择数据库…</option>
                {databases.map((d) => (
                  <option key={d.name} value={d.name}>
                    {d.name}
                    {d.isSystem ? "（系统库）" : ""} · {d.sizeHuman}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5">
              <div>
                <div className="text-xs font-medium text-slate-200">gzip 压缩</div>
                <div className="mt-0.5 text-[11px] text-slate-500">
                  {ctx.engine === "postgresql" ? "pg_dump --inserts --clean" : "mysqldump --single-transaction --routines --triggers"} · {compress ? ".sql.gz" : ".sql"}
                </div>
              </div>
              <Switch checked={compress} onCheckedChange={setCompress} data-testid="switch-db-backup-compress" aria-label="gzip 压缩" />
            </div>
            <div className="rounded-lg border border-white/[0.07] bg-white/[0.02] px-3 py-2 text-[11px] leading-relaxed text-slate-500">
              备份文件将保存至目标主机 <span className="mono text-slate-300">/var/backups/nebula-db/</span>（目录权限 0700，文件权限 0600），文件名格式{" "}
              <span className="mono text-slate-300">nebula-db-&lt;数据库&gt;-&lt;时间戳&gt;.sql.gz</span>。
            </div>
            {createError ? (
              <div data-testid="db-backup-create-error" className="flex items-start gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span className="break-words">{createError}</span>
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)} disabled={creating} data-testid="btn-db-backup-cancel">
              取消
            </Button>
            <Button type="button" onClick={() => void submitCreate()} disabled={creating} data-testid="btn-db-backup-submit">
              {creating ? <Loader2 className="size-3.5 animate-spin" /> : <HardDriveDownload className="size-3.5" />}
              {creating ? "正在备份…" : "开始备份"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 恢复确认框 */}
      <Dialog open={Boolean(restoreTarget)} onOpenChange={(o) => !restoring && setRestoreTarget(o ? restoreTarget : null)}>
        <DialogContent className="max-w-md" data-testid="db-backup-restore-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base text-amber-100">
              <span className="flex size-8 items-center justify-center rounded-lg border border-amber-400/30 bg-amber-500/10 text-amber-300">
                <RotateCcw className="size-4" />
              </span>
              恢复备份
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3 text-sm text-slate-300">
            <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2 text-xs">
              <div className="text-slate-500">备份文件</div>
              <div className="mono mt-0.5 break-all text-slate-100">{restoreTarget?.file}</div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="db-restore-database">恢复到数据库</Label>
              <select
                id="db-restore-database"
                className={cn(selectClass, "mono")}
                value={restoreDb}
                onChange={(e) => setRestoreDb(e.target.value)}
                data-testid="select-db-restore-database"
              >
                <option value="">请选择数据库…</option>
                {databases.map((d) => (
                  <option key={d.name} value={d.name}>
                    {d.name}
                    {d.isSystem ? "（系统库）" : ""}
                  </option>
                ))}
              </select>
            </div>
            <div className="rounded-lg border border-rose-400/25 bg-rose-500/[0.08] px-3 py-2 text-xs leading-relaxed text-rose-200/90">
              警告：恢复操作将覆盖目标数据库「<span className="mono">{restoreDb || "—"}</span>」中同名的现有表与数据（执行 DROP + 重新创建并导入）。此操作不可撤销，请确认已做好当前数据备份。
            </div>
            {restoreError ? (
              <div data-testid="db-backup-restore-error" className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                {restoreError}
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setRestoreTarget(null)} disabled={restoring} data-testid="btn-db-backup-restore-cancel">
              取消
            </Button>
            <Button type="button" variant="destructive" onClick={() => void confirmRestore()} disabled={restoring || !restoreDb} data-testid="btn-db-backup-restore-confirm">
              {restoring ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
              {restoring ? "正在恢复…" : "确认恢复"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除确认框 */}
      <Dialog open={Boolean(deleteTarget)} onOpenChange={(o) => !deleting && setDeleteTarget(o ? deleteTarget : null)}>
        <DialogContent className="max-w-md" data-testid="db-backup-delete-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base text-rose-100">
              <span className="flex size-8 items-center justify-center rounded-lg border border-rose-400/30 bg-rose-500/10 text-rose-300">
                <Trash2 className="size-4" />
              </span>
              删除备份
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3 text-sm text-slate-300">
            <p>确定要删除备份文件吗？</p>
            <div className="mono break-all rounded-lg border border-white/[0.07] bg-white/[0.02] px-3 py-2 text-xs text-slate-100">{deleteTarget?.file}</div>
            <div className="text-xs text-rose-200/80">删除后无法恢复该备份文件。</div>
            {deleteError ? (
              <div data-testid="db-backup-delete-error" className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                {deleteError}
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setDeleteTarget(null)} disabled={deleting} data-testid="btn-db-backup-delete-cancel">
              取消
            </Button>
            <Button type="button" variant="destructive" onClick={() => void confirmDelete()} disabled={deleting} data-testid="btn-db-backup-delete-confirm">
              {deleting ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
