"use client";

import * as React from "react";
import { ListChecks, Network } from "lucide-react";
import { cn } from "@/lib/utils";
import type { HostPublic } from "@/lib/types";
import { ForwardsPanel } from "./ForwardsPanel";
import { BatchPanel } from "../batch/BatchPanel";

export interface OpsCenterProps {
  /** 可选：外部传入主机列表；不传则各面板自行请求 /api/hosts */
  hosts?: HostPublic[];
  /** 可选：通知回调 */
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
  /** 默认展示的标签页（默认 forwards） */
  initialTab?: "forwards" | "batch";
}

/**
 * 运维中心（可选组合视图）：将「端口转发」与「批量执行」合并到一个面板。
 * 外壳 ConsoleShell 默认分别挂载 ForwardsPanel / BatchPanel（nav-forwards / nav-batch）；
 * 若希望合并为单个 ops 视图，可改用本组件。
 */
export function OpsCenter({ hosts, onNotify, initialTab = "forwards" }: OpsCenterProps = {}) {
  const [tab, setTab] = React.useState<"forwards" | "batch">(initialTab);

  return (
    <div data-testid="ops-center-root" className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 border-b border-[rgba(148,178,255,0.08)] bg-[#070c1a]/60 px-4 py-2 backdrop-blur sm:px-6">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "forwards"}
          data-testid="ops-tab-forwards"
          onClick={() => setTab("forwards")}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-all",
            tab === "forwards"
              ? "bg-cyan-400/15 text-cyan-100 shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]"
              : "text-slate-400 hover:bg-white/[0.04] hover:text-slate-200",
          )}
        >
          <Network className="size-3.5" />
          端口转发
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "batch"}
          data-testid="ops-tab-batch"
          onClick={() => setTab("batch")}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-all",
            tab === "batch"
              ? "bg-cyan-400/15 text-cyan-100 shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]"
              : "text-slate-400 hover:bg-white/[0.04] hover:text-slate-200",
          )}
        >
          <ListChecks className="size-3.5" />
          批量执行
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
        {tab === "forwards" ? <ForwardsPanel hosts={hosts} onNotify={onNotify} /> : <BatchPanel hosts={hosts} onNotify={onNotify} />}
      </div>
    </div>
  );
}

export default OpsCenter;
