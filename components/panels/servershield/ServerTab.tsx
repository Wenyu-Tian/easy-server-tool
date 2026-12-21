"use client";

import * as React from "react";
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Clock,
  Eye,
  EyeOff,
  Flame,
  Globe,
  KeyRound,
  Lock,
  RefreshCw,
  Save,
  Server,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  TrendingUp,
  Unlock,
  Users,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { shieldApi } from "@/lib/panels/servershield/api";
import type {
  NotifyFn,
  PeriodStat,
  ShieldCheckItem,
  ShieldOverview,
  ShieldSettings,
  ShieldTabKey,
} from "@/lib/panels/servershield/types";
import {
  EmptyHint,
  ErrorBanner,
  InfoNote,
  LoadingBlock,
  Pill,
  SectionCard,
  StatCard,
  TableWrap,
  Td,
  Th,
  Toggle,
  formatTime,
  num,
} from "./common";

type TabKey = ShieldTabKey;

export interface ServerTabProps {
  overview: ShieldOverview | null;
  loading: boolean;
  error: string | null;
  platform?: string;
  notify: NotifyFn;
  refreshTick?: number;
  onNavigate?: (view: string) => void;
  onSwitchTab?: (tab: TabKey) => void;
  onReloadOverview?: (opts?: { silent?: boolean; refresh?: boolean }) => Promise<void> | void;
  onOverviewPatch?: (updater: (prev: ShieldOverview) => ShieldOverview) => void;
}

/* ---------------- 等级文案 ---------------- */

function levelMeta(level?: string): { label: string; tone: "emerald" | "amber" | "rose" | "cyan"; color: string; bar: string } {
  const l = String(level || "").toLowerCase();
  if (l === "safe") return { label: "安全", tone: "emerald", color: "text-emerald-300", bar: "from-emerald-400 to-teal-400" };
  if (l === "risky") return { label: "有风险", tone: "amber", color: "text-amber-300", bar: "from-amber-400 to-orange-400" };
  if (l === "unsafe") return { label: "不安全", tone: "rose", color: "text-rose-300", bar: "from-rose-500 to-red-500" };
  return { label: "待评估", tone: "cyan", color: "text-cyan-300", bar: "from-cyan-400 to-sky-400" };
}

const ACTION_HINT: Record<string, { label: string; tab?: TabKey }> = {
  ssh_port: { label: "修改端口", tab: "ssh" },
  password_complexity: { label: "设置复杂度", tab: "ssh" },
  password_length: { label: "设置长度", tab: "ssh" },
  alert_ssh: { label: "配置告警", tab: "ssh" },
  ssh_root: { label: "调整 Root 登录", tab: "ssh" },
  ssh_f2b: { label: "开启防爆破", tab: "ssh" },
  alert_panel: { label: "配置告警" },
  panel_totp: { label: "前往设置" },
  panel_unauth_status: { label: "配置状态码" },
  panel_ssl: { label: "前往设置" },
};

/* ---------------- 进度条（今日/昨日/7天） ---------------- */

function StatBars({ label, stat, max }: { label: string; stat?: PeriodStat; max: number }) {
  const s = num(stat?.success);
  const f = num(stat?.failed);
  const safeMax = Math.max(1, max, s, f);
  const sw = Math.min(100, (s / safeMax) * 100);
  const fw = Math.min(100, (f / safeMax) * 100);
  return (
    <div className="space-y-1" data-testid={`shield-statbar-${label}`}>
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-slate-400">{label}</span>
        <span className="mono">
          <span className="text-emerald-300">{s}</span>
          <span className="mx-1 text-slate-600">/</span>
          <span className="text-rose-300">{f}</span>
        </span>
      </div>
      <div className="space-y-1">
        <div className="h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
          <div className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-teal-400 transition-[width] duration-500" style={{ width: `${sw}%` }} />
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
          <div className="h-full rounded-full bg-gradient-to-r from-rose-500 to-red-500 transition-[width] duration-500" style={{ width: `${fw}%` }} />
        </div>
      </div>
    </div>
  );
}

/* ---------------- 密码复杂度档位说明 ---------------- */

const COMPLEXITY_LABELS = ["任意字符", "数字 + 1 类其它字符", "数字 + 2 类其它字符", "数字 + 大写 + 小写 + 符号", "四类字符全部包含"];
const COMPLEXITY_NOTES = [
  "仅要求长度，不限制字符种类（较弱）",
  "至少包含 数字、大写字母、小写字母、特殊字符 中的 2 种",
  "至少包含 数字、大写字母、小写字母、特殊字符 中的 3 种",
  "至少包含 数字、大写字母、小写字母、特殊字符 中的 4 种",
];

/* ---------------- 安全配置弹窗 ---------------- */
/* ---------------- 配置项行 ---------------- */

function ConfigRow({
  rowKey,
  title,
  recommend,
  badge,
  children,
  desc,
  registerRef,
}: {
  rowKey: string;
  title: string;
  recommend?: string;
  badge?: React.ReactNode;
  children: React.ReactNode;
  desc: string;
  registerRef: (key: string, el: HTMLDivElement | null) => void;
}) {
  return (
    <div
      ref={(el) => registerRef(rowKey, el)}
      className="glass-subtle rounded-xl p-3.5"
      data-testid={`shield-cfg-row-${rowKey}`}
    >
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[13px] font-medium text-slate-100">{title}</span>
            {badge}
            {recommend ? <span className="text-[10.5px] text-slate-500">推荐：{recommend}</span> : null}
          </div>
          <p className="mt-0.5 text-[11px] leading-relaxed text-slate-400">{desc}</p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 sm:justify-end">{children}</div>
      </div>
    </div>
  );
}



function SecurityConfigDialog({
  open,
  onOpenChange,
  overview,
  notify,
  onReload,
  onNavigate,
  onSwitchTab,
  focusAction,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  overview: ShieldOverview | null;
  notify: NotifyFn;
  onReload?: (opts?: { silent?: boolean; refresh?: boolean }) => Promise<void> | void;
  onNavigate?: (view: string) => void;
  onSwitchTab?: (tab: TabKey) => void;
  focusAction?: string | null;
}) {
  const [settings, setSettings] = React.useState<ShieldSettings | null>(null);
  const [settingsLoading, setSettingsLoading] = React.useState(false);
  const [settingsError, setSettingsError] = React.useState<string | null>(null);

  const [sshPort, setSshPort] = React.useState("");
  const [portBusy, setPortBusy] = React.useState(false);
  const [portResult, setPortResult] = React.useState<{ ok: boolean; text: string } | null>(null);

  const [pwLen, setPwLen] = React.useState("9");
  const [pwLenTarget, setPwLenTarget] = React.useState("9");
  const [pwLenBusy, setPwLenBusy] = React.useState(false);
  const [pwClass, setPwClass] = React.useState(3);
  const [pwComplexityBusy, setPwComplexityBusy] = React.useState(false);
  const [complexitySaved, setComplexitySaved] = React.useState(false);

  const [alerts, setAlerts] = React.useState<Record<string, { ssh_login?: boolean; panel_login?: boolean }>>({});
  const [alertBusyKey, setAlertBusyKey] = React.useState<string | null>(null);

  const [f2bBusy, setF2bBusy] = React.useState(false);
  const [unauthStatus, setUnauthStatus] = React.useState("401");
  const [totpBusy, setTotpBusy] = React.useState(false);
  const [panelBusy, setPanelBusy] = React.useState<string | null>(null);

  const bodyScrollRef = React.useRef<HTMLDivElement | null>(null);
  const rowRefs = React.useRef<Record<string, HTMLDivElement | null>>({});
  const registerRowRef = React.useCallback((key: string, el: HTMLDivElement | null) => {
    rowRefs.current[key] = el;
  }, []);

  const currentPort = overview?.security?.checks?.find((c) => c.id === "ssh-port") ? "22" : "22";
  void currentPort;

  const loadSettings = React.useCallback(async () => {
    setSettingsLoading(true);
    setSettingsError(null);
    try {
      const res = await shieldApi.getSettings();
      const s: ShieldSettings = res && typeof res === "object" ? ({ ...(res.settings || {}), ...res } as ShieldSettings) : {};
      setSettings(s);
      const pp = s.password_policy || {};
      if (typeof pp.minLength === "number" && pp.minLength > 0) {
        setPwLen(String(pp.minLength));
        setPwLenTarget(String(pp.minLength));
      }
      if (typeof pp.classes === "number" && pp.classes >= 1) setPwClass(Math.min(4, Math.max(1, pp.classes)));
      const ae = s.alert_events || {};
      setAlerts({ ssh_login: { ssh_login: Boolean(ae.ssh_login) }, panel_login: { panel_login: Boolean(ae.panel_login) } });
      const us = s.center?.unauthStatus;
      if (us !== undefined && us !== null) setUnauthStatus(String(us));
    } catch (err) {
      setSettingsError(errorMessage(err));
    } finally {
      setSettingsLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (!open) return;
    setPortResult(null);
    setSettingsError(null);
    void loadSettings();
    // 默认端口从 ssh 配置读取（失败时回退当前值）
    shieldApi
      .getSshConfig()
      .then((c) => {
        const p = c.values?.port?.[0];
        if (p && !sshPort) setSshPort(String(p));
      })
      .catch(() => {
        if (!sshPort) {
          const check = overview?.security?.checks?.find((c) => c.id === "ssh-port");
          if (check && !check.passed) setSshPort("22");
        }
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  /* 聚焦到对应配置项 */
  React.useEffect(() => {
    if (!open || !focusAction) return;
    const id = window.setTimeout(() => {
      const el = rowRefs.current[focusAction];
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    }, 120);
    return () => window.clearTimeout(id);
  }, [open, focusAction, settings]);

  const saveSettings = async (patch: Partial<ShieldSettings>, okMsg: string): Promise<boolean> => {
    try {
      await shieldApi.putSettings(patch);
      setSettings((prev) => ({ ...(prev || {}), ...patch }));
      notify(okMsg, "success");
      void onReload?.({ silent: true, refresh: true });
      return true;
    } catch (err) {
      notify(`保存失败：${errorMessage(err)}`, "error");
      return false;
    }
  };

  /* SSH 端口修改 */
  const applySshPort = async () => {
    const p = Number(sshPort);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      notify("请输入 1–65535 之间的端口号", "error");
      return;
    }
    setPortBusy(true);
    setPortResult(null);
    try {
      const res = await shieldApi.putSshConfig({ port: p });
      setPortResult({ ok: true, text: res?.message || `SSH 端口已修改为 ${p}${res?.backupId ? `（备份 ${res.backupId}）` : ""}` });
      notify("SSH 端口已更新", "success");
      void onReload?.({ silent: true, refresh: true });
    } catch (err) {
      setPortResult({ ok: false, text: errorMessage(err) });
      notify(`修改 SSH 端口失败：${errorMessage(err)}`, "error");
    } finally {
      setPortBusy(false);
    }
  };

  /* 密码复杂度 */
  const saveComplexity = async (level: number) => {
    setPwClass(level);
    setComplexitySaved(false);
    setPwComplexityBusy(true);
    const len = Number(pwLen) > 0 ? Number(pwLen) : 9;
    const ok = await saveSettings({ password_policy: { enabled: true, minLength: len, classes: level } }, `密码复杂度已设为 ${level} 级`);
    setPwComplexityBusy(false);
    if (ok) setComplexitySaved(true);
  };

  /* 密码长度 */
  const savePwLength = async () => {
    const len = Number(pwLen);
    if (!Number.isInteger(len) || len < 6 || len > 64) {
      notify("请输入 6–64 之间的密码最低长度", "error");
      return;
    }
    setPwLenBusy(true);
    const ok = await saveSettings({ password_policy: { enabled: true, minLength: len, classes: pwClass } }, `密码最低长度已设为 ${len} 位`);
    setPwLenBusy(false);
    if (ok) setPwLenTarget(String(len));
  };

  /* 登录告警 */
  const setAlertToggle = async (key: "ssh_login" | "panel_login", next: boolean) => {
    const prev = alerts[key]?.[key] ?? false;
    setAlerts((a) => ({ ...a, [key]: { [key]: next } }));
    setAlertBusyKey(key);
    const ae = { ...(settings?.alert_events || {}), [key]: next };
    const ok = await saveSettings({ alert_events: ae }, next ? "登录告警已开启" : "登录告警已关闭");
    setAlertBusyKey(null);
    if (!ok) setAlerts((a) => ({ ...a, [key]: { [key]: prev } }));
  };

  const configureAlert = async (key: "ssh_login" | "panel_login") => {
    setAlertBusyKey(key);
    const ae = { ...(settings?.alert_events || {}), [key]: true };
    const ok = await saveSettings({ alert_events: ae }, key === "ssh_login" ? "已开启 SSH 登录告警" : "已开启面板登录告警");
    setAlertBusyKey(null);
    if (ok) setAlerts((a) => ({ ...a, [key]: { [key]: true } }));
  };

  /* SSH 防爆破 */
  const toggleF2b = async (next: boolean) => {
    setF2bBusy(true);
    setSettings((s) => ({ ...(s || {}), ssh_block_enabled: next }));
    await saveSettings({ ssh_block_enabled: next }, next ? "SSH 防爆破已开启" : "SSH 防爆破已关闭");
    setF2bBusy(false);
  };

  /* 未登录响应状态码 */
  const changeUnauthStatus = async (v: string) => {
    const prev = unauthStatus;
    setUnauthStatus(v);
    setPanelBusy("unauth");
    const ok = await saveSettings({ center: { ...(settings?.center || {}), unauthStatus: Number(v) } }, `未登录响应状态码已设为 ${v}`);
    setPanelBusy(null);
    if (!ok) setUnauthStatus(prev);
  };

  const handlePanelTotp = () => {
    setTotpBusy(true);
    onOpenChange(false);
    if (typeof onNavigate === "function") {
      try {
        onNavigate("settings");
      } catch {
        /* 宿主无 settings 视图时忽略 */
      }
    }
    notify("请在控制台设置中心 → 账户安全 中启用双因素动态口令（TOTP）", "info");
    window.setTimeout(() => setTotpBusy(false), 300);
  };

  const handlePanelSsl = () => {
    setPanelBusy("ssl");
    onOpenChange(false);
    if (typeof onNavigate === "function") {
      try {
        onNavigate("settings");
      } catch {
        /* 宿主无 settings 视图时忽略 */
      }
    }
    notify("请通过 HTTPS 反向代理访问控制台，并启用安全 Cookie（Secure）；或在设置中心开启面板 SSL", "info");
    window.setTimeout(() => setPanelBusy(null), 300);
  };

  const checkById = (id: string): ShieldCheckItem | undefined => overview?.security?.checks?.find((c) => c.id === id);
  const sshAlertsOn = Boolean(alerts.ssh_login?.ssh_login);
  const panelAlertsOn = Boolean(alerts.panel_login?.panel_login);
  const f2bOn = settings?.ssh_block_enabled !== undefined ? Boolean(settings.ssh_block_enabled) : Boolean(checkById("ssh-bruteforce")?.passed);
  const totpPassed = checkById("panel-totp")?.passed;
  const sslPassed = checkById("panel-ssl")?.passed;
  const unauthPassed = checkById("panel-unauth-status")?.passed;


  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl gap-3 p-0" data-testid="shield-config-dialog">
        <div className="flex shrink-0 items-start gap-3 px-5 pt-5 pr-12 sm:px-6">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-cyan-400/30 bg-cyan-500/12 text-cyan-300">
            <Settings2 className="size-5" />
          </span>
          <div className="min-w-0">
            <DialogTitle>安全配置</DialogTitle>
            <DialogDescription>集中完成安全评分中的未通过项，保存后自动刷新评分。</DialogDescription>
          </div>
        </div>
        <DialogBody className="scrollbar-thin px-5 pb-1 sm:px-6">
          <div ref={bodyScrollRef}>
          {settingsLoading && !settings ? <LoadingBlock text="正在读取当前安全配置…" className="mb-3" /> : null}
          {settingsError ? <ErrorBanner className="mb-3" message={`读取通用设置失败：${settingsError}（仍可尝试保存各项配置）`} /> : null}

          <div className="space-y-2.5">
            {/* 1. SSH 端口 */}
            <ConfigRow
              rowKey="ssh_port"
              registerRef={registerRowRef}
              title="SSH 端口修改"
              recommend="使用高位非 22 端口"
              badge={<Pill tone="amber">重要</Pill>}
              desc="修改 SSH 默认端口，避免恶意扫描；保存后会校验配置并重载 SSH 服务。"
            >
              <Input
                type="number"
                min={1}
                max={65535}
                value={sshPort}
                onChange={(e) => setSshPort(e.target.value)}
                className="mono h-8 w-24 text-sm"
                data-testid="cfg-ssh-port"
                aria-label="SSH 端口"
                placeholder="22"
              />
              <Button type="button" size="sm" variant="success" className="h-8" disabled={portBusy} onClick={() => void applySshPort()} data-testid="btn-cfg-ssh-port">
                {portBusy ? <RefreshCw className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                应用
              </Button>
            </ConfigRow>
            {portResult ? (
              <div
                className={cn(
                  "flex items-start gap-2 rounded-xl border px-3 py-2 text-[11.5px]",
                  portResult.ok ? "border-emerald-400/25 bg-emerald-500/[0.08] text-emerald-100" : "border-rose-400/25 bg-rose-500/[0.08] text-rose-100",
                )}
                data-testid="cfg-ssh-port-result"
              >
                {portResult.ok ? <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" /> : <XCircle className="mt-0.5 size-3.5 shrink-0" />}
                <span className="break-words">{portResult.text}</span>
              </div>
            ) : null}

            {/* 2. 密码复杂度 */}
            <ConfigRow
              rowKey="password_complexity"
              registerRef={registerRowRef}
              title="密码复杂度"
              recommend="使用大于 3 的等级"
              desc={`启用密码复杂度检查，当前复杂度等级会包含 数字、大写字母、小写字母、特殊字符 其中 ${pwClass + 1 <= 4 ? pwClass + 1 : 4} 种字符类型。`}
            >
              <div className="flex items-center gap-2">
                <input
                  type="range"
                  min={1}
                  max={4}
                  step={1}
                  value={pwClass}
                  disabled={pwComplexityBusy}
                  onChange={(e) => void saveComplexity(Number(e.target.value))}
                  className="h-1.5 w-28 cursor-pointer accent-cyan-400"
                  data-testid="cfg-pw-complexity"
                  aria-label="密码复杂度等级"
                />
                <span className="mono w-8 text-right text-xs text-slate-200">{pwClass}/4</span>
                {pwComplexityBusy ? <RefreshCw className="size-3.5 animate-spin text-cyan-300" /> : null}
                {!pwComplexityBusy && complexitySaved ? <CheckCircle2 className="size-3.5 text-emerald-400" /> : null}
              </div>
            </ConfigRow>
            <div className="flex flex-wrap gap-1 px-1">
              {[1, 2, 3, 4].map((lv) => (
                <button
                  key={lv}
                  type="button"
                  onClick={() => void saveComplexity(lv)}
                  data-testid={`cfg-pw-complexity-${lv}`}
                  className={cn(
                    "flex-1 rounded-lg border px-2 py-1 text-[10.5px] transition-all",
                    pwClass === lv ? "border-cyan-400/45 bg-cyan-500/15 text-cyan-100" : "border-white/[0.08] bg-white/[0.02] text-slate-400 hover:text-slate-200",
                  )}
                  title={COMPLEXITY_NOTES[lv - 1]}
                >
                  {lv} 级 · {COMPLEXITY_LABELS[lv]}
                </button>
              ))}
            </div>

            {/* 3. 密码长度 */}
            <ConfigRow registerRef={registerRowRef} rowKey="password_length" title="密码长度限制" recommend="使用 9–20 位的密码" desc="设置最低密码长度要求，保存后立即生效。">
              <span className="text-[11px] text-slate-400">最低长度</span>
              <Input
                type="number"
                min={6}
                max={64}
                value={pwLen}
                onChange={(e) => setPwLen(e.target.value)}
                className="mono h-8 w-20 text-sm"
                data-testid="cfg-pw-length"
                aria-label="密码最低长度"
              />
              <span className="text-[11px] text-slate-400">位</span>
              <Button type="button" size="sm" variant="success" className="h-8" disabled={pwLenBusy} onClick={() => void savePwLength()} data-testid="btn-cfg-pw-length">
                {pwLenBusy ? <RefreshCw className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                设置
              </Button>
            </ConfigRow>
            {pwLenTarget !== pwLen ? <div className="px-1 text-[10.5px] text-slate-500">当前已保存最低长度：{pwLenTarget} 位</div> : null}

            {/* 4. SSH 登录告警 */}
            <ConfigRow
              rowKey="alert_ssh"
              registerRef={registerRowRef}
              title="SSH 登录告警"
              recommend="开启 SSH 登录告警"
              desc="SSH 登录成功或失败时发送告警通知（站内 / Webhook）。"
            >
              <Pill tone={sshAlertsOn ? "emerald" : "slate"} testId="cfg-alert-ssh-state">
                {sshAlertsOn ? "已开启" : "未配置"}
              </Pill>
              <Toggle
                checked={sshAlertsOn}
                onChange={(v) => void setAlertToggle("ssh_login", v)}
                busy={alertBusyKey === "ssh_login"}
                size="sm"
                tone="emerald"
                testId="cfg-alert-ssh"
                ariaLabel="SSH 登录告警开关"
              />
              <Button
                type="button"
                size="sm"
                variant="success"
                className="h-8"
                disabled={alertBusyKey === "ssh_login"}
                onClick={() => void configureAlert("ssh_login")}
                data-testid="btn-cfg-alert-ssh"
              >
                配置告警
              </Button>
            </ConfigRow>

            {/* 5. SSH 防爆破 */}
            <ConfigRow registerRef={registerRowRef} rowKey="ssh_f2b" title="SSH 防爆破" recommend="开启防 SSH 破解" desc="开启后后台自动部署防爆破策略，阻止暴力破解攻击。">
              <Pill tone={f2bOn ? "emerald" : "slate"}>{f2bOn ? "已开启" : "未开启"}</Pill>
              <Toggle
                checked={f2bOn}
                onChange={(v) => void toggleF2b(v)}
                busy={f2bBusy}
                size="sm"
                tone="emerald"
                testId="cfg-ssh-f2b"
                ariaLabel="SSH 防爆破开关"
              />
            </ConfigRow>

            {/* 6. 面板登录告警 */}
            <ConfigRow registerRef={registerRowRef} rowKey="alert_panel" title="面板登录告警" recommend="开启面板登录告警" desc="NEBULA 控制台登录成功或失败时发送告警通知。">
              <Pill tone={panelAlertsOn ? "emerald" : "slate"} testId="cfg-alert-panel-state">
                {panelAlertsOn ? "已开启" : "未配置"}
              </Pill>
              <Toggle
                checked={panelAlertsOn}
                onChange={(v) => void setAlertToggle("panel_login", v)}
                busy={alertBusyKey === "panel_login"}
                size="sm"
                tone="emerald"
                testId="cfg-alert-panel"
                ariaLabel="面板登录告警开关"
              />
              <Button
                type="button"
                size="sm"
                variant="success"
                className="h-8"
                disabled={alertBusyKey === "panel_login"}
                onClick={() => void configureAlert("panel_login")}
                data-testid="btn-cfg-alert-panel"
              >
                配置告警
              </Button>
            </ConfigRow>

            {/* 7. 面板登录动态口令 */}
            <ConfigRow registerRef={registerRowRef} rowKey="panel_totp" title="面板登录动态口令" recommend="建议启用 TOTP" desc="启用 TOTP 动态口令增强 NEBULA 控制台登录安全（在设置中心完成绑定）。">
              <Pill tone={totpPassed ? "emerald" : "slate"} testId="cfg-panel-totp-state">
                {totpPassed ? "已启用" : "未启用"}
              </Pill>
              <Button type="button" size="sm" variant="secondary" className="h-8" disabled={totpBusy} onClick={handlePanelTotp} data-testid="btn-cfg-panel-totp">
                前往设置
              </Button>
            </ConfigRow>

            {/* 8. 未登录响应状态码 */}
            <ConfigRow registerRef={registerRowRef} rowKey="panel_unauth_status" title="未登录响应状态码" recommend="401 或 404" desc="设置未登录访问接口时的 HTTP 响应状态码（404 可隐藏控制台存在）。">
              <Pill tone={unauthPassed ? "emerald" : "slate"}>{unauthPassed ? "已配置" : "未配置"}</Pill>
              <select
                value={unauthStatus}
                disabled={panelBusy === "unauth"}
                onChange={(e) => void changeUnauthStatus(e.target.value)}
                data-testid="cfg-unauth-status"
                aria-label="未登录响应状态码"
                className="h-8 rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-2 text-xs text-slate-100 focus:border-cyan-400/65 focus:outline-none"
              >
                <option value="401">401 未授权（默认）</option>
                <option value="404">404 不存在（隐藏入口）</option>
              </select>
            </ConfigRow>

            {/* 9. 面板 SSL */}
            <ConfigRow registerRef={registerRowRef} rowKey="panel_ssl" title="面板开启 SSL" recommend="启用 HTTPS 加密传输" desc="启用 HTTPS 加密传输（通过反向代理或内置 TLS 配置），设置后可能需要重启面板。">
              <Pill tone={sslPassed ? "emerald" : "slate"}>{sslPassed ? "已启用" : "未启用"}</Pill>
              <Button type="button" size="sm" variant="secondary" className="h-8" disabled={panelBusy === "ssl"} onClick={handlePanelSsl} data-testid="btn-cfg-panel-ssl">
                前往配置
              </Button>
            </ConfigRow>
          </div>
          </div>
        </DialogBody>
        <DialogFooter className="flex shrink-0 items-center justify-between gap-2 border-t border-white/[0.06] px-5 py-3 sm:flex-row sm:px-6">
          <span className="text-[10.5px] text-slate-500">修改会写入审计日志；SSH 变更自动备份并校验。</span>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => void loadSettings()} disabled={settingsLoading}>
              <RefreshCw className={cn("size-3.5", settingsLoading && "animate-spin")} />
              重新读取
            </Button>
            <Button type="button" size="sm" variant="secondary" onClick={() => onOpenChange(false)} data-testid="btn-shield-config-close">
              关闭
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------- 主组件 ---------------- */

export function ServerTab({
  overview,
  loading,
  error,
  notify,
  refreshTick,
  onNavigate,
  onSwitchTab,
  onReloadOverview,
  onOverviewPatch,
}: ServerTabProps) {
  const [configOpen, setConfigOpen] = React.useState(false);
  const [focusAction, setFocusAction] = React.useState<string | null>(null);
  const [protBusy, setProtBusy] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);

  const metrics = overview?.metrics;
  const security = overview?.security;
  const checks = security?.checks || [];
  const protectionEnabled = Boolean(overview?.protection?.enabled);
  const score = num(security?.score);
  const lm = levelMeta(security?.level);

  // 页签被重新激活 / 头部刷新时，由父组件 refreshTick 触发静默重载
  const firstTickRef = React.useRef(true);
  React.useEffect(() => {
    if (firstTickRef.current) {
      firstTickRef.current = false;
      return;
    }
    void onReloadOverview?.({ silent: true });
  }, [refreshTick, onReloadOverview]);

  const openConfig = React.useCallback((action?: string | null) => {
    setFocusAction(action || null);
    setConfigOpen(true);
  }, []);

  const handleConfigOpenChange = (v: boolean) => {
    setConfigOpen(v);
    if (!v) setFocusAction(null);
  };

  const toggleProtection = async (next: boolean) => {
    setProtBusy(true);
    try {
      const res = await shieldApi.putProtection(next);
      const enabled = typeof res?.enabled === "boolean" ? res.enabled : next;
      onOverviewPatch?.((prev) => ({ ...prev, protection: { ...(prev.protection || {}), enabled } }));
      notify(enabled ? "已开启 SSH 防护" : "已关闭 SSH 防护", enabled ? "success" : "info");
      void onReloadOverview?.({ silent: true });
    } catch (err) {
      notify(`切换 SSH 防护失败：${errorMessage(err)}`, "error");
    } finally {
      setProtBusy(false);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onReloadOverview?.({ silent: true, refresh: true });
    } finally {
      setRefreshing(false);
    }
  };

  const handleCheckClick = (c: ShieldCheckItem) => {
    if (c.passed) {
      notify(`「${c.title}」已通过检查`, "info");
      return;
    }
    const action = c.action || "";
    if (action === "panel_totp" || action === "panel_ssl" || action === "panel_unauth_status" || action === "alert_panel") {
      openConfig(action);
      return;
    }
    if (action === "ssh_f2b" || action === "ssh_root" || action === "ssh_port" || action === "alert_ssh" || action === "password_complexity" || action === "password_length") {
      openConfig(action);
      return;
    }
    openConfig(action || null);
  };

  if (loading && !overview) {
    return (
      <div className="space-y-3" data-testid="shield-server-tab">
        <LoadingBlock text="正在读取服务器安全总览…" testId="shield-server-loading" className="min-h-[200px]" />
      </div>
    );
  }

  if (!overview) {
    return (
      <div className="space-y-3" data-testid="shield-server-tab">
        {error ? <ErrorBanner message={`加载服务器安全总览失败：${error}`} onRetry={() => void onReloadOverview?.({ refresh: true })} testId="shield-server-error" /> : null}
        <EmptyHint
          icon={<ShieldAlert />}
          title="暂无安全态势数据"
          description="无法获取宿主机安全总览。请确认后端插件已启用，或点击下方按钮重试。"
          action={
            <Button type="button" size="sm" variant="secondary" onClick={() => void onReloadOverview?.({ refresh: true })} data-testid="btn-shield-server-retry">
              <RefreshCw className="size-3.5" />
              重新加载
            </Button>
          }
        />
      </div>
    );
  }

  const sshLast = overview.lastLogins?.ssh;
  const panelLast = overview.lastLogins?.panel;
  const recentSsh = overview.recentSshLogins || [];
  const recentPanel = overview.recentPanelLogins || [];
  const maxBar = Math.max(
    num(metrics?.today?.success),
    num(metrics?.today?.failed),
    num(metrics?.yesterday?.success),
    num(metrics?.yesterday?.failed),
    num(metrics?.last7d?.success),
    num(metrics?.last7d?.failed),
  );

  return (
    <div className="space-y-3" data-testid="shield-server-tab">
      {error ? <ErrorBanner message={`刷新总览失败：${error}`} onRetry={() => void onReloadOverview?.({ refresh: true })} testId="shield-server-inline-error" /> : null}

      {/* 第一行：统计卡 + 最后登录信息 */}
      <div className="grid gap-3 lg:grid-cols-12">
        <SectionCard
          className="lg:col-span-7"
          tone="rose"
          title="SSH 登录统计"
          subtitle="来自 SSH 登录日志（成功 / 失败尝试）"
          icon={<TrendingUp />}
          testId="shield-ssh-stats-card"
          actions={
            <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={handleRefresh} disabled={refreshing}>
              <RefreshCw className={cn("size-3", refreshing && "animate-spin")} />
              刷新
            </Button>
          }
        >
          <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-xl border border-emerald-400/20 bg-emerald-500/[0.06] p-3">
                <div className="text-[11px] text-emerald-200/80">SSH 成功登录</div>
                <div className="mono mt-1 text-3xl font-semibold leading-none text-emerald-300" data-testid="shield-stat-ssh-success">
                  {num(metrics?.sshSuccessTotal)}
                </div>
                <div className="mt-2 text-[10.5px] text-slate-500">合计成功次数</div>
              </div>
              <div className="rounded-xl border border-rose-400/20 bg-rose-500/[0.06] p-3">
                <div className="text-[11px] text-rose-200/80">SSH 失败尝试</div>
                <div className="mono mt-1 text-3xl font-semibold leading-none text-rose-300" data-testid="shield-stat-ssh-failed">
                  {num(metrics?.sshFailedTotal)}
                </div>
                <div className="mt-2 text-[10.5px] text-slate-500">合计失败次数</div>
              </div>
            </div>
            <div className="space-y-2.5">
              <StatBars label="今日" stat={metrics?.today} max={maxBar} />
              <StatBars label="昨日" stat={metrics?.yesterday} max={maxBar} />
              <StatBars label="7天" stat={metrics?.last7d} max={maxBar} />
              <div className="flex items-center gap-3 text-[10.5px] text-slate-500">
                <span className="inline-flex items-center gap-1">
                  <span className="size-1.5 rounded-full bg-emerald-400" /> 成功
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="size-1.5 rounded-full bg-rose-400" /> 失败
                </span>
              </div>
            </div>
          </div>
        </SectionCard>

        <SectionCard className="lg:col-span-5" tone="cyan" title="最后登录信息" subtitle="最近一次 SSH 与控制台登录" icon={<Clock />} testId="shield-last-login-card">
          <div className="space-y-2.5">
            <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3" data-testid="shield-last-ssh">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-200">
                  <Terminal className="size-3.5 text-cyan-300" />
                  SSH 登录
                </span>
                {sshLast ? (
                  <Pill tone={sshLast.status === "success" ? "emerald" : "rose"} testId="shield-last-ssh-status">
                    {sshLast.status === "success" ? "成功" : "失败"}
                  </Pill>
                ) : (
                  <Pill tone="slate">暂无记录</Pill>
                )}
              </div>
              {sshLast ? (
                <div className="mt-2 grid grid-cols-1 gap-1 text-[11.5px] sm:grid-cols-2">
                  <div className="flex justify-between gap-2 sm:col-span-2">
                    <span className="text-slate-500">IP 地址</span>
                    <span className="mono truncate text-slate-200">{sshLast.ip || "—"}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-500">时间</span>
                    <span className="mono text-slate-200">{formatTime(sshLast.time)}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-500">端口</span>
                    <span className="mono text-slate-200">{sshLast.port || "—"}</span>
                  </div>
                </div>
              ) : (
                <div className="mt-1.5 text-[11px] text-slate-500">尚无 SSH 登录记录。</div>
              )}
            </div>
            <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3" data-testid="shield-last-panel">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-200">
                  <Globe className="size-3.5 text-violet-300" />
                  面板登录
                </span>
                {panelLast ? (
                  <Pill tone={panelLast.status === "success" ? "emerald" : "rose"} testId="shield-last-panel-status">
                    {panelLast.status === "success" ? "成功" : "失败"}
                  </Pill>
                ) : (
                  <Pill tone="slate">暂无记录</Pill>
                )}
              </div>
              {panelLast ? (
                <div className="mt-2 grid grid-cols-1 gap-1 text-[11.5px] sm:grid-cols-2">
                  <div className="flex justify-between gap-2 sm:col-span-2">
                    <span className="text-slate-500">IP 地址</span>
                    <span className="mono truncate text-slate-200">{panelLast.ip || "—"}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-500">时间</span>
                    <span className="mono text-slate-200">{formatTime(panelLast.time)}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-500">端口</span>
                    <span className="mono text-slate-200">{panelLast.port || "—"}</span>
                  </div>
                  {panelLast.browser ? (
                    <div className="flex justify-between gap-2 sm:col-span-2">
                      <span className="text-slate-500">浏览器</span>
                      <span className="truncate text-slate-200">{panelLast.browser}</span>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="mt-1.5 text-[11px] text-slate-500">尚无控制台登录记录。</div>
              )}
            </div>
          </div>
        </SectionCard>
      </div>

      {/* 第二行：SSH 防护 + 4 指标卡 */}
      <SectionCard
        tone="emerald"
        title="SSH 防护"
        subtitle="自动阻止恶意 IP 的暴力破解与异常连接"
        icon={<ShieldCheck />}
        testId="shield-protection-card"
        actions={
          <>
            <Pill tone={protectionEnabled ? "emerald" : "slate"} testId="shield-protection-state">
              {protectionEnabled ? "防护中" : "已关闭"}
            </Pill>
            <Toggle
              checked={protectionEnabled}
              onChange={(v) => void toggleProtection(v)}
              busy={protBusy}
              size="sm"
              tone="emerald"
              testId="shield-protection-card-toggle"
              ariaLabel="SSH 防护开关"
            />
            <Button type="button" size="sm" variant="secondary" className="h-8" onClick={() => openConfig(null)} data-testid="btn-shield-protection-config">
              <Settings2 className="size-3.5" />
              配置
            </Button>
            <Button type="button" size="sm" variant="ghost" className="h-8 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={handleRefresh} disabled={refreshing}>
              <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
              立即刷新
            </Button>
          </>
        }
      >
        <div className="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4">
          <StatCard label="封锁的 IP 总数" value={num(metrics?.blockedIpsTotal)} icon={<ShieldAlert />} tone="rose" testId="shield-metric-blocked-total" hint="累计封禁" />
          <StatCard label="连接失败总数" value={num(metrics?.connectionsFailedTotal)} icon={<XCircle />} tone="amber" testId="shield-metric-failed-total" hint="SSH 认证失败" />
          <StatCard label="当前封锁 IP 数" value={num(metrics?.blockedIpsCurrent)} icon={<Lock />} tone="rose" testId="shield-metric-blocked-current" hint="活跃封禁" />
          <StatCard label="当前连接失败次数" value={num(metrics?.connectionsFailedCurrent)} icon={<AlertTriangle />} tone="amber" testId="shield-metric-failed-current" hint="当前窗口" />
        </div>
      </SectionCard>

      {/* 第三行：安全评分 */}
      <SectionCard
        tone="rose"
        title="安全评分"
        subtitle="完成以下安全配置项可提升主机安全分数"
        icon={<ShieldAlert />}
        testId="shield-score-card"
        actions={
          <Button type="button" size="sm" variant="success" className="h-8" onClick={() => openConfig(null)} data-testid="btn-shield-config-open">
            <Settings2 className="size-3.5" />
            安全配置
          </Button>
        }
      >
        <div className="grid gap-4 lg:grid-cols-[220px_minmax(0,1fr)]">
          <div className="glass-subtle flex flex-col items-center justify-center rounded-2xl p-4 text-center" data-testid="shield-score-box">
            <div className="text-[11px] font-medium tracking-wide text-slate-400">当前安全评分</div>
            <div className="mt-2 flex items-baseline gap-1" data-testid="shield-score" data-level={security?.level || ""}>
              <span className={cn("mono text-5xl font-semibold leading-none tracking-tight", lm.color)}>{score}</span>
              <span className="mono text-lg text-slate-500">/100</span>
            </div>
            <div className="mt-2">
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium",
                  lm.tone === "emerald" && "border-emerald-400/40 bg-emerald-500/15 text-emerald-200",
                  lm.tone === "amber" && "border-amber-400/40 bg-amber-500/15 text-amber-200",
                  lm.tone === "rose" && "border-rose-400/40 bg-rose-500/15 text-rose-200",
                  lm.tone === "cyan" && "border-cyan-400/40 bg-cyan-500/15 text-cyan-200",
                )}
                data-testid="shield-score-level"
              >
                {lm.label}
              </span>
            </div>
            <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.07]">
              <div className={cn("h-full rounded-full bg-gradient-to-r transition-[width] duration-500", lm.bar)} style={{ width: `${Math.min(100, Math.max(0, score))}%` }} />
            </div>
            <div className="mono mt-2 text-[10.5px] text-slate-500">
              已通过 {checks.filter((c) => c.passed).length} / {checks.length} 项
            </div>
          </div>

          <div className="grid gap-2 sm:grid-cols-2" data-testid="shield-checks-grid">
            {checks.length === 0 ? (
              <EmptyHint className="sm:col-span-2" icon={<ShieldAlert />} title="暂无评分项" description="后端未返回安全评分项，请稍后刷新重试。" />
            ) : (
              checks.map((c) => {
                const hint = ACTION_HINT[c.action || ""];
                return (
                  <button
                    key={c.id}
                    type="button"
                    data-testid={`shield-check-${c.id}`}
                    data-passed={c.passed ? "1" : "0"}
                    data-action={c.action || ""}
                    onClick={() => handleCheckClick(c)}
                    title={c.passed ? "已通过" : hint?.label ? `点击前往：${hint.label}` : "点击进行配置"}
                    className={cn(
                      "group flex min-w-0 items-start gap-2.5 rounded-xl border p-2.5 text-left transition-all",
                      c.passed
                        ? "border-emerald-400/20 bg-emerald-500/[0.05] hover:border-emerald-400/35 hover:bg-emerald-500/[0.09]"
                        : "border-rose-400/25 bg-rose-500/[0.06] hover:border-rose-400/45 hover:bg-rose-500/[0.11]",
                    )}
                  >
                    {c.passed ? (
                      <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-400" />
                    ) : (
                      <XCircle className="mt-0.5 size-4 shrink-0 text-rose-400" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-medium text-slate-100">{c.title}</span>
                        {c.recommend === "important" ? <Pill tone="amber">重要</Pill> : c.recommend === "recommended" ? <Pill tone="cyan">推荐</Pill> : null}
                      </div>
                      <div className="mt-0.5 line-clamp-2 text-[11px] leading-relaxed text-slate-400">{c.desc}</div>
                      {!c.passed && hint ? (
                        <div className="mt-1 inline-flex items-center gap-1 text-[10.5px] text-rose-200/80 group-hover:text-rose-100">
                          {hint.label}
                          <Eye className="size-3" />
                        </div>
                      ) : null}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>
      </SectionCard>

      {/* 第四行：最近记录 */}
      <div className="grid gap-3 lg:grid-cols-2">
        <SectionCard
          tone="cyan"
          title="最近 5 条 SSH 登录记录"
          subtitle="来自 sshd 登录日志"
          icon={<Terminal />}
          testId="shield-recent-ssh-card"
          actions={
            <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px] text-cyan-300 hover:bg-cyan-400/10" onClick={() => onSwitchTab?.("ssh")} data-testid="btn-shield-recent-ssh-more">
              查看更多
            </Button>
          }
        >
          {recentSsh.length === 0 ? (
            <EmptyHint title="暂无 SSH 登录记录" description="当有人在主机上进行 SSH 登录后，这里会显示最近 5 条记录。" testId="shield-recent-ssh-empty" />
          ) : (
            <TableWrap testId="shield-recent-ssh">
              <thead>
                <tr>
                  <Th>IP 地址</Th>
                  <Th>登录时间</Th>
                  <Th>端口</Th>
                  <Th>状态</Th>
                  <Th>用户</Th>
                </tr>
              </thead>
              <tbody>
                {recentSsh.slice(0, 5).map((r, i) => (
                  <tr key={`${r.ip}-${r.time}-${i}`} data-testid={`shield-recent-ssh-row-${i}`}>
                    <Td className="mono whitespace-nowrap text-slate-200">{r.ip || "—"}</Td>
                    <Td className="mono whitespace-nowrap text-slate-400">{formatTime(r.time)}</Td>
                    <Td className="mono text-slate-400">{r.port || "—"}</Td>
                    <Td>
                      <Pill tone={r.status === "success" ? "emerald" : "rose"}>{r.status === "success" ? "成功" : "失败"}</Pill>
                    </Td>
                    <Td className="mono text-slate-200">{r.user || "—"}</Td>
                  </tr>
                ))}
              </tbody>
            </TableWrap>
          )}
        </SectionCard>

        <SectionCard
          tone="violet"
          title="面板最近 5 条登录记录"
          subtitle="NEBULA 控制台登录审计"
          icon={<Globe />}
          testId="shield-recent-panel-card"
        >
          {recentPanel.length === 0 ? (
            <EmptyHint title="暂无面板登录记录" description="当有人登录 NEBULA 控制台后，这里会显示最近 5 条记录。" testId="shield-recent-panel-empty" />
          ) : (
            <TableWrap testId="shield-recent-panel">
              <thead>
                <tr>
                  <Th>IP 地址</Th>
                  <Th>登录时间</Th>
                  <Th>端口</Th>
                  <Th>状态</Th>
                  <Th>用户</Th>
                  <Th>浏览器</Th>
                </tr>
              </thead>
              <tbody>
                {recentPanel.slice(0, 5).map((r, i) => (
                  <tr key={`${r.ip}-${r.time}-${i}`} data-testid={`shield-recent-panel-row-${i}`}>
                    <Td className="mono whitespace-nowrap text-slate-200">{r.ip || "—"}</Td>
                    <Td className="mono whitespace-nowrap text-slate-400">{formatTime(r.time)}</Td>
                    <Td className="mono text-slate-400">{r.port || "—"}</Td>
                    <Td>
                      <Pill tone={r.status === "success" ? "emerald" : "rose"}>{r.status === "success" ? "成功" : "失败"}</Pill>
                    </Td>
                    <Td className="mono text-slate-200">{r.user || "—"}</Td>
                    <Td className="whitespace-nowrap text-slate-300">{r.browser || "—"}</Td>
                  </tr>
                ))}
              </tbody>
            </TableWrap>
          )}
        </SectionCard>
      </div>

      <InfoNote tone="slate">
        提示：安全评分每项 10 分，共 100 分。分数 ≥ 80 为「安全」，≥ 60 为「有风险」，低于 60 为「不安全」。点击未通过的评分项可直接打开对应的安全配置。
      </InfoNote>

      <SecurityConfigDialog
        open={configOpen}
        onOpenChange={handleConfigOpenChange}
        overview={overview}
        notify={notify}
        onReload={onReloadOverview}
        onNavigate={onNavigate}
        onSwitchTab={onSwitchTab}
        focusAction={focusAction}
      />
    </div>
  );
}

export default ServerTab;
