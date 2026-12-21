"use client";

import * as React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Database,
  Eraser,
  History,
  Loader2,
  Play,
  ShieldAlert,
  ShieldCheck,
  TerminalSquare,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  type ConnCtx,
  type DatabaseInfo,
  type DatabasesResponse,
  type NotifyType,
  type QueryResult,
  ctxQuery,
  dbRequest,
  engineLabel,
  errDetails,
  errMsg,
  formatTime,
  looksLikeQuerySQL,
  selectClass,
} from "./types";

interface HistoryItem {
  sql: string;
  database: string;
  ok: boolean;
  ts: number;
  durationMs?: number;
}

const MAX_HISTORY = 20;

export function QueryTab({
  ctx,
  active,
  onNotify,
  favoriteDb,
}: {
  ctx: ConnCtx;
  active: boolean;
  onNotify: (msg: string, type?: NotifyType) => void;
  favoriteDb?: string;
}) {
  const [databases, setDatabases] = React.useState<DatabaseInfo[]>([]);
  const [databasesLoading, setDatabasesLoading] = React.useState(false);
  const [database, setDatabase] = React.useState(favoriteDb || "");
  const [sql, setSql] = React.useState("SELECT 1 AS ok;");
  const [readonly, setReadonly] = React.useState(true);
  const [running, setRunning] = React.useState(false);
  const [result, setResult] = React.useState<QueryResult | null>(null);
  const [error, setError] = React.useState<{ message: string; details: string } | null>(null);
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const [history, setHistory] = React.useState<HistoryItem[]>([]);
  const seqRef = React.useRef(0);
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadDatabases = React.useCallback(async () => {
    setDatabasesLoading(true);
    try {
      const res = await dbRequest<DatabasesResponse>("GET", `/databases${ctxQuery(ctx)}`);
      if (!mountedRef.current) return;
      const list = res.databases || [];
      setDatabases(list);
      setDatabase((prev) => {
        if (prev && list.some((d) => d.name === prev)) return prev;
        if (favoriteDb && list.some((d) => d.name === favoriteDb)) return favoriteDb;
        const nonSys = list.find((d) => !d.isSystem);
        return (nonSys || list[0])?.name || "";
      });
    } catch (err) {
      if (!mountedRef.current) return;
      onNotify(`加载数据库列表失败：${errMsg(err)}`, "error");
    } finally {
      if (mountedRef.current) setDatabasesLoading(false);
    }
  }, [ctx.hostId, ctx.engine, ctx.sid, favoriteDb, onNotify]);

  React.useEffect(() => {
    if (active) void loadDatabases();
  }, [active, loadDatabases]);

  // 切换连接时重置结果与历史
  React.useEffect(() => {
    setResult(null);
    setError(null);
    setHistory([]);
    setConfirmOpen(false);
  }, [ctx.hostId, ctx.engine, ctx.sid]);

  const execute = React.useCallback(
    async (readonlyFlag: boolean) => {
      const stmt = sql.trim();
      if (!stmt) {
        setError({ message: "请输入要执行的 SQL 语句", details: "" });
        setResult(null);
        return;
      }
      if (!database) {
        setError({ message: "请先选择要查询的数据库", details: "" });
        setResult(null);
        return;
      }
      const seq = ++seqRef.current;
      setRunning(true);
      setError(null);
      setResult(null);
      const started = performance.now();
      try {
        const res = await dbRequest<QueryResult>("POST", "/query", {
          hostId: ctx.hostId,
          engine: ctx.engine,
          sid: ctx.sid,
          database,
          sql: stmt,
          readonly: readonlyFlag,
        });
        if (seq !== seqRef.current || !mountedRef.current) return;
        setResult(res);
        setHistory((h) => [{ sql: stmt, database, ok: true, ts: Date.now(), durationMs: res.durationMs }, ...h].slice(0, MAX_HISTORY));
      } catch (err) {
        if (seq !== seqRef.current || !mountedRef.current) return;
        setError({ message: errMsg(err), details: errDetails(err) });
        setHistory((h) => [{ sql: stmt, database, ok: false, ts: Date.now(), durationMs: Math.round(performance.now() - started) }, ...h].slice(0, MAX_HISTORY));
      } finally {
        if (seq === seqRef.current && mountedRef.current) setRunning(false);
      }
    },
    [sql, database, ctx.hostId, ctx.engine, ctx.sid],
  );

  const handleRun = React.useCallback(() => {
    if (running) return;
    const stmt = sql.trim();
    if (!stmt) {
      setError({ message: "请输入要执行的 SQL 语句", details: "" });
      setResult(null);
      return;
    }
    if (!readonly && !looksLikeQuerySQL(stmt)) {
      setConfirmOpen(true);
      return;
    }
    void execute(readonly);
  }, [running, sql, readonly, execute]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      handleRun();
    }
  };

  const historyClick = (h: HistoryItem) => {
    setSql(h.sql);
    if (h.database && databases.some((d) => d.name === h.database)) setDatabase(h.database);
  };

  return (
    <div className="space-y-4" data-testid="db-query-panel">
      <div className="glass-subtle rounded-2xl p-3 sm:p-4">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-1.5 text-xs text-slate-400">
            <Database className="size-3.5 text-cyan-300" />
            <span>数据库</span>
          </div>
          <select
            className={cn(selectClass, "h-8 w-[200px] text-xs")}
            value={database}
            onChange={(e) => setDatabase(e.target.value)}
            disabled={databasesLoading || running}
            data-testid="select-db-query-database"
            aria-label="选择查询数据库"
          >
            {databases.length === 0 ? <option value="">{databasesLoading ? "加载中…" : "无可用数据库"}</option> : null}
            {databases.map((d) => (
              <option key={d.name} value={d.name}>
                {d.name}
                {d.isSystem ? "（系统库）" : ""}
              </option>
            ))}
          </select>
          <div className="ml-auto flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <Switch
                id="db-readonly-switch"
                checked={readonly}
                onCheckedChange={setReadonly}
                disabled={running}
                data-testid="switch-db-readonly"
                aria-label="只读模式"
              />
              <Label htmlFor="db-readonly-switch" className="flex cursor-pointer items-center gap-1.5 text-xs">
                {readonly ? <ShieldCheck className="size-3.5 text-emerald-300" /> : <ShieldAlert className="size-3.5 text-amber-300" />}
                <span className={readonly ? "text-emerald-200" : "text-amber-200"}>{readonly ? "只读模式" : "读写模式"}</span>
              </Label>
            </div>
            <Button
              type="button"
              size="sm"
              variant={readonly ? "default" : "violet"}
              onClick={handleRun}
              disabled={running || !database}
              data-testid="btn-db-query-run"
              title="执行 SQL（Ctrl+Enter）"
            >
              {running ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
              {running ? "执行中…" : "执行"}
              <kbd className="mono ml-1 hidden rounded border border-black/20 bg-black/10 px-1 text-[10px] sm:inline">Ctrl+↵</kbd>
            </Button>
          </div>
        </div>

        <div className="relative mt-3">
          <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-between px-3 py-1.5 text-[10px] text-slate-500">
            <span className="inline-flex items-center gap-1.5">
              <TerminalSquare className="size-3" />
              SQL 控制台 · {engineLabel(ctx.engine)}
              {ctx.session ? " · 自定义连接" : " · 本机连接"}
            </span>
            <span className="mono hidden sm:inline">{database || "未选择数据库"}</span>
          </div>
          <textarea
            value={sql}
            onChange={(e) => setSql(e.target.value)}
            onKeyDown={onKeyDown}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            placeholder={readonly ? "输入只读查询，例如 SELECT * FROM items LIMIT 20;" : "输入 SQL 语句（写操作执行前会二次确认）…"}
            className={cn(
              "mono scrollbar-thin block min-h-[150px] w-full resize-y rounded-xl border bg-[#050a16]/85 px-3 pb-3 pt-8 text-[12.5px] leading-relaxed text-cyan-50/95 shadow-inner outline-none transition-all placeholder:text-slate-600",
              readonly
                ? "border-emerald-400/20 focus:border-emerald-400/55 focus:ring-[3px] focus:ring-emerald-400/10"
                : "border-amber-400/30 focus:border-amber-400/60 focus:ring-[3px] focus:ring-amber-400/10",
            )}
            data-testid="input-db-query-sql"
            aria-label="SQL 语句"
          />
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-slate-500">
            <span>
              {readonly ? "只读模式：仅允许 SELECT / WITH / SHOW / EXPLAIN 等查询语句，写操作将被拒绝。" : "读写模式：可执行 DDL/DML，危险语句执行前需确认；COPY PROGRAM、元命令等始终被禁止。"}
            </span>
            <span className="mono">{sql.length} 字符</span>
          </div>
        </div>
      </div>

      {/* 错误面板 */}
      {error ? (
        <div data-testid="db-query-error" className="rounded-2xl border border-rose-400/35 bg-rose-500/[0.08] px-4 py-3.5 text-xs text-rose-100">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-rose-300" />
            <div className="min-w-0 flex-1">
              <div className="break-words font-medium" data-testid="db-query-error-message">{error.message}</div>
              {error.details ? (
                <details className="mt-2" open data-testid="db-query-error-details">
                  <summary className="cursor-pointer select-none text-[11px] text-rose-200/70 hover:text-rose-100">引擎错误详情</summary>
                  <pre className="mono mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-black/30 p-2.5 text-[11px] leading-relaxed text-rose-200/85">
                    {error.details}
                  </pre>
                </details>
              ) : null}
            </div>
            <button type="button" onClick={() => setError(null)} className="rounded p-0.5 text-rose-300/70 hover:bg-white/10 hover:text-rose-100" aria-label="关闭错误提示">
              <X className="size-3.5" />
            </button>
          </div>
        </div>
      ) : null}

      {/* 结果区 */}
      {result ? (
        <div className="glass-subtle overflow-hidden rounded-2xl" data-testid="db-query-result">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="inline-flex items-center gap-1.5 font-medium text-emerald-200">
                <CheckCircle2 className="size-3.5 text-emerald-300" />
                执行成功
              </span>
              <span className="rounded-md border border-white/10 bg-white/[0.03] px-1.5 py-0.5 text-[11px] text-slate-300" data-testid="db-query-message">
                {result.columns.length > 0
                  ? `返回 ${result.rowCount} 行${result.truncated ? "（已截断）" : ""}`
                  : result.affectedRows !== undefined
                    ? `影响 ${result.affectedRows} 行${result.message ? ` · ${result.message}` : ""}`
                    : result.message || "语句已执行"}
              </span>
            </div>
            <div className="flex items-center gap-3 text-[11px] text-slate-400">
              <span className="inline-flex items-center gap-1">
                <Clock className="size-3" />
                <span className="mono" data-testid="db-query-duration">{result.durationMs} ms</span>
              </span>
              <span className={cn("rounded-md px-1.5 py-0.5 text-[10px]", result.readonly ? "bg-emerald-400/10 text-emerald-300" : "bg-amber-400/10 text-amber-300")}>
                {result.readonly ? "只读" : "读写"}
              </span>
            </div>
          </div>
          {result.truncated ? (
            <div className="border-b border-amber-400/20 bg-amber-400/[0.07] px-4 py-2 text-[11px] text-amber-200" data-testid="db-query-truncated">
              结果行数超过 maxRows 限制，仅显示前 {result.rowCount} 行。请使用 LIMIT 或缩小查询范围。
            </div>
          ) : null}
          {result.columns.length > 0 ? (
            <div className="scrollbar-thin max-h-[420px] overflow-auto">
              <table className="w-full min-w-max border-collapse text-left text-xs" data-testid="db-query-result-grid">
                <thead className="sticky top-0 z-10 bg-[#0b1224]/95 backdrop-blur">
                  <tr className="border-b border-white/[0.08] text-[11px] text-slate-400">
                    <th className="w-10 border-r border-white/[0.05] px-2 py-2 text-center font-medium text-slate-600">#</th>
                    {result.columns.map((c, i) => (
                      <th key={`${c}-${i}`} className="mono whitespace-nowrap border-r border-white/[0.05] px-3 py-2 font-medium text-cyan-200/90 last:border-r-0" data-testid={`db-query-col-${c}`}>
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.04]">
                  {result.rows.length === 0 ? (
                    <tr>
                      <td colSpan={result.columns.length + 1} className="px-4 py-8 text-center text-slate-500" data-testid="db-query-empty">
                        查询成功，无返回行
                      </td>
                    </tr>
                  ) : (
                    result.rows.map((row, ri) => (
                      <tr key={ri} className="transition-colors hover:bg-cyan-400/[0.04]" data-testid={`db-query-row-${ri}`}>
                        <td className="mono border-r border-white/[0.05] px-2 py-2 text-center text-[10px] text-slate-600">{ri + 1}</td>
                        {result.columns.map((c, ci) => {
                          const v = row[ci];
                          return (
                            <td key={`${c}-${ci}`} className="max-w-[360px] border-r border-white/[0.05] px-3 py-2 last:border-r-0">
                              {v === null || v === undefined ? (
                                <span className="mono select-none text-[11px] italic text-slate-500" data-testid="db-query-cell-null">NULL</span>
                              ) : (
                                <span className="mono block truncate text-[12px] text-slate-200" title={v}>{v}</span>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="px-4 py-5 text-xs text-slate-300" data-testid="db-query-write-result">
              <span className="mono text-emerald-200">{result.message || "OK"}</span>
              {result.affectedRows !== undefined ? (
                <span className="ml-2 text-slate-400">影响行数：<span className="mono text-slate-100">{result.affectedRows}</span></span>
              ) : null}
              <div className="mt-1 text-[11px] text-slate-500">该语句不返回结果集。</div>
            </div>
          )}
        </div>
      ) : null}

      {/* 查询历史 */}
      <div className="glass-subtle overflow-hidden rounded-2xl" data-testid="db-query-history">
        <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-2 text-xs">
          <span className="inline-flex items-center gap-1.5 font-medium text-slate-200">
            <History className="size-3.5 text-violet-300" />
            本会话历史
            <span className="mono rounded-full bg-white/[0.07] px-1.5 py-px text-[10px] text-slate-300">{history.length}</span>
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-[11px]"
            disabled={history.length === 0}
            onClick={() => setHistory([])}
            data-testid="btn-db-query-history-clear"
          >
            <Eraser className="size-3" />
            清空
          </Button>
        </div>
        {history.length === 0 ? (
          <div className="px-4 py-5 text-center text-[11px] text-slate-500" data-testid="db-query-history-empty">
            暂无查询历史；执行 SQL 后将保留最近 {MAX_HISTORY} 条（仅当前会话）。
          </div>
        ) : (
          <div className="divide-y divide-white/[0.04]">
            {history.map((h, i) => (
              <button
                key={`${h.ts}-${i}`}
                type="button"
                onClick={() => historyClick(h)}
                data-testid={`db-query-history-item-${i}`}
                className="flex w-full items-center gap-2.5 px-4 py-2 text-left transition-colors hover:bg-white/[0.04]"
                title="点击回填到编辑器"
              >
                <span className={cn("size-1.5 shrink-0 rounded-full", h.ok ? "bg-emerald-400" : "bg-rose-400")} />
                <span className="mono min-w-0 flex-1 truncate text-[11.5px] text-slate-300">{h.sql.replace(/\s+/g, " ")}</span>
                <span className="mono hidden shrink-0 rounded bg-white/[0.05] px-1.5 py-0.5 text-[10px] text-slate-400 sm:inline">{h.database}</span>
                <span className="mono hidden shrink-0 text-[10px] text-slate-500 md:inline">{h.durationMs !== undefined ? `${h.durationMs}ms` : ""}</span>
                <span className="mono shrink-0 text-[10px] text-slate-600">{formatTime(h.ts).slice(11)}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* 写操作确认框 */}
      <Dialog open={confirmOpen} onOpenChange={(o) => !running && setConfirmOpen(o)}>
        <DialogContent className="max-w-lg" data-testid="db-write-confirm-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base text-amber-100">
              <span className="flex size-8 items-center justify-center rounded-lg border border-amber-400/30 bg-amber-500/10 text-amber-300">
                <ShieldAlert className="size-4" />
              </span>
              确认执行写操作
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3 text-sm text-slate-300">
            <p className="text-xs leading-relaxed text-slate-400">
              当前为<span className="mx-1 font-medium text-amber-200">读写模式</span>，即将在数据库{" "}
              <span className="mono text-cyan-200">{database}</span>（{engineLabel(ctx.engine)}）执行以下会修改数据的 SQL：
            </p>
            <pre className="mono max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-amber-400/20 bg-[#050a16]/85 p-3 text-[12px] leading-relaxed text-amber-50/95" data-testid="db-write-confirm-sql">
              {sql.trim()}
            </pre>
            <div className="rounded-lg border border-amber-400/25 bg-amber-400/[0.07] px-3 py-2 text-[11px] text-amber-200/90">
              写操作可能修改或删除数据，建议先备份数据库。执行后将记录审计日志。
            </div>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setConfirmOpen(false)} disabled={running} data-testid="btn-db-write-cancel">
              取消
            </Button>
            <Button
              type="button"
              variant="violet"
              disabled={running}
              onClick={() => {
                setConfirmOpen(false);
                void execute(false);
              }}
              data-testid="btn-db-write-confirm"
            >
              {running ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
              确认执行
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
