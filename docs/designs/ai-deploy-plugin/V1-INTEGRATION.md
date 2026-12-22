# NEBULA Deploy v1 并行包集成指南（V1-INTEGRATION）

> 面向主线维护者：本轮（v1）由 10 个并行工作包在同一基线（`ubuntu/terminal-console` @ `8ea3b8f`，MVP）上各自独立开发，最终需要合回主线。
> 本文给出**建议合并顺序**、**各包改动的共用文件**、**已知冲突点与消解建议**，以及合并后验收方式。
> 契约增量接口清单见 [`CONTRACT.md`](./CONTRACT.md) 末尾「v1 实现状态与增量接口清单」；总验收脚本 `scripts/verify-deploy-v1.mjs`（本包 `dp-qa-docs`）在主线合并完所有分支后应直接 PASS（无 FAIL、无 SKIP）。

## 0. 分支一览

| 包 | 分支 | 交付内容 | 主要新增文件（`internal/nebulaedeploy/` 除注明外） |
| --- | --- | --- | --- |
| docker-real | `ubuntu/dp-docker-real` | 真实 Docker 运行时、镜像表/缓存/拉取/离线 load、systemd unit 生成函数 | `runtime_docker.go`、`runtime_systemd.go`、`runtime_images.go`、`api_images.go`、`runtime_*_test.go`；`scripts/verify-deploy-docker.mjs` |
| proxy-cert | `ubuntu/dp-proxy-cert` | 真实 nginx 站点/临时网关/ACME/80→443、certbot provider、DNS/自动 IP、证书续期 | `proxy_nginx.go`、`certs.go`、`dns.go`、`api_proxy.go`、`certgen.go`、`proxy_cert_test.go`；`scripts/verify-deploy-proxy.mjs` |
| db-real | `ubuntu/dp-db-real` | 真实 Docker 托管库、外部库完整管理、每日备份/保留策略、告警/统一 manifest | `db_api.go`、`db_ext.go`、`db_manifest.go`、`db_policy.go`、`db_sqlite.go`、`db_stats.go`、`db_v1_test.go`；`scripts/verify-deploy-db.mjs` |
| upload | `ubuntu/dp-upload` | 分段/断点上传、产物去重缓存、按 uploadId 发布、CLI 上传器 | `upload.go`、`diskspace_unix.go`、`diskspace_other.go`、`cli/upload.go`；`scripts/verify-deploy-upload.mjs` |
| migrate | `ubuntu/dp-migrate` | 事务化迁移 runner、dry-run/plan/历史、快照 meta/保留、完整 recover、崩溃收敛 | `migrate.go`、`migrate_db.go`、`api_migrate.go`、`deploy_plan.go`、`recovery.go`、`snapshot.go`、`migrate_test.go`、`cli/migrate.go`；`scripts/verify-deploy-migrate.mjs` |
| ops | `ubuntu/dp-ops` | 配额/磁盘监控、项目与批量发布、Webhook、统一维护调度器 | `ops_usage.go`、`ops_projects.go`、`ops_webhooks.go`、`ops_maintenance.go`、`ops_routes.go`、`ops_schema.go`、`ops_settings.go`、`ops_state.go`、`ops_disk_*.go`、`ops_unit_test.go`；`scripts/verify-deploy-ops.mjs`、`docs/GO-nebula-deploy-ops.md` |
| realtime | `ubuntu/dp-realtime` | SSE 部署事件/待确认推送、版本列表/预热/指定版本回滚/并发互斥、令牌 actions 作用域与轮换 | `events.go`、`realtime_routes.go`、`versions.go`、`token_v2.go`、`realtime_unit_test.go`；`scripts/verify-deploy-realtime.mjs` |
| frontend | `ubuntu/dp-frontend` | DeployPanel v1（8 页签 + 运维/实时日志/预热/轮换/安装引导） | `components/panels/deploy/*.tsx`、`lib/panels/deploy/*.ts`、`docs/screenshots/deploy/v1/`；`scripts/verify-deploy-ui-v1.mjs` |
| cli-mcp | `ubuntu/dp-cli-mcp` | CLI 子命令 v1（versions/preheat/images/migrate/snapshots/token/webhook/batch/domain/logs --follow/db external…）、本地 MCP 工具补全、Skill、安装脚本 | `cli/commands_v1.go`、`cli/detect_db.go`、`cli/errors.go`、`cli/ziputil.go`、`cli/detect_db_test.go`、`packaging/deploy/**`、`scripts/install-deploy-ai.sh`、`scripts/install-linux.sh`、`scripts/verify-deploy-cli-v1.mjs` |
| qa-docs（本包） | `ubuntu/dp-qa-docs` | 总验收脚本、文档、本集成指南 | `scripts/verify-deploy-v1.mjs`、`docs/GO-nebula-deploy.md`（追加）、`docs/designs/ai-deploy-plugin/CONTRACT.md`（追加）、`docs/designs/ai-deploy-plugin/V1-INTEGRATION.md`、`docs/manual/21-nebula-deploy.md`、`mkdocs.yml`、`docs/manual/README.md`、`docs/index.md`、`README.md` |

> 每个分支**单独**合并到基线（`8ea3b8f`）时均为干净合并（已实测：ops / db-real / upload / docker-real / proxy-cert / realtime / migrate / frontend）；冲突全部来自**多个包同时改同一批共用文件**。

## 1. 建议合并顺序

按「核心引擎/数据模型改动越大越先合，附属能力后合，前端/CLI/文档最后」的原则，推荐：

1. **`dp-migrate`** —— 改写 `engine.go` 的发布主流程（`runBundleMigrations`/`dryRunDeploy`/`recover`/`reconcileInterrupted`）、`models.go`（`MigrationResult`/`Snapshot`/`DeployInput.DryRun` 等）、`dbmgr.go`（`RunMigration`）、`store.go`。
2. **`dp-db-real`** —— 大幅重写 `dbmgr.go`、`dbquery.go`、`engine.go`（`ensureAppDatabases` 外部库注入、发布前快照 dump、`backupDatabase(label)` 签名）、`models.go`（`Backup.Label`、`Settings` 新增 `BackupSchedule/ExternalDailyBackups/PostgresImage/MysqlImage`）、`schema.go`（`ensureDBSchema`）、`api_console.go`/`api_agent.go`。
3. **`dp-upload`** —— 改 `bundle.go`（解包加固/抽取）、`engine.go`（`DeployInput.ArtifactSHA`、`recordArtifactUse`）、`api_agent.go`（deploy 接受 JSON `{uploadId|artifactId}`）、`api_console.go`、`cli/commands.go`、`cli/pack.go`。
4. **`dp-docker-real`** —— 从 `runtime.go` 移出 docker/systemd 实现到 `runtime_docker.go`/`runtime_systemd.go`（`runtime.go` 只剩接口/选择/fake，删除约 400 行），`models.go`（`Settings.Images`）、`store.go`（设置解析）、`api_console.go`/`api_agent.go`（`registerImageRoutes`）、`cmd/nebula/main.go`（`images` 子命令）、`engine.go`。
5. **`dp-proxy-cert`** —— 重写 `proxy.go`（fake 路由表 + 选择逻辑；nginx 实现移到 `proxy_nginx.go`）、`domain.go`（状态机 `verifying/issuing/active/renewing/issue_error`、www 同证书、续期）、`certs.go`/`dns.go`/`certgen.go`、`schema.go`（`nd_domains.www/cert_serial/cert_issuer` + `ensureTableColumn`）、`models.go`（`Domain.WWW/CertSerial/CertIssuer`、`Settings.DNSCheckMode`）、`api_console.go`（`/console/proxy/*`、`/console/domains/renew|recheck`）、`app.go`（启动 resync）、`docs/GO-nebula-deploy.md` §7/§12/§13。
6. **`dp-realtime`** —— 新增 `events.go`/`versions.go`/`token_v2.go`/`realtime_routes.go`，改 `auth.go`（`CreateTokenInput.Actions`）、`models.go`（`TokenScopes.Actions`、`Settings.VersionRetentionCount`）、`engine.go`（`stageTracker` 发事件、`in.Wait`/`ND_E_DEPLOY_BUSY`、回滚清理/版本剪枝）、`runtime.go`（`StartRequest.PreviewID`）、`proxy.go`（`fakeProxy.previews` + `SetPreviewRoute/RemovePreview` + `nginxProxy` no-op）、`domain.go`（`emitDomain`）、`api_console.go`（versions 改用 `buildVersionsView`、tokens 列表字段、`allowExternalMigrations` 等）、`api_agent.go`（`requireScope` 等）、`api_mcp.go`、`dbmgr.go`（域名/库事件）。
7. **`dp-ops`** —— 新增 `ops_*`，改 `app.go`（`maintenanceLoop` → `startOpsLoops`、`event()` 加 webhook 发布）、`engine.go`（`checkDeployQuota` + `deploy.*`/`rolled_back`/`recover` 事件）、`dbmgr.go`（备份失败事件）、`domain.go`（`domain.active`）、`api_console.go`/`api_agent.go`/`api_mcp.go`、`scripts/verify-all.mjs`。
8. **`dp-frontend`** —— 前端组件与 `lib/panels/deploy/*`、截图；不碰 Go 文件。
9. **`dp-cli-mcp`** —— `internal/nebulaedeploy/cli/*`、`cmd/nebula/main.go`（更多子命令）、`packaging/deploy/**`、安装脚本、`scripts/verify-deploy-cli*.mjs`。
10. **`dp-qa-docs`（本包）** —— 文档与总验收脚本最后合入（`scripts/verify-deploy-v1.mjs` 作为合并后验收门槛）。

> 若某包尚未提交，可先合其余包并按 `verify-deploy-v1.mjs` 的 SKIP 清单确认缺哪项（脚本对未提供的接口自动 SKIP，不会误报 FAIL）。

## 2. 各包改动的共用文件矩阵

| 共用文件 | migrate | db-real | upload | docker-real | proxy-cert | realtime | ops | cli-mcp | frontend | qa-docs |
| --- | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: |
| `internal/nebulaedeploy/engine.go` | ● | ● | ● | ● | – | ● | ● | – | – | – |
| `internal/nebulaedeploy/models.go` | ● | ● | – | ● | ● | ● | – | – | – | – |
| `internal/nebulaedeploy/store.go` | ● | ● | – | ● | ● | ● | – | – | – | – |
| `internal/nebulaedeploy/schema.go` | – | ● | – | – | ● | – | – | – | – | – |
| `internal/nebulaedeploy/dbmgr.go` | ● | ● | – | – | – | ● | ● | – | – | – |
| `internal/nebulaedeploy/api_console.go` | ● | ● | ● | ● | ● | ● | ● | – | – | – |
| `internal/nebulaedeploy/api_agent.go` | ● | ● | ● | ● | – | ● | ● | – | – | – |
| `internal/nebulaedeploy/api_mcp.go` | ● | – | – | – | – | ● | ● | – | – | – |
| `internal/nebulaedeploy/app.go` | ● | ● | – | – | ● | ● | ● | – | – | – |
| `internal/nebulaedeploy/builtin.go` | ● | – | – | – | – | ● | – | – | – | – |
| `internal/nebulaedeploy/auth.go` | – | – | – | – | – | ● | – | – | – | – |
| `internal/nebulaedeploy/domain.go` | – | – | – | – | ● | ● | ● | – | – | – |
| `internal/nebulaedeploy/proxy.go` | – | – | – | – | ● | ● | – | – | – | – |
| `internal/nebulaedeploy/runtime.go` | – | – | – | ● | – | ● | – | – | – | – |
| `internal/nebulaedeploy/bundle.go` | – | – | ● | – | – | – | – | – | – | – |
| `internal/nebulaedeploy/cli/*` | ● | – | ● | – | – | – | – | ● | – | – |
| `cmd/nebula/main.go` | ● | – | – | ● | – | – | – | ● | – | – |
| `scripts/verify-all.mjs` | ● | ● | ● | ● | ● | ● | ● | ●（如有） | ● | – |
| `docs/GO-nebula-deploy.md` | – | – | – | ●（§14） | ●（§7/§12/§13） | – | –（独立 docs/GO-nebula-deploy-ops.md） | – | – | – | ●（追加 §15+） |
| `components/panels/deploy/*` `lib/panels/deploy/*` | – | – | – | – | – | – | – | – | ● | – |

> `scripts/verify-all.mjs` 每个包都在 `KNOWN` 和 `ORDER` 各加 1 行（`deploy-*` key），**每次合并都会冲突**：直接取并集，`KNOWN` 保留全部条目、`ORDER` 保留 `deploy` 之后的全部 `deploy-*` 条目（含 `deploy-v1`）。

## 3. 已知冲突点清单与消解建议

以下由实际合并模拟（在临时 clone 中依次 merge）得出，按严重度排序。

### 3.1 `internal/nebulaedeploy/proxy.go` —— proxy-cert × realtime（内容冲突，3 处）

- **冲突内容**：`fakeProxy` 结构体：proxy-cert 增加 `reloads int`；realtime 增加 `previews map[string]fakeRoute`（构造器 `newFakeProxy()` 已由合并自动包含 `previews`）。proxy-cert 把旧 `nginxProxy`/`certbotProvider`/`realDNSResolver` 整段**移出**到 `proxy_nginx.go`/`certs.go`/`dns.go`；realtime 在同一段里加了 `nginxProxy.SetPreviewRoute/RemovePreview` no-op 方法。
- **消解**：
  1. `fakeProxy` 保留 `mu/apps/domains/previews/reloads` 四个字段，`newFakeProxy()` 初始化三者。
  2. 保留 realtime 的 `SetPreviewRoute/RemovePreview/PreviewPort`（挂在 `fakeProxy` 上）与 `Reload()` 计数实现。
  3. 保留 proxy-cert 的 `RouteInspector`/`DebugRoutes`/`newProxy`/`nginxBinary` 等选择逻辑；删除冲突块里 proxy-cert 已移走的旧 nginx/cert/dns 实现。
  4. 在 `proxy_nginx.go` 给 `nginxProxy` 补 `SetPreviewRoute` / `RemovePreview` 两个 no-op（realtime 的 `versions.go` 依赖 `previewProxy` 可选接口，缺失只会降级为直连端口，建议补上保持一致）。

### 3.2 `internal/nebulaedeploy/domain.go` —— proxy-cert × realtime（内容冲突，4 处）

- **冲突内容**：realtime 在 `executeBindDomain`/`advanceDomain`/`renewExpiringDomains` 插入 `a.emitDomain(...)`；proxy-cert 重写 `advanceDomain`（`verifying` 状态、多 SAN `CertRequest`、`provider.Issue(ctx, req)`、`preIssueProxyConfig`、`emitCertFailure`）、并给 `audit` 行加了 `www`。
- **消解**：以 **proxy-cert 版本为底**，在下列位置补回 realtime 的 `a.emitDomain(...)`：
  - `executeBindDomain` 末尾（audit 之后）：`a.emitDomain(ctx, d, app, "bound", "绑定域名 "+domain+"（"+d.Status+"）")`；
  - `advanceDomain` 进入 `issuing` 前：`a.emitDomain(ctx, d, app, "issuing", ...)`；
  - `provider.Issue` 失败分支：`a.emitDomain(ctx, d, app, "issue_error", ...)`（与 `emitCertFailure` 并存）；
  - 成功进入 `active` 与 `renewExpiringDomains` 成功分支：`a.emitDomain(ctx, d, app, "active", ...)`。
  - 保留 `models.go` 合并后的 `Domain.WWW/CertSerial/CertIssuer`；`audit` meta 用 `{"domain": domain, "www": d.WWW}`。

### 3.3 `internal/nebulaedeploy/app.go` `maintenanceLoop` —— db-real × ops × realtime（内容冲突）

- **冲突内容**：realtime 在旧 `maintenanceLoop` 里加了 `gcExpiredPreviews`、`cleanupExpiredTokens`；db-real 把旧循环改成 `tickSec` + `maybeRunScheduledBackups`；ops 把 `maintenanceLoop` 改为委托 `a.startOpsLoops(ctx)`（统一调度器，已注册 `confirm_expiry/metrics_sample/upload_tmp_cleanup/backup_cleanup/daily_backup/cert_renew`）。
- **消解**：**只保留 `a.startOpsLoops(ctx)`**。把 realtime 的两项（`gcExpiredPreviews`、`cleanupExpiredTokens`）挂到 ops 调度器：在 `ops_maintenance.go` 的 `maintenanceTaskDefs()` 中追加 `preview_gc`（每 60s 调 `gcExpiredPreviews`）与 `token_cleanup`（每日/每小时调 `cleanupExpiredTokens`，或直接在 `confirm_expiry` 任务末尾调用）；把 db-real 的 `maybeRunScheduledBackups` 由 ops 的 `daily_backup` 任务调用 `executeDailyBackups` 替代（见 3.4）。

### 3.4 `POST /console/maintenance/run` —— db-real × ops（路由 + 方法重复）

- **冲突内容**：db-real 的 `db_api.go` 注册 `POST /console/maintenance/run` → `handleConsoleMaintenanceRun`（执行 `RunMaintenance(ctx, tasks, force)`，支持 `daily_backups/retention/snapshots/all`）；ops 的 `ops_maintenance.go` 注册同一模式 → `handleConsoleMaintenanceRun`（执行调度器任务 `metrics_sample/upload_tmp_cleanup/...`）。合并后 Go 编译报 `method App.handleConsoleMaintenanceRun already declared` 且 `http.ServeMux` 重复注册会 panic。
- **消解**：**保留 ops 的实现与路由**（契约 v1「维护任务整合」）；让 ops 的 `taskDailyBackup` 调用 db-real 的 `executeDailyBackups(ctx, force)`、`taskBackupCleanup` 调用 `pruneBackupsByRetention` + `gcSnapshotsAndBackups`、`taskCertRenew` 调用 `renewExpiringDomainsReport`。删除 db-real 的 `handleConsoleMaintenanceRun` 与 `POST /console/maintenance/run` 注册（保留 `RunMaintenance` 作为内部函数即可，或把它合入 `taskDailyBackup/taskBackupCleanup`）。注意 db-real 的 `verify-deploy-db.mjs` 使用 `POST /console/maintenance/run` 且 body 为 `{tasks:["daily_backups"]|["all"]}`：建议 ops 的 handler 兼容旧任务名别名（`daily_backups→daily_backup`、`retention→backup_cleanup`、`snapshots→backup_cleanup`、`all→全部`），或同步修改 db-real 的 verify 脚本。

### 3.5 `GET /console/events` —— ops × proxy-cert × realtime（三方路由冲突 + 方法名重复）

- **冲突内容**：
  - realtime：`GET /console/events` → SSE 事件流（`handleConsoleEventsSSE`，`Accept: text/event-stream`，支持 `types/appId/since/Last-Event-ID/timeoutSec`），另有 `GET /console/events/poll`；
  - ops：`GET /console/events` → `nd_events` 事件日志 JSON（`handleConsoleEvents`，`?type=&limit=`）；
  - proxy-cert：`GET /console/events` → 内存近期事件 JSON（`handleConsoleEvents`，`recentEventsSnapshot`）。
  - Go 编译报 `handleConsoleEvents redeclared`（ops vs proxy-cert），且三处注册同一模式会在启动时 panic。
- **消解**：以 **realtime 的 SSE 为主** `GET /console/events`（契约 v1「待确认推送 SSE」，`Accept: text/event-stream` 或 `?stream=1` / 默认即 SSE，前端 `lib/panels/deploy/realtime.ts` 依赖它）。把 ops 的事件日志改挂 `GET /console/events/history`（或 `GET /console/events/log`，JSON），proxy-cert 的 `recentEventsSnapshot` 端点删除或合并进 `GET /console/proxy/events`（`api_proxy.go` 的 `handleConsoleEvents` 改名 `handleConsoleProxyEvents`）。同步修改 `verify-deploy-ops.mjs`（若引用 `/console/events`）、`verify-deploy-proxy.mjs`（若引用）。**不要**改前端对 `/console/events` 的约定。

### 3.6 `containsStr` 重复 —— ops × realtime

- `ops_usage.go` 与 `events.go` 各自定义了 `func containsStr(list []string, s string) bool`。删掉其中一份（保留 `events.go` 或 `ops_usage.go` 均可，包级可见）。

### 3.7 `internal/nebulaedeploy/dbmgr.go` —— migrate × db-real × ops × realtime（内容冲突）

- **冲突内容**：
  - db-real 大幅重写 `dockerDBDriver`（`runWithEnv`、`dbImageFor`、`dbDriverError`/`dbUnavailable`、`driverFor`），并给 `backupDatabase` 加 `label` 参数、失败记录 `nd_backups(status=failed)` + `recordDBAlert`；
  - migrate 给 `DBDriver` 增加 `RunMigration`（fake/docker 驱动实现，事务包装）；
  - ops 在 `backupDatabase` 失败分支加 `a.event("db.backup.failed", ...)`；
  - realtime 在 `createManagedDatabase`/`removeDatabase`/`backupDatabase` 等调用 `emitDB`。
- **消解**：
  - 以 **db-real 的 `dbmgr.go` 为底**，把 migrate 的 `migrate_db.go`（`fakeDBDriver.RunMigration` / `dockerDBDriver.RunMigration` / `buildPostgresMigrationScript` / `buildMySQLMigrationScript` / 错误解析）作为**独立文件**保留（不改 `DBDriver` 接口，`migrate.go` 通过 `txRunner` 类型断言调用，天然兼容 db-real 的驱动）；
  - `backupDatabase(ctx, d, kind, label)` 采用 db-real 签名（新增 `label`），在失败分支保留 db-real 的 `recordDBAlert`；ops 的 `db.backup.failed` 事件由 `recordDBAlert`/`event` 统一发出（若 db-real 的 `recordDBAlert` 不调 `a.event`，补一行 `a.event("db.backup.failed", ...)`）；
  - realtime 的 `emitDB` 调用逐一补回（创建/删除/备份完成等）。
  - `api_agent.go` 中 `handleAgentDBBackup` 调用 `backupDatabase(..., body.Label)` 采用 db-real 版本。

### 3.8 `internal/nebulaedeploy/engine.go` —— 多包交汇（本批最复杂，内容冲突）

- **冲突内容**（按合并顺序逐一出现）：
  - migrate：`Deploy` 中 `in.DryRun → dryRunDeploy`、`runMigrations → runBundleMigrations`、`tFail`（迁移失败保留 `Migrations`/`DataRecoveryAvailable`）、`activateExisting`/`executeRecover` 重写（`snapshot.go` 的原子 data 恢复、pre-recover）、`DeployInput.DryRun`、`DeployResult.Plan/DryRun/TargetVersion/Warnings`、`tFail` 状态；
  - db-real：`ensureAppDatabases`（external ref / `injectDatabaseEnv` 外部 URL）、发布前快照对 `driverFor(d).Dump`、`deleteApp` 保留 `deleted-<ts>`、`tFail`/`activateExisting` 等调用 `backupDatabase` 签名变化；
  - upload：`DeployInput.ArtifactSHA`、`recordArtifactUse`、`noop`/成功分支；
  - docker-real：`resolveResources`/`StartRequest` 传递（配额）、`chooseRuntime` 相关（若改）；
  - realtime：`stageTracker{app}`（`emitDeploy` 步骤事件）、`lock.TryLock()` + `in.Wait` + `ND_E_DEPLOY_BUSY`、`defer a.finishDeployEvents(dep)()`、`emitRuntimeLogTail`/`emitLogLines`、回滚清理（`stopAllPreviews`/`pruneReleases`）、`DeployResult.Cleanup`、recover 的 `emitDeploy`；
  - ops：`checkDeployQuota`（解包校验后、写入 `releases/vN` 前）、`tFail`/成功/`activateExisting`/`executeRecover` 的 `a.event("deploy.*"/"rolled_back"/"recover")`、`dailyBackups` 移除（改调度器）。
- **消解**（按此清单逐块合并，不要整文件取 ours/theirs）：
  1. 保留 migrate 的 `DryRun` 分支、`runBundleMigrations`、迁移失败 `tFail` 细节；
  2. 保留 db-real 的 `ensureAppDatabases`、快照 dump 逻辑；
  3. 保留 upload 的 `ArtifactSHA`/`recordArtifactUse`；
  4. 保留 realtime 的 `stageTracker{app}`、`TryLock`/`Wait`（`appBusyError` 在 `versions.go`）、`finishDeployEvents`、回滚清理、事件发送；
  5. 保留 ops 的 `checkDeployQuota`（在 `extractPackage/verifyExtractedFiles` 之后、变更检测之前调用；注意 `in.DryRun` 时也应在 `dryRunDeploy` 前或跳过配额检查——建议 dry-run 也校验配额以提前暴露问题，或按 ops 实现放在 public 路径）与业务事件（`deploy.succeeded`/`deploy.failed`/`deploy.rolled_back`/`rolled_back`/`recover`）。
  6. `models.go` 的 `DeployInput` 合并为 `{AppID, PkgPath, BundleRaw, Force, Snapshot, DryRun, Wait, ArtifactSHA, Actor, TokenID}`；`DeployResult` 合并 `Plan/DryRun/TargetVersion/Warnings/Cleanup`。

### 3.9 `internal/nebulaedeploy/models.go` —— `Settings` / `DeployInput` / `Backup` / `MigrationResult`

- 各包向 `Settings` 追加字段：db-real（`BackupSchedule/ExternalDailyBackups/PostgresImage/MysqlImage`）、docker-real（`Images map[string]string`）、proxy-cert（`DNSCheckMode`）、realtime（`VersionRetentionCount`）。**并集保留**，`store.go` 的 `defaultSettings()` 同步并集（`VersionRetentionCount: 10` 等默认值）。
- `api_console.go` `handleConsolePatchSettings` 的 `switch key` 分支并集（`versionRetentionCount`、`images`、`backupSchedule`、`externalDailyBackups`、`postgresImage`、`mysqlImage`、`dnsCheckMode` 等）。
- `MigrationResult`/`Snapshot` 采用 migrate 版本；`Backup` 采用 db-real 版本（含 `Label`）。

### 3.10 `internal/nebulaedeploy/api_console.go` —— 路由注册函数并集

- `registerConsole` 中：realtime `registerRealtime(mux)`、db-real `registerDBRoutes(mux)`、upload `registerUploadConsole(mux)`、docker-real `registerImageRoutes(mux)`、ops `registerConsoleOps(mux)` **全部保留**（冲突时取并集）。
- 注意 `handleConsoleCreateApp`（ops 增加 `projectId/projectName`）、`handleConsoleListApps`（ops 增加 `?projectId=`）、`handleConsoleAppDetail`（ops 增加 `usage`）、`handleConsoleListTokens`/`handleConsoleCreateToken`（realtime 增加 `actions/revoked/active` 字段）、`handleConsoleCreateExternalDB`/`handleConsolePatchSettings`（db-real/proxy/docker）——按各包版本合并字段，不要丢字段。
- proxy-cert 与 db-real 都改了 `handleConsoleFakeDNS` 周边但路由相同，保留一份。
- `api_agent.go` 中：`registerAgent` 末尾追加 `registerAgentDBRoutes(mux)`、`registerUploadAgent(mux)`、`registerAgentImageRoutes(mux)`、`registerAgentOps(mux)`，以及 realtime 的 `registerRealtime(mux)` 单独注册 agent 路由；`handleAgent` 增加 realtime 的 `scopeActionForPattern/requireScope` 检查；`handleAgentDeploy` 兼容 upload 的 `application/json`（`uploadId/artifactId`）分支、realtime 的 `?wait=1`、migrate 的 `?dryRun=1`。
- `api_mcp.go`：realtime/ops/migrate 的增量并集（`buildAppStatus` 增加 `usage`）。

### 3.11 `internal/nebulaedeploy/schema.go` / `store.go`

- schema：db-real 在 `ensureSchema` 调用 `ensureDBSchema(ctx, db)`；proxy-cert 在 `ensureSchema` 末尾追加 `nd_domains` 列迁移（`ensureTableColumn`）；ops/realtime/upload/migrate 各自用 `ensureXxxSchema` 惰性建表（`ops_schema.go` 追加到 `ndSchemaStmts` via `init()`；`events.go`/`versions.go`/`upload.go`/`migrate.go` 用 `CREATE TABLE IF NOT EXISTS`）。三者都在 `ensureSchema` 调用点之后执行不冲突；合并时保留 `ensureDBSchema` 调用与 `nd_domains` 列循环两段。注意 `ensureTableColumn` 只定义在 proxy-cert 的 `schema.go`。
- store：`defaultSettings()` 字段并集；`listTokens`/`tokenCols` 是否包含 `scopes_json.actions`（realtime 修改）与 `settings` 存储；`appCols` 不变。

### 3.12 `scripts/verify-all.mjs` —— 全部 9 个包

每包在 `KNOWN`（1 行）与 `ORDER`（1 行）追加 `deploy-*` 条目。解决：并集。最终 `ORDER` 中 `deploy` 之后应包含：
`deploy-cli`、`deploy-cli-v1`（如有）、`deploy-e2e`、`deploy-ui`、`deploy-ui-v1`、`deploy-docker`、`deploy-proxy`、`deploy-db`、`deploy-upload`、`deploy-migrate`、`deploy-ops`、`deploy-realtime`、`deploy-v1`。
`KNOWN` 同步加 `deploy-*: {mode:"self", timeoutSec: …}`（`deploy-v1` 建议 600s；UI 类 900s）。本包 `scripts/verify-deploy-v1.mjs` 是自动发现的自包含脚本（self 模式），即使忘记登记 `KNOWN` 也会被 `discoverSuites()` 以默认 420s 发现；建议登记为 600s。

### 3.13 文档冲突：`docs/GO-nebula-deploy.md`

- proxy-cert（§7 域名/HTTPS 整段、§12 验证、§13 限制）、docker-real（追加 §14 Docker 运行时）改过本文件；本包（qa-docs）在其后追加 §15–§20。合并时保留二者内容，把本包追加节编号顺延（或直接把 docker-real 的 §14 与 qa-docs 的 §15+ 并存）。
- ops 另写了 `docs/GO-nebula-deploy-ops.md`（独立文件，无冲突）。

### 3.14 `cmd/nebula/main.go` —— docker-real（`images`）× migrate（`migrate`/`snapshots`）× cli-mcp（更多子命令）

同一行 `deployCLISubcommands` map 追加子命令名，冲突时取并集（`images`、`migrate`、`snapshots`、`versions`、`preheat`、`token`、`webhook`、`batch`、`project`、`db`、`logs` 等以 cli-mcp 最终为准）。

### 3.15 `components/panels/deploy/*`、`lib/panels/deploy/*`、`docs/screenshots/deploy/*`

仅 `dp-frontend` 修改（其它包未动前端）；基线 9 张截图被 frontend 覆盖更新并新增 `docs/screenshots/deploy/v1/*`，合并无冲突。

### 3.16 其它潜在冲突（未在本次模拟中同时出现，但合并时需留意）

- `db-real` 与 `migrate` 都改 `store.go` 的备份/迁移查询与 `models.go`，且 `migrate` 的 `snapshot.go` 替换了 `engine.go` 的 `createSnapshot`（含 `dbdrv.Dump` 调用签名：migrate 用 `a.dbSecret` + `a.dbdrv.Dump`；db-real 改为 `a.driverFor(d).Dump(ctx, d, secret, ...)` 且支持 `Backup.Label`）。合并 `snapshot.go` 时改用 `a.driverFor(d)`/`a.dbSecretForDriver(d)`，并保留 migrate 的 `meta.json` 字段与新快照类型。
- `upload` 的 `bundle.go` 改动与 `migrate`/`db-real` 未直接冲突，但 `extractPackage` 返回签名若变化需同步 `engine.go` 所有调用点（含 `dryRunDeploy`）。
- `realtime` 的 `versions.go` 回滚清理会停预热实例/剪枝版本：若 `ops` 的项目级批量回滚（`/console/projects/{id}/rollback`）调用 `RollbackTo`，自动复用 realtime 的清理逻辑，无需额外修改，但 `versions.go` 的 `appBusyError`/`deployMu` 与 ops 批量顺序执行兼容。
- `cli-mcp` 的 `cli/pack.go`/`commands.go` 与 `dp-upload` 的 `cli/pack.go`/`commands.go` 修改同一批文件：`cli-mcp` 最后合入，需手工合并（upload 的大包分段上传调用 `cli/upload.go`；cli-mcp 的 `deploy` 分支保留分段上传逻辑）。
- `frontend` 对 `/console/events`（SSE）与 `/console/events/poll`、`/console/tokens/{id}/rotate`、`/console/apps/{id}/preheat`、`/console/webhooks*`、`/console/maintenance*` 的调用依赖以上路由消解结果（见 3.4/3.5）。

## 4. 合并后验收

```bash
go build ./cmd/nebula
go test ./internal/nebulaedeploy/... ./internal/plugins/...
node scripts/verify-deploy-v1.mjs          # 总验收：24 项，合并完后应 PASS=24 / SKIP=0 / FAIL=0（退出码 0）
# 各包脚本（可选，回归）
node scripts/verify-deploy.mjs && node scripts/verify-deploy-e2e.mjs && node scripts/verify-deploy-cli.mjs
node scripts/verify-deploy-docker.mjs && node scripts/verify-deploy-proxy.mjs && node scripts/verify-deploy-db.mjs
node scripts/verify-deploy-upload.mjs && node scripts/verify-deploy-migrate.mjs && node scripts/verify-deploy-ops.mjs
node scripts/verify-deploy-realtime.mjs
# 真实路径（有 docker/nginx/root 时）
NEBULA_DEPLOY_DOCKER_REAL=1 node scripts/verify-deploy-docker.mjs
NEBULA_DEPLOY_PROXY_REAL=1 node scripts/verify-deploy-proxy.mjs
NEBULA_DEPLOY_DB_REAL=1 node scripts/verify-deploy-db.mjs
```

`verify-deploy-v1.mjs` 的判定规则（2026-12-22 审查修复后）：
- 关键 v1 路由返回 404/405/501（含通用 `ND_E_NOT_FOUND` 路由缺失）一律记为 **FAIL**，不再把缺失路由当作 SKIP；依赖前置用例失败时后续用例同样 FAIL 并说明原因（例如无快照时 recover 失败）。
- 仅真正依赖本机外部工具链的环境项允许 SKIP 并在汇总列出：`verify-deploy-cli-v1.mjs` 中的真实 JDK/Maven/Next/dotnet/Docker 构建项；fake 模式仍覆盖产物结构、退出码与 bundle 生成。
- 退出码：0 = 无 FAIL（仅环境型 SKIP 可接受）；1 = 有 FAIL。所有 v1 接口路径集中在脚本顶部 `API` 常量表，若主线调整了某路径只需改该表一处。

### 4.1 fake 合同测试与真实环境 smoke（分开计分）

- **fake 合同/接口测试**（默认 CI）：`verify-deploy-v1.mjs`、`verify-deploy-ui-v1.mjs`、`verify-deploy-realtime.mjs`、`verify-deploy-cli-v1.mjs`、`verify-deploy.mjs` 及 `verify-deploy-{docker,proxy,db,upload,migrate,ops}.mjs` 默认运行。`NEBULA_DEPLOY_FAKE=1` / `NEBULA_DEPLOY_RUNTIME=fake` 下仍走真实 HTTP/JSON/SSE 路由与真实文件布局，只替换 Docker/systemd/nginx/certbot/DNS/DB 驱动；UI 脚本（`verify-deploy-ui-v1.mjs`）默认访问真实 Go 后端，仅在失败降级场景显式 mock `501 ND_E_NOT_IMPLEMENTED`（验证 UI 不把真实 404 当能力缺失），以及 SSE 断线/轮询兜底场景注入假 `EventSource`/关闭 `features.sse`。
- **真实环境 smoke**（有权限的环境单独执行、单独报告，不计入 fake 合同的通过声明）：真实 Docker/systemd 运行时、真实 nginx `-t`/reload、真实 certbot、PostgreSQL/MySQL dump/restore、公网 DNS 与宿主目录权限。可用 `NEBULA_DEPLOY_DOCKER_REAL=1 node scripts/verify-deploy-docker.mjs`、`NEBULA_DEPLOY_PROXY_REAL=1 node scripts/verify-deploy-proxy.mjs`、`NEBULA_DEPLOY_DB_REAL=1 node scripts/verify-deploy-db.mjs` 以及真实主机上的部署/回滚/恢复 smoke 执行；未执行的真实路径不得以 fake 通过替代说明。
- 详细清单与已知风险见 [`REVIEW-2026-12-22.md`](./REVIEW-2026-12-22.md)。

## 5. 本包（qa-docs）交付物

- `scripts/verify-deploy-v1.mjs` —— v1 总集成验收脚本（fake 模式，端口 3240，默认端口池 25200–25399，临时目录 `/tmp/nebula-deploy-v1-*`，`--skip-build` / `--keep-data` / `--port` / `--bin` / `--port-min` / `--port-max`）。
- `docs/GO-nebula-deploy.md` —— 追加 v1 新能力章节、运维说明、环境变量表、故障排查。
- `docs/designs/ai-deploy-plugin/CONTRACT.md` —— 末尾追加「v1 实现状态与增量接口清单」（不改写原契约）。
- `docs/designs/ai-deploy-plugin/V1-INTEGRATION.md` —— 本文。
- `docs/manual/21-nebula-deploy.md` + `mkdocs.yml` / `docs/manual/README.md` / `docs/index.md` 导航条目 —— 面向小白的 NEBULA Deploy 使用指南。
- `README.md` —— 功能列表与文档链接补充 NEBULA Deploy v1 能力。

## 6. 最终合并记录（主线 `ubuntu/terminal-console`）

### 6.1 已合并分支（10/10，均 `--no-ff`）

`dp-migrate` → `dp-db-real` → `dp-upload` → `dp-docker-real` → `dp-proxy-cert` → `dp-realtime` → `dp-ops` → `dp-frontend` → `dp-cli-mcp` → `dp-qa-docs`（基线 `8ea3b8f`）。

### 6.2 冲突消解与集成修复要点

- **路由去重**：`GET /console/events` 保留 realtime SSE（`handleConsoleEventsSSE`）+ `/console/events/poll`；ops 事件日志迁至 `GET /console/events/history`（别名 `/events/log`，`handleConsoleHistoryEvents`）；proxy-cert 近期事件迁至 `GET /console/proxy/events`（`handleConsoleProxyEvents`）。`verify-deploy-ops.mjs` / `verify-deploy-proxy.mjs` 已同步路径。
- **维护任务唯一化**：`maintenanceLoop` 只保留 `a.startOpsLoops(ctx)`（6 个任务）；realtime 的 `gcExpiredPreviews`/`cleanupExpiredTokens` 并入 `confirm_expiry` 任务；`POST /console/maintenance/run` 只保留 ops 实现，同时兼容 db-real 旧别名（`daily_backups`→`daily_backup` 且透传 `force`，`retention`/`snapshots`→`backup_cleanup`，`all`→全部，旧别名返回 `RunMaintenance` 汇总对象）；删除 db-real 重复 handler。`cert_renew` 改由 `domain.go` 状态机（`renewExpiringDomainsWithin`）执行，支持 ops `certRenewDays` 阈值并补齐 `emitCertFailure`/事件/审计。
- **dbmgr.go 以 db-real 为主**：保留 `NEBULA_DEPLOY_DB_DRIVER`（migrate）与 `NEBULA_DEPLOY_DB_FAKE/REAL`（db-real）开关、`runWithEnv`/`writeDBEnvFile`/`ResetForRestore`（restore 前重置）；`backupDatabase` 失败同时记录告警、`db.backup.failed` 事件与审计；`recordDBAlert` 修正为发出规范事件名 `db.backup.failed`；realtime `emitDB` 补回。删除重复 `tailString`。
- **domain.go**：以 proxy-cert 状态机为底，补回 realtime `emitDomain`（bound/dns_error/issuing/issue_error/active/续期）与 ops `domain.active`（renewed）事件、审计 `www` 字段；续期窗口参数化。
- **proxy.go / runtime.go**：`fakeProxy` 含 `previews`+`reloads`，`nginxProxy` 补 `SetPreviewRoute/RemovePreview` no-op；`runtime.go` 删除重复 docker/systemd 实现（保留 fake）。
- **app.go `event()`**：统一保留内存近事件环（`recentEventsSnapshot`）+ 宿主 Events + `publishWebhookEvent`（写 `nd_events` 与 webhook 分发）。
- **models.go/store.go/schema.go**：`Settings` 取并集（含 `DNSCheckMode`/`BackupSchedule`/`ExternalDailyBackups`/`PostgresImage`/`MysqlImage`/`Images`/`VersionRetentionCount`/快照保留字段），`ensureSchema` 同时调用 `ensureDBSchema` 与 `nd_domains` 列迁移。
- **engine.go**：合并 migrate DryRun/迁移/恢复、db-real 外部库与 `driverFor`、upload `ArtifactSHA`、realtime stage 事件/并发锁/回滚清理、ops 配额与业务事件；`recover` 同时保留迁移历史回退与 ops 审计/`recover` 事件；`snapshot.go` 改用 `driverFor`/`dbSecretForDriver`。
- **CLI**：`cli/commands.go` 以 cli-mcp 为底保留 `--package/--rebind/chunk-*` 与分段上传（`deployAuto`）；`upload.go` 补 `multipart-fallback` 与 upload 信息字段别名（`chunked/mode/single/deduplicated/dedupe`）；`snapshots`/`migrate` 子命令保留 cli-mcp 版（删除 migrate 包重复的 `cmdSnapshots`）；`images` 用 docker-real 实现（含 `--warm/--load/--stacks`）。
- **前端↔后端路径对齐**：`deployEventsUrl` 改为 `/console/deployments/{deployId}/events`；预热列表/停止改为 `GET /console/apps/{appId}/previews` 与 `POST .../previews/{previewId}/stop`；`overview` 增加 `features`（sse/preheat/projects/batch/usage/webhooks/tokenRotate/externalDbTest/domainRenew）与 `server.sse`；`app detail` 增加 `preheats`；预热响应兼容 `previewId/preview`。
- **兼容字段**：`/console/usage` 增加 `disk`、`server.cpuPercent/memoryPercent/memory*Bytes/disk*`、每应用 `disk/memoryMb/cpu/status/warnings/exceeded` 等字段（新增 `ops_hostmetrics_*.go` 采样 `/proc/stat`、`/proc/meminfo`）；webhook 视图/投递增加 `event/statusCode/attempt/error/nextRetryAt/deliveredAt/lastDeliveryAt/lastStatusCode/failureCount`，创建 webhook 缺省 name 取 URL 主机名；外部库测试接口增加 `POST /console/databases/external/test` 别名并返回 `reachable/latencyMs/version`。
- **测试脚本适配**：`verify-deploy-v1.mjs` SSE 解析忽略注释块（`: connected`/`: heartbeat`）；`verify-deploy-v1.mjs` / `verify-deploy-cli-v1.mjs` 关键 v1 路由 404/405/501 改记 FAIL（仅环境工具链 SKIP）；`verify-deploy-ui-v1.mjs` 默认走真实后端，失败降级用例改为显式 mock `501 ND_E_NOT_IMPLEMENTED`、SSE 断线/轮询兜底保留 mock EventSource/overview features；`scripts/verify-all.mjs` 登记 `deploy-cli-v1`/`deploy-v1`。
- **其他**：`fakeRuntime` 插件 Stop 时终止子进程（避免验证脚本退出后孤儿进程占端口）；`main.go` 子命令表并集；`verify-all.mjs` 并集；文档 `docs/GO-nebula-deploy.md` 取 qa-docs §14–§24 版并与 docker-real 内容一致；取消误提交的根目录 `nebula` 二进制并加入 `.gitignore`。

### 6.3 合并后验证结果（本机，fake 模式）

| 脚本 | 结果 |
| --- | --- |
| `go build ./cmd/nebula` / `go vet ./internal/nebulaedeploy/...` / `go test ./internal/nebulaedeploy/... ./internal/plugins/...` | 通过 |
| `npx tsc --noEmit` / `vite build`（`npm run build:web`） | 通过 |
| `verify-deploy.mjs` | 15/15 PASS |
| `verify-deploy-cli.mjs` | 13/13 PASS |
| `verify-deploy-e2e.mjs` | 6/6 PASS |
| `verify-deploy-ui.mjs` | 7/7 PASS |
| `verify-deploy-ui-v1.mjs` | 17/17 PASS |
| `verify-deploy-cli-v1.mjs` | 31 PASS / 3 SKIP（本机无 JDK/Maven；真实 next build 需 npm 依赖缓存） |
| `verify-deploy-docker.mjs`（fake） | 6/6 PASS（真实 Docker 路径未运行） |
| `verify-deploy-proxy.mjs`（fake） | 13/13 PASS（真实 nginx/certbot 路径未运行） |
| `verify-deploy-db.mjs`（fake） | 11/11 PASS（真实 Docker DB 路径未运行） |
| `verify-deploy-upload.mjs` | 8/8 PASS |
| `verify-deploy-migrate.mjs` | 13/13 PASS（其中 1 项 `--real-db` SKIP） |
| `verify-deploy-ops.mjs` | 22/22 PASS |
| `verify-deploy-realtime.mjs` | 11/11 PASS |
| `verify-deploy-v1.mjs` | 24/24 PASS · SKIP 0 · FAIL 0 |
| `verify-hub-meta.mjs` | 6/6 PASS |
| `verify-plugins.mjs` | 22/22 PASS |

仍存在的环境限制：真实 Docker/systemd/nginx/certbot/公网 DNS 与真实托管库（`NEBULA_DEPLOY_*_REAL=1` / `--real-db`）未在本机执行；`verify-deploy-cli-v1.mjs` 的 JDK/Maven/Next 真实构建项因本机无工具链保持 SKIP（fake/fixture 路径通过）。
