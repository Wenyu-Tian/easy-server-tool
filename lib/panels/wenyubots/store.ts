"use client";

/**
 * WENYU Bots 模块级单例 store（useSyncExternalStore），类似 lib/ui-prefs.ts / TerminalChrome 模式。
 * - 模块级 state，所有更新使用不可变 spread 并通知订阅者
 * - 持久化仅存小偏好（lib/ui-prefs: wenyu.lastBotId / wenyu.lastChatId / wenyu.mainTab / wenyu.leftWidth）
 * - 真实连接（EventSource / 轮询 / 看门狗）在 ./sync.ts；ensureWenyuSync()/stopWenyuSync() 委托给它
 */
import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import { getUiPref, setUiPref } from "@/lib/ui-prefs";
import { ApiRequestError, errorMessage, wenyuApi } from "./api";
import { startSync, stopSync } from "./sync";
import { findBot, findChat, findWorkspace } from "./tree";
import type {
  AgentInfo,
  BotNode,
  BotSettings,
  ChatBrief,
  ChatMessage,
  CreateBotInput,
  CreateProjectInput,
  CreateWorkspaceInput,
  NeedAnswerBody,
  NeedView,
  PostMessageBody,
  RetryTaskBody,
  RunView,
  SidebarSnapshot,
  UpdateBotInput,
  WenyuFocus,
  WenyuSelection,
  WenyuState,
} from "./types";

export type {
  WenyuState,
  WenyuSelection,
  WenyuConnection,
  WenyuChatState,
  MainTab,
  WenyuFocus,
  LeftFilter,
} from "./types";

/* ---------------- 初始状态 ---------------- */

function safeGetPref<T>(path: string, fallback: T): T {
  if (typeof window === "undefined") return fallback;
  try {
    // prefs 模块未加载时 getUiPref 返回 fallback / 本地缓存，安全
    const v = getUiPref<T | undefined>(path, undefined as unknown as T);
    return v === undefined || v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

function safeSetPref(path: string, value: unknown): void {
  try {
    setUiPref(path, value);
  } catch {
    /* 偏好不可用时忽略 */
  }
}

function readMainTab(): WenyuSelection["mainTab"] {
  const raw = safeGetPref<string>("wenyu.mainTab", "chat");
  return raw === "needs" || raw === "settings" || raw === "workspace" ? raw : "chat";
}

function readInitialSelection(): WenyuSelection {
  if (typeof window === "undefined") {
    return { botId: null, chatId: null, workspaceId: null, mainTab: "chat" };
  }
  const botId = safeGetPref<string>("wenyu.lastBotId", "");
  const chatId = safeGetPref<string>("wenyu.lastChatId", "");
  const mainTab = readMainTab();
  return {
    botId: botId || null,
    chatId: chatId || null,
    workspaceId: null,
    mainTab: mainTab === "workspace" ? "chat" : mainTab,
  };
}

export function createInitialWenyuState(): WenyuState {
  return {
    connection: "idle",
    seq: 0,
    lastEventAt: 0,
    lastSyncAt: 0,
    snapshot: null,
    needs: [],
    selection: readInitialSelection(),
    chat: {
      chatId: null,
      messages: [],
      hasMore: false,
      loadingOlder: false,
      sending: false,
      run: null,
      tasks: [],
    },
    error: null,
    stale: false,
    agents: [],
    settings: null,
  };
}

const SERVER_STATE: WenyuState = {
  connection: "idle",
  seq: 0,
  lastEventAt: 0,
  lastSyncAt: 0,
  snapshot: null,
  needs: [],
  selection: { botId: null, chatId: null, workspaceId: null, mainTab: "chat" },
  chat: { chatId: null, messages: [], hasMore: false, loadingOlder: false, sending: false, run: null, tasks: [] },
  error: null,
  stale: false,
  agents: [],
  settings: null,
};

let state: WenyuState = typeof window === "undefined" ? SERVER_STATE : createInitialWenyuState();
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of Array.from(listeners)) {
    try {
      fn();
    } catch {
      /* 单个订阅者异常不影响其它订阅者 */
    }
  }
}

/** 内部：不可变更新 state 并通知。updater 必须返回新的 state 引用（或同一引用表示无变化）。 */
export function __setWenyuState(updater: (prev: WenyuState) => WenyuState): void {
  const next = updater(state);
  if (next === state) return;
  state = next;
  emit();
}

export function getWenyuState(): WenyuState {
  return state;
}

export function subscribeWenyu(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function getServerState(): WenyuState {
  return SERVER_STATE;
}

export function useWenyuState(): WenyuState {
  return useSyncExternalStore(subscribeWenyu, getWenyuState, getServerState);
}

/* ---------------- 模块级辅助变量 ---------------- */

let sidebarEtag: string | null = null;
let refreshPromise: Promise<void> | null = null;
let needsPromise: Promise<NeedView[]> | null = null;
let loadedChatId: string | null = null;
let pendingSendCount = 0;
const initialLoads = new Map<string, Promise<void>>();
const optimisticByChat = new Map<string, ChatMessage[]>();

/* ---------------- 小工具 ---------------- */

function persistSelection(sel: WenyuSelection): void {
  safeSetPref("wenyu.lastBotId", sel.botId ?? "");
  safeSetPref("wenyu.lastChatId", sel.chatId ?? "");
  safeSetPref("wenyu.mainTab", sel.mainTab);
}

function setSelection(partial: Partial<WenyuSelection>, opts?: { persist?: boolean }): WenyuSelection {
  const prev = state.selection;
  const next: WenyuSelection = { ...prev, ...partial };
  const changed =
    next.botId !== prev.botId ||
    next.chatId !== prev.chatId ||
    next.workspaceId !== prev.workspaceId ||
    next.mainTab !== prev.mainTab;
  if (changed) {
    __setWenyuState((s) => ({ ...s, selection: next }));
  }
  if (changed && opts?.persist !== false) persistSelection(next);
  return next;
}

function makeClientMsgId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  } catch {
    /* fallthrough */
  }
  return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isOptimistic(m: ChatMessage): boolean {
  return Boolean(m.pending || m.failed) || (typeof m.seq === "number" && m.seq < 0);
}

function sortServerMessages(list: ChatMessage[]): ChatMessage[] {
  return [...list].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

function getOptimistic(chatId: string): ChatMessage[] {
  return (optimisticByChat.get(chatId) ?? []).map((m) => ({ ...m }));
}

function setOptimistic(chatId: string, fn: (list: ChatMessage[]) => ChatMessage[]): void {
  const next = fn((optimisticByChat.get(chatId) ?? []).map((m) => ({ ...m })));
  if (next.length === 0) optimisticByChat.delete(chatId);
  else optimisticByChat.set(chatId, next);
}

function updateCurrentChatMessages(chatId: string, fn: (list: ChatMessage[]) => ChatMessage[]): void {
  __setWenyuState((s) => {
    if (s.chat.chatId !== chatId) return s;
    const messages = fn(s.chat.messages);
    return { ...s, chat: { ...s.chat, messages } };
  });
}

function findChatBrief(chatId: string | null | undefined): ChatBrief | null {
  if (!chatId) return null;
  const found = findChat(state.snapshot, chatId);
  return found ? found.chat : null;
}

function setPendingSending(delta: number): void {
  pendingSendCount = Math.max(0, pendingSendCount + delta);
  const sending = pendingSendCount > 0;
  __setWenyuState((s) => (s.chat.sending === sending ? s : { ...s, chat: { ...s.chat, sending } }));
}

function toastError(err: unknown): void {
  try {
    toast.error(errorMessage(err));
  } catch {
    /* toast 不可用时忽略 */
  }
}

function statusOf(err: unknown): number {
  return err instanceof ApiRequestError ? err.status : (err as { status?: number } | null)?.status ?? 0;
}

function applySelectionFromSnapshot(snapshot: SidebarSnapshot): void {
  const bots = snapshot.bots ?? [];
  const prev = getWenyuState().selection;
  let { botId, chatId, workspaceId, mainTab } = prev;

  if (bots.length === 0) {
    botId = null;
    chatId = null;
  } else {
    let bot = botId ? bots.find((b) => b.id === botId) : undefined;
    if (!bot) {
      bot = bots[0];
      botId = bot.id;
      chatId = null;
    }
    const chats = bot.chats ?? [];
    if (!chatId || !chats.some((c) => c.id === chatId)) {
      chatId = (chats.find((c) => c.home) ?? chats[0])?.id ?? null;
    }
  }
  if (workspaceId && !findWorkspace(snapshot, workspaceId)) workspaceId = null;
  if (mainTab === "workspace" && !workspaceId) mainTab = "chat";

  const next: WenyuSelection = { botId, chatId, workspaceId, mainTab };
  const changed =
    next.botId !== prev.botId ||
    next.chatId !== prev.chatId ||
    next.workspaceId !== prev.workspaceId ||
    next.mainTab !== prev.mainTab;
  if (changed) {
    __setWenyuState((s) => ({ ...s, selection: next }));
    persistSelection(next);
  }
}

function ensureSelectedChatLoaded(silent = true): void {
  const chatId = getWenyuState().selection.chatId;
  if (!chatId) {
    if (state.chat.chatId !== null) {
      loadedChatId = null;
      __setWenyuState((s) => ({
        ...s,
        chat: { ...s.chat, chatId: null, messages: [], hasMore: false, loadingOlder: false, run: null, tasks: [] },
      }));
    }
    return;
  }
  void loadMessages(chatId, { silent }).catch(() => {});
}

/* ---------------- refreshWenyu ---------------- */

async function refreshWenyuInternal(force: boolean, silent: boolean, bypassEtag = false): Promise<void> {
  if (refreshPromise && !force) return refreshPromise;
  const run = (async (): Promise<void> => {
    try {
      const res = await wenyuApi.sidebar(bypassEtag ? undefined : sidebarEtag);
      if (res.etag) sidebarEtag = res.etag;
      const now = Date.now();
      if (res.notModified) {
        __setWenyuState((s) => ({ ...s, lastSyncAt: now, error: null }));
        return;
      }
      const data = res.data;
      if (!data) return;
      const snapshot: SidebarSnapshot = {
        seq: typeof data.seq === "number" ? data.seq : 0,
        serverTime: data.serverTime ?? new Date(now).toISOString(),
        counts: { needsYou: data.counts?.needsYou ?? 0, unread: data.counts?.unread ?? 0, working: data.counts?.working ?? 0 },
        bots: Array.isArray(data.bots) ? data.bots : [],
        projects: Array.isArray(data.projects) ? data.projects : [],
      };
      __setWenyuState((s) => ({
        ...s,
        snapshot,
        seq: Math.max(s.seq, snapshot.seq),
        lastSyncAt: now,
        error: null,
      }));
      applySelectionFromSnapshot(snapshot);
      ensureSelectedChatLoaded(true);
    } catch (err) {
      const status = statusOf(err);
      const msg = errorMessage(err);
      __setWenyuState((s) => {
        if (status === 409) return { ...s, connection: "disabled", stale: false, error: msg };
        if (status === 503) return { ...s, connection: "restoring", stale: true, error: msg };
        return { ...s, error: msg };
      });
      if (!silent && status !== 401) toastError(err);
      throw err;
    }
  })();
  refreshPromise = run;
  const clear = () => {
    if (refreshPromise === run) refreshPromise = null;
  };
  void run.then(clear, clear);
  return run;
}

/** 刷新侧栏快照（ETag 条件请求）。错误 toast + rethrow。 */
export async function refreshWenyu(force = false): Promise<void> {
  return refreshWenyuInternal(force, false);
}

/** 静默刷新（sync 轮询/探活用，不 toast）。错误仍 rethrow 供调用方判断。 */
export async function refreshWenyuSilent(force = false): Promise<void> {
  return refreshWenyuInternal(force, true);
}

/** 绕过 ETag 的强制刷新（删除/恢复等关键变更后确保快照最新）。 */
export async function refreshWenyuHard(): Promise<void> {
  return refreshWenyuInternal(true, true, true);
}

/* ---------------- fetchNeeds ---------------- */

async function fetchNeedsInternal(silent: boolean): Promise<NeedView[]> {
  if (needsPromise && silent) {
    await needsPromise.catch(() => {});
    return state.needs;
  }
  const run = (async (): Promise<NeedView[]> => {
    try {
      const res = await wenyuApi.getNeeds("pending");
      const needs = Array.isArray(res.needs) ? res.needs : [];
      __setWenyuState((s) => ({ ...s, needs }));
      return needs;
    } catch (err) {
      if (!silent && statusOf(err) !== 401) toastError(err);
      throw err;
    }
  })();
  needsPromise = run;
  const clear = () => {
    if (needsPromise === run) needsPromise = null;
  };
  void run.then(
    () => clear(),
    () => clear(),
  );
  return run;
}

/** 拉取 pending needs。错误 toast + rethrow。 */
export async function fetchNeeds(): Promise<NeedView[]> {
  return fetchNeedsInternal(false);
}

export async function fetchNeedsSilent(): Promise<NeedView[]> {
  return fetchNeedsInternal(true);
}

/* ---------------- 聊天消息 ---------------- */

function mergeServerAndOptimistic(server: ChatMessage[], chatId: string): ChatMessage[] {
  const sorted = sortServerMessages(server);
  const all = getOptimistic(chatId);
  const opt = all.filter(
    (m) =>
      !sorted.some(
        (sm) =>
          (m.id && sm.id && sm.id === m.id) ||
          (m.clientMsgId && sm.clientMsgId && sm.clientMsgId === m.clientMsgId),
      ),
  );
  if (opt.length !== all.length) setOptimistic(chatId, () => opt);
  return [...sorted, ...opt];
}

function findActiveRunId(chatId: string | null | undefined): string | null {
  const brief = findChatBrief(chatId);
  return brief?.activeRunId || null;
}

async function loadRunDetails(chatId: string, runId: string): Promise<void> {
  try {
    const res = await wenyuApi.getRun(runId);
    __setWenyuState((s) => {
      if (s.chat.chatId !== chatId) return s;
      return { ...s, chat: { ...s.chat, run: res.run ?? null, tasks: Array.isArray(res.tasks) ? res.tasks : [] } };
    });
  } catch {
    /* best effort */
  }
}

async function loadCurrentRunDetails(chatId: string): Promise<void> {
  const runId = findActiveRunId(chatId);
  if (runId) {
    await loadRunDetails(chatId, runId);
    return;
  }
  // 没有活跃 run：切聊天时清空旧的 run/tasks（同一聊天保留已加载的最终结果）
  __setWenyuState((s) => {
    if (s.chat.chatId !== chatId) return s;
    if (s.chat.run && s.chat.run.chatId === chatId) return s;
    return { ...s, chat: { ...s.chat, run: null, tasks: [] } };
  });
}

/** 刷新当前聊天对应的 run（运行/任务/派发事件触发）。静默，错误忽略。 */
export async function refreshCurrentRun(): Promise<void> {
  const s = getWenyuState();
  const chatId = s.chat.chatId ?? s.selection.chatId;
  const runId = s.chat.run?.id ?? findActiveRunId(chatId);
  if (!chatId || !runId) return;
  try {
    const res = await wenyuApi.getRun(runId);
    __setWenyuState((prev) => {
      if (prev.chat.chatId !== chatId) return prev;
      return {
        ...prev,
        chat: {
          ...prev.chat,
          run: res.run ?? prev.chat.run,
          tasks: Array.isArray(res.tasks) ? res.tasks : prev.chat.tasks,
        },
      };
    });
  } catch {
    /* 静默：404/网络错误不打断事件流 */
  }
}

export interface LoadMessagesOptions {
  before?: number;
  limit?: number;
  /** true 时不弹错误 toast（后台刷新/事件同步用） */
  silent?: boolean;
}

/** 加载聊天消息；`opts.before` 时加载更早并前插；否则加载最近一页（保留乐观消息）。 */
export async function loadMessages(chatId: string, opts: LoadMessagesOptions = {}): Promise<void> {
  if (!chatId) return;
  const limit = opts.limit ?? 50;

  if (opts.before !== undefined) {
    if (getWenyuState().chat.chatId !== chatId) return;
    if (getWenyuState().chat.loadingOlder) return;
    __setWenyuState((s) => (s.chat.chatId === chatId ? { ...s, chat: { ...s.chat, loadingOlder: true } } : s));
    try {
      const res = await wenyuApi.getMessages(chatId, { before: opts.before, limit });
      const older = sortServerMessages(Array.isArray(res.messages) ? res.messages : []);
      __setWenyuState((s) => {
        if (s.chat.chatId !== chatId) return s;
        const seen = new Set(s.chat.messages.map((m) => m.seq));
        const fresh = older.filter((m) => !seen.has(m.seq));
        return {
          ...s,
          chat: { ...s.chat, messages: [...fresh, ...s.chat.messages], hasMore: Boolean(res.hasMore), loadingOlder: false },
        };
      });
    } catch (err) {
      __setWenyuState((s) => (s.chat.chatId === chatId ? { ...s, chat: { ...s.chat, loadingOlder: false } } : s));
      if (!opts.silent && statusOf(err) !== 401) toastError(err);
      throw err;
    }
    return;
  }

  const existing = initialLoads.get(chatId);
  if (existing) {
    if (!opts.silent) return existing;
    // 静默刷新（事件/发送后）遇到进行中的初始加载：等它结束后再补拉一次，避免漏掉刚插入的消息
    await existing.catch(() => {});
    if (getWenyuState().chat.chatId !== chatId) return;
    const again = initialLoads.get(chatId);
    if (again) return again;
  }

  const run = (async () => {
    __setWenyuState((s) => {
      if (s.chat.chatId === chatId) return s;
      return {
        ...s,
        chat: {
          ...s.chat,
          chatId,
          messages: getOptimistic(chatId),
          hasMore: false,
          loadingOlder: false,
          run: null,
          tasks: [],
        },
      };
    });
    try {
      const res = await wenyuApi.getMessages(chatId, { limit });
      const server = Array.isArray(res.messages) ? res.messages : [];
      let applied = false;
      __setWenyuState((s) => {
        if (s.chat.chatId !== chatId) return s;
        applied = true;
        return {
          ...s,
          chat: { ...s.chat, messages: mergeServerAndOptimistic(server, chatId), hasMore: Boolean(res.hasMore) },
        };
      });
      if (applied) {
        loadedChatId = chatId;
        void loadCurrentRunDetails(chatId);
      }
    } catch (err) {
      if (!opts.silent && statusOf(err) !== 401) toastError(err);
      throw err;
    }
  })();
  initialLoads.set(chatId, run);
  const clear = () => {
    if (initialLoads.get(chatId) === run) initialLoads.delete(chatId);
  };
  void run.then(clear, clear);
  return run;
}

/* ---------------- 发送消息（乐观更新） ---------------- */

export interface SendMessageOptions {
  mode?: string;
  autoRun?: boolean;
}

/** 发送消息：乐观插入 pending → POST → 替换为服务端消息 → 后台刷新快照/消息/needs；失败标 failed 并 toast。 */
export async function sendMessage(chatId: string, text: string, opts: SendMessageOptions = {}): Promise<ChatMessage> {
  if (!chatId || !text || !text.trim()) {
    throw new Error("消息内容不能为空");
  }
  const clientMsgId = makeClientMsgId();
  const now = Date.now();
  const optimistic: ChatMessage = {
    seq: -now,
    id: `pending-${clientMsgId}`,
    chatId,
    role: "user",
    kind: "text",
    text,
    clientMsgId,
    pending: true,
    createdAt: new Date(now).toISOString(),
  };

  // 追加到当前聊天（若当前不是该聊天则切到该聊天并加载）
  setOptimistic(chatId, (list) => [...list, optimistic]);
  if (state.chat.chatId === chatId) {
    updateCurrentChatMessages(chatId, (list) => [...list, optimistic]);
  } else {
    const seed = mergeServerAndOptimistic([], chatId);
    __setWenyuState((s) => ({
      ...s,
      chat: { ...s.chat, chatId, messages: seed, hasMore: s.chat.chatId === chatId ? s.chat.hasMore : false, run: null, tasks: [] },
    }));
    void loadMessages(chatId, { silent: true }).catch(() => {});
  }
  setPendingSending(1);

  const body: PostMessageBody = { text, clientMsgId, mode: opts.mode };
  if (opts.autoRun !== undefined) body.autoRun = opts.autoRun;

  try {
    const res = await wenyuApi.postMessage(chatId, body);
    const returned = res?.message ? { ...res.message, pending: false, failed: false } : null;
    if (returned) {
      const stamp = {
        ...returned,
        chatId: returned.chatId || chatId,
        ...(returned.clientMsgId ? {} : { clientMsgId }),
        pending: false,
        failed: false,
      };
      // 乐观表里改成已确认消息：后续 loadMessages 若先返回旧列表（不含该消息）也不会丢，服务端列表包含后自动去重
      setOptimistic(chatId, (list) =>
        list.map((m) => (m.clientMsgId === clientMsgId || m.id === optimistic.id ? { ...stamp } : m)),
      );
      updateCurrentChatMessages(chatId, (list) => {
        const withoutOpt = list.filter(
          (m) => !(m.clientMsgId === clientMsgId || m.id === optimistic.id) && !(m.id && returned.id && m.id === returned.id),
        );
        const server = sortServerMessages([...withoutOpt.filter((m) => !isOptimistic(m)), stamp]);
        const pending = withoutOpt.filter(isOptimistic);
        return [...server, ...pending];
      });
    } else {
      setOptimistic(chatId, (list) => list.filter((m) => m.clientMsgId !== clientMsgId && m.id !== optimistic.id));
      updateCurrentChatMessages(chatId, (list) =>
        list.map((m) => (m.clientMsgId === clientMsgId ? { ...m, pending: false } : m)),
      );
    }
    setPendingSending(-1);

    if (res?.run && state.chat.chatId === chatId) {
      __setWenyuState((s) =>
        s.chat.chatId === chatId ? { ...s, chat: { ...s.chat, run: res.run ?? s.chat.run } } : s,
      );
    }

    // 后台刷新：快照（捕获自动运行的 run/消息）、needs、当前消息与 run 详情
    void (async () => {
      try {
        await refreshWenyuSilent(true);
      } catch {
        /* ignore */
      }
      try {
        await fetchNeedsSilent();
      } catch {
        /* ignore */
      }
      try {
        if (getWenyuState().chat.chatId === chatId) {
          await loadMessages(chatId, { silent: true });
          await refreshCurrentRun();
        }
      } catch {
        /* ignore */
      }
    })();

    return returned ?? { ...optimistic, pending: false };
  } catch (err) {
    setOptimistic(chatId, (list) =>
      list.map((m) => (m.clientMsgId === clientMsgId ? { ...m, pending: false, failed: true } : m)),
    );
    updateCurrentChatMessages(chatId, (list) =>
      list.map((m) => (m.clientMsgId === clientMsgId ? { ...m, pending: false, failed: true } : m)),
    );
    setPendingSending(-1);
    toastError(err);
    throw err;
  }
}

/* ---------------- 选择 / 导航 ---------------- */

export async function selectBot(botId: string): Promise<void> {
  const bot = findBot(getWenyuState().snapshot, botId);
  const prev = getWenyuState().selection;
  let chatId: string | null = prev.chatId;
  if (!bot || !chatId || !(bot.chats ?? []).some((c) => c.id === chatId)) {
    const chats = bot?.chats ?? [];
    chatId = (chats.find((c) => c.home) ?? chats[0])?.id ?? null;
  }
  setSelection({ botId, chatId, workspaceId: null, mainTab: "chat" });
  if (chatId) {
    const brief = findChatBrief(chatId);
    if (brief && brief.unreadCount > 0) void markRead(chatId).catch(() => {});
    if (state.chat.chatId !== chatId || loadedChatId !== chatId) {
      await loadMessages(chatId);
    }
  }
}

export async function selectChat(botId: string, chatId: string): Promise<void> {
  setSelection({ botId, chatId, workspaceId: null, mainTab: "chat" });
  const brief = findChatBrief(chatId);
  if (brief && brief.unreadCount > 0) void markRead(chatId).catch(() => {});
  if (state.chat.chatId !== chatId || loadedChatId !== chatId) {
    await loadMessages(chatId);
  }
}

export async function selectWorkspace(wsId: string): Promise<void> {
  setSelection({ workspaceId: wsId, mainTab: "workspace" });
}

export async function openChatTab(): Promise<void> {
  setSelection({ mainTab: "chat", workspaceId: null });
}

export async function openNeeds(): Promise<void> {
  setSelection({ mainTab: "needs", workspaceId: null });
}

export async function openSettings(): Promise<void> {
  setSelection({ mainTab: "settings", workspaceId: null });
}

/** 标记聊天已读（乐观清零 unread；失败静默）。 */
export async function markRead(chatId: string, seqNo?: number): Promise<void> {
  if (!chatId) return;
  try {
    await wenyuApi.markRead(chatId, seqNo);
    __setWenyuState((s) => {
      if (!s.snapshot) return s;
      const bots = s.snapshot.bots.map((b) => {
        let botTouched = false;
        const chats = (b.chats ?? []).map((c) => {
          if (c.id !== chatId || !c.unreadCount) return c;
          botTouched = true;
          return { ...c, unreadCount: 0 };
        });
        if (!botTouched) return b;
        return { ...b, chats, unread: Math.max(0, (b.unread ?? 0) - 1) };
      });
      return { ...s, snapshot: { ...s.snapshot, bots } };
    });
    try {
      await refreshWenyuSilent(true);
    } catch {
      /* ignore */
    }
  } catch {
    /* 静默失败 */
  }
}

/* ---------------- Bots ---------------- */

export async function createBot(input: CreateBotInput): Promise<BotNode> {
  try {
    const res = await wenyuApi.createBot(input);
    const bot = res.bot;
    try {
      await refreshWenyuSilent(true);
    } catch {
      /* ignore */
    }
    // 新建 bot 主动切过去（优先主聊天；不依赖 snapshot 是否已刷新）
    if (bot?.id) {
      const chats = bot.chats ?? [];
      let chatId = (chats.find((c) => c.home) ?? chats[0])?.id ?? null;
      if (!chatId) {
        try {
          const listed = await wenyuApi.getChats(bot.id);
          const hydrated = Array.isArray(listed.chats) ? listed.chats : [];
          chatId = (hydrated.find((c) => c.home) ?? hydrated[0])?.id ?? null;
        } catch {
          /* ignore */
        }
      }
      setSelection({ botId: bot.id, chatId, workspaceId: null, mainTab: "chat" });
      loadedChatId = null;
      if (chatId) await loadMessages(chatId, { silent: true }).catch(() => {});
    }
    return bot;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

export async function updateBot(id: string, patch: UpdateBotInput): Promise<BotNode> {
  try {
    const res = await wenyuApi.updateBot(id, patch);
    const bot = res.bot;
    __setWenyuState((s) => {
      if (!s.snapshot || !bot) return s;
      const bots = s.snapshot.bots.map((b) => (b.id === id ? { ...b, ...bot } : b));
      return { ...s, snapshot: { ...s.snapshot, bots } };
    });
    try {
      await refreshWenyuSilent(true);
    } catch {
      /* ignore */
    }
    return bot;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

export async function deleteBot(id: string): Promise<void> {
  try {
    await wenyuApi.deleteBot(id);
    if (state.selection.botId === id) {
      setSelection({ botId: null, chatId: null, workspaceId: null });
    }
    __setWenyuState((s) => {
      if (!s.snapshot) return s;
      const bots = s.snapshot.bots.filter((b) => b.id !== id);
      return { ...s, snapshot: { ...s.snapshot, bots } };
    });
    try {
      await refreshWenyuSilent(true);
    } catch {
      /* ignore */
    }
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

export async function togglePauseBot(bot: Pick<BotNode, "id" | "paused">): Promise<BotNode> {
  try {
    const res = bot.paused ? await wenyuApi.resumeBot(bot.id) : await wenyuApi.pauseBot(bot.id);
    const next = res.bot;
    __setWenyuState((s) => {
      if (!s.snapshot || !next) return s;
      const bots = s.snapshot.bots.map((b) => (b.id === bot.id ? { ...b, ...next } : b));
      return { ...s, snapshot: { ...s.snapshot, bots } };
    });
    try {
      await refreshWenyuSilent(true);
    } catch {
      /* ignore */
    }
    return next;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

/* ---------------- Chats ---------------- */

export async function createChat(botId: string, title?: string): Promise<ChatBrief> {
  try {
    const res = await wenyuApi.createChat(botId, title);
    const chat = res.chat;
    try {
      await refreshWenyuSilent(true);
    } catch {
      /* ignore */
    }
    if (chat?.id) {
      // 先切到新聊天并置空 loadedChatId（不依赖 snapshot 是否已刷新）；再按最新快照刷新
      setSelection({ botId, chatId: chat.id, workspaceId: null, mainTab: "chat" });
      loadedChatId = null;
      await loadMessages(chat.id, { silent: true }).catch(() => {});
    }
    return chat;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

export async function renameChat(id: string, title: string): Promise<ChatBrief> {
  try {
    const res = await wenyuApi.updateChat(id, { title });
    const chat = res.chat;
    __setWenyuState((s) => {
      if (!s.snapshot || !chat) return s;
      const bots = s.snapshot.bots.map((b) => {
        if (!(b.chats ?? []).some((c) => c.id === id)) return b;
        return { ...b, chats: b.chats.map((c) => (c.id === id ? { ...c, ...chat } : c)) };
      });
      return { ...s, snapshot: { ...s.snapshot, bots } };
    });
    try {
      await refreshWenyuSilent(true);
    } catch {
      /* ignore */
    }
    return chat;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

/* ---------------- Projects / Workspaces ---------------- */

export async function createProject(input: CreateProjectInput) {
  try {
    const res = await wenyuApi.createProject(input);
    try {
      await refreshWenyuSilent(true);
    } catch {
      /* ignore */
    }
    return res.project;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

export async function createWorkspace(input: CreateWorkspaceInput) {
  try {
    const res = await wenyuApi.createWorkspace(input);
    try {
      await refreshWenyuSilent(true);
    } catch {
      /* ignore */
    }
    return res.workspace;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

export async function deleteWorkspace(id: string, simulateError?: boolean) {
  try {
    const res = await wenyuApi.deleteWorkspace(id, simulateError);
    try {
      await refreshWenyuSilent(true);
    } catch {
      /* ignore */
    }
    return res.workspace;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

export async function retryWorkspaceDelete(id: string) {
  try {
    const res = await wenyuApi.retryDeleteWorkspace(id);
    try {
      await refreshWenyuSilent(true);
    } catch {
      /* ignore */
    }
    return res.workspace;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

export async function bindWorkspace(botId: string, workspaceId: string): Promise<void> {
  try {
    await wenyuApi.bindWorkspace(botId, workspaceId);
    try {
      await refreshWenyuSilent(true);
    } catch {
      /* ignore */
    }
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

export async function unbindWorkspace(botId: string, workspaceId: string): Promise<void> {
  try {
    await wenyuApi.unbindWorkspace(botId, workspaceId);
    try {
      await refreshWenyuSilent(true);
    } catch {
      /* ignore */
    }
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

/* ---------------- Needs ---------------- */

export async function answerNeed(id: string, body: NeedAnswerBody) {
  try {
    const res = await wenyuApi.answerNeed(id, body);
    __setWenyuState((s) => ({ ...s, needs: s.needs.filter((n) => n.id !== id) }));
    await Promise.allSettled([fetchNeedsSilent(), refreshWenyuSilent(true), refreshCurrentRun()]);
    return res;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    void fetchNeedsSilent().catch(() => {});
    void refreshWenyuSilent(true).catch(() => {});
    throw err;
  }
}

export async function dismissNeed(id: string) {
  try {
    const res = await wenyuApi.dismissNeed(id);
    __setWenyuState((s) => ({ ...s, needs: s.needs.filter((n) => n.id !== id) }));
    await Promise.allSettled([fetchNeedsSilent(), refreshWenyuSilent(true)]);
    return res.need;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    void fetchNeedsSilent().catch(() => {});
    throw err;
  }
}

/** 拒绝 need（POST /needs/{id}/deny）。内部走 answerNeed 同款刷新流程。 */
export async function denyNeed(id: string, reason: string) {
  try {
    const res = await wenyuApi.denyNeed(id, reason);
    __setWenyuState((s) => ({ ...s, needs: s.needs.filter((n) => n.id !== id) }));
    await Promise.allSettled([fetchNeedsSilent(), refreshWenyuSilent(true), refreshCurrentRun()]);
    return res.need;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    void fetchNeedsSilent().catch(() => {});
    void refreshWenyuSilent(true).catch(() => {});
    throw err;
  }
}

/* ---------------- Runs / Tasks ---------------- */

export async function retryTask(id: string, body?: RetryTaskBody) {
  try {
    const res = await wenyuApi.retryTask(id, body);
    await Promise.allSettled([refreshCurrentRun(), fetchNeedsSilent(), refreshWenyuSilent(true)]);
    return res;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

export async function cancelRun(id: string) {
  try {
    const res = await wenyuApi.cancelRun(id);
    __setWenyuState((s) => {
      if (s.chat.run && s.chat.run.id === id) {
        return { ...s, chat: { ...s.chat, run: { ...s.chat.run, ...res.run } } };
      }
      return s;
    });
    await Promise.allSettled([refreshCurrentRun(), fetchNeedsSilent(), refreshWenyuSilent(true)]);
    return res.run;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

export async function approvePlan(runId: string) {
  try {
    const res = await wenyuApi.approvePlan(runId);
    applyRunPatch(runId, res.run);
    await Promise.allSettled([refreshCurrentRun(), fetchNeedsSilent(), refreshWenyuSilent(true)]);
    return res.run;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    void fetchNeedsSilent().catch(() => {});
    throw err;
  }
}

export async function rejectPlan(runId: string, reason?: string) {
  try {
    const res = await wenyuApi.rejectPlan(runId, reason);
    applyRunPatch(runId, res.run);
    await Promise.allSettled([refreshCurrentRun(), fetchNeedsSilent(), refreshWenyuSilent(true)]);
    return res.run;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    void fetchNeedsSilent().catch(() => {});
    throw err;
  }
}

function applyRunPatch(runId: string, run: RunView | undefined | null): void {
  if (!run) return;
  __setWenyuState((s) => {
    if (!s.chat.run || s.chat.run.id !== runId) return s;
    return { ...s, chat: { ...s.chat, run: { ...s.chat.run, ...run } } };
  });
}

/* ---------------- Agents / Settings ---------------- */

/** GET /doctor → 探测本机 agent 安装情况，结果存入 state.agents。 */
export async function loadAgents(): Promise<AgentInfo[]> {
  try {
    const res = await wenyuApi.getDoctor();
    const agents = Array.isArray(res.agents) ? res.agents : [];
    __setWenyuState((s) => ({ ...s, agents }));
    return agents;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

async function loadSettingsInternal(silent: boolean): Promise<BotSettings | null> {
  try {
    const res = await wenyuApi.getSettings();
    const settings = res.settings ?? null;
    __setWenyuState((s) => ({ ...s, settings }));
    return settings;
  } catch (err) {
    if (!silent && statusOf(err) !== 401) toastError(err);
    if (silent) return null;
    throw err;
  }
}

/** 读取引擎设置（GET /settings），存入 state.settings。 */
export async function loadSettings(): Promise<BotSettings | null> {
  return loadSettingsInternal(false);
}

export async function loadSettingsSilent(): Promise<BotSettings | null> {
  return loadSettingsInternal(true);
}

/** 设置页用：POST /notify/test 发送测试通知（toast 错误 + rethrow）。 */
export async function testNotify(channelId?: string): Promise<void> {
  try {
    await wenyuApi.testNotify(channelId);
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

/** 删除审批规则（「总是允许」撤销）后刷新，toast 错误 + rethrow。 */
export async function deleteApprovalRule(id: string): Promise<void> {
  try {
    await wenyuApi.deleteApprovalRule(id);
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

/** PATCH /settings → 更新 state.settings。 */
export async function saveSettings(patch: Partial<BotSettings>): Promise<BotSettings> {
  try {
    const res = await wenyuApi.patchSettings(patch);
    const settings = res.settings;
    __setWenyuState((s) => ({ ...s, settings }));
    return settings;
  } catch (err) {
    if (statusOf(err) !== 401) toastError(err);
    throw err;
  }
}

/* ---------------- 同步生命周期 / 焦点 / 重置 ---------------- */

/** 幂等启动 SSE 同步（连接建立后由 sync.ts 驱动 live/polling/offline/disabled/restoring）。 */
export function ensureWenyuSync(): void {
  try {
    startSync();
  } catch {
    /* SSR / 测试环境忽略 */
  }
}

/** 停止同步（关闭 EventSource、清理定时器）。 */
export function stopWenyuSync(): void {
  try {
    stopSync();
  } catch {
    /* ignore */
  }
}

/** 命令面板 / 顶栏铃铛 / 通知点击：定位到指定 tab / bot / chat。 */
export function requestWenyuFocus(focus: WenyuFocus): void {
  const prev = getWenyuState().selection;
  let botId = prev.botId;
  let chatId = prev.chatId;
  let mainTab = prev.mainTab;
  let workspaceId = prev.workspaceId;

  if (focus.tab) {
    mainTab = focus.tab;
    workspaceId = null;
  }
  if (focus.botId) {
    botId = focus.botId;
    if (!focus.chatId && focus.botId !== prev.botId) {
      const bot = findBot(getWenyuState().snapshot, focus.botId);
      const chats = bot?.chats ?? [];
      chatId = (chats.find((c) => c.home) ?? chats[0])?.id ?? null;
    }
  }
  if (focus.chatId) {
    chatId = focus.chatId;
    if (!focus.botId) {
      const found = findChat(getWenyuState().snapshot, focus.chatId);
      if (found) botId = found.bot.id;
    }
    if (!focus.tab) {
      mainTab = "chat";
      workspaceId = null;
    }
  }
  setSelection({ botId, chatId, workspaceId, mainTab });
  if (chatId && mainTab === "chat" && (state.chat.chatId !== chatId || loadedChatId !== chatId)) {
    void loadMessages(chatId, { silent: true }).catch(() => {});
  }
}

/** 左栏宽度偏好（260–420，默认 320） */
export function getLeftWidth(): number {
  const raw = safeGetPref<number>("wenyu.leftWidth", 320);
  const n = typeof raw === "number" && Number.isFinite(raw) ? raw : Number(raw);
  if (!Number.isFinite(n)) return 320;
  return Math.max(260, Math.min(420, Math.round(n)));
}

export function setLeftWidth(width: number): void {
  const n = Number.isFinite(width) ? Math.max(260, Math.min(420, Math.round(width))) : 320;
  safeSetPref("wenyu.leftWidth", n);
}

/** 仅测试/调试：停止同步并清空模块级内存状态。 */
export function __resetForTest(): void {
  try {
    stopSync();
  } catch {
    /* ignore */
  }
  sidebarEtag = null;
  refreshPromise = null;
  needsPromise = null;
  loadedChatId = null;
  pendingSendCount = 0;
  initialLoads.clear();
  optimisticByChat.clear();
  state = typeof window === "undefined" ? SERVER_STATE : createInitialWenyuState();
  emit();
}

/** 聚合 actions（兼容 `actions.selectChat` / 命名导出两种用法） */
export const wenyuActions = {
  refreshWenyu,
  fetchNeeds,
  loadMessages,
  sendMessage,
  selectBot,
  selectChat,
  selectWorkspace,
  openChatTab,
  openNeeds,
  openSettings,
  createBot,
  updateBot,
  deleteBot,
  togglePauseBot,
  createChat,
  renameChat,
  markRead,
  createProject,
  createWorkspace,
  deleteWorkspace,
  retryWorkspaceDelete,
  refreshWenyuHard,
  bindWorkspace,
  unbindWorkspace,
  answerNeed,
  denyNeed,
  dismissNeed,
  retryTask,
  cancelRun,
  approvePlan,
  rejectPlan,
  loadAgents,
  loadSettings,
  saveSettings,
  testNotify,
  deleteApprovalRule,
  refreshCurrentRun,
  ensureWenyuSync,
  stopWenyuSync,
  requestWenyuFocus,
};

export const actions = wenyuActions;
