"use client";

import * as React from "react";
import {
  AlertTriangle,
  ChevronUp,
  File as FileIcon,
  Folder,
  FolderOpen,
  HardDriveDownload,
  Home,
  Loader2,
  RefreshCw,
  Server,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { RemoteListEntry, RemoteListResponse } from "@/lib/storage/types";
import { STORAGE_KIND_META, formatBytes, formatShortTime, objectFileKind, parentPrefix } from "./ui-utils";

export type NotifyFn = (msg: string, type?: "info" | "success" | "error") => void;

/** 统一的通知出口：外壳传入 onNotify 时走外壳（sonner），独立渲染时直接 toast */
export function useNotify(onNotify?: NotifyFn): NotifyFn {
  return React.useCallback(
    (msg: string, type: "info" | "success" | "error" = "info") => {
      if (onNotify) onNotify(msg, type);
      else if (type === "success") toast.success(msg);
      else if (type === "error") toast.error(msg);
      else toast.info(msg);
    },
    [onNotify],
  );
}

/** 失败 toast（带重试 action）；有 onNotify 时同时调用以保持壳层一致 */
export function notifyErrorWithRetry(
  onNotify: NotifyFn | undefined,
  message: string,
  retry?: () => void,
  description?: string,
): void {
  if (!onNotify) {
    toast.error(message, {
      description,
      action: retry ? { label: "重试", onClick: retry } : undefined,
    });
    return;
  }
  onNotify(message, "error");
  if (retry) {
    toast.error(message, {
      description,
      action: { label: "重试", onClick: retry },
    });
  }
}

/* ---------------------------- 对象类型图标 ---------------------------- */

export function ObjectKindTile({ name, isFolder, className }: { name: string; isFolder?: boolean; className?: string }) {
  const kind = objectFileKind(name, isFolder);
  const meta = STORAGE_KIND_META[kind] || STORAGE_KIND_META.other;
  const Icon = meta.icon;
  return (
    <span
      className={cn("inline-flex size-8 shrink-0 items-center justify-center rounded-lg", className)}
      style={{
        color: meta.color,
        backgroundColor: isFolder ? "rgba(56,189,248,0.10)" : `${meta.color}1a`,
        boxShadow: isFolder ? "inset 0 0 0 1px rgba(56,189,248,0.16)" : "inset 0 0 0 1px rgba(255,255,255,0.04)",
      }}
      aria-hidden="true"
    >
      <Icon className="size-[58%]" strokeWidth={1.9} fill={isFolder ? "currentColor" : "none"} fillOpacity={0.22} />
    </span>
  );
}

/* ---------------------------- 通用确认对话框 ---------------------------- */

export interface StorageConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: React.ReactNode;
  confirmText?: string;
  cancelText?: string;
  destructive?: boolean;
  loading?: boolean;
  icon?: React.ReactNode;
  onConfirm: () => void | Promise<void>;
  testId?: string;
  confirmTestId?: string;
  cancelTestId?: string;
  children?: React.ReactNode;
}

export function StorageConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmText = "确认",
  cancelText = "取消",
  destructive = true,
  loading = false,
  icon,
  onConfirm,
  testId = "storage-delete-dialog",
  confirmTestId = "btn-confirm-storage-delete",
  cancelTestId = "btn-cancel-storage-delete",
  children,
}: StorageConfirmDialogProps) {
  const [busy, setBusy] = React.useState(false);
  const isBusy = busy || loading;
  const handleConfirm = async () => {
    if (isBusy) return;
    try {
      setBusy(true);
      await onConfirm();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (!isBusy ? onOpenChange(next) : undefined)}>
      <DialogContent className="max-w-md" data-testid={testId}>
        <DialogHeader>
          <div className="mb-2 flex items-center gap-3">
            <div
              className={cn(
                "flex size-10 shrink-0 items-center justify-center rounded-xl border",
                destructive
                  ? "border-rose-400/30 bg-rose-500/15 text-rose-300"
                  : "border-cyan-400/30 bg-cyan-500/15 text-cyan-300",
              )}
            >
              {icon || <AlertTriangle className="size-5" />}
            </div>
            <DialogTitle>{title}</DialogTitle>
          </div>
          {description ? <DialogDescription className="leading-relaxed">{description}</DialogDescription> : null}
        </DialogHeader>
        {children}
        <DialogFooter className="mt-2">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isBusy} data-testid={cancelTestId}>
            {cancelText}
          </Button>
          <Button variant={destructive ? "destructive" : "default"} onClick={handleConfirm} disabled={isBusy} data-testid={confirmTestId}>
            {isBusy && <Loader2 className="size-4 animate-spin" />}
            {confirmText}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------------------- 远程目录选择器 ---------------------------- */

export interface RemotePathPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  hostName?: string;
  initialPath?: string;
  /** 选择当前目录（用于目标目录）或某个文件（用于源文件） */
  allowFiles?: boolean;
  title?: string;
  onPick: (path: string, kind: "dir" | "file") => void;
}

export function RemotePathPicker({ open, onOpenChange, hostId, hostName, initialPath, allowFiles, title, onPick }: RemotePathPickerProps) {
  const [path, setPath] = React.useState(initialPath || "/");
  const [data, setData] = React.useState<RemoteListResponse | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const load = React.useCallback(
    async (target: string) => {
      if (!hostId) return;
      setLoading(true);
      setError(null);
      try {
        const res = await api<RemoteListResponse>(`/api/storage/remote/list?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(target)}`);
        setData(res);
        setPath(res.path);
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setLoading(false);
      }
    },
    [hostId],
  );

  // 打开时重置并加载
  React.useEffect(() => {
    if (!open) return;
    setData(null);
    setPath(initialPath || "/");
    void load(initialPath || "/");
  }, [open, hostId, initialPath, load]);

  const go = (next: string) => void load(next);
  const entries: RemoteListEntry[] = data?.entries || [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPanel data-testid="remote-path-picker">
        <div className="flex shrink-0 items-center gap-3 border-b border-[rgba(148,178,255,0.1)] px-5 pb-3 pt-4">
          <div className="icon-tile size-9 shrink-0 rounded-xl text-cyan-300">
            <Server className="size-4" />
          </div>
          <DialogHeader className="min-w-0 flex-1">
            <DialogTitle className="truncate text-base">{title || "选择远程路径"}</DialogTitle>
            <DialogDescription className="truncate text-xs">
              {hostName ? `${hostName} · ` : ""}
              <span className="mono">{path}</span>
            </DialogDescription>
          </DialogHeader>
        </div>

        <DialogBody className="space-y-2.5 px-5 py-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-8 text-slate-300"
            onClick={() => go(data?.parent || parentPrefix(path) || "/")}
            disabled={loading || path === "/"}
            aria-label="上一级目录"
            title="上一级"
            data-testid="remote-picker-up"
          >
            <ChevronUp className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-8 text-slate-300"
            onClick={() => go(data?.home || "/")}
            disabled={loading || !data?.home || path === data.home}
            aria-label="主目录"
            title="主目录"
          >
            <Home className="size-4" />
          </Button>
          <div className="scrollbar-thin flex min-w-0 flex-1 items-center gap-1 overflow-x-auto rounded-lg border border-white/[0.06] bg-black/25 px-2 py-1 text-xs">
            <HardDriveDownload className="size-3.5 shrink-0 text-slate-500" />
            <span className="mono truncate text-slate-300">{path}</span>
          </div>
          <Button
            variant="secondary"
            size="icon-sm"
            className="size-8"
            onClick={() => go(path)}
            disabled={loading}
            aria-label="刷新目录"
            title="刷新"
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
          </Button>
        </div>

        <div className="scrollbar-thin h-[min(300px,40dvh)] min-h-[180px] overflow-y-auto rounded-xl border border-white/[0.07] bg-black/20">
          {error ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center" role="alert">
              <AlertTriangle className="size-5 text-rose-300" />
              <div className="text-xs text-rose-200">{error}</div>
              <Button size="sm" variant="secondary" onClick={() => go(path)}>
                重试
              </Button>
            </div>
          ) : loading && !data ? (
            <div className="flex h-full items-center justify-center">
              <Spinner label="正在读取远程目录…" />
            </div>
          ) : !data ? (
            <div className="flex h-full items-center justify-center text-xs text-slate-500">请选择一台已保存的主机</div>
          ) : entries.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-1.5 text-center text-xs text-slate-500">
              <FolderOpen className="size-6 text-slate-600" />
              这个目录是空的
              <button type="button" className="text-cyan-300 hover:underline" onClick={() => onPick(path, "dir")}>
                选择当前目录
              </button>
            </div>
          ) : (
            <ul className="p-1.5">
              {entries.map((entry) => {
                const isDir = entry.type === "dir";
                return (
                  <li key={entry.path}>
                    <button
                      type="button"
                      disabled={!isDir && !allowFiles}
                      onClick={() => {
                        if (isDir) go(entry.path);
                        else if (allowFiles) onPick(entry.path, "file");
                      }}
                      data-testid={`remote-picker-entry-${entry.name}`}
                      className={cn(
                        "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors",
                        isDir || allowFiles ? "text-slate-200 hover:bg-white/[0.06] hover:text-cyan-100" : "cursor-default text-slate-500",
                      )}
                    >
                      {isDir ? <Folder className="size-4 shrink-0 text-sky-400" /> : <FileIcon className="size-4 shrink-0 text-slate-500" />}
                      <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                      {!isDir ? <span className="mono shrink-0 text-[11px] text-slate-500">{formatBytes(entry.size)}</span> : null}
                      <span className="mono hidden shrink-0 text-[11px] text-slate-600 sm:inline">{formatShortTime(new Date(entry.mtime).toISOString())}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        </DialogBody>

        <DialogFooter className="shrink-0 border-t border-[rgba(148,178,255,0.08)] bg-[#070c1a]/60 px-5 py-3 backdrop-blur">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            onClick={() => onPick(path, "dir")}
            disabled={!data || loading}
            data-testid="remote-picker-select"
          >
            选择当前目录
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  );
}
