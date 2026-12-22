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
  RotateCw,
  ShieldCheck,
} from "lucide-react";
import { describeEndpointError, errorMessage } from "@/lib/api";
import { createToken, isUnsupportedError, listApps, listTokens, revokeToken, rotateToken } from "@/lib/panels/deploy/api";
import {
  TOKEN_ACTION_OPTIONS,
  asArray,
  fmtTime,
  tokenTierMeta,
  type AppSummary,
  type DeployFeatures,
  type NotifyType,
  type TokenInfo,
} from "@/lib/panels/deploy/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { Checkbox, ErrorBanner, Field, InfoBanner, LoadingBlock, PanelSection, StatusBadge, selectClass } from "./shared";

export interface TokensTabProps {
  notify: (msg: string, type?: NotifyType) => void;
  onChanged: () => void;
  refreshTick: number;
  /** 后端能力标记（如 tokenRotate）；默认仍展示轮换按钮，未支持时优雅提示。 */
  features?: DeployFeatures;
  /** 应用列表（作用域多选；为 null 时仅允许“全部应用”）。 */
  apps?: AppSummary[] | null;
}

const EXPIRY_PRESETS: { days: number; label: string }[] = [
  { days: 7, label: "7 天" },
  { days: 30, label: "30 天" },
  { days: 90, label: "90 天（默认）" },
  { days: 365, label: "365 天" },
];

const ACTION_DEFAULTS: Record<string, string[]> = {
  reader: ["read"],
  deployer: ["read", "deploy", "db", "domain", "upload", "migrate", "usage", "images"],
  admin: ["read", "deploy", "db", "domain", "upload", "migrate", "usage", "images", "admin"],
};

const TIER_DESC: Record<string, string> = {
  reader: "只读工具：查看应用、日志、域名状态、数据库概览与只读查询、备份列表。",
  deployer: "默认：reader + 发布、回滚、绑定域名、手动备份、提交待确认操作。",
  admin: "管理员：额外允许创建令牌、删除应用、直接解绑域名（仍受确认约束）。",
};

export function TokensTab({ notify, onChanged, refreshTick, apps }: TokensTabProps) {
  void apps;
  const [tokens, setTokens] = React.useState<TokenInfo[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const [appList, setAppList] = React.useState<AppSummary[]>([]);

  const [name, setName] = React.useState("");
  const [tier, setTier] = React.useState<"reader" | "deployer" | "admin">("deployer");
  const [expiresInDays, setExpiresInDays] = React.useState("90");
  const [noExpiry, setNoExpiry] = React.useState(false);
  const [scopeMode, setScopeMode] = React.useState<"all" | "selected">("all");
  const [selectedApps, setSelectedApps] = React.useState<Set<string>>(() => new Set());
  const [selectedActions, setSelectedActions] = React.useState<Set<string>>(() => new Set(ACTION_DEFAULTS.deployer));
  const [creating, setCreating] = React.useState(false);
  const [createError, setCreateError] = React.useState("");
  const [scopeNotice, setScopeNotice] = React.useState("");

  const [plaintext, setPlaintext] = React.useState<string | null>(null);
  const [plaintextInfo, setPlaintextInfo] = React.useState<TokenInfo | null>(null);
  const [plaintextReason, setPlaintextReason] = React.useState<"created" | "rotated">("created");
  const [copied, setCopied] = React.useState(false);

  const [revokeTarget, setRevokeTarget] = React.useState<TokenInfo | null>(null);
  const [revokeBusy, setRevokeBusy] = React.useState(false);
  const [revokeError, setRevokeError] = React.useState("");

  const [rotateTarget, setRotateTarget] = React.useState<TokenInfo | null>(null);
  const [rotateBusy, setRotateBusy] = React.useState(false);
  const [rotateError, setRotateError] = React.useState("");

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

  // 应用列表用于作用域多选（失败不阻断令牌页签）。
  React.useEffect(() => {
    listApps()
      .then((res) => setAppList(asArray(res.apps ?? res.items)))
      .catch(() => setAppList([]));
  }, [refreshTick]);

  const changeTier = (next: "reader" | "deployer" | "admin") => {
    setTier(next);
    setSelectedActions(new Set(ACTION_DEFAULTS[next] || ["read"]));
    setScopeNotice("");
  };

  const toggleAction = (key: string, next: boolean) => {
    setSelectedActions((cur) => {
      const s = new Set(cur);
      if (next) s.add(key);
      else s.delete(key);
      return s;
    });
    setScopeNotice("");
  };

  const toggleApp = (id: string, next: boolean) => {
    setSelectedApps((cur) => {
      const s = new Set(cur);
      if (next) s.add(id);
      else s.delete(id);
      return s;
    });
  };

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
    if (!noExpiry && (!Number.isFinite(days) || days < 0 || days > 3650)) {
      setCreateError("有效期必须在 0 到 3650 天之间（默认 90 天）");
      return;
    }
    if (selectedActions.size === 0) {
      setCreateError("请至少选择一项作用域动作");
      return;
    }
    if (scopeMode === "selected" && selectedApps.size === 0) {
      setCreateError("请至少选择一个允许访问的应用（或改选“全部应用”）");
      return;
    }
    setCreating(true);
    setCreateError("");
    try {
      const appsScope = scopeMode === "selected" ? Array.from(selectedApps) : ["*"];
      const actions = Array.from(selectedActions);
      // 基础创建参数（兼容 MVP / v1 后端）：tier 决定基础权限，actions 为 v1 细化作用域。
      const res = await createToken({
        name: name.trim(),
        tier,
        apps: appsScope,
        expiresInDays: noExpiry ? 0 : days || 90,
        noExpiry,
        actions,
      });
      if (res.token) {
        setPlaintext(res.token);
        setPlaintextInfo(res.info || null);
        setPlaintextReason("created");
        setCopied(false);
      }
      const createdName = name.trim();
      setName("");
      notify(`令牌 ${createdName} 已创建，请立即复制保存明文`, "success");
      if (tier !== "admin" || actions.length !== ACTION_DEFAULTS[tier].length) {
        setScopeNotice("提示：细粒度动作作用域（actions）需 v1 后端支持；若后端为 MVP 版本，本次令牌仅按权限档与 app 范围生效。");
      }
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

  const handleRotate = async () => {
    if (!rotateTarget) return;
    setRotateBusy(true);
    setRotateError("");
    try {
      const res = await rotateToken(rotateTarget.id);
      if (!res.token) {
        throw new Error(res.ok === false ? "轮换未返回新令牌明文" : "轮换失败：未返回新令牌");
      }
      setPlaintext(res.token);
      setPlaintextInfo(res.info || { ...rotateTarget, id: res.id || rotateTarget.id, prefix: undefined, tokenPrefix: undefined });
      setPlaintextReason("rotated");
      setCopied(false);
      notify(`令牌 ${rotateTarget.name || rotateTarget.id} 已轮换：旧令牌已失效，请保存新明文`, "success");
      setRotateTarget(null);
      await load(true);
      onChanged();
    } catch (err) {
      if (isUnsupportedError(err)) {
        setRotateError(`当前后端尚未提供令牌轮换接口（/console/tokens/${rotateTarget.id}/rotate）；可先创建新令牌并撤销旧令牌。`);
      } else {
        const msg = describeEndpointError(err, `/console/tokens/${rotateTarget.id}/rotate`);
        setRotateError(msg);
        notify(msg, "error");
      }
    } finally {
      setRotateBusy(false);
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
              <div className="text-sm font-semibold text-amber-100">
                {plaintextReason === "rotated" ? "令牌已轮换：请立即复制并保存新令牌明文" : "请立即复制并妥善保存此令牌明文"}
              </div>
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
                {plaintextReason === "rotated" ? " 旧令牌已立即失效，请更新 AI 工具里的令牌配置。" : ""}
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
                onChange={(e) => changeTier(e.target.value as "reader" | "deployer" | "admin")}
                disabled={creating}
              >
                <option value="reader">reader（只读）</option>
                <option value="deployer">deployer（默认）</option>
                <option value="admin">admin（管理员）</option>
              </select>
            </Field>
            <Field label="有效期（天）" hint="默认 90 天；范围 0–3650。勾选“永不过期”时忽略此项。">
              <div className="space-y-1.5">
                <Input
                  data-testid="deploy-token-expiry"
                  type="number"
                  min={0}
                  max={3650}
                  value={expiresInDays}
                  onChange={(e) => setExpiresInDays(e.target.value)}
                  disabled={creating || noExpiry}
                />
                <div className="flex flex-wrap items-center gap-1">
                  {EXPIRY_PRESETS.map((p) => (
                    <button
                      key={p.days}
                      type="button"
                      data-testid={`deploy-token-expiry-preset-${p.days}`}
                      onClick={() => {
                        setExpiresInDays(String(p.days));
                        setNoExpiry(false);
                      }}
                      disabled={creating || noExpiry}
                      className={cn(
                        "rounded-md border px-1.5 py-0.5 text-[10.5px] transition-colors disabled:opacity-50",
                        !noExpiry && String(p.days) === expiresInDays
                          ? "border-cyan-400/40 bg-cyan-400/10 text-cyan-100"
                          : "border-white/10 bg-white/[0.03] text-slate-400 hover:text-slate-200",
                      )}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <Checkbox
                  checked={noExpiry}
                  onChange={(v) => setNoExpiry(v)}
                  testId="deploy-token-no-expiry"
                  disabled={creating}
                  label="永不过期（不推荐，仅用于本机自动化）"
                />
              </div>
            </Field>
          </div>

          {/* 作用域：应用范围 */}
          <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3" data-testid="deploy-token-app-scope">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11px] font-medium text-slate-300">应用范围</div>
              <div className="flex items-center gap-1">
                {(["all", "selected"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    data-testid={`deploy-token-app-scope-${m}`}
                    data-active={scopeMode === m ? "true" : "false"}
                    onClick={() => {
                      setScopeMode(m);
                      setScopeNotice("");
                    }}
                    disabled={creating}
                    className={cn(
                      "rounded-lg px-2 py-1 text-[11px] font-medium transition-all",
                      scopeMode === m
                        ? "bg-cyan-400/15 text-cyan-100 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.35)]"
                        : "text-slate-400 hover:bg-white/[0.05] hover:text-slate-200",
                    )}
                  >
                    {m === "all" ? "全部应用（*）" : "指定应用"}
                  </button>
                ))}
              </div>
            </div>
            {scopeMode === "all" ? (
              <div className="text-[11px] text-slate-500">允许访问当前账号下所有应用（以及将来新建的应用）。</div>
            ) : appList.length === 0 ? (
              <div className="text-[11px] text-slate-500">暂无可选应用（发布第一个应用后可在此精确授权）。</div>
            ) : (
              <div className="flex flex-wrap gap-2">
                {appList.map((a) => (
                  <Checkbox
                    key={a.appId}
                    checked={selectedApps.has(a.appId)}
                    onChange={(v) => toggleApp(a.appId, v)}
                    testId={`deploy-token-app-${a.appId}`}
                    disabled={creating}
                    label={
                      <span>
                        {a.name || a.appId} <span className="mono text-[10px] text-slate-500">({a.appId})</span>
                      </span>
                    }
                  />
                ))}
              </div>
            )}
          </div>

          {/* 作用域：动作权限（v1 细化） */}
          <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3" data-testid="deploy-token-actions-scope">
            <div className="mb-1 text-[11px] font-medium text-slate-300">允许的动作（作用域多选）</div>
            <div className="mb-2 text-[10.5px] text-slate-500">
              按权限档给出默认动作；可进一步收窄（例如只允许只读或只允许发布）。高风险操作始终仍需你在 Console 确认。
            </div>
            <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
              {TOKEN_ACTION_OPTIONS.map((opt) => (
                <Checkbox
                  key={opt.key}
                  checked={selectedActions.has(opt.key)}
                  onChange={(v) => toggleAction(opt.key, v)}
                  testId={`deploy-token-action-${opt.key}`}
                  disabled={creating}
                  label={
                    <span>
                      <span className="font-medium text-slate-200">{opt.label}</span>
                      <span className="mt-0.5 block text-[10.5px] text-slate-500">{opt.desc}</span>
                    </span>
                  }
                />
              ))}
            </div>
          </div>

          <ErrorBanner message={createError} testId="deploy-token-create-error" />
          {scopeNotice ? (
            <InfoBanner tone="amber" testId="deploy-token-scope-notice">
              {scopeNotice}
            </InfoBanner>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" data-testid="deploy-token-create-submit" disabled={creating}>
              {creating ? <Loader2 className="size-3.5 animate-spin" /> : <KeyRound className="size-3.5" />} 创建令牌
            </Button>
            <span className="text-[11px] text-slate-500">
              作用域：{scopeMode === "all" ? "全部应用" : `${selectedApps.size} 个应用`} · {selectedActions.size} 项动作 ·{" "}
              {noExpiry ? "永不过期" : `${expiresInDays || "90"} 天`}
            </span>
          </div>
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
                      <span>应用范围：{apps.length > 0 && !(apps.length === 1 && apps[0] === "*") ? apps.join(", ") : "*"}</span>
                      {asArray(t.scopes?.actions).length > 0 ? <span>动作：{asArray(t.scopes?.actions).join(", ")}</span> : null}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] text-slate-500">
                      <span>创建 {fmtTime(t.createdAt)}</span>
                      <span>过期 {t.expiresAt ? fmtTime(t.expiresAt) : "永不过期"}</span>
                      <span>最近使用 {t.lastUsedAt ? fmtTime(t.lastUsedAt) : "从未"}</span>
                      {revoked ? <span>撤销 {fmtTime(t.revokedAt)}</span> : null}
                      <span className="mono">{t.id}</span>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      data-testid={`deploy-token-rotate-btn-${t.id}`}
                      onClick={() => {
                        setRotateError("");
                        setRotateTarget(t);
                      }}
                      disabled={!active}
                      title="生成同名同权限的新令牌并立即使旧令牌失效（明文只显示一次）"
                    >
                      <RotateCw className="size-3.5" /> 轮换
                    </Button>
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
              </div>
            );
          })}
        </div>
      )}

      <Dialog open={Boolean(rotateTarget)} onOpenChange={(open) => { if (!open && !rotateBusy) setRotateTarget(null); }}>
        <DialogContent className="max-w-md" data-testid="deploy-token-rotate-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <RotateCw className="size-4 text-amber-300" /> 轮换部署令牌
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <div className="text-xs leading-relaxed text-slate-300">
              确定要轮换令牌 <span className="font-semibold text-slate-100">{rotateTarget?.name || rotateTarget?.id}</span> 吗？
              服务端会生成一个同名、同权限档、同作用域的新令牌，并立即吊销旧令牌。
            </div>
            <InfoBanner tone="amber">
              轮换后旧令牌马上失效：正在使用它的 AI 工具需要更新为新的令牌明文。新令牌明文只会显示这一次。
            </InfoBanner>
            <ErrorBanner message={rotateError} testId="deploy-token-rotate-error" />
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setRotateTarget(null)} disabled={rotateBusy}>取消</Button>
            <Button
              type="button"
              data-testid="deploy-token-rotate-confirm"
              onClick={() => void handleRotate()}
              disabled={rotateBusy}
            >
              {rotateBusy ? <Loader2 className="size-4 animate-spin" /> : <RotateCw className="size-4" />} 确认轮换
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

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
