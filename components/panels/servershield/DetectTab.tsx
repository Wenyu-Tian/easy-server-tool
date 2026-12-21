"use client";

import * as React from "react";
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  EyeOff,
  GitBranch,
  History,
  Info,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Undo2,
  FileWarning,
  Lock,
  Bug,
  FolderSearch,
  KeyRound,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { shieldApi } from "@/lib/panels/servershield/api";
import type { DetectFinding, DetectIgnoredItem, DetectScanRecord, DetectSummary } from "@/lib/panels/servershield/types";
import {
  EmptyHint,
  ErrorBanner,
  InfoNote,
  LoadingBlock,
  Pill,
  SectionCard,
  SeverityBadge,
  formatTime,
  num,
  type TabProps,
} from "./common";

const DETECT_TYPES: { key: string; label: string; desc: string; icon: React.ReactNode }[] = [
  { key: "exposure", label: "暴露面检测", desc: "高危端口、Docker Socket、云元数据", icon: <Lock /> },
  { key: "weak-password", label: "弱口令与明文凭据", desc: "空密码、root 密码登录、配置文件明文密码", icon: <KeyRound /> },
  { key: "web-files", label: "敏感文件检查", desc: ".git/.env/备份文件/phpinfo 等", icon: <FolderSearch /> },
  { key: "baseline", label: "安全基线", desc: "复用系统加固未通过项", icon: <ShieldCheck /> },
  { key: "cron", label: "计划任务异常", desc: "curl|sh、base64 管道、/dev/tcp 等", icon: <Clock /> },
  { key: "malware", label: "恶意进程与文件", desc: "挖矿、反弹 shell、/tmp 可执行文件", icon: <Bug /> },
];

function scoreTone(score: number): { label: string; color: string; stroke: string; ring: string } {
  if (score >= 80) return { label: "安全", color: "text-emerald-300", stroke: "#34d399", ring: "stroke-emerald-400/20" };
  if (score >= 60) return { label: "有风险", color: "text-amber-300", stroke: "#fbbf24", ring: "stroke-amber-400/20" };
  return { label: "不安全", color: "text-rose-300", stroke: "#f43f5e", ring: "stroke-rose-400/20" };
}

function ScoreRing({ score, size = 132 }: { score: number; size?: number }) {
  const s = Math.max(0, Math.min(100, Math.round(score)));
  const tone = scoreTone(s);
  const r = (size - 14) / 2;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - s / 100);
  return (
    <div className="relative inline-flex items-center justify-center" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={9} className={tone.ring} />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          strokeWidth={9}
          strokeLinecap="round"
          stroke={tone.stroke}
          strokeDasharray={c}
          strokeDashoffset={offset}
          style={{ transition: "stroke-dashoffset 0.6s ease", filter: `drop-shadow(0 0 6px ${tone.stroke})` }}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className={cn("mono text-4xl font-semibold leading-none", tone.color)} data-testid="detect-score">
          {s}
        </span>
        <span className="mt-1 text-[10.5px] text-slate-500">健康分 / 100</span>
        <span className={cn("mt-0.5 text-[10.5px] font-medium", tone.color)}>{tone.label}</span>
      </div>
    </div>
  );
}

function normalizeIgnored(item: DetectIgnoredItem): { id: string; title: string; detail?: string; severity?: string; createdAt?: string; type?: string } {
  const f = item.finding;
  return {
    id: String(item.findingId || item.checkId || item.check_id || item.id || f?.id || ""),
    title: item.title || f?.title || item.checkId || item.check_id || item.findingId || "已忽略项",
    detail: item.detail || f?.detail,
    severity: item.severity || f?.severity,
    createdAt: item.createdAt || item.created_at,
    type: item.type || f?.type,
  };
}

export function DetectTab({ notify, refreshTick }: TabProps) {
  const [types, setTypes] = React.useState<string[]>(DETECT_TYPES.map((t) => t.key));
  const [running, setRunning] = React.useState<"run" | "dry" | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const [findings, setFindings] = React.useState<DetectFinding[]>([]);
  const [summary, setSummary] = React.useState<Partial<DetectSummary> | null>(null);
  const [lastRunAt, setLastRunAt] = React.useState<string>("");
  const [lastScanId, setLastScanId] = React.useState<string>("");
  const [isDryRunResult, setIsDryRunResult] = React.useState(false);

  const [ignored, setIgnored] = React.useState<DetectIgnoredItem[]>([]);
  const [ignoredLoading, setIgnoredLoading] = React.useState(false);
  const [ignoredError, setIgnoredError] = React.useState<string | null>(null);

  const [scans, setScans] = React.useState<DetectScanRecord[]>([]);
  const [scansLoading, setScansLoading] = React.useState(false);

  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [filter, setFilter] = React.useState<string>("all");

  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadLatest = React.useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoading(true);
    try {
      const res = await shieldApi.getDetectLatest();
      if (!mountedRef.current) return;
      setFindings(res.findings || []);
      setSummary(res.summary || null);
      setLastRunAt(res.startedAt || res.finishedAt || "");
      setLastScanId(res.scanId || "");
      setIsDryRunResult(Boolean(res.dryRun));
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      const st = err instanceof Error && "status" in err ? (err as { status?: number }).status : 0;
      if (st === 404 || st === 503) {
        // 尚无扫描记录 / 不可用：不报错
        setError(null);
      } else {
        setError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  const loadIgnored = React.useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setIgnoredLoading(true);
    setIgnoredError(null);
    try {
      const res = await shieldApi.getDetectIgnored();
      if (!mountedRef.current) return;
      const list = res.items || res.ignored || [];
      setIgnored(list);
    } catch (err) {
      if (!mountedRef.current) return;
      const st = err instanceof Error && "status" in err ? (err as { status?: number }).status : 0;
      if (st === 404) setIgnored([]);
      else setIgnoredError(errorMessage(err));
    } finally {
      if (mountedRef.current) setIgnoredLoading(false);
    }
  }, []);

  const loadScans = React.useCallback(async () => {
    setScansLoading(true);
    try {
      const res = await shieldApi.getDetectScans();
      if (!mountedRef.current) return;
      const list = res.items || res.scans || [];
      setScans(list.filter((s) => !s.kind || s.kind === "detect"));
    } catch {
      if (mountedRef.current) setScans([]);
    } finally {
      if (mountedRef.current) setScansLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadLatest();
    void loadIgnored();
    void loadScans();
  }, [loadLatest, loadIgnored, loadScans]);

  const firstTickRef = React.useRef(true);
  React.useEffect(() => {
    if (firstTickRef.current) {
      firstTickRef.current = false;
      return;
    }
    void loadLatest({ silent: true });
    void loadIgnored({ silent: true });
    void loadScans();
  }, [refreshTick, loadLatest, loadIgnored, loadScans]);

  const toggleType = (key: string) => {
    setTypes((prev) => (prev.includes(key) ? prev.filter((t) => t !== key) : [...prev, key]));
  };

  const runScan = async (dryRun: boolean) => {
    if (types.length === 0) {
      notify("请至少选择一项检测类型", "error");
      return;
    }
    setRunning(dryRun ? "dry" : "run");
    try {
      const res = await shieldApi.runDetect({ types, dryRun });
      if (!mountedRef.current) return;
      setFindings(res.findings || []);
      setSummary(res.summary || null);
      setLastRunAt(new Date().toISOString());
      setLastScanId(res.scanId || "");
      setIsDryRunResult(Boolean(dryRun || res.dryRun));
      const total = res.summary?.total ?? (res.findings || []).length;
      const high = num(res.summary?.high);
      if (dryRun) {
        notify(`预览完成：共发现 ${total} 项（高危 ${high} 项），未写入扫描记录`, "info");
      } else {
        notify(total > 0 ? `安全检测完成：发现 ${total} 项问题（高危 ${high} 项）` : "安全检测完成：未发现问题", total > 0 ? "info" : "success");
        void loadScans();
        void loadLatest({ silent: true });
      }
    } catch (err) {
      notify(`安全检测失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setRunning(null);
    }
  };

  const dismiss = async (f: DetectFinding) => {
    setBusyId(f.id);
    try {
      await shieldApi.dismissDetect(f.id);
      notify("已忽略该检测项，可在「已忽略项」中恢复", "success");
      setFindings((prev) => prev.filter((x) => x.id !== f.id));
      setSummary((prev) => (prev ? { ...prev, total: Math.max(0, num(prev.total) - 1) } : prev));
      await loadIgnored({ silent: true });
    } catch (err) {
      notify(`忽略失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const undismiss = async (id: string) => {
    setBusyId(`u:${id}`);
    try {
      await shieldApi.undismissDetect(id);
      notify("已恢复该检测项", "success");
      await Promise.all([loadIgnored({ silent: true }), loadLatest({ silent: true })]);
    } catch (err) {
      notify(`恢复失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const ignoredIds = React.useMemo(() => new Set(ignored.map((i) => normalizeIgnored(i).id).filter(Boolean)), [ignored]);
  const visibleFindings = React.useMemo(() => {
    if (filter === "all") return findings;
    return findings.filter((f) => (f.severity || "").toLowerCase() === filter);
  }, [findings, filter]);

  const counts = React.useMemo(() => {
    const c = { high: 0, medium: 0, low: 0, info: 0 };
    for (const f of findings) {
      const s = String(f.severity || "info").toLowerCase();
      if (s === "high" || s === "critical") c.high++;
      else if (s === "medium" || s === "warning") c.medium++;
      else if (s === "low") c.low++;
      else c.info++;
    }
    if (summary) {
      return {
        high: summary.high !== undefined ? num(summary.high) : c.high,
        medium: summary.medium !== undefined ? num(summary.medium) : c.medium,
        low: summary.low !== undefined ? num(summary.low) : c.low,
        info: summary.info !== undefined ? num(summary.info) : c.info,
      };
    }
    return c;
  }, [findings, summary]);

  const total = summary?.total !== undefined ? num(summary.total) : findings.length;
  const score = summary?.score !== undefined ? num(summary.score) : 100;

  const severityChips: { key: string; label: string; tone: "rose" | "amber" | "sky" | "slate"; count: number }[] = [
    { key: "high", label: "高危", tone: "rose", count: counts.high },
    { key: "medium", label: "中危", tone: "amber", count: counts.medium },
    { key: "low", label: "低危", tone: "sky", count: counts.low },
    { key: "info", label: "提示", tone: "slate", count: counts.info },
  ];

  return (
    <div className="space-y-3" data-testid="shield-detect-tab">
      {/* 扫描控制 */}
      <SectionCard
        tone="cyan"
        title="安全检测"
        subtitle="对宿主机做一次全面的只读体检：暴露面、弱口令、敏感文件、基线、计划任务与恶意进程"
        icon={<ScanSearch />}
        testId="detect-run-card"
        actions={
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8"
              disabled={Boolean(running)}
              onClick={() => void runScan(true)}
              data-testid="btn-detect-dryrun"
              title="仅预览检测结果，不写入扫描记录"
            >
              {running === "dry" ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
              仅预览
            </Button>
            <Button type="button" size="sm" variant="success" className="h-8" disabled={Boolean(running)} onClick={() => void runScan(false)} data-testid="btn-detect-run">
              {running === "run" ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
              开始检测
            </Button>
          </>
        }
      >
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3" data-testid="detect-types">
          {DETECT_TYPES.map((t) => {
            const checked = types.includes(t.key);
            return (
              <label
                key={t.key}
                className={cn(
                  "flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2.5 transition-all",
                  checked ? "border-cyan-400/35 bg-cyan-500/[0.08] text-slate-100" : "border-white/[0.08] bg-white/[0.02] text-slate-400 hover:border-white/[0.16]",
                )}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleType(t.key)}
                  className="mt-0.5 size-3.5 accent-cyan-400"
                  data-testid={`detect-type-${t.key}`}
                />
                <span className={cn("mt-0.5 shrink-0 [&_svg]:size-3.5", checked ? "text-cyan-300" : "text-slate-500")}>{t.icon}</span>
                <span className="min-w-0">
                  <span className="block text-xs font-medium">{t.label}</span>
                  <span className="mt-0.5 block text-[10.5px] leading-snug text-slate-500">{t.desc}</span>
                </span>
              </label>
            );
          })}
        </div>
        <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[10.5px] text-slate-500">
          <span>已选 {types.length} / {DETECT_TYPES.length} 类</span>
          <span>·</span>
          <button type="button" className="text-cyan-300 hover:underline" onClick={() => setTypes(DETECT_TYPES.map((t) => t.key))}>
            全选
          </button>
          <button type="button" className="text-cyan-400/70 hover:underline" onClick={() => setTypes([])}>
            清空
          </button>
        </div>
      </SectionCard>

      {error ? <ErrorBanner message={`读取最近检测结果失败：${error}`} onRetry={() => void loadLatest()} /> : null}

      {/* 评分 + summary */}
      <SectionCard
        tone="rose"
        title="最近检测结果"
        subtitle={
          lastRunAt ? (
            <>
              {isDryRunResult ? "预览结果（未保存）" : "最近一次扫描"} · {formatTime(lastRunAt)}
              {lastScanId ? <span className="mono"> · {lastScanId}</span> : null}
            </>
          ) : (
            "尚未执行安全检测"
          )
        }
        icon={<ShieldAlert />}
        testId="detect-result-card"
        actions={
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={() => void loadLatest({ silent: true })}>
            <RefreshCw className="size-3" />
            刷新
          </Button>
        }
      >
        {loading && !summary && findings.length === 0 ? (
          <LoadingBlock text="正在读取最近检测结果…" />
        ) : findings.length === 0 && !lastRunAt ? (
          <EmptyHint
            icon={<ScanSearch />}
            title="还没有检测结果"
            description="选择检测类型后点击「开始检测」，系统将对当前宿主机做一次全面的只读安全检查。"
            testId="detect-empty"
          />
        ) : (
          <div className="grid gap-4 md:grid-cols-[auto_minmax(0,1fr)]">
            <div className="flex flex-col items-center justify-center gap-2">
              <ScoreRing score={score} />
              <div className="text-[10.5px] text-slate-500">共 {total} 项发现</div>
            </div>
            <div className="min-w-0 space-y-3">
              <div className="flex flex-wrap gap-2" data-testid="detect-summary">
                {severityChips.map((c) => (
                  <button
                    key={c.key}
                    type="button"
                    onClick={() => setFilter((prev) => (prev === c.key ? "all" : c.key))}
                    data-testid={`detect-chip-${c.key}`}
                    data-active={filter === c.key ? "true" : "false"}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition-all",
                      c.tone === "rose" && "border-rose-400/30 bg-rose-500/10 text-rose-200",
                      c.tone === "amber" && "border-amber-400/30 bg-amber-500/10 text-amber-200",
                      c.tone === "sky" && "border-sky-400/30 bg-sky-500/10 text-sky-200",
                      c.tone === "slate" && "border-white/[0.1] bg-white/[0.04] text-slate-300",
                      filter === c.key && "ring-2 ring-cyan-400/50",
                    )}
                  >
                    {c.label}
                    <span className="mono rounded-full bg-black/25 px-1.5 py-px text-[10.5px]">{c.count}</span>
                  </button>
                ))}
                {filter !== "all" ? (
                  <button type="button" onClick={() => setFilter("all")} className="text-[11px] text-slate-400 hover:text-cyan-200">
                    显示全部
                  </button>
                ) : null}
              </div>
              <InfoNote tone="slate">
                评分仅作为安全态势参考：高危问题建议优先处理；误报可点击「忽略」，忽略项会在下方单独列出并可随时恢复。
              </InfoNote>
              <div className="flex flex-wrap gap-2 text-[11px] text-slate-500">
                <span className="inline-flex items-center gap-1">
                  <ShieldCheck className="size-3.5 text-emerald-400" />
                  修复建议：
                </span>
                <span>换用密钥登录并关闭密码认证</span>
                <span>·</span>
                <span>限制高危端口仅监听内网</span>
                <span>·</span>
                <span>清理站点敏感备份文件</span>
              </div>
            </div>
          </div>
        )}
      </SectionCard>

      {/* 发现列表 */}
      <SectionCard
        tone="rose"
        title="检测发现"
        subtitle={filter === "all" ? `共 ${findings.length} 项` : `筛选：${severityChips.find((c) => c.key === filter)?.label} · ${visibleFindings.length} 项`}
        icon={<AlertTriangle />}
        testId="detect-findings-card"
      >
        {findings.length === 0 ? (
          <EmptyHint
            icon={<ShieldCheck />}
            title={lastRunAt ? "未发现安全问题" : "暂无检测发现"}
            description={lastRunAt ? "当前主机未命中任何检测规则。" : "执行一次安全检测后，发现的问题会按严重级别列在这里。"}
            testId="detect-findings-empty"
          />
        ) : visibleFindings.length === 0 ? (
          <EmptyHint title="该级别下没有发现" testId="detect-findings-filter-empty" />
        ) : (
          <ul className="space-y-2" data-testid="detect-findings">
            {visibleFindings.map((f) => {
              const dismissed = ignoredIds.has(f.id);
              return (
                <li
                  key={f.id}
                  data-testid={`detect-finding-${f.id}`}
                  data-severity={f.severity || "info"}
                  className={cn(
                    "rounded-xl border p-3",
                    f.severity === "high" || f.severity === "critical"
                      ? "border-rose-400/25 bg-rose-500/[0.05]"
                      : f.severity === "medium"
                        ? "border-amber-400/20 bg-amber-500/[0.04]"
                        : "border-white/[0.07] bg-white/[0.02]",
                  )}
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <SeverityBadge severity={f.severity} />
                        {f.type ? <Pill tone="slate">{f.type}</Pill> : null}
                        {dismissed ? <Pill tone="slate">已忽略</Pill> : null}
                      </div>
                      <div className="mt-1.5 break-words text-[13px] font-medium text-slate-100">{f.title || "未命名发现"}</div>
                      {f.detail ? <div className="mt-1 break-words text-[11.5px] leading-relaxed text-slate-400">{f.detail}</div> : null}
                      {f.evidence ? (
                        <pre className="mono scrollbar-thin mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-white/[0.06] bg-[#050914]/80 px-2.5 py-1.5 text-[10.5px] leading-relaxed text-slate-300">
                          {typeof f.evidence === "string" ? f.evidence : JSON.stringify(f.evidence, null, 2)}
                        </pre>
                      ) : null}
                      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-slate-500">
                        {f.path ? (
                          <span className="inline-flex items-center gap-1">
                            <FileWarning className="size-3 text-slate-500" />
                            <span className="mono break-all text-slate-300">{f.path}</span>
                          </span>
                        ) : null}
                        {f.fix ? (
                          <span className="inline-flex items-start gap-1 text-emerald-200/80">
                            <Info className="mt-px size-3 shrink-0" />
                            <span>修复建议：{f.fix}</span>
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {f.dismissible !== false && !dismissed ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 px-2 text-[11px] text-slate-300"
                          disabled={busyId === f.id}
                          onClick={() => void dismiss(f)}
                          data-testid={`btn-detect-dismiss-${f.id}`}
                          title="忽略该检测项"
                        >
                          {busyId === f.id ? <Loader2 className="size-3 animate-spin" /> : <EyeOff className="size-3" />}
                          忽略
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </SectionCard>

      {/* 已忽略项 */}
      <SectionCard
        tone="default"
        title="已忽略项"
        subtitle="被忽略的检测项不会再次告警，可随时恢复"
        icon={<EyeOff />}
        testId="detect-ignored-card"
        actions={
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={() => void loadIgnored()} disabled={ignoredLoading}>
            <RefreshCw className={cn("size-3", ignoredLoading && "animate-spin")} />
            刷新
          </Button>
        }
      >
        {ignoredError ? <ErrorBanner className="mb-3" message={`读取已忽略项失败：${ignoredError}`} onRetry={() => void loadIgnored()} /> : null}
        {ignoredLoading && ignored.length === 0 ? (
          <LoadingBlock text="正在加载已忽略项…" />
        ) : ignored.length === 0 ? (
          <EmptyHint title="没有已忽略的检测项" description="在检测发现中点击「忽略」的项目会显示在这里。" testId="detect-ignored-empty" />
        ) : (
          <ul className="space-y-1.5" data-testid="detect-ignored">
            {ignored.map((raw) => {
              const it = normalizeIgnored(raw);
              return (
                <li key={it.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-xs">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    {it.severity ? <SeverityBadge severity={it.severity} /> : <Pill tone="slate">已忽略</Pill>}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-slate-200">{it.title}</span>
                      <span className="mono block text-[10.5px] text-slate-500">
                        {it.id}
                        {it.createdAt ? ` · ${formatTime(it.createdAt)}` : ""}
                      </span>
                    </span>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 shrink-0 px-2 text-[11px]"
                    disabled={busyId === `u:${it.id}`}
                    onClick={() => void undismiss(it.id)}
                    data-testid={`btn-detect-undismiss-${it.id}`}
                  >
                    {busyId === `u:${it.id}` ? <Loader2 className="size-3 animate-spin" /> : <Undo2 className="size-3" />}
                    恢复
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </SectionCard>

      {/* 历史 */}
      <SectionCard
        tone="violet"
        title="扫描历史"
        subtitle="最近的安全检测记录"
        icon={<History />}
        testId="detect-history-card"
        actions={
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={() => void loadScans()} disabled={scansLoading}>
            <RefreshCw className={cn("size-3", scansLoading && "animate-spin")} />
            刷新
          </Button>
        }
      >
        {scansLoading && scans.length === 0 ? (
          <LoadingBlock text="正在加载扫描历史…" />
        ) : scans.length === 0 ? (
          <EmptyHint title="暂无扫描历史" description="完成一次安全检测后，扫描记录会保存在这里。" testId="detect-scans-empty" />
        ) : (
          <ul className="space-y-1.5" data-testid="detect-scans">
            {scans.slice(0, 10).map((s) => {
              const sm = s.summary || {};
              return (
                <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-xs">
                  <div className="flex min-w-0 items-center gap-2">
                    <CheckCircle2 className={cn("size-3.5 shrink-0", s.status === "running" ? "text-cyan-300" : s.status === "failed" ? "text-rose-400" : "text-emerald-400")} />
                    <span className="mono truncate text-[11px] text-slate-300">{s.id}</span>
                    <Pill tone={s.status === "running" ? "cyan" : s.status === "failed" ? "rose" : "emerald"}>{s.status === "running" ? "进行中" : s.status === "failed" ? "失败" : s.status || "完成"}</Pill>
                  </div>
                  <div className="mono flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-slate-400">
                    <span>{formatTime(s.startedAt)}</span>
                    {s.id === lastScanId && lastRunAt ? <Pill tone="cyan">最近</Pill> : null}
                    {sm.total !== undefined || sm.high !== undefined ? (
                      <span>
                        共 {num(sm.total)} 项 · 高危 <span className="text-rose-300">{num(sm.high)}</span> · 中危 <span className="text-amber-300">{num(sm.medium)}</span>
                        {sm.score !== undefined ? ` · 得分 ${num(sm.score)}` : ""}
                      </span>
                    ) : s.findingsCount !== undefined ? (
                      <span>发现 {num(s.findingsCount)} 项</span>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </SectionCard>

      {running ? (
        <div className="pointer-events-none fixed bottom-6 left-1/2 z-40 -translate-x-1/2">
          <div className="glass-strong flex items-center gap-2 rounded-full px-4 py-2 text-xs text-slate-100 shadow-2xl">
            <Loader2 className="size-3.5 animate-spin text-cyan-300" />
            {running === "dry" ? "正在预览检测…" : "正在执行安全检测，可能需要数十秒…"}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default DetectTab;
