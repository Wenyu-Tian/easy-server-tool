"use client";

import * as React from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Circle,
  Code2,
  ExternalLink,
  FileCode2,
  Globe2,
  Hexagon,
  Info,
  Loader2,
  Plus,
  Server,
  Terminal,
  Trash2,
  Wand2,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import {
  errMsg,
  splitDomains,
  wizApi,
  type AppSpec,
  type EnvPair,
  type NotifyType,
  type Runtimes,
  type StepResult,
  type WizardApiError,
  type WizardCreateResult,
  type WizardPlan,
  type WizardRequest,
  type WizardType,
} from "./types";

const TYPES: {
  key: WizardType;
  label: string;
  desc: string;
  icon: React.ComponentType<{ className?: string }>;
  needs?: "php" | "node" | "java" | "go" | "python3";
}[] = [
  { key: "static", label: "静态站点", desc: "托管 HTML/CSS/JS 静态文件目录", icon: Globe2 },
  { key: "php", label: "PHP 站点", desc: "PHP-FPM 动态站点（Laravel/WordPress 等）", icon: Code2, needs: "php" },
  { key: "node", label: "Node.js 应用", desc: "systemd 托管 + Nginx 反向代理", icon: Hexagon, needs: "node" },
  { key: "java", label: "Java 应用", desc: "JAR / Spring Boot 应用服务", icon: Server, needs: "java" },
  { key: "go", label: "Go 应用", desc: "编译后的 Go 可执行文件", icon: Terminal, needs: "go" },
  { key: "python", label: "Python 应用", desc: "gunicorn / uvicorn 应用服务", icon: Code2, needs: "python3" },
  { key: "proxy", label: "反向代理", desc: "将请求转发到已有后端地址", icon: Wand2 },
];

const APP_TYPES: WizardType[] = ["node", "java", "go", "python"];

function runtimeAvailable(rt: Runtimes | null, needs?: string): boolean {
  if (!needs) return true;
  if (!rt) return true;
  switch (needs) {
    case "php":
      return rt.php.installed;
    case "node":
      return rt.node.installed;
    case "java":
      return rt.java.installed;
    case "go":
      return rt.go.installed;
    case "python3":
      return rt.python3.installed;
    default:
      return true;
  }
}

export interface WizardTabProps {
  hostId: string;
  hostName?: string;
  runtimes: Runtimes | null;
  rtLoading: boolean;
  rtError: string | null;
  onRefreshRuntimes: () => void;
  onNotify: (msg: string, type?: NotifyType) => void;
  onOpenNginxPanel?: () => void;
  onCreated?: () => void;
}

function FieldLabel({ children, hint }: { children: React.ReactNode; hint?: string }) {
  return (
    <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-300">
      {children}
      {hint ? <span className="font-normal text-slate-500">· {hint}</span> : null}
    </label>
  );
}

export function WizardTab({
  hostId,
  hostName,
  runtimes,
  rtLoading,
  rtError,
  onRefreshRuntimes,
  onNotify,
  onOpenNginxPanel,
  onCreated,
}: WizardTabProps) {
  const [type, setType] = React.useState<WizardType>("static");
  const [name, setName] = React.useState("");
  const [domainsRaw, setDomainsRaw] = React.useState("");
  const [listenPort, setListenPort] = React.useState("80");
  const [scope, setScope] = React.useState<"sites-available" | "conf.d">("sites-available");
  const [root, setRoot] = React.useState("");
  const [phpVersion, setPhpVersion] = React.useState("");
  const [installPhp, setInstallPhp] = React.useState(false);
  const [appPort, setAppPort] = React.useState("");
  const [startCommand, setStartCommand] = React.useState("");
  const [cwd, setCwd] = React.useState("");
  const [runUser, setRunUser] = React.useState("ubuntu");
  const [envRows, setEnvRows] = React.useState<EnvPair[]>([{ key: "", value: "" }]);
  const [healthPath, setHealthPath] = React.useState("");
  const [proxyTarget, setProxyTarget] = React.useState("");
  const [createIndex, setCreateIndex] = React.useState(true);
  const [ssl, setSsl] = React.useState(false);
  const [forceHttps, setForceHttps] = React.useState(false);

  const [plan, setPlan] = React.useState<WizardPlan | null>(null);
  const [planLoading, setPlanLoading] = React.useState(false);
  const [planError, setPlanError] = React.useState<string | null>(null);
  const [creating, setCreating] = React.useState(false);
  const [result, setResult] = React.useState<WizardCreateResult | null>(null);
  const [createError, setCreateError] = React.useState<{ message: string; details?: string; rolledBack?: boolean; log?: string; steps?: StepResult[] } | null>(null);

  // Reset result/plan when switching host or type.
  React.useEffect(() => {
    setPlan(null);
    setPlanError(null);
    setResult(null);
    setCreateError(null);
  }, [hostId, type]);

  const needs = TYPES.find((t) => t.key === type)?.needs;
  const available = runtimeAvailable(runtimes, needs);
  const isApp = APP_TYPES.includes(type);
  const nginxMissing = Boolean(runtimes && !runtimes.nginx.installed);
  const effectiveCreateIndex = type === "static" || type === "php" ? createIndex : false;

  const buildRequest = React.useCallback((): WizardRequest => {
    const req: WizardRequest = {
      hostId,
      type,
      name: name.trim(),
      domains: splitDomains(domainsRaw),
      listenPort: Number(listenPort) || 80,
      scope,
      ssl,
      forceHttps,
      createIndex: effectiveCreateIndex,
    };
    if (type === "static" || type === "php") {
      if (root.trim()) req.root = root.trim();
    }
    if (type === "php") {
      if (phpVersion.trim()) req.phpVersion = phpVersion.trim();
      if (installPhp) req.installPhp = true;
    }
    if (type === "proxy") {
      req.proxyTarget = proxyTarget.trim();
    }
    if (isApp) {
      const env = envRows
        .map((r) => ({ key: r.key.trim(), value: r.value }))
        .filter((r) => r.key || r.value);
      const app: AppSpec = {
        port: Number(appPort) || 0,
        startCommand: startCommand.trim(),
        cwd: cwd.trim(),
        user: runUser,
        env,
      };
      if (healthPath.trim()) app.healthPath = healthPath.trim();
      req.app = app;
    }
    return req;
  }, [hostId, type, name, domainsRaw, listenPort, scope, ssl, forceHttps, effectiveCreateIndex, root, phpVersion, installPhp, proxyTarget, isApp, envRows, appPort, startCommand, cwd, runUser, healthPath]);

  const handlePlan = async () => {
    if (!hostId || planLoading) return;
    setPlanLoading(true);
    setPlanError(null);
    setPlan(null);
    setCreateError(null);
    try {
      const res = await wizApi<WizardPlan>("/wizard/plan", { method: "POST", body: JSON.stringify(buildRequest()) });
      setPlan(res);
    } catch (err) {
      setPlanError(errMsg(err));
    } finally {
      setPlanLoading(false);
    }
  };

  const handleCreate = async () => {
    if (!hostId || creating) return;
    setCreating(true);
    setCreateError(null);
    setResult(null);
    try {
      const res = await wizApi<WizardCreateResult>("/wizard/create", { method: "POST", body: JSON.stringify(buildRequest()) });
      setResult(res);
      onNotify(`站点 ${res.site.name} 创建成功`, "success");
      onRefreshRuntimes();
      onCreated?.();
    } catch (err) {
      const e = err as WizardApiError;
      setCreateError({ message: errMsg(err), details: e?.details, rolledBack: e?.rolledBack, log: e?.log, steps: e?.steps });
      onNotify(`创建站点失败：${errMsg(err)}`, "error");
    } finally {
      setCreating(false);
    }
  };

  const updateEnv = (idx: number, patch: Partial<EnvPair>) => {
    setEnvRows((rows) => rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  };

  return (
    <div className="space-y-4" data-testid="wizard-tab">
      {/* 运行环境状态条 */}
      <div className="glass-subtle rounded-2xl border border-white/[0.06] px-3.5 py-3" data-testid="wizard-runtime-bar">
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-1 inline-flex items-center gap-1.5 text-xs font-medium text-slate-300">
            <Server className="size-3.5 text-violet-300" />
            运行环境
          </span>
          {rtLoading && !runtimes ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-slate-400">
              <Loader2 className="size-3.5 animate-spin text-violet-300" />
              正在检测 {hostName || "目标主机"}…
            </span>
          ) : rtError && !runtimes ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-rose-300" data-testid="wizard-runtime-error">
              <AlertTriangle className="size-3.5" />
              {rtError}
            </span>
          ) : runtimes ? (
            <>
              <Badge variant={runtimes.nginx.installed ? (runtimes.nginx.running ? "success" : "warning") : "destructive"} data-testid="wizard-rt-nginx">
                {runtimes.nginx.installed ? `Nginx ${runtimes.nginx.version?.replace(/^nginx version:\s*/, "") || ""}` : "Nginx 未安装"}
                {runtimes.nginx.installed ? (runtimes.nginx.running ? " · 运行中" : " · 未运行") : ""}
              </Badge>
              <Badge variant={runtimes.php.installed ? "success" : "secondary"} data-testid="wizard-rt-php">
                PHP{runtimes.php.installed ? ` ${runtimes.php.version || ""}` : " 未安装"}
              </Badge>
              <Badge variant={runtimes.node.installed ? "success" : "secondary"} data-testid="wizard-rt-node">
                Node {runtimes.node.installed ? runtimes.node.version || "可用" : "未安装"}
              </Badge>
              <Badge variant={runtimes.java.installed ? "success" : "secondary"} data-testid="wizard-rt-java">
                Java {runtimes.java.installed ? "可用" : "未安装"}
              </Badge>
              <Badge variant={runtimes.go.installed ? "success" : "secondary"} data-testid="wizard-rt-go">
                Go {runtimes.go.installed ? "可用" : "未安装"}
              </Badge>
              <Badge variant={runtimes.python3.installed ? "success" : "secondary"} data-testid="wizard-rt-python3">
                Python3 {runtimes.python3.installed ? runtimes.python3.version?.replace(/^Python\s*/i, "") || "可用" : "未安装"}
              </Badge>
              <Badge variant={runtimes.systemd ? "info" : "secondary"} data-testid="wizard-rt-systemd">
                systemd {runtimes.systemd ? "可用" : "不可用"}
              </Badge>
              <Badge variant={runtimes.sudo === "none" ? "destructive" : "info"} data-testid="wizard-rt-sudo">
                sudo {runtimes.sudo}
              </Badge>
              <span className="mono hidden text-[10.5px] text-slate-500 lg:inline">
                {runtimes.distro || runtimes.os} · 站点 {runtimes.sites?.count ?? 0}
              </span>
            </>
          ) : null}
        </div>
        {nginxMissing ? (
          <div className="mt-2.5 flex items-start gap-2 rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-3 py-2 text-xs text-amber-200" data-testid="wizard-nginx-missing">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span>目标主机尚未安装 Nginx：请先在软件中心安装 Nginx（或前往「Nginx 运维」面板一键安装），安装完成后再回到建站向导。</span>
          </div>
        ) : null}
        {runtimes && runtimes.nginx.installed && !runtimes.nginx.running ? (
          <div className="mt-2.5 flex items-start gap-2 rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-3 py-2 text-xs text-amber-200" data-testid="wizard-nginx-stopped">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span>Nginx 当前未运行：创建站点后配置会通过校验，但需在「Nginx 运维」面板中启动服务才能对外访问。</span>
          </div>
        ) : null}
      </div>

      {/* 类型选择卡片组 */}
      <div>
        <div className="mb-2 text-xs font-medium text-slate-300">选择站点类型</div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7" data-testid="wizard-type-cards">
          {TYPES.map((t) => {
            const Icon = t.icon;
            const active = type === t.key;
            const ok = runtimeAvailable(runtimes, t.needs);
            return (
              <button
                key={t.key}
                type="button"
                data-testid={`wizard-type-${t.key}`}
                data-active={active ? "true" : "false"}
                aria-pressed={active}
                onClick={() => setType(t.key)}
                className={cn(
                  "group relative flex flex-col items-start gap-1 rounded-xl border px-3 py-2.5 text-left transition-all",
                  active
                    ? "border-violet-400/55 bg-violet-400/[0.12] shadow-[0_0_0_3px_rgba(167,139,250,0.12),0_10px_30px_-16px_rgba(167,139,250,0.8)]"
                    : "border-white/[0.08] bg-white/[0.02] hover:border-white/[0.2] hover:bg-white/[0.05]",
                )}
              >
                <span className="flex w-full items-center justify-between gap-1">
                  <Icon className={cn("size-4", active ? "text-violet-200" : "text-slate-400 group-hover:text-slate-200")} />
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full px-1.5 py-px text-[9.5px] font-medium",
                      t.needs && runtimes
                        ? ok
                          ? "bg-emerald-400/15 text-emerald-300"
                          : "bg-rose-400/15 text-rose-300"
                        : "bg-white/[0.06] text-slate-400",
                    )}
                  >
                    {t.needs && runtimes ? (ok ? "可用" : "未安装") : "就绪"}
                  </span>
                </span>
                <span className={cn("text-xs font-semibold", active ? "text-violet-50" : "text-slate-200")}>{t.label}</span>
                <span className="line-clamp-2 text-[10.5px] leading-snug text-slate-500">{t.desc}</span>
              </button>
            );
          })}
        </div>
      </div>

      {!available ? (
        <div className="flex items-start gap-2 rounded-xl border border-rose-400/25 bg-rose-400/[0.07] px-3 py-2 text-xs text-rose-200" data-testid="wizard-type-unavailable">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>
            目标主机未安装 {TYPES.find((t) => t.key === type)?.label} 所需运行时
            {type === "php" ? "（PHP-FPM）。可在下方勾选“自动安装 php-fpm”（apt-get install -y php-fpm），或先在软件中心安装。" : "，请先在软件中心安装对应运行时后重试。"}
          </span>
        </div>
      ) : null}

      {/* 表单 + 预览/结果 */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-5">
        <div className="glass-subtle space-y-3 rounded-2xl border border-white/[0.06] p-4 xl:col-span-2" data-testid="wizard-form">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <FieldLabel>站点名称</FieldLabel>
              <Input
                data-testid="input-wizard-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如 my-site（字母/数字/_/-）"
                aria-label="站点名称"
                className="h-9 font-mono text-xs"
              />
            </div>
            <div>
              <FieldLabel>监听端口</FieldLabel>
              <Input
                data-testid="input-wizard-port"
                value={listenPort}
                onChange={(e) => setListenPort(e.target.value)}
                inputMode="numeric"
                placeholder="80"
                aria-label="监听端口"
                className="h-9 font-mono text-xs"
              />
            </div>
          </div>

          <div>
            <FieldLabel hint="多个用逗号或空格分隔，支持通配符与 IP">域名 / 绑定</FieldLabel>
            <Input
              data-testid="input-wizard-domains"
              value={domainsRaw}
              onChange={(e) => setDomainsRaw(e.target.value)}
              placeholder="example.com, www.example.com"
              aria-label="域名或绑定地址"
              className="h-9 font-mono text-xs"
            />
            {domainsRaw.trim() ? (
              <div className="mt-1.5 flex flex-wrap gap-1">
                {splitDomains(domainsRaw).map((d) => (
                  <span key={d} className="mono rounded-md bg-violet-400/10 px-1.5 py-px text-[10px] text-violet-200 ring-1 ring-inset ring-violet-400/25">
                    {d}
                  </span>
                ))}
              </div>
            ) : null}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <FieldLabel>配置作用域</FieldLabel>
              <select
                data-testid="select-wizard-scope"
                value={scope}
                onChange={(e) => setScope(e.target.value as "sites-available" | "conf.d")}
                aria-label="配置作用域"
                className="h-9 w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-2.5 text-xs text-slate-100 outline-none focus-visible:border-violet-400/65"
              >
                <option value="sites-available">sites-available + sites-enabled 软链</option>
                <option value="conf.d">conf.d（直接启用）</option>
              </select>
            </div>
            {(type === "static" || type === "php") && (
              <div>
                <FieldLabel hint="默认 /var/www/&lt;站点名&gt;">站点根目录</FieldLabel>
                <Input
                  data-testid="input-wizard-root"
                  value={root}
                  onChange={(e) => setRoot(e.target.value)}
                  placeholder={`/var/www/${name.trim() || "<name>"}`}
                  aria-label="站点根目录"
                  className="h-9 font-mono text-xs"
                />
              </div>
            )}
            {type === "php" && (
              <div>
                <FieldLabel hint="留空自动检测">PHP 版本</FieldLabel>
                <Input
                  data-testid="input-wizard-php-version"
                  value={phpVersion}
                  onChange={(e) => setPhpVersion(e.target.value)}
                  placeholder="8.1"
                  aria-label="PHP 版本"
                  className="h-9 font-mono text-xs"
                />
              </div>
            )}
          </div>

          {type === "php" && runtimes && !runtimes.php.installed ? (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-amber-400/20 bg-amber-400/[0.05] px-3 py-2">
              <div className="min-w-0">
                <div className="text-xs font-medium text-amber-100">自动安装 PHP-FPM</div>
                <div className="text-[10.5px] text-slate-400">创建时执行 apt-get install -y php-fpm 并启动 fpm 服务</div>
              </div>
              <Switch data-testid="switch-wizard-install-php" checked={installPhp} onCheckedChange={setInstallPhp} aria-label="自动安装 PHP-FPM" />
            </div>
          ) : null}

          {isApp ? (
            <div className="space-y-3 rounded-xl border border-white/[0.06] bg-white/[0.015] p-3" data-testid="wizard-app-fields">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">应用进程配置</div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <FieldLabel hint="应用自身监听端口">应用端口</FieldLabel>
                  <Input
                    data-testid="input-wizard-app-port"
                    value={appPort}
                    onChange={(e) => setAppPort(e.target.value)}
                    inputMode="numeric"
                    placeholder="3000"
                    aria-label="应用端口"
                    className="h-9 font-mono text-xs"
                  />
                </div>
                <div>
                  <FieldLabel>运行用户</FieldLabel>
                  <select
                    data-testid="select-wizard-user"
                    value={runUser}
                    onChange={(e) => setRunUser(e.target.value)}
                    aria-label="运行用户"
                    className="h-9 w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-2.5 text-xs text-slate-100 outline-none focus-visible:border-violet-400/65"
                  >
                    <option value="ubuntu">ubuntu</option>
                    <option value="root">root</option>
                  </select>
                </div>
              </div>
              <div>
                <FieldLabel hint="禁止 ; && | ` $() 与换行">启动命令</FieldLabel>
                <Input
                  data-testid="input-wizard-start-command"
                  value={startCommand}
                  onChange={(e) => setStartCommand(e.target.value)}
                  placeholder={
                    type === "node"
                      ? "node index.js"
                      : type === "java"
                        ? "java -jar app.jar"
                        : type === "go"
                          ? "/opt/nebula-apps/<name>/app"
                          : "gunicorn -b 127.0.0.1:8000 app:app"
                  }
                  aria-label="启动命令"
                  className="h-9 font-mono text-xs"
                />
              </div>
              <div>
                <FieldLabel hint={`默认 /opt/nebula-apps/${name.trim() || "<name>"}`}>运行目录</FieldLabel>
                <Input
                  data-testid="input-wizard-cwd"
                  value={cwd}
                  onChange={(e) => setCwd(e.target.value)}
                  placeholder={`/opt/nebula-apps/${name.trim() || "<name>"}`}
                  aria-label="运行目录"
                  className="h-9 font-mono text-xs"
                />
              </div>
              <div>
                <FieldLabel hint="写入 /etc/nebula-apps/&lt;name&gt;.env（0600）">环境变量</FieldLabel>
                <div className="space-y-1.5">
                  {envRows.map((row, idx) => (
                    <div key={idx} className="flex items-center gap-1.5">
                      <Input
                        data-testid={`input-wizard-env-key-${idx}`}
                        value={row.key}
                        onChange={(e) => updateEnv(idx, { key: e.target.value })}
                        placeholder="KEY"
                        aria-label={`环境变量名 ${idx + 1}`}
                        className="h-8 w-[38%] font-mono text-xs"
                      />
                      <span className="text-slate-500">=</span>
                      <Input
                        data-testid={`input-wizard-env-val-${idx}`}
                        value={row.value}
                        onChange={(e) => updateEnv(idx, { value: e.target.value })}
                        placeholder="value"
                        aria-label={`环境变量值 ${idx + 1}`}
                        className="h-8 flex-1 font-mono text-xs"
                      />
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        data-testid={`btn-wizard-env-remove-${idx}`}
                        aria-label={`删除环境变量 ${idx + 1}`}
                        onClick={() => setEnvRows((rows) => (rows.length <= 1 ? [{ key: "", value: "" }] : rows.filter((_, i) => i !== idx)))}
                        className="size-8 shrink-0 text-slate-400 hover:text-rose-300"
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  ))}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid="btn-wizard-env-add"
                    onClick={() => setEnvRows((rows) => [...rows, { key: "", value: "" }])}
                    className="h-7 px-2 text-[11px] text-slate-300"
                  >
                    <Plus className="size-3.5" />
                    添加环境变量
                  </Button>
                </div>
              </div>
              <div>
                <FieldLabel hint="可选，例如 /health">健康检查路径</FieldLabel>
                <Input
                  data-testid="input-wizard-health-path"
                  value={healthPath}
                  onChange={(e) => setHealthPath(e.target.value)}
                  placeholder="/health"
                  aria-label="健康检查路径"
                  className="h-9 font-mono text-xs"
                />
              </div>
            </div>
          ) : null}

          {type === "proxy" ? (
            <div>
              <FieldLabel hint="http://host:port 或 host:port">反向代理目标</FieldLabel>
              <Input
                data-testid="input-wizard-proxy-target"
                value={proxyTarget}
                onChange={(e) => setProxyTarget(e.target.value)}
                placeholder="http://127.0.0.1:8080"
                aria-label="反向代理目标"
                className="h-9 font-mono text-xs"
              />
            </div>
          ) : null}

          {(type === "static" || type === "php") ? (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] px-3 py-2">
              <div className="min-w-0">
                <div className="text-xs font-medium text-slate-200">{type === "static" ? "创建默认首页 index.html" : "创建测试页 index.php"}</div>
                <div className="text-[10.5px] text-slate-500">目录或文件已存在时不会覆盖</div>
              </div>
              <Switch data-testid="switch-wizard-create-index" checked={createIndex} onCheckedChange={setCreateIndex} aria-label="创建默认首页" />
            </div>
          ) : null}

          <div className="space-y-2 rounded-xl border border-white/[0.06] px-3 py-2">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
                  SSL 证书
                  <span className="rounded-full bg-white/[0.06] px-1.5 py-px text-[9.5px] font-normal text-slate-400">预留</span>
                </div>
                <div className="text-[10.5px] text-slate-500">稍后可在「SSL 证书管理」中申请并启用 HTTPS</div>
              </div>
              <Switch data-testid="switch-wizard-ssl" checked={ssl} onCheckedChange={setSsl} aria-label="SSL 预留" />
            </div>
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-medium text-slate-200">强制 HTTPS</div>
                <div className="text-[10.5px] text-slate-500">需先启用 SSL 后生效</div>
              </div>
              <Switch data-testid="switch-wizard-force-https" checked={forceHttps} onCheckedChange={setForceHttps} aria-label="强制 HTTPS" />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="btn-wizard-plan"
              disabled={!hostId || planLoading || creating || nginxMissing}
              onClick={() => void handlePlan()}
            >
              {planLoading ? <Loader2 className="size-3.5 animate-spin" /> : <FileCode2 className="size-3.5" />}
              预览配置
            </Button>
            <Button
              type="button"
              variant="violet"
              size="sm"
              data-testid="btn-wizard-create"
              disabled={!hostId || creating || planLoading || nginxMissing || (!available && !(type === "php" && installPhp))}
              onClick={() => void handleCreate()}
              title={nginxMissing ? "目标主机未安装 Nginx" : "一键创建站点"}
            >
              {creating ? <Loader2 className="size-3.5 animate-spin" /> : <Wand2 className="size-3.5" />}
              {creating ? "正在创建…" : "一键创建站点"}
            </Button>
            {creating ? <span className="text-[11px] text-slate-400">正在通过 SSH 写入配置并校验，请稍候…</span> : null}
          </div>
        </div>

        {/* 预览 / 结果区 */}
        <div className="space-y-3 xl:col-span-3" data-testid="wizard-output">
          {createError ? (
            <div className="rounded-2xl border border-rose-400/30 bg-rose-500/[0.07] p-4" data-testid="wizard-error">
              <div className="flex items-start gap-2.5">
                <XCircle className="mt-0.5 size-4 shrink-0 text-rose-300" />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-rose-100" data-testid="wizard-error-message">
                    {createError.message}
                  </div>
                  <div className="mt-1 text-[11px] text-slate-400" data-testid="wizard-error-rollback" data-rolled-back={createError.rolledBack ? "true" : "false"}>
                    {createError.rolledBack ? "已自动回滚本次创建产生的站点配置、软链、systemd 单元与文件，目标主机保持原状。" : "未产生需要回滚的变更（参数校验或前置步骤失败）。"}
                  </div>
                  {createError.steps && createError.steps.length > 0 ? (
                    <div className="mt-2 space-y-1">
                      {createError.steps.map((s, i) => (
                        <div key={i} className="flex items-start gap-1.5 text-[11px]" data-testid={`wizard-error-step-${i}`} data-ok={s.ok ? "true" : "false"}>
                          {s.ok ? <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-300" /> : <XCircle className="mt-0.5 size-3.5 shrink-0 text-rose-300" />}
                          <span className="text-slate-300">{s.title}</span>
                          {s.output ? <span className="mono min-w-0 break-all text-slate-500">{s.output.split("\n")[0]?.slice(0, 120)}</span> : null}
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {createError.details || createError.log ? (
                    <details className="mt-2 rounded-lg border border-white/[0.07] bg-black/25 px-2.5 py-1.5" data-testid="wizard-error-details">
                      <summary className="cursor-pointer text-[11px] text-slate-400">错误详情 / 回滚日志</summary>
                      <pre className="mono mt-1.5 max-h-[180px] overflow-auto whitespace-pre-wrap break-all text-[11px] text-rose-200/80">
                        {[createError.details, createError.log].filter(Boolean).join("\n---\n")}
                      </pre>
                    </details>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}

          {result ? (
            <div className="rounded-2xl border border-emerald-400/30 bg-emerald-400/[0.06] p-4" data-testid="wizard-result">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-start gap-2.5">
                  <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-emerald-300" />
                  <div>
                    <div className="text-sm font-semibold text-emerald-50">站点 {result.site.name} 创建成功</div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-300">
                      <span className="rounded-md bg-white/[0.06] px-1.5 py-px" data-testid="wizard-result-url">
                        {result.url}
                      </span>
                      <span className="mono rounded-md bg-white/[0.04] px-1.5 py-px text-slate-400">{result.site.path}</span>
                      <Badge variant="violet">{result.site.type}</Badge>
                      <Badge variant="secondary">{result.site.scope}</Badge>
                    </div>
                    {result.service ? (
                      <div className="mt-1.5 flex items-center gap-1.5 text-[11px]" data-testid="wizard-result-service" data-active={result.service.active ? "true" : "false"}>
                        <span className={cn("size-2 rounded-full", result.service.active ? "bg-emerald-400" : "bg-amber-400")} />
                        <span className="text-slate-300">
                          应用服务 <span className="mono text-slate-100">{result.service.name}</span> · {result.service.active ? "运行中" : result.service.status}
                        </span>
                      </div>
                    ) : null}
                    {result.site.domains.length > 0 ? (
                      <div className="mt-1.5 text-[11px] text-slate-400">
                        绑定域名：<span className="mono text-slate-300">{result.site.domains.join(", ")}</span> · 监听端口{" "}
                        <span className="mono text-slate-300">{result.site.listenPort}</span>
                        {result.site.appPort ? (
                          <>
                            {" "}
                            · 应用端口 <span className="mono text-slate-300">{result.site.appPort}</span>
                          </>
                        ) : null}
                      </div>
                    ) : null}
                    {result.files.length > 0 ? (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {result.files.map((f) => (
                          <span key={f} className="mono rounded bg-white/[0.04] px-1.5 py-px text-[10px] text-slate-400">
                            {f}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </div>
                {onOpenNginxPanel ? (
                  <Button type="button" size="sm" variant="secondary" data-testid="btn-wizard-open-nginx" onClick={onOpenNginxPanel}>
                    <ExternalLink className="size-3.5" />
                    打开 Nginx 面板
                  </Button>
                ) : null}
              </div>
              <div className="mt-3 space-y-1" data-testid="wizard-steps">
                {result.steps.map((s, i) => (
                  <div key={i} className="flex items-start gap-2 rounded-lg bg-black/20 px-2.5 py-1.5" data-testid={`wizard-step-${i}`} data-ok={s.ok ? "true" : "false"}>
                    {s.ok ? <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-300" /> : <XCircle className="mt-0.5 size-3.5 shrink-0 text-rose-300" />}
                    <div className="min-w-0 flex-1">
                      <div className="text-[11.5px] font-medium text-slate-200">{s.title}</div>
                      {s.output ? (
                        <details className="mt-0.5">
                          <summary className="cursor-pointer text-[10.5px] text-slate-500">查看输出</summary>
                          <pre className="mono mt-1 max-h-[140px] overflow-auto whitespace-pre-wrap break-all text-[10.5px] text-slate-400">{s.output}</pre>
                        </details>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {planError ? (
            <div className="flex items-start gap-2 rounded-2xl border border-rose-400/30 bg-rose-500/[0.07] px-3.5 py-3 text-xs text-rose-200" data-testid="wizard-plan-error">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span>预览失败：{planError}</span>
            </div>
          ) : null}

          {plan ? (
            <div className="glass-subtle space-y-3 rounded-2xl border border-white/[0.06] p-4" data-testid="wizard-plan-panel">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                  <FileCode2 className="size-4 text-violet-300" />
                  配置预览（尚未写入目标主机）
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {plan.url ? (
                    <Badge variant="violet" data-testid="wizard-plan-url">
                      {plan.url}
                    </Badge>
                  ) : null}
                  {plan.service ? <Badge variant="info">服务 {plan.service}</Badge> : null}
                  {(plan.ports || []).map((p) => (
                    <Badge key={p} variant="secondary">
                      端口 {p}
                    </Badge>
                  ))}
                </div>
              </div>

              {plan.warnings && plan.warnings.length > 0 ? (
                <div className="space-y-1.5" data-testid="wizard-plan-warnings">
                  {plan.warnings.map((w, i) => (
                    <div key={i} className="flex items-start gap-2 rounded-xl border border-amber-400/25 bg-amber-400/[0.06] px-2.5 py-2 text-[11.5px] text-amber-200" data-testid={`wizard-plan-warning-${i}`}>
                      <Info className="mt-0.5 size-3.5 shrink-0" />
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              ) : null}

              {plan.installPackages && plan.installPackages.length > 0 ? (
                <div className="flex items-center gap-2 rounded-xl border border-cyan-400/25 bg-cyan-400/[0.06] px-2.5 py-2 text-[11.5px] text-cyan-200" data-testid="wizard-plan-install">
                  <Info className="size-3.5 shrink-0" />
                  将安装软件包：<span className="mono">{plan.installPackages.join(", ")}</span>
                </div>
              ) : null}

              <div className="space-y-2" data-testid="wizard-plan-files">
                {(plan.files || []).map((f, i) => (
                  <div key={f.path} className="overflow-hidden rounded-xl border border-white/[0.07] bg-[#070c1a]/70" data-testid={`wizard-plan-file-${i}`}>
                    <div className="flex flex-wrap items-center justify-between gap-1 border-b border-white/[0.06] px-3 py-1.5">
                      <span className="mono flex min-w-0 items-center gap-1.5 truncate text-[11px] text-slate-200">
                        <FileCode2 className="size-3.5 shrink-0 text-violet-300" />
                        {f.path}
                      </span>
                      <span className="flex items-center gap-1.5 text-[10px] text-slate-500">
                        <span>{f.description}</span>
                        {f.mode ? <span className="mono rounded bg-white/[0.06] px-1 py-px">{f.mode}</span> : null}
                      </span>
                    </div>
                    <pre
                      data-testid={`wizard-plan-content-${i}`}
                      className="mono scrollbar-thin max-h-[220px] overflow-auto whitespace-pre px-3 py-2 text-[11px] leading-relaxed text-slate-300"
                    >
                      {f.content || "（空文件）"}
                    </pre>
                  </div>
                ))}
              </div>

              {(plan.commands || []).length > 0 ? (
                <div data-testid="wizard-plan-commands">
                  <div className="mb-1.5 text-xs font-medium text-slate-300">将执行的命令</div>
                  <div className="space-y-1">
                    {plan.commands.map((c, i) => (
                      <div key={i} className="flex flex-col gap-0.5 rounded-lg border border-white/[0.06] bg-black/20 px-2.5 py-1.5 sm:flex-row sm:items-center sm:gap-2" data-testid={`wizard-plan-command-${i}`}>
                        <span className="flex shrink-0 items-center gap-1 text-[11px] text-slate-400">
                          <Terminal className="size-3 text-violet-300" />
                          {c.description}
                        </span>
                        <code className="mono min-w-0 break-all text-[11px] text-cyan-200">{c.command}</code>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {!plan && !result && !createError && !planError ? (
            <div className="glass-subtle flex min-h-[260px] flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-white/[0.08] px-4 text-center" data-testid="wizard-empty-preview">
              <span className="flex size-12 items-center justify-center rounded-2xl bg-violet-400/10 text-violet-300 ring-1 ring-inset ring-violet-400/25">
                {rtLoading && !runtimes ? <Loader2 className="size-5 animate-spin" /> : <Wand2 className="size-5" />}
              </span>
              <div className="text-sm font-medium text-slate-200">填写左侧表单，预览将写入的配置</div>
              <div className="max-w-sm text-xs leading-relaxed text-slate-500">
                点击「预览配置」查看将写入的 Nginx 站点配置、systemd 单元、环境变量文件与将执行的命令；确认无误后点击「一键创建站点」。
              </div>
              <div className="mono mt-1 flex items-center gap-1.5 text-[10.5px] text-slate-600">
                <Circle className="size-2 fill-current" />
                改动经 nginx -t 校验，失败自动回滚
              </div>
            </div>
          ) : null}

          {planLoading ? (
            <div className="flex items-center gap-2 rounded-2xl border border-violet-400/20 bg-violet-400/[0.05] px-3.5 py-3 text-xs text-violet-200" data-testid="wizard-plan-loading">
              <Loader2 className="size-3.5 animate-spin" />
              正在生成预览计划…
            </div>
          ) : null}
          {creating ? (
            <div className="flex items-center gap-2 rounded-2xl border border-violet-400/20 bg-violet-400/[0.05] px-3.5 py-3 text-xs text-violet-200" data-testid="wizard-creating">
              <Loader2 className="size-3.5 animate-spin" />
              正在创建站点并执行校验/启动步骤…
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export default WizardTab;
