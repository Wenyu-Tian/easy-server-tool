"use client";

import * as React from "react";
import { AlertTriangle, CheckCircle2, Info, Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

export type SettingsSectionKey = "general" | "security" | "ui" | "alerts" | "backup";

export interface GeneralCfg {
  alias: string;
  menuTitle: string;
  port: number;
  hiddenMenu: string[];
  safeEntry: string;
  developerMode: boolean;
  apiEnabled: boolean;
  bindDomain: string;
  allowIPAccess: boolean;
  loginLocationHint: boolean;
  sessionTimeoutMinutes: number;
  defaultSiteDir: string;
  defaultBackupDir: string;
  serverIP: string;
  timezone: string;
  panelSsl: boolean;
}

export interface SecurityCfg {
  securityAlerts: boolean;
  alertMethods: string[];
  basicAuthEnabled: boolean;
  basicAuthUser: string;
  hasBasicAuthPassword: boolean;
  passwordComplexity: boolean;
  passwordMinLength: number;
  passwordMinClasses: number;
  passwordExpireDays: number;
  allowedIPs: string[];
  unauthenticatedStatus: number;
  userAgentMode: string;
  userAgentList: string[];
  regionRestriction: boolean;
  deviceVerification: boolean;
}

export interface UICfg {
  theme: string;
  accent: string;
  accentCustom: string;
  logo: string;
  favicon: string;
  sidebarEnabled: boolean;
  sidebarScheme: string;
  sidebarCustom: string;
}

export interface AlertsCfg {
  webhookUrl: string;
  hasSecret: boolean;
}

export interface BackupCfg {
  dir: string;
}

export interface CenterSettings {
  general: GeneralCfg;
  security: SecurityCfg;
  ui: UICfg;
  alerts: AlertsCfg;
  backup: BackupCfg;
}

export interface CenterEffective {
  authEnabled: boolean;
  port: number;
  portRestartPending: number;
  restartPort: number;
  safeEntry: string;
  bindDomain: string;
  allowIPAccess: boolean;
  apiEnabled: boolean;
  developerMode: boolean;
  loginLocationHint: boolean;
  sessionTimeoutMinutes: number;
  totpEnabled: boolean;
  passwordExpired: boolean;
  passwordChangedAt: string;
  backupDir: string;
  degraded: string[];
  secret: Record<string, unknown>;
}

export interface ServerTimeInfo {
  now: string;
  unix: number;
  serverTime: string;
  timezone: string;
  tzValid: boolean;
  systemTZ: string;
  platform: string;
  canSync: boolean;
}

export type OnSaved = (
  next: CenterSettings,
  effective: CenterEffective,
  arg3?: ServerTimeInfo | string[],
  warnings?: string[],
) => void;

export function Row({
  label,
  hint,
  children,
  id,
  required,
}: {
  label: string;
  hint?: React.ReactNode;
  children: React.ReactNode;
  id?: string;
  required?: boolean;
}) {
  return (
    <div className="settings-row" data-testid={id ? `settings-row-${id}` : undefined}>
      <div className="pt-0.5 text-[13px] font-medium text-slate-300">
        {label}
        {required ? <span className="ml-0.5 text-rose-300">*</span> : null}
      </div>
      <div className="min-w-0 space-y-1.5">
        {children}
        {hint ? <div className="text-[11px] leading-relaxed text-slate-500">{hint}</div> : null}
      </div>
    </div>
  );
}

export function Toggle({
  checked,
  onCheckedChange,
  testId,
  disabled,
  label,
}: {
  checked: boolean;
  onCheckedChange: (v: boolean) => void;
  testId: string;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <Switch
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      data-testid={testId}
      aria-label={label}
    />
  );
}

export function SectionTitle({
  icon,
  title,
  desc,
  right,
}: {
  icon?: React.ReactNode;
  title: string;
  desc?: string;
  right?: React.ReactNode;
}) {
  return (
    <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
      <div className="flex min-w-0 items-start gap-2.5">
        {icon ? (
          <span className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-cyan-400/25 bg-cyan-400/10 text-cyan-300">
            {icon}
          </span>
        ) : null}
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-slate-100">{title}</h2>
          {desc ? <p className="mt-0.5 text-xs leading-relaxed text-slate-400">{desc}</p> : null}
        </div>
      </div>
      {right ? <div className="flex flex-wrap items-center gap-2">{right}</div> : null}
    </div>
  );
}

export function Banner({
  tone = "info",
  children,
  testId,
  action,
}: {
  tone?: "info" | "warn" | "ok" | "error";
  children: React.ReactNode;
  testId?: string;
  action?: React.ReactNode;
}) {
  const styles: Record<string, string> = {
    info: "border-cyan-400/25 bg-cyan-400/[0.07] text-cyan-100",
    warn: "border-amber-400/30 bg-amber-400/[0.08] text-amber-200",
    ok: "border-emerald-400/30 bg-emerald-400/[0.08] text-emerald-200",
    error: "border-rose-400/30 bg-rose-500/10 text-rose-200",
  };
  const Icon = tone === "warn" ? AlertTriangle : tone === "ok" ? CheckCircle2 : Info;
  return (
    <div
      data-testid={testId}
      className={cn("flex items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-relaxed", styles[tone])}
    >
      <Icon className="mt-0.5 size-3.5 shrink-0" />
      <div className="min-w-0 flex-1 break-words">{children}</div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

export function SaveButton({
  onClick,
  saving,
  testId,
  label = "保存",
  disabled,
  icon,
  variant = "default",
}: {
  onClick: () => void;
  saving?: boolean;
  testId: string;
  label?: string;
  disabled?: boolean;
  icon?: React.ReactNode;
  variant?: "default" | "outline" | "secondary" | "destructive";
}) {
  return (
    <Button variant={variant} size="sm" onClick={onClick} disabled={disabled || saving} data-testid={testId}>
      {saving ? <Loader2 className="size-3.5 animate-spin" /> : icon}
      {saving ? "保存中…" : label}
    </Button>
  );
}

export function Pill({ active, children, onClick, testId }: { active?: boolean; children: React.ReactNode; onClick?: () => void; testId?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      data-active={active ? "true" : "false"}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
        active
          ? "border-cyan-400/45 bg-cyan-400/12 text-cyan-100"
          : "border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.04)] text-slate-300 hover:border-cyan-400/35 hover:text-slate-100",
      )}
    >
      {children}
    </button>
  );
}

export function StatusBadge({ ok, children }: { ok: boolean; children: React.ReactNode }) {
  return <Badge variant={ok ? "success" : "secondary"}>{children}</Badge>;
}

export function fileToDataURL(file: File, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    if (file.size > maxBytes) {
      reject(new Error(`文件过大（最大 ${Math.round(maxBytes / 1024)}KB）`));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取文件失败"));
    reader.onload = () => {
      const res = typeof reader.result === "string" ? reader.result : "";
      if (!res) {
        reject(new Error("读取文件失败"));
        return;
      }
      resolve(res);
    };
    reader.readAsDataURL(file);
  });
}

export const ALERT_EVENT_OPTIONS: { id: string; label: string }[] = [
  { id: "login_failed", label: "登录失败" },
  { id: "login_success", label: "登录成功" },
  { id: "config_change", label: "面板配置变更" },
  { id: "api_toggle", label: "API 开启/关闭" },
  { id: "audit_clear", label: "日志清空" },
  { id: "password_change", label: "面板密码修改" },
  { id: "token_change", label: "API 令牌变更" },
  { id: "security_alert", label: "面板安全告警" },
];

export const ALERT_METHOD_OPTIONS: { id: string; label: string }[] = [
  { id: "inbox", label: "站内信" },
  { id: "webhook", label: "Webhook" },
];

export function eventLabel(id: string): string {
  return ALERT_EVENT_OPTIONS.find((e) => e.id === id)?.label || id;
}

export function methodLabel(id: string): string {
  return ALERT_METHOD_OPTIONS.find((e) => e.id === id)?.label || id;
}
