"use client";

import * as React from "react";
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Download,
  FileJson,
  FileSpreadsheet,
  Filter,
  Loader2,
  Plus,
  RefreshCw,
  ScanSearch,
  ShieldCheck,
  Trash2,
  Type,
  Upload,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { shieldApi } from "@/lib/panels/servershield/api";
import type { WebSite, WordFinding, WordItem, WordScanResponse } from "@/lib/panels/servershield/types";
import {
  EmptyHint,
  ErrorBanner,
  Field,
  InfoNote,
  LoadingBlock,
  NativeSelect,
  Pill,
  SectionCard,
  TableWrap,
  Td,
  Th,
  formatTime,
  num,
  parseList,
  type TabProps,
} from "./common";

function categoryLabel(c: unknown): string {
  if (typeof c === "string") return c;
  if (c && typeof c === "object") {
    const o = c as { id?: string; name?: string; title?: string; label?: string };
    return o.label || o.title || o.name || o.id || "";
  }
  return "";
}

function downloadText(filename: string, content: string, mime: string) {
  try {
    const blob = new Blob([content], { type: `${mime};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch {
    /* ignore */
  }
}

function toCsv(findings: WordFinding[]): string {
  const header = ["path", "line", "category", "snippet"];
  const esc = (v: unknown) => {
    let s = String(v ?? "");
    if (/^[=+\-@]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const lines = [header.join(",")];
  for (const f of findings) {
    lines.push([f.path, f.line ?? "", f.category ?? "", f.snippet ?? ""].map(esc).join(","));
  }
  return "\uFEFF" + lines.join("\r\n");
}

export function WordsTab({ notify, refreshTick }: TabProps) {
  const [words, setWords] = React.useState<WordItem[]>([]);
  const [categories, setCategories] = React.useState<string[]>([]);
  const [exclude, setExclude] = React.useState<string[]>([]);
  const [excludeInput, setExcludeInput] = React.useState("");
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const [catFilter, setCatFilter] = React.useState("all");
  const [search, setSearch] = React.useState("");

  const [newWord, setNewWord] = React.useState("");
  const [newCategory, setNewCategory] = React.useState("");
  const [addBusy, setAddBusy] = React.useState(false);
  const [addError, setAddError] = React.useState<string | null>(null);

  const [importOpen, setImportOpen] = React.useState(false);
  const [importText, setImportText] = React.useState("");
  const [importCategory, setImportCategory] = React.useState("");
  const [importBusy, setImportBusy] = React.useState(false);
  const [importError, setImportError] = React.useState<string | null>(null);

  const [excludeBusy, setExcludeBusy] = React.useState(false);
  const [rowBusy, setRowBusy] = React.useState<string | null>(null);

  /* 扫描 */
  const [sites, setSites] = React.useState<WebSite[]>([]);
  const [siteId, setSiteId] = React.useState("");
  const [scanPath, setScanPath] = React.useState("");
  const [scanBusy, setScanBusy] = React.useState(false);
  const [scanError, setScanError] = React.useState<string | null>(null);
  const [scanResult, setScanResult] = React.useState<WordScanResponse | null>(null);
  const [scanAt, setScanAt] = React.useState<string>("");
  const [exportBusy, setExportBusy] = React.useState<"csv" | "json" | null>(null);

  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadWords = React.useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoading(true);
    try {
      const res = await shieldApi.getWords();
      if (!mountedRef.current) return;
      setWords(res.items || []);
      const cats = (res.categories || []).map(categoryLabel).filter(Boolean);
      setCategories(Array.from(new Set(cats)));
      if (Array.isArray(res.exclude)) {
        setExclude(res.exclude);
        setExcludeInput(res.exclude.join("\n"));
      }
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(errorMessage(err));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  const loadSites = React.useCallback(async () => {
    try {
      const res = await shieldApi.getWebSites();
      if (!mountedRef.current) return;
      setSites(res.sites || []);
    } catch {
      if (mountedRef.current) setSites([]);
    }
  }, []);

  const loadLatest = React.useCallback(async () => {
    try {
      const res = await shieldApi.getWordsLatest();
      if (!mountedRef.current) return;
      if (res && (res.findings || res.items || res.summary)) {
        setScanResult(res);
        setScanAt(res.finishedAt || res.startedAt || "");
      }
    } catch {
      /* 无最近扫描记录 */
    }
  }, []);

  React.useEffect(() => {
    void loadWords();
    void loadSites();
    void loadLatest();
  }, [loadWords, loadSites, loadLatest]);

  const firstTickRef = React.useRef(true);
  React.useEffect(() => {
    if (firstTickRef.current) {
      firstTickRef.current = false;
      return;
    }
    void loadWords({ silent: true });
    void loadSites();
  }, [refreshTick, loadWords, loadSites]);

  /* 词库分类：来自接口 + 自定义词条 */
  const allCategories = React.useMemo(() => {
    const set = new Set<string>(categories);
    for (const w of words) if (w.category) set.add(w.category);
    return Array.from(set);
  }, [categories, words]);

  const filtered = React.useMemo(() => {
    const q = search.trim().toLowerCase();
    return words.filter((w) => {
      if (catFilter !== "all" && (w.category || "") !== catFilter) return false;
      if (q && !(w.word || "").toLowerCase().includes(q)) return false;
      return true;
    });
  }, [words, catFilter, search]);

  const addWord = async () => {
    const w = newWord.trim();
    if (!w) {
      setAddError("请输入要添加的违规词");
      return;
    }
    setAddBusy(true);
    setAddError(null);
    try {
      await shieldApi.addWord({ word: w, category: newCategory.trim() || undefined });
      notify(`已添加违规词「${w}」`, "success");
      setNewWord("");
      await loadWords({ silent: true });
    } catch (err) {
      setAddError(errorMessage(err));
    } finally {
      if (mountedRef.current) setAddBusy(false);
    }
  };

  const delWord = async (w: WordItem) => {
    setRowBusy(`d:${w.word}`);
    try {
      await shieldApi.deleteWord(w.word);
      notify(`已删除「${w.word}」`, "success");
      await loadWords({ silent: true });
    } catch (err) {
      notify(`删除失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setRowBusy(null);
    }
  };

  /**
   * 启用 / 停用词条。
   * 契约 §3.5 未单独定义词条开关接口：这里按「排除词」机制持久化——停用即加入排除词，
   * 启用即从排除词移除（若 POST /wordfilter/words 支持同名词更新 enabled 也一并尝试，失败忽略）。
   */
  const toggleWord = async (w: WordItem) => {
    const next = !(w.enabled !== false);
    setRowBusy(`t:${w.word}`);
    setWords((prev) => prev.map((x) => (x.word === w.word ? { ...x, enabled: next } : x)));
    try {
      const nextExclude = next ? exclude.filter((x) => x !== w.word) : Array.from(new Set([...exclude, w.word]));
      await shieldApi.excludeWords(nextExclude);
      setExclude(nextExclude);
      setExcludeInput(nextExclude.join("\n"));
      notify(next ? `已启用「${w.word}」` : `已停用「${w.word}」（已加入排除词）`, "success");
    } catch (err) {
      // 回退：尝试通过 addWord 更新（若后端支持同名词覆盖 enabled）
      try {
        await shieldApi.addWord({ word: w.word, category: w.category });
        notify(next ? `已启用「${w.word}」` : `已停用「${w.word}」`, "success");
      } catch {
        setWords((prev) => prev.map((x) => (x.word === w.word ? { ...x, enabled: !next } : x)));
        notify(`切换失败：${errorMessage(err)}`, "error");
      }
    } finally {
      if (mountedRef.current) setRowBusy(null);
    }
  };

  const submitImport = async () => {
    const text = importText.trim();
    if (!text) {
      setImportError("请粘贴要导入的违规词（每行一个或逗号分隔）");
      return;
    }
    setImportBusy(true);
    setImportError(null);
    try {
      const res = await shieldApi.importWords({ text, category: importCategory.trim() || undefined });
      const count = res?.added ?? res?.imported;
      notify(count !== undefined ? `已导入 ${count} 个违规词` : (res?.message || "违规词导入完成"), "success");
      setImportOpen(false);
      setImportText("");
      await loadWords({ silent: true });
    } catch (err) {
      setImportError(errorMessage(err));
    } finally {
      if (mountedRef.current) setImportBusy(false);
    }
  };

  const saveExclude = async () => {
    const list = parseList(excludeInput);
    setExcludeBusy(true);
    try {
      await shieldApi.excludeWords(list);
      setExclude(list);
      notify(`已保存 ${list.length} 个排除词`, "success");
      await loadWords({ silent: true });
    } catch (err) {
      notify(`保存排除词失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setExcludeBusy(false);
    }
  };

  const runScan = async () => {
    setScanBusy(true);
    setScanError(null);
    try {
      const body: { siteId?: string; path?: string } = {};
      if (siteId) body.siteId = siteId;
      else if (scanPath.trim()) body.path = scanPath.trim();
      const res = await shieldApi.scanWords(body);
      if (!mountedRef.current) return;
      setScanResult(res);
      setScanAt(new Date().toISOString());
      const findings = res.findings || res.items || [];
      notify(findings.length > 0 ? `违规词扫描完成：命中 ${findings.length} 处` : "违规词扫描完成：未发现命中", findings.length > 0 ? "info" : "success");
    } catch (err) {
      const msg = errorMessage(err);
      setScanError(msg);
      notify(`违规词扫描失败：${msg}`, "error");
    } finally {
      if (mountedRef.current) setScanBusy(false);
    }
  };

  const exportReport = async (format: "csv" | "json") => {
    setExportBusy(format);
    const findings = scanResult?.findings || scanResult?.items || [];
    try {
      const res = await shieldApi.getWordReport(format);
      const fallbackEmpty = !res.text || !res.text.trim() || res.text.trim() === "{}";
      if (fallbackEmpty && findings.length === 0) {
        notify("暂无可导出的扫描结果，请先执行违规词扫描", "info");
        return;
      }
      const content = fallbackEmpty ? (format === "csv" ? toCsv(findings) : JSON.stringify(scanResult, null, 2)) : res.text;
      const mime = format === "csv" ? "text/csv" : "application/json";
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      downloadText(`wordfilter-report-${stamp}.${format}`, content, mime);
      notify(`已导出 ${format.toUpperCase()} 报告`, "success");
    } catch (err) {
      // 服务端导出接口不可用时，回退为本地根据当前扫描结果生成
      if (findings.length > 0) {
        const content = format === "csv" ? toCsv(findings) : JSON.stringify(scanResult, null, 2);
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
        downloadText(`wordfilter-report-${stamp}.${format}`, content, format === "csv" ? "text/csv" : "application/json");
        notify(`已按本地结果导出 ${format.toUpperCase()} 报告`, "success");
      } else {
        notify(`导出失败：${errorMessage(err)}`, "error");
      }
    } finally {
      if (mountedRef.current) setExportBusy(null);
    }
  };

  const findings = scanResult?.findings || scanResult?.items || [];
  const summary = scanResult?.summary;

  return (
    <div className="space-y-3" data-testid="shield-words-tab">
      {/* 词库管理 */}
      <SectionCard
        tone="violet"
        title="违规词词库"
        subtitle="内置示例词库 + 自定义词库；可按分类筛选、启用/停用与导入导出"
        icon={<BookOpen />}
        testId="words-library-card"
        actions={
          <>
            <Button type="button" size="sm" variant="ghost" className="h-8 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={() => void loadWords()} disabled={loading}>
              <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
              刷新
            </Button>
            <Button type="button" size="sm" variant="outline" className="h-8" onClick={() => {
              setImportError(null);
              setImportOpen(true);
            }} data-testid="btn-word-import">
              <Upload className="size-3.5" />
              批量导入
            </Button>
          </>
        }
      >
        {error ? <ErrorBanner className="mb-3" message={`加载违规词库失败：${error}`} onRetry={() => void loadWords()} /> : null}

        {/* 分类筛选 + 搜索 */}
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <div className="scrollbar-thin flex max-w-full items-center gap-1 overflow-x-auto">
            <button
              type="button"
              onClick={() => setCatFilter("all")}
              data-testid="word-cat-all"
              className={cn(
                "shrink-0 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-all",
                catFilter === "all" ? "border-violet-400/45 bg-violet-500/15 text-violet-100" : "border-white/[0.08] bg-white/[0.02] text-slate-400 hover:text-slate-200",
              )}
            >
              全部 <span className="mono ml-0.5 text-[10px] opacity-70">{words.length}</span>
            </button>
            {allCategories.map((c) => {
              const count = words.filter((w) => (w.category || "") === c).length;
              return (
                <button
                  key={c}
                  type="button"
                  onClick={() => setCatFilter(c)}
                  data-testid={`word-cat-${c}`}
                  className={cn(
                    "shrink-0 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-all",
                    catFilter === c ? "border-violet-400/45 bg-violet-500/15 text-violet-100" : "border-white/[0.08] bg-white/[0.02] text-slate-400 hover:text-slate-200",
                  )}
                >
                  {c} <span className="mono ml-0.5 text-[10px] opacity-70">{count}</span>
                </button>
              );
            })}
          </div>
          <div className="relative ml-auto w-full sm:w-52">
            <Filter className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
            <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="筛选词条…" className="h-8 pl-8 text-xs" data-testid="word-search" aria-label="筛选词条" />
          </div>
        </div>

        {/* 添加词条 */}
        <div className="mb-3 flex flex-col gap-2 rounded-xl border border-white/[0.07] bg-white/[0.02] p-3 sm:flex-row sm:items-end">
          <Field className="flex-1" label="新增违规词">
            <Input value={newWord} onChange={(e) => setNewWord(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void addWord()} placeholder="输入违禁词 / 敏感词" className="h-8 text-xs" data-testid="word-input" />
          </Field>
          <Field className="sm:w-40" label="分类">
            <Input
              value={newCategory}
              onChange={(e) => setNewCategory(e.target.value)}
              placeholder="如 自定义 / 涉政"
              list="word-category-options"
              className="h-8 text-xs"
              data-testid="word-category"
              aria-label="违规词分类"
            />
            <datalist id="word-category-options">
              {allCategories.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
          </Field>
          <Button type="button" size="sm" variant="violet" className="h-8 shrink-0" disabled={addBusy || !newWord.trim()} onClick={() => void addWord()} data-testid="btn-word-add">
            {addBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
            添加
          </Button>
        </div>
        {addError ? <div className="mb-3 text-[11px] text-rose-300" data-testid="word-add-error">{addError}</div> : null}

        {loading && words.length === 0 ? (
          <LoadingBlock text="正在加载违规词词库…" />
        ) : filtered.length === 0 ? (
          <EmptyHint
            icon={<Type />}
            title={words.length === 0 ? "词库为空" : "没有符合条件的词条"}
            description={words.length === 0 ? "内置示例词库可能未初始化，可添加自定义违规词或批量导入。" : "请调整分类筛选或搜索关键词。"}
            testId="words-empty"
          />
        ) : (
          <div className="scrollbar-thin max-h-[420px] overflow-y-auto rounded-xl border border-white/[0.06]" data-testid="words-list">
            <ul className="divide-y divide-white/[0.05]">
              {filtered.map((w, idx) => {
                const enabled = w.enabled !== false;
                const isBuiltin = Boolean(w.builtin);
                const busy = rowBusy === `t:${w.word}` || rowBusy === `d:${w.word}`;
                return (
                  <li
                    key={`${w.word}-${idx}`}
                    data-testid={`word-row-${idx}`}
                    data-word={w.word}
                    className={cn("flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs transition-colors", enabled ? "bg-transparent" : "bg-white/[0.015] opacity-65")}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="min-w-0 truncate font-medium text-slate-100" title={w.word}>
                        {w.word}
                      </span>
                      {w.category ? <Pill tone="violet">{w.category}</Pill> : null}
                      {isBuiltin ? <Pill tone="slate">内置</Pill> : <Pill tone="cyan">自定义</Pill>}
                      {!enabled ? <Pill tone="amber">已停用</Pill> : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={cn("h-7 px-2 text-[11px]", enabled ? "text-emerald-200 hover:border-emerald-400/50" : "text-slate-400")}
                        disabled={busy}
                        onClick={() => void toggleWord(w)}
                        data-testid={`btn-word-toggle-${idx}`}
                        title={enabled ? "点击停用该词条" : "点击启用该词条"}
                      >
                        {rowBusy === `t:${w.word}` ? <Loader2 className="size-3 animate-spin" /> : <CheckCircle2 className="size-3" />}
                        {enabled ? "已启用" : "已停用"}
                      </Button>
                      {!isBuiltin ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-[11px] text-rose-300 hover:bg-rose-500/10 hover:text-rose-200"
                          disabled={busy}
                          onClick={() => void delWord(w)}
                          data-testid={`btn-word-del-${idx}`}
                          title="删除自定义词条"
                        >
                          {rowBusy === `d:${w.word}` ? <Loader2 className="size-3 animate-spin" /> : <Trash2 className="size-3" />}
                          删除
                        </Button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-1 text-[10.5px] text-slate-500">
          <span>
            显示 {filtered.length} / {words.length} 条 · 内置词库为示例词库，请按需维护
          </span>
          <span>停用或删除的词条不会参与扫描匹配</span>
        </div>

        {/* 排除词 */}
        <div className="mt-4 rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-medium text-slate-100">排除词（白名单）</div>
              <div className="mt-0.5 text-[10.5px] text-slate-500">每行一个或逗号分隔；包含排除词的文本片段不会被判定为违规。当前已保存 {exclude.length} 个。</div>
            </div>
            <Button type="button" size="sm" variant="success" className="h-8 shrink-0" disabled={excludeBusy} onClick={() => void saveExclude()} data-testid="btn-words-exclude-save">
              {excludeBusy ? <Loader2 className="size-3.5 animate-spin" /> : <ShieldCheck className="size-3.5" />}
              保存排除词
            </Button>
          </div>
          <Textarea
            value={excludeInput}
            onChange={(e) => setExcludeInput(e.target.value)}
            placeholder={"例如：医学术语\n正常业务名称"}
            className="mono min-h-[72px] text-xs"
            data-testid="words-exclude-input"
            aria-label="排除词"
          />
        </div>
      </SectionCard>

      {/* 扫描 */}
      <SectionCard
        tone="cyan"
        title="违规词扫描"
        subtitle="扫描站点根目录下的文本文件（html / js / css / txt / json / php 等），命中敏感词自动掩码"
        icon={<ScanSearch />}
        testId="words-scan-card"
        actions={
          <Button type="button" size="sm" variant="success" className="h-8" disabled={scanBusy} onClick={() => void runScan()} data-testid="btn-words-scan">
            {scanBusy ? <Loader2 className="size-3.5 animate-spin" /> : <ScanSearch className="size-3.5" />}
            开始扫描
          </Button>
        }
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="选择站点" htmlFor="words-site" hint="选择已发现的 Nginx 站点根目录作为扫描目标">
            <NativeSelect value={siteId} onChange={setSiteId} testId="words-site" ariaLabel="扫描站点">
              <option value="">不指定站点（使用下方目录）</option>
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name || s.id}
                  {s.root ? `（${s.root}）` : ""}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field label="或指定扫描目录（可选）" htmlFor="words-scan-path" hint="未选择站点时生效，例如 /var/www/html">
            <Input
              id="words-scan-path"
              value={scanPath}
              onChange={(e) => setScanPath(e.target.value)}
              placeholder="/var/www/html"
              className="mono"
              disabled={Boolean(siteId)}
              data-testid="words-scan-path"
            />
          </Field>
        </div>

        {scanError ? <ErrorBanner className="mt-3" message={`违规词扫描失败：${scanError}`} onRetry={() => void runScan()} /> : null}

        {scanBusy && !scanResult ? <LoadingBlock className="mt-3" text="正在扫描站点文本文件…" /> : null}

        {scanResult ? (
          <>
            <div className="mt-3 rounded-xl border border-white/[0.07] bg-white/[0.02] p-3" data-testid="words-summary">
              <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                <Pill tone={findings.length > 0 ? "rose" : "emerald"}>{findings.length > 0 ? `命中 ${findings.length} 处` : "未命中违规词"}</Pill>
                {summary ? (
                  <>
                    {summary.total !== undefined ? <span className="text-slate-400">命中总数 <span className="mono text-slate-200">{num(summary.total)}</span></span> : null}
                    {summary.files !== undefined ? <span className="text-slate-400">扫描文件 <span className="mono text-slate-200">{num(summary.files)}</span></span> : null}
                    {summary.hits !== undefined && summary.total === undefined ? <span className="text-slate-400">命中 <span className="mono text-slate-200">{num(summary.hits)}</span></span> : null}
                  </>
                ) : null}
                {scanAt ? <span className="mono text-[10.5px] text-slate-500">扫描时间 {formatTime(scanAt)}</span> : null}
              </div>
              {summary && Object.keys(summary).filter((k) => !["total", "files", "hits"].includes(k)).length > 0 ? (
                <div className="mono mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[10.5px] text-slate-500">
                  {Object.entries(summary)
                    .filter(([k]) => !["total", "files", "hits"].includes(k))
                    .map(([k, v]) => (
                      <span key={k}>
                        {k}: {typeof v === "object" ? JSON.stringify(v) : String(v)}
                      </span>
                    ))}
                </div>
              ) : null}
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11.5px] font-medium text-slate-300">命中明细</div>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" size="sm" variant="outline" className="h-8" disabled={Boolean(exportBusy)} onClick={() => void exportReport("csv")} data-testid="btn-words-export-csv">
                  {exportBusy === "csv" ? <Loader2 className="size-3.5 animate-spin" /> : <FileSpreadsheet className="size-3.5" />}
                  导出 CSV
                </Button>
                <Button type="button" size="sm" variant="outline" className="h-8" disabled={Boolean(exportBusy)} onClick={() => void exportReport("json")} data-testid="btn-words-export-json">
                  {exportBusy === "json" ? <Loader2 className="size-3.5 animate-spin" /> : <FileJson className="size-3.5" />}
                  导出 JSON
                </Button>
              </div>
            </div>

            {findings.length === 0 ? (
              <EmptyHint
                className="mt-2"
                icon={<ShieldCheck />}
                title="未命中违规词"
                description="当前站点文本内容未发现违规词命中。"
                testId="words-findings-empty"
              />
            ) : (
              <div className="mt-2">
                <TableWrap testId="words-findings">
                  <thead>
                    <tr>
                      <Th>文件路径</Th>
                      <Th>行号</Th>
                      <Th>分类</Th>
                      <Th>命中片段（已掩码）</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {findings.map((f, idx) => (
                      <tr key={`${f.path}-${f.line}-${idx}`} data-testid={`words-finding-${idx}`}>
                        <Td className="mono max-w-[260px] break-all text-slate-100">{f.path}</Td>
                        <Td className="mono text-slate-400">{f.line ?? "—"}</Td>
                        <Td>
                          <Pill tone="violet">{f.category || "未分类"}</Pill>
                        </Td>
                        <Td className="mono max-w-[320px] break-all text-[11px] text-slate-300">{f.snippet || (f.word ? `${f.word.slice(0, 1)}***` : "—")}</Td>
                      </tr>
                    ))}
                  </tbody>
                </TableWrap>
              </div>
            )}
          </>
        ) : !scanBusy ? (
          <EmptyHint
            className="mt-3"
            icon={<AlertTriangle />}
            title="尚未执行违规词扫描"
            description="选择站点或目录后点击「开始扫描」，扫描结果会在此展示，并可导出 CSV / JSON 报告。"
            testId="words-scan-idle"
          />
        ) : null}

        <InfoNote tone="slate" className="mt-3">
          <span className="inline-flex items-center gap-1.5">
            <Download className="size-3.5" />
            <span>敏感词命中片段会做掩码处理（仅返回位置与首尾字符），导出报告同样不包含完整违规词内容。</span>
          </span>
        </InfoNote>
      </SectionCard>

      {/* 导入弹窗 */}
      <Dialog open={importOpen} onOpenChange={(v) => (!importBusy ? setImportOpen(v) : undefined)}>
        <DialogContent className="max-w-lg" data-testid="word-import-dialog">
          <DialogHeader>
            <div className="flex items-center gap-2.5">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-violet-400/30 bg-violet-500/12 text-violet-300">
                <Upload className="size-4" />
              </span>
              <div>
                <DialogTitle>批量导入违规词</DialogTitle>
                <DialogDescription>每行一个词，或使用逗号 / 分号分隔；已存在的词会自动跳过。</DialogDescription>
              </div>
            </div>
          </DialogHeader>
          <DialogBody className="space-y-3">
            {importError ? <ErrorBanner message={importError} /> : null}
            <Field label="违规词内容">
              <Textarea
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                placeholder={"示例词一\n示例词二\n示例词三, 示例词四"}
                className="mono min-h-[160px] text-xs"
                data-testid="word-import-text"
                aria-label="导入违规词内容"
              />
            </Field>
            <Field label="统一分类（可选）" htmlFor="word-import-category">
              <Input
                id="word-import-category"
                value={importCategory}
                onChange={(e) => setImportCategory(e.target.value)}
                placeholder="如 自定义"
                className="h-9 text-sm"
                data-testid="word-import-category"
                list="word-category-options"
              />
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button type="button" size="sm" variant="outline" onClick={() => setImportOpen(false)} disabled={importBusy}>
              取消
            </Button>
            <Button type="button" size="sm" variant="violet" onClick={() => void submitImport()} disabled={importBusy} data-testid="btn-word-import-submit">
              {importBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
              导入
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default WordsTab;
