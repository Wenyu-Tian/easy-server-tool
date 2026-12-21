"use client";

import * as React from "react";
import { AlertTriangle, BellRing, CheckCircle2, Download, Search, Trash2, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import {
  METRIC_LABEL,
  SEVERITY_LABEL,
  errMsg,
  formatTs,
  monApi,
  severityBadgeClass,
  type AlertRecord,
  type Rule,
} from "./types";
import { ConfirmDialog } from "./MonitorDialogs";

function formatValue(metric: string, v: number): string {
  if (metric.endsWith("_percent")) return `${v.toFixed(1)}%`;
  if (metric === "load1" || metric === "load_per_core") return v.toFixed(2);
  if (["site_down", "host_down", "nginx_down", "process_missing"].includes(metric)) return v >= 1 ? "异常" : "正常";
  return String(v);
}

export function AlertsTab({
  alerts,
  rules,
  hostNameOf,
  channels,
  onChanged,
  onNotify,
}: {
  alerts: AlertRecord[];
  rules: Rule[];
  hostNameOf: (hostId: string) => string;
  channels: import("./types").Channel[];
  onChanged: () => void;
  onNotify: (msg: string, type?: "info" | "success" | "error") => void;
}) {
  const [severity, setSeverity] = React.useState("");
  const [ruleFilter, setRuleFilter] = React.useState("");
  const [hostFilter, setHostFilter] = React.useState("");
  const [query, setQuery] = React.useState("");
  const [clearOpen, setClearOpen] = React.useState(false);
  const [clearing, setClearing] = React.useState(false);

  const channelName = (id: string) => channels.find((c) => c.id === id)?.name || id;

  const hostIds = React.useMemo(() => {
    const s = new Set<string>();
    for (const a of alerts) if (a.hostId) s.add(a.hostId);
    return [...s];
  }, [alerts]);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return alerts.filter((a) => {
      if (severity && a.severity !== severity) return false;
      if (ruleFilter && a.ruleId !== ruleFilter) return false;
      if (hostFilter && (a.hostId || "") !== hostFilter) return false;
      if (q) {
        const hay = `${a.message} ${a.ruleName} ${a.hostName || ""} ${hostNameOf(a.hostId || "")} ${a.metric} ${METRIC_LABEL[a.metric] || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [alerts, severity, ruleFilter, hostFilter, query, hostNameOf]);

  // 最新在上
  const rows = React.useMemo(() => [...filtered].reverse(), [filtered]);

  const doClear = async () => {
    setClearing(true);
    try {
      const res = await monApi<{ ok: boolean; cleared: number }>("/alerts", { method: "DELETE" });
      onNotify(`已清空 ${res.cleared ?? 0} 条告警历史`, "success");
      setClearOpen(false);
      onChanged();
    } catch (err) {
      onNotify(`清空失败：${errMsg(err)}`, "error");
    } finally {
      setClearing(false);
    }
  };

  const exportJSON = () => {
    try {
      const blob = new Blob([JSON.stringify(alerts, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `nebula-alerts-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      onNotify("已导出告警历史 JSON", "success");
    } catch (err) {
      onNotify(`导出失败：${errMsg(err)}`, "error");
    }
  };

  return (
    <div className="space-y-3" data-testid="mon-alerts-tab">
      {/* 筛选栏 */}
      <div className="flex flex-col gap-2 lg:flex-row lg:items-center">
        <div className="flex flex-1 flex-wrap items-center gap-2">
          <div className="relative min-w-[160px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索规则名、消息或主机…"
              data-testid="mon-alerts-search"
              className="h-8 pl-8 text-xs"
              aria-label="搜索告警历史"
            />
          </div>
          <select
            value={severity}
            onChange={(e) => setSeverity(e.target.value)}
            data-testid="mon-alerts-filter-severity"
            aria-label="按级别筛选"
            className="h-8 rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-2 text-xs text-slate-200 focus:border-cyan-400/65 focus:outline-none"
          >
            <option value="">全部级别</option>
            <option value="info">提示 info</option>
            <option value="warning">警告 warning</option>
            <option value="critical">严重 critical</option>
          </select>
          <select
            value={ruleFilter}
            onChange={(e) => setRuleFilter(e.target.value)}
            data-testid="mon-alerts-filter-rule"
            aria-label="按规则筛选"
            className="h-8 max-w-[170px] rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-2 text-xs text-slate-200 focus:border-cyan-400/65 focus:outline-none"
          >
            <option value="">全部规则</option>
            {rules.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
          <select
            value={hostFilter}
            onChange={(e) => setHostFilter(e.target.value)}
            data-testid="mon-alerts-filter-host"
            aria-label="按主机筛选"
            className="h-8 max-w-[170px] rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-2 text-xs text-slate-200 focus:border-cyan-400/65 focus:outline-none"
          >
            <option value="">全部主机</option>
            {hostIds.map((h) => (
              <option key={h} value={h}>
                {hostNameOf(h)}
              </option>
            ))}
          </select>
        </div>
        <div className="flex items-center gap-2">
          <span className="mono hidden text-[10.5px] text-slate-500 sm:inline" data-testid="mon-alerts-count">
            {filtered.length} / {alerts.length} 条
          </span>
          <Button type="button" size="sm" variant="secondary" className="h-8" data-testid="btn-mon-alerts-export" onClick={exportJSON} disabled={alerts.length === 0}>
            <Download className="size-3.5" />
            导出 JSON
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 border-rose-400/30 text-rose-200 hover:bg-rose-500/15 hover:text-rose-100"
            data-testid="btn-mon-alerts-clear"
            disabled={alerts.length === 0}
            onClick={() => setClearOpen(true)}
          >
            <Trash2 className="size-3.5" />
            清空历史
          </Button>
        </div>
      </div>

      {alerts.length === 0 ? (
        <EmptyState
          compact
          icon={<BellRing className="size-6" />}
          title="暂无告警历史"
          description="当告警规则触发时，记录会出现在这里，并展示每个通知渠道的发送结果。"
        />
      ) : rows.length === 0 ? (
        <div className="glass-subtle rounded-2xl px-4 py-10 text-center text-xs text-slate-500" data-testid="mon-alerts-no-match">
          没有符合筛选条件的告警记录
        </div>
      ) : (
        <div className="space-y-1.5" data-testid="mon-alerts-list">
          {rows.map((a) => {
            const resolved = a.status === "resolved";
            return (
              <div
                key={a.id}
                data-testid={`mon-alert-row-${a.id}`}
                data-severity={a.severity}
                data-status={a.status || "firing"}
                className={cn(
                  "glass-subtle relative overflow-hidden rounded-xl border px-3.5 py-2.5 pl-4",
                  resolved ? "border-emerald-400/20" : a.severity === "critical" ? "border-rose-400/25" : a.severity === "warning" ? "border-amber-400/20" : "border-sky-400/20",
                )}
              >
                <span
                  className={cn(
                    "absolute inset-y-0 left-0 w-1",
                    resolved ? "bg-emerald-400/70" : a.severity === "critical" ? "bg-rose-500" : a.severity === "warning" ? "bg-amber-400" : "bg-sky-400",
                  )}
                />
                <div className="flex flex-wrap items-start gap-x-3 gap-y-1.5">
                  <span className="mono w-[120px] shrink-0 pt-0.5 text-[11px] text-slate-400" title={formatTs(a.ts, true)}>
                    {formatTs(a.ts, true)}
                  </span>
                  <span
                    className={cn(
                      "shrink-0 rounded-full border px-1.5 py-px text-[10px] font-medium",
                      resolved ? "border-emerald-400/40 bg-emerald-500/15 text-emerald-200" : severityBadgeClass(a.severity),
                    )}
                    data-testid={`mon-alert-severity-${a.id}`}
                  >
                    {resolved ? "已恢复" : `${SEVERITY_LABEL[a.severity] || a.severity} · ${a.severity}`}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="text-[12.5px] font-medium text-slate-100">{a.ruleName}</span>
                      <span className="text-[11px] text-slate-500">· {a.hostName || hostNameOf(a.hostId || "") || "全局"}</span>
                      <span className="mono rounded border border-white/[0.08] bg-white/[0.03] px-1.5 py-px text-[10px] text-slate-400">{METRIC_LABEL[a.metric] || a.metric}</span>
                    </div>
                    <div className="mt-0.5 break-all text-[11.5px] text-slate-300" data-testid={`mon-alert-message-${a.id}`}>
                      {a.message}
                    </div>
                    <div className="mono mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px]" data-testid={`mon-alert-notify-${a.id}`}>
                      <span className="text-slate-500">
                        {METRIC_LABEL[a.metric] || a.metric}: <span className="text-slate-200">{formatValue(a.metric, a.value)}</span>
                        {!["site_down", "host_down", "nginx_down", "process_missing"].includes(a.metric) ? (
                          <>
                            {" "}vs 阈值 <span className="text-slate-300">{formatValue(a.metric, a.threshold)}</span>
                          </>
                        ) : null}
                      </span>
                      {(a.notified || []).length === 0 ? (
                        <span className="text-slate-500">未通知（无启用渠道）</span>
                      ) : (
                        (a.notified || []).map((n, i) => (
                          <span
                            key={`${n.channelId}-${i}`}
                            title={n.error || (n.ok ? "发送成功" : "发送失败")}
                            data-testid={`mon-alert-notify-${a.id}-${n.channelId}`}
                            data-ok={n.ok ? "true" : "false"}
                            className={cn(
                              "inline-flex items-center gap-1 rounded border px-1.5 py-px",
                              n.ok ? "border-emerald-400/25 bg-emerald-500/10 text-emerald-200" : "border-rose-400/30 bg-rose-500/10 text-rose-200",
                            )}
                          >
                            {n.ok ? <CheckCircle2 className="size-3" /> : <XCircle className="size-3" />}
                            {channelName(n.channelId)}
                            {n.status === "browser" ? "（站内）" : ""}
                            {!n.ok && n.error ? ` · ${String(n.error).slice(0, 40)}` : ""}
                          </span>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <ConfirmDialog
        open={clearOpen}
        onOpenChange={setClearOpen}
        title="清空告警历史"
        description={
          <>
            确认清空全部 <span className="mono font-medium text-rose-200">{alerts.length}</span> 条告警历史记录？此操作不可恢复（规则与渠道配置不受影响）。
          </>
        }
        confirmText="确认清空"
        busy={clearing}
        onConfirm={doClear}
        testId="mon-alerts-clear-dialog"
        confirmTestId="btn-mon-alerts-clear-confirm"
      >
        <div className="flex items-start gap-2 rounded-lg border border-amber-400/25 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>清空后将重置所有规则的触发/冷却状态，后续采集若仍满足条件会重新告警。</span>
        </div>
      </ConfirmDialog>
    </div>
  );
}
