"use client";

import * as React from "react";
import {
  Activity,
  ShieldCheck,
  AlertCircle,
  ArrowDown,
  Bot,
  Boxes,
  Braces,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleX,
  ClipboardCheck,
  ClipboardCopy,
  Clock,
  Container,
  Download,
  Globe,
  GitBranch,
  Hexagon,
  History,
  Info,
  Loader2,
  Package,
  PanelsTopLeft,
  Play,
  PlugZap,
  RefreshCw,
  RotateCcw,
  Search,
  SearchCode,
  Server,
  Sparkles,
  Square,
  Tag,
  Terminal,
  TriangleAlert,
  Wifi,
  WifiOff,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import type { HostPublic } from "@/lib/types";
import { api, errorMessage } from "@/lib/api";
import { cn, copyToClipboard } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EmptyState } from "@/components/ui/empty-state";
import {
  TOOL_CATEGORY_LABELS,
  TOOL_CATEGORY_ORDER,
  type InstallStreamEvent,
  type ToolCategory,
  type ToolCheck,
  type ToolPublicInfo,
} from "@/lib/panels/installer-catalog";
import { runInstallStream, type InstallRunResult, type LogLine } from "./install-stream";
import { VersionDialog } from "./VersionDialog";
import {
  defaultOptionLabel,
  formatVersion,
  isConcreteVersion,
  normalizeSelection,
  versionMatches,
} from "./version-utils";

export interface SoftwareCenterProps {
  hosts?: HostPublic[];
  hostId?: string;
  defaultHostId?: string;
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

interface ToolsResponse {
  tools: ToolPublicInfo[];
  categories: { id: ToolCategory; label: string; count: number }[];
}

interface CheckResponse {
  hostId: string;
  hostName: string;
  checks: ToolCheck[];
  platform?: {
    os: string;
    distro: string;
    pkgManager: string;
    sudo: string;
    user: string;
    node?: string;
    nvm?: boolean;
  };
  checkedAt: string;
}

interface HostsResponse {
  hosts: HostPublic[];
}

const TOOL_ICONS: Record<string, LucideIcon> = {
  Sparkles,
  Terminal,
  Hexagon,
  Package,
  Boxes,
  GitBranch,
  SearchCode,
  Braces,
  Globe,
  Download,
  PanelsTopLeft,
  Activity,
  Container,
  Bot,
  Zap,
};

type InstallState = "idle" | "running" | "success" | "error" | "cancelled";

interface RunRecord {
  id: number;
  toolId: string;
  toolName: string;
  hostId: string;
  hostName: string;
  state: InstallState;
  phase: string;
  lines: LogLine[];
  startedAt: number;
  endedAt?: number;
  version?: string;
  versionRequested?: string;
  mismatch?: string;
  error?: string;
  result?: InstallRunResult;
}

const VERSION_STORE_KEY = "nebula:install-versions:v1";

function versionKey(hostId: string, toolId: string): string {
  return `${hostId}::${toolId}`;
}

function loadStoredVersions(): Record<string, string> {
  try {
    const raw = localStorage.getItem(VERSION_STORE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string" && v.trim()) out[k] = v.trim();
      }
      return out;
    }
  } catch {
    /* ignore */
  }
  return {};
}

function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function statusOf(bin: string): "online" | "offline" | "unknown" {
  return bin === "online" || bin === "offline" ? bin : "unknown";
}

/* ------------------------------ 主机搜索组合框 ------------------------------ */

function HostCombobox({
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
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const selected = hosts.find((h) => h.id === value) || null;

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return hosts;
    return hosts.filter((h) =>
      [h.name, h.host, h.username, h.group].some((s) => String(s || "").toLowerCase().includes(q)),
    );
  }, [hosts, query]);

  React.useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
        inputRef.current?.blur();
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative w-full sm:w-[300px]">
      <button
        type="button"
        data-testid="software-host-select"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="选择目标主机"
        onClick={() => {
          setOpen((o) => !o);
          setQuery("");
          setTimeout(() => inputRef.current?.focus(), 0);
        }}
        disabled={loading || hosts.length === 0}
        className={cn(
          "flex h-10 w-full items-center gap-2.5 rounded-xl border bg-[#0b1224]/85 px-3 text-left text-sm transition-all",
          open
            ? "border-cyan-400/60 shadow-[0_0_0_3px_rgba(34,211,238,0.12)]"
            : "border-white/[0.09] hover:border-white/[0.2]",
          (loading || hosts.length === 0) && "cursor-not-allowed opacity-55",
        )}
      >
        {selected ? (
          <>
            <span className="relative flex size-7 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: `${selected.color}22`, color: selected.color }}>
              <Server className="size-3.5" />
              <span
                className={cn(
                  "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-[#0b1224]",
                  selected.lastStatus === "online" ? "bg-emerald-400" : selected.lastStatus === "offline" ? "bg-rose-400" : "bg-slate-500",
                )}
              />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium leading-tight text-slate-100">{selected.name}</span>
              <span className="mono block truncate text-[11px] leading-tight text-slate-400">
                {selected.username}@{selected.host}:{selected.port}
              </span>
            </span>
          </>
        ) : (
          <>
            <Server className="size-4 shrink-0 text-slate-500" />
            <span className="flex-1 text-slate-400">{hosts.length === 0 ? "暂无主机" : "选择目标主机…"}</span>
          </>
        )}
        <ChevronDown className={cn("size-4 shrink-0 text-slate-400 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div
          className="glass-strong absolute left-0 top-[calc(100%+6px)] z-50 w-full min-w-[260px] overflow-hidden rounded-xl shadow-2xl animate-fade-in"
          role="listbox"
          data-testid="software-host-options"
        >
          <div className="border-b border-white/[0.07] p-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
              <Input
                ref={inputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索主机名、地址或分组…"
                className="h-8 pl-8 text-xs"
                aria-label="搜索主机"
                onKeyDown={(e) => {
                  if (e.key === "Enter" && filtered[0]) {
                    onChange(filtered[0].id);
                    setOpen(false);
                  }
                }}
              />
            </div>
          </div>
          <div className="scrollbar-thin max-h-[260px] overflow-y-auto p-1.5">
            {filtered.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs text-slate-500">没有匹配的主机</div>
            ) : (
              filtered.map((h) => (
                <button
                  key={h.id}
                  type="button"
                  role="option"
                  aria-selected={h.id === value}
                  data-testid={`software-host-option-${h.id}`}
                  onClick={() => {
                    onChange(h.id);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors",
                    h.id === value ? "bg-cyan-400/[0.12]" : "hover:bg-white/[0.07]",
                  )}
                >
                  <span className="relative flex size-7 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: `${h.color}22`, color: h.color }}>
                    <Server className="size-3.5" />
                    <span
                      className={cn(
                        "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-[#0c1429]",
                        h.lastStatus === "online" ? "bg-emerald-400" : h.lastStatus === "offline" ? "bg-rose-400" : "bg-slate-500",
                      )}
                    />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-slate-100">{h.name}</span>
                    <span className="mono block truncate text-[11px] text-slate-500">
                      {h.username}@{h.host}:{h.port}
                    </span>
                  </span>
                  {h.id === value ? <Check className="size-4 shrink-0 text-cyan-300" /> : null}
                </button>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------ 工具卡片 ------------------------------ */

function ToolCard({
  tool,
  check,
  state,
  selectedVersion,
  onSelectVersion,
  onClearVersion,
  onInstall,
  onOpenLog,
  highlight,
}: {
  tool: ToolPublicInfo;
  check?: ToolCheck;
  state: InstallState;
  selectedVersion: string;
  onSelectVersion: () => void;
  onClearVersion: () => void;
  onInstall: () => void;
  onOpenLog: () => void;
  highlight?: boolean;
}) {
  const Icon = TOOL_ICONS[tool.icon] || Package;
  const installed = Boolean(check?.installed);
  const running = state === "running";
  const checking = !check;
  const selectedNorm = normalizeSelection(tool, selectedVersion);
  const selectedConcrete = selectedNorm !== "" && isConcreteVersion(selectedNorm);
  const installedMatchesSelected = Boolean(installed && selectedNorm && check?.version && versionMatches(check.version, selectedNorm));
  const switching = Boolean(installed && selectedNorm && !installedMatchesSelected);
  const targeted = selectedNorm !== "";
  const versionTargetLabel = selectedNorm
    ? selectedConcrete
      ? formatVersion(selectedNorm)
      : selectedNorm
    : defaultOptionLabel(tool);
  const installLabel = running
    ? "安装中…"
    : switching
      ? "切换版本"
      : targeted && !installed
        ? selectedConcrete
          ? `安装 ${formatVersion(selectedNorm)}`
          : "安装指定版本"
        : installed
          ? "校验安装"
          : "一键安装";
  const installTitle = running
    ? "正在执行安装任务"
    : switching
      ? `通过 SSH 将 ${tool.name} 切换为 ${versionTargetLabel}（当前 ${check?.version || "未知"}）`
      : targeted && !installed
        ? `通过 SSH 在目标主机上安装 ${tool.name} ${versionTargetLabel}`
        : installed
          ? "重新验证安装状态与版本（已安装则不会重复下载）"
          : "通过 SSH 在目标主机上安装最新版本";
  const installAria = running
    ? `正在安装 ${tool.name}`
    : switching
      ? `切换 ${tool.name} 版本到 ${versionTargetLabel}`
      : targeted && !installed
        ? `安装 ${tool.name} ${versionTargetLabel}`
        : installed
          ? `校验 ${tool.name} 安装状态`
          : `一键安装 ${tool.name}`;

  return (
    <div
      data-testid={`tool-card-${tool.id}`}
      data-installed={installed ? "true" : "false"}
      className={cn(
        "glow-border group relative flex flex-col overflow-hidden rounded-2xl border border-white/[0.07] bg-gradient-to-b from-[#131a2d]/90 to-[#0c1222]/90 p-4 transition-all duration-200 hover:-translate-y-0.5 hover:border-white/[0.14] hover:shadow-[0_18px_40px_-24px_rgba(0,0,0,0.9),0_0_30px_-18px_var(--tool-color)]",
        installed && "border-emerald-400/20",
        highlight && "ring-1 ring-cyan-400/40",
      )}
      style={{ ["--tool-color" as string]: tool.color }}
    >
      {/* 顶部色条 */}
      <div
        className="pointer-events-none absolute inset-x-0 top-0 h-[2px] opacity-60 transition-opacity group-hover:opacity-100"
        style={{ background: `linear-gradient(90deg, transparent, ${tool.color}, transparent)` }}
      />
      {tool.featured ? (
        <span className="absolute right-3 top-3 inline-flex items-center gap-1 rounded-full border border-amber-400/25 bg-amber-400/10 px-1.5 py-px text-[10px] font-medium text-amber-200">
          <Zap className="size-2.5" />
          推荐
        </span>
      ) : null}

      <div className="flex items-start gap-3 pr-12">
        <span
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl transition-transform duration-200 group-hover:scale-105"
          style={{
            color: tool.color,
            background: `linear-gradient(145deg, ${tool.color}2e, ${tool.color}12)`,
            boxShadow: `inset 0 0 0 1px ${tool.color}33, 0 8px 22px -12px ${tool.color}`,
          }}
        >
          <Icon className="size-5" strokeWidth={1.9} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h3 className="truncate text-[15px] font-semibold leading-tight text-slate-50">{tool.name}</h3>
          </div>
          <p className="mt-0.5 truncate text-xs text-slate-400" title={tool.tagline}>
            {tool.tagline}
          </p>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span
              className="inline-flex items-center rounded-full px-1.5 py-px text-[10px] font-medium leading-tight"
              style={{ color: tool.color, backgroundColor: `${tool.color}1a`, boxShadow: `inset 0 0 0 1px ${tool.color}2e` }}
            >
              {tool.categoryLabel}
            </span>
            <span className="mono inline-flex items-center gap-1 rounded-full bg-white/[0.04] px-1.5 py-px text-[10px] text-slate-500">
              {tool.method === "npm" ? "npm" : tool.method === "nvm" ? "nvm" : "apt"} · {tool.pkg}
            </span>
          </div>
        </div>
      </div>

      <p className="mt-3 line-clamp-2 text-xs leading-relaxed text-slate-400" title={tool.description}>
        {tool.description}
      </p>

      {/* 状态徽标 */}
      <div className="mt-3 flex items-center gap-2">
        {checking ? (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 text-[11px] text-slate-400" data-testid={`tool-status-${tool.id}`}>
            <Loader2 className="size-3 animate-spin" />
            检测中…
          </span>
        ) : installed ? (
          <span
            className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-emerald-400/25 bg-emerald-400/[0.10] px-2 py-0.5 text-[11px] font-medium text-emerald-300"
            data-testid={`tool-status-${tool.id}`}
          >
            <span className="size-1.5 shrink-0 rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.9)]" />
            <span className="shrink-0">已安装</span>
            {check?.version ? (
              <span className="mono truncate text-[10px] font-normal text-emerald-200/80" title={check.version}>
                {check.version}
              </span>
            ) : null}
          </span>
        ) : (
          <span
            className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.09] bg-white/[0.03] px-2 py-0.5 text-[11px] text-slate-400"
            data-testid={`tool-status-${tool.id}`}
          >
            <span className="size-1.5 rounded-full bg-slate-500" />
            未安装
          </span>
        )}
        {targeted ? (
          <span
            data-testid={`version-badge-${tool.id}`}
            className={cn(
              "inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
              switching
                ? "border-amber-400/30 bg-amber-400/10 text-amber-200"
                : installedMatchesSelected
                  ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-200"
                  : "border-cyan-400/30 bg-cyan-400/10 text-cyan-200",
            )}
            title={`已选版本：${selectedNorm}`}
          >
            <span className="shrink-0">已选:</span>
            <span className="mono truncate">{formatVersion(selectedNorm)}</span>
            <button
              type="button"
              data-testid={`version-clear-${tool.id}`}
              aria-label={`清除 ${tool.name} 已选版本，恢复默认`}
              title="清除已选版本，恢复默认"
              onClick={(e) => {
                e.stopPropagation();
                onClearVersion();
              }}
              className="-mr-0.5 rounded-full p-0.5 text-current/70 transition-colors hover:bg-white/10 hover:text-white"
            >
              <X className="size-2.5" />
            </button>
          </span>
        ) : null}
        <span className="ml-auto inline-flex shrink-0 items-center gap-1 text-[10px] text-slate-500" title="预计耗时">
          <Clock className="size-3" />
          {tool.eta.replace(/^约\s*/, "")}
        </span>
      </div>

      {/* 版本选择 */}
      <div className="mt-3 flex items-center gap-2 border-t border-white/[0.06] pt-3">
        <button
          type="button"
          data-testid={`version-select-${tool.id}`}
          onClick={onSelectVersion}
          disabled={running}
          aria-haspopup="dialog"
          aria-label={`选择 ${tool.name} 安装版本，当前 ${versionTargetLabel}`}
          title={tool.versionLabel + "：点击选择要安装或切换的版本"}
          className={cn(
            "group/ver flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg border px-2 text-left text-[11px] transition-all",
            targeted
              ? switching
                ? "border-amber-400/35 bg-amber-400/[0.07] text-amber-100 hover:border-amber-400/55"
                : "border-cyan-400/40 bg-cyan-400/[0.08] text-cyan-100 hover:border-cyan-400/60"
              : "border-white/[0.08] bg-white/[0.025] text-slate-300 hover:border-white/[0.2] hover:bg-white/[0.05]",
            running && "cursor-not-allowed opacity-55",
          )}
        >
          <Tag className="size-3 shrink-0 text-slate-500" />
          <span className="shrink-0 text-slate-500">版本</span>
          <span className="mono min-w-0 flex-1 truncate font-medium">{versionTargetLabel}</span>
          {installedMatchesSelected ? <Check className="size-3 shrink-0 text-emerald-400" /> : null}
          <ChevronDown className="size-3 shrink-0 text-slate-500 transition-transform group-hover/ver:translate-y-px" />
        </button>
      </div>

      {/* 底部操作 */}
      <div className="mt-2 flex items-center gap-2">
        <Button
          size="sm"
          variant={installed && !running && !switching ? "secondary" : "default"}
          className="h-8 min-w-0 flex-1"
          onClick={onInstall}
          disabled={running}
          data-testid={`tool-install-${tool.id}`}
          title={installTitle}
          aria-label={installAria}
        >
          {running ? (
            <>
              <Loader2 className="size-3.5 shrink-0 animate-spin" />
              <span className="truncate">安装中…</span>
            </>
          ) : switching ? (
            <>
              <RotateCcw className="size-3.5 shrink-0" />
              <span className="truncate">切换版本</span>
            </>
          ) : targeted && !installed ? (
            <>
              <Zap className="size-3.5 shrink-0" />
              <span className="truncate">{installLabel}</span>
            </>
          ) : installed ? (
            <>
              <ShieldCheck className="size-3.5 shrink-0" />
              <span className="truncate">校验安装</span>
            </>
          ) : (
            <>
              <Zap className="size-3.5 shrink-0" />
              <span className="truncate">一键安装</span>
            </>
          )}
        </Button>
        {state === "success" || state === "error" || state === "cancelled" ? (
          <Button size="sm" variant="ghost" className="h-8 shrink-0 px-2.5 text-xs text-slate-300" onClick={onOpenLog} title="查看安装日志">
            <History className="size-3.5" />
            日志
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/* ------------------------------ 主组件 ------------------------------ */

export function SoftwareCenter({ hosts: hostsProp, hostId, defaultHostId, onNotify }: SoftwareCenterProps) {
  const notify = React.useCallback(
    (msg: string, type: "info" | "success" | "error" = "info") => {
      if (onNotify) onNotify(msg, type);
      else if (type === "success") toast.success(msg);
      else if (type === "error") toast.error(msg);
      else toast.info(msg);
    },
    [onNotify],
  );

  const [hosts, setHosts] = React.useState<HostPublic[]>(hostsProp || []);
  const [hostsLoading, setHostsLoading] = React.useState(!hostsProp);
  const [activeHostId, setActiveHostId] = React.useState(hostId || defaultHostId || "");

  // 若父级未传 hosts，自行加载
  React.useEffect(() => {
    if (hostsProp) {
      const t = setTimeout(() => {
        setHosts(hostsProp);
        setHostsLoading(false);
      }, 0);
      return () => clearTimeout(t);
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

  // 同步外部 hostId
  React.useEffect(() => {
    if (!hostId || hostId === activeHostId) return;
    const t = setTimeout(() => setActiveHostId(hostId), 0);
    return () => clearTimeout(t);
  }, [hostId, activeHostId]);

  // 当主机列表变化且当前未选择时自动选择
  React.useEffect(() => {
    if (activeHostId && hosts.some((h) => h.id === activeHostId)) return;
    const next = defaultHostId && hosts.some((h) => h.id === defaultHostId) ? defaultHostId : hosts[0]?.id || "";
    if (!next) return;
    const t = setTimeout(() => setActiveHostId(next), 0);
    return () => clearTimeout(t);
  }, [hosts, activeHostId, defaultHostId]);

  const activeHost = hosts.find((h) => h.id === activeHostId) || null;

  const [tools, setTools] = React.useState<ToolPublicInfo[]>([]);
  const [toolsLoading, setToolsLoading] = React.useState(true);
  const [toolsError, setToolsError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let alive = true;
    api<ToolsResponse>("/api/install/tools")
      .then((res) => {
        if (!alive) return;
        setTools(res.tools || []);
        setToolsError(null);
      })
      .catch((err) => {
        if (!alive) return;
        setToolsError(errorMessage(err));
      })
      .finally(() => {
        if (alive) setToolsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const [category, setCategory] = React.useState<ToolCategory | "all">("all");
  const [search, setSearch] = React.useState("");
  const [onlyMissing, setOnlyMissing] = React.useState(false);

  const [checks, setChecks] = React.useState<Record<string, ToolCheck>>({});
  const [platform, setPlatform] = React.useState<CheckResponse["platform"] | null>(null);
  const [checking, setChecking] = React.useState(false);
  const [checkError, setCheckError] = React.useState<string | null>(null);
  const [checkedHostId, setCheckedHostId] = React.useState<string>("");
  const [checkedAt, setCheckedAt] = React.useState<string>("");
  const checkSeq = React.useRef(0);

  const runCheckRef = React.useRef<(hid: string, opts?: { silent?: boolean }) => Promise<void>>(async () => {});
  const startInstallRef = React.useRef<(tool: ToolPublicInfo, versionOverride?: string) => Promise<void>>(async () => {});
  const [runs, setRuns] = React.useState<RunRecord[]>([]);
  const [selectedVersions, setSelectedVersions] = React.useState<Record<string, string>>(() => loadStoredVersions());
  const [versionDialogToolId, setVersionDialogToolId] = React.useState<string | null>(null);
  const [activeRunId, setActiveRunId] = React.useState<number | null>(null);
  const [logOpen, setLogOpen] = React.useState(false);
  const [autoScroll, setAutoScroll] = React.useState(true);
  const [copiedLog, setCopiedLog] = React.useState(false);
  const [elapsedTick, setElapsedTick] = React.useState(0);

  // 持久化每个主机+工具上次选择的版本到 localStorage（非必须，纯便利）
  const setToolVersion = React.useCallback(
    (hostId: string, toolId: string, version: string) => {
      setSelectedVersions((prev) => {
        const key = versionKey(hostId, toolId);
        const next = { ...prev };
        if (version) next[key] = version;
        else delete next[key];
        try {
          localStorage.setItem(VERSION_STORE_KEY, JSON.stringify(next));
        } catch {
          /* ignore quota / disabled storage */
        }
        return next;
      });
    },
    [],
  );

  const clearToolVersion = React.useCallback(
    (toolId: string) => {
      if (!activeHostId) return;
      setToolVersion(activeHostId, toolId, "");
    },
    [activeHostId, setToolVersion],
  );

  const abortRef = React.useRef<AbortController | null>(null);
  const runIdRef = React.useRef(1);
  const logEndRef = React.useRef<HTMLDivElement | null>(null);
  const logScrollRef = React.useRef<HTMLDivElement | null>(null);
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeRun = runs.find((r) => r.id === activeRunId) || null;
  const hasCurrentChecks = Boolean(checkedHostId) && checkedHostId === activeHostId;
  const runningRun = runs.find((r) => r.state === "running") || null;
  const runningToolId = runningRun?.toolId || null;

  // 计时器
  React.useEffect(() => {
    if (!runningRun) return;
    const timer = setInterval(() => setElapsedTick((t) => t + 1), 500);
    return () => clearInterval(timer);
  }, [runningRun]);

  // 自动滚动
  React.useEffect(() => {
    if (!autoScroll || !logOpen) return;
    const el = logScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [activeRun?.lines.length, autoScroll, logOpen, activeRunId]);

  /* ------------------------------ 检测 ------------------------------ */
  const runCheck = React.useCallback(
    async (hid: string, opts: { silent?: boolean } = {}) => {
      if (!hid) return;
      const seq = ++checkSeq.current;
      setChecking(true);
      setCheckError(null);
      try {
        const res = await api<CheckResponse>("/api/install/check", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ hostId: hid }),
        });
        if (seq !== checkSeq.current || !mountedRef.current) return;
        const map: Record<string, ToolCheck> = {};
        for (const c of res.checks || []) map[c.id] = c;
        setChecks(map);
        setPlatform(res.platform || null);
        setCheckedHostId(hid);
        setCheckedAt(res.checkedAt || new Date().toISOString());
        if (!opts.silent) {
          const installed = (res.checks || []).filter((c) => c.installed).length;
          notify(`检测完成：已安装 ${installed} / ${(res.checks || []).length} 个工具`, "success");
        }
      } catch (err) {
        if (seq !== checkSeq.current || !mountedRef.current) return;
        const msg = errorMessage(err);
        setCheckError(msg);
        if (!opts.silent) {
          toast.error("检测目标主机失败", {
            description: msg,
            action: { label: "重试", onClick: () => void runCheckRef.current(hid) },
          });
        }
      } finally {
        if (seq === checkSeq.current && mountedRef.current) setChecking(false);
      }
    },
    [notify],
  );

  React.useEffect(() => {
    runCheckRef.current = runCheck;
  }, [runCheck]);

  // 切换主机：清空旧结果并在防抖后自动检测
  React.useEffect(() => {
    if (!activeHostId) return;
    const timer = setTimeout(() => {
      setChecks({});
      setPlatform(null);
      setCheckError(null);
      setCheckedHostId("");
      setCheckedAt("");
      void runCheck(activeHostId, { silent: true });
    }, 120);
    return () => clearTimeout(timer);
  }, [activeHostId, runCheck]);

  /* ------------------------------ 安装 ------------------------------ */
  const appendLine = React.useCallback((runId: number, line: Omit<LogLine, "id" | "ts"> & { ts?: number }) => {
    setRuns((prev) =>
      prev.map((r) => {
        if (r.id !== runId) return r;
        const nextId = (r.lines[r.lines.length - 1]?.id || 0) + 1;
        const lines = [...r.lines, { id: nextId, ts: line.ts || Date.now(), kind: line.kind, text: line.text }];
        // 限制单次日志行数，防止内存膨胀
        return { ...r, lines: lines.length > 3000 ? lines.slice(lines.length - 3000) : lines };
      }),
    );
  }, []);

  const updateRun = React.useCallback((runId: number, patch: Partial<RunRecord>) => {
    setRuns((prev) => prev.map((r) => (r.id === runId ? { ...r, ...patch } : r)));
  }, []);

  const startInstall = React.useCallback(
    async (tool: ToolPublicInfo, versionOverride?: string) => {
      if (!activeHostId || !activeHost) {
        notify("请先选择目标主机", "error");
        return;
      }
      if (runningRun) {
        const action = runningRun.toolId === tool.id ? "查看日志" : "切换";
        toast.info(`正在安装 ${runningRun.toolName}，请等待当前任务完成或取消后再试`, {
          action: {
            label: action,
            onClick: () => {
              setActiveRunId(runningRun.id);
              setLogOpen(true);
            },
          },
        });
        return;
      }
      const rawVersion =
        versionOverride !== undefined ? versionOverride : selectedVersions[versionKey(activeHostId, tool.id)] || "";
      const versionSel = normalizeSelection(tool, rawVersion);
      const curCheck = hasCurrentChecks ? checks[tool.id] : undefined;
      const installedVer = curCheck?.installed ? curCheck.version : undefined;
      const isVerifyOnly = versionSel
        ? Boolean(installedVer && versionMatches(installedVer, versionSel))
        : Boolean(installedVer);
      const isSwitch = Boolean(versionSel && installedVer && !versionMatches(installedVer, versionSel));
      const verb = isSwitch ? "切换版本" : isVerifyOnly ? "校验" : "安装";
      const versionSuffix = versionSel ? ` ${formatVersion(versionSel)}` : "";
      const id = runIdRef.current++;
      const controller = new AbortController();
      abortRef.current = controller;
      const record: RunRecord = {
        id,
        toolId: tool.id,
        toolName: tool.name,
        hostId: activeHostId,
        hostName: activeHost.name,
        state: "running",
        phase: "准备连接…",
        versionRequested: versionSel || undefined,
        lines: [
          {
            id: 1,
            ts: Date.now(),
            kind: "phase",
            text: `开始${verb} ${tool.name}${versionSuffix} → ${activeHost.username}@${activeHost.host}`,
          },
        ],
        startedAt: Date.now(),
      };
      setRuns((prev) => [...prev.slice(-9), record]);
      setActiveRunId(id);
      setLogOpen(true);
      setAutoScroll(true);

      const onEvent = (ev: InstallStreamEvent) => {
        if (!mountedRef.current) return;
        if (ev.type === "status") {
          updateRun(id, { phase: ev.message });
          if (ev.phase === "done" || ev.phase === "error" || ev.phase === "cancel") {
            appendLine(id, { kind: ev.phase === "done" ? "success" : ev.phase === "error" ? "error" : "phase", text: ev.message, ts: ev.ts });
          } else {
            appendLine(id, { kind: "phase", text: `▸ ${ev.message}`, ts: ev.ts });
          }
        } else if (ev.type === "log") {
          if (ev.stream === "system") {
            const isCmd = ev.line.startsWith("$ ");
            appendLine(id, {
              kind: isCmd ? "cmd" : ev.line.startsWith("✔") ? "success" : "system",
              text: ev.line,
              ts: ev.ts,
            });
          } else {
            appendLine(id, { kind: ev.stream === "stderr" ? "stderr" : "stdout", text: ev.line, ts: ev.ts });
          }
        } else if (ev.type === "done") {
          updateRun(id, {
            state: ev.cancelled ? "cancelled" : ev.ok ? "success" : "error",
            phase: ev.cancelled ? "已取消" : ev.ok ? "安装成功" : "安装失败",
            endedAt: Date.now(),
            version: ev.version,
            error: ev.error,
            result: { ok: ev.ok, version: ev.version, error: ev.error, cancelled: ev.cancelled, durationMs: ev.durationMs },
          });
        }
      };

      const result = await runInstallStream(activeHostId, tool.id, {
        onEvent,
        signal: controller.signal,
        version: versionSel || undefined,
      });
      if (abortRef.current === controller) abortRef.current = null;
      if (!mountedRef.current) return;

      updateRun(id, (() => {
        // 若流以非 done 事件结束，自行补全状态
        const cur = runs.find((r) => r.id === id);
        if (cur && cur.state !== "running") return {};
        return {
          state: result.cancelled ? "cancelled" : result.ok ? "success" : "error",
          phase: result.cancelled ? "已取消" : result.ok ? "安装成功" : "安装失败",
          endedAt: Date.now(),
          version: result.version,
          error: result.error,
          result,
        };
      })());

      if (result.ok) {
        const mismatch =
          versionSel && isConcreteVersion(versionSel) && result.version && !versionMatches(result.version, versionSel)
            ? `请求版本 ${formatVersion(versionSel)}，实际检测到 ${result.version}`
            : undefined;
        if (mismatch) {
          updateRun(id, { mismatch });
          appendLine(id, { kind: "stderr", text: `! 版本提示：${mismatch}` });
        }
        toast.success(`${tool.name} ${isSwitch ? "版本切换成功" : "安装成功"}${result.version ? ` · ${result.version}` : ""}`, {
          description: mismatch ? `${mismatch}（目标主机：${activeHost.name}）` : `目标主机：${activeHost.name}`,
          action: {
            label: "重新检测",
            onClick: () => void runCheck(activeHostId, { silent: true }),
          },
        });
        setChecks((prev) => ({
          ...prev,
          [tool.id]: { id: tool.id, installed: true, version: result.version || prev[tool.id]?.version, path: prev[tool.id]?.path },
        }));
        void runCheck(activeHostId, { silent: true });
      } else if (result.cancelled) {
        toast.info(`已取消安装 ${tool.name}`);
      } else {
        if (!result.error || result.error === "安装流意外结束，未收到完成事件" || result.error === "无法连接控制台服务") {
          appendLine(id, { kind: "error", text: `✖ 安装失败：${result.error || "未知错误"}` });
        }
        toast.error(`${tool.name} 安装失败`, {
          description: result.error || "请查看实时日志了解详情",
          action: {
            label: "重试",
            onClick: () => void startInstallRef.current(tool, versionSel),
          },
        });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeHostId, activeHost, runningRun, notify, appendLine, updateRun, runCheck, selectedVersions, checks, hasCurrentChecks],
  );

  React.useEffect(() => {
    startInstallRef.current = startInstall;
  }, [startInstall]);

  const cancelInstall = () => {
    if (!runningRun) return;
    abortRef.current?.abort();
    updateRun(runningRun.id, { phase: "正在取消…" });
    appendLine(runningRun.id, { kind: "phase", text: "正在终止远端安装进程…" });
  };

  const retryRun = (run: RunRecord) => {
    const tool = tools.find((t) => t.id === run.toolId);
    if (tool) void startInstall(tool, run.versionRequested);
  };

  const copyLog = async () => {
    if (!activeRun) return;
    const text = activeRun.lines.map((l) => l.text).join("\n");
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedLog(true);
      setTimeout(() => setCopiedLog(false), 1600);
      toast.success("日志已复制到剪贴板");
    } else toast.error("复制失败，请手动选择日志文本");
  };

  /* ------------------------------ 派生数据 ------------------------------ */
  const categories = React.useMemo(() => {
    const base: { id: ToolCategory | "all"; label: string; count: number }[] = [
      { id: "all", label: "全部工具", count: tools.length },
    ];
    for (const id of TOOL_CATEGORY_ORDER) {
      const list = tools.filter((t) => t.category === id);
      if (list.length) base.push({ id, label: TOOL_CATEGORY_LABELS[id], count: list.length });
    }
    return base;
  }, [tools]);

  const filteredTools = React.useMemo(() => {
    const q = search.trim().toLowerCase();
    return tools.filter((t) => {
      if (category !== "all" && t.category !== category) return false;
      if (onlyMissing && checks[t.id]?.installed) return false;
      if (q && ![t.name, t.tagline, t.description, t.pkg, t.categoryLabel].some((s) => s.toLowerCase().includes(q))) return false;
      return true;
    });
  }, [tools, category, search, onlyMissing, checks]);

  const versionDialogTool = versionDialogToolId ? tools.find((t) => t.id === versionDialogToolId) || null : null;
  const hasCheckData = hasCurrentChecks;
  const installedCount = hasCheckData ? tools.filter((t) => checks[t.id]?.installed).length : 0;
  const missingCount = hasCheckData ? tools.filter((t) => checks[t.id] && !checks[t.id].installed).length : 0;
  const checkProgress = hasCheckData ? tools.filter((t) => checks[t.id]).length : 0;

  const [nowTick, setNowTick] = React.useState(0);
  React.useEffect(() => {
    const t = setTimeout(() => setNowTick(Date.now()), 0);
    return () => clearTimeout(t);
  }, [elapsedTick, activeRunId]);
  const runElapsed = (run: RunRecord) => formatElapsed(run.result?.durationMs ?? Math.max(0, (run.endedAt || nowTick) - run.startedAt));
  const elapsed = activeRun ? runElapsed(activeRun) : "00:00";

  /* ------------------------------ 渲染：无主机 ------------------------------ */
  if (!hostsLoading && hosts.length === 0) {
    return (
      <div className="glass-panel flex h-full min-h-[380px] items-center justify-center rounded-2xl" data-testid="software-root">
        <EmptyState
          icon={<Bot className="size-8" />}
          title="还没有可安装软件的主机"
          description="软件中心通过 SSH 在远程主机上检测与一键安装开发工具。请先添加一台 SSH 主机，然后回来选择目标主机开始安装。"
          action={
            <Button
              onClick={() => {
                window.dispatchEvent(new CustomEvent("nebula:new-host", { detail: {} }));
              }}
            >
              <Server className="size-4" />
              添加主机
            </Button>
          }
        />
      </div>
    );
  }

  /* ------------------------------ 渲染：主界面 ------------------------------ */
  return (
    <div className="flex h-full min-h-0 flex-col gap-3" data-testid="software-root">
      {/* 顶部标题 + 主机选择 */}
      <div className="glass-panel relative shrink-0 overflow-hidden rounded-2xl px-4 py-3.5 sm:px-5">
        <div className="pointer-events-none absolute -right-16 -top-24 size-64 rounded-full bg-violet-500/10 blur-3xl" />
        <div className="pointer-events-none absolute -left-10 -bottom-24 size-56 rounded-full bg-cyan-500/10 blur-3xl" />
        <div className="pointer-events-none absolute inset-x-8 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/70 to-transparent" />
        <div className="relative flex flex-col gap-3 lg:flex-row lg:items-center">
          <div className="flex min-w-0 items-center gap-3">
            <span className="brand-mark size-10 shrink-0">
              <Package className="size-5 text-white" strokeWidth={2} />
            </span>
            <div className="min-w-0">
              <h2 className="flex items-center gap-2 text-base font-semibold tracking-tight text-slate-50">
                软件中心
                <span className="rounded-full border border-cyan-400/25 bg-cyan-400/10 px-1.5 py-px text-[10px] font-medium text-cyan-200">一键安装</span>
              </h2>
              <p className="mt-0.5 truncate text-xs text-slate-400">通过 SSH 在远程主机上检测并安装 AI 编程助手、运行时与运维工具</p>
            </div>
          </div>

          <div className="flex flex-1 flex-wrap items-center gap-2 lg:justify-end">
            <HostCombobox
              hosts={hosts}
              value={activeHostId}
              onChange={(id) => {
                setActiveHostId(id);
              }}
              loading={hostsLoading}
            />
            <Button
              variant="secondary"
              className="h-10 shrink-0"
              onClick={() => void runCheck(activeHostId)}
              disabled={!activeHostId || checking}
              data-testid="software-check-all"
              aria-label="检测全部工具状态"
            >
              <RefreshCw className={cn("size-4", checking && "animate-spin")} />
              {checking ? "检测中…" : "全部检测"}
            </Button>
          </div>
        </div>

        {/* 主机状态条 */}
        {activeHost ? (
          <div className="relative mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-white/[0.06] pt-2.5 text-[11px] text-slate-400" data-testid="software-host-status">
            <span className="inline-flex items-center gap-1.5">
              <span
                className={cn(
                  "status-dot",
                  activeHost.lastStatus === "online" ? "status-online" : activeHost.lastStatus === "offline" ? "status-offline" : "status-unknown",
                )}
              />
              {activeHost.lastStatus === "online" ? "上次连接在线" : activeHost.lastStatus === "offline" ? "上次连接离线" : "尚未测试连接"}
            </span>
            <span className="mono inline-flex items-center gap-1 text-slate-300">
              <Server className="size-3 text-slate-500" />
              {activeHost.username}@{activeHost.host}:{activeHost.port}
            </span>
            {platform ? (
              <>
                <span className="inline-flex items-center gap-1">
                  <Terminal className="size-3 text-slate-500" />
                  {platform.distro} · {platform.pkgManager}
                </span>
                <span className="inline-flex items-center gap-1">
                  {platform.sudo === "none" ? (
                    <>
                      <TriangleAlert className="size-3 text-amber-300" />
                      <span className="text-amber-200/90">无免密 sudo（npm 工具将装入 ~/.npm-global）</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="size-3 text-emerald-400" />
                      {platform.sudo === "root" ? "root 权限" : "免密 sudo 可用"}
                    </>
                  )}
                </span>
                {platform.node ? (
                  <span className="mono inline-flex items-center gap-1 text-slate-400">
                    <Hexagon className="size-3 text-lime-400/80" />
                    Node {platform.node}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-amber-200/90">
                    <Info className="size-3" />
                    未检测到 Node.js
                  </span>
                )}
              </>
            ) : null}
            {hasCheckData && checkProgress > 0 ? (
              <span className="ml-auto mono inline-flex items-center gap-1.5 text-slate-400" data-testid="software-summary">
                {checking ? <Loader2 className="size-3 animate-spin text-cyan-300" /> : null}
                已检测 {checkProgress}/{tools.length} · 已安装 <span className="font-medium text-emerald-300">{installedCount}</span> · 未安装{" "}
                <span className="font-medium text-slate-300">{missingCount}</span>
                {checkedAt ? <span className="text-slate-500">· {new Date(checkedAt).toLocaleTimeString("zh-CN", { hour12: false })}</span> : null}
              </span>
            ) : null}
          </div>
        ) : null}

        {/* 检测错误 */}
        {checkError ? (
          <div className="relative mt-3 flex items-start gap-2 rounded-xl border border-rose-400/25 bg-rose-500/[0.08] px-3 py-2 text-xs text-rose-200" role="alert" data-testid="software-check-error">
            <AlertCircle className="mt-0.5 size-4 shrink-0 text-rose-300" />
            <div className="min-w-0 flex-1">
              <div className="font-medium text-rose-100">无法连接主机进行检测</div>
              <div className="mt-0.5 break-words text-rose-200/80">{checkError}</div>
            </div>
            <Button
              variant="secondary"
              size="sm"
              className="h-7 shrink-0 border-rose-400/30 bg-rose-500/10 text-rose-100 hover:bg-rose-500/20"
              onClick={() => void runCheck(activeHostId)}
              data-testid="software-check-retry"
            >
              <RotateCcw className="size-3.5" />
              重试
            </Button>
          </div>
        ) : null}

        {/* 目录未初始化提示（首次检测未完成时） */}
        {hasCheckData && tools.length > 0 && checkProgress < tools.length && !checking ? (
          <div className="relative mt-3 rounded-lg border border-white/[0.07] bg-white/[0.03] px-3 py-1.5 text-[11px] text-slate-400">
            部分工具尚未返回检测结果，可点击「全部检测」重新刷新。
          </div>
        ) : null}
      </div>

      {/* 筛选栏 */}
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <div className="scrollbar-thin flex max-w-full items-center gap-1 overflow-x-auto">
          {categories.map((c) => (
            <button
              key={c.id}
              type="button"
              data-testid={`software-category-${c.id}`}
              onClick={() => setCategory(c.id)}
              aria-pressed={category === c.id}
              className={cn(
                "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-all",
                category === c.id
                  ? "border-cyan-400/45 bg-cyan-400/[0.12] text-cyan-100 shadow-[0_0_18px_-8px_rgba(34,211,238,0.7)]"
                  : "border-white/[0.08] bg-white/[0.025] text-slate-400 hover:border-white/[0.16] hover:text-slate-200",
              )}
            >
              {c.label}
              <span className={cn("mono rounded-full px-1 text-[10px]", category === c.id ? "bg-cyan-400/20 text-cyan-200" : "bg-white/[0.06] text-slate-500")}>{c.count}</span>
            </button>
          ))}
        </div>

        <div className="relative ml-auto w-full min-w-[150px] sm:w-[220px]">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索工具…"
            aria-label="搜索工具"
            data-testid="software-search-input"
            className="h-8 rounded-full pl-8 pr-7 text-xs"
          />
          {search ? (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => setSearch("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-500 hover:bg-white/10 hover:text-slate-200"
            >
              <X className="size-3.5" />
            </button>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => setOnlyMissing((v) => !v)}
          aria-pressed={onlyMissing}
          data-testid="software-only-missing"
          className={cn(
            "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs transition-all",
            onlyMissing
              ? "border-violet-400/45 bg-violet-400/[0.14] text-violet-100"
              : "border-white/[0.08] bg-white/[0.025] text-slate-400 hover:border-white/[0.16] hover:text-slate-200",
          )}
          title="只显示未安装的工具"
        >
          <Download className="size-3.5" />
          仅看未安装
        </button>
      </div>

      {/* 主体：工具网格 + 日志面板 */}
      <div className={cn("flex min-h-0 flex-1 gap-3", logOpen && activeRun ? "flex-col xl:flex-row" : "flex-col")}>
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto pb-2 pr-0.5">
          {toolsLoading ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4" data-testid="software-loading-skeleton">
              {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className="rounded-2xl border border-white/[0.06] bg-white/[0.02] p-4">
                  <div className="flex items-center gap-3">
                    <div className="skeleton size-11 rounded-xl" />
                    <div className="flex-1 space-y-1.5">
                      <div className="skeleton h-3.5 w-1/2 rounded" />
                      <div className="skeleton h-3 w-3/4 rounded" />
                    </div>
                  </div>
                  <div className="skeleton mt-4 h-3 w-full rounded" />
                  <div className="skeleton mt-1.5 h-3 w-2/3 rounded" />
                  <div className="skeleton mt-4 h-8 w-full rounded-lg" />
                </div>
              ))}
            </div>
          ) : toolsError ? (
            <div className="glass-panel flex flex-col items-center justify-center gap-3 rounded-2xl px-6 py-14 text-center" data-testid="software-tools-error">
              <div className="icon-tile size-14 text-rose-300">
                <AlertCircle className="size-6" />
              </div>
              <div className="text-sm font-medium text-slate-100">加载工具清单失败</div>
              <p className="max-w-md text-xs text-slate-400">{toolsError}</p>
              <Button size="sm" variant="secondary" onClick={() => window.location.reload()}>
                <RotateCcw className="size-3.5" />
                重新加载
              </Button>
            </div>
          ) : filteredTools.length === 0 ? (
            <div className="glass-panel flex h-full min-h-[240px] items-center justify-center rounded-2xl" data-testid="software-empty-state">
              <EmptyState
                compact
                icon={<Search className="size-6" />}
                title="没有符合条件的工具"
                description={search ? `没有找到与「${search}」匹配的工具，换个关键词试试。` : onlyMissing ? "当前筛选下所有工具都已安装完成。" : "当前分类下暂无可安装的工具。"}
                action={
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setSearch("");
                      setCategory("all");
                      setOnlyMissing(false);
                    }}
                  >
                    清除筛选
                  </Button>
                }
              />
            </div>
          ) : (
            <div
              className={cn(
                "grid grid-cols-1 gap-3 sm:grid-cols-2",
                logOpen && activeRun ? "2xl:grid-cols-3" : "lg:grid-cols-3 2xl:grid-cols-4",
              )}
              data-testid="software-grid"
            >
              {filteredTools.map((tool) => (
                <ToolCard
                  key={tool.id}
                  tool={tool}
                  check={hasCheckData ? checks[tool.id] : undefined}
                  state={runningToolId === tool.id ? "running" : activeRun && activeRun.toolId === tool.id && activeRun.hostId === activeHostId ? activeRun.state : "idle"}
                  selectedVersion={selectedVersions[versionKey(activeHostId, tool.id)] || ""}
                  onSelectVersion={() => setVersionDialogToolId(tool.id)}
                  onClearVersion={() => clearToolVersion(tool.id)}
                  onInstall={() => void startInstall(tool)}
                  onOpenLog={() => {
                    const latest = [...runs].reverse().find((r) => r.toolId === tool.id);
                    if (latest) {
                      setActiveRunId(latest.id);
                      setLogOpen(true);
                    }
                  }}
                  highlight={activeRun?.toolId === tool.id && activeRun?.hostId === activeHostId}
                />
              ))}
            </div>
          )}
        </div>

        {/* 实时日志面板 */}
        {logOpen && activeRun ? (
          <div
            className="terminal-shell flex h-[320px] w-full shrink-0 flex-col xl:h-auto xl:max-h-full xl:w-[420px] 2xl:w-[460px]"
            data-testid="install-log-panel"
          >
            {/* 标题栏 */}
            <div className="flex shrink-0 items-center gap-2 border-b border-white/[0.07] bg-[#070c19]/80 px-3 py-2">
              <div className="flex items-center gap-1.5">
                <span className="size-2.5 rounded-full bg-rose-400/80" />
                <span className="size-2.5 rounded-full bg-amber-400/80" />
                <span className="size-2.5 rounded-full bg-emerald-400/80" />
              </div>
              <div className="ml-1.5 min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-xs font-medium text-slate-100">
                  <Terminal className="size-3.5 shrink-0 text-cyan-300" />
                  <span className="truncate">
                    {activeRun.toolName}
                    {activeRun.versionRequested ? <span className="mono text-cyan-200"> · {formatVersion(activeRun.versionRequested)}</span> : null}
                    {" · "}
                    {activeRun.versionRequested && activeRun.state === "success" ? "版本日志" : "安装日志"}
                  </span>
                </div>
                <div className="mono truncate text-[10px] text-slate-500">
                  {activeRun.hostName} · {new Date(activeRun.startedAt).toLocaleTimeString("zh-CN", { hour12: false })}
                </div>
              </div>
              {runs.length > 1 ? (
                <select
                  aria-label="切换任务日志"
                  value={activeRun.id}
                  onChange={(e) => setActiveRunId(Number(e.target.value))}
                  className="mono h-6 max-w-[110px] rounded border border-white/10 bg-[#0d1528] px-1.5 text-[10px] text-slate-300 outline-none"
                >
                  {[...runs].reverse().map((r) => (
                    <option key={r.id} value={r.id}>
                      #{r.id} {r.toolName}
                    </option>
                  ))}
                </select>
              ) : null}
              <button
                type="button"
                onClick={() => void copyLog()}
                title="复制全部日志"
                aria-label="复制日志"
                data-testid="install-log-copy"
                className="inline-flex size-7 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-white/[0.08] hover:text-slate-100"
              >
                {copiedLog ? <ClipboardCheck className="size-3.5 text-emerald-400" /> : <ClipboardCopy className="size-3.5" />}
              </button>
              <button
                type="button"
                onClick={() => setAutoScroll((v) => !v)}
                title={autoScroll ? "自动滚动：开" : "自动滚动：关"}
                aria-label="切换自动滚动"
                aria-pressed={autoScroll}
                className={cn(
                  "inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-[10px] transition-colors",
                  autoScroll ? "bg-cyan-400/12 text-cyan-200" : "text-slate-400 hover:bg-white/[0.08] hover:text-slate-100",
                )}
              >
                <ArrowDown className="size-3.5" />
                自动
              </button>
              <button
                type="button"
                onClick={() => setLogOpen(false)}
                title="收起日志面板"
                aria-label="关闭日志面板"
                data-testid="install-log-close"
                className="inline-flex size-7 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-white/[0.08] hover:text-slate-100"
              >
                <X className="size-3.5" />
              </button>
            </div>

            {/* 日志内容 */}
            <div
              ref={logScrollRef}
              data-testid="install-log"
              role="log"
              aria-live="polite"
              aria-label="安装实时日志"
              onScroll={(e) => {
                const el = e.currentTarget;
                const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
                if (atBottom !== autoScroll && activeRun.state === "running") {
                  // 仅在用户主动上滚时关闭自动滚动
                  if (!atBottom) setAutoScroll(false);
                }
              }}
              className="scrollbar-thin mono min-h-0 flex-1 overflow-y-auto bg-[#080d18] px-3 py-2.5 text-[11.5px] leading-[1.65] selection:bg-cyan-400/25"
            >
              {activeRun.lines.length === 0 ? (
                <div className="flex items-center gap-2 text-slate-500">
                  <Loader2 className="size-3.5 animate-spin" />
                  等待输出…
                </div>
              ) : (
                activeRun.lines.map((line) => (
                  <div
                    key={line.id}
                    className={cn(
                      "whitespace-pre-wrap break-all",
                      line.kind === "cmd" && "text-slate-500",
                      line.kind === "system" && "text-slate-300",
                      line.kind === "stdout" && "text-slate-300/90",
                      line.kind === "stderr" && "text-amber-200/90",
                      line.kind === "phase" && "font-medium text-cyan-300",
                      line.kind === "success" && "font-medium text-emerald-300",
                      line.kind === "error" && "font-medium text-rose-300",
                    )}
                  >
                    {line.kind === "stdout" || line.kind === "stderr" ? (
                      <span className="mr-2 select-none text-slate-600">{line.kind === "stderr" ? "!" : "›"}</span>
                    ) : null}
                    {line.text}
                  </div>
                ))
              )}
              {activeRun.state === "running" ? (
                <div className="mt-1 flex items-center gap-1.5 text-cyan-300/80">
                  <span className="inline-block h-3.5 w-1.5 animate-pulse bg-cyan-300/80" />
                  <span className="text-[11px] text-slate-500">正在执行…</span>
                </div>
              ) : null}
              <div ref={logEndRef} />
            </div>

            {/* 状态栏 */}
            {activeRun.state === "running" ? (
              <div className="flex shrink-0 items-center gap-2.5 border-t border-cyan-400/15 bg-[#071322]/90 px-3 py-2" data-testid="install-status-bar">
                <Loader2 className="size-3.5 shrink-0 animate-spin text-cyan-300" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[11px] font-medium text-cyan-100">{activeRun.phase || "安装中…"}</div>
                  <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-white/[0.07]">
                    <div className="h-full w-1/3 animate-[scan_1.6s_linear_infinite] rounded-full bg-gradient-to-r from-transparent via-cyan-400 to-violet-400" />
                  </div>
                </div>
                <span className="mono shrink-0 text-[11px] tabular-nums text-cyan-200">{elapsed}</span>
                <Button
                  size="sm"
                  variant="destructive"
                  className="h-7 shrink-0 px-2.5 text-xs"
                  onClick={cancelInstall}
                  data-testid="install-cancel-button"
                >
                  <Square className="size-3 fill-current" />
                  取消
                </Button>
              </div>
            ) : activeRun.state === "success" ? (
              <div className="flex shrink-0 items-center gap-2.5 border-t border-emerald-400/25 bg-emerald-500/[0.10] px-3 py-2.5" data-testid="install-status-bar">
                <CheckCircle2 className="size-4 shrink-0 text-emerald-400" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-semibold text-emerald-200">安装成功 · 安装完成</div>
                  <div className="mono mt-0.5 truncate text-[10px] text-emerald-200/70">
                    {activeRun.toolName}
                    {activeRun.version ? ` ${activeRun.version}` : ""} · 耗时 {runElapsed(activeRun)}
                  </div>
                  {activeRun.mismatch ? (
                    <div className="mt-0.5 truncate text-[10px] text-amber-200" data-testid="install-version-mismatch" title={activeRun.mismatch}>
                      ! {activeRun.mismatch}
                    </div>
                  ) : null}
                </div>
                <Button size="sm" variant="secondary" className="h-7 px-2.5 text-xs" onClick={() => setLogOpen(false)}>
                  完成
                </Button>
              </div>
            ) : activeRun.state === "cancelled" ? (
              <div className="flex shrink-0 items-center gap-2.5 border-t border-white/10 bg-white/[0.04] px-3 py-2.5" data-testid="install-status-bar">
                <CircleX className="size-4 shrink-0 text-slate-400" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-slate-200">已取消安装</div>
                  <div className="mono mt-0.5 text-[10px] text-slate-500">{activeRun.toolName} · 耗时 {runElapsed(activeRun)}</div>
                </div>
                <Button size="sm" variant="secondary" className="h-7 px-2.5 text-xs" onClick={() => retryRun(activeRun)} disabled={Boolean(runningRun)}>
                  <RotateCcw className="size-3.5" />
                  重试
                </Button>
              </div>
            ) : (
              <div className="flex shrink-0 items-center gap-2.5 border-t border-rose-400/25 bg-rose-500/[0.10] px-3 py-2.5" data-testid="install-status-bar">
                <CircleX className="size-4 shrink-0 text-rose-400" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-semibold text-rose-200">安装失败</div>
                  <div className="mt-0.5 line-clamp-2 text-[10px] leading-snug text-rose-200/75" title={activeRun.error}>
                    {activeRun.error || "请查看日志了解详情"}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  className="h-7 shrink-0 px-2.5 text-xs"
                  onClick={() => retryRun(activeRun)}
                  disabled={Boolean(runningRun)}
                  data-testid="install-retry-button"
                >
                  <RotateCcw className="size-3.5" />
                  重试
                </Button>
              </div>
            )}
          </div>
        ) : null}
      </div>

      {/* 版本选择面板 */}
      {versionDialogTool && activeHostId ? (
        <VersionDialog
          tool={versionDialogTool}
          hostId={activeHostId}
          hostName={activeHost?.name}
          check={hasCheckData ? checks[versionDialogTool.id] : undefined}
          currentSelected={selectedVersions[versionKey(activeHostId, versionDialogTool.id)] || ""}
          onClose={() => setVersionDialogToolId(null)}
          onConfirm={(v) => setToolVersion(activeHostId, versionDialogTool.id, normalizeSelection(versionDialogTool, v))}
        />
      ) : null}

      {/* 收起日志时的状态悬浮条 */}
      {!logOpen && activeRun ? (
        <button
          type="button"
          onClick={() => setLogOpen(true)}
          data-testid="install-log-restore"
          className={cn(
            "glass-subtle flex shrink-0 items-center gap-2.5 rounded-xl px-3 py-2 text-left text-xs transition-colors hover:border-cyan-400/35",
            activeRun.state === "running" && "border-cyan-400/30",
          )}
        >
          {activeRun.state === "running" ? (
            <Loader2 className="size-4 shrink-0 animate-spin text-cyan-300" />
          ) : activeRun.state === "success" ? (
            <CheckCircle2 className="size-4 shrink-0 text-emerald-400" />
          ) : activeRun.state === "error" ? (
            <CircleX className="size-4 shrink-0 text-rose-400" />
          ) : (
            <CircleX className="size-4 shrink-0 text-slate-400" />
          )}
          <span className="truncate text-slate-200">
            {activeRun.toolName} · {activeRun.state === "running" ? activeRun.phase || "安装中…" : activeRun.state === "success" ? "安装成功" : activeRun.state === "cancelled" ? "已取消" : "安装失败"}
          </span>
          <span className="mono ml-auto shrink-0 text-[11px] text-slate-500">{elapsed}</span>
          <span className="inline-flex shrink-0 items-center gap-1 text-cyan-300">
            <Play className="size-3" />
            展开日志
          </span>
        </button>
      ) : null}
    </div>
  );
}

export default SoftwareCenter;

// 保留图标引用，避免未使用告警（供扩展工具图标映射）
void PlugZap;
void Wifi;
void WifiOff;
void statusOf;
