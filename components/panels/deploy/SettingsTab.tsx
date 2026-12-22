"use client";

import * as React from "react";
import {
  Bot,
  CheckCircle2,
  Loader2,
  RefreshCw,
  Save,
  ScrollText,
  Server,
  Settings2,
  XCircle,
} from "lucide-react";
import { errorMessage } from "@/lib/api";
import { getAudit, getSettings, patchSettings } from "@/lib/panels/deploy/api";
import {
  actionLabel,
  asArray,
  fmtTime,
  riskMeta,
  type AuditRow,
  type DeployRuntimeInfo,
  type DeploySettings,
  type NotifyType,
} from "@/lib/panels/deploy/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { Checkbox, CopyButton, ErrorBanner, Field, InfoBanner, LoadingBlock, PanelSection, StatusBadge } from "./shared";
import { AI_DEPLOY_PROMPT } from "./OnboardingGuide";

export interface SettingsTabProps {
  notify: (msg: string, type?: NotifyType) => void;
  onChanged: () => void;
  refreshTick: number;
}

interface SettingsForm {
  acmeEmail: string;
  serverIp: string;
  autoHttps: boolean;
  proxyPort: string;
  snapshotRetentionCount: string;
  backupRetentionDays: string;
  allowExternalMigrations: boolean;
}

function toForm(s: DeploySettings | null | undefined): SettingsForm {
  return {
    acmeEmail: s?.acmeEmail || "",
    serverIp: s?.serverIp || "",
    autoHttps: Boolean(s?.autoHttps),
    proxyPort: s?.proxyPort ? String(s.proxyPort) : "",
    snapshotRetentionCount: s?.snapshotRetentionCount ? String(s.snapshotRetentionCount) : "",
    backupRetentionDays: s?.backupRetentionDays ? String(s.backupRetentionDays) : "",
    allowExternalMigrations: Boolean(s?.allowExternalMigrations),
  };
}

export function SettingsTab({ notify, onChanged, refreshTick }: SettingsTabProps) {
  const [settings, setSettings] = React.useState<DeploySettings | null>(null);
  const [runtime, setRuntime] = React.useState<DeployRuntimeInfo | null>(null);
  const [audit, setAudit] = React.useState<AuditRow[]>([]);
  const [form, setForm] = React.useState<SettingsForm>(() => toForm(null));
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [saveError, setSaveError] = React.useState("");
  const [auditError, setAuditError] = React.useState("");

  const load = React.useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError("");
    setAuditError("");
    try {
      const [sRes, aRes] = await Promise.all([getSettings(), getAudit(100).catch((e) => {
        setAuditError(errorMessage(e));
        return { items: [] as AuditRow[], total: 0 };
      })]);
      setSettings(sRes.settings || null);
      setRuntime(sRes.runtime || null);
      setForm(toForm(sRes.settings || null));
      setAudit(asArray(aRes.items));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveError("");
    try {
      const payload: Partial<DeploySettings> = {
        acmeEmail: form.acmeEmail.trim(),
        autoHttps: form.autoHttps,
        allowExternalMigrations: form.allowExternalMigrations,
      };
      if (form.serverIp.trim()) payload.serverIp = form.serverIp.trim();
      const proxyPort = Number(form.proxyPort);
      if (form.proxyPort.trim() && Number.isFinite(proxyPort) && proxyPort > 0 && proxyPort < 65536) {
        payload.proxyPort = Math.round(proxyPort);
      }
      const snap = Number(form.snapshotRetentionCount);
      if (form.snapshotRetentionCount.trim() && Number.isFinite(snap) && snap >= 1 && snap <= 100) {
        payload.snapshotRetentionCount = Math.round(snap);
      }
      const backup = Number(form.backupRetentionDays);
      if (form.backupRetentionDays.trim() && Number.isFinite(backup) && backup >= 1 && backup <= 365) {
        payload.backupRetentionDays = Math.round(backup);
      }
      const res = await patchSettings(payload);
      if (res.settings) {
        setSettings(res.settings);
        setForm(toForm(res.settings));
      } else {
        await load(true);
      }
      notify("设置已保存", "success");
      onChanged();
      void load(true);
    } catch (err) {
      const msg = errorMessage(err);
      setSaveError(msg);
      notify(msg, "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="deploy-settings-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-cyan-400/25 bg-cyan-400/[0.07] px-2.5 py-1 text-[11px] text-cyan-200">
            <Settings2 className="size-3.5" /> NEBULA Deploy 设置
          </span>
        </div>
        <Button type="button" variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} /> 刷新
        </Button>
      </div>

      <ErrorBanner message={error} onRetry={() => void load()} testId="deploy-settings-error" />

      {loading && !settings && !runtime ? (
        <LoadingBlock label="正在加载设置…" testId="deploy-settings-loading" />
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-5">
            {/* 设置表单 */}
            <PanelSection
              className="lg:col-span-3"
              title={
                <>
                  <Settings2 className="size-4 text-cyan-300" /> 基本设置
                </>
              }
              testId="deploy-settings-form-section"
            >
              <form className="space-y-3" onSubmit={(e) => void handleSave(e)}>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="ACME 邮箱" hint="用于 HTTPS 证书签发通知，例如 admin@example.com。">
                    <Input
                      data-testid="deploy-settings-acme-email"
                      placeholder="admin@example.com"
                      value={form.acmeEmail}
                      onChange={(e) => setForm((f) => ({ ...f, acmeEmail: e.target.value }))}
                      disabled={saving}
                    />
                  </Field>
                  <Field label="服务器 IP" hint="DNS A 记录应指向此 IP；用于域名检查与临时地址。">
                    <Input
                      data-testid="deploy-settings-server-ip"
                      placeholder="203.0.113.10"
                      value={form.serverIp}
                      onChange={(e) => setForm((f) => ({ ...f, serverIp: e.target.value }))}
                      disabled={saving}
                    />
                  </Field>
                  <Field label="代理端口" hint="临时地址与内置代理使用的端口（1–65535）。">
                    <Input
                      data-testid="deploy-settings-proxy-port"
                      type="number"
                      min={1}
                      max={65535}
                      placeholder="8080"
                      value={form.proxyPort}
                      onChange={(e) => setForm((f) => ({ ...f, proxyPort: e.target.value }))}
                      disabled={saving}
                    />
                  </Field>
                  <Field label="快照保留数量" hint="每个应用保留最近 N 个快照（1–100）。">
                    <Input
                      data-testid="deploy-settings-snapshot-retention"
                      type="number"
                      min={1}
                      max={100}
                      placeholder="5"
                      value={form.snapshotRetentionCount}
                      onChange={(e) => setForm((f) => ({ ...f, snapshotRetentionCount: e.target.value }))}
                      disabled={saving}
                    />
                  </Field>
                  <Field label="备份保留天数" hint="数据库每日备份保留天数（1–365）。">
                    <Input
                      data-testid="deploy-settings-backup-retention"
                      type="number"
                      min={1}
                      max={365}
                      placeholder="7"
                      value={form.backupRetentionDays}
                      onChange={(e) => setForm((f) => ({ ...f, backupRetentionDays: e.target.value }))}
                      disabled={saving}
                    />
                  </Field>
                </div>
                <div className="flex flex-col gap-2">
                  <Checkbox
                    checked={form.autoHttps}
                    onChange={(v) => setForm((f) => ({ ...f, autoHttps: v }))}
                    testId="deploy-settings-auto-https"
                    label="自动 HTTPS：域名 DNS 验证通过后自动签发并续期证书"
                    disabled={saving}
                  />
                  <Checkbox
                    checked={form.allowExternalMigrations}
                    onChange={(v) => setForm((f) => ({ ...f, allowExternalMigrations: v }))}
                    testId="deploy-settings-allow-external-migrations"
                    label="允许在外部数据库上执行迁移（默认拒绝，谨慎开启）"
                    disabled={saving}
                  />
                </div>
                <ErrorBanner message={saveError} testId="deploy-settings-save-error" />
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" size="sm" data-testid="deploy-settings-save" disabled={saving}>
                    {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />} 保存设置
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setForm(toForm(settings))}
                    disabled={saving}
                  >
                    重置
                  </Button>
                  {settings?.confirmTtlMinutes ? (
                    <span className="text-[11px] text-slate-500">确认请求有效期：{settings.confirmTtlMinutes} 分钟</span>
                  ) : null}
                </div>
              </form>
            </PanelSection>

            {/* 运行时信息 */}
            <PanelSection
              className="lg:col-span-2"
              title={
                <>
                  <Server className="size-4 text-cyan-300" /> 运行时环境
                </>
              }
              testId="deploy-runtime-section"
            >
              <div className="space-y-2 text-xs">
                <RuntimeRow label="运行时模式" value={runtime?.mode || "—"} />
                <RuntimeRow label="运行时后端" value={runtime?.backend || "—"} mono />
                <RuntimeRow
                  label="Fake 模式"
                  value={
                    runtime?.fake ? (
                      <span className="inline-flex items-center gap-1 text-amber-300">已启用（演示/测试）</span>
                    ) : (
                      <span className="text-slate-300">未启用</span>
                    )
                  }
                />
                <RuntimeRow
                  label="Docker 可用"
                  value={
                    runtime?.dockerAvailable ? (
                      <span className="inline-flex items-center gap-1 text-emerald-300"><CheckCircle2 className="size-3.5" /> 可用</span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-slate-400"><XCircle className="size-3.5" /> 不可用</span>
                    )
                  }
                />
                <RuntimeRow
                  label="systemd 可用"
                  value={
                    runtime?.systemdAvailable ? (
                      <span className="inline-flex items-center gap-1 text-emerald-300"><CheckCircle2 className="size-3.5" /> 可用</span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-slate-400"><XCircle className="size-3.5" /> 不可用</span>
                    )
                  }
                />
              </div>
              {!runtime?.dockerAvailable && !runtime?.systemdAvailable && !runtime?.fake ? (
                <InfoBanner tone="amber" className="mt-3">
                  当前没有可用的运行时后端，发布应用前请安装并启动 Docker，或以 root/免密 sudo 提供 systemd。
                </InfoBanner>
              ) : null}
              <div className="mt-3 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-[11px] leading-relaxed text-slate-500">
                设置项保存在插件自己的数据库中，所有修改都会写入审计日志。确认请求默认有效期可影响待确认列表的过期时间。
              </div>
            </PanelSection>
          </div>

          {/* 安装引导（v1）：让 AI 来做 */}
          <PanelSection
            title={
              <>
                <Bot className="size-4 text-cyan-300" /> 安装引导：让 AI 来做
              </>
            }
            testId="deploy-settings-onboarding"
          >
            <div className="space-y-2 text-[11.5px] leading-relaxed text-slate-400">
              <div>
                不用记命令：把部署令牌配置到本机后，AI 工具（Claude Code / Codex / WorkBuddy）就能按受控流程帮你构建、发布、回滚。
                在终端执行下面命令即可写入技能与 MCP 配置（也可运行 <code className="mono text-slate-200">scripts/install-deploy-ai.sh</code>）：
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <code
                  data-testid="deploy-install-ai-cmd"
                  className="mono min-w-0 flex-1 select-all break-all rounded-lg border border-white/[0.07] bg-black/30 px-2.5 py-1.5 text-[11px] text-cyan-100"
                >
                  nebula install-ai --server &lt;控制台地址&gt; --token ndt_...
                </code>
                <CopyButton
                  text="nebula install-ai --server <控制台地址> --token ndt_..."
                  label="复制命令"
                  testId="deploy-install-ai-copy"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <code
                  data-testid="deploy-ai-prompt-settings"
                  className="mono min-w-0 flex-1 select-all break-words rounded-lg border border-white/[0.07] bg-black/30 px-2.5 py-1.5 text-[11px] text-slate-200"
                >
                  {AI_DEPLOY_PROMPT}
                </code>
                <CopyButton text={AI_DEPLOY_PROMPT} label="复制提示词" testId="deploy-ai-prompt-settings-copy" />
              </div>
              <div className="text-[11px] text-slate-500">
                令牌在「令牌」页签创建（明文只显示一次）。AI 只能调用受控发布接口，不能 SSH、执行任意命令或写数据库；破坏性操作都会先进入「待确认」等你点击。
              </div>
            </div>
          </PanelSection>

          {/* 审计日志 */}
          <PanelSection
            title={
              <>
                <ScrollText className="size-4 text-cyan-300" /> 最近审计日志（{audit.length}）
              </>
            }
            testId="deploy-audit-section"
          >
            <ErrorBanner message={auditError} className="mb-2" />
            {audit.length === 0 ? (
              <div className="text-xs text-slate-500">暂无审计记录。</div>
            ) : (
              <div className="scrollbar-thin max-h-80 overflow-auto">
                <table className="w-full min-w-[640px] text-left text-xs">
                  <thead className="sticky top-0 bg-[#0b1224]/95 text-[10.5px] text-slate-500">
                    <tr className="border-b border-white/[0.07]">
                      <th className="px-2 py-1.5 font-medium">时间</th>
                      <th className="px-2 py-1.5 font-medium">操作</th>
                      <th className="px-2 py-1.5 font-medium">执行者</th>
                      <th className="px-2 py-1.5 font-medium">风险</th>
                      <th className="px-2 py-1.5 font-medium">结果</th>
                      <th className="px-2 py-1.5 font-medium">摘要</th>
                    </tr>
                  </thead>
                  <tbody>
                    {audit.map((row) => {
                      const risk = levelMeta(row.risk);
                      return (
                        <tr key={row.id} className="border-b border-white/[0.04] last:border-0">
                          <td className="whitespace-nowrap px-2 py-1.5 text-[10.5px] text-slate-500">{fmtTime(row.ts)}</td>
                          <td className="px-2 py-1.5 text-slate-300">
                            <div>{actionLabel(row.action)}</div>
                            <div className="mono text-[10px] text-slate-500">{row.action}</div>
                          </td>
                          <td className="px-2 py-1.5 text-slate-400">
                            <div>{row.actor || row.user || "—"}</div>
                            {row.tokenId ? <div className="mono text-[10px] text-slate-500">{row.tokenId}</div> : null}
                          </td>
                          <td className="px-2 py-1.5">{row.risk ? <StatusBadge meta={risk} /> : <span className="text-slate-500">—</span>}</td>
                          <td className="px-2 py-1.5">
                            {row.ok ? (
                              <span className="inline-flex items-center gap-1 text-emerald-300"><CheckCircle2 className="size-3.5" /> 成功</span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-rose-300"><XCircle className="size-3.5" /> 失败</span>
                            )}
                          </td>
                          <td className="max-w-[320px] break-words px-2 py-1.5 text-slate-300">{row.summary || "—"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </PanelSection>
        </>
      )}
    </div>
  );
}

function levelMeta(risk?: string | null) {
  if (risk === "auto") return { label: "自动", tone: "emerald" as const };
  if (risk === "confirm") return { label: "需确认", tone: "amber" as const };
  if (risk === "never") return { label: "禁止", tone: "rose" as const };
  return riskMeta(risk);
}

function RuntimeRow({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
      <span className="text-slate-500">{label}</span>
      <span className={cn("min-w-0 truncate text-right text-slate-200", mono && "mono text-[11px]")}>{value}</span>
    </div>
  );
}
