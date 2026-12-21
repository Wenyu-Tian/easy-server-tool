import * as React from "react";
import { Loader2, ShieldCheck, Terminal } from "lucide-react";
import { ConsoleShell } from "@/components/layout/ConsoleShell";
import { LoginScreen } from "@/components/auth/LoginScreen";
import { api, notifyUnauthorized } from "@/lib/api";
import { ensureSystemPublicLoaded } from "@/lib/system-settings";
import { ChangePasswordDialog } from "@/components/auth/AccountDialogs";

interface AuthMe {
  authenticated: boolean;
  authEnabled: boolean;
  firstRunHint?: boolean;
  user?: { name: string; role: string };
  expiresAt?: string;
  totpEnabled?: boolean;
  passwordExpired?: boolean;
}

type Phase = "loading" | "login" | "app";

function BootSkeleton() {
  return (
    <div className="relative flex min-h-screen w-full items-center justify-center overflow-hidden" data-testid="auth-boot-skeleton">
      <div className="app-backdrop" aria-hidden />
      <div className="grid-bg pointer-events-none fixed inset-0 z-0" aria-hidden />
      <div className="relative z-10 flex flex-col items-center gap-4 text-slate-300">
        <div className="brand-mark size-12">
          <Terminal className="size-6 text-white" strokeWidth={2.3} />
        </div>
        <div className="flex items-center gap-2 text-xs text-slate-400">
          <Loader2 className="size-4 animate-spin text-cyan-300" />
          <span>正在初始化 NEBULA Console…</span>
        </div>
      </div>
    </div>
  );
}

export function App() {
  const [phase, setPhase] = React.useState<Phase>("loading");
  const [authEnabled, setAuthEnabled] = React.useState(false);
  const [userName, setUserName] = React.useState("admin");
  const [firstRunHint, setFirstRunHint] = React.useState(false);
  const [passwordExpired, setPasswordExpired] = React.useState(false);
  const [publicLoaded, setPublicLoaded] = React.useState(false);

  const probe = React.useCallback(async () => {
    try {
      const me = await api<AuthMe>("/api/auth/me", { method: "GET", cache: "no-store" } as RequestInit);
      setAuthEnabled(Boolean(me.authEnabled));
      if (!me.authEnabled) {
        setPasswordExpired(false);
        setPhase("app");
        return;
      }
      if (me.authenticated) {
        setUserName(me.user?.name || "admin");
        setFirstRunHint(false);
        setPasswordExpired(Boolean(me.passwordExpired));
        setPhase("app");
      } else {
        setFirstRunHint(Boolean(me.firstRunHint));
        setPhase("login");
      }
    } catch {
      // 无法连接服务时也进入登录页（若后续服务恢复可重新登录）；若鉴权被禁用则 /api/auth/me 不会失败。
      setPhase("login");
    }
  }, []);

  React.useEffect(() => {
    let alive = true;
    // 最早阶段加载公开外观配置（面板别名 / 主题 / Logo / 图标），避免登录页与主界面闪烁
    void ensureSystemPublicLoaded().finally(() => {
      if (alive) setPublicLoaded(true);
    });
    void probe().then(() => {
      if (!alive) return;
    });
    return () => {
      alive = false;
    };
  }, [probe]);

  // 401 全局事件 → 清理工作区状态并回到登录页（不刷新页面，避免丢失 SPA 状态）
  React.useEffect(() => {
    const onUnauthorized = () => {
      if (!authEnabled) return;
      setPhase((p) => (p === "app" ? "login" : p));
    };
    window.addEventListener("nebula:unauthorized", onUnauthorized);
    return () => window.removeEventListener("nebula:unauthorized", onUnauthorized);
  }, [authEnabled]);

  const handleLoginSuccess = React.useCallback((user: { name: string; role: string }, opts?: { passwordExpired?: boolean }) => {
    setUserName(user?.name || "admin");
    setFirstRunHint(false);
    setPasswordExpired(Boolean(opts?.passwordExpired));
    setPhase("app");
  }, []);

  const handleLogout = React.useCallback(async () => {
    try {
      await api<{ ok: boolean }>("/api/auth/logout", { method: "POST" });
    } catch {
      /* 忽略：即使会话已失效也回到登录页 */
    }
    setPhase("login");
  }, []);

  const handleSignedOut = React.useCallback(() => {
    setPhase("login");
  }, []);

  if (phase === "loading" || !publicLoaded) return <BootSkeleton />;

  if (phase === "login") {
    return <LoginScreen firstRunHint={firstRunHint} onSuccess={handleLoginSuccess} />;
  }

  return (
    <>
      <ConsoleShell
        auth={
          authEnabled
            ? {
                userName,
                onLogout: handleLogout,
                onSignedOut: handleSignedOut,
              }
            : undefined
        }
      />
      {authEnabled ? (
        <ChangePasswordDialog
          open={passwordExpired}
          force
          title="密码已过期，请修改密码"
          description="管理员密码已超过有效期，请先设置新密码后继续使用面板。"
          onOpenChange={(open) => {
            if (!open) {
              setPasswordExpired(false);
              void probe();
            }
          }}
          onChanged={() => {
            setPasswordExpired(false);
            void probe();
          }}
        />
      ) : null}
    </>
  );
}

export default App;

// 保留引用避免未使用告警（notifyUnauthorized 供其他模块从 lib/api 使用）
void notifyUnauthorized;
