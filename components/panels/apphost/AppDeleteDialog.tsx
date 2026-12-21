"use client";

import * as React from "react";
import { AlertTriangle, FolderX, Loader2, ShieldAlert, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { apphostApi, errMsg, isSafeDeleteDir, type AppApiError, type AppInfo, type DeleteAppResponse } from "./types";

export interface AppDeleteDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  app: AppInfo | null;
  onDeleted: (name: string, filesDeleted: boolean) => void;
  onNotify: (msg: string, type?: "info" | "success" | "error") => void;
}

export function AppDeleteDialog({ open, onOpenChange, hostId, app, onDeleted, onNotify }: AppDeleteDialogProps) {
  const [deleteFiles, setDeleteFiles] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const safeDir = isSafeDeleteDir(app?.cwd);

  React.useEffect(() => {
    if (open) {
      setDeleteFiles(false);
      setError(null);
      setDeleting(false);
    }
  }, [open, app?.name]);

  const handleConfirm = async () => {
    if (!app || !hostId || deleting) return;
    setDeleting(true);
    setError(null);
    try {
      const res = await apphostApi<DeleteAppResponse>("/apps/delete", {
        method: "POST",
        body: JSON.stringify({
          hostId,
          name: app.name,
          deleteFiles: deleteFiles && safeDir,
        }),
      });
      onNotify(
        res.filesDeleted ? `应用「${app.name}」及目录已删除` : `应用「${app.name}」已删除`,
        "success",
      );
      onDeleted(app.name, res.filesDeleted);
    } catch (err) {
      const e = err as AppApiError;
      const msg = errMsg(err);
      setError(e.details ? `${msg}\n${e.details}` : msg);
      onNotify(`删除应用失败：${msg}`, "error");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !deleting && onOpenChange(v)}>
      <DialogPanel data-testid="app-delete-dialog" className="max-w-md">
        <DialogHeader className="px-5 pb-2 pt-5 sm:px-6">
          <div className="flex items-start gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-rose-500/25 to-red-500/10 text-rose-300 ring-1 ring-inset ring-rose-400/30">
              <Trash2 className="size-5" />
            </span>
            <div className="min-w-0">
              <DialogTitle className="text-base">删除应用 · {app?.displayName || app?.name}</DialogTitle>
              <DialogDescription className="mt-1.5 text-xs leading-relaxed">
                将停止并移除 systemd 服务{' '}
                <span className="mono text-rose-200">nebula-app-{app?.name}.service</span>、环境文件与本地元数据，此操作不可恢复。
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <DialogBody className="space-y-3 px-5 py-3 sm:px-6">
          <div className="space-y-1 rounded-xl border border-white/[0.07] bg-[#080e1e]/70 px-3 py-2.5 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-500">应用目录</span>
              <span className="mono truncate text-slate-300" title={app?.cwd}>
                {app?.cwd || "-"}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-500">服务单元</span>
              <span className="mono truncate text-slate-300">{app?.unitName || `nebula-app-${app?.name}.service`}</span>
            </div>
          </div>

          <label
            className={cn(
              "flex items-start gap-2.5 rounded-xl border px-3 py-2.5 transition-colors",
              safeDir
                ? "cursor-pointer border-rose-400/25 bg-rose-500/[0.06] hover:border-rose-400/45"
                : "cursor-not-allowed border-white/[0.06] bg-white/[0.02] opacity-75",
            )}
          >
            <input
              type="checkbox"
              data-testid="checkbox-app-delete-files"
              checked={deleteFiles && safeDir}
              disabled={!safeDir || deleting}
              onChange={(e) => setDeleteFiles(e.target.checked)}
              className="mt-0.5 size-3.5 shrink-0 accent-rose-500 disabled:cursor-not-allowed"
            />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
                {safeDir ? <FolderX className="size-3.5 text-rose-300" /> : <ShieldAlert className="size-3.5 text-amber-300" />}
                同时删除应用目录
              </span>
              <span className="mt-1 block text-[10.5px] leading-relaxed text-slate-500" data-testid="app-delete-files-hint">
                {safeDir
                  ? `将递归删除 ${app?.cwd} 内的全部文件（仅允许删除 /opt/nebula-apps/ 下的目录）`
                  : "该应用目录不在 /opt/nebula-apps/ 下，为防止误删已禁用；如需删除请手动通过终端/文件管理清理"}
              </span>
            </span>
          </label>

          {error ? (
            <div className="flex items-start gap-2 rounded-xl border border-rose-400/35 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200" data-testid="app-delete-error">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <pre className="mono min-w-0 flex-1 whitespace-pre-wrap break-all">{error}</pre>
            </div>
          ) : null}
        </DialogBody>

        <DialogFooter className="px-5 pb-5 pt-2 sm:px-6">
          <Button type="button" variant="secondary" size="sm" data-testid="btn-app-delete-cancel" onClick={() => onOpenChange(false)} disabled={deleting}>
            取消
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            data-testid="btn-app-delete-confirm"
            onClick={() => void handleConfirm()}
            disabled={deleting}
            className="min-w-[96px]"
          >
            {deleting ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
            {deleting ? "删除中…" : "确认删除"}
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  );
}

export default AppDeleteDialog;
