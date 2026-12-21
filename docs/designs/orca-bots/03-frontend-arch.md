# 03 前端组件架构（native 面板组件树、状态管理、SSE/轮询、复用 useUiPref/Toast/Hub/命令面板、虚拟化）

> 视角 03 / 10，只写设计、不改代码。产品范围以 01 为准，像素与逐元素交互以 02 为准，后端协议以 04 为准，执行语义以 07 为准，数据表以 05 为准。本文给出 **`OrcaBotsPanel`（native 面板）** 的前端实现蓝图：组件树、模块边界、状态仓库、SSE + 轮询兜底、偏好持久化、Hub/命令面板/Toast/终端联动、长列表策略、宿主要新增的前端能力与验收点。

## 1. 目标与范围

- **交付形态**：内置 native 插件 `orca-bots` 的前端面板组件 `OrcaBotsPanel`（入口映射 `NATIVE_PANELS.OrcaBotsPanel`），运行在宿主 SPA 的严格 CSP（`script-src 'self'`、`img-src 'self' data: blob:`）下，不引入新 npm 依赖。
- **负责**：面板内布局骨架（左树 Bots+项目 / 右主区聊天·工作区·Needs-you）、状态与数据流、`/api/plugins/orca-bots/api/*` 调用、`GET /events` SSE 消费与轮询兜底、发送/审批/重试等写操作与乐观更新、偏好键设计、Toast/浏览器通知、Hub 卡片/命令面板/顶栏铃铛接入、长列表与性能、`data-testid` 约定。
- **不负责**：左栏像素级样式与文案（02）、Go handler 与事件总线实现（04/07）、建表与保留（05）、agent 进程协议（06）、权限白名单与注入防护策略（08）、verify 脚本全文（10）。
- **硬约束**：不修改宿主既有 `Sidebar`（主机列表）与终端工作区；面板切走会被卸载（见 §2.1），因此会话状态与 SSE 必须放在**模块级单例**而非组件 state；`settings.ui` 有 16KB 上限（`internal/api/settings.go` L11 `maxSettingsBodyBytes`），只存小偏好，不存实体数据。

## 2. 现状分析（真实路径与符号）

### 2.1 面板挂载链路（已核实）

| 环节 | 文件/符号 | 现状与对设计的影响 |
| --- | --- | --- |
| 视图 key | `components/layout/ConsoleShell.tsx` `ViewKey`(L83)、`pluginPanelViewKey`(L125)、`parsePluginPanelView`(L128)、`isViewKey`(L136) | 动态视图 key 为 `plugin-panel:<pluginId>:<panelId>`，本插件即 `plugin-panel:orca-bots:orca-bots`；`lastView` 恢复（L748–785）已支持并会校验面板存在 |
| 贡献加载 | `ConsoleShell.tsx` `fetchPluginPanels`(L729)：`GET /api/plugins/contributions`；监听 `PLUGINS_CHANGED_EVENT` | 启用/禁用插件后导航与 Hub 自动刷新，面板无需自注册导航 |
| 面板渲染 | `ConsoleShell.tsx` L1618–1641：`{pluginPanelMatch && activePluginPanel && (<div data-testid="view-plugin-orca-bots"><PluginPanelHost …/></div>)}`；`key={pluginPanelViewKey(...)}` | **条件渲染**：切到其他视图即卸载；再次进入以同 key 重新挂载。终端视图是常驻 CSS 隐藏（L1478–1507），面板不是 |
| 宿主分发 | `components/plugins/PluginPanelHost.tsx` L29–73：`type==="native"` → `getNativePanel(entry)` → `<Native pluginId panelId hosts hostId onNotify onOpenPluginPanel />` | native 未收到 `onNavigate` 与 `title`（仅 iframe 分支传）；需要增补（§4） |
| 组件映射 | `components/plugins/nativePanels.tsx` `NativePanelProps`(L18–25)、`lazyNative`(L40–59)、`NATIVE_PANELS`(L65–111)、`getNativePanel`(L117) | 新增加一行即可获得 `React.lazy` + `Suspense` + 加载失败占位；`NativePanelProps` 是所有内置面板的公共契约 |
| iframe 路线 | `components/plugins/PluginFrame.tsx` L35–66、L125–180：`sandbox` iframe + `nebula:init/notify/navigate` postMessage；`docs/PLUGIN-SDK.md` §4 | 只能加载插件静态 HTML、不能复用宿主组件/Toast 按钮/事件，且与宿主存储隔离；本功能强依赖宿主主区（聊天/终端/文件），**选 native**；仅保留协议边界以便将来外置 |

### 2.2 可复用的既有前端基元

| 能力 | 现有实现（路径/符号） | 本设计如何复用 |
| --- | --- | --- |
| 外部状态仓库 | `lib/ui-prefs.ts` L230–284（模块级 snapshot + `useSyncExternalStore`）；`components/terminal/TerminalChrome.ts` `useTerminalLayout`(L309)；`components/terminal/TerminalAppearance.ts` `useTerminalAppearance`(L1003)；`components/common/ContextMenu.tsx` `ContextMenuHost`(L738) | 无 zustand/redux/react-query（`package.json` 已核实）。沿用同一模式：`lib/panels/orcabots/store.ts` 模块级 store + `useSyncExternalStore`，可在 `CommandPalette`/`TopBar` 中不 import 面板 UI 即读取 |
| UI 偏好 | `lib/ui-prefs.ts` `useUiPref<T>(path, fallback)`(L271)、`ensureUiPrefsLoaded`(L150)、`flushUiPrefsSave`(L257)；`ConsoleShell.tsx` L749 启动竞速加载、L809 `pagehide` 落盘；`docs/GO-hub.md` §4 | `panelTabs.orca-bots`、`orcaBots.selection`、`orcaBots.leftWidth`、`orcaBots.collapsed`、`orcaBots.browserNotify`；每次只提交点分路径，模块自动整体 PATCH `{ui}` |
| Toast | `sonner`；`ConsoleShell.tsx` `notifyFromPanel`(L1037) 通过 `onNotify(msg,type)` 传给 native 面板；`<Toaster>`(L1780) | 一般提示走 `onNotify`，需要 action/去重 id 时面板内直接 `toast`（同一单例 Toaster） |
| 浏览器通知 | `components/panels/monitor/MonitorCenterPanel.tsx` L204–205（`new Notification`）、L275–286（权限申请 + 不可用提示） | SSE `notify` / `needs.created` 时弹 Toast + 可选系统通知；权限只在用户点「启用浏览器通知」时申请 |
| 命令面板 | `components/CommandPalette.tsx` `PaletteItem`(L79–98)、`loadData`(L282–290，`Promise.allSettled` 拉 hosts/snippets/contributions)、`groups` useMemo(L390–533)、`onNavigate`(L71) | 打开面板时追加一个静默请求 `GET /api/plugins/orca-bots/api/sidebar?lite=1`，生成「Bots」分组；`run` 内 `requestBotsFocus(...)` + `navigate("plugin-panel:orca-bots:orca-bots")` |
| 功能大全 Hub | `components/hub/HubView.tsx` `pluginPanelToCard`(L246)、`PLUGIN_PANEL_DEFAULTS`(L203)、`ICON_MAP`(L215)、`DEFAULT_PINNED_KEYS`(L269)、`useUiPref("hub")`(L320) | 贡献 `panels[0]` 自动生成卡片 `hub-card-plugin-panel:orca-bots:orca-bots`；仅需补 `Bot` 图标与默认描述/配色（`verify-hub-ui.mjs` L395 断言卡片 ≥18，加一不破坏） |
| 流式消费 | `components/panels/software/install-stream.ts` `runInstallStream`(L25–140)：`fetch` + `body.getReader()` + 换行缓冲 NDJSON | `EventSource` 不可用（API Token 无法设头）时，用同构的 `fetchEventStream` 解析 SSE 帧；日志 tail 的 NDJSON 也复用其思路 |
| 轮询范式 | `MonitorCenterPanel.tsx` L242–262（`setInterval` + `document.visibilityState==="hidden"` 跳过）；`DockerManagerPanel.tsx` L634；`AuditLog.tsx` `pageSize`/offset 加载 | 轮询兜底、相对时间刷新、日志 tail 都沿用「隐藏页暂停 + 回前台补刷」 |
| 大列表 | 无 `@tanstack/react-virtual`/`react-window`；`AuditLog.tsx` L125 `pageSize=30` + 追加分页；`components/panels/ngstats/Tables.tsx` L109 `slice(0, limit)` + 「更多」；`ConsoleShell.tsx` 终端常驻挂载 | 分页 + 挂载上限为主，仅在确需时实现轻量窗口化（§3.7） |
| 状态点/动效 | `src/styles/globals.css` `.status-online/offline/unknown/connecting`(L271–282)、`pulse-ring`(L376)、`scrollbar-thin`(L352)；`lib/utils.ts` `formatRelativeTime`(L44) | 复用状态色点与细滚动条；旋转指示用 Tailwind `animate-spin` + `motion-reduce:animate-none` |
| 跨组件事件 | `lib/nebula-events.ts` `emitNavigate`(L41)、`emitOpenHost`(L46)、`emitSendCommand`(L62)；`ConsoleShell.tsx` `handleOpenHost`(L822) → `openTerminal`(L544，复用已连接标签) | 工作区「打开终端」用 `emitOpenHost(hostId)`；不新增全局状态同步机制 |
| 鉴权与 401 | `lib/api.ts` `api()`(L23，自动 `X-Requested-With`、401 派发 `nebula:unauthorized`)；`internal/api/auth_middleware.go` `csrfOK`(L82，GET 免检) | `EventSource` 同源自动带 Cookie，GET 免 CSRF；API Token 场景降级为轮询 |

### 2.3 缺口（本设计要补）

1. 无 SSE 客户端封装与「SSE 断开→轮询→恢复」状态机；`EventSource` 拿不到 HTTP 状态码，需独立探活。
2. 无面板级全局 store：需要在面板卸载后保留快照/选中/未读，且让 `TopBar` 铃铛与 `CommandPalette` 共享未处理数。
3. `NativePanelProps` 缺 `onNavigate`；`TopBar` 铃铛（`components/layout/TopBar.tsx` L279–281）是不可点击的 `div`；`HubView`/`ConsoleShell`/`CommandPalette` 的图标表都不含 `Bot`。
4. 宿主 CSP 无 Markdown 渲染库、禁止外链图片；消息正文需纯文本安全渲染（预格式 + 链接仅展示为文本/复制），禁止 `dangerouslySetInnerHTML`（同时规避 prompt injection 产出 HTML）。

## 3. 详细设计

### 3.1 组件树（挂载于 `view-plugin-orca-bots` 内，占满 `h-full min-h-0`）

```
OrcaBotsPanel                                   (唯一 export; props = NativePanelProps)
├─ BotsConnBanner            connection=offline|polling|disabled(409)|restoring(503) 顶部条
├─ div.orca-bots-shell  flex h-full min-h-0
│  ├─ BotsLeftPane  width=uiPref(320) [>1024px 内嵌可拖拽; <=1024px 抽屉, <=640px 主区全屏+返回]
│  │  ├─ BotsLeftHeader     标题「Bots」+ [新 Bot] + 折叠左栏按钮
│  │  ├─ BotsSearchBox      input[data-testid=bots-search]  本地 state，120ms 防抖；匹配 bot/chat/workspace/project
│  │  ├─ NeedsYouStrip      待处理 N 条 → 点击切到 NeedsView 或展开最高优先级卡片
│  │  ├─ BotsList (scroll, buildLeftRows 扁平行)
│  │  │  ├─ BotRow           avatar | name | StatusDot(working=spin) | 摘要+时间 | Badge(needs/unread)
│  │  │  │  ├─ ChatRow       Home 优先; unread 蓝点; 时间; "+ 新聊天" 末行
│  │  │  │  └─ WorkspaceRow  abbr(TC/NO) | name | 状态点/错误 Badge | host 标签 | 时间
│  │  └─ ProjectSection     ProjectRow(abbr, name, hosts 离线时长 「离线 22h」) + WorkspaceRow[]
│  ├─ BotsMainPane  flex-1 min-w-0  [panelTabs.orca-bots = chat|needs|settings]
│  │  ├─ ChatView (selection.chatId)
│  │  │  ├─ ChatHeader      bot 名/状态/agent/model; [打开工作区] [暂停/恢复] [⋯ 重命名/关闭聊天]
│  │  │  ├─ MessageList     虚拟窗口/上限 200; role: user|bot|result|system + approval 卡 + 错误卡
│  │  │  ├─ RunStrip        当前 run: 任务进度 x/y、失败数、[取消] [查看计划]
│  │  │  └─ MessageComposer textarea(Ctrl/Cmd+Enter 发送) + 选项 Popover(planFirst/maxWorkers/agent/permission) + [发送]
│  │  ├─ WorkspaceView (selection.workspaceId)  绑定信息(branch/path/host) + 任务/派发列表 + 日志 tail + [重试][取消][打开终端]
│  │  ├─ NeedsView          GET /needs?status=pending 过滤/按 bot 分组；行内 [允许][拒绝][回答] 打开 NeedDialog
│  │  └─ BotsSettingsView   runtime agent 探测摘要(06)、浏览器通知开关、连接状态/最近事件序号、新聊天默认值
│  ├─ BotDialog / ChatDialog / WorkspaceDialog / NeedDialog / RunPlanDialog   (Radix Dialog, components/ui/dialog)
│  └─ BotsToastsHost        仅承载带 action 的 toast 与 Notification 去重（普通提示走 onNotify）
```

移动端：≤1024px 左栏为覆盖式抽屉（复用 `ConsoleShell.tsx` L1655 移动端抽屉的 `fixed inset-0 z-[60]` 模式），选中条目后关闭；≤640px 主区全屏，头部显示「返回」按钮。

### 3.2 模块与文件清单

| 文件（新） | 职责 |
| --- | --- |
| `components/panels/orcabots/OrcaBotsPanel.tsx` | 顶层布局、抽屉/宽度、三栏切换、对话框宿主；默认导出 + 命名导出 `OrcaBotsPanel` 供 `nativePanels.tsx` |
| `components/panels/orcabots/BotsLeftPane.tsx` | 搜索、折叠、`buildLeftRows` 渲染、项目区；行组件 `BotRow/ChatRow/WorkspaceRow/ProjectRow` 同文件 + `React.memo` |
| `components/panels/orcabots/ChatView.tsx` | 聊天头部、消息列表、Run 进度、发送框（含乐观消息） |
| `components/panels/orcabots/MessageList.tsx` | 分页加载旧消息、自动贴底、窗口化、消息块渲染（纯文本） |
| `components/panels/orcabots/WorkspaceView.tsx` | 工作区任务/派发、日志 tail、重试/取消/打开终端/打开文件 |
| `components/panels/orcabots/NeedsView.tsx` + `NeedDialog.tsx` | Needs-you 列表与回答/拒绝/选择/计划审批表单 |
| `components/panels/orcabots/BotsSettingsView.tsx` + `CreateDialogs.tsx` | 设置页（通知权限、默认 agent/并发只读展示）、新建/编辑 Bot·聊天·工作区 |
| `components/panels/orcabots/types.ts` | DTO 与 `BotsState`、`BotsEvent` 类型（与 01/04/07 对齐） |
| `lib/panels/orcabots/api.ts` | 薄 API 封装：`botsApi.sidebar(q, etag)`、`getChat`、`postMessage`、`answerNeed`、`retryTask`、`openWorkspace`…；统一 `ApiError {status, code, message, details}`；对 304/409/503 结构化 |
| `lib/panels/orcabots/store.ts` | 模块级 store、`useBotsStore`、`ensureBotsSync`（引用计数）、`actions.*`、`applyBotsEvent`（纯函数）、`requestBotsFocus`、`__resetForTest` |
| `lib/panels/orcabots/sync.ts` | `EventSource` 生命周期、断线降级轮询、ETag、心跳看门狗、`fetchEventStream`（Token 兜底）、跨标签页通知去重 |
| `lib/panels/orcabots/tree.ts` | 纯函数 `buildLeftRows(snapshot, {query, collapsed, filter})`、`matchesQuery`、状态聚合（若后端未聚合时的兜底） |
| `lib/panels/orcabots/useWindowedRows.ts` | ~60 行轻量虚拟窗口 hook（仅当行数 > 200 启用，固定行高 + overscan） |
| `scripts/verify-orcabots-ui.mjs`（10 负责落地） | Playwright 验收，自动被 `verify-all.mjs` 发现（`verify-*.mjs`） |

### 3.3 状态模型与接口签名（草案）

```ts
// types.ts（节选；与 04 §3.8 / 01 §3.4 DTO 字段一致，camelCase，ISO-8601 UTC）
export interface SidebarSnapshot {
  seq: number;
  serverTime: string;
  bots: BotNode[];              // status: idle|working|needs_you|error|paused
  projects: ProjectNode[];      // 每项含 workspaces[] 与 hosts[{id,name,online,offlineLabel}]
  counts: { needsYou: number; unread: number; working: number };
}
export interface BotNode { id: string; name: string; avatar?: string; agent: string; model?: string; specialty?: string; status: BotStatus;
  runningDispatches: number; pendingNeedsYou: number; unread: number; paused?: boolean; lastActivityAt?: string;
  chats: ChatBrief[]; workspaces: WorkspaceBrief[]; }
export interface ChatBrief { id: string; title: string; home?: boolean; lastText?: string; lastActivityAt?: string; unreadCount: number; activeRunId?: string; }
export interface WorkspaceBrief { id: string; name: string; projectId: string; projectAbbr: string; color?: string; status: WorkspaceStatus;
  activeDispatches: number; lastActivityAt?: string; hostId?: string; hostName?: string; hostOfflineLabel?: string;
  error?: { code: string; message: string; at?: string }; }
export interface ProjectNode { id: string; name: string; abbr: string; color?: string; workspaces: WorkspaceBrief[]; hosts: HostRef[]; }
export interface NeedView { id: string; botId: string; chatId?: string; runId?: string; kind: "permission"|"question"|"gate"|"plan_approval"|"error_escalation"|"merge_conflict";
  priority: "normal"|"high"|"urgent"; question: string; options?: { value: string; label: string }[]; status: "pending"|"answered"|"denied"|"expired"; createdAt: string; }
export interface ChatMessage { id: string; chatId: string; role: "user"|"bot"|"system"|"worker"; kind?: string; text: string; runId?: string; clientMsgId?: string; createdAt: string; pending?: boolean; failed?: boolean; }
export type BotsEvent = { seq: number; event: "snapshot"|"bot.updated"|"chat.updated"|"message.created"|"workspace.updated"|"run.updated"|"task.updated"|"needs.updated"|"notify"; data: any };
```

```ts
// lib/panels/orcabots/store.ts —— 模块级单例，类似 lib/ui-prefs.ts
export interface BotsState {
  connection: "idle"|"connecting"|"live"|"polling"|"offline"|"disabled"|"restoring";
  seq: number; lastEventAt: number; lastSyncAt: number;
  snapshot: SidebarSnapshot | null;                       // 规范化的 bots/projects/workspaces 权威来源
  botsById: Record<string, BotNode>; workspacesById: Record<string, WorkspaceBrief>; projectsById: Record<string, ProjectNode>;
  needs: Record<string, NeedView>; needsOrder: string[];
  chat: { chatId: string | null; messages: ChatMessage[]; hasMore: boolean; loadingOlder: boolean; sending: boolean; streaming?: { msgId: string; buf: string } };
  selection: { botId?: string; chatId?: string; workspaceId?: string; mainTab: "chat"|"workspace"|"needs"|"settings" };
  leftWidth: number; collapsedBots: Record<string, boolean>; collapsedProjects: Record<string, boolean>;
  toastSeen: Record<string, number>;                      // dedupeKey -> ts（5 分钟 TTL，上限 200）
  pendingFocus?: BotsFocus;                               // 来自命令面板/铃铛/通知点击
}
export function subscribe(fn: () => void): () => void;
export function getSnapshot(): BotsState;
export function useBotsStore<T>(selector: (s: BotsState) => T): T;       // useSyncExternalStore + 浅比较缓存
export function ensureBotsSync(scope: "panel"|"badge"): () => void;      // 引用计数；panel 卸载后若有 badge 订阅则保持
export function requestBotsFocus(target: { botId?: string; chatId?: string; needId?: string; workspaceId?: string; filter?: "needsYou" }): void;
export function applyBotsEvent(state: BotsState, ev: BotsEvent): BotsState; // 纯函数，单测直接断言
export const actions: {
  refreshSidebar(opts?: { silent?: boolean }): Promise<void>;
  selectChat(botId: string, chatId: string): Promise<void>;     // 写 uiPref + 拉 /chats/{id}/messages
  selectWorkspace(workspaceId: string): Promise<void>;
  loadOlderMessages(): Promise<void>;
  sendMessage(chatId: string, text: string, options?: SendOptions): Promise<void>; // 乐观插入
  retryOptimistic(clientMsgId: string): Promise<void>;
  answerNeed(id: string, payload: { choice?: string; text?: string; remember?: boolean }): Promise<void>;
  denyNeed(id: string, reason: string): Promise<void>;
  cancelRun(runId: string): Promise<void>; retryTask(taskId: string, mode: "retry"|"edit", extra?: object): Promise<void>;
  createBot/CreateChat/CreateWorkspace/...: (...a: any[]) => Promise<void>;
  markRead(chatId: string): Promise<void>;                      // 乐观清零 unread，失败静默
};
export function __resetForTest(): void;
```

**设计要点**：
- 仓库只做「快照 + 局部补丁 + 拉取调度」，不承载业务规则；状态聚合以后端 `GET /sidebar` 为准（01 §3.3），前端仅在 SSE 补丁后按同一规则重算 `BotNode.status`（`pendingNeedsYou>0 → needs_you`，`runningDispatches>0 → working`，`failed` 24h 内 → `error`，`paused` 覆盖），保证徽标不滞后。
- **结构共享**：`applyBotsEvent` 仅替换受影响的 bot/chat/workspace 对象，行组件 `memo` 比较对象引用即可最小重渲染。
- **乐观发送**：`clientMsgId = crypto.randomUUID()` 生成 `pending:true` 消息；收到 `message.created` 且 `clientMsgId` 相同则原地替换；HTTP 202 返回的 `message.id` 也用于回填；失败标 `failed:true` 提供「重试」按钮（复用同一 `clientMsgId`，后端幂等 04 §3.8）。刷新页面后未确认的 pending 丢弃，以服务端为准。
- **选中项与偏好**：`selection` 只持久化 id（`uiPref("orcaBots.selection")`，≤200B）；挂载时用 `snapshot` 校验，失效则回退到第一个 bot 的 Home 聊天；`panelTabs.orca-bots` 枚举校验（同 `docs/GO-hub-panels.md` §2.1 模式）。`leftWidth` 拖动期间只改本地 state，`pointerup` 才写 `useUiPref("orcaBots.leftWidth", 320)`，避免 300ms 防抖窗口内反复整对象 PATCH。
- **`requestBotsFocus`**：命令面板先写入 `state.pendingFocus` 再 `navigate("plugin-panel:orca-bots:orca-bots")`；面板挂载 effect 消费一次并清空（等价于 Orca 的 `activateRailItem`）。

### 3.4 SSE、轮询与连接状态机

```
              ensureBotsSync() [panel 或 badge 订阅]
 idle ──▶ connecting ──GET /sidebar(If-None-Match)──▶ live (EventSource /events)
              │  ^                                    │  onerror / 心跳 45s 无任何帧
              │  │ EventSource onopen + 补拉 sidebar  ▼
              │  └──────────────── polling (每 5s GET /sidebar, If-None-Match → 304 零体)
              │                                         │ 连续失败 6 次 / 网络离线事件
              ▼                                         ▼
        disabled (409 插件禁用) / restoring (503 DB 恢复)      offline (指数退避 5→10→30s 探活 /health)
```

1. **首屏**：`ensureBotsSync` 计数 0→1 时 `GET /sidebar`（不带 ETag）；成功后保存 `seq/ETag` 到模块内存（不落 localStorage，避免大对象），立即创建 `new EventSource("/api/plugins/orca-bots/api/events")`（同源自动带 Cookie；GET 免 CSRF，见 `auth_middleware.go` L111–174）。事件自带 `id: seq`，浏览器重连自动发送 `Last-Event-ID`，后端回放缺口或推 `snapshot`（04 §3.7）。
2. **事件消费**（`sync.ts` 入队，50ms 合并一帧后交 `applyBotsEvent`）：

| 事件 | 本地处理 | UI 反馈 |
| --- | --- | --- |
| `snapshot` | 整体替换 `snapshot` 与索引，`seq` 对齐 | 无 |
| `bot.updated` / `chat.updated` / `workspace.updated` | 载荷含完整对象则替换；否则标脏并在 300ms 节流后 `refreshSidebar({silent:true})` | 行内状态点/摘要/时间变化 |
| `message.created` | 若 `chatId===activeChatId` 追加（或替换同 `clientMsgId` 乐观项）；更新 `ChatBrief.lastText/lastActivityAt`；非当前聊天 `unreadCount++` | 自动贴底（仅当原本贴底）；未读蓝点 |
| `run.updated` / `task.updated` | 更新 `RunStrip` 与 `WorkspaceView`；若需详情则 `GET /runs/{id}` 或 `/tasks/{id}` 拉取 | 进度条、失败徽标、「删除失败」红 Badge |
| `needs.updated` | 合并到 `needs` / 从 `needsOrder` 移除；重算 bot 徽标 | `NeedsYouStrip`、铃铛计数 |
| `notify` | `dedupeKey` 5 分钟内只提示一次 | `onNotify` / `toast`；满足条件再 `Notification` |
| 未知事件 | 忽略但推进 `seq`（向后兼容） | 无 |

3. **降级与看门狗**：`EventSource` 无法读取 HTTP 状态码。① `onerror` 时浏览器自身重连（服务端首帧 `retry: 3000`）；② 同时启动 `polling` 定时器（5s，`document.visibilityState==="hidden"` 时跳过，同 `MonitorCenterPanel.tsx` L244），`If-None-Match` 命中 304 不解析体；③ SSE `onopen` 后停轮询并对账 `seq`（若本地 `seq` 落后则补拉）；④ 连续 45s 未收到任何事件或 `: ping`（后端 15s 一次），主动 `es.close()` 重建并切轮询；⑤ `fetch` 收到 409 → `disabled` 停止一切同步并显示「插件已停用，前往插件管理启用」（点击 `onOpenPluginPanel("orca-bots","plugins")` 或导航 `plugins`）；503 → `restoring` 退避重试；401 由 `lib/api.ts` L48 派发 `nebula:unauthorized` 回登录页；⑥ 浏览器 `offline`/`online` 事件切换 `offline` 与立即重连；⑦ `visibilitychange` 回前台且 `Date.now()-lastSyncAt > 10_000` 时静默补刷。
4. **多标签页 / 并发**：每标签页独立 1 条 SSE（后端上限 16，04 §3.7）；不引入 BroadcastChannel（v1.1 可选）。系统 `Notification` 跨标签重复用 `localStorage` 键 `nebula:orca-bots:notify:<dedupeKey>`（TTL 10s）做一次抢占，Toast 仅当前页显示。
5. **相对时间**：左栏与消息时间的「4 分钟前」由面板内 30s ticker 驱动（隐藏页暂停），`formatRelativeTime`（`lib/utils.ts` L44）计算；SSE 活动不重置 ticker。
6. **API Token 场景**：浏览器会话用 Cookie 即可；若后续外部页面持 Bearer Token，`sync.ts` 提供 `fetchEventStream(url, {headers})`（`fetch` + `ReadableStream` 手写 SSE 帧解析，仿 `install-stream.ts` L55–100），本面板不启用。
7. **Vite 开发代理**：`vite.config.ts` 已代理 `/api` → `127.0.0.1:3000`，SSE 属普通 HTTP 流可直通；若出现缓冲，用构建后的 Go 二进制验收（`verify-*` 均如此）。

### 3.5 复用宿主能力的具体接法

- **Hub**：`internal/orcabots/builtin.go` 注册 `Panels[]{ID:"orca-bots", Title:"Bots", Icon:"Bot", Type:"native", Entry:"OrcaBotsPanel", Order:72, Description:"…", Category:"extension"}`（01 §4.3）。前端 `HubView.tsx` `PLUGIN_PANEL_DEFAULTS` 增 `"orca-bots"`（desc/color `#22d3ee`/icon `Bot`），`ICON_MAP` 与 `ConsoleShell.tsx` `PLUGIN_ICONS` 增 `Bot`（lucide-react 1.94 已含 `Bot`）；是否加入 `DEFAULT_PINNED_KEYS` 由 02 决定（加则首屏常用区直接可见；注意 `verify-hub-ui.mjs` 现有固定区断言需同步，默认建议不加，仅靠卡片网格）。
- **命令面板**（`components/CommandPalette.tsx`）：
  - `loadData` (L282–290) 的 `Promise.allSettled` 增加第 4 项：`api<{ bots: BotNode[]; counts: {needsYou:number} }>("/api/plugins/orca-bots/api/sidebar?lite=1")`；`rejected` 时静默（插件禁用 409 / 未启用），不置 `loadError`。
  - `groups` (L390) 在「页面导航」后追加 `Bots` 组：`处理 Needs-you（N）`（`action:needs`，仅 N>0 时出现）、`打开 Bots`、每个 bot 的 Home 聊天及最近 2 个聊天（上限 8 条），`keywords` 含 bot 名/专长/聊天标题/`bot 机器人 待办`。
  - `run: () => { requestBotsFocus(item.focus); navigate("plugin-panel:orca-bots:orca-bots"); }`；`requestBotsFocus` 用动态 `import("@/lib/panels/orcabots/store")` 以避免命令面板 chunk 依赖面板模块（或静态 import 仅 store，约 6KB 无 React UI）。
  - `PALETTE_PLUGIN_ICONS` 增 `Bot: <Bot className="size-4" />`（供面板导航项也能显示机器人图标）。
- **顶栏铃铛**：`TopBarProps`（`TopBar.tsx` L10–51）增 `notifications?: { count: number; title?: string }` 与 `onOpenNotifications?: () => void`；L279–281 的 `div` 改为 `button`（`data-testid="topbar-bell"`，`aria-label="待处理通知"`，右上角 `Badge` 显示 `needsYou`，`data-testid="topbar-bell-badge"`，0 时不显示红点）。`ConsoleShell` 在 `pluginPanels` 含 `orca-bots` 时调用 `useBotsBadge()`（store 导出，内部 `ensureBotsSync("badge")`，仅订阅 `counts.needsYou`）；点击 `requestBotsFocus({ filter: "needsYou" }); navigate(pluginPanelViewKey("orca-bots","orca-bots"))`。
- **Toast / 通知**：普通成功/失败走 `onNotify`（`notifyFromPanel`）；需要 action 时面板内 `toast.error("发送失败", { id: "bots-msg-"+clientMsgId, description, action: { label:"重试", onClick: () => actions.retryOptimistic(clientMsgId) } })`；SSE `notify` 以 `dedupeKey` 作 `id`。浏览器通知默认关闭，用户仅在 `BotsSettingsView` 点击「启用浏览器通知」时 `Notification.requestPermission()`（仿 `MonitorCenterPanel.tsx` L275–286），未授权不弹。
- **终端 / 文件联动**：`WorkspaceView` 的「打开终端」按钮：若 `workspace.hostId` 存在于 native props 的 `hosts` 中 → `emitOpenHost(hostId)`（`ConsoleShell.handleOpenHost` → `openTerminal` 复用已连接标签，不新建重复会话）；本机工作区（`hostId` 为空或 `local`）v1 置灰并 tooltip「请先在主机中绑定工作区」，待 06 的本地 PTY（v1.1）开放后再启用。「在文件管理中打开」需要先选中主机：新增 `NEBULA_EVENTS.openFiles`（`detail:{hostId, path?}`）由 `ConsoleShell` 监听并调用 `openFilesForHost(hostId)`（无则仅隐藏按钮）。绝不在无确认下自动向终端 `emitSendCommand`。
- **鉴权**：所有 `fetch` 经 `lib/api.ts` `api()`（CSRF 头、401 事件）；EventSource 依赖同源 Cookie。登录过期时 `api()` 先触发回登录页，`sync.ts` 收到 401 后立即关闭 EventSource 并 `__resetForTest()` 清空内存快照，避免下一个登录用户看到旧数据。

### 3.6 虚拟化与长列表策略

| 列表 | 数据量估计 | v1 策略 | 触发升级阈值 |
| --- | --- | --- | --- |
| 左栏树（bot/chat/workspace/project） | 通常 < 100 行；重度用户 ~300 | `buildLeftRows` 输出固定行高（Bot 56px / 子行 36px / 分组 28px）扁平数组；≤200 行直接 `map` + `React.memo`；>200 行用 `useWindowedRows`（scrollTop + overscan 6，容器 padding 撑高） | 行数 > 200 或滚动掉帧 |
| 聊天消息 | 单聊天数百到数千 | 游标分页每页 50（`GET /chats/{id}/messages?before=`），挂载上限 200 条；顶部放「加载更早消息」按钮 + `IntersectionObserver` 哨兵；超过上限时卸载最早 50 条并保持 `scrollHeight` 锚定；用户上翻阅读时新消息只计入「有 N 条新消息」浮钮，不打断 | 流式期间不虚拟化（避免测量抖动）；稳定后如需可加窗口 |
| Needs-you 列表 | 通常 < 50 | 一次 `GET /needs?status=pending`，超过 100 条服务端分页 + 「加载更多」 | >100 |
| 派发日志 tail | 持续增长 | 只保留末 300 行 DOM；`GET /dispatches/{id}/log?after=<offset>` 增量拉取或由 `run.updated` 携带尾部；贴底时自动滚动，上翻时暂停 | 行数 > 300 时头删 |
| 搜索 | 本地过滤 | 只用 `snapshot` 已有字段（bot/chat/workspace/project 名与摘要）；不搜消息正文（v1，避免高亮注入与额外接口）；输入 120ms 防抖 | 后端 `?q=` 搜索为 v1.1 |

流式输出（若后端 `run.updated`/`message.created` 带 delta）以 `requestAnimationFrame` 或 50ms 合并追加到 `state.chat.streaming.buf`，仅激活消息组件重渲染；结束时一次写入消息数组。所有滚动容器用 `scrollbar-thin`，列表项 `min-w-0 truncate`，长路径/命令用 `title` 全文。

### 3.7 `data-testid` 与可访问性

| 区域 | `data-testid` |
| --- | --- |
| 面板/连接 | `orca-bots-root`、`bots-conn-banner`（`data-state=live|polling|offline|disabled|restoring`）、`bots-left-pane`、`bots-main-pane`、`bots-mobile-back` |
| 左栏 | `bots-search`、`bots-needs-strip`、`bot-row-<id>`（`data-status`）、`bot-status-<id>`、`bot-badge-needs-<id>`、`chat-row-<id>`（`data-unread`）、`workspace-row-<id>`（`data-status`）、`workspace-error-<id>`、`project-row-<id>`、`btn-new-bot`、`btn-new-chat-<botId>` |
| 聊天 | `chat-view`、`chat-header`、`chat-message-list`、`msg-<id|clientMsgId>`、`msg-pending`、`msg-failed`、`composer-input`、`btn-send-message`、`run-strip-<runId>`、`btn-cancel-run-<runId>`、`btn-run-approve` / `btn-run-reject` |
| 工作区/Needs | `workspace-view`、`task-row-<id>`、`task-error-<id>`、`btn-task-retry-<id>`、`dispatch-log`、`btn-open-terminal-<workspaceId>`、`needs-view`、`need-item-<id>`、`btn-need-open-<id>`、`need-dialog`、`btn-need-answer`、`btn-need-deny` |
| 宿主接入 | `topbar-bell`、`topbar-bell-badge`、命令面板 `command-palette-item-bots-*`、Hub 卡片沿用 `hub-card-plugin-panel:orca-bots:orca-bots` |

可访问性：左栏行用 `role="treeitem"` / `aria-expanded` / `aria-current="true"` 标记选中，`↑↓←→` 在树内移动（roving tabindex，参照 Orca `AppRail` 单 tab stop）；所有图标按钮有 `aria-label` + `Tooltip`（`components/ui/tooltip.tsx`）；连接状态 `role="status" aria-live="polite"`；对话框用 Radix Dialog 自带焦点圈；运行中 spinner 加 `motion-reduce:animate-none`；`prefers-reduced-motion` 下关闭非必要过渡。

## 4. 集成点与需新增的宿主能力（精确到文件 + 函数）

| # | 文件 / 符号 | 改动 | 必要性 / 风险 |
| --- | --- | --- | --- |
| 1 | `components/plugins/nativePanels.tsx` `NativePanelProps`(L18) / `NATIVE_PANELS`(L65) | `NativePanelProps` 增可选 `onNavigate?: (view: string) => void`（不传则面板降级用 `emitNavigate`）；追加 `OrcaBotsPanel: lazyNative<NativePanelProps>("OrcaBotsPanel", () => import("@/components/panels/orcabots/OrcaBotsPanel").then(m => ({ default: m.OrcaBotsPanel })))` | 必需。向后兼容，其余 9 个面板不受影响 |
| 2 | `components/plugins/PluginPanelHost.tsx` L62–73 | native 渲染分支透传 `onNavigate`（`PluginPanelHostProps` 已有该字段，仅未下传） | 必需。一行改动 |
| 3 | `components/layout/ConsoleShell.tsx` L141 `PLUGIN_ICONS` | 增 import `Bot` 与表项 `Bot` | 必需（否则「更多」下拉与当前视图 chip 显示 Puzzle） |
| 4 | `components/layout/ConsoleShell.tsx` L1206 附近 `<TopBar …/>` | 当 `pluginPanels.some(p => p.pluginId === "orca-bots")` 时调用 `useBotsBadge()`（`lib/panels/orcabots/store.ts`），传 `notifications={{count: needsYou}}` 与 `onOpenNotifications`（`requestBotsFocus({filter:"needsYou"}); navigate(pluginPanelViewKey("orca-bots","orca-bots"))`）；另监听新事件 `NEBULA_EVENTS.openFiles` 调 `openFilesForHost(hostId)`（可选） | 必需（通知闭环）；store 仅 6KB，不引入面板 UI 到主 chunk |
| 5 | `components/layout/TopBar.tsx` `TopBarProps`(L10–51) / 铃铛 `div`(L279–281) | 增 `notifications?`、`onOpenNotifications?`；改为 `<button data-testid="topbar-bell" aria-label=…>` + 红点 `topbar-bell-badge`；无 props 时保持原样式不可点（回归安全） | 必需（01 §4.3 第 4 项） |
| 6 | `components/hub/HubView.tsx` `ICON_MAP`(L215) / `PLUGIN_PANEL_DEFAULTS`(L203) | 增 `Bot` 图标；`PLUGIN_PANEL_DEFAULTS["orca-bots"] = { desc:"仿 Orca 的 Bots / 聊天 / 工作区 / Needs-you", category:"extension", color:"#22d3ee", icon: Bot }`；`DEFAULT_PINNED_KEYS` 由 02 决定是否加 | 必需（卡片美观与可发现） |
| 7 | `components/CommandPalette.tsx` `loadData`(L282) / `groups`(L390) / `PALETTE_PLUGIN_ICONS`(L148) | 增加静默 `botsLite` 请求与「Bots」分组、`requestBotsFocus` 调用、`Bot` 图标；`PaletteItem.run` 已支持任意回调 | 必需（01 §4.3 第 6 项）；插件禁用时接口 409 必须静默不产生 loadError |
| 8 | `lib/nebula-events.ts` `NEBULA_EVENTS`(L8–21) | 可选新增 `openFiles: "nebula:open-files"`（`{hostId, path?}`）；`openHost`、`sendCommand`、`navigate` 已够用 | 可选；不加则工作区只提供「打开终端」 |
| 9 | `lib/ui-prefs.ts` | 无需改动（消费方新增键：`panelTabs.orca-bots`、`orcaBots.selection`、`orcaBots.leftWidth`、`orcaBots.collapsed.{bots,projects}`、`orcaBots.browserNotify`、`orcaBots.composer`） | 注意 `internal/api/settings.go` L11 的 16KB 上限与 `setUiPref` 整体 PATCH：所有 `orcaBots.*` 合计控制在 ~2KB；实体数据一律走后端 |
| 10 | 后端契约（由 04/07 提供，前端只依赖） | `GET /sidebar?lite=1`（且 `ETag`/`If-None-Match`→304）、`GET /events`（`snapshot`、`bot.updated`、`chat.updated`、`message.created`、`workspace.updated`、`run.updated`、`task.updated`、`needs.updated`、`notify`；`retry: 3000`；15s `: ping`）、`POST /chats/{id}/messages` `clientMsgId` 幂等、`GET /needs`、`POST /needs/{id}/answer|deny`、`GET /dispatches/{id}/log?after=`、`GET /health` | SSE 经 `handlePluginAPIProxy` native 分支 + `apiJSONWriter.Flush` 已可行（04 §3.7），无需改宿主路由；`cmd/nebula/main.go` 仅设 `ReadHeaderTimeout`，无 `WriteTimeout`，不截断 SSE |
| 11 | 不改动 | `components/layout/Sidebar.tsx`、`components/terminal/**`、`components/plugins/PluginFrame.tsx`、`components/layout/ConsoleShell.tsx` 导航结构（`VIEWS`/`plugin-panel:` 已通用） | 回归零风险：现有 45 模块与 `verify-hub-ui`/`verify-plugins-ui`/`verify-hub-tabs-ui` 不应受影响 |

## 5. 风险与取舍

| 风险 / 取舍 | 说明 | 缓解 |
| --- | --- | --- |
| 面板卸载丢状态 | `ConsoleShell` 条件渲染，切走即卸载；若 store 放组件内，回来需全量重拉且未读/滚动丢失 | 模块级 store + `ensureBotsSync` 引用计数；面板卸载后若无 badge 订阅，保留 15s 宽限再关闭 SSE；回来时用 `seq` 对账 |
| SSE 被反代缓冲 / 假在线 | 事件不到但连接不断 | 后端 `X-Accel-Buffering: no`；前端 45s 心跳看门狗 + 轮询兜底 + `visibilitychange` 补刷 |
| EventSource 无自定义头 | API Token 用户无法建 SSE；401 无法直接读取 | Cookie 主路径；Token 场景用 `fetchEventStream`（仿 `install-stream.ts`）；401 由 `api()` 统一回登录 |
| 事件风暴（并行 worker 高频输出） | 每条事件重建整棵树导致卡顿 | 50ms 合帧、同实体合并、结构共享 + 行级 memo、`run.updated` 最多 4Hz 节流渲染；`sidebar` 补拉 300ms 节流 |
| 16KB `settings.ui` 上限 | 偏好里塞快照会 413 且影响全站设置 | 只存 id/宽度/折叠布尔；ETag 与消息缓存仅内存；单测断言 `orcaBots.*` 序列化 < 2KB |
| CSP 与 Prompt Injection | 宿主 `hostCSP` 无内联脚本、`img-src` 仅 self/data/blob；LLM 输出不可信 | 消息纯文本 `whitespace-pre-wrap` 渲染 + 自动链接仅作 `a[href^=http]` 文本（不渲染远程图，不 `dangerouslySetInnerHTML`，不引 Markdown 库）；代码块用 `<pre>` 原样展示；审批问题文本展示时转义由 React 默认完成 |
| 不新增依赖 vs 虚拟化 | 项目无 `@tanstack/react-virtual`，离线构建优先 | 分页 + 挂载上限 + 60 行 `useWindowedRows` 兜底；若 10 评估允许再引依赖，替换点仅 `MessageList`/`BotsLeftPane` 两处 |
| 多标签重复通知 | 每页各自 EventSource | `localStorage` 10s 抢占键 + `dedupeKey`；Toast 仅当前页 |
| 状态聚合前后端不一致 | 前端重算与后端规则漂移 | 规则集中在 `types.ts`/`tree.ts` 一处并单测；`snapshot` 到达时以后端为准；`bot.updated` 尽量带完整 BotNode |
| 本地工作区无终端 | 06 v1 仅支持控制台所在主机，无本地 PTY 主机 | v1 按钮置灰 + tooltip；不伪造本地 host；待 06 v1.1 或用户把工作区绑定到已有主机 |
| iframe 外置路线 | 沙箱、无法复用宿主组件，交互体验差 | 选 native；接口全部走 `/api/plugins/orca-bots/api/*` 与事件协议，未来外置只需重写视图层 |

## 6. 验收检查点（可逐条自动化）

1. **导航与入口**：`GET /api/plugins/contributions` 含 `orca-bots` 面板后，Hub 出现 `hub-card-plugin-panel:orca-bots:orca-bots`（`Bot` 图标、描述非默认 Puzzle）、`nav-more` 下拉出现 `nav-plugin-orca-bots`、命令面板「页面导航」出现 Bots；`lastView="plugin-panel:orca-bots:orca-bots"` 刷新后恢复并渲染 `orca-bots-root`。
2. **首屏与缓存**：进入面板只发出 1 次 `GET /sidebar` + 1 条 `EventSource /events`；再次刷新带 `If-None-Match` 命中 304；无 4xx/5xx、无 console error、无 pageerror（沿用 `verify-plugins-ui.mjs` 的断言框架）。
3. **实时更新**：后端制造 `bot.updated`/`needs.updated`/`message.created`，UI 在 1s 内更新 `bot-status-*`、`bot-badge-needs-*`、`bots-needs-strip` 与当前消息列表；`notify` 只弹一次 Toast（同 `dedupeKey` 重复事件不重复提示）。
4. **降级与恢复**：Playwright `page.route` 中断 `/events` → 3s 内 `bots-conn-banner[data-state=polling]`，轮询期间数据仍更新；恢复后回到 `live`，消息不重复、不丢失（按 `seq`/`clientMsgId` 去重）。模拟 409 → `data-state=disabled` 且停止请求；503 → `restoring` 并退避。
5. **乐观发送**：输入并 Ctrl+Enter → 立即出现 `msg-pending` → 服务端回包后变 `msg-<id>` 且只出现一条；断网提交显示 `msg-failed` + Toast action「重试」，重试复用同一 `clientMsgId` 不产生重复消息。
6. **Needs-you 闭环**：`needs.updated` 后徽标 +1、铃铛 `topbar-bell-badge` 同步；点击铃铛打开面板并定位到 Needs；回答后 worker 侧收到答复、条目消失；对已处理条目二次提交收到 409 时 Toast 提示并刷新列表。
7. **错误展示**：工作区带 `error:{code:"delete_failed"}` 时显示红色 Badge 文案「删除失败」与 tooltip 原因（`workspace-error-<id>`），点击进入 `workspace-view` 可重试/取消。
8. **偏好与恢复**：拖拽左栏宽度、折叠 bot、选中聊天 → 刷新后保持（清 localStorage 后从 `settings.ui` 恢复）；把选中 id 改成不存在的值 → 回退第一个 bot Home 聊天且不报错；`settings.ui` PATCH 体 < 16KB。
9. **移动端与无障碍**：390×844 无横向溢出，左栏变抽屉、选中后收起、`bots-mobile-back` 返回；Tab 键可遍历左栏行与发送框，`aria-current` 正确。
10. **长列表**：构造 300 行左栏与 1500 条消息的夹具数据 → 初始 DOM 消息 ≤ 200 条、左栏可见行 ≤ 视口 + overscan；加载更早消息保持滚动位置；流式追加 200 次只在激活消息上触发渲染。
11. **鉴权与回归**：`verify-auth-ui` 口径（开启登录）下登录后 SSE 正常（Cookie）；登出后回到登录页，重新登录不显示上一用户快照；`npm run typecheck`、`npm run build:web`、`go test ./...` 通过；`verify-all.mjs --only=hub-ui,plugins-ui,hub-tabs-ui,plugins` 保持 PASS。
12. **脚本集成**：新增 `scripts/verify-orcabots-ui.mjs`（自建临时 DATA_DIR 与端口，仿 `verify-plugins-ui.mjs` 的 `pass/fail`、截图到 `docs/screenshots/orcabots/`、清理逻辑），`verify-all.mjs --list` 自动发现无需改调度表。
