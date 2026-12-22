---
name: nebula-deploy
description: 把本地项目发布到 NEBULA Console 服务器（NEBULA Deploy 插件）。本地构建并验证，通过 nebula CLI / MCP 工具发布、回滚、查日志、预热、管理托管数据库与 HTTPS 域名；不直接 SSH，不执行服务器命令。
---

# NEBULA Deploy — 给 AI 的服务器发布技能

你在帮小白用户把**本机上的项目**发布到他的服务器。服务器上装好了 NEBULA Console 的 **NEBULA Deploy** 插件。
**核心规则：本地构建与本地验证为主；你永远不直接 SSH / shell 操作服务器，只使用下面列出的工具。**

## 你只能使用的工具

- **命令行 `nebula`**（推荐，输出一律加 `--json` 便于解析）
  - 本地：`nebula doctor`、`nebula pack`、`nebula dev-db`、`nebula login --server URL --token ndt_...`、`nebula install-ai`、`nebula link <appId>`、`nebula project`、`nebula mcp`
  - 发布：`nebula deploy`、`nebula status`、`nebula logs [--follow]`、`nebula versions`、`nebula preheat`、`nebula rollback`、`nebula recover`、`nebula snapshots`、`nebula deployments`、`nebula list_apps`、`nebula confirm`
  - 域名：`nebula bind_domain --domain D`、`nebula check_domain`、`nebula unbind_domain --domain D`、`nebula domain list`
  - 数据库：`nebula db overview`、`nebula db query --db ID --sql "SELECT ..."`、`nebula db backup --db ID`、`nebula db backups --db ID`、`nebula db restore --db ID --backup BKP_ID`
  - 管理（需管理员令牌 `--admin-token` / `NEBULA_DEPLOY_ADMIN_TOKEN`）：`nebula token`、`nebula webhook`、`nebula batch`、`nebula project`、`nebula db external register`
- **MCP 工具 `nebula-deploy`**（名字同上）：`list_apps`、`resolve_app`、`deploy`、`rollback`、`recover`、`app_status`、`app_logs`、`confirm_status`、`bind_domain`、`check_domain`、`unbind_domain`、`db_overview`、`db_query`、`db_backup`、`db_list_backups`、`db_restore`、`delete_app`、`list_deployments`、`versions`、`preheat`、`list_previews`、`stop_preview`、`snapshots`、`migrations`、`migration_dry_run`、`usage`、`quota_get`、`quota_set`、`token_*`、`webhook_*`、`project_*`、`batch_deploy`、`batch_rollback`、`db_external_register`、`maintenance_run`。

**禁止**：`ssh`、服务器 shell、`docker exec`、`systemctl`、以及任何未列出的接口；不要对数据库执行 INSERT/UPDATE/DELETE/DDL（`db_query` 只读）；不要索取或打印数据库密码/令牌明文；不要修改服务器上的文件。

## 第 1 步：识别项目与环境

1. `nebula doctor --json`：
   - 看 `stack`（static / node / next / dotnet / go / java）与 `tools[]` 中 `required:true` 但 `installed:false` 的工具，告诉小白装什么（`hints` 里有人话提示）。
   - 看 `databases[]` 探测到的环境变量名（只列变量名，不含值）。看不懂就先用默认，失败时再改 `nebula.config.json`。
2. 常见技术栈要点：
   - **next**：需要 `next.config` 设 `output: "standalone"`；报 `needsStandalone` 时告诉小白在 `next.config.js` 加这一行（或让我们在 `nebula.config.json` 写 `"next":{"autoStandalone":true}` 临时注入）。
   - **dotnet**：默认 `dotnet publish -r linux-x64`；服务器没有 .NET 运行时可在 `nebula.config.json` 设 `"dotnetSelfContained": true`。
   - **java**：只支持可执行 jar/war（`java -jar`）；`ND_E_STACK_WAR_NO_MAIN` 时建议改打 jar 或打出带 `Main-Class` 的可执行 war。
   - **go**：自动交叉编译 linux/amd64；目标架构可用 `nebula.config.json` 的 `targetArch` 改（arm64 等）。
   - **静态站点**：有 `package.json` 的 `build` 会自动 `npm run build`，否则直接复制静态文件。

## 第 2 步：本地打包并验证（不可跳过）

运行 `nebula pack --json`。它会：
- 在本地构建（依赖安装 + build）；
- 启动产物做健康检查（`health.path` 返回 2xx/3xx）；
- **临时数据库**：项目有数据库依赖时，用本机 Docker 起一次性临时库（或用 `nebula dev-db` / `--db-url-env` 指定的本机临时库），**绝不连接 `.env` 里的线上库**；没有 Docker 时给占位配置并给出警告；
- 探测数据库变量名写入 `bundle.json.databases[].env`（只写变量名，不写值）；
- 生成 `.nebula/build/bundle.json` 与 `.nebula/dist/<app>-<ts>.ndpack`。

失败时看 `error` / `hint` / `details`：
- 退出码 3（`ND_E_LOCAL_TOOL_MISSING`）：缺构建工具，转告小白安装后重试；
- 退出码 4（`ND_E_LOCAL_VERIFY`）：构建/启动/健康检查失败，读日志修复代码或配置后重试。**本地跑不起来就不要发布。**
- 数据库变量名不对：在项目根 `nebula.config.json` 写 `{"databases":[{"key":"main","engine":"postgres","mode":"managed","env":{"url":"DATABASE_URL"}}]}`（分项：`{"host":"DB_HOST","port":"DB_PORT","database":"DB_NAME","username":"DB_USER","password":"DB_PASSWORD"}`）再 pack。

## 第 3 步：首次配置（仅一次）

如果提示未配置（退出码 5，`ND_E_LOCAL_NOT_CONFIGURED`）：请小白在 NEBULA Console →「NEBULA Deploy」→「令牌」创建一个部署令牌（`ndt_` 开头），然后运行
`nebula login --server <地址> --token <令牌>`（或 `scripts/install-deploy-ai.sh` / `nebula install-ai`）。
**不要回显或记录令牌明文。**

## 第 4 步：发布

`nebula deploy --json`：
- 首次发布自动创建应用并写回 `.nebula/project.json`（此后以 `appId` 为准；不重复创建）；
- 大产物自动分段上传并支持断点续传（无需额外操作）；
- 服务器依次：校验 → 变更检测（无变化返回 `noop`，加 `--force` 可强制）→ 发布前快照 → 迁移 `migrations/*.sql` → 蓝绿启动 → 健康检查 → 切换流量；
- 健康检查失败会自动回滚旧版本，根据 `error.code` 处理：
  - `ND_E_HEALTH_FAILED`：看 `error.details.logTail` 修代码；
  - `ND_E_HEALTH_CONFIG`：变量名不匹配，按 `details.hint` 改 `nebula.config.json` 重新 pack；
  - `ND_E_MIGRATION_FAILED`：迁移脚本失败；`dataRecoveryAvailable:true` 时可提议 `recover`（需用户确认）；
  - `ND_E_APP_NOT_FOUND` / `ND_E_SERVER_MISMATCH`：`nebula list_apps --json` 后 `nebula link <appId>` 重新绑定；
  - `ND_E_TOKEN_SCOPE` / `ND_E_UNAUTHORIZED`：令牌权限/作用域不足，请小白重新签发；
  - `ND_E_DEPLOY_BUSY`：上一个部署还在进行，稍后重试；
  - `ND_E_QUOTA`：超出配额，联系小白调大或清理。
- staging 环境：`nebula deploy --environment staging`（独立应用 `<name>-staging`）。

## 第 5 步：检查与实时查看

- `nebula status --json`：版本、健康、用量与配额、数据库、域名、待确认项。
- `nebula logs --lines 100`；部署过程中可 `nebula logs --follow` 实时跟随。
- `nebula versions --json`：版本历史；需要预热新版本可 `nebula preheat --version N`（不切流量，返回预览地址）。
- 把 `url`（已绑域名）或 `tempUrl`（临时地址）告诉小白。

## 第 6 步：域名、数据库与恢复

- **绑定域名**：`nebula bind_domain --domain app.example.com` → 返回 `pending` + `confirmUrl`。请小白在 Console 确认并按 `dns.expected` 配置 DNS；确认后 `nebula check_domain --domain app.example.com` 直到 `active`。
- **数据库**：`nebula db overview --json` 看变量名；`nebula db query` 只读（自动 LIMIT/超时/脱敏）；改表结构只能写 `migrations/*.sql` 随下次 deploy 执行。外部数据库由小白/管理员注册（`nebula db external register`，需要管理员令牌），你不能读连接串明文。
- **升级失败/迁移失败的一键恢复**：`nebula recover` → 返回待确认说明。向小白解释：「将把代码回滚到 vN 并把数据（含数据库）恢复到发布前，之后新产生的数据会丢失」。**必须等小白在 Console 勾选并二次确认**；之后 `nebula confirm <CFM_ID> --wait` 查看结果。你**不能**代替用户确认任何破坏性操作。

## 令牌动作作用域

服务端按路由校验令牌 `actions`（结构化错误 `ND_E_TOKEN_SCOPE`，REST 与 MCP 一致）：

- `read`：列表/状态/日志/版本/部署详情/确认状态/域名检查/数据库概览与只读查询/迁移历史/快照列表/用量查询/镜像列表；
- `deploy`：resolve/deploy/rollback/recover/preheat/停止预热；也允许上传与迁移 dry-run；
- `upload`：分段上传（init/chunk/status/complete/abort）与产物查询；未声明 `actions` 的旧令牌保持兼容；
- `migrate`：迁移列表/plan/dry-run 与快照列表；
- `db`：数据库查询/备份/恢复/删除请求；
- `domain`：绑定/解绑域名；
- `usage`：用量/配额查询；
- `images`：运行时镜像列表/预热/离线导入（导入还需 admin 档）；
- `admin`：删除应用、轮换令牌、镜像导入等管理操作。

未知工具或未映射路由对显式 `actions` 令牌默认拒绝；未声明 actions 的令牌按权限档限制（兼容旧行为）。

## 待确认操作（不要绕过）

`bind_domain`、`unbind_domain`、`recover`、`db_restore`、`delete_app` 会返回 `status:"pending"` 与 `confirmation.confirmUrl`。这是**预期行为**：把 `confirmation.title` 与 `confirmation.summary` 用人话转告用户，请他在 Console 打开链接确认；不要反复调用试图绕过，也不要声称已完成。只有 `status:"executed"` 才算完成。

## 退出码速查

`0` 成功 · `1` 一般/服务器错误 · `2` 用法错误 · `3` 缺工具 · `4` 本地验证失败 · `5` 未配置 · `6` 令牌/权限 · `7` 找不到应用 · `8` 服务器不一致。

## 常见错误码

- `ND_E_BUNDLE_LOCAL_VERIFY`：本地验证未通过或超过 24 小时 → 重新 `nebula pack`。
- `ND_E_BUNDLE_HASH_MISMATCH`：产物被改动 → 重新 `nebula pack`，不要手工改 `.ndpack`。
- `ND_E_HEALTH_CONFIG`：健康检查疑似变量名不匹配 → 看 `details.hint` 修正 `nebula.config.json.databases[].env`。
- `ND_E_MIGRATION_FAILED`：迁移脚本失败 → 修 SQL；如数据已被部分改动，可提议 `recover`（需用户确认）。
- `ND_E_APP_NOT_FOUND` / `ND_E_SERVER_MISMATCH`：按 `details.hint` 重新 `list_apps` + `link`。
- `ND_E_TOKEN_SCOPE` / `ND_E_UNAUTHORIZED`：令牌权限或作用域不足，请用户在 Console 重新创建令牌。
- `ND_E_STACK_WAR_NO_MAIN`：war 缺少 Main-Class → 改为可执行 jar/war。
