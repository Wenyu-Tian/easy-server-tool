"use client";

import * as React from "react";
import {
  Activity,
  ArrowDownToLine,
  ArrowUpFromLine,
  CircleAlert,
  Clock,
  Download,
  Eraser,
  FilePen,
  History,
  Info,
  Loader2,
  Package,
  Plug,
  PlugZap,
  RefreshCw,
  Search,
  Server,
  Terminal,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { api, errorMessage } from "@/lib/api";
import {
  AUDIT_TYPES,
  auditTypeLabel,
  auditTypeStyle,
  type AuditEvent,
  type AuditQueryResult,
} from "@/lib/audit-shared";
import type { HostPublic } from "@/lib/types";
import { cn, formatDateTime, formatRelativeTime } from "@/lib/utils";

export interface AuditLogProps {
  /** 是否显示面板标题区 */
  showHeader?: boolean;
  /** 页面大小（每次加载条数） */
  pageSize?: number;
  /** 是否在挂载时自动刷新 */
  autoRefresh?: boolean;
}

const POLL_MS = 5000;
/** 筛选下拉里展示的常见类型（有序） */
const FILTER_TYPES = AUDIT_TYPES.filter((t) => t !== "host" && t !== "snippet");
const EXTRA_TYPES = ["host", "snippet"];

function TypeIcon({ type, className }: { type: string; className?: string }) {
  switch (type) {
    case "connect":
      return <PlugZap className={className} />;
    case "disconnect":
      return <Plug className={className} />;
    case "error":
      return <CircleAlert className={className} />;
    case "file-upload":
      return <ArrowUpFromLine className={className} />;
    case "file-download":
      return <ArrowDownToLine className={className} />;
    case "install":
      return <Package className={className} />;
    case "command":
      return <Terminal className={className} />;
    case "session":
      return <Activity className={className} />;
    case "rename":
      return <FilePen className={className} />;
    case "delete":
      return <Trash2 className={className} />;
    case "host":
      return <Server className={className} />;
    case "snippet":
      return <Zap className={className} />;
    default:
      return <Info className={className} />;
  }
}

function metaEntries(meta?: Record<string, unknown>): { key: string; value: string }[] {
  if (!meta || typeof meta !== "object") return [];
  const out: { key: string; value: string }[] = [];
  for (const [key, val] of Object.entries(meta)) {
    if (val === undefined || val === null || val === "") continue;
    let value: string;
    if (typeof val === "object") {
      try {
        value = JSON.stringify(val);
      } catch {
        value = String(val);
      }
    } else {
      value = String(val);
    }
    if (value.length > 160) value = `${value.slice(0, 160)}…`;
    out.push({ key, value });
    if (out.length >= 6) break;
  }
  return out;
}

export function AuditLog({ showHeader = true, pageSize = 30, autoRefresh = true }: AuditLogProps = {}) {
  const [events, setEvents] = React.useState<AuditEvent[]>([]);
  const [total, setTotal] = React.useState(0);
  const [totalAll, setTotalAll] = React.useState(0);
  const [counts, setCounts] = React.useState<Record<string, number>>({});
  const [hasMore, setHasMore] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [auto, setAuto] = React.useState(autoRefresh);
  const [updatedAt, setUpdatedAt] = React.useState<number | null>(null);

  const [typeFilter, setTypeFilter] = React.useState<string>("all");
  const [hostFilter, setHostFilter] = React.useState<string>("all");
  const [query, setQuery] = React.useState("");
  const [debouncedQuery, setDebouncedQuery] = React.useState("");
  const [hosts, setHosts] = React.useState<HostPublic[]>([]);

  const [clearOpen, setClearOpen] = React.useState(false);
  const [clearing, setClearing] = React.useState(false);

  const aliveRef = React.useRef(true);
  const requestSeq = React.useRef(0);
  const loadingMoreRef = React.useRef(false);
  const lastErrorToastRef = React.useRef(0);
  // 当前已加载的条数（用于自动刷新时保持列表长度）
  const loadedCountRef = React.useRef(pageSize);

  // 搜索防抖
  React.useEffect(() => {
    const t = window.setTimeout(() => setDebouncedQuery(query), 250);
    return () => window.clearTimeout(t);
  }, [query]);

  // 加载主机列表（用于主机筛选）
  React.useEffect(() => {
    let cancelled = false;
    api<{ hosts: HostPublic[] }>("/api/hosts")
      .then((res) => {
        if (!cancelled && Array.isArray(res.hosts)) setHosts(res.hosts);
      })
      .catch(() => {
        /* 主机列表不可用时，仍可从事件里的 hostName 生成筛选项 */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const buildQuery = React.useCallback(
    (limit: number, offset: number) => {
      const params = new URLSearchParams();
      params.set("limit", String(limit));
      params.set("offset", String(offset));
      if (typeFilter !== "all") params.set("type", typeFilter);
      if (hostFilter !== "all") params.set("hostId", hostFilter);
      if (debouncedQuery.trim()) params.set("q", debouncedQuery.trim());
      return params.toString();
    },
    [typeFilter, hostFilter, debouncedQuery],
  );

  const fetchPage = React.useCallback(
    async (opts: { offset?: number; limit?: number; append?: boolean; silent?: boolean } = {}) => {
      const offset = opts.offset ?? 0;
      const limit = opts.limit ?? pageSize;
      const append = Boolean(opts.append);
      const silent = Boolean(opts.silent);
      if (append) {
        if (loadingMoreRef.current) return;
        loadingMoreRef.current = true;
        setLoadingMore(true);
      }
      const seq = ++requestSeq.current;
      if (!silent && !append) setLoading(true);
      if (!append && silent) setRefreshing(true);
      try {
        const res = await api<AuditQueryResult>(`/api/audit?${buildQuery(limit, offset)}`);
        if (!aliveRef.current || seq !== requestSeq.current) return;
        const list = Array.isArray(res.events) ? res.events : [];
        setEvents((prev) => {
          if (!append) return list;
          const seen = new Set(prev.map((e) => e.id));
          return [...prev, ...list.filter((e) => !seen.has(e.id))];
        });
        setTotal(res.total ?? list.length);
        setHasMore(Boolean(res.hasMore));
        setCounts(res.counts || {});
        setTotalAll(typeof res.totalAll === "number" ? res.totalAll : res.total ?? list.length);
        setError(null);
        setUpdatedAt(Date.now());
        loadedCountRef.current = Math.max(limit, append ? offset + list.length : list.length);
      } catch (err) {
        if (!aliveRef.current || seq !== requestSeq.current) return;
        const msg = errorMessage(err);
        setError(msg);
        const now = Date.now();
        if (now - lastErrorToastRef.current > 15000) {
          lastErrorToastRef.current = now;
          toast.error("加载审计记录失败", { description: msg });
        }
      } finally {
        if (aliveRef.current && seq === requestSeq.current) {
          setLoading(false);
          setRefreshing(false);
        }
        if (append) {
          loadingMoreRef.current = false;
          if (aliveRef.current) setLoadingMore(false);
        }
      }
    },
    [buildQuery, pageSize],
  );

  // 筛选变化或首次挂载时重新加载第一页
  React.useEffect(() => {
    aliveRef.current = true;
    loadedCountRef.current = pageSize;
    void fetchPage({ offset: 0, limit: pageSize, silent: false });
    return () => {
      aliveRef.current = false;
    };
  }, [fetchPage, pageSize]);

  // 自动刷新（保持已加载的条数）
  React.useEffect(() => {
    if (!auto) return;
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (loadingMoreRef.current || loading) return;
      const limit = Math.min(Math.max(loadedCountRef.current, pageSize), 200);
      void fetchPage({ offset: 0, limit, silent: true });
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [auto, fetchPage, pageSize, loading]);

  const hostOptions = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const h of hosts) map.set(h.id, h.name);
    for (const e of events) {
      if (e.hostId && !map.has(e.hostId)) map.set(e.hostId, e.hostName || e.hostId);
    }
    return [...map.entries()].map(([id, name]) => ({ id, name }));
  }, [hosts, events]);

  // 若当前筛选的主机被删除而消失，退回“全部主机”
  React.useEffect(() => {
    if (hostFilter !== "all" && hostOptions.length > 0 && !hostOptions.some((h) => h.id === hostFilter)) {
      setHostFilter("all");
    }
  }, [hostOptions, hostFilter]);

  const filterTypes = React.useMemo(() => {
    const set = new Set<string>([...FILTER_TYPES, ...EXTRA_TYPES]);
    for (const e of events) if (e.type) set.add(String(e.type));
    // 保持常见类型的稳定顺序
    const ordered = [...FILTER_TYPES, ...EXTRA_TYPES].filter((t) => set.has(t));
    for (const t of set) if (!ordered.includes(t as never)) ordered.push(t as never);
    return ordered;
  }, [events]);

  const handleLoadMore = () => {
    void fetchPage({ offset: events.length, limit: pageSize, append: true, silent: false });
  };

  const handleClear = async () => {
    setClearing(true);
    try {
      const params = hostFilter !== "all" ? `?hostId=${encodeURIComponent(hostFilter)}` : "";
      const res = await api<{ ok: boolean; removed: number }>(`/api/audit${params}`, { method: "DELETE" });
      if (!aliveRef.current) return;
      toast.success("会话记录已清空", { description: `共清除 ${res.removed ?? 0} 条事件` });
      setClearOpen(false);
      loadedCountRef.current = pageSize;
      await fetchPage({ offset: 0, limit: pageSize, silent: false });
    } catch (err) {
      if (!aliveRef.current) return;
      toast.error("清空失败", { description: errorMessage(err) });
    } finally {
      if (aliveRef.current) setClearing(false);
    }
  };

  const hasFilters = typeFilter !== "all" || hostFilter !== "all" || Boolean(query.trim());
  const resetFilters = () => {
    setTypeFilter("all");
    setHostFilter("all");
    setQuery("");
  };

  return (
    <div data-testid="audit-root" className="scrollbar-thin mx-auto w-full max-w-[1400px] space-y-4 p-4 pb-10 sm:p-6">
      {showHeader ? (
        <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0">
            <div className="mb-1.5 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.2em] text-violet-300/90">
              <History className="size-3.5" />
              Session Audit
              <span className="hidden h-px w-8 bg-gradient-to-r from-violet-400/60 to-transparent sm:inline-block" />
            </div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-50">
              会话<span className="text-gradient">记录</span>
            </h1>
            <p className="mt-1 text-sm text-slate-400">
              终端连接、文件传输与软件安装等操作的时间线审计
              <span className="mx-2 hidden text-slate-600 sm:inline">·</span>
              <span className="hidden text-slate-500 sm:inline">每 {POLL_MS / 1000} 秒自动刷新</span>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="glass-subtle inline-flex cursor-pointer items-center gap-2 rounded-full px-3 py-1.5 text-xs text-slate-300">
              <Switch
                data-testid="audit-auto-refresh"
                checked={auto}
                onCheckedChange={setAuto}
                aria-label="自动刷新"
                className="scale-90"
              />
              自动刷新
            </label>
            <Button
              data-testid="audit-refresh-button"
              variant="outline"
              size="sm"
              onClick={() => {
                loadedCountRef.current = pageSize;
                void fetchPage({ offset: 0, limit: pageSize, silent: true });
              }}
              disabled={loading || refreshing}
              aria-label="刷新会话记录"
            >
              <RefreshCw className={cn("size-3.5", (refreshing || loading) && "animate-spin")} />
              刷新
            </Button>
            <Button
              data-testid="audit-clear-button"
              variant="outline"
              size="sm"
              className="border-rose-400/25 text-rose-200 hover:border-rose-400/50 hover:bg-rose-500/10 hover:text-rose-100"
              onClick={() => setClearOpen(true)}
              disabled={totalAll === 0 && total === 0}
            >
              <Eraser className="size-3.5" />
              {hostFilter !== "all" ? "清空该主机记录" : "清空记录"}
            </Button>
          </div>
        </header>
      ) : null}

      {/* ============ 筛选区 ============ */}
      <div className="glass-panel space-y-3 rounded-xl p-3 sm:p-4">
        <div className="flex flex-col gap-2 lg:flex-row lg:items-center">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-500" />
            <Input
              data-testid="audit-search-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索事件内容、主机名或详情…"
              className="pl-9 pr-9"
              aria-label="搜索审计记录"
            />
            {query ? (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 hover:bg-white/10 hover:text-slate-200"
                aria-label="清除搜索"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="sr-only" htmlFor="audit-host-filter">
              按主机筛选
            </label>
            <select
              id="audit-host-filter"
              data-testid="audit-host-filter"
              value={hostFilter}
              onChange={(e) => setHostFilter(e.target.value)}
              className="field-input h-9 w-auto min-w-[140px] cursor-pointer pr-8 text-sm"
            >
              <option value="all">全部主机</option>
              {hostOptions.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
            </select>
            <label className="sr-only" htmlFor="audit-type-filter">
              按类型筛选
            </label>
            <select
              id="audit-type-filter"
              data-testid="audit-type-filter"
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              className="field-input h-9 w-auto min-w-[120px] cursor-pointer pr-8 text-sm"
            >
              <option value="all">全部类型</option>
              {filterTypes.map((t) => (
                <option key={t} value={t}>
                  {auditTypeLabel(t)}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* 类型快捷筛选 chips */}
        <div className="flex flex-wrap items-center gap-1.5 border-t border-[rgba(148,178,255,0.07)] pt-2.5">
          <button
            type="button"
            data-testid="audit-type-chip-all"
            onClick={() => setTypeFilter("all")}
            className={cn(
              "shrink-0 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition-all",
              typeFilter === "all"
                ? "border-cyan-400/50 bg-cyan-400/15 text-cyan-100 shadow-[0_0_16px_-6px_rgba(34,211,238,0.7)]"
                : "border-[rgba(148,178,255,0.12)] bg-[rgba(148,178,255,0.04)] text-slate-400 hover:border-[rgba(148,178,255,0.28)] hover:text-slate-200",
            )}
          >
            全部 {totalAll > 0 ? <span className="ml-0.5 tabular-nums opacity-70">{totalAll}</span> : null}
          </button>
          {filterTypes.map((t) => {
            const count = counts[t] || 0;
            if (count === 0 && typeFilter !== t) return null;
            const style = auditTypeStyle(t);
            const active = typeFilter === t;
            return (
              <button
                key={t}
                type="button"
                data-testid={`audit-type-chip-${t}`}
                onClick={() => setTypeFilter(active ? "all" : t)}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition-all",
                  active
                    ? cn(style.border, style.bg, style.text, "shadow-[0_0_16px_-8px_currentColor]")
                    : "border-[rgba(148,178,255,0.12)] bg-[rgba(148,178,255,0.04)] text-slate-400 hover:border-[rgba(148,178,255,0.28)] hover:text-slate-200",
                )}
              >
                <span className={cn("size-1.5 rounded-full", active ? style.dot : "bg-slate-600")} />
                {auditTypeLabel(t)}
                <span className="tabular-nums opacity-70">{count}</span>
              </button>
            );
          })}
          {hasFilters ? (
            <button
              type="button"
              data-testid="audit-clear-filters"
              onClick={resetFilters}
              className="ml-auto inline-flex items-center gap-1 text-[11.5px] text-cyan-300 hover:text-cyan-200"
            >
              <X className="size-3" />
              清除筛选
            </button>
          ) : null}
        </div>
      </div>

      {/* ============ 统计摘要 ============ */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-slate-500">
        <span>
          共 <span className="font-medium text-slate-300 tabular-nums">{total}</span> 条事件
          {hasFilters ? `（筛选自 ${totalAll} 条）` : ""}
          {updatedAt ? (
            <span className="ml-2 hidden sm:inline">
              · 更新于 {new Date(updatedAt).toLocaleTimeString("zh-CN", { hour12: false })}
            </span>
          ) : null}
        </span>
        {auto ? (
          <span className="inline-flex items-center gap-1.5 text-[11px] text-emerald-300/90">
            <span className="status-dot status-online !h-1.5 !w-1.5" data-static="true" />
            实时监控中
          </span>
        ) : (
          <span className="text-[11px] text-slate-500">自动刷新已暂停</span>
        )}
      </div>

      {/* ============ 内容区 ============ */}
      <div className="glass-panel overflow-hidden rounded-xl">
        {loading && events.length === 0 ? (
          <div className="space-y-0 divide-y divide-[rgba(148,178,255,0.06)]">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="flex items-center gap-4 px-5 py-4">
                <div className="skeleton size-9 shrink-0 rounded-lg" />
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="skeleton h-3.5 w-1/2 rounded" />
                  <div className="skeleton h-3 w-1/3 rounded" />
                </div>
                <div className="skeleton h-3 w-24 rounded" />
              </div>
            ))}
          </div>
        ) : error && events.length === 0 ? (
          <EmptyState
            icon={<CircleAlert />}
            title="会话记录加载失败"
            description={error}
            action={
              <Button variant="secondary" onClick={() => void fetchPage({ offset: 0, limit: pageSize, silent: false })}>
                <RefreshCw className="size-4" />
                重试
              </Button>
            }
          />
        ) : events.length === 0 ? (
          <div data-testid="audit-empty">
            <EmptyState
              icon={<History />}
              title={hasFilters ? "没有匹配的会话记录" : "暂无会话记录"}
              description={
                hasFilters
                  ? "当前筛选条件下没有事件，尝试更换类型、主机或搜索关键字。"
                  : "连接主机、传输文件、安装软件或发送快捷命令后，操作事件会自动记录在这里。"
              }
              action={
                hasFilters ? (
                  <Button variant="secondary" size="sm" onClick={resetFilters}>
                    <X className="size-3.5" />
                    清除筛选
                  </Button>
                ) : null
              }
            />
          </div>
        ) : (
          <>
            {/* 表头（仅宽屏显示） */}
            <div className="hidden items-center gap-4 border-b border-[rgba(148,178,255,0.08)] bg-[rgba(7,12,26,0.45)] px-5 py-2.5 text-[11px] font-medium uppercase tracking-wider text-slate-500 md:flex">
              <span className="w-[132px] shrink-0">时间</span>
              <span className="w-[92px] shrink-0">类型</span>
              <span className="w-[150px] shrink-0">主机</span>
              <span className="min-w-0 flex-1">事件详情</span>
            </div>
            <ol data-testid="audit-list" className="relative divide-y divide-[rgba(148,178,255,0.06)]">
              {events.map((e, idx) => {
                const style = auditTypeStyle(e.type);
                const metas = metaEntries(e.meta);
                return (
                  <li
                    key={e.id}
                    data-testid="audit-row"
                    data-event-id={e.id}
                    data-event-type={e.type}
                    className="group relative flex flex-col gap-2.5 px-4 py-3.5 transition-colors hover:bg-[rgba(148,178,255,0.04)] md:flex-row md:items-start md:gap-4 md:px-5"
                  >
                    {/* 时间 */}
                    <div className="flex shrink-0 items-center gap-2 md:w-[132px] md:block" title={formatDateTime(e.ts)}>
                      <div className="inline-flex items-center gap-1.5 text-xs tabular-nums text-slate-300">
                        <Clock className="size-3 text-slate-500 md:hidden" />
                        {formatDateTime(e.ts).slice(11)}
                      </div>
                      <div className="text-[11px] text-slate-500">{formatRelativeTime(e.ts)}</div>
                    </div>
                    {/* 类型 */}
                    <div className="flex shrink-0 items-center gap-2 md:w-[92px]">
                      <span
                        className={cn(
                          "inline-flex size-8 shrink-0 items-center justify-center rounded-lg border md:size-7",
                          style.bg,
                          style.border,
                          style.text,
                        )}
                      >
                        <TypeIcon type={e.type} className="size-3.5" />
                      </span>
                      <Badge variant="outline" className={cn("border-transparent bg-transparent px-0 md:hidden", style.text)}>
                        {auditTypeLabel(e.type)}
                      </Badge>
                    </div>
                    {/* 主机 */}
                    <div className="min-w-0 md:w-[150px] md:shrink-0">
                      {e.hostName || e.hostId ? (
                        <span className="inline-flex max-w-full items-center gap-1.5 text-xs text-slate-300">
                          <Server className="size-3 shrink-0 text-slate-500" />
                          <span className="truncate">{e.hostName || e.hostId}</span>
                        </span>
                      ) : (
                        <span className="text-xs text-slate-600">—</span>
                      )}
                    </div>
                    {/* 详情 */}
                    <div className="min-w-0 flex-1">
                      <p className="break-words text-[13px] leading-relaxed text-slate-200">{e.message}</p>
                      {metas.length > 0 ? (
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {metas.map((m) => (
                            <span
                              key={m.key}
                              className="inline-flex max-w-full items-center gap-1 rounded-md border border-[rgba(148,178,255,0.09)] bg-[rgba(7,12,26,0.6)] px-1.5 py-0.5 text-[10.5px] text-slate-400"
                              title={`${m.key}: ${m.value}`}
                            >
                              <span className="text-slate-500">{m.key}</span>
                              <span className="mono truncate text-slate-300">{m.value}</span>
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                    {/* 序号 / 时间线装饰 */}
                    <span className="mono absolute right-4 top-3.5 hidden text-[10px] text-slate-700 group-hover:text-slate-500 lg:block">
                      #{events.length - idx}
                    </span>
                  </li>
                );
              })}
            </ol>
            {hasMore ? (
              <div className="flex flex-col items-center gap-1.5 border-t border-[rgba(148,178,255,0.08)] bg-[rgba(7,12,26,0.35)] px-5 py-4">
                <Button
                  data-testid="audit-load-more"
                  variant="secondary"
                  size="sm"
                  onClick={handleLoadMore}
                  disabled={loadingMore}
                >
                  {loadingMore ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
                  {loadingMore ? "加载中…" : `加载更多（还有 ${Math.max(0, total - events.length)} 条）`}
                </Button>
              </div>
            ) : events.length > pageSize ? (
              <div className="border-t border-[rgba(148,178,255,0.08)] py-3 text-center text-[11px] text-slate-600">
                已加载全部 {events.length} 条事件
              </div>
            ) : null}
          </>
        )}
      </div>

      {loadingMore ? (
        <div className="flex justify-center">
          <Spinner label="正在加载更多事件…" />
        </div>
      ) : null}

      {/* ============ 清空确认对话框 ============ */}
      <Dialog
        open={clearOpen}
        onOpenChange={(open) => {
          if (!clearing) setClearOpen(open);
        }}
      >
        <DialogContent data-testid="audit-clear-dialog" className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-rose-200">
              <span className="flex size-8 items-center justify-center rounded-lg border border-rose-400/30 bg-rose-500/15 text-rose-300">
                <Eraser className="size-4" />
              </span>
              {hostFilter !== "all" ? "清空该主机的会话记录" : "清空全部会话记录"}
            </DialogTitle>
            <DialogDescription>
              {hostFilter !== "all" ? (
                <>
                  确定要清空主机「
                  <span className="font-medium text-slate-200">
                    {hostOptions.find((h) => h.id === hostFilter)?.name || hostFilter}
                  </span>
                  」的全部审计事件吗？
                </>
              ) : (
                <>确定要清空全部 {totalAll} 条审计事件吗？</>
              )}{" "}
              此操作无法撤销，终端会话录制日志不受影响。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button data-testid="audit-clear-cancel" variant="ghost" onClick={() => setClearOpen(false)} disabled={clearing}>
              取消
            </Button>
            <Button data-testid="audit-clear-confirm" variant="destructive" onClick={() => void handleClear()} disabled={clearing}>
              {clearing ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
              {clearing ? "清空中…" : "确认清空"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default AuditLog;
