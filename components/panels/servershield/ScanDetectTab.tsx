"use client";

import * as React from "react";
import {
  Activity,
  AlertTriangle,
  Ban,
  Clock,
  Eye,
  Globe,
  History,
  Loader2,
  Play,
  Radar,
  RefreshCw,
  ScanSearch,
  ShieldAlert,
  ShieldCheck,
  Wifi,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { shieldApi } from "@/lib/panels/servershield/api";
import type { ScanDetectFinding, ScanDetectResponse, ScanDetectScan } from "@/lib/panels/servershield/types";
import {
  ConfirmDialog,
  EmptyHint,
  ErrorBanner,
  InfoNote,
  LoadingBlock,
  Pill,
  SectionCard,
  SeverityBadge,
  TableWrap,
  Td,
  Th,
  formatTime,
  num,
  type TabProps,
} from "./common";

const TYPE_LABEL: Record<string, { label: string; tone: "rose" | "amber" | "sky" | "violet" }> = {
  port_scan: { label: "端口扫描", tone: "rose" },
  syn_scan: { label: "SYN 扫描", tone: "amber" },
  web_scan: { label: "Web 扫描", tone: "violet" },
  probe: { label: "探测/探测包", tone: "sky" },
};

function typeMeta(type: string): { label: string; tone: "rose" | "amber" | "sky" | "violet" } {
  return TYPE_LABEL[type] || { label: type || "扫描行为", tone: "sky" };
}

export function ScanDetectTab({ notify, refreshTick }: TabProps) {
  const [data, setData] = React.useState<ScanDetectResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const [analyzing, setAnalyzing] = React.useState(false);
  const [analyzeError, setAnalyzeError] = React.useState<string | null>(null);
  const [analyzeResult, setAnalyzeResult] = React.useState<ScanDetectFinding[] | null>(null);
  const [analyzeAt, setAnalyzeAt] = React.useState("");

  const [blockBusy, setBlockBusy] = React.useState<string | null>(null);
  const [confirmBlock, setConfirmBlock] = React.useState<string | null>(null);
  const [blockedIps, setBlockedIps] = React.useState<Set<string>>(() => new Set());
  const [blockNotice, setBlockNotice] = React.useState<{ ok: boolean; text: string } | null>(null);

  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = React.useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoading(true);
    try {
      const res = await shieldApi.getScanDetect();
      if (!mountedRef.current) return;
      setData(res || { findings: [], scans: [] });
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      const st = err instanceof Error && "status" in err ? (err as { status?: number }).status : 0;
      if (st === 404 || st === 503) {
        setData({ findings: [], scans: [] });
        setError(null);
      } else {
        setError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const firstTickRef = React.useRef(true);
  React.useEffect(() => {
    if (firstTickRef.current) {
      firstTickRef.current = false;
      return;
    }
    void load({ silent: true });
  }, [refreshTick, load]);

  const runAnalyze = async () => {
    setAnalyzing(true);
    setAnalyzeError(null);
    setBlockNotice(null);
    try {
      const res = await shieldApi.scanDetectAnalyze(false);
      if (!mountedRef.current) return;
      const findings = Array.isArray(res?.findings) ? res.findings : [];
      setAnalyzeResult(findings);
      setAnalyzeAt(new Date().toISOString());
      notify(findings.length > 0 ? `扫描行为分析完成：发现 ${findings.length} 个可疑来源` : "扫描行为分析完成：未发现明显扫描行为", findings.length > 0 ? "info" : "success");
      await load({ silent: true });
    } catch (err) {
      const msg = errorMessage(err);
      setAnalyzeError(msg);
      notify(`分析失败：${msg}`, "error");
    } finally {
      if (mountedRef.current) setAnalyzing(false);
    }
  };

  const blockIp = async (ip: string) => {
    setBlockBusy(ip);
    setBlockNotice(null);
    try {
      await shieldApi.scanDetectBlock(ip);
      if (!mountedRef.current) return;
      setBlockedIps((prev) => new Set(prev).add(ip));
      setBlockNotice({ ok: true, text: `已封禁扫描来源 IP ${ip}` });
      notify(`已封禁 IP ${ip}`, "success");
      setConfirmBlock(null);
    } catch (err) {
      const msg = errorMessage(err);
      setBlockNotice({ ok: false, text: `封禁 ${ip} 失败：${msg}` });
      notify(`封禁失败：${msg}`, "error");
      setConfirmBlock(null);
    } finally {
      if (mountedRef.current) setBlockBusy(null);
    }
  };

  const findings: ScanDetectFinding[] = analyzeResult ?? data?.findings ?? [];
  const fromAnalyze = analyzeResult !== null;
  const scans: ScanDetectScan[] = data?.scans || [];
  const lastRunAt = (fromAnalyze ? analyzeAt : "") || data?.lastRunAt || "";

  const counts = React.useMemo(() => {
    const c = { high: 0, medium: 0, low: 0, suggest: 0 };
    for (const f of findings) {
      const s = String(f.severity || "").toLowerCase();
      if (s === "high") c.high++;
      else if (s === "medium") c.medium++;
      else if (s === "low") c.low++;
      if (f.suggestBlock) c.suggest++;
    }
    return c;
  }, [findings]);

  return (
    <div className="space-y-3" data-testid="shield-scan-tab">
      {/* 介绍 + 操作 */}
      <SectionCard
        tone="rose"
        title="扫描感知"
        subtitle="识别针对宿主机的端口扫描、SYN 探测、Web 扫描等行为并一键封禁来源"
        icon={<Radar />}
        testId="scan-detect-intro-card"
        actions={
          <>
            <Button type="button" size="sm" variant="ghost" className="h-8 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={() => void load({ silent: true })} disabled={loading}>
              <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
              刷新
            </Button>
            <Button type="button" size="sm" variant="success" className="h-8" disabled={analyzing} onClick={() => void runAnalyze()} data-testid="btn-scan-detect-run">
              {analyzing ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
              分析扫描行为
            </Button>
          </>
        }
      >
        <p className="text-[11.5px] leading-relaxed text-slate-400">
          系统会聚合 UFW / iptables / nftables 日志、内核日志、<span className="mono">ss</span> 半连接、SSH 认证日志与 Nginx 访问日志，
          识别同一来源在短时间内的多端口探测、大量被拒数据包、SYN_RECV 突增与 Web 敏感路径扫描。发现可疑来源后可立即封禁。
        </p>
        <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4" data-testid="scan-detect-summary">
          <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
            <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
              <Clock className="size-3" />
              最近分析时间
            </div>
            <div className="mono mt-1 text-xs text-slate-200">{lastRunAt ? formatTime(lastRunAt) : "尚未分析"}</div>
          </div>
          <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
            <div className="text-[11px] text-slate-500">可疑来源</div>
            <div className="mono mt-1 text-lg font-semibold text-rose-300" data-testid="scan-detect-findings-count">
              {findings.length}
            </div>
          </div>
          <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
            <div className="text-[11px] text-slate-500">高危 / 中危</div>
            <div className="mono mt-1 text-lg font-semibold text-amber-200">
              {counts.high} <span className="text-slate-600">/</span> {counts.medium}
            </div>
          </div>
          <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
            <div className="text-[11px] text-slate-500">建议封禁</div>
            <div className="mono mt-1 text-lg font-semibold text-violet-200">{counts.suggest}</div>
          </div>
        </div>
        {fromAnalyze ? <div className="mt-2 text-[10.5px] text-slate-500">当前展示最近一次手动分析的结果（分析时间 {formatTime(analyzeAt)}）。</div> : null}
      </SectionCard>

      {error ? <ErrorBanner message={`读取扫描感知数据失败：${error}`} onRetry={() => void load()} /> : null}
      {analyzeError ? <ErrorBanner message={`扫描行为分析失败：${analyzeError}`} onRetry={() => void runAnalyze()} testId="scan-detect-error" /> : null}
      {analyzing && !findings.length ? <LoadingBlock text="正在采集并分析日志与连接状态，请稍候…" /> : null}
      {blockNotice ? (
        <InfoNote tone={blockNotice.ok ? "emerald" : "rose"} testId="scan-detect-block-notice">
          {blockNotice.text}
        </InfoNote>
      ) : null}

      {/* 结果表 */}
      <SectionCard
        tone="rose"
        title="扫描行为发现"
        subtitle={findings.length > 0 ? `共 ${findings.length} 个可疑来源` : "未发现可疑扫描来源"}
        icon={<ShieldAlert />}
        testId="scan-detect-findings-card"
      >
        {loading && !data && findings.length === 0 ? (
          <LoadingBlock text="正在加载最近一次分析结果…" />
        ) : findings.length === 0 ? (
          <EmptyHint
            icon={<ShieldCheck />}
            title="未发现扫描行为"
            description="点击「分析扫描行为」采集并分析当前宿主机日志与连接状态；发现的端口扫描 / 探测行为会列在这里。"
            testId="scan-detect-findings-empty"
          />
        ) : (
          <TableWrap testId="scan-detect-findings">
            <thead>
              <tr>
                <Th>来源 IP</Th>
                <Th>行为类型</Th>
                <Th>端口数</Th>
                <Th>命中次数</Th>
                <Th>级别</Th>
                <Th>首次 / 最近</Th>
                <Th>建议</Th>
                <Th className="text-right">操作</Th>
              </tr>
            </thead>
            <tbody>
              {findings.map((f, idx) => {
                const tm = typeMeta(f.type);
                const ports = f.ports || [];
                const already = blockedIps.has(f.srcIp);
                return (
                  <tr key={`${f.srcIp}-${f.type}-${idx}`} data-testid={`scan-detect-finding-${idx}`} data-src-ip={f.srcIp}>
                    <Td className="mono whitespace-nowrap font-medium text-slate-100">{f.srcIp || "—"}</Td>
                    <Td>
                      <Pill tone={tm.tone}>{tm.label}</Pill>
                    </Td>
                    <Td className="mono text-slate-300">
                      <span title={ports.length > 0 ? ports.join(", ") : undefined}>{f.portCount ?? ports.length}</span>
                      {ports.length > 0 ? <span className="ml-1 text-[10px] text-slate-500">({ports.slice(0, 4).join(",")}{ports.length > 4 ? "…" : ""})</span> : null}
                    </Td>
                    <Td className="mono text-slate-300">{num(f.hits)}</Td>
                    <Td>
                      <SeverityBadge severity={f.severity} />
                    </Td>
                    <Td className="mono whitespace-nowrap text-[10.5px] text-slate-400">
                      <div>{formatTime(f.firstAt)}</div>
                      <div className="text-slate-500">{formatTime(f.lastAt)}</div>
                    </Td>
                    <Td>{f.suggestBlock ? <Pill tone="amber">建议封禁</Pill> : <span className="text-slate-600">—</span>}</Td>
                    <Td>
                      <div className="flex justify-end">
                        {already ? (
                          <Pill tone="emerald">已封禁</Pill>
                        ) : f.srcIp ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="destructive"
                            className="h-7 px-2 text-[11px]"
                            disabled={blockBusy === f.srcIp}
                            onClick={() => setConfirmBlock(f.srcIp)}
                            data-testid={`btn-scan-detect-block-${f.srcIp}`}
                          >
                            {blockBusy === f.srcIp ? <Loader2 className="size-3 animate-spin" /> : <Ban className="size-3" />}
                            封禁
                          </Button>
                        ) : null}
                      </div>
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </TableWrap>
        )}
        <div className="mt-2.5 text-[10.5px] text-slate-500">
          封禁会同步写入黑名单与防火墙 / fail2ban；请在封禁前确认来源 IP 不是可信的监控或办公出口。
        </div>
      </SectionCard>

      {/* 历史 */}
      <SectionCard
        tone="violet"
        title="分析历史"
        subtitle="最近的分析任务记录"
        icon={<History />}
        testId="scan-detect-history-card"
      >
        {loading && scans.length === 0 ? (
          <LoadingBlock text="正在加载分析历史…" />
        ) : scans.length === 0 ? (
          <EmptyHint icon={<History />} title="暂无分析历史" description="每次「分析扫描行为」都会保存一条历史记录。" testId="scan-detect-history-empty" />
        ) : (
          <ul className="space-y-1.5" data-testid="scan-detect-history">
            {scans.slice(0, 10).map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <Activity className={cn("size-3.5 shrink-0", s.status === "running" ? "text-cyan-300" : s.status === "failed" ? "text-rose-400" : "text-violet-300")} />
                  <span className="mono truncate text-[11px] text-slate-300">{s.id}</span>
                  <Pill tone={s.status === "running" ? "cyan" : s.status === "failed" ? "rose" : "emerald"}>{s.status === "running" ? "分析中" : s.status === "failed" ? "失败" : s.status || "完成"}</Pill>
                </div>
                <div className="mono flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-slate-400">
                  <span>{formatTime(s.startedAt)}</span>
                  <span>
                    发现 <span className={num(s.findingsCount) > 0 ? "text-rose-300" : "text-emerald-300"}>{num(s.findingsCount)}</span> 个来源
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>

      <InfoNote tone="slate">
        说明：扫描感知基于日志与连接快照的离线分析，检测窗口与阈值由后端判定；无日志源（例如未启用 UFW 日志或日志轮转）时可能漏报。
      </InfoNote>

      <ConfirmDialog
        open={Boolean(confirmBlock)}
        onOpenChange={(v) => (!v ? setConfirmBlock(null) : undefined)}
        title="封禁扫描来源 IP？"
        description={
          confirmBlock ? (
            <>
              将封禁 IP <span className="mono break-all text-rose-200">{confirmBlock}</span>，该来源将无法继续访问本机服务。
            </>
          ) : undefined
        }
        confirmText="确认封禁"
        busy={Boolean(confirmBlock && blockBusy === confirmBlock)}
        onConfirm={async () => {
          if (confirmBlock) await blockIp(confirmBlock);
        }}
        dialogTestId="scan-detect-block-dialog"
        confirmTestId="btn-scan-detect-block-confirm"
      />
    </div>
  );
}

export default ScanDetectTab;
