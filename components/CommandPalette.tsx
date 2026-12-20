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
import {
  ArrowRight,
  Check,
  Command as CommandIcon,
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
import type { HostPublic, Snippet } from "@/lib/types";
import { cn, copyToClipboard } from "@/lib/utils";

export interface CommandPaletteProps {
  /** 受控打开状态；不传则为非受控（自动监听 Ctrl/Cmd+K） */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onNavigate?: (view: NebulaView) => void;
  onOpenHost?: (hostId: string) => void;
  onNewHost?: () => void;
  onSendCommand?: (cmd: string) => void;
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
  altHint?: string;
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
  { view: "dashboard", label: "仪表盘", desc: "系统负载、统计卡片与最近会话", keywords: "dashboard overview home 首页 仪表 概览", icon: <LayoutDashboard className="size-4" />, accent: "#22d3ee" },
  { view: "terminal", label: "终端", desc: "打开 SSH 交互式终端", keywords: "terminal ssh shell console 控制台", icon: <Terminal className="size-4" />, accent: "#38bdf8" },
  { view: "files", label: "文件管理", desc: "SFTP 浏览、上传与下载", keywords: "files sftp ftp explorer 文件 目录", icon: <FolderTree className="size-4" />, accent: "#a78bfa" },
  { view: "software", label: "软件中心", desc: "一键检测与安装常用工具", keywords: "software install package tools 安装 软件", icon: <Package className="size-4" />, accent: "#34d399" },
  { view: "snippets", label: "快捷命令", desc: "常用命令片段库", keywords: "snippets commands library 命令 片段", icon: <Zap className="size-4" />, accent: "#fbbf24" },
  { view: "audit", label: "会话记录", desc: "操作审计与事件时间线", keywords: "audit logs history sessions 审计 日志 记录", icon: <History className="size-4" />, accent: "#c084fc" },
];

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
      const [hostRes, snippetRes] = await Promise.allSettled([
        api<{ hosts: HostPublic[] }>("/api/hosts"),
        api<{ snippets: Snippet[] }>("/api/snippets"),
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
    (view: NebulaView) => {
      if (onNavigate) onNavigate(view);
      else emitNavigate(view);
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
    (cmd: string) => {
      if (onSendCommand) onSendCommand(cmd);
      else emitSendCommand(cmd);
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
      const item: PaletteItem = {
        key: `snippet:${s.id}`,
        kind: "snippet",
        group: "快捷命令",
        label: s.name,
        sublabel: s.command,
        keywords: `${s.description || ""} ${(s.tags || []).join(" ")} ${s.category || ""} 命令 快捷 发送`,
        icon: <Zap className="size-4" />,
        accent: "#fbbf24",
        badge: copiedKey === `snippet:${s.id}` ? (
          <span className="inline-flex items-center gap-1 text-[10.5px] text-emerald-300">
            <Check className="size-3" />
            已复制
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 text-[10.5px] text-slate-500">
            <Send className="size-3" />
            发送到终端
          </span>
        ),
        run: () => sendCommand(s.command),
        runAlt: () => void copyCommand(item, s.command),
        altHint: "复制命令",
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
      { id: "nav", title: "页面导航", items: navItems },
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
  }, [query, hosts, snippets, copiedKey, isMac, navigate, openHost, sendCommand, newHost, loadData, copyCommand]);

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
        "fixed inset-0 z-[90] flex items-start justify-center px-3 pt-[10vh] sm:pt-[14vh]",
        closing ? "animate-out fade-out-0 duration-100" : "animate-in fade-in-0 duration-150",
      )}
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      {/* 背景遮罩 */}
      <div className="absolute inset-0 bg-[#02040a]/70 backdrop-blur-md" aria-hidden="true" />
      {/* 顶部氛围光 */}
      <div
        className="pointer-events-none absolute left-1/2 top-[6vh] h-56 w-[680px] max-w-[92vw] -translate-x-1/2 rounded-full bg-cyan-500/15 blur-3xl"
        aria-hidden="true"
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        onKeyDown={onKeyDown}
        className={cn(
          "glass-strong relative w-full max-w-[640px] overflow-hidden rounded-2xl shadow-2xl transition-all",
          closing ? "scale-[0.98] opacity-0 duration-100" : "scale-100 opacity-100 duration-150",
        )}
      >
        {/* 顶部渐变发光线 */}
        <div className="pointer-events-none absolute inset-x-10 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/90 to-transparent" />
        <div className="pointer-events-none absolute inset-x-20 top-0 h-16 bg-gradient-to-b from-cyan-400/10 to-transparent" />

        {/* 搜索输入区 */}
        <div className="relative flex items-center gap-3 border-b border-[rgba(148,178,255,0.10)] px-4 py-3.5">
          <Search className="size-[18px] shrink-0 text-cyan-300" aria-hidden="true" />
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
          {loading ? <Loader2 className="size-4 shrink-0 animate-spin text-cyan-300/80" aria-label="加载中" /> : null}
          {query ? (
            <button
              type="button"
              data-testid="command-palette-clear"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] text-slate-400 transition-colors hover:bg-white/10 hover:text-slate-100"
              aria-label="清除搜索"
            >
              清除
            </button>
          ) : null}
          <kbd className="kbd hidden shrink-0 sm:inline-flex">ESC</kbd>
        </div>

        {/* 结果列表 */}
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="命令面板结果"
          data-testid="command-palette-list"
          className="scrollbar-thin max-h-[min(56vh,460px)] overflow-y-auto overscroll-contain p-2"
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
              <div className="icon-tile mb-3 size-12 rounded-xl text-slate-400">
                <Search className="size-5" />
              </div>
              <p className="text-sm font-medium text-slate-200">没有找到匹配结果</p>
              <p className="mt-1 max-w-xs text-xs text-slate-500">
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
                  className="mt-4 inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/30 bg-cyan-400/10 px-3 py-1.5 text-xs font-medium text-cyan-100 hover:bg-cyan-400/20"
                >
                  <Plus className="size-3.5" />
                  新建主机
                </button>
              ) : null}
            </div>
          ) : (
            groups.map((group) => (
              <div key={group.id} role="group" aria-labelledby={`cp-group-${group.id}`} className="mb-1 last:mb-0">
                <div
                  id={`cp-group-${group.id}`}
                  className="flex items-center justify-between px-2.5 pb-1 pt-2 text-[10.5px] font-semibold uppercase tracking-[0.16em] text-slate-500"
                >
                  <span>{group.title}</span>
                  <span className="font-normal normal-case tracking-normal text-slate-600">{group.items.length}</span>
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
                          "group relative flex cursor-pointer items-center gap-3 rounded-xl px-2.5 py-2.5 transition-colors",
                          active
                            ? "bg-[rgba(34,211,238,0.12)] text-slate-50 ring-1 ring-inset ring-cyan-400/30"
                            : "text-slate-300 hover:bg-[rgba(148,178,255,0.06)]",
                        )}
                      >
                        {active ? (
                          <span
                            className="absolute inset-y-1.5 left-0 w-[3px] rounded-full"
                            style={{ background: item.accent, boxShadow: `0 0 10px ${item.accent}` }}
                            aria-hidden="true"
                          />
                        ) : null}
                        <span
                          className="flex size-9 shrink-0 items-center justify-center rounded-lg border transition-shadow"
                          style={{
                            color: item.accent,
                            background: `${item.accent}1a`,
                            borderColor: active ? `${item.accent}66` : "rgba(148,178,255,0.12)",
                            boxShadow: active ? `0 0 20px -8px ${item.accent}` : undefined,
                          }}
                          aria-hidden="true"
                        >
                          {item.icon}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className={cn("truncate text-sm font-medium", item.kind === "snippet" ? "mono text-[13px]" : "")}>
                              <Highlight text={item.label} query={query} />
                            </span>
                            {item.kind === "snippet" ? (
                              <span className="shrink-0 rounded bg-amber-400/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-300/90">
                                快捷命令
                              </span>
                            ) : null}
                          </div>
                          {item.sublabel ? (
                            <p
                              className={cn(
                                "mt-0.5 truncate text-xs",
                                item.kind === "snippet" ? "mono text-cyan-200/75" : "text-slate-500",
                              )}
                              title={item.sublabel}
                            >
                              {item.kind === "snippet" ? (
                                <>
                                  <span className="mr-1 select-none text-emerald-400/70">$</span>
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
                            <ArrowRight className="size-4 shrink-0 text-cyan-300" aria-hidden="true" />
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

        {/* 底部快捷键提示栏 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[rgba(148,178,255,0.10)] bg-[rgba(5,9,20,0.65)] px-4 py-2.5 text-[11px] text-slate-500">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="inline-flex items-center gap-1">
              <kbd className="kbd">
                <ArrowUpIcon />
              </kbd>
              <kbd className="kbd">
                <ArrowDownIcon />
              </kbd>
              选择
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="kbd">
                <CornerDownLeft className="size-3" />
              </kbd>
              {activeItem?.kind === "snippet" ? "发送到终端" : activeItem?.kind === "host" ? "打开终端" : "执行"}
            </span>
            {showSnippetsHint ? (
              <span className="inline-flex items-center gap-1">
                <kbd className="kbd">{modKey}</kbd>
                <kbd className="kbd">
                  <CornerDownLeft className="size-3" />
                </kbd>
                复制命令
              </span>
            ) : null}
          </div>
          <span className="inline-flex items-center gap-1.5">
            <CommandIcon className="size-3" />
            <span className="hidden sm:inline">NEBULA 命令面板</span>
            <span className="inline-flex items-center gap-1">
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
          </span>
        </div>
      </div>
    </div>
  );
}

function ArrowUpIcon() {
  return (
    <svg viewBox="0 0 12 12" className="size-2.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 10V2M2.5 5.5 6 2l3.5 3.5" />
    </svg>
  );
}

function ArrowDownIcon() {
  return (
    <svg viewBox="0 0 12 12" className="size-2.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 2v8M2.5 6.5 6 10l3.5-3.5" />
    </svg>
  );
}

export default CommandPalette;
