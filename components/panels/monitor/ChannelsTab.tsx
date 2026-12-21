"use client";

import * as React from "react";
import { Bell, CheckCircle2, Globe, Loader2, Pencil, Plus, Send, Trash2, Webhook, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import { errMsg, monApi, type Channel } from "./types";
import { ChannelDialog, ConfirmDialog } from "./MonitorDialogs";

export function ChannelsTab({
  channels,
  loading,
  onChanged,
  onNotify,
}: {
  channels: Channel[];
  loading: boolean;
  onChanged: () => void;
  onNotify: (msg: string, type?: "info" | "success" | "error") => void;
}) {
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<Channel | null>(null);
  const [deleting, setDeleting] = React.useState<Channel | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [testingId, setTestingId] = React.useState<string | null>(null);
  const [testResults, setTestResults] = React.useState<Record<string, { ok: boolean; text: string }>>({});
  const [delBusy, setDelBusy] = React.useState(false);

  const toggleEnabled = async (c: Channel, next: boolean) => {
    setBusyId(c.id);
    try {
      await monApi(`/channels/${c.id}`, { method: "PATCH", body: JSON.stringify({ enabled: next }) });
      onNotify(`渠道「${c.name}」已${next ? "启用" : "停用"}`, "success");
      onChanged();
    } catch (err) {
      onNotify(`更新失败：${errMsg(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const runTest = async (c: Channel) => {
    setTestingId(c.id);
    try {
      const res = await monApi<{ ok: boolean; status?: number | string; message?: string; error?: string }>(`/channels/${c.id}/test`, { method: "POST" });
      const text = res.ok ? res.message || "测试通知已发送" : res.error || "测试通知发送失败";
      setTestResults((prev) => ({ ...prev, [c.id]: { ok: res.ok, text } }));
      onNotify(res.ok ? `渠道「${c.name}」：${text}` : `渠道「${c.name}」测试失败：${text}`, res.ok ? "success" : "error");
    } catch (err) {
      const text = errMsg(err);
      setTestResults((prev) => ({ ...prev, [c.id]: { ok: false, text } }));
      onNotify(`渠道「${c.name}」测试失败：${text}`, "error");
    } finally {
      setTestingId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setDelBusy(true);
    try {
      await monApi(`/channels/${deleting.id}`, { method: "DELETE" });
      onNotify(`已删除渠道「${deleting.name}」`, "success");
      setDeleting(null);
      onChanged();
    } catch (err) {
      onNotify(`删除失败：${errMsg(err)}`, "error");
    } finally {
      setDelBusy(false);
    }
  };

  const hasBrowser = channels.some((c) => c.type === "browser" && c.enabled);

  return (
    <div className="space-y-3" data-testid="mon-channels-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs text-slate-400">
          共 <span className="mono text-slate-200">{channels.length}</span> 个渠道 · 启用 <span className="mono text-emerald-300">{channels.filter((c) => c.enabled).length}</span> 个
        </div>
        <div className="flex items-center gap-2">
          {!hasBrowser ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8"
              data-testid="btn-mon-enable-browser-channel"
              onClick={async () => {
                try {
                  const res = await monApi<{ ok: boolean; channel: Channel }>("/channels", {
                    method: "POST",
                    body: JSON.stringify({ name: "浏览器站内通知", type: "browser", enabled: true }),
                  });
                  onNotify(`已启用内置浏览器站内通知渠道「${res.channel.name}」`, "success");
                  onChanged();
                } catch (err) {
                  onNotify(`启用失败：${errMsg(err)}`, "error");
                }
              }}
            >
              <Bell className="size-3.5" />
              启用站内浏览器通知
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            data-testid="btn-mon-add-channel"
            onClick={() => {
              setEditing(null);
              setDialogOpen(true);
            }}
          >
            <Plus className="size-3.5" />
            新建渠道
          </Button>
        </div>
      </div>

      {!hasBrowser ? (
        <div className="flex items-start gap-2 rounded-xl border border-cyan-400/20 bg-cyan-400/[0.05] px-3 py-2.5 text-[11.5px] leading-relaxed text-slate-300" data-testid="mon-browser-channel-hint">
          <Bell className="mt-0.5 size-3.5 shrink-0 text-cyan-300" />
          <div>
            浏览器站内通知是内置免配置渠道：启用后，告警触发时面板会轮询告警历史并以 Toast + 系统通知（需浏览器允许）提醒。点击右上角「启用站内浏览器通知」即可开启。
          </div>
        </div>
      ) : null}

      {loading && channels.length === 0 ? (
        <div className="py-10 text-center text-xs text-slate-500">正在加载通知渠道…</div>
      ) : channels.length === 0 ? (
        <EmptyState
          compact
          icon={<Webhook className="size-6" />}
          title="还没有通知渠道"
          description="添加 Webhook 渠道以 POST JSON 告警到外部系统（钉钉/飞书/Slack/自建服务），或启用浏览器站内通知。"
          action={
            <Button type="button" size="sm" data-testid="btn-mon-add-channel-empty" onClick={() => setDialogOpen(true)}>
              <Plus className="size-3.5" />
              新建渠道
            </Button>
          }
        />
      ) : (
        <div className="grid gap-2.5 md:grid-cols-2" data-testid="mon-channels-list">
          {channels.map((c) => {
            const testRes = testResults[c.id];
            const isBrowser = c.type === "browser";
            return (
              <div
                key={c.id}
                data-testid={`mon-channel-card-${c.id}`}
                data-type={c.type}
                data-enabled={c.enabled ? "true" : "false"}
                className={cn(
                  "glass-subtle rounded-2xl border p-3.5 transition-all",
                  c.enabled ? "border-white/[0.07]" : "border-white/[0.04] opacity-70",
                )}
              >
                <div className="flex items-start gap-3">
                  <span className={cn("flex size-9 shrink-0 items-center justify-center rounded-xl", isBrowser ? "bg-violet-500/15 text-violet-300" : "bg-rose-500/15 text-rose-300")}>
                    {isBrowser ? <Bell className="size-4" /> : <Globe className="size-4" />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-slate-100" data-testid={`mon-channel-name-${c.id}`}>
                        {c.name}
                      </span>
                      <span className={cn("rounded-full border px-1.5 py-px text-[10px]", isBrowser ? "border-violet-400/35 bg-violet-500/10 text-violet-200" : "border-rose-400/35 bg-rose-500/10 text-rose-200")}>
                        {isBrowser ? "浏览器站内通知" : `Webhook · ${c.method || "POST"}`}
                      </span>
                    </div>
                    {!isBrowser ? (
                      <div className="mono mt-1 truncate text-[11px] text-slate-400" title={c.url}>
                        {c.url}
                      </div>
                    ) : (
                      <div className="mt-1 text-[11px] text-slate-400">告警触发时在面板内以 Toast / 系统通知提醒</div>
                    )}
                    {!isBrowser && c.headers && Object.keys(c.headers).length > 0 ? (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {Object.keys(c.headers).map((k) => (
                          <span key={k} className="mono rounded border border-white/[0.08] bg-white/[0.03] px-1.5 py-px text-[10px] text-slate-400">
                            {k}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                  <Switch
                    checked={c.enabled}
                    disabled={busyId === c.id}
                    onCheckedChange={(v) => void toggleEnabled(c, v)}
                    data-testid={`mon-channel-toggle-${c.id}`}
                    aria-label={`启用渠道 ${c.name}`}
                  />
                </div>
                {testRes ? (
                  <div
                    className={cn(
                      "mt-2.5 flex items-start gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px]",
                      testRes.ok ? "border-emerald-400/30 bg-emerald-500/10 text-emerald-200" : "border-rose-400/30 bg-rose-500/10 text-rose-200",
                    )}
                    data-testid={`mon-channel-test-result-${c.id}`}
                    data-ok={testRes.ok ? "true" : "false"}
                  >
                    {testRes.ok ? <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" /> : <XCircle className="mt-0.5 size-3.5 shrink-0" />}
                    <span className="break-all">{testRes.text}</span>
                  </div>
                ) : null}
                <div className="mt-3 flex items-center justify-end gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-8"
                    data-testid={`btn-mon-channel-test-${c.id}`}
                    disabled={testingId === c.id}
                    onClick={() => void runTest(c)}
                  >
                    {testingId === c.id ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
                    发送测试
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-8 px-2"
                    data-testid={`btn-mon-channel-edit-${c.id}`}
                    onClick={() => {
                      setEditing(c);
                      setDialogOpen(true);
                    }}
                    title="编辑渠道"
                  >
                    <Pencil className="size-3.5" />
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-8 px-2 text-rose-300 hover:bg-rose-500/15 hover:text-rose-200"
                    data-testid={`btn-mon-channel-delete-${c.id}`}
                    onClick={() => setDeleting(c)}
                    title="删除渠道"
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <ChannelDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        channel={editing}
        onSaved={(c) => {
          onNotify(editing ? `渠道「${c.name}」已更新` : `渠道「${c.name}」已创建`, "success");
          onChanged();
        }}
      />

      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(v) => {
          if (!v) setDeleting(null);
        }}
        title="删除通知渠道"
        description={
          <>
            确认删除通知渠道「<span className="font-medium text-slate-200">{deleting?.name}</span>」？后续告警将不再向该渠道发送通知。
          </>
        }
        confirmText="确认删除"
        busy={delBusy}
        onConfirm={confirmDelete}
        testId="mon-channel-delete-dialog"
        confirmTestId="btn-mon-channel-delete-confirm"
      />
    </div>
  );
}
