"use client";

import * as React from "react";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  Boxes,
  CheckCircle2,
  ChevronDown,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileArchive,
  FileText,
  FolderOpen,
  Globe,
  HeartPulse,
  Loader2,
  Package,
  Palette,
  Play,
  Plug,
  PlugZap,
  Power,
  Puzzle,
  RefreshCw,
  RotateCcw,
  ScrollText,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { api, errorMessage } from "@/lib/api";
import { cn, formatDateTime, formatRelativeTime } from "@/lib/utils";
import type { HostPublic } from "@/lib/types";
import {
  CATEGORY_LABELS,
  PERMISSION_LABELS,
  PLUGIN_STATUS_LABEL,
  emitPluginsChanged,
  type PluginLogsResponse,
  type PluginView,
  type SamplePlugin,
} from "@/components/plugins/types";

export interface PluginsPanelProps {
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
  onNavigate?: (view: string) => void;
  onOpenPluginPanel?: (pluginId: string, panelId?: string) => void;
  hosts?: HostPublic[];
}

const ICONS: Record<string, LucideIcon> = {
  Activity,
  Boxes,
  Code2,
  Download,
  ExternalLink,
  FileArchive,
  FileText,
  FolderOpen,
  Globe,
  HeartPulse,
  Package,
  Palette,
  Play,
  Plug,
  PlugZap,
  Power,
  Puzzle,
  ScrollText,
  ShieldCheck,
  Sparkles,
  Terminal,
  Zap,
};

function resolveIcon(name?: string): LucideIcon {
  if (!name) return Puzzle;
  return ICONS[name] || Puzzle;
}

function useNotify(onNotify?: PluginsPanelProps["onNotify"]) {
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

/* ---------------- 状态点 ---------------- */

function StatusBadge({ plugin }: { plugin: PluginView }) {
  const status = plugin.status;
  const label = !plugin.enabled ? "已禁用" : PLUGIN_STATUS_LABEL[status] || status;
  const cls =
    !plugin.enabled || status === "stopped"
      ? "border-slate-500/40 bg-slate-500/10 text-slate-300"
      : status === "running"
        ? "border-emerald-400/35 bg-emerald-400/10 text-emerald-300"
        : status === "starting"
          ? "border-amber-400/35 bg-amber-400/10 text-amber-200"
          : "border-rose-400/40 bg-rose-400/10 text-rose-300";
  const dotCls =
    !plugin.enabled || status === "stopped"
      ? "bg-slate-400"
      : status === "running"
        ? "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]"
        : status === "starting"
          ? "bg-amber-300 animate-pulse shadow-[0_0_8px_rgba(252,211,77,0.8)]"
          : "bg-rose-400 shadow-[0_0_8px_rgba(251,113,133,0.85)]";
  return (
    <span
      className={cn("inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium leading-tight", cls)}
      data-testid={`plugin-status-${plugin.id}`}
      data-status={!plugin.enabled ? "disabled" : status}
      title={plugin.lastError || label}
    >
      <span className={cn("size-1.5 rounded-full", dotCls)} aria-hidden />
      {label}
      {plugin.port ? <span className="mono font-normal opacity-70">:{plugin.port}</span> : null}
    </span>
  );
}

/* ---------------- 安装对话框 ---------------- */

type InstallTab = "upload" | "url" | "sample";

function InstallDialog({
  open,
  onOpenChange,
  samples,
  samplesLoading,
  onInstalled,
  notify,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  samples: SamplePlugin[];
  samplesLoading: boolean;
  onInstalled: (plugin: PluginView, warning?: string) => void;
  notify: PluginsPanelProps["onNotify"] extends undefined ? never : (msg: string, type?: "info" | "success" | "error") => void;
}) {
  const [tab, setTab] = React.useState<InstallTab>("sample");
  const [file, setFile] = React.useState<File | null>(null);
  const [dragOver, setDragOver] = React.useState(false);
  const [url, setUrl] = React.useState("");
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [enableAfter, setEnableAfter] = React.useState(true);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setError(null);
    setBusy(null);
    setFile(null);
    setUrl("");
    setDragOver(false);
    setTab("sample");
    setEnableAfter(true);
  }, [open]);

  const doInstallZip = async () => {
    if (!file) {
      setError("请选择要安装的插件 zip 文件");
      return;
    }
    if (!file.name.toLowerCase().endsWith(".zip")) {
      setError("仅支持 .zip 格式的插件包");
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      setError("插件包过大：最大允许 20MB");
      return;
    }
    setBusy("zip");
    setError(null);
    try {
      const fd = new FormData();
      fd.append("file", file, file.name);
      fd.append("enable", enableAfter ? "1" : "0");
      const res = await api<{ plugin: PluginView; warning?: string }>("/api/plugins/install", { method: "POST", body: fd });
      onInstalled(res.plugin, res.warning);
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const doInstallUrl = async () => {
    const trimmed = url.trim();
    if (!trimmed) {
      setError("请输入插件 zip 的下载地址");
      return;
    }
    if (!/^https?:\/\//i.test(trimmed)) {
      setError("下载地址需以 http:// 或 https:// 开头");
      return;
    }
    setBusy("url");
    setError(null);
    try {
      const res = await api<{ plugin: PluginView; warning?: string }>("/api/plugins/install", {
        method: "POST",
        body: JSON.stringify({ url: trimmed, enable: enableAfter }),
      });
      onInstalled(res.plugin, res.warning);
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const doInstallSample = async (sample: SamplePlugin) => {
    setBusy(`sample:${sample.id}`);
    setError(null);
    try {
      const res = await api<{ plugin: PluginView; warning?: string }>("/api/plugins/install", {
        method: "POST",
        body: JSON.stringify({ sample: sample.id, enable: enableAfter }),
      });
      onInstalled(res.plugin, res.warning);
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const tabs: { key: InstallTab; label: string; icon: LucideIcon }[] = [
    { key: "sample", label: "示例插件", icon: Sparkles },
    { key: "upload", label: "上传 ZIP", icon: Upload },
    { key: "url", label: "从 URL 安装", icon: Globe },
  ];

  return (
    <Dialog open={open} onOpenChange={(next) => (!busy ? onOpenChange(next) : undefined)}>
      <DialogPanel className="max-w-2xl" data-testid="plugin-install-dialog">
        <div className="flex shrink-0 items-center gap-3 border-b border-[rgba(148,178,255,0.1)] px-5 pb-3 pt-4">
          <div className="icon-tile size-9 shrink-0 rounded-xl text-cyan-300">
            <Download className="size-4" />
          </div>
          <DialogHeader className="min-w-0 flex-1">
            <DialogTitle className="text-base">安装插件</DialogTitle>
            <div className="truncate text-xs text-slate-400">上传 plugin.json 插件包（zip ≤ 20MB），或从示例插件一键体验数据包 / iframe 面板 / Sidecar 后端。</div>
          </DialogHeader>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 border-b border-[rgba(148,178,255,0.08)] px-5 py-2.5">
          {tabs.map((t) => {
            const Icon = t.icon;
            const active = tab === t.key;
            return (
              <button
                key={t.key}
                type="button"
                onClick={() => {
                  setTab(t.key);
                  setError(null);
                }}
                data-testid={`plugin-install-tab-${t.key}`}
                data-active={active ? "true" : "false"}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-all",
                  active
                    ? "bg-gradient-to-r from-cyan-400/16 to-violet-400/10 text-cyan-50 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.32)]"
                    : "text-slate-400 hover:bg-[rgba(148,178,255,0.06)] hover:text-slate-100",
                )}
              >
                <Icon className="size-3.5" />
                {t.label}
              </button>
            );
          })}
          <label className="ml-auto inline-flex cursor-pointer items-center gap-2 text-[11px] text-slate-400">
            <Switch checked={enableAfter} onCheckedChange={setEnableAfter} data-testid="plugin-install-enable-toggle" />
            安装后立即启用
          </label>
        </div>

        <DialogBody className="space-y-3 px-5 py-4">
          {error ? (
            <div className="flex items-start gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" role="alert" data-testid="plugin-install-error">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span className="break-words">{error}</span>
            </div>
          ) : null}

          {tab === "sample" ? (
            <div className="space-y-2">
              <div className="text-xs text-slate-400">
                示例插件来自仓库 <span className="font-mono text-slate-300">examples/plugins/</span>，安装只写入当前数据目录的插件目录，可随时卸载。
              </div>
              {samplesLoading ? (
                <div className="flex items-center justify-center gap-2 py-8 text-xs text-slate-400">
                  <Loader2 className="size-4 animate-spin text-cyan-300" />
                  正在读取示例插件…
                </div>
              ) : samples.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[rgba(148,178,255,0.18)] px-4 py-6 text-center text-xs text-slate-400" data-testid="plugin-samples-empty">
                  未找到示例插件目录（examples/plugins）。可通过「上传 ZIP」或「从 URL 安装」安装自己打包的插件。
                </div>
              ) : (
                <div className="grid gap-2 sm:grid-cols-1">
                  {samples.map((s) => {
                    const Icon = resolveIcon(s.icon);
                    const kindLabel = s.kind === "sidecar" ? "Sidecar 后端 + 面板" : s.kind === "iframe" ? "iframe 面板" : "纯数据包";
                    const kindCls =
                      s.kind === "sidecar"
                        ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-300"
                        : s.kind === "iframe"
                          ? "border-cyan-400/30 bg-cyan-400/10 text-cyan-200"
                          : "border-violet-400/30 bg-violet-400/10 text-violet-200";
                    const isBusy = busy === `sample:${s.id}`;
                    return (
                      <div
                        key={s.id}
                        data-testid={`plugin-sample-${s.id}`}
                        className="flex items-start gap-3 rounded-xl border border-[rgba(148,178,255,0.12)] bg-[rgba(8,13,28,0.55)] px-3.5 py-3 transition-colors hover:border-cyan-400/30"
                      >
                        <span
                          className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl border"
                          style={{ color: s.color, borderColor: `${s.color}44`, backgroundColor: `${s.color}14` }}
                        >
                          <Icon className="size-4" />
                        </span>
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold text-slate-100">{s.name}</span>
                            <span className="mono text-[11px] text-slate-500">v{s.version}</span>
                            <span className={cn("rounded-full border px-1.5 py-px text-[10px] font-medium", kindCls)}>{kindLabel}</span>
                            {s.installed ? (
                              <span className="rounded-full border border-slate-500/40 bg-slate-500/10 px-1.5 py-px text-[10px] text-slate-300">
                                {s.enabled ? "已安装 · 已启用" : "已安装 · 已禁用"}
                              </span>
                            ) : null}
                          </div>
                          <div className="text-xs leading-relaxed text-slate-400">{s.description}</div>
                          <div className="mono text-[10.5px] text-slate-500">id: {s.id}</div>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant={s.installed ? "outline" : "default"}
                          disabled={Boolean(busy) || s.installed}
                          onClick={() => void doInstallSample(s)}
                          data-testid={`btn-plugin-install-sample-${s.id}`}
                          className="shrink-0 gap-1.5"
                        >
                          {isBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
                          {s.installed ? "已安装" : isBusy ? "安装中…" : "安装"}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}

          {tab === "upload" ? (
            <div className="space-y-3">
              <div
                role="button"
                tabIndex={0}
                onClick={() => fileInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  const f = e.dataTransfer?.files?.[0];
                  if (f) {
                    setFile(f);
                    setError(null);
                  }
                }}
                data-testid="plugin-zip-dropzone"
                className={cn(
                  "flex cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border border-dashed px-5 py-8 text-center transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60",
                  dragOver
                    ? "border-cyan-400/70 bg-cyan-400/10"
                    : "border-[rgba(148,178,255,0.22)] bg-[rgba(8,13,28,0.5)] hover:border-cyan-400/45 hover:bg-[rgba(8,13,28,0.75)]",
                )}
              >
                <span className="flex size-11 items-center justify-center rounded-2xl border border-cyan-400/25 bg-cyan-400/10 text-cyan-300">
                  {file ? <FileArchive className="size-5" /> : <Upload className="size-5" />}
                </span>
                {file ? (
                  <>
                    <div className="text-sm font-medium text-slate-100">{file.name}</div>
                    <div className="text-xs text-slate-400">
                      {Math.max(1, Math.round(file.size / 1024))} KB · 点击或拖拽可更换文件
                    </div>
                  </>
                ) : (
                  <>
                    <div className="text-sm font-medium text-slate-100">拖拽 zip 插件包到此处，或点击选择文件</div>
                    <div className="text-xs text-slate-400">
                      zip 内需包含 <span className="mono text-slate-300">plugin.json</span>（根目录或单一顶层目录）；最大 20MB
                    </div>
                  </>
                )}
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".zip,application/zip"
                className="sr-only"
                data-testid="input-plugin-zip"
                onChange={(e) => {
                  const f = e.target.files?.[0] || null;
                  setFile(f);
                  setError(null);
                }}
              />
              <div className="rounded-xl border border-[rgba(148,178,255,0.1)] bg-[rgba(8,13,28,0.45)] px-3.5 py-2.5 text-[11.5px] leading-relaxed text-slate-400">
                <span className="font-medium text-slate-300">打包提示：</span>
                仓库内置 <span className="mono text-slate-300">examples/plugins/dist/*.zip</span> 可直接上传；
                也可运行 <span className="mono text-slate-300">node scripts/build-sample-plugins.mjs</span> 重新打包。
                安装时宿主会校验清单字段、路径穿越、符号链接与解压体积。
              </div>
            </div>
          ) : null}

          {tab === "url" ? (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <label htmlFor="plugin-url-input" className="text-xs font-medium text-slate-300">
                  插件 zip 下载地址
                </label>
                <Input
                  id="plugin-url-input"
                  data-testid="input-plugin-url"
                  type="url"
                  inputMode="url"
                  placeholder="https://example.com/plugins/hello-panel.zip"
                  value={url}
                  onChange={(e) => {
                    setUrl(e.target.value);
                    setError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !busy) {
                      e.preventDefault();
                      void doInstallUrl();
                    }
                  }}
                  disabled={Boolean(busy)}
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>
              <div className="rounded-xl border border-[rgba(148,178,255,0.1)] bg-[rgba(8,13,28,0.45)] px-3.5 py-2.5 text-[11.5px] leading-relaxed text-slate-400">
                仅支持 <span className="mono text-slate-300">http://</span> / <span className="mono text-slate-300">https://</span> 链接，宿主下载超时 20 秒、大小上限 20MB，下载后执行与上传相同的安全校验。
              </div>
            </div>
          ) : null}
        </DialogBody>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[rgba(148,178,255,0.1)] bg-[#070c1a]/60 px-5 py-3 backdrop-blur">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={Boolean(busy)} data-testid="btn-plugin-install-cancel">
            取消
          </Button>
          {tab === "sample" ? (
            <Button
              type="button"
              variant="ghost"
              onClick={() => setTab("upload")}
              disabled={Boolean(busy)}
              className="mr-auto text-xs text-slate-400"
              data-testid="btn-plugin-install-go-upload"
            >
              <Upload className="size-3.5" />
              改为上传 ZIP
            </Button>
          ) : (
            <Button
              type="button"
              onClick={() => void (tab === "upload" ? doInstallZip() : doInstallUrl())}
              disabled={Boolean(busy)}
              className="gap-1.5"
              data-testid="btn-plugin-install-submit"
            >
              {busy ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
              {busy ? "安装中…" : tab === "upload" ? "上传并安装" : "下载并安装"}
            </Button>
          )}
        </div>
      </DialogPanel>
    </Dialog>
  );
}

/* ---------------- 日志对话框 ---------------- */

function LogsDialog({
  plugin,
  open,
  onOpenChange,
}: {
  plugin: PluginView | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [data, setData] = React.useState<PluginLogsResponse | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = React.useState(true);
  const [copied, setCopied] = React.useState(false);
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const pluginId = plugin?.id || "";

  const load = React.useCallback(async (silent = false) => {
    if (!pluginId) return;
    if (!silent) setLoading(true);
    try {
      const res = await api<PluginLogsResponse>(`/api/plugins/${encodeURIComponent(pluginId)}/logs?lines=200`);
      setData(res);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      if (!silent) setLoading(false);
    }
  }, [pluginId]);

  React.useEffect(() => {
    if (!open || !pluginId) return;
    setData(null);
    setError(null);
    setCopied(false);
    void load();
    if (!autoRefresh) return;
    const id = window.setInterval(() => void load(true), 1500);
    return () => window.clearInterval(id);
  }, [open, pluginId, autoRefresh, load]);

  React.useEffect(() => {
    if (!open) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [data, open]);

  const lines = data?.lines || [];
  const text = lines.map((l) => `[${l.ts}] ${l.stream === "stderr" ? "ERR" : "OUT"} ${l.line}`).join("\n");

  const copyAll = async () => {
    try {
      await navigator.clipboard.writeText(text || "");
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("复制失败");
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPanel className="max-w-3xl" data-testid="plugin-logs-dialog">
        <div className="flex shrink-0 items-center gap-3 border-b border-[rgba(148,178,255,0.1)] px-5 pb-3 pt-4">
          <div className="icon-tile size-9 shrink-0 rounded-xl text-violet-300">
            <ScrollText className="size-4" />
          </div>
          <DialogHeader className="min-w-0 flex-1">
            <DialogTitle className="text-base">插件日志 · {plugin?.name || pluginId}</DialogTitle>
            <div className="flex items-center gap-2 text-xs text-slate-400">
              {data ? (
                data.running ? (
                  <span className="inline-flex items-center gap-1.5 text-emerald-300">
                    <span className="size-1.5 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]" />
                    运行中
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 text-slate-400">
                    <span className="size-1.5 rounded-full bg-slate-400" />
                    未运行
                  </span>
                )
              ) : null}
              <span>最近 {lines.length} 行（stdout / stderr 环形缓冲，最多 200 行）</span>
            </div>
          </DialogHeader>
          <Button type="button" variant="outline" size="sm" onClick={() => void load()} disabled={loading} className="gap-1.5" data-testid="btn-plugin-logs-refresh">
            {loading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
            刷新
          </Button>
        </div>
        <DialogBody className="px-5 py-3">
          {error ? (
            <div className="mb-2 flex items-start gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" role="alert">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          ) : null}
          <div
            ref={scrollRef}
            data-testid="plugin-logs-content"
            className="scrollbar-thin h-[46vh] min-h-[220px] overflow-auto rounded-xl border border-[rgba(148,178,255,0.12)] bg-[#03060f] px-3 py-2.5 font-mono text-[11.5px] leading-[1.7]"
          >
            {lines.length === 0 ? (
              <div className="flex h-full items-center justify-center text-xs text-slate-500">
                {loading ? "正在读取日志…" : plugin?.hasBackend ? "暂无日志输出（插件未启用、未运行或尚未写入任何日志）" : "该插件没有后端进程，因此没有运行日志"}
              </div>
            ) : (
              lines.map((l, i) => (
                <div key={`${l.ts}-${i}`} className={cn("flex gap-2 whitespace-pre-wrap break-all", l.stream === "stderr" ? "text-rose-300" : "text-slate-300")}>
                  <span className="shrink-0 select-none text-slate-600">{l.ts.slice(11, 23)}</span>
                  <span className={cn("w-8 shrink-0 select-none text-[10px] font-semibold uppercase", l.stream === "stderr" ? "text-rose-400/80" : "text-emerald-400/70")}>
                    {l.stream === "stderr" ? "err" : "out"}
                  </span>
                  <span className="min-w-0 flex-1">{l.line}</span>
                </div>
              ))
            )}
          </div>
          {plugin?.lastError ? (
            <div className="mt-2 rounded-xl border border-rose-400/25 bg-rose-500/8 px-3 py-2 text-xs text-rose-200">
              <span className="font-medium">最近错误：</span>
              {plugin.lastError}
            </div>
          ) : null}
        </DialogBody>
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[rgba(148,178,255,0.1)] bg-[#070c1a]/60 px-5 py-3 backdrop-blur">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-400">
            <Switch checked={autoRefresh} onCheckedChange={setAutoRefresh} data-testid="plugin-logs-auto-refresh" />
            自动刷新（1.5 秒）
          </label>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => void copyAll()} disabled={lines.length === 0} className="gap-1.5" data-testid="btn-plugin-logs-copy">
              {copied ? <CheckCircle2 className="size-3.5 text-emerald-300" /> : <Copy className="size-3.5" />}
              {copied ? "已复制" : "复制全部"}
            </Button>
            <Button type="button" size="sm" onClick={() => onOpenChange(false)} data-testid="btn-plugin-logs-close">
              关闭
            </Button>
          </div>
        </div>
      </DialogPanel>
    </Dialog>
  );
}

/* ---------------- 卸载确认对话框 ---------------- */

function UninstallDialog({
  plugin,
  open,
  onOpenChange,
  onConfirm,
  busy,
}: {
  plugin: PluginView | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void | Promise<void>;
  busy: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => (!busy ? onOpenChange(next) : undefined)}>
      <DialogPanel className="max-w-md" data-testid="plugin-uninstall-dialog">
        <div className="px-5 pb-4 pt-5">
          <DialogHeader>
            <div className="mb-2 flex items-center gap-3">
              <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-rose-400/30 bg-rose-500/15 text-rose-300">
                <AlertTriangle className="size-5" />
              </div>
              <DialogTitle>卸载插件</DialogTitle>
            </div>
            <div className="text-sm leading-relaxed text-slate-400">
              确定要卸载插件 <span className="font-semibold text-slate-100">「{plugin?.name}」</span>（<span className="mono text-xs">{plugin?.id}</span> v{plugin?.version}）吗？
              {plugin?.hasBackend ? "它的后端进程会立即停止，" : ""}
              插件目录 <span className="mono text-xs text-slate-300">plugins/{plugin?.id}/</span> 与启用状态将被永久删除，其贡献的面板 / 工具 / 快捷命令 / 主题会同时消失。此操作不可撤销。
            </div>
          </DialogHeader>
        </div>
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[rgba(148,178,255,0.1)] bg-[#070c1a]/60 px-5 py-3 backdrop-blur">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={busy} data-testid="btn-plugin-uninstall-cancel">
            取消
          </Button>
          <Button type="button" variant="destructive" onClick={() => void onConfirm()} disabled={busy} className="gap-1.5" data-testid="btn-plugin-uninstall-confirm">
            {busy ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
            {busy ? "卸载中…" : "确认卸载"}
          </Button>
        </div>
      </DialogPanel>
    </Dialog>
  );
}

/* ---------------- 插件卡片 ---------------- */

function PluginCard({
  plugin,
  busyAction,
  onToggle,
  onRestart,
  onLogs,
  onOpenPanel,
  onUninstall,
  onHealth,
}: {
  plugin: PluginView;
  busyAction: string | null;
  onToggle: (p: PluginView, next: boolean) => void;
  onRestart: (p: PluginView) => void;
  onLogs: (p: PluginView) => void;
  onOpenPanel: (p: PluginView) => void;
  onUninstall: (p: PluginView) => void;
  onHealth: (p: PluginView) => void;
}) {
  const Icon = resolveIcon(plugin.icon);
  const color = plugin.color || "#22d3ee";
  const panels = plugin.contributes?.panels || [];
  const tools = plugin.contributes?.tools || [];
  const snippetCount = plugin.contributes?.snippets || 0;
  const themeCount = plugin.contributes?.themes || 0;
  const menuCount = plugin.contributes?.terminalMenu || 0;
  const hasAnyContribution = panels.length > 0 || tools.length > 0 || snippetCount > 0 || themeCount > 0 || menuCount > 0;
  const busy = busyAction !== null;
  const isBusy = (action: string) => busyAction === `${action}:${plugin.id}`;
  const canOpenPanel = plugin.enabled && panels.length > 0 && plugin.status !== "starting";
  const primaryPanel = panels[0];

  return (
    <article
      data-testid={`plugin-card-${plugin.id}`}
      data-plugin-id={plugin.id}
      data-enabled={plugin.enabled ? "true" : "false"}
      data-status={plugin.status}
      className={cn(
        "group relative flex flex-col overflow-hidden rounded-2xl border bg-[linear-gradient(180deg,rgba(15,23,46,0.72),rgba(8,13,28,0.78))] shadow-[0_18px_44px_-28px_rgba(0,0,0,0.85)] backdrop-blur-xl transition-all duration-200",
        plugin.enabled
          ? "border-[rgba(148,178,255,0.16)] hover:border-cyan-400/35"
          : "border-[rgba(148,178,255,0.1)] opacity-90 hover:opacity-100",
      )}
    >
      <div className="pointer-events-none absolute inset-x-6 top-0 h-px" style={{ background: `linear-gradient(90deg, transparent, ${color}aa, transparent)` }} />
      <div className="flex items-start gap-3 px-4 pb-3 pt-4">
        <span
          className="flex size-11 shrink-0 items-center justify-center rounded-xl border shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]"
          style={{ color, borderColor: `${color}44`, backgroundColor: `${color}16` }}
          aria-hidden
        >
          <Icon className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="truncate text-[15px] font-semibold leading-tight text-slate-100">{plugin.name}</h3>
            <span className="mono text-[11px] text-slate-500">v{plugin.version}</span>
            {plugin.builtin ? (
              <span
                className="inline-flex items-center gap-1 rounded-full border border-violet-400/35 bg-violet-400/10 px-1.5 py-px text-[10px] font-medium text-violet-200"
                data-testid={`plugin-builtin-badge-${plugin.id}`}
              >
                <ShieldCheck className="size-2.5" />
                内置
              </span>
            ) : (
              <span className="rounded-full border border-[rgba(148,178,255,0.18)] bg-[rgba(148,178,255,0.06)] px-1.5 py-px text-[10px] text-slate-400">第三方</span>
            )}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-slate-500">
            {plugin.author ? <span>{plugin.author}</span> : null}
            {plugin.author ? <span className="text-slate-700">·</span> : null}
            <span>{CATEGORY_LABELS[plugin.category] || plugin.category || "实用工具"}</span>
            {plugin.hasBackend ? (
              <>
                <span className="text-slate-700">·</span>
                <span className="inline-flex items-center gap-1">
                  <Activity className="size-3" />
                  {plugin.backendMode === "sidecar" ? "Sidecar 后端" : "内置后端"}
                </span>
              </>
            ) : null}
            {plugin.hasFrontend ? (
              <>
                <span className="text-slate-700">·</span>
                <span className="inline-flex items-center gap-1">
                  <Boxes className="size-3" />
                  iframe 面板
                </span>
              </>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1.5">
          <StatusBadge plugin={plugin} />
          <div className="flex items-center gap-1.5" title={plugin.enabled ? "点击禁用插件" : "点击启用插件"}>
            <span className="text-[10.5px] text-slate-500">{plugin.enabled ? "已启用" : "已禁用"}</span>
            <Switch
              checked={plugin.enabled}
              disabled={busy}
              onCheckedChange={(next) => onToggle(plugin, next)}
              data-testid={`btn-plugin-toggle-${plugin.id}`}
              aria-label={plugin.enabled ? `禁用插件 ${plugin.name}` : `启用插件 ${plugin.name}`}
            />
          </div>
        </div>
      </div>

      <div className="flex-1 space-y-2.5 px-4 pb-3">
        {plugin.description ? <p className="line-clamp-2 text-xs leading-relaxed text-slate-400">{plugin.description}</p> : null}

        {plugin.permissions && plugin.permissions.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {plugin.permissions.map((p) => (
              <span
                key={p}
                title={`${p} — ${PERMISSION_LABELS[p] || "插件声明的权限"}`}
                className="inline-flex items-center gap-1 rounded-md border border-[rgba(148,178,255,0.14)] bg-[rgba(148,178,255,0.05)] px-1.5 py-0.5 font-mono text-[10px] text-slate-400"
              >
                <ShieldCheck className="size-2.5 text-cyan-400/70" />
                {p}
              </span>
            ))}
          </div>
        ) : null}

        {hasAnyContribution ? (
          <div className="flex flex-wrap items-center gap-1.5" data-testid={`plugin-contrib-${plugin.id}`}>
            {panels.length > 0 ? (
              <Badge variant="info" className="gap-1">
                <Play className="size-2.5" />
                面板 {panels.length}
              </Badge>
            ) : null}
            {tools.length > 0 ? (
              <Badge variant="success" className="gap-1" title={tools.map((t) => t.id).join(", ")}>
                <Package className="size-2.5" />
                工具 {tools.length}
              </Badge>
            ) : null}
            {snippetCount > 0 ? (
              <Badge variant="default" className="gap-1">
                <Zap className="size-2.5" />
                快捷命令 {snippetCount}
              </Badge>
            ) : null}
            {themeCount > 0 ? (
              <Badge variant="violet" className="gap-1">
                <Palette className="size-2.5" />
                主题 {themeCount}
              </Badge>
            ) : null}
            {menuCount > 0 ? (
              <Badge variant="secondary" className="gap-1">
                <Terminal className="size-2.5" />
                菜单 {menuCount}
              </Badge>
            ) : null}
          </div>
        ) : (
          <div className="text-[11px] text-slate-600">无声明式贡献点</div>
        )}

        {plugin.status === "error" && plugin.lastError ? (
          <div
            className="flex items-start gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-2.5 py-2 text-[11.5px] leading-relaxed text-rose-200"
            data-testid={`plugin-error-${plugin.id}`}
            role="alert"
          >
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 break-words">{plugin.lastError}</span>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-slate-500">
          {plugin.source ? (
            <span>
              来源：<span className="font-mono">{plugin.source}</span>
            </span>
          ) : null}
          {plugin.installDir ? (
            <span className="truncate font-mono" title={plugin.installDir}>
              {plugin.installDir}
            </span>
          ) : null}
          {plugin.updatedAt ? <span title={formatDateTime(plugin.updatedAt)}>更新于 {formatRelativeTime(plugin.updatedAt)}</span> : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 border-t border-[rgba(148,178,255,0.09)] bg-[#070c1a]/45 px-3 py-2.5">
        {primaryPanel ? (
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={!canOpenPanel || busy}
            onClick={() => onOpenPanel(plugin)}
            data-testid={`btn-plugin-open-${plugin.id}`}
            className="h-7 gap-1.5 px-2.5 text-xs"
            title={canOpenPanel ? `打开面板「${primaryPanel.title}」` : "启用并运行插件后可打开面板"}
          >
            <ExternalLink className="size-3.5" />
            打开面板
          </Button>
        ) : null}
        {plugin.hasBackend && plugin.backendMode === "sidecar" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy || !plugin.enabled}
            onClick={() => onRestart(plugin)}
            data-testid={`btn-plugin-restart-${plugin.id}`}
            className="h-7 gap-1.5 px-2 text-xs"
            title="重启 Sidecar 后端进程"
          >
            {isBusy("restart") ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
            重启
          </Button>
        ) : null}
        {plugin.hasBackend ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => onHealth(plugin)}
            data-testid={`btn-plugin-health-${plugin.id}`}
            className="h-7 gap-1.5 px-2 text-xs text-slate-400 hover:text-emerald-200"
            title="探测后端健康状态"
          >
            <HeartPulse className="size-3.5" />
            健康
          </Button>
        ) : null}
        {plugin.hasBackend ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => onLogs(plugin)}
            data-testid={`btn-plugin-logs-${plugin.id}`}
            className="h-7 gap-1.5 px-2 text-xs text-slate-400 hover:text-violet-200"
            title="查看 Sidecar 日志"
          >
            <ScrollText className="size-3.5" />
            日志
          </Button>
        ) : null}
        <span className="ml-auto" />
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy || !plugin.removable}
          onClick={() => onUninstall(plugin)}
          data-testid={`btn-plugin-uninstall-${plugin.id}`}
          className="h-7 gap-1.5 px-2 text-xs text-slate-400 hover:bg-rose-500/10 hover:text-rose-300 disabled:opacity-40"
          title={plugin.removable ? "卸载插件" : "内置插件不可卸载（可禁用）"}
        >
          {plugin.builtin ? <ShieldCheck className="size-3.5" /> : <Trash2 className="size-3.5" />}
          卸载
        </Button>
      </div>
    </article>
  );
}

/* ---------------- 主面板 ---------------- */

export function PluginsPanel(props: PluginsPanelProps = {}) {
  const { onNotify, onNavigate, onOpenPluginPanel, hosts } = props;
  const notify = useNotify(onNotify);

  const [plugins, setPlugins] = React.useState<PluginView[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [samples, setSamples] = React.useState<SamplePlugin[]>([]);
  const [samplesLoading, setSamplesLoading] = React.useState(false);
  const [installOpen, setInstallOpen] = React.useState(false);
  const [logsPluginId, setLogsPluginId] = React.useState<string | null>(null);
  const [uninstallPluginId, setUninstallPluginId] = React.useState<string | null>(null);
  const [busyAction, setBusyAction] = React.useState<string | null>(null);
  const [uninstalling, setUninstalling] = React.useState(false);
  const [filter, setFilter] = React.useState<"all" | "enabled" | "third-party" | "builtin">("all");
  const [query, setQuery] = React.useState("");
  const aliveRef = React.useRef(true);

  const logPlugin = React.useMemo(() => plugins.find((p) => p.id === logsPluginId) || null, [plugins, logsPluginId]);
  const uninstallPlugin = React.useMemo(() => plugins.find((p) => p.id === uninstallPluginId) || null, [plugins, uninstallPluginId]);

  const load = React.useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await api<{ plugins: PluginView[] }>("/api/plugins");
      if (!aliveRef.current) return;
      setPlugins(Array.isArray(res.plugins) ? res.plugins : []);
      setLoadError(null);
    } catch (err) {
      if (!aliveRef.current) return;
      const msg = errorMessage(err);
      setLoadError(msg);
      if (!silent) notify("加载插件列表失败", "error");
    } finally {
      if (aliveRef.current && !silent) setLoading(false);
    }
  }, [notify]);

  const loadSamples = React.useCallback(async () => {
    setSamplesLoading(true);
    try {
      const res = await api<{ samples: SamplePlugin[] }>("/api/plugins/samples");
      if (!aliveRef.current) return;
      setSamples(Array.isArray(res.samples) ? res.samples : []);
    } catch {
      if (aliveRef.current) setSamples([]);
    } finally {
      if (aliveRef.current) setSamplesLoading(false);
    }
  }, []);

  React.useEffect(() => {
    aliveRef.current = true;
    void load();
    void loadSamples();
    const onChanged = () => void load(true);
    window.addEventListener("nebula:plugins-changed", onChanged);
    return () => {
      aliveRef.current = false;
      window.removeEventListener("nebula:plugins-changed", onChanged);
    };
  }, [load, loadSamples]);

  // 存在 starting 状态时轮询，直到进入 running / error
  const hasStarting = plugins.some((p) => p.status === "starting");
  React.useEffect(() => {
    if (!hasStarting) return;
    const id = window.setInterval(() => void load(true), 800);
    return () => window.clearInterval(id);
  }, [hasStarting, load]);

  const replacePlugin = React.useCallback((next: PluginView) => {
    setPlugins((prev) => {
      if (!prev.some((p) => p.id === next.id)) return [...prev, next];
      return prev.map((p) => (p.id === next.id ? next : p));
    });
  }, []);

  const handleInstalled = React.useCallback(
    (plugin: PluginView, warning?: string) => {
      replacePlugin(plugin);
      emitPluginsChanged();
      void loadSamples();
      if (warning) notify(`已安装「${plugin.name}」，但${warning}`, "error");
      else if (plugin.status === "error" && plugin.lastError) notify(`已安装「${plugin.name}」，但启动失败：${plugin.lastError}`, "error");
      else notify(`插件「${plugin.name}」安装成功${plugin.enabled ? "并已启用" : ""}`, "success");
    },
    [notify, replacePlugin, loadSamples],
  );

  const handleToggle = React.useCallback(
    async (plugin: PluginView, next: boolean) => {
      setBusyAction(`toggle:${plugin.id}`);
      try {
        const res = await api<{ plugin: PluginView; warning?: string }>(
          `/api/plugins/${encodeURIComponent(plugin.id)}/${next ? "enable" : "disable"}`,
          { method: "POST" },
        );
        replacePlugin(res.plugin);
        emitPluginsChanged();
        if (next && res.warning) notify(res.warning, "error");
        else if (next && res.plugin.status === "error" && res.plugin.lastError) notify(`插件已启用，但启动失败：${res.plugin.lastError}`, "error");
        else notify(next ? `插件「${plugin.name}」已启用` : `插件「${plugin.name}」已禁用`, next ? "success" : "info");
      } catch (err) {
        notify(next ? "启用插件失败" : "禁用插件失败", "error");
        toast.error(errorMessage(err));
      } finally {
        setBusyAction(null);
      }
    },
    [notify, replacePlugin],
  );

  const handleRestart = React.useCallback(
    async (plugin: PluginView) => {
      setBusyAction(`restart:${plugin.id}`);
      try {
        const res = await api<{ plugin: PluginView; warning?: string }>(`/api/plugins/${encodeURIComponent(plugin.id)}/restart`, { method: "POST" });
        replacePlugin(res.plugin);
        emitPluginsChanged();
        if (res.plugin.status === "error") notify(res.warning || `插件「${plugin.name}」重启失败：${res.plugin.lastError || "未知错误"}`, "error");
        else notify(`插件「${plugin.name}」已重启`, "success");
      } catch (err) {
        notify("重启插件失败", "error");
        toast.error(errorMessage(err));
      } finally {
        setBusyAction(null);
      }
    },
    [notify, replacePlugin],
  );

  const handleHealth = React.useCallback(
    async (plugin: PluginView) => {
      setBusyAction(`health:${plugin.id}`);
      try {
        const res = await api<{ ok: boolean; status?: string; port?: number; error?: string; statusCode?: number }>(
          `/api/plugins/${encodeURIComponent(plugin.id)}/health`,
        );
        if (res.ok) notify(`「${plugin.name}」后端健康${res.port ? `（端口 ${res.port}）` : ""}`, "success");
        else notify(`「${plugin.name}」后端不健康：${res.error || res.status || "未知状态"}`, "error");
      } catch (err) {
        notify("健康检查失败", "error");
        toast.error(errorMessage(err));
      } finally {
        setBusyAction(null);
      }
    },
    [notify],
  );

  const handleOpenPanel = React.useCallback(
    (plugin: PluginView) => {
      const panel = plugin.contributes?.panels?.[0];
      if (!panel) return;
      if (onOpenPluginPanel) {
        onOpenPluginPanel(plugin.id, panel.id);
        return;
      }
      // 独立渲染时：通过全局导航事件切换到插件面板视图
      window.dispatchEvent(new CustomEvent("nebula:navigate", { detail: { view: `plugin-panel:${plugin.id}:${panel.id}` } }));
    },
    [onOpenPluginPanel],
  );

  const handleUninstall = React.useCallback(async () => {
    if (!uninstallPlugin) return;
    const target = uninstallPlugin;
    setUninstalling(true);
    try {
      await api<{ ok: boolean; id: string }>(`/api/plugins/${encodeURIComponent(target.id)}`, { method: "DELETE" });
      setPlugins((prev) => prev.filter((p) => p.id !== target.id));
      emitPluginsChanged();
      void loadSamples();
      notify(`插件「${target.name}」已卸载`, "success");
      setUninstallPluginId(null);
    } catch (err) {
      notify("卸载插件失败", "error");
      toast.error(errorMessage(err));
    } finally {
      setUninstalling(false);
    }
  }, [uninstallPlugin, notify, loadSamples]);

  const stats = React.useMemo(() => {
    const total = plugins.length;
    const enabled = plugins.filter((p) => p.enabled).length;
    const running = plugins.filter((p) => p.enabled && p.status === "running").length;
    const builtin = plugins.filter((p) => p.builtin).length;
    const errors = plugins.filter((p) => p.status === "error").length;
    return { total, enabled, running, builtin, errors };
  }, [plugins]);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return plugins.filter((p) => {
      if (filter === "enabled" && !p.enabled) return false;
      if (filter === "third-party" && p.builtin) return false;
      if (filter === "builtin" && !p.builtin) return false;
      if (!q) return true;
      return (
        p.id.toLowerCase().includes(q) ||
        p.name.toLowerCase().includes(q) ||
        (p.description || "").toLowerCase().includes(q) ||
        (p.author || "").toLowerCase().includes(q)
      );
    });
  }, [plugins, filter, query]);

  const refresh = () => {
    void load();
    void loadSamples();
    notify("插件列表已刷新", "info");
  };

  const filterTabs: { key: typeof filter; label: string; count: number }[] = [
    { key: "all", label: "全部", count: stats.total },
    { key: "enabled", label: "已启用", count: stats.enabled },
    { key: "third-party", label: "第三方", count: stats.total - stats.builtin },
    { key: "builtin", label: "内置", count: stats.builtin },
  ];

  return (
    <div data-testid="plugins-root" className="scrollbar-thin mx-auto w-full max-w-[1400px] space-y-4 p-4 pb-10 sm:p-6">
      {/* 顶部 header */}
      <header className="glass-panel relative overflow-hidden rounded-2xl px-5 py-4 sm:px-6 sm:py-5" data-testid="plugins-header">
        <div className="pointer-events-none absolute inset-x-10 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/70 to-transparent" />
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3.5">
            <div className="icon-tile flex size-11 shrink-0 items-center justify-center rounded-xl text-cyan-300 shadow-[0_0_24px_-8px_rgba(34,211,238,0.8)]">
              <Puzzle className="size-5" />
            </div>
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-xl font-semibold tracking-tight text-slate-50">插件</h1>
                <Badge variant="secondary" className="font-mono">plugin.json</Badge>
              </div>
              <p className="max-w-2xl text-xs leading-relaxed text-slate-400 sm:text-[13px]">
                扩展 NEBULA 的功能：数据包（主题 / 快捷命令 / 工具目录）与沙箱化面板 / Sidecar 服务。
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={refresh} disabled={loading} className="h-9 gap-1.5" data-testid="btn-plugins-refresh">
              {loading ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
              刷新
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                setInstallOpen(true);
                void loadSamples();
              }}
              className="h-9 gap-1.5"
              data-testid="btn-install-plugin"
            >
              <Download className="size-4" />
              安装插件
            </Button>
          </div>
        </div>

        {/* 统计条 */}
        <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4" data-testid="plugins-stats">
          {[
            { label: "已安装", value: stats.total, icon: Boxes, cls: "text-cyan-300", testId: "plugins-stat-total" },
            { label: "已启用", value: stats.enabled, icon: Power, cls: "text-violet-300", testId: "plugins-stat-enabled" },
            { label: "运行中", value: stats.running, icon: Activity, cls: "text-emerald-300", testId: "plugins-stat-running" },
            { label: "内置", value: stats.builtin, icon: ShieldCheck, cls: "text-amber-300", testId: "plugins-stat-builtin" },
          ].map((s) => {
            const Icon = s.icon;
            return (
              <div
                key={s.label}
                data-testid={s.testId}
                className="flex items-center gap-2.5 rounded-xl border border-[rgba(148,178,255,0.12)] bg-[rgba(8,13,28,0.55)] px-3 py-2.5"
              >
                <Icon className={cn("size-4 shrink-0", s.cls)} />
                <div className="min-w-0">
                  <div className="text-[11px] text-slate-500">{s.label}</div>
                  <div className="mono text-lg font-semibold leading-tight tabular-nums text-slate-100">{s.value}</div>
                </div>
              </div>
            );
          })}
        </div>
        {stats.errors > 0 ? (
          <div className="mt-3 flex items-center gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" data-testid="plugins-error-banner">
            <AlertTriangle className="size-4 shrink-0" />
            有 {stats.errors} 个插件处于错误状态，请查看下方错误信息与日志。
          </div>
        ) : null}
      </header>

      {/* 筛选栏 */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {filterTabs.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setFilter(t.key)}
              data-testid={`plugins-filter-${t.key}`}
              data-active={filter === t.key ? "true" : "false"}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-all",
                filter === t.key
                  ? "bg-gradient-to-r from-cyan-400/16 to-violet-400/10 text-cyan-50 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.32)]"
                  : "text-slate-400 hover:bg-[rgba(148,178,255,0.06)] hover:text-slate-100",
              )}
            >
              {t.label}
              <span className="mono rounded-full bg-[rgba(148,178,255,0.1)] px-1.5 py-px text-[10px] tabular-nums">{t.count}</span>
            </button>
          ))}
        </div>
        <div className="relative ml-auto w-full sm:w-64">
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索插件名称 / id / 作者…"
            className="h-8 pl-8 text-xs"
            data-testid="plugins-search"
            aria-label="搜索插件"
          />
          <Puzzle className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
        </div>
      </div>

      {/* 列表 */}
      {loading && plugins.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-[rgba(148,178,255,0.1)] bg-[rgba(8,13,28,0.45)] py-16 text-slate-400">
          <Loader2 className="size-6 animate-spin text-cyan-300" />
          <span className="text-sm">正在加载插件…</span>
        </div>
      ) : loadError && plugins.length === 0 ? (
        <div className="glass-panel flex min-h-[320px] items-center justify-center rounded-2xl">
          <EmptyState
            icon={<AlertTriangle className="size-7" />}
            title="加载插件列表失败"
            description={loadError}
            action={
              <Button type="button" onClick={() => void load()} className="gap-1.5">
                <RefreshCw className="size-4" />
                重试
              </Button>
            }
          />
        </div>
      ) : filtered.length === 0 ? (
        <div className="glass-panel flex min-h-[280px] items-center justify-center rounded-2xl" data-testid="plugins-empty">
          <EmptyState
            icon={<Puzzle className="size-8" />}
            title={plugins.length === 0 ? "还没有安装任何插件" : "没有匹配的插件"}
            description={
              plugins.length === 0
                ? "安装示例插件快速体验：纯数据主题包（theme-neon）、沙箱 iframe 面板（hello-panel）或 Sidecar 后端服务（sysinfo-sidecar）。"
                : "请调整筛选条件或搜索关键词。"
            }
            action={
              plugins.length === 0 ? (
                <Button type="button" onClick={() => setInstallOpen(true)} className="gap-1.5" data-testid="btn-plugins-empty-install">
                  <Download className="size-4" />
                  安装插件
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setQuery("");
                    setFilter("all");
                  }}
                >
                  清除筛选
                </Button>
              )
            }
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3" data-testid="plugins-grid">
          {filtered.map((p) => (
            <PluginCard
              key={p.id}
              plugin={p}
              busyAction={busyAction}
              onToggle={(pl, next) => void handleToggle(pl, next)}
              onRestart={(pl) => void handleRestart(pl)}
              onLogs={(pl) => setLogsPluginId(pl.id)}
              onOpenPanel={handleOpenPanel}
              onUninstall={(pl) => setUninstallPluginId(pl.id)}
              onHealth={(pl) => void handleHealth(pl)}
            />
          ))}
        </div>
      )}

      {/* 底部提示 */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-[11px] text-slate-500">
        <span className="inline-flex items-center gap-1.5">
          <ShieldCheck className="size-3.5 text-cyan-400/70" />
          插件以当前用户权限本地运行（非 OS 级沙箱）；iframe 面板受 sandbox 限制，资源仅可读取插件自身目录。
        </span>
        {onNavigate ? (
          <button type="button" className="text-cyan-300/80 underline-offset-2 hover:underline" onClick={() => onNavigate("software")}>
            前往软件中心查看插件贡献的工具 →
          </button>
        ) : null}
      </div>

      <InstallDialog
        open={installOpen}
        onOpenChange={setInstallOpen}
        samples={samples}
        samplesLoading={samplesLoading}
        onInstalled={handleInstalled}
        notify={notify as (msg: string, type?: "info" | "success" | "error") => void}
      />
      <LogsDialog plugin={logPlugin} open={Boolean(logsPluginId)} onOpenChange={(open) => (!open ? setLogsPluginId(null) : undefined)} />
      <UninstallDialog
        plugin={uninstallPlugin}
        open={Boolean(uninstallPluginId)}
        onOpenChange={(open) => (!open ? setUninstallPluginId(null) : undefined)}
        onConfirm={handleUninstall}
        busy={uninstalling}
      />
      {hosts ? <span className="hidden" aria-hidden /> : null}
    </div>
  );
}

export default PluginsPanel;
