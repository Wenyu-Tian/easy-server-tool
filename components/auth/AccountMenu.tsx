"use client";

import * as React from "react";
import { ChevronDown, KeyRound, LogOut, MonitorSmartphone, Settings, ShieldCheck, UserRound } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ChangePasswordDialog, SessionsDialog, TokensDialog } from "@/components/auth/AccountDialogs";
import { cn } from "@/lib/utils";

export interface AccountMenuProps {
  userName: string;
  /** 退出登录（调用 /api/auth/logout 并回到登录页） */
  onLogout: () => void | Promise<void>;
  /** 当前会话失效（踢掉当前会话 / 注销全部） */
  onSignedOut: () => void;
  /** 打开系统设置中心 */
  onOpenSettings?: () => void;
  className?: string;
}

/** 顶栏账户入口：显示管理员用户名 + 下拉菜单（修改密码 / 活跃会话 / API 令牌 / 退出登录）。 */
export function AccountMenu({ userName, onLogout, onSignedOut, onOpenSettings, className }: AccountMenuProps) {
  const [pwdOpen, setPwdOpen] = React.useState(false);
  const [sessionsOpen, setSessionsOpen] = React.useState(false);
  const [tokensOpen, setTokensOpen] = React.useState(false);

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            data-testid="btn-account-menu"
            aria-label="账户菜单"
            title={`账户：${userName}`}
            className={cn(
              "group flex h-9 items-center gap-2 rounded-lg border border-[rgba(148,178,255,0.14)] bg-[rgba(7,12,26,0.6)] px-2 text-xs text-slate-300 transition-all hover:border-cyan-400/40 hover:text-cyan-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60",
              className,
            )}
          >
            <span className="flex size-6 items-center justify-center rounded-md bg-gradient-to-br from-cyan-400/25 to-violet-500/25 text-cyan-200">
              <UserRound className="size-3.5" />
            </span>
            <span className="mono hidden max-w-[100px] truncate text-[12px] font-medium sm:inline">{userName}</span>
            <ChevronDown className="size-3 text-slate-500 transition-transform group-data-[state=open]:rotate-180" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56" data-testid="account-menu-content">
          <DropdownMenuLabel className="flex items-center gap-2 normal-case tracking-normal">
            <ShieldCheck className="size-3.5 text-emerald-400" />
            <span className="text-slate-200">{userName}</span>
            <span className="rounded-full border border-[rgba(148,178,255,0.16)] px-1.5 py-0.5 text-[10px] tracking-wide text-slate-400">管理员</span>
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem data-testid="account-menu-change-password" onSelect={() => setPwdOpen(true)}>
            <KeyRound />
            <span>修改密码</span>
          </DropdownMenuItem>
          <DropdownMenuItem data-testid="account-menu-sessions" onSelect={() => setSessionsOpen(true)}>
            <MonitorSmartphone />
            <span>活跃会话</span>
          </DropdownMenuItem>
          <DropdownMenuItem data-testid="account-menu-tokens" onSelect={() => setTokensOpen(true)}>
            <ShieldCheck />
            <span>API 令牌</span>
          </DropdownMenuItem>
          {onOpenSettings ? (
            <DropdownMenuItem data-testid="account-menu-settings" onSelect={() => onOpenSettings()}>
              <Settings />
              <span>系统设置</span>
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            data-testid="account-menu-logout"
            onSelect={() => void onLogout()}
            className="text-rose-200 focus:bg-rose-500/15 focus:text-rose-100 [&_svg]:!text-rose-300"
          >
            <LogOut />
            <span>退出登录</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <ChangePasswordDialog open={pwdOpen} onOpenChange={setPwdOpen} />
      <SessionsDialog open={sessionsOpen} onOpenChange={setSessionsOpen} onSignedOut={onSignedOut} />
      <TokensDialog open={tokensOpen} onOpenChange={setTokensOpen} />
    </>
  );
}
