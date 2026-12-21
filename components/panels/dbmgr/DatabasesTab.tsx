"use client";

import * as React from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Columns3,
  Database,
  Eye,
  FileText,
  KeyRound,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  type ColumnInfo,
  type ColumnType,
  type ConnCtx,
  type DatabaseInfo,
  type DatabasesResponse,
  type NotifyType,
  type TableDataResponse,
  type TableInfo,
  type TableSchemaResponse,
  type TablesResponse,
  DbApiError,
  ctxQuery,
  dbRequest,
  engineLabel,
  errDetails,
  errMsg,
  formatBytes,
  isSystemDatabase,
} from "./types";

type ViewState =
  | { kind: "list" }
  | { kind: "tables"; db: string }
  | { kind: "detail"; db: string; table: TableInfo; tab: "schema" | "data" };

const TYPE_BADGE: Record<string, { label: string; cls: string }> = {
  table: { label: "TABLE", cls: "border-cyan-400/30 bg-cyan-400/10 text-cyan-200" },
  view: { label: "VIEW", cls: "border-violet-400/30 bg-violet-400/10 text-violet-200" },
  materialized_view: { label: "MATVIEW", cls: "border-fuchsia-400/30 bg-fuchsia-400/10 text-fuchsia-200" },
  sequence: { label: "SEQ", cls: "border-amber-400/30 bg-amber-400/10 text-amber-200" },
  foreign_table: { label: "FOREIGN", cls: "border-sky-400/30 bg-sky-400/10 text-sky-200" },
};

function ErrorPanel({ message, details, testId }: { message: string; details?: string; testId?: string }) {
  return (
    <div
      data-testid={testId || "db-error-panel"}
      className="flex items-start gap-2.5 rounded-xl border border-rose-400/30 bg-rose-500/[0.08] px-3.5 py-3 text-xs text-rose-100"
    >
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-rose-300" />
      <div className="min-w-0 flex-1">
        <div className="break-words font-medium">{message}</div>
        {details ? (
          <details className="mt-1.5">
            <summary className="cursor-pointer select-none text-[11px] text-rose-200/70 hover:text-rose-100">查看引擎原始输出</summary>
            <pre className="mono mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-black/30 p-2 text-[11px] text-rose-200/80">
              {details}
            </pre>
          </details>
        ) : null}
      </div>
    </div>
  );
}

/* ------------------------------ 数据库列表视图 ------------------------------ */

export function DatabasesTab({
  ctx,
  refreshTick,
  onNotify,
  favoriteDb,
}: {
  ctx: ConnCtx;
  refreshTick: number;
  onNotify: (msg: string, type?: NotifyType) => void;
  favoriteDb?: string;
}) {
  const [databases, setDatabases] = React.useState<DatabaseInfo[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [errorDetails, setErrorDetails] = React.useState("");
  const [view, setView] = React.useState<ViewState>({ kind: "list" });
  const [localTick, setLocalTick] = React.useState(0);
  const aliveRef = React.useRef(true);
  React.useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // 切换连接上下文时回到列表视图
  React.useEffect(() => {
    setView({ kind: "list" });
    setDatabases([]);
  }, [ctx.hostId, ctx.engine, ctx.sid]);

  const loadDatabases = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    setErrorDetails("");
    try {
      const res = await dbRequest<DatabasesResponse>("GET", `/databases${ctxQuery(ctx)}`);
      if (!aliveRef.current) return;
      setDatabases(res.databases || []);
    } catch (err) {
      if (!aliveRef.current) return;
      setError(errMsg(err));
      setErrorDetails(errDetails(err));
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, [ctx.hostId, ctx.engine, ctx.sid]);

  React.useEffect(() => {
    void loadDatabases();
  }, [loadDatabases, refreshTick, localTick]);

  /* ------------------------------ 新建 / 删除对话框 ------------------------------ */
  const [createOpen, setCreateOpen] = React.useState(false);
  const [createName, setCreateName] = React.useState("");
  const [createEncoding, setCreateEncoding] = React.useState(ctx.engine === "postgresql" ? "UTF8" : "utf8mb4");
  const [createOwner, setCreateOwner] = React.useState("");
  const [createCollate, setCreateCollate] = React.useState("");
  const [createError, setCreateError] = React.useState("");
  const [creating, setCreating] = React.useState(false);

  React.useEffect(() => {
    setCreateEncoding(ctx.engine === "postgresql" ? "UTF8" : "utf8mb4");
  }, [ctx.engine]);

  const openCreate = () => {
    setCreateName("");
    setCreateOwner("");
    setCreateCollate("");
    setCreateError("");
    setCreateOpen(true);
  };

  const submitCreate = async () => {
    if (creating) return;
    const name = createName.trim();
    if (!name) {
      setCreateError("请输入数据库名称");
      return;
    }
    setCreating(true);
    setCreateError("");
    try {
      await dbRequest("POST", "/databases/create", {
        hostId: ctx.hostId,
        engine: ctx.engine,
        sid: ctx.sid,
        name,
        encoding: createEncoding.trim() || undefined,
        owner: ctx.engine === "postgresql" ? createOwner.trim() || undefined : undefined,
        collate: createCollate.trim() || undefined,
      });
      setCreateOpen(false);
      onNotify(`数据库「${name}」创建成功`, "success");
      setLocalTick((t) => t + 1);
    } catch (err) {
      setCreateError(errMsg(err));
    } finally {
      setCreating(false);
    }
  };

  const [dropTarget, setDropTarget] = React.useState<DatabaseInfo | null>(null);
  const [dropError, setDropError] = React.useState("");
  const [dropping, setDropping] = React.useState(false);

  const confirmDrop = async () => {
    if (!dropTarget || dropping) return;
    setDropping(true);
    setDropError("");
    try {
      await dbRequest("POST", "/databases/drop", {
        hostId: ctx.hostId,
        engine: ctx.engine,
        sid: ctx.sid,
        name: dropTarget.name,
        confirm: true,
      });
      onNotify(`数据库「${dropTarget.name}」已删除`, "success");
      setDropTarget(null);
      setLocalTick((t) => t + 1);
    } catch (err) {
      setDropError(errMsg(err));
    } finally {
      setDropping(false);
    }
  };

  /* ------------------------------ 渲染 ------------------------------ */

  if (loading && databases.length === 0 && view.kind === "list") {
    return (
      <div className="glass-subtle flex min-h-[240px] items-center justify-center gap-2 rounded-2xl text-sm text-slate-400" data-testid="db-databases-loading">
        <Loader2 className="size-4 animate-spin text-cyan-300" />
        正在读取数据库列表…
      </div>
    );
  }
  if (error && view.kind === "list") {
    return (
      <div className="space-y-3">
        <ErrorPanel message={`加载数据库列表失败：${error}`} details={errorDetails} testId="db-databases-error" />
        <Button type="button" size="sm" variant="secondary" onClick={() => void loadDatabases()} data-testid="btn-db-databases-retry">
          <RefreshCw className="size-3.5" />
          重试
        </Button>
      </div>
    );
  }

  if (view.kind === "tables") {
    return (
      <TablesView
        ctx={ctx}
        database={view.db}
        onBack={() => setView({ kind: "list" })}
        onOpenTable={(table, tab) => setView({ kind: "detail", db: view.db, table, tab })}
        onNotify={onNotify}
        refreshTick={refreshTick + localTick}
      />
    );
  }

  if (view.kind === "detail") {
    return (
      <TableDetailView
        ctx={ctx}
        database={view.db}
        table={view.table}
        initialTab={view.tab}
        onBack={() => setView({ kind: "tables", db: view.db })}
        onBackToDatabases={() => setView({ kind: "list" })}
        onNotify={onNotify}
      />
    );
  }

  const engine = ctx.engine;
  const hasDatabases = databases.length > 0;
  const preferredFirst = favoriteDb ? databases.find((d) => d.name === favoriteDb) : undefined;

  return (
    <div className="space-y-4" data-testid="db-databases-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-cyan-400/25 bg-cyan-400/[0.07] px-2.5 py-1 text-[11px] text-cyan-200">
            <Database className="size-3.5" />
            {engineLabel(engine)}
          </span>
          <span>
            共 <span className="mono font-semibold text-slate-200">{databases.length}</span> 个数据库
          </span>
          {preferredFirst ? (
            <button
              type="button"
              className="rounded-full border border-white/10 px-2 py-0.5 text-[11px] text-slate-400 transition-colors hover:border-cyan-400/40 hover:text-cyan-200"
              onClick={() => setView({ kind: "tables", db: preferredFirst.name })}
              data-testid="db-open-favorite-db"
            >
              打开 {preferredFirst.name}
            </button>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" variant="secondary" onClick={() => setLocalTick((t) => t + 1)} disabled={loading} data-testid="btn-db-databases-refresh">
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            刷新
          </Button>
          <Button type="button" size="sm" onClick={openCreate} data-testid="btn-db-create-database">
            <Plus className="size-3.5" />
            新建数据库
          </Button>
        </div>
      </div>

      {!hasDatabases ? (
        <div className="glass-subtle flex min-h-[220px] flex-col items-center justify-center gap-2 rounded-2xl text-center" data-testid="db-databases-empty">
          <Database className="size-9 text-slate-600" />
          <div className="text-sm font-medium text-slate-200">还没有数据库</div>
          <div className="max-w-sm text-xs text-slate-500">点击「新建数据库」创建第一个 {engineLabel(engine)} 数据库。</div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3" data-testid="db-database-grid">
          {databases.map((db) => {
            const sys = db.isSystem || isSystemDatabase(engine, db.name);
            return (
              <div
                key={db.name}
                data-testid={`db-database-card-${db.name}`}
                data-system={sys ? "true" : "false"}
                className={cn(
                  "group relative flex flex-col gap-3 overflow-hidden rounded-2xl border bg-[#0a1122]/80 p-4 transition-all",
                  sys ? "border-white/[0.07]" : "border-white/[0.09] hover:border-cyan-400/35 hover:shadow-[0_0_28px_-14px_rgba(34,211,238,0.7)]",
                )}
              >
                <div className="pointer-events-none absolute inset-x-6 top-0 h-px bg-gradient-to-r from-transparent via-cyan-400/40 to-transparent opacity-0 transition-opacity group-hover:opacity-100" />
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setView({ kind: "tables", db: db.name })}
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                    data-testid={`btn-db-open-db-${db.name}`}
                    title={`打开数据库 ${db.name}`}
                  >
                    <span
                      className={cn(
                        "flex size-9 shrink-0 items-center justify-center rounded-xl border",
                        sys ? "border-white/10 bg-white/[0.04] text-slate-400" : "border-cyan-400/25 bg-cyan-400/10 text-cyan-300",
                      )}
                    >
                      <Database className="size-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="mono block truncate text-sm font-semibold text-slate-50">{db.name}</span>
                      <span className="block truncate text-[11px] text-slate-500">
                        {db.owner ? `所有者 ${db.owner}` : engine === "mysql" ? "MySQL / MariaDB" : "PostgreSQL"}
                        {db.encoding ? ` · ${db.encoding}` : ""}
                      </span>
                    </span>
                  </button>
                  {sys ? (
                    <Badge variant="secondary" className="shrink-0 border-amber-400/25 bg-amber-400/[0.08] text-amber-200" data-testid={`db-system-badge-${db.name}`}>
                      系统库
                    </Badge>
                  ) : null}
                </div>
                <div className="grid grid-cols-3 gap-2 text-[11px]">
                  <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-2 py-1.5">
                    <div className="text-slate-500">大小</div>
                    <div className="mono mt-0.5 truncate text-slate-200" title={`${db.sizeBytes} 字节`}>{db.sizeHuman || formatBytes(db.sizeBytes)}</div>
                  </div>
                  <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-2 py-1.5">
                    <div className="text-slate-500">表数量</div>
                    <div className="mono mt-0.5 text-slate-200">{typeof db.tables === "number" ? db.tables : "—"}</div>
                  </div>
                  <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-2 py-1.5">
                    <div className="text-slate-500">排序规则</div>
                    <div className="mono mt-0.5 truncate text-slate-200" title={db.collation || db.encoding || ""}>{db.collation || db.encoding || "—"}</div>
                  </div>
                </div>
                {db.description ? <div className="truncate text-[11px] text-slate-500" title={db.description}>{db.description}</div> : null}
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-7 gap-1.5 px-2.5 text-[11px]"
                    onClick={() => setView({ kind: "tables", db: db.name })}
                    data-testid={`btn-db-enter-db-${db.name}`}
                  >
                    <Table2 className="size-3.5" />
                    打开
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 gap-1.5 px-2 text-[11px] text-rose-300/80 hover:bg-rose-500/10 hover:text-rose-200"
                    disabled={sys}
                    title={sys ? "系统数据库禁止删除" : `删除数据库 ${db.name}`}
                    onClick={() => {
                      setDropError("");
                      setDropTarget(db);
                    }}
                    data-testid={`btn-db-db-drop-${db.name}`}
                  >
                    <Trash2 className="size-3.5" />
                    删除
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 新建数据库对话框 */}
      <Dialog open={createOpen} onOpenChange={(o) => !creating && setCreateOpen(o)}>
        <DialogContent className="max-w-md" data-testid="db-create-db-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <span className="flex size-8 items-center justify-center rounded-lg border border-cyan-400/25 bg-cyan-400/10 text-cyan-300">
                <Plus className="size-4" />
              </span>
              新建数据库
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3.5">
            <div className="space-y-1.5">
              <Label htmlFor="db-create-name">数据库名称 *</Label>
              <Input
                id="db-create-name"
                data-testid="input-db-name"
                value={createName}
                onChange={(e) => setCreateName(e.target.value)}
                placeholder={engine === "postgresql" ? "例如 nebula_app（小写字母、数字、下划线）" : "例如 nebula_app（字母、数字、下划线、$、-）"}
                className="mono"
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === "Enter") void submitCreate();
                }}
              />
              <div className="text-[11px] text-slate-500">
                {engine === "postgresql" ? "PostgreSQL：以小写字母或下划线开头，最长 63 个字符。" : "MySQL / MariaDB：最长 64 个字符。"}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="db-create-encoding">字符编码</Label>
                <Input
                  id="db-create-encoding"
                  data-testid="input-db-encoding"
                  value={createEncoding}
                  onChange={(e) => setCreateEncoding(e.target.value)}
                  placeholder={engine === "postgresql" ? "UTF8" : "utf8mb4"}
                  className="mono"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="db-create-collate">排序规则（可选）</Label>
                <Input
                  id="db-create-collate"
                  data-testid="input-db-collate"
                  value={createCollate}
                  onChange={(e) => setCreateCollate(e.target.value)}
                  placeholder={engine === "postgresql" ? "默认" : "utf8mb4_unicode_ci"}
                  className="mono"
                />
              </div>
            </div>
            {engine === "postgresql" ? (
              <div className="space-y-1.5">
                <Label htmlFor="db-create-owner">所有者（可选）</Label>
                <Input
                  id="db-create-owner"
                  data-testid="input-db-owner"
                  value={createOwner}
                  onChange={(e) => setCreateOwner(e.target.value)}
                  placeholder="默认 postgres"
                  className="mono"
                />
              </div>
            ) : null}
            {createError ? (
              <div data-testid="db-create-db-error" className="flex items-start gap-2 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span className="break-words">{createError}</span>
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)} disabled={creating} data-testid="btn-db-create-cancel">
              取消
            </Button>
            <Button type="button" onClick={() => void submitCreate()} disabled={creating} data-testid="btn-db-create-submit">
              {creating ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
              创建数据库
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除数据库确认框 */}
      <Dialog open={Boolean(dropTarget)} onOpenChange={(o) => !o && !dropping && setDropTarget(null)}>
        <DialogContent className="max-w-md" data-testid="db-drop-db-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base text-rose-100">
              <span className="flex size-8 items-center justify-center rounded-lg border border-rose-400/30 bg-rose-500/10 text-rose-300">
                <Trash2 className="size-4" />
              </span>
              删除数据库
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3 text-sm text-slate-300">
            <p>
              确定要删除数据库 <span className="mono font-semibold text-rose-200">{dropTarget?.name}</span> 吗？
            </p>
            <div className="rounded-lg border border-rose-400/25 bg-rose-500/[0.07] px-3 py-2 text-xs text-rose-200/90">
              此操作不可恢复，数据库内的所有表、数据与权限都将被永久删除。
            </div>
            {dropError ? (
              <div data-testid="db-drop-db-error" className="rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                {dropError}
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setDropTarget(null)} disabled={dropping} data-testid="btn-db-drop-cancel">
              取消
            </Button>
            <Button type="button" variant="destructive" onClick={() => void confirmDrop()} disabled={dropping} data-testid="btn-db-drop-confirm">
              {dropping ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* ------------------------------ 表列表视图 ------------------------------ */

function TablesView({
  ctx,
  database,
  onBack,
  onOpenTable,
  onNotify,
  refreshTick,
}: {
  ctx: ConnCtx;
  database: string;
  onBack: () => void;
  onOpenTable: (table: TableInfo, tab: "schema" | "data") => void;
  onNotify: (msg: string, type?: NotifyType) => void;
  refreshTick: number;
}) {
  const [tables, setTables] = React.useState<TableInfo[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [errorDetails, setErrorDetails] = React.useState("");
  const [query, setQuery] = React.useState("");
  const [tick, setTick] = React.useState(0);
  const seq = React.useRef(0);

  const load = React.useCallback(async () => {
    const id = ++seq.current;
    setLoading(true);
    setError(null);
    setErrorDetails("");
    try {
      const res = await dbRequest<TablesResponse>("GET", `/tables${ctxQuery(ctx, { database })}`);
      if (id !== seq.current) return;
      setTables(res.tables || []);
    } catch (err) {
      if (id !== seq.current) return;
      setError(errMsg(err));
      setErrorDetails(errDetails(err));
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [ctx.hostId, ctx.engine, ctx.sid, database]);

  React.useEffect(() => {
    void load();
  }, [load, refreshTick, tick]);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return tables;
    return tables.filter((t) => t.name.toLowerCase().includes(q) || (t.schema || "").toLowerCase().includes(q));
  }, [tables, query]);

  return (
    <div className="space-y-4" data-testid="db-tables-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs" data-testid="db-breadcrumb">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.03] px-2 py-1 text-slate-300 transition-colors hover:border-cyan-400/40 hover:text-cyan-200"
            data-testid="btn-db-breadcrumb-root"
          >
            <ArrowLeft className="size-3.5" />
            数据库
          </button>
          <span className="text-slate-600">/</span>
          <span className="mono inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/25 bg-cyan-400/[0.08] px-2 py-1 text-cyan-100" data-testid="db-breadcrumb-db">
            <Database className="size-3.5" />
            {database}
          </span>
          <span className="text-slate-600">/</span>
          <span className="text-slate-400">表</span>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative w-[180px] sm:w-[220px]">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="筛选表名…"
              className="h-8 pl-8 text-xs"
              data-testid="input-db-table-filter"
              aria-label="筛选表名"
            />
          </div>
          <Button type="button" size="sm" variant="secondary" onClick={() => setTick((t) => t + 1)} disabled={loading} data-testid="btn-db-tables-refresh">
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            刷新
          </Button>
        </div>
      </div>

      {error ? (
        <ErrorPanel message={`加载表列表失败：${error}`} details={errorDetails} testId="db-tables-error" />
      ) : loading && tables.length === 0 ? (
        <div className="glass-subtle flex min-h-[220px] items-center justify-center gap-2 rounded-2xl text-sm text-slate-400" data-testid="db-tables-loading">
          <Loader2 className="size-4 animate-spin text-cyan-300" />
          正在读取表结构列表…
        </div>
      ) : filtered.length === 0 ? (
        <div className="glass-subtle flex min-h-[200px] flex-col items-center justify-center gap-2 rounded-2xl text-center" data-testid="db-tables-empty">
          <Table2 className="size-8 text-slate-600" />
          <div className="text-sm font-medium text-slate-200">{tables.length === 0 ? "该数据库还没有表" : "没有匹配的表"}</div>
          <div className="max-w-sm text-xs text-slate-500">
            {tables.length === 0 ? "可在「SQL 控制台」中执行 CREATE TABLE 语句创建表。" : "请调整筛选关键词。"}
          </div>
        </div>
      ) : (
        <div className="glass-subtle overflow-hidden rounded-2xl" data-testid="db-tables-list">
          <div className="hidden grid-cols-[minmax(0,1.6fr)_90px_90px_100px_minmax(0,1fr)_150px] gap-2 border-b border-white/[0.06] px-4 py-2 text-[11px] uppercase tracking-wider text-slate-500 md:grid">
            <span>名称</span>
            <span>类型</span>
            <span>行数估算</span>
            <span>大小</span>
            <span>注释</span>
            <span className="text-right">操作</span>
          </div>
          <div className="divide-y divide-white/[0.05]">
            {filtered.map((t) => {
              const tb = TYPE_BADGE[t.type] || TYPE_BADGE.table;
              return (
                <div
                  key={`${t.schema}.${t.name}`}
                  data-testid={`db-table-row-${t.name}`}
                  data-type={t.type}
                  className="grid grid-cols-1 gap-2 px-4 py-3 transition-colors hover:bg-white/[0.03] md:grid-cols-[minmax(0,1.6fr)_90px_90px_100px_minmax(0,1fr)_150px] md:items-center"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-cyan-400/20 bg-cyan-400/[0.07] text-cyan-300">
                      {t.type === "sequence" ? <KeyRound className="size-3.5" /> : t.type === "view" || t.type === "materialized_view" ? <Eye className="size-3.5" /> : <Table2 className="size-3.5" />}
                    </span>
                    <div className="min-w-0">
                      <div className="mono truncate text-[13px] font-medium text-slate-100">{t.name}</div>
                      <div className="truncate text-[11px] text-slate-500">
                        {t.schema}
                        {typeof t.columns === "number" ? ` · ${t.columns} 列` : ""}
                      </div>
                    </div>
                  </div>
                  <div>
                    <span className={cn("mono inline-flex rounded-md border px-1.5 py-0.5 text-[10px] font-medium", tb.cls)}>{tb.label}</span>
                  </div>
                  <div className="mono text-xs text-slate-300">
                    <span className="mr-1 text-[10px] text-slate-500 md:hidden">行数</span>
                    {t.type === "view" || t.type === "sequence" ? "—" : t.rows >= 0 ? t.rows.toLocaleString() : "—"}
                  </div>
                  <div className="mono text-xs text-slate-300">
                    <span className="mr-1 text-[10px] text-slate-500 md:hidden">大小</span>
                    {t.sizeHuman || formatBytes(t.sizeBytes)}
                  </div>
                  <div className="truncate text-xs text-slate-400" title={t.comment || ""}>{t.comment || <span className="text-slate-600">—</span>}</div>
                  <div className="flex items-center gap-1.5 md:justify-end">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      className="h-7 gap-1 px-2 text-[11px]"
                      onClick={() => onOpenTable(t, "schema")}
                      data-testid={`btn-db-table-schema-${t.name}`}
                    >
                      <Columns3 className="size-3.5" />
                      结构
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      className="h-7 gap-1 px-2 text-[11px]"
                      disabled={t.type === "sequence"}
                      title={t.type === "sequence" ? "序列不支持数据浏览" : "浏览表数据"}
                      onClick={() => onOpenTable(t, "data")}
                      data-testid={`btn-db-table-data-${t.name}`}
                    >
                      <FileText className="size-3.5" />
                      数据
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
      {tables.length > 0 ? (
        <div className="text-[11px] text-slate-500" data-testid="db-tables-count">
          共 {tables.length} 个对象{tables.some((t) => t.type === "table") ? `（${tables.filter((t) => t.type === "table").length} 张表）` : ""}
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------ 表详情视图 ------------------------------ */

function TableDetailView({
  ctx,
  database,
  table,
  initialTab,
  onBack,
  onBackToDatabases,
  onNotify,
}: {
  ctx: ConnCtx;
  database: string;
  table: TableInfo;
  initialTab: "schema" | "data";
  onBack: () => void;
  onBackToDatabases: () => void;
  onNotify: (msg: string, type?: NotifyType) => void;
}) {
  const [tab, setTab] = React.useState<"schema" | "data">(initialTab);
  React.useEffect(() => {
    setTab(initialTab);
  }, [initialTab, table.name, database]);
  const tb = TYPE_BADGE[table.type] || TYPE_BADGE.table;
  return (
    <div className="space-y-4" data-testid="db-table-detail">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs" data-testid="db-breadcrumb">
          <button
            type="button"
            onClick={onBackToDatabases}
            className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.03] px-2 py-1 text-slate-300 transition-colors hover:border-cyan-400/40 hover:text-cyan-200"
            data-testid="btn-db-breadcrumb-root"
          >
            <ArrowLeft className="size-3.5" />
            数据库
          </button>
          <span className="text-slate-600">/</span>
          <button
            type="button"
            onClick={onBack}
            className="mono inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/25 bg-cyan-400/[0.08] px-2 py-1 text-cyan-100 transition-colors hover:border-cyan-400/50"
            data-testid="btn-db-breadcrumb-db"
          >
            <Database className="size-3.5" />
            {database}
          </button>
          <span className="text-slate-600">/</span>
          <span className="mono inline-flex items-center gap-2 rounded-lg border border-violet-400/25 bg-violet-400/[0.08] px-2 py-1 text-violet-100" data-testid="db-breadcrumb-table">
            <Table2 className="size-3.5" />
            {table.schema && table.schema !== database ? `${table.schema}.` : ""}
            {table.name}
          </span>
          <span className={cn("mono inline-flex rounded-md border px-1.5 py-0.5 text-[10px] font-medium", tb.cls)}>{tb.label}</span>
        </div>
        <Button type="button" size="sm" variant="secondary" onClick={onBack} data-testid="btn-db-table-back">
          <ArrowLeft className="size-3.5" />
          返回表列表
        </Button>
      </div>

      <div className="glass-subtle inline-flex items-center gap-1 rounded-2xl p-1" role="tablist" aria-label="表详情分区">
        {(
          [
            { key: "schema", label: "结构", icon: Columns3, testId: "db-table-tab-schema" },
            { key: "data", label: "数据", icon: Layers, testId: "db-table-tab-data" },
          ] as const
        ).map((t) => {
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

      {tab === "schema" ? (
        <SchemaTab ctx={ctx} database={database} table={table} />
      ) : (
        <DataTab ctx={ctx} database={database} table={table} onNotify={onNotify} />
      )}
    </div>
  );
}

/* ------------------------------ 结构 Tab ------------------------------ */

function SchemaTab({ ctx, database, table }: { ctx: ConnCtx; database: string; table: TableInfo }) {
  const [schema, setSchema] = React.useState<TableSchemaResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [errorDetails, setErrorDetails] = React.useState("");
  const seq = React.useRef(0);

  const load = React.useCallback(async () => {
    const id = ++seq.current;
    setLoading(true);
    setError(null);
    setErrorDetails("");
    try {
      const res = await dbRequest<TableSchemaResponse>(
        "GET",
        `/table/schema${ctxQuery(ctx, { database, table: table.name, schema: table.schema })}`,
      );
      if (id !== seq.current) return;
      setSchema(res);
    } catch (err) {
      if (id !== seq.current) return;
      setError(errMsg(err));
      setErrorDetails(errDetails(err));
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [ctx.hostId, ctx.engine, ctx.sid, database, table.name, table.schema]);

  React.useEffect(() => {
    void load();
  }, [load]);

  if (loading && !schema) {
    return (
      <div className="glass-subtle flex min-h-[200px] items-center justify-center gap-2 rounded-2xl text-sm text-slate-400" data-testid="db-schema-loading">
        <Loader2 className="size-4 animate-spin text-cyan-300" />
        正在读取表结构…
      </div>
    );
  }
  if (error) {
    return (
      <div className="space-y-3">
        <ErrorPanel message={`加载表结构失败：${error}`} details={errorDetails} testId="db-schema-error" />
        <Button type="button" size="sm" variant="secondary" onClick={() => void load()}>
          <RefreshCw className="size-3.5" />
          重试
        </Button>
      </div>
    );
  }
  if (!schema) return null;

  return (
    <div className="space-y-4" data-testid="db-schema-panel">
      <section className="glass-subtle overflow-hidden rounded-2xl">
        <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-2.5">
          <div className="flex items-center gap-2 text-xs font-medium text-slate-200">
            <Columns3 className="size-3.5 text-cyan-300" />
            列（{schema.columns.length}）
          </div>
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px]" onClick={() => void load()} data-testid="btn-db-schema-refresh">
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            刷新
          </Button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[680px] text-left text-xs" data-testid="db-schema-table">
            <thead>
              <tr className="border-b border-white/[0.05] text-[11px] uppercase tracking-wider text-slate-500">
                <th className="px-4 py-2 font-medium">列名</th>
                <th className="px-4 py-2 font-medium">类型</th>
                <th className="px-4 py-2 font-medium">可空</th>
                <th className="px-4 py-2 font-medium">默认值</th>
                <th className="px-4 py-2 font-medium">键</th>
                <th className="px-4 py-2 font-medium">备注</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.04]">
              {schema.columns.map((c: ColumnInfo) => (
                <tr key={c.name} data-testid={`db-schema-row-${c.name}`} className="hover:bg-white/[0.025]">
                  <td className="mono whitespace-nowrap px-4 py-2.5 text-[12px] font-medium text-slate-100">
                    <span className="inline-flex items-center gap-1.5">
                      {c.primaryKey ? <KeyRound className="size-3 text-amber-300" /> : null}
                      {c.name}
                    </span>
                  </td>
                  <td className="mono whitespace-nowrap px-4 py-2.5 text-cyan-200/90">{c.type}</td>
                  <td className="px-4 py-2.5">
                    {c.nullable ? <span className="text-slate-400">YES</span> : <span className="rounded-md border border-rose-400/25 bg-rose-400/[0.08] px-1.5 py-0.5 text-[10px] text-rose-200">NOT NULL</span>}
                  </td>
                  <td className="mono max-w-[220px] truncate px-4 py-2.5 text-slate-400" title={c.defaultValue ?? ""}>
                    {c.defaultValue ? c.defaultValue : <span className="text-slate-600">—</span>}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5">
                    <span className="inline-flex flex-wrap gap-1">
                      {c.primaryKey ? <Badge variant="warning" className="px-1.5 py-0 text-[10px]">PK</Badge> : null}
                      {c.unique && !c.primaryKey ? <Badge variant="info" className="px-1.5 py-0 text-[10px]">UNIQUE</Badge> : null}
                      {c.autoIncrement ? <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">AUTO</Badge> : null}
                      {!c.primaryKey && !c.unique && !c.autoIncrement ? <span className="text-slate-600">—</span> : null}
                    </span>
                  </td>
                  <td className="max-w-[220px] truncate px-4 py-2.5 text-slate-400" title={c.comment || ""}>{c.comment || <span className="text-slate-600">—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <section className="glass-subtle overflow-hidden rounded-2xl">
          <div className="flex items-center gap-2 border-b border-white/[0.06] px-4 py-2.5 text-xs font-medium text-slate-200">
            <KeyRound className="size-3.5 text-amber-300" />
            索引（{schema.indexes.length}）
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[360px] text-left text-xs" data-testid="db-index-table">
              <thead>
                <tr className="border-b border-white/[0.05] text-[11px] uppercase tracking-wider text-slate-500">
                  <th className="px-4 py-2 font-medium">名称</th>
                  <th className="px-4 py-2 font-medium">列</th>
                  <th className="px-4 py-2 font-medium">属性</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.04]">
                {schema.indexes.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="px-4 py-6 text-center text-slate-500">无索引</td>
                  </tr>
                ) : (
                  schema.indexes.map((ix) => (
                    <tr key={ix.name} data-testid={`db-index-row-${ix.name}`} className="hover:bg-white/[0.025]">
                      <td className="mono px-4 py-2.5 text-[12px] text-slate-100">{ix.name}</td>
                      <td className="mono px-4 py-2.5 text-slate-300">{ix.columns.join(", ")}</td>
                      <td className="px-4 py-2.5">
                        <span className="inline-flex flex-wrap gap-1">
                          {ix.primary ? <Badge variant="warning" className="px-1.5 py-0 text-[10px]">PRIMARY</Badge> : null}
                          {ix.unique && !ix.primary ? <Badge variant="info" className="px-1.5 py-0 text-[10px]">UNIQUE</Badge> : null}
                          {ix.type ? <span className="mono text-[10px] uppercase text-slate-500">{ix.type}</span> : null}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="glass-subtle overflow-hidden rounded-2xl">
          <div className="flex items-center gap-2 border-b border-white/[0.06] px-4 py-2.5 text-xs font-medium text-slate-200">
            <Layers className="size-3.5 text-violet-300" />
            外键（{schema.foreignKeys.length}）
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[360px] text-left text-xs" data-testid="db-fk-table">
              <thead>
                <tr className="border-b border-white/[0.05] text-[11px] uppercase tracking-wider text-slate-500">
                  <th className="px-4 py-2 font-medium">约束名</th>
                  <th className="px-4 py-2 font-medium">列</th>
                  <th className="px-4 py-2 font-medium">引用</th>
                  <th className="px-4 py-2 font-medium">ON DELETE</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.04]">
                {schema.foreignKeys.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-4 py-6 text-center text-slate-500" data-testid="db-fk-empty">无外键约束</td>
                  </tr>
                ) : (
                  schema.foreignKeys.map((fk) => (
                    <tr key={fk.name} className="hover:bg-white/[0.025]">
                      <td className="mono px-4 py-2.5 text-[12px] text-slate-100">{fk.name}</td>
                      <td className="mono px-4 py-2.5 text-slate-300">{fk.columns.join(", ")}</td>
                      <td className="mono px-4 py-2.5 text-cyan-200/90">
                        {fk.refSchema ? `${fk.refSchema}.` : ""}
                        {fk.refTable}({fk.refColumns.join(", ")})
                      </td>
                      <td className="mono px-4 py-2.5 text-slate-400">{fk.onDelete || "—"}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      <section className="glass-subtle overflow-hidden rounded-2xl" data-testid="db-ddl-section">
        <details open>
          <summary className="flex cursor-pointer select-none items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-2.5 text-xs font-medium text-slate-200">
            <span className="inline-flex items-center gap-2">
              <FileText className="size-3.5 text-cyan-300" />
              DDL 定义
              {schema.ddlGenerated ? <span className="rounded-md border border-white/10 px-1.5 py-px text-[10px] font-normal text-slate-500">根据元数据生成</span> : null}
            </span>
          </summary>
          <pre className="mono scrollbar-thin max-h-[320px] overflow-auto whitespace-pre-wrap break-words bg-[#050a16]/70 px-4 py-3 text-[11.5px] leading-relaxed text-cyan-100/90" data-testid="db-ddl-block">
            {schema.ddl || "-- 无 DDL"}
          </pre>
        </details>
      </section>
    </div>
  );
}

/* ------------------------------ 数据 Tab ------------------------------ */

function DataTab({
  ctx,
  database,
  table,
  onNotify,
}: {
  ctx: ConnCtx;
  database: string;
  table: TableInfo;
  onNotify: (msg: string, type?: NotifyType) => void;
}) {
  const [data, setData] = React.useState<TableDataResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [errorDetails, setErrorDetails] = React.useState("");
  const [page, setPage] = React.useState(1);
  const [pageSize, setPageSize] = React.useState(50);
  const [orderBy, setOrderBy] = React.useState("");
  const [orderDir, setOrderDir] = React.useState<"asc" | "desc">("asc");
  const [searchInput, setSearchInput] = React.useState("");
  const [search, setSearch] = React.useState("");
  const [tick, setTick] = React.useState(0);
  const seq = React.useRef(0);

  const load = React.useCallback(async () => {
    const id = ++seq.current;
    setLoading(true);
    setError(null);
    setErrorDetails("");
    try {
      const res = await dbRequest<TableDataResponse>(
        "GET",
        `/table/data${ctxQuery(ctx, {
          database,
          table: table.name,
          schema: table.schema,
          page,
          pageSize,
          orderBy: orderBy || undefined,
          orderDir: orderBy ? orderDir : undefined,
          search: search || undefined,
        })}`,
      );
      if (id !== seq.current) return;
      setData(res);
    } catch (err) {
      if (id !== seq.current) return;
      setError(errMsg(err));
      setErrorDetails(errDetails(err));
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [ctx.hostId, ctx.engine, ctx.sid, database, table.name, table.schema, page, pageSize, orderBy, orderDir, search]);

  React.useEffect(() => {
    void load();
  }, [load, tick]);

  const toggleSort = (col: string) => {
    setPage(1);
    if (orderBy === col) {
      setOrderDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setOrderBy(col);
      setOrderDir("asc");
    }
  };

  const applySearch = () => {
    setPage(1);
    setSearch(searchInput.trim());
    if (searchInput.trim() === search) setTick((t) => t + 1);
  };

  const clearSearch = () => {
    setSearchInput("");
    setPage(1);
    setSearch("");
    if (!search) setTick((t) => t + 1);
  };

  const totalPages = data?.totalPages || 0;
  const canPrev = page > 1 && !loading;
  const canNext = totalPages > 0 && page < totalPages && !loading;

  const copyJson = async () => {
    if (!data) return;
    try {
      const objects = data.rows.map((r) => {
        const o: Record<string, string | null> = {};
        data.columns.forEach((c, i) => (o[c] = r[i] ?? null));
        return o;
      });
      await navigator.clipboard.writeText(JSON.stringify(objects, null, 2));
      onNotify("已复制当前页数据（JSON）", "success");
    } catch {
      onNotify("复制失败：浏览器不允许访问剪贴板", "error");
    }
  };

  return (
    <div className="space-y-3" data-testid="db-data-panel">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[180px] flex-1 sm:max-w-[320px]">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
          <Input
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") applySearch();
            }}
            placeholder="搜索字符串列（LIKE）…"
            className="h-8 pr-8 pl-8 text-xs"
            data-testid="input-db-data-search"
            aria-label="搜索表数据"
          />
          {searchInput ? (
            <button
              type="button"
              onClick={clearSearch}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-500 hover:bg-white/10 hover:text-slate-200"
              aria-label="清除搜索"
              data-testid="btn-db-data-search-clear"
            >
              <X className="size-3.5" />
            </button>
          ) : null}
        </div>
        <Button type="button" size="sm" variant="secondary" className="h-8" onClick={applySearch} data-testid="btn-db-data-search">
          <Search className="size-3.5" />
          搜索
        </Button>
        <div className="flex items-center gap-1.5 text-xs text-slate-400">
          <span>每页</span>
          <select
            className="h-8 rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-2 text-xs text-slate-100 outline-none focus:border-cyan-400/65"
            value={pageSize}
            onChange={(e) => {
              setPageSize(Number(e.target.value));
              setPage(1);
            }}
            data-testid="select-db-data-pagesize"
            aria-label="每页行数"
          >
            {[10, 25, 50, 100].map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
          <span>行</span>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          <Button type="button" size="sm" variant="secondary" className="h-8" onClick={() => void load()} disabled={loading} data-testid="btn-db-data-refresh">
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            刷新
          </Button>
          <Button type="button" size="sm" variant="ghost" className="h-8 text-[11px]" onClick={() => void copyJson()} disabled={!data || data.rows.length === 0} data-testid="btn-db-data-copy">
            复制当前页
          </Button>
        </div>
      </div>

      {search ? (
        <div className="flex items-center gap-2 text-[11px] text-slate-400">
          <span>
            搜索「<span className="mono text-cyan-200">{search}</span>」的结果：
            <span className="mono ml-1 text-slate-200">{data?.total ?? 0}</span> 行
          </span>
          <button type="button" className="text-cyan-300 hover:underline" onClick={clearSearch} data-testid="btn-db-data-clear-filter">
            清除
          </button>
        </div>
      ) : null}

      {error ? (
        <ErrorPanel message={`加载表数据失败：${error}`} details={errorDetails} testId="db-data-error" />
      ) : loading && !data ? (
        <div className="glass-subtle flex min-h-[200px] items-center justify-center gap-2 rounded-2xl text-sm text-slate-400" data-testid="db-data-loading">
          <Loader2 className="size-4 animate-spin text-cyan-300" />
          正在读取表数据…
        </div>
      ) : data ? (
        <div className={cn("glass-subtle overflow-hidden rounded-2xl transition-opacity", loading && "opacity-60")}>
          <div className="scrollbar-thin max-h-[460px] overflow-auto">
            <table className="w-full min-w-max border-collapse text-left text-xs" data-testid="db-data-grid">
              <thead className="sticky top-0 z-10 bg-[#0b1224]/95 backdrop-blur">
                <tr className="border-b border-white/[0.08] text-[11px] text-slate-400">
                  <th className="w-10 border-r border-white/[0.05] px-2 py-2 text-center font-medium text-slate-600">#</th>
                  {data.columns.map((col, ci) => {
                    const active = data.orderBy === col;
                    const ct: ColumnType | undefined = data.columnTypes?.[ci];
                    return (
                      <th key={col} className="border-r border-white/[0.05] px-3 py-2 font-medium last:border-r-0">
                        <button
                          type="button"
                          onClick={() => toggleSort(col)}
                          className={cn(
                            "group inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-1 py-0.5 transition-colors hover:text-cyan-200",
                            active && "text-cyan-300",
                          )}
                          data-testid={`db-data-col-${col}`}
                          data-sort={active ? orderDir : "none"}
                          title={`按 ${col} 排序（点击切换升序/降序）`}
                        >
                          <span className="mono text-[11.5px]">{col}</span>
                          {ct ? <span className="text-[10px] font-normal text-slate-500">{ct.type}</span> : null}
                          <span className={cn("text-[10px]", active ? "text-cyan-300" : "text-slate-600 group-hover:text-slate-400")}>
                            {active ? (orderDir === "asc" ? "▲" : "▼") : "↕"}
                          </span>
                        </button>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.04]">
                {data.rows.length === 0 ? (
                  <tr>
                    <td colSpan={data.columns.length + 1} className="px-4 py-10 text-center text-sm text-slate-500" data-testid="db-data-empty">
                      没有数据行
                    </td>
                  </tr>
                ) : (
                  data.rows.map((row, ri) => (
                    <tr key={ri} className="transition-colors hover:bg-cyan-400/[0.04]" data-testid={`db-data-row-${ri}`}>
                      <td className="mono border-r border-white/[0.05] px-2 py-2 text-center text-[10px] text-slate-600">
                        {(data.page - 1) * data.pageSize + ri + 1}
                      </td>
                      {data.columns.map((col, ci) => {
                        const v = row[ci];
                        return (
                          <td key={col} className="max-w-[320px] border-r border-white/[0.05] px-3 py-2 last:border-r-0">
                            {v === null || v === undefined ? (
                              <span className="mono select-none text-[11px] italic text-slate-500" data-testid="db-cell-null">NULL</span>
                            ) : (
                              <span className="mono block truncate text-[12px] text-slate-200" title={v} data-testid="db-cell-value">
                                {v}
                              </span>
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
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] px-3 py-2 text-[11px] text-slate-400">
            <span data-testid="db-data-total">
              共 <span className="mono font-semibold text-slate-200">{data.total}</span> 行 · 第{" "}
              <span className="mono text-slate-200">{data.page}</span>
              {totalPages > 0 ? (
                <>
                  {" "}/ <span className="mono text-slate-200">{totalPages}</span> 页
                </>
              ) : (
                " 页"
              )}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-7 px-2 text-[11px]"
                disabled={!canPrev}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                data-testid="btn-db-data-prev"
              >
                <ChevronLeft className="size-3.5" />
                上一页
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-7 px-2 text-[11px]"
                disabled={!canNext}
                onClick={() => setPage((p) => p + 1)}
                data-testid="btn-db-data-next"
              >
                下一页
                <ChevronRight className="size-3.5" />
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
