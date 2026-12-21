"use client";

import * as React from "react";
import {
  AlertTriangle,
  Archive,
  Clock,
  Download,
  HardDriveDownload,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  StickyNote,
  Trash2,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { errMsg, formatBytes, formatTime, wizApi, type BackupInfo, type NotifyType, type RestoreResult, type SiteRef, type WizardApiError } from "./types";

export interface BackupsTabProps {
  hostId: string;
  siteKey: string;
  backupVersion: number;
  selectedSites: SiteRef[];
  onNotify: (msg: string, type?: NotifyType) => void;
  onChanged: () => void;
  onGoBatch: () => void;
}

export function BackupsTab({ hostId, siteKey, backupVersion, selectedSites, onNotify, onChanged, onGoBatch }: BackupsTabProps) {
  const [backups, setBackups] = React.useState<BackupInfo[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [note, setNote] = React.useState("");
  const [creating, setCreating] = React.useState<"all" | "selected" | null>(null);
  const [restoring, setRestoring] = React.useState<string | null>(null);
  const [deleting, setDeleting] = React.useState<string | null>(null);
  const [downloading, setDownloading] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState<{ message: string; details?: string } | null>(null);
  const [lastRestore, setLastRestore] = React.useState<(RestoreResult & { mode: string }) | null>(null);

  const [restoreTarget, setRestoreTarget] = React.useState<BackupInfo | null>(null);
  const [restoreMode, setRestoreMode] = React.useState<"overwrite" | "skip-existing">("overwrite");
  const [deleteTarget, setDeleteTarget] = React.useState<BackupInfo | null>(null);

  const load = React.useCallback(
    async (opts: { silent?: boolean } = {}) => {
      if (!hostId) return;
      if (!opts.silent) setLoading(true);
      setError(null);
      try {
        const res = await wizApi<{ backups: BackupInfo[] }>(`/backups?hostId=${encodeURIComponent(hostId)}`);
        setBackups(res.backups || []);
      } catch (err) {
        setError(errMsg(err));
      } finally {
        setLoading(false);
      }
    },
    [hostId],
  );

  React.useEffect(() => {
    setBackups([]);
    setActionError(null);
    setLastRestore(null);
    void load();
  }, [hostId, load]);

  React.useEffect(() => {
    if (backupVersion > 0 && hostId) void load({ silent: true });
  }, [backupVersion, hostId, load]);

  const handleCreate = async (which: "all" | "selected") => {
    if (!hostId || creating) return;
    setCreating(which);
    setActionError(null);
    try {
      const body: Record<string, unknown> = { hostId, note: note.trim() };
      if (which === "selected") body.names = selectedSites;
      const res = await wizApi<{ ok: boolean; backup: BackupInfo }>("/backups/create", { method: "POST", body: JSON.stringify(body) });
      onNotify(`备份 ${res.backup.id} 创建成功（${res.backup.sites.length} 个站点）`, "success");
      setNote("");
      await load({ silent: true });
    } catch (err) {
      const e = err as WizardApiError;
      setActionError({ message: errMsg(err), details: e?.details });
      onNotify(`创建备份失败：${errMsg(err)}`, "error");
    } finally {
      setCreating(null);
    }
  };

  const handleRestore = async () => {
    if (!hostId || !restoreTarget || restoring) return;
    const target = restoreTarget;
    const mode = restoreMode;
    setRestoring(target.id);
    setActionError(null);
    setLastRestore(null);
    try {
      const res = await wizApi<RestoreResult>("/backups/restore", { method: "POST", body: JSON.stringify({ hostId, id: target.id, mode }) });
      setRestoreTarget(null);
      setLastRestore({ ...res, mode });
      onNotify(`已从备份 ${target.id} 恢复 ${res.restored.length} 个站点`, "success");
      onChanged();
      await load({ silent: true });
    } catch (err) {
      const e = err as WizardApiError;
      setRestoreTarget(null);
      setActionError({ message: errMsg(err), details: e?.details });
      onNotify(`恢复备份失败：${errMsg(err)}`, "error");
    } finally {
      setRestoring(null);
    }
  };

  const handleDelete = async () => {
    if (!hostId || !deleteTarget || deleting) return;
    const target = deleteTarget;
    setDeleting(target.id);
    setActionError(null);
    try {
      await wizApi<{ ok: boolean }>("/backups/delete", { method: "POST", body: JSON.stringify({ hostId, id: target.id }) });
      setDeleteTarget(null);
      onNotify(`备份 ${target.id} 已删除`, "success");
      await load({ silent: true });
    } catch (err) {
      const e = err as WizardApiError;
      setDeleteTarget(null);
      setActionError({ message: errMsg(err), details: e?.details });
      onNotify(`删除备份失败：${errMsg(err)}`, "error");
    } finally {
      setDeleting(null);
    }
  };

  const handleDownload = async (b: BackupInfo) => {
    if (!hostId || downloading) return;
    setDownloading(b.id);
    setActionError(null);
    try {
      const url = `/api/plugins/nginx-wizard/api/backups/download?hostId=${encodeURIComponent(hostId)}&id=${encodeURIComponent(b.id)}`;
      const res = await fetch(url, { headers: { "X-Requested-With": "XMLHttpRequest" } });
      if (!res.ok) {
        let msg = `下载失败（HTTP ${res.status}）`;
        try {
          const j = await res.json();
          if (j && typeof j.error === "string") msg = j.error;
        } catch {
          /* ignore */
        }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objUrl;
      a.download = `nebula-nginx-sites-${b.id}.tar.gz`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(objUrl), 3000);
      onNotify(`已开始下载备份 ${b.id}`, "success");
    } catch (err) {
      setActionError({ message: errMsg(err) });
      onNotify(`下载备份失败：${errMsg(err)}`, "error");
    } finally {
      setDownloading(null);
    }
  };

  return (
    <div className="space-y-3" data-testid="backups-tab">
      {/* 顶部操作卡 */}
      <div className="glass-subtle flex flex-col gap-3 rounded-2xl border border-white/[0.06] p-3.5 lg:flex-row lg:items-center lg:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
            <Archive className="size-4 text-violet-300" />
            站点配置备份
            <Badge variant="secondary">{backups.length} 份</Badge>
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            备份保存在目标主机 <span className="mono text-slate-400">/var/backups/nebula-nginx/&lt;时间戳&gt;/</span>（manifest.json + files/），最多保留最近 50 份。
          </div>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center lg:justify-end">
          <Input
            data-testid="input-backup-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="备份备注（可选）"
            aria-label="备份备注"
            maxLength={200}
            className="h-9 text-xs sm:w-[180px] lg:w-[200px]"
          />
          <Button
            type="button"
            size="sm"
            variant="violet"
            data-testid="btn-backup-create-all"
            disabled={!hostId || creating !== null}
            onClick={() => void handleCreate("all")}
            title="备份全部 Nginx 站点配置"
          >
            {creating === "all" ? <Loader2 className="size-3.5 animate-spin" /> : <HardDriveDownload className="size-3.5" />}
            立即备份全部站点
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="btn-backup-create-selected"
            disabled={!hostId || creating !== null || selectedSites.length === 0}
            onClick={() => void handleCreate("selected")}
            title={selectedSites.length === 0 ? "请先在「批量管理」中勾选站点" : `备份选中的 ${selectedSites.length} 个站点`}
          >
            {creating === "selected" ? <Loader2 className="size-3.5 animate-spin" /> : <Archive className="size-3.5" />}
            备份选中{selectedSites.length > 0 ? `（${selectedSites.length}）` : ""}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="btn-backup-refresh"
            disabled={loading}
            onClick={() => void load()}
            title="刷新备份列表"
            className="h-9 px-2"
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
          </Button>
        </div>
      </div>

      {actionError ? (
        <div className="rounded-2xl border border-rose-400/30 bg-rose-500/[0.07] p-3.5" data-testid="backups-error">
          <div className="flex items-start gap-2 text-xs text-rose-200">
            <XCircle className="mt-0.5 size-3.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="font-semibold">{actionError.message}</div>
              {actionError.details ? (
                <pre className="mono mt-1.5 max-h-[180px] overflow-auto whitespace-pre-wrap break-all rounded-lg bg-black/25 px-2.5 py-1.5 text-[11px] text-rose-200/80" data-testid="backups-error-details">
                  {actionError.details}
                </pre>
              ) : null}
            </div>
            <button type="button" className="rounded p-0.5 text-slate-400 hover:text-slate-100" aria-label="关闭错误" onClick={() => setActionError(null)}>
              <XCircle className="size-3.5" />
            </button>
          </div>
        </div>
      ) : null}

      {lastRestore ? (
        <div className="rounded-2xl border border-emerald-400/30 bg-emerald-400/[0.06] p-3.5 text-xs text-emerald-100" data-testid="restore-result">
          <div className="flex items-start gap-2">
            <RotateCcw className="mt-0.5 size-3.5 shrink-0 text-emerald-300" />
            <div className="min-w-0 flex-1">
              <div className="font-semibold">
                已从备份 <span className="mono">{lastRestore.backupId}</span> 恢复完成（{lastRestore.mode === "skip-existing" ? "跳过已存在" : "覆盖"}模式）
              </div>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {lastRestore.restored.length > 0 ? (
                  lastRestore.restored.map((n) => (
                    <span key={`r-${n}`} className="mono rounded-md bg-emerald-400/10 px-1.5 py-0.5 text-[10.5px] text-emerald-200 ring-1 ring-inset ring-emerald-400/25">
                      恢复 {n}
                    </span>
                  ))
                ) : (
                  <span className="text-[11px] text-slate-400">没有站点被恢复</span>
                )}
                {lastRestore.skipped.map((n) => (
                  <span key={`s-${n}`} className="mono rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[10.5px] text-slate-400 ring-1 ring-inset ring-white/10">
                    跳过 {n}
                  </span>
                ))}
              </div>
              <div className="mt-1.5 flex items-center gap-2 text-[11px] text-slate-400">
                <span>{lastRestore.reloaded ? "Nginx 已重新加载，配置已生效" : "Nginx 未运行或未重载"}</span>
                <button type="button" className="text-violet-300 underline-offset-2 hover:underline" onClick={onGoBatch} data-testid="btn-restore-go-batch">
                  查看站点列表
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* 备份列表 */}
      {loading && backups.length === 0 ? (
        <div className="glass-subtle flex min-h-[200px] items-center justify-center gap-2 rounded-2xl text-sm text-slate-400" data-testid="backups-loading">
          <Loader2 className="size-4 animate-spin text-violet-300" />
          正在读取备份列表…
        </div>
      ) : error && backups.length === 0 ? (
        <div className="glass-subtle flex min-h-[200px] flex-col items-center justify-center gap-2 rounded-2xl px-4 text-center" data-testid="backups-load-error">
          <AlertTriangle className="size-6 text-rose-300" />
          <div className="text-sm text-rose-100">加载备份列表失败</div>
          <div className="max-w-md break-all text-xs text-rose-200/80">{error}</div>
          <Button type="button" size="sm" variant="secondary" onClick={() => void load()}>
            <RefreshCw className="size-3.5" />
            重试
          </Button>
        </div>
      ) : backups.length === 0 ? (
        <div className="glass-subtle rounded-2xl" data-testid="backups-empty">
          <EmptyState
            compact
            icon={<History />}
            title="还没有站点备份"
            description="点击「立即备份全部站点」为目标主机上的全部 Nginx 站点配置创建一份可还原的备份；删除站点前建议先备份。"
          />
        </div>
      ) : (
        <div className="space-y-2" data-testid="backups-list">
          {backups.map((b) => (
            <div
              key={b.id}
              data-testid={`backup-card-${b.id}`}
              className="glass-subtle flex flex-col gap-3 rounded-2xl border border-white/[0.06] p-3.5 transition-colors hover:border-white/[0.12] lg:flex-row lg:items-center lg:justify-between"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="mono inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-slate-100" data-testid={`backup-id-${b.id}`}>
                    <Archive className="size-3.5 text-violet-300" />
                    {b.id}
                  </span>
                  <Badge variant="secondary">{b.sites.length} 个站点</Badge>
                  <Badge variant="outline">{formatBytes(b.sizeBytes)}</Badge>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
                  <span className="inline-flex items-center gap-1">
                    <Clock className="size-3" />
                    {formatTime(b.createdAt || b.id)}
                  </span>
                  {b.note ? (
                    <span className="inline-flex min-w-0 items-center gap-1" data-testid={`backup-note-${b.id}`}>
                      <StickyNote className="size-3 shrink-0" />
                      <span className="truncate">{b.note}</span>
                    </span>
                  ) : null}
                </div>
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {b.sites.slice(0, 10).map((s) => (
                    <span
                      key={`${s.scope}:${s.name}`}
                      className={cn(
                        "mono rounded-md px-1.5 py-px text-[10px] ring-1 ring-inset",
                        s.enabled ? "bg-emerald-400/[0.07] text-emerald-200/90 ring-emerald-400/20" : "bg-white/[0.04] text-slate-400 ring-white/10",
                      )}
                      title={`${s.scope} · ${s.enabled ? "已启用" : "已禁用"}`}
                    >
                      {s.name}
                    </span>
                  ))}
                  {b.sites.length > 10 ? <span className="text-[10px] text-slate-500">+{b.sites.length - 10}</span> : null}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  data-testid={`btn-backup-restore-${b.id}`}
                  disabled={restoring !== null || deleting !== null || b.sites.length === 0}
                  onClick={() => {
                    setRestoreMode("overwrite");
                    setRestoreTarget(b);
                  }}
                  title="从该备份恢复站点配置"
                >
                  {restoring === b.id ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5 text-emerald-300" />}
                  恢复
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  data-testid={`btn-backup-download-${b.id}`}
                  disabled={downloading !== null}
                  onClick={() => void handleDownload(b)}
                  title="下载 tar.gz 备份包"
                >
                  {downloading === b.id ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5 text-sky-300" />}
                  下载
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid={`btn-backup-delete-${b.id}`}
                  disabled={deleting !== null || restoring !== null}
                  onClick={() => setDeleteTarget(b)}
                  title="删除该备份"
                  className="text-rose-200 hover:bg-rose-500/10 hover:text-rose-100"
                >
                  {deleting === b.id ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
                  删除
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 恢复确认对话框 */}
      <Dialog open={Boolean(restoreTarget)} onOpenChange={(o) => !o && restoring === null && setRestoreTarget(null)}>
        <DialogContent data-testid="restore-dialog" className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-slate-50">
              <span className="flex size-8 items-center justify-center rounded-lg bg-emerald-400/12 text-emerald-300 ring-1 ring-inset ring-emerald-400/30">
                <RotateCcw className="size-4" />
              </span>
              从备份恢复站点配置
            </DialogTitle>
            <DialogDescription>
              备份 <span className="mono text-slate-300">{restoreTarget?.id}</span> 的配置将写回目标主机；恢复后自动执行 <span className="mono">nginx -t</span> 校验并重载 Nginx，若校验失败会回滚到恢复前状态。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2.5">
            <div>
              <div className="mb-1.5 text-xs font-medium text-slate-300">恢复模式</div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  data-testid="restore-mode-overwrite"
                  data-active={restoreMode === "overwrite" ? "true" : "false"}
                  onClick={() => setRestoreMode("overwrite")}
                  className={cn(
                    "rounded-xl border px-3 py-2 text-left text-xs transition-all",
                    restoreMode === "overwrite"
                      ? "border-emerald-400/50 bg-emerald-400/[0.1] text-emerald-100"
                      : "border-white/[0.08] bg-white/[0.02] text-slate-300 hover:border-white/[0.2]",
                  )}
                >
                  <div className="font-semibold">覆盖恢复</div>
                  <div className="mt-0.5 text-[10.5px] text-slate-400">用备份内容覆盖同名站点并还原启用状态</div>
                </button>
                <button
                  type="button"
                  data-testid="restore-mode-skip"
                  data-active={restoreMode === "skip-existing" ? "true" : "false"}
                  onClick={() => setRestoreMode("skip-existing")}
                  className={cn(
                    "rounded-xl border px-3 py-2 text-left text-xs transition-all",
                    restoreMode === "skip-existing"
                      ? "border-emerald-400/50 bg-emerald-400/[0.1] text-emerald-100"
                      : "border-white/[0.08] bg-white/[0.02] text-slate-300 hover:border-white/[0.2]",
                  )}
                >
                  <div className="font-semibold">跳过已存在</div>
                  <div className="mt-0.5 text-[10.5px] text-slate-400">仅恢复目标主机上缺失的站点，不覆盖现有配置</div>
                </button>
              </div>
            </div>
            <div>
              <div className="mb-1.5 text-xs font-medium text-slate-300">将恢复的站点（{restoreTarget?.sites.length ?? 0}）</div>
              <div className="scrollbar-thin max-h-[160px] space-y-1 overflow-y-auto rounded-xl border border-white/[0.07] bg-black/20 p-2" data-testid="restore-sites-list">
                {(restoreTarget?.sites || []).map((s) => (
                  <div key={`${s.scope}:${s.name}`} className="flex items-center justify-between gap-2 px-1 py-0.5 text-[11.5px]">
                    <span className="mono flex min-w-0 items-center gap-1.5 truncate text-slate-200">
                      <span className="text-slate-500">{s.scope === "conf.d" ? "conf.d" : "sites-available"}</span>
                      <span className="truncate">{s.name}</span>
                    </span>
                    <Badge variant={s.enabled ? "success" : "secondary"}>{s.enabled ? "启用" : "禁用"}</Badge>
                  </div>
                ))}
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" size="sm" variant="secondary" disabled={restoring !== null} onClick={() => setRestoreTarget(null)} data-testid="btn-restore-cancel">
              取消
            </Button>
            <Button type="button" size="sm" variant="success" disabled={restoring !== null} onClick={() => void handleRestore()} data-testid="btn-restore-confirm">
              {restoring ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
              {restoreMode === "overwrite" ? "覆盖恢复" : "跳过已存在并恢复"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除确认对话框 */}
      <Dialog open={Boolean(deleteTarget)} onOpenChange={(o) => !o && deleting === null && setDeleteTarget(null)}>
        <DialogContent data-testid="backup-delete-dialog" className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-rose-100">
              <span className="flex size-8 items-center justify-center rounded-lg bg-rose-500/15 text-rose-300 ring-1 ring-inset ring-rose-400/30">
                <Trash2 className="size-4" />
              </span>
              删除备份？
            </DialogTitle>
            <DialogDescription>
              将永久删除备份 <span className="mono text-slate-300">{deleteTarget?.id}</span>
              {deleteTarget ? `（包含 ${deleteTarget.sites.length} 个站点）` : ""}，此操作不可撤销。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" size="sm" variant="secondary" disabled={deleting !== null} onClick={() => setDeleteTarget(null)} data-testid="btn-backup-delete-cancel">
              取消
            </Button>
            <Button type="button" size="sm" variant="destructive" disabled={deleting !== null} onClick={() => void handleDelete()} data-testid="btn-backup-delete-confirm">
              {deleting ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default BackupsTab;
