"use client";

import * as React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Globe,
  Link2,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Unplug,
  XCircle,
} from "lucide-react";
import { errorMessage } from "@/lib/api";
import {
  bindDomain,
  checkDomain,
  listApps,
  listDomains,
  unbindDomain,
} from "@/lib/panels/deploy/api";
import {
  asArray,
  domainStatusMeta,
  fmtTime,
  type AppSummary,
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

  const load = React.useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError("");
    try {
      const [dRes, aRes] = await Promise.all([listDomains(), listApps()]);
      setDomains(asArray(dRes.items));
      setApps(asArray(aRes.apps ?? aRes.items));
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
              绑定后需将域名 A 记录指向服务器 IP，再点击「检查」完成 DNS 验证与证书签发。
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
          <div className="text-xs text-slate-500">使用上方表单为应用绑定域名并启用 HTTPS。</div>
        </div>
      ) : (
        <div className="space-y-2.5">
          {domains.map((d) => {
            const meta = domainStatusMeta(d.status);
            const cert = d.cert || {};
            const resolved = asArray(d.resolvedIps);
            const busy = busyId === d.id;
            return (
              <div key={d.id} className="glass-subtle rounded-2xl p-3.5" data-testid={`deploy-domain-row-${d.id}`}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="mono truncate text-sm font-semibold text-slate-100">{d.domain || d.id}</span>
                      <StatusBadge meta={meta} testId={`deploy-domain-status-${d.id}`} />
                      {d.dnsOk ? (
                        <span className="inline-flex items-center gap-1 text-[10.5px] text-emerald-300">
                          <CheckCircle2 className="size-3" /> DNS 正常
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[10.5px] text-amber-300">
                          <XCircle className="size-3" /> DNS 未就绪
                        </span>
                      )}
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
                      disabled={busy}
                    >
                      {busy ? <Loader2 className="size-3.5 animate-spin" /> : <ShieldCheck className="size-3.5" />} 检查
                    </Button>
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
                      cert.issued
                        ? `${cert.issuer || "证书"}${cert.expiresAt ? ` · 到期 ${fmtTime(cert.expiresAt)}` : ""}`
                        : "未签发"
                    }
                  />
                  <DomainCell label="域名 ID" value={d.id} mono />
                </div>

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

function DomainCell({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
      <div className="text-[10.5px] text-slate-500">{label}</div>
      <div className={cn("mt-0.5 break-all text-slate-200", mono && "mono text-[11px]")}>{value}</div>
    </div>
  );
}
