"use client";

import * as React from "react";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  Loader2,
  RefreshCw,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import { errorMessage } from "@/lib/api";
import { approveConfirmation, getConfirmation, rejectConfirmation } from "@/lib/panels/deploy/api";
import {
  actionLabel,
  confirmStatusMeta,
  fmtTime,
  riskMeta,
  stringifyUnknown,
  type Confirmation,
  type NotifyType,
} from "@/lib/panels/deploy/types";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ErrorBanner, InfoBanner, LoadingBlock, PanelSection, StatusBadge } from "./shared";

export interface ConfirmPageProps {
  id: string;
  notify: (msg: string, type?: NotifyType) => void;
  onBack?: () => void;
  onDecided?: (c: Confirmation | null) => void;
}

const SECOND_CONFIRM_LABEL = "我已知晓：将把代码与数据恢复到发布前，此操作不可撤销";

function readableResult(result: Record<string, unknown> | null | undefined): string {
  if (!result) return "";
  return stringifyUnknown(result);
}

export function ConfirmPage({ id, notify, onBack, onDecided }: ConfirmPageProps) {
  const [confirmation, setConfirmation] = React.useState<Confirmation | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState("");
  const [actionError, setActionError] = React.useState("");
  const [busy, setBusy] = React.useState<"approve" | "reject" | null>(null);
  const [checked, setChecked] = React.useState(false);
  const [step, setStep] = React.useState<1 | 2>(1);

  const load = React.useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setLoadError("");
      try {
        const res = await getConfirmation(id);
        if (res.confirmation) {
          setConfirmation(res.confirmation);
        } else {
          setConfirmation(null);
          if (!silent) setLoadError("确认请求不存在");
        }
      } catch (err) {
        if (!silent) setLoadError(errorMessage(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [id],
  );

  React.useEffect(() => {
    setConfirmation(null);
    setActionError("");
    setLoadError("");
    setChecked(false);
    setStep(1);
    void load();
  }, [id, load]);

  const handleApprove = async () => {
    if (!confirmation) return;
    setBusy("approve");
    setActionError("");
    try {
      const res = await approveConfirmation(confirmation.id, Boolean(confirmation.requiresSecond));
      if (res.confirmation) {
        setConfirmation(res.confirmation);
      } else {
        await load(true);
      }
      setStep(1);
      notify("操作已确认并执行", "success");
      onDecided?.(res.confirmation ?? null);
    } catch (err) {
      const msg = errorMessage(err);
      setActionError(msg);
      notify(msg, "error");
      // 刷新以展示最新状态（例如已过期/已执行/执行失败）。
      try {
        const latest = await getConfirmation(id);
        if (latest.confirmation) setConfirmation(latest.confirmation);
      } catch {
        /* 忽略刷新错误，保留原始操作错误 */
      }
      onDecided?.(null);
    } finally {
      setBusy(null);
    }
  };

  const handleReject = async () => {
    if (!confirmation) return;
    setBusy("reject");
    setActionError("");
    try {
      const res = await rejectConfirmation(confirmation.id);
      if (res.confirmation) {
        setConfirmation(res.confirmation);
      } else {
        await load(true);
      }
      setStep(1);
      notify("已拒绝该操作", "info");
      onDecided?.(res.confirmation ?? null);
    } catch (err) {
      const msg = errorMessage(err);
      setActionError(msg);
      notify(msg, "error");
    } finally {
      setBusy(null);
    }
  };

  const status = confirmation?.status || "";
  const isPending = status === "pending";
  const requiresSecond = Boolean(confirmation?.requiresSecond);
  const statusMeta = confirmStatusMeta(status);
  const risk = confirmation?.risk ? riskMeta(confirmation.risk) : null;
  const resultText = readableResult(confirmation?.result);

  return (
    <div data-testid="deploy-confirm-page" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {onBack ? (
            <Button type="button" variant="outline" size="sm" data-testid="deploy-confirm-back" onClick={onBack}>
              <ArrowLeft className="size-3.5" /> 返回待确认列表
            </Button>
          ) : null}
          <span className="flex items-center gap-1.5 text-sm font-semibold text-slate-100">
            <ShieldAlert className="size-4 text-amber-300" /> 待确认操作
          </span>
          {confirmation ? <StatusBadge meta={statusMeta} testId="deploy-confirm-status" /> : null}
        </div>
        <Button type="button" variant="ghost" size="sm" onClick={() => void load()} disabled={loading || busy !== null}>
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} /> 刷新
        </Button>
      </div>

      {loading && !confirmation ? <LoadingBlock label="正在加载确认请求…" testId="deploy-confirm-loading" /> : null}

      {loadError && !confirmation ? (
        <ErrorBanner
          message={loadError}
          onRetry={() => void load()}
          testId="deploy-confirm-load-error"
        />
      ) : null}

      {confirmation ? (
        <>
          <PanelSection
            className="relative overflow-hidden"
            testId="deploy-confirm-summary"
          >
            <div className="pointer-events-none absolute inset-x-8 top-0 h-px bg-gradient-to-r from-transparent via-amber-400/60 to-transparent" />
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="min-w-0 flex-1 break-words text-base font-semibold text-slate-50">
                {confirmation.title || actionLabel(confirmation.action)}
              </h2>
              {confirmation.requiresSecond ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-amber-400/35 bg-amber-400/[0.1] px-2 py-0.5 text-[11px] font-medium text-amber-200">
                  <AlertTriangle className="size-3" /> 高风险 · 二次确认
                </span>
              ) : null}
            </div>
            <p className="mt-2 whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-200">
              {confirmation.summary || "（无说明）"}
            </p>

            <div className="mt-3 grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-3">
              <MetaItem label="操作类型" value={actionLabel(confirmation.action)} mono />
              {risk ? (
                <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                  <div className="text-[10.5px] text-slate-500">风险等级</div>
                  <div className="mt-1"><StatusBadge meta={risk} /></div>
                </div>
              ) : null}
              <MetaItem label="发起用户" value={confirmation.user || "—"} />
              <MetaItem label="应用" value={confirmation.appId || "—"} mono />
              {confirmation.dbId ? <MetaItem label="数据库" value={confirmation.dbId} mono /> : null}
              {confirmation.tokenId ? <MetaItem label="令牌" value={confirmation.tokenId} mono /> : null}
              <MetaItem label="创建时间" value={fmtTime(confirmation.createdAt)} />
              <MetaItem label="过期时间" value={fmtTime(confirmation.expiresAt)} />
              {confirmation.decidedAt ? <MetaItem label="处理时间" value={fmtTime(confirmation.decidedAt)} /> : null}
              {confirmation.decidedBy ? <MetaItem label="处理人" value={confirmation.decidedBy} /> : null}
              {confirmation.secondConfirmedAt ? <MetaItem label="二次确认时间" value={fmtTime(confirmation.secondConfirmedAt)} /> : null}
              <MetaItem label="确认 ID" value={confirmation.id} mono />
            </div>

            {confirmation.payload && Object.keys(confirmation.payload).length > 0 ? (
              <details className="mt-3">
                <summary className="cursor-pointer select-none text-[11px] text-slate-400 hover:text-slate-200">查看请求参数</summary>
                <pre className="mono scrollbar-thin mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-xl border border-white/[0.06] bg-black/30 p-3 text-[11px] text-slate-300">
                  {stringifyUnknown(confirmation.payload)}
                </pre>
              </details>
            ) : null}
          </PanelSection>

          {isPending ? (
            <PanelSection testId="deploy-confirm-actions">
              {requiresSecond ? (
                <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-amber-400/30 bg-amber-400/[0.06] px-3 py-2.5 text-xs leading-relaxed text-amber-100">
                  <input
                    type="checkbox"
                    data-testid="deploy-confirm-second-check"
                    checked={checked}
                    disabled={busy !== null}
                    onChange={(e) => {
                      setChecked(e.target.checked);
                      if (!e.target.checked) setStep(1);
                    }}
                    className="mt-0.5 size-4 shrink-0 cursor-pointer accent-amber-400"
                  />
                  <span>{SECOND_CONFIRM_LABEL}</span>
                </label>
              ) : (
                <InfoBanner tone="amber" className="mb-3">
                  此操作将立即执行且可能不可撤销，请确认后点击「确认执行」。
                </InfoBanner>
              )}

              {actionError ? (
                <ErrorBanner message={actionError} testId="deploy-confirm-action-error" className="mt-3" />
              ) : null}

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  data-testid="deploy-confirm-reject"
                  onClick={() => void handleReject()}
                  disabled={busy !== null}
                >
                  {busy === "reject" ? <Loader2 className="size-4 animate-spin" /> : <XCircle className="size-4" />}
                  取消 / 拒绝
                </Button>

                {requiresSecond ? (
                  <>
                    <Button
                      type="button"
                      data-testid="deploy-confirm-approve"
                      onClick={() => setStep(2)}
                      disabled={!checked || busy !== null || step === 2}
                    >
                      确认执行（下一步）
                    </Button>
                    {step === 2 ? (
                      <Button
                        type="button"
                        variant="destructive"
                        data-testid="deploy-confirm-approve-final"
                        onClick={() => void handleApprove()}
                        disabled={!checked || busy !== null}
                      >
                        {busy === "approve" ? (
                          <Loader2 className="size-4 animate-spin" />
                        ) : (
                          <ShieldAlert className="size-4" />
                        )}
                        再次确认执行
                      </Button>
                    ) : null}
                  </>
                ) : (
                  <Button
                    type="button"
                    data-testid="deploy-confirm-approve"
                    onClick={() => void handleApprove()}
                    disabled={busy !== null}
                  >
                    {busy === "approve" ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <CheckCircle2 className="size-4" />
                    )}
                    确认执行
                  </Button>
                )}
              </div>

              {requiresSecond && step === 2 ? (
                <div className="mt-3 flex items-start gap-2 rounded-xl border border-rose-400/35 bg-rose-500/[0.09] px-3 py-2 text-xs text-rose-100">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-rose-300" />
                  <span>请再次确认：点击「再次确认执行」后将立即执行该高风险操作，无法撤销。</span>
                </div>
              ) : null}
            </PanelSection>
          ) : (
            <PanelSection testId="deploy-confirm-outcome">
              <div className="flex flex-wrap items-center gap-2 text-sm text-slate-200">
                {status === "executed" || status === "approved" ? (
                  <CheckCircle2 className="size-4 text-emerald-300" />
                ) : status === "failed" ? (
                  <XCircle className="size-4 text-rose-300" />
                ) : status === "rejected" || status === "expired" ? (
                  <Clock className="size-4 text-slate-400" />
                ) : (
                  <Clock className="size-4 text-slate-400" />
                )}
                该确认请求当前状态：
                <StatusBadge meta={statusMeta} />
              </div>

              {confirmation.errorCode || confirmation.errorDetail ? (
                <InfoBanner tone="rose" className="mt-3" testId="deploy-confirm-error">
                  {confirmation.errorCode ? (
                    <span className="mono mr-1.5 rounded bg-rose-400/15 px-1 py-px text-[10px] text-rose-200">
                      {confirmation.errorCode}
                    </span>
                  ) : null}
                  <span className="break-words">{confirmation.errorDetail || "执行失败"}</span>
                </InfoBanner>
              ) : null}

              {resultText ? (
                <div className="mt-3">
                  <div className="mb-1.5 text-[11px] font-medium text-slate-300">执行结果</div>
                  <pre
                    data-testid="deploy-confirm-result"
                    className="mono scrollbar-thin max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-xl border border-white/[0.07] bg-black/30 p-3 text-[11px] text-emerald-100/90"
                  >
                    {resultText}
                  </pre>
                </div>
              ) : null}

              {actionError ? (
                <ErrorBanner message={actionError} testId="deploy-confirm-action-error" className="mt-3" />
              ) : null}

              {status === "pending" ? null : (
                <div className="mt-3 text-[11px] text-slate-500">
                  {status === "expired"
                    ? "确认请求已过期，请让 AI 重新发起操作。"
                    : status === "rejected"
                      ? "该操作已被拒绝，不会执行。"
                      : status === "failed"
                        ? "操作执行失败，请根据上方错误信息排查后重试。"
                        : status === "executing"
                          ? "操作正在执行中，请稍后刷新查看结果。"
                          : "操作已处理完成。"}
                </div>
              )}
            </PanelSection>
          )}
        </>
      ) : null}
    </div>
  );
}

function MetaItem({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
      <div className="text-[10.5px] text-slate-500">{label}</div>
      <div className={cn("mt-0.5 break-all text-slate-200", mono && "mono text-[11px]")}>{value}</div>
    </div>
  );
}
