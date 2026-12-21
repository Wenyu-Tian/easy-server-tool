"use client";

import * as React from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Database,
  Download,
  HardDrive,
  Images,
  Loader2,
  Lock,
  Network,
  Play,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn, copyToClipboard } from "@/lib/utils";
import {
  dockerApi,
  domSafe,
  errDetails,
  errMsg,
  formatBytes,
  formatRelative,
  formatTime,
  imageKey,
  type ContainerInfo,
  type ImageInfo,
  type NetworkInfo,
  type VolumeInfo,
} from "./types";
import { RunDialog } from "./ContainerDialogs";

type Notify = (msg: string, type?: "info" | "success" | "error") => void;

/* ============================== 镜像 Tab ============================== */

export interface ImagesTabProps {
  hostId: string;
  images: ImageInfo[];
  loading: boolean;
  error: string | null;
  containers: ContainerInfo[];
  networks: NetworkInfo[];
  onRefresh: () => void;
  onNotify: Notify;
  onChanged: () => void;
}

export function ImagesTab({ hostId, images, loading, error, containers, networks, onRefresh, onNotify, onChanged }: ImagesTabProps) {
  const [query, setQuery] = React.useState("");
  const [pullOpen, setPullOpen] = React.useState(false);
  const [pullRef, setPullRef] = React.useState("");
  const [pulling, setPulling] = React.useState(false);
  const [pullError, setPullError] = React.useState<string | null>(null);
  const [pullDetails, setPullDetails] = React.useState("");
  const [pullResult, setPullResult] = React.useState<string>("");
  const [removing, setRemoving] = React.useState<ImageInfo | null>(null);
  const [removeBusy, setRemoveBusy] = React.useState(false);
  const [removeError, setRemoveError] = React.useState<string | null>(null);
  const [removeDetails, setRemoveDetails] = React.useState("");
  const [removeForce, setRemoveForce] = React.useState(false);
  const [runImage, setRunImage] = React.useState<string | null>(null);
  const mountedRef = React.useRef(true);
  const pullSeqRef = React.useRef(0);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return images;
    return images.filter((img) =>
      [img.id, img.shortId, img.sizeHuman, ...(img.repoTags || []), ...(img.repoDigests || [])].join(" ").toLowerCase().includes(q),
    );
  }, [images, query]);

  const openPull = () => {
    setPullRef("");
    setPullError(null);
    setPullDetails("");
    setPullResult("");
    setPullOpen(true);
  };

  const handlePull = async () => {
    if (pulling) return;
    const ref = pullRef.trim();
    if (!ref) {
      setPullError("请输入镜像引用（例如 nginx:alpine 或 busybox:latest）");
      return;
    }
    setPullError(null);
    setPullDetails("");
    setPullResult("");
    setPulling(true);
    const seq = ++pullSeqRef.current;
    try {
      const res = await dockerApi<{ ok: boolean; output: string; ref?: string }>("/images/pull", {
        method: "POST",
        body: JSON.stringify({ hostId, ref }),
      });
      if (seq !== pullSeqRef.current || !mountedRef.current) return;
      const out = (res.output || "").trim();
      setPullResult(out.length > 4000 ? out.slice(-4000) : out);
      onNotify(`镜像 ${ref} 拉取成功`, "success");
      onChanged();
      setPullOpen(false);
    } catch (err) {
      if (seq !== pullSeqRef.current || !mountedRef.current) return;
      setPullError(errMsg(err));
      setPullDetails(errDetails(err));
      onNotify(`拉取镜像失败：${errMsg(err)}`, "error");
    } finally {
      if (seq === pullSeqRef.current && mountedRef.current) setPulling(false);
    }
  };

  const openRemove = (img: ImageInfo) => {
    setRemoving(img);
    setRemoveError(null);
    setRemoveDetails("");
    setRemoveForce(false);
  };

  const handleRemove = async () => {
    if (!removing || removeBusy) return;
    setRemoveBusy(true);
    setRemoveError(null);
    setRemoveDetails("");
    try {
      await dockerApi<{ ok: boolean }>("/images/remove", {
        method: "POST",
        body: JSON.stringify({ hostId, id: removing.id, force: removeForce }),
      });
      if (!mountedRef.current) return;
      onNotify(`镜像 ${removing.repoTags[0] || removing.shortId} 已删除`, "success");
      setRemoving(null);
      onChanged();
    } catch (err) {
      if (!mountedRef.current) return;
      setRemoveError(errMsg(err));
      setRemoveDetails(errDetails(err));
      onNotify(`删除镜像失败：${errMsg(err)}`, "error");
    } finally {
      if (mountedRef.current) setRemoveBusy(false);
    }
  };

  return (
    <div className="space-y-3" data-testid="docker-images-tab">
      <div className="glass-subtle flex flex-col gap-2.5 rounded-2xl p-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative min-w-[180px] flex-1 sm:max-w-[320px]">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-slate-500" />
          <Input
            data-testid="input-docker-image-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索镜像标签 / ID…"
            className="h-9 pl-8 text-xs"
            aria-label="搜索镜像"
            spellCheck={false}
          />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button type="button" size="sm" variant="secondary" className="h-9 whitespace-nowrap" data-testid="btn-docker-images-refresh" onClick={onRefresh} disabled={loading}>
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            <span className="hidden sm:inline">刷新</span>
          </Button>
          <Button type="button" size="sm" variant="default" className="h-9 whitespace-nowrap" data-testid="btn-docker-pull-image" onClick={openPull}>
            <Download className="size-3.5" />
            拉取镜像
          </Button>
        </div>
      </div>

      {error ? (
        <div className="glass-subtle flex flex-col items-center gap-2 rounded-2xl px-4 py-10 text-center" data-testid="docker-images-error">
          <AlertTriangle className="size-7 text-rose-300" />
          <div className="text-sm text-rose-100">获取镜像列表失败</div>
          <div className="max-w-md break-all text-xs text-rose-200/75">{error}</div>
          <Button type="button" size="sm" variant="secondary" onClick={onRefresh}>
            <RefreshCw className="size-3.5" />
            重试
          </Button>
        </div>
      ) : loading && images.length === 0 ? (
        <div className="glass-subtle flex min-h-[200px] items-center justify-center gap-2 rounded-2xl text-xs text-slate-400">
          <Loader2 className="size-4 animate-spin text-sky-300" />
          正在加载镜像列表…
        </div>
      ) : filtered.length === 0 ? (
        <div className="glass-subtle rounded-2xl" data-testid="docker-images-empty">
          <EmptyState
            compact
            icon={<Images className="size-6" />}
            title={images.length === 0 ? "暂无本地镜像" : "没有匹配的镜像"}
            description={images.length === 0 ? "点击「拉取镜像」从镜像仓库下载镜像，或在容器页运行容器时自动拉取。" : "尝试调整搜索关键字。"}
          />
        </div>
      ) : (
        <div className="space-y-2" data-testid="docker-image-list">
          {filtered.map((img) => {
            const key = imageKey(img);
            const tags = img.repoTags && img.repoTags.length > 0 ? img.repoTags : [];
            return (
              <div
                key={img.id}
                data-testid={`image-card-${key}`}
                data-image-id={img.id}
                className="glass-subtle rounded-2xl border border-white/[0.06] px-3.5 py-3 transition-colors hover:border-violet-400/25"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {tags.length === 0 ? (
                        <span className="mono inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.03] px-1.5 py-0.5 text-[11px] text-slate-400">
                          &lt;none&gt;:&lt;none&gt;
                        </span>
                      ) : (
                        tags.map((t) => (
                          <span
                            key={t}
                            className="mono inline-flex items-center gap-1 rounded-md border border-violet-400/25 bg-violet-400/10 px-1.5 py-0.5 text-[11px] font-medium text-violet-100"
                            data-testid={`image-tag-${key}`}
                          >
                            {t}
                          </span>
                        ))
                      )}
                      {img.containersUsing > 0 ? (
                        <Badge variant="warning" data-testid={`image-using-${key}`}>
                          <Lock className="size-2.5" />
                          被 {img.containersUsing} 个容器使用
                        </Badge>
                      ) : null}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-400">
                      <span className="mono inline-flex items-center gap-1" title={img.id}>
                        <Copy className="size-3 cursor-pointer text-slate-600 hover:text-slate-300" onClick={() => void copyToClipboard(img.id).then((ok) => ok && onNotify("镜像 ID 已复制", "info"))} />
                        {img.shortId}
                      </span>
                      <span className="mono text-sky-200" data-testid={`image-size-${key}`}>
                        {img.sizeHuman || formatBytes(img.size)}
                      </span>
                      <span title={img.createdAt}>创建于 {formatRelative(img.createdAt)}</span>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      className="h-8"
                      data-testid={`btn-image-run-${key}`}
                      disabled={tags.length === 0}
                      onClick={() => setRunImage(tags[0] || "")}
                      title={tags.length === 0 ? "该镜像没有标签，无法直接运行" : `运行 ${tags[0]} 容器`}
                    >
                      <Play className="size-3.5" />
                      <span className="hidden sm:inline">运行</span>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-8 px-2 text-rose-300 hover:bg-rose-500/15 hover:text-rose-200"
                      data-testid={`btn-image-remove-${key}`}
                      onClick={() => openRemove(img)}
                      title="删除镜像"
                      aria-label="删除镜像"
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 拉取镜像对话框 */}
      <Dialog open={pullOpen} onOpenChange={(v) => !pulling && setPullOpen(v)}>
        <DialogContent className="max-w-lg" data-testid="docker-pull-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <span className="flex size-8 items-center justify-center rounded-lg bg-violet-400/15 text-violet-200 ring-1 ring-inset ring-violet-400/30">
                <Download className="size-4" />
              </span>
              拉取镜像
            </DialogTitle>
            <DialogDescription className="text-xs text-slate-400">
              在目标主机执行 docker pull（最长等待 300 秒）；需要可访问镜像仓库网络，可使用带仓库地址的引用。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2.5">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300" htmlFor="input-docker-pull-ref">
                镜像引用 <span className="text-rose-300">*</span>
              </label>
              <Input
                id="input-docker-pull-ref"
                data-testid="input-docker-pull-ref"
                value={pullRef}
                onChange={(e) => setPullRef(e.target.value)}
                placeholder="例如 busybox:latest 或 nginx:alpine"
                className="mono"
                autoComplete="off"
                spellCheck={false}
                disabled={pulling}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !pulling) void handlePull();
                }}
              />
              <div className="mt-1 text-[10.5px] text-slate-500">仅支持字母、数字及 . _ - / : @，例如 registry.example.com:5000/team/app:v1</div>
            </div>
            {pullResult ? (
              <pre className="mono max-h-[120px] overflow-auto whitespace-pre-wrap break-all rounded-lg border border-emerald-400/20 bg-emerald-400/[0.06] p-2 text-[10.5px] text-emerald-200">{pullResult}</pre>
            ) : null}
            {pullError ? (
              <div className="rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" data-testid="docker-pull-error" role="alert">
                <div>{pullError}</div>
                {pullDetails ? <pre className="mono mt-1 max-h-[100px] overflow-auto whitespace-pre-wrap break-all text-[10px] text-rose-200/70">{pullDetails}</pre> : null}
              </div>
            ) : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setPullOpen(false)} disabled={pulling} data-testid="btn-docker-pull-cancel">
              取消
            </Button>
            <Button type="button" variant="default" onClick={() => void handlePull()} disabled={pulling} data-testid="btn-docker-pull-submit">
              {pulling ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
              {pulling ? "正在拉取（最长 300s）…" : "开始拉取"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除镜像确认 */}
      <Dialog open={Boolean(removing)} onOpenChange={(v) => !removeBusy && !v && setRemoving(null)}>
        <DialogContent className="max-w-md" data-testid="docker-image-remove-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base text-rose-100">
              <span className="flex size-8 items-center justify-center rounded-lg bg-rose-500/15 text-rose-300 ring-1 ring-inset ring-rose-400/30">
                <Trash2 className="size-4" />
              </span>
              删除镜像
            </DialogTitle>
            <DialogDescription className="text-xs leading-relaxed text-slate-400">
              即将删除镜像 <span className="mono font-medium text-slate-100">{removing?.repoTags?.[0] || removing?.shortId}</span>（{removing?.shortId}）。
              {removing?.containersUsing ? "该镜像当前正被容器使用，直接删除会被 Docker 拒绝；请先删除相关容器。" : "此操作不可撤销。"}
            </DialogDescription>
          </DialogHeader>
          <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-3 py-2.5 text-xs text-amber-100">
            <input
              type="checkbox"
              checked={removeForce}
              onChange={(e) => setRemoveForce(e.target.checked)}
              data-testid="docker-image-remove-force"
              className="mt-0.5 size-3.5 accent-amber-400"
            />
            <span>
              <span className="block font-medium">强制删除（-f）</span>
              <span className="mt-0.5 block text-[11px] text-amber-200/75">仅用于移除多余标签；对正在被运行的容器使用的镜像仍会被 Docker 拒绝。</span>
            </span>
          </label>
          {removeError ? (
            <div className="rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" data-testid="docker-image-remove-error" role="alert">
              <div>{removeError}</div>
              {removeDetails ? <pre className="mono mt-1 max-h-[90px] overflow-auto whitespace-pre-wrap break-all text-[10px] text-rose-200/70">{removeDetails}</pre> : null}
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setRemoving(null)} disabled={removeBusy} data-testid="btn-docker-image-remove-cancel">
              取消
            </Button>
            <Button type="button" variant="destructive" onClick={() => void handleRemove()} disabled={removeBusy} data-testid="btn-docker-image-remove-confirm">
              {removeBusy ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
              {removeBusy ? "正在删除…" : removeForce ? "强制删除镜像" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <RunDialog
        open={runImage !== null}
        onOpenChange={(v) => !v && setRunImage(null)}
        hostId={hostId}
        images={images}
        networks={networks}
        initialImage={runImage || ""}
        onNotify={onNotify}
        onCreated={() => onChanged()}
      />
    </div>
  );
}

/* ============================== 网络 Tab ============================== */

export interface NetworksTabProps {
  hostId: string;
  networks: NetworkInfo[];
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onNotify: Notify;
  onChanged: () => void;
}

export function NetworksTab({ hostId, networks, loading, error, onRefresh, onNotify, onChanged }: NetworksTabProps) {
  const [createOpen, setCreateOpen] = React.useState(false);
  const [name, setName] = React.useState("");
  const [driver, setDriver] = React.useState("bridge");
  const [subnet, setSubnet] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [createError, setCreateError] = React.useState<string | null>(null);
  const [createDetails, setCreateDetails] = React.useState("");
  const [removing, setRemoving] = React.useState<NetworkInfo | null>(null);
  const [removeBusy, setRemoveBusy] = React.useState(false);
  const [removeError, setRemoveError] = React.useState<string | null>(null);
  const [removeDetails, setRemoveDetails] = React.useState("");
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const customCount = networks.filter((n) => !n.builtin).length;

  const openCreate = () => {
    setName("");
    setDriver("bridge");
    setSubnet("");
    setCreateError(null);
    setCreateDetails("");
    setCreateOpen(true);
  };

  const handleCreate = async () => {
    if (busy) return;
    const n = name.trim();
    if (!n) {
      setCreateError("请输入网络名称");
      return;
    }
    setCreateError(null);
    setCreateDetails("");
    setBusy(true);
    try {
      await dockerApi<{ ok: boolean }>("/networks/create", {
        method: "POST",
        body: JSON.stringify({ hostId, name: n, driver, subnet: subnet.trim() || undefined }),
      });
      if (!mountedRef.current) return;
      onNotify(`网络 ${n} 已创建`, "success");
      setCreateOpen(false);
      onChanged();
    } catch (err) {
      if (!mountedRef.current) return;
      setCreateError(errMsg(err));
      setCreateDetails(errDetails(err));
      onNotify(`创建网络失败：${errMsg(err)}`, "error");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const openRemove = (net: NetworkInfo) => {
    setRemoving(net);
    setRemoveError(null);
    setRemoveDetails("");
  };

  const handleRemove = async () => {
    if (!removing || removeBusy) return;
    setRemoveBusy(true);
    setRemoveError(null);
    setRemoveDetails("");
    try {
      await dockerApi<{ ok: boolean }>("/networks/remove", {
        method: "POST",
        body: JSON.stringify({ hostId, id: removing.id, name: removing.name }),
      });
      if (!mountedRef.current) return;
      onNotify(`网络 ${removing.name} 已删除`, "success");
      setRemoving(null);
      onChanged();
    } catch (err) {
      if (!mountedRef.current) return;
      setRemoveError(errMsg(err));
      setRemoveDetails(errDetails(err));
      onNotify(`删除网络失败：${errMsg(err)}`, "error");
    } finally {
      if (mountedRef.current) setRemoveBusy(false);
    }
  };

  return (
    <div className="space-y-3" data-testid="docker-networks-tab">
      <div className="glass-subtle flex flex-wrap items-center justify-between gap-2 rounded-2xl p-2.5">
        <div className="flex items-center gap-2 text-xs text-slate-400">
          <Network className="size-4 text-sky-300" />
          共 <span className="mono text-slate-200">{networks.length}</span> 个网络 · 自定义 <span className="mono text-sky-200">{customCount}</span> 个 · 内置（bridge/host/none）不可删除
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button type="button" size="sm" variant="secondary" className="h-9 whitespace-nowrap" data-testid="btn-docker-networks-refresh" onClick={onRefresh} disabled={loading}>
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            <span className="hidden sm:inline">刷新</span>
          </Button>
          <Button type="button" size="sm" variant="default" className="h-9 whitespace-nowrap" data-testid="btn-docker-create-network" onClick={openCreate}>
            <Plus className="size-3.5" />
            新建网络
          </Button>
        </div>
      </div>

      {error ? (
        <div className="glass-subtle flex flex-col items-center gap-2 rounded-2xl px-4 py-10 text-center" data-testid="docker-networks-error">
          <AlertTriangle className="size-7 text-rose-300" />
          <div className="text-sm text-rose-100">获取网络列表失败</div>
          <div className="max-w-md break-all text-xs text-rose-200/75">{error}</div>
        </div>
      ) : loading && networks.length === 0 ? (
        <div className="glass-subtle flex min-h-[180px] items-center justify-center gap-2 rounded-2xl text-xs text-slate-400">
          <Loader2 className="size-4 animate-spin text-sky-300" />
          正在加载网络列表…
        </div>
      ) : networks.length === 0 ? (
        <div className="glass-subtle rounded-2xl">
          <EmptyState compact icon={<Network className="size-6" />} title="暂无网络" description="点击「新建网络」创建一个自定义 bridge 网络。" />
        </div>
      ) : (
        <div className="grid gap-2.5 md:grid-cols-2" data-testid="docker-network-list">
          {networks.map((n) => {
            const key = domSafe(n.id || n.name);
            return (
              <div
                key={n.id || n.name}
                data-testid={`network-card-${domSafe(n.name)}`}
                data-builtin={n.builtin ? "true" : "false"}
                className={cn(
                  "glass-subtle rounded-2xl border px-3.5 py-3 transition-colors",
                  n.builtin ? "border-white/[0.06]" : "border-sky-400/15 hover:border-sky-400/30",
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="mono truncate text-[13px] font-semibold text-slate-50">{n.name}</span>
                      <Badge variant={n.builtin ? "secondary" : "info"} className="mono">
                        {n.driver || "bridge"}
                      </Badge>
                      <Badge variant="outline" className="mono">
                        {n.scope || "local"}
                      </Badge>
                      {n.builtin ? (
                        <Badge variant="violet" data-testid={`network-builtin-${domSafe(n.name)}`}>
                          <Lock className="size-2.5" />
                          内置
                        </Badge>
                      ) : null}
                    </div>
                    <div className="mono mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[10.5px] text-slate-400">
                      <span title={n.id}>{n.shortId || key}</span>
                      {n.subnet ? <span className="text-cyan-200">子网 {n.subnet}</span> : null}
                      {n.gateway ? <span>网关 {n.gateway}</span> : null}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[11px] text-slate-400">
                      <span className="text-slate-500">容器</span>
                      <span className="mono text-slate-200" data-testid={`network-containers-${domSafe(n.name)}`}>
                        {n.containers}
                      </span>
                      {(n.containerNames || []).slice(0, 4).map((cn) => (
                        <span key={cn} className="mono rounded-md bg-white/[0.04] px-1.5 py-0.5 text-[10px] text-slate-300">
                          {cn}
                        </span>
                      ))}
                      {(n.containerNames || []).length > 4 ? (
                        <span className="text-[10px] text-slate-500">+{(n.containerNames || []).length - 4}</span>
                      ) : null}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-8 shrink-0 px-2 text-rose-300 hover:bg-rose-500/15 hover:text-rose-200"
                    data-testid={`btn-network-remove-${domSafe(n.name)}`}
                    disabled={n.builtin}
                    title={n.builtin ? "内置网络不可删除" : "删除网络"}
                    aria-label={n.builtin ? "内置网络不可删除" : "删除网络"}
                    onClick={() => openRemove(n)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 新建网络对话框 */}
      <Dialog open={createOpen} onOpenChange={(v) => !busy && setCreateOpen(v)}>
        <DialogContent className="max-w-md" data-testid="docker-network-create-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <span className="flex size-8 items-center justify-center rounded-lg bg-sky-400/15 text-sky-300 ring-1 ring-inset ring-sky-400/30">
                <Network className="size-4" />
              </span>
              新建网络
            </DialogTitle>
            <DialogDescription className="text-xs text-slate-400">docker network create；名称仅支持字母、数字及 . _ -，须以字母或数字开头。</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300" htmlFor="input-docker-network-name">
                网络名称 <span className="text-rose-300">*</span>
              </label>
              <Input
                id="input-docker-network-name"
                data-testid="input-docker-network-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如 nebula-dtest-net"
                className="mono"
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-300" htmlFor="select-docker-network-driver">
                  驱动
                </label>
                <select
                  id="select-docker-network-driver"
                  data-testid="select-docker-network-driver"
                  value={driver}
                  onChange={(e) => setDriver(e.target.value)}
                  disabled={busy}
                  className="flex h-9 w-full rounded-lg border border-[rgba(148,178,255,0.16)] bg-[rgba(7,12,26,0.7)] px-3 py-1.5 text-sm text-slate-100 focus:border-sky-400/65 focus:outline-none"
                >
                  <option value="bridge">bridge</option>
                  <option value="overlay">overlay</option>
                  <option value="macvlan">macvlan</option>
                  <option value="ipvlan">ipvlan</option>
                  <option value="none">none</option>
                </select>
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-300" htmlFor="input-docker-network-subnet">
                  子网 <span className="text-slate-500">（可选）</span>
                </label>
                <Input
                  id="input-docker-network-subnet"
                  data-testid="input-docker-network-subnet"
                  value={subnet}
                  onChange={(e) => setSubnet(e.target.value)}
                  placeholder="172.28.0.0/16"
                  className="mono"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                />
              </div>
            </div>
            {createError ? (
              <div className="rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" data-testid="docker-network-create-error" role="alert">
                <div>{createError}</div>
                {createDetails ? <pre className="mono mt-1 max-h-[80px] overflow-auto whitespace-pre-wrap break-all text-[10px] text-rose-200/70">{createDetails}</pre> : null}
              </div>
            ) : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)} disabled={busy} data-testid="btn-docker-network-create-cancel">
              取消
            </Button>
            <Button type="button" variant="default" onClick={() => void handleCreate()} disabled={busy} data-testid="btn-docker-network-create-submit">
              {busy ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
              {busy ? "正在创建…" : "创建网络"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除网络确认 */}
      <Dialog open={Boolean(removing)} onOpenChange={(v) => !removeBusy && !v && setRemoving(null)}>
        <DialogContent className="max-w-md" data-testid="docker-network-remove-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base text-rose-100">
              <span className="flex size-8 items-center justify-center rounded-lg bg-rose-500/15 text-rose-300 ring-1 ring-inset ring-rose-400/30">
                <Trash2 className="size-4" />
              </span>
              删除网络
            </DialogTitle>
            <DialogDescription className="text-xs leading-relaxed text-slate-400">
              即将删除网络 <span className="mono font-medium text-slate-100">{removing?.name}</span>。若仍有容器连接到该网络，Docker 会拒绝删除；请先断开或移除关联容器。
            </DialogDescription>
          </DialogHeader>
          {removeError ? (
            <div className="rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" data-testid="docker-network-remove-error" role="alert">
              <div>{removeError}</div>
              {removeDetails ? <pre className="mono mt-1 max-h-[80px] overflow-auto whitespace-pre-wrap break-all text-[10px] text-rose-200/70">{removeDetails}</pre> : null}
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setRemoving(null)} disabled={removeBusy} data-testid="btn-docker-network-remove-cancel">
              取消
            </Button>
            <Button type="button" variant="destructive" onClick={() => void handleRemove()} disabled={removeBusy} data-testid="btn-docker-network-remove-confirm">
              {removeBusy ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
              {removeBusy ? "正在删除…" : "确认删除网络"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* ============================== 卷 Tab ============================== */

export interface VolumesTabProps {
  hostId: string;
  volumes: VolumeInfo[];
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onNotify: Notify;
  onChanged: () => void;
}

export function VolumesTab({ hostId, volumes, loading, error, onRefresh, onNotify, onChanged }: VolumesTabProps) {
  const [createOpen, setCreateOpen] = React.useState(false);
  const [name, setName] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [createError, setCreateError] = React.useState<string | null>(null);
  const [createDetails, setCreateDetails] = React.useState("");
  const [removing, setRemoving] = React.useState<VolumeInfo | null>(null);
  const [removeBusy, setRemoveBusy] = React.useState(false);
  const [removeError, setRemoveError] = React.useState<string | null>(null);
  const [removeDetails, setRemoveDetails] = React.useState("");
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const openCreate = () => {
    setName("");
    setCreateError(null);
    setCreateDetails("");
    setCreateOpen(true);
  };

  const handleCreate = async () => {
    if (busy) return;
    const n = name.trim();
    if (!n) {
      setCreateError("请输入卷名称");
      return;
    }
    setCreateError(null);
    setCreateDetails("");
    setBusy(true);
    try {
      await dockerApi<{ ok: boolean }>("/volumes/create", {
        method: "POST",
        body: JSON.stringify({ hostId, name: n }),
      });
      if (!mountedRef.current) return;
      onNotify(`卷 ${n} 已创建`, "success");
      setCreateOpen(false);
      onChanged();
    } catch (err) {
      if (!mountedRef.current) return;
      setCreateError(errMsg(err));
      setCreateDetails(errDetails(err));
      onNotify(`创建卷失败：${errMsg(err)}`, "error");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const openRemove = (v: VolumeInfo) => {
    setRemoving(v);
    setRemoveError(null);
    setRemoveDetails("");
  };

  const handleRemove = async () => {
    if (!removing || removeBusy) return;
    setRemoveBusy(true);
    setRemoveError(null);
    setRemoveDetails("");
    try {
      await dockerApi<{ ok: boolean }>("/volumes/remove", {
        method: "POST",
        body: JSON.stringify({ hostId, name: removing.name }),
      });
      if (!mountedRef.current) return;
      onNotify(`卷 ${removing.name} 已删除`, "success");
      setRemoving(null);
      onChanged();
    } catch (err) {
      if (!mountedRef.current) return;
      setRemoveError(errMsg(err));
      setRemoveDetails(errDetails(err));
      onNotify(`删除卷失败：${errMsg(err)}`, "error");
    } finally {
      if (mountedRef.current) setRemoveBusy(false);
    }
  };

  return (
    <div className="space-y-3" data-testid="docker-volumes-tab">
      <div className="glass-subtle flex flex-wrap items-center justify-between gap-2 rounded-2xl p-2.5">
        <div className="flex items-center gap-2 text-xs text-slate-400">
          <Database className="size-4 text-amber-300" />
          共 <span className="mono text-slate-200">{volumes.length}</span> 个数据卷 · 使用中的卷无法删除
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button type="button" size="sm" variant="secondary" className="h-9 whitespace-nowrap" data-testid="btn-docker-volumes-refresh" onClick={onRefresh} disabled={loading}>
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            <span className="hidden sm:inline">刷新</span>
          </Button>
          <Button type="button" size="sm" variant="default" className="h-9 whitespace-nowrap" data-testid="btn-docker-create-volume" onClick={openCreate}>
            <Plus className="size-3.5" />
            新建卷
          </Button>
        </div>
      </div>

      {error ? (
        <div className="glass-subtle flex flex-col items-center gap-2 rounded-2xl px-4 py-10 text-center" data-testid="docker-volumes-error">
          <AlertTriangle className="size-7 text-rose-300" />
          <div className="text-sm text-rose-100">获取卷列表失败</div>
          <div className="max-w-md break-all text-xs text-rose-200/75">{error}</div>
        </div>
      ) : loading && volumes.length === 0 ? (
        <div className="glass-subtle flex min-h-[180px] items-center justify-center gap-2 rounded-2xl text-xs text-slate-400">
          <Loader2 className="size-4 animate-spin text-sky-300" />
          正在加载卷列表…
        </div>
      ) : volumes.length === 0 ? (
        <div className="glass-subtle rounded-2xl">
          <EmptyState compact icon={<Database className="size-6" />} title="暂无数据卷" description="点击「新建卷」创建一个命名卷，或在运行容器时挂载。" />
        </div>
      ) : (
        <div className="space-y-2" data-testid="docker-volume-list">
          {volumes.map((v) => (
            <div
              key={v.name}
              data-testid={`volume-card-${domSafe(v.name)}`}
              data-volume-name={v.name}
              className="glass-subtle rounded-2xl border border-white/[0.06] px-3.5 py-3 transition-colors hover:border-amber-400/25"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <HardDrive className="size-3.5 text-amber-300" />
                    <span className="mono truncate text-[13px] font-semibold text-slate-50">{v.name}</span>
                    <Badge variant="secondary" className="mono">
                      {v.driver || "local"}
                    </Badge>
                    {v.scope ? (
                      <Badge variant="outline" className="mono">
                        {v.scope}
                      </Badge>
                    ) : null}
                    {v.containersUsing > 0 ? (
                      <Badge variant="warning" data-testid={`volume-using-${domSafe(v.name)}`}>
                        <Lock className="size-2.5" />
                        被 {v.containersUsing} 个容器使用
                      </Badge>
                    ) : (
                      <Badge variant="secondary">未使用</Badge>
                    )}
                  </div>
                  <div className="mono mt-1.5 break-all text-[10.5px] text-slate-400" title={v.mountpoint}>
                    挂载点：{v.mountpoint || "-"}
                  </div>
                  {v.createdAt ? <div className="mt-1 text-[10.5px] text-slate-500">创建于 {formatTime(v.createdAt)}（{formatRelative(v.createdAt)}）</div> : null}
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-8 shrink-0 px-2 text-rose-300 hover:bg-rose-500/15 hover:text-rose-200"
                  data-testid={`btn-volume-remove-${domSafe(v.name)}`}
                  title="删除卷"
                  aria-label="删除卷"
                  onClick={() => openRemove(v)}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 新建卷对话框 */}
      <Dialog open={createOpen} onOpenChange={(v) => !busy && setCreateOpen(v)}>
        <DialogContent className="max-w-md" data-testid="docker-volume-create-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <span className="flex size-8 items-center justify-center rounded-lg bg-amber-400/15 text-amber-200 ring-1 ring-inset ring-amber-400/30">
                <Database className="size-4" />
              </span>
              新建卷
            </DialogTitle>
            <DialogDescription className="text-xs text-slate-400">docker volume create；名称仅支持字母、数字及 . _ -，须以字母或数字开头（最长 63 字符）。</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300" htmlFor="input-docker-volume-name">
                卷名称 <span className="text-rose-300">*</span>
              </label>
              <Input
                id="input-docker-volume-name"
                data-testid="input-docker-volume-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如 nebula-dtest-vol"
                className="mono"
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !busy) void handleCreate();
                }}
              />
            </div>
            {createError ? (
              <div className="rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" data-testid="docker-volume-create-error" role="alert">
                <div>{createError}</div>
                {createDetails ? <pre className="mono mt-1 max-h-[80px] overflow-auto whitespace-pre-wrap break-all text-[10px] text-rose-200/70">{createDetails}</pre> : null}
              </div>
            ) : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setCreateOpen(false)} disabled={busy} data-testid="btn-docker-volume-create-cancel">
              取消
            </Button>
            <Button type="button" variant="default" onClick={() => void handleCreate()} disabled={busy} data-testid="btn-docker-volume-create-submit">
              {busy ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
              {busy ? "正在创建…" : "创建卷"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除卷确认 */}
      <Dialog open={Boolean(removing)} onOpenChange={(v) => !removeBusy && !v && setRemoving(null)}>
        <DialogContent className="max-w-md" data-testid="docker-volume-remove-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base text-rose-100">
              <span className="flex size-8 items-center justify-center rounded-lg bg-rose-500/15 text-rose-300 ring-1 ring-inset ring-rose-400/30">
                <Trash2 className="size-4" />
              </span>
              删除卷
            </DialogTitle>
            <DialogDescription className="text-xs leading-relaxed text-slate-400">
              即将删除数据卷 <span className="mono font-medium text-slate-100">{removing?.name}</span>。
              此操作<strong className="text-rose-200">不可撤销</strong>，卷内所有数据将永久丢失；若卷正在被容器使用，Docker 会拒绝删除。
            </DialogDescription>
          </DialogHeader>
          {removeError ? (
            <div className="rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-200" data-testid="docker-volume-remove-error" role="alert">
              <div>{removeError}</div>
              {removeDetails ? <pre className="mono mt-1 max-h-[80px] overflow-auto whitespace-pre-wrap break-all text-[10px] text-rose-200/70">{removeDetails}</pre> : null}
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setRemoving(null)} disabled={removeBusy} data-testid="btn-docker-volume-remove-cancel">
              取消
            </Button>
            <Button type="button" variant="destructive" onClick={() => void handleRemove()} disabled={removeBusy} data-testid="btn-docker-volume-remove-confirm">
              {removeBusy ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
              {removeBusy ? "正在删除…" : "确认删除卷"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
