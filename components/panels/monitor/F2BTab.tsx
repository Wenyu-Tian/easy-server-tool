"use client";

import * as React from "react";
import {
  AlertTriangle,
  Ban,
  ChevronDown,
  FileCode2,
  Loader2,
  Lock,
  RefreshCw,
  RotateCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Unlock,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import {
  errMsg,
  formatDuration,
  monApi,
  type F2BActionResponse,
  type F2BConfigResponse,
  type F2BJailDetailResponse,
  type F2BStatus,
  type JailStatus,
} from "./types";
import { BanIPDialog, ConfirmDialog } from "./MonitorDialogs";

type ConfirmKind =
  | { kind: "unban"; jail: string; ip: string }
  | { kind: "reload" | "start" | "stop" | "restart" };

export function F2BTab({
  hostId,
  hostName,
  refreshTick,
  onNotify,
}: {
  hostId: string;
  hostName?: string;
  refreshTick: number;
  onNotify: (msg: string, type?: "info" | "success" | "error") => void;
}) {
  const [status, setStatus] = React.useState<F2BStatus | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [actionBusy, setActionBusy] = React.useState<string | null>(null);
  const [expanded, setExpanded] = React.useState<string | null>(null);
  const [detail, setDetail] = React.useState<Record<string, F2BJailDetailResponse>>({});
  const [detailLoading, setDetailLoading] = React.useState<string | null>(null);
  const [confirm, setConfirm] = React.useState<ConfirmKind | null>(null);
  const [banOpen, setBanOpen] = React.useState(false);
  const [cfgOpen, setCfgOpen] = React.useState(false);
  const [config, setConfig] = React.useState<F2BConfigResponse | null>(null);
  const [configLoading, setConfigLoading] = React.useState(false);
  const [lastOutput, setLastOutput] = React.useState<string | null>(null);
  const seqRef = React.useRef(0);
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = React.useCallback(
    async (opts: { silent?: boolean } = {}) => {
      if (!hostId) return;
      const seq = ++seqRef.current;
      if (!opts.silent) setLoading(true);
      setError(null);
      try {
        const res = await monApi<F2BStatus>(`/f2b/status?hostId=${encodeURIComponent(hostId)}`);
        if (seq !== seqRef.current || !mountedRef.current) return;
        setStatus(res);
        if (res.error) setError(res.error);
      } catch (err) {
        if (seq !== seqRef.current || !mountedRef.current) return;
        setStatus(null);
        setError(errMsg(err));
        if (!opts.silent) onNotify(`获取 fail2ban 状态失败：${errMsg(err)}`, "error");
      } finally {
        if (seq === seqRef.current && mountedRef.current) setLoading(false);
      }
    },
    [hostId, onNotify],
  );

  React.useEffect(() => {
    setStatus(null);
    setError(null);
    setExpanded(null);
    setDetail({});
    setLastOutput(null);
    setConfig(null);
    setCfgOpen(false);
    void load();
  }, [hostId, refreshTick, load]);

  const doAction = async (body: { action: string; jail?: string; ip?: string }, okMsg: string) => {
    setActionBusy(`${body.action}:${body.jail || ""}:${body.ip || ""}`);
    try {
      const res = await monApi<F2BActionResponse>("/f2b/action", {
        method: "POST",
        body: JSON.stringify({ hostId, ...body }),
      });
      if (!mountedRef.current) return;
      if (res.status) setStatus(res.status);
      else void load({ silent: true });
      setLastOutput(res.output || null);
      onNotify(`${okMsg}${res.output ? `：${res.output.split("\n")[0]}` : ""}`, "success");
    } catch (err) {
      if (!mountedRef.current) return;
      onNotify(`fail2ban 操作失败：${errMsg(err)}`, "error");
      void load({ silent: true });
    } finally {
      if (mountedRef.current) setActionBusy(null);
    }
  };

  const loadDetail = async (jail: string) => {
    if (detail[jail]) return;
    setDetailLoading(jail);
    try {
      const res = await monApi<F2BJailDetailResponse>(`/f2b/jail?hostId=${encodeURIComponent(hostId)}&jail=${encodeURIComponent(jail)}`);
      if (mountedRef.current) setDetail((prev) => ({ ...prev, [jail]: res }));
    } catch (err) {
      if (mountedRef.current) onNotify(`加载 jail 详情失败：${errMsg(err)}`, "error");
    } finally {
      if (mountedRef.current) setDetailLoading(null);
    }
  };

  const toggleExpand = (jail: string) => {
    const next = expanded === jail ? null : jail;
    setExpanded(next);
    if (next) void loadDetail(next);
  };

  const loadConfig = async () => {
    setConfigLoading(true);
    try {
      const res = await monApi<F2BConfigResponse>(`/f2b/config?hostId=${encodeURIComponent(hostId)}`);
      if (mountedRef.current) setConfig(res);
    } catch (err) {
      if (mountedRef.current) onNotify(`读取 fail2ban 配置失败：${errMsg(err)}`, "error");
    } finally {
      if (mountedRef.current) setConfigLoading(false);
    }
  };

  const f2bUnavailable = status && (!status.installed || !status.active);
  const jails: JailStatus[] = status?.jails || [];

  const handleConfirm = async () => {
    if (!confirm) return;
    const c = confirm;
    setConfirm(null);
    if (c.kind === "unban") {
      await doAction({ action: "unban", jail: c.jail, ip: c.ip }, `已解封 ${c.ip}`);
    } else if (c.kind === "reload") {
      await doAction({ action: "reload" }, "fail2ban 配置已重载");
    } else if (c.kind === "start") {
      await doAction({ action: "start" }, "fail2ban 服务已启动");
    } else if (c.kind === "stop") {
      await doAction({ action: "stop" }, "fail2ban 服务已停止");
    } else if (c.kind === "restart") {
      await doAction({ action: "restart" }, "fail2ban 服务已重启");
    }
  };

  const confirmText = (() => {
    if (!confirm) return { title: "", desc: "", confirm: "确认" };
    if (confirm.kind === "unban") {
      return {
        title: "解封 IP",
        desc: (
          <>
            确认在 jail「<span className="font-medium text-slate-200">{confirm.jail}</span>」中解封 IP <span className="mono font-medium text-emerald-200">{confirm.ip}</span>？
          </>
        ),
        confirm: "确认解封",
      };
    }
    if (confirm.kind === "reload") return { title: "重载 fail2ban 配置", desc: "将执行 sudo -n systemctl reload fail2ban，使 jail 配置变更生效（不会停止服务）。", confirm: "确认重载" };
    if (confirm.kind === "start") return { title: "启动 fail2ban 服务", desc: "将执行 sudo -n systemctl start fail2ban 并启用已配置的 jail。", confirm: "确认启动" };
    if (confirm.kind === "stop") return { title: "停止 fail2ban 服务", desc: "将执行 sudo -n systemctl stop fail2ban，停止后所有 jail 不再拦截暴力破解。", confirm: "确认停止" };
    return { title: "重启 fail2ban 服务", desc: "将执行 sudo -n systemctl restart fail2ban，期间短暂中断防护。", confirm: "确认重启" };
  })();

  return (
    <div className="space-y-3" data-testid="mon-f2b-tab">
      {/* 状态卡片 */}
      <div className="glass-subtle relative overflow-hidden rounded-2xl p-4" data-testid="mon-f2b-status-card" data-state={status ? (!status.installed ? "not-installed" : status.active ? "active" : "inactive") : "loading"}>
        <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-rose-400/60 to-transparent" />
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <span
              className={cn(
                "relative flex size-11 shrink-0 items-center justify-center rounded-xl",
                !status
                  ? "bg-slate-500/15 text-slate-400"
                  : !status.installed
                    ? "bg-amber-500/15 text-amber-300"
                    : status.active
                      ? "bg-emerald-500/15 text-emerald-300"
                      : "bg-rose-500/15 text-rose-300",
              )}
            >
              {!status ? <Loader2 className="size-5 animate-spin" /> : status.active ? <ShieldCheck className="size-5" /> : <ShieldAlert className="size-5" />}
              {status ? (
                <span
                  className={cn(
                    "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-[#0a1020]",
                    !status.installed ? "bg-amber-400" : status.active ? "bg-emerald-400" : "bg-rose-400",
                  )}
                />
              ) : null}
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[15px] font-semibold text-slate-50">Fail2ban 防暴力破解</h2>
                {status ? (
                  <span
                    data-testid="mon-f2b-state-badge"
                    data-state={!status.installed ? "not-installed" : status.active ? "active" : "inactive"}
                    className={cn(
                      "rounded-full border px-2 py-px text-[10.5px] font-medium",
                      !status.installed
                        ? "border-amber-400/40 bg-amber-500/15 text-amber-200"
                        : status.active
                          ? "border-emerald-400/40 bg-emerald-500/15 text-emerald-200"
                          : "border-rose-400/40 bg-rose-500/15 text-rose-200",
                    )}
                  >
                    {!status.installed ? "未安装" : status.active ? "运行中" : "未运行"}
                  </span>
                ) : null}
              </div>
              <div className="mono mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-400">
                <span>主机 {hostName || hostId}</span>
                {status?.version ? <span data-testid="mon-f2b-version">{status.version}</span> : null}
                {status?.state ? <span>systemd: {status.state}</span> : null}
                {status?.active ? (
                  <span>
                    Jail <span className="text-slate-200">{jails.length}</span> 个 · 当前封禁 <span className="text-rose-300">{status.bannedTotal}</span> 个 IP
                  </span>
                ) : null}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button type="button" size="sm" variant="secondary" className="h-8" data-testid="btn-mon-f2b-refresh" disabled={loading || !hostId} onClick={() => void load()}>
              <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
              刷新
            </Button>
            {status?.active ? (
              <>
                <Button type="button" size="sm" variant="secondary" className="h-8" data-testid="btn-mon-f2b-ban-ip" onClick={() => setBanOpen(true)}>
                  <Ban className="size-3.5" />
                  封禁 IP
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-8"
                  data-testid="btn-mon-f2b-reload"
                  disabled={actionBusy !== null}
                  onClick={() => setConfirm({ kind: "reload" })}
                >
                  <RotateCw className={cn("size-3.5", actionBusy?.startsWith("reload") && "animate-spin")} />
                  重载配置
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 border-rose-400/30 text-rose-200 hover:bg-rose-500/15"
                  data-testid="btn-mon-f2b-restart"
                  disabled={actionBusy !== null}
                  onClick={() => setConfirm({ kind: "restart" })}
                >
                  重启服务
                </Button>
              </>
            ) : status?.installed ? (
              <Button
                type="button"
                size="sm"
                variant="success"
                className="h-8"
                data-testid="btn-mon-f2b-start"
                disabled={actionBusy !== null}
                onClick={() => setConfirm({ kind: "start" })}
              >
                启动服务
              </Button>
            ) : null}
          </div>
        </div>

        {status && !status.installed ? (
          <div className="mt-3 flex items-start gap-2 rounded-xl border border-amber-400/25 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-100" data-testid="mon-f2b-not-installed">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <div className="space-y-1">
              <div className="font-medium">目标主机尚未安装 fail2ban</div>
              <div className="text-[11.5px] text-amber-100/80">
                可在终端执行 <code className="mono rounded bg-black/30 px-1 py-px">sudo apt-get install -y fail2ban</code> 安装，或在「软件中心」中安装 Fail2ban 工具，安装并启动后点击刷新。
              </div>
            </div>
          </div>
        ) : null}
        {status && status.installed && !status.active ? (
          <div className="mt-3 flex items-start gap-2 rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-100" data-testid="mon-f2b-inactive">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <div className="space-y-1">
              <div className="font-medium">fail2ban 已安装但服务未运行（systemd 状态：{status.state || "unknown"}）</div>
              <div className="text-[11.5px] text-rose-100/80">点击右上角「启动服务」执行 systemctl start fail2ban；若需开机自启请另行 enable。启动前不会展示 jail 列表。</div>
            </div>
          </div>
        ) : null}
        {error && status && status.installed && status.active ? (
          <div className="mt-3 flex items-start gap-2 rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-100" data-testid="mon-f2b-error">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <span>{error}</span>
          </div>
        ) : null}
        {!status && error ? (
          <div className="mt-3 flex flex-col items-start gap-2 rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-100" data-testid="mon-f2b-error">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <span>无法获取 fail2ban 状态：{error}</span>
            </div>
            <Button type="button" size="sm" variant="secondary" onClick={() => void load()}>
              <RefreshCw className="size-3.5" />
              重试
            </Button>
          </div>
        ) : null}
        {lastOutput ? (
          <div className="mono mt-3 flex items-start justify-between gap-2 rounded-lg border border-white/[0.06] bg-[#050912]/80 px-2.5 py-1.5 text-[10.5px] text-slate-400" data-testid="mon-f2b-last-output">
            <span className="break-all">最近操作输出：{lastOutput.split("\n")[0]}</span>
            <button type="button" className="shrink-0 text-slate-500 hover:text-slate-200" onClick={() => setLastOutput(null)} aria-label="关闭输出">
              ✕
            </button>
          </div>
        ) : null}
      </div>

      {/* Jail 列表 */}
      {status?.active ? (
        jails.length === 0 ? (
          <EmptyState compact icon={<Shield className="size-6" />} title="没有启用的 jail" description="在 /etc/fail2ban/jail.local 中配置 jail 后执行「重载配置」。" />
        ) : (
          <div className="space-y-2" data-testid="mon-f2b-jails">
            {jails.map((j) => {
              const open = expanded === j.name;
              const d = detail[j.name];
              return (
                <div key={j.name} data-testid={`mon-f2b-jail-${j.name}`} className="glass-subtle overflow-hidden rounded-2xl border border-white/[0.07]">
                  <div className="flex flex-col gap-2.5 px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between">
                    <button
                      type="button"
                      onClick={() => toggleExpand(j.name)}
                      aria-expanded={open}
                      data-testid={`btn-mon-f2b-jail-expand-${j.name}`}
                      className="flex min-w-0 flex-1 items-center gap-3 text-left"
                    >
                      <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-lg", ["sshd", "ssh"].includes(j.name.toLowerCase()) ? "bg-rose-500/15 text-rose-300" : "bg-cyan-500/15 text-cyan-300")}>
                        <Lock className="size-4" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="mono text-[13px] font-semibold text-slate-100">{j.name}</span>
                          {["sshd", "ssh"].includes(j.name.toLowerCase()) ? (
                            <span className="rounded-full border border-rose-400/30 bg-rose-500/10 px-1.5 py-px text-[10px] text-rose-200">系统 jail</span>
                          ) : null}
                        </div>
                        <div className="mono mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] text-slate-400">
                          <span data-testid={`mon-f2b-jail-stats-${j.name}`}>
                            当前失败 <span className="text-amber-300">{j.currentlyFailed}</span> · 累计失败 <span className="text-slate-200">{j.totalFailed}</span> · 当前封禁 <span className="text-rose-300">{j.currentlyBanned}</span> · 累计封禁 <span className="text-slate-200">{j.totalBanned}</span>
                          </span>
                          {j.bantime ? <span>封禁时长 {formatDuration(j.bantime)}</span> : null}
                          {j.maxretry ? <span>重试 {j.maxretry} 次</span> : null}
                        </div>
                      </div>
                      <ChevronDown className={cn("size-4 shrink-0 text-slate-400 transition-transform", open && "rotate-180")} />
                    </button>
                  </div>
                  <div className="border-t border-white/[0.05] px-3.5 py-2.5">
                    <div className="flex flex-wrap items-center gap-1.5" data-testid={`mon-f2b-banned-${j.name}`}>
                      {(j.bannedIps || []).length === 0 ? (
                        <span className="text-[11px] text-slate-500">当前没有封禁的 IP</span>
                      ) : (
                        (j.bannedIps || []).map((ip) => (
                          <span
                            key={ip}
                            data-testid={`mon-f2b-banned-chip-${j.name}-${ip}`}
                            className="mono inline-flex items-center gap-1 rounded-lg border border-rose-400/25 bg-rose-500/10 py-0.5 pl-2 pr-1 text-[11px] text-rose-100"
                          >
                            {ip}
                            <button
                              type="button"
                              data-testid={`btn-mon-f2b-unban-${j.name}-${ip}`}
                              title={`解封 ${ip}`}
                              aria-label={`解封 ${ip}`}
                              disabled={actionBusy !== null}
                              onClick={() => setConfirm({ kind: "unban", jail: j.name, ip })}
                              className="rounded p-0.5 text-rose-200/80 transition-colors hover:bg-rose-400/25 hover:text-white disabled:opacity-50"
                            >
                              <Unlock className="size-3" />
                            </button>
                          </span>
                        ))
                      )}
                    </div>
                  </div>
                  {open ? (
                    <div className="border-t border-white/[0.05] bg-[#050912]/50 px-3.5 py-3 text-[11px] text-slate-300" data-testid={`mon-f2b-jail-detail-${j.name}`}>
                      {detailLoading === j.name && !d ? (
                        <div className="flex items-center gap-2 text-slate-500">
                          <Loader2 className="size-3.5 animate-spin" /> 正在读取 jail 详情…
                        </div>
                      ) : d ? (
                        <div className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3 lg:grid-cols-6">
                          {[
                            { k: "findtime", v: d.findtime !== undefined ? `${d.findtime}s` : "-" },
                            { k: "bantime", v: d.bantime !== undefined ? formatDuration(d.bantime) : "-" },
                            { k: "maxretry", v: d.maxretry !== undefined ? String(d.maxretry) : "-" },
                            { k: "ignoreself", v: d.status?.ignoreself === undefined || d.status?.ignoreself === null ? "-" : d.status.ignoreself ? "是" : "否" },
                          ].map((f) => (
                            <div key={f.k}>
                              <div className="text-[10px] uppercase tracking-wider text-slate-500">{f.k}</div>
                              <div className="mono mt-0.5 text-slate-100">{f.v}</div>
                            </div>
                          ))}
                          <div className="col-span-2">
                            <div className="text-[10px] uppercase tracking-wider text-slate-500">logpath</div>
                            <div className="mono mt-0.5 break-all text-slate-100">{d.logpath || j.logpath || "-"}</div>
                          </div>
                        </div>
                      ) : (
                        <div className="text-slate-500">暂无详情</div>
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )
      ) : null}

      {/* 配置查看 */}
      {status?.installed ? (
        <div className="glass-subtle rounded-2xl border border-white/[0.07]">
          <button
            type="button"
            data-testid="btn-mon-f2b-config-toggle"
            aria-expanded={cfgOpen}
            onClick={() => {
              const next = !cfgOpen;
              setCfgOpen(next);
              if (next && !config) void loadConfig();
            }}
            className="flex w-full items-center justify-between gap-2 px-3.5 py-3 text-left"
          >
            <span className="flex items-center gap-2 text-xs font-medium text-slate-200">
              <FileCode2 className="size-4 text-cyan-300" />
              查看 fail2ban 配置（/etc/fail2ban/jail.local，只读）
            </span>
            <ChevronDown className={cn("size-4 text-slate-400 transition-transform", cfgOpen && "rotate-180")} />
          </button>
          {cfgOpen ? (
            <div className="border-t border-white/[0.05] px-3.5 py-3" data-testid="mon-f2b-config-panel">
              {configLoading ? (
                <div className="flex items-center gap-2 text-xs text-slate-500">
                  <Loader2 className="size-3.5 animate-spin" /> 正在读取…
                </div>
              ) : config ? (
                <div className="space-y-2">
                  <div className="mono flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-slate-500">
                    <span>{config.path} · {config.exists ? "存在" : "不存在"}</span>
                    {config.jailD && config.jailD.length > 0 ? <span>jail.d: {config.jailD.join(", ")}</span> : null}
                  </div>
                  {config.note ? <div className="text-[11px] text-amber-200/80">{config.note}</div> : null}
                  {config.exists ? (
                    <pre className="scrollbar-thin mono max-h-[260px] overflow-auto rounded-lg border border-white/[0.06] bg-[#050912]/90 p-3 text-[11px] leading-relaxed text-slate-300">{config.content || "（空文件）"}</pre>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 确认框 */}
      <ConfirmDialog
        open={Boolean(confirm)}
        onOpenChange={(v) => {
          if (!v) setConfirm(null);
        }}
        title={confirmText.title}
        description={confirmText.desc}
        confirmText={confirmText.confirm}
        danger={confirm?.kind !== "unban" && confirm?.kind !== "reload"}
        onConfirm={handleConfirm}
        testId="mon-f2b-confirm-dialog"
        confirmTestId="btn-mon-f2b-confirm"
      />

      {/* 封禁 IP 对话框 */}
      <BanIPDialog
        open={banOpen}
        onOpenChange={setBanOpen}
        jails={jails}
        busy={actionBusy !== null}
        onConfirm={async (jail, ip) => {
          await doAction({ action: "ban", jail, ip }, `已封禁 ${ip}`);
        }}
      />
    </div>
  );
}
