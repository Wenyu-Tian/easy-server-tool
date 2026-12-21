"use client";

import * as React from "react";
import { AlertCircle, Check, Eye, EyeOff, FolderPlus, KeyRound, Loader2, Lock, Save, Server, ShieldCheck, Terminal, Zap } from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { HostKeyPanel } from "@/components/hosts/HostKeyPanel";
import { api, errorMessage } from "@/lib/api";
import { HOST_COLORS, cn } from "@/lib/utils";
import type { AuthType, HostInput, HostPublic, HostTestResult } from "@/lib/types";

export interface HostDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 传入则为编辑模式 */
  host: HostPublic | null;
  groups: string[];
  onSaved: (host: HostPublic, mode: "create" | "edit") => void;
  /** 编辑模式下主机密钥指纹状态变化时回传最新主机对象（用于刷新列表徽标） */
  onHostUpdated?: (host: HostPublic) => void;
  /** 内部使用：由外层壳在关闭过渡期间保留，避免误判 */
  saving?: boolean;
}

interface FormState {
  name: string;
  host: string;
  port: string;
  username: string;
  authType: AuthType;
  password: string;
  privateKey: string;
  passphrase: string;
  group: string;
  color: string;
  notes: string;
}

const EMPTY_FORM: FormState = {
  name: "",
  host: "",
  port: "22",
  username: "root",
  authType: "password",
  password: "",
  privateKey: "",
  passphrase: "",
  group: "未分组",
  color: HOST_COLORS[0].value,
  notes: "",
};

function formFromHost(host: HostPublic | null): FormState {
  if (!host) return { ...EMPTY_FORM };
  return {
    name: host.name,
    host: host.host,
    port: String(host.port),
    username: host.username,
    authType: host.authType,
    password: "",
    privateKey: "",
    passphrase: "",
    group: host.group || "未分组",
    color: host.color || HOST_COLORS[0].value,
    notes: host.notes || "",
  };
}

export function HostDialog(props: HostDialogProps) {
  const { open, host } = props;
  // 每次打开（或切换编辑目标）都重新挂载表单，天然重置所有状态
  const formKey = open ? `${host?.id || "new"}:${host?.updatedAt || ""}` : "closed";
  return (
    <Dialog open={open} onOpenChange={(next) => (!props.saving ? props.onOpenChange(next) : undefined)}>
      {open ? <HostDialogBody key={formKey} {...props} /> : null}
    </Dialog>
  );
}

function HostDialogBody({ onOpenChange, host, groups, onSaved, onHostUpdated }: HostDialogProps) {
  const isEdit = Boolean(host);
  const [form, setForm] = React.useState<FormState>(() => formFromHost(host));
  const [keepSecret, setKeepSecret] = React.useState(true);
  const [showPassword, setShowPassword] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({});
  const [saving, setSaving] = React.useState(false);
  /** 测试连接（新建模式：测试当前表单但不保存；编辑模式：用表单当前值做草稿测试） */
  const [testing, setTesting] = React.useState(false);
  const [testResult, setTestResult] = React.useState<HostTestResult | null>(null);
  const nameRef = React.useRef<HTMLInputElement | null>(null);

  // 挂载后自动聚焦名称输入框
  React.useEffect(() => {
    const t = window.setTimeout(() => {
      nameRef.current?.focus();
    }, 60);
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

  const validate = (): boolean => {
    const fe: Record<string, string> = {};
    if (!form.name.trim()) fe.name = "请输入主机名称";
    else if (form.name.trim().length > 60) fe.name = "名称不能超过 60 个字符";
    if (!form.host.trim()) fe.host = "请输入主机地址（IP 或域名）";
    else if (/\s/.test(form.host.trim())) fe.host = "主机地址不能包含空格";
    const portNum = Number(form.port);
    if (!/^\d+$/.test(form.port.trim()) || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      fe.port = "端口需为 1–65535 的整数";
    }
    if (!form.username.trim()) fe.username = "请输入登录用户名";
    else if (/\s/.test(form.username.trim())) fe.username = "用户名不能包含空格";
    const secretKept = isEdit && keepSecret && (host?.authType === form.authType);
    if (form.authType === "password" && !form.password && !secretKept) fe.password = "请输入登录密码";
    if (form.authType === "privateKey" && !form.privateKey.trim() && !secretKept) fe.privateKey = "请粘贴私钥内容";
    if (form.authType === "privateKey" && form.privateKey.trim() && !/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(form.privateKey)) {
      fe.privateKey = "私钥格式看起来不正确（应以 -----BEGIN ... PRIVATE KEY----- 开头）";
    }
    setFieldErrors(fe);
    if (Object.keys(fe).length > 0) {
      setError("请检查表单中标红的字段");
      return false;
    }
    return true;
  };

  /** 构建草稿测试请求体：与表单一致；编辑且保持原凭据时留空密钥，由后端回退到已保存的凭据 */
  const buildDraftPayload = (): Record<string, unknown> => {
    const payload: Record<string, unknown> = {
      name: form.name.trim() || "draft",
      host: form.host.trim(),
      port: Number(form.port),
      username: form.username.trim(),
      authType: form.authType,
      keepSecret: Boolean(secretKept),
    };
    if (form.authType === "password") {
      if (form.password) payload.password = form.password;
    } else {
      if (form.privateKey.trim()) payload.privateKey = form.privateKey;
      if (form.passphrase) payload.passphrase = form.passphrase;
    }
    if (isEdit && host) payload.hostId = host.id;
    return payload;
  };

  /** 仅校验连接相关字段（测试连接时不要求主机名称等其它字段） */
  const validateForTest = (): boolean => {
    const fe: Record<string, string> = {};
    if (!form.host.trim()) fe.host = "请输入主机地址（IP 或域名）";
    else if (/\s/.test(form.host.trim())) fe.host = "主机地址不能包含空格";
    const portNum = Number(form.port);
    if (!/^\d+$/.test(form.port.trim()) || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      fe.port = "端口需为 1–65535 的整数";
    }
    if (!form.username.trim()) fe.username = "请输入登录用户名";
    else if (/\s/.test(form.username.trim())) fe.username = "用户名不能包含空格";
    if (form.authType === "password" && !form.password && !secretKept) fe.password = "请输入登录密码";
    if (form.authType === "privateKey" && !form.privateKey.trim() && !secretKept) fe.privateKey = "请粘贴私钥内容";
    if (form.authType === "privateKey" && form.privateKey.trim() && !/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(form.privateKey)) {
      fe.privateKey = "私钥格式看起来不正确（应以 -----BEGIN ... PRIVATE KEY----- 开头）";
    }
    setFieldErrors(fe);
    if (Object.keys(fe).length > 0) {
      setError("请检查表单中标红的字段");
      return false;
    }
    return true;
  };

  const handleTestConnection = async () => {
    if (testing || saving) return;
    if (!validateForTest()) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api<HostTestResult>("/api/hosts/test-draft", { method: "POST", body: JSON.stringify(buildDraftPayload()) });
      setTestResult(res);
      if (res.ok) {
        toast.success("测试连接成功", {
          description: `延迟 ${res.latencyMs ?? 0} ms${res.serverInfo ? ` · ${res.serverInfo}` : ""}`,
        });
      } else if (res.hostKeyMismatch) {
        toast.error("主机密钥指纹不匹配！可能存在中间人攻击", { description: res.error, duration: 10000 });
      } else {
        toast.error("测试连接失败", { description: res.error || "未知错误", duration: 6000 });
      }
    } catch (err) {
      const msg = errorMessage(err);
      setTestResult({ ok: false, error: msg });
      toast.error("测试连接失败", { description: msg });
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (saving) return;
    if (!validate()) return;
    const payload: HostInput = {
      name: form.name.trim(),
      host: form.host.trim(),
      port: Number(form.port),
      username: form.username.trim(),
      authType: form.authType,
      group: form.group.trim() || "未分组",
      color: form.color,
      notes: form.notes.trim(),
    };
    const secretKept = isEdit && keepSecret && host?.authType === form.authType;
    if (form.authType === "password") {
      if (form.password) payload.password = form.password;
    } else {
      if (form.privateKey.trim()) payload.privateKey = form.privateKey;
      if (form.passphrase) payload.passphrase = form.passphrase;
    }
    if (isEdit) {
      payload.keepSecret = Boolean(secretKept);
    }
    setSaving(true);
    setError(null);
    try {
      const res = isEdit
        ? await api<{ host: HostPublic }>(`/api/hosts/${host!.id}`, { method: "PATCH", body: JSON.stringify(payload) })
        : await api<{ host: HostPublic }>("/api/hosts", { method: "POST", body: JSON.stringify(payload) });
      onSaved(res.host, isEdit ? "edit" : "create");
      toast.success(isEdit ? `主机「${res.host.name}」已更新` : `主机「${res.host.name}」已添加`, {
        description: isEdit ? "配置已安全保存" : "凭据已使用 AES-256-GCM 加密存储",
      });
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const secretKept = isEdit && keepSecret && host?.authType === form.authType;

  return (
      <DialogPanel className="max-w-xl" data-testid="host-dialog" onOpenAutoFocus={(e) => e.preventDefault()}>
        {/* 头部 */}
        <div className="relative flex shrink-0 items-center gap-3 border-b border-[rgba(148,178,255,0.1)] px-5 pb-3 pt-4">
          <div className="icon-tile size-9 shrink-0 rounded-xl text-cyan-300" style={{ boxShadow: `0 0 22px -8px ${form.color}` }}>
            {isEdit ? <Server className="size-4" /> : <Terminal className="size-4" />}
          </div>
          <DialogHeader className="min-w-0 flex-1">
            <DialogTitle className="text-base">{isEdit ? "编辑 SSH 主机" : "添加 SSH 主机"}</DialogTitle>
            <DialogDescription className="truncate text-xs">
              {isEdit ? "修改连接信息；不填写密钥字段时将保留已加密保存的凭据。" : "录入一台可通过 SSH 访问的服务器，凭据将在服务端加密存储。"}
            </DialogDescription>
          </DialogHeader>
          <div className="mr-6 hidden shrink-0 items-center gap-1.5 rounded-full border border-emerald-400/25 bg-emerald-400/10 px-2.5 py-1 text-[11px] text-emerald-300 sm:flex">
            <Lock className="size-3" />
            加密存储
          </div>
        </div>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col" noValidate>
          <DialogBody className="space-y-3.5 px-5 py-3.5">
          {/* 错误提示 */}
          {error && (
            <div
              className="flex items-start gap-2.5 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200 animate-fade-in"
              role="alert"
              data-testid="host-form-error"
            >
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* 测试连接结果 */}
          {testResult && (
            <div
              className={cn(
                "flex items-start gap-2.5 rounded-lg border px-3 py-2 text-xs animate-fade-in",
                testResult.ok
                  ? "border-emerald-400/30 bg-emerald-500/10 text-emerald-200"
                  : "border-rose-400/30 bg-rose-500/10 text-rose-200",
              )}
              role="status"
              data-testid="host-test-result"
              data-test-ok={testResult.ok ? "true" : "false"}
            >
              {testResult.ok ? <Check className="mt-0.5 size-3.5 shrink-0" /> : <AlertCircle className="mt-0.5 size-3.5 shrink-0" />}
              <span className="min-w-0 flex-1">
                {testResult.ok
                  ? `连接成功 · 延迟 ${testResult.latencyMs ?? 0} ms${testResult.serverInfo ? ` · ${testResult.serverInfo}` : ""}`
                  : testResult.hostKeyMismatch
                    ? `主机密钥指纹不匹配：${testResult.error || ""}`
                    : `连接失败：${testResult.error || "未知错误"}`}
              </span>
            </div>
          )}

          {/* 基本信息 */}
          <fieldset className="m-0 min-w-0 space-y-2.5 border-0 p-0">
            <legend className="mb-0.5 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-cyan-300/80">
              <span className="h-px w-4 bg-cyan-400/50" />
              连接信息
            </legend>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="host-name">
                  主机名称 <span className="text-rose-400">*</span>
                </Label>
                <Input
                  id="host-name"
                  ref={nameRef}
                  value={form.name}
                  onChange={(e) => update("name", e.target.value)}
                  placeholder="例如：生产环境 Web-01"
                  data-testid="input-host-name"
                  aria-invalid={Boolean(fieldErrors.name)}
                  className={fieldErrors.name ? "border-rose-400/60" : ""}
                  maxLength={60}
                  autoComplete="off"
                />
                {fieldErrors.name && <p className="text-[11px] text-rose-300">{fieldErrors.name}</p>}
              </div>
              <div className="space-y-1">
                <Label htmlFor="host-group">分组 / 标签</Label>
                <Input
                  id="host-group"
                  value={form.group}
                  onChange={(e) => update("group", e.target.value)}
                  placeholder="例如：生产环境"
                  list="nebula-host-groups"
                  data-testid="input-host-group"
                  maxLength={30}
                  autoComplete="off"
                />
                <datalist id="nebula-host-groups">
                  {groups.map((g) => (
                    <option key={g} value={g} />
                  ))}
                </datalist>
                {groups.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1">
                    {groups.slice(0, 5).map((g) => (
                      <button
                        key={g}
                        type="button"
                        onClick={() => update("group", g)}
                        className={cn(
                          "rounded-full border px-2 py-0.5 text-[10.5px] transition-colors",
                          form.group === g
                            ? "border-cyan-400/50 bg-cyan-400/15 text-cyan-200"
                            : "border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.05)] text-slate-400 hover:border-cyan-400/40 hover:text-cyan-200",
                        )}
                      >
                        {g}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_7.5rem]">
              <div className="space-y-1">
                <Label htmlFor="host-address">
                  主机地址 <span className="text-rose-400">*</span>
                </Label>
                <Input
                  id="host-address"
                  value={form.host}
                  onChange={(e) => update("host", e.target.value)}
                  placeholder="例如：192.168.1.10 或 server.example.com"
                  data-testid="input-host-address"
                  aria-invalid={Boolean(fieldErrors.host)}
                  className={cn("mono", fieldErrors.host ? "border-rose-400/60" : "")}
                  autoComplete="off"
                  spellCheck={false}
                />
                {fieldErrors.host && <p className="text-[11px] text-rose-300">{fieldErrors.host}</p>}
              </div>
              <div className="space-y-1">
                <Label htmlFor="host-port">
                  SSH 端口 <span className="text-rose-400">*</span>
                </Label>
                <Input
                  id="host-port"
                  value={form.port}
                  onChange={(e) => update("port", e.target.value.replace(/[^\d]/g, "").slice(0, 5))}
                  placeholder="22"
                  inputMode="numeric"
                  data-testid="input-host-port"
                  aria-invalid={Boolean(fieldErrors.port)}
                  className={cn("mono", fieldErrors.port ? "border-rose-400/60" : "")}
                  autoComplete="off"
                />
                {fieldErrors.port && <p className="text-[11px] text-rose-300">{fieldErrors.port}</p>}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="host-username">
                  登录用户名 <span className="text-rose-400">*</span>
                </Label>
                <Input
                  id="host-username"
                  value={form.username}
                  onChange={(e) => update("username", e.target.value)}
                  placeholder="root / ubuntu"
                  data-testid="input-host-username"
                  aria-invalid={Boolean(fieldErrors.username)}
                  className={cn("mono", fieldErrors.username ? "border-rose-400/60" : "")}
                  autoComplete="off"
                  spellCheck={false}
                />
                {fieldErrors.username && <p className="text-[11px] text-rose-300">{fieldErrors.username}</p>}
              </div>
              <div className="space-y-1">
                <Label>身份认证</Label>
                <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="认证方式">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={form.authType === "password"}
                    onClick={() => update("authType", "password")}
                    data-testid="btn-auth-password"
                    className={cn(
                      "group flex h-9 items-center justify-center gap-1.5 rounded-lg border px-2 text-left text-xs transition-all duration-200",
                      form.authType === "password"
                        ? "border-cyan-400/60 bg-cyan-400/10 text-cyan-100 shadow-[0_0_24px_-10px_rgba(34,211,238,0.8)]"
                        : "border-[rgba(148,178,255,0.14)] bg-[rgba(148,178,255,0.03)] text-slate-300 hover:border-[rgba(148,178,255,0.3)]",
                    )}
                  >
                    <Lock className={cn("size-3.5 shrink-0", form.authType === "password" ? "text-cyan-300" : "text-slate-400")} />
                    <span className="truncate font-medium">密码认证</span>
                    {form.authType === "password" && <Check className="size-3.5 shrink-0 text-cyan-300" />}
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={form.authType === "privateKey"}
                    onClick={() => update("authType", "privateKey")}
                    data-testid="btn-auth-privateKey"
                    className={cn(
                      "group flex h-9 items-center justify-center gap-1.5 rounded-lg border px-2 text-left text-xs transition-all duration-200",
                      form.authType === "privateKey"
                        ? "border-violet-400/60 bg-violet-400/10 text-violet-100 shadow-[0_0_24px_-10px_rgba(167,139,250,0.8)]"
                        : "border-[rgba(148,178,255,0.14)] bg-[rgba(148,178,255,0.03)] text-slate-300 hover:border-[rgba(148,178,255,0.3)]",
                    )}
                  >
                    <KeyRound className={cn("size-3.5 shrink-0", form.authType === "privateKey" ? "text-violet-300" : "text-slate-400")} />
                    <span className="truncate font-medium">私钥认证</span>
                    {form.authType === "privateKey" && <Check className="size-3.5 shrink-0 text-violet-300" />}
                  </button>
                </div>
              </div>
            </div>

            {isEdit && host?.authType === form.authType && (host.hasPassword || host.hasKey) && (
              <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-emerald-400/20 bg-emerald-400/[0.06] px-3 py-2">
                <span className="flex items-center gap-2 text-xs text-slate-200">
                  <ShieldCheck className="size-4 shrink-0 text-emerald-300" />
                  <span>
                    保留已保存的{form.authType === "password" ? "密码" : "私钥"}
                    <span className="ml-1.5 text-[11px] text-slate-400">（留空则继续使用现有加密凭据）</span>
                  </span>
                </span>
                <input
                  type="checkbox"
                  checked={keepSecret}
                  onChange={(e) => {
                    setKeepSecret(e.target.checked);
                    if (e.target.checked) setForm((f) => ({ ...f, password: "", privateKey: "", passphrase: "" }));
                  }}
                  data-testid="input-host-keep-secret"
                  className="size-4 accent-cyan-400"
                />
              </label>
            )}

            {form.authType === "password" ? (
              <div className="space-y-1">
                <Label htmlFor="host-password">
                  登录密码 {secretKept && <span className="ml-1 font-normal text-emerald-300">（已保存，留空保持不变）</span>}
                </Label>
                <div className="relative">
                  <Input
                    id="host-password"
                    type={showPassword ? "text" : "password"}
                    value={form.password}
                    onChange={(e) => {
                      update("password", e.target.value);
                      if (e.target.value) setKeepSecret(false);
                    }}
                    placeholder={secretKept ? "••••••••（留空保持不变）" : "输入 SSH 登录密码"}
                    data-testid="input-host-password"
                    aria-invalid={Boolean(fieldErrors.password)}
                    className={cn("mono pr-10", fieldErrors.password ? "border-rose-400/60" : "")}
                    autoComplete="new-password"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-slate-400 transition-colors hover:bg-white/10 hover:text-slate-100"
                    aria-label={showPassword ? "隐藏密码" : "显示密码"}
                    tabIndex={-1}
                  >
                    {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                  </button>
                </div>
                {fieldErrors.password && <p className="text-[11px] text-rose-300">{fieldErrors.password}</p>}
              </div>
            ) : (
              <>
                <div className="space-y-1">
                  <Label htmlFor="host-private-key">
                    私钥内容 {secretKept && <span className="ml-1 font-normal text-emerald-300">（已保存，留空保持不变）</span>}
                  </Label>
                  <Textarea
                    id="host-private-key"
                    value={form.privateKey}
                    onChange={(e) => {
                      update("privateKey", e.target.value);
                      if (e.target.value) setKeepSecret(false);
                    }}
                    placeholder={
                      secretKept
                        ? "••••••••（已保存私钥，留空保持不变）"
                        : "-----BEGIN OPENSSH PRIVATE KEY-----\n粘贴私钥内容（支持 RSA / ED25519 / ECDSA）\n-----END OPENSSH PRIVATE KEY-----"
                    }
                    data-testid="input-host-private-key"
                    aria-invalid={Boolean(fieldErrors.privateKey)}
                    className={cn("mono min-h-[84px] resize-y text-xs leading-relaxed", fieldErrors.privateKey ? "border-rose-400/60" : "")}
                    spellCheck={false}
                    autoComplete="off"
                  />
                  {fieldErrors.privateKey ? (
                    <p className="text-[11px] text-rose-300">{fieldErrors.privateKey}</p>
                  ) : (
                    <p className="text-[11px] text-slate-500">私钥仅保存在服务端并加密，浏览器不会再次读取到明文。</p>
                  )}
                </div>
                <div className="space-y-1">
                  <Label htmlFor="host-passphrase">私钥密码 Passphrase（可选）</Label>
                  <Input
                    id="host-passphrase"
                    type="password"
                    value={form.passphrase}
                    onChange={(e) => update("passphrase", e.target.value)}
                    placeholder={secretKept && host?.hasPassphrase ? "••••••••（已保存，留空保持不变）" : "私钥未加密时留空"}
                    data-testid="input-host-passphrase"
                    className="mono"
                    autoComplete="new-password"
                  />
                </div>
              </>
            )}
          </fieldset>

          {/* 主机密钥指纹（TOFU）— 仅编辑模式 */}
          {isEdit && host && (
            <HostKeyPanel
              host={host}
              onHostUpdated={(next) => {
                onHostUpdated?.(next);
              }}
              onTest={async () => {
                if (!validateForTest()) return null;
                setTesting(true);
                try {
                  const res = await api<HostTestResult>("/api/hosts/test-draft", { method: "POST", body: JSON.stringify(buildDraftPayload()) });
                  setTestResult(res);
                  // HostKeyPanel 的测试走草稿接口，不会更新父组件里的主机列表；把最新指纹状态回传给外壳刷新侧栏徽标（不匹配/待批准等）。
                  if (res.host) onHostUpdated?.(res.host);
                  return res;
                } catch (err) {
                  const msg = errorMessage(err);
                  const res: HostTestResult = { ok: false, error: msg };
                  setTestResult(res);
                  return res;
                } finally {
                  setTesting(false);
                }
              }}
            />
          )}

          {/* 标记与备注 */}
          <fieldset className="m-0 min-w-0 space-y-2 border-0 p-0">
            <legend className="mb-0.5 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-slate-400">
              <span className="h-px w-4 bg-slate-500/50" />
              标记与备注
            </legend>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-[auto_1fr]">
              <div className="space-y-1">
                <Label>标识颜色</Label>
                <div className="flex h-9 flex-wrap items-center gap-1.5">
                  {HOST_COLORS.map((c) => (
                    <button
                      key={c.value}
                      type="button"
                      title={c.name}
                      aria-label={c.name}
                      aria-pressed={form.color === c.value}
                      onClick={() => update("color", c.value)}
                      data-testid={`host-color-${c.value.replace("#", "")}`}
                      className={cn(
                        "relative size-5 rounded-full border-2 transition-transform duration-150 hover:scale-110",
                        form.color === c.value ? "border-white" : "border-transparent",
                      )}
                      style={{ backgroundColor: c.value, boxShadow: `0 0 14px -2px ${c.value}` }}
                    >
                      {form.color === c.value && <Check className="absolute inset-0 m-auto size-3 text-[#05070f]" strokeWidth={3} />}
                    </button>
                  ))}
                  <span className="ml-1 inline-flex items-center gap-1.5 rounded-md border border-[rgba(148,178,255,0.14)] bg-[rgba(7,12,26,0.6)] px-2 py-1 text-[11px]">
                    <span className="size-1.5 rounded-full" style={{ backgroundColor: form.color, boxShadow: `0 0 8px ${form.color}` }} />
                    <span className="max-w-[88px] truncate text-slate-200">{form.name.trim() || "主机名称"}</span>
                  </span>
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="host-notes">备注（可选）</Label>
                <Textarea
                  id="host-notes"
                  value={form.notes}
                  onChange={(e) => update("notes", e.target.value)}
                  placeholder="例如：部署环境、用途、负责人等"
                  data-testid="input-host-notes"
                  className="min-h-[52px] resize-y text-xs"
                  maxLength={500}
                />
              </div>
            </div>
          </fieldset>

          </DialogBody>

          <DialogFooter className="mt-0 flex shrink-0 flex-row flex-wrap items-center gap-2 border-t border-[rgba(148,178,255,0.1)] bg-[#070c1a]/60 px-4 py-3 backdrop-blur sm:flex-nowrap sm:justify-between sm:px-5">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void handleTestConnection()}
              disabled={saving || testing}
              data-testid="btn-test-host"
              title="使用当前填写的参数测试 SSH 连通性（不会保存主机）"
              className="gap-1.5 sm:h-9 sm:px-4"
            >
              {testing ? <Loader2 className="size-4 animate-spin" /> : <Zap className="size-4" />}
              {testing ? "测试中…" : "测试连接"}
            </Button>
            <div className="ml-auto flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={saving} data-testid="btn-cancel-host" className="sm:h-9 sm:px-4">
              取消
            </Button>
            <Button type="submit" size="sm" disabled={saving} data-testid="btn-save-host" data-testing={isEdit ? "edit" : "create"} className="sm:h-9 sm:px-4">
              {saving ? <Loader2 className="size-4 animate-spin" /> : isEdit ? <Save className="size-4" /> : <FolderPlus className="size-4" />}
              {saving ? "保存中…" : isEdit ? "保存修改" : "保存主机"}
            </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogPanel>
  );
}
