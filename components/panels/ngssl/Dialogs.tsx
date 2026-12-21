"use client";

import * as React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  FileKey2,
  Loader2,
  Lock,
  ShieldAlert,
  Upload,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  certTypeLabel,
  errMsg,
  formatDate,
  formatDateTime,
  type CertSummary,
  type IssueResult,
  type OverviewSite,
  type RemoveResult,
  type SslApiError,
  sslApi,
} from "./types";

/* ------------------------------ 公共小部件 ------------------------------ */

function ErrorBox({ testId, message, details }: { testId: string; message: string; details?: string }) {
  return (
    <div
      data-testid={testId}
      role="alert"
      className="rounded-xl border border-rose-400/30 bg-rose-500/[0.08] px-3 py-2.5 text-xs text-rose-200"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-rose-300" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="break-words font-medium text-rose-100">{message}</div>
          {details ? (
            <details className="group">
              <summary className="cursor-pointer select-none text-[11px] text-rose-300/90 hover:text-rose-200">展开错误详情</summary>
              <pre className="mono scrollbar-thin mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-black/40 p-2 text-[10.5px] leading-relaxed text-rose-100/85">
                {details}
              </pre>
            </details>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function parseErr(e: unknown): { message: string; details?: string } {
  const err = e as SslApiError;
  return { message: errMsg(e), details: err?.details };
}

/* ------------------------------ 签发对话框 ------------------------------ */

export interface IssueDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  sites: OverviewSite[];
  initialSite?: OverviewSite | null;
  onSuccess: (res: IssueResult, siteName: string) => void;
}

export function IssueDialog({ open, onOpenChange, hostId, sites, initialSite, onSuccess }: IssueDialogProps) {
  const [siteKey, setSiteKey] = React.useState("");
  const [method, setMethod] = React.useState<"self-signed" | "webroot">("self-signed");
  const [domainsText, setDomainsText] = React.useState("");
  const [email, setEmail] = React.useState("");
  const [webroot, setWebroot] = React.useState("/var/www/html");
  const [staging, setStaging] = React.useState(false);
  const [agree, setAgree] = React.useState(false);
  const [forceHttps, setForceHttps] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<{ message: string; details?: string } | null>(null);

  const selectable = React.useMemo(() => sites.filter((s) => !s.truncated), [sites]);
  const selected = selectable.find((s) => `${s.scope}:${s.name}` === siteKey) || null;

  // 打开时初始化
  React.useEffect(() => {
    if (!open) return;
    const init = initialSite || selectable[0] || null;
    if (init) {
      setSiteKey(`${init.scope}:${init.name}`);
      setDomainsText((init.domains || []).filter((d) => d !== "_").join(", "));
      setWebroot(init.webroot || "/var/www/html");
      setForceHttps(Boolean(init.ssl?.forceHttps));
      setMethod(init.ssl?.type === "letsencrypt" ? "webroot" : "self-signed");
    } else {
      setSiteKey("");
      setDomainsText("");
      setForceHttps(false);
    }
    setError(null);
    setSubmitting(false);
    setStaging(false);
    setAgree(false);
  }, [open, initialSite, selectable]);

  const handleSiteChange = (key: string) => {
    setSiteKey(key);
    const s = selectable.find((x) => `${x.scope}:${x.name}` === key);
    if (s) {
      setDomainsText((s.domains || []).filter((d) => d !== "_").join(", "));
      setWebroot(s.webroot || "/var/www/html");
      setForceHttps(Boolean(s.ssl?.forceHttps));
    }
  };

  const parsedDomains = React.useMemo(
    () =>
      domainsText
        .split(/[\s,;]+/)
        .map((d) => d.trim())
        .filter(Boolean),
    [domainsText],
  );

  const submit = async () => {
    if (submitting) return;
    setError(null);
    if (!selected) {
      setError({ message: "请选择要签发证书的站点" });
      return;
    }
    if (parsedDomains.length === 0) {
      setError({ message: "请至少填写一个域名" });
      return;
    }
    if (method === "webroot" && !agree) {
      setError({ message: "请先勾选同意 Let's Encrypt 服务条款" });
      return;
    }
    setSubmitting(true);
    try {
      const body: Record<string, unknown> = {
        hostId,
        name: selected.name,
        scope: selected.scope,
        domains: parsedDomains,
        method,
        forceHttps,
      };
      if (method === "webroot") {
        body.email = email.trim();
        body.webroot = webroot.trim() || "/var/www/html";
        body.staging = staging;
        body.agreeTos = agree;
      }
      const res = await sslApi<IssueResult>("/issue", { method: "POST", body: JSON.stringify(body) });
      onSuccess(res, selected.name);
      onOpenChange(false);
    } catch (e) {
      setError(parseErr(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !submitting && onOpenChange(o)}>
      <DialogPanel className="max-w-xl" data-testid="ssl-issue-dialog">
        <DialogHeader className="border-b border-white/[0.06] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <span className="flex size-9 items-center justify-center rounded-xl bg-emerald-400/15 text-emerald-300 ring-1 ring-inset ring-emerald-400/30">
              <Lock className="size-4" />
            </span>
            <div>
              <DialogTitle>签发 / 重新签发证书</DialogTitle>
              <DialogDescription className="mt-0.5 text-xs">为 Nginx 站点申请 Let's Encrypt 证书或生成自签证书</DialogDescription>
            </div>
          </div>
        </DialogHeader>
        <DialogBody className="space-y-4 px-5 py-4">
          <div className="space-y-1.5">
            <Label htmlFor="ssl-issue-site">目标站点</Label>
            <select
              id="ssl-issue-site"
              data-testid="ssl-issue-site"
              value={siteKey}
              onChange={(e) => handleSiteChange(e.target.value)}
              className="h-9 w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 text-sm text-slate-100 focus:border-cyan-400/65 focus:outline-none"
            >
              {selectable.length === 0 ? <option value="">未找到可用的 nginx 站点</option> : null}
              {selectable.map((s) => (
                <option key={`${s.scope}:${s.name}`} value={`${s.scope}:${s.name}`}>
                  {s.name}（{s.scope}{s.ssl?.enabled ? " · 已启用 SSL" : ""}）
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <Label>签发方式</Label>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                data-testid="ssl-issue-method-selfsigned"
                data-active={method === "self-signed"}
                onClick={() => setMethod("self-signed")}
                className={cn(
                  "flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-all",
                  method === "self-signed"
                    ? "border-emerald-400/50 bg-emerald-400/[0.1] shadow-[0_0_0_3px_rgba(52,211,153,0.1)]"
                    : "border-white/[0.08] hover:border-white/[0.18]",
                )}
              >
                <CheckCircle2 className={cn("mt-0.5 size-4 shrink-0", method === "self-signed" ? "text-emerald-300" : "text-slate-500")} />
                <span className="min-w-0">
                  <span className="block text-xs font-medium text-slate-100">自签证书</span>
                  <span className="mt-0.5 block text-[11px] leading-relaxed text-slate-400">本地生成，无需联网与公网域名，适合内网/测试环境</span>
                </span>
              </button>
              <button
                type="button"
                data-testid="ssl-issue-method-webroot"
                data-active={method === "webroot"}
                onClick={() => setMethod("webroot")}
                className={cn(
                  "flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-all",
                  method === "webroot"
                    ? "border-cyan-400/50 bg-cyan-400/[0.1] shadow-[0_0_0_3px_rgba(34,211,238,0.1)]"
                    : "border-white/[0.08] hover:border-white/[0.18]",
                )}
              >
                <CheckCircle2 className={cn("mt-0.5 size-4 shrink-0", method === "webroot" ? "text-cyan-300" : "text-slate-500")} />
                <span className="min-w-0">
                  <span className="block text-xs font-medium text-slate-100">Let's Encrypt（webroot）</span>
                  <span className="mt-0.5 block text-[11px] leading-relaxed text-slate-400">免费受信任证书，需公网域名可解析且 80 端口可达</span>
                </span>
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="input-ssl-domains">域名列表</Label>
            <Input
              id="input-ssl-domains"
              data-testid="input-ssl-domains"
              value={domainsText}
              onChange={(e) => setDomainsText(e.target.value)}
              placeholder="example.com, www.example.com"
              className="mono text-xs"
            />
            <div className="flex flex-wrap items-center gap-1.5">
              {parsedDomains.length === 0 ? (
                <span className="text-[11px] text-amber-300/90">请填写至少一个域名（默认取自站点的 server_name，可编辑）</span>
              ) : (
                parsedDomains.map((d) => (
                  <span key={d} className="mono rounded-md border border-cyan-400/20 bg-cyan-400/[0.08] px-1.5 py-px text-[10.5px] text-cyan-200">
                    {d}
                  </span>
                ))
              )}
            </div>
            <p className="text-[11px] leading-relaxed text-slate-500">多个域名用逗号或空格分隔；第一个域名作为证书 CN。</p>
          </div>

          {method === "webroot" ? (
            <>
              <div className="rounded-xl border border-amber-400/25 bg-amber-400/[0.06] px-3 py-2 text-[11px] leading-relaxed text-amber-200/90">
                Let's Encrypt 需要公网可解析的域名且 80 端口可从公网访问（ACME HTTP-01 校验）。本机或内网环境无法通过校验，请改用「自签证书」或上传自定义证书。
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="input-ssl-email">邮箱（必填）</Label>
                  <Input
                    id="input-ssl-email"
                    data-testid="input-ssl-email"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="ops@example.com"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="input-ssl-webroot">webroot 目录</Label>
                  <Input
                    id="input-ssl-webroot"
                    data-testid="input-ssl-webroot"
                    value={webroot}
                    onChange={(e) => setWebroot(e.target.value)}
                    placeholder="/var/www/html"
                    className="mono text-xs"
                  />
                </div>
              </div>
              <div className="flex items-center justify-between rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2">
                <div>
                  <div className="text-xs font-medium text-slate-200">Let's Encrypt 暂存环境（staging）</div>
                  <div className="text-[11px] text-slate-500">使用 --staging 避免触发速率限制，签发的是测试证书</div>
                </div>
                <Switch data-testid="switch-ssl-staging" checked={staging} onCheckedChange={setStaging} aria-label="使用暂存环境" />
              </div>
              <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5 text-xs text-slate-300">
                <input
                  type="checkbox"
                  data-testid="ssl-issue-agree-tos"
                  checked={agree}
                  onChange={(e) => setAgree(e.target.checked)}
                  className="mt-0.5 size-3.5 accent-cyan-400"
                />
                <span>
                  我已阅读并同意{" "}
                  <a href="https://letsencrypt.org/documents/LE-SA-v1.3-September-21-2021.pdf" target="_blank" rel="noreferrer" className="text-cyan-300 underline underline-offset-2">
                    Let's Encrypt 服务条款
                  </a>
                  ，并确认域名已解析到目标主机。
                </span>
              </label>
            </>
          ) : (
            <div className="rounded-xl border border-emerald-400/20 bg-emerald-400/[0.05] px-3 py-2 text-[11px] leading-relaxed text-emerald-200/85">
              将在目标主机生成 2048 位 RSA 自签证书（有效期 365 天，含上方域名的 SAN），写入 <span className="mono">/etc/nginx/ssl/&lt;站点&gt;/</span>，并自动备份站点配置、nginx -t 校验后重载。
            </div>
          )}

          <div className="flex items-center justify-between rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2">
            <div>
              <div className="text-xs font-medium text-slate-200">同时启用强制 HTTPS</div>
              <div className="text-[11px] text-slate-500">将 HTTP 请求 301 跳转到 HTTPS（可在列表随时切换）</div>
            </div>
            <Switch data-testid="switch-ssl-issue-force-https" checked={forceHttps} onCheckedChange={setForceHttps} aria-label="同时启用强制 HTTPS" />
          </div>

          {error ? <ErrorBox testId="ssl-issue-error" message={error.message} details={error.details} /> : null}
        </DialogBody>
        <DialogFooter className="border-t border-white/[0.06] px-5 py-3.5">
          <Button type="button" variant="secondary" size="sm" disabled={submitting} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            type="button"
            variant="success"
            size="sm"
            data-testid="btn-ssl-issue-submit"
            disabled={submitting || !selected}
            onClick={() => void submit()}
          >
            {submitting ? <Loader2 className="size-3.5 animate-spin" /> : <Lock className="size-3.5" />}
            {submitting ? "正在签发…" : method === "self-signed" ? "生成自签证书并启用 HTTPS" : "申请 Let's Encrypt 证书"}
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  );
}

/* ------------------------------ 上传自定义证书对话框 ------------------------------ */

export interface UploadDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  sites: OverviewSite[];
  initialSite?: OverviewSite | null;
  onSuccess: (res: IssueResult, siteName: string) => void;
}

export function UploadDialog({ open, onOpenChange, hostId, sites, initialSite, onSuccess }: UploadDialogProps) {
  const [siteKey, setSiteKey] = React.useState("");
  const [certPem, setCertPem] = React.useState("");
  const [chainPem, setChainPem] = React.useState("");
  const [keyPem, setKeyPem] = React.useState("");
  const [showKey, setShowKey] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<{ message: string; details?: string } | null>(null);

  const selectable = React.useMemo(() => sites.filter((s) => !s.truncated), [sites]);
  const selected = selectable.find((s) => `${s.scope}:${s.name}` === siteKey) || null;

  React.useEffect(() => {
    if (!open) return;
    const init = initialSite || selectable[0] || null;
    setSiteKey(init ? `${init.scope}:${init.name}` : "");
    setCertPem("");
    setChainPem("");
    setKeyPem("");
    setShowKey(false);
    setError(null);
    setSubmitting(false);
  }, [open, initialSite, selectable]);

  // 关闭后不保留私钥内容
  React.useEffect(() => {
    if (!open) {
      setKeyPem("");
      setShowKey(false);
    }
  }, [open]);

  const validateLocal = (): string | null => {
    if (!selected) return "请选择目标站点";
    if (!certPem.trim()) return "证书 PEM 不能为空";
    if (!certPem.includes("-----BEGIN CERTIFICATE-----")) return "证书 PEM 格式不合法：缺少 -----BEGIN CERTIFICATE----- 块";
    if (!keyPem.trim()) return "私钥 PEM 不能为空";
    if (!/-----BEGIN (RSA |EC )?PRIVATE KEY-----/.test(keyPem)) return "私钥 PEM 格式不合法：缺少 PRIVATE KEY 块";
    if (chainPem.trim() && !chainPem.includes("-----BEGIN CERTIFICATE-----")) return "中间证书链 PEM 格式不合法：缺少 -----BEGIN CERTIFICATE----- 块";
    if (certPem.length > 64 * 1024 || keyPem.length > 64 * 1024 || chainPem.length > 64 * 1024) return "PEM 文件过大（单个上限 64KB）";
    return null;
  };

  const submit = async () => {
    if (submitting) return;
    setError(null);
    const local = validateLocal();
    if (local) {
      setError({ message: local });
      return;
    }
    if (!selected) return;
    setSubmitting(true);
    try {
      const res = await sslApi<IssueResult>("/cert", {
        method: "POST",
        body: JSON.stringify({
          hostId,
          name: selected.name,
          scope: selected.scope,
          certPem,
          chainPem: chainPem.trim() || undefined,
          keyPem,
        }),
      });
      // 私钥不保留在状态中
      setKeyPem("");
      setCertPem("");
      setChainPem("");
      onSuccess(res, selected.name);
      onOpenChange(false);
    } catch (e) {
      setError(parseErr(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !submitting && onOpenChange(o)}>
      <DialogPanel className="max-w-2xl" data-testid="ssl-upload-dialog">
        <DialogHeader className="border-b border-white/[0.06] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <span className="flex size-9 items-center justify-center rounded-xl bg-cyan-400/15 text-cyan-300 ring-1 ring-inset ring-cyan-400/30">
              <Upload className="size-4" />
            </span>
            <div>
              <DialogTitle>上传自定义证书</DialogTitle>
              <DialogDescription className="mt-0.5 text-xs">粘贴证书、可选中间证书链与私钥 PEM；私钥仅经加密 SSH 通道写入目标主机，不保存到本服务</DialogDescription>
            </div>
          </div>
        </DialogHeader>
        <DialogBody className="space-y-4 px-5 py-4">
          <div className="space-y-1.5">
            <Label htmlFor="ssl-upload-site">目标站点</Label>
            <select
              id="ssl-upload-site"
              data-testid="ssl-upload-site"
              value={siteKey}
              onChange={(e) => setSiteKey(e.target.value)}
              className="h-9 w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 text-sm text-slate-100 focus:border-cyan-400/65 focus:outline-none"
            >
              {selectable.length === 0 ? <option value="">未找到可用的 nginx 站点</option> : null}
              {selectable.map((s) => (
                <option key={`${s.scope}:${s.name}`} value={`${s.scope}:${s.name}`}>
                  {s.name}（{s.scope}{s.ssl?.enabled ? " · 已启用 SSL" : ""}）
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="input-ssl-cert-pem">证书 PEM（必填）</Label>
              <span className="mono text-[10.5px] text-slate-500">{certPem.length} / 65536</span>
            </div>
            <Textarea
              id="input-ssl-cert-pem"
              data-testid="input-ssl-cert-pem"
              value={certPem}
              onChange={(e) => setCertPem(e.target.value)}
              placeholder={"-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----"}
              spellCheck={false}
              autoComplete="off"
              className="mono min-h-[110px] text-[11px] leading-relaxed"
            />
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="input-ssl-chain-pem">中间证书链 PEM（可选）</Label>
              <span className="mono text-[10.5px] text-slate-500">{chainPem.length} / 65536</span>
            </div>
            <Textarea
              id="input-ssl-chain-pem"
              data-testid="input-ssl-chain-pem"
              value={chainPem}
              onChange={(e) => setChainPem(e.target.value)}
              placeholder={"-----BEGIN CERTIFICATE-----\n...（中间 CA 证书，将拼接到 fullchain.pem）"}
              spellCheck={false}
              autoComplete="off"
              className="mono min-h-[72px] text-[11px] leading-relaxed"
            />
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="input-ssl-key-pem">私钥 PEM（必填，不会保存到本服务）</Label>
              <span className="mono text-[10.5px] text-slate-500">{keyPem.length} / 65536</span>
            </div>
            <div className="relative">
              <Textarea
                id="input-ssl-key-pem"
                data-testid="input-ssl-key-pem"
                value={keyPem}
                onChange={(e) => setKeyPem(e.target.value)}
                placeholder={"-----BEGIN PRIVATE KEY-----\n..."}
                spellCheck={false}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                data-1p-ignore
                className={cn(
                  "mono min-h-[96px] pr-10 text-[11px] leading-relaxed",
                  !showKey && "[-webkit-text-security:disc]",
                )}
                style={!showKey ? { WebkitTextSecurity: "disc" } as React.CSSProperties : undefined}
              />
              <button
                type="button"
                data-testid="btn-ssl-toggle-key"
                onClick={() => setShowKey((v) => !v)}
                aria-label={showKey ? "隐藏私钥" : "显示私钥"}
                title={showKey ? "隐藏私钥" : "显示私钥"}
                className="absolute right-2 top-2 rounded-md p-1 text-slate-400 hover:bg-white/10 hover:text-slate-100"
              >
                {showKey ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
              </button>
            </div>
            <p className="flex items-center gap-1.5 text-[11px] text-slate-500">
              <FileKey2 className="size-3" />
              私钥与证书需匹配（服务端将比对公钥）；写入目标主机后权限为 0600，且不会出现在任何 API 响应、日志或审计中。
            </p>
          </div>
          {error ? <ErrorBox testId="ssl-upload-error" message={error.message} details={error.details} /> : null}
        </DialogBody>
        <DialogFooter className="border-t border-white/[0.06] px-5 py-3.5">
          <Button type="button" variant="secondary" size="sm" disabled={submitting} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="button" size="sm" data-testid="btn-ssl-upload-submit" disabled={submitting || !selected} onClick={() => void submit()}>
            {submitting ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
            {submitting ? "正在校验并上传…" : "校验并上传证书"}
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  );
}

/* ------------------------------ 详情对话框 ------------------------------ */

function DetailRow({ label, children, mono }: { label: string; children: React.ReactNode; mono?: boolean }) {
  return (
    <div className="grid grid-cols-[92px_1fr] gap-2 border-b border-white/[0.04] py-2 last:border-0">
      <div className="text-[11px] text-slate-500">{label}</div>
      <div className={cn("break-all text-xs text-slate-200", mono && "mono text-[11px] leading-relaxed")}>{children}</div>
    </div>
  );
}

export function DetailDialog({ site, onOpenChange }: { site: OverviewSite | null; onOpenChange: (open: boolean) => void }) {
  const cert: CertSummary | undefined = site?.ssl?.cert;
  return (
    <Dialog open={Boolean(site)} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl" data-testid="ssl-detail-dialog">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <ShieldAlert className="size-4 text-cyan-300" />
            <DialogTitle>证书详情</DialogTitle>
          </div>
          <DialogDescription className="text-xs">
            {site ? `${site.name} · ${site.scope}` : ""}
            {site?.ssl?.type ? ` · ${certTypeLabel(site.ssl.type)}` : ""}
          </DialogDescription>
        </DialogHeader>
        {site ? (
          <div className="scrollbar-thin max-h-[60vh] overflow-y-auto pr-1">
            <div className="mb-2 flex flex-wrap items-center gap-1.5">
              <Badge variant={site.ssl.enabled ? (cert?.status === "valid" ? "success" : cert?.status === "expiring" ? "warning" : cert?.status === "expired" ? "destructive" : "destructive") : "secondary"}>
                {!site.ssl.enabled ? "未启用 SSL" : cert?.status === "valid" ? "有效" : cert?.status === "expiring" ? `即将到期 · 剩余 ${cert?.daysLeft ?? 0} 天` : cert?.status === "expired" ? "已过期" : "证书错误"}
              </Badge>
              {site.ssl.forceHttps ? <Badge variant="info">强制 HTTPS</Badge> : null}
              {site.ssl.autoRenew ? <Badge variant="violet">自动续期</Badge> : null}
            </div>
            {!site.ssl.enabled ? (
              <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-4 text-center text-xs text-slate-400">该站点尚未启用 SSL，请先申请或上传证书。</div>
            ) : (
              <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-1">
                <DetailRow label="主题 (Subject)">{cert?.subject || "-"}</DetailRow>
                <DetailRow label="颁发者 (Issuer)">{cert?.issuer || "-"}</DetailRow>
                <DetailRow label="序列号" mono>{cert?.serial || "-"}</DetailRow>
                <DetailRow label="有效期开始">{cert?.notBefore ? `${formatDate(cert.notBefore)}（${formatDateTime(cert.notBefore)}）` : "-"}</DetailRow>
                <DetailRow label="有效期结束">{cert?.notAfter ? `${formatDate(cert.notAfter)}（${formatDateTime(cert.notAfter)}）` : "-"}</DetailRow>
                <DetailRow label="剩余天数">
                  {cert ? (
                    <span className={cn(cert.daysLeft <= 0 ? "text-rose-300" : cert.daysLeft <= 30 ? "text-amber-300" : "text-emerald-300")}>
                      {cert.daysLeft <= 0 ? `已过期（${cert.daysLeft} 天）` : `剩余 ${cert.daysLeft} 天`}
                    </span>
                  ) : (
                    "-"
                  )}
                </DetailRow>
                <DetailRow label="SAN 域名">
                  {cert?.sans && cert.sans.length > 0 ? (
                    <div className="flex flex-wrap gap-1">
                      {cert.sans.map((d) => (
                        <span key={d} className="mono rounded-md border border-cyan-400/20 bg-cyan-400/[0.08] px-1.5 py-px text-[10.5px] text-cyan-200">
                          {d}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span className="text-slate-500">（无 subjectAltName 扩展）</span>
                  )}
                </DetailRow>
                <DetailRow label="站点域名">
                  <div className="flex flex-wrap gap-1">
                    {(site.domains || []).length === 0 ? <span className="text-slate-500">-</span> : (site.domains || []).map((d) => (
                      <span key={d} className="mono rounded-md border border-white/10 bg-white/[0.05] px-1.5 py-px text-[10.5px] text-slate-300">
                        {d}
                      </span>
                    ))}
                  </div>
                </DetailRow>
                <DetailRow label="证书路径" mono>{site.ssl.certPath || "-"}</DetailRow>
                <DetailRow label="私钥路径" mono>{site.ssl.keyPath || "-"}</DetailRow>
                <DetailRow label="SHA-256 指纹" mono>{cert?.fingerprint || "-"}</DetailRow>
                <DetailRow label="PEM 摘要" mono>{cert?.pemSummary || (cert?.error ? `错误：${cert.error}` : "-")}</DetailRow>
                {site.ssl.lastIssueAt ? <DetailRow label="上次签发">{formatDateTime(site.ssl.lastIssueAt)}</DetailRow> : null}
                {site.ssl.lastCheckAt ? <DetailRow label="上次检查">{formatDateTime(site.ssl.lastCheckAt)}</DetailRow> : null}
                {site.ssl.error ? <DetailRow label="错误信息"><span className="text-rose-300">{site.ssl.error}</span></DetailRow> : null}
              </div>
            )}
          </div>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------ 移除确认框 ------------------------------ */

export interface RemoveDialogProps {
  site: OverviewSite | null;
  hostId: string;
  onOpenChange: (open: boolean) => void;
  onRemoved: (res: RemoveResult, siteName: string) => void;
}

export function RemoveDialog({ site, hostId, onOpenChange, onRemoved }: RemoveDialogProps) {
  const [deleteFiles, setDeleteFiles] = React.useState(true);
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<{ message: string; details?: string } | null>(null);

  React.useEffect(() => {
    if (site) {
      setDeleteFiles(true);
      setError(null);
      setSubmitting(false);
    }
  }, [site]);

  const submit = async () => {
    if (submitting || !site) return;
    setError(null);
    setSubmitting(true);
    try {
      const res = await sslApi<RemoveResult>("/remove", {
        method: "POST",
        body: JSON.stringify({ hostId, name: site.name, scope: site.scope, deleteFiles }),
      });
      onRemoved(res, site.name);
      onOpenChange(false);
    } catch (e) {
      setError(parseErr(e));
    } finally {
      setSubmitting(false);
    }
  };

  const managedDir = site ? `/etc/nginx/ssl/${site.name}/` : "";
  return (
    <Dialog open={Boolean(site)} onOpenChange={(o) => !submitting && onOpenChange(o)}>
      <DialogContent className="max-w-md" data-testid="ssl-remove-dialog">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <span className="flex size-9 items-center justify-center rounded-xl bg-rose-500/15 text-rose-300 ring-1 ring-inset ring-rose-400/30">
              <AlertTriangle className="size-4" />
            </span>
            <div>
              <DialogTitle>移除 SSL 配置</DialogTitle>
              <DialogDescription className="mt-0.5 text-xs">
                将移除站点 <span className="mono text-slate-200">{site?.name}</span> 的证书指令、443/ssl 监听与强制 HTTPS 跳转，并恢复为普通 HTTP 站点。
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>
        <div className="space-y-3">
          <div className="rounded-xl border border-amber-400/20 bg-amber-400/[0.06] px-3 py-2 text-[11px] leading-relaxed text-amber-200/90">
            操作前会自动备份站点配置到 <span className="mono">/etc/nginx/.nebula-backups/</span>，并经 nginx -t 校验；失败自动回滚。
          </div>
          <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5">
            <span>
              <span className="block text-xs font-medium text-slate-200">同时删除证书文件目录</span>
              <span className="mono mt-0.5 block text-[10.5px] text-slate-500">{managedDir}</span>
            </span>
            <input
              type="checkbox"
              data-testid="ssl-remove-delete-files"
              checked={deleteFiles}
              onChange={(e) => setDeleteFiles(e.target.checked)}
              className="size-4 accent-rose-500"
            />
          </label>
          {error ? <ErrorBox testId="ssl-remove-error" message={error.message} details={error.details} /> : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="secondary" size="sm" disabled={submitting} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="button" variant="destructive" size="sm" data-testid="btn-ssl-remove-confirm" disabled={submitting} onClick={() => void submit()}>
            {submitting ? <Loader2 className="size-3.5 animate-spin" /> : <AlertTriangle className="size-3.5" />}
            {submitting ? "正在移除…" : "确认移除"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
