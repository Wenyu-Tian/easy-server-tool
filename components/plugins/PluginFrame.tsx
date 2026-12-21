"use client";

import * as React from "react";
import { AlertTriangle, Loader2, RefreshCw, Puzzle } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { emitNavigate, type NebulaView } from "@/lib/nebula-events";

export interface PluginFrameProps {
  pluginId: string;
  /** 入口 HTML 相对路径（如 ui/index.html）；缺省时使用 { pluginId }/assets/ 根路径。 */
  entry?: string;
  title?: string;
  className?: string;
  /** 可选：宿主设置的当前主题标识（nebula:theme 消息载荷）。 */
  theme?: "dark" | "light";
  /** 由父级传递的初始 settings（nebula:init 载荷的一部分）。 */
  settings?: Record<string, unknown>;
  onNavigate?: (view: string) => void;
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
}

function buildAssetUrl(pluginId: string, entry?: string): string {
  const base = `/api/plugins/${encodeURIComponent(pluginId)}/assets/`;
  if (!entry) return base;
  const cleaned = entry.replace(/^\/+/, "").replace(/^\.\//, "");
  return base + cleaned.split("/").map(encodeURIComponent).join("/");
}

const KNOWN_VIEWS = new Set(["dashboard", "terminal", "files", "software", "storage", "forwards", "batch", "snippets", "audit", "plugins"]);

/**
 * 沙箱化插件面板宿主：用 <iframe sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads">
 * 加载插件静态页面（由 /api/plugins/{id}/assets/* 提供），并实现 postMessage 桥：
 *
 *   宿主 → iframe：nebula:init { pluginId, theme, settings, hostWindow: false }、nebula:theme { theme }
 *   iframe → 宿主：nebula:resize { height }、nebula:notify { message, notifyType|type }、
 *                  nebula:copy { text }、nebula:navigate { view }
 *
 * 父级可通过 ref 调用 reload()。
 */
export interface PluginFrameHandle {
  reload: () => void;
}

export const PluginFrame = React.forwardRef<PluginFrameHandle, PluginFrameProps>(function PluginFrame(
  { pluginId, entry, title, className, theme = "dark", settings, onNavigate, onNotify },
  ref,
) {
  const src = React.useMemo(() => buildAssetUrl(pluginId, entry), [pluginId, entry]);
  const iframeRef = React.useRef<HTMLIFrameElement | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [retryTick, setRetryTick] = React.useState(0);
  const [height, setHeight] = React.useState<number | null>(null);
  const [ready, setReady] = React.useState(false);

  const postInit = React.useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage(
        {
          type: "nebula:init",
          pluginId,
          theme,
          settings: settings || {},
          hostWindow: false,
        },
        "*",
      );
    } catch {
      /* ignore */
    }
  }, [pluginId, theme, settings]);

  // 预检：确认插件已启用且资源可访问（给出中文错误，而不是空白 iframe）。
  React.useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setReady(false);
    (async () => {
      try {
        const res = await fetch(src, { method: "GET", cache: "no-store" });
        if (!alive) return;
        if (!res.ok) {
          let msg = `加载插件面板失败（HTTP ${res.status}）`;
          try {
            const data = (await res.json()) as { error?: string };
            if (data && typeof data.error === "string") msg = data.error;
          } catch {
            /* non-json */
          }
          setError(msg);
          setLoading(false);
          return;
        }
        setReady(true);
      } catch (err) {
        if (!alive) return;
        setError(errorMessage(err));
        setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [src, retryTick]);

  // 主题变化时通知 iframe
  React.useEffect(() => {
    if (loading || error || !ready) return;
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage({ type: "nebula:theme", theme }, "*");
    } catch {
      /* ignore */
    }
  }, [theme, loading, error, ready]);

  // postMessage 桥（iframe → 宿主）
  React.useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const frameWin = iframeRef.current?.contentWindow;
      if (!frameWin || ev.source !== frameWin) return;
      const data = ev.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object" || typeof data.type !== "string") return;
      switch (data.type) {
        case "nebula:resize": {
          const h = Number(data.height);
          if (Number.isFinite(h) && h > 0) {
            setHeight(Math.max(120, Math.min(20000, Math.round(h))));
          }
          break;
        }
        case "nebula:notify": {
          const msg = typeof data.message === "string" ? data.message : "插件通知";
          const rawType = data.notifyType ?? data.notify;
          const type: "info" | "success" | "error" = rawType === "error" ? "error" : rawType === "success" ? "success" : "info";
          if (onNotify) onNotify(msg, type);
          else if (type === "error") toast.error(msg);
          else if (type === "success") toast.success(msg);
          else toast.info(msg);
          break;
        }
        case "nebula:copy": {
          const text = typeof data.text === "string" ? data.text : "";
          if (!text) break;
          const done = () => {
            if (onNotify) onNotify("已复制到剪贴板", "success");
            else toast.success("已复制到剪贴板");
          };
          if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
          } else {
            fallbackCopy(text, done);
          }
          break;
        }
        case "nebula:navigate": {
          const view = typeof data.view === "string" ? data.view : "";
          if (!view) break;
          if (onNavigate) onNavigate(view);
          else if (KNOWN_VIEWS.has(view)) emitNavigate(view as NebulaView);
          break;
        }
        case "nebula:ready": {
          // 插件主动握手：重新发送 init
          postInit();
          break;
        }
        default:
          break;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [onNavigate, onNotify, postInit]);

  React.useImperativeHandle(
    ref,
    () => ({
      reload: () => {
        setError(null);
        setLoading(true);
        setRetryTick((n) => n + 1);
      },
    }),
    [],
  );

  const onLoad = () => {
    setLoading(false);
    postInit();
  };

  if (error) {
    return (
      <div
        className={cn("glass-panel flex h-full min-h-[320px] items-center justify-center rounded-2xl", className)}
        data-testid={`plugin-frame-error-${pluginId}`}
      >
        <div className="flex max-w-md flex-col items-center gap-3 px-6 text-center">
          <span className="flex size-12 items-center justify-center rounded-2xl border border-rose-400/30 bg-rose-500/10 text-rose-300">
            <AlertTriangle className="size-6" />
          </span>
          <div className="space-y-1">
            <div className="text-sm font-semibold text-slate-100">插件面板暂不可用</div>
            <div className="text-xs leading-relaxed text-slate-400">{error}</div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setRetryTick((n) => n + 1)}
            data-testid={`btn-plugin-frame-retry-${pluginId}`}
          >
            <RefreshCw className="size-3.5" />
            重新加载
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "relative flex h-full min-h-[320px] flex-col overflow-hidden rounded-2xl border border-[rgba(148,178,255,0.16)] bg-[#050914] shadow-[0_24px_60px_-30px_rgba(0,0,0,0.85)]",
        className,
      )}
      data-testid={`plugin-frame-${pluginId}`}
    >
      {loading && (
        <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-[#050914]/85 text-slate-400 backdrop-blur-sm">
          <Loader2 className="size-6 animate-spin text-cyan-300" />
          <span className="text-sm">正在加载插件面板{title ? `「${title}」` : ""}…</span>
        </div>
      )}
      {ready && (
        <iframe
          key={`${src}#${retryTick}`}
          ref={iframeRef}
          src={src}
          title={title || pluginId}
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
          referrerPolicy="no-referrer"
          onLoad={onLoad}
          onError={() => {
            setLoading(false);
            setError("iframe 加载失败：插件资源不可访问");
          }}
          data-testid={`plugin-iframe-${pluginId}`}
          className="w-full flex-1 border-0 bg-transparent"
          style={height ? { height: `${height}px`, flex: "0 0 auto" } : undefined}
        />
      )}
      {height && (
        <div className="pointer-events-none flex items-center justify-center gap-1.5 border-t border-[rgba(148,178,255,0.08)] bg-[#070c1a]/60 py-1 text-[10px] text-slate-500">
          <Puzzle className="size-3" />
          <span>插件面板 · {pluginId} · 自适应高度 {height}px</span>
        </div>
      )}
    </div>
  );
});

function fallbackCopy(text: string, done: () => void) {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
    done();
  } catch {
    toast.error("复制失败，请手动复制");
  }
}

/** 便捷辅助：检查插件面板资源是否可访问（用于「打开面板」前提示）。 */
export async function probePluginAsset(pluginId: string, entry?: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(buildAssetUrl(pluginId, entry), { method: "GET", cache: "no-store" });
    if (res.ok) return { ok: true };
    let msg = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data?.error) msg = data.error;
    } catch {
      /* ignore */
    }
    return { ok: false, error: msg };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

export { buildAssetUrl };
export default PluginFrame;
