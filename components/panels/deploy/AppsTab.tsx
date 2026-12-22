"use client";

import * as React from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Camera,
  Clock,
  Eye,
  FileText,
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
} from "lucide-react";
import { errorMessage } from "@/lib/api";
import {
  createSnapshot,
  deleteApp,
  getApp,
  getAppLogs,
  listApps,
  restartApp,
  rollbackApp,
  startApp,
  stopApp,
} from "@/lib/panels/deploy/api";
import {
  appStatusMeta,
  asArray,
  deployStatusMeta,
  fmtBytes,
  fmtTime,
  type AppDetailResponse,
  type AppSummary,
  type DeployResult,
  type DeploymentRecord,
  type NotifyType,
} from "@/lib/panels/deploy/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { Checkbox, ErrorBanner, InfoBanner, LoadingBlock, PanelSection, StatusBadge, selectClass } from "./shared";

export interface AppsTabProps {
  notify: (msg: string, type?: NotifyType) => void;
  onChanged: () => void;
  refreshTick: number;
}

export function AppsTab({ notify, onChanged, refreshTick }: AppsTabProps) {
  const [apps, setApps] = React.useState<AppSummary[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const [selectedId, setSelectedId] = React.useState<string | null>(null);

  const loadApps = React.useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError("");
    try {
      const res = await listApps();
      setApps(asArray(res.apps ?? res.items));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadApps();
  }, [loadApps, refreshTick]);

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
        </div>
        <Button type="button" variant="secondary" size="sm" onClick={() => void loadApps()} disabled={loading}>
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} /> 刷新
        </Button>
      </div>

      <ErrorBanner message={error} onRetry={() => void loadApps()} testId="deploy-apps-error" />

      {loading && apps.length === 0 ? (
        <LoadingBlock label="正在加载应用列表…" testId="deploy-apps-loading" />
      ) : apps.length === 0 ? (
        <div className="glass-subtle flex min-h-[200px] flex-col items-center justify-center gap-2 rounded-2xl px-4 text-center" data-testid="deploy-apps-empty">
          <span className="flex size-12 items-center justify-center rounded-2xl bg-cyan-400/10 text-cyan-300 ring-1 ring-inset ring-cyan-400/25">
            <FileText className="size-6" />
          </span>
          <div className="text-sm font-semibold text-slate-100">还没有发布的应用</div>
          <div className="max-w-md text-xs leading-relaxed text-slate-400">
            让 AI 使用部署令牌发布项目后，应用会出现在这里；你也可以在「令牌」页签签发令牌并交给 AI。
          </div>
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {apps.map((app) => {
            const meta = appStatusMeta(app.status);
            return (
              <button
                key={app.appId}
                type="button"
                data-testid={`deploy-app-card-${app.appId}`}
                onClick={() => setSelectedId(app.appId)}
                className="glass-subtle group relative flex flex-col gap-2 rounded-2xl p-3.5 text-left transition-all hover:border-cyan-400/35 hover:bg-cyan-400/[0.04]"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-semibold text-slate-100">{app.name || app.appId}</div>
                    <div className="mono mt-0.5 truncate text-[10.5px] text-slate-500">{app.appId}</div>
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
                  {app.previousVersion ? (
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
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ------------------------------ 应用详情 ------------------------------ */

function AppDetail({
  appId,
  notify,
  onBack,
  onChanged,
  refreshTick,
}: {
  appId: string;
  notify: (msg: string, type?: NotifyType) => void;
  onBack: () => void;
  onChanged: () => void;
  refreshTick: number;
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
  const versions = asArray(detail?.versions);
  const deployments = asArray(detail?.deployments);
  const snapshots = asArray(detail?.snapshots);
  const domains = asArray(detail?.domains);
  const bindings = asArray(detail?.databases);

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

  const handleRollback = () => {
    const toVersion = rollbackVersion ? Number(rollbackVersion) : undefined;
    void runAction("rollback", async () => {
      const res = await rollbackApp(appId, {
        ...(toVersion && Number.isFinite(toVersion) ? { toVersion } : {}),
        reason: "console rollback",
      });
      setRollbackResult(res);
      if (res.ok === false || res.status === "failed") {
        throw new Error(res.error?.message || res.message || "回滚失败");
      }
      return res.message || `已回滚到 v${res.version ?? toVersion ?? "?"}`;
    });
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
              <InfoCell label="上一版本" value={app?.previousVersion ? `v${app.previousVersion}` : "—"} mono />
              <InfoCell label="技术栈" value={app?.stack || "—"} />
              <InfoCell label="运行环境" value={app?.environment || "—"} />
              <InfoCell label="端口" value={detail.runtimeInfo?.port ? String(detail.runtimeInfo.port) : app?.port ? String(app.port) : "—"} mono />
              <InfoCell label="数据目录" value={fmtBytes(detail.runtimeInfo?.dataSizeBytes)} />
              <InfoCell label="域名地址" value={app?.url || "—"} mono className="sm:col-span-2" />
              <InfoCell label="临时地址" value={app?.tempUrl || "—"} mono className="sm:col-span-2" />
            </div>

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
                <div className="mb-1 text-[11px] text-slate-400">目标版本（留空则回滚到上一版本 v{app?.previousVersion || 0}）</div>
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
                onClick={handleRollback}
                disabled={busy !== null || (!app?.previousVersion && !rollbackVersion)}
              >
                {busy === "rollback" ? <Loader2 className="size-3.5 animate-spin" /> : <Undo2 className="size-3.5" />}
                回滚代码（不恢复数据）
              </Button>
            </div>
            <div className="mt-2 text-[11px] leading-relaxed text-slate-500">
              普通回滚仅切换代码版本并重启；如需同时恢复数据库与数据目录，请使用待确认流程中的「恢复代码与数据」。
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
              <div className="text-xs text-slate-500">暂无版本记录。</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[520px] text-left text-xs">
                  <thead className="text-[11px] text-slate-500">
                    <tr className="border-b border-white/[0.07]">
                      <th className="px-2 py-1.5 font-medium">版本</th>
                      <th className="px-2 py-1.5 font-medium">Bundle</th>
                      <th className="px-2 py-1.5 font-medium">技术栈</th>
                      <th className="px-2 py-1.5 font-medium">状态</th>
                      <th className="px-2 py-1.5 font-medium">创建时间</th>
                    </tr>
                  </thead>
                  <tbody>
                    {versions.map((v) => (
                      <tr key={v.version} className="border-b border-white/[0.04] last:border-0">
                        <td className="mono px-2 py-1.5 text-cyan-200">v{v.version}</td>
                        <td className="mono max-w-[180px] truncate px-2 py-1.5 text-slate-400" title={v.bundleId || ""}>
                          {v.bundleId || "—"}
                        </td>
                        <td className="px-2 py-1.5 text-slate-300">{v.stack || "—"}</td>
                        <td className="px-2 py-1.5 text-slate-300">{v.status || "—"}</td>
                        <td className="px-2 py-1.5 text-slate-400">{fmtTime(v.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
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
                  <DeploymentRow key={dep.deployId} dep={dep} />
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
              <div className="text-xs text-slate-500">点击右上角「加载日志」查看最近 300 行运行日志。</div>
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

function DeploymentRow({ dep }: { dep: DeploymentRecord }) {
  const meta = deployStatusMeta(dep.status);
  const changed = dep.changed || {};
  const changedKeys = (["code", "deps", "config"] as const).filter((k) => changed[k]);
  const health = dep.health || null;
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
        <div className="mt-1.5 text-[10.5px] text-amber-200/90">{dep.recoverHint || "可一键把代码与数据恢复到发布前（需确认）"}</div>
      ) : null}
    </div>
  );
}
