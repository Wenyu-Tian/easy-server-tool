"use client";

import * as React from "react";
import {
  AlertTriangle,
  Bug,
  CheckCircle2,
  FileCode2,
  FileDiff,
  FileSearch,
  FileWarning,
  Globe,
  Info,
  Layers,
  Loader2,
  Lock,
  RefreshCw,
  RotateCcw,
  Save,
  ScanSearch,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Archive,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { shieldApi } from "@/lib/panels/servershield/api";
import type {
  WebIntegrityChange,
  WebIntegrityResponse,
  WebSite,
  WebWafRules,
  WebshellFinding,
} from "@/lib/panels/servershield/types";
import {
  CodePre,
  ConfirmDialog,
  EmptyHint,
  ErrorBanner,
  Field,
  InfoNote,
  LoadingBlock,
  NativeSelect,
  Pill,
  SectionCard,
  SubTabs,
  TableWrap,
  Td,
  Th,
  Toggle,
  formatBytes,
  formatTime,
  joinList,
  looseBool,
  num,
  parseList,
  riskLabel,
  severityMeta,
  type TabProps,
} from "./common";

type SubTab = "waf" | "ratelimit" | "ip" | "integrity" | "webshell";

const WAF_RULES: { key: keyof WebWafRules; label: string; desc: string }[] = [
  { key: "sqli", label: "SQL 注入", desc: "拦截 UNION SELECT / sleep() / 注释注入等特征" },
  { key: "xss", label: "XSS 跨站脚本", desc: "拦截 script 标签、事件处理器、javascript: 等" },
  { key: "traversal", label: "路径穿越", desc: "拦截 ../、/etc/passwd 等目录穿越尝试" },
  { key: "rce", label: "命令 / 代码执行", desc: "拦截 eval、base64_decode、system 等危险参数" },
  { key: "scanner", label: "漏洞扫描器", desc: "拦截常见扫描器探测路径（/wp-admin、/.git 等）" },
  { key: "sensitivePath", label: "敏感路径", desc: "保护 /.git、/.env、/wp-config.php.bak、/phpinfo.php 等" },
  { key: "badMethod", label: "危险请求方法", desc: "拦截 TRACE、PUT 等非必要 HTTP 方法" },
  { key: "userAgent", label: "恶意 User-Agent", desc: "拦截 sqlmap、nikto、nmap、masscan、dirbuster 等" },
];

function defaultWafRules(): WebWafRules {
  return { sqli: true, xss: true, traversal: true, rce: true, scanner: true, sensitivePath: true, badMethod: true, userAgent: true };
}

function normalizeWafRules(r?: Partial<WebWafRules>): WebWafRules {
  const d = defaultWafRules();
  if (!r) return d;
  return {
    sqli: looseBool(r.sqli, d.sqli),
    xss: looseBool(r.xss, d.xss),
    traversal: looseBool(r.traversal, d.traversal),
    rce: looseBool(r.rce, d.rce),
    scanner: looseBool(r.scanner, d.scanner),
    sensitivePath: looseBool(r.sensitivePath, d.sensitivePath),
    badMethod: looseBool(r.badMethod, d.badMethod),
    userAgent: looseBool(r.userAgent, d.userAgent),
  };
}

function changeLabel(change: string): { label: string; tone: "emerald" | "amber" | "rose" | "slate" } {
  if (change === "added") return { label: "新增", tone: "amber" };
  if (change === "modified") return { label: "修改", tone: "rose" };
  if (change === "deleted") return { label: "删除", tone: "rose" };
  return { label: change || "变化", tone: "slate" };
}

export function WebTab({ notify, refreshTick }: TabProps) {
  const [sites, setSites] = React.useState<WebSite[]>([]);
  const [nginxNote, setNginxNote] = React.useState<string>("");
  const [nginxAvailable, setNginxAvailable] = React.useState<boolean>(true);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const [selectedId, setSelectedId] = React.useState<string>("");
  const [detail, setDetail] = React.useState<WebSite | null>(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [detailError, setDetailError] = React.useState<string | null>(null);
  const [sub, setSub] = React.useState<SubTab>("waf");

  /* WAF 表单 */
  const [wafEnabled, setWafEnabled] = React.useState(false);
  const [wafMode, setWafMode] = React.useState("observe");
  const [wafRules, setWafRules] = React.useState<WebWafRules>(defaultWafRules());
  const [wafBusy, setWafBusy] = React.useState(false);

  /* 限速表单 */
  const [rlEnabled, setRlEnabled] = React.useState(false);
  const [rlRate, setRlRate] = React.useState("60");
  const [rlBurst, setRlBurst] = React.useState("20");
  const [rlZone, setRlZone] = React.useState("ip");
  const [rlBusy, setRlBusy] = React.useState(false);

  /* IP 规则 */
  const [ipAllow, setIpAllow] = React.useState("");
  const [ipDeny, setIpDeny] = React.useState("");
  const [ipBusy, setIpBusy] = React.useState(false);

  /* 防篡改 */
  const [integrity, setIntegrity] = React.useState<WebIntegrityResponse | null>(null);
  const [integrityLoading, setIntegrityLoading] = React.useState(false);
  const [integrityBusy, setIntegrityBusy] = React.useState<string | null>(null);
  const [integrityError, setIntegrityError] = React.useState<string | null>(null);
  const [restoreTarget, setRestoreTarget] = React.useState<WebIntegrityChange | null>(null);

  /* Webshell */
  const [wsFindings, setWsFindings] = React.useState<WebshellFinding[] | null>(null);
  const [wsScanning, setWsScanning] = React.useState(false);
  const [wsError, setWsError] = React.useState<string | null>(null);
  const [wsBusy, setWsBusy] = React.useState<string | null>(null);
  const [wsDelete, setWsDelete] = React.useState<{ f: WebshellFinding; idx: number } | null>(null);

  const [snippet, setSnippet] = React.useState("");

  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /* 站点列表 */
  const loadSites = React.useCallback(async (opts?: { silent?: boolean; refresh?: boolean }) => {
    if (!opts?.silent) setLoading(true);
    try {
      const res = await shieldApi.getWebSites({ refresh: opts?.refresh });
      if (!mountedRef.current) return;
      const list = res.sites || [];
      setSites(list);
      setError(null);
      const nginxInfo = res.nginx || {};
      const avail = res.nginxAvailable !== undefined ? res.nginxAvailable !== false : nginxInfo.available !== false;
      setNginxAvailable(avail);
      const note = res.note || res.nginxNote || nginxInfo.note || "";
      setNginxNote(note);
      setSelectedId((prev) => {
        if (prev && list.some((s) => s.id === prev)) return prev;
        return list[0]?.id || "";
      });
    } catch (err) {
      if (!mountedRef.current) return;
      const st = err instanceof Error && "status" in err ? (err as { status?: number }).status : 0;
      if (st === 404) {
        setSites([]);
        setError(null);
        setNginxAvailable(false);
        setNginxNote("网站安全模块暂不可用（接口未就绪或当前平台不支持 Nginx 站点发现）。");
      } else {
        setError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadSites();
  }, [loadSites]);

  const firstTickRef = React.useRef(true);
  React.useEffect(() => {
    if (firstTickRef.current) {
      firstTickRef.current = false;
      return;
    }
    void loadSites({ silent: true, refresh: true });
  }, [refreshTick, loadSites]);

  /* 站点详情 */
  const loadDetail = React.useCallback(async (id: string) => {
    if (!id) {
      setDetail(null);
      return;
    }
    setDetailLoading(true);
    setDetailError(null);
    try {
      const raw = await shieldApi.getWebSite(id, true);
      const site: WebSite | null = raw && typeof raw === "object" ? ((raw as unknown as { site?: WebSite }).site || (raw as WebSite)) : null;
      if (!mountedRef.current) return;
      if (!site) {
        setDetail(null);
        return;
      }
      setDetail(site);
      setWafEnabled(Boolean(site.wafEnabled ?? (site.wafMode && site.wafMode !== "off")));
      setWafMode(site.wafMode && site.wafMode !== "off" ? site.wafMode : "observe");
      setWafRules(normalizeWafRules(site.wafRules));
      setRlEnabled(Boolean(site.rateLimitEnabled));
      setRlRate(String(site.rateLimitRate ?? 60));
      setRlBurst(String(site.rateLimitBurst ?? 20));
      setRlZone(site.rateLimitZone || "ip");
      setIpAllow(joinList(site.ipRules?.allow));
      setIpDeny(joinList(site.ipRules?.deny));
      setSnippet(site.snippet || "");
    } catch (err) {
      if (!mountedRef.current) return;
      const st = err instanceof Error && "status" in err ? (err as { status?: number }).status : 0;
      if (st === 404) {
        setDetailError("站点不存在或已被删除");
      } else {
        setDetailError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current) setDetailLoading(false);
    }
  }, []);

  React.useEffect(() => {
    setDetail(null);
    setIntegrity(null);
    setIntegrityError(null);
    setWsFindings(null);
    setWsError(null);
    setSnippet("");
    if (!selectedId) return;
    void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  /* 防篡改数据 */
  const detailRef = React.useRef<WebSite | null>(null);
  detailRef.current = detail;
  const loadIntegrity = React.useCallback(async (id: string) => {
    if (!id) return;
    setIntegrityLoading(true);
    setIntegrityError(null);
    try {
      const res = await shieldApi.getWebIntegrity(id);
      if (!mountedRef.current) return;
      setIntegrity(res || { changes: [] });
    } catch (err) {
      if (!mountedRef.current) return;
      const st = err instanceof Error && "status" in err ? (err as { status?: number }).status : 0;
      if (st === 404) {
        setIntegrity({ changes: [], baselineAt: detailRef.current?.integrity?.baselineAt, files: detailRef.current?.integrity?.files });
      } else {
        setIntegrityError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current) setIntegrityLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (sub === "integrity" && selectedId) void loadIntegrity(selectedId);
  }, [sub, selectedId, loadIntegrity]);

  /* 保存类操作（返回 ok 便于展示结果） */
  const applyMutation = async (label: string, fn: () => Promise<{ ok?: boolean; message?: string; warning?: string; snippet?: string; diff?: string; [k: string]: unknown }>, setBusy: (b: boolean) => void) => {
    setBusy(true);
    try {
      const res = await fn();
      if (!mountedRef.current) return;
      if (res?.warning) {
        notify(`${label}已保存，但需注意：${res.warning}`, "info");
        setDetail((d) => (d ? { ...d, ...(res as Partial<WebSite>) } : d));
      } else {
        notify(res?.message || `${label}已保存`, "success");
      }
      if (typeof res?.snippet === "string") setSnippet(res.snippet);
      if (typeof res?.message === "string" && !res?.warning) {
        // 保留后端返回信息供刷新后参考
      }
      void loadSites({ silent: true });
      if (selectedId) void loadDetail(selectedId);
    } catch (err) {
      notify(`${label}保存失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const saveWaf = () =>
    applyMutation(
      "WAF 配置",
      () => shieldApi.saveWebWaf(selectedId, { enabled: wafEnabled, mode: wafEnabled ? wafMode : "observe", rules: wafRules }),
      setWafBusy,
    );

  const saveRateLimit = () => {
    const rate = Number(rlRate);
    const burst = Number(rlBurst);
    if (!Number.isInteger(rate) || rate < 1 || rate > 100000) {
      notify("速率需为 1–100000 的正整数（次/分钟）", "error");
      return;
    }
    if (!Number.isInteger(burst) || burst < 1 || burst > 10000) {
      notify("突发容量需为 1–10000 的正整数", "error");
      return;
    }
    void applyMutation("CC 防护配置", () => shieldApi.saveWebRateLimit(selectedId, { enabled: rlEnabled, ratePerMinute: rate, burst, zoneKey: rlZone }), setRlBusy);
  };

  const saveIpRules = () => {
    const allow = parseList(ipAllow);
    const deny = parseList(ipDeny);
    void applyMutation("IP 黑白名单", () => shieldApi.saveWebIpRules(selectedId, { allow, deny }), setIpBusy);
  };

  const doBaseline = async () => {
    setIntegrityBusy("baseline");
    setIntegrityError(null);
    try {
      const res = await shieldApi.createWebBaseline(selectedId);
      if (!mountedRef.current) return;
      notify(res?.message || "站点防篡改基线已建立", "success");
      await loadIntegrity(selectedId);
      void loadSites({ silent: true });
    } catch (err) {
      notify(`建立基线失败：${errorMessage(err)}`, "error");
      if (mountedRef.current) setIntegrityError(errorMessage(err));
    } finally {
      if (mountedRef.current) setIntegrityBusy(null);
    }
  };

  const doIntegrityScan = async () => {
    setIntegrityBusy("scan");
    setIntegrityError(null);
    try {
      const res = await shieldApi.scanWebIntegrity(selectedId);
      if (!mountedRef.current) return;
      setIntegrity((prev) => ({ ...(prev || {}), ...(res || {}) }));
      const count = res?.changes?.length ?? 0;
      notify(count > 0 ? `检测到 ${count} 处文件变更` : (res?.message || "扫描完成，未发现文件变更"), count > 0 ? "info" : "success");
      await loadIntegrity(selectedId);
      void loadSites({ silent: true });
    } catch (err) {
      notify(`扫描变更失败：${errorMessage(err)}`, "error");
      if (mountedRef.current) setIntegrityError(errorMessage(err));
    } finally {
      if (mountedRef.current) setIntegrityBusy(null);
    }
  };

  const doRestore = async (c: WebIntegrityChange) => {
    setIntegrityBusy(`restore:${c.path}`);
    try {
      await shieldApi.restoreWebIntegrity(selectedId, c.path);
      notify(`已还原 ${c.path}`, "success");
      setRestoreTarget(null);
      await loadIntegrity(selectedId);
    } catch (err) {
      notify(`还原失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setIntegrityBusy(null);
    }
  };

  const doWebshellScan = async () => {
    setWsScanning(true);
    setWsError(null);
    try {
      const res = await shieldApi.scanWebshell(selectedId || undefined);
      if (!mountedRef.current) return;
      const list = res?.findings || [];
      setWsFindings(list);
      notify(list.length > 0 ? `Webshell 检测完成，发现 ${list.length} 处可疑文件` : "Webshell 检测完成，未发现可疑文件", list.length > 0 ? "info" : "success");
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = errorMessage(err);
      setWsError(msg);
      notify(`Webshell 检测失败：${msg}`, "error");
    } finally {
      if (mountedRef.current) setWsScanning(false);
    }
  };

  const doQuarantine = async (f: WebshellFinding, idx: number) => {
    setWsBusy(`q:${idx}`);
    try {
      await shieldApi.quarantineWebshell(f.path);
      notify(`已隔离 ${f.path}`, "success");
      setWsFindings((prev) => (prev ? prev.filter((_, i) => i !== idx) : prev));
    } catch (err) {
      notify(`隔离失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setWsBusy(null);
    }
  };

  const doWebshellDelete = async (f: WebshellFinding, idx: number) => {
    setWsBusy(`d:${idx}`);
    try {
      await shieldApi.deleteWebshell(f.path);
      notify(`已删除 ${f.path}（删除前已备份）`, "success");
      setWsDelete(null);
      setWsFindings((prev) => (prev ? prev.filter((_, i) => i !== idx) : prev));
    } catch (err) {
      notify(`删除失败：${errorMessage(err)}`, "error");
    } finally {
      if (mountedRef.current) setWsBusy(null);
    }
  };

  const activeSite = detail || sites.find((s) => s.id === selectedId) || null;
  const changes = integrity?.changes || [];
  const baselineAt = integrity?.baselineAt || activeSite?.integrity?.baselineAt;
  const baselineFiles = integrity?.files ?? activeSite?.integrity?.files ?? 0;

  return (
    <div className="space-y-3" data-testid="shield-web-tab">
      {!nginxAvailable ? (
        <InfoNote tone="amber" testId="web-nginx-note">
          <span className="inline-flex items-start gap-1.5">
            <Info className="mt-0.5 size-3.5 shrink-0" />
            <span>{nginxNote || "未检测到可用的 Nginx：无法自动发现站点，WAF / 限速 / 防篡改片段写入可能不可用。"}</span>
          </span>
        </InfoNote>
      ) : null}

      <div className="grid gap-3 lg:grid-cols-12">
        {/* 站点列表 */}
        <SectionCard
          className="lg:col-span-4"
          tone="cyan"
          title="网站列表"
          subtitle={`自动发现 Nginx 站点 · 共 ${sites.length} 个`}
          icon={<Globe />}
          testId="web-sites-card"
          actions={
            <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={() => void loadSites({ refresh: true })} disabled={loading}>
              <RefreshCw className={cn("size-3", loading && "animate-spin")} />
              刷新
            </Button>
          }
        >
          {error ? <ErrorBanner className="mb-3" message={`加载站点失败：${error}`} onRetry={() => void loadSites()} /> : null}
          {loading && sites.length === 0 ? (
            <LoadingBlock text="正在发现网站站点…" />
          ) : sites.length === 0 ? (
            <EmptyHint
              icon={<Globe />}
              title="未发现网站站点"
              description="请确认 Nginx 配置目录（/etc/nginx/conf.d、/etc/nginx/sites-enabled）中存在站点配置，或在插件设置中添加站点。"
              testId="web-sites-empty"
            />
          ) : (
            <div className="space-y-2" data-testid="web-sites-list">
              {sites.map((s) => {
                const active = s.id === selectedId;
                const wafOn = s.wafEnabled ?? (s.wafMode === "observe" || s.wafMode === "block");
                const integrityChanges = num(s.integrity?.changes);
                return (
                  <button
                    key={s.id}
                    type="button"
                    data-testid={`web-site-${s.id}`}
                    data-active={active ? "true" : "false"}
                    onClick={() => setSelectedId(s.id)}
                    className={cn(
                      "block w-full rounded-xl border p-3 text-left transition-all",
                      active
                        ? "border-cyan-400/45 bg-cyan-500/[0.08] shadow-[0_0_22px_-10px_rgba(34,211,238,0.75)]"
                        : "border-white/[0.08] bg-white/[0.02] hover:border-white/[0.18] hover:bg-white/[0.04]",
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <Globe className={cn("size-3.5 shrink-0", active ? "text-cyan-300" : "text-slate-500")} />
                          <span className="truncate text-xs font-semibold text-slate-100">{s.name || s.id}</span>
                        </div>
                        {s.serverNames && s.serverNames.length > 0 ? (
                          <div className="mono mt-0.5 truncate text-[11px] text-cyan-200/80">{s.serverNames.join(", ")}</div>
                        ) : null}
                        {s.root ? <div className="mono mt-0.5 truncate text-[10.5px] text-slate-500">{s.root}</div> : null}
                      </div>
                      {s.enabled === false ? <Pill tone="slate">已停用</Pill> : null}
                    </div>
                    <div className="mt-2 flex flex-wrap gap-1">
                      {s.hasPhp ? <Pill tone="violet">PHP</Pill> : null}
                      {s.ssl ? <Pill tone="emerald">SSL</Pill> : null}
                      {wafOn ? <Pill tone={s.wafMode === "block" ? "rose" : "amber"}>WAF · {s.wafMode === "block" ? "拦截" : "观察"}</Pill> : null}
                      {s.rateLimitEnabled ? <Pill tone="cyan">CC 防护</Pill> : null}
                      {(s.ipRules?.deny?.length || s.ipRules?.allow?.length) ? <Pill tone="slate">IP 规则</Pill> : null}
                      {baselineAt || s.integrity?.baselineAt ? (
                        <Pill tone={integrityChanges > 0 ? "rose" : "emerald"}>防篡改{integrityChanges > 0 ? ` · ${integrityChanges} 变更` : ""}</Pill>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </SectionCard>

        {/* 站点详情 */}
        <div className="min-w-0 lg:col-span-8" data-testid="web-site-detail">
          {!selectedId ? (
            <SectionCard tone="violet" title="站点详情" icon={<Shield />} testId="web-detail-empty-card">
              <EmptyHint icon={<Globe />} title="请选择左侧站点" description="选择一个站点后可配置 WAF、CC 防护、IP 黑白名单、防篡改与 Webshell 检测。" />
            </SectionCard>
          ) : (
            <div className="space-y-3">
              <SectionCard
                tone="violet"
                title={activeSite?.name || selectedId}
                subtitle={
                  <span className="mono">
                    {activeSite?.serverNames?.join(", ") || "—"}
                    {activeSite?.root ? ` · ${activeSite.root}` : ""}
                  </span>
                }
                icon={<Shield />}
                testId="web-site-header"
                actions={
                  <>
                    <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px] text-slate-400 hover:text-cyan-200" onClick={() => void loadDetail(selectedId)} disabled={detailLoading}>
                      <RefreshCw className={cn("size-3", detailLoading && "animate-spin")} />
                      重新读取
                    </Button>
                    {detailLoading && !detail ? <Loader2 className="size-4 animate-spin text-cyan-300" /> : null}
                  </>
                }
              >
                {detailError ? <ErrorBanner className="mb-3" message={detailError} onRetry={() => void loadDetail(selectedId)} /> : null}
                {activeSite ? (
                  <div className="flex flex-wrap gap-1.5">
                    {activeSite.configFile ? <Pill tone="slate">配置：{activeSite.configFile}</Pill> : null}
                    {activeSite.hasPhp ? <Pill tone="violet">PHP 站点</Pill> : null}
                    {activeSite.ssl ? <Pill tone="emerald">HTTPS{activeSite.sslExpiresAt ? ` · 到期 ${formatTime(activeSite.sslExpiresAt)}` : ""}</Pill> : <Pill tone="amber">未启用 SSL</Pill>}
                    {activeSite.protected ? <Pill tone="cyan">已受保护</Pill> : null}
                    <Pill tone="slate">站点 ID：{activeSite.id}</Pill>
                  </div>
                ) : null}
                <div className="mt-3">
                  <SubTabs<SubTab>
                    testId="web-subtabs"
                    value={sub}
                    onChange={setSub}
                    tabs={[
                      { key: "waf", label: "网站防火墙", icon: <Shield />, testId: "web-sub-waf" },
                      { key: "ratelimit", label: "CC 防护", icon: <Layers />, testId: "web-sub-ratelimit" },
                      { key: "ip", label: "黑白名单", icon: <Lock />, testId: "web-sub-ip" },
                      { key: "integrity", label: "防篡改", icon: <FileDiff />, testId: "web-sub-integrity" },
                      { key: "webshell", label: "Webshell 检测", icon: <Bug />, testId: "web-sub-webshell" },
                    ]}
                  />
                </div>
              </SectionCard>

              {/* WAF */}
              {sub === "waf" ? (
                <SectionCard
                  tone="rose"
                  title="网站防火墙（WAF）"
                  subtitle="按站点生成独立 Nginx 片段，需 nginx -t 通过并 reload 生效"
                  icon={<ShieldAlert />}
                  testId="web-waf-panel"
                  actions={
                    <>
                      <Pill tone={wafEnabled ? "emerald" : "slate"}>{wafEnabled ? (wafMode === "block" ? "拦截模式" : "观察模式") : "已关闭"}</Pill>
                      <Toggle checked={wafEnabled} onChange={setWafEnabled} tone="rose" testId="web-waf-enabled" ariaLabel="WAF 开关" />
                    </>
                  }
                >
                  <div className="grid gap-3 sm:grid-cols-[200px_minmax(0,1fr)]">
                    <Field label="防护模式" htmlFor="web-waf-mode" hint="「仅记录」不拦截请求，只写入 shield-waf.log 用于观察误报；「拦截」直接返回 403。">
                      <NativeSelect value={wafMode} onChange={setWafMode} testId="web-waf-mode" ariaLabel="WAF 模式" disabled={!wafEnabled}>
                        <option value="observe">observe · 仅记录</option>
                        <option value="block">block · 拦截</option>
                      </NativeSelect>
                    </Field>
                    <div className="space-y-1.5">
                      <div className="text-[11.5px] font-medium text-slate-300">防护规则</div>
                      <div className="grid gap-1.5 sm:grid-cols-2">
                        {WAF_RULES.map((r) => (
                          <label
                            key={r.key}
                            className={cn(
                              "flex cursor-pointer items-start gap-2 rounded-lg border px-2.5 py-2 text-[11.5px] transition-all",
                              wafRules[r.key] ? "border-rose-400/25 bg-rose-500/[0.06] text-slate-100" : "border-white/[0.07] bg-white/[0.02] text-slate-400",
                            )}
                            title={r.desc}
                          >
                            <input
                              type="checkbox"
                              checked={wafRules[r.key]}
                              onChange={(e) => setWafRules((prev) => ({ ...prev, [r.key]: e.target.checked }))}
                              className="mt-0.5 size-3.5 accent-rose-400"
                              data-testid={`web-waf-rule-${r.key}`}
                            />
                            <span className="min-w-0">
                              <span className="block font-medium">{r.label}</span>
                              <span className="block text-[10.5px] leading-snug text-slate-500">{r.desc}</span>
                            </span>
                          </label>
                        ))}
                      </div>
                    </div>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[10.5px] text-slate-500">保存后写入站点同目录的 shield 片段；请确认 nginx -t 通过并 reload。</span>
                    <Button type="button" size="sm" variant="success" className="h-8" onClick={() => void saveWaf()} disabled={wafBusy} data-testid="btn-web-waf-save">
                      {wafBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                      保存 WAF 配置
                    </Button>
                  </div>
                  <div className="mt-3">
                    <div className="mb-1.5 text-[11.5px] font-medium text-slate-300">Nginx 片段预览</div>
                    {snippet ? (
                      <CodePre text={snippet} testId="web-snippet-preview" maxHeight="max-h-72" />
                    ) : (
                      <pre
                        data-testid="web-snippet-preview"
                        className="mono rounded-xl border border-dashed border-white/[0.1] bg-[#050914]/70 p-3 text-[11.5px] text-slate-500"
                      >
                        {wafEnabled ? "保存 WAF 配置后将在此显示生成的 Nginx 片段预览。" : "# WAF 当前未开启：保存开启后可在此查看生成的 Nginx 片段。"}
                      </pre>
                    )}
                  </div>
                </SectionCard>
              ) : null}

              {/* CC 防护 */}
              {sub === "ratelimit" ? (
                <SectionCard
                  tone="cyan"
                  title="CC 防护（请求限速）"
                  subtitle="基于 Nginx limit_req 限制单 IP / 单 URI 的请求频率"
                  icon={<Layers />}
                  testId="web-ratelimit-panel"
                  actions={
                    <>
                      <Pill tone={rlEnabled ? "emerald" : "slate"}>{rlEnabled ? "已开启" : "已关闭"}</Pill>
                      <Toggle checked={rlEnabled} onChange={setRlEnabled} testId="web-rl-enabled" ariaLabel="CC 防护开关" />
                    </>
                  }
                >
                  <div className="grid gap-3 sm:grid-cols-3">
                    <Field label="速率上限（次 / 分钟）" htmlFor="web-rl-rate">
                      <Input id="web-rl-rate" type="number" min={1} max={100000} value={rlRate} onChange={(e) => setRlRate(e.target.value)} className="mono" data-testid="web-rl-rate" />
                    </Field>
                    <Field label="突发容量（burst）" htmlFor="web-rl-burst" hint="允许瞬时超过速率的请求数，超出返回 503/429">
                      <Input id="web-rl-burst" type="number" min={1} max={10000} value={rlBurst} onChange={(e) => setRlBurst(e.target.value)} className="mono" data-testid="web-rl-burst" />
                    </Field>
                    <Field label="统计维度（zoneKey）" htmlFor="web-rl-zone">
                      <NativeSelect value={rlZone} onChange={setRlZone} testId="web-rl-zone" ariaLabel="限速统计维度">
                        <option value="ip">按客户端 IP</option>
                        <option value="uri">按 URI 路径</option>
                      </NativeSelect>
                    </Field>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[10.5px] text-slate-500">保存后生成 limit_req_zone + limit_req 片段，需 nginx -t 通过并 reload。</span>
                    <Button type="button" size="sm" variant="success" className="h-8" onClick={() => void saveRateLimit()} disabled={rlBusy} data-testid="btn-web-rl-save">
                      {rlBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                      保存 CC 防护
                    </Button>
                  </div>
                  {snippet ? (
                    <div className="mt-3">
                      <div className="mb-1.5 text-[11.5px] font-medium text-slate-300">当前站点片段</div>
                      <CodePre text={snippet} testId="web-rl-snippet-preview" maxHeight="max-h-60" />
                    </div>
                  ) : null}
                </SectionCard>
              ) : null}

              {/* IP 黑白名单 */}
              {sub === "ip" ? (
                <SectionCard
                  tone="emerald"
                  title="IP 黑白名单"
                  subtitle="允许 / 拒绝指定 IP 或 CIDR 访问该站点（Nginx allow / deny）"
                  icon={<Lock />}
                  testId="web-ip-panel"
                >
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="允许的 IP / CIDR（每行或逗号分隔）" htmlFor="web-ip-allow" hint="仅当配置了允许列表时，未列出的来源将被拒绝">
                      <Textarea id="web-ip-allow" value={ipAllow} onChange={(e) => setIpAllow(e.target.value)} placeholder={"127.0.0.1\n192.168.1.0/24"} className="mono min-h-[120px] text-xs" data-testid="web-ip-allow" />
                    </Field>
                    <Field label="拒绝的 IP / CIDR（每行或逗号分隔）" htmlFor="web-ip-deny" hint="拒绝列表优先级高于允许列表；请勿误封当前管理 IP">
                      <Textarea id="web-ip-deny" value={ipDeny} onChange={(e) => setIpDeny(e.target.value)} placeholder={"203.0.113.10\n198.51.100.0/24"} className="mono min-h-[120px] text-xs" data-testid="web-ip-deny" />
                    </Field>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[10.5px] text-slate-500">支持 IPv4 / IPv6 地址与 CIDR；保存后写入片段并校验 Nginx 配置。</span>
                    <Button type="button" size="sm" variant="success" className="h-8" onClick={() => void saveIpRules()} disabled={ipBusy} data-testid="btn-web-ip-save">
                      {ipBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                      保存黑白名单
                    </Button>
                  </div>
                  {snippet ? (
                    <div className="mt-3">
                      <div className="mb-1.5 text-[11.5px] font-medium text-slate-300">当前站点片段</div>
                      <CodePre text={snippet} testId="web-ip-snippet-preview" maxHeight="max-h-60" />
                    </div>
                  ) : null}
                </SectionCard>
              ) : null}

              {/* 防篡改 */}
              {sub === "integrity" ? (
                <SectionCard
                  tone="amber"
                  title="网页防篡改"
                  subtitle="建立站点文件基线，检测新增 / 修改 / 删除并支持还原"
                  icon={<FileDiff />}
                  testId="web-integrity-panel"
                  actions={
                    <>
                      <Button type="button" size="sm" variant="secondary" className="h-8" onClick={() => void doBaseline()} disabled={Boolean(integrityBusy)} data-testid="btn-web-baseline">
                        {integrityBusy === "baseline" ? <Loader2 className="size-3.5 animate-spin" /> : <CheckCircle2 className="size-3.5" />}
                        建立基线
                      </Button>
                      <Button type="button" size="sm" variant="success" className="h-8" onClick={() => void doIntegrityScan()} disabled={Boolean(integrityBusy)} data-testid="btn-web-integrity-scan">
                        {integrityBusy === "scan" ? <Loader2 className="size-3.5 animate-spin" /> : <ScanSearch className="size-3.5" />}
                        扫描变更
                      </Button>
                    </>
                  }
                >
                  <div className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-[11.5px] text-slate-300" data-testid="web-integrity-info">
                    {baselineAt ? (
                      <>
                        <Pill tone="emerald">基线已建立</Pill>
                        <span>
                          基线时间：<span className="mono text-slate-200">{formatTime(baselineAt)}</span>
                        </span>
                        <span>
                          基线文件：<span className="mono text-slate-200">{num(baselineFiles)}</span> 个
                        </span>
                      </>
                    ) : (
                      <>
                        <Pill tone="amber">尚未建立基线</Pill>
                        <span className="text-slate-400">点击「建立基线」记录当前站点文件哈希，后续可扫描变更。</span>
                      </>
                    )}
                  </div>
                  {integrityError ? <ErrorBanner className="mb-3" message={`读取防篡改数据失败：${integrityError}`} onRetry={() => void loadIntegrity(selectedId)} /> : null}
                  {integrityLoading && !integrity ? (
                    <LoadingBlock text="正在读取防篡改基线…" />
                  ) : changes.length === 0 ? (
                    <EmptyHint
                      icon={<ShieldCheck />}
                      title={baselineAt ? "未发现文件变更" : "暂无基线数据"}
                      description={baselineAt ? "站点文件与基线一致。可随时点击「扫描变更」重新比对。" : "建立基线后，点击「扫描变更」即可发现被篡改的文件。"}
                      testId="web-integrity-empty"
                    />
                  ) : (
                    <TableWrap testId="web-integrity-changes">
                      <thead>
                        <tr>
                          <Th>文件路径</Th>
                          <Th>变更类型</Th>
                          <Th>大小</Th>
                          <Th>风险</Th>
                          <Th>修改时间</Th>
                          <Th className="text-right">操作</Th>
                        </tr>
                      </thead>
                      <tbody>
                        {changes.map((c, idx) => {
                          const cm = changeLabel(c.change);
                          const canRestore = c.change === "modified" || c.change === "deleted";
                          return (
                            <tr key={`${c.path}-${idx}`} data-testid={`web-integrity-change-${idx}`} data-change={c.change}>
                              <Td className="mono max-w-[260px] break-all text-slate-100">{c.path}</Td>
                              <Td>
                                <Pill tone={cm.tone}>{cm.label}</Pill>
                              </Td>
                              <Td className="mono whitespace-nowrap text-slate-400">{formatBytes(c.size)}</Td>
                              <Td>
                                <Pill tone={c.risk === "high" ? "rose" : c.risk === "medium" ? "amber" : "sky"}>{riskLabel(c.risk)}</Pill>
                              </Td>
                              <Td className="mono whitespace-nowrap text-slate-400">{formatTime(c.mtime)}</Td>
                              <Td>
                                <div className="flex justify-end">
                                  {canRestore ? (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      className="h-7 px-2 text-[11px] text-amber-200 hover:border-amber-400/50"
                                      disabled={Boolean(integrityBusy)}
                                      onClick={() => setRestoreTarget(c)}
                                      data-testid={`btn-web-integrity-restore-${idx}`}
                                    >
                                      {integrityBusy === `restore:${c.path}` ? <Loader2 className="size-3 animate-spin" /> : <RotateCcw className="size-3" />}
                                      还原
                                    </Button>
                                  ) : (
                                    <span className="text-[10.5px] text-slate-600" title="新增文件没有基线备份，无法自动还原">无备份</span>
                                  )}
                                </div>
                              </Td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </TableWrap>
                  )}
                  <div className="mt-3 text-[10.5px] text-slate-500">还原仅适用于有备份的高风险文本文件（修改 / 删除）；新增文件建议人工确认后清理。</div>
                </SectionCard>
              ) : null}

              {/* Webshell */}
              {sub === "webshell" ? (
                <SectionCard
                  tone="rose"
                  title="Webshell 检测"
                  subtitle="检测 PHP / JSP / ASPX / SH 等脚本中的一句话木马、混淆执行与可疑代码"
                  icon={<Bug />}
                  testId="web-webshell-panel"
                  actions={
                    <Button type="button" size="sm" variant="success" className="h-8" onClick={() => void doWebshellScan()} disabled={wsScanning} data-testid="btn-web-webshell-scan">
                      {wsScanning ? <Loader2 className="size-3.5 animate-spin" /> : <ScanSearch className="size-3.5" />}
                      开始检测
                    </Button>
                  }
                >
                  {wsError ? <ErrorBanner className="mb-3" message={`Webshell 检测失败：${wsError}`} onRetry={() => void doWebshellScan()} /> : null}
                  {wsScanning && !wsFindings ? (
                    <LoadingBlock text="正在扫描站点脚本文件，请稍候…" />
                  ) : wsFindings === null ? (
                    <EmptyHint icon={<Bug />} title="尚未执行 Webshell 检测" description="点击右上角「开始检测」扫描当前站点的可疑脚本文件（也可扫描全部站点）。" testId="web-webshell-idle" />
                  ) : wsFindings.length === 0 ? (
                    <EmptyHint icon={<ShieldCheck />} title="未发现可疑文件" description="本次扫描未命中 Webshell 特征规则。" testId="web-webshell-empty" />
                  ) : (
                    <>
                      <div className="mb-2 text-[11.5px] text-rose-200">发现 {wsFindings.length} 处可疑代码，请人工确认后隔离或删除（删除前会自动备份）。</div>
                      <TableWrap testId="web-webshell-findings">
                        <thead>
                          <tr>
                            <Th>路径:行号</Th>
                            <Th>命中规则</Th>
                            <Th>级别</Th>
                            <Th>代码片段</Th>
                            <Th className="text-right">操作</Th>
                          </tr>
                        </thead>
                        <tbody>
                          {wsFindings.map((f, idx) => {
                            const sm = severityMeta(f.severity);
                            return (
                              <tr key={`${f.path}-${f.line}-${idx}`} data-testid={`web-webshell-row-${idx}`}>
                                <Td className="mono max-w-[220px] break-all text-slate-100">
                                  {f.path}
                                  {f.line ? <span className="text-cyan-300">:{f.line}</span> : null}
                                </Td>
                                <Td className="max-w-[180px] break-words text-slate-300">{f.rule}</Td>
                                <Td>
                                  <Pill tone={sm.badge === "destructive" ? "rose" : sm.badge === "warning" ? "amber" : sm.badge === "info" ? "sky" : "slate"}>{sm.label}</Pill>
                                </Td>
                                <Td className="mono max-w-[260px] break-all text-[10.5px] text-slate-400">{f.snippet || "—"}</Td>
                                <Td>
                                  <div className="flex flex-wrap justify-end gap-1">
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      className="h-7 px-2 text-[11px] text-amber-200 hover:border-amber-400/50"
                                      disabled={wsBusy === `q:${idx}`}
                                      onClick={() => void doQuarantine(f, idx)}
                                      data-testid={`btn-web-webshell-quarantine-${idx}`}
                                    >
                                      {wsBusy === `q:${idx}` ? <Loader2 className="size-3 animate-spin" /> : <Archive className="size-3" />}
                                      隔离
                                    </Button>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="ghost"
                                      className="h-7 px-2 text-[11px] text-rose-300 hover:bg-rose-500/10"
                                      disabled={wsBusy === `d:${idx}`}
                                      onClick={() => setWsDelete({ f, idx })}
                                      data-testid={`btn-web-webshell-delete-${idx}`}
                                    >
                                      {wsBusy === `d:${idx}` ? <Loader2 className="size-3 animate-spin" /> : <Trash2 className="size-3" />}
                                      删除
                                    </Button>
                                  </div>
                                </Td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </TableWrap>
                    </>
                  )}
                </SectionCard>
              ) : null}
            </div>
          )}
        </div>
      </div>

      {/* 还原确认 */}
      <ConfirmDialog
        open={Boolean(restoreTarget)}
        onOpenChange={(v) => (!v ? setRestoreTarget(null) : undefined)}
        title="还原被篡改的文件？"
        description={
          restoreTarget ? (
            <>
              将使用基线备份还原 <span className="mono break-all text-cyan-200">{restoreTarget.path}</span>，覆盖当前文件内容。
            </>
          ) : undefined
        }
        confirmText="还原"
        destructive={false}
        busy={Boolean(restoreTarget && integrityBusy === `restore:${restoreTarget.path}`)}
        onConfirm={async () => {
          if (restoreTarget) await doRestore(restoreTarget);
        }}
        dialogTestId="web-integrity-restore-dialog"
        confirmTestId="btn-web-integrity-restore-confirm"
      />

      {/* Webshell 删除确认 */}
      <ConfirmDialog
        open={Boolean(wsDelete)}
        onOpenChange={(v) => (!v ? setWsDelete(null) : undefined)}
        title="删除可疑 Webshell 文件？"
        description={
          wsDelete ? (
            <>
              将删除 <span className="mono break-all text-rose-200">{wsDelete.f.path}</span>（删除前会先备份到隔离目录）。请确认这不是正常的业务代码。
            </>
          ) : undefined
        }
        confirmText="删除文件"
        busy={Boolean(wsDelete && wsBusy === `d:${wsDelete.idx}`)}
        onConfirm={async () => {
          if (wsDelete) await doWebshellDelete(wsDelete.f, wsDelete.idx);
        }}
        dialogTestId="web-webshell-delete-dialog"
        confirmTestId="btn-web-webshell-delete-confirm"
      />
    </div>
  );
}

export default WebTab;
