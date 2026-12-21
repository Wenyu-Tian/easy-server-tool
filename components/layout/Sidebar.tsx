"use client";

import * as React from "react";
import { Activity, ChevronDown, ChevronRight, Download, Files, FolderInput, FolderOpen, KeyRound, Layers, Pencil, Plus, Search, Server, Terminal, Trash2, Upload, Wifi, WifiOff, X, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { cn, formatRelativeTime } from "@/lib/utils";
import type { HostPublic } from "@/lib/types";
import { useUiPref } from "@/lib/ui-prefs";

export interface SidebarProps {
  hosts: HostPublic[];
  loading: boolean;
  error: string | null;
  selectedHostId: string | null;
  openHostIds: string[];
  testingIds: Set<string>;
  onSelectHost: (host: HostPublic) => void;
  onConnect: (host: HostPublic) => void;
  onFiles: (host: HostPublic) => void;
  onTest: (host: HostPublic) => void;
  onEdit: (host: HostPublic) => void;
  onDelete: (host: HostPublic) => void;
  /** 右键主机项：打开自定义主机右键菜单（由 ConsoleShell 提供，复用 HostContextMenu） */
  onHostContextMenu?: (host: HostPublic, event: React.MouseEvent<HTMLElement>) => void;
  onAdd: () => void;
  onRetry: () => void;
  onRefresh: () => void;
  /** 体验增强：导入 SSH 配置 / 导出主机 / 导入主机备份（缺省时不显示对应入口） */
  onImportHosts?: () => void;
  onExportHosts?: () => void;
  onImportBackup?: () => void;
}

type StatusFilter = "all" | "online" | "offline" | "unknown";

export function Sidebar({
  hosts,
  loading,
  error,
  selectedHostId,
  openHostIds,
  testingIds,
  onSelectHost,
  onConnect,
  onFiles,
  onTest,
  onEdit,
  onDelete,
  onHostContextMenu,
  onAdd,
  onRetry,
  onRefresh,
  onImportHosts,
  onExportHosts,
  onImportBackup,
}: SidebarProps) {
  // 搜索词不持久化；筛选与分组折叠持久化到 settings.ui.sidebar
  const [query, setQuery] = React.useState("");
  const [groupPref, setGroupPref] = useUiPref<string>("sidebar.group", "__all__");
  const [statusPref, setStatusPref] = useUiPref<StatusFilter>("sidebar.statusFilter", "all");
  const [collapsedPref, setCollapsedPref] = useUiPref<Record<string, boolean>>("sidebar.collapsedGroups", {});
  const group = typeof groupPref === "string" && groupPref ? groupPref : "__all__";
  const setGroup = React.useCallback(
    (next: string) => {
      setGroupPref(next);
    },
    [setGroupPref],
  );
  const statusFilter: StatusFilter =
    statusPref === "online" || statusPref === "offline" || statusPref === "unknown" || statusPref === "all" ? statusPref : "all";
  const setStatusFilter = React.useCallback(
    (next: StatusFilter) => {
      setStatusPref(next);
    },
    [setStatusPref],
  );
  const collapsed = React.useMemo<Record<string, boolean>>(
    () => (collapsedPref && typeof collapsedPref === "object" && !Array.isArray(collapsedPref) ? collapsedPref : {}),
    [collapsedPref],
  );
  const setCollapsed = React.useCallback(
    (updater: (prev: Record<string, boolean>) => Record<string, boolean>) => {
      const prev = collapsedPref && typeof collapsedPref === "object" && !Array.isArray(collapsedPref) ? collapsedPref : {};
      setCollapsedPref(updater(prev));
    },
    [collapsedPref, setCollapsedPref],
  );

  const groups = React.useMemo(() => {
    const map = new Map<string, number>();
    for (const h of hosts) {
      const g = h.group || "未分组";
      map.set(g, (map.get(g) || 0) + 1);
    }
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0], "zh-CN"));
  }, [hosts]);

  // 当前选中的分组消失时回退到全部（渲染期推导，避免 effect 内 setState）
  const effectiveGroup = group !== "__all__" && !groups.some(([g]) => g === group) ? "__all__" : group;

  const stats = React.useMemo(() => {
    let online = 0;
    let offline = 0;
    let unknown = 0;
    for (const h of hosts) {
      if (h.lastStatus === "online") online++;
      else if (h.lastStatus === "offline") offline++;
      else unknown++;
    }
    return { online, offline, unknown, total: hosts.length };
  }, [hosts]);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return hosts.filter((h) => {
      if (effectiveGroup !== "__all__" && (h.group || "未分组") !== effectiveGroup) return false;
      if (statusFilter !== "all" && (h.lastStatus || "unknown") !== statusFilter) return false;
      if (!q) return true;
      return [h.name, h.host, h.username, String(h.port), h.group, h.notes].some((v) => String(v || "").toLowerCase().includes(q));
    });
  }, [hosts, query, effectiveGroup, statusFilter]);

  const visibleGroups = React.useMemo(() => {
    const map = new Map<string, HostPublic[]>();
    for (const h of filtered) {
      const g = h.group || "未分组";
      if (!map.has(g)) map.set(g, []);
      map.get(g)!.push(h);
    }
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0], "zh-CN"));
  }, [filtered]);

  const hasFilter = query.trim() !== "" || effectiveGroup !== "__all__" || statusFilter !== "all";

  return (
    <aside className="relative z-10 flex h-full min-h-0 flex-col border-r border-[rgba(148,178,255,0.1)] bg-[#070c1a]/85 backdrop-blur-xl" data-testid="sidebar-hosts">
      {/* 标题 + 添加 */}
      <div className="flex items-center justify-between gap-2 px-4 pb-3 pt-4">
        <div className="flex items-center gap-2">
          <Layers className="size-4 text-cyan-300" />
          <h2 className="text-sm font-semibold tracking-wide text-slate-100">主机列表</h2>
          <Badge variant="secondary" className="mono px-1.5 py-0 text-[10px] tabular-nums" data-testid="sidebar-host-count">
            {hosts.length}
          </Badge>
        </div>
        <div className="flex items-center gap-1">
          {onImportHosts ? (
            <button
              type="button"
              onClick={onImportHosts}
              data-testid="btn-import-hosts"
              title="导入 SSH 配置（~/.ssh/config 批量导入）"
              aria-label="导入 SSH 配置"
              className="inline-flex size-8 items-center justify-center rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.06)] text-slate-300 transition-colors hover:border-cyan-400/45 hover:bg-cyan-400/12 hover:text-cyan-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
            >
              <FolderInput className="size-3.5" />
            </button>
          ) : null}
          <Button size="sm" onClick={onAdd} data-testid="btn-add-host" className="h-8 gap-1 px-2.5 text-xs">
            <Plus className="size-3.5" />
            添加主机
          </Button>
        </div>
      </div>

      {/* 状态总览小条 */}
      <div className="mx-4 mb-3 grid grid-cols-3 gap-1.5">
        <button
          type="button"
          onClick={() => setStatusFilter(statusFilter === "online" ? "all" : "online")}
          className={cn(
            "group flex flex-col items-start rounded-lg border px-2.5 py-1.5 text-left transition-all",
            statusFilter === "online"
              ? "border-emerald-400/50 bg-emerald-400/12"
              : "border-[rgba(148,178,255,0.1)] bg-[rgba(148,178,255,0.03)] hover:border-emerald-400/30",
          )}
          title="筛选在线主机"
        >
          <span className="flex items-center gap-1.5 text-[10px] text-slate-400">
            <Wifi className="size-3 text-emerald-400" /> 在线
          </span>
          <span className="mono mt-0.5 text-base font-semibold leading-none text-emerald-300 tabular-nums">{stats.online}</span>
        </button>
        <button
          type="button"
          onClick={() => setStatusFilter(statusFilter === "offline" ? "all" : "offline")}
          className={cn(
            "group flex flex-col items-start rounded-lg border px-2.5 py-1.5 text-left transition-all",
            statusFilter === "offline"
              ? "border-rose-400/50 bg-rose-400/12"
              : "border-[rgba(148,178,255,0.1)] bg-[rgba(148,178,255,0.03)] hover:border-rose-400/30",
          )}
          title="筛选离线主机"
        >
          <span className="flex items-center gap-1.5 text-[10px] text-slate-400">
            <WifiOff className="size-3 text-rose-400" /> 离线
          </span>
          <span className="mono mt-0.5 text-base font-semibold leading-none text-rose-300 tabular-nums">{stats.offline}</span>
        </button>
        <button
          type="button"
          onClick={() => setStatusFilter(statusFilter === "unknown" ? "all" : "unknown")}
          className={cn(
            "group flex flex-col items-start rounded-lg border px-2.5 py-1.5 text-left transition-all",
            statusFilter === "unknown"
              ? "border-slate-400/50 bg-slate-400/12"
              : "border-[rgba(148,178,255,0.1)] bg-[rgba(148,178,255,0.03)] hover:border-slate-400/30",
          )}
          title="筛选未检测主机"
        >
          <span className="flex items-center gap-1.5 text-[10px] text-slate-400">
            <Activity className="size-3 text-slate-400" /> 未检测
          </span>
          <span className="mono mt-0.5 text-base font-semibold leading-none text-slate-300 tabular-nums">{stats.unknown}</span>
        </button>
      </div>

      {/* 搜索框 */}
      <div className="px-4">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索名称、地址、用户、分组…"
            className="h-8 pl-8 pr-8 text-xs"
            data-testid="sidebar-search"
            aria-label="搜索主机"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-500 hover:text-slate-200"
              aria-label="清空搜索"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* 分组筛选 */}
      {groups.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-1.5 px-4">
          <button
            type="button"
            onClick={() => setGroup("__all__")}
            className={cn(
              "rounded-full border px-2.5 py-0.5 text-[11px] transition-colors",
              effectiveGroup === "__all__"
                ? "border-cyan-400/50 bg-cyan-400/15 text-cyan-100"
                : "border-[rgba(148,178,255,0.14)] bg-transparent text-slate-400 hover:border-cyan-400/35 hover:text-cyan-200",
            )}
            data-testid="group-filter-all"
          >
            全部 {hosts.length}
          </button>
          {groups.map(([g, count]) => (
            <button
              key={g}
              type="button"
              onClick={() => setGroup(g)}
              data-testid={`group-filter-${g}`}
              className={cn(
                "inline-flex max-w-full items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] transition-colors",
                effectiveGroup === g
                  ? "border-violet-400/55 bg-violet-400/15 text-violet-100"
                  : "border-[rgba(148,178,255,0.14)] bg-transparent text-slate-400 hover:border-violet-400/40 hover:text-violet-200",
              )}
            >
              <span className="truncate">{g}</span>
              <span className="mono opacity-70">{count}</span>
            </button>
          ))}
        </div>
      )}

      <div className="mx-4 mt-3 hairline" />

      {/* 主机列表 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5 scrollbar-thin" data-testid="sidebar-host-list">
        {loading && hosts.length === 0 ? (
          <div className="space-y-2 p-1">
            {[0, 1, 2].map((i) => (
              <div key={i} className="skeleton h-[62px] rounded-xl" />
            ))}
          </div>
        ) : error ? (
          <div className="mx-1 mt-4 rounded-xl border border-rose-400/25 bg-rose-500/10 p-4 text-center">
            <p className="text-sm text-rose-200">加载主机失败</p>
            <p className="mt-1 text-xs text-rose-300/80">{error}</p>
            <Button variant="outline" size="sm" onClick={onRetry} className="mt-3">
              重试
            </Button>
          </div>
        ) : hosts.length === 0 ? (
          <div className="mx-1 mt-6 flex flex-col items-center rounded-xl border border-dashed border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.02)] px-3 py-6 text-center" data-testid="sidebar-empty">
            <div className="icon-tile size-11 rounded-xl text-cyan-300">
              <Server className="size-5" />
            </div>
            <p className="mt-3 text-sm font-medium text-slate-200">还没有 SSH 主机</p>
            <p className="mt-1 text-xs leading-relaxed text-slate-500">添加第一台服务器，开始远程终端管理</p>
            <Button size="sm" onClick={onAdd} className="mt-3 h-8 gap-1 text-xs">
              <Plus className="size-3.5" />
              添加主机
            </Button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="mx-1 mt-6 flex flex-col items-center rounded-xl border border-dashed border-[rgba(148,178,255,0.14)] px-3 py-6 text-center" data-testid="sidebar-no-match">
            <Search className="size-6 text-slate-600" />
            <p className="mt-2 text-sm text-slate-300">没有匹配的主机</p>
            <p className="mt-1 text-xs text-slate-500">尝试调整搜索关键词或筛选项</p>
            {hasFilter && (
              <Button
                variant="outline"
                size="sm"
                className="mt-3 h-7 text-xs"
                onClick={() => {
                  setQuery("");
                  setGroup("__all__");
                  setStatusFilter("all");
                }}
              >
                清除筛选
              </Button>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {visibleGroups.map(([g, list]) => {
              const isCollapsed = Boolean(collapsed[g]) && effectiveGroup === "__all__" && !query;
              return (
                <div key={g}>
                  {effectiveGroup === "__all__" ? (
                    <button
                      type="button"
                      onClick={() => setCollapsed((c) => ({ ...c, [g]: !c[g] }))}
                      data-testid={`sidebar-group-toggle-${g}`}
                      data-collapsed={isCollapsed ? "true" : "false"}
                      aria-expanded={!isCollapsed}
                      className="mb-1 flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium uppercase tracking-wider text-slate-500 transition-colors hover:text-slate-300"
                    >
                      {isCollapsed ? <ChevronRight className="size-3" /> : <ChevronDown className="size-3" />}
                      <FolderOpen className="size-3 text-violet-300/70" />
                      <span className="truncate">{g}</span>
                      <span className="mono ml-auto rounded-full bg-[rgba(148,178,255,0.08)] px-1.5 text-[10px] tabular-nums">{list.length}</span>
                    </button>
                  ) : null}
                  {!isCollapsed && (
                    <div className="space-y-1.5">
                      {list.map((h) => {
                        const status = h.lastStatus || "unknown";
                        const dot = status === "online" ? "status-online" : status === "offline" ? "status-offline" : "status-unknown";
                        const selected = selectedHostId === h.id;
                        const isOpen = openHostIds.includes(h.id);
                        const testing = testingIds.has(h.id);
                        return (
                          <div
                            key={h.id}
                            role="button"
                            tabIndex={0}
                            onClick={() => onSelectHost(h)}
                            onDoubleClick={() => onConnect(h)}
                            onContextMenu={(e) => {
                              if (!onHostContextMenu) return;
                              e.preventDefault();
                              e.stopPropagation();
                              onHostContextMenu(h, e);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") onConnect(h);
                              else if (e.key === " ") {
                                e.preventDefault();
                                onSelectHost(h);
                              }
                            }}
                            data-testid={`host-item-${h.id}`}
                            title={`${h.name}\n${h.username}@${h.host}:${h.port}\n双击打开终端`}
                            className={cn(
                              "group relative flex cursor-pointer items-center gap-2.5 rounded-xl border px-2.5 py-2 outline-none transition-all duration-200",
                              selected
                                ? "border-cyan-400/45 bg-gradient-to-r from-cyan-400/12 to-violet-400/[0.06] shadow-[0_0_24px_-12px_rgba(34,211,238,0.8)]"
                                : "border-transparent bg-[rgba(148,178,255,0.025)] hover:border-[rgba(148,178,255,0.16)] hover:bg-[rgba(148,178,255,0.06)]",
                            )}
                          >
                            {selected && <span className="absolute left-0 top-1/2 h-6 w-[2px] -translate-y-1/2 rounded-r bg-cyan-300 shadow-[0_0_8px_rgba(34,211,238,0.9)]" />}
                            <div
                              className="relative flex size-8 shrink-0 items-center justify-center rounded-lg border"
                              style={{
                                color: h.color,
                                borderColor: `${h.color}44`,
                                background: `${h.color}14`,
                              }}
                            >
                              <Server className="size-3.5" />
                              <span className={cn("absolute -bottom-0.5 -right-0.5 status-dot !size-[7px] ring-2 ring-[#0a1022]", dot)} data-static={status === "online" ? "false" : "true"} />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate text-[13px] font-medium text-slate-100">{h.name}</span>
                                {isOpen && (
                                  <span
                                    className="inline-flex shrink-0 items-center gap-0.5 rounded bg-cyan-400/15 px-1 py-px text-[9px] font-medium leading-tight text-cyan-300"
                                    title="该主机有活动中的终端会话"
                                  >
                                    <Terminal className="size-2.5 shrink-0" />
                                    <span className="whitespace-nowrap">活动</span>
                                  </span>
                                )}
                                {h.hostKeyStatus === "mismatch" && (
                                  <span
                                    className="inline-flex shrink-0 items-center rounded border border-rose-400/40 bg-rose-500/15 px-1 py-px text-[9px] font-medium leading-tight text-rose-200"
                                    title="主机密钥指纹不匹配！可能存在中间人攻击"
                                    data-testid={`host-key-badge-${h.id}`}
                                  >
                                    密钥不匹配
                                  </span>
                                )}
                                {h.hostKeyStatus === "pending" && (
                                  <span
                                    className="inline-flex shrink-0 items-center rounded border border-amber-400/40 bg-amber-400/15 px-1 py-px text-[9px] font-medium leading-tight text-amber-200"
                                    title="主机密钥尚未信任，请在主机设置中批准"
                                    data-testid={`host-key-badge-${h.id}`}
                                  >
                                    待信任
                                  </span>
                                )}
                              </div>
                              <div className="mono mt-0.5 truncate text-[11px] text-slate-500">
                                {h.username}@{h.host}
                                <span className="text-slate-600">:{h.port}</span>
                              </div>
                            </div>
                            {/* 悬停操作：默认收起不占位，悬停/聚焦时以浮层展开，保证主机名完整可见 */}
                            <div
                              data-testid={`host-item-actions-${h.id}`}
                              className="host-item-actions pointer-events-none absolute right-1.5 top-1/2 z-10 flex -translate-y-1/2 items-center gap-0.5 rounded-lg border border-[rgba(148,178,255,0.16)] bg-[#0b1226]/95 px-0.5 py-0.5 opacity-0 shadow-[0_8px_24px_-8px_rgba(0,0,0,0.8)] backdrop-blur-md transition-opacity duration-150 group-focus-within:pointer-events-auto group-focus-within:opacity-100"
                            >
                              <button
                                type="button"
                                title="打开终端"
                                aria-label={`连接 ${h.name}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onConnect(h);
                                }}
                                data-testid={`host-item-connect-${h.id}`}
                                className="rounded-md p-1.5 text-slate-400 transition-colors hover:bg-cyan-400/15 hover:text-cyan-200"
                              >
                                <Terminal className="size-3.5" />
                              </button>
                              <button
                                type="button"
                                title="文件管理"
                                aria-label={`打开 ${h.name} 文件管理`}
                                data-testid={`host-item-files-${h.id}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onFiles(h);
                                }}
                                className="rounded-md p-1.5 text-slate-400 transition-colors hover:bg-violet-400/15 hover:text-violet-200"
                              >
                                <Files className="size-3.5" />
                              </button>
                              <button
                                type="button"
                                title="测试连接"
                                aria-label={`测试 ${h.name}`}
                                data-testid={`host-item-test-${h.id}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onTest(h);
                                }}
                                className="rounded-md p-1.5 text-slate-400 transition-colors hover:bg-emerald-400/15 hover:text-emerald-200"
                              >
                                {testing ? <Zap className="size-3.5 animate-pulse text-amber-300" /> : <Zap className="size-3.5" />}
                              </button>
                              <button
                                type="button"
                                title="编辑"
                                aria-label={`编辑 ${h.name}`}
                                data-testid={`host-item-edit-${h.id}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onEdit(h);
                                }}
                                className="rounded-md p-1.5 text-slate-400 transition-colors hover:bg-white/10 hover:text-white"
                              >
                                <Pencil className="size-3.5" />
                              </button>
                              <button
                                type="button"
                                title="删除"
                                aria-label={`删除 ${h.name}`}
                                data-testid={`host-item-delete-${h.id}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onDelete(h);
                                }}
                                className="rounded-md p-1.5 text-slate-400 transition-colors hover:bg-rose-500/15 hover:text-rose-300"
                              >
                                <Trash2 className="size-3.5" />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 底部信息 */}
      <div className="border-t border-[rgba(148,178,255,0.09)] px-4 py-3">
        {(onExportHosts || onImportBackup) && (
          <div className="mb-2 flex items-center gap-1.5">
            {onExportHosts ? (
              <button
                type="button"
                onClick={onExportHosts}
                data-testid="btn-export-hosts"
                title="导出主机配置（可选加密包含密钥的备份）"
                className="inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-md border border-[rgba(148,178,255,0.12)] bg-[rgba(148,178,255,0.04)] px-2 text-[11px] text-slate-300 transition-colors hover:border-cyan-400/40 hover:bg-cyan-400/10 hover:text-cyan-100"
              >
                <Download className="size-3" />
                导出主机
              </button>
            ) : null}
            {onImportBackup ? (
              <button
                type="button"
                onClick={onImportBackup}
                data-testid="btn-import-backup"
                title="从导出的备份文件恢复主机"
                className="inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-md border border-[rgba(148,178,255,0.12)] bg-[rgba(148,178,255,0.04)] px-2 text-[11px] text-slate-300 transition-colors hover:border-cyan-400/40 hover:bg-cyan-400/10 hover:text-cyan-100"
              >
                <Upload className="size-3" />
                导入备份
              </button>
            ) : null}
          </div>
        )}
        <div className="flex items-center justify-between text-[11px] text-slate-500">
          <span className="inline-flex items-center gap-1.5">
            <KeyRound className="size-3 text-emerald-400/80" />
            凭据 AES-256-GCM 加密
          </span>
          <button type="button" onClick={onRefresh} className="rounded px-1.5 py-0.5 text-slate-400 transition-colors hover:bg-white/5 hover:text-cyan-200">
            刷新
          </button>
        </div>
        {hosts.length > 0 && (
          <div className="mt-1.5 truncate text-[10px] text-slate-600">
            最近更新：{formatRelativeTime(hosts.map((h) => h.updatedAt).sort().reverse()[0])}
          </div>
        )}
      </div>
    </aside>
  );
}
