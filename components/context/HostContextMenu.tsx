"use client";

/**
 * 主机右键菜单（侧栏主机项 host-item-<id> / 主机卡片 host-card-<id> 共用）
 *
 * 分组：连接 / 工具 / tmux（动态检测）/ 管理
 * 打开时立即显示「正在检测 tmux…」占位，异步检测返回后通过 handle.update 更新菜单。
 */

import * as React from "react";
import {
  Copy,
  Files,
  KeyRound,
  ListChecks,
  PackageOpen,
  Pencil,
  Plus,
  ScrollText,
  Terminal,
  Trash2,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import {
  closeContextMenu,
  openContextMenu,
  type ContextMenuHandle,
  type ContextMenuItem,
} from "@/components/common/ContextMenu";
import { TMUX_COMMANDS, fetchTmuxStatus, peekCachedTmuxStatus, setCachedTmuxStatus, type TmuxSessionInfo, type TmuxStatus } from "@/lib/tmux";
import { errorMessage } from "@/lib/api";
import { copyToClipboard } from "@/lib/utils";
import type { HostPublic } from "@/lib/types";
import { buildHostAddress, buildSshCommand } from "./helpers";
import {
  buildTmuxMenuItems,
  openTmuxKillDialog,
  openTmuxNewDialog,
  openTmuxRenameDialog,
  type TmuxMenuContext,
} from "./TmuxQuickActions";

export interface HostMenuActions {
  /** 打开终端（复用已有活动会话，无则新建） */
  onOpenTerminal: (host: HostPublic) => void;
  /** 始终新建一个终端标签 */
  onNewTerminalTab: (host: HostPublic) => void;
  onOpenFiles: (host: HostPublic) => void;
  onOpenSoftware: (host: HostPublic) => void;
  onOpenBatch: (host: HostPublic) => void;
  onOpenAudit: (host: HostPublic) => void;
  onTest: (host: HostPublic) => Promise<unknown> | unknown;
  onEdit: (host: HostPublic) => void;
  onDelete: (host: HostPublic) => void;
  /** 在已连接终端执行命令；无终端则打开终端并在就绪后发送 */
  onRunForHost: (host: HostPublic, command: string, opts?: { quietToast?: boolean }) => void;
  /** 向该主机已连接的终端发送命令；返回是否发送成功 */
  sendToConnectedTerminal?: (hostId: string, command: string) => boolean;
  hasConnectedTerminal?: (hostId: string) => boolean;
  onGoInstall: (host: HostPublic) => void;
}

function suggestSessionName(status: TmuxStatus | null): string {
  const names = new Set((status?.sessions || []).map((s) => s.name));
  if (!names.has("main")) return "main";
  for (let i = 1; i < 1000; i++) {
    if (!names.has(`s${i}`)) return `s${i}`;
  }
  return `s${Date.now() % 100000}`;
}

export function useHostContextMenu(actions: HostMenuActions) {
  return React.useCallback(
    (
      host: HostPublic,
      event: {
        clientX: number;
        clientY: number;
        currentTarget?: EventTarget | null;
        preventDefault?: () => void;
        stopPropagation?: () => void;
      },
    ) => {
      event.preventDefault?.();
      event.stopPropagation?.();
      const x = event.clientX;
      const y = event.clientY;
      const target = (event.currentTarget as HTMLElement | null) ?? null;

      let handle: ContextMenuHandle | null = null;
      let disposed = false;
      let testing = false;
      let tmux: { loading: boolean; status: TmuxStatus | null; error: string | null } = {
        loading: true,
        status: peekCachedTmuxStatus(host.id),
        error: null,
      };

      const copyText = async (text: string, okTitle: string, okDesc: string) => {
        const ok = await copyToClipboard(text);
        if (ok) toast.success(okTitle, { description: okDesc });
        else toast.error("复制失败");
      };

      const loadTmux = async () => {
        try {
          const st = await fetchTmuxStatus(host.id, { refresh: true });
          if (disposed) return;
          tmux = { loading: false, status: st, error: null };
          setCachedTmuxStatus(host.id, st);
        } catch (err) {
          if (disposed) return;
          tmux = { loading: false, status: null, error: errorMessage(err) };
        }
        handle?.update(build());
      };

      const build = (): ContextMenuItem[] => {
        const items: ContextMenuItem[] = [];
        const connected = actions.hasConnectedTerminal ? actions.hasConnectedTerminal(host.id) : false;

        /* 连接 */
        items.push({ type: "label", label: "连接", testId: "ctx-host-group-connect" });
        items.push({
          label: "打开终端（新标签）",
          icon: Terminal,
          hint: "Enter",
          testId: "ctx-host-open-terminal",
          onSelect: () => actions.onNewTerminalTab(host),
        });
        items.push({
          label: "打开终端",
          icon: Terminal,
          hint: connected ? "复用当前会话" : undefined,
          testId: "ctx-host-open-terminal-reuse",
          onSelect: () => actions.onOpenTerminal(host),
        });
        items.push({
          label: "复制 SSH 命令",
          icon: Copy,
          testId: "ctx-host-copy-ssh",
          onSelect: () => {
            const cmd = buildSshCommand(host);
            void copyText(cmd, "已复制 SSH 命令", `${cmd}（私钥登录可追加 -i ~/.ssh/id_ed25519）`);
          },
        });
        items.push({
          label: "复制地址",
          icon: KeyRound,
          hint: buildHostAddress(host),
          testId: "ctx-host-copy-address",
          onSelect: () => {
            const addr = buildHostAddress(host);
            void copyText(addr, "已复制连接地址", addr);
          },
        });
        items.push({
          label: testing ? "正在测试连接…" : "测试连接",
          icon: Zap,
          loading: testing,
          keepOpen: true,
          testId: "ctx-host-test",
          onSelect: async () => {
            if (testing) return;
            testing = true;
            handle?.update(build());
            try {
              await actions.onTest(host);
            } finally {
              testing = false;
              if (!disposed) closeContextMenu();
            }
          },
        });

        /* 工具 */
        items.push({ type: "separator" });
        items.push({ type: "label", label: "工具", testId: "ctx-host-group-tools" });
        items.push({
          label: "打开 SFTP 文件管理",
          icon: Files,
          testId: "ctx-host-files",
          onSelect: () => actions.onOpenFiles(host),
        });
        items.push({
          label: "打开软件中心",
          icon: PackageOpen,
          hint: "选中该主机",
          testId: "ctx-host-software",
          onSelect: () => actions.onOpenSoftware(host),
        });
        items.push({
          label: "打开批量执行",
          icon: ListChecks,
          testId: "ctx-host-batch",
          onSelect: () => actions.onOpenBatch(host),
        });
        items.push({
          label: "查看会话记录",
          icon: ScrollText,
          hint: "筛选该主机",
          testId: "ctx-host-audit",
          onSelect: () => actions.onOpenAudit(host),
        });

        /* tmux（动态） */
        items.push({ type: "separator" });
        const tmuxCtx: TmuxMenuContext = {
          host: { id: host.id, name: host.name },
          status: tmux.status,
          loading: tmux.loading,
          error: tmux.error,
          terminalConnected: connected,
          sendCommand: (command, label, o) => {
            const sent = actions.sendToConnectedTerminal ? actions.sendToConnectedTerminal(host.id, command) : false;
            if (!sent) {
              toast.warning("该主机没有已连接的终端", { description: "请先打开并连接终端后再执行 tmux 快捷操作" });
              return false;
            }
            if (label) toast.success(`已发送：${label}`, { description: command });
            void o;
            return true;
          },
          attachSession: (name) => {
            const cmd = TMUX_COMMANDS.attach(name);
            actions.onRunForHost(host, cmd, { quietToast: true });
            toast.info(`正在终端中附加 tmux 会话「${name}」`, { description: cmd });
          },
          refresh: () => {
            tmux = { loading: true, status: tmux.status, error: null };
            handle?.update(build());
            void loadTmux();
          },
          goInstall: () => actions.onGoInstall(host),
          openNewSession: () => {
            openTmuxNewDialog({
              host: { id: host.id, name: host.name },
              terminalAvailable: connected,
              defaultName: suggestSessionName(tmux.status),
              sendToTerminal: (cmd) => {
                if (!actions.sendToConnectedTerminal) return false;
                const ok = actions.sendToConnectedTerminal(host.id, cmd);
                if (ok) invalidateAndRefresh();
                return ok;
              },
              onDone: () => {
                invalidateAndRefresh();
              },
            });
          },
          renameSession: (name) => {
            openTmuxRenameDialog({
              host: { id: host.id, name: host.name },
              sessionName: name,
              sendToTerminal: (cmd) => {
                if (!actions.sendToConnectedTerminal) return false;
                const ok = actions.sendToConnectedTerminal(host.id, cmd);
                if (ok) invalidateAndRefresh();
                return ok;
              },
              onDone: () => {
                invalidateAndRefresh();
              },
            });
          },
          killSession: (name) => {
            const session = tmux.status?.sessions.find((s: TmuxSessionInfo) => s.name === name);
            openTmuxKillDialog({
              host: { id: host.id, name: host.name },
              session: { name, windows: session?.windows, attached: session?.attached },
              onDone: () => {
                invalidateAndRefresh();
              },
            });
          },
        };
        items.push(...buildTmuxMenuItems(tmuxCtx, { compact: true }));

        /* 管理 */
        items.push({ type: "separator" });
        items.push({ type: "label", label: "管理", testId: "ctx-host-group-manage" });
        items.push({
          label: "编辑主机",
          icon: Pencil,
          testId: "ctx-host-edit",
          onSelect: () => actions.onEdit(host),
        });
        items.push({
          label: "删除主机",
          icon: Trash2,
          danger: true,
          testId: "ctx-host-delete",
          onSelect: () => actions.onDelete(host),
        });
        return items;
      };

      const refreshStatusSilently = async () => {
        try {
          const st = await fetchTmuxStatus(host.id, { refresh: true });
          setCachedTmuxStatus(host.id, st);
          tmux = { loading: false, status: st, error: null };
        } catch {
          /* ignore */
        }
        if (!disposed) handle?.update(build());
      };
      const invalidateAndRefresh = () => {
        // 延迟一点等待远端 tmux 状态落定
        window.setTimeout(() => void refreshStatusSilently(), 350);
      };

      handle = openContextMenu({
        x,
        y,
        target,
        testId: "host-ctx-menu",
        ariaLabel: `主机操作 · ${host.name}`,
        items: build(),
        onClose: () => {
          disposed = true;
        },
      });
      void loadTmux();
      void Plus;
    },
    [actions],
  );
}
