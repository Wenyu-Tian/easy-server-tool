# NEBULA Deploy 本地侧资料（CLI / MCP / Skill）

本目录是 NEBULA Deploy（`nebula-deploy` 插件）在**小白用户本机**上的接入资料：

| 文件 | 作用 |
| --- | --- |
| `mcp/nebula-deploy-mcp.mjs` | 本地 stdio MCP 服务器（薄封装，Node.js ≥ 18，零第三方依赖，协议 `2024-11-05`） |
| `skill/nebula-deploy/SKILL.md` | 给 AI 工具（Claude Code / Codex / WorkBuddy）的 Skill：如何识别项目、本地验证、发布、失败处理、需确认操作 |
| `../../scripts/install-deploy-ai.sh` | 一键把 Skill 与 MCP 配置写入本机 AI 工具（可 `--dry-run`，幂等，自动备份） |
| `../../scripts/install-linux.sh` | 服务器安装脚本：安装完后默认（`--no-deploy-ai` 可关闭）安装本资料到 `/opt/nebula/deploy/`、生成部署令牌并调用 `nebula install-ai` |

对应的 `nebula` CLI 子命令在 `internal/nebulaedeploy/cli/`，同一个 Go 二进制（`cmd/nebula`）分发。
所有子命令都支持 `--json` 结构化输出与统一退出码（见下）。

## 1. 小白三步

```bash
# 在服务器上安装 NEBULA Console（默认会装好 AI 接入）
sudo scripts/install-linux.sh --binary dist/bin/nebula-linux-amd64 --port 3000

# 在开发机（或服务器本机）写入 AI 工具配置（如果安装脚本没有自动完成）
scripts/install-deploy-ai.sh --server http://<服务器地址>:3000 --token ndt_你的部署令牌

# 打开 Claude Code / Codex / WorkBuddy，说：
#   「帮我把这个项目发布上线」
```

AI 会自动执行 `nebula doctor` → `nebula pack` → `nebula deploy` → `nebula status`，
域名/恢复等破坏性操作会停下来请你在 Console 页面确认。

## 2. CLI 命令速查（`nebula <子命令> --help` 有每一项的详细中文说明）

### 本地（不需要服务器）
- `nebula doctor [--json]` — 探测本机构建工具与项目技术栈，给出缺失工具的中文安装建议（缺必需工具退出码 3）。
- `nebula pack [--dir DIR] [--out DIR]` — 本地构建 + 本地验证 + 生成 `.nebula/build/bundle.json` 与 `.nebula/dist/<app>-<ts>.ndpack`。
  - 支持全部技术栈：`static`、`node`、`next`（standalone）、`go`（交叉编译 linux 目标架构）、`java`（可执行 jar/war）、`dotnet`（`dotnet publish`，RID 可配）。
  - 本地验证：静态站检查 `index.html`；进程类在 43100–43999 随机端口启动并等待 `health.path`；`verifyCommand` 先执行。
  - 临时数据库：`databases[]` 非空时优先用本机 Docker/Podman 起一次性 `postgres:16`/`mysql:8`（验证后销毁）；也可 `nebula dev-db start` 或 `nebula pack --db-url-env NAME` 指定本机临时库；**始终拒绝连接非 localhost 的线上库**，不把发现的值写进 bundle。
  - 数据库变量名探测（只记录变量名与来源，绝不记录值）：`.env*`、`docker-compose*.yml`、Prisma/Drizzle/Knex/TypeORM、Spring `application.*`、.NET `appsettings*.json`、Go（`os.Getenv`/`viper`/`envconfig`）、JS/TS（`process.env`/`import.meta.env`）、Python（`os.environ`/pydantic `env(...)`）、Java `System.getenv`。找不到用 `DATABASE_URL`，只探测到分项变量则用 `DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD`。
  - 常用 `nebula.config.json` 字段：`app, stack, entry, port, health, buildCommand, verifyCommand, staticDir, env, databases, startCommand, migrationsDir, targetArch, next.autoStandalone, dotnetSelfContained, dotnetRid, dotnetProject, javaWar`。
- `nebula dev-db start|status|url|stop` — 本机 Docker 临时数据库（仅监听 127.0.0.1），配合 `--db-url-env`。
- `nebula login --server URL --token ndt_...` — 写入 `~/.nebula/deploy.json`（0600）。
- `nebula link <appId>` / `nebula project` — 绑定/查看本地 `.nebula/project.json`。
- `nebula install-ai [--server URL --token ndt_...] [--targets claude,codex,workbuddy] [--dry-run] [--project-skill]` — 幂等写入 Skill 与 MCP 配置。
- `nebula mcp [--json]` — 打印本地 stdio MCP 与远程服务端 MCP 的接入说明/配置片段。

### 发布（Agent API，需 `login` 或 `--server/--token`）
- `nebula deploy [--force] [--snapshot] [--environment staging]` — 打包并发布；大产物（默认 >8MB，`NEBULA_DEPLOY_CHUNK_THRESHOLD_MB` 可调）自动分段上传 + 断点续传 + 分块重试；旧服务器自动回退单请求上传。
- `nebula status`、`nebula logs [--follow]`、`nebula versions`、`nebula preheat [--version N] [--ttl 秒]`、`nebula snapshots`、
  `nebula rollback [--to N]`、`nebula recover [--wait] [--yes-second]`、`nebula deployments`、`nebula list_apps`、`nebula confirm <CFM_ID> [--wait]`。
- 域名：`nebula bind_domain --domain D [--www]`、`nebula check_domain [--domain D]`、`nebula unbind_domain --domain D`、`nebula domain list`。
- 数据库：`nebula db overview`、`nebula db query --db ID --sql "SELECT ..."`、`nebula db backup --db ID`、`nebula db backups --db ID`、`nebula db restore --db ID --backup BKP_ID [--wait]`；别名 `db_overview/db_query/db_backup/db_list_backups/db_restore`。
- 管理（Console API，需要主机 API 令牌 `--admin-token` / `NEBULA_DEPLOY_ADMIN_TOKEN`）：
  - `nebula token list|create|rotate|revoke|cleanup|rotate-self`
  - `nebula webhook list|create|update|delete|test|deliveries|events`
  - `nebula project list|create|show|deploy|status|rollback|delete`
  - `nebula batch status|deploy|rollback --project PRJ_ID [--dir DIR --app APP_ID ... | --manifest FILE]`
  - `nebula db external register --name NAME --engine postgres|mysql --url URL [--test]`
  - `nebula maintenance [run]`、`nebula audit`、`nebula usage`、`nebula quota`、`nebula alerts`
- 本机初始化：`nebula deploy-admin-init` — 为安装脚本创建默认部署令牌并写入 `~/.nebula/deploy.json`。

### 输出、错误码与退出码

加 `--json` 时，所有命令输出 JSON：成功 `{ok:true, ...}`（含 `exitCode:0`），失败 `{ok:false, error, code, hint?, details?, exitCode}`。

| 退出码 | 对应错误码 | 含义 |
| --- | --- | --- |
| 0 | — | 成功 |
| 1 | 其他 `ND_E_*` | 一般错误 / 服务器返回错误 |
| 2 | — | 参数或用法错误 |
| 3 | `ND_E_LOCAL_TOOL_MISSING` | 本地缺少构建工具 |
| 4 | `ND_E_LOCAL_VERIFY` | 本地构建或验证失败 |
| 5 | `ND_E_LOCAL_NOT_CONFIGURED` | 未配置服务器或令牌 |
| 6 | `ND_E_UNAUTHORIZED` / `ND_E_TOKEN_SCOPE` | 令牌无效/权限不足 |
| 7 | `ND_E_APP_NOT_FOUND` | 找不到应用 |
| 8 | `ND_E_SERVER_MISMATCH` | 本地绑定与当前服务器不一致 |

契约错误码表见 `docs/designs/ai-deploy-plugin/CONTRACT.md` §12。

## 3. 本地 MCP（stdio）说明

- 启动：`node packaging/deploy/mcp/nebula-deploy-mcp.mjs`（AI 工具以 stdio 方式拉起；每行一条 JSON-RPC 2.0）。
- 配置读取顺序：环境变量 `NEBULA_DEPLOY_SERVER` / `NEBULA_DEPLOY_TOKEN`（及可选 `NEBULA_DEPLOY_ADMIN_TOKEN`）> `~/.nebula/deploy.json`（或 `NEBULA_DEPLOY_CONFIG`）。
- 协议：MCP `2024-11-05`，实现 `initialize`、`ping`、`tools/list`、`tools/call`，忽略 `notifications/*`；未知方法 `-32601`，非法参数 `-32602`，解析失败 `-32700`。
- 工具（47 个）：
  - 基础 18：`list_apps`、`resolve_app`、`deploy`、`rollback`、`recover`、`app_status`、`app_logs`、`confirm_status`、`bind_domain`、`check_domain`、`unbind_domain`、`db_overview`、`db_query`、`db_backup`、`db_list_backups`、`db_restore`、`delete_app`、`list_deployments`；
  - v1 扩展：`status`、`logs`、`versions`、`preheat`、`list_previews`、`stop_preview`、`snapshots`、`migrations`、`migration_dry_run`、`usage`、`quota_get`、`quota_set`、`token_list/create/rotate/revoke`、`webhook_list/create/update/delete/test/deliveries`、`project_list/create/status`、`batch_deploy`、`batch_rollback`、`db_external_register`、`maintenance_run`。
- 转发路径：基础工具转发到服务端 MCP（`POST /agent/mcp`）；`deploy` 自动发现本地 `bundle.json` 与最新 `.ndpack`，大产物走分段上传（`/agent/uploads/*`）再按 `artifactId` 发布；v1 只读/发布工具转发到对应 Agent REST；Console 管理工具（token/webhook/project/batch/db_external）需要 `NEBULA_DEPLOY_ADMIN_TOKEN`。
- 错误以 MCP `isError:true` + 结构化 JSON 文本返回（`{ok:false, code, error, message, details?, status?}`），未知工具/未配置也会返回 `isError:true`。
- 自检：`node nebula-deploy-mcp.mjs --check`（打印配置与 `GET /agent/me` 结果）；`--tools` 列出工具清单；`--version` 打印版本。

## 4. Skill 与 AI 工具配置位置

| 工具 | Skill | MCP 配置 |
| --- | --- | --- |
| Claude Code | `~/.claude/skills/nebula-deploy/SKILL.md`（`--project-skill` 时也写 `<项目>/.claude/skills/...`） | `~/.claude.json` 的 `mcpServers.nebula-deploy` |
| Codex | `~/.codex/skills/nebula-deploy/SKILL.md` | `~/.codex/config.toml` 的 `[mcp_servers.nebula-deploy]`（及 `.env` 子表） |
| WorkBuddy | `~/.workbuddy/skills/nebula-deploy/SKILL.md` | `~/.workbuddy/mcp.json` 的 `mcpServers.nebula-deploy` |

`install-ai` 幂等：内容一致的 Skill 不重写（`action:"unchanged"`）；JSON/TOML 配置只更新 `nebula-deploy` 项，保留已有其它键；`--dry-run` 不写任何文件。

## 5. 环境变量

| 变量 | 作用 |
| --- | --- |
| `NEBULA_DEPLOY_SERVER` / `NEBULA_DEPLOY_TOKEN` | 覆盖 `~/.nebula/deploy.json` 的服务器地址与部署令牌 |
| `NEBULA_DEPLOY_ADMIN_TOKEN` | 主机 API 令牌（`nb_...`），Console 管理命令/MCP 管理工具使用 |
| `NEBULA_DEPLOY_CONFIG` | 自定义配置文件路径 |
| `NEBULA_DEPLOY_PROJECT_DIR` | 默认项目目录 |
| `NEBULA_DEPLOY_CHUNK_THRESHOLD_MB` | 超过多少 MB 走分段上传（默认 8） |
| `NEBULA_DEPLOY_CHUNK_SIZE_KB` | 分段大小 KB（默认 4096，范围 64–16384） |
| `NEBULA_DEPLOY_NO_CHUNK_UPLOAD=1` | 禁用分段上传（始终单请求） |
| `NEBULA_DEPLOY_DB_URL_ENV` / `--db-url-env NAME` | 指定环境变量为本机临时库连接串（仅 localhost） |
| `NEBULA_DEPLOY_FOLLOW_TIMEOUT_SEC` | `logs --follow` 最长跟随秒数 |
| `NEBULA_DEPLOY_MCP_TIMEOUT_MS` | 本地 MCP HTTP 超时（默认 180000） |

## 6. 验证

```bash
go build ./cmd/nebula
go test ./internal/nebulaedeploy/...
node scripts/verify-deploy-cli.mjs        # 原有 13 项
node scripts/verify-deploy-cli-v1.mjs     # v1 专项：技术栈 pack/变量探测/分段上传/新子命令/install-ai/MCP/doctor
node scripts/verify-shield-install.mjs    # 安装脚本与打包回归
```

`verify-deploy-cli-v1.mjs` 会分别用各技术栈 fixture 验证识别与产物结构：
static / node / go / dotnet 本机真实构建 + 本地健康检查；next / java 在缺少 npm 依赖缓存或 JDK/Maven 时
对产物结构与 bundle 生成做 fixture 测试（自动 SKIP 真实构建并注明原因）。
