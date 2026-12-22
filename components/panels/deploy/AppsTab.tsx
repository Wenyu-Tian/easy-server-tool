"use client";

import * as React from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Camera,
  CheckCircle2,
  Clock,
  Eye,
  FileText,
  Flame,
  FolderKanban,
  Layers,
  Loader2,
  Play,
  Power,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Square,
  Trash2,
  Undo2,
  Activity,
  ShieldAlert,
  TerminalSquare,
  XCircle,
} from "lucide-react";
import { describeEndpointError, errorMessage } from "@/lib/api";
import {
  createSnapshot,
  deleteApp,
  getApp,
  getAppLogs,
  isUnsupportedError,
  listApps,
  preheatVersion,
  restartApp,
  rollbackToVersion,
  runBatchApps,
  startApp,
  stopApp,
  stopPreheat,
} from "@/lib/panels/deploy/api";
import {
  appStatusMeta,
  asArray,
  deployStatusMeta,
  fmtBytes,
  fmtTime,
  type AppDetailResponse,
  type AppSummary,
  type BatchAppResult,
  type DeployFeatures,
  type DeployResult,
  type DeploymentRecord,
  type NotifyType,
  type PreheatInstance,
  type ReleaseVersion,
} from "@/lib/panels/deploy/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { Checkbox, CopyButton, ErrorBanner, InfoBanner, LoadingBlock, PanelSection, StatusBadge, selectClass } from "./shared";
import { OnboardingGuide } from "./OnboardingGuide";
import { DeployLiveLog } from "./DeployLiveLog";

export interface AppsTabProps {
  notify: (msg: string, type?: NotifyType) => void;
  onChanged: () => void;
  refreshTick: number;
  features?: DeployFeatures;
  onGoTokens?: () => void;
  onGoSettings?: () => void;
}

const BATCH_ACTIONS: { key: "start" | "stop" | "restart" | "rollback"; label: string; danger?: boolean; desc: string }[] = [
  { key: "start", label: "启动", desc: "启动所选应用（按当前版本）" },
  { key: "stop", label: "停止", desc: "停止所选应用（稍后可再次启动）" },
  { key: "restart", label: "重启", desc: "重启所选应用" },
  { key: "rollback", label: "回滚到上一版本", danger: true, desc: "将所选应用切回各自的上一个稳定版本（不恢复数据）" },
];

export function AppsTab({ notify, onChanged, refreshTick, features, onGoTokens, onGoSettings }: AppsTabProps) {
  const [apps, setApps] = React.useState<AppSummary[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const [selectedId, setSelectedId] = React.useState<string | null>(null);

  const [projectFilter, setProjectFilter] = React.useState("all");
  const [selecting, setSelecting] = React.useState(false);
  const [checkedIds, setCheckedIds] = React.useState<Set<string>>(() => new Set());
  const [batchAction, setBatchAction] = React.useState<"start" | "stop" | "restart" | "rollback">("restart");
  const [batchBusy, setBatchBusy] = React.useState(false);
  const [batchConfirmOpen, setBatchConfirmOpen] = React.useState(false);
  const [batchResults, setBatchResults] = React.useState<BatchAppResult[] | null>(null);
  const [batchError, setBatchError] = React.useState("");

  const loadApps = React.useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError("");
    try {
      const res = await listApps();
      const list = asArray(res.apps ?? res.items);
      setApps(list);
      setCheckedIds((cur) => {
        if (cur.size === 0) return cur;
        const ids = new Set(list.map((a) => a.appId));
        const next = new Set<string>();
        for (const id of cur) if (ids.has(id)) next.add(id);
        return next;
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadApps();
  }, [loadApps, refreshTick]);

  const projects = React.useMemo(() => {
    const map = new Map<string, { id: string; count: number; names: string[] }>();
    for (const a of apps) {
      const pid = a.projectId || "default";
      if (!map.has(pid)) map.set(pid, { id: pid, count: 0, names: [] });
      const entry = map.get(pid)!;
      entry.count += 1;
      entry.names.push(a.name || a.appId);
    }
    return Array.from(map.values());
  }, [apps]);

  const filteredApps = React.useMemo(() => {
    if (projectFilter === "all") return apps;
    return apps.filter((a) => (a.projectId || "default") === projectFilter);
  }, [apps, projectFilter]);

  // 当前筛选下按项目分组（用于分组标题）。
  const grouped = React.useMemo(() => {
    const map = new Map<string, AppSummary[]>();
    for (const a of filteredApps) {
      const pid = a.projectId || "default";
      if (!map.has(pid)) map.set(pid, []);
      map.get(pid)!.push(a);
    }
    return Array.from(map.entries());
  }, [filteredApps]);

  const toggleChecked = (appId: string, next: boolean) => {
    setCheckedIds((cur) => {
      const set = new Set(cur);
      if (next) set.add(appId);
      else set.delete(appId);
      return set;
    });
  };

  const executeBatch = async () => {
    const ids = filteredApps.filter((a) => checkedIds.has(a.appId)).map((a) => a.appId);
    if (ids.length === 0) {
      setBatchError("请先选择至少一个应用");
      return;
    }
    setBatchBusy(true);
    setBatchError("");
    setBatchConfirmOpen(false);
    try {
      const { res, fallback } = await runBatchApps(batchAction, ids);
      const nameById = new Map(apps.map((a) => [a.appId, a.name || a.appId]));
      const results = asArray(res.results ?? res.items).map((r) => ({ ...r, name: r.name || nameById.get(r.appId) }));
      setBatchResults(results);
      if (fallback) setBatchError("");
      const failed = results.filter((r) => r.ok === false).length;
      const label = BATCH_ACTIONS.find((x) => x.key === batchAction)?.label || batchAction;
      if (results.length === 0) {
        notify(`批量${label}已提交`, "success");
      } else if (failed > 0) {
        notify(`批量${label}完成：成功 ${results.length - failed} 个，失败 ${failed} 个`, "error");
      } else {
        notify(`批量${label}完成：共 ${results.length} 个应用`, "success");
      }
      await loadApps(true);
      onChanged();
    } catch (err) {
      const msg = errorMessage(err);
      setBatchError(msg);
      notify(msg, "error");
    } finally {
      setBatchBusy(false);
    }
  };

  const requestBatch = () => {
    setBatchError("");
    if (checkedIds.size === 0) {
      setBatchError("请先勾选要操作的应用");
      return;
    }
    const meta = BATCH_ACTIONS.find((x) => x.key === batchAction);
    if (meta?.danger) {
      setBatchConfirmOpen(true);
      return;
    }
    void executeBatch();
  };

  if (selectedId) {
    return (
      <AppDetail
        appId={selectedId}
        notify={notify}
        onBack={() => setSelectedId(null)}
        onChanged={() => {
          void loadApps(true);
          onChanged();
        }}
        refreshTick={refreshTick}
        features={features}
      />
    );
  }

  return (
    <div className="space-y-3" data-testid="deploy-apps-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-cyan-400/25 bg-cyan-400/[0.07] px-2.5 py-1 text-[11px] text-cyan-200">
            <Activity className="size-3.5" /> 共 <span className="mono font-semibold text-slate-200">{apps.length}</span> 个应用
          </span>
          {apps.length > 0 ? (
            <>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.03] px-2.5 py-1 text-[11px] text-slate-300">
                <FolderKanban className="size-3.5" /> 项目 <span className="mono font-semibold text-slate-200">{projects.length}</span>
              </span>
              <select
                className={cn(selectClass, "h-8 w-auto min-w-[150px] py-1 text-xs")}
                data-testid="deploy-apps-project-filter"
                aria-label="按项目筛选"
                value={projectFilter}
                onChange={(e) => setProjectFilter(e.target.value)}
              >
                <option value="all">全部项目（{apps.length}）</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    项目 {p.names[0] || p.id}（{p.count}）
                  </option>
                ))}
              </select>
            </>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {apps.length > 0 ? (
            <Button
              type="button"
              variant={selecting ? "default" : "secondary"}
              size="sm"
              data-testid="deploy-apps-select-toggle"
              onClick={() => {
                setSelecting((v) => !v);
                if (selecting) setCheckedIds(new Set());
              }}
            >
              <Layers className="size-3.5" /> {selecting ? "退出批量选择" : "批量选择"}
            </Button>
          ) : null}
          <Button type="button" variant="secondary" size="sm" onClick={() => void loadApps()} disabled={loading}>
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} /> 刷新
          </Button>
        </div>
      </div>

      {/* 安装引导（有应用时折叠为紧凑条） */}
      {!loading && apps.length > 0 ? (
        <OnboardingGuide variant="compact" onGoTokens={onGoTokens} onGoSettings={onGoSettings} testId="deploy-onboarding-compact" />
      ) : null}

      {/* 批量操作栏 */}
      {selecting && apps.length > 0 ? (
        <div
          data-testid="deploy-apps-batch-bar"
          className="glass-subtle flex flex-wrap items-center justify-between gap-2 rounded-2xl border-cyan-400/20 px-3.5 py-2.5"
        >
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300">
            <span>
              已选 <span className="mono font-semibold text-cyan-200">{checkedIds.size}</span> / {filteredApps.length}
            </span>
            <button
              type="button"
              className="text-[11px] text-cyan-300 underline-offset-2 hover:underline"
              onClick={() => setCheckedIds(new Set(checkedIds.size === filteredApps.length ? [] : filteredApps.map((a) => a.appId)))}
            >
              {checkedIds.size === filteredApps.length ? "取消全选" : "全选当前列表"}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <select
              className={cn(selectClass, "h-8 w-auto min-w-[150px] py-1 text-xs")}
              data-testid="deploy-apps-batch-action"
              value={batchAction}
              onChange={(e) => setBatchAction(e.target.value as typeof batchAction)}
              disabled={batchBusy}
              aria-label="批量操作"
            >
              {BATCH_ACTIONS.map((a) => (
                <option key={a.key} value={a.key}>
                  {a.label}
                </option>
              ))}
            </select>
            <Button
              type="button"
              variant={batchAction === "rollback" ? "destructive" : "default"}
              size="sm"
              data-testid="deploy-apps-batch-run"
              onClick={requestBatch}
              disabled={batchBusy || checkedIds.size === 0}
            >
              {batchBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />} 执行批量操作
            </Button>
          </div>
        </div>
      ) : null}

      <ErrorBanner message={error} onRetry={() => void loadApps()} testId="deploy-apps-error" />
      <ErrorBanner message={batchError} testId="deploy-batch-error" />

      {batchResults ? (
        <PanelSection
          title={
            <>
              <Layers className="size-4 text-cyan-300" /> 批量操作结果（成功 {batchResults.filter((r) => r.ok !== false).length} / 共{" "}
              {batchResults.length}）
            </>
          }
          testId="deploy-batch-results"
          actions={
            <Button type="button" variant="ghost" size="sm" onClick={() => setBatchResults(null)}>
              关闭
            </Button>
          }
        >
          <div className="space-y-1">
            {batchResults.map((r) => (
              <div
                key={r.appId}
                data-testid={`deploy-batch-result-${r.appId}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5 text-[11px]"
              >
                <span className="flex items-center gap-1.5">
                  {r.ok === false ? (
                    <XCircle className="size-3.5 text-rose-300" />
                  ) : (
                    <CheckCircle2 className="size-3.5 text-emerald-300" />
                  )}
                  <span className="text-slate-200">{r.name || r.appId}</span>
                  {typeof r.version === "number" && r.version > 0 ? <span className="mono text-cyan-200">v{r.version}</span> : null}
                </span>
                <span className={cn("break-words", r.ok === false ? "text-rose-200" : "text-slate-400")}>
                  {r.ok === false
                    ? typeof r.error === "string"
                      ? r.error
                      : r.error?.message || r.message || "操作失败"
                    : r.message || r.status || "成功"}
                </span>
              </div>
            ))}
          </div>
        </PanelSection>
      ) : null}

      {loading && apps.length === 0 ? (
        <LoadingBlock label="正在加载应用列表…" testId="deploy-apps-loading" />
      ) : apps.length === 0 ? (
        <div data-testid="deploy-apps-empty" className="space-y-3">
          <OnboardingGuide variant="full" onGoTokens={onGoTokens} onGoSettings={onGoSettings} testId="deploy-onboarding-guide" />
        </div>
      ) : filteredApps.length === 0 ? (
        <div className="glass-subtle flex min-h-[120px] flex-col items-center justify-center gap-1 rounded-2xl px-4 text-center text-xs text-slate-400">
          当前项目筛选下没有应用。
          <button type="button" className="text-cyan-300 underline-offset-2 hover:underline" onClick={() => setProjectFilter("all")}>
            查看全部项目
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {grouped.map(([pid, list]) => (
            <div key={pid} data-testid={`deploy-project-group-${pid}`}>
              {projectFilter === "all" && grouped.length > 1 ? (
                <div className="mb-1.5 flex items-center gap-1.5 text-[11px] text-slate-500">
                  <FolderKanban className="size-3.5 text-violet-300/80" />
                  项目 <span className="font-medium text-slate-300">{list[0]?.name || pid}</span>
                  <span className="mono">({pid})</span>
                  <span>· {list.length} 个应用</span>
                </div>
              ) : null}
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {list.map((app) => {
                  const meta = appStatusMeta(app.status);
                  const checked = checkedIds.has(app.appId);
                  return (
                    <div
                      key={app.appId}
                      role="button"
                      tabIndex={0}
                      data-testid={`deploy-app-card-${app.appId}`}
                      onClick={() => setSelectedId(app.appId)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelectedId(app.appId);
                        }
                      }}
                      className={cn(
                        "glass-subtle group relative flex cursor-pointer flex-col gap-2 rounded-2xl p-3.5 text-left transition-all hover:border-cyan-400/35 hover:bg-cyan-400/[0.04]",
                        selecting && checked && "border-cyan-400/45 bg-cyan-400/[0.06]",
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 items-start gap-2">
                          {selecting ? (
                            <input
                              type="checkbox"
                              data-testid={`deploy-app-select-${app.appId}`}
                              checked={checked}
                              aria-label={`选择应用 ${app.name || app.appId}`}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => toggleChecked(app.appId, e.target.checked)}
                              className="mt-1 size-4 shrink-0 cursor-pointer accent-cyan-400"
                            />
                          ) : null}
                          <div className="min-w-0">
                            <div className="truncate text-sm font-semibold text-slate-100">{app.name || app.appId}</div>
                            <div className="mono mt-0.5 truncate text-[10.5px] text-slate-500">{app.appId}</div>
                          </div>
                        </div>
                        <StatusBadge meta={meta} testId={`deploy-app-status-${app.appId}`} />
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
                        <span className="rounded-md border border-white/10 bg-white/[0.03] px-1.5 py-0.5 font-mono text-cyan-200">
                          v{app.currentVersion ?? 0}
                        </span>
                        {app.stack ? <span className="rounded-md border border-white/10 bg-white/[0.03] px-1.5 py-0.5">{app.stack}</span> : null}
                        {app.environment ? (
                          <span className="rounded-md border border-white/10 bg-white/[0.03] px-1.5 py-0.5">{app.environment}</span>
                        ) : null}
                        {app.previousVersion && app.previousVersion !== app.currentVersion ? (
                          <span className="text-[10.5px] text-slate-500">上一版本 v{app.previousVersion}</span>
                        ) : null}
                      </div>
                      <div className="space-y-1 text-[11px]">
                        {app.url ? (
                          <div className="truncate text-slate-300">
                            <span className="text-slate-500">域名：</span>
                            <span className="mono">{app.url}</span>
                          </div>
                        ) : null}
                        {app.tempUrl ? (
                          <div className="truncate text-slate-400">
                            <span className="text-slate-500">临时地址：</span>
                            <span className="mono">{app.tempUrl}</span>
                          </div>
                        ) : null}
                      </div>
                      <div className="mt-auto flex items-center justify-between pt-1 text-[10.5px] text-slate-500">
                        <span>{fmtTime(app.updatedAt || app.createdAt)}</span>
                        <span className="inline-flex items-center gap-0.5 text-cyan-300/80 transition-colors group-hover:text-cyan-200">
                          查看详情 <Eye className="size-3" />
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 批量回滚确认 */}
      <Dialog open={batchConfirmOpen} onOpenChange={(open) => { if (!batchBusy) setBatchConfirmOpen(open); }}>
        <DialogContent className="max-w-md" data-testid="deploy-batch-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <AlertTriangle className="size-4 text-rose-300" /> 批量回滚确认
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <div className="text-xs leading-relaxed text-slate-300">
              将把已选的 <span className="font-semibold text-slate-100">{checkedIds.size}</span> 个应用切换到各自的
              <span className="font-semibold text-slate-100"> 上一个稳定版本</span>（不恢复数据库与数据目录）。
            </div>
            <InfoBanner tone="amber">
              每个应用都会先启动目标版本并做健康检查，通过后才切换流量；没有上一版本的应用会失败并在结果里说明。
            </InfoBanner>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setBatchConfirmOpen(false)} disabled={batchBusy}>
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              data-testid="deploy-batch-confirm"
              onClick={() => void executeBatch()}
              disabled={batchBusy}
            >
              {batchBusy ? <Loader2 className="size-4 animate-spin" /> : <Undo2 className="size-4" />} 确认批量回滚
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* ------------------------------ 应用详情 ------------------------------ */

interface LiveLogState {
  deployId?: string | null;
  since?: string | null;
  kind: "deploy" | "rollback" | "recover" | "preheat" | "any";
  version?: number;
  title?: string;
}

function AppDetail({
  appId,
  notify,
  onBack,
  onChanged,
  refreshTick,
  features,
}: {
  appId: string;
  notify: (msg: string, type?: NotifyType) => void;
  onBack: () => void;
  onChanged: () => void;
  refreshTick: number;
  features?: DeployFeatures;
}) {
  const [detail, setDetail] = React.useState<AppDetailResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const [busy, setBusy] = React.useState<string | null>(null);

  const [logs, setLogs] = React.useState<string[] | null>(null);
  const [logsMeta, setLogsMeta] = React.useState<{ version?: number; truncated?: boolean } | null>(null);
  const [logsLoading, setLogsLoading] = React.useState(false);
  const [logsError, setLogsError] = React.useState("");

  const [rollbackVersion, setRollbackVersion] = React.useState<string>("");
  const [rollbackResult, setRollbackResult] = React.useState<DeployResult | null>(null);
  const [snapshotLabel, setSnapshotLabel] = React.useState("");
  const [showSnapshots, setShowSnapshots] = React.useState(false);

  // v1: 回滚危险操作确认弹窗
  const [rollbackDialog, setRollbackDialog] = React.useState<{ version: number; fromCurrent: number } | null>(null);
  const [rollbackReason, setRollbackReason] = React.useState("");
  const [rollbackAck, setRollbackAck] = React.useState(false);
  const [rollbackDialogError, setRollbackDialogError] = React.useState("");

  // v1: 预热状态（version → instance）
  const [preheats, setPreheats] = React.useState<Record<number, PreheatInstance>>({});
  const [preheatBusy, setPreheatBusy] = React.useState<number | null>(null);
  const [preheatHint, setPreheatHint] = React.useState<{ version: number; message: string; tone: "amber" | "cyan" | "rose" } | null>(null);

  // v1: 实时部署日志
  const [liveLog, setLiveLog] = React.useState<LiveLogState | null>(null);

  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [deleteStep, setDeleteStep] = React.useState<1 | 2>(1);
  const [deleteAck, setDeleteAck] = React.useState(false);
  const [deleteData, setDeleteData] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState("");

  const load = React.useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError("");
      try {
        const res = await getApp(appId);
        setDetail(res);
        if (Array.isArray(res.preheats)) {
          const map: Record<number, PreheatInstance> = {};
          for (const p of res.preheats) {
            if (typeof p.version === "number") map[p.version] = p;
          }
          setPreheats((cur) => ({ ...cur, ...map }));
        }
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [appId],
  );

  React.useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const app = detail?.app || null;
  const previousVersion =
    app?.previousVersion && app.previousVersion !== app.currentVersion ? app.previousVersion : 0;
  const versions = asArray(detail?.versions);
  const deployments = asArray(detail?.deployments);
  const snapshots = asArray(detail?.snapshots);
  const domains = asArray(detail?.domains);
  const bindings = asArray(detail?.databases);
  const quota = detail?.quota || {};
  const dataSizeBytes = detail?.runtimeInfo?.dataSizeBytes ?? 0;
  const diskQuotaBytes = quota.diskMb ? quota.diskMb * 1024 * 1024 : 0;
  const overQuota = diskQuotaBytes > 0 && dataSizeBytes > diskQuotaBytes;
  const nearQuota = diskQuotaBytes > 0 && !overQuota && dataSizeBytes > diskQuotaBytes * 0.9;

  const runAction = async (key: string, fn: () => Promise<string>, notifyType: NotifyType = "success") => {
    setBusy(key);
    try {
      const msg = await fn();
      notify(msg, notifyType);
      await load(true);
      onChanged();
    } catch (err) {
      notify(errorMessage(err), "error");
    } finally {
      setBusy(null);
    }
  };

  const isCurrent = (v: ReleaseVersion) => app?.currentVersion === v.version;
  const isPrevious = (v: ReleaseVersion) => previousVersion > 0 && previousVersion === v.version;

  const openRollbackDialog = (targetVersion: number) => {
    setRollbackDialog({ version: targetVersion, fromCurrent: app?.currentVersion ?? 0 });
    setRollbackReason("");
    setRollbackAck(false);
    setRollbackDialogError("");
  };

  const handleRollbackConfirm = async () => {
    if (!rollbackDialog) return;
    const toVersion = rollbackDialog.version;
    const startedAt = new Date().toISOString();
    setBusy("rollback");
    setRollbackDialogError("");
    try {
      const res = await rollbackToVersion(appId, toVersion, rollbackReason.trim() || "console rollback");
      setRollbackResult(res);
      if (res.ok === false || res.status === "failed") {
        throw new Error(res.error?.message || res.message || "回滚失败");
      }
      setRollbackDialog(null);
      // 打开实时部署日志面板（SSE 或轮询兜底），显示回滚步骤与日志。
      setLiveLog({
        deployId: res.deployId || null,
        since: startedAt,
        kind: "rollback",
        version: toVersion,
        title: `回滚到 v${toVersion} · 实时步骤与日志`,
      });
      notify(res.message || `已回滚到 v${res.version ?? toVersion}`, "success");
      await load(true);
      onChanged();
    } catch (err) {
      const msg = errorMessage(err);
      setRollbackDialogError(msg);
      notify(msg, "error");
      try {
        await load(true);
      } catch {
        /* ignore */
      }
    } finally {
      setBusy(null);
    }
  };

  const handleSnapshot = () => {
    void runAction("snapshot", async () => {
      const label = snapshotLabel.trim() || `手动快照 ${new Date().toLocaleString()}`;
      await createSnapshot(appId, label);
      setSnapshotLabel("");
      setShowSnapshots(true);
      return "快照已创建";
    });
  };

  const handlePower = (kind: "start" | "stop" | "restart") => {
    void runAction(kind, async () => {
      if (kind === "start") await startApp(appId);
      else if (kind === "stop") await stopApp(appId);
      else await restartApp(appId);
      return kind === "start" ? "应用已启动" : kind === "stop" ? "应用已停止" : "应用已重启";
    });
  };

  const handlePreheat = async (version: number) => {
    setPreheatBusy(version);
    setPreheatHint(null);
    try {
      const res = await preheatVersion(appId, { version });
      const inst = res.preheat || res.preview || {
        version: res.version ?? version,
        port: res.port,
        previewUrl: res.previewUrl || res.url,
        status: "running",
      };
      if (!inst.previewUrl && !inst.url && !inst.tempUrl) {
        inst.previewUrl = res.previewUrl || res.url;
      }
      if (!inst.id) inst.id = (res.previewId as string | undefined) || (res.preview?.id as string | undefined) || inst.instanceId;
      setPreheats((cur) => ({ ...cur, [version]: { ...inst, version } }));
      notify(`v${version} 预热实例已启动${inst.previewUrl || inst.url ? `：${inst.previewUrl || inst.url}` : ""}`, "success");
    } catch (err) {
      if (isUnsupportedError(err)) {
        setPreheatHint({
          version,
          tone: "amber",
          message: `当前后端尚未提供版本预热接口（/console/apps/${appId}/preheat）；现有版本仍可直接回滚切换。`,
        });
      } else {
        const msg = describeEndpointError(err, `/console/apps/${appId}/preheat`);
        setPreheatHint({ version, tone: "rose", message: msg });
        notify(msg, "error");
      }
    } finally {
      setPreheatBusy(null);
    }
  };

  const handleStopPreheat = async (version: number, inst: PreheatInstance) => {
    const id = inst.id || inst.instanceId;
    if (!id) {
      setPreheats((cur) => {
        const next = { ...cur };
        delete next[version];
        return next;
      });
      return;
    }
    setPreheatBusy(version);
    try {
      await stopPreheat(appId, id);
      setPreheats((cur) => {
        const next = { ...cur };
        delete next[version];
        return next;
      });
      notify(`已停止 v${version} 预热实例`, "info");
    } catch (err) {
      if (isUnsupportedError(err)) {
        setPreheats((cur) => {
          const next = { ...cur };
          delete next[version];
          return next;
        });
      } else {
        notify(describeEndpointError(err, `/console/apps/${appId}/previews/${id}/stop`), "error");
      }
    } finally {
      setPreheatBusy(null);
    }
  };

  const loadLogs = async () => {
    setLogsLoading(true);
    setLogsError("");
    try {
      const res = await getAppLogs(appId, 300);
      setLogs(asArray(res.lines));
      setLogsMeta({ version: res.version, truncated: res.truncated });
    } catch (err) {
      setLogsError(errorMessage(err));
    } finally {
      setLogsLoading(false);
    }
  };

  const openDelete = () => {
    setDeleteStep(1);
    setDeleteAck(false);
    setDeleteData(false);
    setDeleteError("");
    setDeleteOpen(true);
  };

  const handleDelete = async () => {
    setBusy("delete");
    setDeleteError("");
    try {
      await deleteApp(appId, deleteData);
      setDeleteOpen(false);
      notify("应用已删除", "success");
      onChanged();
      onBack();
    } catch (err) {
      const msg = errorMessage(err);
      setDeleteError(msg);
      notify(msg, "error");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4" data-testid="deploy-app-detail">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" data-testid="deploy-app-back" onClick={onBack}>
            <ArrowLeft className="size-3.5" /> 返回列表
          </Button>
          {app ? (
            <>
              <span className="text-sm font-semibold text-slate-100">{app.name || app.appId}</span>
              <StatusBadge meta={appStatusMeta(app.status)} testId="deploy-app-detail-status" />
              <span className="mono rounded-md border border-cyan-400/25 bg-cyan-400/[0.07] px-1.5 py-0.5 text-[11px] text-cyan-200">
                v{app.currentVersion ?? 0}
              </span>
              {app.projectId ? (
                <span className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.03] px-1.5 py-0.5 text-[10.5px] text-slate-400">
                  <FolderKanban className="size-3" /> 项目 <span className="mono">{app.projectId}</span>
                </span>
              ) : null}
            </>
          ) : null}
        </div>
        <Button type="button" variant="ghost" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} /> 刷新
        </Button>
      </div>

      <ErrorBanner message={error} onRetry={() => void load()} testId="deploy-app-detail-error" />

      {loading && !detail ? <LoadingBlock label="正在加载应用详情…" testId="deploy-app-detail-loading" /> : null}

      {detail ? (
        <>
          {/* 顶部信息 + 操作 */}
          <PanelSection testId="deploy-app-overview">
            <div className="grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
              <InfoCell label="应用 ID" value={appId} mono />
              <InfoCell label="状态" value={<StatusBadge meta={appStatusMeta(app?.status)} />} />
              <InfoCell label="当前版本" value={`v${app?.currentVersion ?? 0}`} mono />
              <InfoCell label="上一版本" value={previousVersion ? `v${previousVersion}` : "—"} mono />
              <InfoCell label="技术栈" value={app?.stack || "—"} />
              <InfoCell label="运行环境" value={app?.environment || "—"} />
              <InfoCell label="端口" value={detail.runtimeInfo?.port ? String(detail.runtimeInfo.port) : app?.port ? String(app.port) : "—"} mono />
              <InfoCell label="数据目录" value={fmtBytes(detail.runtimeInfo?.dataSizeBytes)} />
              <InfoCell label="域名地址" value={app?.url || "—"} mono className="sm:col-span-2" />
              <InfoCell label="临时地址" value={app?.tempUrl || "—"} mono className="sm:col-span-2" />
              <InfoCell
                label="配额"
                value={
                  quota.memoryMb || quota.cpu || quota.diskMb
                    ? `${quota.memoryMb ?? "—"} MB 内存 · ${quota.cpu ?? "—"} CPU · ${quota.diskMb ?? "—"} MB 磁盘`
                    : "默认配额"
                }
                className="sm:col-span-2"
              />
              <InfoCell label="磁盘用量" value={`${fmtBytes(detail.runtimeInfo?.dataSizeBytes)}${quota.diskMb ? ` / ${quota.diskMb} MB` : ""}`} className="sm:col-span-2" />
            </div>

            {overQuota ? (
              <InfoBanner tone="rose" className="mt-3" testId="deploy-quota-warning">
                <span className="flex items-start gap-1.5">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                  <span>
                    磁盘用量已超出应用配额（{fmtBytes(dataSizeBytes)} / 配额 {quota.diskMb} MB）。新的发布可能被拒绝（ND_E_QUOTA），
                    请清理数据目录或在上方配额中调整。
                  </span>
                </span>
              </InfoBanner>
            ) : nearQuota ? (
              <InfoBanner tone="amber" className="mt-3" testId="deploy-quota-warning">
                磁盘用量已接近配额上限（{fmtBytes(dataSizeBytes)} / {quota.diskMb} MB，超过 90%），建议关注数据增长。
              </InfoBanner>
            ) : null}

            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="deploy-start-btn"
                onClick={() => handlePower("start")}
                disabled={busy !== null || app?.status === "running"}
              >
                {busy === "start" ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />} 启动
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="deploy-stop-btn"
                onClick={() => handlePower("stop")}
                disabled={busy !== null || app?.status === "stopped" || app?.status === "creating"}
              >
                {busy === "stop" ? <Loader2 className="size-3.5 animate-spin" /> : <Square className="size-3.5" />} 停止
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="deploy-restart-btn"
                onClick={() => handlePower("restart")}
                disabled={busy !== null || !app?.currentVersion}
              >
                {busy === "restart" ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />} 重启
              </Button>
              <span className="mx-1 h-4 w-px bg-white/10" />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="deploy-snapshots-toggle"
                onClick={() => setShowSnapshots((v) => !v)}
              >
                <Camera className="size-3.5" /> {showSnapshots ? "收加快照" : `查看快照（${snapshots.length}）`}
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                data-testid="deploy-delete-btn"
                onClick={openDelete}
                disabled={busy !== null}
              >
                <Trash2 className="size-3.5" /> 删除应用
              </Button>
            </div>
          </PanelSection>

          {/* 实时部署日志（回滚/部署后显示） */}
          {liveLog ? (
            <DeployLiveLog
              appId={appId}
              deployId={liveLog.deployId}
              since={liveLog.since}
              kind={liveLog.kind}
              version={liveLog.version}
              title={liveLog.title}
              sseEnabled={Boolean(features?.sse)}
              onClose={() => setLiveLog(null)}
              onFinished={() => {
                void load(true);
                onChanged();
              }}
            />
          ) : null}

          {/* 回滚 */}
          <PanelSection
            title={
              <>
                <Undo2 className="size-4 text-amber-300" /> 回滚到历史版本
              </>
            }
            testId="deploy-rollback-section"
          >
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-[180px] flex-1">
                <div className="mb-1 text-[11px] text-slate-400">目标版本（留空则回滚到上一版本 v{previousVersion}）</div>
                <select
                  className={cn(selectClass, "mono")}
                  data-testid="deploy-rollback-version-select"
                  value={rollbackVersion}
                  onChange={(e) => setRollbackVersion(e.target.value)}
                  disabled={busy !== null}
                >
                  <option value="">默认（上一版本）</option>
                  {versions.map((v) => (
                    <option key={v.version} value={String(v.version)}>
                      v{v.version} · {v.stack || "unknown"} · {fmtTime(v.createdAt)}
                    </option>
                  ))}
                </select>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="deploy-rollback-btn"
                onClick={() => {
                  const chosen = rollbackVersion ? Number(rollbackVersion) : previousVersion;
                  if (!chosen) {
                    notify("没有可回滚的目标版本", "error");
                    return;
                  }
                  openRollbackDialog(chosen);
                }}
                disabled={busy !== null || (!previousVersion && !rollbackVersion)}
              >
                {busy === "rollback" ? <Loader2 className="size-3.5 animate-spin" /> : <Undo2 className="size-3.5" />}
                回滚代码（不恢复数据）
              </Button>
            </div>
            <div className="mt-2 text-[11px] leading-relaxed text-slate-500">
              普通回滚仅切换代码版本并重启（不会改动 data/ 与数据库）；点击后需要确认目标版本。如需同时恢复数据库与数据目录，请使用待确认流程中的「恢复代码与数据」。
            </div>
            {rollbackResult ? (
              <InfoBanner tone={rollbackResult.ok === false ? "rose" : "emerald"} className="mt-2" testId="deploy-rollback-result">
                回滚结果：{rollbackResult.message || rollbackResult.status || "完成"}
                {rollbackResult.version ? `（v${rollbackResult.version}）` : ""}
              </InfoBanner>
            ) : null}
          </PanelSection>

          {/* 快照 */}
          {showSnapshots ? (
            <PanelSection
              title={
                <>
                  <Camera className="size-4 text-cyan-300" /> 快照
                </>
              }
              testId="deploy-snapshots-section"
              actions={
                <div className="flex flex-wrap items-center gap-1.5">
                  <Input
                    className="h-8 w-44 text-xs"
                    placeholder="快照标签（可选）"
                    value={snapshotLabel}
                    onChange={(e) => setSnapshotLabel(e.target.value)}
                    data-testid="deploy-snapshot-label"
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid="deploy-snapshot-create-btn"
                    onClick={handleSnapshot}
                    disabled={busy !== null}
                  >
                    {busy === "snapshot" ? <Loader2 className="size-3.5 animate-spin" /> : <Camera className="size-3.5" />}
                    创建快照
                  </Button>
                </div>
              }
            >
              {snapshots.length === 0 ? (
                <div className="text-xs text-slate-500">暂无快照。发布前或手动创建后会出现在这里。</div>
              ) : (
                <div className="space-y-1.5">
                  {snapshots.map((s) => (
                    <div key={s.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-xs">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="mono text-cyan-200">{s.id}</span>
                          <span className="rounded-md border border-white/10 bg-white/[0.03] px-1.5 py-0.5 text-[10.5px] text-slate-300">
                            {s.kind || "snapshot"}
                          </span>
                          {s.fromVersion ? <span className="text-[10.5px] text-slate-400">from v{s.fromVersion}</span> : null}
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-400">
                          {s.label || "—"} · 数据库 {asArray(s.dbs).length} 个
                        </div>
                      </div>
                      <div className="text-right text-[10.5px] text-slate-500">
                        <div>{fmtBytes(s.sizeBytes)}</div>
                        <div>{fmtTime(s.createdAt)}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </PanelSection>
          ) : null}

          {/* 版本 */}
          <PanelSection
            title={
              <>
                <Clock className="size-4 text-cyan-300" /> 版本历史（{versions.length}）
              </>
            }
            testId="deploy-versions-section"
          >
            {versions.length === 0 ? (
              <div className="text-xs text-slate-500">暂无版本记录。让 AI 运行 nebula deploy 发布第一个版本后会出现。</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[760px] text-left text-xs">
                  <thead className="text-[11px] text-slate-500">
                    <tr className="border-b border-white/[0.07]">
                      <th className="px-2 py-1.5 font-medium">版本</th>
                      <th className="px-2 py-1.5 font-medium">标记</th>
                      <th className="px-2 py-1.5 font-medium">Bundle</th>
                      <th className="px-2 py-1.5 font-medium">技术栈</th>
                      <th className="px-2 py-1.5 font-medium">状态</th>
                      <th className="px-2 py-1.5 font-medium">创建时间</th>
                      <th className="px-2 py-1.5 text-right font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {versions.map((v) => {
                      const current = isCurrent(v);
                      const previous = isPrevious(v);
                      const inst = preheats[v.version];
                      const previewUrl = inst?.previewUrl || inst?.url || inst?.tempUrl || (inst?.port ? `http://127.0.0.1:${inst.port}/` : "");
                      const busyPreheat = preheatBusy === v.version;
                      return (
                        <React.Fragment key={v.version}>
                          <tr data-testid={`deploy-version-row-${v.version}`} className="border-b border-white/[0.04] last:border-0">
                            <td className="mono px-2 py-1.5 text-cyan-200">v{v.version}</td>
                            <td className="px-2 py-1.5">
                              <span className="flex flex-wrap items-center gap-1">
                                {current ? (
                                  <span
                                    data-testid={`deploy-version-current-${v.version}`}
                                    className="inline-flex items-center gap-1 rounded-full border border-emerald-400/35 bg-emerald-400/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-200"
                                  >
                                    <CheckCircle2 className="size-3" /> 当前 current
                                  </span>
                                ) : null}
                                {previous ? (
                                  <span
                                    data-testid={`deploy-version-previous-${v.version}`}
                                    className="inline-flex items-center gap-1 rounded-full border border-amber-400/35 bg-amber-400/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-200"
                                  >
                                    <Undo2 className="size-3" /> 上一版本 previous
                                  </span>
                                ) : null}
                                {!current && !previous ? <span className="text-[10.5px] text-slate-500">历史版本</span> : null}
                              </span>
                            </td>
                            <td className="mono max-w-[160px] truncate px-2 py-1.5 text-slate-400" title={v.bundleId || ""}>
                              {v.bundleId ? `${v.bundleId.slice(0, 12)}…` : "—"}
                            </td>
                            <td className="px-2 py-1.5 text-slate-300">{v.stack || "—"}</td>
                            <td className="px-2 py-1.5 text-slate-300">{v.status || "active"}</td>
                            <td className="px-2 py-1.5 text-slate-400">{fmtTime(v.createdAt)}</td>
                            <td className="px-2 py-1.5">
                              <div className="flex flex-wrap items-center justify-end gap-1">
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="sm"
                                  className="h-7 px-2 text-[11px]"
                                  data-testid={`deploy-version-preheat-${v.version}`}
                                  onClick={() => void handlePreheat(v.version)}
                                  disabled={busyPreheat || busy !== null}
                                  title="启动一个不接流量的预览实例，用于上线前验证"
                                >
                                  {busyPreheat ? <Loader2 className="size-3 animate-spin" /> : <Flame className="size-3" />} 预热
                                </Button>
                                <Button
                                  type="button"
                                  variant={current ? "ghost" : "outline"}
                                  size="sm"
                                  className="h-7 px-2 text-[11px]"
                                  data-testid={`deploy-version-rollback-${v.version}`}
                                  onClick={() => openRollbackDialog(v.version)}
                                  disabled={current || busy !== null || !v.version}
                                  title={current ? "当前正在运行此版本" : `回滚到 v${v.version}`}
                                >
                                  <Undo2 className="size-3" /> 回滚到此版本
                                </Button>
                              </div>
                            </td>
                          </tr>
                          {inst || preheatHint?.version === v.version ? (
                            <tr className="border-b border-white/[0.04]">
                              <td colSpan={7} className="px-2 pb-2">
                                {inst ? (
                                  <div
                                    data-testid={`deploy-preheat-preview-${v.version}`}
                                    className="flex flex-wrap items-center gap-2 rounded-xl border border-orange-400/25 bg-orange-400/[0.06] px-2.5 py-1.5 text-[11px] text-orange-100"
                                  >
                                    <Flame className="size-3.5 shrink-0 text-orange-300" />
                                    <span>v{v.version} 预热实例</span>
                                    {inst.status ? (
                                      <span className="rounded-full border border-white/10 bg-white/[0.04] px-1.5 py-0.5 text-[10px] text-slate-300">{inst.status}</span>
                                    ) : null}
                                    {inst.port ? <span className="mono text-slate-300">端口 {inst.port}</span> : null}
                                    {previewUrl ? (
                                      <>
                                        <a
                                          href={previewUrl}
                                          target="_blank"
                                          rel="noreferrer"
                                          className="mono min-w-0 flex-1 truncate text-cyan-200 underline-offset-2 hover:underline"
                                          data-testid={`deploy-preheat-url-${v.version}`}
                                        >
                                          {previewUrl}
                                        </a>
                                        <CopyButton text={previewUrl} label="复制地址" className="h-7 px-2 text-[11px]" />
                                      </>
                                    ) : (
                                      <span className="text-slate-400">（后端未返回预览地址）</span>
                                    )}
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      className="h-7 px-2 text-[11px]"
                                      data-testid={`deploy-preheat-stop-${v.version}`}
                                      onClick={() => void handleStopPreheat(v.version, inst)}
                                      disabled={busyPreheat}
                                    >
                                      停止预热
                                    </Button>
                                  </div>
                                ) : preheatHint ? (
                                  <InfoBanner tone={preheatHint.tone} testId="deploy-preheat-hint">
                                    {preheatHint.message}
                                  </InfoBanner>
                                ) : null}
                              </td>
                            </tr>
                          ) : null}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <div className="mt-2 text-[11px] leading-relaxed text-slate-500">
              预热（preheat）会在独立端口启动指定版本但不切换线上流量，验证无误后再回滚/切换到该版本；当前已运行的版本不会中断。
            </div>
          </PanelSection>

          {/* 部署历史 */}
          <PanelSection
            title={
              <>
                <ScrollText className="size-4 text-cyan-300" /> 部署历史（{deployments.length}）
              </>
            }
            testId="deploy-deployments-section"
          >
            {deployments.length === 0 ? (
              <div className="text-xs text-slate-500">暂无部署记录。</div>
            ) : (
              <div className="space-y-2">
                {deployments.map((dep) => (
                  <DeploymentRow
                    key={dep.deployId}
                    dep={dep}
                    onViewLive={() =>
                      setLiveLog({
                        deployId: dep.deployId,
                        since: dep.startedAt || null,
                        kind: (dep.kind as LiveLogState["kind"]) || "any",
                        version: dep.version,
                        title: `${dep.kind || "deploy"} v${dep.version ?? "?"} · 步骤与日志`,
                      })
                    }
                  />
                ))}
              </div>
            )}
          </PanelSection>

          {/* 日志 */}
          <PanelSection
            title={
              <>
                <FileText className="size-4 text-cyan-300" /> 运行日志
              </>
            }
            testId="deploy-logs-section"
            actions={
              <Button type="button" variant="secondary" size="sm" data-testid="deploy-logs-load-btn" onClick={() => void loadLogs()} disabled={logsLoading}>
                {logsLoading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
                {logs && logs.length > 0 ? "重新加载日志" : "加载日志"}
              </Button>
            }
          >
            <ErrorBanner message={logsError} className="mb-2" />
            {logs === null ? (
              <div className="text-xs text-slate-400">
                点击右上角「加载日志」查看最近 300 行运行日志；部署/回滚进行中时，上方「实时部署日志」会自动显示步骤与日志。
              </div>
            ) : logs.length === 0 ? (
              <div className="text-xs text-slate-500">暂无日志输出。</div>
            ) : (
              <>
                <div className="mb-1.5 text-[10.5px] text-slate-500">
                  版本 v{logsMeta?.version ?? app?.currentVersion ?? "?"}
                  {logsMeta?.truncated ? " · 已截断，仅显示最近 300 行" : ""}
                </div>
                <pre
                  data-testid="deploy-logs-content"
                  className="mono scrollbar-thin max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-xl border border-white/[0.07] bg-black/35 p-3 text-[11px] leading-relaxed text-slate-200"
                >
                  {logs.join("\n")}
                </pre>
              </>
            )}
          </PanelSection>

          {/* 绑定数据库 / 域名 */}
          {bindings.length > 0 || domains.length > 0 ? (
            <PanelSection title="绑定的数据库与域名" testId="deploy-app-bindings">
              <div className="grid gap-3 md:grid-cols-2">
                <div>
                  <div className="mb-1.5 text-[11px] font-medium text-slate-400">数据库（{bindings.length}）</div>
                  {bindings.length === 0 ? (
                    <div className="text-xs text-slate-500">无</div>
                  ) : (
                    <div className="space-y-1">
                      {bindings.map((b, i) => (
                        <div key={`${b.dbId || "db"}-${i}`} className="flex flex-wrap items-center gap-1.5 rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5 text-[11px]">
                          <span className="text-slate-200">{b.name || b.dbId}</span>
                          <span className="text-slate-500">{b.engine}</span>
                          {b.env
                            ? Object.entries(b.env).map(([k, v]) => (
                                <span key={k} className="mono rounded bg-cyan-400/10 px-1 py-px text-[10px] text-cyan-200" title={`${k} → ${v}`}>
                                  {v}
                                </span>
                              ))
                            : null}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div>
                  <div className="mb-1.5 text-[11px] font-medium text-slate-400">域名（{domains.length}）</div>
                  {domains.length === 0 ? (
                    <div className="text-xs text-slate-500">无</div>
                  ) : (
                    <div className="space-y-1">
                      {domains.map((d) => (
                        <div key={d.id} className="flex flex-wrap items-center gap-1.5 rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5 text-[11px]">
                          <span className="mono text-slate-200">{d.domain}</span>
                          <span className="text-slate-500">{d.status}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </PanelSection>
          ) : null}

          {detail.manifest ? (
            <PanelSection
              title="manifest.yaml"
              testId="deploy-manifest-section"
            >
              <details>
                <summary className="cursor-pointer select-none text-xs text-slate-400 hover:text-slate-200">展开查看</summary>
                <pre className="mono scrollbar-thin mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-xl border border-white/[0.07] bg-black/30 p-3 text-[11px] text-slate-300">
                  {detail.manifest}
                </pre>
              </details>
            </PanelSection>
          ) : null}
        </>
      ) : null}

      {/* 回滚确认（危险操作弹窗） */}
      <Dialog
        open={Boolean(rollbackDialog)}
        onOpenChange={(open) => {
          if (!open && busy !== "rollback") setRollbackDialog(null);
        }}
      >
        <DialogContent className="max-w-md" data-testid="deploy-rollback-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <AlertTriangle className="size-4 text-rose-300" /> 回滚到 v{rollbackDialog?.version ?? "?"}
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <div className="text-xs leading-relaxed text-slate-300">
              确定将应用 <span className="font-semibold text-slate-100">{app?.name || appId}</span> 从
              <span className="mono text-slate-100"> v{rollbackDialog?.fromCurrent || "?"}</span> 回滚到
              <span className="mono text-cyan-200"> v{rollbackDialog?.version ?? "?"}</span> 吗？
            </div>
            <InfoBanner tone="amber">
              普通回滚只切换代码版本并重启，不会恢复数据库和数据目录。回滚期间线上访问会短暂中断；如果新版本健康检查失败，当前版本会继续保留。
            </InfoBanner>
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-slate-300">回滚原因（可选，记录到审计与部署历史）</div>
              <Input
                data-testid="deploy-rollback-reason"
                placeholder="例如：新版接口异常，先回退"
                value={rollbackReason}
                onChange={(e) => setRollbackReason(e.target.value)}
                disabled={busy === "rollback"}
                maxLength={200}
              />
            </div>
            <Checkbox
              checked={rollbackAck}
              onChange={setRollbackAck}
              testId="deploy-rollback-ack"
              disabled={busy === "rollback"}
              label={`我已知晓：将把线上流量从 v${rollbackDialog?.fromCurrent || "?"} 切换到 v${rollbackDialog?.version ?? "?"}，不恢复数据。`}
            />
            <ErrorBanner message={rollbackDialogError} testId="deploy-rollback-dialog-error" />
          </DialogBody>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              data-testid="deploy-rollback-cancel"
              onClick={() => setRollbackDialog(null)}
              disabled={busy === "rollback"}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              data-testid="deploy-rollback-confirm"
              onClick={() => void handleRollbackConfirm()}
              disabled={!rollbackAck || busy === "rollback"}
            >
              {busy === "rollback" ? <Loader2 className="size-4 animate-spin" /> : <Undo2 className="size-4" />}
              确认回滚到 v{rollbackDialog?.version ?? "?"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除应用：双重确认 */}
      <Dialog
        open={deleteOpen}
        onOpenChange={(open) => {
          if (busy !== "delete") setDeleteOpen(open);
        }}
      >
        <DialogContent className="max-w-md" data-testid="deploy-delete-app-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <AlertTriangle className="size-4 text-rose-300" />
              {deleteStep === 1 ? "删除应用" : "再次确认删除"}
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            {deleteStep === 1 ? (
              <>
                <div className="text-xs leading-relaxed text-slate-300">
                  确定要删除应用 <span className="font-semibold text-slate-100">{app?.name || appId}</span> 吗？删除后将停止运行中的进程并移除配置与路由。
                </div>
                <InfoBanner tone="amber">此操作不可撤销。下一步需要再次确认。</InfoBanner>
              </>
            ) : (
              <>
                <div className="text-xs leading-relaxed text-rose-100">
                  这是高风险操作：应用 <span className="font-semibold">{app?.name || appId}</span> 将被永久删除。
                </div>
                <Checkbox
                  checked={deleteAck}
                  onChange={setDeleteAck}
                  testId="deploy-delete-app-ack"
                  label="我已知晓：删除应用不可撤销，相关域名与运行配置将被移除。"
                />
                <Checkbox
                  checked={deleteData}
                  onChange={setDeleteData}
                  testId="deploy-delete-app-data"
                  label="同时删除应用数据目录（data/、快照与日志）"
                />
                <ErrorBanner message={deleteError} testId="deploy-delete-app-error" />
              </>
            )}
          </DialogBody>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                if (deleteStep === 2) setDeleteStep(1);
                else setDeleteOpen(false);
              }}
              disabled={busy === "delete"}
            >
              {deleteStep === 2 ? "上一步" : "取消"}
            </Button>
            {deleteStep === 1 ? (
              <Button type="button" variant="destructive" data-testid="deploy-delete-app-next" onClick={() => setDeleteStep(2)}>
                下一步
              </Button>
            ) : (
              <Button
                type="button"
                variant="destructive"
                data-testid="deploy-delete-app-confirm"
                onClick={() => void handleDelete()}
                disabled={!deleteAck || busy === "delete"}
              >
                {busy === "delete" ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
                永久删除
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function InfoCell({
  label,
  value,
  mono,
  className,
}: {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("min-w-0 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2", className)}>
      <div className="text-[10.5px] text-slate-500">{label}</div>
      <div className={cn("mt-0.5 break-all text-slate-200", mono && "mono text-[11px]")}>{value}</div>
    </div>
  );
}

function DeploymentRow({ dep, onViewLive }: { dep: DeploymentRecord; onViewLive?: () => void }) {
  const meta = deployStatusMeta(dep.status);
  const changed = dep.changed || {};
  const changedKeys = (["code", "deps", "config"] as const).filter((k) => changed[k]);
  const health = dep.health || null;
  const stages = asArray(dep.stages);
  return (
    <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2.5 text-xs" data-testid={`deploy-deployment-${dep.deployId}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-slate-100">{dep.kind || "deploy"}</span>
        <span className="mono text-cyan-200">v{dep.version ?? 0}</span>
        <StatusBadge meta={meta} />
        {changedKeys.length > 0 ? (
          <span className="text-[10.5px] text-slate-400">变更：{changedKeys.join(" / ")}</span>
        ) : null}
        {health ? (
          <span
            className={cn(
              "inline-flex items-center gap-1 text-[10.5px]",
              health.ok ? "text-emerald-300" : "text-rose-300",
            )}
          >
            <Power className="size-3" /> 健康检查 {health.ok ? "通过" : "失败"}
            {health.statusCode ? ` (${health.statusCode})` : ""}
          </span>
        ) : null}
        {dep.rollback ? (
          <span className="inline-flex items-center gap-1 text-[10.5px] text-amber-300">
            <Undo2 className="size-3" />
            {dep.rollback.automatic ? "自动回滚" : "回滚"} → v{dep.rollback.toVersion ?? "?"}
          </span>
        ) : null}
        {stages.length > 0 ? (
          <span className="text-[10.5px] text-slate-500">
            步骤 <span className="mono text-slate-300">{stages.length}</span>
          </span>
        ) : null}
        {onViewLive ? (
          <button
            type="button"
            data-testid={`deploy-deployment-log-btn-${dep.deployId}`}
            onClick={onViewLive}
            className="ml-auto inline-flex items-center gap-1 rounded-md border border-cyan-400/25 bg-cyan-400/[0.06] px-2 py-0.5 text-[10.5px] text-cyan-200 transition-colors hover:bg-cyan-400/[0.12]"
          >
            <TerminalSquare className="size-3" /> 查看步骤/日志
          </button>
        ) : null}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] text-slate-500">
        <span>开始：{fmtTime(dep.startedAt)}</span>
        <span>结束：{fmtTime(dep.finishedAt)}</span>
        {dep.snapshotId ? <span className="mono">快照：{dep.snapshotId}</span> : null}
        <span className="mono">{dep.deployId}</span>
      </div>
      {dep.errorCode || dep.errorMessage ? (
        <div className="mt-1.5 flex items-start gap-1.5 rounded-lg border border-rose-400/25 bg-rose-500/[0.07] px-2.5 py-1.5 text-[11px] text-rose-100">
          <AlertTriangle className="mt-0.5 size-3 shrink-0 text-rose-300" />
          <div className="min-w-0 break-words">
            {dep.errorCode ? <span className="mono mr-1.5 rounded bg-rose-400/15 px-1 py-px text-[10px]">{dep.errorCode}</span> : null}
            {dep.errorMessage || "部署失败"}
          </div>
        </div>
      ) : null}
      {dep.dataRecoveryAvailable ? (
        <div className="mt-1.5 flex items-start gap-1.5 text-[10.5px] text-amber-200/90">
          <ShieldAlert className="mt-0.5 size-3 shrink-0" />
          {dep.recoverHint || "可一键把代码与数据恢复到发布前（需确认）"}
        </div>
      ) : null}
    </div>
  );
}

export default AppsTab;
