"use client";

/**
 * NEBULA Console 全局命令面板（Ctrl+K / ⌘K）。
 *
 * 自包含用法（外壳只需挂一次 <CommandPalette />）：
 *   <CommandPalette onNavigate={...} onOpenHost={...} onNewHost={...} onSendCommand={...} />
 * 所有回调均可选；未传入时会分发 window 事件：
 *   nebula:navigate  { view }   nebula:open-host { hostId }   nebula:new-host {}
 *   nebula:send-command { command }
 *
 * 受控用法：
 *   const { open, setOpen, toggle } = useCommandPalette();
 *   <CommandPalette open={open} onOpenChange={setOpen} ... />
 */
import * as React from "react";
import { Settings } from "lucide-react";
import {
  ArrowDownToLine,
  ArrowRight,
  Bot,
  Boxes,
  CalendarClock,
  Cloud,
  Container,
  Database,
  Globe,
  LayoutGrid,
  ListChecks,
  Network,
  Puzzle,
  ShieldCheck,
  Wand2,
  BarChart3,
  Activity,
  Check,
  Command as CommandIcon,
  Copy,
  CornerDownLeft,
  FolderTree,
  History,
  LayoutDashboard,
  Loader2,
  Package,
  Plus,
  RefreshCw,
  Search,
  Send,
  Server,
  ShieldAlert,
  Terminal,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import {
  emitNavigate,
  emitNewHost,
  emitOpenHost,
  emitSendCommand,
  NEBULA_EVENTS,
  type NebulaView,
} from "@/lib/nebula-events";
import type { HostPublic } from "@/lib/types";
import type { SnippetView } from "@/lib/snippet-types";
import { cn, copyToClipboard } from "@/lib/utils";

type Snippet = SnippetView;

export interface CommandPaletteProps {
  /** 受控打开状态；不传则为非受控（自动监听 Ctrl/Cmd+K） */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onNavigate?: (view: NebulaView | `plugin-panel:${string}`) => void;
  onOpenHost?: (hostId: string) => void;
  onNewHost?: () => void;
  onSendCommand?: (cmd: string, options?: { appendEnter?: boolean; mode?: "send" | "insert" }) => void;
}

type ItemKind = "nav" | "host" | "snippet" | "action";

interface PaletteItem {
  key: string;
  kind: ItemKind;
  group: string;
  label: string;
  sublabel?: string;
  keywords?: string;
  icon: React.ReactNode;
  accent: string;
  badge?: React.ReactNode;
  shortcut?: string;
  run: () => void;
  /** snippet 的次级动作（Ctrl/Cmd+Enter） */
  runAlt?: () => void;
  /** 右侧快捷键提示文本 */
  hint?: string;
  /** 主动作的简短描述（底部提示栏用） */
  actionLabel?: string;
  /** 副动作的简短描述（底部提示栏用） */
  altLabel?: string;
}

interface PaletteGroup {
  id: string;
  title: string;
  items: PaletteItem[];
}

/** 全局快捷键 Hook：监听 Ctrl/Cmd+K 切换命令面板 */
export function useCommandPalette(initialOpen = false): { open: boolean; setOpen: React.Dispatch<React.SetStateAction<boolean>>; toggle: () => void } {
  const [open, setOpen] = React.useState(initialOpen);
  const toggle = React.useCallback(() => setOpen((v) => !v), []);
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        e.stopPropagation();
        setOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey, true);
    const onToggle = () => setOpen((v) => !v);
    const onOpen = () => setOpen(true);
    window.addEventListener(NEBULA_EVENTS.toggleCommandPalette, onToggle);
    window.addEventListener(NEBULA_EVENTS.openCommandPalette, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener(NEBULA_EVENTS.toggleCommandPalette, onToggle);
      window.removeEventListener(NEBULA_EVENTS.openCommandPalette, onOpen);
    };
  }, []);
  return { open, setOpen, toggle };
}

const NAV_ITEMS: { view: NebulaView; label: string; desc: string; keywords: string; icon: React.ReactNode; accent: string }[] = [
  { view: "hub", label: "功能大全", desc: "全部功能与应用的卡片入口", keywords: "hub home 功能大全 首页 入口 应用 卡片 全部", icon: <LayoutGrid className="size-4" />, accent: "#22d3ee" },
  { view: "settings", label: "系统设置", desc: "面板 / 安全 / 界面 / 告警 / 备份配置中心", keywords: "settings 系统设置 配置 面板 安全 界面 主题 logo 告警 备份 还原", icon: <Settings className="size-4" />, accent: "#22d3ee" },
  { view: "dashboard", label: "仪表盘", desc: "系统负载、统计卡片与最近会话", keywords: "dashboard overview home 首页 仪表 概览", icon: <LayoutDashboard className="size-4" />, accent: "#22d3ee" },
  { view: "terminal", label: "终端", desc: "打开 SSH 交互式终端", keywords: "terminal ssh shell console 控制台", icon: <Terminal className="size-4" />, accent: "#38bdf8" },
  { view: "files", label: "文件管理", desc: "SFTP 浏览、上传与下载", keywords: "files sftp ftp explorer 文件 目录", icon: <FolderTree className="size-4" />, accent: "#a78bfa" },
  { view: "software", label: "软件中心", desc: "一键检测与安装常用工具", keywords: "software install package tools 安装 软件", icon: <Package className="size-4" />, accent: "#34d399" },
  { view: "storage", label: "网盘 / 对象存储", desc: "S3 兼容网盘、远程互传与定时备份", keywords: "storage s3 网盘 对象存储 备份", icon: <Cloud className="size-4" />, accent: "#34d399" },
  { view: "forwards", label: "端口转发", desc: "本地 / 远程 / 动态端口隧道", keywords: "forwards tunnel 端口转发 隧道 socks", icon: <Network className="size-4" />, accent: "#60a5fa" },
  { view: "batch", label: "批量执行", desc: "多主机并发命令与结果汇总", keywords: "batch 批量执行 多主机 命令", icon: <ListChecks className="size-4" />, accent: "#22d3ee" },
  { view: "snippets", label: "快捷命令", desc: "常用命令片段库", keywords: "snippets commands library 命令 片段", icon: <Zap className="size-4" />, accent: "#fbbf24" },
  { view: "audit", label: "会话记录", desc: "操作审计与事件时间线", keywords: "audit logs history sessions 审计 日志 记录", icon: <History className="size-4" />, accent: "#c084fc" },
  { view: "plugins", label: "插件管理", desc: "安装 / 启用插件、主题与工具扩展", keywords: "plugins 插件 扩展 主题 sdk", icon: <Puzzle className="size-4" />, accent: "#a78bfa" },
];

/** 插件面板图标名 → 命令面板图标（未知回退 Puzzle） */
const PALETTE_PLUGIN_ICONS: Record<string, React.ReactNode> = {
  Activity: <Activity className="size-4" />,
  BarChart3: <BarChart3 className="size-4" />,
  Bot: <Bot className="size-4" />,
  Boxes: <Boxes className="size-4" />,
  CalendarClock: <CalendarClock className="size-4" />,
  Container: <Container className="size-4" />,
  Database: <Database className="size-4" />,
  Globe: <Globe className="size-4" />,
  ShieldAlert: <ShieldAlert className="size-4" />,
  ShieldCheck: <ShieldCheck className="size-4" />,
  Wand2: <Wand2 className="size-4" />,
};

interface PalettePluginPanel {
  pluginId: string;
  id: string;
  title: string;
  description?: string;
  category?: string;
  icon?: string;
  color?: string;
  pluginName?: string;
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const p = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || "";
  return /mac|iphone|ipad|ipod/i.test(p);
}

/** 高亮匹配的查询关键字 */
function Highlight({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  if (!q) return <>{text}</>;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rounded bg-cyan-400/20 px-0.5 text-cyan-100">{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

function matches(item: PaletteItem, q: string): boolean {
  if (!q) return true;
  const hay = `${item.label} ${item.sublabel || ""} ${item.keywords || ""}`.toLowerCase();
  // 支持空格分隔的多关键字（全部命中）
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((part) => hay.includes(part));
}

function hostStatusColor(status?: HostPublic["lastStatus"]): string {
  if (status === "online") return "status-online";
  if (status === "offline") return "status-offline";
  return "status-unknown";
}

export function CommandPalette({
  open: controlledOpen,
  onOpenChange,
  onNavigate,
  onOpenHost,
  onNewHost,
  onSendCommand,
}: CommandPaletteProps = {}) {
  const isControlled = controlledOpen !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(false);
  const open = isControlled ? Boolean(controlledOpen) : uncontrolledOpen;
  const setOpen = React.useCallback(
    (next: boolean) => {
      if (isControlled) onOpenChange?.(next);
      else setUncontrolledOpen(next);
    },
    [isControlled, onOpenChange],
  );
  const openRef = React.useRef(open);
  openRef.current = open;

  const [query, setQuery] = React.useState("");
  const [activeIndex, setActiveIndex] = React.useState(0);
  const [hosts, setHosts] = React.useState<HostPublic[]>([]);
  const [snippets, setSnippets] = React.useState<Snippet[]>([]);
  const [pluginPanels, setPluginPanels] = React.useState<PalettePluginPanel[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [loadedOnce, setLoadedOnce] = React.useState(false);
  const [isMac, setIsMac] = React.useState(false);
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null);
  const [closing, setClosing] = React.useState(false);

  const inputRef = React.useRef<HTMLInputElement>(null);
  const listRef = React.useRef<HTMLDivElement>(null);
  const previousFocusRef = React.useRef<HTMLElement | null>(null);
  const aliveRef = React.useRef(true);
  const copiedTimer = React.useRef<number | null>(null);
  const listId = "nebula-command-palette-listbox";

  React.useEffect(() => {
    aliveRef.current = true;
    setIsMac(isMacPlatform());
    return () => {
      aliveRef.current = false;
      if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
    };
  }, []);

  // 非受控模式：全局快捷键
  React.useEffect(() => {
    if (isControlled) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        e.stopPropagation();
        setUncontrolledOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey, true);
    const onToggle = () => setUncontrolledOpen((v) => !v);
    const onOpen = () => setUncontrolledOpen(true);
    window.addEventListener(NEBULA_EVENTS.toggleCommandPalette, onToggle);
    window.addEventListener(NEBULA_EVENTS.openCommandPalette, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener(NEBULA_EVENTS.toggleCommandPalette, onToggle);
      window.removeEventListener(NEBULA_EVENTS.openCommandPalette, onOpen);
    };
  }, [isControlled]);

  // 打开 / 关闭生命周期：记录焦点、聚焦输入框、拉取数据
  const loadData = React.useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [hostRes, snippetRes, panelRes] = await Promise.allSettled([
        api<{ hosts: HostPublic[] }>("/api/hosts"),
        api<{ snippets: Snippet[] }>("/api/snippets"),
        api<{ panels?: PalettePluginPanel[] }>("/api/plugins/contributions"),
      ]);
      if (!aliveRef.current) return;
      let okCount = 0;
      if (hostRes.status === "fulfilled") {
        setHosts(Array.isArray(hostRes.value.hosts) ? hostRes.value.hosts : []);
        okCount += 1;
      }
      if (snippetRes.status === "fulfilled") {
        setSnippets(Array.isArray(snippetRes.value.snippets) ? snippetRes.value.snippets : []);
        okCount += 1;
      }
      if (panelRes.status === "fulfilled") {
        const panels = Array.isArray(panelRes.value?.panels) ? panelRes.value.panels : [];
        setPluginPanels(panels.filter((p) => p && p.id && p.pluginId));
      }
      if (okCount === 0) setLoadError("无法加载主机与快捷命令数据");
      else if (hostRes.status === "rejected" || snippetRes.status === "rejected") setLoadError("部分数据加载失败");
      setLoadedOnce(true);
    } catch {
      if (aliveRef.current) setLoadError("无法加载数据");
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuery("");
    setActiveIndex(0);
    setClosing(false);
    // 每次打开都刷新数据（静默保留旧数据，避免闪烁）
    void loadData();
    const t = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 10);
    return () => window.clearTimeout(t);
  }, [open, loadData]);

  // 关闭动画 + 恢复焦点
  const close = React.useCallback(() => {
    setClosing(true);
    window.setTimeout(() => {
      setOpen(false);
      setClosing(false);
      const prev = previousFocusRef.current;
      if (prev && document.contains(prev)) {
        try {
          prev.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    }, 120);
  }, [setOpen]);

  const navigate = React.useCallback(
    (view: NebulaView | `plugin-panel:${string}`) => {
      if (onNavigate) onNavigate(view);
      else if (!String(view).startsWith("plugin-panel:")) emitNavigate(view as NebulaView);
      else emitNavigate("hub");
    },
    [onNavigate],
  );
  const openHost = React.useCallback(
    (hostId: string) => {
      if (onOpenHost) onOpenHost(hostId);
      else emitOpenHost(hostId);
    },
    [onOpenHost],
  );
  const newHost = React.useCallback(() => {
    if (onNewHost) onNewHost();
    else emitNewHost();
  }, [onNewHost]);
  const sendCommand = React.useCallback(
    (cmd: string, options?: { appendEnter?: boolean; mode?: "send" | "insert" }) => {
      if (onSendCommand) onSendCommand(cmd, options);
      else emitSendCommand(cmd, options);
    },
    [onSendCommand],
  );

  const copyCommand = React.useCallback(async (item: PaletteItem, cmd: string) => {
    const ok = await copyToClipboard(cmd);
    if (!ok) {
      toast.error("复制失败", { description: "浏览器未允许写入剪贴板" });
      return;
    }
    if (aliveRef.current) {
      setCopiedKey(item.key);
      if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => {
        if (aliveRef.current) setCopiedKey((cur) => (cur === item.key ? null : cur));
      }, 1500);
    }
    toast.success("已复制到剪贴板", { description: cmd.length > 60 ? `${cmd.slice(0, 60)}…` : cmd });
  }, []);

  // 构建条目
  const groups: PaletteGroup[] = React.useMemo(() => {
    const q = query.trim();
    const mod = isMac ? "⌘K" : "Ctrl+K";

    const navItems: PaletteItem[] = NAV_ITEMS.map((n) => ({
      key: `nav:${n.view}`,
      kind: "nav",
      group: "页面导航",
      label: n.label,
      sublabel: n.desc,
      keywords: n.keywords,
      icon: n.icon,
      accent: n.accent,
      run: () => navigate(n.view),
    }));
    const pluginNavItems: PaletteItem[] = pluginPanels.map((p) => {
      const view = `plugin-panel:${p.pluginId}:${p.id}` as const;
      const accent = p.color && /^#[0-9a-fA-F]{3,8}$/.test(p.color) ? p.color : "#a78bfa";
      return {
        key: `nav:plugin:${p.pluginId}:${p.id}`,
        kind: "nav",
        group: "页面导航",
        label: p.title || p.id,
        sublabel: p.description || `${p.pluginName || "插件"} 提供的插件面板`,
        keywords: `plugin 插件 面板 ${p.id} ${p.pluginId} ${p.title || ""} ${p.description || ""}${p.pluginId === "wenyu-bots" ? " bots wenyu 机器人 待办" : ""}`,
        icon: (p.icon && PALETTE_PLUGIN_ICONS[p.icon]) || <Puzzle className="size-4" />,
        accent,
        run: () => navigate(view),
      };
    });

    const hostItems: PaletteItem[] = hosts.slice(0, 30).map((h) => ({
      key: `host:${h.id}`,
      kind: "host",
      group: "快速连接主机",
      label: h.name,
      sublabel: `${h.username}@${h.host}:${h.port}`,
      keywords: `${h.host} ${h.username} ${h.port} ${h.group} ${h.notes || ""} 主机 连接 ssh`,
      icon: <Server className="size-4" />,
      accent: h.color || "#22d3ee",
      badge: (
        <span className="inline-flex items-center gap-1.5 text-[10.5px] text-slate-400">
          <span className={cn("status-dot", hostStatusColor(h.lastStatus))} data-static="true" />
          {h.lastStatus === "online" ? "在线" : h.lastStatus === "offline" ? "离线" : "未检测"}
        </span>
      ),
      run: () => openHost(h.id),
    }));

    const snippetItems: PaletteItem[] = snippets.slice(0, 60).map((s) => {
      const isCopy = s.actionMode === "copy";
      const appendEnter = s.appendEnter !== false;
      const runSend = (withEnter: boolean) => {
        sendCommand(s.command, { appendEnter: withEnter, mode: withEnter ? "send" : "insert" });
      };
      const item: PaletteItem = {
        key: `snippet:${s.id}`,
        kind: "snippet",
        group: "快捷命令",
        label: s.name,
        sublabel: s.command,
        keywords: `${s.description || ""} ${(s.tags || []).join(" ")} ${s.category || ""} 命令 快捷 发送 复制`,
        icon: <Zap className="size-4" />,
        accent: isCopy ? "#a78bfa" : "#fbbf24",
        badge:
          copiedKey === `snippet:${s.id}` ? (
            <span className="inline-flex items-center gap-1 text-[10.5px] text-emerald-300">
              <Check className="size-3" />
              已复制
            </span>
          ) : isCopy ? (
            <span className="inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.03] px-1.5 py-0.5 text-[10.5px] text-slate-400">
              <Copy className="size-3" />
              仅复制
            </span>
          ) : appendEnter ? (
            <span className="inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.03] px-1.5 py-0.5 text-[10.5px] text-slate-400">
              <Send className="size-3" />
              发送并回车
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.03] px-1.5 py-0.5 text-[10.5px] text-slate-400">
              <ArrowDownToLine className="size-3" />
              仅插入
            </span>
          ),
        run: () => {
          if (isCopy) void copyCommand(item, s.command);
          else runSend(appendEnter);
        },
        runAlt: () => {
          if (isCopy) runSend(true);
          else void copyCommand(item, s.command);
        },
        actionLabel: isCopy ? "复制" : appendEnter ? "发送" : "插入",
        altLabel: isCopy ? "发送到终端" : "复制",
      };
      return item;
    });

    const actionItems: PaletteItem[] = [
      {
        key: "action:new-host",
        kind: "action",
        group: "动作",
        label: "新建主机",
        sublabel: "添加一台 SSH 主机连接配置",
        keywords: "add new host ssh create 新建 添加 主机",
        icon: <Plus className="size-4" />,
        accent: "#34d399",
        run: () => newHost(),
      },
      {
        key: "action:refresh-data",
        kind: "action",
        group: "动作",
        label: "刷新面板数据",
        sublabel: "重新获取主机列表与快捷命令",
        keywords: "refresh reload 刷新 重新加载",
        icon: <RefreshCw className="size-4" />,
        accent: "#60a5fa",
        run: () => void loadData(),
      },
      {
        key: "action:open-terminal",
        kind: "action",
        group: "动作",
        label: "前往终端工作区",
        sublabel: "查看已打开的终端标签页",
        keywords: "terminal open 打开 终端 控制台",
        icon: <Terminal className="size-4" />,
        accent: "#38bdf8",
        shortcut: mod,
        run: () => navigate("terminal"),
      },
    ];

    const all: PaletteGroup[] = [
      { id: "nav", title: "页面导航", items: [...navItems, ...pluginNavItems] },
      { id: "hosts", title: "快速连接主机", items: hostItems },
      { id: "snippets", title: "快捷命令", items: snippetItems },
      { id: "actions", title: "动作", items: actionItems },
    ];

    // 空查询：限制每组的展示数量；有关键字：全部过滤
    let filtered = all.map((g) => {
      let items = g.items.filter((it) => matches(it, q));
      if (!q) {
        if (g.id === "hosts") items = items.slice(0, 6);
        if (g.id === "snippets") items = items.slice(0, 8);
      } else {
        items = items.slice(0, 12);
      }
      return { ...g, items };
    });
    filtered = filtered.filter((g) => g.items.length > 0);
    return filtered;
  }, [query, hosts, snippets, pluginPanels, copiedKey, isMac, navigate, openHost, sendCommand, newHost, loadData, copyCommand]);

  const flatItems = React.useMemo(() => groups.flatMap((g) => g.items), [groups]);

  // 查询/数据变化时把选中项重置到第一项
  React.useEffect(() => {
    setActiveIndex(0);
  }, [query, groups.length]);

  // 选中项滚动到可见
  React.useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-palette-index="${activeIndex}"]`);
    if (el) el.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open]);

  const execute = React.useCallback(
    (item: PaletteItem | undefined, alt = false) => {
      if (!item) return;
      close();
      // 等待关闭动画/焦点恢复一帧后再执行动作，避免终端等组件抢焦点冲突
      window.setTimeout(() => {
        if (alt && item.runAlt) item.runAlt();
        else item.run();
      }, 0);
    },
    [close],
  );

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (flatItems.length === 0) return;
      setActiveIndex((i) => (i + 1) % flatItems.length);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (flatItems.length === 0) return;
      setActiveIndex((i) => (i - 1 + flatItems.length) % flatItems.length);
      return;
    }
    if (e.key === "Home" && e.ctrlKey) {
      e.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (e.key === "End" && e.ctrlKey) {
      e.preventDefault();
      setActiveIndex(Math.max(0, flatItems.length - 1));
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const item = flatItems[activeIndex];
      if (!item) return;
      if (item.kind === "snippet" && item.runAlt) {
        // Ctrl/Cmd+Enter 复制命令；普通 Enter 发送到终端
        execute(item, e.metaKey || e.ctrlKey);
      } else {
        execute(item);
      }
      return;
    }
    if (e.key === "Tab") {
      // 焦点留在输入框内（简单焦点陷阱）
      e.preventDefault();
    }
  };

  // 全局 Esc 关闭（当焦点不在面板内时）
  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, close]);

  if (!open) return null;

  const modKey = isMac ? "⌘" : "Ctrl";
  const activeItem = flatItems[activeIndex];
  const activeOptionId = activeItem ? `cp-opt-${activeItem.key.replace(/[^a-zA-Z0-9_-]/g, "-")}` : undefined;
  let runningIndex = -1;
  const showSnippetsHint = flatItems.some((i) => i.kind === "snippet");

  return (
    <div
      data-testid="command-palette"
      className={cn(
        "fixed inset-0 z-[90] flex items-start justify-center px-3 pt-[10vh] sm:pt-[13vh]",
        closing ? "animate-out fade-out-0 duration-100" : "animate-in fade-in-0 duration-150",
      )}
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      {/* 背景遮罩（暗色低噪点，模糊背后内容） */}
      <div className="absolute inset-0 bg-black/65 backdrop-blur-[6px]" aria-hidden="true" />

      <div
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        onKeyDown={onKeyDown}
        className={cn(
          "relative w-full max-w-[640px] overflow-hidden rounded-[14px] border border-white/[0.12] bg-[#171719]/96 shadow-[0_24px_80px_-16px_rgba(0,0,0,0.85),0_0_0_1px_rgba(0,0,0,0.5),inset_0_1px_0_rgba(255,255,255,0.06)] backdrop-blur-2xl transition-all",
          closing ? "scale-[0.985] opacity-0 duration-100" : "scale-100 opacity-100 duration-150",
        )}
      >
        {/* 顶部细高光线（克制的霓虹青） */}
        <div className="pointer-events-none absolute inset-x-12 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/70 to-transparent" />

        {/* 搜索输入区 */}
        <div className="relative flex items-center gap-3 border-b border-white/[0.07] px-4 py-3.5">
          <Search className="size-[18px] shrink-0 text-slate-400" aria-hidden="true" />
          <input
            ref={inputRef}
            data-testid="command-palette-input"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={activeOptionId}
            aria-autocomplete="list"
            aria-label="搜索命令、主机或页面"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索页面、主机、快捷命令或动作…"
            className="min-w-0 flex-1 bg-transparent text-[15px] text-slate-50 outline-none placeholder:text-slate-500"
            autoComplete="off"
            spellCheck={false}
          />
          {loading ? <Loader2 className="size-4 shrink-0 animate-spin text-slate-500" aria-label="加载中" /> : null}
          {query ? (
            <button
              type="button"
              data-testid="command-palette-clear"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              className="shrink-0 rounded-md border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 text-[11px] text-slate-300 transition-colors hover:bg-white/[0.1] hover:text-white"
              aria-label="清除搜索"
            >
              清除
            </button>
          ) : null}
          <span className="hidden shrink-0 items-center gap-1 sm:inline-flex" aria-hidden="true">
            {isMac ? (
              <>
                <kbd className="kbd">⌘</kbd>
                <kbd className="kbd">K</kbd>
              </>
            ) : (
              <>
                <kbd className="kbd">Ctrl</kbd>
                <kbd className="kbd">K</kbd>
              </>
            )}
          </span>
        </div>

        {/* 结果列表 */}
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="命令面板结果"
          data-testid="command-palette-list"
          className="scrollbar-thin max-h-[min(54vh,440px)] overflow-y-auto overscroll-contain p-1.5"
        >
          {loadError ? (
            <div className="mx-2 my-1.5 flex items-center justify-between gap-2 rounded-lg border border-amber-400/25 bg-amber-400/10 px-3 py-2 text-xs text-amber-200">
              <span>{loadError}</span>
              <button
                type="button"
                onClick={() => void loadData()}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-amber-400/30 px-2 py-0.5 text-[11px] hover:bg-amber-400/15"
              >
                <RefreshCw className="size-3" />
                重试
              </button>
            </div>
          ) : null}

          {flatItems.length === 0 ? (
            <div data-testid="command-palette-empty" className="flex flex-col items-center justify-center px-6 py-12 text-center">
              <div className="mb-3 flex size-11 items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.03] text-slate-400">
                <Search className="size-5" />
              </div>
              <p className="text-sm font-medium text-slate-200">没有找到匹配结果</p>
              <p className="mt-1 max-w-xs text-xs leading-relaxed text-slate-500">
                {query.trim() ? (
                  <>
                    没有与「<span className="text-slate-300">{query.trim()}</span>」匹配的页面、主机或命令。试试其他关键字，或按 Esc 关闭。
                  </>
                ) : loading ? (
                  "正在加载主机与快捷命令…"
                ) : (
                  "还没有可用的条目。可以新建主机，或前往快捷命令加载示例。"
                )}
              </p>
              {!loading && !query.trim() ? (
                <button
                  type="button"
                  onClick={() => {
                    close();
                    window.setTimeout(() => newHost(), 0);
                  }}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-white/[0.06] px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-white/[0.1]"
                >
                  <Plus className="size-3.5" />
                  新建主机
                </button>
              ) : null}
            </div>
          ) : (
            groups.map((group) => (
              <div key={group.id} role="group" aria-labelledby={`cp-group-${group.id}`} className="mb-0.5 last:mb-0">
                <div
                  id={`cp-group-${group.id}`}
                  className="flex items-center justify-between px-2.5 pb-1 pt-2 text-[11px] font-medium text-slate-500"
                >
                  <span>{group.title}</span>
                  <span className="tabular-nums text-slate-600">{group.items.length}</span>
                </div>
                <div className="space-y-0.5">
                  {group.items.map((item) => {
                    runningIndex += 1;
                    const idx = runningIndex;
                    const active = idx === activeIndex;
                    const optionId = `cp-opt-${item.key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
                    return (
                      <div
                        key={item.key}
                        id={optionId}
                        role="option"
                        aria-selected={active}
                        data-testid={`command-palette-item-${item.key.replace(/[^a-zA-Z0-9_-]/g, "-")}`}
                        data-kind={item.kind}
                        data-palette-index={idx}
                        onMouseMove={() => {
                          if (activeIndex !== idx) setActiveIndex(idx);
                        }}
                        onClick={(e) => {
                          if (item.kind === "snippet" && item.runAlt && (e.metaKey || e.ctrlKey)) execute(item, true);
                          else execute(item);
                        }}
                        className={cn(
                          "group relative flex cursor-pointer items-center gap-3 rounded-[10px] px-2.5 py-2 transition-colors duration-100",
                          active ? "bg-white/[0.08] text-slate-50" : "text-slate-300 hover:bg-white/[0.04]",
                        )}
                      >
                        {active ? (
                          <span
                            className="absolute inset-y-2 left-0 w-[2px] rounded-full"
                            style={{ background: item.accent, boxShadow: `0 0 8px ${item.accent}aa` }}
                            aria-hidden="true"
                          />
                        ) : null}
                        <span
                          className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-white/[0.07] transition-colors"
                          style={{
                            color: item.accent,
                            background: `${item.accent}14`,
                          }}
                          aria-hidden="true"
                        >
                          {item.icon}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className={cn("truncate text-[13.5px] font-medium", item.kind === "snippet" ? "mono text-[12.5px]" : "")}>
                              <Highlight text={item.label} query={query} />
                            </span>
                          </div>
                          {item.sublabel ? (
                            <p
                              className={cn(
                                "mt-0.5 truncate text-[11.5px]",
                                item.kind === "snippet" ? "mono text-cyan-200/65" : "text-slate-500",
                              )}
                              title={item.sublabel}
                            >
                              {item.kind === "snippet" ? (
                                <>
                                  <span className="mr-1 select-none text-emerald-400/60">$</span>
                                  <Highlight text={item.sublabel} query={query} />
                                </>
                              ) : (
                                <Highlight text={item.sublabel} query={query} />
                              )}
                            </p>
                          ) : null}
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          {item.badge}
                          {active ? (
                            <span className="hidden items-center gap-1 sm:inline-flex" aria-hidden="true">
                              <kbd className="kbd">↵</kbd>
                            </span>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        {/* 底部快捷键提示栏（cmdk 风格） */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.07] bg-black/25 px-4 py-2.5 text-[11px] text-slate-500">
          <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
            <span className="inline-flex items-center gap-1">
              <kbd className="kbd">↑</kbd>
              <kbd className="kbd">↓</kbd>
              选择
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="kbd">↵</kbd>
              {activeItem?.actionLabel || "打开"}
            </span>
            {activeItem?.altLabel ? (
              <span className="inline-flex items-center gap-1">
                <kbd className="kbd">{modKey}</kbd>
                <kbd className="kbd">↵</kbd>
                {activeItem.altLabel}
              </span>
            ) : showSnippetsHint ? (
              <span className="inline-flex items-center gap-1">
                <kbd className="kbd">{modKey}</kbd>
                <kbd className="kbd">↵</kbd>
                复制命令
              </span>
            ) : null}
            <span className="inline-flex items-center gap-1">
              <kbd className="kbd">Esc</kbd>
              关闭
            </span>
          </div>
          <span className="inline-flex items-center gap-1.5 text-slate-600">
            <CommandIcon className="size-3" />
            <span className="hidden sm:inline">NEBULA 命令面板</span>
          </span>
        </div>
      </div>
    </div>
  );
}

export default CommandPalette;
