"use client";

import * as React from "react";
import {
  BellRing,
  CheckSquare,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Send,
  Square,
  Trash2,
  Webhook,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  ALERT_EVENT_OPTIONS,
  ALERT_METHOD_OPTIONS,
  Banner,
  Row,
  SaveButton,
  SectionTitle,
  eventLabel,
  methodLabel,
  type CenterEffective,
  type OnSaved,
  type CenterSettings,
} from "@/components/settings/centerShared";

interface AlertTask {
  id: string;
  title: string;
  enabled: boolean;
  methods: string[];
  events: string[];
  createdAt: string;
  updatedAt: string;
}

interface AlertLog {
  id: string;
  ts: string;
  taskId: string;
  taskTitle: string;
  event: string;
  message: string;
  result: string;
  ok: boolean;
}

type SubTab = "list" | "settings" | "logs";

function fmtTime(iso?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", { hour12: false });
}

export function AlertSettings({
  settings,
  effective,
  onSaved,
}: {
  settings: CenterSettings;
  effective: CenterEffective;
  onSaved: OnSaved;
}) {
  const [tab, setTab] = React.useState<SubTab>("list");
  const [tasks, setTasks] = React.useState<AlertTask[]>([]);
  const [logs, setLogs] = React.useState<AlertLog[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [statusFilter, setStatusFilter] = React.useState<"all" | "running" | "stopped">("all");
  const [query, setQuery] = React.useState("");
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [batchAction, setBatchAction] = React.useState("enable");
  const [busyId, setBusyId] = React.useState<string | null>(null);

  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<AlertTask | null>(null);
  const [taskTitle, setTaskTitle] = React.useState("");
  const [taskMethods, setTaskMethods] = React.useState<string[]>(["inbox"]);
  const [taskEvents, setTaskEvents] = React.useState<string[]>(["login_failed"]);
  const [taskSaving, setTaskSaving] = React.useState(false);
  const [deleteTarget, setDeleteTarget] = React.useState<AlertTask | null>(null);

  const [webhookUrl, setWebhookUrl] = React.useState(settings.alerts.webhookUrl);
  const [webhookSecret, setWebhookSecret] = React.useState("");
  const [hasSecret, setHasSecret] = React.useState(settings.alerts.hasSecret);
  const [webhookSaving, setWebhookSaving] = React.useState(false);

  React.useEffect(() => {
    setWebhookUrl(settings.alerts.webhookUrl);
    setHasSecret(settings.alerts.hasSecret);
  }, [settings.alerts]);

  const loadTasks = React.useCallback(async () => {
    try {
      const res = await api<{ tasks: AlertTask[] }>("/api/settings/center/alerts/tasks");
      setTasks(Array.isArray(res.tasks) ? res.tasks : []);
      setSelected((prev) => new Set(Array.from(prev).filter((id) => (res.tasks || []).some((t) => t.id === id))));
    } catch (err) {
      toast.error("读取告警任务失败", { description: errorMessage(err) });
    } finally {
      setLoading(false);
    }
  }, []);

  const loadLogs = React.useCallback(async () => {
    try {
      const res = await api<{ logs: AlertLog[] }>("/api/settings/center/alerts/logs?limit=200");
      setLogs(Array.isArray(res.logs) ? res.logs : []);
    } catch (err) {
      toast.error("读取告警日志失败", { description: errorMessage(err) });
    }
  }, []);

  React.useEffect(() => {
    void loadTasks();
    void loadLogs();
  }, [loadTasks, loadLogs]);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return tasks.filter((t) => {
      if (statusFilter === "running" && !t.enabled) return false;
      if (statusFilter === "stopped" && t.enabled) return false;
      if (!q) return true;
      const hay = [t.title, ...t.events.map(eventLabel), ...t.methods.map(methodLabel)].join(" ").toLowerCase();
      return hay.includes(q);
    });
  }, [tasks, statusFilter, query]);

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const allVisibleSelected = filtered.length > 0 && filtered.every((t) => selected.has(t.id));
  const toggleSelectAll = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const t of filtered) next.delete(t.id);
      } else {
        for (const t of filtered) next.add(t.id);
      }
      return next;
    });
  };

  const openCreate = () => {
    setEditing(null);
    setTaskTitle("");
    setTaskMethods(["inbox"]);
    setTaskEvents(["login_failed"]);
    setDialogOpen(true);
  };

  const openEdit = (t: AlertTask) => {
    setEditing(t);
    setTaskTitle(t.title);
    setTaskMethods([...t.methods]);
    setTaskEvents([...t.events]);
    setDialogOpen(true);
  };

  const saveTask = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (taskSaving) return;
    if (!taskTitle.trim()) {
      toast.error("请输入任务标题");
      return;
    }
    if (taskMethods.length === 0) {
      toast.error("请至少选择一种告警方式");
      return;
    }
    if (taskEvents.length === 0) {
      toast.error("请至少选择一个告警条件");
      return;
    }
    setTaskSaving(true);
    try {
      if (editing) {
        await api(`/api/settings/center/alerts/tasks/${encodeURIComponent(editing.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ title: taskTitle.trim(), methods: taskMethods, events: taskEvents }),
        });
        toast.success("告警任务已更新");
      } else {
        await api("/api/settings/center/alerts/tasks", {
          method: "POST",
          body: JSON.stringify({ title: taskTitle.trim(), methods: taskMethods, events: taskEvents }),
        });
        toast.success("告警任务已创建");
      }
      setDialogOpen(false);
      await loadTasks();
    } catch (err) {
      toast.error("保存告警任务失败", { description: errorMessage(err) });
    } finally {
      setTaskSaving(false);
    }
  };

  const toggleTask = async (t: AlertTask) => {
    setBusyId(t.id);
    try {
      const res = await api<{ task: AlertTask }>(`/api/settings/center/alerts/tasks/${encodeURIComponent(t.id)}/toggle`, { method: "POST", body: JSON.stringify({}) });
      setTasks((list) => list.map((x) => (x.id === t.id ? res.task : x)));
      toast.success(res.task.enabled ? "任务已启动" : "任务已停止", { description: t.title });
    } catch (err) {
      toast.error("切换状态失败", { description: errorMessage(err) });
    } finally {
      setBusyId(null);
    }
  };

  const testTask = async (t: AlertTask) => {
    setBusyId(t.id);
    try {
      const res = await api<{ ok: boolean; results: { method: string; ok: boolean; result: string }[] }>(
        `/api/settings/center/alerts/tasks/${encodeURIComponent(t.id)}/test`,
        { method: "POST", body: JSON.stringify({}) },
      );
      const summary = (res.results || []).map((r) => `${methodLabel(r.method)}：${r.result}`).join("；") || "已触发";
      toast.success("测试告警已发送", { description: summary });
      await loadLogs();
    } catch (err) {
      toast.error("测试告警失败", { description: errorMessage(err) });
    } finally {
      setBusyId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setBusyId(deleteTarget.id);
    try {
      await api(`/api/settings/center/alerts/tasks/${encodeURIComponent(deleteTarget.id)}`, { method: "DELETE" });
      toast.success("告警任务已删除", { description: deleteTarget.title });
      setDeleteTarget(null);
      await loadTasks();
    } catch (err) {
      toast.error("删除失败", { description: errorMessage(err) });
    } finally {
      setBusyId(null);
    }
  };

  const runBatch = async () => {
    if (selected.size === 0) {
      toast.error("请先勾选要操作的任务");
      return;
    }
    try {
      const ids = Array.from(selected);
      if (batchAction === "delete") {
        const res = await api<{ affected: number }>("/api/settings/center/alerts/tasks/batch", {
          method: "POST",
          body: JSON.stringify({ ids, action: "delete" }),
        });
        toast.success(`已删除 ${res.affected} 个告警任务`);
      } else {
        const res = await api<{ affected: number }>("/api/settings/center/alerts/tasks/batch", {
          method: "POST",
          body: JSON.stringify({ ids, action: batchAction }),
        });
        toast.success(`${batchAction === "enable" ? "已启动" : "已停止"} ${res.affected} 个告警任务`);
      }
      setSelected(new Set());
      await loadTasks();
    } catch (err) {
      toast.error("批量操作失败", { description: errorMessage(err) });
    }
  };

  const saveWebhook = async (clearSecret = false) => {
    if (webhookSaving) return;
    setWebhookSaving(true);
    try {
      const body: Record<string, unknown> = { alerts: { webhookUrl: webhookUrl.trim() } };
      if (webhookSecret) body.webhookSecret = webhookSecret;
      if (clearSecret) body.clearWebhookSecret = true;
      const res = await api<{ settings: CenterSettings; effective: CenterEffective; warnings?: string[] }>("/api/settings/center", {
        method: "PATCH",
        body: JSON.stringify(body),
      });
      onSaved(res.settings, res.effective, res.warnings);
      setWebhookSecret("");
      if (clearSecret) {
        setHasSecret(false);
        toast.success("Webhook Secret 已清除");
      } else {
        toast.success("Webhook 设置已保存");
      }
    } catch (err) {
      toast.error("保存 Webhook 设置失败", { description: errorMessage(err) });
    } finally {
      setWebhookSaving(false);
    }
  };

  const testWebhook = async () => {
    setWebhookSaving(true);
    try {
      const res = await api<{ ok: boolean; result: { result?: string; error?: string } }>("/api/settings/center/alerts/test", {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (res.ok) toast.success("测试 Webhook 发送成功", { description: res.result?.result });
      else toast.error("测试 Webhook 发送失败", { description: res.result?.error || res.result?.result });
      await loadLogs();
    } catch (err) {
      toast.error("测试 Webhook 失败", { description: errorMessage(err) });
    } finally {
      setWebhookSaving(false);
    }
  };

  const clearLogs = async () => {
    try {
      await api("/api/settings/center/alerts/logs", { method: "DELETE" });
      toast.success("告警日志已清空");
      setLogs([]);
    } catch (err) {
      toast.error("清空告警日志失败", { description: errorMessage(err) });
    }
  };

  const subTabs: { id: SubTab; label: string; testId: string }[] = [
    { id: "list", label: "告警列表", testId: "settings-alerts-tab-list" },
    { id: "settings", label: "告警设置", testId: "settings-alerts-tab-settings" },
    { id: "logs", label: "告警日志", testId: "settings-alerts-tab-logs" },
  ];

  return (
    <div data-testid="settings-section-alerts" className="space-y-3">
      <div className="glass-panel settings-card p-3 sm:p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-1.5" role="tablist">
            {subTabs.map((st) => (
              <button
                key={st.id}
                type="button"
                role="tab"
                aria-selected={tab === st.id}
                data-testid={st.testId}
                data-active={tab === st.id ? "true" : "false"}
                onClick={() => {
                  setTab(st.id);
                  if (st.id === "logs") void loadLogs();
                  if (st.id === "list") void loadTasks();
                }}
                className={cn(
                  "rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors",
                  tab === st.id
                    ? "border-cyan-400/45 bg-cyan-400/12 text-cyan-100"
                    : "border-[rgba(148,178,255,0.14)] bg-transparent text-slate-400 hover:text-slate-200",
                )}
              >
                {st.label}
              </button>
            ))}
          </div>
          <div className="text-[11px] text-slate-500">
            内置告警任务与「监控告警」插件相互独立；事件触发时写入告警日志并按告警方式发送。
          </div>
        </div>

        {tab === "list" ? (
          <div data-testid="settings-alerts-list-panel">
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <Button size="sm" data-testid="settings-btn-add-alert-task" onClick={openCreate}>
                <Plus className="size-3.5" />
                添加任务
              </Button>
              <div className="flex-1" />
              <div className="flex items-center gap-1 rounded-lg border border-[rgba(148,178,255,0.14)] p-0.5" data-testid="settings-alerts-filter">
                {(
                  [
                    { id: "all", label: "全部" },
                    { id: "running", label: "运行中" },
                    { id: "stopped", label: "已停止" },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    data-testid={`settings-alerts-filter-${f.id}`}
                    data-active={statusFilter === f.id ? "true" : "false"}
                    onClick={() => setStatusFilter(f.id)}
                    className={cn(
                      "rounded-md px-2.5 py-1 text-xs transition-colors",
                      statusFilter === f.id ? "bg-cyan-400/18 text-cyan-100" : "text-slate-400 hover:text-slate-200",
                    )}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
              <div className="relative w-full sm:w-56">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
                <Input
                  data-testid="settings-input-alert-search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="请输入搜索关键词"
                  className="h-8 pl-8 text-xs"
                />
              </div>
              <Button variant="ghost" size="icon-sm" className="size-8" data-testid="settings-btn-refresh-alert-tasks" onClick={() => void loadTasks()} aria-label="刷新告警任务">
                <RefreshCw className="size-3.5" />
              </Button>
            </div>

            <div className="overflow-x-auto rounded-xl border border-[rgba(148,178,255,0.1)]">
              <table className="w-full min-w-[720px] text-left text-xs" data-testid="settings-alerts-table">
                <thead className="bg-[rgba(148,178,255,0.04)] text-[11px] text-slate-500">
                  <tr>
                    <th className="w-8 px-2.5 py-2">
                      <button type="button" onClick={toggleSelectAll} aria-label="全选" data-testid="settings-alerts-select-all" className="text-slate-400 hover:text-slate-200">
                        {allVisibleSelected ? <CheckSquare className="size-3.5" /> : <Square className="size-3.5" />}
                      </button>
                    </th>
                    <th className="px-2.5 py-2 font-medium">标题</th>
                    <th className="px-2.5 py-2 font-medium">状态</th>
                    <th className="px-2.5 py-2 font-medium">告警方式</th>
                    <th className="px-2.5 py-2 font-medium">告警条件</th>
                    <th className="px-2.5 py-2 text-right font-medium">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {loading ? (
                    <tr>
                      <td colSpan={6} className="px-3 py-10 text-center text-slate-500">正在加载告警任务…</td>
                    </tr>
                  ) : filtered.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-3 py-12 text-center" data-testid="settings-alerts-empty">
                        <div className="mx-auto mb-2 flex size-12 items-center justify-center rounded-2xl border border-dashed border-[rgba(148,178,255,0.18)] text-slate-500">
                          <BellRing className="size-5" />
                        </div>
                        <div className="text-slate-400">{tasks.length === 0 ? "告警列表为空" : "没有匹配的告警任务"}</div>
                        {tasks.length === 0 ? (
                          <div className="mt-1 text-[11px] text-slate-500">点击左上角「添加任务」创建第一条告警任务</div>
                        ) : null}
                      </td>
                    </tr>
                  ) : (
                    filtered.map((t) => (
                      <tr key={t.id} className="border-t border-[rgba(148,178,255,0.08)] hover:bg-[rgba(148,178,255,0.03)]" data-testid="settings-alert-row" data-id={t.id}>
                        <td className="px-2.5 py-2">
                          <button type="button" onClick={() => toggleSelect(t.id)} aria-label={`选择 ${t.title}`} data-testid="settings-alert-select" className="text-slate-400 hover:text-cyan-200">
                            {selected.has(t.id) ? <CheckSquare className="size-3.5 text-cyan-300" /> : <Square className="size-3.5" />}
                          </button>
                        </td>
                        <td className="px-2.5 py-2 font-medium text-slate-100">
                          <div className="max-w-[160px] truncate" title={t.title}>{t.title}</div>
                          <div className="text-[10px] text-slate-500">更新 {fmtTime(t.updatedAt)}</div>
                        </td>
                        <td className="px-2.5 py-2">
                          <Badge variant={t.enabled ? "success" : "secondary"}>{t.enabled ? "运行中" : "已停止"}</Badge>
                        </td>
                        <td className="px-2.5 py-2 text-slate-300">
                          <div className="flex flex-wrap gap-1">
                            {t.methods.map((m) => (
                              <span key={m} className="rounded-md border border-[rgba(148,178,255,0.14)] px-1.5 py-0.5 text-[10px]">{methodLabel(m)}</span>
                            ))}
                          </div>
                        </td>
                        <td className="px-2.5 py-2 text-slate-300">
                          <div className="flex flex-wrap gap-1">
                            {t.events.map((ev) => (
                              <span key={ev} className="rounded-md border border-[rgba(148,178,255,0.14)] px-1.5 py-0.5 text-[10px]">{eventLabel(ev)}</span>
                            ))}
                          </div>
                        </td>
                        <td className="px-2.5 py-2">
                          <div className="flex items-center justify-end gap-1">
                            <Button variant="ghost" size="icon-sm" className="size-7" title="编辑" data-testid="settings-btn-edit-alert" onClick={() => openEdit(t)} aria-label={`编辑 ${t.title}`}>
                              <Pencil className="size-3.5" />
                            </Button>
                            <Button variant="ghost" size="icon-sm" className="size-7" title={t.enabled ? "停止" : "启动"} data-testid="settings-btn-toggle-alert" disabled={busyId === t.id} onClick={() => void toggleTask(t)} aria-label={t.enabled ? "停止" : "启动"}>
                              <span className={cn("size-2 rounded-full", t.enabled ? "bg-emerald-400" : "bg-slate-500")} />
                            </Button>
                            <Button variant="ghost" size="icon-sm" className="size-7" title="立即测试" data-testid="settings-btn-test-alert" disabled={busyId === t.id} onClick={() => void testTask(t)} aria-label={`测试 ${t.title}`}>
                              <Play className="size-3.5" />
                            </Button>
                            <Button variant="ghost" size="icon-sm" className="size-7 text-rose-300 hover:bg-rose-500/10" title="删除" data-testid="settings-btn-delete-alert" onClick={() => setDeleteTarget(t)} aria-label={`删除 ${t.title}`}>
                              <Trash2 className="size-3.5" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[rgba(148,178,255,0.08)] pt-3">
              <label className="flex items-center gap-2 text-xs text-slate-400">
                <input
                  type="checkbox"
                  className="accent-cyan-400"
                  checked={allVisibleSelected}
                  onChange={toggleSelectAll}
                  data-testid="settings-alerts-bottom-select-all"
                />
                已选 {selected.size} 项
              </label>
              <select
                data-testid="settings-select-alert-batch"
                value={batchAction}
                onChange={(e) => setBatchAction(e.target.value)}
                className="field-input h-8 w-36 py-1 text-xs"
              >
                <option value="enable">批量启动</option>
                <option value="disable">批量停止</option>
                <option value="delete">批量删除</option>
              </select>
              <Button size="sm" variant="outline" data-testid="settings-btn-alert-batch" onClick={() => void runBatch()}>
                批量操作
              </Button>
            </div>
          </div>
        ) : null}

        {tab === "settings" ? (
          <div data-testid="settings-alerts-settings-panel" className="space-y-4 pt-1">
            <div>
              <SectionTitle icon={<Webhook className="size-3.5" />} title="Webhook 设置" desc="告警方式选择「Webhook」的任务与面板安全告警将通过此地址发送 JSON 通知（支持 X-Nebula-Secret 签名头）。" />
              <Row label="Webhook URL" hint="支持 http:// 与 https://；请求体为 JSON：{ event, title, message, time, meta }。">
                <Input
                  data-testid="settings-input-webhook-url"
                  value={webhookUrl}
                  onChange={(e) => setWebhookUrl(e.target.value)}
                  placeholder="https://hooks.example.com/nebula"
                  className="sm:max-w-md"
                />
              </Row>
              <Row label="Webhook Secret" hint={hasSecret ? "已设置 Secret（加密存储）；留空保持不变，输入新值可覆盖。" : "可选，发送时放入 X-Nebula-Secret 请求头，用于接收端校验来源。"}>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    data-testid="settings-input-webhook-secret"
                    type="password"
                    value={webhookSecret}
                    onChange={(e) => setWebhookSecret(e.target.value)}
                    placeholder={hasSecret ? "••••••••（已设置）" : "可选"}
                    className="sm:max-w-xs"
                    autoComplete="new-password"
                  />
                  {hasSecret ? (
                    <Button variant="outline" size="sm" data-testid="settings-btn-clear-webhook-secret" disabled={webhookSaving} onClick={() => void saveWebhook(true)}>
                      清除 Secret
                    </Button>
                  ) : null}
                </div>
              </Row>
              <div className="flex flex-wrap items-center gap-2 pt-2">
                <SaveButton onClick={() => void saveWebhook(false)} saving={webhookSaving} testId="settings-btn-save-webhook" icon={<Save className="size-3.5" />} />
                <Button variant="outline" size="sm" data-testid="settings-btn-test-webhook" disabled={webhookSaving || !webhookUrl.trim()} onClick={() => void testWebhook()}>
                  <Send className="size-3.5" />
                  测试发送
                </Button>
                {!effective.authEnabled ? <span className="text-[11px] text-slate-500">注：Webhook 本身不依赖登录鉴权，可用于外部事件通知。</span> : null}
              </div>
            </div>
            <Banner tone="info">
              告警条件可选事件：{ALERT_EVENT_OPTIONS.map((e) => e.label).join("、")}。事件触发时，运行中的任务按配置的告警方式发送，并写入「告警日志」。
            </Banner>
          </div>
        ) : null}

        {tab === "logs" ? (
          <div data-testid="settings-alerts-logs-panel" className="pt-1">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs text-slate-400">最近 {logs.length} 条触发记录（时间 / 任务 / 事件 / 结果）</div>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" data-testid="settings-btn-refresh-alert-logs" onClick={() => void loadLogs()}>
                  <RefreshCw className="size-3.5" /> 刷新
                </Button>
                <Button variant="outline" size="sm" data-testid="settings-btn-clear-alert-logs" disabled={logs.length === 0} onClick={() => void clearLogs()}>
                  <Trash2 className="size-3.5" /> 清空日志
                </Button>
              </div>
            </div>
            <div className="overflow-x-auto rounded-xl border border-[rgba(148,178,255,0.1)]">
              <table className="w-full min-w-[680px] text-left text-xs" data-testid="settings-alert-logs-table">
                <thead className="bg-[rgba(148,178,255,0.04)] text-[11px] text-slate-500">
                  <tr>
                    <th className="px-2.5 py-2 font-medium">时间</th>
                    <th className="px-2.5 py-2 font-medium">任务</th>
                    <th className="px-2.5 py-2 font-medium">事件</th>
                    <th className="px-2.5 py-2 font-medium">内容</th>
                    <th className="px-2.5 py-2 font-medium">结果</th>
                  </tr>
                </thead>
                <tbody>
                  {logs.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-3 py-10 text-center text-slate-500" data-testid="settings-alert-logs-empty">
                        暂无告警日志
                      </td>
                    </tr>
                  ) : (
                    logs.map((lg) => (
                      <tr key={lg.id} className="border-t border-[rgba(148,178,255,0.08)]" data-testid="settings-alert-log-row">
                        <td className="mono whitespace-nowrap px-2.5 py-2 text-slate-400">{fmtTime(lg.ts)}</td>
                        <td className="px-2.5 py-2 text-slate-200">{lg.taskTitle || "—"}</td>
                        <td className="px-2.5 py-2 text-slate-300">{eventLabel(lg.event)}</td>
                        <td className="max-w-[240px] truncate px-2.5 py-2 text-slate-400" title={lg.message}>{lg.message}</td>
                        <td className="px-2.5 py-2">
                          <Badge variant={lg.ok ? "success" : "destructive"}>{lg.ok ? "成功" : "失败"}</Badge>
                          <span className="ml-1.5 text-[11px] text-slate-500">{lg.result}</span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}
      </div>

      {/* 创建/编辑任务对话框 */}
      <Dialog open={dialogOpen} onOpenChange={(open) => !taskSaving && setDialogOpen(open)}>
        <DialogPanel className="max-w-lg" data-testid="settings-alert-dialog" onOpenAutoFocus={(e) => e.preventDefault()}>
          <DialogHeader className="border-b border-[rgba(148,178,255,0.1)] px-5 py-4">
            <DialogTitle className="text-base">{editing ? "编辑告警任务" : "添加告警任务"}</DialogTitle>
            <DialogDescription className="mt-0.5 text-xs">配置标题、告警方式与告警条件；启用后在对应事件发生时自动触发。</DialogDescription>
          </DialogHeader>
          <form onSubmit={saveTask}>
            <DialogBody className="space-y-4 px-5 py-4">
              <div className="space-y-1.5">
                <Label htmlFor="alert-task-title" className="text-xs text-slate-300">标题</Label>
                <Input
                  id="alert-task-title"
                  data-testid="settings-input-alert-title"
                  value={taskTitle}
                  onChange={(e) => setTaskTitle(e.target.value)}
                  placeholder="例如：登录异常告警"
                  maxLength={80}
                />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs text-slate-300">告警方式</Label>
                <div className="flex flex-wrap gap-2">
                  {ALERT_METHOD_OPTIONS.map((m) => {
                    const active = taskMethods.includes(m.id);
                    return (
                      <button
                        key={m.id}
                        type="button"
                        data-testid={`settings-alert-task-method-${m.id}`}
                        data-active={active ? "true" : "false"}
                        onClick={() => setTaskMethods((cur) => (cur.includes(m.id) ? cur.filter((x) => x !== m.id) : [...cur, m.id]))}
                        className={cn(
                          "rounded-lg border px-2.5 py-1 text-xs",
                          active ? "border-cyan-400/45 bg-cyan-400/12 text-cyan-100" : "border-[rgba(148,178,255,0.16)] text-slate-400",
                        )}
                      >
                        {m.label}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs text-slate-300">告警条件（事件类型，可多选）</Label>
                <div className="grid grid-cols-2 gap-1.5">
                  {ALERT_EVENT_OPTIONS.map((ev) => {
                    const active = taskEvents.includes(ev.id);
                    return (
                      <button
                        key={ev.id}
                        type="button"
                        data-testid={`settings-alert-task-event-${ev.id}`}
                        data-active={active ? "true" : "false"}
                        onClick={() => setTaskEvents((cur) => (cur.includes(ev.id) ? cur.filter((x) => x !== ev.id) : [...cur, ev.id]))}
                        className={cn(
                          "flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-left text-xs",
                          active ? "border-cyan-400/45 bg-cyan-400/12 text-cyan-100" : "border-[rgba(148,178,255,0.16)] text-slate-400",
                        )}
                      >
                        <span className={cn("size-2 rounded-full", active ? "bg-cyan-300" : "bg-slate-600")} />
                        {ev.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </DialogBody>
            <DialogFooter className="border-t border-[rgba(148,178,255,0.1)] px-5 py-3">
              <Button type="button" variant="secondary" size="sm" onClick={() => setDialogOpen(false)} disabled={taskSaving}>
                取消
              </Button>
              <Button type="submit" size="sm" data-testid="settings-btn-save-alert-task" disabled={taskSaving}>
                {taskSaving ? "保存中…" : "保存任务"}
              </Button>
            </DialogFooter>
          </form>
        </DialogPanel>
      </Dialog>

      {/* 删除确认 */}
      <Dialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && !busyId && setDeleteTarget(null)}>
        <DialogPanel className="max-w-md" data-testid="settings-alert-delete-dialog" onOpenAutoFocus={(e) => e.preventDefault()}>
          <DialogHeader className="px-5 pb-3 pt-4">
            <DialogTitle className="text-base">删除告警任务</DialogTitle>
            <DialogDescription className="mt-1 text-xs">确认删除任务「{deleteTarget?.title}」吗？已有的告警日志会保留。</DialogDescription>
          </DialogHeader>
          <DialogFooter className="px-5 pb-4">
            <Button variant="outline" size="sm" onClick={() => setDeleteTarget(null)} disabled={Boolean(busyId)}>
              取消
            </Button>
            <Button variant="destructive" size="sm" data-testid="settings-btn-confirm-delete-alert" onClick={() => void confirmDelete()} disabled={Boolean(busyId)}>
              确认删除
            </Button>
          </DialogFooter>
        </DialogPanel>
      </Dialog>
    </div>
  );
}

export default AlertSettings;
