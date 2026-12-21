"use client";

import * as React from "react";
import { AlertTriangle, Bell, Check, ChevronDown, Server, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  COMPARATOR_LABEL,
  METRIC_OPTIONS,
  SEVERITY_LABEL,
  errMsg,
  monApi,
  type Channel,
  type Rule,
  type Target,
} from "./types";

/* ------------------------------ 通用确认框 ------------------------------ */

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmText = "确认",
  danger = true,
  onConfirm,
  testId = "mon-confirm-dialog",
  confirmTestId = "btn-mon-confirm",
  busy = false,
  children,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  title: string;
  description?: React.ReactNode;
  confirmText?: string;
  danger?: boolean;
  onConfirm: () => void | Promise<void>;
  testId?: string;
  confirmTestId?: string;
  busy?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" data-testid={testId}>
        <DialogHeader>
          <div className="flex items-center gap-2">
            <span className={cn("flex size-8 items-center justify-center rounded-lg", danger ? "bg-rose-500/15 text-rose-300" : "bg-cyan-500/15 text-cyan-300")}>
              <AlertTriangle className="size-4" />
            </span>
            <DialogTitle className="text-base">{title}</DialogTitle>
          </div>
          {description ? <DialogDescription className="pt-1 text-xs leading-relaxed">{description}</DialogDescription> : null}
        </DialogHeader>
        {children}
        <DialogFooter>
          <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChange(false)} data-testid={`${confirmTestId}-cancel`}>
            取消
          </Button>
          <Button
            type="button"
            variant={danger ? "destructive" : "default"}
            size="sm"
            disabled={busy}
            onClick={() => void onConfirm()}
            data-testid={confirmTestId}
          >
            {confirmText}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------ 添加监控目标 ------------------------------ */

export function AddTargetDialog({
  open,
  onOpenChange,
  hosts,
  existingTargets,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  hosts: import("@/lib/types").HostPublic[];
  existingTargets: Target[];
  onSaved: (t: Target) => void;
}) {
  const [hostId, setHostId] = React.useState("");
  const [intervalSec, setIntervalSec] = React.useState("60");
  const [enabled, setEnabled] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => {
    if (!open) return;
    setError(null);
    const firstFree = hosts.find((h) => !existingTargets.some((t) => t.hostId === h.id));
    setHostId((prev) => (prev && hosts.some((h) => h.id === prev) ? prev : firstFree?.id || hosts[0]?.id || ""));
    setIntervalSec("60");
    setEnabled(true);
  }, [open, hosts, existingTargets]);

  const submit = async () => {
    setError(null);
    const iv = Number(intervalSec);
    if (!hostId) {
      setError("请选择要监控的主机");
      return;
    }
    if (!Number.isFinite(iv) || iv < 1 || iv > 86400) {
      setError("采集间隔必须在 1-86400 秒之间（正式环境最小 15 秒）");
      return;
    }
    setSaving(true);
    try {
      const res = await monApi<{ ok: boolean; target: Target; hostName?: string }>("/targets", {
        method: "POST",
        body: JSON.stringify({ hostId, intervalSec: Math.floor(iv), enabled }),
      });
      onSaved({ ...res.target, hostName: res.hostName });
      onOpenChange(false);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" data-testid="mon-target-dialog">
        <DialogHeader>
          <DialogTitle>添加监控主机</DialogTitle>
          <DialogDescription>选择一台已添加的 SSH 主机作为监控目标，后台将按采集间隔通过 SSH 采集主机指标。</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <Label htmlFor="mon-target-host">目标主机</Label>
            <div className="relative mt-1.5">
              <select
                id="mon-target-host"
                data-testid="mon-target-host"
                value={hostId}
                onChange={(e) => setHostId(e.target.value)}
                disabled={hosts.length === 0}
                className="h-9 w-full appearance-none rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 pr-8 text-sm text-slate-100 focus:border-cyan-400/65 focus:outline-none focus:ring-[3px] focus:ring-cyan-400/15"
              >
                {hosts.length === 0 ? <option value="">暂无可用主机</option> : null}
                {hosts.map((h) => {
                  const already = existingTargets.some((t) => t.hostId === h.id);
                  return (
                    <option key={h.id} value={h.id}>
                      {h.name}（{h.username}@{h.host}:{h.port}）{already ? " · 已监控" : ""}
                    </option>
                  );
                })}
              </select>
              <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-slate-400" />
            </div>
          </div>
          <div>
            <Label htmlFor="mon-target-interval">采集间隔（秒）</Label>
            <Input
              id="mon-target-interval"
              data-testid="mon-target-interval"
              type="number"
              min={1}
              max={86400}
              value={intervalSec}
              onChange={(e) => setIntervalSec(e.target.value)}
              className="mt-1.5"
            />
            <p className="mt-1 text-[11px] text-slate-500">默认 60 秒，正式环境最小 15 秒；测试模式（NEBULA_MONITOR_TEST=1）可低至 1 秒。</p>
          </div>
          <div className="flex items-center justify-between rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5">
            <div>
              <div className="text-xs font-medium text-slate-200">启用后台采集</div>
              <div className="text-[11px] text-slate-500">关闭后仅保留目标配置，不自动采集</div>
            </div>
            <Switch checked={enabled} onCheckedChange={setEnabled} data-testid="mon-target-enabled" aria-label="启用后台采集" />
          </div>
          {error ? (
            <div className="flex items-start gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" data-testid="mon-target-error">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="button" size="sm" disabled={saving || hosts.length === 0} onClick={() => void submit()} data-testid="btn-mon-target-save">
            {saving ? "保存中…" : "保存目标"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------ 规则编辑对话框 ------------------------------ */

export interface RuleFormValues {
  name: string;
  hostId: string;
  metric: string;
  comparator: string;
  threshold: string;
  failCount: string;
  durationSec: string;
  severity: "info" | "warning" | "critical";
  cooldownSec: string;
  enabled: boolean;
  notifyResolved: boolean;
  siteUrl: string;
  siteDomain: string;
  sitePort: string;
  processName: string;
}

const NUMERIC_COMPARATORS = [">", ">=", "<", "<=", "==", "!="];
const DOWN_COMPARATORS = ["down", "==", "!="];

export function emptyRuleForm(): RuleFormValues {
  return {
    name: "",
    hostId: "",
    metric: "cpu_percent",
    comparator: ">",
    threshold: "85",
    failCount: "1",
    durationSec: "0",
    severity: "warning",
    cooldownSec: "300",
    enabled: true,
    notifyResolved: false,
    siteUrl: "",
    siteDomain: "",
    sitePort: "",
    processName: "",
  };
}

export function ruleToForm(r: Rule): RuleFormValues {
  return {
    name: r.name,
    hostId: r.hostId || "",
    metric: r.metric,
    comparator: r.comparator,
    threshold: String(r.threshold),
    failCount: String(r.failCount || 1),
    durationSec: String(r.durationSec || 0),
    severity: r.severity,
    cooldownSec: String(r.cooldownSec),
    enabled: r.enabled,
    notifyResolved: Boolean(r.notifyResolved),
    siteUrl: r.target?.url || "",
    siteDomain: r.target?.domain || "",
    sitePort: r.target?.port ? String(r.target.port) : "",
    processName: r.target?.processName || "",
  };
}

export function RuleDialog({
  open,
  onOpenChange,
  rule,
  hosts,
  targets,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  rule: Rule | null;
  hosts: import("@/lib/types").HostPublic[];
  targets: Target[];
  onSaved: (r: Rule) => void;
}) {
  const editing = Boolean(rule);
  const [form, setForm] = React.useState<RuleFormValues>(emptyRuleForm());
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => {
    if (!open) return;
    setError(null);
    setForm(rule ? ruleToForm(rule) : emptyRuleForm());
  }, [open, rule]);

  const metricInfo = METRIC_OPTIONS.find((m) => m.value === form.metric) || METRIC_OPTIONS[0];
  const comparators = metricInfo.numeric ? NUMERIC_COMPARATORS : DOWN_COMPARATORS;

  const set = <K extends keyof RuleFormValues>(k: K, v: RuleFormValues[K]) => {
    setForm((prev) => {
      const next = { ...prev, [k]: v };
      if (k === "metric") {
        const info = METRIC_OPTIONS.find((m) => m.value === v);
        if (info && !info.numeric) {
          next.comparator = "down";
          next.failCount = "1";
          next.durationSec = "0";
        } else {
          next.comparator = ">";
          if (v === "load1") next.threshold = "4";
          else if (v === "load_per_core") next.threshold = "1";
          else next.threshold = "85";
        }
      }
      return next;
    });
  };

  const validate = (): string | null => {
    if (!form.name.trim()) return "请输入规则名称";
    if (form.name.trim().length > 120) return "规则名称最多 120 个字符";
    if (metricInfo.numeric) {
      const th = Number(form.threshold);
      if (form.threshold.trim() === "" || !Number.isFinite(th)) return "阈值必须是有效数字";
      if (th < 0) return "阈值不能为负数";
      if (metricInfo.unit === "%" && th > 100) return "百分比阈值不能超过 100";
    }
    if (form.metric === "site_down") {
      if (!form.siteUrl.trim() && !form.sitePort.trim()) return "请填写站点 URL（http/https）或端口";
      if (form.siteUrl.trim()) {
        if (!/^https?:\/\//i.test(form.siteUrl.trim())) return "站点 URL 必须以 http:// 或 https:// 开头";
        if (/[\s"'`\\<>]/.test(form.siteUrl.trim())) return "站点 URL 不能包含空白、引号或尖括号";
      } else {
        const p = Number(form.sitePort);
        if (!Number.isInteger(p) || p < 1 || p > 65535) return "端口必须是 1-65535 的整数";
      }
    }
    if (form.metric === "process_missing") {
      const pn = form.processName.trim();
      if (!pn) return "请填写进程名";
      if (!/^[a-zA-Z0-9_.][a-zA-Z0-9_.@:+-]{0,63}$/.test(pn)) return "进程名仅允许字母、数字与 _ . @ : + - 字符（1-64 位）";
    }
    const fc = Number(form.failCount || "1");
    if (!Number.isInteger(fc) || fc < 1 || fc > 100) return "连续次数必须是 1-100 的整数";
    const ds = Number(form.durationSec || "0");
    if (!Number.isInteger(ds) || ds < 0 || ds > 3600) return "持续时间必须在 0-3600 秒之间";
    const cd = Number(form.cooldownSec);
    if (!Number.isInteger(cd) || cd < 0 || cd > 86400) return "冷却时间必须在 0-86400 秒之间";
    return null;
  };

  const submit = async () => {
    const v = validate();
    if (v) {
      setError(v);
      return;
    }
    setError(null);
    const target: Record<string, unknown> = {};
    if (form.metric === "site_down") {
      if (form.siteUrl.trim()) target.url = form.siteUrl.trim();
      else {
        target.port = Number(form.sitePort);
        if (form.siteDomain.trim()) target.domain = form.siteDomain.trim();
      }
    }
    if (form.metric === "process_missing") target.processName = form.processName.trim();
    const body = {
      name: form.name.trim(),
      hostId: form.hostId,
      metric: form.metric,
      comparator: form.comparator,
      threshold: metricInfo.numeric ? Number(form.threshold) : 1,
      failCount: Number(form.failCount || "1"),
      durationSec: Number(form.durationSec || "0"),
      severity: form.severity,
      cooldownSec: Number(form.cooldownSec),
      enabled: form.enabled,
      notifyResolved: form.notifyResolved,
      target: Object.keys(target).length > 0 || form.metric === "site_down" ? target : undefined,
    };
    setSaving(true);
    try {
      const res = editing && rule
        ? await monApi<{ ok: boolean; rule: Rule }>(`/rules/${rule.id}`, { method: "PATCH", body: JSON.stringify(body) })
        : await monApi<{ ok: boolean; rule: Rule }>("/rules", { method: "POST", body: JSON.stringify(body) });
      onSaved(res.rule);
      onOpenChange(false);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setSaving(false);
    }
  };

  const hostOptions = React.useMemo(() => {
    const seen = new Set<string>();
    const list: { id: string; label: string }[] = [];
    for (const h of hosts) {
      if (!seen.has(h.id)) {
        seen.add(h.id);
        list.push({ id: h.id, label: `${h.name}（${h.host}）` });
      }
    }
    for (const t of targets) {
      if (!seen.has(t.hostId)) {
        seen.add(t.hostId);
        list.push({ id: t.hostId, label: t.hostName || t.name || t.hostId });
      }
    }
    return list;
  }, [hosts, targets]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPanel className="max-w-xl" data-testid="mon-rule-dialog">
        <DialogHeader className="border-b border-white/[0.06] px-5 py-4">
          <DialogTitle className="flex items-center gap-2 text-base">
            <Bell className="size-4 text-rose-300" />
            {editing ? "编辑告警规则" : "新建告警规则"}
          </DialogTitle>
          <DialogDescription className="text-xs">设置监控指标阈值与通知策略；触发后按冷却时间通知启用的渠道。</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-3 px-5 py-4">
          <div>
            <Label htmlFor="mon-rule-name">规则名称</Label>
            <Input
              id="mon-rule-name"
              data-testid="mon-rule-name"
              value={form.name}
              onChange={(e) => set("name", e.target.value)}
              placeholder="例如：CPU 使用率过高"
              className="mt-1.5"
              maxLength={120}
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="mon-rule-host">监控目标</Label>
              <div className="relative mt-1.5">
                <select
                  id="mon-rule-host"
                  data-testid="mon-rule-host"
                  value={form.hostId}
                  onChange={(e) => set("hostId", e.target.value)}
                  className="h-9 w-full appearance-none rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 pr-8 text-sm text-slate-100 focus:border-cyan-400/65 focus:outline-none focus:ring-[3px] focus:ring-cyan-400/15"
                >
                  <option value="">全部主机</option>
                  {hostOptions.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.label}
                    </option>
                  ))}
                </select>
                <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-slate-400" />
              </div>
            </div>
            <div>
              <Label htmlFor="mon-rule-metric">指标类型</Label>
              <div className="relative mt-1.5">
                <select
                  id="mon-rule-metric"
                  data-testid="mon-rule-metric"
                  value={form.metric}
                  onChange={(e) => set("metric", e.target.value)}
                  className="h-9 w-full appearance-none rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 pr-8 text-sm text-slate-100 focus:border-cyan-400/65 focus:outline-none focus:ring-[3px] focus:ring-cyan-400/15"
                >
                  {METRIC_OPTIONS.map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.label}
                    </option>
                  ))}
                </select>
                <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-slate-400" />
              </div>
            </div>
          </div>

          {metricInfo.numeric ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <Label htmlFor="mon-rule-comparator">比较符</Label>
                <div className="relative mt-1.5">
                  <select
                    id="mon-rule-comparator"
                    data-testid="mon-rule-comparator"
                    value={form.comparator}
                    onChange={(e) => set("comparator", e.target.value)}
                    className="h-9 w-full appearance-none rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 pr-8 text-sm text-slate-100 focus:border-cyan-400/65 focus:outline-none focus:ring-[3px] focus:ring-cyan-400/15"
                  >
                    {NUMERIC_COMPARATORS.map((c) => (
                      <option key={c} value={c}>
                        {COMPARATOR_LABEL[c] || c}
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-slate-400" />
                </div>
              </div>
              <div>
                <Label htmlFor="mon-rule-threshold">阈值{metricInfo.unit ? `（${metricInfo.unit}）` : ""}</Label>
                <Input
                  id="mon-rule-threshold"
                  data-testid="mon-rule-threshold"
                  type="number"
                  step="any"
                  min={0}
                  value={form.threshold}
                  onChange={(e) => set("threshold", e.target.value)}
                  className="mt-1.5"
                />
              </div>
            </div>
          ) : null}

          {form.metric === "site_down" ? (
            <div className="space-y-3 rounded-xl border border-cyan-400/15 bg-cyan-400/[0.04] p-3" data-testid="mon-rule-site-fields">
              <div>
                <Label htmlFor="mon-rule-site-url">站点 URL（http/https）</Label>
                <Input
                  id="mon-rule-site-url"
                  data-testid="mon-rule-site-url"
                  value={form.siteUrl}
                  onChange={(e) => set("siteUrl", e.target.value)}
                  placeholder="http://127.0.0.1:8080/health"
                  className="mt-1.5"
                />
                <p className="mt-1 text-[11px] text-slate-500">将在目标主机上通过 curl 探测，状态码 &lt; 500 视为可访问（超时 5 秒）。</p>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <Label htmlFor="mon-rule-site-domain">或：本机端口 / 域名</Label>
                  <Input
                    id="mon-rule-site-port"
                    data-testid="mon-rule-site-port"
                    type="number"
                    min={1}
                    max={65535}
                    value={form.sitePort}
                    onChange={(e) => set("sitePort", e.target.value)}
                    placeholder="端口，如 80"
                    className="mt-1.5"
                  />
                </div>
                <div>
                  <Label htmlFor="mon-rule-site-domain">Host 域名（可选）</Label>
                  <Input
                    id="mon-rule-site-domain"
                    data-testid="mon-rule-site-domain"
                    value={form.siteDomain}
                    onChange={(e) => set("siteDomain", e.target.value)}
                    placeholder="example.com"
                    className="mt-1.5"
                  />
                </div>
              </div>
            </div>
          ) : null}

          {form.metric === "process_missing" ? (
            <div className="rounded-xl border border-cyan-400/15 bg-cyan-400/[0.04] p-3" data-testid="mon-rule-process-fields">
              <Label htmlFor="mon-rule-process">进程名（pgrep -f 匹配）</Label>
              <Input
                id="mon-rule-process"
                data-testid="mon-rule-process"
                value={form.processName}
                onChange={(e) => set("processName", e.target.value)}
                placeholder="例如：nginx 或 python3"
                className="mt-1.5"
              />
              <p className="mt-1 text-[11px] text-slate-500">仅允许字母、数字与 _ . @ : + - 字符；匹配不到进程时告警。</p>
            </div>
          ) : null}

          {!metricInfo.numeric ? (
            <div>
              <Label htmlFor="mon-rule-comparator-down">触发条件</Label>
              <div className="relative mt-1.5">
                <select
                  id="mon-rule-comparator-down"
                  data-testid="mon-rule-comparator"
                  value={form.comparator}
                  onChange={(e) => set("comparator", e.target.value)}
                  className="h-9 w-full appearance-none rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 pr-8 text-sm text-slate-100 focus:border-cyan-400/65 focus:outline-none focus:ring-[3px] focus:ring-cyan-400/15"
                >
                  {DOWN_COMPARATORS.map((c) => (
                    <option key={c} value={c}>
                      {c === "down" ? "异常 / 不可用（down）" : c === "==" ? "等于异常（==）" : "不等于异常（!=，即恢复时触发）"}
                    </option>
                  ))}
                </select>
                <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-slate-400" />
              </div>
              {form.metric === "host_down" ? <p className="mt-1 text-[11px] text-slate-500">SSH 连接失败或指标采集失败时视为主机离线。</p> : null}
              {form.metric === "nginx_down" ? <p className="mt-1 text-[11px] text-slate-500">在目标主机执行 systemctl is-active nginx，非 active 时触发。</p> : null}
            </div>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <Label htmlFor="mon-rule-severity">严重级别</Label>
              <div className="relative mt-1.5">
                <select
                  id="mon-rule-severity"
                  data-testid="mon-rule-severity"
                  value={form.severity}
                  onChange={(e) => set("severity", e.target.value as RuleFormValues["severity"])}
                  className="h-9 w-full appearance-none rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 pr-8 text-sm text-slate-100 focus:border-cyan-400/65 focus:outline-none focus:ring-[3px] focus:ring-cyan-400/15"
                >
                  {(["info", "warning", "critical"] as const).map((s) => (
                    <option key={s} value={s}>
                      {SEVERITY_LABEL[s]}（{s}）
                    </option>
                  ))}
                </select>
                <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-slate-400" />
              </div>
            </div>
            <div>
              <Label htmlFor="mon-rule-failcount">连续次数（触发前）</Label>
              <Input
                id="mon-rule-failcount"
                data-testid="mon-rule-failcount"
                type="number"
                min={1}
                max={100}
                value={form.failCount}
                onChange={(e) => set("failCount", e.target.value)}
                className="mt-1.5"
              />
            </div>
            <div>
              <Label htmlFor="mon-rule-cooldown">冷却时间（秒）</Label>
              <Input
                id="mon-rule-cooldown"
                data-testid="mon-rule-cooldown"
                type="number"
                min={0}
                max={86400}
                value={form.cooldownSec}
                onChange={(e) => set("cooldownSec", e.target.value)}
                className="mt-1.5"
              />
            </div>
          </div>

          <div className="grid gap-2 sm:grid-cols-2">
            <div className="flex items-center justify-between rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5">
              <div>
                <div className="text-xs font-medium text-slate-200">启用规则</div>
                <div className="text-[11px] text-slate-500">保存后立即参与评估</div>
              </div>
              <Switch checked={form.enabled} onCheckedChange={(v) => set("enabled", v)} data-testid="mon-rule-enabled" aria-label="启用规则" />
            </div>
            <div className="flex items-center justify-between rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5">
              <div>
                <div className="text-xs font-medium text-slate-200">恢复通知</div>
                <div className="text-[11px] text-slate-500">指标恢复正常时发送 resolved</div>
              </div>
              <Switch checked={form.notifyResolved} onCheckedChange={(v) => set("notifyResolved", v)} data-testid="mon-rule-notify-resolved" aria-label="恢复通知" />
            </div>
          </div>

          {error ? (
            <div className="flex items-start gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" data-testid="mon-rule-error" role="alert">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          ) : null}
        </DialogBody>
        <DialogFooter className="border-t border-white/[0.06] px-5 py-3">
          <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="button" size="sm" disabled={saving} onClick={() => void submit()} data-testid="btn-mon-rule-save">
            {saving ? "保存中…" : editing ? "保存修改" : "创建规则"}
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  );
}

/* ------------------------------ 渠道编辑对话框 ------------------------------ */

export function ChannelDialog({
  open,
  onOpenChange,
  channel,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  channel: Channel | null;
  onSaved: (c: Channel) => void;
}) {
  const editing = Boolean(channel);
  const [type, setType] = React.useState<"webhook" | "browser">("webhook");
  const [name, setName] = React.useState("");
  const [url, setUrl] = React.useState("");
  const [method, setMethod] = React.useState("POST");
  const [headers, setHeaders] = React.useState<{ k: string; v: string }[]>([]);
  const [enabled, setEnabled] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => {
    if (!open) return;
    setError(null);
    if (channel) {
      setType(channel.type);
      setName(channel.name);
      setUrl(channel.url || "");
      setMethod(channel.method || "POST");
      setHeaders(Object.entries(channel.headers || {}).map(([k, v]) => ({ k, v })));
      setEnabled(channel.enabled);
    } else {
      setType("webhook");
      setName("");
      setUrl("");
      setMethod("POST");
      setHeaders([]);
      setEnabled(true);
    }
  }, [open, channel]);

  const submit = async () => {
    setError(null);
    if (!name.trim()) {
      setError("请输入渠道名称");
      return;
    }
    if (type === "webhook") {
      if (!/^https?:\/\//i.test(url.trim())) {
        setError("Webhook URL 必须以 http:// 或 https:// 开头");
        return;
      }
      if (/[\s"'`\\<>]/.test(url.trim())) {
        setError("Webhook URL 不能包含空白、引号或尖括号");
        return;
      }
    }
    const hdr: Record<string, string> = {};
    for (const row of headers) {
      if (!row.k.trim()) continue;
      if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(row.k.trim())) {
        setError(`自定义 Header 名称无效：${row.k}`);
        return;
      }
      hdr[row.k.trim()] = row.v;
    }
    const body = { name: name.trim(), type, url: type === "webhook" ? url.trim() : "", method: type === "webhook" ? method : "", headers: type === "webhook" ? hdr : undefined, enabled };
    setSaving(true);
    try {
      const res = editing && channel
        ? await monApi<{ ok: boolean; channel: Channel }>(`/channels/${channel.id}`, { method: "PATCH", body: JSON.stringify(body) })
        : await monApi<{ ok: boolean; channel: Channel }>("/channels", { method: "POST", body: JSON.stringify(body) });
      onSaved(res.channel);
      onOpenChange(false);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPanel className="max-w-lg" data-testid="mon-channel-dialog">
        <DialogHeader className="border-b border-white/[0.06] px-5 py-4">
          <DialogTitle className="text-base">{editing ? "编辑通知渠道" : "新建通知渠道"}</DialogTitle>
          <DialogDescription className="text-xs">Webhook 以 JSON POST 发送告警；浏览器站内通知在面板打开时通过 Toast 与系统通知提醒。</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-3 px-5 py-4">
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                { v: "webhook", label: "Webhook", hint: "HTTP POST JSON 到自定义 URL" },
                { v: "browser", label: "浏览器站内通知", hint: "面板内 Toast + Notification API" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.v}
                type="button"
                data-testid={`mon-channel-type-${opt.v}`}
                data-active={type === opt.v ? "true" : "false"}
                onClick={() => setType(opt.v)}
                className={cn(
                  "rounded-xl border px-3 py-2.5 text-left transition-all",
                  type === opt.v
                    ? "border-rose-400/50 bg-rose-500/[0.10] shadow-[0_0_20px_-10px_rgba(244,63,94,0.8)]"
                    : "border-white/[0.08] bg-white/[0.02] hover:border-white/[0.18]",
                )}
              >
                <div className="flex items-center gap-1.5 text-xs font-medium text-slate-100">
                  {type === opt.v ? <Check className="size-3.5 text-rose-300" /> : null}
                  {opt.label}
                </div>
                <div className="mt-1 text-[11px] leading-snug text-slate-500">{opt.hint}</div>
              </button>
            ))}
          </div>
          <div>
            <Label htmlFor="mon-channel-name">渠道名称</Label>
            <Input
              id="mon-channel-name"
              data-testid="mon-channel-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={type === "webhook" ? "例如：运维钉钉 Webhook" : "浏览器站内通知"}
              className="mt-1.5"
              maxLength={120}
            />
          </div>
          {type === "webhook" ? (
            <>
              <div>
                <Label htmlFor="mon-channel-url">Webhook URL</Label>
                <Input
                  id="mon-channel-url"
                  data-testid="mon-channel-url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://hooks.example.com/nebula"
                  className="mt-1.5 mono text-xs"
                />
              </div>
              <div>
                <Label htmlFor="mon-channel-method">请求方法</Label>
                <select
                  id="mon-channel-method"
                  data-testid="mon-channel-method"
                  value={method}
                  onChange={(e) => setMethod(e.target.value)}
                  className="mt-1.5 h-9 w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 text-sm text-slate-100 focus:border-cyan-400/65 focus:outline-none focus:ring-[3px] focus:ring-cyan-400/15"
                >
                  <option value="POST">POST</option>
                  <option value="PUT">PUT</option>
                </select>
              </div>
              <div>
                <div className="flex items-center justify-between">
                  <Label>自定义 Headers（可选）</Label>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-[11px]"
                    data-testid="btn-mon-channel-add-header"
                    onClick={() => setHeaders((prev) => [...prev, { k: "", v: "" }])}
                  >
                    + 添加 Header
                  </Button>
                </div>
                {headers.length === 0 ? (
                  <p className="mt-1.5 text-[11px] text-slate-500">默认发送 Content-Type: application/json，可附加认证 Token 等请求头。</p>
                ) : (
                  <div className="mt-1.5 space-y-2">
                    {headers.map((row, i) => (
                      <div key={i} className="flex items-center gap-2">
                        <Input
                          value={row.k}
                          onChange={(e) => setHeaders((prev) => prev.map((r, idx) => (idx === i ? { ...r, k: e.target.value } : r)))}
                          placeholder="Header 名称"
                          data-testid={`mon-channel-header-key-${i}`}
                          className="mono h-8 text-xs"
                        />
                        <Input
                          value={row.v}
                          onChange={(e) => setHeaders((prev) => prev.map((r, idx) => (idx === i ? { ...r, v: e.target.value } : r)))}
                          placeholder="值"
                          data-testid={`mon-channel-header-val-${i}`}
                          className="mono h-8 text-xs"
                        />
                        <button
                          type="button"
                          onClick={() => setHeaders((prev) => prev.filter((_, idx) => idx !== i))}
                          className="rounded-md p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                          aria-label="删除 Header"
                        >
                          <X className="size-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="rounded-xl border border-cyan-400/20 bg-cyan-400/[0.05] px-3 py-2.5 text-[11px] leading-relaxed text-slate-300">
              浏览器站内通知是内置的免配置渠道：告警触发后，面板轮询告警历史，以 Toast 提示并在浏览器允许时调用系统 Notification API 弹出通知。请确保浏览器允许本页面发送通知。
            </div>
          )}
          <div className="flex items-center justify-between rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5">
            <div>
              <div className="text-xs font-medium text-slate-200">启用渠道</div>
              <div className="text-[11px] text-slate-500">告警触发时向该渠道发送通知</div>
            </div>
            <Switch checked={enabled} onCheckedChange={setEnabled} data-testid="mon-channel-enabled" aria-label="启用渠道" />
          </div>
          {error ? (
            <div className="flex items-start gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" data-testid="mon-channel-error" role="alert">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          ) : null}
        </DialogBody>
        <DialogFooter className="border-t border-white/[0.06] px-5 py-3">
          <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="button" size="sm" disabled={saving} onClick={() => void submit()} data-testid="btn-mon-channel-save">
            {saving ? "保存中…" : editing ? "保存修改" : "创建渠道"}
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  );
}

/* ------------------------------ fail2ban 封禁 IP 对话框 ------------------------------ */

export function BanIPDialog({
  open,
  onOpenChange,
  jails,
  onConfirm,
  busy,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  jails: import("./types").JailStatus[];
  onConfirm: (jail: string, ip: string) => Promise<void>;
  busy: boolean;
}) {
  const [jail, setJail] = React.useState("");
  const [ip, setIp] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!open) return;
    setError(null);
    setIp("");
    const custom = jails.find((j) => !["sshd", "ssh", "recidive"].includes(j.name.toLowerCase()));
    setJail(custom?.name || jails[0]?.name || "");
  }, [open, jails]);

  const systemJail = ["sshd", "ssh", "sshd-ddos", "recidive"].includes(jail.toLowerCase());

  const submit = async () => {
    setError(null);
    if (!jail) {
      setError("请选择 jail");
      return;
    }
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(jail)) {
      setError("jail 名称无效");
      return;
    }
    const v = ip.trim();
    const isV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(v);
    const isV6 = v.includes(":") && /^[0-9a-fA-F:]+$/.test(v) && v.split(":").length >= 3;
    if (!isV4 && !isV6) {
      setError("请输入合法的 IPv4 或 IPv6 地址");
      return;
    }
    if (systemJail) {
      setError("为安全起见禁止对系统 jail 执行封禁操作，请选择自定义测试 jail");
      return;
    }
    if (v === "127.0.0.1" || v === "::1") {
      setError("禁止封禁回环地址");
      return;
    }
    try {
      await onConfirm(jail, v);
      onOpenChange(false);
    } catch (err) {
      setError(errMsg(err));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" data-testid="mon-f2b-ban-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Server className="size-4 text-rose-300" />
            封禁 IP
          </DialogTitle>
          <DialogDescription className="text-xs">通过 fail2ban-client set &lt;jail&gt; banip &lt;ip&gt; 将该 IP 加入封禁列表；系统 jail（如 sshd）仅允许解封。</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <Label htmlFor="mon-f2b-ban-jail">Jail</Label>
            <div className="relative mt-1.5">
              <select
                id="mon-f2b-ban-jail"
                data-testid="mon-f2b-ban-jail"
                value={jail}
                onChange={(e) => setJail(e.target.value)}
                className="h-9 w-full appearance-none rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 pr-8 text-sm text-slate-100 focus:border-cyan-400/65 focus:outline-none focus:ring-[3px] focus:ring-cyan-400/15"
              >
                {jails.length === 0 ? <option value="">暂无 jail</option> : null}
                {jails.map((j) => (
                  <option key={j.name} value={j.name}>
                    {j.name}
                    {["sshd", "ssh", "recidive"].includes(j.name.toLowerCase()) ? "（系统 jail，仅解封）" : ""}
                  </option>
                ))}
              </select>
              <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-slate-400" />
            </div>
          </div>
          <div>
            <Label htmlFor="mon-f2b-ban-ip">IP 地址</Label>
            <Input
              id="mon-f2b-ban-ip"
              data-testid="mon-f2b-ban-ip"
              value={ip}
              onChange={(e) => setIp(e.target.value)}
              placeholder="例如：192.0.2.123（TEST-NET 测试地址）"
              className="mono mt-1.5 text-xs"
            />
          </div>
          {error ? (
            <div className="flex items-start gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" data-testid="mon-f2b-ban-error" role="alert">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="button" variant="destructive" size="sm" disabled={busy || !jail} onClick={() => void submit()} data-testid="btn-mon-f2b-ban-confirm">
            {busy ? "封禁中…" : "确认封禁"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export { Trash2 };
