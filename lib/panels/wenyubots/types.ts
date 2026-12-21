/**
 * WENYU Bots 前端 DTO 与状态类型（与 WENYU-CONTRACT §2.4–2.7 / §3.1 对齐，camelCase JSON）。
 * 纯类型与常量，无运行时副作用。
 */

export const WENYU_PLUGIN_ID = "wenyu-bots";

/* ---------------- 可枚举状态 ---------------- */

export type BotStatus = "idle" | "working" | "needs_you" | "error" | "paused";

export type WorkspaceStatus = "active" | "deleting" | "delete_failed" | "offline" | "deleted";

export type NeedKind = "permission" | "question" | "gate" | "plan_approval" | "error_escalation" | "merge_conflict" | (string & {});

export type NeedPriority = "normal" | "high" | "urgent" | (string & {});

export type NeedStatus = "pending" | "answered" | "denied" | "expired" | "dismissed" | "superseded" | (string & {});

export type RunStatus =
  | "planning"
  | "awaiting_plan"
  | "running"
  | "integrating"
  | "completed"
  | "partial_failed"
  | "failed"
  | "cancelled"
  | (string & {});

export type TaskStatus = "pending" | "ready" | "dispatched" | "completed" | "failed" | "blocked" | (string & {});

export type DispatchStatus =
  | "queued"
  | "starting"
  | "running"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "lost"
  | (string & {});

export type ItemStatus = "planned" | "working" | "waiting" | "needs_you" | "done" | "canceled" | (string & {});

export type ChatRole = "user" | "bot" | "system" | "worker" | (string & {});

export type AgentId = "claude" | "codex" | "shell" | (string & {});

/* ---------------- Sidebar 快照 ---------------- */

export interface Counts {
  needsYou: number;
  unread: number;
  working: number;
}

export interface ChatBrief {
  id: string;
  title: string;
  home?: boolean;
  lastText?: string;
  lastActivityAt?: string;
  unreadCount: number;
  activeRunId?: string;
}

export interface WorkspaceError {
  code: string;
  message: string;
  at?: string;
}

export interface WorkspaceBrief {
  id: string;
  name: string;
  projectId: string;
  projectAbbr: string;
  color?: string;
  status: WorkspaceStatus;
  activeDispatches: number;
  lastActivityAt?: string;
  hostId?: string;
  hostName?: string;
  hostOfflineLabel?: string;
  error?: WorkspaceError | null;
  /** 详情视图可选字段 */
  path?: string;
  branch?: string;
  baseBranch?: string;
  isWorktree?: boolean;
}

export interface HostRef {
  id: string;
  name?: string;
  online?: boolean;
  offlineLabel?: string;
}

export interface ProjectNode {
  id: string;
  name: string;
  abbr: string;
  color?: string;
  description?: string;
  workspaces: WorkspaceBrief[];
  hosts: HostRef[];
}

export interface BotNode {
  id: string;
  name: string;
  avatar?: string;
  color?: string;
  agent: AgentId;
  model?: string;
  reasoningEffort?: string;
  specialty?: string;
  status: BotStatus;
  runningDispatches: number;
  pendingNeedsYou: number;
  unread: number;
  paused?: boolean;
  lastActivityAt?: string;
  lastPreview?: string;
  chats: ChatBrief[];
  workspaces: WorkspaceBrief[];
  /** 编辑/详情接口可能返回的附加字段 */
  soulMd?: string;
  memoryMd?: string;
  sortOrder?: number;
  createdAt?: string;
  updatedAt?: string;
  archivedAt?: string | null;
}

export interface SidebarSnapshot {
  seq: number;
  serverTime: string;
  counts: Counts;
  bots: BotNode[];
  projects: ProjectNode[];
}

/* ---------------- Needs ---------------- */

export interface NeedOption {
  value: string;
  label: string;
}

export interface NeedView {
  id: string;
  botId: string;
  chatId?: string;
  runId?: string;
  taskId?: string;
  dispatchId?: string;
  itemId?: string;
  kind: NeedKind;
  title: string;
  question: string;
  body?: string;
  options?: NeedOption[] | null;
  priority: NeedPriority;
  risk?: string;
  status: NeedStatus;
  answer?: unknown;
  ruleId?: string;
  createdAt: string;
  expiresAt?: string;
  resolvedAt?: string;
}

export interface NeedAnswerBody {
  choice?: string;
  text?: string;
  reason?: string;
  remember?: boolean | string | { scope?: string; ttlMs?: number; maxUses?: number };
}

export interface NeedsResponse {
  needs: NeedView[];
  counts?: {
    byBot?: Record<string, number>;
    byRun?: Record<string, number>;
  };
}

/* ---------------- 消息 / 运行 / 任务 / 派发 ---------------- */

export interface ChatMessage {
  seq: number;
  id: string;
  chatId: string;
  role: ChatRole;
  kind: string;
  priority?: string;
  text: string;
  payload?: Record<string, unknown> | null;
  runId?: string;
  taskId?: string;
  dispatchId?: string;
  clientMsgId?: string;
  createdAt: string;
  /** 前端乐观状态（服务端不会返回） */
  pending?: boolean;
  failed?: boolean;
}

export interface PlanTask {
  key?: string;
  title: string;
  spec?: string;
  role?: string;
  dependsOn?: string[];
  onDepFail?: string;
  acceptance?: string;
  verifyCmd?: string;
  timeoutMs?: number;
  worktree?: boolean;
}

export interface PlanSpec {
  tasks: PlanTask[];
}

export interface RunView {
  id: string;
  chatId: string;
  botId: string;
  objective: string;
  status: RunStatus;
  plan?: PlanSpec | null;
  planJson?: string;
  resultMd?: string;
  maxWorkers?: number;
  budget?: Record<string, unknown> | null;
  error?: string;
  rev?: number;
  createdAt?: string;
  startedAt?: string;
  endedAt?: string;
}

export interface TaskView {
  id: string;
  runId: string;
  parentId?: string;
  title: string;
  spec?: string;
  role?: string;
  deps?: string[];
  onDepFail?: string;
  verify?: string;
  acceptance?: string;
  timeoutMs?: number;
  status: TaskStatus;
  cancelRequested?: boolean;
  attempt: number;
  maxAttempts: number;
  resultSummary?: string;
  errorCode?: string;
  errorMsg?: string;
  retryAt?: string;
  updatedAt?: string;
  endedAt?: string;
  createdAt?: string;
}

export interface DispatchView {
  id: string;
  runId: string;
  taskId: string;
  attempt: number;
  retryOf?: string;
  status: DispatchStatus;
  runtime?: string;
  agent?: string;
  model?: string;
  workspaceId?: string;
  spec?: string;
  sessionId?: string;
  usage?: Record<string, unknown> | null;
  log?: string;
  worktree?: string;
  keepOpen?: boolean;
  errorCode?: string;
  errorMsg?: string;
  exitCode?: number;
  report?: Record<string, unknown> | null;
  logBytes?: number;
  lastHeartbeatAt?: string;
  queuedAt?: string;
  startedAt?: string;
  endedAt?: string;
  pid?: number;
}

export interface RunDetailResponse {
  run: RunView;
  tasks: TaskView[];
  dispatches: DispatchView[];
  needs: NeedView[];
}

export interface TaskDetailResponse {
  task: TaskView;
  dispatches: DispatchView[];
  needs: NeedView[];
  logTail?: string;
}

/* ---------------- Items / 安全 / 通知 / 设置 ---------------- */

export interface ItemView {
  uid: string;
  number: number;
  ownerBotId?: string;
  chatId?: string;
  title: string;
  description?: string;
  doneMeans?: string;
  status: ItemStatus;
  resumeStatus?: string;
  closeNote?: string;
  version?: number;
  lastActivityAt?: string;
  createdAt?: string;
  updatedAt?: string;
  closedAt?: string;
}

export interface ApprovalRule {
  id: string;
  ownerId?: string;
  botId?: string;
  hostId?: string;
  workspaceId?: string;
  kind: string;
  pattern?: string[] | string;
  patternHash?: string;
  risk?: string;
  ttlMs?: number;
  maxUses?: number;
  uses?: number;
  createdBy?: string;
  createdAt?: string;
  expiresAt?: string;
  revokedAt?: string;
  lastUsedAt?: string;
}

export interface SecretView {
  id: string;
  botId?: string;
  name: string;
  provider?: string;
  hint: string;
  hasValue: boolean;
  createdAt?: string;
  updatedAt?: string;
  lastUsedAt?: string;
}

export interface AgentInfo {
  id: string;
  installed: boolean;
  path: string;
  version?: string;
  error?: string;
}

export interface DoctorResponse {
  agents: AgentInfo[];
  node?: unknown;
}

export type RequirePlanApproval = "auto" | "always" | "never" | (string & {});

export interface BotSettings {
  maxWorkers: number;
  maxAttempts: number;
  taskTimeoutMs: number;
  heartbeatTimeoutMs: number;
  requirePlanApproval: RequirePlanApproval;
  browserNotifyDefault: boolean;
  retentionDays: number;
}

export interface NotifyChannel {
  id?: string;
  name: string;
  type: "browser" | "webhook" | (string & {});
  url?: string;
  secret?: string;
  events?: string[];
  enabled?: boolean;
}

export interface OutboxEntry {
  id: string;
  dedupeKey?: string;
  event: string;
  priority?: string;
  payload?: Record<string, unknown> | null;
  status?: string;
  attempts?: number;
  lastError?: string;
  nextTryAt?: string;
  createdAt?: string;
  sentAt?: string;
}

export interface SecurityPolicy {
  defaultMode: "safe" | "yolo" | (string & {});
  egressAllowlist: string[];
  hostExecEnabled: boolean;
}

export interface WebhookView {
  id: string;
  botId?: string;
  chatId?: string;
  template?: string;
  secret?: string;
  createdAt?: string;
}

/* ---------------- 搜索 ---------------- */

export interface SearchResponse {
  query: string;
  bots: Array<{ id: string; name: string }>;
  chats: Array<{ id: string; botId: string; title: string }>;
  projects: Array<{ id: string; name: string; abbr: string }>;
  workspaces: Array<{ id: string; name: string; projectId: string }>;
  messages: Array<{ seq: number; id: string; chatId: string; body: string; createdAt: string }>;
}

/* ---------------- 输入体 ---------------- */

export interface CreateBotInput {
  name: string;
  agent?: AgentId;
  model?: string;
  avatar?: string;
  color?: string;
  specialty?: string;
  reasoningEffort?: string;
  soulMd?: string;
  memoryMd?: string;
}

export interface UpdateBotInput {
  name?: string;
  agent?: AgentId;
  model?: string;
  reasoningEffort?: string;
  specialty?: string;
  avatar?: string;
  color?: string;
  soulMd?: string;
  memoryMd?: string;
  paused?: boolean;
  sortOrder?: number;
}

export interface CreateProjectInput {
  name: string;
  abbr?: string;
  color?: string;
  description?: string;
}

export interface UpdateProjectInput {
  name?: string;
  abbr?: string;
  color?: string;
  description?: string;
}

export interface CreateWorkspaceInput {
  projectId: string;
  name?: string;
  path: string;
  hostId?: string;
  branch?: string;
  baseBranch?: string;
}

export interface UpdateWorkspaceInput {
  name?: string;
  branch?: string;
}

export interface PostMessageBody {
  text: string;
  clientMsgId?: string;
  mode?: string;
  autoRun?: boolean;
}

export interface PostMessageResponse {
  message: ChatMessage;
  duplicate?: boolean;
  run?: RunView;
}

export interface CreateRunInput {
  chatId: string;
  message?: string;
  objective?: string;
  planMode?: "auto" | "single" | "template";
  plan?: PlanSpec;
  maxWorkers?: number;
  autoApprove?: boolean;
}

export interface RetryTaskBody {
  mode?: "retry" | "edit";
  spec?: string;
  note?: string;
}

export interface CreateSecretInput {
  botId?: string;
  name: string;
  provider?: string;
  value: string;
}

export interface UpdateSecretInput {
  value?: string;
  keepSecret?: boolean;
}

export interface CreateWebhookInput {
  botId?: string;
  chatId?: string;
  template?: string;
}

/* ---------------- 事件 ---------------- */

export type WenyuEventKind =
  | "snapshot"
  | "resync"
  | "bot.updated"
  | "chat.updated"
  | "message.created"
  | "workspace.updated"
  | "run.updated"
  | "task.updated"
  | "dispatch.updated"
  | "needs.updated"
  | "notify"
  | "heartbeat"
  | (string & {});

export interface WenyuEvent {
  seq: number;
  ts: string;
  kind: WenyuEventKind;
  botId?: string;
  chatId?: string;
  runId?: string;
  itemId?: string;
  payload?: Record<string, unknown>;
}

/* ---------------- Store 状态 ---------------- */

export type WenyuConnection = "idle" | "connecting" | "live" | "polling" | "offline" | "disabled" | "restoring";

export type MainTab = "chat" | "needs" | "settings" | "workspace";

export interface WenyuSelection {
  botId: string | null;
  chatId: string | null;
  workspaceId: string | null;
  mainTab: MainTab;
}

export interface WenyuChatState {
  chatId: string | null;
  messages: ChatMessage[];
  hasMore: boolean;
  loadingOlder: boolean;
  sending: boolean;
  run: RunView | null;
  tasks: TaskView[];
}

export interface WenyuState {
  connection: WenyuConnection;
  seq: number;
  lastEventAt: number;
  lastSyncAt: number;
  snapshot: SidebarSnapshot | null;
  needs: NeedView[];
  selection: WenyuSelection;
  chat: WenyuChatState;
  error: string | null;
  /** 降级为轮询时为 true */
  stale: boolean;
  /** GET /doctor 探测结果（loadAgents 填充） */
  agents: AgentInfo[];
  /** GET/PATCH /settings 结果（saveSettings / loadSettings 填充） */
  settings: BotSettings | null;
}

export interface WenyuFocus {
  tab?: "chat" | "needs" | "settings";
  botId?: string;
  chatId?: string;
}

export type LeftFilter = "all" | "needs" | "working";

export interface LeftRowBuildOptions {
  query: string;
  collapsedBots: Record<string, boolean>;
  collapsedProjects: Record<string, boolean>;
  filter: LeftFilter;
  /** 可选：用于标记 active 行（W08 可传 selection） */
  selection?: Partial<WenyuSelection> | null;
  activeBotId?: string | null;
  activeChatId?: string | null;
  activeWorkspaceId?: string | null;
}

export interface LeftSectionRow {
  kind: "section";
  id: "bots" | "projects";
  label: string;
}

export interface LeftBotRow {
  kind: "bot";
  id: string;
  bot: BotNode;
  active: boolean;
  collapsed: boolean;
  needsCount: number;
  unread: number;
  status: BotStatus;
}

export interface LeftChatRow {
  kind: "chat";
  id: string;
  botId: string;
  chat: ChatBrief;
  active: boolean;
}

export interface LeftAddChatRow {
  kind: "add-chat";
  id: string;
  botId: string;
}

export interface LeftWorkspaceRow {
  kind: "workspace";
  id: string;
  botId: string;
  ws: WorkspaceBrief;
  active: boolean;
}

export interface LeftProjectRow {
  kind: "project";
  id: string;
  project: ProjectNode;
  collapsed: boolean;
  active: boolean;
}

export interface LeftProjectWorkspaceRow {
  kind: "project-ws";
  id: string;
  projectId: string;
  ws: WorkspaceBrief;
  active: boolean;
}

export interface LeftEmptyRow {
  kind: "empty";
  id: string;
  text: string;
  action?: "new-bot";
}

export type LeftRow =
  | LeftSectionRow
  | LeftBotRow
  | LeftChatRow
  | LeftAddChatRow
  | LeftWorkspaceRow
  | LeftProjectRow
  | LeftProjectWorkspaceRow
  | LeftEmptyRow;
