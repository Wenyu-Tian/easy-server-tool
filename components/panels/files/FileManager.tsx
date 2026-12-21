"use client";

import * as React from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronUp,
  CloudUpload,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileArchive,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Home,
  Loader2,
  MoreHorizontal,
  Pencil,
  PencilLine,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  ShieldCheck,
  Trash2,
  Upload,
  X,
  XCircle,
  CheckCircle2,
  HardDriveDownload,
  MousePointerClick,
} from "lucide-react";
import { toast } from "sonner";
import type { HostPublic } from "@/lib/types";
import { api, errorMessage } from "@/lib/api";
import { cn, copyToClipboard } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Spinner } from "@/components/ui/spinner";
import { openContextMenu, type ContextMenuItem } from "@/components/common/ContextMenu";
import { KindIcon, KindLabel } from "./kind-icons";
import { FileEditorDialog } from "./FileEditorDialog";
import { FilePreviewDialog } from "./FilePreviewDialog";
import {
  ChmodDialog,
  CompressDialog,
  CopyMoveDialog,
  EXTRACTABLE_RE,
  ExtractDialog,
} from "./FileOpsDialogs";
import {
  fileKind,
  formatFullTime,
  formatMtime,
  formatRelative,
  formatSize,
  joinPath,
  parentPath,
  splitSegments,
  type RemoteEntry,
} from "./fileUtils";

export interface FileManagerProps {
  hostId: string;
  hostName?: string;
  hosts?: HostPublic[];
  initialPath?: string;
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

interface ListResponse {
  hostId: string;
  hostName: string;
  path: string;
  parent: string;
  home: string;
  isRoot: boolean;
  entries: RemoteEntry[];
  total: number;
}

type SortKey = "name" | "size" | "mtime";
type SortDir = "asc" | "desc";

type UploadStatus = "queued" | "uploading" | "success" | "error" | "cancelled";

interface UploadItem {
  id: string;
  file: File;
  name: string;
  size: number;
  loaded: number;
  status: UploadStatus;
  error?: string;
  path?: string;
}

interface UploadResponse {
  ok: boolean;
  count: number;
  uploaded: { name: string; path: string; size: number }[];
  failed: { name: string; path: string; error: string }[];
}

function uploadOne(
  hostId: string,
  dir: string,
  item: UploadItem,
  onProgress: (loaded: number) => void,
  registerAbort: (abort: () => void) => void,
): Promise<{ ok: boolean; path?: string; error?: string; cancelled?: boolean }> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    let cancelled = false;
    const done = (value: { ok: boolean; path?: string; error?: string; cancelled?: boolean }) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    xhr.open("POST", `/api/files/upload?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(dir)}`, true);
    xhr.setRequestHeader("X-Requested-With", "XMLHttpRequest");
    xhr.responseType = "text";
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) onProgress(ev.loaded);
    };
    xhr.onload = () => {
      let data: UploadResponse | { error?: string } | null = null;
      try {
        data = JSON.parse(xhr.responseText || "null");
      } catch {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && data && "results" in data) {
        const result = data as UploadResponse;
        const failed = result.failed?.[0];
        const uploaded = result.uploaded?.[0];
        if (failed && !uploaded) done({ ok: false, error: failed.error || "上传失败" });
        else done({ ok: true, path: uploaded?.path || joinPath(dir, item.name) });
      } else {
        const msg = data && "error" in data && data.error ? data.error : `上传失败（HTTP ${xhr.status}）`;
        done({ ok: false, error: msg });
      }
    };
    xhr.onerror = () => done({ ok: false, error: cancelled ? "已取消上传" : "网络错误：无法连接控制台服务", cancelled });
    xhr.onabort = () => done({ ok: false, error: "已取消上传", cancelled: true });
    registerAbort(() => {
      cancelled = true;
      try {
        xhr.abort();
      } catch {
        /* ignore */
      }
    });
    const form = new FormData();
    form.append("file", item.file, item.name);
    xhr.send(form);
  });
}

function triggerBrowserDownload(url: string) {
  const a = document.createElement("a");
  a.href = url;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    try {
      document.body.removeChild(a);
    } catch {
      /* ignore */
    }
  }, 1000);
}

export function FileManager({ hostId, hostName, hosts, initialPath, onNotify }: FileManagerProps) {
  const notify = React.useCallback(
    (msg: string, type: "info" | "success" | "error" = "info") => {
      if (onNotify) onNotify(msg, type);
      else if (type === "success") toast.success(msg);
      else if (type === "error") toast.error(msg);
      else toast.info(msg);
    },
    [onNotify],
  );

  const [activeHostId, setActiveHostId] = React.useState(hostId || "");
  React.useEffect(() => {
    if (!hostId || hostId === activeHostId) return;
    const t = setTimeout(() => setActiveHostId(hostId), 0);
    return () => clearTimeout(t);
  }, [hostId, activeHostId]);

  const activeHost = React.useMemo(() => {
    const found = hosts?.find((h) => h.id === activeHostId);
    if (found) return found;
    if (activeHostId && hostName && activeHostId === hostId) return { id: activeHostId, name: hostName } as HostPublic;
    return null;
  }, [hosts, activeHostId, hostId, hostName]);
  const displayHostName = activeHost?.name || hostName || "主机";

  const [path, setPath] = React.useState(initialPath || "");
  const [pathDraft, setPathDraft] = React.useState(initialPath || "");
  const [data, setData] = React.useState<ListResponse | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const [search, setSearch] = React.useState("");
  const [showHidden, setShowHidden] = React.useState(true);
  const [sortKey, setSortKey] = React.useState<SortKey>("name");
  const [sortDir, setSortDir] = React.useState<SortDir>("asc");
  const [selected, setSelected] = React.useState<Set<string>>(new Set());

  const [uploads, setUploads] = React.useState<UploadItem[]>([]);
  const [showUploads, setShowUploads] = React.useState(true);
  const abortMap = React.useRef<Map<string, () => void>>(new Map());

  const [dragActive, setDragActive] = React.useState(false);
  const dragDepth = React.useRef(0);

  // 对话框状态
  const [mkdirOpen, setMkdirOpen] = React.useState(false);
  const [mkdirName, setMkdirName] = React.useState("");
  const [mkdirBusy, setMkdirBusy] = React.useState(false);
  const [mkdirError, setMkdirError] = React.useState<string | null>(null);

  const [renameTarget, setRenameTarget] = React.useState<RemoteEntry | null>(null);
  const [renameName, setRenameName] = React.useState("");
  const [renameBusy, setRenameBusy] = React.useState(false);
  const [renameError, setRenameError] = React.useState<string | null>(null);

  const [deleteTargets, setDeleteTargets] = React.useState<RemoteEntry[] | null>(null);
  const [deleteBusy, setDeleteBusy] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState<string | null>(null);

  // 体验增强：预览 / 编辑 / 权限 / 压缩 / 解压 / 复制
  const [previewEntry, setPreviewEntry] = React.useState<RemoteEntry | null>(null);
  const [editEntry, setEditEntry] = React.useState<RemoteEntry | null>(null);
  const [chmodEntry, setChmodEntry] = React.useState<RemoteEntry | null>(null);
  const [compressEntries, setCompressEntries] = React.useState<RemoteEntry[] | null>(null);
  const [extractEntry, setExtractEntry] = React.useState<RemoteEntry | null>(null);
  const [copyEntries, setCopyEntries] = React.useState<RemoteEntry[] | null>(null);

  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const loadSeq = React.useRef(0);
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    const map = abortMap.current;
    return () => {
      mountedRef.current = false;
      map.forEach((abort) => abort());
      map.clear();
    };
  }, []);

  /* ------------------------------ 目录加载 ------------------------------ */
  const loadDir = React.useCallback(
    async (targetPath: string, opts: { silent?: boolean; initial?: boolean } = {}) => {
      const hid = activeHostId;
      if (!hid) return;
      const seq = ++loadSeq.current;
      if (opts.silent) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const qs = new URLSearchParams({ hostId: hid, showHidden: "1" });
        if (targetPath) qs.set("path", targetPath);
        const res = await api<ListResponse>(`/api/files/list?${qs.toString()}`);
        if (seq !== loadSeq.current || !mountedRef.current) return;
        setData(res);
        setPath(res.path);
        setPathDraft(res.path);
        setSelected(new Set());
        setSearch("");
      } catch (err) {
        if (seq !== loadSeq.current || !mountedRef.current) return;
        const msg = errorMessage(err);
        setError(msg);
        if (!opts.silent) {
          setData(null);
          setPathDraft(targetPath || path || "/");
        }
      } finally {
        if (seq === loadSeq.current && mountedRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [activeHostId, path],
  );

  // 主机或初始路径变化时重新加载
  React.useEffect(() => {
    if (!activeHostId) {
      const t = setTimeout(() => {
        setData(null);
        setPath("");
        setPathDraft("");
      }, 0);
      return () => clearTimeout(t);
    }
    const t = setTimeout(() => {
      setData(null);
      setSelected(new Set());
      setSearch("");
      void loadDir(initialPath || "", { initial: true });
    }, 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeHostId, initialPath]);

  const navigateTo = React.useCallback(
    (nextPath: string) => {
      if (!activeHostId) return;
      const clean = nextPath.trim() || "/";
      setSelected(new Set());
      setSearch("");
      // 记录当前目录，便于加载失败时回退
      void loadDir(clean);
    },
    [activeHostId, loadDir],
  );

  const refresh = React.useCallback(
    (silent = true) => {
      if (!activeHostId) return;
      void loadDir(path, { silent });
    },
    [activeHostId, loadDir, path],
  );

  /* ------------------------------ 派生列表 ------------------------------ */
  const visibleEntries = React.useMemo(() => {
    const list = data?.entries || [];
    const keyword = search.trim().toLowerCase();
    const filtered = list.filter((e) => {
      if (!showHidden && e.isHidden) return false;
      if (keyword && !e.name.toLowerCase().includes(keyword)) return false;
      return true;
    });
    const dirFactor = (e: RemoteEntry) => (e.type === "dir" ? 0 : 1);
    const dir = sortDir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      const df = dirFactor(a) - dirFactor(b);
      if (df !== 0) return df;
      let cmp = 0;
      if (sortKey === "name") cmp = a.name.localeCompare(b.name, "zh-CN", { numeric: true, sensitivity: "base" });
      else if (sortKey === "size") cmp = a.size - b.size;
      else cmp = a.mtime - b.mtime;
      if (cmp === 0) cmp = a.name.localeCompare(b.name, "zh-CN", { numeric: true, sensitivity: "base" });
      return cmp * dir;
    });
  }, [data, search, showHidden, sortKey, sortDir]);

  const hiddenCount = React.useMemo(() => (data?.entries || []).filter((e) => e.isHidden).length, [data]);

  const toggleSort = (key: SortKey) => {
    if (key === sortKey) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortKey(key);
      setSortDir(key === "mtime" || key === "size" ? "desc" : "asc");
    }
  };

  const sortIcon = (key: SortKey) => {
    if (key !== sortKey) return <ArrowUpDown className="size-3 opacity-45" />;
    return sortDir === "asc" ? <ArrowUp className="size-3 text-cyan-300" /> : <ArrowDown className="size-3 text-cyan-300" />;
  };

  const toggleSelect = (entryPath: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(entryPath)) next.delete(entryPath);
      else next.add(entryPath);
      return next;
    });
  };

  const allVisibleSelected = visibleEntries.length > 0 && visibleEntries.every((e) => selected.has(e.path));
  const toggleSelectAll = () => {
    setSelected((prev) => {
      if (allVisibleSelected) {
        const next = new Set(prev);
        visibleEntries.forEach((e) => next.delete(e.path));
        return next;
      }
      const next = new Set(prev);
      visibleEntries.forEach((e) => next.add(e.path));
      return next;
    });
  };

  const selectedEntries = React.useMemo(
    () => (data?.entries || []).filter((e) => selected.has(e.path)),
    [data, selected],
  );

  /* ------------------------------ 操作：下载 / 复制 ------------------------------ */
  const downloadEntry = React.useCallback(
    (entry: RemoteEntry) => {
      if (!activeHostId) return;
      const isDir = entry.type === "dir";
      const endpoint = isDir ? "/api/files/zip" : "/api/files/download";
      const url = `${endpoint}?hostId=${encodeURIComponent(activeHostId)}&path=${encodeURIComponent(entry.path)}`;
      triggerBrowserDownload(url);
      notify(isDir ? `正在打包下载「${entry.name}」…` : `开始下载「${entry.name}」`, "info");
    },
    [activeHostId, notify],
  );

  const copyPath = React.useCallback(
    async (entry: RemoteEntry) => {
      const ok = await copyToClipboard(entry.path);
      if (ok) notify(`已复制路径：${entry.path}`, "success");
      else notify("复制失败，请手动选择路径", "error");
    },
    [notify],
  );

  /* ------------------------------ 操作：预览 / 编辑 / 权限 / 压缩解压 / 复制 ------------------------------ */
  const openPreview = React.useCallback((entry: RemoteEntry) => {
    if (entry.type === "dir") return;
    setPreviewEntry(entry);
  }, []);

  const openEdit = React.useCallback((entry: RemoteEntry) => {
    if (entry.type === "dir") return;
    setEditEntry(entry);
  }, []);

  const openChmod = React.useCallback((entry: RemoteEntry) => {
    setChmodEntry(entry);
  }, []);

  const openCompress = React.useCallback((entries: RemoteEntry[]) => {
    if (!entries.length) return;
    const dirs = new Set(entries.map((e) => parentPath(e.path)));
    if (dirs.size > 1) {
      notify("所选项目必须位于同一目录下才能一起压缩", "error");
      return;
    }
    if (entries.some((e) => e.path === "/")) {
      notify("不能压缩根目录", "error");
      return;
    }
    setCompressEntries(entries);
  }, [notify]);

  const openExtract = React.useCallback((entry: RemoteEntry) => {
    if (entry.type === "dir" || !EXTRACTABLE_RE.test(entry.name)) {
      notify("仅支持解压 .zip / .tar.gz / .tgz / .tar 等压缩包", "error");
      return;
    }
    setExtractEntry(entry);
  }, [notify]);

  const openCopyMove = React.useCallback((entries: RemoteEntry[]) => {
    if (!entries.length) return;
    setCopyEntries(entries);
  }, []);

  /* ------------------------------ 操作：新建文件夹 ------------------------------ */
  const openMkdir = () => {
    setMkdirName("");
    setMkdirError(null);
    setMkdirOpen(true);
  };
  const submitMkdir = async () => {
    if (mkdirBusy) return;
    const name = mkdirName.trim();
    if (!name) {
      setMkdirError("请输入文件夹名称");
      return;
    }
    if (/[\/\\]/.test(name)) {
      setMkdirError("名称不能包含斜杠或反斜杠");
      return;
    }
    if (name === "." || name === "..") {
      setMkdirError("名称不能为 . 或 ..");
      return;
    }
    setMkdirBusy(true);
    setMkdirError(null);
    try {
      await api("/api/files/mkdir", { method: "POST", body: JSON.stringify({ hostId: activeHostId, path, name }) });
      setMkdirOpen(false);
      notify(`已创建文件夹「${name}」`, "success");
      await loadDir(path, { silent: true });
    } catch (err) {
      setMkdirError(errorMessage(err));
    } finally {
      setMkdirBusy(false);
    }
  };

  /* ------------------------------ 操作：重命名 ------------------------------ */
  const openRename = (entry: RemoteEntry) => {
    setRenameTarget(entry);
    setRenameName(entry.name);
    setRenameError(null);
  };
  const submitRename = async () => {
    if (renameBusy || !renameTarget) return;
    const name = renameName.trim();
    if (!name) {
      setRenameError("请输入新名称");
      return;
    }
    if (name === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    if (/[\/\\]/.test(name)) {
      setRenameError("名称不能包含斜杠或反斜杠");
      return;
    }
    if (name === "." || name === "..") {
      setRenameError("名称不能为 . 或 ..");
      return;
    }
    setRenameBusy(true);
    setRenameError(null);
    try {
      await api("/api/files/rename", {
        method: "POST",
        body: JSON.stringify({ hostId: activeHostId, oldPath: renameTarget.path, newName: name }),
      });
      setRenameTarget(null);
      notify(`已重命名为「${name}」`, "success");
      await loadDir(path, { silent: true });
    } catch (err) {
      setRenameError(errorMessage(err));
    } finally {
      setRenameBusy(false);
    }
  };

  /* ------------------------------ 操作：删除 ------------------------------ */
  const openDelete = (entries: RemoteEntry[]) => {
    if (!entries.length) return;
    setDeleteTargets(entries);
    setDeleteError(null);
  };
  const submitDelete = async () => {
    if (deleteBusy || !deleteTargets?.length) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      const res = await api<{ ok: boolean; deleted: number; results: { path: string; ok: boolean; error?: string }[] }>(
        "/api/files/delete",
        { method: "POST", body: JSON.stringify({ hostId: activeHostId, paths: deleteTargets.map((t) => t.path) }) },
      );
      const failed = res.results.filter((r) => !r.ok);
      setDeleteTargets(null);
      if (failed.length) {
        toast.warning(`已删除 ${res.deleted} 项，${failed.length} 项失败`, { description: failed[0].error });
      } else {
        notify(`已删除 ${res.deleted} 项`, "success");
      }
      await loadDir(path, { silent: true });
    } catch (err) {
      setDeleteError(errorMessage(err));
    } finally {
      setDeleteBusy(false);
    }
  };

  const openRowContextMenu = React.useCallback(
    (entry: RemoteEntry, e: React.MouseEvent<HTMLElement>) => {
      e.preventDefault();
      e.stopPropagation();
      const isDir = entry.type === "dir";
      const isArchive = !isDir && EXTRACTABLE_RE.test(entry.name);
      const targets = selected.has(entry.path) && selectedEntries.length > 0 ? selectedEntries : [entry];
      const items: ContextMenuItem[] = [];
      if (!isDir) {
        items.push({ label: "预览", icon: Eye, testId: "file-action-preview", onSelect: () => openPreview(entry) });
        items.push({ label: "编辑", icon: PencilLine, testId: "file-action-edit", onSelect: () => openEdit(entry) });
      }
      items.push({
        label: isDir ? "打包下载 (zip)" : "下载",
        icon: Download,
        onSelect: () => downloadEntry(entry),
      });
      items.push({ label: "重命名", icon: Pencil, onSelect: () => openRename(entry) });
      items.push({ type: "separator" });
      items.push({ label: "权限 (chmod)…", icon: ShieldCheck, testId: "file-action-chmod", onSelect: () => openChmod(entry) });
      if (isArchive) {
        items.push({ label: "解压到…", icon: FolderInput, testId: "file-action-extract", onSelect: () => openExtract(entry) });
      }
      items.push({
        label: targets.length > 1 ? `压缩所选 ${targets.length} 项为 .tar.gz` : "压缩为 .tar.gz",
        icon: FileArchive,
        testId: "file-action-compress",
        onSelect: () => openCompress(targets),
      });
      items.push({
        label: targets.length > 1 ? `复制所选 ${targets.length} 项到…` : "复制到…",
        icon: FolderInput,
        testId: "file-action-copy",
        onSelect: () => openCopyMove(targets),
      });
      items.push({ label: "复制完整路径", icon: Copy, onSelect: () => void copyPath(entry) });
      items.push({ type: "separator" });
      items.push({
        label: targets.length > 1 ? `删除所选 ${targets.length} 项` : "删除",
        icon: Trash2,
        danger: true,
        testId: "file-action-delete",
        onSelect: () => openDelete(targets),
      });
      openContextMenu({
        x: e.clientX,
        y: e.clientY,
        items,
        testId: "file-row-ctx-menu",
        ariaLabel: `文件操作：${entry.name}`,
        target: e.currentTarget as HTMLElement,
      });
    },
    [selected, selectedEntries, downloadEntry, openPreview, openEdit, openRename, openChmod, openExtract, openCompress, openCopyMove, copyPath, openDelete],
  );

  /* ------------------------------ 上传 ------------------------------ */
  const updateUpload = React.useCallback((id: string, patch: Partial<UploadItem>) => {
    setUploads((prev) => prev.map((u) => (u.id === id ? { ...u, ...patch } : u)));
  }, []);

  const runUpload = React.useCallback(
    async (item: UploadItem, dir: string, hid: string) => {
      updateUpload(item.id, { status: "uploading", loaded: 0, error: undefined });
      const result = await uploadOne(
        hid,
        dir,
        item,
        (loaded) => updateUpload(item.id, { loaded }),
        (abort) => abortMap.current.set(item.id, abort),
      );
      abortMap.current.delete(item.id);
      if (!mountedRef.current) return;
      if (result.ok) {
        updateUpload(item.id, { status: "success", loaded: item.size, path: result.path });
      } else if (result.cancelled) {
        updateUpload(item.id, { status: "cancelled", error: result.error || "已取消上传" });
      } else {
        updateUpload(item.id, { status: "error", error: result.error || "上传失败" });
      }
      return result;
    },
    [updateUpload],
  );

  const retryFailedRef = React.useRef<(dir: string, hid: string) => void>(() => {});
  const currentDir = data?.path || "";
  const startUploads = React.useCallback(
    async (fileList: File[] | FileList) => {
      const files = Array.from(fileList || []);
      if (!files.length) return;
      if (!activeHostId) {
        notify("请先选择目标主机", "error");
        return;
      }
      if (!currentDir) {
        notify("目录尚未加载完成，请稍候再上传", "error");
        return;
      }
      const dir = currentDir;
      const hid = activeHostId;
      setShowUploads(true);
      const items: UploadItem[] = files.map((file) => ({
        id: `up_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        file,
        name: file.name,
        size: file.size,
        loaded: 0,
        status: "queued",
      }));
      setUploads((prev) => [...prev, ...items]);
      let okCount = 0;
      let failedCount = 0;
      // 顺序上传，避免占满 SSH 通道与进度混乱
      for (const item of items) {
        const res = await runUpload(item, dir, hid);
        if (res?.ok) okCount++;
        else if (!res?.cancelled) failedCount++;
      }
      if (!mountedRef.current) return;
      if (okCount > 0 && failedCount === 0) {
        notify(`成功上传 ${okCount} 个文件到 ${dir}`, "success");
      } else if (okCount > 0 && failedCount > 0) {
        toast.warning(`上传完成：成功 ${okCount} 个，失败 ${failedCount} 个`);
      } else if (failedCount > 0) {
        const firstFailed = items.find((i) => abortMap.current.has(i.id)) || null;
        void firstFailed;
        toast.error(`上传失败（${failedCount} 个文件）`, {
          description: "请检查网络连接、目录权限或磁盘空间后重试",
          action: {
            label: "重试失败项",
            onClick: () => retryFailedRef.current(dir, hid),
          },
        });
      }
      if (okCount > 0) await loadDir(dir, { silent: true });
    },
    [activeHostId, currentDir, notify, runUpload, loadDir],
  );

  const retryFailed = React.useCallback(
    (dir: string, hid: string) => {
      setUploads((prev) => {
        const targets = prev.filter((u) => u.status === "error" || u.status === "cancelled");
        targets.forEach((t) => {
          void runUpload(t, dir, hid);
        });
        return prev;
      });
    },
    [runUpload],
  );

  React.useEffect(() => {
    retryFailedRef.current = retryFailed;
  }, [retryFailed]);

  const retryOne = (item: UploadItem) => {
    if (!data?.path || !activeHostId) return;
    void runUpload(item, data.path, activeHostId).then((res) => {
      if (res?.ok) refresh(true);
    });
  };

  const cancelUpload = (item: UploadItem) => {
    const abort = abortMap.current.get(item.id);
    if (abort) abort();
    else updateUpload(item.id, { status: "cancelled", error: "已取消上传" });
  };

  const clearFinishedUploads = () => {
    setUploads((prev) => prev.filter((u) => u.status === "uploading" || u.status === "queued"));
  };

  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length) void startUploads(Array.from(files));
    e.target.value = "";
  };

  /* ------------------------------ 拖拽上传 ------------------------------ */
  const onDragEnter = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragActive(true);
  };
  const onDragOver = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };
  const onDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragActive(false);
  };
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    dragDepth.current = 0;
    setDragActive(false);
    const files = e.dataTransfer?.files;
    if (files && files.length) void startUploads(files);
  };

  /* ------------------------------ 渲染辅助 ------------------------------ */
  const isRoot = path === "/";
  const crumbs = splitSegments(path);
  const uploadingCount = uploads.filter((u) => u.status === "uploading" || u.status === "queued").length;

  const submitPath = () => {
    const next = pathDraft.trim() || "/";
    if (next === path && data) {
      refresh(true);
      return;
    }
    navigateTo(next);
  };

  /* ------------------------------ 无主机空状态 ------------------------------ */
  if (!activeHostId) {
    return (
      <div className="glass-panel flex h-full min-h-[360px] items-center justify-center rounded-2xl" data-testid="file-manager-root">
        <EmptyState
          icon={<Server className="size-8" />}
          title="选择一台主机开始管理文件"
          description="SFTP 文件管理需要连接一台已保存的 SSH 主机。选择下方主机后即可浏览远程目录、上传与下载文件。"
          action={
            hosts && hosts.length > 0 ? (
              <div className="flex max-w-xl flex-wrap items-center justify-center gap-2">
                {hosts.map((h) => (
                  <button
                    key={h.id}
                    type="button"
                    onClick={() => setActiveHostId(h.id)}
                    className="glass-subtle inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs text-slate-200 transition-all hover:border-cyan-400/40 hover:text-cyan-100"
                  >
                    <span className="size-2 rounded-full" style={{ backgroundColor: h.color, boxShadow: `0 0 8px ${h.color}` }} />
                    {h.name}
                    <span className="mono text-slate-500">{h.host}</span>
                  </button>
                ))}
              </div>
            ) : undefined
          }
        />
      </div>
    );
  }

  return (
    <div
      className="glass-panel relative flex h-full min-h-[420px] flex-col overflow-hidden rounded-2xl"
      data-testid="file-manager-root"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {/* 顶部光带 */}
      <div className="pointer-events-none absolute inset-x-10 top-0 z-10 h-px bg-gradient-to-r from-transparent via-cyan-400/70 to-transparent" />

      {/* 顶部：主机 + 路径栏 */}
      <div className="relative z-10 shrink-0 border-b border-white/[0.07] bg-[#0a0f1e]/60 px-3 pb-2.5 pt-3 sm:px-4">
        <div className="flex flex-col gap-2.5">
          {/* 第一行：标题 + 主机选择 + 操作按钮 */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="icon-tile size-8 shrink-0">
                <FolderOpen className="size-4 text-cyan-300" />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-sm font-semibold leading-tight text-slate-100">
                  SFTP 文件管理
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 text-[11px] leading-none text-slate-400">
                  <span className="size-1.5 rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.9)]" />
                  <span className="truncate">{displayHostName}</span>
                  {activeHost && "username" in activeHost ? (
                    <span className="mono hidden truncate text-slate-500 sm:inline">
                      {activeHost.username}@{activeHost.host}
                    </span>
                  ) : null}
                </div>
              </div>
            </div>

            {hosts && hosts.length > 1 ? (
              <select
                data-testid="file-host-select"
                aria-label="选择主机"
                value={activeHostId}
                onChange={(e) => {
                  const next = e.target.value;
                  setActiveHostId(next);
                }}
                className="h-8 max-w-[180px] rounded-lg border border-white/[0.09] bg-[#0d1528] px-2 text-xs text-slate-200 outline-none transition-colors hover:border-cyan-400/40 focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/15"
              >
                {hosts.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name} · {h.host}
                  </option>
                ))}
              </select>
            ) : null}

            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              <Button
                variant="secondary"
                size="sm"
                className="h-8"
                onClick={() => refresh(false)}
                disabled={loading || refreshing}
                aria-label="刷新当前目录"
                title="刷新 (F5)"
                data-testid="file-refresh-button"
              >
                <RefreshCw className={cn("size-3.5", (loading || refreshing) && "animate-spin")} />
                <span className="hidden sm:inline">刷新</span>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                className="h-8"
                onClick={openMkdir}
                disabled={!data || loading}
                aria-label="新建文件夹"
                title="新建文件夹"
                data-testid="file-new-folder-button"
              >
                <FolderPlus className="size-3.5" />
                <span className="hidden sm:inline">新建文件夹</span>
              </Button>
              <Button
                size="sm"
                className="h-8"
                onClick={() => fileInputRef.current?.click()}
                disabled={!data || loading}
                aria-label="上传文件"
                title="上传文件（可多选，也可直接拖拽到列表）"
                data-testid="file-upload-button"
              >
                {uploadingCount > 0 ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
                {uploadingCount > 0 ? `上传中 (${uploadingCount})` : "上传文件"}
              </Button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={handleFileInput}
                data-testid="file-upload-input"
                aria-hidden="true"
                tabIndex={-1}
              />
            </div>
          </div>

          {/* 第二行：面包屑 + 路径输入 */}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="ghost"
              size="icon-sm"
              className="size-8 shrink-0 text-slate-300"
              onClick={() => navigateTo(data?.parent || parentPath(path || "/"))}
              disabled={isRoot || loading}
              aria-label="上一级目录"
              title="上一级"
              data-testid="file-up-button"
            >
              <ChevronUp className="size-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              className="size-8 shrink-0 text-slate-300"
              onClick={() => navigateTo(data?.home || "/")}
              disabled={loading || (data ? path === data.home : false)}
              aria-label="返回主目录"
              title="主目录"
              data-testid="file-home-button"
            >
              <Home className="size-4" />
            </Button>
            <nav
              aria-label="当前路径"
              data-testid="file-breadcrumb"
              className="scrollbar-thin flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto rounded-lg border border-white/[0.06] bg-black/25 px-1.5 py-1 text-xs"
            >
              <button
                type="button"
                onClick={() => navigateTo("/")}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 font-medium transition-colors hover:bg-white/[0.07] hover:text-cyan-200",
                  crumbs.length === 0 ? "text-cyan-200" : "text-slate-400",
                )}
                title="根目录 /"
              >
                <HardDriveDownload className="size-3.5" />
                <span className="mono">/</span>
              </button>
              {crumbs.map((seg, idx) => (
                <React.Fragment key={seg.path}>
                  {idx > 0 || crumbs.length > 0 ? <span className="shrink-0 select-none text-slate-600">/</span> : null}
                  <button
                    type="button"
                    onClick={() => navigateTo(seg.path)}
                    title={seg.path}
                    className={cn(
                      "max-w-[160px] shrink-0 truncate rounded-md px-1.5 py-0.5 transition-colors hover:bg-white/[0.07] hover:text-cyan-200",
                      idx === crumbs.length - 1 ? "font-medium text-cyan-100" : "text-slate-400",
                    )}
                  >
                    {seg.name}
                  </button>
                </React.Fragment>
              ))}
            </nav>
            <form
              className="flex items-center gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                submitPath();
              }}
            >
              <div className="relative">
                <span className="mono pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[11px] text-slate-500">⌘</span>
                <Input
                  data-testid="file-path-input"
                  aria-label="跳转到路径"
                  value={pathDraft}
                  onChange={(e) => setPathDraft(e.target.value)}
                  onFocus={(e) => e.target.select()}
                  placeholder="输入路径后回车，如 /var/log"
                  spellCheck={false}
                  autoComplete="off"
                  className="mono h-8 w-[180px] pl-7 text-xs sm:w-[260px]"
                />
              </div>
              <Button type="submit" variant="secondary" size="icon-sm" className="size-8" aria-label="跳转到路径" title="跳转 (Enter)" data-testid="file-go-button">
                <MousePointerClick className="size-3.5" />
              </Button>
            </form>
          </div>
        </div>
      </div>

      {/* 错误横幅 */}
      {error ? (
        <div className="mx-3 mt-3 flex items-start gap-2.5 rounded-xl border border-rose-400/25 bg-rose-500/[0.08] px-3 py-2.5 text-xs text-rose-200 sm:mx-4" role="alert" data-testid="file-error-banner">
          <AlertCircle className="mt-0.5 size-4 shrink-0 text-rose-300" />
          <div className="min-w-0 flex-1">
            <div className="font-medium text-rose-100">无法读取目录</div>
            <div className="mt-0.5 break-words text-rose-200/80">{error}</div>
          </div>
          <Button
            variant="secondary"
            size="sm"
            className="h-7 shrink-0 border-rose-400/30 bg-rose-500/10 text-rose-100 hover:bg-rose-500/20"
            onClick={() => refresh(false)}
          >
            <RotateCcw className="size-3.5" />
            重试
          </Button>
        </div>
      ) : null}

      {/* 工具栏：搜索 / 隐藏文件 / 排序（移动端） */}
      {data ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 pb-2 pt-3 sm:px-4">
          <div className="relative min-w-[150px] flex-1 sm:max-w-[280px]">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
            <Input
              data-testid="file-search-input"
              aria-label="搜索当前目录"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索当前目录…"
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

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setShowHidden((v) => !v)}
              aria-pressed={showHidden}
              data-testid="file-hidden-toggle"
              className={cn(
                "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-colors",
                showHidden
                  ? "border-cyan-400/30 bg-cyan-400/10 text-cyan-200"
                  : "border-white/[0.08] bg-white/[0.03] text-slate-400 hover:text-slate-200",
              )}
              title={showHidden ? "隐藏以 . 开头的隐藏文件" : "显示隐藏文件"}
            >
              {showHidden ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
              隐藏文件
              {hiddenCount > 0 ? <span className="mono rounded bg-black/30 px-1 text-[10px]">{hiddenCount}</span> : null}
            </button>
          </div>

          <div className="ml-auto flex items-center gap-1 text-[11px] text-slate-500">
            <span data-testid="file-count">
              共 <span className="font-medium text-slate-300">{visibleEntries.length}</span> 项
              {search && data.entries.length !== visibleEntries.length ? ` / ${data.entries.length}` : ""}
            </span>
            <span className="mx-1 h-3 w-px bg-white/10" />
            <label className="flex items-center gap-1 sm:hidden">
              <span>排序</span>
              <select
                value={sortKey}
                onChange={(e) => toggleSort(e.target.value as SortKey)}
                className="rounded border border-white/10 bg-[#0d1528] px-1 py-0.5 text-[11px] text-slate-200"
                aria-label="排序字段"
              >
                <option value="name">名称</option>
                <option value="size">大小</option>
                <option value="mtime">时间</option>
              </select>
            </label>
          </div>
        </div>
      ) : null}

      {/* 批量选择栏 */}
      {selected.size > 0 ? (
        <div className="mx-3 mb-2 flex shrink-0 flex-wrap items-center gap-2 rounded-xl border border-cyan-400/25 bg-cyan-400/[0.07] px-3 py-2 text-xs sm:mx-4" data-testid="file-selection-bar">
          <CheckCircle2 className="size-3.5 text-cyan-300" />
          <span className="text-cyan-100">
            已选择 <span className="font-semibold">{selected.size}</span> 项
          </span>
          {selectedEntries.length === 1 ? (
            <>
              {selectedEntries[0].type !== "dir" ? (
                <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-slate-200" onClick={() => openPreview(selectedEntries[0])} data-testid="file-batch-preview">
                  <Eye className="size-3.5" />
                  预览
                </Button>
              ) : null}
              {selectedEntries[0].type !== "dir" ? (
                <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-slate-200" onClick={() => openEdit(selectedEntries[0])} data-testid="file-batch-edit">
                  <PencilLine className="size-3.5" />
                  编辑
                </Button>
              ) : null}
              <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-slate-200" onClick={() => downloadEntry(selectedEntries[0])}>
                <Download className="size-3.5" />
                {selectedEntries[0].type === "dir" ? "打包下载" : "下载"}
              </Button>
              <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-slate-200" onClick={() => openChmod(selectedEntries[0])} data-testid="file-batch-chmod">
                <ShieldCheck className="size-3.5" />
                权限
              </Button>
              {selectedEntries[0].type !== "dir" && EXTRACTABLE_RE.test(selectedEntries[0].name) ? (
                <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-amber-200 hover:bg-amber-400/15" onClick={() => openExtract(selectedEntries[0])} data-testid="file-batch-extract">
                  <FolderInput className="size-3.5" />
                  解压
                </Button>
              ) : null}
            </>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-amber-200 hover:bg-amber-400/15"
            onClick={() => openCompress(selectedEntries)}
            data-testid="btn-file-compress"
            title="将所选项目压缩为 .tar.gz"
          >
            <FileArchive className="size-3.5" />
            压缩为 .tar.gz
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-slate-200"
            onClick={() => openCopyMove(selectedEntries)}
            data-testid="file-batch-copy"
            title="复制到其它目录"
          >
            <FolderInput className="size-3.5" />
            复制到…
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-rose-300 hover:bg-rose-500/15 hover:text-rose-200"
            onClick={() => openDelete(selectedEntries)}
            data-testid="file-batch-delete"
          >
            <Trash2 className="size-3.5" />
            删除所选
          </Button>
          <button type="button" className="ml-auto text-[11px] text-slate-400 hover:text-slate-200" onClick={() => setSelected(new Set())}>
            取消选择
          </button>
        </div>
      ) : null}

      {/* 列表区域 */}
      <div className="scrollbar-thin relative min-h-0 flex-1 overflow-y-auto px-2 pb-2 sm:px-3" data-testid="file-list">
        {/* 表头 */}
        {data && !loading ? (
          <div className="sticky top-0 z-[5] grid grid-cols-[20px_minmax(0,1fr)_108px] items-center gap-2 rounded-lg border-b border-white/[0.06] bg-[#090e1c]/95 px-2 py-1.5 text-[11px] font-medium text-slate-500 backdrop-blur-md sm:grid-cols-[28px_minmax(0,1fr)_84px_118px_108px] md:grid-cols-[28px_minmax(0,1fr)_88px_124px_84px_164px] xl:grid-cols-[28px_minmax(0,1fr)_96px_136px_92px_172px]">
            <input
              type="checkbox"
              aria-label="全选当前列表"
              checked={allVisibleSelected}
              onChange={toggleSelectAll}
              disabled={visibleEntries.length === 0}
              className="size-3.5 cursor-pointer rounded border-white/20 bg-transparent accent-cyan-400"
            />
            <button type="button" onClick={() => toggleSort("name")} className="flex items-center gap-1 text-left transition-colors hover:text-slate-200">
              名称 {sortIcon("name")}
            </button>
            <button type="button" onClick={() => toggleSort("size")} className="hidden items-center justify-end gap-1 transition-colors hover:text-slate-200 sm:flex">
              大小 {sortIcon("size")}
            </button>
            <button type="button" onClick={() => toggleSort("mtime")} className="hidden items-center gap-1 transition-colors hover:text-slate-200 sm:flex">
              修改时间 {sortIcon("mtime")}
            </button>
            <div className="hidden items-center gap-1 md:flex">权限</div>
            <div className="text-right">操作</div>
          </div>
        ) : null}

        {/* 加载骨架 */}
        {loading ? (
          <div className="space-y-1.5 px-2 py-3" data-testid="file-loading-skeleton">
            {Array.from({ length: 8 }).map((_, i) => (
              <div key={i} className="flex items-center gap-3 py-1.5">
                <div className="skeleton size-3.5 rounded" />
                <div className="skeleton size-8 rounded-lg" />
                <div className="skeleton h-3.5 rounded" style={{ width: `${22 + ((i * 13) % 34)}%` }} />
                <div className="skeleton ml-auto hidden h-3 w-14 rounded sm:block" />
                <div className="skeleton hidden h-3 w-24 rounded md:block" />
              </div>
            ))}
          </div>
        ) : null}

        {/* 空目录（已加载但无条目） */}
        {!loading && !error && data && data.entries.length === 0 ? (
          <div className="flex h-full min-h-[260px] items-center justify-center" data-testid="file-empty-state">
            <EmptyState
              compact
              icon={<FolderOpen className="size-6" />}
              title="这个目录是空的"
              description="把文件拖拽到这里，或点击下方按钮上传文件、新建文件夹。"
              action={
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="secondary" onClick={openMkdir}>
                    <FolderPlus className="size-3.5" />
                    新建文件夹
                  </Button>
                  <Button size="sm" onClick={() => fileInputRef.current?.click()}>
                    <Upload className="size-3.5" />
                    上传文件
                  </Button>
                </div>
              }
            />
          </div>
        ) : null}

        {/* 搜索无结果 */}
        {!loading && !error && data && data.entries.length > 0 && visibleEntries.length === 0 ? (
          <div className="flex h-full min-h-[220px] flex-col items-center justify-center gap-2 text-center" data-testid="file-search-empty">
            <div className="icon-tile size-11 text-cyan-300">
              <Search className="size-5" />
            </div>
            <div className="text-sm font-medium text-slate-200">没有符合「{search}」的条目</div>
            <p className="text-xs text-slate-500">
              {!showHidden && hiddenCount > 0 ? "可能有隐藏文件被过滤，试试显示隐藏文件。" : "换个关键词，或清除搜索查看全部文件。"}
            </p>
            <div className="mt-1 flex items-center gap-2">
              <Button size="sm" variant="secondary" onClick={() => setSearch("")}>
                清除搜索
              </Button>
              {!showHidden && hiddenCount > 0 ? (
                <Button size="sm" variant="ghost" onClick={() => setShowHidden(true)}>
                  显示隐藏文件
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* 文件行 */}
        {!loading && data && visibleEntries.length > 0 ? (
          <div className="mt-1 space-y-0.5" role="rowgroup">
            {visibleEntries.map((entry) => {
              const kind = fileKind(entry);
              const isDir = entry.type === "dir";
              const isSelected = selected.has(entry.path);
              return (
                <div
                  key={entry.path}
                  role="row"
                  data-testid="file-row"
                  data-name={entry.name}
                  data-type={entry.type}
                  data-is-dir={isDir ? "true" : "false"}
                  data-selected={isSelected ? "true" : "false"}
                  tabIndex={0}
                  onContextMenu={(e) => openRowContextMenu(entry, e)}
                  onDoubleClick={() => {
                    if (isDir) navigateTo(entry.path);
                    else openPreview(entry);
                  }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter") {
                      if (isDir) navigateTo(entry.path);
                      else openRename(entry);
                    } else if (e.key === " ") {
                      e.preventDefault();
                      toggleSelect(entry.path);
                    } else if (e.key === "Delete") {
                      openDelete([entry]);
                    }
                  }}
                  className={cn(
                    "group grid cursor-default grid-cols-[20px_minmax(0,1fr)_108px] items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] outline-none transition-colors duration-150 sm:grid-cols-[28px_minmax(0,1fr)_84px_118px_108px] md:grid-cols-[28px_minmax(0,1fr)_88px_124px_84px_164px] xl:grid-cols-[28px_minmax(0,1fr)_96px_136px_92px_172px]",
                    isSelected
                      ? "bg-cyan-400/[0.10] shadow-[inset_0_0_0_1px_rgba(34,211,238,0.22)]"
                      : "hover:bg-white/[0.055] focus-visible:bg-white/[0.055] focus-visible:shadow-[inset_0_0_0_1px_rgba(34,211,238,0.35)]",
                  )}
                >
                  <input
                    type="checkbox"
                    aria-label={`选择 ${entry.name}`}
                    checked={isSelected}
                    onChange={() => toggleSelect(entry.path)}
                    onClick={(e) => e.stopPropagation()}
                    className="size-3.5 cursor-pointer rounded border-white/20 bg-transparent accent-cyan-400"
                  />

                  <div className="flex min-w-0 items-center gap-2.5">
                    <KindIcon kind={kind} filled={isDir} />
                    <div className="min-w-0 flex-1">
                      <button
                        type="button"
                        title={entry.name}
                        onClick={() => {
                          if (isDir) navigateTo(entry.path);
                          else toggleSelect(entry.path);
                        }}
                        className={cn(
                          "block max-w-full truncate text-left text-[13px] leading-5 transition-colors",
                          isDir ? "font-medium text-slate-100 hover:text-cyan-200" : "text-slate-200 hover:text-cyan-100",
                          entry.isHidden && "opacity-75",
                        )}
                      >
                        {entry.name}
                      </button>
                      <div className="flex items-center gap-1.5 text-[10px] leading-tight text-slate-500">
                        <span className="md:hidden">
                          {isDir ? "文件夹" : formatSize(entry.size)} · {formatMtime(entry.mtime)}
                        </span>
                        <span className="hidden items-center gap-1.5 md:flex">
                          {kind !== "folder" && kind !== "other" ? <KindLabel kind={kind} /> : null}
                          {entry.type === "symlink" && entry.target ? (
                            <span className="mono max-w-[220px] truncate text-emerald-300/70" title={`→ ${entry.target}`}>
                              → {entry.target}
                            </span>
                          ) : null}
                        </span>
                      </div>
                    </div>
                  </div>

                  <span className="mono hidden truncate text-right text-[11px] tabular-nums text-slate-400 sm:block">
                    {isDir ? "—" : formatSize(entry.size)}
                  </span>

                  <span className="hidden truncate text-[11px] text-slate-400 sm:block" title={`${formatFullTime(entry.mtime)}（${formatRelative(entry.mtime)}）`}>
                    {formatMtime(entry.mtime)}
                  </span>

                  <span className="mono hidden truncate text-[11px] text-slate-500 md:block" title={`权限 ${entry.permissions} · 八进制 ${entry.mode.toString(8)}`}>
                    {entry.permissions}
                  </span>

                  <div className="flex items-center justify-end gap-0">
                    {!isDir ? (
                      <button
                        type="button"
                        data-testid="file-row-preview"
                        aria-label={`预览 ${entry.name}`}
                        title="预览"
                        onClick={(e) => {
                          e.stopPropagation();
                          openPreview(entry);
                        }}
                        className="inline-flex size-7 items-center justify-center rounded-md text-slate-400 opacity-70 transition-all hover:bg-cyan-400/15 hover:text-cyan-200 focus-visible:opacity-100 group-hover:opacity-100"
                      >
                        <Eye className="size-3.5" />
                      </button>
                    ) : null}
                    {!isDir ? (
                      <button
                        type="button"
                        data-testid="file-row-edit"
                        aria-label={`编辑 ${entry.name}`}
                        title="在线编辑"
                        onClick={(e) => {
                          e.stopPropagation();
                          openEdit(entry);
                        }}
                        className="inline-flex size-7 items-center justify-center rounded-md text-slate-400 opacity-70 transition-all hover:bg-violet-400/15 hover:text-violet-200 focus-visible:opacity-100 group-hover:opacity-100"
                      >
                        <PencilLine className="size-3.5" />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      data-testid="file-row-download"
                      aria-label={`下载 ${entry.name}`}
                      title={isDir ? "打包下载目录 (zip)" : "下载"}
                      onClick={(e) => {
                        e.stopPropagation();
                        downloadEntry(entry);
                      }}
                      className="hidden size-7 items-center justify-center rounded-md text-slate-400 opacity-70 transition-all hover:bg-cyan-400/15 hover:text-cyan-200 focus-visible:opacity-100 group-hover:opacity-100 sm:inline-flex"
                    >
                      {isDir ? <FileArchive className="size-3.5" /> : <Download className="size-3.5" />}
                    </button>
                    <button
                      type="button"
                      data-testid="file-row-rename"
                      aria-label={`重命名 ${entry.name}`}
                      title="重命名"
                      onClick={(e) => {
                        e.stopPropagation();
                        openRename(entry);
                      }}
                      className="hidden size-7 items-center justify-center rounded-md text-slate-400 opacity-70 transition-all hover:bg-white/10 hover:text-slate-100 focus-visible:opacity-100 group-hover:opacity-100 sm:inline-flex"
                    >
                      <Pencil className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      data-testid="file-row-copy"
                      aria-label={`复制路径 ${entry.name}`}
                      title="复制完整路径"
                      onClick={(e) => {
                        e.stopPropagation();
                        void copyPath(entry);
                      }}
                      className="hidden size-7 items-center justify-center rounded-md text-slate-400 opacity-70 transition-all hover:bg-white/10 hover:text-slate-100 focus-visible:opacity-100 group-hover:opacity-100 xl:inline-flex"
                    >
                      <Copy className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      data-testid="file-row-more"
                      aria-label={`更多操作 ${entry.name}`}
                      title="更多操作（权限 / 解压 / 压缩 / 复制到…）"
                      onClick={(e) => {
                        e.stopPropagation();
                        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                        openRowContextMenu(entry, {
                          preventDefault: () => {},
                          stopPropagation: () => {},
                          clientX: rect.right - 8,
                          clientY: rect.bottom + 4,
                          currentTarget: e.currentTarget,
                        } as unknown as React.MouseEvent<HTMLElement>);
                      }}
                      className="inline-flex size-7 items-center justify-center rounded-md text-slate-400 opacity-70 transition-all hover:bg-white/10 hover:text-slate-100 focus-visible:opacity-100 group-hover:opacity-100"
                    >
                      <MoreHorizontal className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      data-testid="file-row-delete"
                      aria-label={`删除 ${entry.name}`}
                      title="删除"
                      onClick={(e) => {
                        e.stopPropagation();
                        openDelete([entry]);
                      }}
                      className="inline-flex size-7 items-center justify-center rounded-md text-slate-400 opacity-70 transition-all hover:bg-rose-500/15 hover:text-rose-300 focus-visible:opacity-100 group-hover:opacity-100"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* 上传进度面板 */}
      {uploads.length > 0 && showUploads ? (
        <div className="relative z-20 mx-3 mb-3 shrink-0 overflow-hidden rounded-xl border border-cyan-400/20 bg-[#081020]/95 shadow-[0_18px_40px_-18px_rgba(0,0,0,0.8),0_0_0_1px_rgba(34,211,238,0.05)] backdrop-blur-xl sm:mx-4" data-testid="upload-progress-panel">
          <div className="flex items-center gap-2 border-b border-white/[0.06] px-3 py-2">
            <CloudUpload className="size-3.5 text-cyan-300" />
            <span className="text-xs font-medium text-slate-100">传输任务</span>
            <span className="mono rounded-full bg-white/[0.06] px-1.5 text-[10px] text-slate-400">{uploads.length}</span>
            {uploadingCount > 0 ? <Spinner className="size-3" label={`上传中 ${uploadingCount}`} /> : null}
            <div className="ml-auto flex items-center gap-1">
              <button
                type="button"
                onClick={clearFinishedUploads}
                disabled={uploads.every((u) => u.status === "uploading" || u.status === "queued")}
                className="rounded px-1.5 py-0.5 text-[11px] text-slate-400 transition-colors hover:bg-white/[0.07] hover:text-slate-200 disabled:opacity-40"
              >
                清除已完成
              </button>
              <button
                type="button"
                aria-label="收起传输任务面板"
                title="收起"
                onClick={() => setShowUploads(false)}
                className="rounded p-1 text-slate-400 transition-colors hover:bg-white/[0.07] hover:text-slate-100"
              >
                <X className="size-3.5" />
              </button>
            </div>
          </div>
          <div className="scrollbar-thin max-h-[150px] space-y-1.5 overflow-y-auto px-3 py-2">
            {uploads.map((u) => {
              const pct = u.size > 0 ? Math.min(100, Math.round((u.loaded / u.size) * 100)) : u.status === "success" ? 100 : 0;
              return (
                <div key={u.id} className="flex items-center gap-2.5 text-xs" data-testid="upload-item" data-status={u.status}>
                  {u.status === "success" ? (
                    <CheckCircle2 className="size-4 shrink-0 text-emerald-400" />
                  ) : u.status === "error" ? (
                    <XCircle className="size-4 shrink-0 text-rose-400" />
                  ) : u.status === "cancelled" ? (
                    <XCircle className="size-4 shrink-0 text-slate-500" />
                  ) : (
                    <Loader2 className="size-4 shrink-0 animate-spin text-cyan-300" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-slate-200" title={u.name}>
                        {u.name}
                      </span>
                      <span className="mono ml-auto shrink-0 text-[10px] tabular-nums text-slate-500">
                        {u.status === "success"
                          ? formatSize(u.size)
                          : u.status === "error"
                            ? "失败"
                            : u.status === "cancelled"
                              ? "已取消"
                              : `${pct}% · ${formatSize(u.loaded)} / ${formatSize(u.size)}`}
                      </span>
                    </div>
                    {u.status === "uploading" || u.status === "queued" ? (
                      <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-white/[0.07]">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-cyan-400 to-violet-400 shadow-[0_0_10px_rgba(34,211,238,0.6)] transition-[width] duration-200"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    ) : u.status === "error" ? (
                      <div className="mt-0.5 truncate text-[10px] text-rose-300" title={u.error}>
                        {u.error}
                      </div>
                    ) : null}
                  </div>
                  {u.status === "uploading" || u.status === "queued" ? (
                    <button
                      type="button"
                      onClick={() => cancelUpload(u)}
                      title="取消上传"
                      aria-label={`取消上传 ${u.name}`}
                      className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-rose-300"
                    >
                      <X className="size-3.5" />
                    </button>
                  ) : u.status === "error" || u.status === "cancelled" ? (
                    <button
                      type="button"
                      onClick={() => retryOne(u)}
                      title="重试上传"
                      aria-label={`重试上传 ${u.name}`}
                      data-testid="upload-retry"
                      className="rounded p-1 text-cyan-300 hover:bg-cyan-400/15"
                    >
                      <RotateCcw className="size-3.5" />
                    </button>
                  ) : (
                    <span className="w-[22px]" />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : uploads.length > 0 ? (
        <button
          type="button"
          onClick={() => setShowUploads(true)}
          className="absolute bottom-3 right-3 z-20 inline-flex items-center gap-1.5 rounded-full border border-cyan-400/25 bg-[#0a1428]/95 px-3 py-1.5 text-xs text-cyan-200 shadow-lg backdrop-blur hover:border-cyan-400/50"
          data-testid="upload-panel-restore"
        >
          <CloudUpload className="size-3.5" />
          传输任务 ({uploads.length})
          {uploadingCount > 0 ? <Loader2 className="size-3 animate-spin" /> : null}
        </button>
      ) : null}

      {/* 拖拽遮罩 */}
      {dragActive ? (
        <div
          className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center rounded-2xl bg-[#050b18]/80 backdrop-blur-sm"
          data-testid="file-drop-overlay"
        >
          <div className="mx-6 flex w-full max-w-md flex-col items-center gap-3 rounded-2xl border-2 border-dashed border-cyan-400/70 bg-cyan-400/[0.06] px-8 py-10 text-center shadow-[0_0_60px_-10px_rgba(34,211,238,0.55)]">
            <div className="icon-tile size-14 text-cyan-300 shadow-[0_0_28px_-4px_rgba(34,211,238,0.6)]">
              <Upload className="size-6" />
            </div>
            <div className="text-base font-semibold text-cyan-50">释放鼠标即可上传</div>
            <p className="mono max-w-full truncate text-xs text-cyan-200/80">目标目录：{path || "/"}</p>
          </div>
        </div>
      ) : null}

      {/* 新建文件夹对话框 */}
      <Dialog
        open={mkdirOpen}
        onOpenChange={(open) => {
          if (!mkdirBusy) setMkdirOpen(open);
        }}
      >
        <DialogContent className="max-w-md" data-testid="mkdir-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <span className="icon-tile size-8">
                <FolderPlus className="size-4 text-cyan-300" />
              </span>
              新建文件夹
            </DialogTitle>
            <DialogDescription>
              将在 <span className="mono text-cyan-200/90">{path || "/"}</span> 下创建新目录。
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submitMkdir();
            }}
            className="space-y-3"
          >
            <div className="space-y-1.5">
              <Label htmlFor="mkdir-name">文件夹名称</Label>
              <Input
                id="mkdir-name"
                data-testid="mkdir-input"
                autoFocus
                value={mkdirName}
                onChange={(e) => {
                  setMkdirName(e.target.value);
                  if (mkdirError) setMkdirError(null);
                }}
                placeholder="例如：releases、备份 2026"
                spellCheck={false}
                autoComplete="off"
                disabled={mkdirBusy}
                className="mono"
              />
              {mkdirError ? (
                <p className="flex items-center gap-1.5 text-xs text-rose-300" role="alert" data-testid="mkdir-error">
                  <AlertCircle className="size-3.5" />
                  {mkdirError}
                </p>
              ) : (
                <p className="text-[11px] text-slate-500">名称不能包含 / 或 \，也不能是 . 或 ..</p>
              )}
            </div>
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={() => setMkdirOpen(false)} disabled={mkdirBusy}>
                取消
              </Button>
              <Button type="submit" disabled={mkdirBusy || !mkdirName.trim()} data-testid="confirm-dialog-confirm">
                {mkdirBusy ? <Loader2 className="size-4 animate-spin" /> : <FolderPlus className="size-4" />}
                {mkdirBusy ? "创建中…" : "创建文件夹"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* 重命名对话框 */}
      <Dialog
        open={Boolean(renameTarget)}
        onOpenChange={(open) => {
          if (!open && !renameBusy) setRenameTarget(null);
        }}
      >
        <DialogContent className="max-w-md" data-testid="rename-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <span className="icon-tile size-8">
                <Pencil className="size-4 text-cyan-300" />
              </span>
              重命名
            </DialogTitle>
            <DialogDescription>
              修改 <span className="mono text-cyan-200/90">{renameTarget?.path}</span> 的名称。
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submitRename();
            }}
            className="space-y-3"
          >
            <div className="space-y-1.5">
              <Label htmlFor="rename-name">新名称</Label>
              <Input
                id="rename-name"
                data-testid="rename-input"
                autoFocus
                value={renameName}
                onChange={(e) => {
                  setRenameName(e.target.value);
                  if (renameError) setRenameError(null);
                }}
                onFocus={(e) => {
                  const dot = e.target.value.lastIndexOf(".");
                  if (dot > 0) e.target.setSelectionRange(0, dot);
                  else e.target.select();
                }}
                spellCheck={false}
                autoComplete="off"
                disabled={renameBusy}
                className="mono"
              />
              {renameError ? (
                <p className="flex items-center gap-1.5 text-xs text-rose-300" role="alert" data-testid="rename-error">
                  <AlertCircle className="size-3.5" />
                  {renameError}
                </p>
              ) : (
                <p className="text-[11px] text-slate-500">输入新名称后按 Enter 确认，Esc 取消。</p>
              )}
            </div>
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={() => setRenameTarget(null)} disabled={renameBusy}>
                取消
              </Button>
              <Button type="submit" disabled={renameBusy || !renameName.trim()} data-testid="confirm-dialog-confirm">
                {renameBusy ? <Loader2 className="size-4 animate-spin" /> : <Pencil className="size-4" />}
                {renameBusy ? "重命名中…" : "确认重命名"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* 文件预览对话框 */}
      <FilePreviewDialog
        open={Boolean(previewEntry)}
        onOpenChange={(open) => {
          if (!open) setPreviewEntry(null);
        }}
        hostId={activeHostId}
        entry={previewEntry}
        onEdit={(e) => {
          setPreviewEntry(null);
          setEditEntry(e);
        }}
        onNotify={notify}
      />

      {/* 在线编辑对话框（CodeMirror 6） */}
      <FileEditorDialog
        open={Boolean(editEntry)}
        onOpenChange={(open) => {
          if (!open) setEditEntry(null);
        }}
        hostId={activeHostId}
        entry={editEntry}
        onNotify={notify}
        onSaved={() => {
          void loadDir(path, { silent: true });
        }}
      />

      {/* 权限 chmod 对话框 */}
      <ChmodDialog
        open={Boolean(chmodEntry)}
        onOpenChange={(open) => {
          if (!open) setChmodEntry(null);
        }}
        hostId={activeHostId}
        entry={chmodEntry}
        onNotify={notify}
        onDone={() => loadDir(path, { silent: true })}
      />

      {/* 压缩对话框 */}
      <CompressDialog
        open={Boolean(compressEntries)}
        onOpenChange={(open) => {
          if (!open) setCompressEntries(null);
        }}
        hostId={activeHostId}
        entries={compressEntries || []}
        currentDir={path}
        onNotify={notify}
        onDone={() => loadDir(path, { silent: true })}
      />

      {/* 解压对话框 */}
      <ExtractDialog
        open={Boolean(extractEntry)}
        onOpenChange={(open) => {
          if (!open) setExtractEntry(null);
        }}
        hostId={activeHostId}
        entry={extractEntry}
        onNotify={notify}
        onDone={() => loadDir(path, { silent: true })}
      />

      {/* 复制到对话框 */}
      <CopyMoveDialog
        open={Boolean(copyEntries)}
        onOpenChange={(open) => {
          if (!open) setCopyEntries(null);
        }}
        hostId={activeHostId}
        entries={copyEntries || []}
        currentDir={path}
        onNotify={notify}
        onDone={() => loadDir(path, { silent: true })}
      />

      {/* 删除确认对话框 */}      {/* 删除确认对话框 */}
      <Dialog
        open={Boolean(deleteTargets)}
        onOpenChange={(open) => {
          if (!open && !deleteBusy) setDeleteTargets(null);
        }}
      >
        <DialogContent className="max-w-md" data-testid="delete-confirm-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <span className="inline-flex size-8 items-center justify-center rounded-lg bg-rose-500/15 text-rose-300 shadow-[inset_0_0_0_1px_rgba(244,63,94,0.3)]">
                <Trash2 className="size-4" />
              </span>
              确认删除 {deleteTargets?.length || 0} 项？
            </DialogTitle>
            <DialogDescription>
              此操作将直接删除远端文件，<span className="font-medium text-rose-300">无法恢复</span>。目录会被递归删除。
            </DialogDescription>
          </DialogHeader>
          <div className="scrollbar-thin max-h-[180px] space-y-1 overflow-y-auto rounded-xl border border-white/[0.07] bg-black/25 p-2" data-testid="delete-target-list">
            {(deleteTargets || []).map((t) => {
              const kind = fileKind(t);
              return (
                <div key={t.path} className="flex items-center gap-2 rounded-lg px-1.5 py-1 text-xs">
                  <KindIcon kind={kind} className="size-6" />
                  <span className="truncate text-slate-200" title={t.path}>
                    {t.name}
                  </span>
                  <span className="ml-auto shrink-0 text-[10px] text-slate-500">
                    {t.type === "dir" ? "文件夹（含全部内容）" : formatSize(t.size)}
                  </span>
                </div>
              );
            })}
          </div>
          {deleteError ? (
            <p className="flex items-start gap-1.5 text-xs text-rose-300" role="alert" data-testid="delete-error">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              {deleteError}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setDeleteTargets(null)} disabled={deleteBusy}>
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => void submitDelete()}
              disabled={deleteBusy}
              data-testid="confirm-dialog-confirm"
            >
              {deleteBusy ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
              {deleteBusy ? "删除中…" : `确认删除 (${deleteTargets?.length || 0})`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default FileManager;
