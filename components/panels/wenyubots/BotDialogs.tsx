"use client";

import * as React from "react";
import { Check, CircleAlert, Loader2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import * as wenyuStore from "@/lib/panels/wenyubots/store";
import { useWenyuState } from "@/lib/panels/wenyubots/store";
import type { AgentInfo, BotNode, ChatBrief, ProjectNode, WorkspaceBrief } from "@/lib/panels/wenyubots/types";
import type { HostPublic } from "@/lib/types";
import { errorMessage } from "@/lib/api";
import { cn, colorForHost, HOST_COLORS, basename } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

/* ------------------------------------------------------------------ */
/* 共享工具（store 调用 / 头像 / 缩写徽标）                              */
/* ------------------------------------------------------------------ */

type AnyFn = (...args: any[]) => any;

/** 兼容 store 的两种导出形态：命名 action 或 actions 对象。 */
export function act<T = any>(name: string, ...args: any[]): Promise<T> {
  const mod = wenyuStore as unknown as Record<string, any>;
  const actions = (mod && mod.actions && typeof mod.actions === "object" ? mod.actions : {}) as Record<string, AnyFn>;
  const fn: AnyFn | undefined =
    typeof actions[name] === "function" ? actions[name] : typeof mod?.[name] === "function" ? (mod[name] as AnyFn) : undefined;
  if (!fn) return Promise.resolve(undefined as unknown as T);
  try {
    return Promise.resolve(fn(...args) as Promise<T> | T);
  } catch (err) {
    return Promise.reject(err);
  }
}

export const COLOR_PRESETS = HOST_COLORS;

export const AVATAR_PRESETS: { key: string; emoji: string; label: string }[] = [
  { key: "mascot:A1", emoji: "🤖", label: "机器人" },
  { key: "mascot:A2", emoji: "🦉", label: "猫头鹰" },
  { key: "mascot:A3", emoji: "🐱", label: "小猫" },
  { key: "mascot:A4", emoji: "🦊", label: "狐狸" },
  { key: "mascot:A5", emoji: "🐙", label: "章鱼" },
  { key: "mascot:A6", emoji: "🐷", label: "小猪" },
  { key: "mascot:A7", emoji: "🐼", label: "熊猫" },
  { key: "mascot:A8", emoji: "🐸", label: "青蛙" },
];

const AVATAR_EMOJI: Record<string, string> = {
  "mascot:a1": "🤖",
  "mascot:a2": "🦉",
  "mascot:a3": "🐱",
  "mascot:a4": "🦊",
  "mascot:a5": "🐙",
  "mascot:a6": "🐷",
  "mascot:a7": "🐼",
  "mascot:a8": "🐸",
  robot: "🤖",
  owl: "🦉",
  cat: "🐱",
  fox: "🦊",
  octopus: "🐙",
  pig: "🐷",
  panda: "🐼",
  frog: "🐸",
  dog: "🐶",
  penguin: "🐧",
  unicorn: "🦄",
};

export function avatarGlyph(avatar?: string, name?: string): string {
  const raw = (avatar || "").trim();
  if (raw) {
    const lower = raw.toLowerCase();
    if (AVATAR_EMOJI[lower]) return AVATAR_EMOJI[lower];
    if (/^mascot:a[1-8]$/.test(lower)) return AVATAR_EMOJI[lower] || "🤖";
    // 已经是 emoji 或任意短字符：直接展示
    const chars = Array.from(raw);
    if (chars.length <= 2 && !/^[a-z0-9_-]+$/i.test(raw)) return raw;
  }
  const first = Array.from((name || "").trim())[0];
  return first ? first.toUpperCase() : "B";
}

export function withAlpha(hex: string | undefined, alpha: number): string {
  const c = hex && /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : "#22d3ee";
  const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255)
    .toString(16)
    .padStart(2, "0");
  return `${c}${a}`;
}

export function abbrOf(name?: string, abbr?: string): string {
  const raw = (abbr || "").trim();
  if (raw) return Array.from(raw).slice(0, 2).join("").toUpperCase();
  const n = (name || "").trim();
  if (!n) return "??";
  const words = n.split(/[\s_\-\/]+/).filter(Boolean);
  if (words.length >= 2) {
    return (Array.from(words[0])[0] + Array.from(words[1])[0]).toUpperCase();
  }
  return Array.from(words[0]).slice(0, 2).join("").toUpperCase();
}

export function BotAvatar({
  bot,
  size = "md",
  testId,
  className,
  title,
}: {
  bot: { name?: string; avatar?: string; color?: string };
  size?: "sm" | "md" | "lg";
  testId?: string;
  className?: string;
  title?: string;
}) {
  const color = bot.color && /^#[0-9a-fA-F]{6}$/.test(bot.color) ? bot.color : colorForHost(bot.name || "bot");
  const glyph = avatarGlyph(bot.avatar, bot.name);
  const sizeCls = size === "sm" ? "size-6 text-[13px]" : size === "lg" ? "size-11 text-xl" : "size-9 text-[17px]";
  return (
    <span
      data-testid={testId}
      title={title ?? bot.name}
      aria-hidden={testId ? undefined : true}
      className={cn(
        "relative inline-flex shrink-0 select-none items-center justify-center rounded-full border font-semibold leading-none",
        sizeCls,
        className,
      )}
      style={{
        backgroundColor: withAlpha(color, 0.16),
        borderColor: withAlpha(color, 0.45),
        color,
        boxShadow: `0 0 0 1px ${withAlpha(color, 0.10)}, 0 0 18px -8px ${withAlpha(color, 0.85)}`,
      }}
    >
      <span className="leading-none">{glyph}</span>
    </span>
  );
}

export function AbbrBadge({
  abbr,
  color,
  error,
  testId,
  title,
  className,
}: {
  abbr?: string;
  color?: string;
  error?: boolean;
  testId?: string;
  title?: string;
  className?: string;
}) {
  const text = abbrOf(undefined, abbr || "??");
  const c = color && /^#[0-9a-fA-F]{6}$/.test(color) ? color : "#22d3ee";
  return (
    <span
      data-testid={testId}
      data-error={error ? "1" : "0"}
      title={title}
      className={cn(
        "inline-flex h-[18px] min-w-[22px] shrink-0 items-center justify-center rounded-md px-1 font-mono text-[10px] font-semibold uppercase leading-none tracking-wide",
        error && "border border-rose-400/40 bg-rose-500/15 text-rose-200",
        className,
      )}
      style={error ? undefined : { backgroundColor: withAlpha(c, 0.16), color: c, border: `1px solid ${withAlpha(c, 0.3)}` }}
    >
      {text}
    </span>
  );
}

/** 提交中时阻止 Esc / 点击外部关闭（不能用 onOpenChange 守卫，否则程序化关闭也会被吞掉）。 */
function busyGuard(busy: boolean) {
  return {
    onEscapeKeyDown: (e: KeyboardEvent) => {
      if (busy) e.preventDefault();
    },
    onInteractOutside: (e: Event) => {
      if (busy) e.preventDefault();
    },
  };
}

function FieldError({ children, testId }: { children: React.ReactNode; testId?: string }) {
  if (!children) return null;
  return (
    <p role="alert" data-testid={testId} className="flex items-center gap-1.5 text-xs text-rose-300">
      <TriangleAlert className="size-3.5 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

function FormLabel({ htmlFor, children, hint }: { htmlFor?: string; children: React.ReactNode; hint?: string }) {
  return (
    <div className="mb-1.5 flex items-baseline justify-between gap-2">
      <label htmlFor={htmlFor} className="text-xs font-medium text-slate-300">
        {children}
      </label>
      {hint ? <span className="text-[11px] text-slate-500">{hint}</span> : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* BotDialog：新建 / 编辑 Bot                                           */
/* ------------------------------------------------------------------ */

export interface BotDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bot?: BotNode | null;
  defaultAgent?: string;
}

type AgentId = "claude" | "codex" | "shell";
const AGENTS: { id: AgentId; label: string; hint: string; builtin?: boolean }[] = [
  { id: "claude", label: "Claude Code", hint: "claude -p" },
  { id: "codex", label: "Codex", hint: "codex exec" },
  { id: "shell", label: "Shell 命令", hint: "sh -c", builtin: true },
];

export function BotDialog({ open, onOpenChange, bot, defaultAgent }: BotDialogProps) {
  const editing = Boolean(bot && bot.id);
  const [name, setName] = React.useState("");
  const [agent, setAgent] = React.useState<AgentId>("claude");
  const [avatar, setAvatar] = React.useState("mascot:A1");
  const [color, setColor] = React.useState("#22d3ee");
  const [specialty, setSpecialty] = React.useState("");
  const [model, setModel] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [agentsProbed, setAgentsProbed] = React.useState(false);
  const wenyuState = useWenyuState();
  const agents = Array.isArray(wenyuState.agents) ? wenyuState.agents : [];
  const nameRef = React.useRef<HTMLInputElement>(null);

  const installedOf = React.useCallback(
    (id: AgentId): boolean => {
      if (id === "shell") return true;
      if (!agentsProbed) return true; // 探测完成前不禁用，避免闪烁
      const info = agents.find((x) => x.id === id);
      return Boolean(info && info.installed);
    },
    [agents, agentsProbed],
  );
  const missing = (id: AgentId): boolean => !installedOf(id);

  React.useEffect(() => {
    if (!open) return;
    let alive = true;
    setName(bot?.name ?? "");
    const a = String(bot?.agent || defaultAgent || "claude") as AgentId;
    setAgent(AGENTS.some((x) => x.id === a) ? a : "claude");
    setAvatar(bot?.avatar || "mascot:A1");
    setColor(bot?.color || "#22d3ee");
    setSpecialty(bot?.specialty || "");
    setModel(bot?.model || "");
    setError(null);
    setBusy(false);
    setAgentsProbed(false);
    // 探测本机已安装的 CLI；新建时若默认 Agent 未安装则自动回退到 Shell
    void act<AgentInfo[]>("loadAgents")
      .then((list) => {
        if (!alive) return;
        setAgentsProbed(true);
        if (editing) return;
        const arr = Array.isArray(list) ? list : [];
        const ok = (id: AgentId) => id === "shell" || arr.some((x) => x.id === id && x.installed);
        if (!ok(a)) {
          const firstAI = (["claude", "codex"] as AgentId[]).find((id) => ok(id));
          setAgent(firstAI || "shell");
        }
      })
      .catch(() => {
        if (alive) setAgentsProbed(true);
      });
    return () => {
      alive = false;
    };
  }, [open, bot, defaultAgent, editing]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError("请输入 Bot 名称");
      nameRef.current?.focus();
      return;
    }
    if (Array.from(trimmed).length > 40) {
      setError("Bot 名称最多 40 个字符");
      return;
    }
    if (agent !== "shell" && !installedOf(agent)) {
      const label = AGENTS.find((x) => x.id === agent)?.label || agent;
      setError(`本机未检测到 ${label}，无法使用该 Agent：请先到「软件中心」安装，或改选 Shell 命令 / 其他已安装的 Agent`);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const payload = { name: trimmed, agent, avatar, color, specialty: specialty.trim(), model: model.trim() };
      if (editing && bot?.id) {
        await act("updateBot", bot.id, payload);
        toast.success(`已更新 Bot「${trimmed}」`);
      } else {
        const res = await act("createBot", payload);
        const newId: string | undefined = res?.id || res?.bot?.id || res?.botId;
        toast.success(`已创建 Bot「${trimmed}」`);
        if (newId) {
          try {
            await act("selectBot", newId);
          } catch {
            /* store 已提示 */
          }
        }
      }
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err) || "保存失败，请重试");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" data-testid="bot-dialog" {...busyGuard(busy)}>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{editing ? "编辑 Bot" : "新建 Bot"}</DialogTitle>
            <DialogDescription>
              {editing ? `修改「${bot?.name || ""}」的名称、头像与 Agent 配置。` : "创建一个 Bot 开始对话与自动分派任务，主聊天会自动创建。"}
            </DialogDescription>
          </DialogHeader>

          <div>
            <FormLabel htmlFor="bot-dialog-name">名称</FormLabel>
            <Input
              id="bot-dialog-name"
              ref={nameRef}
              data-testid="bot-dialog-name"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (error) setError(null);
              }}
              placeholder="例如：简单bot"
              maxLength={40}
              autoComplete="off"
            />
            {error ? (
              <div className="mt-1.5">
                <FieldError testId="bot-dialog-name-error">{error}</FieldError>
              </div>
            ) : null}
          </div>

          <div>
            <FormLabel>Agent</FormLabel>
            <div
              role="radiogroup"
              aria-label="Agent"
              data-testid="bot-dialog-agent"
              data-value={agent}
              className="grid grid-cols-3 gap-1.5"
            >
              {AGENTS.map((a) => {
                const on = agent === a.id;
                const unavailable = a.id !== "shell" && agentsProbed && missing(a.id);
                const checking = a.id !== "shell" && !agentsProbed;
                return (
                  <button
                    key={a.id}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    aria-disabled={unavailable || undefined}
                    disabled={unavailable}
                    data-testid={`bot-dialog-agent-${a.id}`}
                    data-installed={a.id === "shell" ? "1" : checking ? "unknown" : unavailable ? "0" : "1"}
                    title={
                      unavailable
                        ? `本机未检测到 ${a.label}，请先到软件中心安装`
                        : a.builtin
                          ? "内置命令执行器（sh -c）：不是 AI 智能体，用于运行脚本 / 测试，无需安装"
                          : `${a.label}（${a.hint}）`
                    }
                    onClick={() => {
                      if (unavailable) return;
                      setAgent(a.id);
                      if (error) setError(null);
                    }}
                    className={cn(
                      "relative flex flex-col items-start gap-0.5 rounded-xl border px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60",
                      on
                        ? "border-cyan-400/50 bg-cyan-400/10 text-cyan-100"
                        : "border-[rgba(148,178,255,0.12)] bg-white/[0.02] text-slate-300 hover:bg-white/[0.05]",
                      unavailable &&
                        "cursor-not-allowed border-dashed border-[rgba(148,168,200,0.16)] bg-white/[0.015] text-slate-500 opacity-60 hover:bg-white/[0.015]",
                    )}
                  >
                    <span className="w-full truncate text-xs font-semibold" title={a.label}>{a.label}</span>
                    <span className="font-mono text-[10px] text-slate-500">{a.hint}</span>
                    {a.builtin ? (
                      <span className="mt-0.5 rounded-full border border-slate-500/40 bg-slate-500/10 px-1.5 py-px text-[9px] leading-[13px] text-slate-400">内置 · 无需安装</span>
                    ) : checking ? (
                      <span className="mt-0.5 rounded-full border border-slate-500/30 px-1.5 py-px text-[9px] leading-[13px] text-slate-500" data-testid={`bot-dialog-agent-${a.id}-status`}>检测中…</span>
                    ) : unavailable ? (
                      <span className="mt-0.5 rounded-full border border-rose-400/35 bg-rose-500/10 px-1.5 py-px text-[9px] leading-[13px] text-rose-300" data-testid={`bot-dialog-agent-${a.id}-status`}>未安装 · 已禁用</span>
                    ) : (
                      <span className="mt-0.5 rounded-full border border-emerald-400/30 bg-emerald-500/10 px-1.5 py-px text-[9px] leading-[13px] text-emerald-300" data-testid={`bot-dialog-agent-${a.id}-status`}>已安装</span>
                    )}
                  </button>
                );
              })}
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500" data-testid="bot-dialog-agent-hint">
              {agentsProbed && (missing("claude") || missing("codex")) ? (
                <span className="text-amber-300/90">
                  未检测到 {[missing("claude") ? "Claude Code" : "", missing("codex") ? "Codex" : ""].filter(Boolean).join(" / ")}，对应选项已禁用；可在
                  <button
                    type="button"
                    className="mx-0.5 text-cyan-300 underline underline-offset-2 hover:text-cyan-200"
                    data-testid="bot-dialog-open-software"
                    onClick={() => {
                      onOpenChange(false);
                      try {
                        window.dispatchEvent(new CustomEvent("nebula:navigate", { detail: { view: "software" } }));
                      } catch {
                        /* ignore */
                      }
                    }}
                  >
                    软件中心
                  </button>
                  一键安装。
                </span>
              ) : (
                "Claude Code / Codex 为 AI 智能体（自动分派任务）；Shell 命令是内置执行器（sh -c，非 AI），仅运行脚本或做测试。"
              )}
            </p>
          </div>

          <div>
            <FormLabel hint={`当前：${avatarGlyph(avatar, name) || "B"}`}>头像</FormLabel>
            <div
              data-testid="bot-dialog-avatar"
              data-value={avatar}
              className="grid grid-cols-8 gap-1.5"
              role="group"
              aria-label="头像预设"
            >
              {AVATAR_PRESETS.map((p) => {
                const on = avatar === p.key;
                return (
                  <button
                    key={p.key}
                    type="button"
                    aria-label={p.label}
                    aria-pressed={on}
                    title={p.label}
                    data-testid={`bot-dialog-avatar-${p.key.replace(":", "-")}`}
                    onClick={() => setAvatar(p.key)}
                    className={cn(
                      "flex h-9 items-center justify-center rounded-xl border text-lg transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60",
                      on
                        ? "border-cyan-400/60 bg-cyan-400/12 shadow-[0_0_18px_-8px_rgba(34,211,238,0.8)]"
                        : "border-[rgba(148,178,255,0.12)] bg-white/[0.02] hover:bg-white/[0.06]",
                    )}
                  >
                    <span className="leading-none">{p.emoji}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <FormLabel>主题色</FormLabel>
            <div
              data-testid="bot-dialog-color"
              data-value={color}
              className="flex flex-wrap gap-2"
              role="group"
              aria-label="颜色预设"
            >
              {COLOR_PRESETS.map((c, i) => {
                const on = color.toLowerCase() === c.value.toLowerCase();
                return (
                  <button
                    key={c.value}
                    type="button"
                    aria-label={c.name}
                    aria-pressed={on}
                    title={c.name}
                    data-testid={`bot-dialog-color-${i}`}
                    onClick={() => setColor(c.value)}
                    className={cn(
                      "flex size-6 items-center justify-center rounded-full transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60",
                      on && "ring-2 ring-white/80 ring-offset-2 ring-offset-[#0b1122]",
                    )}
                    style={{ backgroundColor: c.value, boxShadow: `0 0 12px -4px ${c.value}` }}
                  >
                    {on ? <Check className="size-3 text-[#04131a]" strokeWidth={3} /> : null}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <FormLabel htmlFor="bot-dialog-specialty" hint="可选">
                专长
              </FormLabel>
              <Input
                id="bot-dialog-specialty"
                data-testid="bot-dialog-specialty"
                value={specialty}
                onChange={(e) => setSpecialty(e.target.value)}
                placeholder="例如：运维助手"
                maxLength={60}
                autoComplete="off"
              />
            </div>
            <div>
              <FormLabel htmlFor="bot-dialog-model" hint="可选">
                模型
              </FormLabel>
              <Input
                id="bot-dialog-model"
                data-testid="bot-dialog-model"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="默认"
                maxLength={80}
                autoComplete="off"
              />
            </div>
          </div>

          <DialogFooter className="mt-1">
            <Button
              type="button"
              variant="outline"
              data-testid="bot-dialog-cancel"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              取消
            </Button>
            <Button type="submit" data-testid="bot-dialog-submit" disabled={busy}>
              {busy ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" /> : null}
              {editing ? "保存修改" : "创建 Bot"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* ProjectDialog                                                        */
/* ------------------------------------------------------------------ */

export interface ProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ProjectDialog({ open, onOpenChange }: ProjectDialogProps) {
  const [name, setName] = React.useState("");
  const [abbr, setAbbr] = React.useState("");
  const [color, setColor] = React.useState("#22d3ee");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    if (!open) return;
    setName("");
    setAbbr("");
    setColor("#22d3ee");
    setError(null);
    setBusy(false);
  }, [open]);

  const derived = abbr.trim() || abbrOf(name || "??");

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError("请输入项目名称");
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await act("createProject", { name: trimmed, abbr: abbr.trim() || undefined, color });
      toast.success(`已创建项目「${trimmed}」`);
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err) || "创建项目失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" data-testid="project-dialog" {...busyGuard(busy)}>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>新建项目</DialogTitle>
            <DialogDescription>项目用于组织工作区（目录 / worktree），可关联到 Bot 的任务执行。</DialogDescription>
          </DialogHeader>

          <div>
            <FormLabel htmlFor="project-dialog-name">项目名称</FormLabel>
            <Input
              id="project-dialog-name"
              data-testid="project-dialog-name"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (error) setError(null);
              }}
              placeholder="例如：terminal-console"
              maxLength={60}
              autoComplete="off"
            />
            {error ? (
              <div className="mt-1.5">
                <FieldError testId="project-dialog-error">{error}</FieldError>
              </div>
            ) : null}
          </div>

          <div className="grid grid-cols-[1fr_auto] items-end gap-3">
            <div>
              <FormLabel htmlFor="project-dialog-abbr" hint={`预览：${derived}`}>
                缩写（最多 2 位）
              </FormLabel>
              <Input
                id="project-dialog-abbr"
                data-testid="project-dialog-abbr"
                value={abbr}
                onChange={(e) => setAbbr(e.target.value.toUpperCase())}
                placeholder={abbrOf(name || "??")}
                maxLength={2}
                autoComplete="off"
              />
            </div>
            <AbbrBadge abbr={derived} color={color} className="mb-1 !h-9 !min-w-[36px] !text-sm" />
          </div>

          <div>
            <FormLabel>主题色</FormLabel>
            <div data-testid="project-dialog-color" data-value={color} className="flex flex-wrap gap-2" role="group" aria-label="颜色预设">
              {COLOR_PRESETS.map((c, i) => {
                const on = color.toLowerCase() === c.value.toLowerCase();
                return (
                  <button
                    key={c.value}
                    type="button"
                    aria-label={c.name}
                    aria-pressed={on}
                    title={c.name}
                    data-testid={`project-dialog-color-${i}`}
                    onClick={() => setColor(c.value)}
                    className={cn(
                      "flex size-6 items-center justify-center rounded-full transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60",
                      on && "ring-2 ring-white/80 ring-offset-2 ring-offset-[#0b1122]",
                    )}
                    style={{ backgroundColor: c.value, boxShadow: `0 0 12px -4px ${c.value}` }}
                  >
                    {on ? <Check className="size-3 text-[#04131a]" strokeWidth={3} /> : null}
                  </button>
                );
              })}
            </div>
          </div>

          <DialogFooter className="mt-1">
            <Button type="button" variant="outline" data-testid="project-dialog-cancel" onClick={() => onOpenChange(false)} disabled={busy}>
              取消
            </Button>
            <Button type="submit" data-testid="project-dialog-submit" disabled={busy}>
              {busy ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" /> : null}
              创建项目
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* WorkspaceDialog                                                      */
/* ------------------------------------------------------------------ */

export interface WorkspaceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId?: string | null;
  hosts?: HostPublic[];
}

const LOCAL_HOST = "__local__";

export function WorkspaceDialog({ open, onOpenChange, projectId, hosts }: WorkspaceDialogProps) {
  const state: any = useWenyuState();
  const projects: ProjectNode[] = state?.snapshot?.projects ?? [];
  const projectsKey = projects.map((p) => p.id).join(",");
  const projectsRef = React.useRef(projects);
  projectsRef.current = projects;

  const [proj, setProj] = React.useState("");
  const [name, setName] = React.useState("");
  const [path, setPath] = React.useState("");
  const [hostId, setHostId] = React.useState(LOCAL_HOST);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    if (!open) return;
    const list = projectsRef.current;
    setProj(projectId && list.some((p) => p.id === projectId) ? projectId : list[0]?.id || "");
    setName("");
    setPath("");
    setHostId(LOCAL_HOST);
    setError(null);
    setBusy(false);
  }, [open, projectId]);

  React.useEffect(() => {
    if (!open) return;
    const list = projectsRef.current;
    if ((!proj || !list.some((p) => p.id === proj)) && list[0]?.id) setProj(list[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, proj, projectsKey]);

  const hostOptions = hosts || [];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!proj) {
      setError("请先选择项目（如无项目请先新建项目）");
      return;
    }
    const p = path.trim();
    if (!p) {
      setError("请输入工作区路径");
      return;
    }
    if (!p.startsWith("/")) {
      setError("工作区路径必须是绝对路径（以 / 开头）");
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const payload: Record<string, unknown> = {
        projectId: proj,
        name: name.trim() || basename(p) || "workspace",
        path: p,
      };
      if (hostId && hostId !== LOCAL_HOST) payload.hostId = hostId;
      const res = await act("createWorkspace", payload);
      const wsId: string | undefined = res?.id || res?.workspace?.id || res?.workspaceId;
      toast.success(`已创建工作区「${String(payload.name)}」`);
      if (wsId) {
        try {
          await act("selectWorkspace", wsId);
        } catch {
          /* store 已提示 */
        }
      }
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err) || "创建工作区失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" data-testid="workspace-dialog" {...busyGuard(busy)}>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>新建工作区</DialogTitle>
            <DialogDescription>工作区是项目下的一个目录或 worktree，Bot 的任务会在绑定工作区中执行。</DialogDescription>
          </DialogHeader>

          {projects.length === 0 ? (
            <p className="rounded-xl border border-amber-400/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
              还没有项目，请先在左栏项目区新建一个项目。
            </p>
          ) : null}

          <div>
            <FormLabel>所属项目</FormLabel>
            <Select value={proj} onValueChange={setProj} disabled={projects.length === 0}>
              <SelectTrigger data-testid="workspace-dialog-project" aria-label="所属项目">
                <SelectValue placeholder="选择项目" />
              </SelectTrigger>
              <SelectContent>
                {projects.map((p) => (
                  <SelectItem key={p.id} value={p.id} data-testid={`workspace-dialog-project-item-${p.id}`}>
                    {p.abbr ? `${p.abbr} · ${p.name}` : p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div>
            <FormLabel htmlFor="workspace-dialog-path">路径</FormLabel>
            <Input
              id="workspace-dialog-path"
              data-testid="workspace-dialog-path"
              value={path}
              onChange={(e) => {
                setPath(e.target.value);
                if (error) setError(null);
              }}
              placeholder="/srv/projects/my-app"
              autoComplete="off"
              spellCheck={false}
              className="font-mono text-[13px]"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <FormLabel htmlFor="workspace-dialog-name" hint="可选">
                名称
              </FormLabel>
              <Input
                id="workspace-dialog-name"
                data-testid="workspace-dialog-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={path.trim() ? basename(path) || "main" : "默认取目录名"}
                maxLength={60}
                autoComplete="off"
              />
            </div>
            <div>
              <FormLabel>主机</FormLabel>
              <Select value={hostId} onValueChange={setHostId}>
                <SelectTrigger data-testid="workspace-dialog-host" aria-label="主机">
                  <SelectValue placeholder="本机" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={LOCAL_HOST} data-testid="workspace-dialog-host-local">
                    本机
                  </SelectItem>
                  {hostOptions.map((h) => (
                    <SelectItem key={h.id} value={h.id} data-testid={`workspace-dialog-host-item-${h.id}`}>
                      {h.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {error ? <FieldError testId="workspace-dialog-error">{error}</FieldError> : null}

          <DialogFooter className="mt-1">
            <Button type="button" variant="outline" data-testid="workspace-dialog-cancel" onClick={() => onOpenChange(false)} disabled={busy}>
              取消
            </Button>
            <Button type="submit" data-testid="workspace-dialog-submit" disabled={busy || projects.length === 0}>
              {busy ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" /> : null}
              创建工作区
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* RenameChatDialog                                                     */
/* ------------------------------------------------------------------ */

export interface RenameChatDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  chat?: (Partial<ChatBrief> & { id?: string; title?: string }) | null;
}

export function RenameChatDialog({ open, onOpenChange, chat }: RenameChatDialogProps) {
  const [title, setTitle] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (!open) return;
    setTitle(chat?.title || "");
    setError(null);
    setBusy(false);
  }, [open, chat]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const trimmed = title.trim();
    if (!trimmed) {
      setError("请输入聊天标题");
      inputRef.current?.focus();
      return;
    }
    if (!chat?.id) {
      onOpenChange(false);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await act("renameChat", chat.id, trimmed);
      toast.success("已重命名聊天");
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err) || "重命名失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" data-testid="rename-dialog" {...busyGuard(busy)}>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>重命名聊天</DialogTitle>
            <DialogDescription>为这个聊天设置一个更容易识别的标题。</DialogDescription>
          </DialogHeader>
          <div>
            <FormLabel htmlFor="rename-dialog-input">聊天标题</FormLabel>
            <Input
              id="rename-dialog-input"
              ref={inputRef}
              data-testid="rename-dialog-input"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                if (error) setError(null);
              }}
              placeholder="例如：主聊天 / 清理构建缓存"
              maxLength={80}
              autoComplete="off"
            />
            {error ? (
              <div className="mt-1.5">
                <FieldError testId="rename-dialog-error">{error}</FieldError>
              </div>
            ) : null}
          </div>
          <DialogFooter className="mt-1">
            <Button type="button" variant="outline" data-testid="rename-dialog-cancel" onClick={() => onOpenChange(false)} disabled={busy}>
              取消
            </Button>
            <Button type="submit" data-testid="rename-dialog-submit" disabled={busy}>
              {busy ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" /> : null}
              保存
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* WorkspaceErrorDialog（bot-error-dialog）                              */
/* ------------------------------------------------------------------ */

export interface WorkspaceErrorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  ws?: (Partial<WorkspaceBrief> & { id?: string; name?: string; error?: { code: string; message?: string; at?: string } | null }) | null;
}

export function WorkspaceErrorDialog({ open, onOpenChange, ws }: WorkspaceErrorDialogProps) {
  const [busy, setBusy] = React.useState<"retry" | "abandon" | null>(null);
  const err = ws?.error;

  React.useEffect(() => {
    if (open) setBusy(null);
  }, [open]);

  const handleRetry = async () => {
    if (busy || !ws?.id) return;
    setBusy("retry");
    try {
      const res = await act("retryWorkspaceDelete", ws.id);
      const stillFailed = Boolean(res?.error) || res?.status === "delete_failed" || res?.status === "error";
      if (stillFailed) {
        toast.error("仍然删除失败", { description: res?.error?.message || "请检查工作区目录或主机状态后重试" });
      } else {
        toast.success("已重试删除工作区");
        // 强制刷新快照（绕过 ETag/节流），让已删除工作区的行从侧栏消失
        try {
          await act("refreshWenyuHard");
        } catch {
          /* ignore */
        }
        onOpenChange(false);
      }
    } catch (e) {
      toast.error("重试删除失败", { description: errorMessage(e) });
    } finally {
      setBusy(null);
    }
  };

  const handleAbandon = () => {
    setBusy("abandon");
    toast.info("已忽略该错误");
    setBusy(null);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" data-testid="bot-error-dialog" {...busyGuard(busy !== null)}>
        <DialogHeader>
          <div className="mb-2 flex items-center gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-rose-400/30 bg-rose-500/15 text-rose-300">
              <CircleAlert className="size-5" />
            </div>
            <div className="min-w-0">
              <DialogTitle className="truncate">工作区操作失败</DialogTitle>
              <DialogDescription className="mt-1 truncate">{ws?.name || "工作区"}</DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="rounded-xl border border-rose-400/25 bg-rose-500/[0.07] p-3 text-sm">
          <div className="mb-1 flex items-center gap-2">
            <span className="rounded-md border border-rose-400/30 bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-rose-200">
              {err?.code || "error"}
            </span>
            <span className="text-xs font-semibold text-rose-200">{errLabel(err?.code, err?.message)}</span>
          </div>
          <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-rose-100/90">
            {err?.message || "操作失败，请稍后重试。"}
          </p>
          {err?.at ? <p className="mt-2 text-[11px] text-rose-300/70">发生时间：{err.at}</p> : null}
        </div>

        <DialogFooter className="mt-1">
          <Button type="button" variant="outline" data-testid="btn-bot-error-abandon" onClick={handleAbandon} disabled={busy !== null}>
            放弃
          </Button>
          <Button type="button" variant="destructive" data-testid="btn-bot-error-retry" onClick={handleRetry} disabled={busy !== null}>
            {busy === "retry" ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" /> : null}
            重试删除
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function errLabel(code?: string, message?: string): string {
  switch (code) {
    case "delete_failed":
      return "删除失败";
    case "push_failed":
      return "推送失败";
    case "merge_conflict":
      return "合并冲突";
    case "verify_failed":
      return "校验失败";
    case "permission":
      return "需要授权";
    case "offline":
      return "主机离线";
    default:
      return (message || "").slice(0, 24) || "错误";
  }
}

export default BotDialog;
