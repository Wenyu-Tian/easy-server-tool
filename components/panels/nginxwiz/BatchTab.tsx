"use client";

import * as React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  CircleSlash,
  Globe,
  Loader2,
  Play,
  PowerOff,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { formatTime, type BatchItemResult, type BatchResult, type NotifyType, type SiteRef, type SiteSummary, type WizardApiError } from "./types";

export interface BatchTabProps {
  siteKey: string;
  sites: SiteSummary[];
  loading: boolean;
  error: string | null;
  refreshing: boolean;
  onReload: () => void;
  onNotify: (msg: string, type?: NotifyType) => void;
  onBatch: (action: "enable" | "disable" | "delete" | "reload", names: SiteRef[]) => Promise<BatchResult>;
  onAfterMutation: () => void;
  onSelectionChange?: (refs: SiteRef[]) => void;
}

function ScopeBadge({ scope }: { scope: string }) {
  return (
    <span
      className={cn(
        "mono inline-flex items-center rounded-md px-1.5 py-px text-[10px] font-medium leading-tight",
        scope === "conf.d"
          ? "bg-violet-400/10 text-violet-200 ring-1 ring-inset ring-violet-400/25"
          : "bg-sky-400/10 text-sky-200 ring-1 ring-inset ring-sky-400/25",
      )}
    >
      {scope}
    </span>
  );
}

export function BatchTab({ siteKey, sites, loading, error, refreshing, onReload, onNotify, onBatch, onAfterMutation, onSelectionChange }: BatchTabProps) {
  const [query, setQuery] = React.useState("");
  const [selected, setSelected] = React.useState<Record<string, boolean>>({});
  const [busyAction, setBusyAction] = React.useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const [results, setResults] = React.useState<BatchItemResult[] | null>(null);
  const [lastAction, setLastAction] = React.useState<string | null>(null);
  const [errorInfo, setErrorInfo] = React.useState<{ message: string; details?: string } | null>(null);

  // Reset selection when host changes.
  React.useEffect(() => {
    setSelected({});
    setResults(null);
    setErrorInfo(null);
    setLastAction(null);
  }, [siteKey]);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sites;
    return sites.filter((s) =>
      [s.name, s.scope, s.status, s.appType || "", ...(s.domains || []), ...(s.listens || [])].join(" ").toLowerCase().includes(q),
    );
  }, [sites, query]);

  const keyOf = (s: SiteRef) => `${s.scope}:${s.name}`;

  // Drop selections for sites that no longer exist.
  React.useEffect(() => {
    const valid = new Set(sites.map(keyOf));
    setSelected((prev) => {
      const next: Record<string, boolean> = {};
      let changed = false;
      for (const k of Object.keys(prev)) {
        if (prev[k] && valid.has(k)) next[k] = true;
        else if (prev[k]) changed = true;
      }
      return changed || Object.keys(next).length !== Object.keys(prev).length ? next : prev;
    });
  }, [sites]);

  const selectedSites = React.useMemo(() => sites.filter((s) => selected[keyOf(s)]), [sites, selected]);
  React.useEffect(() => {
    onSelectionChange?.(selectedSites.map((s) => ({ name: s.name, scope: s.scope })));
  }, [selectedSites, onSelectionChange]);
  const allFilteredSelected = filtered.length > 0 && filtered.every((s) => selected[keyOf(s)]);
  const someSelected = selectedSites.length > 0;

  const toggleOne = (s: SiteSummary) => {
    const k = keyOf(s);
    setSelected((prev) => ({ ...prev, [k]: !prev[k] }));
  };
  const toggleAll = () => {
    if (allFilteredSelected) {
      setSelected((prev) => {
        const next = { ...prev };
        for (const s of filtered) delete next[keyOf(s)];
        return next;
      });
    } else {
      setSelected((prev) => {
        const next = { ...prev };
        for (const s of filtered) next[keyOf(s)] = true;
        return next;
      });
    }
  };

  const runAction = async (action: "enable" | "disable" | "delete" | "reload") => {
    if (busyAction) return;
    if (action === "delete") {
      setConfirmDelete(true);
      return;
    }
    const names: SiteRef[] = action === "reload" ? [] : selectedSites.map((s) => ({ name: s.name, scope: s.scope }));
    await execute(action, names);
  };

  const execute = async (action: "enable" | "disable" | "delete" | "reload", names: SiteRef[]) => {
    setBusyAction(action);
    setErrorInfo(null);
    setResults(null);
    setLastAction(action);
    try {
      const res = await onBatch(action, names);
      setResults(res.results || []);
      const label = { enable: "启用", disable: "禁用", delete: "删除", reload: "重新加载" }[action];
      if (action === "reload") onNotify("Nginx 已重新加载", "success");
      else onNotify(`已批量${label} ${res.results?.length || names.length} 个站点`, "success");
      if (action !== "reload") setSelected({});
      onAfterMutation();
    } catch (err) {
      const e = err as WizardApiError;
      setErrorInfo({ message: e?.message || "批量操作失败", details: e?.details });
      if (Array.isArray(e?.steps)) setResults(e.steps as unknown as BatchItemResult[]);
      else if (e?.data && Array.isArray((e.data as { results?: unknown }).results)) {
        setResults((e.data as { results: BatchItemResult[] }).results);
      }
      onNotify(`批量操作失败：${e?.message || "未知错误"}`, "error");
    } finally {
      setBusyAction(null);
    }
  };

  const actionLabel = (a: string) => ({ enable: "启用", disable: "禁用", delete: "删除", reload: "重新加载" })[a] || a;

  return (
    <div className="space-y-3" data-testid="batch-tab">
      {/* 工具条 */}
      <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
          <Input
            data-testid="input-wizard-site-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索站点名称、域名、端口或类型…"
            aria-label="搜索站点"
            className="h-9 pl-8 text-xs"
          />
          {query ? (
            <button
              type="button"
              aria-label="清空搜索"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-500 hover:text-slate-200"
              onClick={() => setQuery("")}
            >
              <X className="size-3.5" />
            </button>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="btn-batch-enable"
            disabled={!someSelected || busyAction !== null}
            onClick={() => void runAction("enable")}
            title="批量启用选中站点"
          >
            {busyAction === "enable" ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5 text-emerald-300" />}
            批量启用
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="btn-batch-disable"
            disabled={!someSelected || busyAction !== null}
            onClick={() => void runAction("disable")}
            title="批量禁用选中站点"
          >
            {busyAction === "disable" ? <Loader2 className="size-3.5 animate-spin" /> : <PowerOff className="size-3.5 text-amber-300" />}
            批量禁用
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="btn-batch-delete"
            disabled={!someSelected || busyAction !== null}
            onClick={() => void runAction("delete")}
            title="批量删除选中站点（自动备份配置）"
            className="text-rose-200 hover:border-rose-400/40 hover:text-rose-100"
          >
            {busyAction === "delete" ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
            批量删除
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="btn-batch-reload"
            disabled={busyAction !== null}
            onClick={() => void runAction("reload")}
            title="重新加载 Nginx（nginx -t 校验后 reload）"
          >
            {busyAction === "reload" ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
            重新加载
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="btn-batch-refresh"
            disabled={refreshing || busyAction !== null}
            onClick={onReload}
            title="刷新站点列表"
            className="h-8 px-2"
          >
            <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
            <span className="hidden sm:inline">刷新</span>
          </Button>
        </div>
      </div>

      {/* 选择摘要 */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
        <div className="flex items-center gap-2">
          <label className="flex cursor-pointer items-center gap-1.5 select-none" data-testid="batch-select-all-label">
            <input
              type="checkbox"
              data-testid="batch-select-all"
              aria-label="全选当前过滤结果"
              className="size-3.5 accent-violet-500"
              checked={allFilteredSelected}
              ref={(el) => {
                if (el) el.indeterminate = !allFilteredSelected && filtered.some((s) => selected[keyOf(s)]);
              }}
              onChange={toggleAll}
              disabled={filtered.length === 0}
            />
            全选
          </label>
          <span>
            共 <span className="mono text-slate-200">{sites.length}</span> 个站点
            {query ? (
              <>
                ，匹配 <span className="mono text-slate-200">{filtered.length}</span> 个
              </>
            ) : null}
            ，已选 <span className="mono text-violet-200">{selectedSites.length}</span> 个
          </span>
        </div>
        <span className="mono hidden text-[10.5px] text-slate-500 md:inline">批量变更先全部应用 → nginx -t → 失败则整体回滚 → reload</span>
      </div>

      {errorInfo ? (
        <div className="rounded-2xl border border-rose-400/30 bg-rose-500/[0.07] p-3.5" data-testid="batch-error">
          <div className="flex items-start gap-2 text-xs text-rose-200">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="font-semibold" data-testid="batch-error-message">
                {errorInfo.message}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-400">操作未生效：目标主机上的站点配置保持操作前的状态。</div>
              {errorInfo.details ? (
                <pre className="mono mt-1.5 max-h-[180px] overflow-auto whitespace-pre-wrap break-all rounded-lg bg-black/25 px-2.5 py-1.5 text-[11px] text-rose-200/80" data-testid="batch-error-details">
                  {errorInfo.details}
                </pre>
              ) : null}
            </div>
            <button type="button" className="rounded p-0.5 text-slate-400 hover:text-slate-100" aria-label="关闭错误" onClick={() => setErrorInfo(null)}>
              <X className="size-3.5" />
            </button>
          </div>
        </div>
      ) : null}

      {results && results.length > 0 ? (
        <div className="rounded-2xl border border-white/[0.07] bg-white/[0.02] p-3" data-testid="batch-results">
          <div className="mb-1.5 flex items-center gap-2 text-xs font-medium text-slate-200">
            <CheckCircle2 className="size-3.5 text-emerald-300" />
            操作结果{lastAction ? `（${actionLabel(lastAction)}）` : ""}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {results.map((r, i) => (
              <span
                key={`${r.scope}:${r.name}:${i}`}
                data-testid={`batch-result-${i}`}
                data-ok={r.ok ? "true" : "false"}
                className={cn(
                  "mono inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px]",
                  r.ok ? "bg-emerald-400/10 text-emerald-200 ring-1 ring-inset ring-emerald-400/25" : "bg-rose-400/10 text-rose-200 ring-1 ring-inset ring-rose-400/25",
                )}
                title={r.error || "成功"}
              >
                {r.ok ? <CheckCircle2 className="size-3" /> : <XCircle className="size-3" />}
                {r.name}
                {!r.ok && r.error ? <span className="font-sans">· {r.error}</span> : null}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {/* 列表 */}
      {loading && sites.length === 0 ? (
        <div className="glass-subtle flex min-h-[220px] items-center justify-center gap-2 rounded-2xl text-sm text-slate-400" data-testid="batch-loading">
          <Loader2 className="size-4 animate-spin text-violet-300" />
          正在加载 Nginx 站点列表…
        </div>
      ) : error && sites.length === 0 ? (
        <div className="glass-subtle flex min-h-[220px] flex-col items-center justify-center gap-2 rounded-2xl px-4 text-center" data-testid="batch-load-error">
          <AlertTriangle className="size-6 text-rose-300" />
          <div className="text-sm text-rose-100">加载站点列表失败</div>
          <div className="max-w-md break-all text-xs text-rose-200/80">{error}</div>
          <Button type="button" size="sm" variant="secondary" onClick={onReload}>
            <RefreshCw className="size-3.5" />
            重试
          </Button>
        </div>
      ) : sites.length === 0 ? (
        <div className="glass-subtle rounded-2xl" data-testid="batch-empty">
          <EmptyState
            compact
            icon={<Server />}
            title="暂无可管理的 Nginx 站点"
            description="可以在「建站向导」中一键创建站点，或确认 /etc/nginx/sites-available 与 conf.d 中已有配置。"
          />
        </div>
      ) : filtered.length === 0 ? (
        <div className="glass-subtle rounded-2xl px-4 py-10 text-center text-xs text-slate-400" data-testid="batch-no-match">
          没有匹配「{query}」的站点
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-white/[0.07]" data-testid="batch-table">
          <div className="hidden grid-cols-[36px_minmax(0,1.4fr)_92px_minmax(0,1.6fr)_120px_120px_92px] items-center gap-2 border-b border-white/[0.07] bg-white/[0.025] px-3 py-2 text-[10.5px] font-medium uppercase tracking-wide text-slate-500 md:grid">
            <span />
            <span>站点名称</span>
            <span>作用域</span>
            <span>域名</span>
            <span>监听端口</span>
            <span>状态</span>
            <span>类型</span>
          </div>
          <div className="divide-y divide-white/[0.05]">
            {filtered.map((s) => {
              const k = keyOf(s);
              const isSel = Boolean(selected[k]);
              return (
                <label
                  key={`${s.scope}:${s.name}`}
                  data-testid={`batch-row-${s.scope}-${s.name}`}
                  data-selected={isSel ? "true" : "false"}
                  data-enabled={s.enabled ? "true" : "false"}
                  className={cn(
                    "grid cursor-pointer grid-cols-[28px_minmax(0,1fr)] items-center gap-2 px-3 py-2.5 text-xs transition-colors md:grid-cols-[36px_minmax(0,1.4fr)_92px_minmax(0,1.6fr)_120px_120px_92px]",
                    isSel ? "bg-violet-400/[0.07]" : "hover:bg-white/[0.03]",
                    busyAction && "pointer-events-none opacity-70",
                  )}
                >
                  <input
                    type="checkbox"
                    data-testid={`batch-check-${s.scope}-${s.name}`}
                    aria-label={`选择站点 ${s.name}`}
                    className="size-3.5 accent-violet-500"
                    checked={isSel}
                    onChange={() => toggleOne(s)}
                  />
                  <div className="min-w-0 md:contents">
                    <div className="min-w-0">
                      <div className="mono flex items-center gap-1.5 truncate font-medium text-slate-100">
                        <Globe className={cn("size-3.5 shrink-0", s.enabled ? "text-violet-300" : "text-slate-500")} />
                        <span className="truncate" data-testid={`batch-site-name-${s.name}`}>
                          {s.name}
                        </span>
                      </div>
                      <div className="mono mt-0.5 truncate text-[10px] text-slate-600 md:hidden">{s.path}</div>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1 md:hidden">
                      <ScopeBadge scope={s.scope} />
                      <Badge variant={s.enabled ? "success" : "secondary"}>{s.enabled ? "已启用" : "已禁用"}</Badge>
                      {s.hasSsl ? <Badge variant="info">SSL</Badge> : null}
                      {s.appType ? <Badge variant="violet">{s.appType}</Badge> : null}
                      {s.domains?.length ? <span className="mono text-[10.5px] text-slate-400">{s.domains.join(", ")}</span> : null}
                      {s.listens?.length ? <span className="mono text-[10.5px] text-slate-500">{s.listens.join(", ")}</span> : null}
                    </div>
                    <div className="hidden md:block">
                      <ScopeBadge scope={s.scope} />
                    </div>
                    <div className="mono hidden min-w-0 truncate text-[11px] text-slate-300 md:block" title={(s.domains || []).join(", ")}>
                      {s.domains && s.domains.length > 0 ? s.domains.join(", ") : <span className="text-slate-600">—</span>}
                    </div>
                    <div className="mono hidden min-w-0 truncate text-[11px] text-slate-400 md:block" title={(s.listens || []).join(", ")}>
                      {s.listens && s.listens.length > 0 ? s.listens.join(", ") : <span className="text-slate-600">—</span>}
                    </div>
                    <div className="hidden flex-wrap items-center gap-1 md:flex">
                      {s.enabled ? (
                        <Badge variant="success" data-testid={`batch-status-${s.name}`}>
                          已启用
                        </Badge>
                      ) : (
                        <Badge variant="secondary" data-testid={`batch-status-${s.name}`}>
                          <CircleSlash className="size-3" />
                          已禁用
                        </Badge>
                      )}
                      {s.hasSsl ? <Badge variant="info">SSL</Badge> : null}
                    </div>
                    <div className="hidden md:block">
                      {s.appType ? (
                        <Badge variant={s.appType === "php" ? "violet" : "info"}>{s.appType === "proxy" ? "反向代理" : s.appType}</Badge>
                      ) : (
                        <span className="text-[11px] text-slate-600">静态</span>
                      )}
                    </div>
                  </div>
                  <div className="col-span-2 hidden items-center gap-1 text-[10px] text-slate-600 md:col-span-7 md:flex">
                    {s.hasSsl ? <ShieldCheck className="size-3 text-sky-300" /> : null}
                    <span className="mono truncate">{s.path}</span>
                    {s.updatedAt ? <span className="ml-auto shrink-0">{formatTime(s.updatedAt)}</span> : null}
                  </div>
                </label>
              );
            })}
          </div>
        </div>
      )}

      {/* 删除确认对话框 */}
      <Dialog open={confirmDelete} onOpenChange={(o) => !o && !busyAction && setConfirmDelete(false)}>
        <DialogContent data-testid="batch-delete-dialog" className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-rose-100">
              <span className="flex size-8 items-center justify-center rounded-lg bg-rose-500/15 text-rose-300 ring-1 ring-inset ring-rose-400/30">
                <Trash2 className="size-4" />
              </span>
              确认批量删除 {selectedSites.length} 个站点？
            </DialogTitle>
            <DialogDescription>
              将删除以下站点的 Nginx 配置与 sites-enabled 软链（删除前自动备份到 /etc/nginx/.nebula-backups），并执行 nginx -t 校验；若校验失败会整体回滚。
            </DialogDescription>
          </DialogHeader>
          <div className="scrollbar-thin max-h-[200px] overflow-y-auto rounded-xl border border-white/[0.07] bg-black/20 p-2" data-testid="batch-delete-list">
            <div className="flex flex-wrap gap-1.5">
              {selectedSites.map((s) => (
                <span key={`${s.scope}:${s.name}`} className="mono rounded-md bg-rose-400/10 px-2 py-0.5 text-[11px] text-rose-200 ring-1 ring-inset ring-rose-400/25">
                  {s.name}
                  <span className="ml-1 text-[9.5px] text-rose-300/60">{s.scope}</span>
                </span>
              ))}
            </div>
          </div>
          <DialogFooter>
            <Button type="button" size="sm" variant="secondary" disabled={busyAction !== null} onClick={() => setConfirmDelete(false)} data-testid="btn-batch-delete-cancel">
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={busyAction !== null}
              data-testid="btn-batch-delete-confirm"
              onClick={() => {
                const names = selectedSites.map((s) => ({ name: s.name, scope: s.scope }));
                setConfirmDelete(false);
                void execute("delete", names);
              }}
            >
              {busyAction === "delete" ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default BatchTab;
