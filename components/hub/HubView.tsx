"use client";

/**
 * 功能大全（Feature Hub）视图
 *
 * 桌面式卡片网格：分类分区 / 搜索过滤 / 常用固定 / 自定义（隐藏、固定、拖拽或按钮排序、恢复默认）。
 * 个性化配置存于 settings.ui.hub（经 lib/ui-prefs 整体 PATCH /api/settings {ui} + localStorage 备份）。
 * 卡片 data-testid="hub-card-<key>"，并带 data-nav-testid="nav-<key>" 便于旧脚本导航兼容。
 */
import * as React from "react";
import {
  Activity,
  ArrowDown,
  ArrowUp,
  BarChart3,
  Bot,
  Boxes,
  CalendarClock,
  Cloud,
  Container,
  Database,
  Eye,
  EyeOff,
  FolderOpen,
  Globe,
  GripVertical,
  LayoutDashboard,
  LayoutGrid,
  ListChecks,
  Network,
  Package,
  PackageOpen,
  Pin,
  PinOff,
  Puzzle,
  RotateCcw,
  ScrollText,
  Search,
  Server,
  Settings,
  Shield,
  Rocket,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Wand2,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { HubGlyph, hasHubGlyph, hubGlyphIdForCard } from "@/components/hub/HubGlyph";
import type { PanelContribution } from "@/components/plugins/types";
import type { HostPublic } from "@/lib/types";
import type { ViewKey } from "@/components/layout/ConsoleShell";
import { NEBULA_EVENTS } from "@/lib/nebula-events";
import { useUiPref } from "@/lib/ui-prefs";
import { cn } from "@/lib/utils";

/* ---------------- 分类 ---------------- */

export type HubCategoryId = "core" | "hosts" | "web" | "data" | "monitor" | "extension";

export const HUB_CATEGORY_ORDER: HubCategoryId[] = ["core", "hosts", "web", "data", "monitor", "extension"];

export const HUB_CATEGORY_META: Record<HubCategoryId, { label: string }> = {
  core: { label: "核心" },
  hosts: { label: "主机与终端" },
  web: { label: "Web 服务" },
  data: { label: "数据与存储" },
  monitor: { label: "监控与安全" },
  extension: { label: "扩展" },
};

const VALID_CATEGORIES = new Set<string>(HUB_CATEGORY_ORDER);

function normalizeCategory(raw: unknown): HubCategoryId | null {
  if (typeof raw === "string" && VALID_CATEGORIES.has(raw)) return raw as HubCategoryId;
  return null;
}

/* ---------------- 卡片定义 ---------------- */

export interface HubCardDef {
  /** 视图 key：内置 key 或 plugin-panel:<pluginId>:<panelId> */
  key: string;
  /** 旧导航 testid（nav-<key> / nav-plugin-<panelId>） */
  navTestId: string;
  title: string;
  desc: string;
  category: HubCategoryId;
  color: string;
  icon: LucideIcon;
  badge?: "core" | "plugin";
  keywords: string;
  pluginId?: string;
}

const BUILTIN_CARDS: HubCardDef[] = [
  {
    key: "settings",
    navTestId: "nav-settings",
    title: "系统设置",
    desc: "面板 / 安全 / 界面 / 告警 / 备份",
    category: "core",
    color: "#22d3ee",
    icon: Settings,
    badge: "core",
    keywords: "settings 系统设置 配置中心 面板 安全 界面 主题 logo 告警 备份 还原",
  },
  {
    key: "dashboard",
    navTestId: "nav-dashboard",
    title: "仪表盘",
    desc: "主机健康、资源指标与会话动态",
    category: "core",
    color: "#22d3ee",
    icon: LayoutDashboard,
    badge: "core",
    keywords: "dashboard 仪表盘 概览 监控 首页 cpu 内存",
  },
  {
    key: "terminal",
    navTestId: "nav-terminal",
    title: "终端",
    desc: "多标签 SSH 交互会话 · 心跳保活",
    category: "core",
    color: "#a78bfa",
    icon: Terminal,
    badge: "core",
    keywords: "terminal ssh shell 终端 控制台 会话",
  },
  {
    key: "files",
    navTestId: "nav-files",
    title: "文件管理",
    desc: "SFTP 浏览 · 代码编辑预览 · 传输",
    category: "core",
    color: "#34d399",
    icon: FolderOpen,
    badge: "core",
    keywords: "files sftp 文件 上传 下载 编辑",
  },
  {
    key: "software",
    navTestId: "nav-software",
    title: "软件中心",
    desc: "Claude Code / Codex / npm 一键装",
    category: "core",
    color: "#fbbf24",
    icon: PackageOpen,
    badge: "core",
    keywords: "software 软件中心 安装 工具 包",
  },
  {
    key: "storage",
    navTestId: "nav-storage",
    title: "网盘 / 对象存储",
    desc: "S3 兼容 · 远程互传 · 定时备份",
    category: "data",
    color: "#34d399",
    icon: Cloud,
    keywords: "storage s3 网盘 对象存储 备份 远程",
  },
  {
    key: "forwards",
    navTestId: "nav-forwards",
    title: "端口转发",
    desc: "本地 -L / 远程 -R / 动态 SOCKS5",
    category: "hosts",
    color: "#60a5fa",
    icon: Network,
    keywords: "forwards tunnel 端口转发 隧道 socks5",
  },
  {
    key: "batch",
    navTestId: "nav-batch",
    title: "批量执行",
    desc: "多主机并发下发命令与结果汇总",
    category: "hosts",
    color: "#22d3ee",
    icon: ListChecks,
    keywords: "batch 批量执行 多主机 命令 并发",
  },
  {
    key: "snippets",
    navTestId: "nav-snippets",
    title: "快捷命令",
    desc: "常用命令库 · 一键发送到终端",
    category: "hosts",
    color: "#fbbf24",
    icon: Zap,
    keywords: "snippets commands 快捷命令 命令库 片段",
  },
  {
    key: "audit",
    navTestId: "nav-audit",
    title: "会话记录",
    desc: "操作审计 · 终端录制回放",
    category: "monitor",
    color: "#fb7185",
    icon: ScrollText,
    keywords: "audit 会话记录 审计 录制 回放 日志",
  },
  {
    key: "plugins",
    navTestId: "nav-plugins",
    title: "插件管理",
    desc: "安装/启用 · 主题/命令/工具扩展 · SDK",
    category: "data",
    color: "#a78bfa",
    icon: Puzzle,
    keywords: "plugins 插件 管理 扩展 sdk 主题 工具",
  },
];

/** 内置插件面板缺省映射（H2 元数据缺失时仍能正确分类/描述/配色） */
const PLUGIN_PANEL_DEFAULTS: Record<string, { title?: string; desc: string; category: HubCategoryId; color: string; icon: LucideIcon }> = {
  nginx: { desc: "站点 / 主配置 / 日志 / 上游负载均衡", category: "hosts", color: "#a78bfa", icon: Globe },
  "nginx-wizard": { desc: "静态 / PHP / Node / Java / Go 一键建站", category: "web", color: "#34d399", icon: Wand2 },
  "nginx-ssl": { desc: "Let's Encrypt / 自签 / 上传 · 到期提醒", category: "web", color: "#34d399", icon: ShieldCheck },
  "nginx-stats": { desc: "PV/UV · 状态码 · Top 路径 · 趋势图", category: "web", color: "#22d3ee", icon: BarChart3 },
  "apps-manager": { desc: "Node/Java/Go/Python 应用托管", category: "web", color: "#60a5fa", icon: Boxes },
  "cron-manager": { desc: "systemd timer · Cron 表达式 · 立即执行", category: "web", color: "#fbbf24", icon: CalendarClock },
  "docker-manager": { desc: "容器 / 镜像 / 网络 / 卷 可视化管理", category: "web", color: "#f472b6", icon: Container },
  "database-manager": { desc: "PostgreSQL / MySQL · SQL 控制台 · 备份", category: "data", color: "#22d3ee", icon: Database },
  "monitor-center": { title: "监控告警", desc: "指标趋势 · 阈值规则 · Webhook 通知", category: "monitor", color: "#a78bfa", icon: Activity },
  "wenyu-bots": { title: "Bots", desc: "多 bot 会话 · 项目工作区 · 任务编排 · Needs you", category: "extension", color: "#22d3ee", icon: Bot },
  "server-shield": { title: "安全卫士", desc: "防火墙 · SSH · 安全评分 · 网站/PHP 安全 · 入侵防御 · 系统加固 · 扫描感知", category: "monitor", color: "#f43f5e", icon: ShieldAlert },
  "nebula-deploy": { title: "NEBULA Deploy", desc: "应用发布 · 蓝绿切换 · 自动回滚 · 托管数据库 · HTTPS 域名", category: "extension", color: "#f97316", icon: Rocket },
};

const ICON_MAP: Record<string, LucideIcon> = {
  Activity,
  BarChart3,
  Bot,
  Boxes,
  CalendarClock,
  Cloud,
  Container,
  Cpu: Server,
  Database,
  FolderOpen,
  Globe,
  HardDrive: Server,
  LayoutDashboard,
  ListChecks,
  Monitor: Activity,
  Network,
  Package,
  PackageOpen,
  Palette: Sparkles,
  Puzzle,
  Rocket,
  ScrollText,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wand2,
  Zap,
};

/** 插件面板贡献 → Hub 卡片（category/description/icon/color 优先取贡献元数据，缺省用映射表） */
function pluginPanelToCard(p: PanelContribution): HubCardDef {
  const fallback = PLUGIN_PANEL_DEFAULTS[p.id];
  const category = normalizeCategory(p.category) || fallback?.category || "extension";
  const title = (fallback?.title && (!p.title || p.title === p.id) ? fallback.title : p.title) || fallback?.title || p.pluginName || p.id;
  const desc = (p.description && p.description.trim()) || fallback?.desc || `${p.pluginName || "插件"} 提供的插件面板`;
  const color = (p.color && /^#[0-9a-fA-F]{3,8}$/.test(p.color) ? p.color : "") || fallback?.color || "#a78bfa";
  const icon = (p.icon && ICON_MAP[p.icon]) || fallback?.icon || Puzzle;
  return {
    key: `plugin-panel:${p.pluginId}:${p.id}`,
    navTestId: `nav-plugin-${p.id}`,
    title,
    desc,
    category,
    color,
    icon,
    badge: "plugin",
    keywords: `${p.pluginName || ""} ${p.pluginId || ""} ${p.id} 插件 plugin ${HUB_CATEGORY_META[category].label}`,
    pluginId: p.pluginId,
  };
}

/* ---------------- 个性化配置 ---------------- */

export const DEFAULT_PINNED_KEYS = ["dashboard", "terminal", "files", "software", "plugin-panel:nginx:nginx"];

export interface HubPrefs {
  pinned: string[];
  hidden: string[];
  order: string[];
}

export const DEFAULT_HUB_PREFS: HubPrefs = {
  pinned: [...DEFAULT_PINNED_KEYS],
  hidden: [],
  order: [],
};

function normalizeStringArray(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const item of v) {
    if (typeof item === "string" && item && !out.includes(item)) out.push(item);
  }
  return out;
}

export function normalizeHubPrefs(raw: unknown): HubPrefs {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...DEFAULT_HUB_PREFS, pinned: [...DEFAULT_PINNED_KEYS] };
  const obj = raw as Record<string, unknown>;
  const pinned = normalizeStringArray(obj.pinned);
  return {
    pinned: pinned === null ? [...DEFAULT_PINNED_KEYS] : pinned,
    hidden: normalizeStringArray(obj.hidden) ?? [],
    order: normalizeStringArray(obj.order) ?? [],
  };
}

/* ---------------- 组件 ---------------- */

export interface HubViewProps {
  pluginPanels: PanelContribution[];
  view: ViewKey | string;
  onNavigate: (key: ViewKey) => void;
  hosts?: HostPublic[];
  onOpenTerminalSettings?: () => void;
}

interface ContextMenuState {
  key: string;
  x: number;
  y: number;
}

export function HubView({ pluginPanels, onNavigate }: HubViewProps) {
  const [rawPrefs, setRawPrefs] = useUiPref<HubPrefs>("hub", DEFAULT_HUB_PREFS);
  const prefs = React.useMemo(() => normalizeHubPrefs(rawPrefs), [rawPrefs]);
  const [query, setQuery] = React.useState("");
  const [category, setCategory] = React.useState<"all" | HubCategoryId>("all");
  const [editMode, setEditMode] = React.useState(false);
  const [dragKey, setDragKey] = React.useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = React.useState<string | null>(null);
  const [ctxMenu, setCtxMenu] = React.useState<ContextMenuState | null>(null);
  const searchRef = React.useRef<HTMLInputElement>(null);

  const cards = React.useMemo<HubCardDef[]>(() => {
    const pluginCards: HubCardDef[] = [];
    const seenPanel = new Set<string>();
    for (const p of pluginPanels) {
      if (!p || !p.id || !p.pluginId) continue;
      const id = `${p.pluginId}:${p.id}`;
      if (seenPanel.has(id)) continue;
      seenPanel.add(id);
      pluginCards.push(pluginPanelToCard(p));
    }
    pluginCards.sort((a, b) => {
      const oa = pluginPanels.find((p) => p.pluginId === a.pluginId && p.id === a.key.split(":")[2])?.order ?? 0;
      const ob = pluginPanels.find((p) => p.pluginId === b.pluginId && p.id === b.key.split(":")[2])?.order ?? 0;
      return oa - ob;
    });
    return [...BUILTIN_CARDS, ...pluginCards];
  }, [pluginPanels]);

  const cardMap = React.useMemo(() => new Map(cards.map((c) => [c.key, c])), [cards]);
  const baseKeys = React.useMemo(() => cards.map((c) => c.key), [cards]);

  /** 全局排序（order 中存在的 key 按 order 排，其余按默认顺序） */
  const orderedKeys = React.useMemo(() => {
    const orderSet = new Set(prefs.order);
    const res = prefs.order.filter((k) => cardMap.has(k));
    for (const k of baseKeys) if (!orderSet.has(k)) res.push(k);
    return res;
  }, [prefs.order, baseKeys, cardMap]);

  const orderIndex = React.useMemo(() => {
    const m = new Map<string, number>();
    orderedKeys.forEach((k, i) => m.set(k, i));
    return m;
  }, [orderedKeys]);

  const hiddenSet = React.useMemo(() => new Set(prefs.hidden.filter((k) => cardMap.has(k))), [prefs.hidden, cardMap]);
  const pinnedList = React.useMemo(
    () => prefs.pinned.filter((k) => cardMap.has(k) && !hiddenSet.has(k)),
    [prefs.pinned, cardMap, hiddenSet],
  );

  const updatePrefs = React.useCallback(
    (next: HubPrefs) => {
      setRawPrefs({
        pinned: [...next.pinned],
        hidden: [...next.hidden],
        order: [...next.order],
      });
    },
    [setRawPrefs],
  );

  const categoryOf = React.useCallback((key: string): HubCategoryId => cardMap.get(key)?.category ?? "extension", [cardMap]);

  const setPinned = React.useCallback(
    (key: string, on: boolean) => {
      const cur = prefs.pinned.filter((k) => k !== key);
      const next = on ? [...cur, key] : cur;
      updatePrefs({ ...prefs, pinned: next });
    },
    [prefs, updatePrefs],
  );

  const setHidden = React.useCallback(
    (key: string, hide: boolean) => {
      const cur = prefs.hidden.filter((k) => k !== key);
      const next = hide ? [...cur, key] : cur;
      updatePrefs({ ...prefs, hidden: next });
    },
    [prefs, updatePrefs],
  );

  /** 在全局顺序列表中重排（仅允许同分类内移动） */
  const moveKey = React.useCallback(
    (sourceKey: string, targetKey: string | null, dir: "before" | "after" | "up" | "down") => {
      if (!cardMap.has(sourceKey)) return;
      if (targetKey && (!cardMap.has(targetKey) || categoryOf(targetKey) !== categoryOf(sourceKey))) return;
      const list = [...orderedKeys];
      const fromIdx = list.indexOf(sourceKey);
      if (fromIdx < 0) return;
      if (dir === "up" || dir === "down") {
        const cat = categoryOf(sourceKey);
        const catKeys = list.filter((k) => cardMap.get(k)?.category === cat);
        const pos = catKeys.indexOf(sourceKey);
        const swapWith = dir === "up" ? catKeys[pos - 1] : catKeys[pos + 1];
        if (!swapWith) return;
        targetKey = swapWith;
      }
      if (!targetKey) return;
      list.splice(fromIdx, 1);
      let targetIdx = list.indexOf(targetKey);
      if (targetIdx < 0) return;
      if (dir === "after") targetIdx += 1;
      list.splice(targetIdx, 0, sourceKey);
      updatePrefs({ ...prefs, order: list });
    },
    [cardMap, orderedKeys, categoryOf, prefs, updatePrefs],
  );

  const resetDefaults = React.useCallback(() => {
    setQuery("");
    setCategory("all");
    setEditMode(false);
    setCtxMenu(null);
    updatePrefs({ pinned: [...DEFAULT_PINNED_KEYS], hidden: [], order: [] });
  }, [updatePrefs]);

  // 右键菜单：点击外部 / Esc / 滚动时关闭
  React.useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [ctxMenu]);

  const q = query.trim().toLowerCase();

  const matchesQuery = React.useCallback(
    (card: HubCardDef): boolean => {
      if (!q) return true;
      const catLabel = HUB_CATEGORY_META[card.category].label;
      const hay = `${card.title} ${card.desc} ${card.key} ${card.navTestId} ${card.keywords} ${catLabel}`.toLowerCase();
      return q.split(/\s+/).filter(Boolean).every((part) => hay.includes(part));
    },
    [q],
  );

  const availableCards = React.useMemo(() => cards.filter((c) => !hiddenSet.has(c.key)), [cards, hiddenSet]);
  const availableCount = availableCards.length;

  const categoryCounts = React.useMemo(() => {
    const counts: Record<HubCategoryId, number> = { core: 0, hosts: 0, web: 0, data: 0, monitor: 0, extension: 0 };
    for (const c of availableCards) counts[c.category]++;
    return counts;
  }, [availableCards]);

  const sectionCards = React.useMemo(() => {
    const map: Partial<Record<HubCategoryId, HubCardDef[]>> = {};
    for (const c of availableCards) {
      if (!matchesQuery(c)) continue;
      if (!map[c.category]) map[c.category] = [];
      map[c.category]!.push(c);
    }
    for (const cat of HUB_CATEGORY_ORDER) {
      const list = map[cat];
      if (list) list.sort((a, b) => (orderIndex.get(a.key) ?? 0) - (orderIndex.get(b.key) ?? 0));
    }
    return map;
  }, [availableCards, matchesQuery, orderIndex]);

  const visibleTotal = React.useMemo(
    () => HUB_CATEGORY_ORDER.reduce((sum, cat) => sum + (sectionCards[cat]?.length ?? 0), 0),
    [sectionCards],
  );

  const hiddenCards = React.useMemo(
    () => cards.filter((c) => hiddenSet.has(c.key)).sort((a, b) => (orderIndex.get(a.key) ?? 0) - (orderIndex.get(b.key) ?? 0)),
    [cards, hiddenSet, orderIndex],
  );

  const pinnedVisibleCards = React.useMemo(
    () => pinnedList.map((k) => cardMap.get(k)!).filter((c) => matchesQuery(c)),
    [pinnedList, cardMap, matchesQuery],
  );

  const openGlobalPalette = React.useCallback(() => {
    try {
      window.dispatchEvent(new CustomEvent(NEBULA_EVENTS.openCommandPalette));
    } catch {
      /* ignore */
    }
  }, []);

  const openCard = React.useCallback(
    (key: string) => {
      if (editMode) return;
      onNavigate(key as ViewKey);
    },
    [editMode, onNavigate],
  );

  const catFiltered = (cat: HubCategoryId) => category === "all" || category === cat;
  const shownCategories = HUB_CATEGORY_ORDER.filter((cat) => catFiltered(cat) && (sectionCards[cat]?.length ?? 0) > 0);

  return (
    <div
      className="hub-root relative overflow-hidden rounded-2xl border border-[rgba(148,178,255,0.14)] bg-[linear-gradient(180deg,rgba(12,20,40,0.92),rgba(6,10,22,0.96))] shadow-[0_30px_80px_-30px_rgba(0,0,0,0.8)]"
      data-testid="hub-root"
    >
      {/* 淡淡径向光晕（不与全局 grid-bg 冲突） */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            "radial-gradient(900px 320px at 15% -10%, rgba(34,211,238,0.10), transparent 60%), radial-gradient(700px 320px at 92% 0%, rgba(167,139,250,0.10), transparent 60%)",
        }}
      />

      <div className="relative">
        {/* 头部：标题 + 搜索 + 操作 */}
        <div className="flex flex-wrap items-center gap-3 border-b border-[rgba(148,178,255,0.12)] px-4 py-4 sm:px-5">
          <div className="min-w-0">
            <div className="mono text-[10px] font-semibold uppercase tracking-[0.22em] text-cyan-300/80">Mission Control</div>
            <h1 className="mt-0.5 flex items-center gap-2 text-lg font-bold tracking-wide text-slate-50">
              <span className="flex size-8 items-center justify-center rounded-[10px] bg-gradient-to-br from-cyan-500 to-violet-600 text-white shadow-[0_0_22px_-6px_rgba(34,211,238,0.8)]">
                <LayoutGrid className="size-4" />
              </span>
              功能大全
            </h1>
            <p className="mt-1 text-xs text-slate-400">集中管理全部功能与应用 · 支持搜索、固定常用与自定义布局</p>
          </div>

          <div className="order-3 flex w-full min-w-[200px] flex-1 items-center gap-2 rounded-[10px] border border-[rgba(148,178,255,0.14)] bg-[#0c1428] px-3 py-2 text-[13px] text-slate-400 transition-colors focus-within:border-cyan-400/55 focus-within:shadow-[0_0_0_3px_rgba(34,211,238,0.10)] sm:order-none sm:mx-auto sm:w-auto sm:max-w-[480px]">
            <Search className="size-4 shrink-0 text-slate-500" />
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              data-testid="input-hub-search"
              aria-label="搜索功能"
              placeholder="搜索功能、分类或关键词…"
              className="min-w-0 flex-1 bg-transparent text-[13px] text-slate-100 outline-none placeholder:text-slate-500"
              autoComplete="off"
              spellCheck={false}
            />
            {query ? (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  searchRef.current?.focus();
                }}
                data-testid="btn-hub-clear-search"
                aria-label="清除搜索"
                className="rounded p-0.5 text-slate-400 hover:text-slate-100"
              >
                <X className="size-3.5" />
              </button>
            ) : (
              <button
                type="button"
                onClick={openGlobalPalette}
                className="mono hidden shrink-0 rounded-md border border-[rgba(148,178,255,0.16)] bg-white/[0.04] px-1.5 py-0.5 text-[10.5px] text-slate-300 hover:border-cyan-400/40 hover:text-cyan-100 sm:inline-flex"
                title="打开全局命令面板 (Ctrl+K)"
                aria-label="打开全局命令面板"
              >
                Ctrl K
              </button>
            )}
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setEditMode((v) => !v);
                setCtxMenu(null);
              }}
              data-testid="btn-hub-customize"
              data-active={editMode ? "true" : "false"}
              aria-pressed={editMode}
              className={cn(
                "inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-all",
                editMode
                  ? "border-cyan-400/60 bg-gradient-to-r from-cyan-400/20 to-violet-400/15 text-cyan-50 shadow-[0_0_20px_-8px_rgba(34,211,238,0.9)]"
                  : "border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.04)] text-slate-200 hover:border-cyan-400/45 hover:text-cyan-100",
              )}
            >
              <SlidersHorizontal className="size-3.5" />
              {editMode ? "完成" : "自定义布局"}
            </button>
            <button
              type="button"
              onClick={resetDefaults}
              data-testid="btn-hub-reset"
              title="恢复默认布局（清空固定、隐藏与排序个性化）"
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.04)] px-3 text-xs font-medium text-slate-300 transition-all hover:border-rose-400/40 hover:text-rose-200"
            >
              <RotateCcw className="size-3.5" />
              恢复默认
            </button>
          </div>
        </div>

        {/* 编辑模式提示 */}
        {editMode && (
          <div
            data-testid="hub-edit-hint"
            className="flex flex-wrap items-center gap-2 border-b border-[rgba(148,178,255,0.09)] bg-cyan-400/[0.05] px-4 py-2 text-[11px] text-cyan-100/85 sm:px-5"
          >
            <Sparkles className="size-3.5 text-cyan-300" />
            <span>编辑模式：拖拽卡片排序（同分类内），或使用卡片上的上移/下移按钮；星标固定到常用；眼睛图标隐藏/恢复。</span>
          </div>
        )}

        {/* 常用固定区 */}
        <div className="px-4 pb-1 pt-3.5 sm:px-5" data-testid="hub-pinned">
          <div className="mb-2 flex items-center gap-2 text-[11px] tracking-[0.14em] text-slate-500">
            <Pin className="size-3 text-cyan-300/80" />
            <span>常用（可固定 / 拖拽排序）</span>
          </div>
          {pinnedVisibleCards.length === 0 ? (
            <div className="pb-1 text-xs text-slate-500" data-testid="hub-pinned-empty">
              暂无常用功能{editMode ? " · 点击卡片上的星标即可固定" : " · 进入「自定义布局」或在卡片右键菜单中固定"}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {pinnedVisibleCards.map((c) => {
                const Icon = c.icon;
                const isPinned = pinnedList.includes(c.key);
                return (
                  <div
                    key={c.key}
                    className="group inline-flex items-center gap-1 rounded-[10px] border border-[rgba(148,178,255,0.14)] bg-[#0c1428] pr-1 text-[12.5px] text-[#dbe6ff] transition-colors hover:border-cyan-400/40"
                  >
                    <button
                      type="button"
                      onClick={() => openCard(c.key)}
                      data-testid={`hub-pinned-item-${c.key}`}
                      className="inline-flex items-center gap-2 py-1.5 pl-2 pr-1.5"
                      title={c.desc}
                    >
                      <span
                        className="flex size-6 items-center justify-center rounded-[7px]"
                        style={{ color: c.color, background: `${c.color}24`, boxShadow: `0 0 14px -8px ${c.color}` }}
                      >
                        {hasHubGlyph(hubGlyphIdForCard(c.key)) ? (
                          <HubGlyph id={hubGlyphIdForCard(c.key)} className="size-[15px]" />
                        ) : (
                          <Icon className="size-3.5" />
                        )}
                      </span>
                      <span className="max-w-[160px] truncate">{c.title}</span>
                    </button>
                    {editMode && isPinned && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setPinned(c.key, false);
                        }}
                        data-testid={`btn-hub-unpin-${c.key}`}
                        aria-label={`取消固定 ${c.title}`}
                        title="取消固定"
                        className="flex size-6 items-center justify-center rounded-md text-slate-400 hover:bg-rose-400/15 hover:text-rose-200"
                      >
                        <PinOff className="size-3" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 分类 chips */}
        <div className="flex flex-wrap items-center gap-2 px-4 pb-1.5 pt-3.5 sm:px-5" data-testid="hub-categories">
          <button
            type="button"
            onClick={() => setCategory("all")}
            data-testid="hub-category-all"
            data-active={category === "all" ? "true" : "false"}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs transition-all",
              category === "all"
                ? "hub-chip-on"
                : "border-[rgba(148,178,255,0.14)] bg-[rgba(148,178,255,0.04)] text-slate-400 hover:border-cyan-400/35 hover:text-cyan-100",
            )}
          >
            <span>全部</span>
            <span className="mono text-[10.5px] opacity-70">{availableCount}</span>
          </button>
          {HUB_CATEGORY_ORDER.map((cat) => {
            const active = category === cat;
            return (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                data-testid={`hub-category-${cat}`}
                data-active={active ? "true" : "false"}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs transition-all",
                  active
                    ? "hub-chip-on"
                    : "border-[rgba(148,178,255,0.14)] bg-[rgba(148,178,255,0.04)] text-slate-400 hover:border-cyan-400/35 hover:text-cyan-100",
                )}
              >
                <span>{HUB_CATEGORY_META[cat].label}</span>
                <span className="mono text-[10.5px] opacity-70">{categoryCounts[cat]}</span>
              </button>
            );
          })}
        </div>

        {/* 分类分区 + 卡片网格 */}
        <div className="px-4 pb-4 pt-1 sm:px-5">
          {shownCategories.length === 0 ? (
            <div
              data-testid="hub-empty"
              className="my-6 flex flex-col items-center justify-center rounded-xl border border-dashed border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.02)] px-4 py-10 text-center"
            >
              <div className="mb-3 flex size-11 items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.03] text-slate-400">
                <Search className="size-5" />
              </div>
              <p className="text-sm font-medium text-slate-200">没有找到匹配的功能</p>
              <p className="mt-1 max-w-xs text-xs leading-relaxed text-slate-500">
                {q ? (
                  <>
                    没有与「<span className="text-slate-300">{query.trim()}</span>」匹配的功能或分类，试试其他关键词。
                  </>
                ) : (
                  "当前分类下没有可用功能，请切换分类或恢复默认布局。"
                )}
              </p>
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  setCategory("all");
                }}
                data-testid="btn-hub-clear-filters"
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.06)] px-3 py-1.5 text-xs text-slate-200 hover:border-cyan-400/40 hover:text-cyan-100"
              >
                <X className="size-3.5" />
                清除筛选
              </button>
            </div>
          ) : (
            shownCategories.map((cat) => {
              const list = sectionCards[cat] || [];
              return (
                <section key={cat} data-testid={`hub-section-${cat}`} data-category={cat} className="mb-4 last:mb-1">
                  <div className="mb-2.5 flex items-center gap-2 pt-2 text-xs tracking-[0.08em] text-slate-400">
                    <span className="h-px w-3.5 bg-gradient-to-r from-cyan-400 to-transparent" aria-hidden />
                    <span className="font-medium">{HUB_CATEGORY_META[cat].label}</span>
                    <span className="mono text-[10px] text-slate-500">{list.length}</span>
                    <span className="h-px flex-1 bg-[rgba(148,178,255,0.12)]" aria-hidden />
                  </div>
                  <div className="hub-grid">
                    {list.map((card) => {
                      const Icon = card.icon;
                      const isPinned = pinnedList.includes(card.key);
                      const isDragging = dragKey === card.key;
                      const isDragOver = dragOverKey === card.key && dragKey !== card.key;
                      return (
                        <article
                          key={card.key}
                          role="button"
                          tabIndex={0}
                          data-testid={`hub-card-${card.key}`}
                          data-nav-testid={card.navTestId}
                          data-category={card.category}
                          data-edit-mode={editMode ? "true" : "false"}
                          data-dragging={isDragging ? "true" : "false"}
                          data-dragover={isDragOver ? "true" : "false"}
                          draggable={editMode}
                          onClick={() => openCard(card.key)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              openCard(card.key);
                            }
                          }}
                          onContextMenu={(e) => {
                            if (editMode) return;
                            e.preventDefault();
                            setCtxMenu({ key: card.key, x: e.clientX, y: e.clientY });
                          }}
                          onDragStart={(e) => {
                            if (!editMode) {
                              e.preventDefault();
                              return;
                            }
                            setDragKey(card.key);
                            setCtxMenu(null);
                            try {
                              e.dataTransfer.effectAllowed = "move";
                              e.dataTransfer.setData("text/plain", card.key);
                            } catch {
                              /* ignore */
                            }
                          }}
                          onDragOver={(e) => {
                            if (!editMode || !dragKey) return;
                            if (dragKey === card.key) return;
                            if (categoryOf(dragKey) !== card.category) return;
                            e.preventDefault();
                            try {
                              e.dataTransfer.dropEffect = "move";
                            } catch {
                              /* ignore */
                            }
                            if (dragOverKey !== card.key) setDragOverKey(card.key);
                          }}
                          onDragLeave={() => {
                            if (dragOverKey === card.key) setDragOverKey(null);
                          }}
                          onDrop={(e) => {
                            if (!editMode) return;
                            e.preventDefault();
                            // 拖拽过程中 dragover 已实时重排；若未触发 dragover（直接 drop），在此兜底重排
                            const src = dragKey || (() => {
                              try {
                                return e.dataTransfer.getData("text/plain");
                              } catch {
                                return "";
                              }
                            })();
                            if (src && src !== card.key && categoryOf(src) === card.category) {
                              const rect = e.currentTarget.getBoundingClientRect();
                              const after = e.clientX > rect.left + rect.width / 2;
                              moveKey(src, card.key, after ? "after" : "before");
                            }
                            setDragKey(null);
                            setDragOverKey(null);
                          }}
                          onDragEnd={() => {
                            setDragKey(null);
                            setDragOverKey(null);
                          }}
                          className={cn(
                            "hub-tile group/tile relative flex min-h-[118px] cursor-pointer flex-col gap-2.5 px-3 pb-3 pt-3.5 outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60",
                            card.category === "core" && "hub-tile-core",
                            editMode && "hub-tile-edit",
                            isDragging && "hub-tile-dragging",
                            isDragOver && "hub-tile-dragover",
                          )}
                        >
                          {/* 角标 */}
                          {card.badge && (
                            <span
                              className={cn(
                                "absolute right-2.5 top-2.5 rounded-full border px-1.5 py-px text-[9.5px] tracking-[0.04em]",
                                card.badge === "core"
                                  ? "border-cyan-400/40 bg-cyan-400/10 text-cyan-200"
                                  : "border-violet-400/40 bg-violet-400/10 text-violet-200",
                              )}
                            >
                              {card.badge === "core" ? "核心" : "插件"}
                            </span>
                          )}
                          {editMode && (
                            <GripVertical
                              className="absolute left-1.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-600"
                              aria-hidden
                            />
                          )}
                          <div
                            className="relative flex size-11 items-center justify-center overflow-hidden rounded-[13px]"
                            style={{
                              color: card.color,
                              background: `linear-gradient(145deg, ${card.color}38 0%, ${card.color}14 58%, rgba(7,12,26,0.4) 100%)`,
                              boxShadow: `inset 0 0 0 1px ${card.color}42, 0 6px 18px -10px ${card.color}`,
                            }}
                          >
                            {hasHubGlyph(hubGlyphIdForCard(card.key)) ? (
                              <HubGlyph id={hubGlyphIdForCard(card.key)} className="size-[25px] drop-shadow-[0_1px_2px_rgba(0,0,0,0.45)]" />
                            ) : (
                              <Icon className="size-5" />
                            )}
                          </div>
                          <div className="min-w-0">
                            <div className="truncate text-[13.5px] font-semibold text-[#f1f5ff]" title={card.title}>
                              {card.title}
                            </div>
                            <div className="mt-0.5 line-clamp-2 text-[11px] leading-[1.4] text-[#8b9bb8]" title={card.desc}>
                              {card.desc}
                            </div>
                          </div>

                          {/* 固定星标（仅非编辑模式显示小标记） */}
                          {!editMode && isPinned && (
                            <Pin className="absolute bottom-2.5 right-2.5 size-3 rotate-45 text-cyan-300/60" aria-hidden />
                          )}

                          {/* 编辑模式控制条 */}
                          {editMode && (
                            <div
                              className="mt-auto flex items-center gap-1 pt-1"
                              onClick={(e) => e.stopPropagation()}
                              onKeyDown={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                onClick={() => setPinned(card.key, !isPinned)}
                                data-testid={`btn-hub-pin-${card.key}`}
                                data-active={isPinned ? "true" : "false"}
                                aria-label={isPinned ? `取消固定 ${card.title}` : `固定 ${card.title} 到常用`}
                                title={isPinned ? "取消固定" : "固定到常用"}
                                className={cn(
                                  "flex size-6 items-center justify-center rounded-md border text-slate-300 transition-colors",
                                  isPinned
                                    ? "border-amber-400/50 bg-amber-400/15 text-amber-200"
                                    : "border-[rgba(148,178,255,0.14)] bg-[rgba(148,178,255,0.04)] hover:border-amber-400/45 hover:text-amber-200",
                                )}
                              >
                                <Pin className="size-3" />
                              </button>
                              <button
                                type="button"
                                onClick={() => moveKey(card.key, null, "up")}
                                data-testid={`btn-hub-move-up-${card.key}`}
                                aria-label={`上移 ${card.title}`}
                                title="上移"
                                className="flex size-6 items-center justify-center rounded-md border border-[rgba(148,178,255,0.14)] bg-[rgba(148,178,255,0.04)] text-slate-300 transition-colors hover:border-cyan-400/45 hover:text-cyan-100"
                              >
                                <ArrowUp className="size-3" />
                              </button>
                              <button
                                type="button"
                                onClick={() => moveKey(card.key, null, "down")}
                                data-testid={`btn-hub-move-down-${card.key}`}
                                aria-label={`下移 ${card.title}`}
                                title="下移"
                                className="flex size-6 items-center justify-center rounded-md border border-[rgba(148,178,255,0.14)] bg-[rgba(148,178,255,0.04)] text-slate-300 transition-colors hover:border-cyan-400/45 hover:text-cyan-100"
                              >
                                <ArrowDown className="size-3" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setHidden(card.key, true)}
                                data-testid={`btn-hub-hide-${card.key}`}
                                aria-label={`隐藏 ${card.title}`}
                                title="隐藏此功能"
                                className="ml-auto flex size-6 items-center justify-center rounded-md border border-[rgba(148,178,255,0.14)] bg-[rgba(148,178,255,0.04)] text-slate-300 transition-colors hover:border-rose-400/45 hover:text-rose-200"
                              >
                                <EyeOff className="size-3" />
                              </button>
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                </section>
              );
            })
          )}

          {/* 编辑模式：已隐藏功能恢复区 */}
          {editMode && hiddenCards.length > 0 && (
            <section data-testid="hub-hidden-section" className="mt-2 border-t border-dashed border-[rgba(148,178,255,0.14)] pt-3">
              <div className="mb-2 flex items-center gap-2 text-xs text-slate-400">
                <EyeOff className="size-3.5 text-slate-500" />
                <span className="font-medium">已隐藏</span>
                <span className="mono text-[10px] text-slate-500">{hiddenCards.length}</span>
                <span className="h-px flex-1 bg-[rgba(148,178,255,0.12)]" aria-hidden />
              </div>
              <div className="flex flex-wrap gap-2">
                {hiddenCards.map((c) => {
                  const Icon = c.icon;
                  return (
                    <div
                      key={c.key}
                      data-testid={`hub-hidden-item-${c.key}`}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-dashed border-[rgba(148,178,255,0.2)] bg-[rgba(148,178,255,0.03)] py-1 pl-2 pr-1 text-xs text-slate-400"
                    >
                      {hasHubGlyph(hubGlyphIdForCard(c.key)) ? (
                        <span style={{ color: c.color }} className="inline-flex">
                          <HubGlyph id={hubGlyphIdForCard(c.key)} className="size-[15px]" />
                        </span>
                      ) : (
                        <Icon className="size-3.5" style={{ color: c.color }} />
                      )}
                      <span className="max-w-[160px] truncate">{c.title}</span>
                      <button
                        type="button"
                        onClick={() => setHidden(c.key, false)}
                        data-testid={`btn-hub-show-${c.key}`}
                        aria-label={`显示 ${c.title}`}
                        title="恢复显示"
                        className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-cyan-200 hover:bg-cyan-400/15"
                      >
                        <Eye className="size-3" />
                        显示
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>

        {/* 底部说明 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[rgba(148,178,255,0.12)] px-4 py-2.5 text-[11px] text-slate-500 sm:px-5">
          <span data-testid="hub-footer-count">
            共 {availableCount} 个功能{category !== "all" || q ? ` · 当前筛选 ${visibleTotal} 个` : ""} · 可在右上角「自定义布局」隐藏未用功能、拖拽排序、固定到常用
          </span>
          <span className="hidden sm:inline">点击卡片进入功能 · 右键卡片可固定/隐藏</span>
        </div>
      </div>

      {/* 右键快捷菜单 */}
      {ctxMenu && cardMap.get(ctxMenu.key) && (
        <div
          data-testid="hub-ctx-menu"
          className="glass-strong fixed z-[80] min-w-[168px] rounded-xl p-1.5 text-xs text-slate-100 shadow-2xl"
          style={{
            left: Math.min(ctxMenu.x, typeof window !== "undefined" ? window.innerWidth - 190 : ctxMenu.x),
            top: Math.min(ctxMenu.y, typeof window !== "undefined" ? window.innerHeight - 150 : ctxMenu.y),
          }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="px-2.5 pb-1 pt-1 text-[10.5px] text-slate-500">{cardMap.get(ctxMenu.key)!.title}</div>
          <button
            type="button"
            data-testid="hub-ctx-pin"
            onClick={() => {
              const key = ctxMenu.key;
              setPinned(key, !pinnedList.includes(key));
              setCtxMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-slate-200 hover:bg-cyan-400/12 hover:text-cyan-100"
          >
            <Pin className="size-3.5" />
            {pinnedList.includes(ctxMenu.key) ? "取消固定" : "固定到常用"}
          </button>
          <button
            type="button"
            data-testid="hub-ctx-hide"
            onClick={() => {
              const key = ctxMenu.key;
              setHidden(key, true);
              setCtxMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-slate-200 hover:bg-rose-400/12 hover:text-rose-100"
          >
            <EyeOff className="size-3.5" />
            隐藏此功能
          </button>
          <button
            type="button"
            data-testid="hub-ctx-customize"
            onClick={() => {
              setEditMode(true);
              setCtxMenu(null);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-slate-200 hover:bg-cyan-400/12 hover:text-cyan-100"
          >
            <SlidersHorizontal className="size-3.5" />
            自定义布局
          </button>
        </div>
      )}
    </div>
  );
}

export default HubView;
