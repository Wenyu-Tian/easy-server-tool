"use client";

import * as React from "react";
import { Bell, Command, Cpu, Gauge, HardDrive, Menu, Palette, Radio, Search, ShieldCheck, Terminal, Wifi, WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { formatBytes, formatDateTime, formatUptime } from "@/lib/utils";
import { AccountMenu } from "@/components/auth/AccountMenu";
import { Settings } from "lucide-react";
import { useSystemPublicSettings } from "@/lib/system-settings";

export interface TopBarProps {
  hostCount: number;
  onlineCount: number;
  offlineCount: number;
  activeSessionCount: number;
  wsConnected: boolean;
  onOpenPalette: () => void;
  onOpenTerminalSettings?: () => void;
  onToggleMobileNav: () => void;
  mobileNavOpen: boolean;
  /** 鉴权启用时的管理员用户名；为空则不显示账户菜单 */
  authUser?: string | null;
  /** 退出登录 */
  onLogout?: () => void | Promise<void>;
  /** 当前会话被注销（踢下线 / 全部注销） */
  onSignedOut?: () => void;
  /** Bots 待你处理数量（>0 时在铃铛右上角显示红点徽标） */
  notificationCount?: number;
  /** 提供后铃铛变为可点击按钮（跳转到 Bots 的 Needs 列表） */
  onNotificationsClick?: () => void;
  /** 是否启用通知增强（保留兼容；未提供 onNotificationsClick 时铃铛保持不可点占位） */
  notificationsEnabled?: boolean;
  /** 打开系统设置中心 */
  onOpenSettingsCenter?: () => void;
}

interface HealthMetrics {
  hostname: string;
  uptimeSec: number;
  cpuPercent: number;
  memPercent: number;
  memUsed: number;
  memTotal: number;
  diskPercent: number;
}

export function TopBar({
  hostCount,
  onlineCount,
  offlineCount,
  activeSessionCount,
  wsConnected,
  onOpenPalette,
  onOpenTerminalSettings,
  onToggleMobileNav,
  mobileNavOpen,
  authUser,
  onLogout,
  onSignedOut,
  notificationCount = 0,
  onNotificationsClick,
  onOpenSettingsCenter,
}: TopBarProps) {
  const publicSettings = useSystemPublicSettings();
  const [now, setNow] = React.useState<string>("");
  const [tzLabel, setTzLabel] = React.useState<string>("");
  const [metrics, setMetrics] = React.useState<HealthMetrics | null>(null);

  React.useEffect(() => {
    const tick = () => {
      const d = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      setNow(`${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`);
    };
    const computeTz = () => {
      try {
        const offsetMin = -new Date().getTimezoneOffset();
        const sign = offsetMin >= 0 ? "+" : "-";
        const abs = Math.abs(offsetMin);
        const h = Math.floor(abs / 60);
        const m = abs % 60;
        return `UTC${sign}${h}${m ? `:${String(m).padStart(2, "0")}` : ""} · 本地时间`;
      } catch {
        return "本地时间";
      }
    };
    const first = window.setTimeout(() => {
      tick();
      setTzLabel(computeTz());
    }, 0);
    const id = setInterval(tick, 1000);
    return () => {
      window.clearTimeout(first);
      clearInterval(id);
    };
  }, []);

  // 轻量轮询：为顶栏提供 CPU / 内存 / 磁盘实时指标
  React.useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch("/api/dashboard/overview", { cache: "no-store", headers: { "X-Requested-With": "XMLHttpRequest" } });
        if (!res.ok) return;
        const data = (await res.json()) as {
          system?: {
            hostname?: string;
            uptimeSec?: number;
            cpuUsagePercent?: number;
            memPercent?: number;
            memUsed?: number;
            memTotal?: number;
            diskPercent?: number;
          };
          metrics?: {
            hostname?: string;
            uptimeSec?: number;
            cpuUsagePercent?: number;
            memPercent?: number;
            memUsed?: number;
            memTotal?: number;
            diskPercent?: number;
          };
        };
        const sys = data.system || data.metrics;
        if (alive && sys && typeof sys.cpuUsagePercent === "number") {
          setMetrics({
            hostname: sys.hostname || "nebula",
            uptimeSec: sys.uptimeSec || 0,
            cpuPercent: sys.cpuUsagePercent,
            memPercent: sys.memPercent || 0,
            memUsed: sys.memUsed || 0,
            memTotal: sys.memTotal || 0,
            diskPercent: sys.diskPercent || 0,
          });
        }
      } catch {
        /* 忽略：仪表盘不可用时顶栏指标保持占位 */
      }
    };
    void load();
    const id = setInterval(load, 10000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  return (
    <header className="relative z-20 flex h-14 shrink-0 items-center gap-3 border-b border-[rgba(148,178,255,0.1)] bg-[#060a16]/80 px-3 backdrop-blur-xl sm:px-4" data-testid="top-bar">
      {/* 底部发光线 */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-px bg-gradient-to-r from-transparent via-cyan-400/35 to-transparent" />

      {/* 移动端菜单 */}
      <Button
        variant="ghost"
        size="icon-sm"
        className="lg:hidden"
        onClick={onToggleMobileNav}
        aria-label={mobileNavOpen ? "关闭导航" : "打开导航"}
        aria-expanded={mobileNavOpen}
        data-testid="btn-mobile-nav"
      >
        <Menu className="size-5" />
      </Button>

      {/* 品牌 */}
      <div className="flex items-center gap-2.5" data-testid="brand">
        <div className="brand-mark size-9 overflow-hidden">
          {publicSettings.ui.logo ? (
            <img src={publicSettings.ui.logo} alt="Logo" className="size-full object-contain p-0.5" data-testid="topbar-logo" />
          ) : (
            <>
              <Terminal className="size-[18px] text-white" strokeWidth={2.4} />
              <span className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-emerald-400 ring-2 ring-[#060a16]" />
            </>
          )}
        </div>
        <div className="leading-tight">
          {publicSettings.general.alias ? (
            <div className="text-gradient max-w-[160px] truncate text-[15px] font-bold tracking-wide" data-testid="topbar-alias">
              {publicSettings.general.alias}
            </div>
          ) : (
            <div className="flex items-baseline gap-1.5">
              <span className="text-gradient text-[15px] font-bold tracking-[0.16em]">NEBULA</span>
              <span className="hidden text-[11px] font-medium tracking-[0.2em] text-slate-400 sm:inline">CONSOLE</span>
            </div>
          )}
          <div className="hidden max-w-[170px] truncate text-[10px] tracking-wide text-slate-500 md:block" data-testid="topbar-menu-title">
            {publicSettings.general.menuTitle || "星云 · SSH 终端管理控制台"}
          </div>
        </div>
      </div>

      <div className="mx-1 hidden h-7 w-px bg-[rgba(148,178,255,0.12)] md:block" />

      {/* 全局状态胶囊 */}
      <div className="hidden items-center gap-2 md:flex" data-testid="global-status">
        <div className="flex items-center gap-2 rounded-full border border-[rgba(148,178,255,0.12)] bg-[rgba(148,178,255,0.04)] px-3 py-1.5 text-xs">
          <span className={cn("status-dot", wsConnected ? "status-online" : "status-offline")} data-static={wsConnected ? "false" : "true"} />
          <span className="text-slate-300">{wsConnected ? "控制台在线" : "连接中断"}</span>
        </div>
        <div className="hidden items-center gap-2 rounded-full border border-[rgba(148,178,255,0.12)] bg-[rgba(148,178,255,0.04)] px-3 py-1.5 text-xs text-slate-300 xl:flex">
          <ShieldCheck className="size-3.5 text-emerald-400" />
          <span>主机</span>
          <span className="mono font-semibold text-slate-100 tabular-nums">{hostCount}</span>
          <span className="text-slate-600">·</span>
          <span className="inline-flex items-center gap-1 text-emerald-300">
            <Wifi className="size-3" />
            <span className="mono tabular-nums">{onlineCount}</span>
          </span>
          <span className="inline-flex items-center gap-1 text-rose-300">
            <WifiOff className="size-3" />
            <span className="mono tabular-nums">{offlineCount}</span>
          </span>
        </div>
        <div
          className={cn(
            "hidden items-center gap-2 rounded-full border px-3 py-1.5 text-xs xl:flex",
            activeSessionCount > 0
              ? "border-cyan-400/35 bg-cyan-400/10 text-cyan-200 shadow-[0_0_18px_-6px_rgba(34,211,238,0.7)]"
              : "border-[rgba(148,178,255,0.12)] bg-[rgba(148,178,255,0.04)] text-slate-400",
          )}
          data-testid="active-session-count"
        >
          <Radio className={cn("size-3.5", activeSessionCount > 0 && "animate-pulse")} />
          <span>活动会话</span>
          <span className="mono font-semibold tabular-nums">{activeSessionCount}</span>
        </div>
      </div>

      <div className="flex-1" />

      {/* 控制台主机实时指标 */}
      <div className="hidden items-center gap-3 rounded-full border border-[rgba(148,178,255,0.12)] bg-[rgba(148,178,255,0.04)] px-3.5 py-1.5 text-[11px] text-slate-300 2xl:flex" data-testid="topbar-metrics" title={metrics ? `${metrics.hostname} · 已运行 ${formatUptime(metrics.uptimeSec)}` : undefined}>
        <span className="inline-flex items-center gap-1.5" title="控制台 CPU 使用率">
          <Cpu className="size-3.5 text-cyan-300" />
          <span className="text-slate-400">CPU</span>
          <span className="mono w-9 text-right tabular-nums text-slate-100">{metrics ? `${metrics.cpuPercent.toFixed(0)}%` : "--"}</span>
        </span>
        <span className="h-3 w-px bg-[rgba(148,178,255,0.16)]" />
        <span className="inline-flex items-center gap-1.5" title="控制台内存使用率">
          <Gauge className="size-3.5 text-violet-300" />
          <span className="text-slate-400">内存</span>
          <span className="mono w-9 text-right tabular-nums text-slate-100">{metrics ? `${metrics.memPercent.toFixed(0)}%` : "--"}</span>
        </span>
        <span className="h-3 w-px bg-[rgba(148,178,255,0.16)]" />
        <span className="inline-flex items-center gap-1.5" title="控制台磁盘使用率">
          <HardDrive className="size-3.5 text-emerald-300" />
          <span className="text-slate-400">磁盘</span>
          <span className="mono w-9 text-right tabular-nums text-slate-100">{metrics ? `${metrics.diskPercent.toFixed(0)}%` : "--"}</span>
        </span>
        {metrics && metrics.memTotal > 0 && (
          <>
            <span className="h-3 w-px bg-[rgba(148,178,255,0.16)]" />
            <span className="mono text-slate-500">{formatBytes(metrics.memUsed)} / {formatBytes(metrics.memTotal)}</span>
          </>
        )}
      </div>

      {/* 系统设置中心入口 */}
      {onOpenSettingsCenter && (
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onOpenSettingsCenter}
          data-testid="btn-open-settings-center"
          aria-label="系统设置"
          title="系统设置（面板 / 安全 / 界面 / 告警 / 备份）"
          className="size-9 text-slate-300 hover:text-cyan-200"
        >
          <Settings className="size-4" />
        </Button>
      )}

      {/* 终端外观设置入口（全局可用，无需先打开终端标签） */}
      {onOpenTerminalSettings && (
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onOpenTerminalSettings}
          data-testid="btn-open-terminal-settings"
          aria-label="终端外观设置"
          title="终端外观设置（字体 / 主题 / 光标）"
          className="size-9 text-slate-300 hover:text-cyan-200"
        >
          <Palette className="size-4" />
        </Button>
      )}

      {/* 命令面板触发器 */}
      <button
        type="button"
        onClick={onOpenPalette}
        data-testid="cdp-trigger"
        className="group hidden h-9 items-center gap-2 rounded-lg border border-[rgba(148,178,255,0.14)] bg-[rgba(7,12,26,0.6)] px-3 text-xs text-slate-400 transition-all hover:border-cyan-400/40 hover:text-slate-200 sm:flex"
        aria-label="打开命令面板"
        title="全局命令面板"
      >
        <Search className="size-3.5 text-slate-500 transition-colors group-hover:text-cyan-300" />
        <span className="hidden lg:inline">搜索主机或跳转页面…</span>
        <span className="lg:hidden">命令</span>
        <span className="ml-2 inline-flex items-center gap-0.5">
          <kbd className="kbd">Ctrl</kbd>
          <kbd className="kbd">K</kbd>
        </span>
      </button>
      <Button variant="ghost" size="icon-sm" className="sm:hidden" onClick={onOpenPalette} aria-label="打开命令面板" data-testid="cdp-trigger-mobile">
        <Command className="size-4" />
      </Button>

      {/* 时钟 */}
      <div className="hidden flex-col items-end leading-none lg:flex" title={formatDateTime(new Date())}>
        <span className="mono text-sm font-semibold tabular-nums tracking-wider text-slate-100" data-testid="topbar-clock">{now || "--:--:--"}</span>
        <span className="mt-1 text-[10px] text-slate-500">{tzLabel || "本地时间"}</span>
      </div>
      {authUser && onLogout && onSignedOut ? (
        <AccountMenu userName={authUser} onLogout={onLogout} onSignedOut={onSignedOut} onOpenSettings={onOpenSettingsCenter} />
      ) : null}
      {onNotificationsClick ? (
        <button
          type="button"
          data-testid="topbar-bell"
          onClick={onNotificationsClick}
          title={notificationCount ? `Bots 待你处理 ${notificationCount} 项` : "通知"}
          aria-label="通知"
          className="relative hidden size-8 items-center justify-center rounded-full border border-[rgba(148,178,255,0.14)] bg-[rgba(148,178,255,0.05)] text-slate-400 transition-colors hover:border-cyan-400/40 hover:text-cyan-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 sm:flex"
        >
          <Bell className="size-3.5" />
          {notificationCount > 0 && (
            <span
              data-testid="topbar-bell-badge"
              data-count={notificationCount}
              className="absolute -right-0.5 -top-0.5 flex min-w-[16px] items-center justify-center rounded-full bg-rose-500 px-1 text-[10px] font-semibold leading-4 text-white shadow-[0_0_8px_rgba(244,63,94,0.7)]"
            >
              {notificationCount > 99 ? "99+" : notificationCount}
            </span>
          )}
        </button>
      ) : (
        <div
          className="hidden size-8 items-center justify-center rounded-full border border-[rgba(148,178,255,0.14)] bg-[rgba(148,178,255,0.05)] text-slate-400 sm:flex"
          title="通知"
        >
          <Bell className="size-3.5" />
        </div>
      )}
    </header>
  );
}
