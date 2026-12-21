"use client";

/**
 * SSH 主机密钥指纹（TOFU）管理面板 — 用于 HostDialog 编辑模式：
 * - 显示指纹状态（已信任 ✓ / 待批准 / 不匹配 ⚠ / 尚未记录）与 SHA256 指纹（可复制）
 * - 「信任此指纹」：strict 模式首次批准 / mismatch 后用户确认新指纹
 * - 「重置指纹」：二次确认后忘记已记录指纹，下次连接重新记录
 * - 「测试连接」：指纹不匹配时醒目警告并给出期望/实际指纹与「信任新指纹」操作
 */

import * as React from "react";
import { AlertTriangle, Check, Copy, Fingerprint, Loader2, RefreshCw, ShieldCheck, ShieldX, Trash2, Zap } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/hosts/ConfirmDialog";
import { api, errorMessage } from "@/lib/api";
import { copyToClipboard } from "@/lib/utils";
import type { HostKeyInfo, HostPublic, HostTestResult } from "@/lib/types";

export interface HostKeyPanelProps {
  host: HostPublic;
  /** 指纹状态变化后回传最新的 HostPublic（由上层更新主机列表） */
  onHostUpdated?: (host: HostPublic) => void;
  /**
   * 可选：覆盖「测试连接」行为（例如编辑主机表单时用当前表单里尚未保存的
   * 主机地址/端口/密码测试）。返回 null 表示表单校验未通过、未发起测试。
   */
  onTest?: () => Promise<HostTestResult | null>;
  className?: string;
}

const STATUS_META: Record<string, { label: string; badge: string; icon: React.ComponentType<{ className?: string }> }> = {
  trusted: {
    label: "已信任 ✓",
    badge: "border-emerald-400/30 bg-emerald-400/10 text-emerald-200",
    icon: ShieldCheck,
  },
  pending: {
    label: "首次信任 · 待批准",
    badge: "border-amber-400/30 bg-amber-400/10 text-amber-200",
    icon: AlertTriangle,
  },
  mismatch: {
    label: "不匹配 ⚠",
    badge: "border-rose-400/40 bg-rose-500/15 text-rose-200",
    icon: ShieldX,
  },
  none: {
    label: "尚未记录",
    badge: "border-slate-400/25 bg-slate-400/10 text-slate-300",
    icon: Fingerprint,
  },
};

const POLICY_LABEL: Record<string, string> = {
  "accept-new": "首次自动信任（accept-new）",
  strict: "严格校验（strict，首次需手动批准）",
  off: "关闭校验（off，仅记录）",
};

function shortTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function HostKeyPanel({ host, onHostUpdated, onTest, className }: HostKeyPanelProps) {
  const [info, setInfo] = React.useState<HostKeyInfo | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState<"trust" | "reset" | "test" | null>(null);
  const [resetOpen, setResetOpen] = React.useState(false);
  const [mismatch, setMismatch] = React.useState<{ expected: string; actual: string } | null>(null);
  const aliveRef = React.useRef(true);

  React.useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const reload = React.useCallback(async () => {
    try {
      const res = await api<HostKeyInfo>(`/api/hosts/${encodeURIComponent(host.id)}/hostkey`);
      if (!aliveRef.current) return;
      setInfo(res);
      setLoadError(null);
    } catch (err) {
      if (!aliveRef.current) return;
      setLoadError(errorMessage(err));
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, [host.id]);

  React.useEffect(() => {
    setLoading(true);
    setMismatch(null);
    void reload();
  }, [reload, host.host, host.port, host.updatedAt]);

  const status = mismatch ? "mismatch" : info?.status || (info?.fingerprint ? "trusted" : "none");
  const meta = STATUS_META[status] || STATUS_META.none;
  const StatusIcon = meta.icon;
  const expected = mismatch?.expected || info?.fingerprint || "";
  const actual = mismatch?.actual || (info?.status === "mismatch" ? info?.actualFingerprint || "" : "");

  const handleCopy = async () => {
    if (!info?.fingerprint) return;
    const ok = await copyToClipboard(info.fingerprint);
    if (ok) toast.success("已复制主机密钥指纹", { description: info.fingerprint });
    else toast.error("复制失败");
  };

  const handleTrust = async () => {
    if (busy) return;
    setBusy("trust");
    try {
      const res = await api<{ ok: boolean; hostkey: HostKeyInfo; host?: HostPublic }>(
        `/api/hosts/${encodeURIComponent(host.id)}/hostkey/trust`,
        { method: "POST" },
      );
      if (!aliveRef.current) return;
      setInfo(res.hostkey);
      setMismatch(null);
      if (res.host) onHostUpdated?.(res.host);
      toast.success("已信任该主机密钥指纹", { description: res.hostkey.fingerprint || info?.fingerprint || "" });
    } catch (err) {
      toast.error("信任指纹失败", { description: errorMessage(err) });
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  };

  const handleReset = async () => {
    if (busy) return;
    setBusy("reset");
    try {
      const res = await api<{ ok: boolean; hostkey: HostKeyInfo; host?: HostPublic }>(
        `/api/hosts/${encodeURIComponent(host.id)}/hostkey`,
        { method: "DELETE" },
      );
      if (!aliveRef.current) return;
      setInfo(res.hostkey);
      setMismatch(null);
      if (res.host) onHostUpdated?.(res.host);
      setResetOpen(false);
      toast.success("主机密钥指纹已重置", { description: "下次连接将重新记录并校验主机指纹" });
    } catch (err) {
      toast.error("重置指纹失败", { description: errorMessage(err) });
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  };

  const handleTest = async () => {
    if (busy) return;
    setBusy("test");
    try {
      const res = onTest
        ? await onTest()
        : await api<HostTestResult>(`/api/hosts/${encodeURIComponent(host.id)}/test`, { method: "POST" });
      if (!aliveRef.current) return;
      if (!res) return;
      if (res.host) onHostUpdated?.(res.host);
      if (res.ok) {
        setMismatch(null);
        await reload();
        toast.success("连接测试成功", {
          description: `延迟 ${res.latencyMs ?? 0} ms${res.serverInfo ? ` · ${res.serverInfo}` : ""}`,
        });
      } else if (res.hostKeyMismatch) {
        const exp = res.expected || info?.fingerprint || "";
        const act = res.actual || "";
        setMismatch({ expected: exp, actual: act });
        setInfo((prev) => ({
          ...(prev || { hostId: host.id }),
          fingerprint: exp || prev?.fingerprint,
          status: "mismatch",
          actualFingerprint: act,
        }));
        toast.error("主机密钥指纹不匹配！可能存在中间人攻击", { description: res.error, duration: 10000 });
      } else {
        await reload();
        toast.error("连接测试失败", { description: res.error || "未知错误", duration: 6000 });
      }
    } catch (err) {
      toast.error("连接测试失败", { description: errorMessage(err) });
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  };

  return (
    <div
      className={`rounded-lg border border-[rgba(148,178,255,0.14)] bg-[rgba(7,12,26,0.45)] px-3 py-2.5 ${className || ""}`}
      data-testid="hostkey-section"
      data-hostkey-status={status}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-cyan-300/80">
          <Fingerprint className="size-3.5 shrink-0" />
          <span>主机密钥指纹</span>
          <span
            className={`inline-flex items-center gap-1 rounded-full border px-1.5 py-px text-[10px] font-medium normal-case tracking-normal ${meta.badge}`}
            data-testid="hostkey-status"
            data-status={status}
          >
            <StatusIcon className="size-3" />
            {meta.label}
          </span>
        </div>
        <span className="mono text-[10px] text-slate-500" data-testid="hostkey-policy" title="由环境变量 SSH_HOST_KEY_POLICY 控制">
          {POLICY_LABEL[info?.policy || "accept-new"] || info?.policy}
        </span>
      </div>

      {loading ? (
        <div className="mt-2 flex items-center gap-1.5 text-[11px] text-slate-400">
          <Loader2 className="size-3 animate-spin" /> 正在读取主机密钥指纹…
        </div>
      ) : loadError ? (
        <div className="mt-2 text-[11px] text-rose-300" data-testid="hostkey-load-error">
          读取指纹失败：{loadError}
        </div>
      ) : (
        <>
          {info?.fingerprint ? (
            <div className="mt-2 flex items-center gap-2">
              <code
                className="mono min-w-0 flex-1 break-all rounded-md border border-[rgba(148,178,255,0.12)] bg-[#050914]/80 px-2 py-1 text-[11px] leading-relaxed text-slate-200"
                data-testid="hostkey-fingerprint"
              >
                {info.fingerprint}
              </code>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-7 shrink-0 text-slate-400 hover:text-cyan-200"
                onClick={() => void handleCopy()}
                title="复制指纹"
                aria-label="复制主机密钥指纹"
                data-testid="btn-hostkey-copy"
              >
                <Copy className="size-3.5" />
              </Button>
            </div>
          ) : (
            <p className="mt-2 text-[11px] text-slate-400" data-testid="hostkey-empty">
              尚未记录主机密钥指纹。测试连接成功后会自动记录（首次信任 TOFU）。
            </p>
          )}

          {info?.fingerprint && (
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] text-slate-500">
              {info.keyType && <span className="mono">{info.keyType}</span>}
              {info.host && (
                <span className="mono">
                  {info.host}:{info.port || 22}
                </span>
              )}
              {info.lastVerifiedAt && <span>最近校验 {shortTime(info.lastVerifiedAt)}</span>}
              {info.firstSeenAt && info.firstSeenAt !== info.lastVerifiedAt && <span>首次记录 {shortTime(info.firstSeenAt)}</span>}
            </div>
          )}

          {(mismatch || status === "mismatch") && (
            <div
              className="mt-2.5 flex items-start gap-2 rounded-lg border border-rose-400/40 bg-rose-500/10 px-2.5 py-2 text-[11px] text-rose-100 animate-fade-in"
              role="alert"
              data-testid="hostkey-mismatch-warning"
            >
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-rose-300" />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="font-semibold text-rose-200">主机密钥指纹不匹配！可能存在中间人攻击</p>
                <div className="mono space-y-0.5 text-[10.5px] leading-relaxed">
                  <div className="break-all">
                    <span className="text-rose-300/80">期望：</span>
                    <span data-testid="hostkey-expected">{expected}</span>
                  </div>
                  {actual && (
                    <div className="break-all">
                      <span className="text-rose-300/80">实际：</span>
                      <span data-testid="hostkey-actual">{actual}</span>
                    </div>
                  )}
                </div>
                <p className="text-[10.5px] text-rose-200/80">
                  请先与服务器管理员核对指纹；若确认主机密钥已合法轮换，可点击「信任新指纹」更新记录。
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  className="mt-1 h-7 gap-1.5 px-2.5 text-[11px]"
                  onClick={() => void handleTrust()}
                  disabled={busy !== null}
                  data-testid="btn-hostkey-trust-mismatch"
                >
                  {busy === "trust" ? <Loader2 className="size-3.5 animate-spin" /> : <ShieldCheck className="size-3.5" />}
                  信任新指纹
                </Button>
              </div>
            </div>
          )}

          {status === "pending" && (
            <p className="mt-2 text-[11px] text-amber-200/90" data-testid="hostkey-pending-hint">
              当前为严格校验模式（strict）：请核对指纹后点击「信任此指纹」以批准该主机。
            </p>
          )}

          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-7 gap-1.5 px-2.5 text-[11px]"
              onClick={() => void handleTest()}
              disabled={busy !== null}
              data-testid="btn-hostkey-test"
            >
              {busy === "test" ? <Loader2 className="size-3.5 animate-spin" /> : <Zap className="size-3.5" />}
              测试连接
            </Button>
            {info?.fingerprint && status !== "trusted" && (
              <Button
                type="button"
                size="sm"
                variant="success"
                className="h-7 gap-1.5 px-2.5 text-[11px]"
                onClick={() => void handleTrust()}
                disabled={busy !== null}
                data-testid="btn-hostkey-trust"
              >
                {busy === "trust" ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                信任此指纹
              </Button>
            )}
            {info?.fingerprint && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 gap-1.5 px-2.5 text-[11px] text-slate-300"
                onClick={() => setResetOpen(true)}
                disabled={busy !== null}
                data-testid="btn-hostkey-reset"
              >
                {busy === "reset" ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
                重置指纹
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 gap-1.5 px-2 text-[11px] text-slate-400"
              onClick={() => void reload()}
              disabled={busy !== null}
              title="刷新指纹状态"
              aria-label="刷新主机密钥指纹状态"
              data-testid="btn-hostkey-refresh"
            >
              <RefreshCw className="size-3.5" />
            </Button>
          </div>
        </>
      )}

      <ConfirmDialog
        open={resetOpen}
        onOpenChange={(next) => {
          if (!busy) setResetOpen(next);
        }}
        title="重置主机密钥指纹？"
        description={
          <>
            将忘记主机「<span className="font-medium text-slate-200">{host.name}</span>」已记录的主机密钥指纹
            {info?.fingerprint ? (
              <>
                （<span className="mono break-all text-cyan-200">{info.fingerprint}</span>）
              </>
            ) : null}
            。下次连接时将按当前策略重新记录指纹，请确认你了解该主机的密钥。
          </>
        }
        confirmText={busy === "reset" ? "重置中…" : "确认重置"}
        loading={busy === "reset"}
        onConfirm={handleReset}
      />
    </div>
  );
}
