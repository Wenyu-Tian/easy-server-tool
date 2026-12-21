"use client";

import * as React from "react";
import {
  AlertCircle,
  Check,
  ChevronRight,
  Hexagon,
  Info,
  Loader2,
  Package,
  RefreshCw,
  Search,
  Sparkles,
  Tag,
  X,
} from "lucide-react";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { ToolCheck, ToolPublicInfo, VersionsResponse } from "@/lib/panels/installer-catalog";
import {
  defaultOptionLabel,
  formatVersion,
  isValidVersionInput,
  normalizeSelection,
  versionMatches,
} from "./version-utils";

export interface VersionDialogProps {
  tool: ToolPublicInfo;
  hostId: string;
  hostName?: string;
  check?: ToolCheck;
  /** 当前卡片已选版本（归一化："" 表示默认） */
  currentSelected: string;
  onClose: () => void;
  onConfirm: (version: string) => void;
}

function sourceLabel(tool: ToolPublicInfo): string {
  if (tool.method === "npm") return `npm 源 · ${tool.pkg}`;
  if (tool.method === "nvm") return `nvm · Node.js（含 npm）`;
  return `apt 源 · ${tool.pkg}`;
}

function quickChipLabel(spec: string, data: VersionsResponse | null): string {
  if (spec === "lts/*") return "最新 LTS";
  if (spec === "node") return "最新 Current";
  if (spec.startsWith("lts/")) {
    const line = data?.ltsNames?.find((l) => l.name === spec);
    if (line) return line.label;
    return "LTS";
  }
  if (/^\d+$/.test(spec)) return `Node ${spec}.x`;
  return "";
}

function stripV(v: string): string {
  return v.trim().replace(/^[vV]/, "");
}

export function VersionDialog({ tool, hostId, hostName, check, currentSelected, onClose, onConfirm }: VersionDialogProps) {
  const [loading, setLoading] = React.useState(true);
  const [refreshing, setRefreshing] = React.useState(false);
  const [data, setData] = React.useState<VersionsResponse | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [query, setQuery] = React.useState("");
  const [pending, setPending] = React.useState(() => normalizeSelection(tool, currentSelected));
  const [custom, setCustom] = React.useState("");
  const seqRef = React.useRef(0);
  const aliveRef = React.useRef(true);

  React.useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const load = React.useCallback(
    async (refresh: boolean) => {
      const seq = ++seqRef.current;
      if (refresh) setRefreshing(true);
      else {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const url = `/api/install/versions?hostId=${encodeURIComponent(hostId)}&toolId=${encodeURIComponent(tool.id)}${refresh ? "&refresh=1" : ""}`;
        const res = await api<VersionsResponse>(url);
        if (seq !== seqRef.current || !aliveRef.current) return;
        setData(res);
        setLoadError(null);
        // 若已选版本既不在列表也不在快捷选项中，回填到自定义输入框
        const sel = normalizeSelection(tool, currentSelected);
        if (sel) {
          const inList = (res.versions || []).some((o) => stripV(o.version) === stripV(sel));
          const inQuick = (res.quickOptions || []).includes(sel);
          if (!inList && !inQuick) {
            setCustom((prev) => prev || sel);
            setPending("");
          }
        }
      } catch (err) {
        if (seq !== seqRef.current || !aliveRef.current) return;
        setLoadError(errorMessage(err));
      } finally {
        if (seq === seqRef.current && aliveRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [hostId, tool, currentSelected],
  );

  React.useEffect(() => {
    void load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const versions = data?.versions || [];
  const quickOptions = tool.method === "nvm" ? data?.quickOptions || [] : [];

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return versions;
    return versions.filter((o) =>
      [o.version, o.tag || "", o.codename || "", o.repo || ""].some((s) => s.toLowerCase().includes(q)),
    );
  }, [versions, query]);

  const effective = custom.trim() !== "" ? custom.trim() : pending;
  const customInvalid = custom.trim() !== "" && !isValidVersionInput(custom.trim());
  const effectiveNormalized = normalizeSelection(tool, effective);
  const effectiveRaw = custom.trim() !== "" ? custom.trim() : pending;
  const isDefault = effectiveNormalized === "";
  const installedVersion = check?.installed ? check.version : undefined;

  const selectOption = (value: string) => {
    setPending(normalizeSelection(tool, value));
    setCustom("");
  };

  const handleConfirm = () => {
    if (customInvalid) return;
    onConfirm(effectiveNormalized);
    onClose();
  };

  const confirmLabel = isDefault
    ? "确定"
    : installedVersion && versionMatches(installedVersion, effectiveRaw)
      ? `确定 · 当前已安装`
      : `确定 · 选择 ${formatVersion(effectiveRaw)}`;

  const sourceError = data?.error;

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <DialogContent
        data-testid={`version-dialog-${tool.id}`}
        className="flex max-h-[min(680px,calc(100vh-1.5rem))] w-[calc(100vw-1.5rem)] max-w-[580px] flex-col gap-0 overflow-hidden rounded-2xl p-0"
        onOpenAutoFocus={(e) => {
          // 避免自动聚焦到搜索框后窄屏弹出键盘遮挡列表
          e.preventDefault();
        }}
      >
        {/* 头部 */}
        <div className="shrink-0 border-b border-white/[0.07] bg-[#0a1120]/70 px-4 py-3.5 sm:px-5">
          <DialogHeader className="pr-8">
            <div className="flex items-start gap-3">
              <span
                className="mt-0.5 inline-flex size-9 shrink-0 items-center justify-center rounded-xl"
                style={{ color: tool.color, background: `linear-gradient(145deg, ${tool.color}2e, ${tool.color}12)`, boxShadow: `inset 0 0 0 1px ${tool.color}33` }}
              >
                {tool.method === "nvm" ? <Hexagon className="size-4" /> : <Package className="size-4" />}
              </span>
              <div className="min-w-0 flex-1">
                <DialogTitle className="flex flex-wrap items-center gap-2 text-[15px]">
                  选择 {tool.name} 版本
                  <span className="mono rounded-full bg-white/[0.05] px-1.5 py-px text-[10px] font-normal text-slate-400">{tool.versionLabel}</span>
                </DialogTitle>
                <DialogDescription className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-400">
                  <span className="mono">{sourceLabel(tool)}</span>
                  {hostName ? <span className="truncate">· 目标主机 {hostName}</span> : null}
                </DialogDescription>
                {installedVersion ? (
                  <div className="mt-1.5 inline-flex max-w-full items-center gap-1.5 rounded-full border border-emerald-400/25 bg-emerald-400/[0.08] px-2 py-0.5 text-[10px] text-emerald-200">
                    <span className="size-1.5 shrink-0 rounded-full bg-emerald-400" />
                    <span className="shrink-0">当前已安装</span>
                    <span className="mono truncate font-medium" title={installedVersion}>
                      {installedVersion}
                    </span>
                  </div>
                ) : check && !check.installed ? (
                  <div className="mt-1.5 inline-flex items-center gap-1.5 rounded-full border border-white/[0.09] bg-white/[0.03] px-2 py-0.5 text-[10px] text-slate-400">
                    <span className="size-1.5 rounded-full bg-slate-500" />
                    当前未安装 · 将安装所选版本
                  </div>
                ) : null}
              </div>
            </div>
          </DialogHeader>
        </div>

        {/* 工具条：默认选项 / 搜索 / 刷新 */}
        <div className="shrink-0 space-y-2.5 border-b border-white/[0.06] bg-[#0a1120]/30 px-4 py-3 sm:px-5">
          <button
            type="button"
            data-testid={`version-option-${tool.id}-default`}
            onClick={() => selectOption("")}
            aria-pressed={custom === "" && pending === ""}
            className={cn(
              "flex w-full items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition-all",
              custom === "" && pending === ""
                ? "border-cyan-400/50 bg-cyan-400/[0.10] shadow-[0_0_0_2px_rgba(34,211,238,0.10)]"
                : "border-white/[0.08] bg-white/[0.025] hover:border-white/[0.18] hover:bg-white/[0.05]",
            )}
          >
            {tool.method === "nvm" ? <Sparkles className="size-3.5 shrink-0 text-lime-300" /> : <Tag className="size-3.5 shrink-0 text-cyan-300" />}
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-medium text-slate-100">
                {tool.method === "npm" ? "使用最新版" : tool.method === "nvm" ? "使用最新 LTS（默认）" : "使用仓库最新版（默认）"}
                {data?.latest ? <span className="mono ml-1.5 text-[10px] font-normal text-slate-400">当前 {formatVersion(data.latest)}</span> : null}
              </span>
              <span className="mono mt-0.5 block truncate text-[10px] text-slate-500">
                {tool.defaultVersion ? tool.defaultVersion : tool.method === "apt" && data?.candidate ? `Candidate ${data.candidate}` : "不指定版本，使用源中默认"}
              </span>
            </span>
            {data?.latest && tool.method === "npm" ? (
              <span className="mono shrink-0 rounded-full border border-cyan-400/25 bg-cyan-400/10 px-1.5 py-px text-[10px] text-cyan-200">latest</span>
            ) : null}
            {custom === "" && pending === "" ? <Check className="size-4 shrink-0 text-cyan-300" /> : null}
          </button>

          <div className="flex items-center gap-2">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
              <Input
                data-testid={`version-search-input-${tool.id}`}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索版本号、代号或标签…"
                aria-label="搜索版本"
                className="h-8 rounded-lg pl-8 pr-7 text-xs"
              />
              {query ? (
                <button
                  type="button"
                  aria-label="清空版本搜索"
                  onClick={() => setQuery("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-500 hover:bg-white/10 hover:text-slate-200"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </div>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-8 shrink-0 px-2.5 text-xs"
              data-testid={`version-refresh-${tool.id}`}
              onClick={() => void load(true)}
              disabled={loading || refreshing}
              title="强制刷新版本列表（跳过服务端缓存）"
              aria-label="刷新版本列表"
            >
              <RefreshCw className={cn("size-3.5", (loading || refreshing) && "animate-spin")} />
              <span className="hidden sm:inline">刷新</span>
            </Button>
          </div>
        </div>

        {/* 可滚动主体 */}
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-3 sm:px-5">
          {/* nvm 快速选项 */}
          {quickOptions.length > 0 ? (
            <div className="mb-3" data-testid={`version-quick-options-${tool.id}`}>
              <div className="mb-1.5 text-[11px] font-medium text-slate-400">快速选项</div>
              <div className="flex flex-wrap gap-1.5">
                {quickOptions.map((spec) => {
                  const selected = custom === "" && pending === normalizeSelection(tool, spec) && (spec === tool.defaultVersion || pending === spec);
                  const label = quickChipLabel(spec, data);
                  return (
                    <button
                      key={spec}
                      type="button"
                      data-testid={`version-quick-${tool.id}-${spec}`}
                      aria-pressed={selected}
                      onClick={() => selectOption(spec)}
                      title={label || spec}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition-all",
                        selected
                          ? "border-cyan-400/55 bg-cyan-400/[0.14] text-cyan-100"
                          : "border-white/[0.09] bg-white/[0.03] text-slate-300 hover:border-white/[0.2] hover:text-slate-100",
                      )}
                    >
                      <span className="mono font-medium">{spec}</span>
                      {label ? <span className="text-[10px] text-slate-500">{label}</span> : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* 加载中骨架 */}
          {loading ? (
            <div className="space-y-1.5" data-testid={`version-loading-${tool.id}`} aria-busy="true">
              <div className="mb-1.5 flex items-center gap-1.5 text-[11px] text-slate-400">
                <Loader2 className="size-3.5 animate-spin text-cyan-300" />
                正在查询 {tool.method === "npm" ? "npm 源" : tool.method === "nvm" ? "Node.js 发布列表" : "apt 源"} 的可用版本…
              </div>
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="skeleton h-8 w-full rounded-lg" />
              ))}
            </div>
          ) : loadError ? (
            <div className="flex items-start gap-2 rounded-xl border border-rose-400/25 bg-rose-500/[0.08] px-3 py-2.5 text-xs text-rose-200" role="alert" data-testid={`version-error-${tool.id}`}>
              <AlertCircle className="mt-0.5 size-4 shrink-0 text-rose-300" />
              <div className="min-w-0 flex-1">
                <div className="font-medium text-rose-100">查询版本列表失败</div>
                <div className="mt-0.5 break-words text-rose-200/80">{loadError}</div>
                <div className="mt-1.5 text-[11px] text-slate-400">仍可在下方输入自定义版本号，或使用「{defaultOptionLabel(tool)}」直接安装。</div>
              </div>
            </div>
          ) : sourceError ? (
            <div className="rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-3 py-2.5 text-xs text-amber-100" role="status" data-testid={`version-note-${tool.id}`}>
              <div className="flex items-start gap-2">
                <Info className="mt-0.5 size-4 shrink-0 text-amber-300" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{sourceError}</div>
                  {data?.note ? <div className="mt-0.5 break-words text-amber-100/75">{data.note}</div> : null}
                  <div className="mt-1.5 text-[11px] text-slate-400">仍可在下方直接输入自定义版本号后安装。</div>
                </div>
              </div>
            </div>
          ) : versions.length === 0 ? (
            <div className="flex items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.025] px-3 py-3 text-xs text-slate-400" data-testid={`version-empty-${tool.id}`}>
              <Info className="size-4 shrink-0 text-slate-500" />
              <div className="min-w-0 flex-1">
                {query.trim() ? `没有匹配「${query.trim()}」的版本，试试清空搜索或输入自定义版本。` : data?.note || "未查询到可选版本，可直接输入自定义版本号。"}
              </div>
            </div>
          ) : filtered.length === 0 ? (
            <div className="rounded-xl border border-white/[0.08] bg-white/[0.025] px-3 py-4 text-center text-xs text-slate-400" data-testid={`version-empty-${tool.id}`}>
              没有匹配「{query.trim()}」的版本
              <button type="button" className="ml-2 text-cyan-300 underline-offset-2 hover:underline" onClick={() => setQuery("")}>
                清空搜索
              </button>
            </div>
          ) : (
            <div role="listbox" aria-label={`${tool.name} 可用版本`} className="space-y-1">
              {data?.note && !sourceError ? (
                <div className="mb-1.5 flex items-start gap-1.5 rounded-lg border border-white/[0.07] bg-white/[0.025] px-2.5 py-1.5 text-[11px] text-slate-400">
                  <Info className="mt-0.5 size-3.5 shrink-0 text-slate-500" />
                  <span className="min-w-0 break-words">{data.note}</span>
                </div>
              ) : null}
              {filtered.map((o) => {
                const selected = custom === "" && pending !== "" && stripV(pending) === stripV(o.version);
                const isCurrent = Boolean(installedVersion && versionMatches(installedVersion, o.version));
                return (
                  <button
                    key={o.version}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-testid={`version-option-${tool.id}-${o.version}`}
                    onClick={() => selectOption(o.version)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-all",
                      selected
                        ? "border-cyan-400/55 bg-cyan-400/[0.12] shadow-[0_0_0_2px_rgba(34,211,238,0.08)]"
                        : "border-transparent hover:border-white/[0.10] hover:bg-white/[0.05]",
                    )}
                  >
                    <span className={cn("mono min-w-0 shrink-0 text-xs font-medium", selected ? "text-cyan-100" : "text-slate-200")}>
                      {tool.method === "nvm" ? formatVersion(o.version) : o.version}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                      {o.tag ? (
                        <span
                          className={cn(
                            "mono inline-flex items-center rounded-full px-1.5 py-px text-[10px] font-medium",
                            o.tag === "latest"
                              ? "border border-cyan-400/30 bg-cyan-400/12 text-cyan-200"
                              : "border border-violet-400/30 bg-violet-400/12 text-violet-200",
                          )}
                        >
                          {o.tag}
                        </span>
                      ) : null}
                      {o.codename ? (
                        <span className="inline-flex items-center rounded-full border border-lime-400/25 bg-lime-400/10 px-1.5 py-px text-[10px] text-lime-200">
                          {o.codename}
                          {o.isLTS ? " LTS" : ""}
                        </span>
                      ) : o.isLTS ? (
                        <span className="inline-flex items-center rounded-full border border-lime-400/25 bg-lime-400/10 px-1.5 py-px text-[10px] text-lime-200">LTS</span>
                      ) : null}
                      {o.isLatestLts ? (
                        <span className="inline-flex items-center rounded-full border border-emerald-400/25 bg-emerald-400/10 px-1.5 py-px text-[10px] text-emerald-200">最新 LTS</span>
                      ) : null}
                      {o.isLatest && !o.tag ? (
                        <span className="inline-flex items-center rounded-full border border-cyan-400/30 bg-cyan-400/10 px-1.5 py-px text-[10px] text-cyan-200">
                          {tool.method === "apt" ? "Candidate" : "latest"}
                        </span>
                      ) : null}
                      {o.repo ? <span className="mono truncate text-[10px] text-slate-500" title={o.repo}>{o.repo}</span> : null}
                      {isCurrent ? (
                        <span
                          data-testid={`version-current-${tool.id}`}
                          className="inline-flex items-center gap-1 rounded-full border border-emerald-400/30 bg-emerald-400/10 px-1.5 py-px text-[10px] font-medium text-emerald-200"
                        >
                          <span className="size-1 rounded-full bg-emerald-400" />
                          当前已安装
                        </span>
                      ) : null}
                    </span>
                    {selected ? <Check className="size-4 shrink-0 text-cyan-300" /> : <ChevronRight className="size-3.5 shrink-0 text-slate-600" />}
                  </button>
                );
              })}
              {filtered.length < versions.length ? (
                <div className="pt-1 text-center text-[10px] text-slate-500">
                  显示 {filtered.length} / {versions.length} 个版本（共 {data?.total ?? versions.length} 条）
                </div>
              ) : null}
            </div>
          )}
        </div>

        {/* 自定义版本 + 底部按钮 */}
        <div className="shrink-0 space-y-2.5 border-t border-white/[0.07] bg-[#0a1120]/70 px-4 py-3 sm:px-5">
          <div>
            <label htmlFor={`version-custom-${tool.id}`} className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-slate-400">
              <Tag className="size-3 text-slate-500" />
              自定义版本号
              <span className="font-normal text-slate-500">（可直接输入任意标签 / 版本范围）</span>
            </label>
            <Input
              id={`version-custom-${tool.id}`}
              data-testid={`version-custom-input-${tool.id}`}
              value={custom}
              onChange={(e) => {
                setCustom(e.target.value);
                if (e.target.value.trim() !== "") setPending("");
              }}
              placeholder={tool.versionPlaceholder}
              aria-label="自定义版本号"
              aria-invalid={customInvalid}
              spellCheck={false}
              autoComplete="off"
              className={cn(
                "mono h-8 rounded-lg text-xs",
                customInvalid && "border-rose-400/60 focus-visible:border-rose-400/70 focus-visible:ring-rose-400/15",
                custom.trim() !== "" && !customInvalid && "border-cyan-400/45",
              )}
            />
            {customInvalid ? (
              <div className="mt-1 text-[11px] text-rose-300" role="alert" data-testid={`version-custom-error-${tool.id}`}>
                版本号格式不合法：仅允许字母、数字与 . _ + ^ ~ @ / : -（不能包含空格、引号、分号等字符）
              </div>
            ) : custom.trim() !== "" ? (
              <div className="mt-1 text-[11px] text-cyan-200/80">
                将使用自定义版本 <span className="mono">{custom.trim()}</span>
              </div>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1 truncate text-[11px] text-slate-500">
              {custom.trim() !== "" ? (
                <>当前选择：<span className="mono text-cyan-200">{custom.trim()}</span></>
              ) : isDefault ? (
                <>当前选择：<span className="text-slate-300">{defaultOptionLabel(tool)}</span>（{tool.defaultVersion || "源默认"}）</>
              ) : (
                <>当前选择：<span className="mono text-cyan-200">{effectiveRaw}</span></>
              )}
            </div>
            <Button type="button" size="sm" variant="secondary" className="h-8 shrink-0 px-3 text-xs" data-testid={`version-cancel-${tool.id}`} onClick={onClose}>
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-8 shrink-0 px-3.5 text-xs"
              data-testid={`version-confirm-${tool.id}`}
              onClick={handleConfirm}
              disabled={customInvalid}
            >
              <Check className="size-3.5" />
              <span className="truncate">{confirmLabel}</span>
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default VersionDialog;
