# W3 — 稳定性与可观测性（SQLite 自动备份/恢复、结构化日志、/metrics、SSH 连接池、优雅停机）

> 分支：`ubuntu/w3-stability`（基线 `d5c2949`）。本文件记录设计、环境变量、指标清单、
> 共享文件改动点、验证结果与截图，便于合并回主分支并统一回归。
>
> 基线说明：本 worktree 基线已包含 `internal/nginx/**`、`components/panels/nginx/**`、
> `components/context/**`、`internal/api/tmux.go`，但**不包含** `internal/plugins/**`
> （插件系统在主 worktree 开发中）。为便于本地编译验证，本 worktree 临时复制了主
> worktree 的 `internal/plugins/**` 与 `examples/` 作为**未跟踪文件**（不提交）；合并后
> 插件系统与本改动通过 `Shutdown()` 预留的 `s.plugins.StopAll()` 挂接点衔接。

## 1. 文件清单

新增（独立文件，基本无冲突）：

| 文件 | 说明 |
| --- | --- |
| `internal/obs/logger.go` | 零依赖 `log/slog` 日志 + `RotatingWriter` 按大小轮转文件 + tail 读取 |
| `internal/obs/metrics.go` | 线程安全计数器/直方图/gauge 与 Prometheus 文本渲染 |
| `internal/obs/http.go` | HTTP 日志/指标中间件（`X-Request-Id`）与 `/metrics` handler |
| `internal/obs/logger_test.go`、`internal/obs/metrics_test.go` | 单测：轮转、tail、level 过滤、指标计数/格式、中间件、token |
| `internal/store/backup.go` | `VACUUM INTO` 备份、保留策略、恢复（校验/快照/原子替换/回滚）、启动/定时调度器 |
| `internal/store/backup_test.go` | 单测：备份/meta/保留/恢复往返/非法备份不改库/删除/调度器 |
| `internal/sshpkg/pool.go` | 按 hostId 的 SSH 连接池（idle 超时、maxIdle、健康探测、Stats、CloseAll） |
| `internal/sshpkg/pool_test.go` | 单测：用进程内 mock SSH server 验证复用/并发/断线重拨/evict/maxIdle/CloseAll |
| `internal/api/obs.go` | `/api/system/*`（backups/restore/info/logs）与 `/metrics` 路由注册 |
| `internal/api/obs_helpers.go` | 小工具（JSON、tmux/版本缓存清理） |
| `internal/api/health.go` | 启动 DB 完整性检查（`NEBULA_AUTO_RESTORE=1` 自动恢复）、`StartupChecks()` |
| `components/system/BackupPanel.tsx` | 仪表盘「数据备份」卡片 + 恢复/删除确认框 + 系统信息/日志对话框 |
| `scripts/verify-stability.mjs` | 稳定性后端端到端真实验收（17 项） |
| `scripts/verify-stability-ui.mjs` | 数据备份/系统信息 UI Playwright 验收（6 项 + 4 张截图） |
| `docs/screenshots/stability/*.png` | UI 截图与 `report.json` |

共享文件最小改动（合并时请留意，详见 §6）：

- `cmd/nebula/main.go`
- `internal/api/server.go`
- `internal/api/stub_misc.go`
- `internal/api/dashboard.go`、`internal/api/files.go`、`internal/api/install.go`、`internal/api/tmux.go`
- `internal/installer/platform.go`、`internal/nginx/handler.go`、`internal/sshpkg/ssh.go`
- `internal/store/store.go`、`components/panels/dashboard/Dashboard.tsx`
- `scripts/verify-core.mjs`

## 2. SQLite 自动备份与恢复

### 2.1 备份策略

- 目录：`DATA_DIR/backups/`，文件名 `nebula-<YYYYMMDD-HHMMSS>.db`（同秒再次备份自动追加 `-2`、`-3`）。
- 生成方式：先 `PRAGMA wal_checkpoint(TRUNCATE)`，再 `VACUUM INTO '<path>'`，得到自包含一致性快照。
- 启动时：若从未备份（`meta.db.lastBackupAt` 为空且目录无备份）或距上次备份超过
  `BACKUP_INTERVAL_HOURS`（默认 24h），立即备份一次。
- 定时：后台 goroutine 每 `BACKUP_INTERVAL_MINUTES`（默认 60）检查一次；设为 `0` 关闭启动与定时备份
  （手动备份 API 仍可用）。
- 保留：仅对自动备份 `nebula-*.db` 应用 `BACKUP_KEEP`（默认 7），超出删除最旧；
  `pre-restore-*.db` 手动/恢复前快照不自动清理。
- 元数据：`meta.db.lastBackupAt`（RFC3339 UTC）与 `meta.db.backupCount`（累计成功次数）。
- 失败只记 `obs` 日志，不影响服务运行。

### 2.2 恢复流程

`POST /api/system/restore` `{ "backup": "<name>", "confirm": true }`

1. 校验 `confirm: true`，否则 `400`「恢复操作会覆盖当前数据库，请传入 confirm: true 确认」。
2. 校验备份名（仅 `[A-Za-z0-9][A-Za-z0-9._-]*\.db`，禁止路径分隔符/`..`）。
3. 校验备份位于 `DATA_DIR/backups/` 且是合法 SQLite：文件头 `SQLite format 3\0` +
   只读 `PRAGMA integrity_check` 返回 `ok`；否则 `400`「备份文件不是合法的 SQLite 数据库，当前数据库未做任何修改」。
   不存在返回 `404`。
4. 自动把当前库备份为 `pre-restore-<ts>.db`（同时 checkpoint WAL）。
5. 将备份复制到同目录临时文件 → 关闭 DB 连接 → 删除旧 `-wal`/`-shm` → `os.Rename` 原子替换
   `nebula.db` → 重新打开 DB 并重建 schema/加密主密钥回调（`crypto.Reset` + `Configure`）→
   清理内存缓存（tmux 状态缓存、安装器版本缓存）。
6. 失败处理：替换前任何失败都会删除临时文件并删除本次 `pre-restore` 快照，当前库保持不变；
   重命名/重开失败时用 `pre-restore` 快照回滚并重开。成功后返回
   `{ ok: true, restored, preRestoreBackup }`。
7. 审计类型 `system`：备份、恢复、删除均写审计（`meta.action` = `backup`/`restore`/`backup-delete`）。

其它接口：

- `GET /api/system/backups` → `{ backups: [{name, path, size, createdAt}], policy: {intervalHours, keep, checkMinutes, enabled}, lastBackupAt?, backupCount }`
- `POST /api/system/backups`（可带 `{note?}`）→ `201 { backup }`
- `POST /api/system/backups/{name}/delete`（也支持 `DELETE /api/system/backups/{name}`）→ `{ ok, deleted }`
- `GET /api/system/backups/{name}/download` → 流式下载（`application/octet-stream` + `Content-Disposition`）
- `GET /api/system/info` → `{ version, goVersion, os, arch, pid, startedAt, uptimeSec, dataDir, dbPath, dbSizeBytes, walSizeBytes, counts:{hosts,snippets,sessions,auditEvents,forwards,storageConnections}, backup:{count,keep,intervalHours,lastBackupAt?} }`
- `GET /api/system/logs?lines=200&level=` → `{ lines, files:[{name,size}], level, format }`（最多 500 行；level 为 debug/info/warn/error）

启动 DB 健康检查：`PRAGMA integrity_check` 失败时记录 ERROR 日志并提示用 restore API；
若设置 `NEBULA_AUTO_RESTORE=1`（或 `true`/`yes`），自动从最近一份通过校验的备份恢复。
Shutdown 时执行 `PRAGMA wal_checkpoint(TRUNCATE)` 并 `db.Close()`。

## 3. 结构化日志

- `internal/obs/logger.go`：使用标准库 `log/slog`，全局 `obs.L()`；启动时 `obs.InitLogger(cfg.DataDir)`。
- 输出：stdout（保留原启动 banner 文本）+ 文件 `DATA_DIR/logs/nebula.log`
  （`io.MultiWriter`，线程安全 `RotatingWriter`）。
- 轮转：单文件达到 `LOG_MAX_MB`（默认 20MB）时 `nebula.log → nebula.log.1 → ...`，
  最多保留 `LOG_MAX_FILES`（默认 5，含当前文件）。旧文件按 `.1`…`.N` 编号，超出丢弃最旧。
- 格式：`LOG_FORMAT=text`（默认，易读）或 `json`。
- 级别：`LOG_LEVEL=debug|info|warn|error`（默认 `info`）。
- `log.SetOutput` 被重定向到 slog，遗留 `log.Printf` 也会进入文件。
- HTTP 中间件（`obs.Middleware`，包裹在 `Server.Handler()` 最外层）：
  - 请求头 `X-Request-Id`：客户端提供则沿用，否则生成 8 位 hex 并写入响应头。
  - 记录字段：`requestId, method, path, status, durationMs, bytes, remoteIp`。
  - `LOG_HTTP=api`（默认）：仅记录 `/api/*`；`/api/health`、`/metrics`、静态资源默认不记
    （debug 级别可记）；`LOG_HTTP=all` 记录全部；`LOG_HTTP=off` 关闭请求日志。
  - 慢请求（> 1s）与 4xx 用 WARN 级别；5xx 用 ERROR 级别。
- 指标采集：除 `/metrics` 自身外，所有请求都会计入 Prometheus 指标。
- `GET /api/system/logs` 从当前活动日志文件尾部读取最近 N 行（≤500），支持按级别过滤。

## 4. 指标 `/metrics`（Prometheus 文本格式，零新依赖）

- `GET /metrics`（同时暴露 `GET /api/metrics`），`Content-Type: text/plain; version=0.0.4; charset=utf-8`。
- `METRICS_DISABLED=1` 关闭（返回 404）；`METRICS_TOKEN=<token>` 时要求 `Authorization: Bearer <token>`（否则 401）。
- `/metrics` 位于 `/api/` 之外，W1 鉴权合并后仍可直接抓取；如需保护请设置 `METRICS_TOKEN`。

指标清单（前缀 `nebula_`）：

| 指标 | 类型 | 标签 | 说明 |
| --- | --- | --- | --- |
| `nebula_http_requests_total` | counter | `method, group, status` | `group` 为路径第一段（`/api/<group>`；`/metrics`、`static`、`ws`） |
| `nebula_http_request_duration_seconds` | histogram | `le`（0.05/0.1/0.25/0.5/1/2.5/5/10/+Inf） | `_bucket`、`_sum`、`_count` |
| `nebula_http_response_bytes_total` | counter | — | 响应字节总数 |
| `nebula_terminal_sessions_active` | gauge | — | 活动 WebSocket 终端会话数（wsHub） |
| `nebula_ssh_pool_open` | gauge | — | 连接池空闲连接数 |
| `nebula_ssh_pool_hits_total` | counter | — | 命中复用次数 |
| `nebula_ssh_pool_misses_total` | counter | — | 未命中（新建 Dial）次数 |
| `nebula_ssh_pool_created_total` | counter | — | 池创建连接数 |
| `nebula_ssh_pool_closed_total` | counter | — | 池关闭连接数 |
| `nebula_ssh_pool_evicted_total` | counter | — | 健康探测失败/空闲超时被剔除数 |
| `nebula_ssh_operations_total` | counter | `op` | `dial, exec, sftp, shell, pool_reuse` |
| `nebula_sftp_operations_total` | counter | `op` | 如 `list` |
| `nebula_forwards_running` | gauge | — | 运行中的端口转发规则数 |
| `nebula_db_size_bytes` | gauge | — | `nebula.db` 大小 |
| `nebula_db_wal_size_bytes` | gauge | — | `nebula.db-wal` 大小 |
| `nebula_db_backups_count` | gauge | — | 磁盘备份数量 |
| `nebula_db_last_backup_timestamp_seconds` | gauge | — | 最近备份 Unix 时间戳（有备份时输出） |
| `nebula_uptime_seconds`、`nebula_start_time_seconds` | gauge | — | 运行时长/启动时间 |
| `nebula_go_goroutines` | gauge | — | `runtime.NumGoroutine()` |
| `nebula_go_mem_alloc_bytes` / `nebula_go_mem_sys_bytes` / `nebula_go_mem_heap_inuse_bytes` | gauge | — | `runtime.MemStats` |
| `nebula_go_gc_cycles_total` | counter | — | `MemStats.NumGC` |

示例输出片段：

```
# HELP nebula_http_requests_total Total HTTP requests handled.
# TYPE nebula_http_requests_total counter
nebula_http_requests_total{method="GET",group="hosts",status="200"} 6
nebula_http_request_duration_seconds_bucket{le="0.05"} 12
nebula_http_request_duration_seconds_bucket{le="+Inf"} 14
nebula_http_request_duration_seconds_sum 0.312
nebula_http_request_duration_seconds_count 14
nebula_terminal_sessions_active 0
nebula_ssh_pool_open 1
nebula_ssh_pool_hits_total 2
nebula_db_size_bytes 126976
nebula_uptime_seconds 42
nebula_go_goroutines 31
nebula_go_mem_alloc_bytes 4718592
```

说明：基线未含插件管理器，因此未输出 `nebula_plugins_running`；`obs.SetPluginRunningFunc`
已预留，合并插件系统后可在 `initPlugins` 注入。

## 5. SSH 连接复用（连接池）

`internal/sshpkg/pool.go`：

- `Pool.Get(rec, opts) (*Conn, release func(), error)`：按 `hostId` 取空闲连接 → 先用
  `keepalive@nebula` 全局请求做健康探测（2s 超时）→ 通过则命中（`hits++`）并返回；失败则剔除
  （`evicted++`）并重新 Dial 一次。无空闲连接时 Dial 新建（`misses++`、`created++`）。
- `release()`：连接仍健康且未关闭则放回该 host 的空闲栈；池已关闭或空闲数达到
  `maxIdle`（默认 16）时直接关闭（`closed++`）。同一连接借出期间不会同时借给第二个调用者；
  `x/crypto/ssh` 的 `Client` 支持多 channel 并发，并发调用各自在同一连接上开新 session。
- 后台 reaper 每 15s 清理空闲超过 `idleTimeout`（默认 60s）的连接。
- `Pool.Stats()` 返回 `{open, hits, misses, created, closed, evicted}`；`Pool.CloseAll()` 关闭所有空闲
  连接并停止 reaper；`DefaultPool()` / `CloseAllPools()` 为进程级默认池。
- 观测：每次池操作同步更新 `obs` 中的 `nebula_ssh_pool_*` 指标。

### 5.1 接入范围与安全边界

| 路径 | 是否走池 | 说明 |
| --- | --- | --- |
| `POST /api/dashboard/host-stats`（`dashboard.go`） | ✅ `WithHostSSH` | 高频短 exec |
| `GET|POST /api/install/check`、`GET /api/install/versions`（`install.go`） | ✅ `WithHostSSH` + `installer.CheckToolsOnConn` | 并发工具检测作为共享连接上的多 session |
| `/api/tmux/session`、`/api/tmux/sessions`、`/api/tmux/kill`（`tmux.go`） | ✅ `WithHostSSH` | 短 exec；会话列表刷新复用同一借出连接 |
| `/api/plugins/nginx/api/*`（`internal/nginx/handler.go`） | ✅ `sshpkg.DefaultPool().Get` | 每次请求借还；单测注入的 `Deps.Dial` 仍独立拨号 |
| `GET /api/files/list`（`files.go`） | ✅ `WithHostSSH` + 临时 SFTP channel | 仅列目录；返回前关闭 SFTP channel |
| `/api/files/download|upload|zip`、`mkdir/rename/delete` | ❌ 独立 Dial | 长流/大文件操作持有专用连接，避免长时间占用池连接 |
| `POST /api/hosts/{id}/test`（`sshpkg.TestConnection`） | ❌ 独立 Dial | 连接测试必须验证真实新建连接 |
| 终端 WebSocket（`ws_terminal.go`）、端口转发（`forward_manager.go`）、批量执行（`batch.go`）、安装执行（`install.go` run）、对象存储传输（`storage.go`） | ❌ 独立 Dial | 长连接/可取消/持有到任务结束 |

安全边界：

- 池连接可能已被远端空闲超时断开：`Get` 时先做健康探测，死连接直接剔除并重拨一次；若拨号后
  首次 Exec 仍因传输中断失败，调用方按原有错误处理返回（不会无限重试）。
- 借出的连接在 `release()` 前不共享给其他调用者；单连接上的并发操作依赖 SSH 多 channel。
- 主机凭据变更或删除：池以 `hostId` 为键，凭据更新后旧连接仍指向同一远端账号；删除主机时不会
  自动驱逐池连接（空闲 60s 后自然回收），与转发/终端行为一致。
- 优雅停机 `Shutdown()` 调用 `sshpkg.CloseAllPools()`，借出中的连接在归还时关闭。

## 6. 优雅停机与健壮性

`main.go`：

- 启动顺序：参数解析 → `config.Load` → `checkDataDirWritable`（中文错误提示：不可写/磁盘满）→
  `obs.InitLogger` → `store.Open` → `api.New` → `srv.StartupChecks()`（DB 完整性检查 + 定时备份调度器）
  → 启动 HTTP 服务并打印原格式 banner + `obs` 结构化日志（版本/数据目录/日志/监听地址）。
- 信号处理：`SIGINT`/`SIGTERM` 触发 5s 超时的 `httpSrv.Shutdown` → `srv.Shutdown()` → `db.Close()`
  → `obs.Close()`；收到二次信号立即强制退出（退出码 130）。
- 监听失败退出码 1，同样执行清理。

`api.Server.Shutdown()`（`internal/api/stub_misc.go`）顺序：

1. `wsHub.closeAll()` 关闭终端会话
2. `fwd.stopAll()` 停止端口转发
3. 插件侧车停止（`s.plugins.StopAll()`，合并插件系统后启用；本基线此处为注释挂接点）
4. `storeS.eng.StopScheduler()` 停止对象存储定时任务
5. `sshpkg.CloseAllPools()` 关闭 SSH 池
6. `store.StopBackupScheduler()` 停止备份调度器
7. `s.DB.Checkpoint()` 执行 `PRAGMA wal_checkpoint(TRUNCATE)`
8. 记录 `shutdown complete` 并 `obs.Close()` 刷新/关闭日志文件
9. `db.Close()` 由 `main` 执行

## 7. 共享文件改动点（便于合并）

| 文件 | 改动 |
| --- | --- |
| `cmd/nebula/main.go` | 重写 `main()`：`--version`、数据目录可写检查、`obs.InitLogger`、`srv.StartupChecks()`、5s 超时 + 二次信号强退、退出码 0、启动/关闭日志。（其他 worker 若改 main.go 请合并保留上述步骤） |
| `internal/api/server.go` | `Server` 增加 `New` 中 `s.wireObs(s)`、`WithHostSSH(...)`、`Handler()` 外层包 `obs.Middleware(inner)`（W1/W2 改中间件链时请把安全头放内层、`obs.Middleware` 保持最外层以便记录最终状态码与 `X-Request-Id`）、`routes()` 首行 `s.registerObsRoutes(m)`。**未**引入 `internal/plugins` 引用（由主分支合并时保留 `initPlugins`/`s.plugins` 行）。 |
| `internal/api/stub_misc.go` | `Shutdown()` 重写为上述顺序；合并插件系统时在 fwd 之后加入 `if s.plugins != nil { s.plugins.StopAll() }`。 |
| `internal/api/dashboard.go` | `handleHostStats` 改用 `WithHostSSH`。 |
| `internal/api/files.go` | `handleFilesList` 改用 `WithHostSSH` + 临时 SFTP channel（独立 `filesDial` 保留给下载/上传/zip/mutate）。 |
| `internal/api/install.go` | `handleInstallVersions`、`handleInstallCheck` 改用 `WithHostSSH`（`CheckToolsForHost` 保留未删，新增 `CheckToolsOnConn`）。 |
| `internal/api/tmux.go` | 3 个 handler 改用 `WithHostSSH`，新增 `isTmuxConnErr`。 |
| `internal/installer/platform.go` | 末尾新增 `CheckToolsOnConn(conn, toolIDs)`。 |
| `internal/nginx/handler.go` | `openHost` 默认走 `sshpkg.DefaultPool().Get`（注入 `Deps.Dial` 时仍独立拨号）。 |
| `internal/sshpkg/ssh.go` | `Dial/Exec/SFTP/Shell` 增加 `obs.IncSSHOp(...)` 计数。 |
| `internal/store/store.go` | `Store` 增加 `DataDir` 字段与 `backupMu`，`Open` 填入 `DataDir`。 |
| `components/panels/dashboard/Dashboard.tsx` | 导入 `SystemBackupCard` 并在 `<footer>` 前挂载 `<SystemBackupCard />`（2 处小改动）。 |
| `scripts/verify-core.mjs` | 数据目录断言允许 `logs/`、`backups/` 子目录（仍不允许 JSON 文件、仍扫描明文凭据）。 |
| `components/system/BackupPanel.tsx`（新） | `data-testid`：`system-backup-card`、`btn-backup-now`、`backup-row-<name>`、`btn-backup-restore-<name>`、`btn-backup-delete-<name>`、`btn-backup-download-<name>`、`backup-restore-dialog`、`btn-backup-restore-confirm`、`backup-delete-dialog`、`btn-backup-delete-confirm`、`btn-system-info`、`system-info-dialog`、`system-logs-content`、`btn-system-info-close`。 |

## 8. 环境变量总览

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `BACKUP_INTERVAL_HOURS` | `24` | 距上次备份超过该小时数则备份 |
| `BACKUP_INTERVAL_MINUTES` | `60` | 定时检查间隔分钟；`0` 关闭启动/定时自动备份 |
| `BACKUP_KEEP` | `7` | 自动备份保留份数 |
| `NEBULA_AUTO_RESTORE` | 空 | `1` 时 DB 完整性检查失败自动恢复最近有效备份 |
| `LOG_FORMAT` | `text` | `text` 或 `json` |
| `LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |
| `LOG_MAX_MB` | `20` | 单个日志文件上限（MB） |
| `LOG_MAX_FILES` | `5` | 保留日志文件数（含当前） |
| `LOG_HTTP` | `api` | `off` / `all` / `api` |
| `METRICS_DISABLED` | 空 | `1` 关闭 `/metrics` |
| `METRICS_TOKEN` | 空 | 设置后要求 `Authorization: Bearer <token>` |

## 9. 验证结果

环境：Linux 5.15，Go 1.27.5，Node v24.24.0，本机 sshd（ubuntu + `~/.ssh/id_ed25519`）。

### 9.1 单测 / 静态检查

| 命令 | 结果 |
| --- | --- |
| `go build ./...` | PASS |
| `go vet ./...` | PASS |
| `go test ./internal/obs/` | PASS（日志轮转、tail/level 过滤、JSON 格式、指标计数/输出、中间件 requestId、metrics token/disabled） |
| `go test ./internal/store/` | PASS（含 `backup_test.go`：`VACUUM INTO`、meta、保留策略、恢复往返、非法备份不改库、删除、调度器、LatestValidBackup） |
| `go test ./internal/sshpkg/` | PASS（含 `pool_test.go`：复用、并发共享连接、断线检测重拨、idle evict、maxIdle、CloseAll、dial 错误、默认池） |
| `go test ./internal/...` | PASS（`internal/plugins` 需未跟踪的 `examples/`，来自主 worktree 副本；合并后由主分支提供） |
| `npx tsc --noEmit` | PASS |
| `npm run build:web` | PASS |

### 9.2 `node scripts/verify-stability.mjs` — PASS 17 / FAIL 0

1. 启动日志 `DATA_DIR/logs/nebula.log` 存在且含 `starting NEBULA Console` / `server listening`；启动自动备份创建（`nebula-<ts>.db`，大小 >0）
2. 创建 127.0.0.1 主机 + 2 条快捷命令
3. `POST /api/system/backups` → 201，列表/文件/大小/`policy`（`intervalHours:24, keep:2`）/`lastBackupAt`；`GET .../download` 返回完整 SQLite 字节
4. `GET /api/system/info` 字段齐全，`counts.hosts=1, snippets=2, auditEvents>0`，`dbSizeBytes>0`
5. 再备份 2 次，`BACKUP_KEEP=2` 下旧备份（启动备份与首次手动备份）被清理
6. 删除一条 snippet → 未带 confirm 返回 400 中文提示；不存在备份 404；伪造非法 SQLite 400 中文错误且当前库无损；路径穿越 400
7. `POST /api/system/restore {backup, confirm:true}` → 200，`pre-restore-*.db` 生成，数据恢复（2 条 snippet + 主机），主机凭据仍可解密，审计含 `system` 恢复事件
8. `GET /metrics` 文本格式/Content-Type 正确，含 `nebula_http_requests_total`、`nebula_http_request_duration_seconds_bucket`、`nebula_db_size_bytes`、`nebula_uptime_seconds`、`nebula_go_goroutines`、`nebula_go_mem_alloc_bytes`、`nebula_terminal_sessions_active`、`nebula_ssh_pool_*`；3 次 `/api/hosts` 后 `hosts` 计数 3 → 6
9. `GET /api/system/logs?lines=500` 返回日志，含 HTTP 访问日志与 `requestId=` 及 `/api/hosts` 记录；`level=warn` 仅返回 WARN 行；`lines=9999` 上限 500；`files` 列出 `nebula.log`
10. 连续 3 次 `POST /api/dashboard/host-stats` 均 `ok:true`，`nebula_ssh_pool_hits_total` 0 → 2，`nebula_ssh_operations_total{op="exec"}` 存在
11. `GET /api/install/check?hostId=...&toolIds=tmux` 200（走池）
12. `GET /api/files/list?hostId=...&path=/tmp` 200（走池，entries=1252）
13. 响应头 `X-Request-Id`：自动生成 8hex；客户端提供 `abcd1234` 原样返回
14. `POST /api/system/backups/{name}/delete` 删除 `pre-restore-*`，重复删除 404，非法名 400，审计含删除记录
15. SIGTERM：退出码 0，`nebula.db-wal` 不存在或为 0 字节（已 checkpoint），日志含 `shutdown signal received` / `shutdown started` / `shutdown complete`，进程无残留
16. 重启（`BACKUP_INTERVAL_MINUTES=0`）：2 条 snippet + 1 台主机仍在，`/api/system/info` 正常
17. 二次 SIGTERM 退出码 0，无孤儿进程

### 9.3 `node scripts/verify-stability-ui.mjs` — PASS 6 / FAIL 0

- 仪表盘底部显示「数据备份」卡片（策略 `每 24 小时 · 保留 5 份`、最近备份时间、立即备份按钮）
- 点击「立即备份」→ toast「数据库备份已完成」+ 列表新增一行（含下载/恢复/删除按钮）→ `01-backup-card.png`
- 恢复确认对话框（高度 317px ≤ 720px 上限，显示备份名/大小/pre-restore 提示）→ `02-restore-dialog.png` → 取消
- 系统信息对话框（版本/运行时长/PID/Go 版本/平台/数据库大小/计数/数据目录/日志 17 行，高度在上限内）→ `03-system-info.png` → 关闭
- 窄屏 390×844：无横向溢出（overflow=0），卡片宽 334px，立即备份按钮可见 → `04-mobile.png`
- console error 0 / pageerror 0 / 失败请求 0

截图已逐一查看：卡片与现有仪表盘玻璃拟态风格一致；恢复对话框头部图标为中性边框（避免与 `icon-tile` 背景叠加）；
移动端卡片/按钮换行正常。

### 9.4 回归

| 脚本 | 结果 | 备注 |
| --- | --- | --- |
| `node scripts/verify-core.mjs`（`PORT=3195`） | PASS 28 / 28 | 默认端口 3191 当时被另一并行 worker 的残留进程占用，改用空闲端口验证；`scripts/verify-core.mjs` 已放宽数据目录断言允许 `logs/`、`backups/` 子目录 |
| `node scripts/verify-web.mjs --base-url=http://127.0.0.1:3197` | PASS 22 / 22 | 临时启动本分支构建 |
| `DIALOGS_UI_PORT=3325 DIALOGS_UI_S3_PORT=4571 node scripts/verify-dialogs-ui.mjs` | PASS 15 / 15 | 因 3320 默认端口可能被占用而换端口 |
| `node scripts/verify-nginx.mjs` / `verify-nginx-ui.mjs` | 未运行 | 二者依赖 `internal/plugins/**`（基线缺失），合并插件系统后由协调者统一回归；`internal/nginx` Go 单测 PASS（含注入 Dial 路径） |

## 10. 已知限制与后续

- 连接池未对“主机凭据更新”主动驱逐旧连接，空闲连接 60s 内自然回收；如需立即生效可在
  `handleUpdateHost`/`handleDeleteHost` 后调用按 hostId 的驱逐（当前 `Pool` 未暴露该接口）。
- `nebula_plugins_running` 等插件相关指标待插件系统合并后注入。
- `GET /metrics` 默认无鉴权（位于 `/api/` 外以兼容 W1 鉴权），生产可通过 `METRICS_TOKEN` 或反向代理限制。
