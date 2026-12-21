"use client";

import * as React from "react";
import {
  AlertTriangle,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
  UserPlus,
  Users,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  type ConnCtx,
  type DatabaseInfo,
  type DatabasesResponse,
  type NotifyType,
  type UserInfo,
  type UsersResponse,
  ctxQuery,
  dbRequest,
  engineLabel,
  errMsg,
  isSystemUser,
  passwordStrength,
  selectClass,
} from "./types";

export function UsersTab({
  ctx,
  refreshTick,
  onNotify,
  favoriteDb,
}: {
  ctx: ConnCtx;
  refreshTick: number;
  onNotify: (msg: string, type?: NotifyType) => void;
  favoriteDb?: string;
}) {
  const [users, setUsers] = React.useState<UserInfo[]>([]);
  const [databases, setDatabases] = React.useState<DatabaseInfo[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [tick, setTick] = React.useState(0);
  const aliveRef = React.useRef(true);
  React.useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [uRes, dRes] = await Promise.all([
        dbRequest<UsersResponse>("GET", `/users${ctxQuery(ctx)}`),
        dbRequest<DatabasesResponse>("GET", `/databases${ctxQuery(ctx)}`).catch(() => null),
      ]);
      if (!aliveRef.current) return;
      setUsers(uRes.users || []);
      setDatabases(dRes?.databases || []);
    } catch (err) {
      if (!aliveRef.current) return;
      setError(errMsg(err));
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, [ctx.hostId, ctx.engine, ctx.sid]);

  React.useEffect(() => {
    void load();
  }, [load, refreshTick, tick]);

  /* ------------------------------ 新建用户 ------------------------------ */
  const [createOpen, setCreateOpen] = React.useState(false);
  const [username, setUsername] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [showPw, setShowPw] = React.useState(false);
  const [privileges, setPrivileges] = React.useState<"all" | "readonly" | "custom">("all");
  const [database, setDatabase] = React.useState("");
  const [mysqlHost, setMysqlHost] = React.useState("%");
  const [createError, setCreateError] = React.useState("");
  const [creating, setCreating] = React.useState(false);

  const openCreate = () => {
    setUsername("");
    setPassword("");
    setShowPw(false);
    setPrivileges("all");
    const preferred = favoriteDb && databases.some((d) => d.name === favoriteDb) ? favoriteDb : (databases.find((d) => !d.isSystem)?.name || "");
    setDatabase(preferred);
    setMysqlHost("%");
    setCreateError("");
    setCreateOpen(true);
  };

  const strength = passwordStrength(password);

  const submitCreate = async () => {
    if (creating) return;
    const u = username.trim();
    if (!u) {
      setCreateError("请输入用户名");
      return;
    }
    if (password.length < 8) {
      setCreateError("密码长度至少为 8 个字符");
      return;
    }
    setCreating(true);
    setCreateError("");
    try {
      await dbRequest("POST", "/users/create", {
        hostId: ctx.hostId,
        engine: ctx.engine,
        sid: ctx.sid,
        username: u,
        password,
        privileges,
        database: database || undefined,
        host: ctx.engine === "mysql" ? mysqlHost : undefined,
      });
      setCreateOpen(false);
      setPassword("");
      onNotify(`用户「${u}」创建成功`, "success");
      setTick((t) => t + 1);
    } catch (err) {
      setCreateError(errMsg(err));
    } finally {
      setCreating(false);
    }
  };

  /* ------------------------------ 修改密码 ------------------------------ */
  const [pwTarget, setPwTarget] = React.useState<UserInfo | null>(null);
  const [newPw, setNewPw] = React.useState("");
  const [showNewPw, setShowNewPw] = React.useState(false);
  const [pwError, setPwError] = React.useState("");
  const [pwSaving, setPwSaving] = React.useState(false);

  const submitPassword = async () => {
    if (!pwTarget || pwSaving) return;
    if (newPw.length < 8) {
      setPwError("新密码长度至少为 8 个字符");
      return;
    }
    setPwSaving(true);
    setPwError("");
    try {
      await dbRequest("POST", "/users/password", {
        hostId: ctx.hostId,
        engine: ctx.engine,
        sid: ctx.sid,
        username: pwTarget.name,
        host: pwTarget.host,
        password: newPw,
      });
      onNotify(`已修改用户「${pwTarget.name}」的密码`, "success");
      setPwTarget(null);
      setNewPw("");
    } catch (err) {
      setPwError(errMsg(err));
    } finally {
      setPwSaving(false);
    }
  };

  /* ------------------------------ 删除用户 ------------------------------ */
  const [dropTarget, setDropTarget] = React.useState<UserInfo | null>(null);
  const [dropError, setDropError] = React.useState("");
  const [dropping, setDropping] = React.useState(false);

  const confirmDrop = async () => {
    if (!dropTarget || dropping) return;
    setDropping(true);
    setDropError("");
    try {
      await dbRequest("POST", "/users/drop", {
        hostId: ctx.hostId,
        engine: ctx.engine,
        sid: ctx.sid,
        username: dropTarget.name,
        host: dropTarget.host,
        confirm: true,
      });
      onNotify(`用户「${dropTarget.name}」已删除`, "success");
      setDropTarget(null);
      setTick((t) => t + 1);
    } catch (err) {
      setDropError(errMsg(err));
    } finally {
      setDropping(false);
    }
  };

  if (loading && users.length === 0 && !error) {
    return (
      <div className="glass-subtle flex min-h-[220px] items-center justify-center gap-2 rounded-2xl text-sm text-slate-400" data-testid="db-users-loading">
        <Loader2 className="size-4 animate-spin text-cyan-300" />
        正在读取用户列表…
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="db-users-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-violet-400/25 bg-violet-400/[0.08] px-2.5 py-1 text-[11px] text-violet-200">
            <Users className="size-3.5" />
            {engineLabel(ctx.engine)} 用户
          </span>
          <span>
            共 <span className="mono font-semibold text-slate-200">{users.length}</span> 个用户
          </span>
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" variant="secondary" onClick={() => setTick((t) => t + 1)} disabled={loading} data-testid="btn-db-users-refresh">
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            刷新
          </Button>
          <Button type="button" size="sm" onClick={openCreate} data-testid="btn-db-create-user">
            <UserPlus className="size-3.5" />
            新建用户
          </Button>
        </div>
      </div>

      {error ? (
        <div className="flex items-start gap-2.5 rounded-xl border border-rose-400/30 bg-rose-500/[0.08] px-3.5 py-3 text-xs text-rose-100" data-testid="db-users-error">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-rose-300" />
          <div className="min-w-0 flex-1">
            <div className="break-words font-medium">加载用户列表失败：{error}</div>
            <Button type="button" size="sm" variant="secondary" className="mt-2 h-7" onClick={() => void load()}>
              <RefreshCw className="size-3.5" />
              重试
            </Button>
          </div>
        </div>
      ) : users.length === 0 ? (
        <div className="glass-subtle flex min-h-[200px] flex-col items-center justify-center gap-2 rounded-2xl text-center" data-testid="db-users-empty">
          <Users className="size-8 text-slate-600" />
          <div className="text-sm font-medium text-slate-200">暂无用户</div>
          <div className="max-w-sm text-xs text-slate-500">点击「新建用户」创建数据库账户并授权。</div>
        </div>
      ) : (
        <div className="glass-subtle overflow-hidden rounded-2xl">
          <div className="hidden grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_150px_190px] gap-2 border-b border-white/[0.06] px-4 py-2 text-[11px] uppercase tracking-wider text-slate-500 md:grid">
            <span>用户</span>
            <span>属性</span>
            <span>登录 / 密码</span>
            <span className="text-right">操作</span>
          </div>
          <div className="divide-y divide-white/[0.05]">
            {users.map((u) => {
              const sys = u.system || isSystemUser(ctx.engine, u.name);
              const key = `${u.name}@${u.host || ""}`;
              return (
                <div
                  key={key}
                  data-testid={`db-user-row-${u.name}`}
                  data-host={u.host || ""}
                  data-system={sys ? "true" : "false"}
                  className="grid grid-cols-1 gap-2 px-4 py-3 transition-colors hover:bg-white/[0.03] md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_150px_190px] md:items-center"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span
                      className={cn(
                        "flex size-8 shrink-0 items-center justify-center rounded-lg border",
                        u.isAdmin ? "border-amber-400/25 bg-amber-400/10 text-amber-300" : "border-violet-400/20 bg-violet-400/[0.08] text-violet-300",
                      )}
                    >
                      {u.isAdmin ? <Shield className="size-3.5" /> : <Users className="size-3.5" />}
                    </span>
                    <div className="min-w-0">
                      <div className="mono flex flex-wrap items-center gap-1.5 truncate text-[13px] font-medium text-slate-100">
                        {u.name}
                        {u.host ? <span className="text-[11px] font-normal text-slate-500">@{u.host}</span> : null}
                      </div>
                      <div className="truncate text-[11px] text-slate-500">{ctx.engine === "postgresql" ? "PostgreSQL 角色" : "MySQL 账户"}</div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {u.isAdmin ? <Badge variant="warning" className="px-1.5 py-0 text-[10px]">管理员</Badge> : null}
                    {sys ? <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">系统</Badge> : null}
                    {u.canCreateDb ? <Badge variant="info" className="px-1.5 py-0 text-[10px]">CREATEDB</Badge> : null}
                    {!u.isAdmin && !sys && !u.canCreateDb ? <span className="text-[11px] text-slate-500">普通用户</span> : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                    <span className={cn("inline-flex items-center gap-1", u.canLogin ? "text-emerald-300" : "text-slate-500")}>
                      <span className={cn("size-1.5 rounded-full", u.canLogin ? "bg-emerald-400" : "bg-slate-600")} />
                      {u.canLogin ? "可登录" : "不可登录"}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <KeyRound className="size-3" />
                      {u.passwordSet ? "已设密码" : "无密码"}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 md:justify-end">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      className="h-7 gap-1 px-2 text-[11px]"
                      disabled={sys}
                      title={sys ? "系统用户禁止修改密码" : "修改密码"}
                      onClick={() => {
                        setPwTarget(u);
                        setNewPw("");
                        setShowNewPw(false);
                        setPwError("");
                      }}
                      data-testid={`btn-db-user-password-${u.name}`}
                    >
                      <KeyRound className="size-3.5" />
                      改密码
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 gap-1 px-2 text-[11px] text-rose-300/80 hover:bg-rose-500/10 hover:text-rose-200"
                      disabled={sys}
                      title={sys ? "系统用户禁止删除" : "删除用户"}
                      onClick={() => {
                        setDropError("");
                        setDropTarget(u);
                      }}
                      data-testid={`btn-db-user-drop-${u.name}`}
                    >
                      <Trash2 className="size-3.5" />
                      删除
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 新建用户对话框 */}
      <Dialog open={createOpen} onOpenChange={(o) => !creating && setCreateOpen(o)}>
        <DialogContent className="max-w-lg" data-testid="db-create-user-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <span className="flex size-8 items-center justify-center rounded-lg border border-violet-400/25 bg-violet-400/10 text-violet-300">
                <UserPlus className="size-4" />
              </span>
              新建用户
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3.5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="db-user-username">用户名 *</Label>
                <Input
                  id="db-user-username"
                  data-testid="input-db-username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="例如 nebula_user"
                  className="mono"
                  autoFocus
                />
              </div>
              {ctx.engine === "mysql" ? (
                <div className="space-y-1.5">
                  <Label htmlFor="db-user-host">允许主机</Label>
                  <select
                    id="db-user-host"
                    className={cn(selectClass, "mono")}
                    value={mysqlHost}
                    onChange={(e) => setMysqlHost(e.target.value)}
                    data-testid="select-db-user-host"
                  >
                    <option value="%">%（任意主机）</option>
                    <option value="localhost">localhost（仅本机）</option>
                  </select>
                </div>
              ) : null}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="db-user-password">密码 *（至少 8 位）</Label>
              <div className="relative">
                <Input
                  id="db-user-password"
                  data-testid="input-db-user-password"
                  type={showPw ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="至少 8 位，不能包含反斜杠或换行"
                  className="mono pr-10"
                  autoComplete="new-password"
                />
                <button
                  type="button"
                  onClick={() => setShowPw((s) => !s)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 hover:bg-white/10 hover:text-slate-200"
                  aria-label={showPw ? "隐藏密码" : "显示密码"}
                  data-testid="btn-db-toggle-password"
                >
                  {showPw ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                </button>
              </div>
              <div className="flex items-center gap-2 text-[11px]" data-testid="db-password-strength">
                <div className="flex flex-1 gap-1">
                  {[0, 1, 2].map((i) => (
                    <span
                      key={i}
                      className={cn(
                        "h-1 flex-1 rounded-full transition-colors",
                        strength.score > i ? (strength.score === 1 ? "bg-rose-400" : strength.score === 2 ? "bg-amber-400" : "bg-emerald-400") : "bg-white/10",
                      )}
                    />
                  ))}
                </div>
                <span className={strength.tone}>{strength.label}</span>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="db-user-privileges">权限</Label>
                <select
                  id="db-user-privileges"
                  className={selectClass}
                  value={privileges}
                  onChange={(e) => setPrivileges(e.target.value as "all" | "readonly" | "custom")}
                  data-testid="select-db-user-privileges"
                >
                  <option value="all">全部权限</option>
                  <option value="readonly">只读</option>
                  <option value="custom">自定义（连接 + 基本使用）</option>
                </select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="db-user-database">数据库</Label>
                <select
                  id="db-user-database"
                  className={cn(selectClass, "mono")}
                  value={database}
                  onChange={(e) => setDatabase(e.target.value)}
                  data-testid="select-db-user-database"
                >
                  <option value="">（不指定数据库）</option>
                  {databases.map((d) => (
                    <option key={d.name} value={d.name}>
                      {d.name}
                      {d.isSystem ? "（系统库）" : ""}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="rounded-lg border border-white/[0.07] bg-white/[0.02] px-3 py-2 text-[11px] leading-relaxed text-slate-500">
              {ctx.engine === "postgresql"
                ? privileges === "readonly"
                  ? "只读授权：连接数据库 + public schema USAGE + 现有及未来表 SELECT。"
                  : privileges === "custom"
                    ? "自定义授权：仅授予数据库连接与 public schema USAGE 权限。"
                    : database
                      ? "全部权限：数据库 ALL PRIVILEGES + public schema 表/序列全部权限。"
                      : "未指定数据库时将授予 CREATEDB / CREATEROLE 全局权限。"
                : privileges === "readonly"
                  ? "只读授权：GRANT SELECT ON <库>.*"
                  : privileges === "custom"
                    ? "自定义授权：GRANT SELECT, INSERT, UPDATE, DELETE ON <库>.*"
                    : "全部权限：GRANT ALL PRIVILEGES ON <库>.*（未指定数据库时为 *.*）"}
              ；密码仅通过 stdin 传入，不写入审计、不返回前端。
            </div>
            {createError ? (
              <div data-testid="db-create-user-error" className="flex items-start gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span className="break-words">{createError}</span>
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)} disabled={creating} data-testid="btn-db-create-user-cancel">
              取消
            </Button>
            <Button type="button" variant="violet" onClick={() => void submitCreate()} disabled={creating} data-testid="btn-db-create-user-submit">
              {creating ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
              创建用户
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 修改密码对话框 */}
      <Dialog open={Boolean(pwTarget)} onOpenChange={(o) => !pwSaving && setPwTarget(o ? pwTarget : null)}>
        <DialogContent className="max-w-md" data-testid="db-user-password-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <span className="flex size-8 items-center justify-center rounded-lg border border-amber-400/25 bg-amber-400/10 text-amber-300">
                <KeyRound className="size-4" />
              </span>
              修改密码
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <div className="text-xs text-slate-400">
              用户：<span className="mono font-medium text-slate-100">{pwTarget?.name}</span>
              {pwTarget?.host ? <span className="mono text-slate-500">@{pwTarget.host}</span> : null}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="db-new-password">新密码 *（至少 8 位）</Label>
              <div className="relative">
                <Input
                  id="db-new-password"
                  data-testid="input-db-new-password"
                  type={showNewPw ? "text" : "password"}
                  value={newPw}
                  onChange={(e) => setNewPw(e.target.value)}
                  placeholder="输入新密码"
                  className="mono pr-10"
                  autoComplete="new-password"
                />
                <button
                  type="button"
                  onClick={() => setShowNewPw((s) => !s)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 hover:bg-white/10 hover:text-slate-200"
                  aria-label={showNewPw ? "隐藏密码" : "显示密码"}
                >
                  {showNewPw ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                </button>
              </div>
            </div>
            {pwError ? (
              <div data-testid="db-user-password-error" className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                {pwError}
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setPwTarget(null)} disabled={pwSaving} data-testid="btn-db-user-password-cancel">
              取消
            </Button>
            <Button type="button" onClick={() => void submitPassword()} disabled={pwSaving} data-testid="btn-db-user-password-submit">
              {pwSaving ? <Loader2 className="size-3.5 animate-spin" /> : <KeyRound className="size-3.5" />}
              保存新密码
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除用户确认框 */}
      <Dialog open={Boolean(dropTarget)} onOpenChange={(o) => !dropping && setDropTarget(o ? dropTarget : null)}>
        <DialogContent className="max-w-md" data-testid="db-user-drop-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base text-rose-100">
              <span className="flex size-8 items-center justify-center rounded-lg border border-rose-400/30 bg-rose-500/10 text-rose-300">
                <Trash2 className="size-4" />
              </span>
              删除用户
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3 text-sm text-slate-300">
            <p>
              确定要删除用户{" "}
              <span className="mono font-semibold text-rose-200">
                {dropTarget?.name}
                {dropTarget?.host ? `@${dropTarget.host}` : ""}
              </span>{" "}
              吗？
            </p>
            <div className="rounded-lg border border-rose-400/25 bg-rose-500/[0.07] px-3 py-2 text-xs text-rose-200/90">
              删除后该用户将无法登录数据库；若其仍拥有数据库对象或权限，删除可能失败。
            </div>
            {dropError ? (
              <div data-testid="db-user-drop-error" className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                {dropError}
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setDropTarget(null)} disabled={dropping} data-testid="btn-db-user-drop-cancel">
              取消
            </Button>
            <Button type="button" variant="destructive" onClick={() => void confirmDrop()} disabled={dropping} data-testid="btn-db-user-drop-confirm">
              {dropping ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
