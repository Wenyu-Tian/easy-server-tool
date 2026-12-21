"use client";

import * as React from "react";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ClipboardPaste,
  FileKey2,
  FolderInput,
  Info,
  KeyRound,
  Loader2,
  ScanSearch,
  Server,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { parseSSHConfig, type SSHConfigParseResult } from "@/lib/sshconfig";
import type { AuthType, HostPublic } from "@/lib/types";

export interface ImportHostsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: (result: ImportResult, hosts: HostPublic[]) => void;
}

interface ImportResult {
  ok: boolean;
  imported: number;
  skipped: number;
  failed: { name: string; error: string }[];
  hosts?: HostPublic[];
}

interface PreviewRow {
  key: string;
  selected: boolean;
  name: string;
  host: string;
  port: string;
  username: string;
  authType: AuthType;
  password: string;
  privateKey: string;
  passphrase: string;
  identityFile?: string;
  proxyJump?: string;
  proxyCommand?: string;
  warnings: string[];
}

interface LocalConfigResponse {
  path: string;
  exists: boolean;
  content: string;
  keys?: { path: string; content: string }[];
}

const SAMPLE_CONFIG = `Host prod-web
  HostName 10.0.0.11
  User deploy
  Port 22
  IdentityFile ~/.ssh/id_ed25519

Host staging-db
  HostName db.staging.example.com
  User ubuntu
  Port 2222`;

function rowsFromParse(parsed: SSHConfigParseResult, keysByPath: Record<string, string>): PreviewRow[] {
  return parsed.hosts.map((h, i) => {
    const keyContent = h.identityFile ? keysByPath[h.identityFile] : undefined;
    return {
      key: `row_${i}_${h.alias}`,
      selected: true,
      name: h.name,
      host: h.host,
      port: String(h.port || 22),
      username: h.username || "root",
      authType: (keyContent ? "privateKey" : "password") as AuthType,
      password: "",
      privateKey: keyContent || "",
      passphrase: "",
      identityFile: h.identityFile,
      proxyJump: h.proxyJump,
      proxyCommand: h.proxyCommand,
      warnings: h.warnings || [],
    };
  });
}

export function ImportHostsDialog({ open, onOpenChange, onImported }: ImportHostsDialogProps) {
  const [text, setText] = React.useState("");
  const [rows, setRows] = React.useState<PreviewRow[]>([]);
  const [fileWarnings, setFileWarnings] = React.useState<string[]>([]);
  const [parseError, setParseError] = React.useState<string | null>(null);
  const [parsedOnce, setParsedOnce] = React.useState(false);
  const [group, setGroup] = React.useState("导入");
  const [skipExisting, setSkipExisting] = React.useState(true);
  const [sharedKey, setSharedKey] = React.useState("");
  const [sharedPassphrase, setSharedPassphrase] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [localBusy, setLocalBusy] = React.useState(false);
  const [importError, setImportError] = React.useState<Record<string, string>>({});
  const [result, setResult] = React.useState<ImportResult | null>(null);
  const [localInfo, setLocalInfo] = React.useState<string | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const keysByPathRef = React.useRef<Record<string, string>>({});
  const textRef = React.useRef<HTMLTextAreaElement | null>(null);

  // 每次打开重置
  React.useEffect(() => {
    if (!open) return;
    setText("");
    setRows([]);
    setFileWarnings([]);
    setParseError(null);
    setParsedOnce(false);
    setGroup("导入");
    setSkipExisting(true);
    setSharedKey("");
    setSharedPassphrase("");
    setBusy(false);
    setLocalBusy(false);
    setImportError({});
    setResult(null);
    setLocalInfo(null);
    keysByPathRef.current = {};
  }, [open]);

  const runParse = (source?: string) => {
    const input = source ?? text;
    if (!input.trim()) {
      setParseError("请先粘贴 ~/.ssh/config 内容，或上传配置文件");
      return;
    }
    setParseError(null);
    const parsed = parseSSHConfig(input);
    const next = rowsFromParse(parsed, keysByPathRef.current);
    setRows(next);
    setFileWarnings(parsed.warnings);
    setParsedOnce(true);
    if (next.length === 0) {
      setParseError("未在配置中找到具体的 Host 条目（通配符 Host * 仅作为默认值，不会被导入）");
    }
  };

  const handleFile = async (file: File | undefined | null) => {
    if (!file) return;
    try {
      const content = await file.text();
      setText(content);
      setParseError(null);
      runParse(content);
    } catch {
      setParseError("读取文件失败，请确认文件为文本格式");
    }
  };

  const loadLocalConfig = async () => {
    if (localBusy) return;
    setLocalBusy(true);
    setParseError(null);
    try {
      const res = await api<LocalConfigResponse>("/api/hosts/ssh-config-local");
      if (!res.exists) {
        setLocalInfo(`未找到 ${res.path}`);
        toast.info("控制台服务器上未找到 ~/.ssh/config", { description: res.path });
        return;
      }
      const map: Record<string, string> = {};
      for (const k of res.keys || []) map[k.path] = k.content;
      keysByPathRef.current = map;
      setText(res.content);
      setLocalInfo(`已读取 ${res.path}（${(res.keys || []).length} 个私钥可自动匹配）`);
      runParse(res.content);
    } catch (err) {
      setParseError(errorMessage(err));
    } finally {
      setLocalBusy(false);
    }
  };

  const updateRow = (idx: number, patch: Partial<PreviewRow>) => {
    setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
    setImportError((prev) => {
      if (!prev[String(idx)]) return prev;
      const next = { ...prev };
      delete next[String(idx)];
      return next;
    });
  };

  const applySharedKey = () => {
    const key = sharedKey.trim();
    if (!key) {
      toast.error("请先粘贴私钥内容（以 -----BEGIN 开头）");
      return;
    }
    let applied = 0;
    setRows((prev) =>
      prev.map((r) => {
        if (!r.selected) return r;
        applied++;
        return { ...r, authType: "privateKey" as AuthType, privateKey: key, passphrase: sharedPassphrase || r.passphrase };
      }),
    );
    toast.success(`已将同一私钥应用到 ${applied} 台选中的主机`);
  };

  const selectedRows = rows.filter((r) => r.selected);

  const submitImport = async () => {
    if (busy) return;
    if (selectedRows.length === 0) {
      setParseError("请至少勾选一台要导入的主机");
      return;
    }
    const errs: Record<string, string> = {};
    rows.forEach((r, i) => {
      if (!r.selected) return;
      if (!r.name.trim()) errs[String(i)] = "主机名称不能为空";
      else if (!r.host.trim()) errs[String(i)] = "主机地址不能为空";
      else if (!/^\d+$/.test(r.port.trim()) || Number(r.port) < 1 || Number(r.port) > 65535) errs[String(i)] = "端口需为 1–65535";
      else if (!r.username.trim()) errs[String(i)] = "用户名不能为空";
    });
    if (Object.keys(errs).length > 0) {
      setImportError(errs);
      setParseError("部分主机信息不完整，请修正后再导入");
      return;
    }
    setBusy(true);
    setParseError(null);
    setImportError({});
    try {
      const hosts = selectedRows.map((r) => {
        const base = {
          name: r.name.trim(),
          host: r.host.trim(),
          port: Number(r.port),
          username: r.username.trim(),
          authType: r.authType,
          group: group.trim() || "导入",
        };
        if (r.authType === "password") {
          return { ...base, password: r.password };
        }
        return { ...base, privateKey: r.privateKey.trim(), passphrase: r.passphrase || undefined };
      });
      const res = await api<ImportResult>("/api/hosts/import", {
        method: "POST",
        body: JSON.stringify({ hosts, skipExisting }),
      });
      setResult(res);
      const failedCount = res.failed?.length || 0;
      if (res.imported > 0) {
        toast.success(`已导入 ${res.imported} 台主机`, {
          description: `${res.skipped ? `跳过 ${res.skipped} 台重复主机` : ""}${failedCount ? ` · ${failedCount} 台失败` : ""}`.trim() || undefined,
        });
      } else if (res.skipped > 0) {
        toast.info(`没有新增主机（${res.skipped} 台已存在被跳过）`);
      } else {
        toast.error("导入失败", { description: failedCount ? `${failedCount} 台主机校验失败` : "未知错误" });
      }
      onImported(res, res.hosts || []);
    } catch (err) {
      setParseError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const close = () => {
    if (busy) return;
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
    >
      <DialogPanel className="max-w-3xl" data-testid="import-hosts-dialog">
        <DialogHeader className="gap-1 border-b border-white/[0.07] bg-[#0a0f1e]/60 px-4 py-3 sm:px-5">
          <DialogTitle className="flex items-center gap-2 text-base">
            <span className="icon-tile size-8">
              <FolderInput className="size-4 text-cyan-300" />
            </span>
            导入 SSH 配置
            <span className="rounded-full border border-cyan-400/25 bg-cyan-400/10 px-1.5 py-0.5 text-[10px] font-normal text-cyan-200">批量</span>
          </DialogTitle>
          <DialogDescription className="text-xs">
            粘贴或上传 <span className="mono">~/.ssh/config</span> 内容，解析后勾选需要的主机批量导入。支持 Host 多别名、HostName、User、Port、IdentityFile；ProxyJump 暂不支持，将给出提示并忽略。
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-3 px-4 py-3 sm:px-5">
          {/* 输入源 */}
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor="import-sshconfig-text">SSH config 内容</Label>
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".config,.conf,.txt,text/plain"
                  className="hidden"
                  data-testid="import-sshconfig-file"
                  onChange={(e) => {
                    void handleFile(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
                <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-[11px] text-slate-300" onClick={() => fileInputRef.current?.click()}>
                  <Upload className="size-3.5" />
                  上传文件
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-[11px] text-slate-300"
                  data-testid="btn-import-local-config"
                  disabled={localBusy}
                  onClick={() => void loadLocalConfig()}
                  title="读取控制台服务所在机器的 ~/.ssh/config"
                >
                  {localBusy ? <Loader2 className="size-3.5 animate-spin" /> : <ScanSearch className="size-3.5" />}
                  读取本机 ~/.ssh/config
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-[11px] text-slate-300"
                  onClick={() => {
                    setText(SAMPLE_CONFIG);
                    setParseError(null);
                  }}
                >
                  <ClipboardPaste className="size-3.5" />
                  填入示例
                </Button>
              </div>
            </div>
            <Textarea
              ref={textRef}
              id="import-sshconfig-text"
              data-testid="import-sshconfig-text"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                if (parseError) setParseError(null);
              }}
              placeholder={"Host prod-web\n  HostName 10.0.0.11\n  User deploy\n  Port 22\n  IdentityFile ~/.ssh/id_ed25519"}
              spellCheck={false}
              autoComplete="off"
              className="mono h-[120px] resize-y text-xs leading-relaxed"
            />
            {localInfo ? (
              <p className="flex items-center gap-1.5 text-[11px] text-cyan-200/90">
                <Info className="size-3.5" />
                {localInfo}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="secondary" size="sm" className="h-8 gap-1.5" data-testid="btn-import-parse" onClick={() => runParse()}>
                <ScanSearch className="size-3.5" />
                解析配置
              </Button>
              <span className="text-[11px] text-slate-500">
                {parsedOnce ? `已解析 ${rows.length} 台主机` : "解析后在下方预览并编辑每台主机的导入信息"}
              </span>
            </div>
            {parseError ? (
              <p className="flex items-start gap-1.5 text-xs text-rose-300" role="alert" data-testid="import-parse-error">
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                {parseError}
              </p>
            ) : null}
            {fileWarnings.length > 0 ? (
              <div className="space-y-1 rounded-lg border border-amber-400/25 bg-amber-400/[0.07] px-2.5 py-2 text-[11px] text-amber-200" data-testid="import-config-warnings">
                {fileWarnings.map((w, i) => (
                  <p key={i} className="flex items-start gap-1.5">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                    {w}
                  </p>
                ))}
              </div>
            ) : null}
          </div>

          {/* 导入选项 */}
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-[150px] space-y-1">
              <Label htmlFor="import-group" className="text-[11px]">
                导入到分组
              </Label>
              <Input
                id="import-group"
                data-testid="input-import-group"
                value={group}
                onChange={(e) => setGroup(e.target.value)}
                className="h-8 text-xs"
                placeholder="导入"
              />
            </div>
            <label className="flex cursor-pointer items-center gap-1.5 pb-2 text-xs text-slate-300">
              <input
                type="checkbox"
                data-testid="check-import-skip-existing"
                checked={skipExisting}
                onChange={(e) => setSkipExisting(e.target.checked)}
                className="size-3.5 cursor-pointer rounded border-white/20 bg-transparent accent-cyan-400"
              />
              跳过已存在的同名或同地址主机
            </label>
          </div>

          {/* 统一私钥 */}
          {rows.length > 0 ? (
            <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <Label htmlFor="import-shared-key" className="flex items-center gap-1.5 text-xs">
                  <FileKey2 className="size-3.5 text-violet-300" />
                  使用同一私钥（可选）
                </Label>
                <span className="text-[11px] text-slate-500">粘贴一次，应用到所有选中的私钥认证主机</span>
              </div>
              <div className="mt-1.5 grid gap-2 sm:grid-cols-[minmax(0,1fr)_170px_auto]">
                <Textarea
                  id="import-shared-key"
                  data-testid="import-shared-key"
                  value={sharedKey}
                  onChange={(e) => setSharedKey(e.target.value)}
                  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----&#10;…"
                  spellCheck={false}
                  className="mono h-[54px] resize-y text-[11px] leading-snug"
                />
                <Input
                  data-testid="import-shared-passphrase"
                  value={sharedPassphrase}
                  onChange={(e) => setSharedPassphrase(e.target.value)}
                  placeholder="私钥口令（可选）"
                  type="password"
                  autoComplete="new-password"
                  className="h-8 self-start text-xs"
                />
                <Button type="button" variant="secondary" size="sm" className="h-8 self-start gap-1.5" data-testid="btn-import-apply-shared-key" onClick={applySharedKey}>
                  <KeyRound className="size-3.5" />
                  应用到选中
                </Button>
              </div>
            </div>
          ) : null}

          {/* 预览表 */}
          {rows.length > 0 ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <div className="text-xs font-medium text-slate-200">
                  解析预览
                  <span className="ml-1.5 text-[11px] font-normal text-slate-500">
                    已选 {selectedRows.length} / {rows.length}
                  </span>
                </div>
                <div className="flex items-center gap-2 text-[11px]">
                  <button
                    type="button"
                    className="text-cyan-300 hover:text-cyan-200"
                    onClick={() => setRows((prev) => prev.map((r) => ({ ...r, selected: true })))}
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    className="text-slate-400 hover:text-slate-200"
                    onClick={() => setRows((prev) => prev.map((r) => ({ ...r, selected: false })))}
                  >
                    全不选
                  </button>
                </div>
              </div>
              <div className="scrollbar-thin max-h-[300px] space-y-2 overflow-y-auto pr-1">
                {rows.map((r, i) => (
                  <div
                    key={r.key}
                    data-testid={`import-preview-row-${i}`}
                    data-selected={r.selected ? "true" : "false"}
                    data-alias={r.name}
                    className={cn(
                      "rounded-xl border p-2.5 transition-colors",
                      r.selected ? "border-cyan-400/25 bg-cyan-400/[0.045]" : "border-white/[0.07] bg-white/[0.015] opacity-70",
                    )}
                  >
                    <div className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        aria-label={`选择 ${r.name}`}
                        data-testid={`import-preview-check-${i}`}
                        checked={r.selected}
                        onChange={(e) => updateRow(i, { selected: e.target.checked })}
                        className="size-3.5 shrink-0 cursor-pointer rounded border-white/20 bg-transparent accent-cyan-400"
                      />
                      <Server className="size-3.5 shrink-0 text-cyan-300/80" />
                      <span className="mono truncate text-xs font-medium text-slate-100">{r.name}</span>
                      {r.identityFile ? (
                        <span className="hidden truncate rounded bg-violet-400/10 px-1.5 py-0.5 text-[10px] text-violet-200 lg:inline" title={r.identityFile}>
                          IdentityFile: {r.identityFile}
                        </span>
                      ) : null}
                      {r.proxyJump ? (
                        <span className="ml-auto shrink-0 rounded bg-amber-400/12 px-1.5 py-0.5 text-[10px] text-amber-200" title="ProxyJump 暂不支持导入">
                          ProxyJump 已忽略
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-2 grid grid-cols-2 gap-1.5 sm:grid-cols-[1.1fr_1.4fr_72px_1fr_104px]">
                      <Input
                        aria-label="名称"
                        data-testid={`import-name-${i}`}
                        value={r.name}
                        onChange={(e) => updateRow(i, { name: e.target.value })}
                        className="mono h-8 text-xs"
                        placeholder="名称"
                      />
                      <Input
                        aria-label="主机地址"
                        data-testid={`import-host-${i}`}
                        value={r.host}
                        onChange={(e) => updateRow(i, { host: e.target.value })}
                        className="mono h-8 text-xs"
                        placeholder="HostName"
                      />
                      <Input
                        aria-label="端口"
                        data-testid={`import-port-${i}`}
                        value={r.port}
                        onChange={(e) => updateRow(i, { port: e.target.value.replace(/[^\d]/g, "").slice(0, 5) })}
                        className="mono h-8 text-center text-xs"
                        placeholder="22"
                      />
                      <Input
                        aria-label="用户名"
                        data-testid={`import-username-${i}`}
                        value={r.username}
                        onChange={(e) => updateRow(i, { username: e.target.value })}
                        className="mono h-8 text-xs"
                        placeholder="User"
                      />
                      <select
                        aria-label="认证方式"
                        data-testid={`import-authtype-${i}`}
                        value={r.authType}
                        onChange={(e) => updateRow(i, { authType: e.target.value as AuthType })}
                        className="h-8 rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-2 text-xs text-slate-100 outline-none focus:border-cyan-400/65"
                      >
                        <option value="password">密码</option>
                        <option value="privateKey">私钥</option>
                      </select>
                    </div>
                    <div className="mt-1.5">
                      {r.authType === "password" ? (
                        <Input
                          aria-label="密码"
                          type="password"
                          autoComplete="new-password"
                          data-testid={`import-password-${i}`}
                          value={r.password}
                          onChange={(e) => updateRow(i, { password: e.target.value })}
                          className="h-8 text-xs"
                          placeholder="SSH 密码（可稍后在编辑主机中补充）"
                        />
                      ) : r.privateKey ? (
                        <div className="flex items-center gap-1.5 rounded-lg border border-emerald-400/20 bg-emerald-400/[0.06] px-2.5 py-1.5 text-[11px] text-emerald-200">
                          <CheckCircle2 className="size-3.5 shrink-0" />
                          已填入私钥（{r.privateKey.split("\n").length} 行）
                          <button type="button" className="ml-auto text-emerald-300 underline-offset-2 hover:underline" onClick={() => updateRow(i, { privateKey: "" })}>
                            清除
                          </button>
                        </div>
                      ) : (
                        <Textarea
                          aria-label="私钥"
                          data-testid={`import-privatekey-${i}`}
                          value={r.privateKey}
                          onChange={(e) => updateRow(i, { privateKey: e.target.value })}
                          className="mono h-[46px] resize-y text-[11px]"
                          placeholder="私钥内容（可留空稍后在编辑主机中补充，或使用上方「使用同一私钥」）"
                          spellCheck={false}
                        />
                      )}
                    </div>
                    {r.warnings.length > 0 ? (
                      <div className="mt-1.5 space-y-0.5 text-[11px] text-amber-300/90">
                        {r.warnings.map((w, wi) => (
                          <p key={wi} className="flex items-start gap-1.5">
                            <AlertTriangle className="mt-0.5 size-3 shrink-0" />
                            {w}
                          </p>
                        ))}
                      </div>
                    ) : null}
                    {importError[String(i)] ? (
                      <p className="mt-1 text-[11px] text-rose-300">{importError[String(i)]}</p>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {/* 结果摘要 */}
          {result ? (
            <div
              className="space-y-1.5 rounded-xl border border-cyan-400/25 bg-cyan-400/[0.06] p-3 text-xs"
              data-testid="import-result-summary"
            >
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <span className="inline-flex items-center gap-1.5 font-medium text-emerald-300">
                  <CheckCircle2 className="size-4" />
                  成功导入 {result.imported} 台
                </span>
                <span className="text-slate-300">跳过重复 {result.skipped} 台</span>
                <span className={result.failed?.length ? "text-rose-300" : "text-slate-300"}>失败 {result.failed?.length || 0} 台</span>
              </div>
              {result.failed?.length ? (
                <ul className="scrollbar-thin max-h-[90px] space-y-0.5 overflow-y-auto text-[11px] text-rose-200/90">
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
          <Button type="button" variant="secondary" onClick={close} disabled={busy}>
            {result ? "完成" : "取消"}
          </Button>
          <Button
            type="button"
            onClick={() => void submitImport()}
            disabled={busy || selectedRows.length === 0}
            data-testid="btn-import-confirm"
            className="gap-1.5"
          >
            {busy ? <Loader2 className="size-4 animate-spin" /> : <FolderInput className="size-4" />}
            {busy ? "导入中…" : `导入选中 (${selectedRows.length})`}
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  );
}

export default ImportHostsDialog;
