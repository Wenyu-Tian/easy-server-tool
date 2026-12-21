"use client";

import * as React from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Cloud,
  Eye,
  EyeOff,
  FolderTree,
  KeyRound,
  Loader2,
  Lock,
  PlugZap,
  Save,
  ShieldCheck,
} from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogBody, DialogDescription, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { api, errorMessage } from "@/lib/api";
import { HOST_COLORS, cn } from "@/lib/utils";
import {
  PROVIDER_PRESETS,
  providerPreset,
  type StorageConnectionInput,
  type StorageConnectionPublic,
  type StorageProvider,
  type StorageTestResult,
} from "@/lib/storage/types";
import { providerIcon } from "./ui-utils";

export interface ConnectionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 传入则为编辑模式 */
  connection: StorageConnectionPublic | null;
  onSaved: (connection: StorageConnectionPublic, mode: "create" | "edit") => void;
}

interface FormState {
  name: string;
  provider: StorageProvider;
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  prefix: string;
  forcePathStyle: boolean;
  notes: string;
  color: string;
}

const DEFAULT_PROVIDER = PROVIDER_PRESETS[0];

function formFromConnection(conn: StorageConnectionPublic | null): FormState {
  if (!conn) {
    return {
      name: "",
      provider: DEFAULT_PROVIDER.value,
      endpoint: DEFAULT_PROVIDER.defaultEndpoint,
      region: DEFAULT_PROVIDER.defaultRegion,
      accessKeyId: "",
      secretAccessKey: "",
      bucket: "",
      prefix: "",
      forcePathStyle: DEFAULT_PROVIDER.forcePathStyle,
      notes: "",
      color: DEFAULT_PROVIDER.color,
    };
  }
  const preset = providerPreset(conn.provider);
  return {
    name: conn.name,
    provider: conn.provider,
    endpoint: conn.endpoint,
    region: conn.region,
    accessKeyId: conn.accessKeyId || "",
    secretAccessKey: "",
    bucket: conn.bucket || "",
    prefix: conn.prefix || "",
    forcePathStyle: conn.forcePathStyle,
    notes: conn.notes || "",
    color: conn.color || preset.color,
  };
}

export function ConnectionDialog(props: ConnectionDialogProps) {
  const { open, connection } = props;
  const formKey = open ? `${connection?.id || "new"}:${connection?.updatedAt || ""}` : "closed";
  return (
    <Dialog open={open} onOpenChange={(next) => props.onOpenChange(next)}>
      {open ? <ConnectionDialogBody key={formKey} {...props} /> : null}
    </Dialog>
  );
}

function ConnectionDialogBody({ onOpenChange, connection, onSaved }: ConnectionDialogProps) {
  const isEdit = Boolean(connection);
  const [form, setForm] = React.useState<FormState>(() => formFromConnection(connection));
  const [showSecret, setShowSecret] = React.useState(false);
  const [advancedOpen, setAdvancedOpen] = React.useState<boolean>(() => {
    if (!connection) return false;
    const preset = providerPreset(connection.provider);
    return Boolean(connection.prefix || connection.notes || (connection.color && connection.color !== preset.color));
  });
  const [error, setError] = React.useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({});
  const [saving, setSaving] = React.useState(false);
  const [testing, setTesting] = React.useState(false);
  const [testResult, setTestResult] = React.useState<StorageTestResult | null>(null);
  const nameRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    const t = window.setTimeout(() => nameRef.current?.focus(), 60);
    return () => window.clearTimeout(t);
  }, []);

  const update = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    setFieldErrors((fe) => {
      if (!fe[key as string]) return fe;
      const next = { ...fe };
      delete next[key as string];
      return next;
    });
    if (error) setError(null);
    if (testResult) setTestResult(null);
  };

  const selectProvider = (value: StorageProvider) => {
    const next = providerPreset(value);
    const prev = providerPreset(form.provider);
    setForm((f) => {
      const ep = f.endpoint.trim();
      const endpoint = !ep || ep === prev.defaultEndpoint || ep === prev.endpointHint ? next.defaultEndpoint : f.endpoint;
      const region = !f.region.trim() || f.region === prev.defaultRegion ? next.defaultRegion : f.region;
      const color = !f.color || f.color === prev.color ? next.color : f.color;
      return { ...f, provider: value, endpoint, region, forcePathStyle: next.forcePathStyle, color };
    });
    setTestResult(null);
    setError(null);
    setFieldErrors({});
  };

  const preset = providerPreset(form.provider);
  const ProviderIcon = providerIcon(form.provider);

  const validate = (forTest = false): boolean => {
    const fe: Record<string, string> = {};
    if (!form.name.trim()) fe.name = "请输入连接名称";
    else if (form.name.trim().length > 60) fe.name = "名称不能超过 60 个字符";
    const ep = form.endpoint.trim();
    if (!ep && form.provider !== "aws") fe.endpoint = "请输入 Endpoint 地址";
    else if (ep && !/^https?:\/\/[^\s/]+/i.test(/^https?:\/\//i.test(ep) ? ep : `https://${ep}`)) fe.endpoint = "Endpoint 需为 http:// 或 https:// 开头的有效地址";
    if (!form.region.trim()) fe.region = "请输入 Region（如 us-east-1）";
    if (!form.accessKeyId.trim()) fe.accessKeyId = "请输入 Access Key ID";
    if (!isEdit && !form.secretAccessKey.trim()) fe.secretAccessKey = "请输入 Secret Access Key";
    if (!isEdit && forTest && !form.secretAccessKey.trim()) fe.secretAccessKey = "测试连接前请先填写 Secret Access Key";
    if (form.bucket.trim() && /\s/.test(form.bucket.trim())) fe.bucket = "Bucket 名称不能包含空格";
    if (/\s/.test(form.prefix.trim())) fe.prefix = "前缀不能包含空格";
    setFieldErrors(fe);
    if (Object.keys(fe).length > 0) {
      if (!forTest) setError("请检查表单中标红的字段");
      return false;
    }
    return true;
  };

  const buildPayload = (): StorageConnectionInput => {
    const payload: StorageConnectionInput = {
      name: form.name.trim(),
      provider: form.provider,
      endpoint: form.endpoint.trim(),
      region: form.region.trim(),
      accessKeyId: form.accessKeyId.trim(),
      bucket: form.bucket.trim(),
      prefix: form.prefix.trim().replace(/^\/+/, ""),
      forcePathStyle: form.forcePathStyle,
      notes: form.notes.trim(),
      color: form.color,
    };
    if (form.secretAccessKey.trim()) payload.secretAccessKey = form.secretAccessKey.trim();
    else if (isEdit) payload.keepSecret = true;
    return payload;
  };

  const handleTest = async () => {
    if (testing || saving) return;
    if (!validate(true)) return;
    setTesting(true);
    setTestResult(null);
    setError(null);
    try {
      const res = await api<StorageTestResult>("/api/storage/connections/test", {
        method: "POST",
        body: JSON.stringify({
          id: connection?.id,
          provider: form.provider,
          endpoint: form.endpoint.trim(),
          region: form.region.trim(),
          accessKeyId: form.accessKeyId.trim(),
          secretAccessKey: form.secretAccessKey.trim() || undefined,
          bucket: form.bucket.trim(),
          forcePathStyle: form.forcePathStyle,
        }),
      });
      setTestResult(res);
    } catch (err) {
      setTestResult({ ok: false, latencyMs: 0, error: errorMessage(err) });
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (saving || testing) return;
    if (!validate(false)) return;
    setSaving(true);
    setError(null);
    try {
      const payload = buildPayload();
      const res = isEdit
        ? await api<{ connection: StorageConnectionPublic }>(`/api/storage/connections/${connection!.id}`, {
            method: "PATCH",
            body: JSON.stringify(payload),
          })
        : await api<{ connection: StorageConnectionPublic }>("/api/storage/connections", {
            method: "POST",
            body: JSON.stringify(payload),
          });
      onSaved(res.connection, isEdit ? "edit" : "create");
      toast.success(isEdit ? `连接「${res.connection.name}」已更新` : `连接「${res.connection.name}」已添加`, {
        description: isEdit ? "修改已保存；凭据保持加密存储" : "Secret Access Key 已使用 AES-256-GCM 加密存储",
      });
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <DialogPanel
      className="max-w-[680px]"
      data-testid="storage-connection-dialog"
      onOpenAutoFocus={(e) => e.preventDefault()}
    >
      {/* 头部 */}
      <div className="relative flex shrink-0 items-center gap-3 border-b border-[rgba(148,178,255,0.1)] px-5 py-3">
        <div className="icon-tile size-9 shrink-0 rounded-xl text-cyan-300" style={{ boxShadow: `0 0 22px -8px ${form.color}` }}>
          <ProviderIcon className="size-4" style={{ color: preset.color }} />
        </div>
        <DialogHeader className="min-w-0 flex-1">
          <DialogTitle className="text-base">{isEdit ? "编辑对象存储连接" : "新建对象存储连接"}</DialogTitle>
          <DialogDescription className="truncate text-xs">
            {isEdit
              ? "修改连接配置；Secret Access Key 留空表示保持不变。"
              : "兼容 AWS S3 / Cloudflare R2 / MinIO / 阿里云 OSS / 腾讯云 COS 等 S3 协议存储。"}
          </DialogDescription>
        </DialogHeader>
        <div className="mr-6 hidden shrink-0 items-center gap-1.5 rounded-full border border-emerald-400/25 bg-emerald-400/10 px-2.5 py-1 text-[11px] text-emerald-300 sm:flex">
          <Lock className="size-3" />
          加密存储
        </div>
      </div>

      <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col" noValidate>
        <DialogBody className="space-y-2.5 px-5 py-3">
          {error && (
            <div
              className="flex items-start gap-2.5 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200 animate-fade-in"
              role="alert"
              data-testid="storage-form-error"
            >
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* 服务商预设 */}
          <fieldset className="m-0 min-w-0 space-y-1.5 border-0 p-0">
            <legend className="mb-0 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-cyan-300/80">
              <span className="h-px w-4 bg-cyan-400/50" />
              服务商预设
            </legend>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="服务商类型">
              {PROVIDER_PRESETS.map((p) => {
                const Icon = providerIcon(p.value);
                const active = form.provider === p.value;
                return (
                  <button
                    key={p.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => selectProvider(p.value)}
                    data-testid={`provider-option-${p.value}`}
                    title={`${p.label} · ${p.desc}`}
                    className={cn(
                      "group relative flex h-9 min-w-0 items-center gap-1.5 rounded-lg border px-2 text-left transition-all duration-200 sm:gap-2 sm:px-2.5",
                      active
                        ? "border-cyan-400/55 bg-cyan-400/[0.08] shadow-[0_0_24px_-12px_rgba(34,211,238,0.9)]"
                        : "border-[rgba(148,178,255,0.13)] bg-[rgba(148,178,255,0.025)] hover:border-[rgba(148,178,255,0.3)]",
                    )}
                  >
                    <span
                      className="flex size-6 shrink-0 items-center justify-center rounded-md"
                      style={{ color: p.color, backgroundColor: `${p.color}1a`, boxShadow: `inset 0 0 0 1px ${p.color}33` }}
                    >
                      <Icon className="size-3.5" />
                    </span>
                    <span className={cn("min-w-0 flex-1 truncate text-xs font-medium leading-tight", active ? "text-cyan-50" : "text-slate-200")}>
                      {p.label}
                    </span>
                    {active && <Check className="size-3.5 shrink-0 text-cyan-300" />}
                  </button>
                );
              })}
            </div>
            <p className="flex min-w-0 items-center gap-1.5 text-[11px] text-slate-500">
              <Cloud className="size-3 shrink-0 text-slate-500" />
              <span className="min-w-0 flex-1 truncate">
                {preset.desc}
                {preset.endpointHint ? <span className="mono text-slate-500/90"> · 端点示例：{preset.endpointHint}</span> : null}
              </span>
            </p>
          </fieldset>

          {/* 连接名称 + 默认 Bucket */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="storage-name">
                连接名称 <span className="text-rose-400">*</span>
              </Label>
              <Input
                id="storage-name"
                ref={nameRef}
                value={form.name}
                onChange={(e) => update("name", e.target.value)}
                placeholder="例如：生产备份 R2 / 本地 MinIO"
                data-testid="input-storage-name"
                aria-invalid={Boolean(fieldErrors.name)}
                className={fieldErrors.name ? "border-rose-400/60" : ""}
                maxLength={60}
                autoComplete="off"
              />
              {fieldErrors.name && <p className="text-[11px] text-rose-300">{fieldErrors.name}</p>}
            </div>
            <div className="space-y-1">
              <Label htmlFor="storage-bucket">默认 Bucket</Label>
              <Input
                id="storage-bucket"
                value={form.bucket}
                onChange={(e) => update("bucket", e.target.value)}
                placeholder="例如：nebula-backups（稍后也可切换）"
                data-testid="input-storage-bucket"
                aria-invalid={Boolean(fieldErrors.bucket)}
                className={cn("mono", fieldErrors.bucket ? "border-rose-400/60" : "")}
                spellCheck={false}
                autoComplete="off"
              />
              {fieldErrors.bucket ? <p className="text-[11px] text-rose-300">{fieldErrors.bucket}</p> : null}
            </div>
          </div>

          {/* Endpoint */}
          <div className="space-y-1">
            <Label htmlFor="storage-endpoint">
              Endpoint {form.provider === "aws" ? <span className="text-slate-500">（可留空）</span> : <span className="text-rose-400">*</span>}
            </Label>
            <Input
              id="storage-endpoint"
              value={form.endpoint}
              onChange={(e) => update("endpoint", e.target.value)}
              placeholder={preset.endpointHint || "https://s3.us-east-1.amazonaws.com"}
              data-testid="input-storage-endpoint"
              aria-invalid={Boolean(fieldErrors.endpoint)}
              className={cn("mono", fieldErrors.endpoint ? "border-rose-400/60" : "")}
              spellCheck={false}
              autoComplete="off"
            />
            {fieldErrors.endpoint ? (
              <p className="text-[11px] text-rose-300">{fieldErrors.endpoint}</p>
            ) : (
              <p className="truncate text-[11px] text-slate-500">
                {form.provider === "aws"
                  ? `留空将按 Region 自动使用 https://s3.${form.region || "us-east-1"}.amazonaws.com`
                  : "S3 API 端点（可带端口），本地 MinIO 通常为 http://127.0.0.1:9000。"}
              </p>
            )}
          </div>

          {/* Region + Force Path Style */}
          <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="storage-region">
                Region <span className="text-rose-400">*</span>
              </Label>
              <Input
                id="storage-region"
                value={form.region}
                onChange={(e) => update("region", e.target.value)}
                placeholder={preset.defaultRegion}
                data-testid="input-storage-region"
                aria-invalid={Boolean(fieldErrors.region)}
                className={cn("mono", fieldErrors.region ? "border-rose-400/60" : "")}
                spellCheck={false}
                autoComplete="off"
              />
              {fieldErrors.region && <p className="text-[11px] text-rose-300">{fieldErrors.region}</p>}
            </div>
            <div className="space-y-1">
              <Label htmlFor="storage-path-style" className="text-slate-300">
                Force Path Style
              </Label>
              <div
                className="flex h-9 items-center justify-between gap-2 rounded-lg border border-[rgba(148,178,255,0.12)] bg-[rgba(148,178,255,0.03)] px-3"
                title="开启后以 endpoint/bucket/key 形式访问；MinIO 及多数自建 S3 兼容服务需要开启，AWS S3 / R2 通常关闭。"
              >
                <span className="min-w-0 flex-1 truncate text-xs text-slate-400">
                  {form.forcePathStyle ? "endpoint/bucket/key" : "bucket.endpoint"}
                </span>
                <Switch
                  id="storage-path-style"
                  checked={form.forcePathStyle}
                  onCheckedChange={(v) => update("forcePathStyle", v)}
                  data-testid="switch-storage-path-style"
                  className="shrink-0"
                  aria-label="Force Path Style"
                />
              </div>
            </div>
          </div>

          {/* 访问凭据 */}
          <fieldset className="m-0 min-w-0 space-y-2 border-0 p-0">
            <legend className="mb-0.5 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-cyan-300/80">
              <span className="h-px w-4 bg-cyan-400/50" />
              访问凭据
            </legend>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="storage-access-key">
                  Access Key ID <span className="text-rose-400">*</span>
                </Label>
                <Input
                  id="storage-access-key"
                  value={form.accessKeyId}
                  onChange={(e) => update("accessKeyId", e.target.value)}
                  placeholder="例如：AKIA... / S3RVER"
                  data-testid="input-storage-access-key"
                  aria-invalid={Boolean(fieldErrors.accessKeyId)}
                  className={cn("mono", fieldErrors.accessKeyId ? "border-rose-400/60" : "")}
                  spellCheck={false}
                  autoComplete="off"
                />
                {fieldErrors.accessKeyId && <p className="text-[11px] text-rose-300">{fieldErrors.accessKeyId}</p>}
              </div>
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="storage-secret-key">
                    Secret Access Key {!isEdit ? <span className="text-rose-400">*</span> : <span className="text-slate-500">（留空保持不变）</span>}
                  </Label>
                  {connection?.hasSecret && (
                    <Badge variant="success" className="gap-1 px-1.5 py-0 text-[10px]">
                      <ShieldCheck className="size-3" />
                      已保存密钥
                    </Badge>
                  )}
                </div>
                <div className="relative">
                  <KeyRound className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
                  <Input
                    id="storage-secret-key"
                    type={showSecret ? "text" : "password"}
                    value={form.secretAccessKey}
                    onChange={(e) => update("secretAccessKey", e.target.value)}
                    placeholder={isEdit ? "留空则保留已保存的 Secret Key" : "输入 Secret Access Key"}
                    data-testid="input-storage-secret-key"
                    aria-invalid={Boolean(fieldErrors.secretAccessKey)}
                    className={cn("mono pl-8 pr-9", fieldErrors.secretAccessKey ? "border-rose-400/60" : "")}
                    spellCheck={false}
                    autoComplete="new-password"
                  />
                  <button
                    type="button"
                    onClick={() => setShowSecret((v) => !v)}
                    aria-label={showSecret ? "隐藏密钥" : "显示密钥"}
                    title={showSecret ? "隐藏密钥" : "显示密钥"}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 transition-colors hover:bg-white/10 hover:text-slate-200"
                  >
                    {showSecret ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                  </button>
                </div>
                {fieldErrors.secretAccessKey ? (
                  <p className="text-[11px] text-rose-300">{fieldErrors.secretAccessKey}</p>
                ) : (
                  <p className="truncate text-[11px] text-slate-500" title="密钥仅保存在服务端（AES-256-GCM 加密），接口永不回传明文。">
                    密钥仅在服务端 AES-256-GCM 加密存储，永不回传明文。
                  </p>
                )}
              </div>
            </div>
          </fieldset>

          {/* 高级选项 */}
          <div className="rounded-lg border border-[rgba(148,178,255,0.1)] bg-[rgba(148,178,255,0.02)]">
            <button
              type="button"
              onClick={() => setAdvancedOpen((v) => !v)}
              aria-expanded={advancedOpen}
              aria-controls="storage-advanced-fields"
              data-testid="btn-storage-advanced"
              className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-xs font-medium text-slate-300 transition-colors hover:bg-white/[0.03] hover:text-slate-100"
            >
              <span className="flex items-center gap-2">
                <ChevronDown className={cn("size-3.5 text-slate-500 transition-transform duration-200", advancedOpen && "rotate-180")} />
                更多选项
                <span className="text-[11px] font-normal text-slate-500">默认前缀 · 标识颜色 · 备注</span>
              </span>
              {!advancedOpen && (form.prefix || form.notes) ? (
                <span className="truncate text-[11px] font-normal text-cyan-300/80">已填写</span>
              ) : null}
            </button>
            {advancedOpen && (
              <div id="storage-advanced-fields" className="space-y-3 border-t border-[rgba(148,178,255,0.08)] px-3 pb-3 pt-3">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="storage-prefix">默认前缀</Label>
                    <div className="relative">
                      <FolderTree className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
                      <Input
                        id="storage-prefix"
                        value={form.prefix}
                        onChange={(e) => update("prefix", e.target.value)}
                        placeholder="例如：backups/nebula（可留空）"
                        data-testid="input-storage-prefix"
                        aria-invalid={Boolean(fieldErrors.prefix)}
                        className={cn("mono pl-8", fieldErrors.prefix ? "border-rose-400/60" : "")}
                        spellCheck={false}
                        autoComplete="off"
                      />
                    </div>
                    {fieldErrors.prefix ? (
                      <p className="text-[11px] text-rose-300">{fieldErrors.prefix}</p>
                    ) : (
                      <p className="truncate text-[11px] text-slate-500">打开连接时默认定位到此前缀，并作为传输 / 备份的默认目标前缀。</p>
                    )}
                  </div>
                  <div className="space-y-1">
                    <Label>标识颜色</Label>
                    <div className="flex h-9 flex-wrap items-center gap-2" role="radiogroup" aria-label="标识颜色">
                      {HOST_COLORS.map((c) => (
                        <button
                          key={c.value}
                          type="button"
                          role="radio"
                          aria-checked={form.color === c.value}
                          aria-label={c.name}
                          title={c.name}
                          onClick={() => update("color", c.value)}
                          data-testid={`storage-color-${c.value.replace("#", "")}`}
                          className={cn(
                            "relative size-5 rounded-full transition-transform hover:scale-110",
                            form.color === c.value ? "ring-2 ring-white/80 ring-offset-2 ring-offset-[#0c1326]" : "opacity-80 hover:opacity-100",
                          )}
                          style={{ backgroundColor: c.value, boxShadow: `0 0 12px -2px ${c.value}` }}
                        >
                          {form.color === c.value && <Check className="absolute inset-0 m-auto size-2.5 text-black/80" strokeWidth={3} />}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="storage-notes">备注</Label>
                  <Textarea
                    id="storage-notes"
                    value={form.notes}
                    onChange={(e) => update("notes", e.target.value)}
                    placeholder="可选：用途、账号说明、注意事项…"
                    data-testid="input-storage-notes"
                    maxLength={500}
                    className="min-h-[52px]"
                  />
                </div>
              </div>
            )}
          </div>
        </DialogBody>

        {/* 测试状态（固定于按钮栏上方，不随主体滚动） */}
        {(testing || (testResult && !testing)) && (
          <div className="shrink-0 px-5 pb-2">
            {testing && (
              <div className="flex items-center gap-2.5 rounded-lg border border-cyan-400/25 bg-cyan-400/[0.06] px-3 py-2 text-xs text-cyan-100" data-testid="storage-test-loading">
                <Loader2 className="size-4 animate-spin text-cyan-300" />
                正在测试连接（HeadBucket / ListBuckets）…
              </div>
            )}
            {testResult && !testing && (
              <div
                className={cn(
                  "flex items-start gap-2.5 rounded-lg border px-3 py-2 text-xs animate-fade-in",
                  testResult.ok ? "border-emerald-400/30 bg-emerald-500/[0.08] text-emerald-100" : "border-rose-400/30 bg-rose-500/[0.08] text-rose-100",
                )}
                role="status"
                data-testid="storage-test-result"
                data-ok={testResult.ok ? "true" : "false"}
              >
                {testResult.ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-300" /> : <AlertCircle className="mt-0.5 size-4 shrink-0 text-rose-300" />}
                <div className="min-w-0 flex-1">
                  {testResult.ok ? (
                    <>
                      <div className="font-medium">
                        连接成功 · 延迟 <span className="mono">{testResult.latencyMs} ms</span>
                        {testResult.buckets && testResult.buckets.length > 0 ? ` · 可见 ${testResult.buckets.length} 个 Bucket` : ""}
                      </div>
                      {testResult.buckets && testResult.buckets.length > 0 ? (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {testResult.buckets.slice(0, 8).map((b) => (
                            <span key={b} className="mono rounded-md border border-emerald-400/20 bg-black/20 px-1.5 py-0.5 text-[10.5px] text-emerald-200">
                              {b}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <div className="break-words font-medium">{testResult.error || "连接失败"}</div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* 底部按钮（固定） */}
        <div className="flex shrink-0 flex-col-reverse gap-2 border-t border-[rgba(148,178,255,0.1)] bg-[#070c1a]/60 px-5 py-3 backdrop-blur sm:flex-row sm:items-center sm:justify-between">
          <Button
            type="button"
            variant="secondary"
            onClick={handleTest}
            disabled={testing || saving}
            data-testid="btn-test-storage"
            className="gap-1.5"
          >
            {testing ? <Loader2 className="size-3.5 animate-spin" /> : <PlugZap className="size-3.5 text-cyan-300" />}
            {testing ? "测试中…" : "测试连接"}
          </Button>
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving || testing} data-testid="btn-cancel-storage">
              取消
            </Button>
            <Button type="button" onClick={() => void handleSubmit()} disabled={saving || testing} data-testid="btn-save-storage" className="gap-1.5">
              {saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
              {saving ? "保存中…" : isEdit ? "保存修改" : "保存连接"}
            </Button>
          </div>
        </div>
      </form>
    </DialogPanel>
  );
}
