"use client";

import * as React from "react";
import {
  AlertCircle,
  ArrowUpToLine,
  CheckCircle2,
  ChevronRight,
  CloudUpload,
  Copy,
  Download,
  ExternalLink,
  FolderPlus,
  HardDriveDownload,
  Link2,
  Loader2,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  Share2,
  Trash2,
  Upload,
  X,
  XCircle,
} from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { api, errorMessage } from "@/lib/api";
import { cn, copyToClipboard, formatBytes, formatDateTime } from "@/lib/utils";
import type {
  BrowseResponse,
  PresignResponse,
  StorageConnectionPublic,
  StorageFolder,
  StorageObject,
} from "@/lib/storage/types";
import {
  ObjectKindTile,
  StorageConfirmDialog,
  notifyErrorWithRetry,
  type NotifyFn,
} from "./common-ui";
import {
  cleanPrefix,
  expiryLabel,
  formatShortTime,
  joinPrefix,
  parentPrefix,
  splitPrefix,
  withSlash,
} from "./ui-utils";

export interface StorageBrowserProps {
  connection: StorageConnectionPublic;
  notify: NotifyFn;
  onNotify?: NotifyFn;
  /** 连接状态变化（例如首次浏览成功后标记在线） */
  onConnectionPatch?: (patch: Partial<StorageConnectionPublic>) => void;
}

interface UploadItem {
  id: string;
  file: File;
  name: string;
  size: number;
  loaded: number;
  status: "queued" | "uploading" | "success" | "error";
  error?: string;
  targetPrefix: string;
  targetBucket: string;
}

interface Entry {
  kind: "folder" | "object";
  key: string;
  name: string;
  isFolder: boolean;
  size?: number;
  lastModified?: string;
  etag?: string;
}

interface UploadResponse {
  ok: boolean;
  count?: number;
  error?: string;
  uploaded?: { name: string; key: string; size: number }[];
  failed?: { name: string; key?: string; error: string }[];
}

function uploadFileXhr(opts: {
  connectionId: string;
  bucket: string;
  prefix: string;
  file: File;
  name: string;
  onProgress: (loaded: number) => void;
  registerAbort: (abort: () => void) => void;
}): Promise<{ ok: boolean; key?: string; error?: string }> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    const done = (value: { ok: boolean; key?: string; error?: string }) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const qs = new URLSearchParams();
    if (opts.bucket) qs.set("bucket", opts.bucket);
    qs.set("prefix", opts.prefix);
    xhr.open("POST", `/api/storage/connections/${encodeURIComponent(opts.connectionId)}/upload?${qs.toString()}`, true);
    xhr.setRequestHeader("X-Requested-With", "XMLHttpRequest");
    xhr.responseType = "text";
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) opts.onProgress(ev.loaded);
    };
    xhr.onload = () => {
      let data: UploadResponse | null = null;
      try {
        data = JSON.parse(xhr.responseText || "null") as UploadResponse;
      } catch {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && data && data.ok !== false) {
        const item = data.uploaded?.[0];
        done({ ok: true, key: item?.key });
      } else {
        const fail = data?.failed?.[0]?.error;
        const msg = fail || data?.error || `上传失败（HTTP ${xhr.status}）`;
        done({ ok: false, error: msg });
      }
    };
    xhr.onerror = () => done({ ok: false, error: "网络错误：无法连接控制台服务" });
    xhr.onabort = () => done({ ok: false, error: "已取消上传" });
    opts.registerAbort(() => {
      try {
        xhr.abort();
      } catch {
        /* ignore */
      }
    });
    const form = new FormData();
    form.append("file", opts.file, opts.name);
    xhr.send(form);
  });
}

function keyParent(key: string, isFolder: boolean): string {
  const clean = isFolder ? key.replace(/\/+$/, "") : key;
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(0, idx + 1) : "";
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
  }, 1200);
}

const SHARE_EXPIRY_OPTIONS = [
  { value: 900, label: "15 分钟" },
  { value: 3600, label: "1 小时" },
  { value: 21600, label: "6 小时" },
  { value: 86400, label: "24 小时" },
  { value: 604800, label: "7 天" },
];

export function StorageBrowser({ connection, notify, onNotify, onConnectionPatch }: StorageBrowserProps) {
  const connId = connection.id;
  const initialBucket = connection.bucket || "";
  const initialPrefix = withSlash(connection.prefix || "");

  const [bucket, setBucket] = React.useState(initialBucket);
  const [buckets, setBuckets] = React.useState<string[]>(initialBucket ? [initialBucket] : []);
  const [canListBuckets, setCanListBuckets] = React.useState(false);
  const [prefix, setPrefix] = React.useState(initialPrefix);
  const [data, setData] = React.useState<BrowseResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [refreshing, setRefreshing] = React.useState(false);
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [search, setSearch] = React.useState("");
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [dragging, setDragging] = React.useState(false);

  const [uploads, setUploads] = React.useState<UploadItem[]>([]);
  const uploadsRef = React.useRef<UploadItem[]>([]);
  const activeUploadsRef = React.useRef(0);
  const abortMapRef = React.useRef<Map<string, () => void>>(new Map());
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const refreshTimerRef = React.useRef<number | null>(null);
  const dragDepthRef = React.useRef(0);
  const mountedRef = React.useRef(true);
  const prefixRef = React.useRef(prefix);
  const bucketRef = React.useRef(bucket);
  const batchRef = React.useRef<{ total: number; done: number; ok: number; failed: number; active: boolean }>({
    total: 0,
    done: 0,
    ok: 0,
    failed: 0,
    active: false,
  });

  React.useEffect(() => {
    prefixRef.current = prefix;
  }, [prefix]);
  React.useEffect(() => {
    bucketRef.current = bucket;
  }, [bucket]);

  /* ---------------------------- 浏览数据加载 ---------------------------- */

  const fetchBrowse = React.useCallback(
    async (targetBucket: string, targetPrefix: string, opts: { append?: boolean; token?: string; silent?: boolean } = {}) => {
      if (!targetBucket) {
        setData(null);
        setLoading(false);
        setError("尚未指定 Bucket：请编辑连接填写默认 Bucket，或在上方选择 Bucket。");
        return;
      }
      if (opts.append) setLoadingMore(true);
      else if (opts.silent) setRefreshing(true);
      else {
        setLoading(true);
        setData(null);
      }
      setError(null);
      try {
        const qs = new URLSearchParams();
        qs.set("bucket", targetBucket);
        qs.set("prefix", targetPrefix);
        if (opts.token) qs.set("continuationToken", opts.token);
        const res = await api<BrowseResponse>(`/api/storage/connections/${encodeURIComponent(connId)}/browse?${qs.toString()}`);
        if (!mountedRef.current) return;
        if (opts.append) {
          setData((prev) =>
            prev
              ? {
                  ...res,
                  folders: [...prev.folders, ...res.folders],
                  objects: [...prev.objects, ...res.objects],
                }
              : res,
          );
        } else {
          setData(res);
        }
        onConnectionPatch?.({ lastStatus: "online", lastError: undefined });
      } catch (err) {
        if (!mountedRef.current) return;
        setError(errorMessage(err));
      } finally {
        if (mountedRef.current) {
          setLoading(false);
          setRefreshing(false);
          setLoadingMore(false);
        }
      }
    },
    [connId, onConnectionPatch],
  );

  const fetchBuckets = React.useCallback(
    async (initial: string) => {
      try {
        const res = await api<{ buckets: string[]; canList: boolean; bucket?: string }>(
          `/api/storage/connections/${encodeURIComponent(connId)}/buckets`,
        );
        if (!mountedRef.current) return;
        const list = Array.isArray(res.buckets) ? res.buckets : [];
        setCanListBuckets(Boolean(res.canList));
        setBuckets((prev) => {
          const merged = Array.from(new Set([...(initial ? [initial] : []), ...prev, ...list]));
          return merged;
        });
        if (!initial && list.length > 0) {
          const pick = list[0];
          setBucket(pick);
          setPrefix("");
          void fetchBrowse(pick, "");
        }
      } catch {
        /* 枚举桶失败不影响浏览（使用默认桶） */
      }
    },
    [connId, fetchBrowse],
  );

  // 首次挂载：加载 Bucket 列表并浏览
  React.useEffect(() => {
    mountedRef.current = true;
    const start = async () => {
      if (!initialBucket) {
        await fetchBuckets("");
      } else {
        void fetchBuckets(initialBucket);
        await fetchBrowse(initialBucket, initialPrefix);
      }
    };
    void start();
    return () => {
      mountedRef.current = false;
      if (refreshTimerRef.current) window.clearTimeout(refreshTimerRef.current);
      for (const abort of abortMapRef.current.values()) {
        try {
          abort();
        } catch {
          /* ignore */
        }
      }
      abortMapRef.current.clear();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const scheduleRefresh = React.useCallback(() => {
    if (refreshTimerRef.current) window.clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void fetchBrowse(bucketRef.current, prefixRef.current, { silent: true });
    }, 260);
  }, [fetchBrowse]);

  const reload = React.useCallback(
    (silent = false) => {
      void fetchBrowse(bucketRef.current, prefixRef.current, { silent });
    },
    [fetchBrowse],
  );

  const navigateTo = (nextPrefix: string) => {
    const target = nextPrefix ? withSlash(nextPrefix) : "";
    setPrefix(target);
    prefixRef.current = target;
    setSearch("");
    setSelected(new Set());
    void fetchBrowse(bucketRef.current, target);
  };

  const changeBucket = (nextBucket: string) => {
    setBucket(nextBucket);
    bucketRef.current = nextBucket;
    setPrefix("");
    prefixRef.current = "";
    setSearch("");
    setSelected(new Set());
    void fetchBrowse(nextBucket, "");
  };

  const loadMore = () => {
    if (!data?.nextToken || loadingMore) return;
    void fetchBrowse(bucketRef.current, prefixRef.current, { append: true, token: data.nextToken });
  };

  /* ---------------------------- 派生列表 ---------------------------- */

  const allEntries = React.useMemo<Entry[]>(() => {
    if (!data) return [];
    const folders: Entry[] = data.folders.map((f: StorageFolder) => ({
      kind: "folder",
      key: f.prefix,
      name: f.name,
      isFolder: true,
    }));
    const objects: Entry[] = data.objects.map((o: StorageObject) => ({
      kind: "object",
      key: o.key,
      name: o.name,
      isFolder: false,
      size: o.size,
      lastModified: o.lastModified,
      etag: o.etag,
    }));
    folders.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    objects.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    return [...folders, ...objects];
  }, [data]);

  const entries = React.useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return allEntries;
    return allEntries.filter((e) => e.name.toLowerCase().includes(q) || e.key.toLowerCase().includes(q));
  }, [allEntries, search]);

  const selectedEntries = React.useMemo(() => allEntries.filter((e) => selected.has(e.key)), [allEntries, selected]);
  const selectedObjects = React.useMemo(() => selectedEntries.filter((e) => !e.isFolder), [selectedEntries]);
  const allVisibleSelected = entries.length > 0 && entries.every((e) => selected.has(e.key));

  const toggleSelect = (key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (allVisibleSelected) setSelected(new Set());
    else setSelected(new Set(entries.map((e) => e.key)));
  };

  const crumbs = React.useMemo(() => splitPrefix(prefix), [prefix]);
  const canUpload = Boolean(bucket);

  /* ---------------------------- 上传队列 ---------------------------- */

  const updateUpload = React.useCallback((id: string, patch: Partial<UploadItem>) => {
    uploadsRef.current = uploadsRef.current.map((u) => (u.id === id ? { ...u, ...patch } : u));
    if (mountedRef.current) setUploads(uploadsRef.current);
  }, []);

  const settleBatchIfDone = React.useCallback(() => {
    if (activeUploadsRef.current > 0) return;
    if (uploadsRef.current.some((u) => u.status === "queued")) return;
    const batch = batchRef.current;
    if (!batch.active || batch.done < batch.total) return;
    batch.active = false;
    if (batch.ok > 0 && batch.failed === 0) {
      notify(`已上传 ${batch.ok} 个文件`, "success");
    } else if (batch.ok > 0 && batch.failed > 0) {
      notify(`上传完成：成功 ${batch.ok} 个，失败 ${batch.failed} 个`, "error");
    }
  }, [notify]);

  const pumpUploads = React.useCallback(() => {
    while (activeUploadsRef.current < 2) {
      const next = uploadsRef.current.find((u) => u.status === "queued");
      if (!next) break;
      const itemId = next.id;
      activeUploadsRef.current += 1;
      updateUpload(itemId, { status: "uploading", loaded: 0, error: undefined });
      uploadFileXhr({
        connectionId: connId,
        bucket: next.targetBucket,
        prefix: next.targetPrefix,
        file: next.file,
        name: next.name,
        onProgress: (loaded) => {
          if (mountedRef.current) updateUpload(itemId, { loaded: Math.min(loaded, next.size) });
        },
        registerAbort: (abort) => {
          abortMapRef.current.set(itemId, abort);
        },
      })
        .then((res) => {
          abortMapRef.current.delete(itemId);
          activeUploadsRef.current = Math.max(0, activeUploadsRef.current - 1);
          batchRef.current.done += 1;
          if (res.ok) {
            batchRef.current.ok += 1;
            updateUpload(itemId, { status: "success", loaded: next.size });
            scheduleRefresh();
          } else {
            batchRef.current.failed += 1;
            updateUpload(itemId, { status: "error", error: res.error || "上传失败" });
          }
          settleBatchIfDone();
          pumpUploads();
        })
        .catch((err) => {
          abortMapRef.current.delete(itemId);
          activeUploadsRef.current = Math.max(0, activeUploadsRef.current - 1);
          batchRef.current.done += 1;
          batchRef.current.failed += 1;
          updateUpload(itemId, { status: "error", error: errorMessage(err) });
          settleBatchIfDone();
          pumpUploads();
        });
    }
  }, [connId, scheduleRefresh, settleBatchIfDone, updateUpload]);

  const enqueueFiles = React.useCallback(
    (fileList: FileList | File[]) => {
      const files = Array.from(fileList || []).filter((f) => f && typeof f.name === "string");
      if (!files.length) return;
      if (!bucketRef.current) {
        notify("尚未指定 Bucket，无法上传", "error");
        return;
      }
      const targetBucket = bucketRef.current;
      const targetPrefix = prefixRef.current;
      const items: UploadItem[] = files.map((file) => ({
        id: `up_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        file,
        name: file.name,
        size: file.size,
        loaded: 0,
        status: "queued",
        targetPrefix,
        targetBucket,
      }));
      const idle = activeUploadsRef.current === 0 && !uploadsRef.current.some((u) => u.status === "queued" || u.status === "uploading");
      if (idle) {
        batchRef.current = { total: 0, done: 0, ok: 0, failed: 0, active: true };
      } else if (!batchRef.current.active) {
        batchRef.current = { total: 0, done: 0, ok: 0, failed: 0, active: true };
      }
      batchRef.current.total += items.length;
      uploadsRef.current = [...items, ...uploadsRef.current];
      setUploads(uploadsRef.current);
      notify(`开始上传 ${items.length} 个文件到 ${targetPrefix || "根目录"}`, "info");
      pumpUploads();
    },
    [notify, pumpUploads],
  );

  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length) enqueueFiles(files);
    e.target.value = "";
  };

  const retryUpload = (id: string) => {
    const item = uploadsRef.current.find((u) => u.id === id);
    if (!item) return;
    item.targetPrefix = prefixRef.current;
    item.targetBucket = bucketRef.current;
    updateUpload(id, { status: "queued", loaded: 0, error: undefined });
    if (!batchRef.current.active) {
      batchRef.current = { total: 0, done: 0, ok: 0, failed: 0, active: true };
    }
    batchRef.current.total += 1;
    pumpUploads();
  };

  const removeUpload = (id: string) => {
    const abort = abortMapRef.current.get(id);
    if (abort) {
      try {
        abort();
      } catch {
        /* ignore */
      }
      abortMapRef.current.delete(id);
    }
    uploadsRef.current = uploadsRef.current.filter((u) => u.id !== id);
    setUploads(uploadsRef.current);
  };

  const clearFinishedUploads = () => {
    uploadsRef.current = uploadsRef.current.filter((u) => u.status === "queued" || u.status === "uploading");
    setUploads(uploadsRef.current);
  };

  const uploadStats = React.useMemo(() => {
    const active = uploads.filter((u) => u.status === "uploading" || u.status === "queued").length;
    const done = uploads.filter((u) => u.status === "success").length;
    const failed = uploads.filter((u) => u.status === "error").length;
    return { active, done, failed };
  }, [uploads]);

  /* ---------------------------- 拖拽上传 ---------------------------- */

  const hasFiles = (e: React.DragEvent): boolean => {
    const types = e.dataTransfer?.types;
    if (!types) return false;
    return Array.from(types).includes("Files");
  };

  const onDragEnter = (e: React.DragEvent) => {
    if (!canUpload || !hasFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragging(true);
  };

  const onDragOver = (e: React.DragEvent) => {
    if (!canUpload || !hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  const onDragLeave = (e: React.DragEvent) => {
    if (!canUpload) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  };

  const onDrop = (e: React.DragEvent) => {
    if (!canUpload) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    const files = e.dataTransfer?.files;
    if (files && files.length) enqueueFiles(files);
  };

  /* ---------------------------- 下载 / 分享 ---------------------------- */

  const downloadEntry = (entry: Entry) => {
    if (entry.isFolder) return;
    const qs = new URLSearchParams();
    qs.set("key", entry.key);
    if (bucketRef.current) qs.set("bucket", bucketRef.current);
    triggerBrowserDownload(`/api/storage/connections/${encodeURIComponent(connId)}/download?${qs.toString()}`);
    notify(`开始下载 ${entry.name}`, "info");
  };

  const downloadSelected = () => {
    const items = selectedObjects;
    if (!items.length) return;
    items.forEach((entry, idx) => {
      window.setTimeout(() => downloadEntry(entry), idx * 320);
    });
  };

  // 分享链接对话框
  const [share, setShare] = React.useState<{
    key: string;
    name: string;
    expiresSec: number;
    download: boolean;
    url?: string;
    expiresAt?: string;
    loading: boolean;
    error?: string;
  } | null>(null);
  const shareSeqRef = React.useRef(0);

  const generateShare = React.useCallback(
    async (key: string, name: string, expiresSec: number, download: boolean) => {
      const seq = ++shareSeqRef.current;
      setShare({ key, name, expiresSec, download, loading: true, url: undefined, expiresAt: undefined });
      try {
        const res = await api<PresignResponse>(`/api/storage/connections/${encodeURIComponent(connId)}/presign`, {
          method: "POST",
          body: JSON.stringify({ key, bucket: bucketRef.current || undefined, expiresSec, download }),
        });
        if (seq !== shareSeqRef.current) return;
        setShare({ key, name, expiresSec, download, loading: false, url: res.url, expiresAt: res.expiresAt });
      } catch (err) {
        if (seq !== shareSeqRef.current) return;
        setShare({ key, name, expiresSec, download, loading: false, error: errorMessage(err) });
      }
    },
    [connId],
  );

  const openShare = (entry: Entry) => {
    void generateShare(entry.key, entry.name, 3600, true);
  };

  const closeShare = (open: boolean) => {
    if (!open) {
      shareSeqRef.current += 1;
      setShare(null);
    }
  };

  const copyShareUrl = async () => {
    if (!share?.url) return;
    const ok = await copyToClipboard(share.url);
    if (ok) notify("分享链接已复制到剪贴板", "success");
    else notify("复制失败，请手动选择链接复制", "error");
  };

  /* ---------------------------- 新建 / 重命名 / 删除 ---------------------------- */

  const [mkdirOpen, setMkdirOpen] = React.useState(false);
  const [mkdirName, setMkdirName] = React.useState("");
  const [mkdirError, setMkdirError] = React.useState<string | null>(null);
  const [mkdirBusy, setMkdirBusy] = React.useState(false);

  const openMkdir = () => {
    setMkdirName("");
    setMkdirError(null);
    setMkdirOpen(true);
  };

  const submitMkdir = async () => {
    if (mkdirBusy) return;
    const name = mkdirName.trim();
    if (!name) return setMkdirError("请输入文件夹名称");
    if (name === "." || name === "..") return setMkdirError("名称不能为 . 或 ..");
    if (/[\/\\]/.test(name)) return setMkdirError("名称不能包含斜杠或反斜杠");
    setMkdirBusy(true);
    setMkdirError(null);
    try {
      await api(`/api/storage/connections/${encodeURIComponent(connId)}/mkdir`, {
        method: "POST",
        body: JSON.stringify({ prefix: cleanPrefix(prefixRef.current), name, bucket: bucketRef.current || undefined }),
      });
      setMkdirOpen(false);
      notify(`已创建文件夹「${name}」`, "success");
      reload();
    } catch (err) {
      setMkdirError(errorMessage(err));
    } finally {
      setMkdirBusy(false);
    }
  };

  const [renameTarget, setRenameTarget] = React.useState<Entry | null>(null);
  const [renameValue, setRenameValue] = React.useState("");
  const [renameError, setRenameError] = React.useState<string | null>(null);
  const [renameBusy, setRenameBusy] = React.useState(false);

  const openRename = (entry: Entry) => {
    setRenameTarget(entry);
    setRenameValue(entry.name);
    setRenameError(null);
  };

  const submitRename = async () => {
    if (!renameTarget || renameBusy) return;
    const entry = renameTarget;
    const name = renameValue.trim();
    if (!name) return setRenameError("请输入新名称");
    if (name === "." || name === "..") return setRenameError("名称不能为 . 或 ..");
    if (/[\/\\]/.test(name)) return setRenameError("名称不能包含斜杠或反斜杠");
    if (name === entry.name) {
      setRenameTarget(null);
      return;
    }
    const parent = keyParent(entry.key, entry.isFolder);
    const toKey = `${parent}${name}${entry.isFolder ? "/" : ""}`;
    setRenameBusy(true);
    setRenameError(null);
    try {
      await api(`/api/storage/connections/${encodeURIComponent(connId)}/rename`, {
        method: "POST",
        body: JSON.stringify({ fromKey: entry.key, toKey, bucket: bucketRef.current || undefined }),
      });
      setRenameTarget(null);
      notify(entry.isFolder ? `文件夹已重命名为「${name}」` : `已重命名为「${name}」`, "success");
      reload();
    } catch (err) {
      setRenameError(errorMessage(err));
    } finally {
      setRenameBusy(false);
    }
  };

  const [deleteTargets, setDeleteTargets] = React.useState<Entry[] | null>(null);
  const [deleting, setDeleting] = React.useState(false);

  const openDelete = (targets: Entry[]) => setDeleteTargets(targets);

  const confirmDelete = async () => {
    if (!deleteTargets || deleting) return;
    const targets = deleteTargets;
    setDeleting(true);
    try {
      const keys = targets.map((t) => t.key);
      const recursive = targets.some((t) => t.isFolder);
      const res = await api<{ ok: boolean; deleted: number; expandedKeys?: number }>(
        `/api/storage/connections/${encodeURIComponent(connId)}/delete`,
        {
          method: "POST",
          body: JSON.stringify({ keys, recursive, bucket: bucketRef.current || undefined }),
        },
      );
      setDeleteTargets(null);
      setSelected(new Set());
      const count = res.expandedKeys ?? res.deleted ?? targets.length;
      notify(`已删除 ${count} 个对象`, "success");
      reload();
    } catch (err) {
      notifyErrorWithRetry(onNotify, errorMessage(err), () => void confirmDelete(), "删除失败，可重试");
    } finally {
      setDeleting(false);
    }
  };

  const handleRefresh = () => {
    reload(Boolean(data));
  };

  /* ---------------------------- 渲染 ---------------------------- */

  const bucketOptions = React.useMemo(() => {
    const set = new Set<string>(buckets);
    if (bucket) set.add(bucket);
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [buckets, bucket]);

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      data-testid="storage-browser"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {/* 工具栏 */}
      <div className="shrink-0 space-y-2.5 border-b border-white/[0.07] bg-[#0a0f1e]/45 px-3 py-3 sm:px-4">
        <div className="flex flex-wrap items-center gap-2">
          {/* Bucket 选择 */}
          {canListBuckets || bucketOptions.length > 1 ? (
            <div className="flex items-center gap-1.5">
              <label htmlFor="storage-bucket-select" className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
                Bucket
              </label>
              <select
                id="storage-bucket-select"
                data-testid="storage-bucket-select"
                aria-label="选择 Bucket"
                value={bucket}
                onChange={(e) => changeBucket(e.target.value)}
                className="h-8 max-w-[190px] rounded-lg border border-[rgba(148,178,255,0.16)] bg-[#0d1528] px-2 text-xs text-slate-100 outline-none transition-colors hover:border-cyan-400/40 focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/15"
              >
                {!bucket ? <option value="">（未选择）</option> : null}
                {bucketOptions.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            </div>
          ) : bucket ? (
            <Badge variant="secondary" className="gap-1.5 font-mono text-[11px]">
              <HardDriveDownload className="size-3 text-cyan-300" />
              {bucket}
            </Badge>
          ) : null}

          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <Button
              variant="secondary"
              size="sm"
              className="h-8"
              onClick={handleRefresh}
              disabled={loading || refreshing || !bucket}
              aria-label="刷新当前目录"
              title="刷新"
              data-testid="btn-storage-refresh"
            >
              <RefreshCw className={cn("size-3.5", (loading || refreshing) && "animate-spin")} />
              <span className="hidden sm:inline">刷新</span>
            </Button>
            <Button
              variant="secondary"
              size="sm"
              className="h-8"
              onClick={openMkdir}
              disabled={!bucket || loading}
              aria-label="新建文件夹"
              title="新建文件夹"
              data-testid="btn-storage-mkdir"
            >
              <FolderPlus className="size-3.5" />
              <span className="hidden sm:inline">新建文件夹</span>
            </Button>
            <Button
              size="sm"
              className="h-8"
              onClick={() => fileInputRef.current?.click()}
              disabled={!canUpload || loading}
              aria-label="上传文件"
              title="上传文件（可多选，也可直接拖拽到列表）"
              data-testid="btn-storage-upload"
            >
              {uploadStats.active > 0 ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
              {uploadStats.active > 0 ? `上传中 (${uploadStats.active})` : "上传文件"}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={handleFileInput}
              data-testid="storage-upload-input"
              aria-hidden="true"
              tabIndex={-1}
            />
          </div>
        </div>

        {/* 面包屑 */}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-8 shrink-0 text-slate-300"
            onClick={() => navigateTo(parentPrefix(prefix))}
            disabled={!prefix || loading}
            aria-label="上一级"
            title="上一级"
            data-testid="btn-storage-up"
          >
            <ArrowUpToLine className="size-4" />
          </Button>
          <nav
            aria-label="当前前缀"
            data-testid="storage-breadcrumb"
            className="scrollbar-thin flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto rounded-lg border border-white/[0.06] bg-black/25 px-1.5 py-1 text-xs"
          >
            <button
              type="button"
              onClick={() => navigateTo("")}
              title="根目录"
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 font-medium transition-colors hover:bg-white/[0.07] hover:text-cyan-200",
                crumbs.length === 0 ? "text-cyan-200" : "text-slate-400",
              )}
            >
              <HardDriveDownload className="size-3.5" />
              <span>根目录</span>
            </button>
            {crumbs.map((seg, idx) => (
              <React.Fragment key={seg.prefix}>
                <ChevronRight className="size-3 shrink-0 text-slate-600" />
                <button
                  type="button"
                  onClick={() => navigateTo(seg.prefix)}
                  title={seg.prefix}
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
          <div className="relative w-[150px] sm:w-[220px]">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
            <Input
              data-testid="storage-object-search"
              aria-label="筛选当前目录"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="筛选当前目录…"
              className="h-8 pl-8 pr-7 text-xs"
            />
            {search ? (
              <button
                type="button"
                aria-label="清空筛选"
                onClick={() => setSearch("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-500 hover:bg-white/10 hover:text-slate-200"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
        </div>
      </div>

      {/* 错误横幅 */}
      {error ? (
        <div
          className="mx-3 mt-3 flex items-start gap-2.5 rounded-xl border border-rose-400/25 bg-rose-500/[0.08] px-3 py-2.5 text-xs text-rose-200 sm:mx-4"
          role="alert"
          data-testid="storage-error-banner"
        >
          <AlertCircle className="mt-0.5 size-4 shrink-0 text-rose-300" />
          <div className="min-w-0 flex-1">
            <div className="font-medium text-rose-100">无法读取对象列表</div>
            <div className="mt-0.5 break-words text-rose-200/80">{error}</div>
          </div>
          <Button
            variant="secondary"
            size="sm"
            className="h-7 shrink-0 border-rose-400/30 bg-rose-500/10 text-rose-100 hover:bg-rose-500/20"
            onClick={() => reload()}
            data-testid="btn-storage-retry"
          >
            <RotateCcw className="size-3.5" />
            重试
          </Button>
        </div>
      ) : null}

      {/* 上传队列 */}
      {uploads.length > 0 ? (
        <div className="mx-3 mt-3 shrink-0 overflow-hidden rounded-xl border border-cyan-400/20 bg-cyan-400/[0.04] sm:mx-4" data-testid="storage-uploads">
          <div className="flex items-center gap-2 border-b border-white/[0.06] px-3 py-2">
            <CloudUpload className="size-3.5 text-cyan-300" />
            <span className="text-xs font-medium text-slate-200">上传队列</span>
            <span className="text-[11px] text-slate-500">
              {uploadStats.active > 0 ? `${uploadStats.active} 个进行中 · ` : ""}
              成功 {uploadStats.done}
              {uploadStats.failed > 0 ? ` · 失败 ${uploadStats.failed}` : ""}
            </span>
            <button
              type="button"
              onClick={clearFinishedUploads}
              disabled={uploads.every((u) => u.status === "uploading" || u.status === "queued")}
              className="ml-auto rounded-md px-2 py-0.5 text-[11px] text-slate-400 transition-colors hover:bg-white/[0.07] hover:text-slate-200 disabled:opacity-40"
              data-testid="btn-clear-uploads"
            >
              清除已完成
            </button>
          </div>
          <ul className="scrollbar-thin max-h-[190px] space-y-1 overflow-y-auto p-2">
            {uploads.map((u, idx) => {
              const pct = u.size > 0 ? Math.min(100, Math.round((u.loaded / u.size) * 100)) : u.status === "success" ? 100 : 0;
              return (
                <li
                  key={u.id}
                  data-testid={`storage-upload-item-${idx}`}
                  data-status={u.status}
                  className="flex items-center gap-2.5 rounded-lg bg-black/20 px-2.5 py-1.5"
                >
                  <ObjectKindTile name={u.name} className="size-7 rounded-md" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-xs text-slate-200" title={u.name}>
                        {u.name}
                      </span>
                      <span className="mono shrink-0 text-[10.5px] text-slate-500">
                        {u.status === "success" || u.status === "error"
                          ? formatBytes(u.size)
                          : `${formatBytes(u.loaded)} / ${formatBytes(u.size)}`}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center gap-2">
                      <Progress
                        value={u.status === "error" ? pct : pct}
                        className="h-1.5 flex-1"
                        indicatorClassName={
                          u.status === "error"
                            ? "bg-gradient-to-r from-rose-500 to-rose-400 shadow-[0_0_10px_rgba(244,63,94,0.5)]"
                            : u.status === "success"
                              ? "bg-gradient-to-r from-emerald-400 to-teal-400 shadow-[0_0_10px_rgba(52,211,153,0.5)]"
                              : undefined
                        }
                      />
                      {u.status === "uploading" || u.status === "queued" ? (
                        <span className="mono w-9 shrink-0 text-right text-[10.5px] text-cyan-200">{u.status === "queued" ? "等待" : `${pct}%`}</span>
                      ) : u.status === "success" ? (
                        <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px] text-emerald-300">
                          <CheckCircle2 className="size-3" />
                          完成
                        </span>
                      ) : (
                        <span className="inline-flex max-w-[160px] shrink-0 items-center gap-1 truncate text-[10.5px] text-rose-300" title={u.error}>
                          <XCircle className="size-3 shrink-0" />
                          <span className="truncate">{u.error || "失败"}</span>
                        </span>
                      )}
                    </div>
                  </div>
                  {u.status === "error" ? (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="size-7 shrink-0 text-slate-300 hover:text-cyan-200"
                      onClick={() => retryUpload(u.id)}
                      aria-label={`重试上传 ${u.name}`}
                      title="重试"
                      data-testid={`storage-upload-retry-${idx}`}
                    >
                      <RotateCcw className="size-3.5" />
                    </Button>
                  ) : null}
                  {u.status !== "uploading" ? (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="size-7 shrink-0 text-slate-400 hover:text-slate-100"
                      onClick={() => removeUpload(u.id)}
                      aria-label={`移除 ${u.name}`}
                      title="移除"
                      data-testid={`storage-upload-remove-${idx}`}
                    >
                      <X className="size-3.5" />
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {/* 批量选择栏 */}
      {selected.size > 0 ? (
        <div
          className="mx-3 mt-3 flex shrink-0 flex-wrap items-center gap-2 rounded-xl border border-cyan-400/25 bg-cyan-400/[0.07] px-3 py-2 text-xs sm:mx-4"
          data-testid="storage-selection-bar"
        >
          <CheckCircle2 className="size-3.5 text-cyan-300" />
          <span className="text-cyan-100">
            已选择 <span className="font-semibold">{selected.size}</span> 项
            {selectedObjects.length !== selected.size ? `（其中 ${selectedObjects.length} 个文件）` : ""}
          </span>
          {selectedObjects.length > 0 ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-slate-200"
              onClick={downloadSelected}
              data-testid="btn-storage-batch-download"
            >
              <Download className="size-3.5" />
              下载所选
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-rose-300 hover:bg-rose-500/15 hover:text-rose-200"
            onClick={() => openDelete(selectedEntries)}
            data-testid="btn-storage-batch-delete"
          >
            <Trash2 className="size-3.5" />
            删除所选
          </Button>
          <button type="button" className="ml-auto text-[11px] text-slate-400 hover:text-slate-200" onClick={() => setSelected(new Set())}>
            取消选择
          </button>
        </div>
      ) : null}

      {/* 对象列表区域 */}
      <div className="scrollbar-thin relative min-h-0 flex-1 overflow-y-auto px-2 pb-3 sm:px-3" data-testid="storage-list">
        {/* 表头 */}
        {!loading && data ? (
          <div className="sticky top-0 z-[5] mt-2 grid grid-cols-[28px_minmax(0,1fr)_40px] items-center gap-2 rounded-lg border-b border-white/[0.06] bg-[#090e1c]/95 px-2 py-1.5 text-[11px] font-medium text-slate-500 backdrop-blur-md md:grid-cols-[28px_minmax(0,1fr)_92px_136px_40px]">
            <input
              type="checkbox"
              aria-label="全选当前列表"
              checked={allVisibleSelected}
              onChange={toggleSelectAll}
              disabled={entries.length === 0}
              className="size-3.5 cursor-pointer rounded border-white/20 bg-transparent accent-cyan-400"
            />
            <div>名称</div>
            <div className="hidden text-right md:block">大小</div>
            <div className="hidden md:block">修改时间</div>
            <div className="text-right">操作</div>
          </div>
        ) : null}

        {/* 加载骨架 */}
        {loading ? (
          <div className="space-y-1.5 px-2 py-3" data-testid="storage-loading-skeleton">
            {Array.from({ length: 7 }).map((_, i) => (
              <div key={i} className="flex items-center gap-3 py-1.5">
                <div className="skeleton size-3.5 rounded" />
                <div className="skeleton size-8 rounded-lg" />
                <div className="skeleton h-3.5 rounded" style={{ width: `${24 + ((i * 17) % 32)}%` }} />
                <div className="skeleton ml-auto hidden h-3 w-14 rounded sm:block" />
                <div className="skeleton hidden h-3 w-24 rounded md:block" />
              </div>
            ))}
          </div>
        ) : null}

        {/* 空目录 */}
        {!loading && !error && data && allEntries.length === 0 ? (
          <div className="flex h-full min-h-[240px] items-center justify-center" data-testid="storage-empty">
            <EmptyState
              compact
              icon={<CloudUpload className="size-6" />}
              title={prefix ? "这个目录是空的" : "Bucket 里还没有对象"}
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

        {/* 筛选无结果 */}
        {!loading && !error && data && allEntries.length > 0 && entries.length === 0 ? (
          <div className="flex h-full min-h-[200px] flex-col items-center justify-center gap-2 text-center" data-testid="storage-search-empty">
            <div className="icon-tile size-11 text-cyan-300">
              <Search className="size-5" />
            </div>
            <div className="text-sm font-medium text-slate-200">当前目录没有符合「{search}」的对象</div>
            <Button size="sm" variant="secondary" onClick={() => setSearch("")}>
              清除筛选
            </Button>
          </div>
        ) : null}

        {/* 对象行 */}
        {!loading && data && entries.length > 0 ? (
          <div className="mt-1 space-y-0.5" role="rowgroup">
            {entries.map((entry, index) => {
              const isSelected = selected.has(entry.key);
              return (
                <div
                  key={entry.key}
                  role="row"
                  data-testid={`storage-row-${index}`}
                  data-key={entry.key}
                  data-kind={entry.kind}
                  data-selected={isSelected ? "true" : "false"}
                  tabIndex={0}
                  onDoubleClick={() => {
                    if (entry.isFolder) navigateTo(entry.key);
                    else downloadEntry(entry);
                  }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter") {
                      if (entry.isFolder) navigateTo(entry.key);
                      else openShare(entry);
                    } else if (e.key === " ") {
                      e.preventDefault();
                      toggleSelect(entry.key);
                    } else if (e.key === "Delete") {
                      openDelete([entry]);
                    }
                  }}
                  className={cn(
                    "group grid cursor-default grid-cols-[28px_minmax(0,1fr)_40px] items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] outline-none transition-colors duration-150 md:grid-cols-[28px_minmax(0,1fr)_92px_136px_40px]",
                    isSelected
                      ? "bg-cyan-400/[0.10] shadow-[inset_0_0_0_1px_rgba(34,211,238,0.22)]"
                      : "hover:bg-white/[0.055] focus-visible:bg-white/[0.055] focus-visible:shadow-[inset_0_0_0_1px_rgba(34,211,238,0.35)]",
                  )}
                >
                  <input
                    type="checkbox"
                    aria-label={`选择 ${entry.name}`}
                    checked={isSelected}
                    onChange={() => toggleSelect(entry.key)}
                    onClick={(e) => e.stopPropagation()}
                    className="size-3.5 cursor-pointer rounded border-white/20 bg-transparent accent-cyan-400"
                  />

                  <div className="flex min-w-0 items-center gap-2.5">
                    <ObjectKindTile name={entry.name} isFolder={entry.isFolder} />
                    <div className="min-w-0 flex-1">
                      <button
                        type="button"
                        title={entry.isFolder ? `打开 ${entry.key}` : entry.key}
                        onClick={() => {
                          if (entry.isFolder) navigateTo(entry.key);
                          else toggleSelect(entry.key);
                        }}
                        className={cn(
                          "block max-w-full truncate text-left text-[13px] leading-5 transition-colors",
                          entry.isFolder ? "font-medium text-slate-100 hover:text-cyan-200" : "text-slate-200 hover:text-cyan-100",
                        )}
                      >
                        {entry.name}
                      </button>
                      <div className="mono truncate text-[10.5px] leading-tight text-slate-600 md:hidden">
                        {entry.isFolder ? "文件夹" : `${formatBytes(entry.size || 0)} · ${formatShortTime(entry.lastModified)}`}
                      </div>
                    </div>
                  </div>

                  <div className="mono hidden text-right text-xs text-slate-400 md:block">
                    {entry.isFolder ? "—" : formatBytes(entry.size || 0)}
                  </div>
                  <div className="mono hidden truncate text-xs text-slate-500 md:block" title={formatDateTime(entry.lastModified)}>
                    {entry.isFolder ? "—" : formatShortTime(entry.lastModified)}
                  </div>

                  <div className="flex justify-end">
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="size-7 text-slate-400 opacity-70 transition-opacity hover:text-slate-100 group-hover:opacity-100 data-[state=open]:opacity-100"
                          aria-label={`${entry.name} 的操作菜单`}
                          title="操作"
                          data-testid={`storage-row-menu-${index}`}
                        >
                          <MoreHorizontal className="size-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-44" data-testid={`storage-row-menu-content-${index}`}>
                        {entry.isFolder ? (
                          <DropdownMenuItem
                            onSelect={() => {
                              // Radix 菜单关闭后焦点会还原到触发器；延迟到下一帧再跳转，避免与菜单焦点管理冲突
                              window.setTimeout(() => navigateTo(entry.key), 0);
                            }}
                            data-testid={`storage-row-action-open-${index}`}
                          >
                            <ExternalLink className="size-4" />
                            打开
                          </DropdownMenuItem>
                        ) : (
                          <>
                            <DropdownMenuItem
                              onSelect={() => window.setTimeout(() => downloadEntry(entry), 0)}
                              data-testid={`storage-row-action-download-${index}`}
                            >
                              <Download className="size-4" />
                              下载
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onSelect={() => window.setTimeout(() => openShare(entry), 0)}
                              data-testid={`storage-row-action-share-${index}`}
                            >
                              <Link2 className="size-4" />
                              生成分享链接
                            </DropdownMenuItem>
                          </>
                        )}
                        <DropdownMenuItem
                          onSelect={() => window.setTimeout(() => openRename(entry), 0)}
                          data-testid={`storage-row-action-rename-${index}`}
                        >
                          <Pencil className="size-4" />
                          重命名
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          onSelect={() => window.setTimeout(() => openDelete([entry]), 0)}
                          className="text-rose-300 focus:bg-rose-500/15 focus:text-rose-200 [&_svg]:text-rose-300"
                          data-testid={`storage-row-action-delete-${index}`}
                        >
                          <Trash2 className="size-4" />
                          删除
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </div>
              );
            })}

            {/* 加载更多 */}
            {data.truncated ? (
              <div className="flex justify-center py-3">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={loadMore}
                  disabled={loadingMore}
                  data-testid="btn-storage-load-more"
                >
                  {loadingMore ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
                  {loadingMore ? "加载中…" : "加载更多"}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* 底部统计 */}
      {data && !loading ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-white/[0.06] px-4 py-2 text-[11px] text-slate-500">
          <span>
            共 <span className="font-medium text-slate-300">{data.folders.length + data.objects.length}</span> 项
            {data.folders.length > 0 ? ` · ${data.folders.length} 个文件夹` : ""}
            {data.objects.length > 0
              ? ` · ${data.objects.length} 个对象（${formatBytes(data.objects.reduce((s, o) => s + (o.size || 0), 0))}）`
              : ""}
            {data.truncated ? " · 还有更多" : ""}
            {search && allEntries.length !== entries.length ? ` · 筛选出 ${entries.length} 项` : ""}
          </span>
          <span className="mono hidden truncate sm:inline" title={`${bucket}/${prefix}`}>
            s3://{bucket}/{prefix}
          </span>
        </div>
      ) : null}

      {/* 拖拽上传覆盖层 */}
      {dragging ? (
        <div
          className="pointer-events-none absolute inset-2 z-30 flex flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed border-cyan-400/75 bg-[#050b18]/85 backdrop-blur-sm animate-fade-in"
          data-testid="storage-dropzone-overlay"
        >
          <div className="relative">
            <div className="absolute inset-0 -z-10 scale-150 rounded-full bg-cyan-400/25 blur-2xl" />
            <div className="icon-tile size-16 rounded-2xl text-cyan-300">
              <CloudUpload className="size-8" />
            </div>
          </div>
          <div className="text-sm font-semibold text-cyan-50">释放文件以上传</div>
          <div className="mono max-w-[80%] truncate text-xs text-cyan-200/80">
            目标：{bucket}/{prefix || ""}
          </div>
        </div>
      ) : null}

      {/* 新建文件夹对话框 */}
      <Dialog open={mkdirOpen} onOpenChange={(o) => (!mkdirBusy ? setMkdirOpen(o) : undefined)}>
        <DialogContent className="max-w-md" data-testid="storage-mkdir-dialog">
          <DialogHeader>
            <div className="mb-2 flex items-center gap-3">
              <div className="flex size-10 items-center justify-center rounded-xl border border-cyan-400/30 bg-cyan-500/15 text-cyan-300">
                <FolderPlus className="size-5" />
              </div>
              <DialogTitle>新建文件夹</DialogTitle>
            </div>
            <DialogDescription>
              将在 <span className="mono text-slate-300">{bucket}/{prefix}</span> 下创建一个 0 字节目录占位对象。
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
              <Label htmlFor="storage-mkdir-name">文件夹名称</Label>
              <Input
                id="storage-mkdir-name"
                value={mkdirName}
                onChange={(e) => {
                  setMkdirName(e.target.value);
                  if (mkdirError) setMkdirError(null);
                }}
                placeholder="例如：backups"
                data-testid="input-storage-mkdir-name"
                autoComplete="off"
                autoFocus
              />
              {mkdirError ? (
                <p className="flex items-center gap-1 text-xs text-rose-300" role="alert" data-testid="storage-mkdir-error">
                  <AlertCircle className="size-3" />
                  {mkdirError}
                </p>
              ) : null}
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setMkdirOpen(false)} disabled={mkdirBusy}>
                取消
              </Button>
              <Button type="submit" disabled={mkdirBusy} data-testid="btn-confirm-storage-mkdir">
                {mkdirBusy && <Loader2 className="size-4 animate-spin" />}
                创建
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* 重命名对话框 */}
      <Dialog open={Boolean(renameTarget)} onOpenChange={(o) => (!renameBusy && !o ? setRenameTarget(null) : undefined)}>
        <DialogContent className="max-w-md" data-testid="storage-rename-dialog">
          <DialogHeader>
            <div className="mb-2 flex items-center gap-3">
              <div className="flex size-10 items-center justify-center rounded-xl border border-violet-400/30 bg-violet-500/15 text-violet-300">
                <Pencil className="size-5" />
              </div>
              <DialogTitle>{renameTarget?.isFolder ? "重命名文件夹" : "重命名对象"}</DialogTitle>
            </div>
            <DialogDescription>
              {renameTarget?.isFolder
                ? "文件夹将按前缀批量复制到新名称下，随后删除旧前缀下的全部对象。"
                : "对象将通过 Copy + Delete 移动到新 key。"}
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
              <Label htmlFor="storage-rename-input">新名称</Label>
              <Input
                id="storage-rename-input"
                value={renameValue}
                onChange={(e) => {
                  setRenameValue(e.target.value);
                  if (renameError) setRenameError(null);
                }}
                data-testid="input-storage-rename"
                autoComplete="off"
                autoFocus
              />
              <p className="mono truncate text-[11px] text-slate-500" title={renameTarget?.key}>
                原 key：{renameTarget?.key}
              </p>
              {renameError ? (
                <p className="flex items-center gap-1 text-xs text-rose-300" role="alert" data-testid="storage-rename-error">
                  <AlertCircle className="size-3" />
                  {renameError}
                </p>
              ) : null}
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setRenameTarget(null)} disabled={renameBusy}>
                取消
              </Button>
              <Button type="submit" disabled={renameBusy} data-testid="btn-confirm-storage-rename">
                {renameBusy && <Loader2 className="size-4 animate-spin" />}
                重命名
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* 删除确认 */}
      <StorageConfirmDialog
        open={Boolean(deleteTargets)}
        onOpenChange={(o) => {
          if (!o && !deleting) setDeleteTargets(null);
        }}
        title={deleteTargets && deleteTargets.length > 1 ? `删除 ${deleteTargets.length} 项对象` : "删除对象"}
        description={
          deleteTargets?.some((t) => t.isFolder)
            ? "文件夹将被递归删除，其中的全部对象都无法恢复。此操作不可撤销。"
            : "删除后的对象无法恢复。此操作不可撤销。"
        }
        confirmText={deleting ? "删除中…" : "确认删除"}
        loading={deleting}
        onConfirm={confirmDelete}
        testId="storage-delete-dialog"
        confirmTestId="btn-confirm-storage-delete"
        cancelTestId="btn-cancel-storage-delete"
      >
        {deleteTargets && deleteTargets.length > 0 ? (
          <div className="scrollbar-thin max-h-[150px] space-y-1 overflow-y-auto rounded-xl border border-white/[0.07] bg-black/25 p-2">
            {deleteTargets.slice(0, 8).map((t) => (
              <div key={t.key} className="flex items-center gap-2 text-xs text-slate-300">
                <ObjectKindTile name={t.name} isFolder={t.isFolder} className="size-6 rounded-md" />
                <span className="truncate font-medium">{t.name}</span>
                <span className="mono ml-auto shrink-0 text-[10.5px] text-slate-500">{t.isFolder ? "文件夹" : formatBytes(t.size || 0)}</span>
              </div>
            ))}
            {deleteTargets.length > 8 ? (
              <div className="px-1 pt-1 text-[11px] text-slate-500">还有 {deleteTargets.length - 8} 项…</div>
            ) : null}
          </div>
        ) : null}
      </StorageConfirmDialog>

      {/* 分享链接对话框 */}
      <Dialog open={Boolean(share)} onOpenChange={closeShare}>
        <DialogContent className="max-h-[min(85dvh,720px)] max-w-lg gap-3 overflow-y-auto scrollbar-thin" data-testid="storage-share-dialog">
          <DialogHeader>
            <div className="flex items-center gap-3">
              <div className="icon-tile size-9 shrink-0 rounded-xl text-cyan-300">
                <Share2 className="size-4" />
              </div>
              <div className="min-w-0">
                <DialogTitle className="text-base">生成分享链接</DialogTitle>
                <DialogDescription className="truncate text-xs">
                  <span className="mono">{share?.name}</span>
                </DialogDescription>
              </div>
            </div>
          </DialogHeader>

          {share ? (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="storage-share-expires">有效期</Label>
                  <select
                    id="storage-share-expires"
                    data-testid="storage-share-expires"
                    value={share.expiresSec}
                    onChange={(e) => void generateShare(share.key, share.name, Number(e.target.value), share.download)}
                    disabled={share.loading}
                    className="h-9 w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 text-sm text-slate-100 outline-none transition-colors hover:border-[rgba(148,178,255,0.28)] focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/15"
                  >
                    {SHARE_EXPIRY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex items-end">
                  <div className="flex h-9 w-full items-center justify-between gap-3 rounded-lg border border-[rgba(148,178,255,0.12)] bg-[rgba(148,178,255,0.03)] px-3">
                    <Label htmlFor="storage-share-download" className="cursor-pointer text-slate-300">
                      作为附件下载
                    </Label>
                    <Switch
                      id="storage-share-download"
                      checked={share.download}
                      onCheckedChange={(v) => void generateShare(share.key, share.name, share.expiresSec, v)}
                      disabled={share.loading}
                      data-testid="switch-storage-share-download"
                    />
                  </div>
                </div>
              </div>

              {share.loading ? (
                <div className="flex h-[86px] items-center justify-center gap-2 rounded-xl border border-cyan-400/20 bg-cyan-400/[0.05] text-xs text-cyan-100" data-testid="storage-share-loading">
                  <Loader2 className="size-4 animate-spin text-cyan-300" />
                  正在生成预签名 URL…
                </div>
              ) : share.error ? (
                <div className="flex items-start gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200" role="alert" data-testid="storage-share-error">
                  <AlertCircle className="mt-0.5 size-4 shrink-0" />
                  <div className="min-w-0 flex-1 break-words">{share.error}</div>
                  <Button size="sm" variant="secondary" className="h-7" onClick={() => void generateShare(share.key, share.name, share.expiresSec, share.download)}>
                    <RotateCcw className="size-3.5" />
                    重试
                  </Button>
                </div>
              ) : (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="storage-share-url">预签名链接</Label>
                    <div className="relative">
                      <textarea
                        id="storage-share-url"
                        data-testid="storage-share-url"
                        readOnly
                        value={share.url || ""}
                        onFocus={(e) => e.currentTarget.select()}
                        rows={3}
                        className="mono scrollbar-thin w-full resize-none break-all rounded-xl border border-[rgba(148,178,255,0.16)] bg-black/35 px-3 py-2.5 pr-3 text-[11.5px] leading-relaxed text-cyan-100 outline-none focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/15"
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 rounded-xl border border-white/[0.07] bg-white/[0.025] px-3 py-2 text-[11px] text-slate-400">
                    <Badge variant="success" className="gap-1">
                      <CheckCircle2 className="size-3" />
                      已生成
                    </Badge>
                    <span>
                      有效期 {expiryLabel(share.expiresSec)}，将于 <span className="mono text-slate-300">{formatDateTime(share.expiresAt)}</span> 失效
                    </span>
                    <span className="mono ml-auto hidden text-slate-500 sm:inline">SigV4 Presigned GET</span>
                  </div>
                </>
              )}
            </div>
          ) : null}

          <DialogFooter>
            <Button variant="outline" onClick={() => closeShare(false)} disabled={share?.loading}>
              关闭
            </Button>
            <Button
              variant="secondary"
              onClick={() => share && void generateShare(share.key, share.name, share.expiresSec, share.download)}
              disabled={!share || share.loading}
              data-testid="btn-regenerate-share"
            >
              <RefreshCw className={cn("size-3.5", share?.loading && "animate-spin")} />
              重新生成
            </Button>
            <Button onClick={() => void copyShareUrl()} disabled={!share?.url || share.loading} data-testid="btn-copy-share-url" className="gap-1.5">
              <Copy className="size-4" />
              复制链接
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
