# 10 实施路线图、工作量评估、测试与验收

> 视角 10 / 10。只写设计，不改代码。对应内置 native 插件 `orca-bots`（第 10 个内置插件，面板 `Order: 72`，落 Hub「扩展」分区）。本文把 01–08 的设计落成**可执行的实施计划**：里程碑与依赖、人日与 worker 分配、每阶段门禁、Go 单测 / API e2e / Playwright UI / `verify-orcabots*.mjs` 规格、`verify-all` 与 CI 接入、打包与部署影响、风险与总验收。产品语义以 01 为准，UI 以 02 为准，前端以 03 为准，后端/宿主契约以 04 为准，表结构以 05 为准，运行时以 06 为准，编排以 07 为准，安全以 08 为准。**§2.3 列出兄弟文档间尚未收口的口径，须在 M0 开工前拍板**（否则会出现「清单声明了后端白名单没有的权限 → 插件被静默跳过」这类编译期可避免的阻塞）。

## 1. 目标与范围

- **范围**：`orca-bots` v1（本机执行、本地目录工作区、Bot/Chat/Workspace/Project、并行 worker、Needs-you、错误可见、内置插件集成）的分阶段路线图、工期估算、worker 分工、测试金字塔、五个 `scripts/verify-orcabots*.mjs` 规格、`verify-all`/CI 集成与打包/部署影响。
- **不在范围**：功能实现细节（见各视角文档）；v1.1/v2 项（Orca 只读镜像、远程 SSH 执行、本地 PTY、git worktree 自动合并、多租户、外部 iframe/sidecar 版）。
- **验收原则**：① 每阶段有可运行的退出标准（命令 + 断言），未过门禁不进下一阶段；② 所有新增 e2e 在 CI（无 `claude`/`codex`、无外网、无 sshd 依赖）**确定性通过**——用假 agent / 假 shell worker；③ 既有 48 个验证模块**相对基线新增 FAIL 为 0**；④ 不新增 Go module 与 npm 依赖；⑤ 内置插件可一键禁用回滚（禁用即 API 409、面板/卡片/SSE 消失、数据保留）。

## 2. 现状分析（基线事实 → 对实施的含义）

### 2.1 工程与验证基线（本机实测）

| 事实 | 位置 | 对实施的含义 |
| --- | --- | --- |
| `verify-all.mjs --list` 当前发现 **48** 个模块；最近报告（`/tmp/nebula-verify-all-report.json`，45 模块，总耗时 1377s ≈ 23 min）中 `install`、`install-versions`、`install-versions-ui`、`plugins-ui` 4 项为**预存 FAIL** | `scripts/verify-all.mjs`；报告 JSON | 验收以「干净 HEAD 基线逐项对比，新增 FAIL=0」为准；M0 由 W-F 在干净 HEAD 跑一次完整基线并归档到 `/tmp/baseline-before-orcabots.json` |
| 自动发现：按 `^verify-.*[.]mjs$` 扫描 `scripts/`，`-ui` 结尾自动归 `ui` 类；`KNOWN`（L76–93）配 `mode/port/timeoutSec`；`ORDER`（L100–118）只管顺序；`--quick` 跳过 `ui`/`desktop`；`childEnv()` 注入 `NEBULA_AUTH_DISABLED=1`、`NEBULA_WEB_DIR=dist/web` | `scripts/verify-all.mjs` L76–162、L349 | 新脚本放入 `scripts/verify-orcabots*.mjs` 即自动纳入；只需在 `KNOWN` 加超时、在 `ORDER` 把 5 个 key 插到 `ux` 之后；鉴权用例须在脚本内**自起第二个服务实例**并删掉 `NEBULA_AUTH_DISABLED`、设 `NEBULA_AUTH_PASSWORD`（仿 `verify-auth.mjs`） |
| 内置插件模式：包内 `init()` 调 `builtin.Register(Definition)` + `builtin.RegisterNative(id, func(Deps) http.Handler)`，`internal/api/<name>_builtin.go` 一行空白 import；`Manager.load()`→`builtinToManifest()` 走 `ValidateManifest(&m, true)`；**权限严格白名单**（`manifest.go` `PermissionLabels` 9 项：hosts:read/snippets:read/terminal:write/clipboard:write/notifications/api:proxy/storage:read/settings:read/network） | `internal/plugins/builtin/builtin.go` L89/107/159/175；`internal/plugins/manager.go` L210/339；`internal/plugins/manifest.go` L150/270–275 | 新包 `internal/orcabots` 照抄 `internal/cronmgr`；清单里出现白名单外权限（如 08 的 `ssh:exec`/`bots:admin`）会让 `builtinToManifest` 报错 → 插件被跳过且 `verify-hub-meta`/`panelmeta_test` 失败；`PermissionLabels` 必须先改或同步改 |
| 宿主依赖与生命周期缺口：`Deps` 仅 `HostCreds/Audit/DataDir/Version`；`Manager.StartAllAsync`(L358)/`StopAll`(L379)/`Enable`(L510)/`Disable`(L535)/`Restart`(L554)/`Health`(L630) **只处理 sidecar**；关停顺序 `main.go` L186 `httpSrv.Shutdown(5s)` → `srv.Shutdown()`（`stub_misc.go` L14）；桌面端同样 `api.New`（`cmd/nebula-desktop/main.go` L170、L225–226） | `internal/plugins/builtin/builtin.go`；`internal/plugins/manager.go`；`internal/api/server.go` L85/156/177；`internal/api/stub_misc.go` | 04 的 `DBHandle`/`BaseURL`/`Lifecycle`/`RegisterPublicAPI` 与 `authWrap` 公开前缀是 v1 硬前提；`BeginShutdown` 需同时改 `cmd/nebula/main.go` 与 `cmd/nebula-desktop/main.go`，否则 SSE 让每次关停等满 5s |
| 单连接 SQLite：`store.Open` 设 `db.SetMaxOpenConns(1)`、`foreign_keys=ON`；`ob_*` 若放主库自动进 `VACUUM INTO` 备份；`RestoreBackup` 换 `*sql.DB` 指针，`afterRestore` 现只调 `resetCachesAfterRestore()`（`obs.go` L202/212） | `internal/store/store.go` L27–188；`internal/store/backup.go` L366；`internal/api/obs.go` | 插件任何长事务/未关 rows 会卡全站；恢复备份后必须 `pluginDB.set` + `Generation()` + `LifecycleRefresh`，否则 SSE/引擎持旧库 |
| **数据目录洁净断言**：`verify-core.mjs` L480–485、L818–822 允许顶层仅 `nebula.db*`、`logs/`、`backups/`，且**不允许任何顶层 JSON**；`New()` 对 `plugins/` 目录懒创建（`manager.go` L107–121 注释） | `scripts/verify-core.mjs` | `orca-bots` 绝不能在建库时写顶层 JSON 或急切创建 `<DataDir>/orca-bots/`；05 的物化文件（`bots/<id>/SOUL.md` 等）必须**按需**创建；`ob_secrets`/`ob_*` 全进 `nebula.db` |
| UI 接入：`contributions.panels` → `ConsoleShell` 动态视图 `plugin-panel:<pluginId>:<panelId>`（`nav-plugin-<panelId>` 进「更多」下拉）；`nativePanels.tsx` 映射 `entry → 组件`；三处图标表 `ConsoleShell.PLUGIN_ICONS`、`HubView.ICON_MAP`、`CommandPalette.PALETTE_PLUGIN_ICONS` | `ConsoleShell.tsx` L124–137/141/1418–1437/1619–1639；`HubView.tsx` L203/215/246；`CommandPalette.tsx` L148/405–415 | 后端注册后自动出现 Hub 卡片 `hub-card-plugin-panel:orca-bots:orca-bots` 与命令面板导航项；仅需补 `Bot` 图标（lucide 1.94 已含 `Bot`）与 `PLUGIN_PANEL_DEFAULTS["orca-bots"]` |
| 旧断言敏感点：`verify-hub-ui.mjs` L395 `cards >= 18`、L433–436 搜 `docker` 可见卡片**恰好 1**、L442 搜 `fail2ban`、L445 搜 `zzz-no-such-feature` 空态、L479 返回文案含「6 内置 + 9 插件项」（仅日志文本）；`verify-plugins-ui.mjs` L570–571 非内置卡片 `=== 2`、内置 `>= 9`；`verify-hub-meta.mjs` L247–257 `BUILTIN_PANELS` 逐项比对、L270 `panels.length >= 9`、所有面板须有非空 description 与合法 category；`panelmeta_test.go` 按 `want` 表逐项查 + 按 `order` 升序 | 上述脚本与测试 | 加第 10 个内置**不破**任何计数断言；但 Bots 卡片的标题/描述/keywords **不得包含 `docker`、`fail2ban`、`zzz`**；需在 `panelmeta_test.go` 与 `verify-hub-meta.mjs` 各补一行（W-F 在 M1 完成） |
| 体积基线：新构建 stripped Linux 服务端 **23.65 MB**（`CGO_ENABLED=0 go build -trimpath -ldflags "-s -w"`，本机 1.2s）；未 strip `/tmp/nebula-all` 32.21 MB；`dist/web` 4.2 MB，主 chunk `index-*.js` 1.29 MB，内置面板懒加载 chunk 67–105 KB（`CronManagerPanel` 67KB、`MonitorCenterPanel` 105KB）；`vite.config.ts` `chunkSizeWarningLimit: 1200` | 本机实测；`dist/web/assets` | 面板必须走 `React.lazy` 独立 chunk，避免主 chunk 越过 1200KB 告警线；Go 增量估算见 §3.7 |
| FTS5 可用性：`modernc.org/sqlite v1.64.0` 的预生成源码带 `SQLITE_ENABLE_FTS5` 且含 `trigram` tokenizer 实现（模块缓存 `lib/sqlite_linux_amd64.go`、`lib/sqlite.go` L7281/23482/33353） | Go module cache | 05 的 `ob_messages_fts(... tokenize='trigram')` 方案可行，但 M1 第一条单测就要 `CREATE VIRTUAL TABLE ... USING fts5(... tokenize='trigram')` 实跑确认（低版本/交叉平台依赖同一生成源码，风险低） |
| 本机有 `claude`（`~/.local/bin/claude`）与 `codex`（nvm bin），但 CI runner、Docker 镜像均无；`deploy/systemd/nebula.service` L53–56：`NoNewPrivileges=true`、`ProtectSystem=strict`、`ProtectHome=read-only`、`ReadWritePaths=/var/lib/nebula` | 本机；`Dockerfile`；systemd unit | 测试不依赖真实 CLI（06 的 `shell` adapter + 假 agent 夹具）；部署文档须写明：本地工作区在 `/home` 下时需要放宽 `ProtectHome`/增 `ReadWritePaths`，或把工作区放 `/var/lib/nebula/workspaces` |

### 2.2 同类内置插件的交付体量（人日标尺）

| 参照提交 | Go 生产代码 | Go 单测 | verify 脚本 | 前端 | 文档/截图 | 合计插入行 | 一个 AI worker 交付轮次 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `ab05674` monitor-center（B8） | 4222 行 / 10 文件 | 1060 行 | 1505 行 / 2 个 | 4240 行 / 11 文件 | 196 行 + 9 PNG | 11223 | ≈ 1 个工作日 |
| `d0a801e` cron-manager（B5） | 3928 行 / 9 文件 | 1064 行 | 1377 行 / 2 个 | 2694 行 / 7 文件 | 197 行 + 10 PNG | 9260 | ≈ 1 个工作日 |

=> 一个中型内置插件约 **9–11k 行**（含测试/脚本/文档），一个 worker 日可交付约 4–5k 行。`orca-bots` 覆盖 01–08 八份设计（API 面、引擎、运行时、安全、前端树、数据层均更大），估算 **15–20k 行**：Go 生产 7–9k、Go 单测 4–5k、前端 3.5–4.5k、验证脚本+夹具 3–4k、文档 0.8–1k、截图 14–16 张（约 +5–8 MB，现有 `docs/screenshots` 128 MB）。按标尺折算 **约 24–28 人日（含 20% 回归/修复缓冲）**；6 名 worker 并行后关键路径约 **7.5–9 个工作日**（6 人日并行度不再可压缩的部分见 §3.1）。

### 2.3 兄弟文档待收口口径（M0 必须拍板，否则阻塞）

| # | 冲突点 | 各文档说法 | 建议定稿（M0 写进 `docs/designs/orca-bots/00-decisions.md` 或本文 §7） |
| --- | --- | --- | --- |
| D1 | 面板/插件元数据 | 01/03/04/07：Name「Bots」、Color `#22d3ee`、Description 三套文案；02：Name「Orca Bots」、Color `#f472b6` | 统一：`ID:"orca-bots", Name:"Bots", Icon:"Bot", Color:"#22d3ee", Category:"ai", Title:"Bots", Description:"Bots / 聊天 / 工作区 / 项目 一体化面板", Order:72, Category:"extension"`；`panelmeta_test.go` 与 `verify-hub-meta.mjs` 用同一串 |
| D2 | 权限声明 | 04：仅现有白名单 `api:proxy/notifications/terminal:write/hosts:read`；01/03：`api:proxy/notifications`；08：`hosts:read/api:proxy/notifications/ssh:exec/bots:admin` 并新增 `bots:*` 到 `PermissionLabels` | v1 先把 08 的 `ssh:exec`、`bots:read/write/run/approve/secrets`、`bots:admin` 加进 `manifest.go` `PermissionLabels`（并同步 `components/plugins/types.ts`，删掉前端多余 `host:read`/`audit:write` 或补齐）；插件声明 `["hosts:read","api:proxy","notifications","ssh:exec","bots:admin"]`（`bots:admin` 校验器展开）。**必须与 `internal/orcabots/builtin.go` 同提交** |
| D3 | 宿主扩展 API 命名 | 04：`RegisterLifecycle/Lifecycle{Start,Stop,Refresh,Health}/LifecycleStart/Stop/StopAll/Refresh/Health`、`RegisterPublicAPI(pluginID,prefix,guard)/PublicAPIAllowed(r)`、`Deps.DB(BaseURL)`；07：`ShutdownHooks/RunShutdownHooks/IsPublicAPI`、`Deps.Events`；08：`PublicAPIGuard/Principal/RequirePerm`；06：`Events` | 以 04 为唯一契约；07 的关停钩子并入 `Lifecycle.Stop`/`LifecycleStopAll`；08 的 `guard` 走 `RegisterPublicAPI` 第三参（只放行 `/api/plugins/orca-bots/api/worker/` 且带 `X-OrcaBots-Worker-Token` 头）；`Principal`/`RequirePerm`/`Events` 推到 v1.1（v1 单 admin、`X-Nebula-User-Id: local`） |
| D4 | `FullBleed` 面板能力 | 02 要求 `Panel.FullBleed` + `ConsoleShell` `sidebarRail`/抽屉分支（强烈建议）；03/04 未列 | v1 采纳，作为**独立可回退提交**（`builtin.Panel`/`manifest.PanelSpec`/`ValidateManifest` 仅内置 native 允许 `true`；`ConsoleShell.tsx` L1070/1224/1244/1656）；M3 必须重跑 `verify-collapse-ui` 与 `ui-verify` 的移动端抽屉阶段 |
| D5 | 顶栏铃铛 | 02 §4#10：v1 不动、v1.1 做 `topbar-needs`；01 §7#7 与 03 §4#5：v1 就要 `topbar-bell` + `topbar-bell-badge` | v1 做：`TopBar.tsx` L279–281 的 `div` 改 `<button data-testid="topbar-bell">`，仅当 `pluginPanels` 含 `orca-bots` 时传 `notifications`（订阅 `lib/panels/orcabots/store.ts` 的 `counts.needsYou`），无 props 时样式与不可点行为不变 |
| D6 | 凭据与物化文件位置 | 06 最初：`<DataDir>/orca-bots-creds.json`；05：`ob_secrets` 唯一源真值、`orca-bots/bots/<id>/` 仅可重建物；04：`ob_*` 在主库 | 采纳 05：秘密只进 `ob_secrets`（`enc:v1:`）；`orca-bots/` 下仅 SOUL/MEMORY 物化与 dispatch 临时凭据（0600，结束即删），**懒创建**以保 `verify-core` 洁净断言；不新增顶层 JSON |
| D7 | 测试脚本命名 | 04：`verify-orcabots.mjs`；05：`verify-orcabots-data.mjs`；06：`verify-orcabots-runtime.mjs`；08：`verify-orcabots-security.mjs`；02/03：`verify-orcabots-ui.mjs` | 采纳这 5 个名字与端口（§3.4/§3.5）；07 的编排用例并入 `verify-orcabots.mjs`（`--only=orchestration`）与 `verify-orcabots-data.mjs` |

## 3. 详细设计

### 3.1 里程碑总览与依赖（关键路径）

```
 M0 口径收口+基线                     (协调者 + W-A + W-F)            0.5 天
   │  D1–D7 定稿 · 干净 HEAD 基线报告 · 端口/目录预约
   ▼
 M1 宿主基座+插件注册+数据/API/SSE     (W-A 主, W-F 测)                2.0 天
   │  builtin.Deps.DB/BaseURL/Lifecycle/PublicAPI · builtinDB · afterRestore
   │  internal/orcabots{builtin,handler,schema,store,bus,api_sidebar,bots,projects,chats}
   │  ── 退出：verify-orcabots.mjs --only=reg,lifecycle,data 段 PASS；既有 48 模块不回归
   ├───────────────────────────────┐
   ▼                               ▼
 M2a 运行时 internal/agentrt       M2b 编排 internal/orcabots/engine*   (W-B 3 人日, W-C 5 人日; 并行)  2.5 天
   │  adapters claude/codex/shell    │  planner→scheduler→dispatch→report→result
   │  spawn/proc/creds/worktree/解析 │  needs/retry/outbox/notify/item 同步
   │  worker 公开前缀 /worker/*（W-A 配合） · 退出：verify-orcabots-runtime + 编排/数据脚本 PASS
   └───────────────┬───────────────┘
                   ▼
 M3 安全策略 + 前端面板 + 宿主联动     (W-D 2.5 人日, W-E 4 人日; 并行)  1.5–2 天
   │  08 policy/approvals/secrets/webhook/redact · 02/03 面板树/store/SSE/降级
   │  fullBleed · 三处 Bot 图标 · TopBar 铃铛 · CommandPalette Bots 组
   │  ── 退出：verify-orcabots-security + verify-orcabots-ui PASS；hub/collapse/web/plugins-ui 不回归
   ▼
 M4 全量集成回归+打包+文档             (W-F 主, 全员修)                 1.0–1.5 天
   │  verify-all 相对基线新增 FAIL=0 · 截图/报告 · GO-orcabots.md · 体积/交叉编译
   ▼
 v1 发布（M5：v1.1 项另立，不阻塞：Orca 只读镜像/远程 SSH/本地 PTY/worktree 合并/多租户）
```

关键路径：`M0 0.5 → M1 2 → M2 2.5 → M3 2 → M4 1.5 ≈ 8.5 工作日`（含缓冲；乐观 7.5）。并行度瓶颈是 W-A（M1 不能拆）与 W-E（M3 前端独占共享文件）。

### 3.2 每阶段交付物与退出标准（门禁）

| 阶段 | 工期 | 负责 | 交付物 | 退出标准（可运行） |
| --- | --- | --- | --- | --- |
| **M0** 收口 | 1 人日 / 0.5 天 | 协调者、W-A、W-F | D1–D7 定稿；基线报告 `/tmp/baseline-before-orcabots.json`；端口/临时目录/分支 `feat/orca-bots` 与子分支约定 | `node scripts/verify-all.mjs --list` 48 项；`go build ./...`、`npx tsc --noEmit` 通过；D1–D7 有明确结论 |
| **M1** 基座 | 6 人日 / 2 天 | W-A（5）、W-F（1，测试行+脚本骨架） | 宿主：`DBHandle/Deps.DB/BaseURL`、`Lifecycle` 四钩子、`RegisterPublicAPI/PublicAPIAllowed`、`builtinDB`（`atomic.Pointer[store.Store]`+`Generation`）、`afterRestore`、`BeginShutdown`；插件：`builtin.go` 清单+`handler.go` 路由+`schema.go`（001/002/003 迁移）+`store.go`+`bus.go`（ring 512/订阅 chan 64/`Last-Event-ID`）+`api_sidebar.go`（ETag/304/未读）+`api_bots/projects/chats/messages.go`+`api_events.go`；测试行 `panelmeta_test.go`、`verify-hub-meta.mjs` 补 `orca-bots` | `gofmt -l cmd internal` 空；`go vet ./...`；`go test ./internal/orcabots/... ./internal/plugins/... ./internal/api/...`；`node scripts/verify-orcabots.mjs` 的 `reg/lifecycle/data` 段通过；`verify-core`、`verify-plugins`、`verify-hub-meta`、`verify-hub-ui` PASS；`GET /api/plugins` 含 10 个内置且 `disable` 后 `/api/plugins/orca-bots/api/sidebar` → 409 |
| **M2** 运行时+编排 | 8 人日 / 2.5 天 | W-B（3）、W-C（5）、W-A 配合公开前缀/worker 令牌 | `internal/agentrt/**`（`claude.go/codex.go/shell.go/spawn.go/proc_unix.go/proc_windows.go/creds.go/worktree.go/parse.go`+`testdata/`）；`internal/orcabots/{engine,planner,scheduler,retry,needs,outbox,notify,item_sync,api_runs,api_tasks,api_needs,api_items,api_worker}.go`（路由经 `registerEngineRoutes(mux,h)` 挂入，避免改 `handler.go`） | `go test -race ./internal/agentrt/... ./internal/orcabots/...`；`node scripts/verify-orcabots-runtime.mjs` PASS；`node scripts/verify-orcabots.mjs`（含 `--only=orchestration`）与 `verify-orcabots-data.mjs` PASS；12 并发 dispatch ≤ `globalMax`；SIGKILL 重启后孤儿清理 + `lost(host_restart)` 重试 |
| **M3** 安全+前端 | 6.5 人日 / 1.5–2 天 | W-D（2.5）、W-E（4）；W-F 提供 UI 脚本 | 08：`security.go/policy.go/approvals.go/secrets.go/webhook.go/redact.go`+`api_secrets.go/api_security.go`；`manifest.go` 新权限与 `types.ts` `PERMISSION_LABELS`；02/03：`components/panels/orcabots/**`（11 文件）、`lib/panels/orcabots/**`（6 文件）、`nativePanels.tsx`、`PluginPanelHost.tsx`（透传 `onNavigate/onOpenHost/onOpenFiles`）、`ConsoleShell.tsx`（`PLUGIN_ICONS`、`fullBleed`、`TopBar` 传参、`openFiles` 事件）、`TopBar.tsx` 铃铛、`HubView.tsx`（`Bot` 图标+`PLUGIN_PANEL_DEFAULTS`）、`CommandPalette.tsx`（`Bot` 图标+Bots 组）、`globals.css` `.bots-*` | `npx tsc --noEmit`；`npm run build:web` 主 chunk < 1200KB；`node scripts/verify-orcabots-security.mjs`、`node scripts/verify-orcabots-ui.mjs` PASS（含 4 档响应式截图）；`verify-hub-ui`、`verify-plugins-ui`、`verify-collapse-ui`、`verify-web`、`verify-dialogs-ui`、`verify-ux-ui`、`verify-settings-ui` 与基线一致；`verify-auth-ui` 不受影响 |
| **M4** 集成/打包 | 3 人日 + 2 缓冲 / 1–1.5 天 | W-F 主，全员修 | 全量 `verify-all` 报告与 diff；`docs/GO-orcabots.md`、`docs/PLUGIN-SDK.md` §10、`docs/SECURITY.md` Bots 小节、`docs/screenshots/orcabots/`；体积/交叉编译记录 | `node scripts/verify-all.mjs --list` 含 5 个 `orcabots*`；全量报告相对基线**新增 FAIL=0**；`go test ./... -race -count=1 -timeout 15m`；`node scripts/verify-desktop.mjs` PASS；`GOOS=windows go build ./...`、`GOOS=darwin go build ./...`；`go.mod`/`package.json`/`package-lock.json` 零 diff；二进制体积写入 `GO-orcabots.md` |

### 3.3 worker 分配与人日（6 人，文件所有权互斥）

| Worker | 主责文件（独占写） | 阶段 | 人日 | 主要冲突面 / 约定 |
| --- | --- | --- | --- | --- |
| 协调者 | `docs/designs/orca-bots/00-decisions.md`（D1–D7）；合并/冲突裁决 | M0–M4 | 1.5 | 不写业务代码；每阶段末做一次门禁复核与提交（不交互式 rebase） |
| **W-A 后端基座** | `internal/orcabots/{builtin,handler,deps,schema,schema_001.sql..,store,bus,api_sidebar,api_bots,api_projects,api_chats,api_messages,api_events}.go`；`internal/api/{builtin_db,orcabots_builtin}.go`；改 `internal/api/{server,auth_middleware,obs,health,stub_misc}.go`、`cmd/nebula/main.go`、`cmd/nebula-desktop/main.go`、`internal/plugins/builtin/builtin.go`、`internal/plugins/manager.go`、`internal/plugins/manifest.go`（`PanelSpec.FullBleed` 与 `PermissionLabels` 与 W-D 同提交协调） | M1 主、M2 配合、M4 修 | 5 + 1 配合 | 宿主共享文件改面大但集中一人；`handler.go` 预留 `registerEngineRoutes`/`registerSecurityRoutes` 钩子给 W-C/W-D，避免并行改同一文件 |
| **W-B 运行时** | `internal/agentrt/**`（含 `testdata/`）；`internal/config/config.go` 可选 `BotsMaxAgents/BotsAgentRoot` | M2 | 3 | 只经 04/07 定义的 `WorkerRuntime` 接口；不 import `api/plugins/orcabots`；`proc_windows.go` 用 `taskkill /T /F` |
| **W-C 编排引擎** | `internal/orcabots/{engine,planner,scheduler,retry,needs,outbox,notify,item_sync,api_runs,api_tasks,api_needs,api_items,api_worker,worker_auth}.go`；`internal/orcabots/store_engine.go`（引擎域 SQL） | M2 | 5 | 不改 `store.go` 的 001 表定义（05 定稿）；**所有迁移先落库**、单 goroutine 串行状态迁移、CAS `WHERE status=?`；通知复用自写 `notify.go`（不 import `internal/monitor`） |
| **W-D 安全** | `internal/orcabots/{security,policy,approvals,secrets,webhook,redact,api_secrets,api_security}.go`；`internal/store/redact.go`（增键名/令牌正则）；`internal/plugins/manifest.go` `PermissionLabels`（与 W-A 协调同提交）；`components/plugins/types.ts` `PERMISSION_LABELS` | M3 | 2.5 | 只改自己文件；规则/白名单/审批的判定以 08 为准；worker 令牌永不具 `bots:approve` |
| **W-E 前端** | `components/panels/orcabots/**`、`lib/panels/orcabots/**`；改 `components/plugins/{nativePanels.tsx,PluginPanelHost.tsx}`、`components/layout/{ConsoleShell.tsx,TopBar.tsx}`、`components/hub/HubView.tsx`、`components/CommandPalette.tsx`、`src/styles/globals.css` | M3 | 4 | 共享文件只改 02/03 集成表所列行；`fullBleed` 独立提交；不引入虚拟化/拖拽/Markdown 库；每次改完跑 `tsc` + `build:web` |
| **W-F 验证/集成** | `scripts/verify-orcabots*.mjs`、`scripts/fixtures/orcabots/**`；`scripts/verify-all.mjs`（`KNOWN`/`ORDER`）；`internal/plugins/panelmeta/panelmeta_test.go`、`scripts/verify-hub-meta.mjs` 的 `orca-bots` 行；`docs/GO-orcabots.md`、`docs/PLUGIN-SDK.md`、`docs/SECURITY.md`；`docs/screenshots/orcabots/` | M0 基线、M1 测试行、M2–M3 脚本、M4 全量 | 3.5 | 只改脚本/测试/文档；不写业务代码；每发现缺陷开单给对应 worker 并复测 |

合计：协调者 1.5 + W-A 6 + W-B 3 + W-C 5 + W-D 2.5 + W-E 4 + W-F 3.5 = **25.5 人日**（区间 24–28，已含约 15% 缓冲）。

### 3.4 测试金字塔与 `verify-orcabots*.mjs` 规格

| 层 | 内容 | 位置 | 目标耗时 / 约束 |
| --- | --- | --- | --- |
| L1 Go 单测 | `agentrt`：JSONL 解析（claude/codex 夹具含半行/超长行/非法 JSON/未知字段）、argv 构造、env 白名单、取消/超时/空闲/孤儿、Key 脱敏；`orcabots`：schema 幂等/迁移回放、约束（唯一 home/非归档名/(chat,clientMsgId)）、ETag/未读、planner 依赖、调度并发上限、CAS、重试退避、needs 过期、item↔needs 事务回滚、delete_failed 文案、策略分类/审批规则匹配/路径逃逸、secrets 加解密、webhook HMAC/时间戳/nonce、`builtinDB.Generation`；`plugins`：`Lifecycle` 分支、`PublicAPIAllowed`、`FullBleed` 校验 | `internal/agentrt/*_test.go`、`internal/orcabots/*_test.go`、`internal/plugins/*_test.go` | `-race` 下 < 60s；**不**执行真实 `claude`/`codex`、不连 sshd、不外网；全部 `httptest` + 假 `WorkerRuntime` + 假 `DBHandle` |
| L2 API e2e（后端） | 见下表 4 个脚本；统一约定：`--skip-build`、`--keep-data`、`--port`、`--only=<section>`；自起 `/tmp/nebula-orcabots-*-verify`，临时 DATA_DIR 0700、随机 `CONSOLE_ENCRYPTION_KEY`、独立 cwd、`NEBULA_AUTH_DISABLED=1`；输出 `PASS/FAIL` 行 + `/tmp/*report*.json`，退出码 0/1/2 | `scripts/verify-orcabots.mjs`、`-data.mjs`、`-runtime.mjs`、`-security.mjs` | 各 20–60s；全程清理进程/临时目录/测试主机；**鉴权段**单独 `startServer({NEBULA_AUTH_PASSWORD})` 且不传 `NEBULA_AUTH_DISABLED` |
| L3 UI（Playwright） | `verify-orcabots-ui.mjs`：沿用 `verify-plugins-ui.mjs` 的 `attachPageListeners`（console error、pageerror、`requestfailed` 忽略 `ERR_ABORTED`、响应 ≥400 入 `failedRequests`，预期错误用 `withExpectedError` 包裹）；截图到 `docs/screenshots/orcabots/*.png` + `report.json` | `scripts/verify-orcabots-ui.mjs` | 60–100s；Chromium revision 1187；桌面 1440×900、1024×768、768×1024、390×844 |
| L4 回归 | `verify-all.mjs` 全量 + 基线 diff；`verify-desktop.mjs`；CI `go test -race`、`tsc`、`build:web` | `scripts/verify-all.mjs`、`.github/workflows/ci.yml` | 新增 5 模块约 +3–4 min（全量约 23 min → 26–27 min） |

五个脚本的分工（端口均为本机已核实空闲；`timeoutSec` 写入 `KNOWN`）：

| 脚本 | 端口 | timeoutSec | 覆盖（对应设计文档的验收条目） | 负责 |
| --- | --- | --- | --- | --- |
| `scripts/verify-orcabots.mjs` | 3091 | 480 | 04 §6：插件注册/contributions/卸载 400/禁用 409/`health`；SSE 首帧 `retry`/15s ping/`Last-Event-ID` 回放/慢客户端；Bot/Chat/Project/Workspace CRUD 与 400/409 校验；`clientMsgId` 幂等；07 §6：计划→并行→假 shell worker 调 `/worker/report`→结果消息、取消（进程组无残留）、重试 + `rate_limited` 退避、`delete_failed` 不自动重试、Needs-you `/worker/ask`→answer→二次 409→deny、webhook（`127.0.0.1:18200`）合并与签名、审计脱敏、重启恢复 `lost(host_restart)`；worker 令牌（无/伪造/跨 dispatch/越权 `/runs` → 401/403）；鉴权段：未登录 401、Cookie 无 `X-Requested-With` → 403、带合法令牌 200 | W-F + W-C |
| `scripts/verify-orcabots-data.mjs` | 3092 | 420 | 05 §6：`sqlite_master` 含全部 `ob_*` 表/索引/触发器与 `kv["orcabots.schemaVersion"]`；空 DATA_DIR 仅 `nebula.db*`、`logs/`、`backups/`（无顶层 JSON、无急切 `orca-bots/`）；旧备份恢复 → `Generation()` 递增、`Refresh`、迁移重放、FTS rebuild、`VACUUM INTO` 备份含 `ob_*` 并可恢复；未读/ETag 304；`needs↔item` 事务回滚；`delete_failed` 文案；保留清理分批；导出/导入 | W-F + W-A |
| `scripts/verify-orcabots-runtime.mjs` | 3093 | 420 | 06 §6：`GET /runtime/agents` 探测（手填路径覆盖；干净 PATH 仍找到 nvm/`~/.local/bin`）；`POST /runtime/doctor` 各权限模式 argv；假 agent 输出混合行不 panic；取消/超时/空闲 3.5s 内进程组无残留；强杀后重启清孤儿（`orca-bots-procs.json` 空、bootID 不匹配不误杀）；12 并发 ≤ `globalMax` + 同目录锁；Key 不落日志/SSE/审计（假 agent 打印 env → `[REDACTED]`）；预算停止；Orca 只读失败 3s 内 `{available:false}`；`--with-real` 才跑真实 `claude`/`codex` smoke，否则 SKIP | W-F + W-B |
| `scripts/verify-orcabots-security.mjs` | 3094 | 420 | 08 §4#15：secrets 密文落库/不回显/`keepSecret`/删除 `confirm`；策略分类（危险命令 deny/high、`bash -c`/解释器、路径逃逸、SSRF 私网拒绝）；审批规则 `alwaysAllow` 生成与撤销；worker 令牌；webhook HMAC ±300s/nonce/体限/限速；审计与日志脱敏；CSRF/401/403 矩阵（cookie/GET/Origin/Bearer/worker）；`verify-auth.mjs`、`verify-security.mjs` 不回归 | W-F + W-D |
| `scripts/verify-orcabots-ui.mjs` | 3430 | 720 | 02 §6、03 §6：入口（Hub 卡片 `hub-card-plugin-panel:orca-bots:orca-bots`、`nav-plugin-orca-bots`、命令面板 `command-palette-item-nav-plugin-orca-bots-orca-bots`、`lastView` 恢复）；空状态/首启引导；新建 Bot→发送→假 agent 回复（`bot-row-*`/`bot-chat-*`/`bot-msg-*`）；SSE 实时徽标（`bot-needs-badge-*`、`topbar-bell-badge`）、`needs` 批准归零；`bot-ws-error-*`「删除失败」+错误弹窗+重试；`fullBleed`（1440 下宿主 300px 侧栏隐藏、`sidebar-rail` 可见、`btn-host-sidebar-open` 抽屉）；SSE 阻断→10s 内 `data-stale`/轮询降级→恢复；乐观发送与重试不重复；偏好刷新保持（`settings.ui.bots` < 16KB）；300 行左栏/1500 消息夹具（DOM 上限与滚动锚定）；4 档响应式无横向溢出；390 单栏 `bots-mobile-back`；截图 01–16 | W-F + W-E |

**假件（`scripts/fixtures/orcabots/`，随脚本入库）**：
- `fake-worker.sh`：读 `NEBULA_BOTS_API/TOKEN/DISPATCH_ID/TASK_ID`，按 `FAKE_MODE=succeed|ask|fail-delete|sleep|limit` 分支：`echo` 日志 → `POST /worker/progress` → `ask` 模式 `POST /worker/ask` 并轮询/等待回答 → `POST /worker/report`（`reportId`、`outcome`、`filesModified`、`error:{code:"delete_failed"}` 等）；`sleep` 模式起后台子进程验证进程组终止；无 `curl` 时用 `node` 内置 `fetch`（CI 有 Node 24）。
- `fake-agent.sh`：模拟 claude/codex 的 stream-json 行为（首行 `init`、text 增量、tool_use、usage、result、退出码 0/1/130/124、超长行、半行、打印 `ANTHROPIC_API_KEY` 测脱敏），`internal/agentrt/testdata/{claude,codex}/*.jsonl` 供离线单测。
- 通知接收器：脚本内起 `http.createServer` 监听 `127.0.0.1:18200`（runtime/security 用 18201），校验 `X-Nebula-Signature` 与合并去重。

### 3.5 端口、临时目录与命名约定

- **已占用（脚本探测）**：3170–3177、3185–3189、3191–3199、3201–3209、3317–3326、3411–3421、4568、4574、18081–18121。
- **新预约**：`3091` orcabots、`3092` orcabots-data、`3093` orcabots-runtime、`3094` orcabots-security、`3430` orcabots-ui、`18200`/`18201` 通知接收器。环境变量覆盖：`ORCABOTS_PORT`、`ORCABOTS_DATA_PORT`、`ORCABOTS_RUNTIME_PORT`、`ORCABOTS_SECURITY_PORT`、`ORCABOTS_UI_PORT`、`ORCABOTS_WEBHOOK_PORT`。
- **临时路径**：二进制 `/tmp/nebula-orcabots-verify`、`/tmp/nebula-orcabots-data-verify`、`/tmp/nebula-orcabots-runtime-verify`、`/tmp/nebula-orcabots-security-verify`、`/tmp/nebula-orcabots-ui-verify`；数据 `/tmp/nebula-orcabots-{verify,data,runtime,security,ui}-data`；cwd `/tmp/nebula-orcabots-cwd`。脚本退出（含异常）清理进程树、临时主机/项目/workspace（仅删测试登记路径）、临时目录。
- **脚本骨架**：从 `verify-plugins.mjs`（后端 `record/step/assert` + `jsonReq/rawReq`）与 `verify-plugins-ui.mjs`（`check/pass/fail/withExpectedError/shot/findChromium/attachPageListeners`）复制结构，**不引入新依赖**；报告字段含 `passed/failed/skipped/screenshots/consoleErrors/pageErrors/failedRequests/finishedAt`。
- **SSE 注意**：`EventSource` 被脚本主动关闭或页面切换时 Chromium 可能报 `requestfailed (ERR_ABORTED)`，现有监听已忽略 `ERR_ABORTED`（`verify-hub-ui.mjs` L239–241）；模拟断线用 `page.route` abort `/events` 并在 `withExpectedError` 中包裹；`/events` 长连接不产生应用层 4xx/5xx。

### 3.6 `verify-all` 与 CI 集成

`scripts/verify-all.mjs` 只追加两处（W-F 在 M2 首个脚本落地时提交）：

```js
// KNOWN（L76–93 末尾追加；ui 类自动跳过 --quick）
orcabots:          { mode: "self", timeoutSec: 480 },
"orcabots-data":   { mode: "self", timeoutSec: 420 },
"orcabots-runtime":{ mode: "self", timeoutSec: 420 },
"orcabots-security":{ mode: "self", timeoutSec: 420 },
"orcabots-ui":     { mode: "self", timeoutSec: 720 },   // 文件名 -ui 结尾，自动归 ui 类

// ORDER（L100–118）在 "ux" 之后、"web" 之前插入：
"orcabots", "orcabots-data", "orcabots-runtime", "orcabots-security", "orcabots-ui",
```

- 发现逻辑不变；`node scripts/verify-all.mjs --list` 应显示 48 + 5 = **53** 项（`orcabots-ui` 为 `ui` 类）；`--quick` 自动跳过它。
- 本地：`node scripts/verify-all.mjs --only=orcabots,orcabots-data,orcabots-runtime,orcabots-security` 后端快跑（约 2–3 min）；`--only=orcabots-ui` 跑 UI；`make verify-list`/`make verify-quick` 无需改 Makefile。
- CI（`.github/workflows/ci.yml`）：`integration` 的扩展套件用 `--skip=core,terminal,files,settings,batch,forward,web`，**自动包含** 5 个新模块（`continue-on-error: true`，45 min 预算；新增约 3–4 min，注意扩展套件已较接近上限，M4 记录实际耗时）。两轮绿后在单独 PR 把 4 个后端脚本加入核心阻塞 `--only=...` 列表（并把它们从 `--skip` 去掉），`orcabots-ui` 留在扩展套件。`desktop-release.yml` 不改（其 `go build` 自动含新包）；`ci.yml` 的 `go`/`web` job 零改动。
- `gofmt -l cmd internal`、`go vet ./...`、`go test ./... -race -count=1 -timeout 15m`：新包单测须保持轻量（假件、无真实 CLI/SSH/外网），避免把 `go` job 推过 30 min。

### 3.7 打包与部署影响

| 产物 | 现状（实测） | 预估增量 | 说明 / 验证 |
| --- | --- | --- | --- |
| Linux 服务端（stripped，`CGO_ENABLED=0`，内嵌 SPA） | 23.65 MB | Go 生产代码 7–9k 行 ≈ +0.8–1.6 MB；内嵌前端 ≈ +0.2–0.4 MB → **约 24.7–25.7 MB（+4–8%）** | 与 `internal/monitor`（4.2k 行 Go）/`internal/cronmgr`（3.9k 行）体量外推；M4 用 `ls -l` 实测写入 `GO-orcabots.md` |
| 桌面端三平台二进制（`build-desktop.sh` 交叉编译） | 14.0–15.0 MB；Windows core 25.0 MB | 同上；Windows 便携 zip/Inno `.exe`（lzma2/ultra64）约 +1–2 MB 压缩后 | 纯 Go 新包无 CGO；`proc_windows.go` 用 `taskkill /T /F`；`GOOS=windows/darwin go build ./...` 纳入 M2 门禁；`verify-desktop.mjs` 覆盖 |
| `dist/web` / 内嵌 `webui_dist`（`cmd/nebula` 与 `cmd/nebula-desktop` 各一份） | 4.2 MB；主 chunk 1.29 MB；面板懒 chunk 67–105 KB | 新面板 chunk 约 150–250 KB JS + 少量 CSS；主 chunk +5–10 KB（`Bot` 图标、铃铛订阅、`store.ts` 约 6 KB）；`sync-webui.mjs`/`sync-desktop-web.mjs` 自动同步，`.gitignore` 已忽略产物 | 保持 `React.lazy` + `lazyNative`，主 chunk 不越过 `chunkSizeWarningLimit: 1200` |
| 依赖 | `go.mod` 8 个直接依赖；`package.json` 无虚拟化/拖拽/Markdown 库 | **零新增** | M4 检查 `git diff go.mod go.sum package.json package-lock.json` 为空；03 用 60 行 `useWindowedRows` 代替 `@tanstack/react-virtual` |
| Docker 镜像 | 多阶段 Node 24 + Go 1.27 → Alpine 3.20，非 root 10001，`/data` 卷，仅 busybox | 镜像层不变，大小随二进制 +1–2 MB | **镜像内无 `claude`/`codex`**：`/runtime/agents` 返回 `installed:false`，UI 显示引导跳软件中心；worker 仅 `shell`/外部二进制可用；文档写明容器场景需自行挂载 CLI 或改用 v1.1 远程执行 |
| systemd（`deploy/systemd/nebula.service`） | `NoNewPrivileges=true`、`ProtectSystem=strict`、`ProtectHome=read-only`、`ReadWritePaths=/var/lib/nebula` | 无包体变化 | 部署文档必须写明：本地工作区若在 `/home` 下，服务单元需 `ProtectHome=false` + `ReadWritePaths=<工作区根>`，或把工作区放 `/var/lib/nebula/workspaces`；worker 环境剔除 `CLAUDE_CODE_*`/`CLAUDECODE`（06 §3.3） |
| 数据目录/备份 | `verify-core` 仅允许 `nebula.db*`、`logs/`、`backups/`，无顶层 JSON；备份 `VACUUM INTO` | `ob_*` 与宿主同库 → 自动进备份；`orca-bots/` 仅可重建物 | 不修改 `internal/store/store.go` 的 `schema` 与 `store_test.go` 表清单；`orca-bots/`、`orca-bots-procs.json` 等**只存可重建临时物**，懒创建 |
| 仓库/截图/文档 | `docs/screenshots` 128 MB | `docs/screenshots/orcabots/` 14–16 PNG 约 +5–8 MB | 新 `docs/GO-orcabots.md`（约 200 行）；`docs/PLUGIN-SDK.md` §10 增 `orca-bots`；`docs/SECURITY.md` 增 Bots 威胁模型小节；`docs/GO-hub-panels.md` 的「9 个内置」表述在 M4 同步改为 10 |

## 4. 集成点与需新增的宿主能力（阶段映射）

| # | 文件 / 符号 | 改动 | 阶段 / 负责 | 必要性 |
| --- | --- | --- | --- | --- |
| 1 | `internal/plugins/builtin/builtin.go` | 新增 `DBHandle`（`ExecContext/QueryContext/BeginTx/Generation`）、`Deps.DB/BaseURL`、`Lifecycle{Start,Stop,Refresh,Health}`、`RegisterLifecycle/LifecycleStart/LifecycleStop/LifecycleStopAll/LifecycleRefresh/LifecycleHealth`、`RegisterPublicAPI(pluginID,prefix,guard)/PublicAPIAllowed(r)`；`Panel.FullBleed` | M1 / W-A（`FullBleed` 随 M3 D4） | 必需；新字段零值安全，现有 9 个内置零改动；工厂/构造器内不得调 `GetDeps()`（`SetDeps` 持锁） |
| 2 | `internal/api/builtin_db.go`（新）+ `internal/api/server.go` `Server`/`initPlugins`(L85) | `builtinDB{cur atomic.Pointer[store.Store]; gen atomic.Uint64}`；`initPlugins` 传 `DB/BaseURL`（复用 L88 `apiBase`）；`afterRestore()`：`pluginDB.set` + `gen.Add(1)` + `resetCachesAfterRestore()` + `LifecycleRefresh` | M1 / W-A | 必需（`MaxOpenConns(1)`、恢复换库） |
| 3 | `internal/api/obs.go` `handleRestoreBackup`(L163)、`internal/api/health.go` `startupDBHealthCheck`(L14) | 成功恢复后改调 `s.afterRestore()`（覆盖手动与 `NEBULA_AUTO_RESTORE=1`） | M1 / W-A | 必需 |
| 4 | `internal/api/stub_misc.go` `Shutdown`(L14) 新增 `Server.BeginShutdown()`；`cmd/nebula/main.go` L186 前、`cmd/nebula-desktop/main.go` L225 前 | `BeginShutdown`：`builtin.LifecycleStopAll(ctx 3s)`（关 SSE/引擎/杀 worker 进程组）→ `Shutdown` 再幂等兜底 → 原顺序 `plugins.StopAll → CloseAllPools → Checkpoint` | M1 / W-A | 必需（否则 SSE 拖满 5s 优雅关停） |
| 5 | `internal/plugins/manager.go` `StartAllAsync`(L358)/`Enable`(L510)/`Disable`(L535)/`Restart`(L554)/`StopAll`(L379)/`Health`(L630) | 对内置且有 `Lifecycle` 的条目调对应钩子（锁外，仿 sidecar 分支）；`StopAll` 并发 `LifecycleStop`；`Health` 合并 `LifecycleHealth` | M1 / W-A | 必需 |
| 6 | `internal/api/auth_middleware.go` `authWrap`(L111) | 步骤 4 前插入：`if id, ok := builtin.PublicAPIAllowed(r); ok && id == "orca-bots" { next.ServeHTTP(w, r.WithContext(context.WithValue(ctx, authCtxKey{}, &authContext{}))); return }`；仅注册路径 `/api/plugins/orca-bots/api/worker/` 且 `guard` 要求 `X-OrcaBots-Worker-Token` 头非空 | M2 / W-A | 必需；其余 `/api/plugins/*` 与 CSRF 逻辑不变；禁用插件仍由代理返回 409 |
| 7 | `internal/api/plugins.go` `handlePluginAPIProxy`(L512) | 不改转发逻辑（native 分支剥前缀、`apiJSONWriter.Flush/Unwrap` 已支持 SSE）；仅确认公开 worker 路径不注入 `X-Nebula-User-Id` | M2 / W-A | 确认项 |
| 8 | `internal/plugins/manifest.go` `PermissionLabels`(L150)、`PanelSpec`(L46)、`ValidateManifest` 面板循环(L282)；`components/plugins/types.ts` `PERMISSION_LABELS`(L123) | 新增 `ssh:exec` 与 `bots:read/write/run/approve/secrets`、`bots:admin`（展开）；`FullBleed bool` 仅内置 native 允许；前端标签同步并清理多余 `host:read`/`audit:write` | M3 / W-D（与 W-A 协调同提交） | 必需（D2/D3）；须早于或同于 `builtin.go` 声明 |
| 9 | `components/plugins/nativePanels.tsx`、`PluginPanelHost.tsx`、`ConsoleShell.tsx` L141/1070/1206/1224/1244/1620–1637/1656、`TopBar.tsx` L279、`HubView.tsx` L203/215、`CommandPalette.tsx` L148/390–415、`src/styles/globals.css` | `NATIVE_PANELS.OrcaBotsPanel`；`NativePanelProps` 增 `onNavigate/onOpenHost/onOpenFiles` 并透传；`PLUGIN_ICONS`/`ICON_MAP`/`PALETTE_PLUGIN_ICONS` 补 `Bot`；`PLUGIN_PANEL_DEFAULTS["orca-bots"]`；`fullBleed` 分支（独立提交）；`topbar-bell`+`topbar-bell-badge`；命令面板 Bots 组；`.bots-*` 样式 | M3 / W-E | 必需（D4/D5） |
| 10 | `internal/plugins/panelmeta/panelmeta_test.go`、`scripts/verify-hub-meta.mjs` `BUILTIN_PANELS`(L247–257) | blank import `internal/orcabots`；`want` 表加 `"orca-bots"`（D1 定稿串）；`BUILTIN_PANELS` 加一行 | M1 / W-F | 必需（第 10 个内置面板元数据护栏） |
| 11 | `scripts/verify-all.mjs` `KNOWN`/`ORDER`；新增 5 个 `scripts/verify-orcabots*.mjs` 与 `scripts/fixtures/orcabots/**` | 见 §3.6 | M2–M4 / W-F | 必需 |
| 12 | `docs/GO-orcabots.md`（新）、`docs/PLUGIN-SDK.md` §10、`docs/SECURITY.md`、`docs/DEPLOYMENT.md`（systemd 工作区权限与 Docker 无 CLI 说明） | 实现记录、验收截图/体积、新增权限与暴露面 | M4 / W-F | 必需 |

## 5. 风险与取舍

| # | 风险 | 影响 | 缓解 / 取舍 | 触发信号 |
| --- | --- | --- | --- | --- |
| R1 | 兄弟文档口径分裂（D1–D7） | 清单校验失败被静默跳过、测试/断言对不上、合并冲突 | M0 一次拍板写 `00-decisions.md`；`panelmeta_test` 作为清单护栏；权限与 `PermissionLabels` 同提交 | 启动日志出现「内置插件 orca-bots 清单无效」或 `contributions` 缺面板 |
| R2 | 写文件破坏 `verify-core` 数据目录洁净断言（顶层 JSON / 急切建 `orca-bots/`） | `verify-core` FAIL（核心阻塞套件） | 05 定稿：`ob_*`+`ob_secrets` 全进 `nebula.db`；SOUL/MEMORY/dispatch 凭据按需物化；`verify-orcabots-data` 显式断言空目录仅 `nebula.db*` | `verify-core` L483–485 报「发现 JSON 文件/额外文件」 |
| R3 | 主库单连接（`MaxOpenConns(1)`）被插件长事务/未关 rows/批量删除拖垮 | 全站 API 超时或 `SQLITE_BUSY` | 写事务短小且同事务写 `ob_events`；查询后立即关 rows；prune 分批 ≤500；`verify-orcabots-data` 做 50 并发写+读+`/api/hosts` 压测；`go test -race` | 压测出现 `SQLITE_BUSY`/请求 >2s |
| R4 | 既有 48 模块回归（icon 表、fullBleed 改 `ConsoleShell` 影响 `verify-collapse-ui`/`ui-verify` H-13、Hub 搜索关键词冲突） | 阻塞合并 | Bots 卡片文案/keywords 避开 `docker`/`fail2ban`/`zzz`；`fullBleed` 仅对 `activePluginPanel.fullBleed` 生效并独立提交可回退；M3 门禁固定回归清单 | `verify-hub-ui` 搜 `docker` 计数 ≠1；`verify-collapse-ui` 终端折叠失败 |
| R5 | 预存 FAIL（`install`、`install-versions`、`install-versions-ui`、`plugins-ui`）混淆验收 | 误判回归/漏判 | M0 归档基线；验收只比较**基线 PASS → 现在 FAIL** 的项；每次全量报告并存 JSON diff | 报告 diff 出现基线外 FAIL |
| R6 | FTS5 trigram 在 `modernc.org/sqlite` 某平台不可用或 DB 体积膨胀 | 搜索失败或备份变大 | 已确认 v1.64.0 预生成源码带 `SQLITE_ENABLE_FTS5`+trigram；M1 第一条单测实跑 `fts5(... tokenize='trigram')`；失败则回退 05 §3.7 的 `LIKE` 模式（`mode:"like"`）；仅 `body` 入 FTS | `CREATE VIRTUAL TABLE` 报错或 `integrity-check` 失败 |
| R7 | SSE 长连接/慢客户端/优雅关停 | 关停每次 +5s；内存或连接被占 | `BeginShutdown` 先关 bus；每实例 16 条上限、订阅 chan 64、ring 512 回放、15s ping、`X-Accel-Buffering: no`；慢客户端踢出 | SIGTERM 后进程退出 >5s；SSE 客户端 >16 未 429 |
| R8 | 测试依赖真实 `claude`/`codex` 或外网/sshd | CI（无 CLI）失败或抖动 | `shell` adapter + 假 agent/假 worker 夹具；`--with-real` 仅手动且缺失即 SKIP；新脚本不创建 SSH 主机、不访问外网 | 脚本日志出现 `agent_not_installed` 或超时重试 |
| R9 | 前端共享文件改动引入 TS/构建/行为回归 | `tsc`/`build:web` 失败或既有 UI 脚本失败 | 共享文件集中在 W-E 一人；`Bot` 图标补三处；`lazyNative` 容错；每个提交跑 `tsc`、`build:web`、`verify-hub-ui`、`verify-plugins-ui` | 主 chunk > 1200 KB 告警或页面 console error |
| R10 | 单个 worker 估算偏差或 M1/M2 串行阻塞 | 关键路径拉长 | M1 2 天硬门禁后并行 W-B/W-C/W-D；W-E 可在 M1 API 冻结后先做静态布局与 fixture；M4 预留 2 人日缓冲；整体可回退到仅 M1 的「空面板+CRUD」最小切片 | 任一阶段超过预算 50% 时协调者裁剪到 v1 最小项（保留 G1–G7） |
| R11 | 范围蔓延（Orca 只读镜像、远程 SSH、PTY、worktree 合并、多租户） | 工期失控 | M0 冻结 v1；全部列 M5；08 的 `Principal/RequirePerm`、07 的 `Events`、02 的服务端聚合铃铛均推 v1.1 | 设计/实现出现新宿主能力需求但无 M0 编号 |
| R12 | 安全缺口：公开 worker 前缀、令牌泄漏、审批绕过 | 宿主机被未授权执行 | 公开前缀精确到 `/api/plugins/orca-bots/api/worker/` + 专用头 + 环回校验；令牌只存 SHA-256 且绑 dispatch、进程结束吊销；审批只在引擎内判定（不解析 worker 文本）；`verify-orcabots-security` 与 `verify-auth`/`verify-security` 回归 | 无令牌访问 `/worker/*` 非 401；worker 令牌访问 `/runs`/`/needs` 非 401/403 |
| R13 | Docker/systemd 部署下工作区不可写或找不到 CLI | 用户开箱即用失败但无数据损坏 | 文档写明 systemd 放宽 `ProtectHome`/`ReadWritePaths` 或工作区放 `/var/lib/nebula/workspaces`；Docker 无 CLI 时 UI 明确引导；`/runtime/doctor` 给中文修复建议 | UI 首次创建 Bot 即报 `agent_not_installed`/`EACCES` |
| R14 | 停止或升级时留下孤儿 agent 进程消耗额度 | 资源/费用 | PGID 终止（Unix）+`taskkill /T /F`（Windows）；`orca-bots-procs.json`+bootID 防误杀；`BeginShutdown` 杀全部；`verify-orcabots-runtime` 强杀重启用例 | `ps` 残留 fake-agent 或启动日志孤儿数量 >0 |

## 6. 验收检查点（总验收 DoD，逐条可执行）

1. **M0 结论落地**：D1–D7 在 `00-decisions.md` 有唯一结论；`node scripts/verify-all.mjs --list` 在加脚本前为 48 项；基线报告已归档。
2. **静态门禁**：`gofmt -l cmd internal` 无输出；`go vet ./...`；`go build ./...`；`go test ./... -race -count=1 -timeout 15m` PASS；`npx tsc --noEmit`；`npm run build:web` PASS 且无 chunk 告警。
3. **注册与贡献**：`GET /api/plugins` 含 10 个内置，`orca-bots` 为 `builtin:true, removable:false, enabled:true, backendMode:"native"`；`GET /api/plugins/contributions` 的 `panels` 含 `{id:"orca-bots", pluginId:"orca-bots", title:"Bots", icon:"Bot", type:"native", entry:"OrcaBotsPanel", order:72, category:"extension", builtin:true, description: D1 定稿串 ≤120}`；`DELETE /api/plugins/orca-bots` → 400「内置插件不可卸载」；Hub 出现 `hub-card-plugin-panel:orca-bots:orca-bots`、`nav-more` 出现 `nav-plugin-orca-bots`、命令面板出现 Bots 组；`lastView` 刷新恢复。
4. **启停与回滚**：`POST /api/plugins/orca-bots/disable` → 已开 SSE ≤1s 结束、API 409、`health.ok=false`、Hub/导航/命令面板入口消失、数据保留；`enable` 后恢复、SSE 可重连、数据仍在；卸载类操作被拒。
5. **生命周期与关停**：`SIGTERM` 服务后 SSE 立即结束，进程总退出不额外等满 5s（桌面二进制同）；`Restart` 后引擎/worker 运行；`Start` 失败（坏 schema 或 `DB=nil`）→ API 503 中文、`health.ok=false`、宿主其余功能正常。
6. **数据与备份恢复**：首次请求自动建全部 `ob_*` 表/索引/触发器且 `kv["orcabots.schemaVersion"]` 为最大迁移号；重复启动幂等；篡改/恢复旧备份 → `Generation()` 递增、`Refresh`、迁移重放、FTS rebuild、随后写入正常；`VACUUM INTO` 备份含 `ob_*` 可恢复；`NEBULA_AUTO_RESTORE=1` 路径同样生效；空 DATA_DIR 顶层仅 `nebula.db*`、`logs/`、`backups/`。
7. **功能闭环（API e2e + UI）**：新建 Bot → 主聊天发消息 → 假 agent/假 worker 回复并写入 `ob_messages`；同一 Bot 第二聊天消息不串；并行任务（≥2 worker）≥2 个工作区同时 running 且不超 `maxWorkers`/`globalMax`；`/worker/ask` → ≤3s 出现 `bot-needs-badge-*`/`topbar-bell-badge`，批准/拒绝后归零；`delete_failed` 显示红色「删除失败」徽标与中文原因并可重试（attempt=2）；取消后无进程残留；重启后 `lost(host_restart)` 按 transient 重试。
8. **鉴权与安全**：未登录访问 `/api/plugins/orca-bots/api/sidebar` → 401；Cookie 会话无 `X-Requested-With`/同源 Origin 的写请求 → 403；Bearer API Token 可读 REST；`?token=` 访问 `/events` 仍 401；无/伪造/跨 dispatch 的 `X-OrcaBots-Worker-Token` → 401/403；worker 令牌访问 `/runs`、`/needs`、`/secrets` → 401/403；`/worker/*` 仅 `/worker/` 前缀放行；秘密、worker 令牌、假 agent 打印的 Key 不出现在响应、SSE、日志、`/api/audit`；危险命令/越界路径/私网 webhook 被 policy 拒绝并记审计。
9. **新增脚本**：`node scripts/verify-all.mjs --list` 显示 53 项（含 `orcabots`、`orcabots-data`、`orcabots-runtime`、`orcabots-security` 为 backend、`orcabots-ui` 为 ui）；`--quick` 跳过 `orcabots-ui`；5 个脚本独立运行与经 `verify-all --only=...` 运行均 PASS；UI 报告 console error 0、pageerror 0、非预期失败请求 0、截图 14–16 张在 `docs/screenshots/orcabots/`。
10. **回归**：全量 `verify-all` 相对 M0 基线**新增 FAIL = 0**（预存 4 项单列）；重点 `core`、`plugins`、`plugins-ui`、`hub-ui`、`hub-meta`、`hub-tabs-ui`、`web`、`collapse-ui`、`auth`、`security`、`stability`、`ux-ui`、`desktop` 与基线一致；`verify-desktop.mjs` PASS；`GOOS=windows`/`GOOS=darwin` `go build ./...` 通过。
11. **性能与并发**：50 并发写 + 读 `/sidebar` + 读 `/api/hosts` 无 `SQLITE_BUSY`、无超时；`/sidebar` 在 50 Bot/300 行数据下 P95 < 100ms（本机）；SSE 第 17 条连接 429/拒绝；慢客户端被踢不影响其他订阅者；侧栏 300 行/1500 消息夹具满足 DOM 上限与滚动锚定。
12. **参数化与夹具**：`verify-orcabots-runtime.mjs --with-real` 仅在本机存在已登录 CLI 时跑真实 smoke，否则输出 SKIP 原因；CI 不传该参数；假件全部随脚本入库、无外网依赖。
13. **打包与部署**：`git diff go.mod go.sum package.json package-lock.json` 为空；stripped 服务端、Windows exe、`dist/web` 体积及增量写入 `docs/GO-orcabots.md`（与 §3.7 预估对照）；`sync-webui.mjs`、`sync-desktop-web.mjs`、`verify-desktop.mjs` 正常；`docs/DEPLOYMENT.md` 增 systemd 工作区权限与 Docker 无 CLI 说明。
14. **文档与护栏**：`docs/GO-orcabots.md` 含架构/API/验证命令/结果/截图/体积；`docs/PLUGIN-SDK.md` §10 列 `orca-bots`；`docs/SECURITY.md` 增 Bots 威胁模型与残余风险；`panelmeta_test.go` 与 `verify-hub-meta.mjs` 的 `orca-bots` 行存在且通过；`docs/GO-hub-panels.md` 「9 个内置」表述更新。
15. **清理与可回退**：所有脚本异常退出仍清理临时进程/目录/测试主机与登记工作区（不删用户目录）；分支提交按 M0–M4 可分拆回滚；最坏情况下仅禁用 `orca-bots` 插件即可让全部入口/API 消失、宿主其余 48 模块不受影响。

## 7. M0 决策记录模板（写入 `docs/designs/orca-bots/00-decisions.md`）

```
D1 元数据: ID=orca-bots Name=Bots Icon=Bot Color=#22d3ee Category=ai
           Panel{Title:"Bots", Desc:"Bots / 聊天 / 工作区 / 项目 一体化面板", Order:72, Category:"extension", FullBleed:true}
D2 权限:   PermissionLabels += ssh:exec, bots:read, bots:write, bots:run, bots:approve, bots:secrets, bots:admin
           插件声明 ["hosts:read","api:proxy","notifications","ssh:exec","bots:admin"]
D3 宿主 API: 04 §3.5 为唯一契约; 07 ShutdownHooks 并入 Lifecycle.Stop; 08 guard → RegisterPublicAPI 第三参
           Principal/RequirePerm/Events 推 v1.1
D4 FullBleed: v1 采纳, 独立提交, 回归 verify-collapse-ui + ui-verify 移动端抽屉
D5 铃铛:   v1 实现 topbar-bell + topbar-bell-badge (仅 orca-bots 插件启用时传 props)
D6 存储:   ob_* + ob_secrets 全在主库 nebula.db; <DataDir>/orca-bots/ 仅懒创建可重建物; 无顶层 JSON
D7 脚本:   verify-orcabots.mjs:3091(480s) / -data:3092(420s) / -runtime:3093(420s) / -security:3094(420s) / -ui:3430(720s)
           通知接收器 18200/18201; 临时目录 /tmp/nebula-orcabots-*-{verify,data}
```
