"use client";

import * as React from "react";
import { AlertCircle, Eye, EyeOff, Loader2, Lock, ShieldCheck, Terminal, User } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, ApiRequestError, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useSystemPublicSettings } from "@/lib/system-settings";

export interface LoginScreenProps {
  /** 首次启动生成密码时显示提示（服务端 /api/auth/me 的 firstRunHint 或 URL ?firstRun=1） */
  firstRunHint?: boolean;
  /** 登录成功回调 */
  onSuccess: (user: { name: string; role: string }, opts?: { passwordExpired?: boolean }) => void;
}

interface LoginResponse {
  ok: boolean;
  user: { name: string; role: string };
  expiresAt?: string;
  passwordExpired?: boolean;
  totpRequired?: boolean;
  totp?: boolean;
  loginHint?: { ip?: string; location?: string; note?: string };
}

export function LoginScreen({ firstRunHint = false, onSuccess }: LoginScreenProps) {
  const publicSettings = useSystemPublicSettings();
  const [username, setUsername] = React.useState("admin");
  const [password, setPassword] = React.useState("");
  const [totp, setTotp] = React.useState("");
  const [totpRequired, setTotpRequired] = React.useState(false);
  const [loginHint, setLoginHint] = React.useState<{ ip?: string; location?: string; note?: string } | null>(null);
  const [showPassword, setShowPassword] = React.useState(false);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [retryAfter, setRetryAfter] = React.useState(0);
  const usernameRef = React.useRef<HTMLInputElement | null>(null);
  const passwordRef = React.useRef<HTMLInputElement | null>(null);

  const urlHint = React.useMemo(() => {
    try {
      return new URLSearchParams(window.location.search).get("firstRun") === "1";
    } catch {
      return false;
    }
  }, []);

  React.useEffect(() => {
    const t = window.setTimeout(() => {
      if (username.trim() === "admin") passwordRef.current?.focus();
      else usernameRef.current?.focus();
    }, 80);
    return () => window.clearTimeout(t);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // 429 倒计时
  React.useEffect(() => {
    if (retryAfter <= 0) return;
    const t = window.setInterval(() => setRetryAfter((s) => Math.max(0, s - 1)), 1000);
    return () => window.clearInterval(t);
  }, [retryAfter]);

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (loading) return;
    if (!username.trim()) {
      setError("请输入用户名");
      usernameRef.current?.focus();
      return;
    }
    if (!password) {
      setError("请输入密码");
      passwordRef.current?.focus();
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await api<LoginResponse>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ username: username.trim(), password, ...(totpRequired || totp ? { totp: totp.trim() } : {}) }),
      });
      setPassword("");
      setTotp("");
      if (res.loginHint && publicSettings.general.loginLocationHint) {
        setLoginHint(res.loginHint);
        toast.info(`登录 IP：${res.loginHint.ip || "未知"}`, { description: res.loginHint.note || "未启用 GeoIP 归属地库" });
      }
      onSuccess(res.user || { name: username.trim(), role: "admin" }, { passwordExpired: Boolean(res.passwordExpired) });
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 429) {
        setError(err.message);
        const m = /(\d+)\s*秒/.exec(err.message);
        setRetryAfter(m ? Number(m[1]) : 60);
      } else if (err instanceof ApiRequestError && err.status === 401) {
        // 动态口令相关错误显示服务端中文信息；其余保持“用户名或密码错误”
        if (/动态口令/.test(err.message)) {
          setTotpRequired(true);
          setError(err.message);
        } else {
          setError("用户名或密码错误");
        }
      } else {
        setError(errorMessage(err));
      }
      setPassword("");
      passwordRef.current?.focus();
    } finally {
      setLoading(false);
    }
  };

  // 密码已提交后若服务端要求动态口令：在错误提示里包含 totpRequired 时展示验证码输入框。
  // 由于 api() 不暴露响应体，这里在 401 且错误信息含“动态口令”时切换；另提供手填入口。
  void totpRequired;

  return (
    <div
      className="relative flex min-h-screen w-full items-center justify-center overflow-hidden px-4 py-8"
      data-testid="login-screen"
    >
      {/* 氛围背景 */}
      <div className="app-backdrop" aria-hidden />
      <div className="grid-bg pointer-events-none fixed inset-0 z-0" aria-hidden />
      <div className="noise-overlay pointer-events-none fixed inset-0 z-0" aria-hidden />
      <div
        className="pointer-events-none fixed left-1/2 top-1/2 z-0 h-[520px] w-[520px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-cyan-500/10 blur-[120px] sm:h-[640px] sm:w-[640px]"
        aria-hidden
      />

      <div className="relative z-10 w-full max-w-[420px]">
        {/* 品牌 */}
        <div className="mb-7 flex flex-col items-center text-center">
          <div className="mb-4 flex items-center gap-3">
            <div className="brand-mark size-12 overflow-hidden">
              {publicSettings.ui.logo ? (
                <img src={publicSettings.ui.logo} alt="Logo" className="size-full object-contain p-1" data-testid="login-logo" />
              ) : (
                <>
                  <Terminal className="size-6 text-white" strokeWidth={2.3} />
                  <span className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full bg-emerald-400 ring-2 ring-[#060a16]" />
                </>
              )}
            </div>
            <div className="text-left leading-tight">
              {publicSettings.general.alias ? (
                <div className="text-gradient text-2xl font-bold tracking-wide" data-testid="login-alias">
                  {publicSettings.general.alias}
                </div>
              ) : (
                <div className="flex items-baseline gap-2">
                  <span className="text-gradient text-2xl font-bold tracking-[0.18em]">NEBULA</span>
                  <span className="text-sm font-medium tracking-[0.22em] text-slate-400">CONSOLE</span>
                </div>
              )}
              <div className="mt-1 text-[11px] tracking-wide text-slate-500" data-testid="login-menu-title">
                {publicSettings.general.menuTitle || "星云 · SSH 终端管理控制台"}
              </div>
            </div>
          </div>
          <div className="inline-flex items-center gap-1.5 rounded-full border border-cyan-400/20 bg-cyan-400/[0.06] px-3 py-1 text-[11px] text-cyan-200/90">
            <ShieldCheck className="size-3.5" />
            <span>安全登录 · 单用户管理员账户</span>
          </div>
        </div>

        {/* 登录卡片 */}
        <div className="glass-panel glow-border rounded-2xl p-6 sm:p-7">
          <div className="mb-5">
            <h1 className="text-lg font-semibold tracking-tight text-slate-50">登录控制台</h1>
            <p className="mt-1 text-xs text-slate-400">请输入管理员账户凭据以继续访问 NEBULA Console。</p>
          </div>

          {firstRunHint || urlHint ? (
            <div
              className="mb-4 flex items-start gap-2 rounded-lg border border-amber-400/25 bg-amber-400/[0.07] px-3 py-2.5 text-[12px] leading-relaxed text-amber-200/90"
              data-testid="login-first-run-hint"
            >
              <ShieldCheck className="mt-0.5 size-4 shrink-0 text-amber-300" />
              <span>
                首次启动密码见服务启动日志或 <code className="mono rounded bg-black/30 px-1 py-0.5 text-[11px] text-amber-100">data/initial-admin-password.txt</code>
                ，首次登录后请尽快修改密码。
              </span>
            </div>
          ) : null}

          <form onSubmit={submit} className="space-y-4" noValidate>
            <div className="space-y-1.5">
              <Label htmlFor="login-username" className="text-xs text-slate-300">
                用户名
              </Label>
              <div className="relative">
                <User className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-500" />
                <Input
                  id="login-username"
                  ref={usernameRef}
                  data-testid="input-login-username"
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={username}
                  onChange={(e) => {
                    setUsername(e.target.value);
                    if (error) setError(null);
                  }}
                  placeholder="admin"
                  className="h-11 pl-9 text-[15px]"
                  disabled={loading}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="login-password" className="text-xs text-slate-300">
                密码
              </Label>
              <div className="relative">
                <Lock className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-500" />
                <Input
                  id="login-password"
                  ref={passwordRef}
                  data-testid="input-login-password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (error) setError(null);
                  }}
                  placeholder="请输入密码"
                  className="h-11 pl-9 pr-10 text-[15px]"
                  disabled={loading}
                />
                <button
                  type="button"
                  tabIndex={-1}
                  onClick={() => setShowPassword((v) => !v)}
                  data-testid="btn-toggle-password"
                  aria-label={showPassword ? "隐藏密码" : "显示密码"}
                  title={showPassword ? "隐藏密码" : "显示密码"}
                  className="absolute right-2 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-white/5 hover:text-cyan-200"
                >
                  {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
            </div>

            <div className={cn("space-y-1.5", totpRequired ? "" : "hidden")}>
              <Label htmlFor="login-totp" className="text-xs text-slate-300">
                动态口令验证码
              </Label>
              <div className="relative">
                <ShieldCheck className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-500" />
                <Input
                  id="login-totp"
                  data-testid="input-login-totp"
                  value={totp}
                  onChange={(e) => setTotp(e.target.value.replace(/[^\d]/g, "").slice(0, 6))}
                  placeholder="Google Authenticator 6 位验证码"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  className="h-11 pl-9 text-[15px]"
                  disabled={loading}
                />
              </div>
            </div>
            {!totpRequired ? (
              <button
                type="button"
                data-testid="btn-login-toggle-totp"
                onClick={() => setTotpRequired((v) => !v)}
                className="text-[11px] text-slate-500 underline-offset-2 hover:text-cyan-300 hover:underline"
              >
                {totp ? "已输入动态口令" : "已开启动态口令？输入验证码"}
              </button>
            ) : null}

            {error ? (
              <div
                role="alert"
                data-testid="login-error"
                className="flex items-start gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2.5 text-[13px] text-rose-200"
              >
                <AlertCircle className="mt-0.5 size-4 shrink-0 text-rose-300" />
                <span className="break-words">
                  {error}
                  {retryAfter > 0 ? `（${retryAfter} 秒）` : ""}
                </span>
              </div>
            ) : null}

            <Button
              type="submit"
              data-testid="btn-login-submit"
              disabled={loading || retryAfter > 0}
              className={cn("h-11 w-full text-[15px] font-semibold")}
            >
              {loading ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  正在验证…
                </>
              ) : (
                <>
                  <ShieldCheck className="size-4" />
                  登录
                </>
              )}
            </Button>
          </form>

          <div className="mt-5 border-t border-[rgba(148,178,255,0.1)] pt-4 text-center text-[11px] leading-relaxed text-slate-500">
            忘记了密码？可在服务端执行 <code className="mono rounded bg-black/30 px-1 py-0.5 text-[10px] text-slate-400">nebula -reset-password</code> 重置。
          </div>
        </div>

        <div className="mt-6 text-center text-[11px] text-slate-600">
          {publicSettings.general.alias || "NEBULA Console"} · 凭据本地加密存储 · 会话 Cookie HttpOnly
        </div>
      </div>
    </div>
  );
}
