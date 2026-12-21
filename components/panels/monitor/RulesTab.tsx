"use client";

import * as React from "react";
import { AlertTriangle, Bell, CheckCircle2, FlaskConical, Pencil, Plus, ShieldAlert, Trash2, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import {
  METRIC_LABEL,
  SEVERITY_LABEL,
  errMsg,
  formatTs,
  monApi,
  severityBadgeClass,
  type Rule,
  type RuleTestResponse,
  type Target,
} from "./types";
import { ConfirmDialog, RuleDialog } from "./MonitorDialogs";

export function RulesTab({
  rules,
  loading,
  hosts,
  targets,
  hostNameOf,
  onChanged,
  onNotify,
}: {
  rules: Rule[];
  loading: boolean;
  hosts: import("@/lib/types").HostPublic[];
  targets: Target[];
  hostNameOf: (hostId: string) => string;
  onChanged: () => void;
  onNotify: (msg: string, type?: "info" | "success" | "error") => void;
}) {
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<Rule | null>(null);
  const [deleting, setDeleting] = React.useState<Rule | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [testingId, setTestingId] = React.useState<string | null>(null);
  const [testResult, setTestResult] = React.useState<RuleTestResponse | null>(null);
  const [delBusy, setDelBusy] = React.useState(false);

  const openCreate = () => {
    setEditing(null);
    setDialogOpen(true);
  };
  const openEdit = (r: Rule) => {
    setEditing(r);
    setDialogOpen(true);
  };

  const toggleEnabled = async (r: Rule, next: boolean) => {
    setBusyId(r.id);
    try {
      await monApi(`/rules/${r.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: r.name,
          hostId: r.hostId || "",
          metric: r.metric,
          comparator: r.comparator,
          threshold: r.threshold,
          failCount: r.failCount || 1,
          durationSec: r.durationSec || 0,
          severity: r.severity,
          cooldownSec: r.cooldownSec,
          enabled: next,
          notifyResolved: Boolean(r.notifyResolved),
          target: r.target || undefined,
        }),
      });
      onNotify(`规则「${r.name}」已${next ? "启用" : "停用"}`, "success");
      onChanged();
    } catch (err) {
      onNotify(`更新失败：${errMsg(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const runTest = async (r: Rule) => {
    setTestingId(r.id);
    setTestResult(null);
    try {
      const res = await monApi<RuleTestResponse>(`/rules/${r.id}/test`, {
        method: "POST",
        body: JSON.stringify({ hostId: r.hostId || undefined }),
      });
      setTestResult(res);
      onNotify(
        res.triggered ? `规则「${r.name}」测试触发：${res.message || ""}` : `规则「${r.name}」测试未触发${res.error ? `（${res.error}）` : ""}`,
        res.triggered ? "info" : "success",
      );
    } catch (err) {
      onNotify(`测试失败：${errMsg(err)}`, "error");
    } finally {
      setTestingId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setDelBusy(true);
    try {
      await monApi(`/rules/${deleting.id}`, { method: "DELETE" });
      onNotify(`已删除规则「${deleting.name}」`, "success");
      setDeleting(null);
      onChanged();
    } catch (err) {
      onNotify(`删除失败：${errMsg(err)}`, "error");
    } finally {
      setDelBusy(false);
    }
  };

  return (
    <div className="space-y-3" data-testid="mon-rules-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs text-slate-400">
          共 <span className="mono text-slate-200">{rules.length}</span> 条规则 · 启用 <span className="mono text-emerald-300">{rules.filter((r) => r.enabled).length}</span> 条
        </div>
        <Button type="button" size="sm" data-testid="btn-mon-add-rule" onClick={openCreate}>
          <Plus className="size-3.5" />
          新建规则
        </Button>
      </div>

      {testResult ? (
        <div
          className={cn(
            "flex items-start gap-2 rounded-xl border px-3 py-2 text-xs",
            testResult.triggered ? "border-rose-400/35 bg-rose-500/10 text-rose-100" : "border-emerald-400/30 bg-emerald-500/10 text-emerald-100",
          )}
          data-testid="mon-rule-test-result"
          data-triggered={testResult.triggered ? "true" : "false"}
        >
          {testResult.triggered ? <AlertTriangle className="mt-0.5 size-3.5 shrink-0" /> : <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />}
          <div className="min-w-0 flex-1">
            <div className="font-medium">
              {testResult.triggered ? "测试结果：会触发告警" : "测试结果：不会触发"}
              <span className="mono ml-2 text-[11px] opacity-80">
                {hostNameOf(testResult.hostId)} · 当前值 {testResult.valueText || testResult.value}
              </span>
            </div>
            <div className="mt-0.5 break-all text-[11px] opacity-85">{testResult.message}</div>
          </div>
          <button type="button" className="rounded p-1 hover:bg-white/10" onClick={() => setTestResult(null)} aria-label="关闭测试结果">
            <XCircle className="size-3.5" />
          </button>
        </div>
      ) : null}

      {loading && rules.length === 0 ? (
        <div className="py-10 text-center text-xs text-slate-500">正在加载规则…</div>
      ) : rules.length === 0 ? (
        <EmptyState
          compact
          icon={<Bell className="size-6" />}
          title="还没有告警规则"
          description="创建规则监控 CPU、内存、磁盘、负载、站点可用性、主机离线、Nginx 或进程状态；触发后按冷却时间通知渠道。"
          action={
            <Button type="button" size="sm" data-testid="btn-mon-add-rule-empty" onClick={openCreate}>
              <Plus className="size-3.5" />
              新建规则
            </Button>
          }
        />
      ) : (
        <div className="space-y-2" data-testid="mon-rules-list">
          {rules.map((r) => (
            <div
              key={r.id}
              data-testid={`mon-rule-row-${r.id}`}
              data-enabled={r.enabled ? "true" : "false"}
              className={cn(
                "glass-subtle flex flex-col gap-2.5 rounded-2xl border px-3.5 py-3 transition-all sm:flex-row sm:items-center",
                r.enabled ? "border-white/[0.07]" : "border-white/[0.04] opacity-70",
              )}
            >
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <span className={cn("mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg", r.severity === "critical" ? "bg-rose-500/15 text-rose-300" : r.severity === "warning" ? "bg-amber-500/15 text-amber-300" : "bg-sky-500/15 text-sky-300")}>
                  <ShieldAlert className="size-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-sm font-medium text-slate-100" data-testid={`mon-rule-name-${r.id}`}>
                      {r.name}
                    </span>
                    <span className={cn("rounded-full border px-1.5 py-px text-[10px] font-medium", severityBadgeClass(r.severity))} data-testid={`mon-rule-severity-${r.id}`}>
                      {SEVERITY_LABEL[r.severity]} · {r.severity}
                    </span>
                    {!r.enabled ? <span className="rounded-full border border-slate-500/40 bg-slate-800/70 px-1.5 py-px text-[10px] text-slate-400">已停用</span> : null}
                  </div>
                  <div className="mono mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-400">
                    <span data-testid={`mon-rule-condition-${r.id}`}>{r.condition || `${METRIC_LABEL[r.metric] || r.metric} ${r.comparator} ${r.threshold}`}</span>
                    <span>冷却 {r.cooldownSec}s</span>
                    {r.notifyResolved ? <span className="text-emerald-300/80">恢复通知</span> : null}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] text-slate-500">
                    <span>目标：{r.hostId ? hostNameOf(r.hostId) : "全部主机"}</span>
                    {r.metric === "site_down" && r.target?.url ? <span className="mono truncate">URL {r.target.url}</span> : null}
                    {r.metric === "site_down" && !r.target?.url && r.target?.port ? <span className="mono">端口 {r.target.port}{r.target.domain ? ` · ${r.target.domain}` : ""}</span> : null}
                    {r.metric === "process_missing" && r.target?.processName ? <span className="mono">进程 {r.target.processName}</span> : null}
                    <span data-testid={`mon-rule-last-${r.id}`}>上次触发：{r.lastTriggeredAt ? formatTs(r.lastTriggeredAt, true) : "从未"}</span>
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5 self-end sm:self-center">
                <Switch
                  checked={r.enabled}
                  disabled={busyId === r.id}
                  onCheckedChange={(v) => void toggleEnabled(r, v)}
                  data-testid={`mon-rule-toggle-${r.id}`}
                  aria-label={`启用规则 ${r.name}`}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-8 px-2"
                  data-testid={`btn-mon-rule-test-${r.id}`}
                  disabled={testingId === r.id}
                  onClick={() => void runTest(r)}
                  title="立即评估一次当前值（不写历史）"
                >
                  <FlaskConical className={cn("size-3.5", testingId === r.id && "animate-pulse")} />
                  <span className="hidden md:inline">测试</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-8 px-2"
                  data-testid={`btn-mon-rule-edit-${r.id}`}
                  onClick={() => openEdit(r)}
                  title="编辑规则"
                >
                  <Pencil className="size-3.5" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-8 px-2 text-rose-300 hover:bg-rose-500/15 hover:text-rose-200"
                  data-testid={`btn-mon-rule-delete-${r.id}`}
                  onClick={() => setDeleting(r)}
                  title="删除规则"
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      <RuleDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        rule={editing}
        hosts={hosts}
        targets={targets}
        onSaved={(r) => {
          onNotify(editing ? `规则「${r.name}」已更新` : `规则「${r.name}」已创建`, "success");
          onChanged();
        }}
      />

      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(v) => {
          if (!v) setDeleting(null);
        }}
        title="删除告警规则"
        description={
          <>
            确认删除规则「<span className="font-medium text-slate-200">{deleting?.name}</span>」？已有告警历史会保留。
          </>
        }
        confirmText="确认删除"
        busy={delBusy}
        onConfirm={confirmDelete}
        testId="mon-rule-delete-dialog"
        confirmTestId="btn-mon-rule-delete-confirm"
      />
    </div>
  );
}
