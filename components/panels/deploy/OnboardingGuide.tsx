"use client";

import * as React from "react";
import { Bot, KeyRound, Lightbulb, Rocket, ShieldCheck, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { CopyButton } from "./shared";

/** 推荐给小白用户直接对 AI 工具说的一句话（“让 AI 来做”）。 */
export const AI_DEPLOY_PROMPT =
  "请使用 nebula-deploy 技能帮我把当前项目发布上线：先运行 nebula doctor 检查环境，再运行 nebula pack 做本地构建和验证，最后运行 nebula deploy 发布。遇到需要我确认的操作（绑定域名、恢复数据、删除应用等），请告诉我并等待我在 NEBULA Console 里确认。";

export interface OnboardingGuideProps {
  /** full：空状态大卡片；compact：折叠/紧凑条。 */
  variant?: "full" | "compact";
  /** 跳转到「令牌」页签（去创建部署令牌）。 */
  onGoTokens?: () => void;
  /** 跳转到「设置」页签。 */
  onGoSettings?: () => void;
  className?: string;
  testId?: string;
}

/**
 * 安装引导 / 空状态（小白视角）：
 * 用三段大白话说明「令牌 → 交给 AI → 让 AI 发布」，强调 AI 只能做受控操作、高风险操作必须人工确认。
 */
export function OnboardingGuide({ variant = "full", onGoTokens, onGoSettings, className, testId }: OnboardingGuideProps) {
  const [open, setOpen] = React.useState(variant === "full");

  if (variant === "compact" && !open) {
    return (
      <div
        data-testid={testId || "deploy-onboarding-compact"}
        className={cn(
          "glass-subtle flex flex-wrap items-center justify-between gap-2 rounded-2xl px-3.5 py-2.5 text-xs",
          className,
        )}
      >
        <span className="flex min-w-0 items-center gap-2 text-slate-300">
          <Lightbulb className="size-4 shrink-0 text-amber-300" />
          <span className="truncate">
            第一次用？不用懂 Linux —— 创建令牌后，把提示词交给 AI 工具，让它帮你发布上线。
          </span>
        </span>
        <Button type="button" variant="secondary" size="sm" data-testid="deploy-onboarding-toggle" onClick={() => setOpen(true)}>
          <Sparkles className="size-3.5" /> 查看“让 AI 来做”步骤
        </Button>
      </div>
    );
  }

  const steps = [
    {
      icon: <KeyRound className="size-4" />,
      title: "1. 创建一个部署令牌",
      desc: "令牌就像一把只能走“受控发布接口”的钥匙：AI 拿不到服务器密码，也执行不了任意命令。",
      action: onGoTokens ? (
        <Button type="button" variant="secondary" size="sm" data-testid="deploy-onboarding-go-tokens" onClick={onGoTokens}>
          <KeyRound className="size-3.5" /> 去创建令牌
        </Button>
      ) : null,
    },
    {
      icon: <Bot className="size-4" />,
      title: "2. 把令牌交给你的 AI 工具",
      desc: "支持 Claude Code / Codex / WorkBuddy。安装脚本或「nebula install-ai」会自动写入技能与 MCP 配置；也可以只把下面的提示词发给 AI。",
      action: onGoSettings ? (
        <Button type="button" variant="outline" size="sm" data-testid="deploy-onboarding-go-settings" onClick={onGoSettings}>
          查看安装说明
        </Button>
      ) : null,
    },
    {
      icon: <Rocket className="size-4" />,
      title: "3. 对 AI 说“帮我发布上线”",
      desc: "AI 会在你电脑上构建并自检，再把产物交给服务器：自动版本化、蓝绿切换、健康检查，失败自动回退。",
      action: null,
    },
  ];

  return (
    <div
      data-testid={variant === "compact" ? "deploy-onboarding-guide" : testId || "deploy-onboarding-guide"}
      className={cn(
        "relative overflow-hidden rounded-2xl border border-cyan-400/20 bg-gradient-to-br from-cyan-400/[0.06] via-transparent to-violet-400/[0.06] p-4",
        className,
      )}
    >
      <div className="pointer-events-none absolute inset-x-8 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/60 to-transparent" />
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-start gap-2.5">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-cyan-400/12 text-cyan-200 ring-1 ring-inset ring-cyan-400/25">
            <Sparkles className="size-4" />
          </span>
          <div className="min-w-0">
            <div className="text-sm font-semibold text-slate-100">不用懂 Linux，让 AI 帮你发布上线</div>
            <div className="mt-0.5 text-xs leading-relaxed text-slate-400">
              只需要三步：创建令牌 → 把令牌交给 AI → 对 AI 说“帮我发布上线”。每一步都可以在面板里看到结果。
            </div>
          </div>
        </div>
        {variant === "compact" ? (
          <Button type="button" variant="ghost" size="sm" data-testid="deploy-onboarding-collapse" onClick={() => setOpen(false)}>
            收起
          </Button>
        ) : null}
      </div>

      <div className="mt-3 grid gap-2 md:grid-cols-3">
        {steps.map((s) => (
          <div key={s.title} className="glass-subtle flex flex-col gap-1.5 rounded-xl border-white/[0.06] p-3">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-100">
              <span className="text-cyan-300">{s.icon}</span>
              {s.title}
            </div>
            <div className="text-[11.5px] leading-relaxed text-slate-400">{s.desc}</div>
            {s.action ? <div className="mt-auto pt-1">{s.action}</div> : null}
          </div>
        ))}
      </div>

      <div className="mt-3 rounded-xl border border-amber-400/25 bg-amber-400/[0.05] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-100">
            <Bot className="size-4 text-amber-300" /> 让 AI 来做：把这段话复制给你的 AI 工具
          </div>
          <CopyButton text={AI_DEPLOY_PROMPT} label="复制提示词" testId="deploy-ai-prompt-copy" />
        </div>
        <pre
          data-testid="deploy-ai-prompt"
          className="mono mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-white/[0.06] bg-black/25 p-2.5 text-[11px] leading-relaxed text-slate-200"
        >
          {AI_DEPLOY_PROMPT}
        </pre>
      </div>

      <div className="mt-2.5 flex items-start gap-1.5 text-[11px] leading-relaxed text-slate-500">
        <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-300/80" />
        安全提示：AI 不能直接 SSH、执行任意命令、写数据库或读取数据库密码；绑定域名、恢复数据、删除应用等高风险操作都会先进入「待确认」，
        必须由你本人点击确认（高风险操作还需再次确认）。
      </div>
    </div>
  );
}

export default OnboardingGuide;
