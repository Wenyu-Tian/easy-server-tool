"use client";

import * as React from "react";
import { AlertTriangle, Loader2, RefreshCw, WifiOff } from "lucide-react";
import { useWenyuState } from "@/lib/panels/wenyubots/store";
import { cn } from "@/lib/utils";
import { act } from "./BotDialogs";

/**
 * 顶部连接横幅：仅在插件被禁用 / 服务恢复中 / 实时连接断开（轮询或离线）时显示。
 */
export function BotsConnBanner() {
  const state: any = useWenyuState();
  const [busy, setBusy] = React.useState(false);
  const conn = String(state?.connection || "idle");
  const stale = Boolean(state?.stale);

  let variant: "disabled" | "restoring" | "polling" | "offline" | null = null;
  if (conn === "disabled") variant = "disabled";
  else if (conn === "restoring") variant = "restoring";
  else if (conn === "offline") variant = "offline";
  else if (conn === "polling") variant = "polling";
  else if (
    stale &&
    conn !== "idle" &&
    conn !== "connecting" &&
    conn !== "restoring" &&
    conn !== "disabled" &&
    conn !== "polling" &&
    conn !== "offline"
  )
    variant = "polling";

  const handleReconnect = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await act("refreshWenyu", true);
    } catch {
      /* store 已提示 */
    } finally {
      setBusy(false);
    }
  };

  if (!variant) return null;

  const tone =
    variant === "disabled"
      ? "border-amber-400/25 bg-amber-500/[0.10] text-amber-100"
      : variant === "restoring"
        ? "border-cyan-400/25 bg-cyan-500/[0.10] text-cyan-100"
        : variant === "offline"
          ? "border-rose-400/30 bg-rose-500/[0.10] text-rose-100"
          : "border-amber-400/25 bg-amber-500/[0.09] text-amber-100";

  const text =
    variant === "disabled"
      ? "Bots 插件已禁用，请在插件管理中启用"
      : variant === "restoring"
        ? "服务恢复中…"
        : variant === "offline"
          ? "实时连接已断开，正在轮询刷新…"
          : "实时连接已断开，正在轮询刷新…";

  return (
    <div
      data-testid="bots-conn-banner"
      data-state={variant}
      role="status"
      aria-live="polite"
      className={cn(
        "flex shrink-0 items-center justify-center gap-2 border-b px-3 py-1.5 text-xs leading-tight backdrop-blur sm:text-[12.5px]",
        tone,
      )}
    >
      {variant === "restoring" || (variant === "polling" && stale) ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
      ) : variant === "offline" ? (
        <WifiOff className="size-3.5 shrink-0" />
      ) : (
        <AlertTriangle className="size-3.5 shrink-0" />
      )}
      <span className="min-w-0 truncate">{text}</span>
      {(variant === "polling" || variant === "offline") && (
        <button
          type="button"
          data-testid="btn-bots-reconnect"
          onClick={handleReconnect}
          disabled={busy}
          className="ml-1 inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-white/15 bg-white/[0.06] px-2 text-[11px] font-medium text-current transition-colors hover:bg-white/[0.12] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 disabled:opacity-60"
          aria-label="重新连接 Bots 实时服务"
        >
          {busy ? (
            <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
          ) : (
            <RefreshCw className="size-3" />
          )}
          重连
        </button>
      )}
    </div>
  );
}

export default BotsConnBanner;
