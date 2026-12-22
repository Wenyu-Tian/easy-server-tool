"use client";

import * as React from "react";
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Globe,
  Info,
  Link2,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Unplug,
  XCircle,
} from "lucide-react";
import { describeEndpointError, errorMessage } from "@/lib/api";
import {
  bindDomain,
  checkDomain,
  getSettings,
  listApps,
  listDomains,
  renewDomain,
  unbindDomain,
} from "@/lib/panels/deploy/api";
import {
  asArray,
  domainStatusMeta,
  fmtTime,
  type AppSummary,
  type DeploySettings,
  type DomainInfo,
  type NotifyType,
} from "@/lib/panels/deploy/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { Checkbox, ErrorBanner, Field, InfoBanner, LoadingBlock, PanelSection, StatusBadge, selectClass } from "./shared";

export interface DomainsTabProps {
  notify: (msg: string, type?: NotifyType) => void;
  onChanged: () => void;
  refreshTick: number;
}

export function DomainsTab({ notify, onChanged, refreshTick }: DomainsTabProps) {
  const [domains, setDomains] = React.useState<DomainInfo[]>([]);
  const [apps, setApps] = React.useState<AppSummary[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const [busyId, setBusyId] = React.useState<string | null>(null);

  const [appId, setAppId] = React.useState("");
  const [domain, setDomain] = React.useState("");
  const [www, setWww] = React.useState(false);
  const [confirmBind, setConfirmBind] = React.useState(false);
  const [bindBusy, setBindBusy] = React.useState(false);
  const [bindError, setBindError] = React.useState("");

  const [unbindTarget, setUnbindTarget] = React.useState<DomainInfo | null>(null);
  const [unbindAck, setUnbindAck] = React.useState(false);
  const [unbindBusy, setUnbindBusy] = React.useState(false);
  const [unbindError, setUnbindError] = React.useState("");
  const [renewBusyId, setRenewBusyId] = React.useState<string | null>(null);
  const [serverIp, setServerIp] = React.useState("");

  const load = React.useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError("");
    try {
      const [dRes, aRes, sRes] = await Promise.all([
        listDomains(),
        listApps(),
        getSettings().catch(() => ({ settings: null as DeploySettings | null })),
      ]);
      setDomains(asArray(dRes.items));
      setApps(asArray(aRes.apps ?? aRes.items));
      const ip = sRes?.settings?.serverIp || "";
      if (ip) setServerIp(ip);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load, refreshTick]);

  React.useEffect(() => {
    // 默认选中第一个应用
    if (!appId && apps.length > 0) setAppId(apps[0].appId);
  }, [apps, appId]);

  const appName = (id?: string) => {
    if (!id) return "—";
    const found = apps.find((a) => a.appId === id);
    return found?.name || id;
  };

  const handleBind = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!appId) {
      setBindError("请选择要绑定的应用");
      return;
    }
    if (!domain.trim()) {
      setBindError("请输入域名");
      return;
    }
    if (!confirmBind) {
      setBindError("请勾选确认项");
      return;
    }
    setBindBusy(true);
    setBindError("");
    try {
      const res = await bindDomain({ appId, domain: domain.trim(), www, confirm: true });
      notify(`域名 ${res.domain?.domain || domain.trim()} 已绑定`, "success");
      setDomain("");
      setWww(false);
      setConfirmBind(false);
      await load(true);
      onChanged();
    } catch (err) {
      const msg = errorMessage(err);
      setBindError(msg);
      notify(msg, "error");
    } finally {
      setBindBusy(false);
    }
  };

  const handleCheck = async (d: DomainInfo) => {
    if (!d.appId || !d.domain) return;
    setBusyId(d.id);
    try {
      const res = await checkDomain({ appId: d.appId, domain: d.domain });
      const st = res.domain?.status || "unknown";
      notify(`域名检查完成：${d.domain}（${domainStatusMeta(st).label}）`, st === "active" ? "success" : "info");
      await load(true);
      onChanged();
    } catch (err) {
      notify(errorMessage(err), "error");
    } finally {
      setBusyId(null);
    }
  };

  const openUnbind = (d: DomainInfo) => {
    setUnbindTarget(d);
    setUnbindAck(false);
    setUnbindError("");
  };

  const handleRenew = async (d: DomainInfo) => {
    if (!d.appId || !d.domain) return;
    setRenewBusyId(d.id);
    try {
      const res = await renewDomain({ appId: d.appId, domain: d.domain });
      if (res.ok === false) {
        notify(res.message || "手动续期请求未执行", "info");
      } else {
        const st = res.domain?.status || "active";
        notify(`域名 ${d.domain} 续期状态：${domainStatusMeta(st).label}`, st === "active" ? "success" : "info");
      }
      await load(true);
      onChanged();
    } catch (err) {
      notify(describeEndpointError(err, "/console/domains/renew"), "error");
    } finally {
      setRenewBusyId(null);
    }
  };

  const handleUnbind = async () => {
    if (!unbindTarget?.appId || !unbindTarget.domain) return;
    setUnbindBusy(true);
    setUnbindError("");
    try {
      await unbindDomain({ appId: unbindTarget.appId, domain: unbindTarget.domain });
      notify(`域名 ${unbindTarget.domain} 已解绑`, "success");
      setUnbindTarget(null);
      await load(true);
      onChanged();
    } catch (err) {
      const msg = errorMessage(err);
      setUnbindError(msg);
      notify(msg, "error");
    } finally {
      setUnbindBusy(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="deploy-domains-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-cyan-400/25 bg-cyan-400/[0.07] px-2.5 py-1 text-[11px] text-cyan-200">
            <Globe className="size-3.5" /> 共 <span className="mono font-semibold text-slate-200">{domains.length}</span> 个域名
          </span>
        </div>
        <Button type="button" variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} /> 刷新
        </Button>
      </div>

      <ErrorBanner message={error} onRetry={() => void load()} testId="deploy-domains-error" />

      {/* 绑定表单 */}
      <PanelSection
        title={
          <>
            <Link2 className="size-4 text-cyan-300" /> 绑定域名
          </>
        }
        testId="deploy-domain-bind-section"
      >
        <form className="space-y-3" onSubmit={(e) => void handleBind(e)}>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="应用">
              <select
                className={selectClass}
                data-testid="deploy-domain-app-select"
                value={appId}
                onChange={(e) => setAppId(e.target.value)}
                disabled={bindBusy || apps.length === 0}
              >
                {apps.length === 0 ? <option value="">暂无应用</option> : null}
                {apps.map((a) => (
                  <option key={a.appId} value={a.appId}>
                    {a.name || a.appId}（{a.appId}）
                  </option>
                ))}
              </select>
            </Field>
            <Field label="域名" className="sm:col-span-2">
              <Input
                data-testid="deploy-domain-input"
                placeholder="app.example.com"
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
                disabled={bindBusy}
              />
            </Field>
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <Checkbox
              checked={www}
              onChange={setWww}
              testId="deploy-domain-www"
              label="同时绑定 www 子域名"
              disabled={bindBusy}
            />
            <Checkbox
              checked={confirmBind}
              onChange={setConfirmBind}
              testId="deploy-domain-bind-confirm"
              label="我确认绑定该域名并申请 HTTPS 证书"
              disabled={bindBusy}
            />
          </div>
          <ErrorBanner message={bindError} testId="deploy-domain-bind-error" />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" data-testid="deploy-domain-bind-submit" disabled={bindBusy || !confirmBind || !domain.trim() || !appId}>
              {bindBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Link2 className="size-3.5" />} 绑定域名
            </Button>
            <span className="text-[11px] text-slate-500">
              绑定后需将域名 A 记录指向服务器 IP{serverIp ? `（${serverIp}）` : ""}，再点击「检查」完成 DNS 验证与证书签发。
            </span>
          </div>
        </form>
      </PanelSection>

      {loading && domains.length === 0 ? (
        <LoadingBlock label="正在加载域名列表…" testId="deploy-domains-loading" />
      ) : domains.length === 0 ? (
        <div className="glass-subtle flex min-h-[120px] flex-col items-center justify-center gap-1.5 rounded-2xl px-4 text-center" data-testid="deploy-domains-empty">
          <Globe className="size-5 text-slate-500" />
          <div className="text-sm text-slate-300">还没有绑定域名</div>
          <div className="max-w-md text-xs leading-relaxed text-slate-400">
            使用上方表单为应用绑定域名并启用 HTTPS；也可以让 AI 调用 bind_domain 发起绑定，你只需要在「待确认」里点击确认，并按页面指引配置 DNS 解析。
          </div>
        </div>
      ) : (
        <div className="space-y-2.5">
          {domains.map((d) => {
            const meta = domainStatusMeta(d.status);
            const cert = d.cert || {};
            const resolved = asArray(d.resolvedIps);
            const busy = busyId === d.id;
            const renewingBusy = renewBusyId === d.id;
            const certExpiresAt = cert.expiresAt || d.certExpiresAt || "";
            const expMs = certExpiresAt ? Date.parse(certExpiresAt) : NaN;
            const daysLeft = Number.isFinite(expMs) ? Math.floor((expMs - Date.now()) / 86400000) : null;
            const certIssued = Boolean(cert.issued || certExpiresAt);
            const certUrgent = daysLeft !== null && daysLeft <= 30;
            const certExpired = daysLeft !== null && daysLeft < 0;
            const renewing = d.status === "renewing" || Boolean(cert.renewing);
            const dnsGuide = d.dns || null;
            const expectedIp =
              dnsGuide?.recordValue ||
              (dnsGuide?.expected ? (/\b\d{1,3}(?:\.\d{1,3}){3}\b/.exec(dnsGuide.expected)?.[0] || dnsGuide.expected) : "") ||
              serverIp ||
              "（服务器 IP，见「设置」页签）";
            const recordName = dnsGuide?.recordName || d.domain || "";
            const recordType = dnsGuide?.recordType || "A";
            return (
              <div key={d.id} className="glass-subtle rounded-2xl p-3.5" data-testid={`deploy-domain-row-${d.id}`}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="mono truncate text-sm font-semibold text-slate-100">{d.domain || d.id}</span>
                      <StatusBadge meta={meta} testId={`deploy-domain-status-${d.id}`} />
                      {d.dnsOk ? (
                        <span data-testid={`deploy-domain-dns-ok-${d.id}`} className="inline-flex items-center gap-1 text-[10.5px] text-emerald-300">
                          <CheckCircle2 className="size-3" /> DNS 正常
                        </span>
                      ) : (
                        <span data-testid={`deploy-domain-dns-pending-${d.id}`} className="inline-flex items-center gap-1 text-[10.5px] text-amber-300">
                          <XCircle className="size-3" /> DNS 未就绪
                        </span>
                      )}
                      {renewing ? (
                        <span data-testid={`deploy-domain-renewing-${d.id}`} className="inline-flex items-center gap-1 rounded-full border border-sky-400/30 bg-sky-400/10 px-1.5 py-0.5 text-[10px] text-sky-200">
                          <Loader2 className="size-3 animate-spin" /> 证书续期中
                        </span>
                      ) : null}
                      {certUrgent && !renewing ? (
                        <span data-testid={`deploy-domain-cert-expiring-${d.id}`} className="inline-flex items-center gap-1 rounded-full border border-amber-400/35 bg-amber-400/10 px-1.5 py-0.5 text-[10px] text-amber-200">
                          <CalendarClock className="size-3" /> {certExpired ? "证书已过期" : `证书 ${daysLeft} 天后到期`}
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-400">
                      <span>应用：{appName(d.appId)}</span>
                      <span>解析 IP：{resolved.length > 0 ? resolved.join(", ") : "—"}</span>
                      <span>最近检查：{fmtTime(d.lastCheckAt)}</span>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      data-testid={`deploy-domain-check-btn-${d.id}`}
                      onClick={() => void handleCheck(d)}
                      disabled={busy || renewingBusy}
                    >
                      {busy ? <Loader2 className="size-3.5 animate-spin" /> : <ShieldCheck className="size-3.5" />} 检查
                    </Button>
                    {certIssued ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid={`deploy-domain-renew-btn-${d.id}`}
                        onClick={() => void handleRenew(d)}
                        disabled={renewingBusy || busy || renewing}
                        title="手动触发证书续期（到期前 30 天内也会自动续期）"
                      >
                        {renewingBusy ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />} 续期
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid={`deploy-domain-unbind-btn-${d.id}`}
                      onClick={() => openUnbind(d)}
                    >
                      <Unplug className="size-3.5" /> 解绑
                    </Button>
                  </div>
                </div>

                <div className="mt-2 grid gap-2 text-[11px] sm:grid-cols-2 lg:grid-cols-4">
                  <DomainCell label="HTTPS 地址" value={d.httpsUrl || "—"} mono />
                  <DomainCell label="HTTP 地址" value={d.httpUrl || "—"} mono />
                  <DomainCell
                    label="证书"
                    value={
                      certIssued
                        ? `${cert.issuer || "证书"}${certExpiresAt ? ` · 到期 ${fmtTime(certExpiresAt)}` : ""}${
                            daysLeft !== null ? `（${daysLeft < 0 ? "已过期" : `剩余 ${daysLeft} 天`}）` : ""
                          }`
                        : "未签发"
                    }
                    testId={`deploy-domain-cert-${d.id}`}
                  />
                  <DomainCell label="域名 ID" value={d.id} mono />
                </div>

                {/* 证书续期状态/到期提示（v1） */}
                {certIssued ? (
                  <div
                    data-testid={`deploy-domain-renew-state-${d.id}`}
                    className={cn(
                      "mt-2 flex flex-wrap items-center gap-1.5 rounded-xl border px-3 py-1.5 text-[11px]",
                      certExpired || d.status === "issue_error"
                        ? "border-rose-400/30 bg-rose-500/[0.07] text-rose-100"
                        : renewing
                          ? "border-sky-400/30 bg-sky-400/[0.07] text-sky-100"
                          : certUrgent
                            ? "border-amber-400/30 bg-amber-400/[0.06] text-amber-100"
                            : "border-emerald-400/25 bg-emerald-400/[0.05] text-emerald-100",
                    )}
                  >
                    <CalendarClock className="size-3.5 shrink-0" />
                    {renewing
                      ? "证书正在续期：续期完成后状态会回到「已启用」。"
                      : certExpired
                        ? "证书已过期，HTTPS 可能无法访问；请检查 80 端口可达后点击「续期」或「检查」。"
                        : certUrgent
                          ? `证书将在 ${daysLeft} 天内到期：系统每日会自动续期（到期前 30 天起），也可点击「续期」立即尝试。`
                          : `证书有效：距到期还有 ${daysLeft ?? "—"} 天，到期前 30 天内自动续期。`}
                    {certExpiresAt ? <span className="mono text-slate-400">到期时间 {fmtTime(certExpiresAt)}</span> : null}
                    {cert.lastRenewedAt ? <span className="text-slate-400">最近续期 {fmtTime(cert.lastRenewedAt)}</span> : null}
                  </div>
                ) : null}

                {/* DNS 配置指引（v1）：未 active 时给出逐步操作说明 */}
                {d.status !== "active" && d.status !== "unbound" ? (
                  <div
                    data-testid={`deploy-domain-dns-guide-${d.id}`}
                    className="mt-2 rounded-xl border border-cyan-400/20 bg-cyan-400/[0.04] px-3 py-2 text-[11px] leading-relaxed text-cyan-50"
                  >
                    <div className="mb-1 flex items-center gap-1.5 font-semibold text-cyan-100">
                      <Info className="size-3.5" /> DNS 配置指引（在域名服务商后台添加以下解析记录）
                    </div>
                    <div className="grid gap-1 sm:grid-cols-3">
                      <span>
                        记录类型：<span className="mono text-slate-100">{recordType}</span>
                      </span>
                      <span>
                        主机记录：<span className="mono text-slate-100">{recordName}</span>
                      </span>
                      <span>
                        记录值：<span className="mono text-slate-100">{expectedIp}</span>
                      </span>
                    </div>
                    <div className="mt-1 text-cyan-100/80">
                      保存解析后通常需要几分钟生效，然后点击「检查」验证 DNS 并自动申请 HTTPS 证书。当前解析：
                      <span className="mono">{resolved.length > 0 ? resolved.join(", ") : "无"}</span>
                    </div>
                    {dnsGuide?.check ? <div className="mt-0.5 text-cyan-100/70">{dnsGuide.check}</div> : null}
                  </div>
                ) : null}

                {d.hint ? (
                  <InfoBanner
                    tone={d.status === "dns_error" || d.status === "issue_error" ? "rose" : d.status === "active" ? "emerald" : "cyan"}
                    className="mt-2"
                  >
                    {d.hint}
                  </InfoBanner>
                ) : null}
                {d.lastError ? (
                  <div className="mt-2 flex items-start gap-1.5 rounded-xl border border-rose-400/25 bg-rose-500/[0.07] px-3 py-1.5 text-[11px] text-rose-100">
                    <AlertTriangle className="mt-0.5 size-3 shrink-0 text-rose-300" />
                    <span className="break-words">{d.lastError}</span>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      {/* 解绑确认 */}
      <Dialog open={Boolean(unbindTarget)} onOpenChange={(open) => { if (!open && !unbindBusy) setUnbindTarget(null); }}>
        <DialogContent className="max-w-md" data-testid="deploy-domain-unbind-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <AlertTriangle className="size-4 text-rose-300" /> 解绑域名
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <div className="text-xs leading-relaxed text-slate-300">
              确定要解绑域名 <span className="mono font-semibold text-slate-100">{unbindTarget?.domain}</span> 吗？解绑后将停止该域名的 HTTPS 访问。
            </div>
            <InfoBanner tone="amber">解绑不可撤销，如需恢复需重新绑定并签发证书。</InfoBanner>
            <Checkbox
              checked={unbindAck}
              onChange={setUnbindAck}
              testId="deploy-domain-unbind-ack"
              label="我已知晓：解绑后该域名将无法访问此应用。"
            />
            <ErrorBanner message={unbindError} testId="deploy-domain-unbind-error" />
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setUnbindTarget(null)} disabled={unbindBusy}>取消</Button>
            <Button
              type="button"
              variant="destructive"
              data-testid="deploy-domain-unbind-confirm"
              onClick={() => void handleUnbind()}
              disabled={!unbindAck || unbindBusy}
            >
              {unbindBusy ? <Loader2 className="size-4 animate-spin" /> : <Unplug className="size-4" />} 确认解绑
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function DomainCell({ label, value, mono, testId }: { label: string; value: string; mono?: boolean; testId?: string }) {
  return (
    <div className="min-w-0 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
      <div className="text-[10.5px] text-slate-500">{label}</div>
      <div data-testid={testId} className={cn("mt-0.5 break-all text-slate-200", mono && "mono text-[11px]")}>{value}</div>
    </div>
  );
}
