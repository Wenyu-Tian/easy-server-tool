# 06 Bot 运行时与 Agent 集成（驱动 claude/codex CLI、流式协议、工作目录、权限、取消、多 worker、凭据、Orca CLI 调度可行性）

> 视角 06 / 10。只写设计，不改代码。对应内置 native 插件 `orca-bots` 的**执行底座**：把一个 `WorkerSpec` 真正变成本机 `claude` / `codex` 等代理进程，解析其流式输出为统一事件，落地工作目录、权限审批、超时/取消、并发与用量，并把结果交回 07 的 `WorkerRuntime` 接口。任务分解/Needs-you 队列/状态机见 07，表结构定稿见 05，权限与 prompt injection 策略见 08。本机观察版本：`claude 2.1.352`、`codex-cli 0.179.0`、`orca 1.4.315`。

## 1. 目标与范围

**目标**
- 统一 `AgentAdapter`：同一份 `WorkerSpec` 可映射为 `claude -p`、`codex exec`、任意 shell 命令（测试/脚本 worker）与可选的外部 Orca worker；输出统一成 `agentrt.Event` 流（文本增量、工具调用、权限询问、用量、终态），供 07 引擎、SSE 与 UI 消费。
- 非交互批处理为默认（一次 dispatch 一个短命进程），会话可续（`--resume` / `codex exec resume`）；支持**交互 PTY 模式**作为可选（复用现有终端/ tmux 能力），但 v1 不做自研 PTY 内核。
- 可靠：进程组隔离、超时/取消/空闲超时/孤儿回收、输出限长、并发上限、每工作区独占写锁；一切子进程由宿主 Go 进程直接 `exec`，不拼接 shell 字符串。
- 凭据最小化：默认复用 CLI 自身登录态；可选每 bot/每 agent 的 API Key 用宿主 `internal/crypto` AES-256-GCM 落盘，永不回显明文、不进审计/日志/argv。

**范围外**：任务图与调度策略（07）、消息/工作区表与保留（05）、审批白名单语义与注入防护（08）、侧栏像素（02）、SSE 总线实现（07 §3.12）。**v1 假定 agent 运行在宿主 `nebula` 进程所在机器**（本地工作目录）；远程主机执行列为 v1.1（见 §3.10）。

## 2. 现状分析

### 2.1 宿主已有的可复用基元（真实路径/符号）
| 能力 | 位置 | 复用法 |
| --- | --- | --- |
| 内置插件注册与 `Deps` | `internal/plugins/builtin/builtin.go`：`Register`、`RegisterNative(id, func(Deps) http.Handler)`、`Deps{HostCreds, Audit, DataDir, Version}` | 新增 `internal/agentrt` + `internal/orcabots`；`Deps` 需扩展（§4） |
| 注入点 | `internal/api/server.go` `initPlugins`（L85）、`Shutdown()`（`internal/api/stub_misc.go` L14：`wsHub.closeAll → fwd.stopAll → plugins.StopAll → … → DB.Checkpoint`） | 注入运行时、关停时杀全部 agent 进程组 |
| native 代理 | `internal/api/plugins.go` `handlePluginAPIProxy`（L512）：native 分支剥前缀直接 `h.ServeHTTP`；`apiJSONWriter.Flush/Unwrap`（`internal/api/security.go`） | NDJSON 流式回传已可用（安装日志 `internal/api/install.go` `ndjsonWriter` 即走此路）；SSE 亦可 |
| 鉴权 | `internal/api/auth_middleware.go` `authWrap`（L111）、`csrfOK`（L82）、`bearerToken`（L24）；`/ws/*` 支持 Cookie/`?token=` | agent 子进程无 Cookie → 回调需能力令牌 + 公开前缀（07 §3.12 已设计 `builtin.IsPublicAPI`） |
| 进程组终止 | `internal/plugins/proc_unix.go` `configureProcessGroup/killProcessTree`（`Setpgid` + `Kill(-pid)`）；`proc_windows.go` 仅 `Process.Kill` | 抽为 `agentrt` 的 spawn/kill；Windows 用 `taskkill /T /F` 补强 |
| 流式行切分 | `internal/installer/exec.go` `lineSplitter`（`maxPartialSize=256KB`、`maxLineChars=4000`）、`ExecStreaming`（L119，SIGTERM→1.5s SIGKILL→3.5s 强收） | 复用其超时常量与行切分参数；SSH 版远程执行先例 |
| 后台引擎模式 | `internal/monitor/engine.go` `ensureStarted()`；`internal/apphost/meta.go` `NewMetaStore`（原子写、0600） | 进程表 `ProcessTable`、凭据文件 `orca-bots-creds.json` |
| 加密/脱敏 | `internal/crypto` `EncryptSecret/DecryptSecret`（`enc:v1:`）；`internal/store/redact.go` `RedactAuditText/RedactAuditMeta`（含 `apikey/api_key/token`） | 存 API Key、审计/日志脱敏 |
| 工具探测与 PATH | `internal/installer/catalog.go` 已有 `claude-code`（bin `claude`）/`codex`（bin `codex`）；`internal/installer/platform.go` `CheckToolsForHost`；`internal/apphost/unit.go` `BuildServicePath`（nvm bin 并入 PATH） | 复用已知 bin 名与 PATH 组装思路；但那是**远程 SSH** 探测，本机需 `exec.LookPath` + 已知目录 |
| 前端流式消费 | `components/panels/software/install-stream.ts` `runInstallStream`（fetch + ReadableStream + NDJSON） | 新 `lib/panels/orcabots/agent-stream.ts` 同构 |
| 插件面板/偏好 | `components/plugins/nativePanels.tsx`、`lib/ui-prefs.ts` `useUiPref`、`components/hub/HubView.tsx` `PLUGIN_PANEL_DEFAULTS` | 设置抽屉、Hub 卡片 |

### 2.2 本机 CLI 实测（`--help` 与二进制路径）
- **claude**：`/home/ubuntu/.local/bin/claude -> ~/.local/share/claude/versions/2.1.352`（独立原生二进制，非 node）。关键旗标：`-p/--print`；`--output-format text|json|stream-json`、`--input-format stream-json`、`--include-partial-messages`、`--verbose`；`--permission-mode acceptEdits|auto|bypassPermissions|manual|dontAsk|plan`、`--permission-prompts host|none`、`--permission-prompt-tool`（二进制中存在 `control_request`/`can_use_tool` 字符串，说明 stream-json 控制协议可承载审批，但属版本敏感协议）；`--resume <id>`、`--session-id <uuid>`、`--no-session-persistence`；`--max-budget-usd`、`--json-schema`、`--model/--effort`；`--append-system-prompt`、`--add-dir`、`--settings <json>`、`--mcp-config`、`--strict-mcp-config`、`--allowedTools/--disallowedTools`、`--bare`、`--restricted`；`--bg`（后台会话，另有 `agents/logs/stop/rm` 子命令）。
- **codex**：`~/.nvm/versions/node/v24.24.0/bin/codex -> ../lib/node_modules/@openai/codex/bin/codex.js`（node 脚本，PATH 依赖 nvm）。关键旗标：`codex exec [PROMPT|-]`（stdin 读 prompt）；`--json`（JSONL）；`-o/--output-last-message <file>`；`-C/--cd <dir>`、`--add-dir`、`--skip-git-repo-check`、`--ephemeral`、`--worktree`；`-s/--sandbox read-only|workspace-write|danger-full-access`；`-a/--ask-for-approval on-request|never`、`--approve-for-me`、`--dangerously-bypass-approvals-and-sandbox`；`-m/--model`、`--output-schema`；`codex exec resume <SESSION_ID> [PROMPT]`、`--last`。
- **orca**：`~/.config/orca/cli/bin/orca`（wrapper 调 `/opt/orca-server/orcad/out/cli/index.js`，`ORCA_USER_DATA_PATH=~/.config/orca`）。只读可用：`orca status --json`、`orca bot list --json`（`{bots:[{id,name,agent,paused,specialty,chats:{count,home}}]}`）、`orca bot chats --bot X --json`（chat：`id,title,lastActivityAt,lastAsked,lastSaid,home,closed`）、`orca orchestration run-list/task-list/worker-list/worker-show/worker-read/worker-stop/worker-release`、`orca terminal list --json`。`worker-start --spec-file <path|-> --agent claude|codex --model --effort --worktree --timeout-ms --json` 返回 dispatch（`ctx_*`），`--dry-run` **不存在**。
- **Orca 本地数据**：`~/.orca/bots/<dir>/bot.json`（`{id,name,agent,avatar,members}`）、`SOUL.md`、`MEMORY.md`、`memory/`、`skills/`、`.claude/`、`.agents/`；服务侧库在 `~/.config/orca/{orchestration.db,bot-items.sqlite,bot-work.sqlite,agent-session-*.db}`（只读参考，不直接读写）。本机 `~/.claude/settings.json` 通过 `ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN` 配第三方网关（**不得**复制、展示或写入文档/审计）。

### 2.3 缺口
1. 仓库无任何 agent 运行时：`claude`/`codex` 仅出现在 `internal/installer/catalog.go` 的安装目录；无 PTY 本地库（`go.mod` 无 `creack/pty`）。
2. 现有终端是 **SSH + WebSocket 绑定** 的：`handleTerminalWS`（`internal/api/ws_terminal.go` L343）要求 `hostId` 与浏览器 WS，`activeTerm` 直连 `sshpkg.PtyShell`，无法直接给本地 agent 当 PTY 宿主。
3. 宿主 `PATH` 在桌面/systemd 启动时通常不含 `~/.local/bin` 与 nvm bin，`exec.LookPath("claude")` 可能失败。
4. `builtin.Deps` 无数据库、无关停钩子、无本机凭据存储接口。

## 3. 详细设计

### 3.1 架构与包边界

```
 07 Engine.reconcile()
        │ WorkerSpec{Agent,Model,Effort,PermissionMode,Workspace,Spec,TimeoutMs,BudgetUSD,TokenRef,OnEvent}
        ▼
 ┌──────────────────────────── internal/agentrt ─────────────────────────────┐
 │ Runtime ── adapters[auth|agent] ── Spawner ── ProcessTable ── EventParser  │
 │   │            claude / codex / shell / orca(external)                    │
 │   ├─ CredStore (crypto AES-GCM, <DataDir>/orca-bots-creds.json 0600)       │
 │   ├─ Semaphore(globalMax) + WorktreeLocks(map[dir]→dispatchID)             │
 │   └─ ActivityHub (lastEventAt, lastOutputTail, usage 聚合)                 │
 └───────────────────────────────────────────────────────────────────────────┘
        │ exec.Command (no shell, Setpgid), stdin pipe (prompt/control), stdout/stderr pipe
        ▼
   claude -p --output-format stream-json …   |   codex exec --json …   |   sh -c 测试脚本
```

- 包 `internal/agentrt` 只依赖标准库 + `internal/crypto` + `internal/obs`，不 import `api`/`plugins`/`orcabots`，因此可被单测直接使用。`internal/orcabots` 通过接口适配为 07 的 `WorkerRuntime`。
- 所有状态（pid、pgid、dispatchId、chatId、workspace、adapter、startedAt、agentSessionId、usage）在 `ProcessTable` 内存表；需要重启恢复的字段由 07 落 `ob_dispatches`（05/07），本包只负责启动时**孤儿清理**。

### 3.2 AgentAdapter 接口与命令构造

```go
type PermissionMode string // "plan" | "safe" | "auto-edits" | "yolo"
type Spec struct {
    DispatchID, RunID, TaskID, ChatID string
    Agent, Model, Effort string
    Permission PermissionMode
    Cwd string                 // 已有本地目录（绝对路径）
    Prompt string              // 完整任务说明，经 stdin 传入
    SystemAppend string        // 可选，经 --append-system-prompt / 配置
    ResumeSessionID string     // 非空则续接
    TimeoutMs, IdleTimeoutMs int
    BudgetUSD float64          // 0=不限
    TokenRef string            // 凭据 ID（可选）
    Env map[string]string      // 仅白名单键（NEBULA_BOTS_API/TOKEN/DISPATCH_ID/TASK_ID）
    OnEvent func(Event)
}
type Event struct {
    Kind string // "init"|"text"|"thinking"|"tool_use"|"tool_result"|"permission"|"usage"|"result"|"error"|"raw"
    Text string; Tool string; ToolInput, ToolOutput json.RawMessage
    SessionID string; Usage *Usage; CostUSD float64
    IsError bool; Subtype string; Raw json.RawMessage
}
type Adapter interface {
    ID() string
    Detect() (AgentInfo, error)                 // bin 路径、版本、登录态线索、能力位
    BuildArgs(Spec) (argv []string, stdin []byte, env []string, err error)
    ParseLine(line []byte) ([]Event, error)     // 未知事件 → Kind:"raw" 透传
    ResumeArgs(sessionID string) []string
}
```

**命令草案（argv 直传，不经 shell；prompt 走 stdin 防 `ps` 泄露与 argv 长度限制）**

| 场景 | claude 2.1.352 | codex 0.179.0 |
| --- | --- | --- |
| 首轮 | `claude -p --output-format stream-json --verbose --include-partial-messages --input-format text --model M --effort E --session-id <uuid> --permission-mode <m> --permission-prompts <host|none> [--max-budget-usd B] [--add-dir D] [--strict-mcp-config]`；prompt 写 stdin 后 close | `codex exec --json -o <tmp lastmsg> -C <cwd> -m M -s <read-only|workspace-write> -a never [--skip-git-repo-check] [--ephemeral] --color never -`；prompt 写 stdin |
| 续轮 | `--resume <session-id>` + 新 prompt 到 stdin（不再带 `--session-id`） | `codex exec resume <thread_id> --json -o <tmp> -s … -a never -` |
| 输出 | stdout NDJSON（`system/init`、`stream_event`/`assistant`、`user`(tool_result)、`result`） | stdout JSONL（`thread.started`、item/turn 事件、`turn.completed` 含 usage；以 0.179.0 生成 fixture 后固化，未知 `type` 透传 `raw`） |
| 模型/推理 | `--model`、`--effort low..max` | `-m`、`-c model_reasoning_effort=…`（或 `--config` 等价项，fixture 验证） |
| 会话持久化 | 默认写 `~/.claude/projects/...`；测试/一次性可用 `--no-session-persistence`（届时不可 resume） | 默认写 `~/.codex/sessions`；一次性用 `--ephemeral` |

- 两个 CLI 的 JSON schema 均**非稳定契约**：`ParseLine` 按"字段存在即取、未知透传"，新增 `internal/agentrt/testdata/{claude,codex}/*.jsonl` 夹具；`Detect()` 记录版本号，启动日志提示"适配器针对 2.1.x / 0.179.x 校准"。
- 跨平台：npm 安装的 `codex` 在 Windows 是 `.cmd` shim → `wrapWindows(argv)` 用 `cmd.exe /c` 调解析后的 `.cmd` 全路径；`claude` 原生二进制直接执行。Windows 无 `Setpgid`，终止用 `taskkill /PID <pid> /T /F`。

### 3.3 环境变量、工作目录与提示词注入点

- `Env` 构造：从宿主环境**白名单**继承 `HOME, USER, PATH, LANG, LC_*, TMPDIR, TERM, SHELL, XDG_*` 以及适配器需要的 `ANTHROPIC_*`/`OPENAI_*`/`CODEX_HOME`；**显式删除**嵌套/父会话标记 `CLAUDECODE`, `CLAUDE_CODE_*`, `CLAUDE_PID`, `AI_AGENT`, `NODE_OPTIONS`, `ELECTRON_*`，避免子 agent 误认父会话或继承调试套接字（本机当前进程环境中就存在大量 `CLAUDE_CODE_*`）。
- `PATH` 组装复用 `apphost.BuildServicePath` 思路：`~/.local/bin`、`~/.nvm/versions/node/*/bin`、`/usr/local/bin`、`/usr/bin`、`/bin` 合并去重；`Detect()` 结果缓存在 setting 中允许用户手填绝对路径覆盖。
- `Cwd`：必须是已存在目录（`os.Stat` + `IsDir`），在 `WorkspaceLocks` 下；非 git 仓库时 codex 自动加 `--skip-git-repo-check`，claude 无此限制。
- 提示词：`07` 生成 `Prompt = 任务说明 + 验收标准 + 工作目录约定 + 回报协议（NEBULA_BOTS_* 环境变量说明、何时调 /worker/ask、结束前 /worker/report）`；`SystemAppend` 用于固定运行规约（语言、只读/可写、禁止操作），放 `--append-system-prompt`（claude）。Prompt 不写入 audit，只存 `ob_dispatches.spec`（05）。

### 3.4 权限模型与 Needs-you 桥接

| 插件内 `PermissionMode` | claude 映射 | codex 映射 | 用途 |
| --- | --- | --- | --- |
| `plan` | `--permission-mode plan --permission-prompts none` | `-s read-only -a never` | Planner、只读巡检 |
| `safe`（默认） | `--permission-mode manual --permission-prompts none` + `--allowedTools` 白名单 | `-s workspace-write -a never` | 默认 worker：写工作区，危险命令自动拒绝 |
| `auto-edits` | `--permission-mode acceptEdits --permission-prompts none` | `-s workspace-write -a never --approve-for-me` | 受信任工作区 |
| `yolo`（需工作区级显式开启+二次确认） | `--permission-mode bypassPermissions`（**不**传 `--dangerously-skip-permissions`，二者择一；优先 `--permission-mode`） | `-s danger-full-access -a never` 或 `--dangerously-bypass-approvals-and-sandbox` | 仅沙箱外无网环境，08 需默认关闭 |

- **v1 策略：`--permission-prompts none` / `-a never`**。需要审批的操作被 CLI 自动拒绝，agent 从工具结果里看到拒绝原因，可改走 `/worker/ask`（07 §3.11）向人提问；这避免依赖未文档化的 stream-json 控制协议，跨版本最稳。07 的 `Needs-you(kind=permission)` 因此主要来源是 **worker 主动 `ask`** 与 **规则嗅探**（可选：从 `tool_use` 事件识别 `Bash` 危险命令先发 `permission` need，但此时进程实际不会阻塞等待，只做提醒，不宣称"批准后继续"）。
- **v1.1 可选 `stream-json` 审批桥**：claude 的 `--input-format stream-json` 可接收控制消息（二进制含 `control_request`/`can_use_tool`；`--permission-prompt-tool` 指向 MCP 工具），adapter 可把 `can_use_tool` 转 `Event{Kind:"permission"}` 并等待 `POST /needs/{id}/answer` 后写回 stdin。因协议版本敏感，用特性开关 `claude.streamControl=true` + fixture 测试，失败回退 v1。
- codex 没有等价的 stdin 审批协议；保持 `-a never`，`--approve-for-me` 作为 auto-edits 的可选增强（需 0.179 实测）。
- 08 负责的 `alwaysAllow` 规则在 adapter 层落为 `--allowedTools` 追加项（claude）或工作区信任标记，本层只接收"已编译好的模式+白名单"。

### 3.5 进程生命周期：超时、取消、空闲、心跳、孤儿

```
Start ──▶ running ──(stdout event)──▶ ActivityHub.Touch(dispatch) ──▶ 07 /worker/heartbeat 等价
   │          ├─ ctx cancel / Stop(force=false) ─▶ SIGTERM(-pgid) ─1.5s─▶ SIGKILL(-pgid) ─3.5s─▶ reaped
   │          ├─ TimeoutMs 到 ─────────────────▶ 同上，Result{TimedOut:true, Code:124}
   │          ├─ IdleTimeoutMs 无事件 ──────────▶ 同上，Result{IdleTimedOut:true}
   │          └─ 进程自然退出 ─▶ result 事件? 退出码 0 且 result.IsError=false ⇒ succeeded；否则 failed
   └─ Start 失败（ENOENT/EACCES）⇒ 立即 failed, code=agent_not_installed
```

- 每次 `Start` 生成 `uuid` 作为 claude `--session-id`；codex 从 `thread.started` 事件取 `thread_id`；写入 `ProcessTable` 并经 `Event{Kind:"init"}` 交 07 存 `agent_session_id` 供续轮。
- `Spawner.Wait` 必须在进程退出后**读完 stdout 到最后一行**再 finalize（对齐 `installer.ExecStreaming` 的 `Flush()` 与 `activeTerm.shutdown` 的 pump 排空）。
- 取消语义对齐 `batch.go`：未开始即 `cancelled`；运行中 SIGTERM 后若 1.5s 内进程自行退出则不 SIGKILL；退出码被信号杀的记 `ExitCode=-1, Signal="SIGTERM"`，`cancelled=true`。
- **孤儿回收**：`ProcessTable` 持久化快照 `<DataDir>/orca-bots-procs.json`（pid、pgid、startedAt、dispatchId，原子写 0600）。启动时读取：对仍存活且 `pgid` 命令行含 `claude`/`codex` 且属于本宿主的进程发 SIGTERM→SIGKILL；其余交 07 把 dispatch 标 `lost(host_restart)`。桌面端多实例：进程快照带 `hostBootID`（`/proc/sys/kernel/random/boot_id`）防 pid 复用误杀。
- 输出限长：单行 4000 字符、单 dispatch 环形日志 256KB（07 落库），超限追加 `…[输出过长已截断]`；stderr 单独收集 4KB 尾用于错误摘要。
- 用量：解析 `result`/`turn.completed` 的 usage（input/output/cache tokens、cost_usd），累计到 dispatch 与 chat；`BudgetUSD>0` 时 claude 传 `--max-budget-usd`；codex 无预算旗标 → 到达预算阈值时由运行时 `Stop` 并记 `error.code=budget_exceeded`。

### 3.6 多 worker 并行与工作区

```
Runtime.Semaphore(globalMax=8)
   └─ dispatch A (chat1, ws:repo/w1) ─┐
   └─ dispatch B (chat1, ws:repo/w2) ─┼─ 并行：不同工作目录（git worktree）
   └─ dispatch C (chat2, ws:repo/w1) ─┘  ✗ 被 WorktreeLocks[repo/w1] 阻塞 → 排队/标 conflict
```
- 每 dispatch 一个 OS 进程；`globalMax` 默认 8（`NEBULA_BOTS_MAX_AGENTS` 可调 1–16），每 Run 并发由 07 的 `max_workers` 控制；两层取小。
- **并行写同一仓库**需要独立 worktree：提供 `agentrt/worktree.go`：`git -C <repo> worktree add -b bots/<run>/<task> <repo>/.nebula-bots/worktrees/<task> <base>`（分支名白名单 `^[A-Za-z0-9._/-]{1,80}$`、禁 `..`/前导 `-`），返回路径作为 `Spec.Cwd`；收尾由 07 决定合并/保留/`git worktree remove`。非 git 工作区只允许单写者（读任务可共享）。
- 现有 Orca 工作区（如 `~/orca/workspaces/terminal-console/w3-stability`）可直接登记为只读/写工作目录；若走 Orca 托管则用 `--worktree current|name:<x>` 让 Orca 分配。
- 顺序：Semaphore 获取与 WorktreeLock 获取放在同一把锁下按 FIFO 等待，避免饥饿；`Start` 失败立刻释放两个槽。

### 3.7 凭据与 API Key 管理

```
优先级： per-bot key > per-agent key > CLI 登录态（~/.claude/settings.json / ~/.codex/auth.json / orca account）
```
- **默认不存 Key**：`Detect()` 只检查二进制与配置文件是否存在（`~/.claude` 有凭据文件、`~/.codex/auth.json` 或 `OPENAI_API_KEY` 环境、`~/.config/orca` 可达），返回 `authState: "cli-login" | "env" | "missing"`，`GET /runtime/agents` 只给线索布尔值。
- **可选 Key**：`POST /runtime/credentials {provider:"anthropic"|"openai", scope:"agent"|"bot", targetId, apiKey, baseURL?}` → 校验前缀/长度（≤512、无控制字符）→ `crypto.EncryptSecret` 后写 `<DataDir>/orca-bots-creds.json`（`meta.go` 同款原子写 0600）。**sandbox = `baseURL` 仅允许 `https://`（本地 `http://127.0.0.1` 例外）**，防把 Key 发往任意地址。返回 `{id, provider, scope, hint:"sk-…abcd", hasKey:true}`。
- 注入：仅当 `Spec.TokenRef` 命中时，把解密值放入子进程 env（`ANTHROPIC_API_KEY` / `OPENAI_API_KEY`；第三方网关用 `ANTHROPIC_AUTH_TOKEN`+`ANTHROPIC_BASE_URL`），**不写 argv、不写临时文件、不写日志**；同时传 `--settings` 不含 Key。环境变量只在 spawn 时存在，进程退出后即丢弃。
- 日志/审计脱敏：所有 `Event.Text` 入库前与 audit 前过 `store.RedactAuditText` + 本包正则（`sk-[A-Za-z0-9_-]{8,}`、`(ANTHROPIC|OPENAI)_[A-Z_]*=`、`Bearer …`）→ `[REDACTED]`；UI 只显示 `hint`；删除凭据后旧进程不受影响（下次 spawn 生效）。

### 3.8 探测与 doctor

`GET /runtime/agents` 返回每个 adapter：`{id, name, bin, path, version, installed, authState, supports:{resume, budget, structuredOutput, streamControl}, permissionModes}`。探测仅执行无副作用的 `<bin> --version`（5s 超时，PGID 隔离）与文件 stat；**不调用登录/交互命令**。`POST /runtime/doctor {agent, cwd, permission}` 用 `BuildArgs` 生成 dry-run 摘要（不回显 env 值）并检查 cwd 可写、PATH 是否命中、对应 CLI 版本是否在校准范围。

### 3.9 Orca CLI 作为外部调度器（可行性）

| 方案 | 机制 | 优点 | 风险/成本 | 结论 |
| --- | --- | --- | --- | --- |
| A. 本地直驱（v1 默认） | `agentrt` 直接 `exec` claude/codex | 无外部依赖、事件最细、可控超时/取消/预算 | 需自己维护解析器；无 Orca 的 worktree/账号管理 | **采用** |
| B. Orca 托管 worker（v1.1 可选 adapter `orca`） | `orca orchestration worker-start --spec-file - --agent claude --worktree current --json` 得 `ctx_*`；`worker-show/worker-read` 轮询输出，`worker-stop` 取消，`worker-done`/mail 收结果；`orca bot list/chats --json` 只读镜像左栏 bots | 复用 Orca 的账号、worktree、权限 UI 与多机能力 | 需 Orca 服务在线（`orca status --json` `result.runtime.reachable`）；输出有界需轮询；CLI 版本耦合；异步语义与 07 状态机要映射；会向 Orca 发消息产生外部副作用 | 可选后端，特性开关 `external.orca.enabled=false` 默认关；只读镜像可单独先上 |
| C. 复用现有 NEBULA 终端 WS 跑交互 CLI | 扩展 `/ws/terminal` 支持 `local` 伪主机或 `agent://` | 直接拿到 xterm 体验 | `activeTerm` 强绑 `hostId/sshpkg`；PTY 输出带 ANSI，需终端模拟器解析状态；无结构化用量；多 worker 需多 WS | 不做调度后端；仅提供"在终端中打开"入口（§3.10） |

- 方案 B 的只读部分（v1 可做）：`GET /orca/bots` 调 `orca bot list --json` + 每 bot `chats --json`，5s 缓存，失败静默返回 `{available:false}`；**不调用** `orca bot create/set/send/orchestration send` 等写命令（写操作需 08 与 owner 二次确认）。`orca` wrapper 通过 `ORCA_USER_DATA_PATH` 显式指定，避免继承未知环境。
- 外部 adapter 的映射：dispatch handle=`ctx_*`；`worker-show.status` → 07 状态；`worker-read --source auto` 增量取输出 → `Event{Kind:"text"}`；`worker-stop` → `Stop`；`worker-read` 超时沿用 `--timeout-ms`；`orca` 子进程本身也放 `ProcessTable` 并用 PGID 管理（cancel 时先 `worker-stop` 再杀本地 CLI 进程）。

### 3.10 远程主机执行（v1.1 备选，不阻塞 v1）
- 已有 `internal/installer/exec.go` `ExecStreaming` 与 `internal/api/tmux.go`（`POST /api/tmux/sessions {hostId,name,command}` 远端 detached tmux）说明远程跑长任务是可行的。
- 设计预留：`Spec.HostID != ""` 时由 `RemoteAdapter` 经 SSH 在远端 tmux 会话中执行 `claude -p … | tee <log>`，用 `ExecStreaming` 轮询日志；但流式 JSON 解析、取消（tmux kill-session）、凭据下发（远端 `~/.claude` 登录态）均复杂，**v1 明确不支持**，UI 置灰并提示"暂仅支持控制台所在主机"。

### 3.11 API 草案（运行时专属，前缀 `/api/plugins/orca-bots/api`；其余资源 API 见 07）

| 方法 | 路径 | 请求 → 响应 |
| --- | --- | --- |
| GET | `/runtime/agents` | `{agents: AgentInfo[]}`（不触发安装） |
| POST | `/runtime/doctor` | `{agent, cwd, permissionMode}` → `{ok, argvPreview[], checks[{name,ok,message}], warnings[]}` |
| GET/POST/DELETE | `/runtime/credentials` `/runtime/credentials/{id}` | 列表只含 `hint`；POST 见 §3.7；删除后审计 `bots-credential`（不记 Key） |
| POST | `/runtime/test-run` | `{agent, prompt:"只回复 OK", cwd, timeoutMs≤30000}` → 同步等待并返回 `{events[], usage, durationMs, exitCode}`；仅 08 允许的本地自检入口，默认需 `confirm:true` |
| GET | `/runtime/processes` | 调试用：`{processes:[{dispatchId,pid,pgid,agent,startedAt,lastEventAt}]}` |

worker 与引擎之间的回调（`/worker/heartbeat|report|ask|progress`）由 07 定义；`agentrt` 在每个 stdout 事件/退出时调用 07 注入的 `OnEvent`/`OnExit` 钩子，不自行回调 HTTP。

## 4. 集成点与需新增的宿主能力

| # | 文件 / 函数 | 改动 | 说明 |
| --- | --- | --- | --- |
| 1 | `internal/agentrt/`（新包） | `adapter.go`、`claude.go`、`codex.go`、`shell.go`、`spawn.go`、`proc_unix.go`、`proc_windows.go`、`creds.go`、`worktree.go`、`runtime.go` | 不依赖 api/plugins；`shell` adapter 用于 `scripts/verify-orcabots-runtime.mjs` 假 agent |
| 2 | `internal/plugins/builtin/builtin.go` `Deps`（L107） | 新增 `DB KVIface`（或 `GetKV/SetKV` 函数）、`Events func(kind string, payload any)`、`ShutdownHooks []func(context.Context)`、`RunShutdownHooks(ctx)`、`IsPublicAPI(path string) bool`（与 07 §4 对齐） | 运行时注册关停钩子：杀全部进程组 + 清 `orca-bots-procs.json`；不把 `*store.Store` 直接放进 builtin 以免循环依赖 |
| 3 | `internal/api/server.go` `initPlugins`（L85） | `builtin.SetDeps(builtin.Deps{… , DB: s.DB, Events: s.publishPluginEvent})` | 复用现有 `s.audit`、`cfg.DataDir` |
| 4 | `internal/api/stub_misc.go` `Shutdown()`（L14） | 在 `s.plugins.StopAll()` 之后、`DB.Checkpoint()` 之前调用 `builtin.RunShutdownHooks(ctx)`（带 5s 超时） | 确保 agent 子进程在 DB 关闭前终止并落 `lost(host_restart)` |
| 5 | `internal/api/auth_middleware.go` `authWrap`（L111） | 放行 `builtin.IsPublicAPI(p)`（仅 `/worker/*`），其余仍需 Cookie/Bearer | 与 07 同一改动，06 不另开通道 |
| 6 | `internal/api/plugins.go` `handlePluginAPIProxy`（L512） | native 分支透传通过 `apiJSONWriter.Flush` 已验证；对 `/runtime/*` 无额外改动；避免对 SSE/NDJSON 应用 30s 响应头超时（仅 sidecar 有） | — |
| 7 | `internal/config/config.go` `Config` | 可选新增 `BotsMaxAgents int`（env `NEBULA_BOTS_MAX_AGENTS`，默认 8）、`BotsRunRoot string`（默认 `<DataDir>/agents`） | 也可放在插件 kv 设置里；放 cfg 便于运维 |
| 8 | `internal/store/store.go` / `internal/store/redact.go` | `SensitiveMetaKeyParts` 已含 `apikey/api_key/token`；追加 `auth_token`（已含 token 子串，覆盖）；新增 `RedactAgentText(s)` 或在 agentrt 内实现同等规则 | 防止 stdout 中 Key 进日志/SSE |
| 9 | `internal/api/security.go` | 无改；`hostCSP` 允许 `connect-src 'self'`，NDJSON 同源 fetch 可用 | — |
| 10 | 前端 `components/plugins/nativePanels.tsx` | 注册 `OrcaBotsPanel`（03/07 负责）；新增 `components/panels/orcabots/runtime/RuntimeSettingsCard.tsx`：agent 探测状态、权限默认值、并发上限、API Key 表单（只显示 hint）、`test-run` 按钮 | 设置存插件 kv 或 `useUiPref("orcaBots.runtime")`（仅非敏感项；Key 只走后端） |
| 11 | 前端 `lib/panels/orcabots/agent-stream.ts`（新） | 仿 `components/panels/software/install-stream.ts` 解析 NDJSON `/events` 或 `/runtime/test-run` | SSE 兜底轮询归 03/07 |
| 12 | `internal/plugins/panelmeta/panelmeta_test.go` | `want` 表追加 `orca-bots` 面板元数据（与 07 协调只改一次） | 保持 9→10 内置面板断言通过 |
| 13 | `scripts/verify-orcabots-runtime.mjs`（新，归 10 的脚本清单） | 用假 agent 脚本验证 spawn/流解析/取消/超时/孤儿/PATH/Key 不泄露；真实 claude/codex 仅在检测到且 `--with-real` 时跑 smoke | 遵循 `scripts/verify-apphost.mjs` 的构建+临时 DATA_DIR+独立端口约定 |

## 5. 风险与取舍

| 风险 | 影响 | 缓解 / 取舍 |
| --- | --- | --- |
| CLI 的 stream-json / JSONL schema 随版本变化 | 事件错解析、结果误判 | 解析器宽松+`raw` 透传；夹具回归；`Detect()` 版本告警；失败时回退到"仅退出码+末条 `result`/`output-last-message`"判定 |
| 子进程继承父 `CLAUDE_CODE_*`/`CLAUDECODE` 环境 | 嵌套会话报错、串用父会话凭据 | 白名单 env + 显式删除父标记；单测断言子进程 `env` 不含这些键 |
| 权限失控（`bypassPermissions`/`danger-full-access`） | 宿主机被任意命令改写或外泄 | 默认 `safe`；`yolo` 工作区级显式开关 + 二次确认 + 审计 `bots-runtime`；`--permission-prompts none` 默认拒绝；重活放 worktree |
| API Key 泄露到 argv/日志/SSE/审计 | 凭据泄露 | Key 只进 env；日志与审计双重脱敏；UI 仅 hint；`baseURL` 协议白名单；单测跑"假 agent 打印 env"验证脱敏 |
| 孤儿进程持续消耗额度 | 费用/资源 | PGID 终止；启动孤儿回收（bootID 防 pid 复用）；idle/timeout/budget 三重上限；`ProcessTable` 快照 |
| 并发编辑同一工作区冲突 | 代码互相覆盖 | `WorktreeLocks` 每目录单写者 + git worktree 分配；非 git 目录仅单写 |
| `PATH` 缺失 nvm/`~/.local/bin` 导致 `agent_not_installed` | 开箱即用失败 | `BuildServicePath` 式 PATH 合并；设置页可手填二进制绝对路径；doctor 给出明确中文修复提示 |
| Orca 外部调度依赖桌面/服务在线与登录 | 功能不可用、状态不同步 | 默认关闭、按需探测 `orca status`；只读镜像失败静默；外部 dispatch 仅作只读跟踪，不双写 |
| Windows 无 POSIX 进程组/PTY | 取消不彻底、交互模式不可用 | `taskkill /T /F`；v1 Windows 仅支持 exec 模式；文档明示限制 |
| 现有终端 WS 不改造 | 无法直接复用 xterm 交互 | 不做自研 PTY；v1 提供"复制命令到终端"与 Orca 托管终端入口；PTY 交互留待 `activeTerm` 抽象出 `local` 源后再做 |

## 6. 验收检查点

1. **探测**：`GET /runtime/agents` 在有 `claude`/`codex` 的机器返回 `installed:true` 与版本（2.1.352 / 0.179.0），并给出 `authState`；从无 nvm PATH 的干净 env 启动服务，仍能找到 `~/.nvm/.../codex` 与 `~/.local/bin/claude`；手填路径覆盖生效；不执行任何交互/登录命令。
2. **流解析（离线）**：`go test ./internal/agentrt/...` 用 `testdata/claude/*.jsonl` 与 `testdata/codex/*.jsonl` 断言 `init/text/tool_use/tool_result/usage/result` 提取、`sessionId`/`thread_id` 捕获、未知字段透传 `raw`；假 agent 脚本输出混合行（半行、超长行、非法 JSON）不 panic、截断生效。
3. **命令构造**：`POST /runtime/doctor` 对每种 `PermissionMode` 输出的 argv 与 §3.4 矩阵逐项一致；prompt 不出现在 argv；`Env` 断言无 `CLAUDECODE`/`CLAUDE_CODE_*`；`ResumeSessionID` 时首轮用 `--resume`/`codex exec resume <id>` 且不再传 `--session-id`。
4. **真实 smoke（可选，检测到 CLI 且 `--with-real`）**：`POST /runtime/test-run {agent:"claude", prompt:"只回复 OK"}` 与 `agent:"codex"` 各在 30s 内返回 `text` 含 `OK`、`exitCode:0`、`usage` 非零；`safe` 模式下让 agent 尝试 `rm -rf /tmp/x` 不带审批不被执行（工具结果含拒绝）——若本机 CLI 登录态不可用则自动 SKIP 并说明，不伪造 PASS。
5. **取消与超时**：假 agent 起子进程（`sh -c 'sleep 300 & sleep 300'`），`Stop` 后 3.5s 内 `ps` 无该进程组残留、`Result{TimedOut/Cancelled}` 正确；`IdleTimeoutMs=2s` 无输出自动终止；退出码 130/124 映射与 `batch.go` 一致。
6. **孤儿回收**：强杀 `nebula` 留下假 agent，重启后 `ProcessTable` 恢复并清掉孤儿，`orca-bots-procs.json` 为空；`bootID` 不匹配时不误杀。
7. **并发与锁**：同时提交 12 个 dispatch，观测同时 running 数 ≤ `globalMax`；两个 dispatch 指向同一目录时第二个在 `WorktreeLocks` 等待；`worktree` 模式为每个任务生成独立目录、分支名非法（`../x`）被 400 拒绝。
8. **凭据**：保存 Key 后磁盘文件为 `enc:v1:` 密文且 0600，`GET /runtime/credentials` 与 `/api/audit` 均无明文；假 agent 把 `ANTHROPIC_API_KEY` 打到 stdout，SSE/环形日志/审计中出现 `[REDACTED]`；删除后下次 spawn 不再注入。
9. **预算与用量**：`BudgetUSD` 传入 `--max-budget-usd`（claude）；假结果事件带 `total_cost_usd` 时 chat 累计正确；超阈值时进程被停止并记 `budget_exceeded`。
10. **Orca 只读镜像**：`GET /orca/bots` 在本机返回 2 个 bot（服务器智模、简单bot）及 chats 数，`orca` 不可用时 3s 内返回 `{available:false}` 且不阻塞；全程未调用任何 Orca 写命令（审计与进程表可证）。
