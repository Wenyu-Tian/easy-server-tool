"use client";

import * as React from "react";
import { Activity, CheckCircle2, ChevronDown, ChevronRight, Loader2, Radio, RefreshCw, TerminalSquare, X, XCircle } from "lucide-react";
import { errorMessage } from "@/lib/api";
import { deployEventsUrl, getApp, getAppLogs } from "@/lib/panels/deploy/api";
import {
  deployStatusMeta,
  fmtTime,
  stageLabel,
  type AppDetailResponse,
  type DeployStepLogEvent,
  type DeploymentRecord,
  type StageInfo,
} from "@/lib/panels/deploy/types";
import { eventToLogLine, isTerminalEvent, useDeployEventStream, type RealtimeMode } from "@/lib/panels/deploy/realtime";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { StatusBadge } from "./shared";

export interface DeployLiveLogProps {
  appId: string;
  /** 已知的部署 ID；未知时按 since 时间自动匹配最新的部署/回滚记录。 */
  deployId?: string | null;
  /** 动作开始时间（用于自动匹配新产生的部署记录）。 */
  since?: string | null;
  kind?: "deploy" | "rollback" | "recover" | "preheat" | "any";
  version?: number;
  /** 是否允许 SSE（后端声明 features.sse 时开启）；否则直接轮询兜底。 */
  sseEnabled?: boolean;
  title?: string;
  onClose?: () => void;
  onFinished?: (dep: DeploymentRecord | null) => void;
}

function stageIcon(status?: string) {
  const s = (status || "").toLowerCase();
  if (s === "failed" || s === "error") return <XCircle className="size-3.5 text-rose-300" />;
  if (s === "succeeded" || s === "success" || s === "done" || s === "ok") return <CheckCircle2 className="size-3.5 text-emerald-300" />;
  if (s === "running" || s === "started") return <Loader2 className="size-3.5 animate-spin text-cyan-300" />;
  return <Activity className="size-3.5 text-slate-400" />;
}

function pickDeployment(detail: AppDetailResponse | null, opts: { deployId?: string | null; since?: string | null; kind?: string }): DeploymentRecord | null {
  const list = Array.isArray(detail?.deployments) ? (detail!.deployments as DeploymentRecord[]) : [];
  if (list.length === 0) return null;
  if (opts.deployId) {
    const exact = list.find((d) => d.deployId === opts.deployId);
    if (exact) return exact;
  }
  if (opts.kind && opts.kind !== "any") {
    const ofKind = list.filter((d) => (d.kind || "deploy") === opts.kind);
    if (opts.since) {
      const sinceMs = Date.parse(opts.since);
      const fresh = ofKind.find((d) => {
        const t = Date.parse(d.startedAt || d.finishedAt || "");
        return Number.isFinite(t) && Number.isFinite(sinceMs) && t >= sinceMs - 2000;
      });
      if (fresh) return fresh;
    }
    if (ofKind.length > 0) return ofKind[0];
  }
  if (opts.since) {
    const sinceMs = Date.parse(opts.since);
    const fresh = list.find((d) => {
      const t = Date.parse(d.startedAt || d.finishedAt || "");
      return Number.isFinite(t) && Number.isFinite(sinceMs) && t >= sinceMs - 2000;
    });
    if (fresh) return fresh;
  }
  return list[0];
}

/**
 * 实时部署日志面板（v1）：
 *  - 后端提供 SSE（features.sse）时，订阅 deployEventsUrl(appId, deployId) 实时接收步骤与日志；
 *  - 否则（或 SSE 连接失败）自动降级为轮询 getApp 的部署记录 stages + getAppLogs 运行日志（约 1.2s 一次）；
 *  - 部署进入终态后停止轮询并保留完整步骤/日志供回看。
 */
export function DeployLiveLog({
  appId,
  deployId,
  since,
  kind = "any",
  version,
  sseEnabled = false,
  title,
  onClose,
  onFinished,
}: DeployLiveLogProps) {
  const [mode, setMode] = React.useState<RealtimeMode>(sseEnabled ? "idle" : "polling");
  const [resolvedDeployId, setResolvedDeployId] = React.useState<string | null>(deployId || null);
  const [dep, setDep] = React.useState<DeploymentRecord | null>(null);
  const [steps, setSteps] = React.useState<{ key: string; name: string; status?: string; detail?: string; durationMs?: number; ts?: string }[]>([]);
  const [lines, setLines] = React.useState<DeployStepLogEvent[]>([]);
  const [finished, setFinished] = React.useState(false);
  const [error, setError] = React.useState("");
  const [collapsed, setCollapsed] = React.useState(false);
  const [polling, setPolling] = React.useState(false);

  const prevLogRef = React.useRef<string[]>([]);
  const seqRef = React.useRef(0);
  const stepsRef = React.useRef(steps);
  stepsRef.current = steps;
  const finishedRef = React.useRef(false);
  const onFinishedRef = React.useRef(onFinished);
  onFinishedRef.current = onFinished;
  const lastDepIdRef = React.useRef(resolvedDeployId || "");

  const nextSeq = () => {
    seqRef.current += 1;
    return seqRef.current;
  };

  const appendLine = React.useCallback((line: Omit<DeployStepLogEvent, "seq">) => {
    setLines((cur) => {
      if (cur.length > 800) return [...cur.slice(-700), { ...line, seq: nextSeq() }];
      return [...cur, { ...line, seq: nextSeq() }];
    });
  }, []);

  const mergeStages = React.useCallback(
    (stages: StageInfo[]) => {
      const existing = stepsRef.current;
      let changed = false;
      const next = [...existing];
      for (const st of stages) {
        const name = st.name || "stage";
        const key = name;
        const idx = next.findIndex((x) => x.key === key);
        const entry = {
          key,
          name,
          status: st.status,
          detail: st.detail,
          durationMs: st.durationMs,
          ts: st.startedAt || st.finishedAt,
        };
        if (idx >= 0) {
          const prev = next[idx];
          if (prev.status !== entry.status || prev.detail !== entry.detail || prev.durationMs !== entry.durationMs) {
            next[idx] = entry;
            changed = true;
            appendLine({
              ts: st.finishedAt || st.startedAt || new Date().toISOString(),
              kind: "step",
              step: name,
              status: st.status,
              level: st.status === "failed" ? "error" : st.status === "succeeded" ? "success" : "info",
              message: `[${stageLabel(name)}] ${st.status || "running"}${st.detail ? ` — ${st.detail}` : ""}`,
            });
          }
        } else {
          next.push(entry);
          changed = true;
          appendLine({
            ts: st.startedAt || new Date().toISOString(),
            kind: "step",
            step: name,
            status: st.status,
            level: st.status === "failed" ? "error" : st.status === "succeeded" ? "success" : "info",
            message: `[${stageLabel(name)}] ${st.status || "running"}${st.detail ? ` — ${st.detail}` : ""}`,
          });
        }
      }
      if (changed) {
        stepsRef.current = next;
        setSteps(next);
      }
    },
    [appendLine],
  );

  const applyDeployment = React.useCallback(
    (d: DeploymentRecord) => {
      setDep(d);
      if (d.deployId && d.deployId !== lastDepIdRef.current) {
        lastDepIdRef.current = d.deployId;
        setResolvedDeployId(d.deployId);
      }
      const stages = Array.isArray(d.stages) ? d.stages : [];
      if (stages.length > 0) {
        mergeStages(stages);
      } else if (stepsRef.current.length === 0) {
        // 后端若未返回 stages，按状态补一条最小步骤事件，避免空白。
        const status = d.status || "pending";
        mergeStages([{ name: d.kind || "deploy", status, detail: d.errorMessage || undefined, startedAt: d.startedAt, finishedAt: d.finishedAt }]);
      }
      if (d.errorMessage) {
        setError((cur) => (cur ? cur : d.errorMessage || ""));
      }
      const terminal = ["succeeded", "failed", "rolled_back", "noop"].includes(d.status || "");
      if (terminal && !finishedRef.current) {
        finishedRef.current = true;
        setFinished(true);
        appendLine({
          ts: d.finishedAt || new Date().toISOString(),
          kind: "status",
          status: d.status,
          level: d.status === "succeeded" ? "success" : d.status === "failed" ? "error" : "muted",
          message:
            d.status === "succeeded"
              ? `部署完成：v${d.version ?? "?"} ${d.kind === "rollback" ? "回滚" : d.kind === "recover" ? "恢复" : "发布"}成功`
              : d.status === "failed"
                ? `部署失败${d.errorCode ? `（${d.errorCode}）` : ""}：${d.errorMessage || "未知错误"}`
                : d.status === "rolled_back"
                  ? `已回滚${d.rollback?.toVersion ? `到 v${d.rollback.toVersion}` : ""}`
                  : "无变更（noop）",
        });
        onFinishedRef.current?.(d);
      }
    },
    [appendLine, mergeStages],
  );

  /* ---------- SSE（后端启用时） ---------- */
  const sseUrl = sseEnabled && resolvedDeployId ? deployEventsUrl(appId, resolvedDeployId) : null;
  const handleSseEvent = React.useCallback(
    (ev: import("@/lib/panels/deploy/types").DeployEvent) => {
      const line = eventToLogLine(ev);
      if (line) appendLine(line);
      if (ev.step && /step|stage|status|progress/.test(ev.kind || "")) {
        mergeStages([{ name: ev.step, status: ev.status, detail: ev.message, startedAt: ev.ts }]);
      }
      if (ev.status && ["succeeded", "failed", "rolled_back", "noop"].includes(ev.status)) {
        finishedRef.current = true;
        setFinished(true);
      }
      if (isTerminalEvent(ev) && !finishedRef.current) {
        finishedRef.current = true;
        setFinished(true);
      }
    },
    [appendLine, mergeStages],
  );
  // 保持 SSE 订阅直到面板关闭/组件卸载：即使轮询先看到终态，仍可接收服务端补发的步骤/日志事件。
  useDeployEventStream(sseUrl, {
    enabled: Boolean(sseUrl),
    onEvent: handleSseEvent,
    onModeChange: (m) => {
      if (m === "sse") setMode("sse");
      else if (!finishedRef.current) setMode("polling");
    },
  });

  /* ---------- 轮询兜底（始终可用；SSE 正常时降低频率但保留日志兜底） ---------- */
  const pollOnce = React.useCallback(async () => {
    setPolling(true);
    try {
      const detail = await getApp(appId);
      const found = pickDeployment(detail, {
        deployId: resolvedDeployId,
        since,
        kind,
      });
      if (found) {
        applyDeployment(found);
        // 运行日志：按版本拉取尾部，做差量追加。
        const ver = found.version || version || detail.app?.currentVersion || 0;
        try {
          const logs = await getAppLogs(appId, 200, ver || undefined);
          const all = Array.isArray(logs.lines) ? logs.lines : [];
          const prev = prevLogRef.current;
          let start = 0;
          if (prev.length > 0) {
            // 找到旧尾部序列在新数组中的位置，避免重复。
            const tail = prev[prev.length - 1];
            const idx = all.lastIndexOf(tail);
            if (idx >= 0) start = idx + 1;
            else if (all.length > prev.length) start = prev.length;
            else start = all.length;
          }
          const fresh = all.slice(start).filter((l) => l !== "");
          if (fresh.length > 0) {
            for (const l of fresh) {
              appendLine({ ts: new Date().toISOString(), kind: "log", level: /error|exception|fatal/i.test(l) ? "error" : "info", message: l });
            }
            prevLogRef.current = all;
          } else if (prev.length === 0 && all.length > 0) {
            prevLogRef.current = all;
          }
        } catch {
          /* 日志读取失败不阻断步骤显示 */
        }
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPolling(false);
    }
  }, [appId, resolvedDeployId, since, kind, version, applyDeployment, appendLine]);

  React.useEffect(() => {
    if (finished) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      if (cancelled) return;
      await pollOnce();
      if (!cancelled && !finishedRef.current) {
        timer = setTimeout(() => void tick(), mode === "sse" ? 3000 : 1200);
      }
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [pollOnce, mode, finished]);

  // 新的 deployId / since 变化时重置状态。
  React.useEffect(() => {
    prevLogRef.current = [];
    finishedRef.current = false;
    stepsRef.current = [];
    setSteps([]);
    setLines([]);
    setFinished(false);
    setError("");
    setResolvedDeployId(deployId || null);
    lastDepIdRef.current = deployId || "";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deployId, since]);

  const statusMeta = dep ? deployStatusMeta(dep.status) : { label: finished ? "已完成" : "同步中", tone: "cyan" as const };

  return (
    <div data-testid="deploy-live-log" className="glass-subtle relative overflow-hidden rounded-2xl border-cyan-400/20">
      <div className="pointer-events-none absolute inset-x-8 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/60 to-transparent" />
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="text-slate-400 hover:text-slate-200"
            onClick={() => setCollapsed((c) => !c)}
            aria-label={collapsed ? "展开" : "收起"}
          >
            {collapsed ? <ChevronRight className="size-4" /> : <ChevronDown className="size-4" />}
          </button>
          <span className="flex items-center gap-1.5 text-sm font-semibold text-slate-100">
            <TerminalSquare className="size-4 text-cyan-300" />
            {title || "实时部署日志"}
          </span>
          <StatusBadge meta={statusMeta} testId="deploy-live-log-status" />
          <span
            data-testid="deploy-live-log-mode"
            data-mode={mode}
            className={cn(
              "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium",
              mode === "sse"
                ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-300"
                : "border-sky-400/30 bg-sky-400/10 text-sky-300",
            )}
          >
            {mode === "sse" ? <Radio className="size-3" /> : <RefreshCw className={cn("size-3", polling && !finished && "animate-spin")} />}
            {mode === "sse" ? "实时推送 SSE" : finished ? "已同步（轮询兜底）" : "轮询同步（兜底）"}
          </span>
          {dep?.deployId ? <span className="mono text-[10.5px] text-slate-500">{dep.deployId}</span> : null}
          {dep?.version ? <span className="mono rounded border border-white/10 bg-white/[0.03] px-1.5 py-0.5 text-[10.5px] text-cyan-200">v{dep.version}</span> : null}
        </div>
        <div className="flex items-center gap-1.5">
          {finished && onClose ? (
            <Button type="button" variant="ghost" size="sm" data-testid="deploy-live-log-close" onClick={onClose}>
              <X className="size-3.5" /> 关闭
            </Button>
          ) : null}
          {!finished ? (
            <Button type="button" variant="ghost" size="sm" data-testid="deploy-live-log-refresh" onClick={() => void pollOnce()} disabled={polling}>
              <RefreshCw className={cn("size-3.5", polling && "animate-spin")} /> 刷新
            </Button>
          ) : null}
        </div>
      </div>

      {!collapsed ? (
        <div className="space-y-3 px-3.5 py-3">
          {/* 步骤时间线 */}
          <div data-testid="deploy-live-log-steps">
            <div className="mb-1.5 text-[10.5px] font-medium uppercase tracking-wide text-slate-500">步骤</div>
            {steps.length === 0 ? (
              <div className="text-xs text-slate-500">{finished ? "无步骤记录" : "等待部署步骤…"}</div>
            ) : (
              <ol className="flex flex-wrap items-center gap-1.5">
                {steps.map((s, i) => (
                  <li
                    key={`${s.key}-${i}`}
                    data-testid={`deploy-live-step-${s.name}`}
                    data-status={s.status || ""}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1 text-[11px]",
                      s.status === "failed"
                        ? "border-rose-400/30 bg-rose-500/[0.08] text-rose-100"
                        : s.status === "succeeded"
                          ? "border-emerald-400/25 bg-emerald-400/[0.06] text-emerald-100"
                          : "border-cyan-400/25 bg-cyan-400/[0.06] text-cyan-100",
                    )}
                  >
                    {stageIcon(s.status)}
                    <span className="font-medium">{stageLabel(s.name)}</span>
                    {typeof s.durationMs === "number" ? <span className="mono text-[10px] text-slate-400">{s.durationMs}ms</span> : null}
                  </li>
                ))}
              </ol>
            )}
            {dep?.errorCode || dep?.errorMessage || error ? (
              <div className="mt-2 rounded-lg border border-rose-400/25 bg-rose-500/[0.07] px-2.5 py-1.5 text-[11px] text-rose-100">
                {dep?.errorCode ? <span className="mono mr-1.5 rounded bg-rose-400/15 px-1 py-px text-[10px]">{dep.errorCode}</span> : null}
                {dep?.errorMessage || error}
              </div>
            ) : null}
          </div>

          {/* 日志输出 */}
          <div>
            <div className="mb-1.5 flex items-center justify-between text-[10.5px] text-slate-500">
              <span className="font-medium uppercase tracking-wide">日志输出（{lines.length} 行）</span>
              {dep?.startedAt ? <span>开始 {fmtTime(dep.startedAt)}</span> : null}
            </div>
            <pre
              data-testid="deploy-live-log-content"
              className="mono scrollbar-thin max-h-72 min-h-[96px] overflow-auto whitespace-pre-wrap break-all rounded-xl border border-white/[0.07] bg-black/35 p-3 text-[11px] leading-relaxed text-slate-200"
            >
              {lines.length === 0
                ? finished
                  ? "（无日志输出）"
                  : "等待日志输出…"
                : lines
                    .map((l) => `${fmtTime(l.ts).slice(11)} [${l.kind === "step" ? "STEP" : (l.level || "info").toUpperCase()}] ${l.message}`)
                    .join("\n")}
            </pre>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default DeployLiveLog;
