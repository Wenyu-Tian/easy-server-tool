# WENYU-CONTRACT（并行开发唯一契约）

本文件是 14 个并行 worker 的**硬契约**。设计细节读 `docs/designs/orca-bots/01..10-*.md`，但命名与接口以本文件为准。

## 0. 全局重命名（所有文档中的 Orca 命名 → Wenyu 命名）

| 旧（设计文档） | 新（代码必须使用） |
| --- | --- |
| 插件 ID `orca-bots` | `wenyu-bots` |
| Go 包 `internal/orcabots` | `internal/wenyubots` |
| 表前缀 `ob_` | `wy_`（如 `ob_bots`→`wy_bots`，`ob_messages_fts`→`wy_messages_fts`） |
| 组件 `OrcaBotsPanel` | `WenyuBotsPanel`（文件 `components/panels/wenyubots/WenyuBotsPanel.tsx`） |
| `components/panels/orcabots/`、`lib/panels/orcabots/` | `components/panels/wenyubots/`、`lib/panels/wenyubots/` |
| `verify-orcabots*.mjs` | `verify-wenyu.mjs`(3091) / `verify-wenyu-data.mjs`(3092) / `verify-wenyu-runtime.mjs`(3093) / `verify-wenyu-security.mjs`(3094) / `verify-wenyu-ui.mjs`(3430) |
| 数据目录 `orca-bots/` | `wenyu-bots/`（**懒创建**，默认不创建，避免破坏 verify-core 数据目录洁净断言） |
| Worker 令牌头 `X-OrcaBots-Worker-Token` | `X-Wenyu-Worker-Token` |
| 令牌前缀 `wt_` | `wy_` |
| 环境变量 `ORCABOTS_*` | `WENYU_*`（如 `WENYU_PORT`、`WENYU_MAX_AGENTS`） |
| 节点/事件文案「Orca」 | 「Wenyu」/「Bots」 |
| 临时目录 `/tmp/nebula-orcabots-*` | `/tmp/nebula-wenyu-*` |

插件元数据（`internal/wenyubots/builtin.go`）：
```go
ID: "wenyu-bots", Name: "Bots", Version: "1.0.0",
Description: "仿 Orca 的 Bots / 主聊天 / 项目与工作区面板：多 bot 会话、任务编排、Needs you 待办与运行状态。",
Author: "Nebula Console", Icon: "Bot", Color: "#22d3ee", Category: "ai",
Permissions: []string{"hosts:read", "api:proxy", "notifications", "ssh:exec", "bots:admin"},
Backend: &builtin.Backend{Mode: "native"},
Contributes.Panels: []builtin.Panel{{ID: "wenyu-bots", Title: "Bots", Icon: "Bot", Type: "native", Entry: "WenyuBotsPanel",
  Order: 72, Category: "extension", Description: "多 bot 会话 · 项目工作区 · 任务编排 · Needs you", FullBleed: true}},
```
面板 `Category:"extension"`、`Order:72`、`FullBleed:true`。所有 API 路径前缀 `/api/plugins/wenyu-bots/api`（native handler 看到的相对路径为 `/sidebar`、`/bots/{id}` 等）。

## 1. 宿主扩展（负责人 W01；文件独占）

`internal/plugins/builtin/builtin.go`：
```go
type Panel struct { ...; FullBleed bool `json:"fullBleed,omitempty"` }

type DBHandle interface {
    ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
    QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
    BeginTx(ctx context.Context, opts *sql.TxOptions) (*sql.Tx, error)
    Generation() uint64 // 数据库文件被恢复替换后递增
}
type Deps struct {
    HostCreds func(id string) (any, error)
    Audit func(typ, message, hostID, hostName string, meta map[string]any)
    DataDir string
    Version string
    DB DBHandle        // 新增
    BaseURL string     // 新增：http://127.0.0.1:<port>
    Runtime any        // 新增：可选，由插件断言
    Events func(kind string, payload any) // 新增：可选
}
type Lifecycle struct {
    Start   func(ctx context.Context, d Deps) error
    Stop    func(ctx context.Context) error
    Refresh func(ctx context.Context) error
    Health  func() map[string]any
}
func RegisterLifecycle(id string, lc Lifecycle)
func LifecycleStart(ctx context.Context, id string) error   // 未注册返回 nil
func LifecycleStop(ctx context.Context, id string) error
func LifecycleStopAll(ctx context.Context)
func LifecycleRefresh(ctx context.Context)
func LifecycleHealth(id string) map[string]any
func RegisterPublicAPI(pluginID, prefix string, guard func(*http.Request) bool)
func PublicAPIAllowed(r *http.Request) (pluginID string, ok bool) // 路径匹配 prefix 且 guard(r) 为真
```

`internal/plugins/manifest.go`：`PanelSpec` 加 `FullBleed bool json:"fullBleed,omitempty"`；`ValidateManifest` 中仅 `builtin && p.Type=="native"` 允许 `FullBleed=true`，否则 400。`PermissionLabels` 增加：`"ssh:exec":"远程 SSH 执行命令"`, `"hosts:write":"修改主机记录"`, `"bots:read":"读取 Bots 数据"`, `"bots:write":"创建/修改 Bots 数据"`, `"bots:run":"触发 Bot 运行"`, `"bots:approve":"审批 Bot 权限请求"`, `"bots:secrets":"管理 Bot 凭据"`, `"bots:admin":"Bots 插件完整管理权限"`。`components/plugins/types.ts` 的 `PERMISSION_LABELS` 由 W10 同步。

`internal/plugins/manager.go`：
- Manager 增加可取消根 ctx（`rootCtx`/`rootCancel`，在 New 中创建；`StopAll` 时 cancel）。
- 对内置且无 sidecar 的 entry：`StartAllAsync` 里对 enabled 的 goroutine 调 `builtin.LifecycleStart(m.rootCtx, id)`；`Disable` 调 `builtin.LifecycleStop(ctx, id)`；`Enable` 调 `builtin.LifecycleStart`；`Restart` 先 Stop 再 Start；`StopAll` 调 `builtin.LifecycleStopAll(context.Background())`（带 3s 超时）；`Health` 在内置/无 sidecar 时若 `builtin.LifecycleHealth(id)` 非空则合并进返回 map（`ok` 取 `lc["ok"]` 若存在）。

`internal/store`：`Store` 增加 `generation atomic.Uint64`；`func (s *Store) Generation() uint64`；`RestoreBackup` 成功后 `s.generation.Add(1)`（在 `SetMeta` 之后、return 前）。

`internal/api/builtin_db.go`：`type builtinDB struct{ s *Server }` 实现 `builtin.DBHandle`（每次调用取 `s.DB.DB`，恢复后自动指向新库）；`Generation()` 返回 `s.DB.Generation()`。
`internal/api/server.go` `initPlugins`：`DB: &builtinDB{s: s}`, `BaseURL: fmt.Sprintf("http://127.0.0.1:%d", cfg.Port)`。
`internal/api/auth_middleware.go` `authWrap`：在步骤 4 之前加
```go
if _, ok := builtin.PublicAPIAllowed(r); ok { next.ServeHTTP(w, r); return } // handler 自验 worker 令牌
```
`internal/api/obs.go` `resetCachesAfterRestore()` 追加 `builtin.LifecycleRefresh(context.Background())`。
`internal/api/stub_misc.go` `Shutdown()` 开头追加 `builtin.LifecycleStopAll(ctx with 3s timeout)`。
`internal/api/wenyubots_builtin.go`：`package api; import _ "github.com/nebula-console/nebula/internal/wenyubots"`。

## 2. Go 包 `internal/wenyubots`

### 2.1 文件所有权（互斥）

| Worker | 独占文件 |
| --- | --- |
| W01 | `builtin.go, app.go, handler.go, schema.go, bus.go, store_core.go, api_events.go, api_sidebar.go, api_bots.go, api_projects.go, api_workspaces.go, api_chats.go, api_messages.go, api_search.go, core_test.go, schema_test.go` + §1 全部宿主文件 + `internal/api/wenyubots_builtin.go` |
| W03 | `types_engine.go, engine.go, planner.go, scheduler.go, retry.go, store_engine.go, api_runs.go, api_tasks.go, engine_test.go` |
| W04 | `needs.go, item_sync.go, outbox.go, notify.go, api_needs.go, api_items.go, api_worker.go, worker_auth.go, needs_test.go` |
| W05 | `policy.go, approvals.go, secrets.go, webhook.go, redact.go, api_secrets.go, api_security.go, security_test.go`；可改 `internal/store/redact.go`(+test) |
| W02 | `internal/agentrt/**`；可改 `internal/config/config.go`（新增 `WenyuMaxAgents int`、`WenyuAgentRoot string`，env `WENYU_MAX_AGENTS`/`WENYU_AGENT_ROOT`） |

### 2.2 `App` 与共享辅助（W01 在 `app.go`/`handler.go` 提供，其他 worker 直接调用）

```go
package wenyubots

type App struct {
    deps   builtin.Deps
    db     builtin.DBHandle
    bus    *Bus
    mu     sync.Mutex
    ctx    context.Context
    cancel context.CancelFunc
    schemaGen uint64
    schemaVersion int
    engine *Engine        // W03 定义；newEngine(app) 在 App.Start 中创建
    policy *PolicyEngine  // W05 定义；newPolicy(app) 在 App.Start 中创建
    secrets *SecretBox    // W05 定义；newSecretBox(app) 在 App.Start 中创建
    // W04 可用的字段：无（状态全部走 db）
}
func NewApp(deps builtin.Deps) *App
func (a *App) Start(ctx context.Context) error // ensureSchema + bus + policy + secrets + engine.Start(ctx)
func (a *App) Stop(ctx context.Context) error  // engine.Stop + bus.Close + cancel
func (a *App) Refresh(ctx context.Context) error // 比较 generation 重跑幂等 schema，engine.Recover()，bus.Publish snapshot
func (a *App) Health() map[string]any           // {ok,schemaVersion,sseClients,...}
func (a *App) ensureSchema(ctx context.Context) error // 幂等；s.db.Generation() 变化时重跑并 s.schemaGen 更新
func (a *App) ServeHTTP(w http.ResponseWriter, r *http.Request)

// 辅助（app.go）
func writeJSON(w http.ResponseWriter, status int, v any)   // Content-Type application/json; Cache-Control no-store
func writeErr(w http.ResponseWriter, status int, msg string)
func decodeJSON(r *http.Request, dst any) error            // 1MB 限制；失败返回中文 error
func newID(prefix string) string                           // prefix + "_" + 16 hex
func nowISO() string                                       // store.NowISO()
func (a *App) audit(typ, msg, hostID, hostName string, meta map[string]any) // 调 a.deps.Audit（nil 安全）
func (a *App) event(kind, botID, chatID, runID, itemID string, payload map[string]any) Event // 插 wy_events + bus.Publish，返回带 seq 的事件
func (a *App) tx(ctx context.Context, fn func(tx *sql.Tx) error) error // BeginTx + Commit/Rollback
```
路由（`handler.go`）：`mux := http.NewServeMux()`；依次调用 `a.registerCore(mux)`、`a.registerEngine(mux)`、`a.registerNeeds(mux)`、`a.registerSecurity(mux)`（各自文件定义）；`GET /` → `{plugin:"wenyu-bots",version:"1.0.0",endpoints:[...]}`；未命中返回 404 JSON `{error:"接口不存在"}`。路径均为相对路径（如 `GET /sidebar`）。

`builtin.go`：
```go
const PluginID = "wenyu-bots"
const WorkerTokenHeader = "X-Wenyu-Worker-Token"
const WorkerTokenPrefix = "wy_"
func init() {
    builtin.Register(Definition{...}) // 见 §0
    builtin.RegisterNative(PluginID, func(deps builtin.Deps) http.Handler { return NewApp(deps) })
    builtin.RegisterLifecycle(PluginID, builtin.Lifecycle{
        Start: func(ctx context.Context, d builtin.Deps) error { return app.Start(ctx) },
        Stop: func(ctx context.Context) error { return app.Stop(ctx) },
        Refresh: func(ctx context.Context) error { return app.Refresh(ctx) },
        Health: func() map[string]any { return app.Health() },
    })
    // RegisterPublicAPI(PluginID, "/api/plugins/wenyu-bots/api/worker/", func(r *http.Request) bool { return r.Header.Get(WorkerTokenHeader) != "" })
}
```
其中 `var app = NewApp(builtin.Deps{})` 不行（Deps 在 SetDeps 前为空）：改为在 `RegisterNative` 工厂里创建 `a := NewApp(deps)` 并保存到包级 `var instance *App`（mutex 保护）；Lifecycle 回调使用 `instance`。若未初始化返回错误/503。

`Bus`（`bus.go`）：
```go
type Event struct {
    Seq int64 `json:"seq"`; Ts string `json:"ts"`; Kind string `json:"kind"`
    BotID string `json:"botId,omitempty"`; ChatID string `json:"chatId,omitempty"`; RunID string `json:"runId,omitempty"`; ItemID string `json:"itemId,omitempty"`
    Payload map[string]any `json:"payload,omitempty"`
}
type Bus struct{...}
func newBus() *Bus
func (b *Bus) Publish(ev Event)                     // 非阻塞；订阅者 chan 容量 64，满则标记 lag 并关闭该订阅
func (b *Bus) Subscribe() (<-chan Event, func())    // 取消函数幂等
func (b *Bus) Close()
func (b *Bus) Clients() int
```
SSE `GET /events`：响应头 `Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache`、`Connection: keep-alive`、`X-Accel-Buffering: no`；先写 `retry: 3000\n\n`；若 `Last-Event-ID` 或 `?after=` 有值则从 `wy_events` 回放 `seq > last` 的事件（最多 512 条）；随后订阅实时；每 15s 写 `: ping\n\n`；格式 `id: <seq>\nevent: <kind>\ndata: <json Event>\n\n`。清理后退出。若事件 seq 跳号（ring 溢出/lag）先发 `event: resync` + `data: {"seq":<latest>}` 让前端刷新快照。

### 2.3 数据库 schema（W01 `schema.go`；所有 worker 以此为准）

迁移版本 `kv["wenyu.schemaVersion"] = "3"`。DDL 采用 05 §3.3（表名 `ob_`→`wy_`）、07 §3.3、08 §3.2/§3.5 的并集，并对齐以下**列名**（必须一字不差）：

- `wy_bots(id,name,agent,model,reasoning_effort,specialty,avatar,color,soul_md,memory_md,paused,archived_at,sort_order,rev,created_at,updated_at)`
- `wy_projects(id,name,abbr,color,description,sort_order,rev,archived_at,created_at,updated_at)`
- `wy_workspaces(id,project_id,name,host_id,path,branch,base_branch,is_worktree,lifecycle,last_error_code,last_error,last_error_at,rev,created_at,updated_at,deleted_at)`
- `wy_bot_workspaces(bot_id,workspace_id,assigned_at)`
- `wy_chats(id,bot_id,title,is_home,last_read_seq,last_message_at,last_preview,last_role,active_run_id,closed_at,archived_at,created_at,updated_at)`
- `wy_messages(seq,id,chat_id,run_id,task_id,dispatch_id,role,kind,priority,body,payload_json,client_msg_id,created_at,deleted_at)`（`seq INTEGER PRIMARY KEY AUTOINCREMENT`）
- `wy_items(uid,number,owner_bot_id,chat_id,source_json,title,description,done_means,status,resume_status,snoozed_until,close_note,version,last_event_seq,last_activity_at,created_at,updated_at,closed_at)`
- `wy_item_links(item_uid,kind,ref,added_at)`；`wy_item_events(seq,item_uid,kind,actor_json,data_json,created_at)`；`wy_counters(name,value)`
- `wy_runs(id,chat_id,bot_id,objective,status,plan_json,result_md,max_workers,budget_json,error,rev,created_at,started_at,ended_at)`
- `wy_tasks(id,run_id,parent_id,title,spec,role,deps_json,on_dep_fail,verify_json,acceptance,timeout_ms,status,cancel_requested,attempt,max_attempts,result_summary,error_code,error_msg,retry_at,updated_at,ended_at)`（`deps_json` 默认 `'[]'`）
- `wy_dispatches(id,run_id,task_id,attempt,retry_of,status,runtime,agent,model,workspace_id,spec,session_id,usage_json,log,worktree,handle,pid,keep_open,error_code,error_msg,exit_code,report_json,log_bytes,last_heartbeat_at,queued_at,started_at,ended_at,caps_json,token_hash,token_expires_at)`（唯一 `UNIQUE(task_id,attempt)`；部分唯一索引 `ux_wy_dispatch_active ON wy_dispatches(task_id) WHERE status IN ('queued','starting','running')`）
- `wy_needs(id,bot_id,chat_id,run_id,task_id,dispatch_id,item_id,kind,title,body,options_json,priority,risk,argv_json,rule_id,status,answer_json,dedupe_key,created_at,expires_at,resolved_at,resolved_by)`（部分唯一索引 `ux_wy_needs_pending ON wy_needs(dedupe_key) WHERE status='pending' AND dedupe_key IS NOT NULL`）
- `wy_outbox(id,dedupe_key,event,priority,payload_json,status,attempts,last_error,next_try_at,created_at,sent_at)`
- `wy_events(seq,ts,kind,bot_id,chat_id,run_id,item_id,payload_json)`（`seq INTEGER PRIMARY KEY AUTOINCREMENT`）
- `wy_secrets(id,owner_id,bot_id,name,provider,ciphertext,hint,fingerprint,created_at,updated_at,last_used_at, UNIQUE(owner_id,bot_id,name))`
- `wy_approval_rules(id,owner_id,bot_id,host_id,workspace_id,kind,pattern_json,pattern_hash,risk,ttl_ms,max_uses,uses,created_by,created_at,expires_at,revoked_at,last_used_at)`
- `wy_messages_fts` 使用 FTS5 external content（`content='wy_messages', content_rowid='seq', tokenize='trigram'`）与 05 §3.3 三触发器（表名改 `wy_messages`）。搜索在 FTS 建表失败时回退 `LIKE`。
- 索引最少：`ux_wy_bots_name`、`ux_wy_projects_name`、`ux_wy_ws_path`、`ix_wy_ws_project`、`ix_wy_bw_ws`、`ux_wy_chats_home`、`ix_wy_chats_bot`、`ux_wy_msg_client`、`ix_wy_msg_chat`、`ix_wy_msg_run`、`ix_wy_items_open`、`ix_wy_items_chat`、`ix_wy_items_needs`、`ix_wy_item_links_ref`、`ix_wy_item_events_item`、`ix_wy_runs_bot`、`ix_wy_disp_ws`、`ix_wy_events_ts`、`ix_wy_events_chat`、`ix_wy_events_run`、`ux_wy_rule_uniq`。
- 状态机取值（CHECK 约束可省略但代码必须用这些字符串）：
  - run: `planning|awaiting_plan|running|integrating|completed|partial_failed|failed|cancelled`
  - task: `pending|ready|dispatched|completed|failed|blocked`
  - dispatch: `queued|starting|running|succeeded|failed|timed_out|cancelled|lost`
  - need: `pending|answered|denied|expired|dismissed|superseded`
  - item: `planned|working|waiting|needs_you|done|canceled`
- 所有 SQL 使用 `?` 占位符；时间一律 `nowISO()`（UTC RFC3339 毫秒）；ID `newID("bot")`/`"chat"`/`"msg"`/`"prj"`/`"ws"`/`"run"`/`"task"`/`"dsp"`/`"need"`/`"item"`/`"evt"`/`"sec"`/`"rule"`/`"obx"`。

### 2.4 核心 API（W01 实现；请求/响应 camelCase JSON）

错误统一 `{"error":"中文"}`；校验失败 400，不存在 404，状态冲突 409，体过大 413。所有写操作成功后调 `a.event(...)`。

- `GET /sidebar`：返回 `SidebarSnapshot`（可选 `?lite=1` 只返回 bots 的 id/name/status 与 counts）。响应带 `ETag: W/"<seq>-<countsHash>"`；请求头 `If-None-Match` 相等 → 304 空体。
```json
{ "seq": 12, "serverTime": "...", "counts": {"needsYou":1,"unread":0,"working":0},
  "bots": [ {"id":"bot_x","name":"简单bot","avatar":"mascot:A1","color":"#22d3ee","agent":"claude","model":"","specialty":"","status":"idle","runningDispatches":0,"pendingNeedsYou":0,"unread":0,"paused":false,"lastActivityAt":"...","lastPreview":"...",
     "chats":[{"id":"chat_x","title":"主聊天","home":true,"lastText":"...","lastActivityAt":"...","unreadCount":0,"activeRunId":""}],
     "workspaces":[{"id":"ws_x","name":"main","projectId":"prj_x","projectAbbr":"TC","color":"#22d3ee","status":"active","activeDispatches":0,"lastActivityAt":"...","hostId":"","hostName":"","hostOfflineLabel":"","error":null}] } ],
  "projects": [ {"id":"prj_x","name":"terminal-console","abbr":"TC","color":"#22d3ee","workspaces":[WorkspaceBrief...],"hosts":[]} ] }
```
  - `BotNode.status` 派生：paused → `"paused"`；pendingNeedsYou>0 → `"needs_you"`；runningDispatches>0 → `"working"`；最近 run failed → `"error"`；否则 `"idle"`。
  - `WorkspaceBrief.status`：DB `lifecycle` 为 `delete_failed` → `"delete_failed"`（`error:{code:last_error_code,message:last_error||"删除失败",at:last_error_at}`）；`deleted` 不作为 active 显示；`host_id != ''` 且主机不存在 → `status:"offline"` + `hostOfflineLabel:"离线"`。主机在线状态从 `a.deps.HostCreds`（类型断言 `*models.HostRecord` 的 `LastStatus`/`Name`）容错读取，读不到则 `online:false` 且不报错。
  - bots 排序 `sort_order, created_at`；chats 主聊天优先然后 `last_message_at DESC`；projects `sort_order, created_at`。
- `GET /bots` → `{bots:[BotNode]}`；`POST /bots` body `{name, agent?, model?, avatar?, color?, specialty?, reasoningEffort?, soulMd?, memoryMd?}` → 201 `{bot: BotNode}`，并自动创建主聊天（`is_home=1, title:"主聊天"`）。校验：name 1–40 字非空、唯一（409「已存在同名 Bot」）；agent ∈ `claude|codex|shell`（默认 `claude`）；avatar 默认 `mascot:A1`；color 默认 `#22d3ee`；soulMd/memoryMd ≤64KB。事件 `bot.updated`。
- `GET /bots/{id}` → `{bot: BotNode}`；`PATCH /bots/{id}` 可改任意字段（name/agent/model/reasoningEffort/specialty/avatar/color/soulMd/memoryMd/paused/sortOrder）→ `{bot}`；`DELETE /bots/{id}` = 归档（`archived_at=nowISO()`）→ `{ok:true}`；`POST /bots/{id}/pause` → `{bot}`（paused=1）；`POST /bots/{id}/resume` → paused=0。
- `GET /bots/{id}/chats` → `{chats:[ChatBrief]}`；`POST /bots/{id}/chats` `{title?}` → 201 `{chat}`（默认 title「新聊天」）；`GET /chats/{id}` → `{chat, bot}`；`PATCH /chats/{id}` `{title?}` → `{chat}`；`DELETE /chats/{id}` 归档（非主聊天；主聊天 409「主聊天不能删除」）→ `{ok:true}`；`POST /chats/{id}/read` `{seq?}` → 更新 `last_read_seq`（默认最新消息 seq）→ `{chat}`；`GET /chats/{id}/messages?before=<seq>&limit=<1..200>` → `{messages:[...按 seq 升序], hasMore:bool}`（每条 `{seq,id,chatId,role,kind,priority,text,payload,runId,taskId,dispatchId,clientMsgId,createdAt}`，`text` = `body`）。
- `POST /chats/{id}/messages` body `{text, clientMsgId?, mode?, autoRun?}` → 201 `{message, duplicate?:true}`。校验 text 1–32000 字。幂等：`(chat_id, client_msg_id)` 已存在则返回原消息 + `duplicate:true`（200）。插入后更新 chat `last_message_at/last_preview/last_role`，若该消息是用户消息且 bot 未暂停且 `autoRun != false` 且 mode != "chat"，调用 `startRunForMessage`（W03 提供的函数 `func (a *App) startRunForMessage(ctx context.Context, chatID string, msg MessageRow, mode string) (*RunRow, []NeedRow, error)`；W01 需在 `api_messages.go` 中调用，W03 实现该函数）。消息写入前过 `a.redactText(text)`（W05 提供 `func (a *App) redactText(s string) string`，W01 在其未合并前可先直接写文本并留 TODO 调用；最终 W05 必须提供同名函数）。
  - 注意：W01 与 W03 的耦合点：W01 `api_messages.go` 调用 `a.startRunForMessage`；W03 实现它。若不需要自动运行（mode=="chat" 或 `autoRun:false`），仅插消息并 `a.event("message.created", ...)`。
- `PATCH /chats/{id}/messages`? 不需要。`GET /messages/{id}` → 单条。
- 项目：`GET /projects` → `{projects:[ProjectNode]}`；`POST /projects` `{name, abbr?, color?}` → 201 `{project}`（abbr 默认取 name 首字母大写 2 位；name 唯一 409）；`PATCH /projects/{id}` `{name?,abbr?,color?,description?}`；`DELETE /projects/{id}` 归档 → `{ok:true}`（有未删除工作区则 409「项目下仍有工作区」）。
- 工作区：`GET /workspaces` → `{workspaces:[WorkspaceBrief]}`；`POST /workspaces` `{projectId, name, path, hostId?, branch?, baseBranch?}` → 201 `{workspace}`（校验 project 存在；path 非空且绝对路径；同 `(host_id,path)` 活跃重复 409；name 默认 filepath.Base(path)）；`PATCH /workspaces/{id}` `{name?,branch?}` → `{workspace}`；`DELETE /workspaces/{id}`：记录 `lifecycle='deleting'`，随后尝试删除：若本机路径位于数据目录/worktree 登记内则只做登记清理，否则（安全起见）不删磁盘，直接置 `deleted` + `deleted_at`；删除过程若检测到 `path` 不存在或登记失败则置 `lifecycle='delete_failed', last_error_code='delete_failed', last_error='删除失败：工作区目录不存在或无法移除', last_error_at=nowISO()`（触发条件：请求体 `{simulateError?:true}` 时强制失败；或 `host_id != ''` 远端主机离线时失败）→ 返回 200 `{workspace}`（含 status）。`POST /workspaces/{id}/retry-delete`：若仍失败返回 200 保持 `delete_failed` 并更新 last_error；成功则 `deleted`。事件 `workspace.updated`。
- 绑定：`POST /bots/{id}/workspaces` `{workspaceId}` → `{ok:true}`（INSERT OR IGNORE）；`DELETE /bots/{id}/workspaces/{workspaceId}` → `{ok:true}`。
- 搜索：`GET /search?q=` → `{query, bots:[{id,name}], chats:[{id,chatId? no: id,botId,title}], projects:[{id,name,abbr}], workspaces:[{id,name,projectId}], messages:[{seq,id,chatId,body,createdAt}]}`；大小写不敏感 `LIKE`；消息用 FTS5（q 长度 ≥3 时 `wy_messages_fts MATCH ?`，否则 LIKE `%q%` 限 20 条）。
- `GET /settings` → `{settings:{maxWorkers, maxAttempts, taskTimeoutMs, heartbeatTimeoutMs, requirePlanApproval, browserNotifyDefault, retentionDays}}`（kv `wenyu.settings`，缺省 `{maxWorkers:4,maxAttempts:3,taskTimeoutMs:1800000,heartbeatTimeoutMs:60000,requirePlanApproval:"auto",browserNotifyDefault:true,retentionDays:14}`）；`PATCH /settings` 合并并校验范围 → `{settings}`。`GET /doctor` → `{agents:[{id:"claude",installed:bool,path,version?},{id:"codex",...},{id:"shell",installed:true,...}], node: ...}`（W01 可先返回 shell + PATH 探测；W02 的 `agentrt.Doctor()` 若存在则调用）。

### 2.5 编排（W03，详见 07 §3.4–3.8）

- `types_engine.go` 定义 `Engine`、`RunRow`、`TaskRow`、`DispatchRow` 及 DB 映射。
- `Engine.Start(ctx)`：启动单 goroutine 调度循环（ticker 500ms + notify channel）+ `Recover()`（启动时把 `status IN ('starting','running')` 的 dispatch 置 `lost`，`error_code='host_restart'`；对应 task 若 attempt<max_attempts 置 `ready` 并 `retry_at=now`，否则 `failed`）。`Stop(ctx)` 取消 ctx 并等待 goroutine 退出（≤3s）。
- Planner（`planner.go`）：规则模板：`@parallel N <goal>` 生成 N 个并行任务；`@step a | b | c` 生成顺序任务；多行列表每行一任务（第 2 项起 `deps_json` 指向前一项；行尾 `(parallel)` 表示并行）；否则单任务。`PlanSpec{Tasks []PlanTask}`，`PlanTask{Key,Title,Spec,Role,DependsOn,OnDepFail,Acceptance,VerifyCmd,TimeoutMs,Worktree}`。Kahn 环检测：有环返回 400 error「计划存在循环依赖」。
- `startRunForMessage(ctx, chatID, msg, mode)`：取 bot 与 settings；插入 `wy_runs(status='planning', objective=msg.body, chat_id, bot_id, max_workers, plan_json)`；生成计划存 `plan_json`；若 `requirePlanApproval=="always"` 或 (`"auto"` 且任务数>1) → run `awaiting_plan` + 插 `wy_needs(kind='plan_approval', title='计划待审批', body=<摘要>, options_json=[{"value":"approve","label":"批准"},{"value":"reject","label":"拒绝"}], dedupe_key='plan:'+runID)` 并写 bot 消息；否则 materialize（插 `wy_tasks`，`ready` 由依赖计算）→ run `running`。写 bot 消息「已拆分为 N 个任务」+ `a.event("run.updated"/"task.updated"/"needs.updated")`。
- 调度循环：对每个 `running` run：把 deps 全 completed 的 `pending` task 置 `ready`；把 `ready` 且 `attempt < max_attempts`（或 attempt==0）且 `retry_at<=now` 的 task 启动 Dispatch（受全局并发 `maxWorkers` 限制，统计 `wy_dispatches status IN ('starting','running')` 总数 ≤ 所有运行中的 max_workers 之和，且全局默认上限 8）。Dispatch 创建：`id=newID("dsp"), attempt=task.attempt+1, status='starting', agent=bot.agent, caps_json=..., token_hash=sha256(token), token_expires_at=now+taskTimeoutMs+10min`，令牌明文只在内存交付给运行时（见下）。然后调用运行时：
  - W03 调用 W02 的 `AgentRunner` 接口（约定，W02 必须提供）：
    ```go
    // internal/agentrt
    type RunRequest struct {
        Agent string; Model string; Prompt string; Cwd string; WorkDir string
        PermissionMode string // "safe"|"yolo"
        Timeout time.Duration; IdleTimeout time.Duration
        Env map[string]string
        DispatchID string; TaskID string; RunID string; Token string
        BaseURL string // 宿主环回地址，worker 通过 POST <BaseURL>/api/plugins/wenyu-bots/api/worker/* 回调
        MaxTurns int; SystemPrompt string
    }
    type RunResult struct { ExitCode int; Status string /* succeeded|failed|timed_out|cancelled */; Output string; LastMessage string; ErrorCode string; ErrorMsg string; UsageJSON string; SessionID string }
    type Runner interface {
        Run(ctx context.Context, req RunRequest) RunResult
        Doctor(ctx context.Context) []AgentInfo
    }
    func NewRunner(opts Options) Runner        // Options{MaxAgents int; AgentRoot string; GlobalMax int}
    type AgentInfo struct { ID string `json:"id"`; Installed bool `json:"installed"`; Path string `json:"path"`; Version string `json:"version,omitempty"`; Error string `json:"error,omitempty"` }
    ```
  - 运行时内置：当 agent=="shell" 时直接执行任务脚本/命令（`spec` 视为 shell 脚本，用 `sh -c`，注入 env `WENYU_API`, `WENYU_TOKEN`, `WENYU_DISPATCH_ID`, `WENYU_TASK_ID`, `WENYU_PROMPT`），用于测试与无 CLI 环境；claude/codex 走真实 CLI。`Prompt` 由 W03 组装：任务 title/spec/acceptance + 工作区路径 + 提示「完成后通过 worker/report 汇报」。
  - W03 在 `wy_dispatches.status='starting'` 后以 goroutine 调 `runner.Run(ctx, req)`，期间：worker 可能通过 HTTP 回调 `POST /worker/report`（W04 实现）更新该 dispatch 为终态并写 `report_json`。运行时返回后，W03 检查行是否已被 worker 终结；若否：status 按 RunResult.Status（succeeded/failed/timed_out/cancelled）落库并置 task（succeeded → task completed；failed/timed_out 且可重试 → 退避 `retry_at` + 写错误信息；否则 failed/blocked）。注意 W03 与 W04 共享 wy_dispatches/wy_tasks 表：**所有终态迁移都用 CAS `UPDATE ... WHERE id=? AND status IN ('starting','running')`**，以先到者为准。
  - 重试退避：`backoff = [1s,4s,15s][min(attempt-1,2)] + jitter(0..300ms)`，若 `error_code='rate_limited'` 用 5s 起；`permanent`（如 `delete_failed`）不重试。每个 run 的所有 task 进入终态后：全 completed → run `completed`；有失败 → `partial_failed`（若有完成）或 `failed`；写结果消息（`role='bot', kind='result'`，内容汇总）；`a.event("run.updated",...)` + outbox 通知（W04 `a.enqueueNotify`）。若 run 被 cancel → cancel 运行中 dispatch。
  - 运行时 `globalMax=8` 通过 W02 Semaphore 保证。
- 自动 mode：`POST /chats/{id}/messages`（W01）调用 `startRunForMessage` 后返回 `{message, run?}`。
- API（W03）：
  - `GET /runs?status=&limit=` → `{runs:[RunView]}`；`GET /runs/{id}` → `{run, tasks:[TaskView], dispatches:[DispatchView], needs:[NeedView]}`；`POST /runs` `{chatId, message?, objective?, planMode?:"auto"|"single"|"template", plan?:PlanSpec, maxWorkers?, autoApprove?:bool}` → 201 `{run, tasks, needs}`（若 autoApprove 或无需审批则直接 running）；`POST /runs/{id}/cancel` `{reason?}` → `{run}`；`POST /runs/{id}/plan/approve` `{edits?}` → `{run}`；`POST /runs/{id}/plan/reject` `{reason?}` → `{run}`（仅 awaiting_plan，否则 409）。
  - `GET /tasks/{id}` → `{task, dispatches, needs, logTail}`；`PATCH /tasks/{id}` `{title?,spec?,acceptance?,timeoutMs?}`（仅 pending/ready/blocked/failed）→ `{task}`；`POST /tasks/{id}/retry` `{mode?:"retry"|"edit", spec?, note?}` → 202 `{task, dispatch?}`（重置 failed/blocked → ready，attempt 保持不变但 max_attempts 增加，或 attempt 重置为 0 由实现自定但要能再次运行；写 `a.event`）；`POST /tasks/{id}/cancel` `{reason?}` → `{task}`。
  - 全局事件 `a.event("run.updated"|"task.updated"|"dispatch.updated", botID, chatID, runID, "", payload)`。
- W03 在 `engine.go` 提供 `func (a *App) handlePlanApproval(ctx context.Context, needID string, answer map[string]any) (bool, error)`（供 W04 的 `/needs/{id}/answer` 在 kind=="plan_approval" 时调用；answer 含 `{"choice":"approve"|"reject"}` 或 text 中含 approve）。W04 在 `needs.go` 中调用。

### 2.6 Needs / 通知 / Items / Worker 回调（W04）

- `GET /needs?status=pending&chatId=&botId=` → `{needs:[NeedView], counts:{byBot:{},byRun:{}}}`；`NeedView` 字段 `{id,botId,chatId,runId,taskId,dispatchId,itemId,kind,title,question,body,options,priority,risk,status,createdAt,expiresAt,resolvedAt}`（question = title；从 options_json 解析 options）。
- `POST /needs/{id}/answer` `{choice?, text?, reason?, remember?}`：事务 + CAS `UPDATE wy_needs SET status='answered', answer_json=?, resolved_at=?, resolved_by='owner' WHERE id=? AND status='pending'`；影响 0 行 → 409「该待办已处理或已过期」。按 kind 分发：
  - `plan_approval` → 调 `a.handlePlanApproval`；`question/gate` → 向发起 run 的 chat 追加 `role='bot'` 回答记录并把 answer 写 `wy_dispatches` 对应 needs 关联（若 dispatch 在等待 worker/ask 则唤醒；worker ask 见下）；`permission` → 见 W05（调 `a.applyPermissionAnswer(ctx, need, answer)`，W05 提供，返回 `(applied bool, rule *ApprovalRule, err error)`；W05 未实现前 W04 可先写桩调用，最终由 W05 提供）。`choice` 为 `deny` 时走 deny 逻辑（status='denied'）。
  - 返回 `{need, applied:true, reason?}`；写 `a.event("needs.updated", need.botId, need.chatId, need.runId, need.ItemID, {"id":need.ID,"status":"answered"})` + 审计 `a.audit("bots-approve", ...)`。
- `POST /needs/{id}/dismiss` → status='dismissed'（仅 pending）→ `{need}`；`POST /needs/{id}/deny` `{reason}` → 等价 answer choice=deny。
- 过期：后台 ticker（每 30s）把 `expires_at < now` 的 pending 置 `expired`（24h 默认；`expires_at` 创建时设置；plan_approval/permission 可 10 分钟? 统一 24h）。
- Worker 回调（公开前缀 `/worker/`，不要求 Cookie；`authWrap` 由 `PublicAPIAllowed` 放行；handler 自验 `X-Wenyu-Worker-Token`）：
  - 令牌校验 `worker_auth.go`：`func (a *App) authWorker(r *http.Request) (dispatchID string, token string, ok bool)`：取头，sha256 hex 与 `wy_dispatches.token_hash` 常量时间比较，且 `status IN ('starting','running')` 且未过期。失败 401 `{error:"worker 令牌无效"}`。
  - 路由（相对路径）：`POST /worker/heartbeat` `{dispatchId?}` → 更新 `last_heartbeat_at` → `{ok:true}`；`POST /worker/progress` `{phase?, note?}` → 记录到 dispatch.log + `a.event("dispatch.updated")` → `{ok:true}`；`POST /worker/report` `{reportId?, outcome:"succeeded"|"failed", summary?, error?:{code,message}|string, filesModified?, exitCode?, usage?}`（体 ≤256KB）→ 更新 dispatch 终态（CAS，幂等：同 reportId 重复返回 `{ok:true, duplicate:true}`）并更新 task/run → `{ok:true}`；`POST /worker/ask` `{question, options?, kind?:"question"|"permission", risk?, argv?[], title?, waitMs?}` → 创建 `wy_needs`（dedupe_key=`dispatchID+":"+sha256(question)[:16]`，无则取已有 pending），`a.event("needs.updated")` + outbox；若 `waitMs>0`（上限 30000）则轮询/等待该 need 被回答，回答后返回 `{needId, answer}`，否则 `202 {needId}`；`GET /worker/tasks/{taskId}/spec`（仅本 dispatch 所属 task）→ `{task:{id,title,spec,acceptance,verifyCmd,attempt}, run:{id,objective}, workspace:{path,branch}}`。
  - Worker 回调里终态迁移完成后需驱动 run 收敛：调用 W03 的 `a.reconcileRun(ctx, runID)`（W03 必须提供 `func (a *App) reconcileRun(ctx context.Context, runID string) error`：检查任务终态，推进 run 状态并写结果消息/通知）。
- Items（简化但可用）：`GET /items?botId=&status=` → `{items}`；`POST /items` `{title, doneMeans?, botId?, chatId?, description?}` → 201 `{item}`（number 来自 `wy_counters` 原子自增 `item.number`）；`GET /items/{uid}` → `{item, events}`；`PATCH /items/{uid}` `{status?, title?, description?, closeNote?}`（状态变更写 `wy_item_events`，`status='needs_you'` 时建 needs kind='gate'）；`POST /items/{uid}/comment` `{text}` → 写 item_event；`POST /items/{uid}/done` / `cancel`。`item_sync.go` 提供 `func (a *App) createItemForNeed(ctx, tx, need) (string, error)`（needs 创建时若 kind 为 plan_approval/error_escalation/permission 且需要跟踪，可同步生成 item；可简化：仅 plan_approval & error_escalation 生成）。
- 通知：`GET /notify/channels` → `{channels}`；`PUT /notify/channels` `{channels:[{id?,name,type:"browser"|"webhook",url?,secret?,events?:[],enabled?}]}` → `{channels}`（存 kv `wenyu.channels`，webhook secret 用 crypto.EncryptSecret）；`POST /notify/test` `{channelId?}` → 入队 outbox 事件 `notify.test`；`GET /notify/outbox?limit=50` → `{outbox}`。`func (a *App) enqueueNotify(ctx context.Context, event, priority string, payload map[string]any)`：写 `wy_outbox(dedupe_key, event, priority, payload_json, status='pending', next_try_at=now)`，对浏览器通道同时 `a.event("notify", ..., payload)`；webhook 投递由 outbox pump goroutine（每 2s）执行：POST JSON body `{event, priority, ...payload, ts}`，头 `X-Nebula-Event`, `X-Nebula-Delivery: <outboxId>`, `X-Nebula-Signature: sha256=hex(HMAC-SHA256(secret, body))`，5s 超时，2xx 成功；失败最多 3 次（1s/5s/30s 退避）后 `failed`。启动时 `outbox.go` 的 `pump` 在 App.Start 里被调用？W01 的 App.Start 只调 `a.engine.Start(ctx)`；W04 可把 outbox pump 挂在 Engine 的循环中或提供 `func (a *App) startBackground(ctx)` 由 W01 调用 —— **契约**：W01 在 `App.Start` 中调用 `a.startBackground(ctx)`，W04 在 `needs.go` 实现 `func (a *App) startBackground(ctx context.Context)`（启动 needs 过期 ticker + outbox pump；ctx 取消即退出）。W03 的 Engine.Start 独立管理调度循环。
- 审计事件类型：`bots-run`, `bots-dispatch`, `bots-approve`, `bots-retry`, `bots-cancel`, `bots-notify`（见 07 §3.10）。

### 2.7 安全（W05，详见 08）

- `redact.go`：`func (a *App) redactText(s string) string` → 先 `store.RedactAuditText(s)`，再替换已注册秘密明文（`SecretBox` 维护的内存明文集合/字面量替换为 `***`）与常见令牌正则（`sk-ant-[A-Za-z0-9_-]{16,}`、`sk-[A-Za-z0-9_-]{20,}`、`ghp_[A-Za-z0-9]{20,}`、`github_pat_[A-Za-z0-9_]{20,}`、`xoxb-...`、`AKIA[0-9A-Z]{16}`、`Bearer\s+[A-Za-z0-9._-]{20,}`、以及 `wy_[A-Za-z0-9_-]{20,}`）；并去除 ANSI 转义与控制字符。`internal/store/redact.go` 可补充键名 `token|apikey|api_key|secret|password|authorization|private_key` 的脱敏与上述正则（保持现有测试通过）。
- `secrets.go`：`SecretBox`：`func newSecretBox(app *App) *SecretBox`；`GET /secrets?botId=` → `{secrets:[{id,botId,name,provider,hint,hasValue:true,createdAt,updatedAt,lastUsedAt}]}`（绝不返回密文/明文）；`POST /secrets` `{botId?, name, provider?, value}` → 201 `{secret}`（name 正则 `^[A-Z][A-Z0-9_]{1,63}$`，value 非空 ≤8KB；用 `crypto.EncryptSecret` 存 `ciphertext`，`hint` = "…" + 末 4 位，`fingerprint` = sha256(value) 前 12 hex）；`PATCH /secrets/{id}` `{value?, keepSecret?}`（value 为空且 keepSecret 保留旧密文；name 不可改）→ `{secret}`；`DELETE /secrets/{id}` 需 body `{confirm:true}` 否则 400「删除凭据需确认」→ `{ok:true}`；每次变更审计 `bots-secret`（message 不含明文）。
- `policy.go`：`PolicyEngine`：`func newPolicy(app *App) *PolicyEngine`；`func (p *PolicyEngine) Check(ctx context.Context, dispatch *DispatchRef, a Action) (Decision, error)`；`type Action struct{Kind, BotID, HostID, Path, URL, Tool string; Argv []string}`；`Decision{Effect, Risk, RuleID, NeedID, Reason string}`；`ClassifyCommand(argv []string) (risk, reason string)`：规则见 08 §3.3（`rm -rf /`、`mkfs*`、`dd of=/dev/*`、`sudo`、`su`、`shutdown`、`reboot`、`systemctl stop sshd`、`kill -9 1`、`iptables -F`、`crontab -r`、`curl|sh`、`wget -O-|sh`、`bash -c`、`eval`、`DROP DATABASE|TRUNCATE|DROP TABLE|FLUSHALL`、`git push --force`、`npm publish`、`docker system prune -a` → 分别 `deny` 或 `high`；`git add/commit`、`npm test`、`go test` → `low/medium`；其它 `medium`）。`NormalizeCommand(argv)`：词法切分/去引号/折叠空白；空 argv → deny。`MatchRule(rule, dispatch, norm)`：argv_prefix 逐 token 精确前缀匹配、作用域 `bot_id`（同 bot 且 workspace_id 为空或相同）、`host_id` 相同、未过期未撤销、`uses < max_uses`（0=不限）、risk ≤ medium。`Check` 顺序：deny 无规则可用 → ask（创建 permission Need，dedupe_key=`dispatchID+":"+sha256(pattern_hash)[:16]`，title「请求执行：<命令前 60 字>」，options allow/deny，priority `high`(high risk) / `normal`，risk 写入，argv_json）→ 命中规则 allow/ask。`CreateRuleFromApproval(n *NeedRow, botID, hostID, wsID string, scope string, ttlMs int, maxUses int) (*ApprovalRule, error)`：risk high/deny 返回 400「高危命令不支持记住，需逐次审批」。
- `approvals.go`：`GET /approvals/rules?botId=` → `{rules}`；`DELETE /approvals/rules/{id}`（或 `POST .../revoke`）→ 置 `revoked_at` + 审计 `bots-approve` → `{ok:true}`；`POST /needs/{id}/answer` 中 permission 的 `remember` 由 W05 `applyPermissionAnswer(ctx, need, answer)` 处理：若 `remember` 非空且 risk ≤ medium → 创建 rule（scope `bot`→workspace_id=''，`bot_host`→host_id=need.HostID? 简化：bot 作用域；ttlMs 默认 7 天，maxUses 默认 0）；返回 applied=true。
- `webhook.go`：`POST /hooks/{hookId}` 为公开前缀？**不在** `/worker/` 下且需 HMAC：为简化 v1 不开放匿名入口，改为 `POST /webhooks/{hookId}/trigger`（需登录，走插件 API）+ 校验 `X-Nebula-Signature: sha256=hex(HMAC-SHA256(secret, ts+"."+body))` 与 `X-Nebula-Timestamp` ±300s，body ≤64KB，nonce `X-Nebula-Delivery` 24h 去重（内存 map）；通道定义在 `wenyu.hooks` kv `[{id,secret(enc),botId,chatId,template?}]`；触发 = 向 chat 写 user 消息 + `startRunForMessage`。`GET /webhooks`、`POST /webhooks`（返回 secret 一次）、`DELETE /webhooks/{id}`。`VerifyWebhook(r *http.Request, secret string, body []byte) error` 函数可单测。
- `api_security.go`：`GET /security/policy` → `{policy:{defaultMode:"safe", egressAllowlist:[...], hostExecEnabled:false}}`；`PUT /security/policy` 校验并保存 kv `wenyu.security` + 审计 `bots-policy`。`POST /policy/check` `{argv:[...], botId?, hostId?, workspaceId?, dispatchId?}`（登录态调试用）→ `{decision}`。`POST /worker/check` 由 W04 路由转入？契约：W04 的 `/worker/*` 路由中 `POST /worker/check` 调用 W05 的 `func (a *App) handleWorkerCheck(w,r)`（W05 实现，校验 worker 令牌由 W04 中间件完成；简化：`/worker/check` 只读查询不落 need 时返回 allow/ask/deny，若 ask 则创建 permission need 返回 needId）。

### 2.8 运行时（W02，详见 06）

- 包 `internal/agentrt`，API 见 §2.5（`RunRequest/RunResult/Runner/NewRunner/Options/AgentInfo`）。
- 文件建议：`runner.go`（接口+Options+NewRunner+Semaphore globalMax=8）、`claude.go`、`codex.go`、`shell.go`、`spawn.go`/`proc_unix.go`/`proc_windows.go`（PGID 终止；windows `taskkill /T /F`）、`parse.go`（JSONL 流解析容错：半行、超长行截断、非法 JSON 跳过）、`creds.go`（不落盘，env 注入 & 脱敏）、`doctor.go`（PATH 探测 + `~/.local/bin`、nvm bin 路径；填手填路径 env `WENYU_CLAUDE_BIN`/`WENYU_CODEX_BIN`）。
- claude 参数：`claude -p --output-format stream-json --verbose --include-partial-messages --permission-mode <safe→default|plan? 用 "default"；yolo→"bypassPermissions"> [--model X]`；prompt 走 stdin。codex：`codex exec --json -o <tmpLastMsg> -C <cwd> -s workspace-write|read-only -a never [--model X]`，prompt 走 stdin。**从不经 shell 拼接用户输入**。
- env 白名单：构造子进程 env：保留 `PATH, HOME, USER, LOGNAME, SHELL, LANG, LC_*, TERM, TZ, TMPDIR, XDG_*, NVM_*, NODE_*, npm_*`；**删除** `CLAUDE_CODE_*`, `CLAUDECODE`, `ANTHROPIC_API_KEY`(除非 req.Env 显式注入), `CONSOLE_ENCRYPTION_KEY`, `NEBULA_*` 中非白名单项；追加 `WENYU_API=<BaseURL>/api/plugins/wenyu-bots/api`, `WENYU_TOKEN=<token>`, `WENYU_DISPATCH_ID`, `WENYU_TASK_ID`, `WENYU_RUN_ID`, `WENYU_PROMPT`（shell adapter 用）；`req.Env` 追加在后。PATH 补 `~/.local/bin` 与 `~/.nvm/versions/node/*/bin`。
- 超时/空闲/取消：`exec.CommandContext` + 独立进程组；超时或 ctx 取消 → SIGTERM 进程组，1.5s 后 SIGKILL，3.5s 内返回；`IdleTimeout` 按最后输出时间判断。并发上限 `Semaphore`（`globalMax = opts.GlobalMax or 8`）。
- shell adapter：`sh -c <req.Prompt>`（Prompt 为完整脚本）；退出码 0 → succeeded；超时 → timed_out；`ErrorCode` 尝试从 stderr 识别 `RATE_LIMITED`→rate_limited、含 `delete_failed`→delete_failed、认证失败→auth、其余 failed。
- 输出脱敏：结果 Output 先经简单正则替换（`sk-...`, `ghp_...`, `wy_...`）为 `[REDACTED]`（W05 还会二次脱敏）。
- Doctor：返回 `[]AgentInfo`（claude/codex/shell），Version 执行 `--version`（超时 2s）。
- 单测（不跑真实 CLI）：`parse_test.go`、`runner_test.go`（用 `sleep`/`echo` 假命令验证超时、取消、PGID、env 白名单、输出解析）。`go test -race ./internal/agentrt/...` 通过。

## 3. 前端契约

API 基址：`/api/plugins/wenyu-bots/api`。统一用宿主 `lib/api.ts` 的 `api()`（自动带 `X-Requested-With`）。所有组件 `"use client"`，不引入新 npm 依赖。

### 3.1 数据层（W07 独占：`lib/panels/wenyubots/{types.ts,api.ts,store.ts,sync.ts,tree.ts,useWindowedRows.ts}`）

`types.ts` 导出 §2.4 对应的 TS 接口：`SidebarSnapshot, BotNode, ChatBrief, WorkspaceBrief, ProjectNode, HostRef, NeedView, ChatMessage, RunView, TaskView, DispatchView, ItemView, ApprovalRule, SecretView, AgentInfo, WenyuEvent, WenyuState`。
`WenyuState`：
```ts
export interface WenyuState {
  connection: "idle"|"connecting"|"live"|"polling"|"offline"|"disabled";
  seq: number; lastEventAt: number; lastSyncAt: number;
  snapshot: SidebarSnapshot | null;
  needs: NeedView[];
  selection: { botId: string | null; chatId: string | null; workspaceId: string | null; mainTab: "chat"|"needs"|"settings" };
  chat: { chatId: string | null; messages: ChatMessage[]; hasMore: boolean; loadingOlder: boolean; sending: boolean; run: RunView | null; tasks: TaskView[] };
  error: string | null;
  stale: boolean; // 降级为轮询时为 true
}
```
`store.ts` 导出：`useWenyuState(): WenyuState`（`useSyncExternalStore`，服务端快照同一常量）、`getWenyuState()`、`ensureWenyuSync()`（幂等；`EventSource(<prefix>/events)`；45s 无消息/onerror → 降级 5s 轮询 `refreshWenyu(true)` 并置 `connection:"polling"`；`resync`/重连成功 → `refreshWenyu(true)` 并 `connection:"live"`；收到 `message.created` 且属于当前 chat → 拉增量或直接插入；`needs.updated` → `fetchNeeds()`；`run.updated/task.updated` → 更新当前 run；`notify` → sonner toast + 若 localStorage `wenyu-browser-notify` 为 "1" 且 `Notification.permission==="granted"` 则 `new Notification("WENYU Bots",{body})`）、`stopWenyuSync()`。
Actions（均 async，错误用 `toast.error(errorMessage(e))` 并 rethrow）：`refreshWenyu(force?)`, `fetchNeeds()`, `loadMessages(chatId, opts?:{before?:number})`, `sendMessage(chatId, text, opts?:{mode?:string})`（乐观插入 pending 消息，clientMsgId = `crypto.randomUUID()`，成功后替换并 refresh；失败标 failed 并 toast）, `selectBot(botId)`, `selectChat(botId, chatId)`, `selectWorkspace(wsId)`, `openChatTab()`, `openNeeds()`, `openSettings()`, `createBot(input)`, `updateBot(id, patch)`, `deleteBot(id)`, `togglePauseBot(bot)`, `createChat(botId, title?)`, `renameChat(id, title)`, `createProject(input)`, `createWorkspace(input)`, `deleteWorkspace(id)`, `retryWorkspaceDelete(id)`, `answerNeed(id, body)`, `dismissNeed(id)`, `retryTask(id, body?)`, `cancelRun(id)`, `approvePlan(runId)`, `rejectPlan(runId, reason?)`, `bindWorkspace(botId, workspaceId)`, `unbindWorkspace(botId, workspaceId)`, `loadAgents()`（GET /doctor）, `saveSettings(patch)`。
`tree.ts`：`buildLeftRows(snapshot, {query, collapsedBots, collapsedProjects, filter})` 返回扁平行数组（类型 `LeftRow = {kind:"bot"|"chat"|"workspace"|"project"|"project-ws"|"section"|"add-chat"|"empty", id, ...}`），并在 `store` 中用 `getWenyuState()` 暴露。`useWindowedRows.ts`：~60 行窗口化 hook（行数 >200 启用）。
store 在模块级保存 `expandedBots/expandedProjects`（默认全部展开；`collapsedBots: Record<string,boolean>`），搜索 query 从 `settings.ui.wenyu-search`（用 `lib/ui-prefs.ts` `getUiPref/setUiPref`，路径 `wenyu.*`：`wenyu.lastBotId`, `wenyu.lastChatId`, `wenyu.mainTab`, `wenyu.leftWidth`）。持久化总大小须 <2KB。

### 3.2 UI 组件（W08 + W09）

共享 props：`{ pluginId: string; panelId: string; hosts?: HostPublic[]; hostId?: string; onNotify?: ...; onNavigate?: (view: string) => void; onOpenHost?: (hostId: string) => void; onOpenPluginPanel?: ... }`。

W08（`components/panels/wenyubots/WenyuBotsPanel.tsx`, `BotsLeftPane.tsx`, `BotsConnBanner.tsx`, `BotDialogs.tsx`）：
- `WenyuBotsPanel`：根 `<div data-testid="wenyu-bots-root" data-rail-mode={...} data-stale={stale?"1":"0"}>`，flex 占满 `h-full min-h-0`；左栏 `BotsLeftPane`（`data-testid="bots-rail"`, 宽度 `leftWidth` 默认 320px，桌面可拖动 resizer `bots-rail-resizer` 260–420px）；右侧 `data-testid="bots-detail"` 渲染 `ChatView`/`NeedsView`/`BotsSettingsView`（由 W09 提供，W08 直接 import）。连接 banner（disabled 409 / offline / polling）。挂载时 `ensureWenyuSync()`；`useEffect` 按 selection 自动选第一个 bot（或恢复 `wenyu.lastBotId`）。`onNavigate` 用于「打开完整设置/软件中心」（可传给子组件）。
- 移动端：`<=1024px` 左栏为覆盖抽屉（选择后关闭）；`<=640px` 主区全屏，头部显示 `data-testid="bots-mobile-back"` 返回左栏。
- `BotsLeftPane`：头部标题「Bots」+ `btn-bot-new`（打开新建 Bot 对话框）；搜索 `bots-search`（120ms 防抖，`btn-bots-search-clear`）；过滤 chips `bots-filter-all` / `bots-filter-needs`（带 `bots-filter-count`）/ `bots-filter-working`；`bots-needs-summary`（底部/顶部「⚠ N 项待你处理」点击 `openNeeds()`）；Bots 区 `data-testid="bots-section-bots"`：
  - `BotRow`：`data-testid="bot-row-<id>"` `data-status` `data-active`；头像 `bot-avatar-<id>`（avatar 值 `mascot:A1` 等渲染 emoji/首字母圆形 + color 背景）；名称 `bot-name-<id>`；时间 `bot-time-<id>`（相对时间）；摘要 `bot-preview-<id>`；徽标 `bot-needs-badge-<id>` `data-count`（pending needs >0 显示 `💬 N`）；状态点 `bot-status-glyph-<id>`；更多按钮 `btn-bot-more-<id>` 菜单 `bot-ctx-menu`（重命名、暂停/恢复、删除）。
  - 展开后：`ChatRow` `bot-chat-<id>`（`data-home` `data-unread`；主聊天显示 🏠 + 标题；未读点 `bot-chat-unread-<id>`；点击 `selectChat(botId,chatId)`）；`WorkspaceRow` `bot-ws-<id>`（`data-active` `data-host-id`；状态点 `bot-ws-dot-<id>`；名称 `bot-ws-name-<id>`；缩写徽标 `bot-ws-abbr-<id>` `data-error`；主机标签 `bot-ws-host-<id>`；错误行 `bot-ws-error-<id>` `data-code`：文案「删除失败」点击打开 `bot-error-dialog` 含 `btn-bot-error-retry` 重试删除、`btn-bot-error-abandon` 放弃）；「+ 新聊天」按钮 `btn-bot-new-chat-<botId>`。
  - 项目区 `data-testid="bots-section-projects"` + `btn-project-new`：`ProjectRow` `bot-project-<id>`（缩写 `bot-project-abbr-<id>`、名称、展开）；`ProjectWorkspaceRow` `bot-project-ws-<id>`（`data-home` `data-host-online`；缩写 `bot-project-ws-abbr-<id>`、名称、时间 `bot-project-ws-time-<id>`、主机 `bot-project-ws-host-<id>`）。
  - 空状态：无 bot 时 `bots-rail-empty` 含 `btn-bot-empty-new`；无匹配 `bots-no-match`；加载 `bots-rail-loading`；错误 `bots-rail-error` + `btn-bots-retry`。
- 对话框（`BotDialogs.tsx`，Radix Dialog via `@/components/ui/dialog`）：新建/编辑 Bot `bot-dialog`（名称 `bot-dialog-name`、agent 选择 `bot-dialog-agent`（claude/codex/shell）、头像/颜色、提交 `bot-dialog-submit`）；新建项目 `project-dialog`（`project-dialog-name`、`project-dialog-abbr`、`project-dialog-submit`）；新建工作区 `workspace-dialog`（`workspace-dialog-project`、`workspace-dialog-name`、`workspace-dialog-path`、`workspace-dialog-host`、`workspace-dialog-submit`）；重命名 `rename-dialog`。宽度 `sm:max-w-md`，移动端友好。

W08 产出 `ChatView.tsx`、`MessageList.tsx`、`NeedsStrip.tsx`（导出 `export function NeedsStrip({ botId }: { botId?: string })`，`botId` 省略表示列出全部 pending needs；被 W14 的 `NeedsView` 复用）。W09 产出 `NeedsView.tsx`、`WorkspaceView.tsx`、`BotsSettingsView.tsx`（均 export 同名组件；`NeedsView` 渲染 `<NeedsStrip />` + 按 bot 分组标题）。W08/W09 均 import `@/lib/panels/wenyubots/store` 的 `useWenyuState` 与 actions。

W08（`ChatView.tsx, MessageList.tsx, NeedsStrip.tsx`）：
- `ChatView`：头部 `bot-detail-header`：`bot-detail-title`（bot 名 › 聊天标题）、`bot-detail-status`（状态点+文案：空闲/工作中/需要你/已暂停/错误）、按钮：打开工作区/暂停恢复/`bot-detail-host-open`（若 bot 有绑定主机的 workspace，点击 `onOpenHost?.(hostId)`）。
- `NeedsStrip` `bot-needs-strip`：当前 bot 的 pending needs 卡片 `bot-needs-card-<id>`（kind 标签、标题、body、risk 标记；按钮 `btn-bot-needs-allow-<id>`（choice allow / approve / yes 取决于 kind：plan_approval→approve, 其它→allow）、`btn-bot-needs-always-<id>`（仅 permission 且 risk low/medium 显示，「总是允许」带 remember `{scope:"bot"}`）、`btn-bot-needs-deny-<id>`（打开原因输入 `bot-need-deny-reason` + 确认 `btn-bot-needs-deny-confirm`）；question 类型显示文本输入 `bot-need-answer-input` + 提交 `btn-bot-needs-answer-submit`）。
- `MessageList` `bot-messages`：每条 `bot-msg-<id>` `data-role` `data-kind`（纯文本 `whitespace-pre-wrap break-words`，禁止 dangerouslySetInnerHTML）；role=user 右侧气泡、bot 左侧、system 居中、worker 结果用 `bot-result-card`；pending 显示「发送中…」，failed 显示重试；顶部「加载更早」按钮 `btn-bot-load-older`；自动贴底；挂载上限 200；空状态提示。
- `Composer`：`bot-composer` textarea `bot-composer-input`（Enter 发送? 用 Ctrl/Cmd+Enter 发送，占位「给 <bot> 发消息…」）、模式选择 `bot-composer-mode`（自动分派 / 仅聊天）、发送 `btn-bot-send`；发送时调 `sendMessage(chatId, text, {mode})` 并清空。
- `NeedsView`（mainTab==="needs"）：全部 pending needs 按 bot 分组，复用 NeedsStrip 卡片；空状态「没有待你处理的事项」。
- `WorkspaceView`：工作区详情（路径/分支/主机 + 该工作区任务列表 + 打开终端/文件按钮）—— 可作为 ChatView 下方的 tab 或当 selection.workspaceId 选中时在右侧显示；简化为：当 `selection.workspaceId` 非空且 mainTab==="workspace" 时渲染；提供 `workspace-view`、`workspace-task-<id>`、`btn-workspace-open-terminal`、`btn-workspace-open-files`（调 `onNavigate?.("files")` + `onOpenHost?.`）。
- `BotsSettingsView`（mainTab==="settings"）：连接状态（connection、seq、lastSyncAt）、agents 探测结果（`loadAgents()`，显示 claude/codex/shell 安装状态与路径）、浏览器通知开关（`btn-toggle-browser-notify`，勾选时请求 Notification.permission 并写 localStorage `wenyu-browser-notify`）、引擎设置表单（maxWorkers/maxAttempts/taskTimeoutMs/requirePlanApproval，`btn-save-bots-settings`）、刷新/断开重连按钮 `btn-bots-reconnect`。提供 `btn-open-bots-settings`（ChatView 头部进入）。
- 右侧顶部 tab 切换按钮：`btn-bots-tab-chat`、`btn-bots-tab-needs`、`btn-bots-tab-settings`（在 ChatView 头部或 BotsDetail 顶部均可，但需全局唯一）。

W10（宿主前端联动）：
- `components/plugins/types.ts`：`PluginPanelSpec` 加 `fullBleed?: boolean`；`PERMISSION_LABELS` 增补：`"ssh:exec":"远程 SSH 执行"`, `"hosts:write":"修改主机记录"`, `"bots:read":"读取 Bots 数据"`, `"bots:write":"写入 Bots 数据"`, `"bots:run":"触发 Bot 运行"`, `"bots:approve":"审批 Bot 请求"`, `"bots:secrets":"管理 Bot 凭据"`, `"bots:admin":"Bots 管理"`（保留现有键以免破坏引用；移除 `host:read`/`audit:write` 仅当确认无引用）。
- `components/plugins/nativePanels.tsx`：`NativePanelProps` 加 `onNavigate?: (view: string) => void; onOpenHost?: (hostId: string) => void;`；`NATIVE_PANELS` 加 `WenyuBotsPanel: lazyNative<NativePanelProps>("WenyuBotsPanel", () => import("@/components/panels/wenyubots/WenyuBotsPanel").then((m) => ({ default: m.WenyuBotsPanel as unknown as React.ComponentType<NativePanelProps> })))`。
- `components/plugins/PluginPanelHost.tsx`：props 加 `onOpenHost?` 并透传给 native。
- `components/layout/TopBar.tsx`：props 加 `notificationCount?: number; onNotificationsClick?: () => void; notificationsEnabled?: boolean`；铃铛改为 `<button data-testid="topbar-bell" ...>`（无回调时保持不可点 div 外观），有 count>0 时渲染 `<span data-testid="topbar-bell-badge">count</span>`。
- `components/layout/ConsoleShell.tsx`：
  - 导入 `Bot` 图标并加入 `PLUGIN_ICONS`；`const fullBleed = Boolean(activePluginPanel?.fullBleed)`；当 `view` 是 `plugin-panel:wenyu-bots:wenyu-bots` 且 fullBleed 时（桌面 `lg+`）：使用 48px rail 形态（复用 `sidebarRail` 分支，但 rail 上增加按钮 `btn-host-sidebar-open`（`PanelLeftOpen`）点击后打开宿主主机侧栏抽屉 `hostRailOpen`，抽屉内渲染 `<Sidebar .../>` 宽 300px 可关闭）；主区 `p-0`；移动端保持原样。把 `onOpenHost={(id)=>{ const h=hosts.find(...); if(h){ setMobileNavOpen(false); openTerminal(h);} }}`、`onNavigate` 传入 `PluginPanelHost`。
  - 铃铛：`const hasWenyu = pluginPanels.some(p => p.pluginId === "wenyu-bots")`；用 `useWenyuState()`（无条件调用 Hook）+ `useEffect(() => { if (hasWenyu) ensureWenyuSync(); }, [hasWenyu])`；传 `notificationCount={hasWenyu ? wenyuState.snapshot?.counts.needsYou ?? wenyuState.needs.length : 0}`、`onNotificationsClick={() => navigate("plugin-panel:wenyu-bots:wenyu-bots")}`。
  - `?view=` 深链：首次挂载读取 `new URLSearchParams(location.search).get("view")`，若为已知 view key（含 `plugin-panel:*`）则 `setView(...)` 并 `history.replaceState` 去掉参数（在 lastView 恢复之后生效）。
  - 监听 `window` 事件 `nebula:open-files`（detail `{hostId, path}` → 打开文件视图，可不强制初始路径）与命令面板已有 navigate 即可。
- `components/hub/HubView.tsx`：导入 `Bot` 图标，`ICON_MAP.Bot = Bot`，`PLUGIN_PANEL_DEFAULTS["wenyu-bots"] = { title: "Bots", desc: "多 bot 会话 · 项目工作区 · 任务编排 · Needs you", category: "extension", color: "#22d3ee", icon: Bot }`。
- `components/CommandPalette.tsx`：插件面板已自动进入导航项；确保图标查找含 `Bot`（若使用本地图标表则补 `Bot`）。
- `src/styles/globals.css`：仅在需要时追加少量 `.wenyu-*` 动画/滚动样式。
- 必须 `npx tsc --noEmit` 通过（在 worktree 中 symlink node_modules）。

## 4. 验证脚本与测试（W11、W12、W13）

- W11：`scripts/verify-wenyu.mjs`（端口 3091，timeoutSec 480，含 reg/lifecycle/CRUD/编排/Needs/webhook/审计/鉴权段）、`scripts/verify-wenyu-data.mjs`（3092）、`scripts/verify-wenyu-runtime.mjs`（3093）、`scripts/verify-wenyu-security.mjs`（3094）；`scripts/fixtures/wenyu/{fake-worker.sh,fake-agent.sh}`；`scripts/verify-all.mjs` KNOWN 追加 5 项、ORDER 在 "ux" 之后 "web" 之前插入 `wenyu, wenyu-data, wenyu-runtime, wenyu-security, wenyu-ui`；`internal/plugins/panelmeta/panelmeta_test.go` 增加 `_ ".../internal/wenyubots"` 与 `"wenyu-bots"` 期望（category `extension`, desc 同 §0, order 72, icon `Bot`, color `#22d3ee`, title `Bots`）；`scripts/verify-hub-meta.mjs` `BUILTIN_PANELS` 增 `wenyu-bots` 行并把「9 个」文案改为「10 个」（仅断言循环数据，不改其它逻辑）。
- W12：`scripts/verify-wenyu-ui.mjs`（端口 3430，timeoutSec 720；Playwright，Chromium 路径查找复用 `verify-plugins-ui.mjs` 的 `findChromium`；截图输出 `docs/screenshots/wenyu/01..NN-*.png` + `report.json`；**真实浏览器交互**：Hub 进入 Bots → 新建 bot → 发送消息（自动分派，shell agent 执行一个 `echo` 任务；或 `autoRun:false` 只聊天）→ 看到回复 → 打开 Needs（通过 API 或任务触发一个 needs 并点击批准）→ 新建项目/工作区 → 触发删除失败（simulateError）看到红色「删除失败」徽标并重试 → 顶栏铃铛红点 → 4 档响应式（1440×900 / 1024×768 / 768×1024 / 390×844）截图 → console error 0 / pageerror 0）。脚本可在合并后由协调者运行调试。
- W13：文档 `docs/GO-wenyu.md`（功能、架构、API 摘要、测试、限制）；`docs/PLUGIN-SDK.md` 增 §10（wenyu-bots 作为 native 插件范例、Deps.DB/Lifecycle/PublicAPI/FullBleed）；`docs/SECURITY.md` 增 Wenyu Bots 小节（信任模型、令牌、秘密、审批）；`docs/GO-hub-panels.md`「9 个内置」→ 10 个（若存在该表述）。

## 5. 工作方式

- 每个 worker 在独立 worktree（`/home/ubuntu/orca/workspaces/terminal-console/wenyu-NN`，分支 `ubuntu/wenyu-NN`）工作，**只改自己拥有的文件**；不要 `git add` 别人的文件；完成后在自己 worktree `git commit`（信息前缀 `feat(wenyu-NN): `），回报：分支、commit、文件清单、未完成/风险。
- 前端 worktree：先 `ln -s /home/ubuntu/orca/workspaces/terminal-console/terminal-console/node_modules node_modules`（不要提交该符号链接）。
- Go worker 并行时各自包可能因缺少其他 worker 的文件而无法编译：保证 `gofmt -l` 为空、语法正确、严格按契约签名；不要为了编译而改写不属于你的文件。
- 测试只用 `NEBULA_AUTH_DISABLED=1` 的临时数据目录；不要触碰 docker 容器 `ai-oss-postgres`、`/home/ubuntu/workspace/ai-oss` 或现有服务；不要写入 `~/.orca` 以外他人目录。
