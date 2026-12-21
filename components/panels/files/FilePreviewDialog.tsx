"use client";

import * as React from "react";
import {
  AlertCircle,
  Binary,
  Check,
  ClipboardCopy,
  Download,
  FileText,
  Image as ImageIcon,
  Loader2,
  Pencil,
  RefreshCw,
  WrapText,
} from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { api, errorMessage } from "@/lib/api";
import { cn, copyToClipboard } from "@/lib/utils";
import { KindIcon, KindLabel } from "./kind-icons";
import { fileKind, formatFullTime, formatSize, type RemoteEntry } from "./fileUtils";

export interface ReadFileResponse {
  path: string;
  name: string;
  size: number;
  content: string;
  truncated: boolean;
  binary: boolean;
  mode: number;
  permissions: string;
}

export interface FilePreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  entry: RemoteEntry | null;
  onEdit?: (entry: RemoteEntry) => void;
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

const PREVIEW_MAX_BYTES = 262144; // 256 KiB
const IMAGE_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
const LAZY_EDITOR = React.lazy(() => import("./CodeEditorCore"));
const READONLY_PREFS = {
  tabSize: 2,
  insertSpaces: true,
  lineWrap: false,
  lineNumbers: true,
  autoIndent: false,
  autoCloseBrackets: false,
};

function isImageName(name: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(name);
}

/** 预览模式：image / text / binary-info / loading */
type PreviewMode = "loading" | "image" | "text" | "binary" | "error";

export function FilePreviewDialog({ open, onOpenChange, hostId, entry, onEdit, onNotify }: FilePreviewDialogProps) {
  const notify = React.useCallback(
    (msg: string, type: "info" | "success" | "error" = "info") => {
      if (onNotify) onNotify(msg, type);
      else if (type === "success") toast.success(msg);
      else if (type === "error") toast.error(msg);
      else toast.info(msg);
    },
    [onNotify],
  );

  const [mode, setMode] = React.useState<PreviewMode>("loading");
  const [text, setText] = React.useState<ReadFileResponse | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [wrap, setWrap] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [imgLoaded, setImgLoaded] = React.useState(false);
  const [imgError, setImgError] = React.useState(false);
  const [imgDims, setImgDims] = React.useState<{ w: number; h: number } | null>(null);
  const [reloadTick, setReloadTick] = React.useState(0);
  const loadSeq = React.useRef(0);

  const kind = entry ? fileKind(entry) : "other";
  const isImage = Boolean(entry && (isImageName(entry.name) || kind === "image"));
  const imageTooLarge = Boolean(entry && entry.size > IMAGE_MAX_BYTES);
  const downloadUrl = entry && hostId ? `/api/files/download?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(entry.path)}` : "";
  const inlineUrl = entry && hostId ? `/api/files/download?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(entry.path)}&inline=1&_t=${reloadTick}` : "";

  // 打开 / 切换文件 / 重新加载
  React.useEffect(() => {
    if (!open || !entry || !hostId) return;
    const seq = ++loadSeq.current;
    setCopied(false);
    setImgLoaded(false);
    setImgError(false);
    setImgDims(null);
    setError(null);
    setText(null);

    if (isImage) {
      if (imageTooLarge) {
        setMode("binary");
        setError("图片大小超过 10MB 预览上限，请下载后查看");
        return;
      }
      setMode("image");
      return;
    }
    // 音频/视频/PDF/压缩包/二进制：直接显示信息卡片，不尝试读取
    if (kind === "audio" || kind === "video" || kind === "pdf" || kind === "archive" || kind === "binary") {
      setMode("binary");
      return;
    }
    setMode("loading");
    (async () => {
      try {
        const res = await api<ReadFileResponse>(
          `/api/files/read?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(entry.path)}&maxBytes=${PREVIEW_MAX_BYTES}`,
        );
        if (seq !== loadSeq.current) return;
        if (res.binary) {
          setText(res);
          setMode("binary");
        } else {
          setText(res);
          setMode("text");
        }
      } catch (err) {
        if (seq !== loadSeq.current) return;
        setError(errorMessage(err));
        setMode("error");
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, entry?.path, entry?.size, hostId, reloadTick, isImage, imageTooLarge, kind]);

  const copyAll = React.useCallback(async () => {
    if (!text?.content) return;
    const ok = await copyToClipboard(text.content);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
      notify(`已复制「${entry?.name || "文件"}」全部内容`, "success");
    } else {
      notify("复制失败，请手动选择文本复制", "error");
    }
  }, [text, entry, notify]);

  const triggerDownload = () => {
    if (!downloadUrl) return;
    const a = document.createElement("a");
    a.href = downloadUrl;
    a.rel = "noopener";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    window.setTimeout(() => {
      try {
        document.body.removeChild(a);
      } catch {
        /* ignore */
      }
    }, 800);
  };

  const editable = Boolean(entry && (mode === "text" || mode === "binary" || mode === "image"));
  const canEdit = Boolean(entry && onEdit && (kind === "text" || kind === "code" || kind === "config" || kind === "other" || kind === "link"));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        hideClose
        className="flex h-[min(86dvh,760px)] max-h-[min(90dvh,820px)] w-[calc(100vw-1rem)] max-w-4xl flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:w-[calc(100vw-2rem)]"
        data-testid="file-preview-dialog"
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <div className="pointer-events-none absolute inset-x-8 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/70 to-transparent" />
        {/* 头部 */}
        <DialogHeader className="flex shrink-0 flex-row items-center gap-2.5 border-b border-white/[0.07] bg-[#0a0f1e]/70 px-3 py-2.5 pr-3 sm:px-4">
          <KindIcon kind={kind} className="size-8 shrink-0" />
          <div className="min-w-0 flex-1">
            <DialogTitle className="flex items-center gap-2 text-sm font-semibold sm:text-base">
              <span className="truncate">{entry?.name || "预览"}</span>
              <span className="hidden shrink-0 rounded-full border border-cyan-400/25 bg-cyan-400/10 px-1.5 py-0.5 text-[10px] font-normal text-cyan-200 sm:inline-flex">
                预览
              </span>
            </DialogTitle>
            <DialogDescription className="mono mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 truncate text-[11px] text-slate-400">
              <span className="truncate" title={entry?.path}>
                {entry?.path}
              </span>
              {entry ? (
                <>
                  <span className="text-slate-600">·</span>
                  <span className="shrink-0">{entry.type === "dir" ? "目录" : formatSize(entry.size)}</span>
                  {entry.permissions ? (
                    <>
                      <span className="hidden text-slate-600 sm:inline">·</span>
                      <span className="hidden md:inline">{entry.permissions}</span>
                    </>
                  ) : null}
                </>
              ) : null}
            </DialogDescription>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {mode === "text" ? (
              <Button
                variant="ghost"
                size="icon-sm"
                title={wrap ? "关闭自动换行" : "开启自动换行"}
                aria-label="切换自动换行"
                aria-pressed={wrap}
                data-testid="btn-file-preview-wrap"
                onClick={() => setWrap((v) => !v)}
                className={cn("size-8", wrap ? "bg-cyan-400/15 text-cyan-200" : "text-slate-300")}
              >
                <WrapText className="size-4" />
              </Button>
            ) : null}
            {mode === "text" ? (
              <Button
                variant="ghost"
                size="icon-sm"
                title="复制全部内容"
                aria-label="复制全部内容"
                data-testid="btn-file-preview-copy"
                onClick={() => void copyAll()}
                className="size-8 text-slate-300"
              >
                {copied ? <Check className="size-4 text-emerald-300" /> : <ClipboardCopy className="size-4" />}
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="icon-sm"
              title="重新加载"
              aria-label="重新加载预览"
              data-testid="btn-file-preview-reload"
              onClick={() => setReloadTick((t) => t + 1)}
              className="size-8 text-slate-300"
            >
              <RefreshCw className="size-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              title="下载文件"
              aria-label="下载文件"
              data-testid="btn-file-preview-download"
              onClick={triggerDownload}
              className="size-8 text-slate-300"
            >
              <Download className="size-4" />
            </Button>
            {canEdit ? (
              <Button
                variant="secondary"
                size="sm"
                className="h-8 gap-1.5"
                data-testid="btn-file-preview-edit"
                onClick={() => {
                  onOpenChange(false);
                  if (entry && onEdit) onEdit(entry);
                }}
              >
                <Pencil className="size-3.5" />
                编辑
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="sm"
              className="h-8 px-2.5 text-slate-300"
              data-testid="btn-file-preview-close"
              onClick={() => onOpenChange(false)}
            >
              关闭
            </Button>
          </div>
        </DialogHeader>

        {/* 主体 */}
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-[#060a16]" data-testid="file-preview-body">
          {mode === "loading" ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 text-slate-400" data-testid="file-preview-loading">
              <Loader2 className="size-6 animate-spin text-cyan-300" />
              <span className="text-xs">正在读取文件内容…</span>
            </div>
          ) : null}

          {mode === "error" ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center" data-testid="file-preview-error">
              <div className="flex size-12 items-center justify-center rounded-xl border border-rose-400/30 bg-rose-500/12 text-rose-300">
                <AlertCircle className="size-6" />
              </div>
              <div className="text-sm font-medium text-rose-100">无法预览该文件</div>
              <p className="max-w-md break-words text-xs text-rose-200/80">{error || "读取失败"}</p>
              <div className="flex items-center gap-2">
                <Button variant="secondary" size="sm" onClick={() => setReloadTick((t) => t + 1)}>
                  <RefreshCw className="size-3.5" />
                  重试
                </Button>
                <Button variant="outline" size="sm" onClick={triggerDownload}>
                  <Download className="size-3.5" />
                  下载文件
                </Button>
              </div>
            </div>
          ) : null}

          {mode === "image" ? (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto bg-[radial-gradient(ellipse_at_center,rgba(34,211,238,0.06),transparent_70%)] p-4 scrollbar-thin">
                {!imgLoaded && !imgError ? (
                  <div className="absolute inset-0 flex items-center justify-center gap-2 text-xs text-slate-400">
                    <Loader2 className="size-4 animate-spin text-cyan-300" />
                    正在加载图片…
                  </div>
                ) : null}
                {imgError ? (
                  <div className="flex flex-col items-center gap-2 text-center text-rose-200">
                    <ImageIcon className="size-8 opacity-70" />
                    <div className="text-sm">图片加载失败</div>
                    <Button variant="secondary" size="sm" onClick={() => setReloadTick((t) => t + 1)}>
                      重试
                    </Button>
                  </div>
                ) : (
                  <img
                    key={reloadTick}
                    src={inlineUrl}
                    alt={entry?.name || "图片预览"}
                    data-testid="file-preview-image"
                    onLoad={(e) => {
                      const el = e.currentTarget;
                      setImgLoaded(true);
                      setImgDims({ w: el.naturalWidth, h: el.naturalHeight });
                    }}
                    onError={() => {
                      setImgLoaded(false);
                      setImgError(true);
                    }}
                    className={cn(
                      "max-h-full max-w-full rounded-lg border border-white/10 bg-[repeating-conic-gradient(#111827_0%_25%,#0b1120_0%_50%)] bg-[length:16px_16px] object-contain shadow-[0_16px_48px_-16px_rgba(0,0,0,0.8)] transition-opacity",
                      imgLoaded ? "opacity-100" : "opacity-0",
                    )}
                  />
                )}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t border-white/[0.07] bg-[#0a0f1e]/70 px-4 py-2 text-[11px] text-slate-400">
                <span>{KIND_LABELS[kind] || "图片"}</span>
                {entry ? <span>{formatSize(entry.size)}</span> : null}
                {imgDims ? (
                  <span className="mono">
                    {imgDims.w} × {imgDims.h} px
                  </span>
                ) : null}
                <span className="ml-auto inline-flex items-center gap-1.5 text-emerald-300/90">
                  <Check className="size-3.5" />
                  内联预览
                </span>
              </div>
            </div>
          ) : null}

          {mode === "text" && text ? (
            <div className="flex min-h-0 flex-1 flex-col">
              {text.truncated ? (
                <div className="flex shrink-0 items-center gap-2 border-b border-amber-400/20 bg-amber-400/[0.07] px-3 py-1.5 text-[11px] text-amber-200" data-testid="file-preview-truncated">
                  <AlertCircle className="size-3.5 shrink-0" />
                  文件较大（{formatSize(text.size)}），仅预览前 {formatSize(PREVIEW_MAX_BYTES)} 内容，完整内容请下载或使用编辑器查看。
                </div>
              ) : null}
              <div className="min-h-0 flex-1 overflow-hidden">
                <React.Suspense
                  fallback={
                    <div className="flex h-full items-center justify-center gap-2 text-xs text-slate-400">
                      <Loader2 className="size-4 animate-spin text-cyan-300" />
                      正在加载代码高亮…
                    </div>
                  }
                >
                  <LAZY_EDITOR
                    key={`${entry?.path}:${reloadTick}:${wrap ? "wrap" : "nowrap"}`}
                    value={text.content}
                    fileName={entry?.name || text.name}
                    readOnly
                    prefs={{ ...READONLY_PREFS, lineWrap: wrap }}
                    testId="file-preview-text"
                    ariaLabel={`预览 ${entry?.name || "文件"}`}
                  />
                </React.Suspense>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t border-white/[0.07] bg-[#0a0f1e]/70 px-3 py-1.5 text-[11px] text-slate-400 sm:px-4">
                <span className="inline-flex items-center gap-1.5">
                  <FileText className="size-3.5 text-slate-500" />
                  只读预览
                </span>
                <span>{formatSize(text.size)}</span>
                <span className="mono">{text.permissions}</span>
                {entry?.mtime ? <span className="hidden sm:inline">{formatFullTime(entry.mtime)}</span> : null}
                <span className="ml-auto inline-flex items-center gap-1.5">
                  {wrap ? "自动换行：开" : "自动换行：关"}
                </span>
              </div>
            </div>
          ) : null}

          {mode === "binary" ? (
            <div className="flex min-h-0 flex-1 flex-col">
              {error ? (
                <div className="mx-4 mt-4 flex items-center gap-2 rounded-lg border border-amber-400/25 bg-amber-400/[0.08] px-3 py-2 text-xs text-amber-200" data-testid="file-preview-notice">
                  <AlertCircle className="size-4 shrink-0" />
                  {error}
                </div>
              ) : null}
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-6 py-8 text-center" data-testid="file-preview-binary">
                <div className="icon-tile size-16 rounded-2xl text-slate-300">
                  <Binary className="size-8" />
                </div>
                <div>
                  <div className="text-base font-semibold text-slate-100">{entry?.name}</div>
                  <p className="mt-1 text-xs text-slate-400">
                    {text?.binary ? "这是一个二进制文件，无法以文本方式预览。" : "该类型文件暂不支持在线预览。"}
                  </p>
                </div>
                <div className="grid w-full max-w-sm grid-cols-2 gap-2 text-left text-xs sm:max-w-md">
                  <InfoCell label="类型">
                    <span className="inline-flex items-center gap-1.5">
                      <KindLabel kind={kind} />
                    </span>
                  </InfoCell>
                  <InfoCell label="大小">
                    <span className="mono">{formatSize(entry?.size ?? text?.size ?? 0)}</span>
                  </InfoCell>
                  <InfoCell label="权限">
                    <span className="mono">{text?.permissions || entry?.permissions || "—"}</span>
                  </InfoCell>
                  <InfoCell label="修改时间">
                    <span className="mono">{entry?.mtime ? formatFullTime(entry.mtime) : "—"}</span>
                  </InfoCell>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button size="sm" onClick={triggerDownload} data-testid="btn-file-preview-binary-download">
                    <Download className="size-3.5" />
                    下载文件
                  </Button>
                  {canEdit && !text?.binary ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        onOpenChange(false);
                        if (entry && onEdit) onEdit(entry);
                      }}
                    >
                      <Pencil className="size-3.5" />
                      仍要尝试编辑
                    </Button>
                  ) : null}
                </div>
                {text?.binary ? (
                  <p className="max-w-md text-[11px] leading-relaxed text-slate-500">
                    二进制文件（含 NUL 字节或非 UTF-8 内容）不支持在线编辑；请下载后使用本地工具处理。
                  </p>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>

        {/* 底部状态栏（移动端保持紧凑） */}
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-white/[0.07] bg-[#0a0f1e]/80 px-3 py-2 text-[11px] text-slate-500 sm:px-4">
          <span className="inline-flex items-center gap-1.5">
            <span className={cn("size-1.5 rounded-full", editable ? "bg-emerald-400" : "bg-slate-500")} />
            {mode === "text" ? "文本预览" : mode === "image" ? "图片预览" : mode === "binary" ? "二进制信息" : mode === "loading" ? "加载中" : "无法预览"}
          </span>
          <span className="ml-auto inline-flex items-center gap-1.5">
            <span className="kbd">Esc</span>
            关闭
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
}

const KIND_LABELS: Record<string, string> = {
  image: "图片",
  text: "文本",
  code: "代码",
  config: "配置",
  binary: "二进制",
  archive: "压缩包",
  audio: "音频",
  video: "视频",
  pdf: "文档",
  other: "文件",
  link: "符号链接",
};

function InfoCell({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-white/[0.07] bg-white/[0.025] px-2.5 py-1.5">
      <div className="text-[10px] uppercase tracking-wide text-slate-500">{label}</div>
      <div className="mt-0.5 truncate text-slate-200">{children}</div>
    </div>
  );
}

export default FilePreviewDialog;
