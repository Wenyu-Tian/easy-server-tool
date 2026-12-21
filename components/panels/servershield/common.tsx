"use client";

import * as React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Loader2,
  RefreshCw,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { NotifyFn, Severity } from "@/lib/panels/servershield/types";

/** 各页签共享的 props（由 ShieldPanel 注入）。 */
export interface TabProps {
  notify: NotifyFn;
  /** 头部刷新按钮触发的外部刷新计数（变化时重新拉取）。 */
  refreshTick?: number;
  /** 宿主机平台：linux / windows。 */
  platform?: string;
  onNavigate?: (view: string) => void;
  /** 切换到其它页签（例如评分项 / 更多设置跳转）。 */
  onSwitchTab?: (tab: "firewall" | "ssh" | "server" | "web" | "detect" | "words" | "php" | "intrusion" | "hardening" | "scan") => void;
}

/* ---------------- 时间 / 文本 ---------------- */

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** ISO / 时间戳 → 本地 `YYYY-MM-DD HH:mm:ss`；空值返回 `—`，解析失败原样返回。 */
export function formatTime(input?: string | number | null): string {
  if (input === undefined || input === null || input === "") return "—";
  if (typeof input === "string") {
    const s = input.trim();
    if (!s) return "—";
    // 纯数字时间戳（秒或毫秒）
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      const d = new Date(n > 1e12 ? n : n * 1000);
      if (!Number.isNaN(d.getTime())) return fmtDate(d);
    }
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return fmtDate(d);
    return s;
  }
  const d = new Date(input > 1e12 ? input : input * 1000);
  return Number.isNaN(d.getTime()) ? String(input) : fmtDate(d);
}

function fmtDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatBytes(n?: number): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export function formatDuration(sec?: number): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return "—";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分钟`;
  return `${m} 分钟`;
}

export function num(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** 兼容 bool / "On" / "Off" / "1" / 1 的宽松布尔解析。 */
export function looseBool(v: unknown, fallback = false): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (["1", "true", "on", "yes", "enabled", "enable"].includes(s)) return true;
    if (["0", "false", "off", "no", "disabled", "disable", "none", ""].includes(s)) return false;
  }
  return fallback;
}

/** 解析逗号 / 换行 / 空格分隔的列表（去空去重）。 */
export function parseList(input: string): string[] {
  const out: string[] = [];
  for (const part of input.split(/[\n,，;；\s]+/)) {
    const v = part.trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

export function joinList(list?: string[] | string | null): string {
  if (Array.isArray(list)) return list.join("\n");
  if (typeof list === "string") return list;
  return "";
}

export function toText(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

/* ---------------- 严重级别 / 风险 ---------------- */

export interface SeverityMeta {
  label: string;
  badge: "destructive" | "warning" | "info" | "secondary" | "success" | "violet";
  dot: string;
  ring: string;
}

export function severityMeta(sev?: string | null): SeverityMeta {
  const s = String(sev || "").toLowerCase();
  if (s === "high" || s === "critical" || s === "严重" || s === "高") {
    return { label: "高危", badge: "destructive", dot: "bg-rose-400", ring: "border-rose-400/40 bg-rose-500/12 text-rose-200" };
  }
  if (s === "medium" || s === "warning" || s === "中") {
    return { label: "中危", badge: "warning", dot: "bg-amber-400", ring: "border-amber-400/40 bg-amber-500/12 text-amber-200" };
  }
  if (s === "low" || s === "低") {
    return { label: "低危", badge: "info", dot: "bg-sky-400", ring: "border-sky-400/40 bg-sky-500/12 text-sky-200" };
  }
  if (s === "info" || s === "提示") {
    return { label: "提示", badge: "secondary", dot: "bg-slate-400", ring: "border-slate-400/30 bg-slate-500/12 text-slate-300" };
  }
  return { label: sev || "未知", badge: "secondary", dot: "bg-slate-500", ring: "border-slate-400/30 bg-slate-500/12 text-slate-300" };
}

export function riskLabel(risk?: string | null): string {
  const s = String(risk || "").toLowerCase();
  if (s === "high" || s === "critical") return "高风险";
  if (s === "medium") return "中风险";
  if (s === "low") return "低风险";
  if (s === "none") return "无风险";
  return risk || "—";
}

/* ---------------- 卡片 ---------------- */

export function SectionCard({
  title,
  subtitle,
  icon,
  actions,
  children,
  className,
  bodyClassName,
  testId,
  tone = "default",
  id,
}: {
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  icon?: React.ReactNode;
  actions?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
  bodyClassName?: string;
  testId?: string;
  tone?: "default" | "rose" | "emerald" | "amber" | "cyan" | "violet";
  id?: string;
}) {
  const line = {
    default: "via-cyan-400/45",
    rose: "via-rose-400/60",
    emerald: "via-emerald-400/50",
    amber: "via-amber-400/55",
    cyan: "via-cyan-400/60",
    violet: "via-violet-400/55",
  }[tone];
  return (
    <section
      id={id}
      data-testid={testId}
      className={cn("glass-panel relative min-w-0 overflow-hidden rounded-2xl", className)}
    >
      <div className={cn("pointer-events-none absolute inset-x-8 top-0 h-px bg-gradient-to-r from-transparent to-transparent", line)} />
      {(title || actions) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            {icon ? <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-white/[0.08] bg-white/[0.04] text-cyan-300 [&_svg]:size-4">{icon}</span> : null}
            <div className="min-w-0">
              {title ? <h3 className="truncate text-sm font-semibold tracking-tight text-slate-50">{title}</h3> : null}
              {subtitle ? <p className="mt-0.5 text-[11px] leading-relaxed text-slate-400">{subtitle}</p> : null}
            </div>
          </div>
          {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
        </div>
      )}
      <div className={cn("p-4 sm:p-5", bodyClassName)}>{children}</div>
    </section>
  );
}

export function StatCard({
  label,
  value,
  hint,
  icon,
  tone = "default",
  testId,
  className,
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  hint?: React.ReactNode;
  icon?: React.ReactNode;
  tone?: "default" | "emerald" | "rose" | "amber" | "cyan" | "violet";
  testId?: string;
  className?: string;
}) {
  const toneCls: Record<string, string> = {
    default: "text-slate-100",
    emerald: "text-emerald-300",
    rose: "text-rose-300",
    amber: "text-amber-300",
    cyan: "text-cyan-300",
    violet: "text-violet-300",
  };
  const tile: Record<string, string> = {
    default: "border-white/[0.1] bg-white/[0.04] text-slate-300",
    emerald: "border-emerald-400/25 bg-emerald-500/10 text-emerald-300",
    rose: "border-rose-400/25 bg-rose-500/10 text-rose-300",
    amber: "border-amber-400/25 bg-amber-500/10 text-amber-300",
    cyan: "border-cyan-400/25 bg-cyan-500/10 text-cyan-300",
    violet: "border-violet-400/25 bg-violet-500/10 text-violet-300",
  };
  return (
    <div className={cn("glass-subtle relative min-w-0 overflow-hidden rounded-xl p-3.5 sm:p-4", className)} data-testid={testId}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[11px] font-medium tracking-wide text-slate-400">{label}</div>
          <div className={cn("mono mt-1 truncate text-2xl font-semibold leading-tight tracking-tight", toneCls[tone])}>{value}</div>
          {hint ? <div className="mt-1 truncate text-[11px] text-slate-500">{hint}</div> : null}
        </div>
        {icon ? <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-lg border [&_svg]:size-4", tile[tone])}>{icon}</span> : null}
      </div>
    </div>
  );
}

/* ---------------- 开关（role=switch） ---------------- */

export function Toggle({
  checked,
  onChange,
  disabled,
  busy,
  testId,
  label,
  ariaLabel,
  size = "md",
  className,
  tone = "cyan",
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  busy?: boolean;
  testId?: string;
  label?: React.ReactNode;
  ariaLabel?: string;
  size?: "sm" | "md";
  className?: string;
  tone?: "cyan" | "emerald" | "rose";
}) {
  const dims = size === "sm" ? "h-5 w-9" : "h-6 w-11";
  const knob = size === "sm" ? "size-4" : "size-5";
  const shift = size === "sm" ? "translate-x-4" : "translate-x-5";
  const onColor = {
    cyan: "border-cyan-300/50 bg-cyan-400 shadow-[0_0_14px_-2px_rgba(34,211,238,0.8)]",
    emerald: "border-emerald-300/50 bg-emerald-400 shadow-[0_0_14px_-2px_rgba(52,211,153,0.8)]",
    rose: "border-rose-300/50 bg-rose-500 shadow-[0_0_14px_-2px_rgba(244,63,94,0.8)]",
  }[tone];
  const btn = (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel || (typeof label === "string" ? label : undefined)}
      disabled={disabled || busy}
      data-testid={testId}
      data-state={checked ? "checked" : "unchecked"}
      onClick={(e) => {
        e.stopPropagation();
        onChange(!checked);
      }}
      className={cn(
        "relative inline-flex shrink-0 items-center rounded-full border transition-all duration-200 outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 disabled:cursor-not-allowed disabled:opacity-50",
        dims,
        checked ? onColor : "border-white/[0.12] bg-[rgba(148,178,255,0.18)]",
      )}
    >
      <span
        className={cn(
          "inline-flex items-center justify-center rounded-full bg-white shadow-sm transition-transform duration-200",
          knob,
          checked ? `${shift} bg-white` : "translate-x-0.5",
        )}
      >
        {busy ? <Loader2 className="size-3 animate-spin text-slate-600" /> : null}
      </span>
    </button>
  );
  if (!label) return btn;
  return (
    <label className={cn("inline-flex cursor-pointer select-none items-center gap-2 text-xs text-slate-300", disabled && "cursor-not-allowed opacity-60", className)}>
      {btn}
      <span>{label}</span>
    </label>
  );
}

/* ---------------- 确认对话框 ---------------- */

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmText = "确认",
  cancelText = "取消",
  destructive = true,
  busy = false,
  onConfirm,
  confirmTestId = "btn-shield-confirm",
  cancelTestId = "btn-shield-confirm-cancel",
  dialogTestId,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: React.ReactNode;
  confirmText?: string;
  cancelText?: string;
  destructive?: boolean;
  busy?: boolean;
  onConfirm: () => void | Promise<void>;
  confirmTestId?: string;
  cancelTestId?: string;
  dialogTestId?: string;
  children?: React.ReactNode;
}) {
  const [innerBusy, setInnerBusy] = React.useState(false);
  const isBusy = busy || innerBusy;
  const handleConfirm = async () => {
    if (isBusy) return;
    try {
      setInnerBusy(true);
      await onConfirm();
    } finally {
      setInnerBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (!isBusy ? onOpenChange(next) : undefined)}>
      <DialogContent className="max-w-md" data-testid={dialogTestId || "shield-confirm-dialog"}>
        <DialogHeader>
          <div className="mb-2 flex items-center gap-3">
            <div
              className={
                destructive
                  ? "flex size-10 shrink-0 items-center justify-center rounded-xl border border-rose-400/30 bg-rose-500/15 text-rose-300"
                  : "flex size-10 shrink-0 items-center justify-center rounded-xl border border-cyan-400/30 bg-cyan-500/15 text-cyan-300"
              }
            >
              <AlertTriangle className="size-5" />
            </div>
            <DialogTitle>{title}</DialogTitle>
          </div>
          {description ? <DialogDescription className="leading-relaxed">{description}</DialogDescription> : null}
        </DialogHeader>
        {children}
        <DialogFooter className="mt-2">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isBusy} data-testid={cancelTestId}>
            {cancelText}
          </Button>
          <Button variant={destructive ? "destructive" : "default"} onClick={handleConfirm} disabled={isBusy} data-testid={confirmTestId}>
            {isBusy && <Loader2 className="size-4 animate-spin" />}
            {confirmText}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------- Diff 视图 ---------------- */

export function DiffView({ diff, className, testId }: { diff?: string | null; className?: string; testId?: string }) {
  const text = diff || "";
  if (!text.trim()) {
    return (
      <div className={cn("rounded-xl border border-white/[0.08] bg-[#070c1a]/80 px-3 py-2 text-xs text-slate-500", className)} data-testid={testId}>
        没有配置差异（当前配置已符合目标）。
      </div>
    );
  }
  const lines = text.split("\n");
  return (
    <pre
      data-testid={testId}
      className={cn(
        "mono scrollbar-thin max-h-80 overflow-auto rounded-xl border border-white/[0.08] bg-[#050914]/90 p-3 text-[11.5px] leading-relaxed",
        className,
      )}
    >
      {lines.map((line, i) => {
        let cls = "text-slate-300";
        if (line.startsWith("+") && !line.startsWith("+++")) cls = "block rounded bg-emerald-500/10 text-emerald-200";
        else if (line.startsWith("-") && !line.startsWith("---")) cls = "block rounded bg-rose-500/10 text-rose-200";
        else if (line.startsWith("@@")) cls = "block text-cyan-300";
        else if (line.startsWith("+++") || line.startsWith("---")) cls = "block text-slate-500";
        return (
          <span key={i} className={cls}>
            {line || " "}
            {"\n"}
          </span>
        );
      })}
    </pre>
  );
}

export function JsonPre({ value, className, maxHeight = "max-h-72", testId }: { value: unknown; className?: string; maxHeight?: string; testId?: string }) {
  return (
    <pre
      data-testid={testId}
      className={cn(
        "mono scrollbar-thin overflow-auto whitespace-pre-wrap break-words rounded-xl border border-white/[0.08] bg-[#050914]/90 p-3 text-[11.5px] leading-relaxed text-slate-300",
        maxHeight,
        className,
      )}
    >
      {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
    </pre>
  );
}

export function CodePre({ text, className, testId, maxHeight = "max-h-72" }: { text?: string | null; className?: string; testId?: string; maxHeight?: string }) {
  return (
    <pre
      data-testid={testId}
      className={cn(
        "mono scrollbar-thin overflow-auto whitespace-pre-wrap break-all rounded-xl border border-white/[0.08] bg-[#050914]/90 p-3 text-[11.5px] leading-relaxed text-cyan-100/90",
        maxHeight,
        className,
      )}
    >
      {text || "（空）"}
    </pre>
  );
}

/* ---------------- 状态占位 ---------------- */

export function LoadingBlock({ text = "正在加载…", testId, className }: { text?: string; testId?: string; className?: string }) {
  return (
    <div className={cn("flex items-center justify-center gap-2 rounded-xl border border-white/[0.06] bg-white/[0.02] px-4 py-10 text-xs text-slate-400", className)} data-testid={testId}>
      <Loader2 className="size-4 animate-spin text-cyan-300" />
      {text}
    </div>
  );
}

export function ErrorBanner({
  message,
  onRetry,
  testId,
  className,
}: {
  message: string;
  onRetry?: () => void;
  testId?: string;
  className?: string;
}) {
  return (
    <div
      className={cn("flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200", className)}
      data-testid={testId}
      role="alert"
    >
      <span className="flex min-w-0 items-start gap-2">
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
        <span className="break-words">{message}</span>
      </span>
      {onRetry ? (
        <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-[11px]" onClick={onRetry}>
          <RefreshCw className="size-3" />
          重试
        </Button>
      ) : null}
    </div>
  );
}

export function EmptyHint({
  icon,
  title,
  description,
  action,
  testId,
  className,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
  testId?: string;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-white/[0.1] bg-white/[0.015] px-4 py-8 text-center", className)} data-testid={testId}>
      {icon ? <span className="mb-1 text-slate-600 [&_svg]:size-7">{icon}</span> : null}
      <div className="text-xs font-medium text-slate-300">{title}</div>
      {description ? <div className="max-w-md text-[11px] leading-relaxed text-slate-500">{description}</div> : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}

export function InfoNote({ children, tone = "cyan", testId, className }: { children: React.ReactNode; tone?: "cyan" | "amber" | "rose" | "emerald" | "slate"; testId?: string; className?: string }) {
  const cls: Record<string, string> = {
    cyan: "border-cyan-400/20 bg-cyan-500/[0.07] text-cyan-100/85",
    amber: "border-amber-400/25 bg-amber-500/[0.08] text-amber-100/90",
    rose: "border-rose-400/25 bg-rose-500/[0.08] text-rose-100/90",
    emerald: "border-emerald-400/25 bg-emerald-500/[0.08] text-emerald-100/90",
    slate: "border-white/[0.08] bg-white/[0.03] text-slate-400",
  };
  return (
    <div className={cn("rounded-xl border px-3 py-2 text-[11.5px] leading-relaxed", cls[tone], className)} data-testid={testId}>
      {children}
    </div>
  );
}

/** 紧凑的工具横幅（用于 API 预览 / 提示文案）。 */
export function HintText({ children, className }: { children: React.ReactNode; className?: string }) {
  return <p className={cn("text-[11px] leading-relaxed text-slate-500", className)}>{children}</p>;
}

/* ---------------- 子页签栏（可横向滚动） ---------------- */

export function SubTabs<T extends string>({
  tabs,
  value,
  onChange,
  testId,
  className,
}: {
  tabs: { key: T; label: React.ReactNode; icon?: React.ReactNode; testId?: string; badge?: React.ReactNode }[];
  value: T;
  onChange: (key: T) => void;
  testId?: string;
  className?: string;
}) {
  return (
    <div className={cn("scrollbar-thin -mx-1 flex max-w-full items-center gap-1 overflow-x-auto rounded-xl border border-white/[0.07] bg-[rgba(8,14,30,0.6)] p-1", className)} role="tablist" data-testid={testId}>
      {tabs.map((t) => {
        const active = t.key === value;
        return (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={active}
            data-testid={t.testId}
            data-active={active ? "true" : "false"}
            onClick={() => onChange(t.key)}
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-all",
              active
                ? "bg-gradient-to-r from-rose-500/20 to-amber-400/10 text-rose-100 shadow-[inset_0_0_0_1px_rgba(244,63,94,0.38),0_0_18px_-8px_rgba(244,63,94,0.7)]"
                : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200",
            )}
          >
            {t.icon ? <span className={cn("[&_svg]:size-3.5", active && "text-rose-300")}>{t.icon}</span> : null}
            {t.label}
            {t.badge !== undefined && t.badge !== null ? (
              <span className="mono rounded-full bg-white/[0.07] px-1.5 py-px text-[10px] text-slate-300">{t.badge}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/* ---------------- 分页 ---------------- */

export function Pagination({
  page,
  pageSize,
  total,
  onPage,
  testIdPrefix = "shield-page",
  prevTestId,
  nextTestId,
  pageTestId,
  disabled,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPage: (next: number) => void;
  testIdPrefix?: string;
  prevTestId?: string;
  nextTestId?: string;
  pageTestId?: string;
  disabled?: boolean;
}) {
  const pages = Math.max(1, Math.ceil(Math.max(0, total) / Math.max(1, pageSize)));
  const cur = Math.min(Math.max(1, page), pages);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400" data-testid={`${testIdPrefix}-bar`}>
      <span className="mono">
        共 <span className="text-slate-200">{total}</span> 条 · 第 <span data-testid={pageTestId} className="text-slate-200">{cur}</span> / {pages} 页
      </span>
      <div className="flex items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 px-2 text-[11px]"
          disabled={disabled || cur <= 1}
          onClick={() => onPage(cur - 1)}
          data-testid={prevTestId || `${testIdPrefix}-prev`}
        >
          <ChevronLeft className="size-3.5" />
          上一页
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 px-2 text-[11px]"
          disabled={disabled || cur >= pages}
          onClick={() => onPage(cur + 1)}
          data-testid={nextTestId || `${testIdPrefix}-next`}
        >
          下一页
          <ChevronRight className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

/* ---------------- 表格外壳 ---------------- */

export function TableWrap({ children, testId, className }: { children: React.ReactNode; testId?: string; className?: string }) {
  return (
    <div className={cn("scrollbar-thin -mx-1 max-w-full overflow-x-auto px-1", className)} data-testid={testId}>
      <table className="w-full min-w-[560px] border-separate border-spacing-0 text-left text-xs">{children}</table>
    </div>
  );
}

export function Th({ children, className }: { children?: React.ReactNode; className?: string }) {
  return (
    <th className={cn("whitespace-nowrap border-b border-white/[0.08] px-2.5 py-2 text-[11px] font-medium uppercase tracking-wide text-slate-500", className)}>
      {children}
    </th>
  );
}

export function Td({ children, className, colSpan, title }: { children?: React.ReactNode; className?: string; colSpan?: number; title?: string }) {
  return (
    <td colSpan={colSpan} title={title} className={cn("border-b border-white/[0.05] px-2.5 py-2 align-middle text-slate-300", className)}>
      {children}
    </td>
  );
}

/* ---------------- 小徽标 ---------------- */

export type PillTone = "emerald" | "rose" | "amber" | "cyan" | "slate" | "violet" | "sky";

export function Pill({ tone = "slate", children, testId, className }: { tone?: PillTone; children: React.ReactNode; testId?: string; className?: string }) {
  const cls: Record<PillTone, string> = {
    emerald: "border-emerald-400/35 bg-emerald-500/12 text-emerald-200",
    rose: "border-rose-400/35 bg-rose-500/12 text-rose-200",
    amber: "border-amber-400/35 bg-amber-500/12 text-amber-200",
    cyan: "border-cyan-400/35 bg-cyan-500/12 text-cyan-100",
    slate: "border-white/[0.12] bg-white/[0.05] text-slate-300",
    violet: "border-violet-400/35 bg-violet-500/12 text-violet-200",
    sky: "border-sky-400/35 bg-sky-500/12 text-sky-200",
  };
  return (
    <span
      data-testid={testId}
      className={cn("inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-px text-[10.5px] font-medium leading-tight [&_svg]:size-3", cls[tone], className)}
    >
      {children}
    </span>
  );
}

export function PassIcon({ passed, className }: { passed: boolean; className?: string }) {
  return passed ? (
    <CheckCircle2 className={cn("size-4 text-emerald-400", className)} aria-label="已通过" />
  ) : (
    <XCircle className={cn("size-4 text-rose-400", className)} aria-label="未通过" />
  );
}

export function SeverityBadge({ severity, className }: { severity?: string | null; className?: string }) {
  const m = severityMeta(severity);
  return (
    <span className={cn("inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-px text-[10.5px] font-medium", m.ring, className)}>
      <span className={cn("size-1.5 rounded-full", m.dot)} />
      {m.label}
    </span>
  );
}

export function ShieldAlertMark({ className }: { className?: string }) {
  return <ShieldAlert className={cn("size-4", className)} />;
}

/* ---------------- 表单字段外壳 ---------------- */

export function Field({
  label,
  hint,
  children,
  className,
  htmlFor,
}: {
  label: React.ReactNode;
  hint?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  htmlFor?: string;
}) {
  return (
    <div className={cn("min-w-0 space-y-1.5", className)}>
      <label htmlFor={htmlFor} className="block text-[11.5px] font-medium text-slate-300">
        {label}
      </label>
      {children}
      {hint ? <div className="text-[10.5px] leading-relaxed text-slate-500">{hint}</div> : null}
    </div>
  );
}

export const selectCls =
  "h-9 w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-2.5 text-sm text-slate-100 shadow-sm transition-all hover:border-[rgba(148,178,255,0.28)] focus:border-cyan-400/65 focus:outline-none focus:ring-[3px] focus:ring-cyan-400/15 disabled:cursor-not-allowed disabled:opacity-50";

export function NativeSelect({
  value,
  onChange,
  children,
  testId,
  ariaLabel,
  className,
  disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  children: React.ReactNode;
  testId?: string;
  ariaLabel?: string;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      data-testid={testId}
      aria-label={ariaLabel}
      disabled={disabled}
      className={cn(selectCls, className)}
    >
      {children}
    </select>
  );
}

export function severityOf(sev?: Severity | string | null): string {
  return String(sev || "").toLowerCase();
}

export function busyText(busy?: boolean, text = "处理中…"): string {
  return busy ? text : "";
}
