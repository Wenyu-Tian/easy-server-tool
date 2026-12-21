"use client";

import * as React from "react";
import {
  Activity,
  AlertTriangle,
  Ban,
  Bell,
  CheckCircle2,
  Clock,
  EyeOff,
  FileWarning,
  FolderSearch,
  History,
  Info,
  Loader2,
  Play,
  RefreshCw,
  Save,
  ScanSearch,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Skull,
  Wifi,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { shieldApi } from "@/lib/panels/servershield/api";
import type { IntrusionEvent, IntrusionScanResponse, IntrusionStatus, IntrusionWhitelist } from "@/lib/panels/servershield/types";
import {
  ConfirmDialog,
  EmptyHint,
  ErrorBanner,
  Field,
  InfoNote,
  JsonPre,
  LoadingBlock,
  Pill,
  SectionCard,
  SeverityBadge,
  TableWrap,
  Td,
  Th,
  Toggle,
  formatTime,
  joinList,
  num,
  parseList,
  toText,
  type TabProps,
} from "./common";

type FilterKey = "all" | "open" | "resolved" | "ignored";

/* ---------------- 事件解析辅助 ---------------- */

const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;

function evidenceText(e: IntrusionEvent["evidence"]): string {
  if (e === undefined || e === null || e === "") return "";
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

function extractIp(e: IntrusionEvent): string {
  // 优先结构化字段
  const ev = e.evidence;
  if (ev && typeof ev === "object") {
    const rec = ev as Record<string, unknown>;
    for (const k of ["ip", "srcIp", "remoteIp", "addr"]) {
      if (typeof rec[k] === "string" && /^[0-9a-fA-F:.]+$/.test(rec[k] as string)) return rec[k] as string;
    }
  }
  const text = [evidenceText(ev), e.detail || "", e.title || ""].join(" ");
  // 优先取 evidence 中 IP
  const fromEvidence = evidenceText(ev).match(IPV4_RE);
  if (fromEvidence && fromEvidence.length > 0) return fromEvidence[0];
  const m = text.match(/IP[：:\s]*([0-9a-fA-F:.]+)/i);
  if (m) return m[1];
  const all = text.match(IPV4_RE);
  return all && all.length > 0 ? all[0] : "";
}

function extractPid(e: IntrusionEvent): number | null {
  const ev = e.evidence;
  if (ev && typeof ev === "object") {
    const rec = ev as Record<string, unknown>;
    const pid = Number(rec.pid);
    if (Number.isInteger(pid) && pid > 0) return pid;
  }
  const text = [evidenceText(ev), e.detail || "", e.title || ""].join(" ");
  const m = text.match(/pid[=:：\s]*(\d+)/i);
  if (m) {
    const pid = Number(m[1]);
    if (Number.isInteger(pid) && pid > 0) return pid;
  }
  return null;
}

function eventState(e: IntrusionEvent): "open" | "resolved" | "ignored" {
  const raw = e.handled;
  if (typeof raw === "boolean") return raw ? "resolved" : "open";
  const s = String(raw || e.status || "open").toLowerCase();
  if (s === "resolved" || s === "handled" || s === "done" || s === "已处理") return "resolved";
  if (s === "ignored" || s === "ignore" || s === "已忽略") return "ignored";
  return "open";
}

function typeLabel(type: string): string {
  const map: Record<string, string> = {
    file: "文件完整性",
    file_change: "文件变更",
    file_integrity: "文件完整性",
    account: "账号异常",
    suid: "SUID/SGID",
    process: "可疑进程",
    network: "网络外联",
    persistence: "持久化",
  };
  return map[type] || type || "安全事件";
}

function normalizeList(v?: string[] | string | null): string[] {
  if (Array.isArray(v)) return v.filter(Boolean);
  if (typeof v === "string") return parseList(v);
  return [];
}

export function IntrusionTab({ notify, refreshTick }: TabProps) {
  const [status, setStatus] = React.useState<IntrusionStatus | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [toggleBusy, setToggleBusy] = React.useState(false);

  const [events, setEvents] = React.useState<IntrusionEvent[]>([]);
  const [eventsLoading, setEventsLoading] = React.useState(true);
  const [eventsError, setEventsError] = React.useState<string | null>(null);
  const [filter, setFilter] = React.useState<FilterKey>("all");

  const [scanning, setScanning] = React.useState(false);
  const [scanError, setScanError] = React.useState<string | null>(null);
  const [scanResult, setScanResult] = React.useState<IntrusionScanResponse | null>(null);
  const [scanAt, setScanAt] = React.useState("");

  const [rowBusy, setRowBusy] = React.useState<string | null>(null);
  const [confirmBlock, setConfirmBlock] = React.useState<{ ev: IntrusionEvent; ip: string } | null>(null);
  const [confirmKill, setConfirmKill] = React.useState<{ ev: IntrusionEvent; pid: number } | null>(null);
  const [actionResult, setActionResult] = React.useState<{ ok: boolean; text: string } | null>(null);

  /* 白名单 */
  const [wlPaths, setWlPaths] = React.useState("");
  const [wlProcesses, setWlProcesses] = React.useState("");
  const [wlIps, setWlIps] = React.useState("");
  const [wlLoading, setWlLoading] = React.useState(true);
  const [wlError, setWlError] = React.useState<string | null>(null);
  const [wlBusy, setWlBusy] = React.useState(false);

  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadStatus = React.useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoading(true);
    try {
      const res = await shieldApi.getIntrusionStatus();
      if (!mountedRef.current) return;
      setStatus(res);
      if (Array.isArray(res.events) && res.events.length > 0) {
        setEvents((prev) => {
          // 合并状态接口里的最近 50 条事件（保留接口返回顺序）
          const combined = [...res.events!, ...prev];
          const seen = new Set<string>();
          return combined.filter((e) => {
            if (!e.id || seen.has(e.id)) return false;
            seen.add(e.id);
            return true;
          });
        });
      }
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      const st = err instanceof Error && "status" in err ? (err as { status?: number }).status : 0;
      if (st === 404 || st === 503) {
        setStatus((prev) => prev ?? { enabled: false, watchedPaths: [] });
        setError(null);
      } else {
        setError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  const loadEvents = React.useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setEventsLoading(true);
    try {
      const res = await shieldApi.getIntrusionEvents({ pageSize: 100 });
      if (!mountedRef.current) return;
      const list = res.items || res.events || [];
      setEvents(list);
      setEventsError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      const st = err instanceof Error && "status" in err ? (err as { status?: number }).status : 0;
      if (st === 404) {
        setEvents([]);
      } else {
        setEventsError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current) setEventsLoading(false);
    }
  }, []);

  const loadWhitelist = React.useCallback(async () => {
    setWlLoading(true);
    setWlError(null);
    try {
      const res = await shieldApi.getIntrusionWhitelist();
      if (!mountedRef.current) return;
      const wl: IntrusionWhitelist = res || {};
      // 兼容数组/字符串/items 三种形态
      const paths = normalizeList(wl.paths ?? wl.path);
      const processes = normalizeList(wl.processes ?? wl.process);
      const ips = normalizeList(wl.ips ?? wl.ip);
      if (Array.isArray(wl.items)) {
        for (const it of wl.items) {
          const t = String(it.type || "").toLowerCase();
          const v = String(it.value || "").trim();
          if (!v) continue;
          if (t.startsWith("path") && !paths.includes(v)) paths.push(v);
          else if (t.startsWith("proc") && !processes.includes(v)) processes.push(v);
          else if (t.startsWith("ip") && !ips.includes(v)) ips.push(v);
        }
      }
      setWlPaths(joinList(paths));
      setWlProcesses(joinList(processes));
      setWlIps(joinList(ips));
    } catch (err) {
      if (!mountedRef.current) return;
      const st = err instanceof Error && "status" in err ? (err as { status?: number }).status : 0;
      if (st === 404) {
        setWlPaths("");
        setWlProcesses("");
        setWlIps("");
      } else {
        setWlError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current) setWlLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadStatus();
    void loadEvents();
    void loadWhitelist();
  }, [loadStatus, loadEvents, loadWhitelist]);

  const firstTickRef = React.useRef(true);
  React.useEffect(() => {
    if (firstTickRef.current) {
      firstTickRef.current = false;
      return;
    }
    void loadStatus({ silent: true });
    void loadEvents({ silent: true });
  }, [refreshTick, loadStatus, loadEvents]);

  /* 启用开关 */
  const toggleEnabled = async (next: boolean) => {
    const prev = Boolean(status?.enabled);
    setStatus((s) => ({ ...(s || { watchedPaths: [] }), enabled: next }));
    setToggleBusy(true);
    try {
      await shieldApi.putSettings({ intrusion_enabled: next });
      notify(next ? "入侵防御已开启" : "入侵防御已关闭", next ? "success" : "info");
      void loadStatus({ silent: true });
    } catch (err) {
      setStatus((s) => ({ ...(s || { watchedPaths: [] }), enabled: prev }));
      notify(`切换入侵防御开关失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setToggleBusy(false);
    }
  };

  /* 立即巡检 */
  const runScan = async () => {
    setScanning(true);
    setScanError(null);
    setActionResult(null);
    try {
      const res = await shieldApi.runIntrusionScan(false);
      if (!mountedRef.current) return;
      setScanResult(res);
      setScanAt(new Date().toISOString());
      const evCount = res.eventsCount ?? res.newEvents ?? res.events?.length;
      if (res.baselineCreated) {
        notify("已生成文件完整性基线，后续巡检将对比变化", "success");
      } else if (typeof evCount === "number") {
        notify(evCount > 0 ? `巡检完成：发现 ${evCount} 条异常事件` : "巡检完成：未发现异常", evCount > 0 ? "info" : "success");
      } else {
        notify(res.message || "巡检完成", "success");
      }
      await Promise.all([loadEvents({ silent: true }), loadStatus({ silent: true })]);
    } catch (err) {
      const msg = errorMessage(err);
      setScanError(msg);
      notify(`巡检失败：${msg}`, "error");
    } finally {
      if (mountedRef.current) setScanning(false);
    }
  };

  /* 事件处理 */
  const handleEvent = async (ev: IntrusionEvent, action: "ignore" | "resolved") => {
    setRowBusy(`${action}:${ev.id}`);
    try {
      await shieldApi.handleIntrusionEvent(ev.id, action);
      notify(action === "ignore" ? "已忽略该事件" : "已标记为已处理", "success");
      setEvents((prev) => prev.map((e) => (e.id === ev.id ? { ...e, handled: action } : e)));
      void loadEvents({ silent: true });
    } catch (err) {
      notify(`操作失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setRowBusy(null);
    }
  };

  const doBlock = async (ev: IntrusionEvent, ip: string) => {
    setRowBusy(`block:${ev.id}`);
    try {
      await shieldApi.respondIntrusion({ type: "block_ip", ip });
      notify(`已封禁 IP ${ip}`, "success");
      setConfirmBlock(null);
      setActionResult({ ok: true, text: `已封禁 IP ${ip}（事件 ${ev.id} 已处理）` });
      await Promise.all([loadEvents({ silent: true }), loadStatus({ silent: true })]);
    } catch (err) {
      notify(`封禁失败：${errorMessage(err)}`, "error");
      setConfirmBlock(null);
    } finally {
      if (mountedRef.current) setRowBusy(null);
    }
  };

  const doKill = async (ev: IntrusionEvent, pid: number) => {
    setRowBusy(`kill:${ev.id}`);
    try {
      await shieldApi.respondIntrusion({ type: "kill_process", pid, confirm: true });
      notify(`已结束进程 PID ${pid}`, "success");
      setConfirmKill(null);
      setActionResult({ ok: true, text: `已结束进程 PID ${pid}（事件 ${ev.id} 已处理）` });
      await Promise.all([loadEvents({ silent: true }), loadStatus({ silent: true })]);
    } catch (err) {
      notify(`结束进程失败：${errorMessage(err)}`, "error");
      setConfirmKill(null);
    } finally {
      if (mountedRef.current) setRowBusy(null);
    }
  };

  /* 保存白名单 */
  const saveWhitelist = async () => {
    setWlBusy(true);
    setWlError(null);
    try {
      const body = {
        path: parseList(wlPaths),
        process: parseList(wlProcesses),
        ip: parseList(wlIps),
      };
      await shieldApi.saveIntrusionWhitelist(body);
      notify(`白名单已保存（路径 ${body.path.length} / 进程 ${body.process.length} / IP ${body.ip.length}）`, "success");
      void loadWhitelist();
    } catch (err) {
      setWlError(errorMessage(err));
      notify(`保存白名单失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setWlBusy(false);
    }
  };

  /* 统计 */
  const counts = React.useMemo(() => {
    const c = { all: events.length, open: 0, resolved: 0, ignored: 0 };
    for (const e of events) c[eventState(e)]++;
    return c;
  }, [events]);

  const visibleEvents = React.useMemo(() => {
    if (filter === "all") return events;
    return events.filter((e) => eventState(e) === filter);
  }, [events, filter]);

  const enabled = Boolean(status?.enabled);
  const watchedPaths = status?.watchedPaths || [];

  const scanStatEntries = React.useMemo<{ k: string; v: unknown }[]>(() => {
    if (!scanResult) return [];
    const exclude = new Set(["events", "findings", "ok", "message"]);
    const out: { k: string; v: unknown }[] = [];
    for (const [k, v] of Object.entries(scanResult)) {
      if (exclude.has(k)) continue;
      out.push({ k, v });
      if (out.length >= 8) break;
    }
    return out;
  }, [scanResult]);

  return (
    <div className="space-y-3" data-testid="shield-intrusion-tab">
      {/* 状态卡 */}
      <SectionCard
        tone="rose"
        title="入侵防御"
        subtitle="关键目录文件完整性巡检、账号异常、SUID 提权、可疑进程与持久化检测"
        icon={<ShieldAlert />}
        testId="intrusion-status-card"
        actions={
          <>
            <Button type="button" size="sm" variant="ghost" className="h-8 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={() => void loadStatus({ silent: true })}>
              <RefreshCw className="size-3.5" />
              刷新
            </Button>
            <Pill tone={enabled ? "emerald" : "slate"} testId="intrusion-enabled-pill">
              {enabled ? "已开启" : "已关闭"}
            </Pill>
            <Toggle checked={enabled} onChange={(v) => void toggleEnabled(v)} busy={toggleBusy} tone="emerald" testId="intrusion-toggle" ariaLabel="入侵防御开关" />
            <Button type="button" size="sm" variant="success" className="h-8" disabled={scanning} onClick={() => void runScan()} data-testid="btn-intrusion-scan">
              {scanning ? <Loader2 className="size-3.5 animate-spin" /> : <ScanSearch className="size-3.5" />}
              立即巡检
            </Button>
          </>
        }
      >
        {error ? <ErrorBanner className="mb-3" message={`读取入侵防御状态失败：${error}`} onRetry={() => void loadStatus()} /> : null}
        {loading && !status ? (
          <LoadingBlock text="正在读取入侵防御状态…" />
        ) : (
          <>
            <div className="grid gap-2.5 sm:grid-cols-3">
              <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
                <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
                  <Clock className="size-3" />
                  最近巡检时间
                </div>
                <div className="mono mt-1 text-xs text-slate-200" data-testid="intrusion-last-scan">
                  {status?.lastScanAt ? formatTime(status.lastScanAt) : "尚未巡检"}
                </div>
              </div>
              <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
                <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
                  <ShieldCheck className="size-3" />
                  文件基线时间
                </div>
                <div className="mono mt-1 text-xs text-slate-200" data-testid="intrusion-baseline-at">
                  {status?.baselineAt ? formatTime(status.baselineAt) : "尚未建立基线"}
                </div>
              </div>
              <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
                <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
                  <AlertTriangle className="size-3" />
                  待处理事件
                </div>
                <div className="mono mt-1 text-xs text-rose-300" data-testid="intrusion-open-count">
                  {counts.open} 条
                </div>
              </div>
            </div>
            <div className="mt-3">
              <div className="mb-1.5 text-[11px] text-slate-500">监控路径</div>
              {watchedPaths.length === 0 ? (
                <div className="text-[11px] text-slate-500">未配置监控路径（默认监控 /etc、/usr/bin、/root/.ssh、cron 等关键位置）。</div>
              ) : (
                <div className="flex flex-wrap gap-1.5" data-testid="intrusion-watched-paths">
                  {watchedPaths.map((p) => (
                    <span key={p} className="mono inline-flex items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.02] px-2 py-1 text-[10.5px] text-slate-300">
                      <FolderSearch className="size-3 text-rose-300" />
                      {p}
                    </span>
                  ))}
                </div>
              )}
            </div>
            {!enabled ? (
              <InfoNote tone="amber" className="mt-3">
                入侵防御当前未开启：可手动点击「立即巡检」执行一次检查；开启后可配合保护总开关定时巡检（关闭总开关时不会自动执行）。
              </InfoNote>
            ) : null}
          </>
        )}

        {scanError ? <ErrorBanner className="mt-3" message={`巡检失败：${scanError}`} onRetry={() => void runScan()} testId="intrusion-scan-error" /> : null}
        {scanning && !scanResult ? <LoadingBlock className="mt-3" text="正在进行安全巡检，请稍候…" /> : null}
        {scanResult ? (
          <div className="mt-3 rounded-xl border border-cyan-400/20 bg-cyan-500/[0.05] p-3" data-testid="intrusion-scan-result">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <Pill tone={scanResult.baselineCreated ? "cyan" : num(scanResult.eventsCount ?? scanResult.newEvents ?? scanResult.events?.length) > 0 ? "rose" : "emerald"}>
                  {scanResult.baselineCreated
                    ? "已生成基线"
                    : num(scanResult.eventsCount ?? scanResult.newEvents ?? scanResult.events?.length) > 0
                      ? `发现 ${num(scanResult.eventsCount ?? scanResult.newEvents ?? scanResult.events?.length)} 条异常`
                      : "未发现异常"}
                </Pill>
                {scanResult.message ? <span className="text-slate-300">{scanResult.message}</span> : null}
                {scanAt ? <span className="mono text-[10.5px] text-slate-500">巡检时间 {formatTime(scanAt)}</span> : null}
              </div>
            </div>
            {scanStatEntries.length > 0 ? (
              <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-4">
                {scanStatEntries.map(({ k, v }) => (
                  <div key={k} className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5">
                    <div className="mono text-[10px] text-slate-500">{k}</div>
                    <div className="mono mt-0.5 truncate text-xs text-slate-100" title={toText(v)}>
                      {typeof v === "object" ? JSON.stringify(v) : String(v ?? "—")}
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
            {Array.isArray(scanResult.events) && scanResult.events.length > 0 ? (
              <div className="mt-2.5">
                <div className="mb-1 text-[11px] text-slate-400">本次巡检新增事件：</div>
                <ul className="space-y-1">
                  {scanResult.events.slice(0, 8).map((e, i) => (
                    <li key={e.id || i} className="flex flex-wrap items-center gap-1.5 rounded-lg border border-white/[0.06] bg-white/[0.02] px-2 py-1 text-[11px]">
                      <SeverityBadge severity={e.severity} />
                      <Pill tone="slate">{typeLabel(e.type)}</Pill>
                      <span className="min-w-0 flex-1 truncate text-slate-200">{e.title}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {Array.isArray(scanResult.findings) && scanResult.findings.length > 0 && !scanResult.events ? (
              <div className="mt-2.5">
                <JsonPre value={scanResult.findings} maxHeight="max-h-48" />
              </div>
            ) : null}
          </div>
        ) : !scanning ? (
          <div className="mt-3 text-[10.5px] text-slate-500">点击右上角「立即巡检」对关键目录做一次文件完整性、账号与进程检查；首次巡检会自动建立文件基线。</div>
        ) : null}
      </SectionCard>

      {/* 事件列表 */}
      <SectionCard
        tone="rose"
        title="入侵事件"
        subtitle={`共 ${counts.all} 条 · 待处理 ${counts.open} · 已处理 ${counts.resolved} · 已忽略 ${counts.ignored}`}
        icon={<History />}
        testId="intrusion-events-card"
        actions={
          <Button type="button" size="sm" variant="ghost" className="h-8 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={() => void loadEvents()} disabled={eventsLoading}>
            <RefreshCw className={cn("size-3.5", eventsLoading && "animate-spin")} />
            刷新
          </Button>
        }
      >
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <div className="inline-flex flex-wrap rounded-lg border border-white/[0.08] bg-white/[0.02] p-0.5" role="tablist" aria-label="事件筛选">
            {(
              [
                { k: "all", label: "全部", testId: "intrusion-filter-all" },
                { k: "open", label: "待处理", testId: "intrusion-filter-open" },
                { k: "resolved", label: "已处理", testId: "intrusion-filter-resolved" },
                { k: "ignored", label: "已忽略", testId: "intrusion-filter-ignored" },
              ] as const
            ).map((f) => (
              <button
                key={f.k}
                type="button"
                role="tab"
                aria-selected={filter === f.k}
                data-testid={f.testId}
                data-active={filter === f.k ? "true" : "false"}
                onClick={() => setFilter(f.k)}
                className={cn(
                  "rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-all",
                  filter === f.k ? "bg-rose-500/15 text-rose-100 shadow-[inset_0_0_0_1px_rgba(244,63,94,0.35)]" : "text-slate-400 hover:text-slate-200",
                )}
              >
                {f.label}
                <span className="mono ml-1 text-[10px] opacity-70">{counts[f.k]}</span>
              </button>
            ))}
          </div>
        </div>
        {actionResult ? (
          <InfoNote tone={actionResult.ok ? "emerald" : "rose"} className="mb-3" testId="intrusion-action-result">
            {actionResult.text}
          </InfoNote>
        ) : null}
        {eventsError ? <ErrorBanner className="mb-3" message={`读取入侵事件失败：${eventsError}`} onRetry={() => void loadEvents()} /> : null}
        {eventsLoading && events.length === 0 ? (
          <LoadingBlock text="正在加载入侵事件…" />
        ) : visibleEvents.length === 0 ? (
          <EmptyHint
            icon={<ShieldCheck />}
            title={events.length === 0 ? "暂无入侵事件" : "该筛选下没有事件"}
            description={events.length === 0 ? "执行一次巡检后，发现的文件变更、账号异常、可疑进程等会显示在这里。" : "切换筛选条件查看其它事件。"}
            testId="intrusion-events-empty"
          />
        ) : (
          <div className="space-y-2" data-testid="intrusion-events">
            {visibleEvents.map((e) => {
              const state = eventState(e);
              const ip = extractIp(e);
              const pid = extractPid(e);
              const evText = evidenceText(e.evidence);
              return (
                <div
                  key={e.id}
                  data-testid={`intrusion-event-${e.id}`}
                  data-state={state}
                  className={cn(
                    "rounded-xl border p-3",
                    state === "open"
                      ? e.severity === "high" || e.severity === "critical"
                        ? "border-rose-400/30 bg-rose-500/[0.06]"
                        : "border-amber-400/20 bg-amber-500/[0.04]"
                      : "border-white/[0.07] bg-white/[0.02] opacity-80",
                  )}
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <SeverityBadge severity={e.severity} />
                        <Pill tone="rose">{typeLabel(e.type)}</Pill>
                        {state === "open" ? <Pill tone="amber">待处理</Pill> : state === "resolved" ? <Pill tone="emerald">已处理</Pill> : <Pill tone="slate">已忽略</Pill>}
                        <span className="mono text-[10.5px] text-slate-500">{formatTime(e.ts)}</span>
                      </div>
                      <div className="mt-1.5 break-words text-[13px] font-medium text-slate-100">{e.title || "未命名事件"}</div>
                      {e.detail ? <div className="mt-0.5 break-words text-[11.5px] leading-relaxed text-slate-400">{e.detail}</div> : null}
                      {evText ? (
                        <pre className="mono scrollbar-thin mt-2 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-white/[0.06] bg-[#050914]/80 px-2.5 py-1.5 text-[10.5px] leading-relaxed text-slate-300">
                          {evText}
                        </pre>
                      ) : null}
                      <div className="mono mt-1 text-[10px] text-slate-600">事件 ID：{e.id}</div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:justify-end">
                      {ip ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 px-2 text-[11px] text-rose-200 hover:border-rose-400/50 hover:text-rose-100"
                          disabled={Boolean(rowBusy)}
                          onClick={() => setConfirmBlock({ ev: e, ip })}
                          data-testid={`btn-intrusion-block-${e.id}`}
                          title={`封禁 IP ${ip}`}
                        >
                          <Ban className="size-3" />
                          封禁IP
                        </Button>
                      ) : null}
                      {pid ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 px-2 text-[11px] text-amber-200 hover:border-amber-400/50"
                          disabled={Boolean(rowBusy)}
                          onClick={() => setConfirmKill({ ev: e, pid })}
                          data-testid={`btn-intrusion-kill-${e.id}`}
                          title={`结束进程 PID ${pid}`}
                        >
                          <Skull className="size-3" />
                          结束进程
                        </Button>
                      ) : null}
                      {state !== "ignored" ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-[11px] text-slate-300"
                          disabled={Boolean(rowBusy)}
                          onClick={() => void handleEvent(e, "ignore")}
                          data-testid={`btn-intrusion-ignore-${e.id}`}
                        >
                          {rowBusy === `ignore:${e.id}` ? <Loader2 className="size-3 animate-spin" /> : <EyeOff className="size-3" />}
                          忽略
                        </Button>
                      ) : null}
                      {state === "open" ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          className="h-7 px-2 text-[11px] text-emerald-200"
                          disabled={Boolean(rowBusy)}
                          onClick={() => void handleEvent(e, "resolved")}
                          data-testid={`btn-intrusion-resolve-${e.id}`}
                        >
                          {rowBusy === `resolved:${e.id}` ? <Loader2 className="size-3 animate-spin" /> : <CheckCircle2 className="size-3" />}
                          已处理
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </SectionCard>

      {/* 白名单 */}
      <SectionCard tone="emerald" title="入侵防御白名单" subtitle="白名单中的路径、进程与 IP 不会被判定为异常" icon={<Shield />} testId="intrusion-whitelist-card">
        {wlError ? <ErrorBanner className="mb-3" message={wlError} /> : null}
        {wlLoading ? (
          <LoadingBlock text="正在加载白名单…" />
        ) : (
          <div className="space-y-3" data-testid="intrusion-whitelist">
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="白名单路径（每行一个）" htmlFor="intrusion-wl-paths" hint="如 /usr/local/bin/my-service">
                <Textarea id="intrusion-wl-paths" value={wlPaths} onChange={(e) => setWlPaths(e.target.value)} placeholder={"/usr/local/bin/my-service"} className="mono min-h-[96px] text-xs" data-testid="intrusion-whitelist-paths" />
              </Field>
              <Field label="白名单进程（每行一个）" htmlFor="intrusion-wl-procs" hint="进程名或命令行关键字，如 nginx / backup.sh">
                <Textarea id="intrusion-wl-procs" value={wlProcesses} onChange={(e) => setWlProcesses(e.target.value)} placeholder={"nginx\nbackup.sh"} className="mono min-h-[96px] text-xs" data-testid="intrusion-whitelist-processes" />
              </Field>
              <Field label="白名单 IP（每行一个）" htmlFor="intrusion-wl-ips" hint="可信管理 IP / 监控来源 IP">
                <Textarea id="intrusion-wl-ips" value={wlIps} onChange={(e) => setWlIps(e.target.value)} placeholder={"192.168.1.10"} className="mono min-h-[96px] text-xs" data-testid="intrusion-whitelist-ips" />
              </Field>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[10.5px] text-slate-500">支持每行一个或用逗号分隔；保存后立即生效。</span>
              <Button type="button" size="sm" variant="success" className="h-8" disabled={wlBusy} onClick={() => void saveWhitelist()} data-testid="btn-intrusion-whitelist-save">
                {wlBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                保存白名单
              </Button>
            </div>
          </div>
        )}
      </SectionCard>

      <InfoNote tone="slate">
        说明：入侵防御通过定期巡检文件完整性、账号变更、SUID 提权、可疑进程与持久化位置来发现异常；如需阻断提权 / 实时拦截，需要主机端 Agent 支持。
      </InfoNote>

      {/* 封禁确认 */}
      <ConfirmDialog
        open={Boolean(confirmBlock)}
        onOpenChange={(v) => (!v ? setConfirmBlock(null) : undefined)}
        title="封禁来源 IP？"
        description={
          confirmBlock ? (
            <>
              将通过防火墙 / 黑名单封禁 IP <span className="mono break-all text-rose-200">{confirmBlock.ip}</span>，该 IP 将无法访问该主机。
            </>
          ) : undefined
        }
        confirmText="确认封禁"
        busy={Boolean(confirmBlock && rowBusy === `block:${confirmBlock.ev.id}`)}
        onConfirm={async () => {
          if (confirmBlock) await doBlock(confirmBlock.ev, confirmBlock.ip);
        }}
        dialogTestId="intrusion-block-dialog"
        confirmTestId="btn-intrusion-block-confirm"
      />

      {/* 结束进程确认 */}
      <ConfirmDialog
        open={Boolean(confirmKill)}
        onOpenChange={(v) => (!v ? setConfirmKill(null) : undefined)}
        title="结束可疑进程？"
        description={
          confirmKill ? (
            <>
              将结束进程 PID <span className="mono text-amber-200">{confirmKill.pid}</span>。系统会校验该进程属于可疑（非关键）进程，绝不会结束 PID 1 或控制台自身。
            </>
          ) : undefined
        }
        confirmText="结束进程"
        busy={Boolean(confirmKill && rowBusy === `kill:${confirmKill.ev.id}`)}
        onConfirm={async () => {
          if (confirmKill) await doKill(confirmKill.ev, confirmKill.pid);
        }}
        dialogTestId="intrusion-kill-dialog"
        confirmTestId="btn-intrusion-kill-confirm"
      />
    </div>
  );
}

export default IntrusionTab;
