"use client";

import * as React from "react";
import {
  ChevronDown,
  CircleAlert,
  Loader2,
  MessageCircleQuestion,
  ShieldAlert,
  Sparkles,
  TriangleAlert,
} from "lucide-react";
import { useWenyuState } from "@/lib/panels/wenyubots/store";
import type { NeedView } from "@/lib/panels/wenyubots/types";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { act } from "./BotDialogs";

type Tone = {
  label: string;
  chip: string;
  border: string;
  glow?: string;
  Icon: React.ComponentType<{ className?: string }>;
};

const KIND_META: Record<string, Tone> = {
  permission: {
    label: "权限请求",
    chip: "border-rose-400/35 bg-rose-500/12 text-rose-200",
    border: "border-rose-400/25",
    Icon: ShieldAlert,
  },
  question: {
    label: "提问",
    chip: "border-amber-400/35 bg-amber-500/12 text-amber-200",
    border: "border-amber-400/25",
    Icon: MessageCircleQuestion,
  },
  gate: {
    label: "决策",
    chip: "border-violet-400/35 bg-violet-500/12 text-violet-200",
    border: "border-violet-400/25",
    Icon: Sparkles,
  },
  plan_approval: {
    label: "计划审批",
    chip: "border-cyan-400/35 bg-cyan-500/12 text-cyan-200",
    border: "border-cyan-400/25",
    Icon: Sparkles,
  },
  error_escalation: {
    label: "失败升级",
    chip: "border-rose-400/35 bg-rose-500/12 text-rose-200",
    border: "border-rose-400/25",
    Icon: CircleAlert,
  },
  merge_conflict: {
    label: "合并冲突",
    chip: "border-orange-400/35 bg-orange-500/12 text-orange-200",
    border: "border-orange-400/25",
    Icon: TriangleAlert,
  },
};

function kindMeta(kind?: string): Tone {
  return (
    (kind && KIND_META[kind]) || {
      label: kind || "待办",
      chip: "border-slate-400/30 bg-slate-500/12 text-slate-200",
      border: "border-[rgba(148,178,255,0.14)]",
      Icon: MessageCircleQuestion,
    }
  );
}

interface NormOption {
  value: string;
  label: string;
}

function normOptions(options: unknown): NormOption[] {
  if (!Array.isArray(options)) return [];
  const out: NormOption[] = [];
  for (const o of options) {
    if (typeof o === "string") {
      const v = o.trim();
      if (v) out.push({ value: v, label: v });
    } else if (o && typeof o === "object") {
      const rec = o as Record<string, unknown>;
      const value = String(rec.value ?? rec.id ?? rec.label ?? "").trim();
      const label = String(rec.label ?? rec.value ?? rec.id ?? "").trim();
      if (value) out.push({ value, label: label || value });
    }
  }
  return out;
}

export interface NeedsStripProps {
  botId?: string;
  /** 嵌入式（由 NeedsView 按 Bot 分组渲染）：去掉外层 padding 与重复的标题行 */
  embedded?: boolean;
}

/**
 * 当前（或全部）Bot 的 pending Needs 卡片条。无待办时返回 null。
 * NeedsView 可复用本组件（不传 botId 即展示全部待办）。
 */
export function NeedsStrip({ botId, embedded = false }: NeedsStripProps) {
  const state: any = useWenyuState();
  const allNeeds: NeedView[] = Array.isArray(state?.needs) ? state.needs : [];

  const needsRef = React.useRef(allNeeds);
  needsRef.current = allNeeds;
  React.useEffect(() => {
    if (needsRef.current.length === 0) {
      act("fetchNeeds").catch(() => {
        /* store 已提示 */
      });
    }
  }, []);

  const pending = React.useMemo(
    () => allNeeds.filter((n) => (n.status || "pending") === "pending" && (botId ? n.botId === botId : true)),
    [allNeeds, botId],
  );

  const [busy, setBusy] = React.useState<Record<string, string | null>>({});
  const [denyOpen, setDenyOpen] = React.useState<Record<string, boolean>>({});
  const [denyReason, setDenyReason] = React.useState<Record<string, string>>({});
  const [answerText, setAnswerText] = React.useState<Record<string, string>>({});
  const inflightRef = React.useRef<Record<string, boolean>>({});

  const submit = React.useCallback(async (id: string, body: Record<string, unknown>, actionKey: string) => {
    if (inflightRef.current[id]) return;
    inflightRef.current[id] = true;
    setBusy((b) => ({ ...b, [id]: actionKey }));
    try {
      await act("answerNeed", id, body);
      setDenyOpen((d) => ({ ...d, [id]: false }));
      setAnswerText((t) => ({ ...t, [id]: "" }));
      setDenyReason((r) => ({ ...r, [id]: "" }));
    } catch {
      /* store 已 toast，卡片保持等待重试 */
    } finally {
      inflightRef.current[id] = false;
      setBusy((b) => ({ ...b, [id]: null }));
    }
  }, []);

  if (pending.length === 0) return null;

  return (
    <div
      data-testid="bot-needs-strip"
      data-embedded={embedded ? "1" : "0"}
      className={cn("space-y-2", embedded ? "min-w-0" : "shrink-0 px-3 pt-2.5 sm:px-4")}
      aria-live="polite"
    >
      {!embedded ? (
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-amber-300/90">
          <TriangleAlert className="size-3.5" />
          <span>待你处理</span>
          <span className="rounded-full border border-amber-400/30 bg-amber-500/12 px-1.5 text-[10px] font-bold leading-4 text-amber-200">
            {pending.length}
          </span>
        </div>
      ) : null}
      <div
        className={cn(
          "scrollbar-thin flex flex-col gap-2",
          embedded ? "" : "max-h-[42vh] overflow-y-auto pr-0.5",
        )}
      >
        {pending.map((n) => {
          const meta = kindMeta(n.kind);
          const Icon = meta.Icon;
          const isSubmitting = Boolean(busy[n.id]);
          const title = n.title || n.question || "待处理事项";
          const question = n.question && n.question !== title ? n.question : "";
          const bodyText = n.body && n.body !== title && n.body !== question ? n.body : "";
          const isChoiceKind = n.kind === "question" || n.kind === "gate";
          const allowLabel = n.kind === "plan_approval" ? "批准计划" : "允许";
          const allowChoice = n.kind === "plan_approval" ? "approve" : "allow";
          const risk = (n.risk || "").toLowerCase();
          const highRisk = risk === "high" || risk === "critical";
          const canAlways = n.kind === "permission" && (risk === "" || risk === "low" || risk === "medium");
          const options = normOptions((n as any).options);
          const showDeny = Boolean(denyOpen[n.id]);
          const text = answerText[n.id] || "";
          const reason = denyReason[n.id] || "";

          return (
            <div
              key={n.id}
              data-testid={`bot-needs-card-${n.id}`}
              data-kind={n.kind || ""}
              data-risk={risk}
              data-bot-id={n.botId || ""}
              className={cn(
                "animate-fade-up rounded-xl border bg-[#070c1a]/75 p-3 backdrop-blur-sm",
                meta.border,
                highRisk && "border-rose-400/45",
              )}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className={cn("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold", meta.chip)}>
                  <Icon className="size-3" />
                  {meta.label}
                </span>
                {highRisk ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-rose-400/40 bg-rose-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-rose-200">
                    高风险
                  </span>
                ) : n.risk ? (
                  <span className="rounded-full border border-[rgba(148,178,255,0.14)] bg-white/[0.03] px-2 py-0.5 text-[10.5px] text-slate-400">
                    风险 {risk}
                  </span>
                ) : null}
                {n.priority && n.priority !== "normal" ? (
                  <span className="rounded-full border border-amber-400/25 bg-amber-500/10 px-2 py-0.5 text-[10.5px] text-amber-200/90">
                    {n.priority === "urgent" ? "紧急" : "高优先级"}
                  </span>
                ) : null}
              </div>

              <div className="mt-2 text-[13px] font-semibold leading-snug text-slate-100 break-words">{title}</div>
              {question ? (
                <p className="mt-1 max-h-32 overflow-y-auto whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-slate-300 scrollbar-thin">
                  {question}
                </p>
              ) : null}
              {bodyText ? (
                <p className="mt-1 max-h-36 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed text-slate-400 scrollbar-thin">
                  {bodyText}
                </p>
              ) : null}

              {isChoiceKind ? (
                <div className="mt-2.5 space-y-2">
                  {options.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {options.map((o, idx) => (
                        <button
                          key={`${o.value}-${idx}`}
                          type="button"
                          disabled={isSubmitting}
                          data-testid={`btn-bot-needs-option-${n.id}-${idx}`}
                          onClick={() => void submit(n.id, { choice: o.value, text: o.label }, `opt:${idx}`)}
                          className="inline-flex h-7 min-w-0 max-w-full items-center rounded-lg border border-cyan-400/30 bg-cyan-400/10 px-2.5 text-xs font-medium text-cyan-100 transition-colors hover:bg-cyan-400/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 disabled:opacity-50"
                          title={o.label}
                        >
                          <span className="truncate">{o.label}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                  <div className="flex items-center gap-1.5">
                    <Input
                      data-testid={`bot-need-answer-input-${n.id}`}
                      value={text}
                      onChange={(e) => setAnswerText((t) => ({ ...t, [n.id]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          if (text.trim() && !isSubmitting) void submit(n.id, { text: text.trim() }, "answer");
                        }
                      }}
                      disabled={isSubmitting}
                      placeholder="输入回答…"
                      aria-label="回答内容"
                      className="h-8 min-w-0 flex-1 text-xs"
                      maxLength={4000}
                    />
                    <Button
                      type="button"
                      size="sm"
                      data-testid={`btn-bot-needs-answer-submit-${n.id}`}
                      disabled={isSubmitting || !text.trim()}
                      onClick={() => void submit(n.id, { text: text.trim() }, "answer")}
                      className="h-8 shrink-0 px-3 text-xs"
                    >
                      {busy[n.id] === "answer" ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" /> : null}
                      回答
                    </Button>
                  </div>
                </div>
              ) : null}

              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                {!isChoiceKind ? (
                  <Button
                    type="button"
                    size="sm"
                    data-testid={`btn-bot-needs-allow-${n.id}`}
                    disabled={isSubmitting}
                    onClick={() => void submit(n.id, { choice: allowChoice }, "allow")}
                    className="h-8 px-3 text-xs"
                  >
                    {busy[n.id] === "allow" ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" /> : null}
                    {allowLabel}
                  </Button>
                ) : null}
                {canAlways ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    data-testid={`btn-bot-needs-always-${n.id}`}
                    disabled={isSubmitting}
                    onClick={() => void submit(n.id, { choice: "allow", remember: { scope: "bot" } }, "always")}
                    className="h-8 px-3 text-xs"
                    title="对此 Bot 的同模式请求自动允许"
                  >
                    {busy[n.id] === "always" ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" /> : null}
                    总是允许
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid={`btn-bot-needs-deny-${n.id}`}
                  disabled={isSubmitting}
                  onClick={() => setDenyOpen((d) => ({ ...d, [n.id]: !d[n.id] }))}
                  aria-expanded={showDeny}
                  className="h-8 border-rose-400/25 px-3 text-xs text-rose-200 hover:border-rose-400/50 hover:bg-rose-500/10 hover:text-rose-100"
                >
                  <ChevronDown className={cn("size-3.5 transition-transform", showDeny && "rotate-180")} />
                  拒绝
                </Button>
              </div>

              {showDeny ? (
                <div className="mt-2 flex items-center gap-1.5 rounded-lg border border-rose-400/20 bg-rose-500/[0.05] p-1.5">
                  <Input
                    data-testid={`bot-need-deny-reason-${n.id}`}
                    value={reason}
                    onChange={(e) => setDenyReason((r) => ({ ...r, [n.id]: e.target.value }))}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        if (!isSubmitting) void submit(n.id, { choice: "deny", reason: reason.trim() }, "deny");
                      }
                    }}
                    disabled={isSubmitting}
                    placeholder="拒绝原因（可选）"
                    aria-label="拒绝原因"
                    className="h-8 min-w-0 flex-1 border-rose-400/20 text-xs"
                    maxLength={500}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    data-testid={`btn-bot-needs-deny-confirm-${n.id}`}
                    disabled={isSubmitting}
                    onClick={() => void submit(n.id, { choice: "deny", reason: reason.trim() }, "deny")}
                    className="h-8 shrink-0 px-3 text-xs"
                  >
                    {busy[n.id] === "deny" ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" /> : null}
                    确认拒绝
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid={`btn-bot-needs-deny-cancel-${n.id}`}
                    disabled={isSubmitting}
                    onClick={() => setDenyOpen((d) => ({ ...d, [n.id]: false }))}
                    className="h-8 shrink-0 px-2 text-xs"
                  >
                    取消
                  </Button>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default NeedsStrip;
