# NEBULA Deploy（`nebula-deploy`）— 给 AI 用的服务器发布层

> 内置 native 插件 `nebula-deploy`（面板「NEBULA Deploy」）：小白用户通过 WorkBuddy / Claude Code / Codex 等 AI 工具在本地开发，AI **不直接 SSH / shell 操作服务器**，只通过 `nebula` CLI、本地 MCP、服务端 MCP 与 Web 状态页发布与管理应用。
>
> 完整设计与验收契约：[`docs/designs/ai-deploy-plugin/CONTRACT.md`](./designs/ai-deploy-plugin/CONTRACT.md)。

| 项 | 值 |
| --- | --- |
| 插件 ID / 名称 | `nebula-deploy` / 「NEBULA Deploy」 |
| 面板 | `DeployPanel`（`components/panels/deploy/DeployPanel.tsx`），`Order:76`，`Category:"extension"`，图标 `Rocket`，颜色 `#f97316` |
| Go 包 | `internal/nebulaedeploy`（插件）+ `internal/nebulaedeploy/bundlefmt`（共享 bundle 格式/哈希）+ `internal/nebulaedeploy/cli`（`nebula` 子命令） |
| 宿主挂载 | `internal/api/deploy_builtin.go` 空白 import；`cmd/nebula/main.go` 在 `pack/deploy/status/...` 子命令时调用 `cli.Run` |
| 数据表 | 主库 `nebula.db` 的 `nd_*` 表（schema 版本 `nd_schema_meta` / `kv["deploy.schemaVersion"]`） |
| API 前缀 | 控制台 `/api/plugins/nebula-deploy/api/console/*`（登录态+CSRF）；Agent `/api/plugins/nebula-deploy/api/agent/*`（部署令牌 `ndt_`，经 `builtin.RegisterPublicAPI` 放行） |
| 服务端 MCP | `POST /api/plugins/nebula-deploy/api/agent/mcp`（JSON-RPC 2.0，2024-11-05） |
| 本地工具 | `nebula pack/deploy/status/logs/rollback/recover/list_apps/link/login/doctor/install-ai/bind_domain/check_domain/db_*`；本地 stdio MCP `packaging/deploy/mcp/nebula-deploy-mcp.mjs`；Skill `packaging/deploy/skill/nebula-deploy/SKILL.md`；`scripts/install-deploy-ai.sh` |
| 权限声明 | `hosts:read`、`api:proxy`、`notifications`、`deploy:apps`、`deploy:databases`、`deploy:domains`、`deploy:tokens` |
| 验证脚本 | `verify-deploy.mjs`（3220）、`verify-deploy-cli.mjs`（3221）、`verify-deploy-e2e.mjs`（3222）、`verify-deploy-ui.mjs`（3422） |
| 截图目录 | `docs/screenshots/deploy/` |

## 1. 核心原则

1. **本地构建与本地验证为主**：`nebula pack` 在本地构建、启动产物做健康检查（数据库用本地临时库，绝不连线上库），通过才生成可发布 bundle；服务器校验 `localVerify.ok === true` 且 24 小时内有效。
2. **声明式、版本化、不可变产物**：`bundle.json` 声明运行方式与环境变量名；每次发布写入只读 `releases/vN`，`current` 原子切换，`previous` 保留上一稳定版本。
3. **数据与应用生命周期分离**：`releases/` 只读可丢弃；`data/` 与托管数据库独立保留；删除应用不删数据库。
4. **风险分级**：只读/发布类自动放行；破坏性操作需小白天在 Web 确认（`recover`、`db_restore`、`delete_app`、`db_delete` 需二次确认）；任意命令/写 SQL/读密钥永不开放。

## 2. 服务器目录布局

```
/var/lib/nebula/users/<user>/apps/<app>/
  manifest.yaml        # 当前期望态（声明式）
  releases/v1,v2...    # 只读不可变（目录 0555、文件 0444/0555）
  current -> releases/vN
  previous -> releases/vM
  data/                # 持久化数据卷
  backups/pre-deploy/  # 发布前自动快照：snp_*/{data.tar.gz, dbs/*.sql.gz, meta.json}
  backups/pre-recover/ # 恢复前自动保存的当前数据
  logs/                # deploy.log、runtime-vN.log
/var/lib/nebula/users/<user>/databases/<db>/
  data/                # 托管数据库数据卷
  dumps/               # 手动/每日/发布前备份：<db>-<YYYYMMDD-HHMMSS>.sql.gz
/etc/nebula/deploy/    # systemd 模式的 unit 环境文件、自签/证书目录（certs/）
```

隔离：Docker 模式每应用独立容器 + 私网 + 只读根文件系统 + 资源限制；systemd 模式每应用独立无登录系统用户 `nd-<user>-<app>` + `ProtectSystem=strict` + 只读 releases + 内存/CPU/任务数限制；端口从池 `20000–29999` 分配（`NEBULA_DEPLOY_PORT_MIN/MAX` 可调）。

## 3. 身份令牌与风险分级

- 部署令牌 `ndt_...`：作用域 `{applications:["*"|appId]}`、权限档 `reader | deployer | admin`、默认 90 天有效；DB 仅存 SHA-256。Console「令牌」页签创建（明文仅显示一次）或 `POST /console/tokens`。
- 自动放行：`list_apps`、`resolve_app`、`deploy`（含首次创建）、`rollback`、`app_status`、`app_logs`、`check_domain`、`db_overview`、`db_query`、`db_backup`、`db_list_backups`、`confirm_status`、`list_deployments`。
- 需确认：`bind_domain`、`unbind_domain`、`db_restore`、`delete_app`、`db_delete`、`recover`（其中 `recover`/`db_restore`/`delete_app`/`db_delete` 需二次确认 `secondConfirm:true`）。待确认返回 `{status:"pending", confirmation:{id,title,summary,confirmUrl,expiresAt,requiresSecond}}`；仅绑定用户在 Console 确认，默认 30 分钟过期（`NEBULA_DEPLOY_CONFIRM_TTL_MIN` 可调）。
- 永不开放：任意 shell/SSH/exec、写 SQL/DDL、读取密码/连接串明文。

## 4. 发布流程

`校验 bundle（bundleId / hashes / 文件哈希 / localVerify） → 变更检测（code/deps/config） → 发布前快照（data/ + 所有托管库 dump） → 绑定数据库并注入变量 → 迁移（migrations/*.sql，按顺序） → 新端口/新容器启动 → 健康检查 → 原子切换 current 与反代 → 停止旧实例并释放端口`。

- 相同 bundle 再发返回 `status:"noop"`；`force:true` 可强制。
- 健康检查失败 → 自动回滚：停止新实例、`current` 保持旧版本、返回 `status:"rolled_back"`、`error.code=ND_E_HEALTH_FAILED`（疑为环境变量错配时 `ND_E_HEALTH_CONFIG` + `details.missingEnv/hint`）。
- 迁移失败 → 不启动新版本、返回 `ND_E_MIGRATION_FAILED` + `details.failedMigration` + `dataRecoveryAvailable:true` + `recoverHint`；数据恢复必须由用户确认 `recover`。
- `rollback`：切到已有版本（默认 `previous`），不恢复数据。
- `recover`：一键把**代码**回滚到发布前版本并**恢复 data/ 与托管数据库**到发布前快照（恢复前自动保存 `pre-recover` 快照）；需二次确认，执行后返回恢复结果。

## 5. 数据库变量名探测与注入

`nebula pack` 依次从 `.env.example/.env*`、`docker-compose*.yml`、Prisma `schema.prisma`、Spring `application.*`、.NET `appsettings*.json` 以及源码中的 `process.env/import.meta.env/os.Getenv/env(...)` 引用探测数据库环境变量名，写入 `bundle.json.databases[].env`（URL 形态 `{"url":"DATABASE_URL"}` 或分项形态 `{"host":"DB_HOST","port":"DB_PORT","database":"DB_NAME","username":"DB_USER","password":"DB_PASSWORD"}`）；找不到时默认 `DATABASE_URL`（或分项标准名）。也可在项目根 `nebula.config.json` 显式声明。服务器**严格只注入清单列出的变量名**；托管库密码随机生成、AES-256-GCM 加密存储、仅注入进程环境，不出现在任何 API/日志/审计中。

## 6. 托管数据库

- 托管 PostgreSQL / MySQL：Docker 容器 `nebula-db-<user>-<name>`（127.0.0.1 端口、数据卷 `databases/<db>/data`、内存/CPU 限制、非 root 运行）或 fake 模式 sqlite 驱动（测试用）；每日 03:00 自动备份（保留 `backupRetentionDays` 天，默认 7）。
- `db_overview`：名称/引擎/状态/绑定应用/环境变量名/端口/备份摘要（无密码）。
- `db_query`：仅单条 `SELECT/WITH/SHOW/DESCRIBE/EXPLAIN`（剥离注释与字面量后校验，拒绝写关键字、多语句、psql/mysql 元命令、`EXPLAIN ANALYZE`）；自动外层 `LIMIT`（默认 100，最大 500）；`timeoutMs` 默认 3000 最大 10000；结果按列名/值模式脱敏（`password/passwd/pwd/secret/token/api_key/...`、`$2a$`、`argon2`、`enc:v1:`）并返回 `redactedColumns`；长单元格截断。
- `db_backup` / `db_list_backups` / `db_restore`（二次确认，恢复前自动 `pre-restore` 备份）。
- 外部数据库：仅 Console 保存加密连接串，Agent 通过 `mode:"external"` 引用，不自动备份/迁移（`allowExternalMigrations` 默认关）。

## 7. 域名与 HTTPS

状态机 `pending_dns → verifying → (dns_error) → issuing → active → (renewing) → active / issue_error`，解绑 → `unbound`。`bind_domain`/`unbind_domain` 需确认；`bind_domain {www:true}` 让主域与 `www.<domain>` 共用一张证书（SAN 含两个名字、DNS 校验要求两者都指向服务器 IP）；`check_domain` 校验 DNS 并重新读取证书文件到期/序列号后推进状态。`CertProvider`：真实模式调用 certbot（默认 webroot，`NEBULA_DEPLOY_CERTBOT_MODE=standalone` 可切换；`NEBULA_DEPLOY_CERTBOT_TEST=1` 加 `--test-cert`；`NEBULA_DEPLOY_CERTBOT_CONFIG_DIR/WORK_DIR/LOGS_DIR/BIN` 可配；`NEBULA_DEPLOY_CERT_REAL=0/1` 强制回退/启用），fake 模式生成自签证书（`NEBULA_DEPLOY_CERT_FAKE_FAIL=renew|issue` 为测试注入钩子）。`Proxy` 真实模式生成 nginx 站点配置写 `/etc/nginx/conf.d/nebula-deploy-*.conf`（`NEBULA_DEPLOY_NGINX_CONF_DIR` 可配；`NEBULA_DEPLOY_NGINX_MAIN_CONF/PREFIX/HTTP_PORT/HTTPS_PORT/LISTEN_IP`、`NEBULA_DEPLOY_ACME_ROOT` 用于自定义/临时 prefix）：`nebula-deploy-00-common.conf`（WebSocket/SSE `map`）、`nebula-deploy-00-temp.conf`（共享临时网关 `/__nd/<app>/`，静态站 alias 到 `releases/vN/artifacts/dist`、进程类反代到应用端口并剥离前缀、gzip、Upgrade/Connection、X-Forwarded-*、`proxy_buffering off`）、`nebula-deploy-<app>.conf`（每个域名 HTTP ACME challenge + 80→443 跳转、HTTPS `ssl_certificate`/`server_name`，多域名同文件、主域+www 同 server_name）、无证书签发前仅 HTTP ACME + 503。每次变更先 `nginx -t` 校验，失败或 reload/首次启动失败自动回滚磁盘旧配置并返回结构化 `ND_E_NGINX_TEST`/`ND_E_NGINX_RELOAD`（`details:{stage,path,exitCode,stderr,rolledBack}`）；nginx 未运行则首次启动，运行中则 reload；解绑域名仅移除该域名 server block，删除应用清理其站点与临时路由。fake 模式维护内存路由表（`GET /console/proxy/routes` 可查询），`GET /console/proxy/preview?appId=` 返回将生成的 nginx 配置。DNS：真实模式系统解析器（`NEBULA_DEPLOY_DNS_SERVERS` 可指定上游，`NEBULA_DEPLOY_DNS_TIMEOUT_MS` 超时），`dnsCheckMode` 设置可在 `real|fake` 间切换；`serverIp` 未设置时自动探测本机出口/网卡 IP（`NEBULA_DEPLOY_SERVER_IP` 优先，`PATCH /console/settings {serverIp:"auto"|autoDetectServerIp:true}` 重新探测）。每日维护任务（及手动 `POST /console/domains/renew`）对 30 天内到期证书续期并 reload nginx，失败标记 `issue_error` 并发送 `deploy.cert.renew_failed` 告警事件 + 失败审计；续期成功发 `deploy.cert.renewed`。未绑域名时始终有临时访问地址 `http(s)://<serverIp>:<proxyPort>/__nd/<app>/`。

## 8. 运行时双模式

| 模式 | 选择 | 说明 |
| --- | --- | --- |
| Docker（优先） | `auto` 且 `docker info` 可用，或 `NEBULA_DEPLOY_RUNTIME=docker` | 每应用独立容器（`--read-only`、`--cap-drop ALL`、`--security-opt no-new-privileges`、`--memory/--cpus/--pids-limit`、私网 `nebula-deploy-<user>`、releases 只读挂载 + data 读写、`127.0.0.1:<port>` 暴露）；静态站点由代理直接服务 releases 目录 |
| systemd + 独立 UID | 无 Docker 时 `auto`，或 `NEBULA_DEPLOY_RUNTIME=systemd`（需 root/免密 sudo） | `useradd --system` 创建 `nd-<user>-<app>`，写 `/etc/systemd/system/nebula-deploy-<user>-<app>-vN.service` 与 `/etc/nebula/deploy/apps/<user>/<app>/vN.env`（0600），`ProtectSystem=strict`、只读 releases、`MemoryMax/CPUQuota/TasksMax` |
| fake（测试/演示） | `NEBULA_DEPLOY_RUNTIME=fake` 或 `NEBULA_DEPLOY_FAKE=1` | 以当前用户直接执行 `startCommand`，仍走完整文件布局、健康检查、蓝绿与回滚；`NEBULA_DEPLOY_ROOT` 可重定向宿主根前缀 |

镜像：node/next `node:24-alpine`、java `eclipse-temurin:21-jre`、dotnet `mcr.microsoft.com/dotnet/aspnet:8.0`、go `debian:bookworm-slim`（可用 `NEBULA_DEPLOY_IMAGE_<STACK>` 覆盖）。

## 9. 对外接口摘要

**Agent API**（`Authorization: Bearer ndt_...`）：`GET /me`、`POST /apps/resolve`、`GET /apps`、`POST /apps/{appId}/deploy`（multipart：`bundle` + `package`；`?force=1&snapshot=1`）、`POST /apps/{appId}/rollback`、`POST /apps/{appId}/recover`、`GET /apps/{appId}/status|logs|deployments`、`POST /apps/{appId}/delete`、`GET /confirmations/{id}`、`POST /domains/bind`、`GET /domains/check`、`POST /domains/unbind`、`GET /databases`、`POST /databases/{dbId}/query|backup|restore`、`GET /databases/{dbId}/backups`、`POST /mcp`。

**Console API**：`GET /overview`、`GET/POST/DELETE /apps[...]`、`POST /apps/{id}/start|stop|restart|rollback|snapshots`、`GET/POST /confirmations[...]/approve|reject`、`GET/POST/DELETE /tokens[...]`、`GET/POST/DELETE /databases[...]`、`GET/POST /domains[...]`、`GET/PATCH /settings`、`GET /audit`、`GET /health`。

**MCP 工具（18 个）**：`list_apps`、`resolve_app`、`deploy`、`rollback`、`recover`、`app_status`、`app_logs`、`confirm_status`、`bind_domain`、`check_domain`、`unbind_domain`、`db_overview`、`db_query`、`db_backup`、`db_list_backups`、`db_restore`、`delete_app`、`list_deployments`。

**CLI**：`nebula doctor|pack|login|link|install-ai|project|deploy|status|logs|rollback|recover|list_apps|bind_domain|check_domain|unbind_domain|db_overview|db_query|db_backup|db_list_backups|db_restore|deployments|confirm`（`--json` 机器可读）。本地配置 `~/.nebula/deploy.json`（`serverUrl`/`token`，0600）与项目绑定 `.nebula/project.json`（`appId` 为主键，首次发布自动创建并写回；`list_apps` + `link` 找回不重复；换服务器提示重新绑定）。

错误码表见契约 §12（`ND_E_*`）。

## 10. 安装与小白体验

- `sudo scripts/install-linux.sh --binary dist/bin/nebula-linux-amd64`：默认安装完成后（`--with-deploy-ai`，可用 `--no-deploy-ai` 关闭）尽力把本地 MCP 脚本与 Skill 复制到 `/opt/nebula/deploy/`；鉴权关闭时自动生成部署令牌（`install-<hostname>`，90 天）并运行 `nebula install-ai` 写入当前用户的 Claude Code / Codex / WorkBuddy 配置；鉴权开启时打印手动指引（Console → NEBULA Deploy → 令牌）。
- 单独配置：`scripts/install-deploy-ai.sh --server URL --token ndt_... [--targets claude,codex,workbuddy] [--dry-run]` 或 `nebula install-ai`。
- Skill 文件写入：`~/.claude/skills/nebula-deploy/SKILL.md`、`~/.codex/skills/nebula-deploy/SKILL.md`、`~/.workbuddy/skills/nebula-deploy/SKILL.md`；MCP 配置合并进 `~/.claude.json`（`mcpServers.nebula-deploy`）、`~/.codex/config.toml`（`[mcp_servers.nebula-deploy]`）、`~/.workbuddy/mcp.json`。
- 典型对话：用户说“帮我把这个项目发布上线” → AI 运行 `nebula doctor` → `nebula pack`（本地构建+验证+探测数据库变量名）→ `nebula deploy`（首次自动创建并写回 `.nebula/project.json`）→ 返回访问地址；域名/恢复等破坏性操作由 AI 发起并在 Console 确认页由小白确认。

## 11. 安全与审计

- Agent API 白名单 + 令牌哈希查找 + 过期/撤销/作用域/权限档校验 + 令牌级限流；Console API 走宿主登录态与 CSRF。
- 解包安全：拒绝绝对路径/`..`/反斜杠/NUL/符号链接/设备文件/重复文件/未声明产物/超限（默认 60MB、20000 条目、单文件 20MB）。
- `startCommand` 白名单首命令（node/dotnet/java 或 artifacts 内可执行文件）；迁移仅 `.sql` 通过数据库客户端 stdin 执行。
- 机密：数据库密码与外部连接串 `enc:v1:` 加密；审计/日志/错误统一脱敏（`ndt_*`、`enc:v1:*`、带凭据 URL、`password=...`）。
- 审计：`deps.Audit("deploy", ...)` 写入宿主审计 + `nd_audit`（保留最近 5000 条）。
- 发布前快照保留：`pre-deploy` 默认最近 5 个或 14 天；`pre-recover` 最近 3 个；每日备份默认 7 天（设置可调）。

## 12. 验证

```bash
go build ./cmd/nebula
go test ./internal/nebulaedeploy/... ./internal/plugins/...
node scripts/verify-deploy.mjs        # 15 项：插件注册/令牌/风险分级/发布引擎/回滚恢复/数据库/域名/审计/重启
node scripts/verify-deploy-cli.mjs    # 13 项：doctor/pack(static,node,go,变量探测)/project.json/CLI 命令/install-ai/MCP stdio
node scripts/verify-deploy-e2e.mjs    # Node/Go/静态 端到端 + 迁移/检索/失败回滚/recover/MCP deploy
NEBULA_DEPLOY_PROXY_REAL=1 node scripts/verify-deploy-proxy.mjs  # 真实 nginx 临时 prefix：配置校验、首次启动/reload、本地代理转发、HTTPS/ACME/WS/SSE、nginx -t 失败回滚（默认 fake 模式 13 项）
node scripts/verify-deploy-ui.mjs     # Playwright：Hub 卡片、6 页签、二次确认确认页、数据库只读查询、令牌
```

临时目录与进程在脚本结束时清理；`NEBULA_DEPLOY_RUNTIME=fake` 用于无 Docker/无 root 环境；真实 Docker/证书签发在契约中列为 v1。

## 13. MVP 已知限制

- 真实 Docker/systemd 运行路径已实现但未在本机以端到端脚本强制覆盖（默认用 fake 运行时验证引擎逻辑；Docker 需本机存在对应镜像，systemd 需 root/免密 sudo）。
- 真实 Let's Encrypt 签发需公网 80 端口与已解析到本机的域名（本机宿主 nginx 占用 80 且无公网域名，v1 仅以 fake certbot 可执行文件单测真实命令拼接与文件读取；`NEBULA_DEPLOY_CERTBOT_TEST=1` 可切 staging）。
- `next`/`dotnet`/`java` 的 `pack` 已实现（standalone 校验、`dotnet publish`、Maven/Gradle 构建可执行 jar；war 无 `Main-Class` 返回明确错误），自动化验证只覆盖识别与 bundle 生成逻辑（本机无 Maven/Next 依赖缓存时不会真实构建）。
- 静态站点走代理直接 root（Docker 模式不额外起 nginx 容器）；真实 nginx 已用临时 prefix 实测（`verify-deploy-proxy.mjs` REAL 模式），未在宿主机 `/etc/nginx` 默认配置下改动测试。
- 上传为单次 multipart（上限 60MB，受宿主 64MB 限制）；分段上传、SSE 实时日志、外部数据库完整管理、每日备份 UI 列为 v1。

---

# v1 新能力（§14–§20）

> 以下章节描述 CONTRACT §14 v1 清单落地后的能力、运维说明、环境变量与故障排查。
> 实现分布在 `internal/nebulaedeploy/` 的增量文件（`runtime_docker.go`/`runtime_systemd.go`/`runtime_images.go`/`api_images.go`、`proxy_nginx.go`/`certs.go`/`dns.go`/`api_proxy.go`、`db_api.go`/`db_ext.go`/`db_policy.go`/`db_stats.go`/`db_sqlite.go`/`db_manifest.go`、`upload.go`、`migrate.go`/`migrate_db.go`/`api_migrate.go`/`deploy_plan.go`/`snapshot.go`/`recovery.go`、`ops_*.go`、`events.go`/`versions.go`/`token_v2.go`/`realtime_routes.go`）以及前端 `components/panels/deploy/` 与 CLI `internal/nebulaedeploy/cli/`。
> 与 MVP 契约的增量接口清单见 [`docs/designs/ai-deploy-plugin/CONTRACT.md`](./designs/ai-deploy-plugin/CONTRACT.md) 末尾「v1 实现状态与增量接口清单」；并行包合并顺序与冲突消解见 [`docs/designs/ai-deploy-plugin/V1-INTEGRATION.md`](./designs/ai-deploy-plugin/V1-INTEGRATION.md)。

## 14. 真实运行时：Docker / systemd 与镜像缓存

### 14.1 运行镜像表与缓存

| stack | 默认运行镜像 |
| --- | --- |
| `static` | `nginx:alpine`（只读根 + 只读挂载 release 的静态根目录，宿主侧 HTTP 健康探测） |
| `node` / `next` | `node:24-alpine` |
| `go` | `debian:bookworm-slim` |
| `java` | `eclipse-temurin:21-jre` |
| `dotnet` | `mcr.microsoft.com/dotnet/aspnet:8.0` |

- 优先级：`NEBULA_DEPLOY_IMAGE_<STACK>` 环境变量 > Console 设置 `images`（`PATCH /console/settings {"images":{"node":"node:22-alpine"}}`）> 默认表。
- 每次启动先 `docker image inspect`，命中本地缓存则跳过拉取；缺失时按 `NEBULA_DEPLOY_IMAGE_PULL`（默认允许，拉取超时 `NEBULA_DEPLOY_IMAGE_PULL_TIMEOUT` 默认 300s）自动 `docker pull`。拉取失败返回结构化 `ND_E_IMAGE_PULL`（`details:{image,stack,pullEnabled,reason,hint}`，提示用 `docker load` 离线导入或改配置镜像名）。
- 镜像管理接口与 CLI：`GET /console/images`、`POST /console/images/warm`（`{stacks?:[]}`，已存在则跳过拉取）、`POST /console/images/load`（`{path}` → `docker load -i <tar>`）；Agent 侧 `GET /agent/images`（reader）、`POST /agent/images/warm|load`（admin）；CLI `nebula images [--stacks ...] [--warm] [--load ARCHIVE.tar] [--json]`。

### 14.2 Docker 隔离与日志

- 每版本独立容器 `nebula-deploy-<user>-<app>-v<N>`，私网 `nebula-deploy-<user>`，`--read-only` + `--tmpfs /tmp:rw,nosuid,nodev,size=64m`、`--cap-drop ALL`、`--security-opt no-new-privileges`、`--memory/--cpus/--pids-limit`（应用配额上限内，bundle 只能调小）、非 root `--user <uid>:<gid>`（root 服务器固定 1000:1000，可用 `NEBULA_DEPLOY_APP_UID/GID` 覆盖）、`-v releases:/app:ro -v data:/data:rw`、仅发布 `127.0.0.1:<port>`；不挂载 docker socket 或任意外部路径。
- 机密经 0600 临时 `--env-file` 传入，启动后立即删除；容器内 `DATA_DIR=/data`、`HOME=/tmp`，不透出宿主路径。
- 日志：`--log-driver json-file` 并后台 `docker logs -f` 采集写入 `logs/runtime-v<N>.log`（`/agent/apps/{id}/logs` 可读）；健康检查在宿主侧探测 `127.0.0.1:<port>`；`docker stop -t <NEBULA_DEPLOY_DOCKER_STOP_TIMEOUT|10>` 优雅退出，切换后 `rm` 旧容器。

### 14.3 systemd 真实路径

- 纯函数 `RenderSystemdUnit` / `RenderSystemdEnvFile` / `SystemdUserAddArgs`（无 root 可单测）：独立无登录用户 `nd-<user>-<slug>`（`useradd --system --no-create-home --shell /usr/sbin/nologin --user-group`）、`ProtectSystem=strict`、`ProtectHome=yes`、`PrivateTmp/PrivateDevices`、`ReadOnlyPaths=<releases>`、`ReadWritePaths=<data> <logs>`、`CapabilityBoundingSet=`、`NoNewPrivileges=yes`、`MemoryMax/CPUQuota/TasksMax`、`Restart=on-failure`、`EnvironmentFile` 以 root:root 0600 安装（由 systemd 读取，服务用户不可读）；日志优先读 `logs/runtime-vN.log`，回退 `journalctl -u`。

## 15. 真实 nginx 反代与 certbot / DNS

### 15.1 nginx 配置与临时网关

- 真实模式生成配置写入 `/etc/nginx/conf.d/nebula-deploy-*.conf`（`NEBULA_DEPLOY_NGINX_CONF_DIR` 可配；`NEBULA_DEPLOY_NGINX_MAIN_CONF/PREFIX/HTTP_PORT/HTTPS_PORT/LISTEN_IP` 与 `NEBULA_DEPLOY_ACME_ROOT` 用于自定义或临时 prefix 测试）：
  - `nebula-deploy-00-common.conf`：WebSocket/SSE 共享 `map`；
  - `nebula-deploy-00-temp.conf`：共享临时网关 `/__nd/<app>/`（静态站 `alias` 到 `releases/vN/artifacts/dist`；进程类 `proxy_pass` 到应用端口并剥离前缀；gzip；`Upgrade/Connection`；`X-Forwarded-*`；`proxy_buffering off` 以支持 SSE）；
  - `nebula-deploy-<app>.conf`：每个域名的 HTTP ACME challenge（`/.well-known/acme-challenge/`）+ 80→443 跳转、HTTPS `ssl_certificate`/`server_name`；多域名同文件，主域 + `www` 同 `server_name`（同一张 SAN 证书）；证书签发前仅 HTTP ACME + 503。
- 每次变更先 `nginx -t` 校验，失败或 reload/首次启动失败自动回滚磁盘旧配置并返回结构化 `ND_E_NGINX_TEST` / `ND_E_NGINX_RELOAD`（`details:{stage,path,exitCode,stderr,rolledBack}`）；nginx 未运行则首次启动，运行中则 reload；解绑域名仅移除该域名 server block，删除应用清理其站点与临时路由。
- fake 模式维护内存路由表：`GET /console/proxy/routes` 查询路由，`GET /console/proxy/preview?appId=` 预览将生成的 nginx 配置。

### 15.2 证书与 DNS

- `CertProvider`：真实模式调用 certbot（默认 webroot，`NEBULA_DEPLOY_CERTBOT_MODE=standalone` 可切换；`NEBULA_DEPLOY_CERTBOT_TEST=1` 加 `--test-cert` 使用 staging；`NEBULA_DEPLOY_CERTBOT_CONFIG_DIR/WORK_DIR/LOGS_DIR/BIN` 可配；`NEBULA_DEPLOY_CERT_REAL=0/1` 强制回退/启用）；fake 模式生成自签多 SAN 证书（`NEBULA_DEPLOY_CERT_FAKE_FAIL=issue|renew` 为测试注入失败钩子）。
- 域名状态机：`pending_dns → verifying → (dns_error) → issuing → active → (renewing) → active / issue_error`，解绑 → `unbound`。`bind_domain {www:true}` 绑定主域与 `www.<domain>` 共用一张 SAN 证书（DNS 校验要求两者都指向服务器 IP）；`check_domain` 校验 DNS 并重新读取证书到期/序列号后推进状态。
- DNS：真实模式使用系统解析器（`NEBULA_DEPLOY_DNS_SERVERS` 指定上游、`NEBULA_DEPLOY_DNS_TIMEOUT_MS` 超时）；`dnsCheckMode` 设置可在 `real|fake` 间切换；`serverIp` 未设置时自动探测本机出口/网卡 IP（`NEBULA_DEPLOY_SERVER_IP` 优先，`PATCH /console/settings {serverIp:"auto"|autoDetectServerIp:true}` 重新探测）。
- 续期：统一维护任务 `cert_renew`（默认每日 03:00，可配）与手动 `POST /console/domains/renew` 对 30 天内到期证书续期并 reload nginx；续期失败标记 `issue_error` 并发送 `deploy.cert.renew_failed` 告警事件与失败审计；成功发送 `deploy.cert.renewed` / `domain.active(renewed:true)`。`POST /console/domains/recheck`（别名 `/console/domain/recheck`）重新驱动全部（或指定应用）非解绑域名的状态机。

## 16. 数据库 v1：托管库、外部库、备份与保留策略

### 16.1 托管库（Docker 真实驱动）

- `postgres:16` / `mysql:8` 容器（`nebula-db-<user>-<name>`），数据目录 `databases/<db>/data`，127.0.0.1 池端口，随机强密码（AES-GCM `enc:v1:` 存储），`--memory/--cpus/--pids-limit`、`--security-opt no-new-privileges`、非 root uid；镜像名可经设置 `postgresImage`/`mysqlImage` 或 `NEBULA_DEPLOY_DB_IMAGE_POSTGRES/MYSQL` 覆盖；镜像缺失时按配置拉取/本地 `inspect`，失败返回 `ND_E_DB_UNAVAILABLE`（结构化 `details.reason/image/hint`）。
- Console API：`POST /console/databases`（`{name,engine,version?,appId?,quotaMb?}`）、`GET /console/databases`、`GET /console/databases/{id}/overview`（表数/行数/大小，统一 managed+external 模型）、`PATCH /console/databases/{id}`（配额/保留策略；外部库可改连接串 `url`）、`POST /console/databases/{id}/start|stop|restart`（外部库不支持）、`POST /console/databases/test` 与 `POST /console/databases/{id}/test`（连通性测试，不回显凭据）、`DELETE /console/databases/{id}`（`{confirm:true, force?:bool, purge?:bool}`；被应用绑定时 409 `ND_E_DB_IN_USE`；默认保留数据到 `deleted-<ts>/`，`purge:true` 才删除）。
- 删除应用不删库；删库需 confirm + second（Agent `POST /agent/databases/{dbId}/delete`）。

### 16.2 外部数据库

- `POST /console/databases/external {name, engine, url, appId?, test?}`：校验 `postgres://|postgresql://|mysql://` 与引擎一致、必含库名；连接串仅以 AES-GCM `enc:v1:` 加密存 `external_url_enc`（`password_enc` 为空、不建 `data/` 卷、不占端口）；响应/审计/概览/日志永不回显连接串或密码。
- bundle 以 `databases[].mode:"external"` + `externalRef:"<库名>"` 引用，服务器解密整串注入 `databases[].env.url`（或分项）变量名；外部库默认不参与迁移（`allowExternalMigrations` 默认关，`PATCH /console/settings {"allowExternalMigrations":true}` 可开）与自动恢复（快照 `dbs[]` 标记 `external:true` 并提示）。
- 外部库支持只读 `db_query`（同托管库校验/LIMIT/超时/脱敏）、手动备份/恢复（按驱动能力，fake 模式为内存 sqlite 桩；真实模式调用本机 `pg_dump`/`psql`/`mysqldump`/`mysql` 或 `NEBULA_DEPLOY_PG_BIN_DIR`/`NEBULA_DEPLOY_MYSQL_BIN_DIR` 指定客户端）、概览统计；不执行每日自动备份（除非开启 `externalDailyBackups`）。

### 16.3 备份、保留策略与告警

- 备份文件：`databases/<db>/dumps/<db>-<YYYYMMDD-HHMMSS>.sql.gz`（0600）+ `manifest.json`（保留期/校验和/label）；`nd_backups` 记录 `kind`（`manual|pre-restore|pre-deploy|daily`）、`label`、`sha256`、`status`（`done|failed`）。
- Console：`GET /console/databases/{id}/backups`、`GET /console/backups?dbId=`（全库汇总 + 策略 + 过期标记）、`GET /console/backups` 别名、`GET /console/databases/{id}/dumps/{backupId}/download`（管理员下载）、`POST /console/databases/{id}/backup`、`POST /console/databases/{id}/restore {backupId, confirm:true}`（恢复前自动 `pre-restore` 安全备份）；Agent `db_backup` / `db_list_backups` / `db_restore`（confirm + second）。
- 保留策略：`GET/PATCH /console/backup-policy`（或 `PATCH /console/settings`）`{backupSchedule:"03:00", backupRetentionDays:7, externalDailyBackups:false, postgresImage?, mysqlImage?}`；每日备份由统一维护任务 `daily_backup` 触发（同日幂等），`backup_cleanup` 按保留天数清理过期备份与按 `snapshotRetentionCount` 清理 `pre-deploy`/`pre-recover` 快照。
- 告警：`GET /console/alerts?unacked=1`、`POST /console/alerts/{id}/ack`、`POST /console/alerts/ack-all`；备份失败/过期触发 `db.backup.failed` / `db.backup.expired` 告警与事件。

## 17. 分段/断点上传与产物去重

- 流程（Agent API，`Authorization: Bearer ndt_...`）：
  1. `POST /agent/uploads/init {appId?, fileName?, size, sha256, chunkSize?, bundleId?, forceUpload?}` → `{uploadId:"upl_...", chunkSize, totalChunks, expiresAt}`；`chunkSize` 默认 4MB（64KB–16MB），总分块 ≤ 20000；若同 `sha256` 产物已存在于产物仓库且未 `forceUpload` → 返回 `{alreadyExists:true, dedupe:true, artifactId, bundleId}` 客户端可跳过上传；若同内容有未过期的 `open` 会话 → 返回 `{resumed:true, uploadId, receivedChunks, ...}` 实现断点续传。
  2. `PUT|POST /agent/uploads/{uploadId}/chunks/{index}`：请求体为分块二进制（`application/octet-stream`），可选 `X-Chunk-Sha256` 头校验分块哈希；幂等（重复写入同内容返回 `deduplicated:true`）；校验分块序号/大小；返回 `{receivedChunks, totalChunks}`。
  3. `GET /agent/uploads/{uploadId}`：会话状态 `{status:"open|completed|aborted|expired|failed", receivedChunks, missing:[...], received:[...], ...}`。
  4. `POST /agent/uploads/{uploadId}/complete`：合并分块 → 整体 SHA-256 校验（不符 422 `ND_E_BUNDLE_HASH_MISMATCH`）→ 解包校验 bundleId/文件哈希/localVerify → 写入内容寻址产物仓库 `/var/lib/nebula/artifacts/sha256/<xx>/<sha>.ndpack`（只读 0444）→ 返回 `{artifactId:<sha>, bundleId, verified:true, deduplicated}`；重复 complete 幂等（`idempotent:true`）。
  5. `POST /agent/uploads/{uploadId}/abort` → `status:"aborted"`（之后写入分块 409 `ND_E_UPLOAD_ABORTED`）。
- 发布已上传产物：`POST /agent/apps/{appId}/deploy` 支持 JSON `{uploadId}` 或 `{artifactId|sha256}`（替代 multipart），执行同一发布流水线；`GET /agent/artifacts/{sha256}` 查询产物是否存在；Console `GET /console/artifacts`、`GET /console/uploads`、`POST /console/uploads/cleanup`。
- 限制与清理：`NEBULA_DEPLOY_MAX_UPLOAD_MB`（默认同 `NEBULA_DEPLOY_MAX_BUNDLE_MB`，上限 4096）、`NEBULA_DEPLOY_ARTIFACT_QUOTA_MB`（默认 4096）、`NEBULA_DEPLOY_UPLOAD_TTL_MIN`（会话过期）、`NEBULA_DEPLOY_ARTIFACT_RETENTION_DAYS`；超限返回 `ND_E_QUOTA`/`ND_E_TOO_LARGE`，磁盘不足返回 `ND_E_QUOTA`。会话过期由维护任务/惰性检查清理。
- CLI：`nebula deploy` / `nebula upload` 对大产物自动分段上传、断线重试、显示进度、可续传；小包仍走单请求 multipart。

## 18. 迁移事务、dry-run 与快照/恢复

- 迁移 runner：每个迁移单独事务包装（PostgreSQL `psql -1` + `ON_ERROR_STOP=1`，MySQL `START TRANSACTION … COMMIT`（DDL 隐式提交仅 DML 可回滚），fake/sqlite `database/sql` 事务）；按 `order` 升序执行；已应用（同 `name + sha256 + db_key`）跳过（`skipped`），同名但 `sha256` 变化 → `conflict`（`checksum_changed`）拒绝；失败时回滚当前事务、**后续迁移不执行**（`not_run`）、结构化错误含 `failedMigration:{name,dbKey,line,code,reason,error,engine,rolledBack,transactionalDdl,dryRun}`，返回 `ND_E_MIGRATION_FAILED`（外部库默认 `ND_E_MIGRATION_UNSUPPORTED`）；历史记录 `nd_migrations`（含 `line_no/duration_ms/statements/detail_json`）并镜像 `<app>/migrations-manifest.json`。
- dry-run / plan：
  - `POST /agent/apps/{appId}/migrations/plan {version?}`（Console 同名 `/console/...`）返回逐条计划 `{items:[{name,dbKey,engine,external,order,state,lines,statements,hasDdl,impact:[{kind,table,line,summary}],...}], summary, warnings}`（只读分析，不执行）；
  - `POST /agent/apps/{appId}/migrations/dry-run {version?}`（Console 同名）在事务中执行每条待执行迁移后 **ROLLBACK**，返回 `{ok, status:"dry_run_ok|dry_run_failed", dryRun:true, rolledBack:true, plan, results, error?}`；不写应用历史、不改变数据（MySQL 含 DDL 的迁移会标记 `dry_run_skipped` 并给出 warning）；
  - `POST /agent/apps/{appId}/deploy?dryRun=1`（或 `?plan=1`）对上传的新 bundle 做完整校验 + 迁移 dry-run：不创建 `releases/vN`/快照/部署记录/数据库，返回 `status:"dry_run"`、`targetVersion`、`plan`、`migrations`、`warnings`；
  - `GET /agent/apps/{appId}/migrations`（`?includePlan=1`）迁移历史；`GET /agent/apps/{appId}/snapshots` / `GET /console/apps/{appId}/snapshots` 快照列表；`POST /console/snapshots/cleanup` 手动清理；`GET /console/recovery` 崩溃收敛摘要；CLI `nebula migrate --plan|--dry-run|--history`、`nebula snapshots`。
- 发布前快照：`data.tar.gz` + 各托管库 `dbs/<name>.sql.gz` + `meta.json`（版本/bundleId/时间/校验和/迁移清单）；外部库在 `dbs[]` 标记 `external:true` 并提示不参与自动恢复；保留窗口 `pre-deploy` 默认最近 5 个或 14 天、`pre-recover` 最近 3 个（`snapshotRetentionCount` 可调）。
- recover：`POST /agent/apps/{appId}/recover {toVersion?, snapshotId?, reason?}` → pending `requiresSecond:true`；Console 二次确认（`secondConfirm:true`）后：停止当前版本 → 保存 `pre-recover` 快照 → 恢复快照内数据库与 `data/`（原子目录替换）→ 启动目标版本健康检查 → 原子切换 `current` 与代理 → 回滚记录 `kind:"recover"`。恢复前自动保存当前数据，被回滚版本的 `nd_deployments.status` 标记 `rolled_back`。
- 崩溃收敛：服务启动/设计内恢复时 `reconcileInterrupted` 把未完成的部署/确认/迁移标记失败（`ND_E_INTERRUPTED` 等）、清理 `releases/.tmp-*`/`deploy/tmp/*` 残留并修复 `current` 符号链接与状态，摘要见 `GET /console/recovery`。

## 19. 配额、项目批量、Webhook 与维护任务

### 19.1 应用配额与磁盘监控

- 每个应用配额 `nd_apps.quota_json`：`{memoryMb(512), cpu(1.0), diskMb(2048), pids(128)}`；Console `GET/PUT|PATCH /console/apps/{appId}/quota`（`{diskMb?, memoryMb?, cpu?, pids?}`；Agent 仅读 `GET /agent/apps/{appId}/quota|usage`、`GET /agent/usage`）。
- 用量统计：`GET /console/usage`（应用分项 `releasesBytes/dataBytes/backupsBytes/logsBytes/dbBytes/totalBytes`、`quota`、`limitBytes`、`usagePercent`、`overQuota`、`over`；宿主磁盘 `server{}`）、`GET /console/apps/{appId}/usage`、`GET /console/usage/history`（`nd_usage_samples` 采样，由 `metrics_sample` 任务写入）；发布时 `app_status` 顶层含 `usage`。
- 发布前拦截（解包校验后、写入 `releases/vN` 前）：产物 `runtime.resources` 超过配额（`memory|cpu|pids`）、应用磁盘预估超 `diskMb`、系统磁盘剩余低于 `minFreeDiskMb` → HTTP 422 `ND_E_QUOTA`（`details.resource` + `usage*/limit*` + `hint`），审计 `quota_exceeded` 并发出 `quota.exceeded` 事件；旧版本不受影响继续服务。调低已有用量之上的配额会立即触发 `quota.exceeded`。
- 运维设置 `GET/PATCH /console/ops-settings`：`diskWarnPercent(90)`、`minFreeDiskMb(512)`、`metricsIntervalSec(60)`、`defaultDiskMb(2048)`、`defaultMemoryMb(512)`、`defaultCpu(1)`、`defaultPids(128)`、`webhookAllowPrivate(false)`、`webhookTimeoutMs(5000)`、`webhookMaxAttempts(4)`、`webhookRetryBaseMs(500)`、`tmpMaxAgeHours(24)`、`dailyBackupHour(3)`、`certRenewHour(3)`、`certRenewDays(30)`。磁盘达阈值 → `disk.low` 事件 + `disk_low` 审计。

### 19.2 项目与批量

- 项目 `nd_projects`（`prj_...`）：`GET/POST /console/projects`、`GET/PATCH/DELETE /console/projects/{projectId}`（仅空项目可删）、`GET /console/projects/{projectId}/apps`；旧应用按 `project_id` 自动物化默认项目；`POST /console/apps` 支持 `projectId`/`projectName`；`GET /console/apps?projectId=` 与 `GET /agent/apps?projectId=` 按项目筛选。
- 批量发布 `POST /console/projects/{projectId}/deploy`：JSON `{items:[{appId, bundle, packageBase64, force?, snapshot?}]}` 或 multipart（字段 `apps`/`manifest` JSON + 文件字段 `package:<appId>` 或 `<appId>`）；返回逐项 `{appId,name,ok,status,version,deployId,url,tempUrl,error?,...}`（HTTP 200，`ok = failed==0`，单项失败不影响其余项）；`GET/POST /console/projects/{projectId}/status`、`POST /console/projects/{projectId}/rollback {toVersion?, reason?, appIds?}`。

### 19.3 Webhook 事件

- 订阅：`GET/POST /console/webhooks`、`GET/PATCH/DELETE /console/webhooks/{id}`、`POST /console/webhooks/{id}/test`、`GET /console/webhooks/{id}/deliveries`（或 `GET /console/webhooks/deliveries?webhookId=&status=&limit=`）；事件日志 `GET /console/events?type=&limit=`（注：realtime 包在同一路径提供 SSE 事件流，见 §20.1 与 V1-INTEGRATION §3.5 的消解说明）。
- 事件类型：`deploy.succeeded`、`deploy.failed`、`deploy.rolled_back`、`rolled_back`、`recover`、`db.backup.failed`、`domain.active`、`quota.exceeded`、`confirmation.pending`、`disk.low`、`app.created`、`maintenance.failed`、`webhook.test`（`"*"` 订阅全部）。
- 投递：`POST <url>`，`Content-Type: application/json`，body 为信封 `{"id":"evt_...","type":"...","createdAt":"...","serverId":"srv_...","data":{...脱敏}}`；请求头 `X-Nebula-Event`、`X-Nebula-Delivery`、`X-Nebula-Event-Id`、`X-Nebula-Timestamp`（unix 秒）、`X-Nebula-Signature: sha256=<hex(HMAC-SHA256(secret, rawBody))>`。2xx 判成功；失败指数退避 `delay = retryBaseMs * 2^(attempts-1)`（上限 5 分钟）至 `maxAttempts`；每次投递/重试落 `nd_webhook_deliveries`（状态 `pending/retrying/success/failed`、`attempts`、`lastStatusCode`、`lastError`、`nextAttemptAt`）。
- secret：创建时明文仅返回一次（未传则生成 `whsec_...`），DB 仅存 `enc:v1:` 密文与末 4 位提示；`PATCH {rotateSecret:true|secret:"..."}` 重置并只返回一次新明文。
- SSRF 防护：仅 http/https、禁止 URL 内嵌凭据；创建与投递时解析并拒绝环回/私网/CGNAT/link-local/云元数据/未指定/组播/IPv6 ULA 等，连接时 `DialContext` 重新校验实际 IP（防 DNS rebinding）、不读代理环境变量；放行内网回环需订阅 `allowPrivate:true` 或全局 `webhookAllowPrivate:true`（仍禁元数据地址）。

### 19.4 统一维护任务调度器

- `App.maintenanceLoop` 委托 `MaintenanceScheduler`（每 tick 串行检查到期任务）与 webhook 投递 worker。注册任务：

| 任务 | 调度 | 行为 |
| --- | --- | --- |
| `confirm_expiry` | 每 60s | 过期待确认归档为 `expired` |
| `metrics_sample` | 每 `metricsIntervalSec`（默认 60s） | 采样宿主磁盘 + 每应用用量写 `nd_usage_samples`，触发 `quota.exceeded`/`disk.low` |
| `upload_tmp_cleanup` | 启动时 + 每 3600s | 清理 `deploy/tmp` 过期临时文件 |
| `backup_cleanup` | 启动时 + 每 3600s | 按保留策略清理快照与过期数据库备份 |
| `daily_backup` | 每日 `dailyBackupHour`（默认 03:00 本地） | 托管库每日备份（同日幂等） |
| `cert_renew` | 每日 `certRenewHour`（默认 03:00） | 30 天内到期证书续期 |

- 并发保护：进程内占用 + DB 租约 `nd_settings["maint.lock.<task>"]`（`NEBULA_DEPLOY_MAINT_LEASE_SEC` 默认 900s），已占用时本次 `skipped(reason:"already_running")`。
- API：`GET /console/maintenance`（调度器状态 + 任务注册表/下次运行时间/最近状态/计数）、`POST /console/maintenance/run`（body `{tasks?:[name...], force?}`，空=全部；未知任务 400 `ND_E_VALIDATION`；返回逐项 `{task,status:"ok|failed|skipped",ok,durationMs,result,error?}`，`ok=failed==0`）、`GET /console/maintenance/runs?task=&limit=` 运行历史（`nd_maintenance_runs`）；每次运行写审计 `maintenance_run`。

## 20. 实时推送、版本管理与令牌 v1

### 20.1 SSE 实时部署日志与待确认推送

- 事件持久化于 `nd_realtime_events`（全局自增 `seq` 作为 SSE `id`，用于 `Last-Event-ID` 续传），并有进程内环形缓冲与订阅中心；心跳间隔 `NEBULA_DEPLOY_SSE_HEARTBEAT_MS`（默认 15000ms），事件保留上限 `NEBULA_DEPLOY_EVENTS_LIMIT`。
- 部署事件流：`GET /console/deployments/{deployId}/events`（Console 登录态，GET 不走 CSRF）与 `GET /agent/deployments/{deployId}/events`（Bearer 令牌），默认 `text/event-stream`，`Last-Event-ID`（或 `?lastEventId=`）从游标续传，回放 `step_start`/`step_end`/`log`/`status`/`done` 事件；终态部署回放后立即发送 `done` 并关闭。
- 应用级事件流：`GET /console/apps/{appId}/events?types=deploy&timeoutSec=`；Console 全局事件：`GET /console/events?types=deploy,confirmation,domain,db&appId=&timeoutSec=`（SSE，按用户过滤）与长轮询 `GET /console/events/poll?types=&since=&timeoutSec=`（返回 `{events:[{seq,type,kind,appId,deployId,stage,message,data,ts}], lastEventId, timedOut}`）。
- 待确认事件：创建待确认（`confirmation.pending`）→ SSE/轮询推送 `type:"confirmation", kind:"pending"`；确认/执行/失败/拒绝/过期分别推送 `approved/executed/failed/rejected/expired`；同时保留 `deploy.confirm.pending` 宿主事件与 Webhook。
- 部署步骤/日志查询：`GET /console/deployments/{deployId}`（`{deployment, steps, stages, stepSummary, logs, events}`）、`GET /console/deployments/{deployId}/log`、`GET /agent/deployments/{deployId}`；`app_status` / 部署历史增加 `stepSummary`。

### 20.2 版本列表、多版本并存预热与指定版本回滚

- 版本列表：`GET /console/apps/{appId}/versions`（同旧路径，返回增强字段）与 `GET /agent/apps/{appId}/versions` → `{items:[{version,versionLabel,bundleId,stack,createdAt,status,path,current,isCurrent,previous,isPrevious,rollbackable,summary:{stack,environment,artifactCount,migrationCount,databaseKeys,hashes,changedFromPrev,createdAt,status},preview?}], currentVersion, previousVersion}`。
- 预热（start-preview）：`POST /console/apps/{appId}/preheat` / `POST /agent/apps/{appId}/preheat {version, ttlSec?}`（`NEBULA_DEPLOY_PREVIEW_TTL_SEC` 默认 TTL）→ 在隔离端口/隔离数据目录（`previews/<id>/`）启动指定版本但不切流量，返回 `{ok, previewId:"prv_...", version, port, previewUrl:"http://.../__nd/<app>/__preview/<previewId>/", proxyPath, directUrl:"http://127.0.0.1:<port>/", health, currentVersion, preview}`；线上 `current` 与端口不变。列表 `GET /console|agent/apps/{appId}/previews?status=running`；停止 `POST .../previews/{previewId}/stop` 释放端口；过期由 `gcExpiredPreviews` 清理。
- 回滚：`POST /agent/apps/{appId}/rollback {toVersion?, reason?}` 支持任意已有版本（缺省 `previous`）；回滚后停止运行中的预热实例并按 `versionRetentionCount`（默认 10，`PATCH /console/settings {"versionRetentionCount":N}`，0=仅保留 current/previous）剪枝非 current/previous 版本（`DeployResult.cleanup:{previewsStopped, prunedVersions, retentionKeep}`）；未知版本 404 `ND_E_VERSION_NOT_FOUND`、当前版本 400。
- 并发互斥：同一应用发布/回滚/恢复进行中时再次请求返回 `409 ND_E_DEPLOY_BUSY`（`details.appId`）；`?wait=1` 可排队等待。
- 注意：CLI `nebula versions|preheat|rollback --to N` 由 cli-mcp 包提供；`/console/events/poll` 与 `/console/events`（SSE）由 realtime 包提供，`/console/events` 与 ops 事件日志的路由消解见 V1-INTEGRATION §3.5。

### 20.3 令牌作用域细化与轮换

- 作用域 `{applications, actions}`：`POST /console/tokens {name, tier, apps?, actions?, expiresInDays?, noExpiry?}`；`actions` 取 `read|deploy|db|domain|admin|upload|migrate|usage|images` 子集或 `["*"]`（省略=不限，向后兼容 MVP；显式窄 actions 才限制）；非法 action 400 `ND_E_VALIDATION`。集中路由动作映射（`agentRouteActions`，未知 Agent 路由对显式 tokens 默认拒绝）：
  - `read`→列表/状态/日志/版本/部署详情/确认状态/域名检查/数据库概览与只读查询/备份列表/迁移历史/快照列表/用量查询/镜像列表；
  - `deploy`→resolve/deploy/rollback/recover/preheat/停止预热，并兼容上传与迁移 dry-run；
  - `upload`→`/agent/uploads/*`（init/chunk/status/complete/abort）与 `/agent/artifacts/{sha256}`（产物查询也允许 `read`/`deploy`）；
  - `migrate`→`/agent/apps/{appId}/migrations|migrations/plan|migrations/dry-run|snapshots`（只读查询也允许 `read`；dry-run/plan 允许 `deploy`）；
  - `db`→db_overview/query/backup/restore/list/delete；
  - `domain`→bind/check/unbind；
  - `usage`→`/agent/apps/{appId}/usage|quota` 与 `/agent/usage`（查询也允许 `read`）；
  - `images`→`/agent/images` 列表与 warm/load（列表也允许 `read`；warm/load 还允许 `admin`）；
  - `admin`→delete_app/rotate_token/images_load 等管理操作。
  - 越权 403 `ND_E_TOKEN_SCOPE`（REST 与 MCP 工具策略一致；`tier` 档位校验仍生效）；未声明 actions 的旧令牌行为不变。
  - 说明：`/agent/mcp` 网关本身不按单一 action 拒绝，但每个 MCP 工具在 `tools/call` 时按上述同一动作表校验。
- 令牌列表 `GET /console/tokens[?includeRevoked=1]` 返回 `applications/actions/revoked/revokedAt/expired/active` 等字段，永不返回明文或哈希。
- 轮换：
  - Console：`POST /console/tokens/{id}/rotate {expiresInDays?, graceSeconds?, revokeOld?, name?, actions?, apps?, tier?}` → 200 `{ok, token:<新明文>, id:<新id>, info, oldToken:{id,revokedAt,expiresAt}}`；默认立即吊销旧令牌，`graceSeconds>0` 时改为设置旧令牌过期时间（宽限期内仍可用）。
  - Agent 自查：`POST /agent/me/token/rotate`（别名 `/agent/me/rotate`、`/agent/token/rotate`）`{expiresInDays?, graceSeconds?}`，不能提权（传不同 `tier` 返回 403 `ND_E_FORBIDDEN`），默认立即吊销旧令牌。
  - 清理：`POST /console/tokens/cleanup {olderThanDays?}` 删除过期/已撤销令牌行（维护循环亦定期清理 30 天前的）；轮换/清理均写审计 `rotate_token`（不含明文）。
- 令牌轮换后旧令牌立即使用返回 401 `ND_E_UNAUTHORIZED`；新令牌继承原作用域（tier/scopes）。

## 21. 运维说明

### 21.1 推荐部署形态

- **有 Docker 的服务器（推荐）**：NEBULA Console 以 root 安装（`scripts/install-linux.sh`），`NEBULA_DEPLOY_RUNTIME=auto`（默认）自动选择 Docker；应用运行在隔离容器，静态站由 `nginx:alpine` 容器或宿主机 nginx（`NEBULA_DEPLOY_PROXY_REAL=1`）承接。首次部署前可预热镜像：`POST /console/images/warm {"stacks":["static","node","go"]}` 或 `nebula images --warm --stacks static,node`；离线环境用 `docker load -i app.tar && curl -X POST .../console/images/load -d '{"path":"/path/app.tar"}'`。
- **无 Docker 但有 systemd + root**：`NEBULA_DEPLOY_RUNTIME=systemd`（或 `auto` 在无 Docker 时回退）；每版本独立无登录用户与 unit，`/etc/nebula/deploy/apps/<user>/<app>/vN.env` 0600。
- **演示/CI**：`NEBULA_DEPLOY_FAKE=1 NEBULA_DEPLOY_RUNTIME=fake`（验证脚本均用此模式，无需特权）。fake 模式下 Runtime 以当前用户直接启动 `startCommand`、DB 用 sqlite 桩、Proxy 用内存路由表、Cert 用自签证书、DNS 用内存映射。

### 21.2 真实模式开关摘要

| 能力 | 真实模式启用方式 | 需要的宿主条件 |
| --- | --- | --- |
| Docker 运行时 | `NEBULA_DEPLOY_RUNTIME=auto|docker` 且 `docker info` 可用 | docker/podman；本机已有或可拉取运行镜像 |
| systemd 运行时 | 无 Docker 时 `auto`，或 `NEBULA_DEPLOY_RUNTIME=systemd` | root 或免密 sudo；systemd 运行 |
| 托管 PostgreSQL/MySQL | 非 fake 模式，或 `NEBULA_DEPLOY_DB_REAL=1` | docker + `postgres:16`/`mysql:8` 镜像（或用设置/环境变量指定镜像） |
| 外部数据库真实查询/备份 | 非 fake 模式 | 本机 `psql`/`pg_dump`/`mysql`/`mysqldump` 或 `NEBULA_DEPLOY_PG_BIN_DIR`/`NEBULA_DEPLOY_MYSQL_BIN_DIR` |
| nginx 真实反代 | 非 fake 模式且 nginx 可用，或 `NEBULA_DEPLOY_PROXY_REAL=1` | `nginx` 可执行 + 写配置权限（root/免密 sudo）；`NEBULA_DEPLOY_NGINX_CONF_DIR` 可改输出目录 |
| certbot 签发 | 非 fake 模式，或 `NEBULA_DEPLOY_CERT_REAL=1` | `certbot`；webroot 模式需 80 端口可达与 `NEBULA_DEPLOY_ACME_ROOT`；standalone 模式需 80 空闲；`NEBULA_DEPLOY_CERTBOT_TEST=1` 用 staging |
| DNS 真实校验 | 非 fake 模式，或 `dnsCheckMode=real` | 系统 DNS 可解析域名（或 `NEBULA_DEPLOY_DNS_SERVERS` 指定上游） |

### 21.3 日常操作速查

```bash
# 视图：Console → NEBULA Deploy（应用 / 数据库 / 域名 / 待确认 / 令牌 / 设置 / 运维）
# CLI（本机）
nebula doctor
nebula pack && nebula deploy
nebula status | logs | logs --follow
nebula versions && nebula preheat --app app_xxx --version 2
nebula rollback --app app_xxx --to 2
nebula recover --app app_xxx --to 2        # 需 Console 二次确认
nebula migrate --plan | --dry-run | --history
nebula snapshots
nebula db_overview | db_query | db_backup | db_list_backups | db_restore
nebula token list | create | rotate | revoke
nebula webhook list | create | test | deliveries
nebula batch --project prj_xxx ... | nebula images --warm
nebula domain check | bind | unbind
```

### 21.4 备份与恢复建议

- 宿主数据：`<DATA_DIR>/nebula.db`（含全部 `nd_*` 表、令牌哈希、加密凭据）；按 Console「系统设置 → 备份还原」或停机拷贝备份，并妥善保存 `CONSOLE_ENCRYPTION_KEY`（丢失后已存数据库口令/外部连接串无法解密）。
- 应用层：发布前快照（`<app>/backups/pre-deploy/`）与 `recover` 已有自动保留窗口；托管库每日备份（`databases/<db>/dumps/`，保留 7 天可调）；外部库请在其自身系统备份。
- 迁移到新服务器：在新机安装后用同一 `CONSOLE_ENCRYPTION_KEY` 恢复 `nebula.db`，并复制 `/var/lib/nebula/users/`、`/var/lib/nebula/artifacts/`；`serverId` 随库迁移，本地 `.nebula/project.json` 仍可匹配（若不同则按提示 `nebula list_apps` + `nebula link`）。

### 21.5 安全边界复核

- Agent API 仅暴露白名单（MCP/CLI 工具名不变：18 个；增量 REST 见 CONTRACT 末尾）；`/console/*` 不被 `ndt_` 访问；任意 shell/exec/写 SQL/读密钥永不开放。
- `recover`/`db_restore`/`delete_app`/`db_delete` 二次确认（`secondConfirm:true`）；`bind_domain`/`unbind_domain`/`db_restore` 等需 Console 确认；AI 不可 approve/reject。
- 机密（DB 密码、外部连接串、webhook secret、令牌明文）仅以 `enc:v1:` 存储或在创建响应中返回一次；审计/日志/响应统一脱敏。上传解包拒绝绝对路径/`..`/符号链接/设备文件/未声明产物/超限条目。

## 22. 环境变量表（NEBULA Deploy）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `NEBULA_DEPLOY_ROOT` | 空（真实 `/`） | 宿主根前缀（测试用临时目录重定向）；所有 `/var/lib/nebula`、`/etc/nebula/deploy` 等路径加此前缀 |
| `NEBULA_DEPLOY_RUNTIME` | `auto` | 运行时选择：`auto|docker|systemd|fake` |
| `NEBULA_DEPLOY_FAKE` | 未设 | `1` 时 Runtime/Proxy/Cert/DNS/DB 全部走 fake（测试/演示） |
| `NEBULA_DEPLOY_DB_FAKE` | 未设 | `1` 强制托管库用 sqlite 桩；`NEBULA_DEPLOY_DB_REAL=1` 强制 Docker 驱动；`NEBULA_DEPLOY_DB_DRIVER` 可覆盖驱动名 |
| `NEBULA_DEPLOY_SERVER_IP` | 自动探测 | 服务器公网/对外 IP（DNS 期望值、`tempUrl` 主机）；设置 `serverIp` 优先于环境变量以外来源；`auto` 时自动探测 |
| `NEBULA_DEPLOY_PORT_MIN` / `NEBULA_DEPLOY_PORT_MAX` | `20000` / `29999` | 应用与数据库端口池范围 |
| `NEBULA_DEPLOY_PROXY_PORT` | `30080` | 临时访问地址端口（`/__nd/<app>/`） |
| `NEBULA_DEPLOY_MAX_BUNDLE_MB` | `60` | 单次 multipart 上传/产物包上限（上限 60） |
| `NEBULA_DEPLOY_MAX_UPLOAD_MB` | 同 `MAX_BUNDLE_MB` | 分段上传整体大小上限（≤4096） |
| `NEBULA_DEPLOY_UPLOAD_TTL_MIN` | `60` | 分段上传会话过期分钟 |
| `NEBULA_DEPLOY_ARTIFACT_QUOTA_MB` | `4096` | 产物仓库配额 |
| `NEBULA_DEPLOY_ARTIFACT_RETENTION_DAYS` | `30` | 未使用产物保留天数 |
| `NEBULA_DEPLOY_CONFIRM_TTL_MIN` | `30` | 待确认请求有效期（分钟） |
| `NEBULA_DEPLOY_DEPLOY_TIMEOUT` | `120` | 部署同步等待超时秒 |
| `NEBULA_DEPLOY_IMAGE_<STACK>` | 见 §14.1 | 覆盖某技术栈运行镜像（`STATIC/NODE/NEXT/GO/JAVA/DOTNET`） |
| `NEBULA_DEPLOY_IMAGE_PULL` / `NEBULA_DEPLOY_IMAGE_PULL_TIMEOUT` | 允许 / `300`（秒） | 缺失镜像是否自动拉取及超时 |
| `NEBULA_DEPLOY_APP_UID` / `NEBULA_DEPLOY_APP_GID` | `1000` / `1000` | Docker 模式容器运行 uid/gid（root 服务器） |
| `NEBULA_DEPLOY_DOCKER_STOP_TIMEOUT` | `10` | `docker stop -t` 秒数 |
| `NEBULA_DEPLOY_DB_IMAGE_POSTGRES` / `NEBULA_DEPLOY_DB_IMAGE_MYSQL` | `postgres:16` / `mysql:8` | 托管库镜像（设置 `postgresImage/mysqlImage` 亦可） |
| `NEBULA_DEPLOY_DB_NO_PULL` / `NEBULA_DEPLOY_DB_PULL_TIMEOUT_SEC` / `NEBULA_DEPLOY_DB_WAIT_SEC` | — / — / `40` | 托管库镜像拉取与就绪等待 |
| `NEBULA_DEPLOY_PG_BIN_DIR` / `NEBULA_DEPLOY_MYSQL_BIN_DIR` | 系统 PATH | 外部库/真实迁移使用的 `psql/pg_dump`、`mysql/mysqldump` 所在目录 |
| `NEBULA_DEPLOY_NGINX_BIN` / `NEBULA_DEPLOY_NGINX_CONF_DIR` | `nginx` / `/etc/nginx/conf.d` | nginx 可执行与站点配置目录 |
| `NEBULA_DEPLOY_NGINX_PREFIX` / `NEBULA_DEPLOY_NGINX_MAIN_CONF` / `NEBULA_DEPLOY_NGINX_HTTP_PORT` / `NEBULA_DEPLOY_NGINX_HTTPS_PORT` / `NEBULA_DEPLOY_NGINX_LISTEN_IP` | — | 自定义/临时 prefix nginx 测试用 |
| `NEBULA_DEPLOY_ACME_ROOT` / `NEBULA_DEPLOY_ACME_EMAIL` | `/var/www/nebula-deploy-acme` / 设置 | ACME webroot 目录与邮箱 |
| `NEBULA_DEPLOY_PROXY_REAL` | 未设 | `1` 强制使用真实 nginx 代理（即使 fake 运行时） |
| `NEBULA_DEPLOY_CERT_REAL` | 未设 | `1` 强制 certbot；`0` 强制 fake 自签 |
| `NEBULA_DEPLOY_CERTBOT_MODE` / `NEBULA_DEPLOY_CERTBOT_TEST` / `NEBULA_DEPLOY_CERTBOT_BIN` / `NEBULA_DEPLOY_CERTBOT_CONFIG_DIR` / `NEBULA_DEPLOY_CERTBOT_WORK_DIR` / `NEBULA_DEPLOY_CERTBOT_LOGS_DIR` / `NEBULA_DEPLOY_CERTBOT_HTTP_PORT` | `webroot` / 未设 / `certbot` / 系统默认 | certbot 模式、staging、路径与端口 |
| `NEBULA_DEPLOY_CERT_FAKE_FAIL` / `NEBULA_DEPLOY_CERT_FAKE_FAIL_DOMAIN` | — | 测试注入：`issue|renew` 失败（可限定域名） |
| `NEBULA_DEPLOY_DNS_FAKE` / `NEBULA_DEPLOY_DNS_MODE` / `NEBULA_DEPLOY_DNS_SERVERS` / `NEBULA_DEPLOY_DNS_TIMEOUT_MS` | 未设 / 自动 / 系统 / 5000 | DNS 解析器选择与上游/超时 |
| `NEBULA_DEPLOY_SSE_HEARTBEAT_MS` | `15000` | SSE 心跳间隔（最小 20） |
| `NEBULA_DEPLOY_EVENTS_LIMIT` | `2000` | 事件回放/保留条数上限 |
| `NEBULA_DEPLOY_PREVIEW_TTL_SEC` | `1800` | 预热预览实例默认 TTL |
| `NEBULA_DEPLOY_VERSION_RETENTION` | 设置 `versionRetentionCount`（默认 10） | 回滚时保留的版本数（0=仅 current/previous） |
| `NEBULA_DEPLOY_MAINT_TICK_MS` / `NEBULA_DEPLOY_MAINT_LEASE_SEC` | `1000` / `900` | 维护调度 tik 与 DB 租约 |
| `NEBULA_DEPLOY_DISK_WARN_PERCENT` / `NEBULA_DEPLOY_MIN_FREE_DISK_MB` / `NEBULA_DEPLOY_METRICS_INTERVAL_SEC` | 见 ops 设置 | 覆盖磁盘/采样阈值 |
| `NEBULA_DEPLOY_CONFIG` / `NEBULA_DEPLOY_PROJECT_DIR` / `NEBULA_DEPLOY_SERVER` / `NEBULA_DEPLOY_TOKEN` / `NEBULA_DEPLOY_SKILL_PATH` / `NEBULA_DEPLOY_MCP_PATH` | — | CLI 本地配置：`~/.nebula/deploy.json` 覆盖路径、项目目录、默认服务器/令牌、Skill/MCP 路径 |

## 23. 故障排查

| 现象 | 可能原因 | 排查与处理 |
| --- | --- | --- |
| 发布返回 `503 ND_E_RUNTIME_UNAVAILABLE` | 无 Docker 且无 systemd/root；或镜像不可用 | `docker info`；`GET /console/health` 看 `runtimeBackend`；检查 `NEBULA_DEPLOY_RUNTIME`；安装 docker 或用 systemd；测试环境设 `NEBULA_DEPLOY_RUNTIME=fake` |
| 发布返回 `ND_E_IMAGE_PULL` / `ND_E_RUNTIME_UNAVAILABLE`（image） | 镜像不存在且拉取失败/被禁 | 查看 `details.image/reason/hint`；`POST /console/images/warm`；离线 `docker load` 后 `POST /console/images/load`；或 `NEBULA_DEPLOY_IMAGE_<STACK>` 指定本地已有镜像 |
| Docker 容器启动后立即退出 | 入口路径/工作目录/端口不匹配；只读根文件系统写入 | `GET /agent/apps/{id}/logs?lines=200` 看 `runtime-vN.log`；确认 `startCommand` 相对 `artifacts/`、监听 `$PORT`/`0.0.0.0`；运行期临时文件写 `DATA_DIR` 或 `/tmp` |
| 健康检查失败 `ND_E_HEALTH_FAILED` | 应用未监听 `127.0.0.1:<port>` / 绑定 `localhost`；健康路径非 2xx | 日志尾部见 `error.details.logTail`；把应用监听地址改为 `0.0.0.0`；调整 `nebula.config.json` `health.path`/`timeoutSec`；旧版本自动保持服务 |
| `ND_E_HEALTH_CONFIG`（缺少环境变量） | bundle `databases[].env` 变量名与应用读取不一致 | 按 `details.missingEnv`/`hint` 修改 `nebula.config.json` 的 `databases[].env` 后重新 `nebula pack`；用 `.env.example` 或源码 `process.env`/`os.Getenv` 让 pack 自动探测 |
| 迁移失败 `ND_E_MIGRATION_FAILED` | SQL 语法/表不存在/约束冲突；已应用迁移被改写（`checksum_changed`） | 看 `error.details.failedMigration.{name,line,error,rolledBack}`；先 `nebula migrate --dry-run` 验证；不要修改已应用的迁移文件（新增迁移代替）；如需回滚数据用 `recover`（二次确认） |
| 迁移 dry-run 全部 `dry_run_skipped` | MySQL 真实库含 DDL（隐式提交无法回滚）或外部库 | 属预期行为，见 `warnings`；在 staging 验证或手工备份后发布 |
| `ND_E_QUOTA` 发布被拦截 | 内存/CPU/pids/磁盘配额不足或系统磁盘低于阈值 | 看 `details.resource` 与 `details.hint`；`GET /console/apps/{id}/usage`；`PUT /console/apps/{id}/quota` 调大配额或清理 `data/backups`；`GET /console/ops-settings` 调整 `minFreeDiskMb` |
| `409 ND_E_DEPLOY_BUSY` | 同一应用正在发布/回滚/恢复 | 等待完成（`app_status` 的 `health.history`/部署列表），或带 `?wait=1` 排队重试 |
| `403 ND_E_TOKEN_SCOPE` | 令牌 `applications` 不含该应用，或 `actions` 不含所需类别 | `GET /console/tokens` 查看作用域；`POST /console/tokens/{id}/rotate` 带新 `actions`/`apps` 或新建令牌 |
| 上传 `ND_E_UPLOAD_*`（EXPIRED/ABORTED/INCOMPLETE/CHUNK_HASH/CORRUPT） | 会话过期/已中止/缺分块/分块或整体哈希不符 | `GET /agent/uploads/{id}` 查看 `missing`，重传缺失分块或重新 `init`（同 sha 可断点续传）；确认 `X-Chunk-Sha256` 与文件一致；过期后重新 `init` |
| 上传 `ND_E_TOO_LARGE` / `ND_E_QUOTA`（artifacts） | 超过 `MAX_UPLOAD_MB`/`MAX_BUNDLE_MB` 或产物仓库/磁盘配额 | 增大 `NEBULA_DEPLOY_ARTIFACT_QUOTA_MB`、`POST /console/uploads/cleanup` 清理过期会话；或调大 `NEBULA_DEPLOY_MAX_UPLOAD_MB`（≤4096） |
| Webhook 投递失败 / `ND_E_VALIDATION ssrf_blocked` | 目标为内网/环回/元数据地址被 SSRF 拦截；或对端非 2xx | 本地测试订阅设 `allowPrivate:true`（或全局 `webhookAllowPrivate`）；`GET /console/webhooks/{id}/deliveries` 看 `attempts/lastStatusCode/lastError`；核对接收端使用原始 body 做 HMAC-SHA256 校验 `X-Nebula-Signature` |
| Webhook 重试次数过多/太慢 | `maxAttempts`/`retryBaseMs` 配置 | `PATCH /console/webhooks/{id} {maxAttempts,retryBaseMs,timeoutMs}`；当前退避 `retryBaseMs * 2^(n-1)` 上限 5 分钟 |
| 域名一直 `pending_dns` / `dns_error` | DNS A/AAAA 未指向 `serverIp`；`www:true` 时主域或 www 之一未解析；fake 模式需 `POST /console/domains/fake-dns` | `check_domain` 返回 `resolvedIps`/`hint`/`lastError`；核对 `GET /console/settings` 的 `serverIp`（可 `PATCH {"serverIp":"auto"}` 自动探测）；`dnsCheckMode` 设置；`POST /console/domains/recheck` |
| 域名 `issue_error` | certbot 失败（80 不可达/域名未解析/webroot 权限/限流）或 `nginx -t` 失败 | `lastError` 查看 certbot/nginx stderr；`NEBULA_DEPLOY_CERTBOT_TEST=1` 先 staging 验证；`GET /console/proxy/preview?appId=` 检查生成的 nginx 配置；确认 `NEBULA_DEPLOY_ACME_ROOT` 可写与 80 端口可达；修正后 `check_domain` 重试 |
| 临时地址 `/__nd/<app>/` 404/502 | nginx 未 reload/配置未写入；应用未运行；静态根目录缺 `index.html` | `GET /console/proxy/routes`（fake）或 `nginx -t` 查看真实配置；检查 `nginx -s reload` 权限；`app_status` 确认 `status=running`；查看 `logs/deploy.log` |
| 预热实例启动失败或端口未释放 | 版本不存在/为 failed；端口池耗尽；预览 TTL 到期已被 GC | 查看 `POST .../preheat` 返回 `ND_E_VERSION_NOT_FOUND`/`ND_E_START_FAILED`/`ND_E_HEALTH_FAILED`；`GET .../previews?status=running`；`POST .../previews/{id}/stop`；检查 `nd_ports` 是否有残留行 |
| 服务重启后出现 `ND_E_INTERRUPTED` 部署 | 发布/恢复中途进程被杀 | 属崩溃收敛（`GET /console/recovery` 摘要）；确认旧版本正常服务后重试发布；如需恢复数据 `recover`（二次确认） |
| SSE 一直无事件/断开 | 代理缓冲/超时；游标已过期（事件超过保留上限） | 确认反代对 `text/event-stream` 关闭缓冲（本插件生成配置已含 `proxy_buffering off`）；用 `Last-Event-ID` 或 `/console/events/poll` 轮询兜底；`NEBULA_DEPLOY_EVENTS_LIMIT` |
| 真实数据库查询/迁移报找不到 `psql`/`mysql` | 本机未安装客户端或不在 PATH | 安装 `postgresql-client`/`default-mysql-client` 或设置 `NEBULA_DEPLOY_PG_BIN_DIR`/`NEBULA_DEPLOY_MYSQL_BIN_DIR`；fake 模式（`NEBULA_DEPLOY_FAKE=1`）使用 sqlite 桩无需客户端 |
| 轮换令牌后旧令牌 401 | 预期：默认立即吊销 | 需要平滑过渡用 `graceSeconds`（旧令牌在宽限期内仍可用，到期自动失效）；新令牌明文只在轮换响应中返回一次 |
| 审计/日志想确认是否泄露机密 | — | `GET /console/audit?limit=200` 搜索 `ndt_`/`enc:v1:`/`postgres://`/`mysql://`；任何应返回 401/403 的入口可用 `verify-deploy-v1.mjs` 的脱敏断言复核 |
| 验证脚本某用例 SKIP | 对应 v1 包尚未合并/接口 404 | 看脚本输出「SKIP 清单」原因；合并对应分支后重跑；`V1-INTEGRATION.md` §3 有路由冲突消解说明 |

## 24. v1 验证脚本

```bash
go build ./cmd/nebula
go test ./internal/nebulaedeploy/... ./internal/plugins/...
node scripts/verify-deploy-v1.mjs                 # v1 总集成验收（fake 模式，端口 3240，24 项：PASS/FAIL/SKIP 汇总表 + SKIP 清单，退出码 0/1）
node scripts/verify-deploy-v1.mjs --skip-build --bin /tmp/nebula --port 3245 --port-min 25400 --port-max 25599
# 各包专项脚本（合并后）
node scripts/verify-deploy-docker.mjs             # 默认 fake；NEBULA_DEPLOY_DOCKER_REAL=1 真实 Docker
node scripts/verify-deploy-proxy.mjs              # 默认 fake；NEBULA_DEPLOY_PROXY_REAL=1 真实 nginx 临时 prefix
node scripts/verify-deploy-db.mjs                 # 默认 fake；NEBULA_DEPLOY_DB_REAL=1 真实容器
node scripts/verify-deploy-upload.mjs             # 分段/断点/去重/大文件
node scripts/verify-deploy-migrate.mjs            # 迁移事务/dry-run/历史/快照/recover/崩溃收敛
node scripts/verify-deploy-ops.mjs                # 配额/用量/项目批量/webhook/维护任务
node scripts/verify-deploy-realtime.mjs           # SSE/预热/版本/令牌作用域与轮换
node scripts/verify-deploy-ui-v1.mjs              # Playwright：DeployPanel v1
node scripts/verify-deploy-cli-v1.mjs             # CLI/MCP/Skill/安装脚本 v1
```
