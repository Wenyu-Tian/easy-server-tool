/** 软件中心前端：NDJSON 流解析辅助 */
import type { InstallStreamEvent } from "@/lib/panels/installer-catalog";

export interface LogLine {
  id: number;
  kind: "system" | "stdout" | "stderr" | "success" | "error" | "phase" | "cmd";
  text: string;
  ts: number;
}

export interface InstallRunResult {
  ok: boolean;
  version?: string;
  versionRequested?: string;
  error?: string;
  cancelled?: boolean;
  durationMs: number;
}

export async function runInstallStream(
  hostId: string,
  toolId: string,
  handlers: {
    onEvent: (ev: InstallStreamEvent) => void;
    signal: AbortSignal;
    /** 可选目标版本；空/"latest"/"lts/*" 表示默认行为 */
    version?: string;
  },
): Promise<InstallRunResult> {
  const startedAt = Date.now();
  let response: Response;
  try {
    response = await fetch("/api/install/run", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
      body: JSON.stringify(handlers.version ? { hostId, toolId, version: handlers.version } : { hostId, toolId }),
      signal: handlers.signal,
    });
  } catch (err) {
    if (handlers.signal.aborted) return { ok: false, cancelled: true, error: "已取消安装", durationMs: Date.now() - startedAt };
    return { ok: false, error: err instanceof Error ? err.message : "无法连接控制台服务", durationMs: Date.now() - startedAt };
  }
  if (!response.ok || !response.body) {
    let message = `请求失败（HTTP ${response.status}）`;
    try {
      const data = await response.json();
      if (data && typeof data.error === "string") message = data.error;
    } catch {
      /* ignore */
    }
    return { ok: false, error: message, durationMs: Date.now() - startedAt };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let final: InstallRunResult | null = null;

  const handleLine = (raw: string) => {
    const line = raw.trim();
    if (!line) return;
    let ev: InstallStreamEvent;
    try {
      ev = JSON.parse(line) as InstallStreamEvent;
    } catch {
      return;
    }
    handlers.onEvent(ev);
    if (ev.type === "done") {
      final = {
        ok: ev.ok,
        version: ev.version,
        versionRequested: ev.versionRequested,
        error: ev.error,
        cancelled: ev.cancelled,
        durationMs: ev.durationMs,
      };
    }
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        handleLine(line);
      }
    }
    if (buffer.trim()) handleLine(buffer);
  } catch (err) {
    if (handlers.signal.aborted) {
      return { ok: false, cancelled: true, error: "已取消安装", durationMs: Date.now() - startedAt };
    }
    return { ok: false, error: err instanceof Error ? err.message : "安装流中断", durationMs: Date.now() - startedAt };
  }

  if (final) return final;
  if (handlers.signal.aborted) return { ok: false, cancelled: true, error: "已取消安装", durationMs: Date.now() - startedAt };
  return { ok: false, error: "安装流意外结束，未收到完成事件", durationMs: Date.now() - startedAt };
}
