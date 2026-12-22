"use client";

import * as React from "react";
import type { HostPublic } from "@/lib/types";

/**
 * 内置插件（native）面板映射：entry 名称 → React 组件。
 *
 * 每个内置插件在 Go 侧通过 builtin.Register(...) 声明
 * `contributes.panels=[{ type:"native", entry:"NginxPanel", ... }]`，
 * 宿主前端根据 entry 在此映射中查找对应组件。
 *
 * 说明：nginx 面板组件位于 `@/components/panels/nginx/NginxPanel`；使用
 * React.lazy + 容错包装（组件文件缺失或加载失败时显示中文错误占位），
 * 因此即使该模块未构建也不会导致整站构建失败。
 */

export interface NativePanelProps {
  pluginId: string;
  panelId: string;
  hosts?: HostPublic[];
  hostId?: string;
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
  onNavigate?: (view: string) => void;
  onOpenHost?: (hostId: string) => void;
  onOpenPluginPanel?: (pluginId: string, panelId?: string) => void;
}

function NativeMissing({ pluginId, entry }: { pluginId: string; entry: string }) {
  return (
    <div className="glass-panel flex h-full min-h-[320px] items-center justify-center rounded-2xl" data-testid={`native-panel-missing-${pluginId}`}>
      <div className="max-w-md px-6 text-center text-sm text-slate-400">
        <div className="mb-1 font-semibold text-slate-200">内置面板「{entry}」未找到</div>
        <div className="text-xs leading-relaxed">
          插件 <span className="font-mono text-cyan-300">{pluginId}</span> 声明了 native 面板入口 <span className="font-mono">{entry}</span>，但宿主前端尚未注册对应组件。
        </div>
      </div>
    </div>
  );
}

function lazyNative<P extends object>(
  entry: string,
  loader: () => Promise<{ default: React.ComponentType<P> }>,
): React.ComponentType<P> {
  const Comp = React.lazy(() => loader().catch(() => ({ default: (() => <NativeMissing pluginId="" entry={entry} />) as React.ComponentType<P> })));
  return function NativePanelLazy(props: P) {
    return (
      <React.Suspense
        fallback={
          <div className="glass-panel flex h-full min-h-[320px] flex-col items-center justify-center gap-3 rounded-2xl text-sm text-slate-400">
            <span className="size-6 animate-spin rounded-full border-2 border-cyan-300/30 border-t-cyan-300" />
            <span>正在加载内置面板…</span>
          </div>
        }
      >
        <Comp {...props} />
      </React.Suspense>
    );
  };
}

export interface NativePanelRegistry {
  [entry: string]: React.ComponentType<NativePanelProps>;
}

export const NATIVE_PANELS: NativePanelRegistry = {
  NginxPanel: lazyNative<NativePanelProps>("NginxPanel", () =>
    import("@/components/panels/nginx/NginxPanel").then((m) => ({
      default: m.NginxPanel as unknown as React.ComponentType<NativePanelProps>,
    })),
  ),
  MonitorCenterPanel: lazyNative<NativePanelProps>("MonitorCenterPanel", () =>
    import("@/components/panels/monitor/MonitorCenterPanel").then((m) => ({
      default: m.MonitorCenterPanel as unknown as React.ComponentType<NativePanelProps>,
    })),
  ),
  DockerManagerPanel: lazyNative<NativePanelProps>("DockerManagerPanel", () =>
    import("@/components/panels/dockermgr/DockerManagerPanel").then((m) => ({
      default: m.DockerManagerPanel as unknown as React.ComponentType<NativePanelProps>,
    })),
  ),
  NginxWizardPanel: lazyNative<NativePanelProps>("NginxWizardPanel", () =>
    import("@/components/panels/nginxwiz/NginxWizardPanel").then((m) => ({
      default: m.NginxWizardPanel as unknown as React.ComponentType<NativePanelProps>,
    })),
  ),
  NginxStatsPanel: lazyNative<NativePanelProps>("NginxStatsPanel", () =>
    import("@/components/panels/ngstats/NginxStatsPanel").then((m) => ({
      default: m.NginxStatsPanel as unknown as React.ComponentType<NativePanelProps>,
    })),
  ),
  NginxSslPanel: lazyNative<NativePanelProps>("NginxSslPanel", () =>
    import("@/components/panels/ngssl/NginxSslPanel").then((m) => ({
      default: m.NginxSslPanel as unknown as React.ComponentType<NativePanelProps>,
    })),
  ),
  AppManagerPanel: lazyNative<NativePanelProps>("AppManagerPanel", () =>
    import("@/components/panels/apphost/AppManagerPanel").then((m) => ({
      default: m.AppManagerPanel as unknown as React.ComponentType<NativePanelProps>,
    })),
  ),
  DatabaseManagerPanel: lazyNative<NativePanelProps>("DatabaseManagerPanel", () =>
    import("@/components/panels/dbmgr/DatabaseManagerPanel").then((m) => ({
      default: m.DatabaseManagerPanel as unknown as React.ComponentType<NativePanelProps>,
    })),
  ),
  CronManagerPanel: lazyNative<NativePanelProps>("CronManagerPanel", () =>
    import("@/components/panels/cronmgr/CronManagerPanel").then((m) => ({
      default: m.CronManagerPanel as unknown as React.ComponentType<NativePanelProps>,
    })),
  ),
  WenyuBotsPanel: lazyNative<NativePanelProps>("WenyuBotsPanel", () =>
    import("@/components/panels/wenyubots/WenyuBotsPanel").then((m) => ({
      default: m.WenyuBotsPanel as unknown as React.ComponentType<NativePanelProps>,
    })),
  ),
  ShieldPanel: lazyNative<NativePanelProps>("ShieldPanel", () =>
    import("@/components/panels/servershield/ShieldPanel").then((m) => ({
      default: m.ShieldPanel as unknown as React.ComponentType<NativePanelProps>,
    })),
  ),
  DeployPanel: lazyNative<NativePanelProps>("DeployPanel", () =>
    import("@/components/panels/deploy/DeployPanel").then((m) => ({
      default: ((m as { DeployPanel?: unknown; default?: unknown }).DeployPanel ?? (m as { default?: unknown }).default) as React.ComponentType<NativePanelProps>,
    })),
  ),
};

export function hasNativePanel(entry?: string): boolean {
  return Boolean(entry && NATIVE_PANELS[entry]);
}

export function getNativePanel(entry?: string): React.ComponentType<NativePanelProps> | null {
  if (!entry) return null;
  return NATIVE_PANELS[entry] || null;
}
