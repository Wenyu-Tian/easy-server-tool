# NEBULA Deploy（`nebula-deploy`）设计与验收契约

> 定位：NEBULA Console 的新内置 native 插件模块「NEBULA Deploy」——**给 AI 用的服务器发布层**。
> 小白用户在服务器安装 NEBULA Console 后，通过 WorkBuddy / Claude Code / Codex 等 AI 工具开发与发布应用。
> AI **永远不直接 SSH / shell 操作服务器**，只能通过受控工具（本地 Skill + 本地 MCP 薄封装 / 服务端 MCP / CLI `nebula` / Web 状态页）发布与管理应用。
>
> 本文是**唯一契约**：实现、并行开发和验收脚本都以本文的命名、结构、状态码与错误码为准。实现细节如与本文冲突，以本文为准；需要变更时必须同步更新本文与骨架。

---

## 0. 命名、owner 决策与范围

### 0.1 全局命名（代码与文档必须一致）

| 项 | 值 |
| --- | --- |
| 插件 ID / 名称 | `nebula-deploy` / 「NEBULA Deploy」 |
| 插件分类 / 图标 / 颜色 | `dev` / `Rocket` / `#f97316` |
| 面板 | id `nebula-deploy`；Title「NEBULA Deploy」；Entry `DeployPanel`；Order `76`；Category `extension`；FullBleed `false`；Description「应用发布 · 蓝绿切换 · 自动回滚 · 托管数据库 · HTTPS 域名」 |
| Go 主包 | `internal/nebulaedeploy`（插件注册、表、存储、引擎、运行时/反向代理/证书/数据库适配器、HTTP handler） |
| Go CLI 子包 | `internal/nebulaedeploy/cli`（`nebula pack/deploy/status/...` 本地 CLI；`cmd/nebula/main.go` 入口分发） |
| 宿主挂载 | `internal/api/deploy_builtin.go` 空白 import；`components/plugins/nativePanels.tsx` 注册 `DeployPanel` |
| 前端组件 | `components/panels/deploy/DeployPanel.tsx` + 数据层 `lib/panels/deploy/` |
| 数据表前缀 | `nd_*`（主库 `nebula.db`，`kv["deploy.schemaVersion"]="1"`） |
| 控制台 API 前缀 | `/api/plugins/nebula-deploy/api/console/...`（宿主登录态 + CSRF；`X-Requested-With`） |
| Agent API 前缀 | `/api/plugins/nebula-deploy/api/agent/...`（部署令牌；经 `builtin.RegisterPublicAPI` 放行、handler 自验） |
| 服务端 MCP | `POST /api/plugins/nebula-deploy/api/agent/mcp`（JSON-RPC 2.0，同一部署令牌） |
| 部署令牌前缀 | `ndt_`（32 字节随机数 base64url；仅存 SHA-256；明文只显示一次） |
| ID 前缀 | 应用 `app_`、项目 `prj_`、确认 `cfm_`、数据库 `db_`、备份 `bkp_`、快照 `snp_`、部署 `dep_`、域名 `dom_`、令牌 `tok_`、请求 `req_`（均 `前缀 + 16 hex`） |
| 版本号 | 每应用递增整数 `v1`、`v2`…（`releases/vN`） |
| 本地产物 | `.nebula/project.json`、`.nebula/build/`、`.nebula/dist/<app>-<ts>.ndpack`（tar.gz，根含 `bundle.json` + `artifacts/` + `migrations/`） |
| Skill / 本地 MCP 资料 | `packaging/deploy/skill/nebula-deploy/SKILL.md`、`packaging/deploy/mcp/nebula-deploy-mcp.mjs`、`scripts/install-deploy-ai.sh` |
| 验证脚本 | `scripts/verify-deploy.mjs`、`scripts/verify-deploy-cli.mjs`、`scripts/verify-deploy-e2e.mjs`、`scripts/verify-deploy-ui.mjs` |
| 临时目录（验证） | `/tmp/nebula-deploy-*` |
| 环境变量 | `NEBULA_DEPLOY_ROOT`（宿主根前缀，默认空=真实 `/`）、`NEBULA_DEPLOY_RUNTIME`（`auto|docker|systemd|fake`，默认 `auto`）、`NEBULA_DEPLOY_FAKE`（`1` 时 Runtime/Proxy/Cert/DNS/DB 均走可注入 fake）、`NEBULA_DEPLOY_SERVER_IP`、`NEBULA_DEPLOY_PORT_MIN/MAX`（默认 20000/29999）、`NEBULA_DEPLOY_MAX_BUNDLE_MB`（默认 60） |

### 0.2 owner 已确认的决策（硬约束）

1. **运行时双模式**：优先本机 Docker（或 Podman）；无 Docker 时回退 systemd + 独立无登录 UID 进程；两者都支持，走同一 `Runtime` 接口。
2. **首版技术栈**：静态站点、Node、Next.js、.NET、Go、Java（jar/war）。owner 原话“net”——同时覆盖 **Next.js** 与 **.NET**，bundle 的 `stack` 取值明确区分 `next` 与 `dotnet`。
3. **形态**：NEBULA Console 的新内置插件模块，复用现有 Go 单二进制、SQLite、nginx/SSL/反代、wenyu-bots/agentrt 经验，不另起独立项目。
4. **发布/迁移失败的一键恢复**：发布前自动做数据快照（数据目录快照 + 数据库 dump）；失败可一键「把代码与数据恢复到发布前」，**需二次确认**。

---

## 1. 定位、非目标、核心原则

### 1.1 定位

- 面向不懂 Linux 的小白用户：在 AI 工具（WorkBuddy / Claude Code / Codex）里说“帮我发布上线”，AI 在本机完成构建与验证，经 `nebula` CLI / MCP 把不可变产物交给服务器上的 NEBULA Deploy；服务器负责校验产物、版本化、启动、健康检查、切流量、自动回滚、托管数据库和域名 HTTPS。
- 对 AI 暴露的是一组**语义化、可审计、按风险分级**的工具，而非 SSH/shell。

### 1.2 非目标（明确不做）

- ❌ 不向 AI 开放任意命令执行、shell、SSH、`docker exec`、`systemctl`、任意文件读写。
- ❌ 不允许 AI 对数据库执行写操作/DDL；结构变更只能通过 bundle 内迁移脚本。
- ❌ 不做 CI/CD 平台、Git 托管、多租户团队计费、Kubernetes 编排。
- ❌ 不允许连接线上数据库做本地验证；没有本地验证通过的产物不能发布。
- ❌ MVP 不提供在线编辑服务器代码、不提供远程终端给 AI 使用（人类仍可用 Console 终端）。

### 1.3 核心原则

1. **本地构建与本地验证为主**：本地跑不起来 → 走不到发布；`bundle.json.localVerify.ok` 必须为 `true`，服务器二次校验。
2. **声明式**：`manifest.yaml`（服务器期望态）+ `bundle.json`（产物与运行声明）；服务器据此收敛。
3. **版本化、不可变产物**：每次发布产生新 `releases/vN`，落盘后 `chmod` 只读；`current` 原子切换；回滚只切换指针与进程。
4. **数据与应用生命周期分离**：`releases/` 只读且可丢弃；`data/` 与托管数据库独立保留；删除应用不自动删数据库，删库需确认且默认拒绝有绑定的库。
5. **风险分级**：只读 + 发布类操作自动放行；破坏性操作需小白在 Web 确认（高风险二次确认）；任意命令/写库/读密钥永不开放。
6. **AI 不可读机密**：数据库口令、外部连接串、环境变量中的机密值随机生成或加密保存，只注入到运行进程，任何 Agent API / 日志 / 审计都不回显。
7. **一切落审计**：Agent/Console 所有写操作记宿主审计 `deps.Audit("deploy", ...)` + `nd_audit`，敏感值脱敏。

---

## 2. 本地侧设计

### 2.1 AI 工具接入（三条路径，共用 Agent API）

| 路径 | 说明 |
| --- | --- |
| **Skill** | `nebula install-ai`（或 `scripts/install-deploy-ai.sh`）把 `packaging/deploy/skill/nebula-deploy/SKILL.md` 写入本机 AI 工具目录：Claude Code `~/.claude/skills/nebula-deploy/SKILL.md`、Codex `~/.codex/skills/nebula-deploy/SKILL.md`、WorkBuddy `~/.workbuddy/skills/nebula-deploy/SKILL.md`（可用 `--targets claude,codex,workbuddy` 过滤；项目级 `.claude/skills/` 可选）。Skill 教 AI：只用 `nebula` CLI / MCP 工具；先在本地构建并验证；不要 SSH；破坏性操作等待用户确认。 |
| **本地 MCP 薄封装** | `packaging/deploy/mcp/nebula-deploy-mcp.mjs`：Node ≥18 的 **stdio MCP server**（实现 `initialize`、`tools/list`、`tools/call`，协议版本 `2024-11-05`）。启动读取 `~/.nebula/deploy.json`（`{serverUrl, token, defaultAppId?}` 或环境变量 `NEBULA_DEPLOY_SERVER`、`NEBULA_DEPLOY_TOKEN`）。每个工具直接 `fetch` 到服务端 Agent API；`deploy` 走 multipart 上传；`confirm` 类工具原样返回 `pending` 与 `confirm_url`。不落任何业务逻辑。 |
| **CLI `nebula`** | 同一个 Go 二进制：`cmd/nebula/main.go` 在 `flag.Parse()` 前检测 `os.Args[1]` 属于子命令集合 → `cli.Run(os.Args[1:])`。CLI 读写本地文件（`.nebula/project.json`、`.nebula/dist/`），通过 `~/.nebula/deploy.json` 或 `--server/--token` 调 Agent API。`nebula pack/deploy/status/logs/rollback/recover/list_apps/install-ai/bind_domain/check_domain/unbind_domain/db_overview/db_query/db_backup/db_restore/db_list_backups/apps link/login/doctor`。`--json` 输出机器可读 JSON（AI 用），默认中文人话输出。 |
| **服务端 MCP** | 远程 AI 工具可直接连 `POST /api/plugins/nebula-deploy/api/agent/mcp`（Bearer `ndt_`，JSON-RPC 2.0），工具集与本地 MCP 完全一致。 |
| **Web 状态页** | DeployPanel：应用列表/详情、版本与发布历史、健康检查、日志、数据库概览、域名状态、待确认列表与确认弹窗。 |

本地配置 `~/.nebula/deploy.json`（0600）：`{"version":1,"serverUrl":"https://xxx","token":"ndt_...","defaultAppId":"app_..."}`。`nebula login --server URL --token ndt_...` 写入。安装脚本 `scripts/install-linux.sh` 可扩展 `--with-deploy-ai`：生成 Agent 部署令牌并打印/写入本机配置与 Skill（见 §10）。

### 2.2 按技术栈的本地产物

统一产物根：`<project>/.nebula/build/<stack>-out/`，最终打进 tar.gz。

| stack | 本地构建命令（可用 `nebula.config.json` 覆盖） | 打包内容 `artifacts/` | 服务器启动 | 备注 |
| --- | --- | --- | --- | --- |
| `static` | 若 package.json 有 `build` 跑 `npm ci && npm run build`；否则复制静态源 | `dist/`（或 `out/`、`build/`，由 `staticDir` 指定） | 无进程；nginx/代理直接 `root` 到 `releases/vN/artifacts/dist`（容器模式用 nginx:alpine 或宿主机 nginx 定位） | 健康检查：GET `/` 或 `health.path` |
| `node` | 有 `build` 脚本则 `npm ci && npm run build`；`npm ci --omit=dev` 生成生产依赖 | `dist/`（构建产物）、`node_modules/`（生产）、`package.json`、入口文件 | `node <entry>`（默认 `dist/server.js`、`server.js`；`PORT`、`HOST=0.0.0.0` 注入） | 入口由 `runtime.startCommand` 声明；监听 `process.env.PORT` |
| `next` | 检测 `next` 依赖；校验/设置 `output: "standalone"`（不改仓库文件：用 `NEXT_PRIVATE_STANDALONE=true` 或临时覆盖并还原；若 next.config 不支持则 pack 报错提示）跑 `next build` | `.next/standalone/` 全部 + 复制 `.next/static` → `artifacts/.next/standalone/.next/static`、`public/` → `artifacts/.next/standalone/public` | `node server.js`（`PORT`、`HOSTNAME=0.0.0.0`） | 静态资源随 standalone 交付 |
| `dotnet` | `dotnet publish -c Release -r linux-x64 --self-contained false -o .nebula/build/dotnet-out/publish`（可用 `--self-contained true` 配置） | `publish/`（含 `<name>.dll`、deps.json、runtimeconfig.json、wwwroot） | `dotnet <name>.dll`，环境 `ASPNETCORE_URLS=http://0.0.0.0:${PORT}`（服务器同时注入 `PORT`） | 服务器需有 .NET Runtime（或 self-contained 产物免运行时的提示） |
| `go` | `CGO_ENABLED=0 GOOS=linux GOARCH=<目标架构，默认 amd64> go build -trimpath -o .nebula/build/go-out/bin/<name> .` | `bin/<name>`（单一可执行，`0755`） | `./bin/<name>`；环境 `PORT=<port>`、`HOST=0.0.0.0` | 纯交叉编译；目标架构来自服务器注册信息（默认 linux/amd64） |
| `java` | 检测 Maven（`pom.xml`）或 Gradle（`build.gradle*`）：`mvn -q -DskipTests package` / `./gradlew -q bootJar` | `app.jar` 或 `app.war`（`target/`/`build/libs/` 中第一个非 `*-plain.jar`） | `java -jar app.jar`；环境 `PORT`、`SERVER_PORT=${PORT}`（Spring Boot 自动识别） | `war`：若含 `Main-Class`（可执行 war）按 `java -jar` 运行；否则 MVP 返回 `ND_E_STACK_WAR_NO_MAIN` 并提示改打 jar（v1 提供 tomcat 容器适配） |

栈识别（`detectStack(dir)`）：显式 `nebula.config.json` `stack` 优先 → Go (`go.mod`) → Next (`package.json` 依赖含 `next`) → Node (`package.json`) → .NET (`*.csproj`/`*.sln`) → Java (`pom.xml`/`build.gradle*`) → 静态（含 `index.html`）。

#### `nebula.config.json`（项目根，可选，本地 CLI 读取，打包进 bundle.json.runtime）

```json
{
  "app": "my-app", "stack": "node", "entry": "dist/server.js", "port": 3000,
  "health": {"path": "/health", "timeoutSec": 30},
  "buildCommand": "npm run build", "verifyCommand": "npm run test:smoke",
  "staticDir": "dist", "env": {"NODE_ENV": "production"},
  "databases": [], "startCommand": ["node", "dist/server.js"],
  "migrationsDir": "migrations", "targetArch": "amd64"
}
```

### 2.3 本地环境探测与提示（`nebula doctor` / pack 自动检测）

- 探测：`node/npm`、`go`（仅 go 栈）、`java/mvn|gradle`、`dotnet`、`docker/podman`（本地临时数据库可选）、`tar`、`git`。
- 缺失/版本不满足时 `nebula pack` 以中文给出安装建议（例如「未检测到 Go，请安装 Go 1.21+（https://go.dev/dl/）」）并以 `ND_E_LOCAL_TOOL_MISSING` 退出。
- `nebula doctor --json` 返回 `{ok, stack, tools:[{name,installed,version,path,hint}], databases, hints}`。
- 探测结果写入 `bundle.json.build` 与 `localVerify.checks`。

### 2.4 本地验证与本地临时数据库（硬规则）

- `nebula pack` 在构建后执行本地验证：
  1. **静态**：检查 `index.html` 存在（或 `health.path` 对应文件）。
  2. **进程类**：在随机本地端口（43100–43999）用 bundle 的 `startCommand` 启动产物，等待 `health.path` 返回 2xx–3xx（超时 `health.timeoutSec`，默认 30s），成功即停进程并记录 `checks[]`；失败 → pack 失败 `ND_E_LOCAL_VERIFY`，不生成可发布 bundle。
  3. 若配置了 `verifyCommand`，先执行并要求退出码 0。
- **本地临时数据库**：若 `databases[]` 非空且 mode=managed，pack 时启动临时数据库（优先本机 Docker `postgres:16`/`mysql:8` 随机端口或 SQLite 兼容桩；无 Docker 时提示“本地验证需要临时数据库，请安装 Docker 或使用 `--db-url-env` 指定本机临时库”），注入到本地验证进程，验证结束后销毁。**禁止连接线上库**：CLI 扫描 `.env*` 中的数据库 URL，仅当 host 属于 `localhost/127.0.0.1/::1` 或 unix socket 时可用于本地验证；发现远程 host 一律不读取其值用于验证、不写进 `bundle.json`，并提示“本地验证已使用临时数据库，不会连接线上库”。
- 服务器在发布前强制检查 `bundle.localVerify.ok === true` 且 `verifiedAt` 在 24 小时内、`checks` 含构建与启动健康检查（进程类）；否则 `422 ND_E_BUNDLE_LOCAL_VERIFY`。

### 2.5 数据库变量名探测（写入 `bundle.json.databases[].env`）

探测顺序（只读、不执行、不打印值）：
1. `.env.example` → `.env` → `.env.local` → `.env.production` → `.env.production.example`：解析 `KEY=VALUE`，识别 key 名与（占位）值中的 `postgres://`/`mysql://`/`postgresql://`/`jdbc:` 以及 `KEY_HOST/KEY_PORT/KEY_NAME/KEY_USER/KEY_PASSWORD` 组合。
2. `docker-compose.yml/.yaml`：`services.*.environment`、`env_file`、`image`（`postgres*`/`mysql*`/`mariadb*`）及应用服务对 db 服务的 `depends_on`/连接变量。
3. 框架配置：
   - Prisma `schema.prisma`：`datasource db { provider = "postgresql"|"mysql"; url = env("DATABASE_URL") }`
   - Drizzle `drizzle.config.*`、Knex `knexfile.*`、TypeORM `dataSource`/`ormconfig*` 中的 `process.env.X`
   - Next/Node 源码：`process.env.<X>`、`import.meta.env.<X>`（配合连接串模板 `postgres://...${DB_HOST}...`）
   - Spring `application.properties|yml`：`spring.datasource.url=${DB_HOST}`/`jdbc:mysql://...`、`spring.datasource.username=${...}` 等
   - .NET `appsettings*.json`：`ConnectionStrings:*` 引用环境变量或占位
   - Go 源码：`os.Getenv("X")`、`viper.GetString("database.dsn")`、`envconfig`
   - Django/Flask/FastAPI settings：`DATABASE_URL`、`DB_HOST` 等
4. 只记录**变量名**（及来源文件:行），绝不把发现的真实值写入 bundle/日志。

输出 `databases[]` 元素：

```json
{
  "key": "main",
  "engine": "postgres",
  "mode": "managed",
  "env": { "url": "DATABASE_URL" },
  "detectedFrom": [".env.example:2", "prisma/schema.prisma:3"],
  "confidence": "high"
}
```

- `env` 两种形态：
  - URL 形态：`{"url":"DATABASE_URL"}`（也接受别名 `{"connectionString":"DATABASE_URL"}`，统一归一化为 `url`）。
  - 分项形态：`{"host":"DB_HOST","port":"DB_PORT","database":"DB_NAME","username":"DB_USER","password":"DB_PASSWORD"}`。
- **找不到时用标准名**：默认 `{"url":"DATABASE_URL"}`；若探测到源码使用分项变量名但无 URL 名，则使用 `DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD`（或探测到的分项名）；`confidence:"default"`、`detectedFrom:[]`。若完全没探测到数据库依赖且 `nebula.config.json` 未声明，则 `databases: []`（不注入任何数据库）。
- **服务器严格按清单注入**：服务器只注入 `databases[].env` 列出的环境变量名（值为托管库生成的随机凭据或外部连接串解密值）；不额外猜测、不改名、不在响应/日志出现值。AI 可从 `app_status.databases` 看到变量名清单但不含值。
- **配错在健康检查阶段失败并返回结构化错误**：若应用启动日志/健康检查显示缺少必需环境变量（如日志出现 `DATABASE_URL` 未设置、`ECONNREFUSED` 到错误端口、健康返回 5xx 且 stderr 匹配已知模式）→ 返回 `error.code = "ND_E_HEALTH_CONFIG"`（HTTP 422，部署结果 `status:"failed"`/`rolled_back`），`error.details = {stage:"health", reason:"config_mismatch", missingEnv:[...], detectedEnvVars:[...], hint:"应用期望变量 …，但 bundle.databases[].env 声明为 …；请在 nebula.config.json 的 databases[].env 中修正后重新 pack"}`。

### 2.6 本地项目与服务器应用关联（`.nebula/project.json`）

```json
{
  "version": 1,
  "appId": "app_0123456789abcdef",
  "projectId": "prj_0123456789abcdef",
  "name": "my-app",
  "server": { "url": "https://console.example.com", "serverId": "srv_xxx" },
  "stack": "node",
  "environment": "prod",
  "createdAt": "ISO", "updatedAt": "ISO"
}
```

- `app_id` 为**主键**：所有 Agent 工具调用以 `appId` 定位应用；`name` 仅用于首次创建/展示。
- **首次发布自动创建并写回**：`nebula deploy` 读 `.nebula/project.json`；若无 `appId` → 调 `resolve_app {name, projectId?, stack, environment}`；服务器按 `(user, name)` 查找未删除应用：不存在则创建（`created:true`，分配 UID/端口/目录/项目 ID），存在则返回已有（`created:false`，若本地丢失绑定则借此找回）；CLI 写回 `.nebula/project.json`（0600 内容、项目可提交? 建议 `.gitignore` 不强制）。bundle 的 `app.appId` 在打包时若已知则带上，服务器校验一致。
- **多应用/多环境**：`staging`/`prod` 视为**独立应用**，默认命名 `<name>-staging` / `<name>`（`environment` 写入 app 记录；`resolve_app` 按 name 区分），各自独立版本序列、数据、数据库绑定。
- **换机/丢失绑定**：`nebula list_apps`（`list_apps` 工具）返回当前令牌可见应用 `[{appId,name,projectId,environment,stack,status,currentVersion,...}]`；`nebula link <appId>` 写回 `.nebula/project.json`，**不会重复创建**。已存在同名应用时 `resolve_app` 返回 `created:false` 与 `rebind:true`（当本地无 appId 时）。
- **换服务器提示重新绑定**：令牌绑定服务器（`nd_tokens.user` + 服务端 `serverId` = 安装时生成的 `kv["deploy.serverId"]`）。若本地 `project.json.appId` 在当前服务器不存在 → 返回 `404 ND_E_APP_NOT_FOUND` 且 `details:{hint:"在此服务器未找到该应用；如已更换服务器请运行 nebula list_apps 后 nebula link <appId> 重新绑定，或首次发布将新建同名应用", action:"rebind"}`；若本地 `project.json.server.serverId` 与当前不同 → `409 ND_E_SERVER_MISMATCH`（`details:{localServerId, currentServerId, hint}`）提示运行 `nebula link` 或删除本地 `appId` 重新绑定/新建；CLI 收到后打印中文指引并可 `--rebind`。

### 2.7 `bundle.json` 字段、哈希与上传

```json
{
  "schemaVersion": 1,
  "bundleId": "<sha256(规范化 bundle.json，去掉 bundleId 字段)>",
  "app": { "name": "my-app", "appId": "app_...（可选）", "projectId": "prj_...（可选）", "environment": "prod" },
  "stack": "static|node|next|dotnet|go|java",
  "stackVersion": "1",
  "runtime": {
    "startCommand": ["node", "server.js"],
    "port": 3000,
    "static": { "root": "artifacts/dist" },
    "health": { "path": "/health", "timeoutSec": 30, "intervalMs": 500, "expectStatus": [200, 204] },
    "env": { "NODE_ENV": "production" },
    "envNames": ["DATABASE_URL", "NODE_ENV"],
    "resources": { "memoryMb": 512, "cpu": 1.0, "pids": 128 }
  },
  "databases": [
    { "key": "main", "engine": "postgres", "mode": "managed", "env": { "url": "DATABASE_URL" }, "detectedFrom": [], "confidence": "default" }
  ],
  "migrations": [ { "name": "001_init.sql", "path": "migrations/001_init.sql", "sha256": "...", "order": 1 } ],
  "artifacts": [ { "path": "artifacts/server.js", "sha256": "...", "size": 1234, "mode": "0644" } ],
  "hashes": { "code": "<sha256>", "deps": "<sha256>", "config": "<sha256>" },
  "localVerify": {
    "ok": true, "verifiedAt": "2026-01-01T00:00:00.000Z", "logHash": "<sha256>",
    "checks": [
      { "name": "build", "ok": true, "command": "npm run build", "exitCode": 0, "durationMs": 1200 },
      { "name": "health", "ok": true, "port": 43210, "healthPath": "/health", "status": 200, "durationMs": 300 }
    ]
  },
  "build": { "tool": "node", "toolVersion": "24.24.0", "os": "linux", "arch": "amd64", "command": "npm run build", "durationMs": 1200 },
  "git": { "commit": "abc123", "branch": "main", "dirty": false },
  "createdAt": "2026-01-01T00:00:00.000Z"
}
```

- **哈希**：
  - 每个 artifact 计算 SHA-256（`artifacts[].sha256`、`size`、`mode`）。
  - `hashes.code` = 所有非依赖 artifact 的 `path:sha256` 排序后拼接的 SHA-256；`hashes.deps` = 依赖清单/依赖文件摘要（Node 用 `package-lock.json` 或产物中 `node_modules/**` 路径+哈希；Go 用 `go.sum`+二进制；.NET 用 `*.deps.json`+dll 集合；Java 用 jar/war 哈希；Next 用 standalone 的 node_modules 集合）；`hashes.config` = 规范化 `runtime`（不含资源默认值）+ `databases` 变量名 + 迁移文件名/顺序 + `app.environment` 的 SHA-256。服务器重算并校验，变更检测依赖这三项。
  - `bundleId` = `bundle.json` 去掉 `bundleId` 后的规范 JSON（键排序、无多余空白）的 SHA-256。
- **上传**：
  - 打包：`.nebula/dist/<app>-<timestamp>.ndpack`（tar.gz）。`nebula deploy` 以 `multipart/form-data` 调 `POST /agent/apps/{appId}/deploy`：字段 `bundle`（`bundle.json` 文本）+ `package`（tar.gz 文件）。上限 `NEBULA_DEPLOY_MAX_BUNDLE_MB`（默认 60MB，受宿主 `/api/*` 64MB 限制）。v1 增加 `POST /agent/uploads` 分段上传。
  - 服务器校验：解包到 `releases/.tmp-vN-xxxx/`（拒绝绝对路径/`..`/符号链接/超限条目）；重算每个文件哈希、`bundleId`、`hashes.*`；必须存在 `bundle.json`、通过 `localVerify` 校验；任何不符 → `ND_E_BUNDLE_*` 且清理临时目录。

---

## 3. 服务器目录布局与隔离

### 3.1 目录布局（`<root>/` 默认 `/`；`NEBULA_DEPLOY_ROOT` 可重定向用于测试）

```
/opt/nebula/                                  # NEBULA Console 二进制（安装脚本已使用）
/opt/nebula/deploy/                           # 可选：运行时辅助脚本（无）
/etc/nebula/nebula.env                        # 宿主配置（已存在）；部署插件不向其中写机密
/var/lib/nebula/                              # 宿主 DATA_DIR（nebula.db 等，已存在）
/var/lib/nebula/deploy/                       # 插件运行辅助（引擎状态 cache、临时打包、锁）
/var/lib/nebula/users/<user>/apps/<app>/
  manifest.yaml                               # 当前期望态（声明式；由引擎写，releases 里的包不修改它）
  releases/
    v1/                                       # 不可变只读（目录 0555，文件 0444；运行器例外见下）
      bundle.json
      artifacts/...
      migrations/...
    v2/...
  current -> releases/vN                      # 符号链接，原子切换（rename(2) + symlink + rename）
  previous -> releases/vM                     # 上一个稳定版本（用于回滚）
  data/                                       # 持久化数据卷：强制挂载到容器 /data 或 systemd 进程 env DATA_DIR=<path> + WorkingDirectory 下 data；应用写入均指向此
    uploads/ ...
  backups/
    releases/                                 # 发布前数据快照：snp_<ts>_<fromVersion>/{data.tar.gz, dbs/<dbKey>.sql.gz, meta.json}
    pre-deploy/                               # 每次发布前自动创建的快照（保留窗口见 §6.4）
  logs/
    deploy.log                                # 发布/回滚事件日志（JSON lines）
    runtime-vN.log                            # 每个版本运行 stdout/stderr
/var/lib/nebula/users/<user>/databases/<db>/
  data/                                       # 托管数据库容器数据卷（postgres/mysql）
  dumps/                                      # 每日备份/手动/发布前 dump：<db>-<YYYYMMDD-HHMMSS>.sql.gz（0600）
```

- `<user>` 由部署令牌所属用户决定（当前单用户系统 `admin`；token 的 `user` 字段；规范化 `[a-z0-9][a-z0-9_-]{0,31}`）。
- `<app>` 为应用 slug（`^[a-z0-9][a-z0-9-]{1,30}$`，全局唯一（user 内））。
- **所有路径由工具生成**，Agent 永不传路径；所有 `appId`/版本号/数据库名均经正则校验，禁止 `..`。
- `releases/vN` 落盘后设只读；`systemd` 模式运行进程若需要写运行期临时文件，使用 `PrivateTmp`/`RuntimeDirectory`，不在 releases 写；`node_modules/.cache` 等需通过 env 指向 data 或 `/tmp`。
- `data/` 与 `releases/` 绝对分离：新版本发布不改动 `data/`（除迁移脚本，迁移前有快照）；删除应用默认保留 `data/`、`backups/`、`databases/`（提示用户确认 `delete_data:true` 才删）。
- 隔离：
  - **Docker 模式**：每应用独立容器 `nebula-deploy-<user>-<app>-vN`、独立 volume（`data/` 绑定 `releases` 只读 `:ro` + `data` 读写）、私网 `nebula-deploy-<user>`（bridge，无默认路由外泄由宿主控制；容器只暴露 `127.0.0.1:<port>`）、CPU/内存/pids 限额（`--cpus`、`--memory`、`--pids-limit`）、`--read-only` rootfs + tmpfs、`--cap-drop ALL`、`--security-opt no-new-privileges`、`--user 1000:1000`（MVP：与宿主 uid 或镜像用户；v1 固定应用 uid）。
  - **systemd 模式**：创建无登录系统用户 `nd-<user>-<app>`（`useradd --system --no-create-home --shell /usr/sbin/nologin`，uid 从 30000+ 池或系统分配）；单元 `nebula-deploy-<user>-<app>-vN.service` 放 `/etc/systemd/system/`，`User=nd-...`、`Group=nd-...`、`NoNewPrivileges=yes`、`ProtectSystem=strict`、`ReadOnlyPaths=releases`、`ReadWritePaths=data logs`、`PrivateTmp=yes`、`EnvironmentFile=/etc/nebula/deploy/apps/<user>/<app>/vN.env`（0600，含机密，root-only）、`MemoryMax`、`CPUQuota`、`TasksMax`、`Restart=on-failure`。应用只能监听 `127.0.0.1:<port>`。
  - **端口池**：每个应用分配 1 个端口（`20000–29999`），记录在 `nd_apps.port`；蓝绿期间旧版本继续占用其端口直到切换完成释放；发布时新版本用新端口（从池中临时分配，`nd_ports` 表记录保留到期后回收）。
  - 配额：应用级 `nd_apps.quota_json`（`{memoryMb, cpu, diskMb}`，默认 512MB/1.0/2048MB）；发布前检查 `data/` 大小；写操作返回 `ND_E_QUOTA` 超限；数据库独立配额默认 1GB。

---

## 4. 身份令牌与风险分级

### 4.1 部署令牌（Agent Token）

- 结构：`ndt_<base64url(32 随机字节)>`（约 46 字符）。DB `nd_tokens` 存 `token_hash`(SHA-256 hex)、`prefix`(前 12 字符展示)、`user`（归属小白账号，默认 `admin`）、`name`、`scopes`（JSON：`applications` 数组=允许的 app_id，`*` 表示全部该用户应用；`permissions` 权限档；`domains` 可选限制）、`expires_at`（可选，默认 **90 天**；0 天=永不过期需显式 `--no-expiry`）、`revoked_at`、`last_used_at`。
- 权限档 `tier`（令牌级，默认 `deployer`）：
  - `reader`：只读工具（`app_status/list_apps/app_logs/check_domain/db_overview/db_query/db_backup/db_list_backups/confirm_status` + `resolve_app` 只读路径）。
  - `deployer`（默认）：`reader` + `deploy`、`rollback`（普通回滚到历史版本）、`bind_domain`、`db_backup` 手动、`request_confirm` 类操作（创建/提交待确认）。
  - `admin`：保留给 Console 管理员/安装脚本，额外可 `create_token`、`delete_app`、`unbind_domain` 直接执行（仍受风险分级与确认规则约束，不能绕过确认）。
- 每个 Agent API 请求必须带 `Authorization: Bearer ndt_...`（或 `X-Deploy-Token`）；验证：哈希查找、未撤销、未过期、`app_id` 在 token 的 applications 内（否则 `403 ND_E_TOKEN_SCOPE`）、工具所需 tier 满足且风险级别允许。
- Console 令牌管理（登录态）：`POST /console/tokens {name, tier, apps:["*"], expiresInDays}` → 返回明文一次；`GET /console/tokens`；`DELETE /console/tokens/{id}`（撤销）。所有令牌操作审计（不记录明文）。
- 主机鉴权（`/api/plugins/nebula-deploy/api/console/*`）沿用宿主会话/API Token；`/api/plugins/nebula-deploy/api/agent/*` 通过 `builtin.RegisterPublicAPI("nebula-deploy", "/api/plugins/nebula-deploy/api/agent/", guard)` 放行，guard 检查 `Authorization` 以 `Bearer ndt_` 或 `X-Deploy-Token` 开头；handler 内再做完整校验。

### 4.2 风险分级

| 级别 | 含义 | 行为 | 工具/操作 |
| --- | --- | --- | --- |
| **auto**（自动放行） | 只读或可自动回滚的非破坏性操作 | 立即执行 | `list_apps`、`app_status`、`app_logs`、`resolve_app`（创建应用属部署）、`deploy`（含首次创建；健康检查失败自动回滚）、`rollback`（回滚到已有版本，自动执行，状态变为 `rolled_back`；若需恢复数据则升级为 confirm）、`check_domain`、`db_overview`、`db_query`（只读）、`db_backup`、`db_list_backups`、`confirm_status` |
| **confirm**（需小白确认） | 破坏性/不可逆或恢复数据 | 返回 `pending` + `confirmUrl`；不执行；用户登录 Web 点确认后执行；AI 轮询 `confirm_status`/`deploy_status` | `bind_domain`（DNS 验证/签发）、`unbind_domain`、`recover`（一键回滚代码+数据到发布前，**需二次确认**：`recover` 首次调用返回 pending，确认页需勾选「我已知晓数据将恢复到发布前」并再次点击确认 → 两次 POST confirm）、`db_restore`、`delete_app`（需二次确认）、`db_delete`、`rotate_token`?（v2）、`update_quota`（增大可自动/减小需确认） |
| **never**（永不开放） | 任意命令/写库/读机密 | 对 Agent API 永不注册；若被调用直接 `403 ND_E_FORBIDDEN` | 任意 shell/SSH/exec、`docker exec`、文件读写任意路径、任意 SQL 写/DDL（INSERT/UPDATE/DELETE/CREATE/ALTER/DROP/TRUNCATE/GRANT 等）、读取环境变量/数据库密码/外部连接串明文、修改 `manifest.yaml` 原始内容、访问其他用户应用 |

### 4.3 待确认流程

- 表 `nd_confirmations`：`id(cfm_...)`, `app_id`, `db_id`, `token_id`, `user`, `action`（`bind_domain|unbind_domain|recover|db_restore|delete_app|db_delete`）, `title`（人话标题）, `summary`（人话说明，例如「发布 v5 失败，是否把应用和数据库恢复到发布 v4 之前？恢复后 v5 上线期间产生的数据会丢失」）, `risk`, `payload_json`（执行所需参数）, `status`（`pending|approved|rejected|expired|executed|failed`）, `requires_second`（recover/delete_app/db_delete=1）, `second_confirmed_at`, `result_json`, `error_code`, `error_detail`, `confirm_url`（相对路径 `/api/plugins/nebula-deploy/api/confirm/{id}` → 前端深链 `/?view=plugin-panel:nebula-deploy:nebula-deploy&confirm=<id>`；实际返回 `confirmUrl` 原样相对或基于 `deps.BaseURL`）, `created_at`, `expires_at`（默认 30 分钟）, `decided_at`, `decided_by`.
- 确认链接打开后进入 DeployPanel 的确认页（`data-testid="deploy-confirm-page"`），显示 `title`、`summary`、影响范围与按钮「确认执行」/「取消」；仅绑定用户（Console 登录态 `user == confirmation.user`，或对应令牌持有人经 Console 登录）可确认；未登录 → 跳登录页；其他用户 → 403 `ND_E_CONFIRM_USER`；已处理 → 409 `ND_E_CONFIRM_DONE`；过期 → 410 `ND_E_CONFIRM_EXPIRED`。二次确认操作页面上强制显示复选框 + 二次按钮（UI 两段式，后端要求 `{secondConfirm:true}` 字段，否则 400 `ND_E_SECOND_CONFIRM_REQUIRED`）。
- Console 接口：
  - `GET /console/confirmations?status=pending|all` → `{items:[...], total}`
  - `GET /console/confirmations/{id}` → 详情
  - `POST /console/confirmations/{id}/approve {secondConfirm?:true}` → 执行并返回 `{ok, confirmation:{status,result...}}`；`recover` 执行后状态 `executed`，结果含恢复后的版本与快照。
  - `POST /console/confirmations/{id}/reject` → `{ok, status:"rejected"}`
- Agent 接口：`POST /agent/confirmations/{id}/status` 或 `GET /agent/confirmations/{id}`（需 token 有该 app 范围）→ 返回状态；不可 approve/reject（AI 不得替用户确认）。
- 通知：创建待确认时调用 `deps.Events("deploy.confirm.pending", payload)`（若可用）+ Toast/待办徽标；确认/拒绝/过期记审计。

---

## 5. 发布流程

### 5.1 状态机

应用 `status`: `creating → stopped → deploying → running / failed / rolled_back`。发布记录 `nd_deployments.status`: `pending → validating → snapshotting → migrating → starting → health_checking → switching → succeeded / failed / rolled_back`（`failed` 表示自动回滚成功或未切换；`rolled_back` 表示人工/自动回滚后）。`deploy` 工具同步等待到终态（默认超时 `NEBULA_DEPLOY_DEPLOY_TIMEOUT` 120s；超时返回 `202`? 不，返回 `pending`+`deployId`，AI 可 `app_status` 轮询）。

### 5.2 首次发布

1. 校验令牌与 `app`（`resolve_app` 或 `appId`）：不存在则创建 app 记录（目录结构、uid/容器配置、端口分配、默认域名状态 `none`）。
2. 校验 bundle（§2.7）+ 本地验证 + 哈希。
3. 写入 `releases/v1`（只读），生成 `manifest.yaml`（`app`, `version: 1`, `stack`, `runtime`, `databases`(变量名与绑定 db 引用，不含值), `domains`, `health`）。
4. 若 `databases` 非空：确保托管库存在并按 `databases[].env` 注入（随机凭据，加密存 `nd_databases.password_enc`）；外部库 `mode:"external"` 仅使用 Console 中已保存的加密连接串（`nd_external_dbs`）注入，不在 bundle 中传明文。
5. 启动 v1 → 健康检查 → 切 `current → releases/v1` → `previous` 空 → `status=running` → 分配临时访问地址（`http://<server-ip>:<proxy-port>/__nd/<app>/`，见 §7.4）→ 若域名已绑定则切流量。
6. 返回 `{appId, version:1, status:"succeeded", url, tempUrl, health:{ok:true,checks:[...]}, created:true}`。

### 5.3 更新发布与变更检测

- 比较新 bundle 与 `current` 版本：`hashes.code`、`hashes.deps`、`hashes.config`：
  - 全相同 → 返回 `{status:"noop", changed:{code:false,deps:false,config:false}, message:"与当前版本完全一致，无需发布"}`（不产生新版本；除非 `force:true`）。
  - 仅 `config` 变 → 仍产生新版本（蓝绿启动校验后切换）。
- 发布前快照（配置变化或存在数据库/迁移/显式 `snapshot:true` 时；`databases[]` 非空则总是）：
  - 应用 `data/` 打包 `backups/pre-deploy/snp_<ts>_v<old>/data.tar.gz`；
  - 每个绑定托管库 dump 到同目录 `dbs/<dbKey>.sql.gz`；外部库跳过（`external:true` 记录）；
  - 写 `meta.json`：`{snapshotId, appId, fromVersion, bundleId, createdAt, dataSha256, dbs:[{dbId,engine,sha256,size}], migrations:[...]}`。
- 蓝绿：新版本 `releases/vN` 启动在新端口/新容器/新 unit，旧版本继续服务；`previous` 保持指向上一个稳定版本，直到新版本切换成功。
- 健康检查：连续 `health.checks`（默认 3 次成功，间隔 500ms，总超时 `health.timeoutSec`）请求 `http://127.0.0.1:<port><health.path>`；状态在 `expectStatus`（默认 2xx/3xx）；失败或进程退出 → 收集日志尾部 → **自动回滚**：停止新版本、删除/标记 `releases/vN` 为 `failed`（保留目录但不在 current）、`current` 仍指旧版（若已切则切回），`status=rolled_back`，`error.code=ND_E_HEALTH_FAILED`/`ND_E_HEALTH_CONFIG`/`ND_E_START_FAILED`，返回结构化错误。
- 切换：`current` 符号链接原子替换 → 代理 reload（nginx 反代 upstream 指向 `127.0.0.1:<newPort>`；若用内置反代适配器则更新路由表）→ 停旧版本并延迟释放旧端口 → `previous=旧版本` → `status=succeeded`。

### 5.4 数据迁移顺序（强制）

`快照 → 迁移 → 启动 → 健康检查 → 切换`。迁移脚本来自 `bundle.migrations[]`（按 `order` 升序，仅 `.sql`/`.sh`? MVP 仅允许 `.sql`，`.sh` 永不执行——`ND_E_MIGRATION_UNSUPPORTED`）。每个迁移在对应数据库执行（按 `databases[].key` 指定 `dbKey`，缺省 `main`；文件名约定 `001_xxx.sql`）；记录 `nd_migrations`（`app_id, version, name, sha256, status, applied_at, error`）。迁移失败 → 停止后续迁移、不启动新版本、**不自动恢复数据**（避免覆盖已产生的部分变更？契约要求：失败可一键回滚；MVP 自动回滚代码并把 migration 状态标记失败，**数据恢复必须由用户确认** `recover`；但若迁移在事务内可安全回退则由 DB 事务回滚；无论如何部署结果 `status:"failed"`, `error.code="ND_E_MIGRATION_FAILED"`, `dataRecoveryAvailable:true`, `recoverHint:"可调用 recover 一键把代码与数据恢复到发布前（需确认）"`）。`deploy` 返回 `error.details:{snapshotId, failedMigration:{name,error}, dataRecoveryAvailable:true}`。
- 迁移只允许在托管库上执行；外部库的迁移仅在用户已确认? 外部库迁移默认拒绝 `ND_E_MIGRATION_EXTERNAL`（v1 可配置 allowExternalMigrations）。

### 5.5 回滚

- **普通回滚** `POST /agent/apps/{appId}/rollback {toVersion?, reason?}`（auto）：`toVersion` 缺省 `previous`；停止当前版本、启动目标版本（如目标版本进程/容器已清理则从 `releases/vN` 重新启动）、健康检查、切 `current` 与代理；不恢复数据；`status=rolled_back`，生成 `nd_deployments` 记录 `kind:"rollback"`。若目标版本不存在 → `404 ND_E_VERSION_NOT_FOUND`。
- **一键回滚代码 + 数据恢复** `POST /agent/apps/{appId}/recover {toVersion?, snapshotId?, reason?}`（**confirm，需二次确认**）：
  - 创建待确认 `action:"recover"`, `requires_second:true`, `payload:{appId, toVersion, snapshotId}`（默认最近一次成功发布前的 `pre-deploy` 快照）；`title`「恢复到发布前」；`summary` 人话说明（发布版本、将回滚到的代码版本、将恢复的数据库与数据目录、将丢失的数据范围、快照时间）。
  - 用户确认（二次）后执行：停止当前版本 → 对每个快照内 db 执行 `db_restore`（drop/create 或 `pg_restore`/`mysql < dump`）→ 恢复 `data/`（先保留当前 `data/` 为 `backups/pre-recover/<ts>/data.tar.gz` 以防误操作，再解包覆盖）→ 代码切换到 `toVersion`（`releases/vN` 重新启动）→ 健康检查 → 切代理 → 记录 `nd_deployments kind:"recover" status:"succeeded"` → 审计。
  - 回滚代码+数据后，被回滚版本的 `nd_deployments.status="rolled_back"`；`nd_apps.status="running"`。
- 快照保留窗口：`pre-deploy` 每应用保留最近 **5** 个快照或 **14 天**（取先到者），成功发布后超过窗口的自动清理；`pre-recover` 保留最近 3 个；`backups/dumps/` 每日备份保留 **7** 天（v1 可配）。清理任务随引擎启动 + 每小时执行。

---

## 6. 数据库

### 6.1 托管数据库

- 表 `nd_databases`：`id(db_...)`, `user`, `name`（slug，全局唯一 per user）, `engine`（`postgres|mysql`）, `mode`（`managed|external`）, `version`（managed：`16` / `8`；显示用）, `app_id`（创建属主，可被多应用绑定）, `container`（managed：容器名 `nebula-db-<user>-<name>`）, `port`（127.0.0.1 端口）, `db_name`（`app_<name>`）, `username`（`nd_<name>`）, `password_enc`（`enc:v1:` AES-256-GCM，经 `internal/crypto`；**永不返回**）, `external_url_enc`（mode=external 时保存加密连接串）, `status`（`creating|running|stopped|error`）, `size_bytes`, `created_at`, `updated_at`。
- 创建（托管）：`POST /console/databases {name, engine, version?, appId?, quotaMb?}` 或 Agent 通过 deploy 的 `databases[]` 自动创建（自动创建属 deploy auto 路径，按 `databases[].key` 生成库名 `<app>-<key>`；随机密码 24 字节 base64url）。创建容器：`docker run -d --name nebula-db-<user>-<name> --restart unless-stopped -v <dbdir>/data:/var/lib/postgresql/data (或 /var/lib/mysql) -e POSTGRES_PASSWORD=... -e POSTGRES_DB=... -p 127.0.0.1:<port>:5432 --memory 1g --cpus 1 ... postgres:16`（以宿主 uid 运行容器的 postgres 镜像：`--user <uid>:<gid>` 并 `chown` 数据目录，避免容器 root 映射问题；MySQL 镜像 `mysql:8` 类似，使用 `MYSQL_*` 环境变量与 `/var/lib/mysql`）。等待 `pg_isready`/`mysqladmin ping`（30s）→ status running。无 Docker 时回退：利用宿主机已装 PostgreSQL/MySQL 创建独立角色与数据库（`CREATE DATABASE ... OWNER ...`，密码随机；v1 支持，MVP 若无本地引擎返回 `ND_E_RUNTIME_UNAVAILABLE`）。
- 每日备份：引擎后台任务每日 03:00（本地时间；可按 `kv["deploy.settings"]` 配置）对每个托管库执行 `pg_dump`（`docker exec ... pg_dump -U <user> -d <db>`）或 `mysqldump`（`docker exec ... mysqldump -u root -p<...>` 或 `docker exec <db> sh -c 'MYSQL_PWD=... mysqldump -u ...'`）→ gzip → `databases/<db>/dumps/<db>-<YYYYMMDD-HHMMSS>.sql.gz`（0600）→ `nd_backups` 记录 + 清理 >7 天。也可 `db_backup` 手动。
- 生命周期独立：删除应用不删库；删除库 `POST /console/databases/{id}/delete` 或 Agent `db_delete`（confirm + second）：若仍有 `nd_app_databases` 绑定 → 默认拒绝 `409 ND_E_DB_IN_USE`（需 Console 传 `force:true` 并确认）。删除托管库：停止并移除容器（数据保留到 `databases/<db>/deleted-<ts>/` 或 `purge:true` 才删除）。

### 6.2 注入规则

- 应用的 `databases[]` 声明 `env` 变量名清单；服务器构建应用运行环境变量：
  - URL 形态 `env.url`：`postgres://<username>:<password>@127.0.0.1:<port>/<db_name>?sslmode=disable` 或 `mysql://<username>:<password>@127.0.0.1:<port>/<db_name>`（密码 URL 编码）。
  - 分项形态：host=`127.0.0.1`、port=`<port>`、database=`<db_name>`、username=`<username>`、password=`<password>`。
  - 外部库：解密 `external_url_enc` 整串注入 `env.url`。
- 注入仅发生在 runner：Docker 模式通过 `--env-file <data tmp 0600>` 或进程内构造后删除临时文件（推荐 `docker run -e KEY` 从进程内存传参——命令行可见于 `/proc`，故使用临时 env 文件 0600 并在启动后删除，容器 env 持久化于容器配置但只 root 可读）；systemd 模式写 `EnvironmentFile` 0600 root:root，`ReadWritePaths` 不含该路径且 unit User 非 root（systemd 读取后进程内不可读文件）。
- 任何 API（Agent/Console）响应、日志、审计、错误信息都不包含密码/URL 值；`db_overview` 只返回 `name, engine, mode, host, port, username, database, boundApps, sizeBytes, status`，不返回 password 或 external_url。

### 6.3 Agent 工具

| 工具 | 风险 | 签名 | 返回 |
| --- | --- | --- | --- |
| `db_overview` | auto | `{appId?}` | `{databases:[{id,name,engine,mode,status,host,port,database,username,boundApps,sizeBytes,dumps:{count,latestAt},engineVersion?}], items? }` 不含机密 |
| `db_query` | auto | `{dbId, sql, limit?, timeoutMs?, maxRows?}` | `{engine, columns:[...], rows:[[...]], rowCount, truncated, limitApplied, durationMs, redactedColumns:[...]}`。强制：仅单条 `SELECT/WITH/SHOW/DESCRIBE/EXPLAIN`（剥离注释/字面量后校验，拒绝任何写关键字与多语句，拒绝 `\` 元命令）；自动包 `SELECT * FROM (<sql>) AS nd_sub LIMIT <limit>`（PG）/ `SELECT * FROM (<sql>) nd_sub LIMIT <limit>`（MySQL）；`limit` 默认 100、最大 500；`timeoutMs` 默认 3000、最大 10000，超时 kill 语句（PG `statement_timeout` + `SET default_transaction_read_only=on`；MySQL `SET SESSION max_execution_time` + `START TRANSACTION READ ONLY`）；行数上限 `maxRows` ≤500；敏感列脱敏：列名匹配 `password|passwd|pwd|secret|token|api_key|apikey|private_key|access_key|credential|salt|session|otp|totp`（不区分大小写）或值形似 `$2a$/$2b$/argon2/enc:v1:` → 值替换为 `"***"` 并在 `redactedColumns` 列出；结果单元格超 4096 字符截断并标 `truncated:true`。 |
| `db_backup` | auto | `{dbId, label?}` | `{ok:true, backup:{id,dbId,file,sizeBytes,sha256,createdAt}}` |
| `db_list_backups` | auto | `{dbId}` | `{items:[...], total}` |
| `db_restore` | **confirm** | `{dbId, backupId}` | 首次 `{status:"pending", confirmation:{id,title,summary,confirmUrl,expiresAt,requiresSecond:true}}`；确认后 `{status:"executed", confirmation:{...}}`；只允许该库自身 dumps 或发布前快照的 dump；恢复即用 dump 覆盖（先自动将当前库另存安全备份 `pre-restore-<ts>`）。 |

写操作/DDL 不开放给 Agent（`db_query` 拒绝，Agent API 无其它 SQL 入口）；结构变更走应用迁移脚本。

### 6.4 外部数据库

- Console 中保存：`POST /console/databases/external {name, engine, url, appId?}` → 验证格式/连通性（可选 `test:true`）→ AES-GCM 加密存 `external_url_enc`。Agent 只能在 bundle `databases[].mode="external"` + `externalRef`（库名）引用，**不能**传连接串明文；连接串仅解密注入；不自动备份/迁移（除非 `allowExternalMigrations`）。

---

## 7. 域名与 HTTPS

### 7.1 状态机 `nd_domains.status`

`pending_dns`（已绑定，待 DNS 指向服务器）→ `verifying`（正在校验 DNS A/AAAA/CNAME）→ `issuing`（申请 Let's Encrypt）→ `active`（HTTPS 可用；记录 `cert_expires_at`、`cert_serial`）；失败 `dns_error` / `issue_error`（可重试）；`renewing`（续期）→ `active`；解绑 → `removing` → 删除记录（历史保留 `nd_domains` 软删除 `status="unbound"`）。`status` 取值最终：`pending_dns|verifying|issuing|active|dns_error|issue_error|renewing|unbound`。

### 7.2 工具与 API

| 工具 | 风险 | 签名 | 返回 |
| --- | --- | --- | --- |
| `bind_domain` | **confirm** | `{appId, domain, www?:bool}` | 首次 `{status:"pending", confirmation:{...}, domain:{...}}`；确认后返回 `{ok:true, domain:{id,domain,appId,status:"pending_dns",dns:{expected:"A → <serverIp>", check:"..."}, checkUrl, hint}}` 并异步推进 `check_domain` 状态机（或由 `check_domain` 驱动）。域名校验：`^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`，禁止 IP/`localhost`/已绑定到其他应用（`409 ND_E_DOMAIN_IN_USE`）；每应用最多 10 个域名。 |
| `check_domain` | auto | `{appId, domain?}` | 触发一次 DNS + 证书状态检查并返回 `{domain:{id,domain,status,dnsOk,resolvedIps,cert:{issued,expiresAt,issuer},httpsUrl,httpUrl,lastError,checkedAt}, hint}`；当 DNS 就绪且 `autoHttps=true` 时自动触发签发（`issuing`）并轮询到 `active`（签发适配器为 certbot 或 fake；真实环境需 80 端口可达）。 |
| `unbind_domain` | **confirm**（二次确认？契约：需确认，单次确认即可） | `{appId, domain}` | 首次 pending；确认后 `{ok:true, status:"unbound"}`，移除代理 server block 与证书引用（证书文件保留）。 |

- 多域名：同一 app 可绑定多个域名（`nd_domains` 多行）；`primary` 标记第一个 active 域名作为 `url`。
- 自动申请 Let's Encrypt：适配器 `CertProvider`（`Issue(domain) (certPEM, keyPEM, expiresAt, error)`、`Renew`）。真实实现调用 `certbot certonly --webroot -w <releases/current/artifacts/.../.well-known> -d <domain>` 或 `--nginx`，证书存 `/etc/letsencrypt/live/<domain>/`；fake 实现生成自签证书并返回到期时间。HTTPS 反代：适配器 `Proxy` 写 nginx 配置（`/etc/nginx/conf.d/nebula-deploy-<app>.conf` 或 `sites-available`+链接）`listen 443 ssl; server_name <domains>; ssl_certificate ...; location / { proxy_pass http://127.0.0.1:<port>; }` + 80→443 跳转 + `.well-known/acme-challenge`；`nginx -t` 校验后 `nginx -s reload`；失败回滚配置备份（复用现有 nginx 运维习惯）。fake 实现记录内存路由表（测试可查询）。
- 续期：后台每日检查，`cert_expires_at < now+30d` → `renewing` → `Renew` → 更新 `cert_expires_at`；失败标 `issue_error` 并告警。
- 未绑域名临时访问地址：每个应用在 proxy 适配器上总有 `tempUrl = http(s)://<serverIp>:<NEBULA_DEPLOY_PROXY_PORT|30080>/__nd/<app>/`（nginx 或 builtin 反代按 `X-Forwarded` 映射到当前版本端口；测试环境 fake 返回 `http://127.0.0.1:<proxyPort>/__nd/<app>/`），`app_status` 与部署响应始终返回 `tempUrl`；绑定并 active 后 `url` 为 `https://<domain>`，`tempUrl` 保留。
- 配置项（`kv["deploy.settings"]`）：`acmeEmail`、`serverIp`（默认 `NEBULA_DEPLOY_SERVER_IP` 或探测）、`autoHttps`（默认 true）、`proxyPort`、`dnsCheckMode`（real|fake）。`POST /console/domain/recheck` 手动。

---

## 8. 对外接口清单

统一约定：JSON camelCase；错误 `{"error":"中文消息","code":"ND_E_...","details":{...}}`；列表 `{items:[], total:n}`；操作 `{ok:true, ...}`；时间 ISO UTC `2006-01-02T15:04:05.000Z`。

### 8.1 Agent API（前缀 `/api/plugins/nebula-deploy/api/agent`，`Authorization: Bearer ndt_...`）

- `GET /me` → `{user, token:{id,name,tier,scopes,expiresAt}, server:{serverId, version, runtimeMode}}`
- `POST /apps/resolve {name, projectId?, environment?, stack?}` → `{app:{appId,projectId,name,environment,stack,status,url,tempUrl,currentVersion,port}, created, rebound:boolean}`
- `GET /apps` → `{items:[AppSummary], total}`（`list_apps`）
- `POST /apps/{appId}/deploy`（multipart：`bundle` + `package`；或 JSON `{bundleBase64, packageBase64}`? 仅 multipart；可选 query `?force=1&snapshot=1`）→ `DeployResult`（`{ok, appId, deployId, version, status:"succeeded|noop|failed|rolled_back", created?, changed:{code,deps,config}, url, tempUrl, health:{ok,checks,attempts,durationMs}, snapshot:{id,createdAt}|null, migrations:[{name,status}], error?:{code,message,details}, stages:[{name,status,startedAt,finishedAt,durationMs}], rollback?:{automatic:boolean,toVersion,reason}, dataRecoveryAvailable?:boolean, recoverHint?}`）。
- `POST /apps/{appId}/rollback {toVersion?, reason?}` → `{ok, app:{...}, deployment:{...}, rolledBackTo, health}`
- `POST /apps/{appId}/recover {toVersion?, snapshotId?, reason?}` → `{status:"pending", confirmation:{id,action,title,summary,confirmUrl,expiresAt,requiresSecond:true}}`（已存在同 app+snapshot 的 pending 则返回同一个）。
- `GET /apps/{appId}/status`（`app_status`）→ `{app:{appId,projectId,name,environment,stack,status,currentVersion,previousVersion,url,tempUrl,port,runtime,quota,health:{status,lastCheckAt,history:[...]},dataSizeBytes}, databases:[{key,dbId,engine,mode,envNames,status}], domains:[{domain,status,httpsUrl,certExpiresAt}], confirmations:[pending 摘要], lastDeploy:DeploySummary}`
- `GET /apps/{appId}/logs?lines=200&version=`（`app_logs`）→ `{lines:["..."], version, truncated}`（读取 `logs/runtime-vN.log` 尾部，最多 2000 行，脱敏）
- `GET /apps/{appId}/deployments` → `{items:[DeploySummary], total}`
- `GET /confirmations/{id}`（`confirm_status`）→ `{confirmation:{id,status,action,title,summary,confirmUrl,requiresSecond,result,error,createdAt,expiresAt,decidedAt}}`
- `POST /domains/bind {appId, domain, www?}`（`bind_domain`）→ 首次 pending 或 token admin 直接执行仍返回确认要求；返回同 §7.2。
- `GET /domains/check?appId=&domain=`（`check_domain`）→ 同 §7.2。
- `POST /domains/unbind {appId, domain}` → pending。
- `GET /databases?appId=`（`db_overview`）→ 同 §6.3。
- `POST /databases/{dbId}/query {sql, limit?, timeoutMs?, maxRows?}`（`db_query`）→ 同 §6.3。
- `POST /databases/{dbId}/backup {label?}`（`db_backup`）→ 同 §6.3。
- `GET /databases/{dbId}/backups`（`db_list_backups`）→ 同 §6.3。
- `POST /databases/{dbId}/restore {backupId}`（`db_restore`）→ pending（confirm）。
- `POST /mcp`（JSON-RPC 2.0：`initialize`、`tools/list`、`tools/call`）→ MCP 标准响应；`tools/list` 返回下表工具，`tools/call {name, arguments}` 映射到上述接口并返回 `{content:[{type:"text",text:JSON}]}`。
- 未列入的任何路径 → `404 ND_E_NOT_FOUND`；`/console/*` 不被 Agent token 访问。

**MCP / CLI 工具清单（22 个，名字两边一致）**：
`list_apps`、`resolve_app`、`deploy`、`rollback`、`recover`、`app_status`、`app_logs`、`confirm_status`、`bind_domain`、`check_domain`、`unbind_domain`、`db_overview`、`db_query`、`db_backup`、`db_list_backups`、`db_restore`、`delete_app`（confirm+second）、`list_deployments`、`get_snapshot`?（v2，不注册）、`update_env`?（不开放）、`get_quota`、`set_quota`（减小/降低需确认；MVP 可不开放 CLI，仅 Console）。
MVP 注册：`list_apps, resolve_app, deploy, rollback, recover, app_status, app_logs, confirm_status, bind_domain, check_domain, unbind_domain, db_overview, db_query, db_backup, db_list_backups, db_restore, delete_app, list_deployments`（18 个）。

### 8.2 Console API（前缀 `/api/plugins/nebula-deploy/api/console`，宿主登录态）

- `GET /overview` → `{server:{serverId,version,runtimeMode,runtimeBackend,dockerAvailable,systemdAvailable,serverIp,proxyPort}, apps:[AppSummary], databases:[DbSummary], domains:[DomainSummary], pendingConfirmations:n, snapshots:n, audit:[recent 20]}`
- `GET /apps`、`GET /apps/{appId}`（详情含 manifest、versions、deployments、domains、databases、snapshots、quota、runtimeInfo）、`POST /apps`（手动创建）、`DELETE /apps/{appId}`（需 JSON `{confirm:true, deleteData?:bool}`，内置确认对话框二次确认）、`POST /apps/{appId}/start|stop|restart`
- `POST /apps/{appId}/rollback`、`POST /apps/{appId}/snapshots {label?}`、`GET /apps/{appId}/logs?lines=300`、`GET /apps/{appId}/versions`
- `GET /confirmations?status=`、`GET /confirmations/{id}`、`POST /confirmations/{id}/approve {secondConfirm?:true}`、`POST /confirmations/{id}/reject`
- `GET /tokens`、`POST /tokens {name,tier,apps,expiresInDays}`（明文一次）、`DELETE /tokens/{id}`
- `GET /databases`、`POST /databases {name,engine,version?,appId?,quotaMb?}`、`POST /databases/external {name,engine,url,appId?}`、`DELETE /databases/{id}`（`{confirm:true, force?:bool, purge?:bool}`）、`POST /databases/{id}/backup`、`GET /databases/{id}/backups`、`POST /databases/{id}/restore {backupId, confirm:true}`、`GET /databases/{id}/dumps/{backupId}/download`（仅 Console 管理员，可选）
- `GET /domains`、`POST /domains/bind {appId, domain, www?}`、`POST /domains/check {appId, domain?}`、`POST /domains/unbind {appId, domain, confirm:true}`
- `GET /settings`、`PATCH /settings {acmeEmail?, serverIp?, autoHttps?, proxyPort?, backupRetentionDays?, snapshotRetentionCount?, dnsCheckMode?}`（存 `nd_settings`，审计）
- `GET /audit?limit=`（`nd_audit` 最近记录）
- `GET /health`（插件健康：`{ok, runtimeBackend, engine:{running,queue}, schemaVersion}`）
- 确认页路由：前端 `/?view=plugin-panel:nebula-deploy:nebula-deploy&confirm=<cfm_id>`（Console 登录态）读取 `GET /console/confirmations/{id}` 显示确认 UI。

### 8.3 Web 状态页（DeployPanel）

页签：**应用**（列表卡片：名称/状态/当前版本/URL/临时地址/健康点；点击进详情：版本列表、部署历史、日志、回滚/恢复按钮、快照列表）、**数据库**（列表/创建/备份列表/只读查询控制台）、**域名**（绑定/状态机/证书到期/检查/解绑）、**待确认**（pending 列表 + 确认页，二次确认 checkbox）、**令牌**（创建/列表/撤销）、**设置**（ACME 邮箱、服务器 IP、自动 HTTPS、保留策略、运行时模式显示）。稳定 `data-testid`：`deploy-panel-root`、`deploy-tab-apps|databases|domains|confirmations|tokens|settings`、`deploy-app-card-<appId>`、`deploy-confirm-page`、`deploy-confirm-approve`、`deploy-confirm-second-check`、`deploy-confirm-reject`、`deploy-rollback-btn`、`deploy-recover-btn`、`deploy-app-detail`、`deploy-db-query-input`、`deploy-db-query-run`、`deploy-toast`（通过宿主 onNotify）等。

---

## 9. 插件集成与代码结构

### 9.1 内置插件注册（`internal/nebulaedeploy/builtin.go`）

```go
ID: "nebula-deploy", Name: "NEBULA Deploy", Version: "1.0.0",
Description: "给 AI 用的服务器发布层：本地验证产物发布、版本化与蓝绿切换、健康检查与自动回滚、托管数据库、域名与 HTTPS。",
Author: "Nebula Console", Icon: "Rocket", Color: "#f97316", Category: "dev",
Permissions: []string{"hosts:read", "api:proxy", "notifications", "deploy:apps", "deploy:databases", "deploy:domains", "deploy:tokens"},
Backend: &builtin.Backend{Mode: "native"},
Contributes.Panels: []builtin.Panel{{ID: "nebula-deploy", Title: "NEBULA Deploy", Icon: "Rocket", Type: "native", Entry: "DeployPanel",
  Order: 76, Category: "extension", Description: "应用发布 · 蓝绿切换 · 自动回滚 · 托管数据库 · HTTPS 域名"}},
```

- `init()`：`builtin.Register`、`builtin.RegisterNative("nebula-deploy", func(deps) http.Handler { a := NewApp(deps); setInstance(a); return a })`、`builtin.RegisterLifecycle(...)`、`builtin.RegisterPublicAPI(PluginID, "/api/plugins/nebula-deploy/api/agent/", guard)`。
- 宿主改动（最小）：
  - `internal/api/deploy_builtin.go`：`import _ "github.com/nebula-console/nebula/internal/nebulaedeploy"`。
  - `internal/plugins/manifest.go` `PermissionLabels` 新增：`"deploy:apps":"发布与管理 AI 应用"`, `"deploy:databases":"管理托管数据库与备份"`, `"deploy:domains":"绑定域名与签发 HTTPS 证书"`, `"deploy:tokens":"签发/撤销 AI 部署令牌"`。
  - `components/plugins/types.ts` `PERMISSION_LABELS` 同步；`components/plugins/nativePanels.tsx` 注册 `DeployPanel`；`components/hub/HubView.tsx` `PLUGIN_PANEL_DEFAULTS` + `ICON_MAP` 增加 `nebula-deploy` / `Rocket`；`components/layout/ConsoleShell.tsx` `PLUGIN_ICONS` 增加 `Rocket`。
  - `cmd/nebula/main.go` 入口分发 CLI 子命令（见 §9.2）。
  - 验证脚本基线：`internal/plugins/panelmeta/panelmeta_test.go` 与 `scripts/verify-hub-meta.mjs` 的 11 项表追加 `nebula-deploy`（变成 12 项）；设置中心/插件数量断言保持兼容（`>=`）。
- 审计：所有写操作 `a.audit("deploy", "<中文摘要>", "", "", meta)`（`deps.Audit`）并写 `nd_audit(id, ts, user, actor, token_id, app_id, action, risk, ok, summary, meta_json)`；敏感字段（password/token/url 含凭据）永不进入。
- 设置：插件自身设置存 `nd_settings(key,value,updated_at)`，并在 Console Settings Center 的「通用/部署」不新增独立 section（避免破坏现有 5 页签测试），设置入口在 DeployPanel「设置」页签。
- 前端通知：`onNotify` Toast；待确认徽标通过 Console 轮询 `GET /console/overview` 的 `pendingConfirmations`（或 SSE，v1）。

### 9.2 代码结构与职责（MVP 文件级）

```
internal/nebulaedeploy/
  builtin.go        # init(): Register / RegisterNative / RegisterLifecycle / RegisterPublicAPI
  app.go            # App 结构、NewApp、Start/Stop/Refresh/Health、mux、ServeHTTP、writeJSON/writeErr/decodeJSON/newID/nowISO/audit、engine goroutine
  schema.go         # nd_* 表建表语句 + schema 版本管理（ensureSchema）
  store.go          # 仓储：apps/tokens/confirmations/deployments/domains/databases/backups/dumps/migrations/snapshots/audit/settings
  auth.go           # 部署令牌生成/校验/scope/tier、风险分级表、requireAgent/requireConsole
  risk.go           # 风险等级常量与 action 表、确认创建/查询/审批/拒绝/过期
  bundle.go         # bundle.json 结构、解析、校验、哈希重算（bundleId/hashes/artifacts）、ndpack 解包安全校验
  engine.go         # 发布引擎：Deploy/Rollback/Recover 状态机、变更检测、快照/恢复、迁移执行、蓝绿、健康检查、自动回滚、队列/串行锁、GC
  runtime.go        # Runtime 接口 + 选择（docker/systemd/fake）；Start/Stop/Health/Logs/Inspect
  runtime_docker.go # Docker/Podman 命令实现（Run detached with limits/network/volume/readonly/env）
  runtime_systemd.go# systemd unit + 独立用户实现（useradd/systemctl）
  runtime_fake.go   # 测试/演示：本地子进程（exec.Command 启动 node/go 产物）或 mock；用于无 Docker/无 root 环境
  proxy.go          # Proxy 接口（nginx / fake）；gateway tempUrl / domain vhost；模板与 reload
  proxy_nginx.go    # 真实 nginx 配置写入（/etc/nginx/conf.d）与 nginx -t/reload
  proxy_fake.go
  certs.go          # CertProvider 接口 + certbot 实现 + fake 自签实现 + 续期检查
  dns.go            # DNS 检查（net.LookupHost/Resolver；dnsCheckMode=fake 时用配置映射/回调）
  domain.go         # 域名状态机 bind/check/unbind/续期
  dbmgr.go          # 托管数据库接口：EnsureDatabase/Dump/Restore/Backup/Delete/List + Docker 实现 + 宿主引擎回退 + fake(sqlite 桩)
  dbquery.go        # 只读 SQL 校验、LIMIT/超时/行数/脱敏执行（pgx? 不新增依赖：通过 docker exec psql/mysql 或命令行 psql/mysql；fake 用 sqlite/内存表）
  api_agent.go      # Agent API 路由
  api_console.go    # Console API 路由（含 tokens/confirmations/databases/domains/settings/audit）
  api_mcp.go        # 服务端 MCP JSON-RPC（tools/list, tools/call）
  cli/              # CLI 子包：run.go、pack.go（stack 检测/构建/本地验证/bundle 生成）、client.go（HTTP/Agent API + multipart）、project.go（.nebula/project.json）、config.go（~/.nebula/deploy.json）、install_ai.go（Skill+MCP 写入本机 AI 工具）、commands.go、doctor.go、templates.go（go:embed SKILL.md 若需要）
  *_test.go         # 单元测试（bundle、风险、db query、状态机、runtime fake、domain 状态机等）
components/panels/deploy/DeployPanel.tsx + subcomponents
lib/panels/deploy/types.ts, api.ts
packaging/deploy/skill/nebula-deploy/SKILL.md
packaging/deploy/mcp/nebula-deploy-mcp.mjs
scripts/install-deploy-ai.sh
```

### 9.3 `nd_*` 表（主库 `nebula.db`，幂等；时间 TEXT ISO UTC）

```sql
nd_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)
nd_tokens(id TEXT PRIMARY KEY, user TEXT NOT NULL DEFAULT 'admin', name TEXT NOT NULL, tier TEXT NOT NULL DEFAULT 'deployer',
  scopes_json TEXT NOT NULL DEFAULT '{}', prefix TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL DEFAULT '', revoked_at TEXT NOT NULL DEFAULT '', last_used_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL)
nd_apps(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, user TEXT NOT NULL DEFAULT 'admin', name TEXT NOT NULL, slug TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT 'prod', stack TEXT NOT NULL DEFAULT 'static', status TEXT NOT NULL DEFAULT 'stopped',
  current_version INTEGER NOT NULL DEFAULT 0, previous_version INTEGER NOT NULL DEFAULT 0, port INTEGER NOT NULL DEFAULT 0,
  runtime TEXT NOT NULL DEFAULT 'docker', quota_json TEXT NOT NULL DEFAULT '{}', manifest_yaml TEXT NOT NULL DEFAULT '',
  runtime_json TEXT NOT NULL DEFAULT '{}', data_size_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NOT NULL DEFAULT '',
  UNIQUE(user, name))
nd_ports(port INTEGER PRIMARY KEY, app_id TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'app', reserved_until TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)
nd_deployments(id TEXT PRIMARY KEY, app_id TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL DEFAULT 'deploy',
  status TEXT NOT NULL, bundle_id TEXT NOT NULL DEFAULT '', changed_json TEXT NOT NULL DEFAULT '{}',
  snapshot_id TEXT NOT NULL DEFAULT '', stages_json TEXT NOT NULL DEFAULT '[]', health_json TEXT NOT NULL DEFAULT '{}',
  error_code TEXT NOT NULL DEFAULT '', error_message TEXT NOT NULL DEFAULT '', error_detail_json TEXT NOT NULL DEFAULT '{}',
  rollback_to INTEGER NOT NULL DEFAULT 0, started_at TEXT NOT NULL, finished_at TEXT NOT NULL DEFAULT '')
nd_releases(app_id TEXT NOT NULL, version INTEGER NOT NULL, bundle_id TEXT NOT NULL, bundle_json TEXT NOT NULL DEFAULT '{}',
  hashes_json TEXT NOT NULL DEFAULT '{}', path TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL, PRIMARY KEY(app_id, version))
nd_snapshots(id TEXT PRIMARY KEY, app_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'pre-deploy', from_version INTEGER NOT NULL DEFAULT 0,
  label TEXT NOT NULL DEFAULT '', path TEXT NOT NULL, data_sha256 TEXT NOT NULL DEFAULT '', dbs_json TEXT NOT NULL DEFAULT '[]',
  size_bytes INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, expires_at TEXT NOT NULL DEFAULT '')
nd_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, app_id TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL,
  sha256 TEXT NOT NULL, db_key TEXT NOT NULL DEFAULT 'main', status TEXT NOT NULL, applied_at TEXT NOT NULL, error TEXT NOT NULL DEFAULT '')
nd_databases(id TEXT PRIMARY KEY, user TEXT NOT NULL DEFAULT 'admin', name TEXT NOT NULL, engine TEXT NOT NULL DEFAULT 'postgres',
  mode TEXT NOT NULL DEFAULT 'managed', version TEXT NOT NULL DEFAULT '', app_id TEXT NOT NULL DEFAULT '', container TEXT NOT NULL DEFAULT '',
  port INTEGER NOT NULL DEFAULT 0, db_name TEXT NOT NULL DEFAULT '', username TEXT NOT NULL DEFAULT '',
  password_enc TEXT NOT NULL DEFAULT '', external_url_enc TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'creating',
  quota_mb INTEGER NOT NULL DEFAULT 1024, size_bytes INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  deleted_at TEXT NOT NULL DEFAULT '', UNIQUE(user, name))
nd_app_databases(app_id TEXT NOT NULL, db_key TEXT NOT NULL, db_id TEXT NOT NULL, env_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL, PRIMARY KEY(app_id, db_key))
nd_backups(id TEXT PRIMARY KEY, db_id TEXT NOT NULL, file TEXT NOT NULL, size_bytes INTEGER NOT NULL DEFAULT 0, sha256 TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'manual', status TEXT NOT NULL DEFAULT 'done', created_at TEXT NOT NULL)
nd_domains(id TEXT PRIMARY KEY, app_id TEXT NOT NULL, domain TEXT NOT NULL UNIQUE, is_primary INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending_dns', dns_ok INTEGER NOT NULL DEFAULT 0, resolved_ips_json TEXT NOT NULL DEFAULT '[]',
  cert_path TEXT NOT NULL DEFAULT '', key_path TEXT NOT NULL DEFAULT '', cert_expires_at TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '', last_check_at TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  unbound_at TEXT NOT NULL DEFAULT '')
nd_confirmations(id TEXT PRIMARY KEY, app_id TEXT NOT NULL DEFAULT '', db_id TEXT NOT NULL DEFAULT '', token_id TEXT NOT NULL DEFAULT '',
  user TEXT NOT NULL, action TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, risk TEXT NOT NULL DEFAULT 'confirm',
  payload_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'pending', requires_second INTEGER NOT NULL DEFAULT 0,
  second_confirmed_at TEXT NOT NULL DEFAULT '', result_json TEXT NOT NULL DEFAULT '{}', error_code TEXT NOT NULL DEFAULT '',
  error_detail TEXT NOT NULL DEFAULT '', confirm_url TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL, decided_at TEXT NOT NULL DEFAULT '', decided_by TEXT NOT NULL DEFAULT '')
nd_audit(id TEXT PRIMARY KEY, ts TEXT NOT NULL, user TEXT NOT NULL DEFAULT '', actor TEXT NOT NULL DEFAULT 'agent',
  token_id TEXT NOT NULL DEFAULT '', app_id TEXT NOT NULL DEFAULT '', action TEXT NOT NULL, risk TEXT NOT NULL DEFAULT 'auto',
  ok INTEGER NOT NULL DEFAULT 1, summary TEXT NOT NULL DEFAULT '', meta_json TEXT NOT NULL DEFAULT '{}')
nd_schema_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)
```

### 9.4 运行时适配器接口（`runtime.go`）

```go
type Runtime interface {
    Name() string // "docker" | "systemd" | "fake"
    Available() bool
    Prepare(ctx context.Context, app *AppModel) error                 // 创建容器网络 / 系统用户 / 目录权限
    Start(ctx context.Context, req StartRequest) (Instance, error)    // 启动某版本（新端口，蓝绿不停旧）
    Stop(ctx context.Context, inst Instance) error
    Remove(ctx context.Context, inst Instance) error                  // 清理旧版本实例（保留 releases 文件）
    Status(ctx context.Context, inst Instance) (InstanceStatus, error)
    Logs(ctx context.Context, inst Instance, lines int) ([]string, error)
}
type StartRequest struct { AppID, User string; Version, Port int; ReleaseDir, DataDir, LogPath string; Bundle *Bundle; Env map[string]string; Resources Resources }
type Instance struct { ID string; AppID string; Version, Port int; Container, Unit string }
```

- `Start` 的 `Env` 已包含 `PORT`、`HOST/HOSTNAME`、`DATA_DIR`、`NODE_ENV`、数据库注入与 `bundle.runtime.env`（bundle 中非机密配置；机密由服务器注入）。`runtime.startCommand` 仅允许白名单首命令（`node|dotnet|java|./bin/<name>|sh?` 不允许 `sh`；可执行产物须在 `artifacts/` 内且为普通文件）；静态站不需要 Start（Runtime 返回 `Instance{ID:"static-..."}` 并直接成功，代理直接服务 `artifacts/static.root`）。
- `docker` 实现：检测 `docker` 或 `podman`；每次 `Start`：`docker run -d --name nebula-deploy-<user>-<app>-v<ver> --label nebula.deploy=1 --label nebula.app=<appId> --network nebula-deploy-<user> --restart=no --memory <mb>m --cpus <cpu> --pids-limit <pids> --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp:rw,size=64m --user <uid>:<gid> -v <releaseDir>:/app:ro -v <dataDir>:/data:rw -w /app/artifacts -p 127.0.0.1:<port>:<port> --env-file <envfile> <image> <startCommand...>`；镜像选择：静态 `nginx:alpine`；node/next `node:24-alpine`；java `eclipse-temurin:21-jre`；dotnet `mcr.microsoft.com/dotnet/aspnet:8.0`；go 使用 `gcr.io/distroless/static-debian12` 或 `debian:bookworm-slim`（需本地镜像；不可拉取时返回 `ND_E_RUNTIME_UNAVAILABLE` 带 `docker pull` 提示）。机密 env 通过 `--env-file` 临时文件（0600，在 `<DATA_DIR>/deploy/tmp/`，启动后立即删除；容器内 env 只读）。
- `systemd` 实现：无 Docker 或 `NEBULA_DEPLOY_RUNTIME=systemd` 时；创建用户（`useradd --system --no-create-home --shell /usr/sbin/nologin nd-<user>-<app>` 若不存在）、chown data，写 unit 与 env 文件，`systemctl daemon-reload && systemctl start <unit>`；停止/移除用 `systemctl stop/disable` + 删 unit。非 root 无 systemd 时返回 `ND_E_RUNTIME_UNAVAILABLE`（提示 sudo 或启用 Docker）。
- `fake` 实现（`NEBULA_DEPLOY_FAKE=1` 或 `NEBULA_DEPLOY_RUNTIME=fake`）：直接以当前用户用 `exec.Command` 启动 `startCommand`（静态则仅记录监听端口占位），`Env` 注入，记录进程到内存/file， `Logs` 读 `logs/runtime-vN.log`；`Stop` 杀进程组。用于无权限环境/CI 端到端验证；仍走真实文件布局与健康检查。
- 选择顺序 `auto`：`docker info` 成功 → docker；否则 systemd 可用且有 root/可 sudo → systemd；否则 fake? **不**：生产 `auto` 返回 `ND_E_RUNTIME_UNAVAILABLE` 并提示；验证脚本显式传 `NEBULA_DEPLOY_RUNTIME=fake`（或环境有 Docker 时真实 Docker）。

---

## 10. 安装与小白体验

- `scripts/install-linux.sh` 扩展（可选参数，不破坏现有行为）：`--with-deploy-ai`（默认开启? 设为默认开启但失败不阻断安装；`--no-deploy-ai` 关闭）。安装完成后：
  1. 调本机 API（需管理员会话/token，或直接调用 CLI `nebula deploy-admin-init` 写入）：生成默认部署令牌 `nebula-deploy-<hostname>`（tier `deployer`，90 天），明文仅打印一次（若检测到本机有 AI 工具则写入 `~/.nebula/deploy.json` 0600，否则仅打印并提示在 Console「NEBULA Deploy → 令牌」创建）。
  2. 运行 `nebula install-ai --server <http://127.0.0.1:PORT> --token <ndt_...>`：写 Skill 到检测到的 AI 工具目录并注册本地 MCP 配置：
     - Claude Code：`~/.claude/skills/nebula-deploy/SKILL.md`，`~/.claude.json` 或 `~/.claude/settings.json` 的 `mcpServers.nebula-deploy = {command:"node", args:["<path>/nebula-deploy-mcp.mjs"]}`（用 `claude mcp add` 若可用则调用，不破坏已有键）
     - Codex：`~/.codex/skills/nebula-deploy/SKILL.md`，`~/.codex/config.toml` `[mcp_servers.nebula-deploy]`（文本追加时检测已存在）
     - WorkBuddy：`~/.workbuddy/skills/nebula-deploy/SKILL.md`、`~/.workbuddy/mcp.json`（若存在则合并 `mcpServers`，不存在则创建）
     - 未知/未安装工具 → 仅打印已写入/跳过的目标；`--dry-run` 打印计划不写。
- 令牌生成：Console `DeployPanel → 令牌 → 新建`（选择权限档/作用域/有效期）；或 `nebula admin token create --name ...`（Console 本机 CLI 子命令，需宿主登录？MVP 提供 `nebula token create` 调用 Console API 需管理员 token）。明文只显示一次。
- 典型对话流程（Skill 引导）：
  1. 用户：“帮我把这个项目发布上线。”
  2. AI 运行 `nebula doctor` → 检查环境与栈；运行 `nebula pack` → 本地构建、本地临时库验证、生成 `bundle.json`（含探测到的数据库变量名）；失败则修复后重试。
  3. AI 运行 `nebula deploy` → 首次 `resolve_app` 创建应用并写回 `.nebula/project.json`；上传产物 → 服务器快照/迁移/启动/健康检查/切换 → 返回 URL。
  4. AI 调用 `nebula status` 查看健康与访问地址；失败时按结构化 `code`/`details` 修复重试；`nebula logs` 查看日志。
  5. 需要域名：AI 调 `bind_domain` → 返回待确认，提示用户在 Console 确认并配置 DNS → 用户点确认 → AI 调 `check_domain` 直到 `active`。
  6. 升级失败/迁移失败：AI 调 `recover` → 返回待确认并解释将恢复的代码与数据快照 → 用户在确认页勾选并二次确认 → 服务器一键恢复；AI 轮询 `confirm_status` 直到 `executed`。

---

## 11. 安全与审计

- **边界**：Agent API 仅暴露 §8.1 白名单；`/console/*` 不可被 `ndt_` 访问；任意路径/命令/写 SQL/读密钥在路由与校验层双重拒绝（`ND_E_FORBIDDEN`）。
- **路径安全**：所有相对产物路径在解包时拒绝绝对路径、`..`、反斜杠、NUL、符号链接/设备文件；解包总量上限（60MB）与条目上限（20000）；单文件上限 20MB。
- **命令安全**：`startCommand` 只允许 `Runtime` 白名单与产物内可执行文件；不经过 shell 拼接；迁移仅 `.sql` 由数据库客户端通过 stdin 执行；Docker 参数固定模板，应用名/域名/端口都在正则白名单内。
- **机密**：DB 密码、外部 URL、令牌哈希、env 机密：`enc:v1:` AES-256-GCM（复用 `internal/crypto`，宿主 `CONSOLE_ENCRYPTION_KEY`/meta key）；仅 runner 注入；`nd_audit`/`nd_deployments`/日志/响应中走统一脱敏（`redact`：替换 `ndt_*`、`enc:v1:*`、`password=...`、URL 中 `://user:pass@`）。
- **审计**：Agent/Console 所有写操作 `deps.Audit("deploy", ...)` + `nd_audit`；字段：谁（user/actor/token_id）、对哪个 app/db、动作、风险级别、结果、摘要（脱敏）；保留最近 5000 条（清理超出）。
- **限流**：Agent API 简单 token 级限流（默认 120 req/min，溢出 429 `ND_E_RATE_LIMIT`）；`deploy` 每应用串行（并发发布返回 `409 ND_E_DEPLOY_BUSY`）；`db_query` 每令牌并发 2。
- **二次确认**：`recover`/`delete_app`/`db_delete`/`db_restore` 强制 `requires_second`；确认仅绑定用户可操作且 30 分钟过期；AI 无法 approve。
- **不存在任意命令永不开放**：契约中无 exec/shell 工具；v1/v2 也不增加。

---

## 12. 错误码表

| code | HTTP | 含义 / 触发 |
| --- | --- | --- |
| `ND_E_BAD_REQUEST` | 400 | JSON 非法/参数缺失/格式错误 |
| `ND_E_VALIDATION` | 400 | 字段校验失败（名称、域名格式、端口等），`details.field` |
| `ND_E_UNAUTHORIZED` | 401 | 缺少/无效/过期的部署令牌或未登录 |
| `ND_E_FORBIDDEN` | 403 | 永不开放操作、越权、token 无权限档 |
| `ND_E_TOKEN_SCOPE` | 403 | 令牌 applications 不含该 appId |
| `ND_E_NOT_FOUND` | 404 | 路径/资源不存在 |
| `ND_E_APP_NOT_FOUND` | 404 | appId 不存在（含换服务器提示 `details.action="rebind"`） |
| `ND_E_VERSION_NOT_FOUND` | 404 | 回滚目标版本不存在 |
| `ND_E_DB_NOT_FOUND` / `ND_E_BACKUP_NOT_FOUND` / `ND_E_SNAPSHOT_NOT_FOUND` / `ND_E_CONFIRM_NOT_FOUND` / `ND_E_DOMAIN_NOT_FOUND` | 404 | 对应资源不存在 |
| `ND_E_SERVER_MISMATCH` | 409 | 本地 project.json 绑定的 serverId 与当前服务器不同（重新绑定提示） |
| `ND_E_APP_NAME_TAKEN`? | 409 | 同用户已存在同名不同 projectId?（默认复用已有；仅 Console 手动创建时） |
| `ND_E_DEPLOY_BUSY` | 409 | 该应用正在发布/回滚/恢复 |
| `ND_E_CONFIRM_DONE` | 409 | 确认单已处理（approved/rejected/executed） |
| `ND_E_DOMAIN_IN_USE` | 409 | 域名已绑定其他应用或已存在 |
| `ND_E_DB_IN_USE` | 409 | 数据库仍被应用绑定，不能删除 |
| `ND_E_DB_NAME_TAKEN` | 409 | 数据库/应用 slug 冲突 |
| `ND_E_CONFIRM_EXPIRED` | 410 | 确认单过期 |
| `ND_E_TOO_LARGE` | 413 | 上传包/请求体超过上限 |
| `ND_E_BUNDLE_INVALID` | 422 | bundle.json 缺字段/版本不支持/解包非法 |
| `ND_E_BUNDLE_LOCAL_VERIFY` | 422 | localVerify 未通过/过期/缺检查项 |
| `ND_E_BUNDLE_HASH_MISMATCH` | 422 | 文件/代码/依赖/配置哈希与声明不符 |
| `ND_E_BUNDLE_UNSUPPORTED_STACK` | 422 | 未知 stack 或 war 无 Main-Class（`ND_E_STACK_WAR_NO_MAIN`） |
| `ND_E_HEALTH_FAILED` | 422（部署结果内） | 健康检查超时/非预期状态码 |
| `ND_E_HEALTH_CONFIG` | 422（部署结果内） | 健康检查阶段疑为环境变量/数据库配置错配，`details.missingEnv` |
| `ND_E_START_FAILED` | 422（部署结果内） | 进程启动即退出 |
| `ND_E_MIGRATION_FAILED` | 422（部署结果内） | 迁移脚本执行失败，`details.dataRecoveryAvailable=true` |
| `ND_E_MIGRATION_UNSUPPORTED` | 400 | 迁移含非 `.sql` 或外部库迁移未开启 |
| `ND_E_LOCAL_TOOL_MISSING` | CLI 退出码 3 | 本地缺少构建工具（Node/Go/Java/.NET 等） |
| `ND_E_LOCAL_VERIFY` | CLI 退出码 4 | 本地验证失败（构建/启动/健康检查） |
| `ND_E_LOCAL_NOT_CONFIGURED` | CLI 退出码 5 | 未配置 `~/.nebula/deploy.json`（运行 nebula login） |
| `ND_E_SECOND_CONFIRM_REQUIRED` | 400 | 二次确认操作缺少 `secondConfirm:true` |
| `ND_E_CONFIRM_USER` | 403 | 非绑定用户尝试确认 |
| `ND_E_RUNTIME_UNAVAILABLE` | 503 | 默认/指定运行时不可用（无 Docker 且无 systemd/权限） |
| `ND_E_DB_UNAVAILABLE` | 503 | 托管数据库无法创建/启动/连接 |
| `ND_E_QUOTA` | 413/422 | 超出应用磁盘/包大小配额 |
| `ND_E_RATE_LIMIT` | 429 | 请求过频 |
| `ND_E_INTERNAL` | 500 | 未预期内部错误（详情记日志，响应脱敏） |

---

## 13. 验证脚本与验收清单（沿用 `scripts/verify-*.mjs` 风格）

所有脚本：自带构建/启动独立端口与临时 `DATA_DIR`（`/tmp/nebula-deploy-data-*`），失败退出码 1，最后清理；使用 `NEBULA_AUTH_DISABLED=1`；运行时使用 `NEBULA_DEPLOY_RUNTIME=fake` 或真实 Docker（若可用，通过环境变量选择；脚本内部对真实证书/DNS 走 fake）。`verify-all.mjs` 的 `KNOWN`/`ORDER` 增加条目。

1. **`scripts/verify-deploy.mjs`**（端口 3220，单元/接口/状态机，fake 适配器）：
   - 插件注册：`GET /api/plugins` 含 `nebula-deploy`（builtin、enabled、native、permissions 含 deploy:*）；`/api/plugins/contributions` 含面板 `nebula-deploy`（title/icon/color/order 76/category extension）；`GET /api/plugins/contributions` 与 `verify-hub-meta` 期望表同步。
   - 鉴权与令牌：无令牌访问 agent → 401 JSON；错误令牌 → 401；过期令牌 → 401；tier=reader 调 deploy → 403；scope 外 app → 403；Console 创建令牌明文只返回一次且 DB 仅存 hash；`GET /agent/me`。
   - 风险分级：`list_apps/app_status/db_overview/db_query/bind_domain?` 自动/确认分类断言；`bind_domain` 返回 pending + confirmUrl；`recover`/`db_restore`/`delete_app` 返回 pending `requiresSecond:true`；Agent 调 approve → 404/403；未登录 Console approve → 401；错误用户 → 403（可模拟）；缺 `secondConfirm:true` → 400 `ND_E_SECOND_CONFIRM_REQUIRED`；确认后状态 `executed`；重复确认 → 409 `ND_E_CONFIRM_DONE`；过期 → 410（用短 TTL 设置或注入时钟/`expiresAt` 回拨）。
   - `resolve_app`：首次创建 `created:true` 写库；再次同 name `created:false`、`rebound:true` 不重复；多环境 `-staging` 为不同 app；`list_apps` 找回；换服务器 serverId 不符 → 409 `ND_E_SERVER_MISMATCH`；未知 appId → 404 `ND_E_APP_NOT_FOUND` 带 rebind 提示。
   - bundle 校验：缺字段/非法 tar/绝对路径/符号链接/超限 → 422 `ND_E_BUNDLE_INVALID`/413；`localVerify.ok=false` → `ND_E_BUNDLE_LOCAL_VERIFY`；篡改 artifact → `ND_E_BUNDLE_HASH_MISMATCH`；重算 bundleId 成功才通过。
   - 目录布局：发布后检查 `<root>/var/lib/nebula/users/admin/apps/<app>/{manifest.yaml,releases/v1/{bundle.json,artifacts,...},current->releases/v1,data,backups,logs}`，releases 只读（mode 检查/写入被拒），data 独立，`releases/v1` 无运行期写入。
   - 发布流程：build 一个最小静态包 + 一个最小 Node 包（fixture 在 `scripts/fixtures/deploy/`，或运行时在 `/tmp` 生成，用 `exec` 真 node 进程 fake runtime）→ deploy 成功 v1；相同 bundle 再发 → `noop`；改代码 → v2 蓝绿切换 current→v2、previous→v1；健康检查失败（fixture 返回 500/不监听）→ 自动回滚，current 仍 v1，`error.code=ND_E_HEALTH_FAILED`，旧版本仍在服务；配置错配（缺 DATABASE_URL 日志提示）→ `ND_E_HEALTH_CONFIG` 结构化 details；迁移失败场景（迁移 SQL 对错误库）→ `ND_E_MIGRATION_FAILED` + `dataRecoveryAvailable:true` + 快照存在。
   - 回滚与恢复：rollback 到 v1 → current→v1 健康；`recover` 待确认 → Console 二次确认执行 → 版本回到 v1、data 文件与托管库内容恢复到发布前（对比标记文件/db 行）；`db_backup` 前后。
   - 数据库：创建托管 postgres 与 mysql（fake/docker 适配器；本机有 Docker 且允许时测试真实容器，否则 fake sqlite 桩）→ 随机密码注入环境变量（应用读取 env 输出前 4 位? 测试注入值存在且非空、不等于 bundle 值）；`db_overview` 不含密码；`db_query` 只读成功、写 SQL 拒绝（`ND_E_FORBIDDEN`/400 只读）、多语句拒绝、自动 LIMIT、超时、行数上限、敏感列脱敏；`db_backup` 生成文件与 `nd_backups` 记录；`db_restore` pending+二次确认后恢复；`db_delete` 绑定时 `ND_E_DB_IN_USE`；删 app 不删 db。
   - 域名（fake DNS/Cert/Proxy）：bind_domain confirm → 确认 → `pending_dns`；`check_domain` DNS 未就绪 `dns_error`/`pending_dns`；DNS 就绪（fake 回调）→ `issuing`→`active`（证书到期）；多域名；unbind confirm → `unbound` 代理配置移除；tempUrl 始终存在；续期任务将临期证书 `renewing`→`active`。
   - 审计：`GET /console/audit` 含 deploy/rollback/recover/bind_db 等记录且无密码/令牌明文；`/api/audit` 宿主审计含 deploy 类型。
   - 插件生命周期：禁用插件后 `/api/plugins/nebula-deploy/api/*` 409；启用恢复；重启持久化（app/版本/令牌/确认）。
2. **`scripts/verify-deploy-cli.mjs`**（端口 3221 + 本地临时项目目录）：
   - 生成 6 类最小项目 fixture（static/node/next/dotnet/go/java）在 `/tmp/nebula-deploy-cli-*`（next/dotnet/java 可仅检测与 bundle 生成/mock 构建命令；static/node/go 真实构建 + 本地验证；若工具缺失则 skip 并标记）。
   - `nebula doctor --json`；`nebula pack` 产出 `.nebula/build`/bundle.json（校验字段、hashes、localVerify、artifacts），栈识别 static/node/next/dotnet/go/java 正确；go 产物 `file` 为 Linux ELF；`.env`/prisma/docker-compose 变量名探测写入 `databases[].env`，找不到用默认 `DATABASE_URL` / `DB_*`；本地验证强制本地 DB 不连远程 URL；构建失败则 pack 失败非零退出。
   - `nebula login --server --token` 写 `~/.nebula/deploy.json`（用 `HOME` 重定向到 tmp）；`nebula deploy --json` 首次创建并写 `.nebula/project.json`（appId/projectId/name/server）；再跑复用不重复；删除本地 project.json 后 `list_apps` + `link` 找回；`status/logs/rollback/list_apps/bind_domain/check_domain/db_overview/db_query/db_backup/db_restore/recover` 经 CLI 跑通（含待确认提示与轮询）；`install-ai --dry-run` 与真实写入（HOME=tmp）生成 Skill 文件与 MCP 配置（Claude/Codex/WorkBuddy 目录）。
   - 本地 MCP `packaging/deploy/mcp/nebula-deploy-mcp.mjs`：以 stdio 子进程发 `initialize`/`tools/list`/`tools/call(app_status / list_apps)` 断言 JSON-RPC 响应与工具数（≥18）；工具调用转发到服务端成功。
3. **`scripts/verify-deploy-e2e.mjs`**（真实技术栈端到端，端口 3222，`NEBULA_DEPLOY_RUNTIME` 按环境自动：Docker 可用→真实 Docker，否则 fake；默认 fake 以确保 CI 稳定，`--runtime docker` 可强制）：
   - 真实仓库内（或 `/tmp` 生成）最小静态站点 + Node（+ Go）项目，通过 `nebula pack` → `nebula deploy` 发布，访问 tempUrl 得到正确响应内容；更新内容重新发布 v2 → 访问新内容；回滚 v1 → 旧内容；数据库托管（Docker postgres:16 可用时真实创建并注入；应用读取 `DATABASE_URL` 写入表/查询；`db_query` 只读返回行）→ 恢复快照后内容回退。
4. **`scripts/verify-deploy-ui.mjs`**（Playwright，端口 3422；依赖 Chromium）：进入 Hub 卡片/导航 `nav-plugin-nebula-deploy` → DeployPanel 渲染 6 页签；创建应用、部署（经 API 准备数据）状态可见；待确认页（`?view=plugin-panel:nebula-deploy:nebula-deploy&confirm=<id>`）显示人话说明、recover 需勾选复选框 + 二次按钮才可确认，确认后状态更新；数据库页签查询控制台返回脱敏结果；令牌页签创建令牌显示一次；无 console error / 失败请求。

验收门槛：`go build ./cmd/nebula`、`go test ./...`、`node scripts/verify-deploy.mjs`、`node scripts/verify-deploy-cli.mjs`、`node scripts/verify-deploy-e2e.mjs` 全 PASS（UI 脚本在有 Chromium 时 PASS）；`verify-hub-meta.mjs` 更新后期望表通过；不破坏现有 `verify-core/plugins` 等断言。

---

## 14. 分阶段实施路线

| 阶段 | 范围 | 验收 |
| --- | --- | --- |
| **MVP**（本轮） | 插件骨架 + `nd_*` 表 + 令牌/风险分级/确认 + 目录布局 + bundle 校验 + 发布引擎（首次/更新/蓝绿/健康检查/自动回滚/变更检测）+ 普通回滚 + `recover`（快照+代码+数据，二次确认）+ 托管 PostgreSQL/MySQL 创建与注入 + `db_overview/db_query/db_backup/db_restore/db_list_backups` + 域名状态机（fake 证书/DNS + 真实 nginx/certbot 适配器）+ 运行时 Docker/systemd/fake 三实现（fake 端到端可验证）+ 6 大技术栈本地 pack 与 bundle 识别（static/node/go 真实验证，其余构建适配）+ CLI/MCP/Skill/project.json + 插件集成（Hub/导航/权限/审计）+ DeployPanel 状态页与确认 UI + `verify-deploy*.mjs` | 上述 4 个 verify 脚本 PASS |
| **v1** | 真实 Docker 端到端全栈镜像拉取与缓存、真实 certbot/nginx 线上签发与续期、外部数据库完整管理、分段/断点上传与大包、迁移 `.sql` 事务包装与 dry-run、应用配额与磁盘监控、每日备份+保留策略 UI、批量应用/项目、SSE 实时部署日志与待确认推送、Webhook 事件、版本列表与多版本并存预热、Token 轮换/作用域细化 | v1 脚本 + 真实服务器 smoke |
| **v2** | 多用户/团队与 RBAC、远程主机部署目标（复用 Console SSH hosts 作为第二服务器）、对象存储产物分发、K8s 目标、蓝绿加权/金丝雀、自动扩容、预览环境、计费与配额策略、审计导出、备份异地复制、插件外置 sidecar 协议 | — |

---

## 15. 待确认点（实现时按默认值推进，owner 可后改）

1. 默认托管数据库容器固定 `postgres:16` / `mysql:8` 是否可接受（镜像需本机可拉取或预置）。
2. 部署令牌默认有效期 90 天、默认权限档 `deployer`。
3. 未绑域名临时访问地址的代理端口默认 `30080`（本地/测试可配）；生产是否改用 nginx 80/443 子路径或随机子域名。
4. `recover` 的“二次确认”实现为确认页复选框 + 二次提交（后端 `secondConfirm:true`），是否还需要手机/TOTP 二次验证（v1 可加）。
5. 迁移失败时 MVP 自动回滚代码但不自动恢复数据（需用户确认 `recover`），是否符合“一键恢复需二次确认”的 owner 预期。
6. 静态站点在 Docker 模式下是否允许直接用宿主机 nginx 服务 `releases/vN/artifacts/dist`（MVP 采用代理直接 root，容器仅用于进程类应用）——更省内存，v1 可改为 nginx 容器。
7. Next.js standalone 需项目 next.config 支持 `output: 'standalone'`；MVP 若检测不到则在 pack 阶段给出修改建议/自动临时注入，是否接受自动修改 next.config.js（默认：不修改仓库文件，pack 失败并给出明确指引，除非配置 `"next": {"autoStandalone": true}`）。

---

## 16. v1 实现状态与增量接口清单（追加说明，不改写上文原契约）

> 本节由 `dp-qa-docs` 包在 v1 完成后追加，仅记录 **v1 实际落地状态**、与上文 MVP 契约相比的**增量接口/字段/环境变量/错误码**，以及仍然存在的限制。上文 §0–§15 的命名、字段、错误码与约定保持不变；如增量与原文有冲突，以经 owner 确认的主线合并结果为准，并在 `V1-INTEGRATION.md` 记录消解方式。
> 各能力由并行工作包实现，合并顺序与共用文件冲突见 [`V1-INTEGRATION.md`](./V1-INTEGRATION.md)。

### 16.1 §14 v1 清单实现状态

| v1 能力（§14） | 状态 | 实现位置（`internal/nebulaedeploy/` 除注明外） | 验证 |
| --- | --- | --- | --- |
| 真实 Docker 端到端全栈镜像拉取与缓存 | ✅ 已实现（本机有 docker 时可真实运行；无镜像时结构化错误/本地镜像兜底） | `runtime_docker.go`、`runtime_images.go`、`api_images.go`；镜像表/缓存/拉取/离线 `docker load` | `verify-deploy-docker.mjs`（fake 默认；`NEBULA_DEPLOY_DOCKER_REAL=1` 真实） |
| 真实 certbot/nginx 线上签发与续期 | ✅ 已实现（真实 nginx 以临时 prefix 实测；真实 Let's Encrypt 需公网 80 与域名，本机以 fake certbot + 命令拼接单测覆盖） | `proxy_nginx.go`、`certs.go`、`dns.go`、`api_proxy.go`、`domain.go` | `verify-deploy-proxy.mjs`（fake + `NEBULA_DEPLOY_PROXY_REAL=1`） |
| 外部数据库完整管理 | ✅ 已实现（注册加密、连接测试、只读查询脱敏、外部库注入、manifest、手动备份/恢复 fake/真实驱动） | `db_api.go`、`db_ext.go`、`db_stats.go`、`db_sqlite.go`、`db_manifest.go` | `verify-deploy-db.mjs`（fake + `NEBULA_DEPLOY_DB_REAL=1`） |
| 分段/断点上传与大包 | ✅ 已实现（init/chunk/resume/complete/abort/去重/产物仓库/按 uploadId 发布/CLI 分段） | `upload.go`、`diskspace_*.go`、`cli/upload.go` | `verify-deploy-upload.mjs` |
| 迁移 `.sql` 事务包装与 dry-run | ✅ 已实现（每迁移事务、失败回滚+行号、dry-run/plan、历史/manifest、崩溃收敛、完整 recover） | `migrate.go`、`migrate_db.go`、`api_migrate.go`、`deploy_plan.go`、`recovery.go`、`snapshot.go` | `verify-deploy-migrate.mjs` |
| 应用配额与磁盘监控 | ✅ 已实现（用量分项/历史采样/发布前拦截/告警事件） | `ops_usage.go`、`ops_settings.go`、`ops_disk_*.go` | `verify-deploy-ops.mjs` |
| 每日备份 + 保留策略 UI/API | ✅ 后端已实现（调度、保留、下载、告警；前端页签由 frontend 包提供） | `db_policy.go`、`db_api.go`、`ops_maintenance.go` | `verify-deploy-db.mjs`、`verify-deploy-ops.mjs` |
| 批量应用/项目 | ✅ 已实现（项目模型、按项目筛选、批量发布/状态/回滚） | `ops_projects.go` | `verify-deploy-ops.mjs` |
| SSE 实时部署日志与待确认推送 | ✅ 已实现（持久化事件 + Last-Event-ID 续传 + 心跳；console/agent SSE + 长轮询 + 确认/域名/库事件） | `events.go`、`realtime_routes.go`、`engine.go`（step/log 事件） | `verify-deploy-realtime.mjs` |
| Webhook 事件 | ✅ 已实现（订阅/secret 加密、HMAC 签名、指数退避重试、投递日志、SSRF 防护、事件钩子） | `ops_webhooks.go` | `verify-deploy-ops.mjs` |
| 版本列表与多版本并存预热 | ✅ 已实现（版本列表增强、preheat 隔离端口/数据目录/路径、停止/TTL GC、指定版本回滚、并发互斥 409） | `versions.go`、`realtime_routes.go`、`engine.go` | `verify-deploy-realtime.mjs` |
| Token 轮换/作用域细化 | ✅ 已实现（`actions` 子集、Console 轮换/宽限期、Agent 自查轮换、清理） | `token_v2.go`、`auth.go`、`api_console.go` | `verify-deploy-realtime.mjs` |
| CLI/MCP/Skill/安装脚本 v1 | ✅ 已实现（子命令补全、分段上传客户端、本地/服务端 MCP 工具、Skill 更新、安装脚本） | `cli/*`、`packaging/deploy/**`、`scripts/install-deploy-ai.sh`、`scripts/install-linux.sh` | `verify-deploy-cli*.mjs` |
| 前端面板 v1 | ✅ 已实现（8 页签 v1 增强：版本/预热/实时日志/运维/Webhook/外部库/轮换/安装引导） | `components/panels/deploy/*`、`lib/panels/deploy/*`、`docs/screenshots/deploy/v1/` | `verify-deploy-ui-v1.mjs` |
| 总验收 | ✅ | `scripts/verify-deploy-v1.mjs`（fake 合同验收；关键路由缺失 FAIL，仅环境工具链项允许 SKIP） | 本文 §16.6 |

### 16.2 增量 Agent API（前缀 `/api/plugins/nebula-deploy/api/agent`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/apps/{appId}/versions` | 版本列表（`items:[{version,bundleId,stack,createdAt,status,current,previous,rollbackable,summary,preview?}]`，见 §20.2 文档） |
| POST | `/apps/{appId}/preheat` | `{version, ttlSec?}` 预热（隔离端口/路径/数据目录，不切流量）；返回 `previewId:"prv_..."`、`port`、`previewUrl`、`directUrl`、`health` |
| GET | `/apps/{appId}/previews?status=` | 预热实例列表 |
| POST | `/apps/{appId}/previews/{previewId}/stop` | 停止预热并释放端口 |
| GET | `/deployments/{deployId}` | 部署详情：`{deployment, steps, stages, stepSummary, logs, events}` |
| GET | `/deployments/{deployId}/events` | 部署 SSE 事件流（`text/event-stream`，支持 `Last-Event-ID`，终态回放后发送 `done` 关闭） |
| POST | `/apps/{appId}/deploy?dryRun=1`（或 `?plan=1`、`?wait=1`） | 迁移 dry-run（不创建版本/快照/历史，返回 `status:"dry_run"`、`plan`、`migrations`）；`wait=1` 在应用忙碌时排队 |
| GET | `/apps/{appId}/migrations[?includePlan=1]` | 迁移历史（`nd_migrations` + manifest） |
| POST | `/apps/{appId}/migrations/plan` | `{version?, dryRun?}` 迁移计划（影响分析） |
| POST | `/apps/{appId}/migrations/dry-run` | `{version?}` 事务内执行后回滚（`status:"dry_run_ok|dry_run_failed"`、`rolledBack:true`） |
| GET | `/apps/{appId}/snapshots` | 快照列表 |
| POST | `/uploads/init` | 分段上传初始化 `{appId?, fileName?, size, sha256, chunkSize?, bundleId?, forceUpload?}` → `{uploadId, chunkSize, totalChunks}`；已存在同哈希产物返回 `{alreadyExists:true, dedupe:true, artifactId}`；未完成同内容会话返回 `{resumed:true, uploadId, receivedChunks}` |
| PUT/POST | `/uploads/{uploadId}/chunks/{index}` | 上传分块（原始二进制，可选 `X-Chunk-Sha256`；幂等返回 `deduplicated:true`） |
| GET | `/uploads/{uploadId}` | 会话状态 `{status, receivedChunks, missing, received}` |
| POST | `/uploads/{uploadId}/complete` | 合并 + 整体 sha256 + 解包校验 → 写入产物仓库，返回 `{artifactId, bundleId, verified, deduplicated}`（幂等 `idempotent:true`） |
| POST | `/uploads/{uploadId}/abort` | 中止会话（`status:"aborted"`；后续分块 409 `ND_E_UPLOAD_ABORTED`） |
| GET | `/artifacts/{sha256}` | 产物是否存在 `{exists, artifactId, bundleId, sizeBytes, ...}` |
| POST | `/apps/{appId}/deploy`（`Content-Type: application/json`） | 以 `{uploadId}` 或 `{artifactId|sha256}` 发布已上传产物（替代 multipart） |
| GET | `/apps/{appId}/usage`、`/apps/{appId}/quota`、`/usage` | 用量/配额只读（受令牌作用域约束） |
| POST | `/me/token/rotate`（别名 `/me/rotate`、`/token/rotate`） | Agent 自查轮换 `{expiresInDays?, graceSeconds?}`；不得提权（403）；默认立即吊销旧令牌，返回新明文一次 |
| POST | `/databases/{dbId}/delete` | 删除数据库（confirm + second，绑定中 409 `ND_E_DB_IN_USE`） |
| GET | `/images` / POST `/images/warm` / POST `/images/load` | 运行镜像列表（reader）/ 预热 / 离线导入（admin） |

> 既有接口增量字段：`GET /apps/{appId}/status` 顶层新增 `usage`、`app.quota` 保留、`health.history` 项新增 `stepSummary` 相关；`DeployResult` 新增 `dryRun`、`targetVersion`、`plan`、`warnings`、`cleanup:{previewsStopped, prunedVersions, retentionKeep}`、`migrations[].{line,statements,durationMs,engine,dryRun,sha256,reason}`；`GET /apps/{appId}/deployments` 项新增 `stepSummary`；`POST /apps/resolve` 支持 `projectId`（不存在 404 `ND_E_NOT_FOUND`）；`GET /apps` 支持 `?projectId=`；`POST /apps/{appId}/rollback` 支持任意已有 `toVersion` 并返回 `cleanup`（进行中并发返回 409 `ND_E_DEPLOY_BUSY`）；`POST /apps/{appId}/recover` 的确认结果含 `version/dataRestored/preRecoverSnapshotId`。
> MCP 工具名保持契约 §8.1 的 18 个（不新增），但内部映射覆盖 `rollback toVersion`、`recover` 指定快照、`app_status` 含 `usage` 等新字段。

### 16.3 增量 Console API（前缀 `/api/plugins/nebula-deploy/api/console`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/deployments/{deployId}`、`/deployments/{deployId}/events`（SSE）、`/deployments/{deployId}/log` | 部署步骤/日志查询与 SSE 事件流 |
| GET | `/events`（SSE）、`/events/poll` | 全局事件流（按 `types=deploy,confirmation,domain,db` 与用户过滤；`Last-Event-ID`/`since` 游标；`timeoutSec`）与长轮询 |
| GET | `/apps/{appId}/events` | 应用级部署事件 SSE |
| GET | `/apps/{appId}/versions` | 增强版版本列表（原路径，返回结构扩展为 §16.2 版本视图） |
| POST | `/apps/{appId}/preheat`、`/apps/{appId}/previews/{previewId}/stop`、`GET /apps/{appId}/previews` | 预热管理 |
| GET | `/apps/{appId}/migrations`、`POST /apps/{appId}/migrations/plan|dry-run`、`GET /apps/{appId}/snapshots`、`POST /snapshots/cleanup`、`GET /recovery` | 迁移/快照/崩溃收敛 |
| POST | `/tokens/{id}/rotate`、`POST /tokens/cleanup`、`GET /tokens?includeRevoked=1` | 令牌轮换/清理/列表字段（`actions/revoked/expired/active`）；`POST /tokens` 接受 `actions` |
| GET | `/usage`、`/usage/history`、`/usage/apps/{appId}`、`/apps/{appId}/usage`、`GET/PUT|PATCH /apps/{appId}/quota` | 用量/配额 |
| GET/PATCH | `/ops-settings` | 运维阈值/默认配额/webhook/调度设置 |
| GET/POST | `/projects`、`GET/PATCH/DELETE /projects/{projectId}`、`GET /projects/{projectId}/apps`、`POST /projects/{projectId}/deploy|status|rollback`、`GET /projects/{projectId}/status`、`GET /apps?projectId=` | 项目与批量 |
| GET/POST | `/webhooks`、`GET/PATCH/DELETE /webhooks/{id}`、`POST /webhooks/{id}/test`、`GET /webhooks/{id}/deliveries`、`GET /webhooks/deliveries` | Webhook 管理/测试/投递日志 |
| GET | `/maintenance`、`POST /maintenance/run`、`GET /maintenance/runs` | 维护任务注册表、立即运行、历史（`POST /maintenance/run` 与 db-real 同名路由已消解为统一调度器实现） |
| GET | `/images`、`POST /images/warm`、`POST /images/load` | 运行镜像缓存管理 |
| GET | `/databases/{id}/overview`、`POST /databases/test`、`POST /databases/{id}/test`、`PATCH /databases/{id}`、`POST /databases/{id}/start|stop|restart`、`GET /databases/{id}/dumps/{backupId}/download`、`GET /backups`、`GET/PATCH /backup-policy`、`GET /alerts`、`POST /alerts/{id}/ack`、`POST /alerts/ack-all` | 数据库 v1（外部库/备份策略/告警/下载） |
| POST | `/domains/renew`、`/domains/recheck`（别名 `/domain/recheck`）、`GET /proxy/routes`、`GET /proxy/preview` | 证书续期/重检、代理路由/配置预览 |
| GET | `/artifacts`、`/uploads`、`POST /uploads/cleanup` | 产物仓库与会话管理 |
| — | `POST /domains/fake-dns`、`GET /console/events`（见 `V1-INTEGRATION.md` §3.5） | fake 测试钩子；`/console/events` 同时被 ops 事件日志与 realtime SSE 使用，合并时以 SSE 为主路径、日志迁至 `/console/events/history`（或 proxy 端点改名） |

> 既有接口增量：`GET /console/overview` 增加 `pendingConfirmations`、`snapshots`、`usage` 等摘要字段；`POST /console/apps` 支持 `projectId/projectName`；`POST /console/databases/external` 支持 `test:true` 并返回 `endpoint`（脱敏 `host:port/db`）与 `test`；`PATCH /console/settings` 新增 `versionRetentionCount`、`images`、`backupSchedule`、`externalDailyBackups`、`postgresImage`、`mysqlImage`、`dnsCheckMode`、`serverIp:"auto"`/`autoDetectServerIp:true`；`POST /console/confirmations/{id}/approve` 行为不变（`secondConfirm:true` 强制用于 `recover/delete_app/db_delete/db_restore`）。

### 16.4 新增数据表（除 §9.3 原表外，全部 `CREATE TABLE IF NOT EXISTS`，schemaVersion 仍为 1）

- `nd_events(id,type,app_id,payload_json,created_at)`、`nd_webhooks(...)`、`nd_webhook_deliveries(...)`、`nd_projects(id,user,name,description,created_at,updated_at,deleted_at)`、`nd_usage_samples(...)`、`nd_maintenance_runs(...)`（ops）
- `nd_previews(id,app_id,version,port,instance_json,data_dir,log_path,status,health_json,created_at,expires_at,stopped_at)`（realtime）
- `nd_realtime_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, deploy_id, app_id, user, type, kind, stage, message, data_json, ts)`（realtime）
- `nd_uploads(...)`、`nd_upload_chunks(...)`、`nd_artifacts(sha256,bundle_id,app_name,stack,size_bytes,artifact_count,migration_count,created_at,last_used_at,dedupe_hits)`（upload）
- `nd_migrations` 增量列 `line_no/duration_ms/statements/detail_json`；`nd_domains` 增量列 `www/cert_serial/cert_issuer`；`nd_backups` 增量列 `label`；`nd_databases` 增量列 `quota_mb` 已有，备份策略存设置；`nd_tokens.scopes_json` 扩展 `{applications, actions}`。

### 16.5 新增错误码（原 §12 之外的 v1 增量）

| code | HTTP | 含义 |
| --- | --- | --- |
| `ND_E_DEPLOY_BUSY` | 409 | 同一应用正在发布/回滚/恢复（原表已列，v1 实装于并发互斥） |
| `ND_E_IMAGE_PULL` | 503 | 运行镜像缺失且拉取失败/被禁；`details:{image,stack,pullEnabled,reason,hint}` |
| `ND_E_INTERRUPTED` | 部署记录内 | 服务重启/中断后崩溃收敛把未完成部署标记 failed |
| `ND_E_UPLOAD_NOT_FOUND` | 404 | 上传会话不存在/已清理 |
| `ND_E_UPLOAD_EXPIRED` | 410 | 上传会话过期（重新 init） |
| `ND_E_UPLOAD_ABORTED` | 409 | 上传会话已中止 |
| `ND_E_UPLOAD_INCOMPLETE` | 409 | complete 时分块缺失（`details.missing`） |
| `ND_E_UPLOAD_CHUNK_HASH` / `ND_E_UPLOAD_CORRUPT` | 422 | 分块哈希不符 / 合并校验失败 |
| `ND_E_UPLOAD_CHUNK_SIZE` | 400 | 分块大小与预期不符 |
| `ND_E_UPLOAD_STATUS` | 409 | 会话状态不允许该操作 |
| `ND_E_ARTIFACT_NOT_FOUND` | 404 | 产物仓库不存在该 sha256 |
| `ND_E_NGINX_TEST` / `ND_E_NGINX_RELOAD` | 500/503 | nginx 配置校验/重载失败（已回滚旧配置，`details.rolledBack:true`） |
| `ND_E_PROJECT_NAME_TAKEN` | 409 | 项目名称重复 |
| `ND_E_UPLOAD_*` 之外：`ND_E_MIGRATION_FAILED` 的 `details.failedMigration` 扩展 `line/code/reason/rolledBack/transactionalDdl/dryRun`；`ND_E_QUOTA` 实装为 422，`details.resource=memory|cpu|pids|disk|systemDisk`（另 upload 的产物仓库配额为 413） |

### 16.6 v1 总验收脚本

`scripts/verify-deploy-v1.mjs`（fake 模式，端口 3240，端口池默认 25200–25399，临时根 `/tmp/nebula-deploy-v1-*`）：

- 覆盖 24 个用例：服务/令牌基础；Node（CLI pack+deploy v1/v2/v3 真实进程）、Go（交叉编译 v1/v2）、Static（v1/v2 不可变）真实技术栈发布；版本列表；默认/指定版本回滚；预热；SSE 事件回放+Last-Event-ID 续传；SSE 实时事件流；迁移 dry-run/plan；迁移失败事务回滚+快照；recover 二次确认（拒绝→再发起→缺 secondConfirm 400→执行→重复确认 409）；外部库注册/脱敏/注入；分段上传（init/幂等/断点/complete/去重/发布/哈希不符 422/abort 409）；配额超限拦截与调大后发布；项目与批量发布；Webhook（HMAC 签名/测试发送/重试/deploy.succeeded）；待确认事件轮询；令牌应用作用域/权限档；令牌 actions 作用域；令牌轮换（含宽限期/Agent 自查/防提权）；维护任务立即运行与历史；域名 bind/check/unbind 状态机；审计与脱敏。
- 判定（审查修复后）：关键 v1 路由返回 404/405/501 视为 FAIL，不再当作 SKIP；所有 v1 路径集中在脚本顶部 `API` 常量表。仅环境依赖项（真实 JDK/Maven/Next/dotnet/Docker 构建，位于 `verify-deploy-cli-v1.mjs`）可 SKIP 并在汇总列出。
- fake 合同测试（默认 CI）与真实环境 smoke（Docker/systemd/nginx/certbot/PG/MySQL/公网 DNS，需单独环境执行并单独报告）分开计分；`verify-deploy-ui-v1.mjs` 默认访问真实后端，仅失败降级 mock `501 ND_E_NOT_IMPLEMENTED` 与 SSE 断线/轮询兜底使用 mock。详见 `V1-INTEGRATION.md` §4.1。
- 合并全部 v1 分支后预期 PASS 24 / SKIP 0 / FAIL 0（主线合并后请以实际结果为准）。

### 16.7 v1 仍存在的限制 / 说明

- 真实 Let's Encrypt 签发需公网 80 端口与已解析域名；本机以 fake certbot + 真实 nginx 临时 prefix 验证配置生成、转发与失败回滚。
- 真实 Docker 端到端依赖本机 docker 与可达镜像；离线环境需 `docker load` 预置镜像；fake 模式（默认验证路径）不依赖 docker/root。
- 部分 v1 包的验证脚本需要在合并后补齐 `scripts/verify-all.mjs` 的 `KNOWN`/`ORDER` 条目（见 `V1-INTEGRATION.md` §3.12）。
- 并行包之间存在共用文件冲突（最显著：`proxy.go`/`domain.go`/`app.go maintenanceLoop`/`engine.go`/`dbmgr.go`/`/console/events`/`/console/maintenance/run`），主线需按 `V1-INTEGRATION.md` §3 逐项消解；本脚本的路径常量表与宽松探测可在合并过程中持续回归。
