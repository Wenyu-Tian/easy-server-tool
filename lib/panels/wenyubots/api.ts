/**
 * WENYU Bots API 薄封装（前缀 /api/plugins/wenyu-bots/api）。
 * 除 sidebar（需要读取 ETag / 304）外全部经宿主 lib/api.ts 的 api()（自动带 X-Requested-With 并处理 401）。
 */
import { ApiRequestError, api, errorMessage, notifyUnauthorized } from "@/lib/api";
import type {
  ApprovalRule,
  BotNode,
  BotSettings,
  ChatBrief,
  ChatMessage,
  CreateBotInput,
  CreateProjectInput,
  CreateRunInput,
  CreateSecretInput,
  CreateWebhookInput,
  DispatchView,
  DoctorResponse,
  ItemView,
  NeedAnswerBody,
  NeedsResponse,
  NeedView,
  NotifyChannel,
  OutboxEntry,
  PostMessageBody,
  PostMessageResponse,
  ProjectNode,
  RetryTaskBody,
  RunDetailResponse,
  RunView,
  SearchResponse,
  SecretView,
  SecurityPolicy,
  SidebarSnapshot,
  TaskDetailResponse,
  TaskView,
  UpdateBotInput,
  UpdateProjectInput,
  UpdateSecretInput,
  UpdateWorkspaceInput,
  WebhookView,
  WorkspaceBrief,
  CreateWorkspaceInput,
} from "./types";

export const WENYU_API = "/api/plugins/wenyu-bots/api";

/* ---------------- helpers ---------------- */

function seg(id: string): string {
  return encodeURIComponent(id);
}

function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

function bodyInit(method: string, body?: unknown): RequestInit {
  const init: RequestInit = { method };
  if (body !== undefined) init.body = JSON.stringify(body);
  return init;
}

function extractError(data: unknown, status: number): string {
  if (data && typeof data === "object" && "error" in data && typeof (data as { error?: unknown }).error === "string") {
    return (data as { error: string }).error;
  }
  return `请求失败（HTTP ${status}）`;
}

/* ---------------- sidebar（ETag / 304） ---------------- */

export interface SidebarResult {
  notModified: boolean;
  data?: SidebarSnapshot;
  etag?: string;
}

/**
 * GET /sidebar，携带 If-None-Match，304 时返回 `{ notModified: true }`。
 * `opts.lite` → `?lite=1`（命令面板等轻量场景）。
 */
export async function sidebar(etag?: string | null, opts?: { lite?: boolean }): Promise<SidebarResult> {
  const url = `${WENYU_API}/sidebar${opts?.lite ? "?lite=1" : ""}`;
  const headers: Record<string, string> = { "X-Requested-With": "XMLHttpRequest" };
  if (etag) headers["If-None-Match"] = etag;
  let res: Response;
  try {
    res = await fetch(url, { method: "GET", credentials: "same-origin", cache: "no-store", headers });
  } catch {
    throw new ApiRequestError("网络请求失败，请检查控制台服务是否在线", 0);
  }
  if (res.status === 304) {
    return { notModified: true, etag: res.headers.get("ETag") ?? (etag || undefined) };
  }
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    if (res.status === 401) {
      notifyUnauthorized();
      throw new ApiRequestError("未登录或会话已过期", 401);
    }
    throw new ApiRequestError(extractError(data, res.status), res.status);
  }
  return {
    notModified: false,
    data: data as SidebarSnapshot,
    etag: res.headers.get("ETag") ?? undefined,
  };
}

/* ---------------- Bots ---------------- */

export function getBots(): Promise<{ bots: BotNode[] }> {
  return api<{ bots: BotNode[] }>(`${WENYU_API}/bots`);
}

export function getBot(id: string): Promise<{ bot: BotNode }> {
  return api<{ bot: BotNode }>(`${WENYU_API}/bots/${seg(id)}`);
}

export function createBot(input: CreateBotInput): Promise<{ bot: BotNode }> {
  return api<{ bot: BotNode }>(`${WENYU_API}/bots`, bodyInit("POST", input));
}

export function updateBot(id: string, patch: UpdateBotInput): Promise<{ bot: BotNode }> {
  return api<{ bot: BotNode }>(`${WENYU_API}/bots/${seg(id)}`, bodyInit("PATCH", patch));
}

export function deleteBot(id: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`${WENYU_API}/bots/${seg(id)}`, { method: "DELETE" });
}

export function pauseBot(id: string): Promise<{ bot: BotNode }> {
  return api<{ bot: BotNode }>(`${WENYU_API}/bots/${seg(id)}/pause`, { method: "POST" });
}

export function resumeBot(id: string): Promise<{ bot: BotNode }> {
  return api<{ bot: BotNode }>(`${WENYU_API}/bots/${seg(id)}/resume`, { method: "POST" });
}

/* ---------------- Chats / Messages ---------------- */

export function getChats(botId: string): Promise<{ chats: ChatBrief[] }> {
  return api<{ chats: ChatBrief[] }>(`${WENYU_API}/bots/${seg(botId)}/chats`);
}

export function createChat(botId: string, title?: string): Promise<{ chat: ChatBrief }> {
  return api<{ chat: ChatBrief }>(
    `${WENYU_API}/bots/${seg(botId)}/chats`,
    bodyInit("POST", title !== undefined ? { title } : {}),
  );
}

export function getChat(chatId: string): Promise<{ chat: ChatBrief; bot: BotNode }> {
  return api<{ chat: ChatBrief; bot: BotNode }>(`${WENYU_API}/chats/${seg(chatId)}`);
}

export function updateChat(chatId: string, patch: { title?: string }): Promise<{ chat: ChatBrief }> {
  return api<{ chat: ChatBrief }>(`${WENYU_API}/chats/${seg(chatId)}`, bodyInit("PATCH", patch));
}

export function deleteChat(chatId: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`${WENYU_API}/chats/${seg(chatId)}`, { method: "DELETE" });
}

export function markRead(chatId: string, seqNo?: number): Promise<{ chat: ChatBrief }> {
  return api<{ chat: ChatBrief }>(
    `${WENYU_API}/chats/${seg(chatId)}/read`,
    bodyInit("POST", seqNo !== undefined ? { seq: seqNo } : {}),
  );
}

export function getMessages(
  chatId: string,
  opts?: { before?: number; limit?: number },
): Promise<{ messages: ChatMessage[]; hasMore: boolean }> {
  const query = qs({ before: opts?.before, limit: opts?.limit });
  return api<{ messages: ChatMessage[]; hasMore: boolean }>(`${WENYU_API}/chats/${seg(chatId)}/messages${query}`);
}

export function postMessage(chatId: string, body: PostMessageBody): Promise<PostMessageResponse> {
  return api<PostMessageResponse>(`${WENYU_API}/chats/${seg(chatId)}/messages`, bodyInit("POST", body));
}

/** GET /messages/{id}（单条消息） */
export function getMessage(id: string): Promise<{ message: ChatMessage }> {
  return api<{ message: ChatMessage }>(`${WENYU_API}/messages/${seg(id)}`);
}

/* ---------------- Projects ---------------- */

export function getProjects(): Promise<{ projects: ProjectNode[] }> {
  return api<{ projects: ProjectNode[] }>(`${WENYU_API}/projects`);
}

export function createProject(input: CreateProjectInput): Promise<{ project: ProjectNode }> {
  return api<{ project: ProjectNode }>(`${WENYU_API}/projects`, bodyInit("POST", input));
}

export function updateProject(id: string, patch: UpdateProjectInput): Promise<{ project: ProjectNode }> {
  return api<{ project: ProjectNode }>(`${WENYU_API}/projects/${seg(id)}`, bodyInit("PATCH", patch));
}

export function deleteProject(id: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`${WENYU_API}/projects/${seg(id)}`, { method: "DELETE" });
}

/* ---------------- Workspaces ---------------- */

export function getWorkspaces(): Promise<{ workspaces: WorkspaceBrief[] }> {
  return api<{ workspaces: WorkspaceBrief[] }>(`${WENYU_API}/workspaces`);
}

export function createWorkspace(input: CreateWorkspaceInput): Promise<{ workspace: WorkspaceBrief }> {
  return api<{ workspace: WorkspaceBrief }>(`${WENYU_API}/workspaces`, bodyInit("POST", input));
}

export function updateWorkspace(id: string, patch: UpdateWorkspaceInput): Promise<{ workspace: WorkspaceBrief }> {
  return api<{ workspace: WorkspaceBrief }>(`${WENYU_API}/workspaces/${seg(id)}`, bodyInit("PATCH", patch));
}

/** DELETE /workspaces/{id}；`simulateError` 为 true 时在请求体里带 `{simulateError:true}`。 */
export function deleteWorkspace(id: string, simulateError?: boolean): Promise<{ workspace: WorkspaceBrief }> {
  const init: RequestInit = { method: "DELETE" };
  if (simulateError) init.body = JSON.stringify({ simulateError: true });
  return api<{ workspace: WorkspaceBrief }>(`${WENYU_API}/workspaces/${seg(id)}`, init);
}

export function retryDeleteWorkspace(id: string): Promise<{ workspace: WorkspaceBrief }> {
  return api<{ workspace: WorkspaceBrief }>(`${WENYU_API}/workspaces/${seg(id)}/retry-delete`, { method: "POST" });
}

export function bindWorkspace(botId: string, workspaceId: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`${WENYU_API}/bots/${seg(botId)}/workspaces`, bodyInit("POST", { workspaceId }));
}

export function unbindWorkspace(botId: string, workspaceId: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`${WENYU_API}/bots/${seg(botId)}/workspaces/${seg(workspaceId)}`, { method: "DELETE" });
}

/* ---------------- Search ---------------- */

export function search(q: string): Promise<SearchResponse> {
  return api<SearchResponse>(`${WENYU_API}/search${qs({ q })}`);
}

/* ---------------- Needs ---------------- */

export function getNeeds(status?: string): Promise<NeedsResponse> {
  return api<NeedsResponse>(`${WENYU_API}/needs${qs({ status })}`);
}

export function answerNeed(id: string, body: NeedAnswerBody): Promise<{ need: NeedView; applied: boolean; reason?: string }> {
  return api<{ need: NeedView; applied: boolean; reason?: string }>(
    `${WENYU_API}/needs/${seg(id)}/answer`,
    bodyInit("POST", body),
  );
}

export function denyNeed(id: string, reason: string | { reason?: string }): Promise<{ need: NeedView }> {
  const body = typeof reason === "string" ? { reason } : (reason ?? {});
  return api<{ need: NeedView }>(`${WENYU_API}/needs/${seg(id)}/deny`, bodyInit("POST", body));
}

export function dismissNeed(id: string): Promise<{ need: NeedView }> {
  return api<{ need: NeedView }>(`${WENYU_API}/needs/${seg(id)}/dismiss`, { method: "POST" });
}

/* ---------------- Items ---------------- */

export function getItems(opts?: { botId?: string; status?: string }): Promise<{ items: ItemView[] }> {
  return api<{ items: ItemView[] }>(`${WENYU_API}/items${qs({ botId: opts?.botId, status: opts?.status })}`);
}

export function getItem(uid: string): Promise<{ item: ItemView; events: unknown[] }> {
  return api<{ item: ItemView; events: unknown[] }>(`${WENYU_API}/items/${seg(uid)}`);
}

/* ---------------- Runs / Tasks ---------------- */

export function getRuns(opts?: { status?: string; limit?: number }): Promise<{ runs: RunView[] }> {
  return api<{ runs: RunView[] }>(`${WENYU_API}/runs${qs({ status: opts?.status, limit: opts?.limit })}`);
}

export function getRun(id: string): Promise<RunDetailResponse> {
  return api<RunDetailResponse>(`${WENYU_API}/runs/${seg(id)}`);
}

export function createRun(body: CreateRunInput): Promise<{ run: RunView; tasks: TaskView[]; needs: NeedView[] }> {
  return api<{ run: RunView; tasks: TaskView[]; needs: NeedView[] }>(`${WENYU_API}/runs`, bodyInit("POST", body));
}

export function cancelRun(id: string, reason?: string): Promise<{ run: RunView }> {
  return api<{ run: RunView }>(`${WENYU_API}/runs/${seg(id)}/cancel`, bodyInit("POST", reason ? { reason } : {}));
}

export function approvePlan(runId: string, edits?: unknown): Promise<{ run: RunView }> {
  return api<{ run: RunView }>(
    `${WENYU_API}/runs/${seg(runId)}/plan/approve`,
    bodyInit("POST", edits !== undefined ? { edits } : {}),
  );
}

export function rejectPlan(runId: string, reason?: string): Promise<{ run: RunView }> {
  return api<{ run: RunView }>(
    `${WENYU_API}/runs/${seg(runId)}/plan/reject`,
    bodyInit("POST", reason ? { reason } : {}),
  );
}

export function getTask(id: string): Promise<TaskDetailResponse> {
  return api<TaskDetailResponse>(`${WENYU_API}/tasks/${seg(id)}`);
}

export function retryTask(id: string, body?: RetryTaskBody): Promise<{ task: TaskView; dispatch?: DispatchView }> {
  return api<{ task: TaskView; dispatch?: DispatchView }>(
    `${WENYU_API}/tasks/${seg(id)}/retry`,
    bodyInit("POST", body ?? {}),
  );
}

export function cancelTask(id: string, reason?: string): Promise<{ task: TaskView }> {
  return api<{ task: TaskView }>(`${WENYU_API}/tasks/${seg(id)}/cancel`, bodyInit("POST", reason ? { reason } : {}));
}

/* ---------------- Doctor / Settings ---------------- */

export function getDoctor(): Promise<DoctorResponse> {
  return api<DoctorResponse>(`${WENYU_API}/doctor`);
}

export function getSettings(): Promise<{ settings: BotSettings }> {
  return api<{ settings: BotSettings }>(`${WENYU_API}/settings`);
}

export function patchSettings(patch: Partial<BotSettings>): Promise<{ settings: BotSettings }> {
  return api<{ settings: BotSettings }>(`${WENYU_API}/settings`, bodyInit("PATCH", patch));
}

/* ---------------- Secrets ---------------- */

export function getSecrets(botId?: string): Promise<{ secrets: SecretView[] }> {
  return api<{ secrets: SecretView[] }>(`${WENYU_API}/secrets${qs({ botId })}`);
}

export function createSecret(body: CreateSecretInput): Promise<{ secret: SecretView }> {
  return api<{ secret: SecretView }>(`${WENYU_API}/secrets`, bodyInit("POST", body));
}

export function updateSecret(id: string, body: UpdateSecretInput): Promise<{ secret: SecretView }> {
  return api<{ secret: SecretView }>(`${WENYU_API}/secrets/${seg(id)}`, bodyInit("PATCH", body));
}

export function deleteSecret(id: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`${WENYU_API}/secrets/${seg(id)}`, bodyInit("DELETE", { confirm: true }));
}

/* ---------------- Approval rules ---------------- */

export function getApprovalRules(botId?: string): Promise<{ rules: ApprovalRule[] }> {
  return api<{ rules: ApprovalRule[] }>(`${WENYU_API}/approvals/rules${qs({ botId })}`);
}

export function deleteApprovalRule(id: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`${WENYU_API}/approvals/rules/${seg(id)}`, { method: "DELETE" });
}

/* ---------------- Notify / Outbox ---------------- */

export function getNotifyChannels(): Promise<{ channels: NotifyChannel[] }> {
  return api<{ channels: NotifyChannel[] }>(`${WENYU_API}/notify/channels`);
}

export function putNotifyChannels(channels: NotifyChannel[]): Promise<{ channels: NotifyChannel[] }> {
  return api<{ channels: NotifyChannel[] }>(`${WENYU_API}/notify/channels`, bodyInit("PUT", { channels }));
}

export function testNotify(channelId?: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`${WENYU_API}/notify/test`, bodyInit("POST", channelId ? { channelId } : {}));
}

export function getOutbox(limit?: number): Promise<{ outbox: OutboxEntry[] }> {
  return api<{ outbox: OutboxEntry[] }>(`${WENYU_API}/notify/outbox${qs({ limit })}`);
}

/* ---------------- Security / Webhooks ---------------- */

export function getSecurityPolicy(): Promise<{ policy: SecurityPolicy }> {
  return api<{ policy: SecurityPolicy }>(`${WENYU_API}/security/policy`);
}

export function putSecurityPolicy(policy: SecurityPolicy): Promise<{ policy: SecurityPolicy }> {
  return api<{ policy: SecurityPolicy }>(`${WENYU_API}/security/policy`, bodyInit("PUT", policy));
}

export function getWebhooks(): Promise<{ webhooks: WebhookView[] }> {
  return api<{ webhooks: WebhookView[] }>(`${WENYU_API}/webhooks`);
}

export function createWebhook(body: CreateWebhookInput): Promise<{ webhook: WebhookView; secret?: string }> {
  return api<{ webhook: WebhookView; secret?: string }>(`${WENYU_API}/webhooks`, bodyInit("POST", body));
}

export function deleteWebhook(id: string): Promise<{ ok: boolean }> {
  return api<{ ok: boolean }>(`${WENYU_API}/webhooks/${seg(id)}`, { method: "DELETE" });
}

/* ---------------- 聚合导出（便于 `import { wenyuApi }`） ---------------- */

export const wenyuApi = {
  sidebar,
  getBots,
  getBot,
  createBot,
  updateBot,
  deleteBot,
  pauseBot,
  resumeBot,
  getChats,
  createChat,
  getChat,
  updateChat,
  deleteChat,
  markRead,
  getMessages,
  postMessage,
  getMessage,
  getProjects,
  createProject,
  updateProject,
  deleteProject,
  getWorkspaces,
  createWorkspace,
  updateWorkspace,
  deleteWorkspace,
  retryDeleteWorkspace,
  bindWorkspace,
  unbindWorkspace,
  search,
  getNeeds,
  answerNeed,
  denyNeed,
  dismissNeed,
  getItems,
  getItem,
  getRuns,
  getRun,
  createRun,
  cancelRun,
  approvePlan,
  rejectPlan,
  getTask,
  retryTask,
  cancelTask,
  getDoctor,
  getSettings,
  patchSettings,
  getSecrets,
  createSecret,
  updateSecret,
  deleteSecret,
  getApprovalRules,
  deleteApprovalRule,
  getNotifyChannels,
  putNotifyChannels,
  testNotify,
  getOutbox,
  getSecurityPolicy,
  putSecurityPolicy,
  getWebhooks,
  createWebhook,
  deleteWebhook,
};

export { ApiRequestError, errorMessage };
