"use client";

import * as React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  FileCode2,
  FileWarning,
  Info,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  Save,
  ScanSearch,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Users,
  Wrench,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { shieldApi } from "@/lib/panels/servershield/api";
import type {
  PhpFinding,
  PhpFixResult,
  PhpPoolResult,
  PhpScanFinding,
  PhpStatus,
  WebSite,
} from "@/lib/panels/servershield/types";
import {
  CodePre,
  DiffView,
  EmptyHint,
  ErrorBanner,
  Field,
  InfoNote,
  LoadingBlock,
  NativeSelect,
  Pill,
  SectionCard,
  SeverityBadge,
  TableWrap,
  Td,
  Th,
  Toggle,
  formatTime,
  joinList,
  looseBool,
  num,
  parseList,
  type TabProps,
} from "./common";

function fmtSetting(v: unknown): string {
  if (v === undefined || v === null) return "—";
  if (typeof v === "boolean") return v ? "On" : "Off";
  if (Array.isArray(v)) return v.length > 0 ? v.join(", ") : "（空）";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function onOff(v: unknown): boolean {
  return looseBool(v, false);
}

const SETTING_ROWS: { key: string; label: string; risk?: "high" | "medium" | "low"; desc: string }[] = [
  { key: "exposePhp", label: "expose_php", risk: "medium", desc: "在 HTTP 响应头暴露 PHP 版本信息" },
  { key: "displayErrors", label: "display_errors", risk: "high", desc: "向浏览器输出错误信息，可能泄露路径与代码细节" },
  { key: "allowUrlFopen", label: "allow_url_fopen", risk: "medium", desc: "允许通过 URL 打开远程文件" },
  { key: "allowUrlInclude", label: "allow_url_include", risk: "high", desc: "允许 include/require 远程 URL，极易被用于远程代码执行" },
  { key: "openBasedir", label: "open_basedir", risk: "medium", desc: "限制 PHP 可访问的目录范围" },
  { key: "disableFunctions", label: "disable_functions", risk: "low", desc: "禁用危险系统函数（exec/system/shell_exec 等）" },
  { key: "sessionCookieHttponly", label: "session.cookie_httponly", risk: "medium", desc: "禁止脚本读取会话 Cookie" },
  { key: "sessionCookieSecure", label: "session.cookie_secure", risk: "low", desc: "仅在 HTTPS 下发送会话 Cookie" },
  { key: "sessionCookieSamesite", label: "session.cookie_samesite", risk: "low", desc: "跨站请求不携带会话 Cookie" },
  { key: "uploadMaxFilesize", label: "upload_max_filesize", risk: "low", desc: "单文件上传大小上限" },
  { key: "postMaxSize", label: "post_max_size", risk: "low", desc: "POST 请求体大小上限" },
  { key: "displayStartupErrors", label: "display_startup_errors", risk: "low", desc: "显示 PHP 启动阶段错误" },
  { key: "fileUploads", label: "file_uploads", risk: "low", desc: "是否允许文件上传" },
];

const RECOMMENDED_DISABLE_FN = "exec,system,shell_exec,passthru,popen,proc_open,pcntl_exec";

export function PhpTab({ notify, refreshTick }: TabProps) {
  const [status, setStatus] = React.useState<PhpStatus | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const [findings, setFindings] = React.useState<PhpFinding[]>([]);
  const [findingsLoading, setFindingsLoading] = React.useState(false);
  const [findingsError, setFindingsError] = React.useState<string | null>(null);
  const [selected, setSelected] = React.useState<string[]>([]);
  const [fixBusy, setFixBusy] = React.useState(false);

  /* 修复预览 */
  const [previewOpen, setPreviewOpen] = React.useState(false);
  const [previewText, setPreviewText] = React.useState("");
  const [previewResult, setPreviewResult] = React.useState<PhpFixResult | null>(null);
  const [applyBusy, setApplyBusy] = React.useState(false);
  const [applyResult, setApplyResult] = React.useState<{ ok: boolean; text: string } | null>(null);

  /* Pool 隔离 */
  const [sites, setSites] = React.useState<WebSite[]>([]);
  const [poolSite, setPoolSite] = React.useState("");
  const [poolUser, setPoolUser] = React.useState("");
  const [poolDisableFn, setPoolDisableFn] = React.useState(RECOMMENDED_DISABLE_FN);
  const [poolOpenBasedir, setPoolOpenBasedir] = React.useState(true);
  const [poolBusy, setPoolBusy] = React.useState<"preview" | "save" | null>(null);
  const [poolResult, setPoolResult] = React.useState<PhpPoolResult | null>(null);
  const [poolPreview, setPoolPreview] = React.useState("");
  const [poolError, setPoolError] = React.useState<string | null>(null);

  /* 代码扫描 */
  const [scanSite, setScanSite] = React.useState("");
  const [scanning, setScanning] = React.useState(false);
  const [scanError, setScanError] = React.useState<string | null>(null);
  const [scanFindings, setScanFindings] = React.useState<PhpScanFinding[] | null>(null);
  const [scanAt, setScanAt] = React.useState("");

  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadStatus = React.useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoading(true);
    try {
      const res = await shieldApi.getPhpStatus();
      if (!mountedRef.current) return;
      setStatus(res);
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      const st = err instanceof Error && "status" in err ? (err as { status?: number }).status : 0;
      if (st === 404 || st === 503) {
        setStatus({ available: false, note: "PHP 检测模块暂不可用" });
        setError(null);
      } else {
        setError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  const loadFindings = React.useCallback(async () => {
    setFindingsLoading(true);
    setFindingsError(null);
    try {
      const res = await shieldApi.getPhpFindings();
      if (!mountedRef.current) return;
      const list = res.items || res.findings || [];
      setFindings(list);
      setSelected((prev) => prev.filter((id) => list.some((f) => f.id === id && f.fixable !== false)));
    } catch (err) {
      if (!mountedRef.current) return;
      const st = err instanceof Error && "status" in err ? (err as { status?: number }).status : 0;
      if (st === 404) setFindings([]);
      else setFindingsError(errorMessage(err));
    } finally {
      if (mountedRef.current) setFindingsLoading(false);
    }
  }, []);

  const loadSites = React.useCallback(async () => {
    try {
      const res = await shieldApi.getPhpSites();
      if (!mountedRef.current) return;
      const list = res.sites || res.items || [];
      setSites(list);
    } catch {
      if (!mountedRef.current) return;
      try {
        const res = await shieldApi.getWebSites();
        if (mountedRef.current) setSites(res.sites || []);
      } catch {
        if (mountedRef.current) setSites([]);
      }
    }
  }, []);

  React.useEffect(() => {
    void loadStatus();
    void loadFindings();
    void loadSites();
  }, [loadStatus, loadFindings, loadSites]);

  const firstTickRef = React.useRef(true);
  React.useEffect(() => {
    if (firstTickRef.current) {
      firstTickRef.current = false;
      return;
    }
    void loadStatus({ silent: true });
    void loadFindings();
    void loadSites();
  }, [refreshTick, loadStatus, loadFindings, loadSites]);

  const toggleSelect = (id: string) => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const selectAllFixable = () => {
    const fixable = findings.filter((f) => f.fixable !== false).map((f) => f.id);
    setSelected(fixable);
  };

  /* 修复：先 dryRun 预览 */
  const openFixPreview = async () => {
    if (selected.length === 0) {
      notify("请先勾选需要修复的配置项", "error");
      return;
    }
    setFixBusy(true);
    setApplyResult(null);
    try {
      const res = await shieldApi.fixPhp({ ids: selected, dryRun: true });
      if (!mountedRef.current) return;
      setPreviewResult(res);
      setPreviewText(res.preview || res.diff || res.message || `将写入 PHP 加固配置（${selected.length} 项）：\n${selected.map((id) => `+ ${id}`).join("\n")}`);
      setPreviewOpen(true);
    } catch (err) {
      notify(`生成修复预览失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setFixBusy(false);
    }
  };

  const applyFix = async () => {
    setApplyBusy(true);
    try {
      const res = await shieldApi.fixPhp({ ids: selected, dryRun: false });
      if (!mountedRef.current) return;
      const msg = res.message || `已修复 ${selected.length} 项 PHP 配置`;
      setPreviewOpen(false);
      setApplyResult({ ok: true, text: msg });
      notify("PHP 配置修复已应用", "success");
      setSelected([]);
      void loadStatus({ silent: true });
      void loadFindings();
    } catch (err) {
      const msg = errorMessage(err);
      setPreviewOpen(false);
      setApplyResult({ ok: false, text: msg });
      notify(`应用修复失败：${msg}`, "error");
    } finally {
      if (mountedRef.current) setApplyBusy(false);
    }
  };

  /* Pool 隔离 */
  const buildPoolBody = (dryRun: boolean) => {
    const fn = parseList(poolDisableFn);
    return {
      siteId: poolSite,
      ...(poolUser.trim() ? { user: poolUser.trim() } : {}),
      disableFunctions: fn,
      openBasedir: poolOpenBasedir,
      ...(dryRun ? { dryRun: true } : {}),
    };
  };

  const previewPool = async () => {
    if (!poolSite) {
      setPoolError("请选择需要隔离的站点");
      return;
    }
    setPoolBusy("preview");
    setPoolError(null);
    try {
      const res = await shieldApi.savePhpPool(buildPoolBody(true));
      if (!mountedRef.current) return;
      setPoolResult(res);
      setPoolPreview(res.preview || res.content || res.diff || res.message || "");
      notify("已生成 FPM pool 片段预览", "info");
    } catch (err) {
      const msg = errorMessage(err);
      setPoolError(msg);
      notify(`生成预览失败：${msg}`, "error");
    } finally {
      if (mountedRef.current) setPoolBusy(null);
    }
  };

  const savePool = async () => {
    if (!poolSite) {
      setPoolError("请选择需要隔离的站点");
      return;
    }
    setPoolBusy("save");
    setPoolError(null);
    try {
      const res = await shieldApi.savePhpPool(buildPoolBody(false));
      if (!mountedRef.current) return;
      setPoolResult(res);
      if (res.preview || res.content) setPoolPreview(res.preview || res.content || "");
      notify(res.message || "站点 PHP pool 隔离配置已保存", "success");
      void loadStatus({ silent: true });
    } catch (err) {
      const msg = errorMessage(err);
      setPoolError(msg);
      notify(`保存 pool 配置失败：${msg}`, "error");
    } finally {
      if (mountedRef.current) setPoolBusy(null);
    }
  };

  /* 代码扫描 */
  const runScan = async () => {
    setScanning(true);
    setScanError(null);
    try {
      const res = await shieldApi.scanPhpCode(scanSite ? { siteId: scanSite } : {});
      if (!mountedRef.current) return;
      const list = res.findings || res.items || [];
      setScanFindings(list);
      setScanAt(new Date().toISOString());
      notify(list.length > 0 ? `PHP 代码扫描完成：发现 ${list.length} 处可疑代码` : "PHP 代码扫描完成：未发现可疑代码", list.length > 0 ? "info" : "success");
    } catch (err) {
      const msg = errorMessage(err);
      setScanError(msg);
      notify(`PHP 代码扫描失败：${msg}`, "error");
    } finally {
      if (mountedRef.current) setScanning(false);
    }
  };

  const available = status?.available !== false && status?.installed !== false;
  const settings = status?.settings || {};
  const pools = status?.pools || [];
  const fixableCount = findings.filter((f) => f.fixable !== false).length;

  if (loading && !status) {
    return (
      <div className="space-y-3" data-testid="shield-php-tab">
        <LoadingBlock text="正在检测 PHP 环境…" testId="php-loading" className="min-h-[200px]" />
      </div>
    );
  }

  if (!status || !available) {
    return (
      <div className="space-y-3" data-testid="shield-php-tab">
        {error ? <ErrorBanner message={`检测 PHP 环境失败：${error}`} onRetry={() => void loadStatus()} /> : null}
        <SectionCard tone="amber" title="PHP 网站安全" icon={<FileCode2 />} testId="php-unavailable-card">
          <EmptyHint
            icon={<FileCode2 />}
            title="当前环境未安装 PHP 或 PHP 安全能力不可用"
            description={status?.note || "未检测到 php / php-fpm 可执行文件或 php.ini 配置。安装 PHP 后重新打开此页签即可使用状态检测、配置加固、pool 隔离与代码扫描。"}
            action={
              <Button type="button" size="sm" variant="secondary" onClick={() => void loadStatus()} data-testid="btn-php-recheck">
                <RefreshCw className="size-3.5" />
                重新检测
              </Button>
            }
            testId="php-unavailable"
          />
        </SectionCard>
      </div>
    );
  }

  return (
    <div className="space-y-3" data-testid="shield-php-tab">
      {/* 状态卡 */}
      <SectionCard
        tone="violet"
        title="PHP 运行环境"
        subtitle={status.iniFile ? <span className="mono">{status.iniFile}</span> : "php.ini 与 php-fpm 状态"}
        icon={<FileCode2 />}
        testId="php-status-card"
        actions={
          <Button type="button" size="sm" variant="ghost" className="h-8 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={() => void loadStatus({ silent: true })}>
            <RefreshCw className="size-3.5" />
            刷新
          </Button>
        }
      >
        {error ? <ErrorBanner className="mb-3" message={error} onRetry={() => void loadStatus()} /> : null}
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4" data-testid="php-status">
          <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
            <div className="text-[11px] text-slate-500">PHP 版本</div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <span className="mono text-lg font-semibold text-slate-100" data-testid="php-version">
                {status.version || "—"}
              </span>
              {status.eol ? (
                <Pill tone="rose" testId="php-eol-badge">
                  已停止维护 EOL
                </Pill>
              ) : (
                <Pill tone="emerald">受支持</Pill>
              )}
            </div>
          </div>
          <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
            <div className="text-[11px] text-slate-500">PHP-FPM 状态</div>
            <div className="mt-1.5 flex items-center gap-1.5">
              <Pill tone={status.fpmActive ? "emerald" : "amber"} testId="php-fpm-badge">
                {status.fpmActive ? "运行中" : "未运行"}
              </Pill>
            </div>
          </div>
          <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
            <div className="text-[11px] text-slate-500">Pool 数量</div>
            <div className="mono mt-1 text-lg font-semibold text-cyan-200" data-testid="php-pools-count">
              {pools.length}
            </div>
          </div>
          <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
            <div className="text-[11px] text-slate-500">危险配置项</div>
            <div className="mono mt-1 text-lg font-semibold text-amber-200" data-testid="php-findings-count">
              {findings.length}
            </div>
          </div>
        </div>
        <div className="mono mt-2.5 break-all text-[11px] text-slate-500">INI 文件：{status.iniFile || "—"}</div>
        {status.eol ? (
          <InfoNote tone="rose" className="mt-3">
            当前 PHP 版本已停止官方安全维护（EOL），建议尽快升级到受支持的版本。
          </InfoNote>
        ) : null}
        {pools.length > 0 ? (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {pools.map((p) => (
              <span key={p.name} className="mono inline-flex items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.02] px-2 py-1 text-[10.5px] text-slate-300">
                <Layers className="size-3 text-violet-300" />
                {p.name}
                {p.user ? <span className="text-slate-500">· {p.user}</span> : null}
                {p.listen ? <span className="text-slate-500">· {p.listen}</span> : null}
              </span>
            ))}
          </div>
        ) : null}
      </SectionCard>

      {/* 危险配置 + 设置表 */}
      <div className="grid gap-3 lg:grid-cols-12">
        <SectionCard
          className="lg:col-span-5"
          tone="rose"
          title="危险配置项"
          subtitle={findingsError ? "读取失败" : `可修复 ${fixableCount} / ${findings.length} 项`}
          icon={<ShieldAlert />}
          testId="php-findings-card"
          actions={
            <>
              <Button type="button" size="sm" variant="ghost" className="h-8 px-2 text-[11px] text-slate-400" onClick={() => void loadFindings()} disabled={findingsLoading}>
                <RefreshCw className={cn("size-3.5", findingsLoading && "animate-spin")} />
              </Button>
              <Button type="button" size="sm" variant="secondary" className="h-8" onClick={selectAllFixable} disabled={fixableCount === 0} data-testid="btn-php-fix-select-all">
                全选
              </Button>
              <Button type="button" size="sm" variant="success" className="h-8" onClick={() => void openFixPreview()} disabled={fixBusy || selected.length === 0} data-testid="btn-php-fix">
                {fixBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Wrench className="size-3.5" />}
                修复所选（{selected.length}）
              </Button>
            </>
          }
        >
          {findingsError ? <ErrorBanner className="mb-3" message={`读取危险配置项失败：${findingsError}`} onRetry={() => void loadFindings()} /> : null}
          {applyResult ? (
            <InfoNote tone={applyResult.ok ? "emerald" : "rose"} className="mb-3" testId="php-fix-result">
              {applyResult.text}
            </InfoNote>
          ) : null}
          {findingsLoading && findings.length === 0 ? (
            <LoadingBlock text="正在分析 php.ini…" />
          ) : findings.length === 0 ? (
            <EmptyHint icon={<ShieldCheck />} title="未发现危险配置" description="当前 php.ini 的关键安全配置均符合推荐值。" testId="php-findings-empty" />
          ) : (
            <ul className="space-y-2" data-testid="php-findings">
              {findings.map((f) => {
                const fixable = f.fixable !== false;
                const checked = selected.includes(f.id);
                return (
                  <li
                    key={f.id}
                    data-testid={`php-finding-${f.id}`}
                    className={cn(
                      "rounded-xl border p-3 transition-all",
                      checked ? "border-cyan-400/40 bg-cyan-500/[0.07]" : f.severity === "high" || f.severity === "critical" ? "border-rose-400/25 bg-rose-500/[0.05]" : "border-white/[0.07] bg-white/[0.02]",
                    )}
                  >
                    <div className="flex items-start gap-2.5">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!fixable}
                        onChange={() => toggleSelect(f.id)}
                        className="mt-0.5 size-3.5 accent-cyan-400 disabled:opacity-40"
                        data-testid={`php-fix-check-${f.id}`}
                        aria-label={`选择修复 ${f.title}`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <SeverityBadge severity={f.severity} />
                          <span className="text-xs font-medium text-slate-100">{f.title}</span>
                          {!fixable ? <Pill tone="slate">需手动处理</Pill> : null}
                        </div>
                        <div className="mt-1.5 grid gap-1 text-[11px] sm:grid-cols-2">
                          <div className="rounded-lg border border-rose-400/15 bg-rose-500/[0.05] px-2 py-1">
                            <span className="text-slate-500">当前：</span>
                            <span className="mono break-all text-rose-200">{f.current ?? "—"}</span>
                          </div>
                          <div className="rounded-lg border border-emerald-400/15 bg-emerald-500/[0.05] px-2 py-1">
                            <span className="text-slate-500">建议：</span>
                            <span className="mono break-all text-emerald-200">{f.expected ?? "—"}</span>
                          </div>
                        </div>
                        <div className="mono mt-1 text-[10px] text-slate-600">{f.id}</div>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="mt-2.5 text-[10.5px] text-slate-500">修复会写入 99-nebula-shield.ini 到 FPM conf.d 并校验配置；建议在低峰期操作。</div>
        </SectionCard>

        <SectionCard
          className="lg:col-span-7"
          tone="cyan"
          title="当前 PHP 配置"
          subtitle="来自 php.ini 的关键安全相关项"
          icon={<Settings2 />}
          testId="php-settings-card"
        >
          <TableWrap testId="php-settings-table">
            <thead>
              <tr>
                <Th>配置项</Th>
                <Th>当前值</Th>
                <Th>风险</Th>
                <Th>说明</Th>
              </tr>
            </thead>
            <tbody>
              {SETTING_ROWS.map((row) => {
                const val = settings[row.key];
                const risky =
                  row.risk === "high" || row.risk === "medium" || row.risk === "low"
                    ? (row.key === "displayErrors" || row.key === "allowUrlInclude" || row.key === "displayStartupErrors"
                        ? onOff(val)
                        : row.key === "exposePhp" || row.key === "allowUrlFopen"
                          ? onOff(val)
                          : row.key === "sessionCookieHttponly" || row.key === "sessionCookieSecure"
                            ? !onOff(val) && val !== undefined
                            : row.key === "openBasedir"
                              ? !val || val === "无"
                              : row.key === "disableFunctions"
                                ? (Array.isArray(val) ? val.length === 0 : !val || val === "无" || val === "（空）")
                                : false)
                    : false;
                return (
                  <tr key={row.key}>
                    <Td className="mono whitespace-nowrap text-slate-100">{row.label}</Td>
                    <Td className="mono max-w-[220px] break-all text-[11px] text-slate-300" data-testid={`php-setting-${row.key}`}>
                      {val === undefined ? "—" : fmtSetting(val)}
                    </Td>
                    <Td>
                      {row.risk ? <Pill tone={row.risk === "high" ? "rose" : row.risk === "medium" ? "amber" : "sky"}>{row.risk === "high" ? "高" : row.risk === "medium" ? "中" : "低"}</Pill> : <span className="text-slate-600">—</span>}
                    </Td>
                    <Td className="text-[11px] text-slate-400">
                      <span>{row.desc}</span>
                      {risky ? <span className="ml-1.5 text-rose-300">当前存在风险</span> : null}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </TableWrap>
        </SectionCard>
      </div>

      {/* Pool 隔离 + 代码扫描 */}
      <div className="grid gap-3 lg:grid-cols-12">
        <SectionCard className="lg:col-span-6" tone="emerald" title="站点 Pool 隔离" subtitle="为站点生成独立 FPM pool：独立用户、open_basedir、禁用危险函数" icon={<Users />} testId="php-pool-card">
          <div className="space-y-3" data-testid="php-pool-form">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="隔离站点" htmlFor="php-pool-site">
                <NativeSelect value={poolSite} onChange={setPoolSite} testId="php-pool-site" ariaLabel="隔离站点">
                  <option value="">请选择站点</option>
                  {sites.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name || s.id}
                      {s.root ? `（${s.root}）` : ""}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
              <Field label="运行用户" htmlFor="php-pool-user" hint="留空则使用与站点匹配的默认 www-data / nginx 用户">
                <Input id="php-pool-user" value={poolUser} onChange={(e) => setPoolUser(e.target.value)} placeholder="如 www-data" className="mono h-9" data-testid="php-pool-user" />
              </Field>
            </div>
            <Field label="禁用函数（逗号或换行分隔）" htmlFor="php-pool-disable-fn" hint="将写入 php_admin_value[disable_functions]">
              <Input id="php-pool-disable-fn" value={poolDisableFn} onChange={(e) => setPoolDisableFn(e.target.value)} className="mono h-9 text-xs" data-testid="php-pool-disable-fn" />
            </Field>
            <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2.5">
              <div>
                <div className="text-xs font-medium text-slate-100">启用 open_basedir 限制</div>
                <div className="mt-0.5 text-[11px] text-slate-400">将站点根目录加入 php_admin_value[open_basedir]，限制 PHP 访问其它目录</div>
              </div>
              <Toggle checked={poolOpenBasedir} onChange={setPoolOpenBasedir} tone="emerald" testId="php-pool-open-basedir" ariaLabel="启用 open_basedir 限制" />
            </div>
            {poolError ? <ErrorBanner message={poolError} testId="php-pool-error" /> : null}
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button type="button" size="sm" variant="outline" className="h-8" disabled={Boolean(poolBusy) || !poolSite} onClick={() => void previewPool()} data-testid="btn-php-pool-preview">
                {poolBusy === "preview" ? <Loader2 className="size-3.5 animate-spin" /> : <Info className="size-3.5" />}
                生成预览
              </Button>
              <Button type="button" size="sm" variant="success" className="h-8" disabled={Boolean(poolBusy) || !poolSite} onClick={() => void savePool()} data-testid="btn-php-pool-save">
                {poolBusy === "save" ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                保存 Pool 配置
              </Button>
            </div>
            {poolPreview || poolResult ? (
              <div data-testid="php-pool-preview">
                {poolResult?.message && !poolPreview ? <InfoNote tone="emerald" className="mb-2">{poolResult.message}</InfoNote> : null}
                {poolPreview ? <CodePre text={poolPreview} maxHeight="max-h-64" /> : null}
                {!poolPreview && poolResult?.file ? <div className="mono text-[11px] text-slate-400">写入文件：{poolResult.file}</div> : null}
              </div>
            ) : null}
          </div>
        </SectionCard>

        <SectionCard
          className="lg:col-span-6"
          tone="rose"
          title="PHP 危险代码扫描"
          subtitle="检测 eval / 变量函数 / Webshell / include($_ 等高危代码"
          icon={<ScanSearch />}
          testId="php-scan-card"
          actions={
            <Button type="button" size="sm" variant="success" className="h-8" disabled={scanning} onClick={() => void runScan()} data-testid="btn-php-scan">
              {scanning ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
              开始扫描
            </Button>
          }
        >
          <Field label="扫描范围" htmlFor="php-scan-site" hint="选择「全部站点」将扫描所有已发现的站点根目录">
            <NativeSelect value={scanSite} onChange={setScanSite} testId="php-scan-site" ariaLabel="扫描站点">
              <option value="">全部站点</option>
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name || s.id}
                </option>
              ))}
            </NativeSelect>
          </Field>
          {scanError ? <ErrorBanner className="mt-3" message={`扫描失败：${scanError}`} onRetry={() => void runScan()} /> : null}
          {scanning && !scanFindings ? (
            <LoadingBlock className="mt-3" text="正在扫描 PHP 代码…" />
          ) : scanFindings === null ? (
            <EmptyHint className="mt-3" icon={<Code2 />} title="尚未执行代码扫描" description="点击「开始扫描」检查站点 PHP 文件中的可疑代码。" testId="php-scan-idle" />
          ) : scanFindings.length === 0 ? (
            <EmptyHint className="mt-3" icon={<ShieldCheck />} title="未发现可疑代码" description={`扫描完成${scanAt ? `（${formatTime(scanAt)}）` : ""}，未命中危险代码特征。`} testId="php-scan-empty" />
          ) : (
            <div className="mt-3">
              <div className="mb-2 text-[11.5px] text-rose-200">发现 {scanFindings.length} 处可疑代码，请人工确认后处理。</div>
              <div className="scrollbar-thin max-h-80 overflow-y-auto rounded-xl border border-white/[0.06]" data-testid="php-scan-findings">
                <TableWrap>
                  <thead>
                    <tr>
                      <Th>路径:行号</Th>
                      <Th>规则</Th>
                      <Th>级别</Th>
                      <Th>片段</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {scanFindings.map((f, idx) => (
                      <tr key={`${f.path}-${f.line}-${idx}`} data-testid={`php-scan-finding-${idx}`}>
                        <Td className="mono max-w-[180px] break-all text-slate-100">
                          {f.path}
                          {f.line ? <span className="text-cyan-300">:{f.line}</span> : null}
                        </Td>
                        <Td className="max-w-[140px] break-words text-slate-300">{f.rule || f.title || "—"}</Td>
                        <Td>{f.severity ? <SeverityBadge severity={f.severity} /> : <Pill tone="slate">提示</Pill>}</Td>
                        <Td className="mono max-w-[220px] break-all text-[10.5px] text-slate-400">{f.snippet || "—"}</Td>
                      </tr>
                    ))}
                  </tbody>
                </TableWrap>
              </div>
            </div>
          )}
        </SectionCard>
      </div>

      {/* 修复预览弹窗 */}
      <Dialog open={previewOpen} onOpenChange={(v) => (!applyBusy ? setPreviewOpen(v) : undefined)}>
        <DialogContent className="max-w-2xl" data-testid="php-fix-preview-dialog">
          <DialogHeader>
            <div className="flex items-center gap-2.5">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-emerald-400/30 bg-emerald-500/12 text-emerald-300">
                <Wrench className="size-4" />
              </span>
              <div>
                <DialogTitle>PHP 配置修复预览</DialogTitle>
                <DialogDescription>确认将写入的加固配置内容；应用后会校验 php-fpm 配置并重载。</DialogDescription>
              </div>
            </div>
          </DialogHeader>
          <DialogBody className="space-y-2">
            {previewResult?.diff && previewResult?.preview ? (
              <DiffView diff={previewResult.diff} testId="php-fix-diff" />
            ) : previewResult?.diff ? (
              <DiffView diff={previewResult.diff} testId="php-fix-diff" />
            ) : null}
            <div data-testid="php-fix-preview">
              <CodePre text={previewText} testId="php-fix-preview-text" maxHeight="max-h-72" />
            </div>
            {previewResult?.files && previewResult.files.length > 0 ? (
              <div className="mono text-[11px] text-slate-500">目标文件：{previewResult.files.join(", ")}</div>
            ) : null}
            <InfoNote tone="amber">修复仅影响当前 PHP 版本的 FPM conf.d；如存在多个 PHP 版本会分别写入。建议先在测试站点验证。</InfoNote>
          </DialogBody>
          <DialogFooter>
            <Button type="button" size="sm" variant="outline" onClick={() => setPreviewOpen(false)} disabled={applyBusy}>
              取消
            </Button>
            <Button type="button" size="sm" variant="success" onClick={() => void applyFix()} disabled={applyBusy} data-testid="btn-php-fix-apply">
              {applyBusy ? <Loader2 className="size-3.5 animate-spin" /> : <CheckCircle2 className="size-3.5" />}
              确认修复
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {status.note ? <InfoNote tone="slate">{status.note}</InfoNote> : null}
    </div>
  );
}

export default PhpTab;
