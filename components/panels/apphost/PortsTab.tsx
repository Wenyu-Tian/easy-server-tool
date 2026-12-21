"use client";

import * as React from "react";
import { AlertTriangle, Boxes, Globe, Loader2, Network, RefreshCw, Search, Server } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import { type PortInfo } from "./types";

export interface PortsTabProps {
  ports: PortInfo[];
  loading: boolean;
  error: string | null;
  checkedAt?: string;
  onRefresh: () => void;
  onOpenApp?: (name: string) => void;
}

function ownsPort(p: PortInfo): boolean {
  return p.managed === true || Boolean(p.unit && p.unit.startsWith("nebula-app-"));
}

export function PortsTab({ ports, loading, error, checkedAt, onRefresh, onOpenApp }: PortsTabProps) {
  const [query, setQuery] = React.useState("");
  const [onlyManaged, setOnlyManaged] = React.useState(false);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return ports.filter((p) => {
      if (onlyManaged && !ownsPort(p)) return false;
      if (!q) return true;
      return [String(p.port), p.addr, p.process, p.unit, p.app, p.pid ? String(p.pid) : ""]
        .some((s) => (s || "").toLowerCase().includes(q));
    });
  }, [ports, query, onlyManaged]);

  const managedCount = ports.filter(ownsPort).length;

  return (
    <div className="space-y-3" data-testid="apps-ports-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-[240px]">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索端口、进程、unit 或应用…"
              aria-label="搜索端口"
              data-testid="input-ports-search"
              className="h-8 pl-8 text-xs"
            />
          </div>
          <button
            type="button"
            data-testid="btn-ports-only-managed"
            aria-pressed={onlyManaged}
            onClick={() => setOnlyManaged((v) => !v)}
            className={cn(
              "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[11px] font-medium transition-all",
              onlyManaged
                ? "border-cyan-400/45 bg-cyan-400/10 text-cyan-100"
                : "border-white/[0.09] bg-white/[0.02] text-slate-400 hover:border-white/[0.2] hover:text-slate-200",
            )}
          >
            <Boxes className="size-3.5" />
            仅托管应用
            <span className="mono rounded-full bg-white/[0.07] px-1.5 py-px text-[10px]">{managedCount}</span>
          </button>
        </div>
        <div className="flex items-center gap-2">
          <span className="mono hidden text-[10.5px] text-slate-500 sm:inline" data-testid="ports-summary">
            共 {ports.length} 个监听端口 · {managedCount} 个关联托管应用
          </span>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-8 gap-1.5 text-[11px]"
            data-testid="btn-ports-refresh"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            刷新端口
          </Button>
        </div>
      </div>

      {error ? (
        <div className="flex items-start gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200" data-testid="apps-ports-error">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      ) : null}

      {loading && ports.length === 0 ? (
        <div className="glass-subtle flex min-h-[220px] items-center justify-center gap-2 rounded-2xl text-xs text-slate-400">
          <Loader2 className="size-4 animate-spin text-cyan-300" />
          正在探测监听端口（ss -ltnp）…
        </div>
      ) : ports.length === 0 && !error ? (
        <EmptyState
          compact
          icon={<Network className="size-6" />}
          title="未检测到监听端口"
          description="目标主机当前没有处于 LISTEN 状态的 TCP 端口，或 ss 命令不可用。"
          className="glass-subtle rounded-2xl"
        />
      ) : filtered.length === 0 ? (
        <div className="glass-subtle rounded-2xl px-4 py-10 text-center text-xs text-slate-500">没有匹配当前筛选条件的端口</div>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-white/[0.07] bg-[#080e1e]/60">
          <div className="scrollbar-thin overflow-x-auto">
            <table className="w-full min-w-[560px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-white/[0.07] text-[10.5px] uppercase tracking-wide text-slate-500">
                  <th className="px-3 py-2.5 font-medium">地址</th>
                  <th className="px-3 py-2.5 font-medium">端口</th>
                  <th className="px-3 py-2.5 font-medium">进程</th>
                  <th className="px-3 py-2.5 font-medium">PID</th>
                  <th className="px-3 py-2.5 font-medium">关联应用 / systemd 单元</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((p, i) => {
                  const managed = ownsPort(p);
                  const port = p.port;
                  return (
                    <tr
                      key={`${p.addr}:${p.port}:${p.pid || 0}:${i}`}
                      data-testid={`port-row-${port}-${p.addr.replace(/[^a-zA-Z0-9]/g, "_")}`}
                      data-port={port}
                      data-managed={managed ? "true" : "false"}
                      data-app={p.app || ""}
                      className={cn(
                        "border-b border-white/[0.04] transition-colors last:border-b-0",
                        managed ? "bg-cyan-400/[0.045] hover:bg-cyan-400/[0.08]" : "hover:bg-white/[0.025]",
                      )}
                    >
                      <td className="mono whitespace-nowrap px-3 py-2 text-[11px] text-slate-300">
                        <span className="inline-flex items-center gap-1.5">
                          <Globe className="size-3 text-slate-500" />
                          {p.addr || "*"}
                        </span>
                      </td>
                      <td className="px-3 py-2">
                        <span
                          className={cn(
                            "mono inline-flex items-center rounded-md px-1.5 py-0.5 text-[11px] font-semibold ring-1 ring-inset",
                            managed
                              ? "bg-cyan-400/10 text-cyan-200 ring-cyan-400/30"
                              : "bg-white/[0.04] text-slate-200 ring-white/[0.08]",
                          )}
                        >
                          {port}
                        </span>
                      </td>
                      <td className="mono whitespace-nowrap px-3 py-2 text-[11px] text-slate-300">{p.process || "-"}</td>
                      <td className="mono whitespace-nowrap px-3 py-2 text-[11px] text-slate-400">{p.pid || "-"}</td>
                      <td className="px-3 py-2">
                        {managed && p.app ? (
                          <div className="flex min-w-0 flex-col gap-0.5">
                            <button
                              type="button"
                              onClick={() => onOpenApp?.(p.app || "")}
                              className="group inline-flex max-w-full items-center gap-1.5 self-start rounded-md border border-cyan-400/25 bg-cyan-400/[0.08] px-1.5 py-0.5 text-[11px] text-cyan-100 transition-colors hover:border-cyan-400/50 hover:bg-cyan-400/[0.15]"
                              title={`查看应用 ${p.app} 日志`}
                            >
                              <Boxes className="size-3 shrink-0 text-cyan-300" />
                              <span className="truncate font-medium">{p.app}</span>
                            </button>
                            {p.unit ? (
                              <span className="mono truncate text-[10px] text-slate-500" title={p.unit}>
                                {p.unit}
                              </span>
                            ) : null}
                          </div>
                        ) : p.unit ? (
                          <span className="mono inline-flex max-w-full items-center gap-1.5 truncate text-[11px] text-slate-400">
                            <Server className="size-3 shrink-0 text-slate-500" />
                            {p.unit}
                          </span>
                        ) : (
                          <span className="text-[11px] text-slate-600">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-slate-500">
        <span>数据来源：<span className="mono text-slate-400">ss -ltnp</span> + <span className="mono text-slate-400">/proc/&lt;pid&gt;/cgroup</span>（映射到 nebula-app-*.service 或系统单元）</span>
        {checkedAt ? <span className="mono">最近探测 {new Date(checkedAt).toLocaleTimeString("zh-CN", { hour12: false })}</span> : null}
      </div>
    </div>
  );
}

export default PortsTab;
