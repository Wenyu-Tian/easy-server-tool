"use client";

import * as React from "react";
import { useUiPref } from "@/lib/ui-prefs";
import {
  AlertTriangle,
  CalendarClock,
  Check,
  ChevronDown,
  Clock,
  FileClock,
  Play,
  Plus,
  RefreshCw,
  ScrollText,
  Search,
  Server,
  Timer,
  Trash2,
  User,
  Pencil,
} from "lucide-react";
import { toast } from "sonner";
import type { HostPublic } from "@/lib/types";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  cronApi,
  errMsg,
  formatClock,
  relativeTime,
  type CronApiError,
  type CronManagerPanelProps,
  type CronService,
  type EtcCronDFile,
  type CrontabEntry,
  type RunNowResult,
  type TaskInfo,
  type TasksResponse,
} from "./types";
import { CronTaskDialog } from "./CronTaskDialog";
import { CronDeleteDialog, CronLogsDialog, CronRunDialog } from "./CronResultDialogs";

export type { CronManagerPanelProps };

interface HostsResponse {
  hosts: HostPublic[];
}

type TabKey = "tasks" | "system";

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
    <div ref={rootRef} className="relative w-full sm:w-[300px]" data-testid="cron-host-select-wrap">
      <button
        type="button"
        data-testid="cron-host-select"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="选择目标主机"
        title="选择要管理计划任务的目标主机"
        onClick={() => {
          setOpen((o) => !o);
          setQuery("");
          window.setTimeout(() => inputRef.current?.focus(), 0);
        }}
        disabled={loading || hosts.length === 0}
        className={cn(
          "flex h-10 w-full items-center gap-2.5 rounded-xl border bg-[#0b1224]/85 px-3 text-left text-sm transition-all",
          open ? "border-amber-400/60 shadow-[0_0_0_3px_rgba(245,158,11,0.12)]" : "border-white/[0.09] hover:border-white/[0.2]",
          (loading || hosts.length === 0) && "cursor-not-allowed opacity-55",
        )}
      >
        {selected ? (
          <>
            <span className="relative flex size-7 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: `${selected.color}22`, color: selected.color }}>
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
          className="glass-strong absolute left-0 top-[calc(100%+6px)] z-50 w-full min-w-[260px] overflow-hidden rounded-xl shadow-2xl animate-fade-in"
          role="listbox"
          data-testid="cron-host-options"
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
          <div className="scrollbar-thin max-h-[260px] overflow-y-auto p-1.5">
            {filtered.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs text-slate-500">没有匹配的主机</div>
            ) : (
              filtered.map((h) => (
                <button
                  key={h.id}
                  type="button"
                  role="option"
                  aria-selected={h.id === value}
                  data-testid={`cron-host-option-${h.id}`}
                  onClick={() => {
                    onChange(h.id);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors",
                    h.id === value ? "bg-amber-400/[0.12]" : "hover:bg-white/[0.07]",
                  )}
                >
                  <span className="relative flex size-7 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: `${h.color}22`, color: h.color }}>
                    <Server className="size-3.5" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-slate-100">{h.name}</span>
                    <span className="mono block truncate text-[11px] text-slate-500">
                      {h.username}@{h.host}:{h.port}
                    </span>
                  </span>
                  {h.id === value ? <Check className="size-4 shrink-0 text-amber-300" /> : null}
                </button>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------ 小部件 ------------------------------ */

function StatusBadge({ task }: { task: TaskInfo }) {
  const st = task.status;
  const cls =
    st === "active"
      ? "border-emerald-400/35 bg-emerald-400/10 text-emerald-300"
      : st === "failed"
        ? "border-rose-400/40 bg-rose-500/12 text-rose-300"
        : "border-slate-500/40 bg-slate-500/10 text-slate-400";
  const label = st === "active" ? "运行中" : st === "failed" ? "失败" : "未运行";
  return (
    <span
      data-testid={`badge-cron-status-${task.name}`}
      className={cn("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium", cls)}
    >
      <span className={cn("size-1.5 rounded-full", st === "active" ? "bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.9)]" : st === "failed" ? "bg-rose-400" : "bg-slate-400")} />
      {label}
    </span>
  );
}

function LastRunLabel({ task }: { task: TaskInfo }) {
  const lr = task.lastRun;
  if (!lr) {
    return <span className="text-[11px] text-slate-500" data-testid={`last-run-${task.name}`}>无</span>;
  }
  const ok = lr.result === "success" || (lr.result === "" && (lr.exitCode ?? 0) === 0);
  return (
    <span
      data-testid={`last-run-${task.name}`}
      title={`${formatClock(lr.ts)}${lr.exitCode !== undefined ? ` · 退出码 ${lr.exitCode}` : ""}${lr.result ? ` · ${lr.result}` : ""}`}
      className={cn(
        "inline-flex items-center gap-1.5 text-[11px] font-medium",
        ok ? "text-emerald-300" : "text-rose-300",
      )}
    >
      <span className={cn("size-1.5 rounded-full", ok ? "bg-emerald-400" : "bg-rose-400")} />
      {ok ? "成功" : lr.result === "timeout" ? "超时" : "失败"}
      {!ok && lr.exitCode !== undefined ? <span className="mono text-[10px] opacity-80">exit {lr.exitCode}</span> : null}
      <span className="font-normal text-slate-500">· {relativeTime(lr.ts)}</span>
    </span>
  );
}

function scheduleRaw(task: TaskInfo): string {
  if (task.schedule.cron) return task.schedule.cron;
  return task.schedule.onCalendar;
}

/* ------------------------------ 任务卡片 ------------------------------ */

function TaskCard({
  task,
  hostId,
  runningNow,
  toggling,
  onToggle,
  onRunNow,
  onEdit,
  onLogs,
  onDelete,
}: {
  task: TaskInfo;
  hostId: string;
  runningNow: boolean;
  toggling: boolean;
  onToggle: (task: TaskInfo, enabled: boolean) => void;
  onRunNow: (task: TaskInfo) => void;
  onEdit: (task: TaskInfo) => void;
  onLogs: (task: TaskInfo) => void;
  onDelete: (task: TaskInfo) => void;
}) {
  const nextRel = task.nextRun ? relativeTime(task.nextRun) : "";
  return (
    <div
      data-testid={`cron-task-card-${task.name}`}
      className={cn(
        "group relative overflow-hidden rounded-2xl border bg-[#080e1d]/80 transition-all duration-200",
        task.status === "active"
          ? "border-amber-400/[0.18] hover:border-amber-400/40 hover:shadow-[0_0_30px_-12px_rgba(245,158,11,0.5)]"
          : task.status === "failed"
            ? "border-rose-400/25 hover:border-rose-400/45"
            : "border-white/[0.08] hover:border-cyan-400/30",
      )}
    >
      <div
        className={cn(
          "pointer-events-none absolute inset-x-0 top-0 h-px",
          task.status === "active"
            ? "bg-gradient-to-r from-transparent via-amber-400/70 to-transparent"
            : task.status === "failed"
              ? "bg-gradient-to-r from-transparent via-rose-400/70 to-transparent"
              : "bg-gradient-to-r from-transparent via-slate-500/40 to-transparent",
        )}
      />
      <div className="p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="truncate text-[15px] font-semibold text-slate-100" data-testid={`cron-task-title-${task.name}`}>
                {task.displayName || task.name}
              </h3>
              {task.displayName && task.displayName !== task.name ? (
                <span className="mono rounded-md bg-white/[0.04] px-1.5 py-0.5 text-[10.5px] text-slate-400">{task.name}</span>
              ) : null}
              <StatusBadge task={task} />
              {task.serviceState === "failed" ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-rose-400/30 bg-rose-500/10 px-2 py-0.5 text-[10px] font-medium text-rose-300">
                  <AlertTriangle className="size-3" />
                  上次服务失败
                </span>
              ) : null}
            </div>
            {task.description ? (
              <p className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-slate-400">{task.description}</p>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span className="text-[11px] text-slate-500">{task.enabled ? "已启用" : "已禁用"}</span>
            <Switch
              data-testid={`switch-cron-enabled-${task.name}`}
              checked={task.enabled}
              disabled={toggling}
              onCheckedChange={(v) => onToggle(task, v)}
              aria-label={`${task.enabled ? "禁用" : "启用"}任务 ${task.name}`}
            />
          </div>
        </div>

        {/* 调度信息 */}
        <div className="mt-3.5 flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400/25 bg-amber-400/[0.08] px-2.5 py-1 text-[12px] font-medium text-amber-200" data-testid={`cron-task-schedule-${task.name}`}>
            <Clock className="size-3.5" />
            {task.schedule.human || task.schedule.onCalendar || "自定义调度"}
          </span>
          <span
            className="mono rounded-lg border border-cyan-400/20 bg-cyan-400/[0.06] px-2 py-1 text-[11px] text-cyan-200/90"
            data-testid={`cron-task-expr-${task.name}`}
            title={task.schedule.cron ? `Cron: ${task.schedule.cron} → OnCalendar: ${task.schedule.onCalendar}` : `OnCalendar: ${task.schedule.onCalendar}`}
          >
            {task.schedule.cron ? `cron: ${task.schedule.cron}` : `OnCalendar: ${task.schedule.onCalendar}`}
          </span>
          {task.schedule.cron && task.schedule.onCalendar ? (
            <span className="mono hidden text-[10.5px] text-slate-500 sm:inline" title="转换后的 systemd OnCalendar 表达式">
              → {task.schedule.onCalendar}
            </span>
          ) : null}
        </div>

        {/* 命令 */}
        <div className="mt-3 overflow-hidden rounded-xl border border-white/[0.07] bg-[#050912]/90">
          <div className="flex items-center gap-2 px-3 py-2">
            <span className="shrink-0 font-mono text-[10.5px] text-cyan-400/70">$</span>
            <code
              data-testid={`cron-task-command-${task.name}`}
              title={task.command}
              className="mono block min-w-0 flex-1 truncate text-[12px] text-slate-200"
            >
              {task.command}
            </code>
          </div>
        </div>

        {/* 元信息 */}
        <div className="mt-3 grid gap-2 text-[11.5px] text-slate-400 sm:grid-cols-3">
          <div className="flex items-center gap-1.5">
            <User className="size-3.5 shrink-0 text-slate-500" />
            <span className="text-slate-500">用户</span>
            <span className="mono text-slate-200" data-testid={`cron-task-user-${task.name}`}>{task.user}</span>
          </div>
          <div className="flex min-w-0 items-center gap-1.5">
            <Timer className="size-3.5 shrink-0 text-slate-500" />
            <span className="shrink-0 text-slate-500">下次运行</span>
            {task.nextRun && task.status === "active" ? (
              <span
                className="truncate font-medium text-cyan-200"
                title={`${formatClock(task.nextRun)} (${task.nextRun})`}
                data-testid={`cron-task-next-${task.name}`}
              >
                {nextRel || formatClock(task.nextRun)}
              </span>
            ) : (
              <span className="text-slate-500" data-testid={`cron-task-next-${task.name}`}>—</span>
            )}
          </div>
          <div className="flex min-w-0 items-center gap-1.5">
            <FileClock className="size-3.5 shrink-0 text-slate-500" />
            <span className="shrink-0 text-slate-500">上次运行</span>
            <LastRunLabel task={task} />
          </div>
        </div>

        {/* 操作 */}
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-white/[0.06] pt-3.5">
          <Button
            type="button"
            size="sm"
            variant="default"
            className="h-8 px-3 text-[12px]"
            disabled={runningNow}
            onClick={() => onRunNow(task)}
            data-testid={`btn-cron-run-${task.name}`}
            aria-label={`立即执行 ${task.name}`}
          >
            {runningNow ? (
              <>
                <RefreshCw className="size-3.5 animate-spin" />
                执行中…
              </>
            ) : (
              <>
                <Play className="size-3.5" />
                立即执行
              </>
            )}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-8 px-3 text-[12px]"
            onClick={() => onEdit(task)}
            data-testid={`btn-cron-edit-${task.name}`}
            aria-label={`编辑任务 ${task.name}`}
          >
            <Pencil className="size-3.5" />
            编辑
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-8 px-3 text-[12px] text-cyan-200 hover:bg-cyan-400/10 hover:text-cyan-100"
            onClick={() => onLogs(task)}
            data-testid={`btn-cron-logs-${task.name}`}
            aria-label={`查看日志 ${task.name}`}
          >
            <ScrollText className="size-3.5" />
            日志
          </Button>
          <div className="flex-1" />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-8 px-2.5 text-[12px] text-rose-300 hover:bg-rose-500/10 hover:text-rose-200"
            onClick={() => onDelete(task)}
            data-testid={`btn-cron-delete-${task.name}`}
            aria-label={`删除任务 ${task.name}`}
          >
            <Trash2 className="size-3.5" />
            删除
          </Button>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------ 系统现有任务 ------------------------------ */

function CronLineRow({ line, showUser }: { line: { schedule: string; user?: string; command: string; raw: string }; showUser?: boolean }) {
  return (
    <div className="grid gap-1 border-b border-white/[0.04] px-3 py-2 last:border-b-0 sm:grid-cols-[minmax(0,150px)_minmax(0,1fr)] sm:gap-3" title={line.raw}>
      <div className="mono flex flex-wrap items-center gap-1.5 text-[11px] text-amber-200/90">
        <span className="truncate">{line.schedule}</span>
        {showUser && line.user ? (
          <span className="rounded bg-violet-400/10 px-1.5 py-0.5 text-[10px] text-violet-200 ring-1 ring-inset ring-violet-400/20">{line.user}</span>
        ) : null}
      </div>
      <div className="mono min-w-0 break-all text-[11.5px] leading-relaxed text-slate-300">{line.command}</div>
    </div>
  );
}

function SystemCronTab({
  rootCrontab,
  etcCronD,
  userCrontabs,
}: {
  rootCrontab: string[];
  etcCronD: EtcCronDFile[];
  userCrontabs: CrontabEntry[];
}) {
  const etcCount = etcCronD.reduce((n, f) => n + f.lines.length, 0);
  return (
    <div className="space-y-4" data-testid="cron-system-panel">
      <div className="flex flex-wrap items-start gap-2 rounded-xl border border-cyan-400/20 bg-cyan-400/[0.05] px-3.5 py-2.5 text-[12px] leading-relaxed text-cyan-100/85">
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-cyan-300" />
        <span>
          由 NEBULA 管理的任务在「任务列表」，系统原有任务只读展示（不会修改系统 crontab 与 /etc/cron.d）。
          所有新任务以 <span className="mono text-cyan-200">systemd timer</span> 方式运行并记录到 journald。
        </span>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        {/* /etc/cron.d */}
        <section className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#080e1d]/80" data-testid="cron-system-etc">
          <div className="flex items-center justify-between border-b border-white/[0.07] bg-white/[0.02] px-4 py-2.5">
            <div className="flex items-center gap-2 text-[12.5px] font-semibold text-slate-200">
              <span className="size-1.5 rounded-full bg-cyan-400" />
              /etc/cron.d
            </div>
            <span className="text-[11px] text-slate-500">{etcCronD.length} 个文件 · {etcCount} 条任务</span>
          </div>
          {etcCronD.length === 0 ? (
            <div className="px-4 py-8 text-center text-[12px] text-slate-500" data-testid="cron-system-etc-empty">/etc/cron.d 下没有可展示的系统任务</div>
          ) : (
            <div className="scrollbar-thin max-h-[52vh] space-y-3 overflow-y-auto p-3">
              {etcCronD.map((f) => (
                <div key={f.file} className="overflow-hidden rounded-xl border border-white/[0.07] bg-[#050912]/80" data-testid={`cron-system-etc-file-${f.file}`}>
                  <div className="flex items-center justify-between border-b border-white/[0.05] bg-white/[0.02] px-3 py-1.5">
                    <span className="mono flex items-center gap-1.5 text-[11.5px] text-cyan-200">
                      <FileClock className="size-3.5" />
                      /etc/cron.d/{f.file}
                    </span>
                    <span className="text-[10.5px] text-slate-500">{f.lines.length} 条</span>
                  </div>
                  {f.lines.length === 0 ? (
                    <div className="px-3 py-3 text-[11px] text-slate-500">该文件仅包含注释或环境变量，没有定时条目</div>
                  ) : (
                    <div>
                      {f.lines.map((l, i) => (
                        <CronLineRow key={i} line={l} showUser />
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* crontab */}
        <div className="space-y-4">
          <section className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#080e1d]/80" data-testid="cron-system-roottab">
            <div className="flex items-center justify-between border-b border-white/[0.07] bg-white/[0.02] px-4 py-2.5">
              <div className="flex items-center gap-2 text-[12.5px] font-semibold text-slate-200">
                <span className="size-1.5 rounded-full bg-amber-400" />
                root crontab
              </div>
              <span className="mono text-[10.5px] text-slate-500">crontab -l -u root</span>
            </div>
            {rootCrontab.length === 0 ? (
              <div className="px-4 py-8 text-center text-[12px] text-slate-500" data-testid="cron-system-roottab-empty">
                root 用户当前没有 crontab（no crontab for root）
              </div>
            ) : (
              <div className="scrollbar-thin max-h-[34vh] overflow-auto bg-[#050912]/80 px-3.5 py-3">
                {rootCrontab.map((line, i) => (
                  <div key={i} className={cn("mono whitespace-pre-wrap break-all text-[11.5px] leading-[1.7]", line.trim().startsWith("#") ? "text-slate-500" : "text-slate-200")}>
                    {line}
                  </div>
                ))}
              </div>
            )}
          </section>

          {userCrontabs.length > 0 ? (
            <section className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#080e1d]/80" data-testid="cron-system-usertabs">
              <div className="flex items-center justify-between border-b border-white/[0.07] bg-white/[0.02] px-4 py-2.5">
                <div className="flex items-center gap-2 text-[12.5px] font-semibold text-slate-200">
                  <span className="size-1.5 rounded-full bg-violet-400" />
                  其他用户 crontab
                </div>
                <span className="text-[11px] text-slate-500">{userCrontabs.length} 个用户</span>
              </div>
              <div className="scrollbar-thin max-h-[34vh] space-y-2 overflow-y-auto p-3">
                {userCrontabs.map((c) => (
                  <div key={c.user} className="overflow-hidden rounded-xl border border-white/[0.07] bg-[#050912]/80">
                    <div className="border-b border-white/[0.05] bg-white/[0.02] px-3 py-1.5 text-[11.5px] text-violet-200">
                      <span className="mono">{c.user}</span>
                      <span className="ml-2 text-[10.5px] text-slate-500">{c.lines.length} 条</span>
                    </div>
                    {c.lines.length === 0 ? (
                      <div className="px-3 py-3 text-[11px] text-slate-500">无定时条目</div>
                    ) : (
                      c.lines.map((l, i) => <CronLineRow key={i} line={l} />)
                    )}
                  </div>
                ))}
              </div>
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------ 主组件 ------------------------------ */

export function CronManagerPanel({ hosts: hostsProp, hostId, onNotify }: CronManagerPanelProps) {
  const notify = React.useCallback(
    (msg: string, type: "info" | "success" | "error" = "info") => {
      if (onNotify) onNotify(msg, type);
      else if (type === "success") toast.success(msg);
      else if (type === "error") toast.error(msg);
      else toast.info(msg);
    },
    [onNotify],
  );

  /* ------------------------------ 主机 ------------------------------ */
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

  /* ------------------------------ 数据 ------------------------------ */
  const [tabPref, setTabPref] = useUiPref<string>("panelTabs.cron-manager", "tasks");
  const tab: TabKey = ["tasks", "system"].includes(tabPref) ? (tabPref as TabKey) : "tasks";
  const setTab = React.useCallback((next: TabKey) => setTabPref(next), [setTabPref]);
  const [data, setData] = React.useState<TasksResponse | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [lastRefreshed, setLastRefreshed] = React.useState<Date | null>(null);
  const [clockTick, setClockTick] = React.useState(0);
  const seqRef = React.useRef(0);
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 每 15 秒重新渲染一次，让相对时间保持新鲜。
  React.useEffect(() => {
    const t = window.setInterval(() => setClockTick((n) => n + 1), 15000);
    return () => window.clearInterval(t);
  }, []);

  const loadTasks = React.useCallback(
    async (hid: string, opts: { silent?: boolean } = {}) => {
      if (!hid) return;
      const seq = ++seqRef.current;
      if (!opts.silent) setLoading(true);
      setError(null);
      try {
        const res = await cronApi<TasksResponse>(`/tasks?hostId=${encodeURIComponent(hid)}`);
        if (seq !== seqRef.current || !mountedRef.current) return;
        setData(res);
        setLastRefreshed(new Date());
      } catch (err) {
        if (seq !== seqRef.current || !mountedRef.current) return;
        setError(errMsg(err));
        if (!opts.silent) notify(`加载计划任务失败：${errMsg(err)}`, "error");
      } finally {
        if (seq === seqRef.current && mountedRef.current) setLoading(false);
      }
    },
    [notify],
  );

  React.useEffect(() => {
    if (!activeHostId) return;
    setData(null);
    setError(null);
    setLastRefreshed(null);
    void loadTasks(activeHostId);
  }, [activeHostId, loadTasks]);

  const tasks = data?.tasks || [];
  const enabledCount = tasks.filter((t) => t.enabled).length;
  const activeCount = tasks.filter((t) => t.status === "active").length;
  const failedCount = tasks.filter((t) => t.status === "failed" || t.serviceState === "failed").length;
  const cronService: CronService | null = data?.cronService || null;

  /* ------------------------------ 动作 ------------------------------ */
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editingTask, setEditingTask] = React.useState<TaskInfo | null>(null);

  const [togglingName, setTogglingName] = React.useState<string | null>(null);
  const [runningName, setRunningName] = React.useState<string | null>(null);
  const [runDialogOpen, setRunDialogOpen] = React.useState(false);
  const [runTaskName, setRunTaskName] = React.useState("");
  const [runResult, setRunResult] = React.useState<RunNowResult | null>(null);
  const [runError, setRunError] = React.useState<string | null>(null);
  const [runErrorDetails, setRunErrorDetails] = React.useState<string | null>(null);

  const [logsOpen, setLogsOpen] = React.useState(false);
  const [logsTaskName, setLogsTaskName] = React.useState("");

  const [deletingTask, setDeletingTask] = React.useState<TaskInfo | null>(null);
  const [deleteBusy, setDeleteBusy] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState<string | null>(null);
  const [deleteErrorDetails, setDeleteErrorDetails] = React.useState<string | null>(null);

  const openCreate = () => {
    setEditingTask(null);
    setDialogOpen(true);
  };
  const openEdit = (task: TaskInfo) => {
    setEditingTask(task);
    setDialogOpen(true);
  };

  const handleToggle = React.useCallback(
    async (task: TaskInfo, enabled: boolean) => {
      if (!activeHostId || togglingName) return;
      setTogglingName(task.name);
      try {
        await cronApi(`/tasks/action`, {
          method: "POST",
          body: JSON.stringify({ hostId: activeHostId, name: task.name, action: enabled ? "enable" : "disable" }),
        });
        notify(`任务 ${task.name} 已${enabled ? "启用" : "禁用"}`, "success");
        await loadTasks(activeHostId, { silent: true });
      } catch (err) {
        notify(`${enabled ? "启用" : "禁用"}任务失败：${errMsg(err)}`, "error");
      } finally {
        if (mountedRef.current) setTogglingName(null);
      }
    },
    [activeHostId, togglingName, notify, loadTasks],
  );

  const handleRunNow = React.useCallback(
    async (task: TaskInfo) => {
      if (!activeHostId || runningName) return;
      setRunTaskName(task.name);
      setRunResult(null);
      setRunError(null);
      setRunErrorDetails(null);
      setRunDialogOpen(true);
      setRunningName(task.name);
      try {
        const res = await cronApi<{ ok: boolean; run: RunNowResult }>(`/tasks/action`, {
          method: "POST",
          body: JSON.stringify({ hostId: activeHostId, name: task.name, action: "run-now" }),
        });
        if (!mountedRef.current) return;
        setRunResult(res.run);
        if (res.run.success) notify(`任务 ${task.name} 执行成功`, "success");
        else notify(`任务 ${task.name} 执行失败（退出码 ${res.run.exitCode}）`, "error");
        await loadTasks(activeHostId, { silent: true });
      } catch (err) {
        if (!mountedRef.current) return;
        const e = err as CronApiError;
        setRunError(errMsg(err));
        setRunErrorDetails(e?.details || null);
        notify(`立即执行失败：${errMsg(err)}`, "error");
      } finally {
        if (mountedRef.current) setRunningName(null);
      }
    },
    [activeHostId, runningName, notify, loadTasks],
  );

  const openLogs = (task: TaskInfo) => {
    setLogsTaskName(task.name);
    setLogsOpen(true);
  };

  const openDelete = (task: TaskInfo) => {
    setDeleteError(null);
    setDeleteErrorDetails(null);
    setDeletingTask(task);
  };

  const handleDelete = async () => {
    if (!activeHostId || !deletingTask || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    setDeleteErrorDetails(null);
    try {
      await cronApi(`/tasks?hostId=${encodeURIComponent(activeHostId)}&name=${encodeURIComponent(deletingTask.name)}`, { method: "DELETE" });
      notify(`任务 ${deletingTask.name} 已删除`, "success");
      const name = deletingTask.name;
      setDeletingTask(null);
      await loadTasks(activeHostId, { silent: true });
      if (logsTaskName === name) setLogsOpen(false);
    } catch (err) {
      const e = err as CronApiError;
      setDeleteError(errMsg(err));
      setDeleteErrorDetails(e?.details || null);
    } finally {
      if (mountedRef.current) setDeleteBusy(false);
    }
  };

  /* ------------------------------ 渲染 ------------------------------ */

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-3 sm:p-5" data-testid="cron-root">
      {/* 顶栏 */}
      <div className="glass-panel shrink-0 rounded-2xl border border-amber-400/[0.14] p-4 sm:p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-amber-400/25 to-orange-500/10 text-amber-300 ring-1 ring-inset ring-amber-400/35 shadow-[0_0_24px_-8px_rgba(245,158,11,0.8)]">
              <CalendarClock className="size-5" />
            </span>
            <div className="min-w-0">
              <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-slate-50">
                计划任务
                <span className="mono rounded-full border border-amber-400/25 bg-amber-400/10 px-2 py-0.5 text-[10px] font-medium text-amber-200">systemd timer</span>
              </h1>
              <p className="mt-0.5 text-[12px] leading-relaxed text-slate-400">
                在远程主机创建/编辑/启停定时任务（systemd timer），支持 Cron 表达式、立即执行与执行日志
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <HostCombobox hosts={hosts} value={activeHostId} onChange={setActiveHostId} loading={hostsLoading} />
            <Button
              type="button"
              variant="secondary"
              size="icon"
              className="size-10 rounded-xl"
              onClick={() => activeHostId && void loadTasks(activeHostId)}
              disabled={!activeHostId || loading}
              data-testid="btn-cron-refresh"
              aria-label="刷新任务列表"
              title="刷新"
            >
              <RefreshCw className={cn("size-4", loading && "animate-spin")} />
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              className="h-10 rounded-xl bg-gradient-to-r from-amber-400 to-orange-500 px-4 text-[#1a0f02] shadow-[0_0_24px_-8px_rgba(245,158,11,0.8),inset_0_1px_0_rgba(255,255,255,0.35)] hover:from-amber-300 hover:to-orange-400"
              onClick={openCreate}
              disabled={!activeHostId}
              data-testid="btn-cron-create"
              aria-label="新建计划任务"
            >
              <Plus className="size-4" />
              新建任务
            </Button>
          </div>
        </div>

        {/* 概览条 */}
        {activeHostId && data ? (
          <div className="mt-4 flex flex-wrap items-center gap-2" data-testid="cron-overview">
            <div className="flex items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.025] px-3 py-1.5 text-[11.5px]">
              <span className="text-slate-500">任务数</span>
              <span className="font-semibold text-slate-100" data-testid="cron-stat-total">{tasks.length}</span>
            </div>
            <div className="flex items-center gap-2 rounded-xl border border-emerald-400/20 bg-emerald-400/[0.06] px-3 py-1.5 text-[11.5px]">
              <span className="text-emerald-200/70">已启用</span>
              <span className="font-semibold text-emerald-300" data-testid="cron-stat-enabled">{enabledCount}</span>
            </div>
            <div className="flex items-center gap-2 rounded-xl border border-cyan-400/20 bg-cyan-400/[0.06] px-3 py-1.5 text-[11.5px]">
              <span className="text-cyan-200/70">运行中 timer</span>
              <span className="font-semibold text-cyan-200" data-testid="cron-stat-active">{activeCount}</span>
            </div>
            {failedCount > 0 ? (
              <div className="flex items-center gap-2 rounded-xl border border-rose-400/25 bg-rose-500/[0.08] px-3 py-1.5 text-[11.5px]">
                <span className="text-rose-200/70">异常</span>
                <span className="font-semibold text-rose-300" data-testid="cron-stat-failed">{failedCount}</span>
              </div>
            ) : null}
            <div className="flex items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.025] px-3 py-1.5 text-[11.5px]">
              <span className="text-slate-500">cron 服务</span>
              {cronService ? (
                <span
                  data-testid="cron-service-badge"
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium",
                    cronService.active
                      ? "bg-emerald-400/15 text-emerald-300 ring-1 ring-inset ring-emerald-400/30"
                      : "bg-slate-500/15 text-slate-400 ring-1 ring-inset ring-slate-500/30",
                  )}
                >
                  <span className={cn("size-1.5 rounded-full", cronService.active ? "bg-emerald-400" : "bg-slate-400")} />
                  {cronService.active ? "active" : cronService.activeState || "inactive"}
                  {cronService.enabled ? " · enabled" : " · disabled"}
                </span>
              ) : (
                <span className="text-slate-500">—</span>
              )}
            </div>
            {data.systemdTimers > 0 ? (
              <div className="hidden items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.025] px-3 py-1.5 text-[11.5px] sm:flex">
                <span className="text-slate-500">系统 timers</span>
                <span className="mono font-semibold text-slate-300">{data.systemdTimers}</span>
              </div>
            ) : null}
            <div className="ml-auto hidden text-[10.5px] text-slate-500 md:block">
              {lastRefreshed ? `更新于 ${lastRefreshed.toLocaleTimeString()}` : ""}
            </div>
          </div>
        ) : null}
      </div>

      {/* 无主机提示 */}
      {!activeHostId ? (
        <div className="glass-panel flex flex-1 min-h-[280px] flex-col items-center justify-center gap-3 rounded-2xl border border-white/[0.07] text-center" data-testid="cron-no-host">
          {hostsLoading ? (
            <>
              <span className="size-6 animate-spin rounded-full border-2 border-amber-300/30 border-t-amber-300" />
              <div className="text-sm text-slate-400">正在加载主机列表…</div>
            </>
          ) : (
            <>
              <span className="flex size-12 items-center justify-center rounded-2xl border border-amber-400/25 bg-amber-400/10 text-amber-300">
                <Server className="size-6" />
              </span>
              <div className="text-sm font-medium text-slate-200">暂无可用主机</div>
              <div className="max-w-sm text-xs leading-relaxed text-slate-500">请先在「主机管理」中添加并连接一台 SSH 主机，然后回到此面板管理计划任务。</div>
            </>
          )}
        </div>
      ) : (
        <>
          {/* Tabs */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
            <div className="inline-flex rounded-xl border border-white/[0.08] bg-[#080e1d]/80 p-1" role="tablist" aria-label="计划任务视图">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "tasks"}
                data-testid="cron-tab-tasks"
                onClick={() => setTab("tasks")}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-all",
                  tab === "tasks" ? "bg-amber-400/15 text-amber-200 ring-1 ring-inset ring-amber-400/35" : "text-slate-400 hover:text-slate-200",
                )}
              >
                <Timer className="size-3.5" />
                任务列表
                {data ? <span className="mono text-[10px] opacity-70">{tasks.length}</span> : null}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "system"}
                data-testid="cron-tab-system"
                onClick={() => setTab("system")}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-all",
                  tab === "system" ? "bg-cyan-400/15 text-cyan-200 ring-1 ring-inset ring-cyan-400/35" : "text-slate-400 hover:text-slate-200",
                )}
              >
                <ScrollText className="size-3.5" />
                系统现有任务
                <span className="rounded-full bg-white/[0.06] px-1.5 py-0.5 text-[9.5px] font-normal text-slate-400">只读</span>
              </button>
            </div>
            {activeHostName ? (
              <div className="mono hidden truncate text-[11px] text-slate-500 sm:block">
                目标主机 · {activeHost?.username}@{activeHost?.host}:{activeHost?.port}
              </div>
            ) : null}
          </div>

          {/* 加载 / 错误 */}
          {loading && !data ? (
            <div className="glass-panel flex flex-1 min-h-[240px] flex-col items-center justify-center gap-3 rounded-2xl border border-white/[0.07]" data-testid="cron-loading">
              <span className="size-6 animate-spin rounded-full border-2 border-amber-300/30 border-t-amber-300" />
              <div className="text-xs text-slate-400">正在读取远程主机计划任务（systemd timer 与系统 crontab）…</div>
            </div>
          ) : error && !data ? (
            <div className="glass-panel flex flex-1 min-h-[240px] flex-col items-center justify-center gap-3 rounded-2xl border border-rose-400/25 bg-rose-500/[0.04] p-6 text-center" data-testid="cron-error">
              <span className="flex size-12 items-center justify-center rounded-2xl border border-rose-400/30 bg-rose-500/10 text-rose-300">
                <AlertTriangle className="size-6" />
              </span>
              <div className="text-sm font-medium text-rose-100">加载计划任务失败</div>
              <div className="max-w-md text-xs leading-relaxed text-rose-200/80">{error}</div>
              <Button type="button" variant="secondary" size="sm" onClick={() => void loadTasks(activeHostId)} data-testid="btn-cron-retry">
                <RefreshCw className="size-3.5" />
                重试
              </Button>
            </div>
          ) : data ? (
            tab === "tasks" ? (
              <div className="min-h-0 flex-1" data-testid="cron-tasks-panel">
                {error ? (
                  <div className="mb-3 flex items-center gap-2 rounded-xl border border-amber-400/25 bg-amber-400/[0.06] px-3.5 py-2 text-[11.5px] text-amber-200" role="alert">
                    <AlertTriangle className="size-3.5 shrink-0" />
                    刷新失败：{error}
                  </div>
                ) : null}
                {tasks.length === 0 ? (
                  <div className="glass-panel flex min-h-[260px] flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-white/[0.12] px-6 py-10 text-center" data-testid="cron-empty">
                    <span className="flex size-14 items-center justify-center rounded-2xl border border-amber-400/25 bg-gradient-to-br from-amber-400/15 to-transparent text-amber-300">
                      <CalendarClock className="size-7" />
                    </span>
                    <div className="text-sm font-medium text-slate-100">还没有计划任务</div>
                    <div className="max-w-md text-xs leading-relaxed text-slate-400">
                      点击「新建任务」创建一个 systemd timer 定时任务，支持 Cron 表达式（如 <span className="mono text-amber-200">*/5 * * * *</span>）或高级 OnCalendar。
                    </div>
                    <Button type="button" variant="default" size="sm" className="mt-1" onClick={openCreate} data-testid="btn-cron-empty-create">
                      <Plus className="size-3.5" />
                      新建第一个任务
                    </Button>
                  </div>
                ) : (
                  <div className="grid gap-3.5 xl:grid-cols-2" data-testid="cron-task-list">
                    {tasks.map((task) => (
                      <TaskCard
                        key={task.name}
                        task={task}
                        hostId={activeHostId}
                        runningNow={runningName === task.name}
                        toggling={togglingName === task.name}
                        onToggle={handleToggle}
                        onRunNow={handleRunNow}
                        onEdit={openEdit}
                        onLogs={openLogs}
                        onDelete={openDelete}
                      />
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="min-h-0 flex-1">
                <SystemCronTab
                  rootCrontab={data.systemCron?.rootCrontab || []}
                  etcCronD={data.systemCron?.etcCronD || []}
                  userCrontabs={data.systemCron?.userCrontabs || []}
                />
              </div>
            )
          ) : null}
        </>
      )}

      {/* 新建 / 编辑对话框 */}
      <CronTaskDialog
        open={dialogOpen}
        onOpenChange={(v) => {
          setDialogOpen(v);
          if (!v) setEditingTask(null);
        }}
        hostId={activeHostId}
        hostName={activeHostName}
        task={editingTask}
        onSaved={(task, mode) => {
          notify(mode === "create" ? `任务 ${task?.name || ""} 已创建` : `任务 ${task?.name || ""} 已更新`, "success");
          if (activeHostId) void loadTasks(activeHostId, { silent: true });
        }}
      />

      {/* 立即执行结果对话框 */}
      <CronRunDialog
        open={runDialogOpen}
        onOpenChange={(v) => {
          if (!v) {
            setRunDialogOpen(false);
            setRunResult(null);
            setRunError(null);
            setRunErrorDetails(null);
          }
        }}
        taskName={runTaskName}
        running={runningName === runTaskName && runDialogOpen && runResult === null && runError === null}
        run={runResult}
        error={runError}
        errorDetails={runErrorDetails}
      />

      {/* 日志对话框 */}
      {logsOpen ? (
        <CronLogsDialog
          open={logsOpen}
          onOpenChange={setLogsOpen}
          hostId={activeHostId}
          taskName={logsTaskName}
          onRefreshed={() => activeHostId && void loadTasks(activeHostId, { silent: true })}
        />
      ) : null}

      {/* 删除确认对话框 */}
      <CronDeleteDialog
        open={Boolean(deletingTask)}
        onOpenChange={(v) => {
          if (!v && !deleteBusy) setDeletingTask(null);
        }}
        task={deletingTask}
        busy={deleteBusy}
        error={deleteError}
        errorDetails={deleteErrorDetails}
        onConfirm={() => void handleDelete()}
      />
    </div>
  );
}
