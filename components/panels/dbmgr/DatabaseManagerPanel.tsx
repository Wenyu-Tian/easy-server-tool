"use client";

import * as React from "react";
import { useUiPref } from "@/lib/ui-prefs";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Database,
  Eye,
  EyeOff,
  HardDriveDownload,
  Loader2,
  Plug,
  PlugZap,
  RefreshCw,
  Search,
  Server,
  Settings2,
  ShieldCheck,
  Table2,
  TerminalSquare,
  Unplug,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import type { HostPublic } from "@/lib/types";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  type ConnCtx,
  type CustomSession,
  type DatabaseManagerPanelProps,
  type EngineId,
  type EngineStatus,
  type NotifyType,
  type StatusResponse,
  DbApiError,
  engineLabel,
  errDetails,
  errMsg,
  formatTime,
  selectClass,
} from "./types";
import { DatabasesTab } from "./DatabasesTab";
import { QueryTab } from "./QueryTab";
import { UsersTab } from "./UsersTab";
import { BackupsTab } from "./BackupsTab";

export type { DatabaseManagerPanelProps };

type TabKey = "databases" | "query" | "users" | "backups";

const TABS: { key: TabKey; label: string; icon: React.ComponentType<{ className?: string }>; testId: string }[] = [
  { key: "databases", label: "数据库", icon: Database, testId: "db-tab-databases" },
  { key: "query", label: "SQL 控制台", icon: TerminalSquare, testId: "db-tab-query" },
  { key: "users", label: "用户", icon: Users, testId: "db-tab-users" },
  { key: "backups", label: "备份", icon: HardDriveDownload, testId: "db-tab-backups" },
];

const ENGINES: EngineId[] = ["postgresql", "mysql"];

interface HostsResponse {
  hosts: HostPublic[];
}

/* ------------------------------ 主机下拉（原生 select 便于无障碍与自动化） ------------------------------ */

function HostSelect({
  hosts,
  value,
  onChange,
  loading,
}: {
  hosts: HostPublic[];
  value: string;
  onChange: (id: string) => void;
  loading?: boolean;
}) {
  const selected = hosts.find((h) => h.id === value);
  return (
    <div className="relative w-full sm:w-[280px]" data-testid="db-host-select-wrap">
      <Server className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-cyan-300/80" />
      <select
        data-testid="db-host-select"
        aria-label="选择目标主机"
        title="选择要管理数据库的目标主机"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={loading || hosts.length === 0}
        className={cn(
          selectClass,
          "h-10 appearance-none truncate bg-[#0b1224]/85 pl-9 pr-9 font-medium",
          selected ? "text-slate-100" : "text-slate-400",
        )}
      >
        {hosts.length === 0 ? <option value="">暂无主机</option> : null}
        {hosts.map((h) => (
          <option key={h.id} value={h.id} data-testid={`db-host-option-${h.id}`}>
            {h.name}（{h.username}@{h.host}:{h.port}）
          </option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" />
    </div>
  );
}

/* ------------------------------ 连接状态徽标 / 空状态 ------------------------------ */

function engineStateInfo(e: EngineStatus | undefined, session: CustomSession | undefined): { text: string; dot: string; chip: string } {
  if (session) return { text: "自定义连接", dot: "bg-cyan-400", chip: "border-cyan-400/45 bg-cyan-400/[0.12] text-cyan-100" };
  if (!e) return { text: "检测中", dot: "bg-slate-600", chip: "border-white/10 text-slate-400" };
  if (!e.installed) return { text: "未检测到", dot: "bg-slate-600", chip: "border-white/[0.07] bg-white/[0.02] text-slate-500" };
  if (e.active) return { text: "已运行", dot: "bg-emerald-400", chip: "border-emerald-400/40 bg-emerald-400/[0.09] text-emerald-100" };
  if (e.canConnect) return { text: "已就绪", dot: "bg-amber-400", chip: "border-amber-400/40 bg-amber-400/[0.09] text-amber-100" };
  return { text: "未运行", dot: "bg-rose-400", chip: "border-rose-400/35 bg-rose-400/[0.08] text-rose-100" };
}

function UnavailableState({
  engine,
  status,
  session,
  otherReady,
  onOpenSettings,
  onSwitchEngine,
}: {
  engine: EngineId;
  status: EngineStatus | undefined;
  session: CustomSession | undefined;
  otherReady: boolean;
  onOpenSettings: () => void;
  onSwitchEngine: (e: EngineId) => void;
}) {
  if (session) return null;
  const installed = Boolean(status?.installed);
  const isMySQL = engine === "mysql";
  const engineName = isMySQL ? "MySQL/MariaDB" : "PostgreSQL";
  const title = !installed
    ? isMySQL
      ? "未检测到 MySQL/MariaDB 服务"
      : "未检测到 PostgreSQL 服务"
    : `无法连接本机 ${engineName}`;
  const desc = !installed
    ? isMySQL
      ? "目标主机未安装 mysql 客户端/服务。可在目标主机安装 MySQL 或 MariaDB（例如 apt install mysql-server），或使用自定义连接连接到已有的数据库实例。"
      : "目标主机未安装 psql 客户端/服务。可在目标主机安装 PostgreSQL（例如 apt install postgresql），或使用自定义连接连接到已有的数据库实例。"
    : status?.connectError || "本机免密连接不可用：请确认数据库服务已启动，且当前 SSH 用户具备免密 sudo（sudo -n）权限。";
  return (
    <div className="glass-subtle flex min-h-[280px] flex-col items-center justify-center gap-3 rounded-2xl px-4 py-8 text-center" data-testid="db-engine-unavailable" data-engine={engine} data-reason={installed ? "connect" : "not-installed"}>
      <span className="flex size-12 items-center justify-center rounded-2xl bg-violet-500/15 text-violet-300 ring-1 ring-inset ring-violet-400/30">
        <AlertTriangle className="size-6" />
      </span>
      <div className="space-y-1.5">
        <div className="text-sm font-semibold text-slate-100" data-testid="db-engine-unavailable-title">{title}</div>
        <div className="mx-auto max-w-lg break-words text-xs leading-relaxed text-slate-400" data-testid="db-engine-unavailable-desc">{desc}</div>
      </div>
      <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
        <Button type="button" size="sm" variant="secondary" onClick={onOpenSettings} data-testid="btn-db-unavailable-open-settings">
          <Settings2 className="size-3.5" />
          配置自定义连接
        </Button>
        {otherReady ? (
          <Button type="button" size="sm" variant="outline" onClick={() => onSwitchEngine(engine === "mysql" ? "postgresql" : "mysql")} data-testid="btn-db-switch-engine">
            切换到 {engineLabel(engine === "mysql" ? "postgresql" : "mysql")}
          </Button>
        ) : null}
      </div>
      <div className="mt-1 rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-1.5 text-[11px] text-slate-500">
        本机模式通过 <span className="mono">sudo -n</span> 与数据库本地 socket 免密连接；自定义连接支持任意主机/端口/用户/密码，密码仅保存在服务端内存会话中。
      </div>
    </div>
  );
}

/* ------------------------------ 主组件 ------------------------------ */

export function DatabaseManagerPanel({ hosts: hostsProp, hostId, onNotify }: DatabaseManagerPanelProps) {
  const notify = React.useCallback(
    (msg: string, type: NotifyType = "info") => {
      if (onNotify) onNotify(msg, type);
      else if (type === "success") toast.success(msg);
      else if (type === "error") toast.error(msg);
      else toast.info(msg);
    },
    [onNotify],
  );

  const [hosts, setHosts] = React.useState<HostPublic[]>(hostsProp || []);
  const [hostsLoading, setHostsLoading] = React.useState(!hostsProp);
  const [activeHostId, setActiveHostId] = React.useState(hostId || "");

  React.useEffect(() => {
    if (hostsProp) {
      const t = window.setTimeout(() => {
        setHosts(hostsProp);
        setHostsLoading(false);
      }, 0);
      return () => window.clearTimeout(t);
    }
    let alive = true;
    api<HostsResponse>("/api/hosts")
      .then((res) => {
        if (!alive) return;
        const list = res.hosts || [];
        setHosts(list);
        setActiveHostId((prev) => prev || list[0]?.id || "");
      })
      .catch((err) => {
        if (alive) toast.error("加载主机列表失败", { description: errorMessage(err) });
      })
      .finally(() => {
        if (alive) setHostsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [hostsProp]);

  React.useEffect(() => {
    if (!hostId || hostId === activeHostId) return;
    const t = window.setTimeout(() => setActiveHostId(hostId), 0);
    return () => window.clearTimeout(t);
  }, [hostId, activeHostId]);

  React.useEffect(() => {
    if (activeHostId && hosts.some((h) => h.id === activeHostId)) return;
    const next = hosts[0]?.id || "";
    if (!next) return;
    const t = window.setTimeout(() => setActiveHostId(next), 0);
    return () => window.clearTimeout(t);
  }, [hosts, activeHostId]);

  const activeHost = hosts.find((h) => h.id === activeHostId) || null;
  const activeHostName = activeHost?.name;

  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /* ------------------------------ 连接会话与状态 ------------------------------ */
  const [engine, setEngine] = React.useState<EngineId>("postgresql");
  const [sessions, setSessions] = React.useState<Partial<Record<EngineId, CustomSession>>>({});
  const sessionsRef = React.useRef(sessions);
  sessionsRef.current = sessions;

  const [status, setStatus] = React.useState<StatusResponse | null>(null);
  const [statusLoading, setStatusLoading] = React.useState(false);
  const [statusError, setStatusError] = React.useState<string | null>(null);
  const [lastRefreshed, setLastRefreshed] = React.useState<Date | null>(null);
  const [refreshTick, setRefreshTick] = React.useState(0);
  const statusSeq = React.useRef(0);

  const loadStatus = React.useCallback(
    async (hid: string, opts: { silent?: boolean; sid?: string } = {}) => {
      if (!hid) return;
      const seq = ++statusSeq.current;
      setStatusLoading(true);
      if (!opts.silent) setStatusError(null);
      try {
        const sid = opts.sid !== undefined ? opts.sid : sessionsRef.current[engine]?.sessionId || "";
        const res = await api<StatusResponse>(
          `/api/plugins/database-manager/api/status?hostId=${encodeURIComponent(hid)}${sid ? `&sid=${encodeURIComponent(sid)}` : ""}`,
        );
        if (seq !== statusSeq.current || !mountedRef.current) return;
        setStatus(res);
        setStatusError(null);
        setLastRefreshed(new Date());
      } catch (err) {
        if (seq !== statusSeq.current || !mountedRef.current) return;
        if (err instanceof DbApiError && err.status === 400 && err.message.includes("会话")) {
          // 自定义会话已过期：清除并回退本机模式
          setSessions({});
          setStatusError("自定义连接会话已过期，已回退为本机连接模式，请重新配置连接。");
          notify("自定义连接会话已过期，请重新配置连接", "error");
          try {
            const res = await api<StatusResponse>(`/api/plugins/database-manager/api/status?hostId=${encodeURIComponent(hid)}`);
            if (seq === statusSeq.current && mountedRef.current) setStatus(res);
          } catch {
            /* ignore */
          }
        } else {
          setStatusError(errMsg(err));
          if (!opts.silent) notify(`获取数据库状态失败：${errMsg(err)}`, "error");
          setStatus(null);
        }
      } finally {
        if (seq === statusSeq.current && mountedRef.current) setStatusLoading(false);
      }
    },
    [engine, notify],
  );

  React.useEffect(() => {
    if (!activeHostId) return;
    setSessions({});
    setStatus(null);
    setStatusError(null);
    setLastRefreshed(null);
    void loadStatus(activeHostId, { sid: "" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeHostId]);

  // 切换引擎且该引擎有会话时，刷新 status 以叠加 custom 状态
  React.useEffect(() => {
    if (!activeHostId) return;
    if (sessions[engine]) void loadStatus(activeHostId, { silent: true, sid: sessions[engine]?.sessionId || "" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine]);

  const statusByEngine = React.useMemo(() => {
    const m: Partial<Record<EngineId, EngineStatus>> = {};
    for (const e of status?.engines || []) m[e.id] = e;
    return m;
  }, [status]);
  const currentStatus = statusByEngine[engine];
  const currentSession = sessions[engine];
  const usable = Boolean(currentSession) || Boolean(currentStatus?.installed && currentStatus?.canConnect);
  const otherReady =
    !sessions[engine === "mysql" ? "postgresql" : "mysql"] && Boolean(statusByEngine[engine === "mysql" ? "postgresql" : "mysql"]?.canConnect);

  const ctx: ConnCtx | null = React.useMemo(() => {
    if (!activeHostId) return null;
    return { hostId: activeHostId, engine, sid: currentSession?.sessionId, session: currentSession };
  }, [activeHostId, engine, currentSession]);

  /* ------------------------------ Tabs ------------------------------ */
  const [tabPref, setTabPref] = useUiPref<string>("panelTabs.database-manager", "databases");
  const tab: TabKey = ["databases", "query", "users", "backups"].includes(tabPref) ? (tabPref as TabKey) : "databases";
  const setTab = React.useCallback((next: TabKey) => setTabPref(next), [setTabPref]);

  /* ------------------------------ 连接设置对话框 ------------------------------ */
  const [connOpen, setConnOpen] = React.useState(false);
  const [connEngine, setConnEngine] = React.useState<EngineId>("postgresql");
  const [connMode, setConnMode] = React.useState<"local" | "custom">("custom");
  const [connHost, setConnHost] = React.useState("127.0.0.1");
  const [connPort, setConnPort] = React.useState("5432");
  const [connUser, setConnUser] = React.useState("postgres");
  const [connPassword, setConnPassword] = React.useState("");
  const [connDatabase, setConnDatabase] = React.useState("");
  const [connShowPw, setConnShowPw] = React.useState(false);
  const [connError, setConnError] = React.useState("");
  const [connErrorDetails, setConnErrorDetails] = React.useState("");
  const [connSaving, setConnSaving] = React.useState(false);

  const openConnSettings = React.useCallback(
    (forEngine?: EngineId) => {
      const e = forEngine || engine;
      const existing = sessions[e];
      setConnEngine(e);
      if (existing) {
        setConnMode("custom");
        setConnHost(existing.host);
        setConnPort(String(existing.port));
        setConnUser(existing.user);
        setConnPassword("");
        setConnDatabase(existing.database || "");
      } else {
        setConnMode(e === "postgresql" ? "custom" : "custom");
        setConnHost("127.0.0.1");
        setConnPort(e === "postgresql" ? "5432" : "3306");
        setConnUser(e === "postgresql" ? "postgres" : "root");
        setConnPassword("");
        setConnDatabase("");
      }
      setConnShowPw(false);
      setConnError("");
      setConnErrorDetails("");
      setConnOpen(true);
    },
    [engine, sessions],
  );

  const onConnEngineChange = (e: EngineId) => {
    setConnEngine(e);
    setConnError("");
    setConnErrorDetails("");
    if (!sessions[e]) {
      setConnHost("127.0.0.1");
      setConnPort(e === "postgresql" ? "5432" : "3306");
      setConnUser(e === "postgresql" ? "postgres" : "root");
      setConnPassword("");
      setConnDatabase("");
    }
  };

  const saveConnSettings = async () => {
    if (connSaving) return;
    setConnError("");
    setConnErrorDetails("");
    if (connMode === "local") {
      setSessions((s) => {
        const next = { ...s };
        delete next[connEngine];
        return next;
      });
      setEngine(connEngine);
      setConnOpen(false);
      notify(`已切换为 ${engineLabel(connEngine)} 本机免密连接`, "success");
      setRefreshTick((t) => t + 1);
      void loadStatus(activeHostId, { silent: true, sid: "" });
      return;
    }
    const host = connHost.trim();
    const portNum = Number(connPort.trim() || (connEngine === "postgresql" ? 5432 : 3306));
    if (!host) {
      setConnError("请输入数据库主机地址");
      return;
    }
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setConnError("端口必须是 1-65535 之间的整数");
      return;
    }
    if (!connUser.trim()) {
      setConnError("请输入连接用户名");
      return;
    }
    if (!connPassword) {
      setConnError("请输入连接密码");
      return;
    }
    setConnSaving(true);
    try {
      const res = await api<{
        sessionId: string;
        engine: EngineId;
        host: string;
        port: number;
        user: string;
        database?: string;
        serverVersion?: string;
        expiresAt?: string;
      }>("/api/plugins/database-manager/api/sessions", {
        method: "POST",
        body: JSON.stringify({
          hostId: activeHostId,
          engine: connEngine,
          mode: "custom",
          host,
          port: portNum,
          user: connUser.trim(),
          password: connPassword,
          database: connDatabase.trim() || undefined,
        }),
      });
      const sess: CustomSession = {
        sessionId: res.sessionId,
        engine: connEngine,
        host: res.host,
        port: res.port,
        user: res.user,
        database: res.database,
        serverVersion: res.serverVersion,
        expiresAt: res.expiresAt,
      };
      const nextSessions: Partial<Record<EngineId, CustomSession>> = { ...sessionsRef.current, [connEngine]: sess };
      setSessions(nextSessions);
      setEngine(connEngine);
      setConnPassword("");
      setConnOpen(false);
      notify(`已连接 ${engineLabel(connEngine)} ${sess.host}:${sess.port}（${sess.user}）`, "success");
      void loadStatus(activeHostId, { silent: true, sid: sess.sessionId });
      setRefreshTick((t) => t + 1);
    } catch (err) {
      setConnError(errMsg(err));
      setConnErrorDetails(errDetails(err));
    } finally {
      setConnSaving(false);
    }
  };

  const disconnectSession = async (eng: EngineId) => {
    const s = sessions[eng];
    if (!s) return;
    try {
      await api(`/api/plugins/database-manager/api/sessions/${encodeURIComponent(s.sessionId)}`, { method: "DELETE" });
    } catch {
      /* 会话可能已过期：仍然清除本地引用 */
    }
    const next = { ...sessionsRef.current };
    delete next[eng];
    setSessions(next);
    notify(`已断开 ${engineLabel(eng)} 自定义连接`, "info");
    void loadStatus(activeHostId, { silent: true, sid: next[eng]?.sessionId || "" });
    setRefreshTick((t) => t + 1);
  };

  const handleRefresh = () => {
    if (!activeHostId) return;
    void loadStatus(activeHostId);
    setRefreshTick((t) => t + 1);
  };

  const engineStatusLabel = (e: EngineId) => engineStateInfo(statusByEngine[e], sessions[e]);
  const currentLabel = engineStatusLabel(engine);

  return (
    <div data-testid="db-root" className="glass-panel relative flex h-full min-h-0 flex-col overflow-hidden rounded-2xl">
      <div className="pointer-events-none absolute inset-x-12 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/70 to-transparent" />

      {/* 顶部 header */}
      <div className="flex shrink-0 flex-col gap-3 border-b border-white/[0.07] px-4 py-4 sm:px-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className="relative flex size-10 shrink-0 items-center justify-center rounded-xl text-cyan-300"
            style={{
              background: "linear-gradient(145deg, rgba(34,211,238,0.24), rgba(139,92,246,0.1))",
              boxShadow: "inset 0 0 0 1px rgba(34,211,238,0.28), 0 8px 24px -12px rgba(34,211,238,0.7)",
            }}
          >
            <Database className="size-5" strokeWidth={1.9} />
            <span className="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full bg-cyan-400 ring-2 ring-[#0a1020]" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[17px] font-semibold tracking-tight text-slate-50">数据库</h1>
              <span className="mono rounded-md border border-cyan-400/25 bg-cyan-400/[0.08] px-1.5 py-px text-[10px] font-medium text-cyan-200">
                native plugin
              </span>
            </div>
            <p className="mt-0.5 truncate text-xs text-slate-400">
              MySQL / MariaDB / PostgreSQL 管理：数据库、用户、表结构、数据浏览、SQL 控制台、备份还原
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <HostSelect hosts={hosts} value={activeHostId} onChange={setActiveHostId} loading={hostsLoading} />
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-10 shrink-0"
            data-testid="btn-db-refresh"
            disabled={!activeHostId || statusLoading}
            onClick={handleRefresh}
            title="刷新数据库状态与列表"
            aria-label="刷新数据库状态"
          >
            <RefreshCw className={cn("size-3.5", statusLoading && "animate-spin")} />
            <span className="hidden sm:inline">刷新</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-10 shrink-0 gap-1.5"
            data-testid="btn-db-connection-settings"
            onClick={() => openConnSettings(engine)}
            title="配置数据库连接（本机默认 / 自定义连接）"
          >
            <Settings2 className="size-3.5" />
            <span className="hidden md:inline">连接设置</span>
          </Button>
          <span className="mono hidden text-[10.5px] text-slate-500 xl:inline" data-testid="db-last-refreshed" title="最近刷新时间">
            {lastRefreshed ? `最近刷新 ${formatTime(lastRefreshed).slice(11)}` : "尚未刷新"}
          </span>
        </div>
      </div>

      {/* 引擎切换 + 连接状态条 */}
      <div className="flex shrink-0 flex-col gap-2 border-b border-white/[0.06] bg-[#070d1c]/60 px-4 py-3 sm:px-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="数据库引擎">
          {ENGINES.map((e) => {
            const st = statusByEngine[e];
            const info = engineStatusLabel(e);
            const active = engine === e;
            const name = st?.variant === "mariadb" || sessions[e]?.engine === "mysql" ? (e === "mysql" && st?.variant === "mariadb" ? "MariaDB" : engineLabel(e)) : engineLabel(e);
            return (
              <button
                key={e}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`db-engine-${e}`}
                data-active={active ? "true" : "false"}
                data-state={!st && !sessions[e] ? "loading" : sessions[e] ? "custom" : !st?.installed ? "not-installed" : st.active ? "running" : st.canConnect ? "ready" : "stopped"}
                onClick={() => setEngine(e)}
                className={cn(
                  "inline-flex items-center gap-2 rounded-xl border px-3 py-1.5 text-xs font-medium transition-all",
                  active
                    ? "border-cyan-400/45 bg-gradient-to-r from-cyan-400/[0.18] to-violet-400/[0.12] text-cyan-50 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.25),0_0_22px_-10px_rgba(34,211,238,0.85)]"
                    : "border-white/[0.08] bg-white/[0.02] text-slate-400 hover:border-white/[0.18] hover:text-slate-200",
                )}
              >
                <span className={cn("size-2 rounded-full", info.dot, active && "shadow-[0_0_8px_currentColor]")} />
                <span>{name}</span>
                <span className={cn("rounded-md border px-1.5 py-px text-[10px] font-normal", info.chip)} data-testid={`db-engine-state-${e}`}>
                  {statusLoading && !st ? "检测中…" : info.text}
                </span>
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400" data-testid="db-connection-status" data-mode={currentSession ? "custom" : "local"}>
          {currentSession ? (
            <>
              <PlugZap className="size-3.5 shrink-0 text-cyan-300" />
              <span className="rounded-md border border-cyan-400/25 bg-cyan-400/[0.07] px-1.5 py-0.5 text-cyan-200">自定义连接</span>
              <span className="mono text-slate-300">
                {currentSession.user}@{currentSession.host}:{currentSession.port}
                {currentSession.serverVersion ? ` · v${currentSession.serverVersion.split(" ")[0]}` : ""}
              </span>
              <button
                type="button"
                onClick={() => void disconnectSession(engine)}
                className="inline-flex items-center gap-1 rounded-md border border-white/10 px-1.5 py-0.5 text-[10.5px] text-slate-400 transition-colors hover:border-rose-400/40 hover:text-rose-200"
                data-testid="btn-db-conn-disconnect"
                title="销毁自定义连接会话并回到本机模式"
              >
                <Unplug className="size-3" />
                断开
              </button>
            </>
          ) : (
            <>
              <ShieldCheck className="size-3.5 shrink-0 text-emerald-300" />
              <span>本机免密连接</span>
              <span className="mono text-slate-500">
                {currentStatus?.socket ? `socket ${currentStatus.socket}` : currentStatus?.port ? `127.0.0.1:${currentStatus.port}` : "sudo -n / 本地 socket"}
              </span>
            </>
          )}
          {status?.server?.hostname ? (
            <span className="mono hidden text-[10.5px] text-slate-500 lg:inline">
              {status.server.hostname}
              {status.server.disk ? ` · 磁盘 ${status.server.disk.usedHuman}/${status.server.disk.totalHuman}（${status.server.disk.usedPercent}%）` : ""}
            </span>
          ) : null}
        </div>
      </div>

      {/* 主体（内部滚动） */}
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
        {hostsLoading && hosts.length === 0 ? (
          <div className="flex h-full min-h-[260px] items-center justify-center gap-2 text-sm text-slate-400">
            <Loader2 className="size-4 animate-spin text-cyan-300" />
            正在加载主机列表…
          </div>
        ) : hosts.length === 0 ? (
          <div className="glass-subtle flex min-h-[260px] flex-col items-center justify-center gap-2 rounded-2xl text-center" data-testid="db-no-hosts">
            <Server className="size-8 text-slate-600" />
            <div className="text-sm font-medium text-slate-200">还没有可管理的主机</div>
            <div className="max-w-sm text-xs text-slate-500">请先在「主机」页面添加一台 SSH 主机，再回到这里管理其数据库。</div>
          </div>
        ) : !activeHostId ? (
          <div className="glass-subtle flex min-h-[260px] flex-col items-center justify-center gap-2 rounded-2xl text-center">
            <Database className="size-8 text-slate-600" />
            <div className="text-sm font-medium text-slate-200">请选择目标主机</div>
            <div className="text-xs text-slate-500">在右上角选择要管理数据库的主机。</div>
          </div>
        ) : statusLoading && !status ? (
          <div className="glass-subtle flex min-h-[280px] flex-col items-center justify-center gap-3 rounded-2xl text-slate-400" data-testid="db-loading">
            <div className="relative flex size-12 items-center justify-center">
              <span className="absolute inset-0 animate-ping rounded-full bg-cyan-400/15" />
              <Loader2 className="size-6 animate-spin text-cyan-300" />
            </div>
            <span className="text-sm">正在连接 {activeHostName || "目标主机"} 并检测数据库引擎…</span>
          </div>
        ) : statusError && !status ? (
          <div className="glass-subtle flex min-h-[280px] flex-col items-center justify-center gap-3 rounded-2xl px-4 text-center" data-testid="db-status-error">
            <span className="flex size-12 items-center justify-center rounded-2xl bg-rose-500/15 text-rose-300 ring-1 ring-inset ring-rose-400/30">
              <AlertTriangle className="size-6" />
            </span>
            <div className="text-sm font-medium text-rose-100">无法获取数据库状态</div>
            <div className="max-w-md break-all text-xs text-rose-200/80">{statusError}</div>
            <Button type="button" size="sm" variant="secondary" onClick={() => void loadStatus(activeHostId)} data-testid="btn-db-status-retry">
              <RefreshCw className="size-3.5" />
              重试
            </Button>
          </div>
        ) : status ? (
          <div className="space-y-4">
            {statusError ? (
              <div className="flex items-start gap-2 rounded-xl border border-amber-400/30 bg-amber-400/[0.07] px-3 py-2 text-xs text-amber-100" data-testid="db-status-warning">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span className="break-words">{statusError}</span>
              </div>
            ) : null}

            {/* 二级 Tabs */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="glass-subtle inline-flex flex-wrap items-center gap-1 rounded-2xl p-1" role="tablist" aria-label="数据库管理分区" data-testid="db-tabs">
                {TABS.map((t) => {
                  const Icon = t.icon;
                  const active = tab === t.key;
                  return (
                    <button
                      key={t.key}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      data-testid={t.testId}
                      data-active={active ? "true" : "false"}
                      onClick={() => setTab(t.key)}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition-all",
                        active
                          ? "bg-gradient-to-r from-cyan-400/20 to-violet-400/15 text-cyan-100 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.35),0_0_20px_-8px_rgba(34,211,238,0.7)]"
                          : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200",
                      )}
                    >
                      <Icon className={cn("size-3.5", active && "text-cyan-300")} />
                      {t.label}
                    </button>
                  );
                })}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-slate-500">
                <span className="mono">{engineLabel(engine)}</span>
                <span>·</span>
                <span>{currentSession ? "自定义连接" : "本机免密"}</span>
                {currentStatus?.version ? (
                  <>
                    <span>·</span>
                    <span className="mono hidden max-w-[280px] truncate text-slate-500 md:inline" title={currentStatus.version}>
                      {currentStatus.version}
                    </span>
                  </>
                ) : null}
              </div>
            </div>

            <div role="tabpanel">
              {!usable || !ctx ? (
                <UnavailableState
                  engine={engine}
                  status={currentStatus}
                  session={currentSession}
                  otherReady={otherReady}
                  onOpenSettings={() => openConnSettings(engine)}
                  onSwitchEngine={(e) => setEngine(e)}
                />
              ) : tab === "databases" ? (
                <DatabasesTab
                  key={`db-${activeHostId}-${engine}-${currentSession?.sessionId || "local"}`}
                  ctx={ctx}
                  refreshTick={refreshTick}
                  onNotify={notify}
                />
              ) : tab === "query" ? (
                <QueryTab
                  key={`query-${activeHostId}-${engine}-${currentSession?.sessionId || "local"}`}
                  ctx={ctx}
                  active={tab === "query"}
                  onNotify={notify}
                />
              ) : tab === "users" ? (
                <UsersTab
                  key={`users-${activeHostId}-${engine}-${currentSession?.sessionId || "local"}`}
                  ctx={ctx}
                  refreshTick={refreshTick}
                  onNotify={notify}
                />
              ) : (
                <BackupsTab
                  key={`backups-${activeHostId}-${engine}-${currentSession?.sessionId || "local"}`}
                  ctx={ctx}
                  refreshTick={refreshTick}
                  onNotify={notify}
                />
              )}
            </div>
          </div>
        ) : null}
      </div>

      {/* 连接设置对话框 */}
      <Dialog open={connOpen} onOpenChange={(o) => !connSaving && setConnOpen(o)}>
        <DialogContent className="max-w-lg" data-testid="db-conn-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <span className="flex size-8 items-center justify-center rounded-lg border border-cyan-400/25 bg-cyan-400/10 text-cyan-300">
                <Plug className="size-4" />
              </span>
              数据库连接设置
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3.5">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="db-conn-engine">数据库引擎</Label>
                <select
                  id="db-conn-engine"
                  className={selectClass}
                  value={connEngine}
                  onChange={(e) => onConnEngineChange(e.target.value as EngineId)}
                  data-testid="select-db-conn-engine"
                >
                  <option value="postgresql">PostgreSQL</option>
                  <option value="mysql">MySQL / MariaDB</option>
                </select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="db-conn-mode">连接模式</Label>
                <select
                  id="db-conn-mode"
                  className={selectClass}
                  value={connMode}
                  onChange={(e) => {
                    setConnMode(e.target.value as "local" | "custom");
                    setConnError("");
                  }}
                  data-testid="select-db-conn-mode"
                >
                  <option value="local">本机默认（免密 sudo）</option>
                  <option value="custom">自定义连接</option>
                </select>
              </div>
            </div>
            {connMode === "local" ? (
              <div className="rounded-xl border border-emerald-400/20 bg-emerald-400/[0.05] px-3 py-2.5 text-[11.5px] leading-relaxed text-emerald-100/90">
                <div className="mb-1 flex items-center gap-1.5 font-medium text-emerald-200">
                  <ShieldCheck className="size-3.5" />
                  本机免密连接
                </div>
                {connEngine === "postgresql"
                  ? "通过 SSH 在目标主机执行 sudo -n -u postgres -- psql 连接本机 PostgreSQL 本地 socket，无需输入或保存数据库密码。需要 SSH 用户具备免密 sudo 权限且存在 postgres 系统用户。"
                  : "通过 SSH 在目标主机执行 sudo -n mysql 以 root（auth_socket）连接本机 MySQL/MariaDB，无需输入或保存数据库密码。需要 SSH 用户具备免密 sudo 权限。"}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-[1fr_110px] gap-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="db-conn-host">主机地址 *</Label>
                    <Input
                      id="db-conn-host"
                      data-testid="input-db-conn-host"
                      value={connHost}
                      onChange={(e) => setConnHost(e.target.value)}
                      placeholder="127.0.0.1"
                      className="mono"
                      autoComplete="off"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="db-conn-port">端口 *</Label>
                    <Input
                      id="db-conn-port"
                      data-testid="input-db-conn-port"
                      value={connPort}
                      onChange={(e) => setConnPort(e.target.value)}
                      placeholder={connEngine === "postgresql" ? "5432" : "3306"}
                      className="mono"
                      inputMode="numeric"
                      autoComplete="off"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="db-conn-user">用户名 *</Label>
                    <Input
                      id="db-conn-user"
                      data-testid="input-db-conn-user"
                      value={connUser}
                      onChange={(e) => setConnUser(e.target.value)}
                      placeholder={connEngine === "postgresql" ? "postgres" : "root"}
                      className="mono"
                      autoComplete="off"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="db-conn-password">密码 *</Label>
                    <div className="relative">
                      <Input
                        id="db-conn-password"
                        data-testid="input-db-conn-password"
                        type={connShowPw ? "text" : "password"}
                        value={connPassword}
                        onChange={(e) => setConnPassword(e.target.value)}
                        placeholder="数据库密码"
                        className="mono pr-10"
                        autoComplete="new-password"
                      />
                      <button
                        type="button"
                        onClick={() => setConnShowPw((s) => !s)}
                        className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 hover:bg-white/10 hover:text-slate-200"
                        aria-label={connShowPw ? "隐藏密码" : "显示密码"}
                        data-testid="btn-db-conn-toggle-password"
                      >
                        {connShowPw ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                      </button>
                    </div>
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="db-conn-database">默认数据库（可选）</Label>
                  <Input
                    id="db-conn-database"
                    data-testid="input-db-conn-database"
                    value={connDatabase}
                    onChange={(e) => setConnDatabase(e.target.value)}
                    placeholder={connEngine === "postgresql" ? "postgres" : "留空即可"}
                    className="mono"
                    autoComplete="off"
                  />
                </div>
                <div className="flex items-start gap-2 rounded-xl border border-cyan-400/20 bg-cyan-400/[0.05] px-3 py-2 text-[11px] leading-relaxed text-cyan-100/80">
                  <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-cyan-300" />
                  <span>
                    密码通过加密的 SSH 通道以 base64 经 stdin 传给目标主机的 psql/mysql（不进入命令行参数、不写日志/审计/磁盘），仅保存在服务端内存会话中，30 分钟过期或点击「断开」后销毁。本机连接配置保存在浏览器会话状态，刷新面板后需重新配置。
                  </span>
                </div>
              </>
            )}
            {connError ? (
              <div data-testid="db-conn-error" className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                <div className="break-words font-medium">{connError}</div>
                {connErrorDetails ? (
                  <details className="mt-1.5">
                    <summary className="cursor-pointer text-[11px] text-rose-200/70">查看详情</summary>
                    <pre className="mono mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded bg-black/30 p-2 text-[10.5px] text-rose-200/80">{connErrorDetails}</pre>
                  </details>
                ) : null}
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setConnOpen(false)} disabled={connSaving} data-testid="btn-db-conn-cancel">
              取消
            </Button>
            <Button type="button" onClick={() => void saveConnSettings()} disabled={connSaving} data-testid="btn-db-conn-save">
              {connSaving ? <Loader2 className="size-3.5 animate-spin" /> : connMode === "custom" ? <PlugZap className="size-3.5" /> : <Check className="size-3.5" />}
              {connSaving ? "正在连接…" : connMode === "custom" ? "保存并连接" : "使用本机连接"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default DatabaseManagerPanel;
