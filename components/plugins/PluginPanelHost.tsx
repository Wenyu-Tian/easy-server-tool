"use client";

import * as React from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { HostPublic } from "@/lib/types";
import { PluginFrame, type PluginFrameHandle } from "./PluginFrame";
import { getNativePanel } from "./nativePanels";

export interface PluginPanelHostProps {
  pluginId: string;
  panelId: string;
  title?: string;
  type: "iframe" | "native" | string;
  entry?: string;
  hosts?: HostPublic[];
  hostId?: string;
  theme?: "dark" | "light";
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
  onNavigate?: (view: string) => void;
  onOpenHost?: (hostId: string) => void;
  onOpenPluginPanel?: (pluginId: string, panelId?: string) => void;
}

/**
 * 插件面板宿主：根据 panel.type 渲染
 *   - iframe：<PluginFrame>（沙箱 iframe + postMessage 桥）
 *   - native：components/plugins/nativePanels.tsx 中映射的内置 React 组件
 */
export function PluginPanelHost({
  pluginId,
  panelId,
  title,
  type,
  entry,
  hosts,
  hostId,
  theme = "dark",
  onNotify,
  onNavigate,
  onOpenHost,
  onOpenPluginPanel,
}: PluginPanelHostProps) {
  const frameRef = React.useRef<PluginFrameHandle | null>(null);
  if (type === "native") {
    const Native = getNativePanel(entry);
    if (!Native) {
      return (
        <div className="glass-panel flex h-full min-h-[320px] items-center justify-center rounded-2xl" data-testid={`plugin-panel-missing-${pluginId}-${panelId}`}>
          <div className="flex max-w-md flex-col items-center gap-3 px-6 text-center">
            <span className="flex size-12 items-center justify-center rounded-2xl border border-amber-400/30 bg-amber-500/10 text-amber-300">
              <AlertTriangle className="size-6" />
            </span>
            <div className="space-y-1">
              <div className="text-sm font-semibold text-slate-100">内置面板暂不可用</div>
              <div className="text-xs leading-relaxed text-slate-400">
                插件「{pluginId}」声明了内置面板入口「{entry || "（空）"}」，但宿主前端尚未实现该组件。
              </div>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div className="h-full min-h-0" data-testid={`plugin-panel-${pluginId}-${panelId}`}>
        <Native
          pluginId={pluginId}
          panelId={panelId}
          hosts={hosts}
          hostId={hostId}
          onNotify={onNotify}
          onNavigate={onNavigate}
          onOpenHost={onOpenHost}
          onOpenPluginPanel={onOpenPluginPanel}
        />
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-2" data-testid={`plugin-panel-${pluginId}-${panelId}`}>
      <div className="flex shrink-0 items-center justify-between gap-2 px-0.5">
        <div className="min-w-0 text-xs text-slate-400">
          <span className="font-medium text-slate-200">{title || panelId}</span>
          <span className="mx-1.5 text-slate-600">·</span>
          <span className="font-mono text-[11px] text-slate-500">{pluginId}</span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 gap-1.5 px-2 text-xs text-slate-400 hover:text-cyan-200"
          onClick={() => frameRef.current?.reload()}
          data-testid={`btn-plugin-frame-reload-${pluginId}`}
        >
          <RefreshCw className="size-3.5" />
          重新加载
        </Button>
      </div>
      <div className="min-h-0 flex-1">
        <PluginFrame
          ref={frameRef}
          pluginId={pluginId}
          entry={entry}
          title={title}
          theme={theme}
          onNotify={onNotify}
          onNavigate={onNavigate}
        />
      </div>
    </div>
  );
}

export default PluginPanelHost;
