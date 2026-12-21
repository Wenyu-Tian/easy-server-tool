"use client";

import * as React from "react";
import {
  AlertCircle,
  Check,
  Copy,
  KeyRound,
  Loader2,
  LogOut,
  MonitorSmartphone,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";

/* ---------------- 修改密码 ---------------- */

export interface ChangePasswordDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 强制修改（如密码过期）：不允许通过关闭按钮/Esc 关闭 */
  force?: boolean;
  title?: string;
  description?: string;
  /** 修改成功后回调 */
  onChanged?: () => void;
}

export function ChangePasswordDialog({ open, onOpenChange, force, title, description, onChanged }: ChangePasswordDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (force && !next) return;
        onOpenChange(next);
      }}
    >
      {open ? (
        <ChangePasswordBody
          onClose={() => onOpenChange(false)}
          force={force}
          title={title}
          description={description}
          onChanged={onChanged}
        />
      ) : null}
    </Dialog>
  );
}

function ChangePasswordBody({
  onClose,
  force,
  title,
  description,
  onChanged,
}: {
  onClose: () => void;
  force?: boolean;
  title?: string;
  description?: string;
  onChanged?: () => void;
}) {
  const [current, setCurrent] = React.useState("");
  const [next, setNext] = React.useState("");
  const [confirm, setConfirm] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const curRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    const t = window.setTimeout(() => curRef.current?.focus(), 60);
    return () => window.clearTimeout(t);
  }, []);

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (saving) return;
    if (!current) {
      setError("请输入当前密码");
      return;
    }
    if (next.length < 8) {
      setError("新密码长度至少 8 位");
      return;
    }
    if (next !== confirm) {
      setError("两次输入的新密码不一致");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api<{ ok: boolean }>("/api/auth/password", {
        method: "POST",
        body: JSON.stringify({ currentPassword: current, newPassword: next }),
      });
      toast.success("密码已修改，请牢记新密码");
      onChanged?.();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <DialogPanel className="max-w-md" data-testid="change-password-dialog" hideClose={force}>
      <DialogHeader className="border-b border-[rgba(148,178,255,0.1)] px-5 py-4">
        <div className="flex items-center gap-2.5">
          <div className="icon-tile size-9">
            <KeyRound className="size-4 text-cyan-200" />
          </div>
          <div>
            <DialogTitle className="text-base">{title || "修改密码"}</DialogTitle>
            <DialogDescription className="mt-0.5 text-xs">{description || "新密码至少 8 位；修改后请使用新密码登录。"}</DialogDescription>
          </div>
        </div>
      </DialogHeader>
      <form onSubmit={submit} noValidate>
        <DialogBody className="space-y-4 px-5 py-4">
          <div className="space-y-1.5">
            <Label htmlFor="auth-current-password" className="text-xs text-slate-300">当前密码</Label>
            <Input
              id="auth-current-password"
              ref={curRef}
              data-testid="auth-current-password"
              type="password"
              autoComplete="current-password"
              value={current}
              onChange={(e) => { setCurrent(e.target.value); if (error) setError(null); }}
              disabled={saving}
              placeholder="请输入当前密码"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="auth-new-password" className="text-xs text-slate-300">新密码</Label>
            <Input
              id="auth-new-password"
              data-testid="auth-new-password"
              type="password"
              autoComplete="new-password"
              value={next}
              onChange={(e) => { setNext(e.target.value); if (error) setError(null); }}
              disabled={saving}
              placeholder="至少 8 位"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="auth-confirm-password" className="text-xs text-slate-300">确认新密码</Label>
            <Input
              id="auth-confirm-password"
              data-testid="auth-confirm-password"
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => { setConfirm(e.target.value); if (error) setError(null); }}
              disabled={saving}
              placeholder="再次输入新密码"
            />
          </div>
          {error ? (
            <div role="alert" data-testid="auth-change-password-error" className="flex items-start gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span className="break-words">{error}</span>
            </div>
          ) : null}
        </DialogBody>
        <DialogFooter className="border-t border-[rgba(148,178,255,0.1)] px-5 py-3">
          {!force ? (
            <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={saving}>取消</Button>
          ) : null}
          <Button type="submit" size="sm" data-testid="btn-auth-change-password" disabled={saving}>
            {saving ? <Loader2 className="size-3.5 animate-spin" /> : <ShieldCheck className="size-3.5" />}
            确认修改
          </Button>
        </DialogFooter>
      </form>
    </DialogPanel>
  );
}

/* ---------------- 活跃会话 ---------------- */

interface SessionItem {
  id: string;
  ip: string;
  ua: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  current: boolean;
}

function fmtTime(iso?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", { hour12: false });
}

export interface SessionsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 当前会话被踢/全部注销后调用（回到登录页） */
  onSignedOut: () => void;
}

export function SessionsDialog({ open, onOpenChange, onSignedOut }: SessionsDialogProps) {
  const [items, setItems] = React.useState<SessionItem[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api<{ sessions: SessionItem[] }>("/api/auth/sessions");
      setItems(Array.isArray(res.sessions) ? res.sessions : []);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const kick = async (s: SessionItem) => {
    setBusyId(s.id);
    setError(null);
    try {
      await api<{ ok: boolean }>(`/api/auth/sessions/${encodeURIComponent(s.id)}`, { method: "DELETE" });
      toast.success(s.current ? "当前会话已注销" : "该设备已下线");
      if (s.current) {
        onOpenChange(false);
        onSignedOut();
        return;
      }
      setItems((list) => list.filter((x) => x.id !== s.id));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const logoutAll = async () => {
    setBusyId("__all__");
    setError(null);
    try {
      await api<{ ok: boolean }>("/api/auth/logout-all", { method: "POST" });
      toast.success("已注销全部会话");
      onOpenChange(false);
      onSignedOut();
    } catch (err) {
      setError(errorMessage(err));
      setBusyId(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPanel className="max-w-lg" data-testid="sessions-dialog">
        <DialogHeader className="border-b border-[rgba(148,178,255,0.1)] px-5 py-4">
          <div className="flex items-center justify-between gap-3 pr-6">
            <div className="flex items-center gap-2.5">
              <div className="icon-tile size-9">
                <MonitorSmartphone className="size-4 text-cyan-200" />
              </div>
              <div>
                <DialogTitle className="text-base">活跃会话</DialogTitle>
                <DialogDescription className="mt-0.5 text-xs">已登录的设备会话；可单独踢下线或注销全部会话。</DialogDescription>
              </div>
            </div>
            <Button type="button" variant="ghost" size="icon-sm" onClick={() => void load()} disabled={loading} aria-label="刷新" title="刷新" data-testid="btn-auth-refresh-sessions">
              <RefreshCw className={cn("size-4", loading && "animate-spin")} />
            </Button>
          </div>
        </DialogHeader>
        <DialogBody className="px-5 py-4">
          {error ? (
            <div className="mb-3 flex items-start gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          ) : null}
          {loading && items.length === 0 ? (
            <div className="flex items-center justify-center py-8 text-xs text-slate-400">
              <Loader2 className="mr-2 size-4 animate-spin" /> 正在加载会话…
            </div>
          ) : items.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-500">暂无活跃会话</div>
          ) : (
            <ul className="space-y-2">
              {items.map((s) => (
                <li
                  key={s.id}
                  data-testid="auth-session-item"
                  data-current={s.current ? "true" : "false"}
                  className={cn(
                    "flex items-start justify-between gap-3 rounded-xl border px-3 py-2.5",
                    s.current
                      ? "border-cyan-400/30 bg-cyan-400/[0.06]"
                      : "border-[rgba(148,178,255,0.12)] bg-[rgba(148,178,255,0.03)]",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="mono font-medium text-slate-100">{s.ip || "未知 IP"}</span>
                      {s.current ? (
                        <span className="rounded-full border border-cyan-400/30 bg-cyan-400/10 px-1.5 py-0.5 text-[10px] text-cyan-200">当前会话</span>
                      ) : null}
                    </div>
                    <div className="mt-1 truncate text-[11px] text-slate-400" title={s.ua}>{s.ua || "未知客户端"}</div>
                    <div className="mono mt-1 text-[10px] text-slate-500">
                      登录 {fmtTime(s.createdAt)} · 最近活动 {fmtTime(s.lastSeenAt)} · 过期 {fmtTime(s.expiresAt)}
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="btn-auth-kick-session"
                    disabled={busyId !== null}
                    onClick={() => void kick(s)}
                    className="shrink-0 text-rose-200 hover:border-rose-400/40 hover:text-rose-100"
                  >
                    {busyId === s.id ? <Loader2 className="size-3.5 animate-spin" /> : <LogOut className="size-3.5" />}
                    踢下线
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </DialogBody>
        <DialogFooter className="border-t border-[rgba(148,178,255,0.1)] px-5 py-3">
          <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChange(false)}>关闭</Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            data-testid="btn-auth-logout-all"
            disabled={busyId !== null || items.length === 0}
            onClick={() => void logoutAll()}
          >
            {busyId === "__all__" ? <Loader2 className="size-3.5 animate-spin" /> : <LogOut className="size-3.5" />}
            注销全部会话
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  );
}

/* ---------------- API 令牌 ---------------- */

interface TokenItem {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt?: string;
  expiresAt?: string;
  expired: boolean;
}

export function TokensDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? <TokensBody onClose={() => onOpenChange(false)} /> : null}
    </Dialog>
  );
}

function TokensBody({ onClose }: { onClose: () => void }) {
  const [items, setItems] = React.useState<TokenItem[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [name, setName] = React.useState("");
  const [expiry, setExpiry] = React.useState("30");
  const [creating, setCreating] = React.useState(false);
  const [created, setCreated] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState(false);
  const [revokingId, setRevokingId] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api<{ tokens: TokenItem[] }>("/api/auth/tokens");
      setItems(Array.isArray(res.tokens) ? res.tokens : []);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const create = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (creating) return;
    if (!name.trim()) {
      setError("请输入令牌名称");
      return;
    }
    setCreating(true);
    setError(null);
    setCreated(null);
    setCopied(false);
    try {
      const days = Number(expiry);
      const res = await api<{ token: string; item: TokenItem }>("/api/auth/tokens", {
        method: "POST",
        body: JSON.stringify({ name: name.trim(), expiresInDays: Number.isFinite(days) ? days : 0 }),
      });
      setCreated(res.token);
      setName("");
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setCreating(false);
    }
  };

  const copy = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created);
      setCopied(true);
      toast.success("令牌已复制到剪贴板");
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("复制失败，请手动选择复制");
    }
  };

  const revoke = async (t: TokenItem) => {
    setRevokingId(t.id);
    setError(null);
    try {
      await api<{ ok: boolean }>(`/api/auth/tokens/${encodeURIComponent(t.id)}`, { method: "DELETE" });
      toast.success(`已撤销令牌「${t.name}」`);
      setItems((list) => list.filter((x) => x.id !== t.id));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <DialogPanel className="max-w-xl" data-testid="api-tokens-dialog">
      <DialogHeader className="border-b border-[rgba(148,178,255,0.1)] px-5 py-4">
        <div className="flex items-center gap-2.5">
          <div className="icon-tile size-9">
            <KeyRound className="size-4 text-violet-200" />
          </div>
          <div>
            <DialogTitle className="text-base">API 令牌</DialogTitle>
            <DialogDescription className="mt-0.5 text-xs">
              用于脚本 / 自动化调用，通过 <code className="mono text-[11px] text-slate-300">Authorization: Bearer &lt;token&gt;</code> 或 <code className="mono text-[11px] text-slate-300">X-API-Token</code> 请求头使用。
            </DialogDescription>
          </div>
        </div>
      </DialogHeader>
      <DialogBody className="space-y-4 px-5 py-4">
        <form onSubmit={create} className="rounded-xl border border-[rgba(148,178,255,0.12)] bg-[rgba(148,178,255,0.03)] p-3" noValidate>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="min-w-0 flex-1 space-y-1.5">
              <Label htmlFor="token-name" className="text-xs text-slate-300">令牌名称</Label>
              <Input
                id="token-name"
                data-testid="input-token-name"
                value={name}
                onChange={(e) => { setName(e.target.value); if (error) setError(null); }}
                placeholder="例如：ci-deploy / 备份脚本"
                disabled={creating}
                maxLength={64}
              />
            </div>
            <div className="w-full space-y-1.5 sm:w-32">
              <Label htmlFor="token-expiry" className="text-xs text-slate-300">有效期</Label>
              <select
                id="token-expiry"
                data-testid="select-token-expiry"
                value={expiry}
                onChange={(e) => setExpiry(e.target.value)}
                disabled={creating}
                className="flex h-9 w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-2.5 text-sm text-slate-100 focus-visible:border-cyan-400/65 focus-visible:outline-none"
              >
                <option value="7">7 天</option>
                <option value="30">30 天</option>
                <option value="90">90 天</option>
                <option value="365">365 天</option>
                <option value="0">永不过期</option>
              </select>
            </div>
            <Button type="submit" size="sm" data-testid="btn-token-create" disabled={creating} className="h-9 shrink-0">
              {creating ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
              创建令牌
            </Button>
          </div>
          {error ? (
            <div role="alert" data-testid="token-error" className="mt-2 flex items-start gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          ) : null}
        </form>

        {created ? (
          <div className="rounded-xl border border-emerald-400/30 bg-emerald-400/[0.07] p-3" data-testid="token-created-panel">
            <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-emerald-200">
              <ShieldCheck className="size-3.5" />
              令牌已创建 — 仅显示一次，请立即复制并妥善保存
            </div>
            <div className="flex items-center gap-2">
              <code
                data-testid="token-created-value"
                className="mono min-w-0 flex-1 select-all break-all rounded-lg border border-emerald-400/20 bg-black/35 px-2.5 py-2 text-[12px] leading-relaxed text-emerald-100"
              >
                {created}
              </code>
              <Button type="button" size="sm" variant="secondary" onClick={() => void copy()} data-testid="btn-token-copy" className="shrink-0">
                {copied ? <Check className="size-3.5 text-emerald-300" /> : <Copy className="size-3.5" />}
                {copied ? "已复制" : "复制"}
              </Button>
            </div>
          </div>
        ) : null}

        <div>
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-medium text-slate-300">已有令牌</span>
            <Button type="button" variant="ghost" size="sm" onClick={() => void load()} disabled={loading} data-testid="btn-token-refresh" className="h-7 px-2 text-[11px]">
              <RefreshCw className={cn("size-3", loading && "animate-spin")} /> 刷新
            </Button>
          </div>
          {loading && items.length === 0 ? (
            <div className="flex items-center justify-center py-6 text-xs text-slate-400">
              <Loader2 className="mr-2 size-4 animate-spin" /> 正在加载令牌…
            </div>
          ) : items.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[rgba(148,178,255,0.14)] py-6 text-center text-xs text-slate-500">
              尚未创建 API 令牌
            </div>
          ) : (
            <ul className="space-y-2">
              {items.map((t) => (
                <li
                  key={t.id}
                  data-testid="token-item"
                  className="flex items-center justify-between gap-3 rounded-xl border border-[rgba(148,178,255,0.12)] bg-[rgba(148,178,255,0.03)] px-3 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="truncate font-medium text-slate-100">{t.name}</span>
                      <code className="mono rounded bg-black/30 px-1.5 py-0.5 text-[10px] text-slate-400">{t.prefix}…</code>
                      {t.expired ? (
                        <span className="rounded-full border border-rose-400/30 bg-rose-500/10 px-1.5 py-0.5 text-[10px] text-rose-200">已过期</span>
                      ) : null}
                    </div>
                    <div className="mono mt-1 text-[10px] text-slate-500">
                      创建 {fmtTime(t.createdAt)} · 最近使用 {t.lastUsedAt ? fmtTime(t.lastUsedAt) : "从未"} · {t.expiresAt ? `过期 ${fmtTime(t.expiresAt)}` : "永不过期"}
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="btn-token-revoke"
                    disabled={revokingId !== null}
                    onClick={() => void revoke(t)}
                    className="shrink-0 text-rose-200 hover:border-rose-400/40 hover:text-rose-100"
                  >
                    {revokingId === t.id ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
                    撤销
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </DialogBody>
      <DialogFooter className="border-t border-[rgba(148,178,255,0.1)] px-5 py-3">
        <Button type="button" variant="secondary" size="sm" onClick={onClose}>关闭</Button>
      </DialogFooter>
    </DialogPanel>
  );
}
