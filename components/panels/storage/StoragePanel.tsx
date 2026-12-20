"use client";

import * as React from "react";
import { EmptyState } from "@/components/ui/empty-state";
import type { HostPublic } from "@/lib/types";

// 占位组件：真实功能面板就绪后由对应模块覆盖此文件（保持导出名与 props 不变）。
export interface StoragePanelProps {
  hosts?: HostPublic[];
  hostId?: string;
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

export function StoragePanel(_props: StoragePanelProps = {}) {
  return (
    <div className="glass-panel flex h-full min-h-[360px] items-center justify-center rounded-2xl">
      <EmptyState icon={<span className="text-2xl">⏳</span>} title="网盘模块加载中" description="该功能面板正在初始化，请稍候刷新页面。" />
    </div>
  );
}

export default StoragePanel;
