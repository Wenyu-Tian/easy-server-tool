# 批量执行（Batch）— Go 后端实现

对齐旧 Node 实现（`lib/batch/runner.mjs`、`app/api/batch/**`、`docs/INTEGRATION-E.md` §4）与前端契约 `lib/batch/types.ts`、`components/panels/batch/BatchPanel.tsx`。

## 文件

| 文件 | 说明 |
| --- | --- |
| `internal/api/batch.go` | `opsState` / `newOpsState`（替代已删除的 `stub_batch.go`）、JSON 模型、并发执行引擎、HTTP 处理器 |
| `internal/store/batch.go` | `batch_history` 表读写：`SaveBatchHistory` / `ListBatchHistory`（保留最近 50 条） |
| `scripts/verify-batch.mjs` | 端到端验证脚本（真实 SSH + 批处理 + 取消 + 超时 + 历史 + 重启 + 审计） |

## API

| 方法与路径 | 说明 |
| --- | --- |
| `POST /api/batch/run` | body `{ hostIds: string[], command: string, timeoutMs?: number, concurrency?: number }` → `202 { executionId, execution }`，异步执行 |
| `GET /api/batch/executions?limit=20` | `{ executions: BatchExecutionSummary[] }`（`limit` 1–50，默认 20，按 `startedAt` 倒序，不含 stdout/stderr） |
| `GET /api/batch/executions/{id}` | `{ execution: BatchExecution }`；不存在 404 `执行任务不存在（可能服务已重启或历史已过期）` |
| `POST /api/batch/executions/{id}/cancel` | `{ ok: true, canceled, alreadyDone, execution }`（`execution` 为摘要）；不存在 404 |

### 校验与默认值

- `hostIds` 去重并保留顺序；空 → 400 `请至少选择一台目标主机`；最多 200 台。
- `command` 去空白后为空 → 400 `执行命令不能为空`；最长 16000 字符。
- 主机不存在 → 400 `主机不存在或已被删除：<id …>`。
- `timeoutMs` 默认 15000，夹紧到 100–120000；`concurrency` 默认 8，夹紧到 1–16。
- 空/非法 JSON → 400 `请求体为空` / `请求体不是合法的 JSON`。

## 执行模型

- 状态保存在 `opsState`（`Server.ops`，`newOpsState` 时从 SQLite `batch_history` 载入历史），互斥锁保护；每次开始/完成主机都更新 `execution.finished` 与对应 `results[i]`，轮询 `GET .../{id}` 可实时看到 `pending → running → success|error|timeout`。
- 并发池：`min(concurrency, total)` 个 goroutine 从共享游标取主机下标，结果顺序始终与 `hostIds` 一致。
- 每台主机：`s.dialHost(hostId, min(timeoutMs, 15s))` → `active.addConn(conn)` → `conn.Exec(command, remaining, 200KB)` → `defer conn.Close()`。
  - `exitCode == 0` → `success`；非 0 → `error`，`error = "命令以退出码 N 结束"`，保留 `exitCode`/`stdout`/`stderr`。
  - 命令超时（`conn.Exec` 返回 `命令执行超时` 或剩余时间不足）→ `timeout`，`error = "命令执行超时（Nms）"`；连接超时且 `timeoutMs <= 15000` → `timeout`，`error = "连接超时（Nms）"`。
  - 连接/认证/SSH 错误 → `error` + 中文说明（来自 `sshpkg.DescribeError` / `dialHost`）。
  - stdout 上限 200KB、stderr 上限 64KB，超出截断并追加提示 `…[输出过长已截断，共 N 字节]`。
- 取消（与 Node runner 对齐）：
  - `cancel` 置 `active.canceled = true`，并 `Close()` 所有正在执行的 SSH 连接；execution 上先置 `canceled: true`，`status` 仍保持 `running` 直到执行循环收尾。
  - 后续主机不再开始，收尾时 `pending` 结果标记 `error` + `任务已取消，未执行`（`durationMs = 0`）。
  - 正在运行的主机被强制中断后标记 `error` + `任务已取消，执行被中断`。
  - 全部收尾后 `status = "canceled"`、`canceled = true`、`finished = total`。
  - 已结束的任务再次 cancel 返回 `{ ok: true, canceled: false, alreadyDone: true, execution }`。
- 结束时 `endedAt`、`durationMs`（基于 startedAt 到收尾）、`finished` 均写入结果。

## 历史持久化

- 创建时写入一条 `status: "running"` 记录（便于崩溃恢复），结束时以 upsert 覆盖为最终状态；`batch_history(id UNIQUE, started_at, payload)` 保存完整 execution JSON（stdout/stderr 已按上限截断），每次写入后仅保留最近 50 条（按 `seq`）。
- 启动时 `loadHistory` 从 `batch_history` 读取并按 `startedAt` 载入内存；状态为 `running` 的历史任务标记为 `done`、`interrupted: true`，其 `pending`/`running` 结果标记为 `error` + `服务重启，任务已中断`，并重算 `finished`。
- 摘要 `counts: { success, error, timeout, running, pending }` 与 `hosts` 摘要数组由执行结果实时计算。

## 审计

与旧 route 对齐，在 `POST /api/batch/run` 受理时写入 `s.audit("command", "批量执行: <命令前 60 字>(…) (N 台主机)", hostID, hostName, meta)`：

- `hostID` 为首台主机，`hostName` 单主机为主机名，多主机为 `<首台名> 等 N 台`。
- `meta` 含 `action: "batch-run"`、`executionId`、`total`/`hostCount`、`success`（0）、`error`（0）、`timeout`（0）、`hostIds`（前 20）、`hostNames`（前 20）、`timeoutMs`、`concurrency`、`command`（前 300 字）。

## 验证

```sh
node scripts/verify-batch.mjs
```

脚本自动 `go build -o /tmp/nebula-b ./cmd/nebula`，以 `DATA_DIR=/tmp/nebula-b-data PORT=3195` 启动服务，创建两台 127.0.0.1 测试主机（`ubuntu` + `~/.ssh/id_ed25519`），覆盖：

1. 正常执行 `echo batch-ok && hostname && uname -s`（去重、顺序、轮询 running→done、两台 success/exitCode 0）。
2. `exit 3` → error + exitCode 3 + 保留 stdout/stderr。
3. `sleep 5` + `timeoutMs 1500` → timeout。
4. 空 hostIds / 空 command / 不存在 hostId → 400 中文错误。
5. `sleep 8` + 400ms 后 cancel → `status=canceled`、`canceled=true`、运行中主机 `任务已取消，执行被中断`、未开始主机 `任务已取消，未执行`；已结束取消 → `alreadyDone`；不存在 → 404。
6. 输出截断（250KB stdout / 90KB stderr）。
7. 历史列表摘要（counts、无完整 stdout、倒序）与重启后从 SQLite 恢复。
8. 审计 `command` 事件及 meta。

清理测试主机、`/tmp/nebula-b-data` 并关闭服务，输出 PASS/FAIL 摘要。
