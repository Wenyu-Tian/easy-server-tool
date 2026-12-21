"use client";

import * as React from "react";
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  FileDiff,
  Hammer,
  History,
  Info,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  SkipForward,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { shieldApi } from "@/lib/panels/servershield/api";
import type {
  HardeningApplyResult,
  HardeningBackup,
  HardeningCheck,
  HardeningPlanResponse,
} from "@/lib/panels/servershield/types";
import {
  CodePre,
  ConfirmDialog,
  DiffView,
  EmptyHint,
  ErrorBanner,
  InfoNote,
  LoadingBlock,
  Pill,
  SectionCard,
  Th,
  Td,
  formatTime,
  num,
  riskLabel,
  type TabProps,
} from "./common";

const CATEGORY_LABEL: Record<string, string> = {
  ssh: "SSH",
  sysctl: "内核参数 sysctl",
  password: "密码策略",
  perms: "文件权限",
  audit: "日志审计",
  service: "服务与账号",
  mac: "强制访问控制 MAC",
  "auto-update": "自动更新",
  auto_update: "自动更新",
};

function statusMeta(status: string): { label: string; tone: "emerald" | "rose" | "slate" | "amber" | "cyan"; icon: React.ReactNode } {
  switch (status) {
    case "passed":
      return { label: "已加固", tone: "emerald", icon: <CheckCircle2 className="size-3.5" /> };
    case "failed":
      return { label: "未加固", tone: "rose", icon: <XCircle className="size-3.5" /> };
    case "unknown":
      return { label: "未知", tone: "slate", icon: <Info className="size-3.5" /> };
    case "skipped":
      return { label: "跳过", tone: "cyan", icon: <SkipForward className="size-3.5" /> };
    default:
      return { label: status || "未知", tone: "slate", icon: <Info className="size-3.5" /> };
  }
}

function riskTone(risk?: string): "rose" | "amber" | "sky" | "slate" {
  if (risk === "high") return "rose";
  if (risk === "medium") return "amber";
  if (risk === "low") return "sky";
  return "slate";
}

export function HardeningTab({ notify, refreshTick, platform }: TabProps) {
  const isWindows = String(platform || "").toLowerCase() === "windows";
  const [items, setItems] = React.useState<HardeningCheck[]>([]);
  const [summary, setSummary] = React.useState<{ passed: number; failed: number; total: number } | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const [cat, setCat] = React.useState("all");
  const [statusFilter, setStatusFilter] = React.useState("all");
  const [checked, setChecked] = React.useState<Set<string>>(() => new Set());
  const [expanded, setExpanded] = React.useState<string | null>(null);

  const [planOpen, setPlanOpen] = React.useState(false);
  const [planLoading, setPlanLoading] = React.useState(false);
  const [plan, setPlan] = React.useState<HardeningPlanResponse | null>(null);
  const [planError, setPlanError] = React.useState<string | null>(null);
  const [planIds, setPlanIds] = React.useState<string[]>([]);

  const [confirmApply, setConfirmApply] = React.useState(false);
  const [applyBusy, setApplyBusy] = React.useState(false);
  const [applyResult, setApplyResult] = React.useState<HardeningApplyResult | null>(null);

  const [backups, setBackups] = React.useState<HardeningBackup[]>([]);
  const [backupsLoading, setBackupsLoading] = React.useState(true);
  const [backupsError, setBackupsError] = React.useState<string | null>(null);
  const [rollbackTarget, setRollbackTarget] = React.useState<HardeningBackup | null>(null);
  const [rollbackBusy, setRollbackBusy] = React.useState<string | null>(null);
  const [rollbackNotice, setRollbackNotice] = React.useState<{ ok: boolean; text: string } | null>(null);

  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadChecks = React.useCallback(async (opts?: { silent?: boolean; refresh?: boolean }) => {
    if (!opts?.silent) setLoading(true);
    try {
      const res = await shieldApi.getHardeningChecks({ refresh: opts?.refresh });
      if (!mountedRef.current) return;
      const list = res.items || [];
      setItems(list);
      const passed = res.summary?.passed ?? list.filter((x) => x.status === "passed").length;
      const failed = res.summary?.failed ?? list.filter((x) => x.status === "failed").length;
      const total = res.summary?.total ?? list.length;
      setSummary({ passed: num(passed), failed: num(failed), total: num(total) });
      // 清理已不存在或不再可自动修复的勾选项
      setChecked((prev) => {
        const next = new Set<string>();
        for (const id of prev) {
          const it = list.find((x) => x.id === id);
          if (it && it.autoFix) next.add(id);
        }
        return next;
      });
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      const st = err instanceof Error && "status" in err ? (err as { status?: number }).status : 0;
      if (st === 404 || st === 503) {
        setItems([]);
        setSummary({ passed: 0, failed: 0, total: 0 });
        setError(null);
      } else {
        setError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  const loadBackups = React.useCallback(async () => {
    setBackupsLoading(true);
    setBackupsError(null);
    try {
      const res = await shieldApi.getHardeningBackups();
      if (!mountedRef.current) return;
      const list = res.items || res.backups || [];
      setBackups(list);
    } catch (err) {
      if (!mountedRef.current) return;
      const st = err instanceof Error && "status" in err ? (err as { status?: number }).status : 0;
      if (st === 404) setBackups([]);
      else setBackupsError(errorMessage(err));
    } finally {
      if (mountedRef.current) setBackupsLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadChecks();
    void loadBackups();
  }, [loadChecks, loadBackups]);

  const firstTickRef = React.useRef(true);
  React.useEffect(() => {
    if (firstTickRef.current) {
      firstTickRef.current = false;
      return;
    }
    void loadChecks({ silent: true, refresh: true });
    void loadBackups();
  }, [refreshTick, loadChecks, loadBackups]);

  const categories = React.useMemo(() => Array.from(new Set(items.map((i) => i.category).filter(Boolean))), [items]);

  const filtered = React.useMemo(() => {
    return items.filter((i) => {
      if (cat !== "all" && i.category !== cat) return false;
      if (statusFilter !== "all" && i.status !== statusFilter) return false;
      return true;
    });
  }, [items, cat, statusFilter]);

  const toggleCheck = (it: HardeningCheck) => {
    if (!it.autoFix) return;
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(it.id)) next.delete(it.id);
      else next.add(it.id);
      return next;
    });
  };

  const selectAllAutoFix = () => {
    const ids = filtered.filter((i) => i.autoFix && i.status !== "passed").map((i) => i.id);
    setChecked(new Set(ids));
  };

  /* 生成计划 */
  const openPlan = async () => {
    const ids = Array.from(checked);
    if (ids.length === 0) {
      notify("请先勾选需要加固的检查项（仅支持自动修复项）", "error");
      return;
    }
    setPlanOpen(true);
    setPlanLoading(true);
    setPlanError(null);
    setPlan(null);
    setPlanIds(ids);
    try {
      const res = await shieldApi.planHardening(ids);
      if (!mountedRef.current) return;
      setPlan(res && typeof res === "object" ? res : { items: [] });
    } catch (err) {
      if (mountedRef.current) setPlanError(errorMessage(err));
    } finally {
      if (mountedRef.current) setPlanLoading(false);
    }
  };

  /* 应用 */
  const applyPlan = async () => {
    setApplyBusy(true);
    try {
      const res = await shieldApi.applyHardening({ ids: planIds, confirm: true });
      if (!mountedRef.current) return;
      setApplyResult(res);
      setConfirmApply(false);
      setPlanOpen(false);
      const appliedCount = res.applied?.length ?? 0;
      const failedCount = res.failed?.length ?? 0;
      notify(failedCount > 0 ? `加固完成：成功 ${appliedCount} 项，失败 ${failedCount} 项` : `加固完成：已应用 ${appliedCount || planIds.length} 项`, failedCount > 0 ? "info" : "success");
      setChecked(new Set());
      await Promise.all([loadChecks({ silent: true, refresh: true }), loadBackups()]);
    } catch (err) {
      notify(`应用加固失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setApplyBusy(false);
    }
  };

  /* 回滚 */
  const doRollback = async (b: HardeningBackup) => {
    const id = b.id || b.backupId || "";
    if (!id) return;
    setRollbackBusy(id);
    setRollbackNotice(null);
    try {
      const res = await shieldApi.rollbackHardening(id);
      if (!mountedRef.current) return;
      const text = res?.message || `已从备份 ${id} 回滚`;
      setRollbackNotice({ ok: true, text });
      notify(text, "success");
      setRollbackTarget(null);
      await Promise.all([loadChecks({ silent: true, refresh: true }), loadBackups()]);
    } catch (err) {
      const msg = errorMessage(err);
      setRollbackNotice({ ok: false, text: msg });
      notify(`回滚失败：${msg}`, "error");
      setRollbackTarget(null);
    } finally {
      if (mountedRef.current) setRollbackBusy(null);
    }
  };

  const s = summary || {
    passed: items.filter((i) => i.status === "passed").length,
    failed: items.filter((i) => i.status === "failed").length,
    total: items.length,
  };
  const passedCount = num(s.passed);
  const failedCount = num(s.failed);
  const totalCount = Math.max(1, num(s.total));
  const pct = Math.min(100, Math.round((passedCount / totalCount) * 100));
  const selectedAuto = Array.from(checked).filter((id) => items.find((i) => i.id === id)?.autoFix).length;

  return (
    <div className="space-y-3" data-testid="shield-hardening-tab">
      {isWindows ? (
        <InfoNote tone="amber" testId="hardening-windows-note">
          当前为 Windows 宿主：系统加固检查项多数返回「未知」，自动修复不可用。
        </InfoNote>
      ) : null}

      {/* 摘要 */}
      <SectionCard
        tone="emerald"
        title="系统加固"
        subtitle="按 SSH、内核参数、密码策略、文件权限、审计、服务、MAC、自动更新分类检查并一键加固"
        icon={<Hammer />}
        testId="hardening-summary-card"
        actions={
          <>
            <Button type="button" size="sm" variant="ghost" className="h-8 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={() => void loadChecks({ refresh: true })} disabled={loading}>
              <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
              重新检查
            </Button>
            <Button type="button" size="sm" variant="success" className="h-8" onClick={() => void openPlan()} disabled={selectedAuto === 0} data-testid="btn-hardening-plan">
              <ClipboardList className="size-3.5" />
              生成加固计划（{selectedAuto}）
            </Button>
          </>
        }
      >
        {error ? <ErrorBanner className="mb-3" message={`读取加固检查项失败：${error}`} onRetry={() => void loadChecks()} /> : null}
        <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center" data-testid="hardening-summary">
          <div>
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className="mono text-3xl font-semibold text-emerald-300" data-testid="hardening-passed">
                {passedCount}
              </span>
              <span className="text-xs text-slate-500">项已加固</span>
              <span className="mono text-3xl font-semibold text-rose-300" data-testid="hardening-failed">
                {failedCount}
              </span>
              <span className="text-xs text-slate-500">项未加固</span>
              <span className="mono text-lg text-slate-300" data-testid="hardening-total">
                / {num(s.total)} 总计
              </span>
            </div>
            <div className="mt-3 h-2 overflow-hidden rounded-full bg-white/[0.07]">
              <div className="h-full rounded-full bg-gradient-to-r from-emerald-400 via-teal-400 to-cyan-400 transition-[width] duration-500" style={{ width: `${pct}%` }} />
            </div>
            <div className="mt-1.5 text-[10.5px] text-slate-500">加固完成度 {pct}% · 仅勾选「可自动修复」的未加固项进行批量加固</div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" className="h-8" onClick={selectAllAutoFix} disabled={!filtered.some((i) => i.autoFix && i.status !== "passed")} data-testid="btn-hardening-select-auto">
              <Wrench className="size-3.5" />
              选中当前可自动修复项
            </Button>
            <Button type="button" size="sm" variant="ghost" className="h-8 text-slate-400" onClick={() => setChecked(new Set())} disabled={checked.size === 0}>
              清空选择
            </Button>
          </div>
        </div>
      </SectionCard>

      {applyResult ? (
        <SectionCard
          tone="cyan"
          title="加固结果"
          subtitle={applyResult.ok === false ? "部分项目应用失败" : "本次加固执行结果"}
          icon={<CheckCircle2 />}
          testId="hardening-result-card"
          actions={
            applyResult.backupId ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 text-amber-200 hover:border-amber-400/50"
                disabled={rollbackBusy === applyResult.backupId}
                onClick={() => setRollbackTarget({ id: applyResult.backupId || "", createdAt: new Date().toISOString(), files: [] })}
                data-testid={`btn-hardening-rollback-${applyResult.backupId}`}
              >
                {rollbackBusy === applyResult.backupId ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
                回滚本次变更
              </Button>
            ) : null
          }
        >
          <div data-testid="hardening-result" className="space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
              <Pill tone="emerald">已应用 {applyResult.applied?.length ?? 0} 项</Pill>
              <Pill tone={(applyResult.failed?.length ?? 0) > 0 ? "rose" : "slate"}>失败 {applyResult.failed?.length ?? 0} 项</Pill>
              {applyResult.backupId ? (
                <span className="text-slate-400">
                  备份 ID：<span className="mono text-cyan-200">{applyResult.backupId}</span>
                </span>
              ) : null}
            </div>
            {applyResult.results && applyResult.results.length > 0 ? (
              <ul className="space-y-1">
                {applyResult.results.map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5 text-[11.5px]">
                    <Pill tone={r.status === "applied" || r.status === "ok" || r.status === "passed" ? "emerald" : r.status === "failed" ? "rose" : "slate"}>{r.status}</Pill>
                    <span className="mono text-slate-200">{r.id}</span>
                    {r.message ? <span className="min-w-0 flex-1 truncate text-slate-400" title={r.message}>{r.message}</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {Array.isArray(applyResult.failed) && applyResult.failed.length > 0 ? (
              <div className="rounded-lg border border-rose-400/20 bg-rose-500/[0.06] px-2.5 py-1.5 text-[11px] text-rose-200">
                失败项：
                {applyResult.failed
                  .map((f) => (typeof f === "string" ? f : `${f.id || ""}${f.message ? `: ${f.message}` : ""}`))
                  .join("；")}
              </div>
            ) : null}
          </div>
        </SectionCard>
      ) : null}

      {rollbackNotice ? (
        <InfoNote tone={rollbackNotice.ok ? "emerald" : "rose"} testId="hardening-rollback-notice">
          {rollbackNotice.text}
        </InfoNote>
      ) : null}

      {/* 分类筛选 + 检查项 */}
      <SectionCard
        tone="cyan"
        title="加固检查项"
        subtitle={filtered.length === items.length ? `共 ${items.length} 项` : `筛选结果 ${filtered.length} / ${items.length} 项`}
        icon={<ShieldCheck />}
        testId="hardening-checks-card"
      >
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <div className="scrollbar-thin flex max-w-full items-center gap-1 overflow-x-auto">
            <button
              type="button"
              onClick={() => setCat("all")}
              className={cn(
                "shrink-0 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-all",
                cat === "all" ? "border-cyan-400/45 bg-cyan-500/15 text-cyan-100" : "border-white/[0.08] bg-white/[0.02] text-slate-400 hover:text-slate-200",
              )}
              data-testid="hardening-cat-all"
            >
              全部 <span className="mono text-[10px] opacity-70">{items.length}</span>
            </button>
            {categories.map((c) => {
              const list = items.filter((i) => i.category === c);
              const fail = list.filter((i) => i.status === "failed").length;
              return (
                <button
                  key={c}
                  type="button"
                  onClick={() => setCat(c)}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-all",
                    cat === c ? "border-cyan-400/45 bg-cyan-500/15 text-cyan-100" : "border-white/[0.08] bg-white/[0.02] text-slate-400 hover:text-slate-200",
                  )}
                  data-testid={`hardening-cat-${c}`}
                >
                  {CATEGORY_LABEL[c] || c}
                  <span className="mono text-[10px] opacity-70">{list.length}</span>
                  {fail > 0 ? <span className="mono rounded-full bg-rose-500/20 px-1 text-[10px] text-rose-200">{fail}</span> : null}
                </button>
              );
            })}
          </div>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            data-testid="hardening-status-filter"
            aria-label="按状态筛选"
            className="ml-auto h-8 rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-2 text-xs text-slate-200 focus:border-cyan-400/65 focus:outline-none"
          >
            <option value="all">全部状态</option>
            <option value="passed">已加固</option>
            <option value="failed">未加固</option>
            <option value="unknown">未知</option>
            <option value="skipped">跳过</option>
          </select>
        </div>

        {loading && items.length === 0 ? (
          <LoadingBlock text="正在检查系统加固状态…" testId="hardening-loading" />
        ) : filtered.length === 0 ? (
          <EmptyHint
            icon={<Hammer />}
            title={items.length === 0 ? "暂无加固检查项" : "没有符合条件的检查项"}
            description={items.length === 0 ? "当前环境不支持系统加固检查，或接口暂不可用。" : "请调整分类或状态筛选。"}
            testId="hardening-empty"
          />
        ) : (
          <div className="space-y-2" data-testid="hardening-checks">
            {filtered.map((it) => {
              const sm = statusMeta(it.status);
              const isChecked = checked.has(it.id);
              const isOpen = expanded === it.id;
              const canSelect = Boolean(it.autoFix) && it.status !== "passed";
              return (
                <div
                  key={it.id}
                  data-testid={`hardening-check-${it.id}`}
                  data-status={it.status}
                  data-auto-fix={it.autoFix ? "1" : "0"}
                  className={cn(
                    "rounded-xl border transition-all",
                    isChecked
                      ? "border-cyan-400/40 bg-cyan-500/[0.07]"
                      : it.status === "failed"
                        ? "border-rose-400/20 bg-rose-500/[0.035]"
                        : it.status === "passed"
                          ? "border-emerald-400/15 bg-emerald-500/[0.025]"
                          : "border-white/[0.07] bg-white/[0.02]",
                  )}
                >
                  <div className="flex items-start gap-2.5 p-3">
                    <input
                      type="checkbox"
                      checked={isChecked}
                      disabled={!canSelect}
                      onChange={() => toggleCheck(it)}
                      className="mt-0.5 size-3.5 shrink-0 accent-cyan-400 disabled:opacity-30"
                      data-testid={`hardening-check-box-${it.id}`}
                      aria-label={`选择加固 ${it.title}`}
                      title={!it.autoFix ? "该项不支持自动修复" : it.status === "passed" ? "已加固，无需选择" : "勾选以加入加固计划"}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-medium text-slate-100">{it.title}</span>
                        <Pill tone="slate">{CATEGORY_LABEL[it.category] || it.category}</Pill>
                        {it.risk ? <Pill tone={riskTone(it.risk)}>{riskLabel(it.risk)}</Pill> : null}
                        <span
                          className={cn(
                            "inline-flex items-center gap-1 rounded-full border px-2 py-px text-[10.5px] font-medium",
                            sm.tone === "emerald" && "border-emerald-400/35 bg-emerald-500/12 text-emerald-200",
                            sm.tone === "rose" && "border-rose-400/35 bg-rose-500/12 text-rose-200",
                            sm.tone === "amber" && "border-amber-400/35 bg-amber-500/12 text-amber-200",
                            sm.tone === "cyan" && "border-cyan-400/35 bg-cyan-500/12 text-cyan-200",
                            sm.tone === "slate" && "border-white/[0.12] bg-white/[0.04] text-slate-300",
                          )}
                          data-testid={`hardening-check-status-${it.id}`}
                        >
                          {sm.icon}
                          {sm.label}
                        </span>
                        {it.autoFix ? <Pill tone="cyan">可自动修复</Pill> : <Pill tone="slate">需手动处理</Pill>}
                      </div>
                      {it.desc ? <div className="mt-1 text-[11.5px] leading-relaxed text-slate-400">{it.desc}</div> : null}
                      <div className="mt-1.5 grid gap-1.5 text-[11px] sm:grid-cols-2">
                        <div className="rounded-lg border border-rose-400/15 bg-rose-500/[0.05] px-2 py-1">
                          <span className="text-slate-500">当前：</span>
                          <span className="mono break-all text-rose-200">{it.current !== undefined && it.current !== "" ? String(it.current) : "—"}</span>
                        </div>
                        <div className="rounded-lg border border-emerald-400/15 bg-emerald-500/[0.05] px-2 py-1">
                          <span className="text-slate-500">期望：</span>
                          <span className="mono break-all text-emerald-200">{it.expected !== undefined && it.expected !== "" ? String(it.expected) : "—"}</span>
                        </div>
                      </div>
                      {it.requires || it.note || it.profile ? (
                        <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[10.5px] text-slate-500">
                          {it.requires ? <span>依赖：{it.requires}</span> : null}
                          {it.profile ? <span>配置：{it.profile}</span> : null}
                          {it.note ? <span>{it.note}</span> : null}
                        </div>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      className="mt-0.5 shrink-0 rounded-md p-1 text-slate-500 hover:bg-white/[0.06] hover:text-slate-200"
                      onClick={() => setExpanded(isOpen ? null : it.id)}
                      aria-label={isOpen ? "收起详情" : "展开详情"}
                      aria-expanded={isOpen}
                    >
                      {isOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
                    </button>
                  </div>
                  {isOpen ? (
                    <div className="border-t border-white/[0.06] px-3 py-2.5 text-[11px] text-slate-400">
                      <div className="mono mb-1 text-[10.5px] text-slate-500">检查项 ID：{it.id} · 当前状态：{it.status}</div>
                      <div>
                        {it.autoFix
                          ? "勾选后点击「生成加固计划」，可在预览中确认将写入的文件内容 / 执行的命令，再确认应用。应用前会自动备份涉及文件。"
                          : "该项不支持自动修复：请参考「期望」值按提示手动调整对应的系统配置。"}
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </SectionCard>

      {/* 备份列表 */}
      <SectionCard
        tone="amber"
        title="加固备份"
        subtitle="每次应用加固前的文件备份，可一键回滚"
        icon={<Archive />}
        testId="hardening-backups-card"
        actions={
          <Button type="button" size="sm" variant="ghost" className="h-8 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={() => void loadBackups()} disabled={backupsLoading}>
            <RefreshCw className={cn("size-3.5", backupsLoading && "animate-spin")} />
            刷新
          </Button>
        }
      >
        {backupsError ? <ErrorBanner className="mb-3" message={`读取备份列表失败：${backupsError}`} onRetry={() => void loadBackups()} /> : null}
        {backupsLoading && backups.length === 0 ? (
          <LoadingBlock text="正在读取备份列表…" />
        ) : backups.length === 0 ? (
          <EmptyHint icon={<Archive />} title="暂无加固备份" description="应用系统加固后会自动备份涉及的文件，并在此处提供回滚入口。" testId="hardening-backups-empty" />
        ) : (
          <div className="scrollbar-thin max-w-full overflow-x-auto" data-testid="hardening-backups">
            <table className="w-full min-w-[520px] border-separate border-spacing-0 text-left text-xs">
              <thead>
                <tr>
                  <th className="whitespace-nowrap border-b border-white/[0.08] px-2.5 py-2 text-[11px] font-medium uppercase tracking-wide text-slate-500">备份 ID</th>
                  <th className="whitespace-nowrap border-b border-white/[0.08] px-2.5 py-2 text-[11px] font-medium uppercase tracking-wide text-slate-500">时间</th>
                  <th className="whitespace-nowrap border-b border-white/[0.08] px-2.5 py-2 text-[11px] font-medium uppercase tracking-wide text-slate-500">包含文件</th>
                  <th className="whitespace-nowrap border-b border-white/[0.08] px-2.5 py-2 text-right text-[11px] font-medium uppercase tracking-wide text-slate-500">操作</th>
                </tr>
              </thead>
              <tbody>
                {backups.map((b, idx) => {
                  const id = b.id || b.backupId || `backup-${idx}`;
                  return (
                    <tr key={id} data-testid={`hardening-backup-${idx}`}>
                      <td className="mono border-b border-white/[0.05] px-2.5 py-2 text-slate-100">{id}</td>
                      <td className="mono whitespace-nowrap border-b border-white/[0.05] px-2.5 py-2 text-slate-400">{formatTime(b.createdAt)}</td>
                      <td className="max-w-[260px] truncate border-b border-white/[0.05] px-2.5 py-2 text-slate-400">
                        {Array.isArray(b.files) && b.files.length > 0 ? b.files.join(", ") : b.prefix || b.kind || b.path || "—"}
                      </td>
                      <td className="border-b border-white/[0.05] px-2.5 py-2">
                        <div className="flex justify-end">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 px-2 text-[11px] text-amber-200 hover:border-amber-400/50"
                            disabled={Boolean(rollbackBusy)}
                            onClick={() => setRollbackTarget(b)}
                            data-testid={`btn-hardening-rollback-${id}`}
                          >
                            {rollbackBusy === id ? <Loader2 className="size-3 animate-spin" /> : <RotateCcw className="size-3" />}
                            回滚
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>

      {/* 加固计划对话框 */}
      <Dialog open={planOpen} onOpenChange={(v) => (!applyBusy ? setPlanOpen(v) : undefined)}>
        <DialogContent className="max-w-3xl" data-testid="hardening-plan-dialog">
          <DialogHeader>
            <div className="flex items-center gap-2.5">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-cyan-400/30 bg-cyan-500/12 text-cyan-300">
                <ClipboardList className="size-4" />
              </span>
              <div>
                <DialogTitle>系统加固计划</DialogTitle>
                <DialogDescription>以下为将写入的文件内容与将执行的命令预览（尚未执行）。确认后才会应用。</DialogDescription>
              </div>
            </div>
          </DialogHeader>
          <DialogBody className="space-y-3">
            {planLoading ? (
              <LoadingBlock text="正在生成加固计划…" />
            ) : planError ? (
              <ErrorBanner message={`生成加固计划失败：${planError}`} onRetry={() => void openPlan()} />
            ) : !plan ? (
              <EmptyHint title="暂无计划内容" />
            ) : (
              <>
                {plan.requiresReboot ? <InfoNote tone="amber">本计划部分项目需要重启系统后生效，请选择合适的时间窗口。</InfoNote> : null}
                {(plan.items || []).length === 0 ? (
                  <EmptyHint title="没有可应用的项目" description="所选检查项未生成任何加固动作。" />
                ) : (
                  <div className="space-y-2.5">
                    {(plan.items || []).map((it) => (
                      <div key={it.id} className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-3" data-testid={`hardening-plan-item-${it.id}`}>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <CheckCircle2 className="size-3.5 text-cyan-300" />
                          <span className="text-xs font-medium text-slate-100">{it.title || it.id}</span>
                          <span className="mono rounded bg-white/[0.06] px-1.5 py-px text-[10px] text-slate-400">{it.id}</span>
                        </div>
                        {it.riskNote ? <div className="mt-1.5 rounded-lg border border-amber-400/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">风险提示：{it.riskNote}</div> : null}
                        <div className="mt-2 space-y-2">
                          {(it.actions || []).map((a, i) => (
                            <div key={i} className="rounded-lg border border-white/[0.06] bg-[#050914]/60 p-2.5">
                              <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                                <Pill tone={a.type === "cmd" ? "amber" : "cyan"}>{a.type === "cmd" ? "执行命令" : "写入文件"}</Pill>
                                {a.path ? <span className="mono break-all text-slate-200">{a.path}</span> : null}
                                {a.description ? <span className="text-slate-400">{a.description}</span> : null}
                              </div>
                              {a.type === "cmd" ? (
                                <CodePre text={a.command || a.preview || ""} maxHeight="max-h-40" />
                              ) : a.preview && a.preview.includes("@@") ? (
                                <DiffView diff={a.preview} />
                              ) : (
                                <CodePre text={a.preview || a.content || ""} maxHeight="max-h-56" />
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {plan.combinedSysctlPreview ? (
                  <div>
                    <div className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-medium text-slate-300">
                      <FileDiff className="size-3.5 text-cyan-300" />
                      合并的 sysctl 配置预览
                    </div>
                    <DiffView diff={plan.combinedSysctlPreview} testId="hardening-sysctl-preview" />
                  </div>
                ) : null}
                <InfoNote tone="amber">
                  应用前会自动备份涉及文件；应用后将自动重新检查。若出现异常可在「加固备份」中一键回滚。
                </InfoNote>
              </>
            )}
          </DialogBody>
          <DialogFooter>
            <Button type="button" size="sm" variant="outline" onClick={() => setPlanOpen(false)} disabled={applyBusy}>
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              variant="success"
              disabled={planLoading || !plan || (plan.items || []).length === 0 || applyBusy}
              onClick={() => setConfirmApply(true)}
              data-testid="btn-hardening-apply"
            >
              <Play className="size-3.5" />
              应用加固计划
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 二次确认 */}
      <ConfirmDialog
        open={confirmApply}
        onOpenChange={(v) => (!applyBusy ? setConfirmApply(v) : undefined)}
        title="确认应用加固计划？"
        description={
          <>
            将修改 <span className="mono text-cyan-200">{planIds.length}</span> 项系统加固配置（SSH drop-in、sysctl、文件权限等），修改前会自动备份。请确认你了解每项变更的影响。
          </>
        }
        confirmText="确认加固"
        destructive={false}
        busy={applyBusy}
        onConfirm={applyPlan}
        dialogTestId="hardening-confirm-dialog"
        confirmTestId="btn-hardening-confirm"
        cancelTestId="btn-hardening-confirm-cancel"
      />

      {/* 回滚确认 */}
      <ConfirmDialog
        open={Boolean(rollbackTarget)}
        onOpenChange={(v) => (!v ? setRollbackTarget(null) : undefined)}
        title="回滚加固变更？"
        description={
          rollbackTarget ? (
            <>
              将使用备份 <span className="mono text-amber-200">{rollbackTarget.id || rollbackTarget.backupId}</span> 还原被修改的文件。
            </>
          ) : undefined
        }
        confirmText="确认回滚"
        busy={Boolean(rollbackTarget && rollbackBusy === (rollbackTarget.id || rollbackTarget.backupId))}
        onConfirm={async () => {
          if (rollbackTarget) await doRollback(rollbackTarget);
        }}
        dialogTestId="hardening-rollback-dialog"
        confirmTestId="btn-hardening-rollback-confirm"
      />
    </div>
  );
}

export default HardeningTab;
