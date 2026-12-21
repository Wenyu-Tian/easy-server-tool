"use client";

import * as React from "react";
import {
  AlertTriangle,
  CircleStop,
  Container,
  Eye,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  ScrollText,
  Search,
  Square,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import {
  dockerApi,
  domSafe,
  errDetails,
  errMsg,
  formatBytes,
  formatPercent,
  formatRelative,
  stateLabel,
  stateTone,
  type ContainerInfo,
  type ContainerStats,
  type ImageInfo,
  type NetworkInfo,
} from "./types";
import { LogsDialog, RemoveContainerDialog, RunDialog, DetailDialog } from "./ContainerDialogs";

type Notify = (msg: string, type?: "info" | "success" | "error") => void;
type ActionKey = "start" | "stop" | "restart" | "pause" | "unpause" | "kill";

export interface ContainersTabProps {
  hostId: string;
  hostName?: string;
  containers: ContainerInfo[];
  stats: ContainerStats[];
  loading: boolean;
  error: string | null;
  images: ImageInfo[];
  networks: NetworkInfo[];
  onRefresh: () => void;
  onNotify: Notify;
  onChanged: () => void;
}

const ACTION_LABEL: Record<ActionKey, string> = {
  start: "启动",
  stop: "停止",
  restart: "重启",
  pause: "暂停",
  unpause: "恢复",
  kill: "强制终止",
};

function mergeStats(containers: ContainerInfo[], stats: ContainerStats[]): ContainerInfo[] {
  if (!stats.length) return containers;
  const byId = new Map<string, ContainerStats>();
  const byName = new Map<string, ContainerStats>();
  for (const s of stats) {
    if (s.id) {
      byId.set(s.id, s);
      if (s.id.length >= 12) byId.set(s.id.slice(0, 12), s);
    }
    if (s.name) byName.set(s.name, s);
  }
  return containers.map((c) => {
    const s = byId.get(c.id) || byId.get(c.shortId) || byName.get(c.name);
    if (!s) return c;
    return {
      ...c,
      cpuPercent: s.cpuPercent,
      memoryUsage: s.memoryUsage,
      memoryLimit: s.memoryLimit,
      memoryPercent: s.memoryPercent,
      netRx: s.netRx,
      netTx: s.netTx,
      pids: s.pids,
    };
  });
}

function StateDot({ state }: { state: string }) {
  const cls =
    state === "running"
      ? "bg-emerald-400 shadow-[0_0_10px_2px_rgba(52,211,153,0.65)]"
      : state === "dead" || state === "restarting"
        ? "bg-rose-400 shadow-[0_0_8px_1px_rgba(244,63,94,0.55)]"
        : state === "paused"
          ? "bg-amber-400"
          : "bg-slate-500";
  return (
    <span className="relative flex size-2.5 shrink-0">
      {state === "running" ? <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400/60" /> : null}
      <span className={cn("relative inline-flex size-2.5 rounded-full", cls)} />
    </span>
  );
}

function PortChips({ ports }: { ports: ContainerInfo["ports"] }) {
  if (!ports || ports.length === 0) return <span className="text-[11px] text-slate-600">无端口映射</span>;
  return (
    <div className="flex flex-wrap gap-1">
      {ports.map((p, i) => (
        <span
          key={i}
          className="mono inline-flex items-center rounded-md border border-sky-400/20 bg-sky-400/[0.07] px-1.5 py-0.5 text-[10.5px] leading-tight text-sky-200"
          title={`${p.hostIp || "0.0.0.0"}:${p.hostPort} → ${p.containerPort}/${p.protocol}`}
        >
          {p.hostIp || "0.0.0.0"}:{p.hostPort}→{p.containerPort}/{p.protocol}
        </span>
      ))}
    </div>
  );
}

function IconAction({
  testId,
  title,
  onClick,
  disabled,
  tone = "default",
  children,
}: {
  testId: string;
  title: string;
  onClick: () => void;
  disabled?: boolean;
  tone?: "default" | "success" | "danger" | "sky" | "amber";
  children: React.ReactNode;
}) {
  const toneCls: Record<string, string> = {
    default: "text-slate-300 hover:bg-white/10 hover:text-white",
    success: "text-emerald-300 hover:bg-emerald-400/15 hover:text-emerald-200",
    danger: "text-rose-300 hover:bg-rose-500/15 hover:text-rose-200",
    sky: "text-sky-300 hover:bg-sky-400/15 hover:text-sky-200",
    amber: "text-amber-300 hover:bg-amber-400/15 hover:text-amber-200",
  };
  return (
    <button
      type="button"
      data-testid={testId}
      title={title}
      aria-label={title}
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-lg border border-white/[0.06] bg-white/[0.02] transition-colors disabled:cursor-not-allowed disabled:opacity-35",
        toneCls[tone],
      )}
    >
      {children}
    </button>
  );
}

export function ContainersTab({
  hostId,
  hostName,
  containers,
  stats,
  loading,
  error,
  images,
  networks,
  onRefresh,
  onNotify,
  onChanged,
}: ContainersTabProps) {
  const [query, setQuery] = React.useState("");
  const [filter, setFilter] = React.useState<"all" | "running" | "stopped">("all");
  const [busy, setBusy] = React.useState<{ id: string; action: string } | null>(null);
  const [actionError, setActionError] = React.useState<{ name: string; message: string; details?: string } | null>(null);
  const [runOpen, setRunOpen] = React.useState(false);
  const [runInitialImage, setRunInitialImage] = React.useState("");
  const [logsFor, setLogsFor] = React.useState<ContainerInfo | null>(null);
  const [detailFor, setDetailFor] = React.useState<ContainerInfo | null>(null);
  const [removeFor, setRemoveFor] = React.useState<ContainerInfo | null>(null);

  const merged = React.useMemo(() => mergeStats(containers, stats), [containers, stats]);

  const counts = React.useMemo(() => {
    let running = 0;
    let stopped = 0;
    for (const c of merged) {
      if (c.state === "running" || c.state === "restarting") running++;
      else stopped++;
    }
    return { all: merged.length, running, stopped };
  }, [merged]);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return merged.filter((c) => {
      if (filter === "running" && !(c.state === "running" || c.state === "restarting")) return false;
      if (filter === "stopped" && (c.state === "running" || c.state === "restarting")) return false;
      if (!q) return true;
      const hay = [
        c.name,
        c.image,
        c.shortId,
        c.statusText,
        ...(c.ports || []).map((p) => `${p.hostPort}:${p.containerPort}/${p.protocol}`),
        ...(c.networks || []).map((n) => `${n.name} ${n.ip}`),
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [merged, query, filter]);

  const doAction = async (c: ContainerInfo, action: ActionKey) => {
    if (busy) return;
    setBusy({ id: c.id, action });
    setActionError(null);
    try {
      await dockerApi<{ ok: boolean }>("/containers/action", {
        method: "POST",
        body: JSON.stringify({ hostId, id: c.id, action }),
      });
      onNotify(`容器 ${c.name} ${ACTION_LABEL[action]}成功`, "success");
      onChanged();
    } catch (err) {
      const message = errMsg(err);
      setActionError({ name: c.name, message, details: errDetails(err) || undefined });
      onNotify(`容器 ${c.name} ${ACTION_LABEL[action]}失败：${message}`, "error");
      onChanged();
    } finally {
      setBusy(null);
    }
  };

  const logsContainer = logsFor ? merged.find((c) => c.id === logsFor.id) || logsFor : null;
  const detailContainer = detailFor ? merged.find((c) => c.id === detailFor.id) || detailFor : null;
  const removeContainer = removeFor ? merged.find((c) => c.id === removeFor.id) || removeFor : null;

  const openRun = (img?: string) => {
    setRunInitialImage(img || "");
    setRunOpen(true);
  };

  return (
    <div className="space-y-3" data-testid="docker-containers-tab">
      {/* 工具条 */}
      <div className="glass-subtle flex flex-col gap-2.5 rounded-2xl p-2.5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-1 flex-wrap items-center gap-2">
          <div className="relative min-w-[180px] flex-1 sm:max-w-[280px]">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
            <Input
              data-testid="input-docker-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索名称 / 镜像 / 端口 / ID…"
              className="h-9 pl-8 text-xs"
              aria-label="搜索容器"
              spellCheck={false}
            />
          </div>
          <div className="inline-flex items-center gap-1 rounded-xl border border-white/[0.07] bg-[#070c1a]/60 p-0.5" role="group" aria-label="状态过滤">
            {(
              [
                ["all", "全部", counts.all],
                ["running", "运行中", counts.running],
                ["stopped", "已停止", counts.stopped],
              ] as const
            ).map(([key, label, n]) => (
              <button
                key={key}
                type="button"
                data-testid={`docker-filter-${key}`}
                data-active={filter === key ? "true" : "false"}
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
                className={cn(
                  "inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11.5px] font-medium transition-colors",
                  filter === key ? "bg-sky-400/15 text-sky-100 shadow-[inset_0_0_0_1px_rgba(36,150,237,0.35)]" : "text-slate-400 hover:text-slate-200",
                )}
              >
                {label}
                <span className="mono rounded-full bg-white/[0.07] px-1.5 text-[10px] text-slate-300">{n}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-9"
            data-testid="btn-docker-containers-refresh"
            onClick={onRefresh}
            disabled={loading}
            title="刷新容器列表"
            aria-label="刷新容器列表"
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            <span className="hidden sm:inline">刷新</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="default"
            className="h-9"
            data-testid="btn-docker-run-container"
            onClick={() => openRun("")}
            title="运行一个新的容器"
            aria-label="运行容器"
          >
            <Plus className="size-3.5" />
            运行容器
          </Button>
        </div>
      </div>

      {actionError ? (
        <div className="rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" data-testid="docker-container-action-error" role="alert">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <div>
                容器 <span className="mono font-medium">{actionError.name}</span> 操作失败：{actionError.message}
              </div>
              {actionError.details ? (
                <pre className="mono mt-1 max-h-[80px] overflow-auto whitespace-pre-wrap break-all text-[10px] text-rose-200/70">{actionError.details}</pre>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="rounded px-1.5 text-[11px] text-rose-200/70 hover:bg-white/10"
              aria-label="关闭错误提示"
            >
              关闭
            </button>
          </div>
        </div>
      ) : null}

      {error ? (
        <div className="glass-subtle flex flex-col items-center gap-2 rounded-2xl px-4 py-10 text-center" data-testid="docker-containers-error">
          <AlertTriangle className="size-7 text-rose-300" />
          <div className="text-sm text-rose-100">获取容器列表失败</div>
          <div className="max-w-md break-all text-xs text-rose-200/75">{error}</div>
          <Button type="button" size="sm" variant="secondary" onClick={onRefresh}>
            <RefreshCw className="size-3.5" />
            重试
          </Button>
        </div>
      ) : loading && merged.length === 0 ? (
        <div className="glass-subtle flex min-h-[220px] items-center justify-center gap-2 rounded-2xl text-xs text-slate-400" data-testid="docker-containers-loading">
          <Loader2 className="size-4 animate-spin text-sky-300" />
          正在加载容器列表…
        </div>
      ) : filtered.length === 0 ? (
        <div className="glass-subtle rounded-2xl" data-testid="docker-containers-empty">
          <EmptyState
            compact
            icon={<Container className="size-6" />}
            title={merged.length === 0 ? "暂无容器" : "没有匹配的容器"}
            description={
              merged.length === 0
                ? "目标主机上还没有任何容器。点击「运行容器」从本地镜像或镜像仓库启动第一个容器。"
                : "尝试调整搜索关键字或状态过滤条件。"
            }
            action={
              merged.length === 0 ? (
                <Button type="button" size="sm" variant="default" onClick={() => openRun("")}>
                  <Plus className="size-3.5" />
                  运行容器
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : (
        <div className="space-y-2.5" data-testid="docker-container-list">
          {filtered.map((c) => {
            const key = domSafe(c.name || c.shortId);
            const isRunning = c.state === "running";
            const isPaused = c.state === "paused";
            const isBusy = busy?.id === c.id;
            const memPct = c.memoryPercent ?? (c.memoryUsage && c.memoryLimit ? (c.memoryUsage / c.memoryLimit) * 100 : 0);
            return (
              <div
                key={c.id}
                data-testid={`container-card-${key}`}
                data-state={c.state}
                data-container-id={c.id}
                className={cn(
                  "glass-subtle group relative rounded-2xl border px-3.5 py-3 transition-all",
                  isRunning ? "border-emerald-400/15 hover:border-emerald-400/30" : "border-white/[0.06] hover:border-white/[0.14]",
                )}
              >
                {/* 顶部：名称 + 镜像 + 状态 */}
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <span className="mt-1.5 flex items-center">
                      <StateDot state={c.state} />
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="mono truncate text-[13.5px] font-semibold text-slate-50" data-testid={`container-name-${key}`}>
                          {c.name}
                        </span>
                        <Badge variant={stateTone(c.state)} data-testid={`container-state-${key}`} data-state={c.state}>
                          {stateLabel(c.state)}
                        </Badge>
                        <span className="mono hidden text-[10.5px] text-slate-500 sm:inline" title={c.id}>
                          {c.shortId}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-slate-400">
                        <span className="mono inline-flex items-center gap-1 rounded-md bg-violet-400/[0.08] px-1.5 py-0.5 text-[10.5px] text-violet-200 ring-1 ring-inset ring-violet-400/20" data-testid={`container-image-${key}`}>
                          {c.image}
                        </span>
                        <span className="text-slate-400" data-testid={`container-status-${key}`}>
                          {c.statusText}
                        </span>
                        <span className="text-slate-500" title={c.createdAt}>
                          创建于 {formatRelative(c.createdAt)}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* 操作按钮 */}
                  <div className="flex flex-wrap items-center gap-1">
                    {isRunning ? (
                      <IconAction
                        testId={`btn-container-stop-${key}`}
                        title="停止容器"
                        tone="danger"
                        disabled={isBusy}
                        onClick={() => void doAction(c, "stop")}
                      >
                        {isBusy && busy?.action === "stop" ? <Loader2 className="size-3.5 animate-spin" /> : <Square className="size-3.5" />}
                      </IconAction>
                    ) : (
                      <IconAction
                        testId={`btn-container-start-${key}`}
                        title={isPaused ? "容器已暂停，请先恢复" : "启动容器"}
                        tone="success"
                        disabled={isBusy || isPaused}
                        onClick={() => void doAction(c, "start")}
                      >
                        {isBusy && busy?.action === "start" ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                      </IconAction>
                    )}
                    <IconAction
                      testId={`btn-container-restart-${key}`}
                      title="重启容器"
                      tone="sky"
                      disabled={isBusy || (!isRunning && !isPaused)}
                      onClick={() => void doAction(c, "restart")}
                    >
                      {isBusy && busy?.action === "restart" ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCw className="size-3.5" />}
                    </IconAction>
                    {isPaused ? (
                      <IconAction
                        testId={`btn-container-unpause-${key}`}
                        title="恢复（unpause）"
                        tone="amber"
                        disabled={isBusy}
                        onClick={() => void doAction(c, "unpause")}
                      >
                        {isBusy && busy?.action === "unpause" ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                      </IconAction>
                    ) : (
                      <IconAction
                        testId={`btn-container-pause-${key}`}
                        title="暂停容器"
                        tone="amber"
                        disabled={isBusy || !isRunning}
                        onClick={() => void doAction(c, "pause")}
                      >
                        {isBusy && busy?.action === "pause" ? <Loader2 className="size-3.5 animate-spin" /> : <Pause className="size-3.5" />}
                      </IconAction>
                    )}
                    <span className="mx-0.5 h-5 w-px bg-white/[0.08]" />
                    <IconAction testId={`btn-container-logs-${key}`} title="查看日志" tone="default" onClick={() => setLogsFor(c)}>
                      <ScrollText className="size-3.5" />
                    </IconAction>
                    <IconAction testId={`btn-container-detail-${key}`} title="查看详情" tone="default" onClick={() => setDetailFor(c)}>
                      <Eye className="size-3.5" />
                    </IconAction>
                    <IconAction testId={`btn-container-remove-${key}`} title="删除容器" tone="danger" disabled={isBusy} onClick={() => setRemoveFor(c)}>
                      {isBusy && busy?.action === "remove" ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
                    </IconAction>
                  </div>
                </div>

                {/* 端口 / 网络 / 命令 */}
                <div className="mt-2.5 grid gap-2 border-t border-white/[0.05] pt-2.5 sm:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
                  <div className="space-y-1.5">
                    <div className="flex items-start gap-1.5">
                      <span className="mt-0.5 w-[52px] shrink-0 text-[10.5px] text-slate-500">端口</span>
                      <div className="min-w-0 flex-1">
                        <PortChips ports={c.ports} />
                      </div>
                    </div>
                    <div className="flex items-start gap-1.5">
                      <span className="mt-0.5 w-[52px] shrink-0 text-[10.5px] text-slate-500">网络</span>
                      <div className="flex min-w-0 flex-1 flex-wrap gap-1">
                        {(c.networks || []).length === 0 ? (
                          <span className="text-[11px] text-slate-600">-</span>
                        ) : (
                          c.networks.map((n) => (
                            <span key={n.name} className="mono inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.03] px-1.5 py-0.5 text-[10.5px] text-slate-300">
                              {n.name}
                              {n.ip ? <span className="text-cyan-200">{n.ip}</span> : null}
                            </span>
                          ))
                        )}
                      </div>
                    </div>
                    <div className="flex items-start gap-1.5">
                      <span className="mt-0.5 w-[52px] shrink-0 text-[10.5px] text-slate-500">命令</span>
                      <div className="mono min-w-0 flex-1 truncate text-[10.5px] text-slate-400" title={c.command}>
                        {c.command || "-"}
                      </div>
                    </div>
                  </div>

                  {/* 资源使用（仅运行中） */}
                  <div className="rounded-xl border border-white/[0.06] bg-[#050a16]/60 px-2.5 py-2">
                    {isRunning ? (
                      c.cpuPercent === undefined && c.memoryUsage === undefined ? (
                        <div className="flex h-full items-center gap-1.5 text-[10.5px] text-slate-500">
                          <Loader2 className="size-3 animate-spin" />
                          正在采集资源统计…
                        </div>
                      ) : (
                        <div className="space-y-1.5" data-testid={`container-stats-${key}`}>
                          <div className="flex items-center justify-between gap-2 text-[10.5px]">
                            <span className="text-slate-500">CPU</span>
                            <span className="mono text-sky-200" data-testid={`container-cpu-${key}`}>
                              {formatPercent(c.cpuPercent)}
                            </span>
                          </div>
                          <Progress value={Math.min(100, c.cpuPercent ?? 0)} className="h-1.5" indicatorClassName="from-sky-400 to-cyan-300" />
                          <div className="flex items-center justify-between gap-2 text-[10.5px]">
                            <span className="text-slate-500">内存</span>
                            <span className="mono text-violet-200" data-testid={`container-mem-${key}`}>
                              {formatBytes(c.memoryUsage)} / {formatBytes(c.memoryLimit)}
                            </span>
                          </div>
                          <Progress value={Math.min(100, memPct)} className="h-1.5" indicatorClassName="from-violet-400 to-fuchsia-400" />
                          <div className="flex flex-wrap items-center justify-between gap-x-2 pt-0.5 text-[10px] text-slate-500">
                            <span className="mono" data-testid={`container-net-${key}`}>
                              网络 ↓{formatBytes(c.netRx)} ↑{formatBytes(c.netTx)}
                            </span>
                            <span className="mono">{formatPercent(c.memoryPercent)} · PID {c.pids ?? "-"}</span>
                          </div>
                        </div>
                      )
                    ) : (
                      <div className="flex h-full min-h-[54px] flex-col justify-center gap-1 text-[10.5px] text-slate-500">
                        <div className="flex items-center gap-1.5">
                          <CircleStop className="size-3.5" />
                          {isPaused ? "容器已暂停，恢复后继续采集资源" : "容器未运行，无实时资源数据"}
                        </div>
                        {typeof c.exitCode === "number" && c.state === "exited" ? <div className="mono">退出码 {c.exitCode}</div> : null}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <RunDialog
        open={runOpen}
        onOpenChange={setRunOpen}
        hostId={hostId}
        images={images}
        networks={networks}
        initialImage={runInitialImage}
        onNotify={onNotify}
        onCreated={() => onChanged()}
      />
      <LogsDialog
        open={Boolean(logsFor)}
        onOpenChange={(v) => !v && setLogsFor(null)}
        hostId={hostId}
        container={logsContainer}
        onNotify={onNotify}
        actionBusy={Boolean(busy)}
        onAction={async (action) => {
          if (!logsContainer) return;
          await doAction(logsContainer, action);
        }}
      />
      <DetailDialog
        open={Boolean(detailFor)}
        onOpenChange={(v) => !v && setDetailFor(null)}
        hostId={hostId}
        container={detailContainer}
        onNotify={onNotify}
      />
      <RemoveContainerDialog
        open={Boolean(removeFor)}
        onOpenChange={(v) => !v && setRemoveFor(null)}
        hostId={hostId}
        container={removeContainer}
        onNotify={onNotify}
        onRemoved={onChanged}
      />
      {hostName ? null : null}
    </div>
  );
}
