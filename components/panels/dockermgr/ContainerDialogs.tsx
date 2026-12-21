"use client";

import * as React from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  Eye,
  EyeOff,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn, copyToClipboard } from "@/lib/utils";
import {
  dockerApi,
  errDetails,
  errMsg,
  formatBytes,
  formatPercent,
  formatRelative,
  formatTime,
  stateLabel,
  stateTone,
  domSafe,
  type ContainerDetailResponse,
  type ContainerInfo,
  type ContainerLogsResponse,
  type ImageInfo,
  type NetworkInfo,
} from "./types";

type Notify = (msg: string, type?: "info" | "success" | "error") => void;

const selectClass =
  "flex h-9 w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 py-1.5 text-sm text-slate-100 shadow-sm transition-all duration-200 hover:border-[rgba(148,178,255,0.28)] focus:border-sky-400/65 focus:outline-none focus:ring-[3px] focus:ring-sky-400/15 disabled:cursor-not-allowed disabled:opacity-50";

/* ============================== 运行容器对话框 ============================== */

interface PortRow {
  id: number;
  hostPort: string;
  containerPort: string;
  protocol: "tcp" | "udp";
}
interface EnvRow {
  id: number;
  key: string;
  value: string;
  show: boolean;
}
interface VolumeRow {
  id: number;
  hostPath: string;
  containerPath: string;
  readOnly: boolean;
}

export interface RunDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  images: ImageInfo[];
  networks: NetworkInfo[];
  initialImage?: string;
  onNotify: Notify;
  onCreated: (name?: string) => void;
}

export function RunDialog({ open, onOpenChange, hostId, images, networks, initialImage, onNotify, onCreated }: RunDialogProps) {
  const idRef = React.useRef(1);
  const nextId = () => idRef.current++;

  const [image, setImage] = React.useState(initialImage || "");
  const [name, setName] = React.useState("");
  const [ports, setPorts] = React.useState<PortRow[]>([]);
  const [envs, setEnvs] = React.useState<EnvRow[]>([]);
  const [volumes, setVolumes] = React.useState<VolumeRow[]>([]);
  const [command, setCommand] = React.useState("");
  const [restartPolicy, setRestartPolicy] = React.useState("no");
  const [network, setNetwork] = React.useState("bridge");
  const [autoPull, setAutoPull] = React.useState(true);
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [errorDetails, setErrorDetails] = React.useState<string>("");
  const [showSuggest, setShowSuggest] = React.useState(false);
  const imageInputRef = React.useRef<HTMLInputElement | null>(null);
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset form on open
  React.useEffect(() => {
    if (!open) return;
    idRef.current = 1;
    setImage(initialImage || "");
    setName("");
    setPorts([{ id: nextId(), hostPort: "", containerPort: "", protocol: "tcp" }]);
    setEnvs([{ id: nextId(), key: "", value: "", show: false }]);
    setVolumes([]);
    setCommand("");
    setRestartPolicy("no");
    setNetwork("bridge");
    setAutoPull(true);
    setSubmitting(false);
    setError(null);
    setErrorDetails("");
    setShowSuggest(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialImage]);

  const localTags = React.useMemo(() => {
    const tags: string[] = [];
    for (const img of images) {
      for (const t of img.repoTags || []) tags.push(t);
    }
    return tags.sort();
  }, [images]);

  const suggestList = React.useMemo(() => {
    const q = image.trim().toLowerCase();
    if (!localTags.length) return [];
    if (!q) return localTags.slice(0, 12);
    return localTags.filter((t) => t.toLowerCase().includes(q)).slice(0, 12);
  }, [image, localTags]);

  const updatePort = (id: number, patch: Partial<PortRow>) => setPorts((rows) => rows.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const updateEnv = (id: number, patch: Partial<EnvRow>) => setEnvs((rows) => rows.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const updateVolume = (id: number, patch: Partial<VolumeRow>) => setVolumes((rows) => rows.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  const handleSubmit = async () => {
    if (submitting) return;
    setError(null);
    setErrorDetails("");
    const img = image.trim();
    if (!img) {
      setError("请输入镜像名称（例如 nginx:alpine）");
      return;
    }
    const payloadPorts = ports
      .filter((p) => p.hostPort.trim() !== "" || p.containerPort.trim() !== "")
      .map((p) => ({ hostPort: p.hostPort.trim(), containerPort: p.containerPort.trim(), protocol: p.protocol }));
    const payloadEnv = envs
      .filter((e) => e.key.trim() !== "" || e.value.trim() !== "")
      .map((e) => ({ key: e.key.trim(), value: e.value }));
    const payloadVolumes = volumes
      .filter((v) => v.hostPath.trim() !== "" || v.containerPath.trim() !== "")
      .map((v) => ({ hostPath: v.hostPath.trim(), containerPath: v.containerPath.trim(), readOnly: v.readOnly }));
    const trimmedName = name.trim();
    setSubmitting(true);
    try {
      const body: Record<string, unknown> = {
        hostId,
        image: img,
        restartPolicy,
        network: network.trim() || undefined,
        autoPull,
        detach: true,
      };
      if (trimmedName) body.name = trimmedName;
      if (payloadPorts.length) body.ports = payloadPorts;
      if (payloadEnv.length) body.env = payloadEnv;
      if (payloadVolumes.length) body.volumes = payloadVolumes;
      if (command.trim()) body.command = command.trim();
      const res = await dockerApi<{ ok: boolean; containerId: string; container?: ContainerInfo }>("/containers/run", {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (!mountedRef.current) return;
      onNotify(`容器 ${trimmedName || res.container?.name || res.containerId?.slice(0, 12) || ""} 已启动`, "success");
      onOpenChange(false);
      onCreated(trimmedName || res.container?.name);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(errMsg(err));
      setErrorDetails(errDetails(err));
      onNotify(`运行容器失败：${errMsg(err)}`, "error");
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !submitting && onOpenChange(v)}>
      <DialogPanel className="max-w-2xl" data-testid="docker-run-dialog">
        <DialogHeader className="border-b border-white/[0.07] px-5 py-4 sm:px-6">
          <DialogTitle className="flex items-center gap-2 text-base">
            <span className="flex size-8 items-center justify-center rounded-lg bg-sky-400/15 text-sky-300 ring-1 ring-inset ring-sky-400/30">
              <Play className="size-4" />
            </span>
            运行容器
          </DialogTitle>
          <DialogDescription className="text-xs text-slate-400">
            基于本地镜像或镜像仓库引用创建并启动一个分离模式（-d）容器，参数逐一校验并安全传递到目标主机 docker。
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4 px-5 py-4 sm:px-6">
          {/* 镜像 + 容器名 */}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="relative">
              <label className="mb-1.5 block text-xs font-medium text-slate-300" htmlFor="input-docker-image">
                镜像 <span className="text-rose-300">*</span>
              </label>
              <Input
                id="input-docker-image"
                ref={imageInputRef}
                data-testid="input-docker-image"
                value={image}
                onChange={(e) => {
                  setImage(e.target.value);
                  setShowSuggest(true);
                }}
                onFocus={() => setShowSuggest(true)}
                onBlur={() => window.setTimeout(() => setShowSuggest(false), 150)}
                placeholder="例如 postgres:16 或 nginx:alpine"
                autoComplete="off"
                spellCheck={false}
                className="mono"
                aria-label="镜像名称"
              />
              {showSuggest && suggestList.length > 0 ? (
                <div
                  className="glass-strong absolute left-0 top-[calc(100%+4px)] z-30 max-h-[180px] w-full overflow-y-auto rounded-xl p-1 shadow-2xl scrollbar-thin"
                  data-testid="docker-image-suggestions"
                  role="listbox"
                >
                  {suggestList.map((t) => (
                    <button
                      key={t}
                      type="button"
                      role="option"
                      aria-selected={image === t}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        setImage(t);
                        setShowSuggest(false);
                        imageInputRef.current?.focus();
                      }}
                      className="mono block w-full truncate rounded-lg px-2 py-1.5 text-left text-[11.5px] text-slate-200 hover:bg-sky-400/15"
                    >
                      {t}
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="mt-1 text-[10.5px] text-slate-500">本地已有 {localTags.length} 个镜像标签，可自动补全或手动输入</div>
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300" htmlFor="input-docker-name">
                容器名称 <span className="text-slate-500">（可选）</span>
              </label>
              <Input
                id="input-docker-name"
                data-testid="input-docker-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如 nebula-dtest-web"
                autoComplete="off"
                spellCheck={false}
                className="mono"
                aria-label="容器名称"
              />
              <div className="mt-1 text-[10.5px] text-slate-500">仅字母、数字及 . _ -，须以字母或数字开头（最长 63 字符）</div>
            </div>
          </div>

          {/* 端口映射 */}
          <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium text-slate-200">端口映射</span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-[11px] text-sky-300"
                data-testid="btn-docker-add-port"
                onClick={() => setPorts((rows) => [...rows, { id: nextId(), hostPort: "", containerPort: "", protocol: "tcp" }])}
              >
                <Plus className="size-3" />
                添加端口
              </Button>
            </div>
            {ports.length === 0 ? (
              <div className="py-1 text-[11px] text-slate-500">未配置端口映射</div>
            ) : (
              <div className="space-y-2">
                {ports.map((p, idx) => (
                  <div key={p.id} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_72px_32px] items-center gap-2">
                    <Input
                      data-testid={`input-docker-host-port-${idx}`}
                      value={p.hostPort}
                      onChange={(e) => updatePort(p.id, { hostPort: e.target.value })}
                      placeholder="宿主端口"
                      inputMode="numeric"
                      className="mono h-8 text-xs"
                      aria-label={`宿主端口 ${idx + 1}`}
                    />
                    <Input
                      data-testid={`input-docker-container-port-${idx}`}
                      value={p.containerPort}
                      onChange={(e) => updatePort(p.id, { containerPort: e.target.value })}
                      placeholder="容器端口"
                      inputMode="numeric"
                      className="mono h-8 text-xs"
                      aria-label={`容器端口 ${idx + 1}`}
                    />
                    <select
                      data-testid={`select-docker-protocol-${idx}`}
                      value={p.protocol}
                      onChange={(e) => updatePort(p.id, { protocol: e.target.value as "tcp" | "udp" })}
                      className={cn(selectClass, "mono h-8 px-2 text-xs")}
                      aria-label={`协议 ${idx + 1}`}
                    >
                      <option value="tcp">TCP</option>
                      <option value="udp">UDP</option>
                    </select>
                    <button
                      type="button"
                      data-testid={`btn-docker-remove-port-${idx}`}
                      onClick={() => setPorts((rows) => rows.filter((r) => r.id !== p.id))}
                      className="flex size-8 items-center justify-center rounded-lg text-slate-500 hover:bg-rose-500/15 hover:text-rose-300"
                      title="删除端口映射"
                      aria-label="删除端口映射"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 环境变量 */}
          <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium text-slate-200">
                环境变量 <span className="text-[10.5px] font-normal text-slate-500">（值将在详情中自动脱敏为 ***）</span>
              </span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-[11px] text-sky-300"
                data-testid="btn-docker-add-env"
                onClick={() => setEnvs((rows) => [...rows, { id: nextId(), key: "", value: "", show: false }])}
              >
                <Plus className="size-3" />
                添加变量
              </Button>
            </div>
            {envs.length === 0 ? (
              <div className="py-1 text-[11px] text-slate-500">未配置环境变量</div>
            ) : (
              <div className="space-y-2">
                {envs.map((e, idx) => (
                  <div key={e.id} className="grid grid-cols-[minmax(0,0.9fr)_minmax(0,1.3fr)_32px_32px] items-center gap-2">
                    <Input
                      data-testid={`input-docker-env-key-${idx}`}
                      value={e.key}
                      onChange={(ev) => updateEnv(e.id, { key: ev.target.value })}
                      placeholder="KEY"
                      className="mono h-8 text-xs"
                      aria-label={`环境变量键 ${idx + 1}`}
                    />
                    <Input
                      data-testid={`input-docker-env-value-${idx}`}
                      type={e.show ? "text" : "password"}
                      value={e.value}
                      onChange={(ev) => updateEnv(e.id, { value: ev.target.value })}
                      placeholder="VALUE"
                      className="mono h-8 text-xs"
                      autoComplete="off"
                      aria-label={`环境变量值 ${idx + 1}`}
                    />
                    <button
                      type="button"
                      data-testid={`btn-docker-toggle-env-${idx}`}
                      onClick={() => updateEnv(e.id, { show: !e.show })}
                      className="flex size-8 items-center justify-center rounded-lg text-slate-400 hover:bg-white/10 hover:text-slate-100"
                      title={e.show ? "隐藏值" : "显示值"}
                      aria-label={e.show ? "隐藏环境变量值" : "显示环境变量值"}
                      aria-pressed={e.show}
                    >
                      {e.show ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                    </button>
                    <button
                      type="button"
                      data-testid={`btn-docker-remove-env-${idx}`}
                      onClick={() => setEnvs((rows) => rows.filter((r) => r.id !== e.id))}
                      className="flex size-8 items-center justify-center rounded-lg text-slate-500 hover:bg-rose-500/15 hover:text-rose-300"
                      title="删除环境变量"
                      aria-label="删除环境变量"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 卷挂载 */}
          <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium text-slate-200">卷挂载</span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-[11px] text-sky-300"
                data-testid="btn-docker-add-volume"
                onClick={() => setVolumes((rows) => [...rows, { id: nextId(), hostPath: "", containerPath: "", readOnly: false }])}
              >
                <Plus className="size-3" />
                添加挂载
              </Button>
            </div>
            {volumes.length === 0 ? (
              <div className="py-1 text-[11px] text-slate-500">未配置卷挂载</div>
            ) : (
              <div className="space-y-2">
                {volumes.map((v, idx) => (
                  <div key={v.id} className="grid grid-cols-[1fr_1fr_auto_32px] items-center gap-2">
                    <Input
                      data-testid={`input-docker-volume-host-${idx}`}
                      value={v.hostPath}
                      onChange={(e) => updateVolume(v.id, { hostPath: e.target.value })}
                      placeholder="宿主绝对路径 /data/app"
                      className="mono h-8 text-xs"
                      aria-label={`宿主路径 ${idx + 1}`}
                    />
                    <Input
                      data-testid={`input-docker-volume-container-${idx}`}
                      value={v.containerPath}
                      onChange={(e) => updateVolume(v.id, { containerPath: e.target.value })}
                      placeholder="容器路径 /app"
                      className="mono h-8 text-xs"
                      aria-label={`容器路径 ${idx + 1}`}
                    />
                    <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-400" title="只读挂载（:ro）">
                      <input
                        type="checkbox"
                        checked={v.readOnly}
                        onChange={(e) => updateVolume(v.id, { readOnly: e.target.checked })}
                        data-testid={`docker-volume-ro-${idx}`}
                        aria-label={`只读挂载 ${idx + 1}`}
                        className="size-3.5 accent-sky-400"
                      />
                      只读
                    </label>
                    <button
                      type="button"
                      data-testid={`btn-docker-remove-volume-${idx}`}
                      onClick={() => setVolumes((rows) => rows.filter((r) => r.id !== v.id))}
                      className="flex size-8 items-center justify-center rounded-lg text-slate-500 hover:bg-rose-500/15 hover:text-rose-300"
                      title="删除挂载"
                      aria-label="删除挂载"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 命令 + 策略 + 网络 */}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label className="mb-1.5 block text-xs font-medium text-slate-300" htmlFor="input-docker-command">
                启动命令 <span className="text-slate-500">（可选，覆盖镜像默认 CMD；按 shell 风格拆分参数，不经过 shell 执行）</span>
              </label>
              <Input
                id="input-docker-command"
                data-testid="input-docker-command"
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                placeholder={'例如 sleep infinity 或 sh -c "echo hello"'}
                className="mono"
                spellCheck={false}
                aria-label="启动命令"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300" htmlFor="select-docker-restart">
                重启策略
              </label>
              <select
                id="select-docker-restart"
                data-testid="select-docker-restart"
                value={restartPolicy}
                onChange={(e) => setRestartPolicy(e.target.value)}
                className={cn(selectClass, "mono")}
                aria-label="重启策略"
              >
                <option value="no">no（不自动重启）</option>
                <option value="always">always（总是重启）</option>
                <option value="unless-stopped">unless-stopped（除非手动停止）</option>
                <option value="on-failure">on-failure（异常退出时重启）</option>
              </select>
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300" htmlFor="select-docker-network">
                网络
              </label>
              <select
                id="select-docker-network"
                data-testid="select-docker-network"
                value={network}
                onChange={(e) => setNetwork(e.target.value)}
                className={cn(selectClass, "mono")}
                aria-label="网络"
              >
                <option value="bridge">bridge（默认桥接）</option>
                {networks
                  .filter((n) => n.name !== "bridge")
                  .map((n) => (
                    <option key={n.id || n.name} value={n.name}>
                      {n.name}（{n.driver}）
                    </option>
                  ))}
              </select>
            </div>
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-300">
            <Switch checked={autoPull} onCheckedChange={setAutoPull} data-testid="docker-auto-pull" aria-label="本地不存在镜像时自动拉取" />
            本地不存在镜像时自动拉取（docker pull，最长等待 300 秒）
          </label>

          {error ? (
            <div className="rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200" data-testid="docker-run-error" role="alert">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <div className="min-w-0">
                  <div className="font-medium">{error}</div>
                  {errorDetails ? (
                    <pre className="mono mt-1.5 max-h-[100px] overflow-auto whitespace-pre-wrap break-all rounded-lg bg-black/30 p-2 text-[10.5px] text-rose-200/75">{errorDetails}</pre>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}
        </DialogBody>
        <DialogFooter className="border-t border-white/[0.07] px-5 py-3.5 sm:px-6">
          <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} disabled={submitting} data-testid="btn-docker-run-cancel">
            取消
          </Button>
          <Button type="button" variant="default" onClick={() => void handleSubmit()} disabled={submitting} data-testid="btn-docker-run-submit">
            {submitting ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />}
            {submitting ? "正在运行容器…" : "运行容器"}
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  );
}

/* ============================== 日志对话框 ============================== */

export interface LogsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  container: ContainerInfo | null;
  onNotify: Notify;
  onAction?: (action: "start" | "stop") => Promise<void>;
  actionBusy?: boolean;
}

export function LogsDialog({ open, onOpenChange, hostId, container, onNotify, onAction, actionBusy }: LogsDialogProps) {
  const [lines, setLines] = React.useState(200);
  const [timestamps, setTimestamps] = React.useState(false);
  const [autoRefresh, setAutoRefresh] = React.useState(false);
  const [logLines, setLogLines] = React.useState<string[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [truncated, setTruncated] = React.useState(false);
  const [lastLoaded, setLastLoaded] = React.useState<string>("");
  const viewerRef = React.useRef<HTMLDivElement | null>(null);
  const seqRef = React.useRef(0);
  const mountedRef = React.useRef(true);
  const cid = container?.id || "";

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = React.useCallback(
    async (opts: { silent?: boolean; scrollToBottom?: boolean } = {}) => {
      if (!cid) return;
      const seq = ++seqRef.current;
      if (!opts.silent) setLoading(true);
      setError(null);
      try {
        const res = await dockerApi<ContainerLogsResponse>(
          `/container/logs?hostId=${encodeURIComponent(hostId)}&id=${encodeURIComponent(cid)}&lines=${lines}&timestamps=${timestamps ? 1 : 0}`,
        );
        if (seq !== seqRef.current || !mountedRef.current) return;
        setLogLines(res.lines || []);
        setTruncated(Boolean(res.truncated));
        setLastLoaded(new Date().toLocaleTimeString("zh-CN", { hour12: false }));
      } catch (err) {
        if (seq !== seqRef.current || !mountedRef.current) return;
        setError(errMsg(err));
      } finally {
        if (seq === seqRef.current && mountedRef.current) setLoading(false);
      }
    },
    [cid, hostId, lines, timestamps],
  );

  React.useEffect(() => {
    if (!open || !cid) return;
    setLogLines([]);
    setTruncated(false);
    setError(null);
    setAutoRefresh(false);
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, cid]);

  // 行数 / 时间戳切换时自动重新加载
  React.useEffect(() => {
    if (!open || !cid) return;
    void load({ silent: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lines, timestamps]);

  // 自动刷新
  React.useEffect(() => {
    if (!open || !cid || !autoRefresh) return;
    const timer = window.setInterval(() => {
      void load({ silent: true });
    }, 2500);
    return () => window.clearInterval(timer);
  }, [open, cid, autoRefresh, load]);

  // 日志更新后滚动到底部
  React.useEffect(() => {
    const el = viewerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logLines.length, error]);

  const handleCopy = async () => {
    const text = logLines.join("\n");
    const ok = await copyToClipboard(text);
    if (ok) onNotify("日志已复制到剪贴板", "success");
    else onNotify("复制失败，请手动选择日志文本", "error");
  };

  const handleDownload = () => {
    try {
      const blob = new Blob([logLines.join("\n") + "\n"], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${domSafe(container?.name || "container")}-logs.txt`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      onNotify("日志已下载", "success");
    } catch {
      onNotify("下载失败", "error");
    }
  };

  const state = container?.state || "exited";
  const running = state === "running";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl gap-0 p-0" data-testid="docker-logs-dialog">
        <DialogHeader className="border-b border-white/[0.07] px-5 py-4 sm:px-6">
          <DialogTitle className="flex flex-wrap items-center gap-2 text-base">
            <span className="flex size-8 items-center justify-center rounded-lg bg-sky-400/15 text-sky-300 ring-1 ring-inset ring-sky-400/30">
              <Clock className="size-4" />
            </span>
            <span>容器日志</span>
            <span className="mono text-sm font-medium text-sky-200" data-testid="docker-logs-container-name">
              {container?.name || "-"}
            </span>
            <Badge variant={stateTone(state)} data-testid="docker-logs-state">
              {stateLabel(state)}
            </Badge>
          </DialogTitle>
          <DialogDescription className="text-xs text-slate-400">
            docker logs --tail {lines} {timestamps ? "--timestamps " : ""}· stdout 与 stderr 合并展示
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-2 border-b border-white/[0.06] bg-white/[0.02] px-5 py-2.5 sm:px-6">
          <select
            data-testid="select-docker-log-lines"
            value={String(lines)}
            onChange={(e) => setLines(Number(e.target.value) || 200)}
            className={cn(selectClass, "mono h-8 w-[110px] text-xs")}
            aria-label="日志行数"
          >
            <option value="100">100 行</option>
            <option value="200">200 行</option>
            <option value="500">500 行</option>
          </select>
          <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-300">
            <Switch checked={timestamps} onCheckedChange={setTimestamps} data-testid="docker-log-timestamps" aria-label="显示时间戳" />
            时间戳
          </label>
          <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-300">
            <Switch checked={autoRefresh} onCheckedChange={setAutoRefresh} data-testid="docker-log-autorefresh" aria-label="自动刷新日志" />
            自动刷新
          </label>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-8"
            data-testid="btn-docker-logs-refresh"
            onClick={() => void load()}
            disabled={loading}
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            刷新
          </Button>
          <Button type="button" size="sm" variant="secondary" className="h-8" data-testid="btn-docker-logs-copy" onClick={() => void handleCopy()} disabled={logLines.length === 0}>
            <Copy className="size-3.5" />
            复制
          </Button>
          <Button type="button" size="sm" variant="ghost" className="h-8" data-testid="btn-docker-logs-download" onClick={handleDownload} disabled={logLines.length === 0}>
            <Download className="size-3.5" />
            下载
          </Button>
          <span className="ml-auto flex items-center gap-2">
            {onAction ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="success"
                  className="h-8"
                  data-testid="btn-docker-logs-start"
                  disabled={running || actionBusy || state === "paused"}
                  onClick={() => void onAction("start")}
                  title="启动容器"
                >
                  <Play className="size-3.5" />
                  启动
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  className="h-8"
                  data-testid="btn-docker-logs-stop"
                  disabled={!running || actionBusy}
                  onClick={() => void onAction("stop")}
                  title="停止容器"
                >
                  <Square className="size-3.5" />
                  停止
                </Button>
              </>
            ) : null}
            <span className="mono hidden text-[10px] text-slate-500 md:inline">{lastLoaded ? `刷新于 ${lastLoaded}` : ""}</span>
          </span>
        </div>
        <DialogBody className="bg-[#04070f] px-0 py-0">
          {error ? (
            <div className="m-4 rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200" data-testid="docker-logs-error" role="alert">
              读取日志失败：{error}
            </div>
          ) : loading && logLines.length === 0 ? (
            <div className="flex h-[320px] items-center justify-center gap-2 text-xs text-slate-400" data-testid="docker-logs-loading">
              <Loader2 className="size-4 animate-spin text-sky-300" />
              正在读取容器日志…
            </div>
          ) : logLines.length === 0 ? (
            <div className="flex h-[320px] flex-col items-center justify-center gap-2 text-xs text-slate-500" data-testid="docker-logs-empty">
              <Clock className="size-7 text-slate-700" />
              暂无日志输出
            </div>
          ) : (
            <div
              ref={viewerRef}
              className="scrollbar-thin mono h-[360px] max-h-[55vh] overflow-auto px-4 py-3 text-[11.5px] leading-[1.7]"
              data-testid="docker-log-viewer"
            >
              {logLines.map((line, i) => (
                <div key={i} className="flex gap-2 whitespace-pre-wrap break-all text-slate-200 hover:bg-white/[0.03]">
                  <span className="w-9 shrink-0 select-none text-right text-[10px] leading-[1.95] text-slate-600">{i + 1}</span>
                  <span className="min-w-0 flex-1">{line || " "}</span>
                </div>
              ))}
            </div>
          )}
          {truncated ? (
            <div className="border-t border-white/[0.06] bg-amber-500/10 px-4 py-1.5 text-[10.5px] text-amber-200">
              日志输出过长已截断，仅显示最近部分
            </div>
          ) : null}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

/* ============================== 详情对话框 ============================== */

export interface DetailDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  container: ContainerInfo | null;
  onNotify: Notify;
}

function DetailRow({ label, children, mono = true }: { label: string; children: React.ReactNode; mono?: boolean }) {
  return (
    <div className="grid grid-cols-[110px_minmax(0,1fr)] gap-2 py-1.5 text-xs">
      <div className="text-slate-500">{label}</div>
      <div className={cn("min-w-0 break-all text-slate-200", mono && "mono")}>{children}</div>
    </div>
  );
}

export function DetailDialog({ open, onOpenChange, hostId, container, onNotify }: DetailDialogProps) {
  const [detail, setDetail] = React.useState<ContainerDetailResponse | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [showRaw, setShowRaw] = React.useState(false);
  const seqRef = React.useRef(0);
  const cid = container?.id || "";

  React.useEffect(() => {
    if (!open || !cid) return;
    setDetail(null);
    setError(null);
    setShowRaw(false);
    const seq = ++seqRef.current;
    setLoading(true);
    dockerApi<ContainerDetailResponse>(`/containers/detail?hostId=${encodeURIComponent(hostId)}&id=${encodeURIComponent(cid)}`)
      .then((res) => {
        if (seq !== seqRef.current) return;
        setDetail(res);
      })
      .catch((err) => {
        if (seq !== seqRef.current) return;
        setError(errMsg(err));
      })
      .finally(() => {
        if (seq === seqRef.current) setLoading(false);
      });
  }, [open, cid, hostId]);

  const info = detail?.container || container;
  const inspect = detail?.inspect as Record<string, unknown> | null;
  const config = (inspect?.Config || {}) as Record<string, unknown>;
  const envList = Array.isArray(config.Env) ? (config.Env as string[]) : [];
  const hostConfig = (inspect?.HostConfig || {}) as Record<string, unknown>;
  const netSettings = (inspect?.NetworkSettings || {}) as Record<string, unknown>;
  const rawJson = detail?.inspect ? JSON.stringify(detail.inspect, null, 2) : "";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPanel className="max-w-3xl" data-testid="docker-detail-dialog">
        <DialogHeader className="border-b border-white/[0.07] px-5 py-4 sm:px-6">
          <DialogTitle className="flex flex-wrap items-center gap-2 text-base">
            <span className="flex size-8 items-center justify-center rounded-lg bg-sky-400/15 text-sky-300 ring-1 ring-inset ring-sky-400/30">
              <ChevronRight className="size-4" />
            </span>
            <span>容器详情</span>
            <span className="mono text-sm font-medium text-sky-200">{info?.name || "-"}</span>
            {info ? <Badge variant={stateTone(info.state)}>{stateLabel(info.state)}</Badge> : null}
          </DialogTitle>
          <DialogDescription className="text-xs text-slate-400">
            环境变量中的密码 / 密钥 / Token 等敏感值已由后端脱敏为 ***（Config.Env 同样已脱敏）
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4 px-5 py-4 sm:px-6">
          {loading ? (
            <div className="flex h-[260px] items-center justify-center gap-2 text-xs text-slate-400" data-testid="docker-detail-loading">
              <Loader2 className="size-4 animate-spin text-sky-300" />
              正在获取容器详情…
            </div>
          ) : error ? (
            <div className="rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200" data-testid="docker-detail-error" role="alert">
              获取详情失败：{error}
            </div>
          ) : info ? (
            <>
              {/* 基本 */}
              <section className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-2" data-testid="docker-detail-basic">
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-sky-300">基本信息</div>
                <DetailRow label="容器 ID">
                  <span className="flex items-center gap-2">
                    <span>{info.id}</span>
                    <button
                      type="button"
                      onClick={() => {
                        void copyToClipboard(info.id);
                        onNotify("容器 ID 已复制", "info");
                      }}
                      className="rounded p-0.5 text-slate-500 hover:bg-white/10 hover:text-slate-200"
                      title="复制容器 ID"
                      aria-label="复制容器 ID"
                    >
                      <Copy className="size-3" />
                    </button>
                  </span>
                </DetailRow>
                <DetailRow label="名称">{info.name}</DetailRow>
                <DetailRow label="镜像">{info.image}</DetailRow>
                {info.imageId ? <DetailRow label="镜像 ID">{info.imageId}</DetailRow> : null}
                <DetailRow label="启动命令">{info.command || "-"}</DetailRow>
                <DetailRow label="创建时间">{formatTime(info.createdAt)}（{formatRelative(info.createdAt)}）</DetailRow>
                <DetailRow label="状态">{info.statusText || stateLabel(info.state)}（{stateLabel(info.state)}{typeof info.exitCode === "number" && info.state === "exited" ? `，退出码 ${info.exitCode}` : ""}）</DetailRow>
                <DetailRow label="重启策略">{info.restartPolicy || "no"}</DetailRow>
                <DetailRow label="PID">{info.pid ? info.pid : "-"}</DetailRow>
                {info.cpuPercent !== undefined || info.memoryUsage !== undefined ? (
                  <DetailRow label="资源占用">
                    <span className="flex flex-wrap items-center gap-3">
                      <span>CPU {formatPercent(info.cpuPercent)}</span>
                      <span>
                        内存 {formatBytes(info.memoryUsage)} / {formatBytes(info.memoryLimit)}（{formatPercent(info.memoryPercent)}）
                      </span>
                    </span>
                  </DetailRow>
                ) : null}
              </section>

              {/* 端口与网络 */}
              <section className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-2" data-testid="docker-detail-network">
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-sky-300">端口与网络</div>
                {info.networks.length === 0 ? (
                  <div className="py-1.5 text-xs text-slate-500">无网络信息</div>
                ) : (
                  <div className="space-y-1.5 py-1">
                    {info.networks.map((n) => (
                      <div key={n.name} className="flex flex-wrap items-center gap-2 text-xs">
                        <Badge variant="info" className="mono">{n.name}</Badge>
                        <span className="mono text-slate-200">{n.ip || "-"}</span>
                        {n.gateway ? <span className="mono text-[11px] text-slate-500">网关 {n.gateway}</span> : null}
                      </div>
                    ))}
                  </div>
                )}
                {info.ports.length === 0 ? (
                  <div className="py-1.5 text-xs text-slate-500">无端口映射</div>
                ) : (
                  <div className="mt-1 overflow-hidden rounded-lg border border-white/[0.06]">
                    <table className="w-full text-left text-[11.5px]">
                      <thead className="bg-white/[0.03] text-slate-400">
                        <tr>
                          <th className="px-2.5 py-1.5 font-medium">宿主地址</th>
                          <th className="px-2.5 py-1.5 font-medium">宿主端口</th>
                          <th className="px-2.5 py-1.5 font-medium">容器端口</th>
                          <th className="px-2.5 py-1.5 font-medium">协议</th>
                        </tr>
                      </thead>
                      <tbody className="mono text-slate-200">
                        {info.ports.map((p, i) => (
                          <tr key={i} className="border-t border-white/[0.05]">
                            <td className="px-2.5 py-1.5">{p.hostIp || "0.0.0.0"}</td>
                            <td className="px-2.5 py-1.5 text-sky-200">{p.hostPort}</td>
                            <td className="px-2.5 py-1.5">{p.containerPort}</td>
                            <td className="px-2.5 py-1.5 uppercase">{p.protocol}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {typeof netSettings.Gateway === "string" && !info.networks.some((n) => n.gateway) ? (
                  <div className="mt-1 text-[11px] text-slate-500">默认网关：{String(netSettings.Gateway)}</div>
                ) : null}
                {typeof hostConfig.Privileged === "boolean" && hostConfig.Privileged ? (
                  <div className="mt-1.5 text-[11px] text-amber-300">特权模式（Privileged）已启用</div>
                ) : null}
              </section>

              {/* 挂载卷 */}
              <section className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-2" data-testid="docker-detail-mounts">
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-sky-300">挂载卷</div>
                {info.mounts.length === 0 ? (
                  <div className="py-1.5 text-xs text-slate-500">无挂载</div>
                ) : (
                  <div className="mt-1 overflow-hidden rounded-lg border border-white/[0.06]">
                    <table className="w-full text-left text-[11.5px]">
                      <thead className="bg-white/[0.03] text-slate-400">
                        <tr>
                          <th className="px-2.5 py-1.5 font-medium">类型</th>
                          <th className="px-2.5 py-1.5 font-medium">来源</th>
                          <th className="px-2.5 py-1.5 font-medium">容器路径</th>
                          <th className="px-2.5 py-1.5 font-medium">权限</th>
                        </tr>
                      </thead>
                      <tbody className="mono text-slate-200">
                        {info.mounts.map((m, i) => (
                          <tr key={i} className="border-t border-white/[0.05]">
                            <td className="px-2.5 py-1.5">{m.type || "-"}</td>
                            <td className="max-w-[220px] break-all px-2.5 py-1.5">{m.name ? `${m.name} (${m.source})` : m.source}</td>
                            <td className="px-2.5 py-1.5">{m.destination}</td>
                            <td className="px-2.5 py-1.5">{m.rw ? "读写" : "只读"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* 环境变量 */}
              <section className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-2" data-testid="docker-detail-env">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-sky-300">环境变量</span>
                  <span className="text-[10.5px] text-slate-500">敏感值已脱敏</span>
                </div>
                {envList.length === 0 ? (
                  <div className="py-1.5 text-xs text-slate-500">无环境变量</div>
                ) : (
                  <div className="mt-1 overflow-hidden rounded-lg border border-white/[0.06]">
                    <table className="w-full text-left text-[11.5px]">
                      <thead className="bg-white/[0.03] text-slate-400">
                        <tr>
                          <th className="px-2.5 py-1.5 font-medium">键</th>
                          <th className="px-2.5 py-1.5 font-medium">值</th>
                        </tr>
                      </thead>
                      <tbody className="mono text-slate-200">
                        {envList.map((line, i) => {
                          const idx = line.indexOf("=");
                          const k = idx >= 0 ? line.slice(0, idx) : line;
                          const v = idx >= 0 ? line.slice(idx + 1) : "";
                          const redacted = v === "***";
                          return (
                            <tr key={i} className="border-t border-white/[0.05]" data-testid={`docker-detail-env-row-${i}`}>
                              <td className="px-2.5 py-1.5 text-slate-300">{k}</td>
                              <td className={cn("break-all px-2.5 py-1.5", redacted ? "text-amber-300" : "text-slate-200")}>{v || "-"}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* 标签 */}
              <section className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-2" data-testid="docker-detail-labels">
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-sky-300">标签</div>
                {Object.keys(info.labels || {}).length === 0 ? (
                  <div className="py-1.5 text-xs text-slate-500">无标签</div>
                ) : (
                  <div className="flex flex-wrap gap-1.5 py-1">
                    {Object.entries(info.labels).map(([k, v]) => (
                      <span key={k} className="mono max-w-full truncate rounded-md border border-violet-400/25 bg-violet-400/10 px-2 py-0.5 text-[10.5px] text-violet-200" title={`${k}=${v}`}>
                        {k}={v}
                      </span>
                    ))}
                  </div>
                )}
              </section>

              {/* 原始 inspect JSON */}
              <section className="rounded-xl border border-white/[0.07] bg-white/[0.02]">
                <button
                  type="button"
                  className="flex w-full items-center gap-1.5 px-3.5 py-2.5 text-left text-xs font-medium text-slate-300 hover:text-slate-100"
                  onClick={() => setShowRaw((v) => !v)}
                  data-testid="docker-detail-raw-toggle"
                  aria-expanded={showRaw}
                >
                  <ChevronDown className={cn("size-3.5 transition-transform", showRaw && "rotate-180")} />
                  原始 inspect JSON（已脱敏）
                </button>
                {showRaw ? (
                  <pre
                    className="scrollbar-thin mono max-h-[260px] overflow-auto border-t border-white/[0.06] px-3.5 py-2.5 text-[10.5px] leading-relaxed text-slate-300"
                    data-testid="docker-detail-raw"
                  >
                    {rawJson}
                  </pre>
                ) : null}
              </section>
            </>
          ) : null}
        </DialogBody>
        <DialogFooter className="border-t border-white/[0.07] px-5 py-3.5 sm:px-6">
          <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} data-testid="btn-docker-detail-close">
            关闭
          </Button>
        </DialogFooter>
      </DialogPanel>
    </Dialog>
  );
}

/* ============================== 删除确认对话框 ============================== */

export interface RemoveDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId: string;
  container: ContainerInfo | null;
  onNotify: Notify;
  onRemoved: () => void;
}

export function RemoveContainerDialog({ open, onOpenChange, hostId, container, onNotify, onRemoved }: RemoveDialogProps) {
  const [force, setForce] = React.useState(false);
  const [removeVolumes, setRemoveVolumes] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [errorDetails, setErrorDetails] = React.useState("");
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  React.useEffect(() => {
    if (!open) return;
    setForce(false);
    setRemoveVolumes(false);
    setError(null);
    setErrorDetails("");
    setBusy(false);
  }, [open, container?.id]);

  const runningLike = container?.state === "running" || container?.state === "paused" || container?.state === "restarting";

  const handleConfirm = async () => {
    if (!container || busy) return;
    setBusy(true);
    setError(null);
    setErrorDetails("");
    try {
      await dockerApi<{ ok: boolean }>("/containers/remove", {
        method: "POST",
        body: JSON.stringify({ hostId, id: container.id, force, removeVolumes }),
      });
      if (!mountedRef.current) return;
      onNotify(`容器 ${container.name} 已删除`, "success");
      onOpenChange(false);
      onRemoved();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(errMsg(err));
      setErrorDetails(errDetails(err));
      onNotify(`删除容器失败：${errMsg(err)}`, "error");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !busy && onOpenChange(v)}>
      <DialogContent className="max-w-md" data-testid="docker-remove-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base text-rose-100">
            <span className="flex size-8 items-center justify-center rounded-lg bg-rose-500/15 text-rose-300 ring-1 ring-inset ring-rose-400/30">
              <Trash2 className="size-4" />
            </span>
            删除容器
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed text-slate-400">
            即将删除容器 <span className="mono font-medium text-slate-100">{container?.name}</span>（{container?.shortId}）。
            此操作<strong className="text-rose-200">不可撤销</strong>，容器内的可写层数据将永久丢失；命名卷不会自动删除（除非勾选移除匿名卷）。
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2.5">
          <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] px-3 py-2 text-xs text-slate-300">
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-500">镜像</span>
              <span className="mono truncate">{container?.image}</span>
            </div>
            <div className="mt-1 flex items-center justify-between gap-2">
              <span className="text-slate-500">当前状态</span>
              <Badge variant={stateTone(container?.state || "exited")}>{stateLabel(container?.state || "")}</Badge>
            </div>
          </div>
          {runningLike ? (
            <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-3 py-2.5 text-xs text-amber-100">
              <Switch checked={force} onCheckedChange={setForce} data-testid="docker-remove-force" aria-label="强制删除运行中的容器" />
              <span>
                <span className="block font-medium">强制删除（-f）</span>
                <span className="mt-0.5 block text-[11px] text-amber-200/75">容器正在运行，需要先停止；开启后将立即强制终止并删除该容器。</span>
              </span>
            </label>
          ) : null}
          <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-300">
            <Switch checked={removeVolumes} onCheckedChange={setRemoveVolumes} data-testid="docker-remove-volumes" aria-label="同时移除匿名卷" />
            同时移除关联的匿名卷（-v）
          </label>
          {error ? (
            <div className="rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" data-testid="docker-remove-error" role="alert">
              <div>{error}</div>
              {errorDetails ? <pre className="mono mt-1 max-h-[80px] overflow-auto whitespace-pre-wrap break-all text-[10px] text-rose-200/70">{errorDetails}</pre> : null}
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} disabled={busy} data-testid="btn-docker-remove-cancel">
            取消
          </Button>
          <Button
            type="button"
            variant="destructive"
            onClick={() => void handleConfirm()}
            disabled={busy || (runningLike && !force)}
            data-testid="btn-docker-remove-confirm"
            title={runningLike && !force ? "容器正在运行，请开启强制删除" : "确认删除容器"}
          >
            {busy ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
            {busy ? "正在删除…" : force ? "强制删除" : "确认删除"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
