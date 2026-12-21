"use client";

import * as React from "react";
import {
  Activity,
  Check,
  Clock,
  Copy,
  Files,
  KeyRound,
  Loader2,
  Lock,
  MoreHorizontal,
  Pencil,
  Server,
  Terminal,
  Trash2,
  Wrench,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn, copyToClipboard, formatRelativeTime } from "@/lib/utils";
import type { HostPublic } from "@/lib/types";

export interface HostCardProps {
  host: HostPublic;
  testing?: boolean;
  onConnect: (host: HostPublic) => void;
  onFiles: (host: HostPublic) => void;
  onTest: (host: HostPublic) => void;
  onEdit: (host: HostPublic) => void;
  onDelete: (host: HostPublic) => void;
  /** 右键主机卡片：打开自定义主机右键菜单（与侧栏主机项复用同一 HostContextMenu 动作） */
  onContextMenu?: (host: HostPublic, event: React.MouseEvent<HTMLElement>) => void;
}

const STATUS_TEXT: Record<string, string> = {
  online: "在线",
  offline: "离线",
  unknown: "未检测",
};

export function HostCard({ host, testing, onConnect, onFiles, onTest, onEdit, onDelete, onContextMenu }: HostCardProps) {
  const status = host.lastStatus || "unknown";
  const statusDot = status === "online" ? "status-online" : status === "offline" ? "status-offline" : "status-unknown";
  const statusBadge = status === "online" ? "success" : status === "offline" ? "destructive" : "secondary";

  const copyAddress = async () => {
    const ok = await copyToClipboard(`${host.username}@${host.host}:${host.port}`);
    if (ok) toast.success("已复制连接地址", { description: `${host.username}@${host.host}:${host.port}` });
    else toast.error("复制失败");
  };

  return (
    <div
      className="glass-panel glow-border group relative flex flex-col overflow-hidden rounded-xl p-4 transition-all duration-300 hover:-translate-y-0.5 hover:shadow-[0_22px_50px_-24px_rgba(34,211,238,0.45)] animate-fade-up"
      data-testid={`host-card-${host.id}`}
      data-host-id={host.id}
      onContextMenu={(e) => {
        if (!onContextMenu) return;
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(host, e);
      }}
    >
      {/* 顶部色条光效 */}
      <div
        className="pointer-events-none absolute inset-x-0 top-0 h-[2px] opacity-70 transition-opacity duration-300 group-hover:opacity-100"
        style={{ background: `linear-gradient(90deg, transparent, ${host.color}, transparent)` }}
      />
      <div
        className="pointer-events-none absolute -right-12 -top-14 size-36 rounded-full opacity-[0.13] blur-2xl transition-opacity duration-300 group-hover:opacity-25"
        style={{ backgroundColor: host.color }}
      />

      {/* 标题行 */}
      <div className="relative flex items-start gap-3">
        <div
          className="relative flex size-11 shrink-0 items-center justify-center rounded-xl border text-sm font-bold"
          style={{
            color: host.color,
            borderColor: `${host.color}55`,
            background: `linear-gradient(145deg, ${host.color}26, ${host.color}0a)`,
            boxShadow: `0 0 20px -8px ${host.color}`,
          }}
        >
          <Server className="size-5" />
          <span className={cn("absolute -bottom-0.5 -right-0.5 status-dot ring-2 ring-[#0a1022]", statusDot)} data-static={status === "online" ? "false" : "true"} title={STATUS_TEXT[status]} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-[15px] font-semibold leading-tight text-slate-50" title={host.name}>
              {host.name}
            </h3>
          </div>
          <div className="mono mt-1 flex items-center gap-1 truncate text-xs text-slate-400" title={`${host.username}@${host.host}:${host.port}`}>
            <span className="truncate">
              {host.username}@<span className="text-cyan-200/90">{host.host}</span>
              <span className="text-slate-500">:{host.port}</span>
            </span>
          </div>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className="size-8 shrink-0 text-slate-400 hover:text-white data-[state=open]:bg-white/10"
              data-testid={`host-menu-${host.id}`}
              aria-label={`${host.name} 的更多操作`}
            >
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            <DropdownMenuLabel>主机操作</DropdownMenuLabel>
            <DropdownMenuItem onSelect={() => onConnect(host)} data-testid="host-action-terminal">
              <Terminal /> 打开终端
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onFiles(host)} data-testid="host-action-files">
              <Files /> 文件管理 SFTP
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onTest(host)} data-testid="host-action-test">
              <Zap /> 测试连接
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void copyAddress()} data-testid="host-action-copy">
              <Copy /> 复制连接地址
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onEdit(host)} data-testid="host-action-edit">
              <Pencil /> 编辑主机
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() => onDelete(host)}
              data-testid="host-action-delete"
              className="text-rose-300 focus:bg-rose-500/15 focus:text-rose-200 [&_svg]:text-rose-300"
            >
              <Trash2 /> 删除主机
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* 元信息 */}
      <div className="relative mt-3.5 flex flex-wrap items-center gap-1.5">
        <Badge variant={statusBadge} className="gap-1.5">
          {testing ? <Loader2 className="size-3 animate-spin" /> : <span className={cn("status-dot !size-1.5", statusDot)} data-static="true" />}
          {testing ? "检测中…" : STATUS_TEXT[status]}
        </Badge>
        <Badge variant="secondary" className="max-w-[9rem] truncate">
          {host.group || "未分组"}
        </Badge>
        <Badge variant="outline" className="gap-1">
          {host.authType === "password" ? <Lock className="size-3" /> : <KeyRound className="size-3" />}
          {host.authType === "password" ? "密码" : "私钥"}
        </Badge>
        {host.hostKeyStatus === "mismatch" && (
          <Badge variant="destructive" className="gap-1" data-testid={`host-key-badge-${host.id}`} title={host.lastError || "主机密钥指纹不匹配！可能存在中间人攻击"}>
            密钥不匹配
          </Badge>
        )}
        {host.hostKeyStatus === "pending" && (
          <Badge variant="warning" className="gap-1" data-testid={`host-key-badge-${host.id}`} title="主机密钥尚未信任">
            待信任
          </Badge>
        )}
      </div>

      {host.notes ? (
        <p className="relative mt-2.5 line-clamp-2 min-h-[2rem] text-xs leading-relaxed text-slate-400" title={host.notes}>
          {host.notes}
        </p>
      ) : (
        <p className="relative mt-2.5 line-clamp-1 min-h-[2rem] text-xs leading-relaxed text-slate-600">暂无备注</p>
      )}

      {/* 最近检测 */}
      <div className="relative mt-1 flex items-center gap-1.5 text-[11px] text-slate-500">
        <Clock className="size-3" />
        {host.lastCheckedAt ? (
          <span className="truncate" title={host.lastError || undefined}>
            最近检测 {formatRelativeTime(host.lastCheckedAt)}
            {status === "offline" && host.lastError ? <span className="text-rose-300/80"> · {host.lastError}</span> : null}
          </span>
        ) : (
          <span>尚未检测连接状态</span>
        )}
      </div>

      {/* 操作区 */}
      <div className="relative mt-3.5 flex items-center gap-2 border-t border-[rgba(148,178,255,0.09)] pt-3.5">
        <Button
          size="sm"
          className="h-8 flex-1 gap-1.5 text-xs"
          onClick={() => onConnect(host)}
          data-testid={`host-connect-${host.id}`}
        >
          <Terminal className="size-3.5" />
          连接终端
        </Button>
        <Button
          variant="secondary"
          size="icon-sm"
          title="打开 SFTP 文件管理"
          aria-label="打开 SFTP 文件管理"
          onClick={() => onFiles(host)}
          data-testid={`host-files-${host.id}`}
          className="size-8"
        >
          <Files className="size-3.5" />
        </Button>
        <Button
          variant="secondary"
          size="icon-sm"
          title="测试连接"
          aria-label="测试连接"
          onClick={() => onTest(host)}
          disabled={testing}
          data-testid={`host-test-${host.id}`}
          className="size-8"
        >
          {testing ? <Loader2 className="size-3.5 animate-spin text-cyan-300" /> : <Activity className="size-3.5" />}
        </Button>
        <Button
          variant="secondary"
          size="icon-sm"
          title="编辑主机"
          aria-label="编辑主机"
          onClick={() => onEdit(host)}
          data-testid={`host-edit-${host.id}`}
          className="size-8"
        >
          <Pencil className="size-3.5" />
        </Button>
      </div>

      {/* 连接成功时的小标记（用于测试通过提示） */}
      {status === "online" && (
        <span className="pointer-events-none absolute right-3 top-[3.25rem] inline-flex items-center gap-1 text-[10px] font-medium text-emerald-300/90">
          <Check className="size-3" />
          可连接
        </span>
      )}
      {host.lastStatus === "offline" && (
        <span className="pointer-events-none absolute right-3 top-[3.25rem] inline-flex items-center gap-1 text-[10px] font-medium text-rose-300/90" title={host.lastError}>
          <Wrench className="size-3" />
          不可达
        </span>
      )}
    </div>
  );
}
