"use client";

/**
 * tmux 快捷操作：动态菜单分组构建器 + 新建/重命名/结束会话对话框宿主 + 状态 hook。
 *
 * - 菜单分组由 buildTmuxMenuItems 生成，主机右键 / 终端右键 / 标签右键 / 工具栏 tmux 按钮共用
 * - 对话框通过模块级 store（openTmuxNewDialog / openTmuxRenameDialog / openTmuxKillDialog）触发，
 *   <TmuxDialogHost /> 在 ConsoleShell 挂载一次即可，任意模块可调用而无需额外 Provider
 */

import * as React from "react";
import {
  AlertTriangle,
  AppWindow,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Command,
  Info,
  List,
  ListTree,
  Loader2,
  PackageOpen,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Rows2,
  SquareTerminal,
  Trash2,
  Unplug,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ConfirmDialog } from "@/components/hosts/ConfirmDialog";
import { errorMessage } from "@/lib/api";
import {
  TMUX_COMMANDS,
  createTmuxSession,
  fetchTmuxStatus,
  getCachedTmuxStatus,
  invalidateTmuxStatus,
  isValidTmuxSessionName,
  killTmuxSession,
  sessionStatusLabel,
  setCachedTmuxStatus,
  subscribeTmuxStatus,
  validateTmuxCommand,
  type TmuxSessionInfo,
  type TmuxStatus,
} from "@/lib/tmux";
import type { ContextMenuItem } from "@/components/common/ContextMenu";

/* ================================ 菜单构建 ================================ */

export interface TmuxMenuContext {
  host: { id: string; name: string };
  status: TmuxStatus | null;
  loading: boolean;
  error: string | null;
  /** 当前/目标终端是否已连接 */
  terminalConnected: boolean;
  /** 向当前终端发送 tmux 命令；返回是否成功发送 */
  sendCommand: (command: string, label?: string, opts?: { appendEnter?: boolean }) => boolean;
  /** 附加到指定会话（无终端时可打开终端并在就绪后发送） */
  attachSession: (name: string) => void;
  /** 重新检测 tmux 状态（菜单保持打开并切回 loading 占位） */
  refresh: () => void;
  /** 跳转软件中心并选中该主机 */
  goInstall: () => void;
  /** 打开「新建 tmux 会话」对话框 */
  openNewSession: () => void;
  /** 打开「重命名会话」对话框 */
  renameSession: (name: string) => void;
  /** 确认并结束会话（POST /api/tmux/kill） */
  killSession: (name: string) => void;
}

function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function quickOps(ctx: TmuxMenuContext): ContextMenuItem[] {
  const disabled = !ctx.terminalConnected;
  const hint = disabled ? "需已连接终端" : undefined;
  return [
    {
      label: "水平分屏",
      icon: Columns2,
      testId: "ctx-tmux-split-h",
      hint,
      disabled,
      onSelect: () => {
        ctx.sendCommand(TMUX_COMMANDS.splitH, "水平分屏");
      },
    },
    {
      label: "垂直分屏",
      icon: Rows2,
      testId: "ctx-tmux-split-v",
      hint,
      disabled,
      onSelect: () => {
        ctx.sendCommand(TMUX_COMMANDS.splitV, "垂直分屏");
      },
    },
    {
      label: "新窗口",
      icon: AppWindow,
      testId: "ctx-tmux-new-window",
      hint,
      disabled,
      onSelect: () => {
        ctx.sendCommand(TMUX_COMMANDS.newWindow, "新窗口");
      },
    },
    {
      label: "上一窗口",
      icon: ChevronLeft,
      testId: "ctx-tmux-prev-window",
      hint,
      disabled,
      onSelect: () => {
        ctx.sendCommand(TMUX_COMMANDS.previousWindow, "上一窗口");
      },
    },
    {
      label: "下一窗口",
      icon: ChevronRight,
      testId: "ctx-tmux-next-window",
      hint,
      disabled,
      onSelect: () => {
        ctx.sendCommand(TMUX_COMMANDS.nextWindow, "下一窗口");
      },
    },
    {
      label: "窗口列表",
      icon: ListTree,
      testId: "ctx-tmux-list-windows",
      hint,
      disabled,
      onSelect: () => {
        ctx.sendCommand(TMUX_COMMANDS.listWindows, "窗口列表");
      },
    },
    {
      label: "会话列表",
      icon: List,
      testId: "ctx-tmux-list-sessions",
      hint,
      disabled,
      onSelect: () => {
        ctx.sendCommand(TMUX_COMMANDS.listSessions, "会话列表");
      },
    },
    {
      label: "重命名窗口…",
      icon: Pencil,
      testId: "ctx-tmux-rename-window",
      hint: disabled ? hint : "输入后回车",
      disabled,
      onSelect: () => {
        const ok = ctx.sendCommand("tmux rename-window ", "重命名窗口", { appendEnter: false });
        if (ok) toast.info("请在终端中输入新的窗口名称后回车", { description: "tmux rename-window <名称>" });
      },
    },
    {
      label: "脱离 tmux (detach)",
      icon: Unplug,
      testId: "ctx-tmux-detach",
      hint: disabled ? hint : "Ctrl-B d",
      disabled,
      onSelect: () => {
        ctx.sendCommand(TMUX_COMMANDS.detach, "脱离 tmux");
      },
    },
  ];
}

/**
 * 生成 tmux 分组菜单项（含分组标题，不含前置分隔线）。
 * @param compact true 时把快捷操作收进子菜单，用于终端右键菜单保持紧凑；false 时内联展示（工具栏 tmux 菜单）。
 */
export function buildTmuxMenuItems(ctx: TmuxMenuContext, opts: { compact?: boolean } = {}): ContextMenuItem[] {
  const { compact = false } = opts;
  const items: ContextMenuItem[] = [];
  const status = ctx.status;
  const installed = Boolean(status?.installed);
  let sectionLabel = "tmux";
  if (ctx.loading && !status) sectionLabel = "tmux · 正在检测…";
  else if (ctx.error && !status) sectionLabel = "tmux · 检测失败";
  else if (status && !installed) sectionLabel = "tmux · 未安装";
  else if (installed && status?.version) sectionLabel = `tmux · ${status.version.replace(/^tmux\s+/i, "")}`;
  else if (installed) sectionLabel = "tmux · 已安装";
  items.push({ type: "label", label: sectionLabel, testId: "ctx-tmux-section" });

  // 正在检测（无任何缓存结果）
  if (ctx.loading && !status && !ctx.error) {
    items.push({ label: "正在检测 tmux…", icon: Loader2, loading: true, disabled: true, testId: "ctx-tmux-loading" });
    return items;
  }

  // 检测失败（SSH 失败等）
  if (ctx.error) {
    items.push({
      label: "tmux 检测失败",
      icon: AlertTriangle,
      hint: truncate(ctx.error, 16),
      disabled: true,
      testId: "ctx-tmux-error",
    });
    items.push({
      label: ctx.loading ? "正在重试检测…" : "重试检测",
      icon: ctx.loading ? Loader2 : RefreshCw,
      loading: ctx.loading,
      testId: "ctx-tmux-retry",
      keepOpen: true,
      onSelect: () => {
        ctx.refresh();
      },
    });
    if (status && !installed) {
      items.push({
        label: "未检测到 tmux · 去软件中心安装",
        icon: PackageOpen,
        testId: "ctx-tmux-install-hint",
        onSelect: () => ctx.goInstall(),
      });
    }
    return items;
  }

  if (status && !installed) {
    items.push({
      label: "未检测到 tmux · 去软件中心安装",
      icon: PackageOpen,
      testId: "ctx-tmux-install-hint",
      hint: "一键安装",
      onSelect: () => ctx.goInstall(),
    });
    return items;
  }

  // 已安装：会话列表（每项含子菜单）
  const sessions: TmuxSessionInfo[] = Array.isArray(status?.sessions) ? status!.sessions : [];
  if (sessions.length === 0) {
    items.push({ label: "暂无运行中的 tmux 会话", icon: Info, disabled: true, testId: "ctx-tmux-empty" });
  } else {
    for (const s of sessions) {
      const sub: ContextMenuItem[] = [
        {
          label: "在当前终端附加 (attach)",
          icon: Plug,
          testId: `ctx-tmux-attach-${s.name}`,
          hint: ctx.terminalConnected ? undefined : "打开终端",
          onSelect: () => ctx.attachSession(s.name),
        },
        {
          label: "新窗口",
          icon: AppWindow,
          testId: `ctx-tmux-session-new-window-${s.name}`,
          hint: ctx.terminalConnected ? undefined : "需已连接终端",
          disabled: !ctx.terminalConnected,
          onSelect: () => {
            ctx.sendCommand(TMUX_COMMANDS.newWindowFor(s.name), "新窗口");
          },
        },
        {
          label: "水平分屏",
          icon: Columns2,
          testId: `ctx-tmux-session-split-h-${s.name}`,
          hint: ctx.terminalConnected ? undefined : "需已连接终端",
          disabled: !ctx.terminalConnected,
          onSelect: () => {
            ctx.sendCommand(TMUX_COMMANDS.splitH, "水平分屏");
          },
        },
        {
          label: "垂直分屏",
          icon: Rows2,
          testId: `ctx-tmux-session-split-v-${s.name}`,
          hint: ctx.terminalConnected ? undefined : "需已连接终端",
          disabled: !ctx.terminalConnected,
          onSelect: () => {
            ctx.sendCommand(TMUX_COMMANDS.splitV, "垂直分屏");
          },
        },
        {
          label: "分离 (detach)",
          icon: Unplug,
          testId: `ctx-tmux-session-detach-${s.name}`,
          hint: ctx.terminalConnected ? "Ctrl-B d" : "需已连接终端",
          disabled: !ctx.terminalConnected,
          onSelect: () => {
            ctx.sendCommand(TMUX_COMMANDS.detach, "分离 tmux");
          },
        },
        { type: "separator" },
        {
          label: "重命名会话…",
          icon: Pencil,
          testId: `ctx-tmux-rename-${s.name}`,
          onSelect: () => ctx.renameSession(s.name),
        },
        {
          label: "结束会话 (kill)",
          icon: Trash2,
          danger: true,
          testId: `ctx-tmux-kill-${s.name}`,
          onSelect: () => ctx.killSession(s.name),
        },
      ];
      items.push({
        label: s.name,
        icon: SquareTerminal,
        hint: `${s.windows} 窗口 · ${sessionStatusLabel(s)}`,
        testId: `ctx-tmux-session-${s.name}`,
        submenuTestId: `ctx-tmux-session-menu-${s.name}`,
        submenu: sub,
      });
    }
  }

  items.push({
    label: "新建 tmux 会话…",
    icon: Plus,
    testId: "ctx-tmux-new-session",
    hint: ctx.terminalConnected ? "当前终端" : "后台创建",
    onSelect: () => ctx.openNewSession(),
  });

  if (compact) {
    items.push({
      label: "快捷操作",
      icon: Command,
      testId: "ctx-tmux-quickops",
      submenuTestId: "ctx-tmux-quickops-submenu",
      submenu: quickOps(ctx),
    });
  } else {
    items.push({ type: "separator" });
    items.push({ type: "label", label: "快捷操作", testId: "ctx-tmux-quickops-label" });
    items.push(...quickOps(ctx));
  }
  return items;
}

/* ================================ 状态 hook ================================ */

/**
 * 订阅某主机的 tmux 状态（页面会话内缓存）。
 * enabled=false 时不主动请求（例如终端未连接），仅在缓存已有数据时返回缓存值。
 */
export function useTmuxStatus(hostId: string | null | undefined, enabled = true): TmuxStatus | null {
  const [status, setStatus] = React.useState<TmuxStatus | null>(() => (hostId ? getCachedTmuxStatus(hostId) : null));

  React.useEffect(() => {
    setStatus(hostId ? getCachedTmuxStatus(hostId) : null);
    if (!hostId) return;
    return subscribeTmuxStatus(() => {
      setStatus(hostId ? getCachedTmuxStatus(hostId) : null);
    });
  }, [hostId]);

  React.useEffect(() => {
    if (!hostId || !enabled) return;
    let cancelled = false;
    void fetchTmuxStatus(hostId)
      .then((st) => {
        if (cancelled) return;
        setCachedTmuxStatus(hostId, st);
        setStatus(st);
      })
      .catch(() => {
        /* 自动探测失败保持静默；右键/点击时会显式展示错误 */
      });
    return () => {
      cancelled = true;
    };
  }, [hostId, enabled]);

  return status;
}

/* ================================ 对话框 store ================================ */

export interface TmuxNewDialogOptions {
  host: { id: string; name: string };
  /** 尝试向已连接终端发送命令；返回 false / 未提供时回退为后端后台 detached 创建 */
  sendToTerminal?: (command: string) => boolean;
  /** 仅用于对话框提示文案 */
  terminalAvailable?: boolean;
  defaultName?: string;
  onDone?: (info: { mode: "terminal" | "background"; name: string }) => void;
}

export interface TmuxRenameDialogOptions {
  host: { id: string; name: string };
  sessionName: string;
  /** 向已连接终端发送重命名命令；返回 false / 未提供时提示先连接终端 */
  sendToTerminal?: (command: string) => boolean;
  onDone?: (info: { name: string }) => void;
}

export interface TmuxKillDialogOptions {
  host: { id: string; name: string };
  session: { name: string; windows?: number; attached?: number };
  onDone?: (info: { name: string }) => void;
}

type TmuxDialogState =
  | { id: number; kind: "new"; options: TmuxNewDialogOptions }
  | { id: number; kind: "rename"; options: TmuxRenameDialogOptions }
  | { id: number; kind: "kill"; options: TmuxKillDialogOptions };

let dialogState: TmuxDialogState | null = null;
let dialogSeq = 0;
const dialogListeners = new Set<() => void>();

function emitDialog() {
  for (const fn of dialogListeners) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
}

function subscribeDialog(fn: () => void): () => void {
  dialogListeners.add(fn);
  return () => {
    dialogListeners.delete(fn);
  };
}

function getDialogSnapshot(): TmuxDialogState | null {
  return dialogState;
}

export function closeTmuxDialog(): void {
  if (!dialogState) return;
  dialogState = null;
  emitDialog();
}

export function openTmuxNewDialog(options: TmuxNewDialogOptions): void {
  dialogState = { id: ++dialogSeq, kind: "new", options };
  emitDialog();
}

export function openTmuxRenameDialog(options: TmuxRenameDialogOptions): void {
  dialogState = { id: ++dialogSeq, kind: "rename", options };
  emitDialog();
}

export function openTmuxKillDialog(options: TmuxKillDialogOptions): void {
  dialogState = { id: ++dialogSeq, kind: "kill", options };
  emitDialog();
}

/* ================================ 对话框组件 ================================ */

function NewSessionDialog({ options, onClose }: { options: TmuxNewDialogOptions; onClose: () => void }) {
  const [name, setName] = React.useState(options.defaultName || "main");
  const [command, setCommand] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const nameRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    const t = window.setTimeout(() => {
      nameRef.current?.focus();
      nameRef.current?.select();
    }, 60);
    return () => window.clearTimeout(t);
  }, []);

  const modeHint = options.terminalAvailable
    ? `将在当前终端中执行 ${TMUX_COMMANDS.newSessionAttach("main")}（已存在同名会话则直接附加）。`
    : "当前没有已连接的终端：将在主机后台创建 detached 会话，稍后可在终端执行 tmux attach -t <名称> 附加。";

  const submit = async () => {
    if (submitting) return;
    const cleanName = name.trim();
    const cleanCmd = command.trim();
    if (!cleanName) {
      setError("请输入会话名称");
      return;
    }
    if (!isValidTmuxSessionName(cleanName)) {
      setError("会话名称无效：仅允许字母、数字、下划线和连字符，长度 1–32");
      return;
    }
    const cmdErr = validateTmuxCommand(cleanCmd);
    if (cmdErr) {
      setError(cmdErr);
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const terminalCmd = TMUX_COMMANDS.newSessionAttach(cleanName, cleanCmd || undefined);
      let sent = false;
      if (options.sendToTerminal) {
        try {
          sent = options.sendToTerminal(terminalCmd);
        } catch {
          sent = false;
        }
      }
      if (sent) {
        toast.success(`已向终端发送新建 tmux 会话命令`, { description: `会话「${cleanName}」· ${terminalCmd}` });
        options.onDone?.({ mode: "terminal", name: cleanName });
        closeTmuxDialog();
        return;
      }
      await createTmuxSession(options.host.id, { name: cleanName, command: cleanCmd || undefined });
      invalidateTmuxStatus(options.host.id);
      toast.success(`已创建 tmux 会话「${cleanName}」（后台运行）`, {
        description: `打开终端后执行 tmux attach -t ${cleanName} 即可附加`,
      });
      options.onDone?.({ mode: "background", name: cleanName });
      // 后台刷新缓存状态（静默）
      void fetchTmuxStatus(options.host.id, { refresh: true })
        .then((st) => setCachedTmuxStatus(options.host.id, st))
        .catch(() => {});
      closeTmuxDialog();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => (!open && !submitting ? onClose() : undefined)}>
      <DialogContent className="max-w-md" data-testid="tmux-new-dialog">
        <DialogHeader>
          <div className="mb-1 flex items-center gap-3">
            <div className="flex size-10 items-center justify-center rounded-xl border border-emerald-400/30 bg-emerald-500/15 text-emerald-300">
              <SquareTerminal className="size-5" />
            </div>
            <DialogTitle>新建 tmux 会话</DialogTitle>
          </div>
          <DialogDescription className="leading-relaxed">
            主机「{options.host.name}」· {modeHint}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3.5"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div className="flex flex-col gap-1.5">
            <label htmlFor="tmux-new-name" className="text-xs font-medium text-slate-300">
              会话名称
            </label>
            <Input
              id="tmux-new-name"
              ref={nameRef}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (error) setError(null);
              }}
              placeholder="例如 main / dev"
              data-testid="input-tmux-name"
              autoComplete="off"
              spellCheck={false}
              disabled={submitting}
              aria-invalid={Boolean(error) || undefined}
              className="mono"
            />
            <span className="text-[11px] text-slate-500">仅允许字母、数字、下划线和连字符，长度 1–32</span>
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="tmux-new-command" className="text-xs font-medium text-slate-300">
              初始命令 <span className="font-normal text-slate-500">（可选）</span>
            </label>
            <Input
              id="tmux-new-command"
              value={command}
              onChange={(e) => {
                setCommand(e.target.value);
                if (error) setError(null);
              }}
              placeholder="例如 htop / tail -f /var/log/syslog"
              data-testid="input-tmux-command"
              autoComplete="off"
              spellCheck={false}
              disabled={submitting}
              className="mono"
            />
          </div>
          {error && (
            <div
              role="alert"
              data-testid="tmux-new-error"
              className="rounded-lg border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs leading-relaxed text-rose-200"
            >
              {error}
            </div>
          )}
          <DialogFooter className="mt-1">
            <Button type="button" variant="outline" onClick={onClose} disabled={submitting} data-testid="btn-tmux-cancel">
              取消
            </Button>
            <Button type="submit" disabled={submitting} data-testid="btn-tmux-create">
              {submitting ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
              {options.terminalAvailable ? "在终端中创建" : "后台创建"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RenameSessionDialog({ options, onClose }: { options: TmuxRenameDialogOptions; onClose: () => void }) {
  const [name, setName] = React.useState(options.sessionName);
  const [error, setError] = React.useState<string | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    const t = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 60);
    return () => window.clearTimeout(t);
  }, []);

  const submit = () => {
    if (submitting) return;
    const clean = name.trim();
    if (!clean) {
      setError("请输入新的会话名称");
      return;
    }
    if (!isValidTmuxSessionName(clean)) {
      setError("会话名称无效：仅允许字母、数字、下划线和连字符，长度 1–32");
      return;
    }
    if (clean === options.sessionName) {
      setError("新名称与原名称相同");
      return;
    }
    const cmd = TMUX_COMMANDS.renameSession(options.sessionName, clean);
    let sent = false;
    if (options.sendToTerminal) {
      try {
        sent = options.sendToTerminal(cmd);
      } catch {
        sent = false;
      }
    }
    if (!sent) {
      setError("当前没有已连接的终端，无法重命名 tmux 会话；请先打开并连接该主机的终端。");
      return;
    }
    toast.success(`已发送重命名命令`, { description: `${options.sessionName} → ${clean}` });
    options.onDone?.({ name: clean });
    closeTmuxDialog();
  };

  return (
    <Dialog open onOpenChange={(open) => (!open && !submitting ? onClose() : undefined)}>
      <DialogContent className="max-w-md" data-testid="tmux-rename-dialog">
        <DialogHeader>
          <div className="mb-1 flex items-center gap-3">
            <div className="flex size-10 items-center justify-center rounded-xl border border-cyan-400/30 bg-cyan-500/15 text-cyan-300">
              <Pencil className="size-5" />
            </div>
            <DialogTitle>重命名 tmux 会话</DialogTitle>
          </div>
          <DialogDescription className="leading-relaxed">
            将主机「{options.host.name}」上的会话 <span className="mono text-slate-200">{options.sessionName}</span> 重命名（通过当前终端发送 tmux rename-session）。
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3.5"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="flex flex-col gap-1.5">
            <label htmlFor="tmux-rename-name" className="text-xs font-medium text-slate-300">
              新会话名称
            </label>
            <Input
              id="tmux-rename-name"
              ref={inputRef}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (error) setError(null);
              }}
              placeholder="例如 main"
              data-testid="input-tmux-rename"
              autoComplete="off"
              spellCheck={false}
              disabled={submitting}
              className="mono"
            />
          </div>
          {error && (
            <div
              role="alert"
              data-testid="tmux-rename-error"
              className="rounded-lg border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs leading-relaxed text-rose-200"
            >
              {error}
            </div>
          )}
          <DialogFooter className="mt-1">
            <Button type="button" variant="outline" onClick={onClose} data-testid="btn-tmux-rename-cancel">
              取消
            </Button>
            <Button type="submit" data-testid="btn-tmux-rename">
              <Pencil className="size-4" />
              重命名
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function KillSessionDialog({ options, onClose }: { options: TmuxKillDialogOptions; onClose: () => void }) {
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="结束 tmux 会话"
      description={
        <span data-testid="tmux-kill-dialog">
          确定要结束主机「{options.host.name}」上的 tmux 会话{" "}
          <span className="mono font-semibold text-slate-100">「{options.session.name}」</span> 吗？会话内正在运行的程序将被终止，此操作不可撤销。
        </span>
      }
      confirmText="结束会话"
      loading={false}
      onConfirm={async () => {
        try {
          await killTmuxSession(options.host.id, options.session.name);
          toast.success(`已结束 tmux 会话「${options.session.name}」`);
          options.onDone?.({ name: options.session.name });
          closeTmuxDialog();
        } catch (err) {
          toast.error("结束 tmux 会话失败", { description: errorMessage(err) });
        }
      }}
    />
  );
}

/** 全局 tmux 对话框宿主（在 ConsoleShell 挂载一次） */
export function TmuxDialogHost() {
  const state = React.useSyncExternalStore(subscribeDialog, getDialogSnapshot, () => null);
  if (!state) return null;
  const onClose = () => closeTmuxDialog();
  if (state.kind === "new") return <NewSessionDialog key={state.id} options={state.options} onClose={onClose} />;
  if (state.kind === "rename") return <RenameSessionDialog key={state.id} options={state.options} onClose={onClose} />;
  return <KillSessionDialog key={state.id} options={state.options} onClose={onClose} />;
}
