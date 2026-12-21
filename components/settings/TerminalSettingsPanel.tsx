"use client";

import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Check, ChevronDown, Droplets, LayoutPanelTop, MousePointer2, Palette, RotateCcw, Save, Shrink, TriangleAlert, Type, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogDescription, DialogOverlay, DialogPortal, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  LETTER_SPACING_MAX,
  LETTER_SPACING_MIN,
  LINE_HEIGHT_MAX,
  LINE_HEIGHT_MIN,
  LINE_HEIGHT_STEP,
  SCROLLBACK_MAX,
  SCROLLBACK_MIN,
  SCROLLBACK_STEP,
  TERMINAL_FONT_PRESETS,
  TERMINAL_THEME_PRESETS,
  usePluginThemePresets,
  getFontPreset,
  hexToRgba,
  isLightColor,
  resetTerminalAppearance,
  resetTerminalCustomColors,
  resolveFontFamily,
  resolveTerminalTheme,
  updateTerminalAppearance,
  useTerminalAppearance,
  type TerminalAppearance,
  type TerminalCursorStyle,
  type TerminalCustomColors,
  type TerminalFontWeight,
  type TerminalThemeId,
  type TerminalThemePalette,
} from "@/components/terminal/TerminalAppearance";
import {
  DEFAULT_TERMINAL_LAYOUT,
  SHORTCUT_FOCUS_MODE,
  SHORTCUT_TOGGLE_SIDEBAR,
  applyCompactLayout,
  resetTerminalLayout,
  updateTerminalLayout,
  useTerminalLayout,
  type TerminalHeaderMode,
} from "@/components/terminal/TerminalChrome";

export interface TerminalSettingsPanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const FONT_WEIGHT_OPTIONS: { value: TerminalFontWeight; label: string }[] = [
  { value: "normal", label: "常规 400" },
  { value: "500", label: "中等 500" },
  { value: "600", label: "半粗 600" },
  { value: "bold", label: "粗体 700" },
  { value: "900", label: "特粗 900" },
];

const CURSOR_OPTIONS: { value: TerminalCursorStyle; label: string; glyph: string }[] = [
  { value: "block", label: "块状", glyph: "█" },
  { value: "underline", label: "下划线", glyph: "▁" },
  { value: "bar", label: "竖线", glyph: "│" },
];

/* ---------------- 主题预览卡片 ---------------- */

function ThemePreviewCard({
  id,
  name,
  description,
  palette,
  active,
  onSelect,
}: {
  id: string;
  name: string;
  description: string;
  palette: TerminalThemePalette;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      data-testid={`theme-card-${id}`}
      data-active={active ? "true" : "false"}
      aria-pressed={active}
      title={description}
      onClick={onSelect}
      className={cn(
        "group relative overflow-hidden rounded-xl border p-1.5 text-left transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/70",
        active
          ? "border-cyan-400/80 shadow-[0_0_0_1px_rgba(34,211,238,0.55),0_0_20px_-6px_rgba(34,211,238,0.85)]"
          : "border-[rgba(148,178,255,0.14)] hover:border-cyan-400/40 hover:shadow-[0_0_18px_-8px_rgba(34,211,238,0.6)]",
      )}
    >
      {/* 迷你终端预览 */}
      <div
        className="relative h-[62px] overflow-hidden rounded-lg px-2 py-1.5 font-mono text-[9px] leading-[1.35]"
        style={{ background: palette.background, color: palette.foreground }}
        aria-hidden
      >
        <div className="truncate">
          <span style={{ color: palette.green }}>user@nebula</span>
          <span style={{ color: palette.brightBlack }}>:</span>
          <span style={{ color: palette.blue }}>~</span>
          <span style={{ color: palette.cyan }}>$</span> echo{" "}
          <span style={{ color: palette.yellow }}>hello</span>
        </div>
        <div className="truncate" style={{ color: palette.green }}>
          hello
        </div>
        <div className="truncate">
          <span style={{ color: palette.red }}>red</span> <span style={{ color: palette.cyan }}>cyan</span>{" "}
          <span style={{ color: palette.magenta }}>magenta</span>
        </div>
        <span
          className="absolute bottom-1.5 left-2 inline-block h-2.5 w-[5px] rounded-[1px]"
          style={{ background: palette.cursor }}
        />
      </div>
      <div className="mt-1.5 flex items-center justify-between gap-1 px-0.5">
        <span className="truncate text-[11px] font-medium text-slate-200">{name}</span>
        <span
          className={cn(
            "flex size-3.5 shrink-0 items-center justify-center rounded-full border transition-colors",
            active ? "border-cyan-300 bg-cyan-400/20 text-cyan-200" : "border-[rgba(148,178,255,0.2)] text-transparent",
          )}
        >
          <Check className="size-2.5" />
        </span>
      </div>
    </button>
  );
}

/* ---------------- 颜色字段 ---------------- */

function ColorField({
  label,
  colorKey,
  value,
  onChange,
}: {
  label: string;
  colorKey: "bg" | "fg" | "cursor" | "selection";
  value: string;
  onChange: (hex: string) => void;
}) {
  const [draft, setDraft] = React.useState(value);
  React.useEffect(() => {
    setDraft(value);
  }, [value]);

  const commitDraft = (raw: string) => {
    let s = raw.trim().toLowerCase();
    if (!s.startsWith("#")) s = `#${s}`;
    if (/^#[0-9a-f]{3}$/.test(s)) s = `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
    if (/^#[0-9a-f]{6}$/.test(s)) {
      onChange(s);
    } else {
      setDraft(value);
    }
  };

  return (
    <div className="glass-subtle rounded-lg p-2">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-slate-300">{label}</span>
        <span className="mono text-[10px] uppercase text-slate-500">{value}</span>
      </div>
      <div className="flex items-center gap-1.5">
        <input
          type="color"
          data-testid={`color-terminal-${colorKey}`}
          aria-label={`${label}颜色选择器`}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="size-8 shrink-0 cursor-pointer rounded-md border border-[rgba(148,178,255,0.2)] bg-transparent p-0.5 [&::-webkit-color-swatch-wrapper]:p-0 [&::-webkit-color-swatch]:rounded [&::-webkit-color-swatch]:border-0"
        />
        <Input
          data-testid={`hex-terminal-${colorKey}`}
          aria-label={`${label}十六进制值`}
          value={draft}
          onChange={(e) => {
            const raw = e.target.value;
            setDraft(raw);
            let s = raw.trim().toLowerCase();
            if (!s.startsWith("#")) s = `#${s}`;
            if (/^#[0-9a-f]{6}$/.test(s)) onChange(s);
          }}
          onBlur={(e) => commitDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commitDraft((e.target as HTMLInputElement).value);
            }
          }}
          maxLength={7}
          spellCheck={false}
          className="mono h-8 px-2 text-xs"
        />
      </div>
    </div>
  );
}

/* ---------------- 面板 ---------------- */

export function TerminalSettingsPanel({ open, onOpenChange }: TerminalSettingsPanelProps) {
  const { appearance, loadState } = useTerminalAppearance();
  const { layout } = useTerminalLayout();
  const [customOpen, setCustomOpen] = React.useState(false);

  const pluginThemePresets = usePluginThemePresets();
  const allThemePresets = React.useMemo(() => [...TERMINAL_THEME_PRESETS, ...pluginThemePresets], [pluginThemePresets]);
  const theme = React.useMemo(() => resolveTerminalTheme(appearance), [appearance]);
  const fontFamily = React.useMemo(() => resolveFontFamily(appearance), [appearance]);
  const fontPreset = getFontPreset(appearance.fontFamily);
  const customPalette = React.useMemo(
    () => resolveTerminalTheme({ theme: "custom", customColors: appearance.customColors }),
    [appearance.customColors],
  );

  const set = <K extends keyof TerminalAppearance>(key: K, value: TerminalAppearance[K]) => {
    updateTerminalAppearance({ [key]: value } as Partial<TerminalAppearance>);
  };

  const setCustomColor = (key: keyof TerminalCustomColors, value: string) => {
    updateTerminalAppearance({
      theme: "custom",
      customColors: { ...appearance.customColors, [key]: value },
    });
  };

  const handleReset = () => {
    resetTerminalAppearance();
    resetTerminalLayout();
    toast.success("终端外观已恢复默认", { id: "terminal-appearance-reset", description: "Nebula 主题 · JetBrains Mono · 14px · 竖线光标闪烁 · 界面全部展开" });
  };

  const headerModeOptions: { value: TerminalHeaderMode; label: string; hint: string }[] = [
    { value: "full", label: "展开", hint: "完整两行信息 + 文字按钮" },
    { value: "compact", label: "紧凑", hint: "单行 + 图标按钮（悬停显示提示）" },
    { value: "hidden", label: "折叠", hint: "隐藏头部，仅保留终端右上角状态点与操作入口" },
  ];
  const layoutIsDefault =
    JSON.stringify(layout) === JSON.stringify(DEFAULT_TERMINAL_LAYOUT);
  const layoutIsCompact = layout.tabBarCollapsed && layout.headerMode === "compact" && layout.statusBarCollapsed;

  const saveLabel =
    loadState.saveState === "saving"
      ? "正在保存…"
      : loadState.saveState === "error"
        ? "保存到服务器失败（已在本地生效）"
        : loadState.saveState === "saved"
          ? "已保存"
          : loadState.loaded
            ? "更改会即时生效并自动保存"
            : "正在加载设置…";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay className="z-50 bg-[#02040a]/35 backdrop-blur-[1px]" />
        <DialogPrimitive.Content
          data-testid="terminal-settings-panel"
          className="glass-strong fixed inset-y-0 right-0 z-50 flex h-full w-full max-w-[400px] flex-col overflow-hidden rounded-l-2xl border-l border-[rgba(148,178,255,0.18)] p-0 shadow-[-24px_0_60px_-20px_rgba(0,0,0,0.85)] duration-200 focus:outline-none sm:inset-y-2 sm:right-2 sm:h-[calc(100%-1rem)] sm:rounded-2xl sm:border data-[state=open]:animate-slide-in-right"
        >
          {/* 顶部发光线 */}
          <div className="pointer-events-none absolute inset-x-6 top-0 z-10 h-px bg-gradient-to-r from-transparent via-cyan-400/70 to-transparent" aria-hidden />

          {/* 头部 */}
          <div className="flex shrink-0 items-center gap-3 border-b border-[rgba(148,178,255,0.1)] px-4 py-3.5">
            <div className="icon-tile size-9 shrink-0 rounded-xl text-cyan-300">
              <Palette className="size-4.5" />
            </div>
            <div className="min-w-0 flex-1">
              <DialogTitle className="truncate text-sm font-semibold text-slate-50">终端外观设置</DialogTitle>
              <DialogDescription className="mt-0.5 truncate text-[11px] text-slate-400">
                字体 · 字号 · 行高 · 光标 · 配色主题，实时生效于所有终端标签
              </DialogDescription>
            </div>
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              aria-label="关闭终端外观设置"
              title="关闭 (Esc)"
              className="flex size-8 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
            >
              <X className="size-4" />
            </button>
          </div>

          {/* 滚动内容 */}
          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4 scrollbar-thin">
            {/* 1. 主题预设 */}
            <section aria-labelledby="section-theme">
              <div className="mb-2 flex items-center justify-between">
                <h3 id="section-theme" className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                  <Palette className="size-3.5 text-cyan-300" />
                  配色主题
                </h3>
                <span className="text-[10px] text-slate-500">点击即时预览</span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {allThemePresets.map((p) => (
                  <ThemePreviewCard
                    key={p.id}
                    id={p.id}
                    name={p.name}
                    description={p.description}
                    palette={p.theme}
                    active={appearance.theme === p.id}
                    onSelect={() => set("theme", p.id as TerminalThemeId)}
                  />
                ))}
                <ThemePreviewCard
                  id="custom"
                  name="自定义"
                  description="使用下方自定义颜色"
                  palette={customPalette}
                  active={appearance.theme === "custom"}
                  onSelect={() => set("theme", "custom")}
                />
              </div>
              {pluginThemePresets.length > 0 ? (
                <div className="mt-2 flex items-center gap-1.5 text-[10.5px] text-slate-500" data-testid="plugin-themes-hint">
                  <span className="size-1.5 rounded-full bg-violet-400" />
                  已加载 {pluginThemePresets.length} 个由插件提供的终端主题（可在「插件」中启用或禁用）
                </div>
              ) : null}
            </section>

            <div className="hairline" />

            {/* 2. 字体 */}
            <section aria-labelledby="section-font" className="space-y-3">
              <h3 id="section-font" className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                <Type className="size-3.5 text-cyan-300" />
                字体
              </h3>

              {/* 字体预览 */}
              <div
                className="overflow-hidden rounded-lg border border-[rgba(148,178,255,0.12)] px-3 py-2.5"
                style={{ background: isLightColor(theme.background) ? "#ffffff" : "#050914", color: isLightColor(theme.background) ? "#0f172a" : "#dbe7f7" }}
                data-testid="terminal-font-preview"
              >
                <div className="truncate text-[13px] leading-relaxed" style={{ fontFamily, fontWeight: appearance.fontWeight === "bold" ? 700 : appearance.fontWeight === "normal" ? 400 : Number(appearance.fontWeight), letterSpacing: `${appearance.letterSpacing}px` }}>
                  The quick brown fox · 0O1lI $ ~ # 中文等宽预览
                </div>
                <div className="mt-1.5 truncate text-[10px] opacity-60" style={{ fontFamily }}>
                  {"$ echo \"Hello, NEBULA\"  # 0123456789 {}[]();,."}
                </div>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="select-terminal-font" className="block text-[11px] font-medium text-slate-300">
                  字体族
                </label>
                <select
                  id="select-terminal-font"
                  data-testid="select-terminal-font"
                  value={appearance.fontFamily}
                  onChange={(e) => set("fontFamily", e.target.value)}
                  className="field-input h-9 cursor-pointer appearance-none pr-8"
                  style={{ fontFamily }}
                >
                  {TERMINAL_FONT_PRESETS.map((f) => (
                    <option key={f.id} value={f.id} className="bg-[#0b1222] text-slate-100">
                      {f.label}
                    </option>
                  ))}
                </select>
                <p className="text-[10px] leading-relaxed text-slate-500">
                  {fontPreset.id === "custom"
                    ? "可填写字体名（如 Fira Code）或完整 CSS font-family 栈，未安装时自动回退等宽字体。"
                    : fontPreset.hint}
                </p>
              </div>

              {appearance.fontFamily === "custom" && (
                <div className="space-y-1.5">
                  <label htmlFor="input-terminal-custom-font" className="block text-[11px] font-medium text-slate-300">
                    自定义字体栈
                  </label>
                  <Input
                    id="input-terminal-custom-font"
                    data-testid="input-terminal-custom-font"
                    value={appearance.customFontFamily}
                    onChange={(e) => set("customFontFamily", e.target.value)}
                    placeholder={'"Fira Code", "JetBrains Mono", monospace'}
                    spellCheck={false}
                    className="mono h-9 text-xs"
                  />
                </div>
              )}

              {/* 字号 */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label htmlFor="input-terminal-font-size" className="text-[11px] font-medium text-slate-300">
                    字号
                  </label>
                  <span className="mono rounded-md border border-[rgba(148,178,255,0.14)] bg-[rgba(148,178,255,0.06)] px-1.5 py-0.5 text-[11px] tabular-nums text-cyan-200" data-testid="terminal-font-size-value">
                    {appearance.fontSize} px
                  </span>
                </div>
                <input
                  id="input-terminal-font-size"
                  type="range"
                  data-testid="input-terminal-font-size"
                  min={FONT_SIZE_MIN}
                  max={FONT_SIZE_MAX}
                  step={1}
                  value={appearance.fontSize}
                  onChange={(e) => set("fontSize", Number(e.target.value))}
                  aria-label="终端字号（像素）"
                  aria-valuetext={`${appearance.fontSize} 像素`}
                  className="h-1.5 w-full cursor-pointer accent-cyan-400"
                />
                <div className="flex justify-between text-[10px] text-slate-500">
                  <span>{FONT_SIZE_MIN} px</span>
                  <span className="hidden sm:inline">快捷键 Ctrl+= / Ctrl+- / Ctrl+0</span>
                  <span>{FONT_SIZE_MAX} px</span>
                </div>
              </div>

              {/* 行高 */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label htmlFor="input-terminal-line-height" className="text-[11px] font-medium text-slate-300">
                    行高
                  </label>
                  <span className="mono rounded-md border border-[rgba(148,178,255,0.14)] bg-[rgba(148,178,255,0.06)] px-1.5 py-0.5 text-[11px] tabular-nums text-cyan-200" data-testid="terminal-line-height-value">
                    {appearance.lineHeight.toFixed(2)}
                  </span>
                </div>
                <input
                  id="input-terminal-line-height"
                  type="range"
                  data-testid="input-terminal-line-height"
                  min={LINE_HEIGHT_MIN}
                  max={LINE_HEIGHT_MAX}
                  step={LINE_HEIGHT_STEP}
                  value={appearance.lineHeight}
                  onChange={(e) => set("lineHeight", Number(e.target.value))}
                  aria-label="终端行高"
                  aria-valuetext={appearance.lineHeight.toFixed(2)}
                  className="h-1.5 w-full cursor-pointer accent-cyan-400"
                />
                <div className="flex justify-between text-[10px] text-slate-500">
                  <span>{LINE_HEIGHT_MIN.toFixed(1)}</span>
                  <span>{LINE_HEIGHT_MAX.toFixed(1)}</span>
                </div>
              </div>

              {/* 字重与字间距 */}
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label htmlFor="select-terminal-font-weight" className="block text-[11px] font-medium text-slate-300">
                    字重
                  </label>
                  <select
                    id="select-terminal-font-weight"
                    data-testid="select-terminal-font-weight"
                    value={appearance.fontWeight}
                    onChange={(e) => set("fontWeight", e.target.value as TerminalFontWeight)}
                    className="field-input h-8 cursor-pointer appearance-none pr-6 text-xs"
                  >
                    {FONT_WEIGHT_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value} className="bg-[#0b1222] text-slate-100">
                        {o.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label htmlFor="input-terminal-letter-spacing" className="text-[11px] font-medium text-slate-300">
                      字间距
                    </label>
                    <span className="mono text-[11px] tabular-nums text-cyan-200" data-testid="terminal-letter-spacing-value">
                      {appearance.letterSpacing.toFixed(1)} px
                    </span>
                  </div>
                  <input
                    id="input-terminal-letter-spacing"
                    type="range"
                    data-testid="input-terminal-letter-spacing"
                    min={LETTER_SPACING_MIN}
                    max={LETTER_SPACING_MAX}
                    step={0.1}
                    value={appearance.letterSpacing}
                    onChange={(e) => set("letterSpacing", Number(e.target.value))}
                    aria-label="终端字间距（像素）"
                    className="h-1.5 w-full cursor-pointer accent-cyan-400"
                  />
                </div>
              </div>
            </section>

            <div className="hairline" />

            {/* 3. 光标 */}
            <section aria-labelledby="section-cursor" className="space-y-3">
              <h3 id="section-cursor" className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                <MousePointer2 className="size-3.5 text-cyan-300" />
                光标
              </h3>
              <div className="grid grid-cols-3 gap-2" role="group" aria-label="光标样式">
                {CURSOR_OPTIONS.map((opt) => {
                  const active = appearance.cursorStyle === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      data-testid={`btn-cursor-${opt.value}`}
                      aria-pressed={active}
                      onClick={() => set("cursorStyle", opt.value)}
                      className={cn(
                        "flex h-16 flex-col items-center justify-center gap-1 rounded-xl border text-xs transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/70",
                        active
                          ? "border-cyan-400/70 bg-cyan-400/12 text-cyan-100 shadow-[0_0_18px_-8px_rgba(34,211,238,0.85)]"
                          : "border-[rgba(148,178,255,0.14)] bg-[rgba(15,23,44,0.45)] text-slate-400 hover:border-cyan-400/35 hover:text-slate-200",
                      )}
                    >
                      <span className="mono text-base leading-none" aria-hidden>
                        {opt.glyph}
                      </span>
                      <span className="font-medium">{opt.label}</span>
                    </button>
                  );
                })}
              </div>
              <div className="glass-subtle flex items-center justify-between rounded-xl px-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-slate-200">光标闪烁</div>
                  <div className="mt-0.5 text-[10px] text-slate-500">关闭后光标保持常亮</div>
                </div>
                <Switch
                  data-testid="switch-cursor-blink"
                  checked={appearance.cursorBlink}
                  onCheckedChange={(v) => set("cursorBlink", v)}
                  aria-label="光标闪烁"
                />
              </div>
            </section>

            <div className="hairline" />

            {/* 4. 自定义颜色（高级折叠） */}
            <section aria-labelledby="section-custom-colors">
              <button
                type="button"
                data-testid="btn-toggle-custom-colors"
                aria-expanded={customOpen}
                aria-controls="terminal-custom-colors-body"
                onClick={() => setCustomOpen((v) => !v)}
                className="flex w-full items-center justify-between gap-2 rounded-lg py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
              >
                <span id="section-custom-colors" className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                  <Droplets className="size-3.5 text-cyan-300" />
                  自定义颜色
                  <span className="rounded-full border border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.06)] px-1.5 py-px text-[9px] font-normal text-slate-400">高级</span>
                  {appearance.theme === "custom" && (
                    <span className="rounded-full border border-cyan-400/40 bg-cyan-400/10 px-1.5 py-px text-[9px] font-normal text-cyan-200">当前生效</span>
                  )}
                </span>
                <ChevronDown className={cn("size-4 shrink-0 text-slate-400 transition-transform duration-200", customOpen && "rotate-180")} />
              </button>
              {customOpen && (
                <div id="terminal-custom-colors-body" className="mt-2.5 space-y-2 animate-fade-in">
                  <p className="text-[10px] leading-relaxed text-slate-500">修改任意颜色会自动切换到「自定义」主题，并保留当前主题的 ANSI 调色板。</p>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <ColorField label="背景色" colorKey="bg" value={appearance.customColors.background} onChange={(hex) => setCustomColor("background", hex)} />
                    <ColorField label="前景色" colorKey="fg" value={appearance.customColors.foreground} onChange={(hex) => setCustomColor("foreground", hex)} />
                    <ColorField label="光标色" colorKey="cursor" value={appearance.customColors.cursor} onChange={(hex) => setCustomColor("cursor", hex)} />
                    <ColorField label="选中色" colorKey="selection" value={appearance.customColors.selection} onChange={(hex) => setCustomColor("selection", hex)} />
                  </div>
                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <div className="flex items-center gap-1" aria-hidden>
                      {[theme.background, theme.foreground, theme.cursor, theme.red, theme.green, theme.blue, theme.magenta].map((c, i) => (
                        <span key={i} className="size-3 rounded-sm border border-white/10" style={{ background: hexToRgba(c, 1) }} />
                      ))}
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid="btn-reset-custom-colors"
                      onClick={() => resetTerminalCustomColors()}
                      className="h-7 px-2 text-[11px] text-slate-300"
                    >
                      <RotateCcw className="size-3" />
                      重置自定义颜色
                    </Button>
                  </div>
                </div>
              )}
            </section>

            <div className="hairline" />

            {/* 界面布局（折叠 / 专注模式） */}
            <section aria-labelledby="section-layout" className="space-y-3" data-testid="terminal-layout-section">
              <div className="flex items-center justify-between gap-2">
                <h3 id="section-layout" className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                  <LayoutPanelTop className="size-3.5 text-cyan-300" />
                  界面布局
                </h3>
                <span className="text-[10px] text-slate-500">折叠后终端自动放大</span>
              </div>

              {/* 一键紧凑预设 */}
              <div className="glass-subtle flex items-center justify-between gap-2 rounded-xl px-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-slate-200">紧凑模式</div>
                  <div className="mt-0.5 text-[10px] text-slate-500">一键折叠标签栏 + 头部栏改紧凑 + 折叠状态栏</div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant={layoutIsCompact ? "default" : "outline"}
                  data-testid="btn-layout-compact"
                  aria-pressed={layoutIsCompact}
                  onClick={() => {
                    applyCompactLayout();
                    toast.success("已切换为紧凑布局", { id: "terminal-layout-compact" });
                  }}
                  className="h-8 shrink-0 gap-1 px-2.5 text-xs"
                >
                  <Shrink className="size-3.5" />
                  {layoutIsCompact ? "紧凑中" : "一键紧凑"}
                </Button>
              </div>

              {/* 默认折叠：标签栏 */}
              <div className="glass-subtle flex items-center justify-between gap-2 rounded-xl px-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-slate-200">折叠标签栏</div>
                  <div className="mt-0.5 text-[10px] text-slate-500">只保留当前标签胶囊 + 计数徽标 + 展开按钮</div>
                </div>
                <Switch
                  data-testid="switch-layout-tab-bar"
                  checked={layout.tabBarCollapsed}
                  onCheckedChange={(v) => updateTerminalLayout({ tabBarCollapsed: v })}
                  aria-label="折叠标签栏"
                />
              </div>

              {/* 默认折叠：底部状态栏 */}
              <div className="glass-subtle flex items-center justify-between gap-2 rounded-xl px-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-slate-200">折叠底部状态栏</div>
                  <div className="mt-0.5 text-[10px] text-slate-500">收缩为细条：状态点 + 尺寸 + 心跳计数，悬停查看详情</div>
                </div>
                <Switch
                  data-testid="switch-layout-status-bar"
                  checked={layout.statusBarCollapsed}
                  onCheckedChange={(v) => updateTerminalLayout({ statusBarCollapsed: v })}
                  aria-label="折叠底部状态栏"
                />
              </div>

              {/* 头部栏三档 */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-slate-300">头部信息 / 操作栏</span>
                  <span className="text-[10px] text-slate-500">展开 · 紧凑 · 折叠</span>
                </div>
                <div className="grid grid-cols-3 gap-1.5" role="group" aria-label="头部栏显示方式">
                  {headerModeOptions.map((opt) => {
                    const active = layout.headerMode === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        data-testid={`btn-header-mode-${opt.value}`}
                        aria-pressed={active}
                        title={opt.hint}
                        onClick={() => updateTerminalLayout({ headerMode: opt.value })}
                        className={cn(
                          "flex h-9 items-center justify-center rounded-lg border text-xs font-medium transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/70",
                          active
                            ? "border-cyan-400/70 bg-cyan-400/12 text-cyan-100 shadow-[0_0_18px_-8px_rgba(34,211,238,0.85)]"
                            : "border-[rgba(148,178,255,0.14)] bg-[rgba(15,23,44,0.45)] text-slate-400 hover:border-cyan-400/35 hover:text-slate-200",
                        )}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 侧栏折叠 */}
              <div className="glass-subtle flex items-center justify-between gap-2 rounded-xl px-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-slate-200">折叠主机侧栏</div>
                  <div className="mt-0.5 text-[10px] text-slate-500">终端视图下侧栏收缩为窄条（快捷键 Alt+B；专注模式强制隐藏）</div>
                </div>
                <Switch
                  data-testid="switch-layout-sidebar"
                  checked={layout.sidebarCollapsed}
                  onCheckedChange={(v) => updateTerminalLayout({ sidebarCollapsed: v })}
                  aria-label="折叠主机侧栏"
                />
              </div>

              <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-[rgba(148,178,255,0.14)] px-3 py-2 text-[10px] text-slate-500">
                <span className="flex flex-wrap items-center gap-1.5">
                  专注模式：<span className="kbd">{SHORTCUT_FOCUS_MODE}</span>
                  <span className="text-slate-600">·</span>
                  侧栏：<span className="kbd">{SHORTCUT_TOGGLE_SIDEBAR}</span>
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="btn-layout-reset"
                  disabled={layoutIsDefault}
                  onClick={() => {
                    resetTerminalLayout();
                    toast.success("界面布局已恢复默认（全部展开）", { id: "terminal-layout-reset" });
                  }}
                  className="h-7 shrink-0 px-2 text-[11px] text-slate-300"
                >
                  <RotateCcw className="size-3" />
                  恢复默认布局
                </Button>
              </div>
            </section>

            <div className="hairline" />

            {/* 5. 行为 */}
            <section aria-labelledby="section-behavior" className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label htmlFor="input-terminal-scrollback" className="text-[11px] font-medium text-slate-300">
                  回滚缓冲区（Scrollback）
                </label>
                <span className="mono rounded-md border border-[rgba(148,178,255,0.14)] bg-[rgba(148,178,255,0.06)] px-1.5 py-0.5 text-[11px] tabular-nums text-cyan-200" data-testid="terminal-scrollback-value">
                  {appearance.scrollback.toLocaleString("en-US")} 行
                </span>
              </div>
              <input
                id="input-terminal-scrollback"
                type="range"
                data-testid="input-terminal-scrollback"
                min={SCROLLBACK_MIN}
                max={SCROLLBACK_MAX}
                step={SCROLLBACK_STEP}
                value={appearance.scrollback}
                onChange={(e) => set("scrollback", Number(e.target.value))}
                aria-label="终端回滚缓冲区行数"
                className="h-1.5 w-full cursor-pointer accent-cyan-400"
              />
              <div className="flex justify-between text-[10px] text-slate-500">
                <span>{SCROLLBACK_MIN.toLocaleString("en-US")}</span>
                <span>{SCROLLBACK_MAX.toLocaleString("en-US")}</span>
              </div>
            </section>
          </div>

          {/* 底部操作栏 */}
          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[rgba(148,178,255,0.1)] bg-[rgba(7,12,26,0.55)] px-4 py-3">
            <div
              className={cn(
                "flex min-w-0 items-center gap-1.5 text-[11px]",
                loadState.saveState === "error" ? "text-amber-300" : loadState.saveState === "saved" ? "text-emerald-300" : "text-slate-500",
              )}
              data-testid="terminal-settings-save-state"
              data-state={loadState.saveState}
              role="status"
              aria-live="polite"
            >
              {loadState.saveState === "error" ? (
                <TriangleAlert className="size-3 shrink-0" />
              ) : loadState.saveState === "saved" ? (
                <Check className="size-3 shrink-0" />
              ) : (
                <Save className="size-3 shrink-0" />
              )}
              <span className="truncate">{saveLabel}</span>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="btn-terminal-settings-reset"
                onClick={handleReset}
                title="恢复默认外观（Nebula 主题 · 14px）"
                className="h-8 border-[rgba(148,178,255,0.2)] px-2.5 text-xs"
              >
                <RotateCcw className="size-3.5" />
                恢复默认
              </Button>
              <Button
                type="button"
                size="sm"
                data-testid="btn-terminal-settings-close"
                onClick={() => onOpenChange(false)}
                className="h-8 px-3.5 text-xs"
              >
                关闭
              </Button>
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPortal>
    </Dialog>
  );
}

export default TerminalSettingsPanel;
