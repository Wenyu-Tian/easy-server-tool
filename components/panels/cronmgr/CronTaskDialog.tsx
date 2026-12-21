"use client";

import * as React from "react";
import { AlertTriangle, CalendarClock, Clock, Loader2, Save, Terminal, User } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  cronApi,
  errMsg,
  type CronApiError,
  type TaskInfo,
  type TaskSaveResponse,
} from "./types";
import { describeOnCalendar, previewCron, SCHEDULE_PRESETS } from "./schedule";

export interface CronTaskDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  hostName?: string;
  /** 编辑模式时传入；新建时为 null */
  task: TaskInfo | null;
  onSaved: (task: TaskInfo | undefined, mode: "create" | "update") => void;
}

const NAME_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

export function CronTaskDialog({ open, onOpenChange, hostId, hostName, task, onSaved }: CronTaskDialogProps) {
  const editing = Boolean(task);

  const [name, setName] = React.useState("");
  const [displayName, setDisplayName] = React.useState("");
  const [description, setDescription] = React.useState("");
  const [mode, setMode] = React.useState<"cron" | "oncalendar">("cron");
  const [cronExpr, setCronExpr] = React.useState("*/5 * * * *");
  const [onCalendar, setOnCalendar] = React.useState("");
  const [activePreset, setActivePreset] = React.useState<string | null>("every-5min");
  const [command, setCommand] = React.useState("");
  const [user, setUser] = React.useState("root");
  const [timeoutSec, setTimeoutSec] = React.useState("300");
  const [enabled, setEnabled] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [saveDetails, setSaveDetails] = React.useState<string | null>(null);
  const loadedKeyRef = React.useRef<string>("");
  const errorRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    if (!open) {
      loadedKeyRef.current = "";
      return;
    }
    const key = editing && task ? `edit:${task.name}` : "__new__";
    if (loadedKeyRef.current === key) return;
    loadedKeyRef.current = key;
    setSaveError(null);
    setSaveDetails(null);
    if (editing && task) {
      setName(task.name);
      setDisplayName(task.displayName && task.displayName !== task.name ? task.displayName : "");
      setDescription(task.description || "");
      setCommand(task.command || "");
      setUser(task.user || "root");
      setTimeoutSec(String(task.timeoutSec || 300));
      setEnabled(task.enabled);
      if (task.schedule?.cron) {
        setMode("cron");
        setCronExpr(task.schedule.cron);
        const matched = SCHEDULE_PRESETS.find((p) => p.cron && p.cron === task.schedule.cron);
        setActivePreset(matched ? matched.id : "custom");
        setOnCalendar(task.schedule.onCalendar || "");
      } else {
        setMode("oncalendar");
        setOnCalendar(task.schedule?.onCalendar || "");
        setCronExpr("*/5 * * * *");
        setActivePreset(null);
      }
      return;
    }
    setName("");
    setDisplayName("");
    setDescription("");
    setMode("cron");
    setCronExpr("*/5 * * * *");
    setOnCalendar("");
    setActivePreset("every-5min");
    setCommand("");
    setUser("root");
    setTimeoutSec("300");
    setEnabled(true);
  }, [open, editing, task]);

  const cronPreview = React.useMemo(() => previewCron(cronExpr), [cronExpr]);
  const calPreview = React.useMemo(() => (onCalendar.trim() ? describeOnCalendar(onCalendar) : ""), [onCalendar]);

  const applyPreset = (presetId: string) => {
    const preset = SCHEDULE_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setActivePreset(presetId);
    if (presetId === "custom") return;
    setMode("cron");
    setCronExpr(preset.cron);
    setSaveError(null);
    setSaveDetails(null);
  };

  const handleSave = async () => {
    if (saving) return;
    setSaveError(null);
    setSaveDetails(null);
    const trimmedName = name.trim();
    if (!editing) {
      if (!trimmedName) {
        setSaveError("请填写任务名称");
        return;
      }
      if (!NAME_RE.test(trimmedName)) {
        setSaveError("任务名称不合法：仅支持小写字母、数字和连字符，长度 2–41 位，且须以字母或数字开头");
        return;
      }
    }
    if (!command.trim()) {
      setSaveError("请填写要执行的命令");
      return;
    }
    if (command.includes("\n") || command.includes("\r")) {
      setSaveError("命令必须为单行，不能包含换行符");
      return;
    }
    if (!USER_RE.test(user.trim())) {
      setSaveError("运行用户不合法：仅支持小写字母、数字、下划线和连字符，须以字母或下划线开头");
      return;
    }
    const timeoutNum = Number(timeoutSec);
    if (timeoutSec.trim() !== "" && (!Number.isFinite(timeoutNum) || timeoutNum < 1 || timeoutNum > 86400 || !Number.isInteger(timeoutNum))) {
      setSaveError("超时秒数必须为 1–86400 之间的整数");
      return;
    }
    const schedulePayload: { cronExpr?: string; onCalendar?: string } = {};
    if (mode === "cron") {
      const p = previewCron(cronExpr);
      if (!p.ok) {
        setSaveError(p.error || "Cron 表达式不合法");
        return;
      }
      schedulePayload.cronExpr = cronExpr.trim().replace(/\s+/g, " ");
    } else {
      if (!onCalendar.trim()) {
        setSaveError("请填写 systemd OnCalendar 表达式，例如 Mon..Fri 09:00 或 *-*-* 03:30:00");
        return;
      }
      schedulePayload.onCalendar = onCalendar.trim();
    }
    setSaving(true);
    try {
      if (editing && task) {
        const payload: Record<string, unknown> = {
          hostId,
          name: task.name,
          displayName: displayName.trim(),
          description: description.trim(),
          command,
          user: user.trim(),
          timeoutSec: timeoutSec.trim() === "" ? 300 : timeoutNum,
          enabled,
          ...schedulePayload,
        };
        const res = await cronApi<TaskSaveResponse>("/tasks/update", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        onSaved(res.task, "update");
      } else {
        const payload: Record<string, unknown> = {
          hostId,
          name: trimmedName,
          displayName: displayName.trim(),
          description: description.trim(),
          command,
          user: user.trim(),
          timeoutSec: timeoutSec.trim() === "" ? 300 : timeoutNum,
          enabled,
          start: enabled,
          ...schedulePayload,
        };
        const res = await cronApi<TaskSaveResponse>("/tasks/create", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        onSaved(res.task, "create");
      }
      onOpenChange(false);
    } catch (err) {
      const e = err as CronApiError;
      setSaveError(errMsg(err));
      const detail = e?.details || (e?.data && typeof e.data.details === "string" ? (e.data.details as string) : undefined);
      setSaveDetails(detail || null);
      window.setTimeout(() => errorRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }), 60);
    } finally {
      setSaving(false);
    }
  };

  const previewText = mode === "cron" ? (cronPreview.ok ? cronPreview.human : "") : calPreview;
  const previewOnCalendar = mode === "cron" ? cronPreview.onCalendar : onCalendar.trim();
  const previewError = mode === "cron" ? (cronPreview.ok ? "" : cronPreview.error || "") : "";

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!saving) onOpenChange(v); }}>
      <DialogContent
        data-testid="cron-dialog"
        className="flex max-h-[90vh] max-w-3xl flex-col gap-0 overflow-x-hidden overflow-y-hidden p-0 sm:max-w-3xl sm:p-0"
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <div className="pointer-events-none absolute inset-x-8 top-0 h-px bg-gradient-to-r from-transparent via-amber-400/80 to-transparent" />
        {/* 头部 */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-white/[0.07] px-5 py-4 sm:px-6">
          <DialogHeader className="min-w-0 pr-8">
            <DialogTitle className="flex items-center gap-2 text-base">
              <span className="flex size-8 items-center justify-center rounded-lg bg-amber-400/15 text-amber-300 ring-1 ring-inset ring-amber-400/30">
                <CalendarClock className="size-4" />
              </span>
              {editing ? `编辑计划任务 · ${task?.name}` : "新建计划任务"}
            </DialogTitle>
            <DialogDescription className="truncate text-xs text-slate-400">
              {editing ? "修改后将备份旧 unit 并重启 systemd timer，失败自动恢复备份" : "创建 systemd timer + oneshot service（nebula-cron-<name>）"}
              {hostName ? ` · 目标主机：${hostName}` : ""}
            </DialogDescription>
          </DialogHeader>
        </div>

        {/* 主体 */}
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-5 py-4 sm:px-6">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="cron-name" className="text-xs font-medium text-slate-300">
                任务名称 <span className="text-amber-300/80">(slug)</span>
              </label>
              <Input
                id="cron-name"
                data-testid="input-cron-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                readOnly={editing}
                disabled={saving}
                placeholder="例如 backup-db（unit: nebula-cron-backup-db.timer）"
                className={cn("mono h-10 text-[13px]", editing && "cursor-not-allowed opacity-70")}
                aria-label="任务名称"
                autoComplete="off"
              />
              <div className="mono truncate text-[10.5px] text-slate-500">
                {`nebula-cron-${name.trim() || "<name>"}.timer`}
              </div>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="cron-display-name" className="text-xs font-medium text-slate-300">
                显示名称 <span className="font-normal text-slate-500">（可选）</span>
              </label>
              <Input
                id="cron-display-name"
                data-testid="input-cron-display-name"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                disabled={saving}
                placeholder="例如 每日数据库备份"
                className="h-10 text-[13px]"
                aria-label="显示名称"
              />
            </div>
          </div>

          <div className="mt-4 space-y-1.5">
            <label htmlFor="cron-description" className="text-xs font-medium text-slate-300">
              描述 <span className="font-normal text-slate-500">（可选，仅本地记录）</span>
            </label>
            <Input
              id="cron-description"
              data-testid="input-cron-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              disabled={saving}
              placeholder="任务的用途说明"
              className="h-9 text-[13px]"
              aria-label="任务描述"
            />
          </div>

          {/* 调度器 */}
          <div className="mt-5 rounded-xl border border-white/[0.08] bg-white/[0.02] p-3.5">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
                <Clock className="size-3.5 text-amber-300" />
                调度器
              </div>
              <div className="flex items-center rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] p-0.5" role="group" aria-label="调度输入模式">
                <button
                  type="button"
                  data-testid="cron-mode-cron"
                  aria-pressed={mode === "cron"}
                  disabled={saving}
                  onClick={() => setMode("cron")}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-[11px] transition-all",
                    mode === "cron" ? "bg-amber-400/15 text-amber-200 ring-1 ring-amber-400/35" : "text-slate-400 hover:text-slate-200",
                  )}
                >
                  Cron 表达式
                </button>
                <button
                  type="button"
                  data-testid="cron-mode-oncalendar"
                  aria-pressed={mode === "oncalendar"}
                  disabled={saving}
                  onClick={() => setMode("oncalendar")}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-[11px] transition-all",
                    mode === "oncalendar" ? "bg-cyan-400/15 text-cyan-200 ring-1 ring-cyan-400/35" : "text-slate-400 hover:text-slate-200",
                  )}
                >
                  高级 · OnCalendar
                </button>
              </div>
            </div>

            {mode === "cron" ? (
              <>
                <div className="mb-2 flex flex-wrap gap-1.5" data-testid="cron-presets">
                  {SCHEDULE_PRESETS.map((p) => {
                    const active = activePreset === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        data-testid={`btn-cron-preset-${p.id}`}
                        disabled={saving}
                        onClick={() => applyPreset(p.id)}
                        className={cn(
                          "rounded-full border px-2.5 py-1 text-[11px] font-medium transition-all",
                          active
                            ? "border-amber-400/50 bg-amber-400/15 text-amber-200"
                            : "border-[rgba(148,178,255,0.16)] bg-white/[0.03] text-slate-300 hover:border-amber-400/35 hover:text-amber-200",
                        )}
                      >
                        {p.label}
                      </button>
                    );
                  })}
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="cron-expr" className="text-xs font-medium text-slate-300">
                    Cron 表达式（5 段：分 时 日 月 周）
                  </label>
                  <Input
                    id="cron-expr"
                    data-testid="input-cron-expr"
                    value={cronExpr}
                    onChange={(e) => {
                      setCronExpr(e.target.value);
                      const matched = SCHEDULE_PRESETS.find((p) => p.cron && p.cron === e.target.value.trim().replace(/\s+/g, " "));
                      setActivePreset(matched ? matched.id : "custom");
                      setSaveError(null);
                      setSaveDetails(null);
                    }}
                    disabled={saving}
                    placeholder="*/5 * * * *"
                    className="mono h-10 text-sm tracking-wide"
                    aria-label="Cron 表达式"
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <div className="flex min-h-[20px] flex-wrap items-center gap-x-2 gap-y-1 text-[11px]" data-testid="cron-preview">
                    {previewError ? (
                      <span className="inline-flex items-center gap-1 text-rose-300">
                        <AlertTriangle className="size-3 shrink-0" />
                        {previewError}
                      </span>
                    ) : (
                      <>
                        <span className="inline-flex items-center gap-1 font-medium text-amber-200">
                          <Clock className="size-3" />
                          {previewText || "（暂无可读摘要，将按原始表达式保存）"}
                        </span>
                        {previewOnCalendar ? (
                          <span className="mono rounded bg-cyan-400/10 px-1.5 py-0.5 text-[10.5px] text-cyan-200/90 ring-1 ring-inset ring-cyan-400/20" data-testid="cron-preview-oncalendar">
                            {previewOnCalendar}
                          </span>
                        ) : null}
                      </>
                    )}
                  </div>
                </div>
              </>
            ) : (
              <div className="space-y-1.5">
                <label htmlFor="cron-oncalendar" className="text-xs font-medium text-slate-300">
                  systemd OnCalendar 表达式
                </label>
                <Input
                  id="cron-oncalendar"
                  data-testid="input-cron-oncalendar"
                  value={onCalendar}
                  onChange={(e) => {
                    setOnCalendar(e.target.value);
                    setSaveError(null);
                    setSaveDetails(null);
                  }}
                  disabled={saving}
                  placeholder="例如 Mon..Fri 09:00 或 *-*-* 03:30:00 或 daily"
                  className="mono h-10 text-sm"
                  aria-label="systemd OnCalendar 表达式"
                  spellCheck={false}
                  autoComplete="off"
                />
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]" data-testid="cron-oncalendar-preview">
                  {calPreview ? (
                    <span className="inline-flex items-center gap-1 font-medium text-cyan-200">
                      <Clock className="size-3" />
                      {calPreview}
                    </span>
                  ) : (
                    <span className="text-slate-500">保存时将在目标主机使用 systemd-analyze calendar 校验并返回下次触发时间</span>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* 命令 */}
          <div className="mt-4 space-y-1.5">
            <div className="flex items-center justify-between">
              <label htmlFor="cron-command" className="flex items-center gap-1.5 text-xs font-medium text-slate-300">
                <Terminal className="size-3.5 text-cyan-300" />
                执行命令
              </label>
              <span className="text-[10.5px] text-slate-500">以 /bin/sh -c 执行，支持 && ; 管道等 shell 语法（单行）</span>
            </div>
            <Textarea
              id="cron-command"
              data-testid="input-cron-command"
              value={command}
              onChange={(e) => {
                setCommand(e.target.value);
                setSaveError(null);
                setSaveDetails(null);
              }}
              disabled={saving}
              rows={3}
              placeholder="例如：/usr/local/bin/backup.sh --all >> /var/log/backup.log 2>&1"
              className="mono min-h-[84px] text-[12.5px] leading-relaxed"
              aria-label="执行命令"
              spellCheck={false}
            />
          </div>

          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="cron-user" className="flex items-center gap-1.5 text-xs font-medium text-slate-300">
                <User className="size-3.5 text-slate-400" />
                运行用户
              </label>
              <Input
                id="cron-user"
                data-testid="input-cron-user"
                value={user}
                onChange={(e) => setUser(e.target.value)}
                disabled={saving}
                placeholder="root / ubuntu / 其他系统用户"
                className="mono h-9 text-[12.5px]"
                aria-label="运行用户"
                list="cron-user-suggestions"
                autoComplete="off"
              />
              <datalist id="cron-user-suggestions">
                <option value="root" />
                <option value="ubuntu" />
              </datalist>
              <div className="flex gap-1.5">
                {["root", "ubuntu"].map((u) => (
                  <button
                    key={u}
                    type="button"
                    disabled={saving}
                    data-testid={`btn-cron-user-${u}`}
                    onClick={() => setUser(u)}
                    className={cn(
                      "mono rounded-md border px-2 py-0.5 text-[10.5px] transition-all",
                      user === u
                        ? "border-amber-400/40 bg-amber-400/10 text-amber-200"
                        : "border-[rgba(148,178,255,0.14)] text-slate-400 hover:text-slate-200",
                    )}
                  >
                    {u}
                  </button>
                ))}
              </div>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="cron-timeout" className="text-xs font-medium text-slate-300">
                超时秒数
              </label>
              <Input
                id="cron-timeout"
                data-testid="input-cron-timeout"
                type="number"
                min={1}
                max={86400}
                value={timeoutSec}
                onChange={(e) => setTimeoutSec(e.target.value)}
                disabled={saving}
                placeholder="300"
                className="mono h-9 text-[12.5px]"
                aria-label="超时秒数"
              />
              <div className="text-[10.5px] text-slate-500">TimeoutStartSec，默认 300 秒</div>
            </div>
          </div>

          {/* 启用开关 */}
          <div className="mt-4 flex items-center justify-between gap-3 rounded-xl border border-white/[0.08] bg-white/[0.02] px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="text-xs font-medium text-slate-200">{editing ? "启用此任务" : "创建后立即启用"}</div>
              <div className="text-[11px] text-slate-500">
                {enabled ? "systemctl enable --now nebula-cron-<name>.timer（按调度自动运行）" : "仅写入 unit 文件并 daemon-reload，不启用也不启动 timer"}
              </div>
            </div>
            <Switch
              data-testid="switch-cron-form-enabled"
              checked={enabled}
              onCheckedChange={setEnabled}
              disabled={saving}
              aria-label="启用任务"
            />
          </div>

          {/* 错误 */}
          {saveError ? (
            <div ref={errorRef} className="mt-4 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3.5 py-2.5 text-[11.5px] text-rose-200" role="alert" data-testid="cron-form-error">
              <div className="flex items-center gap-1.5 font-medium">
                <AlertTriangle className="size-3.5 shrink-0" />
                {saveError}
              </div>
              {saveDetails ? (
                <pre className="mono scrollbar-thin mt-1.5 max-h-[120px] overflow-auto whitespace-pre-wrap rounded-lg bg-black/30 px-2.5 py-2 text-[10.5px] text-rose-100/85" data-testid="cron-form-error-details">
                  {saveDetails}
                </pre>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* 底部 */}
        <div className="flex shrink-0 flex-col-reverse gap-2 border-t border-white/[0.07] px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <div className="hidden min-w-0 text-[11px] text-slate-500 sm:block">
            {previewText ? (
              <span className="inline-flex items-center gap-1.5">
                <span className="size-1.5 rounded-full bg-amber-400" />
                {previewText}
                {previewOnCalendar ? <span className="mono text-cyan-300/80">· {previewOnCalendar}</span> : null}
              </span>
            ) : (
              "保存时在目标主机执行 systemd-analyze calendar 校验"
            )}
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => onOpenChange(false)} data-testid="btn-cron-cancel">
              取消
            </Button>
            <Button type="button" variant="default" size="sm" disabled={saving} onClick={() => void handleSave()} data-testid="btn-cron-save">
              {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
              {saving ? "保存中…" : "保存"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
