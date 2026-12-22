# NEBULA Deploy v1 运维与扩展能力（packages: ops）

> 本文记录 CONTRACT §14 v1「应用配额与磁盘监控、批量应用/项目、Webhook 事件」与统一维护任务调度的后端实现（API / 表 / 事件 / 环境变量）。
> 代码集中在 `internal/nebulaedeploy/ops_*.go`，对主线共用文件仅做最小挂接；验证脚本 `scripts/verify-deploy-ops.mjs`（默认端口 3225）。

## 1. 新增数据表（`nd_*`，由 `ops_schema.go` 幂等追加到 `ndSchemaStmts`，schemaVersion 保持 1）

| 表 | 用途 |
| --- | --- |
| `nd_projects(id,user,name,description,created_at,updated_at,deleted_at)` | 项目分组（`prj_...`，`UNIQUE(user,name)`）；旧应用按 `project_id` 自动物化为默认项目（项目名=应用名） |
| `nd_events(id,type,app_id,payload_json,created_at)` | 事件日志（所有经 `App.event` 发出的事件，脱敏后落库） |
| `nd_webhooks(id,user,name,url,events_json,secret_enc,secret_hint,timeout_ms,max_attempts,retry_base_ms,enabled,allow_private,created_at,updated_at,deleted_at)` | Webhook 订阅；secret 用宿主 `enc:v1:` AES-GCM 加密，仅存 `secret_hint`（后 4 位） |
| `nd_webhook_deliveries(...)` | 投递日志：状态 `pending/retrying/sending/success/failed`、`attempts/max_attempts`、`last_status_code/last_error`、`response_body`、`next_attempt_at`、`duration_ms`、`signature` |
| `nd_usage_samples(...)` | 指标采样：宿主级（`app_id=''`，仅磁盘字段）+ 每应用分项（releases/data/backups/logs/db/total）、磁盘总量/已用/剩余/百分比、`over_quota`、`quota_json` |
| `nd_maintenance_runs(...)` | 维护任务运行历史：`task/trigger(schedule|manual)/status/started_at/finished_at/duration_ms/result_json/error` |

运维设置存 `nd_settings["ops.settings"]`（`GET/PATCH /console/ops-settings`）：
`diskWarnPercent`(90)、`minFreeDiskMb`(512)、`metricsIntervalSec`(60)、`defaultDiskMb`(2048)、`defaultMemoryMb`(512)、`defaultCpu`(1)、`defaultPids`(128)、`webhookAllowPrivate`(false)、`webhookTimeoutMs`(5000)、`webhookMaxAttempts`(4)、`webhookRetryBaseMs`(500)、`tmpMaxAgeHours`(24)、`dailyBackupHour`(3)、`certRenewHour`(3)、`certRenewDays`(30)。

## 2. 配额与磁盘监控 API

用量分项：`releasesBytes`、`dataBytes`、`backupsBytes`、`logsBytes`、`dbBytes`（绑定托管库 `databases/<db>/data` 实际大小）、`totalBytes`；配额 `quota`（有效值=应用覆盖值或 ops 默认值）、`limitBytes=diskMb<<20`、`usagePercent`、`overQuota`、`over:["disk"|"database"]`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/console/usage` | `{server:{path,totalBytes,usedBytes,freeBytes,usedPercent,diskWarnPercent,minFreeDiskMb,low}, apps:[Usage], items, totals, overQuota:[appId], sampledAt}`；`?history=1&appId=` 附带采样历史 |
| GET | `/console/apps/{appId}/usage`（别名 `/console/usage/apps/{appId}`） | 单应用分项 + `server` |
| GET | `/console/usage/history?appId=&limit=` | `nd_usage_samples` 历史 |
| GET | `/console/apps/{appId}/quota` | `{quota(有效), configured(应用覆盖), defaults, usage}` |
| PUT/PATCH | `/console/apps/{appId}/quota` | body `{diskMb?,memoryMb?,cpu?,pids?}`（也接受 `{quota:{...}}`）；校验范围 diskMb 1–1048576、memoryMb 32–1048576、cpu 0.05–256、pids 8–65536；审计 `update_quota`；若当前已超限会立即触发 `quota.exceeded` |
| GET | `/console/ops-settings` / PATCH 同路径 | 运维设置读取/局部更新（未知字段 400 `ND_E_VALIDATION`） |
| GET | `/agent/apps/{appId}/usage` | Agent（需 app 作用域）；`GET /agent/apps/{appId}/quota`；`GET /agent/usage`（按令牌作用域过滤） |
| — | `GET /agent/apps/{appId}/status`（MCP `app_status`） | 顶层新增 `usage`；`app.quota` 保留 |

**发布前配额拦截**（`engine.go` 在解包校验后、写入 `releases/vN` 前调用 `checkDeployQuota`）：
- 产物 `runtime.resources.memoryMb/cpu/pids` 超过应用配额 → HTTP 422 `ND_E_QUOTA`，`details.resource=memory|cpu|pids`，附 `requested*/limit*` 与 `hint`；
- 应用磁盘预估 `usage.totalBytes + 新版本大小 > diskMb` → 422 `ND_E_QUOTA`，`details.resource=disk`，附 `usageBytes/newReleaseBytes/projectedBytes/limitBytes/limitMb/usage`；
- 系统磁盘剩余 `< minFreeDiskMb` → 422 `ND_E_QUOTA`，`details.resource=systemDisk`，附 `freeBytes/minFreeDiskMb/disk`；
- 每次拦截记录审计 `quota_exceeded`（ok=false）并发出 `quota.exceeded` 事件（`source:"deploy"`）；旧版本不受影响继续服务。
- 监控任务发现超限时按 1 小时节流发出 `quota.exceeded`（`source:"monitor"`，app 磁盘 / database 独立 `quota_mb` 超限）；磁盘达到 `diskWarnPercent` 或剩余低于 `minFreeDiskMb` → `disk.low` 事件 + `disk_low` 审计（阈值变化会重新告警）。

## 3. 项目与批量 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/console/projects` | `{items:[{id,projectId,name,description,appCount,statusCounts,createdAt,updatedAt}], total}`；自动物化旧应用默认项目 |
| POST | `/console/projects` | `{name, description?}` → 201；重名 409 `ND_E_PROJECT_NAME_TAKEN`；非法名 400 `ND_E_VALIDATION` |
| GET | `/console/projects/{projectId}` | 项目详情 + `apps` + 聚合 `usage` |
| PATCH | `/console/projects/{projectId}` | 改名/描述 |
| DELETE | `/console/projects/{projectId}` | 仅空项目可删，否则 409 `ND_E_VALIDATION` |
| GET | `/console/projects/{projectId}/apps` | 项目下应用摘要 |
| GET | `/console/apps?projectId=`（或 `?project=`，支持项目 ID 或名称） | 按项目筛选；`appSummary` 新增 `projectName/quota/dataSizeBytes` |
| GET | `/agent/apps?projectId=` | Agent 按项目筛选（仍受令牌作用域约束） |
| POST | `/console/apps` | 新增 `projectId` / `projectName`（不存在 `projectId` → 404 `ND_E_NOT_FOUND`；`projectName` 不存在则自动创建） |
| POST | `/agent/apps/resolve` | `projectId` 非空时校验项目存在（404 `ND_E_NOT_FOUND`）；新应用无项目时自动物化默认项目 |
| POST | `/console/projects/{projectId}/deploy` | 批量发布，逐项结果 `{ok, projectId, total, succeeded, failed, results:[{appId,name,ok,status,version,deployId,url,tempUrl,error?,errorCode?,message?}], items}`；HTTP 200（`ok = failed==0`） |
| GET/POST | `/console/projects/{projectId}/status` | 逐应用状态 `{appId,name,status,currentVersion,previousVersion,url,tempUrl,port,health,lastDeploy,quota,usage,databases?,domains?,ok}`；POST 可传 `{appIds?}` 过滤 |
| POST | `/console/projects/{projectId}/rollback` | body `{toVersion?, reason?, appIds?}`（`toVersion` 缺省每应用上一版本），逐项结果；`ok = failed==0` |

批量发布入口（两种）：
1. JSON：`{items:[{appId, bundle, packageBase64, force?, snapshot?}]}`（`bundle` 可为 JSON 字符串或对象）；
2. `multipart/form-data`：字段 `apps`（或 `manifest`）为 JSON 数组 `[{appId, bundle}]`，文件字段名 `package:<appId>`（或 `<appId>`）。

逐项错误示例：未知应用 `ND_E_APP_NOT_FOUND`、跨项目 `ND_E_VALIDATION`、bundleId 不符 `ND_E_BUNDLE_HASH_MISMATCH`、非法 base64 `ND_E_VALIDATION`、配额超限 `ND_E_QUOTA`；单项失败不影响其余项，未成功的应用保持原版本运行。

## 4. Webhook 事件

事件类型（订阅可写 `"*"` 或以下任一，未知类型 400）：`deploy.succeeded`、`deploy.failed`、`deploy.rolled_back`、`rolled_back`、`recover`、`db.backup.failed`、`domain.active`、`quota.exceeded`、`confirmation.pending`、`disk.low`、`app.created`、`maintenance.failed`、`webhook.test`。`rolled_back` 与 `deploy.rolled_back` 互为别名；宿主事件 `deploy.confirm.pending` 对外归一为 `confirmation.pending`。

触发点（均经 `App.event`，改动最小）：
- `deploy.succeeded`：`Deploy` 成功切换后；
- `deploy.failed`（所有失败 stage，含健康检查/迁移/启动）与 `deploy.rolled_back`（存在旧版本且自动回滚时）在 `Deploy.tFail`；
- `rolled_back`：`RollbackTo`/`activateExisting(kind=rollback)` 成功回滚后；
- `recover`：`executeRecover` 完成（二次确认执行）后；
- `confirmation.pending`：待确认创建（原 `deploy.confirm.pending`）；
- `domain.active`：`advanceDomain` 首次进入 active 与 `renewExpiringDomains`/`cert_renew` 续期成功；
- `db.backup.failed`：`backupDatabase` 底层 Dump 失败（每日/手动/发布前快照共用路径）；
- `quota.exceeded`：发布配额拦截 + 监控发现超限 + 配额调低后已超限；
- `disk.low`：`metrics_sample` 触发磁盘阈值告警；
- `maintenance.failed`：维护任务 panic/返回错误。

投递协议：
- 请求：`POST <url>`，`Content-Type: application/json`，body 为事件信封 `{"id":"evt_...","type":"...","createdAt":"...","serverId":"srv_...","data":{...脱敏 payload}}`；
- 请求头：`X-Nebula-Event`、`X-Nebula-Delivery`（投递 ID）、`X-Nebula-Event-Id`、`X-Nebula-Timestamp`（unix 秒）、`X-Nebula-Signature: sha256=<hex(HMAC-SHA256(secret, rawBody))>`、`User-Agent: nebula-deploy-webhook/1.0`；
- 成功判定 HTTP 2xx；失败按指数退避重试：`delay = retryBaseMs * 2^(attempts-1)`（上限 5 分钟），直到 `maxAttempts`（默认 4 次 = 首次 + 3 重试）；
- 每次投递落 `nd_webhook_deliveries`；`attempts` 达到 `maxAttempts` 仍失败 → `status=failed`（`lastError`/`lastStatusCode` 记录最后结果）。

SSRF 基础防护：
- 仅允许 `http/https`，禁止 URL 内嵌用户名/密码；创建与每次投递前解析主机并拒绝环回、RFC1918 私网、CGNAT `100.64/10`、link-local/云元数据 `169.254.0.0/16`、未指定地址、组播、IPv6 ULA/link-local 等；拦截 `localhost/.local/metadata.google.internal`；
- 建立连接时由自定义 `DialContext` 重新解析并校验实际连接 IP（防 DNS rebinding）；不读取环境变量代理（`Proxy=nil`）；重定向最多 3 次且每跳重新校验；
- 可配置放行内网回环：订阅 `allowPrivate:true`，或全局 `PATCH /console/ops-settings {"webhookAllowPrivate":true}`（即使放行也始终禁止 link-local 元数据/未指定/组播地址）。

Console API：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/console/webhooks` | `{items:[{id,name,url,events,enabled,allowPrivate,timeoutMs,maxAttempts,retryBaseMs,hasSecret,secretHint,lastDelivery,lastStatus,stats:{total,success,failed,pending}}], total, supportedEvents}`（永不返回 secret） |
| POST | `/console/webhooks` | `{name,url,events?,secret?,timeoutMs?,maxAttempts?,retryBaseMs?,enabled?,allowPrivate?}` → 201 `{ok, webhook, secret, secretGenerated?}`；`secret` 仅本次响应返回一次（未传则生成 `whsec_...`），至少 8 字符；DB 仅存 `enc:v1:` 密文 |
| GET | `/console/webhooks/{id}` | 详情 + 最近 20 条投递 |
| PATCH | `/console/webhooks/{id}` | 修改 `name/url/events/timeoutMs/maxAttempts/retryBaseMs/enabled/allowPrivate`；`secret` 或 `rotateSecret:true` 重置密钥并只在本次响应返回一次新明文 |
| DELETE | `/console/webhooks/{id}` | 软删除（404 后续） |
| POST | `/console/webhooks/{id}/test` | 入队一条 `webhook.test`（走与真实事件相同的重试管道，异步），返回 `{ok, queued:true, deliveryId, delivery}` |
| GET | `/console/webhooks/{id}/deliveries`（或 `/console/webhooks/deliveries?webhookId=&status=&limit=`） | 投递日志（`responseBody` 截断 512 字符；不含 secret/请求体） |
| GET | `/console/events?type=&limit=` | `nd_events` 事件日志 |

## 5. 统一维护任务调度器

`App.maintenanceLoop`（`app.go`）现在委托 `startOpsLoops`（`ops_maintenance.go`）：启动统一 `MaintenanceScheduler`（每个 tick 串行检查到期任务）与 `webhookLoop`（投递/重试 worker；按最近 `next_attempt_at` 自适应休眠，最长 5 秒）。

注册任务（`maintenanceTaskDefs`）：

| 任务 | 调度 | 行为 |
| --- | --- | --- |
| `confirm_expiry` | 每 60s | 过期待确认归档为 `expired` |
| `metrics_sample` | 每 `metricsIntervalSec`（默认 60s） | 采样宿主磁盘 + 每应用用量写入 `nd_usage_samples`、汇总 per-app 磁盘告警、`quota.exceeded`/`disk.low` 事件与审计；回填 `nd_apps.data_size_bytes`/`nd_databases.size_bytes` |
| `upload_tmp_cleanup` | 启动时 + 每 3600s | 清理 `/var/lib/nebula/deploy/tmp` 下修改时间早于 `tmpMaxAgeHours` 的条目，保留新条目 |
| `backup_cleanup` | 启动时 + 每 3600s | 按 `Settings` 保留策略清理 `pre-deploy`/`pre-recover` 快照与过期数据库备份（`gcSnapshotsAndBackups`） |
| `daily_backup` | 每日 `dailyBackupHour`（默认 03:00 本地时间） | 托管库每日备份（同日已有 `kind='daily'` 记录则跳过 → 幂等） |
| `cert_renew` | 每日 `certRenewHour`（默认 03:00） | `cert_expires_at < now + certRenewDays`（默认 30 天）→ `renewing` → `Renew` → `active`；失败置 `issue_error` 并发 `domain.renew.failed`；成功发 `domain.active(renewed:true)` |

调度与并发保护：
- 每个 tick（`NEBULA_DEPLOY_MAINT_TICK_MS`，默认 1000ms，最小 50ms；首个 tick 立即执行）计算到期：interval 任务首次启动即执行，之后距上次开始 ≥ interval（失败任务重试间隔为 `min(interval, 5min)` 且 ≥10s）；daily 任务仅在本地时间 `hour` 对应小时内且当日（本地日期）尚未运行过时执行一次；
- 运行前双重占用：进程内 `taskRunning` 非阻塞占用 + DB 租约 `nd_settings["maint.lock.<task>"]`（`{owner,expiresAt}`，租约 `NEBULA_DEPLOY_MAINT_LEASE_SEC` 默认 900s，事务内检查并 upsert），已占用则本次 `status:"skipped", skipped:true, reason:"already_running"`（不落 run 记录），结束后删除租约；
- 每次实际运行写入 `nd_maintenance_runs`（`mnt_...`，`running → ok|failed`）并写审计 `maintenance_run`；任务 panic 被捕获为 failed 并发 `maintenance.failed`；
- 测试专用环境变量：`NEBULA_DEPLOY_MAINT_TEST_DELAY_MS` 仅让 `upload_tmp_cleanup` 延迟（用于验证并发保护）；`NEBULA_DEPLOY_MAINT_TICK_MS`/`NEBULA_DEPLOY_MAINT_LEASE_SEC` 可调。

Console API：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/console/maintenance` | `{scheduler:{running,startedAt,tickMs,tickCount,lastTickAt}, tasks:[{name,description,kind,schedule,intervalSec?/hour?,timeoutSec,registered,running,nextRunAt,lastRunAt?,lastStatus?,runCount,failCount}], total, controller:"MaintenanceScheduler"}` |
| POST | `/console/maintenance/run` | body `{tasks?:[name...], force?}`；空 `tasks` = 全部 6 个任务；未知任务 400 `ND_E_VALIDATION`（`details.unknown/available`）；返回 `{ok, results:[{id,task,trigger:"manual",status:"ok|failed|skipped",ok,skipped,reason?,durationMs,result,error?}], items, total, succeeded, failed, skipped}`；`ok = failed==0` |
| GET | `/console/maintenance/runs?task=&limit=` | 运行历史 |

## 6. 环境变量（本包新增）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `NEBULA_DEPLOY_MAINT_TICK_MS` | `1000` | 调度器 tick（最小 50） |
| `NEBULA_DEPLOY_MAINT_LEASE_SEC` | `900` | DB 任务租约时长（最小 10） |
| `NEBULA_DEPLOY_MAINT_TEST_DELAY_MS` | `0` | 仅测试：`upload_tmp_cleanup` 延迟毫秒 |
| `NEBULA_DEPLOY_DISK_WARN_PERCENT` / `NEBULA_DEPLOY_MIN_FREE_DISK_MB` / `NEBULA_DEPLOY_METRICS_INTERVAL_SEC` | — | 覆盖 ops 默认阈值/采样间隔 |

## 7. 对主线共用文件的最小改动（cherry-pick 注意）

- `internal/nebulaedeploy/app.go`：`maintenanceLoop` 改为委托 `startOpsLoops`；`event()` 增加 webhook 发布（无订阅时只做一次 `nd_events` 插入）。
- `internal/nebulaedeploy/engine.go`：Deploy 解包校验后增加 `checkDeployQuota`；`tFail`/成功分支/`activateExisting`/`executeRecover` 增加事件发送；`dailyBackups` 去掉末尾 `renewExpiringDomains`（改由独立 `cert_renew` 任务负责）。
- `internal/nebulaedeploy/domain.go`：`advanceDomain` 与 `renewExpiringDomains` 在进入/续期成功 active 时发出 `domain.active`。
- `internal/nebulaedeploy/dbmgr.go`：`backupDatabase` Dump 失败时发出 `db.backup.failed` + 审计。
- `internal/nebulaedeploy/api_console.go`：`registerConsole` 末尾 `registerConsoleOps`；`handleConsoleListApps` 支持 `projectId/project` 筛选；`handleConsoleCreateApp` 支持 `projectId/projectName`；`handleConsoleAppDetail` 响应增加 `usage/projectName`。
- `internal/nebulaedeploy/api_agent.go`：`registerAgent` 末尾 `registerAgentOps`；`appSummary` 增加 `projectName/quota/dataSizeBytes`；`handleAgentResolve` 校验 `projectId` 并在新建无项目应用时物化默认项目；`handleAgentListApps` 支持 `projectId` 筛选。
- `internal/nebulaedeploy/api_mcp.go`：`buildAppStatus` 返回顶层 `usage`（MCP 工具数量保持 18 不变）。
- `scripts/verify-all.mjs`：`KNOWN`/`ORDER` 登记 `deploy-ops`。

## 8. 已知限制

- 配额/磁盘拦截仅在发布入口与监控采样时评估，不主动暂停已运行进程；CPU/内存配额在下次发布（`resolveResources` → Runtime `StartRequest.Resources`）时生效。
- Agent REST 只提供用量读取（`GET /agent/apps/{id}/usage|quota`、`GET /agent/usage`）；修改配额仅 Console 提供（`PUT/PATCH /console/apps/{id}/quota`），未新增 MCP 工具（保持 18 工具断言）。
- Webhook 事件日志与投递日志未做自动保留清理（仅按 limit 查询）；订阅创建/修改审计不记录 secret。
- 项目删除仅支持空项目；批量 deploy 目前为顺序执行（每应用内部仍由 `appLock` 串行化，整体不并发）；批量发布不支持直接引用服务器已上传的分段上传 ID（由调用方给出 bundle/package）。
- `db.backup.failed` / `domain.active` / `quota.exceeded` 等通过真实业务路径触发；`recover` 事件钩子已接入 `executeRecover`，但 verify 脚本通过待确认创建验证 `confirmation.pending`，未额外跑完整 recover 流程。
- Windows 下 `statDisk` 为占位实现（返回 0，不告警）；Linux/Unix 使用 `syscall.Statfs`。
