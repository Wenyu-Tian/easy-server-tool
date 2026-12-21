"use client";

import * as React from "react";
import {
  AlertTriangle,
  ArrowRight,
  Eye,
  FileCode2,
  Globe,
  Loader2,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Server,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  errMsg,
  formatTime,
  nginxApi,
  type NginxApiError,
  type SiteDeleteResponse,
  type SiteInfo,
  type SitesResponse,
  type SiteTemplate,
} from "./types";
import { SiteDialog } from "./SiteDialog";

export interface SitesTabProps {
  hostId: string;
  hostName?: string;
  sites: SiteInfo[];
  loading: boolean;
  error: string | null;
  templates: SiteTemplate[];
  onRefresh: () => void;
  onNotify: (msg: string, type?: "info" | "success" | "error") => void;
  onChanged: () => void;
  /** 外部请求新建（例如空状态按钮）；通过 key 触发 */
  openCreateSignal?: number;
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

export function SitesTab({
  hostId,
  hostName,
  sites,
  loading,
  error,
  templates,
  onRefresh,
  onNotify,
  onChanged,
  openCreateSignal,
}: SitesTabProps) {
  const [query, setQuery] = React.useState("");
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editingSite, setEditingSite] = React.useState<SiteInfo | null>(null);
  const [viewingSite, setViewingSite] = React.useState<SiteInfo | null>(null);
  const [viewContent, setViewContent] = React.useState("");
  const [viewLoading, setViewLoading] = React.useState(false);
  const [viewError, setViewError] = React.useState<string | null>(null);
  const [deletingSite, setDeletingSite] = React.useState<SiteInfo | null>(null);
  const [deleteBusy, setDeleteBusy] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState<string | null>(null);
  const [togglingId, setTogglingId] = React.useState<string | null>(null);
  const [toggleError, setToggleError] = React.useState<{ id: string; message: string; details?: string } | null>(null);

  React.useEffect(() => {
    if (openCreateSignal && openCreateSignal > 0) {
      setEditingSite(null);
      setDialogOpen(true);
    }
  }, [openCreateSignal]);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sites;
    return sites.filter((s) =>
      [s.name, s.scope, s.summary, ...(s.serverNames || []), ...(s.listens || []), ...(s.targets.root || []), ...(s.targets.proxyPass || [])]
        .join(" ")
        .toLowerCase()
        .includes(q),
    );
  }, [sites, query]);

  const openCreate = () => {
    setEditingSite(null);
    setDialogOpen(true);
  };
  const openEdit = (site: SiteInfo) => {
    setEditingSite(site);
    setDialogOpen(true);
  };

  const openView = async (site: SiteInfo) => {
    setViewingSite(site);
    setViewContent("");
    setViewError(null);
    setViewLoading(true);
    try {
      const res = await nginxApi<{ site: SiteInfo; content: string }>(
        `/sites/detail?hostId=${encodeURIComponent(hostId)}&name=${encodeURIComponent(site.name)}&scope=${encodeURIComponent(site.scope)}`,
      );
      setViewContent(res.content || "");
    } catch (err) {
      setViewError(errMsg(err));
    } finally {
      setViewLoading(false);
    }
  };

  const handleToggle = async (site: SiteInfo, enabled: boolean) => {
    if (togglingId) return;
    setTogglingId(site.id);
    setToggleError(null);
    try {
      await nginxApi<{ ok: boolean; site: SiteInfo }>("/sites/toggle", {
        method: "POST",
        body: JSON.stringify({ hostId, name: site.name, scope: site.scope, enabled, reload: true }),
      });
      onNotify(`站点 ${site.name} 已${enabled ? "启用" : "停用"}`, "success");
      onChanged();
    } catch (err) {
      const e = err as NginxApiError;
      setToggleError({ id: site.id, message: errMsg(err), details: e?.details });
      onNotify(`${enabled ? "启用" : "停用"}站点失败：${errMsg(err)}`, "error");
    } finally {
      setTogglingId(null);
    }
  };

  const handleDelete = async () => {
    if (!deletingSite || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await nginxApi<SiteDeleteResponse>("/sites/delete", {
        method: "POST",
        body: JSON.stringify({ hostId, name: deletingSite.name, scope: deletingSite.scope, reload: true }),
      });
      onNotify(`站点 ${deletingSite.name} 已删除`, "success");
      setDeletingSite(null);
      onChanged();
    } catch (err) {
      const e = err as NginxApiError;
      setDeleteError(e?.details ? `${errMsg(err)}\n${e.details}` : errMsg(err));
      onNotify(`删除站点失败：${errMsg(err)}`, "error");
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <div className="space-y-3" data-testid="nginx-sites-tab">
      {/* 工具条 */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
          <Input
            data-testid="nginx-site-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索站点名称、域名、端口或上游…"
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
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-9 px-2.5"
            data-testid="btn-nginx-sites-refresh"
            onClick={onRefresh}
            disabled={loading}
            title="刷新站点列表"
            aria-label="刷新站点列表"
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="success"
            className="h-9"
            data-testid="btn-nginx-new-site"
            onClick={openCreate}
            title="新建站点配置"
            aria-label="新建站点"
          >
            <Plus className="size-3.5" />
            新建站点
          </Button>
        </div>
      </div>

      {error ? (
        <div className="flex items-center gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200" role="alert">
          <AlertTriangle className="size-3.5 shrink-0" />
          <span className="flex-1">{error}</span>
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onRefresh}>
            重试
          </Button>
        </div>
      ) : null}

      {loading && sites.length === 0 ? (
        <div className="glass-panel flex items-center justify-center gap-2 rounded-2xl py-14 text-sm text-slate-400">
          <Loader2 className="size-4 animate-spin text-emerald-300" />
          正在读取站点配置…
        </div>
      ) : filtered.length === 0 ? (
        <div className="glass-panel rounded-2xl" data-testid="nginx-sites-empty">
          <EmptyState
            compact
            icon={<Globe className="size-6" />}
            title={query ? "没有匹配的站点" : "还没有配置任何站点"}
            description={
              query
                ? `未找到包含「${query}」的站点，试试其它关键词。`
                : "点击「新建站点」选择模板快速创建静态站点、反向代理或 HTTPS 站点，保存前会先通过 nginx -t 校验。"
            }
            action={
              query ? (
                <Button type="button" size="sm" variant="secondary" onClick={() => setQuery("")}>
                  清空搜索
                </Button>
              ) : (
                <Button type="button" size="sm" variant="success" onClick={openCreate} data-testid="btn-nginx-empty-new-site">
                  <Plus className="size-3.5" />
                  新建站点
                </Button>
              )
            }
          />
        </div>
      ) : (
        <div className="grid gap-3 lg:grid-cols-2" data-testid="nginx-site-list">
          {filtered.map((site) => {
            const busy = togglingId === site.id;
            const toggleErr = toggleError && toggleError.id === site.id ? toggleError : null;
            const targets = site.targets || {};
            return (
              <div
                key={site.id}
                data-testid={`site-card-${site.name}`}
                data-enabled={site.enabled ? "true" : "false"}
                data-scope={site.scope}
                className={cn(
                  "glass-panel group relative flex flex-col overflow-hidden rounded-2xl p-4 transition-all duration-200 hover:border-white/[0.16]",
                  !site.enabled && "opacity-80",
                )}
              >
                <div
                  className={cn(
                    "pointer-events-none absolute inset-x-0 top-0 h-[2px] transition-opacity",
                    site.enabled ? "bg-gradient-to-r from-transparent via-emerald-400/80 to-transparent" : "bg-gradient-to-r from-transparent via-slate-500/50 to-transparent",
                  )}
                />
                {/* 标题行 */}
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <span
                      className={cn(
                        "flex size-9 shrink-0 items-center justify-center rounded-xl",
                        site.enabled
                          ? "bg-emerald-400/[0.12] text-emerald-300 ring-1 ring-inset ring-emerald-400/25"
                          : "bg-white/[0.04] text-slate-400 ring-1 ring-inset ring-white/[0.08]",
                      )}
                    >
                      <FileCode2 className="size-4" />
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h3 className="truncate text-sm font-semibold text-slate-50" title={site.name}>
                          {site.name}
                        </h3>
                        <ScopeBadge scope={site.scope} />
                        {site.hasSsl ? (
                          <span
                            data-testid={`site-ssl-${site.name}`}
                            className="inline-flex items-center gap-0.5 rounded-full border border-amber-400/35 bg-amber-400/10 px-1.5 py-px text-[10px] font-medium text-amber-200"
                            title="已配置 SSL/TLS"
                          >
                            <Lock className="size-2.5" />
                            SSL
                          </span>
                        ) : null}
                        {!site.enabled ? (
                          <span className="rounded-full border border-white/[0.1] bg-white/[0.04] px-1.5 py-px text-[10px] text-slate-400" data-testid={`site-disabled-badge-${site.name}`}>
                            未启用
                          </span>
                        ) : null}
                      </div>
                      <div className="mono mt-0.5 truncate text-[10.5px] text-slate-500" title={site.path}>
                        {site.path}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {busy ? <Loader2 className="size-3.5 animate-spin text-emerald-300" /> : null}
                    <Switch
                      data-testid={`site-toggle-${site.name}`}
                      checked={site.enabled}
                      disabled={togglingId !== null}
                      onCheckedChange={(v) => void handleToggle(site, v)}
                      aria-label={`${site.enabled ? "停用" : "启用"}站点 ${site.name}`}
                      title={site.enabled ? "点击停用站点" : "点击启用站点"}
                    />
                  </div>
                </div>

                {/* 信息 chips */}
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  {(site.listens || []).length > 0 ? (
                    (site.listens || []).map((l) => (
                      <span key={l} className="mono rounded-md border border-cyan-400/20 bg-cyan-400/[0.07] px-1.5 py-px text-[10.5px] text-cyan-200" title="listen">
                        {l}
                      </span>
                    ))
                  ) : (
                    <span className="mono text-[10.5px] text-slate-500">未解析到 listen</span>
                  )}
                  {(site.serverNames || []).map((n) => (
                    <span key={n} className="inline-flex items-center gap-1 rounded-md bg-white/[0.04] px-1.5 py-px text-[10.5px] text-slate-300" title="server_name">
                      <Globe className="size-2.5 text-emerald-300/70" />
                      {n}
                    </span>
                  ))}
                </div>

                {/* 目标摘要 */}
                <div className="mt-2.5 space-y-1 text-[11.5px]">
                  {(targets.proxyPass || []).length > 0 ? (
                    <div className="flex items-start gap-1.5 text-slate-300">
                      <ArrowRight className="mt-0.5 size-3 shrink-0 text-violet-300" />
                      <span className="min-w-0 break-all">
                        <span className="text-slate-500">反向代理 </span>
                        <span className="mono text-violet-200">{(targets.proxyPass || []).join(", ")}</span>
                      </span>
                    </div>
                  ) : null}
                  {(targets.root || []).length > 0 ? (
                    <div className="flex items-start gap-1.5 text-slate-300">
                      <Server className="mt-0.5 size-3 shrink-0 text-sky-300" />
                      <span className="min-w-0 break-all">
                        <span className="text-slate-500">根目录 </span>
                        <span className="mono text-sky-200">{(targets.root || []).join(", ")}</span>
                      </span>
                    </div>
                  ) : null}
                  {(targets.redirect || []).length > 0 ? (
                    <div className="flex items-start gap-1.5 text-slate-300">
                      <ArrowRight className="mt-0.5 size-3 shrink-0 text-amber-300" />
                      <span className="min-w-0 break-all">
                        <span className="text-slate-500">返回 / 重定向 </span>
                        <span className="mono text-amber-200">{(targets.redirect || []).join(", ")}</span>
                      </span>
                    </div>
                  ) : null}
                  {(targets.proxyPass || []).length === 0 && (targets.root || []).length === 0 && (targets.redirect || []).length === 0 ? (
                    <div className="text-slate-500">{site.summary || "无 server 摘要"}</div>
                  ) : null}
                </div>

                {toggleErr ? (
                  <div className="mt-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-2.5 py-2 text-[11px] text-rose-200" role="alert">
                    <div className="font-medium">{toggleErr.message}</div>
                    {toggleErr.details ? (
                      <pre className="mono scrollbar-thin mt-1 max-h-[100px] overflow-auto whitespace-pre-wrap text-[10.5px] text-rose-100/80">{toggleErr.details}</pre>
                    ) : null}
                  </div>
                ) : null}

                {/* 底部操作 */}
                <div className="mt-3.5 flex items-center justify-between gap-2 border-t border-white/[0.06] pt-3">
                  <span className="mono truncate text-[10px] text-slate-500" title="最后修改时间">
                    {site.mtime ? `更新于 ${formatTime(site.mtime)} · ` : ""}
                    {site.size}B
                  </span>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-[11px] text-slate-300"
                      data-testid={`site-view-${site.name}`}
                      title="查看配置"
                      aria-label={`查看站点 ${site.name} 配置`}
                      onClick={() => void openView(site)}
                    >
                      <Eye className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-[11px] text-cyan-200 hover:text-cyan-100"
                      data-testid={`site-edit-${site.name}`}
                      title="编辑配置"
                      aria-label={`编辑站点 ${site.name}`}
                      onClick={() => openEdit(site)}
                    >
                      <Pencil className="size-3.5" />
                      编辑
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-[11px] text-rose-300 hover:bg-rose-500/10 hover:text-rose-200"
                      data-testid={`site-delete-${site.name}`}
                      title="删除站点"
                      aria-label={`删除站点 ${site.name}`}
                      onClick={() => {
                        setDeleteError(null);
                        setDeletingSite(site);
                      }}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 新建 / 编辑对话框 */}
      <SiteDialog
        open={dialogOpen}
        onOpenChange={(v) => {
          setDialogOpen(v);
          if (!v) setEditingSite(null);
        }}
        hostId={hostId}
        hostName={hostName}
        site={editingSite}
        templates={templates}
        onSaved={(site) => {
          onNotify(site ? `站点 ${site.name} 已保存并通过校验` : "站点已保存并通过校验", "success");
          onChanged();
        }}
      />

      {/* 查看配置对话框 */}
      <Dialog open={Boolean(viewingSite)} onOpenChange={(v) => { if (!v) setViewingSite(null); }}>
        <DialogContent data-testid="nginx-site-view-dialog" className="max-w-3xl gap-3">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <FileCode2 className="size-4 text-emerald-300" />
              站点配置 · {viewingSite?.name}
            </DialogTitle>
            <DialogDescription className="mono text-[11px] text-slate-500">{viewingSite?.path}</DialogDescription>
          </DialogHeader>
          <div className="overflow-hidden rounded-xl border border-white/[0.08] bg-[#060b17]">
            <pre className="mono scrollbar-thin max-h-[55vh] min-h-[120px] overflow-auto whitespace-pre-wrap px-3.5 py-3 text-[12px] leading-[1.65] text-emerald-50/90">
              {viewLoading ? "正在读取…" : viewError ? `读取失败：${viewError}` : viewContent || "(空)"}
            </pre>
          </div>
          <DialogFooter>
            <Button type="button" variant="secondary" size="sm" onClick={() => setViewingSite(null)}>
              关闭
            </Button>
            {viewingSite ? (
              <Button
                type="button"
                variant="default"
                size="sm"
                onClick={() => {
                  const s = viewingSite;
                  setViewingSite(null);
                  openEdit(s);
                }}
              >
                <Pencil className="size-3.5" />
                编辑
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除确认对话框 */}
      <Dialog open={Boolean(deletingSite)} onOpenChange={(v) => { if (!v && !deleteBusy) setDeletingSite(null); }}>
        <DialogContent data-testid="nginx-site-delete-dialog" className="max-w-md gap-4">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base text-rose-100">
              <span className="flex size-8 items-center justify-center rounded-lg bg-rose-500/15 text-rose-300 ring-1 ring-inset ring-rose-400/30">
                <Trash2 className="size-4" />
              </span>
              删除站点 {deletingSite?.name}
            </DialogTitle>
            <DialogDescription className="text-xs leading-relaxed text-slate-400">
              将备份并删除该站点配置文件{deletingSite?.scope === "sites-available" ? "以及 sites-enabled 下的软链接" : "（含 .conf.disabled 变体）"}，随后运行 nginx -t 并重载服务。
              校验失败会自动回滚；备份保存在 <span className="mono text-slate-300">/etc/nginx/.nebula-backups/</span>。
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-xl border border-white/[0.07] bg-white/[0.025] px-3.5 py-2.5 text-[11.5px]">
            <div className="flex items-center gap-2 text-slate-300">
              <span className="mono truncate">{deletingSite?.path}</span>
            </div>
            {deletingSite?.serverNames?.length ? (
              <div className="mt-1 text-slate-500">域名：{deletingSite.serverNames.join(", ")}</div>
            ) : null}
          </div>
          {deleteError ? (
            <div className="rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200" role="alert">
              <div className="font-medium">删除失败</div>
              <pre className="mono scrollbar-thin mt-1 max-h-[120px] overflow-auto whitespace-pre-wrap text-[10.5px] text-rose-100/80">{deleteError}</pre>
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" disabled={deleteBusy} onClick={() => setDeletingSite(null)}>
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="btn-nginx-site-delete-confirm"
              disabled={deleteBusy}
              onClick={() => void handleDelete()}
            >
              {deleteBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
              {deleteBusy ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
