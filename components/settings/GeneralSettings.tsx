"use client";

import * as React from "react";
import { Clock, Globe, RefreshCw, Save, Server, ShieldCheck, Wrench } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, errorMessage } from "@/lib/api";
import {
  Banner,
  Row,
  SaveButton,
  SectionTitle,
  Toggle,
  type CenterEffective,
  type OnSaved,
  type CenterSettings,
  type GeneralCfg,
  type ServerTimeInfo,
} from "@/components/settings/centerShared";

export interface GeneralSettingsProps {
  settings: CenterSettings;
  effective: CenterEffective;
  serverTime: ServerTimeInfo | null;
  onSaved: OnSaved;
}

const HIDDEN_MENU_OPTIONS = [
  { id: "storage", label: "网盘" },
  { id: "forwards", label: "端口转发" },
  { id: "batch", label: "批量执行" },
  { id: "snippets", label: "快捷命令" },
  { id: "audit", label: "会话记录" },
  { id: "software", label: "软件中心" },
  { id: "plugins", label: "插件" },
];

export function GeneralSettings({ settings, effective, serverTime, onSaved }: GeneralSettingsProps) {
  const [form, setForm] = React.useState<GeneralCfg>(settings.general);
  const [portInput, setPortInput] = React.useState(String(settings.general.port));
  const [timeoutInput, setTimeoutInput] = React.useState(String(Math.round((settings.general.sessionTimeoutMinutes || 1440) / 60) || 24));
  const [saving, setSaving] = React.useState<string | null>(null);
  const [time, setTime] = React.useState<ServerTimeInfo | null>(serverTime);
  const [syncing, setSyncing] = React.useState(false);

  React.useEffect(() => {
    setForm(settings.general);
    setPortInput(String(settings.general.port));
    const hours = (settings.general.sessionTimeoutMinutes || 1440) / 60;
    setTimeoutInput(String(Math.round(hours * 100) / 100));
  }, [settings.general]);

  React.useEffect(() => {
    if (serverTime) setTime(serverTime);
  }, [serverTime]);

  const authOn = effective.authEnabled;

  const patch = async (body: Record<string, unknown>, key: string, extraToast?: string) => {
    if (saving) return;
    setSaving(key);
    try {
      const res = await api<{ settings: CenterSettings; effective: CenterEffective; server?: ServerTimeInfo; warnings?: string[]; restartRequired?: boolean; restartRequested?: boolean }>(
        "/api/settings/center",
        { method: "PATCH", body: JSON.stringify(body) },
      );
      onSaved(res.settings, res.effective, res.server, res.warnings);
      const desc = [extraToast, ...(res.warnings || [])].filter(Boolean).join("；");
      if (res.restartRequested) {
        toast.success("已保存，正在重启面板服务并切换到新端口", { description: desc || undefined });
      } else if (res.restartRequired) {
        toast.success("已保存，重启面板服务后新端口生效", { description: desc || undefined });
      } else {
        toast.success("设置已保存", { description: desc || undefined });
      }
    } catch (err) {
      toast.error("保存失败", { description: errorMessage(err) });
    } finally {
      setSaving(null);
    }
  };

  const saveAlias = () => patch({ general: { alias: form.alias, menuTitle: form.menuTitle } }, "alias");
  const savePort = (restart: boolean) => {
    const n = Number(portInput);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) {
      toast.error("面板端口范围需在 1024 - 65535 之间");
      return;
    }
    void patch({ general: { port: n }, restart }, "port", restart ? `新端口 ${n}` : "下次启动后生效");
  };
  const saveSafeEntry = () => {
    const v = form.safeEntry.trim();
    if (v && !/^\/[A-Za-z0-9_-]{1,64}$/.test(v)) {
      toast.error("安全入口格式不正确（需以 / 开头，仅含字母、数字、下划线、短横线）");
      return;
    }
    void patch({ general: { safeEntry: v } }, "safeEntry");
  };
  const saveDomain = () => {
    if (form.bindDomain.trim() && /\s/.test(form.bindDomain.trim())) {
      toast.error("绑定域名格式不正确");
      return;
    }
    void patch({ general: { bindDomain: form.bindDomain.trim(), allowIPAccess: form.allowIPAccess } }, "domain");
  };
  const saveTimeout = () => {
    const hours = Number(timeoutInput);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 720) {
      toast.error("超时时间需在 0.1 - 720 小时（最多 30 天）之间");
      return;
    }
    void patch({ general: { sessionTimeoutMinutes: Math.max(1, Math.round(hours * 60)) } }, "timeout");
  };
  const saveDirs = () => {
    void patch({ general: { defaultSiteDir: form.defaultSiteDir.trim(), defaultBackupDir: form.defaultBackupDir.trim() } }, "dirs");
  };
  const saveServerIP = () => patch({ general: { serverIP: form.serverIP.trim() } }, "serverIP");
  const saveTimezone = () => patch({ general: { timezone: form.timezone.trim() || "Asia/Shanghai" } }, "timezone");
  const toggleApi = (v: boolean) => {
    setForm((f) => ({ ...f, apiEnabled: v }));
    void patch({ general: { apiEnabled: v } }, "api", v ? "API 接口已开启" : "API 接口已关闭（API Token 调用将被拒绝，Web 控制台不受影响）");
  };
  const toggleDev = (v: boolean) => {
    setForm((f) => ({ ...f, developerMode: v }));
    void patch({ general: { developerMode: v } }, "dev", v ? "开发者模式已开启" : "开发者模式已关闭");
  };
  const toggleLocationHint = (v: boolean) => {
    setForm((f) => ({ ...f, loginLocationHint: v }));
    void patch({ general: { loginLocationHint: v } }, "loc");
  };
  const togglePanelSSL = (v: boolean) => {
    setForm((f) => ({ ...f, panelSsl: v }));
    void patch({ general: { panelSsl: v }, restart: v }, "ssl", v ? "已启用面板 SSL 配置（需反向代理提供 HTTPS）" : undefined);
  };
  const toggleHidden = (id: string) => {
    const cur = form.hiddenMenu || [];
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
    setForm((f) => ({ ...f, hiddenMenu: next }));
    void patch({ general: { hiddenMenu: next } }, "hidden");
  };

  const syncTime = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const res = await api<{ ok: boolean; message: string; server?: ServerTimeInfo }>("/api/settings/center/time/sync", {
        method: "POST",
        body: JSON.stringify({ timezone: form.timezone || "Asia/Shanghai" }),
      });
      if (res.server) setTime(res.server);
      if (res.ok) toast.success("服务器时间已同步", { description: res.message });
      else toast.warning("未完成自动同步", { description: res.message });
    } catch (err) {
      toast.error("同步服务器时间失败", { description: errorMessage(err) });
    } finally {
      setSyncing(false);
    }
  };

  const refreshTime = async () => {
    try {
      const res = await api<ServerTimeInfo>("/api/settings/center/time");
      setTime(res);
    } catch {
      /* ignore */
    }
  };

  const restartPending = effective.restartPort || effective.portRestartPending || 0;

  return (
    <div data-testid="settings-section-general" className="space-y-4">
      {!authOn ? (
        <Banner tone="warn" testId="settings-auth-disabled-banner">
          当前以 <span className="mono">NEBULA_AUTH_DISABLED</span> 运行：登录鉴权相关设置（密码复杂度 / 过期、动态口令、授权 IP、BasicAuth、未认证响应状态、安全告警等）可保存但在本模式下不生效。
        </Banner>
      ) : null}
      <div className="glass-panel settings-card p-4 sm:p-5">
        <SectionTitle
          icon={<ShieldCheck className="size-3.5" />}
          title="面板与访问"
          desc="面板别名、安全入口、端口与域名绑定；修改后立即持久化。"
        />
        <Row label="面板别名" hint="显示在浏览器标题、顶栏与登录页，留空使用默认 NEBULA Console。">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              data-testid="settings-input-alias"
              value={form.alias}
              maxLength={64}
              onChange={(e) => setForm((f) => ({ ...f, alias: e.target.value }))}
              placeholder="例如：我的运维面板"
              className="min-w-0 flex-1 sm:max-w-xs"
            />
            <SaveButton onClick={saveAlias} saving={saving === "alias"} testId="settings-btn-save-alias" icon={<Save className="size-3.5" />} />
          </div>
        </Row>
        <Row label="左侧菜单标题" hint="覆盖侧栏顶部的品牌副标题文字，留空使用默认。">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              data-testid="settings-input-menu-title"
              value={form.menuTitle}
              maxLength={64}
              onChange={(e) => setForm((f) => ({ ...f, menuTitle: e.target.value }))}
              placeholder="例如：星云控制台"
              className="min-w-0 flex-1 sm:max-w-xs"
            />
            <SaveButton onClick={saveAlias} saving={saving === "alias"} testId="settings-btn-save-menu-title" icon={<Save className="size-3.5" />} />
          </div>
        </Row>
        <Row
          label="面板端口"
          hint={
            <>
              建议端口范围 1024 - 65535。当前监听端口 <span className="mono text-slate-300">{effective.port}</span>
              {restartPending ? (
                <>
                  ，已保存新端口 <span className="mono text-amber-200">{restartPending}</span> 待重启生效。
                </>
              ) : null}
            </>
          }
        >
          <div className="flex flex-wrap items-center gap-2">
            <Input
              data-testid="settings-input-port"
              value={portInput}
              inputMode="numeric"
              onChange={(e) => setPortInput(e.target.value.replace(/[^\d]/g, ""))}
              className="w-32"
            />
            <SaveButton onClick={() => savePort(false)} saving={saving === "port"} testId="settings-btn-save-port" label="保存" icon={<Save className="size-3.5" />} />
            <Button
              variant="outline"
              size="sm"
              data-testid="settings-btn-save-restart-port"
              disabled={saving === "port"}
              onClick={() => savePort(true)}
            >
              <RefreshCw className="size-3.5" />
              保存并重启
            </Button>
          </div>
        </Row>
        <Row
          label="安全入口路径"
          hint={
            <>
              设置后仅可通过该路径（例如 <span className="mono">/hcnjadmin</span>）访问面板，其它页面路径返回 404 隐藏面板；<span className="mono">/api</span> 与静态资源不受影响。
            </>
          }
        >
          <div className="flex flex-wrap items-center gap-2">
            <Input
              data-testid="settings-input-safe-entry"
              value={form.safeEntry}
              onChange={(e) => setForm((f) => ({ ...f, safeEntry: e.target.value }))}
              placeholder="/hcnjadmin（留空不启用）"
              className="min-w-0 flex-1 sm:max-w-xs"
            />
            <SaveButton onClick={saveSafeEntry} saving={saving === "safeEntry"} testId="settings-btn-save-safe-entry" icon={<Save className="size-3.5" />} />
          </div>
          {effective.safeEntry ? (
            <div className="text-[11px] text-emerald-300" data-testid="settings-safe-entry-active">
              当前生效：<span className="mono">{effective.safeEntry}</span>
            </div>
          ) : null}
        </Row>
        <Row label="绑定域名" hint="设置后仅允许通过该域名访问（其他 Host 返回 403）。开启「允许本机 IP/调试访问」后 127.0.0.1 与 IP 直连仍可访问。">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              data-testid="settings-input-bind-domain"
              value={form.bindDomain}
              onChange={(e) => setForm((f) => ({ ...f, bindDomain: e.target.value }))}
              placeholder="例如：panel.example.com"
              className="min-w-0 flex-1 sm:max-w-xs"
            />
            <SaveButton onClick={saveDomain} saving={saving === "domain"} testId="settings-btn-save-bind-domain" icon={<Save className="size-3.5" />} />
          </div>
          <label className="flex items-center gap-2 pt-1 text-xs text-slate-400">
            <Toggle
              checked={form.allowIPAccess}
              onCheckedChange={(v) => setForm((f) => ({ ...f, allowIPAccess: v }))}
              testId="settings-switch-allow-ip-debug"
              label="允许本机 IP 调试访问"
            />
            <span>允许本机 IP / 调试地址访问（关闭后将无法通过 IP 访问）</span>
          </label>
        </Row>
        <Row label="开发者模式" hint="仅开发调试时开启，不影响生产功能；开启后在设置中心显示调试信息。">
          <Toggle checked={form.developerMode} onCheckedChange={toggleDev} testId="settings-switch-developer-mode" label="开发者模式" />
        </Row>
        <Row
          label="API 接口"
          hint="关闭后 API Token（Bearer / X-API-Token）访问除 /api/auth/*、/api/health 外的接口将返回 403「API 接口已关闭」；浏览器 Web 控制台（Cookie 会话）不受影响。"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Toggle checked={form.apiEnabled} onCheckedChange={toggleApi} testId="settings-switch-api-enabled" label="API 接口" />
            <Badge variant={form.apiEnabled ? "success" : "secondary"}>{form.apiEnabled ? "已开启" : "已关闭"}</Badge>
          </div>
        </Row>
        <Row label="面板 SSL" hint="标记面板通过 HTTPS 访问（需在反向代理或网关处配置证书；开启后不会自动修改监听协议）。">
          <div className="flex flex-wrap items-center gap-2">
            <Toggle checked={form.panelSsl} onCheckedChange={togglePanelSSL} testId="settings-switch-panel-ssl" label="面板 SSL" />
            <Badge variant={form.panelSsl ? "success" : "secondary"}>{form.panelSsl ? "已开启" : "未开启"}</Badge>
          </div>
        </Row>
        <Row label="面板菜单栏隐藏" hint="勾选的视图将从顶栏快捷入口 / 更多菜单与 Hub 中隐藏（仍可通过 URL 访问）。">
          <div className="flex flex-wrap gap-1.5">
            {HIDDEN_MENU_OPTIONS.map((opt) => {
              const active = (form.hiddenMenu || []).includes(opt.id);
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => toggleHidden(opt.id)}
                  data-testid={`settings-hidden-menu-${opt.id}`}
                  data-active={active ? "true" : "false"}
                  className={
                    active
                      ? "rounded-md border border-amber-400/45 bg-amber-400/15 px-2 py-0.5 text-xs text-amber-200"
                      : "rounded-md border border-[rgba(148,178,255,0.16)] bg-[rgba(148,178,255,0.05)] px-2 py-0.5 text-xs text-slate-400 hover:text-slate-200"
                  }
                >
                  {opt.label}
                  {active ? "（隐藏）" : ""}
                </button>
              );
            })}
          </div>
        </Row>
      </div>

      <div className="glass-panel settings-card p-4 sm:p-5">
        <SectionTitle icon={<Server className="size-3.5" />} title="面板设置" desc="会话超时、默认目录、服务器 IP 与时间时区。留空项使用系统默认值。" />
        <Row label="超时时间" hint="用户超过该时间未操作面板将自动退出登录（会话空闲超时，1 分钟 - 30 天）。">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              data-testid="settings-input-session-timeout"
              value={timeoutInput}
              inputMode="decimal"
              onChange={(e) => setTimeoutInput(e.target.value.replace(/[^\d.]/g, ""))}
              className="w-28"
            />
            <span className="text-xs text-slate-400">小时</span>
            <SaveButton onClick={saveTimeout} saving={saving === "timeout"} testId="settings-btn-save-timeout" icon={<Clock className="size-3.5" />} />
          </div>
        </Row>
        <Row label="默认建站目录" hint="创建的站点默认保存到该目录（仅保存配置供建站向导等模块读取）。">
          <Input
            data-testid="settings-input-default-site-dir"
            value={form.defaultSiteDir}
            onChange={(e) => setForm((f) => ({ ...f, defaultSiteDir: e.target.value }))}
            placeholder="/www/wwwroot"
            className="sm:max-w-sm"
          />
        </Row>
        <Row label="默认备份目录" hint={`网站与站点的默认备份目录；留空使用数据目录下的 backups（当前生效：${effective.backupDir || "默认"}）。`}>
          <Input
            data-testid="settings-input-default-backup-dir"
            value={form.defaultBackupDir}
            onChange={(e) => setForm((f) => ({ ...f, defaultBackupDir: e.target.value }))}
            placeholder="留空使用默认 backups 目录"
            className="sm:max-w-sm"
          />
        </Row>
        <div className="-mt-2 mb-2 flex justify-end">
          <SaveButton onClick={saveDirs} saving={saving === "dirs"} testId="settings-btn-save-dirs" icon={<Save className="size-3.5" />} />
        </div>
        <Row label="服务器 IP" hint="默认为外网 IP；在本地虚拟机测试可填写虚拟机内网 IP。">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              data-testid="settings-input-server-ip"
              value={form.serverIP}
              onChange={(e) => setForm((f) => ({ ...f, serverIP: e.target.value }))}
              placeholder="例如：203.0.113.10"
              className="min-w-0 flex-1 sm:max-w-xs"
            />
            <SaveButton onClick={saveServerIP} saving={saving === "serverIP"} testId="settings-btn-save-server-ip" icon={<Save className="size-3.5" />} />
          </div>
        </Row>
        <Row label="服务器时间" hint="展示当前服务器本地时间；本机无权限修改系统时区时仅展示，不伪造成功。">
          <div className="flex flex-wrap items-center gap-2">
            <span className="mono rounded-lg border border-[rgba(148,178,255,0.14)] bg-[rgba(7,12,26,0.55)] px-3 py-1.5 text-xs text-slate-200" data-testid="settings-server-time">
              {time?.serverTime || "—"}
            </span>
            <Button variant="outline" size="sm" onClick={() => void refreshTime()} data-testid="settings-btn-refresh-time">
              <RefreshCw className="size-3.5" />
              刷新
            </Button>
            <Button variant="outline" size="sm" onClick={() => void syncTime()} disabled={syncing} data-testid="settings-btn-sync-time">
              {syncing ? <RefreshCw className="size-3.5 animate-spin" /> : <Clock className="size-3.5" />}
              同步
            </Button>
          </div>
        </Row>
        <Row label="服务器时区" hint="例如北京时间请选择 Asia/Shanghai。修改后点击「保存」仅更新配置，「同步」按钮会尝试通过 timedatectl 应用并返回结果。">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              data-testid="settings-input-timezone"
              value={form.timezone}
              onChange={(e) => setForm((f) => ({ ...f, timezone: e.target.value }))}
              placeholder="Asia/Shanghai"
              className="w-44"
            />
            <SaveButton onClick={saveTimezone} saving={saving === "timezone"} testId="settings-btn-save-timezone" icon={<Save className="size-3.5" />} />
          </div>
        </Row>
        <Row label="登录归属地提示" hint="登录成功后展示登录 IP；归属地查询需要 GeoIP 库，本版本仅记录并展示登录 IP。">
          <div className="flex flex-wrap items-center gap-2">
            <Toggle checked={form.loginLocationHint} onCheckedChange={toggleLocationHint} testId="settings-switch-login-location-hint" label="登录归属地提示" />
            <Badge variant="secondary">仅记录 IP · GeoIP 归属地暂未内置</Badge>
          </div>
        </Row>
        <Row label="多端/高级能力" hint="绑定云账号、在线客服、云端请求方式、免端口访问、整机迁移等依赖云端或跨机能力，本离线版本不提供。">
          <div className="flex flex-wrap gap-2 text-xs text-slate-500">
            <span className="rounded-md border border-dashed border-[rgba(148,178,255,0.16)] px-2 py-1">绑定云账号：不适用</span>
            <span className="rounded-md border border-dashed border-[rgba(148,178,255,0.16)] px-2 py-1">在线客服：不适用</span>
            <span className="rounded-md border border-dashed border-[rgba(148,178,255,0.16)] px-2 py-1">免端口访问：后续支持</span>
          </div>
        </Row>
      </div>

      {form.developerMode ? (
        <div className="glass-panel settings-card p-4 text-[11px] text-slate-400" data-testid="settings-dev-info">
          <div className="mb-1 inline-flex items-center gap-1.5 text-slate-200">
            <Wrench className="size-3.5" /> 开发者调试信息
          </div>
          <pre className="mono overflow-x-auto whitespace-pre-wrap break-all rounded-lg border border-[rgba(148,178,255,0.12)] bg-[rgba(5,7,15,0.6)] p-2.5 text-[10.5px] leading-relaxed text-slate-400">
{JSON.stringify(
  {
    authEnabled: effective.authEnabled,
    port: effective.port,
    restartPending: restartPending || null,
    safeEntry: effective.safeEntry || null,
    bindDomain: effective.bindDomain || null,
    backupDir: effective.backupDir,
    degraded: effective.degraded,
    serverTZ: time?.systemTZ,
    platform: time?.platform,
  },
  null,
  2,
)}
          </pre>
        </div>
      ) : null}
      <div className="text-[11px] text-slate-500">
        {effective.authEnabled ? (
          <span className="inline-flex items-center gap-1">
            <Globe className="size-3" /> 登录鉴权已启用，安全设置将真实生效。
          </span>
        ) : (
          <span>登录鉴权未启用（NEBULA_AUTH_DISABLED=1）。</span>
        )}
      </div>
    </div>
  );
}

export default GeneralSettings;
