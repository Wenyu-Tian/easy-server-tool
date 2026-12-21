"use client";

import * as React from "react";
import {
  AlertTriangle,
  Bell,
  BellRing,
  Bot,
  Check,
  CircleAlert,
  Info,
  Loader2,
  Package,
  Plug,
  RefreshCw,
  Save,
  Settings2,
  Terminal,
  Webhook,
  Wifi,
  WifiOff,
} from "lucide-react";
import { toast } from "sonner";
import {
  useWenyuState,
  refreshWenyu,
  fetchNeeds,
  loadAgents,
  loadSettings,
  saveSettings,
  ensureWenyuSync,
} from "@/lib/panels/wenyubots/store";
import { getNotifyChannels, testNotify } from "@/lib/panels/wenyubots/api";
import type { AgentInfo, BotSettings, NotifyChannel } from "@/lib/panels/wenyubots/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { errorMessage } from "@/lib/api";
import { cn, formatDateTime, formatRelativeTime } from "@/lib/utils";

export interface BotsSettingsViewProps {
  onNavigate?: (view: string) => void;
  onOpenHost?: (hostId: string) => void;
}

const BROWSER_NOTIFY_KEY = "wenyu-browser-notify";

function navigateTo(view: string, onNavigate?: (view: string) => void): void {
  if (onNavigate) {
    onNavigate(view);
    return;
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("nebula:navigate", { detail: { view } }));
  }
}

/* ---------------- 连接状态 ---------------- */

const CONNECTION_META: Record<string, { label: string; className: string; dot: string }> = {
  live: { label: "实时", className: "border-emerald-400/40 bg-emerald-500/15 text-emerald-200", dot: "bg-emerald-400" },
  polling: { label: "轮询", className: "border-amber-400/40 bg-amber-500/15 text-amber-200", dot: "bg-amber-400" },
  offline: { label: "离线", className: "border-rose-400/40 bg-rose-500/15 text-rose-200", dot: "bg-rose-400" },
  disabled: { label: "已禁用", className: "border-slate-500/50 bg-slate-500/20 text-slate-300", dot: "bg-slate-400" },
  restoring: { label: "恢复中", className: "border-violet-400/40 bg-violet-500/15 text-violet-200", dot: "bg-violet-400" },
  connecting: { label: "连接中", className: "border-cyan-400/40 bg-cyan-500/15 text-cyan-200", dot: "bg-cyan-400" },
  idle: { label: "未连接", className: "border-slate-500/50 bg-slate-500/20 text-slate-400", dot: "bg-slate-500" },
};

/* ---------------- Agents ---------------- */

const AGENT_LABELS: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  shell: "Shell",
};

function agentLabel(id: string): string {
  return AGENT_LABELS[id] || id;
}

function agentIcon(id: string): React.ReactNode {
  if (id === "shell") return <Terminal className="size-4" />;
  return <Bot className="size-4" />;
}

/* ---------------- 引擎设置表单 ---------------- */

interface SettingsForm {
  maxWorkers: string;
  maxAttempts: string;
  taskTimeoutSec: string;
  requirePlanApproval: string;
  heartbeatTimeoutSec: string;
  retentionDays: string;
}

const DEFAULT_FORM: SettingsForm = {
  maxWorkers: "4",
  maxAttempts: "3",
  taskTimeoutSec: "1800",
  requirePlanApproval: "auto",
  heartbeatTimeoutSec: "60",
  retentionDays: "14",
};

function seedForm(s: BotSettings): SettingsForm {
  return {
    maxWorkers: String(s.maxWorkers ?? 4),
    maxAttempts: String(s.maxAttempts ?? 3),
    taskTimeoutSec: String(Math.max(1, Math.round((s.taskTimeoutMs ?? 1800000) / 1000))),
    requirePlanApproval: s.requirePlanApproval || "auto",
    heartbeatTimeoutSec: String(Math.max(1, Math.round((s.heartbeatTimeoutMs ?? 60000) / 1000))),
    retentionDays: String(s.retentionDays ?? 14),
  };
}

function formsEqual(a: SettingsForm, b: SettingsForm): boolean {
  return (
    a.maxWorkers.trim() === b.maxWorkers.trim() &&
    a.maxAttempts.trim() === b.maxAttempts.trim() &&
    a.taskTimeoutSec.trim() === b.taskTimeoutSec.trim() &&
    a.requirePlanApproval === b.requirePlanApproval &&
    a.heartbeatTimeoutSec.trim() === b.heartbeatTimeoutSec.trim() &&
    a.retentionDays.trim() === b.retentionDays.trim()
  );
}

function parseIntStrict(raw: string): number | null {
  const text = raw.trim();
  if (!/^-?\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

type FormErrors = Partial<Record<keyof SettingsForm, string>>;

function validateForm(form: SettingsForm): FormErrors {
  const errors: FormErrors = {};
  const workers = parseIntStrict(form.maxWorkers);
  if (workers === null || workers < 1 || workers > 8) errors.maxWorkers = "请输入 1–8 的整数";
  const attempts = parseIntStrict(form.maxAttempts);
  if (attempts === null || attempts < 1 || attempts > 10) errors.maxAttempts = "请输入 1–10 的整数";
  const timeout = parseIntStrict(form.taskTimeoutSec);
  if (timeout === null || timeout < 30 || timeout > 86400) errors.taskTimeoutSec = "请输入 30–86400 的整数（秒）";
  if (!["auto", "always", "never"].includes(form.requirePlanApproval)) errors.requirePlanApproval = "请选择有效的审批模式";
  const heartbeat = parseIntStrict(form.heartbeatTimeoutSec);
  if (heartbeat === null || heartbeat < 10 || heartbeat > 600) errors.heartbeatTimeoutSec = "请输入 10–600 的整数（秒）";
  const retention = parseIntStrict(form.retentionDays);
  if (retention === null || retention < 1 || retention > 365) errors.retentionDays = "请输入 1–365 的整数";
  return errors;
}

const FIELD_BASE_CLASS =
  "h-9 w-full min-w-0 rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 text-sm text-slate-100 transition-colors placeholder:text-slate-500 hover:border-[rgba(148,178,255,0.28)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/50 disabled:cursor-not-allowed disabled:opacity-50";

/* ---------------- Card helper ---------------- */

function Card({
  id,
  title,
  description,
  icon,
  right,
  children,
}: {
  id?: string;
  title: string;
  description?: string;
  icon?: React.ReactNode;
  right?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section
      data-testid={id}
      className="min-w-0 rounded-xl border border-[rgba(148,178,255,0.12)] bg-[#070c1a]/60 p-4"
    >
      <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-2">
          {icon ? <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-cyan-400/10 text-cyan-300">{icon}</span> : null}
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-100">{title}</h2>
            {description ? <p className="mt-0.5 text-xs text-slate-400">{description}</p> : null}
          </div>
        </div>
        {right ? <div className="flex shrink-0 flex-wrap items-center gap-2">{right}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function BotsSettingsView({ onNavigate }: BotsSettingsViewProps = {}) {
  const state = useWenyuState();

  /* ---------------- 连接状态 ---------------- */
  const [reconnecting, setReconnecting] = React.useState(false);
  const [refreshingStatus, setRefreshingStatus] = React.useState(false);

  const handleReconnect = async () => {
    if (reconnecting) return;
    setReconnecting(true);
    try {
      ensureWenyuSync();
      const [r] = await Promise.allSettled([refreshWenyu(true), fetchNeeds()]);
      if (r.status === "rejected") {
        toast.error(`重新连接失败：${errorMessage(r.reason)}`);
      } else {
        toast.success("已重新连接");
      }
    } finally {
      setReconnecting(false);
    }
  };

  const handleRefreshStatus = async () => {
    if (refreshingStatus) return;
    setRefreshingStatus(true);
    try {
      const [r] = await Promise.allSettled([refreshWenyu(true), fetchNeeds()]);
      if (r.status === "rejected") toast.error(`刷新状态失败：${errorMessage(r.reason)}`);
    } finally {
      setRefreshingStatus(false);
    }
  };

  const connMeta = CONNECTION_META[state.connection] || CONNECTION_META.idle;
  const transport = state.connection === "live" ? "SSE 实时推送" : state.connection === "polling" ? "轮询降级（每 5 秒）" : "未建立连接";
  const lastSyncAt = state.lastSyncAt || 0;

  /* ---------------- Agents ---------------- */
  const agents: AgentInfo[] = React.useMemo(() => (Array.isArray(state.agents) ? state.agents : []), [state.agents]);
  const [agentsLoading, setAgentsLoading] = React.useState(false);
  const [agentsLoaded, setAgentsLoaded] = React.useState(false);
  const [agentsError, setAgentsError] = React.useState<string | null>(null);
  const agentsMountedRef = React.useRef(true);
  React.useEffect(() => {
    agentsMountedRef.current = true;
    return () => {
      agentsMountedRef.current = false;
    };
  }, []);

  const probeAgents = React.useCallback(async () => {
    setAgentsLoading(true);
    setAgentsError(null);
    try {
      await loadAgents();
    } catch (err) {
      if (agentsMountedRef.current) setAgentsError(errorMessage(err));
    } finally {
      if (agentsMountedRef.current) {
        setAgentsLoading(false);
        setAgentsLoaded(true);
      }
    }
  }, []);

  React.useEffect(() => {
    void probeAgents();
  }, [probeAgents]);

  const hasMissingAgent = agents.some((a) => !a.installed && a.id !== "shell");

  /* ---------------- 通知 ---------------- */
  const [browserNotify, setBrowserNotify] = React.useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem(BROWSER_NOTIFY_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [notifyPerm, setNotifyPerm] = React.useState<string>(() => {
    if (typeof Notification === "undefined") return "unsupported";
    return Notification.permission;
  });
  const [notifyBusy, setNotifyBusy] = React.useState(false);

  React.useEffect(() => {
    if (state.settings?.browserNotifyDefault && typeof Notification !== "undefined" && Notification.permission === "granted") {
      setNotifyPerm(Notification.permission);
    }
  }, [state.settings?.browserNotifyDefault]);

  const handleToggleBrowserNotify = async (next: boolean) => {
    if (notifyBusy) return;
    if (!next) {
      try {
        window.localStorage.removeItem(BROWSER_NOTIFY_KEY);
      } catch {
        /* ignore */
      }
      setBrowserNotify(false);
      toast.info("已关闭浏览器通知");
      return;
    }
    if (typeof Notification === "undefined") {
      setNotifyPerm("unsupported");
      toast.error("当前浏览器不支持系统通知");
      return;
    }
    setNotifyBusy(true);
    try {
      const perm = await Notification.requestPermission();
      setNotifyPerm(perm);
      if (perm === "granted") {
        try {
          window.localStorage.setItem(BROWSER_NOTIFY_KEY, "1");
        } catch {
          /* ignore */
        }
        setBrowserNotify(true);
        toast.success("已开启浏览器通知");
      } else if (perm === "denied") {
        try {
          window.localStorage.removeItem(BROWSER_NOTIFY_KEY);
        } catch {
          /* ignore */
        }
        setBrowserNotify(false);
        toast.error("浏览器拒绝了通知权限，请在站点设置中允许");
      } else {
        try {
          window.localStorage.removeItem(BROWSER_NOTIFY_KEY);
        } catch {
          /* ignore */
        }
        setBrowserNotify(false);
        toast.info("未获得通知权限，浏览器通知保持关闭");
      }
    } catch {
      toast.error("请求通知权限失败");
    } finally {
      setNotifyBusy(false);
    }
  };

  const permText =
    notifyPerm === "granted"
      ? "已授权"
      : notifyPerm === "denied"
        ? "已拒绝"
        : notifyPerm === "unsupported"
          ? "浏览器不支持"
          : "未授权";

  const [channels, setChannels] = React.useState<NotifyChannel[]>([]);
  const [channelsLoading, setChannelsLoading] = React.useState(false);
  const [channelsError, setChannelsError] = React.useState<string | null>(null);
  const [testingNotify, setTestingNotify] = React.useState(false);
  const channelsMountedRef = React.useRef(true);
  React.useEffect(() => {
    channelsMountedRef.current = true;
    return () => {
      channelsMountedRef.current = false;
    };
  }, []);

  const loadChannels = React.useCallback(async () => {
    setChannelsLoading(true);
    setChannelsError(null);
    try {
      const res = await getNotifyChannels();
      if (channelsMountedRef.current) setChannels(Array.isArray(res.channels) ? res.channels : []);
    } catch (err) {
      if (channelsMountedRef.current) setChannelsError(errorMessage(err));
    } finally {
      if (channelsMountedRef.current) setChannelsLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadChannels();
  }, [loadChannels]);

  const handleTestNotify = async () => {
    if (testingNotify) return;
    setTestingNotify(true);
    try {
      await testNotify();
      toast.success("已发送测试通知，请检查渠道");
    } catch (err) {
      toast.error(`发送测试通知失败：${errorMessage(err)}`);
    } finally {
      setTestingNotify(false);
    }
  };

  /* ---------------- 引擎设置 ---------------- */
  const [form, setForm] = React.useState<SettingsForm>(DEFAULT_FORM);
  const [baseline, setBaseline] = React.useState<SettingsForm | null>(null);
  const [settingsLoading, setSettingsLoading] = React.useState(false);
  const [settingsLoadError, setSettingsLoadError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [touched, setTouched] = React.useState(false);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const settingsMountedRef = React.useRef(true);
  React.useEffect(() => {
    settingsMountedRef.current = true;
    return () => {
      settingsMountedRef.current = false;
    };
  }, []);

  const dirty = baseline !== null && !formsEqual(form, baseline);
  const dirtyRef = React.useRef(false);
  dirtyRef.current = dirty;

  const fetchSettings = React.useCallback(async () => {
    setSettingsLoading(true);
    setSettingsLoadError(null);
    try {
      await loadSettings();
    } catch (err) {
      if (settingsMountedRef.current) setSettingsLoadError(errorMessage(err));
    } finally {
      if (settingsMountedRef.current) setSettingsLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void fetchSettings();
  }, [fetchSettings]);

  // settings 到达/变更且未处于编辑脏态时回填表单
  React.useEffect(() => {
    const s = state.settings;
    if (!s) return;
    if (dirtyRef.current) return;
    const seeded = seedForm(s);
    setBaseline(seeded);
    setForm(seeded);
  }, [state.settings]);

  const errors = validateForm(form);
  const hasErrors = Object.keys(errors).length > 0;
  const showFieldErrors = touched || dirty;

  const setField = (key: keyof SettingsForm, value: string) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setSaveError(null);
  };

  const handleReset = () => {
    if (baseline) {
      setForm(baseline);
      setTouched(false);
      setSaveError(null);
    }
  };

  const handleSave = async () => {
    setTouched(true);
    if (saving) return;
    if (hasErrors) {
      toast.error("请先修正表单中的校验错误");
      return;
    }
    if (!baseline) {
      toast.error("设置尚未加载完成，请稍后重试");
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const patch: Partial<BotSettings> = {
        maxWorkers: parseIntStrict(form.maxWorkers) ?? 4,
        maxAttempts: parseIntStrict(form.maxAttempts) ?? 3,
        taskTimeoutMs: (parseIntStrict(form.taskTimeoutSec) ?? 1800) * 1000,
        heartbeatTimeoutMs: (parseIntStrict(form.heartbeatTimeoutSec) ?? 60) * 1000,
        requirePlanApproval: form.requirePlanApproval,
        retentionDays: parseIntStrict(form.retentionDays) ?? 14,
      };
      const saved = await saveSettings(patch);
      if (saved) {
        const seeded = seedForm(saved);
        setBaseline(seeded);
        setForm(seeded);
      } else {
        setBaseline(form);
      }
      setTouched(false);
      toast.success("设置已保存");
    } catch (err) {
      const msg = errorMessage(err);
      setSaveError(msg);
      if (settingsMountedRef.current && !/[\u4e00-\u9fff]/.test(msg)) toast.error(`保存设置失败：${msg}`);
    } finally {
      setSaving(false);
    }
  };

  /* ---------------- 渲染 ---------------- */

  return (
    <div
      data-testid="bots-settings-view"
      className="scrollbar-thin min-h-0 flex-1 overflow-y-auto p-4 space-y-4 max-w-3xl"
    >
      {/* Header */}
      <div className="flex min-w-0 items-center gap-3">
        <span
          className="flex size-10 shrink-0 items-center justify-center rounded-xl text-cyan-300"
          style={{
            background: "linear-gradient(145deg, rgba(34,211,238,0.26), rgba(34,211,238,0.06))",
            boxShadow: "inset 0 0 0 1px rgba(34,211,238,0.30), 0 8px 24px -12px rgba(34,211,238,0.75)",
          }}
        >
          <Settings2 className="size-5" strokeWidth={1.9} />
        </span>
        <div className="min-w-0">
          <h1 className="text-[17px] font-semibold tracking-tight text-slate-50">Bots 设置</h1>
          <p className="mt-0.5 truncate text-xs text-slate-400">连接状态 · 运行环境探测 · 通知与引擎参数</p>
        </div>
      </div>

      {/* 连接状态 */}
      <Card
        id="bots-settings-connection"
        title="连接状态"
        description="事件流与快照同步状态"
        icon={<Wifi className="size-4" />}
        right={
          <>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="btn-bots-settings-status-refresh"
              disabled={refreshingStatus}
              onClick={() => void handleRefreshStatus()}
              title="刷新连接状态"
            >
              <RefreshCw className={cn("size-3.5", refreshingStatus && "animate-spin")} />
              刷新状态
            </Button>
            <Button
              type="button"
              size="sm"
              variant="default"
              data-testid="btn-bots-reconnect"
              disabled={reconnecting}
              onClick={() => void handleReconnect()}
            >
              {reconnecting ? <Loader2 className="size-3.5 animate-spin" /> : <Plug className="size-3.5" />}
              重新连接
            </Button>
          </>
        }
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="min-w-0 rounded-lg border border-[rgba(148,178,255,0.10)] bg-[rgba(7,12,26,0.7)] p-3">
            <div className="text-[11px] text-slate-500">连接方式</div>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <span
                data-testid="bots-settings-connection-pill"
                data-connection={state.connection}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2 py-px text-[11px] font-medium",
                  connMeta.className,
                )}
              >
                <span className={cn("size-1.5 rounded-full", connMeta.dot)} aria-hidden="true" />
                {connMeta.label}
              </span>
              <span className="min-w-0 break-words text-xs text-slate-300">{transport}</span>
            </div>
            {state.stale ? (
              <div className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-amber-300">
                <AlertTriangle className="size-3" />
                已降级为轮询，数据可能略有延迟
              </div>
            ) : null}
          </div>
          <div className="min-w-0 rounded-lg border border-[rgba(148,178,255,0.10)] bg-[rgba(7,12,26,0.7)] p-3">
            <div className="text-[11px] text-slate-500">事件序号</div>
            <div className="mono mt-1 text-sm text-slate-100" data-testid="bots-settings-seq">
              #{state.seq ?? 0}
            </div>
            <div className="mt-1 text-[11px] text-slate-500">
              {state.lastEventAt ? `最近事件：${formatRelativeTime(state.lastEventAt)}` : "尚未收到事件"}
            </div>
          </div>
          <div className="min-w-0 rounded-lg border border-[rgba(148,178,255,0.10)] bg-[rgba(7,12,26,0.7)] p-3 sm:col-span-2">
            <div className="text-[11px] text-slate-500">最近同步</div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
              <span className="text-slate-100" data-testid="bots-settings-lastsync">
                {lastSyncAt ? formatRelativeTime(lastSyncAt) : "尚未同步"}
              </span>
              {lastSyncAt ? (
                <span className="text-slate-500" title={new Date(lastSyncAt).toISOString()}>
                  {formatDateTime(lastSyncAt)}
                </span>
              ) : null}
            </div>
          </div>
        </div>
        {state.error ? (
          <div
            role="alert"
            className="mt-3 flex items-start gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
          >
            <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 break-words">{state.error}</span>
          </div>
        ) : null}
      </Card>

      {/* 运行环境（Agents） */}
      <Card
        id="bots-settings-agents"
        title="运行环境（Agents）"
        description="任务派发时调用的本机 CLI 探测结果"
        icon={<Bot className="size-4" />}
        right={
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="btn-agents-refresh"
            disabled={agentsLoading}
            onClick={() => void probeAgents()}
          >
            <RefreshCw className={cn("size-3.5", agentsLoading && "animate-spin")} />
            重新探测
          </Button>
        }
      >
        {agentsError ? (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
          >
            <span className="min-w-0 flex-1 break-words">探测失败：{agentsError}</span>
            <Button type="button" size="sm" variant="outline" onClick={() => void probeAgents()}>
              重试
            </Button>
          </div>
        ) : null}

        {agentsLoading && !agentsLoaded && agents.length === 0 ? (
          <div className="space-y-2" data-testid="agents-loading" aria-busy="true">
            {[0, 1, 2].map((i) => (
              <div key={i} className="skeleton h-14 rounded-lg" />
            ))}
          </div>
        ) : agents.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[rgba(148,178,255,0.16)] px-3 py-5 text-center text-xs text-slate-500">
            {agentsLoaded ? "未探测到任何 Agent" : "正在探测运行环境…"}
          </div>
        ) : (
          <ul className="space-y-2">
            {agents.map((a) => {
              const installed = Boolean(a.installed);
              return (
                <li
                  key={a.id}
                  data-testid={`agent-row-${a.id}`}
                  data-installed={installed ? "1" : "0"}
                  className="rounded-lg border border-[rgba(148,178,255,0.10)] bg-[rgba(7,12,26,0.7)] p-3"
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                    <div className="flex min-w-0 items-start gap-2.5">
                      <span
                        className={cn(
                          "flex size-8 shrink-0 items-center justify-center rounded-lg",
                          installed ? "bg-cyan-400/10 text-cyan-300" : "bg-slate-500/10 text-slate-500",
                        )}
                      >
                        {agentIcon(a.id)}
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium text-slate-100">{agentLabel(a.id)}</span>
                          <span className="mono text-[10.5px] text-slate-500">{a.id}</span>
                          <span
                            data-testid={`agent-installed-${a.id}`}
                            data-installed={installed ? "1" : "0"}
                            className={cn(
                              "inline-flex items-center gap-1 rounded-full border px-2 py-px text-[10.5px] font-medium",
                              installed
                                ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-300"
                                : "border-amber-400/30 bg-amber-400/10 text-amber-300",
                            )}
                          >
                            {installed ? <Check className="size-3" /> : <AlertTriangle className="size-3" />}
                            {installed ? "已安装" : "未检测到"}
                          </span>
                        </div>
                        <div
                          className="mono mt-1 truncate text-[11px] text-slate-400"
                          title={a.path || undefined}
                          data-testid={`agent-path-${a.id}`}
                        >
                          {a.path || "—"}
                        </div>
                        {a.version ? (
                          <div className="mt-0.5 text-[11px] text-slate-500" data-testid={`agent-version-${a.id}`}>
                            版本 {a.version}
                          </div>
                        ) : null}
                        {a.error ? (
                          <div className="mt-1 break-words text-[11px] text-rose-300">{a.error}</div>
                        ) : null}
                        {!installed && a.id !== "shell" ? (
                          <div className="mt-1.5 text-[11px] text-slate-400">
                            可在软件中心一键安装 Claude Code / Codex
                          </div>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {hasMissingAgent ? (
          <div className="mt-3 flex flex-col gap-2 rounded-lg border border-amber-400/25 bg-amber-500/10 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-2 text-xs text-amber-100">
              <Info className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 break-words">
                可在软件中心一键安装 Claude Code / Codex，安装后点击「重新探测」。
              </span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="btn-settings-open-software"
              onClick={() => navigateTo("software", onNavigate)}
              className="shrink-0"
            >
              <Package className="size-3.5" />
              前往软件中心
            </Button>
          </div>
        ) : null}
      </Card>

      {/* 通知 */}
      <Card
        id="bots-settings-notify"
        title="通知"
        description="待办与任务完成时的提醒方式"
        icon={<Bell className="size-4" />}
      >
        <div className="rounded-lg border border-[rgba(148,178,255,0.10)] bg-[rgba(7,12,26,0.7)] p-3">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-2.5">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-cyan-400/10 text-cyan-300">
                {browserNotify ? <BellRing className="size-4" /> : <Bell className="size-4" />}
              </span>
              <div className="min-w-0">
                <div className="text-sm font-medium text-slate-100">浏览器系统通知</div>
                <div className="mt-0.5 text-xs text-slate-400">
                  开启后在页面后台时通过系统通知提醒待你处理的事项
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500">
                  <span>
                    权限状态：
                    <span
                      data-testid="browser-notify-perm"
                      data-permission={notifyPerm}
                      className={cn(
                        notifyPerm === "granted" ? "text-emerald-300" : notifyPerm === "denied" ? "text-rose-300" : "text-slate-300",
                      )}
                    >
                      {permText}
                    </span>
                  </span>
                  {browserNotify && notifyPerm !== "granted" ? (
                    <span className="text-amber-300">（本地已开启，但浏览器尚未授权，需刷新授权）</span>
                  ) : null}
                </div>
              </div>
            </div>
            <label className="inline-flex shrink-0 cursor-pointer items-center gap-2 self-start text-xs text-slate-300 sm:self-center">
              <Switch
                data-testid="btn-toggle-browser-notify"
                checked={browserNotify}
                disabled={notifyBusy}
                onCheckedChange={(v) => void handleToggleBrowserNotify(v)}
                aria-label="浏览器系统通知开关"
              />
              <span>{browserNotify ? "已开启" : "已关闭"}</span>
            </label>
          </div>
        </div>

        <div className="mt-3 rounded-lg border border-[rgba(148,178,255,0.10)] bg-[rgba(7,12,26,0.7)] p-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Webhook className="size-3.5 shrink-0 text-slate-400" />
              <span className="text-sm font-medium text-slate-100">Webhook 渠道</span>
              <span className="text-[11px] text-slate-500">（{channels.length}）</span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                data-testid="btn-notify-channels-refresh"
                disabled={channelsLoading}
                onClick={() => void loadChannels()}
                title="刷新通知渠道"
                aria-label="刷新通知渠道"
                className="h-7 px-2 text-[11px]"
              >
                <RefreshCw className={cn("size-3", channelsLoading && "animate-spin")} />
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                data-testid="btn-notify-test"
                disabled={testingNotify}
                onClick={() => void handleTestNotify()}
                className="h-7 px-2 text-[11px]"
              >
                {testingNotify ? <Loader2 className="size-3 animate-spin" /> : <BellRing className="size-3" />}
                发送测试通知
              </Button>
            </div>
          </div>
          {channelsError ? (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
            >
              <span className="min-w-0 flex-1 break-words">加载通知渠道失败：{channelsError}</span>
              <Button type="button" size="sm" variant="outline" onClick={() => void loadChannels()}>
                重试
              </Button>
            </div>
          ) : channelsLoading && channels.length === 0 ? (
            <div className="space-y-2" aria-busy="true">
              <div className="skeleton h-10 rounded-lg" />
              <div className="skeleton h-10 rounded-lg" />
            </div>
          ) : channels.length === 0 ? (
            <div className="rounded-lg border border-dashed border-[rgba(148,178,255,0.16)] px-3 py-4 text-center text-xs text-slate-500">
              尚未配置 Webhook 通知渠道
            </div>
          ) : (
            <ul className="space-y-1.5">
              {channels.map((ch, idx) => {
                const key = ch.id || `ch-${idx}`;
                const enabled = ch.enabled !== false;
                return (
                  <li
                    key={key}
                    data-testid={`notify-channel-${key}`}
                    data-type={ch.type}
                    data-enabled={enabled ? "1" : "0"}
                    className="flex min-w-0 flex-col gap-1 rounded-lg border border-[rgba(148,178,255,0.08)] bg-[rgba(148,178,255,0.03)] px-2.5 py-2 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="max-w-[180px] truncate text-xs font-medium text-slate-100" title={ch.name}>
                        {ch.name || "未命名渠道"}
                      </span>
                      <span className="shrink-0 rounded border border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.06)] px-1.5 py-px text-[10px] text-slate-300">
                        {ch.type === "webhook" ? "Webhook" : ch.type === "browser" ? "浏览器" : ch.type}
                      </span>
                      <span
                        className={cn(
                          "inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-px text-[10px] font-medium",
                          enabled
                            ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-300"
                            : "border-slate-500/40 bg-slate-500/15 text-slate-400",
                        )}
                      >
                        {enabled ? "已启用" : "已停用"}
                      </span>
                    </div>
                    {ch.url ? (
                      <code
                        className="mono min-w-0 truncate text-[11px] text-slate-400 sm:max-w-[55%]"
                        title={ch.url}
                      >
                        {ch.url}
                      </code>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
          <p className="mt-2 text-[11px] text-slate-500">
            仅展示已配置渠道；完整的渠道编辑与密钥管理请在通知设置中完成。
          </p>
        </div>
      </Card>

      {/* 引擎设置 */}
      <Card
        id="bots-settings-engine"
        title="引擎设置"
        description="任务编排并发、重试与超时参数"
        icon={<Settings2 className="size-4" />}
        right={
          dirty ? (
            <span
              data-testid="settings-dirty-indicator"
              className="inline-flex items-center gap-1.5 rounded-full border border-amber-400/40 bg-amber-500/15 px-2 py-px text-[11px] font-medium text-amber-200"
            >
              <span className="size-1.5 rounded-full bg-amber-400" aria-hidden="true" />
              有未保存的修改
            </span>
          ) : null
        }
      >
        {settingsLoading && !baseline ? (
          <div className="space-y-2" aria-busy="true" data-testid="bots-settings-loading">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="skeleton h-12 rounded-lg" />
            ))}
          </div>
        ) : settingsLoadError && !baseline ? (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
          >
            <span className="min-w-0 flex-1 break-words">加载设置失败：{settingsLoadError}</span>
            <Button type="button" size="sm" variant="outline" onClick={() => void fetchSettings()}>
              重试
            </Button>
          </div>
        ) : (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSave();
            }}
            noValidate
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {/* 最大并发 worker */}
              <div className="min-w-0">
                <label htmlFor="settings-max-workers" className="mb-1 block text-xs text-slate-400">
                  最大并发 worker
                </label>
                <Input
                  id="settings-max-workers"
                  data-testid="settings-max-workers"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={8}
                  step={1}
                  value={form.maxWorkers}
                  disabled={saving}
                  onChange={(e) => setField("maxWorkers", e.target.value)}
                  aria-invalid={showFieldErrors && Boolean(errors.maxWorkers)}
                  className={showFieldErrors && errors.maxWorkers ? "border-rose-400/60 focus-visible:ring-rose-400/30" : undefined}
                />
                {showFieldErrors && errors.maxWorkers ? (
                  <p className="mt-1 text-[11px] text-rose-300" data-testid="settings-max-workers-error">
                    {errors.maxWorkers}
                  </p>
                ) : (
                  <p className="mt-1 text-[11px] text-slate-500">同时运行的任务派发上限（1–8）</p>
                )}
              </div>

              {/* 单任务最多尝试次数 */}
              <div className="min-w-0">
                <label htmlFor="settings-max-attempts" className="mb-1 block text-xs text-slate-400">
                  单任务最多尝试次数
                </label>
                <Input
                  id="settings-max-attempts"
                  data-testid="settings-max-attempts"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={10}
                  step={1}
                  value={form.maxAttempts}
                  disabled={saving}
                  onChange={(e) => setField("maxAttempts", e.target.value)}
                  aria-invalid={showFieldErrors && Boolean(errors.maxAttempts)}
                  className={showFieldErrors && errors.maxAttempts ? "border-rose-400/60 focus-visible:ring-rose-400/30" : undefined}
                />
                {showFieldErrors && errors.maxAttempts ? (
                  <p className="mt-1 text-[11px] text-rose-300" data-testid="settings-max-attempts-error">
                    {errors.maxAttempts}
                  </p>
                ) : (
                  <p className="mt-1 text-[11px] text-slate-500">失败后自动重试的总尝试次数（1–10）</p>
                )}
              </div>

              {/* 任务超时 */}
              <div className="min-w-0">
                <label htmlFor="settings-task-timeout" className="mb-1 block text-xs text-slate-400">
                  任务超时（秒）
                </label>
                <Input
                  id="settings-task-timeout"
                  data-testid="settings-task-timeout"
                  type="number"
                  inputMode="numeric"
                  min={30}
                  max={86400}
                  step={1}
                  value={form.taskTimeoutSec}
                  disabled={saving}
                  onChange={(e) => setField("taskTimeoutSec", e.target.value)}
                  aria-invalid={showFieldErrors && Boolean(errors.taskTimeoutSec)}
                  className={showFieldErrors && errors.taskTimeoutSec ? "border-rose-400/60 focus-visible:ring-rose-400/30" : undefined}
                />
                {showFieldErrors && errors.taskTimeoutSec ? (
                  <p className="mt-1 text-[11px] text-rose-300" data-testid="settings-task-timeout-error">
                    {errors.taskTimeoutSec}
                  </p>
                ) : (
                  <p className="mt-1 text-[11px] text-slate-500">单次派发的最长运行时间（30–86400 秒）</p>
                )}
              </div>

              {/* 心跳超时 */}
              <div className="min-w-0">
                <label htmlFor="settings-heartbeat-timeout" className="mb-1 block text-xs text-slate-400">
                  心跳超时（秒）
                </label>
                <Input
                  id="settings-heartbeat-timeout"
                  data-testid="settings-heartbeat-timeout"
                  type="number"
                  inputMode="numeric"
                  min={10}
                  max={600}
                  step={1}
                  value={form.heartbeatTimeoutSec}
                  disabled={saving}
                  onChange={(e) => setField("heartbeatTimeoutSec", e.target.value)}
                  aria-invalid={showFieldErrors && Boolean(errors.heartbeatTimeoutSec)}
                  className={showFieldErrors && errors.heartbeatTimeoutSec ? "border-rose-400/60 focus-visible:ring-rose-400/30" : undefined}
                />
                {showFieldErrors && errors.heartbeatTimeoutSec ? (
                  <p className="mt-1 text-[11px] text-rose-300" data-testid="settings-heartbeat-timeout-error">
                    {errors.heartbeatTimeoutSec}
                  </p>
                ) : (
                  <p className="mt-1 text-[11px] text-slate-500">worker 超过该时间无心跳视为失联（10–600 秒）</p>
                )}
              </div>

              {/* 计划审批 */}
              <div className="min-w-0">
                <label htmlFor="settings-require-plan" className="mb-1 block text-xs text-slate-400">
                  计划审批
                </label>
                <select
                  id="settings-require-plan"
                  data-testid="settings-require-plan"
                  value={form.requirePlanApproval}
                  disabled={saving}
                  onChange={(e) => setField("requirePlanApproval", e.target.value)}
                  aria-invalid={showFieldErrors && Boolean(errors.requirePlanApproval)}
                  className={cn(
                    FIELD_BASE_CLASS,
                    showFieldErrors && errors.requirePlanApproval ? "border-rose-400/60 focus-visible:ring-rose-400/30" : undefined,
                  )}
                >
                  <option value="auto" className="bg-[#0b1224] text-slate-100">
                    自动（多任务时）
                  </option>
                  <option value="always" className="bg-[#0b1224] text-slate-100">
                    总是
                  </option>
                  <option value="never" className="bg-[#0b1224] text-slate-100">
                    从不
                  </option>
                </select>
                {showFieldErrors && errors.requirePlanApproval ? (
                  <p className="mt-1 text-[11px] text-rose-300" data-testid="settings-require-plan-error">
                    {errors.requirePlanApproval}
                  </p>
                ) : (
                  <p className="mt-1 text-[11px] text-slate-500">生成多任务计划前是否需要你批准</p>
                )}
              </div>

              {/* 保留天数 */}
              <div className="min-w-0">
                <label htmlFor="settings-retention-days" className="mb-1 block text-xs text-slate-400">
                  保留天数
                </label>
                <Input
                  id="settings-retention-days"
                  data-testid="settings-retention-days"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={365}
                  step={1}
                  value={form.retentionDays}
                  disabled={saving}
                  onChange={(e) => setField("retentionDays", e.target.value)}
                  aria-invalid={showFieldErrors && Boolean(errors.retentionDays)}
                  className={showFieldErrors && errors.retentionDays ? "border-rose-400/60 focus-visible:ring-rose-400/30" : undefined}
                />
                {showFieldErrors && errors.retentionDays ? (
                  <p className="mt-1 text-[11px] text-rose-300" data-testid="settings-retention-days-error">
                    {errors.retentionDays}
                  </p>
                ) : (
                  <p className="mt-1 text-[11px] text-slate-500">历史运行与消息的保留时长（1–365 天）</p>
                )}
              </div>
            </div>

            {saveError ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
              >
                <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 break-words">保存失败：{saveError}</span>
              </div>
            ) : null}

            <div className="flex flex-col gap-2 border-t border-[rgba(148,178,255,0.08)] pt-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                {dirty ? (
                  <span className="text-amber-300">修改尚未保存</span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-slate-500">
                    <Check className="size-3" />
                    当前设置已同步
                  </span>
                )}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="btn-reset-bots-settings"
                  disabled={!dirty || saving}
                  onClick={handleReset}
                >
                  还原
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  variant="default"
                  data-testid="btn-save-bots-settings"
                  disabled={saving || !baseline || (touched && hasErrors)}
                >
                  {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                  {saving ? "保存中…" : "保存设置"}
                </Button>
              </div>
            </div>
          </form>
        )}
      </Card>

      {/* 关于 */}
      <Card id="bots-settings-about" title="关于" description="插件版本与入口" icon={<Info className="size-4" />}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="min-w-0 rounded-lg border border-[rgba(148,178,255,0.10)] bg-[rgba(7,12,26,0.7)] p-3">
            <div className="text-[11px] text-slate-500">插件版本</div>
            <div className="mono mt-1 text-sm text-slate-100" data-testid="bots-settings-version">
              1.0.0
            </div>
          </div>
          <div className="min-w-0 rounded-lg border border-[rgba(148,178,255,0.10)] bg-[rgba(7,12,26,0.7)] p-3">
            <div className="text-[11px] text-slate-500">插件 ID</div>
            <div className="mono mt-1 truncate text-sm text-slate-100" data-testid="bots-settings-plugin-id">
              wenyu-bots
            </div>
          </div>
        </div>
        <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <p className="min-w-0 text-[11px] text-slate-500">
            多 bot 会话 · 项目工作区 · 任务编排 · Needs you。管理插件启停、权限与更新请前往插件管理。
          </p>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="btn-settings-open-plugins"
            onClick={() => navigateTo("plugins", onNavigate)}
            className="shrink-0"
          >
            <Package className="size-3.5" />
            打开插件管理
          </Button>
        </div>
      </Card>

      {/* 离线 / 禁用兜底提示 */}
      {state.connection === "offline" || state.connection === "disabled" ? (
        <div className="flex items-start gap-2 rounded-xl border border-rose-400/25 bg-rose-500/5 px-3 py-2.5 text-xs text-rose-200/90">
          <WifiOff className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 break-words">
            {state.connection === "disabled"
              ? "Bots 插件当前已被禁用。请前往插件管理启用后重新连接。"
              : "连接已中断，面板可能展示上次同步的数据。请检查控制台服务或稍后重试重新连接。"}
          </span>
        </div>
      ) : null}
    </div>
  );
}
