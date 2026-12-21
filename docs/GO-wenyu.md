# Wenyu Bots 插件（`wenyu-bots`）— 仿 Orca 的 Bots / 主聊天 / 项目工作区 / 任务编排面板

> 对应需求：在 NEBULA Console 中以内置 native 插件的形式集成一个仿 Orca 左栏（Bots / 主聊天 / 工作区 / 项目）的协作面板——多 bot 会话、按项目/工作区并行派活、任务编排、`Needs you` 待办与审批白名单、Items、通知与搜索。
>
> 命名口径（以 [`WENYU-CONTRACT.md`](./designs/orca-bots/WENYU-CONTRACT.md) §0 为准）：
>
> | 项 | 值 |
> | --- | --- |
> | 插件 ID / 名称 | `wenyu-bots` / 「Bots」 |
> | 面板 | 标题「Bots」，`Order: 72`，`Category: "extension"`（扩展），颜色 `#22d3ee`，图标 `Bot`，`FullBleed: true` |
> | Go 包 | `internal/wenyubots`（插件）、`internal/agentrt`（运行时） |
> | 数据表 | 主库 `nebula.db` 中的 `wy_*` 表 + `wy_messages_fts`（FTS5 trigram） |
> | API 前缀 | `/api/plugins/wenyu-bots/api`（native handler 看到去掉前缀后的相对路径） |
> | 前端组件 | `WenyuBotsPanel`（`components/panels/wenyubots/WenyuBotsPanel.tsx`），数据层 `lib/panels/wenyubots/` |
> | 权限声明 | `hosts:read`、`api:proxy`、`notifications`、`ssh:exec`、`bots:admin` |
> | 产物目录 | `<DATA_DIR>/wenyu-bots/`（**懒创建**，仅存放可重建物） |
>
> 设计文档：[`00-SUMMARY.md`](./designs/orca-bots/00-SUMMARY.md) 与 `01`–`10`（产品 / UI / 前端 / 后端 / 数据 / 运行时 / 编排 / 安全 / 集成 / 路线图）；实现契约以 `WENYU-CONTRACT.md` 为准。

提交说明：本文件由文档 worker（W13）编写；业务代码由并行 worker（W01–W12）提供，合并进主分支后如下命令与截图可复现。

---

## 1. 功能概述

| 功能 | 说明 |
| --- | --- |
| **Bot** | 长期配置 + 人格（名称、头像预设 `mascot:A1`、颜色、agent 类型 `claude`/`codex`/`shell`、模型、推理强度、专长、`SOUL.md`/`MEMORY.md`）；不是常驻进程，创建时自动生成「主聊天」；支持暂停/恢复与归档（删除 = 归档） |
| **聊天** | 每个 Bot 一个主聊天 + 多个附加聊天；消息不可变，`clientMsgId` 幂等；用户 / Bot / 系统 / 结果消息；未读按 `last_read_seq` 计算；发送后按模式触发自动分派或仅聊天 |
| **项目 / 工作区** | 项目带 2 字缩写徽标；工作区关联本机目录（可登记为 git worktree）或已保存 SSH 主机目录；绑定到 Bot 后在左栏展示状态点、主机标签与错误徽标（删除失败显示红色「删除失败」并可重试/放弃） |
| **任务编排** | 一条消息触发 `Run → Task → Dispatch`：规则 Planner 拆解为 DAG 任务，单 goroutine 调度器按并发上限派发 worker（`claude`/`codex`/`shell`），支持重试退避、取消、计划审批、重启后孤儿回收（`lost`） |
| **Needs you / 审批白名单** | 统一待办队列：计划审批、提问、权限请求、失败升级等；侧栏 `💬 N` 与顶栏铃铛红点；`allow` / `deny` / 文本回答；低中风险可「总是允许」写入 `wy_approval_rules`（按 Bot / Bot+主机作用域、TTL 7 天、可撤销），`high`/`deny` 永不记住 |
| **Items** | 编号 `#n` 的用户可见交付物/决策，六态（`planned/working/waiting/needs_you/done/canceled`）与只追加事件史；与 Needs 联动 |
| **通知** | 浏览器通道（SSE `notify` 事件 → Toast / 系统 `Notification`）与 Webhook 通道（`X-Nebula-Signature` HMAC）；outbox 持久化、失败重试；HTTPS 入站 Webhook 可触发消息/Run |
| **搜索** | Bot 名、聊天标题、项目/缩写、工作区名、消息正文（FTS5 trigram，≥3 字；短词回退 `LIKE`） |
| **设置 / Agents 探测** | `GET /doctor` 探测 `claude` / `codex` / `shell` 是否安装与版本；引擎设置（并发、重试、超时、计划审批策略、通知、保留天数）存 `kv["wenyu.settings"]` |
| **实时同步** | SSE `/events`（断线重连回放 `Last-Event-ID`、`resync` 纠正乱序）+ 45s 看门狗降级 5s ETag 轮询；`/sidebar` 聚合快照带 `ETag`/304 |

---

## 2. 架构

### 2.1 宿主扩展（`internal/plugins/builtin` 等）

`wenyu-bots` 是第 10 个内置插件，为使用宿主数据库、事件与 worker 公开回调，对宿主做了以下扩展（W01 实现，详见 [`PLUGIN-SDK.md`](./PLUGIN-SDK.md) §10）：

| 能力 | 说明 |
| --- | --- |
| `builtin.Deps.DB`（`DBHandle`） | `ExecContext / QueryContext / BeginTx` + `Generation() uint64`（数据库文件被备份恢复替换后递增，插件据此重跑幂等 schema / 清缓存） |
| `Deps.BaseURL` / `Runtime` / `Events` | 宿主环回地址 `http://127.0.0.1:<port>`（worker 回调基址）；可选运行期句柄；可选事件回调 |
| `Lifecycle{Start,Stop,Refresh,Health}` | 由插件管理器在启用/禁用/重启/关停/健康检查时调用；`Refresh` 在备份恢复后重跑 schema 并 `Recover()` |
| `RegisterPublicAPI(pluginID, prefix, guard)` | 免 Cookie/CSRF 的公开前缀，仅 `guard(r)` 为真时放行；本插件注册 `/api/plugins/wenyu-bots/api/worker/`，guard 要求带 `X-Wenyu-Worker-Token` 头；handler 内仍强制验令牌 |
| `Panel.FullBleed` | 仅**内置且 `type: "native"`** 的面板允许；Bots 视图占满主区并把宿主主机侧栏收为 48px rail（rail 上 `btn-host-sidebar-open` 打开宿主侧栏抽屉） |
| 权限标签 | `PermissionLabels` 新增 `ssh:exec`、`hosts:write` 与 `bots:read/write/run/approve/secrets/admin`，前端 `PERMISSION_LABELS` 同步 |
| `authWrap` / `afterRestore` / `Shutdown` | `PublicAPIAllowed` 在鉴权中间件步骤 4 前放行；`resetCachesAfterRestore()` 调 `LifecycleRefresh`；`Shutdown()` 先 `LifecycleStopAll`（3s 超时）关闭 SSE/引擎/worker 进程组 |

宿主接线：`internal/api/wenyubots_builtin.go` 空白 import `internal/wenyubots`；`internal/api/builtin_db.go` 以 `builtinDB` 适配 `*store.Store`。

### 2.2 插件模块与运行时

```
浏览器 ──REST(CSRF) / SSE──▶ authWrap ──▶ handlePluginAPIProxy（剥前缀）──▶ internal/wenyubots.App.ServeHTTP
                                                                                │
   ┌────────────────────────────────────────────────────────────────────────────┤
   │ App：bus（SSE 发布/订阅，ring 512、chan 64、resync）                          │
   │ Engine（单 goroutine 调度循环 + Planner + 重试退避 + Recover）                │
   │ PolicyEngine（命令分类/规则匹配） · SecretBox（AES-GCM 加密与明文回扫）        │
   │ Needs / outbox pump / items / webhook（HMAC） · 审计经 deps.Audit            │
   └───────────────┬───────────────────────────────┬────────────────────────────┘
                   ▼                               ▼
        internal/agentrt.Runner           wy_* / wy_messages_fts（nebula.db）
     claude / codex JSONL CLI · shell（sh -c）
                   │  worker 回调：POST <BaseURL>/api/plugins/wenyu-bots/api/worker/*
                   ▼  Header: X-Wenyu-Worker-Token: wy_...
```

| 模块 | 职责 |
| --- | --- |
| `builtin.go` / `handler.go` | 注册 `Definition`、native handler、Lifecycle、PublicAPI；`http.ServeMux` 路由（`registerCore/registerEngine/registerNeeds/registerSecurity`）；未命中 404 JSON |
| `app.go` / `bus.go` / `schema.go` | `NewApp(deps)`、`Start/Stop/Refresh/Health`、`ensureSchema`（幂等迁移，`kv["wenyu.schemaVersion"]="3"`）、`tx` 短事务、`audit`、`event`（落 `wy_events` + 发布 SSE） |
| `engine.go` / `planner.go` / `scheduler.go` / `retry.go` | Run/Task/Dispatch 状态机；Kahn 环检测；并发上限 `maxWorkers`（全局默认 8）；退避 `[1s,4s,15s]`+抖动（`rate_limited` 5s 起）；重启后 `starting/running` 的 dispatch 置 `lost(host_restart)` 并重试 |
| `needs.go` / `item_sync.go` / `outbox.go` / `notify.go` | Needs 过期（24h 默认）、回答 CAS（409「该待办已处理或已过期」）、items 同步、outbox 2s pump 与 webhook 投递（5s 超时，最多 3 次） |
| `policy.go` / `approvals.go` / `secrets.go` / `webhook.go` / `redact.go` | 策略分类、审批规则、秘密箱、入站 webhook 验签、文本脱敏 |
| `internal/agentrt` | `Runner` 接口（`Run` / `Doctor`）、`NewRunner(Options{MaxAgents, AgentRoot, GlobalMax})`；纯 Go 零新依赖；进程组终止（Unix `Setpgid`，Windows `taskkill /T /F`） |

### 2.3 数据表（`wy_*` 与 FTS5）

| 域 | 表 |
| --- | --- |
| 身份域 | `wy_bots`、`wy_projects`、`wy_workspaces`、`wy_bot_workspaces`、`wy_chats`、`wy_messages`、`wy_items`、`wy_item_links`、`wy_item_events`、`wy_counters` |
| 编排域 | `wy_runs`、`wy_tasks`、`wy_dispatches`（`UNIQUE(task_id,attempt)`；部分唯一索引 `ux_wy_dispatch_active` 保证一个 Task 至多一个活跃 Dispatch）、`wy_needs`（pending `dedupe_key` 唯一）、`wy_outbox`、`wy_events` |
| 安全域 | `wy_secrets`（`enc:v1:` 密文）、`wy_approval_rules`（唯一索引 `ux_wy_rule_uniq`） |
| 搜索 | `wy_messages_fts`：FTS5 external content（`content='wy_messages', content_rowid='seq', tokenize='trigram'`）+ 三触发器；建表失败回退 `LIKE` |

其余配置（`wenyu.settings`、通知通道 `wenyu.channels`、入站 hooks `wenyu.hooks`、安全策略 `wenyu.security`、schema 版本）存宿主 `kv` 表。所有 `wy_*` 与宿主同库，自动纳入 `VACUUM INTO` 备份；恢复后 `DBHandle.Generation()` 递增触发幂等迁移重放。

### 2.4 前端

- **数据层**（`lib/panels/wenyubots/`）：`store.ts` 模块级单例（`useSyncExternalStore`）；`sync.ts` 建同源 `EventSource(<prefix>/events)`，45s 无任何帧 / `onerror` → 降级 5s ETag 轮询（`connection: "polling"`，`stale: true`），重连或 `resync` 后补拉快照恢复 `live`；模块级保存状态，面板卸载（切走视图）后顶栏铃铛仍可读。
- **组件**（`components/panels/wenyubots/`）：`WenyuBotsPanel`（左栏 `bots-rail` 默认 320px 可拖 260–420px + 右侧 `bots-detail`）、`BotsLeftPane`、`ChatView`/`MessageList`/`NeedsStrip`、`NeedsView`、`WorkspaceView`、`BotsSettingsView`、`BotDialogs`；消息与日志一律纯文本渲染（`whitespace-pre-wrap`，禁用 `dangerouslySetInnerHTML`）。
- **宿主联动**：`nativePanels.tsx` 懒加载 `WenyuBotsPanel`；`ConsoleShell` 对 `fullBleed` 面板使用 48px rail 布局 + `btn-host-sidebar-open` 抽屉；顶栏铃铛 `topbar-bell` 显示 `needsYou` 计数并跳转 Bots；Hub 卡片 `hub-card-plugin-panel:wenyu-bots:wenyu-bots`（分类 `extension`，图标 `Bot`）；命令面板导航项自动出现；响应式 4 档（≤1024px 左栏抽屉，≤640px 主区全屏 + `bots-mobile-back`）。

---

## 3. 快速开始

1. **进入面板**：默认首页为仪表盘；打开功能大全（`nav-hub`）→「扩展」分类 → 卡片 **Bots**（`hub-card-plugin-panel:wenyu-bots:wenyu-bots`）；也可点击顶栏铃铛（有待办时带红点）或通过命令面板（`Ctrl/Cmd+K`）搜索「Bots」/ `wenyu-bots`。面板支持 `?view=plugin-panel:wenyu-bots:wenyu-bots` 深链与 `lastView` 刷新恢复。
2. **创建 Bot**：左栏右上角 `btn-bot-new` → 填写名称、选择 agent（`claude` / `codex` / `shell`）、头像与颜色；创建后自动生成「主聊天」。设置页 `loadAgents()` 可查看三种 agent 的探测结果（未安装 CLI 时界面提示安装或改用 `shell`）。
3. **发送消息与自动分派**：在 `bot-composer` 输入并 `Ctrl/Cmd+Enter` 发送；模式选「自动分派」（默认）或「仅聊天」。自动分派时 Planner 按规则拆分任务：

   | 输入 | 计划 |
   | --- | --- |
   | `@parallel 3 检查三个服务的健康状态` | N=3 个并行任务 |
   | `@step 写接口 | 写单测 | 更新文档` | 顺序任务（后者依赖前者） |
   | 多行列表（每行一任务） | 第 2 项起默认依赖上一项；行尾带 `(parallel)` 表示与上一项并行 |
   | 其它文本 | 单个任务 |

   多任务计划在 `requirePlanApproval: "auto"`（默认）或 `"always"` 下会先生成「计划待审批」Needs；批准后任务进入 `ready`，调度器受 `maxWorkers`（默认 4、全局上限 8）约束派发 worker。有循环依赖时返回 400「计划存在循环依赖」。
4. **shell 模式**：agent 为 `shell` 时不调用 LLM CLI，而把任务 `spec` 当作 shell 脚本用 `sh -c` 执行，并注入环境变量 `WENYU_API`（`<BaseURL>/api/plugins/wenyu-bots/api`）、`WENYU_TOKEN`（本次 Dispatch 的 worker 令牌）、`WENYU_DISPATCH_ID`、`WENYU_TASK_ID`、`WENYU_RUN_ID`、`WENYU_PROMPT`。适合无 CLI 的容器环境与自动化验证；worker 通过 `POST $WENYU_API/worker/report`（带 `X-Wenyu-Worker-Token: $WENYU_TOKEN`）汇报结果，也可 `POST /worker/ask` 发起审批。
5. **处理待办**：出现权限请求/提问/计划审批时，左栏 Bot 行显示 `💬 N`、顶栏铃铛出现红点；在 Needs 卡片中「允许 / 总是允许（仅低中风险）/ 拒绝（可填理由）/ 回答文本」。待办默认 24h 过期；重复回答返回 409。
6. **项目与工作区**：`btn-project-new` 新建项目（自动取 2 字缩写）；`btn-ws-new` 登记本机绝对路径（或绑定已保存主机目录）并指派给 Bot；`bot-ws-*` 显示状态与错误；删除失败显示红色「删除失败」，可在 `bot-error-dialog` 中重试（`POST /workspaces/{id}/retry-delete`）或放弃。
7. **设置**：右侧 `btn-bots-tab-settings` 查看连接状态、Agents 探测、浏览器通知开关、引擎设置（`btn-save-bots-settings`）、重连（`btn-bots-reconnect`）；安全/秘密/审批规则等完整管理走 API 与面板管理入口。

---

## 4. API 摘要

基址：`/api/plugins/wenyu-bots/api`。除 `/worker/*` 公开前缀外，全部走宿主登录态（Cookie + CSRF 或 Bearer API Token）；错误统一 `{"error":"中文"}`（400 校验、404 不存在、409 冲突、413 体过大、401/403 鉴权）。JSON 字段 camelCase，时间 UTC RFC3339 毫秒。`internal/wenyubots` 的业务 handler 可直接以 `httptest` 单测。

| 分组 | 方法与路径（相对基址） | 说明 |
| --- | --- | --- |
| 元信息 | `GET /`、`GET /doctor` | `{plugin:"wenyu-bots",version,endpoints}`；Agents 探测 `{agents:[{id:"claude"\|"codex"\|"shell",installed,path,version?}], node}` |
| sidebar | `GET /sidebar`（`?lite=1`） | 聚合快照 `{seq,serverTime,counts:{needsYou,unread,working},bots,projects}`；`ETag: W/"<seq>-<countsHash>"`，`If-None-Match` 命中返回 304 |
| events | `GET /events` | SSE：`retry: 3000`；`Last-Event-ID` 或 `?after=` 回放最多 512 条；15s `: ping`；`id: <seq>`；seq 跳号先发 `event: resync` |
| bots | `GET/POST /bots`；`GET/PATCH/DELETE /bots/{id}`；`POST /bots/{id}/pause`；`POST /bots/{id}/resume` | 校验名称 1–40 字唯一、`agent ∈ claude\|codex\|shell`、`soulMd/memoryMd ≤64KB`；`DELETE` 为归档 |
| chats | `GET/POST /bots/{id}/chats`；`GET/PATCH/DELETE /chats/{id}`；`POST /chats/{id}/read`；`GET /chats/{id}/messages?before=&limit=` | 主聊天不可删（409「主聊天不能删除」）；`limit` 1..200；`read` 推进 `last_read_seq` |
| messages | `POST /chats/{id}/messages`；`GET /messages/{id}` | 体 `{text, clientMsgId?, mode?, autoRun?}`；`text` 1–32000 字；`(chat_id,client_msg_id)` 幂等返回 `duplicate:true`；自动分派返回 `{message, run?}` |
| projects | `GET/POST /projects`；`PATCH/DELETE /projects/{id}` | 名称唯一；删除时若有未删除工作区返回 409「项目下仍有工作区」 |
| workspaces | `GET/POST /workspaces`；`PATCH/DELETE /workspaces/{id}`；`POST /workspaces/{id}/retry-delete`；`POST/DELETE /bots/{id}/workspaces[/{workspaceId}]` | 路径须为绝对路径且 `(host_id,path)` 活跃唯一；删除失败置 `lifecycle=delete_failed` 并返回 `status:"delete_failed"`（支持 `{simulateError:true}` 模拟）；绑定/解绑为 `INSERT OR IGNORE` / 删除 |
| search | `GET /search?q=` | `{query,bots,chats,projects,workspaces,messages}`；消息 FTS5（q≥3 字）否则 `LIKE` 限 20 条 |
| settings | `GET/PATCH /settings` | `{settings:{maxWorkers,maxAttempts,taskTimeoutMs,heartbeatTimeoutMs,requirePlanApproval,browserNotifyDefault,retentionDays}}`（`kv["wenyu.settings"]`） |
| runs | `GET /runs?status=&limit=`；`POST /runs`；`GET /runs/{id}`；`POST /runs/{id}/cancel`；`POST /runs/{id}/plan/approve`；`POST /runs/{id}/plan/reject` | `POST /runs` 支持 `planMode: auto\|single\|template`、`plan?`、`maxWorkers?`、`autoApprove?`；审批仅 `awaiting_plan` 否则 409 |
| tasks | `GET/PATCH /tasks/{id}`；`POST /tasks/{id}/retry`；`POST /tasks/{id}/cancel` | `GET` 返回 `{task,dispatches,needs,logTail}`；`PATCH` 仅 `pending/ready/blocked/failed`；`retry` 模式 `retry\|edit` |
| dispatches | （经 `GET /tasks/{id}`、`GET /runs/{id}` 与 SSE `dispatch.updated` 观察） | `dispatches[]` 含 `status/runtime/agent/model/log/exitCode/reportJson/usageJson` 等；终态迁移统一 CAS |
| needs | `GET /needs?status=&chatId=&botId=`；`POST /needs/{id}/answer`；`POST /needs/{id}/dismiss`；`POST /needs/{id}/deny` | `answer` 体 `{choice?,text?,reason?,remember?}`，CAS 失败 409；`permission` 的 `remember` 仅低中风险生成规则；`plan_approval` 交由引擎处理 |
| items | `GET/POST /items`；`GET/PATCH /items/{uid}`；`POST /items/{uid}/comment`；`POST /items/{uid}/done`；`POST /items/{uid}/cancel` | `number` 由 `wy_counters` 原子分配；状态变更写 `wy_item_events`；`status=needs_you` 建 `gate` 待办 |
| notify | `GET/PUT /notify/channels`；`POST /notify/test`；`GET /notify/outbox?limit=50` | 通道类型 `browser\|webhook`，webhook secret 加密存储；测试事件 `notify.test` |
| approvals | `GET /approvals/rules?botId=`；`DELETE /approvals/rules/{id}` | 撤销置 `revoked_at` 并审计 `bots-approve` |
| secrets | `GET/POST /secrets`；`PATCH/DELETE /secrets/{id}` | `GET ?botId=` 只返回 `{id,botId,name,provider,hint,hasValue:true,...}`；名称 `^[A-Z][A-Z0-9_]{1,63}$`；`PATCH {value?,keepSecret?}`；`DELETE` 需 `{confirm:true}` |
| policy | `GET/PUT /security/policy`；`POST /policy/check` | `{policy:{defaultMode:"safe",egressAllowlist:[...],hostExecEnabled:false}}`；`policy/check` 供登录态调试 `{decision}` |
| webhooks | `GET/POST /webhooks`；`DELETE /webhooks/{id}`；`POST /webhooks/{hookId}/trigger` | 创建时仅返回一次 secret；`trigger` 需登录且校验 `X-Nebula-Signature` 与时间戳；触发 = 写 user 消息 + 自动运行 |
| worker | `POST /worker/heartbeat`、`/worker/progress`、`/worker/report`、`/worker/ask`、`/worker/check`；`GET /worker/tasks/{taskId}/spec` | **公开前缀**，不要求 Cookie；必须带 `X-Wenyu-Worker-Token: wy_...`（库中仅存 SHA-256，绑定 dispatch、未过期、`status IN (starting,running)`），否则 401 `{"error":"worker 令牌无效"}`；`report` 体 ≤256KB 且按 `reportId` 幂等；`ask` 的 `waitMs` 上限 30000 |

---

## 5. 安全（摘要）

完整威胁模型、残余风险与宿主加固见 [`docs/SECURITY.md`](./SECURITY.md)「Wenyu Bots 插件」小节；这里只列与本插件直接相关的控制点：

- **秘密**：`wy_secrets.ciphertext` 用宿主 `crypto.EncryptSecret`（`enc:v1:` AES-256-GCM）落库；接口与审计永不返回明文/密文，仅 `hint`（末 4 位）与 `fingerprint`（sha256 前 12 hex，不可逆）；明文仅在派发时注入子进程环境，并在输出入库/展示前回扫替换。
- **命令策略与审批**：`PolicyEngine` 对命令做归一化分类（`deny / high / low / medium`），`deny` 恒拒绝、`high` 逐次审批；白名单规则 `argv_prefix` 逐 token 精确匹配、作用域 `bot` / `bot_host`、默认 TTL 7 天、`maxUses`（0 不限）、可撤销；`high`/`deny` 永不写入规则。
- **Worker 能力令牌**：`wy_` 前缀，仅 Header 传递；库中只存 `sha256` 哈希与过期时间；绑定 dispatch，dispatch 终态/超时即失效；worker 令牌不能访问 `/runs`、`/needs`、`/secrets`、`/approvals`、`/security`，永无审批权。
- **入站 Webhook**：`X-Nebula-Signature: sha256=hex(HMAC-SHA256(secret, ts+"."+body))` + `X-Nebula-Timestamp` ±300s + `X-Nebula-Delivery` 24h nonce 去重 + body ≤64KB；只能触发消息/Run，不能回答待办或改策略。出站 webhook 用 `HMAC(secret, body)` 签名。
- **脱敏与 Prompt Injection**：`redactText` 去除 ANSI/控制字符、替换常见令牌正则（`sk-ant-`、`sk-`、`ghp_`、`github_pat_`、`xox*`、`AKIA…`、`Bearer …`、`wy_…`）与已注册秘密明文；模型/worker 输出一律视为数据、纯文本渲染；授权判定只在服务端（审批/规则/能力位），不从模型文本解析「已批准」。
- **审计**：`bots-run`、`bots-dispatch`、`bots-approve`、`bots-retry`、`bots-cancel`、`bots-notify`、`bots-secret`、`bots-policy`、`bots-security`（经 `deps.Audit`，meta 仅 ID/哈希/摘要）。

---

## 6. 配置项

### 6.1 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `WENYU_MAX_AGENTS` | 实现默认 `8`（以 `internal/config/config.go` 为准） | 全局并发 worker 上限（`agentrt` Semaphore 的 `GlobalMax`；单个 Run 另有 `maxWorkers`，实际并发取两者较小值） |
| `WENYU_AGENT_ROOT` | 空（实现可回退到数据目录下的懒创建可重建目录，以 `internal/config/config.go` 为准） | agent 运行/物化根目录（`Options.AgentRoot`）；可指向 `/var/lib/nebula/...` 或其它可写路径以适配 systemd 加固 |
| `WENYU_CLAUDE_BIN` | 空（自动探测） | 手动指定 `claude` 可执行文件路径；未设置时 `Doctor` 在 `PATH`、`~/.local/bin`、`~/.nvm/versions/node/*/bin` 中探测 |
| `WENYU_CODEX_BIN` | 空（自动探测） | 手动指定 `codex` 可执行文件路径 |
| `NEBULA_PLUGIN_ALLOW_PRIVATE_URL` | 未设置（关闭） | 允许插件「URL 安装」访问回环/私有网段地址（SSRF 加固 G5 的例外开关；生产保持关闭） |

> 验证脚本另用 `WENYU_PORT`、`WENYU_WEBHOOK_PORT` 等脚本内端口覆盖变量（见 §8）；它们不是服务运行时配置。

### 6.2 设置字段（`GET/PATCH /settings`，`kv["wenyu.settings"]`）

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `maxWorkers` | `4` | 单个 Run 的最大并行 worker 数 |
| `maxAttempts` | `3` | 任务最大尝试次数（含首次）；超过后进入 `failed`/`blocked` |
| `taskTimeoutMs` | `1800000` | 单任务超时（30 分钟），超时置 `timed_out` 并按退避重试 |
| `heartbeatTimeoutMs` | `60000` | worker 心跳失联判定（超过视为 `lost`） |
| `requirePlanApproval` | `"auto"` | `auto`（多任务时需审批）\| `always` \| `never` |
| `browserNotifyDefault` | `true` | 浏览器通知默认开关（前端另需 `localStorage["wenyu-browser-notify"]` 与 Notification 权限） |
| `retentionDays` | `14` | 事件/运行记录等的保留天数（分批清理） |

---

## 7. 部署注意

- **systemd（`deploy/systemd/nebula.service`）**：单元默认 `ProtectHome=read-only`、`ProtectSystem=strict`、`ReadWritePaths=/var/lib/nebula`。若 Bots 工作区位于 `/home/*` 下，服务需要读取/写入该目录：放宽为 `ProtectHome=false`（或 `ProtectHome=read-only` 且仅在需要时读）并在 `ReadWritePaths=` 追加工作区根；否则把工作区放在 `/var/lib/nebula/workspaces` 下。`WENYU_AGENT_ROOT` 同样需位于可写路径。worker 子进程可用的环境变量会剔除 `CLAUDE_CODE_*`、`CLAUDECODE`、`CONSOLE_ENCRYPTION_KEY`、非白名单 `NEBULA_*`，仅保留 `PATH/HOME/USER/LANG/LC_*/TZ/TMPDIR/XDG_*/NVM_*/NODE_*` 等白名单项；把 `claude`/`codex` 安装在 `/home/nebula/.local/bin` 或 nvm 下时需注意 `ProtectHome` 是否允许执行。
- **Docker（`Dockerfile` / `docker-compose.yml`）**：运行时镜像为 Alpine 基础层，**不含 `claude` / `codex`**；`/doctor` 将返回 `installed: false`。可在容器中使用 `shell` agent，或自行把 CLI 及其依赖（Node 等）挂载/打入镜像，并设置 `WENYU_CLAUDE_BIN` / `WENYU_CODEX_BIN`。容器内数据卷为 `/data`（UID `10001`），工作区路径须在 `/data` 或额外挂载的可写卷内。
- **数据目录洁净**：`wy_*` 表全部在 `nebula.db` 内（随 `VACUUM INTO` 备份）；空数据目录顶层仍仅 `nebula.db*`、`logs/`、`backups/`。`<DATA_DIR>/wenyu-bots/` 及其下的可重建物（如 `SOUL.md`/`MEMORY.md` 物化、进程登记、agent 临时目录）**按需懒创建**，不写任何顶层 JSON，满足 `verify-core.mjs` 的洁净断言。
- **进程与关停**：宿主 `Shutdown()` 先调用 `LifecycleStopAll`（3s 超时）关闭 SSE、停止引擎并终止 worker 进程组，避免优雅关停被 SSE 长连接拖满 5s。重启后原 `starting/running` 的 dispatch 会置 `lost(host_restart)` 并按可重试策略重新调度。
- **单连接 SQLite**：所有写操作使用短事务、查询后立即关闭 `rows`、清理分批（`LIMIT 500`），避免长事务阻塞宿主其它 API。
- **反代**：SSE `/events` 需要关闭代理缓冲（响应已带 `X-Accel-Buffering: no`）；入站 webhook 触发需同源反代且 body ≤64KB。

---

## 8. 验证

以下命令在代码合并后执行；脚本遵循仓库约定（自构建临时二进制、临时 `DATA_DIR`、`NEBULA_AUTH_DISABLED=1`、独立端口、结束后清理；支持 `--skip-build` / `--keep-data` / `--port` / `--only=<段>`）。

| 命令 | 端口 | 说明 |
| --- | --- | --- |
| `node scripts/verify-wenyu.mjs` | 3091 | 插件注册/contributions/禁用 409/卸载 400、SSE 回放与 ping、Bot/Chat/Project/Workspace CRUD 与校验、`clientMsgId` 幂等、编排（计划→并行 shell worker→`/worker/report`→结果）、取消、重试、Needs 回答与二次 409、通知、入站 webhook、审计、worker 令牌与鉴权段（`--only=reg,lifecycle,data,orchestration,...`） |
| `node scripts/verify-wenyu-data.mjs` | 3092 | `wy_*` 表/索引/触发器与 `kv["wenyu.schemaVersion"]`、空数据目录仅 `nebula.db*`/`logs/`/`backups/`、备份恢复后 `Generation()` 递增与 `Refresh`、FTS rebuild、ETag/304、未读、`delete_failed` 文案、保留清理 |
| `node scripts/verify-wenyu-runtime.mjs` | 3093 | `internal/agentrt`：`shell`/假 agent 夹具、JSONL 解析容错、超时/取消/空闲进程组清理、env 白名单、并发 ≤ 上限、输出脱敏、`/doctor` 探测；`--with-real` 时才在已装 CLI 上跑真实 smoke |
| `node scripts/verify-wenyu-security.mjs` | 3094 | 秘密加密落库/不回显/`keepSecret`/删除确认、策略分类（deny/high/low/medium）、审批规则生成与撤销、worker 令牌跨 dispatch/越权访问 `/runs` 拒绝、webhook HMAC ±300s/nonce/体限、脱敏、CSRF/401/403 矩阵 |
| `node scripts/verify-wenyu-ui.mjs` | 3430 | Playwright 真实浏览器：Hub 进入 Bots、新建 bot、发送消息（自动分派/仅聊天）、Needs 批准、新建项目/工作区、`simulateError` 删除失败红标与重试、顶栏铃铛红点、4 档响应式（1440×900 / 1024×768 / 768×1024 / 390×844）截图运行时生成到 `docs/screenshots/wenyu/01..NN-*.png` + `report.json`，console error 0 / pageerror 0 |

辅助命令：

```bash
node scripts/verify-all.mjs --list                       # 应包含 5 个 wenyu* 模块（wenyu / wenyu-data / wenyu-runtime / wenyu-security / wenyu-ui）
node scripts/verify-all.mjs --only=wenyu,wenyu-data,wenyu-runtime,wenyu-security
node scripts/verify-all.mjs --only=wenyu-ui              # UI 验收（需 Chromium）
go test -race ./internal/wenyubots/... ./internal/agentrt/...
go test -race ./internal/plugins/... ./internal/api/... ./internal/store/...
```

- 单测不依赖真实 `claude`/`codex`、sshd 或外网：使用 `httptest`、假 `builtin.DBHandle`、假 `Runner` 与 `scripts/fixtures/wenyu/` 下的 `fake-worker.sh` / `fake-agent.sh`。
- 脚手架/夹具与面板元数据护栏（`internal/plugins/panelmeta/panelmeta_test.go`、`scripts/verify-hub-meta.mjs` 的 `BUILTIN_PANELS` 含 `wenyu-bots` 行与「10 个」文案）由 W11 同步更新；实跑结果在合并回归后补录于本节。
- 回归重点：`verify-core`（数据目录洁净）、`verify-plugins`、`verify-plugins-ui`、`verify-hub-meta`、`verify-hub-ui`、`verify-collapse-ui`、`verify-web`、`verify-auth*`、`verify-security*`。

---

## 9. 已知限制与 v1.1 规划

### 9.1 v1 已知限制

- **仅本机执行**：worker（`claude`/`codex`/`shell`）运行在 NEBULA 进程所在的宿主机与同一 OS 用户下；不是操作系统级沙箱。工作区可登记已保存 SSH 主机的目录，但任务本身不会在远端主机执行（仅工作区映射与「在终端/文件管理打开」）。
- **无本机 PTY / 终端嵌入**：工作区视图提供文件/终端跳转，不提供内嵌交互式 agent 终端；`shell` agent 为非交互脚本执行。
- **Planner 为规则模板**：自动分派依赖 `@parallel` / `@step` / 列表语法；无 Agent 自主规划（可手动编辑任务规格后重试）。
- **单管理员**：`owner_id` 预留字段恒为 `local`，无多用户/团队隔离与 RBAC；API Token scopes 未细分到 `bots:*`。
- **秘密与配置单密钥**：沿用宿主 `CONSOLE_ENCRYPTION_KEY`，不支持在线轮换；密钥泄露需重新录入全部凭据。
- **Orca CLI 未接入**：不读写本机 Orca 数据；不提供 Orca 只读镜像或 `orca orchestration` adapter。
- **提示注入不能根治**：缓解依赖服务端策略、审批、能力位、输出脱敏与纯文本渲染，残余风险见 `docs/SECURITY.md`。
- **Docker 镜像无 CLI**：需使用 `shell` 或自行挂载 `claude`/`codex`。
- **CLI 流式输出契约非稳定**：`claude`/`codex` 的 stream-json 解析对未知事件透传容错，但版本升级可能影响字段语义。
- **外部插件 iframe 同源（G4）与 `X-Nebula-User-Id` 部分修正（G2）**：宿主插件平台既有缺口未在一次迭代内彻底解决。

### 9.2 v1.1 规划

| 项 | 说明 |
| --- | --- |
| 远程 SSH 执行 | 通过 `sshpkg` 在已保存主机的 tmux 会话中执行 worker，流式回传并支持取消/审批 |
| 本机 PTY | 本机工作区「在终端中打开」的伪主机终端与交互式 agent 会话 |
| Orca CLI 只读镜像 / 适配器 | 可选 `orca` adapter（`worker-start` 等）与 `orca bot list/chats` 只读镜像，默认关闭 |
| worktree 隔离与合并 | 每任务独立 git worktree 自动分配、合并与冲突升级为 Needs |
| 多租户与权限 | `Principal` / `RequirePerm`、`bots:*` Token scopes、按 owner/租户隔离数据与规则 |
| 跨插件事件 | 监控告警（`monitor.alert`）等经 `Deps.Events` 触发 Run；MCP Server 只读工具 |
| 更多 agent adapter | 除 `claude`/`codex`/`shell` 外的 CLI 接入与版本校准告警 |

---

文档索引：设计总览 [`designs/orca-bots/00-SUMMARY.md`](./designs/orca-bots/00-SUMMARY.md)；宿主插件扩展 [`PLUGIN-SDK.md`](./PLUGIN-SDK.md) §10；安全 [`SECURITY.md`](./SECURITY.md)；Hub 面板元数据 [`GO-hub-panels.md`](./GO-hub-panels.md)。
