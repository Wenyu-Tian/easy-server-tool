"use client";

/**
 * NEBULA Deploy 前端实时事件辅助：
 *  - Console 事件流（待确认到达、部署状态变化等）与单次部署步骤/日志流均走 SSE（EventSource）；
 *  - 后端未声明 SSE 能力或连接失败时，调用方使用轮询兜底（见 DeployPanel / AppsTab）；
 *  - 事件格式兼容：标准 SSE `event: <kind>\ndata: <json>\n\n`，以及 data 内带 `kind`/`type` 的 JSON。
 */

import * as React from "react";
import type { DeployEvent, DeployStepLogEvent } from "./types";

export type RealtimeMode = "idle" | "sse" | "polling";

export const DEPLOY_EVENT_NAME = "nebula:deploy:event";

/** 服务端可能使用的 SSE 命名事件列表（未命名事件走 onmessage）。 */
const SSE_EVENT_NAMES = [
  "step",
  "log",
  "line",
  "stdout",
  "stderr",
  "status",
  "progress",
  "done",
  "end",
  "error",
  "deploy",
  "deploy.updated",
  "deploy.succeeded",
  "deploy.failed",
  "rollback",
  "recover",
  "preheat",
  "confirmation",
  "confirmation.pending",
  "confirmation_pending",
  "confirmation.updated",
  "domain",
  "db",
  "heartbeat",
  "hello",
  "snapshot",
  "resync",
  "event",
  "update",
];

const KNOWN_KINDS = new Set(SSE_EVENT_NAMES);

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** 解析一条 SSE 消息为统一事件对象；无法解析时返回 null。 */
export function parseDeployEvent(raw: string, fallbackKind?: string, lastEventId?: string): DeployEvent | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // 非 JSON 文本行视为日志行。
    const text = raw.trim();
    if (!text) return null;
    return {
      kind: fallbackKind || "log",
      message: raw,
      line: raw,
      seq: lastEventId ? Number(lastEventId) || undefined : undefined,
    };
  }
  const obj = asRecord(parsed);
  if (!obj) return null;
  const nested = asRecord(obj.payload) || asRecord(obj.data) || null;
  const kind =
    str(obj.kind) ||
    str(obj.type) ||
    (fallbackKind && KNOWN_KINDS.has(fallbackKind) ? fallbackKind : "") ||
    fallbackKind ||
    "event";
  const flat: Record<string, unknown> = { ...(nested || {}), ...obj };
  const ev: DeployEvent = {
    id: typeof obj.id === "string" || typeof obj.id === "number" ? obj.id : lastEventId,
    seq: num(obj.seq) ?? num(obj.id) ?? (lastEventId ? Number(lastEventId) || undefined : undefined),
    ts: str(obj.ts) || str(obj.timestamp) || undefined,
    kind,
    type: str(obj.type),
    appId: str(flat.appId) || str(flat.app_id),
    deployId: str(flat.deployId) || str(flat.deploy_id) || str(flat.id && kind.startsWith("deploy") ? undefined : undefined),
    version: num(flat.version),
    status: str(flat.status),
    step: str(flat.step) || str(flat.stage) || str(flat.name),
    level: str(flat.level),
    message: str(flat.message) || str(flat.line) || str(flat.text) || str(flat.msg) || str(flat.log),
    line: str(flat.line) || str(flat.log),
    payload: (nested || obj) as Record<string, unknown>,
  };
  return ev;
}

/** 把事件转换为实时日志面板中的一行。非步骤/日志事件返回 null（由调用方决定是否转状态文案）。 */
export function eventToLogLine(ev: DeployEvent): DeployStepLogEvent | null {
  const kind = (ev.kind || "").toLowerCase();
  const ts = ev.ts || new Date().toISOString();
  const seq = ev.seq ?? Date.now();
  if (kind === "heartbeat" || kind === "ping") return null;
  const isStep = /step|stage|status|progress|done|end|start|finish|preheat|rollback|recover/.test(kind) || Boolean(ev.step && !ev.message);
  if (isStep) {
    const status = ev.status || "";
    const label = ev.step || ev.kind || "step";
    const detail = ev.message || "";
    const text = `[${label}]${status ? ` ${status}` : ""}${detail ? ` — ${detail}` : ""}`;
    return { seq, ts, kind: "step", step: ev.step, status: ev.status, level: ev.level || statusLevel(status), message: text };
  }
  const text = ev.message ?? ev.line ?? (ev.payload ? JSON.stringify(ev.payload) : "");
  return {
    seq,
    ts,
    kind: kind || "log",
    level: ev.level || (kind === "error" || kind === "stderr" ? "error" : "info"),
    message: text,
  };
}

function statusLevel(status?: string): string {
  const s = (status || "").toLowerCase();
  if (s === "failed" || s === "error") return "error";
  if (s === "succeeded" || s === "ok" || s === "done") return "success";
  if (s === "running" || s === "started") return "info";
  return "muted";
}

/** 事件是否与待确认相关。 */
export function isConfirmationEvent(ev: DeployEvent): boolean {
  const kind = `${ev.kind || ""} ${ev.type || ""}`.toLowerCase();
  return kind.includes("confirm");
}

/** 事件是否表示终态（部署/回滚/恢复完成或失败）。 */
export function isTerminalEvent(ev: DeployEvent): boolean {
  const kind = (ev.kind || "").toLowerCase();
  const status = (ev.status || "").toLowerCase();
  if (kind === "done" || kind === "end" || kind === "error") return true;
  if (kind.startsWith("deploy.") && (kind.endsWith("succeeded") || kind.endsWith("failed") || kind.endsWith("rolled_back"))) return true;
  return ["succeeded", "failed", "rolled_back", "done", "completed", "error"].includes(status);
}

/** 监听 window 上的 Deploy 事件（由 DeployPanel 的全局事件流或轮询兜底派发）。 */
export function dispatchDeployEvent(ev: DeployEvent): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  try {
    window.dispatchEvent(new CustomEvent(DEPLOY_EVENT_NAME, { detail: ev }));
  } catch {
    /* 忽略 */
  }
}

export function useDeployEvents(handler: (ev: DeployEvent) => void, enabled = true): void {
  const ref = React.useRef(handler);
  ref.current = handler;
  React.useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const listener = (e: Event) => {
      const detail = (e as CustomEvent<DeployEvent>).detail;
      if (detail && typeof detail === "object") ref.current(detail);
    };
    window.addEventListener(DEPLOY_EVENT_NAME, listener);
    return () => window.removeEventListener(DEPLOY_EVENT_NAME, listener);
  }, [enabled]);
}

export interface EventStreamOptions {
  enabled: boolean;
  onEvent: (ev: DeployEvent) => void;
  onModeChange?: (mode: RealtimeMode) => void;
}

/**
 * 订阅一个 SSE 端点。连接失败/服务端不支持时自动关闭并回调 onModeChange("polling")，
 * 由调用方用轮询兜底（不会无限重连制造噪音）。
 */
export function useDeployEventStream(url: string | null, opts: EventStreamOptions): void {
  const { enabled, onEvent, onModeChange } = opts;
  const onEventRef = React.useRef(onEvent);
  onEventRef.current = onEvent;
  const onModeRef = React.useRef(onModeChange);
  onModeRef.current = onModeChange;

  React.useEffect(() => {
    if (!enabled || !url) {
      onModeRef.current?.("polling");
      return;
    }
    if (typeof EventSource === "undefined") {
      onModeRef.current?.("polling");
      return;
    }
    let closed = false;
    let es: EventSource | null = null;
    try {
      es = new EventSource(url, { withCredentials: true });
    } catch {
      onModeRef.current?.("polling");
      return;
    }
    const handle = (fallbackKind?: string) => (e: MessageEvent) => {
      if (closed) return;
      const ev = parseDeployEvent(typeof e.data === "string" ? e.data : String(e.data ?? ""), fallbackKind, (e as MessageEvent & { lastEventId?: string }).lastEventId);
      if (ev) onEventRef.current(ev);
    };
    const onMessage = handle(undefined);
    const namedHandlers: [string, (e: Event) => void][] = [];
    es.onmessage = onMessage as (e: MessageEvent) => void;
    for (const name of SSE_EVENT_NAMES) {
      const h = handle(name) as (e: Event) => void;
      namedHandlers.push([name, h]);
      es.addEventListener(name, h);
    }
    es.onopen = () => {
      if (!closed) onModeRef.current?.("sse");
    };
    es.onerror = () => {
      if (closed) return;
      closed = true;
      try {
        es?.close();
      } catch {
        /* ignore */
      }
      onModeRef.current?.("polling");
    };
    return () => {
      closed = true;
      try {
        es?.close();
      } catch {
        /* ignore */
      }
      for (const [name, h] of namedHandlers) {
        try {
          es?.removeEventListener(name, h);
        } catch {
          /* ignore */
        }
      }
    };
  }, [enabled, url]);
}
