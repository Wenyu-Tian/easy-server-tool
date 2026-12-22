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

## 14. v1 真实 Docker 运行时与镜像缓存（docker-real 工作包）

- **运行镜像表（可配置默认值）**：`static=nginx:alpine`、`node/next=node:24-alpine`、`go=debian:bookworm-slim`、`java=eclipse-temurin:21-jre`、`dotnet=mcr.microsoft.com/dotnet/aspnet:8.0`。优先级：环境变量 `NEBULA_DEPLOY_IMAGE_<STACK>` > Console 设置 `images`（`PATCH /console/settings {"images":{"node":"node:22-alpine"}}`）> 默认表。
- **镜像缓存/拉取**：每次 `Start` 先 `docker image inspect`，命中本地缓存即跳过拉取；缺失且 `NEBULA_DEPLOY_IMAGE_PULL` 未禁用（默认允许，超时 `NEBULA_DEPLOY_IMAGE_PULL_TIMEOUT` 默认 300s）时自动 `docker pull`；拉取失败返回结构化 `ND_E_IMAGE_PULL`（`details: {image, stack, pullEnabled, reason, hint}`，提示可用 `docker load` 离线导入或改配置镜像名）。
- **镜像管理接口/CLI**：`GET /console/images`、`POST /console/images/warm`（`{stacks?:[]}`）、`POST /console/images/load`（`{path}` → `docker load -i`）；Agent：`GET /agent/images`（reader）、`POST /agent/images/warm|load`（admin）；CLI：`nebula images [--stacks ...] [--warm] [--load ARCHIVE.tar] [--json]`。
- **Docker 容器隔离**：每版本独立容器 `nebula-deploy-<user>-<app>-v<N>`，私网 `nebula-deploy-<user>`，`--read-only` + `--tmpfs /tmp:rw,nosuid,nodev,size=64m`、`--cap-drop ALL`、`--security-opt no-new-privileges`、`--memory/--cpus/--pids-limit`（应用配额上限内，bundle 只能调小）、非 root `--user <uid>:<gid>`（root 服务器固定 1000:1000，可用 `NEBULA_DEPLOY_APP_UID/GID` 覆盖）、`-v releases:/app:ro -v data:/data:rw`、仅发布 `127.0.0.1:<port>`、不挂载 docker socket 或任意外部路径；机密经 0600 临时 `--env-file`（启动后立即删除），容器内 `DATA_DIR=/data`、`HOME=/tmp`，不透出宿主路径；`--log-driver json-file` 并后台 `docker logs -f` 采集到 `logs/runtime-v<N>.log`（`/agent/apps/{id}/logs` 可读）；健康检查在宿主侧探测 `127.0.0.1:<port>`；`docker stop -t <NEBULA_DEPLOY_DOCKER_STOP_TIMEOUT|10>` 优雅退出、切换后 `rm` 旧容器；静态站点在 Docker 模式用 `nginx:alpine` 容器（只读根 + tmpfs + 只读挂载 release 的 static root + 运行期生成的只读 nginx.conf），宿主侧 HTTP 健康探测。
- **systemd 真实路径**：`RenderSystemdUnit` / `RenderSystemdEnvFile` / `SystemdUserAddArgs` 纯函数（无 root 可单测）：独立无登录用户 `nd-<user>-<slug>`（`useradd --system --no-create-home --shell /usr/sbin/nologin --user-group`）、`ProtectSystem=strict`、`ProtectHome=yes`、`PrivateTmp/PrivateDevices`、`ReadOnlyPaths=<releases>`、`ReadWritePaths=<data> <logs>`、`CapabilityBoundingSet=`、`NoNewPrivileges=yes`、`MemoryMax/CPUQuota/TasksMax`、`Restart=on-failure`、`EnvironmentFile` 以 root:root 0600 `install`（`EnvironmentFile` 由 systemd 读取，服务用户不可读）；日志优先读 `logs/runtime-vN.log`（journalctl 跟随采集），回退 `journalctl -u`。
- **验证**：`node scripts/verify-deploy-docker.mjs`（默认 fake，无特权通过；`NEBULA_DEPLOY_DOCKER_REAL=1` 走真实 Docker 端到端：镜像列表/覆盖校验/warm 缓存命中/真实拉取 `NEBULA_DEPLOY_VERIFY_PULL=1`/离线 docker load/静态站 nginx 容器 v1→v2→回滚/Node 容器 v1→v2 蓝绿+失败自动回滚/`/data` 持久化/日志采集/容器安全参数 inspect/`ND_E_IMAGE_PULL`/stop-start-delete 清理）；`go test ./internal/nebulaedeploy/...` 覆盖 `buildDockerRunArgs`、containerCommand、env 渲染、systemd unit/env 生成、镜像优先级与结构化错误。
