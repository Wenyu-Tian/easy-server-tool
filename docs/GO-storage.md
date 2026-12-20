# 网盘 / 对象存储（Storage）— Go 后端实现

对齐旧 Node 实现（`lib/storage/{common,store,s3,remote,transfer,scheduler}.mjs`、`app/api/storage/**/route.ts`）与前端契约 `lib/storage/types.ts`、`components/panels/storage/*`（前端未改动）。已删除 `internal/api/stub_storage.go`。

## 文件

| 文件 | 说明 |
| --- | --- |
| `internal/store/storage.go` | SQLite 持久化：`storage_connections`（secret 使用 `internal/crypto` AES-256-GCM 加密，`enc:v1:` 前缀）、`storage_backups`、`storage_jobs`（JSON payload，最多保留 100 条） |
| `internal/storage/common.go` | 错误类型与中文翻译（`DescribeError` / `DescribeRemoteError`）、前缀/文件名/远程路径规范化、MIME、Content-Disposition（RFC 5987，中文安全） |
| `internal/storage/s3.go` | `minio-go/v7` 封装：连接测试、Bucket 列表、Delimited 浏览（continuation token 分页）、对象列举、流式上传（≤8MB 单次 PUT，大对象/未知长度自动分片 multipart，可取消并中止上传）、下载流、删除（递归展开目录前缀）、重命名（单对象/目录前缀 Copy+Delete）、预签名 GET |
| `internal/storage/remote.go` | SFTP 远程目录列举（`/remote/list`）与 `mkdir -p` 辅助 |
| `internal/storage/engine.go` | 传输/备份任务引擎（后台 goroutine、进度节流持久化、取消、日志 ≤160 条）与定时备份调度器（每 `STORAGE_SCHEDULER_INTERVAL_MS` 检查到期任务，串行启动） |
| `internal/api/storage.go` | `storageState` / `newStorageState` 及全部 `/api/storage/**` HTTP 处理器（流式 multipart 上传使用 `r.MultipartReader()`，不整读入内存） |
| `scripts/verify-storage.mjs` | 端到端验证脚本（真实 s3rver + 本机 SSH/SFTP） |

## API

### 连接
- `GET /api/storage/connections` → `{ connections: StorageConnectionPublic[] }`（按 name 排序，`hasSecret`，**绝不返回 secretAccessKey**）
- `POST /api/storage/connections` → `201 { connection }`；校验失败 `400 { error, errors }`
- `GET /api/storage/connections/{id}` → `{ connection }`；`PATCH|PUT` 支持 `keepSecret`、切换 provider（重置 `lastStatus` 为 unknown）；`DELETE` → `{ ok, id }`（不级联删除备份，与旧实现一致）
- `POST /api/storage/connections/test`（草稿，可带 `id` 复用已保存密钥）→ `{ ok, latencyMs, buckets?, error? }`
- `POST /api/storage/connections/{id}/test` → `{ ok, latencyMs, buckets?, connection }` 并更新 `lastStatus/lastCheckedAt/lastError`；审计 `test`

模型/默认值：`provider: aws|r2|minio|aliyun|tencent|custom`；默认 region（aws/minio/custom=`us-east-1`，r2=`auto`，aliyun=`oss-cn-hangzhou`，tencent=`ap-guangzhou`）与默认色沿用旧 store；endpoint 无协议自动补 `https://`，AWS 空 endpoint 推导 `https://s3.<region>.amazonaws.com`；`forcePathStyle` 未显式给出时 minio/custom 默认 `true`；bucket 去首尾 `/`，prefix 规范化并拒绝 `..`。审计 `storage`。

### 对象浏览与操作（`/api/storage/connections/{id}/...`）
- `GET /browse?prefix=&continuationToken=&delimiter=/&bucket=&maxKeys=` → `{ connectionId, bucket, prefix, folders:[{prefix,name}], objects:[{key,name,size,lastModified,etag,storageClass}], nextToken?, truncated }`
- `GET /buckets` → `{ buckets, canList, bucket? }`（不允许 ListBuckets 时降级为默认 Bucket）
- `POST /upload?prefix=&bucket=`（multipart `file` 字段，支持多文件/中文名/空文件/大文件分片）→ `{ ok, count, uploaded:[{name,key,size,etag}], failed:[{name,key?,error}] }`；全部失败返回 400；审计 `file-upload`
- `GET /download?key=&bucket=` → 流式响应 + `Content-Disposition: attachment; filename=...; filename*=UTF-8''...`；审计 `file-download`
- `POST /mkdir` `{ prefix, name, bucket? }`（或 `{ key }`，key 以 `/` 结尾）→ `201 { ok, key }`；审计 `mkdir`
- `POST /rename` `{ fromKey, toKey, bucket? }` → `{ ok, fromKey, toKey, copied }`（单对象 Copy+Delete；目录前缀并发 4 拷贝 + 批量删除）；审计 `rename`
- `POST /delete` `{ keys[], recursive?, bucket? }` → `{ ok, deleted, expandedKeys, keys }`（`recursive=true` 时展开 `/` 结尾的目录前缀）；审计 `delete`
- `POST /presign` `{ key, expiresSec?, download?, bucket? }` → `{ url, expiresAt, expiresSec, key, bucket }`（expiresSec 夹紧 60–604800，默认 3600）；审计 `storage`

### 远程主机 ↔ 对象存储
- `GET /api/storage/remote/list?hostId=&path=` → `{ hostId, hostName, path, parent, home?, entries:[{name,path,type,size,mtime}] }`（SFTP，目录优先排序）
- `POST /api/storage/transfer` `{ direction:"to-cloud"|"to-host", connectionId, hostId, remotePath, prefix?, key?, bucket? }` → `202 { job }`
- `GET /api/storage/transfer?limit=20` → `{ jobs }`；`GET /api/storage/transfer/{jobId}` → `{ job }`；`POST .../cancel` → `{ job }`

`TransferJob` 字段与 `lib/storage/types.ts` 完全一致：`id("job_<16hex>")`、`status: queued|running|success|failed|canceled`、`type: transfer|backup`、`direction`、`connectionId/connectionName`、`hostId/hostName`、`remotePath`、`prefix`、`bucket`、`totalBytes`、`transferredBytes`、`totalFiles`、`completedFiles`、`currentItem`（null 或字符串）、`message`、`error?`、`stats:{filesOk,filesFailed,bytesOk}`、`logs:[{ts,level,message}]`、`startedAt?`、`endedAt?`、`createdAt`、`backupId?`。

行为要点：
- `to-cloud`：SFTP 递归扫描（不跟随符号链接，根路径为链接时跟随一次，跳过数量记 warn 日志；上限 10000 文件/32 层），逐文件 `sftp.Open` → `PutStream`（0 字节对象用 `PutObject` 空对象；按扩展名推断 Content-Type）；单文件失败累加 `filesFailed` 并继续，全部结束后若有失败则 job `failed`（`"N 个文件传输失败（成功 M 个）"`）。
- `to-host`：先尝试按单个文件 key `StatObject`，否则按前缀列出对象（跳过 `..`/`.` 不安全相对路径，保留目录标记），逐个 `GetObject` 流式写入远程目标（自动 `mkdir -p` 上级，写入失败/取消时清理半成品文件）。
- 取消：context 取消 + 关闭 SSH 连接与当前 sftp/对象流；运行中任务 `status="canceled"`，排队中任务可直接取消。
- 进度每 250ms 节流持久化到 `storage_jobs`（`payload` 为完整 job JSON，最多 100 条）；`storage_jobs` 中遗留的 `running/queued` 任务在加载时标记为 `failed`（`服务已重启，任务中断`）。
- 结束时写审计 `storage`（`kind: transfer|backup`，含 direction/jobId/connectionId/bucket/prefix/remotePath/files/failed/bytes/status）。

### 定时备份与调度器
- `GET /api/storage/backups` → `{ backups: BackupTask[], scheduler: SchedulerStatus }`
- `POST /api/storage/backups` → `201 { backup }`；`GET/PATCH|PUT/DELETE /api/storage/backups/{id}`；`POST .../run` → `202 { backup, job }`（已在运行 → `409 { error, backup }`；连接/主机/bucket 缺失时标记 `lastStatus=failed` 并返回 400/404 `{ error, backup }`）

`BackupTask` 字段：`id("bkp_<16hex>")`、`name`、`enabled`、`connectionId`、`hostId`、`remotePath`（规范化为绝对 POSIX 路径）、`prefix`、`intervalMinutes`、`lastRunAt?`、`lastStatus: idle|running|success|failed`、`lastMessage`、`nextRunAt?`（停用时为 `null`）、`createdAt`、`updatedAt`。`intervalMinutes` 最小 5，`NEBULA_STORAGE_TEST_MODE=1` 时最小 1，最大 43200；创建或启用/改间隔时 `nextRunAt = now + intervalMinutes`。

调度器：`newStorageState` 时启动后台 goroutine，首次检查在 `min(1500ms, interval)` 后，之后每 `STORAGE_SCHEDULER_INTERVAL_MS`（默认 30000，夹紧 300–3600000）检查 `enabled && nextRunAt <= now && lastStatus != "running"` 的任务；同一时刻只运行一个 backup（其余到期任务在下一个 tick 继续）；完成后更新 `lastRunAt/lastStatus/lastMessage/nextRunAt`（`nextRunAt = 开始时间 + intervalMinutes`，停用时为 null）并写审计 `storage`。
`SchedulerStatus`：`{ intervalMs, startedAt?, lastTickAt, activeBackups, testMode, minIntervalMinutes }`。

## 与旧实现的差异 / 注意

- 旧 Node 的 AWS SDK 使用 `requestChecksumCalculation: WHEN_REQUIRED`；Go 侧统一使用普通 SigV4（`X-Amz-Content-Sha256: UNSAFE/UNSIGNED-PAYLOAD`，由 minio-go 自动处理），大文件分片手动按 8MB 分片（`Core.PutObjectPart`）上传，避免 s3rver（不支持 `aws-chunked` 流式签名）等兼容端点的问题。
- multipart 上传的 Content-Length 由 Go `r.MultipartReader()` 流式解析：≤8MB 的文件在内存中缓冲后单次 PUT；更大的文件先缓冲首片再走分片上传（首片 ≤8MB 内存占用）。
- `Shutdown` 位于 `stub_misc.go`（非本 worker 所有权），未添加 `storeS.stop()`；进程退出时调度器 goroutine 随之结束。`Engine.StopScheduler()` 已提供，供后续需要在 `Shutdown` 中调用时使用。
- 验证脚本启动 s3rver 时带 `NODE_OPTIONS=--openssl-legacy-provider`：Node 24 默认 OpenSSL 3 移除了 DES，而 s3rver 3.7.1 的分页 continuation token 使用 DES 加密，否则带 `max-keys` 截断的 listing 会返回 500。

## 验证

```sh
node scripts/verify-storage.mjs            # 自动 go build -o /tmp/nebula-s 并启动 s3rver + 服务
node scripts/verify-storage.mjs --no-build # 复用现有 /tmp/nebula-s
```

实测结果：**61 PASS / 0 FAIL**。覆盖：

1. 连接创建（custom/http://127.0.0.1:4568，S3RVER 凭据）→ 列表不泄露 secret 且 DB 内为 `enc:v1:` 密文 → PATCH keepSecret → 草稿测试与已保存连接测试（`lastStatus=online`）→ `/buckets`。
2. 多文件/中文名 multipart 上传 → browse 可见 → download 内容与 Content-Disposition 校验 → presign URL 直接 GET 成功。
3. mkdir → 子目录上传 → 单对象 rename → 目录前缀 rename → browse 分页（truncated + nextToken 重组）→ 递归 delete。
4. `/remote/list` 列表与不存在路径 404 → `to-cloud`（3 文件+子目录，符号链接跳过并记 warn）→ 桶内对象核对 → `to-host` 下载到 `/tmp/nebula-s-dst` 逐字节一致 → 失败任务（路径不存在）→ 活动任务取消（canceled）。
5. 备份 intervalMinutes 校验（测试模式最小 1）→ 创建（`nextRunAt`）→ `GET /backups` 含 scheduler（intervalMs=500, testMode）→ `POST /run` 立即运行并轮询 job success → 备份对象存在 → backup 状态/lastMessage/nextRunAt 更新 → PATCH 停用/启用 → 直接改写测试库 `next_run_at` 验证调度器自动触发并完成。
6. 审计含 `storage`、`file-upload`、`file-download`、`mkdir`、`rename`、`delete`、`test` 事件；最后清理备份/连接/主机、桶数据、临时目录并杀掉 s3rver 与服务进程。
