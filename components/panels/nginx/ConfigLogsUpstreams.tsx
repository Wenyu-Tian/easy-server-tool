"use client";

import * as React from "react";
import {
  Activity,
  AlertTriangle,
  Check,
  Copy,
  FileCode2,
  History,
  Layers,
  Loader2,
  Network,
  RefreshCw,
  Save,
  Server,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { EmptyState } from "@/components/ui/empty-state";
import { cn, copyToClipboard } from "@/lib/utils";
import {
  errMsg,
  nginxApi,
  type ConfigResponse,
  type ConfigSaveResponse,
  type LogsResponse,
  type NginxApiError,
  type Upstream,
  type UpstreamsResponse,
} from "./types";

/* ------------------------------ 主配置 ------------------------------ */

export interface ConfigTabProps {
  hostId: string;
  onNotify: (msg: string, type?: "info" | "success" | "error") => void;
  onChanged: () => void;
}

export function ConfigTab({ hostId, onNotify, onChanged }: ConfigTabProps) {
  const [path, setPath] = React.useState("/etc/nginx/nginx.conf");
  const [content, setContent] = React.useState("");
  const [original, setOriginal] = React.useState("");
  const [backups, setBackups] = React.useState<string[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [reloading, setReloading] = React.useState(false);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [saveDetails, setSaveDetails] = React.useState<string | null>(null);
  const [savedAt, setSavedAt] = React.useState<number | null>(null);
  const seqRef = React.useRef(0);

  const load = React.useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await nginxApi<ConfigResponse>(`/config?hostId=${encodeURIComponent(hostId)}`);
      if (seq !== seqRef.current) return;
      setPath(res.path || "/etc/nginx/nginx.conf");
      setContent(res.content || "");
      setOriginal(res.content || "");
      setBackups(res.backups || []);
      setSaveError(null);
      setSaveDetails(null);
    } catch (err) {
      if (seq !== seqRef.current) return;
      setLoadError(errMsg(err));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [hostId]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const dirty = content !== original;

  const handleSave = async () => {
    if (saving) return;
    setSaveError(null);
    setSaveDetails(null);
    if (!content.trim()) {
      setSaveError("配置内容不能为空");
      return;
    }
    setSaving(true);
    try {
      const res = await nginxApi<ConfigSaveResponse>("/config/save", {
        method: "POST",
        body: JSON.stringify({ hostId, content, reload: true }),
      });
      setOriginal(content);
      setSavedAt(Date.now());
      setBackups((prev) => (res.backup ? [res.backup.split("/").pop() || res.backup, ...prev].slice(0, 40) : prev));
      onNotify(res.reloaded ? "主配置已保存、通过校验并重载 nginx" : "主配置已保存并通过校验（nginx 未在运行，未执行重载）", "success");
      onChanged();
      void load();
    } catch (err) {
      const e = err as NginxApiError;
      setSaveError(errMsg(err));
      setSaveDetails(e?.details || e?.output || (e?.data && typeof e.data.details === "string" ? (e.data.details as string) : undefined) || null);
      onNotify(`保存主配置失败：${errMsg(err)}`, "error");
    } finally {
      setSaving(false);
    }
  };

  const handleReload = async () => {
    if (reloading) return;
    setReloading(true);
    try {
      const res = await nginxApi<{ ok: boolean; output: string }>("/service", {
        method: "POST",
        body: JSON.stringify({ hostId, action: "reload" }),
      });
      onNotify(res.ok ? "nginx 重载成功" : "nginx 重载失败", res.ok ? "success" : "error");
      onChanged();
    } catch (err) {
      const e = err as NginxApiError;
      setSaveError(errMsg(err));
      setSaveDetails(e?.output || e?.details || null);
      onNotify(`重载失败：${errMsg(err)}`, "error");
    } finally {
      setReloading(false);
    }
  };

  if (loading && !content) {
    return (
      <div className="glass-panel flex items-center justify-center gap-2 rounded-2xl py-14 text-sm text-slate-400" data-testid="nginx-config-tab">
        <Loader2 className="size-4 animate-spin text-emerald-300" />
        正在读取 nginx.conf…
      </div>
    );
  }

  return (
    <div className="space-y-3" data-testid="nginx-config-tab">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-2">
          <span className="icon-tile size-8 shrink-0 rounded-lg text-emerald-300">
            <FileCode2 className="size-4" />
          </span>
          <div className="min-w-0">
            <div className="mono truncate text-xs text-slate-200" data-testid="nginx-config-path">
              {path}
            </div>
            <div className="text-[11px] text-slate-500">
              {dirty ? "有未保存的修改" : savedAt ? "已保存" : "与远端内容一致"}
              {backups.length > 0 ? ` · ${backups.length} 个历史备份` : ""}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button type="button" size="sm" variant="ghost" className="h-8 px-2.5" onClick={() => void load()} disabled={loading || saving} title="重新读取" aria-label="重新读取主配置">
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-8"
            data-testid="btn-nginx-config-reload"
            disabled={reloading || saving}
            onClick={() => void handleReload()}
            title="systemctl reload nginx"
            aria-label="重新加载 nginx"
          >
            {reloading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
            重新加载
          </Button>
          <Button
            type="button"
            size="sm"
            variant="success"
            className="h-8"
            data-testid="btn-nginx-config-save"
            disabled={saving || reloading || loading}
            onClick={() => void handleSave()}
            title="先校验 nginx -t，通过后备份并保存"
            aria-label="测试并保存主配置"
          >
            {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
            {saving ? "校验并保存中…" : "测试并保存"}
          </Button>
        </div>
      </div>

      {loadError ? (
        <div className="flex items-center gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200" role="alert">
          <AlertTriangle className="size-3.5 shrink-0" />
          <span className="flex-1">读取主配置失败：{loadError}</span>
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => void load()}>
            重试
          </Button>
        </div>
      ) : null}

      <div className="overflow-hidden rounded-2xl border border-white/[0.09] bg-[#060b17] focus-within:border-emerald-400/45 focus-within:shadow-[0_0_0_3px_rgba(52,211,153,0.08)]">
        <div className="flex items-center gap-1.5 border-b border-white/[0.06] bg-white/[0.02] px-3 py-1.5">
          <span className="size-2 rounded-full bg-rose-400/70" />
          <span className="size-2 rounded-full bg-amber-400/70" />
          <span className="size-2 rounded-full bg-emerald-400/70" />
          <span className="mono ml-1.5 truncate text-[10px] text-slate-500">nginx.conf</span>
          <span className="mono ml-auto text-[10px] text-slate-500">{content.split("\n").length} 行</span>
        </div>
        <textarea
          data-testid="nginx-config-editor"
          aria-label="nginx.conf 主配置内容"
          value={content}
          onChange={(e) => setContent(e.target.value)}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          disabled={saving || loading}
          className="mono scrollbar-thin block min-h-[380px] w-full resize-y bg-transparent px-3.5 py-3 text-[12.5px] leading-[1.65] text-emerald-50/90 placeholder:text-slate-600 focus:outline-none disabled:opacity-60"
          style={{ fontFamily: 'var(--font-mono), "JetBrains Mono Variable", ui-monospace, monospace' }}
        />
      </div>

      {saveError ? (
        <div data-testid="nginx-config-error" role="alert" className="overflow-hidden rounded-xl border border-rose-400/35 bg-rose-500/10">
          <div className="flex items-start gap-2 px-3.5 py-3">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-rose-300" />
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold text-rose-200">{saveError}</div>
              {saveDetails ? (
                <pre
                  data-testid="nginx-config-error-details"
                  className="mono scrollbar-thin mt-2 max-h-[180px] overflow-auto whitespace-pre-wrap rounded-lg border border-rose-400/20 bg-[#1a0710]/70 px-2.5 py-2 text-[11px] leading-relaxed text-rose-100/90"
                >
                  {saveDetails}
                </pre>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {backups.length > 0 ? (
        <div className="glass-panel rounded-2xl p-3.5" data-testid="nginx-config-backups">
          <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-slate-300">
            <History className="size-3.5 text-emerald-300" />
            备份记录
            <span className="mono text-[10px] font-normal text-slate-500">/etc/nginx/.nebula-backups/</span>
          </div>
          <div className="scrollbar-thin flex max-h-[96px] flex-wrap gap-1.5 overflow-y-auto">
            {backups.map((b) => (
              <span key={b} className="mono rounded-md border border-white/[0.08] bg-white/[0.03] px-1.5 py-0.5 text-[10.5px] text-slate-400" title={b}>
                {b}
              </span>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------ 日志 ------------------------------ */

export interface LogsTabProps {
  hostId: string;
  onNotify: (msg: string, type?: "info" | "success" | "error") => void;
}

const LOG_LINE_OPTIONS = [100, 200, 500];

export function LogsTab({ hostId, onNotify }: LogsTabProps) {
  const [type, setType] = React.useState<"access" | "error">("access");
  const [linesCount, setLinesCount] = React.useState(200);
  const [data, setData] = React.useState<LogsResponse | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = React.useState(false);
  const [autoScroll, setAutoScroll] = React.useState(true);
  const [copied, setCopied] = React.useState(false);
  const boxRef = React.useRef<HTMLDivElement | null>(null);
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
      const seq = ++seqRef.current;
      if (!opts.silent) setLoading(true);
      setError(null);
      try {
        const res = await nginxApi<LogsResponse>(`/logs?hostId=${encodeURIComponent(hostId)}&type=${type}&lines=${linesCount}`);
        if (seq !== seqRef.current || !mountedRef.current) return;
        setData(res);
      } catch (err) {
        if (seq !== seqRef.current || !mountedRef.current) return;
        setError(errMsg(err));
        if (!opts.silent) onNotify(`读取日志失败：${errMsg(err)}`, "error");
      } finally {
        if (seq === seqRef.current && mountedRef.current) setLoading(false);
      }
    },
    [hostId, type, linesCount, onNotify],
  );

  React.useEffect(() => {
    setData(null);
    void load();
  }, [load]);

  React.useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      void load({ silent: true });
    }, 3000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, load]);

  React.useEffect(() => {
    if (!autoScroll) return;
    const el = boxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [data?.lines.length, data?.type, autoScroll]);

  const lines = data?.lines || [];

  return (
    <div className="space-y-3" data-testid="nginx-logs-tab">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center rounded-xl border border-white/[0.09] bg-white/[0.03] p-1" role="group" aria-label="日志类型">
            {(["access", "error"] as const).map((t) => (
              <button
                key={t}
                type="button"
                data-testid={`nginx-log-type-${t}`}
                aria-pressed={type === t}
                onClick={() => setType(t)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-all",
                  type === t
                    ? t === "error"
                      ? "bg-rose-400/15 text-rose-200 ring-1 ring-inset ring-rose-400/35"
                      : "bg-emerald-400/15 text-emerald-200 ring-1 ring-inset ring-emerald-400/35"
                    : "text-slate-400 hover:text-slate-200",
                )}
              >
                <Terminal className="size-3" />
                {t === "access" ? "Access 日志" : "Error 日志"}
              </button>
            ))}
          </div>
          <select
            data-testid="nginx-log-lines"
            aria-label="日志行数"
            value={linesCount}
            onChange={(e) => setLinesCount(Number(e.target.value))}
            className="mono h-8 rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.8)] px-2 text-xs text-slate-200 focus:border-emerald-400/60 focus:outline-none"
          >
            {LOG_LINE_OPTIONS.map((n) => (
              <option key={n} value={n}>
                最近 {n} 行
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex cursor-pointer items-center gap-2 text-[11px] text-slate-400">
            <Switch data-testid="nginx-log-autorefresh" checked={autoRefresh} onCheckedChange={setAutoRefresh} aria-label="每 3 秒自动刷新" />
            自动刷新
          </label>
          <label className="inline-flex cursor-pointer items-center gap-2 text-[11px] text-slate-400">
            <Switch data-testid="nginx-log-autoscroll" checked={autoScroll} onCheckedChange={setAutoScroll} aria-label="自动滚动到底部" />
            自动滚动
          </label>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-8"
            data-testid="btn-nginx-log-refresh"
            onClick={() => void load()}
            disabled={loading}
            title="刷新日志"
            aria-label="刷新日志"
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            刷新
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-8 px-2.5"
            data-testid="btn-nginx-log-copy"
            onClick={async () => {
              const ok = await copyToClipboard(lines.join("\n"));
              setCopied(ok);
              onNotify(ok ? "日志已复制到剪贴板" : "复制失败", ok ? "success" : "error");
              window.setTimeout(() => setCopied(false), 1500);
            }}
            disabled={lines.length === 0}
            title="复制全部日志"
            aria-label="复制日志"
          >
            {copied ? <Check className="size-3.5 text-emerald-300" /> : <Copy className="size-3.5" />}
            复制
          </Button>
        </div>
      </div>

      <div className="mono flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-[10.5px] text-slate-500">
        <span data-testid="nginx-log-path" className="break-all">
          {data?.path || (type === "error" ? "/var/log/nginx/error.log" : "/var/log/nginx/access.log")}
        </span>
        {data?.available ? (
          <span className="inline-flex items-center gap-1 text-emerald-300/80">
            <Activity className="size-3" />
            {lines.length} 行
          </span>
        ) : null}
        {autoRefresh ? <span className="text-cyan-300/80">每 3 秒自动刷新中…</span> : null}
      </div>

      {error ? (
        <div className="flex items-center gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200" role="alert">
          <AlertTriangle className="size-3.5 shrink-0" />
          <span className="flex-1">{error}</span>
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => void load()}>
            重试
          </Button>
        </div>
      ) : null}

      <div className="overflow-hidden rounded-2xl border border-white/[0.09] bg-[#050912]">
        <div className="flex items-center gap-1.5 border-b border-white/[0.06] bg-white/[0.02] px-3 py-1.5">
          <span className="size-2 rounded-full bg-rose-400/70" />
          <span className="size-2 rounded-full bg-amber-400/70" />
          <span className="size-2 rounded-full bg-emerald-400/70" />
          <span className="mono ml-1.5 text-[10px] text-slate-500">{type === "access" ? "access.log" : "error.log"}</span>
        </div>
        <div ref={boxRef} data-testid="nginx-log-viewer" className="scrollbar-thin h-[400px] overflow-auto px-3 py-2.5 text-[11.5px] leading-[1.7]">
          {loading && lines.length === 0 ? (
            <div className="flex h-full items-center justify-center gap-2 text-slate-400">
              <Loader2 className="size-4 animate-spin text-emerald-300" />
              正在读取日志…
            </div>
          ) : data && !data.available ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center font-sans" data-testid="nginx-log-unavailable">
              <Terminal className="size-7 text-slate-600" />
              <div className="text-sm font-medium text-slate-300">{type === "access" ? "Access 日志不可用" : "Error 日志不可用"}</div>
              <div className="max-w-sm text-xs leading-relaxed text-slate-500">
                {data.error || "该主机可能使用了自定义日志路径，或当前用户权限不足无法读取日志文件。"}
              </div>
              <div className="mono text-[10.5px] text-slate-600">{data.path}</div>
            </div>
          ) : lines.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center font-sans" data-testid="nginx-log-empty">
              <Terminal className="size-7 text-slate-600" />
              <div className="text-sm font-medium text-slate-300">日志为空</div>
              <div className="text-xs text-slate-500">该日志文件当前还没有任何内容，访问站点后日志会实时写入。</div>
            </div>
          ) : (
            lines.map((line, i) => (
              <div
                key={`${i}-${line.slice(0, 24)}`}
                className={cn(
                  "whitespace-pre-wrap break-all border-l-2 pl-2.5",
                  type === "error" && /\[(error|crit|alert|emerg)\]/.test(line)
                    ? "border-rose-400/50 text-rose-200/90"
                    : type === "error" && /\[warn\]/.test(line)
                      ? "border-amber-400/50 text-amber-200/90"
                      : type === "error"
                        ? "border-emerald-400/40 text-slate-300"
                        : "border-transparent text-slate-300 hover:bg-white/[0.03]",
                )}
              >
                {line || " "}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------ 上游 ------------------------------ */

export interface UpstreamsTabProps {
  hostId: string;
  loading: boolean;
  error: string | null;
  upstreams: Upstream[];
  onRefresh: () => void;
}

export function UpstreamsTab({ hostId, loading, error, upstreams, onRefresh }: UpstreamsTabProps) {
  const [local, setLocal] = React.useState<Upstream[] | null>(null);
  const [localLoading, setLocalLoading] = React.useState(false);
  const [localError, setLocalError] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    setLocalLoading(true);
    setLocalError(null);
    try {
      const res = await nginxApi<UpstreamsResponse>(`/upstreams?hostId=${encodeURIComponent(hostId)}`);
      setLocal(res.upstreams || []);
    } catch (err) {
      setLocalError(errMsg(err));
    } finally {
      setLocalLoading(false);
    }
  }, [hostId]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const list = local ?? upstreams;
  const busy = localLoading || loading;
  const err = localError || error;

  return (
    <div className="space-y-3" data-testid="nginx-upstreams-tab">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs text-slate-400">
          <Network className="size-3.5 text-emerald-300" />
          <span>
            共 <span className="font-medium text-slate-200">{list.length}</span> 个 upstream 负载均衡池
          </span>
        </div>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="h-8"
          data-testid="btn-nginx-upstreams-refresh"
          onClick={() => {
            void load();
            onRefresh();
          }}
          disabled={busy}
          title="刷新上游列表"
          aria-label="刷新上游列表"
        >
          <RefreshCw className={cn("size-3.5", busy && "animate-spin")} />
          刷新
        </Button>
      </div>

      {err ? (
        <div className="flex items-center gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200" role="alert">
          <AlertTriangle className="size-3.5 shrink-0" />
          <span className="flex-1">{err}</span>
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => void load()}>
            重试
          </Button>
        </div>
      ) : null}

      {busy && list.length === 0 ? (
        <div className="glass-panel flex items-center justify-center gap-2 rounded-2xl py-14 text-sm text-slate-400">
          <Loader2 className="size-4 animate-spin text-emerald-300" />
          正在解析 upstream 配置…
        </div>
      ) : list.length === 0 ? (
        <div className="glass-panel rounded-2xl" data-testid="nginx-upstreams-empty">
          <EmptyState
            compact
            icon={<Layers className="size-6" />}
            title="尚未配置 upstream"
            description="在所有站点配置、conf.d 或 nginx.conf 中定义 upstream { server ...; } 后，这里会展示每个负载均衡池的后端节点、权重、backup 与 down 状态。"
          />
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2" data-testid="nginx-upstream-list">
          {list.map((u, idx) => (
            <div
              key={`${u.site || ""}-${u.name}-${idx}`}
              data-testid={`upstream-card-${u.name}`}
              className="glass-panel group relative overflow-hidden rounded-2xl p-4"
            >
              <div className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-transparent via-violet-400/70 to-transparent" />
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-violet-400/[0.12] text-violet-200 ring-1 ring-inset ring-violet-400/25">
                    <Layers className="size-4" />
                  </span>
                  <div className="min-w-0">
                    <h3 className="mono truncate text-sm font-semibold text-slate-50">{u.name}</h3>
                    <div className="mono truncate text-[10.5px] text-slate-500" title={u.site}>
                      {u.site ? (u.site === "nginx.conf" ? "来源：nginx.conf" : `所在站点：${u.site}`) : "来源：未知"}
                    </div>
                  </div>
                </div>
                <span className="shrink-0 rounded-full border border-white/[0.09] bg-white/[0.03] px-2 py-0.5 text-[10.5px] text-slate-400">
                  {u.servers?.length || 0} 个后端
                </span>
              </div>
              <div className="mt-3 space-y-1.5">
                {(u.servers || []).length === 0 ? (
                  <div className="text-[11.5px] text-slate-500">该 upstream 暂无 server 节点</div>
                ) : (
                  (u.servers || []).map((s, i) => (
                    <div
                      key={`${s.addr}-${i}`}
                      className={cn(
                        "flex flex-wrap items-center gap-1.5 rounded-lg border border-white/[0.06] bg-white/[0.025] px-2.5 py-1.5",
                        s.down && "opacity-60",
                      )}
                    >
                      <Server className={cn("size-3 shrink-0", s.down ? "text-slate-500" : "text-emerald-300")} />
                      <span className="mono truncate text-[12px] text-slate-200">{s.addr}</span>
                      {typeof s.weight === "number" && s.weight > 0 ? (
                        <span className="mono rounded-md border border-cyan-400/25 bg-cyan-400/[0.08] px-1.5 py-px text-[10px] text-cyan-200" title="权重">
                          weight={s.weight}
                        </span>
                      ) : null}
                      {s.backup ? (
                        <span className="rounded-md border border-amber-400/30 bg-amber-400/10 px-1.5 py-px text-[10px] font-medium text-amber-200" title="备用节点">
                          backup
                        </span>
                      ) : null}
                      {s.down ? (
                        <span className="rounded-md border border-rose-400/30 bg-rose-400/10 px-1.5 py-px text-[10px] font-medium text-rose-300" title="已下线">
                          down
                        </span>
                      ) : null}
                    </div>
                  ))
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      {loading && list.length > 0 ? <div className="sr-only">加载中</div> : null}
      {list.length > 0 ? (
        <div className="flex items-center gap-1.5 px-1 text-[10.5px] text-slate-500">
          <ShieldCheck className="size-3 text-emerald-300/70" />
          upstream 由站点配置与 nginx.conf 解析汇总，修改请前往「站点」或「主配置」标签页。
        </div>
      ) : null}
    </div>
  );
}
