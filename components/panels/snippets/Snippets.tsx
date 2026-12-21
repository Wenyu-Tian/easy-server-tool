"use client";

import * as React from "react";
import {
  ArrowDownToLine,
  Check,
  CornerDownLeft,
  Keyboard,
  CircleAlert,
  Copy,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Tag,
  Terminal,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { api, errorMessage } from "@/lib/api";
import type { SnippetActionMode, SnippetView } from "@/lib/snippet-types";
import { emitSendCommand, type SendCommandOptions } from "@/lib/nebula-events";
import { cn, copyToClipboard, formatRelativeTime } from "@/lib/utils";

type Snippet = SnippetView;

export interface SnippetsProps {
  /** 发送命令到活动终端；不传则分发 nebula:send-command 事件。
   * 第二个可选参数携带 Orca 风格的执行选项（appendEnter / mode）。 */
  onSendCommand?: (cmd: string, options?: SendCommandOptions) => void;
  /** 当前活动终端会话（用于提示发送目标） */
  activeSession?: { id: string; hostName: string } | null;
  /** 是否显示面板标题区（嵌入外壳时保持默认 true） */
  showHeader?: boolean;
}

interface SnippetFormState {
  name: string;
  command: string;
  description: string;
  category: string;
  tags: string;
  appendEnter: boolean;
  actionMode: SnippetActionMode;
}

const EMPTY_FORM: SnippetFormState = {
  name: "",
  command: "",
  description: "",
  category: "通用",
  tags: "",
  appendEnter: true,
  actionMode: "send",
};

const CATEGORY_SUGGESTIONS = ["通用", "系统", "监控", "网络", "容器", "服务", "日志", "审计", "数据库", "部署"];

function formFromSnippet(s: Snippet): SnippetFormState {
  return {
    name: s.name,
    command: s.command,
    description: s.description || "",
    category: s.category || "通用",
    tags: Array.isArray(s.tags) ? s.tags.join(", ") : "",
    appendEnter: s.appendEnter !== false,
    actionMode: s.actionMode === "copy" ? "copy" : "send",
  };
}

function parseTags(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，;；\n]+/)) {
    const t = part.trim().replace(/^#/, "").slice(0, 20);
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= 10) break;
  }
  return out;
}

export function Snippets({ onSendCommand, activeSession, showHeader = true }: SnippetsProps = {}) {
  const [snippets, setSnippets] = React.useState<Snippet[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [query, setQuery] = React.useState("");
  const [category, setCategory] = React.useState<string>("全部");
  const [tagFilter, setTagFilter] = React.useState<string | null>(null);

  const [sourceFilter, setSourceFilter] = React.useState<"all" | "builtin" | "plugin">("all");
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<Snippet | null>(null);
  const [form, setForm] = React.useState<SnippetFormState>(EMPTY_FORM);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  const [deleting, setDeleting] = React.useState<Snippet | null>(null);
  const [deleteBusy, setDeleteBusy] = React.useState(false);

  const [seeding, setSeeding] = React.useState(false);
  const [copiedId, setCopiedId] = React.useState<string | null>(null);
  const [sentId, setSentId] = React.useState<string | null>(null);
  const aliveRef = React.useRef(true);
  const copiedTimer = React.useRef<number | null>(null);

  const load = React.useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await api<{ snippets: Snippet[] }>("/api/snippets");
      if (!aliveRef.current) return;
      setSnippets(Array.isArray(res.snippets) ? res.snippets : []);
      setError(null);
    } catch (err) {
      if (!aliveRef.current) return;
      const msg = errorMessage(err);
      setError(msg);
      if (!silent) toast.error("加载快捷命令失败", { description: msg });
    } finally {
      if (aliveRef.current && !silent) setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    aliveRef.current = true;
    void load();
    return () => {
      aliveRef.current = false;
      if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
    };
  }, [load]);

  const categories = React.useMemo(() => {
    const set = new Set<string>();
    for (const s of snippets) if (s.category) set.add(s.category);
    return [...set].sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [snippets]);

  const allTags = React.useMemo(() => {
    const set = new Set<string>();
    for (const s of snippets) {
      if (Array.isArray(s.tags)) for (const t of s.tags) if (t) set.add(t);
    }
    return [...set].sort((a, b) => a.localeCompare(b, "zh-CN")).slice(0, 14);
  }, [snippets]);

  // 若当前选中的分类/标签因删除而不存在，自动回到“全部”
  React.useEffect(() => {
    if (category !== "全部" && !categories.includes(category)) setCategory("全部");
  }, [categories, category]);
  React.useEffect(() => {
    if (tagFilter && !allTags.includes(tagFilter)) setTagFilter(null);
  }, [allTags, tagFilter]);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return snippets.filter((s) => {
      if (sourceFilter === "builtin" && s.fromPlugin) return false;
      if (sourceFilter === "plugin" && !s.fromPlugin) return false;
      if (category !== "全部" && s.category !== category) return false;
      if (tagFilter && !(s.tags || []).some((t) => t.toLowerCase() === tagFilter.toLowerCase())) return false;
      if (!q) return true;
      if (s.name.toLowerCase().includes(q)) return true;
      if (s.command.toLowerCase().includes(q)) return true;
      if (s.description && s.description.toLowerCase().includes(q)) return true;
      if (s.category && s.category.toLowerCase().includes(q)) return true;
      if ((s.tags || []).some((t) => t.toLowerCase().includes(q))) return true;
      return false;
    });
  }, [snippets, query, category, tagFilter, sourceFilter]);

  const openCreate = () => {
    setEditing(null);
    setForm(EMPTY_FORM);
    setFormError(null);
    setDialogOpen(true);
  };

  const openEdit = (s: Snippet) => {
    setEditing(s);
    setForm(formFromSnippet(s));
    setFormError(null);
    setDialogOpen(true);
  };

  const validateForm = (): string | null => {
    if (!form.name.trim()) return "请填写命令名称";
    if (form.name.trim().length > 80) return "命令名称不能超过 80 个字符";
    if (!form.command.trim()) return "请填写命令内容";
    if (form.command.length > 8000) return "命令内容不能超过 8000 个字符";
    if (form.description.trim().length > 300) return "描述不能超过 300 个字符";
    return null;
  };

  const handleSave = async () => {
    const err = validateForm();
    if (err) {
      setFormError(err);
      return;
    }
    setSaving(true);
    setFormError(null);
    const payload = {
      name: form.name.trim(),
      command: form.command.trim(),
      description: form.description.trim(),
      category: form.category.trim() || "通用",
      tags: parseTags(form.tags),
      appendEnter: form.appendEnter,
      actionMode: form.actionMode,
    };
    try {
      if (editing) {
        const res = await api<{ snippet: Snippet }>(`/api/snippets/${encodeURIComponent(editing.id)}`, {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        if (!aliveRef.current) return;
        setSnippets((prev) => prev.map((s) => (s.id === res.snippet.id ? res.snippet : s)));
        toast.success("快捷命令已更新", { description: `「${res.snippet.name}」` });
      } else {
        const res = await api<{ snippet: Snippet }>("/api/snippets", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        if (!aliveRef.current) return;
        setSnippets((prev) => [res.snippet, ...prev]);
        toast.success("快捷命令已创建", { description: `「${res.snippet.name}」` });
      }
      setDialogOpen(false);
      setEditing(null);
      setForm(EMPTY_FORM);
    } catch (e) {
      const msg = errorMessage(e);
      setFormError(msg);
      toast.error(editing ? "更新失败" : "创建失败", { description: msg });
    } finally {
      if (aliveRef.current) setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await api(`/api/snippets/${encodeURIComponent(deleting.id)}`, { method: "DELETE" });
      if (!aliveRef.current) return;
      setSnippets((prev) => prev.filter((s) => s.id !== deleting.id));
      toast.success("快捷命令已删除", { description: `「${deleting.name}」` });
      setDeleting(null);
    } catch (e) {
      if (!aliveRef.current) return;
      toast.error("删除失败", { description: errorMessage(e) });
    } finally {
      if (aliveRef.current) setDeleteBusy(false);
    }
  };

  const handleSeed = async () => {
    setSeeding(true);
    try {
      const res = await api<{ added: number; skipped: number; snippets: Snippet[] }>("/api/snippets/seed", { method: "POST" });
      if (!aliveRef.current) return;
      setSnippets(Array.isArray(res.snippets) ? res.snippets : []);
      if (res.added > 0) toast.success(`已加载 ${res.added} 条示例命令`, { description: res.skipped > 0 ? `跳过 ${res.skipped} 条已存在的命令` : undefined });
      else toast.info("示例命令已全部存在", { description: "没有需要新增的示例" });
    } catch (e) {
      if (!aliveRef.current) return;
      toast.error("加载示例失败", { description: errorMessage(e) });
    } finally {
      if (aliveRef.current) setSeeding(false);
    }
  };

  const handleCopy = async (s: Snippet) => {
    const ok = await copyToClipboard(s.command);
    if (!ok) {
      toast.error("复制失败", { description: "浏览器未允许写入剪贴板，请手动选择复制" });
      return;
    }
    setCopiedId(s.id);
    if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => {
      if (aliveRef.current) setCopiedId((cur) => (cur === s.id ? null : cur));
    }, 1800);
    toast.success("已复制到剪贴板", { description: s.command.length > 60 ? `${s.command.slice(0, 60)}…` : s.command });
  };

  const doSend = (s: Snippet) => {
    const appendEnter = s.appendEnter !== false && s.actionMode !== "copy";
    const options: SendCommandOptions = { appendEnter, mode: appendEnter ? "send" : "insert" };
    if (onSendCommand) onSendCommand(s.command, options);
    else emitSendCommand(s.command, options);
    setSentId(s.id);
    window.setTimeout(() => {
      if (aliveRef.current) setSentId((cur) => (cur === s.id ? null : cur));
    }, 1800);
    toast.success(appendEnter ? "已发送到活动终端" : "已插入到活动终端（未回车）", {
      description: activeSession?.hostName ? `目标会话：${activeSession.hostName}` : s.name,
    });
  };

  /** 卡片主按钮：遵循 actionMode（复制/插入 或 发送+回车） */
  const handleSend = (s: Snippet) => {
    if (s.actionMode === "copy") {
      void handleCopy(s);
      return;
    }
    doSend(s);
  };

  /** 次级动作：强制发送到终端（actionMode=copy 时仍可用快捷键/次级按钮直接执行） */
  const handleForceSend = (s: Snippet) => {
    const options: SendCommandOptions = { appendEnter: true, mode: "send" };
    if (onSendCommand) onSendCommand(s.command, options);
    else emitSendCommand(s.command, options);
    setSentId(s.id);
    window.setTimeout(() => {
      if (aliveRef.current) setSentId((cur) => (cur === s.id ? null : cur));
    }, 1800);
    toast.success("已发送到活动终端", {
      description: activeSession?.hostName ? `目标会话：${activeSession.hostName}` : s.name,
    });
  };
  const hasFilters = Boolean(query.trim()) || category !== "全部" || Boolean(tagFilter);

  return (
    <div data-testid="snippets-root" className="scrollbar-thin mx-auto w-full max-w-[1400px] space-y-4 p-4 pb-10 sm:p-6">
      {showHeader ? (
        <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0">
            <div className="mb-1.5 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.2em] text-amber-300/90">
              <Zap className="size-3.5" />
              Command Library
              <span className="hidden h-px w-8 bg-gradient-to-r from-amber-400/60 to-transparent sm:inline-block" />
            </div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-50">
              快捷<span className="text-gradient">命令</span>
            </h1>
            <p className="mt-1 text-sm text-slate-400">
              保存常用命令片段，一键复制或发送到活动终端
              {activeSession?.hostName ? (
                <span className="ml-2 inline-flex items-center gap-1 rounded-full border border-emerald-400/25 bg-emerald-400/10 px-2 py-0.5 text-[11px] text-emerald-300">
                  <span className="status-dot status-online !h-1.5 !w-1.5" data-static="true" />
                  活动终端：{activeSession.hostName}
                </span>
              ) : null}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-testid="snippets-refresh-button"
              variant="outline"
              size="sm"
              onClick={() => void load()}
              disabled={loading}
              aria-label="刷新快捷命令"
            >
              <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
              刷新
            </Button>
            <Button
              data-testid="snippets-seed-button"
              variant="secondary"
              size="sm"
              onClick={() => void handleSeed()}
              disabled={seeding}
            >
              {seeding ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
              加载示例
            </Button>
            <Button data-testid="snippet-new-button" size="sm" onClick={openCreate}>
              <Plus className="size-4" />
              新建命令
            </Button>
          </div>
        </header>
      ) : null}

      {/* 搜索与筛选 */}
      <div className="glass-panel flex flex-col gap-3 rounded-xl p-3 sm:p-4">
        <div className="flex flex-col gap-2 md:flex-row md:items-center">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-500" />
            <Input
              data-testid="snippet-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索命令名称、内容、描述或标签…"
              className="pl-9 pr-9"
              aria-label="搜索快捷命令"
            />
            {query ? (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 hover:bg-white/10 hover:text-slate-200"
                aria-label="清除搜索"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
            <button
              type="button"
              data-testid="snippet-category-all"
              onClick={() => setCategory("全部")}
              className={cn(
                "shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium transition-all",
                category === "全部"
                  ? "border-cyan-400/50 bg-cyan-400/15 text-cyan-100 shadow-[0_0_16px_-6px_rgba(34,211,238,0.7)]"
                  : "border-[rgba(148,178,255,0.14)] bg-[rgba(148,178,255,0.04)] text-slate-400 hover:border-[rgba(148,178,255,0.3)] hover:text-slate-200",
              )}
            >
              全部 {snippets.length > 0 ? <span className="ml-1 tabular-nums opacity-70">{snippets.length}</span> : null}
            </button>
            {snippets.some((s) => s.fromPlugin) ? (
              <div className="ml-1 flex shrink-0 items-center gap-1 rounded-full border border-[rgba(148,178,255,0.12)] bg-[rgba(7,12,26,0.6)] p-0.5" data-testid="snippet-source-filter">
                {([
                  { key: "all", label: "全部来源" },
                  { key: "builtin", label: "内置" },
                  { key: "plugin", label: "插件" },
                ] as const).map((opt) => (
                  <button
                    key={opt.key}
                    type="button"
                    data-testid={`snippet-source-${opt.key}`}
                    data-active={sourceFilter === opt.key ? "true" : "false"}
                    onClick={() => setSourceFilter(opt.key)}
                    className={cn(
                      "shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium transition-all",
                      sourceFilter === opt.key ? "bg-violet-400/20 text-violet-100" : "text-slate-400 hover:text-slate-200",
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            ) : null}
            {categories.map((c) => {
              const count = snippets.filter((s) => s.category === c).length;
              return (
                <button
                  key={c}
                  type="button"
                  data-testid={`snippet-category-${c}`}
                  onClick={() => setCategory(c)}
                  className={cn(
                    "shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium transition-all",
                    category === c
                      ? "border-cyan-400/50 bg-cyan-400/15 text-cyan-100 shadow-[0_0_16px_-6px_rgba(34,211,238,0.7)]"
                      : "border-[rgba(148,178,255,0.14)] bg-[rgba(148,178,255,0.04)] text-slate-400 hover:border-[rgba(148,178,255,0.3)] hover:text-slate-200",
                  )}
                >
                  {c} <span className="ml-0.5 tabular-nums opacity-70">{count}</span>
                </button>
              );
            })}
          </div>
        </div>
        {allTags.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-[rgba(148,178,255,0.07)] pt-2.5">
            <span className="mr-0.5 inline-flex items-center gap-1 text-[11px] font-medium text-slate-500">
              <Tag className="size-3" />
              标签
            </span>
            {allTags.map((t) => (
              <button
                key={t}
                type="button"
                data-testid={`snippet-tag-${t}`}
                onClick={() => setTagFilter(tagFilter === t ? null : t)}
                className={cn(
                  "rounded-md border px-2 py-0.5 text-[11px] font-medium transition-all",
                  tagFilter === t
                    ? "border-violet-400/50 bg-violet-400/15 text-violet-200"
                    : "border-transparent bg-[rgba(148,178,255,0.06)] text-slate-400 hover:bg-[rgba(148,178,255,0.12)] hover:text-slate-200",
                )}
              >
                #{t}
              </button>
            ))}
            {tagFilter ? (
              <button
                type="button"
                onClick={() => setTagFilter(null)}
                className="ml-1 inline-flex items-center gap-1 text-[11px] text-cyan-300 hover:text-cyan-200"
              >
                <X className="size-3" />
                清除标签筛选
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* 内容区 */}
      {loading ? (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="glass-panel rounded-xl p-4">
              <div className="flex items-center justify-between">
                <div className="skeleton h-4 w-28 rounded" />
                <div className="skeleton h-5 w-14 rounded-full" />
              </div>
              <div className="skeleton mt-3 h-14 w-full rounded-lg" />
              <div className="skeleton mt-3 h-3 w-2/3 rounded" />
              <div className="mt-4 flex gap-2">
                <div className="skeleton h-8 flex-1 rounded-md" />
                <div className="skeleton h-8 w-20 rounded-md" />
              </div>
            </div>
          ))}
        </div>
      ) : error && snippets.length === 0 ? (
        <div className="glass-panel rounded-xl">
          <EmptyState
            icon={<CircleAlert />}
            title="快捷命令加载失败"
            description={error}
            action={
              <Button onClick={() => void load()} variant="secondary">
                <RefreshCw className="size-4" />
                重试
              </Button>
            }
          />
        </div>
      ) : snippets.length === 0 ? (
        <div data-testid="snippets-empty" className="glass-panel rounded-xl">
          <EmptyState
            icon={<Zap />}
            title="还没有快捷命令"
            description="把常用的运维命令保存成片段，随时一键复制或发送到活动终端。也可以先加载内置的常用示例命令。"
            action={
              <>
                <Button data-testid="snippets-empty-seed-button" onClick={() => void handleSeed()} disabled={seeding}>
                  {seeding ? <Loader2 className="size-4 animate-spin" /> : <Sparkles className="size-4" />}
                  加载示例命令
                </Button>
                <Button variant="secondary" onClick={openCreate}>
                  <Plus className="size-4" />
                  新建快捷命令
                </Button>
              </>
            }
          />
        </div>
      ) : filtered.length === 0 ? (
        <div data-testid="snippets-no-results" className="glass-panel rounded-xl">
          <EmptyState
            compact
            icon={<Search />}
            title="没有匹配的快捷命令"
            description={hasFilters ? "尝试更换关键字、分类或清除筛选条件。" : "暂无数据"}
            action={
              hasFilters ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setQuery("");
                    setCategory("全部");
                    setTagFilter(null);
                  }}
                >
                  <X className="size-3.5" />
                  清除筛选
                </Button>
              ) : null
            }
          />
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between px-1 text-xs text-slate-500">
            <span>
              共 <span className="font-medium text-slate-300">{filtered.length}</span> 条命令
              {hasFilters ? `（已筛选，全部 ${snippets.length} 条）` : ""}
            </span>
            {hasFilters ? (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  setCategory("全部");
                  setTagFilter(null);
                }}
                className="text-cyan-300 hover:text-cyan-200"
              >
                清除筛选
              </button>
            ) : null}
          </div>
          <div data-testid="snippets-list" className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {filtered.map((s) => (
              <article
                key={s.id}
                data-testid={`snippet-card-${s.id}`}
                className="group flex flex-col overflow-hidden rounded-xl border border-white/[0.07] bg-[#111318]/90 p-4 transition-all duration-200 hover:-translate-y-0.5 hover:border-white/[0.14] hover:bg-[#15181f]"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-amber-400/20 bg-amber-400/10 text-amber-300">
                      <Terminal className="size-3.5" />
                    </span>
                    <div className="min-w-0">
                      <h3 className="truncate text-sm font-semibold text-slate-100" title={s.name}>
                        {s.name}
                      </h3>
                      <p className="mt-0.5 flex items-center gap-1.5 truncate text-[11px] text-slate-500">
                        {s.fromPlugin ? (
                          <>
                            <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-violet-400/30 bg-violet-400/10 px-1.5 py-px text-[10px] text-violet-200" data-testid={`snippet-plugin-badge-${s.id}`}>
                              <Sparkles className="size-2.5" />
                              插件 · {s.pluginName || s.fromPlugin}
                            </span>
                            <span className="truncate">只读</span>
                          </>
                        ) : (
                          <>
                            {s.category || "通用"} · 更新于 {formatRelativeTime(s.updatedAt)}
                          </>
                        )}
                      </p>
                    </div>
                  </div>
                  <span
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium",
                      s.actionMode === "copy"
                        ? "border-violet-400/25 bg-violet-400/10 text-violet-200"
                        : s.appendEnter === false
                          ? "border-sky-400/25 bg-sky-400/10 text-sky-200"
                          : "border-emerald-400/25 bg-emerald-400/10 text-emerald-200",
                    )}
                    title={
                      s.actionMode === "copy"
                        ? "默认动作：仅复制到剪贴板；仍可按 Ctrl/⌘+Enter 发送到终端"
                        : s.appendEnter === false
                          ? "默认动作：插入到终端输入行但不自动回车"
                          : "默认动作：发送到活动终端并自动回车"
                    }
                  >
                    {s.actionMode === "copy" ? (
                      <>
                        <Copy className="size-2.5" />
                        仅复制
                      </>
                    ) : s.appendEnter === false ? (
                      <>
                        <ArrowDownToLine className="size-2.5" />
                        仅插入
                      </>
                    ) : (
                      <>
                        <CornerDownLeft className="size-2.5" />
                        发送并回车
                      </>
                    )}
                  </span>
                </div>

                <div className="relative mt-3 overflow-hidden rounded-lg border border-white/[0.07] bg-[#0a0b0e]">
                  <div className="flex items-center gap-1.5 border-b border-white/[0.06] px-2.5 py-1.5">
                    <span className="size-2 rounded-full bg-rose-400/60" />
                    <span className="size-2 rounded-full bg-amber-400/60" />
                    <span className="size-2 rounded-full bg-emerald-400/60" />
                    <span className="mono ml-1.5 text-[10px] text-slate-600">bash</span>
                    {s.category ? <span className="ml-auto rounded bg-white/[0.05] px-1.5 py-0.5 text-[10px] text-slate-400">{s.category}</span> : null}
                  </div>
                  <pre
                    data-testid={`snippet-command-${s.id}`}
                    className="mono scrollbar-thin max-h-[4.6rem] overflow-auto whitespace-pre-wrap break-all px-3 py-2 text-[12px] leading-relaxed text-cyan-100/95"
                  >
                    <span className="mr-1.5 select-none text-emerald-400/70">$</span>
                    {s.command}
                  </pre>
                </div>

                {s.description ? (
                  <p className="mt-2.5 line-clamp-2 text-xs leading-relaxed text-slate-400" title={s.description}>
                    {s.description}
                  </p>
                ) : null}

                {Array.isArray(s.tags) && s.tags.length > 0 ? (
                  <div className="mt-2.5 flex flex-wrap gap-1">
                    {s.tags.map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setTagFilter(t)}
                        className="rounded bg-white/[0.05] px-1.5 py-0.5 text-[10.5px] text-slate-400 transition-colors hover:bg-white/[0.1] hover:text-slate-200"
                        title={`筛选标签 #${t}`}
                      >
                        #{t}
                      </button>
                    ))}
                  </div>
                ) : null}

                <div className="mt-auto flex items-center gap-1.5 pt-3.5">
                  {s.actionMode === "copy" ? (
                    <>
                      <Button
                        data-testid={`snippet-send-${s.id}`}
                        variant="secondary"
                        size="sm"
                        className="h-8 flex-1"
                        onClick={() => handleSend(s)}
                        title="复制命令到剪贴板"
                      >
                        {copiedId === s.id ? <Check className="size-3.5 text-emerald-300" /> : <Copy className="size-3.5" />}
                        {copiedId === s.id ? "已复制" : "复制命令"}
                      </Button>
                      <Button
                        data-testid={`snippet-force-send-${s.id}`}
                        size="sm"
                        className="h-8 px-2.5"
                        onClick={() => handleForceSend(s)}
                        title="发送到活动终端并回车（Ctrl/⌘+Enter）"
                        aria-label={`发送 ${s.name} 到终端`}
                      >
                        {sentId === s.id ? <Check className="size-3.5" /> : <Send className="size-3.5" />}
                        <span className="hidden sm:inline">发送</span>
                      </Button>
                      <Button
                        data-testid={`snippet-copy-${s.id}`}
                        variant="ghost"
                        size="icon-sm"
                        className="h-8 w-8 text-slate-400 hover:text-cyan-300"
                        onClick={() => void handleCopy(s)}
                        title="复制命令"
                        aria-label={`复制命令 ${s.name}`}
                      >
                        <Copy className="size-3.5" />
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button
                        data-testid={`snippet-send-${s.id}`}
                        size="sm"
                        className="h-8 flex-1"
                        onClick={() => handleSend(s)}
                        title={s.appendEnter === false ? "插入到活动终端（不回车）" : "发送到活动终端并回车"}
                      >
                        {sentId === s.id ? (
                          <Check className="size-3.5" />
                        ) : s.appendEnter === false ? (
                          <ArrowDownToLine className="size-3.5" />
                        ) : (
                          <Send className="size-3.5" />
                        )}
                        {sentId === s.id ? (s.appendEnter === false ? "已插入" : "已发送") : s.appendEnter === false ? "插入终端" : "发送到终端"}
                      </Button>
                      <Button
                        data-testid={`snippet-copy-${s.id}`}
                        variant="secondary"
                        size="sm"
                        className="h-8 px-2.5"
                        onClick={() => void handleCopy(s)}
                        title="复制命令"
                        aria-label={`复制命令 ${s.name}`}
                      >
                        {copiedId === s.id ? <Check className="size-3.5 text-emerald-300" /> : <Copy className="size-3.5" />}
                        <span className="hidden sm:inline">{copiedId === s.id ? "已复制" : "复制"}</span>
                      </Button>
                    </>
                  )}
                  {s.readOnly || s.fromPlugin ? (
                    <span
                      className="ml-1 inline-flex h-8 items-center rounded-lg border border-[rgba(148,178,255,0.12)] px-2 text-[10.5px] text-slate-500"
                      title="插件贡献的快捷命令为只读，可在「插件」面板中禁用或卸载对应插件"
                      data-testid={`snippet-readonly-${s.id}`}
                    >
                      只读
                    </span>
                  ) : (
                    <>
                      <Button
                        data-testid={`snippet-edit-${s.id}`}
                        variant="ghost"
                        size="icon-sm"
                        className="h-8 w-8 text-slate-400 hover:text-cyan-300"
                        onClick={() => openEdit(s)}
                        aria-label={`编辑 ${s.name}`}
                        title="编辑"
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                      <Button
                        data-testid={`snippet-delete-${s.id}`}
                        variant="ghost"
                        size="icon-sm"
                        className="h-8 w-8 text-slate-400 hover:bg-rose-500/10 hover:text-rose-300"
                        onClick={() => setDeleting(s)}
                        aria-label={`删除 ${s.name}`}
                        title="删除"
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </>
                  )}
                </div>
              </article>
            ))}
          </div>
        </>
      )}

      {/* ============ 新建 / 编辑对话框 ============ */}
      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (saving) return;
          setDialogOpen(open);
          if (!open) {
            setEditing(null);
            setFormError(null);
          }
        }}
      >
        <DialogPanel data-testid="snippet-dialog" className="max-w-lg">
          <div className="flex shrink-0 items-center gap-3 border-b border-[rgba(148,178,255,0.1)] px-5 py-2.5">
            <span className="icon-tile size-9 shrink-0 rounded-xl text-amber-300">
              {editing ? <Pencil className="size-4" /> : <Plus className="size-4" />}
            </span>
            <DialogHeader className="min-w-0 flex-1">
              <DialogTitle className="text-base">{editing ? "编辑快捷命令" : "新建快捷命令"}</DialogTitle>
              <DialogDescription className="truncate text-xs">
                {editing ? "修改命令正文、默认动作与标签，保存后立即生效。" : "保存一条常用 Shell 命令，设置默认动作与是否自动回车。"}
              </DialogDescription>
            </DialogHeader>
          </div>

          <form
            className="flex min-h-0 flex-1 flex-col"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSave();
            }}
          >
            <DialogBody className="space-y-2 px-5 py-2.5">
            <div className="space-y-1">
              <Label htmlFor="snippet-name" className="flex items-center gap-1">
                命令名称 <span className="text-rose-400">*</span>
              </Label>
              <Input
                id="snippet-name"
                data-testid="input-snippet-name"
                value={form.name}
                onChange={(e) => {
                  setForm((f) => ({ ...f, name: e.target.value }));
                  setFormError(null);
                }}
                placeholder="例如：查看系统负载"
                maxLength={80}
                autoComplete="off"
                autoFocus
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="snippet-command" className="flex items-center gap-1">
                命令内容 <span className="text-rose-400">*</span>
                <span className="ml-auto font-normal text-slate-500">Shell / Bash</span>
              </Label>
              <Textarea
                id="snippet-command"
                data-testid="input-snippet-command"
                value={form.command}
                onChange={(e) => {
                  setForm((f) => ({ ...f, command: e.target.value }));
                  setFormError(null);
                }}
                placeholder="例如：uptime && free -m"
                rows={3}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                className="mono min-h-[60px] resize-y border-cyan-400/20 bg-[#050a16] text-[13px] leading-relaxed text-cyan-100 focus-visible:border-cyan-400/60"
              />
              <p className="text-[11px] text-slate-500">支持多行命令；发送到终端时逐行执行。</p>
            </div>

            {/* Orca 风格：动作类型 + 执行时自动回车 */}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label className="flex items-center gap-1">默认动作</Label>
                <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="默认动作">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={form.actionMode === "send"}
                    data-testid="btn-snippet-mode-send"
                    onClick={() => setForm((f) => ({ ...f, actionMode: "send" }))}
                    className={cn(
                      "flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-all",
                      form.actionMode === "send"
                        ? "border-cyan-400/50 bg-cyan-400/10 text-cyan-100 shadow-[0_0_18px_-10px_rgba(34,211,238,0.8)]"
                        : "border-white/[0.08] bg-white/[0.02] text-slate-400 hover:border-white/[0.16] hover:text-slate-200",
                    )}
                  >
                    <Send className="size-3.5 shrink-0" />
                    <span>
                      <span className="block font-medium">发送到终端</span>
                      <span className="mt-0.5 block text-[10.5px] text-slate-500">写入活动终端会话</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={form.actionMode === "copy"}
                    data-testid="btn-snippet-mode-copy"
                    onClick={() => setForm((f) => ({ ...f, actionMode: "copy" }))}
                    className={cn(
                      "flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-all",
                      form.actionMode === "copy"
                        ? "border-violet-400/50 bg-violet-400/10 text-violet-100 shadow-[0_0_18px_-10px_rgba(167,139,250,0.8)]"
                        : "border-white/[0.08] bg-white/[0.02] text-slate-400 hover:border-white/[0.16] hover:text-slate-200",
                    )}
                  >
                    <Copy className="size-3.5 shrink-0" />
                    <span>
                      <span className="block font-medium">仅复制</span>
                      <span className="mt-0.5 block text-[10.5px] text-slate-500">复制到剪贴板不发送</span>
                    </span>
                  </button>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label className="flex items-center gap-1">执行选项</Label>
                <label
                  className={cn(
                    "flex cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-2 transition-colors",
                    form.actionMode === "copy"
                      ? "border-white/[0.06] bg-white/[0.015] opacity-55"
                      : "border-white/[0.08] bg-white/[0.02] hover:border-white/[0.16]",
                  )}
                  title="开启后在发送到终端时自动追加回车立即执行；关闭则只插入到终端输入行"
                >
                  <span className="flex items-center gap-2 text-xs text-slate-200">
                    <CornerDownLeft className="size-3.5 text-emerald-300" />
                    <span>
                      <span className="block font-medium">执行时自动回车</span>
                      <span className="mt-0.5 block text-[10.5px] text-slate-500">
                        {form.appendEnter ? "发送后立即执行" : "仅插入命令，不自动执行"}
                      </span>
                    </span>
                  </span>
                  <Switch
                    data-testid="switch-snippet-append-enter"
                    checked={form.appendEnter}
                    disabled={form.actionMode === "copy"}
                    onCheckedChange={(v) => setForm((f) => ({ ...f, appendEnter: v }))}
                    aria-label="执行时自动回车"
                    className="scale-90"
                  />
                </label>
                <p className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-slate-500">
                  <span className="inline-flex items-center gap-1">
                    <kbd className="kbd">Enter</kbd>
                    发送{"/"}复制
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <kbd className="kbd">Ctrl</kbd>
                    <kbd className="kbd">Enter</kbd>
                    反向动作
                  </span>
                </p>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="snippet-category">分类</Label>
                <Input
                  id="snippet-category"
                  data-testid="input-snippet-category"
                  value={form.category}
                  onChange={(e) => setForm((f) => ({ ...f, category: e.target.value }))}
                  placeholder="通用"
                  list="snippet-category-suggestions"
                  maxLength={30}
                  autoComplete="off"
                />
                <datalist id="snippet-category-suggestions">
                  {CATEGORY_SUGGESTIONS.map((c) => (
                    <option key={c} value={c} />
                  ))}
                </datalist>
                <div className="flex flex-wrap gap-1">
                  {CATEGORY_SUGGESTIONS.slice(0, 6).map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setForm((f) => ({ ...f, category: c }))}
                      className={cn(
                        "rounded border px-1.5 py-0.5 text-[10.5px] transition-colors",
                        form.category === c
                          ? "border-cyan-400/50 bg-cyan-400/15 text-cyan-200"
                          : "border-[rgba(148,178,255,0.12)] text-slate-500 hover:text-slate-300",
                      )}
                    >
                      {c}
                    </button>
                  ))}
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="snippet-tags">标签</Label>
                <Input
                  id="snippet-tags"
                  data-testid="input-snippet-tags"
                  value={form.tags}
                  onChange={(e) => setForm((f) => ({ ...f, tags: e.target.value }))}
                  placeholder="用逗号分隔，如 disk, ops"
                  autoComplete="off"
                />
                <p className="text-[11px] text-slate-500">最多 10 个标签，每个 ≤ 20 字符。</p>
                {form.tags.trim() ? (
                  <div className="flex flex-wrap gap-1">
                    {parseTags(form.tags).map((t) => (
                      <span key={t} className="rounded bg-violet-400/12 px-1.5 py-0.5 text-[10.5px] text-violet-200">
                        #{t}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="snippet-desc">描述（可选）</Label>
              <Textarea
                id="snippet-desc"
                data-testid="input-snippet-description"
                value={form.description}
                onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                placeholder="简要说明这条命令的用途"
                rows={2}
                maxLength={300}
                className="min-h-[40px] resize-y"
              />
            </div>

            {formError ? (
              <div
                data-testid="snippet-form-error"
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
              >
                <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
                <span>{formError}</span>
              </div>
            ) : null}

            </DialogBody>

            <DialogFooter className="mt-0 shrink-0 border-t border-[rgba(148,178,255,0.1)] bg-[#070c1a]/60 px-5 py-2.5 backdrop-blur">
              <Button
                type="button"
                variant="ghost"
                onClick={() => setDialogOpen(false)}
                disabled={saving}
              >
                取消
              </Button>
              <Button data-testid="btn-save-snippet" type="submit" disabled={saving}>
                {saving ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />}
                {saving ? "保存中…" : editing ? "保存修改" : "创建命令"}
              </Button>
            </DialogFooter>
          </form>
        </DialogPanel>
      </Dialog>

      {/* ============ 删除确认对话框 ============ */}
      <Dialog
        open={Boolean(deleting)}
        onOpenChange={(open) => {
          if (!open && !deleteBusy) setDeleting(null);
        }}
      >
        <DialogContent data-testid="snippet-delete-dialog" className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-rose-200">
              <span className="flex size-8 items-center justify-center rounded-lg border border-rose-400/30 bg-rose-500/15 text-rose-300">
                <Trash2 className="size-4" />
              </span>
              删除快捷命令
            </DialogTitle>
            <DialogDescription>
              确定要删除「<span className="font-medium text-slate-200">{deleting?.name}</span>」吗？此操作无法撤销。
            </DialogDescription>
          </DialogHeader>
          {deleting ? (
            <pre className="mono scrollbar-thin max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-[rgba(148,178,255,0.10)] bg-[#050a16] px-3 py-2 text-xs text-slate-400">
              {deleting.command}
            </pre>
          ) : null}
          <DialogFooter>
            <Button
              data-testid="btn-cancel-delete-snippet"
              variant="ghost"
              onClick={() => setDeleting(null)}
              disabled={deleteBusy}
            >
              取消
            </Button>
            <Button
              data-testid="btn-confirm-delete-snippet"
              variant="destructive"
              onClick={() => void handleDelete()}
              disabled={deleteBusy}
            >
              {deleteBusy ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
              {deleteBusy ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default Snippets;
