# 09 集成点与扩展设计（Hub / 顶栏 / 命令面板 / 右键 / 终端联动 / 主机与项目映射 / worktree / 跨插件协作 / MCP 与外部 bot / 对外 API 与 Webhook / i18n）

> 视角 09 / 10。只写设计，不改代码。本文回答：内置 native 插件 `orca-bots` 除面板自身外，**如何嵌进宿主已有的一切入口**、如何与其他内置插件/主机/终端/文件协作、如何被外部自动化（API Token、Webhook、MCP、Orca 桌面）触达，以及文案国际化策略。数据表、执行引擎、安全细节、像素分别以 04/05/06/07/08/02/03 为准，本文只给**集成契约与宿主改动点**（精确到文件+函数行号）。

## 1. 目标与范围

- **v1 必须**：Hub 卡片/分类、顶栏「待你处理」铃铛、命令面板 Bots 分组、主机右键「交给 Bot 处理…」、终端/标签右键「把选中内容发给 Bot…」、工作区「在终端打开 / 在文件管理打开」（SSH 主机）、主机↔工作区映射与删除降级、深度链接（`?view=plugin-panel:orca-bots:orca-bots&…`）、对外 REST + API Token、入/出站 Webhook、i18n 骨架、跨插件深链。
- **v1.1 可选**：本机 PTY 伪主机（工作区 `hostId=""` 开终端）、出站 MCP 配置管理、NEBULA Bots 作为 MCP Server、Orca 只读镜像/委托、监控告警→Bot 事件桥、`ai` Hub 分类、多语言 `en-US`。
- **不做**：Slack/Linear/GitHub/飞书 原生连接器、Orca 移动 App 配对、跨库同步、外部 sidecar+iframe 版插件（协议保持可外置，选型见 01/04）。

## 2. 现状分析（真实路径与符号）

### 2.1 宿主已具备、可直接复用的集成点（已核实）

| 领域 | 现状（文件 : 符号/行） | 对本插件的意义 |
| --- | --- | --- |
| 动态面板导航 | `components/layout/ConsoleShell.tsx`：`BASE_VIEW_KEYS`(L97)、`QUICK_VIEW_KEYS`(L116)、`pluginPanelViewKey`(L124)、`parsePluginPanelView`(L128)、`fetchPluginPanels`(L729) 拉 `/api/plugins/contributions`，`plugin-panel:<pluginId>:<panelId>` | 注册 `Panel{ID:"orca-bots",Order:72,Category:"extension"}` 即自动出现 `nav-plugin-orca-bots` / `view-plugin-orca-bots`；**无需改 ViewKey** |
| 当前视图恢复 | `ConsoleShell.tsx` L742–785：读 `ui.lastView`（`lib/ui-prefs.ts` `getUiPref` L196 / `useUiPref` L271），`plugin-panel:` 待贡献加载后校验 | 深度链接可在此处优先于 `lastView` |
| Hub | `components/hub/HubView.tsx`：`HUB_CATEGORY_ORDER`(L60)=`core/hosts/web/data/monitor/extension`、`HUB_CATEGORY_META`(L62)、`PLUGIN_PANEL_DEFAULTS`(L203)、`ICON_MAP`(L215)、`pluginPanelToCard`(L246)、`DEFAULT_PINNED_KEYS`(L269) | 面板元数据自动生成卡片 `hub-card-plugin-panel:orca-bots:orca-bots`；需补 `Bot` 图标映射 |
| 命令面板 | `components/CommandPalette.tsx`：`NAV_ITEMS`(L133)、`PALETTE_PLUGIN_ICONS`(L148)、`loadData`(L280，`Promise.allSettled` 3 项)、`groups`(L390)、`navigate`(L346 接受 `plugin-panel:`)、截断上限(L536–545) | 可新增「Bots」分组 + 第 4 个静默请求；图标表缺 `Bot` |
| 顶栏 | `components/layout/TopBar.tsx` L279–281 铃铛是**不可点的占位 `div`**，无未读数 | 03 已设计 `notifications`/`onOpenNotifications` props，本文约定数据与跳转 |
| 主机右键 | `components/context/HostContextMenu.tsx` `HostMenuActions`(L34–62)、`useHostContextMenu`(L73)，分组「连接/工具/tmux/管理」，`ctx-host-*` testid | 可扩展可选 `onAskBot?` 新增「Bots」组 |
| 终端右键 | `components/context/TerminalContextMenu.tsx`：`TerminalMenuActions`(L57)、`openTerminalContextMenu`(L177)、标签 `openTabContextMenu`(L559)、插件静态命令(L377–390，来源 `contributes.terminalMenu`)、`extractTerminalBufferText` | 选区/缓冲区文本可直接取出；静态 `terminalMenu` 无上下文，不适合 Bots |
| 终端宿主 | `ConsoleShell.tsx`：`openTerminal`(L544)、`openNewTerminalTab`(L562)、`runForHost`(L696)、`sendCommandWhenReady`(L650)、`handleOpenHost`(L822)、`nebula:open-host` 监听(L870)；`lib/nebula-events.ts` `emitOpenHost` 只带 `{hostId}`；`lib/tmux.ts` `shellQuote`(L56) | 「在终端打开工作区并 `cd`」只需扩事件 detail |
| 文件管理 | `ConsoleShell.tsx` L475 `openFilesForHost`、L1526 `<FileManagerPanel …>` **未传 `initialPath`**（`FileManager.tsx` L81 已有该 prop） | 打开工作区目录需补 `initialPath` 状态 |
| 终端 WS | `internal/api/ws_terminal.go` `handleTerminalWS`(L343)：只认 `hostId`（`hostIDRe` L37 `^[a-zA-Z0-9_-]{1,64}$`）→ `s.hostCreds`；`GET /api/sessions/{id}/log`（`handlers_core.go` L368） | 没有「本机」伪主机；本机工作区 v1 不能开终端 |
| 鉴权 | `internal/api/auth_middleware.go` `authWrap`(L111)：Cookie 或 `bearerToken`(L24，`Authorization: Bearer` / `X-API-Token`)；`csrfOK`(L82) 对 Token 豁免；`internal/api/auth.go` `handleAuthCreateToken`(L284) 生成 `nb_<64hex>` | 对外 API 与 MCP 用宿主 Token 即可，**不需新鉴权机制**；入站 Webhook 需公开前缀钩子 |
| 插件代理 | `internal/api/plugins.go` `registerPluginRoutes`(L40)、`handlePluginAPIProxy`(L512)：native 分支剥 `/api/plugins/<id>` 前缀；`apiJSONWriter.Flush/Unwrap`（`security.go` L130） | SSE/NDJSON 已可流式；禁用返回 409 |
| 插件清单 | `internal/plugins/manifest.go` `Contributes`(L38)、`PanelSpec`(L46)、`PanelCategoryLabels`(L57)、`PermissionLabels`(L149)；`internal/plugins/builtin/builtin.go` `Panel`(L18)、`Deps`(L107) | 新贡献点/权限需同步白名单 |
| 监控告警 | `internal/monitor/engine.go` `applyOutcome`(L444)、`deliverChannels`(L187)、`SendWebhook`(L136)；`MonitorCenterPanel.tsx` L198–210 浏览器通知先例 | 出站 Webhook 独立实现（07），不共用监控通道；告警→Bot 需事件总线 |
| 深度链接 | `internal/api/server.go` L458–484 SPA fallback：任何非静态路径回 `index.html`，查询串被忽略；但 `ConsoleShell` 不读 `location` | 用 `?view=…&bot=…&chat=…` 实现冷启动直达，成本低 |
| 审计 UI | `lib/audit-shared.ts` `AUDIT_TYPES`(L5)、`AUDIT_TYPE_STYLES`(L94)；`AuditLog.tsx` L67–68 筛选分组 | `bots-*` 类型需要登记，否则只能落入兜底样式 |
| i18n | 无框架；`index.html` `lang="zh-CN"`；`lib/utils.ts` `formatRelativeTime`(L44) 硬编码中文且被多个面板共用 | Bots 自建插件内 i18n，不改共享工具 |
| 本机 Orca CLI | `orca bot list --json` → `{bots:[{id,name,agent,paused,specialty,chats:{count,home}}]}`；`orca bot chats --bot X --json` → `{chats:[{id,title,lastActivityAt,lastAsked,lastSaid,home,closed}]}`；`orca bot item list --bot X --json`；`orca orchestration send --to bot:<name> --chat <id> --type question\|handoff`；`orca host list --json` | 只读镜像与可选委托；调用 `send` 有外部副作用，必须显式确认 |

### 2.2 缺口

1. 顶栏无通知中心；命令面板看不到 Bot/聊天/待办；主机与终端右键没有 Bots 入口；`nebula:open-host` 不能带 `cwd`；`FileManagerPanel` 没接 `initialPath`。
2. `PluginFrame.tsx` `KNOWN_VIEWS`(L32) 不含 `hub` 与 `plugin-panel:*`（仅靠 ConsoleShell 传入的 `onNavigate` 兜底）；`ConsoleShell` 给插件面板的 `onNavigate`/`hostId` 不能指定「目标主机」，跨插件跳转会落到当前选中主机。
3. 没有跨插件事件总线（`builtin.Deps.Events` 只有单向发布，无订阅/无监控发射点）；`authWrap` 没有公开回调前缀（04/07/08 已提 `RegisterPublicAPI`，本文复用并新增 `/hooks/` 用途）；无 `Config.PublicURL` 导致 Webhook/通知里的链接只能是相对路径。
4. 无 MCP 端点、无入站 Webhook 密钥/去重模型、无 CORS/外部调用文档；无基于查询串的深链入口。

## 3. 详细设计

### 3.1 集成面总览

```
                         ┌───────────────────────── 宿主 ConsoleShell ─────────────────────────┐
  顶栏 🔔(needs) ────────▶│ TopBar.notifications          handleOpenHost / openTerminal         │
  Ctrl+K Bots 分组 ──────▶│ CommandPalette(第4请求 /sidebar?lite=1)   openFilesForHost(+path)     │
  Hub 卡片(extension) ───▶│ view-plugin-orca-bots ──▶ PluginPanelHost ──▶ OrcaBotsPanel(store)  │
  主机右键「交给 Bot…」─▶│ hostMenuActions.onAskBot ──▶ emitBotsIntent ──▶ requestBotsFocus     │
  终端右键「发给 Bot…」─▶│ TerminalMenuActions.onAskBot ─▶ BotsIntent{draft:attachText}         │
  终端「打开工作区」◀────│ nebula:open-host {hostId,cwd?} → openTerminal → sendCommandWhenReady  │
  其他插件面板深链 ◀────▶│ onOpenPluginPanel(pid, panel, {hostId})  setSelectedHostId+navigate   │
                         └───────────────┬───────────────────────────────┬───────────────────────┘
                                         │ /api/plugins/orca-bots/api/*  │ (Cookie / Bearer nb_…)
                         ┌───────────────▼───────────────────────────────▼───────────────────────┐
                         │ native handler (internal/orcabots)       SSE /events  REST /sidebar… │
                         │   ├─ /hooks/{hookId}   ← 外部 Webhook（HMAC，authWrap 公开前缀）       │
                         │   ├─ /mcp              ← 外部 Agent / MCP 客户端（Bearer 宿主 API Token）│
                         │   └─ /worker/*         ← 本地 worker（07 令牌，公开前缀）             │
                         └───────────────┬───────────────────────────────────────────────────────┘
                                         │ 只读桥/事件                 │ 出站
                 monitor.alert 事件 ─────┘                     ob_outbox webhook (HMAC, 07)
                 (builtin.OnEvent)                              + 可选 Orca CLI 只读镜像（v1.1）
```

原则：**Bots 不 import 其他插件 Go 包**（nginx/monitor/db…），跨插件只用 (a) 前端 `onNavigate("plugin-panel:<id>:<id>")` 深链、(b) 宿主事件总线、(c) `HostCreds`+SFTP/SSH 直连主机；其他插件要找 Bots 只用 `emitBotsIntent`。

### 3.2 Hub / 导航 / 顶栏 / 命令面板

| 入口 | 设计 | 关键点 |
| --- | --- | --- |
| 插件清单 | `Panel{ID:"orca-bots",Title:"Bots",Icon:"Bot",Type:"native",Entry:"OrcaBotsPanel",Order:72,Category:"extension",Description:"多 bot 会话 · 项目工作区 · 任务编排 · Needs you"}`（与 01/04 一致；`Color:"#22d3ee"`） | 不改 `HUB_CATEGORY_ORDER`；`extension` 已在白名单。v1.1 可选新增 `ai` 分类：`manifest.go` `PanelCategoryLabels`+`panelCategoryOrder`、`HubView.tsx` `HUB_CATEGORY_ORDER/HUB_CATEGORY_META`、`verify-hub-meta.mjs` `VALID_CATEGORIES` 一处改四处 |
| Hub 卡片 | `ICON_MAP` 加 `Bot`；`PLUGIN_PANEL_DEFAULTS["orca-bots"]` 兜底；`DEFAULT_PINNED_KEYS` 默认**不加**（避免破 `verify-hub-ui.mjs` 固定区断言，用户可自行固定） | 分类筛选由贡献元数据驱动，无额外改动 |
| 顶栏铃铛 | `TopBar` 增 `notifications?:{count:number;title?:string}`、`onOpenNotifications?:()=>void`；`ConsoleShell` 当 `pluginPanels` 含 `orca-bots` 时 `useBotsBadge()`（03 的 store，仅订阅 `counts.needsYou`）；点击 `requestBotsFocus({filter:"needs"})` + `navigate(...)` | 无 props 时保持原占位样式（回归安全）；`data-testid=topbar-bell` / `topbar-bell-badge` |
| 命令面板 | `loadData` 第 4 个 `Promise.allSettled` 项：`api("/api/plugins/orca-bots/api/sidebar?lite=1")`，失败（409/断开）静默不置 `loadError`；`groups` 在「页面导航」后插「Bots」组：`处理 Needs-you（N）`（仅 N>0）、`打开 Bots`、每 bot 的 Home + 最近 2 个聊天（合计 ≤8），keywords 含 bot 名/专长/聊天标题/`bot 机器人 待办` | `run` 调 `requestBotsFocus(...)` 再 `navigate("plugin-panel:orca-bots:orca-bots")`；`PALETTE_PLUGIN_ICONS` 加 `Bot`；`PaletteItem.kind` 复用 `"action"` |
| 深度链接 | `ConsoleShell` 视图恢复(L742)前先读 `new URLSearchParams(location.search)`：`view` 合法（`isViewKey`）则优先于 `ui.lastView`；`history.replaceState` 清掉 `view` 等参数。Bots 侧从同一 query 读 `bot/chat/workspace/filter` 转成 `requestBotsFocus`；出站 Webhook 与通知链接用 `Config.PublicURL + "/?view=plugin-panel%3Aorca-bots%3Aorca-bots&chat=<id>"` | `server.go` SPA fallback 已忽略查询串，无需后端路由 |

```ts
// lib/panels/orcabots/intent.ts（新，模块级 + sessionStorage 队列，最多 10 条、TTL 60s）
export type BotsIntent =
  | { kind: "focus"; botId?: string; chatId?: string; workspaceId?: string; filter?: "all" | "needs" | "working" }
  | { kind: "new-chat"; botId?: string; workspaceId?: string; hostId?: string; path?: string;
      prompt?: string; attachText?: string /* 只填入输入框，绝不自动发送 */ };
export function requestBotsFocus(intent: BotsIntent): void;   // 其他面板 / 命令面板 / 右键 / hash 均可调用
export function consumeBotsIntent(): BotsIntent | null;       // OrcaBotsPanel 挂载/SSE 重连时消费
export function subscribeBotsIntent(fn: (i: BotsIntent) => void): () => void;
```
`ConsoleShell` 监听 `NEBULA_EVENTS.botsIntent`：`requestBotsFocus(detail); navigate(pluginPanelViewKey("orca-bots","orca-bots"))`。若面板已挂载，store 直接消费队列。

### 3.3 右键菜单（主机 / 终端 / 标签）

| 菜单 | 新条目（testid） | 行为 | 启用条件 |
| --- | --- | --- | --- |
| 主机右键 `HostContextMenu` | 新分组「Bots」：`ctx-host-ask-bot`「交给 Bot 处理…」；`ctx-host-new-workspace`「以该主机新建工作区…」 | 前者 `emitBotsIntent({kind:"new-chat",hostId:host.id,prompt:""})` 打开面板并弹出「新任务」草稿（工作区可选，主机预选）；后者 `intent{kind:"focus", filter:"all"}` + 打开新建工作区对话框并预填 `hostId` | `HostMenuActions.onAskBot?` 存在（即 `pluginPanels` 含 `orca-bots`）；未安装/禁用时整组隐藏 |
| 终端内容右键 `openTerminalContextMenu` | 选区存在时「把选中输出发给 Bot…」(`ctx-term-ask-bot`)；否则「把最近输出发给 Bot…」（取缓冲区末 200 行/≤16KB） | `actions.onAskBot(host,{text,source,tabId})` → `intent{kind:"new-chat",hostId:host.id,attachText:<```text 包住>}`；由用户确认后发送 | `TerminalMenuActions.onAskBot?` 且终端已连接；文本经 08 脱敏在服务端再次执行 |
| 终端标签右键 `openTabContextMenu` | `ctx-tab-ask-bot`「在 Bots 中打开此主机的聊天」 | `intent{kind:"new-chat",hostId:host.id,prompt:""}` | 同上 |

不扩展 `contributes.terminalMenu`（静态命令无法带选区/host 上下文）；现有 L377–390 插件命令分组保持不动。

### 3.4 终端联动

1. **工作区 → 终端（SSH 主机工作区）**：Bots 面板调 `emitOpenHost(ws.hostId, {cwd: ws.path})`；`ConsoleShell` 的 `onOpenHostEvent`(L870) 改为：`const tabId = newTab ? openNewTerminalTab(host) : openTerminal(host)`；若 `cwd` 合法（`^/[^\x00-\x1f]{0,1023}$`，且来自 `ob_workspaces.path`）→ `sendCommandWhenReady(tabId, "cd -- " + shellQuote(cwd))`。**不自动执行 `claude`/`codex`**；提供第二按钮「打开并启动 Claude」→ 需 `confirm()`，再发 `cd -- … && claude`（`terminal:write` 权限）。
2. **工作区 → 文件管理（SSH 主机）**：`ConsoleShell` 增 `filesInitialPath` state 与 `openFilesForHost(hostId, path?)`；`NEBULA_EVENTS.openFiles {hostId,path?}` 监听；L1526 传 `initialPath={filesInitialPath}`，切主机/再次打开时清空；`FileManager.tsx` 已以 `initialPath` 初始化 `path`(L217) 并 `loadDir`(L324)，仅需 `key` 或 effect 去重。
3. **本机目录工作区**（`hostId=""`）：NEBULA 终端/文件只认 `hosts` 表（`handleTerminalWS` L343 强校验 `hostCreds`），v1 两个按钮置灰并 tooltip「本机工作区：v1 请在控制台主机终端手动 `cd <path>`」，提供「复制 `cd` 命令」按钮。v1.1 由 06 的本地 PTY 提供伪主机 `__local__`：`handleTerminalWS` 在 `hostID=="__local__"` 分支跳过 `hostCreds` 直接起本地 shell（需 `creack/pty` 或平台等价物，新宿主能力，见 §4）。
4. **终端 ↔ worker 审计互链（v1.1）**：Bots 若通过终端标签交互式启动 agent，记录 `ob_dispatches.terminal_session_id`，聊天里给「查看会话录制」链接到现有 `GET /api/sessions/{id}/log`；v1 不做。
5. **选中输出 → 聊天**：附件仅作草稿；不反向读取 Bots 的 worker PTY 到终端（06 已否掉复用 `/ws/terminal` 做调度）。

### 3.5 主机与项目映射、工作区 = 目录还是 git worktree

| 工作区形态 | `ob_workspaces.host_id` | `path` | 校验/创建 | v1 能力 |
| --- | --- | --- | --- | --- |
| 本机目录（默认，worker `Cwd`） | `""` | 控制台主机绝对路径 | `os.Stat` 且 `IsDir`（06 §3.3）；不允许符号链接逃逸到 08 限定根外 | 可派发 worker；终端/文件按钮置灰；显示主机标签「本机」 |
| 本机 git worktree | `""` | `<repo>/.worktrees/<name>` 或配置根 | 仅当 `is_worktree=1`：`agentrt/worktree.go` `git -C <repo> worktree add -b bots/<run>/<task> …`；分支白名单 `^[A-Za-z0-9._/-]{1,80}$`、禁 `..`/前导 `-` | 可派发；并行写同一仓库的默认方式 |
| SSH 主机目录 | `hosts.id` | 远端绝对路径 | 建/改时用宿主 SFTP `files/list`（`GET /api/files/list?hostId=&path=`）确认存在；不自动建目录，需用户确认 `mkdir` | 可派发（06 v1.1 `RemoteAdapter` 前仅登记+终端/文件联动生效）；终端 `cd`、文件管理打开、主机标签=`hosts.name` |
| SSH 主机 git worktree | `hosts.id` | 远端路径 | v1.1：经 SSH 执行 `git worktree add`（复用 08 策略引擎与转义） | v1 仅允许手工建好后登记为普通主机目录 |

- **映射解析**：`GET /sidebar` 用 `ob_workspaces.host_id LEFT JOIN hosts`（05 §3.5）。主机在线状态取 `hosts.last_status`；`hosts` 行不存在（主机被删）→ 派生 `hostStatus:"missing"`、`online:false`，左栏/详情显示红色 `主机已删除`，**不级联删工作区**（`handleDeleteHost` `handlers_core.go` L88 不需要改）；工作区可重新绑定主机或删除。主机设为 `offline` 时条目同样置灰但不影响本地派发（06 v1 不远程执行）。
- **新建向导**：`POST /projects/{id}/workspaces` 请求 `{hostId?, path, branch?, name?, isWorktree?}`；前端「从主机目录添加」复用 `NginxPanel.tsx`/`Dockermgr` 的 `HostCombobox` 交互（搜主机+手输路径+后端 `files/list` 校验）；项目名默认取路径末段，`abbr` 缺省取前 2 字符大写（如 `terminal-console`→`TC`）。
- **Orca 工作区约定（v1.1 可选）**：检测 `~/orca/workspaces/<repo>/<name>` 的「导入项目」向导（纯本地目录扫描，不调用 Orca），一次批量建 project+workspaces。

### 3.6 跨插件协作

| 协作方 | 方向 | 机制（不改对方代码优先） | 阶段 |
| --- | --- | --- | --- |
| Nginx / Docker / 数据库 / 应用管理 / 计划任务 / 监控 | Bots → 对方 | 工作区详情「在 Nginx/Docker… 中查看」调 `onOpenPluginPanel(pid, panelId, {hostId: ws.hostId})`（见 §4 新增可选参数，宿主先 `setSelectedHostId(hostId)` 再 navigate，解决 `PluginPanelHost` 现取 `validSelectedHostId \|\| hosts[0]` 的问题） | v1 |
| 任意插件面板 | 对方 → Bots | `emitBotsIntent({kind:"new-chat", hostId?, prompt:"请诊断主机 …"})`；例：`MonitorCenterPanel` 告警行增「让 Bot 诊断」（改 `AlertsTab.tsx` 1 个按钮，可选） | v1（按钮 v1.1） |
| 监控告警 `monitor-center` | 后端事件 | `internal/monitor/engine.go` `applyOutcome`(L444) 在 `deliverChannels`(L517) 之后加 `builtin.EmitEvent("monitor.alert", map[string]any{"status":status,"ruleId":r.ID,"hostId":hostID,"hostName":hostName,"severity":r.Severity,"message":…})`；Bots `Lifecycle.Start` 里 `builtin.OnEvent("monitor.", …)`，配置 `integrations.monitor:{enabled:false,autoRun:false,botId,dedupeSec:300}` 开启后写入对应 bot 的 Home 聊天（`role:"system"` 消息；`autoRun` 时起只读 Run，受小时配额限流） | v1.1 |
| 计划任务 `cron-manager` | 独立 | 不复用其 systemd timer：Bots 的定时触发由 07 引擎内 cron 解析器+`ob_runs` 调度，避免改远端主机 crontab；若用户希望系统级调度可另配，互不感知 | v1 |
| 软件中心 | 依赖检测 | 06 `agentrt.Detect()` 检测 `claude`/`codex`；未安装时「去软件中心安装」`navigate("software")`（沿用 `openSoftwareForHost` 的提示思路） | v1 |
| 会话记录 / 审计 | 关联 | 审计 `bots-*` 类型在 `lib/audit-shared.ts` 增补标签与配色；`AuditLog.tsx` `EXTRA_TYPES` 加 `bots-run` 等（否则筛选器无此项）。worker 主机 ID 写入审计 `hostID/hostName` 便于按主机筛选 | v1 |

### 3.7 Orca 桌面 / 移动联动、跨端同步

- **只读镜像（v1.1，默认关 `external.orca.enabled=false`）**：后端 `internal/orcabots/orcamirror.go` 每 30s 执行 `orca bot list --json` 与按需 `orca bot chats --bot <name> --json`（`exec.CommandContext`，5s 超时，bin 路径由 `DetectOrca()` 探测 `~/.config/orca/cli/bin/orca`/PATH，不存在则设置页隐藏）；映射为只读节点 `{source:"orca", externalId, name, agent, specialty, chats:[{id,title,lastActivityAt,lastAsked}]}`，在 Bots 面板底部「Orca（本机）」分组展示，**写操作全部禁用**，tooltip「由本机 Orca 管理」。不混入 SSE/ETag，单独 30s 轮询。
- **委托/发消息（v2，显式确认）**：仅当用户点「交给 Orca Bot…」并二次确认时执行 `orca orchestration send --to bot:<name> --chat <id|new> --type question|handoff --subject <s> --body-file -`（stdin 传正文，防 argv 泄露），审计 `bots-orca`；**不调** `orca bot create --offer`（会在用户聊天里投卡片）与 `orchestration worker-start`（06 选本地直驱）。
- **Orca 导入其他应用**（`orca bot import sources/read/plan/done`）是 Orca 侧能力，不纳入。
- **跨端同步**：唯一真值是 `nebula.db`（05）；桌面/手机浏览器同源访问 `/api/plugins/orca-bots/api/*` + SSE（Cookie 或 `Authorization: Bearer nb_…`；非浏览器客户端用 `fetch` 流式解析，03）；不引入独立同步协议/离线写。响应式布局由 02 负责；手机端推送 v1 仅浏览器 Notification（需页面打开），v1.1 经 07 `ob_outbox` 增加 `feishu`/`telegram` 通道类型（不改宿主）。

### 3.8 MCP 与外部 bot 接入

**方向 A（worker 用 MCP 工具）**：v1 继承 agent 自身配置（`~/.claude`、`~/.codex`），`Spec.Env` 白名单透传，不管理；v1.1 `ob_bot_tools(bot_id,name,transport,url|cmd,enabled)`，spawn 时写 `0600` 临时 `mcp.json` 并以 `--mcp-config`（claude）/等价配置（codex）注入，UI 对齐 `orca bot tools` 语义（添加 URL/命令、登录提示）。

**方向 B（NEBULA Bots 作为 MCP Server，v1.1）**：`POST /api/plugins/orca-bots/api/mcp`（Streamable HTTP，无状态，JSON 响应；`initialize`/`tools/list`/`tools/call`；可选 `GET` 返回 405）。鉴权用宿主 API Token（`Authorization: Bearer nb_…`，`authWrap` 已支持且免 CSRF；`NEBULA_AUTH_DISABLED=1` 仅测试放开）。工具白名单（只读 + 受限写；**不含** `needs_answer`/配置/审批规则，v2 需 Token Scope `bots:approve`）：

| MCP tool | 入参 | 映射 REST | 说明 |
| --- | --- | --- | --- |
| `bots_list` | – | `GET /sidebar?lite=1` | bot 名/状态/待办数 |
| `chats_list` / `chat_read` | `{botId}` / `{chatId, limit?}` | `GET /bots/{id}/chats`、`GET /chats/{id}` | 最近消息摘要 |
| `chat_send` | `{chatId, text, clientMsgId}` | `POST /chats/{id}/messages` | 幂等；返回 `{messageId, runId?}`；rate 60/min |
| `run_status` | `{runId}` | `GET /runs/{id}` | 状态/结果摘要 |
| `needs_list` | `{botId?}` | `GET /needs?status=pending` | 只读 |

JSON-RPC 错误映射：未找到 `-32004`、参数错 `-32602`、限流 `-32029`、鉴权由宿主 401（非 JSON-RPC）。审计 `bots-mcp`（tool、tokenId、durationMs）。

**方向 C（外部 bot → Bots 入站）**：见 §3.9 入站 Webhook（每条 hook 绑定一个 bot/chat，外部身份体现为 `ob_messages.source="webhook:<hook名>"`，**永远不能回答 Needs-you/改审批规则**）。**方向 D（Orca 作为外部调度器）**：按 06 §3.9 可选 adapter `orca`（默认关），设置页展示探测状态即可，09 不另加接口。

### 3.9 对外 API 与 Webhook

**REST API（v1，对外稳定面）**：基础路径 `/api/plugins/orca-bots/api`，全部资源接口以 04 §3.8 / 05 §3.10 / 07 §3.11 为准。鉴权：交互用 Cookie + `X-Requested-With`；脚本/MCP 用 `Authorization: Bearer nb_…`（`POST /api/auth/tokens {name,expiresInDays}` 创建）。约定：`GET /` 返回 `{plugin:"orca-bots",version,endpoints}` 作为能力发现；错误 `{error,code}`；写接口 `≤1MB`、列表 `limit≤200`；v1 未加 `/v1` 前缀（路径即契约），破坏性变更由 `version` 升级 + 08 的 Token Scope 控制。

**出站 Webhook（07 §3.9 定稿，本文补充两点）**：① 头增加 `X-Nebula-Timestamp: <unix秒>`，签名改为 `sha256=hex(HMAC_SHA256(secret, timestamp+"."+rawBody))`（与入站同一算法，防重放）；② `payload.url` 用 `Config.PublicURL` 拼深度链接 `https://host/?view=plugin-panel%3Aorca-bots%3Aorca-bots&chat=<chatId>`（未设 `PublicURL` 时发相对路径并设 `linkRelative:true`）。通道仍独立于监控告警。

**入站 Webhook（v1，默认关，按 hook 显式开启）**：

```http
POST /api/plugins/orca-bots/api/hooks/{hookId}          # 公开前缀（HMAC，不走 Cookie/CSRF）
X-Nebula-Timestamp: 1797842000
X-Nebula-Signature: sha256=<hex(HMAC_SHA256(secret, "1797842000."+rawBody))>
X-Nebula-Delivery: dlv_7f2c…                              # 幂等键（24h）
Content-Type: application/json

{"text":"每日巡检：检查磁盘与 nginx 5xx","maxWorkers":2}   # ≤64KB；text ≤32KB
→ 202 {"accepted":true,"deduped":false,"messageId":"msg_…","runId":"run_…"}
```
- 模型 `ob_webhooks(id, bot_id, chat_id, name, secret_enc, allow_run, max_runs_per_hour, enabled, created_at, last_used_at)`；secret 由 08 `crypto.EncryptSecret` 加密，创建时一次性返回明文 `whk_<32hex>`，UI 仅显示前缀；`POST /hooks/{hookId}/test` 仅面板内可用。
- 校验顺序：`hookId` 存在且 enabled（404/409）→ 时间戳 `|now-ts|≤300` → HMAC `hmac.Equal` → `X-Nebula-Delivery` 去重（24h，命中返回 200 `deduped:true` 同结果）→ 限流 60/min/hook + `max_runs_per_hour`（429）→ 写 `ob_messages(role:"user",source:"webhook:<name>")`，`allow_run` 时按正常消息触发 Run（`maxWorkers` 夹取 1..配置上限）。**不能**指定任意 `chatId`、不能调 `/needs/*`。
- `RegisterPublicAPI` 守卫只匹配 `POST /api/plugins/orca-bots/api/hooks/`；handler 无论 `s.auth` 是否启用都强制验签。

### 3.10 i18n

- 现状全中文硬编码，无框架。v1 **仍只发 `zh-CN`**，但结构就绪：`lib/panels/orcabots/i18n/{index,zh-CN,en-US}.ts`：`type Locale = "zh-CN" | "en-US"`，扁平键 `bots.nav.title`、`bots.needs.badge`、`bots.workspace.openTerminal`…；`t(key, vars?)` 读取 `getUiPref("locale","zh-CN")`（共享 `settings.ui.locale`，未来宿主全局；不存在的回退 `zh-CN`）。React 组件经 `useBotsLocale()`（订阅 `subscribeUiPrefs`）响应切换；非组件用 `t()`。
- 后端：错误同时返回 `{error:<中文>, code:"NEEDS_ALREADY_RESOLVED"}`（04 约定）；前端按 `code` 查本地化文案、未知则显示 `error`；日志/审计/Webhook 默认 `zh-CN`（`ob_outbox` 通道可带 `locale`，v1.1）。Orca 镜像数据不翻译。
- 时间/数字：插件内 `lib/panels/orcabots/time.ts` 用 `Intl.RelativeTimeFormat(locale,{numeric:"auto"})` 并复刻 `lib/utils.ts` `formatRelativeTime`(L44) 的阈值（<10s 刚刚 / 分 / 小时 / 天 / 日期）；**不改**共享 `formatRelativeTime`（其他 5 个面板依赖）。`PanelSpec.Title/Description` 来自清单，保持中文（宿主元数据不 i18n）。
- 验收：`grep -P '[\x{4e00}-\x{9fff}]' -r components/panels/orcabots lib/panels/orcabots` 仅命中 `i18n/zh-CN.ts`、测试夹具与注释；`en-US` 缺键单测断言 key 集合与 `zh-CN` 相同（v1.1）。

## 4. 集成点与需新增的宿主能力（精确到文件+函数）

| # | 文件 / 符号 | 改动 | 说明 |
| --- | --- | --- | --- |
| 1 | `internal/orcabots/builtin.go`（新） | `Register(Definition{ID:"orca-bots",…Panel{Order:72,Category:"extension",Icon:"Bot",Entry:"OrcaBotsPanel",Color:"#22d3ee"}})` + `RegisterNative` + `RegisterLifecycle` + `RegisterPublicAPI("orca-bots","/api/plugins/orca-bots/api/hooks/",guard)` | 与 01/04 §3.3 逐字段一致；`/worker/` 另注册（07） |
| 2 | `internal/api/orcabots_builtin.go`（新） | `import _ "github.com/nebula-console/nebula/internal/orcabots"` | 仿 `internal/api/nginx_builtin.go` |
| 3 | `internal/plugins/builtin/builtin.go` | 采纳 04 §3.5：`Deps` 增 `DB DBHandle/BaseURL/Runtime/Events/PublicURL`、`Lifecycle`、`RegisterLifecycle`、`RegisterPublicAPI/PublicAPIAllowed`；**09 新增** `EmitEvent(kind string, payload any)`、`OnEvent(prefix string, fn func(kind string, payload any)) (cancel func())`（互斥锁保护的订阅表，回调放锁外、panic recover） | 事件总线供 monitor→bots；`builtin` 仍不 import 其它业务包 |
| 4 | `internal/api/server.go` `Server`/`initPlugins`(L85) | 按 04 §4 注入 `builtinDB`、`BaseURL`；**09 加**：将 `Config.PublicURL` 传入 `builtin.Deps.PublicURL`（或由插件读 `s.Cfg.PublicURL` 的适配函数注入） | `PublicURL` 仅用于 Webhook/通知绝对链接；为空时回退 `BaseURL` |
| 5 | `internal/api/auth_middleware.go` `authWrap`(L111) | 步骤 2 与步骤 4 之间：`if _, ok := builtin.PublicAPIAllowed(r); ok { next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), authCtxKey{}, &authContext{}))); return }` | 同时服务 `/worker/`（07/08）与 `/hooks/`（09）；Cookie 无令牌的 `/hooks/` 由 handler 验签拒绝 |
| 6 | `internal/api/plugins.go` `handlePluginAPIProxy`(L512) | 不改；`/hooks/`、`/mcp` 走 native 分支剥前缀；`Bearer nb_…` 已由 `authWrap` 放行 | SSE/NDJSON 走 `apiJSONWriter.Flush` |
| 7 | `internal/api/security.go` `hostCSP`(L14) | 无需改（`connect-src 'self'`；MCP/REST 同源）；`pluginCSP` 无需改 | — |
| 8 | `internal/config/config.go` `Config` | 新增 `PublicURL string`（env `NEBULA_PUBLIC_URL`，校验 `http(s)://`，去尾 `/`） | 反向代理部署时的外链基址；空则用 `BaseURL` |
| 9 | `internal/monitor/engine.go` `applyOutcome`(L444)/`deliverChannels`(L517) | `fire \|\| resolve` 分支投递后 `builtin.EmitEvent("monitor.alert", …)`（字段见 §3.6）；`monitor` 仅新增 import `internal/plugins/builtin` | 仅 v1.1 启用；无订阅者时零开销 |
| 10 | `internal/plugins/manifest.go` | v1 不改；v1.1 若加 `ai` 分类改 `PanelCategoryLabels`(L57)/`panelCategoryOrder`(L67)；权限按 08 §3.8 追加 | 与 02 `FullBleed`（`PanelSpec` 新字段）由 02/04 主改，本表不重复 |
| 11 | `lib/nebula-events.ts` `NEBULA_EVENTS`(L8) | 增 `openFiles:"nebula:open-files"`、`botsIntent:"nebula:bots-intent"`、`emitOpenFiles(hostId,path?)`、`emitBotsIntent(intent)`；`OpenHostOptions{cwd?,newTab?,run?}` 与 `emitOpenHost(hostId, opts?)`（兼容旧字符串 detail） | 03 §4#8 提出 `openFiles`，本文补齐 `botsIntent` 与 `cwd` |
| 12 | `components/layout/ConsoleShell.tsx` | ① `PLUGIN_ICONS`(L141) 加 `Bot`；② 视图恢复(L742) 读 `?view=`；③ `onOpenHostEvent`(L870) 支持 `cwd/newTab/run`（`sendCommandWhenReady` + `shellQuote`）；④ `openFilesForHost`(L475) 增 `path?` 与 `filesInitialPath` state，L1526 传 `initialPath`；⑤ 监听 `nebula:open-files`、`nebula:bots-intent`；⑥ `hostMenuActions`(L1124) 加 `onAskBot`；⑦ `terminalMenuActions`(L1162) 加 `onAskBot`；⑧ `PluginPanelHost` 调用处(L1620–1640) 传 `onOpenHost`、`onOpenFiles`、`onOpenTerminal`、`onOpenPluginPanel`（带 `hostId`）；⑨ `TopBar`(L1206) 传 `notifications`（03） | ①③④⑧ 为必需；其余按 v1 范围 |
| 13 | `components/layout/TopBar.tsx` `TopBarProps`(L10)/铃铛(L279) | 采纳 03 §4#5：`notifications?`、`onOpenNotifications?`，改为 `button[data-testid=topbar-bell]` + `topbar-bell-badge` | 无 props 保持原样 |
| 14 | `components/hub/HubView.tsx` | `ICON_MAP`(L215) 加 `Bot`；`PLUGIN_PANEL_DEFAULTS`(L203) 加 `"orca-bots"` | 必需 |
| 15 | `components/CommandPalette.tsx` | `PALETTE_PLUGIN_ICONS`(L148) 加 `Bot`；`loadData`(L282) 第 4 请求；`groups`(L390)「Bots」组；`run` 调 `requestBotsFocus`+`navigate` | 插件禁用/409 静默 |
| 16 | `components/plugins/nativePanels.tsx` `NativePanelProps`(L18)/`NATIVE_PANELS`(L65) | 采纳 03 §4#1 的 `onNavigate`；**09 增可选** `onOpenHost?(hostId, opts?)`、`onOpenFiles?(hostId, path?)`、`onOpenTerminal?(hostId, path, run?)`、`onOpenPluginPanel?(pid, panelId, opts?:{hostId?})`；注册 `OrcaBotsPanel` 懒加载 | 9 个现有面板不受影响（全可选） |
| 17 | `components/plugins/PluginPanelHost.tsx`(L10, L62–73) | 透传上述可选 props 到 native 面板；`onOpenPluginPanel` 转发时附带 `hostId` 选项 | 并发起 `setSelectedHostId` 由 ConsoleShell 回调完成 |
| 18 | `components/context/HostContextMenu.tsx` | `HostMenuActions` 增 `onAskBot?`、`onNewWorkspace?`；`build()` 中「工具」组后加「Bots」组（`ctx-host-ask-bot`、`ctx-host-new-workspace`），无回调时不渲染 | 可选扩展，向后兼容 |
| 19 | `components/context/TerminalContextMenu.tsx` / `TerminalPane.tsx` | `TerminalMenuActions`、`TerminalContextMenuOptions` 增 `onAskBot?`；终端菜单选区/缓冲区块与标签菜单加 `ctx-term-ask-bot`/`ctx-tab-ask-bot`；`TerminalPane.tsx` L837 调用处透传（selection 已有） | 未连接禁用；文本上限 16KB |
| 20 | `components/plugins/PluginFrame.tsx` `KNOWN_VIEWS`(L32) | 增 `"hub"`，并允许 `^plugin-panel:[a-z0-9-]+:[a-z0-9-]+$`（emit 回退路径也能跳 Bots） | 小修补，提升外部 iframe 插件协作 |
| 21 | `lib/audit-shared.ts` `AUDIT_TYPES`(L5)/`AUDIT_TYPE_STYLES`(L94)、`components/panels/audit/AuditLog.tsx`(L67–68) | 加 `bots-run/bots-dispatch/bots-approve/bots-retry/bots-cancel/bots-notify/bots-mcp/bots-orca` 标签、紫色系样式并入 `EXTRA_TYPES` | 过滤可选；否则兜底显示 |
| 22 | 粗粒度新宿主能力：本机 PTY 伪主机（v1.1） | `handleTerminalWS`(L343) 增 `hostID=="__local__"` 分支 + 本地 PTY 启动/进程组回收；`internal/api/ws_terminal.go` `activeTerm` 拆出 `dial` 接口 | 仅提升本机工作区终端体验；不阻塞 v1 |
| 23 | 测试 | `internal/plugins/panelmeta/panelmeta_test.go` `want` 加 `orca-bots`；`scripts/verify-hub-meta.mjs` `BUILTIN_PANELS` 加一项；新 `scripts/verify-orcabots-integrations.mjs`（API Token、Worker/Webhook 验签、`?view=` 深链、右键/hub/顶栏/palette UI） | 自动被 `verify-all.mjs` 发现 |

## 5. 风险与取舍

| 风险 / 取舍 | 说明 | 缓解 |
| --- | --- | --- |
| 主 chunk 膨胀 | 命令面板/顶栏若 import 面板 store/组件会把 Bots UI 拖进首屏 | 仅 import `lib/panels/orcabots/intent.ts`（<2KB，无 React）与 03 的轻量 `store.ts`；面板组件仍 React.lazy |
| 公开前缀扩大攻击面 | `RegisterPublicAPI` 让 `/hooks/` 绕过 Cookie/CSRF；`/worker/` 同 | 前缀**精确**匹配两段；守卫要求方法+路径；handler 恒定验签/验令，与 `auth` 开关无关；限流+64KB 上限；审计不记正文 |
| 出站/入站签名不一致 | 07 原签名未含时间戳，易被重放 | 统一 `timestamp+"."+body`，在 07 实现前同步进 `docs/designs/orca-bots/07` 契约；旧通道兼容不加时间戳可配置 |
| 深度链接绕过 `lastView` | 查询串 `view` 被恶意构造 | 仅 `isViewKey` 合法值生效；Bots 侧参数全部校验存在性，非法忽略；`replaceState` 清参保持刷新正常 |
| 跨插件跳转主机错位 | `PluginPanelHost` 现取 `validSelectedHostId \|\| hosts[0]` | `onOpenPluginPanel(…,{hostId})` 由 ConsoleShell 先 `setSelectedHostId` 再切视图；面板贡献加载竞态沿用 `fetchPluginPanels` 先刷后跳 |
| 终端 `cd` 注入 | 工作区路径含换行/引号/分号 | 路径来自后端 `ob_workspaces.path` 且服务端再校验绝对路径+无控制字符；前端 `shellQuote` 单引号转义；只发 `cd --`，不拼接用户任意文本 |
| 本地工作区无终端（v1 限制） | 用户可能以为按钮坏了 | 按钮置灰 + tooltip + 复制 `cd` 命令兜底；v1.1 本地 PTY 伪主机 |
| MCP 写权限过宽 | 外部 Agent 用 Token 发消息触发 Run/烧钱 | v1.1 仅开放 `chat_send` 到已有 chat；`clientMsgId` 幂等；60/min；Token Scope（08）可迁至 `bots:run`；审批永不经 MCP |
| Orca 镜像语义误导 | 只读行看似可写；CLI 版本耦合 | 显式 `Orca（只读）` 分组、写操作隐藏、超时 5s 失败静默展示上次快照；默认关闭；`send` 委托永不自动调用 |
| 事件总线重入/风暴 | monitor 规则高频抖动 → 多事件 | `dedupeSec`、按 (ruleId,hostId,fire/resolve) 合并、单 Bots 订阅者 panic 隔离；无订阅零开销 |
| i18n 半成品 | 文案分散难维护 | v1 只发 zh-CN 但全部新文案走 `t()`；grep 门禁；`en-US` 键对齐单测；后端保持 code+中文 error 兼容既有测试 |
| `Bot` 图标遗漏 | 三处图标表任漏一处只显示 Puzzle | 验收专门断言 Hub 卡片/「更多」下拉/命令面板图标 SVG 非 fallback |

## 6. 验收检查点（可自动化，`verify-orcabots-integrations.mjs` + 单测）

1. **Hub/导航**：`GET /api/plugins/contributions` 含 `pluginId=orca-bots,id=orca-bots,order=72,category=extension,icon=Bot,title=Bots`；Hub `hub-section-extension` 出现 `hub-card-plugin-panel:orca-bots:orca-bots`；`nav-more` 菜单 `nav-plugin-orca-bots`；`NATIVE_PANELS.OrcaBotsPanel` 可加载。
2. **顶栏/命令面板**：存在待处理 need 时 `topbar-bell-badge` 显示 N；点击进入 `view-plugin-orca-bots` 且 Needs 筛选生效；Ctrl+K 输入 bot 名/聊天标题可命中命令面板「Bots」分组并直达；插件禁用后铃铛角标消失、命令面板不新增项且无 `loadError`。
3. **右键**：主机右键出现「Bots」组，点击 `ctx-host-ask-bot` 后打开 Bots 面板「新任务」且 `hostId` 已预选；终端有选区时 `ctx-term-ask-bot` 把文本放入草稿输入框且**未自动发送**；未连接终端该项禁用；插件禁用时主机菜单无 Bots 组。
4. **终端/文件联动**：绑定 SSH 测试主机的工作区点「在终端打开」→ 终端标签出现且发送 `cd -- '<path>'`（路径含空格/单引号正确转义）；「在文件管理打开」→ `view-files` 且 `FileManager` 首个 `files/list` 请求 `path=<workspace.path>`；本机工作区按钮禁用并显示 tooltip。
5. **主机映射**：删除已绑定工作区的主机 → `GET /sidebar` 中该工作区 `hostStatus="missing",online=false` 且记录保留；重新绑定新主机恢复；`files/list` 校验不存在路径返回 422 中文错误。
6. **深度链接**：`GET /?view=plugin-panel%3Aorca-bots%3Aorca-bots&chat=<id>&filter=needs`（带 Cookie）冷启动进入 Bots 面板并打开指定聊天；`?view=bogus` 回退 `ui.lastView`/仪表盘；URL 在消费后被清理。
7. **API Token**：`POST /api/auth/tokens` 得 `nb_…`；`curl -H "Authorization: Bearer nb_…" /api/plugins/orca-bots/api/sidebar` 200（无 Cookie、无 CSRF 头）；无凭证 401；`/api/plugins/orca-bots/api/mcp`（启用时）`tools/list` 返回白名单工具，`chat_send` 重放同一 `clientMsgId` 只产生一条消息。
8. **Webhook 入站**：错误 HMAC/超 300s 时间戳 → 401 且不写库；正确签名 → 202 并按配置建消息/起 Run；同 `X-Nebula-Delivery` 重放返回 `deduped:true` 不重复起 Run；停用 hook → 409；提交 `chatId` 覆盖被忽略；`/hooks/` 之外的 `/api/plugins/orca-bots/api/runs` 对无 Cookie/Token 仍 401。
9. **Webhook 出站**：`needs.created(urgent)` 收到 `X-Nebula-Timestamp` 与可用 `timestamp+"."+body` 校验的 `X-Nebula-Signature`；`payload.url` 在 `NEBULA_PUBLIC_URL=https://c.example.com` 时为 `https://c.example.com/?view=plugin-panel%3Aorca-bots%3Aorca-bots&chat=<id>` 且可打开对应聊天。
10. **跨插件**：从工作区点「在 Nginx 中查看」→ `setSelectedHostId(ws.hostId)` 后进入 `view-plugin-nginx` 且 `hostId` 为该主机；`emitBotsIntent` 从其他面板触发能打开 Bots 新聊天草稿；`builtin.OnEvent("monitor.")` 单测：`EmitEvent("monitor.alert", …)` 触发一次回调，退订后不再触发。
11. **i18n**：CJK grep 门禁通过；`useBotsLocale` 切到 `en-US` 时导航/铃铛/空态文案变化而矩阵/主键保持中文 error 由 `code` 本地化（v1.1）。
12. **回归**：`go test ./...`、`tsc --noEmit`、`build:web`、`verify-hub-meta`、`verify-hub-ui`、`verify-plugins`、`verify-plugins-ui`、`verify-collapse-ui`、`ui-verify` 全 PASS；`panelmeta_test.go` 对原有 9 个面板期望值零变化。
