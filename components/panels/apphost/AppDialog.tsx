"use client";

import * as React from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Eye,
  EyeOff,
  Loader2,
  Plus,
  RotateCcw,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  apphostApi,
  DIALOG_RUNTIMES,
  errMsg,
  runtimeAvailable,
  runtimeMeta,
  runtimeVersionText,
  type AppApiError,
  type AppDetail,
  type AppInfo,
  type AppRuntime,
  type CreateAppResponse,
  type EnvRow,
  type Runtimes,
  type UpdateAppResponse,
} from "./types";

export interface AppDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  hostName?: string;
  /** 编辑模式传入；新建为 null */
  app: AppInfo | null;
  runtimes: Runtimes | null;
  onSaved: (app: AppInfo, mode: "create" | "edit") => void;
  onNotify: (msg: string, type?: "info" | "success" | "error") => void;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,30}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface FormState {
  name: string;
  displayName: string;
  runtime: AppRuntime;
  cwd: string;
  cwdTouched: boolean;
  createDir: boolean;
  startCommand: string;
  port: string;
  user: "ubuntu" | "root";
  memoryLimitMb: string;
  autoRestart: boolean;
  processManager: "systemd" | "pm2";
  envRows: EnvRow[];
}

function initialForm(): FormState {
  return {
    name: "",
    displayName: "",
    runtime: "node",
    cwd: "",
    cwdTouched: false,
    createDir: true,
    startCommand: "",
    port: "",
    user: "ubuntu",
    memoryLimitMb: "",
    autoRestart: true,
    processManager: "systemd",
    envRows: [{ key: "", value: "" }],
  };
}

function envToRows(env: Record<string, string> | undefined): EnvRow[] {
  const entries = Object.entries(env || {}).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return [{ key: "", value: "" }];
  return entries.map(([key, value]) => ({ key, value }));
}

export function AppDialog({
  open,
  onOpenChange,
  hostId,
  hostName,
  app,
  runtimes,
  onSaved,
  onNotify,
}: AppDialogProps) {
  const editing = Boolean(app);
  const [form, setForm] = React.useState<FormState>(initialForm);
  const [loading, setLoading] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [details, setDetails] = React.useState<string>("");
  const [rolledBack, setRolledBack] = React.useState(false);
  const [showEnv, setShowEnv] = React.useState<Record<number, boolean>>({});
  const [nameEdited, setNameEdited] = React.useState(false);
  const loadedKeyRef = React.useRef("");

  const patch = React.useCallback((p: Partial<FormState>) => {
    setForm((prev) => ({ ...prev, ...p }));
  }, []);

  /* 打开时初始化 / 编辑时加载详情 */
  React.useEffect(() => {
    if (!open) {
      loadedKeyRef.current = "";
      return;
    }
    const key = editing && app ? `${hostId}:${app.name}` : `__new__:${hostId}`;
    if (loadedKeyRef.current === key) return;
    loadedKeyRef.current = key;
    setError(null);
    setDetails("");
    setRolledBack(false);
    setLoadError(null);
    setShowEnv({});
    setNameEdited(false);

    if (editing && app) {
      const m = runtimeMeta(app.runtime);
      setForm({
        name: app.name,
        displayName: app.displayName || app.name,
        runtime: (m.key || "custom") as AppRuntime,
        cwd: app.cwd || "",
        cwdTouched: true,
        createDir: false,
        startCommand: app.startCommand || "",
        port: app.port ? String(app.port) : "",
        user: app.user === "root" ? "root" : "ubuntu",
        memoryLimitMb: app.memoryLimitMb ? String(app.memoryLimitMb) : "",
        autoRestart: app.autoRestart !== false,
        processManager: app.processManager === "pm2" ? "pm2" : "systemd",
        envRows: envToRows(app.env),
      });
      setLoading(true);
      let alive = true;
      apphostApi<AppDetail>(`/apps/detail?hostId=${encodeURIComponent(hostId)}&name=${encodeURIComponent(app.name)}`)
        .then((res) => {
          if (!alive) return;
          setForm((prev) => ({
            ...prev,
            displayName: res.displayName || prev.displayName,
            startCommand: res.startCommand || prev.startCommand,
            port: res.port ? String(res.port) : prev.port,
            user: res.user === "root" ? "root" : "ubuntu",
            memoryLimitMb: res.memoryLimitMb ? String(res.memoryLimitMb) : "",
            autoRestart: res.autoRestart !== false,
            cwd: res.cwd || prev.cwd,
            envRows: envToRows(res.env && Object.keys(res.env).length > 0 ? res.env : prev.envRows.reduce((acc, r) => (r.key ? { ...acc, [r.key]: r.value } : acc), {})),
          }));
        })
        .catch((err) => {
          if (!alive) return;
          setLoadError(errMsg(err));
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
      return () => {
        alive = false;
      };
    }
    const defaults = initialForm();
    if (runtimes && !runtimeAvailable("node", runtimes)) {
      const first = DIALOG_RUNTIMES.find((rt) => runtimeAvailable(rt, runtimes));
      if (first) defaults.runtime = first;
    }
    setForm(defaults);
    setLoading(false);
    return undefined;
  }, [open, editing, app, hostId, runtimes]);

  /* 名称变化时自动推导工作目录（新建模式且用户未手动修改） */
  const handleNameChange = (value: string) => {
    setNameEdited(true);
    setForm((prev) => {
      const next = { ...prev, name: value };
      if (!editing && !prev.cwdTouched) {
        next.cwd = SLUG_RE.test(value.trim()) ? `/opt/nebula-apps/${value.trim()}` : "";
      }
      return next;
    });
  };

  const handleRuntimeChange = (rt: AppRuntime) => {
    if (editing) return;
    setForm((prev) => {
      const next = { ...prev, runtime: rt };
      if (rt !== "node") next.processManager = "systemd";
      return next;
    });
    setError(null);
  };

  const updateEnvRow = (idx: number, patchRow: Partial<EnvRow>) => {
    setForm((prev) => {
      const rows = prev.envRows.map((r, i) => (i === idx ? { ...r, ...patchRow } : r));
      return { ...prev, envRows: rows };
    });
  };

  const addEnvRow = () => {
    setForm((prev) => ({ ...prev, envRows: [...prev.envRows, { key: "", value: "" }] }));
  };

  const removeEnvRow = (idx: number) => {
    setForm((prev) => {
      const rows = prev.envRows.filter((_, i) => i !== idx);
      return { ...prev, envRows: rows.length > 0 ? rows : [{ key: "", value: "" }] };
    });
    setShowEnv((prev) => {
      const next: Record<number, boolean> = {};
      Object.entries(prev).forEach(([k, v]) => {
        const i = Number(k);
        if (i < idx) next[i] = v;
        else if (i > idx) next[i - 1] = v;
      });
      return next;
    });
  };

  const pm2Installed = Boolean(runtimes?.pm2?.installed);

  const validateAndBuildEnv = (): { ok: true; env: Record<string, string> } | { ok: false; message: string } => {
    const env: Record<string, string> = {};
    for (let i = 0; i < form.envRows.length; i += 1) {
      const row = form.envRows[i];
      const k = row.key.trim();
      const v = row.value;
      if (!k && !v) continue;
      if (!k) return { ok: false, message: `第 ${i + 1} 行环境变量缺少变量名` };
      if (!ENV_KEY_RE.test(k)) {
        return { ok: false, message: `第 ${i + 1} 行环境变量名不合法：${k}（仅支持字母、数字、下划线，且不能以数字开头）` };
      }
      if (/[\r\n\0]/.test(v)) return { ok: false, message: `环境变量 ${k} 的值不能包含换行符` };
      if (k in env) return { ok: false, message: `环境变量重复：${k}` };
      env[k] = v;
    }
    return { ok: true, env };
  };

  const handleSave = async () => {
    if (saving || loading) return;
    setError(null);
    setDetails("");
    setRolledBack(false);

    const name = form.name.trim();
    if (!editing) {
      if (!name) {
        setError("请输入应用名称");
        return;
      }
      if (!SLUG_RE.test(name)) {
        setError("应用名称不合法：仅支持小写字母、数字和连字符，须以字母或数字开头，长度 2–31 个字符");
        return;
      }
    }
    const runtime = form.runtime;
    if (!editing && !runtimeAvailable(runtime, runtimes)) {
      setError(`目标主机未安装 ${runtimeMeta(runtime).label} 运行时，请先安装或选择其它运行时`);
      return;
    }
    const cwd = form.cwd.trim();
    if (!cwd) {
      setError("请输入工作目录（绝对路径，如 /opt/nebula-apps/" + (name || "my-app") + "）");
      return;
    }
    if (!cwd.startsWith("/") || cwd.includes("..") || /[\s'"`$;|&<>\\]/.test(cwd)) {
      setError("工作目录必须是不含空白与特殊字符的绝对路径，且不能包含 ..");
      return;
    }
    const startCommand = form.startCommand.trim();
    if (!startCommand) {
      setError("请输入启动命令（如 " + runtimeMeta(runtime).placeholder + "）");
      return;
    }
    if (/[\r\n\0]/.test(form.startCommand)) {
      setError("启动命令不能包含换行符");
      return;
    }
    let port = 0;
    if (form.port.trim() !== "") {
      if (!/^\d+$/.test(form.port.trim())) {
        setError("端口必须为 1–65535 的整数");
        return;
      }
      port = Number(form.port.trim());
      if (port < 1 || port > 65535) {
        setError("端口必须在 1–65535 之间");
        return;
      }
    }
    let memoryLimitMb = 0;
    if (form.memoryLimitMb.trim() !== "") {
      if (!/^\d+$/.test(form.memoryLimitMb.trim())) {
        setError("内存限制必须为整数（MB），留空表示不限制");
        return;
      }
      memoryLimitMb = Number(form.memoryLimitMb.trim());
      if (memoryLimitMb !== 0 && (memoryLimitMb < 8 || memoryLimitMb > 1048576)) {
        setError("内存限制必须在 8–1048576 MB 之间（留空表示不限制）");
        return;
      }
    }
    if (!editing && runtime === "node" && form.processManager === "pm2" && !pm2Installed) {
      setError("目标主机未安装 pm2，请选择 systemd 进程管理或先安装 pm2");
      return;
    }
    const envRes = validateAndBuildEnv();
    if (!envRes.ok) {
      setError(envRes.message);
      return;
    }

    setSaving(true);
    try {
      if (editing && app) {
        const payload = {
          hostId,
          name: app.name,
          displayName: form.displayName.trim() || app.name,
          startCommand,
          port,
          env: envRes.env,
          user: form.user,
          memoryLimitMb,
          cwd,
          autoRestart: form.autoRestart,
        };
        const res = await apphostApi<UpdateAppResponse>("/apps/update", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        onNotify(`应用「${app.name}」已更新`, "success");
        onSaved(res.app, "edit");
      } else {
        const payload = {
          hostId,
          name,
          displayName: form.displayName.trim() || name,
          runtime,
          cwd,
          createDir: form.createDir,
          startCommand,
          port,
          env: envRes.env,
          user: form.user,
          memoryLimitMb,
          autoRestart: form.autoRestart,
          processManager: runtime === "node" ? form.processManager : "systemd",
          start: true,
          enable: true,
        };
        const res = await apphostApi<CreateAppResponse>("/apps/create", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        onNotify(`应用「${name}」已创建并启动`, "success");
        onSaved(res.app, "create");
      }
    } catch (err) {
      const e = err as AppApiError;
      setError(errMsg(err));
      const det = e.details || e.output || "";
      setDetails(det);
      setRolledBack(Boolean(e.rolledBack));
      onNotify(`${editing ? "更新" : "创建"}应用失败：${errMsg(err)}`, "error");
    } finally {
      setSaving(false);
    }
  };

  const rm = runtimeMeta(form.runtime);
  const dialogTitle = editing ? `编辑应用 · ${app?.name || ""}` : "新建应用";
  const dialogDesc = editing
    ? `修改应用「${app?.name}」的配置；保存后会自动备份旧 unit / env 并重启（失败自动回滚）`
    : `在 ${hostName || "目标主机"} 上创建 systemd 托管应用，填写名称、运行时与启动命令即可`;

  return (
    <Dialog open={open} onOpenChange={(v) => !saving && onOpenChange(v)}>
      <DialogPanel data-testid="app-dialog" className="max-w-2xl">
        <DialogHeader className="border-b border-white/[0.07] px-5 py-4 sm:px-6">
          <div className="flex items-center gap-2.5">
            <span
              className={cn(
                "flex size-8 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br text-cyan-200 ring-1 ring-inset ring-cyan-400/30",
                rm.gradient,
              )}
            >
              <span className={cn("size-2.5 rounded-full", rm.dotClass)} />
            </span>
            <div className="min-w-0">
              <DialogTitle className="text-base">{dialogTitle}</DialogTitle>
              <DialogDescription className="mt-1 text-xs">{dialogDesc}</DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <DialogBody className="space-y-4 px-5 py-4 sm:px-6">
          {loadError ? (
            <div className="flex items-start gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200" data-testid="app-dialog-load-error">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <span className="break-all">加载应用详情失败：{loadError}</span>
            </div>
          ) : null}

          {editing && loading ? (
            <div className="flex items-center justify-center gap-2 py-6 text-xs text-slate-400">
              <Loader2 className="size-4 animate-spin text-cyan-300" />
              正在加载应用详情…
            </div>
          ) : (
            <>
              {/* 名称 + 显示名 */}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="app-name">
                    应用名称 <span className="text-rose-300">*</span>
                  </Label>
                  <Input
                    id="app-name"
                    data-testid="input-app-name"
                    value={form.name}
                    onChange={(e) => handleNameChange(e.target.value)}
                    readOnly={editing}
                    disabled={saving || editing}
                    placeholder="my-node-app"
                    className={cn("mono", editing && "cursor-not-allowed opacity-70")}
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <p className="text-[10.5px] leading-relaxed text-slate-500">
                    {editing ? "systemd unit：nebula-app-" + form.name + ".service（名称创建后不可修改）" : "小写字母/数字/连字符，2–31 字符；对应 unit nebula-app-<名称>.service"}
                  </p>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="app-display-name">显示名称</Label>
                  <Input
                    id="app-display-name"
                    data-testid="input-app-display-name"
                    value={form.displayName}
                    onChange={(e) => patch({ displayName: e.target.value })}
                    disabled={saving}
                    placeholder={form.name || "我的应用"}
                    autoComplete="off"
                  />
                  <p className="text-[10.5px] leading-relaxed text-slate-500">展示在卡片与 unit Description 中，留空默认使用应用名称</p>
                </div>
              </div>

              {/* 运行时选择卡片 */}
              <div className="space-y-1.5">
                <Label>
                  运行时 <span className="text-rose-300">*</span>
                </Label>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="选择运行时">
                  {DIALOG_RUNTIMES.map((rt) => {
                    const m = runtimeMeta(rt);
                    const available = runtimeAvailable(rt, runtimes);
                    const selected = form.runtime === rt;
                    const locked = editing && !selected;
                    const disabled = saving || locked || (!editing && !available);
                    const ver = runtimeVersionText(rt, runtimes);
                    return (
                      <button
                        key={rt}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        data-testid={`runtime-card-${rt}`}
                        data-selected={selected ? "true" : "false"}
                        data-available={available ? "true" : "false"}
                        disabled={disabled}
                        onClick={() => handleRuntimeChange(rt)}
                        className={cn(
                          "group relative flex items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-all",
                          selected
                            ? "border-cyan-400/60 bg-gradient-to-br from-cyan-400/15 to-violet-400/10 shadow-[0_0_20px_-10px_rgba(34,211,238,0.8)]"
                            : available
                              ? "border-white/[0.09] bg-[#0b1224]/60 hover:border-white/[0.22] hover:bg-white/[0.04]"
                              : "border-white/[0.05] bg-[#0b1224]/30 opacity-55",
                          disabled && "cursor-not-allowed",
                        )}
                      >
                        <span className={cn("flex size-7 shrink-0 items-center justify-center rounded-lg bg-white/[0.05]", selected && "bg-white/[0.1]")}>
                          <span className={cn("size-2.5 rounded-full", m.dotClass, !available && "opacity-40")} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className={cn("block truncate text-xs font-semibold", selected ? "text-slate-50" : "text-slate-200")}>{m.label}</span>
                          <span className={cn("mono block truncate text-[10px]", available ? "text-slate-400" : "text-amber-300/80")}>
                            {available ? ver.replace(/^Python\s+/, "Python ") : "未安装"}
                          </span>
                        </span>
                        {selected ? <Check className="size-3.5 shrink-0 text-cyan-300" /> : null}
                      </button>
                    );
                  })}
                </div>
                <p className="text-[10.5px] leading-relaxed text-slate-500">{rm.hint}</p>
              </div>

              {/* 工作目录 */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="app-cwd">
                    工作目录 <span className="text-rose-300">*</span>
                  </Label>
                  {!editing ? (
                    <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-400">
                      <Switch
                        data-testid="switch-app-create-dir"
                        checked={form.createDir}
                        onCheckedChange={(v) => patch({ createDir: v })}
                        disabled={saving}
                        aria-label="自动创建目录"
                      />
                      自动创建目录
                    </label>
                  ) : null}
                </div>
                <Input
                  id="app-cwd"
                  data-testid="input-app-cwd"
                  value={form.cwd}
                  onChange={(e) => patch({ cwd: e.target.value, cwdTouched: true })}
                  disabled={saving}
                  placeholder="/opt/nebula-apps/my-app"
                  className="mono text-xs"
                  autoComplete="off"
                  spellCheck={false}
                />
                <p className="text-[10.5px] leading-relaxed text-slate-500">
                  绝对路径（不含空格与 ..）；修改工作目录时需确保目录已存在。应用目录位于 /opt/nebula-apps/ 下时删除应用可选择一并删除目录。
                </p>
              </div>

              {/* 启动命令 */}
              <div className="space-y-1.5">
                <Label htmlFor="app-start-command">
                  启动命令 <span className="text-rose-300">*</span>
                </Label>
                <Textarea
                  id="app-start-command"
                  data-testid="input-app-start-command"
                  value={form.startCommand}
                  onChange={(e) => patch({ startCommand: e.target.value })}
                  disabled={saving}
                  placeholder={rm.placeholder}
                  className="mono min-h-[64px] resize-y text-xs leading-relaxed"
                  rows={2}
                  autoComplete="off"
                  spellCheck={false}
                />
                <p className="text-[10.5px] leading-relaxed text-slate-500">
                  由 <span className="mono text-slate-400">/bin/sh -c &apos;exec &lt;启动命令&gt;&apos;</span> 执行（单引号自动安全转义）；禁止换行。示例：
                  <span className="mono text-slate-400"> node server.js</span>、
                  <span className="mono text-slate-400"> java -jar app.jar</span>、
                  <span className="mono text-slate-400"> ./app</span>、
                  <span className="mono text-slate-400"> python3 app.py</span>
                </p>
              </div>

              {/* 端口 / 用户 / 内存限制 */}
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor="app-port">监听端口（可选）</Label>
                  <Input
                    id="app-port"
                    data-testid="input-app-port"
                    value={form.port}
                    onChange={(e) => patch({ port: e.target.value.replace(/[^\d]/g, "") })}
                    disabled={saving}
                    placeholder="3000"
                    inputMode="numeric"
                    className="mono text-xs"
                    autoComplete="off"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="app-user">运行用户</Label>
                  <div className="relative">
                    <select
                      id="app-user"
                      data-testid="select-app-user"
                      value={form.user}
                      onChange={(e) => patch({ user: e.target.value === "root" ? "root" : "ubuntu" })}
                      disabled={saving}
                      className="h-9 w-full appearance-none rounded-lg border border-[rgba(148,178,255,0.16)] bg-[#070c1a]/85 px-3 pr-8 text-sm text-slate-100 outline-none transition-all hover:border-[rgba(148,178,255,0.28)] focus-visible:border-cyan-400/65 focus-visible:ring-[3px] focus-visible:ring-cyan-400/15 disabled:opacity-50"
                    >
                      <option value="ubuntu">ubuntu</option>
                      <option value="root">root</option>
                    </select>
                    <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-400" />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="app-memory">内存限制（MB，可选）</Label>
                  <Input
                    id="app-memory"
                    data-testid="input-app-memory-limit"
                    value={form.memoryLimitMb}
                    onChange={(e) => patch({ memoryLimitMb: e.target.value.replace(/[^\d]/g, "") })}
                    disabled={saving}
                    placeholder="不限制"
                    inputMode="numeric"
                    className="mono text-xs"
                    autoComplete="off"
                  />
                </div>
              </div>

              {/* 自动重启 + 进程管理 */}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.07] bg-[#0b1224]/50 px-3 py-2.5">
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-slate-200">自动重启</div>
                    <div className="mt-0.5 text-[10.5px] text-slate-500">进程崩溃后自动拉起（Restart=always）</div>
                  </div>
                  <Switch
                    data-testid="switch-app-auto-restart"
                    checked={form.autoRestart}
                    onCheckedChange={(v) => patch({ autoRestart: v })}
                    disabled={saving}
                    aria-label="自动重启"
                  />
                </div>
                {form.runtime === "node" ? (
                  <div className="rounded-xl border border-white/[0.07] bg-[#0b1224]/50 px-3 py-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-slate-200">进程管理器</div>
                        <div className="mt-0.5 text-[10.5px] text-slate-500">
                          {editing
                            ? "编辑时不可切换进程管理器"
                            : pm2Installed
                              ? "systemd 推荐；pm2 由目标主机 pm2 守护"
                              : "目标主机未安装 pm2，仅可使用 systemd"}
                        </div>
                      </div>
                      <div className="relative w-[104px] shrink-0">
                        <select
                          data-testid="select-app-process-manager"
                          value={form.processManager}
                          onChange={(e) => patch({ processManager: e.target.value === "pm2" ? "pm2" : "systemd" })}
                          disabled={saving || editing}
                          className="h-8 w-full appearance-none rounded-lg border border-[rgba(148,178,255,0.16)] bg-[#070c1a]/85 px-2.5 pr-7 text-xs text-slate-100 outline-none transition-all hover:border-[rgba(148,178,255,0.28)] focus-visible:border-cyan-400/65 disabled:opacity-50"
                        >
                          <option value="systemd">systemd</option>
                          <option value="pm2" disabled={!pm2Installed && form.processManager !== "pm2"}>
                            pm2{!pm2Installed ? "（未安装）" : ""}
                          </option>
                        </select>
                        <ChevronDown className="pointer-events-none absolute right-2 top-1/2 size-3 -translate-y-1/2 text-slate-400" />
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center rounded-xl border border-white/[0.07] bg-[#0b1224]/50 px-3 py-2.5 text-[11px] text-slate-500">
                    非 Node 运行时由 systemd 直接托管
                  </div>
                )}
              </div>

              {/* 环境变量编辑器 */}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <Label>环境变量</Label>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-7 gap-1 px-2 text-[11px]"
                    data-testid="btn-app-env-add"
                    onClick={addEnvRow}
                    disabled={saving}
                  >
                    <Plus className="size-3" />
                    添加变量
                  </Button>
                </div>
                <div className="space-y-1.5 rounded-xl border border-white/[0.07] bg-[#080e1e]/60 p-2">
                  {form.envRows.map((row, idx) => {
                    const visible = Boolean(showEnv[idx]);
                    return (
                      <div key={idx} className="flex items-center gap-1.5" data-testid={`app-env-row-${idx}`}>
                        <Input
                          data-testid={`input-app-env-key-${idx}`}
                          value={row.key}
                          onChange={(e) => updateEnvRow(idx, { key: e.target.value })}
                          disabled={saving}
                          placeholder="KEY"
                          aria-label={`环境变量名 ${idx + 1}`}
                          className="mono h-8 w-[38%] text-xs sm:w-[34%]"
                          autoComplete="off"
                          spellCheck={false}
                        />
                        <div className="relative min-w-0 flex-1">
                          <Input
                            data-testid={`input-app-env-val-${idx}`}
                            type={visible ? "text" : "password"}
                            value={row.value}
                            onChange={(e) => updateEnvRow(idx, { value: e.target.value })}
                            disabled={saving}
                            placeholder="value"
                            aria-label={`环境变量值 ${idx + 1}`}
                            className="mono h-8 pr-8 text-xs"
                            autoComplete="off"
                            spellCheck={false}
                          />
                          <button
                            type="button"
                            data-testid={`btn-app-env-toggle-${idx}`}
                            aria-label={visible ? "隐藏值" : "显示值"}
                            title={visible ? "隐藏值" : "显示值"}
                            onClick={() => setShowEnv((prev) => ({ ...prev, [idx]: !prev[idx] }))}
                            className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-slate-400 transition-colors hover:bg-white/[0.08] hover:text-slate-200"
                          >
                            {visible ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                          </button>
                        </div>
                        <button
                          type="button"
                          data-testid={`btn-app-env-remove-${idx}`}
                          aria-label="删除环境变量"
                          title="删除该行"
                          onClick={() => removeEnvRow(idx)}
                          disabled={saving}
                          className="flex size-8 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-40"
                        >
                          <X className="size-3.5" />
                        </button>
                      </div>
                    );
                  })}
                  <p className="px-1 pt-0.5 text-[10px] leading-relaxed text-slate-500">
                    写入 <span className="mono">/etc/nebula-apps/{form.name || "<名称>"}.env</span>（0600）；键名仅允许字母/数字/下划线。键与值均留空的行会被忽略。
                  </p>
                </div>
              </div>
            </>
          )}

          {/* 错误面板 */}
          {error ? (
            <div
              className="space-y-2 rounded-xl border border-rose-400/35 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-100"
              role="alert"
              data-testid="app-dialog-error"
            >
              <div className="flex items-start gap-2">
                <ShieldAlert className="mt-0.5 size-4 shrink-0 text-rose-300" />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="font-medium text-rose-100">{error}</div>
                  {rolledBack ? (
                    <div className="inline-flex items-center gap-1 rounded-md border border-amber-400/30 bg-amber-400/10 px-1.5 py-0.5 text-[10.5px] text-amber-200" data-testid="app-dialog-rolled-back">
                      <RotateCcw className="size-3" />
                      已自动回滚，旧配置未受影响
                    </div>
                  ) : null}
                </div>
              </div>
              {details ? (
                <details className="group" data-testid="app-dialog-error-details" open={rolledBack}>
                  <summary className="cursor-pointer select-none text-[11px] font-medium text-rose-200/90 hover:text-rose-100">
                    查看日志详情
                  </summary>
                  <pre className="scrollbar-thin mono mt-2 max-h-[180px] overflow-auto whitespace-pre-wrap break-all rounded-lg border border-rose-400/20 bg-[#12060b]/85 p-2.5 text-[10.5px] leading-relaxed text-rose-100/90">
                    {details}
                  </pre>
                </details>
              ) : null}
            </div>
          ) : null}
        </DialogBody>

        <DialogFooter className="border-t border-white/[0.07] px-5 py-3.5 sm:px-6">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="btn-app-cancel"
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="btn-app-save"
            onClick={() => void handleSave()}
            disabled={saving || loading || Boolean(loadError)}
            className="min-w-[112px]"
          >
            {saving ? (
              <>
                <Loader2 className="size-3.5 animate-spin" />
                {editing ? "保存中…" : "创建中…"}
              </>
            ) : editing ? (
              <>
                <Check className="size-3.5" />
                保存修改
              </>
            ) : (
              <>
                <Check className="size-3.5" />
                创建并启动
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  );
}

export default AppDialog;
