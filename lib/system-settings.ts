"use client";

/**
 * 系统设置中心（settings center）公共外观配置：面板别名 / 主题 / 颜色主题 / Logo / 网站图标 / 侧边栏配色。
 *
 * - 启动最早阶段 `ensureSystemPublicLoaded()` 读取 localStorage 缓存并立即应用到 DOM（避免闪烁），
 *   然后请求 `GET /api/settings/center/public`（免登录）刷新并回写缓存。
 * - `applySystemAppearance()` 将配置写入 <html> 的 data-theme / data-accent / data-sidebar-* 与 CSS 变量
 *   (--accent / --accent-2 / --nebula-sidebar-bg)，并替换 <link rel="icon"> 与 document.title。
 * - 设置中心保存后调用 `setSystemPublicSettings()` 立即生效；`useSystemPublicSettings()` 订阅变更。
 */
import { useSyncExternalStore } from "react";

export interface PublicSystemSettings {
  general: {
    alias: string;
    menuTitle: string;
    loginLocationHint: boolean;
    developerMode: boolean;
    safeEntry: string;
  };
  ui: {
    theme: "auto" | "light" | "dark" | string;
    accent: string;
    accentCustom: string;
    logo: string;
    favicon: string;
    sidebarEnabled: boolean;
    sidebarScheme: string;
    sidebarCustom: string;
  };
}

export const PUBLIC_SETTINGS_STORAGE_KEY = "nebula:system-settings:public:v1";

export const DEFAULT_PUBLIC_SYSTEM_SETTINGS: PublicSystemSettings = {
  general: { alias: "", menuTitle: "", loginLocationHint: true, developerMode: false, safeEntry: "" },
  ui: {
    theme: "dark",
    accent: "cyan",
    accentCustom: "#22d3ee",
    logo: "",
    favicon: "",
    sidebarEnabled: false,
    sidebarScheme: "slate",
    sidebarCustom: "#0f172a",
  },
};

/** 颜色主题预设（与后端校验一致） */
export const ACCENT_PRESETS: { id: string; label: string; color: string; color2: string }[] = [
  { id: "cyan", label: "星云青", color: "#22d3ee", color2: "#818cf8" },
  { id: "purple", label: "极光紫", color: "#a78bfa", color2: "#f472b6" },
  { id: "emerald", label: "翡翠绿", color: "#34d399", color2: "#22d3ee" },
  { id: "pink", label: "樱花粉", color: "#f472b6", color2: "#c084fc" },
  { id: "sky", label: "天空蓝", color: "#60a5fa", color2: "#38bdf8" },
  { id: "amber", label: "琥珀橙", color: "#fbbf24", color2: "#fb923c" },
];

/** 侧边栏配色方案预设 */
export const SIDEBAR_PRESETS: { id: string; label: string; color: string; light?: boolean }[] = [
  { id: "slate", label: "深灰蓝", color: "#0f172a" },
  { id: "white", label: "纯白色", color: "#f8fafc", light: true },
  { id: "emerald", label: "宝塔绿", color: "#064e3b" },
  { id: "cyan", label: "蔚蓝", color: "#164e63" },
  { id: "forest", label: "森林绿", color: "#14532d" },
  { id: "pink", label: "樱花粉", color: "#831843" },
  { id: "sky", label: "天空蓝", color: "#1e3a8a" },
  { id: "purple", label: "紫罗兰", color: "#3b0764" },
];

function isObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function normalizePublicSettings(raw: unknown): PublicSystemSettings {
  const base: PublicSystemSettings = JSON.parse(JSON.stringify(DEFAULT_PUBLIC_SYSTEM_SETTINGS));
  if (!isObj(raw)) return base;
  const g = isObj(raw.general) ? raw.general : {};
  const u = isObj(raw.ui) ? raw.ui : {};
  base.general = {
    alias: typeof g.alias === "string" ? g.alias : "",
    menuTitle: typeof g.menuTitle === "string" ? g.menuTitle : "",
    loginLocationHint: typeof g.loginLocationHint === "boolean" ? g.loginLocationHint : true,
    developerMode: typeof g.developerMode === "boolean" ? g.developerMode : false,
    safeEntry: typeof g.safeEntry === "string" ? g.safeEntry : "",
  };
  base.ui = {
    theme: typeof u.theme === "string" ? u.theme : "dark",
    accent: typeof u.accent === "string" ? u.accent : "cyan",
    accentCustom: typeof u.accentCustom === "string" ? u.accentCustom : "#22d3ee",
    logo: typeof u.logo === "string" ? u.logo : "",
    favicon: typeof u.favicon === "string" ? u.favicon : "",
    sidebarEnabled: typeof u.sidebarEnabled === "boolean" ? u.sidebarEnabled : false,
    sidebarScheme: typeof u.sidebarScheme === "string" ? u.sidebarScheme : "slate",
    sidebarCustom: typeof u.sidebarCustom === "string" ? u.sidebarCustom : "#0f172a",
  };
  return base;
}

export function resolveAccentColors(ui: PublicSystemSettings["ui"]): { accent: string; accent2: string } {
  if (ui.accent === "custom" && /^#[0-9a-fA-F]{6}$/.test(ui.accentCustom)) {
    return { accent: ui.accentCustom, accent2: shiftColor(ui.accentCustom, 42) };
  }
  const preset = ACCENT_PRESETS.find((p) => p.id === ui.accent) || ACCENT_PRESETS[0];
  return { accent: preset.color, accent2: preset.color2 };
}

function shiftColor(hex: string, deg: number): string {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (!m) return "#818cf8";
  const n = parseInt(m[1], 16);
  let r = (n >> 16) & 255;
  let g = (n >> 8) & 255;
  let b = n & 255;
  // simple RGB rotate approximation
  const t = deg / 360;
  [r, g, b] = [b, r, g].map((v, i) => Math.max(0, Math.min(255, Math.round(v * 0.7 + [r, g, b][(i + 1) % 3] * 0.3)))) as [number, number, number];
  void t;
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

export function resolveSidebarColor(ui: PublicSystemSettings["ui"]): { color: string; light: boolean } {
  if (!ui.sidebarEnabled) return { color: "", light: false };
  if (ui.sidebarScheme === "custom" && /^#[0-9a-fA-F]{6}$/.test(ui.sidebarCustom)) {
    return { color: ui.sidebarCustom, light: isLightColor(ui.sidebarCustom) };
  }
  const preset = SIDEBAR_PRESETS.find((p) => p.id === ui.sidebarScheme) || SIDEBAR_PRESETS[0];
  return { color: preset.color, light: Boolean(preset.light) || isLightColor(preset.color) };
}

function isLightColor(hex: string): boolean {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return (r * 299 + g * 587 + b * 114) / 1000 > 170;
}

function hexToRgb(hex: string): string {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (!m) return "34, 211, 238";
  const n = parseInt(m[1], 16);
  return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
}

function faviconMime(dataUrl: string): string {
  const m = /^data:([^;,]+)[;,]/.exec(dataUrl);
  return m ? m[1] : "image/png";
}

/** 将当前公共外观配置应用到 DOM（主题 / 强调色 / 侧边栏 / favicon / 标题）。 */
export function applySystemAppearance(s: PublicSystemSettings) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const ui = s.ui;
  // Theme
  const systemLight = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: light)").matches;
  const resolvedTheme = ui.theme === "auto" ? (systemLight ? "light" : "dark") : ui.theme === "light" ? "light" : "dark";
  root.setAttribute("data-theme", resolvedTheme);
  root.setAttribute("data-theme-pref", ui.theme || "dark");
  root.setAttribute("data-accent", ui.accent || "cyan");
  if (resolvedTheme === "light") {
    root.classList.remove("dark");
    root.style.colorScheme = "light";
  } else {
    root.classList.add("dark");
    root.style.colorScheme = "dark";
  }
  // Accent colors
  const { accent, accent2 } = resolveAccentColors(ui);
  root.style.setProperty("--accent", accent);
  root.style.setProperty("--accent-2", accent2);
  root.style.setProperty("--accent-rgb", hexToRgb(accent));
  root.style.setProperty("--primary", accent);
  root.style.setProperty("--ring", accent);
  // Sidebar
  const sb = resolveSidebarColor(ui);
  root.setAttribute("data-sidebar-enabled", ui.sidebarEnabled ? "true" : "false");
  root.setAttribute("data-sidebar-scheme", ui.sidebarEnabled ? ui.sidebarScheme : "");
  root.setAttribute("data-sidebar-light", sb.light ? "true" : "false");
  if (sb.color) {
    root.style.setProperty("--nebula-sidebar-bg", sb.color);
    root.style.setProperty("--nebula-sidebar-fg", sb.light ? "#0f172a" : "#e2e8f0");
  } else {
    root.style.removeProperty("--nebula-sidebar-bg");
    root.style.removeProperty("--nebula-sidebar-fg");
  }
  // Favicon
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.appendChild(link);
  }
  if (ui.favicon) {
    link.setAttribute("type", faviconMime(ui.favicon));
    link.setAttribute("href", ui.favicon);
  } else {
    link.setAttribute("type", "image/svg+xml");
    link.setAttribute("href", "/icon.svg");
  }
  // Document title
  const alias = s.general.alias.trim();
  document.title = alias ? `${alias} · 管理面板` : "NEBULA Console · 星云终端管理控制台";
}

/* ---------------- store ---------------- */

interface Snapshot {
  version: number;
  loaded: boolean;
  settings: PublicSystemSettings;
}

function readCache(): PublicSystemSettings | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(PUBLIC_SETTINGS_STORAGE_KEY);
    if (!raw) return null;
    return normalizePublicSettings(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeCache(s: PublicSystemSettings) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PUBLIC_SETTINGS_STORAGE_KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}

const cached = readCache();
let snapshot: Snapshot = {
  version: 0,
  loaded: false,
  settings: cached ? normalizePublicSettings(cached) : JSON.parse(JSON.stringify(DEFAULT_PUBLIC_SYSTEM_SETTINGS)),
};
if (cached && typeof document !== "undefined") applySystemAppearance(snapshot.settings);

const listeners = new Set<() => void>();
let bootPromise: Promise<void> | null = null;

function emit(settings: PublicSystemSettings, loaded: boolean) {
  snapshot = { version: snapshot.version + 1, loaded, settings };
  applySystemAppearance(settings);
  for (const l of listeners) {
    try {
      l();
    } catch {
      /* ignore */
    }
  }
}

export function ensureSystemPublicLoaded(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  if (bootPromise) return bootPromise;
  bootPromise = (async () => {
    try {
      const res = await fetch("/api/settings/center/public", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "X-Requested-With": "XMLHttpRequest" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { settings?: unknown };
      const next = normalizePublicSettings(data?.settings);
      writeCache(next);
      emit(next, true);
    } catch {
      emit(snapshot.settings, true);
    }
  })();
  // React to OS theme changes in auto mode.
  try {
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    mq.addEventListener?.("change", () => {
      if (snapshot.settings.ui.theme === "auto") applySystemAppearance(snapshot.settings);
    });
  } catch {
    /* ignore */
  }
  return bootPromise;
}

/** 设置中心保存后立即更新内存 + localStorage + DOM。 */
export function setSystemPublicSettings(next: PublicSystemSettings) {
  const normalized = normalizePublicSettings(next);
  writeCache(normalized);
  emit(normalized, true);
}

export function getSystemPublicSettings(): PublicSystemSettings {
  return snapshot.settings;
}

export function useSystemPublicSettings(): PublicSystemSettings {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => snapshot.settings,
    () => DEFAULT_PUBLIC_SYSTEM_SETTINGS,
  );
}

export function systemAliasOrDefault(): string {
  const a = snapshot.settings.general.alias.trim();
  return a || "NEBULA Console";
}
