"use client";

/**
 * 终端界面折叠 / 专注模式（Zen）状态
 *
 * 纯前端共享模块（与 TerminalAppearance 同样的外部状态存储 + 持久化方式）：
 *  - 类型、默认值（默认全部展开，不改变既有截图与测试预期）
 *  - normalizeLayout / hook useTerminalLayout
 *  - 持久化：启动时 GET /api/settings，读取 settings.terminal.layout；
 *    修改时防抖 PATCH /api/settings（{ terminal: { layout } }），并同步写入 localStorage 备份
 *  - 注意：专注模式（focusMode）只在当前会话内生效，不持久化（刷新后恢复为普通布局）
 */
import { useSyncExternalStore } from "react";
import { toast } from "sonner";

/* ---------------- 类型 ---------------- */

export type TerminalHeaderMode = "full" | "compact" | "hidden";

export interface TerminalLayout {
  /** 标签栏是否折叠为紧凑条 */
  tabBarCollapsed: boolean;
  /** 主机信息/操作头部栏：完整 / 紧凑单行 / 隐藏 */
  headerMode: TerminalHeaderMode;
  /** 底部状态栏是否折叠为细条 */
  statusBarCollapsed: boolean;
  /** 左侧主机侧栏是否折叠为窄条（仅终端视图生效） */
  sidebarCollapsed: boolean;
}

export const DEFAULT_TERMINAL_LAYOUT: TerminalLayout = {
  tabBarCollapsed: false,
  headerMode: "full",
  statusBarCollapsed: false,
  sidebarCollapsed: false,
};

/** 快捷键（在 tooltip / 文档 / 设置面板中展示） */
export const SHORTCUT_FOCUS_MODE = "Ctrl+Shift+Enter";
export const SHORTCUT_TOGGLE_SIDEBAR = "Alt+B";

/* ---------------- 规范化 ---------------- */

export function normalizeLayout(raw: unknown): TerminalLayout {
  const d = DEFAULT_TERMINAL_LAYOUT;
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const headerMode: TerminalHeaderMode =
    obj.headerMode === "compact" || obj.headerMode === "hidden" || obj.headerMode === "full" ? obj.headerMode : d.headerMode;
  return {
    tabBarCollapsed: typeof obj.tabBarCollapsed === "boolean" ? obj.tabBarCollapsed : d.tabBarCollapsed,
    headerMode,
    statusBarCollapsed: typeof obj.statusBarCollapsed === "boolean" ? obj.statusBarCollapsed : d.statusBarCollapsed,
    sidebarCollapsed: typeof obj.sidebarCollapsed === "boolean" ? obj.sidebarCollapsed : d.sidebarCollapsed,
  };
}

/* ---------------- 持久化与共享状态 ---------------- */

export const TERMINAL_LAYOUT_STORAGE_KEY = "nebula:terminal-layout:v1";

export interface TerminalLayoutLoadState {
  loaded: boolean;
  source: "server" | "localStorage" | "default";
  saveState: "idle" | "saving" | "saved" | "error";
  savedAt: number | null;
}

interface StoreSnapshot {
  layout: TerminalLayout;
  /** 专注模式：仅当前会话有效，不持久化 */
  focusMode: boolean;
  loadState: TerminalLayoutLoadState;
}

const INITIAL_SNAPSHOT: StoreSnapshot = {
  layout: DEFAULT_TERMINAL_LAYOUT,
  focusMode: false,
  loadState: { loaded: false, source: "default", saveState: "idle", savedAt: null },
};

let snapshot: StoreSnapshot = INITIAL_SNAPSHOT;
const listeners = new Set<() => void>();
let bootPromise: Promise<void> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPatch: TerminalLayout | null = null;
let saveSeq = 0;
let saveFailureToastShown = false;

function emit(next: StoreSnapshot) {
  snapshot = next;
  for (const l of listeners) l();
}

function readLocalCache(): TerminalLayout | null {
  try {
    const raw = localStorage.getItem(TERMINAL_LAYOUT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const layout = parsed && typeof parsed === "object" && "layout" in parsed ? (parsed as { layout?: unknown }).layout : parsed;
    if (!layout || typeof layout !== "object") return null;
    return normalizeLayout(layout);
  } catch {
    return null;
  }
}

function writeLocalCache(layout: TerminalLayout) {
  try {
    localStorage.setItem(TERMINAL_LAYOUT_STORAGE_KEY, JSON.stringify({ layout, savedAt: Date.now() }));
  } catch {
    /* 存储不可用时忽略 */
  }
}

function signature(layout: TerminalLayout): string {
  return JSON.stringify(layout);
}

async function flushSave(): Promise<void> {
  const target = pendingPatch;
  pendingPatch = null;
  saveTimer = null;
  if (!target) return;
  const seq = ++saveSeq;
  emit({ ...snapshot, loadState: { ...snapshot.loadState, saveState: "saving" } });
  try {
    const res = await fetch("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
      body: JSON.stringify({ terminal: { layout: target } }),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (seq === saveSeq) {
      saveFailureToastShown = false;
      emit({ ...snapshot, loadState: { ...snapshot.loadState, saveState: "saved", savedAt: Date.now() } });
    }
  } catch {
    if (seq === saveSeq) {
      emit({ ...snapshot, loadState: { ...snapshot.loadState, saveState: "error" } });
      if (!saveFailureToastShown) {
        saveFailureToastShown = true;
        toast.warning("布局已在本地生效，但保存到服务器失败", {
          id: "terminal-layout-save-error",
          description: "本地缓存已保留；服务器恢复后可再次修改以重试保存。",
        });
      }
    }
  }
}

function scheduleSave(layout: TerminalLayout) {
  pendingPatch = layout;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void flushSave(), 300);
}

function setLayoutInternal(next: TerminalLayout, opts: { persist: boolean; source?: TerminalLayoutLoadState["source"] }) {
  const normalized = normalizeLayout(next);
  if (signature(normalized) === signature(snapshot.layout)) return;
  emit({
    ...snapshot,
    layout: normalized,
    loadState: {
      ...snapshot.loadState,
      loaded: true,
      source: opts.source ?? snapshot.loadState.source,
      saveState: opts.persist ? "saving" : snapshot.loadState.saveState,
    },
  });
  if (opts.persist) {
    writeLocalCache(normalized);
    scheduleSave(normalized);
  }
}

/** 启动时调用一次（幂等）：读取服务器设置 settings.terminal.layout；失败则回退 localStorage 缓存 */
export function ensureTerminalLayoutLoaded(): Promise<void> {
  if (bootPromise) return bootPromise;
  bootPromise = (async () => {
    const cached = readLocalCache();
    if (cached) {
      emit({
        ...snapshot,
        layout: cached,
        loadState: { loaded: false, source: "localStorage", saveState: "idle", savedAt: null },
      });
    }
    try {
      const res = await fetch("/api/settings", { method: "GET", cache: "no-store", headers: { "X-Requested-With": "XMLHttpRequest" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { settings?: Record<string, unknown> };
      const serverTerminal = data?.settings && typeof data.settings === "object" ? data.settings.terminal : undefined;
      const serverLayout =
        serverTerminal && typeof serverTerminal === "object" ? (serverTerminal as Record<string, unknown>).layout : undefined;
      if (serverLayout && typeof serverLayout === "object") {
        const normalized = normalizeLayout(serverLayout);
        emit({
          ...snapshot,
          layout: normalized,
          loadState: { loaded: true, source: "server", saveState: "idle", savedAt: null },
        });
        writeLocalCache(normalized);
      } else if (cached) {
        // 服务器未保存过布局但本地有缓存：沿用本地缓存并回写服务器
        emit({
          ...snapshot,
          layout: cached,
          loadState: { loaded: true, source: "localStorage", saveState: "idle", savedAt: null },
        });
        scheduleSave(cached);
      } else {
        emit({
          ...snapshot,
          layout: DEFAULT_TERMINAL_LAYOUT,
          loadState: { loaded: true, source: "default", saveState: "idle", savedAt: null },
        });
      }
    } catch {
      if (cached) {
        emit({
          ...snapshot,
          layout: cached,
          loadState: { loaded: true, source: "localStorage", saveState: "idle", savedAt: null },
        });
      } else {
        emit({
          ...snapshot,
          layout: DEFAULT_TERMINAL_LAYOUT,
          loadState: { loaded: true, source: "default", saveState: "idle", savedAt: null },
        });
      }
    }
  })();
  return bootPromise;
}

/** 更新布局（合并局部补丁），立即实时生效并防抖保存 */
export function updateTerminalLayout(patch: Partial<TerminalLayout>): void {
  setLayoutInternal({ ...snapshot.layout, ...patch }, { persist: true });
}

export function toggleTabBarCollapsed(): void {
  updateTerminalLayout({ tabBarCollapsed: !snapshot.layout.tabBarCollapsed });
}

export function toggleStatusBarCollapsed(): void {
  updateTerminalLayout({ statusBarCollapsed: !snapshot.layout.statusBarCollapsed });
}

export function setHeaderMode(mode: TerminalHeaderMode): void {
  updateTerminalLayout({ headerMode: mode });
}

export function toggleSidebarCollapsed(): void {
  updateTerminalLayout({ sidebarCollapsed: !snapshot.layout.sidebarCollapsed });
}

/** 布局预设：一键紧凑（标签栏折叠 + 头部紧凑 + 状态栏折叠），侧栏与头部档位保持 */
export function applyCompactLayout(): void {
  updateTerminalLayout({ tabBarCollapsed: true, headerMode: "compact", statusBarCollapsed: true });
}

/** 恢复默认布局（全部展开 / 头部完整 / 侧栏展开）并保存 */
export function resetTerminalLayout(): void {
  const normalized = normalizeLayout(DEFAULT_TERMINAL_LAYOUT);
  setLayoutInternal(normalized, { persist: true });
  // 即使当前值恰好等于默认值，也立即落盘（确保服务器端被重置）
  if (!pendingPatch && saveTimer === null) {
    pendingPatch = normalized;
    saveTimer = setTimeout(() => void flushSave(), 50);
  }
}

/* ---------------- 专注模式（不持久化） ---------------- */

export function setFocusMode(on: boolean): void {
  if (snapshot.focusMode === on) return;
  emit({ ...snapshot, focusMode: on });
}

export function toggleFocusMode(): void {
  setFocusMode(!snapshot.focusMode);
}

/** 立即刷新待保存的修改（如页面隐藏 / 关闭前） */
export function flushTerminalLayoutSave(): void {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
    void flushSave();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): StoreSnapshot {
  return snapshot;
}

function getServerSnapshot(): StoreSnapshot {
  return INITIAL_SNAPSHOT;
}

/** React hook：订阅终端界面布局状态 */
export function useTerminalLayout(): StoreSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/** 非 React 环境读取当前布局 */
export function getTerminalLayout(): TerminalLayout {
  return snapshot.layout;
}
