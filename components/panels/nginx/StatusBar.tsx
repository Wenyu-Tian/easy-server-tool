"use client";

import * as React from "react";
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  Globe,
  Loader2,
  Play,
  Power,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  Square,
  Terminal,
  Zap,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { cn, copyToClipboard } from "@/lib/utils";
import { type InstallStreamEvent } from "@/lib/panels/installer-catalog";
import { runInstallStream, type LogLine } from "@/components/panels/software/install-stream";
import { errMsg, type NginxStatus } from "./types";

type ServiceActionKey = "start" | "stop" | "restart" | "reload" | "test" | "enable" | "disable";

export interface StatusBarProps {
  hostId: string;
  hostName?: string;
  status: NginxStatus | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onService: (action: ServiceActionKey) => Promise<void>;
  serviceAction: ServiceActionKey | null;
  serviceError: string | null;
  serviceOutput: string;
  onDismissServiceError: () => void;
  onInstalled: () => void;
}

/* ------------------------------ 一键安装卡（未安装） ------------------------------ */

export function NotInstalledState({
  hostId,
  hostName,
  onInstalled,
  onNotify,
}: {
  hostId: string;
  hostName?: string;
  onInstalled: () => void;
  onNotify: (msg: string, type?: "info" | "success" | "error") => void;
}) {
  const [installing, setInstalling] = React.useState(false);
  const [lines, setLines] = React.useState<LogLine[]>([]);
  const [phase, setPhase] = React.useState("");
  const [result, setResult] = React.useState<"success" | "error" | null>(null);
  const [errorText, setErrorText] = React.useState("");
  const abortRef = React.useRef<AbortController | null>(null);
  const logEndRef = React.useRef<HTMLDivElement | null>(null);
  const logBoxRef = React.useRef<HTMLDivElement | null>(null);
  const mountedRef = React.useRef(true);
  const lineIdRef = React.useRef(1);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  React.useEffect(() => {
    const el = logBoxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines.length]);

  const append = React.useCallback((kind: LogLine["kind"], text: string) => {
    setLines((prev) => {
      const next = [...prev, { id: lineIdRef.current++, kind, text, ts: Date.now() }];
      return next.length > 2000 ? next.slice(next.length - 2000) : next;
    });
  }, []);

  const handleInstall = async () => {
    if (installing) return;
    setInstalling(true);
    setResult(null);
    setErrorText("");
    setLines([]);
    setPhase("准备安装…");
    append("phase", `开始安装 Nginx → ${hostName || hostId}`);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const res = await runInstallStream(hostId, "nginx", {
        signal: controller.signal,
        onEvent: (ev: InstallStreamEvent) => {
          if (!mountedRef.current) return;
          if (ev.type === "status") {
            setPhase(ev.message);
            if (ev.phase === "done" || ev.phase === "error") {
              append(ev.phase === "done" ? "success" : "error", ev.message);
            } else {
              append("phase", `▸ ${ev.message}`);
            }
          } else if (ev.type === "log") {
            if (ev.stream === "system") {
              append(ev.line.startsWith("$ ") ? "cmd" : ev.line.startsWith("✔") ? "success" : "system", ev.line);
            } else {
              append(ev.stream === "stderr" ? "stderr" : "stdout", ev.line);
            }
          } else if (ev.type === "done") {
            if (ev.ok) {
              append("success", `✔ 安装完成${ev.version ? `：${ev.version}` : ""}`);
            } else {
              append("error", `✗ 安装失败：${ev.error || "未知错误"}`);
            }
          }
        },
      });
      if (!mountedRef.current) return;
      if (res.ok) {
        setResult("success");
        setPhase("安装成功");
        onNotify(`Nginx 安装成功${res.version ? ` · ${res.version}` : ""}`, "success");
        window.setTimeout(() => {
          if (mountedRef.current) onInstalled();
        }, 600);
      } else {
        setResult("error");
        setErrorText(res.error || "安装失败");
        setPhase("安装失败");
        onNotify(`Nginx 安装失败：${res.error || "未知错误"}`, "error");
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setResult("error");
      setErrorText(errMsg(err));
      onNotify(`Nginx 安装失败：${errMsg(err)}`, "error");
    } finally {
      if (mountedRef.current) setInstalling(false);
    }
  };

  const logColor: Record<LogLine["kind"], string> = {
    system: "text-slate-400",
    stdout: "text-slate-200",
    stderr: "text-amber-300",
    success: "text-emerald-300",
    error: "text-rose-300",
    phase: "text-cyan-300",
    cmd: "text-emerald-200/80",
  };

  return (
    <div className="glass-panel relative overflow-hidden rounded-2xl" data-testid="nginx-not-installed">
      <div className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-transparent via-emerald-400/70 to-transparent" />
      <EmptyState
        icon={<Globe className="size-8" />}
        title="目标主机尚未安装 Nginx"
        description={`当前主机${hostName ? `「${hostName}」` : ""}未检测到 nginx 可执行文件。点击下方按钮将通过 apt 自动安装并启用 systemd 服务，安装完成后即可在面板中可视化管理站点、主配置与日志。`}
        action={
          <div className="flex flex-col items-center gap-2">
            <Button
              type="button"
              variant="success"
              size="lg"
              data-testid="btn-nginx-install"
              disabled={installing}
              onClick={() => void handleInstall()}
              title="通过 apt 安装 nginx 并启用 systemd 服务"
              aria-label="一键安装 Nginx"
            >
              {installing ? <Loader2 className="size-4 animate-spin" /> : <Zap className="size-4" />}
              {installing ? "正在安装 Nginx…" : "一键安装 Nginx"}
            </Button>
            <span className="mono text-[11px] text-slate-500">apt-get install -y nginx · 约 30–90 秒</span>
          </div>
        }
      />

      {lines.length > 0 || installing || result ? (
        <div className="mx-4 mb-4 overflow-hidden rounded-xl border border-white/[0.08] bg-[#050912]/90 sm:mx-6 sm:mb-6" data-testid="nginx-install-log-panel">
          <div className="flex items-center gap-2 border-b border-white/[0.06] bg-white/[0.02] px-3 py-2">
            <Terminal className="size-3.5 text-emerald-300" />
            <span className="text-[11px] font-medium text-slate-300">安装日志</span>
            {phase ? (
              <span className="mono truncate text-[10px] text-slate-500" data-testid="nginx-install-phase">
                {installing ? <Loader2 className="mr-1 inline size-3 animate-spin" /> : null}
                {phase}
              </span>
            ) : null}
            <button
              type="button"
              className="ml-auto rounded-md p-1 text-slate-500 hover:bg-white/10 hover:text-slate-200"
              title="复制日志"
              aria-label="复制安装日志"
              onClick={() => {
                void copyToClipboard(lines.map((l) => l.text).join("\n"));
                onNotify("安装日志已复制", "info");
              }}
            >
              <Activity className="size-3.5" />
            </button>
          </div>
          <div ref={logBoxRef} className="scrollbar-thin mono h-[220px] overflow-y-auto px-3 py-2 text-[11.5px] leading-[1.65]">
            {lines.map((l) => (
              <div key={l.id} className={cn("whitespace-pre-wrap break-all", logColor[l.kind])}>
                {l.text}
              </div>
            ))}
            <div ref={logEndRef} />
          </div>
          {result === "error" ? (
            <div className="border-t border-rose-400/20 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200" data-testid="nginx-install-error">
              安装失败：{errorText}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------ 已安装状态条 ------------------------------ */

export function StatusBar({
  hostId,
  hostName,
  status,
  loading,
  error,
  onRefresh,
  onService,
  serviceAction,
  serviceError,
  serviceOutput,
  onDismissServiceError,
  onInstalled,
}: StatusBarProps) {
  const [showConfigTest, setShowConfigTest] = React.useState(false);
  if (!status || !status.installed) return null;

  const running = status.running;
  const failed = !running && status.activeState === "failed";
  const stateLabel = running ? "运行中" : failed ? "失败" : "已停止";
  const busy = loading || serviceAction !== null;

  const btn = (action: ServiceActionKey, label: string, icon: React.ReactNode, testId: string, variant: "secondary" | "default" | "destructive" | "outline" | "success" | "ghost" = "secondary", title?: string) => (
    <Button
      key={action}
      type="button"
      size="sm"
      variant={variant}
      className="h-8"
      data-testid={testId}
      disabled={busy}
      title={title || label}
      aria-label={label}
      onClick={() => void onService(action)}
    >
      {serviceAction === action ? <Loader2 className="size-3.5 animate-spin" /> : icon}
      {label}
    </Button>
  );

  return (
    <div className="space-y-3" data-testid="nginx-status-bar">
      <div className="glass-panel relative overflow-hidden rounded-2xl p-4 sm:p-5">
        <div className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-transparent via-emerald-400/70 to-transparent" />
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <span
              className="relative flex size-11 shrink-0 items-center justify-center rounded-xl text-emerald-300"
              style={{ background: "linear-gradient(145deg, rgba(52,211,153,0.22), rgba(52,211,153,0.06))", boxShadow: "inset 0 0 0 1px rgba(52,211,153,0.25)" }}
            >
              <Globe className="size-5" strokeWidth={1.9} />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  data-testid="nginx-state-badge"
                  data-state={running ? "running" : failed ? "failed" : "stopped"}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium",
                    running && "border-emerald-400/35 bg-emerald-400/10 text-emerald-300",
                    failed && "border-rose-400/35 bg-rose-400/10 text-rose-300",
                    !running && !failed && "border-white/[0.12] bg-white/[0.04] text-slate-300",
                  )}
                >
                  <span className={cn("size-1.5 rounded-full", running ? "animate-pulse bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]" : failed ? "bg-rose-400" : "bg-slate-500")} />
                  {stateLabel}
                  {status.activeState ? <span className="mono font-normal text-[10px] opacity-70">({status.activeState})</span> : null}
                </span>
                <span className="mono truncate rounded-md bg-white/[0.04] px-2 py-0.5 text-[11px] text-slate-300" data-testid="nginx-version">
                  {status.version || "nginx"}
                </span>
                {status.pid ? (
                  <span className="mono text-[11px] text-slate-500" data-testid="nginx-pid">
                    PID {status.pid}
                  </span>
                ) : null}
                {typeof status.siteCount === "number" ? (
                  <span className="inline-flex items-center gap-1 text-[11px] text-slate-400">
                    <ShieldCheck className="size-3 text-emerald-300/80" />
                    {status.siteCount} 个站点
                  </span>
                ) : null}
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-slate-400">
                {status.configTest ? (
                  <button
                    type="button"
                    data-testid="nginx-config-test-badge"
                    data-ok={status.configTest.ok ? "true" : "false"}
                    onClick={() => setShowConfigTest((v) => !v)}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 transition-colors",
                      status.configTest.ok
                        ? "border-emerald-400/25 bg-emerald-400/[0.07] text-emerald-300 hover:bg-emerald-400/15"
                        : "border-rose-400/30 bg-rose-400/10 text-rose-300 hover:bg-rose-400/15",
                    )}
                    title="点击展开 / 收起 nginx -t 输出"
                    aria-expanded={showConfigTest}
                  >
                    {status.configTest.ok ? <ShieldCheck className="size-3" /> : <AlertTriangle className="size-3" />}
                    配置检测：{status.configTest.ok ? "通过" : "失败"}
                    <ChevronDown className={cn("size-3 transition-transform", showConfigTest && "rotate-180")} />
                  </button>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full border border-white/[0.09] px-2 py-0.5 text-slate-400">配置检测：未知</span>
                )}
                <div className="flex flex-wrap items-center gap-1" data-testid="nginx-ports">
                  <span className="text-slate-500">监听端口</span>
                  {(status.ports || []).length === 0 ? (
                    <span className="mono text-slate-500">—</span>
                  ) : (
                    (status.ports || []).map((p) => (
                      <span key={p} className="mono rounded-md border border-cyan-400/20 bg-cyan-400/[0.08] px-1.5 py-px text-[10.5px] text-cyan-200">
                        :{p}
                      </span>
                    ))
                  )}
                </div>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {running
              ? btn("stop", "停止", <Square className="size-3.5" />, "btn-nginx-stop", "secondary", "systemctl stop nginx")
              : btn("start", "启动", <Play className="size-3.5" />, "btn-nginx-start", "success", "systemctl start nginx")}
            {btn("restart", "重启", <RotateCw className="size-3.5" />, "btn-nginx-restart", "secondary", "systemctl restart nginx")}
            {btn("reload", "重载", <RefreshCw className="size-3.5" />, "btn-nginx-reload", "secondary", "systemctl reload nginx")}
            {btn("test", "测试配置", <Terminal className="size-3.5" />, "btn-nginx-test", "outline", "nginx -t 测试配置")}
            {btn("enable", "开机自启", <Power className="size-3.5" />, "btn-nginx-enable", "ghost", "systemctl enable nginx")}
          </div>
        </div>

        {showConfigTest && status.configTest ? (
          <pre
            data-testid="nginx-config-test-output"
            className="mono scrollbar-thin mt-3 max-h-[160px] overflow-auto whitespace-pre-wrap rounded-xl border border-white/[0.07] bg-[#050912]/85 px-3 py-2 text-[11px] leading-relaxed text-slate-300"
          >
            {status.configTest.output || "(无输出)"}
          </pre>
        ) : null}

        {serviceError ? (
          <div className="mt-3 overflow-hidden rounded-xl border border-rose-400/35 bg-rose-500/10" role="alert" data-testid="nginx-service-error">
            <div className="flex items-start gap-2 px-3 py-2.5">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-rose-300" />
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold text-rose-200">{serviceError}</div>
                {serviceOutput ? (
                  <pre
                    data-testid="nginx-service-output"
                    className="mono scrollbar-thin mt-2 max-h-[160px] overflow-auto whitespace-pre-wrap rounded-lg border border-rose-400/20 bg-[#1a0710]/70 px-2.5 py-2 text-[11px] leading-relaxed text-rose-100/90"
                  >
                    {serviceOutput}
                  </pre>
                ) : null}
              </div>
              <button
                type="button"
                aria-label="关闭错误提示"
                className="shrink-0 rounded-md p-1 text-rose-300/70 hover:bg-white/10 hover:text-rose-200"
                onClick={onDismissServiceError}
              >
                ×
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {error ? (
        <div className="flex items-center gap-2 rounded-xl border border-amber-400/30 bg-amber-400/[0.07] px-3.5 py-2 text-xs text-amber-200" role="alert">
          <AlertTriangle className="size-3.5 shrink-0" />
          <span className="flex-1">{error}</span>
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onRefresh}>
            <RefreshCw className="size-3" />
            重试
          </Button>
        </div>
      ) : null}
    </div>
  );
}
