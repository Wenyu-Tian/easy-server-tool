# 04 后端架构与插件形态（native vs sidecar vs 外部插件、包结构、REST+SSE、`builtin.Deps` 扩展、存储与生命周期）

> 视角 04 / 10。只写设计，不改代码。对应「Orca-like Bots」功能：建议以**内置 native 插件 `orca-bots`** 交付（Go 包 `internal/orcabots` + 原生 React 面板 `OrcaBotsPanel`），编译进单二进制、默认启用。本文负责**后端骨架**：插件形态取舍、包边界、HTTP/SSE 传输、宿主 `builtin.Deps` 与生命周期扩展、SQLite 存储归属与并发、关停/备份恢复。数据表细节以 05 为准，执行引擎以 06/07 为准，安全策略以 08 为准，前端实现以 03 为准。

## 1. 目标与范围

- 给出 `orca-bots` 的**推荐插件形态与理由**（与现有 9 个内置插件、外部 sidecar 插件、纯 iframe 插件对比）。
- 固定**代码落点与包边界**：`internal/orcabots` 包结构、`init()` 注册、空白 import、前端 `nativePanels.tsx` 映射。
- 定义后端的**传输与协议**：`/api/plugins/orca-bots/api/*` REST + `GET /events` SSE（明确不用 WebSocket 的原因）、事件总线、回放与慢客户端策略。
- 定义**宿主需新增的能力**：`builtin.Deps` 扩展（数据库句柄、`BaseURL`）、`builtin.Lifecycle` 生命周期钩子、`builtin.RegisterPublicAPI`（worker 回调）、备份恢复/关停顺序，精确到文件与函数。
- 定义**存储架构**：数据放主库 `nebula.db` 的 `ob_*` 表、schema 版本化、备份/恢复、单连接并发约束、保留清理。
- 不在范围：表字段最终定稿（05）、agent 进程如何拉起（06）、任务分解与 Needs-you 语义（07）、权限白名单与提示词注入（08）、左栏视觉与 testid（02/03）。

## 2. 现状分析（真实路径与符号）

### 2.1 可复用宿主基元

| 能力 | 位置（真实符号） | 对本设计的含义 |
| --- | --- | --- |
| 内置插件注册 | `internal/plugins/builtin/builtin.go`：`Definition`、`Register`(L159)、`RegisterNative`(L175，支持 `func(Deps) http.Handler` 工厂)、`SetDeps/GetDeps`(L130/L144)、`NativeHandler`(L227) | 新增 `internal/orcabots/builtin.go`：`init()` 内 `Register` + `RegisterNative`，与 `internal/nginx/builtin.go` 完全同构 |
| 注入依赖 | `internal/plugins/builtin/builtin.go` `Deps`(L107–116)：`HostCreds / Audit / DataDir / Version`；`internal/api/server.go` `initPlugins`(L85–106) 调 `builtin.SetDeps` | 只有这 4 项，缺 DB、BaseURL、关停/恢复通知；需扩展（§3.5） |
| 插件 API 代理 | `internal/api/plugins.go` `handlePluginAPIProxy`(L512–602)：native 分支 L527–552 去掉 `/api/plugins/<id>/api` 前缀后 `h.ServeHTTP(w, req)`，注入 `X-Nebula-Plugin-Id / X-Nebula-User-Id`；`.../api` 根映射为路径 `/`（不是文档里写的 `/api`）；禁用插件返回 409 | native handler 用 Go 1.22 方法路由 `mux.HandleFunc("GET /sidebar", …)` 即可；禁用拦截已由宿主完成 |
| 流式写出 | `internal/api/security.go` `apiJSONWriter`(L103–137) 显式实现 `Flush()` 与 `Unwrap()`；`internal/obs/http.go` `statusRecorder` 实现 `Flush/Hijack/Unwrap`；`apiJSONWriter` 已支持 `http.NewResponseController` 的 `SetWriteDeadline` | SSE 可直通（无需改动）；但 `apiJSONWriter` **未实现 `http.Hijacker`**，gorilla/websocket 的 `Upgrade` 做类型断言会返回 500（§3.7） |
| 鉴权 | `internal/api/auth_middleware.go` `authWrap`(L111)：静态放行 → `/api/auth/login|me`、`/api/health` 公开 → `/ws/*`（Cookie 或 `?token=`）→ 其余 `/api/*` 必须 Cookie 或 Bearer/`X-API-Token`，Cookie 会话再校验 `csrfOK` | 插件 API 默认全部受保护；**缺口**：无 Cookie 的 worker 回调与 `?token=` 的 EventSource 会被 401 |
| SQLite | `internal/store/store.go` `Open`(L178)、`db.SetMaxOpenConns(1)`(L188)、`kv` 表(L170)、`GetKV/SetKV`(L226/L241)；`internal/store/backup.go` `RestoreBackup`(L366)、`reopenLocked`(L447)、`vacuumInto`；`internal/store/audit.go` `MaxAuditEvents=2000` | 单连接意味着插件任何长事务/不关 `rows` 都会卡死全站；恢复备份会**替换 `s.DB` 指针**并重开，需要代际检测 |
| 恢复后钩子 | `internal/api/obs.go` `handleRestoreBackup`(L163)、`resetCachesAfterRestore`(L212)；`internal/api/health.go` `startupDBHealthCheck`(L14，`NEBULA_AUTO_RESTORE=1` 也会还原但**未调** `resetCachesAfterRestore`) | 需统一 `afterRestore()`：递增代际、刷新插件缓存/重跑 `ensureSchema` |
| 启停/关停 | `internal/plugins/manager.go` `StartAllAsync`(L358)、`StopAll`(L379)、`Enable`(L510)、`Disable`(L535)、`Restart`(L554)、`Health`(L630)；`internal/api/stub_misc.go` `Shutdown`(L14)；`cmd/nebula/main.go` L186 先 `httpSrv.Shutdown(ctx 5s)` 再 `srv.Shutdown()` | 现有生命周期只认 sidecar，内置插件的 handler 是“无状态静态”的；常驻引擎必须在 Enable/Disable/停机/恢复时得到通知，否则 SSE 会让 5s 优雅关停每次卡满 |
| 长生命周期先例 | `internal/monitor/builtin.go` L47–48 单例 handler 持引擎；`internal/monitor/handler.go` `engineInstance`(L85) 懒启动 + `StopCollector`；`internal/dbmgr/operations.go` L28–29 注释：工厂在 `SetDeps` 持锁期间被调用，**构造器内不得调 `GetDeps`** | 遵循同款模式；启动/停止不放构造器，放 `Lifecycle` |
| 清单校验 | `internal/plugins/manifest.go` `ValidateManifest`(L231)：面板 `category` 白名单 `core|hosts|web|data|monitor|extension`、`description ≤120` 字符、`type:"native"` 仅内置、`PermissionLabels`(L150) 白名单；`PluginSpec.Category` 仅缺省归一化 `utility`，无白名单 | 插件 `category:"ai"` 可过；面板 `category` 只能选 `extension` 等现有项 |
| 前端挂载 | `components/plugins/nativePanels.tsx` `NATIVE_PANELS`(L65)；`components/layout/ConsoleShell.tsx` 动态视图 `plugin-panel:<pluginId>:<panelId>`（L1620 `view-plugin-<panelId>`）；`components/hub/HubView.tsx` `ICON_MAP`(L215)、`pluginPanelToCard`(L246) | 后端注册面板后，前端只需在 `NATIVE_PANELS` 加一项并在 `ICON_MAP` 补 `Bot` 图标 |
| 测试/脚本基线 | `internal/plugins/panelmeta/panelmeta_test.go` 只断言 `want` 表内 9 项存在与排序；`scripts/verify-hub-meta.mjs` 按 `BUILTIN_PANELS` 逐项匹配；`scripts/verify-plugins-ui.mjs` 断言 `builtinCards >= 9`；`scripts/verify-all.mjs` 自动发现 `verify-*.mjs` | 新增第 10 个内置插件**不会**破坏现有断言；新脚本放 `scripts/verify-orcabots*.mjs` 即自动纳入 |

### 2.2 三种插件形态对比

| 维度 | 内置 native 插件（推荐） | 外部 sidecar 插件（`mode:"sidecar"`） | 外部纯 iframe 插件（`mode:"none"`） |
| --- | --- | --- | --- |
| 安装与升级 | 编译进二进制，随版本发布；`Uninstall` 返回 400，可禁用 | zip/URL 安装，`<DataDir>/plugins/<id>/`，可卸载/升级 | 同左，仅静态资产 |
| 后端能力 | 直接拿到 `builtin.Deps`（主机凭据、审计、DB、BaseURL） | 独立进程，仅 `NEBULA_PLUGIN_TOKEN` + 本机 HTTP API；无法直连 SQLite，也调不到 Go 内部函数 | 无后端；浏览器里 fetch 宿主 `/api/*` |
| UI 形态 | 原生 React 面板，可直接用 `useUiPref`/`Dialog`/`toast`、复用左栏与 `lib/api.ts` | 沙箱 iframe（`pluginCSP` 宽松），只能 postMessage 桥，无法嵌入宿主组件树 | iframe，同左 |
| 传输 | 同进程 `http.Handler`，SSE 直通（`apiJSONWriter.Flush`） | `httputil.ReverseProxy`（`FlushInterval:-1`，`ResponseHeaderTimeout:30s`），SSE 可通 | 无 |
| 鉴权 | `authWrap` 默认保护；可精确注册 worker 公开前缀 | 代理前已过 `authWrap`；sidecar 自身还要校验 token | 浏览器 Cookie，天然带 CSRF 头（`lib/api.ts`） |
| 生命周期 | 需新增 `builtin.Lifecycle`（本文 §3.5/§4） | 现成：空闲端口、token、健康检查、200 行日志、崩溃重启 0.5/1/2s 最多 3 次 | 无 |
| 与宿主数据一致性 | 与 `hosts` 同库同事务语义，进 `nebula.db` 自动备份 | 独立存储，备份/恢复宿主不管 | 无 |
| 适合 | 深度集成的一等公民面板（本项目） | 语言无关的第三方扩展、独立分发 | 简单展示型面板 |

**结论**：v1 采用**内置 native 插件 `orca-bots`**（包 `internal/orcabots`，插件 id `orca-bots`，面板 `OrcaBotsPanel`）。同时保持“协议可外置”：所有接口收敛在 `/api/plugins/orca-bots/api` 前缀、JSON 资源与清单形状与 `plugin.json` 一致，将来若需独立分发，可把 `internal/orcabots` 包原样包一层 sidecar 入口，前端 iframe 仍调同一套 REST/SSE。

## 3. 详细设计

### 3.1 总体架构

```
 浏览器 SPA（原生面板 OrcaBotsPanel）
   │  fetch /api/plugins/orca-bots/api/*   (Cookie + X-Requested-With，lib/api.ts)
   │  EventSource /api/plugins/orca-bots/api/events  (Cookie；Last-Event-ID)
   ▼
 authWrap ──▶ obs.Middleware ──▶ apiJSONWriter ──▶ Mux ──▶ handlePluginAPIProxy(native)
   │  (默认鉴权+CSRF)              (Flush/Unwrap)      │        └─ 禁用→409；剥离前缀
   │                                                   ▼
   │                                    internal/orcabots  handler.go（单例，包内 mux）
   │                                      ├─ api_sidebar.go / api_bots.go / api_projects.go
   │                                      ├─ api_chats.go / api_messages.go
   │                                      ├─ api_events.go  ──▶ EventBus（ring 512 + 订阅者 chan 64）
   │                                      ├─ api_worker.go  （公开前缀 /worker/*，令牌校验）
   │                                      └─ engine.go      （07 编排单 goroutine，经 command chan）
   │                                             │ 短事务（写 ob_* + ob_events 同 tx）
   ▼                                             ▼
 Lifecycle(Start/Stop/Refresh) ◀── plugins.Manager（Enable/Disable/Restart/StopAll）
                                             │
                                    builtin.Deps.DB（*builtinDB，atomic 指针 + Generation）
                                             ▼
                                   nebula.db（WAL，MaxOpenConns=1）  ← VACUUM INTO 备份
 worker(本地 agent 子进程，06) ── X-OrcaBots-Worker-Token ──▶ /api/plugins/orca-bots/api/worker/*
                                             (authWrap 命中 PublicAPIAllowed 放行，handler 自校验令牌哈希)
```

### 3.2 包结构与职责

```
internal/orcabots/                    # 仅依赖标准库 + internal/plugins/builtin + internal/store(类型) + internal/obs
  builtin.go      # init(): builtin.Register(Definition{ID:"orca-bots",...}) + RegisterNative(PluginID, NewHandler) + RegisterLifecycle
  handler.go      # Handler 结构、包内 ServeMux、JSON/错误/限额中间件、/ 索引与 /health
  deps.go         # Deps 适配：从 builtin.Deps 懒取 DB/Audit/BaseURL（构造器内不调 GetDeps）
  schema.go       # migrations []string、ensureSchema(ctx)、schemaVersion 读写
  store.go        # ob_* 表的仓储函数（全部接收 context，事务短小，rows 必关）
  bus.go          # EventBus：Publish/Subscribe/Close、lastSeq 回放、慢客户端踢出
  engine.go       # 长生命周期引擎：command chan、后台 goroutine 组、Start/Stop/Refresh（实现 07 状态机）
  api_sidebar.go  # GET /sidebar 聚合快照（唯一给左栏的大接口）
  api_bots.go / api_projects.go / api_chats.go / api_messages.go / api_worker.go / api_events.go
  *_test.go       # httptest + 假 DB/假 Runtime；不依赖真实 agent
internal/api/orcabots_builtin.go      # import _ "…/internal/orcabots"（仿 internal/api/cronmgr_builtin.go）
components/panels/orcabots/OrcaBotsPanel.tsx   # 03 负责内容；nativePanels.tsx 映射入口
scripts/verify-orcabots.mjs           # API/SSE/生命周期 e2e；verify-orcabots-ui.mjs 由 03/10 提供
```

包边界规则：`internal/orcabots` **不 import `internal/api` / `internal/plugins`（只 import `builtin`）/ `internal/nginx` 等兄弟插件**；需要 SSH 或主机凭据走 `builtin.Deps.HostCreds`（与 nginx 相同模式），数据库只经 `builtin.Deps.DB` 接口。这样该包可独立单测，将来也可作为 sidecar 入口复用。

### 3.3 插件清单与注册（`internal/orcabots/builtin.go`）

```go
const PluginID = "orca-bots"

func init() {
    builtin.Register(builtin.Definition{
        ID: PluginID, Name: "Bots", Version: "1.0.0",
        Description: "仿 Orca 的 Bots / 主聊天 / 项目与工作区面板：多 bot 会话、任务编排、Needs you 待办与运行状态。",
        Author: "Nebula Console", Icon: "Bot", Color: "#22d3ee", Category: "ai",
        Permissions: []string{"api:proxy", "notifications", "terminal:write", "hosts:read"},
        Backend: &builtin.Backend{Mode: "native"},
        Contributes: builtin.Contributes{Panels: []builtin.Panel{{
            ID: "orca-bots", Title: "Bots", Icon: "Bot", Type: "native", Entry: "OrcaBotsPanel",
            Order: 72, Category: "extension", Description: "多 bot 会话 · 项目工作区 · 任务编排 · Needs you",
        }}},
    })
    builtin.RegisterNative(PluginID, func(deps builtin.Deps) http.Handler { return NewHandler(deps) })
    builtin.RegisterLifecycle(PluginID, builtin.Lifecycle{Start: startEngine, Stop: stopEngine, Refresh: refreshEngine, Health: engineHealth})
}
```

- `Order: 72` 排在现有内置面板 `60–70` 之后，避开固定映射测试；`Description` 35 字（≤120）；`Category:"extension"` 是面板白名单内唯一落到“扩展”分区的值（前端 Hub 由贡献元数据生成卡片）。`Icon:"Bot"` 是 lucide 现成图标，需在 `HubView.tsx` `ICON_MAP` 补映射。
- `Permissions` 先只用现有白名单（`ValidateManifest` 对内置也校验 `PermissionLabels`）；若 08 新增如 `bots:run` / `bot:exec`，同步加进 `manifest.go` `PermissionLabels`。
- 前端映射（03 执行，后端需对齐入口名）：`components/plugins/nativePanels.tsx` `NATIVE_PANELS` 增 `OrcaBotsPanel: lazyNative<NativePanelProps>("OrcaBotsPanel", () => import("@/components/panels/orcabots/OrcaBotsPanel").then(m => ({ default: m.OrcaBotsPanel })))`。该组件即收到 `pluginId="orca-bots", panelId="orca-bots", hosts, hostId, onNotify`（`PluginPanelHost.tsx` 的 `NativePanelProps`）。

### 3.4 生命周期状态机

```
             api.New ──▶ plugins.New(load builtin) ──▶ builtin.SetDeps ──▶ StartAllAsync
                                                                               │ enabled?
                                        ┌──────────────────────────────────────┴──── disabled ──▶ stopped
                                        ▼ enabled
   stopped ──Enable()/Start()──▶ starting ──ok──▶ running ──Disable()/Stop()──▶ stopped
      ▲                              │ err         │  ▲                            ▲
      │                              ▼             │  └──── Restart()（Stop→Start）──┤
      └──────────────────────────── error ◀────────┘  Refresh()（DB 恢复后重建缓存/schema，不重启）
                                    （handler 全部 503 + Health.ok=false；可再 Restart/Enable 修复）
```

| 事件 | 宿主调用点 | 动作（`internal/orcabots`） |
| --- | --- | --- |
| 进程启动（内置已启用） | `plugins.Manager.StartAllAsync`（扩展后对内置 `Lifecycle.Start` 起 goroutine，不阻塞 `api.New`） | `ensureSchema` → 建 `EventBus` → 启动 engine/清理 ticker（ctx 派生自插件根 ctx） |
| 手动禁用 | `Manager.Disable`（现有 L535，sidecar 分支后加 `builtin.LifecycleStop`） | 取消根 ctx → 关 `bus`（所有 SSE 返回、订阅 chan close）→ 等 engine/worker 停（≤3s，超时记日志）→ 状态 `stopped`；**不删数据** |
| 手动启用 | `Manager.Enable`（L510） | 重新 `Start`；若 schema/DB 错进入 `error`，面板与 `/health` 可见 |
| 重启插件 | `Manager.Restart`（L554） | `Stop` 后 `Start`（sidecar 分支之外的内置分支） |
| 健康检查 | `Manager.Health`（L630，内置分支合并 `LifecycleHealth(id)`） | 返回 `{ok, engine:"running|error", schemaVersion, sseClients, lastError}` |
| 恢复备份 | `Server.afterRestore()`（§4） | `Refresh`：丢弃内存快照/队列、`schemaGen` 失配重跑 `ensureSchema`、向所有 SSE 推 `event: snapshot`、通知 07 将运行中 dispatch 标 `lost` |
| 进程关停 | `Server.BeginShutdown()`（main 中在 `httpSrv.Shutdown` **之前**调用） | 同 `Disable` 的停止流程，保证 SSE 连接立即结束，不拖满 5s 优雅超时；`Server.Shutdown()` 再调一次做幂等兜底 |

`Refresh` 之外的“静默恢复”兜底：所有 DB 访问前调用 `ensureSchemaIfStale(ctx)`，比较 `deps.DB.Generation()` 与 `e.schemaGen`；不一致即重跑幂等 DDL 并清缓存（覆盖 `NEBULA_AUTO_RESTORE=1` 在启动阶段换库的场景）。

### 3.5 `builtin.Deps` 扩展契约（`internal/plugins/builtin/builtin.go`）

```go
// DBHandle 是宿主给原生插件的窄数据库能力；由 internal/api 的 builtinDB 实现。
type DBHandle interface {
    ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
    QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
    BeginTx(ctx context.Context, opts *sql.TxOptions) (*sql.Tx, error)
    Generation() uint64 // 每次数据库文件被替换（恢复备份）递增；插件据此重跑幂等 schema / 清缓存
}

type Deps struct {
    HostCreds func(id string) (any, error)
    Audit     func(typ, message, hostID, hostName string, meta map[string]any)
    DataDir   string
    Version   string
    // —— 新增（nil/零值安全：缺失时插件 handler 返回 503「宿主能力缺失」）——
    DB      DBHandle // 见 internal/api/builtin_db.go
    BaseURL string   // 宿主实际监听的环回地址，如 http://127.0.0.1:3000（worker 回调 / 深度链接用）
    // —— 以下为 06/07 共用的执行侧扩展，与本文 DBHandle 一并由 api.New 注入 ——
    Runtime any // 实际类型由 internal/agentrt 断言（06 的 WorkerRuntime）；本包只经窄接口使用
    Events  func(kind string, payload any) // 宿主级跨插件事件（可选，用于顶栏铃铛等）
}

type Lifecycle struct {
    Start   func(ctx context.Context, d Deps) error // 幂等；不得在本回调内反调 Manager
    Stop    func(ctx context.Context) error          // 幂等；关闭 SSE/引擎/子进程
    Refresh func(ctx context.Context) error          // DB 恢复备份后调用
    Health  func() map[string]any
}

func RegisterLifecycle(id string, lc Lifecycle)
func LifecycleStart(ctx context.Context, id string) error
func LifecycleStop(ctx context.Context, id string) error
func LifecycleStopAll(ctx context.Context)                       // Manager.StopAll / BeginShutdown
func LifecycleRefresh(ctx context.Context)                       // 全部 running/error 的生命周期
func LifecycleHealth(id string) map[string]any

// 免 Cookie 的插件回调前缀：仅对 guard(r)==true 的请求跳过 authWrap 的 Cookie/CSRF 检查；
// 请求仍走 handlePluginAPIProxy（禁用→409、前缀剥离），令牌真伪由 handler 自校验。
func RegisterPublicAPI(pluginID, prefix string, guard func(*http.Request) bool)
func PublicAPIAllowed(r *http.Request) (pluginID string, ok bool)
```

- **为什么用接口而不是 `*store.Store`**：避免 `builtin` 反向 import `store`（`internal/plugins` 已同时依赖二者，若 `builtin→store` 将来易生环），也避免把 `Store.mu`/`DB` 字段暴露给插件；接口只给 4 个方法，单测可注入 `*sql.DB` 包装或内存假实现。
- `Deps` 保持**值类型**；`Lifecycle.Start` 直接收 `deps` 快照（与 `SetDeps` 写入一致），工厂仍按现有约定 `func(deps builtin.Deps) http.Handler`，构造器不调 `GetDeps`（`SetDeps` 持锁）。
- `BaseURL`：`api.New` 已有 `apiBase := fmt.Sprintf("http://127.0.0.1:%d", cfg.Port)`（`server.go` L88 传给 `SetAPIBase`），复用它（若 `cfg.Port==0` 的测试场景由测试显式指定真实端口）。

### 3.6 存储架构

**归属决策：数据放主库 `nebula.db` 的 `ob_*` 表，不另开 SQLite 文件、不改 `internal/store/store.go` 的 `schema` 常量。**

| 方面 | 设计 | 理由 / 注意 |
| --- | --- | --- |
| DDL 所有权 | `internal/orcabots/schema.go` 持有 `migrations []string`（`CREATE TABLE IF NOT EXISTS ob_bots …`、`CREATE INDEX IF NOT EXISTS …`），在 `Lifecycle.Start`、`Refresh`、`ensureSchemaIfStale` 中执行 | 插件自管表，禁用/卸载式隐藏不删数据；不污染 `store` 包。`store.Open`/`reopenLocked` 只跑宿主 schema，不会动 `ob_*` |
| 版本 | `kv` 表键 `orcabots.schemaVersion`（整数）+ `kv` 键 `orcabots.config`（引擎/SSE 配置，`GET/PUT /config`） | 沿用 `plugins.state.json` 的 kv 习惯，零宿主改动 |
| 备份/恢复 | `VACUUM INTO` 整库快照天然包含 `ob_*`；`RestoreBackup` 换文件 → `afterRestore()` 递增 `Generation` → `Refresh` 重跑 `ensureSchema`（幂等）并丢弃内存状态 | 不需要额外备份逻辑；不要把关键状态放 `<DataDir>/orca-bots/`（不在 DB 备份内）；大日志/工件可放该目录并自有保留策略 |
| 连接模型 | 继承 `MaxOpenConns(1)` + `busy_timeout=5000`；插件**不持有长事务**：每个 HTTP 写 = 一个短事务（写业务表 + `ob_events` 自增 seq，一次提交）；查询后立即 `rows.Close()`；SSE 流只从内存 `bus` 读，绝不占连接 | 否则全站（主机列表、审计、终端会话落库）被阻塞。worker 输出落库按 250ms/16KB 批量合并 |
| 代际检测 | `builtinDB` 持 `atomic.Pointer[store.Store]` 与 `gen atomic.Uint64`；`Server.afterRestore()` 里 `set(s.DB)` + `gen.Add(1)`。插件缓存 `e.schemaGen` | 插件路径无 `s.DB` 指针竞态；`handleRestoreBackup` 与 `startupDBHealthCheck`（auto-restore）两条路径统一 |
| 并发写 | 单连接天然串行；同事务内做 CAS：`UPDATE ob_runs SET status=? WHERE id=? AND status=?` 受影响行数=0 → 409；聚合对象带 `rev` 列做乐观锁 | 07 的引擎单 goroutine 是逻辑串行，REST 简单 CRUD 直接走短事务，不经过 command chan |
| 保留 | `ob_events` 仅保留最近 N 天（默认 7 天）与每会话上限；`ob_messages` 按 05 策略；`pruneLoop` 每日一次 + 启动时一次（低峰，批量 DELETE ≤500 行/事务） | 单连接下避免一次删万行；`MaxAuditEvents=2000` 是环形，**不要把每条消息写审计**，只记生命周期事件（bot 创建/删除、工作区删除失败、run 启动/取消、Needs-you 答复） |
| DDL 草案（示意，定稿见 05） | `ob_bots(id PK, name, agent, model, status, avatar_json, rev, created_at, updated_at)`；`ob_projects(id PK, name, color, host_id, rev, …)`；`ob_workspaces(id PK, project_id FK, host_id, path, branch, status, last_error, …)`；`ob_chats(id PK, bot_id FK, title, unread, last_message_at, …)`；`ob_messages(id PK, chat_id FK, role, content, client_msg_id UNIQUE(chat_id,client_msg_id), created_at)`；`ob_runs/ob_tasks/ob_dispatches/ob_needs`（07）；`ob_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, bot_id, chat_id, kind, payload_json, created_at)` | 事件 `seq` 与业务写同事务，SSE `Last-Event-ID` 回放顺序与库一致 |

### 3.7 传输：REST + SSE（不用 WebSocket）

**结论**：资源走 JSON REST，实时推送走 SSE `GET /events`，客户端上行（发消息、回答问题、取消、重试）全部用普通 `POST`（与 `lib/api.ts` 自动带 `X-Requested-With`、CSRF 天然通过）。理由：

1. 宿主 native 路径下 SSE 已被验证可行：`apiJSONWriter.Flush()`（安装日志 NDJSON 即走此通道）、`statusRecorder.Flush`、`http.NewResponseController(w).SetWriteDeadline` 经 `Unwrap()` 链可达底层 `*http.response`。
2. **WebSocket 在插件代理下当前不可用**：gorilla `Upgrader.Upgrade` 断言 `w.(http.Hijacker)`；交给 native handler 的是 `apiJSONWriter`（只嵌了 `http.ResponseWriter` 接口并实现 `Flush/Unwrap`，**没有** `Hijack`），升级必返回 500。即使给 `apiJSONWriter` 补 `Hijack`（可作将来备选，5 行仿 `statusRecorder.Hijack`），也还需要 `/ws/*` 的鉴权分支与连接管理；SSE 已覆盖单向推送 + REST 上行，复杂度更低。
3. EventSource 自带断线重连、`retry` 与 `Last-Event-ID` 头，天然匹配“左栏快照 + 增量事件”；服务端无状态（客户端重连即回放），多标签页天然一致。

**SSE 协议**：响应头 `Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-store`、`X-Accel-Buffering: no`（反代禁用缓冲）；首帧 `retry: 3000`；每 15s 发 `: ping`；事件格式 `id: <seq>\nevent: <name>\ndata: <json>\n\n`。事件名固定：`snapshot`（全量左栏快照，重连缺口过大时）、`bot.updated`、`chat.updated`、`message.created`、`workspace.updated`、`run.updated`、`task.updated`、`needs.updated`、`notify`（通知/错误提示）。

```go
func (h *apiHandler) handleEvents(w http.ResponseWriter, r *http.Request) {
    last := parseLastEventID(r)                 // 优先 header Last-Event-ID，其次 ?since=，默认 0
    sub, snap := h.bus.Subscribe(last)          // 先订阅（拿到 head/ring），再决定回放或 snapshot，保证不丢不重
    defer sub.Close()
    w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
    w.Header().Set("Cache-Control", "no-store")
    w.Header().Set("X-Accel-Buffering", "no")
    rc := http.NewResponseController(w)
    fmt.Fprint(w, "retry: 3000\n\n"); _ = rc.Flush()
    if snap != nil { writeSSE(w, *snap); _ = rc.Flush() }   // 缺口 > ring(512) 或 last==0 且客户端要求全量
    ping := time.NewTicker(15 * time.Second); defer ping.Stop()
    for {
        select {
        case <-r.Context().Done(): return              // 浏览器断开
        case <-h.bus.Done(): return                    // 插件 Disable/停机
        case ev, ok := <-sub.C; if !ok { return }      // 慢客户端被踢（chan 满 64 时 bus 关闭该订阅）
            _ = rc.SetWriteDeadline(time.Now().Add(10 * time.Second))
            if writeSSE(w, ev) != nil { return }
            _ = rc.Flush()
            _ = rc.SetWriteDeadline(time.Time{})
        case <-ping.C:
            if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil { return }
            _ = rc.Flush()
        }
    }
}
```

- `EventBus`：`lastSeq atomic.Int64`、`ring [512]Event`、`mu + map[*subscription]struct{}`；`Publish(ev)` 非阻塞投递，满则 `close(sub.C)` 并 `delete`（客户端重连后凭 `Last-Event-ID` 回放）；`Close()` 关闭 `done` 并关全部订阅。事件先落库拿 `seq` 再 `Publish`。
- **SSE 鉴权**：浏览器同源 `EventSource` 自动带 Cookie（`SameSite=Lax`），GET 免 CSRF；**API Token 不能用于 EventSource**（不能设头，`authWrap` 的 `?token=` 只对 `/ws/*` 放行）。脚本/外部消费者若需流式：用 `fetch` + `ReadableStream`（同 `components/panels/software/install-stream.ts`）带 `Authorization: Bearer`；或轮询 `GET /sidebar`（带 `If-None-Match`）。
- **并发上限**：每实例最多 16 条 SSE（`orcabots.config.maxSse`，超出 429）；SSE 不进入指标分组的路径基数（`obs.HTTPGroup` 按 `/api/plugins/...` 归到 `plugins`，无爆炸）。
- **关停不拖尾**：见 §3.4/§4 — `BeginShutdown()` 先关 `bus`，SSE 立即返回，不阻塞 `httpSrv.Shutdown` 的 5s 预算。

### 3.8 API 草案（前缀 `/api/plugins/orca-bots/api`，handler 内看到的路径为去掉前缀后的 `/…`）

| 分组 | 方法与路径 | 请求/响应（要点） |
| --- | --- | --- |
| 元信息 | `GET /`、`GET /health` | `{plugin:"orca-bots", version, endpoints[]}`；`{ok, engine:"running|stopped|error", schemaVersion, sseClients, lastError}` |
| 左栏聚合 | `GET /sidebar?q=&limit=` | `{seq, bots:[{id,name,avatar,agent,status,unread,needsCount,lastChat:{title,snippet,at},chats:[…],workspaces:[…]}], projects:[{id,name,color,hostId,hostLabel,online,workspaces:[{id,hostId,path,branch,status,badge,error,lastActiveAt}]}]}`；响应头 `ETag: W/"<seq>"`，`If-None-Match` 命中返回 304（轮询兜底极省流量） |
| Bots | `POST /bots`、`PATCH /bots/{id}`、`DELETE /bots/{id}` | 创建 `{name, agent?, model?, color?, icon?}` → 201；PATCH 带 `rev`（或 `If-Match`）防丢更新，冲突 409 返回最新对象；DELETE 若存在运行中 run → 409 `{error:"该 bot 仍有运行中的任务，请先取消"}`（除非 `?force=1` 先取消再删） |
| 项目/工作区 | `POST /projects`、`PATCH/DELETE /projects/{id}`；`POST /projects/{id}/workspaces`、`PATCH/DELETE /workspaces/{id}` | 工作区绑定 `{hostId, path, branch?, name?}`；删除/清理失败时工作区保留并写 `status:"error", lastError:"删除失败：…"`（撑起截图的红色 `NO`/`删除失败` 展示）；宿主未映射的 `hostId` 返回 422 |
| 聊天 | `GET /bots/{id}/chats`、`POST /bots/{id}/chats`、`GET /chats/{id}?before=&limit=`、`POST /chats/{id}/messages`、`POST /chats/{id}/read`、`DELETE /chats/{id}` | 发消息 `{text, clientMsgId}` → 202 `{message, runId?}`；`(chat_id, client_msg_id)` 唯一索引保证重试幂等（重复返回同一 message 200）；消息分页默认 50 上限 200，游标 `before=<messageId或ts>`；`text` ≤ 32KB |
| 应答人机队列 | `GET /needs?status=pending&botId=`、`POST /needs/{id}/answer`、`POST /needs/{id}/deny` | 07 的 API 表；04 只约定前缀与错误码：已处理/过期 409 |
| 流式 | `GET /events` | 见 §3.7；`Last-Event-ID` 优先 |
| 配置 | `GET /config`、`PATCH /config` | `orcabots.config`（并发上限、保留天数、通知通道开关等；未知字段 400，严格 JSON） |
| Worker 回调 | `POST /worker/heartbeat|report|ask|progress`、`GET /worker/tasks/{id}/spec` | 公开前缀 `/api/plugins/orca-bots/api/worker/`；必须带 `X-OrcaBots-Worker-Token: wt_<32hex>`；handler 查令牌哈希 + 绑定 `dispatchId`，不匹配 401/403；仅允许环回来源（`RemoteAddr` 127.0.0.1/::1） |

约定：所有错误体 `{"error":"中文可读原因","code":"OPTIONAL_MACHINE_CODE","details":…}`（宿主 `writeErr` 风格）；状态码 `400/404/409/422/429/503`，`503` 仅用于引擎启动失败或数据库恢复中（`errDBRestoring`）；所有写接口自带 `http.MaxBytesReader(w, r.Body, 1<<20)`（宿主默认 64MB 太宽）；列表默认 `limit=50`、上限 200；请求/响应字段统一 camelCase，时间 ISO-8601 UTC（与 `store.NowISO()` 一致）。`GET /sidebar` 是左栏唯一的水合接口，首屏 1 次请求完成；SSE 事件只带 `{seq, …最小字段}`，前端按事件类型局部重取或合并（03）。

### 3.9 调度与并发小结

- **执行态**（run/task/dispatch/needs 迁移）只由 07 的引擎 goroutine 通过 `cmdCh` 串行处理；HTTP handler 只把命令投递并等待结果/超时（`context.WithTimeout` 3s）。
- **静态 CRUD**（bot/project/workspace/chat/message 写入）由 handler 直接短事务写入并 `Publish` 事件；与引擎共享 `store.go` 仓储函数与 `bus`。
- **后台 goroutine 组**（全部挂插件根 ctx + `sync.WaitGroup`）：`engineLoop`、`pruneLoop`（日级 + 启动一次）、`reaper`（07 超时/心跳/retry）、agent 监督（06，若未就绪用空实现）；`Stop` 取消 ctx 后 `wg.Wait()`，3s 超时记 `obs.L().Warn`。
- **worker 回调路径**：`authWrap` 对 `/api/plugins/orca-bots/api/worker/*` 调 `builtin.PublicAPIAllowed(r)` → 命中 `guard`（有 `X-OrcaBots-Worker-Token` 头）则跳过步骤 4/5 直接进 `Mux` → `handlePluginAPIProxy` 检查插件 `enabled`（禁用 409）并剥离前缀 → `api_worker.go` 验令牌 → 写库/唤醒引擎。令牌只在 `Start` 派发时生成并交子进程环境变量，库中只存 SHA-256，进程结束吊销。

## 4. 集成点与需新增的宿主能力（精确到文件 + 函数）

| # | 文件 / 符号 | 新增或修改 | 说明与影响面 |
| --- | --- | --- | --- |
| 1 | `internal/plugins/builtin/builtin.go` | 新增 `DBHandle`、`Deps.DB`、`Deps.BaseURL`、`Lifecycle` 类型与 `RegisterLifecycle/LifecycleStart/LifecycleStop/LifecycleStopAll/LifecycleRefresh/LifecycleHealth`、`RegisterPublicAPI/PublicAPIAllowed`；`cloneDefinition` 无需改 | 现有 9 个内置插件零改动（新字段零值安全）；须防 `SetDeps` 持锁时生命周期回调重入（Start 载 `StartAllAsync` 后执行） |
| 2 | `internal/api/builtin_db.go`（新） | `type builtinDB struct{ cur atomic.Pointer[store.Store]; gen atomic.Uint64 }` 实现 `DBHandle`；`Server.pluginDB *builtinDB`；`func (s *Server) afterRestore()`：`pluginDB.set(s.DB)`、`gen.Add(1)`、`resetCachesAfterRestore()`、`builtin.LifecycleRefresh(ctx)` | 适配 `MaxOpenConns(1)` 的 `*store.Store.DB`；指针为 nil（恢复窗口）返回 `errDBRestoring`（handler 映射 503） |
| 3 | `internal/api/server.go` `Server`(L30)、`initPlugins`(L85) | `Server` 加 `pluginDB *builtinDB`；`initPlugins` 中创建并传入 `builtin.SetDeps(Deps{… DB: s.pluginDB, BaseURL: apiBase})`（`apiBase` 复用 L88） | 其余路由不动；`registerPluginRoutes` 已覆盖 `/api/plugins/{id}/api/{path...}` |
| 4 | `internal/api/auth_middleware.go` `authWrap`(L111) | 在“步骤 4 所有 /api/* 需要登录”之前插入：若 `strings.HasPrefix(p, "/api/plugins/")` 且 `_, ok := builtin.PublicAPIAllowed(r)`，`next.ServeHTTP(w, r.WithContext(context.WithValue(..., authCtxKey{}, &authContext{})))` 后 return | 仅放行已注册前缀且 `guard` 为真；其它 `/api/plugins/*`、CSRF 逻辑完全不变 |
| 5 | `internal/plugins/manager.go` `StartAllAsync`(L358)、`Enable`(L510)、`Disable`(L535)、`Restart`(L554)、`StopAll`(L379)、`Health`(L630) | 对内置且有 `Lifecycle` 的条目：`StartAllAsync` 异步 `LifecycleStart`；Enable/Disable/Restart 调对应钩子（放锁外，仿 sidecar 分支）；`StopAll` 并发 `LifecycleStop`；`Health` 合并 `LifecycleHealth(id)` | `manager` 已 import `builtin`，无新增依赖；禁用仍由代理返回 409，引擎随 Stop 真正停 |
| 6 | `internal/api/obs.go` `handleRestoreBackup`(L163) / `resetCachesAfterRestore`(L212)；`internal/api/health.go` `startupDBHealthCheck`(L14) | 两处 `RestoreBackup` 成功后调用 `s.afterRestore()`（替换裸 `resetCachesAfterRestore()`）；`refreshAfterDBRestore` 保留给测试 `RefreshAfterRestore` | 解决 auto-restore 路径不刷新缓存的问题，覆盖插件代际检测 |
| 7 | `internal/api/stub_misc.go` `Shutdown`(L14) + 新 `Server.BeginShutdown()`；`cmd/nebula/main.go` L186 前、`cmd/nebula-desktop/main.go` L224 前 | `BeginShutdown()`：`builtin.LifecycleStopAll(ctx 3s)`（关 SSE/引擎）；`Shutdown()` 开头调用 `BeginShutdown()` 幂等兜底，再按原顺序 `plugins.StopAll → CloseAllPools → Checkpoint` | 避免 SSE 让 `httpSrv.Shutdown` 每次等满 5s；桌面端同样受保护 |
| 8 | `internal/api/orcabots_builtin.go`（新） | `import _ "github.com/nebula-console/nebula/internal/orcabots"` | 仿 `cronmgr_builtin.go`；保证 `init()` 先于 `api.New` |
| 9 | `internal/plugins/manifest.go` `PermissionLabels`(L150) | 仅当 08 引入新权限名（如 `bots:run`）时追加；否则不改 | 不追加则清单只能用现有 9 项 |
| 10 | `components/plugins/nativePanels.tsx` `NATIVE_PANELS`(L65)、`components/hub/HubView.tsx` `ICON_MAP`(L215) | 增 `OrcaBotsPanel` 懒加载映射；`ICON_MAP` 补 `Bot: Bot`（lucide） | 不改 `ConsoleShell.tsx`：动态面板机制已覆盖 `nav-plugin-orca-bots` / `hub-card-plugin-panel:orca-bots:orca-bots` |
| 11 | `internal/plugins/panelmeta/panelmeta_test.go`（可选） | blank import `internal/orcabots`，`want` 表加 `"orca-bots": {"extension", 35 字描述, 72, "Bot", "#22d3ee", "Bots"}` | 独立测试二进制，不污染 `internal/plugins` 单测 |
| 12 | 备选（本期不做）`internal/api/security.go` `apiJSONWriter` | 若将来要插件 WS：补 `Hijack()` 转发（仿 `internal/obs/http.go` `statusRecorder.Hijack` L78） | 当前无需求，SSE 已够 |

## 5. 风险与取舍

| 风险 / 取舍 | 影响 | 缓解 |
| --- | --- | --- |
| 主库单连接（`SetMaxOpenConns(1)`） | 插件任何长事务、未关闭 `rows` 或批量大删除会阻塞全站数据库操作 | 约定短事务（业务写+事件写同一 tx）；查询后立即关 rows；prune 分批 ≤500；`engine` 不做 IO 长事务；e2e 加并发压测（并发发消息 + 拉 sidebar + 同时终端会话落库） |
| SSE 占用 HTTP 连接 / 优雅关停 | 浏览器多标签页、反代若缓冲会“不实时”；`httpSrv.Shutdown` 默认等满 5s | `X-Accel-Buffering: no`；`BeginShutdown()` 先关 bus；子事件 ≤ 512 回放、`snapshot` 兜底；每实例 16 条上限 |
| 备份恢复换库 | 旧 `*sql.DB` 失效、内存快照/seq 与库脱节 | `atomic.Pointer` 适配器 + `Generation()`；`afterRestore()` 调 `Refresh`；`ensureSchemaIfStale` 每请求兜底；恢复窗口返回 503「数据库恢复中，请稍后重试」 |
| 已有 `s.DB` 并发读写竞态 | 恢复备份期间其他 handler 直接读 `s.DB` 的既有风险（comments 已注明恢复应在维护窗口），本设计不扩大 | 插件路径走 `builtinDB` 原子指针规避；不在恢复时触发新写；文档写明维护窗口建议 |
| 内置插件不可卸载、升级需发版 | 用户无法像 zip 插件那样热更新 | 可禁用即全停（引擎/SSE/面板消失/API 409，数据保留）；协议前缀化，未来真需外置可平移为 sidecar；紧急缺陷由宿主版本发布 |
| 公开 worker 前缀绕过 Cookie/CSRF | 暴露面增加 | 仅注册单一前缀 + `guard` 要求专用头 + 环回限制 + handler 校验令牌哈希与 dispatch 绑定 + 吊销；非该前缀仍 401；禁用插件 409；该路径写操作纳入审计与限速（08） |
| SetDeps 持锁回调死锁 | 工厂/Start 中调 `GetDeps` 或 `RegisterNative` 会死锁 | 构造器纯分配；`Start` 只在 `StartAllAsync`/Enable 等锁外调用；单测覆盖“SetDeps 后立即取 NativeHandler” |
| `apiJSONWriter` 无 Hijack | 不能走 WebSocket | 明确用 SSE + REST；如需 WS 再补 `Hijack()`（第 12 行） |
| 大量小事件写放大的 WAL | worker 日志/流式 token 若逐条写库会放大 IO 与事件堆积 | worker 流式增量走内存 ring/批量落库；`ob_events` 只发状态级事件（非 token 级）；保留 7 天 + 每会话上限 |
| 二进制与包体 | 纯 Go 新包预计 < 1MB，桌面端 `//go:embed all:webui_dist`（`cmd/nebula/main.go`、`cmd/nebula-desktop/main.go`）随面板 chunk 略增；`go.mod` 无新依赖（SSE 用标准库，不新增 WS 依赖） | 实施后用 `ls -l` 对比构建产物并在 10 的验收中记录 |

## 6. 验收检查点

1. **注册与清单**：`GET /api/plugins` 含 `{id:"orca-bots", builtin:true, removable:false, enabled:true, backendMode:"native"}`；`GET /api/plugins/contributions` 有 `panels[{id:"orca-bots", pluginId:"orca-bots", type:"native", entry:"OrcaBotsPanel", category:"extension", order:72, builtin:true, description ≤120}]`；`DELETE /api/plugins/orca-bots` → 400「内置插件不可卸载」；`go test ./internal/plugins/... ./internal/plugins/panelmeta/...` 不回归。
2. **生命周期**：`POST /api/plugins/orca-bots/disable` → 已打开的 SSE 在 ≤1s 内结束、`/api/plugins/orca-bots/api/sidebar` 返回 409、`GET /api/plugins/orca-bots/health` 为 `{ok:false,status:"stopped"}`；`enable` → `health.ok=true, engine:"running"`，SSE 可重连；`restart` → 状态恢复；进程收到 SIGTERM 时 `BeginShutdown` 使 SSE 立即返回，整体退出不额外等待 5s；模拟 `Start` 失败（坏 schema 或 DB=nil）→ API 503、`health.ok=false`、宿主其余功能正常。
3. **存储与备份恢复**：首次请求自动建 `ob_*` 表且 `kv["orcabots.schemaVersion"]=1`；重复启动幂等；写 bot/chat/message 后 `POST /api/system/restore` 恢复较早备份 → 不崩溃、数据回到备份点、`Generation()` 递增、`Refresh` 被调用、随后写入正常；`NEBULA_AUTO_RESTORE=1` 启动路径同样生效；禁用不删数据、重新启用数据仍在。
4. **传输**：`GET /api/plugins/orca-bots/api/events` 带 Cookie 返回 `text/event-stream`、首帧 `retry: 3000`、15s `: ping`；创建 bot 后 1s 内收到 `bot.updated`（`id=<seq>`）；断线重连带 `Last-Event-ID` 只回放后续事件、不重复；`Last-Event-ID` 落后超过 512 时收到 `event: snapshot`；慢客户端（不读）在缓冲满 64 后被踢且不拖累其他订阅者；第 17 条连接返回 429。
5. **鉴权边界**：无 Cookie/Token 访问 `GET /api/plugins/orca-bots/api/sidebar` 与 `POST …/messages` → 401；Cookie + `X-Requested-With` 可写；`Authorization: Bearer <api token>` 可读 REST；`?token=` 访问 `/events` 仍 401（文档写明用 fetch 流或轮询）；无 `X-OrcaBots-Worker-Token` 访问 `/worker/report` → 401；伪造令牌 → 401/403；合法令牌访问非 `/worker/*` → 401/404；`/worker/*` 上的 POST 不要求 CSRF。
6. **并发与幂等**：同一 `clientMsgId` 并发 POST 两次仅落一条 message（第二次 200 同 id）；`PATCH /bots/{id}` 旧 `rev` → 409 且返回最新对象；并发 50 次写 + 读 `sidebar` + 既有 `GET /api/hosts` 全部成功无 `SQLITE_BUSY`/超时（`go test -race ./internal/orcabots/... ./internal/api/...` 通过）。
7. **脚本与构建**：新增 `scripts/verify-orcabots.mjs`（自起服务+临时 DATA_DIR+`NEBULA_AUTH_DISABLED=1` 覆盖上述 1–6，并保留一条开鉴权用例）被 `scripts/verify-all.mjs --list` 自动发现；`node scripts/verify-all.mjs --quick` 不回归；`go vet ./...`、`npm run typecheck`、`npm run build:web`、`GOOS=windows go build ./cmd/nebula` 通过；构建产物尺寸变化记录在验收报告中。
