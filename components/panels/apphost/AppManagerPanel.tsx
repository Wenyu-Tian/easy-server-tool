"use client";

import * as React from "react";
import { useUiPref } from "@/lib/ui-prefs";
import {
  AlertTriangle,
  Boxes,
  Check,
  ChevronDown,
  Clock,
  Cpu,
  Loader2,
  MemoryStick,
  Network,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  ScrollText,
  Search,
  Server,
  Square,
  Terminal,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import type { HostPublic } from "@/lib/types";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { EmptyState } from "@/components/ui/empty-state";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  apphostApi,
  errMsg,
  formatBytes,
  formatClock,
  formatUptime,
  runtimeMeta,
  shortVersionText as shortVersion,
  STATUS_LABEL,
  statusTone,
  type ActionResult,
  type AppApiError,
  type AppInfo,
  type AppManagerPanelProps,
  type AppsResponse,
  type PortInfo,
  type PortsResponse,
  type Runtimes,
} from "./types";
import { AppDialog } from "./AppDialog";
import { AppLogsDialog } from "./AppLogsDialog";
import { AppDeleteDialog } from "./AppDeleteDialog";
import { PortsTab } from "./PortsTab";

export type { AppManagerPanelProps };

type TabKey = "apps" | "ports";

interface HostsResponse {
  hosts: HostPublic[];
}

/* ------------------------------ 主机搜索组合框 ------------------------------ */

function HostCombobox({
  hosts,
  value,
  onChange,
  loading,
}: {
  hosts: HostPublic[];
  value: string;
  onChange: (id: string) => void;
  loading?: boolean;
}) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const selected = hosts.find((h) => h.id === value) || null;

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return hosts;
    return hosts.filter((h) =>
      [h.name, h.host, h.username, h.group].some((s) => String(s || "").toLowerCase().includes(q)),
    );
  }, [hosts, query]);

  React.useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
        inputRef.current?.blur();
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative w-full sm:w-[248px]" data-testid="apps-host-select-wrap">
      <button
        type="button"
        data-testid="apps-host-select"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="选择目标主机"
        title="选择要托管应用的目标主机"
        onClick={() => {
          setOpen((o) => !o);
          setQuery("");
          window.setTimeout(() => inputRef.current?.focus(), 0);
        }}
        disabled={loading || hosts.length === 0}
        className={cn(
          "flex h-10 w-full items-center gap-2.5 rounded-xl border bg-[#0b1224]/85 px-3 text-left text-sm transition-all",
          open ? "border-cyan-400/60 shadow-[0_0_0_3px_rgba(34,211,238,0.12)]" : "border-white/[0.09] hover:border-white/[0.2]",
          (loading || hosts.length === 0) && "cursor-not-allowed opacity-55",
        )}
      >
        {selected ? (
          <>
            <span className="relative flex size-7 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: `${selected.color || "#38bdf8"}22`, color: selected.color || "#38bdf8" }}>
              <Server className="size-3.5" />
              <span
                className={cn(
                  "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-[#0b1224]",
                  selected.lastStatus === "online" ? "bg-emerald-400" : selected.lastStatus === "offline" ? "bg-rose-400" : "bg-slate-500",
                )}
              />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium leading-tight text-slate-100">{selected.name}</span>
              <span className="mono block truncate text-[11px] leading-tight text-slate-400">
                {selected.username}@{selected.host}:{selected.port}
              </span>
            </span>
          </>
        ) : (
          <>
            <Server className="size-4 shrink-0 text-slate-500" />
            <span className="flex-1 truncate text-slate-400">{hosts.length === 0 ? "暂无主机" : "选择目标主机…"}</span>
          </>
        )}
        <ChevronDown className={cn("size-4 shrink-0 text-slate-400 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div
          className="glass-strong absolute left-0 top-[calc(100%+6px)] z-50 w-full min-w-[240px] overflow-hidden rounded-xl shadow-2xl animate-fade-in"
          role="listbox"
          data-testid="apps-host-options"
        >
          <div className="border-b border-white/[0.07] p-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
              <Input
                ref={inputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索主机名、地址或分组…"
                className="h-8 pl-8 text-xs"
                aria-label="搜索主机"
                onKeyDown={(e) => {
                  if (e.key === "Enter" && filtered[0]) {
                    onChange(filtered[0].id);
                    setOpen(false);
                  }
                }}
              />
            </div>
          </div>
          <div className="scrollbar-thin max-h-[240px] overflow-y-auto p-1.5">
            {filtered.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs text-slate-500">没有匹配的主机</div>
            ) : (
              filtered.map((h) => (
                <button
                  key={h.id}
                  type="button"
                  role="option"
                  aria-selected={h.id === value}
                  data-testid={`apps-host-option-${h.id}`}
                  onClick={() => {
                    onChange(h.id);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors",
                    h.id === value ? "bg-cyan-400/[0.12]" : "hover:bg-white/[0.07]",
                  )}
                >
                  <span className="relative flex size-7 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: `${h.color || "#38bdf8"}22`, color: h.color || "#38bdf8" }}>
                    <Server className="size-3.5" />
                    <span
                      className={cn(
                        "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-[#0c1429]",
                        h.lastStatus === "online" ? "bg-emerald-400" : h.lastStatus === "offline" ? "bg-rose-400" : "bg-slate-500",
                      )}
                    />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-slate-100">{h.name}</span>
                    <span className="mono block truncate text-[11px] text-slate-500">
                      {h.username}@{h.host}:{h.port}
                    </span>
                  </span>
                  {h.id === value ? <Check className="size-4 shrink-0 text-cyan-300" /> : null}
                </button>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------ 运行时状态条 ------------------------------ */

function Chip({
  label,
  value,
  tone,
  testId,
  title,
}: {
  label: string;
  value: string;
  tone: "ok" | "off" | "warn";
  testId: string;
  title?: string;
}) {
  return (
    <span
      data-testid={testId}
      data-installed={tone === "ok" ? "true" : "false"}
      title={title}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10.5px] font-medium leading-tight",
        tone === "ok"
          ? "border-emerald-400/25 bg-emerald-400/[0.07] text-emerald-100"
          : tone === "warn"
            ? "border-amber-400/30 bg-amber-400/[0.08] text-amber-200"
            : "border-white/[0.08] bg-white/[0.025] text-slate-500",
      )}
    >
      <span className={cn("size-1.5 rounded-full", tone === "ok" ? "bg-emerald-400" : tone === "warn" ? "bg-amber-400" : "bg-slate-600")} />
      <span className="text-slate-400">{label}</span>
      <span className="mono">{value}</span>
    </span>
  );
}

function RuntimeChips({ runtimes }: { runtimes: Runtimes | null }) {
  if (!runtimes) return null;
  const sudoText = runtimes.sudo === "root" ? "root" : runtimes.sudo === "passwordless" ? "免密" : "不可用";
  return (
    <div
      className="flex flex-wrap items-center gap-1.5"
      data-testid="apps-runtime-chips"
      aria-label="目标主机运行时检测"
    >
      <Chip testId="chip-node" label="Node" value={runtimes.node?.installed ? shortVersion(runtimes.node.version) || "已安装" : "未安装"} tone={runtimes.node?.installed ? "ok" : "off"} title={runtimes.node?.path || "未检测到 node"} />
      <Chip testId="chip-java" label="Java" value={runtimes.java?.installed ? shortVersion(runtimes.java.version) || "已安装" : "未安装"} tone={runtimes.java?.installed ? "ok" : "off"} title={runtimes.java?.path || "未检测到 java"} />
      <Chip testId="chip-go" label="Go" value={runtimes.go?.installed ? shortVersion(runtimes.go.version) || "已安装" : "未安装"} tone={runtimes.go?.installed ? "ok" : "off"} title={runtimes.go?.path || "未检测到 go"} />
      <Chip testId="chip-python" label="Python" value={runtimes.python3?.installed ? shortVersion(runtimes.python3.version) || "已安装" : "未安装"} tone={runtimes.python3?.installed ? "ok" : "off"} title={runtimes.python3?.path || "未检测到 python3"} />
      <Chip testId="chip-php-fpm" label="PHP-FPM" value={runtimes.php?.fpmInstalled ? runtimes.php.fpmService || shortVersion(runtimes.php.version) || "已安装" : "未安装"} tone={runtimes.php?.fpmInstalled ? "ok" : "off"} title={runtimes.php?.fpmSock || runtimes.php?.fpmPath || "未检测到 php-fpm"} />
      <Chip testId="chip-pm2" label="pm2" value={runtimes.pm2?.installed ? shortVersion(runtimes.pm2.version) || "已安装" : "未安装"} tone={runtimes.pm2?.installed ? "ok" : "off"} title={runtimes.pm2?.path || "未检测到 pm2"} />
      <Chip testId="chip-systemd" label="systemd" value={runtimes.systemd?.installed ? shortVersion(runtimes.systemd.version) || "已安装" : "未安装"} tone={runtimes.systemd?.installed ? "ok" : "warn"} title={runtimes.systemd?.version || "未检测到 systemctl"} />
      <Chip testId="chip-sudo" label="sudo" value={sudoText} tone={runtimes.sudo === "none" ? "warn" : "ok"} title={`远程用户：${runtimes.user || "-"}`} />
    </div>
  );
}

/* ------------------------------ 应用卡片 ------------------------------ */

const STATUS_BADGE_CLASS: Record<string, string> = {
  running: "border-emerald-400/35 bg-emerald-400/10 text-emerald-200",
  stopped: "border-slate-400/25 bg-slate-400/10 text-slate-300",
  failed: "border-rose-400/40 bg-rose-500/10 text-rose-200",
  starting: "border-amber-400/35 bg-amber-400/10 text-amber-200",
  unknown: "border-slate-400/25 bg-slate-400/10 text-slate-300",
};

function StatusBadge({ app }: { app: AppInfo }) {
  const tone = statusTone(app.status);
  const label = STATUS_LABEL[app.status] || app.status || "未知";
  return (
    <span
      data-testid={`app-status-${app.name}`}
      data-status={app.status}
      data-substate={app.subState || ""}
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-tight",
        STATUS_BADGE_CLASS[tone],
      )}
    >
      <span
        className={cn(
          "size-1.5 rounded-full",
          tone === "running"
            ? "animate-pulse bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]"
            : tone === "failed"
              ? "bg-rose-400"
              : tone === "starting"
                ? "animate-pulse bg-amber-400"
                : "bg-slate-400",
        )}
      />
      {label}
      {app.subState && tone !== "running" && tone !== "stopped" ? (
        <span className="mono text-[9.5px] opacity-70">{app.subState}</span>
      ) : null}
    </span>
  );
}

function IconAction({
  testId,
  label,
  tone,
  disabled,
  loading,
  onClick,
  children,
}: {
  testId: string;
  label: string;
  tone?: "danger" | "success" | "default" | "cyan";
  disabled?: boolean;
  loading?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-testid={testId}
          aria-label={label}
          disabled={disabled || loading}
          onClick={onClick}
          className={cn(
            "inline-flex size-8 items-center justify-center rounded-lg border transition-all active:scale-95 disabled:cursor-not-allowed disabled:opacity-45",
            tone === "danger"
              ? "border-rose-400/20 bg-rose-500/[0.06] text-rose-300 hover:border-rose-400/50 hover:bg-rose-500/15"
              : tone === "success"
                ? "border-emerald-400/25 bg-emerald-400/[0.08] text-emerald-200 hover:border-emerald-400/55 hover:bg-emerald-400/15"
                : tone === "cyan"
                  ? "border-cyan-400/20 bg-cyan-400/[0.06] text-cyan-200 hover:border-cyan-400/50 hover:bg-cyan-400/15"
                  : "border-white/[0.09] bg-white/[0.03] text-slate-300 hover:border-white/[0.22] hover:bg-white/[0.08] hover:text-slate-100",
          )}
        >
          {loading ? <Loader2 className="size-3.5 animate-spin" /> : children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}

function AppCard({
  app,
  busyAction,
  togglingEnabled,
  onAction,
  onToggleEnabled,
  onLogs,
  onEdit,
  onDelete,
}: {
  app: AppInfo;
  busyAction: string | null;
  togglingEnabled: boolean;
  onAction: (action: "start" | "stop" | "restart") => void;
  onToggleEnabled: (enabled: boolean) => void;
  onLogs: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const rm = runtimeMeta(app.runtime);
  const tone = statusTone(app.status);
  const isRunning = tone === "running";
  const busy = Boolean(busyAction);
  const uptimeText = app.uptime || formatUptime(app.uptimeSeconds);
  const pm2Mode = app.processManager === "pm2";

  return (
    <article
      data-testid={`app-card-${app.name}`}
      data-status={app.status}
      data-enabled={app.enabled ? "true" : "false"}
      data-runtime={app.runtime}
      data-port={app.port || ""}
      className="glass-subtle group relative flex flex-col gap-3 overflow-hidden rounded-2xl border border-white/[0.07] p-4 transition-all hover:border-white/[0.16]"
    >
      <div className={cn("pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent to-transparent", tone === "running" ? "via-emerald-400/70" : tone === "failed" ? "via-rose-400/70" : "via-white/20")} />

      {/* 头部：运行时徽标 + 名称 + 状态 */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2.5">
          <span
            className={cn(
              "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br ring-1 ring-inset ring-white/[0.08]",
              rm.gradient,
            )}
            title={rm.label}
          >
            <span className={cn("size-2.5 rounded-full", rm.dotClass)} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="truncate text-sm font-semibold tracking-tight text-slate-50" title={app.displayName || app.name}>
                {app.displayName || app.name}
              </h3>
              <span
                data-testid={`app-runtime-${app.name}`}
                className={cn("mono inline-flex items-center rounded-md border px-1.5 py-px text-[9.5px] font-medium uppercase tracking-wide", rm.badgeClass)}
              >
                {rm.short}
              </span>
              {pm2Mode ? (
                <span className="mono inline-flex items-center rounded-md border border-fuchsia-400/25 bg-fuchsia-400/10 px-1.5 py-px text-[9.5px] font-medium uppercase text-fuchsia-200">
                  pm2
                </span>
              ) : null}
            </div>
            <div className="mono mt-0.5 truncate text-[10.5px] text-slate-500" title={app.name}>
              {app.name} · {app.unitName || `nebula-app-${app.name}.service`}
            </div>
          </div>
        </div>
        <StatusBadge app={app} />
      </div>

      {/* 指标 */}
      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 rounded-xl border border-white/[0.05] bg-[#060b18]/55 px-3 py-2.5 text-[11px] sm:grid-cols-3">
        <div className="flex items-center gap-1.5">
          <Network className="size-3 shrink-0 text-slate-500" />
          <span className="text-slate-500">端口</span>
          {app.port ? (
            <span className="mono font-medium text-cyan-200" data-testid={`app-port-${app.name}`}>
              {app.port}
            </span>
          ) : (
            <span className="mono text-slate-600">-</span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Cpu className="size-3 shrink-0 text-slate-500" />
          <span className="text-slate-500">PID</span>
          <span className="mono text-slate-200" data-testid={`app-pid-${app.name}`}>
            {app.mainPID ? app.mainPID : "-"}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <MemoryStick className="size-3 shrink-0 text-slate-500" />
          <span className="text-slate-500">内存</span>
          <span className="mono text-slate-200" data-testid={`app-memory-${app.name}`}>
            {formatBytes(app.memoryBytes)}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <Clock className="size-3 shrink-0 text-slate-500" />
          <span className="text-slate-500">运行</span>
          <span className="mono text-slate-200">{isRunning ? uptimeText || "-" : "-"}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <RotateCw className="size-3 shrink-0 text-slate-500" />
          <span className="text-slate-500">重启</span>
          <span className="mono text-slate-200">{app.restarts || 0}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <Terminal className="size-3 shrink-0 text-slate-500" />
          <span className="text-slate-500">用户</span>
          <span className="mono text-slate-200">{app.user || "ubuntu"}</span>
        </div>
      </div>

      {tone === "failed" ? (
        <div className="flex items-center gap-1.5 rounded-lg border border-rose-400/25 bg-rose-500/[0.07] px-2.5 py-1.5 text-[10.5px] text-rose-200/90">
          <AlertTriangle className="size-3 shrink-0" />
          进程异常退出{app.exitStatus ? `（退出码 ${app.exitStatus}）` : ""}，可点击日志查看详情
        </div>
      ) : null}

      {/* 底部：开机自启 + 操作按钮 */}
      <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.05] pt-3">
        <label
          className={cn(
            "flex items-center gap-2 text-[11px] text-slate-400",
            pm2Mode ? "cursor-not-allowed opacity-60" : "cursor-pointer",
          )}
          title={pm2Mode ? "pm2 应用由 pm2 save 管理开机自启" : "切换开机自启（systemctl enable / disable）"}
        >
          <Switch
            data-testid={`switch-app-enabled-${app.name}`}
            checked={app.enabled}
            disabled={pm2Mode || togglingEnabled || busy}
            onCheckedChange={(v) => onToggleEnabled(v)}
            aria-label={`${app.name} 开机自启`}
          />
          <span>开机自启</span>
          {togglingEnabled ? <Loader2 className="size-3 animate-spin text-cyan-300" /> : null}
        </label>
        <div className="flex items-center gap-1.5">
          {isRunning ? (
            <IconAction testId={`btn-app-stop-${app.name}`} label="停止应用" tone="danger" loading={busyAction === "stop"} disabled={busy} onClick={() => onAction("stop")}>
              <Square className="size-3.5" />
            </IconAction>
          ) : (
            <IconAction testId={`btn-app-start-${app.name}`} label="启动应用" tone="success" loading={busyAction === "start"} disabled={busy} onClick={() => onAction("start")}>
              <Play className="size-3.5" />
            </IconAction>
          )}
          <IconAction testId={`btn-app-restart-${app.name}`} label="重启应用" loading={busyAction === "restart"} disabled={busy} onClick={() => onAction("restart")}>
            <RotateCw className="size-3.5" />
          </IconAction>
          <IconAction testId={`btn-app-logs-${app.name}`} label="查看日志与详情" tone="cyan" disabled={busy} onClick={onLogs}>
            <ScrollText className="size-3.5" />
          </IconAction>
          <IconAction testId={`btn-app-edit-${app.name}`} label="编辑应用" disabled={busy} onClick={onEdit}>
            <Pencil className="size-3.5" />
          </IconAction>
          <IconAction testId={`btn-app-delete-${app.name}`} label="删除应用" tone="danger" disabled={busy} onClick={onDelete}>
            <Trash2 className="size-3.5" />
          </IconAction>
        </div>
      </div>
    </article>
  );
}

/* ------------------------------ 主组件 ------------------------------ */

const ACTION_LABEL: Record<string, string> = { start: "启动", stop: "停止", restart: "重启", enable: "开启开机自启", disable: "关闭开机自启" };

export function AppManagerPanel({ hosts: hostsProp, hostId, onNotify }: AppManagerPanelProps) {
  const notify = React.useCallback(
    (msg: string, type: "info" | "success" | "error" = "info") => {
      if (onNotify) onNotify(msg, type);
      else if (type === "success") toast.success(msg);
      else if (type === "error") toast.error(msg);
      else toast.info(msg);
    },
    [onNotify],
  );

  const [hosts, setHosts] = React.useState<HostPublic[]>(hostsProp || []);
  const [hostsLoading, setHostsLoading] = React.useState(!hostsProp);
  const [activeHostId, setActiveHostId] = React.useState(hostId || "");

  React.useEffect(() => {
    if (hostsProp) {
      const t = window.setTimeout(() => {
        setHosts(hostsProp);
        setHostsLoading(false);
      }, 0);
      return () => window.clearTimeout(t);
    }
    let alive = true;
    api<HostsResponse>("/api/hosts")
      .then((res) => {
        if (!alive) return;
        const list = res.hosts || [];
        setHosts(list);
        setActiveHostId((prev) => prev || list[0]?.id || "");
      })
      .catch((err) => {
        if (alive) toast.error("加载主机列表失败", { description: errorMessage(err) });
      })
      .finally(() => {
        if (alive) setHostsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [hostsProp]);

  React.useEffect(() => {
    if (!hostId || hostId === activeHostId) return;
    const t = window.setTimeout(() => setActiveHostId(hostId), 0);
    return () => window.clearTimeout(t);
  }, [hostId, activeHostId]);

  React.useEffect(() => {
    if (activeHostId && hosts.some((h) => h.id === activeHostId)) return;
    const next = hosts[0]?.id || "";
    if (!next) return;
    const t = window.setTimeout(() => setActiveHostId(next), 0);
    return () => window.clearTimeout(t);
  }, [hosts, activeHostId]);

  const activeHost = hosts.find((h) => h.id === activeHostId) || null;
  const activeHostName = activeHost?.name;

  /* ---------------- 状态 ---------------- */
  const [runtimes, setRuntimes] = React.useState<Runtimes | null>(null);
  const [runtimesLoading, setRuntimesLoading] = React.useState(false);
  const [apps, setApps] = React.useState<AppInfo[]>([]);
  const [appsLoading, setAppsLoading] = React.useState(false);
  const [appsError, setAppsError] = React.useState<string | null>(null);
  const [lastRefreshed, setLastRefreshed] = React.useState<Date | null>(null);
  const [tabPref, setTabPref] = useUiPref<string>("panelTabs.apps-manager", "apps");
  const tab: TabKey = ["apps", "ports"].includes(tabPref) ? (tabPref as TabKey) : "apps";
  const setTab = React.useCallback((next: TabKey) => setTabPref(next), [setTabPref]);
  const [ports, setPorts] = React.useState<PortInfo[]>([]);
  const [portsLoading, setPortsLoading] = React.useState(false);
  const [portsError, setPortsError] = React.useState<string | null>(null);
  const [portsCheckedAt, setPortsCheckedAt] = React.useState<string>("");

  const seqRef = React.useRef(0);
  const portSeqRef = React.useRef(0);
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadApps = React.useCallback(
    async (hid: string, opts: { silent?: boolean } = {}) => {
      if (!hid) return;
      const seq = ++seqRef.current;
      setAppsLoading(true);
      if (!opts.silent) setAppsError(null);
      try {
        const res = await apphostApi<AppsResponse>(`/apps?hostId=${encodeURIComponent(hid)}`);
        if (seq !== seqRef.current || !mountedRef.current) return;
        setApps(res.apps || []);
        setAppsError(null);
        setLastRefreshed(new Date());
      } catch (err) {
        if (seq !== seqRef.current || !mountedRef.current) return;
        setAppsError(errMsg(err));
        if (!opts.silent) setApps([]);
      } finally {
        if (seq === seqRef.current && mountedRef.current) setAppsLoading(false);
      }
    },
    [],
  );

  const loadRuntimes = React.useCallback(async (hid: string, opts: { silent?: boolean } = {}) => {
    if (!hid) return;
    setRuntimesLoading(true);
    try {
      const res = await apphostApi<Runtimes>(`/runtimes?hostId=${encodeURIComponent(hid)}`);
      if (!mountedRef.current) return;
      setRuntimes(res);
    } catch {
      if (!opts.silent && mountedRef.current) setRuntimes(null);
    } finally {
      if (mountedRef.current) setRuntimesLoading(false);
    }
  }, []);

  const loadPorts = React.useCallback(async (hid: string) => {
    if (!hid) return;
    const seq = ++portSeqRef.current;
    setPortsLoading(true);
    setPortsError(null);
    try {
      const res = await apphostApi<PortsResponse>(`/ports?hostId=${encodeURIComponent(hid)}`);
      if (seq !== portSeqRef.current || !mountedRef.current) return;
      setPorts(res.ports || []);
      setPortsCheckedAt(res.checkedAt || "");
    } catch (err) {
      if (seq !== portSeqRef.current || !mountedRef.current) return;
      setPortsError(errMsg(err));
    } finally {
      if (seq === portSeqRef.current && mountedRef.current) setPortsLoading(false);
    }
  }, []);

  // 切换主机：重置并加载
  React.useEffect(() => {
    if (!activeHostId) return;
    setRuntimes(null);
    setApps([]);
    setAppsError(null);
    setLastRefreshed(null);
    setPorts([]);
    setPortsError(null);
    setPortsCheckedAt("");
    // 保留用户记忆的 Tab（useUiPref），切换主机不再强制回到 apps
    void loadRuntimes(activeHostId);
    void loadApps(activeHostId);
  }, [activeHostId, loadRuntimes, loadApps]);

  // 切到端口 Tab 或刷新时加载端口
  React.useEffect(() => {
    if (tab === "ports" && activeHostId) void loadPorts(activeHostId);
  }, [tab, activeHostId, loadPorts]);

  const handleRefresh = () => {
    if (!activeHostId) return;
    void loadRuntimes(activeHostId, { silent: true });
    void loadApps(activeHostId);
    if (tab === "ports") void loadPorts(activeHostId);
  };

  const loadingInitial = (runtimesLoading || appsLoading) && apps.length === 0 && !appsError && !lastRefreshed;

  /* ---------------- 应用操作 ---------------- */
  const [busyMap, setBusyMap] = React.useState<Record<string, string | null>>({});
  const [toggleMap, setToggleMap] = React.useState<Record<string, boolean>>({});

  const replaceApp = React.useCallback((next: AppInfo) => {
    setApps((prev) => {
      const exists = prev.some((a) => a.name === next.name);
      if (!exists) return [...prev, next].sort((a, b) => a.name.localeCompare(b.name));
      return prev.map((a) => (a.name === next.name ? { ...a, ...next } : a));
    });
  }, []);

  const handleAction = React.useCallback(
    async (app: AppInfo, action: "start" | "stop" | "restart") => {
      if (!activeHostId || busyMap[app.name]) return;
      setBusyMap((m) => ({ ...m, [app.name]: action }));
      try {
        const res = await apphostApi<ActionResult>("/apps/action", {
          method: "POST",
          body: JSON.stringify({ hostId: activeHostId, name: app.name, action }),
        });
        if (!mountedRef.current) return;
        if (res.app) replaceApp(res.app);
        notify(`应用「${app.name}」${ACTION_LABEL[action]}成功`, "success");
        window.setTimeout(() => {
          if (mountedRef.current) void loadApps(activeHostId, { silent: true });
        }, 500);
      } catch (err) {
        if (!mountedRef.current) return;
        const e = err as AppApiError;
        notify(`应用「${app.name}」${ACTION_LABEL[action]}失败：${errMsg(err)}`, "error");
        void loadApps(activeHostId, { silent: true });
      } finally {
        if (mountedRef.current) setBusyMap((m) => ({ ...m, [app.name]: null }));
      }
    },
    [activeHostId, busyMap, notify, replaceApp, loadApps],
  );

  const handleToggleEnabled = React.useCallback(
    async (app: AppInfo, enabled: boolean) => {
      if (!activeHostId || toggleMap[app.name] || busyMap[app.name]) return;
      setToggleMap((m) => ({ ...m, [app.name]: true }));
      const action = enabled ? "enable" : "disable";
      try {
        const res = await apphostApi<ActionResult>("/apps/action", {
          method: "POST",
          body: JSON.stringify({ hostId: activeHostId, name: app.name, action }),
        });
        if (!mountedRef.current) return;
        if (res.app) replaceApp(res.app);
        notify(`应用「${app.name}」${ACTION_LABEL[action]}成功`, "success");
      } catch (err) {
        if (!mountedRef.current) return;
        notify(`应用「${app.name}」${ACTION_LABEL[action]}失败：${errMsg(err)}`, "error");
        void loadApps(activeHostId, { silent: true });
      } finally {
        if (mountedRef.current) setToggleMap((m) => ({ ...m, [app.name]: false }));
      }
    },
    [activeHostId, toggleMap, busyMap, notify, replaceApp, loadApps],
  );

  /* ---------------- 对话框 ---------------- */
  const [createOpen, setCreateOpen] = React.useState(false);
  const [editApp, setEditApp] = React.useState<AppInfo | null>(null);
  const [logsApp, setLogsApp] = React.useState<AppInfo | null>(null);
  const [deleteApp, setDeleteApp] = React.useState<AppInfo | null>(null);

  const canCreate = Boolean(activeHostId) && Boolean(runtimes) && runtimes?.systemd?.installed !== false;

  const handleSaved = (app: AppInfo, mode: "create" | "edit") => {
    replaceApp(app);
    setCreateOpen(false);
    setEditApp(null);
    if (activeHostId) void loadApps(activeHostId, { silent: true });
  };

  const handleDeleted = (name: string) => {
    setApps((prev) => prev.filter((a) => a.name !== name));
    setDeleteApp(null);
    if (activeHostId) {
      void loadApps(activeHostId, { silent: true });
      if (tab === "ports") void loadPorts(activeHostId);
    }
  };

  const openLogsForApp = (name: string) => {
    const found = apps.find((a) => a.name === name);
    if (found) {
      setLogsApp(found);
    } else {
      setTab("apps");
    }
  };

  const runningCount = apps.filter((a) => statusTone(a.status) === "running").length;
  const failedCount = apps.filter((a) => statusTone(a.status) === "failed").length;

  return (
    <TooltipProvider delayDuration={200}>
      <div
        data-testid="apps-root"
        className="glass-panel relative flex h-full min-h-0 flex-col overflow-hidden rounded-2xl"
      >
        <div className="pointer-events-none absolute inset-x-12 top-0 h-px bg-gradient-to-r from-transparent via-sky-400/80 to-transparent" />

        {/* 顶部 header */}
        <div className="flex shrink-0 flex-col gap-3 border-b border-white/[0.07] px-4 py-4 sm:px-5 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="relative flex size-10 shrink-0 items-center justify-center rounded-xl text-sky-300"
              style={{
                background: "linear-gradient(145deg, rgba(56,189,248,0.26), rgba(167,139,250,0.10))",
                boxShadow: "inset 0 0 0 1px rgba(56,189,248,0.30), 0 8px 24px -12px rgba(56,189,248,0.75)",
              }}
            >
              <Boxes className="size-5" strokeWidth={1.9} />
              <span className="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full bg-sky-400 ring-2 ring-[#0a1020]" />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-[17px] font-semibold tracking-tight text-slate-50">应用管理</h1>
                <span className="mono rounded-md border border-sky-400/25 bg-sky-400/[0.08] px-1.5 py-px text-[10px] font-medium text-sky-200">
                  native plugin
                </span>
                {apps.length > 0 ? (
                  <span className="mono rounded-full border border-white/[0.08] bg-white/[0.04] px-2 py-px text-[10px] text-slate-400" data-testid="apps-summary">
                    {runningCount}/{apps.length} 运行中{failedCount > 0 ? ` · ${failedCount} 失败` : ""}
                  </span>
                ) : null}
              </div>
              <p className="mt-0.5 truncate text-xs text-slate-400" title="在远程主机上托管 Node / Java / Go / Python 应用（systemd），启停、日志、环境变量、端口一站管理">
                在远程主机上托管 Node / Java / Go / Python 应用（systemd），启停、日志、环境变量、端口一站管理
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <HostCombobox hosts={hosts} value={activeHostId} onChange={setActiveHostId} loading={hostsLoading} />
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-10 shrink-0"
              data-testid="btn-apps-refresh"
              disabled={!activeHostId || appsLoading}
              onClick={handleRefresh}
              title="刷新运行时、应用与端口"
              aria-label="刷新应用列表"
            >
              <RefreshCw className={cn("size-3.5", appsLoading && "animate-spin")} />
              <span className="hidden sm:inline">刷新</span>
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-10 shrink-0"
              data-testid="btn-app-create"
              disabled={!canCreate}
              onClick={() => setCreateOpen(true)}
              title={!runtimes && activeHostId ? "正在探测目标主机运行时…" : "新建应用"}
            >
              <Plus className="size-3.5" />
              新建应用
            </Button>
          </div>
        </div>

        {/* 运行时状态条 + 二级 Tabs */}
        {activeHostId && runtimes ? (
          <div className="flex shrink-0 flex-col gap-2 border-b border-white/[0.06] bg-[#070d1c]/40 px-4 py-2.5 sm:px-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <RuntimeChips runtimes={runtimes} />
              <span className="mono hidden text-[10.5px] text-slate-500 md:inline" data-testid="apps-last-refreshed" title="最近刷新时间">
                {lastRefreshed ? `最近刷新 ${formatClock(lastRefreshed)}` : "尚未刷新"}
              </span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="glass-subtle inline-flex items-center gap-1 rounded-xl p-1" role="tablist" aria-label="应用管理分区" data-testid="apps-tabs">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "apps"}
                  data-testid="apps-tab-apps"
                  data-active={tab === "apps" ? "true" : "false"}
                  onClick={() => setTab("apps")}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-all",
                    tab === "apps"
                      ? "bg-gradient-to-r from-sky-400/20 to-violet-400/15 text-sky-100 shadow-[inset_0_0_0_1px_rgba(56,189,248,0.35),0_0_20px_-8px_rgba(56,189,248,0.7)]"
                      : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200",
                  )}
                >
                  <Boxes className={cn("size-3.5", tab === "apps" && "text-sky-300")} />
                  应用
                  <span className="mono rounded-full bg-white/[0.07] px-1.5 py-px text-[10px] text-slate-300">{apps.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "ports"}
                  data-testid="apps-tab-ports"
                  data-active={tab === "ports" ? "true" : "false"}
                  onClick={() => setTab("ports")}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-all",
                    tab === "ports"
                      ? "bg-gradient-to-r from-violet-400/20 to-sky-400/15 text-violet-100 shadow-[inset_0_0_0_1px_rgba(167,139,250,0.35),0_0_20px_-8px_rgba(167,139,250,0.7)]"
                      : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200",
                  )}
                >
                  <Network className={cn("size-3.5", tab === "ports" && "text-violet-300")} />
                  端口与进程
                  {ports.length > 0 ? (
                    <span className="mono rounded-full bg-white/[0.07] px-1.5 py-px text-[10px] text-slate-300">{ports.length}</span>
                  ) : null}
                </button>
              </div>
              <span className="mono hidden truncate text-[10.5px] text-slate-500 sm:inline">
                {tab === "apps" ? "/etc/systemd/system/nebula-app-*.service" : "ss -ltnp · 端口占用检测"}
              </span>
            </div>
          </div>
        ) : null}

        {/* 主体（内部滚动） */}
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
          {hostsLoading && hosts.length === 0 ? (
            <div className="flex h-full min-h-[260px] items-center justify-center gap-2 text-sm text-slate-400">
              <Loader2 className="size-4 animate-spin text-sky-300" />
              正在加载主机列表…
            </div>
          ) : hosts.length === 0 ? (
            <div className="glass-subtle flex min-h-[260px] flex-col items-center justify-center gap-2 rounded-2xl text-center" data-testid="apps-no-hosts">
              <Server className="size-8 text-slate-600" />
              <div className="text-sm font-medium text-slate-200">还没有可管理的主机</div>
              <div className="max-w-sm text-xs text-slate-500">请先在「主机」页面添加一台 SSH 主机，再回到这里托管应用。</div>
            </div>
          ) : !activeHostId ? (
            <div className="glass-subtle flex min-h-[260px] flex-col items-center justify-center gap-2 rounded-2xl text-center">
              <Boxes className="size-8 text-slate-600" />
              <div className="text-sm font-medium text-slate-200">请选择目标主机</div>
              <div className="text-xs text-slate-500">在右上角选择要托管应用的主机。</div>
            </div>
          ) : loadingInitial ? (
            <div className="glass-subtle flex min-h-[280px] flex-col items-center justify-center gap-3 rounded-2xl text-slate-400" data-testid="apps-loading">
              <div className="relative flex size-12 items-center justify-center">
                <span className="absolute inset-0 animate-ping rounded-full bg-sky-400/15" />
                <Loader2 className="size-6 animate-spin text-sky-300" />
              </div>
              <span className="text-sm">正在连接 {activeHostName || "目标主机"} 并检测运行时与托管的 systemd 应用…</span>
            </div>
          ) : appsError && apps.length === 0 ? (
            <div className="glass-subtle flex min-h-[280px] flex-col items-center justify-center gap-3 rounded-2xl px-4 text-center" data-testid="apps-error">
              <span className="flex size-12 items-center justify-center rounded-2xl bg-rose-500/15 text-rose-300 ring-1 ring-inset ring-rose-400/30">
                <AlertTriangle className="size-6" />
              </span>
              <div className="text-sm font-medium text-rose-100">无法加载应用列表</div>
              <div className="max-w-md break-all text-xs text-rose-200/80">{appsError}</div>
              <Button type="button" size="sm" variant="secondary" onClick={handleRefresh}>
                <RefreshCw className="size-3.5" />
                重试
              </Button>
            </div>
          ) : tab === "ports" ? (
            <PortsTab
              ports={ports}
              loading={portsLoading}
              error={portsError}
              checkedAt={portsCheckedAt}
              onRefresh={() => void loadPorts(activeHostId)}
              onOpenApp={openLogsForApp}
            />
          ) : (
            <div className="space-y-3" data-testid="apps-tab-apps-panel">
              {appsError ? (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-400/30 bg-amber-400/[0.07] px-3 py-2 text-[11px] text-amber-200">
                  <span className="break-all">刷新失败：{appsError}（显示上次结果）</span>
                  <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-[11px]" onClick={() => void loadApps(activeHostId)}>
                    重试
                  </Button>
                </div>
              ) : null}

              {apps.length === 0 ? (
                <div data-testid="apps-empty">
                  <EmptyState
                    icon={<Boxes className="size-8" />}
                    title="该主机尚无托管应用"
                    description="创建一个 Node / Java / Go / Python 应用，自动生成 systemd unit 与环境文件，支持启停、日志、环境变量与端口管理。"
                    action={
                      <Button type="button" size="sm" data-testid="btn-app-create-empty" disabled={!canCreate} onClick={() => setCreateOpen(true)}>
                        <Plus className="size-3.5" />
                        新建第一个应用
                      </Button>
                    }
                    className="glass-subtle rounded-2xl"
                  >
                    <div className="mt-5 grid w-full max-w-xl grid-cols-2 gap-2 text-left sm:grid-cols-4">
                      {["node", "python", "go", "custom"].map((rt) => {
                        const m = runtimeMeta(rt);
                        return (
                          <div key={rt} className="flex items-center gap-2 rounded-xl border border-white/[0.06] bg-white/[0.02] px-2.5 py-2">
                            <span className={cn("size-2 rounded-full", m.dotClass)} />
                            <span className="truncate text-[11px] text-slate-400">{m.label}</span>
                          </div>
                        );
                      })}
                    </div>
                  </EmptyState>
                </div>
              ) : (
                <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3" data-testid="apps-grid">
                  {apps.map((app) => (
                    <AppCard
                      key={app.name}
                      app={app}
                      busyAction={busyMap[app.name] || null}
                      togglingEnabled={Boolean(toggleMap[app.name])}
                      onAction={(action) => void handleAction(app, action)}
                      onToggleEnabled={(enabled) => void handleToggleEnabled(app, enabled)}
                      onLogs={() => setLogsApp(app)}
                      onEdit={() => {
                        setLogsApp(null);
                        setEditApp(app);
                      }}
                      onDelete={() => setDeleteApp(app)}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 底部状态条 */}
        {activeHostId && runtimes ? (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] px-4 py-2 text-[10.5px] text-slate-500 sm:px-5">
            <span className="truncate">
              {activeHostName || "主机"} · {apps.length} 个应用 · 运行时 {runtimesLoading ? "探测中…" : "已探测"}
            </span>
            <span className="mono hidden truncate sm:inline">元数据 &lt;DataDir&gt;/apps-manager.json · systemd unit 前缀 nebula-app-</span>
          </div>
        ) : null}

        {/* 新建 / 编辑对话框 */}
        <AppDialog
          open={createOpen || Boolean(editApp)}
          onOpenChange={(v) => {
            if (!v) {
              setCreateOpen(false);
              setEditApp(null);
            }
          }}
          hostId={activeHostId}
          hostName={activeHostName}
          app={editApp}
          runtimes={runtimes}
          onSaved={handleSaved}
          onNotify={notify}
        />

        {/* 日志 / 详情对话框 */}
        <AppLogsDialog
          open={Boolean(logsApp)}
          onOpenChange={(v) => {
            if (!v) setLogsApp(null);
          }}
          hostId={activeHostId}
          app={logsApp}
          onNotify={notify}
          onChanged={() => {
            if (activeHostId) void loadApps(activeHostId, { silent: true });
          }}
        />

        {/* 删除确认对话框 */}
        <AppDeleteDialog
          open={Boolean(deleteApp)}
          onOpenChange={(v) => {
            if (!v) setDeleteApp(null);
          }}
          hostId={activeHostId}
          app={deleteApp}
          onDeleted={handleDeleted}
          onNotify={notify}
        />
      </div>
    </TooltipProvider>
  );
}

export default AppManagerPanel;
