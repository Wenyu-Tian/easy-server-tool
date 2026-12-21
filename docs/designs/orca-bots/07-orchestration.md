# 07 任务/聊天执行引擎与编排（消息→任务分解→并行 worker→回收、Needs-you、重试与错误展示、通知、审计）

> 视角 07 / 10。只写设计，不改代码。对应「Orca-like Bots」插件（建议内置 native 插件 `orca-bots`）。本文聚焦**执行层与编排引擎**：聊天消息进来之后如何变成任务图、如何并行拉起并监督 worker、如何把结果收回来、何时需要人（Needs-you 审批队列）、失败如何分类重试与展示、通知怎么发、审计记什么。UI 结构见 02/03，数据持久化细节见 05，worker 进程如何驱动 CLI 见 06，安全策略见 08，Hub/终端联动见 09。

## 1. 目标与范围

**目标**
- 一条聊天消息（用户发起、或 webhook/定时触发）→ Planner 产出带依赖的任务图（Run / Task / deps）→ 调度器按并发上限并行派发 worker（Dispatch）→ 结构化回收结果并聚合为 Run 结论 → 需要人时进入统一的 **Needs-you** 队列（权限、提问、决策门、计划审批、失败升级）→ 消息/SSE 实时刷新左栏状态徽标与错误展示 → 通知与审计闭环。
- 与本机 Orca 的真实编排模型对齐（`orca orchestration run-* / task-* / worker-* / gate-* / send / ask`，只读观察结果见 §2.3），使之既能做“内置执行”也能做“Orca CLI 外部委托”（见 06）。

**范围外**：具体的 agent 进程/PTY 启动与提示词注入（06）、表结构最终定稿与保留策略（05）、权限白名单与 prompt injection 防护（08）、侧栏像素级视觉（02）。

**设计原则**：单一引擎 goroutine 串行做状态迁移；所有迁移走 SQLite 条件更新（CAS）保证幂等；worker 与引擎之间只通过**带能力令牌的窄协议**交互；任何自动动作（重试/继续）都不以 worker 文本内容为授权依据；错误永远有稳定 `code` 与可读中文 `message`。

## 2. 现状分析与可复用基元

### 2.1 宿主插件基元（已具备）
- `internal/plugins/builtin/builtin.go`：`Register(Definition)`、`RegisterNative(id, handler any)`（支持工厂 `func(Deps) http.Handler`）、`Deps{HostCreds, Audit, DataDir, Version}`、`SetDeps/GetDeps`。长生命周期引擎效仿 `internal/monitor/builtin.go`：`builtin.RegisterNative(PluginID, NewHandlerWithDeps(Deps{}))` 在包内单例持有引擎。
- `internal/api/plugins.go`：`handlePluginAPIProxy` 对 native 插件去掉 `/api/plugins/{id}` 前缀后直接 `h.ServeHTTP(w, req)`（第 527–553 行），并注入 `X-Nebula-Plugin-Id / X-Nebula-User-Id`；native 流式依赖 `internal/api/security.go` 的 `apiJSONWriter.Flush()` 与 `Unwrap()`（已支持，安装日志 NDJSON 即走此通道）。
- `internal/api/auth_middleware.go` `authWrap`：步骤 4 要求登录（Cookie 或 Bearer/`X-API-Token`），步骤 5 对 Cookie 会话做 CSRF（`csrfOK`，GET/HEAD 放行，`X-Requested-With` 或同源 Origin 即可；`lib/api.ts` 的 `api()` 已自动加）。**关键缺口**：worker 是本地子进程，没有浏览器会话，回调 `/api/plugins/orca-bots/api/worker/*` 会被 401 拦截，见 §3.12。
- 面板贡献：`ConsoleShell.tsx` 读 `/api/plugins/contributions` 生成 `plugin-panel:<pluginId>:<panelId>` 视图，`PluginPanelHost` → `nativePanels.tsx` `NATIVEPANELS` 映射；面板 `category` 白名单为 `core|hosts|web|data|monitor|extension`（`internal/plugins/manifest.go` `panelCategoryOrder`），不是插件 category 的 `ai`。`panelmeta_test.go` `TestBuiltinPanelsMetadata` 校验内置面板元数据，应补一行期望值。

### 2.2 可复用的执行/并发/审计/通知先例
| 先例 | 位置 | 本文复用点 |
| --- | --- | --- |
| 批量执行并发池、状态轮询、取消、超时、重启恢复为 `interrupted` | `internal/api/batch.go`（`opsState.start/run/runHost/cancel`、`loadHistory`）、`docs/GO-batch.md` | Dispatch 状态机、取消语义（取消未开始→`任务已取消，未执行`；运行中→`任务已取消，执行被中断`）、重启恢复 |
| 后台引擎生命周期（懒启动 goroutine + 显式停止） | `internal/monitor/engine.go` `ensureStarted/collectorLoop/StopCollector` | 调度循环 `ensureStarted`、`Shutdown` 时停引擎、完成未执行任务标记 |
| 进程组/进程树终止（跨平台） | `internal/plugins/proc_unix.go` / `proc_windows.go`（sidecar 用） | worker 超时/取消时杀进程树，防孤儿 |
| 审计（600 字截断、`RedactAuditMeta`、4000 字节摘要） | `internal/store/audit.go`、`internal/api/server.go` `s.audit` | 通过 `deps.Audit` 写事件；只记 ID 与短摘要 |
| Webhook 推送 | `internal/monitor/engine.go` `SendWebhook`（5s 超时，`Channel{URL,Method,Headers}`） | 自有 `notify.go` 复用同构实现（monitor 包不宜被 orcabots 直接依赖） |
| SQLite KV 与 json 列 | `internal/store/store.go` `kv` 表、`batch_history` upsert | 通道/配置放 `kv`（key `orcabots.config`），流水表用本文 DDL |
| 浏览器 Notification API | `components/panels/monitor/MonitorCenterPanel.tsx`（轮询+Toast+`new Notification`） | SSE 推送后同样弹 Toast 与系统通知，权限申请文案复用 |
| 内置包接入方式 | `internal/api/cronmgr_builtin.go`（空白 import `internal/cronmgr`） | 新增 `internal/api/orcabots_builtin.go` 空白 import `internal/orcabots` |

### 2.3 本机 Orca 编排数据模型（`orca orchestration * --help` 与 `--json` 只读观察）
- **Run / Task**：Run `{id:"run_99badb853c93", objective}` 是命名空间与收件箱，不自行调度（`run-list` 3 条含 `run_legacy_local`）；Task `{id:"task_<12hex>", run_id, parent_id, task_title, spec, status, deps?, dispatchId?, assignee?}`，状态 **`pending | ready | dispatched | completed | failed | blocked`**（`task-update --help`）；取消 = 先 stop/abandon worker 再 `failed --result cancelled`，之后 `worker-start --retry-of` 可重开。
- **Dispatch**：`worker-start` 产出 `ctx_<id>`（`assignee: structworker_<uuid>`），支持 `--retry-of <dispatch_id>`、`--timeout-ms`、`--keep-open`、`--worktree`、`--model/--effort`、`--item`。`worker-read` 读取有界输出；`worker-release` 释放终端；`deny` 拒绝权限提示并说明理由。
- **消息**：`--type status|dispatch|worker_done|merge_ready|escalation|handoff|decision_gate|question`；`--priority normal|high|urgent`；`worker_done` 携带 `--outcome succeeded|failed`、`--files-modified`、`--report-path`、`--phase`。`status` 不唤醒；`question` 唤醒。
- **问/门**：`ask --question [--options csv] [--wait] [--timeout-ms]`（默认 10 分钟、最长 30 分钟，超时保持 pending）；`gate-create --task --question --options json` / `gate-resolve` / `gate-list`；`worker-start --for <message_id>` 关联回答。
- **Item（Needs-you 来源）**：`orca bot item` 状态含 `Needs you / In progress / Waiting / Planned / 已完成`；`--help` 明示“若仍在等 owner 回答，item 保持 Needs you”。侧栏 `N` 徽标即该 bot 的 pending item/ask 计数。

### 2.4 缺口
`builtin.Deps` 只有 `HostCreds/Audit/DataDir/Version`，没有 DB、worker 运行时接口、关停钩子与“无需 Cookie 的 worker 回调通道”；无 SSE 事件总线（monitor 仅轮询）；无统一错误分类/重试框架（batch 只有单次 `timeout|error`）。

## 3. 详细设计

### 3.1 总体架构

```
 聊天消息 / webhook / 定时 → POST /runs {chatId, message, mode}
          ▼
 ┌──────────────────┐  PlanSpec[]   ┌───────────────────────────────────────┐
 │ Planner (分解器)   │──────────────▶│ Orchestrator 引擎 (单 goroutine)        │
 │  规则模板 + 可选   │◀──审批/修订───│ 唤醒源: API 变更 | worker 回调 | 定时器   │
 │  agent 规划调用    │               │ 职责: 状态机(ob_tasks)/ready集+并发信号量 │
 └──────────────────┘               │  超时心跳看门狗/重试退避/结果聚合/        │
                                    │  Needs-you 升级/通知 outbox/审计/SSE 序列 │
                                    └───────┬───────────────────▲───────────┘
                    Start/Stop/Answer/Send  │                   │ WorkerEvent / Report / Ask
                                            ▼                   │
                                  ┌───────────────────┐  ┌──────┴──────────────┐
                                  │ WorkerRuntime 接口 │  │ Worker 回调 API      │
                                  │ (06 提供: PTY/CLI) │  │ /worker/* (能力令牌) │
                                  └───────────────────┘  └─────────────────────┘
                                            │ spawn                 ▲
                                            ▼                       │
                                    claude / codex / 外部 Orca worker（带 env 注入）
```

事件流：引擎每次迁移写入 `ob_events(seq, run_id, task_id, kind, payload)` 并 `bus.Publish`；SSE `GET /events` 按 `Last-Event-ID` 回放，浏览器侧同时提供 5s 轮询兜底（EventSource 鉴权失败时）。

### 3.2 核心概念与状态机

**Run**：`planning → awaiting_plan → running → integrating → completed | partial_failed | failed | cancelled`。`awaiting_plan` 仅在 `requirePlanApproval` 为 `true`（或 `auto` 且任务数 > 1）时出现，对应一条 `plan_approval` Needs-you。

**Task**（对齐 Orca 六态，增加派生 `cancelling` 不落库，仅用 `status=dispatched + cancel_requested=1`）：

```
 pending ──deps 全 completed──▶ ready ──有并发槽──▶ dispatched ──report succeeded──▶ completed
    ▲                             │                     │
    │                        依赖失败且                ├─ report failed / 非0退出 / 超时
    │                        onDepFail=fail           ▼
    └──────── 重试(重置 deps 未变) ── failed ◀── 重试耗尽 / permanent / 取消
                                      │
                                      └─ 依赖失败且 onDepFail=block ─▶ blocked ──(人工 retry/跳过)──▶ ready
```

规则：`completed` 为终态；`failed` 可经 `POST /tasks/{id}/retry` 重开（新 Dispatch，`attempt+1`，`retry_of=旧 dispatch`）；`blocked` 不自动重试，必须人处理；一个 Task 同一时刻至多一个非终态 Dispatch（部分唯一索引兜底）。

**Dispatch**：`queued → starting → running → (succeeded | failed | timed_out | cancelled | lost)`；`succeeded/failed/timed_out/cancelled/lost` 为终态。`lost` = 宿主重启或心跳超 60s 后看门狗判定。每个 Dispatch 记录 `attempt`、`error_code`、`error_msg`、`exit_code`、`started_at/ended_at`、`worktree`、`handle`。

**Needs-you Item**：`pending → answered | denied | expired | dismissed | superseded`。同一 `(dedupe_key)` 的 pending item 唯一（例如同一 dispatch 连续两次权限请求同命令）。

### 3.3 数据模型（SQLite 草案；前缀 `ob_`，最终以 05 为准）

```sql
CREATE TABLE ob_runs (id TEXT PRIMARY KEY, chat_id TEXT, objective TEXT, status TEXT, plan_json TEXT,
  result_md TEXT, max_workers INTEGER DEFAULT 4, budget_json TEXT, created_at TEXT, started_at TEXT, ended_at TEXT, error TEXT);
CREATE TABLE ob_tasks (id TEXT PRIMARY KEY, run_id TEXT, parent_id TEXT, title TEXT, spec TEXT, role TEXT,
  deps_json TEXT DEFAULT '[]', on_dep_fail TEXT DEFAULT 'fail', verify_json TEXT, acceptance TEXT, timeout_ms INTEGER,
  status TEXT, cancel_requested INTEGER DEFAULT 0, attempt INTEGER DEFAULT 0, max_attempts INTEGER DEFAULT 3,
  result_summary TEXT, error_code TEXT, error_msg TEXT, retry_at TEXT, updated_at TEXT, ended_at TEXT);
CREATE INDEX ix_ob_tasks_run ON ob_tasks(run_id, status);
CREATE TABLE ob_dispatches (id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT, attempt INTEGER, retry_of TEXT,
  status TEXT, runtime TEXT, agent TEXT, model TEXT, worktree TEXT, handle TEXT, pid INTEGER, keep_open INTEGER DEFAULT 0,
  error_code TEXT, error_msg TEXT, exit_code INTEGER, report_json TEXT, log_bytes INTEGER DEFAULT 0,
  last_heartbeat_at TEXT, queued_at TEXT, started_at TEXT, ended_at TEXT, UNIQUE(task_id, attempt));
CREATE UNIQUE INDEX ux_ob_dispatch_active ON ob_dispatches(task_id) WHERE status IN ('queued','starting','running');
CREATE TABLE ob_needs (id TEXT PRIMARY KEY, bot_id TEXT, chat_id TEXT, run_id TEXT, task_id TEXT, dispatch_id TEXT,
  kind TEXT,  -- permission|question|gate|plan_approval|error_escalation|merge_conflict
  title TEXT, body TEXT, options_json TEXT, priority TEXT DEFAULT 'normal', status TEXT DEFAULT 'pending',
  answer_json TEXT, dedupe_key TEXT, created_at TEXT, expires_at TEXT, resolved_at TEXT, resolved_by TEXT);
CREATE UNIQUE INDEX ux_ob_needs_pending ON ob_needs(dedupe_key) WHERE status='pending' AND dedupe_key IS NOT NULL;
CREATE TABLE ob_messages (id TEXT PRIMARY KEY, run_id TEXT, chat_id TEXT, task_id TEXT, dispatch_id TEXT,
  kind TEXT, type TEXT, priority TEXT, body TEXT, payload_json TEXT, created_at TEXT);
CREATE TABLE ob_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, ts TEXT, kind TEXT, payload_json TEXT);
CREATE TABLE ob_outbox (id TEXT PRIMARY KEY, dedupe_key TEXT, event TEXT, priority TEXT, payload_json TEXT,
  status TEXT DEFAULT 'pending', attempts INTEGER DEFAULT 0, last_error TEXT, next_try_at TEXT, created_at TEXT, sent_at TEXT);
```

配置与通道放 `kv`（`orcabots.config`：`{maxWorkers:4, maxDispatchesPerRun:24, taskTimeoutMs:1800000, maxAttempts:3, backoffMs:[1000,4000,15000], requirePlanApproval:"auto", heartbeatTimeoutMs:60000, needsExpireMs:86400000, retentionDays:14, quietHours?:{from,to}}`；`orcabots.channels`：`[{id,name,type:"browser"|"webhook",url?,secret?,events:[...],enabled}]`）。写操作全部在引擎锁内 + 事务内完成“状态更新 + 事件插入 + outbox 入队 + 审计”。

### 3.4 消息→任务分解（Planner）

```go
type PlanInput struct { ChatID, Message, Objective, Context string; MaxTasks int; WorktreeHints []string }
type PlanTask struct {
    Key, Title, Spec, Role string       // Key 供 deps 引用；Role 如 impl/review/test
    DependsOn []string                  // 引用同计划内其他 Key
    OnDepFail string                    // fail | block | skip
    Acceptance, VerifyCmd string
    TimeoutMs int
    Worktree  string                    // new-child | <path> | inherit
}
type PlanSpec struct{ Tasks []PlanTask `json:"tasks"`; Rationale, MergeStrategy string }
type Planner interface{ Plan(ctx context.Context, in PlanInput) (PlanSpec, error) }
```

两级实现，均产出同一 `PlanSpec`：
1. **规则/模板分解**（v1 默认，零成本零延迟）：`@parallel 3 <goal>`、`@step a | b | c`、前缀 `[worker]`；多段列表 → 每个顶层列表项一个 Task，第 2 项起默认 `dependsOn: [前一项]` 除非带 `(parallel)` 标记；否则单 Task。Webhook 触发可指定 `plan.template`。
2. **Agent 规划**（可选，走 06 的 runtime 起一个只读 planner 子进程）：要求输出严格 JSON `PlanSpec`；用 `json.Unmarshal` 校验（Key 唯一、无环、依赖存在、任务数 ≤ `maxTasks` 默认 8），失败回退模板并把原始文本附在运行事件 `plan.fallback` 中。
   - 环检测：Kahn 拓扑排序；有环直接 400 `计划存在循环依赖：A → B → A`。

落库流程（在 `POST /runs` 内同步完成校验后入队）：Run(`planning`) → 保存 Plan → 若 `requirePlanApproval`（`auto` 时 `len(tasks)>1`）→ Run(`awaiting_plan`) + `ob_needs(kind=plan_approval)`；批准后调用 `materializePlan`（原子插入 Task 行并计算初始 ready 集）。计划审批回答可携带 `edits`（改 spec/增删任务），只允许在 `planning/awaiting_plan` 应用（CAS 条件更新）。

### 3.5 调度器与并行 worker

```go
type Engine struct {
    mu   sync.Mutex
    db   *sql.DB
    rt   WorkerRuntime       // 由 api.New 注入；缺省用 LocalExecRuntime（06）
    bus  *EventBus           // SSE 扇出 + ring 256
    wake chan struct{}       // cap 1，非阻塞 signal
    stop chan struct{}
    wg   sync.WaitGroup
}
type WorkerSpec struct {
    RunID, TaskID, DispatchID, Agent, Model, Effort, Worktree, Spec, Acceptance string
    TimeoutMs int; KeepOpen bool; Env map[string]string // NEBULA_BOTS_API, NEBULA_BOTS_WORKER_TOKEN, NEBULA_BOTS_TASK_ID...
    OnEvent func(WorkerEvent) // phase/log 文本流（节流持久化）
}
type WorkerRuntime interface {
    Start(ctx context.Context, spec WorkerSpec) (handle string, pid int, err error)
    Stop(ctx context.Context, handle string, force bool) error
    Answer(ctx context.Context, handle string, answer NeedAnswer) error // 权限/提问：写 stdin、恢复或 deny
    Release(ctx context.Context, handle string) error
}
func (e *Engine) ensureStarted() // sync.Once，仿 monitor.Engine.ensureStarted
func (e *Engine) loop() { for { select { case <-e.wake: case <-e.stop: return }; e.reconcile() } }
func (e *Engine) reconcile() {
    e.mu.Lock(); defer e.mu.Unlock()
    e.applyTimeoutsLocked()      // running 超时 → Stop → dispatch timed_out
    e.checkHeartbeatsLocked()    // heartbeat 过旧 → mark lost → retry/升级
    for _, run := range e.activeRunsLocked() {
        if run.status == "integrating" { e.tryIntegrateLocked(run); continue }
        ready := e.readyTasksLocked(run)               // pending 且 deps 全 completed（或 skip）
        for _, t := range ready {
            if !e.acquireSlotLocked(run) { break }     // 并发信号量：run.maxWorkers 且全局上限
            e.startDispatchLocked(t)                   // 先写 DB(queued→starting) + 占位，再异步 rt.Start
        }
    }
    e.pumpOutboxLocked()
}
```

- **并发控制**：每 Run `max_workers`（默认 4，上限 10，与 Orca 的“10 个 worker”一致）；全局 `maxGlobalWorkers`（默认 8）防资源打爆；每 worktree/host 至多 1 个写 worker（由 06 的 worktree 分配保证，引擎通过 `WorktreeLease` 检查）。
- **启动失败**（`rt.Start` 返回错）：分类（如二进制不存在 → `permanent`），写 `dispatch.failed`；`transient` 走退避重试。`rt.Start` 在独立 goroutine 内带 10s 启动超时；若 DB 写失败则 `rt.Stop` 回收，保证不泄漏子进程。
- **看门狗**：引擎每 5s tick 一次（`time.NewTicker`，由 loop 驱动）；`running && now-last_heartbeat > heartbeatTimeout` 先标记 `stalled` 发事件，再过一轮仍无心跳则 `Stop(force=true)` → `lost` → 进入重试/升级逻辑。worker 需每 15s 调 `POST /worker/heartbeat`（06 的 adapter 可在无输出时定时发）。
- **取消**：`POST /tasks/{id}/cancel` CAS 置 `cancel_requested=1`；若 `pending/ready` 直接 `failed(code=cancelled)`；若 `dispatched` 调 `rt.Stop`，收到退出后终态 `cancelled`（`error_code=user_cancelled`）。Run 取消级联所有非终态 Task，终态后 Run=`cancelled`（保留已完成产物）。语义对齐 `batch.go`：未开始任务 `任务已取消，未执行`，运行中 `任务已取消，执行被中断`。
- **崩溃恢复**（启动时 `recoverOnBoot`，仿 `opsState.loadHistory`）：`starting/running` 的 Dispatch → `lost(error_code=host_restart)`，若 `keep_open` 且 runtime 可续接则恢复跟踪，否则按 `interrupted` 视为 transient 重试（attempt 不超 max）；`ob_needs` 中 `permission/question/gate` 保持 pending（worker 若已死，回答时返回 409 并提示重试）；`ob_outbox` `pending` 继续投递；`ob_events` 保留供 SSE 回放。

### 3.6 结果回收与聚合

**Worker 回报协议**（worker 侧用随插件分发的薄 CLI `nebula-bots` 或 06 的 hook 调用；也接受 adapter 从进程退出码合成）：

```
POST /worker/report {dispatchId, reportId, outcome:"succeeded"|"failed", summary, filesModified[], artifacts[],
                     checks:[{name,ok,detail}], next?, error?:{code,message}, phase?}
→ 200 {accepted:true} | 409 {error:"dispatch 已终态"}   // reportId 幂等
```
引擎处理顺序（锁内）：① 按 `reportId` 去重，校验 Dispatch 属于该 token 且仍 `running`（CAS `UPDATE ... WHERE status='running'`）。② 若 Task 配置 `verifyCmd`：06 的 runtime 在同一 worktree 执行（超时 120s，输出截断 64KB）；`ok=false` → 覆盖为 `outcome=failed, error.code=verification_failed`，摘要附校验输出；校验命令只来自计划/用户，不来自 worker 报告。③ `succeeded` → Dispatch `succeeded`、Task `completed`、写 `result_summary/files_modified/artifacts`；`failed` → 进 §3.8 分类器。④ 报告带 `questions[]` 时转为 `ob_needs(kind=question)`（worker 可 `ask --wait` 保持运行等待回答）。⑤ 解锁下游：deps 全 completed → 下游 `ready`；某 dep 终态 failed/cancelled 时按 `on_dep_fail`：`fail` → `failed(code=dependency_failed)`；`block` → `blocked`；`skip` → `completed(code=skipped_dep_failed)` 并继续解锁。⑥ 全部 Task 终态 → Run `integrating`：`tryIntegrateLocked` 按拓扑序拼接各 Task 的 `result_summary`、变更文件、校验结果、遗留问题生成 `result_md`；有合并策略（06/09 `MergeWorktrees(run)`）则执行，冲突 → `ob_needs(kind=merge_conflict, priority=high)` 且停在 `integrating`；无失败 → `completed`；有失败且已处理 → `partial_failed` 并生成 `error_escalation` Needs-you（重试 / 跳过并收尾 / 放弃）。`result_md` 以 `ob_messages(kind=result)` 写回聊天。

**防刷屏**：worker 的日志/阶段事件只更新 Dispatch 的 `phase` 与 `log` 环形缓冲（每 dispatch 256KB 截断追加 `…[输出过长已截断]`，写 `ob_events` 时做 100ms 合并），不逐 token 写 SQLite 主表。

### 3.7 Needs-you 审批队列（人机协同）

```
 来源                                    统一队列 ob_needs                        回答路径
 ─────────────────────────────────────  ───────────────────────────────         ─────────────────────────────
 worker 权限提示(06 hook/PTY 嗅探)  ─┐    priority: urgent > high > normal  ─▶  POST /needs/{id}/answer
 worker ask / gate-create           ─┼─▶  status: pending                     {choice?, text?, remember?}
 计划审批 (plan_approval)            ─┤    dedupe_key: dispatch:cmd 哈希        │ 引擎锁内 CAS pending→answered
 失败升级 / 合并冲突 / 超时         ─┘    expires_at: now + 24h (可配)        ▼
                                                                         rt.Answer(handle, ans) 或 修改 Task/Run
```

- **呈现**：侧栏 bot 行右侧徽标 = 该 bot pending `ob_needs` 数（对应截图 `N`），条目下摘要取优先级最高者 `Needs you · <title>`；按 run 展开在聊天视图顶部固定“待你处理”卡片条（02/03 细化）。
- **优先级与抢占**：`urgent`（危险命令权限、合并冲突、全部 worker 卡住）置顶并触发即时 Webhook；允许 `POST /needs/{id}/answer` 带 `alwaysAllow:true` 生成白名单规则（规则存储与校验归 08，引擎只发 `decision` 给 runtime）。
- **回答语义**：`permission` → `allow|deny`（deny 必填 `reason`，worker 继续而非失败，对齐 `orca orchestration deny`）；`question` → `option` 或自由文本；`gate` → 选中 option 并记录 `resolved_by/at`，被阻塞的 Task 从 `blocked` 回 `ready`；`plan_approval` → `approve|reject`（可带 `edits`）；`error_escalation` → `retry|skip|abandon|edit_spec`；`merge_conflict` → `retry|abandon`。
- **并发与幂等**：回答用 `UPDATE ob_needs SET status='answered' WHERE id=? AND status='pending'`，RowsAffected=0 返回 409 `该请求已处理或已过期`；worker 已退出（`lost`）时回答仍记录答案，并在响应里 `applied:false, reason:"worker_lost"`，由后续 retry 接收 `previousAnswer`。
- **过期**：`expires_at` 到时按 `onExpire`（默认 `escalate`：续 24h 仅一次并通知；之后自动 `deny` 权限类、`dismiss` 其余；可配 `abort` 使 Task `failed(code=needs_expired)`）。定时器与 reconcile 同一 tick 处理。
- **安全**：worker 输出/提问文本仅作为展示内容转义渲染（React 默认转义），绝不从文本里解析“自动批准”指令；同一 `dedupe_key` 合并重复请求防“弹窗轰炸”。

### 3.8 重试策略与错误展示（含「删除失败」红徽标）

```go
type ErrorClass string // transient | timeout | auth | conflict | permanent | cancelled | dependency | verification
type Failure struct { Code string; Message string; Class ErrorClass; Retryable bool; RetryAfterMs int; Detail string }
func Classify(exitCode int, stderr string, errCode string, kind string) Failure
```

| class | 典型 code / 场景 | 自动重试 | 展示（侧栏/任务行） |
| --- | --- | --- | --- |
| `transient` | `worker_spawn_failed`、`ssh_dropped`、`rate_limited`(429, `Retry-After`)、`host_restart` | 是，退避 `[1s,4s,15s]`+0–30% jitter，最多 `maxAttempts`(3)；受 `RetryAfterMs` 约束 | 黄色“重试中 (2/3) · 4s 后”旋转指示 |
| `timeout` | `task_timeout`、`start_timeout`、`heartbeat_lost` | 一次（加时 50%），再失败转 `error_escalation` | 橙色“超时”，附耗时 |
| `auth` | `permission_denied`、`needs_login`、`api_key_invalid` | 否 | 橙色“需要授权” + Needs-you |
| `conflict` | `worktree_conflict`、`merge_conflict`、`base_moved` | 否 | 红色徽标 `合并冲突` |
| `permanent` | `binary_missing`、`delete_failed`（如目标被占用/无权限删除）、`disk_full`、`invalid_spec`、`path_escape` | 否（`edit_spec`/人工 retry 后才可） | 红色徽标 `<动作>失败`，tooltip/详情显示 `error.message` |
| `verification` | `verify_cmd_failed`、`tests_failed` | 否（默认） | 红色徽标 `校验失败` + 校验摘要 |
| `cancelled` | `user_cancelled` | 否 | 灰色“已取消” |

- **展示映射**：侧栏/工作区行用 `Badge` 组件（现有 `components/ui/badge.tsx`），文案取错误域名词表：`delete_failed → 删除失败`、`push_failed → 推送失败`、`merge_conflict → 合并冲突`、`needs_permission → 需要授权`；红=permanent/conflict/verification 终态，橙=needs-you/timeout，黄=自动重试中。每个失败徽标 `data-testid="bot-task-error-<taskId>"`，点击打开任务详情弹窗（错误 message、退出码、最后 200 行日志、`重试`/`编辑规格后重试`/`放弃` 按钮）。
- **错误信息规范**：`{code, message(中文，≤200 字), hint?(可操作建议), retryable}`；stderr 只截取末尾 4KB 作为 `detail` 并过审计脱敏/密钥屏蔽（`internal/store/redact.go` 思路）。
- **退避调度**：`retry_at` 存在 `ob_tasks`（或在内存 timer 里，重启后从 `updated_at + backoff` 重算）；到期由 reconcile 将 `failed` 且 `retryable && attempt < max_attempts` 的 Task 重开为 `ready` 并新建 Dispatch（`retry_of` 链）。退避与任务依赖解耦：只有该 Task 自身重试，下游保持 `pending`。
- **熔断**：同一 Run 连续 3 个 Task 终态失败 → 暂停派发新 Task，生成 `error_escalation(urgent)`，避免连锁烧钱；`maxDispatchesPerRun` 达到上限 → Run `failed(code=budget_exhausted)`。

### 3.9 通知（浏览器 + Webhook）

- **触发事件与默认优先级**：`needs.created`(high；urgent 级即时发)、`needs.expired`(normal)、`run.completed`(normal)、`run.partial_failed / run.failed`(high)、`task.failed_terminal / task.blocked`(normal)。同一 Run 的事件 5s 内合并成一条（`dedupe_key=run:<id>:<event>:<floor(now/5s)>`）；`quietHours` 内仅 `urgent` 投递。
- **outbox 投递**：`pumpOutboxLocked` 选出 `next_try_at<=now` 的 pending 项，事务外 goroutine 执行：
  - `browser` 通道：仅写 SSE `notify`（前端 `toast` + `new Notification("NEBULA Bots", {body})`，权限申请仿 `MonitorCenterPanel.tsx` 第 205/283 行）；在线客户端按 `dedupe_key` 去重。
  - `webhook` 通道：`POST` JSON `{event, priority, runId, taskId, title, summary, url:"/plugin-panel:orca-bots:orca-bots", ts}`，头 `X-Nebula-Event`、`X-Nebula-Signature: sha256=hex(HMAC-SHA256(secret, body))`、`X-Nebula-Delivery: <outboxId>`；5s 超时、2xx 成功；失败 3 次（1s/5s/30s）后 `failed` 并记 `last_error`。独立配置，不影响监控告警通道。
- **测试与静默**：`POST /notify/test` 发测试事件；侧栏铃铛入口（09）显示未读通知计数。

### 3.10 审计

通过 `deps.Audit`（即 `Server.audit` → `AppendAudit`，自动脱敏与截断）写入，**只在变更点**写，流式增量不写：

| type | message 示例 | meta |
| --- | --- | --- |
| `bots-run` / `bots-plan` | `创建运行: 构建 Web 控制台（4 个任务）` / `批准计划` | `{action:"run.create", runId, chatId, taskCount, approvalRequired}` / `{action:"plan.approve", runId, edits}` |
| `bots-dispatch` | `派发 worker 任务「实现 API」（第 1 次）` | `{action:"dispatch.start", runId, taskId, dispatchId, agent, attempt, worktree}` |
| `bots-approve` | `允许执行 rm -rf build（dispatch ctx_…）` | `{action:"needs.answer", needId, kind, decision, alwaysAllow, runId, taskId}` |
| `bots-retry` / `bots-cancel` / `bots-notify` | `重试任务「…」/ 取消运行 / 通知投递失败` | `{action, runId, taskId, dispatchId, reason}` / `{event, channelId, outboxId}` |

`message` 中的命令/标题按 60 字截断；`spec` 正文、worker 输出、回答文本不写入审计（回答文本若敏感，仅记 `sha256` 前 12 位）；`hostID/hostName` 在任务绑定远程主机时填对应主机。

### 3.11 API 草案（前缀 `/api/plugins/orca-bots/api`，JSON 错误 `{error}`，中文文案）

| 方法/路径 | 请求 | 响应 |
| --- | --- | --- |
| `GET /` | – | `{plugin, version, endpoints}` |
| `GET /events` | SSE，`Last-Event-ID` | `event: run.updated|task.updated|dispatch.log|needs.created|needs.resolved|notify|message`，`id=seq`；15s `: ping`；慢客户端(>256 积压)断线让 EventSource 重连回放 |
| `GET /runs?status=&limit=` | – | `{runs:[RunSummary]}` |
| `POST /runs` | `{chatId, message, objective?, planMode:"auto"|"single"|"template", plan?:PlanSpec, maxWorkers?}` | `201 {run, tasks?, needs?}`（需审批时含 `needs`） |
| `GET /runs/{id}` | – | `{run, tasks:[...], dispatches:[...], needs:[...], resultMd?}` |
| `POST /runs/{id}/plan/approve` / `reject` | `{edits?}` / `{reason}` | `{run}`；409 非 `awaiting_plan` |
| `POST /runs/{id}/cancel` | `{reason?}` | `202 {run}` |
| `GET /tasks/{id}` | – | `{task, dispatches, needs, logTail}` |
| `POST /tasks` / `PATCH /tasks/{id}` | 加任务（仅 Run 未开始时）/ 改 `title,spec,acceptance,timeoutMs`（仅 `pending/ready/blocked/failed`） | `201 {task}` |
| `POST /tasks/{id}/retry` | `{mode:"retry"|"edit", spec?, note?}` | `202 {task, dispatch}` |
| `POST /tasks/{id}/cancel` | `{reason?}` | `{task}` |
| `GET /dispatches/{id}/log?after=<offset>` | – | NDJSON 或 `{chunk, nextOffset, done}` |
| `POST /dispatches/{id}/stop` | `{force?}` | `{dispatch}` |
| `GET /needs?status=pending&chatId=` | – | `{needs:[NeedView], counts:{byBot, byRun}}` |
| `POST /needs/{id}/answer` | `{choice?, text?, remember?}` | `{need, applied, reason?}`；409 已处理/过期 |
| `POST /needs/{id}/deny` | `{reason}` | `{need}`（permission 专用，worker 继续） |
| `GET/PUT /notify/channels`、`POST /notify/test`、`GET /notify/outbox`、`GET/PUT /config` | 通道/测试/投递记录/引擎配置（见 §3.3） | – |

**Worker 协议（能力令牌，置于公开前缀）**：`POST /worker/heartbeat`（`{dispatchId}`）、`POST /worker/report`、`POST /worker/ask`（`{dispatchId, question, options?, waitMs?}` → 若 `waitMs` 内被回答返回 `{answer}`，否则 `202 {needId}` 并挂起）、`POST /worker/progress`（`{phase, note≤500}`）、`GET /worker/tasks/{taskId}/spec`（取任务说明与验收）。所有请求头 `X-OrcaBots-Worker-Token: wt_<32hex>`，由引擎在 `Start` 时生成（每个 Dispatch 独立，库中只存 SHA-256 与 `dispatch_id` 绑定），随进程结束吊销。

### 3.12 Worker 回调鉴权与 SSE 路径

```
浏览器  ── Cookie + X-Requested-With ──▶ authWrap(步骤4/5 通过) ──▶ handlePluginAPIProxy ──▶ native handler
EventSource ── Cookie（GET 免 CSRF）──▶ authWrap 通过 ──▶ /events
Worker  ── X-OrcaBots-Worker-Token ──▶ authWrap：路径命中 builtin 公开插件 API 前缀 → 放行
                                        ──▶ native handler /worker/* 自校验令牌哈希 + dispatch 绑定 + 限速
```

公开前缀仅允许 `/api/plugins/orca-bots/api/worker/`，且仅当请求带 `X-OrcaBots-Worker-Token` 头（否则仍 401）；该判断在 `authWrap` 内以 `builtin.PublicAPIAllowed(r)` 查询，避免把整个插件 API 暴露。公开前缀上的其他端点直接 404。

## 4. 集成点与需新增宿主能力（精确到文件+函数）

| # | 文件 / 函数 | 改动 | 说明 |
| --- | --- | --- | --- |
| 1 | `internal/orcabots/builtin.go`（新） | `init()` 调 `builtin.Register(Definition{ID:"orca-bots", Category:"ai", Permissions:["api:proxy","notifications","terminal:write"], Backend:&builtin.Backend{Mode:"native"}, Contributes.Panels:{{ID:"orca-bots",Title:"Bots",Icon:"Bot",Type:"native",Entry:"OrcaBotsPanel",Order:72,Description:"仿 Orca 的 Bots / 任务编排 / Needs-you 面板",Category:"extension"}}})` + `builtin.RegisterNative("orca-bots", NewHandler)` | 清单字段须过 `manifest.go` 校验（description ≤120 字、category 在白名单内）。`Order` 避开现有 60–70 |
| 2 | `internal/api/orcabots_builtin.go`（新） | `import _ "github.com/nebula-console/nebula/internal/orcabots"` | 仿 `internal/api/cronmgr_builtin.go` |
| 3 | `internal/plugins/builtin/builtin.go` `Deps` | **新增** `DB *store.Store`（或 `KV` 接口）、`Events func(kind string, payload any)`、`WorkerRuntime any`（实际类型由 orcabots 包断言为 `WorkerRuntime`）、`ShutdownHooks []func(context.Context)`；新增 `RunShutdownHooks(ctx)`、`RegisterPublicAPI(id, pathPrefix string)`、`IsPublicAPI(path string) bool` | 不引入循环依赖：`builtin` 不 import `store`/`orcabots`（`DB` 用 `any` 或抽小接口 `KVStore{GetKV,SetKV,DB() *sql.DB}`，推荐后者由 `api` 适配） |
| 4 | `internal/api/server.go` `initPlugins` | `builtin.SetDeps(builtin.Deps{ ..., DB: s.DB, Events: s.publishPluginEvent ... })`；在 `Shutdown()`（`internal/api/stub_misc.go`）中 `builtin.RunShutdownHooks(ctx)`（置于 `s.DB.Checkpoint()` 之前、`s.plugins.StopAll()` 之后） | 引擎可在关停时停止所有 worker（06 提供 `rt.StopAll`）并把运行中 Dispatch 记 `lost(host_restart)` |
| 5 | `internal/api/auth_middleware.go` `authWrap` | 在步骤 4 前插入：`if builtin.IsPublicAPI(p) { next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), authCtxKey{}, &authContext{}))); return }`；并在 `handlePluginAPIProxy` 对公开路径不要注入 `X-Nebula-User-Id` | 仅放行 `/worker/` 前缀；插件 handler 在 `workerAuth` 中间件里校验令牌，失败 401 |
| 6 | `internal/api/plugins.go` `handlePluginAPIProxy` | 无需改转发逻辑（native 分支已剥离前缀、`apiJSONWriter` 已实现 `Flush/Unwrap`）；仅在 native 分支放行 SSE 时确认 `http.Flusher` 可用 | 响应头 `X-Accel-Buffering: no` 由 handler 自设 |
| 7 | `internal/store/store.go` / `internal/store/batch.go` | 可选：为备份一致性在 `store.Open` 的 schema 列表追加 `ob_*` 建表语句，或由 `orcabots.Open` 首次 `Exec` 创建；审计复用现有 `AppendAudit` 无需改 | 所有表在 `nebula.db`，自动随备份/Checkpoint |
| 8 | `internal/orcabots/runtime.go`（新，接口）+ 06 的 adapter | `WorkerRuntime` 实现：本地 CLI/PTY 启动、环境变量注入 `NEBULA_BOTS_API`（`http://127.0.0.1:<port>/api/plugins/orca-bots/api`）、`NEBULA_BOTS_WORKER_TOKEN`、`NEBULA_BOTS_DISPATCH_ID`、`NEBULA_BOTS_TASK_ID`；拒答/回答写 stdin 或恢复会话；强行终止复用 `internal/plugins/proc_unix.go` 进程组 | 缺省 `LocalExecRuntime`（06 未就绪时）用 `exec.CommandContext` 直接起 `claude -p`（超时即杀进程组） |
| 9 | `components/plugins/nativePanels.tsx` | `NATIVEPANELS` 加 `OrcaBotsPanel: lazyNative("OrcaBotsPanel", () => import("@/components/panels/orcabots/OrcaBotsPanel")...)` | `ConsoleShell.tsx` 无需改：贡献自动进入导航与 Hub（`HubView.tsx` `pluginPanelToCard`） |
| 10 | `components/layout/TopBar.tsx` / `ConsoleShell.tsx` | 铃铛未读计数 / `notifyFromPanel` 复用 Toast；`plugin-panel:orca-bots:orca-bots` 可用 `NEBULA_EVENTS.navigate` 直达 | SSE 与浏览器通知在 03 的面板内实现；跨视图计数经 `lib/ui-prefs.ts` 或轻量 context |
| 11 | `internal/plugins/panelmeta/panelmeta_test.go` | `want` 表追加 `"orca-bots": {"extension", "…", 72, "Bot", …, "Bots"}` | 保持内置面板元数据测试覆盖 |
| 12 | `scripts/verify-orcabots.mjs`（新，10 负责） | 用假 worker（`/bin/sh` 脚本调 `/worker/report`）验证计划→并行→取消→重试→Needs-you→通知→审计 | 单测放 `internal/orcabots/*_test.go`（`httptest` + 假 `WorkerRuntime`） |

## 5. 风险与取舍

| 风险 | 缓解 / 取舍 |
| --- | --- |
| 进程崩溃/重启丢内存态（任务卡在 `dispatched`） | 所有迁移先落库；`recoverOnBoot` 把孤儿 Dispatch 标 `lost` 并按 `interrupted` 重试；Needs-you 保留 |
| worker 回调绕过宿主鉴权（伪造报告/批准） | 公开前缀仅 `/worker/`；每 Dispatch 独立高熵令牌、仅存哈希、绑 dispatch、进程终止即吊销；报告不能批准 Needs-you |
| 重复报告/重复回答/双击重试导致重复派发或状态回退 | 全 CAS（`WHERE status=?`）+ `UNIQUE(task_id, attempt)` + 部分唯一索引；`reportId` 幂等；409 返回当前状态 |
| 孤儿 worker 持续烧钱或权限/问题轰炸让用户疲劳 | 杀进程组；全局并发上限、`maxDispatchesPerRun`、`taskTimeoutMs`、连续失败熔断；`dedupe_key`/通知合并、quietHours、`alwaysAllow`（08 落地） |
| 自动重试放大外部错误（重试风暴） | 仅 `transient` 自动、指数退避+jitter、尊重 `Retry-After`、每 Run 连续失败熔断 |
| 引擎单 goroutine 瓶颈 / SSE 断线 | 锁内只做内存判断+短事务，`rt.Start`/通知/HTTP 在锁外；单用户足够；事件表按 `seq` 回放 + 5s 轮询兜底，积压 >1000 条推快照 |
| worker 输出含 ANSI/注入/敏感信息 | 日志按纯文本存储限 256KB；审计走 `RedactAuditMeta`；React 转义；不从输出解析控制指令 |
| 与 Orca CLI 外部委托并存时语义差异 | 外部 `ctx_*` 存为 `handle`，`worker_done` 映射到 `report`；外部 Run 只读跟踪不重复调度（见 06） |
| Agent Planner 切分质量不稳定 | 可配置回退模板；计划强制审批；任务数上限与验收标准字段约束 |

## 6. 验收检查点

1. **分解与审批**：`POST /runs {message:"@parallel 3 检查 A/B/C"}` → 生成 3 个无依赖 Task，Run=`awaiting_plan`，`ob_needs` 出现 1 条 `plan_approval`；批准后 3 个 Dispatch 并发启动；`requirePlanApproval=false` 时直接 `running`。
2. **依赖与并行**：计划 `T1 → T2(parallel T3) → T4`，观察最大同时 running 数不超过 `max_workers`；T2 失败时 T4 按 `on_dep_fail` 分别进入 `failed(dependency_failed)` / `blocked` / `skipped`，三种模式单测覆盖。
3. **结果回收**：假 worker 调 `/worker/report`（含 `filesModified/checks`）→ Task `completed`、下游 `ready`、Run 终态 `completed` 且 `resultMd` 写入 `ob_messages`；重复同 `reportId` 返回 200 且不重复记事件。
4. **Needs-you**：worker 调 `/worker/ask` → `ob_needs` pending、`GET /needs` 计数 +1、SSE 推 `needs.created`；`POST /needs/{id}/answer` 后 worker 收到答复并继续；二次回答 409；`deny` 后 worker 继续且 Task 不失败；过期策略单测（escalate/abort）。
5. **鉴权**：无 Cookie 访问 `/api/plugins/orca-bots/api/runs` → 401；带合法 `X-OrcaBots-Worker-Token` 访问 `/worker/report` → 200；无令牌访问 `/worker/report` → 401；令牌用于其他 Dispatch → 403；用该令牌访问 `/runs` → 401/404。
6. **取消与重启**：取消运行中任务 → 进程组被杀（`ps` 无残留）、Dispatch `cancelled`；杀服务重启后原 `running` Dispatch 变 `lost(host_restart)` 且按 `transient` 自动重试、`ob_needs` 与 outbox 保留。
7. **重试与错误展示**：模拟 `rate_limited`（带 `Retry-After`）按退避自动重试 3 次后进入 `error_escalation`；模拟 `delete_failed` 不自动重试，任务行显示红色 `删除失败` 徽标（`data-testid="bot-task-error-<id>"`），详情含中文 message 与最近日志。
8. **通知**：webhook 通道收到 `needs.created(urgent)`/`run.completed`，`X-Nebula-Signature` 可用 secret 验证；5s 内同 Run 多条事件合并为 1 条；连续失败 3 次后 outbox `failed` 并记审计 `bots-notify`。
9. **审计**：创建运行、派发、审批、重试、取消、通知失败均在 `/api/audit` 可见，`meta` 仅含 ID/短摘要，spec 正文与密钥不出现在审计；`go test ./internal/orcabots/...` 与 `node scripts/verify-orcabots.mjs` 通过且 `verify-all` 不回归（新增模块需纳入 10 的脚本清单）。
