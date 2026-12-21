"use client";

/**
 * 通用 UI 偏好持久化模块（settings.ui）
 *
 * 与 TerminalChrome（settings.terminal.layout）同样的外部状态存储 + 持久化模式：
 *  - 启动时 `ensureUiPrefsLoaded()` GET /api/settings，读取 `settings.ui`；失败回退 localStorage 缓存 `nebula:ui-prefs:v1`；本地无则 `{}`
 *  - `getUiPref(path, fallback)` 读取点分路径（如 `"lastView"`、`"hub"`、`"panelTabs.nginx"`、`"sidebar.collapsedGroups"`）
 *  - `setUiPref(path, value)` 更新内存嵌套路径，立即通知订阅者；同步写 localStorage 备份；防抖 300ms 整体 PATCH /api/settings `{ ui: fullUiObj }`
 *    （注意：后端 PATCH /api/settings 对顶层字段做一层合并，`{ui:{...}}` 会整体替换旧 `ui`，因此这里始终提交完整的 ui 对象，避免覆盖其它字段）
 *  - `subscribeUiPrefs(fn)` 订阅变更；React hook `useUiPref<T>(path, fallback)` 返回 `[value, setValue]`
 *  - `flushUiPrefsSave()` 立即落盘（页面隐藏/卸载前调用）
 *
 * 所有模块（导航 lastView、Hub 布局、侧栏筛选、各面板 Tab 等）共享同一内存源，彼此不会互相覆盖。
 */
import { useCallback, useSyncExternalStore } from "react";

export const UI_PREFS_STORAGE_KEY = "nebula:ui-prefs:v1";

export type UiPrefs = Record<string, unknown>;

interface UiPrefsSnapshot {
  version: number;
  loaded: boolean;
  ui: UiPrefs;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function readLocalCache(): UiPrefs | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(UI_PREFS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const ui = isPlainObject(parsed) && isPlainObject(parsed.ui) ? parsed.ui : parsed;
    return isPlainObject(ui) ? ui : null;
  } catch {
    return null;
  }
}

function writeLocalCache(ui: UiPrefs) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify({ ui, savedAt: Date.now() }));
  } catch {
    /* 存储不可用时忽略 */
  }
}

// 模块初始化即尝试读取本地备份，确保首次渲染（同步初始化 state）就能拿到缓存值，避免闪烁
const initialCache = readLocalCache();

let snapshot: UiPrefsSnapshot = {
  version: 0,
  loaded: false,
  ui: initialCache ? { ...initialCache } : {},
};

const listeners = new Set<() => void>();
let bootPromise: Promise<void> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let dirty = false;
/** 加载期间（服务端响应返回前）发生的本地写入：加载完成后叠加到服务端数据之上 */
const pendingWrites = new Map<string, unknown>();

function emit(nextUi: UiPrefs, extra?: Partial<Pick<UiPrefsSnapshot, "loaded">>) {
  snapshot = {
    version: snapshot.version + 1,
    loaded: extra?.loaded ?? snapshot.loaded,
    ui: nextUi,
  };
  for (const l of listeners) {
    try {
      l();
    } catch {
      /* 单个订阅者异常不影响其它订阅者 */
    }
  }
}

function parsePath(path: string): string[] {
  return path
    .split(".")
    .map((p) => p.trim())
    .filter(Boolean);
}

function getAt(ui: UiPrefs, path: string): unknown {
  const parts = parsePath(path);
  let cur: unknown = ui;
  for (const part of parts) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function setAt(ui: UiPrefs, path: string, value: unknown): UiPrefs {
  const parts = parsePath(path);
  if (parts.length === 0) {
    return isPlainObject(value) ? { ...value } : ui;
  }
  const root: UiPrefs = { ...ui };
  let cur: Record<string, unknown> = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    const next = cur[key];
    cur[key] = isPlainObject(next) ? { ...next } : {};
    cur = cur[key] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
  return root;
}

function scheduleSave() {
  if (typeof window === "undefined") return;
  dirty = true;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushUiPrefsSave();
  }, 300);
}

async function doSave(): Promise<void> {
  if (typeof window === "undefined") return;
  if (!dirty) return;
  dirty = false;
  const payload = { ui: snapshot.ui };
  try {
    const res = await fetch("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
      body: JSON.stringify(payload),
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch {
    // 保存失败：保留本地备份，标记 dirty 以便下次修改时重试
    dirty = true;
  }
}

/** 启动时调用一次（幂等）：读取服务器 settings.ui；失败回退 localStorage 缓存；本地无则 `{}` */
export function ensureUiPrefsLoaded(): Promise<void> {
  if (bootPromise) return bootPromise;
  bootPromise = (async () => {
    const cached = readLocalCache();
    if (cached && !snapshot.loaded) {
      emit({ ...cached }, { loaded: false });
    }
    let serverUi: UiPrefs | null = null;
    try {
      const res = await fetch("/api/settings", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "X-Requested-With": "XMLHttpRequest" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { settings?: Record<string, unknown> };
      const rawUi = data?.settings && typeof data.settings === "object" ? data.settings.ui : undefined;
      if (isPlainObject(rawUi)) serverUi = rawUi;
    } catch {
      serverUi = null;
    }
    let base: UiPrefs;
    let shouldSave = false;
    if (serverUi) {
      base = { ...serverUi };
    } else if (cached && Object.keys(cached).length > 0) {
      // 服务器尚未保存过 ui 但本地有缓存：沿用缓存并回写服务器
      base = { ...cached };
      shouldSave = true;
    } else {
      base = {};
    }
    for (const [path, value] of pendingWrites) {
      base = setAt(base, path, value);
      shouldSave = true;
    }
    pendingWrites.clear();
    writeLocalCache(base);
    emit(base, { loaded: true });
    if (shouldSave) scheduleSave();
  })();
  return bootPromise;
}

/** 读取 UI 偏好（点分路径）。缺失时返回 fallback。 */
export function getUiPref<T>(path: string, fallback: T): T {
  const v = getAt(snapshot.ui, path);
  return v === undefined ? fallback : (v as T);
}

/** 更新 UI 偏好（点分路径）：更新内存 + 防抖 300ms 整体 PATCH `{ui: fullUiObj}` + localStorage 备份 */
export function setUiPref(path: string, value: unknown): void {
  if (!snapshot.loaded) pendingWrites.set(path, value);
  const next = setAt(snapshot.ui, path, value);
  if (next === snapshot.ui) return;
  emit(next);
  writeLocalCache(next);
  scheduleSave();
}

/** 删除某个 UI 偏好路径（如取消固定某面板） */
export function removeUiPref(path: string): void {
  const parts = parsePath(path);
  if (parts.length === 0) return;
  const clone = JSON.parse(JSON.stringify(snapshot.ui)) as UiPrefs;
  let cur: unknown = clone;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isPlainObject(cur)) return;
    cur = cur[parts[i]];
  }
  if (!isPlainObject(cur)) return;
  if (!(parts[parts.length - 1] in cur)) return;
  delete cur[parts[parts.length - 1]];
  if (!snapshot.loaded) pendingWrites.set(path, undefined);
  emit(clone);
  writeLocalCache(clone);
  scheduleSave();
}

export function subscribeUiPrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): UiPrefsSnapshot {
  return snapshot;
}

const SERVER_SNAPSHOT: UiPrefsSnapshot = { version: 0, loaded: false, ui: {} };
function getServerSnapshot(): UiPrefsSnapshot {
  return SERVER_SNAPSHOT;
}

/** 当前完整 UI 偏好对象（只读快照） */
export function getUiPrefs(): UiPrefs {
  return snapshot.ui;
}

/** 是否已完成启动加载（服务端/本地/默认） */
export function areUiPrefsLoaded(): boolean {
  return snapshot.loaded;
}

/** 立即刷新待保存的修改（页面隐藏 / 卸载前调用） */
export function flushUiPrefsSave(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  return doSave();
}

/** 订阅整个 UI 偏好快照（React） */
export function useUiPrefsSnapshot(): UiPrefsSnapshot {
  return useSyncExternalStore(subscribeUiPrefs, getSnapshot, getServerSnapshot);
}

/** React hook：`const [value, setValue] = useUiPref<T>(path, fallback)` */
export function useUiPref<T>(path: string, fallback: T): [T, (v: T) => void] {
  const snap = useSyncExternalStore(subscribeUiPrefs, getSnapshot, getServerSnapshot);
  const value = (() => {
    const v = getAt(snap.ui, path);
    return v === undefined ? fallback : (v as T);
  })();
  const setValue = useCallback(
    (v: T) => {
      setUiPref(path, v);
    },
    [path],
  );
  return [value, setValue];
}

/** 测试辅助：重置内存状态（仅单元测试 / 调试使用） */
export function __resetUiPrefsForTest(): void {
  snapshot = { version: snapshot.version + 1, loaded: false, ui: {} };
  pendingWrites.clear();
  dirty = false;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  bootPromise = null;
  for (const l of listeners) l();
}
