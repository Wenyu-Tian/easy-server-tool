"use client";

import * as React from "react";
import {
  AlertTriangle,
  CheckSquare,
  DatabaseBackup,
  Download,
  FolderOpen,
  HardDrive,
  Info,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  Square,
  Trash2,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api, errorMessage } from "@/lib/api";
import { cn, formatBytes, formatDateTime, formatRelativeTime } from "@/lib/utils";
import { type OnSaved, Banner, Row, SectionTitle, type CenterEffective, type CenterSettings } from "@/components/settings/centerShared";

interface BackupItem {
  name: string;
  path: string;
  size: number;
  createdAt: string;
}

interface BackupsResponse {
  backups: BackupItem[];
  policy: { intervalHours: number; keep: number; checkMinutes?: number; enabled?: boolean };
  lastBackupAt?: string;
  backupCount?: number;
}

export function BackupSettings({
  settings,
  effective,
  onSaved,
}: {
  settings: CenterSettings;
  effective: CenterEffective;
  onSaved: OnSaved;
}) {
  const [data, setData] = React.useState<BackupsResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [refreshing, setRefreshing] = React.useState(false);
  const [creating, setCreating] = React.useState(false);
  const [uploading, setUploading] = React.useState(false);
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [batchAction, setBatchAction] = React.useState("download");
  const [busy, setBusy] = React.useState<string | null>(null);
  const [restoreTarget, setRestoreTarget] = React.useState<BackupItem | null>(null);
  const [restoring, setRestoring] = React.useState(false);
  const [deleteTarget, setDeleteTarget] = React.useState<BackupItem | null>(null);
  const [deleting, setDeleting] = React.useState(false);
  const [batchDeleteOpen, setBatchDeleteOpen] = React.useState(false);
  const [dirInput, setDirInput] = React.useState(settings.backup.dir || settings.general.defaultBackupDir || "");
  const [dirSaving, setDirSaving] = React.useState(false);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    setDirInput(settings.backup.dir || settings.general.defaultBackupDir || "");
  }, [settings.backup.dir, settings.general.defaultBackupDir]);

  const load = React.useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const res = await api<BackupsResponse>("/api/system/backups");
      setData(res);
      setSelected((prev) => new Set(Array.from(prev).filter((n) => (res.backups || []).some((b) => b.name === n))));
    } catch (err) {
      toast.error("读取备份列表失败", { description: errorMessage(err) });
    } finally {
      setLoading(false);
      if (manual) setRefreshing(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const backups = data?.backups ?? [];
  const filtered = backups;
  const policy = data?.policy;
  const lastAt = data?.lastBackupAt || backups[0]?.createdAt || "";

  const createBackup = async () => {
    if (creating) return;
    setCreating(true);
    try {
      const res = await api<{ backup: BackupItem }>("/api/system/backups", { method: "POST", body: JSON.stringify({}) });
      toast.success("备份已创建", { description: `${res.backup.name} · ${formatBytes(res.backup.size)}` });
      await load();
    } catch (err) {
      toast.error("创建备份失败", { description: errorMessage(err) });
    } finally {
      setCreating(false);
    }
  };

  const uploadFile = async (file: File | null) => {
    if (!file) return;
    const lower = file.name.toLowerCase();
    if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
      toast.error("暂不支持 .tar.gz 备份上传", { description: "请上传 .db 格式的 SQLite 备份文件" });
      return;
    }
    if (!lower.endsWith(".db")) {
      toast.error("仅支持 .db 格式的 SQLite 备份文件");
      return;
    }
    if (file.size > 64 * 1024 * 1024) {
      toast.error("备份文件不能超过 64MB");
      return;
    }
    setUploading(true);
    try {
      const res = await api<{ name: string; backup?: BackupItem }>("/api/settings/center/backup/upload", {
        method: "POST",
        body: file,
        headers: { "Content-Type": "application/octet-stream", "X-Backup-Name": file.name },
      });
      toast.success("备份文件已上传", { description: res.backup ? `${res.name} · ${formatBytes(res.backup.size)}` : res.name });
      await load();
    } catch (err) {
      toast.error("上传备份失败", { description: errorMessage(err) });
    } finally {
      setUploading(false);
    }
  };

  const toggleSelect = (name: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };
  const allSelected = filtered.length > 0 && filtered.every((b) => selected.has(b.name));
  const toggleAll = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allSelected) for (const b of filtered) next.delete(b.name);
      else for (const b of filtered) next.add(b.name);
      return next;
    });
  };

  const confirmRestore = async () => {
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
      setRestoring(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await api(`/api/system/backups/${encodeURIComponent(deleteTarget.name)}`, { method: "DELETE" });
      toast.success("备份已删除", { description: deleteTarget.name });
      setDeleteTarget(null);
      await load();
    } catch (err) {
      toast.error("删除备份失败", { description: errorMessage(err) });
    } finally {
      setDeleting(false);
    }
  };

  const confirmBatchDelete = async () => {
    const names = Array.from(selected);
    if (names.length === 0) return;
    setDeleting(true);
    let ok = 0;
    try {
      for (const name of names) {
        try {
          await api(`/api/system/backups/${encodeURIComponent(name)}`, { method: "DELETE" });
          ok++;
        } catch {
          /* continue */
        }
      }
      toast.success(`已删除 ${ok} 份备份`);
      setSelected(new Set());
      setBatchDeleteOpen(false);
      await load();
    } finally {
      setDeleting(false);
    }
  };

  const runBatch = () => {
    const names = Array.from(selected);
    if (names.length === 0) {
      toast.error("请先勾选要操作的备份");
      return;
    }
    if (batchAction === "delete") {
      setBatchDeleteOpen(true);
      return;
    }
    if (batchAction === "restore") {
      const target = backups.find((b) => b.name === names[0]);
      if (target) setRestoreTarget(target);
      return;
    }
    // download: open each download link sequentially
    for (const name of names) {
      const a = document.createElement("a");
      a.href = `/api/system/backups/${encodeURIComponent(name)}/download`;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    toast.success(`已开始下载 ${names.length} 份备份`);
  };

  const saveDir = async () => {
    const dir = dirInput.trim();
    if (dir && (!dir.startsWith("/") || dir.includes(".."))) {
      toast.error("备份目录必须是绝对路径且不能包含 ..");
      return;
    }
    setDirSaving(true);
    try {
      const res = await api<{ settings: CenterSettings; effective: CenterEffective; warnings?: string[] }>("/api/settings/center/backup", {
        method: "PATCH",
        body: JSON.stringify({ dir }),
      });
      onSaved(res.settings, res.effective, res.warnings);
      toast.success(dir ? "默认备份目录已更新" : "已恢复默认备份目录", { description: res.effective.backupDir });
      await load();
    } catch (err) {
      toast.error("保存备份目录失败", { description: errorMessage(err) });
    } finally {
      setDirSaving(false);
    }
  };

  return (
    <div data-testid="settings-section-backup" className="space-y-4">
      <div className="glass-panel settings-card p-4 sm:p-5">
        <SectionTitle
          icon={<DatabaseBackup className="size-3.5" />}
          title="备份还原"
          desc="创建 / 上传 / 下载 / 删除 / 恢复 SQLite 数据库备份；恢复前会自动保存一份 pre-restore 快照。"
          right={
            <>
              <Badge variant="secondary">
                每 {policy?.intervalHours ?? 24} 小时 · 保留 {policy?.keep ?? 7} 份
              </Badge>
              <Button variant="ghost" size="icon-sm" data-testid="settings-btn-refresh-backups" onClick={() => void load(true)} disabled={refreshing} aria-label="刷新备份列表">
                <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
              </Button>
            </>
          }
        />

        <div className="mb-3 grid gap-2 sm:grid-cols-3" data-testid="settings-backup-summary">
          <div className="rounded-xl border border-[rgba(148,178,255,0.1)] bg-[rgba(148,178,255,0.03)] px-3 py-2">
            <div className="text-[10px] uppercase tracking-wide text-slate-500">最近备份</div>
            <div className="mt-0.5 truncate text-xs text-slate-200" data-testid="settings-backup-last-at">
              {lastAt ? `${formatRelativeTime(lastAt)}（${formatDateTime(lastAt)}）` : "暂无备份"}
            </div>
          </div>
          <div className="rounded-xl border border-[rgba(148,178,255,0.1)] bg-[rgba(148,178,255,0.03)] px-3 py-2">
            <div className="text-[10px] uppercase tracking-wide text-slate-500">备份数量</div>
            <div className="mono mt-0.5 text-xs text-slate-200">{backups.length} 份</div>
          </div>
          <div className="rounded-xl border border-[rgba(148,178,255,0.1)] bg-[rgba(148,178,255,0.03)] px-3 py-2 min-w-0">
            <div className="text-[10px] uppercase tracking-wide text-slate-500">当前备份目录</div>
            <div className="mono mt-0.5 truncate text-xs text-slate-200" title={effective.backupDir}>{effective.backupDir || "默认"}</div>
          </div>
        </div>

        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Button size="sm" data-testid="settings-btn-create-backup" onClick={() => void createBackup()} disabled={creating}>
            {creating ? <Loader2 className="size-3.5 animate-spin" /> : <DatabaseBackup className="size-3.5" />}
            {creating ? "备份中…" : "创建备份"}
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".db,application/octet-stream,application/vnd.sqlite3"
            className="hidden"
            data-testid="settings-input-backup-file"
            onChange={(e) => {
              const f = e.target.files?.[0] || null;
              void uploadFile(f);
              e.target.value = "";
            }}
          />
          <Button variant="outline" size="sm" data-testid="settings-btn-upload-backup" onClick={() => fileInputRef.current?.click()} disabled={uploading}>
            {uploading ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
            {uploading ? "上传中…" : "上传文件"}
          </Button>
          <span className="text-[11px] text-slate-500">上传格式为 SQLite .db 备份文件（.tar.gz 暂不支持，上传会提示说明）</span>
        </div>

        <div className="overflow-x-auto rounded-xl border border-[rgba(148,178,255,0.1)]">
          <table className="w-full min-w-[680px] text-left text-xs" data-testid="settings-backups-table">
            <thead className="bg-[rgba(148,178,255,0.04)] text-[11px] text-slate-500">
              <tr>
                <th className="w-8 px-2.5 py-2">
                  <button type="button" onClick={toggleAll} aria-label="全选备份" data-testid="settings-backups-select-all" className="text-slate-400 hover:text-slate-200">
                    {allSelected ? <CheckSquare className="size-3.5" /> : <Square className="size-3.5" />}
                  </button>
                </th>
                <th className="px-2.5 py-2 font-medium">备份名称</th>
                <th className="px-2.5 py-2 font-medium">状态</th>
                <th className="px-2.5 py-2 font-medium">备份文件</th>
                <th className="px-2.5 py-2 font-medium">创建时间</th>
                <th className="px-2.5 py-2 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {loading && !data ? (
                <tr>
                  <td colSpan={6} className="px-3 py-10 text-center text-slate-500">正在读取备份列表…</td>
                </tr>
              ) : backups.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-3 py-12 text-center" data-testid="settings-backups-empty">
                    <div className="mx-auto mb-2 flex size-12 items-center justify-center rounded-2xl border border-dashed border-[rgba(148,178,255,0.18)] text-slate-500">
                      <HardDrive className="size-5" />
                    </div>
                    <div className="text-slate-400">您的列表为空，您可以创建第一份备份</div>
                  </td>
                </tr>
              ) : (
                filtered.map((b) => (
                  <tr key={b.name} className="border-t border-[rgba(148,178,255,0.08)] hover:bg-[rgba(148,178,255,0.03)]" data-testid="settings-backup-row" data-name={b.name}>
                    <td className="px-2.5 py-2">
                      <button type="button" onClick={() => toggleSelect(b.name)} aria-label={`选择 ${b.name}`} data-testid="settings-backup-select" className="text-slate-400 hover:text-cyan-200">
                        {selected.has(b.name) ? <CheckSquare className="size-3.5 text-cyan-300" /> : <Square className="size-3.5" />}
                      </button>
                    </td>
                    <td className="mono px-2.5 py-2 text-slate-200">
                      <div className="flex items-center gap-1.5">
                        <HardDrive className="size-3.5 shrink-0 text-slate-500" />
                        <span className="truncate">{b.name}</span>
                      </div>
                    </td>
                    <td className="px-2.5 py-2">
                      <Badge variant="success">已完成</Badge>
                    </td>
                    <td className="mono px-2.5 py-2 text-slate-300">
                      {formatBytes(b.size)}
                    </td>
                    <td className="px-2.5 py-2 text-slate-400">
                      {formatDateTime(b.createdAt)}
                      <span className="ml-1 text-[10px] text-slate-500">· {formatRelativeTime(b.createdAt)}</span>
                    </td>
                    <td className="px-2.5 py-2">
                      <div className="flex items-center justify-end gap-1">
                        <Button variant="ghost" size="icon-sm" className="size-7" asChild title="下载" aria-label={`下载 ${b.name}`}>
                          <a href={`/api/system/backups/${encodeURIComponent(b.name)}/download`} download={b.name} data-testid="settings-btn-download-backup">
                            <Download className="size-3.5" />
                          </a>
                        </Button>
                        <Button variant="outline" size="sm" className="h-7 px-2 text-[11px]" data-testid="settings-btn-restore-backup" onClick={() => setRestoreTarget(b)}>
                          <RotateCcw className="size-3" />
                          恢复
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="size-7 text-rose-300 hover:bg-rose-500/10"
                          data-testid="settings-btn-delete-backup"
                          onClick={() => setDeleteTarget(b)}
                          aria-label={`删除 ${b.name}`}
                          title="删除"
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[rgba(148,178,255,0.08)] pt-3">
          <label className="flex items-center gap-2 text-xs text-slate-400">
            <input type="checkbox" className="accent-cyan-400" checked={allSelected} onChange={toggleAll} data-testid="settings-backups-bottom-select-all" />
            已选 {selected.size} 项
          </label>
          <select
            data-testid="settings-select-backup-batch"
            value={batchAction}
            onChange={(e) => setBatchAction(e.target.value)}
            className="field-input h-8 w-40 py-1 text-xs"
          >
            <option value="download">批量下载</option>
            <option value="restore">批量恢复（首个）</option>
            <option value="delete">批量删除</option>
          </select>
          <Button size="sm" variant="outline" data-testid="settings-btn-backup-batch" onClick={runBatch}>
            批量操作
          </Button>
        </div>

        <ul className="mt-3 list-disc space-y-1 pl-4 text-[11px] leading-relaxed text-slate-500">
          <li>备份为 SQLite 一致性快照，默认保存在 <span className="mono">数据目录/backups</span>，可通过上方默认备份目录修改。</li>
          <li>恢复会覆盖当前数据库并自动创建 <span className="mono">pre-restore-*.db</span> 快照，建议恢复后刷新页面。</li>
          <li>上传的备份文件需为合法的 SQLite 数据库（校验文件头与完整性）；<span className="mono">.tar.gz</span> 打包备份本版本暂不支持上传还原。</li>
          <li>参考产品中「9.5 以前版本备份」与整机迁移不适用于本项目，未提供。</li>
        </ul>
      </div>

      <div className="glass-panel settings-card p-4 sm:p-5">
        <SectionTitle icon={<FolderOpen className="size-3.5" />} title="默认备份目录" desc="留空使用数据目录下的 backups；修改后新的备份将写入该目录。" />
        <Row label="备份目录" hint={`当前生效：${effective.backupDir || "默认"}（目录需为绝对路径，第一次备份时自动创建）。`}>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              data-testid="settings-input-backup-dir"
              value={dirInput}
              onChange={(e) => setDirInput(e.target.value)}
              placeholder="留空使用默认 backups 目录"
              className="min-w-0 flex-1 sm:max-w-sm"
            />
            <Button size="sm" data-testid="settings-btn-save-backup-dir" onClick={() => void saveDir()} disabled={dirSaving}>
              {dirSaving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
              保存
            </Button>
          </div>
        </Row>
        <Banner tone="info">
          <span className="inline-flex items-center gap-1.5">
            <Info className="size-3.5" /> 备份文件为本地文件，请确保备份目录所在磁盘有足够空间并做好异地备份。
          </span>
        </Banner>
      </div>

      {/* 恢复确认 */}
      <Dialog open={Boolean(restoreTarget)} onOpenChange={(open) => !open && !restoring && setRestoreTarget(null)}>
        <DialogPanel data-testid="settings-backup-restore-dialog" className="max-w-md" onOpenAutoFocus={(e) => e.preventDefault()}>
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
                {restoreTarget ? `（${formatBytes(restoreTarget.size)}）` : ""}。恢复期间正在运行的操作可能受到影响。
              </span>
            </div>
            <p className="text-xs text-slate-400">恢复完成后请刷新页面。如恢复结果不符合预期，可再次从 pre-restore 快照恢复。</p>
          </DialogBody>
          <DialogFooter className="shrink-0 border-t border-[rgba(148,178,255,0.1)] px-5 py-3">
            <Button variant="outline" size="sm" onClick={() => setRestoreTarget(null)} disabled={restoring}>
              取消
            </Button>
            <Button variant="destructive" size="sm" data-testid="settings-btn-confirm-restore-backup" onClick={() => void confirmRestore()} disabled={restoring}>
              {restoring ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
              {restoring ? "恢复中…" : "确认恢复"}
            </Button>
          </DialogFooter>
        </DialogPanel>
      </Dialog>

      {/* 删除确认 */}
      <Dialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && !deleting && setDeleteTarget(null)}>
        <DialogPanel data-testid="settings-backup-delete-dialog" className="max-w-md" onOpenAutoFocus={(e) => e.preventDefault()}>
          <DialogHeader className="px-5 pb-3 pt-4">
            <DialogTitle className="text-base">删除备份</DialogTitle>
            <DialogDescription className="mt-1 text-xs">
              确认删除备份 <span className="mono text-rose-200">{deleteTarget?.name}</span> 吗？删除后无法找回该备份文件。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="px-5 pb-4">
            <Button variant="outline" size="sm" onClick={() => setDeleteTarget(null)} disabled={deleting}>
              取消
            </Button>
            <Button variant="destructive" size="sm" data-testid="settings-btn-confirm-delete-backup" onClick={() => void confirmDelete()} disabled={deleting}>
              {deleting ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
              {deleting ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogPanel>
      </Dialog>

      {/* 批量删除确认 */}
      <Dialog open={batchDeleteOpen} onOpenChange={(open) => !open && !deleting && setBatchDeleteOpen(false)}>
        <DialogPanel className="max-w-md" onOpenAutoFocus={(e) => e.preventDefault()}>
          <DialogHeader className="px-5 pb-3 pt-4">
            <DialogTitle className="text-base">批量删除备份</DialogTitle>
            <DialogDescription className="mt-1 text-xs">确认删除已选中的 {selected.size} 份备份吗？删除后无法找回。</DialogDescription>
          </DialogHeader>
          <DialogFooter className="px-5 pb-4">
            <Button variant="outline" size="sm" onClick={() => setBatchDeleteOpen(false)} disabled={deleting}>
              取消
            </Button>
            <Button variant="destructive" size="sm" data-testid="settings-btn-confirm-batch-delete-backups" onClick={() => void confirmBatchDelete()} disabled={deleting}>
              {deleting ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
              确认删除 {selected.size} 份
            </Button>
          </DialogFooter>
        </DialogPanel>
      </Dialog>
    </div>
  );
}

export default BackupSettings;
