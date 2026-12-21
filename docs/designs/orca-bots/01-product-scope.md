# 01 产品功能概念与范围 / 用户故事 / 与现有模块关系

> 视角 01 / 10。只写设计，不改代码。本文回答四件事：**做什么、不做什么（v1 范围）**；**用户是谁、在什么场景用**；**用哪些概念组织功能**（Bot / Chat / Workspace / Project / Item / Needs-you）；**它和 NEBULA Console 现有模块、插件系统各层是什么关系**。插件形态的最终选型与包结构以 04 为准，但本文先给出产品层结论：**内置 native 插件 `id: "orca-bots"`**，同时保持清单与 HTTP/SSE 协议可被未来的外部 sidecar+iframe 插件复用。UI 像素见 02/03，数据表定稿见 05，执行与编排见 06/07，安全见 08，联动与路线见 09/10。

## 1. 目标与范围

### 1.1 产品目标（对齐 owner 原话「仿照 ORCA，作为一个插件集成」）

在 NEBULA Console 里做出 Orca 左栏的核心体验：**一群 AI Bot 常驻，各自有「主聊天 + 多个聊天」，被指派到「项目的工作区」里干活；用户在一处就能看到谁在工作、谁在等自己（Needs-you）、哪里出错，并直接对话/批准/接管。**

| # | 目标（v1 必做） | 可度量结果 |
| --- | --- | --- |
| G1 | 多 Bot 管理：创建/编辑/停用/删除，配置 agent（claude/codex）、模型、默认工作目录、头像、职责（specialty） | 能建 1 个 bot 并发起 1 条聊天，首次回复 < 30s（本机 CLI） |
| G2 | 多聊天：每个 bot 有唯一 `主聊天（Home）` 与若干普通聊天；聊天有最近消息摘要、时间、未读 | 切换聊天 2 步内；`orca bot chats --json` 可对照 |
| G3 | 工作区与项目：把 bot 指派到「项目 + 工作区（本地目录，git worktree 可选）」；条目显示状态点、主机标签、时间 | 至少支持「本机目录」与「SSH 主机」两种工作区后端（见 §5 取舍） |
| G4 | 并行 worker：一条消息可被拆成多个子任务并行跑（复用 07 引擎），左栏显示每工作区活动旋转与进度 | 单 run 并行 ≥ 2 个 worker，结果回收成一条回复 |
| G5 | Needs-you：权限询问/提问/计划审批/失败升级统一进入待办，条目显示 `💬 N` 徽标与 `Needs you` 行；处理后可继续 | 任一 worker 挂起后 ≤ 3s 出现在左栏（SSE） |
| G6 | 错误可见：失败任务带红色徽标与原因（如「删除失败」），可重试/查看日志 | 每类错误有稳定 `error_code` + 中文 `message` |
| G7 | 作为插件被集成：可在插件管理启停；贡献 1 个功能大全卡片、`nav-plugin-orca-bots`、命令面板入口、可选快捷命令（只读） | 禁用插件后导航/卡片/API 全部消失（409），与现有插件一致 |

### 1.2 明确不做（v1 范围外）

- **不做 Slack/Linear/GitHub/飞书 等多端接入与配对电脑**（仅预留 webhook/定时触发接口，09 讨论）；不做移动端 App。
- **不做远程 SSH 上的 agent 进程**：v1 的 worker 只在宿主 `nebula` 所在机器执行（与 06 §3.10 一致）；SSH「主机工作区」仅用于终端/文件/审计联动与展示（§5.3）。
- **不替代已有模块**：终端、文件管理、软件中心、监控告警、批量执行、插件管理保持各自入口；Bots 面板只做**入口聚合与深链跳转**。
- 不做多用户/RBAC/团队配额（单用户 admin 模型不变，08 提供扩展点）；不做自研 PTY 内核（复用 06）；不做外部插件市场分发（v1 编译进二进制）。
- 不做 Orca 桌面端完整复刻：App Rail 的 5 个 icon、diff 审阅、浏览器操作、Monaco 编辑器等不在范围。

### 1.3 v1 与 v1.1 / v2 边界

| 能力 | v1 | v1.1 | v2 |
| --- | --- | --- | --- |
| Bot/Chat/Workspace/Project CRUD + 本地 CLI 执行 | ● | | |
| 并行 worker + Needs-you + 错误徽标 + SSE | ● | | |
| 项目＝本机目录；工作区＝目录或 git worktree（本机） | ● | | |
| 定时触发 / webhook 触发 / 只读快捷命令贡献 | ○（简单 cron） | ● | |
| SSH 主机上的远程 agent 执行、主机工作区真实操作 | | ● | |
| Bot 记忆 Markdown（SOUL/MEMORY）、技能库 | | ● | |
| 外部 sidecar+iframe 版插件、Orca 双向委托 | | | ● |
| 多用户/团队隔离、配额与成本中心 | | | ● |

## 2. 现状分析（真实路径与符号）

### 2.1 宿主可复用基元（已具备，不必重造）

| 能力 | 现有位置（符号） | 对 Bots 的意义 |
| --- | --- | --- |
| 插件注册/启动 | `internal/plugins/builtin/builtin.go`：`Register(Definition)`、`RegisterNative(id, func(Deps) http.Handler)`、`Deps{HostCreds, Audit, DataDir, Version}`；`internal/api/server.go` `initPlugins`（`builtin.SetDeps`，L85）；`StartAllAsync` | `orca-bots` 以 `init()` 注册；长生命周期引擎效仿 `internal/monitor/builtin.go` 单例 `NewHandlerWithDeps(Deps{})` |
| 插件 API 路由 | `internal/api/plugins.go` `handlePluginAPIProxy`（L512）：native 分支剥前缀直交 handler；`internal/api/security.go` `apiJSONWriter.Flush/Unwrap` 支持流式 | 后端 API 统一挂 `/api/plugins/orca-bots/api/*`；SSE 与 NDJSON 均可用 |
| 前端插件面板 | `components/layout/ConsoleShell.tsx`：`fetchPluginPanels`、`pluginPanelViewKey`、`view-plugin-<panelId>`（L1620）；`components/plugins/nativePanels.tsx` `NATIVE_PANELS`；`components/plugins/PluginPanelHost.tsx` `NativePanelProps{pluginId,panelId,hosts,hostId,onNotify,onOpenPluginPanel}` | 注册 `OrcaBotsPanel` 后自动获得顶栏「更多」、Hub 卡片、`lastView` 恢复 |
| 功能大全 Hub | `components/hub/HubView.tsx`：`pluginPanelToCard`（L245）、`PLUGIN_PANEL_DEFAULTS`、`ICON_MAP`、`HubCategoryId` | 需给 `orca-bots` 补默认映射与 `Bot` 图标；`category:"extension"` 落在「扩展」分区 |
| 命令面板 | `components/CommandPalette.tsx`：`pluginNavItems`（L405，来自 `/api/plugins/contributions`）、`NAV_ITEMS` | 面板自动出现在「页面导航」；Bot/聊天直达项需新增（09） |
| 认证与 CSRF | `internal/api/auth_middleware.go` `authWrap`、`csrfOK`（L82）；`lib/api.ts` `api()` 自动带 `X-Requested-With` | 前端请求零改动；**worker 本地回调需新增公开前缀机制**（07 §3.12） |
| 终端/文件/主机 | `ConsoleShell` `openTerminal`/`openFilesForHost`/`handleOpenHost`；`lib/nebula-events.ts` `emitNavigate/emitOpenHost/emitSendCommand`；`/ws/terminal`（`internal/api/ws_terminal.go`） | Bot 面板内「在终端打开此工作区」经 `emitOpenHost` 或新事件跳转（§5） |
| 终端菜单/只读快捷命令 | `builtin.Contributes.Snippets/TerminalMenu`；`handleListSnippets` 合并 | v1.1 可由 Bot 模板贡献「列出会话/等待审批」只读命令 |
| UI 偏好 | `lib/ui-prefs.ts` `useUiPref(path, fallback)` → `settings.ui.*`（PATCH 一层合并，注意整对象提交） | 左栏折叠、上次选中 bot、工作区展开态存 `ui.orcaBots.*` |
| 通知 | `TopBar.tsx` L279 铃铛占位（无计数）；`MonitorCenterPanel.tsx` L204/L283 使用浏览器 `Notification` + `toast`（sonner） | Needs-you 未读数上铃铛；浏览器通知复用同一模式 |
| 审计/错误 | `builtin.Deps.Audit("plugin", msg, hostID, hostName, meta)`；`{error:"中文"}` + `writeErr` | 所有变更写审计；错误文案中文 |
| 验证体系 | `scripts/verify-all.mjs` 自动发现 `verify-*.mjs`；`KNOWN` 元数据；`scripts/lib/nav-compat.mjs` | 新增 `verify-orcabots*.mjs` 即自动纳入；不改调度器 |
| 软件中心 AI 工具 | `internal/installer/catalog.go` `claude-code`（L82）、`codex`（L99），`Category:"ai"` | 本机未装 agent 时，Bots 面板给出「去软件中心安装」引导（09） |
| 已存在的约束 | `internal/plugins/panelmeta/panelmeta_test.go` `TestBuiltinPanelsMetadata`（9 个内置面板）；`scripts/verify-plugins-ui.mjs` L571 `builtinCards >= 9`；`scripts/verify-hub-meta.mjs` L270 `panels.length >= 9`；`scripts/verify-hub-ui.mjs` L394 `cards >= 18`、L436 搜索 `docker` 仅 1 张 | 新增第 10 个插件会改变内置数；**卡片名/描述须避免与 `docker`、`fail2ban`、`zzz` 等测试关键词冲突** |

### 2.2 本机 Orca 模型只读观察（产品概念的真实来源）

- `orca bot list --json`：`result.bots[] = {id, name, agent:"claude", paused, linked[], specialty, chats:{count, home, current:{home,title}}, self?}`；`result.clients[]` 为配对电脑的 bots。→ Bot = `name/agent/avatar/specialty/status`，聊天有 `home` 标记与数量。
- `orca bot chats --bot '简单bot' --json`：`chats[] = {id, title:"Home", lastActivityAt(ms), lastAsked, lastSaid, home, homeOf:"owner", self, closed}`。→ 左栏条目摘要 = `lastSaid` 或 `lastAsked` + 相对时间；`closed` 聊天默认隐藏。
- `orca bot item list` / `~/.config/orca/bot-items.sqlite` `items` 表：`uid, number, owner_bot_id, chat_id, source, title, description, done_means, status CHECK IN (planned,working,waiting,needs_you,done,canceled), question_event, version, last_activity_at, closed_at, snoozed_until`；`item_events(kind, actor, data)`；`open_chat_items` 是左栏「未关闭项」物化视图。→ **Needs-you 不是独立表，而是 item 的状态** + 事件流；左栏 `💬 1` 即该 bot 的 pending 项/问题数。
- `orca orchestration worker-list`：`dispatchId, taskId, state(succeeded…), liveness(exited), terminal, terminalState(released), workspace=<wsId>::<绝对目录>, host=local`。→ 「工作区条目」= 工作区 + 在其上跑的 worker 状态；截图里 `terminal-console / w4-ux / w3-stability` 就是并行 worktree 工作区，`TC` 徽章是仓库缩写。
- `~/.orca/bots/bot-2/bot.json`：`{id,name,agent,avatar:"mascot:A1",members[]}`；`SOUL.md/MEMORY.md` 为 Markdown 记忆。→ 头像用内置矢量/emoji 集（不引入外部图片上传，v1 用 `mascot:A1` 之类代号）。

### 2.3 缺口

1. 没有「Bot/Chat/Workspace/Project」任何数据模型与 API；没有本地 agent 进程调度器（全部执行都是远程 SSH）。
2. `builtin.Deps` 无 DB/KV、无事件总线、无关停钩子、无公开前缀白名单（06/07 §4 已列扩展项，本文只做产品级确认）。
3. 没有统一的 Needs-you 队列与通知计数（监控告警有独立 webhook/browser 渠道，但不可复用为界面待办）。
4. 左栏当前是「主机列表 Sidebar」（`components/layout/Sidebar.tsx`，`data-testid="sidebar-hosts"`），没有 Bots/项目树；没有多视图共享的左侧导航。
5. 本机未检测到 `claude`/`codex` 时的降级体验未定义（06 §3.8 探测，本文 §4.3 定义产品态）。

## 3. 详细设计

### 3.1 概念模型（产品语言 → 数据实体）

```
Project（项目：一个代码库/目录，如 terminal-console，徽章 TC）
  └─ Workspace（工作区：项目的一个检出，可为本机目录/main 或 worktree/20261220，可绑定 host）
        ▲ 指派
Bot（Bot：名字、头像、agent、模型、职责、状态 idle|working|needs_you|error|paused）
  ├─ Chat（主聊天 Home 唯一 + 普通聊天 N 个：标题、最近摘要、未读、last_activity_at）
  │     └─ Message（user | bot | system | worker_report；kind: text/ask/approval/result/error）
  ├─ Run（一次执行：由消息触发；objective、状态 queued|running|needs_you|succeeded|failed|cancelled）
  │     └─ Task → Dispatch(worker)（见 07；左栏工作区活动旋转 = 该工作区有 running dispatch）
  └─ Item（待办/交付物：status planned|working|waiting|needs_you|done|canceled；Needs-you 为其子类）
Needs-you Queue（跨 Bot 的统一待办视图：item.status=needs_you 且需要 owner 回答/批准）
```

**核心概念边界（防止实现漂移）**

| 概念 | 是什么 | 不是什么 | 与 Orca 对应 |
| --- | --- | --- | --- |
| Bot | 一份长期配置 + 人格/职责 + 一组聊天 + 默认 agent；可暂停 | 不是进程；同一 bot 可同时跑多个 chat 的 worker | `~/.orca/bots/<name>`、`bot list` |
| Chat | 一段连续对话线程；每条 user 消息可触发一个 Run | 不是终端标签；不是 Run | `bot chats`（Home + 其他） |
| Run/Task | 一次执行的计划与子任务；归属于发起它的 chat | 不直接显示为左栏一级条目（在聊天内展示） | `orchestration run/task` |
| Workspace | 工作目录 + 项目归属 + 可选主机；**同一 workspace 同时只允许一个写 worker** | 不是主机本身（主机是 workspace 的 `host_id` 属性） | `worker-list` 的 `workspace=…::dir` |
| Project | 把多个 Workspace 分组、提供缩写在项目区展示 | 不是团队/租户边界 | 左栏「项目区」 |
| Item | 可追踪的交付物/决定，带状态机与事件流；也是 Needs-you 的载体 | 不是聊天消息（但可引用 message/run） | `bot item` / `items` 表 |

### 3.2 左栏与主区信息架构（产品级线框；像素级见 02）

```
┌ App Rail ─┬─────────────── Bots / 项目 面板（插件视图） ────────────────┬──────────── 主区（聊天/工作区详情） ────────────┐
│ ✦ logo    │ [🔍 搜索 bot / 聊天 / 项目 / 消息…        ]  [+ 新 Bot]   │  ┌ 简单bot · 主聊天 ────────────── [打开终端] ┐  │
│ ▣ 功能大全 │                                                                │  │ 消息流（user / bot / worker 报告/审批卡）   │  │
│ ▤ 主机     │ ▼ 🤖 简单bot   ● working   4分钟前                    [•1]  │  │                                             │  │
│ ▣ 面板…   │    💬 主聊天    “10 路设计进行中…”              4分钟前   │  │ [ 输入消息，/ 唤起命令，@ 指定项目… ] [发送] │  │
│ ⚙ 设置    │    ⚠ Needs you: 批准运行 rm -rf build/          1条     │  └─────────────────────────────────────────────┘  │
│           │    ├─ 📁 terminal-console  TC   ● working  ⟳   1小时    │                                                     │
│           │    └─ 📁 w4-ux             TC   ○ idle      2天     │                                                     │
│           │ ▶ 🤖 纳豆商城     ● needs_you  2小时前              [•2]  │   （点击工作区条目 → 该 workspace 的任务/输出/     │
│           │    💬 主聊天 / 💬 在么                                     │     终端快捷入口；点击聊天 → 聊天详情）            │
│           │    └─ 📁 NO  ⛔ 删除失败（原因）                           │                                                     │
│           │ ───────────────────────────────────────────────────────  │                                                     │
│           │ 项目                                                                │                                                     │
│           │  ▣ ubuntu        main · 20261220 · ecs-36 (离线 22h) 🔌        │                                                     │
│           │  ▣ terminal-console  main · w4-ux · w3-stability · 本机        │                                                     │
└───────────┴────────────────────────────────────────────────────────────┴─────────────────────────────────────────────────────┘
```

- 面板自身采用**左右双栏**：左 ~320px 树（Bots + 项目），右弹性主区；≤1024px 时左栏变抽屉（复用 `ConsoleShell` 移动端 `mobileNavOpen` 模式）；≤640px 主区全屏、左上返回。
- 入口：功能大全卡片「Bots」、顶栏「更多 → Bots」、命令面板「打开 Bots / 新建聊天 / 跳转到 Needs-you」。不新增 App Rail（宿主只有终端折叠时的 48px rail，见 `ConsoleShell.tsx` L1224）。
- **不修改宿主现有 `Sidebar`（主机列表）**：Bots 面板是独立视图 `view-plugin-orca-bots`，从 Hub 进入，保持 `sidebar-hosts` 与其 testid 完全不变，回归零风险。

### 3.3 交互状态机（左栏条目状态来源）

| 条目 | 状态点/徽标 | 判定规则（后端聚合字段） |
| --- | --- | --- |
| Bot | `idle` 灰 / `working` 黄旋转 / `needs_you` 橙 `💬 N` / `error` 红 / `paused` 半透明 | `pendingNeedsYou>0` → needs_you；否则 `runningDispatches>0` → working；否则 `failedItems>0` within 24h → error；`bot.paused` → paused |
| Chat | 未读蓝点、时间、摘要 | `chat.unread_count>0`；摘要优先 `last bot text`，否则 `last user text`；时间 `formatRelativeTime(last_activity_at)`（`lib/utils.ts` L44） |
| Workspace 条目 | 有色点 + 项目缩写 `TC/NO` + 活动旋转 + host 标签 + 时间 + 红色错误徽标 | 有该 workspace 的 `running` dispatch → working（旋转 spinner，`prefers-reduced-motion` 时静态）；最近 dispatch `failed` 且 `error_code` 属展示类 → 红徽标 + `error_msg`（tooltip/行内截断） |
| Project | 缩写图标、工作区列表、主机名、离线时长、插头图标 | host 离线来自 `/api/hosts` 的 `lastStatus`/`lastCheckedAt`（不新增探测） |

> 约定：状态聚合由后端 `GET /api/plugins/orca-bots/api/sidebar` 一次返回（避免前端 join 多接口），但每个对象仍可按 id 追到原始 Run/Dispatch/Item。徽标数字 = 该 bot 的 `pending` Needs-you 条数；`Needs you` 行显示最高优先级一条（`priority` + `created_at` 排序）。

### 3.4 API 草案（产品级资源；字段细节由 04/05 定稿）

统一前缀 `/api/plugins/orca-bots/api`，JSON，错误 `{error:"中文"}`（可带 `code`）；**路径/字段以 04 §3.8 为准**，本表只给产品语义；所有写操作 `deps.Audit("plugin", "Bots: …", hostID, hostName, meta)`。

| 方法 | 路径（与 04 对齐） | 产品语义 / 请求体要点 | 响应要点 |
| --- | --- | --- | --- |
| GET | `/sidebar?q=&limit=` | 左栏一次水合（bot → chats/workspaces/needs；projects；计数）；`If-None-Match` 304 | `{seq, bots:[BotNode], projects:[ProjectNode]}`（DTO 字段与 04 §3.8 对齐：`bots[].unread/needsCount/lastChat`、`projects[].hostLabel/online/workspaces[].badge/error`） |
| GET | `/`、`/health` | 元信息 / 引擎健康（`engine: running|stopped|error`） | `{plugin:"orca-bots", endpoints[]}` / `{ok, engine, schemaVersion, sseClients}` |
| POST；GET/PATCH/DELETE | `/bots`；`/bots/{id}` | 创建 `{name, agent?, model?, color?, icon?, specialty?}`；PATCH 带 `rev` 乐观锁；DELETE 有运行中 run → 409「该 bot 仍有运行中的任务，请先取消」（`?force=1` 先取消） | 201/200 `Bot`；冲突 409 附最新对象 |
| POST | `/bots/{id}/pause` `/resume` | 暂停后不再接新消息（409 中文），运行中 worker 收尾 | `Bot` |
| GET/POST | `/bots/{id}/chats` | 聊天列表（默认隐藏 `closed`） / 新建聊天 `{title}` | `Chat[]` / `Chat` |
| GET | `/chats/{id}?before=&limit=` | 聊天详情 + 消息分页 | `{chat, messages:[], hasMore}` |
| POST | `/chats/{id}/messages` | `{text, clientMsgId, workspaceId?, options?:{planFirst?, maxWorkers?, agent?, model?, permission?}}` → 创建 Run（07） | `202 {message, runId?}`；重复 `clientMsgId` 返回 200 同一条 |
| POST | `/chats/{id}/read` | 清零未读 | `{ok:true}` |
| POST；PATCH/DELETE | `/projects`、`/projects/{id}`、`/projects/{id}/workspaces`、`/workspaces/{id}` | 项目/工作区 CRUD；工作区 `{hostId, path, branch?, name?, isWorktree?}`；目录不可访问/删除失败保留记录并写 `status:"error", lastError:"删除失败：…"`（撑起红色 `NO`/「删除失败」） | `Project`/`Workspace`（含聚合 `status/badge/error`） |
| GET；POST | `/needs?status=pending&botId=`；`/needs/{id}/answer` `/deny` | Needs-you 队列与答复（07 §3.7）；已处理/过期 409 | `Need[]` / `Need` |
| POST | `/workspaces/{id}/open`（产品扩展，见 09） | 返回打开方式：`{action:"terminal"|"files"|"copy", hostId?, path, command?}`；仅已绑定主机或本机 | `{action}` |
| GET | `/events` | SSE：`bot.updated, chat.updated, message.created, needs.created, needs.resolved, workspace.updated, run.updated`（`Last-Event-ID` 回放，落后过多 `snapshot`） | `text/event-stream`，15s `: ping` |
| GET/PATCH | `/config` | 并发上限、保留天数、默认 agent/模型、浏览器/Webhook 通知开关（严格 JSON，未知字段 400） | `{config}` |
| POST | `/runtime/credentials` 等（06 §3.11） | API Key 加密存储，只回显 hint；非敏感设置不放 Key | `{hint, hasKey}` |
| * | `/worker/*` | worker 本地回调（能力令牌，公开前缀，04 §3.8/07 §3.12） | 仅环回 + `X-OrcaBots-Worker-Token` |

```ts
// 核心 DTO 草案（Go struct 见 04/05；前端类型见 03）
type BotNode struct {
  ID, Name, Avatar, Agent, Model, Specialty, Status string // status: idle|working|needs_you|error|paused
  RunningDispatches, PendingNeedsYou, Unread int
  Chats []ChatBrief
  Workspaces []WorkspaceBrief // 该 bot 被指派的 workspace + 聚合状态
  LastActivityAt string
}
type ChatBrief struct { ID, Title, LastText, LastActivityAt string; Home, Unread bool; UnreadCount int; ActiveRunID string }
type WorkspaceBrief struct { ID, Name, ProjectID, ProjectAbbr, Status string; ActiveDispatches int; LastActivityAt string; HostID, HostName, HostOffline string; Error *{Code, Message string} }
type ProjectNode struct { ID, Name, Abbr, Color string; Workspaces []WorkspaceBrief; Hosts []HostRef }
```

### 3.5 用户故事与验收标准（v1 必做 14 条；INVEST 粒度）

| ID | 角色/场景 | 故事 | 验收标准（可测） |
| --- | --- | --- | --- |
| US-01 | owner 首次使用 | 我想在「功能大全 → Bots」看到空状态并 3 步内新建一个 Bot（名字/agent/默认目录） | 空状态有主按钮；创建后左栏出现条目；`GET /sidebar` 含该 bot；审计有 `bot.create`；若未装 `claude`/`codex` 显示「去软件中心安装」与一键跳转 |
| US-02 | owner | 我想点某 Bot 的「主聊天」直接发消息，看到流式回复与用时/模型 | 发送后出现 user 消息 + bot 占位（状态"思考中"）；增量文本随 SSE 追加；终态后有 `finished_at` 与 token/耗时（若 CLI 提供）；刷新后消息仍在 |
| US-03 | owner | 我想为同一 Bot 新建「在么」这样的第二个聊天，各聊各的上下文互不污染 | 新建聊天默认标题可编辑；两条聊天各自发消息，消息/run 的 `chat_id` 隔离；聊天数量 =2；`closed` 聊天默认不显示 |
| US-04 | owner | 我想把 terminal-console 加为项目，并给它加 main / 20261220 两个工作区，给 Bot 指派其中一个 | 项目区显示缩写徽章（取前 2 字母大写，可改）；工作区编辑时校验路径存在且为本机绝对路径或已存主机；指派后 Bot 条目下出现该 workspace |
| US-05 | owner | 我在聊天里说「把这 3 个模块并行设计一下」，希望自动拆成 3 个 worker 并行，各产出文档 | 1 条消息触发 Run；左栏 workspace 条目出现旋转；并行数 ≤ 设置上限；完成后 chat 内出现聚合回复，附各 worker 产物链接（文件路径/摘要） |
| US-06 | owner | 我想在某工作区上开一个 git worktree（并行分支）作为新工作区 | 仅当 workspace 是本机 git 仓库且 git 可用；worktree 创建到 `<repo>/.worktrees/<name>` 或配置根（08 校验路径）；失败给出中文原因（非 git 仓库/分支已存在/磁盘不足） |
| US-07 | owner | worker 要执行危险命令或向我提问时，我不想盯着屏幕；左栏显示 `💬 1` 与 Needs you，铃铛计数 +1，浏览器可弹通知 | SSE 到达 ≤3s；点击徽标直达待办；回答「批准」后 worker 继续；「拒绝」带原因后 worker 收到拒绝并调整；操作后徽标归零 |
| US-08 | owner | 某个工作区操作失败（如删除目录失败），我要一眼看到红色「删除失败」并能重试/看日志 | dispatch 失败→ workspace 条目红徽标（`error_code=fs.delete_failed` 等），hover 显示原因；点开显示日志尾部与「重试」按钮；重试生成新 attempt |
| US-09 | owner | 我想暂停一个 Bot（下班/配额）而让运行中的任务收尾 | pause 后新消息返回 409 中文提示；现有 worker 完成；条目变半透明；resume 恢复 |
| US-10 | owner | 我想在 Bots 面板里点「在终端打开此工作区」，回到宿主的终端/文件模块处理 | 本机工作区→打开终端/文件面板（若 v1 终端仅支持 SSH 主机，则本机工作区只提供「文件」与「复制路径」，见 §5.3）；主机工作区→`emitOpenHost(hostId)` 打开终端并 `cd <path>`（经 `emitSendCommand`，不自动回车前可编辑） |
| US-11 | owner | 我希望所有 Bot/聊天/工作区操作和 worker 审批都进「会话记录」审计，但不泄露 API Key 与明文消息全文 | `/api/audit` 出现 `type=plugin` 事件，`meta` 仅含 id/标题摘要；发送 Key 的内容不出现在审计 |
| US-12 | owner | 我关闭浏览器再回来，左栏折叠状态、上次选中的 Bot/聊天、工作区展开态仍在；重启 `nebula` 后数据不丢 | 偏好存 `settings.ui.orcaBots.*`（`useUiPref`）；数据存 SQLite（05 定表）或 `<DataDir>/orca-bots/`；重启后 `GET /sidebar` 一致 |
| US-13 | 管理员 | 我想在插件管理禁用/启用 orca-bots：禁用后 API 409、Hub 卡片与导航消失、SSE 断开重连提示；启用后恢复且数据仍在 | 与现有内置插件行为一致（`handlePluginAPIProxy` 409；`nebula:plugins-changed` 刷新）；禁用期间 worker 被停（关停钩子） |
| US-14 | owner | 我想让 Bot 在每天 9 点自动巡检（或由 webhook 触发），并在需要我时通知 | v1：设置里有「定时任务」仅支持 cron 表达式+目标 workspace，到点在该 bot 建一条 system→user 消息并起 Run；失败/需人时走 US-07 |

### 3.6 关键用户旅程（一条消息的一生）

```
用户输入「把这 3 个模块并行设计一下」
  → POST /chats/{id}/messages {clientMsgId}          [chat.updated 徽标/摘要]
  → 07 Planner 产出 Run+3 Task（或先 plan_approval 进 Needs-you）
      ├─ 若 requirePlanApproval：item(needs_you) → 左栏『计划待批准』→ 用户点批准 → 继续
  → 调度器 3 个 worker（06 本地 CLI）→ 阈值并发；workspace 条目 ● working ⟳
      ├─ worker 问「可以删 build/ 吗？」→ POST /worker/ask → item(needs_you, kind=permission)
      │      → SSE needs.created → 左栏 💬 1 / 铃铛+1 / 浏览器通知 → 用户批准 → 回答写入 → worker 继续
      └─ 某 worker 失败（fs.delete_failed，transient 耗尽）→ red badge `删除失败`；chat 内附错误卡（重试/看日志/改指令）
  → 全部终态：聚合 result_md → bot 消息 → chat 摘要更新，未读 +1（若用户不在该聊天）
  → 通知（browser/webhook，按设置）；审计汇总（runId, taskCount, 状态）
```

### 3.7 产品级状态与保留（默认值，最终由 05 定稿）

- 保留：消息/事件默认 30 天（`retentionDays` 可配 7–365），Item done/canceled 保留 90 天；worker 日志每 dispatch 上限 2MB；超过上限只留尾部并标记 `truncated`。
- 删除 Bot：默认**归档**（`archived_at`），7 天内可恢复；「彻底删除」需输入 Bot 名称确认并连同 chats/items/workspaces 指派关系删除（不删项目目录/工作区文件，绝不删盘上文件）。
- 删除 Workspace：只解除指派与记录，不删除磁盘目录；若目录消失，条目显示红色「目录不存在」而非自动清理。
- 并发上限：全局 4、单 bot 2、单 workspace 1（写锁），鉴权/用户可调（≤ 8）；超限消息保持 `queued` 并在 chat 显示排队位置。

## 4. 集成点与需新增的宿主能力（精确到文件+函数）

### 4.1 后端（Go）

| # | 文件/符号 | 改动 | 说明/联动 |
| --- | --- | --- | --- |
| 1 | `internal/orcabots/builtin.go`（新） | `init()`：`builtin.Register(Definition{ID:"orca-bots", Name:"Bots", Icon:"Bot", Color:"#22d3ee", Category:"ai", Permissions: ["api:proxy","notifications","terminal:write","hosts:read"], Backend:&Backend{Mode:"native"}, Contributes: Panels{{ID:"orca-bots", Title:"Bots", Icon:"Bot", Type:"native", Entry:"OrcaBotsPanel", Order:72, Category:"extension", Description:"多 bot 会话 · 项目工作区 · 任务编排 · Needs you"}}})`；`builtin.RegisterNative("orca-bots", func(deps builtin.Deps) http.Handler { return NewHandler(deps) })` + `builtin.RegisterLifecycle(...)`（**与 04 §3.3 定义逐字段一致**） | 必须过 `manifest.go` `ValidateManifest`（描述 ≤120 字符；category 白名单；`Bot` 图标需在前端 `ICON_MAP`/`PLUGIN_ICONS` 补映射）；order 避开现有 60–70；构造器内不调 `GetDeps`（`SetDeps` 持锁，见 04 §2 注） |
| 2 | `internal/api/orcabots_builtin.go`（新） | 一行 `import _ "github.com/nebula-console/nebula/internal/orcabots"`（仿 `internal/api/nginx_builtin.go`），不改 `server.go` 的路由声明 | init 注册顺序：`api.New` → `initPlugins`（`plugins.New` 枚举 `builtin.All()`）→ `builtin.SetDeps` 触发工厂。因包在 `api` 内 blank import，init 一定先于 `New` |
| 3 | `internal/plugins/builtin/builtin.go` `Deps`（L107） | **以 04 §3.5 为准**：新增 `DB DBHandle`（`ExecContext/QueryContext/BeginTx/Generation`）、`BaseURL string`（复用 `server.go` L88 `apiBase`）；新增 `Lifecycle{Start,Stop,Refresh,Health}` + `RegisterLifecycle/LifecycleStart/LifecycleStop/LifecycleStopAll/LifecycleRefresh/LifecycleHealth`；新增 `RegisterPublicAPI(pluginID, prefix string, guard func(*http.Request) bool)` / `PublicAPIAllowed(r) (string, bool)` | 06/07 共用同一组类型；`builtin` 不 import `store`；现有 9 个内置插件零改动（零值安全） |
| 4 | `internal/api/builtin_db.go`（新）与 `internal/api/server.go` `initPlugins`（L85） | `builtinDB`（`atomic.Pointer[store.Store]` + `Generation()`），`Server.pluginDB` 传给 `SetDeps`；`afterRestore()` 更新指针并触发 `LifecycleRefresh` | 备份恢复后 `ensureSchema` 幂等重跑；`Config` 可加 `BotsMaxAgents`（06 §4-7） |
| 5 | `internal/plugins/manager.go` `StartAllAsync`(L358)/`Enable`(L510)/`Disable`(L535)/`Restart`(L554)/`StopAll`(L379)/`Health`(L630)；`internal/api/stub_misc.go` `Shutdown()`(L14)；`cmd/nebula/main.go` L186 | 内置插件启停走 `LifecycleStart/Stop`（放锁外）；`BeginShutdown()` 先 `LifecycleStopAll(ctx 3s)`（关 SSE、停 worker）再 `httpSrv.Shutdown`，避免 SSE 每次等满 5s | 禁用仍由代理返回 409；引擎随 Stop 真正停，不删数据 |
| 6 | `internal/api/auth_middleware.go` `authWrap` | 在「步骤 4 所有 /api/* 需登录」之前：路径命中 `_, ok := builtin.PublicAPIAllowed(r)` 且 `guard`（`X-OrcaBots-Worker-Token` 头非空）为真 → 跳过 Cookie/CSRF 放行；其它一律不变 | 仅注册 `/api/plugins/orca-bots/api/worker/` 前缀（04 §4-6、07 §3.12） |
| 7 | `internal/api/plugins.go` `handlePluginAPIProxy` | 无需改动转发；确认 native 分支对 SSE 设置 `http.Flusher`（`apiJSONWriter.Flush` 已转发），SSE 响应由 handler 自设 `X-Accel-Buffering: no`、`Cache-Control: no-store` | — |
| 8 | `internal/api/settings.go` `handleUpdateSettings` | 无需改动（`ui.orcaBots` 作为 `ui` 整对象一部分，`useUiPref` 已整体提交）；如做服务端默认值，仅读 `settings` 不写 | 16KB 限制足够（只存折叠/选中/排序等小值） |
| 9 | `internal/plugins/panelmeta/panelmeta_test.go` | `want` 表加 `"orca-bots": {"extension","多 bot 会话 · 项目工作区 · 任务编排 · Needs you",72,"Bot","#22d3ee","Bots"}` | 与 04 §3.3 清单完全一致；保持 `EnabledPanels` 升序 |
| 10 | `internal/installer/catalog.go` | 不改目录；在 Bots 面板的「agent 未安装」卡片里调用 `/api/install/check` 与 `/api/install/run` 安装 `claude-code`/`codex` | 09 细化 |
| 11 | `internal/sshpkg` / `internal/store` / `internal/audit` | 只读复用：host 离线来自 `ListHosts`；审计用 `Deps.Audit`；本机凭据用 `internal/crypto.EncryptSecret`（06） | 不让 `orcabots` 直接 import `api` |

### 4.2 需要 owner/协调者拍板的产品问题（默认值已给，阻塞=否）

| # | 问题 | 默认方案 | 备选 |
| --- | --- | --- | --- |
| Q1 | 本机无 ssh 主机时，v1 的 worker 在本机跑还是必须绑定一台 SSH 主机？ | **本机跑**（`/ws/terminal` 目前只支持 SSH 主机；本机工作区的「打开终端」在 v1 仅提供文件/复制路径，v1.1 增本机 PTY，见 `internal/api/ws_terminal.go` `handleTerminalWS` L343：要求 `hostId` 并经 `s.hostCreds(hostID)` 取主机凭据） | v1.1 在 `internal/api/ws_terminal.go` 增加 `hostId=local` 本机 PTY（08 风险更大，另评估） |
| Q2 | Bot 与宿主 Orca 的关系：自研调度 vs 调 `orca orchestration` CLI？ | **自研内置引擎**（06/07），`orca` CLI 作为可选 `adapter=orca`（检测到 `orca` 才出现）。理由：外部 CLI 耦合本机版本与认证、task 状态不在宿主库、Windows 桌面版不可用 | 直接把 `orca bot chats --json` 当只读数据源展示（v2 联动，09） |
| Q3 | 搜索作用域（左栏顶部搜索框） | 搜 Bot 名、聊天标题、项目名/缩写、工作区名、待办标题；消息全文搜索 v1 只搜摘要 + 最近 500 条（05 定索引） | 引入 FTS |
| Q4 | 项目是否自动发现本机 git 仓库/工作目录？ | 手动创建 +「从主机目录添加」快捷；不自动扫描整机 | 自动扫描 `~/orca/workspaces/*`（隐私/性能风险） |
| Q5 | Bot 头像 | 内置预设（`mascot:A1`…`F4` 8–12 个 vector/emoji），无上传 | 自定义图片目录（v2） |
| Q6 | 删除/暂停语义 | 删除=可恢复归档 7 天；暂停=不再接新消息、运行中收尾 | 硬删（不推荐） |

### 4.3 前端（React）

| # | 文件/符号 | 改动 | 说明 |
| --- | --- | --- | --- |
| 1 | `components/plugins/nativePanels.tsx` `NATIVE_PANELS` | 追加 `OrcaBotsPanel: lazyNative<NativePanelProps>("OrcaBotsPanel", () => import("@/components/panels/orcabots/OrcaBotsPanel").then(m => ({default: m.OrcaBotsPanel})))` | 文件结构 `components/panels/orcabots/{OrcaBotsPanel.tsx,BotTree.tsx,ChatView.tsx,WorkspaceView.tsx,NeedsYouBar.tsx,api.ts,types.ts}`（03 定） |
| 2 | `components/hub/HubView.tsx` | `PLUGIN_PANEL_DEFAULTS` 加 `"orca-bots": { desc:"多 bot 会话 · 项目工作区 · 任务编排 · Needs you", category:"extension", color:"#22d3ee", icon: Bot }`；`ICON_MAP` 加 `Bot`（lucide `Bot` 图标） | 避免默认 `Puzzle`；分类落「扩展」不需改 `HUB_CATEGORY_ORDER` |
| 3 | `components/layout/ConsoleShell.tsx` | 不改导航逻辑（由 `contributions` 自动进入「更多」与 `view-plugin-orca-bots`）；`PLUGIN_ICONS` 加 `Bot`（L141，否则「更多」下拉显示 Puzzle）；**可选**：`NativePanelProps` 透传 `onNavigate`/`onNotify` 已有；在 `TopBar` 传入 `needsYouCount`（见 4），或由面板内自取 | `lastView` 恢复对 `plugin-panel:orca-bots:orca-bots` 已支持（L780 校验） |
| 4 | `components/layout/TopBar.tsx` | 铃铛 `div`（L279）改 `button`：`data-testid="topbar-bell"`、红点计数（`needsYou`）、点击 `emitNavigate("plugin-panel:orca-bots:orca-bots")` 并带 query/`uiPref "orcaBots.focus":"needsYou"`；计数来源与 SSE 面板共享（事件 `nebula:orca-bots-needs` 或轻量 store） | 不在此处引入业务请求；默认无数据时保持静默 |
| 5 | `lib/nebula-events.ts` | 新增 `openWorkspace: "nebula:open-workspace"`（`{hostId?, path}`）或复用 `openHost` + `sendCommand`；在 `ConsoleShell` 监听并调用 `openTerminal`/`openFilesForHost`；`PluginFrame.tsx` `KNOWN_VIEWS` 不含插件面板，无需改 | 保持事件总线风格；事件由面板派发、宿主执行 |
| 6 | `components/CommandPalette.tsx` | 面板自动进入「页面导航」；新增分组「Bots」（`api("/api/plugins/orca-bots/api/sidebar?lite=1")`，失败静默）：打开 Bots、处理 Needs-you(N)、每个 Bot 的主聊天 | 低耦合：仅在命令面板打开时懒加载；插件返回 409 时不报错 |
| 7 | `lib/ui-prefs.ts` 使用方 | 面板内 `useUiPref("orcaBots.leftWidth",320)`、`"orcaBots.collapsedBots"`、`"orcaBots.lastBot"`、`"orcaBots.lastChat"`、`"orcaBots.lastWorkspace"` | 均为小对象；遵循整对象提交约束 |
| 8 | `components/plugins/types.ts` | `PERMISSION_LABELS`/`CATEGORY_LABELS` 无需改；`PluginView.contributes` 自动显示面板与（可选）snippets 数量 | 若新增权限名需改 `manifest.go PermissionLabels` + 此处（08 决策） |

### 4.4 需新增的宿主能力清单（给协调者汇总）

1. `builtin.Deps` 扩展（以 04 §3.5 为准）：`DB DBHandle`（`ExecContext/QueryContext/BeginTx/Generation`）、`BaseURL`、`Lifecycle` 四个钩子、`RegisterPublicAPI/PublicAPIAllowed`（与 06/07 共用；若前端铃铛需要服务端聚合，再评估是否加 `Events` 钩子）。
2. `authWrap` 的能力令牌公开前缀（仅 worker 回调）。
3. `TopBar` 铃铛可点击 + 未读计数注入通道（前端）。
4. 可选：`Config.BotsMaxAgents/BotsDataDir`、`NEBULA_BOTS_*` 环境变量。
5. 可选（v1.1）：本机 PTY 终端（`hostId=local`），否则本机工作区不能一键进宿主终端（Q1）。
6. 可选：只读快捷命令贡献（`Contributes.Snippets`）与终端右键菜单（`TerminalMenu`）用于「等待审批」「最近会话」——v1.1 再做，避免提示注入风险（08）。

## 5. 与现有模块的关系（复用 / 联动 / 不碰）

| 现有模块 | 关系 | 具体方式（v1） | 明确不做什么 |
| --- | --- | --- | --- |
| 插件系统（内置 native） | **承载** | `orca-bots` 作为第 10 个内置插件：启停、日志（native 无 sidecar 日志）、贡献点、Hub、命令面板、`nebula:plugins-changed` | 不改 `manifest.go` 校验规则；不新增贡献点类型（先复用 `panels`；`snippets` 留 v1.1） |
| 功能大全 Hub | 入口 | 卡片「Bots」（扩展分区，`nav-plugin-orca-bots`、`hub-card-plugin-panel:orca-bots:orca-bots`）；**不加入 `DEFAULT_PINNED_KEYS`**（避免改动现有 Hub 默认测试） | 不新增 HubCategory（`extension` 已存在） |
| 主机管理 | 数据依赖 + 深链 | 只读 `/api/hosts` 显示工作区主机与离线时长（`lastStatus/lastCheckedAt`）；工作区绑定 `hostId` 可选；`emitOpenHost` 打开终端 | 不复制主机凭据；不通过 `builtin.Deps.HostCreds` 在 v1 远程执行（06 §3.10 v1.1） |
| 终端 / tmux | 联动 | 主机工作区一键「在终端打开」→ `emitOpenHost` + 可选 `emitSendCommand("cd <quoted path>", {appendEnter:false})`（先写入不执行，防注入）；本机工作区只提供文件/复制路径（Q1） | 不在终端里自动跑危险命令；不改 `/ws/terminal` 鉴权 |
| 文件管理 | 联动 | 工作区「浏览文件」→ 若 hostId 存在走 `openFilesForHost`（`handleOpenFiles`）；本机目录 v1 仅显示路径/复制 | 不绕过 SFTP 权限校验；不做本机文件编辑（v1.1） |
| 软件中心 | 依赖引导 | 检测 `claude`/`codex`（06 doctor）→ 缺则卡片链接 `software` 视图与对应工具 id | 不在面板内直接执行 npm/apt 安装（统一走软件中心安装流） |
| 批量执行 | 语义区分 | 批量执行=一次性向多主机发命令；Bots=AI 代理任务与对话 | 不把 batch 执行记录混入 chat |
| 监控告警 | 通知复用/边界 | 复用浏览器 `Notification` 模式与 sonner toast；告警通道（webhook/browser）是监控自己的，Bots 的 `ob_outbox` 独立配置（07 §3.9） | 不把 Needs-you 写进监控告警历史 |
| 会话记录/审计 | 写入 | 所有 CRUD、消息发送（只记摘要/长度）、审批、重试、启停写 `Deps.Audit("plugin", ..., meta)`；`meta` 字段名规避 `SensitiveMetaKeyParts` 脱敏误伤，但 Key/完整 prompt 不写入 | 不把整个聊天正文复制进审计（体积/隐私） |
| 快捷命令 | v1.1 只读贡献 | `Contributes.Snippets` 提供「列出待审批」等只读命令（`fromPlugin/readOnly` 机制现成） | v1 不贡献；不提供可编辑/可删除的插件命令 |
| 顶栏 / 命令面板 / 移动端抽屉 | 导航 | 顶栏「更多」+ 铃铛；命令面板「Bots」分组；≤1024px 面板内抽屉、≤640px 单栏 | 不改 `Sidebar.tsx` 主机侧栏与 `sidebar-hosts` testid |
| 插件管理界面 | 启停 | 卡片显示「Bots」、贡献「面板 1」、内置徽标、不可卸载、可禁用（禁用后 worker 停、SSE 断） | 不新增插件权限（若有由 08 决策后追加 `PermissionLabels`） |
| 登录鉴权 / CSRF | 复用 | 所有 `/api/plugins/orca-bots/api/*`（除 worker 回调）走现有 Cookie/Token + CSRF；`lib/api.ts` 自动带头 | 不新增端口/监听地址（native 进程内）；不绕过鉴权 |
| 数据库/备份 | 持久化 | 表前缀 `ob_`（05 定稿）或 KV；随 `nebula.db` 备份；工作区文件不在备份内（与插件目录一致） | 不把大日志塞进 kv JSON |
| verify-all | 验收 | 新脚本 `scripts/verify-orcabots.mjs`（API e2e，3091 端口）、`scripts/verify-orcabots-ui.mjs`（Playwright，3421 端口）自动发现；在 `KNOWN` 加超时（分别 480/720） | 不修改 `verify-all.mjs` 发现逻辑 |

## 6. 风险与取舍

| # | 风险/取舍 | 影响 | 缓解 | 选择理由 |
| --- | --- | --- | --- | --- |
| R1 | 内置 native vs 外部 sidecar+iframe 插件 | native 不能 zip 分发；外部插件无法直接用 `builtin.Deps`/本地 Go 能力、iframe 沙箱下 SSE/PTY/进程管理受限（PLUGIN-SDK.md §4/§11） | v1 内置；HTTP+SSE 协议与清单字段保持可外置（04 详述）；外部版仅复用 `/api/plugins/<id>/api/*` 约定 | owner 要「作为插件集成」且宿主是单二进制；内置体验与 nginx 等 9 个插件一致、回归可控 |
| R2 | 产品范围膨胀（仿 Orca 全功能） | 工期不可控、与 06/07 重叠 | 按 §1.2/§1.3 分 v1/v1.1/v2；v1 不做 Slack/GitHub/远程 agent/记忆/技能 | 先把「左栏 + 聊天 + 工作区 + Needs-you」闭环跑通，价值最高 |
| R3 | 本机工作区无法在宿主终端打开（`/ws/terminal` 只接 SSH 主机 `hostId`） | 用户点了「终端」落空 | v1 明确只提供文件/复制路径，文案说明；v1.1 评估本机 PTY | 本机 PTY 是独立安全面（08），不阻塞 v1 |
| R4 | 第 10 个内置插件触发旧断言/关键词冲突 | `verify-plugins-ui` / `verify-hub-meta` / `verify-hub-ui` 计数或搜索断言失败 | 测试为 `>=` 下限；卡片标题「Bots」、描述避开 `docker`/`fail2ban`；实施时在 `panelmeta_test.go` 与 `verify-hub-meta.mjs` 的 `BUILTIN_PANELS` 加一项（脚本是「9 个映射一致」的逐项比对，非计数问题） | 小改动且测试意图不变 |
| R5 | 状态聚合不正确导致左栏误导（如 worker 卡在 running） | 用户误以为在干活 | 后端聚合以 `last_heartbeat_at` 超时（60s）判 `lost`；前端 spinner 超过 `taskTimeoutMs` 变静态并显示「响应迟缓」 | 与 07 看门狗一致 |
| R6 | 删除 Bot/工作区误删文件 | 数据丢失 | 删除只动元数据与指派，绝不动磁盘（§3.7）；工作区目录不存在仅标红 | 与「项目/工作区只是引用」概念一致 |
| R7 | 搜索/密码/API Key 通过聊天进入 DB | 凭据泄露 | Key 只走 06 凭据接口并加密；聊天正文保存但不进日志/审计；08 细化脱敏 | 06 §3.7/§4-8 已覆盖 |
| R8 | SSE 长连接与 `nebula` 反向代理/桌面壳 | 断线、内存/并发 | 复用 `apiJSONWriter.Flush`；15s ping；`Last-Event-ID` 回放 + 5s 轮询兜底；主区在多标签时单例连接 | 与 07 §3.12 一致 |
| R9 | 用户不关心并行/审批，只想要「一个能聊的 AI 面板」 | 认知负担 | 默认模式 `auto` 不强制 plan 审批；Needs-you 仅危险操作/提问触发；Bot 可设「只聊天不指派工作区」 | 对齐 Orca 简单路径（截图主聊天直接可用） |
| R10 | Windows 桌面版（`cmd/nebula-desktop`） | 进程组/路径语义差异、包体积 | 06 的 proc_unix/proc_windows 复用；工作区路径用 `filepath.IsAbs`；不引入新 npm 依赖（仅用 lucide + 现有 ui） | 桌面端随现有 `verify-desktop` 交叉编译验证 |
| R11 | 多用户未来 | 当前单用户 admin，`X-Nebula-User-Id: local` 硬编码 | 05/08 预留 `owner_id` 字段（默认 `local`），不建多租户逻辑 | 不提前抽象 |

## 7. 验收检查点（可逐条验证）

**产品/功能（Playwright 或 API）**

1. 启停：全新数据目录启动 → `GET /api/plugins` 含 `orca-bots`（`builtin:true, enabled:true`）；`GET /api/plugins/contributions` panels 含 `{pluginId:"orca-bots", id:"orca-bots", type:"native", entry:"OrcaBotsPanel", category:"extension", title:"Bots", order:72}` 且 description ≤120；禁用后 `/api/plugins/orca-bots/api/sidebar` 返回 409，Hub 无该卡片；重新启用恢复且数据还在。
2. Hub/导航：`view-hub` 有 `hub-card-plugin-panel:orca-bots:orca-bots`（「Bots」），`nav-plugin-orca-bots` 唯一；命令面板「页面导航」有 Bots；`lastView=plugin-panel:orca-bots:orca-bots` 刷新后恢复；`sidebar-hosts` 主机侧栏不受影响。
3. 空状态与引导：无 Bot → 左栏空状态含「新建 Bot」主按钮；无 agent 二进制时显示「未检测到 claude/codex」+ 跳转软件中心。
4. US-01/02：新建 Bot → 主聊天发「你好」→（fake agent 或真实 claude）返回回复；`GET /chats/{id}/messages` 含 user/bot 各 1 条；`data-testid="bot-node-<id>"`、`chat-node-<id>-home` 可见且摘要/相对时间更新。
5. US-03：同一 Bot 建第二个聊天并发送；`/sidebar` 中该 bot `chats.length=2`，两条消息 `chat_id` 不同、内容不串。
6. US-04/05/06：创建项目 `terminal-console`（缩写 `TC`）、两个 workspace 并指派；发送并行任务 → SSE 出现 `run.updated`、工作区 spinner、完成后 chat 聚合消息；worktree 创建失败（非 git 目录）显示中文原因而非 500。
7. US-07：fake worker 发出 ask → ≤3s `bot-node` 出现 `💬 1`、`needs-you-row`、`topbar-bell` 计数 1；批准后 worker 收到 answer 并结束，徽标归零；拒绝带理由同样闭环；未读聊天条目未读数正确。
8. US-08：fake worker 以 `fs.delete_failed` 失败 → workspace 条目 `data-error="true"`、红色徽标文案含「删除失败」，点击可见日志尾部，「重试」生成 attempt=2。
9. US-09：pause 后 `POST /messages` 返回 409 中文；resume 后可发。
10. US-10：主机工作区「在终端打开」→ `view-terminal` 激活且对应 host 标签存在、路径以不执行方式写入（或按 Q1 文案说明本机工作区仅复制）；`emitOpenHost` 路径可测。
11. US-11：`/api/audit?type=plugin` 含 `Bots:` 事件且 `meta` 无 API Key/完整消息正文（用含 `sk-` 的假 Key 做负向断言）。
12. US-12：拖动/折叠/选中后刷新，`settings.ui.orcaBots` 保留；重启服务后 `GET /sidebar` 与重启前一致。
13. 回归：`go test ./...`、`npm run typecheck`、`npm run build:web`、`verify-plugins`、`verify-hub-ui`、`verify-hub-meta`、`verify-plugins-ui` 通过；新增 `scripts/verify-orcabots.mjs`、`scripts/verify-orcabots-ui.mjs` 在 `verify-all --list` 中被发现并 PASS；无 console/page error、无失败网络请求（SSE 需在脚本内处理长连接，避免误报 failedRequests）。
14. 响应式：1280×800 双栏、1024×768 左栏抽屉、390×844 单栏且返回按钮可达（截图存 `docs/screenshots/orcabots/`）。

**文档一致性**

15. `docs/PLUGIN-SDK.md` 第 10 节的内置插件列表/描述补充 `orca-bots`（或新增 `docs/GO-orcabots.md` 记录实现，10 定）；`panelmeta_test.go` 9→10 项映射一致；`scripts/verify-hub-meta.mjs` `BUILTIN_PANELS` 追加一项且顺序断言通过。

## 8. 一句话结论

**把 Orca 左栏抽象成内置 native 插件 `orca-bots`（第 10 个内置插件，`category:"ai"`，面板落 Hub「扩展」分区）：以 Bot → Chat → Workspace/Project → Item(Needs-you) 为产品骨架，复用宿主插件注册/代理/SSE/鉴权/审计/Hub/命令面板/Toast，新增 `builtin.Deps` 的 KV、事件、关停钩子与 worker 回调公开前缀；v1 只做本机执行、本地目录工作区与 Needs-you 闭环，明确不碰现有主机侧栏、不复制监控告警通道、不提前做远程/多用户/记忆。**
