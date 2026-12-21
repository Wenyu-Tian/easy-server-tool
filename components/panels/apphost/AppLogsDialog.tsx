"use client";

import * as React from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  FileCode2,
  Loader2,
  Play,
  RefreshCw,
  RotateCw,
  ScrollText,
  Square,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn, copyToClipboard } from "@/lib/utils";
import {
  apphostApi,
  errMsg,
  formatBytes,
  formatUptime,
  STATUS_LABEL,
  statusTone,
  type ActionResult,
  type AppApiError,
  type AppDetail,
  type AppInfo,
  type AppLogsResponse,
} from "./types";

export interface AppLogsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  app: AppInfo | null;
  onNotify: (msg: string, type?: "info" | "success" | "error") => void;
  onChanged: () => void;
}

const LINE_OPTIONS = [100, 200, 500];

const TONE_CLASS: Record<string, string> = {
  running: "border-emerald-400/35 bg-emerald-400/10 text-emerald-200",
  stopped: "border-slate-400/30 bg-slate-400/10 text-slate-300",
  failed: "border-rose-400/35 bg-rose-400/10 text-rose-200",
  starting: "border-amber-400/35 bg-amber-400/10 text-amber-200",
  unknown: "border-slate-400/30 bg-slate-400/10 text-slate-300",
};

export function AppLogsDialog({ open, onOpenChange, hostId, app, onNotify, onChanged }: AppLogsDialogProps) {
  const [lines, setLines] = React.useState(200);
  const [logLines, setLogLines] = React.useState<string[]>([]);
  const [unit, setUnit] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [detail, setDetail] = React.useState<AppDetail | null>(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [autoScroll, setAutoScroll] = React.useState(true);
  const [showUnit, setShowUnit] = React.useState(false);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [status, setStatus] = React.useState<string>(app?.status || "inactive");
  const [copied, setCopied] = React.useState(false);
  const viewerRef = React.useRef<HTMLPreElement | null>(null);
  const seqRef = React.useRef(0);
  const appName = app?.name || "";

  const loadLogs = React.useCallback(
    async (n: number, opts: { silent?: boolean } = {}) => {
      if (!hostId || !appName) return;
      const seq = ++seqRef.current;
      setLoading(true);
      if (!opts.silent) setError(null);
      try {
        const res = await apphostApi<AppLogsResponse>(
          `/apps/logs?hostId=${encodeURIComponent(hostId)}&name=${encodeURIComponent(appName)}&lines=${n}`,
        );
        if (seq !== seqRef.current) return;
        setLogLines(res.lines || []);
        setUnit(res.unit || "");
        setError(null);
      } catch (err) {
        if (seq !== seqRef.current) return;
        setError(errMsg(err));
        if (!opts.silent) setLogLines([]);
      } finally {
        if (seq === seqRef.current) setLoading(false);
      }
    },
    [hostId, appName],
  );

  const loadDetail = React.useCallback(async () => {
    if (!hostId || !appName) return;
    setDetailLoading(true);
    try {
      const res = await apphostApi<AppDetail>(
        `/apps/detail?hostId=${encodeURIComponent(hostId)}&name=${encodeURIComponent(appName)}`,
      );
      setDetail(res);
      if (res.status) setStatus(res.status);
    } catch {
      /* unit 内容为附加信息，失败不阻塞日志查看 */
    } finally {
      setDetailLoading(false);
    }
  }, [hostId, appName]);

  /* 打开 / 切换应用时加载 */
  React.useEffect(() => {
    if (!open || !appName) return;
    setStatus(app?.status || "inactive");
    setActionError(null);
    setShowUnit(false);
    setCopied(false);
    void loadLogs(lines);
    void loadDetail();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, appName, hostId]);

  /* 自动滚动到底部 */
  React.useEffect(() => {
    if (!open || !autoScroll) return;
    const el = viewerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logLines, autoScroll, open]);

  const handleLinesChange = (n: number) => {
    setLines(n);
    void loadLogs(n);
  };

  const handleAction = async (action: "start" | "stop" | "restart" | "reload") => {
    if (!hostId || !appName || busy) return;
    setBusy(action);
    setActionError(null);
    const zh: Record<string, string> = { start: "启动", stop: "停止", restart: "重启", reload: "重载" };
    try {
      const res = await apphostApi<ActionResult>("/apps/action", {
        method: "POST",
        body: JSON.stringify({ hostId, name: appName, action }),
      });
      if (res.app?.status) setStatus(res.app.status);
      onNotify(`应用「${appName}」${zh[action]}成功`, "success");
      onChanged();
      window.setTimeout(() => void loadLogs(lines, { silent: true }), 400);
    } catch (err) {
      const e = err as AppApiError;
      const msg = errMsg(err);
      setActionError(e.details || e.output ? `${msg}\n${e.details || e.output}` : msg);
      onNotify(`应用「${appName}」${zh[action]}失败：${msg}`, "error");
      onChanged();
    } finally {
      setBusy(null);
    }
  };

  const copyLogs = async () => {
    const ok = await copyToClipboard(logLines.join("\n"));
    if (ok) {
      setCopied(true);
      onNotify("日志已复制到剪贴板", "success");
      window.setTimeout(() => setCopied(false), 1800);
    } else {
      onNotify("复制失败，请手动选择文本复制", "error");
    }
  };

  const tone = statusTone(status);
  const isRunning = tone === "running";

  return (
    <Dialog open={open} onOpenChange={(v) => !busy && onOpenChange(v)}>
      <DialogPanel data-testid="app-logs-dialog" className="max-w-3xl">
        <DialogHeader className="border-b border-white/[0.07] px-5 py-4 sm:px-6">
          <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-cyan-400/20 to-violet-400/10 text-cyan-200 ring-1 ring-inset ring-cyan-400/30">
                <ScrollText className="size-4" />
              </span>
              <div className="min-w-0">
                <DialogTitle className="truncate text-base">运行日志 · {app?.displayName || appName}</DialogTitle>
                <DialogDescription className="mono mt-1 truncate text-[11px]">
                  {unit || `nebula-app-${appName}.service`} · 最近 {lines} 行
                </DialogDescription>
              </div>
            </div>
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium",
                TONE_CLASS[tone],
              )}
              data-testid="app-logs-status"
              data-status={status}
            >
              <span className={cn("size-1.5 rounded-full", tone === "running" ? "animate-pulse bg-emerald-400" : tone === "failed" ? "bg-rose-400" : tone === "starting" ? "bg-amber-400" : "bg-slate-400")} />
              {STATUS_LABEL[status] || status}
            </span>
          </div>
          {app ? (
            <div className="mono mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-slate-500">
              <span>{app.runtime}</span>
              {app.port ? <span>端口 {app.port}</span> : null}
              {app.mainPID ? <span>PID {app.mainPID}</span> : null}
              {app.memoryBytes ? <span>内存 {formatBytes(app.memoryBytes)}</span> : null}
              {app.uptimeSeconds ? <span>运行 {formatUptime(app.uptimeSeconds)}</span> : null}
            </div>
          ) : null}
        </DialogHeader>

        <DialogBody className="space-y-3 px-5 py-4 sm:px-6">
          {/* 操作栏 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {isRunning ? (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-7 gap-1.5 px-2.5 text-[11px]"
                  data-testid="btn-logs-stop"
                  disabled={Boolean(busy)}
                  onClick={() => void handleAction("stop")}
                >
                  {busy === "stop" ? <Loader2 className="size-3 animate-spin" /> : <Square className="size-3" />}
                  停止
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="success"
                  className="h-7 gap-1.5 px-2.5 text-[11px]"
                  data-testid="btn-logs-start"
                  disabled={Boolean(busy)}
                  onClick={() => void handleAction("start")}
                >
                  {busy === "start" ? <Loader2 className="size-3 animate-spin" /> : <Play className="size-3" />}
                  启动
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-7 gap-1.5 px-2.5 text-[11px]"
                data-testid="btn-logs-restart"
                disabled={Boolean(busy)}
                onClick={() => void handleAction("restart")}
              >
                {busy === "restart" ? <Loader2 className="size-3 animate-spin" /> : <RotateCw className="size-3" />}
                重启
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-7 gap-1.5 px-2.5 text-[11px]"
                data-testid="btn-logs-refresh"
                disabled={loading}
                onClick={() => {
                  void loadLogs(lines);
                  void loadDetail();
                }}
              >
                <RefreshCw className={cn("size-3", loading && "animate-spin")} />
                刷新日志
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1.5 text-[11px] text-slate-400">
                <Switch
                  data-testid="switch-logs-autoscroll"
                  checked={autoScroll}
                  onCheckedChange={setAutoScroll}
                  aria-label="自动滚动到底部"
                />
                自动滚动
              </label>
              <div className="relative">
                <select
                  data-testid="select-logs-lines"
                  value={String(lines)}
                  onChange={(e) => handleLinesChange(Number(e.target.value))}
                  aria-label="日志行数"
                  className="h-7 appearance-none rounded-lg border border-[rgba(148,178,255,0.16)] bg-[#070c1a]/85 pl-2.5 pr-7 text-[11px] text-slate-200 outline-none hover:border-[rgba(148,178,255,0.28)] focus-visible:border-cyan-400/65"
                >
                  {LINE_OPTIONS.map((n) => (
                    <option key={n} value={n}>
                      {n} 行
                    </option>
                  ))}
                </select>
                <ChevronDown className="pointer-events-none absolute right-2 top-1/2 size-3 -translate-y-1/2 text-slate-400" />
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-7 gap-1.5 px-2.5 text-[11px]"
                data-testid="btn-logs-copy"
                disabled={logLines.length === 0}
                onClick={() => void copyLogs()}
              >
                {copied ? <Check className="size-3 text-emerald-300" /> : <Copy className="size-3" />}
                {copied ? "已复制" : "复制"}
              </Button>
            </div>
          </div>

          {actionError ? (
            <div className="flex items-start gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200" data-testid="app-logs-action-error">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <pre className="mono min-w-0 flex-1 whitespace-pre-wrap break-all">{actionError}</pre>
            </div>
          ) : null}

          {/* 日志查看器 */}
          <div className="relative overflow-hidden rounded-xl border border-white/[0.08] bg-[#04070f]/95 shadow-[inset_0_0_30px_rgba(0,0,0,0.5)]">
            <div className="flex items-center justify-between border-b border-white/[0.06] px-3 py-1.5">
              <span className="flex items-center gap-1.5 text-[10.5px] text-slate-500">
                <span className="size-1.5 rounded-full bg-emerald-400/80" />
                journalctl · {logLines.length} 行
              </span>
              <span className="mono text-[10px] text-slate-600">apphost/logs</span>
            </div>
            {loading && logLines.length === 0 ? (
              <div className="flex h-[280px] items-center justify-center gap-2 text-xs text-slate-400">
                <Loader2 className="size-4 animate-spin text-cyan-300" />
                正在读取日志…
              </div>
            ) : error ? (
              <div className="flex h-[280px] flex-col items-center justify-center gap-2 px-4 text-center text-xs text-rose-200" data-testid="app-logs-error">
                <AlertTriangle className="size-5 text-rose-300" />
                <span className="break-all">{error}</span>
                <Button type="button" size="sm" variant="secondary" className="h-7 text-[11px]" onClick={() => void loadLogs(lines)}>
                  重试
                </Button>
              </div>
            ) : (
              <pre
                ref={viewerRef}
                data-testid="app-log-viewer"
                className="scrollbar-thin mono h-[300px] overflow-auto whitespace-pre-wrap break-words p-3 text-[11px] leading-[1.65] text-emerald-100/90 selection:bg-cyan-400/25"
              >
                {logLines.length === 0 ? (
                  <span className="text-slate-500">（暂无日志输出）</span>
                ) : (
                  logLines.map((line, i) => (
                    <div key={i} className="min-h-[1.2em]">
                      {line || " "}
                    </div>
                  ))
                )}
              </pre>
            )}
          </div>

          {/* unit 文件折叠查看 */}
          <div className="overflow-hidden rounded-xl border border-white/[0.07] bg-[#0a1020]/60">
            <button
              type="button"
              data-testid="btn-toggle-unit-content"
              aria-expanded={showUnit}
              onClick={() => setShowUnit((v) => !v)}
              className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs text-slate-300 transition-colors hover:bg-white/[0.03]"
            >
              <span className="flex items-center gap-2">
                <FileCode2 className="size-3.5 text-cyan-300" />
                systemd unit 文件内容（只读）
                <span className="mono text-[10px] text-slate-500">{app?.unitPath || `/etc/systemd/system/nebula-app-${appName}.service`}</span>
              </span>
              <ChevronDown className={cn("size-3.5 shrink-0 text-slate-400 transition-transform", showUnit && "rotate-180")} />
            </button>
            {showUnit ? (
              <div className="border-t border-white/[0.06] p-3">
                {detailLoading && !detail ? (
                  <div className="flex items-center gap-2 py-4 text-xs text-slate-400">
                    <Loader2 className="size-3.5 animate-spin text-cyan-300" />
                    加载 unit 内容…
                  </div>
                ) : (
                  <pre
                    data-testid="app-unit-content"
                    className="scrollbar-thin mono max-h-[220px] overflow-auto whitespace-pre rounded-lg border border-white/[0.06] bg-[#04070f]/90 p-3 text-[11px] leading-relaxed text-slate-300"
                  >
                    {detail?.unitContent?.trim()
                      ? detail.unitContent
                      : `（未找到 unit 文件内容${detail?.envFileContent ? "" : "，应用可能使用 pm2 管理"}）`}
                  </pre>
                )}
                {detail?.diskUsage ? (
                  <div className="mono mt-2 text-[10.5px] text-slate-500">目录占用：{detail.diskUsage}</div>
                ) : null}
              </div>
            ) : null}
          </div>
        </DialogBody>
      </DialogPanel>
    </Dialog>
  );
}

export default AppLogsDialog;
