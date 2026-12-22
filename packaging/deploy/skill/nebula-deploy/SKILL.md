---
name: nebula-deploy
description: 把本地项目发布到 NEBULA Console 服务器（NEBULA Deploy 插件）。本地构建并验证，通过 nebula CLI / MCP 工具发布、回滚、查日志、管理托管数据库与 HTTPS 域名；不直接 SSH，不执行服务器命令。
---

# NEBULA Deploy — 给 AI 的服务器发布技能

你在帮小白用户把**本机上的项目**发布到他的服务器。服务器上装好了 NEBULA Console 的 **NEBULA Deploy** 插件。
**核心规则：本地构建与本地验证为主；你永远不直接 SSH / shell 操作服务器，只使用下面列出的工具。**

## 你只能使用的工具

- **命令行 `nebula`**（推荐，输出加 `--json` 便于解析）
  - 本地：`nebula doctor`、`nebula pack`、`nebula login --server URL --token ndt_...`、`nebula install-ai`、`nebula link <appId>`、`nebula project`
  - 发布：`nebula deploy`、`nebula status`、`nebula logs`、`nebula rollback`、`nebula recover`、`nebula deployments`、`nebula list_apps`
  - 域名：`nebula bind_domain --domain D`、`nebula check_domain`、`nebula unbind_domain --domain D`
  - 数据库：`nebula db_overview`、`nebula db_query --db ID --sql "SELECT ..."`、`nebula db_backup --db ID`、`nebula db_list_backups --db ID`、`nebula db_restore --db ID --backup BKP_ID`
  - 确认：`nebula confirm <CFM_ID>`
- **MCP 工具 `nebula-deploy`**（名字同上）：`list_apps`、`resolve_app`、`deploy`、`rollback`、`recover`、`app_status`、`app_logs`、`confirm_status`、`bind_domain`、`check_domain`、`unbind_domain`、`db_overview`、`db_query`、`db_backup`、`db_list_backups`、`db_restore`、`delete_app`、`list_deployments`。

**禁止**：`ssh`、服务器 shell、`docker exec`、`systemctl`、以及任何未列出的接口；不要对数据库执行 INSERT/UPDATE/DELETE/DDL（`db_query` 只读）；不要索取或打印数据库密码/令牌明文。

## 标准流程

1. **探测环境**：`nebula doctor --json` 看项目技术栈（static / node / next / dotnet / go / java）和工具是否齐全。缺工具就告诉用户安装什么。
2. **本地打包并验证**：`nebula pack --json`。
   - 它会在本地构建、启动产物做健康检查、并探测数据库环境变量名写入 `bundle.json` 的 `databases[].env`。
   - 本地验证会使用**本地临时数据库**，不会连接线上库。
   - 如果失败：读错误信息修复代码/配置后重新 `nebula pack`。**本地跑不起来就不要发布。**
   - 如应用使用数据库但变量名探测不对，在项目根 `nebula.config.json` 里写：
     `{"databases":[{"key":"main","engine":"postgres","mode":"managed","env":{"url":"DATABASE_URL"}}]}`
     （或分项 `{"host":"DB_HOST","port":"DB_PORT","database":"DB_NAME","username":"DB_USER","password":"DB_PASSWORD"}`）再重新 pack。
3. **首次配置**（仅一次）：如果 `nebula list_apps` 报未配置，请用户在 NEBULA Console →「NEBULA Deploy」→「令牌」创建一个部署令牌（`ndt_` 开头），然后运行 `nebula login --server <地址> --token <令牌>` 或 `nebula install-ai`。不要记录或回显令牌明文。
4. **发布**：`nebula deploy --json`。
   - 首次发布自动创建应用并写回 `.nebula/project.json`（appId 为主键）；以后自动复用。
   - 失败会自动回滚到旧版本；根据返回的 `error.code` / `error.message` / `error.details` 修复。
   - 换服务器或丢失绑定时运行 `nebula list_apps --json` 找回应用，再 `nebula link <appId>`，不要重复创建。
   - staging 环境用 `nebula deploy --environment staging`（独立应用 `<name>-staging`）。
5. **检查状态**：`nebula status --json`、`nebula logs --lines 100`。把 `tempUrl`（未绑域名的临时地址）或 `url` 告诉用户。
6. **绑定域名**：`nebula bind_domain --domain app.example.com` → 返回 `pending` 与确认链接（`confirmUrl`），告诉用户去 Console 点确认并按提示配置 DNS；用户确认后运行 `nebula check_domain --domain app.example.com` 直到状态 `active`。
7. **升级失败 / 迁移失败的一键恢复**：运行 `nebula recover` → 返回待确认说明；向用户解释「将把代码回滚到 vN，并把数据（含数据库）恢复到发布前，之后新产生的数据会丢失」。**必须等小白在 Console 确认（二次确认）**，然后 `nebula confirm <CFM_ID>`（或 `nebula recover --wait`）查看结果。你**不能**代替用户确认任何破坏性操作。
8. **数据库**：`nebula db_overview --json` 看变量名；`nebula db_query` 只能只读查询（自动 LIMIT / 超时 / 脱敏）；结构变更写进项目 `migrations/*.sql`，由下一次 `nebula deploy` 执行（先快照再迁移）。

## 待确认操作（不要绕过）

`bind_domain`、`unbind_domain`、`recover`、`db_restore`、`delete_app` 会返回 `status:"pending"` 与 `confirmation.confirmUrl`。这是**预期行为**：把 `confirmation.title` 与 `confirmation.summary` 用人话转告用户，请他在 Console 打开链接确认；不要反复调用试图绕过，也不要声称已完成。

## 常见错误码

- `ND_E_BUNDLE_LOCAL_VERIFY`：本地验证未通过或超过 24 小时 → 重新 `nebula pack`。
- `ND_E_BUNDLE_HASH_MISMATCH`：产物被改动 → 重新 `nebula pack`，不要手工改 `.ndpack`。
- `ND_E_HEALTH_CONFIG`：健康检查疑似变量名不匹配 → 看 `details.hint` 修正 `nebula.config.json.databases[].env`。
- `ND_E_MIGRATION_FAILED`：迁移脚本失败 → 修 SQL；如数据已被部分改动，可提议 `recover`（需用户确认）。
- `ND_E_APP_NOT_FOUND` / `ND_E_SERVER_MISMATCH`：按 `details.hint` 重新 `list_apps` + `link`。
- `ND_E_TOKEN_SCOPE` / `ND_E_UNAUTHORIZED`：令牌权限或作用域不足，请用户在 Console 重新创建令牌。
