"use client";

/**
 * WENYU Bots 实时同步：EventSource(/events) + 心跳看门狗 + 轮询降级 + 409/503 处理 + notify 通知。
 *
 * 事件流（契约 §2.2）：SSE 帧格式 `id: <seq>\nevent: <kind>\ndata: <json Event>\n\n`，
 * 每 15s 发 `: ping` 注释；服务端事件 kind 列表见 WENYU_EVENT_KINDS。
 *
 * 状态机：
 *   connecting ──open──▶ live
 *   live ──(45s 无事件 / onerror 后 2s 探测成功)──▶ polling（5s 轮询；EventSource 自动重连，事件到达或 onopen → live）
 *   polling/live ──409──▶ disabled（关闭 EventSource、停止轮询）
 *   polling/live ──503──▶ restoring（每 3s 探测）
 *   探测失败（网络错误）──▶ offline（继续轮询/探测，成功后回 polling/live）
 */
import { toast } from "sonner";
import { ApiRequestError, WENYU_API, errorMessage } from "./api";
import {
  __setWenyuState,
  fetchNeedsSilent,
  getWenyuState,
  loadMessages,
  loadSettingsSilent,
  refreshCurrentRun,
  refreshWenyuSilent,
} from "./store";
import { findChat } from "./tree";
import type { WenyuConnection, WenyuEvent, WenyuState } from "./types";

export const WENYU_EVENT_KINDS = [
  "snapshot",
  "resync",
  "bot.updated",
  "chat.updated",
  "message.created",
  "workspace.updated",
  "run.updated",
  "task.updated",
  "dispatch.updated",
  "needs.updated",
  "notify",
  "heartbeat",
] as const;

const HEARTBEAT_TIMEOUT_MS = 45_000;
const POLL_INTERVAL_MS = 5_000;
const ERROR_PROBE_DELAY_MS = 2_000;
const RETRY_PROBE_DELAY_MS = 5_000;
const RESTORING_PROBE_DELAY_MS = 3_000;
const REFRESH_DEBOUNCE_MS = 300;
const BROWSER_NOTIFY_STORAGE_KEY = "wenyu-browser-notify";

/* ---------------- 模块级运行时状态 ---------------- */

let active = false;
let es: EventSource | null = null;
let connectGeneration = 0;
let pollingActive = false;
let pollingInFlight = false;
let initialRefreshing = false;
let lastSuccessAt = 0;

let watchdogTimer: ReturnType<typeof setInterval> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let probeTimer: ReturnType<typeof setTimeout> | null = null;

let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let refreshDueAt = 0;
let msgReloadTimer: ReturnType<typeof setTimeout> | null = null;
let msgReloadChatId = "";

/* ---------------- 纯函数：应用事件到状态 ---------------- */

/** 纯函数：推进 seq / lastEventAt（不修改原 state，返回新引用）。 */
export function applyWenyuEvent(state: WenyuState, ev: WenyuEvent, now: number = Date.now()): WenyuState {
  const seq = typeof ev.seq === "number" && ev.seq > 0 ? Math.max(state.seq, ev.seq) : state.seq;
  return { ...state, seq, lastEventAt: now };
}

/** 解析 SSE data 为 WenyuEvent；兼容 `resync` 的 `{"seq":N}` 简写与顶层 payload。 */
export function parseWenyuEvent(raw: string, fallbackKind?: string, lastEventId?: string): WenyuEvent | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const kind = typeof obj.kind === "string" && obj.kind ? obj.kind : fallbackKind || "snapshot";
  let seq = 0;
  if (typeof obj.seq === "number") seq = obj.seq;
  else if (typeof obj.id === "number") seq = obj.id;
  else if (lastEventId) {
    const n = Number(lastEventId);
    if (Number.isFinite(n)) seq = n;
  }
  const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
  let payload: Record<string, unknown> | undefined;
  if (obj.payload && typeof obj.payload === "object" && !Array.isArray(obj.payload)) {
    payload = obj.payload as Record<string, unknown>;
  } else {
    // resync 等事件直接以对象为数据体
    const rest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === "seq" || k === "ts" || k === "kind" || k === "botId" || k === "chatId" || k === "runId" || k === "itemId") continue;
      rest[k] = v;
    }
    payload = rest;
  }
  return {
    seq,
    ts: typeof obj.ts === "string" ? obj.ts : new Date().toISOString(),
    kind,
    botId: str(obj.botId),
    chatId: str(obj.chatId),
    runId: str(obj.runId),
    itemId: str(obj.itemId),
    payload,
  };
}

/* ---------------- 小工具 ---------------- */

function statusOf(err: unknown): number {
  return err instanceof ApiRequestError ? err.status : ((err as { status?: number } | null)?.status ?? 0);
}

function errorText(err: unknown, fallback = "通知"): string {
  try {
    return errorMessage(err);
  } catch {
    return fallback;
  }
}

function patchConn(connection: WenyuConnection, extra?: Partial<Pick<WenyuState, "stale" | "error" | "lastEventAt" | "lastSyncAt">>): void {
  __setWenyuState((s) => ({
    ...s,
    connection,
    ...(extra ?? {}),
  }));
}

function clearProbeTimer(): void {
  if (probeTimer) {
    clearTimeout(probeTimer);
    probeTimer = null;
  }
}

function scheduleProbe(delay: number, fn: () => void = probeOnce): void {
  clearProbeTimer();
  probeTimer = setTimeout(() => {
    probeTimer = null;
    fn();
  }, delay);
}

function clearDebounceTimers(): void {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  refreshDueAt = 0;
  if (msgReloadTimer) {
    clearTimeout(msgReloadTimer);
    msgReloadTimer = null;
  }
  msgReloadChatId = "";
}

/* ---------------- 侧栏刷新 / 消息重拉的防抖调度 ---------------- */

function scheduleSidebarRefresh(delay: number): void {
  if (!active) return;
  const due = Date.now() + Math.max(0, delay);
  if (refreshTimer) {
    if (refreshDueAt <= due) return;
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  refreshDueAt = due;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refreshDueAt = 0;
    if (!active) return;
    void refreshWenyuSilent(true).catch(() => {});
  }, Math.max(0, due - Date.now()));
}

function scheduleMessageReload(chatId: string, delay = 150): void {
  if (!active || !chatId) return;
  msgReloadChatId = chatId;
  if (msgReloadTimer) return;
  msgReloadTimer = setTimeout(() => {
    msgReloadTimer = null;
    const id = msgReloadChatId;
    msgReloadChatId = "";
    if (!active || !id) return;
    const s = getWenyuState();
    if ((s.chat.chatId ?? s.selection.chatId) !== id) return;
    void loadMessages(id, { silent: true }).catch(() => {});
  }, Math.max(0, delay));
}

/* ---------------- 通知 ---------------- */

function handleNotify(ev: WenyuEvent): void {
  const p = ev.payload ?? {};
  const rawTitle = p.title ?? p.subject;
  const title = typeof rawTitle === "string" && rawTitle.trim() ? rawTitle : "通知";
  const rawBody = p.body ?? p.text ?? p.message ?? p.description;
  const body = typeof rawBody === "string" ? rawBody : rawBody !== undefined && rawBody !== null ? String(rawBody) : undefined;
  const dedupeKey = typeof p.dedupeKey === "string" ? p.dedupeKey : typeof p.dedupe_key === "string" ? p.dedupe_key : "";

  try {
    toast(title, {
      ...(body !== undefined ? { description: body } : {}),
      ...(dedupeKey ? { id: dedupeKey } : {}),
    });
  } catch {
    /* toast 不可用忽略 */
  }

  try {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    if (window.localStorage.getItem(BROWSER_NOTIFY_STORAGE_KEY) !== "1") return;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    if (document.visibilityState === "visible") return;
    if (dedupeKey) {
      const key = `nebula:wenyu-bots:notify:${dedupeKey}`;
      const prev = Number(window.localStorage.getItem(key) || 0);
      if (prev && Date.now() - prev < 10_000) return;
      try {
        window.localStorage.setItem(key, String(Date.now()));
      } catch {
        /* ignore */
      }
    }
    new Notification("WENYU Bots", { body: body ?? title });
  } catch {
    /* 通知不可用忽略 */
  }
}

/* ---------------- 事件副作用分发 ---------------- */

function isRunEventRelevant(ev: WenyuEvent): boolean {
  const s = getWenyuState();
  const curChatId = s.chat.chatId ?? s.selection.chatId;
  const found = findChat(s.snapshot, curChatId);
  const activeRunId = found?.chat.activeRunId || "";
  const currentRunId = s.chat.run?.id || activeRunId;
  const payloadRunId = typeof ev.payload?.runId === "string" ? ev.payload.runId : "";
  const relRun = ev.runId || payloadRunId;
  if (relRun && currentRunId && relRun === currentRunId) return true;
  if (activeRunId) return true;
  if (ev.chatId && curChatId && ev.chatId === curChatId) return true;
  return false;
}

function handleEventSideEffects(ev: WenyuEvent): void {
  switch (ev.kind) {
    case "snapshot":
    case "resync": {
      scheduleSidebarRefresh(0);
      void fetchNeedsSilent().catch(() => {});
      const curChat = getWenyuState().chat.chatId ?? getWenyuState().selection.chatId;
      if (curChat) scheduleMessageReload(curChat, 0);
      break;
    }
    case "bot.updated":
    case "chat.updated":
    case "workspace.updated": {
      scheduleSidebarRefresh(REFRESH_DEBOUNCE_MS);
      break;
    }
    case "message.created": {
      const payloadChatId = typeof ev.payload?.chatId === "string" ? ev.payload.chatId : "";
      const evChatId = ev.chatId || payloadChatId;
      const s = getWenyuState();
      const curChat = s.chat.chatId ?? s.selection.chatId;
      if (evChatId && curChat === evChatId) scheduleMessageReload(evChatId, 120);
      scheduleSidebarRefresh(REFRESH_DEBOUNCE_MS);
      break;
    }
    case "needs.updated": {
      void fetchNeedsSilent().catch(() => {});
      scheduleSidebarRefresh(0);
      break;
    }
    case "run.updated":
    case "task.updated":
    case "dispatch.updated": {
      if (isRunEventRelevant(ev)) {
        void refreshCurrentRun();
        scheduleSidebarRefresh(100);
      } else if (ev.kind !== "dispatch.updated") {
        // 其他 bot/run 的事件只影响侧栏计数，低频防抖刷新
        scheduleSidebarRefresh(500);
      }
      break;
    }
    case "notify": {
      handleNotify(ev);
      break;
    }
    case "heartbeat":
    default:
      break;
  }
}

/* ---------------- EventSource 生命周期 ---------------- */

function closeEventSource(): void {
  connectGeneration++;
  if (es) {
    const old = es;
    es = null;
    try {
      old.onopen = null;
      old.onerror = null;
      old.onmessage = null;
      old.close();
    } catch {
      /* ignore */
    }
  }
}

function onRawMessage(e: MessageEvent, fallbackKind: string | undefined, gen: number): void {
  if (!active || gen !== connectGeneration) return;
  const raw = typeof e.data === "string" ? e.data : "";
  const ev = parseWenyuEvent(raw, fallbackKind, e.lastEventId);
  if (!ev) {
    __setWenyuState((s) => ({ ...s, lastEventAt: Date.now() }));
    return;
  }
  handleIncomingEvent(ev);
}

function handleIncomingEvent(ev: WenyuEvent): void {
  if (!active) return;
  const now = Date.now();
  __setWenyuState((s) => {
    const stamped = applyWenyuEvent(s, ev, now);
    if (stamped.connection === "disabled") return stamped;
    // 任何事件到达都表明实时连接可用 → 回到 live
    return { ...stamped, connection: "live", stale: false };
  });
  if (pollingActive) stopPolling();
  clearProbeTimer();
  handleEventSideEffects(ev);
}

function onOpen(): void {
  if (!active) return;
  stopPolling();
  clearProbeTimer();
  __setWenyuState((s) => ({
    ...s,
    connection: "live",
    stale: false,
    lastEventAt: Date.now(),
  }));
  // 首屏：若初始加载仍在进行则复用它（避免重复 GET /sidebar）；刚成功不足 1s 也不重复拉取。
  // 重连（onerror 后 onopen）时 lastSuccessAt 已过期 → 重新对账快照与 needs。
  if (initialRefreshing) {
    // 初始加载（sidebar + needs + settings）正在进行：由它完成首屏（含刚打开 SSE 前的数据），避免重复 GET /sidebar
    return;
  }
  if (Date.now() - lastSuccessAt > 1_000) {
    void refreshWenyuSilent(true)
      .then(() => {
        lastSuccessAt = Date.now();
      })
      .catch(() => {});
    void fetchNeedsSilent().catch(() => {});
    void loadSettingsSilent().catch(() => {});
  }
}

function onError(): void {
  if (!active) return;
  const s = getWenyuState();
  if (s.connection === "disabled" || s.connection === "restoring") return;
  if (pollingActive) return; // 已在轮询；由轮询 + EventSource 自动重连处理
  if (probeTimer) return;
  // EventSource 会自动重连（服务端 retry: 3000）；2s 后主动探测一次以决定是否进入轮询
  scheduleProbe(ERROR_PROBE_DELAY_MS, probeOnce);
}

function openEventSource(): void {
  closeEventSource();
  if (!active || typeof EventSource === "undefined") return;
  const gen = ++connectGeneration;
  let source: EventSource;
  try {
    source = new EventSource(`${WENYU_API}/events`);
  } catch {
    // 无法创建 SSE（受限环境）→ 降级轮询
    startPolling();
    return;
  }
  es = source;
  source.onmessage = (e) => onRawMessage(e, undefined, gen);
  for (const kind of WENYU_EVENT_KINDS) {
    try {
      source.addEventListener(kind, (e) => onRawMessage(e as MessageEvent, kind, gen));
    } catch {
      /* 某些 polyfill 不支持自定义事件名，忽略 */
    }
  }
  source.onopen = () => {
    if (!active || gen !== connectGeneration) return;
    onOpen();
  };
  source.onerror = () => {
    if (!active || gen !== connectGeneration) return;
    onError();
  };
}

/* ---------------- 轮询 / 探测 / 恢复 ---------------- */

async function pollTick(): Promise<void> {
  if (!active || pollingInFlight) return;
  pollingInFlight = true;
  try {
    await refreshWenyuSilent(true);
    try {
      await fetchNeedsSilent();
    } catch {
      /* needs 失败不影响轮询 */
    }
    if (!active || !pollingActive) return;
    const s = getWenyuState();
    if (s.connection === "offline") {
      patchConn("polling", { stale: true, error: null });
    }
  } catch (err) {
    if (!active) return;
    const status = statusOf(err);
    if (status === 409) {
      disableSync(err);
      return;
    }
    if (status === 503) {
      enterRestoring();
      return;
    }
    patchConn("offline", { stale: true, error: errorText(err, "网络错误") });
  } finally {
    pollingInFlight = false;
  }
}

function startPolling(): void {
  if (!active) return;
  if (!pollingActive) {
    pollingActive = true;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      void pollTick();
    }, POLL_INTERVAL_MS);
  }
  const s = getWenyuState();
  if (s.connection !== "polling" || !s.stale) {
    patchConn("polling", { stale: true });
  }
}

function stopPolling(): void {
  pollingActive = false;
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function scheduleRestoreProbe(delay: number): void {
  scheduleProbe(delay, () => {
    void restoreProbe();
  });
}

function enterRestoring(): void {
  stopPolling();
  clearProbeTimer();
  closeEventSource();
  patchConn("restoring", { stale: true });
  scheduleRestoreProbe(RESTORING_PROBE_DELAY_MS);
}

async function restoreProbe(): Promise<void> {
  if (!active) return;
  try {
    await refreshWenyuSilent(true);
    try {
      await fetchNeedsSilent();
    } catch {
      /* ignore */
    }
    if (!active) return;
    // 恢复：重建 EventSource，并临时进入轮询直到 SSE onopen / 事件到达
    openEventSource();
    startPolling();
  } catch (err) {
    if (!active) return;
    const status = statusOf(err);
    if (status === 409) {
      disableSync(err);
      return;
    }
    patchConn("restoring", { stale: true, error: errorText(err, "服务恢复中") });
    scheduleRestoreProbe(RESTORING_PROBE_DELAY_MS);
  }
}

async function probeOnce(): Promise<void> {
  if (!active) return;
  try {
    await refreshWenyuSilent(true);
    try {
      await fetchNeedsSilent();
    } catch {
      /* ignore */
    }
    if (!active) return;
    const s = getWenyuState();
    // 探测成功且 EventSource 当前处于 OPEN（自动重连成功或初始 onopen 已到）→ 直接 live，无需轮询
    if (es && es.readyState === 1 && s.connection !== "restoring") {
      stopPolling();
      patchConn("live", { stale: false, error: null });
      return;
    }
    if (s.connection === "restoring") {
      openEventSource();
    }
    startPolling();
  } catch (err) {
    if (!active) return;
    const status = statusOf(err);
    if (status === 409) {
      disableSync(err);
      return;
    }
    if (status === 503) {
      enterRestoring();
      return;
    }
    patchConn("offline", { stale: true, error: errorText(err, "网络错误") });
    if (!pollingActive) scheduleProbe(RETRY_PROBE_DELAY_MS, probeOnce);
  } finally {
    initialRefreshing = false;
  }
}

function disableSync(err?: unknown): void {
  stopPolling();
  clearProbeTimer();
  stopWatchdog();
  clearDebounceTimers();
  closeEventSource();
  active = false;
  __setWenyuState((s) => ({
    ...s,
    connection: "disabled",
    stale: false,
    error: err ? errorText(err, "插件已停用") : s.error,
  }));
}

/* ---------------- 看门狗（5s） ---------------- */

function degradeToPolling(reconnect: boolean): void {
  if (!active) return;
  startPolling();
  if (reconnect) {
    // 看似存活但 45s 无任何事件：重建 EventSource（若重建成功 onopen 会回到 live）
    openEventSource();
  }
}

function watchdogTick(): void {
  if (!active) return;
  const s = getWenyuState();
  if (s.connection === "idle" || s.connection === "connecting" || s.connection === "disabled" || s.connection === "restoring") {
    return;
  }
  const now = Date.now();
  const eventStale = now - (s.lastEventAt || 0) > HEARTBEAT_TIMEOUT_MS;
  const syncStale = now - (s.lastSyncAt || 0) > HEARTBEAT_TIMEOUT_MS;
  if (!eventStale && !syncStale) return;

  if (pollingActive) {
    // 已在轮询：pollTimer 负责每 5s 刷新；仍在离线时由 pollTick 持续重试
    return;
  }
  if (eventStale) {
    degradeToPolling(true);
    return;
  }
  // 事件流活跃但快照超过 45s 未同步：先补拉一次；失败则降级轮询
  void refreshWenyuSilent(true)
    .then(() => fetchNeedsSilent())
    .catch(() => {
      if (active && !pollingActive) degradeToPolling(false);
    });
}

function startWatchdog(): void {
  stopWatchdog();
  watchdogTimer = setInterval(watchdogTick, 5_000);
}

function stopWatchdog(): void {
  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }
}

/* ---------------- 初始加载 ---------------- */

async function initialLoad(): Promise<void> {
  initialRefreshing = true;
  try {
    await refreshWenyuSilent(true);
    lastSuccessAt = Date.now();
    // 首屏 GET /sidebar 之后再看 SSE 是否已打开：若已打开，按契约补拉一次对账（capture onopen 期间的变更）
    const openedDuringInitial = es && es.readyState === 1 && getWenyuState().connection === "live";
    try {
      await fetchNeedsSilent();
    } catch {
      /* ignore */
    }
    if (openedDuringInitial) {
      try {
        await refreshWenyuSilent(true);
        lastSuccessAt = Date.now();
      } catch {
        /* ignore */
      }
    }
    try {
      await loadSettingsSilent();
    } catch {
      /* ignore */
    }
  } catch (err) {
    if (!active) return;
    const status = statusOf(err);
    if (status === 409) {
      disableSync(err);
      return;
    }
    if (status === 503) {
      enterRestoring();
      return;
    }
    patchConn("offline", { stale: true, error: errorText(err, "网络错误") });
    if (!pollingActive) scheduleProbe(RETRY_PROBE_DELAY_MS, probeOnce);
  }
}

/* ---------------- 公开 API ---------------- */

/** 幂等启动同步（重复调用安全；disabled 后再次调用会重新探测）。 */
export function startSync(): void {
  if (typeof window === "undefined") return;
  if (active) return;
  active = true;
  const now = Date.now();
  __setWenyuState((s) => ({
    ...s,
    connection:
      s.connection === "idle" || s.connection === "offline" || s.connection === "disabled" || s.connection === "restoring"
        ? "connecting"
        : s.connection,
    stale: false,
    lastEventAt: now,
    lastSyncAt: now,
  }));
  startWatchdog();
  void initialLoad();
  if (typeof EventSource === "undefined") {
    startPolling();
  } else {
    openEventSource();
  }
}

/** 停止同步并清理所有定时器与 EventSource。 */
export function stopSync(): void {
  active = false;
  connectGeneration++;
  closeEventSource();
  stopPolling();
  stopWatchdog();
  clearProbeTimer();
  clearDebounceTimers();
  pollingInFlight = false;
  initialRefreshing = false;
  lastSuccessAt = 0;
  const s = getWenyuState();
  if (s.connection !== "idle" || s.stale) {
    __setWenyuState((prev) => ({ ...prev, connection: "idle", stale: false }));
  }
}

/** 测试/调试：停止并重置 sync 模块内部标志。 */
export function __resetSyncForTest(): void {
  stopSync();
  pollingInFlight = false;
}

/** 当前同步是否活跃 */
export function isSyncActive(): boolean {
  return active;
}

/** 测试辅助：触发一次看门狗检查 */
export function __watchdogTickForTest(): void {
  watchdogTick();
}

export type { WenyuEvent };
