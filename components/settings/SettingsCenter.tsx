"use client";

import * as React from "react";
import { BellRing, DatabaseBackup, Palette, RefreshCw, Settings, Shield, SlidersHorizontal } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { normalizePublicSettings, setSystemPublicSettings } from "@/lib/system-settings";
import { Banner, type CenterEffective, type CenterSettings, type ServerTimeInfo, type SettingsSectionKey } from "@/components/settings/centerShared";
import type { OnSaved } from "@/components/settings/centerShared";
import { GeneralSettings } from "@/components/settings/GeneralSettings";
import { SecuritySettings } from "@/components/settings/SecuritySettings";
import { AppearanceSettings } from "@/components/settings/AppearanceSettings";
import { AlertSettings } from "@/components/settings/AlertSettings";
import { BackupSettings } from "@/components/settings/BackupSettings";

export interface SettingsCenterProps {
  /** 初始分区（可选，用于深链/测试） */
  initialSection?: SettingsSectionKey;
  /** 保存后通知外壳刷新（面板别名/菜单隐藏等） */
  onChanged?: (settings: CenterSettings, effective: CenterEffective) => void;
}

const SECTIONS: { id: SettingsSectionKey; label: string; icon: React.ComponentType<{ className?: string }>; testId: string; desc: string }[] = [
  { id: "general", label: "常用设置", icon: SlidersHorizontal, testId: "settings-tab-general", desc: "面板别名 / 端口 / 安全入口 / 域名 / 时间时区" },
  { id: "security", label: "安全设置", icon: Shield, testId: "settings-tab-security", desc: "安全告警 / BasicAuth / 动态口令 / 密码策略 / 授权 IP / UA" },
  { id: "ui", label: "界面设置", icon: Palette, testId: "settings-tab-ui", desc: "主题 / 颜色主题 / Logo / 网站图标 / 侧边栏" },
  { id: "alerts", label: "告警通知", icon: BellRing, testId: "settings-tab-alerts", desc: "告警任务 / Webhook 设置 / 告警日志" },
  { id: "backup", label: "备份还原", icon: DatabaseBackup, testId: "settings-tab-backup", desc: "创建 / 上传 / 下载 / 恢复数据库备份" },
];

interface CenterResponse {
  settings: CenterSettings;
  effective: CenterEffective;
  server: ServerTimeInfo;
}

const SECTION_STORAGE_KEY = "nebula:settings-center:section:v1";

function resolveInitialSection(hint?: SettingsSectionKey): SettingsSectionKey {
  const valid: SettingsSectionKey[] = ["general", "security", "ui", "alerts", "backup"];
  try {
    if (typeof window !== "undefined") {
      const q = new URLSearchParams(window.location.search).get("section");
      if (q && valid.includes(q as SettingsSectionKey)) return q as SettingsSectionKey;
      if (hint && valid.includes(hint)) return hint;
      const saved = window.localStorage.getItem(SECTION_STORAGE_KEY);
      if (saved && valid.includes(saved as SettingsSectionKey)) return saved as SettingsSectionKey;
    }
  } catch {
    /* ignore */
  }
  return hint && valid.includes(hint) ? hint : "general";
}

export function SettingsCenter({ initialSection, onChanged }: SettingsCenterProps) {
  const [section, setSectionState] = React.useState<SettingsSectionKey>(() => resolveInitialSection(initialSection));
  const setSection = React.useCallback((next: SettingsSectionKey) => {
    setSectionState(next);
    try {
      window.localStorage.setItem(SECTION_STORAGE_KEY, next);
    } catch {
      /* ignore */
    }
  }, []);
  const [data, setData] = React.useState<CenterResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [refreshing, setRefreshing] = React.useState(false);

  const load = React.useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const res = await api<CenterResponse>("/api/settings/center");
      setData(res);
      setError(null);
      setSystemPublicSettings(normalizePublicSettings(res.settings));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
      if (manual) setRefreshing(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  React.useEffect(() => {
    const onSaved = () => {
      /* 其它面板修改设置后可按需刷新；此处不重复拉取 */
    };
    void onSaved;
  }, []);

  const handleSaved = React.useCallback(
    (next: CenterSettings, effective: CenterEffective, arg3?: ServerTimeInfo | string[], warningsArg?: string[]) => {
      const serverTime = Array.isArray(arg3) ? undefined : arg3;
      const warnings = Array.isArray(arg3) ? arg3 : warningsArg;
      setData((cur) => ({
        settings: next,
        effective,
        server: serverTime || cur?.server || ({ now: new Date().toISOString(), unix: Math.floor(Date.now() / 1000), serverTime: "—", timezone: "Asia/Shanghai", tzValid: true, systemTZ: "Local", platform: "linux", canSync: false } as ServerTimeInfo),
      }));
      setSystemPublicSettings(normalizePublicSettings(next));
      try {
        window.dispatchEvent(new CustomEvent("nebula:settings-changed"));
      } catch {
        /* ignore */
      }
      onChanged?.(next, effective);
      if (warnings && warnings.length > 0 && warnings.length < 3) {
        for (const w of warnings) toast.warning("提示", { description: w });
      }
    },
    [onChanged],
  );

  if (loading && !data) {
    return (
      <div className="flex h-full items-center justify-center" data-testid="settings-center-loading">
        <Spinner label="正在加载系统设置…" />
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="space-y-3" data-testid="settings-center-error">
        <Banner tone="error">加载系统设置失败：{error}</Banner>
        <Button size="sm" variant="outline" onClick={() => void load(true)}>
          <RefreshCw className="size-3.5" /> 重试
        </Button>
      </div>
    );
  }

  if (!data) return null;

  const active = SECTIONS.find((s) => s.id === section) || SECTIONS[0];
  const eff = data.effective;

  return (
    <div className="flex h-full min-h-0 flex-col gap-3" data-testid="settings-center" data-section={section} data-auth-enabled={eff.authEnabled ? "true" : "false"}>
      {/* 顶部分区页签 */}
      <div className="glass-panel shrink-0 rounded-2xl px-2 py-2 sm:px-3" data-testid="settings-center-header">
        <div
          className="settings-tabs flex items-center gap-1 overflow-x-auto scrollbar-thin"
          role="tablist"
          aria-label="系统设置分区"
          data-testid="settings-tabs"
        >
          {SECTIONS.map((s) => {
            const Icon = s.icon;
            const activeTab = section === s.id;
            return (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={activeTab}
                data-testid={s.testId}
                data-active={activeTab ? "true" : "false"}
                onClick={() => setSection(s.id)}
                className={cn(
                  "relative inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-2 text-[13px] font-medium transition-all",
                  activeTab
                    ? "bg-gradient-to-r from-cyan-400/16 to-violet-400/10 text-cyan-50 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.32)]"
                    : "text-slate-400 hover:bg-[rgba(148,178,255,0.06)] hover:text-slate-100",
                )}
              >
                <Icon className={cn("size-3.5", activeTab ? "text-cyan-300" : "text-slate-500")} />
                <span>{s.label}</span>
                {activeTab ? (
                  <span className="absolute inset-x-2 -bottom-[5px] h-[2px] rounded-full bg-gradient-to-r from-cyan-400 via-sky-400 to-violet-400" />
                ) : null}
              </button>
            );
          })}
          <div className="ml-auto hidden shrink-0 items-center gap-2 pl-3 lg:flex">
            <Badge variant={eff.authEnabled ? "success" : "warning"} data-testid="settings-auth-badge">
              {eff.authEnabled ? "登录鉴权已启用" : "未启用登录鉴权"}
            </Badge>
            <Button variant="ghost" size="icon-sm" data-testid="settings-btn-refresh" onClick={() => void load(true)} disabled={refreshing} aria-label="刷新系统设置" title="刷新">
              <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
            </Button>
          </div>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-[rgba(148,178,255,0.08)] px-1 pt-2 text-[11px] text-slate-500">
          <span className="inline-flex items-center gap-1.5">
            <Settings className="size-3" />
            {active.desc}
          </span>
          <span className="hidden sm:inline text-slate-600">·</span>
          <span className="hidden sm:inline">面板端口 {eff.port}</span>
          {eff.restartPort ? <Badge variant="warning">新端口 {eff.restartPort} 待重启</Badge> : null}
          {eff.safeEntry ? <Badge variant="secondary">安全入口 {eff.safeEntry}</Badge> : null}
          {!eff.authEnabled ? <Badge variant="warning">安全项降级</Badge> : null}
          <Button variant="ghost" size="icon-sm" className="ml-auto size-7 lg:hidden" data-testid="settings-btn-refresh-mobile" onClick={() => void load(true)} disabled={refreshing} aria-label="刷新系统设置">
            <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
          </Button>
        </div>
      </div>

      {/* 分区内容 */}
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden pb-4 pr-0.5 scrollbar-thin" data-testid="settings-content">
        {!eff.authEnabled ? (
          <div className="mb-3 lg:hidden">
            <Banner tone="warn">当前未启用登录鉴权（NEBULA_AUTH_DISABLED=1），安全类设置可保存但不生效。</Banner>
          </div>
        ) : null}
        {section === "general" ? (
          <GeneralSettings settings={data.settings} effective={eff} serverTime={data.server} onSaved={handleSaved} />
        ) : null}
        {section === "security" ? (
          <SecuritySettings settings={data.settings} effective={eff} onSaved={handleSaved} onNavigateGeneral={() => setSection("general")} />
        ) : null}
        {section === "ui" ? <AppearanceSettings settings={data.settings} effective={eff} onSaved={handleSaved} /> : null}
        {section === "alerts" ? <AlertSettings settings={data.settings} effective={eff} onSaved={handleSaved} /> : null}
        {section === "backup" ? <BackupSettings settings={data.settings} effective={eff} onSaved={handleSaved} /> : null}
      </div>
    </div>
  );
}

export default SettingsCenter;
