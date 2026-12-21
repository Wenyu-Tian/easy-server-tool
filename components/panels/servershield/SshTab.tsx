"use client";

import * as React from "react";
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  Copy,
  Eye,
  EyeOff,
  FileKey2,
  History,
  KeyRound,
  Loader2,
  Lock,
  LogOut,
  Plus,
  Power,
  RefreshCw,
  RotateCw,
  Save,
  Search,
  Settings2,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  Unlock,
  UserPlus,
  Users,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ApiRequestError, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { shieldApi } from "@/lib/panels/servershield/api";
import type {
  BlockEntry,
  SshAccount,
  SshConfigResponse,
  SshConfigResult,
  SshKeyItem,
  SshLogItem,
  SshLogsResponse,
  SshService,
  SshStats,
} from "@/lib/panels/servershield/types";
import {
  ConfirmDialog,
  DiffView,
  EmptyHint,
  ErrorBanner,
  Field,
  InfoNote,
  LoadingBlock,
  NativeSelect,
  Pagination,
  Pill,
  SectionCard,
  selectCls,
  SubTabs,
  TableWrap,
  Td,
  Th,
  Toggle,
  formatTime,
  looseBool,
  num,
  type TabProps,
} from "./common";

type SubTab = "basic" | "accounts" | "logs";
type ConfirmKind =
  | { kind: "stop" }
  | { kind: "restart" }
  | { kind: "kick"; idx: number; item: SshLogItem }
  | { kind: "delete-account"; user: string }
  | { kind: "lock-account"; user: string; unlock: boolean };

/* ---------------- 弱密码检测（前端提示，仅作参考） ---------------- */

const COMMON_WEAK = new Set([
  "123456",
  "12345678",
  "123456789",
  "1234567890",
  "password",
  "password1",
  "password123",
  "admin",
  "admin123",
  "root",
  "root123",
  "qwerty",
  "qwerty123",
  "abc123",
  "111111",
  "000000",
  "iloveyou",
  "letmein",
  "welcome",
  "changeme",
  "passw0rd",
  "p@ssw0rd",
]);

export function checkPasswordWeak(pw: string): string[] {
  const reasons: string[] = [];
  if (!pw) return reasons;
  if (pw.length < 9) reasons.push("长度不足 9 位");
  const classes = [/[0-9]/, /[a-z]/, /[A-Z]/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  if (classes < 3) reasons.push("字符种类不足 3 类（数字/大写/小写/符号）");
  if (COMMON_WEAK.has(pw.toLowerCase())) reasons.push("属于常见弱口令");
  if (/^(.)\1+$/.test(pw)) reasons.push("全部为重复字符");
  if (/^\d+$/.test(pw)) reasons.push("仅包含数字");
  if (/(0123|1234|2345|3456|4567|5678|6789|abcd|qwer|asdf|zxcv)/i.test(pw)) reasons.push("包含连续键盘/数字序列");
  if (/^(root|admin|ubuntu|password|nebula)/i.test(pw) && pw.length < 12) reasons.push("包含常见用户名/口令前缀且长度偏短");
  return reasons;
}

function generateStrongPassword(len = 16): string {
  const sets = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnopqrstuvwxyz", "23456789", "!@#$%^&*()-_=+[]{}?"];
  const all = sets.join("");
  const out: string[] = [];
  for (const s of sets) out.push(s[Math.floor(Math.random() * s.length)]);
  while (out.length < len) out.push(all[Math.floor(Math.random() * all.length)]);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out.join("");
}

/* ---------------- 通用小标签 ---------------- */

function statusPillText(item: SshLogItem): string {
  return item.status === "success" ? "登录成功" : "登录失败";
}

function BlocksDialog({ open, onOpenChange, notify }: { open: boolean; onOpenChange: (v: boolean) => void; notify: TabProps["notify"] }) {
  const [items, setItems] = React.useState<BlockEntry[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [busyIp, setBusyIp] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await shieldApi.getSshBlocks();
      setItems(res.items || []);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const release = async (ip: string) => {
    setBusyIp(ip);
    try {
      await shieldApi.sshBlockRelease(ip);
      notify(`已解封 ${ip}`, "success");
      await load();
    } catch (err) {
      notify(`解封失败：${errorMessage(err)}`, "error");
    } finally {
      setBusyIp(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl" data-testid="ssh-f2b-logs-dialog">
        <DialogHeader>
          <div className="flex items-center gap-2.5">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-rose-400/30 bg-rose-500/12 text-rose-300">
              <History className="size-4" />
            </span>
            <div>
              <DialogTitle>SSH 防爆破日志</DialogTitle>
              <DialogDescription>记录自动与手动封禁的 IP（含已解封历史）。</DialogDescription>
            </div>
          </div>
        </DialogHeader>
        <DialogBody>
          {loading && items.length === 0 ? (
            <LoadingBlock text="正在加载封禁记录…" />
          ) : error ? (
            <ErrorBanner message={error} onRetry={() => void load()} />
          ) : items.length === 0 ? (
            <EmptyHint icon={<ShieldCheck />} title="暂无封禁记录" description="当触发防爆破阈值或手动封禁 IP 后，会在这里留下记录。" />
          ) : (
            <TableWrap testId="ssh-blocks-table">
              <thead>
                <tr>
                  <Th>IP</Th>
                  <Th>原因</Th>
                  <Th>来源</Th>
                  <Th>时长</Th>
                  <Th>时间</Th>
                  <Th>状态</Th>
                </tr>
              </thead>
              <tbody>
                {items.map((b, i) => {
                  const active = (b.releasedAt ? false : b.active === undefined ? true : looseBool(b.active, true)) && !b.releasedAt;
                  return (
                    <tr key={b.id || `${b.ip}-${i}`}>
                      <Td className="mono whitespace-nowrap text-slate-100">{b.ip}</Td>
                      <Td className="max-w-[180px] truncate text-slate-400">{b.reason || "—"}</Td>
                      <Td className="text-slate-400">{b.source || "—"}</Td>
                      <Td className="whitespace-nowrap text-slate-400">
                        {looseBool(b.permanent) ? "永久" : b.expiresAt ? `至 ${formatTime(b.expiresAt)}` : "临时"}
                      </Td>
                      <Td className="mono whitespace-nowrap text-slate-500">{formatTime(b.createdAt)}</Td>
                      <Td>
                        <Pill tone={active ? "rose" : "slate"}>{active ? "封禁中" : "已解封"}</Pill>
                        {active && b.ip ? (
                          <button
                            type="button"
                            className="ml-1.5 text-[10.5px] text-cyan-300 hover:underline disabled:opacity-50"
                            disabled={busyIp === b.ip}
                            onClick={() => void release(b.ip)}
                          >
                            解封
                          </button>
                        ) : null}
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </TableWrap>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" size="sm" variant="secondary" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            刷新
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => onOpenChange(false)}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------- 账号表单对话框 ---------------- */

const SHELL_OPTIONS = ["/bin/bash", "/bin/sh", "/bin/zsh", "/bin/dash"];

function AccountDialog({ open, onOpenChange, notify, onCreated }: { open: boolean; onOpenChange: (v: boolean) => void; notify: TabProps["notify"]; onCreated: () => void }) {
  const [username, setUsername] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [genPw, setGenPw] = React.useState(true);
  const [shell, setShell] = React.useState("/bin/bash");
  const [sudo, setSudo] = React.useState(false);
  const [key, setKey] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [result, setResult] = React.useState<{ user: string; generatedPassword?: string } | null>(null);
  const [showPw, setShowPw] = React.useState(false);

  React.useEffect(() => {
    if (open) {
      setUsername("");
      setPassword("");
      setGenPw(true);
      setShell("/bin/bash");
      setSudo(false);
      setKey("");
      setError(null);
      setResult(null);
      setShowPw(false);
    }
  }, [open]);

  const weak = !genPw && password ? checkPasswordWeak(password) : [];
  const canSubmit = /^[a-z_][a-z0-9_-]{0,31}$/.test(username) && (genPw || password.length > 0) && !busy;

  const submit = async () => {
    if (!canSubmit) {
      if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(username)) setError("用户名需以小写字母或下划线开头，只能包含小写字母、数字、下划线和连字符（≤32 位）");
      else if (!genPw && !password) setError("请输入密码，或勾选生成随机强密码");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await shieldApi.createSshAccount({
        username,
        ...(genPw ? { generatePassword: true } : { password }),
        shell,
        ...(sudo ? { sudo: true, groups: ["sudo"] } : {}),
        ...(key.trim() ? { addKey: key.trim() } : {}),
      });
      const generatedPassword = res?.generatedPassword;
      setResult({ user: res?.account?.user || username, generatedPassword });
      notify(`系统账号 ${username} 创建成功`, "success");
      onCreated();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => (!busy ? onOpenChange(v) : undefined)}>
      <DialogContent className="max-w-lg" data-testid="ssh-acct-dialog">
        <DialogHeader>
          <div className="flex items-center gap-2.5">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-cyan-400/30 bg-cyan-500/12 text-cyan-300">
              <UserPlus className="size-4" />
            </span>
            <div>
              <DialogTitle>新建 SSH 系统账号</DialogTitle>
              <DialogDescription>创建 Linux 系统用户，可同时配置密码、Shell、sudo 权限与初始公钥。</DialogDescription>
            </div>
          </div>
        </DialogHeader>
        <DialogBody className="space-y-3">
          {result ? (
            <div className="space-y-3" data-testid="ssh-acct-password-result">
              <InfoNote tone="emerald">账号 <span className="mono font-semibold">{result.user}</span> 已创建成功。</InfoNote>
              {result.generatedPassword ? (
                <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 p-3">
                  <div className="text-[11.5px] font-medium text-amber-100">一次性随机强密码（仅显示本次，请立即保存）</div>
                  <div className="mt-2 flex items-center gap-2">
                    <code className="mono min-w-0 flex-1 break-all rounded-lg bg-[#050914]/90 px-2.5 py-1.5 text-sm text-amber-100" data-testid="ssh-acct-generated-password">
                      {result.generatedPassword}
                    </code>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-8 shrink-0"
                      onClick={() => {
                        void navigator.clipboard?.writeText(result.generatedPassword || "").then(
                          () => notify("已复制密码到剪贴板", "success"),
                          () => notify("复制失败，请手动选择复制", "error"),
                        );
                      }}
                    >
                      <Copy className="size-3.5" />
                      复制
                    </Button>
                  </div>
                  <div className="mt-2 text-[10.5px] text-amber-200/70">关闭对话框后将无法再次查看该密码。</div>
                </div>
              ) : null}
              <InfoNote tone="slate">如该用户用于 NEBULA 远程连接，请及时在「主机」中添加或更新对应凭据。</InfoNote>
            </div>
          ) : (
            <>
              {error ? <ErrorBanner message={error} testId="ssh-acct-error" /> : null}
              <Field label="用户名" htmlFor="ssh-acct-username" hint="以小写字母或下划线开头，可包含小写字母、数字、下划线和连字符">
                <Input
                  id="ssh-acct-username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value.trim())}
                  placeholder="例如 deploy"
                  className="mono"
                  autoComplete="off"
                  data-testid="ssh-acct-username"
                />
              </Field>
              <div className="space-y-2">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-300">
                  <input type="checkbox" checked={genPw} onChange={(e) => setGenPw(e.target.checked)} className="size-3.5 accent-cyan-400" data-testid="ssh-acct-genpw" />
                  生成随机强密码（推荐）
                </label>
                {!genPw ? (
                  <>
                    <div className="flex items-center gap-2">
                      <Input
                        type={showPw ? "text" : "password"}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="请输入登录密码"
                        autoComplete="new-password"
                        data-testid="ssh-acct-password"
                      />
                      <Button type="button" size="icon-sm" variant="ghost" className="shrink-0" onClick={() => setShowPw((s) => !s)} aria-label={showPw ? "隐藏密码" : "显示密码"}>
                        {showPw ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                      </Button>
                    </div>
                    {weak.length > 0 ? (
                      <div className="rounded-lg border border-amber-400/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200" data-testid="ssh-acct-password-weak">
                        弱密码提示：{weak.join("；")}
                      </div>
                    ) : null}
                  </>
                ) : null}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="登录 Shell" htmlFor="ssh-acct-shell">
                  <select id="ssh-acct-shell" value={shell} onChange={(e) => setShell(e.target.value)} className={selectCls} data-testid="ssh-acct-shell">
                    {SHELL_OPTIONS.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                    <option value="/usr/sbin/nologin">/usr/sbin/nologin（不可登录）</option>
                  </select>
                </Field>
                <Field label="权限">
                  <label className="flex h-9 cursor-pointer items-center gap-2 rounded-lg border border-white/[0.08] bg-white/[0.02] px-2.5 text-xs text-slate-300">
                    <input type="checkbox" checked={sudo} onChange={(e) => setSudo(e.target.checked)} className="size-3.5 accent-cyan-400" data-testid="ssh-acct-sudo" />
                    加入 sudo 组
                  </label>
                </Field>
              </div>
              <Field label="初始公钥（可选）" htmlFor="ssh-acct-key" hint="粘贴 ssh-ed25519 / ssh-rsa 等公钥内容，将写入 ~/.ssh/authorized_keys（权限 0600）">
                <Textarea
                  id="ssh-acct-key"
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA..."
                  className="mono min-h-[72px] text-xs"
                  data-testid="ssh-acct-key"
                />
              </Field>
            </>
          )}
        </DialogBody>
        <DialogFooter>
          {result ? (
            <Button type="button" size="sm" variant="default" onClick={() => onOpenChange(false)} data-testid="ssh-acct-done">
              完成
            </Button>
          ) : (
            <>
              <Button type="button" size="sm" variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
                取消
              </Button>
              <Button type="button" size="sm" variant="success" onClick={() => void submit()} disabled={!canSubmit} data-testid="ssh-acct-submit">
                {busy ? <Loader2 className="size-3.5 animate-spin" /> : <UserPlus className="size-3.5" />}
                创建账号
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------- 修改密码对话框 ---------------- */

function PasswordDialog({
  open,
  onOpenChange,
  user,
  notify,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  user: string;
  notify: TabProps["notify"];
}) {
  const [pw, setPw] = React.useState("");
  const [confirmPw, setConfirmPw] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [show, setShow] = React.useState(false);
  const weak = checkPasswordWeak(pw);

  React.useEffect(() => {
    if (open) {
      setPw("");
      setConfirmPw("");
      setError(null);
      setShow(false);
    }
  }, [open]);

  const submit = async () => {
    if (!pw) {
      setError("请输入新密码");
      return;
    }
    if (confirmPw && pw !== confirmPw) {
      setError("两次输入的密码不一致");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await shieldApi.patchSshAccount(user, { password: pw });
      notify(`已重置 ${user} 的密码`, "success");
      setPw("");
      setConfirmPw("");
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => (!busy ? onOpenChange(v) : undefined)}>
      <DialogContent className="max-w-md" data-testid="ssh-acct-pwd-dialog">
        <DialogHeader>
          <DialogTitle>重置系统账号密码</DialogTitle>
          <DialogDescription>
            为用户 <span className="mono text-cyan-200">{user}</span> 设置新密码。密码不会明文回显，也不会写入审计日志。
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {error ? <ErrorBanner message={error} /> : null}
          <Field label="新密码" htmlFor="ssh-acct-pwd-input">
            <div className="flex items-center gap-2">
              <Input
                id="ssh-acct-pwd-input"
                type={show ? "text" : "password"}
                value={pw}
                onChange={(e) => setPw(e.target.value)}
                autoComplete="new-password"
                placeholder="请输入新密码"
                data-testid="ssh-acct-pwd-input"
              />
              <Button type="button" size="icon-sm" variant="ghost" className="shrink-0" onClick={() => setShow((s) => !s)} aria-label={show ? "隐藏密码" : "显示密码"}>
                {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </Button>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="shrink-0"
                title="生成随机强密码"
                onClick={() => {
                  const p = generateStrongPassword(16);
                  setPw(p);
                  setConfirmPw(p);
                  setShow(true);
                }}
              >
                <Sparkles className="size-4" />
              </Button>
            </div>
          </Field>
          <Field label="确认密码" htmlFor="ssh-acct-pwd-input2">
            <Input
              id="ssh-acct-pwd-input2"
              type={show ? "text" : "password"}
              value={confirmPw}
              onChange={(e) => setConfirmPw(e.target.value)}
              autoComplete="new-password"
              placeholder="再次输入新密码"
              data-testid="ssh-acct-pwd-input2"
            />
          </Field>
          {weak.length > 0 ? (
            <div className="rounded-lg border border-amber-400/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">弱密码提示：{weak.join("；")}</div>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" size="sm" variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            取消
          </Button>
          <Button type="button" size="sm" variant="success" onClick={() => void submit()} disabled={busy || !pw || pw.length > 0 && confirmPw.length > 0 && pw !== confirmPw} data-testid="ssh-acct-pwd-submit">
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
            保存密码
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------- SSH 密钥对话框 ---------------- */

function KeysDialog({ open, onOpenChange, user, notify }: { open: boolean; onOpenChange: (v: boolean) => void; user: string; notify: TabProps["notify"] }) {
  const [keys, setKeys] = React.useState<SshKeyItem[]>([]);
  const [file, setFile] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [newKey, setNewKey] = React.useState("");
  const [busy, setBusy] = React.useState<string | null>(null);
  const [addError, setAddError] = React.useState<string | null>(null);
  const [confirmDel, setConfirmDel] = React.useState<{ id: string; idx: number } | null>(null);

  const load = React.useCallback(async () => {
    if (!user) return;
    setLoading(true);
    setError(null);
    try {
      const res = await shieldApi.getSshAccountKeys(user);
      setKeys(res.keys || []);
      setFile(res.file || "");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [user]);

  React.useEffect(() => {
    if (open && user) {
      setNewKey("");
      setAddError(null);
      void load();
    }
  }, [open, user, load]);

  const keyId = (k: SshKeyItem, idx: number) => k.id || `key-${idx}`;

  const add = async () => {
    const k = newKey.trim();
    if (!k) {
      setAddError("请粘贴公钥内容");
      return;
    }
    setBusy("add");
    setAddError(null);
    try {
      await shieldApi.addSshAccountKey(user, { key: k });
      notify("公钥已添加", "success");
      setNewKey("");
      await load();
    } catch (err) {
      setAddError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const toggle = async (k: SshKeyItem, idx: number) => {
    const id = keyId(k, idx);
    setBusy(`t-${id}`);
    try {
      await shieldApi.toggleSshAccountKey(user, id, !k.disabled);
      notify(k.disabled ? "已启用该公钥" : "已停用该公钥", "success");
      await load();
    } catch (err) {
      notify(`操作失败：${errorMessage(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const remove = async (k: SshKeyItem, idx: number) => {
    const id = keyId(k, idx);
    setBusy(`d-${id}`);
    try {
      await shieldApi.deleteSshAccountKey(user, id);
      notify("公钥已删除", "success");
      setConfirmDel(null);
      await load();
    } catch (err) {
      notify(`删除失败：${errorMessage(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const confirmItem = confirmDel ? keys[confirmDel.idx] : null;

  return (
    <>
      <Dialog open={open} onOpenChange={(v) => (!busy ? onOpenChange(v) : undefined)}>
        <DialogContent className="max-w-2xl" data-testid="ssh-keys-dialog">
          <DialogHeader>
            <div className="flex items-center gap-2.5">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-violet-400/30 bg-violet-500/12 text-violet-300">
                <KeyRound className="size-4" />
              </span>
              <div>
                <DialogTitle>SSH 密钥管理 · {user}</DialogTitle>
                <DialogDescription>
                  {file ? (
                    <>
                      公钥文件：<span className="mono text-cyan-200">{file}</span>
                    </>
                  ) : (
                    "管理该用户的 authorized_keys 公钥（仅公钥，不显示私钥）。"
                  )}
                </DialogDescription>
              </div>
            </div>
          </DialogHeader>
          <DialogBody className="space-y-3">
            {loading && keys.length === 0 ? (
              <LoadingBlock text="正在读取公钥列表…" />
            ) : error ? (
              <ErrorBanner message={error} onRetry={() => void load()} />
            ) : keys.length === 0 ? (
              <EmptyHint icon={<FileKey2 />} title="尚未配置公钥" description="可在下方粘贴公钥内容，添加后将写入 authorized_keys（权限 0600）。" />
            ) : (
              <ul className="space-y-2" data-testid="ssh-keys-list">
                {keys.map((k, idx) => {
                  const id = keyId(k, idx);
                  return (
                    <li
                      key={id}
                      className={cn("rounded-xl border p-3", k.disabled ? "border-white/[0.06] bg-white/[0.015] opacity-75" : "border-white/[0.09] bg-white/[0.03]")}
                      data-testid={`ssh-key-${idx}`}
                      data-disabled={k.disabled ? "1" : "0"}
                    >
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Pill tone="violet">{k.type || "ssh-key"}</Pill>
                            {k.bits ? <Pill tone="slate">{k.bits} 位</Pill> : null}
                            {k.disabled ? <Pill tone="amber">已停用</Pill> : <Pill tone="emerald">启用中</Pill>}
                            {k.weak ? <Pill tone="rose">弱密钥</Pill> : null}
                          </div>
                          <div className="mono mt-1.5 break-all text-[11px] text-slate-300">{k.fingerprint || k.line || "（无指纹）"}</div>
                          {k.comment ? <div className="mt-0.5 truncate text-[11px] text-slate-500">备注：{k.comment}</div> : null}
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 px-2 text-[11px]"
                            disabled={busy === `t-${id}`}
                            onClick={() => void toggle(k, idx)}
                            data-testid={`btn-ssh-key-toggle-${idx}`}
                          >
                            {busy === `t-${id}` ? <Loader2 className="size-3 animate-spin" /> : k.disabled ? <Unlock className="size-3" /> : <Lock className="size-3" />}
                            {k.disabled ? "启用" : "停用"}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="destructive"
                            className="h-7 px-2 text-[11px]"
                            disabled={busy === `d-${id}`}
                            onClick={() => setConfirmDel({ id, idx })}
                            data-testid={`btn-ssh-key-del-${idx}`}
                          >
                            <Trash2 className="size-3" />
                            删除
                          </Button>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-3">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-xs font-medium text-slate-200">添加公钥</span>
                <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px] text-slate-400" onClick={() => void load()} disabled={loading}>
                  <RefreshCw className={cn("size-3", loading && "animate-spin")} />
                  刷新
                </Button>
              </div>
              <Textarea
                value={newKey}
                onChange={(e) => setNewKey(e.target.value)}
                placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA... user@host"
                className="mono min-h-[72px] text-xs"
                data-testid="ssh-key-new"
              />
              {addError ? <div className="mt-1.5 text-[11px] text-rose-300" data-testid="ssh-key-add-error">{addError}</div> : null}
              <div className="mt-2 flex justify-end">
                <Button type="button" size="sm" variant="success" className="h-8" disabled={busy === "add" || !newKey.trim()} onClick={() => void add()} data-testid="btn-ssh-key-add">
                  {busy === "add" ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
                  添加公钥
                </Button>
              </div>
            </div>
          </DialogBody>
          <DialogFooter>
            <Button type="button" size="sm" variant="outline" onClick={() => onOpenChange(false)}>
              关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(confirmDel)}
        onOpenChange={(v) => (!v ? setConfirmDel(null) : undefined)}
        title="删除该公钥？"
        description={
          confirmItem ? (
            <>
              将从 <span className="mono text-slate-200">{user}</span> 的 authorized_keys 中删除公钥{" "}
              <span className="mono break-all text-cyan-200">{confirmItem.fingerprint || confirmItem.id}</span>。删除前会自动备份原文件。
            </>
          ) : (
            "删除前会自动备份原文件。"
          )
        }
        confirmText="删除"
        busy={Boolean(confirmDel && busy === `d-${confirmItem?.id || `key-${confirmDel.idx}`}`)}
        onConfirm={async () => {
          if (!confirmDel) return;
          const item = keys[confirmDel.idx];
          if (item) await remove(item, confirmDel.idx);
        }}
        dialogTestId="ssh-key-del-confirm"
      />
    </>
  );
}

/* ---------------- 封禁 IP 对话框 ---------------- */

export function BlockIpDialog({
  open,
  onOpenChange,
  ip,
  reason,
  notify,
  onDone,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  ip: string;
  reason?: string;
  notify: TabProps["notify"];
  onDone?: () => void;
}) {
  const [duration, setDuration] = React.useState<"10" | "60" | "permanent">("10");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (open) {
      setDuration("10");
      setError(null);
    }
  }, [open]);

  const submit = async () => {
    if (!ip) return;
    setBusy(true);
    setError(null);
    try {
      const body =
        duration === "permanent"
          ? { ip, permanent: true, reason: reason || "手动封禁" }
          : { ip, minutes: Number(duration), reason: reason || "手动封禁" };
      await shieldApi.sshBlock(body);
      notify(`已封禁 IP ${ip}（${duration === "permanent" ? "永久" : duration === "10" ? "10 分钟" : "1 小时"}）`, "success");
      onOpenChange(false);
      onDone?.();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => (!busy ? onOpenChange(v) : undefined)}>
      <DialogContent className="max-w-md" data-testid="ssh-block-dialog">
        <DialogHeader>
          <div className="flex items-center gap-2.5">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-rose-400/30 bg-rose-500/12 text-rose-300">
              <Ban className="size-4" />
            </span>
            <div className="min-w-0">
              <DialogTitle>封禁 IP 地址</DialogTitle>
              <DialogDescription>
                将立即封禁 <span className="mono break-all text-rose-200">{ip}</span> 的 SSH 连接。
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>
        <div className="space-y-3">
          {error ? <ErrorBanner message={error} /> : null}
          <Field label="封禁时长">
            <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="封禁时长">
              {[
                { v: "10", label: "10 分钟" },
                { v: "60", label: "1 小时" },
                { v: "permanent", label: "永久" },
              ].map((o) => (
                <button
                  key={o.v}
                  type="button"
                  role="radio"
                  aria-checked={duration === o.v}
                  onClick={() => setDuration(o.v as "10" | "60" | "permanent")}
                  data-testid={`ssh-block-duration-${o.v}`}
                  className={cn(
                    "rounded-lg border px-2 py-2 text-xs transition-all",
                    duration === o.v
                      ? "border-rose-400/50 bg-rose-500/15 text-rose-100 shadow-[0_0_16px_-8px_rgba(244,63,94,0.8)]"
                      : "border-white/[0.1] bg-white/[0.03] text-slate-300 hover:border-white/[0.2]",
                  )}
                >
                  {o.label}
                </button>
              ))}
            </div>
          </Field>
          <InfoNote tone="amber">封禁会写入黑名单并同步到防火墙 / fail2ban；永久封禁需手动解封。</InfoNote>
        </div>
        <DialogFooter>
          <Button type="button" size="sm" variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            取消
          </Button>
          <Button type="button" size="sm" variant="destructive" onClick={() => void submit()} disabled={busy || !ip} data-testid="btn-ssh-log-block-confirm">
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Ban className="size-3.5" />}
            确认封禁
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------- 主组件 ---------------- */

export function SshTab({ notify, refreshTick, platform }: TabProps) {
  const isWindows = String(platform || "").toLowerCase() === "windows";
  const [sub, setSub] = React.useState<SubTab>("basic");
  const [service, setService] = React.useState<SshService | null>(null);
  const [serviceLoading, setServiceLoading] = React.useState(true);
  const [serviceError, setServiceError] = React.useState<string | null>(null);
  const [serviceBusy, setServiceBusy] = React.useState<string | null>(null);
  const [stats, setStats] = React.useState<SshStats | null>(null);

  const [confirm, setConfirm] = React.useState<ConfirmKind | null>(null);
  const [confirmBusy, setConfirmBusy] = React.useState(false);

  /* 基础设置状态 */
  const [config, setConfig] = React.useState<SshConfigResponse | null>(null);
  const [configError, setConfigError] = React.useState<string | null>(null);
  const [configLoading, setConfigLoading] = React.useState(false);
  const [passwordAuth, setPasswordAuth] = React.useState(true);
  const [pubkeyAuth, setPubkeyAuth] = React.useState(true);
  const [port, setPort] = React.useState("22");
  const [savedPort, setSavedPort] = React.useState("22");
  const [rootLogin, setRootLogin] = React.useState("yes");
  const [maxAuthTries, setMaxAuthTries] = React.useState("6");
  const [clientAlive, setClientAlive] = React.useState("0");
  const [portBusy, setPortBusy] = React.useState(false);
  const [rootPw, setRootPw] = React.useState("");
  const [showRootPw, setShowRootPw] = React.useState(false);
  const [rootPwBusy, setRootPwBusy] = React.useState(false);
  const [rootPwResult, setRootPwResult] = React.useState<{ ok: boolean; text: string } | null>(null);
  const [diffOpen, setDiffOpen] = React.useState(false);
  const [diffText, setDiffText] = React.useState("");
  const [diffMessage, setDiffMessage] = React.useState("");
  const [diffPatch, setDiffPatch] = React.useState<Record<string, unknown> | null>(null);
  const [diffBusy, setDiffBusy] = React.useState<string | null>(null);
  const [saveBusy, setSaveBusy] = React.useState(false);
  const [hardenBusy, setHardenBusy] = React.useState(false);
  const [configNotice, setConfigNotice] = React.useState<{ ok: boolean; text: string } | null>(null);

  /* SSH 安全防护（防爆破） */
  const [f2bEnabled, setF2bEnabled] = React.useState(false);
  const [f2bBusy, setF2bBusy] = React.useState(false);
  const [f2bConfigOpen, setF2bConfigOpen] = React.useState(false);
  const [f2bThreshold, setF2bThreshold] = React.useState("5");
  const [f2bMinutes, setF2bMinutes] = React.useState("10");
  const [f2bCfgBusy, setF2bCfgBusy] = React.useState(false);
  const [f2bLogsOpen, setF2bLogsOpen] = React.useState(false);

  /* 账号 */
  const [accounts, setAccounts] = React.useState<SshAccount[]>([]);
  const [accountsLoading, setAccountsLoading] = React.useState(false);
  const [accountsError, setAccountsError] = React.useState<string | null>(null);
  const [acctNewOpen, setAcctNewOpen] = React.useState(false);
  const [acctPwdUser, setAcctPwdUser] = React.useState<string | null>(null);
  const [keysUser, setKeysUser] = React.useState<string | null>(null);
  const [acctRowBusy, setAcctRowBusy] = React.useState<string | null>(null);

  /* 日志 */
  const [logStatus, setLogStatus] = React.useState<"all" | "success" | "failed">("all");
  const [logSearchInput, setLogSearchInput] = React.useState("");
  const [logQuery, setLogQuery] = React.useState("");
  const [logPage, setLogPage] = React.useState(1);
  const [logs, setLogs] = React.useState<SshLogsResponse | null>(null);
  const [logsLoading, setLogsLoading] = React.useState(false);
  const [logsError, setLogsError] = React.useState<string | null>(null);
  const [blockTarget, setBlockTarget] = React.useState<{ ip: string; reason?: string } | null>(null);

  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const LOG_PAGE_SIZE = 20;

  const applyConfigToForm = React.useCallback((c: SshConfigResponse) => {
    const v = c.values || ({} as SshConfigResponse["values"]);
    const p = Array.isArray(v.port) ? v.port[0] : v.port;
    const pStr = p !== undefined && p !== null ? String(p) : "22";
    setPort(pStr);
    setSavedPort(pStr);
    setPasswordAuth(looseBool(v.passwordAuthentication, true));
    setPubkeyAuth(looseBool(v.pubkeyAuthentication, true));
    setRootLogin(v.permitRootLogin || "yes");
    setMaxAuthTries(String(v.maxAuthTries ?? 6));
    setClientAlive(String(v.clientAliveInterval ?? 0));
  }, []);

  const loadService = React.useCallback(async () => {
    setServiceLoading(true);
    try {
      const res = await shieldApi.getSshService();
      if (!mountedRef.current) return;
      setService(res);
      setServiceError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiRequestError && err.status === 404) {
        setService(null);
        setServiceError(null);
      } else {
        setServiceError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current) setServiceLoading(false);
    }
  }, []);

  const loadStats = React.useCallback(async () => {
    try {
      const res = await shieldApi.getSshStats();
      if (mountedRef.current) setStats(res);
    } catch {
      /* 统计失败不阻塞其它功能 */
    }
  }, []);

  const loadConfig = React.useCallback(async () => {
    setConfigLoading(true);
    setConfigError(null);
    try {
      const res = await shieldApi.getSshConfig();
      if (!mountedRef.current) return;
      setConfig(res);
      applyConfigToForm(res);
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiRequestError && err.status === 404) {
        setConfigError(null);
      } else {
        setConfigError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current) setConfigLoading(false);
    }
  }, [applyConfigToForm]);

  const loadSettings = React.useCallback(async () => {
    try {
      const s = await shieldApi.getSettings();
      if (!mountedRef.current) return;
      const merged = { ...(s.settings || {}), ...s } as Record<string, unknown>;
      if (merged.ssh_block_enabled !== undefined) setF2bEnabled(looseBool(merged.ssh_block_enabled, false));
      if (merged.ssh_block_threshold !== undefined && merged.ssh_block_threshold !== null) setF2bThreshold(String(merged.ssh_block_threshold));
      if (merged.ssh_block_minutes !== undefined && merged.ssh_block_minutes !== null) setF2bMinutes(String(merged.ssh_block_minutes));
    } catch {
      /* 通用设置读取失败时静默 */
    }
  }, []);

  const loadAccounts = React.useCallback(async () => {
    setAccountsLoading(true);
    setAccountsError(null);
    try {
      const res = await shieldApi.getSshAccounts();
      if (!mountedRef.current) return;
      setAccounts(res.accounts || []);
    } catch (err) {
      if (!mountedRef.current) return;
      setAccountsError(errorMessage(err));
    } finally {
      if (mountedRef.current) setAccountsLoading(false);
    }
  }, []);

  const loadLogs = React.useCallback(async (page: number, q: string, status: "all" | "success" | "failed") => {
    setLogsLoading(true);
    setLogsError(null);
    try {
      const res = await shieldApi.getSshLogs({
        status,
        q: q || undefined,
        page,
        pageSize: LOG_PAGE_SIZE,
      });
      if (!mountedRef.current) return;
      setLogs(res);
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiRequestError && err.status === 404) {
        setLogs({ items: [], total: 0, page, pageSize: LOG_PAGE_SIZE });
      } else {
        setLogsError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current) setLogsLoading(false);
    }
  }, []);

  /* 初始加载 */
  React.useEffect(() => {
    void loadService();
    void loadStats();
    void loadConfig();
    void loadSettings();
    void loadAccounts();
  }, [loadService, loadStats, loadConfig, loadSettings, loadAccounts]);

  React.useEffect(() => {
    void loadLogs(logPage, logQuery, logStatus);
  }, [logPage, logQuery, logStatus, loadLogs]);

  /* 头部刷新 */
  const firstTickRef = React.useRef(true);
  React.useEffect(() => {
    if (firstTickRef.current) {
      firstTickRef.current = false;
      return;
    }
    void loadService();
    void loadStats();
    void loadConfig();
    void loadSettings();
    if (sub === "accounts") void loadAccounts();
    if (sub === "logs") void loadLogs(logPage, logQuery, logStatus);
  }, [refreshTick, sub, loadService, loadStats, loadConfig, loadSettings, loadAccounts, loadLogs, logPage, logQuery, logStatus]);

  /* 服务操作 */
  const doServiceAction = async (action: "start" | "stop" | "restart" | "reload") => {
    setServiceBusy(action);
    try {
      const res = await shieldApi.sshServiceAction(action, action === "stop") as { ok: boolean; active?: boolean; message?: string };
      notify(
        action === "start" ? "SSH 服务已启动" : action === "stop" ? "SSH 服务已停止" : "SSH 服务已重启",
        "success",
      );
      if (res && typeof res.active === "boolean" && service) setService({ ...service, active: res.active });
      void loadService();
    } catch (err) {
      notify(`SSH 服务操作失败：${errorMessage(err)}`, "error");
      void loadService();
    } finally {
      setServiceBusy(null);
    }
  };

  const openConfirm = (c: ConfirmKind) => setConfirm(c);

  const runConfirm = async () => {
    if (!confirm) return;
    setConfirmBusy(true);
    try {
      if (confirm.kind === "stop") {
        await doServiceAction("stop");
        setConfirm(null);
      } else if (confirm.kind === "restart") {
        await doServiceAction("restart");
        setConfirm(null);
      } else if (confirm.kind === "kick") {
        await shieldApi.sshKick({ ip: confirm.item.ip, user: confirm.item.user, confirm: true });
        notify(`已结束 ${confirm.item.user}@${confirm.item.ip} 的 SSH 会话`, "success");
        setConfirm(null);
        void loadLogs(logPage, logQuery, logStatus);
      } else if (confirm.kind === "delete-account") {
        await shieldApi.deleteSshAccount(confirm.user, { confirm: true });
        notify(`系统账号 ${confirm.user} 已删除`, "success");
        setConfirm(null);
        void loadAccounts();
      } else if (confirm.kind === "lock-account") {
        await shieldApi.patchSshAccount(confirm.user, confirm.unlock ? { unlock: true } : { lock: true });
        notify(confirm.unlock ? `已解锁账号 ${confirm.user}` : `已锁定账号 ${confirm.user}`, "success");
        setConfirm(null);
        void loadAccounts();
      }
    } catch (err) {
      notify(`操作失败：${errorMessage(err)}`, "error");
      if (confirm.kind === "lock-account" || confirm.kind === "delete-account") {
        setConfirm(null);
        void loadAccounts();
      }
    } finally {
      setConfirmBusy(false);
    }
  };

  /* 基础设置保存 */
  const buildPatch = React.useCallback((): Record<string, unknown> => {
    const p: Record<string, unknown> = {
      passwordAuthentication: passwordAuth,
      pubkeyAuthentication: pubkeyAuth,
      permitRootLogin: rootLogin,
      maxAuthTries: Number(maxAuthTries) || 6,
      clientAliveInterval: Number(clientAlive) || 0,
    };
    const pn = Number(port);
    if (Number.isInteger(pn) && pn > 0 && pn <= 65535) p.port = pn;
    return p;
  }, [passwordAuth, pubkeyAuth, rootLogin, maxAuthTries, clientAlive, port]);

  const previewPatch = async (patch: Record<string, unknown>, source: "save" | "harden") => {
    if (source === "save") setSaveBusy(true);
    else setHardenBusy(true);
    setConfigNotice(null);
    try {
      if (patch.port !== undefined) {
        const pn = Number(patch.port);
        if (!Number.isInteger(pn) || pn < 1 || pn > 65535) {
          notify("SSH 端口需为 1–65535 的整数", "error");
          return;
        }
      }
      const res: SshConfigResult = await shieldApi.putSshConfig({ ...patch, dryRun: true });
      setDiffText(res.diff || "");
      setDiffMessage(res.message || "请确认以下配置变更：");
      setDiffPatch(patch);
      setDiffOpen(true);
    } catch (err) {
      notify(`生成配置差异失败：${errorMessage(err)}`, "error");
    } finally {
      setSaveBusy(false);
      setHardenBusy(false);
    }
  };

  const applyPatch = async () => {
    if (!diffPatch) return;
    setDiffBusy("apply");
    try {
      const res = await shieldApi.putSshConfig({ ...diffPatch, dryRun: false } as Record<string, unknown>);
      const msg = res?.message || "SSH 配置已应用并重载服务";
      setDiffOpen(false);
      setDiffPatch(null);
      setConfigNotice({ ok: true, text: `${msg}${res?.backupId ? `（备份：${res.backupId}）` : ""}` });
      notify("SSH 配置已应用", "success");
      void loadConfig();
      void loadService();
      void loadStats();
      if (res?.applied) {
        const applied = res.applied as Record<string, unknown>;
        if (Array.isArray(applied.port) && applied.port[0]) setSavedPort(String(applied.port[0]));
        else if (applied.port !== undefined) setSavedPort(String(applied.port));
      }
    } catch (err) {
      const msg = errorMessage(err);
      setDiffOpen(false);
      setConfigNotice({ ok: false, text: msg });
      notify(`应用配置失败：${msg}`, "error");
    } finally {
      setDiffBusy(null);
    }
  };

  const savePortOnly = async () => {
    const pn = Number(port);
    if (!Number.isInteger(pn) || pn < 1 || pn > 65535) {
      notify("SSH 端口需为 1–65535 的整数", "error");
      return;
    }
    setPortBusy(true);
    setConfigNotice(null);
    try {
      const res = await shieldApi.putSshConfig({ port: pn });
      setSavedPort(String(pn));
      setConfigNotice({ ok: true, text: res?.message || `SSH 端口已保存为 ${pn}${res?.backupId ? `（备份：${res.backupId}）` : ""}` });
      notify(`SSH 端口已保存为 ${pn}`, "success");
      void loadConfig();
      void loadService();
    } catch (err) {
      const msg = errorMessage(err);
      setConfigNotice({ ok: false, text: msg });
      notify(`保存端口失败：${msg}`, "error");
    } finally {
      setPortBusy(false);
    }
  };

  const resetRootPassword = async () => {
    if (!rootPw) {
      notify("请输入新的 Root 密码", "error");
      return;
    }
    setRootPwBusy(true);
    setRootPwResult(null);
    try {
      await shieldApi.patchSshAccount("root", { password: rootPw });
      setRootPwResult({ ok: true, text: "Root 密码已重置。若已保存的主机记录使用 root 密码连接，请同步更新。" });
      notify("Root 密码已重置", "success");
      setRootPw("");
    } catch (err) {
      const msg = errorMessage(err);
      setRootPwResult({ ok: false, text: msg });
      notify(`重置 Root 密码失败：${msg}`, "error");
    } finally {
      setRootPwBusy(false);
    }
  };

  const handleHarden = async () => {
    const patch = {
      permitRootLogin: "prohibit-password",
      passwordAuthentication: false,
      maxAuthTries: 4,
      clientAliveInterval: 60,
    };
    await previewPatch(patch, "harden");
  };

  /* 防爆破 */
  const toggleF2b = async (next: boolean) => {
    const prev = f2bEnabled;
    setF2bEnabled(next);
    setF2bBusy(true);
    try {
      await shieldApi.putSettings({ ssh_block_enabled: next });
      notify(next ? "SSH 防爆破已开启" : "SSH 防爆破已关闭", next ? "success" : "info");
      void loadSettings();
    } catch (err) {
      setF2bEnabled(prev);
      notify(`切换 SSH 防爆破失败：${errorMessage(err)}`, "error");
    } finally {
      setF2bBusy(false);
    }
  };

  const saveF2bConfig = async () => {
    const threshold = Number(f2bThreshold);
    const minutes = Number(f2bMinutes);
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > 100) {
      notify("失败次数阈值需为 1–100 的整数", "error");
      return;
    }
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
      notify("封禁时长需为 1–1440 分钟", "error");
      return;
    }
    setF2bCfgBusy(true);
    try {
      await shieldApi.putSettings({ ssh_block_threshold: threshold, ssh_block_minutes: minutes });
      notify(`防爆破配置已保存：${minutes} 分钟内失败 ${threshold} 次即封禁`, "success");
      setF2bConfigOpen(false);
      void loadSettings();
    } catch (err) {
      notify(`保存防爆破配置失败：${errorMessage(err)}`, "error");
    } finally {
      setF2bCfgBusy(false);
    }
  };

  /* 账号行操作 */
  const toggleLock = async (a: SshAccount) => {
    const user = a.user;
    setAcctRowBusy(`lock-${user}`);
    try {
      await shieldApi.patchSshAccount(user, a.locked ? { unlock: true } : { lock: true });
      notify(a.locked ? `已解锁账号 ${user}` : `已锁定账号 ${user}`, "success");
      void loadAccounts();
    } catch (err) {
      notify(`操作失败：${errorMessage(err)}`, "error");
    } finally {
      setAcctRowBusy(null);
    }
  };

  const serviceActive = Boolean(service?.active);
  const serviceAvailable = service?.available !== false;
  const serviceName = service?.serviceName || (service ? "sshd" : "ssh");

  const statsSuccess = num(stats?.successTotal);
  const statsFailed = num(stats?.failedTotal);
  const topIps = stats?.topFailedIps || [];
  const topUsers = stats?.topFailedUsers || [];
  const logItems = logs?.items || [];
  const logTotal = num(logs?.total);
  const logPageSize = num(logs?.pageSize) || LOG_PAGE_SIZE;

  const weakReasons = checkPasswordWeak(rootPw);

  return (
    <div className="space-y-3" data-testid="shield-ssh-tab">
      {isWindows ? (
        <InfoNote tone="amber" testId="ssh-windows-note">
          当前为 Windows 宿主：SSH 服务与 sshd 配置文件读写不可用，仅支持部分只读检测。
        </InfoNote>
      ) : null}

      {/* 顶部：SSH 服务卡 + 统计 */}
      <div className="grid gap-3 lg:grid-cols-12">
        <SectionCard
          className="lg:col-span-7"
          tone="emerald"
          title="SSH 服务"
          subtitle={service?.version ? `OpenSSH ${service.version}` : "systemd 服务状态"}
          icon={<Terminal />}
          testId="ssh-service-card"
          actions={
            <>
              {serviceLoading && !service ? (
                <Loader2 className="size-4 animate-spin text-cyan-300" />
              ) : service ? (
                <>
                  <Pill tone={serviceAvailable ? (serviceActive ? "emerald" : "rose") : "amber"} testId="ssh-service-status">
                    {!serviceAvailable ? "未安装/不可用" : serviceActive ? `${serviceName} 运行中` : "已停止"}
                  </Pill>
                  <Pill tone={service.enabled ? "emerald" : "slate"} testId="ssh-service-enabled">
                    {service.enabled ? "开机自启" : "未自启"}
                  </Pill>
                </>
              ) : (
                <Pill tone="slate">未知</Pill>
              )}
            </>
          }
        >
          {serviceError ? <ErrorBanner className="mb-3" message={serviceError} onRetry={() => void loadService()} /> : null}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <span
                className={cn(
                  "relative flex size-12 shrink-0 items-center justify-center rounded-2xl border",
                  !service
                    ? "border-white/[0.1] bg-white/[0.04] text-slate-400"
                    : serviceActive
                      ? "border-emerald-400/35 bg-emerald-500/12 text-emerald-300 shadow-[0_0_24px_-10px_rgba(52,211,153,0.8)]"
                      : "border-rose-400/35 bg-rose-500/12 text-rose-300",
                )}
              >
                {serviceLoading && !service ? <Loader2 className="size-5 animate-spin" /> : serviceActive ? <ShieldCheck className="size-5" /> : <ShieldAlert className="size-5" />}
                {service ? (
                  <span className={cn("absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-[#0a1020]", serviceActive ? "bg-emerald-400" : "bg-rose-400")} />
                ) : null}
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-slate-50">{serviceName} 服务</span>
                  {service ? <Pill tone={service.enabled ? "emerald" : "amber"}>{service.enabled ? "已启用" : "未启用"}</Pill> : null}
                </div>
                <div className="mono mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-400">
                  <span>
                    当前状态：
                    <span className={serviceActive ? "text-emerald-300" : service ? "text-rose-300" : "text-slate-500"}>{service ? (serviceActive ? "运行中" : "未运行") : "未知"}</span>
                  </span>
                  {service?.port ? <span>监听端口 {service.port}</span> : null}
                  {service?.listening && service.listening.length > 0 ? <span>监听：{service.listening.join(", ")}</span> : null}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Toggle
                checked={serviceActive}
                disabled={!service || !serviceAvailable || Boolean(serviceBusy) || isWindows}
                busy={serviceBusy === "start" || serviceBusy === "stop"}
                tone="emerald"
                testId="ssh-service-toggle"
                ariaLabel="SSH 服务开关"
                onChange={(next) => {
                  if (next) {
                    void doServiceAction("start");
                  } else {
                    openConfirm({ kind: "stop" });
                  }
                }}
              />
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-8"
                disabled={!service || !serviceAvailable || Boolean(serviceBusy) || !serviceActive}
                onClick={() => openConfirm({ kind: "restart" })}
                data-testid="btn-ssh-service-restart"
              >
                {serviceBusy === "restart" ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCw className="size-3.5" />}
                重启服务
              </Button>
            </div>
          </div>
          {service && !serviceAvailable ? (
            <InfoNote tone="amber" className="mt-3">
              未检测到 sshd 服务（或当前平台不支持）。可继续查看登录日志统计，配置写操作将不可用。
            </InfoNote>
          ) : null}
          {serviceActive ? (
            <InfoNote tone="amber" className="mt-3">
              注意：停止 SSH 服务将导致无法远程连接本机。请务必确认你有本地控制台 / VNC 等恢复手段。
            </InfoNote>
          ) : null}
        </SectionCard>

        <SectionCard className="lg:col-span-5" tone="rose" title="SSH 登录统计" subtitle="成功 / 失败尝试" icon={<Users />} testId="ssh-stats-card">
          <div className="grid grid-cols-2 gap-2.5">
            <div className="rounded-xl border border-emerald-400/20 bg-emerald-500/[0.06] p-3">
              <div className="text-[11px] text-emerald-200/80">成功登录</div>
              <div className="mono mt-1 text-2xl font-semibold text-emerald-300" data-testid="ssh-stats-success">
                {statsSuccess}
              </div>
            </div>
            <div className="rounded-xl border border-rose-400/20 bg-rose-500/[0.06] p-3">
              <div className="text-[11px] text-rose-200/80">失败尝试</div>
              <div className="mono mt-1 text-2xl font-semibold text-rose-300" data-testid="ssh-stats-failed">
                {statsFailed}
              </div>
            </div>
          </div>
          <div className="mt-2.5 grid grid-cols-3 gap-2 text-center">
            {[
              { k: "今日", d: stats?.today },
              { k: "昨日", d: stats?.yesterday },
              { k: "7天", d: stats?.last7d },
            ].map((x) => (
              <div key={x.k} className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-1.5 py-2">
                <div className="text-[10.5px] text-slate-500">{x.k}</div>
                <div className="mono mt-0.5 text-[11px]">
                  <span className="text-emerald-300">{num(x.d?.success)}</span>
                  <span className="mx-0.5 text-slate-600">/</span>
                  <span className="text-rose-300">{num(x.d?.failed)}</span>
                </div>
              </div>
            ))}
          </div>
        </SectionCard>
      </div>

      {/* 子页签 */}
      <SubTabs<SubTab>
        testId="ssh-subtabs"
        value={sub}
        onChange={setSub}
        tabs={[
          { key: "basic", label: "基础设置", icon: <Settings2 />, testId: "ssh-sub-basic" },
          { key: "accounts", label: "SSH系统账号管理", icon: <Users />, testId: "ssh-sub-accounts" },
          { key: "logs", label: "SSH登录日志", icon: <History />, testId: "ssh-sub-logs" },
        ]}
      />

      {/* ============ 基础设置 ============ */}
      {sub === "basic" ? (
        <div className="space-y-3" data-testid="ssh-basic-panel">
          {configLoading && !config ? <LoadingBlock text="正在读取 sshd 配置…" /> : null}
          {configError ? <ErrorBanner message={`读取 SSH 配置失败：${configError}`} onRetry={() => void loadConfig()} testId="ssh-config-error" /> : null}
          {configNotice ? (
            <InfoNote tone={configNotice.ok ? "emerald" : "rose"} testId="ssh-basic-notice">
              {configNotice.text}
            </InfoNote>
          ) : null}

          <div className="grid gap-3 lg:grid-cols-2">
            {/* SSH 基础设置 */}
            <SectionCard
              title="SSH 基础设置"
              subtitle={config?.file ? <span className="mono">{config.file}</span> : "读写 sshd 有效配置"}
              icon={<Terminal />}
              tone="cyan"
              testId="ssh-basic-card"
              actions={
                <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={() => void loadConfig()} disabled={configLoading}>
                  <RefreshCw className={cn("size-3", configLoading && "animate-spin")} />
                  重新读取
                </Button>
              }
            >
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2.5">
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-slate-100">SSH 密码登录</div>
                    <div className="mt-0.5 text-[11px] text-slate-400">允许使用密码进行 SSH 登录</div>
                  </div>
                  <Toggle checked={passwordAuth} onChange={setPasswordAuth} testId="ssh-opt-password-auth" ariaLabel="SSH 密码登录" />
                </div>
                <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2.5">
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-slate-100">SSH 密钥登录</div>
                    <div className="mt-0.5 text-[11px] text-slate-400">允许使用密钥进行 SSH 登录</div>
                  </div>
                  <Toggle checked={pubkeyAuth} onChange={setPubkeyAuth} testId="ssh-opt-pubkey-auth" ariaLabel="SSH 密钥登录" />
                </div>
                <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2.5">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-slate-100">SSH 端口</div>
                      <div className="mt-0.5 text-[11px] text-slate-400">当前 SSH 协议所使用的端口，默认为 22</div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Input
                        type="number"
                        min={1}
                        max={65535}
                        value={port}
                        onChange={(e) => setPort(e.target.value)}
                        className="mono h-8 w-24 text-sm"
                        data-testid="ssh-opt-port"
                        aria-label="SSH 端口"
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="success"
                        className="h-8"
                        disabled={portBusy || port === "" || Number(port) === Number(savedPort)}
                        onClick={() => void savePortOnly()}
                        data-testid="btn-ssh-save-port"
                        title={Number(port) === Number(savedPort) ? "端口未变化" : "保存 SSH 端口"}
                      >
                        {portBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                        保存
                      </Button>
                    </div>
                  </div>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="MaxAuthTries（最大认证尝试次数）" htmlFor="ssh-opt-max-auth-tries" hint="建议 ≤ 4">
                    <Input
                      id="ssh-opt-max-auth-tries"
                      type="number"
                      min={1}
                      max={20}
                      value={maxAuthTries}
                      onChange={(e) => setMaxAuthTries(e.target.value)}
                      className="mono h-8 text-sm"
                      data-testid="ssh-opt-max-auth-tries"
                    />
                  </Field>
                  <Field label="ClientAliveInterval（秒）" htmlFor="ssh-opt-client-alive" hint="0 表示不发送保活；建议 60">
                    <Input
                      id="ssh-opt-client-alive"
                      type="number"
                      min={0}
                      max={3600}
                      value={clientAlive}
                      onChange={(e) => setClientAlive(e.target.value)}
                      className="mono h-8 text-sm"
                      data-testid="ssh-opt-client-alive"
                    />
                  </Field>
                </div>
              </div>
            </SectionCard>

            {/* Root 设置 */}
            <SectionCard title="Root 设置" subtitle="控制 root 登录方式与密码" icon={<KeyRound />} tone="amber" testId="ssh-root-card">
              <div className="space-y-3">
                <Field label="Root 登录设置" htmlFor="ssh-opt-root-login" hint="推荐仅允许密钥登录（prohibit-password）">
                  <NativeSelect value={rootLogin} onChange={setRootLogin} testId="ssh-opt-root-login" ariaLabel="Root 登录设置">
                    <option value="yes">yes - 可密码和密钥登录</option>
                    <option value="prohibit-password">prohibit-password - 仅密钥登录</option>
                    <option value="no">no - 禁止登录</option>
                    <option value="forced-commands-only">forced-commands-only - 仅允许强制命令</option>
                  </NativeSelect>
                </Field>
                <div className="rounded-xl border border-amber-400/25 bg-amber-500/[0.06] p-3">
                  <div className="text-xs font-medium text-amber-100">Root 密码重置</div>
                  <div className="mt-2 flex items-center gap-2">
                    <Input
                      type={showRootPw ? "text" : "password"}
                      value={rootPw}
                      onChange={(e) => setRootPw(e.target.value)}
                      placeholder="请输入新密码"
                      autoComplete="new-password"
                      data-testid="ssh-root-pw-input"
                    />
                    <Button type="button" size="icon-sm" variant="ghost" className="shrink-0" onClick={() => setShowRootPw((s) => !s)} aria-label={showRootPw ? "隐藏密码" : "显示密码"}>
                      {showRootPw ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                    </Button>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      className="shrink-0"
                      title="生成随机强密码"
                      onClick={() => {
                        setRootPw(generateStrongPassword(18));
                        setShowRootPw(true);
                      }}
                    >
                      <Sparkles className="size-4" />
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="success"
                      className="h-9 shrink-0"
                      disabled={!rootPw || rootPwBusy}
                      onClick={() => void resetRootPassword()}
                      data-testid="btn-ssh-root-pw-reset"
                    >
                      {rootPwBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                      重置
                    </Button>
                  </div>
                  <div className="mt-2 text-[10.5px] leading-relaxed text-slate-400">
                    修改后请及时保存，刷新页面会清空密码框；密码不会明文回显，也不会写入审计日志。
                  </div>
                  {rootPw && weakReasons.length > 0 ? (
                    <div className="mt-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-200" data-testid="ssh-root-pw-weak">
                      弱密码检测提示：{weakReasons.join("；")}
                    </div>
                  ) : rootPw ? (
                    <div className="mt-2 rounded-lg border border-emerald-400/25 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-200" data-testid="ssh-root-pw-ok">
                      密码强度检测通过
                    </div>
                  ) : null}
                  {rootPwResult ? (
                    <div
                      className={cn(
                        "mt-2 rounded-lg border px-2.5 py-1.5 text-[11px]",
                        rootPwResult.ok ? "border-emerald-400/25 bg-emerald-500/10 text-emerald-200" : "border-rose-400/25 bg-rose-500/10 text-rose-200",
                      )}
                      data-testid="ssh-root-pw-result"
                    >
                      {rootPwResult.text}
                    </div>
                  ) : null}
                  <div className="mt-2 text-[10.5px] text-amber-200/75">提示：修改密码会进行弱密码检测；推荐使用密钥登录，关闭密码，安全性更高。</div>
                </div>
              </div>
            </SectionCard>
          </div>

          {/* SSH 安全防护 / 防爆破 */}
          <SectionCard
            title="SSH 安全防护"
            subtitle="自动封禁恶意 IP，防御暴力破解与异常扫描"
            icon={<Shield />}
            tone="emerald"
            testId="ssh-f2b-card"
            actions={
              <>
                <Pill tone={f2bEnabled ? "emerald" : "slate"} testId="ssh-f2b-state">
                  {f2bEnabled ? "已开启" : "已关闭"}
                </Pill>
                <Toggle checked={f2bEnabled} onChange={(v) => void toggleF2b(v)} busy={f2bBusy} tone="emerald" testId="ssh-f2b-toggle" ariaLabel="SSH 安全防护开关" />
              </>
            }
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="max-w-xl text-[11.5px] leading-relaxed text-slate-400">
                开启后结合 fail2ban / 防火墙自动阻止暴力破解来源 IP；可配置失败次数阈值与封禁时长，并查看封禁日志。
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" size="sm" variant="secondary" className="h-8" onClick={() => setF2bConfigOpen(true)} data-testid="btn-ssh-f2b-config">
                  <Settings2 className="size-3.5" />
                  配置
                </Button>
                <Button type="button" size="sm" variant="outline" className="h-8" onClick={() => setF2bLogsOpen(true)} data-testid="btn-ssh-f2b-logs">
                  <History className="size-3.5" />
                  日志
                </Button>
              </div>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-3">
              <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-2">
                <span className="text-slate-500">失败阈值</span>
                <div className="mono mt-0.5 text-slate-200">{f2bThreshold} 次 / 分钟</div>
              </div>
              <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-2">
                <span className="text-slate-500">封禁时长</span>
                <div className="mono mt-0.5 text-slate-200">{f2bMinutes} 分钟</div>
              </div>
              <div className="col-span-2 rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-2 sm:col-span-1">
                <span className="text-slate-500">当前封禁</span>
                <div className="mono mt-0.5 text-rose-300">{topIps.length} 个来源（Top 失败 IP）</div>
              </div>
            </div>
          </SectionCard>

          {/* 底部保存栏 */}
          <div className="sticky bottom-0 z-10 -mx-1 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.09] bg-[#0a1022]/90 px-3 py-2.5 backdrop-blur-xl">
            <div className="text-[11px] text-slate-400">保存前会先生成配置差异预览，确认后再写入并重载 sshd。</div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8"
                disabled={hardenBusy || saveBusy}
                onClick={() => void handleHarden()}
                data-testid="btn-ssh-harden"
                title="安全加固：仅密钥登录 Root、关闭密码登录、MaxAuthTries=4、ClientAliveInterval=60"
              >
                {hardenBusy ? <Loader2 className="size-3.5 animate-spin" /> : <ShieldCheck className="size-3.5" />}
                一键加固
              </Button>
              <Button type="button" size="sm" variant="success" className="h-8" disabled={saveBusy || hardenBusy || configLoading} onClick={() => void previewPatch(buildPatch(), "save")} data-testid="btn-ssh-save">
                {saveBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                保存全部
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {/* ============ 账号管理 ============ */}
      {sub === "accounts" ? (
        <div className="space-y-3" data-testid="ssh-accounts-panel">
          <SectionCard
            title="SSH 系统账号管理"
            subtitle="查看系统用户、锁定/解锁、重置密码与管理公钥"
            icon={<Users />}
            tone="cyan"
            testId="ssh-accounts-card"
            actions={
              <>
                <Button type="button" size="sm" variant="ghost" className="h-8 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={() => void loadAccounts()} disabled={accountsLoading}>
                  <RefreshCw className={cn("size-3.5", accountsLoading && "animate-spin")} />
                  刷新
                </Button>
                <Button type="button" size="sm" variant="success" className="h-8" onClick={() => setAcctNewOpen(true)} data-testid="btn-ssh-acct-new">
                  <UserPlus className="size-3.5" />
                  新建用户
                </Button>
              </>
            }
          >
            {accountsError ? <ErrorBanner className="mb-3" message={`加载系统账号失败：${accountsError}`} onRetry={() => void loadAccounts()} /> : null}
            {accountsLoading && accounts.length === 0 ? (
              <LoadingBlock text="正在读取系统账号…" />
            ) : accounts.length === 0 ? (
              <EmptyHint icon={<Users />} title="未读取到系统账号" description="当前宿主可能不支持读取 /etc/passwd，或账号列表为空。" />
            ) : (
              <TableWrap testId="ssh-accounts-table">
                <thead>
                  <tr>
                    <Th>用户名 / 备注</Th>
                    <Th>UID</Th>
                    <Th>状态</Th>
                    <Th>密钥数</Th>
                    <Th>最近登录 / 来源</Th>
                    <Th className="text-right">操作</Th>
                  </tr>
                </thead>
                <tbody>
                  {accounts.map((a) => {
                    const user = a.user;
                    const isRoot = user === "root";
                    const sys = num(a.uid) < 1000 && !isRoot;
                    const busy = acctRowBusy === `lock-${user}`;
                    return (
                      <tr key={user} data-testid={`ssh-account-${user}`} data-locked={a.locked ? "1" : "0"} data-sudo={a.sudo ? "1" : "0"}>
                        <Td>
                          <div className="flex items-center gap-1.5">
                            <span className="mono font-medium text-slate-100">{user}</span>
                            {isRoot ? <Pill tone="violet">管理员</Pill> : null}
                            {sys ? <Pill tone="slate">系统</Pill> : null}
                          </div>
                          {a.note || a.gecos ? <div className="mt-0.5 max-w-[200px] truncate text-[10.5px] text-slate-500">{a.note || a.gecos}</div> : null}
                        </Td>
                        <Td className="mono text-slate-400">{a.uid}</Td>
                        <Td>
                          <div className="flex flex-wrap gap-1">
                            <Pill tone={a.locked ? "amber" : "emerald"}>{a.locked ? "锁定" : "正常"}</Pill>
                            {a.sudoNopasswd ? <Pill tone="rose">NOPASSWD</Pill> : a.sudo ? <Pill tone="cyan">可sudo</Pill> : null}
                            {a.loginable === false ? <Pill tone="slate">不可登录</Pill> : null}
                            {a.uid0 ? <Pill tone="rose">UID 0</Pill> : null}
                            {a.emptyPassword ? <Pill tone="rose">空密码</Pill> : null}
                            {a.weakKey ? <Pill tone="amber">弱密钥</Pill> : null}
                          </div>
                        </Td>
                        <Td className="mono text-slate-300">{num(a.keyCount)}</Td>
                        <Td>
                          <div className="mono whitespace-nowrap text-[11px] text-slate-300">{a.lastLogin ? formatTime(a.lastLogin) : "—"}</div>
                          <div className="mono text-[10.5px] text-slate-500">{a.lastFrom || "—"}</div>
                        </Td>
                        <Td>
                          <div className="flex flex-wrap justify-end gap-1">
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-7 px-2 text-[11px]"
                              onClick={() => setAcctPwdUser(user)}
                              data-testid={`btn-ssh-acct-pwd-${user}`}
                              title="重置密码"
                            >
                              <KeyRound className="size-3" />
                              改密
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-7 px-2 text-[11px]"
                              disabled={busy || isRoot}
                              onClick={() => void toggleLock(a)}
                              data-testid={`btn-ssh-acct-lock-${user}`}
                              title={isRoot ? "禁止锁定 root 账号" : a.locked ? "解锁账号" : "锁定账号"}
                            >
                              {busy ? <Loader2 className="size-3 animate-spin" /> : a.locked ? <Unlock className="size-3" /> : <Lock className="size-3" />}
                              {a.locked ? "解锁" : "锁定"}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-7 px-2 text-[11px]"
                              onClick={() => setKeysUser(user)}
                              data-testid={`btn-ssh-acct-keys-${user}`}
                              title="管理 SSH 公钥"
                            >
                              <KeyRound className="size-3" />
                              密钥
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-7 px-2 text-[11px] text-rose-300 hover:bg-rose-500/10 hover:text-rose-200"
                              disabled={isRoot || sys}
                              onClick={() => openConfirm({ kind: "delete-account", user })}
                              data-testid={`btn-ssh-acct-delete-${user}`}
                              title={isRoot ? "禁止删除 root 账号" : sys ? "禁止删除系统账号（UID < 1000）" : "删除账号"}
                            >
                              <Trash2 className="size-3" />
                              删除
                            </Button>
                          </div>
                        </Td>
                      </tr>
                    );
                  })}
                </tbody>
              </TableWrap>
            )}
            <div className="mt-3 text-[10.5px] text-slate-500">
              共 {accounts.length} 个账号。为安全起见，禁止删除 root 与 UID &lt; 1000 的系统账号；建议优先使用「锁定」而非删除。
            </div>
          </SectionCard>
        </div>
      ) : null}

      {/* ============ 登录日志 ============ */}
      {sub === "logs" ? (
        <div className="space-y-3" data-testid="ssh-logs-panel">
          {/* Top 失败 IP / 用户名 */}
          <div className="grid gap-3 lg:grid-cols-2">
            <SectionCard title="Top 失败 IP" subtitle="登录失败次数最多的来源" icon={<AlertTriangle />} tone="rose" testId="ssh-top-ips-card">
              {topIps.length === 0 ? (
                <EmptyHint title="暂无失败记录" testId="ssh-top-ips-empty" />
              ) : (
                <ul className="space-y-1.5" data-testid="ssh-top-ips">
                  {topIps.slice(0, 6).map((t, i) => (
                    <li key={`${t.ip}-${i}`} className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5 text-xs">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="mono w-4 text-right text-[10.5px] text-slate-500">{i + 1}</span>
                        <span className="mono truncate text-slate-100">{t.ip}</span>
                        <span className="mono shrink-0 rounded-full bg-rose-500/15 px-1.5 py-px text-[10.5px] text-rose-200">{num(t.count)} 次</span>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <span className="mono hidden text-[10.5px] text-slate-500 sm:inline">{t.lastAt ? formatTime(t.lastAt) : "—"}</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-6 px-2 text-[10.5px] text-rose-200 hover:border-rose-400/50 hover:text-rose-100"
                          onClick={() => setBlockTarget({ ip: t.ip, reason: "SSH 登录失败次数过多" })}
                          data-testid={`btn-ssh-top-block-${t.ip}`}
                        >
                          <Ban className="size-3" />
                          封禁
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </SectionCard>
            <SectionCard title="Top 失败用户名" subtitle="被尝试暴力破解的账号" icon={<Users />} tone="amber" testId="ssh-top-users-card">
              {topUsers.length === 0 ? (
                <EmptyHint title="暂无失败用户名记录" testId="ssh-top-users-empty" />
              ) : (
                <ul className="space-y-1.5" data-testid="ssh-top-users">
                  {topUsers.slice(0, 6).map((t, i) => (
                    <li key={`${t.user}-${i}`} className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5 text-xs">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="mono w-4 text-right text-[10.5px] text-slate-500">{i + 1}</span>
                        <span className="mono truncate text-slate-100">{t.user || "（空）"}</span>
                      </div>
                      <span className="mono shrink-0 rounded-full bg-amber-500/15 px-1.5 py-px text-[10.5px] text-amber-200">{num(t.count)} 次</span>
                    </li>
                  ))}
                </ul>
              )}
            </SectionCard>
          </div>

          <SectionCard
            title="SSH 登录日志"
            subtitle="来自 sshd 的认证成功 / 失败记录"
            icon={<History />}
            tone="cyan"
            testId="ssh-logs-card"
            actions={
              <Button type="button" size="sm" variant="ghost" className="h-8 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={() => void loadLogs(logPage, logQuery, logStatus)} disabled={logsLoading}>
                <RefreshCw className={cn("size-3.5", logsLoading && "animate-spin")} />
                刷新
              </Button>
            }
          >
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-lg border border-white/[0.08] bg-white/[0.02] p-0.5">
                {(
                  [
                    { k: "all", label: "全部", testId: "ssh-log-filter-all" },
                    { k: "success", label: "登录成功", testId: "ssh-log-filter-success" },
                    { k: "failed", label: "登录失败", testId: "ssh-log-filter-failed" },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.k}
                    type="button"
                    data-testid={f.testId}
                    data-active={logStatus === f.k ? "true" : "false"}
                    onClick={() => {
                      setLogStatus(f.k);
                      setLogPage(1);
                    }}
                    className={cn(
                      "rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-all",
                      logStatus === f.k ? "bg-cyan-500/15 text-cyan-100 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.35)]" : "text-slate-400 hover:text-slate-200",
                    )}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
              <div className="relative min-w-[180px] flex-1 sm:max-w-xs">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
                <Input
                  value={logSearchInput}
                  onChange={(e) => setLogSearchInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      setLogQuery(logSearchInput.trim());
                      setLogPage(1);
                    }
                  }}
                  placeholder="搜索 IP / 用户名，回车确认"
                  className="h-8 pl-8 text-xs"
                  data-testid="ssh-log-search"
                  aria-label="搜索 SSH 登录日志"
                />
              </div>
              {logQuery ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-8 px-2 text-[11px] text-slate-400"
                  onClick={() => {
                    setLogSearchInput("");
                    setLogQuery("");
                    setLogPage(1);
                  }}
                >
                  清除搜索
                </Button>
              ) : null}
            </div>

            {logsError ? <ErrorBanner className="mb-3" message={`加载登录日志失败：${logsError}`} onRetry={() => void loadLogs(logPage, logQuery, logStatus)} /> : null}
            {logsLoading && logItems.length === 0 ? (
              <LoadingBlock text="正在解析 SSH 登录日志…" />
            ) : logItems.length === 0 ? (
              <EmptyHint icon={<History />} title="暂无登录日志" description="未找到符合条件的 SSH 登录记录。若日志来源为 journalctl / auth.log，请确认服务有读取权限。" testId="ssh-logs-empty" />
            ) : (
              <TableWrap testId="ssh-logs-table">
                <thead>
                  <tr>
                    <Th>IP:端口</Th>
                    <Th>用户</Th>
                    <Th>状态</Th>
                    <Th>认证方式</Th>
                    <Th>时间</Th>
                    <Th className="text-right">操作</Th>
                  </tr>
                </thead>
                <tbody>
                  {logItems.map((r, idx) => (
                    <tr key={`${r.ts}-${r.ip}-${r.port}-${idx}`} data-testid={`ssh-log-row-${idx}`}>
                      <Td className="mono whitespace-nowrap text-slate-100">
                        {r.ip}
                        <span className="text-slate-500">:{r.port}</span>
                      </Td>
                      <Td className="mono text-slate-200">{r.user || "—"}</Td>
                      <Td>
                        <Pill tone={r.status === "success" ? "emerald" : "rose"} testId={`ssh-log-status-${idx}`}>
                          {statusPillText(r)}
                        </Pill>
                      </Td>
                      <Td className="whitespace-nowrap text-slate-400">{r.authMethod || "—"}</Td>
                      <Td className="mono whitespace-nowrap text-slate-400">{formatTime(r.ts)}</Td>
                      <Td>
                        <div className="flex flex-wrap justify-end gap-1">
                          {r.ip ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 px-2 text-[11px] text-rose-200 hover:border-rose-400/50 hover:text-rose-100"
                              onClick={() => setBlockTarget({ ip: r.ip, reason: `SSH ${r.status === "success" ? "异常登录" : "登录失败"}（用户 ${r.user || "未知"}）` })}
                              data-testid={`btn-ssh-log-block-${r.ip}`}
                            >
                              <Ban className="size-3" />
                              封禁
                            </Button>
                          ) : null}
                          {r.status === "success" ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-7 px-2 text-[11px] text-amber-200 hover:bg-amber-500/10"
                              onClick={() => openConfirm({ kind: "kick", idx, item: r })}
                              data-testid={`btn-ssh-log-kick-${idx}`}
                              data-pid={r.port}
                              title="结束该登录会话"
                            >
                              <LogOut className="size-3" />
                              踢下线
                            </Button>
                          ) : null}
                        </div>
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </TableWrap>
            )}

            <div className="mt-3">
              <Pagination
                page={logPage}
                pageSize={logPageSize}
                total={logTotal}
                onPage={(p) => setLogPage(p)}
                testIdPrefix="ssh-log-page"
                prevTestId="btn-ssh-log-prev"
                nextTestId="btn-ssh-log-next"
                pageTestId="ssh-log-page"
                disabled={logsLoading}
              />
            </div>
          </SectionCard>
        </div>
      ) : null}

      {/* ============ 弹窗们 ============ */}
      <ConfirmDialog
        open={Boolean(confirm)}
        onOpenChange={(v) => (!v && !confirmBusy ? setConfirm(null) : undefined)}
        title={
          confirm?.kind === "stop"
            ? "停止 SSH 服务？"
            : confirm?.kind === "restart"
              ? "重启 SSH 服务？"
              : confirm?.kind === "kick"
                ? "强制踢下线？"
                : confirm?.kind === "delete-account"
                  ? `删除系统账号 ${confirm.user}？`
                  : confirm?.kind === "lock-account"
                    ? confirm.unlock
                      ? `解锁账号 ${confirm.user}？`
                      : `锁定账号 ${confirm.user}？`
                    : ""
        }
        description={
          confirm?.kind === "stop" ? (
            "停止后所有新的 SSH 连接将被拒绝，可能无法远程管理服务器。请确认你有本地控制台 / VNC 等恢复手段。"
          ) : confirm?.kind === "restart" ? (
            `将执行 systemctl restart ${serviceName}，已有连接可能短暂中断，新连接会立即恢复。`
          ) : confirm?.kind === "kick" ? (
            <>
              将结束来自 <span className="mono text-slate-200">{confirm.item.ip}:{confirm.item.port}</span> 的用户{" "}
              <span className="mono text-slate-200">{confirm.item.user}</span> 的 SSH 会话。
            </>
          ) : confirm?.kind === "delete-account" ? (
            <>
              将删除系统账号 <span className="mono text-slate-200">{confirm.user}</span>（不会删除其家目录数据）。该操作不可恢复。
            </>
          ) : confirm?.kind === "lock-account" ? (
            confirm.unlock ? (
              <>解锁后该用户可重新使用密码登录。</>
            ) : (
              <>锁定后该用户将无法使用密码登录，但已建立的会话和密钥登录不受影响。</>
            )
          ) : undefined
        }
        confirmText={confirm?.kind === "stop" ? "确认停止" : confirm?.kind === "restart" ? "确认重启" : confirm?.kind === "kick" ? "踢下线" : confirm?.kind === "delete-account" ? "删除账号" : "确认"}
        busy={confirmBusy}
        onConfirm={runConfirm}
        dialogTestId="ssh-confirm-dialog"
        confirmTestId="btn-ssh-confirm"
        cancelTestId="btn-ssh-confirm-cancel"
      />

      {/* Diff 预览 */}
      <Dialog open={diffOpen} onOpenChange={(v) => (!diffBusy ? setDiffOpen(v) : undefined)}>
        <DialogContent className="max-w-2xl" data-testid="ssh-diff-dialog">
          <DialogHeader>
            <div className="flex items-center gap-2.5">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-cyan-400/30 bg-cyan-500/12 text-cyan-300">
                <FileKey2 className="size-4" />
              </span>
              <div>
                <DialogTitle>SSH 配置变更预览</DialogTitle>
                <DialogDescription>{diffMessage || "确认以下配置差异后应用，写入前会自动备份并校验 sshd 配置。"}</DialogDescription>
              </div>
            </div>
          </DialogHeader>
          <DialogBody className="space-y-2">
            <DiffView diff={diffText} testId="ssh-diff-content" />
            <InfoNote tone="amber">
              应用后将写入 {config?.dropIn || "sshd_config.d 托管片段"}，校验通过后重载 SSH 服务；若失败会自动回滚。禁用密码登录前请确保已配置可用的 SSH 公钥。
            </InfoNote>
          </DialogBody>
          <DialogFooter>
            <Button type="button" size="sm" variant="outline" onClick={() => setDiffOpen(false)} disabled={Boolean(diffBusy)} data-testid="btn-ssh-diff-cancel">
              取消
            </Button>
            <Button type="button" size="sm" variant="success" onClick={() => void applyPatch()} disabled={Boolean(diffBusy)} data-testid="btn-ssh-diff-apply">
              {diffBusy === "apply" ? <Loader2 className="size-3.5 animate-spin" /> : <CheckCircle2 className="size-3.5" />}
              确认应用
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 防爆破配置 */}
      <Dialog open={f2bConfigOpen} onOpenChange={setF2bConfigOpen}>
        <DialogContent className="max-w-md" data-testid="ssh-f2b-config-dialog">
          <DialogHeader>
            <DialogTitle>SSH 防爆破配置</DialogTitle>
            <DialogDescription>设置触发自动封禁的失败次数阈值与封禁时长。</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Field label="失败次数阈值（次 / 分钟）" htmlFor="ssh-block-threshold" hint="同一 IP 在时间窗口内失败达到该次数即触发封禁（1–100）">
              <Input id="ssh-block-threshold" type="number" min={1} max={100} value={f2bThreshold} onChange={(e) => setF2bThreshold(e.target.value)} className="mono" data-testid="ssh-block-threshold" />
            </Field>
            <Field label="封禁时长（分钟）" htmlFor="ssh-block-minutes" hint="自动封禁持续时间（1–1440）">
              <Input id="ssh-block-minutes" type="number" min={1} max={1440} value={f2bMinutes} onChange={(e) => setF2bMinutes(e.target.value)} className="mono" data-testid="ssh-block-minutes" />
            </Field>
          </div>
          <DialogFooter>
            <Button type="button" size="sm" variant="outline" onClick={() => setF2bConfigOpen(false)} disabled={f2bCfgBusy}>
              取消
            </Button>
            <Button type="button" size="sm" variant="success" onClick={() => void saveF2bConfig()} disabled={f2bCfgBusy} data-testid="btn-ssh-f2b-config-save">
              {f2bCfgBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
              保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <BlocksDialog open={f2bLogsOpen} onOpenChange={setF2bLogsOpen} notify={notify} />

      <AccountDialog
        open={acctNewOpen}
        onOpenChange={setAcctNewOpen}
        notify={notify}
        onCreated={() => {
          if (sub !== "accounts") setSub("accounts");
          void loadAccounts();
        }}
      />

      {acctPwdUser ? <PasswordDialog open={Boolean(acctPwdUser)} onOpenChange={(v) => (!v ? setAcctPwdUser(null) : undefined)} user={acctPwdUser} notify={notify} /> : null}

      {keysUser ? (
        <KeysDialog
          open={Boolean(keysUser)}
          onOpenChange={(v) => {
            if (!v) {
              setKeysUser(null);
              void loadAccounts();
            }
          }}
          user={keysUser}
          notify={notify}
        />
      ) : null}

      <BlockIpDialog
        open={Boolean(blockTarget)}
        onOpenChange={(v) => (!v ? setBlockTarget(null) : undefined)}
        ip={blockTarget?.ip || ""}
        reason={blockTarget?.reason}
        notify={notify}
        onDone={() => {
          void loadLogs(logPage, logQuery, logStatus);
          void loadStats();
        }}
      />
    </div>
  );
}

export default SshTab;
