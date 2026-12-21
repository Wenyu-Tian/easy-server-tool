"use client";

import * as React from "react";
import {
  AlertTriangle,
  FileCode2,
  Globe,
  Layers,
  Loader2,
  Lock,
  Save,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { errMsg, nginxApi, type NginxApiError, type SiteDetailResponse, type SiteInfo, type SiteSaveResponse, type SiteTemplate } from "./types";

const FALLBACK_TEMPLATES: SiteTemplate[] = [
  {
    id: "static",
    label: "静态站点",
    hint: "托管静态文件目录",
    content: "server {\n    listen 80;\n    server_name example.com;\n    root /var/www/example;\n    index index.html;\n    location / {\n        try_files $uri $uri/ =404;\n    }\n}\n",
  },
  {
    id: "proxy",
    label: "反向代理",
    hint: "转发到上游应用",
    content: "server {\n    listen 80;\n    server_name app.example.com;\n    location / {\n        proxy_pass http://127.0.0.1:3000;\n        proxy_set_header Host $host;\n        proxy_set_header X-Real-IP $remote_addr;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n    }\n}\n",
  },
];

const TEMPLATE_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  static: FileCode2,
  proxy: Layers,
  https: Lock,
  redirect: Sparkles,
  upstream: Globe,
};

export interface SiteDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  hostName?: string;
  /** 编辑模式时传入；新建时为 null */
  site: SiteInfo | null;
  templates: SiteTemplate[];
  onSaved: (site: SiteInfo | undefined) => void;
}

export function SiteDialog({ open, onOpenChange, hostId, hostName, site, templates, onSaved }: SiteDialogProps) {
  const editing = Boolean(site);
  const tplList = templates.length > 0 ? templates : FALLBACK_TEMPLATES;

  const [name, setName] = React.useState("");
  const [scope, setScope] = React.useState<"sites-available" | "conf.d">("sites-available");
  const [content, setContent] = React.useState("");
  const [enabled, setEnabled] = React.useState(true);
  const [loading, setLoading] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [saveDetails, setSaveDetails] = React.useState<string | null>(null);
  const [activeTpl, setActiveTpl] = React.useState<string | null>(null);
  const loadedKeyRef = React.useRef<string>("");
  const errorRef = React.useRef<HTMLDivElement | null>(null);

  // 打开时初始化 / 编辑时加载详情
  React.useEffect(() => {
    if (!open) {
      loadedKeyRef.current = "";
      return;
    }
    const key = editing && site ? `${site.scope}:${site.name}` : "__new__";
    if (loadedKeyRef.current === key) return;
    loadedKeyRef.current = key;
    setSaveError(null);
    setSaveDetails(null);
    setLoadError(null);
    setActiveTpl(null);
    if (editing && site) {
      setName(site.name);
      setScope(site.scope);
      setEnabled(site.enabled);
      setContent("");
      setLoading(true);
      let alive = true;
      nginxApi<SiteDetailResponse>(`/sites/detail?hostId=${encodeURIComponent(hostId)}&name=${encodeURIComponent(site.name)}&scope=${encodeURIComponent(site.scope)}`)
        .then((res) => {
          if (!alive) return;
          setContent(res.content || "");
        })
        .catch((err) => {
          if (!alive) return;
          setLoadError(errMsg(err));
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
      return () => {
        alive = false;
      };
    }
    setName("");
    setScope("sites-available");
    setEnabled(true);
    setContent("");
    setLoading(false);
    return undefined;
  }, [open, editing, site, hostId]);

  const applyTemplate = (tpl: SiteTemplate) => {
    setContent(tpl.content);
    setActiveTpl(tpl.id);
    setSaveError(null);
    setSaveDetails(null);
    if (!editing && !name.trim()) {
      const suggested = tpl.id === "static" ? "static-site" : tpl.id === "proxy" ? "reverse-proxy" : tpl.id === "https" ? "https-site" : tpl.id === "redirect" ? "redirect-site" : "load-balancer";
      setName(suggested);
    }
  };

  const handleSave = async () => {
    if (saving) return;
    setSaveError(null);
    setSaveDetails(null);
    const trimmedName = name.trim();
    if (!trimmedName) {
      setSaveError("请填写站点名称");
      return;
    }
    if (/[\/\\;'"`$\s]|\.\./.test(trimmedName)) {
      setSaveError("站点名称不合法：仅支持字母、数字、点、下划线和连字符，且不能包含空格、斜杠或分号");
      return;
    }
    if (!content.trim()) {
      setSaveError("配置内容不能为空");
      return;
    }
    setSaving(true);
    try {
      const payload = editing && site
        ? { hostId, name: site.name, scope: site.scope, content, reload: true }
        : { hostId, name: trimmedName, scope, content, create: true, enabled, reload: true };
      const res = await nginxApi<SiteSaveResponse>("/sites/save", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      onSaved(res.site);
      onOpenChange(false);
    } catch (err) {
      const e = err as NginxApiError;
      setSaveError(errMsg(err));
      const detail = e?.details || e?.output || (e?.data && typeof e.data.details === "string" ? (e.data.details as string) : undefined);
      setSaveDetails(detail || null);
      window.setTimeout(() => {
        errorRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }, 60);
    } finally {
      setSaving(false);
    }
  };

  const selectedScope: "sites-available" | "conf.d" = editing && site ? site.scope : scope;

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!saving) onOpenChange(v); }}>
      <DialogContent
        data-testid="nginx-site-dialog"
        className="flex max-h-[88vh] max-w-3xl flex-col gap-0 overflow-x-hidden overflow-y-hidden p-0 sm:p-0"
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <div className="pointer-events-none absolute inset-x-8 top-0 h-px bg-gradient-to-r from-transparent via-emerald-400/70 to-transparent" />
        {/* 头部 */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-white/[0.07] px-5 py-4 sm:px-6">
          <DialogHeader className="min-w-0 pr-8">
            <DialogTitle className="flex items-center gap-2 text-base">
              <span className="icon-tile size-8 rounded-lg text-emerald-300">
                <Globe className="size-4" />
              </span>
              {editing ? `编辑站点 · ${site?.name}` : "新建 Nginx 站点"}
            </DialogTitle>
            <DialogDescription className="truncate text-xs text-slate-400">
              {editing ? "修改后将先运行 nginx -t 校验，失败会自动回滚" : `写入到 ${selectedScope}/`}
              {hostName ? ` · 目标主机：${hostName}` : ""}
            </DialogDescription>
          </DialogHeader>
        </div>

        {/* 主体（可滚动） */}
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-5 py-4 sm:px-6">
          <div className="grid gap-4 sm:grid-cols-[1fr_190px]">
            <div className="space-y-1.5">
              <label htmlFor="nginx-site-name" className="text-xs font-medium text-slate-300">
                站点名称
              </label>
              <Input
                id="nginx-site-name"
                data-testid="nginx-site-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                readOnly={editing}
                disabled={saving || loading}
                placeholder="例如 my-site（conf.d 会自动补 .conf 后缀）"
                className={cn("mono h-10 text-[13px]", editing && "cursor-not-allowed opacity-70")}
                aria-label="站点名称"
              />
            </div>
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-slate-300">作用域</span>
              <div className="flex h-10 items-center rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] p-1" role="group" aria-label="站点作用域">
                {(["sites-available", "conf.d"] as const).map((sc) => {
                  const active = selectedScope === sc;
                  const disabled = editing || saving || loading;
                  return (
                    <button
                      key={sc}
                      type="button"
                      data-testid={`nginx-site-scope-${sc}`}
                      aria-pressed={active}
                      disabled={disabled}
                      onClick={() => setScope(sc)}
                      className={cn(
                        "mono h-full flex-1 whitespace-nowrap rounded-md px-2 text-[10.5px] transition-all",
                        active ? "bg-emerald-400/15 text-emerald-200 ring-1 ring-emerald-400/35" : "text-slate-400 hover:text-slate-200",
                        disabled && "cursor-not-allowed opacity-70",
                      )}
                    >
                      {sc}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* 模板预设 */}
          <div className="mt-4">
            <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-slate-300">
              <Sparkles className="size-3.5 shrink-0 text-emerald-300" />
              <span className="shrink-0">模板预设</span>
              <span className="hidden font-normal text-slate-500 sm:inline">（点击填充示例配置，请替换占位域名 / 端口）</span>
            </div>
            <div className="flex flex-wrap gap-1.5" data-testid="nginx-site-templates">
              {tplList.map((tpl) => {
                const Icon = TEMPLATE_ICONS[tpl.id] || FileCode2;
                const active = activeTpl === tpl.id;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    data-testid={`btn-nginx-template-${tpl.id}`}
                    title={tpl.hint}
                    disabled={saving || loading}
                    onClick={() => applyTemplate(tpl)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-all",
                      active
                        ? "border-emerald-400/50 bg-emerald-400/15 text-emerald-200"
                        : "border-[rgba(148,178,255,0.16)] bg-white/[0.03] text-slate-300 hover:border-emerald-400/35 hover:text-emerald-200",
                    )}
                  >
                    <Icon className="size-3" />
                    {tpl.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 配置内容 */}
          <div className="mt-4">
            <div className="mb-1.5 flex items-center justify-between">
              <label htmlFor="nginx-site-content" className="text-xs font-medium text-slate-300">
                配置内容
              </label>
              <span className="mono text-[10px] text-slate-500" data-testid="nginx-site-content-size">
                {content.length} 字符
              </span>
            </div>
            <div className="relative overflow-hidden rounded-xl border border-white/[0.09] bg-[#060b17] focus-within:border-emerald-400/50 focus-within:shadow-[0_0_0_3px_rgba(52,211,153,0.10)]">
              <div className="flex items-center gap-1.5 border-b border-white/[0.06] bg-white/[0.02] px-3 py-1.5">
                <span className="size-2 rounded-full bg-rose-400/70" />
                <span className="size-2 rounded-full bg-amber-400/70" />
                <span className="size-2 rounded-full bg-emerald-400/70" />
                <span className="mono ml-1.5 truncate text-[10px] text-slate-500" data-testid="nginx-site-path-hint">
                  {selectedScope === "conf.d" ? `/etc/nginx/conf.d/${name.trim() || "<name>"}.conf` : `/etc/nginx/sites-available/${name.trim() || "<name>"}`}
                </span>
              </div>
              <textarea
                id="nginx-site-content"
                data-testid="nginx-site-content"
                aria-label="站点配置内容"
                value={content}
                onChange={(e) => setContent(e.target.value)}
                disabled={saving || loading}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                placeholder={"server {\n    listen 80;\n    server_name example.com;\n    location / {\n        proxy_pass http://127.0.0.1:3000;\n    }\n}"}
                className="mono min-h-[320px] w-full resize-y bg-transparent px-3.5 py-3 text-[12.5px] leading-[1.65] text-emerald-50/90 placeholder:text-slate-600 focus:outline-none disabled:opacity-60"
                style={{ fontFamily: 'var(--font-mono), "JetBrains Mono Variable", ui-monospace, monospace' }}
              />
            </div>
          </div>

          {/* 新建时是否启用 */}
          {!editing ? (
            <div className="mt-4 flex items-center justify-between gap-3 rounded-xl border border-white/[0.07] bg-white/[0.025] px-3.5 py-3">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
                  <ShieldCheck className="size-3.5 text-emerald-300" />
                  保存后立即启用
                </div>
                <p className="mt-0.5 text-[11px] text-slate-500">
                  {selectedScope === "conf.d"
                    ? "conf.d 下保存为 .conf 即为启用；关闭则保存为 .conf.disabled"
                    : "启用会在 sites-enabled 下创建指向 sites-available 的软链接"}
                </p>
              </div>
              <Switch
                data-testid="nginx-site-enabled"
                checked={enabled}
                onCheckedChange={setEnabled}
                disabled={saving || loading}
                aria-label="保存后立即启用"
              />
            </div>
          ) : null}

          {/* 加载错误 */}
          {loadError ? (
            <div className="mt-4 flex items-start gap-2 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3.5 py-3 text-xs text-rose-200" role="alert">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <div>
                <div className="font-medium">读取站点配置失败</div>
                <div className="mono mt-1 whitespace-pre-wrap text-[11px] text-rose-200/80">{loadError}</div>
              </div>
            </div>
          ) : null}

          {/* 校验失败 / 保存错误面板 */}
          {saveError ? (
            <div
              ref={errorRef}
              data-testid="nginx-site-error"
              role="alert"
              className="mt-4 overflow-hidden rounded-xl border border-rose-400/35 bg-rose-500/10"
            >
              <div className="flex items-start gap-2 px-3.5 py-3">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-rose-300" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-semibold text-rose-200">{saveError}</div>
                  {saveDetails ? (
                    <pre
                      data-testid="nginx-site-error-details"
                      className="mono scrollbar-thin mt-2 max-h-[160px] overflow-auto whitespace-pre-wrap rounded-lg border border-rose-400/20 bg-[#1a0710]/70 px-2.5 py-2 text-[11px] leading-relaxed text-rose-100/90"
                    >
                      {saveDetails}
                    </pre>
                  ) : (
                    <div className="mt-1 text-[11px] text-rose-200/70">请检查配置后重试。</div>
                  )}
                </div>
                <button
                  type="button"
                  aria-label="关闭错误提示"
                  className="shrink-0 rounded-md p-1 text-rose-300/70 hover:bg-white/10 hover:text-rose-200"
                  onClick={() => {
                    setSaveError(null);
                    setSaveDetails(null);
                  }}
                >
                  <X className="size-3.5" />
                </button>
              </div>
            </div>
          ) : null}
        </div>

        {/* 底部固定按钮 */}
        <div className="flex shrink-0 flex-col-reverse gap-2 border-t border-white/[0.07] bg-[#0a1122]/60 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <span className="mono hidden text-[10px] text-slate-500 sm:block">nginx -t 校验 → 自动备份 → 重载服务</span>
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="btn-nginx-site-cancel"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="success"
              size="sm"
              data-testid="btn-nginx-site-save"
              disabled={saving || loading}
              onClick={() => void handleSave()}
              title="先校验配置（nginx -t），通过后备份并重载"
              aria-label="测试并保存站点配置"
            >
              {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
              {saving ? "校验并保存中…" : "测试并保存"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
