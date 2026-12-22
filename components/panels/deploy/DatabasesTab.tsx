"use client";

import * as React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Database,
  HardDriveDownload,
  Loader2,
  Play,
  PlugZap,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldQuestion,
  TerminalSquare,
  Trash2,
  XCircle,
} from "lucide-react";
import { describeEndpointError, errorMessage } from "@/lib/api";
import {
  backupDatabase,
  createDatabase,
  createExternalDatabase,
  deleteDatabase,
  getSettings,
  isUnsupportedError,
  listBackups,
  listDatabases,
  patchSettings,
  queryDatabase,
  restoreBackup,
  testExternalDatabase,
  testSavedDatabase,
} from "@/lib/panels/deploy/api";
import {
  asArray,
  dbStatusMeta,
  engineLabel,
  fmtBytes,
  fmtTime,
  type BackupInfo,
  type DbSummary,
  type DeploySettings,
  type ExternalDbTestResponse,
  type NotifyType,
  type QueryResult,
} from "@/lib/panels/deploy/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { Checkbox, ErrorBanner, Field, InfoBanner, LoadingBlock, PanelSection, StatusBadge, cellText, selectClass } from "./shared";

export interface DatabasesTabProps {
  notify: (msg: string, type?: NotifyType) => void;
  onChanged: () => void;
  refreshTick: number;
}

export function DatabasesTab({ notify, onChanged, refreshTick }: DatabasesTabProps) {
  const [dbs, setDbs] = React.useState<DbSummary[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const [expandedId, setExpandedId] = React.useState<string | null>(null);

  const [mName, setMName] = React.useState("");
  const [mEngine, setMEngine] = React.useState<"postgres" | "mysql">("postgres");
  const [mBusy, setMBusy] = React.useState(false);
  const [mError, setMError] = React.useState("");

  const [eName, setEName] = React.useState("");
  const [eEngine, setEEngine] = React.useState<"postgres" | "mysql">("postgres");
  const [eUrl, setEUrl] = React.useState("");
  const [eBusy, setEBusy] = React.useState(false);
  const [eError, setEError] = React.useState("");
  const [eTesting, setETesting] = React.useState(false);
  const [eTestResult, setETestResult] = React.useState<ExternalDbTestResponse | null>(null);
  const [modeFilter, setModeFilter] = React.useState<"all" | "managed" | "external">("all");

  // v1：每日备份保留策略（读取/保存设置项 backupRetentionDays，附带每日备份说明）。
  const [retentionDays, setRetentionDays] = React.useState("");
  const [retentionSaved, setRetentionSaved] = React.useState<number | null>(null);
  const [retentionBusy, setRetentionBusy] = React.useState(false);
  const [retentionError, setRetentionError] = React.useState("");
  const [retentionNotice, setRetentionNotice] = React.useState("");

  const load = React.useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError("");
    try {
      const res = await listDatabases();
      setDbs(asArray(res.items ?? res.databases));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  const loadRetention = React.useCallback(async () => {
    try {
      const res = await getSettings();
      const s: DeploySettings | null = res.settings || null;
      const days = s?.backupRetentionDays;
      if (typeof days === "number" && days > 0) {
        setRetentionDays(String(days));
        setRetentionSaved(days);
      } else {
        setRetentionDays("");
        setRetentionSaved(null);
      }
    } catch {
      /* 设置读取失败不阻断数据库页签 */
    }
  }, []);

  React.useEffect(() => {
    void load();
    void loadRetention();
  }, [load, loadRetention, refreshTick]);

  const saveRetention = async (e: React.FormEvent) => {
    e.preventDefault();
    const n = Number(retentionDays);
    if (!retentionDays.trim() || !Number.isFinite(n) || n < 1 || n > 365 || Math.round(n) !== n) {
      setRetentionError("保留天数必须是 1 到 365 之间的整数");
      return;
    }
    setRetentionBusy(true);
    setRetentionError("");
    setRetentionNotice("");
    try {
      const res = await patchSettings({ backupRetentionDays: Math.round(n) });
      const saved = res.settings?.backupRetentionDays ?? Math.round(n);
      setRetentionSaved(saved);
      setRetentionNotice(`已保存：每日备份保留最近 ${saved} 天（每小时清理任务与下次每日 03:00 备份生效）`);
      notify(`备份保留策略已更新：保留 ${saved} 天`, "success");
      onChanged();
    } catch (err) {
      const msg = errorMessage(err);
      setRetentionError(msg);
      notify(msg, "error");
    } finally {
      setRetentionBusy(false);
    }
  };

  const handleTestExternal = async () => {
    if (!eUrl.trim()) {
      setEError("请先输入连接串再测试连接");
      return;
    }
    setETesting(true);
    setEError("");
    setETestResult(null);
    try {
      const res = await testExternalDatabase({ name: eName.trim() || undefined, engine: eEngine, url: eUrl.trim() });
      setETestResult(res);
      if (res.reachable === false || res.ok === false) {
        notify(res.message || res.error || "连接测试未通过", "info");
      } else {
        notify(`连接测试成功${res.latencyMs != null ? `（${res.latencyMs} ms）` : ""}`, "success");
      }
    } catch (err) {
      const msg = describeEndpointError(err, "/console/databases/external/test");
      setETestResult({ ok: false, reachable: false, message: msg });
      notify(msg, "error");
    } finally {
      setETesting(false);
    }
  };

  const filteredDbs = React.useMemo(() => {
    if (modeFilter === "all") return dbs;
    return dbs.filter((d) => (modeFilter === "external" ? d.mode === "external" : d.mode !== "external"));
  }, [dbs, modeFilter]);

  const managedCount = dbs.filter((d) => d.mode !== "external").length;
  const externalCount = dbs.length - managedCount;

  const handleCreateManaged = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mName.trim()) {
      setMError("请输入数据库名称");
      return;
    }
    setMBusy(true);
    setMError("");
    try {
      const res = await createDatabase({ name: mName.trim(), engine: mEngine });
      notify(`已创建数据库 ${res.database?.name || mName.trim()}`, "success");
      setMName("");
      await load(true);
      onChanged();
    } catch (err) {
      const msg = errorMessage(err);
      setMError(msg);
      notify(msg, "error");
    } finally {
      setMBusy(false);
    }
  };

  const handleCreateExternal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!eName.trim() || !eUrl.trim()) {
      setEError("请输入名称和连接串");
      return;
    }
    if (!/^postgres(?:ql)?:\/\//.test(eUrl.trim()) && !/^mysql:\/\//.test(eUrl.trim())) {
      setEError("连接串需以 postgres:// / postgresql:// / mysql:// 开头");
      return;
    }
    setEBusy(true);
    setEError("");
    try {
      const res = await createExternalDatabase({ name: eName.trim(), engine: eEngine, url: eUrl.trim(), test: true });
      // 永不回显连接串，提交后立即清空。
      setEUrl("");
      setEName("");
      setETestResult(null);
      notify(`已保存外部数据库 ${res.database?.name || ""}`.trim(), "success");
      await load(true);
      onChanged();
    } catch (err) {
      const msg = errorMessage(err);
      setEError(msg);
      notify(msg, "error");
    } finally {
      setEBusy(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="deploy-databases-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-cyan-400/25 bg-cyan-400/[0.07] px-2.5 py-1 text-[11px] text-cyan-200">
            <Database className="size-3.5" /> 共 <span className="mono font-semibold text-slate-200">{dbs.length}</span> 个数据库
          </span>
        </div>
        <Button type="button" variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} /> 刷新
        </Button>
      </div>

      <ErrorBanner message={error} onRetry={() => void load()} testId="deploy-databases-error" />

      {dbs.length > 0 ? (
        <div className="glass-subtle inline-flex items-center gap-1 rounded-2xl p-1" role="tablist" aria-label="数据库类型筛选">
          {([
            { key: "all", label: `全部（${dbs.length}）` },
            { key: "managed", label: `托管（${managedCount}）` },
            { key: "external", label: `外部（${externalCount}）` },
          ] as const).map((m) => (
            <button
              key={m.key}
              type="button"
              data-testid={`deploy-db-filter-${m.key}`}
              data-active={modeFilter === m.key ? "true" : "false"}
              onClick={() => setModeFilter(m.key)}
              className={cn(
                "inline-flex items-center rounded-xl px-3 py-1.5 text-xs font-medium transition-all",
                modeFilter === m.key
                  ? "bg-gradient-to-r from-cyan-400/20 to-violet-400/15 text-cyan-100 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.35)]"
                  : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200",
              )}
            >
              {m.label}
            </button>
          ))}
        </div>
      ) : null}

      {loading && dbs.length === 0 ? (
        <LoadingBlock label="正在加载数据库列表…" testId="deploy-databases-loading" />
      ) : dbs.length === 0 ? (
        <div className="glass-subtle flex min-h-[140px] flex-col items-center justify-center gap-1.5 rounded-2xl px-4 text-center" data-testid="deploy-databases-empty">
          <Database className="size-5 text-slate-500" />
          <div className="text-sm text-slate-300">还没有数据库</div>
          <div className="max-w-md text-xs leading-relaxed text-slate-400">
            在下方创建托管数据库，或保存一个外部数据库连接；也可以直接对 AI 说：“帮我给这个项目配一个 PostgreSQL 数据库”，由 AI 发起创建并注入连接信息（密码不会回显给 AI）。
          </div>
        </div>
      ) : filteredDbs.length === 0 ? (
        <div className="glass-subtle flex min-h-[100px] flex-col items-center justify-center gap-1 rounded-2xl px-4 text-center text-xs text-slate-400">
          当前筛选下没有数据库。
          <button type="button" className="text-cyan-300 underline-offset-2 hover:underline" onClick={() => setModeFilter("all")}>
            查看全部
          </button>
        </div>
      ) : (
        <div className="space-y-2">
          {filteredDbs.map((db) => (
            <DatabaseRow
              key={db.id}
              db={db}
              expanded={expandedId === db.id}
              onToggle={() => setExpandedId((cur) => (cur === db.id ? null : db.id))}
              notify={notify}
              onChanged={() => {
                void load(true);
                onChanged();
              }}
            />
          ))}
        </div>
      )}

      {/* 每日备份保留策略 */}
      <PanelSection
        title={
          <>
            <Clock className="size-4 text-cyan-300" /> 每日备份与保留策略
          </>
        }
        testId="deploy-db-retention-section"
      >
        <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => void saveRetention(e)}>
          <Field label="备份保留天数（1–365）" hint="托管数据库每天 03:00 自动备份；超过保留天数的旧备份会被自动清理。" className="min-w-[200px] flex-1 sm:max-w-xs">
            <Input
              data-testid="deploy-db-retention-days"
              type="number"
              min={1}
              max={365}
              placeholder="7"
              value={retentionDays}
              onChange={(e) => setRetentionDays(e.target.value)}
              disabled={retentionBusy}
            />
          </Field>
          <Button type="submit" size="sm" data-testid="deploy-db-retention-save" disabled={retentionBusy}>
            {retentionBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />} 保存保留策略
          </Button>
          {retentionSaved != null ? (
            <span className="pb-1.5 text-[11px] text-slate-400">
              当前生效：保留 <span className="mono text-slate-200">{retentionSaved}</span> 天
            </span>
          ) : (
            <span className="pb-1.5 text-[11px] text-slate-500">尚未自定义（后端默认 7 天）</span>
          )}
        </form>
        <ErrorBanner message={retentionError} className="mt-2" testId="deploy-db-retention-error" />
        {retentionNotice ? (
          <InfoBanner tone="emerald" className="mt-2" testId="deploy-db-retention-notice">
            {retentionNotice}
          </InfoBanner>
        ) : null}
        <div className="mt-2 text-[11px] leading-relaxed text-slate-500">
          外部数据库不参与自动备份（由你的外部服务自行负责）；托管数据库可在展开后的详情里点击「立即备份」或「恢复」。
        </div>
      </PanelSection>

      <div className="grid gap-4 lg:grid-cols-2">
        {/* 创建托管数据库 */}
        <PanelSection
          title={
            <>
              <Plus className="size-4 text-cyan-300" /> 创建托管数据库
            </>
          }
          testId="deploy-db-create-section"
        >
          <form className="space-y-2.5" onSubmit={(e) => void handleCreateManaged(e)}>
            <div className="grid gap-2.5 sm:grid-cols-2">
              <Field label="名称">
                <Input
                  data-testid="deploy-db-create-name"
                  placeholder="例如 my-app-db"
                  value={mName}
                  onChange={(e) => setMName(e.target.value)}
                  disabled={mBusy}
                />
              </Field>
              <Field label="引擎">
                <select
                  className={selectClass}
                  data-testid="deploy-db-create-engine"
                  value={mEngine}
                  onChange={(e) => setMEngine(e.target.value as "postgres" | "mysql")}
                  disabled={mBusy}
                >
                  <option value="postgres">PostgreSQL</option>
                  <option value="mysql">MySQL</option>
                </select>
              </Field>
            </div>
            <ErrorBanner message={mError} testId="deploy-db-create-error" />
            <Button type="submit" size="sm" data-testid="deploy-db-create-submit" disabled={mBusy}>
              {mBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />} 创建托管数据库
            </Button>
            <div className="text-[11px] leading-relaxed text-slate-500">
              名称只能包含小写字母、数字和连字符（2–31 位）；凭据由服务端随机生成并通过环境变量注入应用。
            </div>
          </form>
        </PanelSection>

        {/* 保存外部数据库 */}
        <PanelSection
          title={
            <>
              <Plus className="size-4 text-violet-300" /> 保存外部数据库连接
            </>
          }
          testId="deploy-db-external-section"
        >
          <form className="space-y-2.5" onSubmit={(e) => void handleCreateExternal(e)}>
            <div className="grid gap-2.5 sm:grid-cols-2">
              <Field label="名称">
                <Input
                  data-testid="deploy-db-external-name"
                  placeholder="例如 external-pg"
                  value={eName}
                  onChange={(e) => setEName(e.target.value)}
                  disabled={eBusy}
                />
              </Field>
              <Field label="引擎">
                <select
                  className={selectClass}
                  data-testid="deploy-db-external-engine"
                  value={eEngine}
                  onChange={(e) => setEEngine(e.target.value as "postgres" | "mysql")}
                  disabled={eBusy}
                >
                  <option value="postgres">PostgreSQL</option>
                  <option value="mysql">MySQL</option>
                </select>
              </Field>
            </div>
            <Field label="连接串" hint="需以 postgres:// / postgresql:// / mysql:// 开头；加密保存，保存后不会再次显示，也不会出现在日志/审计中。">
              <Input
                data-testid="deploy-db-external-url"
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder="postgres://user:pass@host:5432/db"
                value={eUrl}
                onChange={(e) => {
                  setEUrl(e.target.value);
                  if (eTestResult) setETestResult(null);
                }}
                disabled={eBusy || eTesting}
              />
            </Field>
            <ErrorBanner message={eError} testId="deploy-db-external-error" />
            {eTestResult ? (
              <div
                data-testid="deploy-db-external-test-result"
                data-ok={eTestResult.reachable !== false && eTestResult.ok !== false ? "true" : "false"}
                className={cn(
                  "rounded-xl border px-3 py-2 text-[11px] leading-relaxed",
                  eTestResult.reachable !== false && eTestResult.ok !== false
                    ? "border-emerald-400/30 bg-emerald-400/[0.06] text-emerald-100"
                    : "border-amber-400/30 bg-amber-400/[0.06] text-amber-100",
                )}
              >
                <div className="flex items-start gap-1.5">
                  {eTestResult.reachable !== false && eTestResult.ok !== false ? (
                    <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-300" />
                  ) : (
                    <XCircle className="mt-0.5 size-3.5 shrink-0 text-amber-300" />
                  )}
                  <span className="min-w-0 break-words">
                    {eTestResult.reachable !== false && eTestResult.ok !== false
                      ? `连接成功${eTestResult.latencyMs != null ? `（${eTestResult.latencyMs} ms）` : ""}${eTestResult.version ? ` · ${eTestResult.version}` : ""}`
                      : eTestResult.message || eTestResult.error || "连接失败"}
                    {eTestResult.version && eTestResult.reachable !== false ? "" : ""}
                  </span>
                </div>
              </div>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" variant="violet" size="sm" data-testid="deploy-db-external-submit" disabled={eBusy || eTesting}>
                {eBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />} 保存外部数据库
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="deploy-db-external-test"
                onClick={() => void handleTestExternal()}
                disabled={eBusy || eTesting || !eUrl.trim()}
              >
                {eTesting ? <Loader2 className="size-3.5 animate-spin" /> : <PlugZap className="size-3.5" />} 测试连接
              </Button>
              <span className="text-[11px] text-slate-500">测试仅为只读连通性检查，不会创建或修改数据。</span>
            </div>
          </form>
        </PanelSection>
      </div>
    </div>
  );
}

/* ------------------------------ 数据库行 + 详情 ------------------------------ */

function DatabaseRow({
  db,
  expanded,
  onToggle,
  notify,
  onChanged,
}: {
  db: DbSummary;
  expanded: boolean;
  onToggle: () => void;
  notify: (msg: string, type?: NotifyType) => void;
  onChanged: () => void;
}) {
  const meta = dbStatusMeta(db.status);
  const boundApps = asArray(db.boundApps);
  const envNames = asArray(db.envNames);
  const dumps = db.dumps || {};
  const isExternal = db.mode === "external";

  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [deleteAck, setDeleteAck] = React.useState(false);
  const [deletePurge, setDeletePurge] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState("");

  // v1：已保存外部库的连接测试（可选后端接口，未提供时优雅提示）
  const [savedTestBusy, setSavedTestBusy] = React.useState(false);
  const [savedTest, setSavedTest] = React.useState<ExternalDbTestResponse | null>(null);

  const handleTestSaved = async () => {
    setSavedTestBusy(true);
    setSavedTest(null);
    try {
      const res = await testSavedDatabase(db.id);
      setSavedTest(res);
      if (res.reachable === false || res.ok === false) notify(res.message || res.error || "连接测试未通过", "info");
      else notify(`连接测试成功${res.latencyMs != null ? `（${res.latencyMs} ms）` : ""}`, "success");
    } catch (err) {
      const msg = describeEndpointError(err, `/console/databases/${db.id}/test`);
      setSavedTest({ ok: false, reachable: false, message: msg });
      notify(msg, "error");
    } finally {
      setSavedTestBusy(false);
    }
  };

  const handleDelete = async () => {
    setDeleting(true);
    setDeleteError("");
    try {
      await deleteDatabase(db.id, { force: true, purge: deletePurge });
      notify(`数据库 ${db.name || db.id} 已删除`, "success");
      setDeleteOpen(false);
      onChanged();
    } catch (err) {
      const msg = errorMessage(err);
      setDeleteError(msg);
      notify(msg, "error");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="glass-subtle rounded-2xl" data-testid={`deploy-db-row-${db.id}`}>
      <button
        type="button"
        onClick={onToggle}
        data-testid={`deploy-db-toggle-${db.id}`}
        className="flex w-full flex-wrap items-center gap-2 rounded-2xl px-3.5 py-3 text-left transition-colors hover:bg-white/[0.03]"
      >
        {expanded ? <ChevronDown className="size-4 shrink-0 text-cyan-300" /> : <ChevronRight className="size-4 shrink-0 text-slate-500" />}
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-sm font-semibold text-slate-100">{db.name || db.id}</span>
            <StatusBadge meta={meta} />
            <span className="rounded-md border border-white/10 bg-white/[0.03] px-1.5 py-0.5 text-[10.5px] text-slate-300">
              {engineLabel(db.engine)}
            </span>
            {isExternal ? (
              <span className="rounded-md border border-violet-400/25 bg-violet-400/[0.08] px-1.5 py-0.5 text-[10.5px] text-violet-200">外部</span>
            ) : (
              <span className="rounded-md border border-cyan-400/25 bg-cyan-400/[0.06] px-1.5 py-0.5 text-[10.5px] text-cyan-200">托管</span>
            )}
          </span>
          <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-400">
            <span>主机 {db.host || "—"}{db.port ? `:${db.port}` : ""}</span>
            <span>库 {db.database || "—"}</span>
            <span>绑定应用 {boundApps.length}</span>
            <span>备份 {dumps.count ?? 0}</span>
            {db.sizeBytes ? <span>{fmtBytes(db.sizeBytes)}</span> : null}
          </span>
          {envNames.length > 0 ? (
            <span className="mt-1 flex flex-wrap items-center gap-1">
              {envNames.map((n) => (
                <span key={n} className="mono rounded bg-cyan-400/10 px-1 py-px text-[10px] text-cyan-200">{n}</span>
              ))}
            </span>
          ) : null}
        </span>
        <span className="shrink-0 text-[10.5px] text-slate-500">{fmtTime(dumps.latestAt)}</span>
      </button>

      {expanded ? (
        <div className="space-y-4 border-t border-white/[0.06] px-3.5 py-3.5" data-testid={`deploy-db-detail-${db.id}`}>
          <div className="grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
            <DbCell label="数据库 ID" value={db.id} mono />
            <DbCell label="引擎版本" value={db.engineVersion || db.version || "—"} />
            <DbCell label="配额" value={db.quotaMb ? `${db.quotaMb} MB` : "—"} />
            <DbCell label="大小" value={fmtBytes(db.sizeBytes)} />
            <DbCell label="数据库名" value={db.database || "—"} mono />
            <DbCell label="用户名" value={db.username || "—"} mono />
            <DbCell label="绑定应用" value={boundApps.length > 0 ? boundApps.join(", ") : "—"} mono />
            <DbCell label="环境变量" value={envNames.length > 0 ? envNames.join(", ") : "—"} mono />
          </div>

          {isExternal ? (
            <>
              <InfoBanner tone="amber">
                外部数据库连接串已加密保存，不会回显。发布时通过环境变量注入到绑定应用；外部库不参与自动备份，只读查询同样会脱敏敏感列。
              </InfoBanner>
              <div className="flex flex-wrap items-center gap-2" data-testid={`deploy-db-external-actions-${db.id}`}>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid={`deploy-db-test-saved-${db.id}`}
                  onClick={() => void handleTestSaved()}
                  disabled={savedTestBusy}
                >
                  {savedTestBusy ? <Loader2 className="size-3.5 animate-spin" /> : <ShieldQuestion className="size-3.5" />} 测试已保存连接
                </Button>
                {savedTest ? (
                  <span
                    data-testid={`deploy-db-test-saved-result-${db.id}`}
                    className={cn(
                      "text-[11px]",
                      savedTest.reachable !== false && savedTest.ok !== false ? "text-emerald-300" : "text-amber-300",
                    )}
                  >
                    {savedTest.reachable !== false && savedTest.ok !== false
                      ? `连接正常${savedTest.latencyMs != null ? `（${savedTest.latencyMs} ms）` : ""}`
                      : savedTest.message || savedTest.error || "连接失败"}
                  </span>
                ) : null}
              </div>
            </>
          ) : null}

          {isExternal ? (
            <div className="rounded-xl border border-violet-400/20 bg-violet-400/[0.04] px-3 py-2 text-[11px] leading-relaxed text-violet-100">
              <div className="mb-1 font-semibold">外部数据库不提供自动备份</div>
              请在你的外部数据库服务中自行开启备份；下方仍可使用只读查询控制台查看数据（写操作会被拒绝）。
            </div>
          ) : (
            <BackupsBlock db={db} notify={notify} onChanged={onChanged} />
          )}

          <QueryConsole db={db} notify={notify} />

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-3">
            <span className="text-[11px] text-slate-500">删除数据库会移除记录与绑定，可选择是否清除实际数据。</span>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid={`deploy-db-delete-btn-${db.id}`}
              onClick={() => {
                setDeleteAck(false);
                setDeletePurge(false);
                setDeleteError("");
                setDeleteOpen(true);
              }}
            >
              <Trash2 className="size-3.5" /> 删除数据库
            </Button>
          </div>
        </div>
      ) : null}

      <Dialog open={deleteOpen} onOpenChange={(open) => { if (!open && !deleting) setDeleteOpen(false); }}>
        <DialogContent className="max-w-md" data-testid="deploy-db-delete-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <AlertTriangle className="size-4 text-rose-300" /> 删除数据库
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <div className="text-xs leading-relaxed text-slate-300">
              确定要删除数据库 <span className="font-semibold text-slate-100">{db.name || db.id}</span> 吗？若仍被应用绑定将强制解除绑定。
            </div>
            <Checkbox
              checked={deleteAck}
              onChange={setDeleteAck}
              testId="deploy-db-delete-ack"
              label="我已知晓：数据库删除后不可恢复（备份也不会被保留）。"
            />
            <Checkbox
              checked={deletePurge}
              onChange={setDeletePurge}
              testId="deploy-db-delete-purge"
              label="同时清除实际数据库数据（purge）"
            />
            <ErrorBanner message={deleteError} testId="deploy-db-delete-error" />
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setDeleteOpen(false)} disabled={deleting}>取消</Button>
            <Button
              type="button"
              variant="destructive"
              data-testid="deploy-db-delete-confirm"
              onClick={() => void handleDelete()}
              disabled={!deleteAck || deleting}
            >
              {deleting ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />} 确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function DbCell({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
      <div className="text-[10.5px] text-slate-500">{label}</div>
      <div className={cn("mt-0.5 break-all text-slate-200", mono && "mono text-[11px]")}>{value}</div>
    </div>
  );
}

/* ------------------------------ 备份与恢复 ------------------------------ */

function BackupsBlock({
  db,
  notify,
  onChanged,
}: {
  db: DbSummary;
  notify: (msg: string, type?: NotifyType) => void;
  onChanged: () => void;
}) {
  const [backups, setBackups] = React.useState<BackupInfo[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState("");
  const [backingUp, setBackingUp] = React.useState(false);
  const [restoreTarget, setRestoreTarget] = React.useState<BackupInfo | null>(null);
  const [restoreAck, setRestoreAck] = React.useState(false);
  const [restoring, setRestoring] = React.useState(false);
  const [restoreError, setRestoreError] = React.useState("");

  const loadBackups = React.useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError("");
      try {
        const res = await listBackups(db.id);
        setBackups(asArray(res.items));
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [db.id],
  );

  React.useEffect(() => {
    void loadBackups();
  }, [loadBackups]);

  const handleBackup = async () => {
    setBackingUp(true);
    setError("");
    try {
      await backupDatabase(db.id);
      notify("数据库备份已创建", "success");
      await loadBackups(true);
      onChanged();
    } catch (err) {
      const msg = errorMessage(err);
      setError(msg);
      notify(msg, "error");
    } finally {
      setBackingUp(false);
    }
  };

  const openRestore = (b: BackupInfo) => {
    setRestoreTarget(b);
    setRestoreAck(false);
    setRestoreError("");
  };

  const handleRestore = async () => {
    if (!restoreTarget) return;
    setRestoring(true);
    setRestoreError("");
    try {
      await restoreBackup(db.id, restoreTarget.id);
      notify("数据库已从备份恢复", "success");
      setRestoreTarget(null);
      await loadBackups(true);
      onChanged();
    } catch (err) {
      const msg = errorMessage(err);
      setRestoreError(msg);
      notify(msg, "error");
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div data-testid={`deploy-db-backups-${db.id}`}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-100">
          <HardDriveDownload className="size-4 text-cyan-300" /> 备份（{backups.length}）
        </div>
        <div className="flex items-center gap-1.5">
          <Button type="button" variant="secondary" size="sm" onClick={() => void loadBackups()} disabled={loading}>
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} /> 刷新
          </Button>
          <Button type="button" size="sm" data-testid={`deploy-db-backup-btn-${db.id}`} onClick={() => void handleBackup()} disabled={backingUp}>
            {backingUp ? <Loader2 className="size-3.5 animate-spin" /> : <HardDriveDownload className="size-3.5" />} 立即备份
          </Button>
        </div>
      </div>
      <ErrorBanner message={error} className="mb-2" />

      <div className="mb-2 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
        <Clock className="size-3.5" />
        每日 03:00 自动备份；保留天数在页面顶部「每日备份与保留策略」中设置（默认 7 天）。
      </div>
      {loading && backups.length === 0 ? (
        <div className="text-xs text-slate-500">正在加载备份…</div>
      ) : backups.length === 0 ? (
        <div className="text-xs text-slate-500">暂无备份。点击「立即备份」创建第一个备份。</div>
      ) : (
        <div className="space-y-1.5">
          {backups.map((b) => (
            <div key={b.id} data-testid={`deploy-db-backup-row-${b.id}`} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-xs">
              <div className="min-w-0">
                <div className="mono flex flex-wrap items-center gap-1.5 truncate text-slate-200" title={b.file || ""}>
                  {b.file || b.id}
                  {b.kind === "daily" ? (
                    <span className="rounded-full border border-sky-400/30 bg-sky-400/10 px-1.5 py-px text-[10px] text-sky-200">每日自动</span>
                  ) : b.kind === "pre-deploy" ? (
                    <span className="rounded-full border border-amber-400/30 bg-amber-400/10 px-1.5 py-px text-[10px] text-amber-200">发布前快照</span>
                  ) : b.kind === "manual" ? (
                    <span className="rounded-full border border-white/10 bg-white/[0.04] px-1.5 py-px text-[10px] text-slate-300">手动</span>
                  ) : null}
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[10.5px] text-slate-500">
                  <span>{fmtBytes(b.sizeBytes)}</span>
                  <span>{fmtTime(b.createdAt)}</span>
                  {b.kind && !["daily", "manual", "pre-deploy"].includes(b.kind) ? <span>{b.kind}</span> : null}
                  {b.status ? <span>{b.status}</span> : null}
                  {b.sha256 ? <span className="mono" title={b.sha256}>sha256:{b.sha256.slice(0, 12)}…</span> : null}
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid={`deploy-db-restore-btn-${b.id}`}
                onClick={() => openRestore(b)}
                disabled={restoring}
              >
                <RotateCcw className="size-3.5" /> 恢复
              </Button>
            </div>
          ))}
        </div>
      )}

      <Dialog open={Boolean(restoreTarget)} onOpenChange={(open) => { if (!open && !restoring) setRestoreTarget(null); }}>
        <DialogContent className="max-w-md" data-testid="deploy-db-restore-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <AlertTriangle className="size-4 text-rose-300" /> 恢复数据库备份
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <div className="text-xs leading-relaxed text-slate-300">
              确定将数据库 <span className="font-semibold text-slate-100">{db.name}</span> 恢复到备份{" "}
              <span className="mono text-cyan-200">{restoreTarget?.file || restoreTarget?.id}</span> 吗？
            </div>
            <InfoBanner tone="amber">
              恢复操作会覆盖当前数据库内容，此操作不可撤销。服务端会先在恢复前自动另存一份安全备份（pre-restore），但请确认所选备份正确。
            </InfoBanner>
            <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-[11px] text-slate-400">
              <div>备份文件：<span className="mono text-slate-200">{restoreTarget?.file || restoreTarget?.id}</span></div>
              <div>创建时间：{fmtTime(restoreTarget?.createdAt)} · 大小：{fmtBytes(restoreTarget?.sizeBytes)}</div>
            </div>
            <Checkbox
              checked={restoreAck}
              onChange={setRestoreAck}
              testId="deploy-db-restore-ack"
              label="我已知晓：当前数据库内容将被该备份完全覆盖，且无法撤销。"
            />
            <ErrorBanner message={restoreError} testId="deploy-db-restore-error" />
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setRestoreTarget(null)} disabled={restoring}>
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              data-testid="deploy-db-restore-confirm"
              onClick={() => void handleRestore()}
              disabled={!restoreAck || restoring}
            >
              {restoring ? <Loader2 className="size-4 animate-spin" /> : <RotateCcw className="size-4" />} 确认恢复
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* ------------------------------ 只读查询控制台 ------------------------------ */

const DEFAULT_SQL: Record<string, string> = {
  postgres: "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' LIMIT 20",
  mysql: "SHOW TABLES",
};

function QueryConsole({ db, notify }: { db: DbSummary; notify: (msg: string, type?: NotifyType) => void }) {
  const engine = (db.engine || "postgres").toLowerCase();
  const [sql, setSql] = React.useState(DEFAULT_SQL[engine] || DEFAULT_SQL.postgres);
  const [running, setRunning] = React.useState(false);
  const [result, setResult] = React.useState<QueryResult | null>(null);
  const [error, setError] = React.useState("");

  const run = async () => {
    const text = sql.trim();
    if (!text) {
      setError("请输入 SQL 语句");
      return;
    }
    setRunning(true);
    setError("");
    setResult(null);
    try {
      const res = await queryDatabase(db.id, { sql: text, limit: 100 });
      setResult(res);
    } catch (err) {
      const msg = errorMessage(err);
      setError(msg);
      notify(msg, "error");
    } finally {
      setRunning(false);
    }
  };

  const columns = asArray(result?.columns);
  const rows = asArray(result?.rows);
  const redacted = asArray(result?.redactedColumns);

  return (
    <div data-testid={`deploy-db-query-${db.id}`}>
      <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-100">
        <TerminalSquare className="size-4 text-cyan-300" /> 只读查询控制台
      </div>
      <Textarea
        data-testid="deploy-db-query-input"
        className="mono min-h-[96px] text-xs"
        placeholder="输入只读 SQL（仅允许 SELECT / SHOW / EXPLAIN 等），最多返回 100 行"
        value={sql}
        onChange={(e) => setSql(e.target.value)}
        spellCheck={false}
        disabled={running}
      />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" data-testid="deploy-db-query-run" onClick={() => void run()} disabled={running}>
          {running ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />} 执行
        </Button>
        <span className="text-[11px] text-slate-500">写操作 / DDL 会被服务端拒绝；敏感列会自动脱敏。</span>
      </div>

      {error ? (
        <div
          data-testid="deploy-db-query-error"
          className="mt-3 flex items-start gap-2 rounded-xl border border-rose-400/30 bg-rose-500/[0.08] px-3 py-2 text-xs text-rose-100"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-rose-300" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
        </div>
      ) : null}

      {result ? (
        <div className="mt-3 space-y-2" data-testid="deploy-db-query-result">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-400">
            <span>返回 <span className="mono font-semibold text-slate-200">{result.rowCount ?? rows.length}</span> 行</span>
            {typeof result.durationMs === "number" ? <span>耗时 {result.durationMs} ms</span> : null}
            {result.truncated ? <span className="text-amber-300">结果已截断（上限 {result.limitApplied ?? "—"} 行）</span> : null}
            {result.engine ? <span className="text-slate-500">{engineLabel(result.engine)}</span> : null}
          </div>
          {redacted.length > 0 ? (
            <div
              data-testid="deploy-db-query-redacted"
              className="rounded-xl border border-amber-400/30 bg-amber-400/[0.06] px-3 py-1.5 text-[11px] text-amber-100"
            >
              已脱敏列: {redacted.join(", ")}
            </div>
          ) : null}
          {rows.length === 0 ? (
            <div className="text-xs text-slate-500">查询成功，没有返回数据行。</div>
          ) : (
            <div className="scrollbar-thin max-h-72 overflow-auto rounded-xl border border-white/[0.07] bg-black/25">
              <table className="w-full min-w-max text-left text-[11px]">
                <thead className="sticky top-0 bg-[#0b1224]/95 text-[10.5px] text-slate-400">
                  <tr>
                    {columns.length > 0 ? (
                      columns.map((c, i) => (
                        <th key={`${c}-${i}`} className="mono border-b border-white/[0.08] px-2.5 py-1.5 font-medium">{c}</th>
                      ))
                    ) : (
                      <th className="border-b border-white/[0.08] px-2.5 py-1.5 font-medium">结果</th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, ri) => (
                    <tr key={ri} className="border-b border-white/[0.04] last:border-0">
                      {columns.length > 0 ? (
                        columns.map((_, ci) => (
                          <td key={ci} className="max-w-[280px] truncate px-2.5 py-1.5 text-slate-200" title={cellText(row?.[ci])}>
                            {cellText(row?.[ci])}
                          </td>
                        ))
                      ) : (
                        <td className="px-2.5 py-1.5 text-slate-200">{cellText(row)}</td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
