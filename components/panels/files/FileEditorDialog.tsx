"use client";

/**
 * SFTP 文本/代码文件在线编辑器对话框。
 *
 * 内核为 CodeMirror 6（CodeEditorCore 通过 React.lazy 按需加载，避免主包膨胀）：
 *  - 按扩展名 / 文件名 / shebang 自动选择语言与高亮（sh/py/js/ts/json/yaml/md/html/css/sql/xml/go/c/c++/java/php/ruby/lua/rust/ini/conf/toml/nginx/dockerfile 等）
 *  - 行号、当前行高亮、括号匹配与自动闭合、自动缩进、Tab/Shift+Tab、代码折叠、多光标、矩形选择
 *  - 撤销/重做、查找替换（Ctrl+F / Ctrl+H）、跳转到行（Ctrl+G）、注释切换（Ctrl+/）、选区匹配高亮、关键字补全、JSON 语法诊断
 *  - 深色主题、只读模式（二进制 / 超过 2MB）、重新加载、全屏、复制全部、换行开关、缩进宽度配置
 *  - Ctrl+S 保存（先写临时文件再原子 rename，保留原权限）、未保存关闭确认、保存失败保留编辑内容
 */
import * as React from "react";
import {
  AlertCircle,
  Binary,
  Check,
  ChevronDown,
  ClipboardCopy,
  Code2,
  CornerDownRight,
  FileWarning,
  Hash,
  Loader2,
  Maximize2,
  MessageSquareCode,
  Minimize2,
  Pencil,
  Redo2,
  RefreshCw,
  Replace,
  Save,
  Search,
  Undo2,
  WrapText,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { api, errorMessage } from "@/lib/api";
import { cn, copyToClipboard } from "@/lib/utils";
import { KindIcon, KindLabel } from "./kind-icons";
import { fileKind, formatSize, type RemoteEntry } from "./fileUtils";
import { detectLanguage, type EditorLanguageInfo } from "./fileEditorLanguage";
import { DEFAULT_EDITOR_PREFS, loadEditorPrefs, saveEditorPrefs, type EditorPrefs } from "./editorPrefs";
import type { CodeEditorHandle } from "./CodeEditorCore";
import type { ReadFileResponse } from "./FilePreviewDialog";

const LAZY_EDITOR = React.lazy(() => import("./CodeEditorCore"));

/** 超过该大小不可编辑（仅只读预览前 2MB） */
export const EDITOR_MAX_EDIT_BYTES = 2 * 1024 * 1024;

export interface FileEditorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  entry: RemoteEntry | null;
  onSaved?: (path: string, size: number) => void;
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

type Phase = "loading" | "ready" | "error";
type ConfirmKind = "close" | "reload" | null;

interface DocInfo {
  line: number;
  col: number;
  selectionLength: number;
  lines: number;
  selectedText: string;
}

const EMPTY_INFO: DocInfo = { line: 1, col: 1, selectionLength: 0, lines: 1, selectedText: "" };

function countBytes(s: string): number {
  try {
    return new TextEncoder().encode(s).length;
  } catch {
    return s.length;
  }
}

function toCRLF(s: string): string {
  return s.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n/g, "\r\n");
}

export function FileEditorDialog({ open, onOpenChange, hostId, entry, onSaved, onNotify }: FileEditorDialogProps) {
  const notify = React.useCallback(
    (msg: string, type: "info" | "success" | "error" = "info") => {
      if (onNotify) onNotify(msg, type);
      else if (type === "success") toast.success(msg);
      else if (type === "error") toast.error(msg);
      else toast.info(msg);
    },
    [onNotify],
  );

  const [phase, setPhase] = React.useState<Phase>("loading");
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [readData, setReadData] = React.useState<ReadFileResponse | null>(null);
  const [content, setContent] = React.useState("");
  const [original, setOriginal] = React.useState("");
  const [readonly, setReadonly] = React.useState(false);
  const [readonlyReason, setReadonlyReason] = React.useState<string | null>(null);
  const [hadCRLF, setHadCRLF] = React.useState(false);
  const [info, setInfo] = React.useState<DocInfo>(EMPTY_INFO);
  const [saving, setSaving] = React.useState(false);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [savedFlash, setSavedFlash] = React.useState(false);
  const [reloadTick, setReloadTick] = React.useState(0);
  const [prefs, setPrefs] = React.useState<EditorPrefs>(() => loadEditorPrefs());
  const [fullscreen, setFullscreen] = React.useState(false);
  const [confirmKind, setConfirmKind] = React.useState<ConfirmKind>(null);
  const [copied, setCopied] = React.useState(false);
  const [indentMenuOpen, setIndentMenuOpen] = React.useState(false);
  const [lang, setLang] = React.useState<EditorLanguageInfo>(() => detectLanguage(entry?.name || "", ""));

  const editorRef = React.useRef<CodeEditorHandle | null>(null);
  const contentRef = React.useRef(content);
  const originalRef = React.useRef(original);
  const readonlyRef = React.useRef(readonly);
  const savingRef = React.useRef(saving);
  const loadSeq = React.useRef(0);
  const hadCRLFRef = React.useRef(false);
  React.useEffect(() => {
    contentRef.current = content;
    originalRef.current = original;
    readonlyRef.current = readonly;
    savingRef.current = saving;
    hadCRLFRef.current = hadCRLF;
  }, [content, original, readonly, saving, hadCRLF]);

  const dirty = phase === "ready" && !readonly && content !== original;
  const dirtyRef = React.useRef(dirty);
  React.useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  // 持久化编辑器偏好
  React.useEffect(() => {
    saveEditorPrefs(prefs);
  }, [prefs]);

  /* ------------------------------ 加载文件 ------------------------------ */
  const loadFile = React.useCallback(
    async (opts: { resetUI?: boolean } = {}) => {
      if (!entry || !hostId) return;
      const seq = ++loadSeq.current;
      setPhase("loading");
      setLoadError(null);
      setSaveError(null);
      if (opts.resetUI) {
        setContent("");
        setOriginal("");
        setInfo(EMPTY_INFO);
      }
      try {
        const res = await api<ReadFileResponse>(
          `/api/files/read?hostId=${encodeURIComponent(hostId)}&path=${encodeURIComponent(entry.path)}&maxBytes=${EDITOR_MAX_EDIT_BYTES}`,
        );
        if (seq !== loadSeq.current) return;
        setReadData(res);
        const infoLang = detectLanguage(entry.name, res.binary ? "" : res.content);
        setLang(infoLang);
        const tooLarge = res.truncated || res.size > EDITOR_MAX_EDIT_BYTES;
        if (res.binary) {
          setReadonly(true);
          setReadonlyReason("这是二进制文件（含 NUL 字节或非 UTF-8 内容），无法以文本方式编辑。");
          setContent("");
          setOriginal("");
          setPhase("ready");
          return;
        }
        setReadonly(tooLarge);
        setReadonlyReason(tooLarge ? `文件大小 ${formatSize(res.size)} 超过 ${formatSize(EDITOR_MAX_EDIT_BYTES)} 编辑上限，当前仅显示前 ${formatSize(EDITOR_MAX_EDIT_BYTES)} 内容（只读）。请下载后使用本地编辑器修改。` : null);
        const crlf = res.content.includes("\r\n");
        setHadCRLF(crlf || entry.path.toLowerCase().endsWith(".bat") || entry.path.toLowerCase().endsWith(".cmd"));
        const normalized = res.content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        setContent(normalized);
        setOriginal(normalized);
        setPhase("ready");
      } catch (err) {
        if (seq !== loadSeq.current) return;
        setLoadError(errorMessage(err));
        setPhase("error");
      }
    },
    [entry, hostId],
  );

  // 打开 / 切换文件 / 重新加载
  React.useEffect(() => {
    if (!open || !entry) return;
    setFullscreen(false);
    setConfirmKind(null);
    setSavedFlash(false);
    void loadFile({ resetUI: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, entry?.path, hostId, reloadTick]);

  /* ------------------------------ 保存 ------------------------------ */
  const save = React.useCallback(async (opts: { closeAfter?: boolean } = {}): Promise<boolean> => {
    if (!entry || !hostId) return false;
    if (readonlyRef.current) {
      notify("当前文件为只读模式，无法保存", "error");
      return false;
    }
    if (savingRef.current) return false;
    const current = contentRef.current;
    if (current === originalRef.current) {
      if (opts.closeAfter) onOpenChange(false);
      return true;
    }
    const payload = hadCRLFRef.current ? toCRLF(current) : current;
    const bytes = countBytes(payload);
    if (bytes > EDITOR_MAX_EDIT_BYTES) {
      const msg = `内容大小 ${formatSize(bytes)} 超过 ${formatSize(EDITOR_MAX_EDIT_BYTES)} 保存上限，未保存`;
      setSaveError(msg);
      toast.error("保存失败", { description: msg });
      return false;
    }
    setSaving(true);
    savingRef.current = true;
    setSaveError(null);
    try {
      await api<{ ok: boolean; path: string; size: number }>("/api/files/write", {
        method: "POST",
        body: JSON.stringify({ hostId, path: entry.path, content: payload, encoding: "utf-8" }),
      });
      // 保存成功：保留当前编辑内容与撤销历史，更新基准
      originalRef.current = current;
      setOriginal(current);
      const loaded = current.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      contentRef.current = loaded;
      setContent(loaded);
      setSavedFlash(true);
      window.setTimeout(() => setSavedFlash(false), 2200);
      toast.success(`已保存「${entry.name}」`, { description: `${formatSize(bytes)} · ${entry.path}` });
      onSaved?.(entry.path, bytes);
      if (opts.closeAfter) {
        onOpenChange(false);
      }
      return true;
    } catch (err) {
      const msg = errorMessage(err) || "保存失败";
      // 保存失败：不丢失编辑内容，仅提示错误
      setSaveError(msg);
      toast.error("保存失败", { description: msg, duration: 6000 });
      return false;
    } finally {
      setSaving(false);
      savingRef.current = false;
    }
  }, [entry, hostId, notify, onSaved, onOpenChange]);

  // 全局 Ctrl+S / Cmd+S（编辑器内已绑定，这里兜底焦点在工具栏/状态栏时）
  React.useEffect(() => {
    if (!open) return;
    const onKey = (ev: KeyboardEvent) => {
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === "s") {
        ev.preventDefault();
        ev.stopPropagation();
        void save();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, save]);

  /* ------------------------------ 关闭确认 ------------------------------ */
  const requestClose = React.useCallback(() => {
    if (savingRef.current) return;
    if (dirtyRef.current) {
      setConfirmKind("close");
      return;
    }
    onOpenChange(false);
  }, [onOpenChange]);

  const handleDialogOpenChange = (next: boolean) => {
    if (next) {
      onOpenChange(true);
      return;
    }
    requestClose();
  };

  const handleReloadClick = () => {
    if (savingRef.current) return;
    if (dirtyRef.current) {
      setConfirmKind("reload");
      return;
    }
    setReloadTick((t) => t + 1);
  };

  const doDiscardAndClose = () => {
    setConfirmKind(null);
    originalRef.current = contentRef.current;
    onOpenChange(false);
  };

  const doSaveAndClose = async () => {
    const ok = await save({ closeAfter: true });
    if (ok) setConfirmKind(null);
  };

  const doConfirmReload = () => {
    setConfirmKind(null);
    setReloadTick((t) => t + 1);
  };

  /* ------------------------------ 工具栏动作 ------------------------------ */
  const copyAll = async () => {
    const value = editorRef.current?.getValue() ?? contentRef.current;
    const ok = await copyToClipboard(value);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
      notify("已复制全部内容", "success");
    } else {
      notify("复制失败，请手动选择文本复制", "error");
    }
  };

  const updatePref = <K extends keyof EditorPrefs>(key: K, value: EditorPrefs[K]) => {
    setPrefs((p) => ({ ...p, [key]: value }));
  };

  // 点击外部关闭 indentMenu
  React.useEffect(() => {
    if (!indentMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest?.("[data-indent-menu]")) return;
      setIndentMenuOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [indentMenuOpen]);

  const kind = entry ? fileKind(entry) : "other";
  const encoding = "UTF-8";
  const eolLabel = hadCRLF ? "CRLF" : "LF";
  const docBytes = React.useMemo(() => countBytes(content), [content]);
  const displaySize = phase === "ready" && dirty ? docBytes : readData?.size ?? entry?.size ?? docBytes;

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        hideClose
        data-testid="file-editor-dialog"
        data-fullscreen={fullscreen ? "true" : "false"}
        data-readonly={readonly ? "true" : "false"}
        data-dirty={dirty ? "true" : "false"}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onEscapeKeyDown={(e) => {
          e.preventDefault();
          requestClose();
        }}
        className={cn(
          "flex flex-col gap-0 overflow-hidden rounded-2xl p-0",
          fullscreen
            ? "fixed inset-0 left-0 top-0 h-screen max-h-none w-screen max-w-none translate-x-0 translate-y-0 rounded-none border-0"
            : "h-[min(88dvh,860px)] max-h-[min(88dvh,860px)] w-[calc(100vw-0.5rem)] max-w-5xl sm:w-[calc(100vw-2rem)]",
        )}
      >
        <div className="pointer-events-none absolute inset-x-8 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/70 to-transparent" />

        {/* 头部 */}
        <DialogHeader className="flex shrink-0 flex-row items-center gap-2.5 border-b border-white/[0.07] bg-[#0a0f1e]/70 px-3 py-2 sm:px-4">
          <KindIcon kind={kind} className="size-8 shrink-0" />
          <div className="min-w-0 flex-1">
            <DialogTitle className="flex min-w-0 items-center gap-2 text-sm font-semibold sm:text-base">
              <span className="truncate">{entry?.name || "编辑文件"}</span>
              <span className="hidden shrink-0 rounded-full border border-cyan-400/25 bg-cyan-400/10 px-1.5 py-0.5 text-[10px] font-normal text-cyan-200 sm:inline-flex">
                在线编辑
              </span>
              {dirty ? (
                <span className="shrink-0 rounded-full border border-amber-400/30 bg-amber-400/12 px-1.5 py-0.5 text-[10px] font-normal text-amber-200" data-testid="file-editor-unsaved-badge">
                  未保存
                </span>
              ) : null}
              {readonly ? (
                <span className="shrink-0 rounded-full border border-slate-400/25 bg-slate-400/10 px-1.5 py-0.5 text-[10px] font-normal text-slate-300" data-testid="file-editor-readonly-badge">
                  只读
                </span>
              ) : null}
            </DialogTitle>
            <DialogDescription className="mono mt-0.5 flex items-center gap-2 truncate text-[11px] text-slate-400">
              <span className="truncate" title={entry?.path}>
                {entry?.path}
              </span>
              {entry ? (
                <>
                  <span className="hidden text-slate-600 sm:inline">·</span>
                  <span className="hidden shrink-0 sm:inline">{entry.permissions}</span>
                </>
              ) : null}
            </DialogDescription>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="icon-sm"
              title={fullscreen ? "退出全屏" : "全屏编辑"}
              aria-label={fullscreen ? "退出全屏" : "全屏编辑"}
              aria-pressed={fullscreen}
              data-testid="btn-file-editor-fullscreen"
              onClick={() => setFullscreen((v) => !v)}
              className="size-8 text-slate-300"
            >
              {fullscreen ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              title="关闭 (Esc)"
              aria-label="关闭编辑器"
              data-testid="btn-file-editor-close"
              onClick={requestClose}
              className="size-8 text-slate-300"
            >
              <X className="size-4" />
            </Button>
          </div>
        </DialogHeader>

        {/* 工具栏 */}
        <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-white/[0.07] bg-[#080d1c]/80 px-2 py-1.5 sm:px-3" data-testid="file-editor-toolbar">
          <ToolBtn title="查找 (Ctrl+F)" testId="btn-file-editor-search" disabled={phase !== "ready" || readonly} onClick={() => editorRef.current?.openSearch()}>
            <Search className="size-3.5" />
          </ToolBtn>
          <ToolBtn
            title={readonly ? "只读模式不可替换" : "查找替换 (Ctrl+H)"}
            testId="btn-file-editor-replace"
            disabled={phase !== "ready" || readonly}
            onClick={() => editorRef.current?.openReplace()}
          >
            <Replace className="size-3.5" />
          </ToolBtn>
          <ToolBtn title="跳转到行 (Ctrl+G)" testId="btn-file-editor-goto" disabled={phase !== "ready"} onClick={() => editorRef.current?.goToLine()}>
            <CornerDownRight className="size-3.5" />
          </ToolBtn>
          <span className="mx-0.5 h-4 w-px shrink-0 bg-white/10" aria-hidden />
          <ToolBtn title="撤销 (Ctrl+Z)" testId="btn-file-editor-undo" disabled={phase !== "ready" || readonly} onClick={() => editorRef.current?.undo()}>
            <Undo2 className="size-3.5" />
          </ToolBtn>
          <ToolBtn title="重做 (Ctrl+Shift+Z)" testId="btn-file-editor-redo" disabled={phase !== "ready" || readonly} onClick={() => editorRef.current?.redo()}>
            <Redo2 className="size-3.5" />
          </ToolBtn>
          <ToolBtn
            title="切换注释 (Ctrl+/)"
            testId="btn-file-editor-comment"
            disabled={phase !== "ready" || readonly}
            onClick={() => {
              editorRef.current?.focus();
              // 通过键盘事件触发 CodeMirror 的 Mod-/ 绑定
              const el = document.querySelector<HTMLElement>('[data-testid="file-editor-dialog"] .cm-content');
              el?.dispatchEvent(new KeyboardEvent("keydown", { key: "/", code: "Slash", ctrlKey: true, bubbles: true, cancelable: true }));
            }}
          >
            <MessageSquareCode className="size-3.5" />
          </ToolBtn>
          <span className="mx-0.5 h-4 w-px shrink-0 bg-white/10" aria-hidden />
          <ToolBtn
            title={prefs.lineWrap ? "关闭自动换行" : "开启自动换行"}
            testId="btn-file-editor-wrap"
            active={prefs.lineWrap}
            disabled={phase !== "ready"}
            onClick={() => updatePref("lineWrap", !prefs.lineWrap)}
          >
            <WrapText className="size-3.5" />
          </ToolBtn>
          <ToolBtn title="复制全部内容" testId="btn-file-editor-copy" disabled={phase !== "ready" || readonly} onClick={() => void copyAll()}>
            {copied ? <Check className="size-3.5 text-emerald-300" /> : <ClipboardCopy className="size-3.5" />}
          </ToolBtn>
          <ToolBtn title="重新加载文件" testId="btn-file-editor-reload" disabled={saving} onClick={handleReloadClick}>
            <RefreshCw className={cn("size-3.5", phase === "loading" && "animate-spin")} />
          </ToolBtn>

          {/* 缩进设置 */}
          <div className="relative" data-indent-menu>
            <button
              type="button"
              data-testid="btn-file-editor-indent"
              onClick={() => setIndentMenuOpen((v) => !v)}
              className="inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-[11px] text-slate-300 transition-colors hover:bg-white/[0.07] hover:text-white"
              title="缩进设置（空格/Tab 宽度）"
            >
              <Hash className="size-3.5" />
              <span className="mono">{prefs.insertSpaces ? `空格 ${prefs.tabSize}` : `Tab ${prefs.tabSize}`}</span>
              <ChevronDown className="size-3" />
            </button>
            {indentMenuOpen ? (
              <div className="absolute left-0 top-8 z-50 w-44 rounded-xl border border-[rgba(148,178,255,0.18)] bg-[#0c1428] p-1.5 text-xs shadow-[0_18px_40px_-12px_rgba(0,0,0,0.85)]">
                <div className="px-1.5 pb-1 text-[10px] uppercase tracking-wider text-slate-500">Tab 宽度</div>
                <div className="flex items-center gap-1 px-1 pb-1.5">
                  {[2, 4, 8].map((n) => (
                    <button
                      key={n}
                      type="button"
                      data-testid={`btn-editor-tabsize-${n}`}
                      onClick={() => updatePref("tabSize", n)}
                      className={cn(
                        "mono h-6 flex-1 rounded-md border text-[11px] transition-colors",
                        prefs.tabSize === n ? "border-cyan-400/50 bg-cyan-400/15 text-cyan-100" : "border-white/10 text-slate-300 hover:bg-white/[0.06]",
                      )}
                    >
                      {n}
                    </button>
                  ))}
                </div>
                <div className="px-1.5 pb-1 text-[10px] uppercase tracking-wider text-slate-500">缩进方式</div>
                <button
                  type="button"
                  data-testid="btn-editor-insert-spaces"
                  onClick={() => updatePref("insertSpaces", true)}
                  className={cn("flex w-full items-center justify-between rounded-md px-2 py-1 text-left transition-colors hover:bg-white/[0.06]", prefs.insertSpaces && "text-cyan-200")}
                >
                  空格（推荐）
                  {prefs.insertSpaces ? <Check className="size-3.5" /> : null}
                </button>
                <button
                  type="button"
                  data-testid="btn-editor-insert-tabs"
                  onClick={() => updatePref("insertSpaces", false)}
                  className={cn("flex w-full items-center justify-between rounded-md px-2 py-1 text-left transition-colors hover:bg-white/[0.06]", !prefs.insertSpaces && "text-cyan-200")}
                >
                  Tab 字符
                  {!prefs.insertSpaces ? <Check className="size-3.5" /> : null}
                </button>
                <div className="my-1 h-px bg-white/10" />
                <button
                  type="button"
                  data-testid="btn-editor-toggle-linenumbers"
                  onClick={() => updatePref("lineNumbers", !prefs.lineNumbers)}
                  className="flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-slate-300 transition-colors hover:bg-white/[0.06]"
                >
                  显示行号
                  {prefs.lineNumbers ? <Check className="size-3.5 text-cyan-300" /> : null}
                </button>
                <button
                  type="button"
                  data-testid="btn-editor-toggle-autoclose"
                  onClick={() => updatePref("autoCloseBrackets", !prefs.autoCloseBrackets)}
                  className="flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-slate-300 transition-colors hover:bg-white/[0.06]"
                >
                  自动闭合括号
                  {prefs.autoCloseBrackets ? <Check className="size-3.5 text-cyan-300" /> : null}
                </button>
                <button
                  type="button"
                  data-testid="btn-editor-toggle-autoindent"
                  onClick={() => updatePref("autoIndent", !prefs.autoIndent)}
                  className="flex w-full items-center justify-between rounded-md px-2 py-1 text-left text-slate-300 transition-colors hover:bg-white/[0.06]"
                >
                  自动缩进
                  {prefs.autoIndent ? <Check className="size-3.5 text-cyan-300" /> : null}
                </button>
                <div className="my-1 h-px bg-white/10" />
                <button
                  type="button"
                  onClick={() => setPrefs({ ...DEFAULT_EDITOR_PREFS })}
                  className="w-full rounded-md px-2 py-1 text-left text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-slate-200"
                >
                  恢复默认设置
                </button>
              </div>
            ) : null}
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-2">
            {savedFlash ? (
              <span className="inline-flex items-center gap-1 text-[11px] text-emerald-300" data-testid="file-editor-saved-flash">
                <Check className="size-3.5" />
                已保存
              </span>
            ) : null}
            <Button
              size="sm"
              className="h-8 gap-1.5"
              data-testid="btn-file-editor-save"
              disabled={phase !== "ready" || readonly || saving || !dirty}
              onClick={() => void save()}
              title={dirty ? "保存 (Ctrl+S)" : "没有未保存的修改"}
            >
              {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
              <span>{saving ? "保存中…" : "保存"}</span>
              <span className="mono hidden rounded bg-black/20 px-1 text-[10px] opacity-80 sm:inline">Ctrl+S</span>
            </Button>
          </div>
        </div>

        {/* 只读提示条 */}
        {readonly && phase === "ready" ? (
          <div
            className="flex shrink-0 items-start gap-2 border-b border-amber-400/20 bg-amber-400/[0.07] px-3 py-2 text-[11px] leading-relaxed text-amber-200 sm:px-4"
            data-testid="file-editor-readonly-banner"
            role="status"
          >
            {readData?.binary ? <Binary className="mt-0.5 size-3.5 shrink-0" /> : <FileWarning className="mt-0.5 size-3.5 shrink-0" />}
            <span className="min-w-0 flex-1 break-words">{readonlyReason || "当前文件为只读模式，不可编辑。"}</span>
            {entry ? (
              <Button variant="secondary" size="sm" className="h-6 shrink-0 px-2 text-[11px]" onClick={() => requestClose()}>
                关闭
              </Button>
            ) : null}
          </div>
        ) : null}

        {/* 保存错误横幅（保留编辑内容） */}
        {saveError ? (
          <div
            className="flex shrink-0 items-start gap-2 border-b border-rose-400/25 bg-rose-500/[0.09] px-3 py-2 text-xs text-rose-200 sm:px-4"
            role="alert"
            data-testid="file-editor-error"
          >
            <AlertCircle className="mt-0.5 size-4 shrink-0 text-rose-300" />
            <div className="min-w-0 flex-1 break-words">
              <span className="font-medium text-rose-100">保存失败：</span>
              {saveError}
              <span className="ml-1 text-rose-200/70">（你的编辑内容仍保留在编辑器中，可修复后重试）</span>
            </div>
            <button
              type="button"
              aria-label="关闭错误提示"
              className="rounded p-0.5 text-rose-300 hover:bg-white/10"
              onClick={() => setSaveError(null)}
            >
              <X className="size-3.5" />
            </button>
          </div>
        ) : null}

        {/* 编辑区 */}
        <div className="relative min-h-0 flex-1 overflow-hidden bg-[#080d1c]" data-testid="file-editor-body">
          {phase === "loading" ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-slate-400" data-testid="file-editor-loading">
              <Loader2 className="size-6 animate-spin text-cyan-300" />
              <span className="text-xs">正在读取远程文件…</span>
            </div>
          ) : null}

          {phase === "error" ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center" data-testid="file-editor-load-error">
              <div className="flex size-12 items-center justify-center rounded-xl border border-rose-400/30 bg-rose-500/12 text-rose-300">
                <AlertCircle className="size-6" />
              </div>
              <div className="text-sm font-medium text-rose-100">无法打开文件</div>
              <p className="max-w-md break-words text-xs text-rose-200/80">{loadError || "读取失败"}</p>
              <div className="flex items-center gap-2">
                <Button variant="secondary" size="sm" onClick={() => setReloadTick((t) => t + 1)}>
                  <RefreshCw className="size-3.5" />
                  重试
                </Button>
                <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                  关闭
                </Button>
              </div>
            </div>
          ) : null}

          {phase === "ready" && readonly && readData?.binary ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center" data-testid="file-editor-binary">
              <div className="icon-tile size-16 rounded-2xl text-slate-300">
                <Binary className="size-8" />
              </div>
              <div>
                <div className="text-base font-semibold text-slate-100">{entry?.name}</div>
                <p className="mt-1 max-w-md text-xs leading-relaxed text-slate-400">
                  二进制文件无法在线编辑。你可以下载后使用本地工具处理。
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <KindLabel kind={kind} />
                <span className="mono text-[11px] text-slate-500">{formatSize(readData.size)}</span>
              </div>
            </div>
          ) : null}

          {phase === "ready" && !(readonly && readData?.binary) ? (
            <React.Suspense
              fallback={
                <div className="flex h-full items-center justify-center gap-2 text-xs text-slate-400">
                  <Loader2 className="size-4 animate-spin text-cyan-300" />
                  正在加载 CodeMirror 编辑器…
                </div>
              }
            >
              <LAZY_EDITOR
                key={`${entry?.path || "none"}:${reloadTick}`}
                ref={editorRef}
                value={content}
                fileName={entry?.name || "untitled.txt"}
                readOnly={readonly}
                prefs={prefs}
                autoFocus={!readonly}
                testId="file-editor-textarea"
                ariaLabel={`编辑 ${entry?.name || "文件"}`}
                onChange={(val, nextInfo) => {
                  setContent(val);
                  setInfo(nextInfo);
                  if (saveError) setSaveError(null);
                }}
                onSave={() => void save()}
              />
            </React.Suspense>
          ) : null}

          {/* 未保存关闭 / 重新加载确认浮层 */}
          {confirmKind ? (
            <div
              className="absolute inset-0 z-30 flex items-center justify-center bg-[#03060f]/75 p-4 backdrop-blur-sm"
              data-testid={confirmKind === "close" ? "file-editor-close-confirm" : "file-editor-reload-confirm"}
              role="alertdialog"
              aria-modal="true"
            >
              <div className="w-full max-w-sm rounded-2xl border border-amber-400/30 bg-[#0b1226] p-4 shadow-[0_24px_60px_-20px_rgba(0,0,0,0.9)] sm:p-5">
                <div className="flex items-start gap-3">
                  <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-amber-400/30 bg-amber-400/12 text-amber-300">
                    <FileWarning className="size-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-slate-50">
                      {confirmKind === "close" ? "有未保存的修改" : "重新加载将丢弃未保存的修改"}
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-slate-400">
                      {confirmKind === "close" ? (
                        <>
                          「{entry?.name}」的修改尚未保存。关闭后这些修改将丢失，是否先保存？
                        </>
                      ) : (
                        <>当前修改尚未保存，重新加载会从远端重新读取文件并覆盖编辑区内容。</>
                      )}
                    </p>
                  </div>
                </div>
                <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
                  {confirmKind === "close" ? (
                    <>
                      <Button variant="ghost" size="sm" data-testid="file-editor-keep-editing" onClick={() => setConfirmKind(null)}>
                        继续编辑
                      </Button>
                      <Button variant="outline" size="sm" data-testid="file-editor-discard" onClick={doDiscardAndClose} className="border-rose-400/30 text-rose-200 hover:bg-rose-500/15">
                        放弃修改并关闭
                      </Button>
                      <Button size="sm" data-testid="btn-file-editor-save-close" disabled={saving} onClick={() => void doSaveAndClose()} className="gap-1.5">
                        {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                        {saving ? "保存中…" : "保存并关闭"}
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button variant="ghost" size="sm" data-testid="file-editor-keep-editing" onClick={() => setConfirmKind(null)}>
                        取消
                      </Button>
                      <Button variant="destructive" size="sm" data-testid="file-editor-discard" onClick={doConfirmReload}>
                        丢弃修改并重新加载
                      </Button>
                    </>
                  )}
                </div>
              </div>
            </div>
          ) : null}
        </div>

        {/* 状态栏 */}
        <div
          className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-white/[0.07] bg-[#0a0f1e]/85 px-3 py-1.5 text-[11px] text-slate-400 sm:px-4"
          data-testid="file-editor-status"
        >
          <span className="mono inline-flex items-center gap-1 tabular-nums" data-testid="file-editor-position">
            <Code2 className="size-3.5 text-slate-500" />
            行 {info.line}，列 {info.col}
            {info.selectionLength > 0 ? (
              <span className="text-cyan-300">（已选 {info.selectionLength} 个字符）</span>
            ) : null}
          </span>
          <span className="hidden sm:inline text-slate-600">|</span>
          <span className="inline-flex items-center gap-1" data-testid="file-editor-language">
            <span className="size-1.5 rounded-full bg-violet-400" />
            {lang.label}
          </span>
          <span className="hidden sm:inline text-slate-600">|</span>
          <span className="mono" data-testid="file-editor-encoding">
            {encoding} · {eolLabel}
          </span>
          <span className="hidden sm:inline text-slate-600">|</span>
          <span className="mono tabular-nums" data-testid="file-editor-size">
            {formatSize(displaySize)}
            {phase === "ready" && info.lines > 0 ? ` · ${info.lines} 行` : ""}
          </span>
          <span className="ml-auto inline-flex items-center gap-1.5" data-testid="file-editor-dirty">
            {readonly ? (
              <>
                <span className="size-1.5 rounded-full bg-slate-500" />
                只读
              </>
            ) : dirty ? (
              <>
                <span className="size-1.5 rounded-full bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.8)]" />
                已修改（未保存）
              </>
            ) : (
              <>
                <span className="size-1.5 rounded-full bg-emerald-400" />
                已保存
              </>
            )}
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ToolBtn({
  title,
  testId,
  disabled,
  active,
  onClick,
  children,
}: {
  title: string;
  testId: string;
  disabled?: boolean;
  active?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={active}
      data-testid={testId}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-slate-300 transition-colors hover:bg-white/[0.08] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 disabled:pointer-events-none disabled:opacity-35",
        active && "bg-cyan-400/15 text-cyan-200",
      )}
    >
      {children}
    </button>
  );
}

export default FileEditorDialog;
