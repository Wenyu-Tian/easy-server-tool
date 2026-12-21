# Orca 风格 Bots 插件 — 总体设计（10 份视角设计汇总）+ 决策清单

> 来源：`docs/designs/orca-bots/01`～`10`（10 个并行设计视角，约 2800 行）。本文是合并后的单一入口：先给一页结论，再给总体设计（产品 / 形态 / 架构 / 数据 / 运行时 / 编排 / 安全 / 界面 / 集成 / 路线图），最后是需要拍板的决策清单（D1–D7 + Q1–Q6）。实施前只需按 §5 确认决策。

---

## 0. 一页结论

- **做什么**：在 NEBULA Console 里新增一个仿照 Orca 左栏（Bots / 主聊天 / 工作区 / 项目）的功能——多个 AI bot 的聊天、按项目/工作区并行派活、任务编排、`Needs you` 待办徽标（如截图里的 `💬 1`）、状态点/错误红徽标（如「删除失败」），**作为内置 native 插件 `orca-bots` 集成**。
- **怎么做**：Go 包 `internal/orcabots`（native HTTP handler，路径 `/api/plugins/orca-bots/api/...`，REST + SSE）+ React 面板 `OrcaBotsPanel`（注册进 `NATIVE_PANELS`，自动进入功能大全 Hub 的「扩展」分类）+ 数据存主库 `nebula.db` 的 `ob_*` 表 + 新增 `internal/agentrt` 驱动本机已安装的 `claude` / `codex` CLI（流式 JSON）。
- **v1 范围**：Bot/Chat/Project/Workspace 管理、消息→任务分解→并行 worker→结果回收、Needs-you 统一队列与审批白名单、错误分类重试、Webhook + 浏览器通知、SSE + 轮询兜底、审计脱敏、完整测试与文档。**不含**：Slack/GitHub 多端、SSH 远程主机上的 agent 进程、多用户/团队、自研 PTY、外部 MCP Server（均列 v1.1/v2）。
- **工作量**：约 15–20k 行、**25.5 人日**（24–28 含缓冲）；6 个 worker 并行关键路径约 **8.5 个工作日**（M0 口径 0.5 → M1 基座 2 → M2 运行时+编排 2.5 → M3 安全+前端 2 → M4 全量回归 1.5）。零新增 Go / npm 依赖；服务端二进制 +4–8%，前端懒加载 chunk 150–250 KB。
- **风险最高处**：宿主 `builtin.Deps` 扩展与 `authWrap` 公开前缀（W-A 独占）；单连接 SQLite 阻塞（短事务 + 小批清理）；FullBleed 改 `ConsoleShell` 对现有 UI 回归；`claude`/`codex` stream-json 非稳定契约（testdata 夹具 + 版本告警）；同时发现宿主插件系统 6 处既有安全缺口（见 §4.6，建议顺手修）。
- **回退**：最坏情况只需禁用 `orca-bots` 插件，全部入口/API 消失，宿主其余模块不受影响。

---

## 1. 产品设计（来自 01，UI 细节见 02）

### 1.1 概念模型

| 概念 | 说明 |
|---|---|
| **Bot** | 长期配置 + 人格（名、头像预设、agent 类型 claude/codex、模型、默认权限），不是进程 |
| **Chat** | 每 bot 恰有一个「主聊天」（`is_home`），可有多个附加聊天；未读 = 自 `last_read_seq` 之后的消息 |
| **Message** | 用户 / bot / 结果 / 系统 / 审批卡 / 错误卡；不可变；`clientMsgId` 幂等 |
| **Project** | 工作区集合，带 2 字缩写徽标（`TC`/`NO`/`OS`…） |
| **Workspace** | 一个检出（本机目录 / 本机 git worktree / 主机目录）；有 `lifecycle` 事实态（active → deleting → deleted / `delete_failed`）→ 对应侧栏红色「删除失败」徽标 |
| **Run → Task → Dispatch** | 一条消息触发 Run；Planner 分解为 Task（DAG 依赖）；每个 Task 的执行尝试 = Dispatch（一次 worker 运行） |
| **Item** | 用户可见交付物/决策，编号 `#n`，六态，事件史只追加 |
| **Need（Needs-you）** | 待你处理队列：权限请求 / 提问 / 决策门 / 计划审批 / 失败升级 / 合并冲突；侧栏 `💬 N` 徽标 = 该 bot pending 数 |

### 1.2 左栏信息架构（Orca 截图逐元素 → 组件）

```
BotsRail 320px                                BotsDetail (flex-1)
├─ 搜索框（bots/聊天/工作区/项目）            ├─ 面包屑：简单bot › 主聊天 › terminal-console
├─ 过滤 chips：全部 / 待你 N / 运行中          ├─ 状态行：● working · 2 workers · ecs-36
├─ Bots 区                                    ├─ NeedsStrip（待你处理卡片：[允许][拒绝]）
│  ├─ BotRow：头像 名称 时间                  ├─ MessageList（纯文本渲染、窗口化）
│  │   摘要（最近消息） 💬 N 徽标              └─ Composer（仅聊天 / 自动分派 / 计划审批）
│  ├─ ChatRow：🏠 主聊天 ／ 其他聊天（未读点）
│  └─ WorkspaceRow：● + 状态点 + [TC] 缩写徽标 + 主机标签 + 红色错误徽标（删除失败）
├─ 项目 区：ProjectRow（[OS] ossui）+ WorkspaceRow（离线 / 22小时 / 🌙 / 🏠 / 🔌 ecs-36）
└─ 底部：⚠ N 项待你处理
```

视觉：沿用 NEBULA 深色霓虹玻璃拟态；状态语义——绿脉冲=working、黄=重试中、橙=超时/需要授权、红=失败终态、灰=离线/取消。侧栏每项带稳定 `data-testid`（`bots-*` 前缀）。响应式：>1024px 并排；≤1024px 左栏抽屉；≤640px 主区全屏 + 返回。

### 1.3 用户故事（14 条，代表）

1. 新建 bot（选 agent / 头像 / 名称），开始主聊天对话。
2. 一条消息自动分解为多个 Task 并行执行，聊天里看到进度 x/y 与结果汇总。
3. 需要权限/提问时出现 `💬 N` 徽标与待你处理卡片，允许/拒绝（拒绝可带理由，worker 继续走别的路）。
4. 批准「始终允许」后同类命令不再弹窗（进入审批白名单）。
5. 任务失败自动重试（退避）、显示「重试中 (2/3)」；永久失败（如删除失败）显示红徽标 + 详情 + 重试/编辑规格后重试。
6. 按项目/工作区查看与派活；切换 bot/聊天/工作区时保持滚动与草稿（`settings.ui.bots.*`）。
7. 搜索 bot / 聊天 / 工作区 / 项目（消息摘要）。
8. 工作区绑定到已保存 SSH 主机目录 → 一键「在终端打开」「在文件管理打开」。
9. Webhook 触发 Run；告警/完成时 Webhook + 浏览器通知。
10. 会话全部操作进审计，敏感信息脱敏。
11. 禁用插件后全部入口/API 消失，其它功能不受影响。
12. 重启后状态恢复：运行中的 dispatch 标 `lost` 后按 transient 重试，排队任务继续。
13. 回复某个待办（如计划审批）二次回答返回 409「已处理」。
14. 新建项目/工作区（本机目录或 git worktree）。

---

## 2. 插件形态与后端架构（来自 04）

### 2.1 形态选择

| 形态 | 结论 |
|---|---|
| **内置 native 插件（推荐，采用）** | `internal/orcabots` + `internal/api/orcabots_builtin.go`（blank import）+ React `OrcaBotsPanel`；可拿宿主 DB、事件、生命周期；UI 直接用 React 组件 |
| 外部 sidecar + iframe | 拿不到宿主 DB/内部函数、UI 只能沙箱 iframe、需 token 代理；适合将来外置 |
| 混合 | 协议仍收在 `/api/plugins/orca-bots/api/*`、清单形状对齐 `plugin.json`，将来可平移到 sidecar |

插件清单常量（`internal/orcabots/builtin.go`）：

```go
ID: "orca-bots", Name: "Bots", Icon: "Bot", Color: "#22d3ee", Category: "ai",
Backend: &builtin.Backend{Mode: "native"},
Contributes.Panels: []builtin.Panel{{
    ID: "orca-bots", Title: "Bots", Icon: "Bot", Type: "native", Entry: "OrcaBotsPanel",
    Order: 72, Category: "extension",
    Description: "多 bot 会话 · 项目工作区 · 任务编排 · Needs you",  // ≤120
}}
```

### 2.2 需扩展的宿主能力（`internal/plugins/builtin/builtin.go` 等）

```go
type DBHandle interface {          // internal/api/builtin_db.go 实现（atomic.Pointer + Generation）
    ExecContext / QueryContext / BeginTx
    Generation() uint64            // 备份恢复替换 DB 后递增 → 插件重跑幂等 schema / 清缓存
}
type Deps struct {
    HostCreds, Audit, DataDir, Version      // 现有
    DB DBHandle; BaseURL string             // 新增：数据库句柄、宿主环回地址（worker 回调/深链）
    Runtime any; Events func(kind string, payload any) // 执行侧 / 跨插件事件
}
type Lifecycle struct {
    Start func(ctx, deps) error; Stop func(ctx) error   // 幂等
    Refresh func(ctx) error; Health func() map[string]any
}
func RegisterLifecycle(id string, lc Lifecycle)
func RegisterPublicAPI(pluginID, prefix string, guard func(*http.Request) bool)  // 免 Cookie 前缀（仅 /worker/、/hooks/）
func PublicAPIAllowed(r *http.Request) (pluginID string, ok bool)
```

宿主改动点（精确）：`builtin.go`（Deps/Lifecycle/RegisterPublicAPI/事件总线 `EmitEvent/OnEvent`）、`internal/api/server.go initPlugins`（注入 DB/BaseURL/PublicURL）、`internal/api/auth_middleware.go authWrap`（`PublicAPIAllowed` 放行，handler 自验令牌）、`manager.go`（StartAllAsync/Enable/Disable/Restart/StopAll/Health 接 Lifecycle）、`obs.go`/`stub_misc.go`（`BeginShutdown()` 在 `httpSrv.Shutdown` 前先关 SSE）、`internal/config`（`PublicURL`、可选 `BotsMaxAgents/BotsAgentRoot`）、`internal/plugins/manifest.go`（`PanelSpec.FullBleed`、权限白名单新增项）。

### 2.3 API 总览（前缀 `/api/plugins/orca-bots/api`，JSON 错误 `{error}` 中文）

| 组 | 端点（摘） |
|---|---|
| 读模型 | `GET /sidebar`（聚合快照，ETag/304）、`GET /events`（SSE：`Last-Event-ID` 回放、ring 512、15s ping、慢客户端踢出）、`GET /chats/{id}/messages?before=&limit=` |
| Bot/聊天 | `GET/POST /bots`、`PATCH/DELETE /bots/{id}`、`POST /bots/{id}/pause|resume`、`GET/POST /bots/{id}/chats`、`PATCH/DELETE /chats/{id}`、`POST /chats/{id}/read`、`POST /chats/{id}/messages`（`clientMsgId` 幂等） |
| 项目/工作区 | `GET/POST /projects`、`PATCH/DELETE /projects/{id}`、`GET/POST /workspaces`、`PATCH/DELETE /workspaces/{id}`、`POST /workspaces/{id}/retry-delete`、`POST /bots/{id}/workspaces`（指派） |
| 执行 | `POST /runs`（消息/目标 → planner）、`GET /runs/{id}`、`POST /runs/{id}/cancel`、`GET /tasks/{id}`、`POST /tasks/{id}/retry` |
| Needs-you | `GET /needs?status=pending`、`POST /needs/{id}/answer`（`{choice?, text?, remember?}`，CAS → 409）、`POST /needs/{id}/dismiss` |
| 设置/运维 | `GET /settings`、`PATCH /settings`、`GET /doctor`（CLI 探测）、`GET /secrets`、`POST /secrets`（只写/列掩码）、`GET/POST /approval-rules` |
| 对外 | `POST /hooks/{hookId}`（HMAC 签名 + 时间戳 + 24h 去重）、API Token（复用宿主 `Bearer nb_…`）、`POST /worker/*`（worker 窄回调：`/worker/heartbeat|report|ask|progress`，每 Dispatch 能力令牌） |

传输选型：**REST + SSE，不用 WebSocket**（`apiJSONWriter` 无 `Hijack`；`EventSource` 同源自动带 Cookie 过 CSRF 检查，GET 放行；断线 45s 看门狗 → 5s ETag 轮询兜底）。

---

## 3. 数据模型与持久化（来自 05）

- 全部落主库 `nebula.db` 的 `ob_*` 表（插件自管幂等迁移 `internal/orcabots/schema.go`，版本记 `kv["orcabots.schemaVersion"]`；不改 `store.go` schema）。`VACUUM INTO` 备份自动包含全部数据；恢复后 `DBHandle.Generation()` + `Lifecycle.Refresh` 重建缓存。`<DataDir>/orca-bots/` 仅懒创建可重建物（worktree 记录等）。
- 表清单：
  - 身份域：`ob_bots`、`ob_projects`、`ob_workspaces`、`ob_bot_workspaces`、`ob_chats`、`ob_messages`、`ob_items`、`ob_item_links`、`ob_item_events`、`ob_counters`
  - 编排域：`ob_runs`、`ob_tasks`、`ob_dispatches`（部分唯一索引：一个 Task 至多一个活跃 Dispatch）、`ob_needs`（`dedupe_key` pending 唯一）、`ob_outbox`、`ob_events`（SSE 增量日志，seq）
  - 安全域：`ob_secrets`（AES-GCM 加密，复用 `internal/crypto` `enc:v1:`）、`ob_approval_rules`
  - 搜索：FTS5 trigram（≥3 字）+ LIKE 回退（1–2 字中文词）
- 状态机（落库事实态，显示态由 `/sidebar` 派生）：
  - Run：`planning → awaiting_plan → running → integrating → completed | partial_failed | failed | cancelled`
  - Task：`pending → ready → dispatched → completed | failed | blocked`（可重试重开）
  - Dispatch：`queued → starting → running → succeeded | failed | timed_out | cancelled | lost`
  - Need：`pending → answered | denied | expired | dismissed | superseded`（24h 过期，默认先续一次再降级）
  - Workspace：`active → deleting → deleted | delete_failed`（删除失败记 `last_error="删除失败：…"`，不自动重试）
- 保留：`ob_events` 7 天/10 万行、run 90 天、item 180 天、归档 bot 30 天、消息不自动删；分批 `LIMIT 500` 防单连接阻塞。

---

## 4. 关键子系统

### 4.1 Bot 运行时 `internal/agentrt`（来自 06）

- `AgentAdapter` 统一封装：`claude -p --output-format stream-json --verbose --include-partial-messages` 与 `codex exec --json -o <lastmsg> -C <cwd> -s … -a never`（prompt 走 stdin 不进 argv）；解析为统一 `Event{init/text/tool_use/tool_result/permission/usage/result/raw}`，未知事件透传；testdata 夹具 + CLI 版本告警。
- 权限：默认 `safe`（危险操作自动拒绝，agent 走 `/worker/ask` 或 hook 转 Needs-you）；`yolo` 仅工作区显式开启。
- 进程治理：白名单 env（显式删除 `CLAUDE_CODE_*`/`CLAUDECODE` 等父会话标记；PATH 合并 `~/.local/bin` 与 nvm bin）；PGID 终止（超时/取消/空闲/预算四重上限，SIGTERM→1.5s→SIGKILL→3.5s）；`orca-bots-procs.json` + bootID 重启孤儿回收；`Semaphore(globalMax=8≈可配)` + 每目录 `WorktreeLocks` + git worktree 分配并行写。
- 凭据：默认复用 CLI 登录态；可选 API Key 经 `internal/crypto` 加密存 `ob_secrets`，只注入子进程 env，不进 argv/日志/审计/SSE（输出双重脱敏）。
- Orca CLI：v1.1 可选 adapter（`worker-start --spec-file - --agent … --json` → `ctx_*`）与 v1 只读镜像（`orca bot list/chats --json`，默认关）；远程 SSH 主机执行 v1.1。

### 4.2 编排引擎（来自 07）

- 单 goroutine Orchestrator（仿 `monitor.Engine.ensureStarted`）：所有 Run/Task/Dispatch/Needs 迁移走 `ob_*` 表 CAS + 部分唯一索引；唤醒源 = API 变更 / worker 回调 / 定时器；每次迁移写 `ob_events` 并发布 SSE；boot 时 `recoverOnBoot` 孤儿 Dispatch 标 `lost(host_restart)` 后按 transient 重试。
- Planner：v1 规则模板零成本默认（`@parallel N <goal>`、`@step a | b | c`、列表项顺序依赖、`(parallel)` 标记）；可选 Agent 规划（输出严格 `PlanSpec` JSON，Kahn 环检测、≤`maxTasks` 8）；多任务默认要求计划审批（`plan_approval` Needs-you，可带编辑）。
- 调度：ready 集 + 并发信号量；依赖 `onDepFail: fail|block|skip`；超时/心跳（60s 失联判 lost）/重试退避 `[1s,4s,15s]` + jitter、尊重 `Retry-After`；连续 3 个终态失败熔断升级。
- Needs-you 统一队列：`dedupe_key` 去重、优先级 `urgent>high>normal`、`answer` 用 `WHERE status='pending'` CAS 幂等、`deny` 不使 worker 失败、`alwaysAllow` 生成 `ob_approval_rules` 白名单（作者定规则、引擎判定；`high/deny` 级别永不入白名单）。
- 错误分类与展示：`transient|timeout|auth|conflict|permanent|verification|cancelled|dependency`；领域词表 `delete_failed→删除失败` 等；红/橙/黄/灰徽标 + `data-testid="bot-task-error-<taskId>"` 详情（message、退出码、最后 200 行日志、重试/编辑规格后重试/放弃）。
- 通知：outbox → 浏览器 SSE / 系统 Notification + HMAC 签名 Webhook（`X-Nebula-Timestamp`、`X-Nebula-Delivery` 24h 去重、限流）；审计经 `deps.Audit` 只在变更点写。

### 4.3 安全（来自 08）

- 分层执行边界 L0–L6：默认只读；写操作经 `PolicyEngine.Check`（argv 前缀 token 精确匹配 + 作用域限定 + TTL/maxUses）→ allow / ask / deny；`rm -rf /`、`sudo`、`curl|sh`、`bash -c`、`eval` 等永远 ask/deny。
- Dispatch 能力令牌：服务端派生 caps，令牌只存 SHA-256；绑定 `dispatch_id` + 过期；worker 令牌不能访问 `/runs`、`/needs`、`/secrets`、`/approvals`，永无 `bots:approve`。
- 秘密：`ob_secrets` AES-GCM，列掩码；只注入子进程环境；输出回传后扫描脱敏（`sk-ant-`、`sk-`、`ghp_` 等正则 + 键名脱敏，扩展 `internal/store/redact.go`）。
- Prompt Injection 缓解：不可信数据用随机 nonce 包裹为来源标签；文本不能授权；最小权限 + 出口 allowlist + 控制符/ANSI 清洗；消息纯文本渲染（禁 `dangerouslySetInnerHTML`）。
- 权限白名单新增：`bots:read`、`bots:write`、`bots:run`、`bots:approve`、`bots:secrets`、`ssh:exec`、`hosts:write`、`bots:admin`（简写展开）；`orca-bots` 声明 `["hosts:read","api:proxy","notifications","ssh:exec","bots:admin"]`；前端 `PERMISSION_LABELS` 收敛对齐。
- **发现的宿主既有缺口（建议随 M1/M3 顺手修）**：
  - G1 `internal/plugins/sidecar.go:239` 用 `os.Environ()` 继承全部环境 → 泄露 `CONSOLE_ENCRYPTION_KEY`（改白名单 env）。
  - G2 `internal/api/plugins.go` 注入 `X-Nebula-User-Id: local` 写死（authContext 加 principal）。
  - G3 `manifest.go` 与 `components/plugins/types.ts` 权限名不一致（前多 `ssh:exec/host:read/audit:write`）。
  - G4 外部 iframe 同源 + 权限仅声明无运行时拦截（长期改不透明源 + 宿主 RPC；短期只装可信插件、收紧 `pluginCSP` `connect-src`）。
  - G5 `DownloadZip` 可 SSRF 打内网（解析 IP 拒绝私有网段，除非开关）。
  - G6 `MaxZipEntries=5000` 偏松（降到 2000）；`/ws/terminal` `CheckOrigin: true`（Bots 用 SSE 规避）。

### 4.4 前端（来自 02/03）

- 模块：`components/panels/orcabots/**`（OrcaBotsPanel、BotsLeftPane、ChatView、MessageList、WorkspaceView、NeedsView、BotsSettingsView、Dialogs、types）、`lib/panels/orcabots/**`（api、store 模块级单例 `useSyncExternalStore`、sync SSE+轮询、tree、useWindowedRows）。
- 关键点：插件面板在 `ConsoleShell` 中被条件渲染（切走即卸载）→ 快照/选中项/SSE 连接放模块级 store，顶栏徽标与命令面板仍可读；首屏 `GET /sidebar`（ETag）后建同源 `EventSource /events`，45s 看门狗 → 5s 轮询；消息 `clientMsgId` 乐观更新；长列表分页 + 挂载上限（消息 200、日志 300）；纯文本渲染。
- 偏好：`settings.ui.bots.*`（折叠、过滤、选中、左栏宽度），控制 ~2KB（`/api/settings` 16KB 上限）。
- 宿主前端改动：`nativePanels.tsx` / `PluginPanelHost.tsx` 透传 `onNavigate/onOpenHost/onOpenFiles/onOpenTerminal`；`ConsoleShell`（`PLUGIN_ICONS` 加 `Bot`、`?view=` 深链、`fullBleed` 让 Bots 视图把宿主侧栏收为 48px rail、监听 `nebula:open-files`/`nebula:bots-intent`）；`TopBar` 铃铛改为可点按钮 + 红点；`HubView`/`CommandPalette` 补 `Bot` 图标与 Bots 分组/卡片；`HostContextMenu`/`TerminalContextMenu` 增「交给 Bot…」。

### 4.5 集成面（来自 09）

- Hub：自动出现在「扩展」分类卡片（`extension`），描述/分类走已有面板元数据。
- 主机/项目/工作区映射：工作区 = 本机目录 / 本机 git worktree / SSH 主机目录（v1.1 远端 worktree）；主机删除不级联（派生 `hostStatus:"missing"`）；SSH 工作区可「在终端打开」(`cd -- 'path'`) 与「在文件管理打开」。
- 跨插件：monitor 告警可通过 `builtin.EmitEvent("monitor.alert", …)` 触发 Bot（v1.1）；与 nginx/docker/db 等面板协作走同一机制。
- 对外：REST/MCP 复用宿主 `Bearer nb_…` API Token；入站 Webhook `POST /hooks/{hookId}` 签名 + 去重；MCP Server（只读工具 + 幂等 `chat_send`）列 v1.1；i18n 仅 `zh-CN`（插件内自建 `t()`）。

### 4.6 测试与验收（来自 10）

- 新增 5 个自动发现脚本：`verify-orcabots.mjs`(3091, 480s：注册/SSE/CRUD/编排/Needs/webhook/审计/鉴权)、`verify-orcabots-data.mjs`(3092)、`verify-orcabots-runtime.mjs`(3093)、`verify-orcabots-security.mjs`(3094)、`verify-orcabots-ui.mjs`(3430, Playwright 4 档响应式)；配合 `scripts/fixtures/orcabots/` 假 worker / 假 agent 与 18200/18201 通知接收器；不跑真实 `claude`/`codex`/sshd/外网。
- `verify-all.mjs` 只改 `KNOWN`/`ORDER`（48 → 53 项）；验收口径 = 相对 M0 基线 **新增 FAIL = 0**（现存 `install`/`install-versions`/`install-versions-ui` 等预存 FAIL 仅归档）。
- 单测（`-race`）：`agentrt` 解析/argv/env/取消/孤儿/脱敏；`orcabots` schema 幂等、约束、ETag/未读、planner、调度并发、CAS、退避、needs 过期、item↔needs 事务、策略/审批、secrets、webhook HMAC、`builtinDB.Generation`。
- 打包：零新依赖；`go.mod`/`package.json` 零 diff；`verify-desktop`、Windows/darwin 交叉编译；`verify-core` 不允许 `data/` 顶层 JSON/额外目录（`ob_*` 全进主库、`orca-bots/` 懒创建）。

---

## 5. 决策清单（实施前请确认）

### 5.1 技术口径 D1–D7（来自 10 §7，默认值已给，建议全部采纳）

| # | 决策 | 推荐默认 | 备选 |
|---|---|---|---|
| **D1 元数据** | 插件 ID/名/图标/颜色/分类、面板顺序与标题 | `ID=orca-bots`、`Name=Bots`、`Icon=Bot`、`Color=#22d3ee`、`Category=ai`；`Panel{Title:"Bots", Description:"多 bot 会话 · 项目工作区 · 任务编排 · Needs you", Order:72, Category:"extension", FullBleed:true}` | 名称「Orca Bots」/颜色 `#f472b6` |
| **D2 权限** | 新增权限名与插件声明 | `PermissionLabels += ssh:exec, bots:read, bots:write, bots:run, bots:approve, bots:secrets, bots:admin`；插件声明 `["hosts:read","api:proxy","notifications","ssh:exec","bots:admin"]`；同步收敛前端 `PERMISSION_LABELS` | 仅用现有 9 项（`bots:*` 留 v1.1） |
| **D3 宿主扩展 API** | 以哪份契约为准 | **04 §3.5 为唯一契约**（`DBHandle`、`Deps.{DB,BaseURL,Runtime,Events}`、`Lifecycle` 4 钩子、`RegisterPublicAPI`）；07 的 `ShutdownHooks` 并入 `Lifecycle.Stop`；08 的 `Principal/RequirePerm` 推 v1.1 | 同时引入 Principal（更大改动） |
| **D4 FullBleed** | Bots 视图是否占满并把宿主主机侧栏收为 48px rail | **v1 采纳**（独立提交，回归 `verify-collapse-ui`、`ui-verify` 移动端抽屉） | v1 放在普通带侧栏布局内（更省事但左栏较窄） |
| **D5 顶栏铃铛** | 是否改 TopBar 铃铛 | v1 实现 `topbar-bell` + `topbar-bell-badge`（仅 `orca-bots` 启用时传 props），点击跳 Needs 视图 | 推 v1.1，仅站内 toast+Notification |
| **D6 存储落点** | 凭据与数据放哪 | `ob_*` + `ob_secrets` 全在主库 `nebula.db`；`<DataDir>/orca-bots/` 仅懒创建可重建物；无顶层 JSON（满足 `verify-core` 洁净断言） | 独立 SQLite 文件（不推荐：备份不包含） |
| **D7 验证脚本** | 命名与端口 | `verify-orcabots.mjs`:3091(480s) / `-data`:3092(420s) / `-runtime`:3093(420s) / `-security`:3094(420s) / `-ui`:3430(720s)；通知接收器 18200/18201；临时目录 `/tmp/nebula-orcabots-*-{verify,data}` | 合并为更少脚本 |

### 5.2 产品问题 Q1–Q6（来自 01 §4.2，默认值已给）

| # | 问题 | 推荐默认 | 备选 |
|---|---|---|---|
| **Q1** | v1 的 worker 在哪跑？ | **本机跑**（本机工作区「打开终端」v1 只提供文件/复制路径；v1.1 加本机 PTY） | v1 就加本机伪主机 PTY（风险更大） |
| **Q2** | Bot 调度自研还是调 `orca` CLI？ | **自研内置引擎**；`orca` CLI 作为可选 adapter / v1.1 只读镜像 | 直接用 `orca bot chats --json` 当数据源 |
| **Q3** | 搜索范围 | Bot 名、聊天标题、项目/缩写、工作区名、待办标题；消息全文 v1 用 FTS5 trigram（≥3 字）+ LIKE 回退 | 仅摘要 + 最近 500 条 |
| **Q4** | 项目是否自动扫描本机仓库？ | 手动创建 + 「从主机目录添加」，不自动扫描整机 | 自动扫描 `~/orca/workspaces/*` |
| **Q5** | Bot 头像 | 内置 8–12 个预设（不可上传） | 自定义图片（v2） |
| **Q6** | 删除/暂停语义 | 删除 = 可恢复归档 7 天；暂停 = 不再接新消息、运行中收尾 | 硬删（不推荐） |

### 5.3 建议顺带决定的小项

| # | 事项 | 建议 |
|---|---|---|
| X1 | 6 处宿主既有安全缺口（G1–G6） | M1 顺手修 G1/G3/G5/G6（各 1 行~20 行）；G2/G4 排 v1.1 |
| X2 | v1 先支持的 agent | `claude` + `codex`（本机已装）；其它 CLI 后续按 adapter 扩展 |
| X3 | 是否允许“始终允许”白名单 | v1 支持（`ob_approval_rules` + 作用域 TTL），高危命令永不入白名单 |
| X4 | 工期/并行 | 6 worker、关键路径 8.5 天；可按 M1→M2→M3→M4 分阶段合并与验收 |

---

## 6. 实施路线图（摘要，详见 10）

| 阶段 | 工期 | 负责 | 交付/门禁 |
|---|---|---|---|
| **M0** 口径收口 + 基线 | 0.5 天 | 协调者、W-A、W-F | D1–D7 写入 `00-decisions.md`；基线报告；`verify-all --list` 48 项 |
| **M1** 宿主基座 + 插件注册 + 数据/API/SSE | 2 天 | W-A(5)+W-F(1) | Deps/Lifecycle/PublicAPI/builtinDB/afterRestore/BeginShutdown；`internal/orcabots` 骨架 + `ob_*` schema + `/sidebar` + SSE + CRUD；退出：`verify-orcabots` reg/lifecycle/data PASS，既有模块不回归 |
| **M2** 运行时 + 编排 | 2.5 天 | W-B(3) ∥ W-C(5) | `internal/agentrt` + Orchestrator/Planner/Scheduler/Needs/Retry/Outbox；退出：`-runtime` PASS、并发 ≤ 上限、孤儿回收 |
| **M3** 安全 + 前端面板 + 宿主联动 | 1.5–2 天 | W-D(2.5) ∥ W-E(4) | 策略/审批/secrets/webhook/redact；`OrcaBotsPanel` 全套 + fullBleed + 铃铛 + 命令面板 + 右键「交给 Bot」；退出：`-security`、`-ui` PASS + 既有 UI 回归一致 |
| **M4** 全量集成回归 + 打包 + 文档 | 1–1.5 天 | W-F 主 | `verify-all` 新增 FAIL=0；`verify-desktop`；体积/交叉编译；`GO-orcabots.md`、PLUGIN-SDK §10、SECURITY Bots 节 |

worker 文件所有权互斥表见 `10-roadmap.md` §3.3。v1.1 项（不阻塞 v1）：Orca 只读镜像、远程 SSH 执行、本机 PTY、worktree 合并、MCP Server、多租户、alerts→bot 联动。

---

### 附：文档索引

| 文档 | 主题 |
|---|---|
| `01-product-scope.md` | 产品目标、范围、14 条用户故事、Q1–Q6 |
| `02-ui-ux.md` | 截图逐元素拆解、线框、状态徽章、testid 清单 |
| `03-frontend-arch.md` | 组件树、store/SSE 状态机、文件清单、宿主前端改动 |
| `04-backend-plugin.md` | 形态对比、包结构、Deps/Lifecycle/PublicAPI、REST+SSE、API 草案 |
| `05-data-model.md` | `ob_*` DDL、状态机、ETag/未读、FTS、保留、备份恢复 |
| `06-bot-runtime.md` | AgentAdapter（claude/codex）、权限、进程治理、凭据、Orca CLI |
| `07-orchestration.md` | Planner、调度、Needs-you、重试/错误、通知、worker 令牌 |
| `08-security.md` | 信任模型、secrets、注入防护、审批白名单、G1–G6 缺口 |
| `09-integrations.md` | Hub/顶栏/命令面板/右键/终端联动、Webhook/MCP、宿主改动表 |
| `10-roadmap.md` | M0–M4、人日、测试脚本、verify-all/CI、打包影响、D1–D7 |
