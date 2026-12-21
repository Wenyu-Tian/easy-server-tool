"use client";

import * as React from "react";
import {
  Check,
  Clock,
  Copy,
  KeyRound,
  Link2,
  Loader2,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Trash2,
  UserCheck,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  ALERT_METHOD_OPTIONS,
  Banner,
  Row,
  SaveButton,
  SectionTitle,
  Toggle,
  type CenterEffective,
  type OnSaved,
  type CenterSettings,
  type SecurityCfg,
} from "@/components/settings/centerShared";

export interface SecuritySettingsProps {
  settings: CenterSettings;
  effective: CenterEffective;
  onSaved: OnSaved;
  onNavigateGeneral?: () => void;
}

interface TempTokenItem {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  expiresAt: string;
  maxUses: number;
  uses: number;
  revoked: boolean;
  expired: boolean;
  lastUsedAt?: string;
}

interface TotpStatus {
  enabled: boolean;
  authEnabled: boolean;
  pending?: boolean;
  issuer?: string;
  period?: number;
  digits?: number;
  user?: string;
}

function fmtTime(iso?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", { hour12: false });
}

export function SecuritySettings({ settings, effective, onSaved, onNavigateGeneral }: SecuritySettingsProps) {
  const [form, setForm] = React.useState<SecurityCfg>(settings.security);
  const [basicPass, setBasicPass] = React.useState("");
  const [saving, setSaving] = React.useState<string | null>(null);
  const [totp, setTotp] = React.useState<TotpStatus | null>(null);
  const [totpSetup, setTotpSetup] = React.useState<{ secret: string; uri: string } | null>(null);
  const [totpCode, setTotpCode] = React.useState("");
  const [totpBusy, setTotpBusy] = React.useState(false);
  const [totpDisablePwd, setTotpDisablePwd] = React.useState("");
  const [totpDisableOpen, setTotpDisableOpen] = React.useState(false);

  const [tempTokens, setTempTokens] = React.useState<TempTokenItem[]>([]);
  const [tempAuthEnabled, setTempAuthEnabled] = React.useState(true);
  const [tempName, setTempName] = React.useState("临时授权");
  const [tempMinutes, setTempMinutes] = React.useState("30");
  const [tempUses, setTempUses] = React.useState("1");
  const [tempBusy, setTempBusy] = React.useState(false);
  const [tempCreated, setTempCreated] = React.useState<{ token: string; link: string } | null>(null);

  const authOn = effective.authEnabled;

  React.useEffect(() => {
    setForm(settings.security);
  }, [settings.security]);

  const loadTotp = React.useCallback(async () => {
    try {
      const res = await api<TotpStatus>("/api/auth/totp/status");
      setTotp(res);
    } catch {
      /* ignore */
    }
  }, []);

  const loadTemp = React.useCallback(async () => {
    try {
      const res = await api<{ tokens: TempTokenItem[]; authEnabled?: boolean }>("/api/auth/temp-tokens");
      setTempTokens(Array.isArray(res.tokens) ? res.tokens : []);
      setTempAuthEnabled(res.authEnabled !== false);
    } catch {
      /* ignore (e.g. auth disabled) */
    }
  }, []);

  React.useEffect(() => {
    void loadTotp();
    void loadTemp();
  }, [loadTotp, loadTemp]);

  const patch = async (body: Record<string, unknown>, key: string, okMsg = "安全设置已保存") => {
    if (saving) return;
    setSaving(key);
    try {
      const res = await api<{ settings: CenterSettings; effective: CenterEffective; warnings?: string[] }>("/api/settings/center", {
        method: "PATCH",
        body: JSON.stringify(body),
      });
      onSaved(res.settings, res.effective, res.warnings);
      toast.success(okMsg, { description: res.warnings?.length ? res.warnings.join("；") : undefined });
    } catch (err) {
      toast.error("保存失败", { description: errorMessage(err) });
    } finally {
      setSaving(null);
    }
  };

  const updateField = <K extends keyof SecurityCfg>(key: K, value: SecurityCfg[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
  };

  const saveBasicAuth = () => {
    const body: Record<string, unknown> = {
      security: {
        basicAuthEnabled: form.basicAuthEnabled,
        basicAuthUser: form.basicAuthUser.trim() || "admin",
      },
    };
    if (basicPass) body.basicAuthPassword = basicPass;
    void patch(body, "basic", "BasicAuth 设置已保存").then(() => setBasicPass(""));
  };

  const clearBasicPass = () => {
    void patch({ security: { basicAuthEnabled: false }, clearBasicAuthPassword: true }, "basic", "已清除 BasicAuth 密码并关闭认证");
  };

  const saveComplexity = () => {
    void patch(
      {
        security: {
          passwordComplexity: form.passwordComplexity,
          passwordMinLength: form.passwordMinLength,
          passwordMinClasses: form.passwordMinClasses,
          passwordExpireDays: form.passwordExpireDays,
        },
      },
      "complexity",
      "密码策略已保存",
    );
  };

  const saveAllowedIPs = () => {
    const list = (form.allowedIPs || [])
      .flatMap((s) => String(s).split(/[,\n，;；]/))
      .map((s) => s.trim())
      .filter(Boolean);
    void patch({ security: { allowedIPs: list } }, "ips", "授权 IP 列表已保存（127.0.0.1 始终放行）");
  };

  const saveUnauthStatus = () => {
    void patch({ security: { unauthenticatedStatus: Number(form.unauthenticatedStatus) } }, "status", "未认证响应状态已保存");
  };

  const saveUA = () => {
    const list = (form.userAgentList || [])
      .flatMap((s) => String(s).split(/[\n,，;；]/))
      .map((s) => s.trim())
      .filter(Boolean);
    if (form.userAgentMode !== "off" && list.length === 0) {
      toast.error("开启 User-Agent 限制时请至少配置一条匹配规则");
      return;
    }
    void patch({ security: { userAgentMode: form.userAgentMode, userAgentList: list } }, "ua", "User-Agent 限制已保存");
  };

  const saveAlerts = () => {
    if (form.securityAlerts && (form.alertMethods || []).length === 0) {
      toast.error("请至少选择一种提醒方式");
      return;
    }
    void patch(
      { security: { securityAlerts: form.securityAlerts, alertMethods: form.alertMethods.length ? form.alertMethods : ["inbox"] } },
      "alerts",
      "面板安全告警设置已保存",
    );
  };

  const toggleAlertMethod = (id: string) => {
    const cur = form.alertMethods || [];
    updateField("alertMethods", cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]);
  };

  const startTotpSetup = async () => {
    setTotpBusy(true);
    try {
      const res = await api<{ secret: string; uri: string }>("/api/auth/totp/setup", { method: "POST", body: JSON.stringify({}) });
      setTotpSetup({ secret: res.secret, uri: res.uri });
      setTotpCode("");
    } catch (err) {
      toast.error("获取动态口令密钥失败", { description: errorMessage(err) });
    } finally {
      setTotpBusy(false);
    }
  };

  const enableTotp = async () => {
    if (!totpSetup) return;
    if (!/^\d{6}$/.test(totpCode.trim())) {
      toast.error("请输入 6 位动态口令验证码");
      return;
    }
    setTotpBusy(true);
    try {
      await api("/api/auth/totp/enable", { method: "POST", body: JSON.stringify({ code: totpCode.trim() }) });
      toast.success("动态口令认证已启用", { description: "下次登录需输入 Google Authenticator 中的 6 位验证码" });
      setTotpSetup(null);
      setTotpCode("");
      await loadTotp();
    } catch (err) {
      toast.error("启用动态口令失败", { description: errorMessage(err) });
    } finally {
      setTotpBusy(false);
    }
  };

  const disableTotp = async () => {
    if (!totpDisablePwd) {
      toast.error("请输入当前面板密码以关闭动态口令");
      return;
    }
    setTotpBusy(true);
    try {
      await api("/api/auth/totp/disable", { method: "POST", body: JSON.stringify({ password: totpDisablePwd }) });
      toast.success("动态口令认证已关闭");
      setTotpDisablePwd("");
      setTotpDisableOpen(false);
      await loadTotp();
    } catch (err) {
      toast.error("关闭动态口令失败", { description: errorMessage(err) });
    } finally {
      setTotpBusy(false);
    }
  };

  const createTempToken = async () => {
    const minutes = Number(tempMinutes);
    const uses = Number(tempUses);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 43200) {
      toast.error("有效期需在 1 - 43200 分钟之间");
      return;
    }
    if (!Number.isInteger(uses) || uses < 1 || uses > 100) {
      toast.error("使用次数需在 1 - 100 之间");
      return;
    }
    setTempBusy(true);
    try {
      const res = await api<{ token: string; link: string }>("/api/auth/temp-tokens", {
        method: "POST",
        body: JSON.stringify({ name: tempName.trim() || "临时授权", expiresInMinutes: minutes, maxUses: uses }),
      });
      setTempCreated({ token: res.token, link: res.link });
      toast.success("临时访问授权已生成", { description: "令牌仅显示一次，请及时复制" });
      await loadTemp();
    } catch (err) {
      toast.error("生成临时访问授权失败", { description: errorMessage(err) });
    } finally {
      setTempBusy(false);
    }
  };

  const revokeTempToken = async (id: string) => {
    try {
      await api(`/api/auth/temp-tokens/${encodeURIComponent(id)}`, { method: "DELETE" });
      toast.success("临时访问授权已撤销");
      await loadTemp();
    } catch (err) {
      toast.error("撤销失败", { description: errorMessage(err) });
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`${label}已复制`);
    } catch {
      toast.error("复制失败，请手动选择复制");
    }
  };

  return (
    <div data-testid="settings-section-security" className="space-y-4">
      {!authOn ? (
        <Banner tone="warn" testId="settings-security-degraded-banner">
          登录鉴权未启用（<span className="mono">NEBULA_AUTH_DISABLED=1</span>）：以下安全项可保存配置但不会生效。请以 <span className="mono">NEBULA_AUTH_PASSWORD=...</span> 并移除禁用标志后重启服务。
        </Banner>
      ) : null}

      {/* 面板安全告警 */}
      <div className="glass-panel settings-card p-4 sm:p-5">
        <SectionTitle
          icon={<ShieldAlert className="size-3.5" />}
          title="面板安全告警"
          desc="面板用户变更、日志删除、开启 API、修改密码、API 令牌变更等事件触发告警，写入告警日志并按提醒方式发送。"
          right={<Badge variant={authOn && form.securityAlerts ? "success" : "secondary"}>{authOn && form.securityAlerts ? "已启用" : authOn ? "未启用" : "未启用登录鉴权"}</Badge>}
        />
        <Row label="开启安全告警" hint="关闭后仅记录审计事件，不再触发告警通知与告警日志。">
          <Toggle checked={form.securityAlerts} onCheckedChange={(v) => updateField("securityAlerts", v)} testId="settings-switch-security-alerts" label="面板安全告警" />
        </Row>
        <Row label="提醒方式" hint="站内信写入「告警日志」；Webhook 发送到「告警通知 → 告警设置」配置的地址。">
          <div className="flex flex-wrap gap-2">
            {ALERT_METHOD_OPTIONS.map((m) => {
              const active = (form.alertMethods || []).includes(m.id);
              return (
                <button
                  key={m.id}
                  type="button"
                  data-testid={`settings-alert-method-${m.id}`}
                  data-active={active ? "true" : "false"}
                  onClick={() => toggleAlertMethod(m.id)}
                  className={cn(
                    "rounded-lg border px-2.5 py-1 text-xs",
                    active ? "border-cyan-400/45 bg-cyan-400/12 text-cyan-100" : "border-[rgba(148,178,255,0.16)] text-slate-400",
                  )}
                >
                  {m.label}
                </button>
              );
            })}
            <SaveButton onClick={saveAlerts} saving={saving === "alerts"} testId="settings-btn-save-security-alerts" icon={<SaveIcon />} />
          </div>
        </Row>
      </div>

      {/* 认证方式 */}
      <div className="glass-panel settings-card p-4 sm:p-5">
        <SectionTitle icon={<Lock className="size-3.5" />} title="登录认证增强" desc="BasicAuth、动态口令（TOTP）与预留的高级认证方式。" />

        <Row
          label="BasicAuth 认证"
          hint="在登录会话之外，额外为面板页面增加一道 HTTP Basic 认证（浏览器弹窗）。与 Cookie 登录叠加，API 不受影响。密码加密存储。"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Toggle
              checked={form.basicAuthEnabled}
              onCheckedChange={(v) => updateField("basicAuthEnabled", v)}
              testId="settings-switch-basic-auth"
              label="BasicAuth 认证"
            />
            <Badge variant={form.basicAuthEnabled ? "success" : "secondary"}>{form.basicAuthEnabled ? "已开启" : "未开启"}</Badge>
            {form.hasBasicAuthPassword ? <Badge variant="info">已设置密码</Badge> : null}
          </div>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            <Input
              data-testid="settings-input-basic-auth-user"
              value={form.basicAuthUser}
              onChange={(e) => updateField("basicAuthUser", e.target.value)}
              placeholder="BasicAuth 用户名"
              autoComplete="off"
            />
            <Input
              data-testid="settings-input-basic-auth-password"
              type="password"
              value={basicPass}
              onChange={(e) => setBasicPass(e.target.value)}
              placeholder={form.hasBasicAuthPassword ? "留空保持现有密码；输入新密码可重置" : "设置 BasicAuth 密码（至少 8 位）"}
              autoComplete="new-password"
            />
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            <SaveButton onClick={saveBasicAuth} saving={saving === "basic"} testId="settings-btn-save-basic-auth" icon={<SaveIcon />} />
            {form.hasBasicAuthPassword ? (
              <Button variant="outline" size="sm" data-testid="settings-btn-clear-basic-auth" disabled={saving === "basic"} onClick={clearBasicPass}>
                清除密码
              </Button>
            ) : null}
          </div>
        </Row>

        <Row
          label="动态口令认证"
          hint="（Google Authenticator / 谷歌身份验证）为面板提供动态口令 TOTP 登录验证（RFC 6238，30 秒步长，±1 窗口，防重放）。密钥使用 AES-GCM 加密存储。"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Toggle
              checked={Boolean(totp?.enabled)}
              onCheckedChange={() => {
                if (totp?.enabled) setTotpDisableOpen(true);
                else void startTotpSetup();
              }}
              disabled={!authOn || totpBusy}
              testId="settings-switch-totp"
              label="动态口令认证"
            />
            <Badge variant={totp?.enabled ? "success" : "secondary"}>{totp?.enabled ? "已启用" : "未启用"}</Badge>
            {!authOn ? <span className="text-[11px] text-slate-500">登录鉴权未启用时不可配置</span> : null}
          </div>

          {totpSetup ? (
            <div className="mt-3 space-y-3 rounded-xl border border-cyan-400/25 bg-cyan-400/[0.05] p-3" data-testid="settings-totp-setup">
              <div className="text-xs text-slate-300">
                1. 在 Google Authenticator 等验证器 App 中选择「手动输入密钥」，或复制下方 otpauth 链接；
                <br />
                2. 输入 App 显示的 6 位验证码完成启用。
              </div>
              <div className="space-y-1.5">
                <div className="text-[11px] text-slate-400">密钥（Secret，Base32）</div>
                <div className="flex flex-wrap items-center gap-2">
                  <code className="mono break-all rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.6)] px-2.5 py-1.5 text-xs text-cyan-100" data-testid="settings-totp-secret">
                    {totpSetup.secret}
                  </code>
                  <Button variant="outline" size="sm" data-testid="settings-btn-copy-totp-secret" onClick={() => void copyText(totpSetup.secret, "密钥")}>
                    <Copy className="size-3.5" /> 复制密钥
                  </Button>
                </div>
              </div>
              <div className="space-y-1.5">
                <div className="text-[11px] text-slate-400">otpauth:// 链接（可复制到支持 otpauth 的验证器）</div>
                <div className="flex flex-wrap items-center gap-2">
                  <code
                    className="mono min-w-0 flex-1 break-all rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.6)] px-2.5 py-1.5 text-[10.5px] text-slate-300"
                    data-testid="settings-totp-uri"
                  >
                    {totpSetup.uri}
                  </code>
                  <Button variant="outline" size="sm" data-testid="settings-btn-copy-totp-uri" onClick={() => void copyText(totpSetup.uri, "链接")}>
                    <Copy className="size-3.5" /> 复制链接
                  </Button>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  data-testid="settings-input-totp-code"
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value.replace(/[^\d]/g, "").slice(0, 6))}
                  placeholder="6 位验证码"
                  inputMode="numeric"
                  className="w-36"
                />
                <Button size="sm" data-testid="settings-btn-enable-totp" disabled={totpBusy} onClick={() => void enableTotp()}>
                  {totpBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                  验证并启用
                </Button>
                <Button variant="ghost" size="sm" data-testid="settings-btn-cancel-totp" disabled={totpBusy} onClick={() => setTotpSetup(null)}>
                  取消
                </Button>
              </div>
            </div>
          ) : null}

          {totpDisableOpen && totp?.enabled ? (
            <div className="mt-3 space-y-2 rounded-xl border border-amber-400/25 bg-amber-400/[0.06] p-3" data-testid="settings-totp-disable">
              <div className="text-xs text-amber-200">关闭动态口令认证需要验证当前面板密码。</div>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  data-testid="settings-input-totp-disable-password"
                  type="password"
                  value={totpDisablePwd}
                  onChange={(e) => setTotpDisablePwd(e.target.value)}
                  placeholder="当前面板密码"
                  className="w-56"
                  autoComplete="current-password"
                />
                <Button variant="destructive" size="sm" data-testid="settings-btn-disable-totp" disabled={totpBusy} onClick={() => void disableTotp()}>
                  {totpBusy ? <Loader2 className="size-3.5 animate-spin" /> : <ShieldCheck className="size-3.5" />}
                  确认关闭
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setTotpDisableOpen(false)} disabled={totpBusy}>
                  取消
                </Button>
              </div>
            </div>
          ) : null}
        </Row>

        <Row label="访问设备验证" hint="基于 SSL 证书双向验证的高安全级别访问限制；本版本暂未实现。">
          <div className="flex flex-wrap items-center gap-2 opacity-60">
            <Toggle checked={false} onCheckedChange={() => undefined} disabled testId="settings-switch-device-verify" label="访问设备验证（后续支持）" />
            <Badge variant="secondary">后续支持</Badge>
          </div>
        </Row>

        <Row label="地区登录限制" hint="需要内置 GeoIP 归属地数据库；本离线版本暂未内置，后续支持（简化版）。">
          <div className="flex flex-wrap items-center gap-2 opacity-60">
            <Toggle checked={false} onCheckedChange={() => undefined} disabled testId="settings-switch-region-restriction" label="地区登录限制（后续支持）" />
            <Badge variant="secondary">后续支持 · 需 GeoIP 库</Badge>
          </div>
        </Row>
      </div>

      {/* 密码策略 */}
      <div className="glass-panel settings-card p-4 sm:p-5">
        <SectionTitle icon={<KeyRound className="size-3.5" />} title="密码复杂度与过期时间" desc="开启复杂度验证后，修改密码与设置面板密码时强制校验；过期后登录将强制跳转修改密码。" />
        <Row label="密码复杂度验证" hint="要求密码同时包含大写字母、小写字母、数字、特殊字符中的至少 K 类；长度不小于 N 位。默认关闭以兼容既有弱密码测试。">
          <div className="flex flex-wrap items-center gap-2">
            <Toggle checked={form.passwordComplexity} onCheckedChange={(v) => updateField("passwordComplexity", v)} testId="settings-switch-password-complexity" label="密码复杂度验证" />
            <span className="text-xs text-slate-300">最短长度</span>
            <Input
              data-testid="settings-input-password-min-length"
              value={String(form.passwordMinLength)}
              inputMode="numeric"
              onChange={(e) => updateField("passwordMinLength", Number(e.target.value.replace(/[^\d]/g, "")) || 8)}
              className="w-20"
            />
            <span className="text-xs text-slate-300">至少类别数</span>
            <Input
              data-testid="settings-input-password-min-classes"
              value={String(form.passwordMinClasses)}
              inputMode="numeric"
              onChange={(e) => updateField("passwordMinClasses", Math.min(4, Math.max(1, Number(e.target.value.replace(/[^\d]/g, "")) || 1)))}
              className="w-20"
            />
          </div>
          <div className="text-[11px] text-slate-500">
            示例：长度 ≥ 8 且大写/小写/数字/特殊字符至少 3 类（当前：≥{form.passwordMinLength} 位、至少 {form.passwordMinClasses} 类{form.passwordComplexity ? "，已启用" : "，未启用"}）。
          </div>
        </Row>
        <Row label="密码过期时间" hint="单位：天。0 表示永不过期；到期后登录与接口访问会要求先修改密码。">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              data-testid="settings-input-password-expire-days"
              value={String(form.passwordExpireDays)}
              inputMode="numeric"
              onChange={(e) => updateField("passwordExpireDays", Number(e.target.value.replace(/[^\d]/g, "")) || 0)}
              className="w-28"
            />
            <span className="text-xs text-slate-400">天</span>
            {effective.passwordExpired ? <Badge variant="destructive">密码已过期</Badge> : null}
          </div>
        </Row>
        <div className="-mt-1 flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] text-slate-500" data-testid="settings-password-changed-at">
            最近修改：{effective.passwordChangedAt ? fmtTime(effective.passwordChangedAt) : "—"} · TOTP：{effective.totpEnabled ? "已启用" : "未启用"}
          </span>
          <SaveButton onClick={saveComplexity} saving={saving === "complexity"} testId="settings-btn-save-password-policy" icon={<SaveIcon />} label="保存密码策略" />
        </div>
      </div>

      {/* 访问控制 */}
      <div className="glass-panel settings-card p-4 sm:p-5">
        <SectionTitle icon={<ShieldCheck className="size-3.5" />} title="访问控制" desc="授权 IP、未认证响应状态、User-Agent 限制与绑定域名 / 安全入口（后两者在常用设置中配置）。" />

        <Row
          label="绑定域名"
          hint={
            effective.bindDomain ? (
              <>
                当前绑定：<span className="mono text-slate-200">{effective.bindDomain}</span>（仅允许该 Host 访问）
              </>
            ) : (
              "未绑定域名。"
            )
          }
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={effective.bindDomain ? "success" : "secondary"}>{effective.bindDomain || "未绑定"}</Badge>
            {onNavigateGeneral ? (
              <Button variant="outline" size="sm" data-testid="settings-btn-goto-general-domain" onClick={onNavigateGeneral}>
                前往常用设置修改
              </Button>
            ) : null}
          </div>
        </Row>

        <Row label="授权 IP" hint="多个 IP 使用英文逗号分隔，支持单个 IP、CIDR（10.0.0.0/8）与区间（2.2.2.1-2.2.2.2）。启用登录鉴权后，不在列表的 IP 返回 403「当前 IP 不允许访问面板」；本机 127.0.0.1 始终放行避免锁死。">
          <textarea
            data-testid="settings-input-allowed-ips"
            value={(form.allowedIPs || []).join(",")}
            onChange={(e) => updateField("allowedIPs", e.target.value.split(","))}
            rows={2}
            placeholder="示例：1.1.1.1,2.2.2.1-2.2.2.2,10.0.0.0/8"
            className="field-input mono w-full resize-y text-xs"
          />
          <div className="flex flex-wrap items-center gap-2">
            <SaveButton onClick={saveAllowedIPs} saving={saving === "ips"} testId="settings-btn-save-allowed-ips" icon={<SaveIcon />} />
            {effective.authEnabled && (form.allowedIPs || []).filter((s) => s.trim()).length > 0 ? (
              <span className="text-[11px] text-amber-300" data-testid="settings-allowed-ips-risk">
                风险提示：保存后仅列表内 IP 可访问（127.0.0.1 除外），请确认当前管理 IP 已包含。
              </span>
            ) : null}
            {!effective.authEnabled ? <span className="text-[11px] text-slate-500">未启用登录鉴权，当前仅保存不生效</span> : null}
          </div>
        </Row>

        <Row label="未认证响应状态" hint="未登录访问 API 时返回的状态码：401（默认）/ 404（返回「页面不存在」隐藏面板特征）/ 403。页面本身仍会加载 SPA 登录页。">
          <div className="flex flex-wrap items-center gap-2">
            <select
              data-testid="settings-select-unauth-status"
              value={String(form.unauthenticatedStatus)}
              onChange={(e) => updateField("unauthenticatedStatus", Number(e.target.value))}
              className="field-input w-56 text-sm"
            >
              <option value="401">401 - 未登录或会话已过期（默认）</option>
              <option value="404">404 - 页面不存在（隐藏面板）</option>
              <option value="403">403 - 禁止访问</option>
            </select>
            <SaveButton onClick={saveUnauthStatus} saving={saving === "status"} testId="settings-btn-save-unauth-status" icon={<SaveIcon />} />
          </div>
        </Row>

        <Row label="面板端口 / 安全入口" hint="修改后立即持久化；端口需重启（可在常用设置中「保存并重启」），安全入口生效后需通过带前缀的路径访问面板页面。">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Badge variant="secondary">端口 {effective.port}</Badge>
            <Badge variant={effective.safeEntry ? "success" : "secondary"}>安全入口 {effective.safeEntry || "未设置"}</Badge>
            {onNavigateGeneral ? (
              <Button variant="outline" size="sm" data-testid="settings-btn-goto-general" onClick={onNavigateGeneral}>
                前往常用设置修改
              </Button>
            ) : null}
          </div>
        </Row>

        <Row label="User-Agent 限制" hint="按 User-Agent 子串进行黑名单拦截或白名单放行，命中/不匹配返回 403；关闭或空列表不生效。">
          <div className="flex flex-wrap items-center gap-2">
            <select
              data-testid="settings-select-ua-mode"
              value={form.userAgentMode || "off"}
              onChange={(e) => updateField("userAgentMode", e.target.value)}
              className="field-input w-44 text-sm"
            >
              <option value="off">关闭</option>
              <option value="blacklist">黑名单（命中拦截）</option>
              <option value="whitelist">白名单（仅允许匹配）</option>
            </select>
          </div>
          <textarea
            data-testid="settings-input-ua-list"
            value={(form.userAgentList || []).join("\n")}
            onChange={(e) => updateField("userAgentList", e.target.value.split("\n"))}
            rows={2}
            placeholder={"每行或逗号分隔一条 UA 子串，例如：\ncurl\npython-requests"}
            disabled={(form.userAgentMode || "off") === "off"}
            className="field-input mono w-full resize-y text-xs disabled:opacity-50"
          />
          <div>
            <SaveButton onClick={saveUA} saving={saving === "ua"} testId="settings-btn-save-ua" icon={<SaveIcon />} />
          </div>
        </Row>
      </div>

      {/* 临时访问授权 */}
      <div className="glass-panel settings-card p-4 sm:p-5">
        <SectionTitle
          icon={<UserCheck className="size-3.5" />}
          title="临时访问授权"
          desc="为非管理员生成带过期时间与使用次数限制的临时访问链接，兑换后获得独立会话，可随时撤销。"
          right={
            <Button variant="outline" size="sm" data-testid="settings-btn-temp-refresh" onClick={() => void loadTemp()}>
              <RefreshCw className="size-3.5" /> 刷新
            </Button>
          }
        />
        {!authOn || !tempAuthEnabled ? (
          <Banner tone="info" testId="settings-temp-degraded">
            登录鉴权未启用，临时访问授权不可用（可查看列表，不能生成）。
          </Banner>
        ) : null}
        <div className="grid gap-2 sm:grid-cols-[1fr_120px_100px_auto]">
          <Input
            data-testid="settings-input-temp-name"
            value={tempName}
            onChange={(e) => setTempName(e.target.value)}
            placeholder="用途说明（例如：给同事排障）"
            disabled={!authOn}
          />
          <Input
            data-testid="settings-input-temp-minutes"
            value={tempMinutes}
            inputMode="numeric"
            onChange={(e) => setTempMinutes(e.target.value.replace(/[^\d]/g, ""))}
            placeholder="有效期（分钟）"
            disabled={!authOn}
          />
          <Input
            data-testid="settings-input-temp-uses"
            value={tempUses}
            inputMode="numeric"
            onChange={(e) => setTempUses(e.target.value.replace(/[^\d]/g, ""))}
            placeholder="次数"
            disabled={!authOn}
          />
          <Button size="sm" data-testid="settings-btn-create-temp" disabled={!authOn || tempBusy} onClick={() => void createTempToken()}>
            {tempBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Link2 className="size-3.5" />}
            生成临时授权
          </Button>
        </div>
        {tempCreated ? (
          <div className="mt-3 space-y-2 rounded-xl border border-emerald-400/25 bg-emerald-400/[0.06] p-3" data-testid="settings-temp-created">
            <div className="text-xs text-emerald-200">临时访问链接（令牌仅显示一次，请立即复制）：</div>
            <code className="mono block break-all rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.6)] px-2.5 py-1.5 text-[11px] text-slate-200" data-testid="settings-temp-link">
              {tempCreated.link}
            </code>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" data-testid="settings-btn-copy-temp-link" onClick={() => void copyText(tempCreated.link, "临时访问链接")}>
                <Copy className="size-3.5" /> 复制链接
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setTempCreated(null)}>
                关闭
              </Button>
            </div>
          </div>
        ) : null}
        <div className="mt-3 overflow-x-auto">
          {tempTokens.length === 0 ? (
            <div className="rounded-lg border border-dashed border-[rgba(148,178,255,0.14)] px-3 py-4 text-center text-xs text-slate-500" data-testid="settings-temp-empty">
              暂无临时访问授权
            </div>
          ) : (
            <table className="w-full min-w-[560px] text-left text-xs" data-testid="settings-temp-table">
              <thead className="text-[11px] text-slate-500">
                <tr>
                  <th className="px-2 py-1.5 font-medium">名称</th>
                  <th className="px-2 py-1.5 font-medium">状态</th>
                  <th className="px-2 py-1.5 font-medium">有效期至</th>
                  <th className="px-2 py-1.5 font-medium">使用次数</th>
                  <th className="px-2 py-1.5 font-medium">操作</th>
                </tr>
              </thead>
              <tbody>
                {tempTokens.map((t) => {
                  const state = t.expired || t.uses >= t.maxUses ? "已失效" : "有效";
                  return (
                    <tr key={t.id} className="border-t border-[rgba(148,178,255,0.08)]" data-testid="settings-temp-row">
                      <td className="px-2 py-1.5 text-slate-200">
                        <div>{t.name}</div>
                        <div className="mono text-[10px] text-slate-500">{t.prefix}…</div>
                      </td>
                      <td className="px-2 py-1.5">
                        <Badge variant={state === "有效" ? "success" : "secondary"}>{state}</Badge>
                      </td>
                      <td className="mono px-2 py-1.5 text-slate-400">{fmtTime(t.expiresAt)}</td>
                      <td className="mono px-2 py-1.5 text-slate-400">
                        {t.uses} / {t.maxUses}
                      </td>
                      <td className="px-2 py-1.5">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="size-7 text-rose-300 hover:bg-rose-500/10"
                          data-testid="settings-btn-revoke-temp"
                          onClick={() => void revokeTempToken(t.id)}
                          aria-label={`撤销 ${t.name}`}
                          title="撤销"
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* 预留能力说明 */}
      <div className="glass-panel settings-card p-4 text-xs text-slate-400">
        <div className="mb-1.5 inline-flex items-center gap-1.5 text-slate-200">
          <Smartphone className="size-3.5" /> 说明
        </div>
        <ul className="list-disc space-y-1 pl-4 leading-relaxed">
          <li>定时同步服务器时间、面板端口重启与安全入口均在「常用设置」中提供。</li>
          <li>访问设备验证（客户端证书双向认证）与地区登录限制（GeoIP）为后续版本预留，当前以禁用状态展示，不会产生虚假配置。</li>
          <li>安全项在 <span className="mono">NEBULA_AUTH_DISABLED=1</span> 时仅保存不生效，开启登录鉴权后自动生效。</li>
        </ul>
      </div>
    </div>
  );
}

function SaveIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="size-3.5" aria-hidden>
      <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" />
      <polyline points="17 21 17 13 7 13 7 21" />
      <polyline points="7 3 7 8 15 8" />
    </svg>
  );
}

export default SecuritySettings;
