"use client";

/**
 * 文件管理辅助对话框：权限 chmod、压缩（.tar.gz / .zip）、解压确认。
 * 保持 FileManager.tsx 的改动最小化。
 */
import * as React from "react";
import { AlertCircle, Archive, FileArchive, FolderInput, Loader2, ShieldCheck } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { formatSize, joinPath, parentPath, type RemoteEntry } from "./fileUtils";

/* ============================================================
 * 权限 chmod
 * ============================================================ */

export function formatModeSymbolic(mode: number, isDir = false): string {
  const m = mode & 0o777;
  const chars = "rwxrwxrwx";
  let out = isDir ? "d" : "-";
  for (let i = 0; i < 9; i++) {
    out += m & (1 << (8 - i)) ? chars[i] : "-";
  }
  return out;
}

export function parseModeInput(input: string): number | null {
  const s = input.trim().replace(/^0o/i, "");
  if (!/^[0-7]{3,4}$/.test(s)) return null;
  const v = parseInt(s, 8);
  if (Number.isNaN(v) || v < 0 || v > 0o7777) return null;
  return v;
}

export function modeToOctal(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(3, "0");
}

export interface ChmodDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  entry: RemoteEntry | null;
  onDone: () => void | Promise<void>;
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

const CHMOD_PRESETS = [
  { mode: "644", label: "644", desc: "普通文件" },
  { mode: "755", label: "755", desc: "可执行/目录" },
  { mode: "600", label: "600", desc: "仅所有者读写" },
  { mode: "700", label: "700", desc: "仅所有者访问" },
];

const RWX_LABELS = [
  ["所有者 读", "所有者 写", "所有者 执行"],
  ["组 读", "组 写", "组 执行"],
  ["其他 读", "其他 写", "其他 执行"],
];

export function ChmodDialog({ open, onOpenChange, hostId, entry, onDone, onNotify }: ChmodDialogProps) {
  const [modeText, setModeText] = React.useState("644");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  // 打开时从条目权限初始化
  React.useEffect(() => {
    if (!open || !entry) return;
    setModeText(modeToOctal(entry.mode || 0o644));
    setError(null);
    setBusy(false);
  }, [open, entry]);

  const parsed = parseModeInput(modeText);
  const symbolic = parsed !== null ? formatModeSymbolic(parsed, entry?.type === "dir") : "—";
  const normalizedOctal = parsed !== null ? modeToOctal(parsed) : modeText;

  const setMode = (next: number) => {
    setModeText(modeToOctal(next));
    setError(null);
  };

  const toggleBit = (bitIndex: number) => {
    // bitIndex 0..8 对应 1<<(8-index)
    const base = parsed ?? 0o644;
    const mask = 1 << (8 - bitIndex);
    setMode(base ^ mask);
  };

  const submit = async () => {
    if (busy || !entry) return;
    if (parsed === null) {
      setError("权限模式无效：请输入 3–4 位八进制数字（0–07777），例如 755 或 0644");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ ok: boolean; mode: string; permissions: string }>("/api/files/chmod", {
        method: "POST",
        body: JSON.stringify({ hostId, path: entry.path, mode: normalizedOctal }),
      });
      onOpenChange(false);
      if (onNotify) onNotify(`已将「${entry.name}」权限设为 ${res.mode}（${res.permissions}）`, "success");
      await onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-md" data-testid="file-chmod-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <span className="icon-tile size-8">
              <ShieldCheck className="size-4 text-cyan-300" />
            </span>
            修改权限
          </DialogTitle>
          <DialogDescription className="truncate">
            <span className="mono text-cyan-200/90">{entry?.path}</span>
          </DialogDescription>
        </DialogHeader>

        <form
          className="space-y-3.5"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          {/* 实时展示 */}
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-cyan-400/20 bg-cyan-400/[0.06] px-3 py-2.5" data-testid="file-chmod-preview">
            <span className="mono text-base font-semibold tracking-wide text-cyan-100" data-testid="file-chmod-symbolic">
              {symbolic}
            </span>
            <span className="ml-auto inline-flex items-center gap-1.5">
              <span className="text-[11px] text-slate-400">八进制</span>
              <span className="mono rounded-md bg-black/35 px-2 py-0.5 text-sm font-semibold text-emerald-300" data-testid="file-chmod-octal">
                {normalizedOctal}
              </span>
            </span>
          </div>

          {/* 9 个 rwx 复选框 */}
          <div className="grid grid-cols-3 gap-2">
            {RWX_LABELS.map((row, ri) => (
              <div key={ri} className="rounded-lg border border-white/[0.07] bg-white/[0.02] p-2">
                <div className="mb-1.5 text-[10px] font-medium uppercase tracking-wider text-slate-500">
                  {ri === 0 ? "所有者" : ri === 1 ? "所属组" : "其他"}
                </div>
                {row.map((label, ci) => {
                  const bitIndex = ri * 3 + ci;
                  const bit = 8 - bitIndex;
                  const checked = parsed !== null && Boolean(parsed & (1 << bit));
                  return (
                    <label
                      key={bitIndex}
                      className="flex cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-xs text-slate-200 transition-colors hover:bg-white/[0.05]"
                      title={label}
                    >
                      <input
                        type="checkbox"
                        data-testid={`file-chmod-bit-${bitIndex}`}
                        checked={checked}
                        onChange={() => toggleBit(bitIndex)}
                        disabled={busy}
                        className="size-3.5 cursor-pointer rounded border-white/20 bg-transparent accent-cyan-400"
                      />
                      <span className="mono">{["r", "w", "x"][ci]}</span>
                    </label>
                  );
                })}
              </div>
            ))}
          </div>

          {/* 八进制输入 */}
          <div className="space-y-1.5">
            <Label htmlFor="file-chmod-mode">八进制模式</Label>
            <div className="flex items-center gap-2">
              <Input
                id="file-chmod-mode"
                data-testid="input-file-chmod-mode"
                value={modeText}
                onChange={(e) => {
                  const v = e.target.value.replace(/[^0-7]/g, "").slice(0, 4);
                  setModeText(v);
                  if (error) setError(null);
                }}
                placeholder="例如 755 或 0644"
                spellCheck={false}
                autoComplete="off"
                disabled={busy}
                className="mono max-w-[160px] text-center text-base tracking-widest"
              />
              <div className="flex flex-wrap gap-1">
                {CHMOD_PRESETS.map((p) => (
                  <button
                    key={p.mode}
                    type="button"
                    title={p.desc}
                    data-testid={`file-chmod-preset-${p.mode}`}
                    disabled={busy}
                    onClick={() => setMode(parseInt(p.mode, 8))}
                    className={cn(
                      "mono rounded-md border px-2 py-1 text-xs transition-colors",
                      normalizedOctal === p.mode
                        ? "border-cyan-400/55 bg-cyan-400/15 text-cyan-100"
                        : "border-[rgba(148,178,255,0.16)] text-slate-300 hover:border-cyan-400/40 hover:text-cyan-100",
                    )}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
            {error ? (
              <p className="flex items-start gap-1.5 text-xs text-rose-300" role="alert" data-testid="file-chmod-error">
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                {error}
              </p>
            ) : parsed === null ? (
              <p className="text-[11px] text-amber-300">请输入 3–4 位八进制数字（0–07777）</p>
            ) : (
              <p className="text-[11px] text-slate-500">
                {entry?.type === "dir" ? "目录" : "文件"}权限将更新为{" "}
                <span className="mono text-slate-300">{symbolic}</span>
              </p>
            )}
          </div>

          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>
              取消
            </Button>
            <Button type="submit" disabled={busy || parsed === null} data-testid="btn-file-chmod-confirm">
              {busy ? <Loader2 className="size-4 animate-spin" /> : <ShieldCheck className="size-4" />}
              {busy ? "应用中…" : "确认修改"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/* ============================================================
 * 压缩
 * ============================================================ */

export function defaultArchiveName(entries: RemoteEntry[], currentDir: string): string {
  if (entries.length === 1) return `${entries[0].name}.tar.gz`;
  const base = currentDir === "/" ? "archive" : currentDir.split("/").filter(Boolean).pop() || "archive";
  return `${base}.tar.gz`;
}

export interface CompressDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  entries: RemoteEntry[];
  currentDir: string;
  onDone: (outPath: string) => void | Promise<void>;
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

export function CompressDialog({ open, onOpenChange, hostId, entries, currentDir, onDone, onNotify }: CompressDialogProps) {
  const [name, setName] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setName(defaultArchiveName(entries, currentDir));
    setError(null);
    setBusy(false);
  }, [open, entries, currentDir]);

  const trimmed = name.trim();
  const isZip = trimmed.toLowerCase().endsWith(".zip");
  const finalName = !trimmed ? "" : isZip ? trimmed : trimmed.toLowerCase().endsWith(".tar.gz") || trimmed.toLowerCase().endsWith(".tgz") ? trimmed : `${trimmed}.tar.gz`;
  const invalid = !trimmed || /[\\/]/.test(trimmed) || trimmed === "." || trimmed === "..";

  const submit = async () => {
    if (busy) return;
    if (invalid) {
      setError("请输入合法的压缩包名称（不能包含 / 或 \\，不能为空）");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ ok: boolean; path: string; size: number; name: string; format: string }>("/api/files/compress", {
        method: "POST",
        body: JSON.stringify({ hostId, paths: entries.map((e) => e.path), name: finalName }),
      });
      onOpenChange(false);
      if (onNotify) onNotify(`已压缩 ${entries.length} 项为「${res.name}」（${formatSize(res.size)}）`, "success");
      await onDone(res.path);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-md" data-testid="file-compress-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <span className="icon-tile size-8">
              <FileArchive className="size-4 text-amber-300" />
            </span>
            压缩为归档文件
          </DialogTitle>
          <DialogDescription>
            将在 <span className="mono text-cyan-200/90">{currentDir || "/"}</span> 下创建压缩包，包含所选 {entries.length} 项。
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div className="scrollbar-thin max-h-[110px] space-y-0.5 overflow-y-auto rounded-xl border border-white/[0.07] bg-black/25 p-2">
            {entries.map((e) => (
              <div key={e.path} className="flex items-center gap-2 px-1 py-0.5 text-xs text-slate-300">
                <span className="truncate">{e.name}</span>
                <span className="ml-auto shrink-0 text-[10px] text-slate-500">{e.type === "dir" ? "文件夹" : formatSize(e.size)}</span>
              </div>
            ))}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="file-compress-name">压缩包名称</Label>
            <Input
              id="file-compress-name"
              data-testid="input-file-compress-name"
              autoFocus
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (error) setError(null);
              }}
              onFocus={(e) => {
                const dot = e.target.value.indexOf(".tar.gz");
                if (dot > 0) e.target.setSelectionRange(0, dot);
                else e.target.select();
              }}
              placeholder="archive.tar.gz 或 archive.zip"
              spellCheck={false}
              autoComplete="off"
              disabled={busy}
              className="mono"
            />
            {error ? (
              <p className="flex items-start gap-1.5 text-xs text-rose-300" role="alert" data-testid="file-compress-error">
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                {error}
              </p>
            ) : (
              <p className="text-[11px] leading-relaxed text-slate-500">
                默认使用 tar + gzip（<span className="mono">.tar.gz</span>）；名称以 <span className="mono">.zip</span> 结尾时改用 zip（需远端安装 zip）。
                输出：<span className="mono text-slate-300">{finalName || "—"}</span>
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>
              取消
            </Button>
            <Button type="submit" disabled={busy || invalid} data-testid="btn-file-compress-confirm" className="gap-1.5">
              {busy ? <Loader2 className="size-4 animate-spin" /> : <Archive className="size-4" />}
              {busy ? "压缩中…" : "开始压缩"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/* ============================================================
 * 解压
 * ============================================================ */

export const EXTRACTABLE_RE = /\.(zip|tar\.gz|tgz|tar|tar\.bz2|tbz2|tbz|tar\.xz|txz)$/i;

export function defaultExtractDest(archivePath: string): string {
  const parent = parentPath(archivePath);
  const name = archivePath.split("/").pop() || "";
  const stripped = name
    .replace(/\.(zip|tar\.gz|tgz|tar|tar\.bz2|tbz2|tbz|tar\.xz|txz)$/i, "")
    .trim();
  return joinPath(parent, stripped || "extracted");
}

export interface ExtractDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  entry: RemoteEntry | null;
  onDone: (dest: string) => void | Promise<void>;
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

export function ExtractDialog({ open, onOpenChange, hostId, entry, onDone, onNotify }: ExtractDialogProps) {
  const [dest, setDest] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open || !entry) return;
    setDest(defaultExtractDest(entry.path));
    setError(null);
    setBusy(false);
  }, [open, entry]);

  const destTrimmed = dest.trim();
  const submit = async () => {
    if (busy || !entry) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ ok: boolean; dest: string; format: string }>("/api/files/extract", {
        method: "POST",
        body: JSON.stringify({ hostId, path: entry.path, dest: destTrimmed || undefined }),
      });
      onOpenChange(false);
      if (onNotify) onNotify(`已解压「${entry.name}」到 ${res.dest}`, "success");
      await onDone(res.dest);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const tooLarge = Boolean(entry && entry.size > 1024 * 1024 * 1024);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-md" data-testid="file-extract-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <span className="icon-tile size-8">
              <FolderInput className="size-4 text-cyan-300" />
            </span>
            解压压缩包
          </DialogTitle>
          <DialogDescription className="break-all">
            <span className="mono text-cyan-200/90">{entry?.path}</span>
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div className="flex items-center justify-between rounded-lg border border-white/[0.07] bg-white/[0.02] px-3 py-2 text-xs">
            <span className="text-slate-400">压缩包大小</span>
            <span className="mono text-slate-200">{formatSize(entry?.size || 0)}</span>
          </div>
          {tooLarge ? (
            <p className="flex items-start gap-1.5 rounded-lg border border-amber-400/25 bg-amber-400/[0.08] px-2.5 py-2 text-xs text-amber-200">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              压缩包超过 1GB，在线解压可能较慢，建议登录终端手动解压。
            </p>
          ) : null}
          <div className="space-y-1.5">
            <Label htmlFor="file-extract-dest">解压目标目录</Label>
            <Input
              id="file-extract-dest"
              data-testid="input-file-extract-dest"
              autoFocus
              value={dest}
              onChange={(e) => {
                setDest(e.target.value);
                if (error) setError(null);
              }}
              placeholder="留空则解压到压缩包同名的子目录"
              spellCheck={false}
              autoComplete="off"
              disabled={busy}
              className="mono"
            />
            {error ? (
              <p className="flex items-start gap-1.5 text-xs text-rose-300" role="alert" data-testid="file-extract-error">
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                {error}
              </p>
            ) : (
              <p className="text-[11px] leading-relaxed text-slate-500">
                支持 .zip / .tar.gz / .tgz / .tar / .tar.bz2 / .tar.xz。目标目录不存在时会自动创建；已内置路径穿越校验。
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>
              取消
            </Button>
            <Button type="submit" disabled={busy} data-testid="btn-file-extract-confirm" className="gap-1.5">
              {busy ? <Loader2 className="size-4 animate-spin" /> : <FolderInput className="size-4" />}
              {busy ? "解压中…" : "确认解压"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/* ============================================================
 * 复制 / 移动（可选加分）
 * ============================================================ */

export interface CopyMoveDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  entries: RemoteEntry[];
  currentDir: string;
  onDone: () => void | Promise<void>;
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

export function CopyMoveDialog({ open, onOpenChange, hostId, entries, currentDir, onDone, onNotify }: CopyMoveDialogProps) {
  const [destDir, setDestDir] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setDestDir(currentDir || "/");
    setError(null);
    setBusy(false);
  }, [open, currentDir]);

  const submit = async () => {
    if (busy || !entries.length) return;
    const dest = destDir.trim() || "/";
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ ok: boolean; copied: number; failed: { path: string; error: string }[] }>("/api/files/copy", {
        method: "POST",
        body: JSON.stringify({ hostId, paths: entries.map((e) => e.path), destDir: dest }),
      });
      onOpenChange(false);
      if (res.failed?.length) {
        if (onNotify) onNotify(`已复制 ${res.copied} 项，${res.failed.length} 项失败：${res.failed[0].error}`, "error");
      } else if (onNotify) {
        onNotify(`已复制 ${res.copied} 项到 ${dest}`, "success");
      }
      await onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-md" data-testid="file-copy-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <span className="icon-tile size-8">
              <FolderInput className="size-4 text-cyan-300" />
            </span>
            复制到…
          </DialogTitle>
          <DialogDescription>将所选 {entries.length} 项复制到远端目标目录（保留文件名）。</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="file-copy-dest">目标目录</Label>
            <Input
              id="file-copy-dest"
              data-testid="input-file-copy-dest"
              autoFocus
              value={destDir}
              onChange={(e) => {
                setDestDir(e.target.value);
                if (error) setError(null);
              }}
              placeholder="/tmp/backup"
              spellCheck={false}
              autoComplete="off"
              disabled={busy}
              className="mono"
            />
            {error ? (
              <p className="flex items-start gap-1.5 text-xs text-rose-300" role="alert">
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                {error}
              </p>
            ) : (
              <p className="text-[11px] text-slate-500">目标目录必须已存在；同名文件会被覆盖。</p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>
              取消
            </Button>
            <Button type="submit" disabled={busy || !destDir.trim()} data-testid="btn-file-copy-confirm">
              {busy ? <Loader2 className="size-4 animate-spin" /> : <FolderInput className="size-4" />}
              {busy ? "复制中…" : "开始复制"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
