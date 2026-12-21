"use client";

import * as React from "react";
import {
  Activity,
  ArrowRight,
  Cable,
  Check,
  ChevronsUpDown,
  CircleAlert,
  Copy,
  Globe,
  Lock,
  Network,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Server,
  Shuffle,
  Square,
  Timer,
  Trash2,
  Waypoints,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api, errorMessage } from "@/lib/api";
import type { HostPublic } from "@/lib/types";
import { cn, copyToClipboard, formatBytes, formatDuration } from "@/lib/utils";

export type ForwardType = "local" | "remote" | "dynamic";
export type ForwardRuntimeStatus = "stopped" | "starting" | "running" | "error";

export interface ForwardRule {
  id: string;
  name: string;
  type: ForwardType;
  hostId: string;
  hostName: string;
  listenHost: string;
  listenPort: number;
  targetHost?: string;
  targetPort?: number;
  autoStart: boolean;
  enabled: boolean;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ForwardStatus {
  id: string;
  running: boolean;
  status: ForwardRuntimeStatus;
  error?: string;
  lastError?: string;
  startedAt?: string;
  connectionCount: number;
  bytesIn: number;
  bytesOut: number;
  sshConnected: boolean;
}

export type ForwardRuleWithStatus = ForwardRule & ForwardStatus;

export interface ForwardsPanelProps {
  /** 可选：外部传入的主机列表；不传则自行请求 /api/hosts */
  hosts?: HostPublic[];
  /** 可选：通知回调；不传则使用 sonner toast */
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

const POLL_MS = 2000;

const TYPE_META: Record<
  ForwardType,
  {
    label: string;
    short: string;
    flag: string;
    desc: string;
    icon: React.ComponentType<{ className?: string }>;
    badge: "default" | "violet" | "success";
    accent: string;
    tile: string;
  }
> = {
  local: {
    label: "本地转发",
    short: "本地 -L",
    flag: "-L",
    desc: "在本机监听端口，经 SSH 主机转发到远端目标地址",
    icon: ArrowRight,
    badge: "default",
    accent: "text-cyan-300",
    tile: "border-cyan-400/25 bg-cyan-400/10 text-cyan-300",
  },
  remote: {
    label: "远程转发",
    short: "远程 -R",
    flag: "-R",
    desc: "在 SSH 主机上监听端口，把流量转发回本机或可达目标",
    icon: Globe,
    badge: "violet",
    accent: "text-violet-300",
    tile: "border-violet-400/25 bg-violet-400/10 text-violet-300",
  },
  dynamic: {
    label: "动态 SOCKS5",
    short: "动态 -D",
    flag: "-D",
    desc: "在本机提供 SOCKS5 代理，所有连接经 SSH 主机动态转发",
    icon: Shuffle,
    badge: "success",
    accent: "text-emerald-300",
    tile: "border-emerald-400/25 bg-emerald-400/10 text-emerald-300",
  },
};

interface FormState {
  name: string;
  type: ForwardType;
  hostId: string;
  listenHost: string;
  listenPort: string;
  targetHost: string;
  targetPort: string;
  autoStart: boolean;
  notes: string;
}

const EMPTY_FORM: FormState = {
  name: "",
  type: "local",
  hostId: "",
  listenHost: "127.0.0.1",
  listenPort: "",
  targetHost: "127.0.0.1",
  targetPort: "",
  autoStart: false,
  notes: "",
};

function parsePortStrict(raw: string): number | null {
  const s = raw.trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

function localEndpoint(rule: Pick<ForwardRule, "type" | "listenHost" | "listenPort">): string {
  return `${rule.listenHost}:${rule.listenPort}`;
}

function socksEndpoint(rule: Pick<ForwardRule, "type" | "listenHost" | "listenPort">): string {
  return `socks5://${rule.listenHost}:${rule.listenPort}`;
}

function useNotify(onNotify?: ForwardsPanelProps["onNotify"]) {
  return React.useCallback(
    (msg: string, type: "info" | "success" | "error" = "info") => {
      if (onNotify) onNotify(msg, type);
      else if (type === "success") toast.success(msg);
      else if (type === "error") toast.error(msg);
      else toast.info(msg);
    },
    [onNotify],
  );
}

/* ------------------------------ 状态点 ------------------------------ */

function StatusIndicator({ status }: { status: ForwardRuntimeStatus }) {
  if (status === "running") {
    return (
      <span className="relative inline-flex size-2.5 shrink-0" aria-hidden="true">
        <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-50" />
        <span className="relative inline-flex size-2.5 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]" />
      </span>
    );
  }
  if (status === "starting") {
    return (
      <span
        className="inline-block size-2.5 shrink-0 animate-pulse rounded-full bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.8)]"
        aria-hidden="true"
      />
    );
  }
  if (status === "error") {
    return (
      <span className="inline-block size-2.5 shrink-0 rounded-full bg-rose-400 shadow-[0_0_8px_rgba(251,113,133,0.85)]" aria-hidden="true" />
    );
  }
  return <span className="inline-block size-2.5 shrink-0 rounded-full bg-slate-500" aria-hidden="true" />;
}

function statusLabel(status: ForwardRuntimeStatus): string {
  if (status === "running") return "运行中";
  if (status === "starting") return "启动中";
  if (status === "error") return "错误";
  return "已停止";
}

/* ------------------------------ 主机选择 Combobox ------------------------------ */

interface HostComboboxProps {
  hosts: HostPublic[];
  value: string;
  onChange: (hostId: string) => void;
  disabled?: boolean;
}

function HostCombobox({ hosts, value, onChange, disabled }: HostComboboxProps) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const selected = hosts.find((h) => h.id === value) || null;

  React.useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  React.useEffect(() => {
    if (open) {
      setQuery("");
      const t = window.setTimeout(() => inputRef.current?.focus(), 20);
      return () => window.clearTimeout(t);
    }
  }, [open]);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return hosts;
    return hosts.filter((h) => {
      const hay = `${h.name} ${h.username}@${h.host}:${h.port} ${h.group}`.toLowerCase();
      return q.split(/\s+/).every((part) => hay.includes(part));
    });
  }, [hosts, query]);

  const groups = React.useMemo(() => {
    const map = new Map<string, HostPublic[]>();
    for (const h of filtered) {
      const g = h.group || "未分组";
      const arr = map.get(g);
      if (arr) arr.push(h);
      else map.set(g, [h]);
    }
    return Array.from(map.entries());
  }, [filtered]);

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        disabled={disabled}
        data-testid="select-forward-host"
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "flex h-9 w-full items-center justify-between gap-2 rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 py-1.5 text-left text-sm text-slate-100 shadow-sm transition-all duration-200 hover:border-[rgba(148,178,255,0.28)] focus:border-cyan-400/65 focus:outline-none focus-visible:ring-[3px] focus-visible:ring-cyan-400/15 disabled:cursor-not-allowed disabled:opacity-50",
          open && "border-cyan-400/65 ring-[3px] ring-cyan-400/15",
        )}
      >
        {selected ? (
          <span className="flex min-w-0 items-center gap-2">
            <span
              className={cn(
                "status-dot",
                selected.lastStatus === "online" ? "status-online" : selected.lastStatus === "offline" ? "status-offline" : "status-unknown",
              )}
              data-static="true"
            />
            <span className="truncate font-medium text-slate-100">{selected.name}</span>
            <span className="mono truncate text-xs text-slate-400">
              {selected.username}@{selected.host}:{selected.port}
            </span>
          </span>
        ) : (
          <span className="truncate text-slate-500">选择一台 SSH 主机…</span>
        )}
        <ChevronsUpDown className="size-4 shrink-0 text-slate-400" />
      </button>

      {open ? (
        <div className="glass-strong absolute left-0 right-0 top-full z-[70] mt-1.5 overflow-hidden rounded-xl shadow-2xl animate-fade-in">
          <div className="flex items-center gap-2 border-b border-[rgba(148,178,255,0.1)] px-3 py-2">
            <Search className="size-3.5 shrink-0 text-slate-400" />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索主机名称 / 地址 / 分组…"
              data-testid="forward-host-search"
              className="h-7 w-full bg-transparent text-sm text-slate-100 outline-none placeholder:text-slate-500"
            />
          </div>
          <div className="scrollbar-thin max-h-60 overflow-y-auto p-1" role="listbox">
            {groups.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs text-slate-500">
                {hosts.length === 0 ? "尚未添加任何 SSH 主机" : "没有匹配的主机"}
              </div>
            ) : (
              groups.map(([group, list]) => (
                <div key={group} className="mb-1">
                  <div className="px-2.5 pb-1 pt-1.5 text-[10px] font-medium uppercase tracking-[0.12em] text-slate-500">{group}</div>
                  {list.map((h) => {
                    const active = h.id === value;
                    return (
                      <button
                        key={h.id}
                        type="button"
                        role="option"
                        aria-selected={active}
                        data-testid={`forward-host-option-${h.id}`}
                        onClick={() => {
                          onChange(h.id);
                          setOpen(false);
                        }}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors",
                          active ? "bg-cyan-400/10 text-cyan-100" : "text-slate-200 hover:bg-[rgba(148,178,255,0.08)]",
                        )}
                      >
                        <span
                          className={cn(
                            "status-dot",
                            h.lastStatus === "online" ? "status-online" : h.lastStatus === "offline" ? "status-offline" : "status-unknown",
                          )}
                          data-static="true"
                        />
                        <span className="min-w-0 flex-1 truncate">
                          <span className="font-medium">{h.name}</span>
                          <span className="mono ml-2 text-xs text-slate-400">
                            {h.username}@{h.host}:{h.port}
                          </span>
                        </span>
                        {active ? <Check className="size-3.5 shrink-0 text-cyan-300" /> : null}
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------ 规则表单对话框 ------------------------------ */

interface RuleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing: ForwardRule | null;
  hosts: HostPublic[];
  existingRules: ForwardRule[];
  onSaved: (rule: ForwardRule, created: boolean) => void;
}

function RuleDialog({ open, onOpenChange, editing, hosts, existingRules, onSaved }: RuleDialogProps) {
  const [form, setForm] = React.useState<FormState>(EMPTY_FORM);
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [formError, setFormError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [suggestHint, setSuggestHint] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setErrors({});
    setFormError(null);
    setSuggestHint(null);
    if (editing) {
      setForm({
        name: editing.name,
        type: editing.type,
        hostId: editing.hostId,
        listenHost: editing.listenHost || "127.0.0.1",
        listenPort: String(editing.listenPort),
        targetHost: editing.targetHost || "127.0.0.1",
        targetPort: editing.targetPort ? String(editing.targetPort) : "",
        autoStart: Boolean(editing.autoStart),
        notes: editing.notes || "",
      });
    } else {
      const defaultHost = hosts.find((h) => h.lastStatus === "online") || hosts[0];
      setForm({ ...EMPTY_FORM, hostId: defaultHost?.id || "" });
    }
  }, [open, editing, hosts]);

  const update = React.useCallback(<K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setErrors((prev) => {
      if (!prev[key as string]) return prev;
      const next = { ...prev };
      delete next[key as string];
      return next;
    });
    setFormError(null);
  }, []);

  const selectType = (type: ForwardType) => {
    update("type", type);
    if (type === "remote" && form.listenHost === "127.0.0.1") {
      // 保持 127.0.0.1 为默认（安全）；用户可自行改为 0.0.0.0
    }
    if (type === "remote" && form.targetHost !== "127.0.0.1" && form.targetHost === "") {
      update("targetHost", "127.0.0.1");
    }
  };

  const suggestPort = () => {
    const used = new Set(existingRules.filter((r) => r.id !== editing?.id).map((r) => r.listenPort));
    const preferred = form.type === "dynamic" ? [1080, 1081, 1082] : form.type === "remote" ? [9000, 9001, 9002] : [8080, 8081, 8082];
    let port = preferred.find((p) => !used.has(p));
    if (!port) {
      for (let p = 18080; p <= 18500; p++) {
        if (!used.has(p)) {
          port = p;
          break;
        }
      }
    }
    if (port) {
      update("listenPort", String(port));
      setSuggestHint(`已建议端口 ${port}（当前未被其他规则使用）`);
    }
  };

  const validate = (): Record<string, string> => {
    const e: Record<string, string> = {};
    if (!form.name.trim()) e.name = "请填写规则名称";
    else if (form.name.trim().length > 60) e.name = "规则名称不能超过 60 个字符";
    if (!form.hostId) e.hostId = "请选择 SSH 主机";
    else if (!hosts.some((h) => h.id === form.hostId)) e.hostId = "所选主机不存在，请重新选择";
    const lh = form.listenHost.trim();
    if (!lh) e.listenHost = "请填写监听地址";
    else if (/\s/.test(lh) || !/^[0-9a-zA-Z.\-:\[\]_]+$/.test(lh)) e.listenHost = "监听地址格式无效（例如 127.0.0.1）";
    const lp = parsePortStrict(form.listenPort);
    if (form.listenPort.trim() === "") e.listenPort = "请填写监听端口";
    else if (lp === null) e.listenPort = "端口必须是 1-65535 之间的整数";
    if (form.type !== "dynamic") {
      if (!form.targetHost.trim()) e.targetHost = "请填写目标地址";
      else if (/\s/.test(form.targetHost.trim())) e.targetHost = "目标地址不能包含空格";
      const tp = parsePortStrict(form.targetPort);
      if (form.targetPort.trim() === "") e.targetPort = "请填写目标端口";
      else if (tp === null) e.targetPort = "端口必须是 1-65535 之间的整数";
    }
    // 本地端口冲突提示（同协议本地监听规则、且为启用状态）
    if (lp !== null && form.type !== "remote") {
      const conflict = existingRules.find((r) => {
        if (r.id === editing?.id) return false;
        if (r.type === "remote") return false;
        if (r.listenPort !== lp) return false;
        const norm = (v: string) => (["0.0.0.0", "::", "localhost"].includes(v.toLowerCase()) ? "*" : v.toLowerCase());
        const a = norm(lh);
        const b = norm(r.listenHost);
        return a === b || a === "*" || b === "*";
      });
      if (conflict) {
        e.listenPort = `端口 ${lp} 已被规则「${conflict.name}」使用，请更换端口`;
      }
    }
    return e;
  };

  const submit = async () => {
    if (saving) return;
    const e = validate();
    setErrors(e);
    if (Object.keys(e).length > 0) {
      setFormError("请修正表单中标红的字段后再保存");
      return;
    }
    setFormError(null);
    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        name: form.name.trim(),
        type: form.type,
        hostId: form.hostId,
        listenHost: form.listenHost.trim(),
        listenPort: Number(form.listenPort.trim()),
        autoStart: form.autoStart,
        notes: form.notes.trim(),
      };
      if (form.type !== "dynamic") {
        payload.targetHost = form.targetHost.trim();
        payload.targetPort = Number(form.targetPort.trim());
      }
      if (editing) {
        const res = await api<{ rule: ForwardRule }>(`/api/forward/rules/${encodeURIComponent(editing.id)}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        onSaved(res.rule, false);
      } else {
        const res = await api<{ rule: ForwardRule }>("/api/forward/rules", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        onSaved(res.rule, true);
      }
    } catch (err) {
      const msg = errorMessage(err);
      setFormError(msg);
      toast.error(editing ? "保存规则失败" : "创建规则失败", { description: msg });
    } finally {
      setSaving(false);
    }
  };

  const isDynamic = form.type === "dynamic";

  return (
    <Dialog open={open} onOpenChange={(next) => (!saving ? onOpenChange(next) : undefined)}>
      <DialogPanel className="max-w-xl" data-testid="forward-dialog">
        <div className="flex shrink-0 items-center gap-3 border-b border-[rgba(148,178,255,0.1)] px-5 py-2.5">
          <div className="icon-tile size-9 shrink-0 rounded-xl text-cyan-300">
            <Waypoints className="size-4" />
          </div>
          <DialogHeader className="min-w-0 flex-1">
            <div className="mb-0.5 flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.16em] text-cyan-300/80">
              {editing ? "Edit Tunnel" : "New Tunnel"}
            </div>
            <DialogTitle className="truncate text-base">{editing ? `编辑转发规则「${editing.name}」` : "新建端口转发规则"}</DialogTitle>
            <DialogDescription className="truncate text-xs">
              通过已保存的 SSH 主机建立安全隧道：本地转发 -L、远程转发 -R 或动态 SOCKS5 代理 -D。
              {editing ? " 修改运行中的规则会自动停止并按新配置重启。" : ""}
            </DialogDescription>
          </DialogHeader>
        </div>

        <DialogBody className="space-y-2 px-5 py-2.5">
          {/* 名称 */}
          <div className="space-y-1">
            <Label htmlFor="forward-name">规则名称</Label>
            <Input
              id="forward-name"
              data-testid="input-forward-name"
              value={form.name}
              onChange={(e) => update("name", e.target.value)}
              placeholder="例如：内网 Web 调试 / 本地 SOCKS 代理"
              maxLength={60}
              aria-invalid={Boolean(errors.name)}
              className={cn(errors.name && "border-rose-400/60 focus-visible:border-rose-400")}
            />
            {errors.name ? <p className="text-[11px] text-rose-300">{errors.name}</p> : null}
          </div>

          {/* 类型 */}
          <div className="space-y-1">
            <Label>转发类型</Label>
            <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="转发类型">
              {(Object.keys(TYPE_META) as ForwardType[]).map((t) => {
                const meta = TYPE_META[t];
                const active = form.type === t;
                const Icon = meta.icon;
                return (
                  <button
                    key={t}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-testid={`select-forward-type-${t}`}
                    onClick={() => selectType(t)}
                    title={meta.desc}
                    className={cn(
                      "group relative flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-all duration-200",
                      active
                        ? "border-cyan-400/55 bg-cyan-400/[0.08] shadow-[0_0_20px_-10px_rgba(34,211,238,0.8)]"
                        : "border-[rgba(148,178,255,0.14)] bg-[rgba(7,12,26,0.5)] hover:border-[rgba(148,178,255,0.3)] hover:bg-[rgba(148,178,255,0.05)]",
                    )}
                  >
                    <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-md border", meta.tile)}>
                      <Icon className="size-3.5" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium text-slate-100">{meta.label}</span>
                      <span className="mono block text-[10px] text-slate-500">{meta.flag} · {meta.short}</span>
                    </span>
                    {active ? <Check className="size-3.5 shrink-0 text-cyan-300" /> : null}
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] leading-snug text-slate-500">{TYPE_META[form.type].desc}。</p>
          </div>

          {/* SSH 主机 */}
          <div className="space-y-1">
            <Label>SSH 主机</Label>
            <HostCombobox
              hosts={hosts}
              value={form.hostId}
              onChange={(id) => update("hostId", id)}
              disabled={saving}
            />
            {hosts.length === 0 ? (
              <p className="text-[11px] text-amber-300/90">尚未添加 SSH 主机，请先在左侧栏添加主机后再创建转发规则。</p>
            ) : null}
            {errors.hostId ? <p className="text-[11px] text-rose-300">{errors.hostId}</p> : null}
          </div>

          {/* 监听地址 + 端口 */}
          <div className="grid gap-3 sm:grid-cols-[1fr_150px]">
            <div className="space-y-1">
              <Label htmlFor="forward-listen-host">监听地址</Label>
              <Input
                id="forward-listen-host"
                data-testid="input-forward-listen-host"
                value={form.listenHost}
                onChange={(e) => update("listenHost", e.target.value)}
                placeholder="127.0.0.1"
                className={cn("mono", errors.listenHost && "border-rose-400/60")}
              />
              <p
                className="truncate text-[11px] text-slate-500"
                title={
                  form.type === "remote"
                    ? "远程转发在 SSH 主机上监听该地址；127.0.0.1 仅远端本机可访问，0.0.0.0 对外暴露需 sshd 开启 GatewayPorts。"
                    : "建议使用 127.0.0.1 仅本机可访问；0.0.0.0 会暴露给局域网。"
                }
              >
                {form.type === "remote" ? "127.0.0.1 仅远端本机可访问；0.0.0.0 需 sshd 开启 GatewayPorts。" : "建议 127.0.0.1 仅本机可访问；0.0.0.0 会暴露给局域网。"}
              </p>
              {errors.listenHost ? <p className="text-[11px] text-rose-300">{errors.listenHost}</p> : null}
            </div>
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="forward-listen-port">
                  {form.type === "remote" ? "远端监听端口" : "监听端口"}
                </Label>
                <button
                  type="button"
                  data-testid="btn-forward-suggest-port"
                  onClick={suggestPort}
                  className="text-[11px] font-medium text-cyan-300 transition-colors hover:text-cyan-200"
                >
                  建议端口
                </button>
              </div>
              <Input
                id="forward-listen-port"
                data-testid="input-forward-host-port"
                type="number"
                inputMode="numeric"
                min={1}
                max={65535}
                value={form.listenPort}
                onChange={(e) => {
                  update("listenPort", e.target.value);
                  setSuggestHint(null);
                }}
                placeholder={form.type === "dynamic" ? "1080" : form.type === "remote" ? "9000" : "8080"}
                className={cn("mono", errors.listenPort && "border-rose-400/60")}
              />
              {errors.listenPort ? (
                <p className="text-[11px] text-rose-300">{errors.listenPort}</p>
              ) : suggestHint ? (
                <p className="text-[11px] text-cyan-300/90">{suggestHint}</p>
              ) : null}
            </div>
          </div>

          {/* 目标地址 + 端口（local / remote） */}
          {!isDynamic ? (
            <div className="grid gap-3 sm:grid-cols-[1fr_150px]">
              <div className="space-y-1">
                <Label htmlFor="forward-target-host">目标地址</Label>
                <Input
                  id="forward-target-host"
                  data-testid="input-forward-target-host"
                  value={form.targetHost}
                  onChange={(e) => update("targetHost", e.target.value)}
                  placeholder="127.0.0.1"
                  className={cn("mono", errors.targetHost && "border-rose-400/60")}
                />
                <p
                  className="truncate text-[11px] text-slate-500"
                  title={
                    form.type === "remote"
                      ? "SSH 主机收到连接后转发到的地址；127.0.0.1 表示控制台所在的本机。"
                      : "SSH 主机侧可达的目标地址（相对 SSH 主机而言，127.0.0.1 即 SSH 主机本机）。"
                  }
                >
                  {form.type === "remote" ? "SSH 主机收到连接后转发到的地址；127.0.0.1 为本机。" : "相对 SSH 主机而言，127.0.0.1 即 SSH 主机本机。"}
                </p>
                {errors.targetHost ? <p className="text-[11px] text-rose-300">{errors.targetHost}</p> : null}
              </div>
              <div className="space-y-1">
                <Label htmlFor="forward-target-port">目标端口</Label>
                <Input
                  id="forward-target-port"
                  data-testid="input-forward-target-port"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={65535}
                  value={form.targetPort}
                  onChange={(e) => update("targetPort", e.target.value)}
                  placeholder={form.type === "remote" ? "3000" : "80"}
                  className={cn("mono", errors.targetPort && "border-rose-400/60")}
                />
                {errors.targetPort ? <p className="text-[11px] text-rose-300">{errors.targetPort}</p> : null}
              </div>
            </div>
          ) : (
            <div className="flex items-start gap-2 rounded-lg border border-emerald-400/20 bg-emerald-400/[0.06] px-3 py-2 text-xs leading-relaxed text-emerald-100/90">
              <Shuffle className="mt-0.5 size-3.5 shrink-0 text-emerald-300" />
              <span>
                动态转发会在 <span className="mono">{form.listenHost || "127.0.0.1"}:{form.listenPort || "1080"}</span>{" "}
                启动无认证的 SOCKS5 代理，目标地址由客户端在连接时指定（仅支持 CONNECT）。请勿暴露到不可信网络。
              </span>
            </div>
          )}

          {/* 自动启动 + 备注 */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
            <div className="space-y-1">
              <Label htmlFor="forward-notes">备注（可选）</Label>
              <Textarea
                id="forward-notes"
                data-testid="input-forward-notes"
                value={form.notes}
                onChange={(e) => update("notes", e.target.value)}
                placeholder="用途说明、访问方式（如 socks5h://127.0.0.1:1080）…"
                maxLength={300}
                rows={2}
                className="min-h-[44px] resize-none"
              />
            </div>
            <div className="flex items-center justify-between gap-3 rounded-lg border border-[rgba(148,178,255,0.1)] bg-[rgba(7,12,26,0.45)] px-3 py-2 sm:min-w-[170px]">
              <div className="min-w-0">
                <Label htmlFor="forward-autostart" className="cursor-pointer text-xs font-medium text-slate-200">
                  自动启动
                </Label>
                <p className="mt-0.5 text-[11px] text-slate-500">服务启动后自动建立隧道</p>
              </div>
              <Switch
                id="forward-autostart"
                data-testid="switch-forward-autostart"
                checked={form.autoStart}
                onCheckedChange={(v) => update("autoStart", v)}
                aria-label="自动启动"
              />
            </div>
          </div>

          {formError ? (
            <div
              data-testid="forward-form-error"
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
            >
              <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
              <span>{formError}</span>
            </div>
          ) : null}
        </DialogBody>

        <DialogFooter className="mt-0 shrink-0 border-t border-[rgba(148,178,255,0.1)] bg-[#070c1a]/60 px-5 py-2.5 backdrop-blur">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving} data-testid="btn-cancel-forward">
            取消
          </Button>
          <Button onClick={() => void submit()} disabled={saving || hosts.length === 0} data-testid="btn-save-forward">
            {saving ? <Spinner className="size-4 text-cyan-900" /> : editing ? <Check className="size-4" /> : <Plus className="size-4" />}
            {saving ? "保存中…" : editing ? "保存更改" : "创建规则"}
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  );
}

/* ------------------------------ 删除确认对话框 ------------------------------ */

interface DeleteDialogProps {
  rule: ForwardRule | null;
  loading: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

function DeleteRuleDialog({ rule, loading, onCancel, onConfirm }: DeleteDialogProps) {
  return (
    <Dialog open={Boolean(rule)} onOpenChange={(open) => (!open && !loading ? onCancel() : undefined)}>
      <DialogContent className="max-w-md" data-testid="forward-delete-dialog">
        <DialogHeader>
          <div className="mb-2 flex items-center gap-3">
            <div className="flex size-10 items-center justify-center rounded-xl border border-rose-400/30 bg-rose-500/15 text-rose-300">
              <Trash2 className="size-5" />
            </div>
            <DialogTitle>删除转发规则</DialogTitle>
          </div>
          <DialogDescription className="leading-relaxed">
            确定要删除规则 <span className="font-semibold text-slate-100">「{rule?.name}」</span> 吗？
            正在运行的隧道会立即停止并断开所有连接，此操作不可撤销。
          </DialogDescription>
        </DialogHeader>
        {rule ? (
          <div className="rounded-lg border border-[rgba(148,178,255,0.12)] bg-[rgba(7,12,26,0.55)] px-3 py-2 text-xs text-slate-300">
            <div className="flex items-center gap-2">
              <Badge variant={TYPE_META[rule.type].badge}>{TYPE_META[rule.type].label}</Badge>
              <span className="mono truncate text-slate-400">
                {rule.type === "dynamic"
                  ? `${localEndpoint(rule)} (SOCKS5) ⇄ ${rule.hostName}`
                  : `${localEndpoint(rule)} ⇄ ${rule.hostName} ⇄ ${rule.targetHost}:${rule.targetPort}`}
              </span>
            </div>
          </div>
        ) : null}
        <DialogFooter className="mt-2">
          <Button variant="outline" onClick={onCancel} disabled={loading} data-testid="btn-cancel-delete-forward">
            取消
          </Button>
          <Button variant="destructive" onClick={onConfirm} disabled={loading} data-testid="btn-confirm-delete-forward">
            {loading ? <Spinner className="size-4 text-white" /> : <Trash2 className="size-4" />}
            {loading ? "删除中…" : "删除规则"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------ 规则卡片 ------------------------------ */

interface RuleCardProps {
  rule: ForwardRuleWithStatus;
  now: number;
  busy: "start" | "stop" | "restart" | "delete" | null;
  onStart: () => void;
  onStop: () => void;
  onRestart: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onCopy: () => void;
  onRetry: () => void;
}

function RuleCard({ rule, now, busy, onStart, onStop, onRestart, onEdit, onDelete, onCopy, onRetry }: RuleCardProps) {
  const meta = TYPE_META[rule.type];
  const Icon = meta.icon;
  const status: ForwardRuntimeStatus = rule.status || "stopped";
  const running = status === "running";
  const starting = status === "starting";
  const errText = rule.error || rule.lastError || "";
  const error = status === "error";
  const [showError, setShowError] = React.useState(false);

  React.useEffect(() => {
    if (!error) setShowError(false);
  }, [error]);

  const startedMs = rule.startedAt ? new Date(rule.startedAt).getTime() : 0;
  const uptimeSec = running && startedMs > 0 ? Math.max(0, Math.floor((now - startedMs) / 1000)) : 0;

  const listenText = `${rule.listenHost}:${rule.listenPort}`;
  const copyValue = rule.type === "dynamic" ? socksEndpoint(rule) : listenText;
  const copyLabel = rule.type === "dynamic" ? "SOCKS5 地址" : rule.type === "remote" ? "远端监听地址" : "本地地址";

  return (
    <div
      data-testid={`forward-row-${rule.id}`}
      data-status={status}
      className={cn(
        "group relative overflow-hidden rounded-xl border bg-[#0b1122]/80 transition-all duration-200",
        error
          ? "border-rose-400/30 shadow-[0_0_28px_-18px_rgba(244,63,94,0.8)]"
          : running
            ? "border-emerald-400/25 hover:border-emerald-400/40"
            : "border-[rgba(148,178,255,0.1)] hover:border-[rgba(148,178,255,0.22)]",
      )}
    >
      {/* 顶部细霓虹线（运行中） */}
      {running ? (
        <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-emerald-400/70 to-transparent" />
      ) : null}
      {error ? (
        <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-rose-400/70 to-transparent" />
      ) : null}

      <div className="flex flex-col gap-4 p-4 sm:p-5">
        {/* 头部：图标 + 名称 + 徽标 + 状态 */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <div className={cn("flex size-10 shrink-0 items-center justify-center rounded-xl border", meta.tile)}>
              <Icon className="size-[18px]" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="truncate text-[15px] font-semibold tracking-tight text-slate-50" data-testid={`forward-name-${rule.id}`}>
                  {rule.name}
                </h3>
                <Badge variant={meta.badge} data-testid={`forward-type-${rule.id}`}>
                  <Icon />
                  {meta.label}
                  <span className="mono opacity-70">{meta.flag}</span>
                </Badge>
                {rule.autoStart ? (
                  <Badge variant="outline" data-testid={`forward-autostart-badge-${rule.id}`}>
                    <RotateCw />
                    自动启动
                  </Badge>
                ) : null}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-400">
                <Server className="size-3" />
                <span className="truncate">{rule.hostName}</span>
                <span className="text-slate-600">·</span>
                <span className="text-slate-500">更新于 {new Date(rule.updatedAt).toLocaleString("zh-CN", { hour12: false })}</span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  data-testid={`forward-status-${rule.id}`}
                  data-status={status}
                  className={cn(
                    "inline-flex items-center gap-2 rounded-full border px-2.5 py-1 text-[11px] font-medium",
                    running
                      ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-300"
                      : starting
                        ? "border-amber-400/30 bg-amber-400/10 text-amber-300"
                        : error
                          ? "border-rose-400/30 bg-rose-400/10 text-rose-300"
                          : "border-[rgba(148,178,255,0.14)] bg-white/[0.03] text-slate-400",
                  )}
                >
                  <StatusIndicator status={status} />
                  {statusLabel(status)}
                </span>
              </TooltipTrigger>
              <TooltipContent>
                {running
                  ? `运行中${rule.sshConnected ? " · SSH 已连接" : ""}`
                  : starting
                    ? "正在建立 SSH 连接并监听端口…"
                    : error
                      ? errText || "启动失败"
                      : "已停止，点击启动按钮建立隧道"}
              </TooltipContent>
            </Tooltip>
          </div>
        </div>

        {/* 转发链路可视化 */}
        <div
          data-testid={`forward-chain-${rule.id}`}
          className="flex flex-wrap items-center gap-1.5 rounded-lg border border-[rgba(148,178,255,0.08)] bg-[rgba(5,9,20,0.65)] px-3 py-2.5 text-xs"
        >
          {rule.type === "dynamic" ? (
            <>
              <span className="inline-flex items-center gap-1.5 rounded-md border border-emerald-400/20 bg-emerald-400/[0.07] px-2 py-1 font-medium text-emerald-200">
                <Lock className="size-3" />
                <span className="mono">{listenText}</span>
                <span className="rounded bg-emerald-400/15 px-1 py-px text-[10px]">SOCKS5</span>
              </span>
              <span className="mx-1 inline-flex items-center gap-1 text-slate-500" aria-label="经 SSH 隧道">
                <span className="h-px w-4 bg-gradient-to-r from-emerald-400/40 to-violet-400/40 sm:w-6" />
                <Network className="size-3.5 text-cyan-300/80" />
                <span className="h-px w-4 bg-gradient-to-r from-violet-400/40 to-emerald-400/40 sm:w-6" />
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-md border border-[rgba(148,178,255,0.14)] bg-white/[0.03] px-2 py-1 text-slate-200">
                <Server className="size-3 text-cyan-300" />
                <span className="font-medium">{rule.hostName}</span>
              </span>
              <span className="ml-1 text-slate-500">→ 目标由客户端动态指定</span>
            </>
          ) : rule.type === "remote" ? (
            <>
              <span className="inline-flex items-center gap-1.5 rounded-md border border-violet-400/20 bg-violet-400/[0.07] px-2 py-1 font-medium text-violet-200">
                <Globe className="size-3" />
                <span className="mono">远端 {listenText}</span>
              </span>
              <ArrowRight className="size-3.5 shrink-0 text-slate-500" />
              <span className="inline-flex items-center gap-1.5 rounded-md border border-[rgba(148,178,255,0.14)] bg-white/[0.03] px-2 py-1 text-slate-200">
                <Server className="size-3 text-cyan-300" />
                <span className="font-medium">{rule.hostName}</span>
              </span>
              <ArrowRight className="size-3.5 shrink-0 text-slate-500" />
              <span className="inline-flex items-center gap-1.5 rounded-md border border-[rgba(148,178,255,0.14)] bg-white/[0.03] px-2 py-1 font-medium text-slate-200">
                <Cable className="size-3 text-violet-300" />
                <span className="mono">
                  {rule.targetHost}:{rule.targetPort}
                </span>
              </span>
            </>
          ) : (
            <>
              <span className="inline-flex items-center gap-1.5 rounded-md border border-cyan-400/20 bg-cyan-400/[0.07] px-2 py-1 font-medium text-cyan-200">
                <Lock className="size-3" />
                <span className="mono">{listenText}</span>
              </span>
              <span className="mx-1 inline-flex items-center gap-1 text-slate-500" aria-label="经 SSH 隧道">
                <span className="h-px w-4 bg-gradient-to-r from-cyan-400/40 to-violet-400/40 sm:w-6" />
                <Network className="size-3.5 text-cyan-300/80" />
                <span className="h-px w-4 bg-gradient-to-r from-violet-400/40 to-cyan-400/40 sm:w-6" />
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-md border border-[rgba(148,178,255,0.14)] bg-white/[0.03] px-2 py-1 text-slate-200">
                <Server className="size-3 text-cyan-300" />
                <span className="font-medium">{rule.hostName}</span>
              </span>
              <span className="mx-1 inline-flex items-center gap-1 text-slate-500" aria-label="经 SSH 隧道">
                <span className="h-px w-4 bg-gradient-to-r from-cyan-400/40 to-violet-400/40 sm:w-6" />
                <Network className="size-3.5 text-cyan-300/80" />
                <span className="h-px w-4 bg-gradient-to-r from-violet-400/40 to-cyan-400/40 sm:w-6" />
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-md border border-[rgba(148,178,255,0.14)] bg-white/[0.03] px-2 py-1 font-medium text-slate-200">
                <Cable className="size-3 text-cyan-300" />
                <span className="mono">
                  {rule.targetHost}:{rule.targetPort}
                </span>
              </span>
            </>
          )}
        </div>

        {/* 指标行 */}
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid={`forward-metrics-${rule.id}`}>
          <div className="rounded-lg border border-[rgba(148,178,255,0.08)] bg-white/[0.025] px-3 py-2">
            <div className="flex items-center gap-1.5 text-[10.5px] font-medium uppercase tracking-wider text-slate-500">
              <Activity className="size-3" />
              连接数
            </div>
            <div className="mono mt-1 text-sm font-semibold text-slate-100 tabular-nums" data-testid={`forward-connections-${rule.id}`}>
              {rule.connectionCount ?? 0}
            </div>
          </div>
          <div className="rounded-lg border border-[rgba(148,178,255,0.08)] bg-white/[0.025] px-3 py-2">
            <div className="flex items-center gap-1.5 text-[10.5px] font-medium uppercase tracking-wider text-slate-500">
              <ArrowRight className="size-3" />
              入站流量
            </div>
            <div className="mono mt-1 text-sm font-semibold text-cyan-200 tabular-nums" data-testid={`forward-bytes-in-${rule.id}`}>
              {formatBytes(rule.bytesIn || 0)}
            </div>
          </div>
          <div className="rounded-lg border border-[rgba(148,178,255,0.08)] bg-white/[0.025] px-3 py-2">
            <div className="flex items-center gap-1.5 text-[10.5px] font-medium uppercase tracking-wider text-slate-500">
              <ArrowRight className="size-3 rotate-180" />
              出站流量
            </div>
            <div className="mono mt-1 text-sm font-semibold text-violet-200 tabular-nums" data-testid={`forward-bytes-out-${rule.id}`}>
              {formatBytes(rule.bytesOut || 0)}
            </div>
          </div>
          <div className="rounded-lg border border-[rgba(148,178,255,0.08)] bg-white/[0.025] px-3 py-2">
            <div className="flex items-center gap-1.5 text-[10.5px] font-medium uppercase tracking-wider text-slate-500">
              <Timer className="size-3" />
              运行时长
            </div>
            <div className="mono mt-1 text-sm font-semibold text-slate-100 tabular-nums" data-testid={`forward-uptime-${rule.id}`}>
              {running ? formatDuration(uptimeSec) : starting ? "…" : "--:--"}
            </div>
          </div>
        </div>

        {rule.notes ? (
          <p className="line-clamp-2 text-xs leading-relaxed text-slate-400" title={rule.notes}>
            {rule.notes}
          </p>
        ) : null}

        {/* 错误区域 */}
        {error && errText ? (
          <div
            data-testid={`forward-error-${rule.id}`}
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-rose-400/25 bg-rose-500/[0.08] px-3 py-2.5 text-xs text-rose-200"
          >
            <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-rose-300" />
            <div className="min-w-0 flex-1">
              <p className={cn("break-words leading-relaxed", !showError && "line-clamp-2")}>{errText}</p>
              {errText.length > 60 ? (
                <button
                  type="button"
                  onClick={() => setShowError((v) => !v)}
                  className="mt-1 text-[11px] font-medium text-rose-300 underline-offset-2 hover:underline"
                >
                  {showError ? "收起" : "展开详情"}
                </button>
              ) : null}
            </div>
            <button
              type="button"
              onClick={onRetry}
              disabled={busy !== null}
              data-testid={`btn-forward-retry-${rule.id}`}
              className="shrink-0 rounded-md border border-rose-400/30 bg-rose-400/10 px-2 py-1 text-[11px] font-medium text-rose-100 transition-colors hover:bg-rose-400/20 disabled:opacity-50"
            >
              重试
            </button>
          </div>
        ) : null}

        {/* 操作栏 */}
        <div className="flex flex-wrap items-center gap-2 border-t border-[rgba(148,178,255,0.07)] pt-3">
          {running || starting ? (
            <Button
              size="sm"
              variant="secondary"
              data-testid={`btn-forward-stop-${rule.id}`}
              onClick={onStop}
              disabled={busy !== null}
              aria-label={`停止 ${rule.name}`}
              className="gap-1.5"
            >
              {busy === "stop" ? <Spinner className="size-3.5 text-slate-300" /> : <Square className="size-3.5 fill-current" />}
              {busy === "stop" ? "停止中…" : "停止"}
            </Button>
          ) : (
            <Button
              size="sm"
              data-testid={`btn-forward-start-${rule.id}`}
              onClick={onStart}
              disabled={busy !== null || rule.enabled === false}
              aria-label={`启动 ${rule.name}`}
              className="gap-1.5"
            >
              {busy === "start" ? <Spinner className="size-3.5 text-cyan-900" /> : <Play className="size-3.5 fill-current" />}
              {busy === "start" ? "启动中…" : "启动"}
            </Button>
          )}

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="sm"
                variant="outline"
                data-testid={`btn-forward-restart-${rule.id}`}
                onClick={onRestart}
                disabled={busy !== null || rule.enabled === false}
                aria-label={`重启 ${rule.name}`}
                className="gap-1.5"
              >
                {busy === "restart" ? <Spinner className="size-3.5 text-slate-300" /> : <RotateCw className="size-3.5" />}
                重启
              </Button>
            </TooltipTrigger>
            <TooltipContent>停止后按当前配置重新建立隧道</TooltipContent>
          </Tooltip>

          <div className="ml-auto flex items-center gap-1">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  data-testid={`btn-forward-copy-${rule.id}`}
                  onClick={onCopy}
                  aria-label={`复制 ${copyLabel} ${copyValue}`}
                >
                  <Copy className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                复制{copyLabel} <span className="mono">{copyValue}</span>
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  data-testid={`btn-forward-edit-${rule.id}`}
                  onClick={onEdit}
                  disabled={busy !== null}
                  aria-label={`编辑 ${rule.name}`}
                >
                  <Pencil className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>编辑规则{editingRunningHint(running)}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  data-testid={`btn-forward-delete-${rule.id}`}
                  onClick={onDelete}
                  disabled={busy !== null}
                  aria-label={`删除 ${rule.name}`}
                  className="text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>删除规则</TooltipContent>
            </Tooltip>
          </div>
        </div>
      </div>
    </div>
  );
}

function editingRunningHint(running: boolean): string {
  return running ? "（运行中，保存后将自动重启）" : "";
}

/* ------------------------------ 主组件 ------------------------------ */

export function ForwardsPanel({ hosts: hostsProp, onNotify }: ForwardsPanelProps = {}) {
  const notify = useNotify(onNotify);
  const [rules, setRules] = React.useState<ForwardRuleWithStatus[]>([]);
  const [hosts, setHosts] = React.useState<HostPublic[]>(hostsProp || []);
  const [loading, setLoading] = React.useState(true);
  const [refreshing, setRefreshing] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<ForwardRule | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<ForwardRule | null>(null);
  const [deleting, setDeleting] = React.useState(false);
  const [busyMap, setBusyMap] = React.useState<Record<string, "start" | "stop" | "restart" | "delete" | null>>({});
  const [now, setNow] = React.useState(() => Date.now());
  const aliveRef = React.useRef(true);
  const fetchingRef = React.useRef(false);
  const lastPollErrorRef = React.useRef(0);
  const lastToastRef = React.useRef(0);

  React.useEffect(() => {
    if (hostsProp) setHosts(hostsProp);
  }, [hostsProp]);

  const loadHosts = React.useCallback(async () => {
    if (hostsProp) return;
    try {
      const res = await api<{ hosts: HostPublic[] }>("/api/hosts");
      if (!aliveRef.current) return;
      setHosts(res.hosts || []);
    } catch {
      /* 主机列表加载失败不阻断规则列表；表单内会提示 */
    }
  }, [hostsProp]);

  const loadRules = React.useCallback(async (manual = false) => {
    if (fetchingRef.current && !manual) return;
    fetchingRef.current = true;
    if (manual) setRefreshing(true);
    try {
      const res = await api<{ rules: ForwardRuleWithStatus[] }>("/api/forward/rules");
      if (!aliveRef.current) return;
      setRules(res.rules || []);
      setError(null);
    } catch (err) {
      if (!aliveRef.current) return;
      const msg = errorMessage(err);
      setError(msg);
      const ts = Date.now();
      if (manual || ts - lastToastRef.current > 15000) {
        lastToastRef.current = ts;
        toast.error("转发规则加载失败", {
          description: msg,
          action: { label: "重试", onClick: () => void loadRules(true) },
        });
      }
    } finally {
      fetchingRef.current = false;
      if (aliveRef.current) {
        setLoading(false);
        if (manual) setRefreshing(false);
      }
    }
  }, []);

  const pollStatus = React.useCallback(async () => {
    try {
      const res = await api<{ rules: ForwardRuleWithStatus[] }>("/api/forward/status");
      if (!aliveRef.current) return;
      if (Array.isArray(res.rules)) {
        setRules((prev) => {
          // 仅当规则集合未变化时原地更新运行时字段，避免覆盖刚创建/编辑的数据
          if (prev.length !== res.rules.length) return prev;
          const byId = new Map(res.rules.map((r) => [r.id, r]));
          let changed = false;
          const next = prev.map((r) => {
            const u = byId.get(r.id);
            if (!u) return r;
            const merged: ForwardRuleWithStatus = {
              ...r,
              status: u.status,
              running: u.running,
              error: u.error,
              lastError: u.lastError,
              startedAt: u.startedAt,
              connectionCount: u.connectionCount,
              bytesIn: u.bytesIn,
              bytesOut: u.bytesOut,
              sshConnected: u.sshConnected,
              hostName: u.hostName || r.hostName,
            };
            if (
              merged.status !== r.status ||
              merged.connectionCount !== r.connectionCount ||
              merged.bytesIn !== r.bytesIn ||
              merged.bytesOut !== r.bytesOut ||
              merged.error !== r.error ||
              merged.lastError !== r.lastError ||
              merged.startedAt !== r.startedAt ||
              merged.sshConnected !== r.sshConnected
            ) {
              changed = true;
            }
            return merged;
          });
          return changed ? next : prev;
        });
        setError((prev) => (prev && prev.startsWith("规则") ? null : prev));
      }
    } catch {
      const ts = Date.now();
      if (ts - lastPollErrorRef.current > 20000) {
        lastPollErrorRef.current = ts;
        // 轮询失败保持旧数据，不打扰用户
      }
    }
  }, []);

  React.useEffect(() => {
    aliveRef.current = true;
    void loadRules(false);
    void loadHosts();
    const poll = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void pollStatus();
    }, POLL_MS);
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      aliveRef.current = false;
      window.clearInterval(poll);
      window.clearInterval(tick);
    };
  }, [loadRules, loadHosts, pollStatus]);

  const setBusy = (id: string, kind: "start" | "stop" | "restart" | "delete" | null) => {
    setBusyMap((prev) => ({ ...prev, [id]: kind }));
  };

  const applyRuleUpdate = (rule: ForwardRule) => {
    setRules((prev) => {
      const idx = prev.findIndex((r) => r.id === rule.id);
      if (idx < 0) return prev;
      const next = [...prev];
      next[idx] = { ...prev[idx], ...rule };
      return next;
    });
  };

  const handleAction = async (rule: ForwardRuleWithStatus, kind: "start" | "stop" | "restart") => {
    if (busyMap[rule.id]) return;
    setBusy(rule.id, kind);
    try {
      const res = await api<{ status?: ForwardStatus; rule?: ForwardRuleWithStatus }>(
        `/api/forward/rules/${encodeURIComponent(rule.id)}/${kind}`,
        { method: "POST" },
      );
      if (res.rule) applyRuleUpdate(res.rule);
      if (kind === "start") notify(`已启动转发「${rule.name}」`, "success");
      else if (kind === "stop") notify(`已停止转发「${rule.name}」`, "info");
      else notify(`已重启转发「${rule.name}」`, "success");
      await pollStatus();
    } catch (err) {
      const msg = errorMessage(err);
      toast.error(
        kind === "start" ? "启动转发失败" : kind === "stop" ? "停止转发失败" : "重启转发失败",
        {
          description: msg,
          action: { label: "重试", onClick: () => void handleAction(rule, kind) },
        },
      );
      // 同步最新状态（错误信息会显示在卡片上）
      await loadRules(false);
    } finally {
      setBusy(rule.id, null);
    }
  };

  const handleCopy = async (rule: ForwardRule) => {
    const value = rule.type === "dynamic" ? socksEndpoint(rule) : `${rule.listenHost}:${rule.listenPort}`;
    const ok = await copyToClipboard(value);
    if (ok) {
      toast.success("已复制到剪贴板", {
        description: rule.type === "dynamic" ? `SOCKS5 代理：${value}` : value,
        action: { label: "再次复制", onClick: () => void copyToClipboard(value) },
      });
    } else {
      toast.error("复制失败", { description: `请手动复制：${value}` });
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget || deleting) return;
    const target = deleteTarget;
    setDeleting(true);
    setBusy(target.id, "delete");
    try {
      await api(`/api/forward/rules/${encodeURIComponent(target.id)}`, { method: "DELETE" });
      setRules((prev) => prev.filter((r) => r.id !== target.id));
      setDeleteTarget(null);
      notify(`已删除转发规则「${target.name}」`, "success");
    } catch (err) {
      const msg = errorMessage(err);
      toast.error("删除规则失败", {
        description: msg,
        action: { label: "重试", onClick: () => void handleDelete() },
      });
    } finally {
      setDeleting(false);
      setBusy(target.id, null);
    }
  };

  const openCreate = () => {
    setEditing(null);
    setDialogOpen(true);
  };

  const openEdit = (rule: ForwardRule) => {
    setEditing(rule);
    setDialogOpen(true);
  };

  const handleSaved = (rule: ForwardRule, created: boolean) => {
    setDialogOpen(false);
    setEditing(null);
    const withStatus = rule as ForwardRuleWithStatus;
    setRules((prev) => {
      const exists = prev.some((r) => r.id === rule.id);
      if (exists) return prev.map((r) => (r.id === rule.id ? { ...r, ...withStatus } : r));
      const base: ForwardRuleWithStatus = {
        ...withStatus,
        running: withStatus.running ?? false,
        status: withStatus.status ?? "stopped",
        connectionCount: withStatus.connectionCount ?? 0,
        bytesIn: withStatus.bytesIn ?? 0,
        bytesOut: withStatus.bytesOut ?? 0,
        sshConnected: withStatus.sshConnected ?? false,
      };
      return [base, ...prev];
    });
    notify(created ? `已创建转发规则「${rule.name}」` : `已保存转发规则「${rule.name}」`, "success");
    void loadRules(false);
  };

  const stats = React.useMemo(() => {
    let running = 0;
    let errorCount = 0;
    let connections = 0;
    let bytes = 0;
    for (const r of rules) {
      if (r.status === "running") running += 1;
      if (r.status === "error") errorCount += 1;
      connections += r.connectionCount || 0;
      bytes += (r.bytesIn || 0) + (r.bytesOut || 0);
    }
    return { total: rules.length, running, errorCount, connections, bytes };
  }, [rules]);

  return (
    <div data-testid="forward-root" className="scrollbar-thin mx-auto w-full max-w-[1400px] space-y-5 p-4 pb-10 sm:p-6">
      {/* 顶部标题 */}
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <div className="mb-1.5 flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.16em] text-slate-500">
            <Network className="size-3.5 text-cyan-300" />
            SSH Tunnel Manager
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-50 sm:text-[26px]">
            <span className="bg-gradient-to-r from-cyan-200 via-sky-200 to-violet-300 bg-clip-text text-transparent">端口转发</span>
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            本地转发 <span className="mono text-cyan-300/90">-L</span> · 远程转发 <span className="mono text-violet-300/90">-R</span> · 动态 SOCKS5{" "}
            <span className="mono text-emerald-300/90">-D</span> — 通过 SSH 主机建立常驻加密隧道
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            data-testid="btn-refresh-forwards"
            variant="outline"
            size="sm"
            onClick={() => void loadRules(true)}
            disabled={refreshing}
            aria-label="刷新转发规则"
          >
            <RefreshCw className={cn("size-3.5", refreshing && "animate-spin")} />
            刷新
          </Button>
          <Button data-testid="btn-add-forward" size="sm" onClick={openCreate} className="gap-1.5">
            <Plus className="size-4" />
            新建规则
          </Button>
        </div>
      </header>

      {/* 概览条 */}
      {!loading && rules.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="forward-summary">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[rgba(148,178,255,0.12)] bg-white/[0.03] px-3 py-1.5 text-slate-300">
            <Waypoints className="size-3.5 text-cyan-300" />
            规则 <b className="text-slate-100 tabular-nums">{stats.total}</b>
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/20 bg-emerald-400/[0.06] px-3 py-1.5 text-emerald-200">
            <StatusIndicator status="running" />
            运行中 <b className="tabular-nums">{stats.running}</b>
          </span>
          {stats.errorCount > 0 ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-400/25 bg-rose-400/[0.08] px-3 py-1.5 text-rose-200">
              <CircleAlert className="size-3.5" />
              异常 <b className="tabular-nums">{stats.errorCount}</b>
            </span>
          ) : null}
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[rgba(148,178,255,0.12)] bg-white/[0.03] px-3 py-1.5 text-slate-300">
            <Activity className="size-3.5 text-cyan-300" />
            连接 <b className="text-slate-100 tabular-nums">{stats.connections}</b>
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[rgba(148,178,255,0.12)] bg-white/[0.03] px-3 py-1.5 text-slate-300">
            <ArrowRight className="size-3.5 text-violet-300" />
            累计流量 <b className="text-slate-100 tabular-nums">{formatBytes(stats.bytes)}</b>
          </span>
        </div>
      ) : null}

      {/* 首次加载骨架 */}
      {loading ? (
        <div className="space-y-3" data-testid="forward-loading">
          {Array.from({ length: 2 }).map((_, i) => (
            <div key={i} className="rounded-xl border border-[rgba(148,178,255,0.1)] bg-[#0b1122]/70 p-5">
              <div className="flex items-center gap-3">
                <div className="skeleton size-10 rounded-xl" />
                <div className="space-y-2">
                  <div className="skeleton h-4 w-44 rounded" />
                  <div className="skeleton h-3 w-36 rounded" />
                </div>
              </div>
              <div className="skeleton mt-4 h-10 w-full rounded-lg" />
              <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
                {Array.from({ length: 4 }).map((__, j) => (
                  <div key={j} className="skeleton h-14 rounded-lg" />
                ))}
              </div>
            </div>
          ))}
          <div className="flex justify-center py-2">
            <Spinner label="正在读取转发规则与运行状态…" />
          </div>
        </div>
      ) : error && rules.length === 0 ? (
        /* 首次加载失败 */
        <div className="glass-panel flex min-h-[320px] items-center justify-center rounded-2xl" data-testid="forward-error">
          <EmptyState
            icon={<CircleAlert />}
            title="转发规则加载失败"
            description={error}
            action={
              <Button onClick={() => void loadRules(true)} disabled={refreshing}>
                {refreshing ? <Spinner className="size-4 text-cyan-900" /> : <RefreshCw className="size-4" />}
                重新加载
              </Button>
            }
          />
        </div>
      ) : rules.length === 0 ? (
        /* 空状态 */
        <div className="glass-panel relative overflow-hidden rounded-2xl" data-testid="forward-empty">
          <div className="pointer-events-none absolute inset-0 grid-bg opacity-60" />
          <EmptyState
            className="relative"
            icon={<Waypoints />}
            title="还没有端口转发规则"
            description="创建一条 SSH 隧道，把远端服务安全地带到本地：本地转发 -L 适合访问内网 Web/数据库，远程转发 -R 可把本机服务暴露给远端，动态 SOCKS5 -D 可作为浏览器代理。"
            action={
              <div className="flex flex-col items-center gap-4">
                <Button onClick={openCreate} className="gap-1.5" data-testid="btn-add-forward-empty">
                  <Plus className="size-4" />
                  新建第一条转发规则
                </Button>
                <div className="grid max-w-2xl gap-2 text-left sm:grid-cols-3">
                  {(Object.keys(TYPE_META) as ForwardType[]).map((t) => {
                    const meta = TYPE_META[t];
                    const Icon = meta.icon;
                    return (
                      <div
                        key={t}
                        className="rounded-xl border border-[rgba(148,178,255,0.1)] bg-[rgba(7,12,26,0.55)] p-3"
                      >
                        <div className="flex items-center gap-2">
                          <span className={cn("flex size-6 items-center justify-center rounded-md border", meta.tile)}>
                            <Icon className="size-3" />
                          </span>
                          <span className="text-xs font-medium text-slate-200">{meta.label}</span>
                          <span className="mono ml-auto text-[10px] text-slate-500">{meta.flag}</span>
                        </div>
                        <p className="mt-1.5 text-[11px] leading-snug text-slate-400">{meta.desc}</p>
                      </div>
                    );
                  })}
                </div>
              </div>
            }
          />
        </div>
      ) : (
        <div className="space-y-3" data-testid="forward-list">
          {error ? (
            <div className="flex items-center gap-2 rounded-lg border border-amber-400/25 bg-amber-400/10 px-3 py-2 text-xs text-amber-200">
              <CircleAlert className="size-3.5 shrink-0" />
              状态刷新失败，当前显示的是上次结果（{error}）
            </div>
          ) : null}
          {rules.map((rule) => (
            <RuleCard
              key={rule.id}
              rule={rule}
              now={now}
              busy={busyMap[rule.id] || null}
              onStart={() => void handleAction(rule, "start")}
              onStop={() => void handleAction(rule, "stop")}
              onRestart={() => void handleAction(rule, "restart")}
              onEdit={() => openEdit(rule)}
              onDelete={() => setDeleteTarget(rule)}
              onCopy={() => void handleCopy(rule)}
              onRetry={() => void handleAction(rule, "start")}
            />
          ))}
        </div>
      )}

      {/* 新建 / 编辑对话框 */}
      <RuleDialog
        open={dialogOpen}
        onOpenChange={(open) => {
          setDialogOpen(open);
          if (!open) setEditing(null);
        }}
        editing={editing}
        hosts={hosts}
        existingRules={rules}
        onSaved={handleSaved}
      />

      {/* 删除确认 */}
      <DeleteRuleDialog
        rule={deleteTarget}
        loading={deleting}
        onCancel={() => {
          if (!deleting) setDeleteTarget(null);
        }}
        onConfirm={() => void handleDelete()}
      />
    </div>
  );
}

export default ForwardsPanel;
