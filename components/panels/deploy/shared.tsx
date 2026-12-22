"use client";

import * as React from "react";
import { AlertTriangle, Check, Copy, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import type { StatusMeta, Tone } from "@/lib/panels/deploy/types";

export const selectClass =
  "h-9 w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 py-1.5 text-sm text-slate-100 shadow-sm transition-all duration-200 hover:border-[rgba(148,178,255,0.28)] focus:border-cyan-400/65 focus:outline-none focus:ring-[3px] focus:ring-cyan-400/15 disabled:cursor-not-allowed disabled:opacity-50";

const TONE_CLASS: Record<Tone, string> = {
  emerald: "border-emerald-400/30 bg-emerald-400/10 text-emerald-300",
  cyan: "border-cyan-400/30 bg-cyan-400/10 text-cyan-200",
  amber: "border-amber-400/30 bg-amber-400/10 text-amber-300",
  rose: "border-rose-400/30 bg-rose-400/10 text-rose-300",
  slate: "border-white/10 bg-white/[0.04] text-slate-400",
  violet: "border-violet-400/30 bg-violet-400/10 text-violet-200",
  sky: "border-sky-400/30 bg-sky-400/10 text-sky-300",
};

export function StatusBadge({
  meta,
  className,
  testId,
}: {
  meta: StatusMeta;
  className?: string;
  testId?: string;
}) {
  return (
    <span
      data-testid={testId}
      data-tone={meta.tone}
      className={cn(
        "inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium leading-tight",
        TONE_CLASS[meta.tone],
        className,
      )}
    >
      {meta.label}
    </span>
  );
}

export function CopyButton({
  text,
  label = "复制",
  className,
  testId,
}: {
  text: string;
  label?: string;
  className?: string;
  testId?: string;
}) {
  const [copied, setCopied] = React.useState(false);
  const timerRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    let ok = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        ok = true;
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      className={className}
      data-testid={testId}
      onClick={() => void handleCopy()}
    >
      {copied ? <Check className="size-3.5 text-emerald-300" /> : <Copy className="size-3.5" />}
      {copied ? "已复制" : label}
    </Button>
  );
}

export function ErrorBanner({
  message,
  onRetry,
  testId,
  className,
}: {
  message?: string | null;
  onRetry?: () => void;
  testId?: string;
  className?: string;
}) {
  if (!message) return null;
  return (
    <div
      data-testid={testId}
      className={cn(
        "flex items-start gap-2 rounded-xl border border-rose-400/30 bg-rose-500/[0.08] px-3 py-2 text-xs text-rose-100",
        className,
      )}
    >
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-rose-300" />
      <span className="min-w-0 flex-1 break-words">{message}</span>
      {onRetry ? (
        <button
          type="button"
          onClick={onRetry}
          className="shrink-0 rounded-md border border-rose-300/30 px-2 py-0.5 text-[11px] text-rose-100 transition-colors hover:bg-rose-400/15"
        >
          重试
        </button>
      ) : null}
    </div>
  );
}

export function InfoBanner({
  children,
  tone = "cyan",
  testId,
  className,
}: {
  children: React.ReactNode;
  tone?: "cyan" | "amber" | "emerald" | "rose";
  testId?: string;
  className?: string;
}) {
  const toneClass =
    tone === "amber"
      ? "border-amber-400/30 bg-amber-400/[0.06] text-amber-100"
      : tone === "emerald"
        ? "border-emerald-400/30 bg-emerald-400/[0.06] text-emerald-100"
        : tone === "rose"
          ? "border-rose-400/30 bg-rose-500/[0.08] text-rose-100"
          : "border-cyan-400/25 bg-cyan-400/[0.06] text-cyan-100";
  return (
    <div data-testid={testId} className={cn("rounded-xl border px-3 py-2 text-xs leading-relaxed", toneClass, className)}>
      {children}
    </div>
  );
}

export function LoadingBlock({ label = "加载中…", testId }: { label?: string; testId?: string }) {
  return (
    <div
      data-testid={testId}
      className="glass-subtle flex min-h-[140px] items-center justify-center gap-2 rounded-2xl text-sm text-slate-400"
    >
      <Loader2 className="size-4 animate-spin text-cyan-300" />
      <span>{label}</span>
    </div>
  );
}

export function PanelSection({
  title,
  icon,
  actions,
  children,
  testId,
  className,
}: {
  title?: React.ReactNode;
  icon?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
  testId?: string;
  className?: string;
}) {
  return (
    <section data-testid={testId} className={cn("glass-subtle rounded-2xl p-3.5 sm:p-4", className)}>
      {title || actions ? (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          {title ? (
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-100">
              {icon}
              {title}
            </h3>
          ) : (
            <span />
          )}
          {actions ? <div className="flex flex-wrap items-center gap-1.5">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export function Field({
  label,
  children,
  hint,
  className,
}: {
  label: string;
  children: React.ReactNode;
  hint?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("space-y-1.5", className)}>
      <div className="text-[11px] font-medium text-slate-300">{label}</div>
      {children}
      {hint ? <div className="text-[11px] leading-relaxed text-slate-500">{hint}</div> : null}
    </div>
  );
}

export function Checkbox({
  checked,
  onChange,
  label,
  testId,
  disabled,
  className,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: React.ReactNode;
  testId?: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <label className={cn("inline-flex cursor-pointer items-start gap-2 text-xs text-slate-300", disabled && "cursor-not-allowed opacity-60", className)}>
      <input
        type="checkbox"
        data-testid={testId}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 size-4 shrink-0 cursor-pointer accent-cyan-400 disabled:cursor-not-allowed"
      />
      <span className="min-w-0 leading-relaxed">{label}</span>
    </label>
  );
}

/** 表格单元格文本（查询结果 / 任意 JSON 值）。 */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
