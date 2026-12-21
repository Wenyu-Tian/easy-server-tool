"use client";

import * as React from "react";
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, ScrollText, Terminal, Trash2, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  cronApi,
  errMsg,
  formatClock,
  type CronApiError,
  type JournalRun,
  type LogsResponse,
  type RunNowResult,
  type TaskInfo,
} from "./types";

/* ------------------------------ 立即执行结果 ------------------------------ */

export interface CronRunDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  taskName: string;
  running: boolean;
  run: RunNowResult | null;
  error: string | null;
  errorDetails?: string | null;
}

export function CronRunDialog({ open, onOpenChange, taskName, running, run, error, errorDetails }: CronRunDialogProps) {
  const success = run?.success === true;
  return (
    <Dialog open={open} onOpenChange={(v) => { if (!running) onOpenChange(v); }}>
      <DialogContent data-testid="cron-run-dialog" className="max-w-2xl gap-3 sm:max-w-2xl" onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <span
              className={cn(
                "flex size-8 items-center justify-center rounded-lg ring-1 ring-inset",
                running
                  ? "bg-cyan-400/15 text-cyan-300 ring-cyan-400/30"
                  : success
                    ? "bg-emerald-400/15 text-emerald-300 ring-emerald-400/30"
                    : "bg-rose-500/15 text-rose-300 ring-rose-400/30",
              )}
            >
              {running ? <Loader2 className="size-4 animate-spin" /> : success ? <CheckCircle2 className="size-4" /> : <XCircle className="size-4" />}
            </span>
            立即执行 · <span className="mono text-sm text-slate-300">{taskName}</span>
          </DialogTitle>
          <DialogDescription className="text-xs text-slate-400">
            {running ? "正在目标主机上执行 systemctl start --wait nebula-cron-" + taskName + ".service，请稍候…" : "通过 oneshot service 立即触发一次执行，输出来自 journald 日志。"}
          </DialogDescription>
        </DialogHeader>

        {running ? (
          <div className="flex items-center gap-2.5 rounded-xl border border-cyan-400/20 bg-cyan-400/[0.06] px-3.5 py-3 text-xs text-cyan-100/90" data-testid="cron-run-loading">
            <Loader2 className="size-4 animate-spin text-cyan-300" />
            命令执行中，等待 systemd 完成本次运行…
          </div>
        ) : error ? (
          <div className="rounded-xl border border-rose-400/30 bg-rose-500/10 px-3.5 py-2.5 text-[11.5px] text-rose-200" role="alert" data-testid="cron-run-error">
            <div className="flex items-center gap-1.5 font-medium">
              <AlertTriangle className="size-3.5 shrink-0" />
              {error}
            </div>
            {errorDetails ? (
              <pre className="mono scrollbar-thin mt-1.5 max-h-[160px] overflow-auto whitespace-pre-wrap text-[10.5px] text-rose-100/80">{errorDetails}</pre>
            ) : null}
          </div>
        ) : run ? (
          <>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid="cron-run-summary">
              <div className={cn("rounded-xl border px-3 py-2", success ? "border-emerald-400/25 bg-emerald-400/[0.07]" : "border-rose-400/25 bg-rose-500/[0.08]")}>
                <div className="text-[10px] uppercase tracking-wide text-slate-500">结果</div>
                <div className={cn("flex items-center gap-1 text-sm font-semibold", success ? "text-emerald-300" : "text-rose-300")} data-testid="cron-run-status">
                  {success ? <CheckCircle2 className="size-3.5" /> : <XCircle className="size-3.5" />}
                  {success ? "成功" : "失败"}
                </div>
              </div>
              <div className="rounded-xl border border-white/[0.08] bg-white/[0.025] px-3 py-2">
                <div className="text-[10px] uppercase tracking-wide text-slate-500">退出码</div>
                <div className={cn("mono text-sm font-semibold", run.exitCode === 0 ? "text-emerald-200" : "text-rose-200")} data-testid="cron-run-exit-code">
                  {run.exitCode}
                </div>
              </div>
              <div className="rounded-xl border border-white/[0.08] bg-white/[0.025] px-3 py-2">
                <div className="text-[10px] uppercase tracking-wide text-slate-500">耗时</div>
                <div className="mono text-sm font-semibold text-cyan-200" data-testid="cron-run-duration">
                  {run.durationMs} ms
                </div>
              </div>
              <div className="rounded-xl border border-white/[0.08] bg-white/[0.025] px-3 py-2">
                <div className="text-[10px] uppercase tracking-wide text-slate-500">systemd Result</div>
                <div className="mono truncate text-sm font-semibold text-slate-200" title={run.result || "—"}>
                  {run.result || (success ? "success" : "failed")}
                </div>
              </div>
            </div>
            <div className="overflow-hidden rounded-xl border border-white/[0.08] bg-[#050912]">
              <div className="flex items-center justify-between border-b border-white/[0.06] bg-white/[0.02] px-3 py-1.5">
                <span className="flex items-center gap-1.5 text-[11px] font-medium text-slate-400">
                  <Terminal className="size-3.5 text-cyan-300" />
                  本次执行输出（journald）
                </span>
                <span className="text-[10px] text-slate-500">{formatClock(run.ts)}</span>
              </div>
              <pre
                data-testid="cron-run-output"
                className="mono scrollbar-thin max-h-[42vh] min-h-[96px] overflow-auto whitespace-pre-wrap break-words px-3.5 py-3 text-[11.5px] leading-[1.65] text-emerald-50/90"
              >
                {run.output && run.output.trim() ? run.output : "（本次执行没有输出）"}
              </pre>
            </div>
          </>
        ) : null}

        <DialogFooter>
          <Button type="button" variant="secondary" size="sm" disabled={running} onClick={() => onOpenChange(false)} data-testid="btn-cron-run-close">
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------ 日志对话框 ------------------------------ */

export interface CronLogsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  taskName: string;
  onRefreshed?: () => void;
}

export function CronLogsDialog({ open, onOpenChange, hostId, taskName, onRefreshed }: CronLogsDialogProps) {
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [lines, setLines] = React.useState<string[]>([]);
  const [runs, setRuns] = React.useState<JournalRun[]>([]);
  const seqRef = React.useRef(0);

  const loadLogs = React.useCallback(async () => {
    if (!hostId || !taskName) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await cronApi<LogsResponse>(
        `/tasks/logs?hostId=${encodeURIComponent(hostId)}&name=${encodeURIComponent(taskName)}&lines=200`,
      );
      if (seq !== seqRef.current) return;
      setLines(res.lines || []);
      setRuns(res.runs || []);
    } catch (err) {
      if (seq !== seqRef.current) return;
      setError(errMsg(err));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [hostId, taskName]);

  React.useEffect(() => {
    if (!open || !taskName) return;
    setLines([]);
    setRuns([]);
    setError(null);
    void loadLogs();
  }, [open, taskName, loadLogs]);

  const handleRefresh = () => {
    void loadLogs().then(() => onRefreshed?.());
  };

  const resultBadge = (r: JournalRun) => {
    const ok = r.result === "success";
    const code = r.exitCode;
    if (ok) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400/30 bg-emerald-400/10 px-2 py-0.5 text-[10.5px] font-medium text-emerald-300">
          <CheckCircle2 className="size-3" />
          成功{code !== undefined ? ` · 退出码 ${code}` : ""}
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-rose-400/30 bg-rose-500/10 px-2 py-0.5 text-[10.5px] font-medium text-rose-300">
        <XCircle className="size-3" />
        {r.result === "timeout" ? "超时" : "失败"}
        {code !== undefined ? ` · 退出码 ${code}` : ""}
      </span>
    );
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!loading || !v) onOpenChange(v); }}>
      <DialogContent data-testid="cron-logs-dialog" className="max-w-3xl gap-3 sm:max-w-3xl" onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <span className="flex size-8 items-center justify-center rounded-lg bg-cyan-400/15 text-cyan-300 ring-1 ring-inset ring-cyan-400/30">
              <ScrollText className="size-4" />
            </span>
            执行日志 · <span className="mono text-sm text-slate-300">{taskName}</span>
          </DialogTitle>
          <DialogDescription className="mono truncate text-[11px] text-slate-500">
            journalctl -u nebula-cron-{taskName}.service -n 200 --no-pager -o short-iso
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3 md:grid-cols-[minmax(0,240px)_minmax(0,1fr)]">
          {/* 最近运行记录 */}
          <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-white/[0.02]">
            <div className="flex items-center justify-between border-b border-white/[0.06] px-3 py-2">
              <span className="text-[11px] font-medium text-slate-300">最近运行记录</span>
              <span className="text-[10px] text-slate-500">{runs.length} 条</span>
            </div>
            <div className="scrollbar-thin max-h-[180px] overflow-y-auto p-1.5 md:max-h-[46vh]" data-testid="cron-logs-runs">
              {loading && runs.length === 0 ? (
                <div className="flex items-center gap-2 px-2 py-4 text-[11px] text-slate-500">
                  <Loader2 className="size-3.5 animate-spin" />
                  正在读取运行记录…
                </div>
              ) : runs.length === 0 ? (
                <div className="px-2 py-4 text-center text-[11px] text-slate-500">暂无运行记录</div>
              ) : (
                runs.map((r, i) => (
                  <div key={`${r.ts}-${i}`} className="rounded-lg px-2 py-1.5 hover:bg-white/[0.04]" data-testid={`cron-log-run-${i}`}>
                    <div className="mono truncate text-[10.5px] text-slate-300" title={r.ts}>
                      {formatClock(r.ts)}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      {resultBadge(r)}
                      {r.message ? (
                        <span className="mono truncate text-[10px] text-slate-500" title={r.message}>
                          {r.message}
                        </span>
                      ) : null}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* journalctl 输出 */}
          <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-[#050912]">
            <div className="flex items-center justify-between border-b border-white/[0.06] bg-white/[0.02] px-3 py-2">
              <span className="flex items-center gap-1.5 text-[11px] font-medium text-slate-400">
                <Terminal className="size-3.5 text-cyan-300" />
                journalctl 输出
              </span>
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-cyan-300 transition-colors hover:bg-cyan-400/10 disabled:opacity-50"
                onClick={handleRefresh}
                disabled={loading}
                data-testid="btn-cron-logs-refresh"
                aria-label="刷新日志"
              >
                <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
                刷新
              </button>
            </div>
            <div className="scrollbar-thin max-h-[300px] min-h-[160px] overflow-auto md:max-h-[46vh]" data-testid="cron-logs-output">
              {error ? (
                <div className="px-3.5 py-3 text-[11.5px] text-rose-300" role="alert">
                  <div className="flex items-center gap-1.5">
                    <AlertTriangle className="size-3.5 shrink-0" />
                    读取日志失败：{error}
                  </div>
                </div>
              ) : loading && lines.length === 0 ? (
                <div className="flex items-center gap-2 px-3.5 py-3 text-[11.5px] text-slate-500">
                  <Loader2 className="size-3.5 animate-spin" />
                  正在读取 journalctl 日志…
                </div>
              ) : lines.length === 0 ? (
                <div className="px-3.5 py-6 text-center text-[11.5px] text-slate-500">暂无日志输出（任务尚未执行）</div>
              ) : (
                <pre className="mono whitespace-pre-wrap break-words px-3.5 py-3 text-[11px] leading-[1.65] text-cyan-50/90">{lines.join("\n")}</pre>
              )}
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChange(false)} data-testid="btn-cron-logs-close">
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------ 删除确认 ------------------------------ */

export interface CronDeleteDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  task: TaskInfo | null;
  busy: boolean;
  error: string | null;
  errorDetails?: string | null;
  onConfirm: () => void;
}

export function CronDeleteDialog({ open, onOpenChange, task, busy, error, errorDetails, onConfirm }: CronDeleteDialogProps) {
  return (
    <Dialog open={open} onOpenChange={(v) => { if (!busy) onOpenChange(v); }}>
      <DialogContent data-testid="cron-delete-dialog" className="max-w-md gap-4" onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base text-rose-100">
            <span className="flex size-8 items-center justify-center rounded-lg bg-rose-500/15 text-rose-300 ring-1 ring-inset ring-rose-400/30">
              <Trash2 className="size-4" />
            </span>
            删除任务 {task?.name}
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed text-slate-400">
            将执行 <span className="mono text-slate-300">systemctl disable --now</span>，删除 timer/service unit 文件及备份，随后 daemon-reload 并清除本地元数据。此操作不可撤销。
          </DialogDescription>
        </DialogHeader>
        <div className="rounded-xl border border-white/[0.07] bg-white/[0.025] px-3.5 py-2.5 text-[11.5px]">
          <div className="flex items-center gap-2 text-slate-300">
            <span className="mono truncate">/etc/systemd/system/nebula-cron-{task?.name}.timer</span>
          </div>
          <div className="mono mt-1 truncate text-slate-500">/etc/systemd/system/nebula-cron-{task?.name}.service</div>
          {task?.displayName && task.displayName !== task.name ? (
            <div className="mt-1.5 text-slate-400">显示名称：{task.displayName}</div>
          ) : null}
        </div>
        {error ? (
          <div className="rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200" role="alert">
            <div className="font-medium">删除失败</div>
            <pre className="mono scrollbar-thin mt-1 max-h-[120px] overflow-auto whitespace-pre-wrap text-[10.5px] text-rose-100/80">
              {errorDetails ? `${error}\n${errorDetails}` : error}
            </pre>
          </div>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => onOpenChange(false)} data-testid="btn-cron-delete-cancel">
            取消
          </Button>
          <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={onConfirm} data-testid="btn-cron-delete-confirm">
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
            {busy ? "删除中…" : "确认删除"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
