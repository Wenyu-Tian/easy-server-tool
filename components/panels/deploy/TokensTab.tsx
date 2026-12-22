"use client";

import * as React from "react";
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Copy,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { errorMessage } from "@/lib/api";
import { createToken, listTokens, revokeToken } from "@/lib/panels/deploy/api";
import {
  asArray,
  fmtTime,
  tokenTierMeta,
  type NotifyType,
  type TokenInfo,
} from "@/lib/panels/deploy/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { ErrorBanner, Field, InfoBanner, LoadingBlock, PanelSection, StatusBadge, selectClass } from "./shared";

export interface TokensTabProps {
  notify: (msg: string, type?: NotifyType) => void;
  onChanged: () => void;
  refreshTick: number;
}

const TIER_DESC: Record<string, string> = {
  reader: "只读工具：查看应用、日志、域名状态、数据库概览与只读查询、备份列表。",
  deployer: "默认：reader + 发布、回滚、绑定域名、手动备份、提交待确认操作。",
  admin: "管理员：额外允许创建令牌、删除应用、直接解绑域名（仍受确认约束）。",
};

export function TokensTab({ notify, onChanged, refreshTick }: TokensTabProps) {
  const [tokens, setTokens] = React.useState<TokenInfo[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");

  const [name, setName] = React.useState("");
  const [tier, setTier] = React.useState<"reader" | "deployer" | "admin">("deployer");
  const [expiresInDays, setExpiresInDays] = React.useState("90");
  const [creating, setCreating] = React.useState(false);
  const [createError, setCreateError] = React.useState("");

  const [plaintext, setPlaintext] = React.useState<string | null>(null);
  const [plaintextInfo, setPlaintextInfo] = React.useState<TokenInfo | null>(null);
  const [copied, setCopied] = React.useState(false);

  const [revokeTarget, setRevokeTarget] = React.useState<TokenInfo | null>(null);
  const [revokeBusy, setRevokeBusy] = React.useState(false);
  const [revokeError, setRevokeError] = React.useState("");

  const load = React.useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError("");
    try {
      const res = await listTokens();
      setTokens(asArray(res.tokens ?? res.items));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setCreateError("请输入令牌名称");
      return;
    }
    const days = Number(expiresInDays);
    if (!Number.isFinite(days) || days < 0 || days > 3650) {
      setCreateError("有效期必须在 0 到 3650 天之间（0 表示默认 90 天）");
      return;
    }
    setCreating(true);
    setCreateError("");
    try {
      const res = await createToken({ name: name.trim(), tier, apps: ["*"], expiresInDays: days || 90 });
      if (res.token) {
        setPlaintext(res.token);
        setPlaintextInfo(res.info || null);
        setCopied(false);
      }
      setName("");
      notify(`令牌 ${name.trim()} 已创建，请立即复制保存明文`, "success");
      await load(true);
      onChanged();
    } catch (err) {
      const msg = errorMessage(err);
      setCreateError(msg);
      notify(msg, "error");
    } finally {
      setCreating(false);
    }
  };

  const copyPlaintext = async () => {
    if (!plaintext) return;
    try {
      await navigator.clipboard.writeText(plaintext);
      setCopied(true);
      notify("已复制到剪贴板", "success");
    } catch {
      setCopied(false);
      notify("无法访问剪贴板，请手动选择文本复制", "error");
    }
  };

  const closePlaintext = () => {
    setPlaintext(null);
    setPlaintextInfo(null);
    setCopied(false);
  };

  const handleRevoke = async () => {
    if (!revokeTarget) return;
    setRevokeBusy(true);
    setRevokeError("");
    try {
      await revokeToken(revokeTarget.id);
      notify(`令牌 ${revokeTarget.name || revokeTarget.id} 已撤销`, "success");
      setRevokeTarget(null);
      await load(true);
      onChanged();
    } catch (err) {
      const msg = errorMessage(err);
      setRevokeError(msg);
      notify(msg, "error");
    } finally {
      setRevokeBusy(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="deploy-tokens-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-cyan-400/25 bg-cyan-400/[0.07] px-2.5 py-1 text-[11px] text-cyan-200">
            <KeyRound className="size-3.5" /> 共 <span className="mono font-semibold text-slate-200">{tokens.length}</span> 个令牌
          </span>
        </div>
        <Button type="button" variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} /> 刷新
        </Button>
      </div>

      {/* 明文一次性展示 */}
      {plaintext ? (
        <PanelSection
          className="relative overflow-hidden border-amber-400/35 bg-amber-400/[0.04]"
          testId="deploy-token-plaintext"
        >
          <div className="pointer-events-none absolute inset-x-8 top-0 h-px bg-gradient-to-r from-transparent via-amber-400/70 to-transparent" />
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-300" />
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold text-amber-100">请立即复制并妥善保存此令牌明文</div>
              <div className="mt-0.5 text-[11px] leading-relaxed text-amber-200/80">
                令牌明文只会显示这一次，关闭或刷新后将无法再次查看。服务端只保存哈希值。
              </div>
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <code
                  data-testid="deploy-token-plaintext-value"
                  className="mono min-w-0 flex-1 select-all break-all rounded-lg border border-amber-400/30 bg-black/40 px-3 py-2 text-xs text-amber-100"
                >
                  {plaintext}
                </code>
                <Button type="button" variant="secondary" size="sm" onClick={() => void copyPlaintext()} data-testid="deploy-token-copy">
                  {copied ? <CheckCircle2 className="size-3.5 text-emerald-300" /> : <Copy className="size-3.5" />}
                  {copied ? "已复制" : "复制令牌"}
                </Button>
              </div>
              <div className="mt-2 text-[11px] text-amber-200/70">
                提示：在终端中设置环境变量 <code className="mono">NEBULA_DEPLOY_TOKEN=...</code>，或让 AI 使用该令牌调用部署接口。
                {plaintextInfo?.name ? `（名称：${plaintextInfo.name} · 权限档：${plaintextInfo.tier || "—"}）` : ""}
              </div>
              <div className="mt-2">
                <Button type="button" variant="outline" size="sm" onClick={closePlaintext} data-testid="deploy-token-plaintext-close">
                  我已保存，关闭
                </Button>
              </div>
            </div>
          </div>
        </PanelSection>
      ) : null}

      {/* 创建表单 */}
      <PanelSection
        title={
          <>
            <Plus className="size-4 text-cyan-300" /> 创建部署令牌
          </>
        }
        testId="deploy-token-create-section"
      >
        <form className="space-y-3" onSubmit={(e) => void handleCreate(e)}>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="令牌名称">
              <Input
                data-testid="deploy-token-name"
                placeholder="例如 cursor-agent"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={creating}
                maxLength={64}
              />
            </Field>
            <Field label="权限档" hint={TIER_DESC[tier]}>
              <select
                className={selectClass}
                data-testid="deploy-token-tier"
                value={tier}
                onChange={(e) => setTier(e.target.value as "reader" | "deployer" | "admin")}
                disabled={creating}
              >
                <option value="reader">reader（只读）</option>
                <option value="deployer">deployer（默认）</option>
                <option value="admin">admin（管理员）</option>
              </select>
            </Field>
            <Field label="有效期（天）" hint="默认 90 天；范围 0–3650。">
              <Input
                data-testid="deploy-token-expiry"
                type="number"
                min={0}
                max={3650}
                value={expiresInDays}
                onChange={(e) => setExpiresInDays(e.target.value)}
                disabled={creating}
              />
            </Field>
          </div>
          <ErrorBanner message={createError} testId="deploy-token-create-error" />
          <Button type="submit" size="sm" data-testid="deploy-token-create-submit" disabled={creating}>
            {creating ? <Loader2 className="size-3.5 animate-spin" /> : <KeyRound className="size-3.5" />} 创建令牌
          </Button>
        </form>
      </PanelSection>

      <ErrorBanner message={error} onRetry={() => void load()} testId="deploy-tokens-error" />

      {loading && tokens.length === 0 ? (
        <LoadingBlock label="正在加载令牌列表…" testId="deploy-tokens-loading" />
      ) : tokens.length === 0 ? (
        <div className="glass-subtle flex min-h-[140px] flex-col items-center justify-center gap-1.5 rounded-2xl px-4 text-center" data-testid="deploy-tokens-empty">
          <KeyRound className="size-5 text-slate-500" />
          <div className="text-sm text-slate-300">还没有部署令牌</div>
          <div className="text-xs text-slate-500">为 AI 工具创建一个令牌，它只能调用受控的发布接口。</div>
        </div>
      ) : (
        <div className="space-y-2">
          {tokens.map((t) => {
            const tierMeta = tokenTierMeta(t.tier);
            const revoked = Boolean(t.revokedAt);
            const expired = Boolean(t.expired);
            const active = !revoked && !expired;
            const prefix = t.tokenPrefix || t.prefix || "";
            const apps = asArray(t.scopes?.applications);
            return (
              <div key={t.id} className="glass-subtle rounded-2xl px-3.5 py-3" data-testid={`deploy-token-row-${t.id}`}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-semibold text-slate-100">{t.name || t.id}</span>
                      <StatusBadge meta={tierMeta} />
                      {revoked ? (
                        <span className="rounded-full border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[11px] text-slate-400">已撤销</span>
                      ) : expired ? (
                        <span className="rounded-full border border-amber-400/30 bg-amber-400/[0.08] px-2 py-0.5 text-[11px] text-amber-300">已过期</span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400/30 bg-emerald-400/[0.08] px-2 py-0.5 text-[11px] text-emerald-300">
                          <ShieldCheck className="size-3" /> 有效
                        </span>
                      )}
                    </div>
                    <div className="mono mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-400">
                      {prefix ? <span className="text-cyan-200">{prefix}…</span> : null}
                      {t.user ? <span>用户 {t.user}</span> : null}
                      <span>应用范围：{apps.length > 0 ? apps.join(", ") : "*"}</span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] text-slate-500">
                      <span>创建 {fmtTime(t.createdAt)}</span>
                      <span>过期 {t.expiresAt ? fmtTime(t.expiresAt) : "永不过期"}</span>
                      <span>最近使用 {t.lastUsedAt ? fmtTime(t.lastUsedAt) : "从未"}</span>
                      {revoked ? <span>撤销 {fmtTime(t.revokedAt)}</span> : null}
                      <span className="mono">{t.id}</span>
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid={`deploy-token-revoke-btn-${t.id}`}
                    onClick={() => {
                      setRevokeError("");
                      setRevokeTarget(t);
                    }}
                    disabled={!active}
                  >
                    <Ban className="size-3.5" /> 撤销
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Dialog open={Boolean(revokeTarget)} onOpenChange={(open) => { if (!open && !revokeBusy) setRevokeTarget(null); }}>
        <DialogContent className="max-w-md" data-testid="deploy-token-revoke-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <AlertTriangle className="size-4 text-rose-300" /> 撤销部署令牌
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <div className="text-xs leading-relaxed text-slate-300">
              确定要撤销令牌 <span className="font-semibold text-slate-100">{revokeTarget?.name || revokeTarget?.id}</span> 吗？
              撤销后使用该令牌的 AI 工具将立即无法访问。
            </div>
            <InfoBanner tone="amber">撤销操作不可恢复。</InfoBanner>
            <ErrorBanner message={revokeError} testId="deploy-token-revoke-error" />
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setRevokeTarget(null)} disabled={revokeBusy}>取消</Button>
            <Button
              type="button"
              variant="destructive"
              data-testid="deploy-token-revoke-confirm"
              onClick={() => void handleRevoke()}
              disabled={revokeBusy}
            >
              {revokeBusy ? <Loader2 className="size-4 animate-spin" /> : <Ban className="size-4" />} 确认撤销
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
