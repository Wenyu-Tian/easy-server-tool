"use client";

import * as React from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  FileClock,
  FolderKanban,
  Gauge,
  HardDrive,
  Layers,
  Loader2,
  MemoryStick,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Send,
  Square,
  Trash2,
  Undo2,
  Webhook,
  XCircle,
} from "lucide-react";
import { describeEndpointError, errorMessage } from "@/lib/api";
import {
  createWebhook,
  deleteWebhook,
  getApp,
  getUsage,
  isUnsupportedError,
  listApps,
  listWebhookDeliveries,
  listWebhooks,
  runBatchApps,
  testWebhook,
  updateWebhook,
} from "@/lib/panels/deploy/api";
import {
  WEBHOOK_EVENT_OPTIONS,
  asArray,
  appStatusMeta,
  fmtBytes,
  fmtTime,
  type AppUsage,
  type BatchAppResult,
  type NotifyType,
  type UsageResponse,
  type WebhookDelivery,
  type WebhookSubscription,
} from "@/lib/panels/deploy/types";
import { Progress } from "@/components/ui/progress";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { Checkbox, ErrorBanner, Field, InfoBanner, LoadingBlock, PanelSection, StatusBadge, selectClass } from "./shared";

export interface OpsTabProps {
  notify: (msg: string, type?: NotifyType) => void;
  onChanged: () => void;
  refreshTick: number;
}

type BatchActionKey = "start" | "stop" | "restart" | "rollback";

const BATCH_OPTIONS: { key: BatchActionKey; label: string; danger?: boolean; desc: string; icon: React.ReactNode }[] = [
  { key: "start", label: "批量启动", danger: false, desc: "启动所选应用（按当前版本）", icon: <Play className="size-3.5" /> },
  { key: "stop", label: "批量停止", danger: false, desc: "停止所选应用，稍后可重新启动", icon: <Square className="size-3.5" /> },
  { key: "restart", label: "批量重启", danger: false, desc: "逐个重启所选应用", icon: <RefreshCw className="size-3.5" /> },
  { key: "rollback", label: "批量回滚到上一版本", danger: true, desc: "把所选应用切回各自的上一个稳定版本（不恢复数据）", icon: <Undo2 className="size-3.5" /> },
];

function toPercent(m?: { percent?: number; used?: number; limit?: number } | number | null): number | null {
  if (m == null) return null;
  if (typeof m === "number") return null;
  if (typeof m.percent === "number" && Number.isFinite(m.percent)) return Math.max(0, Math.min(100, m.percent));
  if (typeof m.used === "number" && typeof m.limit === "number" && m.limit > 0) return Math.max(0, Math.min(100, (m.used / m.limit) * 100));
  return null;
}

function metricText(m?: { used?: number; limit?: number; unit?: string } | number | null, unitFallback = ""): string {
  if (m == null) return "—";
  if (typeof m === "number") return `${m}${unitFallback ? ` ${unitFallback}` : ""}`;
  const unit = m.unit || unitFallback;
  const used = typeof m.used === "number" ? m.used : null;
  const limit = typeof m.limit === "number" ? m.limit : null;
  if (used == null) return limit != null ? `${limit}${unit ? ` ${unit}` : ""}` : "—";
  return limit != null ? `${used} / ${limit}${unit ? ` ${unit}` : ""}` : `${used}${unit ? ` ${unit}` : ""}`;
}

function metricValue(m?: { used?: number; limit?: number; unit?: string; percent?: number } | number | null): number {
  if (m == null) return 0;
  if (typeof m === "number") return m;
  return typeof m.used === "number" ? m.used : 0;
}

function metricLimit(m?: { used?: number; limit?: number; unit?: string; percent?: number } | number | null): number {
  if (m == null) return 0;
  if (typeof m === "number") return 0;
  return typeof m.limit === "number" ? m.limit : 0;
}

function isOverQuota(u: AppUsage): boolean {
  if (u.exceeded || u.quotaExceeded || u.overQuota) return true;
  const checks = [u.memoryMb, u.cpu, u.diskMb, u.disk];
  for (const c of checks) {
    if (c && typeof c === "object") {
      if (typeof c.percent === "number" && c.percent > 100) return true;
      if (typeof c.used === "number" && typeof c.limit === "number" && c.limit > 0 && c.used > c.limit) return true;
    }
  }
  return false;
}

/* ------------------------------ 主组件 ------------------------------ */

export function OpsTab({ notify, onChanged, refreshTick }: OpsTabProps) {
  return (
    <div className="space-y-4" data-testid="deploy-ops-tab">
      <UsageSection notify={notify} refreshTick={refreshTick} />
      <ProjectsBatchSection notify={notify} onChanged={onChanged} refreshTick={refreshTick} />
      <WebhooksSection notify={notify} refreshTick={refreshTick} />
    </div>
  );
}

/* ------------------------------ 资源用量 ------------------------------ */

function UsageSection({ refreshTick }: { notify: (msg: string, type?: NotifyType) => void; refreshTick: number }) {
  const [usage, setUsage] = React.useState<UsageResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const [derived, setDerived] = React.useState(false);
  const [derivedHint, setDerivedHint] = React.useState("");

  const load = React.useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError("");
    setDerivedHint("");
    try {
      const res = await getUsage();
      setUsage(res);
      setDerived(false);
    } catch (err) {
      if (isUnsupportedError(err)) {
        // 优雅降级：MVP 后端尚无 /usage 接口时，根据应用详情推导磁盘用量/配额。
        setDerived(true);
        try {
          const appsRes = await listApps();
          const apps = asArray(appsRes.apps ?? appsRes.items);
          const items: AppUsage[] = [];
          for (const a of apps) {
            try {
              const detail = await getApp(a.appId);
              const q = detail.quota || {};
              const dataBytes = detail.runtimeInfo?.dataSizeBytes ?? 0;
              const total = dataBytes;
              const diskLimitMb = q.diskMb || 0;
              items.push({
                appId: a.appId,
                name: a.name || a.appId,
                projectId: a.projectId,
                status: a.status,
                dataSizeBytes: dataBytes,
                totalSizeBytes: total,
                quota: q,
                disk: diskLimitMb > 0 ? { used: Math.round((total / 1048576) * 10) / 10, limit: diskLimitMb, unit: "MB", percent: Math.min(100, (total / (diskLimitMb * 1048576)) * 100) } : null,
                memoryMb: q.memoryMb ? { used: undefined, limit: q.memoryMb, unit: "MB" } : null,
                cpu: q.cpu ? { used: undefined, limit: q.cpu, unit: "核" } : null,
                exceeded: diskLimitMb > 0 && total > diskLimitMb * 1048576,
              } as AppUsage);
            } catch {
              items.push({
                appId: a.appId,
                name: a.name || a.appId,
                projectId: a.projectId,
                status: a.status,
              });
            }
          }
          setUsage({ ok: true, items, total: items.length });
          setDerivedHint("后端尚未提供 /console/usage 用量接口：以下为根据应用详情推导的磁盘用量与配额（CPU/内存实时采样不可用）。");
        } catch (e2) {
          setError(describeEndpointError(e2, "/console/usage"));
        }
      } else {
        setError(describeEndpointError(err, "/console/usage"));
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const items = asArray(usage?.items ?? usage?.apps);
  const overItems = items.filter(isOverQuota);
  const disk = usage?.disk || null;
  const server = usage?.server || null;
  const diskPercent = disk?.percent ?? server?.diskPercent ?? (disk?.totalBytes && disk?.usedBytes ? (disk.usedBytes / disk.totalBytes) * 100 : null);
  const diskLow = Boolean(disk?.low) || (typeof diskPercent === "number" && diskPercent >= 90);

  return (
    <PanelSection
      title={
        <>
          <Gauge className="size-4 text-cyan-300" /> 资源用量与配额
        </>
      }
      testId="deploy-ops-usage-section"
      actions={
        <Button type="button" variant="secondary" size="sm" data-testid="deploy-ops-usage-refresh" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} /> 刷新用量
        </Button>
      }
    >
      <ErrorBanner message={error} onRetry={() => void load()} testId="deploy-ops-usage-error" className="mb-2" />

      {derivedHint ? (
        <InfoBanner tone="amber" className="mb-2" testId="deploy-ops-usage-derived">
          {derivedHint}
        </InfoBanner>
      ) : null}

      {loading && !usage ? (
        <LoadingBlock label="正在加载资源用量…" testId="deploy-ops-usage-loading" />
      ) : (
        <>
          {/* 系统磁盘 / 服务器总览 */}
          {disk || server ? (
            <div className="mb-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
              <UsageTile
                icon={<HardDrive className="size-4" />}
                label="磁盘使用率"
                value={typeof diskPercent === "number" ? `${diskPercent.toFixed(1)}%` : "—"}
                sub={
                  disk
                    ? `${fmtBytes(disk.usedBytes)} / ${fmtBytes(disk.totalBytes)}（剩余 ${fmtBytes(disk.freeBytes)}）`
                    : server
                      ? `剩余 ${fmtBytes(server.diskFreeBytes)} / ${fmtBytes(server.diskTotalBytes)}`
                      : undefined
                }
                percent={typeof diskPercent === "number" ? diskPercent : undefined}
                danger={diskLow}
                testId="deploy-ops-disk-tile"
              />
              <UsageTile
                icon={<Cpu className="size-4" />}
                label="服务器 CPU"
                value={typeof server?.cpuPercent === "number" ? `${server.cpuPercent.toFixed(1)}%` : "—"}
                sub="实时采样（由后端用量接口提供）"
                percent={server?.cpuPercent}
                testId="deploy-ops-cpu-tile"
              />
              <UsageTile
                icon={<MemoryStick className="size-4" />}
                label="服务器内存"
                value={typeof server?.memoryPercent === "number" ? `${server.memoryPercent.toFixed(1)}%` : "—"}
                sub={server?.memoryTotalBytes ? `${fmtBytes(server.memoryUsedBytes)} / ${fmtBytes(server.memoryTotalBytes)}` : undefined}
                percent={server?.memoryPercent}
                testId="deploy-ops-memory-tile"
              />
              <UsageTile
                icon={<Activity className="size-4" />}
                label="应用数量 / 总占用"
                value={String(items.length)}
                sub={`磁盘总计 ${fmtBytes(usage?.totalSizeBytes ?? items.reduce((s, u) => s + (u.totalSizeBytes ?? u.dataSizeBytes ?? 0), 0))}`}
                testId="deploy-ops-total-tile"
              />
            </div>
          ) : null}

          {diskLow ? (
            <InfoBanner tone="rose" className="mb-2" testId="deploy-ops-disk-low">
              <span className="flex items-start gap-1.5">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span>服务器磁盘空间不足（已使用 {typeof diskPercent === "number" ? `${diskPercent.toFixed(0)}%` : "超过 90%"}），新的发布可能失败。建议清理旧备份/快照或扩容磁盘。</span>
              </span>
            </InfoBanner>
          ) : null}

          {overItems.length > 0 ? (
            <InfoBanner tone="rose" className="mb-2" testId="deploy-ops-quota-exceeded">
              <span className="flex items-start gap-1.5">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span>
                  有 <span className="mono font-semibold">{overItems.length}</span> 个应用超出资源配额：
                  {overItems.map((u) => u.name || u.appId).join("、")}。超限应用的发布可能被拒绝（ND_E_QUOTA），请清理数据或调整配额。
                </span>
              </span>
            </InfoBanner>
          ) : null}

          {items.length === 0 ? (
            <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-4 text-center text-xs text-slate-500">
              暂无应用用量数据。发布应用后这里会显示每个应用的 CPU / 内存 / 磁盘与配额使用情况。
            </div>
          ) : (
            <div className="space-y-2" data-testid="deploy-ops-usage-list">
              {items.map((u) => {
                const over = isOverQuota(u);
                const memPct = toPercent(u.memoryMb);
                const cpuPct = toPercent(u.cpu);
                const diskM = (u.diskMb ?? u.disk ?? null) as AppUsage["diskMb"];
                const diskPct = toPercent(diskM);
                const diskBytes = u.totalSizeBytes ?? u.dataSizeBytes ?? 0;
                const diskQuotaMb = u.quota?.diskMb || metricLimit(diskM) || 0;
                const derivedDiskPct = diskQuotaMb > 0 ? Math.min(100, (diskBytes / (diskQuotaMb * 1048576)) * 100) : null;
                const effectiveDiskPct = diskPct ?? derivedDiskPct;
                const statusMeta = appStatusMeta(u.status);
                return (
                  <div
                    key={u.appId}
                    data-testid={`deploy-ops-usage-row-${u.appId}`}
                    data-over-quota={over ? "true" : "false"}
                    className={cn(
                      "rounded-xl border px-3 py-2.5",
                      over ? "border-rose-400/35 bg-rose-500/[0.06]" : "border-white/[0.06] bg-white/[0.02]",
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-semibold text-slate-100">{u.name || u.appId}</span>
                        {u.status ? <StatusBadge meta={statusMeta} /> : null}
                        {over ? (
                          <span
                            data-testid={`deploy-ops-quota-badge-${u.appId}`}
                            className="inline-flex items-center gap-1 rounded-full border border-rose-400/40 bg-rose-400/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-100"
                          >
                            <AlertTriangle className="size-3" /> 已超配额
                          </span>
                        ) : null}
                        {u.projectId ? (
                          <span className="inline-flex items-center gap-1 text-[10.5px] text-slate-500">
                            <FolderKanban className="size-3" /> {u.projectName || u.projectId}
                          </span>
                        ) : null}
                      </div>
                      <span className="text-[10.5px] text-slate-500">{u.updatedAt ? `更新 ${fmtTime(u.updatedAt)}` : ""}</span>
                    </div>

                    <div className="mt-2 grid gap-2 sm:grid-cols-3">
                      <UsageBar
                        label="CPU"
                        detail={
                          u.cpu != null
                            ? typeof u.cpu === "number"
                              ? `${u.cpu} 核` + (u.quota?.cpu ? ` / 配额 ${u.quota.cpu} 核` : "")
                              : metricText(u.cpu, "核")
                            : u.quota?.cpu
                              ? `配额 ${u.quota.cpu} 核`
                              : "—"
                        }
                        percent={cpuPct ?? (u.quota?.cpu && typeof u.cpu === "number" ? Math.min(100, (u.cpu / u.quota.cpu) * 100) : undefined)}
                        testId={`deploy-ops-cpu-${u.appId}`}
                      />
                      <UsageBar
                        label="内存"
                        detail={u.memoryMb != null ? metricText(u.memoryMb, "MB") : u.quota?.memoryMb ? `配额 ${u.quota.memoryMb} MB` : "—"}
                        percent={memPct ?? undefined}
                        testId={`deploy-ops-memory-${u.appId}`}
                      />
                      <UsageBar
                        label="磁盘"
                        detail={
                          diskQuotaMb > 0
                            ? `${fmtBytes(diskBytes)} / 配额 ${diskQuotaMb} MB`
                            : typeof diskM === "object" && diskM
                              ? metricText(diskM, "MB")
                              : fmtBytes(diskBytes)
                        }
                        percent={effectiveDiskPct ?? undefined}
                        danger={over || (effectiveDiskPct != null && effectiveDiskPct >= 90)}
                        testId={`deploy-ops-disk-${u.appId}`}
                      />
                    </div>
                    {(u.warnings || []).length > 0 ? (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[10.5px] text-amber-200">
                        {asArray(u.warnings).map((w, i) => (
                          <span key={i} className="rounded-md border border-amber-400/25 bg-amber-400/[0.08] px-1.5 py-0.5">
                            {w}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {over ? (
                      <div className="mt-1.5 text-[10.5px] text-rose-200">
                        已超出配额限制：请清理 data/ 或旧版本/备份，或在应用详情中调整配额（减小配额需确认）。
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </PanelSection>
  );
}

function UsageTile({
  icon,
  label,
  value,
  sub,
  percent,
  danger,
  testId,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  sub?: string;
  percent?: number;
  danger?: boolean;
  testId?: string;
}) {
  return (
    <div data-testid={testId} className={cn("rounded-xl border px-3 py-2.5", danger ? "border-rose-400/35 bg-rose-500/[0.06]" : "border-white/[0.06] bg-white/[0.02]")}>
      <div className="flex items-center justify-between gap-2 text-[10.5px] text-slate-500">
        <span className="flex items-center gap-1.5">
          <span className="text-cyan-300">{icon}</span>
          {label}
        </span>
        {danger ? <AlertTriangle className="size-3.5 text-rose-300" /> : null}
      </div>
      <div className={cn("mono mt-1 text-lg font-semibold", danger ? "text-rose-200" : "text-slate-100")}>{value}</div>
      {typeof percent === "number" ? (
        <Progress
          value={percent}
          className="mt-1.5 h-1.5"
          indicatorClassName={danger ? "from-rose-500 to-red-500" : percent >= 75 ? "from-amber-400 to-orange-400" : undefined}
        />
      ) : null}
      {sub ? <div className="mt-1 truncate text-[10.5px] text-slate-500" title={sub}>{sub}</div> : null}
    </div>
  );
}

function UsageBar({
  label,
  detail,
  percent,
  danger,
  testId,
}: {
  label: string;
  detail: string;
  percent?: number;
  danger?: boolean;
  testId?: string;
}) {
  return (
    <div data-testid={testId}>
      <div className="flex items-center justify-between gap-2 text-[10.5px]">
        <span className="text-slate-500">{label}</span>
        <span className="mono truncate text-slate-300" title={detail}>
          {detail}
        </span>
      </div>
      <Progress
        value={typeof percent === "number" ? percent : 0}
        className="mt-1 h-1.5"
        indicatorClassName={
          danger || (typeof percent === "number" && percent >= 90)
            ? "from-rose-500 to-red-500"
            : typeof percent === "number" && percent >= 75
              ? "from-amber-400 to-orange-400"
              : undefined
        }
      />
      {typeof percent === "number" ? (
        <div className="mt-0.5 text-right text-[10px] text-slate-500">{percent.toFixed(1)}%</div>
      ) : (
        <div className="mt-0.5 text-right text-[10px] text-slate-600">实时采样待后端提供</div>
      )}
    </div>
  );
}

/* ------------------------------ 项目分组与批量操作 ------------------------------ */

function ProjectsBatchSection({
  notify,
  onChanged,
  refreshTick,
}: {
  notify: (msg: string, type?: NotifyType) => void;
  onChanged: () => void;
  refreshTick: number;
}) {
  const [apps, setApps] = React.useState<import("@/lib/panels/deploy/types").AppSummary[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const [projectFilter, setProjectFilter] = React.useState("all");
  const [checked, setChecked] = React.useState<Set<string>>(() => new Set());
  const [action, setAction] = React.useState<BatchActionKey>("restart");
  const [busy, setBusy] = React.useState(false);
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const [results, setResults] = React.useState<BatchAppResult[] | null>(null);
  const [batchError, setBatchError] = React.useState("");
  const [notice, setNotice] = React.useState("");

  const load = React.useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError("");
    try {
      const res = await listApps();
      const list = asArray(res.apps ?? res.items);
      setApps(list);
      setChecked((cur) => {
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
    void load();
  }, [load, refreshTick]);

  const projectGroups = React.useMemo(() => {
    const map = new Map<string, { id: string; apps: typeof apps }>();
    for (const a of apps) {
      const pid = a.projectId || "default";
      if (!map.has(pid)) map.set(pid, { id: pid, apps: [] });
      map.get(pid)!.apps.push(a);
    }
    return Array.from(map.values());
  }, [apps]);

  const filtered = React.useMemo(
    () => (projectFilter === "all" ? apps : apps.filter((a) => (a.projectId || "default") === projectFilter)),
    [apps, projectFilter],
  );

  const toggle = (id: string, next: boolean) => {
    setChecked((cur) => {
      const s = new Set(cur);
      if (next) s.add(id);
      else s.delete(id);
      return s;
    });
  };

  const runBatch = async () => {
    const ids = filtered.filter((a) => checked.has(a.appId)).map((a) => a.appId);
    if (ids.length === 0) {
      setBatchError("请先勾选要操作的应用");
      return;
    }
    setBusy(true);
    setBatchError("");
    setConfirmOpen(false);
    setNotice("");
    try {
      const { res, fallback } = await runBatchApps(action, ids);
      if (fallback) setNotice("后端批量接口尚未提供：已逐项执行并汇总结果（每项独立成功/失败）。");
      const nameById = new Map(apps.map((a) => [a.appId, a.name || a.appId]));
      const list = asArray(res.results ?? res.items).map((r) => ({ ...r, name: r.name || nameById.get(r.appId) }));
      setResults(list);
      const failed = list.filter((r) => r.ok === false).length;
      const label = BATCH_OPTIONS.find((x) => x.key === action)?.label || action;
      if (failed > 0) notify(`${label}完成：成功 ${list.length - failed} 个，失败 ${failed} 个`, "error");
      else notify(`${label}完成：共 ${list.length} 个应用`, "success");
      await load(true);
      onChanged();
    } catch (err) {
      const msg = describeEndpointError(err, "/console/batch");
      setBatchError(msg);
      notify(msg, "error");
    } finally {
      setBusy(false);
    }
  };

  const requestRun = () => {
    setBatchError("");
    if (checked.size === 0) {
      setBatchError("请先勾选要操作的应用");
      return;
    }
    const meta = BATCH_OPTIONS.find((x) => x.key === action);
    if (meta?.danger) {
      setConfirmOpen(true);
      return;
    }
    void runBatch();
  };

  return (
    <PanelSection
      title={
        <>
          <Layers className="size-4 text-cyan-300" /> 项目分组与批量操作
        </>
      }
      testId="deploy-ops-projects-section"
      actions={
        <Button type="button" variant="secondary" size="sm" data-testid="deploy-ops-projects-refresh" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} /> 刷新
        </Button>
      }
    >
      <ErrorBanner message={error} onRetry={() => void load()} testId="deploy-ops-projects-error" className="mb-2" />

      {loading && apps.length === 0 ? (
        <LoadingBlock label="正在加载应用…" testId="deploy-ops-projects-loading" />
      ) : apps.length === 0 ? (
        <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-4 text-center text-xs text-slate-500">
          还没有应用。在「应用」页签发布第一个应用后，这里会按项目分组并支持批量操作。
        </div>
      ) : (
        <>
          {/* 项目筛选 */}
          <div className="mb-2 flex flex-wrap items-center gap-1.5" data-testid="deploy-ops-project-filter">
            <button
              type="button"
              data-testid="deploy-ops-project-chip-all"
              onClick={() => setProjectFilter("all")}
              className={cn(
                "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] transition-colors",
                projectFilter === "all"
                  ? "border-cyan-400/40 bg-cyan-400/10 text-cyan-100"
                  : "border-white/10 bg-white/[0.03] text-slate-400 hover:text-slate-200",
              )}
            >
              <FolderKanban className="size-3.5" /> 全部项目（{apps.length}）
            </button>
            {projectGroups.map((g) => (
              <button
                key={g.id}
                type="button"
                data-testid={`deploy-ops-project-chip-${g.id}`}
                data-active={projectFilter === g.id ? "true" : "false"}
                onClick={() => setProjectFilter(g.id)}
                className={cn(
                  "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] transition-colors",
                  projectFilter === g.id
                    ? "border-violet-400/45 bg-violet-400/10 text-violet-100"
                    : "border-white/10 bg-white/[0.03] text-slate-400 hover:text-slate-200",
                )}
              >
                <FolderKanban className="size-3.5" /> {g.apps[0]?.name || g.id}
                <span className="mono text-[10px] text-slate-500">({g.apps.length})</span>
              </button>
            ))}
          </div>

          {/* 应用勾选表 */}
          <div className="overflow-x-auto rounded-xl border border-white/[0.06] bg-white/[0.02]">
            <table className="w-full min-w-[620px] text-left text-xs">
              <thead className="text-[10.5px] text-slate-500">
                <tr className="border-b border-white/[0.07]">
                  <th className="w-9 px-2.5 py-1.5">
                    <input
                      type="checkbox"
                      aria-label="全选当前项目应用"
                      data-testid="deploy-ops-batch-select-all"
                      checked={filtered.length > 0 && filtered.every((a) => checked.has(a.appId))}
                      onChange={(e) => {
                        if (e.target.checked) setChecked((cur) => new Set([...cur, ...filtered.map((a) => a.appId)]));
                        else setChecked((cur) => {
                          const s = new Set(cur);
                          for (const a of filtered) s.delete(a.appId);
                          return s;
                        });
                      }}
                      className="size-3.5 accent-cyan-400"
                    />
                  </th>
                  <th className="px-2 py-1.5 font-medium">应用</th>
                  <th className="px-2 py-1.5 font-medium">项目</th>
                  <th className="px-2 py-1.5 font-medium">状态</th>
                  <th className="px-2 py-1.5 font-medium">版本</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((a) => (
                  <tr key={a.appId} data-testid={`deploy-ops-app-row-${a.appId}`} className="border-b border-white/[0.04] last:border-0">
                    <td className="px-2.5 py-1.5">
                      <input
                        type="checkbox"
                        aria-label={`勾选 ${a.name || a.appId}`}
                        data-testid={`deploy-ops-batch-check-${a.appId}`}
                        checked={checked.has(a.appId)}
                        onChange={(e) => toggle(a.appId, e.target.checked)}
                        className="size-3.5 accent-cyan-400"
                      />
                    </td>
                    <td className="px-2 py-1.5">
                      <div className="font-medium text-slate-100">{a.name || a.appId}</div>
                      <div className="mono text-[10px] text-slate-500">{a.appId}</div>
                    </td>
                    <td className="px-2 py-1.5">
                      <span className="inline-flex items-center gap-1 text-[11px] text-slate-400">
                        <FolderKanban className="size-3 text-violet-300/80" />
                        {a.projectId ? <span className="mono">{a.projectId}</span> : "default"}
                      </span>
                    </td>
                    <td className="px-2 py-1.5">
                      <StatusBadge meta={appStatusMeta(a.status)} />
                    </td>
                    <td className="mono px-2 py-1.5 text-cyan-200">v{a.currentVersion ?? 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* 批量操作栏 */}
          <div className="mt-2.5 flex flex-wrap items-center gap-2" data-testid="deploy-ops-batch-bar">
            <span className="text-xs text-slate-400">
              已选 <span className="mono font-semibold text-cyan-200">{checked.size}</span> 个应用
            </span>
            <select
              className={cn(selectClass, "h-8 w-auto min-w-[170px] py-1 text-xs")}
              data-testid="deploy-ops-batch-action"
              value={action}
              onChange={(e) => setAction(e.target.value as BatchActionKey)}
              disabled={busy}
              aria-label="选择批量操作"
            >
              {BATCH_OPTIONS.map((o) => (
                <option key={o.key} value={o.key}>
                  {o.label}
                </option>
              ))}
            </select>
            <Button
              type="button"
              variant={action === "rollback" ? "destructive" : "default"}
              size="sm"
              data-testid="deploy-ops-batch-run"
              onClick={requestRun}
              disabled={busy || checked.size === 0}
            >
              {busy ? <Loader2 className="size-3.5 animate-spin" /> : BATCH_OPTIONS.find((o) => o.key === action)?.icon} 执行
            </Button>
            <span className="text-[11px] text-slate-500">{BATCH_OPTIONS.find((o) => o.key === action)?.desc}</span>
          </div>

          <ErrorBanner message={batchError} className="mt-2" testId="deploy-ops-batch-error" />
          {notice ? (
            <InfoBanner tone="amber" className="mt-2" testId="deploy-ops-batch-notice">
              {notice}
            </InfoBanner>
          ) : null}

          {results ? (
            <div className="mt-2.5 space-y-1" data-testid="deploy-ops-batch-results">
              <div className="text-[11px] font-medium text-slate-300">
                批量结果：成功 {results.filter((r) => r.ok !== false).length} / 共 {results.length}
              </div>
              {results.map((r) => (
                <div
                  key={r.appId}
                  data-testid={`deploy-ops-batch-result-${r.appId}`}
                  data-ok={r.ok === false ? "false" : "true"}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5 text-[11px]"
                >
                  <span className="flex items-center gap-1.5">
                    {r.ok === false ? <XCircle className="size-3.5 text-rose-300" /> : <CheckCircle2 className="size-3.5 text-emerald-300" />}
                    <span className="text-slate-200">{r.name || r.appId}</span>
                    {typeof r.version === "number" && r.version > 0 ? <span className="mono text-cyan-200">v{r.version}</span> : null}
                  </span>
                  <span className={cn("break-words", r.ok === false ? "text-rose-200" : "text-slate-400")}>
                    {r.ok === false ? (typeof r.error === "string" ? r.error : r.error?.message || r.message || "失败") : r.message || r.status || "成功"}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </>
      )}

      <Dialog open={confirmOpen} onOpenChange={(open) => { if (!busy) setConfirmOpen(open); }}>
        <DialogContent className="max-w-md" data-testid="deploy-ops-batch-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <AlertTriangle className="size-4 text-rose-300" /> 批量回滚确认
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <div className="text-xs leading-relaxed text-slate-300">
              将把已选的 <span className="font-semibold text-slate-100">{checked.size}</span> 个应用切换到各自的上一稳定版本（不恢复数据）。
            </div>
            <InfoBanner tone="amber">每个应用都会先启动目标版本并做健康检查，通过后才切换流量；失败项会在结果中逐一列出。</InfoBanner>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setConfirmOpen(false)} disabled={busy}>取消</Button>
            <Button type="button" variant="destructive" data-testid="deploy-ops-batch-confirm" onClick={() => void runBatch()} disabled={busy}>
              {busy ? <Loader2 className="size-4 animate-spin" /> : <Undo2 className="size-4" />} 确认批量回滚
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PanelSection>
  );
}

/* ------------------------------ Webhook 订阅管理 ------------------------------ */

interface WebhookFormState {
  name: string;
  url: string;
  events: Set<string>;
  secret: string;
  enabled: boolean;
}

function emptyForm(): WebhookFormState {
  return { name: "", url: "", events: new Set(["deploy.succeeded", "deploy.failed", "deploy.rolled_back"]), secret: "", enabled: true };
}

function WebhooksSection({ notify, refreshTick }: { notify: (msg: string, type?: NotifyType) => void; refreshTick: number }) {
  const [items, setItems] = React.useState<WebhookSubscription[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const [unsupported, setUnsupported] = React.useState(false);
  const [unsupportedMsg, setUnsupportedMsg] = React.useState("");

  const [formOpen, setFormOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<WebhookSubscription | null>(null);
  const [form, setForm] = React.useState<WebhookFormState>(() => emptyForm());
  const [formBusy, setFormBusy] = React.useState(false);
  const [formError, setFormError] = React.useState("");

  const [deleteTarget, setDeleteTarget] = React.useState<WebhookSubscription | null>(null);
  const [deleteBusy, setDeleteBusy] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState("");

  const [testBusyId, setTestBusyId] = React.useState<string | null>(null);
  const [testResults, setTestResults] = React.useState<Record<string, string>>({});

  const [deliveriesFor, setDeliveriesFor] = React.useState<WebhookSubscription | null>(null);
  const [deliveries, setDeliveries] = React.useState<WebhookDelivery[]>([]);
  const [deliveriesLoading, setDeliveriesLoading] = React.useState(false);
  const [deliveriesError, setDeliveriesError] = React.useState("");

  const load = React.useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError("");
    try {
      const res = await listWebhooks();
      setItems(asArray(res.items));
      setUnsupported(false);
      setUnsupportedMsg("");
    } catch (err) {
      if (isUnsupportedError(err)) {
        setUnsupported(true);
        setUnsupportedMsg("当前后端尚未提供 /console/webhooks 接口；下方表单仍可查看，保存时会提示未启用。");
        setItems([]);
      } else {
        setError(describeEndpointError(err, "/console/webhooks"));
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const openCreate = () => {
    setEditing(null);
    setForm(emptyForm());
    setFormError("");
    setFormOpen(true);
  };

  const openEdit = (w: WebhookSubscription) => {
    setEditing(w);
    setForm({
      name: w.name || "",
      url: w.url || "",
      events: new Set(asArray(w.events).length > 0 ? asArray(w.events) : ["deploy.succeeded"]),
      secret: "",
      enabled: w.enabled !== false,
    });
    setFormError("");
    setFormOpen(true);
  };

  const validateForm = (): string => {
    if (!form.url.trim()) return "请输入 Webhook 地址";
    if (!/^https?:\/\//i.test(form.url.trim())) return "Webhook 地址必须以 http:// 或 https:// 开头";
    if (form.events.size === 0) return "请至少勾选一个订阅事件";
    return "";
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const v = validateForm();
    if (v) {
      setFormError(v);
      return;
    }
    setFormBusy(true);
    setFormError("");
    try {
      const events = Array.from(form.events);
      if (editing) {
        await updateWebhook(editing.id, {
          name: form.name.trim() || undefined,
          url: form.url.trim(),
          events,
          enabled: form.enabled,
          ...(form.secret.trim() ? { secret: form.secret.trim() } : {}),
        });
        notify("Webhook 已更新", "success");
      } else {
        await createWebhook({
          name: form.name.trim() || undefined,
          url: form.url.trim(),
          events,
          enabled: form.enabled,
          ...(form.secret.trim() ? { secret: form.secret.trim() } : {}),
        });
        notify("Webhook 已创建", "success");
      }
      setFormOpen(false);
      await load(true);
    } catch (err) {
      if (isUnsupportedError(err)) {
        setFormError("当前后端尚未提供 /console/webhooks 接口，暂时无法保存订阅。");
      } else {
        const msg = describeEndpointError(err, editing ? `/console/webhooks/${editing.id}` : "/console/webhooks");
        setFormError(msg);
        notify(msg, "error");
      }
    } finally {
      setFormBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    setDeleteError("");
    try {
      await deleteWebhook(deleteTarget.id);
      notify(`Webhook ${deleteTarget.name || deleteTarget.url} 已删除`, "success");
      setDeleteTarget(null);
      await load(true);
    } catch (err) {
      const msg = isUnsupportedError(err) ? "当前后端尚未提供 /console/webhooks 接口" : describeEndpointError(err, `/console/webhooks/${deleteTarget.id}`);
      setDeleteError(msg);
      notify(msg, "error");
    } finally {
      setDeleteBusy(false);
    }
  };

  const handleTest = async (w: WebhookSubscription) => {
    setTestBusyId(w.id);
    try {
      const res = await testWebhook(w.id);
      const msg =
        res.ok === false || (res.statusCode && res.statusCode >= 400) || res.status === "failed"
          ? `测试发送失败：${res.message || res.error || `HTTP ${res.statusCode ?? "?"}`}`
          : `测试事件已发送${res.statusCode ? `（HTTP ${res.statusCode}）` : ""}${res.message ? `：${res.message}` : ""}`;
      setTestResults((cur) => ({ ...cur, [w.id]: msg }));
      notify(msg, res.ok === false || res.status === "failed" ? "error" : "success");
    } catch (err) {
      const msg = isUnsupportedError(err) ? "当前后端尚未提供 /console/webhooks 接口" : describeEndpointError(err, `/console/webhooks/${w.id}/test`);
      setTestResults((cur) => ({ ...cur, [w.id]: `测试发送失败：${msg}` }));
      notify(msg, "error");
    } finally {
      setTestBusyId(null);
    }
  };

  const openDeliveries = async (w: WebhookSubscription) => {
    setDeliveriesFor(w);
    setDeliveries([]);
    setDeliveriesError("");
    setDeliveriesLoading(true);
    try {
      const res = await listWebhookDeliveries(w.id, 30);
      setDeliveries(asArray(res.items));
    } catch (err) {
      setDeliveriesError(isUnsupportedError(err) ? "当前后端尚未提供 /console/webhooks/{id}/deliveries 接口" : describeEndpointError(err, `/console/webhooks/${w.id}/deliveries`));
    } finally {
      setDeliveriesLoading(false);
    }
  };

  return (
    <PanelSection
      title={
        <>
          <Webhook className="size-4 text-cyan-300" /> Webhook 订阅管理
        </>
      }
      testId="deploy-ops-webhooks-section"
      actions={
        <div className="flex flex-wrap items-center gap-1.5">
          <Button type="button" variant="secondary" size="sm" data-testid="deploy-ops-webhooks-refresh" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} /> 刷新
          </Button>
          <Button type="button" size="sm" data-testid="deploy-ops-webhook-create-btn" onClick={openCreate}>
            <Plus className="size-3.5" /> 新建 Webhook
          </Button>
        </div>
      }
    >
      <ErrorBanner message={error} onRetry={() => void load()} testId="deploy-ops-webhooks-error" className="mb-2" />
      {unsupported ? (
        <InfoBanner tone="amber" className="mb-2" testId="deploy-ops-webhooks-unsupported">
          {unsupportedMsg}
        </InfoBanner>
      ) : null}
      <div className="mb-2 text-[11px] leading-relaxed text-slate-500">
        当发布成功/失败、回滚、恢复、备份失败、域名启用、配额超限或有新的待确认请求时，向你的地址推送事件（带 HMAC 签名，失败自动退避重试）。
      </div>

      {loading && items.length === 0 ? (
        <LoadingBlock label="正在加载 Webhook 列表…" testId="deploy-ops-webhooks-loading" />
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-4 text-center text-xs text-slate-500" data-testid="deploy-ops-webhooks-empty">
          还没有 Webhook 订阅。点击「新建 Webhook」把发布结果通知到企业微信/钉钉/自建服务。
        </div>
      ) : (
        <div className="space-y-2">
          {items.map((w) => {
            const events = asArray(w.events);
            const enabled = w.enabled !== false;
            return (
              <div key={w.id} data-testid={`deploy-webhook-row-${w.id}`} className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2.5 text-xs">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-semibold text-slate-100">{w.name || w.url}</span>
                      {enabled ? (
                        <span className="rounded-full border border-emerald-400/30 bg-emerald-400/10 px-2 py-0.5 text-[10.5px] text-emerald-300">已启用</span>
                      ) : (
                        <span className="rounded-full border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[10.5px] text-slate-400">已停用</span>
                      )}
                      {w.hasSecret || w.secret ? (
                        <span className="rounded-full border border-violet-400/30 bg-violet-400/10 px-2 py-0.5 text-[10.5px] text-violet-200">已配置签名密钥</span>
                      ) : null}
                      {w.lastStatusCode ? (
                        <span
                          className={cn(
                            "mono rounded-full border px-2 py-0.5 text-[10.5px]",
                            w.lastStatusCode >= 200 && w.lastStatusCode < 300
                              ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-300"
                              : "border-rose-400/30 bg-rose-400/10 text-rose-200",
                          )}
                        >
                          最近投递 HTTP {w.lastStatusCode}
                        </span>
                      ) : null}
                    </div>
                    <div className="mono mt-1 truncate text-[11px] text-cyan-200" title={w.url}>{w.url}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      {events.length > 0 ? (
                        events.map((ev) => (
                          <span key={ev} className="mono rounded bg-cyan-400/10 px-1 py-px text-[10px] text-cyan-200">{ev}</span>
                        ))
                      ) : (
                        <span className="text-[10.5px] text-slate-500">订阅全部事件</span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] text-slate-500">
                      {w.lastDeliveryAt ? <span>最近投递 {fmtTime(w.lastDeliveryAt)}</span> : null}
                      {w.failureCount ? <span className="text-amber-300">连续失败 {w.failureCount} 次</span> : null}
                      <span className="mono">{w.id}</span>
                    </div>
                    {testResults[w.id] ? (
                      <div data-testid={`deploy-webhook-test-result-${w.id}`} className="mt-1.5 rounded-lg border border-white/10 bg-black/20 px-2 py-1 text-[11px] text-slate-200">
                        {testResults[w.id]}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      data-testid={`deploy-webhook-test-btn-${w.id}`}
                      onClick={() => void handleTest(w)}
                      disabled={testBusyId === w.id}
                    >
                      {testBusyId === w.id ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />} 测试发送
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid={`deploy-webhook-deliveries-btn-${w.id}`}
                      onClick={() => void openDeliveries(w)}
                    >
                      <FileClock className="size-3.5" /> 投递日志
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid={`deploy-webhook-edit-btn-${w.id}`}
                      onClick={() => openEdit(w)}
                    >
                      <Pencil className="size-3.5" /> 编辑
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      data-testid={`deploy-webhook-delete-btn-${w.id}`}
                      onClick={() => {
                        setDeleteError("");
                        setDeleteTarget(w);
                      }}
                    >
                      <Trash2 className="size-3.5" /> 删除
                    </Button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 创建/编辑弹窗 */}
      <Dialog open={formOpen} onOpenChange={(open) => { if (!formBusy) setFormOpen(open); }}>
        <DialogContent className="max-w-lg" data-testid="deploy-webhook-form-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <Webhook className="size-4 text-cyan-300" /> {editing ? "编辑 Webhook" : "新建 Webhook"}
            </DialogTitle>
          </DialogHeader>
          <DialogBody>
            <form id="deploy-webhook-form" className="space-y-3" onSubmit={(e) => void handleSave(e)}>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="名称（可选）">
                  <Input
                    data-testid="deploy-webhook-name"
                    placeholder="例如 企业微信通知"
                    value={form.name}
                    onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                    disabled={formBusy}
                    maxLength={64}
                  />
                </Field>
                <Field label="签名密钥（可选）" hint="用于 HMAC-SHA256 签名请求体；留空保持原值（编辑时）。">
                  <Input
                    data-testid="deploy-webhook-secret"
                    type="password"
                    autoComplete="off"
                    placeholder="至少 16 位随机字符串"
                    value={form.secret}
                    onChange={(e) => setForm((f) => ({ ...f, secret: e.target.value }))}
                    disabled={formBusy}
                  />
                </Field>
              </div>
              <Field label="回调地址 URL" hint="例如 https://hooks.example.com/nebula-deploy">
                <Input
                  data-testid="deploy-webhook-url"
                  placeholder="https://hooks.example.com/nebula-deploy"
                  value={form.url}
                  onChange={(e) => setForm((f) => ({ ...f, url: e.target.value }))}
                  disabled={formBusy}
                />
              </Field>
              <Field label="订阅事件（多选）">
                <div className="grid gap-1.5 sm:grid-cols-2">
                  {WEBHOOK_EVENT_OPTIONS.map((ev) => (
                    <Checkbox
                      key={ev.key}
                      checked={form.events.has(ev.key)}
                      onChange={(v) =>
                        setForm((f) => {
                          const s = new Set(f.events);
                          if (v) s.add(ev.key);
                          else s.delete(ev.key);
                          return { ...f, events: s };
                        })
                      }
                      testId={`deploy-webhook-event-${ev.key}`}
                      disabled={formBusy}
                      label={
                        <span>
                          <span className="mono text-[11px] text-slate-200">{ev.key}</span>
                          <span className="ml-1.5 text-[10.5px] text-slate-500">{ev.desc}</span>
                        </span>
                      }
                    />
                  ))}
                </div>
              </Field>
              <Checkbox
                checked={form.enabled}
                onChange={(v) => setForm((f) => ({ ...f, enabled: v }))}
                testId="deploy-webhook-enabled"
                disabled={formBusy}
                label="启用此订阅（停用后保留配置但不推送事件）"
              />
              <ErrorBanner message={formError} testId="deploy-webhook-form-error" />
            </form>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setFormOpen(false)} disabled={formBusy}>取消</Button>
            <Button type="submit" form="deploy-webhook-form" size="sm" data-testid="deploy-webhook-save" disabled={formBusy}>
              {formBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />} {editing ? "保存修改" : "创建 Webhook"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除确认 */}
      <Dialog open={Boolean(deleteTarget)} onOpenChange={(open) => { if (!open && !deleteBusy) setDeleteTarget(null); }}>
        <DialogContent className="max-w-md" data-testid="deploy-webhook-delete-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <AlertTriangle className="size-4 text-rose-300" /> 删除 Webhook 订阅
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <div className="text-xs leading-relaxed text-slate-300">
              确定删除 Webhook <span className="font-semibold text-slate-100">{deleteTarget?.name || deleteTarget?.url}</span> 吗？删除后不再推送事件。
            </div>
            <InfoBanner tone="amber">删除后无法恢复，需要重新配置。</InfoBanner>
            <ErrorBanner message={deleteError} testId="deploy-webhook-delete-error" />
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setDeleteTarget(null)} disabled={deleteBusy}>取消</Button>
            <Button type="button" variant="destructive" data-testid="deploy-webhook-delete-confirm" onClick={() => void handleDelete()} disabled={deleteBusy}>
              {deleteBusy ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />} 确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 投递日志弹窗 */}
      <Dialog open={Boolean(deliveriesFor)} onOpenChange={(open) => { if (!open) setDeliveriesFor(null); }}>
        <DialogContent className="max-w-2xl" data-testid="deploy-webhook-deliveries-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <FileClock className="size-4 text-cyan-300" /> 投递日志 · {deliveriesFor?.name || deliveriesFor?.url}
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-2">
            <ErrorBanner message={deliveriesError} testId="deploy-webhook-deliveries-error" />
            {deliveriesLoading ? (
              <div className="flex items-center gap-2 py-6 text-xs text-slate-400">
                <Loader2 className="size-4 animate-spin text-cyan-300" /> 正在加载投递日志…
              </div>
            ) : deliveries.length === 0 && !deliveriesError ? (
              <div className="py-6 text-center text-xs text-slate-500">暂无投递记录。</div>
            ) : (
              <div className="overflow-x-auto rounded-xl border border-white/[0.06]">
                <table className="w-full min-w-[560px] text-left text-[11px]">
                  <thead className="text-[10.5px] text-slate-500">
                    <tr className="border-b border-white/[0.07]">
                      <th className="px-2 py-1.5 font-medium">时间</th>
                      <th className="px-2 py-1.5 font-medium">事件</th>
                      <th className="px-2 py-1.5 font-medium">状态</th>
                      <th className="px-2 py-1.5 font-medium">HTTP</th>
                      <th className="px-2 py-1.5 font-medium">重试</th>
                      <th className="px-2 py-1.5 font-medium">耗时/错误</th>
                    </tr>
                  </thead>
                  <tbody>
                    {deliveries.map((d) => {
                      const rawStatus = (d.status || "").toLowerCase();
                      const ok =
                        rawStatus === "success" || rawStatus === "delivered" || rawStatus === "ok" ||
                        (!rawStatus && Boolean(d.statusCode && d.statusCode >= 200 && d.statusCode < 300)) ||
                        ((rawStatus === "" || rawStatus === "unknown") && Boolean(d.statusCode && d.statusCode >= 200 && d.statusCode < 300));
                      const statusLabel =
                        ok ? "成功"
                          : rawStatus === "failed" || rawStatus === "error" ? "失败"
                            : rawStatus === "retrying" || rawStatus === "pending" || rawStatus === "queued" ? "等待重试"
                              : d.status || "失败";
                      return (
                        <tr key={d.id} data-testid={`deploy-webhook-delivery-${d.id}`} className="border-b border-white/[0.04] last:border-0">
                          <td className="whitespace-nowrap px-2 py-1.5 text-slate-400">{fmtTime(d.createdAt || d.deliveredAt)}</td>
                          <td className="mono px-2 py-1.5 text-cyan-200">{d.event || d.eventType || "—"}</td>
                          <td className="px-2 py-1.5">
                            {ok ? (
                              <span className="inline-flex items-center gap-1 text-emerald-300"><CheckCircle2 className="size-3.5" /> 成功</span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-rose-300"><XCircle className="size-3.5" /> {statusLabel}</span>
                            )}
                          </td>
                          <td className="mono px-2 py-1.5 text-slate-300">{d.statusCode ?? "—"}</td>
                          <td className="mono px-2 py-1.5 text-slate-400">
                            {d.attempt ?? "—"}
                            {d.nextRetryAt ? <div className="text-[10px] text-amber-300">下次重试 {fmtTime(d.nextRetryAt)}</div> : null}
                          </td>
                          <td className="max-w-[220px] break-words px-2 py-1.5 text-slate-400">
                            {typeof d.durationMs === "number" ? `${d.durationMs} ms` : ""}
                            {d.error ? <div className="text-rose-200">{d.error}</div> : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" size="sm" onClick={() => deliveriesFor && void openDeliveries(deliveriesFor)} disabled={deliveriesLoading}>
              <RefreshCw className={cn("size-3.5", deliveriesLoading && "animate-spin")} /> 刷新
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setDeliveriesFor(null)}>关闭</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PanelSection>
  );
}

export default OpsTab;
