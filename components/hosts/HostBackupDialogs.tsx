"use client";

import * as React from "react";
import {
  AlertCircle,
  CheckCircle2,
  Download,
  FileJson,
  FileUp,
  KeyRound,
  Loader2,
  Lock,
  ShieldCheck,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { HostPublic } from "@/lib/types";

/* ============================================================
 * 导出主机
 * ============================================================ */

export interface HostExportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hosts: HostPublic[];
}

function downloadBlob(filename: string, content: string, mime = "application/json") {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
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
    URL.revokeObjectURL(url);
  }, 1500);
}

function dateStamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

export function HostExportDialog({ open, onOpenChange, hosts }: HostExportDialogProps) {
  const [includeSecrets, setIncludeSecrets] = React.useState(false);
  const [passphrase, setPassphrase] = React.useState("");
  const [confirmPassphrase, setConfirmPassphrase] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [lastExport, setLastExport] = React.useState<{ filename: string; bytes: number; secrets: boolean } | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setIncludeSecrets(false);
    setPassphrase("");
    setConfirmPassphrase("");
    setBusy(false);
    setError(null);
    setLastExport(null);
  }, [open]);

  const passTooShort = includeSecrets && passphrase.length > 0 && passphrase.length < 6;
  const passMismatch = includeSecrets && confirmPassphrase.length > 0 && passphrase !== confirmPassphrase;
  const canDownload = !busy && hosts.length > 0 && (!includeSecrets || (passphrase.length >= 6 && passphrase === confirmPassphrase));

  const exportNow = async () => {
    if (busy) return;
    if (hosts.length === 0) {
      setError("当前没有可导出的主机");
      return;
    }
    if (includeSecrets) {
      if (passphrase.length < 6) {
        setError("包含密钥的导出需要设置至少 6 位加密口令");
        return;
      }
      if (passphrase !== confirmPassphrase) {
        setError("两次输入的口令不一致");
        return;
      }
    }
    setBusy(true);
    setError(null);
    try {
      let payload: unknown;
      if (includeSecrets) {
        payload = await api("/api/hosts/export", {
          method: "POST",
          body: JSON.stringify({ includeSecrets: true, passphrase }),
        });
      } else {
        payload = await api("/api/hosts/export?format=json");
      }
      const text = JSON.stringify(payload, null, 2);
      const filename = includeSecrets ? `nebula-hosts-backup-${dateStamp()}.nebula.json` : `nebula-hosts-export-${dateStamp()}.json`;
      downloadBlob(filename, text);
      setLastExport({ filename, bytes: new Blob([text]).size, secrets: includeSecrets });
      toast.success(includeSecrets ? "已导出加密备份（含密钥）" : "已导出主机配置（不含密钥）", { description: filename });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const formatSize = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogPanel className="max-w-lg" data-testid="export-hosts-dialog">
        <DialogHeader className="gap-1 border-b border-white/[0.07] bg-[#0a0f1e]/60 px-4 py-3 sm:px-5">
          <DialogTitle className="flex items-center gap-2 text-base">
            <span className="icon-tile size-8">
              <Download className="size-4 text-cyan-300" />
            </span>
            导出主机配置
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            将 {hosts.length} 台主机的配置导出为 JSON 文件。默认<b className="font-medium text-slate-200">不包含任何密钥/密码</b>；开启「包含密钥」后将使用你设置的口令（scrypt + AES-256-GCM）加密整个备份。
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-3 px-4 py-3 sm:px-5">
          <div className="grid grid-cols-3 gap-2 text-center">
            <div className="rounded-lg border border-white/[0.07] bg-white/[0.02] px-2 py-2">
              <div className="mono text-lg font-semibold text-slate-100">{hosts.length}</div>
              <div className="text-[10px] text-slate-500">主机数量</div>
            </div>
            <div className="rounded-lg border border-white/[0.07] bg-white/[0.02] px-2 py-2">
              <div className="mono text-lg font-semibold text-emerald-300">{hosts.filter((h) => h.hasKey || h.hasPassword).length}</div>
              <div className="text-[10px] text-slate-500">含凭据主机</div>
            </div>
            <div className="rounded-lg border border-white/[0.07] bg-white/[0.02] px-2 py-2">
              <div className="mono text-lg font-semibold text-violet-300">v1</div>
              <div className="text-[10px] text-slate-500">备份格式版本</div>
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-sm font-medium text-slate-100">
                <KeyRound className="size-4 text-amber-300" />
                包含密钥与密码
                {includeSecrets ? <Lock className="size-3.5 text-amber-300" /> : null}
              </div>
              <p className="mt-0.5 text-[11px] leading-relaxed text-slate-400">
                开启后备份可恢复凭据以便直接连接；导出内容会整体加密，导入时需要同一口令。
              </p>
            </div>
            <Switch
              id="export-include-secrets"
              data-testid="switch-export-secrets"
              checked={includeSecrets}
              onCheckedChange={(v) => {
                setIncludeSecrets(v);
                setError(null);
              }}
              disabled={busy}
              aria-label="包含密钥与密码"
            />
          </div>

          {includeSecrets ? (
            <div className="space-y-2.5 rounded-xl border border-amber-400/25 bg-amber-400/[0.055] p-3">
              <div className="flex items-center gap-1.5 text-xs font-medium text-amber-200">
                <ShieldCheck className="size-4" />
                设置加密口令
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="export-passphrase" className="text-[11px]">
                    口令（至少 6 位）
                  </Label>
                  <Input
                    id="export-passphrase"
                    data-testid="input-export-passphrase"
                    type="password"
                    autoComplete="new-password"
                    value={passphrase}
                    onChange={(e) => {
                      setPassphrase(e.target.value);
                      if (error) setError(null);
                    }}
                    placeholder="输入加密口令"
                    disabled={busy}
                    className="h-8 text-xs"
                    aria-invalid={passTooShort || undefined}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="export-passphrase-confirm" className="text-[11px]">
                    确认口令
                  </Label>
                  <Input
                    id="export-passphrase-confirm"
                    data-testid="input-export-passphrase-confirm"
                    type="password"
                    autoComplete="new-password"
                    value={confirmPassphrase}
                    onChange={(e) => {
                      setConfirmPassphrase(e.target.value);
                      if (error) setError(null);
                    }}
                    placeholder="再次输入口令"
                    disabled={busy}
                    className="h-8 text-xs"
                    aria-invalid={passMismatch || undefined}
                  />
                </div>
              </div>
              {passTooShort ? <p className="text-[11px] text-amber-300">口令至少需要 6 位字符</p> : null}
              {passMismatch ? <p className="text-[11px] text-rose-300">两次输入的口令不一致</p> : null}
              <p className="text-[11px] leading-relaxed text-amber-200/75">
                请妥善保管口令：口令不会上传保存，遗失后将无法解密该备份文件。
              </p>
            </div>
          ) : (
            <div className="flex items-start gap-2 rounded-lg border border-white/[0.07] bg-white/[0.02] px-2.5 py-2 text-[11px] leading-relaxed text-slate-400">
              <FileJson className="mt-0.5 size-3.5 shrink-0 text-cyan-300/80" />
              明文导出仅包含名称、地址、端口、用户名、认证方式、分组、颜色与备注等公开信息（与界面展示一致），不包含密码或私钥。
            </div>
          )}

          {error ? (
            <p className="flex items-start gap-1.5 text-xs text-rose-300" role="alert" data-testid="export-hosts-error">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              {error}
            </p>
          ) : null}

          {lastExport ? (
            <div className="flex items-center gap-2 rounded-lg border border-emerald-400/25 bg-emerald-400/[0.07] px-2.5 py-2 text-xs text-emerald-200" data-testid="export-hosts-done">
              <CheckCircle2 className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">
                已下载 <span className="mono">{lastExport.filename}</span>（{formatSize(lastExport.bytes)}
                {lastExport.secrets ? " · 已加密" : " · 不含密钥"}）
              </span>
            </div>
          ) : null}
        </DialogBody>

        <DialogFooter className="border-t border-white/[0.07] bg-[#0a0f1e]/60 px-4 py-3 sm:px-5">
          <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>
            关闭
          </Button>
          <Button type="button" onClick={() => void exportNow()} disabled={!canDownload} data-testid="btn-export-download" className="gap-1.5">
            {busy ? <Loader2 className="size-4 animate-spin" /> : includeSecrets ? <Lock className="size-4" /> : <Download className="size-4" />}
            {busy ? "导出中…" : includeSecrets ? "加密并下载备份" : "下载 JSON"}
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  );
}

/* ============================================================
 * 导入主机备份
 * ============================================================ */

interface BackupHead {
  version?: number;
  encrypted?: boolean;
  kdf?: string;
  salt?: string;
  nonce?: string;
  ciphertext?: string;
  count?: number;
  exportedAt?: string;
  hosts?: unknown[];
}

interface BackupImportResult {
  ok: boolean;
  imported: number;
  updated: number;
  skipped: number;
  failed: { name: string; error: string }[];
  hosts?: HostPublic[];
  mode?: string;
}

export interface HostImportBackupDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: (result: BackupImportResult, hosts: HostPublic[]) => void;
}

export function HostImportBackupDialog({ open, onOpenChange, onImported }: HostImportBackupDialogProps) {
  const [fileName, setFileName] = React.useState("");
  const [fileText, setFileText] = React.useState("");
  const [head, setHead] = React.useState<BackupHead | null>(null);
  const [fileError, setFileError] = React.useState<string | null>(null);
  const [passphrase, setPassphrase] = React.useState("");
  const [mode, setMode] = React.useState<"skip" | "overwrite">("skip");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [result, setResult] = React.useState<BackupImportResult | null>(null);
  const fileRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setFileName("");
    setFileText("");
    setHead(null);
    setFileError(null);
    setPassphrase("");
    setMode("skip");
    setBusy(false);
    setError(null);
    setResult(null);
  }, [open]);

  const pickFile = async (file: File | undefined | null) => {
    if (!file) return;
    setFileError(null);
    setError(null);
    setResult(null);
    try {
      if (file.size > 64 * 1024 * 1024) {
        setFileError("备份文件超过 64MB 上限");
        return;
      }
      const text = await file.text();
      let parsed: BackupHead;
      try {
        parsed = JSON.parse(text) as BackupHead;
      } catch {
        setFileError("文件不是合法的 JSON，请选择由「导出主机」生成的备份文件");
        setFileName(file.name);
        setFileText("");
        setHead(null);
        return;
      }
      if (!parsed || typeof parsed !== "object" || (!parsed.encrypted && !Array.isArray(parsed.hosts))) {
        setFileError("文件内容不是 NEBULA 主机备份格式");
        setFileName(file.name);
        setFileText("");
        setHead(null);
        return;
      }
      if (parsed.version !== undefined && parsed.version !== 1) {
        setFileError(`不支持的备份版本：v${parsed.version}`);
        setFileName(file.name);
        setFileText("");
        setHead(null);
        return;
      }
      setFileName(file.name);
      setFileText(text);
      setHead(parsed);
      setPassphrase("");
      setResult(null);
    } catch {
      setFileError("读取文件失败，请重试");
    }
  };

  const encrypted = Boolean(head?.encrypted);
  const plainHostCount = Array.isArray(head?.hosts) ? head!.hosts!.length : 0;
  const canImport = Boolean(head && fileText) && !busy && (!encrypted || passphrase.length > 0);

  const submit = async () => {
    if (busy || !head || !fileText) return;
    if (encrypted && !passphrase) {
      setError("该备份已加密，请输入导出时设置的口令");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      let data: unknown;
      try {
        data = JSON.parse(fileText);
      } catch {
        data = fileText;
      }
      const res = await api<BackupImportResult>("/api/hosts/import-backup", {
        method: "POST",
        body: JSON.stringify({ data, passphrase: encrypted ? passphrase : undefined, mode }),
      });
      setResult(res);
      if (res.imported > 0 || res.updated > 0) {
        toast.success(`备份导入完成：新增 ${res.imported} 台${res.updated ? `，更新 ${res.updated} 台` : ""}`, {
          description: res.skipped ? `跳过 ${res.skipped} 台已存在主机` : undefined,
        });
      } else if (res.skipped > 0) {
        toast.info(`所有 ${res.skipped} 台主机均已存在，已按「跳过」处理`);
      } else {
        toast.error("备份中没有成功导入的主机");
      }
      onImported(res, res.hosts || []);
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
      <DialogPanel className="max-w-lg" data-testid="import-backup-dialog">
        <DialogHeader className="gap-1 border-b border-white/[0.07] bg-[#0a0f1e]/60 px-4 py-3 sm:px-5">
          <DialogTitle className="flex items-center gap-2 text-base">
            <span className="icon-tile size-8">
              <FileUp className="size-4 text-cyan-300" />
            </span>
            导入主机备份
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            选择由「导出主机」生成的 JSON 备份文件。加密备份需要输入导出时设置的口令；明文备份（不含密钥）导入后主机凭据为空，可稍后编辑补全。
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-3 px-4 py-3 sm:px-5">
          <div className="space-y-1.5">
            <Label>备份文件</Label>
            <input
              ref={fileRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              data-testid="input-import-backup-file"
              onChange={(e) => {
                void pickFile(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              disabled={busy}
              data-testid="btn-import-backup-choose"
              className={cn(
                "flex w-full items-center gap-3 rounded-xl border border-dashed px-3 py-3 text-left transition-colors",
                head ? "border-cyan-400/40 bg-cyan-400/[0.05]" : "border-[rgba(148,178,255,0.22)] bg-white/[0.02] hover:border-cyan-400/45 hover:bg-cyan-400/[0.04]",
              )}
            >
              <span className="icon-tile size-9 shrink-0">
                {head ? <FileJson className="size-4 text-cyan-300" /> : <Upload className="size-4 text-slate-300" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-slate-100">{fileName || "点击选择备份文件（.json）"}</span>
                <span className="mt-0.5 block text-[11px] text-slate-500">
                  {head
                    ? encrypted
                      ? `加密备份 · ${head.kdf || "scrypt"} + AES-256-GCM${head.count ? ` · ${head.count} 台主机` : ""}`
                      : `明文备份 · ${plainHostCount} 台主机 · 不含密钥`
                    : "支持加密备份（.nebula.json）与明文导出（.json）"}
                </span>
              </span>
            </button>
            {fileError ? (
              <p className="flex items-start gap-1.5 text-xs text-rose-300" role="alert" data-testid="import-backup-file-error">
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                {fileError}
              </p>
            ) : null}
          </div>

          {encrypted ? (
            <div className="space-y-1.5">
              <Label htmlFor="import-backup-passphrase" className="flex items-center gap-1.5 text-xs">
                <Lock className="size-3.5 text-amber-300" />
                解密口令
              </Label>
              <Input
                id="import-backup-passphrase"
                data-testid="input-import-backup-passphrase"
                type="password"
                autoComplete="off"
                value={passphrase}
                onChange={(e) => {
                  setPassphrase(e.target.value);
                  if (error) setError(null);
                }}
                placeholder="输入导出备份时设置的口令"
                disabled={busy}
                className="h-9 text-sm"
              />
            </div>
          ) : null}

          <div className="space-y-1.5">
            <Label className="text-xs">冲突处理（同名或同地址端口的主机已存在时）</Label>
            <div className="grid grid-cols-2 gap-2">
              {(["skip", "overwrite"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  data-testid={`import-backup-mode-${m}`}
                  onClick={() => setMode(m)}
                  disabled={busy}
                  className={cn(
                    "rounded-lg border px-3 py-2 text-left text-xs transition-colors",
                    mode === m ? "border-cyan-400/55 bg-cyan-400/12 text-cyan-100" : "border-white/[0.1] bg-white/[0.02] text-slate-300 hover:border-cyan-400/35",
                  )}
                >
                  <div className="font-medium">{m === "skip" ? "跳过已存在" : "覆盖更新"}</div>
                  <div className="mt-0.5 text-[10px] text-slate-400">{m === "skip" ? "保留现有主机，不修改" : "用备份中的配置覆盖现有主机"}</div>
                </button>
              ))}
            </div>
          </div>

          {error ? (
            <p className="flex items-start gap-1.5 rounded-lg border border-rose-400/25 bg-rose-500/[0.08] px-2.5 py-2 text-xs text-rose-200" role="alert" data-testid="import-backup-error">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              {error}
            </p>
          ) : null}

          {result ? (
            <div className="space-y-1.5 rounded-xl border border-cyan-400/25 bg-cyan-400/[0.06] p-3 text-xs" data-testid="import-backup-summary">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <span className="inline-flex items-center gap-1.5 font-medium text-emerald-300">
                  <CheckCircle2 className="size-4" />
                  新增 {result.imported} 台
                </span>
                <span className="text-slate-300">更新 {result.updated} 台</span>
                <span className="text-slate-300">跳过 {result.skipped} 台</span>
                <span className={result.failed?.length ? "text-rose-300" : "text-slate-300"}>失败 {result.failed?.length || 0} 台</span>
              </div>
              {result.failed?.length ? (
                <ul className="scrollbar-thin max-h-[80px] space-y-0.5 overflow-y-auto text-[11px] text-rose-200/90">
                  {result.failed.map((f, i) => (
                    <li key={i} className="flex items-start gap-1.5">
                      <AlertCircle className="mt-0.5 size-3 shrink-0" />
                      <span className="font-medium">{f.name}</span>
                      <span className="text-rose-200/70">：{f.error}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </DialogBody>

        <DialogFooter className="border-t border-white/[0.07] bg-[#0a0f1e]/60 px-4 py-3 sm:px-5">
          <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>
            {result ? "完成" : "取消"}
          </Button>
          <Button type="button" onClick={() => void submit()} disabled={!canImport} data-testid="btn-import-backup-confirm" className="gap-1.5">
            {busy ? <Loader2 className="size-4 animate-spin" /> : <FileUp className="size-4" />}
            {busy ? "导入中…" : "开始导入"}
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  );
}
