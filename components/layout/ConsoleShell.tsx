"use client";

import * as React from "react";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Bot,
  Boxes,
  CalendarClock,
  Check,
  ChevronDown,
  Cloud,
  Container,
  Database,
  FolderOpen,
  Globe,
  LayoutDashboard,
  LayoutGrid,
  ListChecks,
  Loader2,
  Network,
  PackageOpen,
  Palette,
  Puzzle,
  Rocket,
  ScrollText,
  Server,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wand2,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { Toaster, toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { EmptyState } from "@/components/ui/empty-state";
import { TopBar } from "@/components/layout/TopBar";
import { Sidebar } from "@/components/layout/Sidebar";
import { HostDialog } from "@/components/hosts/HostDialog";
import { ConfirmDialog } from "@/components/hosts/ConfirmDialog";
import { ImportHostsDialog } from "@/components/hosts/ImportHostsDialog";
import { HostExportDialog, HostImportBackupDialog } from "@/components/hosts/HostBackupDialogs";
import { TerminalWorkspace, type TerminalTab } from "@/components/terminal/TerminalWorkspace";
import { TerminalSettingsPanel } from "@/components/settings/TerminalSettingsPanel";
import {
  TERMINAL_SETTINGS_EVENT,
  ensureTerminalAppearanceLoaded,
  flushTerminalAppearanceSave,
  useTerminalAppearance,
} from "@/components/terminal/TerminalAppearance";
import {
  ensureTerminalLayoutLoaded,
  flushTerminalLayoutSave,
  setFocusMode,
  toggleSidebarCollapsed,
  useTerminalLayout,
} from "@/components/terminal/TerminalChrome";
import { PanelLeftOpen } from "lucide-react";
import { SessionClient, type SessionMeta } from "@/components/terminal/sessionClient";
import { ContextMenuHost } from "@/components/common/ContextMenu";
import { TmuxDialogHost } from "@/components/context/TmuxQuickActions";
import { useHostContextMenu, type HostMenuActions } from "@/components/context/HostContextMenu";
import type { TerminalMenuActions } from "@/components/context/TerminalContextMenu";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { HostPublic } from "@/lib/types";
import { NEBULA_EVENTS } from "@/lib/nebula-events";
import { PluginsPanel } from "@/components/panels/plugins/PluginsPanel";
import { PluginPanelHost } from "@/components/plugins/PluginPanelHost";
import { PLUGINS_CHANGED_EVENT, type PanelContribution } from "@/components/plugins/types";
import { HubView } from "@/components/hub/HubView";
import { SettingsCenter } from "@/components/settings/SettingsCenter";
import { useSystemPublicSettings } from "@/lib/system-settings";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ensureUiPrefsLoaded, flushUiPrefsSave, getUiPref, setUiPref } from "@/lib/ui-prefs";
import { ensureWenyuSync, requestWenyuFocus, stopWenyuSync, useWenyuState } from "@/lib/panels/wenyubots/store";

export type ViewKey =
  | "hub"
  | "settings"
  | "dashboard"
  | "terminal"
  | "files"
  | "software"
  | "storage"
  | "forwards"
  | "batch"
  | "snippets"
  | "audit"
  | "plugins"
  | `plugin-panel:${string}`;

const BASE_VIEW_KEYS: string[] = ["hub", "settings", "dashboard", "terminal", "files", "software", "storage", "forwards", "batch", "snippets", "audit", "plugins"];

const VIEWS: { key: ViewKey; label: string; short: string; icon: React.ComponentType<{ className?: string }>; desc: string; testId: string }[] = [
  { key: "hub", label: "功能大全", short: "功能大全", icon: LayoutGrid, desc: "全部功能与应用入口 · 搜索 / 常用 / 自定义", testId: "nav-hub" },
  { key: "settings", label: "系统设置", short: "设置", icon: Settings, desc: "面板 / 安全 / 界面 / 告警 / 备份", testId: "nav-settings" },
  { key: "dashboard", label: "仪表盘", short: "仪表盘", icon: LayoutDashboard, desc: "全局态势与系统指标", testId: "nav-dashboard" },
  { key: "terminal", label: "终端", short: "终端", icon: Terminal, desc: "交互式 SSH 会话", testId: "nav-terminal" },
  { key: "files", label: "文件管理", short: "文件", icon: FolderOpen, desc: "SFTP 上传下载", testId: "nav-files" },
  { key: "software", label: "软件中心", short: "软件", icon: PackageOpen, desc: "一键安装开发工具", testId: "nav-software" },
  { key: "storage", label: "网盘", short: "网盘", icon: Cloud, desc: "对象存储与远程备份", testId: "nav-storage" },
  { key: "forwards", label: "端口转发", short: "转发", icon: Network, desc: "本地 / 远程 / 动态隧道", testId: "nav-forwards" },
  { key: "batch", label: "批量执行", short: "批量", icon: ListChecks, desc: "多主机并发命令", testId: "nav-batch" },
  { key: "snippets", label: "快捷命令", short: "命令", icon: Zap, desc: "常用命令一键发送", testId: "nav-snippets" },
  { key: "audit", label: "会话记录", short: "记录", icon: ScrollText, desc: "操作审计与终端录制", testId: "nav-audit" },
  { key: "plugins", label: "插件", short: "插件", icon: Puzzle, desc: "扩展包、沙箱面板与 Sidecar 服务", testId: "nav-plugins" },
];

const VIEW_KEYS: string[] = VIEWS.map((v) => String(v.key));

/** 顶栏快捷入口（Alt+1..5）：功能大全 / 仪表盘 / 终端 / 文件管理 / 软件中心 */
const QUICK_VIEW_KEYS: ViewKey[] = ["hub", "dashboard", "terminal", "files", "software"];
const QUICK_VIEWS = QUICK_VIEW_KEYS.map((k) => VIEWS.find((v) => v.key === k)!);
/** 其余内置视图：收进「更多」下拉菜单 */
const MORE_VIEWS = VIEWS.filter((v) => !QUICK_VIEW_KEYS.includes(v.key));

const PLUGIN_PANEL_PREFIX = "plugin-panel:";

/** 动态插件面板视图 key：plugin-panel:<pluginId>:<panelId> */
function pluginPanelViewKey(pluginId: string, panelId: string): ViewKey {
  return `${PLUGIN_PANEL_PREFIX}${pluginId}:${panelId}` as ViewKey;
}

function parsePluginPanelView(key: string): { pluginId: string; panelId: string } | null {
  if (!key.startsWith(PLUGIN_PANEL_PREFIX)) return null;
  const rest = key.slice(PLUGIN_PANEL_PREFIX.length);
  const idx = rest.indexOf(":");
  if (idx <= 0) return null;
  return { pluginId: rest.slice(0, idx), panelId: rest.slice(idx + 1) };
}

function isViewKey(v: unknown): v is ViewKey {
  return typeof v === "string" && (VIEW_KEYS.includes(v) || parsePluginPanelView(v) !== null);
}

/** 插件面板图标名 → lucide 图标（未知回退 Puzzle）。 */
const PLUGIN_ICONS: Record<string, LucideIcon> = {
  Activity,
  BarChart3,
  Bot,
  Boxes,
  CalendarClock,
  Container,
  Database,
  Globe,
  Palette,
  Puzzle,
  Rocket,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wand2,
  Zap,
  Package: PackageOpen,
  Server,
};

/* ---------------- 懒加载面板（由 Worker B / C 提供，文件缺失时不会导致构建失败） ---------------- */

interface FilesPanelProps {
  hostId: string;
  hostName?: string;
  hosts?: HostPublic[];
  initialPath?: string;
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

interface SoftwarePanelProps {
  hosts?: HostPublic[];
  hostId?: string;
  defaultHostId?: string;
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

interface DashboardPanelProps {
  onNavigate?: (view: ViewKey) => void;
  onOpenHost?: (hostId: string) => void;
  onNewHost?: () => void;
}

interface SnippetsPanelProps {
  onSendCommand?: (cmd: string, options?: { appendEnter?: boolean; mode?: "insert" | "send" }) => void;
  activeSession?: { id: string; hostName: string } | null;
}

interface AuditPanelProps {
  showHeader?: boolean;
  /** 从主机右键菜单「查看会话记录」跳转时按该主机预筛选 */
  initialHostId?: string;
}

interface StoragePanelProps {
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

interface OpsPanelProps {
  hosts?: HostPublic[];
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

interface PaletteProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onNavigate?: (view: ViewKey) => void;
  onOpenHost?: (hostId: string) => void;
  onNewHost?: () => void;
  onSendCommand?: (cmd: string, options?: { appendEnter?: boolean; mode?: "insert" | "send" }) => void;
}

function PanelLoading({ label }: { label: string }) {
  return (
    <div className="flex h-full min-h-[320px] flex-col items-center justify-center gap-3 text-slate-400">
      <div className="relative flex size-12 items-center justify-center">
        <span className="absolute inset-0 animate-ping rounded-full bg-cyan-400/15" />
        <Loader2 className="size-6 animate-spin text-cyan-300" />
      </div>
      <span className="text-sm">正在加载{label}…</span>
    </div>
  );
}

function PanelUnavailable({ label, hint }: { label: string; hint?: string }) {
  return (
    <div className="glass-panel flex h-full min-h-[320px] items-center justify-center rounded-2xl">
      <EmptyState
        icon={<AlertTriangle className="size-7" />}
        title={`${label}模块暂不可用`}
        description={hint || "该功能面板尚未就绪，请稍后重试或检查服务端日志。"}
      />
    </div>
  );
}

function lazyPanel<P extends object>(
  loader: () => Promise<{ default: React.ComponentType<P> }>,
  fallback: React.ReactNode,
): React.ComponentType<P> {
  const Comp = React.lazy(loader);
  return function LazyPanel(props: P) {
    return (
      <React.Suspense fallback={fallback}>
        <Comp {...props} />
      </React.Suspense>
    );
  };
}

const DashboardPanel = lazyPanel<DashboardPanelProps>(
  () => import("@/components/panels/dashboard/Dashboard").then((m) => ({ default: m.Dashboard })),
  <PanelLoading label="仪表盘" />,
);
const SnippetsPanel = lazyPanel<SnippetsPanelProps>(
  () => import("@/components/panels/snippets/Snippets").then((m) => ({ default: m.Snippets })),
  <PanelLoading label="快捷命令" />,
);
const AuditPanel = lazyPanel<AuditPanelProps>(
  () => import("@/components/panels/audit/AuditLog").then((m) => ({ default: m.AuditLog })),
  <PanelLoading label="会话记录" />,
);

function MissingPanel<P extends object>({ label, hint }: { label: string; hint?: string }): React.ComponentType<P> {
  return function Missing() {
    return <PanelUnavailable label={label} hint={hint} />;
  };
}

const FileManagerPanel = lazyPanel<FilesPanelProps>(
  () =>
    import("@/components/panels/files/FileManager")
      .then((m) => ({ default: m.FileManager as React.ComponentType<FilesPanelProps> }))
      .catch(() => ({ default: MissingPanel<FilesPanelProps>({ label: "文件管理", hint: "SFTP 文件管理面板尚未就绪，请稍后刷新重试。" }) })),
  <PanelLoading label="文件管理" />,
);
const SoftwareCenterPanel = lazyPanel<SoftwarePanelProps>(
  () =>
    import("@/components/panels/software/SoftwareCenter")
      .then((m) => ({ default: m.SoftwareCenter as React.ComponentType<SoftwarePanelProps> }))
      .catch(() => ({ default: MissingPanel<SoftwarePanelProps>({ label: "软件中心", hint: "一键安装面板尚未就绪，请稍后刷新重试。" }) })),
  <PanelLoading label="软件中心" />,
);
const StoragePanel = lazyPanel<StoragePanelProps>(
  () =>
    import("@/components/panels/storage/StoragePanel")
      .then((m) => ({ default: (m.StoragePanel || m.default) as React.ComponentType<StoragePanelProps> }))
      .catch(() => ({ default: MissingPanel<StoragePanelProps>({ label: "网盘", hint: "对象存储面板尚未就绪，请稍后刷新重试。" }) })),
  <PanelLoading label="网盘" />,
);
const ForwardsPanel = lazyPanel<OpsPanelProps>(
  () =>
    import("@/components/panels/forward/ForwardsPanel")
      .then((m) => ({ default: (m.ForwardsPanel || m.default) as React.ComponentType<OpsPanelProps> }))
      .catch(() => ({ default: MissingPanel<OpsPanelProps>({ label: "端口转发", hint: "端口转发面板尚未就绪，请稍后刷新重试。" }) })),
  <PanelLoading label="端口转发" />,
);
const BatchPanel = lazyPanel<OpsPanelProps>(
  () =>
    import("@/components/panels/batch/BatchPanel")
      .then((m) => ({ default: (m.BatchPanel || m.default) as React.ComponentType<OpsPanelProps> }))
      .catch(() => ({ default: MissingPanel<OpsPanelProps>({ label: "批量执行", hint: "批量执行面板尚未就绪，请稍后刷新重试。" }) })),
  <PanelLoading label="批量执行" />,
);
const CommandPaletteLazy = lazyPanel<PaletteProps>(
  () =>
    import("@/components/CommandPalette")
      .then((m) => ({ default: m.CommandPalette }))
      .catch(() => ({ default: MissingPanel<PaletteProps>({ label: "命令面板" }) })),
  null,
);

/* ---------------- 外壳 ---------------- */

const STORAGE_KEY = "nebula:console-state:v1";

interface PersistedState {
  selectedHostId?: string | null;
  filesHostId?: string | null;
  softwareHostId?: string | null;
}

export interface ConsoleShellProps {
  /** 鉴权启用时由 App 传入的账户信息（禁用鉴权时不传 → 隐藏账户菜单） */
  auth?: {
    userName: string;
    onLogout: () => void | Promise<void>;
    onSignedOut: () => void;
  };
}

export function ConsoleShell({ auth }: ConsoleShellProps = {}) {
  const publicSettings = useSystemPublicSettings();
  const [hosts, setHosts] = React.useState<HostPublic[]>([]);
  const [loadingHosts, setLoadingHosts] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  // 同步从本地备份初始化（避免闪烁错误视图）；服务端设置加载后再校验/校正
  const [view, setView] = React.useState<ViewKey>(() => {
    const saved = getUiPref<unknown>("lastView", "");
    if (typeof saved === "string") {
      if (BASE_VIEW_KEYS.includes(saved)) return saved as ViewKey;
      if (parsePluginPanelView(saved)) return "dashboard";
    }
    return "dashboard";
  });
  /** 上次视图是否已完成恢复（避免在面板列表加载前渲染/保存错误视图） */
  const [viewRestored, setViewRestored] = React.useState(false);
  const [selectedHostId, setSelectedHostId] = React.useState<string | null>(null);
  const [filesHostId, setFilesHostId] = React.useState<string | null>(null);
  const [softwareHostId, setSoftwareHostId] = React.useState<string | null>(null);
  const [auditHostId, setAuditHostId] = React.useState<string | null>(null);
  const [testingIds, setTestingIds] = React.useState<Set<string>>(new Set());
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editingHost, setEditingHost] = React.useState<HostPublic | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<HostPublic | null>(null);
  const [deleting, setDeleting] = React.useState(false);
  const [tabs, setTabs] = React.useState<TerminalTab[]>([]);
  const [activeTabId, setActiveTabId] = React.useState<string | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = React.useState(false);
  /** Bots 全宽面板在桌面端折叠宿主侧栏后，点击 rail 按钮打开的主机侧栏抽屉 */
  const [hostRailOpen, setHostRailOpen] = React.useState(false);
  const [wsConnected, setWsConnected] = React.useState(true);
  const [paletteOpen, setPaletteOpen] = React.useState(false);
  const [terminalBroadcast, setTerminalBroadcast] = React.useState(false);
  const [importHostsOpen, setImportHostsOpen] = React.useState(false);
  const [exportHostsOpen, setExportHostsOpen] = React.useState(false);
  const [importBackupOpen, setImportBackupOpen] = React.useState(false);
  const [busyHint, setBusyHint] = React.useState<string | null>(null);
  const [terminalSettingsOpen, setTerminalSettingsOpen] = React.useState(false);
  const { appearance: terminalAppearance } = useTerminalAppearance();
  const { layout: terminalLayout, focusMode } = useTerminalLayout();
  // 已启用插件贡献的面板（动态导航）
  const [pluginPanels, setPluginPanels] = React.useState<PanelContribution[]>([]);
  const [pluginPanelsLoaded, setPluginPanelsLoaded] = React.useState(false);
  // Bots 面板状态（未安装/禁用时仅为初始空状态；Hook 必须无条件调用）
  // 未登录（登录页）时避免触发 /api/plugins/wenyu-bots/* 的 401 探测噪声
  const wenyuState = useWenyuState();

  // 最新状态镜像：在 effect 中同步（避免渲染期读写 ref），供异步回调与定时器读取
  const stateRef = React.useRef<{ hosts: HostPublic[]; tabs: TerminalTab[]; activeTabId: string | null }>({
    hosts: [],
    tabs: [],
    activeTabId: null,
  });
  React.useEffect(() => {
    stateRef.current = { hosts, tabs, activeTabId };
  }, [hosts, tabs, activeTabId]);
  const restoredRef = React.useRef(false);
  const pendingTimersRef = React.useRef<Map<string, number>>(new Map());

  /* ---------------- 数据加载 ---------------- */
  const fetchHosts = React.useCallback(async (silent = false) => {
    if (!silent) setLoadingHosts(true);
    try {
      const res = await api<{ hosts: HostPublic[] }>("/api/hosts");
      const list = Array.isArray(res.hosts) ? res.hosts : [];
      setHosts(list);
      setLoadError(null);
      return list;
    } catch (err) {
      setLoadError(errorMessage(err));
      return null;
    } finally {
      setLoadingHosts(false);
    }
  }, []);

  React.useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      type Saved = Record<string, string | null | undefined>;
      let saved: Saved = {};
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) saved = (JSON.parse(raw) as Saved) || {};
      } catch {
        saved = {};
      }
      if (saved.selectedHostId) setSelectedHostId((cur) => cur ?? saved.selectedHostId ?? null);
      if (saved.filesHostId) setFilesHostId((cur) => cur ?? saved.filesHostId ?? null);
      if (saved.softwareHostId) setSoftwareHostId((cur) => cur ?? saved.softwareHostId ?? null);
      restoredRef.current = true;
    }, 0);
    const fetchTimer = window.setTimeout(() => {
      void fetchHosts();
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.clearTimeout(fetchTimer);
    };
  }, [fetchHosts]);

  // 持久化少量 UI 状态
  React.useEffect(() => {
    if (!restoredRef.current) return;
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ selectedHostId, filesHostId, softwareHostId } satisfies PersistedState));
      } catch {
        /* ignore */
      }
    }, 150);
    return () => window.clearTimeout(timer);
  }, [selectedHostId, filesHostId, softwareHostId]);

  // 当前引用已删除主机时，渲染期直接推导为 null（无需 effect 内 setState）
  const hostIds = React.useMemo(() => new Set(hosts.map((h) => h.id)), [hosts]);
  const validSelectedHostId = selectedHostId && hostIds.has(selectedHostId) ? selectedHostId : null;
  const validFilesHostId = filesHostId && hostIds.has(filesHostId) ? filesHostId : null;
  const validSoftwareHostId = softwareHostId && hostIds.has(softwareHostId) ? softwareHostId : null;

  // 轻量心跳：判断控制台 API 是否可达
  React.useEffect(() => {
    let alive = true;
    const ping = async () => {
      try {
        const res = await fetch("/api/hosts", { method: "GET", cache: "no-store", headers: { "X-Requested-With": "XMLHttpRequest" } });
        if (alive) setWsConnected(res.ok);
      } catch {
        if (alive) setWsConnected(false);
      }
    };
    const first = window.setTimeout(() => void ping(), 400);
    const id = setInterval(ping, 15000);
    return () => {
      alive = false;
      window.clearTimeout(first);
      clearInterval(id);
    };
  }, []);

  /* ---------------- 导航 ---------------- */
  const navigate = React.useCallback((next: ViewKey) => {
    setView(next);
    setViewRestored(true);
    setMobileNavOpen(false);
    setHostRailOpen(false);
    if (next !== "terminal") setFocusMode(false);
  }, []);

  const openFilesForHost = React.useCallback((hostId: string) => {
    setFilesHostId(hostId);
    setSelectedHostId(hostId);
    setView("files");
    setMobileNavOpen(false);
  }, []);

  const openSoftwareForHost = React.useCallback((host: HostPublic, opts?: { hint?: string }) => {
    setSoftwareHostId(host.id);
    setSelectedHostId(host.id);
    setView("software");
    setMobileNavOpen(false);
    if (opts?.hint) toast.info(opts.hint, { description: host.name });
  }, []);

  const openAuditForHost = React.useCallback((host: HostPublic) => {
    setAuditHostId(host.id);
    setSelectedHostId(host.id);
    setView("audit");
    setMobileNavOpen(false);
  }, []);

  /* ---------------- 终端标签管理 ---------------- */
  const updateTab = React.useCallback((tabId: string, patch: Partial<TerminalTab>) => {
    setTabs((prev) => prev.map((t) => (t.tabId === tabId ? { ...t, ...patch } : t)));
  }, []);

  const createTerminalTab = React.useCallback(
    (host: HostPublic) => {
      const tabId = `tab_${Math.random().toString(36).slice(2, 10)}`;
      const client = new SessionClient(tabId, host.id, {
        onState: (state, _message, error) => {
          updateTab(tabId, { state });
          if (state === "error" && error) {
            toast.error(`无法连接「${host.name}」`, { id: `conn-${tabId}`, description: error, duration: 6000 });
          } else if (state === "connected") {
            toast.dismiss(`conn-${tabId}`);
          }
        },
        onReady: (info) => {
          updateTab(tabId, { sessionId: info.sessionId, state: "connected" });
        },
        onData: () => {},
        onExit: () => {},
        onLatency: () => {},
      });
      const tab: TerminalTab = { tabId, hostId: host.id, host, client, sessionId: null, state: "connecting" };
      stateRef.current.tabs = [...stateRef.current.tabs, tab];
      setTabs((prev) => [...prev, tab]);
      setActiveTabId(tabId);
      setSelectedHostId(host.id);
      setView("terminal");
      setMobileNavOpen(false);
      // 订阅服务端会话 ID，便于标签定位与测试选择器
      client.subscribeMeta((meta: SessionMeta) => {
        if (meta.sessionId) {
          updateTab(tabId, { sessionId: meta.sessionId, state: meta.state });
        }
      });
      // 延迟一帧连接，确保终端组件挂载后再建立会话
      window.setTimeout(() => {
        if (stateRef.current.tabs.some((t) => t.tabId === tabId)) client.connect();
      }, 30);
      return tabId;
    },
    [updateTab],
  );

  /** 从侧栏 / 仪表盘 / 命令面板连接主机：已有活动会话时复用其标签，否则新建 */
  const openTerminal = React.useCallback(
    (host: HostPublic) => {
      const existing = stateRef.current.tabs.find(
        (t) => t.hostId === host.id && (t.state === "connected" || t.state === "connecting"),
      );
      if (existing) {
        setActiveTabId(existing.tabId);
        setView("terminal");
        setSelectedHostId(host.id);
        setMobileNavOpen(false);
        return existing.tabId;
      }
      return createTerminalTab(host);
    },
    [createTerminalTab],
  );

  /** 始终新建一个会话标签（“新建终端会话”菜单 / 复制标签） */
  const openNewTerminalTab = React.useCallback(
    (host: HostPublic) => {
      return createTerminalTab(host);
    },
    [createTerminalTab],
  );

  const closeTab = React.useCallback((tabId: string) => {
    const all = stateRef.current.tabs;
    const idx = all.findIndex((t) => t.tabId === tabId);
    if (idx < 0) return;
    const tab = all[idx];
    try {
      tab.client.dispose();
    } catch {
      /* ignore */
    }
    const remaining = all.filter((t) => t.tabId !== tabId);
    stateRef.current.tabs = remaining;
    setTabs(remaining);
    if (stateRef.current.activeTabId === tabId) {
      const next = remaining[idx] || remaining[idx - 1] || null;
      setActiveTabId(next ? next.tabId : null);
    }
  }, []);

  const duplicateTab = React.useCallback(
    (tabId: string) => {
      const tab = stateRef.current.tabs.find((t) => t.tabId === tabId);
      if (!tab) return;
      const host = stateRef.current.hosts.find((h) => h.id === tab.hostId) || tab.host;
      openNewTerminalTab(host);
    },
    [openNewTerminalTab],
  );

  /** 关闭满足条件的标签（批量关闭其他 / 已断开标签） */
  const closeTabsWhere = React.useCallback((predicate: (t: TerminalTab) => boolean): number => {
    const all = stateRef.current.tabs;
    const closing = all.filter(predicate);
    if (closing.length === 0) return 0;
    const ids = new Set(closing.map((t) => t.tabId));
    for (const t of closing) {
      try {
        t.client.dispose();
      } catch {
        /* ignore */
      }
      const timer = pendingTimersRef.current.get(t.tabId);
      if (timer) {
        window.clearInterval(timer);
        pendingTimersRef.current.delete(t.tabId);
      }
    }
    const remaining = all.filter((t) => !ids.has(t.tabId));
    stateRef.current.tabs = remaining;
    setTabs(remaining);
    const currentActive = stateRef.current.activeTabId;
    if (currentActive && ids.has(currentActive)) {
      const idx = all.findIndex((t) => t.tabId === currentActive);
      const next = remaining[Math.min(idx, remaining.length - 1)] || remaining[remaining.length - 1] || null;
      setActiveTabId(next ? next.tabId : null);
      if (next) setSelectedHostId(next.hostId);
    }
    return closing.length;
  }, []);

  React.useEffect(() => {
    return () => {
      for (const timer of pendingTimersRef.current.values()) window.clearInterval(timer);
      pendingTimersRef.current.clear();
    };
  }, []);

  /** 向该主机已连接的终端（优先当前活动标签）发送命令；返回是否发送成功 */
  const sendToConnectedTerminal = React.useCallback((hostId: string, command: string): boolean => {
    const connectedTabs = stateRef.current.tabs.filter((t) => t.hostId === hostId && t.client.state === "connected");
    if (connectedTabs.length === 0) return false;
    const active = connectedTabs.find((t) => t.tabId === stateRef.current.activeTabId) || connectedTabs[0];
    if (stateRef.current.activeTabId !== active.tabId) setActiveTabId(active.tabId);
    setSelectedHostId(hostId);
    setView("terminal");
    setMobileNavOpen(false);
    active.client.sendCommand(command, true);
    return true;
  }, []);

  /** 标签连接就绪后再发送命令（用于「先打开终端再 attach tmux」等场景） */
  const sendCommandWhenReady = React.useCallback((tabId: string, command: string) => {
    const prevTimer = pendingTimersRef.current.get(tabId);
    if (prevTimer) {
      window.clearInterval(prevTimer);
      pendingTimersRef.current.delete(tabId);
    }
    const startedAt = Date.now();
    const trySend = (): boolean => {
      const tab = stateRef.current.tabs.find((t) => t.tabId === tabId);
      if (!tab) {
        const timer = pendingTimersRef.current.get(tabId);
        if (timer) window.clearInterval(timer);
        pendingTimersRef.current.delete(tabId);
        return true;
      }
      if (tab.client.state === "connected") {
        const timer = pendingTimersRef.current.get(tabId);
        if (timer) window.clearInterval(timer);
        pendingTimersRef.current.delete(tabId);
        window.setTimeout(() => {
          const cur = stateRef.current.tabs.find((t) => t.tabId === tabId);
          if (cur && cur.client.state === "connected") {
            cur.client.sendCommand(command, true);
            const preview = command.length > 48 ? `${command.slice(0, 48)}…` : command;
            toast.success("命令已发送到终端", { description: preview });
          }
        }, 220);
        return true;
      }
      if (tab.client.state === "error" || tab.client.state === "disconnected" || Date.now() - startedAt > 25000) {
        const timer = pendingTimersRef.current.get(tabId);
        if (timer) window.clearInterval(timer);
        pendingTimersRef.current.delete(tabId);
        toast.error("无法在终端中执行命令", { description: "终端会话未能成功连接" });
        return true;
      }
      return false;
    };
    if (trySend()) return;
    const timer = window.setInterval(() => {
      trySend();
    }, 120);
    pendingTimersRef.current.set(tabId, timer);
  }, []);

  /** 为某主机执行终端命令：已有连接则直接发送；否则打开终端标签并在连接就绪后发送 */
  const runForHost = React.useCallback(
    (host: HostPublic, command: string, opts?: { quietToast?: boolean }) => {
      if (sendToConnectedTerminal(host.id, command)) {
        if (!opts?.quietToast) {
          const preview = command.length > 48 ? `${command.slice(0, 48)}…` : command;
          toast.success("命令已发送到终端", { description: `${host.name} · ${preview}` });
        }
        return;
      }
      const tabId = openTerminal(host);
      sendCommandWhenReady(tabId, command);
      if (!opts?.quietToast) {
        const preview = command.length > 48 ? `${command.slice(0, 48)}…` : command;
        toast.info(`正在打开「${host.name}」终端并执行命令`, { description: preview });
      }
    },
    [sendToConnectedTerminal, openTerminal, sendCommandWhenReady],
  );

  // 页面卸载时释放全部会话
  React.useEffect(() => {
    return () => {
      for (const t of stateRef.current.tabs) {
        try {
          t.client.dispose();
        } catch {
          /* ignore */
        }
      }
    };
  }, []);

  /* ---------------- 插件面板贡献（动态导航） ---------------- */
  const fetchPluginPanels = React.useCallback(async () => {
    try {
      const res = await api<{ panels?: PanelContribution[] }>("/api/plugins/contributions");
      const panels = Array.isArray(res.panels) ? res.panels : [];
      // 排除与内置静态导航重名的面板 id（例如插件自称 id=plugins 时避免覆盖「插件」管理视图）
      setPluginPanels(panels.filter((p) => p && p.id && !BASE_VIEW_KEYS.includes(p.id)));
    } catch {
      /* 插件接口不可用时静默忽略：仅无动态导航 */
    } finally {
      setPluginPanelsLoaded(true);
    }
  }, []);

  /* ---------------- 上次视图恢复（settings.ui.lastView） ---------------- */
  const [pendingPluginLastView, setPendingPluginLastView] = React.useState<ViewKey | null>(null);
  React.useEffect(() => {
    let cancelled = false;
    const timeout = new Promise<void>((resolve) => {
      window.setTimeout(resolve, 3000);
    });
    void Promise.race([ensureUiPrefsLoaded(), timeout]).then(() => {
      if (cancelled) return;
      const saved = getUiPref<unknown>("lastView", "");
      if (typeof saved !== "string" || !saved) {
        // 默认首页 = 仪表盘（功能大全 Hub 通过顶栏 nav-hub 进入）
        setView("dashboard");
        setViewRestored(true);
        return;
      }
      if (BASE_VIEW_KEYS.includes(saved)) {
        setView(saved as ViewKey);
        setViewRestored(true);
        return;
      }
      const parsed = parsePluginPanelView(saved);
      if (parsed) {
        // 插件面板需要等待贡献列表加载后再校验是否存在
        setPendingPluginLastView(saved as ViewKey);
        return;
      }
      setView("dashboard");
      setViewRestored(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  React.useEffect(() => {
    if (!pendingPluginLastView || !pluginPanelsLoaded) return;
    const parsed = parsePluginPanelView(String(pendingPluginLastView));
    const exists = Boolean(parsed && pluginPanels.some((p) => p.pluginId === parsed.pluginId && p.id === parsed.panelId));
    setView(exists ? pendingPluginLastView : "dashboard");
    setPendingPluginLastView(null);
    setViewRestored(true);
  }, [pendingPluginLastView, pluginPanelsLoaded, pluginPanels]);

  /* ---------------- 深度链接 ?view=<viewKey>（优先于 lastView，恢复完成后生效） ---------------- */
  const [pendingDeepLinkView, setPendingDeepLinkView] = React.useState<ViewKey | null>(null);
  const deepLinkRead = React.useRef(false);
  React.useEffect(() => {
    if (!viewRestored || pendingPluginLastView || deepLinkRead.current) return;
    deepLinkRead.current = true;
    let raw: string | null = null;
    try {
      raw = new URLSearchParams(window.location.search).get("view");
    } catch {
      raw = null;
    }
    if (!raw || !isViewKey(raw)) return;
    const parsed = parsePluginPanelView(raw);
    if (parsed) {
      // 插件面板需要等待贡献列表加载后校验是否存在
      setPendingDeepLinkView(raw);
      return;
    }
    setView(raw);
    try {
      window.history.replaceState(null, "", window.location.pathname + window.location.hash);
    } catch {
      /* ignore */
    }
  }, [viewRestored, pendingPluginLastView]);

  React.useEffect(() => {
    if (!pendingDeepLinkView || !pluginPanelsLoaded) return;
    const parsed = parsePluginPanelView(String(pendingDeepLinkView));
    const exists = Boolean(parsed && pluginPanels.some((p) => p.pluginId === parsed.pluginId && p.id === parsed.panelId));
    if (exists) setView(pendingDeepLinkView);
    setPendingDeepLinkView(null);
    try {
      // Preserve extra query parameters (e.g. ?confirm=<id> for NEBULA Deploy
      // approval deep links); only drop the one-shot ?view= selector.
      const url = new URL(window.location.href);
      url.searchParams.delete("view");
      window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    } catch {
      /* ignore */
    }
  }, [pendingDeepLinkView, pluginPanelsLoaded, pluginPanels]);

  /* ---------------- Wenyu Bots：存在面板时确保 SSE/轮询同步（供顶栏铃铛显示未处理数） ---------------- */
  const hasWenyuPanel = pluginPanels.some((p) => p.pluginId === "wenyu-bots");
  React.useEffect(() => {
    if (!hasWenyuPanel) return;
    try {
      ensureWenyuSync();
    } catch {
      /* 插件禁用或同步初始化失败时静默 */
    }
    // 外壳卸载（退出登录回到登录页）时停止后台 SSE/轮询，避免未登录状态下的 401 噪声
    return () => {
      try {
        stopWenyuSync();
      } catch {
        /* ignore */
      }
    };
  }, [hasWenyuPanel]);

  // 视图变化时持久化 lastView（恢复完成前不写入；待处理的 ?view= 深链解析前也不写入）
  React.useEffect(() => {
    if (!viewRestored || pendingDeepLinkView || pendingPluginLastView) return;
    if (getUiPref<string>("lastView", "") !== view) setUiPref("lastView", view);
  }, [view, viewRestored, pendingDeepLinkView, pendingPluginLastView]);

  React.useEffect(() => {
    void fetchPluginPanels();
    const onPluginsChanged = () => {
      void fetchPluginPanels();
    };
    window.addEventListener(PLUGINS_CHANGED_EVENT, onPluginsChanged);
    return () => window.removeEventListener(PLUGINS_CHANGED_EVENT, onPluginsChanged);
  }, [fetchPluginPanels]);

  /* ---------------- 终端外观设置 / 界面布局：启动加载 / 全局入口 / 卸载前保存 ---------------- */
  React.useEffect(() => {
    void ensureTerminalAppearanceLoaded();
    void ensureTerminalLayoutLoaded();
    const onOpenSettings = () => setTerminalSettingsOpen(true);
    const onPageHide = () => {
      flushTerminalAppearanceSave();
      flushTerminalLayoutSave();
      void flushUiPrefsSave();
    };
    window.addEventListener(TERMINAL_SETTINGS_EVENT, onOpenSettings);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener(TERMINAL_SETTINGS_EVENT, onOpenSettings);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, []);

  /* ---------------- 事件总线（供面板 / 命令面板调用） ---------------- */
  const findHost = React.useCallback((hostId: string) => stateRef.current.hosts.find((h) => h.id === hostId) || null, []);

  const handleOpenHost = React.useCallback(
    (hostId: string) => {
      const host = findHost(hostId);
      if (!host) {
        toast.error("主机不存在或已被删除");
        void fetchHosts(true);
        return;
      }
      openTerminal(host);
    },
    [findHost, fetchHosts, openTerminal],
  );

  const openNewHostDialog = React.useCallback(() => {
    setEditingHost(null);
    setDialogOpen(true);
  }, []);

  const sendCommandToActive = React.useCallback((command: string, options?: { appendEnter?: boolean; mode?: "insert" | "send" }) => {
    const active = stateRef.current.tabs.find((t) => t.tabId === stateRef.current.activeTabId) || null;
    if (!active) {
      toast.error("没有活动的终端会话", { description: "请先打开并连接一个终端标签，再发送命令。" });
      return;
    }
    if (active.client.state !== "connected") {
      toast.warning("当前终端会话尚未连接", { description: "请等待连接成功后再发送命令。" });
      return;
    }
    const appendEnter = options?.appendEnter !== false && options?.mode !== "insert";
    active.client.sendCommand(command, appendEnter);
    const preview = command.length > 48 ? `${command.slice(0, 48)}…` : command;
    toast.success(appendEnter ? "命令已发送到终端" : "命令已写入终端（未回车）", {
      description: `${active.host.name} · ${preview.replace(/\n/g, " ⏎ ")}`,
    });
  }, []);

  React.useEffect(() => {
    const onNavigateEvent = (ev: Event) => {
      const detail = (ev as CustomEvent).detail;
      const next = typeof detail === "string" ? detail : detail && typeof detail === "object" ? (detail as { view?: unknown }).view : undefined;
      if (typeof next === "string" && next.startsWith(PLUGIN_PANEL_PREFIX) && parsePluginPanelView(next)) {
        const parsed = parsePluginPanelView(next)!;
        void fetchPluginPanels();
        navigate(pluginPanelViewKey(parsed.pluginId, parsed.panelId));
        return;
      }
      if (isViewKey(next)) navigate(next);
    };
    const onOpenHostEvent = (ev: Event) => {
      const detail = (ev as CustomEvent).detail;
      const hostId = typeof detail === "string" ? detail : detail && typeof detail === "object" ? (detail as { hostId?: string }).hostId : undefined;
      if (hostId) handleOpenHost(hostId);
    };
    const onNewHostEvent = () => openNewHostDialog();
    const onTogglePalette = () => setPaletteOpen((v) => !v);
    const onOpenPalette = () => setPaletteOpen(true);
    window.addEventListener(NEBULA_EVENTS.navigate, onNavigateEvent);
    window.addEventListener(NEBULA_EVENTS.openHost, onOpenHostEvent);
    window.addEventListener(NEBULA_EVENTS.newHost, onNewHostEvent);
    window.addEventListener(NEBULA_EVENTS.toggleCommandPalette, onTogglePalette);
    window.addEventListener(NEBULA_EVENTS.openCommandPalette, onOpenPalette);
    return () => {
      window.removeEventListener(NEBULA_EVENTS.navigate, onNavigateEvent);
      window.removeEventListener(NEBULA_EVENTS.openHost, onOpenHostEvent);
      window.removeEventListener(NEBULA_EVENTS.newHost, onNewHostEvent);
      window.removeEventListener(NEBULA_EVENTS.toggleCommandPalette, onTogglePalette);
      window.removeEventListener(NEBULA_EVENTS.openCommandPalette, onOpenPalette);
    };
  }, [navigate, handleOpenHost, openNewHostDialog, fetchPluginPanels]);

  /* ---------------- 主机操作 ---------------- */
  const groups = React.useMemo(() => Array.from(new Set(hosts.map((h) => h.group || "未分组"))).sort((a, b) => a.localeCompare(b, "zh-CN")), [hosts]);

  const patchHostInList = React.useCallback((host: HostPublic) => {
    setHosts((prev) => {
      if (!prev.some((h) => h.id === host.id)) return prev;
      return prev
        .map((h) => (h.id === host.id ? host : h))
        .sort((a, b) => {
          if (a.group !== b.group) return String(a.group).localeCompare(String(b.group), "zh-CN");
          return String(a.name).localeCompare(String(b.name), "zh-CN");
        });
    });
  }, []);

  const testHost = React.useCallback(
    async (host: HostPublic) => {
      setTestingIds((prev) => new Set(prev).add(host.id));
      const toastId = toast.loading(`正在测试连接「${host.name}」…`, { description: `${host.username}@${host.host}:${host.port}` });
      setBusyHint(`正在测试 ${host.name}`);
      try {
        const res = await api<{
          ok: boolean;
          latencyMs: number;
          error?: string;
          serverInfo?: string;
          host?: HostPublic;
          hostKeyMismatch?: boolean;
          hostKeyUntrusted?: boolean;
          expected?: string;
          actual?: string;
        }>(`/api/hosts/${host.id}/test`, {
          method: "POST",
        });
        if (res.host) patchHostInList(res.host);
        if (res.ok) {
          toast.success(`「${host.name}」连接成功`, {
            id: toastId,
            description: `延迟 ${res.latencyMs} ms${res.serverInfo ? ` · ${res.serverInfo}` : ""}`,
            duration: 4000,
          });
        } else if (res.hostKeyMismatch) {
          // 主机密钥指纹不匹配：醒目告警，并提供一键信任新指纹（经用户确认）
          const exp = res.expected || "";
          const act = res.actual || "";
          toast.error(`「${host.name}」主机密钥指纹不匹配！可能存在中间人攻击`, {
            id: toastId,
            duration: 12000,
            description: `期望 ${exp} · 实际 ${act}。请核对指纹后再决定是否信任新指纹。`,
            action: {
              label: "信任新指纹",
              onClick: () => {
                const ok = window.confirm(
                  `确认信任「${host.name}」的新主机密钥指纹吗？\n\n期望：${exp}\n实际：${act}\n\n仅在已与服务器管理员核对指纹后确认。`,
                );
                if (!ok) return;
                void (async () => {
                  try {
                    const tr = await api<{ ok: boolean; host?: HostPublic }>(`/api/hosts/${host.id}/hostkey/trust`, { method: "POST" });
                    if (tr.host) patchHostInList(tr.host);
                    toast.success("已信任新的主机密钥指纹", { description: act });
                    void fetchHosts(true);
                  } catch (err) {
                    toast.error("信任指纹失败", { description: errorMessage(err) });
                  }
                })();
              },
            },
          });
          void fetchHosts(true);
        } else {
          toast.error(`「${host.name}」连接失败`, { id: toastId, description: res.error || "未知错误", duration: 6000 });
          void fetchHosts(true);
        }
        return res;
      } catch (err) {
        toast.error(`「${host.name}」连接测试失败`, { id: toastId, description: errorMessage(err), duration: 6000 });
        return null;
      } finally {
        setTestingIds((prev) => {
          const next = new Set(prev);
          next.delete(host.id);
          return next;
        });
        setBusyHint(null);
      }
    },
    [patchHostInList, fetchHosts],
  );

  const handleSaved = React.useCallback(
    (host: HostPublic, mode: "create" | "edit") => {
      if (mode === "create") {
        setHosts((prev) =>
          [...prev, host].sort((a, b) => {
            if (a.group !== b.group) return String(a.group).localeCompare(String(b.group), "zh-CN");
            return String(a.name).localeCompare(String(b.name), "zh-CN");
          }),
        );
        setSelectedHostId(host.id);
      } else {
        patchHostInList(host);
        setTabs((prev) => prev.map((t) => (t.hostId === host.id ? { ...t, host } : t)));
      }
    },
    [patchHostInList],
  );

  const confirmDeleteHost = React.useCallback(async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleting(true);
    try {
      await api<{ ok: boolean }>(`/api/hosts/${target.id}`, { method: "DELETE" });
      setHosts((prev) => prev.filter((h) => h.id !== target.id));
      // 关闭该主机的所有会话标签
      const toClose = stateRef.current.tabs.filter((t) => t.hostId === target.id);
      for (const t of toClose) {
        try {
          t.client.dispose();
        } catch {
          /* ignore */
        }
      }
      if (toClose.length) {
        const ids = new Set(toClose.map((t) => t.tabId));
        setTabs((prev) => {
          const remaining = prev.filter((t) => !ids.has(t.tabId));
          stateRef.current.tabs = remaining;
          if (stateRef.current.activeTabId && ids.has(stateRef.current.activeTabId)) {
            setActiveTabId(remaining[0]?.tabId ?? null);
          }
          return remaining;
        });
      }
      toast.success(`主机「${target.name}」已删除`);
      setDeleteTarget(null);
    } catch (err) {
      toast.error("删除失败", { description: errorMessage(err) });
    } finally {
      setDeleting(false);
    }
  }, [deleteTarget]);

  const notifyFromPanel = React.useCallback((msg: string, type: "info" | "success" | "error" = "info") => {
    if (type === "success") toast.success(msg);
    else if (type === "error") toast.error(msg);
    else toast.info(msg);
  }, []);

  /* ---------------- 派生数据 ---------------- */
  const onlineCount = hosts.filter((h) => h.lastStatus === "online").length;
  const offlineCount = hosts.filter((h) => h.lastStatus === "offline").length;
  const activeSessionCount = tabs.filter((t) => t.state === "connected" || t.state === "connecting").length;
  const openHostIds = React.useMemo(() => Array.from(new Set(tabs.filter((t) => t.state === "connected" || t.state === "connecting").map((t) => t.hostId))), [tabs]);
  const activeTab = tabs.find((t) => t.tabId === activeTabId) || null;
  const activeSessionForSnippets = activeTab ? { id: activeTab.sessionId || activeTab.tabId, hostName: activeTab.host.name } : null;
  const filesHost = hosts.find((h) => h.id === validFilesHostId) || null;
  const softwareHost = hosts.find((h) => h.id === validSoftwareHostId) || null;
  const pluginPanelMatch = parsePluginPanelView(String(view));
  const activePluginPanel = pluginPanelMatch
    ? pluginPanels.find((p) => p.pluginId === pluginPanelMatch.pluginId && `${p.pluginId}:${p.id}` === `${pluginPanelMatch.pluginId}:${pluginPanelMatch.panelId}`) || null
    : null;
  // 插件被禁用/卸载后若当前正停留在其面板视图，自动回到插件管理并刷新列表
  React.useEffect(() => {
    if (viewRestored && pluginPanelMatch && !activePluginPanel && pluginPanelsLoaded) {
      setView("plugins");
    }
  }, [viewRestored, pluginPanelMatch, activePluginPanel, pluginPanelsLoaded]);
  const currentViewMeta = VIEWS.find((v) => v.key === view) || {
    key: view,
    label: activePluginPanel?.title || "插件面板",
    short: activePluginPanel?.title || "插件",
    icon: Puzzle,
    desc: activePluginPanel ? `插件 ${activePluginPanel.pluginName} 提供的面板` : "插件面板",
    testId: "",
  };
  const hideChrome = view === "terminal" && focusMode;
  // 面板菜单栏隐藏（settings.center.general.hiddenMenu）
  const [hiddenMenuKeys, setHiddenMenuKeys] = React.useState<Set<string>>(new Set());
  React.useEffect(() => {
    let alive = true;
    const loadHidden = async () => {
      try {
        const res = await fetch("/api/settings/center", { cache: "no-store", headers: { "X-Requested-With": "XMLHttpRequest" } });
        if (!res.ok) return;
        const data = (await res.json()) as { settings?: { general?: { hiddenMenu?: string[] } } };
        const list = Array.isArray(data?.settings?.general?.hiddenMenu) ? data.settings.general.hiddenMenu : [];
        if (alive) setHiddenMenuKeys(new Set(list));
      } catch {
        /* ignore */
      }
    };
    void loadHidden();
    const onChanged = () => void loadHidden();
    window.addEventListener("nebula:settings-changed", onChanged);
    return () => {
      alive = false;
      window.removeEventListener("nebula:settings-changed", onChanged);
    };
  }, [auth?.userName]);
  // 全宽面板（如 Bots）：桌面端折叠宿主侧栏为 48px 轨道，主区去除内边距占满工作区
  const fullBleedPanel = Boolean(activePluginPanel?.fullBleed);
  const isWenyuView = Boolean(pluginPanelMatch && pluginPanelMatch.pluginId === "wenyu-bots");
  const fullBleedActive = isWenyuView && fullBleedPanel;
  const sidebarRail =
    (view === "terminal" && !hideChrome && terminalLayout.sidebarCollapsed) || (isWenyuView && fullBleedPanel);

  // 离开 Bots 全宽视图 / 进入专注模式时自动关闭主机抽屉
  React.useEffect(() => {
    if (!fullBleedActive || hideChrome) setHostRailOpen(false);
  }, [fullBleedActive, hideChrome]);

  // Escape 关闭主机抽屉
  React.useEffect(() => {
    if (!hostRailOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setHostRailOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hostRailOpen]);

  // 浏览器标签关闭/刷新时尽量优雅断开远程会话
  React.useEffect(() => {
    const onBeforeUnload = () => {
      for (const t of stateRef.current.tabs) {
        try {
          t.client.dispose();
        } catch {
          /* ignore */
        }
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  // 全局快捷键：Ctrl/Cmd+K 打开命令面板，Alt+1..5 切换快捷视图（Hub/仪表盘/终端/文件/软件），Alt+B 折叠侧栏，Ctrl+Shift+Enter 专注模式
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        e.stopPropagation();
        setPaletteOpen((v) => !v);
        return;
      }
      // 专注模式：Ctrl/Cmd+Shift+Enter（不抢占终端内的 Esc）
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key === "Enter") {
        if (view === "terminal" && stateRef.current.tabs.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          setFocusMode(!focusMode);
        }
        return;
      }
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key.toLowerCase() === "b") {
        if (view === "terminal" && !focusMode) {
          e.preventDefault();
          toggleSidebarCollapsed();
        }
        return;
      }
      const idx = Number(e.key) - 1;
      if (idx >= 0 && idx < QUICK_VIEWS.length) {
        e.preventDefault();
        navigate(QUICK_VIEWS[idx].key);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [navigate, view, focusMode]);

  /* ---------------- 右键菜单动作 ---------------- */
  const hostMenuActions = React.useMemo<HostMenuActions>(
    () => ({
      onOpenTerminal: (host) => {
        openTerminal(host);
      },
      onNewTerminalTab: (host) => {
        openNewTerminalTab(host);
      },
      onOpenFiles: (host) => openFilesForHost(host.id),
      onOpenSoftware: (host) => openSoftwareForHost(host),
      onOpenBatch: (host) => {
        setSelectedHostId(host.id);
        setView("batch");
        setMobileNavOpen(false);
        toast.info("已打开批量执行", { description: `请勾选主机「${host.name}」后输入命令` });
      },
      onOpenAudit: (host) => openAuditForHost(host),
      onTest: async (host) => {
        await testHost(host);
      },
      onEdit: (host) => {
        setMobileNavOpen(false);
        setEditingHost(host);
        setDialogOpen(true);
      },
      onDelete: (host) => {
        setMobileNavOpen(false);
        setDeleteTarget(host);
      },
      onRunForHost: (host, command, opts) => runForHost(host, command, opts),
      sendToConnectedTerminal: (hostId, command) => sendToConnectedTerminal(hostId, command),
      hasConnectedTerminal: (hostId) => stateRef.current.tabs.some((t) => t.hostId === hostId && t.client.state === "connected"),
      onGoInstall: (host) => openSoftwareForHost(host, { hint: "请在软件中心安装 tmux" }),
    }),
    [openTerminal, openNewTerminalTab, openFilesForHost, openSoftwareForHost, openAuditForHost, testHost, runForHost, sendToConnectedTerminal],
  );
  const hostContextMenu = useHostContextMenu(hostMenuActions);

  const terminalMenuActions = React.useMemo<TerminalMenuActions>(
    () => ({
      hosts,
      onNewTab: openNewTerminalTab,
      onActivateTab: (tabId) => {
        setActiveTabId(tabId);
        const t = stateRef.current.tabs.find((x) => x.tabId === tabId);
        if (t) setSelectedHostId(t.hostId);
      },
      onDuplicateTab: duplicateTab,
      onCloseTab: closeTab,
      onCloseOtherTabs: (tabId) => {
        const n = closeTabsWhere((t) => t.tabId !== tabId);
        if (n > 0) toast.success(`已关闭 ${n} 个其他标签`);
      },
      onCloseDisconnectedTabs: () => {
        const n = closeTabsWhere((t) => t.state === "disconnected" || t.state === "error");
        if (n > 0) toast.success(`已关闭 ${n} 个已断开的标签`);
        else toast.info("没有已断开的标签");
      },
      onOpenFiles: (host) => openFilesForHost(host.id),
      onRunForHost: (host, command, opts) => runForHost(host, command, opts),
      onGoInstall: (host) => openSoftwareForHost(host, { hint: "请在软件中心安装 tmux" }),
    }),
    [hosts, openNewTerminalTab, duplicateTab, closeTab, closeTabsWhere, openFilesForHost, runForHost, openSoftwareForHost],
  );

  /* ---------------- 共享侧栏 props（桌面常驻侧栏与 Bots 全宽模式的主机抽屉复用同一份） ---------------- */
  const desktopSidebarProps = {
    hosts,
    loading: loadingHosts,
    error: loadError,
    selectedHostId: validSelectedHostId,
    openHostIds,
    testingIds,
    onSelectHost: (h: HostPublic) => setSelectedHostId(h.id),
    onConnect: openTerminal,
    onFiles: (h: HostPublic) => openFilesForHost(h.id),
    onTest: (h: HostPublic) => void testHost(h),
    onEdit: (h: HostPublic) => {
      setEditingHost(h);
      setDialogOpen(true);
    },
    onDelete: (h: HostPublic) => setDeleteTarget(h),
    onHostContextMenu: hostContextMenu,
    onAdd: openNewHostDialog,
    onRetry: () => void fetchHosts(),
    onRefresh: () => {
      void fetchHosts(true);
      toast.success("主机列表已刷新");
    },
    onImportHosts: () => {
      setMobileNavOpen(false);
      setImportHostsOpen(true);
    },
    onExportHosts: () => {
      setMobileNavOpen(false);
      setExportHostsOpen(true);
    },
    onImportBackup: () => {
      setMobileNavOpen(false);
      setImportBackupOpen(true);
    },
  };

  /* ---------------- 渲染 ---------------- */
  return (
    <TooltipProvider delayDuration={300}>
      <div
        className="relative flex h-screen w-full flex-col overflow-hidden"
        data-testid="shell-root"
        data-view={view}
        data-terminal-theme={terminalAppearance.theme}
        data-terminal-font-size={terminalAppearance.fontSize}
      >
        {/* 氛围背景 */}
        <div className="app-backdrop" aria-hidden />
        <div className="grid-bg pointer-events-none fixed inset-0 z-0" aria-hidden />
        <div className="noise-overlay pointer-events-none fixed inset-0 z-0" aria-hidden />
        {busyHint && <div className="loading-bar" aria-hidden />}

        {!hideChrome && (
        <TopBar
          hostCount={hosts.length}
          onlineCount={onlineCount}
          offlineCount={offlineCount}
          activeSessionCount={activeSessionCount}
          wsConnected={wsConnected}
          onOpenPalette={() => setPaletteOpen(true)}
          onOpenTerminalSettings={() => setTerminalSettingsOpen(true)}
          onOpenSettingsCenter={() => navigate("settings")}
          onToggleMobileNav={() => setMobileNavOpen((v) => !v)}
          mobileNavOpen={mobileNavOpen}
          authUser={auth?.userName ?? null}
          onLogout={auth?.onLogout}
          onSignedOut={auth?.onSignedOut}
          notificationCount={
            hasWenyuPanel
              ? (wenyuState.snapshot?.counts?.needsYou ?? wenyuState.needs.filter((n: { status?: string }) => n.status === "pending").length)
              : 0
          }
          onNotificationsClick={
            hasWenyuPanel
              ? () => {
                  try {
                    requestWenyuFocus({ tab: "needs" } as never);
                  } catch {
                    /* 面板未挂载时仍可导航，焦点请求失败静默 */
                  }
                  navigate(pluginPanelViewKey("wenyu-bots", "wenyu-bots"));
                }
              : undefined
          }
        />
        )}

        <div className="relative z-10 flex min-h-0 flex-1">
          {/* 侧栏（桌面常驻；终端视图可折叠为窄条，专注模式隐藏） */}
          {!hideChrome && sidebarRail && (
            <div className="hidden w-12 shrink-0 flex-col items-center gap-3 border-r border-[rgba(148,178,255,0.1)] bg-[#070c1a]/85 py-3 backdrop-blur-xl lg:flex" data-testid="sidebar-rail">
              {fullBleedActive ? (
                <button
                  type="button"
                  onClick={() => setHostRailOpen((v) => !v)}
                  data-testid="btn-host-sidebar-open"
                  aria-label="展开主机侧栏"
                  aria-expanded={hostRailOpen}
                  title="展开主机侧栏"
                  className={cn(
                    "flex size-8 items-center justify-center rounded-lg text-slate-300 transition-colors hover:bg-cyan-400/15 hover:text-cyan-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60",
                    hostRailOpen && "bg-cyan-400/15 text-cyan-100",
                  )}
                >
                  <PanelLeftOpen className="size-4" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => toggleSidebarCollapsed()}
                  data-testid="btn-sidebar-rail-expand"
                  aria-label="展开主机侧栏 (Alt+B)"
                  title="展开主机侧栏 (Alt+B)"
                  className="flex size-8 items-center justify-center rounded-lg text-slate-300 transition-colors hover:bg-cyan-400/15 hover:text-cyan-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
                >
                  <PanelLeftOpen className="size-4" />
                </button>
              )}
              <span className="h-px w-6 bg-[rgba(148,178,255,0.12)]" aria-hidden />
              <span className="mono flex flex-col items-center gap-1 text-[10px] text-slate-500" title={`${hosts.length} 台主机 · ${onlineCount} 在线`}>
                <span className="size-2 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]" />
                <span className="tabular-nums">{onlineCount}/{hosts.length}</span>
              </span>
            </div>
          )}
          {!hideChrome && !sidebarRail && (
            <div className="hidden w-[300px] shrink-0 lg:block">
              <Sidebar {...desktopSidebarProps} />
            </div>
          )}

          {/* 主工作区 */}
          <main className="flex min-w-0 flex-1 flex-col">
            {/* 视图标签栏 */}
            {!hideChrome && (
              <nav
                className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-[rgba(148,178,255,0.09)] bg-[#070c1a]/55 px-3 py-2 backdrop-blur-md scrollbar-thin sm:px-4"
                aria-label="主导航"
                data-testid="view-tabs"
              >
                {QUICK_VIEWS.filter((v) => !hiddenMenuKeys.has(String(v.key))).map((v, i) => {
                  const Icon = v.icon;
                  const active = view === v.key;
                  const badge =
                    v.key === "terminal" && tabs.length > 0
                      ? tabs.length
                      : v.key === "files" && filesHost
                        ? 1
                        : null;
                  return (
                    <Tooltip key={v.key}>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          onClick={() => navigate(v.key)}
                          data-testid={v.testId}
                          data-active={active ? "true" : "false"}
                          aria-current={active ? "page" : undefined}
                          className={cn(
                            "group relative inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] font-medium transition-all duration-200 xl:gap-2 xl:px-3",
                            active
                              ? "bg-gradient-to-r from-cyan-400/16 to-violet-400/10 text-cyan-50 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.32)]"
                              : "text-slate-400 hover:bg-[rgba(148,178,255,0.06)] hover:text-slate-100",
                          )}
                        >
                          <Icon className={cn("size-4 transition-colors", active ? "text-cyan-300" : "text-slate-500 group-hover:text-cyan-300/80")} />
                          <span className={cn(v.key !== "hub" && "hidden sm:inline")}>{v.label}</span>
                          {badge !== null && (
                            <span
                              className={cn(
                                "mono rounded-full px-1.5 py-px text-[10px] tabular-nums",
                                active ? "bg-cyan-400/20 text-cyan-100" : "bg-[rgba(148,178,255,0.1)] text-slate-400",
                              )}
                            >
                              {badge}
                            </span>
                          )}
                          {active && (
                            <span className="absolute inset-x-3 -bottom-[9px] h-[2px] rounded-full bg-gradient-to-r from-cyan-400 via-sky-400 to-violet-400 shadow-[0_0_10px_rgba(34,211,238,0.9)]" />
                          )}
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom" className="flex items-center gap-2">
                        <span>{v.desc}</span>
                        <span className="kbd">Alt+{i + 1}</span>
                      </TooltipContent>
                    </Tooltip>
                  );
                })}

                {/* 当前非快捷视图（更多功能 / 插件面板）：高亮占位 chip，点击回到功能大全 */}
                {!QUICK_VIEW_KEYS.includes(view) && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        onClick={() => navigate("hub")}
                        data-testid="nav-current-view"
                        data-view-key={view}
                        data-active="true"
                        aria-current="page"
                        className="group relative inline-flex min-w-0 shrink-0 items-center gap-1.5 rounded-lg bg-gradient-to-r from-cyan-400/16 to-violet-400/10 px-2.5 py-1.5 text-[13px] font-medium text-cyan-50 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.32)] xl:gap-2 xl:px-3"
                      >
                        {(() => {
                          const Icon = currentViewMeta.icon;
                          return <Icon className="size-4 shrink-0 text-cyan-300" />;
                        })()}
                        <span className="max-w-[140px] truncate">{currentViewMeta.label}</span>
                        {pluginPanelMatch && (
                          <span className="mono rounded-full bg-violet-400/15 px-1.5 py-px text-[9px] uppercase tracking-wide text-violet-200/80">插件</span>
                        )}
                        <span className="absolute inset-x-3 -bottom-[9px] h-[2px] rounded-full bg-gradient-to-r from-cyan-400 via-sky-400 to-violet-400 shadow-[0_0_10px_rgba(34,211,238,0.9)]" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom" className="flex items-center gap-2">
                      <span>{currentViewMeta.desc}</span>
                      <span>点击返回功能大全</span>
                    </TooltipContent>
                  </Tooltip>
                )}

                {/* 「更多」下拉：其余内置视图 + 全部插件面板（保留旧 data-testid=nav-* / nav-plugin-*） */}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      data-testid="nav-more"
                      data-active={!QUICK_VIEW_KEYS.includes(view) && !pluginPanelMatch ? "true" : "false"}
                      aria-label="更多功能"
                      className={cn(
                        "inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1.5 text-[13px] font-medium transition-all duration-200",
                        !QUICK_VIEW_KEYS.includes(view) && !pluginPanelMatch
                          ? "bg-gradient-to-r from-cyan-400/16 to-violet-400/10 text-cyan-50 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.32)]"
                          : "text-slate-400 hover:bg-[rgba(148,178,255,0.06)] hover:text-slate-100",
                      )}
                    >
                      <span>更多</span>
                      <ChevronDown className="size-3.5 opacity-70" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="scrollbar-thin max-h-[70vh] w-56 overflow-y-auto" data-testid="nav-more-menu">
                    <DropdownMenuLabel className="px-2.5 py-1 text-[10.5px] uppercase tracking-wider text-slate-500">更多功能</DropdownMenuLabel>
                    {MORE_VIEWS.filter((v) => !hiddenMenuKeys.has(String(v.key))).map((v) => {
                      const Icon = v.icon;
                      const active = view === v.key;
                      const badge = v.key === "terminal" && tabs.length > 0 ? tabs.length : null;
                      return (
                        <DropdownMenuItem
                          key={v.key}
                          onSelect={() => navigate(v.key)}
                          data-testid={v.testId}
                          data-active={active ? "true" : "false"}
                          className={cn(active && "bg-cyan-400/12 text-cyan-100")}
                        >
                          <Icon className={cn("size-4", active ? "text-cyan-300" : "text-slate-400")} />
                          <span className="flex-1">{v.label}</span>
                          {badge !== null && <span className="mono text-[10px] text-slate-400">{badge}</span>}
                          {active && <Check className="size-3.5 text-cyan-300" />}
                        </DropdownMenuItem>
                      );
                    })}
                    {pluginPanels.length > 0 && <DropdownMenuSeparator />}
                    {pluginPanels.length > 0 && (
                      <DropdownMenuLabel className="px-2.5 py-1 text-[10.5px] uppercase tracking-wider text-slate-500">插件面板</DropdownMenuLabel>
                    )}
                    {pluginPanels.map((p) => {
                      const key = pluginPanelViewKey(p.pluginId, p.id);
                      const active = view === key;
                      const Icon = PLUGIN_ICONS[p.icon || ""] || Puzzle;
                      return (
                        <DropdownMenuItem
                          key={key}
                          onSelect={() => navigate(key)}
                          data-testid={`nav-plugin-${p.id}`}
                          data-plugin-id={p.pluginId}
                          data-active={active ? "true" : "false"}
                          className={cn(active && "bg-violet-400/12 text-violet-100")}
                        >
                          <Icon className={cn("size-4", active ? "text-violet-300" : "text-slate-400")} />
                          <span className="flex-1 truncate">{p.title}</span>
                          <span className="mono rounded-full bg-violet-400/15 px-1.5 py-px text-[9px] uppercase tracking-wide text-violet-200/80">插件</span>
                        </DropdownMenuItem>
                      );
                    })}
                    {pluginPanels.length === 0 && (
                      <div className="px-2.5 py-1.5 text-[11px] text-slate-500">暂无已启用插件面板</div>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>

                <div className="ml-auto hidden shrink-0 items-center gap-2 pl-3 text-[11px] text-slate-500 2xl:flex">
                  <Sparkles className="size-3 text-violet-300/80" />
                  <span>{currentViewMeta.desc}</span>
                </div>
              </nav>
            )}

            <div className={cn("min-h-0 flex-1", hideChrome || fullBleedActive ? "p-0" : "p-3 sm:p-4")} data-testid="workspace">
              {!viewRestored && (
                <div className="h-full min-h-[320px] overflow-hidden" data-testid="workspace-restoring" aria-busy="true">
                  <PanelLoading label="工作区" />
                </div>
              )}
              {viewRestored && (
              <>
              {/* 功能大全（功能入口 Hub） */}
              {view === "hub" && (
                <div className="h-full overflow-y-auto scrollbar-thin" data-testid="view-hub">
                  <HubView
                    pluginPanels={pluginPanels}
                    view={view}
                    hosts={hosts}
                    onNavigate={(v) => navigate(v)}
                    onOpenTerminalSettings={() => setTerminalSettingsOpen(true)}
                  />
                </div>
              )}

              {/* 系统设置中心 */}
              {view === "settings" && (
                <div className="h-full overflow-y-auto overflow-x-hidden scrollbar-thin" data-testid="view-settings">
                  <SettingsCenter />
                </div>
              )}

              {/* 仪表盘 */}
              {view === "dashboard" && (
                <div className="h-full overflow-y-auto scrollbar-thin" data-testid="view-dashboard">
                  <DashboardPanel onNavigate={(v) => navigate(v)} onOpenHost={handleOpenHost} onNewHost={openNewHostDialog} />
                </div>
              )}

              {/* 终端：始终保持挂载（切换视图时仅 CSS 隐藏），保证 xterm 实例、滚动历史与 WebSocket 会话不丢失 */}
              <div
                className={view === "terminal" ? "h-full" : "hidden"}
                data-testid="view-terminal"
                aria-hidden={view === "terminal" ? undefined : true}
              >
                <TerminalWorkspace
                    tabs={tabs}
                    activeTabId={activeTabId}
                    hosts={hosts}
                    focusMode={focusMode}
                    sidebarCollapsed={terminalLayout.sidebarCollapsed}
                    visible={view === "terminal"}
                    onToggleFocusMode={() => setFocusMode(!focusMode)}
                    onActivateTab={(id) => {
                      setActiveTabId(id);
                      const t = stateRef.current.tabs.find((x) => x.tabId === id);
                      if (t) setSelectedHostId(t.hostId);
                    }}
                    onCloseTab={closeTab}
                    onNewTab={openNewTerminalTab}
                    onDuplicateTab={duplicateTab}
                    onAddHost={openNewHostDialog}
                    onOpenFilesForTab={(tab) => openFilesForHost(tab.hostId)}
                    menuActions={terminalMenuActions}
                    broadcast={terminalBroadcast}
                    onBroadcastChange={setTerminalBroadcast}
                  />
              </div>

              {/* 文件管理 */}
              {view === "files" && (
                <div className="h-full" data-testid="view-files">
                  {hosts.length === 0 && !loadingHosts ? (
                    <div className="glass-panel flex h-full min-h-[360px] items-center justify-center rounded-2xl">
                      <EmptyState
                        icon={<FolderOpen className="size-8" />}
                        title="还没有可管理文件的主机"
                        description="SFTP 文件管理需要连接一台已保存的 SSH 主机。请先添加主机，然后即可上传、下载和管理远程文件。"
                        action={
                          <Button onClick={openNewHostDialog} className="gap-1.5" data-testid="files-add-host">
                            <Server className="size-4" />
                            添加主机
                          </Button>
                        }
                      />
                    </div>
                  ) : filesHost ? (
                    <FileManagerPanel hostId={filesHost.id} hostName={filesHost.name} hosts={hosts} onNotify={notifyFromPanel} />
                  ) : (
                    <div className="glass-panel flex h-full min-h-[360px] items-center justify-center rounded-2xl">
                      <EmptyState
                        icon={<FolderOpen className="size-8" />}
                        title="选择一台主机开始管理文件"
                        description="从下方选择目标主机，通过 SFTP 浏览远程目录，支持多文件上传、下载、新建文件夹、重命名与删除。"
                        action={
                          <div className="flex max-w-xl flex-wrap items-center justify-center gap-2">
                            {hosts.map((h) => (
                              <button
                                key={h.id}
                                type="button"
                                onClick={() => {
                                  setFilesHostId(h.id);
                                  setSelectedHostId(h.id);
                                }}
                                data-testid={`files-pick-host-${h.id}`}
                                className="glass-subtle inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs text-slate-200 transition-all hover:border-cyan-400/40 hover:text-cyan-100"
                              >
                                <span className="size-2 rounded-full" style={{ backgroundColor: h.color, boxShadow: `0 0 8px ${h.color}` }} />
                                {h.name}
                                <span className="mono text-slate-500">{h.host}</span>
                              </button>
                            ))}
                          </div>
                        }
                      />
                    </div>
                  )}
                </div>
              )}

              {/* 软件中心 */}
              {view === "software" && (
                <div className="h-full" data-testid="view-software">
                  <SoftwareCenterPanel
                    hosts={hosts}
                    hostId={softwareHost?.id}
                    defaultHostId={softwareHost?.id || hosts[0]?.id}
                    onNotify={notifyFromPanel}
                  />
                </div>
              )}

              {/* 网盘 / 对象存储 */}
              {view === "storage" && (
                <div className="h-full" data-testid="view-storage">
                  <StoragePanel onNotify={notifyFromPanel} />
                </div>
              )}

              {/* 端口转发 */}
              {view === "forwards" && (
                <div className="h-full overflow-y-auto scrollbar-thin" data-testid="view-forwards">
                  <ForwardsPanel hosts={hosts} onNotify={notifyFromPanel} />
                </div>
              )}

              {/* 批量执行 */}
              {view === "batch" && (
                <div className="h-full overflow-y-auto scrollbar-thin" data-testid="view-batch">
                  <BatchPanel hosts={hosts} onNotify={notifyFromPanel} />
                </div>
              )}

              {/* 快捷命令 */}
              {view === "snippets" && (
                <div className="h-full overflow-y-auto scrollbar-thin" data-testid="view-snippets">
                  <SnippetsPanel onSendCommand={sendCommandToActive} activeSession={activeSessionForSnippets} />
                </div>
              )}

              {/* 插件管理 */}
              {view === "plugins" && (
                <div className="h-full overflow-y-auto scrollbar-thin" data-testid="view-plugins">
                  <PluginsPanel
                    hosts={hosts}
                    onNotify={notifyFromPanel}
                    onNavigate={(v) => {
                      if (isViewKey(v)) navigate(v);
                    }}
                    onOpenPluginPanel={(pluginId, panelId) => {
                      const key = pluginPanelViewKey(pluginId, panelId || pluginId);
                      // 若面板尚未加载（刚启用），先刷新贡献再切换
                      void fetchPluginPanels();
                      navigate(key);
                    }}
                  />
                </div>
              )}

              {/* 插件贡献的面板（iframe / native） */}
              {pluginPanelMatch && activePluginPanel && (
                <div className="h-full min-h-0" data-testid={`view-plugin-${activePluginPanel.id}`} data-plugin-id={activePluginPanel.pluginId}>
                  <PluginPanelHost
                    key={pluginPanelViewKey(activePluginPanel.pluginId, activePluginPanel.id)}
                    pluginId={activePluginPanel.pluginId}
                    panelId={activePluginPanel.id}
                    title={activePluginPanel.title}
                    type={activePluginPanel.type}
                    entry={activePluginPanel.entry}
                    hosts={hosts}
                    hostId={validSelectedHostId || hosts[0]?.id}
                    onNotify={notifyFromPanel}
                    onNavigate={(v) => {
                      if (isViewKey(v)) navigate(v);
                    }}
                    onOpenHost={(hostId) => {
                      const h = hosts.find((x) => x.id === hostId);
                      setMobileNavOpen(false);
                      setHostRailOpen(false);
                      if (h) openTerminal(h);
                      else toast.error("未找到主机");
                    }}
                    onOpenPluginPanel={(pluginId, panelId) => {
                      void fetchPluginPanels();
                      navigate(pluginPanelViewKey(pluginId, panelId || pluginId));
                    }}
                  />
                </div>
              )}

              {/* 会话记录 */}
              {view === "audit" && (
                <div className="h-full overflow-y-auto scrollbar-thin" data-testid="view-audit">
                  <AuditPanel initialHostId={auditHostId ?? undefined} />
                </div>
              )}
              </>
              )}
            </div>
          </main>
        </div>

        {/* Bots 全宽模式：桌面端主机侧栏抽屉（由 48px rail 的 btn-host-sidebar-open 打开） */}
        {hostRailOpen && fullBleedActive && !hideChrome && (
          <div className="fixed inset-0 z-[55] hidden lg:block" role="dialog" aria-modal="true" aria-label="主机侧栏" data-testid="host-rail-drawer">
            <div
              className="absolute inset-0 bg-black/60 backdrop-blur-sm animate-fade-in"
              onClick={() => setHostRailOpen(false)}
              data-testid="host-rail-backdrop"
            />
            <div className="absolute inset-y-0 left-0 w-[300px] max-w-[85vw] animate-slide-in-right">
              <div className="relative h-full">
                <button
                  type="button"
                  onClick={() => setHostRailOpen(false)}
                  data-testid="btn-host-sidebar-close"
                  aria-label="关闭主机侧栏"
                  title="关闭主机侧栏"
                  className="absolute left-full top-3 z-20 ml-2 flex size-8 items-center justify-center rounded-lg border border-[rgba(148,178,255,0.14)] bg-[#070c1a]/90 text-slate-400 transition-colors hover:border-cyan-400/40 hover:text-cyan-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
                >
                  <X className="size-3.5" />
                </button>
                <div className="h-full" onClick={(e) => e.stopPropagation()}>
                  <Sidebar {...desktopSidebarProps} />
                </div>
              </div>
            </div>
          </div>
        )}

        {/* 移动端抽屉侧栏 */}
        {mobileNavOpen && !hideChrome && (
          <div className="fixed inset-0 z-[60] lg:hidden" role="dialog" aria-modal="true">
            <div className="absolute inset-0 bg-black/60 backdrop-blur-sm animate-fade-in" onClick={() => setMobileNavOpen(false)} />
            <div className="absolute inset-y-0 left-0 w-[300px] max-w-[85vw] animate-slide-in-right">
              <Sidebar
                hosts={hosts}
                loading={loadingHosts}
                error={loadError}
                selectedHostId={validSelectedHostId}
                openHostIds={openHostIds}
                testingIds={testingIds}
                onSelectHost={(h) => {
                  setSelectedHostId(h.id);
                  setMobileNavOpen(false);
                }}
                onConnect={(h) => {
                  setMobileNavOpen(false);
                  openTerminal(h);
                }}
                onFiles={(h) => openFilesForHost(h.id)}
                onTest={(h) => void testHost(h)}
                onEdit={(h) => {
                  setMobileNavOpen(false);
                  setEditingHost(h);
                  setDialogOpen(true);
                }}
                onDelete={(h) => {
                  setMobileNavOpen(false);
                  setDeleteTarget(h);
                }}
                onHostContextMenu={hostContextMenu}
                onAdd={() => {
                  setMobileNavOpen(false);
                  openNewHostDialog();
                }}
                onRetry={() => void fetchHosts()}
                onRefresh={() => void fetchHosts(true)}
                onImportHosts={() => {
                  setMobileNavOpen(false);
                  setImportHostsOpen(true);
                }}
                onExportHosts={() => {
                  setMobileNavOpen(false);
                  setExportHostsOpen(true);
                }}
                onImportBackup={() => {
                  setMobileNavOpen(false);
                  setImportBackupOpen(true);
                }}
              />
            </div>
          </div>
        )}

        {/* 主机表单对话框 */}
        <HostDialog open={dialogOpen} onOpenChange={setDialogOpen} host={editingHost} groups={groups} onSaved={handleSaved} onHostUpdated={patchHostInList} />

        {/* 导入 SSH 配置（批量） */}
        <ImportHostsDialog
          open={importHostsOpen}
          onOpenChange={setImportHostsOpen}
          onImported={(_res, importedHosts) => {
            if (importedHosts.length > 0) {
              setHosts((prev) => {
                const ids = new Set(prev.map((h) => h.id));
                const merged = [...prev, ...importedHosts.filter((h) => !ids.has(h.id))];
                return merged.sort((a, b) => {
                  if (a.group !== b.group) return String(a.group).localeCompare(String(b.group), "zh-CN");
                  return String(a.name).localeCompare(String(b.name), "zh-CN");
                });
              });
              setSelectedHostId(importedHosts[0].id);
            }
            void fetchHosts(true);
          }}
        />

        {/* 导出主机配置 */}
        <HostExportDialog open={exportHostsOpen} onOpenChange={setExportHostsOpen} hosts={hosts} />

        {/* 导入主机备份 */}
        <HostImportBackupDialog
          open={importBackupOpen}
          onOpenChange={setImportBackupOpen}
          onImported={(_res, restored) => {
            if (restored.length > 0) setSelectedHostId(restored[0].id);
            void fetchHosts(true);
          }}
        />

        {/* 删除确认 */}
        <ConfirmDialog
          open={Boolean(deleteTarget)}
          onOpenChange={(open) => {
            if (!open) setDeleteTarget(null);
          }}
          title="删除主机"
          description={
            <>
              确定要删除主机 <span className="font-semibold text-slate-100">「{deleteTarget?.name}」</span> 吗？该主机的加密凭据将被永久移除，关联的终端会话会立即断开。此操作不可撤销。
            </>
          }
          confirmText="删除主机"
          loading={deleting}
          onConfirm={confirmDeleteHost}
        />

        {/* 终端外观设置面板（右侧滑出，所有终端标签实时生效） */}
        <TerminalSettingsPanel open={terminalSettingsOpen} onOpenChange={setTerminalSettingsOpen} />

        {/* 全局命令面板（Ctrl+K） */}
        <CommandPaletteLazy
          open={paletteOpen}
          onOpenChange={setPaletteOpen}
          onNavigate={(v) => navigate(v)}
          onOpenHost={handleOpenHost}
          onNewHost={openNewHostDialog}
          onSendCommand={sendCommandToActive}
        />

        {/* 自定义右键菜单宿主 + tmux 对话框宿主 */}
        <ContextMenuHost />
        <TmuxDialogHost />

        {/* Toast 通知 */}
        <Toaster
          theme="dark"
          position="bottom-right"
          richColors={false}
          closeButton
          toastOptions={{
            style: {
              background: "linear-gradient(180deg, rgba(15,23,46,0.96) 0%, rgba(8,13,28,0.97) 100%)",
              border: "1px solid rgba(148,178,255,0.18)",
              color: "#e6edf7",
              boxShadow: "0 20px 50px -18px rgba(0,0,0,0.8), 0 0 0 1px rgba(34,211,238,0.06)",
              backdropFilter: "blur(18px)",
            },
            classNames: {
              success: "[&_[data-icon]]:text-emerald-400",
              error: "[&_[data-icon]]:text-rose-400",
              warning: "[&_[data-icon]]:text-amber-400",
              info: "[&_[data-icon]]:text-cyan-300",
            },
          }}
        />
      </div>
    </TooltipProvider>
  );
}

