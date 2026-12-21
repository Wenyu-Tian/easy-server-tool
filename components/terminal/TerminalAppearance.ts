"use client";

/**
 * 终端外观设置（字体 / 字号 / 行高 / 光标 / 配色主题 / 自定义颜色 / 回滚行数）
 *
 * 纯前端共享模块：
 *  - 类型、默认值、主题预设（完整 xterm ITheme）、字体预设
 *  - normalize / resolve 辅助函数
 *  - 极简外部状态存储（useSyncExternalStore），供 TerminalPane（所有标签实时生效）、
 *    TerminalSettingsPanel 与 ConsoleShell 共享
 *  - 持久化：启动时 GET /api/settings；修改时防抖 PATCH /api/settings，并同步写入 localStorage 备份
 */
import { useSyncExternalStore } from "react";
import type { ITheme } from "@xterm/xterm";
import { toast } from "sonner";
import type { ThemeContribution } from "@/components/plugins/types";

/* ---------------- 类型 ---------------- */

export type TerminalThemeId =
  | "nebula"
  | "matrix"
  | "dracula"
  | "one-dark"
  | "solarized-dark"
  | "tokyo-night"
  | "gruvbox-dark"
  | "light"
  | "custom";

export type TerminalCursorStyle = "block" | "underline" | "bar";

export type TerminalFontWeight =
  | "normal"
  | "bold"
  | "100"
  | "200"
  | "300"
  | "400"
  | "500"
  | "600"
  | "700"
  | "800"
  | "900";

export interface TerminalCustomColors {
  background: string;
  foreground: string;
  cursor: string;
  selection: string;
}

export interface TerminalAppearance {
  theme: TerminalThemeId;
  /** 字体预置 id（见 TERMINAL_FONT_PRESETS）；"custom" 表示使用 customFontFamily */
  fontFamily: string;
  /** 自定义字体栈（fontFamily === "custom" 时生效） */
  customFontFamily: string;
  fontSize: number;
  lineHeight: number;
  fontWeight: TerminalFontWeight;
  letterSpacing: number;
  cursorStyle: TerminalCursorStyle;
  cursorBlink: boolean;
  scrollback: number;
  customColors: TerminalCustomColors;
}

/** 完整配色（所有字段必填，可直接作为 xterm ITheme 使用与预览渲染） */
export interface TerminalThemePalette extends ITheme {
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent: string;
  selectionBackground: string;
  selectionForeground: string;
  selectionInactiveBackground: string;
  scrollbarSliderBackground: string;
  scrollbarSliderHoverBackground: string;
  scrollbarSliderActiveBackground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

/* ---------------- 主题预设 ---------------- */

export interface TerminalThemePreset {
  id: Exclude<TerminalThemeId, "custom">;
  name: string;
  description: string;
  /** 是否为浅色终端（用于容器描边 / 预览卡片文字对比度） */
  light?: boolean;
  theme: TerminalThemePalette;
}

function withScrollbar(base: TerminalThemePalette, rgb: string, idle = 0.22, hover = 0.4, active = 0.55): TerminalThemePalette {
  return {
    ...base,
    scrollbarSliderBackground: `rgba(${rgb}, ${idle})`,
    scrollbarSliderHoverBackground: `rgba(${rgb}, ${hover})`,
    scrollbarSliderActiveBackground: `rgba(${rgb}, ${active})`,
  };
}

const NEBULA_THEME: TerminalThemePalette = {
  background: "#050914",
  foreground: "#dbe7f7",
  cursor: "#22d3ee",
  cursorAccent: "#050914",
  selectionBackground: "rgba(34, 211, 238, 0.28)",
  selectionForeground: "#f0fdff",
  selectionInactiveBackground: "rgba(34, 211, 238, 0.16)",
  scrollbarSliderBackground: "rgba(34, 211, 238, 0.22)",
  scrollbarSliderHoverBackground: "rgba(34, 211, 238, 0.4)",
  scrollbarSliderActiveBackground: "rgba(34, 211, 238, 0.55)",
  black: "#1b2236",
  red: "#fb7185",
  green: "#34d399",
  yellow: "#fbbf24",
  blue: "#60a5fa",
  magenta: "#c084fc",
  cyan: "#22d3ee",
  white: "#d7e2f2",
  brightBlack: "#5b6b8c",
  brightRed: "#fda4af",
  brightGreen: "#6ee7b7",
  brightYellow: "#fde68a",
  brightBlue: "#93c5fd",
  brightMagenta: "#d8b4fe",
  brightCyan: "#67e8f9",
  brightWhite: "#f4f8ff",
};

const MATRIX_THEME: TerminalThemePalette = withScrollbar(
  {
    background: "#020a04",
    foreground: "#9dffb0",
    cursor: "#00ff41",
    cursorAccent: "#020a04",
    selectionBackground: "rgba(0, 255, 65, 0.28)",
    selectionForeground: "#eaffef",
    selectionInactiveBackground: "rgba(0, 255, 65, 0.14)",
    scrollbarSliderBackground: "",
    scrollbarSliderHoverBackground: "",
    scrollbarSliderActiveBackground: "",
    black: "#0a2410",
    red: "#25c85a",
    green: "#00ff41",
    yellow: "#9dff5c",
    blue: "#2fbf71",
    magenta: "#4dff88",
    cyan: "#39ff9a",
    white: "#c8ffd4",
    brightBlack: "#2f6b3c",
    brightRed: "#64ff8a",
    brightGreen: "#5cff7a",
    brightYellow: "#c8ff7a",
    brightBlue: "#64ffb0",
    brightMagenta: "#8dffb0",
    brightCyan: "#8dffc8",
    brightWhite: "#eaffef",
  },
  "0, 255, 65",
);

const DRACULA_THEME: TerminalThemePalette = withScrollbar(
  {
    background: "#282a36",
    foreground: "#f8f8f2",
    cursor: "#f8f8f2",
    cursorAccent: "#282a36",
    selectionBackground: "rgba(68, 71, 90, 0.95)",
    selectionForeground: "#f8f8f2",
    selectionInactiveBackground: "rgba(68, 71, 90, 0.55)",
    scrollbarSliderBackground: "",
    scrollbarSliderHoverBackground: "",
    scrollbarSliderActiveBackground: "",
    black: "#21222c",
    red: "#ff5555",
    green: "#50fa7b",
    yellow: "#f1fa8c",
    blue: "#bd93f9",
    magenta: "#ff79c6",
    cyan: "#8be9fd",
    white: "#f8f8f2",
    brightBlack: "#6272a4",
    brightRed: "#ff6e6e",
    brightGreen: "#69ff94",
    brightYellow: "#ffffa5",
    brightBlue: "#d6acff",
    brightMagenta: "#ff92df",
    brightCyan: "#a4ffff",
    brightWhite: "#ffffff",
  },
  "189, 147, 249",
);

const ONE_DARK_THEME: TerminalThemePalette = withScrollbar(
  {
    background: "#282c34",
    foreground: "#abb2bf",
    cursor: "#61afef",
    cursorAccent: "#282c34",
    selectionBackground: "rgba(97, 175, 239, 0.32)",
    selectionForeground: "#e6ecf5",
    selectionInactiveBackground: "rgba(97, 175, 239, 0.18)",
    scrollbarSliderBackground: "",
    scrollbarSliderHoverBackground: "",
    scrollbarSliderActiveBackground: "",
    black: "#1e2127",
    red: "#e06c75",
    green: "#98c379",
    yellow: "#d19a66",
    blue: "#61afef",
    magenta: "#c678dd",
    cyan: "#56b6c2",
    white: "#abb2bf",
    brightBlack: "#5c6370",
    brightRed: "#e06c75",
    brightGreen: "#98c379",
    brightYellow: "#e5c07b",
    brightBlue: "#61afef",
    brightMagenta: "#c678dd",
    brightCyan: "#56b6c2",
    brightWhite: "#ffffff",
  },
  "97, 175, 239",
);

const SOLARIZED_DARK_THEME: TerminalThemePalette = withScrollbar(
  {
    background: "#002b36",
    foreground: "#839496",
    cursor: "#93a1a1",
    cursorAccent: "#002b36",
    selectionBackground: "rgba(147, 161, 161, 0.28)",
    selectionForeground: "#fdf6e3",
    selectionInactiveBackground: "rgba(147, 161, 161, 0.15)",
    scrollbarSliderBackground: "",
    scrollbarSliderHoverBackground: "",
    scrollbarSliderActiveBackground: "",
    black: "#073642",
    red: "#dc322f",
    green: "#859900",
    yellow: "#b58900",
    blue: "#268bd2",
    magenta: "#d33682",
    cyan: "#2aa198",
    white: "#eee8d5",
    brightBlack: "#586e75",
    brightRed: "#cb4b16",
    brightGreen: "#586e75",
    brightYellow: "#657b83",
    brightBlue: "#839496",
    brightMagenta: "#6c71c4",
    brightCyan: "#93a1a1",
    brightWhite: "#fdf6e3",
  },
  "147, 161, 161",
);

const TOKYO_NIGHT_THEME: TerminalThemePalette = withScrollbar(
  {
    background: "#1a1b26",
    foreground: "#c0caf5",
    cursor: "#c0caf5",
    cursorAccent: "#1a1b26",
    selectionBackground: "rgba(51, 70, 124, 0.85)",
    selectionForeground: "#c0caf5",
    selectionInactiveBackground: "rgba(51, 70, 124, 0.5)",
    scrollbarSliderBackground: "",
    scrollbarSliderHoverBackground: "",
    scrollbarSliderActiveBackground: "",
    black: "#15161e",
    red: "#f7768e",
    green: "#9ece6a",
    yellow: "#e0af68",
    blue: "#7aa2f7",
    magenta: "#bb9af7",
    cyan: "#7dcfff",
    white: "#a9b1d6",
    brightBlack: "#414868",
    brightRed: "#f7768e",
    brightGreen: "#9ece6a",
    brightYellow: "#e0af68",
    brightBlue: "#7aa2f7",
    brightMagenta: "#bb9af7",
    brightCyan: "#7dcfff",
    brightWhite: "#c0caf5",
  },
  "122, 162, 247",
);

const GRUVBOX_DARK_THEME: TerminalThemePalette = withScrollbar(
  {
    background: "#282828",
    foreground: "#ebdbb2",
    cursor: "#fe8019",
    cursorAccent: "#282828",
    selectionBackground: "rgba(102, 92, 84, 0.85)",
    selectionForeground: "#fbf1c7",
    selectionInactiveBackground: "rgba(102, 92, 84, 0.5)",
    scrollbarSliderBackground: "",
    scrollbarSliderHoverBackground: "",
    scrollbarSliderActiveBackground: "",
    black: "#282828",
    red: "#cc241d",
    green: "#98971a",
    yellow: "#d79921",
    blue: "#458588",
    magenta: "#b16286",
    cyan: "#689d6a",
    white: "#a89984",
    brightBlack: "#928374",
    brightRed: "#fb4934",
    brightGreen: "#b8bb26",
    brightYellow: "#fabd2f",
    brightBlue: "#83a598",
    brightMagenta: "#d3869b",
    brightCyan: "#8ec07c",
    brightWhite: "#ebdbb2",
  },
  "235, 219, 178",
);

const LIGHT_THEME: TerminalThemePalette = withScrollbar(
  {
    background: "#f7f8fa",
    foreground: "#1f2937",
    cursor: "#0e7490",
    cursorAccent: "#f7f8fa",
    selectionBackground: "rgba(14, 116, 144, 0.22)",
    selectionForeground: "#0b1220",
    selectionInactiveBackground: "rgba(14, 116, 144, 0.12)",
    scrollbarSliderBackground: "",
    scrollbarSliderHoverBackground: "",
    scrollbarSliderActiveBackground: "",
    black: "#0f172a",
    red: "#dc2626",
    green: "#15803d",
    yellow: "#a16207",
    blue: "#1d4ed8",
    magenta: "#9333ea",
    cyan: "#0e7490",
    white: "#94a3b8",
    brightBlack: "#64748b",
    brightRed: "#ef4444",
    brightGreen: "#16a34a",
    brightYellow: "#ca8a04",
    brightBlue: "#2563eb",
    brightMagenta: "#a855f7",
    brightCyan: "#0891b2",
    brightWhite: "#e2e8f0",
  },
  "71, 85, 105",
);

export const TERMINAL_THEME_PRESETS: TerminalThemePreset[] = [
  { id: "nebula", name: "星云 Nebula", description: "默认青色霓虹暗色主题", theme: NEBULA_THEME },
  { id: "matrix", name: "矩阵 Matrix", description: "荧光绿黑客终端", theme: MATRIX_THEME },
  { id: "dracula", name: "Dracula", description: "经典高对比紫调暗色", theme: DRACULA_THEME },
  { id: "one-dark", name: "One Dark", description: "Atom 经典暗色配色", theme: ONE_DARK_THEME },
  { id: "solarized-dark", name: "Solarized Dark", description: "护眼低对比暗青", theme: SOLARIZED_DARK_THEME },
  { id: "tokyo-night", name: "Tokyo Night", description: "都市夜色蓝紫", theme: TOKYO_NIGHT_THEME },
  { id: "gruvbox-dark", name: "Gruvbox Dark", description: "复古暖色调暗色", theme: GRUVBOX_DARK_THEME },
  { id: "light", name: "太阳光 Light", description: "浅色明亮终端", light: true, theme: LIGHT_THEME },
];

export const DEFAULT_THEME_ID: Exclude<TerminalThemeId, "custom"> = "nebula";

/* ---------------- 插件贡献的终端主题（来自 GET /api/plugins/contributions） ---------------- */

export interface PluginTerminalThemePreset extends TerminalThemePreset {
  pluginId: string;
}

const PLUGIN_THEME_KEYS: (keyof TerminalThemePalette)[] = [
  "background", "foreground", "cursor", "cursorAccent", "selectionBackground", "selectionForeground", "selectionInactiveBackground",
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
];

let pluginThemePresets: PluginTerminalThemePreset[] = [];
const pluginThemeListeners = new Set<() => void>();
let pluginThemesPromise: Promise<void> | null = null;
let pluginThemesSignature = "";

function emitPluginThemes() {
  for (const l of pluginThemeListeners) l();
}

/** 将插件贡献的主题调色板（可能只含部分键）补全为完整 xterm 主题。 */
function buildPluginThemePalette(palette: Record<string, string>, fallback: TerminalThemePalette): TerminalThemePalette {
  const merged: TerminalThemePalette = { ...fallback, ...withScrollbar(fallback, "148, 178, 255") };
  for (const key of PLUGIN_THEME_KEYS) {
    const raw = palette[key];
    if (typeof raw !== "string" || !raw.trim()) continue;
    const v = raw.trim();
    // 十六进制颜色规范化为小写 #rrggbb；rgba()/rgb() 原样保留。
    if (v.startsWith("#")) {
      if (/^#[0-9a-fA-F]{3}$/.test(v)) {
        (merged as unknown as Record<string, string>)[key] = `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`.toLowerCase();
      } else if (/^#[0-9a-fA-F]{6}$/.test(v)) {
        (merged as unknown as Record<string, string>)[key] = v.toLowerCase();
      }
    } else if (/^rgba?\(\s*[0-9.,%\s]+\)$/i.test(v)) {
      (merged as unknown as Record<string, string>)[key] = v;
    }
  }
  // xterm ITheme 的可选扩展字段：根据插件提供或沿用回退值
  if (!palette.selectionForeground) merged.selectionForeground = palette.foreground ? normalizeHex(palette.foreground, fallback.foreground) : fallback.selectionForeground;
  if (!palette.selectionInactiveBackground) merged.selectionInactiveBackground = palette.selectionBackground || fallback.selectionInactiveBackground;
  return merged;
}

/** 从插件 contributions 注册主题（内置主题 id 优先，插件主题不与内置冲突）。 */
export function setPluginTerminalThemes(themes: ThemeContribution[]): void {
  const builtinIds = new Set(TERMINAL_THEME_PRESETS.map((p) => p.id as string));
  const next: PluginTerminalThemePreset[] = [];
  const seen = new Set<string>();
  for (const t of themes || []) {
    if (!t || typeof t.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(t.id)) continue;
    if (builtinIds.has(t.id) || t.id === "custom" || seen.has(t.id)) continue;
    seen.add(t.id);
    const base = t.light ? LIGHT_THEME : NEBULA_THEME;
    const theme = buildPluginThemePalette(t.palette || {}, base);
    next.push({
      id: t.id as Exclude<TerminalThemeId, "custom">,
      name: t.label || t.id,
      description: `插件 ${t.pluginId} 提供的终端主题`,
      light: Boolean(t.light) || isLightColor(theme.background),
      theme,
      pluginId: t.pluginId,
    });
  }
  const sig = JSON.stringify(next.map((p) => [p.id, p.pluginId, p.name, p.theme.background]));
  if (sig === pluginThemesSignature) return;
  pluginThemesSignature = sig;
  pluginThemePresets = next;
  emitPluginThemes();
  // 若当前选中的插件主题已被禁用/卸载，回退到默认主题
  const cur = snapshot.appearance.theme;
  if (cur !== "custom" && !(TERMINAL_THEME_PRESETS as { id: string }[]).some((p) => p.id === cur) && !next.some((p) => p.id === cur)) {
    updateTerminalAppearance({ theme: DEFAULT_THEME_ID });
  }
}

/** 当前所有插件贡献的终端主题。 */
export function getPluginTerminalThemes(): PluginTerminalThemePreset[] {
  return pluginThemePresets;
}

/** 全部主题预设：内置主题 + 插件贡献主题。 */
export function getAllThemePresets(): (TerminalThemePreset | PluginTerminalThemePreset)[] {
  return [...TERMINAL_THEME_PRESETS, ...pluginThemePresets];
}

/** 按 id 查找主题名称（找不到时回退到 id）。 */
export function getThemePresetName(id: string): string {
  const preset = getAllThemePresets().find((p) => p.id === id);
  return preset ? preset.name : id;
}

function subscribePluginThemes(listener: () => void): () => void {
  pluginThemeListeners.add(listener);
  return () => {
    pluginThemeListeners.delete(listener);
  };
}

/** React hook：订阅插件终端主题列表。 */
export function usePluginThemePresets(): PluginTerminalThemePreset[] {
  return useSyncExternalStore(subscribePluginThemes, getPluginTerminalThemes, () => []);
}

/** 从 GET /api/plugins/contributions 拉取已启用插件的主题（幂等；监听插件变更事件自动刷新）。 */
export function ensurePluginThemesLoaded(force = false): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  if (pluginThemesPromise && !force) return pluginThemesPromise;
  pluginThemesPromise = (async () => {
    try {
      const res = await fetch("/api/plugins/contributions", { method: "GET", cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as { themes?: ThemeContribution[] };
      setPluginTerminalThemes(Array.isArray(data.themes) ? data.themes : []);
    } catch {
      /* 插件接口不可用时静默忽略：内置主题照常工作 */
    }
  })();
  return pluginThemesPromise;
}

if (typeof window !== "undefined") {
  window.addEventListener("nebula:plugins-changed", () => {
    pluginThemesPromise = null;
    void ensurePluginThemesLoaded(true);
  });
}

export function getThemePreset(id: TerminalThemeId): TerminalThemePalette {
  if (id === "custom") return NEBULA_THEME;
  const preset = getAllThemePresets().find((p) => p.id === id);
  return preset ? preset.theme : NEBULA_THEME;
}

/* ---------------- 字体预设 ---------------- */

export interface TerminalFontPreset {
  id: string;
  label: string;
  /** 主字体族名称（用于输入框/下拉显示） */
  family: string;
  /** xterm fontFamily 完整值（含回退栈）；custom 由用户输入决定 */
  stack?: string;
  /** 是否为内置（@fontsource 打包）字体 */
  bundled?: boolean;
  hint: string;
}

/** 终端通用回退栈（中文等宽 + 系统等宽） */
export const TERMINAL_FONT_FALLBACK = 'ui-monospace, "SFMono-Regular", Menlo, Consolas, "Noto Sans Mono CJK SC", "WenQuanYi Zen Hei Mono", "DejaVu Sans Mono", monospace';

export const TERMINAL_FONT_PRESETS: TerminalFontPreset[] = [
  {
    id: "jetbrains-mono",
    label: "JetBrains Mono（默认）",
    family: "JetBrains Mono Variable",
    stack: `"JetBrains Mono Variable", "Geist Mono Variable", ${TERMINAL_FONT_FALLBACK}`,
    bundled: true,
    hint: "内置字体，连字与清晰度俱佳",
  },
  {
    id: "geist-mono",
    label: "Geist Mono",
    family: "Geist Mono Variable",
    stack: `"Geist Mono Variable", "JetBrains Mono Variable", ${TERMINAL_FONT_FALLBACK}`,
    bundled: true,
    hint: "内置字体，Vercel 现代等宽风格",
  },
  {
    id: "fira-code",
    label: "Fira Code",
    family: "Fira Code",
    stack: `"Fira Code", "JetBrains Mono Variable", ${TERMINAL_FONT_FALLBACK}`,
    hint: "本机未安装时自动回退等宽字体",
  },
  {
    id: "cascadia-code",
    label: "Cascadia Code",
    family: "Cascadia Code",
    stack: `"Cascadia Code", "Cascadia Mono", "JetBrains Mono Variable", ${TERMINAL_FONT_FALLBACK}`,
    hint: "本机未安装时自动回退等宽字体",
  },
  {
    id: "consolas",
    label: "Consolas",
    family: "Consolas",
    stack: `Consolas, "JetBrains Mono Variable", ${TERMINAL_FONT_FALLBACK}`,
    hint: "Windows 常见等宽字体；未安装时自动回退",
  },
  {
    id: "menlo",
    label: "Menlo",
    family: "Menlo",
    stack: `Menlo, "JetBrains Mono Variable", ${TERMINAL_FONT_FALLBACK}`,
    hint: "macOS 常见等宽字体；未安装时自动回退",
  },
  {
    id: "system-mono",
    label: "系统等宽",
    family: "system-ui monospace",
    stack: TERMINAL_FONT_FALLBACK,
    hint: "使用操作系统默认等宽字体",
  },
  {
    id: "custom",
    label: "自定义字体栈…",
    family: "",
    hint: "填写字体名或完整 CSS font-family 栈",
  },
];

export function getFontPreset(id: string): TerminalFontPreset {
  return TERMINAL_FONT_PRESETS.find((f) => f.id === id) || TERMINAL_FONT_PRESETS[0];
}

/** 计算最终传给 xterm 的 fontFamily */
export function resolveFontFamily(appearance: Pick<TerminalAppearance, "fontFamily" | "customFontFamily">): string {
  if (appearance.fontFamily === "custom") {
    const custom = (appearance.customFontFamily || "").trim();
    if (!custom) return getFontPreset("jetbrains-mono").stack!;
    // 用户可能输入 "Fira Code" 或完整栈；未含引号/逗号时自动加引号并追加回退栈
    if (/[,"']/.test(custom)) {
      return /monospace\s*$/.test(custom) ? custom : `${custom}, ${TERMINAL_FONT_FALLBACK}`;
    }
    return `"${custom.replace(/"/g, "")}", ${TERMINAL_FONT_FALLBACK}`;
  }
  const preset = getFontPreset(appearance.fontFamily);
  return preset.stack || getFontPreset("jetbrains-mono").stack!;
}

/* ---------------- 默认值 ---------------- */

export const DEFAULT_TERMINAL_APPEARANCE: TerminalAppearance = {
  theme: "nebula",
  fontFamily: "jetbrains-mono",
  customFontFamily: "",
  fontSize: 14,
  lineHeight: 1.25,
  fontWeight: "normal",
  letterSpacing: 0,
  cursorStyle: "bar",
  cursorBlink: true,
  scrollback: 5000,
  customColors: {
    background: NEBULA_THEME.background,
    foreground: NEBULA_THEME.foreground,
    cursor: NEBULA_THEME.cursor,
    selection: "#22d3ee",
  },
};

export const FONT_SIZE_MIN = 12;
export const FONT_SIZE_MAX = 28;
export const LINE_HEIGHT_MIN = 1;
export const LINE_HEIGHT_MAX = 1.6;
export const LINE_HEIGHT_STEP = 0.05;
export const LETTER_SPACING_MIN = 0;
export const LETTER_SPACING_MAX = 2;
export const SCROLLBACK_MIN = 1000;
export const SCROLLBACK_MAX = 20000;
export const SCROLLBACK_STEP = 500;

/* ---------------- 规范化 ---------------- */

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function normalizeHex(input: unknown, fallback: string): string {
  if (typeof input !== "string") return fallback;
  let s = input.trim().toLowerCase();
  if (!s.startsWith("#")) s = `#${s}`;
  if (/^#[0-9a-f]{3}$/.test(s)) s = `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  return fallback;
}

export function normalizeAppearance(raw: unknown): TerminalAppearance {
  const d = DEFAULT_TERMINAL_APPEARANCE;
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const themeIds: string[] = [...getAllThemePresets().map((p) => p.id as string), "custom"];
  const theme = typeof obj.theme === "string" && themeIds.includes(obj.theme) ? (obj.theme as TerminalThemeId) : d.theme;
  const fontIds = TERMINAL_FONT_PRESETS.map((f) => f.id);
  const fontFamily = typeof obj.fontFamily === "string" && fontIds.includes(obj.fontFamily) ? obj.fontFamily : d.fontFamily;
  const customFontFamily = typeof obj.customFontFamily === "string" ? obj.customFontFamily.slice(0, 200) : d.customFontFamily;
  const fontSize = clamp(Number(obj.fontSize), FONT_SIZE_MIN, FONT_SIZE_MAX);
  const lineHeight = Math.round(clamp(Number(obj.lineHeight), LINE_HEIGHT_MIN, LINE_HEIGHT_MAX) * 100) / 100;
  const fontWeightVals: string[] = ["normal", "bold", "100", "200", "300", "400", "500", "600", "700", "800", "900"];
  const rawWeight = obj.fontWeight === 400 ? "normal" : obj.fontWeight === 700 ? "bold" : obj.fontWeight;
  const fontWeight: TerminalFontWeight =
    typeof rawWeight === "string" && fontWeightVals.includes(rawWeight)
      ? (rawWeight as TerminalFontWeight)
      : typeof rawWeight === "number" && fontWeightVals.includes(String(rawWeight))
        ? (String(rawWeight) as TerminalFontWeight)
        : d.fontWeight;
  const letterSpacing = Math.round(clamp(Number(obj.letterSpacing ?? 0), LETTER_SPACING_MIN, LETTER_SPACING_MAX) * 10) / 10;
  const cursorStyle: TerminalCursorStyle = obj.cursorStyle === "block" || obj.cursorStyle === "underline" || obj.cursorStyle === "bar" ? obj.cursorStyle : d.cursorStyle;
  const cursorBlink = typeof obj.cursorBlink === "boolean" ? obj.cursorBlink : d.cursorBlink;
  const scrollback = Math.round(clamp(Number(obj.scrollback ?? d.scrollback), SCROLLBACK_MIN, SCROLLBACK_MAX));
  const cc = obj.customColors && typeof obj.customColors === "object" ? (obj.customColors as Record<string, unknown>) : {};
  const customColors: TerminalCustomColors = {
    background: normalizeHex(cc.background, d.customColors.background),
    foreground: normalizeHex(cc.foreground, d.customColors.foreground),
    cursor: normalizeHex(cc.cursor, d.customColors.cursor),
    selection: normalizeHex(cc.selection, d.customColors.selection),
  };
  return { theme, fontFamily, customFontFamily, fontSize, lineHeight, fontWeight, letterSpacing, cursorStyle, cursorBlink, scrollback, customColors };
}

export function hexToRgba(hex: string, alpha: number): string {
  const h = normalizeHex(hex, "#22d3ee");
  const r = parseInt(h.slice(1, 3), 16);
  const g = parseInt(h.slice(3, 5), 16);
  const b = parseInt(h.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** 判断颜色是否为浅色（用于选择前景对比色 / 容器文字） */
export function isLightColor(hex: string): boolean {
  const h = normalizeHex(hex, "#050914");
  const r = parseInt(h.slice(1, 3), 16);
  const g = parseInt(h.slice(3, 5), 16);
  const b = parseInt(h.slice(5, 7), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.6;
}

/** 将 TerminalAppearance 解析为完整 xterm 主题（含自定义覆盖） */
export function resolveTerminalTheme(appearance: Pick<TerminalAppearance, "theme" | "customColors">): TerminalThemePalette {
  const base = getThemePreset(appearance.theme);
  if (appearance.theme !== "custom") return base;
  const c = appearance.customColors;
  return {
    ...base,
    background: normalizeHex(c.background, base.background),
    foreground: normalizeHex(c.foreground, base.foreground),
    cursor: normalizeHex(c.cursor, base.cursor),
    cursorAccent: normalizeHex(c.background, base.background),
    selectionBackground: hexToRgba(c.selection, 0.32),
    selectionForeground: normalizeHex(c.foreground, base.foreground),
    selectionInactiveBackground: hexToRgba(c.selection, 0.16),
    scrollbarSliderBackground: hexToRgba(c.foreground, 0.22),
    scrollbarSliderHoverBackground: hexToRgba(c.foreground, 0.4),
    scrollbarSliderActiveBackground: hexToRgba(c.foreground, 0.55),
  };
}

/** 应用外观到已存在的 xterm 实例（实时生效，无需重连） */
export function applyAppearanceToTerminal(term: import("@xterm/xterm").Terminal, appearance: TerminalAppearance): void {
  try {
    const opts = term.options;
    opts.fontFamily = resolveFontFamily(appearance);
    opts.fontSize = appearance.fontSize;
    opts.lineHeight = appearance.lineHeight;
    opts.fontWeight = appearance.fontWeight;
    opts.letterSpacing = appearance.letterSpacing;
    opts.cursorStyle = appearance.cursorStyle;
    opts.cursorBlink = appearance.cursorBlink;
    opts.scrollback = appearance.scrollback;
    opts.theme = resolveTerminalTheme(appearance);
  } catch {
    /* xterm 已销毁等边界情况忽略 */
  }
}

/* ---------------- 持久化与共享状态 ---------------- */

export const TERMINAL_APPEARANCE_STORAGE_KEY = "nebula:terminal-appearance:v1";

export interface TerminalAppearanceLoadState {
  /** 是否已完成首次加载（服务器或本地缓存） */
  loaded: boolean;
  /** 数据来源：server | localStorage | default */
  source: "server" | "localStorage" | "default";
  /** 最近一次保存状态 */
  saveState: "idle" | "saving" | "saved" | "error";
  /** 最近一次保存时间戳 */
  savedAt: number | null;
}

interface StoreSnapshot {
  appearance: TerminalAppearance;
  loadState: TerminalAppearanceLoadState;
}

const INITIAL_SNAPSHOT: StoreSnapshot = {
  appearance: DEFAULT_TERMINAL_APPEARANCE,
  loadState: { loaded: false, source: "default", saveState: "idle", savedAt: null },
};

let snapshot: StoreSnapshot = INITIAL_SNAPSHOT;
const listeners = new Set<() => void>();
let bootPromise: Promise<void> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPatch: TerminalAppearance | null = null;
let saveSeq = 0;
let lastSavedSignature = "";
let saveFailureToastShown = false;

function emit(next: StoreSnapshot) {
  snapshot = next;
  for (const l of listeners) l();
}

function readLocalCache(): TerminalAppearance | null {
  try {
    const raw = localStorage.getItem(TERMINAL_APPEARANCE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const app = parsed && typeof parsed === "object" && "appearance" in parsed ? (parsed as { appearance?: unknown }).appearance : parsed;
    if (!app || typeof app !== "object") return null;
    return normalizeAppearance(app);
  } catch {
    return null;
  }
}

function writeLocalCache(appearance: TerminalAppearance) {
  try {
    localStorage.setItem(TERMINAL_APPEARANCE_STORAGE_KEY, JSON.stringify({ appearance, savedAt: Date.now() }));
  } catch {
    /* 存储不可用时忽略 */
  }
}

function signature(appearance: TerminalAppearance): string {
  return JSON.stringify(appearance);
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
      body: JSON.stringify({ terminal: target }),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // 以服务器返回的合并结果为准（若期间没有更新的修改）
    if (seq === saveSeq) {
      lastSavedSignature = signature(target);
      saveFailureToastShown = false;
      emit({ ...snapshot, loadState: { ...snapshot.loadState, saveState: "saved", savedAt: Date.now() } });
    }
  } catch {
    if (seq === saveSeq) {
      emit({ ...snapshot, loadState: { ...snapshot.loadState, saveState: "error" } });
      if (!saveFailureToastShown) {
        saveFailureToastShown = true;
        toast.warning("设置已在本地生效，但保存到服务器失败", {
          id: "terminal-appearance-save-error",
          description: "本地缓存已保留；服务器恢复后可再次修改以重试保存。",
        });
      }
    }
  }
}

function scheduleSave(appearance: TerminalAppearance) {
  pendingPatch = appearance;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void flushSave(), 300);
}

function setAppearanceInternal(next: TerminalAppearance, opts: { persist: boolean; source?: TerminalAppearanceLoadState["source"] }) {
  const normalized = normalizeAppearance(next);
  const changed = signature(normalized) !== signature(snapshot.appearance);
  if (!changed) return;
  emit({
    appearance: normalized,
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

/** 启动时调用一次（幂等）：读取服务器设置；失败则回退 localStorage 缓存 */
export function ensureTerminalAppearanceLoaded(): Promise<void> {
  if (bootPromise) return bootPromise;
  bootPromise = (async () => {
    // 先加载插件贡献的终端主题，使 normalizeAppearance 能识别已保存的插件主题 id。
    await ensurePluginThemesLoaded();
    // 先用本地缓存兜底渲染，避免闪烁
    const cached = readLocalCache();
    if (cached) {
      const cachedSig = signature(cached);
      emit({
        appearance: cached,
        loadState: { loaded: false, source: "localStorage", saveState: "idle", savedAt: null },
      });
      lastSavedSignature = cachedSig;
    }
    try {
      const res = await fetch("/api/settings", { method: "GET", cache: "no-store", headers: { "X-Requested-With": "XMLHttpRequest" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { settings?: Record<string, unknown> };
      const serverTerminal = data?.settings && typeof data.settings === "object" ? data.settings.terminal : undefined;
      if (serverTerminal && typeof serverTerminal === "object") {
        const normalized = normalizeAppearance(serverTerminal);
        lastSavedSignature = signature(normalized);
        emit({
          appearance: normalized,
          loadState: { loaded: true, source: "server", saveState: "idle", savedAt: null },
        });
        writeLocalCache(normalized);
      } else if (cached) {
        // 服务器没有保存过终端外观，但本地有缓存：沿用本地缓存并回写服务器
        emit({
          appearance: cached,
          loadState: { loaded: true, source: "localStorage", saveState: "idle", savedAt: null },
        });
        scheduleSave(cached);
      } else {
        emit({
          appearance: DEFAULT_TERMINAL_APPEARANCE,
          loadState: { loaded: true, source: "default", saveState: "idle", savedAt: null },
        });
      }
    } catch {
      // 服务器不可用：保留本地缓存（或默认值），不阻断前端
      if (cached) {
        emit({
          appearance: cached,
          loadState: { loaded: true, source: "localStorage", saveState: "idle", savedAt: null },
        });
      } else {
        emit({
          appearance: DEFAULT_TERMINAL_APPEARANCE,
          loadState: { loaded: true, source: "default", saveState: "idle", savedAt: null },
        });
      }
    }
  })();
  return bootPromise;
}

/** 更新外观（合并局部补丁），立即实时生效并防抖保存 */
export function updateTerminalAppearance(patch: Partial<TerminalAppearance>): void {
  const next: TerminalAppearance = {
    ...snapshot.appearance,
    ...patch,
    customColors: patch.customColors ? { ...snapshot.appearance.customColors, ...patch.customColors } : snapshot.appearance.customColors,
  };
  setAppearanceInternal(next, { persist: true });
}

/** 自定义颜色修改：自动切换到 custom 主题 */
export function updateTerminalCustomColor(key: keyof TerminalCustomColors, value: string): void {
  const normalized = normalizeHex(value, snapshot.appearance.customColors[key]);
  updateTerminalAppearance({
    theme: "custom",
    customColors: { ...snapshot.appearance.customColors, [key]: normalized },
  });
}

/** 自定义颜色：重置为 nebula 默认色彩（保持 custom 主题） */
export function resetTerminalCustomColors(): void {
  updateTerminalAppearance({
    theme: "custom",
    customColors: { ...DEFAULT_TERMINAL_APPEARANCE.customColors },
  });
}

/** 恢复全部默认设置（nebula 主题 + 14px 等）并保存 */
export function resetTerminalAppearance(): void {
  setAppearanceInternal({ ...DEFAULT_TERMINAL_APPEARANCE, customColors: { ...DEFAULT_TERMINAL_APPEARANCE.customColors } }, { persist: true });
  // 即使当前值恰好等于默认值，也立即落盘（确保服务器端被重置）
  if (!pendingPatch && saveTimer === null) {
    pendingPatch = normalizeAppearance(DEFAULT_TERMINAL_APPEARANCE);
    saveTimer = setTimeout(() => void flushSave(), 50);
  }
}

/** 字号缩放（Ctrl+= / Ctrl+- / Ctrl+0 快捷键） */
export function zoomTerminalFont(delta: number): void {
  const cur = snapshot.appearance.fontSize;
  const next = delta === 0 ? DEFAULT_TERMINAL_APPEARANCE.fontSize : clamp(Math.round(cur + delta), FONT_SIZE_MIN, FONT_SIZE_MAX);
  if (next !== cur) updateTerminalAppearance({ fontSize: next });
}

/** 立即刷新待保存的修改（如页面隐藏 / 关闭前） */
export function flushTerminalAppearanceSave(): void {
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

/** React hook：订阅终端外观状态 */
export function useTerminalAppearance(): { appearance: TerminalAppearance; loadState: TerminalAppearanceLoadState } {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  return snap;
}

/** 非 React 环境读取当前外观 */
export function getTerminalAppearance(): TerminalAppearance {
  return snapshot.appearance;
}

/** 打开终端外观设置面板的全局事件（ConsoleShell 监听并挂载面板） */
export const TERMINAL_SETTINGS_EVENT = "nebula:open-terminal-settings";

export function openTerminalSettings(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(TERMINAL_SETTINGS_EVENT));
  }
}
