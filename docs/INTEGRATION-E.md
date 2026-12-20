# 集成约定（Worker E 发布 — 端口转发 Forwards / 批量执行 Batch）

> 本文件由 Worker E 维护。功能已实现、通过 `scripts/verify-ops.mjs` 真实端到端验证（26/26 PASS），并已通过 Playwright 截图核对。

## 1. 文件清单（Worker E 所有权）

| 类别 | 文件 | 说明 |
| --- | --- | --- |
| 后端 | `lib/forward/rules.mjs` | 转发规则持久化 `data/forwards.json`（`dataFile/writeFileAtomic/readJsonFile` + `globalThis.__nebula_forwards_rules__` 缓存）；校验与端口冲突检测 |
| 后端 | `lib/forward/manager.mjs` | 运行时管理器（`globalThis.__nebula_forwards__` 单例）：常驻 ssh2 连接、本地转发 -L、远程转发 -R、最小 SOCKS5 服务 -D、2 秒级连接数/流量统计、autoStart、优雅停止/重启 |
| 后端 | `lib/forward/service.ts` | TS 服务层（规则 CRUD + 审计写入 + 中文类型标签/链路文案）；路由与前端类型统一入口 |
| 后端 | `lib/batch/runner.mjs` | 批量执行运行时（`globalThis.__nebula_batch__` 单例）：并发池、超时、取消、输出限长、最近 50 条历史落盘 `data/batch-history.json` |
| 后端 | `lib/batch/types.ts` / `lib/batch/runner.d.ts` | 批量执行共享类型 / runner 类型声明 |
| API | `app/api/forward/rules/route.ts` | `GET` 列表（含运行时状态）、`POST` 创建 |
| API | `app/api/forward/rules/[id]/route.ts` | `GET` / `PATCH`（`PUT` 同义）/ `DELETE`（先停止） |
| API | `app/api/forward/rules/[id]/start/route.ts` | `POST` 启动 |
| API | `app/api/forward/rules/[id]/stop/route.ts` | `POST` 停止 |
| API | `app/api/forward/rules/[id]/restart/route.ts` | `POST` 重启 |
| API | `app/api/forward/status/route.ts` | `GET` 全部运行时状态 |
| API | `app/api/batch/run/route.ts` | `POST` 异步启动批量执行 |
| API | `app/api/batch/executions/route.ts` | `GET` 历史列表（摘要，不含完整 stdout） |
| API | `app/api/batch/executions/[id]/route.ts` | `GET` 执行详情（含 stdout/stderr） |
| API | `app/api/batch/executions/[id]/cancel/route.ts` | `POST` 取消执行 |
| 前端 | `components/panels/forward/ForwardsPanel.tsx` | `export function ForwardsPanel` + `default`；`ForwardsPanelProps` |
| 前端 | `components/panels/forward/OpsCenter.tsx` | `export function OpsCenter` + `default`；可选组合视图（Forwards + Batch 两个 tab） |
| 前端 | `components/panels/batch/BatchPanel.tsx` | `export function BatchPanel` + `default`；`BatchPanelProps` |
| 脚本 | `scripts/verify-ops.mjs` | 端到端验证脚本（真实 SSH + 端口转发 + SOCKS5 + 批量执行 + 审计 + 清理） |
| 截图 | `docs/screenshots/E-*.png` | 19 张 UI 截图（见 §7） |

未修改任何其他 worker 的文件；未新增 npm 依赖。

## 2. 外壳集成（Worker A 已完成）

`components/layout/ConsoleShell.tsx` 已将 `forwards` 与 `batch` 加入 `ViewKey` 与导航，并动态挂载：

```tsx
// view === "forwards"
<div className="h-full overflow-y-auto scrollbar-thin" data-testid="view-forwards">
  <ForwardsPanel hosts={hosts} onNotify={notifyFromPanel} />
</div>
// view === "batch"
<div className="h-full overflow-y-auto scrollbar-thin" data-testid="view-batch">
  <BatchPanel hosts={hosts} onNotify={notifyFromPanel} />
</div>
```

- 导航 key：`forwards`（`nav-forwards`，端口转发，图标建议 `Network` / `ArrowRightLeft`）、`batch`（`nav-batch`，批量执行，图标建议 `ListChecks` / `PlaySquare`）。
- 若希望合并为一个 `ops` 视图，可挂载 `@/components/panels/forward/OpsCenter`，props 相同并额外支持 `initialTab?: "forwards" | "batch"`；当前外壳使用两个独立视图。
- 组件均自包含：`hosts` 未传时自行请求 `GET /api/hosts`；`onNotify` 未传时使用 sonner toast（外壳只挂载一次 `Toaster`）。
- `server.mjs` 可选在启动时 `import { ensureAutoStartForwards } from "./lib/forward/manager.mjs"` 并调用；不调用也可——首次访问任一 `/api/forward/*` 接口时会惰性触发 autoStart（已验证：重启服务后首次请求即可自动拉起 `autoStart: true` 的规则）。

## 3. 端口转发 API

错误统一 `{ "error": "中文错误信息" }` + 非 2xx；所有响应 `Cache-Control: no-store`。

### 3.1 数据模型

```ts
type ForwardType = "local" | "remote" | "dynamic";
interface ForwardRule {
  id: string;                 // fwd_xxxxxxxxxxxxxxxx
  name: string;               // ≤ 60
  type: ForwardType;
  hostId: string;
  hostName: string;
  listenHost: string;         // 默认 127.0.0.1
  listenPort: number;         // 1-65535
  targetHost?: string;        // local/remote 必填（默认 127.0.0.1）；dynamic 无
  targetPort?: number;        // local/remote 必填；dynamic 无
  autoStart: boolean;
  enabled: boolean;           // 默认 true
  notes?: string;             // ≤ 300
  createdAt: string; updatedAt: string;
}
interface ForwardStatus {
  id: string;
  running: boolean;
  status: "stopped" | "starting" | "running" | "error";
  error?: string; lastError?: string;
  startedAt?: string;
  connectionCount: number;
  bytesIn: number; bytesOut: number;
  sshConnected: boolean;
}
```

规则不保存密钥，仅存 `hostId` 引用；运行时通过 `getHostConnectionConfig(hostId)` 解密切换凭据。持久化位置 `data/forwards.json`（`{ version: 1, rules: ForwardRule[] }`；统一经 `lib/server/paths.mjs`，SQLite 模式下映射为 `nebula.db` 的 `kv` 文档 `forwards.json`）。

### 3.2 接口

- `GET /api/forward/rules` → `{ rules: (ForwardRule & ForwardStatus)[] }`（每条附带运行时状态；首次调用触发惰性 autoStart）
- `POST /api/forward/rules` body `{ name, type, hostId, listenHost?, listenPort, targetHost?, targetPort?, autoStart?, enabled?, notes? }` → `201 { rule }`；校验失败 `400 { error }`（含端口 0/70000、hostId 不存在、dynamic 无需 target 等）
- `GET /api/forward/rules/:id` → `{ rule }` / `404`
- `PATCH /api/forward/rules/:id`（`PUT` 同义）→ `{ rule }`；若规则运行中会按新配置自动停止并重启（重启失败会体现在 `rule.status="error"` + `rule.error`）
- `DELETE /api/forward/rules/:id` → `{ ok: true, id }`（先停止并释放端口）
- `POST /api/forward/rules/:id/start` → `200 { status, rule }`；失败 `400 { error, status, rule }`，且 `rule.status="error"`、`rule.error` 为友好中文原因（端口被占用/EADDRINUSE/规则端口冲突/SSH 失败/认证失败/远程转发被 sshd 拒绝等）
- `POST /api/forward/rules/:id/stop` → `200 { status, rule }`
- `POST /api/forward/rules/:id/restart` → `200 { status, rule }` / `400 { error, status, rule }`
- `GET /api/forward/status` → `{ statuses: ForwardStatus[], rules: (ForwardRule & ForwardStatus)[], generatedAt }`（面板每 2 秒轮询 `rules` 字段以刷新连接数/流量/时长）

### 3.3 运行时行为

- **local (-L)**：`net.createServer` 监听 `listenHost:listenPort`；每个连接 `client.forwardOut(srcIP, srcPort, targetHost, targetPort)` 后 pipe，双向流量按 chunk 计入 `bytesIn`（客户端→远端）/`bytesOut`（远端→客户端），连接建立计入 `connectionCount`。
- **remote (-R)**：`client.forwardIn(listenHost, listenPort)` 请求 SSH 服务器监听；`tcp connection` 事件到达后 `net.connect(targetHost, targetPort)` 并 pipe；停止时 `client.unforwardIn`。Ubuntu 默认 `AllowTcpForwarding yes`，本验证机 `127.0.0.1` 绑定通过（`GatewayPorts no` 时 `0.0.0.0` 绑定会被 sshd 拒绝并给出中文原因）。
- **dynamic (-D)**：本地监听最小 SOCKS5 服务：无认证协商（`0x05 0x00`）、仅 `CONNECT`（`0x01`）、支持 IPv4 / 域名 / IPv6 三种 ATYP；每个连接经 `client.forwardOut(..., destHost, destPort)` 转发。
- 启动超时：SSH ready 15s、本地监听 8s、远程 `forwardIn` 8s；所有 socket/server 在停止或 SSH 断开时销毁；SSH 意外断开标记 `status="error"` + 友好 `error` 并释放本地资源，不崩溃。
- 客户端主动 `forwardOut` 失败不会让进程崩溃，仅关闭该客户端连接（对端 applyProgress 无影响）。
- 审计（`lib/audit.ts` 的 `auditLog`，失败不影响主流程）：创建/更新/删除 `type: "forward"`，启动/重启成功与停止 `type: "connect"` / `"disconnect"`，启动/重启失败 `type: "error"`，均带 `hostId/hostName/meta{action,ruleId,type,...}`。

## 4. 批量执行 API

### 4.1 数据模型

```ts
type BatchResultStatus = "pending" | "running" | "success" | "error" | "timeout";
type BatchExecutionStatus = "running" | "done" | "canceled";
interface BatchHostResult {
  hostId: string; hostName: string; host: string;
  status: BatchResultStatus;
  exitCode?: number;
  stdout: string;   // 上限 200KB，超出截断并追加提示
  stderr: string;   // 上限 64KB
  error?: string; startedAt?: string; endedAt?: string; durationMs?: number;
}
interface BatchExecution {
  id: string;          // batch_xxxxxxxxxxxxxxxx
  command: string;
  startedAt: string; endedAt?: string;
  status: BatchExecutionStatus;
  total: number; finished: number;
  timeoutMs: number; concurrency: number;
  durationMs?: number; canceled?: boolean; interrupted?: boolean;
  results: BatchHostResult[];   // 顺序与请求 hostIds 一致
}
interface BatchExecutionSummary { // 历史列表项
  id, command, startedAt, endedAt?, status, total, finished,
  timeoutMs, concurrency, durationMs?, canceled?,
  counts: { success, error, timeout, running, pending },
  hosts: { hostId, hostName, host, status, exitCode?, durationMs?, error? }[]
}
```

- 默认 `timeoutMs = 15000`（范围 100–120000，越界会被夹紧）；默认 `concurrency = 8`（范围 1–32）。
- 内存中通过 `globalThis.__nebula_batch__` 共享；每次执行结束（以及创建时）落盘最近 50 条到 `data/batch-history.json`（stdout 截断为 16KB、stderr 8KB）。落盘与读取统一走 `lib/server/paths.mjs` 的 `dataFile/readJsonFile/writeFileAtomic`（当数据层为 SQLite 时自动映射到 `nebula.db` 的 `kv` 文档，JSON 文件模式下为 `data/batch-history.json`）。服务重启后历史中的 `running` 任务会被标记为 `done` + `interrupted: true`，未完成结果标记 `error: "服务重启，任务已中断"`。
- 取消：`cancelFlag.canceled = true` 后后续主机不再开始（标记 `error: "任务已取消，未执行"`），正在执行的底层 ssh2 client 被 `destroy()` 强制中断（结果标记 `error: "任务已取消，执行被中断"`），最终任务 `status="canceled"`。

### 4.2 接口

- `POST /api/batch/run` body `{ hostIds: string[], command: string, timeoutMs?: number, concurrency?: number }` → `202 { executionId, execution }`（立即返回，异步执行）
  - 校验：空 `hostIds` → `400 "请至少选择一台目标主机"`；空命令 → `400 "执行命令不能为空"`；主机不存在 → `400 "主机不存在或已被删除：…"`；hostIds 自动去重，最多 200 台；命令 ≤ 16000 字符。
  - 写审计：`auditLog({ type: "command", message: "批量执行: <cmd 前 60 字> (N 台主机)", hostId, hostName, meta: { action:"batch-run", executionId, hostCount, hostIds, hostNames, timeoutMs, concurrency, command } })`。
- `GET /api/batch/executions/:id` → `{ execution: BatchExecution }`；不存在 `404 "执行任务不存在（可能服务已重启或历史已过期）"`。面板运行中每 600ms 轮询直到 `status !== "running"`。
- `GET /api/batch/executions?limit=20` → `{ executions: BatchExecutionSummary[] }`（`limit` 1–50，默认 20，按 `startedAt` 倒序，摘要不含 stdout/stderr）。
- `POST /api/batch/executions/:id/cancel` → `{ ok: true, canceled, alreadyDone, execution: BatchExecutionSummary }`。

## 5. 组件导出 / Props

### 5.1 `<ForwardsPanel />` — `@/components/panels/forward/ForwardsPanel`
```ts
export interface ForwardsPanelProps {
  hosts?: HostPublic[];   // 可选；不传自行 GET /api/hosts
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void; // 可选；不传用 sonner toast
}
export function ForwardsPanel(props?: ForwardsPanelProps): JSX.Element;
export default ForwardsPanel;
```
- 顶部标题 + `-L/-R/-D` 一句话说明 + 概览条（规则数/运行中/异常/连接数/累计流量）+ `刷新` + `新建规则`。
- 规则卡片：类型徽标（本地转发 / 远程转发 / 动态 SOCKS5）、名称、SSH 主机名、更新于时间、状态点（运行中绿色脉冲 / 启动中黄 / 错误红 / 已停止灰）+ tooltip、`自动启动` 徽标、转发链路可视化、4 项指标（连接数 / 入站流量 / 出站流量 / 运行时长，每秒刷新时长、每 2 秒轮询状态）、备注、错误行内提示（超长可展开，带“重试”按钮）、操作（启动/停止/重启带 loading、复制地址到剪贴板并 toast、编辑、删除确认框）。
- 新建/编辑对话框：名称、类型自定义单选卡片（带说明与 `-L/-R/-D` 标记）、搜索式主机 Combobox（分组、状态点、`user@host:port`）、监听地址、监听端口 + “建议端口”按钮、目标地址 + 目标端口（仅为 local/remote 显示；dynamic 显示 SOCKS5 说明提示）、自动启动 Switch、备注；表单校验（必填、端口 1–65535、主机必选、同端口本地规则冲突），错误在字段下方与 `forward-form-error` 展示。
- 空状态（含三种转发类型说明卡片 + 引导新建）、加载骨架、首载失败重试、轮询失败温和提示。

### 5.2 `<BatchPanel />` — `@/components/panels/batch/BatchPanel`
```ts
export interface BatchPanelProps {
  hosts?: HostPublic[];   // 可选；不传自行 GET /api/hosts
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void; // 可选；不传用 sonner toast
}
export function BatchPanel(props?: BatchPanelProps): JSX.Element;
export default BatchPanel;
```
- 顶部：标题 + `执行` / `历史执行` tab 切换 + 刷新。
- 左侧主机多选区：搜索、全选/取消全选（对筛选结果生效）、清空、已选数量徽标、按分组展示、每项状态点 + 名称 + 标记色 + `user@host:port`、底部已选摘要；加载骨架 / 错误重试 / 无主机空状态。
- 右侧命令区：等宽 textarea（支持多行，`Ctrl/⌘+Enter` 执行，运行时禁用）、快捷命令芯片（内置 `uname -a` / `df -h` / `uptime` / `free -m` / `whoami` / `docker ps`，点击追加、Alt+点击替换）+ 从 `/api/snippets` 载入的快捷命令（紫色芯片，接口不可用时静默降级）、高级设置折叠区（超时 ms、并发数，范围校验）、执行主按钮（显示选中台数）/ 运行中变为取消按钮 + 进度条 `已完成 x/N` + 成果计数 chips。
- 结果区：汇总条（成功/失败/超时/运行中·等待 计数、总耗时、命令预览、复制全部输出、导出 JSON）、筛选（全部 / 只看失败）+ 结果搜索（主机名或输出内容）、每主机结果卡片（主机名、地址、状态徽标、退出码、开始时间、耗时、输出行数；可折叠；stdout/stderr 深色终端输出块带独立复制；error/timeout 行内说明；pending/running 提示）。
- 历史执行视图：最近 20 条（按时间倒序，带成功/失败/超时计数），点击查看旧执行详情（复用结果区，带“历史记录”徽标）。
- 空状态（未执行：给出引导与特性标签）、加载态、错误 toast 带“重试”。

### 5.3 `<OpsCenter />`（可选组合视图）— `@/components/panels/forward/OpsCenter`
```ts
export interface OpsCenterProps {
  hosts?: HostPublic[];
  onNotify?: (msg: string, type?: "info" | "success" | "error") => void;
  initialTab?: "forwards" | "batch"; // 默认 "forwards"
}
```

## 6. data-testid 清单

### 端口转发
- 容器/标题：`forward-root`、`forward-loading`、`forward-error`、`forward-empty`、`forward-list`、`forward-summary`、`btn-add-forward`、`btn-add-forward-empty`、`btn-refresh-forwards`
- 对话框：`forward-dialog`、`input-forward-name`、`select-forward-type-local`、`select-forward-type-remote`、`select-forward-type-dynamic`、`select-forward-host`、`forward-host-search`、`forward-host-option-<hostId>`、`input-forward-listen-host`、`input-forward-host-port`（监听端口）、`input-forward-target-host`、`input-forward-target-port`、`btn-forward-suggest-port`、`switch-forward-autostart`、`input-forward-notes`、`forward-form-error`、`btn-save-forward`、`btn-cancel-forward`
- 删除确认：`forward-delete-dialog`、`btn-confirm-delete-forward`、`btn-cancel-delete-forward`
- 规则行（`<id>` 为规则 id）：`forward-row-<id>`（含 `data-status`）、`forward-name-<id>`、`forward-type-<id>`、`forward-autostart-badge-<id>`、`forward-status-<id>`、`forward-chain-<id>`、`forward-metrics-<id>`、`forward-connections-<id>`、`forward-bytes-in-<id>`、`forward-bytes-out-<id>`、`forward-uptime-<id>`、`forward-error-<id>`、`btn-forward-start-<id>`、`btn-forward-stop-<id>`、`btn-forward-restart-<id>`、`btn-forward-retry-<id>`、`btn-forward-copy-<id>`、`btn-forward-edit-<id>`、`btn-forward-delete-<id>`

### 批量执行
- 容器：`batch-root`、`batch-empty`、`batch-error`、`batch-progress`（含 `data-status="running|done|canceled"`）、`batch-progress-text`、`batch-results`、`batch-result-list`、`batch-summary`、`batch-history`、`btn-batch-refresh`
- 主机区：`batch-host-list`、`batch-host-search`、`batch-select-all`、`batch-clear-selection`、`batch-selected-count`、`batch-host-item-<hostId>`、`batch-host-checkbox-<hostId>`
- 命令区：`input-batch-command`、`batch-presets`、`batch-preset-<label>`（如 `batch-preset-uname--a`、`batch-preset-df--h`）、`batch-snippet-<snippetId>`、`btn-batch-advanced`、`input-batch-timeout`、`input-batch-concurrency`、`btn-batch-run`、`btn-batch-cancel`
- 结果区：`batch-count-success|error|timeout|running`、`batch-filter-all`、`batch-filter-failed`、`batch-result-search`、`batch-result-<hostId>`（含 `data-status`）、`batch-result-status-<hostId>`、`batch-result-error-<hostId>`、`batch-stdout-<hostId>`、`batch-stderr-<hostId>`、`btn-batch-copy-all`、`btn-batch-export-json`
- 历史：`batch-tab-run`、`batch-tab-history`、`batch-history-row-<executionId>`

## 7. 验证与截图

### 7.1 端到端验证 `scripts/verify-ops.mjs`

```bash
node scripts/verify-ops.mjs              # 自动启动 PORT=3100（若 .next 缺失会先 build），跑完自动停止服务
node scripts/verify-ops.mjs --no-build   # 复用已有 .next
node scripts/verify-ops.mjs --no-start --base-url http://127.0.0.1:3100
node scripts/verify-ops.mjs --keep-server
```

最近一次运行结果：**26 通过 / 0 失败**（`npx tsc --noEmit` 无错误；`npx next build` 成功）：

| # | 用例 | 结果 |
| --- | --- | --- |
| 1 | 创建两台测试主机（ubuntu@127.0.0.1，私钥认证）与本地 echo HTTP 服务（18082 / 18085） | PASS |
| 2 | 本地转发 -L（127.0.0.1:18081 → ubuntu@127.0.0.1 → 127.0.0.1:18082）：创建、启动、HTTP echo 响应、状态 running、connectionCount≥1、bytesIn/bytesOut 增长 | PASS |
| 3 | 本地转发 -L：restart 后仍可用 | PASS |
| 4 | 本地转发 -L：stop 后端口关闭（ECONNREFUSED），状态 stopped | PASS |
| 5 | 动态 SOCKS5 -D（127.0.0.1:18083）：SOCKS5 无认证握手 + CONNECT（IPv4 ATYP）→ HTTP GET 得 echo 响应 | PASS |
| 6 | 动态 SOCKS5 -D：域名 ATYP（localhost）分支 | PASS |
| 7 | 动态 SOCKS5 -D：conn≥2、流量增长；stop 后端口释放 | PASS |
| 8 | 远程转发 -R（SSH 主机监听 127.0.0.1:18084 → 本机 127.0.0.1:18085）：启动、curl 得到 echo 响应、conn≥1、流量增长 | PASS |
| 9 | 远程转发 -R：stop 后 unforwardIn 生效，18084 关闭 | PASS |
| 10 | 重复端口启动第二条规则 → 400 友好中文错误 + status=error + error 记录，服务不崩溃，原规则不受影响 | PASS |
| 11 | 不存在 hostId → 400 中文错误 | PASS |
| 12 | 端口范围校验（0 / 70000）→ 400 中文错误 | PASS |
| 13 | 物理端口被占用（EADDRINUSE，18082）→ 400 “监听地址 127.0.0.1:18082 已被占用…” + status=error | PASS |
| 14 | 规则编辑 PATCH（名称 / autoStart / notes）并持久化 | PASS |
| 15 | 批量执行输入校验（空 hostIds / 空命令 / 不存在主机）→ 400 中文错误 | PASS |
| 16 | 批量执行两台主机 `echo batch-ok && hostname && uname -s` → 2/2 success、exitCode 0、stdout 含 batch-ok/Linux | PASS |
| 17 | 批量执行 `echo before-exit; exit 3` → 两台 error、exitCode 3、保留输出 | PASS |
| 18 | 批量执行 `sleep 5` + timeoutMs=1000 → 两台 timeout，总耗时约 1s | PASS |
| 19 | 批量执行 stdout/stderr 混合输出均被捕获 | PASS |
| 20 | 批量执行 cancel 接口：并发 1 两台主机，取消后任务 canceled，第二台未执行 | PASS |
| 21 | 批量执行历史列表含摘要（counts/hosts、不含完整 stdout）且 `data/batch-history.json` 落盘 | PASS |
| 22 | 审计：转发事件 18 条、批量执行（type=command）5 条、转发失败（type=error）2 条 | PASS |
| 23 | 惰性 autoStart（额外手动验证）：`autoStart:true` 规则在服务重启后的首次 API 调用时自动拉起并监听端口 | PASS |

脚本结束时自动停止并删除本次创建的规则/主机、清理批量历史中本次记录、移除本次新增的审计事件、清理空的转发规则存储、关闭临时 HTTP 服务与 Next 服务（均通过 `lib/server/paths.mjs` 的存储辅助函数，因此同时兼容 JSON 文件与 SQLite 落盘）；不触碰其他 worker 的数据（现有主机与原有审计记录保持不变）。

### 7.2 截图（`docs/screenshots/`，1560×980 Chromium 真实操作）

| 文件 | 内容 |
| --- | --- |
| `E-01-forwards-empty.png` | 端口转发空状态（三种转发说明卡片 + 新建引导） |
| `E-02-forward-dialog-local.png` | 新建规则对话框（本地转发 -L，已选主机） |
| `E-03-forward-dialog-dynamic.png` | 新建规则对话框（动态 SOCKS5 -D，无目标字段 + 安全提示） |
| `E-04-forwards-running.png` / `E-04b-forwards-running-full.png` | 规则运行中：本地转发（连接数 2、流量 708 B / 892 B、运行时长）+ 动态 SOCKS5 运行中 |
| `E-05-forwards-error-stopped.png` / `E-05b-...full.png` | 错误状态（端口冲突红色错误行 + 重试）、运行中、已停止三种卡片同屏 |
| `E-06-forward-delete-dialog.png` | 删除确认框 |
| `E-07-batch-initial.png` | 批量执行初始空状态（主机多选区 + 命令区） |
| `E-08-batch-selected-command.png` | 3 台主机已选 + 命令输入 + 快捷命令芯片 |
| `E-09-batch-running.png` | 执行中：取消按钮、进度条、运行中计数 3、汇总卡 |
| `E-10-batch-results.png` / `E-10b-batch-results-full.png` | 执行完成：成功 3、各主机 stdout 终端块展开 |
| `E-11-batch-failed.png` | 失败：exit 3，退出码徽标、错误行、stdout/stderr 分块 |
| `E-12-batch-advanced-timeout.png` | 高级设置展开（超时 1000ms / 并发 8） |
| `E-13-batch-timeout.png` / `E-13b-batch-timeout-full.png` | 超时 3 台（琥珀色超时徽标 + 超时说明） |
| `E-14-batch-history.png` | 历史执行列表（3 条，含成功/失败/超时计数） |
| `E-15-batch-history-detail.png` | 点击历史后查看旧执行结果（带“历史记录”徽标） |

截图过程自动化检查：无 pageerror，无布局横向溢出；唯一 console error 为预期内的冲突规则启动 400 响应。

## 8. 已知限制

- 端口转发运行态（连接/流量/日志）仅存内存，服务重启后归零；`autoStart` 规则在首次 API 访问时重建。
- 远程转发依赖 sshd 配置：`AllowTcpForwarding` 需为 `yes`/`local`/`remote`（本机默认 yes 已通过）；`GatewayPorts no` 时 `0.0.0.0` 绑定会被 sshd 拒绝并显示中文错误原因。
- SOCKS5 仅实现无认证 + CONNECT（不支持 BIND/UDP ASSOCIATE、用户名密码认证）；应仅监听 `127.0.0.1`。
- 批量执行同一主机同一时刻只执行一条命令（每次执行独立 SSH 连接）；无并发互斥锁；不支持 sudo 提权（字段被忽略）。
- 批量执行历史仅保留最近 50 条（内存 + `data/batch-history.json`，输出截断 16KB/8KB）；进程重启前的运行中任务会标记为中断；单次执行详情在历史裁剪或服务重启后不再保留完整 stdout（仅摘要/截断输出）。
- 取消是强制中断 ssh2 连接，远端命令可能仍在运行（依赖 sshd 在断开后回收进程）；`stdout/stderr` 上限分别为 200KB/64KB，超出截断并提示。
- `lib/forward/*.mjs` 与 `lib/batch/runner.mjs` 顶部带 `// @ts-nocheck`（与项目内其他 `.mjs` 后端模块一致），TS 调用方通过 `lib/forward/service.ts` / `lib/batch/runner.d.ts` 获得类型。
