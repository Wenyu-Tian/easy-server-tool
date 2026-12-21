"use client";

import * as React from "react";
import { Check, Image as ImageIcon, Monitor, Moon, Palette, RotateCcw, Sidebar, Sun, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { ACCENT_PRESETS, SIDEBAR_PRESETS, normalizePublicSettings, setSystemPublicSettings } from "@/lib/system-settings";
import {
  Banner,
  Row,
  SectionTitle,
  fileToDataURL,
  type CenterEffective,
  type OnSaved,
  type CenterSettings,
  type UICfg,
} from "@/components/settings/centerShared";

export interface AppearanceSettingsProps {
  settings: CenterSettings;
  effective: CenterEffective;
  onSaved: OnSaved;
}

const THEME_OPTIONS = [
  { id: "auto", label: "自动", icon: Monitor },
  { id: "light", label: "浅色", icon: Sun },
  { id: "dark", label: "深色", icon: Moon },
];

const DEFAULT_UI: Pick<UICfg, "theme" | "accent" | "accentCustom" | "logo" | "favicon" | "sidebarEnabled" | "sidebarScheme" | "sidebarCustom"> = {
  theme: "dark",
  accent: "cyan",
  accentCustom: "#22d3ee",
  logo: "",
  favicon: "",
  sidebarEnabled: false,
  sidebarScheme: "slate",
  sidebarCustom: "#0f172a",
};

function applyLocal(settings: CenterSettings, ui: UICfg) {
  const pub = normalizePublicSettings({
    general: {
      alias: settings.general.alias,
      menuTitle: settings.general.menuTitle,
      loginLocationHint: settings.general.loginLocationHint,
      developerMode: settings.general.developerMode,
      safeEntry: settings.general.safeEntry,
    },
    ui,
  });
  setSystemPublicSettings(pub);
}

export function AppearanceSettings({ settings, effective, onSaved }: AppearanceSettingsProps) {
  const [form, setForm] = React.useState<UICfg>(settings.ui);
  const [saving, setSaving] = React.useState<string | null>(null);
  const logoInputRef = React.useRef<HTMLInputElement | null>(null);
  const faviconInputRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    setForm(settings.ui);
  }, [settings.ui]);

  const patchUI = async (patch: Partial<UICfg>, key: string, okMsg = "界面设置已保存") => {
    if (saving) return;
    const optimistic: UICfg = { ...form, ...patch };
    setForm(optimistic);
    // 即时预览（保存失败会回滚）
    applyLocal(settings, optimistic);
    setSaving(key);
    try {
      const res = await api<{ settings: CenterSettings; effective: CenterEffective; warnings?: string[] }>("/api/settings/center/ui", {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      onSaved(res.settings, res.effective, res.warnings);
      applyLocal(res.settings, res.settings.ui);
      toast.success(okMsg, { description: res.warnings?.length ? res.warnings.join("；") : undefined });
    } catch (err) {
      setForm(form);
      applyLocal(settings, form);
      toast.error("保存失败", { description: errorMessage(err) });
    } finally {
      setSaving(null);
    }
  };

  const uploadImage = async (kind: "logo" | "favicon", file: File | null) => {
    if (!file) return;
    const maxBytes = kind === "logo" ? 256 * 1024 : 128 * 1024;
    const allowedLogo = ["image/svg+xml", "image/png", "image/jpeg", "image/webp"];
    const allowedFav = ["image/svg+xml", "image/png", "image/x-icon", "image/vnd.microsoft.icon"];
    const allowed = kind === "logo" ? allowedLogo : allowedFav;
    const isAllowed = allowed.includes(file.type) || (kind === "favicon" && /\.(ico|png|svg)$/i.test(file.name));
    if (!isAllowed) {
      toast.error(kind === "logo" ? "Logo 仅支持 SVG / PNG / JPEG / WebP" : "网站图标仅支持 ICO / PNG / SVG");
      return;
    }
    try {
      const dataUrl = await fileToDataURL(file, maxBytes);
      await patchUI({ [kind]: dataUrl } as Partial<UICfg>, kind, kind === "logo" ? "Logo 已更新" : "网站图标已更新");
    } catch (err) {
      toast.error("上传失败", { description: errorMessage(err) });
    }
  };

  const resetLogo = () => void patchUI({ logo: "" }, "logo", "已恢复默认 Logo");
  const resetFavicon = () => void patchUI({ favicon: "" }, "favicon", "已恢复默认网站图标");
  const resetColorTheme = () => void patchUI({ accent: "cyan", accentCustom: "#22d3ee" }, "accent", "已恢复默认颜色主题");
  const resetSidebar = () =>
    void patchUI({ sidebarEnabled: false, sidebarScheme: "slate", sidebarCustom: "#0f172a" }, "sidebar", "已恢复默认侧边栏配色");

  const accentActive = form.accent;
  const sidebarColor = form.sidebarScheme === "custom" ? form.sidebarCustom : SIDEBAR_PRESETS.find((p) => p.id === form.sidebarScheme)?.color || "#0f172a";

  return (
    <div data-testid="settings-section-ui" className="space-y-4">
      <div className="glass-panel settings-card p-4 sm:p-5">
        <SectionTitle icon={<Palette className="size-3.5" />} title="主题设置" desc="选择界面预设主题与颜色主题，影响整体界面的明暗风格与强调色（立即生效并持久化）。" />

        <Row label="预设主题" hint="自动：跟随系统 prefers-color-scheme；深色为默认霓虹主题，浅色提供完整可读的浅色变量覆盖。">
          <div className="flex flex-wrap gap-2" data-testid="settings-theme-options">
            {THEME_OPTIONS.map((opt) => {
              const Icon = opt.icon;
              const active = form.theme === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`settings-theme-${opt.id}`}
                  data-active={active ? "true" : "false"}
                  onClick={() => void patchUI({ theme: opt.id }, "theme", `预设主题：${opt.label}`)}
                  className={cn(
                    "relative flex h-[72px] w-[84px] flex-col items-center justify-center gap-1.5 rounded-xl border text-xs transition-all",
                    active
                      ? "border-cyan-400/60 bg-cyan-400/10 text-cyan-100 shadow-[0_0_18px_-8px_rgba(var(--accent-rgb),0.8)]"
                      : "border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.04)] text-slate-400 hover:border-cyan-400/35 hover:text-slate-200",
                  )}
                >
                  <Icon className="size-5" />
                  <span>{opt.label}</span>
                  {active ? (
                    <span className="absolute right-1.5 top-1.5 flex size-4 items-center justify-center rounded-full bg-cyan-400 text-[#03131a]">
                      <Check className="size-2.5" strokeWidth={3} />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </Row>

        <Row label="颜色主题" hint="选择预设的颜色主题方案或自定义颜色，会影响整体界面强调色（--accent / --accent-2）。">
          <div className="flex flex-wrap gap-2" data-testid="settings-accent-options">
            {ACCENT_PRESETS.map((p) => {
              const active = accentActive === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  data-testid={`settings-accent-${p.id}`}
                  data-active={active ? "true" : "false"}
                  onClick={() => void patchUI({ accent: p.id }, "accent", `颜色主题：${p.label}`)}
                  className={cn(
                    "relative flex h-[72px] w-[72px] flex-col items-center justify-center gap-1.5 rounded-xl border text-[11px] transition-all",
                    active
                      ? "border-cyan-400/60 bg-cyan-400/10 text-slate-100"
                      : "border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.04)] text-slate-400 hover:border-cyan-400/35 hover:text-slate-200",
                  )}
                >
                  <span className="h-5 w-9 rounded-md" style={{ background: `linear-gradient(110deg, ${p.color}, ${p.color2})` }} />
                  <span>{p.label}</span>
                  {active ? (
                    <span className="absolute right-1 top-1 flex size-4 items-center justify-center rounded-full bg-cyan-400 text-[#03131a]">
                      <Check className="size-2.5" strokeWidth={3} />
                    </span>
                  ) : null}
                </button>
              );
            })}
            <button
              type="button"
              data-testid="settings-accent-custom"
              data-active={accentActive === "custom" ? "true" : "false"}
              onClick={() => void patchUI({ accent: "custom", accentCustom: form.accentCustom || "#22d3ee" }, "accent", "已切换为自定义颜色")}
              className={cn(
                "relative flex h-[72px] w-[72px] flex-col items-center justify-center gap-1.5 rounded-xl border text-[11px] transition-all",
                accentActive === "custom"
                  ? "border-cyan-400/60 bg-cyan-400/10 text-slate-100"
                  : "border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.04)] text-slate-400 hover:border-cyan-400/35 hover:text-slate-200",
              )}
            >
              <span className="flex h-5 w-9 items-center justify-center rounded-md border border-[rgba(148,178,255,0.2)]" style={{ background: form.accentCustom || "#22d3ee" }}>
                <Palette className="size-3 text-[#03131a]" />
              </span>
              <span>自定义</span>
            </button>
          </div>
          {accentActive === "custom" ? (
            <div className="mt-2 flex flex-wrap items-center gap-2" data-testid="settings-accent-custom-row">
              <input
                type="color"
                data-testid="settings-input-accent-color"
                value={form.accentCustom || "#22d3ee"}
                onChange={(e) => setForm((f) => ({ ...f, accentCustom: e.target.value }))}
                className="h-8 w-10 cursor-pointer rounded-md border border-[rgba(148,178,255,0.2)] bg-transparent p-0.5"
                aria-label="自定义强调色"
              />
              <Input
                data-testid="settings-input-accent-hex"
                value={form.accentCustom}
                onChange={(e) => setForm((f) => ({ ...f, accentCustom: e.target.value }))}
                placeholder="#22d3ee"
                className="mono w-32"
                maxLength={7}
              />
              <Button
                size="sm"
                data-testid="settings-btn-apply-accent-custom"
                disabled={saving === "accent"}
                onClick={() => {
                  if (!/^#[0-9a-fA-F]{6}$/.test(form.accentCustom || "")) {
                    toast.error("自定义颜色需为 #RRGGBB 格式");
                    return;
                  }
                  void patchUI({ accent: "custom", accentCustom: form.accentCustom }, "accent", "自定义颜色已应用");
                }}
              >
                应用
              </Button>
            </div>
          ) : null}
          <div className="mt-2">
            <Button variant="outline" size="sm" data-testid="settings-btn-reset-accent" disabled={saving === "accent"} onClick={resetColorTheme}>
              <RotateCcw className="size-3.5" />
              恢复默认
            </Button>
          </div>
        </Row>
      </div>

      <div className="glass-panel settings-card p-4 sm:p-5">
        <SectionTitle icon={<ImageIcon className="size-3.5" />} title="Logo 设置" desc="Logo 显示在左侧菜单/顶栏品牌与登录页（建议 32×32，SVG 格式）；网站图标显示在浏览器标签页（建议 16×16，ICO/PNG/SVG）。" />

        <Row label="Logo" hint="上传后显示在侧栏/顶栏品牌与登录页，可随时恢复默认。最大 256KB。">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex size-16 items-center justify-center overflow-hidden rounded-xl border border-dashed border-[rgba(148,178,255,0.2)] bg-[rgba(7,12,26,0.5)]">
              {form.logo ? (
                <img src={form.logo} alt="自定义 Logo" className="max-h-full max-w-full object-contain" data-testid="settings-logo-preview" />
              ) : (
                <div className="brand-mark size-10">
                  <span className="text-lg font-bold text-white">N</span>
                </div>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <input
                ref={logoInputRef}
                type="file"
                accept="image/svg+xml,image/png,image/jpeg,image/webp"
                className="hidden"
                data-testid="settings-input-logo-file"
                onChange={(e) => {
                  const f = e.target.files?.[0] || null;
                  void uploadImage("logo", f);
                  e.target.value = "";
                }}
              />
              <Button variant="outline" size="sm" data-testid="settings-btn-upload-logo" disabled={saving === "logo"} onClick={() => logoInputRef.current?.click()}>
                <Upload className="size-3.5" />
                上传 Logo
              </Button>
              <Button variant="outline" size="sm" data-testid="settings-btn-reset-logo" disabled={saving === "logo" || !form.logo} onClick={resetLogo}>
                <RotateCcw className="size-3.5" />
                恢复默认
              </Button>
            </div>
          </div>
        </Row>

        <Row label="网站图标" hint="替换浏览器标签页 favicon，刷新后保持。最大 128KB。">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex size-16 items-center justify-center overflow-hidden rounded-xl border border-dashed border-[rgba(148,178,255,0.2)] bg-[rgba(7,12,26,0.5)]">
              {form.favicon ? (
                <img src={form.favicon} alt="自定义网站图标" className="size-8 object-contain" data-testid="settings-favicon-preview" />
              ) : (
                <img src="/icon.svg" alt="默认网站图标" className="size-8 object-contain opacity-80" />
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <input
                ref={faviconInputRef}
                type="file"
                accept="image/svg+xml,image/png,image/x-icon,image/vnd.microsoft.icon,.ico"
                className="hidden"
                data-testid="settings-input-favicon-file"
                onChange={(e) => {
                  const f = e.target.files?.[0] || null;
                  void uploadImage("favicon", f);
                  e.target.value = "";
                }}
              />
              <Button variant="outline" size="sm" data-testid="settings-btn-upload-favicon" disabled={saving === "favicon"} onClick={() => faviconInputRef.current?.click()}>
                <Upload className="size-3.5" />
                上传图标
              </Button>
              <Button variant="outline" size="sm" data-testid="settings-btn-reset-favicon" disabled={saving === "favicon" || !form.favicon} onClick={resetFavicon}>
                <RotateCcw className="size-3.5" />
                恢复默认
              </Button>
            </div>
          </div>
        </Row>
      </div>

      <div className="glass-panel settings-card p-4 sm:p-5">
        <SectionTitle icon={<Sidebar className="size-3.5" />} title="侧边栏设置" desc="开启后主机侧栏支持自定义颜色方案；关闭时使用默认颜色（深色模式下关闭时侧栏配色设置不生效）。" />

        <Row label="自定义侧边栏" hint="开启后可通过下方预设配色或自定义颜色调整左侧主机栏背景色，立即生效并持久化。">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              role="switch"
              aria-checked={form.sidebarEnabled}
              data-testid="settings-switch-sidebar"
              data-state={form.sidebarEnabled ? "checked" : "unchecked"}
              onClick={() => void patchUI({ sidebarEnabled: !form.sidebarEnabled }, "sidebar", form.sidebarEnabled ? "已关闭自定义侧边栏" : "已开启自定义侧边栏")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                form.sidebarEnabled
                  ? "border-emerald-400/50 bg-emerald-400/15 text-emerald-200"
                  : "border-[rgba(148,178,255,0.18)] bg-[rgba(148,178,255,0.05)] text-slate-400",
              )}
            >
              <span className={cn("size-2 rounded-full", form.sidebarEnabled ? "bg-emerald-400" : "bg-slate-500")} />
              {form.sidebarEnabled ? "开启" : "关闭"}
            </button>
          </div>
        </Row>

        <Row label="自定义颜色方案" hint={form.sidebarEnabled ? "选择预设的颜色方案或自定义颜色，选择后立即生效。" : "请先开启「自定义侧边栏」后再选择配色。"}>
          <div className={cn("flex flex-wrap gap-2", !form.sidebarEnabled && "opacity-50")} data-testid="settings-sidebar-options">
            {SIDEBAR_PRESETS.map((p) => {
              const active = form.sidebarScheme === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  disabled={!form.sidebarEnabled || saving === "sidebar"}
                  data-testid={`settings-sidebar-${p.id}`}
                  data-active={active ? "true" : "false"}
                  onClick={() => void patchUI({ sidebarEnabled: true, sidebarScheme: p.id }, "sidebar", `侧边栏配色：${p.label}`)}
                  className={cn(
                    "relative flex h-[72px] w-[72px] flex-col items-center justify-center gap-1.5 rounded-xl border text-[11px] transition-all",
                    active && form.sidebarEnabled
                      ? "border-cyan-400/60 bg-cyan-400/10 text-slate-100"
                      : "border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.04)] text-slate-400 hover:border-cyan-400/35",
                  )}
                >
                  <span className="h-5 w-9 rounded-md border border-black/10" style={{ background: p.color }} />
                  <span>{p.label}</span>
                  {active && form.sidebarEnabled ? (
                    <span className="absolute right-1 top-1 flex size-4 items-center justify-center rounded-full bg-cyan-400 text-[#03131a]">
                      <Check className="size-2.5" strokeWidth={3} />
                    </span>
                  ) : null}
                </button>
              );
            })}
            <button
              type="button"
              disabled={!form.sidebarEnabled || saving === "sidebar"}
              data-testid="settings-sidebar-custom"
              data-active={form.sidebarScheme === "custom" ? "true" : "false"}
              onClick={() => void patchUI({ sidebarEnabled: true, sidebarScheme: "custom", sidebarCustom: form.sidebarCustom || "#0f172a" }, "sidebar", "侧边栏自定义颜色")}
              className={cn(
                "relative flex h-[72px] w-[72px] flex-col items-center justify-center gap-1.5 rounded-xl border text-[11px] transition-all",
                form.sidebarScheme === "custom" && form.sidebarEnabled
                  ? "border-cyan-400/60 bg-cyan-400/10 text-slate-100"
                  : "border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.04)] text-slate-400 hover:border-cyan-400/35",
              )}
            >
              <span className="h-5 w-9 rounded-md border border-black/10" style={{ background: form.sidebarCustom || "#0f172a" }} />
              <span>自定义</span>
            </button>
          </div>
          {form.sidebarScheme === "custom" && form.sidebarEnabled ? (
            <div className="mt-2 flex flex-wrap items-center gap-2" data-testid="settings-sidebar-custom-row">
              <input
                type="color"
                data-testid="settings-input-sidebar-color"
                value={form.sidebarCustom || "#0f172a"}
                onChange={(e) => setForm((f) => ({ ...f, sidebarCustom: e.target.value }))}
                className="h-8 w-10 cursor-pointer rounded-md border border-[rgba(148,178,255,0.2)] bg-transparent p-0.5"
                aria-label="自定义侧边栏颜色"
              />
              <Input
                data-testid="settings-input-sidebar-hex"
                value={form.sidebarCustom}
                onChange={(e) => setForm((f) => ({ ...f, sidebarCustom: e.target.value }))}
                placeholder="#0f172a"
                className="mono w-32"
                maxLength={7}
              />
              <Button
                size="sm"
                data-testid="settings-btn-apply-sidebar-custom"
                disabled={saving === "sidebar"}
                onClick={() => {
                  if (!/^#[0-9a-fA-F]{6}$/.test(form.sidebarCustom || "")) {
                    toast.error("侧边栏自定义颜色需为 #RRGGBB 格式");
                    return;
                  }
                  void patchUI({ sidebarEnabled: true, sidebarScheme: "custom", sidebarCustom: form.sidebarCustom }, "sidebar", "侧边栏颜色已应用");
                }}
              >
                应用
              </Button>
            </div>
          ) : null}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" data-testid="settings-btn-reset-sidebar" disabled={saving === "sidebar"} onClick={resetSidebar}>
              <RotateCcw className="size-3.5" />
              恢复默认
            </Button>
            <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-500">
              当前侧栏颜色：
              <span className="inline-block size-3 rounded border border-black/20" style={{ background: sidebarColor }} />
              <span className="mono">{form.sidebarEnabled ? sidebarColor : "默认"}</span>
              {!effective.authEnabled ? "（登录鉴权未启用，外观仍生效）" : ""}
            </span>
          </div>
        </Row>
      </div>

      {!effective.authEnabled ? (
        <Banner tone="info" testId="settings-ui-info">
          主题、Logo、网站图标与侧边栏配色为公开外观配置，在登录页也生效，不依赖登录鉴权。
        </Banner>
      ) : null}
    </div>
  );
}

export default AppearanceSettings;
